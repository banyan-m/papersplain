import * as path from "node:path";
import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute, type ImageFileResult } from "../tool-execute.ts";
import type { ShowImageDetails } from "../../core/contracts.ts";
import type { ChatStore } from "../../core/ports.ts";
import { findByPrintedId, printedId } from "../../core/paper-cache.ts";
import { chatPaperKey, figuresDir, readManifest } from "../subagents/paper-cache-store.ts";
import { loadAppImage } from "./learner-image.ts";

/**
 * papersplainer: paper_figure. Shows one of the paper's own figures in the
 * session: the figure cut out of the paper when it was converted (or, when
 * it could not be cut out, the PDF page that carries it), kept in the
 * paper's cache. Instant and model-free. The image is shown to the learner
 * only; the guide reads figures through the pdf tool.
 */

/** A printed id: 3, "3", "M.1", "A.12". */
export const printedIdInput = (what: string) => Type.Union([Type.Integer({ minimum: 1 }), Type.String({ minLength: 1, maxLength: 12 })], { description: what });

const paperFigureInput = Type.Object({
	figure: Type.Optional(printedIdInput("The figure's number or id as printed in the paper (Figure 3 → 3, Figure M.1 → \"M.1\").")),
	table: Type.Optional(printedIdInput("Instead of a figure: the id of a table to show as an image (Table 2 → 2, Table A.9 → \"A.9\").")),
});

/** One of the session's paper's figures, loaded and saved as a snapshot of
 *  this chat. Throws with a message the guide can act on. */
export async function loadPaperFigure(ctx: { chatId: string; chatStore: Pick<ChatStore, "saveImageSnapshot"> }, figure: number | string, signal?: AbortSignal) {
	const key = chatPaperKey(ctx.chatId);
	if (!key) throw new Error("no paper has been read in this session yet; call `paper` on it first");
	const figures = readManifest(key)?.figures;
	if (!figures) throw new Error("the paper's figures are still being collected; continue, and try again in a moment");
	if (figures.length === 0) throw new Error("no numbered figure captions were found in this PDF, so there are no figures to show");
	const found = findByPrintedId(figures, figure);
	if (!found) throw new Error(`there is no Figure ${figure}; this paper's figures are: ${figures.map(printedId).join(", ")}`);
	const image = await loadAppImage(path.join(figuresDir(key), found.file), signal);
	ctx.chatStore.saveImageSnapshot(ctx.chatId, image.snapshotId, image);
	return { found, image };
}

/** One of the paper's tables as an image, saved as a snapshot of this chat. */
export async function loadPaperTable(ctx: { chatId: string; chatStore: Pick<ChatStore, "saveImageSnapshot"> }, table: number | string, signal?: AbortSignal) {
	const key = chatPaperKey(ctx.chatId);
	if (!key) throw new Error("no paper has been read in this session yet; call `paper` on it first");
	const tables = (readManifest(key)?.document?.tables ?? []).filter((t) => t.file);
	if (tables.length === 0) throw new Error("no table of this paper is stored as an image; its tables are in the section text (read them with `paper`)");
	const found = findByPrintedId(tables, table);
	if (!found?.file) throw new Error(`there is no Table ${table}; this paper's tables are: ${tables.map(printedId).join(", ")}`);
	const image = await loadAppImage(path.join(figuresDir(key), found.file), signal);
	ctx.chatStore.saveImageSnapshot(ctx.chatId, image.snapshotId, image);
	return { found: { ...found, file: found.file }, image };
}

export function createPaperFigureTool(ctx: { chatId: string; chatStore: Pick<ChatStore, "saveImageSnapshot"> }): AgentTool<typeof paperFigureInput> {
	return {
		name: "paper_figure",
		label: "paper_figure",
		description:
			"Show one of the paper's own figures (or, with `table`, one of its tables) to the learner, with its caption. Instant. " +
			"Use it whenever you explain a figure, so he sees what you are describing. You are not sent the image: " +
			"read what a figure shows (axes, panels, values) with the pdf tool. Available once `paper` has returned the outline.",
		parameters: paperFigureInput,
		execute: serverExecute("paper_figure", paperFigureInput, async ({ figure, table }, { signal }): Promise<ImageFileResult> => {
			if ((figure === undefined) === (table === undefined)) throw new Error("give exactly one of `figure` or `table`");
			const what = figure !== undefined ? "Figure" : "Table";
			const { found, image } = figure !== undefined ? await loadPaperFigure(ctx, figure, signal) : await loadPaperTable(ctx, table!, signal);
			const caption = `${what} ${printedId(found)}${found.page ? ` (page ${found.page})` : ""}${found.caption ? `: ${found.caption}` : ""}`;
			const shown = found.cropped ? `the ${what.toLowerCase()} itself` : `the whole of page ${found.page}, which carries it (say which part of the page to look at)`;
			const details: ShowImageDetails = {
				path: found.file,
				caption,
				mimeType: image.mimeType,
				snapshotId: image.snapshotId,
				width: image.width,
				height: image.height,
			};
			return { text: `Shown to the learner: ${shown}. ${caption}`, details };
		}),
	};
}
