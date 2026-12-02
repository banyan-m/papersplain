/**
 * papersplainer: one cheap-model call that settles a paper's doubtful
 * headings when it is read from the PDF's text layer.
 *
 * core/paper-cleanup.ts keeps numbered and standard headings by rule. What
 * is left are short lines in a large font that may be a section title or
 * may be a figure's panel title, a pull quote, a journal banner. The model
 * is shown those with the settled headings around them and names the ones
 * that are NOT section titles. It can only remove doubtful headings: a bad
 * or missing reply leaves the rule-based outline as it is.
 */

import { randomUUID } from "node:crypto";
import type { Message, Usage } from "@earendil-works/pi-ai";
import type { UncertainHeading } from "../../core/paper-cleanup.ts";
import { backgroundCaptureStream, createBackgroundCapture } from "../background-capture.ts";
import type { PiEngine } from "../models.ts";
import { workerRequestStream } from "../worker-request-admission.ts";
import { extractJsonObject } from "./paper-formulas.ts";
import { streamOnce } from "./visual-maker.ts";

const INSTRUCTIONS = [
	"You are tidying the outline of a research paper whose text was extracted from a PDF. Lines printed in a large font were marked as headings, so some are not section titles: a figure's panel title, an axis label, a pull quote, a journal banner, an author line.",
	"",
	"You get the settled outline for context, then a numbered list of doubtful headings with their pages. Reply with ONE JSON object and nothing else:",
	'{"not_headings": [numbers of the doubtful lines that are NOT section titles of the paper]}',
	"",
	"The paper's own title counts as a section title. When unsure, leave the line out of the list.",
].join("\n");

export interface OutlineReviewOptions {
	engine: PiEngine;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
}

/** Which doubtful headings to drop, from the model's reply. Pure. */
export function screenOutlineReview(reply: unknown, uncertain: readonly UncertainHeading[]): Set<number> {
	const list = (typeof reply === "object" && reply !== null ? (reply as { not_headings?: unknown }).not_headings : undefined);
	if (!Array.isArray(list)) return new Set();
	const known = new Set(uncertain.map((u) => u.index));
	return new Set(list.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && known.has(n)));
}

/** One review call. Throws on provider failure or abort. */
export async function runOutlineReview(uncertain: readonly UncertainHeading[], settled: readonly string[], opts: OutlineReviewOptions): Promise<Set<number>> {
	const sessionId = randomUUID();
	const capture = createBackgroundCapture({ role: "demoBuilder", runId: sessionId });
	const streamEngine = { ...opts.engine, streamFn: backgroundCaptureStream(workerRequestStream(opts.engine.streamFn), capture) };
	const messages: Message[] = [{
		role: "user",
		content: [
			"Settled outline:",
			...(settled.length > 0 ? settled.slice(0, 80).map((s) => `- ${s}`) : ["(none)"]),
			"",
			"Doubtful headings:",
			...uncertain.map((u) => `${u.index}. (p. ${u.page}) ${u.title}`),
		].join("\n"),
		timestamp: Date.now(),
	}];
	const reply = await streamOnce(streamEngine, INSTRUCTIONS, messages, [], sessionId, opts.engine.level, opts.abortSignal, undefined, capture);
	opts.onUsage?.(reply.usage);
	const text = reply.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("");
	return screenOutlineReview(extractJsonObject(text), uncertain);
}
