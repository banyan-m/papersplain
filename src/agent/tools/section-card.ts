import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { ChatStore } from "../../core/ports.ts";
import { MAX_ANGLE_WORDS, MAX_SUMMARY_WORDS, normalizeStepCard, type SectionCardDetails } from "../../core/section-card.ts";
import { beatClipName, findPart, type PaperStoryboard } from "../../core/model-storyboard.ts";
import { printedId } from "../../core/paper-cache.ts";
import { animationsDir, chatPaperKey, readManifest } from "../subagents/paper-cache-store.ts";
import { chatRendersDir } from "../subagents/render-env.ts";
import { loadPaperFigure, printedIdInput } from "./paper-figure.ts";

/**
 * papersplainer: `section`. One step of the walkthrough as a card: one small
 * idea seen from five fixed angles (always the same colours, in the same
 * order), a line tying them together, the clip of just this movement of the
 * model, and a strip showing where in the whole model the step sits.
 * Instant and model-free; clips and figures come from the paper's cache.
 */

const angle = (what: string) => Type.String({ minLength: 1, description: `${what} At most ${MAX_ANGLE_WORDS} words. Markdown and $math$ are allowed.` });

const sectionInput = Type.Object({
	title: Type.String({ minLength: 1, maxLength: 120, description: "The step's one idea, in plain words (\"Genes are ranked by how much the cell expresses them\")." }),
	kicker: Type.Optional(Type.String({ maxLength: 60, description: "Where this is in the paper: \"Methods · p. 4\"." })),
	part: Type.Optional(Type.String({ maxLength: 80, description: "Which part of the breakdown this step belongs to (its id, title or number). \"all\" for the recap. Leave out on a paper with no breakdown." })),
	beat: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: "Which movement of that part this step explains (1 = its first step). Its clip is shown on the card when it has been rendered." })),
	figure: Type.Optional(printedIdInput("Only when one of the paper's figures is about THIS step and nothing else (a results plot for a results step). Never a whole multi-panel figure for a step that is about one of its panels.")),
	layout: Type.Optional(Type.Union([Type.Literal("stack"), Type.Literal("side")], { description: "\"side\" pins a figure beside the angles. Only with figure." })),
	angles: Type.Object({
		goal: angle("Why this step exists, as a chain in real terms: to get X (what the paper ultimately predicts or measures) we need Y, and this step turns Z into Y. Say what goes in and what comes out as real things (a cell's gene counts, a protein's sequence), not jargon."),
		plain: angle("The same step as an everyday analogy, with no technical words."),
		data: angle("The same step as what concretely happens to the data: what goes in, what is done to it, what comes out, with sizes. When the card shows a clip, say what to watch in it."),
		example: angle("The same step pushed through a tiny example with actual items or numbers."),
		paper: angle("The same step in the paper's own notation and terms, each symbol decoded, with the page."),
	}, { description: "The SAME step from five angles. Each angle restates the one idea differently; none adds a new step." }),
	summary: Type.String({ minLength: 1, description: `One or two sentences tying the five angles together: the one thing to remember. At most ${MAX_SUMMARY_WORDS} words.` }),
});

/** The paper's breakdown for this chat, if it has one. */
function storyboardOf(chatId: string): { key: string; storyboard: PaperStoryboard } | null {
	const key = chatPaperKey(chatId);
	const storyboard = key ? readManifest(key)?.storyboard : undefined;
	return key && storyboard && storyboard.parts.length > 0 ? { key, storyboard } : null;
}

export function createSectionTool(ctx: { chatId: string; chatStore: Pick<ChatStore, "saveImageSnapshot"> }): AgentTool<typeof sectionInput> {
	return {
		name: "section",
		label: "section",
		description:
			"Present one step of the walkthrough as a card: one small idea from five angles (why, plain words, the data, a worked example, the paper's terms), " +
			"a summary tying them together, the clip of just this movement and where it sits in the whole model. Instant. " +
			"The card is the explanation: do not repeat it in prose afterwards. Read the section with `paper` first.",
		parameters: sectionInput,
		execute: serverExecute("section", sectionInput, async (input, { signal }): Promise<{ text: string; details: SectionCardDetails }> => {
			const card = normalizeStepCard(input);
			let details: SectionCardDetails = card;
			const notes: string[] = [];

			const found = input.part !== undefined ? storyboardOf(ctx.chatId) : null;
			if (input.part !== undefined && !found) notes.push("this paper has no breakdown, so no model strip or clip is shown");
			if (found) {
				const { key, storyboard } = found;
				const parts = storyboard.parts.map((p) => p.title);
				if (input.part!.trim().toLowerCase() === "all") {
					details = { ...details, whole: { parts, current: null } };
				} else {
					const part = findPart(storyboard, input.part!);
					if (!part) throw new Error(`there is no part "${input.part}"; this paper's parts are: ${storyboard.parts.map((p) => p.id).join(", ")}, or "all" for the recap`);
					details = { ...details, whole: { parts, current: storyboard.parts.indexOf(part) } };
					if (input.beat !== undefined) {
						if (input.beat > part.steps.length) throw new Error(`part "${part.id}" has ${part.steps.length} movements; beat ${input.beat} does not exist`);
						const render = storyboard.renders?.[part.id];
						if (render?.state === "ready" && render.beats?.includes(input.beat)) {
							const file = beatClipName(part.id, input.beat);
							const target = path.join(chatRendersDir(ctx.chatId), file);
							try {
								await fs.mkdir(chatRendersDir(ctx.chatId), { recursive: true });
								await fs.copyFile(path.join(animationsDir(key), file), target);
								details = { ...details, clip: { file, beat: input.beat, part: part.title } };
								notes.push(`the clip of movement ${input.beat} ("${part.steps[input.beat - 1]}") is on the card`);
							} catch {
								notes.push("its clip could not be found, so none is shown");
							}
						} else {
							notes.push(render?.state === "rendering" || !render
								? `the clip of this movement is not ready yet (the part's animation is ${render ? "still rendering" : "not dispatched: call animation for it"}), so none is shown`
								: render.state === "failed" ? "the part's animation failed, so no clip is shown" : "this part's animation has no separate movement clips, so none is shown");
						}
					}
				}
			}

			if (input.figure !== undefined) {
				const { found: figure, image } = await loadPaperFigure(ctx, input.figure, signal);
				details = {
					...details,
					figure: {
						number: figure.number,
						cropped: figure.cropped === true,
						path: figure.file,
						...(figure.label ? { label: figure.label } : {}),
						caption: `Figure ${printedId(figure)}${figure.caption ? `. ${figure.caption}` : ""}`,
						mimeType: image.mimeType,
						snapshotId: image.snapshotId,
						width: image.width,
						height: image.height,
					},
				};
				notes.push(figure.cropped ? `Figure ${printedId(figure)} is shown` : `page ${figure.page}, which carries Figure ${printedId(figure)}, is shown whole: say where on it to look`);
			}
			return {
				text: `Shown to the learner as a step card: "${card.title}"${notes.length > 0 ? `; ${notes.join("; ")}` : ""}. Do not restate it. Add at most one line, then stop and wait.`,
				details,
			};
		}),
	};
}
