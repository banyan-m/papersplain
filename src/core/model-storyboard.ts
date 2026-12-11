/**
 * papersplainer: the model storyboard (owner, 2026-12-03).
 *
 * When a paper is first read, a background pass breaks whatever the paper
 * builds — a model, a pipeline, an experimental cascade — into its parts and
 * writes, for each, what data enters, what happens to it, and what leaves,
 * in the paper's own notation and shapes. The first part is always an
 * overview of the whole path.
 *
 * Each part becomes one Manim animation in the 3Blue1Brown idiom, rendered
 * one step ahead of the walkthrough and kept in the paper's cache so later
 * conversations on the same paper get it without rendering again.
 *
 * This module is pure: the types, the validation that a model's reply must
 * pass, and the brief handed to the animation maker. Nothing here trusts the
 * model's output — a part that does not validate is dropped, and a paper
 * with no usable parts simply has no storyboard.
 */

/** Bump when the pass changes enough that stored storyboards should be redone. */
/** 2 (2026-12-07): beats written as movements of the data, for the kit-based animations.
 *  3 (2026-12-11): smaller beats, about a dozen in all, each one walkthrough step with its own clip. */
export const STORYBOARD_VERSION = 3;

/** The file one movement of a part is kept in, under the paper's animations folder. Pure. */
export function beatClipName(partId: string, beat: number): string {
	const safe = partId.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 60) || "part";
	return `${safe}-beat${beat}.mp4`;
}

export const MAX_PARTS = 8;
export const MIN_PARTS = 2;
const MAX_STEPS = 6;
const MIN_STEPS = 2;

export interface StoryboardPart {
	/** Stable short name, lowercase with hyphens. "overview" is the first. */
	id: string;
	/** What the learner sees above the animation. */
	title: string;
	/** One sentence: what this part of the paper's machinery does. */
	summary: string;
	/** What enters it, with the paper's notation and shapes. */
	input: string;
	/** What happens to the data, in order. Two to six steps. */
	steps: string[];
	/** What leaves it. */
	output: string;
	/** The paper section number this part explains, from the outline. */
	section?: number;
	/** The paper's own figure that shows this part, by printed id. */
	figure?: string;
}

export interface StoryboardRender {
	state: "rendering" | "ready" | "failed";
	/** File name under the paper cache's `animations` folder, when ready. */
	file?: string;
	durationSec?: number;
	/** The movements (1-based, the part's steps) that also exist as clips on
	 *  their own, named by beatClipName. */
	beats?: number[];
	/** Why it failed, for the guide to pass on in one line. */
	error?: string;
	at: string;
}

export interface PaperStoryboard {
	/** What the paper builds, in one sentence. */
	subject: string;
	parts: StoryboardPart[];
	createdAt: string;
	version?: number;
	/** Render state by part id. Absent until the first render is dispatched. */
	renders?: Record<string, StoryboardRender>;
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const text = (value: unknown, max: number): string | null => {
	if (typeof value !== "string") return null;
	const trimmed = value.replace(/\s+/g, " ").trim();
	return trimmed === "" || trimmed.length > max ? null : trimmed;
};

/**
 * The parts of a model's reply that are usable, in order. Drops anything
 * malformed rather than failing the whole pass. Returns null when fewer than
 * MIN_PARTS survive, which is the signal that this paper has no storyboard.
 */
export function normalizeStoryboard(reply: unknown, createdAt: string): PaperStoryboard | null {
	if (typeof reply !== "object" || reply === null) return null;
	const raw = reply as { subject?: unknown; parts?: unknown };
	const subject = text(raw.subject, 300);
	if (!subject || !Array.isArray(raw.parts)) return null;
	const parts: StoryboardPart[] = [];
	const seen = new Set<string>();
	for (const entry of raw.parts) {
		if (typeof entry !== "object" || entry === null) continue;
		const p = entry as Record<string, unknown>;
		const id = typeof p.id === "string" && SLUG.test(p.id.trim()) && p.id.trim().length <= 40 ? p.id.trim() : null;
		const title = text(p.title, 90);
		const summary = text(p.summary, 300);
		const input = text(p.input, 300);
		const output = text(p.output, 300);
		if (!id || seen.has(id) || !title || !summary || !input || !output) continue;
		if (!Array.isArray(p.steps)) continue;
		const steps = p.steps.map((s) => text(s, 240)).filter((s): s is string => s !== null).slice(0, MAX_STEPS);
		if (steps.length < MIN_STEPS) continue;
		const section = typeof p.section === "number" && Number.isInteger(p.section) && p.section > 0 ? p.section : undefined;
		const figure = typeof p.figure === "string" && p.figure.trim().length > 0 && p.figure.trim().length <= 12 ? p.figure.trim() : undefined;
		seen.add(id);
		parts.push({ id, title, summary, input, steps, output, ...(section ? { section } : {}), ...(figure ? { figure } : {}) });
	}
	// The overview leads, wherever the model listed it — so it is moved to the
	// front BEFORE the list is capped, or a model that saved it for last would
	// have the walkthrough's opening animation dropped.
	const overview = parts.findIndex((p) => p.id === "overview");
	if (overview > 0) parts.unshift(...parts.splice(overview, 1));
	const kept = parts.slice(0, MAX_PARTS);
	if (kept.length < MIN_PARTS) return null;
	return { subject, parts: kept, createdAt, version: STORYBOARD_VERSION };
}

/** The part a reference names: its id, its number in the list, or its title. */
export function findPart(storyboard: PaperStoryboard | null | undefined, ref: string | number): StoryboardPart | undefined {
	if (!storyboard) return undefined;
	const wanted = String(ref).trim().toLowerCase();
	const byIndex = Number(wanted);
	if (Number.isInteger(byIndex) && byIndex >= 1 && byIndex <= storyboard.parts.length) return storyboard.parts[byIndex - 1];
	return storyboard.parts.find((p) => p.id.toLowerCase() === wanted) ?? storyboard.parts.find((p) => p.title.toLowerCase() === wanted);
}

/** How a part stands: not started, rendering, ready, or failed. */
export function renderStateOf(storyboard: PaperStoryboard | null | undefined, id: string): StoryboardRender | undefined {
	return storyboard?.renders?.[id];
}

/**
 * The brief for one part, handed to the animation maker. The maker is told
 * the house style separately (subagents/manim-maker.ts); this is the
 * content: what the paper does, in the paper's own terms.
 */
export function animationBrief(storyboard: PaperStoryboard, part: StoryboardPart): string {
	const lines = [
		`This animation explains one part of ${storyboard.subject}`,
		"",
		`Part: ${part.title}`,
		`What it does: ${part.summary}`,
		"",
		`Data that enters: ${part.input}`,
		"",
		"What happens to it, in this order (one movement of the animation each):",
		...part.steps.map((step, i) => `${i + 1}. ${step}`),
		"",
		`Data that leaves: ${part.output}`,
		"",
		"Follow one concrete example all the way through, small enough to read: a handful of elements, not the paper's full dimensions. Keep the paper's own names for things. Where the paper gives a real size, show it as a label on the object rather than drawing every element.",
		"Show each step as the data itself moving and changing shape, not as a box of text; words go in a one-line caption.",
		"",
		`Each numbered movement is also shown on its own, beside the walkthrough step that explains it. Begin movement N with self.next_section("beatN") — self.next_section("beat1") before anything is drawn, up to self.next_section("beat${part.steps.length}") — so the clip can be cut there. Each movement must make sense when watched alone: bring what it needs on screen at its start, or carry it over from the movement before.`,
	];
	if (part.id === "overview") {
		lines.push("", "This is the overview: show the whole path end to end, each part as a labelled block the data passes through, so the later animations can open one block each. Do not go inside any single block here.");
	}
	return lines.join("\n");
}
