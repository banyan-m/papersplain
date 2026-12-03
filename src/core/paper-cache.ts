/**
 * papersplainer: the per-paper cache's shapes and pure helpers.
 *
 * A paper's cache holds material every session on that paper can reuse:
 * the pages that carry its figures (rendered from the PDF, with captions)
 * and a small toy dataset in the study's own file formats. The cache is
 * keyed by the PDF's content, so two sessions on the same file share it.
 */

import type { FormulaCardInput } from "./formula.ts";
import { captionOf, compareLabels } from "./paper-cleanup.ts";
import type { PaperStoryboard } from "./model-storyboard.ts";
import type { PaperDocument } from "./paper-document.ts";

export interface PaperFigure {
	/** The figure's number as printed ("Figure 3" → 3); 0 when its printed
	 *  id is not a plain number, in which case `label` carries it. */
	number: number;
	/** The printed id when it is not a plain number ("M.1", "A.12", "S3"). */
	label?: string;
	/** 1-based PDF page carrying the caption. */
	page: number;
	/** The caption's opening text. */
	caption: string;
	/** The image, under the cache's figures folder: the figure itself when
	 *  `cropped`, otherwise a PNG of the whole page. */
	file: string;
	cropped?: boolean;
}

export interface ToyDataFile {
	name: string;
	/** Format family the checker recognised ("fastq", "vcf", "bam", "hdf5", …) or "unchecked". */
	format: string;
	bytes: number;
	/** True when the file was parsed back and passed its format's checks. */
	checked: boolean;
	/** What the checker counted ("8 records", "3 samples × 20 genes"). */
	summary: string;
	/** The file's opening lines (text), or a listing of its contents (binary). */
	preview: string;
}

export interface ToyData {
	title: string;
	files: ToyDataFile[];
	/** The maker's notes: what each file stands for in the study. */
	notes?: string;
	createdAt: string;
}

export interface PaperManifest {
	key: string;
	/** Where the PDF was read from when the cache was created. */
	source: string;
	createdAt: string;
	/** Absent until figure extraction has run; empty when it found none. */
	figures?: PaperFigure[];
	toy?: ToyData;
	/** Absent until the formula pass has run for this paper. */
	formulas?: PaperFormulas;
	/** The model broken into parts an animation can follow (core/model-storyboard.ts). */
	storyboard?: PaperStoryboard;
	/** Absent until the paper has been converted to Markdown (paper.md beside
	 *  this manifest). core/paper-document.ts. */
	document?: PaperDocument;
}

/** Formula cards prepared for one paper (agent/subagents/paper-formulas.ts):
 *  the library cards it uses, and cards for its own equations by name. */
export interface PaperFormulas {
	library: string[];
	cards: Record<string, FormulaCardInput>;
	createdAt: string;
	/** FORMULAS_VERSION when prepared; an older result is prepared again. */
	version?: number;
	/** How many parts of the paper were read (model calls made). */
	passes?: number;
}

/** 2: the pass reads every section with numbered equations, not only the
 *  paper's first 80,000 characters. */
export const FORMULAS_VERSION = 2;

/** "name: title; …" for a paper's own prepared cards. */
export function paperFormulaIndex(formulas: PaperFormulas | undefined): string {
	return formulas ? Object.entries(formulas.cards).map(([name, card]) => `${name}: ${card.title}`).join("; ") : "";
}

/** A safe cache file name: one path segment, no leading dot. */
export function isCacheFileName(name: string): boolean {
	return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(name) && !name.includes("..");
}

/** A cache key: the PDF's content hash prefix, or a session-scoped fallback. */
export function isPaperKey(key: string): boolean {
	return /^[a-f0-9]{16}$/.test(key) || /^chat-[A-Za-z0-9_-]{1,80}$/.test(key);
}

export interface FigureCaption {
	number: number;
	label?: string;
	page: number;
	caption: string;
}

/** A figure's or table's printed id: "3", "M.1". */
export const printedId = (item: { number: number; label?: string }): string => item.label ?? String(item.number);

/** The item a model's reference names: 3, "3", "Figure 3", "m.1", "Fig. S2". */
export function findByPrintedId<T extends { number: number; label?: string }>(items: readonly T[], ref: string | number): T | undefined {
	const wanted = String(ref).replace(/^(?:supplementary\s+|extended\s+data\s+)?(?:figure|fig\.?|table)\s*/i, "").replace(/[.:\s]+$/, "").trim().toLowerCase();
	return items.find((item) => printedId(item).toLowerCase() === wanted);
}

/**
 * Find figure (or table) captions in a paper's page texts. A caption is a
 * line that STARTS with "Figure N" / "Fig. N" / "Table N" followed by a
 * separator (".", ":", "|"); in-text references ("as shown in Figure 2") do
 * not start a line and are skipped. The first caption for each id wins.
 * Ids may carry a section prefix ("Figure M.1", "Table A.9", "Fig. S2").
 */
export function findCaptions(pages: readonly { page: number; text: string }[], kind: "figure" | "table"): FigureCaption[] {
	const found = new Map<string, FigureCaption>();
	for (const { page, text } of pages) {
		const lines = text.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const m = captionOf(lines[i]!);
			if (!m || m.kind !== kind || found.has(m.label)) continue;
			// A caption often wraps: take following non-empty lines up to a blank
			// one. (Text-layer conversions arrive with each caption already
			// joined into one paragraph: core/paper-cleanup.ts.)
			let caption = m.rest.replace(/[*_]+/g, "").trim();
			for (let j = i + 1; j < lines.length && caption.length < 400; j++) {
				const next = lines[j]!.trim();
				if (!next || captionOf(next)) break;
				caption += ` ${next.replace(/[*_]+/g, "")}`;
			}
			caption = caption.replace(/\s+/g, " ").trim();
			const plain = /^\d+$/.test(m.label);
			found.set(m.label, { number: plain ? Number(m.label) : 0, ...(plain ? {} : { label: m.label }), page, caption: caption.length > 400 ? `${caption.slice(0, 397)}…` : caption });
		}
	}
	return [...found.values()].sort((a, b) => compareLabels(printedId(a), printedId(b)));
}

export const findFigureCaptions = (pages: readonly { page: number; text: string }[]): FigureCaption[] => findCaptions(pages, "figure");

const CONTEXT_BUDGET = 6000;

/** The text handed to visual makers so they can use the paper's toy data:
 *  each file's name, format and opening lines. Empty when there is none. */
export function toyDataContext(toy: ToyData | undefined, where?: string): string {
	if (!toy || toy.files.length === 0) return "";
	const parts = [
		"Example data for this paper (a small toy dataset in the study's own file formats; values are illustrative, not the study's real data):",
	];
	let used = parts[0]!.length;
	for (const file of toy.files) {
		const head = `\n### ${file.name} (${file.format}; ${file.summary})`;
		const room = CONTEXT_BUDGET - used - head.length;
		if (room < 200) {
			parts.push(`\n(${toy.files.length - (parts.length - 1)} more file(s) not shown.)`);
			break;
		}
		const preview = file.preview.length > room ? `${file.preview.slice(0, room)}\n…` : file.preview;
		parts.push(`${head}\n${preview}`);
		used += head.length + preview.length;
	}
	if (where) parts.push(`\n${where}`);
	return parts.join("\n");
}
