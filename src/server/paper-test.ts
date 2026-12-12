/**
 * papersplainer: the final test on a paper, server side (core/paper-test.ts
 * holds the shapes and grading). Attempts are kept per subject in
 * `<data>/paper-tests/<subjectId>.json`; the correct answers stay here
 * until an attempt is submitted. Writing a test is one model call, run in
 * the background: the Practice tab polls `testState` until it is ready.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { PATHS } from "../../config.ts";
import {
	gradeAttempt,
	gradedView,
	missedTopics,
	openAttempt,
	publicAttempt,
	testSummary,
	type GradedTestAttempt,
	type PublicTestAttempt,
	type SubjectTests,
	type TestSummary,
} from "../core/paper-test.ts";
import { outlineOf } from "../core/subject-progress.ts";
import type { PiEngine } from "../agent/models.ts";
import { chatPaperKey } from "../agent/subagents/paper-cache-store.ts";
import { readPaperMarkdown } from "../agent/subagents/paper-document.ts";
import { writePaperTest } from "../agent/subagents/paper-test.ts";
import { stores } from "./stores.ts";

/** The main tutoring model, resolved from settings (wired by chat-handler). */
export const paperTestEngine: { current?: () => PiEngine | undefined } = {};

const testsDir = () => path.join(/* turbopackIgnore: true */ PATHS.data, "paper-tests");
const testsFile = (subjectId: string) => path.join(testsDir(), `${subjectId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`);

export function readTests(subjectId: string): SubjectTests {
	try {
		const parsed = JSON.parse(fs.readFileSync(testsFile(subjectId), "utf8")) as SubjectTests;
		return Array.isArray(parsed.attempts) ? parsed : { attempts: [] };
	} catch {
		return { attempts: [] };
	}
}

function writeTests(subjectId: string, tests: SubjectTests): void {
	fs.mkdirSync(testsDir(), { recursive: true });
	const file = testsFile(subjectId);
	fs.writeFileSync(`${file}.tmp`, JSON.stringify(tests));
	fs.renameSync(`${file}.tmp`, file);
}

/** Forget a subject's tests (when the subject is deleted). */
export function deleteTests(subjectId: string): void {
	fs.rmSync(testsFile(subjectId), { force: true });
}

const writing = new Map<string, Promise<void>>();
const failures = new Map<string, string>();

export interface TestState {
	state: "none" | "writing" | "open" | "failed";
	/** The attempt to take (state "open"). */
	attempt?: PublicTestAttempt;
	/** The latest submitted attempt, fully revealed. */
	lastGraded?: GradedTestAttempt;
	summary: TestSummary;
	/** Why writing failed, or why a test cannot be written yet. */
	message?: string;
	/** False until the paper has been read in the walkthrough. */
	available: boolean;
}

function paperOf(subjectId: string): { key: string; title: string; steps: string[]; chatId: string } | null {
	const subject = stores.subjectStore.getSubject(subjectId);
	if (!subject || subject.kind !== "paper") return null;
	for (const mode of ["walkthrough", "practice", "chat"] as const) {
		const chatId = subject.chats[mode];
		const key = chatId ? chatPaperKey(chatId) : null;
		if (chatId && key && readPaperMarkdown(key)) {
			const walkthrough = subject.chats.walkthrough ? stores.chatStore.getChat(subject.chats.walkthrough) : null;
			return { key, title: subject.title, steps: walkthrough ? outlineOf(walkthrough.messages)?.sections ?? [] : [], chatId };
		}
	}
	return null;
}

export function testState(subjectId: string): TestState {
	const tests = readTests(subjectId);
	const summary = testSummary(tests);
	const graded = [...tests.attempts].reverse().find((a) => a.score !== undefined);
	const lastGraded = graded ? gradedView(graded) ?? undefined : undefined;
	const base = { summary, ...(lastGraded ? { lastGraded } : {}), available: paperOf(subjectId) !== null };
	const open = openAttempt(tests);
	if (open) return { ...base, state: "open", attempt: publicAttempt(open) };
	if (writing.has(subjectId)) return { ...base, state: "writing" };
	const failure = failures.get(subjectId);
	if (failure) return { ...base, state: "failed", message: failure };
	return { ...base, state: "none", ...(base.available ? {} : { message: "Read the paper in the walkthrough first: the test is written from it." }) };
}

/** Start writing a fresh attempt in the background. Returns the state right after. */
export function startTest(subjectId: string): TestState {
	if (writing.has(subjectId) || openAttempt(readTests(subjectId))) return testState(subjectId);
	const paper = paperOf(subjectId);
	if (!paper) return testState(subjectId);
	let engine: PiEngine | undefined;
	try { engine = paperTestEngine.current?.(); } catch { engine = undefined; }
	if (!engine) {
		failures.set(subjectId, "No tutoring model is configured (Settings → Models).");
		return testState(subjectId);
	}
	failures.delete(subjectId);
	const run = (async () => {
		try {
			const tests = readTests(subjectId);
			const notebook = stores.subjectStore.getSubject(subjectId)?.notebook;
			const questions = await writePaperTest({
				title: paper.title,
				paperText: readPaperMarkdown(paper.key) ?? "",
				steps: paper.steps,
				shaky: notebook?.shaky ?? [],
				missed: missedTopics(tests),
				asked: tests.attempts.flatMap((a) => a.questions.map((q) => q.question)).slice(-60),
			}, { engine: engine!, chatId: paper.chatId });
			if (!questions) {
				failures.set(subjectId, "The model's test could not be used twice in a row. Try again.");
				return;
			}
			const latest = readTests(subjectId);
			latest.attempts.push({ id: randomUUID().slice(0, 12), createdAt: new Date().toISOString(), questions });
			writeTests(subjectId, latest);
		} catch (error) {
			failures.set(subjectId, error instanceof Error ? error.message : String(error));
		} finally {
			writing.delete(subjectId);
		}
	})();
	writing.set(subjectId, run);
	return testState(subjectId);
}

/** Test seam: wait for a background write to finish. */
export async function settleTestWriting(subjectId: string): Promise<void> {
	await writing.get(subjectId);
}

export class TestSubmitError extends Error {}

/** Grade the open attempt. Throws TestSubmitError when there is none, or it is not this one. */
export function submitTest(subjectId: string, attemptId: string, picks: readonly (number | null)[]): GradedTestAttempt {
	const tests = readTests(subjectId);
	const open = openAttempt(tests);
	if (!open || open.id !== attemptId) throw new TestSubmitError("This test is no longer open.");
	if (picks.length !== open.questions.length) throw new TestSubmitError(`Expected ${open.questions.length} answers.`);
	const graded = gradeAttempt(open, picks, new Date().toISOString());
	tests.attempts[tests.attempts.length - 1] = graded;
	writeTests(subjectId, tests);
	return gradedView(graded)!;
}
