import { randomUUID } from "node:crypto";
import type { Message, Usage } from "@earendil-works/pi-ai";
import { backgroundCaptureStream, createBackgroundCapture } from "../background-capture.ts";
import { piEngineFor, type PiEngine } from "../models.ts";
import { workerRequestStream } from "../worker-request-admission.ts";
import { printedId } from "../../core/paper-cache.ts";
import type { PaperSection } from "../../core/paper-document.ts";
import { MAX_PARTS, MIN_PARTS, normalizeStoryboard, STORYBOARD_VERSION, type PaperStoryboard } from "../../core/model-storyboard.ts";
import { extractJsonObject } from "./paper-formulas.ts";
import { readManifest, updateManifest } from "./paper-cache-store.ts";
import { readPaperMarkdown } from "./paper-document.ts";
import { pdfExtract } from "./pdf-ops.ts";
import { streamOnce } from "./visual-maker.ts";

/**
 * papersplainer: the per-paper model storyboard pass (owner, 2026-12-03).
 *
 * One model call when a paper is first read. It breaks whatever the paper
 * builds into parts and says, for each, what data enters, what happens to
 * it, and what leaves. The result drives the walkthrough's animations
 * (core/model-storyboard.ts) and is kept in the paper's cache, so every
 * later conversation on the paper gets the same breakdown for free.
 *
 * Michael asked for this on 2026-12-03: the walkthrough was explaining a
 * model paper entirely through the paper's own static figures, and never
 * animated the thing the paper is actually about.
 *
 * Every paper gets a pass. A paper with no model gets its method or its
 * experimental cascade instead; a paper where nothing survives validation
 * simply has no storyboard, and the walkthrough proceeds as before.
 */

const MAX_PAPER_CHARS = 80_000;
const OPENING_CHARS = 14_000;
/** Section titles that carry the architecture, in most papers' wording. */
const METHOD_SECTION = /\b(model|method|architecture|approach|pipeline|framework|implementation|design|training|pre-?process|representation|encoder|decoder|network|algorithm|procedure|workflow|assay|protocol)\b/i;

const INSTRUCTIONS = [
	"You break one research paper's machinery into the parts an animation can follow, so a learner can watch data move through it.",
	"",
	"Reply with ONE JSON object and nothing else:",
	'{ "subject": string, "parts": [ { "id": string, "title": string, "summary": string, "input": string, "steps": [string, ...], "output": string, "section": number, "figure": string } ] }',
	"",
	'subject: what this paper builds, in one sentence, named as the paper names it ("CellGemma, an autoregressive model that predicts a cell\'s residual response to a perturbation").',
	"",
	`parts: ${MIN_PARTS} to ${MAX_PARTS} entries in the order a learner should meet them.`,
	'  - The FIRST part must have id "overview": the whole path end to end, each component as one block the data passes through.',
	"  - Each later part is ONE component, opened up: what it does to the data inside it.",
	"  - Choose components that transform the data. A component that is only a name for a loss or a dataset is not a part; a component that reshapes, scores, encodes, selects or combines is.",
	"",
	"For each part:",
	'  id: short lowercase name with hyphens, unique ("gene-tokenizer", "residual-head").',
	"  title: what the learner sees above the animation, at most 90 characters.",
	"  summary: one plain sentence saying what this part is for.",
	"  input: what enters it, with the paper's own notation, names and shapes.",
	"  steps: 2 to 6 beats, in order. Each beat is one MOVEMENT of the data that an animation can show: name the thing on screen, what it starts as, and what it becomes. Write \"the 12 expression values, as bars, slide into rank order, tallest first\" or \"each ranked gene becomes one word token, and the tokens line up as a sentence\"; never \"the data is processed\" or \"the encoder encodes the input\". Say what is compared, sorted, multiplied, dropped or joined, and what changes shape.",
	"  Keep beats SMALL: each beat becomes one step of the learner's walkthrough, explained on its own with its own short clip. One change to the data per beat. Across all the parts after the overview, aim for 10 to 13 beats in total; split a part that needs more into two parts.",
	"  output: what leaves it, again in the paper's notation.",
	"  section: the number of the paper section that describes this part, from the section list you are given. Omit when no one section covers it.",
	'  figure: the printed id of the paper\'s own figure for this part ("1", "M.1"), from the figure list. Omit when none shows it.',
	"",
	"Use the paper's real names, symbols and sizes. Never invent a component the paper does not describe. If the paper builds no model, break down the process it DOES describe: its experimental cascade, its screening pipeline, its analysis. Skip anything you cannot read with confidence rather than guessing.",
].join("\n");

/** The opening plus the sections that describe how the thing works. Pure. */
export function storyboardText(markdown: string, sections: readonly PaperSection[]): string {
	const opening = markdown.slice(0, OPENING_CHARS);
	const wanted = sections.filter((s) => METHOD_SECTION.test(s.title) && s.end - s.start > 400);
	if (wanted.length === 0) return markdown.slice(0, MAX_PAPER_CHARS);
	let out = `${opening}\n\n[The sections describing how it works:]\n`;
	for (const section of wanted) {
		const body = `\n\n${section.page ? `[section ${section.n}, p. ${section.page}]\n\n` : ""}${markdown.slice(section.start, section.end)}`;
		if (out.length + body.length > MAX_PAPER_CHARS) {
			out += body.slice(0, Math.max(0, MAX_PAPER_CHARS - out.length));
			break;
		}
		out += body;
	}
	return out;
}

export interface StoryboardPassOptions {
	engine?: PiEngine;
	abortSignal?: AbortSignal;
	chatId?: string;
	onUsage?: (usage: Usage) => void;
}

/** One pass. Throws on provider failure or abort; null when nothing usable came back. */
export async function runStoryboardPass(text: string, context: string, opts: StoryboardPassOptions = {}): Promise<PaperStoryboard | null> {
	const engine = opts.engine ?? piEngineFor("demoBuilder");
	const sessionId = randomUUID();
	const capture = createBackgroundCapture({ role: "demoBuilder", runId: sessionId, ...(opts.chatId ? { sourceId: opts.chatId } : {}) });
	const streamEngine = { ...engine, streamFn: backgroundCaptureStream(workerRequestStream(engine.streamFn), capture) };
	const messages: Message[] = [{ role: "user", content: [context, "", "The paper:", "", text].join("\n"), timestamp: Date.now() }];
	const reply = await streamOnce(streamEngine, INSTRUCTIONS, messages, [], sessionId, engine.level, opts.abortSignal, undefined, capture);
	opts.onUsage?.(reply.usage);
	const body = reply.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("");
	return normalizeStoryboard(extractJsonObject(body), new Date().toISOString());
}

const passes = new Map<string, Promise<PaperStoryboard | null>>();

/** Whether a pass for this paper is running right now. */
export const storyboardPending = (key: string): boolean => passes.has(key);

/**
 * The paper's storyboard, waiting for a pass that is already running.
 *
 * The pass starts when the paper is first read and takes the better part of
 * a minute, but the guide is handed the paper's outline at once — so on a
 * fresh paper the breakdown is never in that first outline. Rather than tell
 * the guide this paper has no breakdown (which sent it back to the old
 * figure-only walkthrough for good, 2026-12-03), the `animation` tool waits
 * here for the pass that is already in flight.
 */
export async function awaitPaperStoryboard(pdfPath: string, key: string, timeoutMs = 90_000): Promise<PaperStoryboard | null> {
	const known = readManifest(key)?.storyboard;
	if (known?.version === STORYBOARD_VERSION) return known;
	let engine: PiEngine | undefined;
	try { engine = storyboardEngine.current?.(); } catch { engine = undefined; }
	if (!engine) return known ?? null;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = Symbol("timeout");
	try {
		const result = await Promise.race([
			ensurePaperStoryboard(pdfPath, key, { engine }),
			new Promise<typeof expired>((resolve) => { timer = setTimeout(() => resolve(expired), timeoutMs); }),
		]);
		return result === expired ? null : result;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * The paper's storyboard, preparing it once if it is not in the cache. A
 * storyboard from an older build is prepared again.
 */
export function ensurePaperStoryboard(pdfPath: string, key: string, opts: StoryboardPassOptions = {}): Promise<PaperStoryboard | null> {
	const manifest = readManifest(key);
	const known = manifest?.storyboard;
	if (known && known.version === STORYBOARD_VERSION) return Promise.resolve(known);
	if (!opts.engine) return Promise.resolve(known ?? null);
	const running = passes.get(key);
	if (running) return running;
	const run = (async (): Promise<PaperStoryboard | null> => {
		const markdown = readPaperMarkdown(key) ?? (await pdfExtract(pdfPath, "all"));
		if (markdown.trim() === "") return null;
		const document = readManifest(key)?.document;
		const sections = document?.sections ?? [];
		const figures = readManifest(key)?.figures ?? [];
		const context = [
			sections.length > 0 ? `Sections (use these numbers for "section"): ${sections.map((s) => `${s.n}. ${s.title}`).join(" | ")}` : "",
			figures.length > 0 ? `Figures (use these ids for "figure"): ${figures.map((f) => printedId(f)).join(", ")}` : "",
		].filter(Boolean).join("\n");
		const storyboard = await runStoryboardPass(storyboardText(markdown, sections), context, opts);
		if (storyboard) updateManifest(key, pdfPath, (m) => { m.storyboard = storyboard; });
		return storyboard;
	})()
		.catch((err: unknown) => {
			console.error(`[model-storyboard ${key}]`, err instanceof Error ? err.message : err);
			return null;
		})
		.finally(() => { if (passes.get(key) === run) passes.delete(key); });
	passes.set(key, run);
	return run;
}

/** Wired by the server layer: the cheap-slot engine for the pass. */
export const storyboardEngine: { current?: () => PiEngine | undefined } = {};

/** Start the pass in the background once a paper's text exists; never throws. */
export function kickModelStoryboard(pdfPath: string, key: string, chatId?: string): void {
	let engine: PiEngine | undefined;
	try { engine = storyboardEngine.current?.(); } catch { engine = undefined; }
	if (!engine) return;
	void ensurePaperStoryboard(pdfPath, key, { engine, ...(chatId ? { chatId } : {}) }).catch(() => null);
}
