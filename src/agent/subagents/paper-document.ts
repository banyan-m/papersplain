/**
 * papersplainer: convert a paper once (Michael, 2026-11-19). The result
 * lives in the paper's cache and every conversation on the paper reads it:
 *
 *   <cache>/<key>/paper.md          the text, with `<!-- page N -->` markers
 *   <cache>/<key>/figures/…         one image per numbered figure
 *   manifest.document / .figures    the outline and the figure list
 *
 * Converter: Mistral OCR when a Mistral key is saved (the PDF is sent to
 * Mistral's API; it returns Markdown and the figures as images). Otherwise,
 * or when that call fails, the PDF's own text layer and its embedded
 * images, with no model and no network.
 */

import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PaperFigure, PaperManifest } from "../../core/paper-cache.ts";
import { findCaptions, findFigureCaptions, printedId } from "../../core/paper-cache.ts";
import { cleanPaperText, type CleanupReport } from "../../core/paper-cleanup.ts";
import {
	cropsForPage,
	decodeImage,
	describeDocument,
	DOCUMENT_VERSION,
	mistralToMarkdown,
	pageMark,
	type FractionBox,
	type MistralOcrPage,
	type PaperDocument,
	type PaperTable,
} from "../../core/paper-document.ts";
import { figureRegion, tableRegion, type LayoutLine, type PageLayout } from "../../core/paper-layout.ts";
import type { PiEngine } from "../models.ts";
import { getHeadless } from "./headless.ts";
import { runOutlineReview } from "./paper-outline.ts";
import { figuresDir, paperCacheDir, readManifest, updateManifest } from "./paper-cache-store.ts";
import { pdfExtract, pdfInfo, standardFontsDir } from "./pdf-ops.ts";

const FIGURE_DPI = 150;
const MAX_FIGURES = 40;
const MAX_TABLES = 40;
/** The outline review must not hold up the first read of a paper. */
const OUTLINE_REVIEW_TIMEOUT_MS = 40_000;
/** Mistral's document limit is 50 MB; base64 adds a third. */
const MAX_MISTRAL_PDF_BYTES = 36 * 1024 * 1024;
const MISTRAL_TIMEOUT_MS = 180_000;

/** Wired by the server layer: the saved Mistral key, if any. */
export const paperConverterKeys: { mistral?: () => string | undefined } = {};
/** Wired by the server layer: the cheap-slot engine, for the one outline
 *  question a text-layer conversion may ask (paper-outline.ts). */
export const paperConverterModels: { cheap?: () => PiEngine | undefined } = {};
/** Test seam for the Mistral call. */
export const mistralFetchOverride: { current?: typeof fetch } = {};

export const paperMarkdownPath = (key: string): string => path.join(paperCacheDir(key), "paper.md");

export function readPaperMarkdown(key: string): string | null {
	try {
		return fsSync.readFileSync(paperMarkdownPath(key), "utf-8");
	} catch {
		return null;
	}
}

export interface ConvertedPaper { manifest: PaperManifest; document: PaperDocument; markdown: string; figures: PaperFigure[] }

const conversions = new Map<string, Promise<ConvertedPaper>>();

/** The paper's converted text, converting it now if this is the first time.
 *  Concurrent callers share one run. */
export function ensurePaperDocument(pdfPath: string, key: string, signal?: AbortSignal): Promise<ConvertedPaper> {
	const manifest = readManifest(key);
	const markdown = manifest?.document ? readPaperMarkdown(key) : null;
	// A paper converted by an older build is converted again, once.
	if (manifest?.document && manifest.document.version === DOCUMENT_VERSION && markdown !== null) return Promise.resolve({ manifest, document: manifest.document, markdown, figures: manifest.figures ?? [] });
	const running = conversions.get(key);
	if (running) return running;
	const run = convert(pdfPath, key, signal).finally(() => conversions.delete(key));
	conversions.set(key, run);
	return run;
}

async function convert(pdfPath: string, key: string, signal?: AbortSignal): Promise<ConvertedPaper> {
	const info = await pdfInfo(pdfPath);
	const mistralKey = paperConverterKeys.mistral?.();
	let result: { markdown: string; figures: PaperFigure[]; converter: PaperDocument["converter"]; tables?: PaperTable[]; cleanup?: CleanupReport } | null = null;
	let note: string | undefined;
	await fs.rm(figuresDir(key), { recursive: true, force: true });
	await fs.mkdir(figuresDir(key), { recursive: true });
	if (mistralKey) {
		try {
			result = await convertWithMistral(pdfPath, key, mistralKey, info.page_count, signal);
		} catch (err) {
			if (signal?.aborted) throw err;
			note = `Mistral OCR failed (${err instanceof Error ? err.message : String(err)}), so the PDF's own text was used.`;
			console.error(`[paper-document ${key}]`, err);
		}
	}
	result ??= await convertFromTextLayer(pdfPath, key, info.page_count, signal);
	const document = describeDocument(result.markdown, result.converter, info.page_count, new Date().toISOString(), note);
	if (result.tables) document.tables = result.tables;
	if (result.cleanup) document.cleanup = result.cleanup;
	await fs.writeFile(paperMarkdownPath(key), result.markdown, "utf-8");
	const figures = result.figures;
	const manifest = updateManifest(key, pdfPath, (m) => { m.document = document; m.figures = figures; });
	return { manifest, document, markdown: result.markdown, figures };
}

// ─── Mistral OCR ────────────────────────────────────────────────────────────

async function convertWithMistral(pdfPath: string, key: string, apiKey: string, pageCount: number, signal?: AbortSignal) {
	const bytes = await fs.readFile(pdfPath);
	if (bytes.length > MAX_MISTRAL_PDF_BYTES) throw new Error(`the PDF is ${(bytes.length / 1024 / 1024).toFixed(0)} MB, over the size Mistral OCR accepts`);
	const timeout = AbortSignal.timeout(MISTRAL_TIMEOUT_MS);
	const res = await (mistralFetchOverride.current ?? fetch)("https://api.mistral.ai/v1/ocr", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
		body: JSON.stringify({
			model: "mistral-ocr-latest",
			document: { type: "document_url", document_url: `data:application/pdf;base64,${bytes.toString("base64")}` },
			include_image_base64: true,
		}),
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!res.ok) {
		const body = await res.text().catch(() => "");
		throw new Error(`status ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
	}
	const body = (await res.json()) as { pages?: MistralOcrPage[] };
	if (!Array.isArray(body.pages) || body.pages.length === 0) throw new Error("the response had no pages");
	const { markdown, images, captions } = mistralToMarkdown(body.pages);
	if (markdown.replace(/<!--.*?-->/g, "").trim().length < 200) throw new Error("the response had almost no text");

	const figures: PaperFigure[] = [];
	const wholePages: typeof captions = [];
	for (const caption of captions.filter((c) => c.page >= 1 && c.page <= pageCount).slice(0, MAX_FIGURES)) {
		const image = images.find((i) => i.figure === caption.number);
		const decoded = image?.base64 ? decodeImage(image.base64) : null;
		if (!decoded) { wholePages.push(caption); continue; }
		const file = `figure-${printedId(caption)}.${decoded.ext}`;
		await fs.writeFile(path.join(figuresDir(key), file), decoded.bytes);
		figures.push({ ...caption, file, cropped: true });
	}
	figures.push(...(await renderWholePages(pdfPath, key, wholePages)));
	return { markdown, figures, converter: "mistral" as const };
}

// ─── the fallback: the PDF's own text and embedded images ───────────────────

async function convertFromTextLayer(pdfPath: string, key: string, pageCount: number, signal?: AbortSignal) {
	const text = await pdfExtract(pdfPath, "all");
	const parts = text.split(/^--- Page (\d+) ---$/m).slice(1);
	const raw: { page: number; text: string }[] = [];
	for (let i = 0; i < parts.length; i += 2) raw.push({ page: Number(parts[i]), text: (parts[i + 1] ?? "").trim() });
	// Tidy the text (running headers, false headings, label soup), asking a
	// model once about headings the rules cannot settle.
	let cleaned = cleanPaperText(raw);
	const doubtful = cleaned.uncertain.filter((u) => u.page > 1);
	const engine = doubtful.length > 0 ? paperConverterModels.cheap?.() : undefined;
	if (engine) {
		try {
			const timeout = AbortSignal.timeout(OUTLINE_REVIEW_TIMEOUT_MS);
			const settled = cleaned.pages.flatMap((p) => p.text.split("\n").filter((l) => /^#{1,3}\s/.test(l)).map((l) => l.replace(/^#+\s+/, "")));
			const drop = await runOutlineReview(cleaned.uncertain, settled, { engine, abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout });
			if (drop.size > 0) cleaned = cleanPaperText(raw, drop);
		} catch (err) {
			if (signal?.aborted) throw err;
			console.error(`[paper-outline ${key}]`, err instanceof Error ? err.message : err);
		}
	}
	const pages = cleaned.pages;
	const markdown = pages.map((p) => `${pageMark(p.page)}\n\n${p.text}`).join("\n\n");
	const onPaper = <T extends { page: number }>(c: T): boolean => c.page >= 1 && c.page <= pageCount;
	const captions = findFigureCaptions(pages).filter(onPaper).slice(0, MAX_FIGURES);
	const tableCaptions = findCaptions(pages, "table").filter(onPaper).slice(0, MAX_TABLES);
	const figures: PaperFigure[] = [];
	const tables: PaperTable[] = tableCaptions.map((t) => ({ number: t.number, ...(t.label ? { label: t.label } : {}), page: t.page, caption: t.caption.slice(0, 160) }));
	const wanted = [...new Set([...captions, ...tableCaptions].map((c) => c.page))].sort((a, b) => a - b);
	if (wanted.length > 0) {
		const layouts = await pageLayouts(pdfPath, wanted).catch((err: unknown) => {
			console.error(`[paper-layout ${key}]`, err instanceof Error ? err.message : err);
			return new Map<number, PageLayout & { images: FractionBox[] }>();
		});
		const rendered = await getHeadless().renderPdfPages(pdfPath, wanted, { dpi: FIGURE_DPI });
		const byPage = new Map(rendered.map((r) => [r.page, r.png]));
		for (const page of wanted) {
			const png = byPage.get(page);
			if (!png) continue;
			const layout = layouts.get(page);
			const onPage = captions.filter((c) => c.page === page);
			// The page's own geometry first; then the older guess from its
			// embedded images alone (plain-numbered figures only).
			const byImages = cropsForPage(onPage.filter((c) => !c.label).map((c) => c.number), layout?.images ?? []);
			for (const caption of onPage) {
				const crop = (layout ? figureRegion(layout, printedId(caption)) : null) ?? (caption.label ? undefined : byImages.get(caption.number));
				const image = crop ? await cropPng(png, crop).catch(() => null) : null;
				const file = `figure-${printedId(caption)}.png`;
				await fs.writeFile(path.join(figuresDir(key), file), image ?? png);
				figures.push({ ...caption, file, ...(image ? { cropped: true } : {}) });
			}
			for (const table of tables.filter((t) => t.page === page)) {
				const crop = layout ? tableRegion(layout, printedId(table)) : null;
				const image = crop ? await cropPng(png, crop).catch(() => null) : null;
				table.file = `table-${printedId(table)}.png`;
				await fs.writeFile(path.join(figuresDir(key), table.file), image ?? png);
				if (image) table.cropped = true;
			}
		}
	}
	return { markdown, figures, tables, cleanup: cleaned.report, converter: "pdf-text" as const };
}

async function renderWholePages(pdfPath: string, key: string, captions: readonly { number: number; label?: string; page: number; caption: string }[]): Promise<PaperFigure[]> {
	if (captions.length === 0) return [];
	const rendered = await getHeadless().renderPdfPages(pdfPath, [...new Set(captions.map((c) => c.page))], { dpi: FIGURE_DPI });
	const byPage = new Map(rendered.map((r) => [r.page, r.png]));
	const figures: PaperFigure[] = [];
	for (const caption of captions) {
		const png = byPage.get(caption.page);
		if (!png) continue;
		const file = `figure-${printedId(caption)}.png`;
		await fs.writeFile(path.join(figuresDir(key), file), png);
		figures.push({ ...caption, file });
	}
	return figures;
}

async function cropPng(png: Buffer | Uint8Array, box: FractionBox): Promise<Buffer> {
	const { createCanvas, loadImage } = await import("@napi-rs/canvas");
	const image = await loadImage(Buffer.from(png));
	const x = Math.round(box.x0 * image.width);
	const y = Math.round(box.y0 * image.height);
	const width = Math.max(1, Math.round((box.x1 - box.x0) * image.width));
	const height = Math.max(1, Math.round((box.y1 - box.y0) * image.height));
	const canvas = createCanvas(width, height);
	canvas.getContext("2d").drawImage(image, x, y, width, height, 0, 0, width, height);
	return canvas.toBuffer("image/png");
}

type Matrix = [number, number, number, number, number, number];
const multiply = (m1: Matrix, m2: Matrix): Matrix => [
	m1[0] * m2[0] + m1[2] * m2[1],
	m1[1] * m2[0] + m1[3] * m2[1],
	m1[0] * m2[2] + m1[2] * m2[3],
	m1[1] * m2[2] + m1[3] * m2[3],
	m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
	m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
];

/**
 * Each page's geometry as fractions of the page: its text lines, everything
 * it draws (painted vector paths and embedded images), and the embedded
 * images alone. Follows the drawing transform through the operator list.
 */
export async function pageLayouts(pdfPath: string, pages: readonly number[]): Promise<Map<number, PageLayout & { images: FractionBox[] }>> {
	const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
	const data = new Uint8Array(await fs.readFile(pdfPath));
	const task = pdfjs.getDocument({ data, standardFontDataUrl: standardFontsDir(), verbosity: 0 });
	const doc = await task.promise;
	const out = new Map<number, PageLayout & { images: FractionBox[] }>();
	const { OPS } = pdfjs;
	try {
		for (const number of pages) {
			if (number < 1 || number > doc.numPages) continue;
			const page = await doc.getPage(number);
			const viewport = page.getViewport({ scale: 1 });
			const base = viewport.transform as Matrix;
			const toBox = (m: Matrix, x0: number, y0: number, x1: number, y1: number): FractionBox => {
				const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => [m[0] * x! + m[2] * y! + m[4], m[1] * x! + m[3] * y! + m[5]]);
				const xs = corners.map((c) => c[0]! / viewport.width);
				const ys = corners.map((c) => c[1]! / viewport.height);
				return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
			};
			const ops = await page.getOperatorList();
			let ctm = base;
			const stack: Matrix[] = [];
			const images: FractionBox[] = [];
			const drawings: FractionBox[] = [];
			for (let i = 0; i < ops.fnArray.length; i++) {
				const fn = ops.fnArray[i];
				const args = ops.argsArray[i] as unknown[] | null;
				if (fn === OPS.save) stack.push(ctm);
				else if (fn === OPS.restore) ctm = stack.pop() ?? ctm;
				else if (fn === OPS.transform && args) ctm = multiply(ctm, args.slice(0, 6).map(Number) as Matrix);
				else if (fn === OPS.paintFormXObjectBegin) {
					stack.push(ctm);
					const matrix = args?.[0];
					if (matrix && (matrix as ArrayLike<number>).length === 6) ctm = multiply(ctm, Array.from(matrix as ArrayLike<number>) as Matrix);
				} else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
				else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
					// An image fills the unit square under the current transform.
					const box = toBox(ctm, 0, 0, 1, 1);
					images.push(box);
					drawings.push(box);
				} else if (fn === OPS.constructPath && args) {
					// [the paint operator, the path, its bounds]. A path that is
					// only a clip (endPath) paints nothing.
					const bounds = args[2] as ArrayLike<number> | undefined;
					if (args[0] !== OPS.endPath && bounds && bounds.length === 4 && Array.from(bounds).every(Number.isFinite)) drawings.push(toBox(ctm, bounds[0]!, bounds[1]!, bounds[2]!, bounds[3]!));
				}
			}
			// Text lines: items joined up to each end-of-line mark.
			const content = await page.getTextContent();
			const lines: LayoutLine[] = [];
			let text = "";
			let box: FractionBox | null = null;
			const flush = (): void => {
				if (box && text.trim()) lines.push({ text: text.trim(), box });
				text = "";
				box = null;
			};
			for (const item of content.items as { str?: string; transform?: number[]; width?: number; height?: number; hasEOL?: boolean }[]) {
				if (typeof item.str !== "string" || !item.transform) continue;
				if (item.str.trim()) {
					const [, , , , x, y] = item.transform as Matrix;
					const itemBox = toBox(base, x, y, x + (item.width ?? 0), y + (item.height ?? 0));
					// A jump back up or far sideways starts a new line even without a mark.
					if (box && (Math.abs(itemBox.y0 - box.y0) > 0.012 || itemBox.x0 < box.x0 - 0.05)) flush();
					box = box ? { x0: Math.min(box.x0, itemBox.x0), y0: Math.min(box.y0, itemBox.y0), x1: Math.max(box.x1, itemBox.x1), y1: Math.max(box.y1, itemBox.y1) } : itemBox;
				}
				text += item.str;
				if (item.hasEOL) flush();
			}
			flush();
			out.set(number, { lines, drawings, images });
		}
	} finally {
		await task.destroy().catch(() => {});
	}
	return out;
}

/** Where each page's embedded images are painted, as fractions of the page. */
export async function pageImageBoxes(pdfPath: string, pages: readonly number[]): Promise<Map<number, FractionBox[]>> {
	return new Map([...(await pageLayouts(pdfPath, pages))].map(([page, layout]) => [page, layout.images]));
}
