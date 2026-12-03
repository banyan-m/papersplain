import { Type, type Static } from "typebox";
import { animationBrief, findPart, renderStateOf, type StoryboardPart } from "../../core/model-storyboard.ts";
import { awaitPaperStoryboard, storyboardPending } from "../subagents/model-storyboard.ts";
import { chatPaperKey, readManifest } from "../subagents/paper-cache-store.ts";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { JobRecord } from "../../core/contracts.ts";
import type { JobStore } from "../../core/ports.ts";
import { checkLearnerImage } from "./learner-image.ts";
import { resolveSourcePath } from "./fs-shared.ts";
import { resolvePaperOrSourcePath } from "./paper-fetch.ts";

/**
 * Async sub-agent job tools (vision §2.5; W2/W6 kinds + the pi-model
 * protocol). SERVER-EXECUTED: each call creates the job record, fires the
 * background runner (via the injected spawn seam — the agent layer never
 * imports one), and resolves IMMEDIATELY with a fire-and-forget ack. The
 * teacher's turn does NOT end at the call; the result arrives later as a
 * steer message that wakes the teacher in a new turn. See contracts.ts
 * "THE ASYNC PROTOCOL".
 */

/** What the job tools need at execute time (injected by the composition root). */
export interface JobToolContext {
	chatId: string;
	/** Creates the job record (deduped by toolCallId). */
	jobStore: JobStore;
	/** Fire the background runner for a fresh job — fire-and-forget. The
	 *  input rides along because the spawn happens MID-STREAM, before
	 *  onFinish persists the tool part — a transcript scan would race it. */
	spawn: (job: JobRecord, input: JobInput) => void;
	/** Search-provider availability, retained for existing composition seams.
	 *  Research dispatch does not depend on it: web_fetch is keyless and
	 *  web_search reports a missing provider as a recoverable tool result. */
	searchAvailable?: () => boolean;
}

export const researchInputSchema = Type.Object({
	question: Type.String({
		description: "The single research question to answer. Make it specific — the researcher sees nothing else of the lesson.",
	}),
	context: Type.Optional(
		Type.String({
			description: "Why you need this / what the lesson needs it for — focuses the brief. One or two sentences.",
		}),
	),
});

export const demoInputSchema = Type.Object({
	title: Type.String({ description: "Short title for the demo card, e.g. 'Damped harmonic oscillator'." }),
	brief: Type.String({
		description:
			"Precise brief for the builder: the concept, the parameters/controls and what each does, the interactions, and the visual style. " +
			"The builder sees NOTHING else of the lesson — include everything it needs, including necessary formulas and constants.",
	}),
});

export const visualInputSchema = Type.Object({
	brief: Type.String({
		description:
			"Precise brief for ONE static figure: exactly what it must show — coordinates, labels, proportions, orientation. " +
			"The maker sees NOTHING else of the lesson; a wrong or vague brief produces a wrong figure. " +
			"With an image: which features to mark and what each label says.",
	}),
	image: Type.Optional(
		Type.String({
			description:
				"Path to one of the learner's image files (jpg, png, gif, webp, bmp) to annotate — the maker draws on top of it " +
				"instead of drawing from scratch.",
		}),
	),
});

export const pdfInputSchema = Type.Object({
	path: Type.String({ description: "Path to the learner's PDF (relative or absolute), exactly as they gave it." }),
	question: Type.String({
		description:
			"What you need from the document — the specific content, explanation, or answer to extract and brief. " +
			"The reader sees NOTHING else of the lesson.",
	}),
});

export const animationInputSchema = Type.Object({
	part: Type.Union([Type.String({ minLength: 1, maxLength: 40 }), Type.Integer({ minimum: 1 })], {
		description: "Which part of the paper's machinery to animate: its name from the outline's breakdown (\"overview\", \"gene-tokenizer\"), or its number in that list.",
	}),
});

export const manimInputSchema = Type.Object({
	title: Type.String({ description: "Short title for the animation card, e.g. 'Filling the Smith-Waterman matrix'." }),
	brief: Type.String({
		description:
			"Precise brief for ONE short animation (10 to 40 seconds): what is on screen, what moves or changes, in what order, " +
			"and every label and value exactly as it must appear. The maker sees NOTHING else: not the paper, not the conversation. " +
			"Include the concrete example data (sequences, matrices, numbers) the animation should use.",
	}),
});

export const toyDataInputSchema = Type.Object({
	title: Type.String({ description: "Short title for the dataset card, e.g. 'Toy reads, reference and alignments'." }),
	brief: Type.String({
		description:
			"What data the study uses, for a maker that sees NOTHING else: each file type by its real extension (FASTQ, VCF, BAM, .h5ad, …), " +
			"what one record or row holds, how the files relate to each other, and how the paper's method reads them. " +
			"Give a tiny concrete example to model the files on. Say which formats matter most if there are many.",
	}),
});

/**
 * The per-call dispatch: create the job (idempotent by toolCallId), fire the
 * runner, and return the ack. Shared by all three tools — only kind differs.
 */
function dispatch(
	ctx: JobToolContext,
	kind: JobRecord["kind"],
	toolCallId: string,
	ack: string,
	input: JobInput,
): string {
	const existing = ctx.jobStore.findJobByToolCallId(ctx.chatId, toolCallId);
	const job = existing ?? ctx.jobStore.createJob({ kind, chatId: ctx.chatId, toolCallId, input });
	if (!existing) ctx.spawn(job, input);
	return `Dispatched (job ${job.id}). ${ack}`;
}

const RESEARCH_ACK =
	"This call is fire-and-forget: continue your turn and keep teaching — do not wait, poll, or mention waiting. " +
	"The researched brief arrives as a new message when ready and the lesson resumes from it; cite its sources when you use them.";
const DEMO_ACK =
	"This call is fire-and-forget: continue your turn and keep teaching — do not wait, poll, or mention waiting. " +
	"The tested demo arrives as a new message when ready and is rendered in the lesson; teach with it then.";
const VISUAL_ACK =
	"This call is fire-and-forget: continue your turn and keep teaching — do not wait, poll, or mention waiting. " +
	"The verified figure arrives as a new message when ready and is rendered in the lesson; reference it then.";
const PDF_ACK =
	"This call is fire-and-forget: continue your turn and keep teaching — do not wait, poll, or mention waiting. " +
	"The document brief arrives as a new message when ready; weave it into the lesson and cite its pages.";

const MANIM_ACK =
	"This call is fire-and-forget: continue your turn; do not wait, poll, or mention waiting. " +
	"The rendered animation arrives as a new message when ready and plays in the session; explain with it then.";
const TOY_DATA_ACK =
	"This call is fire-and-forget: continue your turn; do not wait, poll, or mention waiting. " +
	"The checked files arrive as a new message with their opening lines; use them in your explanation and your briefs then.";
const TOY_DATA_DESCRIPTION =
	"Dispatch a background sub-agent that makes a SMALL TOY DATASET in the study's own file formats: it writes a generator " +
	"script, runs it, and parses every file back before delivering. Use it ONCE per paper, early, when the paper's method " +
	"consumes data files: it lets you show the learner the form the data comes in and follow a record through the method. " +
	"The files are illustrative, never the study's real data. They are kept with the paper, so a later session reuses them, " +
	"and the visual, manim and demo makers then receive them automatically. ASYNC and fire-and-forget.";
const ANIMATION_DESCRIPTION =
	"Show the learner ONE part of the paper's machinery as an animation, from the breakdown in the paper's outline. " +
	"The brief is already written: pass only which part. Use it as the opening of the section that explains that part — " +
	"the animation IS the explanation of how the data moves, and your section card then says what it means. " +
	"ASYNC and fire-and-forget: it resolves immediately and the animation arrives later as a new message. " +
	"A part already rendered for this paper comes back in seconds; a fresh one takes a minute or more, so dispatch the NEXT " +
	"part as soon as you begin presenting the current one, and it will be waiting.";
const ANIMATION_ACK =
	"The animation arrives as a new message and is shown to the learner. Continue teaching meanwhile: never wait or say you are waiting. " +
	"When it arrives, say in one line what to watch in it.";
const MANIM_DESCRIPTION =
	"Dispatch a background sub-agent that writes ONE short Manim animation, renders it, LOOKS at sampled frames, and revises " +
	"until it is correct. Use it when the idea unfolds over TIME: an algorithm stepping through data, a pipeline stage by " +
	"stage, a transformation. For a static figure use visual; for something the learner should manipulate use demo. " +
	"ASYNC and fire-and-forget: it resolves immediately and the animation arrives later as a new message. " +
	"Rendering takes a minute or more, so dispatch at most one animation per section.";
const RESEARCH_DESCRIPTION =
	"Dispatch a background web-research agent: fact verification, current data, or niche specifics you are not certain about. " +
	"The call is ASYNC and fire-and-forget — it resolves immediately and your turn continues; the research brief arrives later " +
	"as a new message and the lesson resumes from it. Cite the brief's sources when you use them. " +
	"NEVER use it for things you know cold, internal reasoning, or math.";
const DEMO_DESCRIPTION =
	"Dispatch a background sub-agent that BUILDS and headlessly TESTS an interactive teaching instrument — a single-file HTML " +
	"demo (parameter sweep, simulation, animation, sampling) rendered live in the lesson. Use it when the concept is DYNAMIC: " +
	"something to sweep, animate, or sample is better experienced than described. " +
	"The call is ASYNC and fire-and-forget — it resolves immediately and your turn continues; the tested demo arrives later " +
	"as a new message. Write a precise brief: concept, controls, interactions, style.";
const VISUAL_DESCRIPTION =
	"Dispatch a background sub-agent that hand-authors ONE precise SVG figure, renders it, LOOKS at the render, and iterates " +
	"until correct. Use it for exact spatial pictures auto-layout diagrams can't do: coordinate geometry, number lines, vectors, " +
	"function plots, physical layouts. For flows/relations/taxonomies write mermaid inline instead. " +
	"Pass `image` (a learner image file) to have the maker annotate that picture — arrows, outlines, labels — instead. Local image paths follow File access settings; use ls to discover allowed folders. " +
	"The call is ASYNC and fire-and-forget — it resolves immediately and your turn continues; the verified figure arrives later " +
	"as a new message.";
const PDF_DESCRIPTION =
	"Dispatch a background sub-agent that READS a learner-provided PDF on your behalf (triage, targeted extraction, visual page " +
	"reading for equations and diagrams) and returns a brief with page citations. Use it when the learner gives you a PDF path " +
	"and you need its CONTENT for the lesson. The call is ASYNC and fire-and-forget — it resolves immediately and your turn " +
	"continues; the brief arrives later as a new message. For quick looks at plain text or image files, use the read tool " +
	"directly instead of dispatching. Local PDF paths follow File access settings; use ls to discover allowed folders.";

/**
 * Per-request job tool registry: each tool closes over the composition root's
 * context (chatId + jobStore + the spawn seam), so concurrent chats never
 * share state. chat-handler wires it each turn; tests wire their own.
 *
 * Research remains available without a search-provider key; the role's
 * existing user-toggle filtering still applies outside this registry.
 */
export function jobTools(ctx: JobToolContext): Record<string, AgentTool<any>> {
	return {
		research: {
			name: "research",
			label: "research",
			description: RESEARCH_DESCRIPTION,
			parameters: researchInputSchema,
			execute: serverExecute("research", researchInputSchema, (input, { toolCallId }) =>
				dispatch(ctx, "research", toolCallId, RESEARCH_ACK, input),
			),
		},
		demo: {
			name: "demo",
			label: "demo",
			description: DEMO_DESCRIPTION,
			parameters: demoInputSchema,
			execute: serverExecute("demo", demoInputSchema, (input, { toolCallId }) => dispatch(ctx, "demo", toolCallId, DEMO_ACK, input)),
		},
		visual: {
			name: "visual",
			label: "visual",
			description: VISUAL_DESCRIPTION,
			parameters: visualInputSchema,
			// An unusable image path fails the CALL (no job is created), so the
			// teacher corrects the path in the same turn.
			execute: serverExecute("visual", visualInputSchema, async (input, { toolCallId, signal }) => {
				if (!ctx.jobStore.findJobByToolCallId(ctx.chatId, toolCallId) && input.image !== undefined) await checkLearnerImage(input.image);
				signal?.throwIfAborted();
				return dispatch(ctx, "visual", toolCallId, VISUAL_ACK, input);
			}),
		},
		pdf: {
			name: "pdf",
			label: "pdf",
			description: PDF_DESCRIPTION,
			parameters: pdfInputSchema,
			execute: serverExecute("pdf", pdfInputSchema, (input, { toolCallId }) => {
				// Admission uses the current boundary; the queued reader checks
				// again at job start. Preserve raw args/history and replay IDs.
				if (!ctx.jobStore.findJobByToolCallId(ctx.chatId, toolCallId)) resolvePaperOrSourcePath(input.path);
				return dispatch(ctx, "pdf", toolCallId, PDF_ACK, input);
			}),
		},
	};
}

/** papersplainer: the paper job tools (the Manim animation, the toy dataset). Kept
 *  out of jobTools so the teach and practice registries stay as they were;
 *  only the paper guide registers these. */
export function renderJobTools(ctx: JobToolContext): Record<string, AgentTool<any>> {
	return {
		animation: {
			name: "animation",
			label: "animation",
			description: ANIMATION_DESCRIPTION,
			parameters: animationInputSchema,
			execute: serverExecute("animation", animationInputSchema, async ({ part }, { toolCallId }) => {
				const key = chatPaperKey(ctx.chatId);
				if (!key) throw new Error("no paper has been read in this conversation yet; call `paper` on it first");
				// The breakdown is prepared in the background when the paper is
				// first read, so the first call here usually arrives while that
				// pass is still running: wait for it rather than report none.
				const source = readManifest(key)?.source;
				const storyboard = source ? await awaitPaperStoryboard(source, key) : readManifest(key)?.storyboard ?? null;
				if (!storyboard || storyboard.parts.length === 0) {
					throw new Error(
						storyboardPending(key)
							? "the paper's breakdown is still being prepared. Carry on teaching and call `animation` again in a moment."
							: "this paper has no animation breakdown; use `manim` with your own brief instead",
					);
				}
				const found = findPart(storyboard, part);
				if (!found) throw new Error(`there is no part "${part}"; this paper's parts are: ${storyboard.parts.map((p: StoryboardPart) => p.id).join(", ")}`);
				const failed = renderStateOf(storyboard, found.id);
				if (failed?.state === "failed") throw new Error(`"${found.id}" could not be animated (${failed.error ?? "the render failed"}); explain it without the animation, or use \`manim\` with your own brief`);
				return dispatch(ctx, "manim", toolCallId, ANIMATION_ACK, { title: found.title, brief: animationBrief(storyboard, found), part: found.id });
			}),
		},
		manim: {
			name: "manim",
			label: "manim",
			description: MANIM_DESCRIPTION,
			parameters: manimInputSchema,
			execute: serverExecute("manim", manimInputSchema, (input, { toolCallId }) => dispatch(ctx, "manim", toolCallId, MANIM_ACK, input)),
		},
		toy_data: {
			name: "toy_data",
			label: "toy_data",
			description: TOY_DATA_DESCRIPTION,
			parameters: toyDataInputSchema,
			execute: serverExecute("toy_data", toyDataInputSchema, (input, { toolCallId }) => dispatch(ctx, "dataset", toolCallId, TOY_DATA_ACK, input)),
		},
	};
}

export type ResearchInput = Static<typeof researchInputSchema>;
export type DemoInput = Static<typeof demoInputSchema>;
export type VisualInput = Static<typeof visualInputSchema>;
export type PdfInput = Static<typeof pdfInputSchema>;
export type ManimInput = Static<typeof manimInputSchema>;
export type ToyDataInput = Static<typeof toyDataInputSchema>;
/** Any job tool's dispatch-time input. */
/** A `manim` job that renders one storyboard part, filed in the paper's cache. */
export type AnimationInput = ManimInput & { part: string };
export type JobInput = ResearchInput | DemoInput | VisualInput | PdfInput | ManimInput | AnimationInput | ToyDataInput;
