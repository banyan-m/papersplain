"use client";

/**
 * papersplainer: the understanding bar (Michael, 2026-12-11). A big green
 * bar under the top bar of a paper, re-read after every exchange: 40% for
 * the walkthrough's steps gone through, 50% for understanding shown (check
 * questions and what he says), 10% for passing the final test. Only a
 * passed test reaches 100%. Numbers come from core/understanding.ts.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { METER_WEIGHTS, PASS_MARK, subjectHref, type UnderstandingMeter } from "@/src/core";

/** Re-read after a turn settles, and again as the notebook's judge catches up. */
const REFETCH_DELAYS_MS = [0, 8_000, 25_000];

export function useUnderstanding(subjectId: string, refreshKey: string | number, initial: UnderstandingMeter | null = null): UnderstandingMeter | null {
	const [meter, setMeter] = useState<UnderstandingMeter | null>(initial);
	useEffect(() => {
		let cancelled = false;
		const timers = REFETCH_DELAYS_MS.map((delay) => setTimeout(() => {
			fetch(`/api/subjects/${encodeURIComponent(subjectId)}/understanding`)
				.then((r) => (r.ok ? r.json() : null))
				.then((body: { meter?: UnderstandingMeter | null } | null) => { if (!cancelled && body && body.meter !== undefined) setMeter(body.meter); })
				.catch(() => {});
		}, delay));
		return () => { cancelled = true; timers.forEach(clearTimeout); };
	}, [subjectId, refreshKey]);
	return meter;
}

function testLine(meter: UnderstandingMeter): string {
	const t = meter.test;
	if (t.passed) return `Final test passed (${Math.round((t.best ?? 0) * 100)}%)`;
	if (t.attempts === 0) return `Final test not taken (pass mark ${Math.round(PASS_MARK * 100)}%)`;
	return `Final test: best ${Math.round((t.best ?? 0) * 100)}%, ${Math.round(PASS_MARK * 100)}% to pass`;
}

export function UnderstandingBarView({ meter, subjectId }: { meter: UnderstandingMeter; subjectId: string }) {
	const understood = meter.understanding.perStep.filter((s) => s.state === "shown").length + meter.understanding.perStep.filter((s) => s.state === "partial").length / 2;
	const total = meter.steps.total;
	return (
		<div data-testid="understanding-bar" className="border-b border-border/60 bg-background px-4 py-2.5">
			<div className="mx-auto flex w-full max-w-4xl flex-col gap-1.5">
				<div className="flex items-baseline justify-between gap-3 text-xs">
					<span className="font-semibold text-[#2f6b3d] dark:text-[#8fcf9b]">Understanding of this paper</span>
					<span className="text-base font-semibold tabular-nums text-[#2f6b3d] dark:text-[#8fcf9b]" data-testid="understanding-percent">{meter.percent}%</span>
				</div>
				<div
					role="progressbar"
					aria-label="Understanding of this paper"
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={meter.percent}
					className="relative h-4 w-full overflow-hidden rounded-full bg-[#dfe9e1] dark:bg-[#1d2b21]"
				>
					<div className="h-full rounded-full bg-[#2f8f4a] transition-[width] duration-700 ease-out" style={{ width: `${meter.percent}%` }} />
					{/* Where each share ends: steps, then understanding, then the test. */}
					{[METER_WEIGHTS.steps, METER_WEIGHTS.steps + METER_WEIGHTS.understanding].map((at) => (
						<span key={at} aria-hidden className="absolute inset-y-0 w-px bg-background/70" style={{ left: `${at}%` }} />
					))}
				</div>
				<div className="flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-muted-foreground" data-testid="understanding-breakdown">
					<span>Steps {meter.steps.reached}/{total || "–"}</span>
					<span>Understood {Number.isInteger(understood) ? understood : understood.toFixed(1)}/{total || "–"}</span>
					<Link href={subjectHref(subjectId, "practice")} className="underline-offset-2 hover:underline">{testLine(meter)}</Link>
				</div>
			</div>
		</div>
	);
}

/** The bar for a paper, refreshed whenever `refreshKey` changes (a turn settled). */
export function UnderstandingBar({ subjectId, refreshKey }: { subjectId: string; refreshKey: string | number }) {
	const meter = useUnderstanding(subjectId, refreshKey);
	if (!meter) return null;
	return <UnderstandingBarView meter={meter} subjectId={subjectId} />;
}
