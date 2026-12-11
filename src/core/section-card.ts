/**
 * papersplainer: the section card (Michael, 2026-11-19: the walkthrough was
 * "way too text driven"; 2026-11-24: layout A, with C for big figures).
 * One section of a paper as a reading spread: the paper's figure first, a
 * few short colour-coded points, one takeaway. Pure shapes and the
 * normalizer shared by the tool and the card.
 */

import type { ShowImageDetails } from "./contracts/chat.ts";

/*
 * 2026-12-11 (Michael): "the color codes should be different ways of
 * conceptualizing the same exact information. Not steps." A walkthrough step
 * is now one small idea seen from five fixed angles, always in the same
 * colour and order, closed by a line that ties them together. The figure is
 * replaced by the clip of just this movement and a strip showing where in
 * the whole model the step is.
 */

/** The five angles every walkthrough step is seen from, in order. */
export const SECTION_ANGLES = [
	{ key: "goal", label: "Why this step", tone: "blue" },
	{ key: "plain", label: "In plain words", tone: "green" },
	{ key: "data", label: "What happens to the data", tone: "amber" },
	{ key: "example", label: "Worked example", tone: "rose" },
	{ key: "paper", label: "In the paper's terms", tone: "violet" },
] as const;
export type SectionAngle = (typeof SECTION_ANGLES)[number]["key"];
export const MAX_ANGLE_WORDS = 45;
export const MAX_SUMMARY_WORDS = 40;

export const SECTION_TONES = ["blue", "green", "amber", "rose", "violet"] as const;
export type SectionTone = (typeof SECTION_TONES)[number];
/** "stack": figure above the points (layout A). "side": figure pinned
 *  beside them while they scroll (layout C, for multi-panel figures). */
export type SectionLayout = "stack" | "side";

export const MAX_SECTION_POINTS = 5;
export const MAX_POINT_WORDS = 70;
export const MAX_TAKEAWAY_WORDS = 45;

export interface SectionPoint {
	/** Two or three words naming the point ("The input", "Panel b"). */
	label: string;
	text: string;
	tone: SectionTone;
}

export interface SectionCardDetails {
	title: string;
	/** Small line above the title: where in the paper ("Methods · p. 4"). */
	kicker?: string;
	layout: SectionLayout;
	/** The paper's figure shown with the section, when one was asked for. */
	figure?: ShowImageDetails & { number: number; label?: string; cropped: boolean };
	points: SectionPoint[];
	takeaway: string;
	/** "angles": the points are the five SECTION_ANGLES and the takeaway is
	 *  the line tying them together. Absent on cards from before 2026-12-11. */
	kind?: "angles";
	/** Where the step sits in the whole model: the breakdown's parts, with
	 *  the current one (null: the recap, the whole model at once). */
	whole?: { parts: string[]; current: number | null };
	/** The clip of just this movement (a file under the chat's renders). */
	clip?: { file: string; beat: number; part: string };
}

/** The walkthrough step's input: one idea, five angles, one tying line. */
export interface StepCardInput {
	title: string;
	kicker?: string;
	figure?: number | string;
	layout?: SectionLayout;
	angles: Record<SectionAngle, string>;
	summary: string;
}

/** Clean a step's input into the card's points; throws with a message the model can act on. */
export function normalizeStepCard(input: StepCardInput): Omit<SectionCardDetails, "figure" | "whole" | "clip"> {
	const title = input.title.trim();
	if (!title) throw new Error("title is empty");
	const points: SectionPoint[] = SECTION_ANGLES.map(({ key, label, tone }) => {
		const text = (input.angles?.[key] ?? "").trim();
		if (!text) throw new Error(`the angle "${key}" (${label}) is empty: every step is seen from all five angles`);
		if (words(text) > MAX_ANGLE_WORDS) throw new Error(`the angle "${key}" has ${words(text)} words; the limit is ${MAX_ANGLE_WORDS}. The step is too big: cut it, or split it into two steps.`);
		return { label, text, tone };
	});
	const summary = input.summary.trim();
	if (!summary) throw new Error("summary is empty");
	if (words(summary) > MAX_SUMMARY_WORDS) throw new Error(`the summary has ${words(summary)} words; the limit is ${MAX_SUMMARY_WORDS}.`);
	const kicker = input.kicker?.trim();
	return {
		title,
		...(kicker ? { kicker } : {}),
		layout: input.layout === "side" && input.figure !== undefined ? "side" : "stack",
		points,
		takeaway: summary,
		kind: "angles",
	};
}

export interface SectionCardInput {
	title: string;
	kicker?: string;
	figure?: number | string;
	layout?: SectionLayout;
	points: { label: string; text: string; tone?: SectionTone }[];
	takeaway: string;
}

const words = (s: string): number => s.trim().split(/\s+/).filter(Boolean).length;

/** Clean the tool's input; throws with a message the model can act on. */
export function normalizeSectionCard(input: SectionCardInput): Omit<SectionCardDetails, "figure"> {
	const title = input.title.trim();
	if (!title) throw new Error("title is empty");
	const points = input.points
		.map((p) => ({ label: p.label.trim(), text: p.text.trim(), tone: p.tone }))
		.filter((p) => p.label !== "" && p.text !== "");
	if (points.length === 0) throw new Error("give at least one point with a label and text");
	if (points.length > MAX_SECTION_POINTS) throw new Error(`at most ${MAX_SECTION_POINTS} points: a section with more is two sections`);
	for (const p of points) {
		if (words(p.label) > 5) throw new Error(`the label "${p.label}" is too long: two or three words`);
		if (words(p.text) > MAX_POINT_WORDS) throw new Error(`the point "${p.label}" has ${words(p.text)} words; the limit is ${MAX_POINT_WORDS}. Cut it, or split the section.`);
	}
	const takeaway = input.takeaway.trim();
	if (!takeaway) throw new Error("takeaway is empty");
	if (words(takeaway) > MAX_TAKEAWAY_WORDS) throw new Error(`the takeaway has ${words(takeaway)} words; the limit is ${MAX_TAKEAWAY_WORDS}. One sentence.`);
	const kicker = input.kicker?.trim();
	return {
		title,
		...(kicker ? { kicker } : {}),
		layout: input.layout === "side" && input.figure !== undefined ? "side" : "stack",
		// Each point gets its own colour unless the guide chose one.
		points: points.map((p, i) => ({ label: p.label, text: p.text, tone: p.tone ?? SECTION_TONES[i % SECTION_TONES.length]! })),
		takeaway,
	};
}

export function isSectionCardDetails(value: unknown): value is SectionCardDetails {
	const v = value as Partial<SectionCardDetails> | null | undefined;
	return Boolean(v) && typeof v!.title === "string" && typeof v!.takeaway === "string" && Array.isArray(v!.points)
		&& v!.points.every((p) => p && typeof p.label === "string" && typeof p.text === "string" && (SECTION_TONES as readonly string[]).includes(p.tone));
}
