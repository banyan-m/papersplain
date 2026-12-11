import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Message, Tool, ToolResultMessage, Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { processImage, type ProcessImageResult } from "../image-processing/index.ts";
import { piEngineFor, type PiEngine } from "../models.ts";
import { providerEventObserver } from "../provider-events.ts";
import { backgroundCaptureStream, createBackgroundCapture } from "../background-capture.ts";
import { workerRequestStream } from "../worker-request-admission.ts";
import type { ManimResult } from "../../core/contracts.ts";
import { PATHS } from "../../../config.ts";
import { ensureRenderEnv, latexAvailable, runProcess, tail } from "./render-env.ts";
import { snippetAround, streamOnce, toolText } from "./visual-maker.ts";

/**
 * papersplainer: the manim-maker sub-agent. Same doctrine as the
 * visual-maker (verify by looking), for motion: it writes ONE Manim scene,
 * renders a fast preview, LOOKS at frames sampled across the clip, and
 * revises until the animation is correct. Only then is the final-quality
 * clip rendered and delivered.
 *
 * The scene is Python written by a model and executed on this computer in
 * the managed Manim environment. Three limits apply, none of which is a
 * true sandbox: a static check rejects scenes that reach for files, the
 * network, other processes or Python's internals (scene_check.py); the
 * process inherits no secrets from the app's environment; and it runs in a
 * throwaway folder with a time limit.
 */

export const MANIM_SCENE_CLASS = "Explainer";

export interface ManimMakerInput {
	title: string;
	brief: string;
}

/** How much of a clip moves (review_clip.py). */
export interface ClipMotion {
	/** Share of the clip, 0 to 1, in which something on screen changes (final hold excluded). */
	moving: number;
	/** Longest stretch with nothing changing, in seconds. */
	longestStill: number;
	/** Stretches of 2.5 s or more with nothing changing: [from, to] in seconds. */
	stills: [number, number][];
}

/** What one render produced. */
export interface ManimRender {
	/** Absolute path of the mp4. */
	video: string;
	durationSec: number;
	/** Images for the maker to look at, in order: sheets of frames taken every
	 *  half second, then the last frame. `caption` says what each one is. */
	frames: { png: Buffer; atSec: number; caption?: string }[];
	/** Absent when it could not be measured (and from test renderers). */
	motion?: ClipMotion;
	/** Final renders only: the clip cut at each `self.next_section(name)`,
	 *  in order (Manim's --save_sections). */
	sections?: { name: string; video: string; durationSec: number }[];
}

/** Which movement a section name marks: "beat3" → 3. Pure. */
export function beatOfSection(name: string): number | null {
	const match = /^beat(\d{1,2})$/.exec(name.trim());
	return match ? Number(match[1]) : null;
}

/** The bar a preview must clear before it is delivered. */
export const MOTION_BAR = { moving: 0.45, stillSec: 2.5 } as const;

/** Why a clip moves too little to deliver (null = it moves enough, or was not measured). Pure. */
export function motionProblem(motion: ClipMotion | undefined): string | null {
	if (!motion) return null;
	const problems: string[] = [];
	if (motion.moving < MOTION_BAR.moving) {
		problems.push(`something moves during only ${Math.round(motion.moving * 100)}% of the clip (the bar is ${Math.round(MOTION_BAR.moving * 100)}%)`);
	}
	if (motion.stills.length > 0) {
		problems.push(`the screen is frozen for ${MOTION_BAR.stillSec} s or more at ${motion.stills.map(([a, b]) => `${a.toFixed(1)}–${b.toFixed(1)} s`).join(", ")}`);
	}
	return problems.length > 0 ? problems.join("; and ") : null;
}

/** One line on how the clip moves, for the maker. Pure. */
export function motionLine(motion: ClipMotion | undefined): string {
	if (!motion) return "";
	const problem = motionProblem(motion);
	const facts = `Motion: something moves during ${Math.round(motion.moving * 100)}% of the clip; longest still stretch ${motion.longestStill.toFixed(1)} s.`;
	return problem
		? `${facts}\nMOTION CHECK FAILED: ${problem}. This reads as a slideshow. Make the data itself travel, morph, sort or grow through those stretches (see the motion rules), and cut waits that hold a finished picture.`
		: `${facts} Motion check passed.`;
}

/** How many times a correct but static clip is sent back before it is delivered anyway. */
const MOTION_RETRIES = 2;

/** The render seam (tests inject a fake; production runs Manim). */
export interface ManimRenderer {
	/** Null when rendering can work; otherwise why it cannot. */
	prepare(onActivity: (line: string) => void, signal?: AbortSignal): Promise<string | null>;
	render(code: string, quality: "preview" | "final", signal?: AbortSignal): Promise<ManimRender>;
	latex: boolean;
	dispose(): Promise<void>;
}

export interface ManimMakerOptions {
	engine?: PiEngine;
	renderer?: ManimRenderer;
	/** Where the delivered mp4 is written (absolute path). */
	outputPath: string;
	/** Folder of the paper's toy data files; copied beside the scene as data/ for each render. */
	dataDir?: string;
	maxIterations?: number;
	onActivity?: (line: string) => void;
	abortSignal?: AbortSignal;
	onUsage?: (usage: Usage) => void;
	chatId?: string;
}

/** The worked example in the maker's instructions: the kit-based CellGemma scene, without its file header. */
let kitExampleText: string | undefined;
function kitExample(): string {
	if (kitExampleText === undefined) {
		try {
			const source = readFileSync(KIT_EXAMPLE, "utf8");
			kitExampleText = source.slice(Math.max(0, source.indexOf("from manim import"))).trim();
		} catch {
			kitExampleText = "(the example could not be read)";
		}
	}
	return kitExampleText;
}

/** The maker's system prompt (exported for tests). */
export const manimMakerInstructions = (latex: boolean): string => `You are an animation maker for scientific explanations. You receive a brief describing ONE short
animation that explains an idea from a research paper (an algorithm stepping through data, a pipeline, a
transformation, a comparison that unfolds over time), and you return ONE correct, readable Manim animation.
You never see the paper or the conversation; the brief is everything you know.

You do NOT decide what to show; the guide already decided. Your job is faithful, precise animation, and above
everything CORRECTNESS: the animation must not assert anything false. A wrong value in a matrix cell, an arrow
to the wrong element, steps shown out of order are failures even when the clip renders cleanly.

You write Python for Manim Community Edition. Your three tools:
- write_scene({ code }): write the complete Python source (overwrites the previous version).
- edit_scene({ old_text, new_text }): exact-match replacement in the current source; old_text must appear
  EXACTLY ONCE. For anything beyond a one-spot fix, write_scene the whole file again.
- render_scene({}): render a fast preview. You then see sheets of frames taken every half second (each
  frame stamped with its time), the last frame at full size, and a MOTION measure: how much of the clip
  moves and where the screen sits frozen. A render error returns the traceback instead.

Scene requirements:
- Start with \`from manim import *\` and \`from explainer_kit import *\`, and define exactly one scene:
  \`class ${MANIM_SCENE_CLASS}(MovingCameraScene):\` (or \`(Scene)\` when the camera never moves) with a
  \`construct(self)\` method. No other scene classes, no \`if __name__\` block, no config changes.
- Standard library, numpy and the kit only. No network or subprocess access, and no external assets
  (images, SVG files, fonts, sounds). The one exception for files: when the brief lists example data files,
  the scene may READ them from the relative folder data/ (for example open("data/reads.fastq")) and should
  show their real contents instead of retyping them.
- A scene that imports other modules, opens other files, or touches Python internals (getattr, eval, dunder
  attributes) is rejected before it runs; the error lists the lines to change.
- Length: 15 to 40 seconds. Dark default background; labels at font_size 18 or more, captions 28.
${latex
	? "- LaTeX is installed: MathTex and Tex are available for formulas. Use Text for ordinary words."
	: "- LaTeX is NOT installed on this computer: never use MathTex, Tex, or anything that needs LaTeX\n  (including DecimalNumber and Axes numbers with default labels). Write formulas with Text, using Unicode\n  symbols and subscripts where needed. Numbers that change use the kit's live_text or ticker."}

THE KIT. \`explainer_kit\` holds moving pieces that were designed and checked by hand. Build from them
first: they already move well and avoid known rendering bugs. Write your own motion only for what none of
them covers, in the same spirit. (Functions that take \`scene\` play their own animations; the others
return an animation or a mobject.)
  Data as geometry:
  - bar_strip(values, labels, color=, scale=, spacing=, base=) → columns VGroup(bar, label), each with
    .value and .name; grow_strip(strip) animation: bars rise one after another.
  - sort_strip(scene, strip, descending=True): columns arc past each other into order.
  - value_cell(v), value_column(values) (a vector), value_grid(rows) (a matrix): numbers in tinted cells.
  - matvec_sweep(scene, grid, column) → result column: matrix times vector, row by row, products flying
    in and pouring into each result cell. The result's .equals is its "=" sign.
  Tokens and sequences:
  - token_chip(text, color=): one token. bars_to_tokens(scene, strip, y=): each bar collapses into its token.
  - sequence_chips("ACGT…"): letters in coloured squares. slide_window(scene, chips, k, collect_at=, limit=):
    a k-wide window slides along, copying each k-mer out into a column.
  - attention_web(scene, tokens, weights, query=i) → arcs from token i, thick where the weight is high.
    blend_tokens(scene, tokens, weights, text, at) → new chip: the weighted mix flowing into one token.
  The model:
  - model_block(name, width=, height=): a box with a name. stream_into(items, block) animation: items fly in
    and shrink. glow(block) animation: the block's outline lights up while it works.
  - pipeline(names) → .blocks, .arrows; fly_through(scene, packet, pipe, frame=, colors=): a packet travels
    block to block, changing colour at each stage, the camera following when frame is given.
  Points, curves, graphs:
  - fit_points(raw_xy, width=, height=, center=), dot_cloud(points, colors=), move_cloud(scene, cloud,
    new_points, colors=): an embedding shifting, clusters forming.
  - curve(fn, x_range=, width=, height=, origin=, color=) and morph_curve(scene, curve, new_fn, color=):
    a distribution bending into another shape, with no axes and no LaTeX.
  - node_graph({name: (x, y)}, [(a, b), …]) → .nodes, .edges; pass_messages(scene, graph): dots run along
    the edges and the receiving nodes light up.
  Camera, captions, live values:
  - focus(frame, mobject, margin=) animation: the camera glides to and zooms on something.
  - say(scene, old_caption, text, frame) → new caption: one line at the top, sliding out and in, kept
    in place and size while the camera moves (frame=None in a plain Scene; old_caption=None the first time).
  - live_text(fn) and ticker("{:.2f}", tracker): text redrawn every frame, so numbers tick as a
    ValueTracker moves.
  Known traps: never Transform one Text into another (the letters scramble; use say or FadeOut/FadeIn);
  never set_stroke or set_fill on a whole labelled group (it paints the letters too; target the shape, [0]).

MOTION IS THE EXPLANATION. You are making a 3Blue1Brown-style explainer, not slides:
- THE DATA ITSELF MOVES. Every step of the brief is a movement of the thing it is about: bars sort, cells fly
  onto a row and fuse into a sum, tokens stream into a block, points drift into clusters, a curve bends. A
  box that appears with a sentence in it is not a step; the sentence goes in the caption and the box does
  something.
- SOMETHING IS ALWAYS MOVING. Pause (self.wait, 0.5 to 1 s) only right after an idea lands, never between
  every step, and never on a screen that is just text. The motion check rejects clips that move during less
  than ${Math.round(MOTION_BAR.moving * 100)}% of their length or freeze for ${MOTION_BAR.stillSec} s or more before the end.
- THINGS MORPH, THEY DO NOT CUT. When a vector becomes a sequence or a matrix becomes a number, transform
  the SAME object (ReplacementTransform, the kit's pieces) so the eye follows it. FadeOut only what truly
  leaves the story.
- ONE QUANTITY, ONE COLOUR, for the whole clip: a colour per thing the data becomes (the input BLUE, the
  prediction YELLOW, the discarded GREY), plus white text and grey for what is inactive.
- WORDS ARE ONE CAPTION LINE at the top, changed with say() as the story moves on. Short labels sit on
  the objects they name and travel with them. No paragraphs, no bullet lists, no title cards.
- THE CAMERA MAY MOVE. Pan to where the data goes next (MovingCameraScene, frame.animate, focus) rather
  than clearing the screen and starting a new picture.
- SHOW SHAPE, NOT SCALE: a handful of elements standing for many, the real count in the caption or a label.
- FINISH ON THE ANSWER: the last picture is the thing to remember, held about two seconds.
- Keep everything inside the frame (about 14 units wide by 8 high). Nothing may overlap unless intended.
- MOVEMENTS SHOWN ON THEIR OWN: when the brief asks for \`self.next_section("beatN")\` calls, put one at the
  start of each numbered movement exactly as asked. Each movement is also played alone beside the step that
  explains it, so a movement must not depend on a caption or object that the movement before removed.
- One idea, fewest elements. Animate only what the brief specifies; never invent steps. Where the brief
  gives no numbers, small made-up example values are fine; say so in your notes.

A WORKED EXAMPLE of the style, built from the kit (illustrative data; do not copy its content, copy how it
moves):
\`\`\`python
${kitExample()}
\`\`\`

VERIFY BY LOOKING. A successful render only proves the code ran. Read every sheet and check:
- Is each value, label and position correct at that moment? (Correctness comes before everything: a wrong
  number, an arrow to the wrong element or steps out of order are failures however well it moves.)
- Is anything clipped, overlapping, too small, scrambled mid-change, or left on screen after it should go?
- Does the sequence tell the brief's story in order, and does the motion measure pass?

Workflow: plan the layout and the movements, write_scene, render_scene, LOOK critically, fix, and re-render
until it is correct and moves. Never finish without having looked at a render of your FINAL code.

Your FINAL message: 2 to 4 sentences of notes for the guide: what the animation shows, in order, and any
caveats. NEVER the code itself. If you cannot make a correct animation of the brief, say exactly that and why.`;

export function createManimTools(): Record<string, Tool> {
	return {
		write_scene: {
			name: "write_scene",
			description: "Write the complete Manim Python source for the animation (overwrites any previous version).",
			parameters: Type.Object({
				code: Type.String({ description: `Complete Python source defining class ${MANIM_SCENE_CLASS}(MovingCameraScene) or (Scene).` }),
			}),
		},
		edit_scene: {
			name: "edit_scene",
			description:
				"Replace one exact spot in the current source: old_text must appear EXACTLY ONCE and is replaced by new_text. Call write_scene first.",
			parameters: Type.Object({
				old_text: Type.String({ description: "The exact text to replace; must match exactly once." }),
				new_text: Type.String({ description: "The replacement text." }),
			}),
		},
		render_scene: {
			name: "render_scene",
			description: "Render a fast preview of the current source and show you sheets of frames every half second plus a motion measure. No arguments.",
			parameters: Type.Object({}),
		},
	};
}

/** Why a source cannot be rendered as is (null = acceptable). */
export function sceneProblem(code: string): string | null {
	if (!new RegExp(`^class\\s+${MANIM_SCENE_CLASS}\\s*\\(`, "m").test(code))
		return `the source must define \`class ${MANIM_SCENE_CLASS}(Scene):\``;
	if (!/^\s*(from\s+manim\s+import|import\s+manim)/m.test(code)) return "the source must import manim";
	return null;
}

const LOOK_MESSAGE =
	"Here is the preview: sheets of frames taken every half second (read each sheet left to right, then down), then the last frame at full size. Inspect them critically (values, positions, clipping, overlap, order, and what moves between frames):";
const MOTION_SENT_BACK = "The animation is not delivered yet: it moves too little to teach by motion.";
const UNLOOKED_FINISH_MESSAGE =
	"You finished without looking at a render of your final code. Above are frames from its render. If the animation is correct, clean and passes the motion check, reply with just your notes; otherwise fix it and render again.";

export async function runManimMaker(input: ManimMakerInput, opts: ManimMakerOptions): Promise<ManimResult> {
	const title = input.title.trim() || "Animation";
	const brief = input.brief.trim() || "(no brief)";
	const maxIterations = opts.maxIterations ?? 14;
	const failed = (reason: string): ManimResult => ({ title, file: "", notes: `FAILED: ${reason}` });
	const renderer = opts.renderer ?? createManimRenderer({ dataDir: opts.dataDir });

	try {
		const unavailable = await renderer.prepare(opts.onActivity ?? (() => {}), opts.abortSignal);
		if (unavailable) return failed(unavailable);

		const toolDeclarations = Object.values(createManimTools());
		const engine = opts.engine ?? piEngineFor("visualMaker");
		const sessionId = randomUUID();
		const capture = createBackgroundCapture({ role: "visualMaker", runId: sessionId, sourceId: opts.chatId });
		const streamEngine = { ...engine, streamFn: backgroundCaptureStream(workerRequestStream(engine.streamFn), capture) };
		const systemPrompt = manimMakerInstructions(renderer.latex);
		let messages: Message[] = [
			{
				role: "user",
				content: [
					"Brief for ONE animation (from the guide, verbatim; it is everything you know):",
					`Title: ${title}`,
					brief,
					"",
					"Write the scene, render it, look at the frames, iterate until correct, then finish with your notes.",
				].join("\n"),
				timestamp: Date.now(),
			},
		];
		let currentCode: string | null = null;
		let renderedCode: string | null = null;
		let renderedMotion: ClipMotion | undefined;
		let motionRetries = 0;
		let finalText = "";
		let captureError: unknown;

		const look = async (render: ManimRender, lead: string): Promise<Message> => {
			const motion = motionLine(render.motion);
			const content: Extract<Message, { role: "user" }>["content"] = [
				{ type: "text", text: `${lead}\nClip length: ${render.durationSec.toFixed(1)} s.${motion ? `\n${motion}` : ""}` },
			];
			for (const frame of render.frames) {
				const image: ProcessImageResult = await processImage(frame.png, "image/png", {
					resizeOptions: engine.model.inputLimits?.images?.resize,
				});
				if (!image.ok) throw new Error(image.message);
				(content as unknown[]).push({ type: "text", text: frame.caption ?? `Frame at ${frame.atSec.toFixed(1)} s:` });
				(content as unknown[]).push({ type: "image", data: image.data, mimeType: image.mimeType });
			}
			return { role: "user", content, timestamp: Date.now() };
		};

		const deliver = async (): Promise<ManimResult> => {
			if (!currentCode) return failed(`the maker never wrote a scene.${finalText ? ` (${finalText.slice(0, 300)})` : ""}`);
			opts.onActivity?.("rendering final animation");
			const final = await renderer.render(currentCode, "final", opts.abortSignal);
			await fs.mkdir(path.dirname(opts.outputPath), { recursive: true });
			await fs.copyFile(final.video, opts.outputPath);
			// Each marked movement as its own clip, beside the whole one, so a
			// walkthrough step can show just its movement.
			const beats: NonNullable<ManimResult["beats"]> = [];
			const base = opts.outputPath.replace(/\.mp4$/, "");
			for (const section of final.sections ?? []) {
				const beat = beatOfSection(section.name);
				if (beat === null || beats.some((b) => b.beat === beat)) continue;
				const file = `${base}-beat${beat}.mp4`;
				try {
					await fs.copyFile(section.video, file);
					beats.push({ beat, file: path.basename(file), durationSec: section.durationSec });
				} catch {
					// A missing section clip only costs that step its clip.
				}
			}
			return {
				title,
				file: path.basename(opts.outputPath),
				durationSec: final.durationSec,
				...(beats.length > 0 ? { beats } : {}),
				notes: finalText || undefined,
			};
		};

		try {
			for (let iteration = 0; iteration < maxIterations; iteration++) {
				const result = await streamOnce(
					streamEngine,
					systemPrompt,
					messages,
					toolDeclarations,
					sessionId,
					engine.level,
					opts.abortSignal,
					opts.chatId ? providerEventObserver(opts.chatId, "job:visualMaker") : undefined,
					capture,
				);
				opts.onUsage?.(result.usage);
				messages = [...messages, result];

				const toolCalls = result.content.filter((c): c is Extract<typeof c, { type: "toolCall" }> => c.type === "toolCall");
				if (toolCalls.length === 0) {
					finalText = result.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("")
						.trim();
					if (currentCode && renderedCode !== currentCode) {
						let render: ManimRender;
						try {
							opts.onActivity?.("render_scene: inspecting final preview");
							render = await renderer.render(currentCode, "preview", opts.abortSignal);
						} catch (err) {
							if (opts.abortSignal?.aborted) throw err;
							messages = [...messages, {
								role: "user",
								content: `Your final code does not render:\n${errorText(err)}\nFix it with write_scene or edit_scene and render again.`,
								timestamp: Date.now(),
							}];
							continue;
						}
						renderedCode = currentCode;
						renderedMotion = render.motion;
						messages = [...messages, await look(render, UNLOOKED_FINISH_MESSAGE)];
						continue;
					}
					const still = motionProblem(renderedMotion);
					if (still && motionRetries < MOTION_RETRIES) {
						motionRetries++;
						opts.onActivity?.("motion check: sent back for more movement");
						messages = [...messages, {
							role: "user",
							content: `${MOTION_SENT_BACK} ${still}.\nRevise the scene so the data itself moves through those stretches, render it, look, and finish again. Keep everything correct.`,
							timestamp: Date.now(),
						}];
						continue;
					}
					return await deliver();
				}

				const toolResults: ToolResultMessage[] = [];
				let lookMessage: Message | null = null;
				for (const call of toolCalls) {
					if (call.name === "write_scene") {
						const code = (call.arguments as { code?: unknown }).code;
						if (typeof code !== "string" || !code.trim()) {
							toolResults.push(toolText(call.id, call.name, "ERROR: expected the complete Python source in the `code` field."));
							continue;
						}
						const problem = sceneProblem(code);
						if (problem) {
							toolResults.push(toolText(call.id, call.name, `ERROR: ${problem}.`));
							continue;
						}
						currentCode = code;
						opts.onActivity?.(`write_scene: ${code.split("\n").length} lines`);
						toolResults.push(toolText(call.id, call.name, "Saved. Call render_scene to look at it."));
					} else if (call.name === "edit_scene") {
						const edit = call.arguments as { old_text?: unknown; new_text?: unknown };
						if (!currentCode) {
							toolResults.push(toolText(call.id, call.name, "ERROR: nothing to edit; call write_scene first."));
							continue;
						}
						if (typeof edit.old_text !== "string" || typeof edit.new_text !== "string" || !edit.old_text) {
							toolResults.push(toolText(call.id, call.name, "ERROR: expected old_text (non-empty) and new_text strings."));
							continue;
						}
						const occurrences = currentCode.split(edit.old_text).length - 1;
						if (occurrences !== 1) {
							toolResults.push(toolText(call.id, call.name, occurrences === 0
								? `ERROR: old_text not found. Closest line for reference:\n${snippetAround(currentCode, edit.old_text)}`
								: `ERROR: old_text appears ${occurrences} times; it must match EXACTLY ONCE.`));
							continue;
						}
						const edited: string = currentCode.replace(edit.old_text, () => edit.new_text as string);
						const problem = sceneProblem(edited);
						if (problem) {
							toolResults.push(toolText(call.id, call.name, `ERROR: edit not applied; ${problem}.`));
							continue;
						}
						currentCode = edited;
						opts.onActivity?.("edit_scene: applied");
						toolResults.push(toolText(call.id, call.name, "OK. Call render_scene to look at the edited scene."));
					} else if (call.name === "render_scene") {
						if (!currentCode) {
							toolResults.push(toolText(call.id, call.name, "ERROR: nothing to render; call write_scene first."));
							continue;
						}
						try {
							opts.onActivity?.("render_scene: rendering preview");
							const render = await renderer.render(currentCode, "preview", opts.abortSignal);
							lookMessage = await look(render, LOOK_MESSAGE);
							renderedCode = currentCode;
							renderedMotion = render.motion;
							opts.onActivity?.("render_scene: inspecting frames");
							toolResults.push(toolText(call.id, call.name, `Rendered (${render.durationSec.toFixed(1)} s). Frames follow in the next message. Look at them.`));
						} catch (err) {
							if (opts.abortSignal?.aborted) throw err;
							opts.onActivity?.("render_scene: render error");
							toolResults.push(toolText(call.id, call.name, `RENDER ERROR: ${errorText(err)}\nFix the code and render again.`));
						}
					} else {
						toolResults.push(toolText(call.id, call.name, `ERROR: unknown tool "${call.name}". Use write_scene, edit_scene, or render_scene.`));
					}
				}
				for (const toolResult of toolResults) capture?.toolResult(toolResult);
				messages = [...messages, ...toolResults];
				if (lookMessage) messages = [...messages, lookMessage];
			}
			if (currentCode && renderedCode === currentCode) {
				finalText ||= "Iteration limit reached; delivering the last animation the maker looked at.";
				return await deliver();
			}
			return failed(`iteration limit (${maxIterations}) reached without a verified animation.`);
		} catch (err) {
			captureError = err;
			throw err;
		} finally {
			capture?.finish(captureError);
		}
	} catch (err) {
		if (opts.abortSignal?.aborted) throw err;
		return failed(`the maker crashed: ${errorText(err)}`);
	} finally {
		await renderer.dispose().catch(() => {});
	}
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// ─── the production renderer ─────────────────────────────────────────────────

const TOY_DATA = path.join(PATHS.root, "src", "agent", "subagents", "toy-data");
const SCENE_CHECK = path.join(TOY_DATA, "scene_check.py");
/** The kit of moving pieces, copied beside every scene (`from explainer_kit import *`). */
export const EXPLAINER_KIT = path.join(TOY_DATA, "explainer_kit.py");
/** The worked example shown in the maker's instructions. */
const KIT_EXAMPLE = path.join(TOY_DATA, "kit_example.py");
/** Frame sheets and the motion measure, run on every render (PyAV and Pillow come with Manim). */
const REVIEW_CLIP = path.join(TOY_DATA, "review_clip.py");

interface ClipReview {
	duration: number;
	interval: number;
	sheets: { file: string; from: number; to: number }[];
	last: string;
	motion: { moving: number; longest_still: number; stills: [number, number][] };
}

/** The review script's JSON line, or null. Pure. */
export function parseClipReview(stdout: string): ClipReview | null {
	const line = stdout.split("\n").find((l) => l.startsWith("PAPERSPLAINER_REVIEW "));
	if (!line) return null;
	try {
		return JSON.parse(line.slice("PAPERSPLAINER_REVIEW ".length)) as ClipReview;
	} catch {
		return null;
	}
}

export function createManimRenderer(options: { dataDir?: string } = {}): ManimRenderer {
	let python: string | null = null;
	let workDir: string | null = null;
	let renders = 0;
	return {
		latex: latexAvailable(),
		async prepare(onActivity, signal) {
			try {
				python = await ensureRenderEnv("manim", onActivity, signal);
			} catch (err) {
				if (signal?.aborted) throw err;
				return `the Manim environment could not be set up: ${errorText(err)}`;
			}
			workDir = await fs.mkdtemp(path.join(os.tmpdir(), "lh-manim-"));
			return null;
		},
		async render(code, quality, signal) {
			if (!python || !workDir) throw new Error("the renderer was not prepared");
			const dir = path.join(workDir, `r${renders++}`);
			await fs.mkdir(dir, { recursive: true });
			await fs.writeFile(path.join(dir, "scene.py"), code);
			const verdict = await runProcess(python, ["-I", SCENE_CHECK, path.join(dir, "scene.py")], { signal, timeoutMs: 60_000, scrubEnv: true });
			const line = verdict.stdout.split("\n").find((l) => l.startsWith("PAPERSPLAINER_SCENE "));
			if (verdict.code !== 0 || !line) throw new Error(`the scene could not be checked: ${tail(verdict.stderr || verdict.stdout)}`);
			const { problems } = JSON.parse(line.slice("PAPERSPLAINER_SCENE ".length)) as { problems: string[] };
			if (problems.length > 0) {
				throw new Error(`NOT ALLOWED, the scene was not run. A scene may only use manim, numpy and pure-data standard library modules, and may only read files under data/:\n${problems.join("\n")}`);
			}
			if (options.dataDir) await fs.cp(options.dataDir, path.join(dir, "data"), { recursive: true }).catch(() => {});
			await fs.copyFile(EXPLAINER_KIT, path.join(dir, "explainer_kit.py"));
			const run = await runProcess(
				python,
				["-I", "-m", "manim", "render", quality === "final" ? "-qm" : "-ql", ...(quality === "final" ? ["--save_sections"] : []),
					"--disable_caching", "--progress_bar", "none", "--media_dir", path.join(dir, "media"), "-o", "clip", "scene.py", MANIM_SCENE_CLASS],
				{ cwd: dir, signal, timeoutMs: quality === "final" ? 15 * 60_000 : 5 * 60_000, scrubEnv: true },
			);
			if (run.timedOut) throw new Error(`the render timed out (${quality === "final" ? 15 : 5} minutes). Shorten or simplify the animation.`);
			if (run.code !== 0) throw new Error(tail(`${run.stdout}\n${run.stderr}`, 3000));
			const video = await findMp4(path.join(dir, "media"));
			if (!video) throw new Error(`Manim finished but wrote no video. Output:\n${tail(`${run.stdout}\n${run.stderr}`, 1500)}`);
			const framesDir = path.join(dir, "frames");
			await fs.mkdir(framesDir, { recursive: true });
			const sample = await runProcess(python, ["-I", REVIEW_CLIP, video, framesDir], { signal, timeoutMs: 180_000, scrubEnv: true });
			const review = sample.code === 0 ? parseClipReview(sample.stdout) : null;
			if (!review) throw new Error(`reviewing the render failed: ${tail(sample.stderr || sample.stdout)}`);
			const frames: ManimRender["frames"] = [];
			for (const sheet of review.sheets) {
				frames.push({
					png: await fs.readFile(sheet.file),
					atSec: sheet.from,
					caption: `Frames ${sheet.from.toFixed(1)}–${sheet.to.toFixed(1)} s, one every ${review.interval} s:`,
				});
			}
			frames.push({ png: await fs.readFile(review.last), atSec: review.duration, caption: "Last frame, full size:" });
			const motion: ClipMotion = { moving: review.motion.moving, longestStill: review.motion.longest_still, stills: review.motion.stills };
			const sections = quality === "final" ? await readSections(path.dirname(video)) : [];
			return { video, durationSec: review.duration, frames, motion, ...(sections.length > 0 ? { sections } : {}) };
		},
		async dispose() {
			if (workDir) await fs.rm(workDir, { recursive: true, force: true });
			workDir = null;
		},
	};
}

/** The clips Manim's --save_sections wrote beside the video, in order. */
async function readSections(videoDir: string): Promise<NonNullable<ManimRender["sections"]>> {
	const dir = path.join(videoDir, "sections");
	try {
		const index = (await fs.readdir(dir)).find((name) => name.endsWith(".json"));
		if (!index) return [];
		const entries = JSON.parse(await fs.readFile(path.join(dir, index), "utf8")) as { name?: unknown; video?: unknown; duration?: unknown }[];
		return entries
			.filter((e) => typeof e.name === "string" && typeof e.video === "string" && !String(e.video).includes("/"))
			.map((e) => ({ name: String(e.name), video: path.join(dir, String(e.video)), durationSec: Number(e.duration) || 0 }));
	} catch {
		return [];
	}
}

async function findMp4(dir: string): Promise<string | null> {
	let entries: import("node:fs").Dirent[];
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isFile() && entry.name.endsWith(".mp4") && !full.includes("partial_movie_files")) return full;
		if (entry.isDirectory() && entry.name !== "partial_movie_files" && entry.name !== "sections") {
			const nested = await findMp4(full);
			if (nested) return nested;
		}
	}
	return null;
}
