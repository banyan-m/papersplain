/**
 * papersplainer: writing the final test on a paper (core/paper-test.ts).
 * One call to the main tutoring model (rigour matters more than cost here):
 * 20 multiple-choice questions at a rigorous undergraduate level, from the
 * paper's own text, weighted toward what earlier attempts got wrong.
 */

import { randomUUID } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import { normalizeTestQuestions, TEST_OPTIONS, TEST_SIZE, type TestQuestion } from "../../core/paper-test.ts";
import { backgroundCaptureStream, createBackgroundCapture } from "../background-capture.ts";
import type { PiEngine } from "../models.ts";
import { providerEventObserver } from "../provider-events.ts";
import { workerRequestStream } from "../worker-request-admission.ts";
import { extractJsonObject } from "./paper-formulas.ts";
import { streamOnce } from "./visual-maker.ts";

/** How much of the paper's text the writer is given. */
export const TEST_PAPER_CHARS = 90_000;

export const TEST_INSTRUCTIONS = [
	`You write the final test on one scientific paper (usually machine learning applied to biology) for a learner who has just been taken through it. Passing it (${Math.round(0.8 * 100)}% or more) is the only way to show he has understood the paper.`,
	"",
	`Write exactly ${TEST_SIZE} multiple-choice questions at a RIGOROUS UNDERGRADUATE level: the standard of a demanding upper-level university exam, not a reading-comprehension quiz.`,
	"",
	"What the questions test:",
	"- Understanding, not recall. Never ask for an author, a year, a dataset's name, or a number that could only be memorised. A number may appear when the question is about what it means or what follows from it.",
	"- Cover the whole paper: the problem and why it is hard, what goes in and comes out of the model, each step of the method and why it is built that way, the training objective, how it was evaluated, what the results show and how strongly, and the limitations.",
	"- Mix the kinds: mechanism (what happens to the data at a step), reasoning (why this design rather than an obvious alternative, what would break without it), application (push a small concrete example through a step and say what comes out), interpretation (what a result does and does not show), and transfer (what would change in a modified setting).",
	"- At least five questions require working something out, not recognising it.",
	"- Each question stands alone: give in its text any setup it needs.",
	"",
	"The options:",
	`- Exactly ${TEST_OPTIONS} options, one correct. Every option is a bare claim of similar length and grammar; no reasoning inside any option.`,
	"- Each wrong option is what someone holding a specific, believable misconception would choose. None can be ruled out without understanding the paper. No \"all of the above\" or \"none of the above\".",
	"- Spread the correct answer's position evenly across the four places.",
	"",
	"Reason out each answer before you commit it: write the explanation (why the correct option is right and the most tempting wrong one is wrong, citing the paper's section or page) and only then set `answer`.",
	"",
	"Return ONE JSON object and nothing else:",
	'{"questions": [{"topic": "a few words naming the part of the paper", "question": "...", "options": ["...", "...", "...", "..."], "explanation": "...", "answer": 0}]}',
	"`answer` is the 0-based index of the correct option. Inline math as $...$ is allowed.",
].join("\n");

export interface TestWriterInput {
	title: string;
	paperText: string;
	/** The walkthrough's steps, so the test covers what was taught. */
	steps: string[];
	/** From the notebook: what he got wrong or was confused by. */
	shaky: string[];
	/** Questions missed in earlier attempts ("topic: question"). */
	missed: string[];
	/** Every question asked in earlier attempts, not to be repeated. */
	asked: string[];
}

export function testWriterMessage(input: TestWriterInput): string {
	return [
		`The paper: "${input.title}".`,
		"",
		...(input.steps.length > 0 ? ["The walkthrough took him through these steps:", ...input.steps.map((s, i) => `${i + 1}. ${s}`), ""] : []),
		...(input.shaky.length > 0 ? ["What he was shaky on during the walkthrough:", ...input.shaky.map((s) => `- ${s}`), ""] : []),
		...(input.missed.length > 0
			? ["He has taken this test before and got these wrong. About half of the new questions should test the same ideas from a different angle (never the same question reworded):", ...input.missed.map((s) => `- ${s}`), ""]
			: []),
		...(input.asked.length > 0 ? ["Questions already asked in earlier attempts (write new ones):", ...input.asked.map((s) => `- ${s}`), ""] : []),
		"The paper's text:",
		"",
		input.paperText.slice(0, TEST_PAPER_CHARS),
	].join("\n");
}

/** Throws on provider failure; resolves null when two replies were unusable. */
export async function writePaperTest(input: TestWriterInput, opts: { engine: PiEngine; abortSignal?: AbortSignal; chatId?: string }): Promise<TestQuestion[] | null> {
	const engine = opts.engine;
	for (let attempt = 0; attempt < 2; attempt++) {
		const sessionId = randomUUID();
		const capture = createBackgroundCapture({ role: "teacher", runId: sessionId, sourceId: opts.chatId });
		const streamEngine = { ...engine, streamFn: backgroundCaptureStream(workerRequestStream(engine.streamFn), capture) };
		const messages: Message[] = [{ role: "user", content: testWriterMessage(input), timestamp: Date.now() }];
		const reply = await streamOnce(streamEngine, TEST_INSTRUCTIONS, messages, [], sessionId, engine.level, opts.abortSignal,
			opts.chatId ? providerEventObserver(opts.chatId, "job:paperTest") : undefined, capture);
		const text = reply.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("");
		const questions = normalizeTestQuestions(extractJsonObject(text), () => randomUUID().slice(0, 8));
		if (questions) return questions;
	}
	return null;
}
