/**
 * papersplainer: keeping each subject's notebook (core/notebook.ts) up to
 * date. After a turn settles, the newest part of that conversation is
 * folded in by one cheap-model call. Updates for one subject run one at a
 * time; a failed update changes nothing and the next turn retries with the
 * same messages.
 */

import { modeOfChat } from "../core/contracts/subject.ts";
import { transcriptForNotebook } from "../core/notebook.ts";
import { outlineOf } from "../core/subject-progress.ts";
import type { SubjectRecord } from "../core/contracts/subject.ts";
import type { PiEngine } from "../agent/models.ts";
import { runNotebookUpdate } from "../agent/subagents/notebook.ts";
import { stores } from "./stores.ts";

/** The walkthrough's step titles, as its outline last recorded them. */
function walkthroughSteps(subject: SubjectRecord): string[] {
	const id = subject.chats.walkthrough;
	const chat = id ? stores.chatStore.getChat(id) : null;
	return chat ? outlineOf(chat.messages)?.sections ?? [] : [];
}

/** Test seam: a scripted engine for the update call. */
export const notebookModelOverride: { current?: PiEngine } = {};

const queues = new Map<string, Promise<void>>();

/** How the last update for a subject went, for the Progress view. Kept in
 *  memory: it describes this run of the app, and a restart retries anyway. */
export interface NotebookStatus { state: "updating" | "failed"; message?: string; at: string }
const statuses = new Map<string, NotebookStatus>();
export const notebookStatus = (subjectId: string): NotebookStatus | undefined => statuses.get(subjectId);

/** Fold one conversation's unseen messages into its subject's notebook.
 *  Resolves true when the notebook was rewritten. */
export async function updateNotebook(chatId: string, engine?: PiEngine): Promise<boolean> {
	const chat = stores.chatStore.getChat(chatId);
	const subject = chat?.subjectId ? stores.subjectStore.getSubject(chat.subjectId) : null;
	if (!chat || !subject) return false;
	const previous = subject.notebook;
	const mark = previous?.seen[chatId] ?? 0;
	// A record that shrank (compaction) no longer lines up with the mark:
	// re-read its last few messages rather than skip what follows.
	const from = mark > chat.messages.length ? Math.max(0, chat.messages.length - 4) : mark;
	if (chat.messages.length <= from) return false;
	const transcript = transcriptForNotebook(chat.messages, from);
	const seen = { ...(previous?.seen ?? {}), [chatId]: chat.messages.length };
	// Nothing worth a model call (tool chatter only): just move the mark.
	if (!transcript.trim()) {
		if (previous) stores.subjectStore.setNotebook(subject.id, { ...previous, seen });
		return false;
	}
	const next = await runNotebookUpdate(
		{ subjectTitle: subject.title, subjectKind: subject.kind, mode: modeOfChat(chat), previous, transcript, seen, steps: walkthroughSteps(subject) },
		{ engine: engine ?? notebookModelOverride.current, chatId },
	);
	if (!next) return false;
	// The subject may have changed while the model ran: keep marks set since.
	const latest = stores.subjectStore.getSubject(subject.id);
	if (!latest) return false;
	stores.subjectStore.setNotebook(subject.id, { ...next, seen: { ...(latest.notebook?.seen ?? {}), ...next.seen } });
	return true;
}

/**
 * Start an update in the background after a turn; never throws. `engine`
 * resolves the cheap-slot model from settings (the server layer's job: the
 * agent layer cannot read settings). Until 2026-12-02 no engine was passed,
 * so every update failed with "no configured model" and no notebook was
 * ever written outside tests.
 */
export function kickNotebook(chatId: string, engine?: () => PiEngine | undefined): void {
	const subjectId = stores.chatStore.getChat(chatId)?.subjectId;
	if (!subjectId) return;
	const run = (queues.get(subjectId) ?? Promise.resolve())
		.then(async () => {
			const resolved = notebookModelOverride.current ?? engine?.();
			if (!resolved) throw new Error("no model is set for the cheap slot (Settings, Models), so the notebook cannot be updated");
			statuses.set(subjectId, { state: "updating", at: new Date().toISOString() });
			await updateNotebook(chatId, resolved);
			statuses.delete(subjectId);
		})
		.then(() => undefined, (err: unknown) => {
			const message = err instanceof Error ? err.message : String(err);
			statuses.set(subjectId, { state: "failed", message: message.slice(0, 300), at: new Date().toISOString() });
			console.error(`[notebook ${chatId}] update failed:`, message);
		});
	queues.set(subjectId, run);
	void run.finally(() => { if (queues.get(subjectId) === run) queues.delete(subjectId); });
}
