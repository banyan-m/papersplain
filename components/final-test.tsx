"use client";

/**
 * papersplainer: the Practice tab of a paper is its final test (Michael,
 * 2026-12-11): 20 multiple-choice questions at a rigorous undergraduate
 * level; 80% passes and completes the understanding bar; every attempt is
 * a fresh set, weighted toward what was missed. Graded on the server.
 */

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckIcon, XIcon } from "lucide-react";
import { PASS_MARK, TEST_SIZE, type GradedTestAttempt, type PublicTestAttempt, type TestSummary } from "@/src/core";
import { TopBar } from "@/components/top-bar";
import { ModeSwitch, ProgressButton, type SubjectView } from "@/components/mode-switch";
import { HostMarkdown } from "@/components/host-markdown";
import { UnderstandingBar } from "@/components/understanding-bar";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface FinalTestState {
	state: "none" | "writing" | "open" | "failed";
	attempt?: PublicTestAttempt;
	lastGraded?: GradedTestAttempt;
	summary: TestSummary;
	message?: string;
	available: boolean;
}

const LETTERS = ["A", "B", "C", "D"];
const pct = (n: number) => `${Math.round(n * 100)}%`;

function Intro({ state, onStart, busy }: { state: FinalTestState; onStart: () => void; busy: boolean }) {
	const retake = state.summary.attempts > 0;
	return (
		<div className="flex flex-col gap-3" data-testid="final-test-intro">
			<p className="text-sm text-foreground">
				{TEST_SIZE} multiple-choice questions on the whole paper, at a rigorous undergraduate level: what happens to the data, why the method is built the way it is, working small examples, and what the results do and do not show.
				Score {pct(PASS_MARK)} or more ({Math.ceil(PASS_MARK * TEST_SIZE)} of {TEST_SIZE}) to pass. Passing is the only way to complete the understanding bar.
			</p>
			{retake && <p className="text-sm text-muted-foreground">Each attempt is a fresh set of questions, weighted toward what you missed before.</p>}
			{!state.available && <p className="text-sm text-muted-foreground">{state.message ?? "Read the paper in the walkthrough first."}</p>}
			{state.state === "failed" && <p className="text-sm text-destructive" data-testid="final-test-failed">The test could not be written: {state.message}</p>}
			<div>
				<Button onClick={onStart} disabled={busy || !state.available} data-testid="final-test-start">
					{retake ? "Take a fresh test" : state.state === "failed" ? "Try again" : "Start the final test"}
				</Button>
			</div>
		</div>
	);
}

function Questions({ attempt, onSubmit, busy }: { attempt: PublicTestAttempt; onSubmit: (picks: (number | null)[]) => void; busy: boolean }) {
	const [picks, setPicks] = useState<(number | null)[]>(() => attempt.questions.map(() => null));
	const answered = picks.filter((p) => p !== null).length;
	return (
		<div className="flex flex-col gap-6" data-testid="final-test-questions">
			{attempt.questions.map((q, i) => (
				<fieldset key={q.id} className="flex flex-col gap-2" data-testid="final-test-question">
					<legend className="mb-2 flex w-full items-baseline gap-2 text-sm text-foreground">
						<span className="font-semibold text-muted-foreground">{i + 1}.</span>
						<div className="min-w-0 flex-1"><HostMarkdown text={q.question} /></div>
					</legend>
					{q.options.map((option, o) => (
						<label
							key={o}
							className={cn(
								"flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2 text-sm transition-colors",
								picks[i] === o ? "border-[#2f8f4a] bg-[#e2ece3] dark:bg-[#1f3326]" : "border-border hover:bg-muted/50",
							)}
						>
							<input type="radio" className="sr-only" name={q.id} checked={picks[i] === o} onChange={() => setPicks((p) => p.map((v, k) => (k === i ? o : v)))} />
							<span className="font-semibold text-muted-foreground">{LETTERS[o]}</span>
							<span className="min-w-0 flex-1"><HostMarkdown text={option} /></span>
						</label>
					))}
				</fieldset>
			))}
			<div className="sticky bottom-0 flex items-center justify-between gap-3 border-t border-border bg-background py-3">
				<span className="text-sm text-muted-foreground">{answered} of {attempt.questions.length} answered</span>
				<Button onClick={() => onSubmit(picks)} disabled={busy || answered < attempt.questions.length} data-testid="final-test-submit">Submit for grading</Button>
			</div>
		</div>
	);
}

export function GradedView({ graded }: { graded: GradedTestAttempt }) {
	const right = graded.questions.filter((q) => q.correct).length;
	return (
		<div className="flex flex-col gap-5" data-testid="final-test-graded">
			<div className={cn("rounded-2xl px-4 py-3", graded.passed ? "bg-[#e2ece3] dark:bg-[#1f3326]" : "bg-muted")}>
				<p className="text-2xl font-semibold tabular-nums">{right}/{graded.questions.length} · {pct(graded.score)}</p>
				<p className="text-sm text-muted-foreground">{graded.passed ? "Passed: you have completed this paper." : `Not yet: ${pct(PASS_MARK)} passes. The next attempt is a fresh set that leans on what you missed.`}</p>
			</div>
			{graded.questions.map((q, i) => (
				<div key={q.id} className="flex flex-col gap-1.5 border-l-2 pl-3" style={{ borderColor: q.correct ? "#2f8f4a" : "#c0563b" }}>
					<div className="flex items-start gap-2 text-sm">
						{q.correct ? <CheckIcon className="mt-0.5 size-4 shrink-0 text-[#2f8f4a]" /> : <XIcon className="mt-0.5 size-4 shrink-0 text-[#c0563b]" />}
						<span className="font-semibold text-muted-foreground">{i + 1}.</span>
						<div className="min-w-0 flex-1"><HostMarkdown text={q.question} /></div>
					</div>
					<div className="flex items-start gap-1.5 text-sm">
						<span className="text-muted-foreground">Correct:</span><b>{LETTERS[q.answer]}</b> <div className="min-w-0"><HostMarkdown text={q.options[q.answer]!} /></div>
					</div>
					{!q.correct && (
						<div className="flex items-start gap-1.5 text-sm"><span className="text-muted-foreground">You chose:</span>{q.picked === null ? "nothing" : <><b>{LETTERS[q.picked]}</b> <div className="min-w-0"><HostMarkdown text={q.options[q.picked]!} /></div></>}</div>
					)}
					<div className="text-sm text-muted-foreground"><HostMarkdown text={q.explanation} /></div>
				</div>
			))}
		</div>
	);
}

export function FinalTestBody({ subjectId, initial }: { subjectId: string; initial: FinalTestState }) {
	const [state, setState] = useState<FinalTestState>(initial);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [justGraded, setJustGraded] = useState<GradedTestAttempt | null>(null);
	const [refresh, setRefresh] = useState(0);
	const url = `/api/subjects/${encodeURIComponent(subjectId)}/test`;

	const reload = useCallback(async () => {
		const r = await fetch(url);
		if (r.ok) setState(await r.json());
	}, [url]);

	// While the test is being written, look again every few seconds.
	useEffect(() => {
		if (state.state !== "writing") return;
		const timer = setInterval(() => { void reload(); }, 3_000);
		return () => clearInterval(timer);
	}, [state.state, reload]);

	const start = async () => {
		setBusy(true); setError(null); setJustGraded(null);
		try {
			const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "start" }) });
			const body = await r.json();
			if (!r.ok) setError(body.error ?? "Could not start the test"); else setState(body);
		} finally { setBusy(false); }
	};
	const submit = async (picks: (number | null)[]) => {
		if (!state.attempt) return;
		setBusy(true); setError(null);
		try {
			const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "submit", attemptId: state.attempt.id, answers: picks }) });
			const body = await r.json();
			if (!r.ok) { setError(body.error ?? "Could not grade the test"); await reload(); return; }
			setJustGraded(body.graded);
			setState(body.state);
			setRefresh((n) => n + 1);
			window.scrollTo({ top: 0 });
		} finally { setBusy(false); }
	};

	const graded = justGraded ?? (state.state !== "open" ? state.lastGraded ?? null : null);
	return (
		<>
			<UnderstandingBar subjectId={subjectId} refreshKey={`test:${refresh}:${state.summary.attempts}`} />
			<div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-8 font-prose" data-testid="final-test">
				<div className="flex items-baseline justify-between gap-3">
					<h1 className="text-lg font-semibold">Final test</h1>
					{state.summary.attempts > 0 && <span className="text-xs text-muted-foreground">Best {pct(state.summary.best ?? 0)} over {state.summary.attempts} attempt{state.summary.attempts === 1 ? "" : "s"}</span>}
				</div>
				{error && <p className="text-sm text-destructive">{error}</p>}
				{state.state === "open" && state.attempt ? (
					<Questions key={state.attempt.id} attempt={state.attempt} onSubmit={submit} busy={busy} />
				) : state.state === "writing" ? (
					<p className="text-sm text-muted-foreground" data-testid="final-test-writing">Writing your {TEST_SIZE} questions from the paper. This takes a minute or two.</p>
				) : (
					<>
						{graded && <GradedView graded={graded} />}
						<Intro state={state} onStart={start} busy={busy} />
					</>
				)}
			</div>
		</>
	);
}

export function FinalTestView({ subject, initial, problemsHref }: { subject: SubjectView; initial: FinalTestState; problemsHref?: string }) {
	return (
		<div className="flex h-dvh flex-col">
			<TopBar center={<ModeSwitch subject={subject} />}>
				<span className="min-w-4 max-w-[calc(50%-11rem)] shrink truncate font-title text-base text-muted-foreground">{subject.title}</span>
				<div className="min-w-4 flex-1" aria-hidden="true" />
				{problemsHref && <Link href={problemsHref} className="mr-2 text-xs text-muted-foreground underline-offset-2 hover:underline">Earlier practice problems</Link>}
				<ProgressButton subject={subject} />
			</TopBar>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<FinalTestBody subjectId={subject.id} initial={initial} />
			</div>
		</div>
	);
}
