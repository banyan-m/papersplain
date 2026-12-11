/**
 * papersplainer: the model storyboard — the breakdown a paper's walkthrough
 * animates (owner, 2026-12-03). Validation of what the pass returns, which
 * part of the paper it reads, the brief handed to the animation maker, and
 * the `animation` tool that dispatches one part.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "papersplainer-storyboard-"));
process.env.LH_DATA_DIR = TMP;
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const { animationBrief, beatClipName, findPart, normalizeStoryboard, renderStateOf, MAX_PARTS, STORYBOARD_VERSION } = await import("../src/core/model-storyboard.ts");
const { storyboardText } = await import("../src/agent/subagents/model-storyboard.ts");
const { describeDocument, paperOutline } = await import("../src/core/paper-document.ts");
const { renderJobTools } = await import("../src/agent/tools/jobs.ts");
const { setChatPaper, updateManifest } = await import("../src/agent/subagents/paper-cache-store.ts");
type JobStore = Parameters<typeof renderJobTools>[0]["jobStore"];
const textOf = (result: unknown): string => {
	const content = (result as { content?: { text?: string }[] }).content;
	return Array.isArray(content) ? content.map((c) => c.text ?? "").join("") : String(result);
};

const part = (over: Record<string, unknown> = {}) => ({
	id: "gene-tokenizer", title: "One gene, one token", summary: "Maps each gene symbol to a single learned token.",
	input: "A rank-ordered cell sentence of 1,000 gene symbols", steps: ["Each symbol is looked up in the extended vocabulary", "A symbol that was three sub-words becomes one token"],
	output: "A token sequence a fifth as long", ...over,
});
const reply = (over: Record<string, unknown> = {}) => ({
	subject: "CellGemma, a model that predicts a cell's residual response",
	parts: [{ ...part(), id: "overview", title: "The whole path" }, part()],
	...over,
});

describe("what the pass is allowed to return", () => {
	it("keeps a well-formed breakdown and stamps the version", () => {
		const s = normalizeStoryboard(reply(), "2026-12-03T00:00:00.000Z")!;
		assert.equal(s.version, STORYBOARD_VERSION);
		assert.equal(s.subject, "CellGemma, a model that predicts a cell's residual response");
		assert.deepEqual(s.parts.map((p) => p.id), ["overview", "gene-tokenizer"]);
		assert.deepEqual(s.parts[1]!.steps.length, 2);
	});

	it("drops a malformed part rather than the whole breakdown", () => {
		const s = normalizeStoryboard(reply({ parts: [
			{ ...part(), id: "overview" },
			{ ...part(), id: "Not A Slug" },            // id must be a slug
			{ ...part(), id: "no-steps", steps: ["only one"] }, // needs two beats
			{ ...part(), id: "blank", summary: "   " },  // empty after trimming
			part(),
		] }), "now")!;
		assert.deepEqual(s.parts.map((p) => p.id), ["overview", "gene-tokenizer"]);
	});

	it("puts the overview first wherever the model put it, and caps the list", () => {
		const many = Array.from({ length: 12 }, (_, i) => ({ ...part(), id: `component-${i}` }));
		const s = normalizeStoryboard(reply({ parts: [...many, { ...part(), id: "overview" }] }), "now")!;
		assert.equal(s.parts[0]!.id, "overview");
		assert.equal(s.parts.length, MAX_PARTS);
	});

	it("refuses a breakdown that is too thin to be worth animating", () => {
		assert.equal(normalizeStoryboard(reply({ parts: [{ ...part(), id: "overview" }] }), "now"), null, "one part is not a breakdown");
		assert.equal(normalizeStoryboard(reply({ subject: "" }), "now"), null);
		assert.equal(normalizeStoryboard({ parts: [] }, "now"), null);
		assert.equal(normalizeStoryboard("not an object", "now"), null);
		assert.equal(normalizeStoryboard(null, "now"), null);
	});

	it("keeps a section number and a figure id only when they are usable", () => {
		const s = normalizeStoryboard(reply({ parts: [
			{ ...part(), id: "overview", section: 11, figure: "M.1" },
			{ ...part(), section: 0, figure: "a-very-long-figure-id" },
		] }), "now")!;
		assert.deepEqual([s.parts[0]!.section, s.parts[0]!.figure], [11, "M.1"]);
		assert.deepEqual([s.parts[1]!.section, s.parts[1]!.figure], [undefined, undefined]);
	});

	it("finds a part by name, by number, or by title, and reports its render state", () => {
		const s = normalizeStoryboard(reply(), "now")!;
		assert.equal(findPart(s, "gene-tokenizer")?.id, "gene-tokenizer");
		assert.equal(findPart(s, 1)?.id, "overview");
		assert.equal(findPart(s, "One gene, one token")?.id, "gene-tokenizer");
		assert.equal(findPart(s, "nothing"), undefined);
		assert.equal(renderStateOf(s, "overview"), undefined);
		s.renders = { overview: { state: "ready", file: "overview.mp4", at: "now" } };
		assert.equal(renderStateOf(s, "overview")?.file, "overview.mp4");
	});
});

describe("the brief handed to the animation maker", () => {
	it("carries the paper's own words and asks for one small example", () => {
		const s = normalizeStoryboard(reply(), "now")!;
		const brief = animationBrief(s, s.parts[1]!);
		assert.match(brief, /CellGemma, a model that predicts/);
		assert.match(brief, /What it does: Maps each gene symbol/);
		assert.match(brief, /1\. Each symbol is looked up/);
		assert.match(brief, /2\. A symbol that was three sub-words/);
		assert.match(brief, /Data that leaves: A token sequence/);
		assert.match(brief, /small enough to read/);
		assert.ok(!brief.includes("whole path end to end"), "only the overview is told to stay outside the blocks");
		assert.match(brief, /self\.next_section\("beat1"\) before anything is drawn, up to self\.next_section\("beat2"\)/);
		assert.equal(beatClipName("gene-tokenizer", 2), "gene-tokenizer-beat2.mp4");
		assert.equal(beatClipName("a/b c", 1), "a-b-c-beat1.mp4");
	});

	it("tells the overview to stay out of the components", () => {
		const s = normalizeStoryboard(reply(), "now")!;
		assert.match(animationBrief(s, s.parts[0]!), /whole path end to end.*Do not go inside any single block/s);
	});
});

describe("which part of the paper the pass reads", () => {
	const section = (title: string, words: number) => `# ${title}\n\n${"Body text here. ".repeat(words)}`;
	const markdown = [section("1. Introduction", 200), section("2. Results", 400), section("M.1. Model Architecture", 300), section("M.2. Preprocessing Pipeline", 300), section("References", 400)].join("\n\n");
	const doc = describeDocument(markdown, "pdf-text", 20, "now");

	it("sends the opening plus the sections that say how it works, not the results", () => {
		const text = storyboardText(markdown, doc.sections);
		assert.match(text, /^# 1\. Introduction/, "the paper's opening leads, so the model knows what it is reading");
		// After the marker come the sections chosen for how the thing works.
		const chosen = text.slice(text.indexOf("[The sections describing how it works:]"));
		assert.match(chosen, /# M\.1\. Model Architecture/);
		assert.match(chosen, /# M\.2\. Preprocessing Pipeline/);
		assert.ok(!chosen.includes("# 2. Results"), "results are not how it works");
		assert.ok(!chosen.includes("# References"));
		assert.ok(!/# M\.1\. Model Architecture[\s\S]*# M\.1\. Model Architecture/.test(chosen), "a section's heading is not repeated above its body");
	});

	it("falls back to the paper's start when nothing looks like a method", () => {
		const plain = `# A short report\n\n${"Prose. ".repeat(100)}`;
		const text = storyboardText(plain, describeDocument(plain, "pdf-text", 2, "now").sections);
		assert.equal(text, plain);
	});
});

describe("the outline the guide reads", () => {
	it("lists the breakdown with each part's section and figure", () => {
		const markdown = "# A paper\n\nText.";
		const doc = describeDocument(markdown, "pdf-text", 1, "now");
		const s = normalizeStoryboard(reply({ parts: [{ ...part(), id: "overview", title: "The whole path", section: 11, figure: "M.1" }, part()] }), "now")!;
		const outline = paperOutline(doc, [], s);
		assert.match(outline, /How CellGemma, a model that predicts .*, broken into parts you can animate \(show one with `animation`, by its name\), each with its numbered movements:/);
		assert.match(outline, /overview — The whole path \(section 11, Figure M\.1\): /);
		assert.match(outline, /gene-tokenizer — One gene, one token: Maps each gene symbol/);
		assert.match(outline, /gene-tokenizer — One gene, one token: .*\n {4}1\. Each symbol is looked up/);
		assert.ok(!paperOutline(doc, []).includes("broken into parts"), "a paper with no breakdown says nothing about one");
	});
});

describe("the animation tool", () => {
	const KEY = "cccccccccccccccc";
	const tools = (chatId: string, onSpawn: (input: unknown) => void = () => {}) => renderJobTools({
		chatId,
		jobStore: { findJobByToolCallId: () => undefined, createJob: (j: object) => ({ ...j, id: "job_1" }) } as unknown as JobStore,
		spawn: (_job, input) => onSpawn(input),
	});

	it("dispatches the part with the brief already written", async () => {
		setChatPaper("chat-anim", KEY);
		updateManifest(KEY, "/tmp/p.pdf", (m) => { m.storyboard = normalizeStoryboard(reply(), "now")!; });
		let sent: Record<string, unknown> | undefined;
		const text = await tools("chat-anim", (input) => { sent = input as Record<string, unknown>; }).animation!.execute("c1", { part: "gene-tokenizer" });
		assert.match(textOf(text), /Dispatched \(job job_1\)/);
		assert.equal(sent?.part, "gene-tokenizer");
		assert.equal(sent?.title, "One gene, one token");
		assert.match(String(sent?.brief), /Data that enters: A rank-ordered cell sentence/);
		// By number too.
		await tools("chat-anim", (input) => { sent = input as Record<string, unknown>; }).animation!.execute("c2", { part: 1 });
		assert.equal(sent?.part, "overview");
	});

	it("names the parts it does have when asked for one it does not", async () => {
		setChatPaper("chat-anim", KEY);
		await assert.rejects(tools("chat-anim").animation!.execute("c3", { part: "decoder" }), /no part "decoder".*overview, gene-tokenizer/s);
	});

	it("says what to do instead when a part could not be animated", async () => {
		setChatPaper("chat-anim", KEY);
		updateManifest(KEY, "/tmp/p.pdf", (m) => { m.storyboard!.renders = { overview: { state: "failed", error: "the scene would not render", at: "now" } }; });
		await assert.rejects(tools("chat-anim").animation!.execute("c4", { part: "overview" }), /could not be animated \(the scene would not render\).*use `manim`/s);
	});

	it("sends the guide to manim when the paper has no breakdown at all", async () => {
		setChatPaper("chat-none", "dddddddddddddddd");
		updateManifest("dddddddddddddddd", "/tmp/q.pdf", () => {});
		await assert.rejects(tools("chat-none").animation!.execute("c5", { part: "overview" }), /no animation breakdown.*use `manim`/s);
	});

	it("asks for the paper first when none has been read", async () => {
		await assert.rejects(tools("chat-never-read").animation!.execute("c6", { part: "overview" }), /no paper has been read/);
	});
});

// The breakdown is prepared in the background when the paper is first read,
// so the guide's first `animation` call lands while that pass is still
// running. Before this, the tool reported that the paper had no breakdown and
// the guide fell back to the figure-only walkthrough for good (2026-12-03).
describe("the outline while the breakdown is still being prepared", () => {
	it("tells the guide one is coming and that the call will wait", () => {
		const markdown = "# A paper\n\nText.";
		const doc = describeDocument(markdown, "pdf-text", 1, "now");
		const pending = paperOutline(doc, [], null, true);
		assert.match(pending, /A breakdown of what this paper builds, part by part, is being prepared right now\. Ask for its first part with `animation` \("overview"\): the call waits for it\./);
		// Once it exists, the list replaces the notice.
		const ready = paperOutline(doc, [], normalizeStoryboard(reply(), "now"), true);
		assert.ok(!ready.includes("being prepared right now"));
		assert.match(ready, /broken into parts you can animate/);
		// And a paper whose pass found nothing says neither.
		const none = paperOutline(doc, [], null, false);
		assert.ok(!none.includes("being prepared") && !none.includes("broken into parts"));
	});
});
