/**
 * papersplainer: the understanding bar (Michael, 2026-12-11): "a big green
 * bar at the top which is being updated with each exchange and is an
 * accurate reflection of the progress the user has understanding the
 * paper, not just their progress through the walkthrough … you can only
 * get full completion if you pass [the final test] with at least 80%."
 *
 * His split, 40 / 50 / 10:
 *   - 40 for the walkthrough's steps gone through (reached: done or current);
 *   - 50 for understanding shown, per step, the better of two sources:
 *       a check question on the step — right on the first try counts in
 *       full, right only on a later try counts half;
 *       the notebook's judge reading the conversation — "solid" counts in
 *       full ("shaky" counts nothing);
 *   - 10 for passing the final test (20 questions, 80% or more).
 * Without the test the bar stops at 90%. A pure fold over what the
 * conversations and the test file already record.
 */

import type { LhMessage } from "./native-messages.ts";
import type { ProgressStep } from "./subject-progress.ts";
import type { TestSummary } from "./paper-test.ts";

export const METER_WEIGHTS = { steps: 40, understanding: 50, test: 10 } as const;

export interface CheckResult {
	step: number;
	correct: boolean;
}

export type StepUnderstanding = "shown" | "partial" | "none";

export interface UnderstandingMeter {
	/** 0 to 100, whole numbers; 100 only with the test passed. */
	percent: number;
	steps: { reached: number; total: number; points: number };
	understanding: {
		points: number;
		/** One per walkthrough step, in order. */
		perStep: { title: string; state: StepUnderstanding; by: "check" | "conversation" | null }[];
	};
	test: TestSummary & { points: number };
}

interface ToolCallBlock { type: "toolCall"; id: string; name: string; arguments?: Record<string, unknown> }

/** Every answered `check`, in the order asked. Unanswered, dismissed or errored ones count for nothing. Pure. */
export function checksOf(messages: readonly LhMessage[]): CheckResult[] {
	const results = new Map<string, boolean>();
	for (const message of messages) {
		const m = message as { role?: string; toolName?: string; toolCallId?: string; isError?: boolean; details?: unknown };
		if (m.role !== "toolResult" || m.toolName !== "check" || m.isError || typeof m.toolCallId !== "string") continue;
		const details = m.details as { correct?: unknown; dismissed?: unknown } | null;
		if (!details || details.dismissed || typeof details.correct !== "boolean") continue;
		results.set(m.toolCallId, details.correct);
	}
	const out: CheckResult[] = [];
	for (const message of messages) {
		const m = message as { role?: string; content?: unknown };
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const block of m.content as ToolCallBlock[]) {
			if (block?.type !== "toolCall" || block.name !== "check" || !results.has(block.id)) continue;
			const step = block.arguments?.step;
			if (typeof step === "number" && Number.isInteger(step) && step >= 1) out.push({ step, correct: results.get(block.id)! });
		}
	}
	return out;
}

/** What the checks on one step show: right first time, right later, or not shown. Pure. */
function checkState(checks: readonly CheckResult[], step: number): StepUnderstanding {
	const onStep = checks.filter((c) => c.step === step);
	if (onStep.length === 0) return "none";
	if (onStep[0]!.correct) return "shown";
	return onStep.some((c) => c.correct) ? "partial" : "none";
}

const VALUE: Record<StepUnderstanding, number> = { shown: 1, partial: 0.5, none: 0 };

export function computeMeter(input: {
	steps: readonly ProgressStep[] | null;
	checks: readonly CheckResult[];
	marks?: Record<string, "solid" | "shaky">;
	test: TestSummary;
}): UnderstandingMeter {
	const steps = input.steps ?? [];
	const total = steps.length;
	const reached = steps.filter((s) => s.state !== "upcoming").length;
	const perStep = steps.map((s, i) => {
		const byCheck = checkState(input.checks, i + 1);
		const byTalk: StepUnderstanding = input.marks?.[s.title] === "solid" ? "shown" : "none";
		const best = VALUE[byTalk] > VALUE[byCheck] ? { state: byTalk, by: "conversation" as const } : { state: byCheck, by: byCheck === "none" ? null : "check" as const };
		return { title: s.title, ...best };
	});
	const stepPoints = total > 0 ? (METER_WEIGHTS.steps * reached) / total : 0;
	const understandingPoints = total > 0 ? (METER_WEIGHTS.understanding * perStep.reduce((n, s) => n + VALUE[s.state], 0)) / total : 0;
	const testPoints = input.test.passed ? METER_WEIGHTS.test : 0;
	const raw = stepPoints + understandingPoints + testPoints;
	// Rounding must never show 100 without the test, nor round a pass down.
	const percent = input.test.passed && raw >= 99.5 ? 100 : Math.min(input.test.passed ? 100 : 90, Math.floor(raw));
	return {
		percent,
		steps: { reached, total, points: round1(stepPoints) },
		understanding: { points: round1(understandingPoints), perStep },
		test: { ...input.test, points: testPoints },
	};
}

const round1 = (n: number) => Math.round(n * 10) / 10;
