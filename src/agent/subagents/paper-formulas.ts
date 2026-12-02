import { readPaperMarkdown } from "./paper-document.ts";
import { randomUUID } from "node:crypto";
import type { Message, Usage } from "@earendil-works/pi-ai";
import { piEngineFor, type PiEngine } from "../models.ts";
import { providerEventObserver } from "../provider-events.ts";
import { backgroundCaptureStream, createBackgroundCapture } from "../background-capture.ts";
import { workerRequestStream } from "../worker-request-admission.ts";
import { normalizeFormulaCard, type FormulaCardInput } from "../../core/formula.ts";
import { FORMULAS_VERSION, type PaperFormulas } from "../../core/paper-cache.ts";
import { countNumberedEquations } from "../../core/paper-cleanup.ts";
import type { PaperSection } from "../../core/paper-document.ts";
import { formulaLatexProblems } from "../formula-check.ts";
import { FORMULA_LIBRARY, LIBRARY_NAME, libraryIndex } from "../formulas/library.ts";
import { streamOnce } from "./visual-maker.ts";
import { pdfExtract } from "./pdf-ops.ts";
import { readManifest, updateManifest } from "./paper-cache-store.ts";

/**
 * papersplainer: the per-paper formula pass (owner, 2026-11-19).
 *
 * When a paper is first read, one model call on the cheap slot goes over its
 * text and prepares formula cards for it: which library cards the paper
 * uses, and new cards for its own key equations. The result is kept in the
 * paper's cache, so every later conversation on the paper (any mode) can
 * show them at once.
 *
 * The model returns DATA and nothing here trusts it: every card goes through
 * the same validation and KaTeX check as a card the guide writes by hand,
 * and anything that would not draw is dropped. A failed pass leaves the
 * paper without prepared cards; the guide can still write cards itself.
 *
 * Text only: equations that survive in the PDF's text layer as garbled
 * symbols are a known weak spot (the model is told to skip what it cannot
 * read rather than guess).
 */

export const MAX_PAPER_CARDS = 12;
/** Across all passes over one paper. */
export const MAX_TOTAL_CARDS = 20;
export const MAX_FORMULA_PASSES = 4;
const OPENING_CHARS = 30_000;
const WINDOW_CHARS = 60_000;
/** About 20k tokens of paper text: enough for the methods of most papers. */
const MAX_PAPER_CHARS = 80_000;

const INSTRUCTIONS = [
	"You prepare interactive formula cards for one research paper. You are given the paper's text (extracted from the PDF, so equations may be garbled) and a library of ready-made cards.",
	"",
	"Reply with ONE JSON object and nothing else:",
	'{ "library": ["name", ...], "cards": { "short-name": { ...card... }, ... } }',
	"",
	"library: names from the library list whose formula this paper actually uses or builds on (for example its loss, its activation, its noise schedule, its scoring function). At most 12. Only names from the list.",
	"",
	`cards: at most ${MAX_PAPER_CARDS} new cards for the paper's OWN key equations that the library does not cover: the ones a reader must understand to follow the method. Skip definitions with nothing to vary, and skip any equation you cannot read with confidence. Fewer good cards are better than many weak ones. The key is a short lowercase name with hyphens that includes the equation number when the paper gives one ("eq-3-loss").`,
	"",
	"A card:",
	'{ "title": string, "caption": one plain sentence saying what the formula does and where it is in the paper ("Eq. 3, p. 5"),',
	'  "latex": KaTeX source in the PAPER\'S notation. Mark each number the reader should vary with \\tangle{name}. Wrap each part worth explaining in \\note{name}{...}; wrapping exactly one \\tangle gives the note that parameter\'s colour.',
	'  "parameters": { name: { "value": number, "min_value": number, "max_value": number, "step": number, "label": plain name, optional "display": "symbol" with "symbol": LaTeX } }  (one per \\tangle name, at most 6; names use letters, digits, underscores),',
	'  "notes": { name: short explanation }  (one per \\note name, at most 6; **bold** and inline $math$ allowed),',
	'  "plot": { "kind": "curve", "x": { "label", "min", "max" }, "y": { "min", "max" }, "curves": [{ "expr", "label" }] }  (1 to 4 curves; expr gives y from x and the parameter names)',
	'       or { "kind": "bars", "y": { "min", "max" }, "bars": [{ "label", "expr" }] }  (2 to 12 bars; expr uses the parameter names) }',
	"",
	"Expressions use + - * / ^, comparisons, and: exp log log2 log10 sqrt abs sign floor ceil round sin cos tan sinh cosh tanh pow min max sigmoid relu softplus step clamp if erf gamma lgamma binom normpdf normcdf, with constants pi and e. No other names.",
	"Mark two or three parameters per card, not every symbol. Choose ranges the paper's own values fall inside. Give y a fixed min and max so the curve visibly moves.",
	"Every card needs at least one note and a plot. In JSON, write each LaTeX backslash as two backslashes.",
].join("\n");

/**
 * The parts of a paper the formula pass reads. A paper's equations are
 * mostly in its methods, which in a long paper sit far past any fixed cut
 * from the start (Michael's 92-page report, 2026-12-02: the methods began at
 * character 76,500 of an 80,000-character cut, and one card came out). So:
 * the opening, for what the paper is about and which library cards it uses,
 * then every section that carries numbered equations, packed into windows.
 * A paper with no numbered equations gets the single pass over its start.
 * Pure — exported for tests.
 */
export function formulaWindows(markdown: string, sections: readonly PaperSection[]): string[] {
	const withEquations = sections.filter((s) => countNumberedEquations(markdown.slice(s.start, s.end)) > 0);
	if (withEquations.length === 0) return [markdown];
	const windows: string[] = [];
	const openingEnd = Math.min(markdown.length, OPENING_CHARS);
	const opening = markdown.slice(0, openingEnd);
	let current = "";
	for (const section of withEquations) {
		// What the opening already shows in full is not sent twice.
		if (section.end <= openingEnd) continue;
		const text = `## ${section.title}${section.page ? ` (p. ${section.page})` : ""}\n\n${markdown.slice(section.start, section.end).slice(0, WINDOW_CHARS)}`;
		if (current && current.length + text.length > WINDOW_CHARS) { windows.push(current); current = ""; }
		current += (current ? "\n\n" : "") + text;
	}
	if (current) windows.push(current);
	const note = "[The paper's opening, for context. Its equations are in the sections that follow.]";
	// The opening rides with the first window when both fit; else it goes alone.
	if (windows.length > 0 && opening.length + windows[0]!.length <= MAX_PAPER_CHARS - 200) windows[0] = `${note}\n\n${opening}\n\n[The sections of the paper that carry numbered equations:]\n\n${windows[0]}`;
	else windows.unshift(opening);
	return windows.slice(0, MAX_FORMULA_PASSES);
}

export interface PaperFormulaPassOptions {
	engine?: PiEngine;
	/** Names of cards earlier passes over this paper already prepared. */
	prepared?: readonly string[];
	abortSignal?: AbortSignal;
	chatId?: string;
	onUsage?: (usage: Usage) => void;
	library?: Readonly<Record<string, FormulaCardInput>>;
}

export interface PaperFormulaPassResult extends PaperFormulas {
	/** Cards the model proposed that were dropped, with the first reason each. */
	rejected: { name: string; reason: string }[];
}

/** The first balanced JSON object in a reply (models sometimes wrap it in a
 *  code fence or a sentence). Null when there is none. */
export function extractJsonObject(text: string): unknown {
	const start = text.indexOf("{");
	if (start < 0) return null;
	let depth = 0, inString = false, escaped = false;
	for (let i = start; i < text.length; i++) {
		const c = text[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (c === "\\") escaped = true;
			else if (c === '"') inString = false;
			continue;
		}
		if (c === '"') inString = true;
		else if (c === "{") depth++;
		else if (c === "}" && --depth === 0) {
			try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
		}
	}
	return null;
}

/** Keep what is usable from a model's reply: known library names, and cards
 *  that validate and render. Pure — exported for tests. */
export function screenPaperFormulas(reply: unknown, library: Readonly<Record<string, FormulaCardInput>> = FORMULA_LIBRARY): Omit<PaperFormulaPassResult, "createdAt"> {
	const r = (typeof reply === "object" && reply !== null ? reply : {}) as { library?: unknown; cards?: unknown };
	const names = Array.isArray(r.library)
		? [...new Set(r.library.filter((n): n is string => typeof n === "string" && Object.hasOwn(library, n)))].slice(0, 12)
		: [];
	const cards: Record<string, FormulaCardInput> = {};
	const rejected: { name: string; reason: string }[] = [];
	const proposed = typeof r.cards === "object" && r.cards !== null && !Array.isArray(r.cards) ? Object.entries(r.cards as Record<string, unknown>) : [];
	for (const [rawName, card] of proposed) {
		const name = rawName.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
		if (Object.keys(cards).length >= MAX_PAPER_CARDS) { rejected.push({ name: rawName, reason: `more than ${MAX_PAPER_CARDS} cards` }); continue; }
		if (!LIBRARY_NAME.test(name)) { rejected.push({ name: rawName, reason: "the name has no letters or digits" }); continue; }
		if (Object.hasOwn(library, name) || Object.hasOwn(cards, name)) { rejected.push({ name: rawName, reason: "the name is already taken" }); continue; }
		const checked = normalizeFormulaCard(card);
		if (!checked.ok) { rejected.push({ name: rawName, reason: checked.errors[0]! }); continue; }
		const latex = formulaLatexProblems(checked.value);
		if (latex.length > 0) { rejected.push({ name: rawName, reason: latex[0]! }); continue; }
		if (!checked.value.plot || Object.keys(checked.value.notes).length === 0) { rejected.push({ name: rawName, reason: "a card needs a plot and at least one note" }); continue; }
		cards[name] = card as FormulaCardInput;
	}
	return { library: names, cards, rejected };
}

/** One pass over a paper's text. Throws on provider failure or abort; a
 *  reply that is not JSON yields an empty result (nothing prepared). */
export async function runPaperFormulaPass(paperText: string, opts: PaperFormulaPassOptions = {}): Promise<PaperFormulaPassResult> {
	const library = opts.library ?? FORMULA_LIBRARY;
	const engine = opts.engine ?? piEngineFor("demoBuilder");
	const sessionId = randomUUID();
	const capture = createBackgroundCapture({ role: "demoBuilder", runId: sessionId, sourceId: opts.chatId });
	const streamEngine = { ...engine, streamFn: backgroundCaptureStream(workerRequestStream(engine.streamFn), capture) };
	const text = paperText.length > MAX_PAPER_CHARS ? `${paperText.slice(0, MAX_PAPER_CHARS)}\n\n[The paper continues; the rest was cut for length.]` : paperText;
	const messages: Message[] = [
		{
			role: "user",
			content: [
				`Library cards (name: title): ${libraryIndex(library)}`,
				...(opts.prepared && opts.prepared.length > 0 ? ["", `Cards already prepared from other parts of this paper (do not repeat them): ${opts.prepared.join(", ")}`] : []),
				"",
				"The paper:",
				"",
				text,
			].join("\n"),
			timestamp: Date.now(),
		},
	];
	const reply = await streamOnce(
		streamEngine,
		INSTRUCTIONS,
		messages,
		[],
		sessionId,
		engine.level,
		opts.abortSignal,
		opts.chatId ? providerEventObserver(opts.chatId, "job:demoBuilder") : undefined,
		capture,
	);
	opts.onUsage?.(reply.usage);
	const replyText = reply.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("");
	return { ...screenPaperFormulas(extractJsonObject(replyText), library), createdAt: new Date().toISOString() };
}

const passes = new Map<string, Promise<PaperFormulas | null>>();

/**
 * Prepare a paper's formula cards once. Later calls for the same paper get
 * the stored result; a pass already running is shared. Resolves null when no
 * model is available for the pass, or it fails: nothing is stored, so a later
 * session on the paper tries again.
 */
export function ensurePaperFormulas(pdfPath: string, key: string, opts: PaperFormulaPassOptions & { engine: PiEngine | undefined }): Promise<PaperFormulas | null> {
	const known = readManifest(key)?.formulas;
	// Cards from an older build's pass (the start of the paper only) are redone once.
	if (known && known.version === FORMULAS_VERSION) return Promise.resolve(known);
	if (!opts.engine) return Promise.resolve(known ?? null);
	const running = passes.get(key);
	if (running) return running;
	const run = (async (): Promise<PaperFormulas | null> => {
		// The converted text when the paper has been converted (better equations
		// from OCR), else the PDF's own text layer.
		const text = readPaperMarkdown(key) ?? (await pdfExtract(pdfPath, "all"));
		if (text.trim() === "") return null; // a scanned PDF: nothing to read here
		const windows = formulaWindows(text, readManifest(key)?.document?.sections ?? []);
		const formulas: PaperFormulas = { library: [], cards: {}, createdAt: new Date().toISOString(), version: FORMULAS_VERSION, passes: 0 };
		for (const window of windows) {
			let result: PaperFormulaPassResult;
			try {
				result = await runPaperFormulaPass(window, { ...opts, prepared: Object.keys(formulas.cards) });
			} catch (err) {
				// The first pass failing leaves nothing to keep; a later one
				// failing keeps what the earlier passes prepared.
				if (formulas.passes === 0 || opts.abortSignal?.aborted) throw err;
				console.error(`[paper-formulas ${key}] pass ${formulas.passes! + 1} of ${windows.length} failed:`, err instanceof Error ? err.message : err);
				break;
			}
			formulas.passes = (formulas.passes ?? 0) + 1;
			if (result.rejected.length > 0) console.error(`[paper-formulas ${key}] dropped ${result.rejected.length} card(s):`, result.rejected.map((r) => `${r.name}: ${r.reason}`).join(" | "));
			formulas.library = [...new Set([...formulas.library, ...result.library])].slice(0, 12);
			for (const [name, card] of Object.entries(result.cards)) {
				if (Object.keys(formulas.cards).length >= MAX_TOTAL_CARDS) break;
				if (!Object.hasOwn(formulas.cards, name)) formulas.cards[name] = card;
			}
		}
		updateManifest(key, pdfPath, (manifest) => { manifest.formulas = formulas; });
		return formulas;
	})()
		.catch((err: unknown) => {
			if (!opts.abortSignal?.aborted) console.error(`[paper-formulas ${key}]`, err);
			return null;
		})
		.finally(() => passes.delete(key));
	passes.set(key, run);
	return run;
}

/** Wired by the server layer: the cheap-slot engine for passes started
 *  outside a job (the `paper` tool's first read). */
export const paperFormulaEngine: { current?: () => PiEngine | undefined } = {};

/**
 * Start the formula pass in the background once a paper's text exists;
 * never throws. Until 2026-12-02 the pass ran only when the guide happened
 * to send the PDF to the `pdf` reader, so a paper read with `paper` alone
 * got no cards, and cards from an older build were never redone.
 */
export function kickPaperFormulas(pdfPath: string, key: string, chatId?: string): void {
	let engine: PiEngine | undefined;
	try { engine = paperFormulaEngine.current?.(); } catch { engine = undefined; }
	if (!engine) return;
	void ensurePaperFormulas(pdfPath, key, { engine, chatId }).catch(() => null);
}
