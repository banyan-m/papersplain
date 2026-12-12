/**
 * papersplainer: the understanding bar and the final test (2026-12-11).
 *
 *   1. the meter's 40 / 50 / 10 split, and that only a passed test reaches 100
 *   2. check questions read from the walkthrough record
 *   3. the notebook's per-step marks
 *   4. the final test: screening the model's 20 questions, grading, retakes
 *   5. the server: writing a test in the background, submitting, the routes
 *   6. the bar and the test as rendered
 *
 * Runs under an isolated LH_DATA_DIR, set before any config-loading import.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "papersplainer-understanding-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { checksOf, computeMeter } = await import("../src/core/understanding.ts");
const { gradeAttempt, missedTopics, normalizeTestQuestions, openAttempt, publicAttempt, testSummary, PASS_MARK, TEST_SIZE } = await import("../src/core/paper-test.ts");
const { screenNotebook, screenStepMarks } = await import("../src/core/notebook.ts");
const { outlineSteps } = await import("../src/core/subject-progress.ts");
const { testWriterMessage, TEST_INSTRUCTIONS } = await import("../src/agent/subagents/paper-test.ts");
const { paperTestEngine, settleTestWriting, startTest, submitTest, testState, readTests } = await import("../src/server/paper-test.ts");
const { subjectUnderstanding } = await import("../src/server/understanding.ts");
const { GET: testGet, POST: testPost } = await import("../app/api/subjects/[id]/test/route.ts");
const { GET: meterGet } = await import("../app/api/subjects/[id]/understanding/route.ts");
const { POST: newRoute } = await import("../app/api/subjects/route.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { subjectStore } = await import("../src/store/subjects.ts");
const { setChatPaper, paperCacheDir } = await import("../src/agent/subagents/paper-cache-store.ts");
const { UnderstandingBarView } = await import("../components/understanding-bar.tsx");
const { GradedView } = await import("../components/final-test.tsx");
const { checkTool } = await import("../src/agent/tools.ts");
const { QUESTION_TOOLS, toolQuestionKind } = await import("../src/core/pending.ts");
type LhMessage = import("../src/core/native-messages.ts").LhMessage;
type TestQuestion = import("../src/core/paper-test.ts").TestQuestion;

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

let n = 0;
const call = (name: string, args: Record<string, unknown>, id = `call_${++n}`) =>
	({ id: `m_${++n}`, role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] }) as unknown as LhMessage;
const result = (toolName: string, toolCallId: string, details: unknown = null, isError = false) =>
	({ id: `m_${++n}`, role: "toolResult", toolCallId, toolName, isError, details, content: [{ type: "text", text: "ok" }] }) as unknown as LhMessage;
const checkTurn = (step: number, correct: boolean | null, extra: Record<string, unknown> = {}): LhMessage[] => {
	const id = `check_${++n}`;
	return [call("check", { step, question: "q", options: [], correctAnswer: "a", explanation: "e" }, id), ...(correct === null ? [] : [result("check", id, { kind: "quiz", correct, ...extra })])];
};
const STEPS = ["Overview", "Ranking genes", "Tokens", "The model", "Recap"];
const steps = (current: number) => outlineSteps({ sections: STEPS, current });
const noTest = testSummary(null);

const question = (i: number, over: Partial<Record<string, unknown>> = {}) => ({
	topic: `topic ${i}`,
	question: `Question ${i}: what happens when the expression of gene ${i} doubles?`,
	options: [`a${i}`, `b${i}`, `c${i}`, `d${i}`],
	explanation: `Because ${i}.`,
	answer: i % 4,
	...over,
});
const twenty = () => Array.from({ length: TEST_SIZE }, (_, i) => question(i));

describe("the meter", () => {
	it("splits 40 for steps reached, 50 for understanding shown, 10 for the passed test", () => {
		const half = computeMeter({ steps: steps(3), checks: [], test: noTest });
		assert.equal(half.steps.reached, 3);
		assert.equal(half.steps.points, 24);
		assert.equal(half.percent, 24, "reading earns only the steps' share");

		const checked = computeMeter({ steps: steps(5), checks: [{ step: 1, correct: true }, { step: 2, correct: true }], test: noTest });
		assert.equal(checked.understanding.points, 20);
		assert.equal(checked.percent, 60);
		assert.deepEqual(checked.understanding.perStep.map((s) => s.state), ["shown", "shown", "none", "none", "none"]);
	});

	it("stops at 90 without the test; a passed test makes 100", () => {
		const all = STEPS.map((_, i) => ({ step: i + 1, correct: true }));
		const noPass = computeMeter({ steps: steps(5), checks: all, test: { attempts: 2, best: 0.75, passed: false, last: 0.75 } });
		assert.equal(noPass.percent, 90);
		const pass = computeMeter({ steps: steps(5), checks: all, test: { attempts: 3, best: 0.85, passed: true, last: 0.85 } });
		assert.equal(pass.percent, 100);
		assert.equal(pass.test.points, 10);
	});

	it("a check right only on a second try counts half; the conversation's solid mark counts in full", () => {
		const meter = computeMeter({
			steps: steps(5),
			checks: [{ step: 1, correct: false }, { step: 1, correct: true }, { step: 2, correct: false }],
			marks: { Tokens: "solid", "The model": "shaky", Overview: "solid" },
			test: noTest,
		});
		const by = meter.understanding.perStep.map((s) => [s.state, s.by]);
		assert.deepEqual(by, [["shown", "conversation"], ["none", null], ["shown", "conversation"], ["none", null], ["none", null]]);
		const partial = computeMeter({ steps: steps(5), checks: [{ step: 2, correct: false }, { step: 2, correct: true }], test: noTest });
		assert.deepEqual(partial.understanding.perStep[1], { title: "Ranking genes", state: "partial", by: "check" });
		assert.equal(partial.understanding.points, 5);
	});

	it("no outline means an empty bar, not a broken one", () => {
		const meter = computeMeter({ steps: null, checks: [], test: noTest });
		assert.equal(meter.percent, 0);
		assert.equal(meter.steps.total, 0);
	});
});

describe("check questions in the walkthrough", () => {
	it("are read from answered calls only, with their step", () => {
		const messages = [...checkTurn(1, true), ...checkTurn(2, false), ...checkTurn(2, true), ...checkTurn(3, null), ...checkTurn(4, true, { dismissed: true })];
		assert.deepEqual(checksOf(messages), [{ step: 1, correct: true }, { step: 2, correct: false }, { step: 2, correct: true }]);
	});

	it("check is a graded question tool, quiz-shaped, that validates like one", async () => {
		assert.ok((QUESTION_TOOLS as readonly string[]).includes("check"));
		assert.equal(toolQuestionKind("check"), "quiz");
		const bad = await checkTool.execute("c1", { step: 1, question: "q", options: [{ label: "a", value: "a" }, { label: "b", value: "b" }], explanation: "e", correctAnswer: "z" } as never, undefined);
		assert.ok(((bad.details as { problems?: string[] } | null)?.problems ?? []).length > 0, JSON.stringify(bad));
	});
});

describe("the notebook's marks on steps", () => {
	it("keeps only real step titles with a known mark", () => {
		assert.deepEqual(screenStepMarks({ Tokens: "solid", Nope: "solid", Overview: "great", "The model": "shaky" }, STEPS), { Tokens: "solid", "The model": "shaky" });
		assert.deepEqual(screenStepMarks(["Tokens"], STEPS), {});
		const notebook = screenNotebook({ covered: ["x"], steps: { Tokens: "solid" } }, {}, "now", STEPS);
		assert.deepEqual(notebook?.steps, { Tokens: "solid" });
	});
});

describe("the final test, pure", () => {
	it("takes exactly 20 well-formed questions, dropping broken ones", () => {
		const raw = [question(90, { options: ["x", "x", "y", "z"] }), question(91, { answer: 4 }), question(92, { explanation: "" }), ...twenty(), question(93)];
		const questions = normalizeTestQuestions({ questions: raw }, (i) => `q${i}`)!;
		assert.equal(questions.length, TEST_SIZE);
		assert.equal(questions[0]!.question, twenty()[0]!.question);
		assert.equal(questions[0]!.id, "q0");
		assert.equal(normalizeTestQuestions({ questions: twenty().slice(0, 19) }, String), null, "19 is not a test");
		assert.equal(normalizeTestQuestions("nope", String), null);
	});

	it("grades on the server, keeps the answers out of what the learner is sent, and remembers misses", () => {
		const questions = normalizeTestQuestions({ questions: twenty() }, (i) => `q${i}`)!;
		const attempt = { id: "a1", createdAt: "now", questions };
		const shown = publicAttempt(attempt);
		assert.ok(!JSON.stringify(shown).includes('"answer"') && !JSON.stringify(shown).includes("explanation"));
		const picks = questions.map((q, i) => (i < 15 ? q.answer : (q.answer + 1) % 4));
		const graded = gradeAttempt(attempt, picks, "later");
		assert.equal(graded.score, 0.75);
		const tests = { attempts: [graded] };
		assert.deepEqual(testSummary(tests), { attempts: 1, best: 0.75, passed: false, last: 0.75 });
		assert.equal(openAttempt(tests), null);
		assert.equal(missedTopics(tests).length, 5);
		assert.match(missedTopics(tests)[0]!, /^topic 15: Question 15/);
		const second = gradeAttempt({ ...attempt, id: "a2" }, questions.map((q) => q.answer), "later");
		assert.equal(testSummary({ attempts: [graded, second] }).passed, true);
		assert.equal(PASS_MARK, 0.8);
	});

	it("the writer is asked for rigour and told what was missed", () => {
		assert.match(TEST_INSTRUCTIONS, /exactly 20 multiple-choice questions at a RIGOROUS UNDERGRADUATE level/);
		assert.match(TEST_INSTRUCTIONS, /Never ask for an author, a year/);
		const message = testWriterMessage({ title: "CellGemma", paperText: "TEXT", steps: ["A"], shaky: ["ranks"], missed: ["tokens: why rank?"], asked: ["old q"] });
		assert.match(message, /About half of the new questions should test the same ideas from a different angle/);
		assert.match(message, /- tokens: why rank\?/);
		assert.match(message, /The paper's text:\n\nTEXT$/);
	});
});

function fauxEngine(replies: string[]) {
	const faux = createFauxCore({ tokenSize: { min: 64, max: 64 } });
	faux.setResponses(replies.map((text) => fauxAssistantMessage(text)));
	return { model: faux.getModel(), streamFn: faux.streamSimple };
}

const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const idParams = (id: string) => ({ params: Promise.resolve({ id }) });

async function readPaper(): Promise<{ id: string; chatId: string }> {
	const res = await newRoute(new Request("http://test/api/subjects", json({ text: "https://example.org/cellgemma.pdf" })));
	const made = (await res.json()) as { id: string; chatId: string };
	setChatPaper(made.chatId, "0123456789abcdef");
	fs.mkdirSync(paperCacheDir("0123456789abcdef"), { recursive: true });
	fs.writeFileSync(path.join(paperCacheDir("0123456789abcdef"), "paper.md"), "# CellGemma\n\nGenes are ranked.");
	return made;
}

describe("the final test on the server", () => {
	it("is written in the background, taken without its answers, graded here, and fills the bar", async () => {
		const made = await readPaper();
		chatStore.saveMessages(made.chatId, [call("outline", { sections: STEPS, current: 5 }, "o1"), result("outline", "o1", { sections: STEPS, current: 5 }), ...STEPS.flatMap((_, i) => checkTurn(i + 1, true))]);
		assert.equal(subjectUnderstanding(made.id)!.percent, 90);

		paperTestEngine.current = () => fauxEngine(["not json", JSON.stringify({ questions: twenty() })]);
		const writing = startTest(made.id);
		assert.equal(writing.state, "writing");
		await settleTestWriting(made.id);
		const open = await (await testGet(new Request("http://test"), idParams(made.id))).json();
		assert.equal(open.state, "open", "a bad first reply is retried once");
		assert.equal(open.attempt.questions.length, TEST_SIZE);
		assert.ok(!JSON.stringify(open).includes("explanation"), "no answers leave the server before submitting");
		assert.equal(startTest(made.id).attempt?.id, open.attempt.id, "starting again while one is open returns it");

		const answers = readTests(made.id).attempts[0]!.questions.map((q: TestQuestion) => q.answer);
		const wrongId = await testPost(new Request("http://test", json({ action: "submit", attemptId: "nope", answers })), idParams(made.id));
		assert.equal(wrongId.status, 409);
		const res = await testPost(new Request("http://test", json({ action: "submit", attemptId: open.attempt.id, answers })), idParams(made.id));
		const body = await res.json();
		assert.equal(body.graded.score, 1);
		assert.equal(body.graded.passed, true);
		assert.equal(body.state.summary.passed, true);
		const meter = (await (await meterGet(new Request("http://test"), idParams(made.id))).json()).meter;
		assert.equal(meter.percent, 100);
		assert.throws(() => submitTest(made.id, open.attempt.id, answers), /no longer open/);
	});

	it("says why it cannot write a test: no paper read yet, or no model", async () => {
		const res = await newRoute(new Request("http://test/api/subjects", json({ text: "https://example.org/unread.pdf" })));
		const unread = (await res.json()) as { id: string };
		assert.equal(testState(unread.id).available, false);
		assert.match(testState(unread.id).message ?? "", /Read the paper in the walkthrough first/);
		const made = await readPaper();
		paperTestEngine.current = () => undefined;
		assert.match(startTest(made.id).message ?? "", /No tutoring model is configured/);
		const topic = (await (await newRoute(new Request("http://test/api/subjects", json({ text: "hidden Markov models" })))).json()) as { id: string };
		assert.equal((await testPost(new Request("http://test", json({ action: "start" })), idParams(topic.id))).status, 400);
		assert.equal(subjectUnderstanding(topic.id), null, "the bar is for papers");
		assert.ok(subjectStore.getSubject(topic.id));
	});
});

describe("as rendered", () => {
	it("the bar shows the percent, where each share ends, and the test's state", () => {
		const meter = computeMeter({ steps: steps(4), checks: [{ step: 1, correct: true }, { step: 2, correct: false }, { step: 2, correct: true }], test: { attempts: 1, best: 0.7, passed: false, last: 0.7 } });
		const html = renderToStaticMarkup(<UnderstandingBarView meter={meter} subjectId="s1" />);
		assert.match(html, /aria-valuenow="47"/);
		assert.match(html, />47%</);
		assert.match(html, /Steps 4\/5/);
		assert.match(html, /Understood 1\.5\/5/);
		assert.match(html, /Final test: best 70%, 80% to pass/);
		assert.equal((html.match(/w-px/g) ?? []).length, 2);
	});

	it("a graded test shows each answer, the right one and why", () => {
		const questions = normalizeTestQuestions({ questions: twenty() }, (i) => `q${i}`)!;
		const graded = { id: "a", score: 0.95, passed: true, submittedAt: "now", questions: questions.map((q, i) => ({ ...q, picked: i === 0 ? (q.answer + 1) % 4 : q.answer, correct: i !== 0 })) };
		const html = renderToStaticMarkup(<GradedView graded={graded} />);
		assert.match(html, /19\/20 · 95%/);
		assert.match(html, /Passed: you have completed this paper\./);
		assert.equal((html.match(/You chose:/g) ?? []).length, 1);
	});
});
