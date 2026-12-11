/** papersplainer: the section card (reading layout A, with C for big figures). */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { isSectionCardDetails, MAX_ANGLE_WORDS, MAX_POINT_WORDS, normalizeSectionCard, normalizeStepCard, SECTION_ANGLES, type SectionCardDetails } from "../src/core/section-card.ts";
import { beatClipName, normalizeStoryboard } from "../src/core/model-storyboard.ts";
import { animationsDir } from "../src/agent/subagents/paper-cache-store.ts";
import { chatRendersDir } from "../src/agent/subagents/render-env.ts";
import { chatPaperKey, forgetChatPaper, paperCacheDir, paperKeyForFile, updateManifest } from "../src/agent/subagents/paper-cache-store.ts";
import { paperConverterKeys } from "../src/agent/subagents/paper-document.ts";
import { createPaperTextTool } from "../src/agent/tools/paper-text.ts";
import { createSectionTool } from "../src/agent/tools/section-card.ts";
import { chatStore } from "../src/store/chats.ts";
import { SectionCardView } from "../components/artifacts/section-card.tsx";

const PDF = path.resolve("tests/fixtures/synthetic-paper.pdf");
const chats: string[] = [];
const savedKey = paperConverterKeys.mistral;
after(async () => {
	fs.rmSync(paperCacheDir(await paperKeyForFile(PDF)), { recursive: true, force: true });
	for (const id of chats) { forgetChatPaper(id); chatStore.deleteChat(id); }
	paperConverterKeys.mistral = savedKey;
});

const step = {
	title: " How it works ",
	angles: {
		goal: "To predict how a cell responds we need its genes as words, so this step turns expression counts into an ordered list of gene names.",
		plain: "Like lining books up by how often they are borrowed.",
		data: "In: 12 counts for one cell. Out: the 10 expressed gene names, highest first.",
		example: "TP53 5, MYC 2, FOS 0 → TP53 MYC.",
		paper: "Genes are ranked by $x_g$ and zeros dropped (p. 3).",
	},
	summary: "A cell's counts become a sentence of gene names, most expressed first.",
};

const base = { title: " How it works ", points: [{ label: "The input", text: "Reads." }, { label: "The model", text: "A fit." }], takeaway: "Counts come from the fit." };

describe("normalizeSectionCard", () => {
	it("trims, gives each point its own colour, and keeps a chosen colour", () => {
		const card = normalizeSectionCard({ ...base, points: [...base.points, { label: "The catch", text: "No controls.", tone: "amber" }] });
		assert.equal(card.title, "How it works");
		assert.deepEqual(card.points.map((p) => p.tone), ["blue", "green", "amber"]);
		assert.equal(card.layout, "stack");
		assert.ok(isSectionCardDetails(card));
	});

	it("the side layout needs a figure", () => {
		assert.equal(normalizeSectionCard({ ...base, layout: "side" }).layout, "stack");
		assert.equal(normalizeSectionCard({ ...base, layout: "side", figure: 2 }).layout, "side");
	});

	it("refuses walls of text with a message that says what to do", () => {
		const long = Array.from({ length: MAX_POINT_WORDS + 1 }, () => "word").join(" ");
		assert.throws(() => normalizeSectionCard({ ...base, points: [{ label: "Long", text: long }] }), /has 71 words; the limit is 70\. Cut it, or split the section\./);
		assert.throws(() => normalizeSectionCard({ ...base, takeaway: long }), /the takeaway has 71 words/);
		assert.throws(() => normalizeSectionCard({ ...base, points: [{ label: "a label that runs far too long", text: "x" }] }), /two or three words/);
		assert.throws(() => normalizeSectionCard({ ...base, points: Array.from({ length: 6 }, (_, i) => ({ label: `P${i}`, text: "x" })) }), /at most 5 points/);
		assert.throws(() => normalizeSectionCard({ ...base, points: [{ label: " ", text: "x" }] }), /at least one point/);
	});
});

describe("normalizeStepCard", () => {
	it("turns the five angles into the five fixed points, in order and colour, and the summary into the closing line", () => {
		const card = normalizeStepCard(step);
		assert.equal(card.title, "How it works");
		assert.equal(card.kind, "angles");
		assert.deepEqual(card.points.map((p) => p.label), SECTION_ANGLES.map((a) => a.label));
		assert.deepEqual(card.points.map((p) => p.tone), ["blue", "green", "amber", "rose", "violet"]);
		assert.equal(card.points[0]!.text, step.angles.goal);
		assert.equal(card.takeaway, step.summary);
		assert.ok(isSectionCardDetails(card));
	});

	it("every angle is required and short; an angle that will not fit means the step is too big", () => {
		assert.throws(() => normalizeStepCard({ ...step, angles: { ...step.angles, plain: " " } }), /"plain" \(In plain words\) is empty: every step is seen from all five angles/);
		const long = Array.from({ length: MAX_ANGLE_WORDS + 1 }, () => "word").join(" ");
		assert.throws(() => normalizeStepCard({ ...step, angles: { ...step.angles, data: long } }), /has 46 words; the limit is 45\. The step is too big: cut it, or split it into two steps\./);
		assert.throws(() => normalizeStepCard({ ...step, summary: " " }), /summary is empty/);
	});
});

describe("the section tool", () => {
	it("attaches the paper's figure from the cache, and refuses a figure the paper does not have", async () => {
		paperConverterKeys.mistral = () => undefined;
		const chat = chatStore.createChat("Test: section card", "paper");
		chats.push(chat.id);
		await createPaperTextTool({ chatId: chat.id }).execute("p0", { path: PDF });
		const tool = createSectionTool({ chatId: chat.id, chatStore });
		const shown = await tool.execute("s1", { ...step, kicker: "Methods · p. 2", figure: 1, layout: "side" });
		const details = shown.details as SectionCardDetails;
		assert.equal(details.layout, "side");
		assert.equal(details.figure?.number, 1);
		assert.equal(details.figure?.cropped, true);
		assert.match(details.figure?.caption ?? "", /^Figure 1\. Overview of the method/);
		assert.ok(chatStore.getChat(chat.id)?.imageSnapshots?.[details.figure!.snapshotId], "the figure is saved with the chat");
		assert.match(shown.content.map((c) => ("text" in c ? c.text : "")).join(""), /Do not restate it/);
		// A figure that could not be cut out is shown as its page (every
		// figure of this fixture is cut out now, so mark one as it would be).
		updateManifest(chatPaperKey(chat.id)!, PDF, (m) => { delete m.figures!.find((f) => f.number === 2)!.cropped; });
		const page = await tool.execute("s2", { ...step, figure: "2" });
		assert.match(page.content.map((c) => ("text" in c ? c.text : "")).join(""), /page 3, which carries Figure 2, is shown whole: say where on it to look/);
		await assert.rejects(tool.execute("s3", { ...step, figure: 9 }), /there is no Figure 9; this paper's figures are: 1, 2, 3/);
		const plain = await tool.execute("s4", step);
		assert.equal((plain.details as SectionCardDetails).figure, undefined);
		assert.equal((plain.details as SectionCardDetails).kind, "angles");
	});

	it("draws where the step is in the whole model and plays just its movement once rendered", async () => {
		paperConverterKeys.mistral = () => undefined;
		const chat = chatStore.createChat("Test: step card", "paper");
		chats.push(chat.id);
		await createPaperTextTool({ chatId: chat.id }).execute("p0", { path: PDF });
		const key = chatPaperKey(chat.id)!;
		const storyboard = normalizeStoryboard({
			subject: "a toy model",
			parts: [
				{ id: "overview", title: "The whole path", summary: "End to end.", input: "counts", steps: ["counts enter", "a guess leaves"], output: "a guess" },
				{ id: "ranker", title: "Ranking genes", summary: "Orders genes.", input: "counts", steps: ["bars sort", "zeros drop", "bars become words"], output: "a sentence" },
			],
		}, new Date().toISOString())!;
		storyboard.renders = { ranker: { state: "ready", file: "ranker.mp4", beats: [2], at: new Date().toISOString() }, overview: { state: "rendering", at: new Date().toISOString() } };
		updateManifest(key, PDF, (m) => { m.storyboard = storyboard; });
		fs.mkdirSync(animationsDir(key), { recursive: true });
		fs.writeFileSync(path.join(animationsDir(key), beatClipName("ranker", 2)), "clip");
		const tool = createSectionTool({ chatId: chat.id, chatStore });
		const text = (r: { content: unknown[] }) => (r.content as { text?: string }[]).map((c) => c.text ?? "").join("");

		const shown = await tool.execute("s1", { ...step, part: "ranker", beat: 2 });
		const details = shown.details as SectionCardDetails;
		assert.deepEqual(details.whole, { parts: ["The whole path", "Ranking genes"], current: 1 });
		assert.deepEqual(details.clip, { file: "ranker-beat2.mp4", beat: 2, part: "Ranking genes" });
		assert.equal(fs.readFileSync(path.join(chatRendersDir(chat.id), "ranker-beat2.mp4"), "utf8"), "clip", "the clip is served from the chat");
		assert.match(text(shown), /the clip of movement 2 \("zeros drop"\) is on the card/);

		const notCut = await tool.execute("s2", { ...step, part: "2", beat: 1 });
		assert.equal((notCut.details as SectionCardDetails).clip, undefined);
		assert.match(text(notCut), /no separate movement clips/);
		const pending = await tool.execute("s3", { ...step, part: "overview", beat: 1 });
		assert.match(text(pending), /not ready yet \(the part's animation is still rendering\)/);

		const recap = await tool.execute("s4", { ...step, part: "all" });
		assert.deepEqual((recap.details as SectionCardDetails).whole, { parts: ["The whole path", "Ranking genes"], current: null });
		await assert.rejects(tool.execute("s5", { ...step, part: "decoder" }), /there is no part "decoder"; this paper's parts are: overview, ranker, or "all"/);
		await assert.rejects(tool.execute("s6", { ...step, part: "ranker", beat: 4 }), /has 3 movements; beat 4 does not exist/);
	});
});

describe("SectionCardView", () => {
	const figure = { number: 1, cropped: true, path: "figure-1.png", caption: "Figure 1. Overview.", mimeType: "image/png" as const, snapshotId: "abc", width: 800, height: 400 };
	it("renders title, kicker, coloured points and the takeaway; figure above the points when stacked", () => {
		const html = renderToStaticMarkup(<SectionCardView details={{ ...normalizeSectionCard({ ...base, kicker: "Methods · p. 2", figure: 1 }), figure }} />);
		assert.match(html, /data-testid="section-card" data-layout="stack"/);
		assert.ok(html.includes("Methods · p. 2") && html.includes("How it works"));
		assert.equal((html.match(/data-testid="section-point"/g) ?? []).length, 2);
		assert.match(html, /data-tone="blue"[^>]*>.*The input/s);
		assert.ok(html.indexOf('data-testid="section-figure"') < html.indexOf('data-testid="section-points"'));
		assert.ok(html.indexOf('data-testid="section-points"') < html.indexOf('data-testid="section-takeaway"'));
		assert.ok(html.includes("Figure 1. Overview."));
	});
	it("a step card shows the whole model with its part lit, the movement's clip, and ties the angles together", () => {
		const details: SectionCardDetails = { ...normalizeStepCard(step), whole: { parts: ["Overview", "Ranking", "Model"], current: 1 }, clip: { file: "ranking-beat1.mp4", beat: 1, part: "Ranking" } };
		const html = renderToStaticMarkup(<SectionCardView details={details} />);
		assert.equal((html.match(/data-testid="section-point"/g) ?? []).length, 5);
		assert.match(html, /data-testid="section-whole"/);
		assert.match(html, /aria-current="step"[^>]*>Ranking</);
		assert.ok(html.includes("Putting it together") && !html.includes(">Takeaway<"));
		assert.ok(html.indexOf('data-testid="section-whole"') < html.indexOf("How it works"));
		const recap = renderToStaticMarkup(<SectionCardView details={{ ...normalizeStepCard(step), whole: { parts: ["Overview", "Ranking"], current: null } }} />);
		assert.equal((recap.match(/bg-foreground px-2/g) ?? []).length, 2, "the recap lights every part");
	});

	it("the side layout pins the figure beside the points; without a figure there is none", () => {
		const side = renderToStaticMarkup(<SectionCardView details={{ ...normalizeSectionCard({ ...base, figure: 1, layout: "side" }), figure }} />);
		assert.match(side, /data-layout="side"/);
		assert.match(side, /sticky/);
		const plain = renderToStaticMarkup(<SectionCardView details={normalizeSectionCard(base)} />);
		assert.ok(!plain.includes('data-testid="section-figure"'));
	});
});
