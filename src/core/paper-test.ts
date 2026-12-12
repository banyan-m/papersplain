/**
 * papersplainer: the final test on a paper (Michael, 2026-12-11): "you can
 * only get full completion if you pass a series of multiple choice
 * questions (lets say around 20) with at least 80% score, at a rigorous
 * undergrad level." It lives in the Practice tab; every attempt is a fresh
 * set of 20, weighted toward what was missed before.
 *
 * The correct answers never leave the server before an attempt is
 * submitted: the learner is sent publicQuestions(), and grading happens
 * here. Pure shapes and functions; storage and generation are server-side.
 */

export const TEST_SIZE = 20;
export const PASS_MARK = 0.8;
export const TEST_OPTIONS = 4;

export interface TestQuestion {
	id: string;
	/** The part of the paper it tests, a few words ("the ranking step"). */
	topic: string;
	question: string;
	options: string[];
	/** 0-based index of the correct option. */
	answer: number;
	/** Why the correct option is correct, shown after submitting. */
	explanation: string;
}

export interface TestAttempt {
	id: string;
	createdAt: string;
	questions: TestQuestion[];
	/** Set on submit: the picked option per question (null: left blank). */
	answers?: (number | null)[];
	submittedAt?: string;
	/** 0 to 1, set on submit. */
	score?: number;
}

export interface SubjectTests {
	attempts: TestAttempt[];
}

/** What the learner sees of an open attempt: no answers, no explanations. */
export interface PublicTestAttempt {
	id: string;
	createdAt: string;
	questions: { id: string; topic: string; question: string; options: string[] }[];
}

/** A submitted attempt, with everything revealed. */
export interface GradedTestAttempt {
	id: string;
	score: number;
	passed: boolean;
	submittedAt: string;
	questions: (TestQuestion & { picked: number | null; correct: boolean })[];
}

export interface TestSummary {
	/** Submitted attempts. */
	attempts: number;
	/** Best score so far, 0 to 1, or null before the first submission. */
	best: number | null;
	passed: boolean;
	last: number | null;
}

function text(value: unknown, max: number): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/** Screen the model's reply into exactly TEST_SIZE well-formed questions, or null. Pure. */
export function normalizeTestQuestions(reply: unknown, makeId: (n: number) => string): TestQuestion[] | null {
	const raw = (reply as { questions?: unknown } | null)?.questions;
	if (!Array.isArray(raw)) return null;
	const out: TestQuestion[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (out.length === TEST_SIZE) break;
		const q = item as Record<string, unknown>;
		const question = text(q.question, 1200);
		const options = Array.isArray(q.options) ? q.options.map((o) => text(o, 400)) : [];
		const answer = typeof q.answer === "number" && Number.isInteger(q.answer) ? q.answer : -1;
		const explanation = text(q.explanation, 1200);
		if (!question || options.length !== TEST_OPTIONS || options.some((o) => !o) || new Set(options).size !== TEST_OPTIONS) continue;
		if (answer < 0 || answer >= TEST_OPTIONS || !explanation || seen.has(question)) continue;
		seen.add(question);
		out.push({ id: makeId(out.length), topic: text(q.topic, 80) || "the paper", question, options, answer, explanation });
	}
	return out.length === TEST_SIZE ? out : null;
}

export function publicAttempt(attempt: TestAttempt): PublicTestAttempt {
	return {
		id: attempt.id,
		createdAt: attempt.createdAt,
		questions: attempt.questions.map(({ id, topic, question, options }) => ({ id, topic, question, options })),
	};
}

/** Grade picks against an attempt. Pure. */
export function gradeAttempt(attempt: TestAttempt, picks: readonly (number | null)[], now: string): TestAttempt {
	const answers = attempt.questions.map((_, i) => {
		const pick = picks[i];
		return typeof pick === "number" && Number.isInteger(pick) && pick >= 0 && pick < TEST_OPTIONS ? pick : null;
	});
	const right = attempt.questions.filter((q, i) => answers[i] === q.answer).length;
	return { ...attempt, answers, submittedAt: now, score: right / attempt.questions.length };
}

export function gradedView(attempt: TestAttempt): GradedTestAttempt | null {
	if (attempt.score === undefined || !attempt.answers || !attempt.submittedAt) return null;
	return {
		id: attempt.id,
		score: attempt.score,
		passed: attempt.score >= PASS_MARK,
		submittedAt: attempt.submittedAt,
		questions: attempt.questions.map((q, i) => ({ ...q, picked: attempt.answers![i] ?? null, correct: attempt.answers![i] === q.answer })),
	};
}

export function testSummary(tests: SubjectTests | null | undefined): TestSummary {
	const scores = (tests?.attempts ?? []).filter((a) => typeof a.score === "number").map((a) => a.score!);
	const best = scores.length > 0 ? Math.max(...scores) : null;
	return { attempts: scores.length, best, passed: best !== null && best >= PASS_MARK, last: scores.at(-1) ?? null };
}

/** The open (unsubmitted) attempt, if any: the latest one. */
export function openAttempt(tests: SubjectTests | null | undefined): TestAttempt | null {
	const last = tests?.attempts.at(-1);
	return last && last.score === undefined ? last : null;
}

/** What earlier attempts got wrong, most recent first, for weighting a fresh set. */
export function missedTopics(tests: SubjectTests | null | undefined, max = 12): string[] {
	const out: string[] = [];
	for (const attempt of [...(tests?.attempts ?? [])].reverse()) {
		if (!attempt.answers) continue;
		attempt.questions.forEach((q, i) => {
			if (attempt.answers![i] !== q.answer) out.push(`${q.topic}: ${q.question}`);
		});
	}
	return [...new Set(out)].slice(0, max);
}
