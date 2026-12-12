/**
 * papersplainer: the understanding bar's numbers for one paper
 * (core/understanding.ts), from the walkthrough's record, its notebook and
 * the final test. Cheap enough to read after every exchange.
 */

import { computeMeter, checksOf, type UnderstandingMeter } from "../core/understanding.ts";
import { outlineOf, outlineSteps } from "../core/subject-progress.ts";
import { testSummary } from "../core/paper-test.ts";
import { readTests } from "./paper-test.ts";
import { stores } from "./stores.ts";

/** Null for a topic (the bar is for papers). */
export function subjectUnderstanding(subjectId: string): UnderstandingMeter | null {
	const subject = stores.subjectStore.getSubject(subjectId);
	if (!subject || subject.kind !== "paper") return null;
	const walkthrough = subject.chats.walkthrough ? stores.chatStore.getChat(subject.chats.walkthrough) : null;
	const outline = walkthrough ? outlineOf(walkthrough.messages) : null;
	return computeMeter({
		steps: outline ? outlineSteps(outline) : null,
		checks: walkthrough ? checksOf(walkthrough.messages) : [],
		marks: subject.notebook?.steps,
		test: testSummary(readTests(subject.id)),
	});
}
