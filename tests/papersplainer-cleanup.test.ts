/**
 * papersplainer: tidying a text-layer paper (core/paper-cleanup.ts), finding
 * figures and tables from page geometry (core/paper-layout.ts), and the
 * formula pass's choice of what to read. The page texts below copy the
 * patterns of a real 92-page report whose first conversion gave 58
 * "sections", one cut-out figure in six, no tables and one formula card.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "papersplainer-cleanup-"));
process.env.LH_DATA_DIR = TMP;
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const { captionOf, cleanPaperText, compareLabels, countNumberedEquations } = await import("../src/core/paper-cleanup.ts");
const { findByPrintedId, findCaptions } = await import("../src/core/paper-cache.ts");
const { describeDocument, pageMark, paperOutline } = await import("../src/core/paper-document.ts");
const { captionBlock, figureRegion, tableRegion } = await import("../src/core/paper-layout.ts");
const { formulaWindows, MAX_FORMULA_PASSES } = await import("../src/agent/subagents/paper-formulas.ts");
const { screenOutlineReview } = await import("../src/agent/subagents/paper-outline.ts");
const { ensurePaperDocument, paperConverterKeys } = await import("../src/agent/subagents/paper-document.ts");

const HEADER = "Predicting Responses to Many Perturbations with a Language Model";
const body = (n: number, seed: string): string[] => Array.from({ length: n }, (_, i) => `${seed} sentence ${i + 1} runs the full width of the column so that it reads as ordinary body text here.`);
const labels = (n: number): string[] => Array.from({ length: n }, (_, i) => (i % 2 ? `Unseen Drug ${i}` : `0.${i}`));
const page = (n: number, lines: string[]): { page: number; text: string } => ({ page: n, text: lines.join("\n\n") });

/** Pages in the shape the text-layer converter produces: every line apart. */
function paper(): { page: number; text: string }[] {
	return [
		page(1, ["2026-12-01", "# Predicting Responses to Many", "# Perturbations with a Language Model", ...body(4, "Abstract"), "the University of Somewhere"]),
		page(2, [HEADER, "### 1. Introduction", ...body(5, "Intro"), "2"]),
		page(3, [
			`# ${HEADER}`, ...labels(14), "# (b)Model", ...labels(12),
			"# Figure 1 | Overview of the model. (a) The model receives a baseline profile and a perturbation",
			"# descriptor and writes a signed residual sequence of the genes that change the most in response.",
			"# (b) Evaluation across 32 held-out settings.",
			...body(2, "After the figure"), "3",
		]),
		page(4, [HEADER, "### 2. Results", "2.1. Defining Generalization Across Regimes", ...body(4, "Results"), "0.4 GEARS", "0.30 Rhaister", ...body(1, "More"), "4"]),
		page(5, [
			HEADER, "## METHODS", "### M.1. Model", "M.1.1. Cell Sequence Representation & Prompt Design", ...body(2, "Methods"),
			"s = g(1) g(2) ... g(K) (M.1)", ...body(1, "Where"), "L = sum of the weighted errors (M.2)",
			"Table M.1 | Prompt schema. An example of the structured prompt the model is given for one cell.", ...labels(12), "5",
		]),
		page(6, [`# ${HEADER} 0.0 0.5 1.0 1.5`, ...labels(11), "Figure A.3 | Token lengths with the base and the gene-native tokenizer.", "# Appendix", "# A.1. Supplementary Data Details", "# This section summarizes the training and evaluation data described in the Methods above,", "# the cohort splits, and the composition of the corpus.", "6"]),
	];
}

describe("tidying a text-layer paper", () => {
	const cleaned = cleanPaperText(paper());
	const markdown = cleaned.pages.map((p) => `${pageMark(p.page)}\n\n${p.text}`).join("\n\n");
	const doc = describeDocument(markdown, "pdf-text", 6, "2026-12-02T00:00:00.000Z");
	const titles = doc.sections.map((s) => s.title);

	it("removes the running header and the page numbers", () => {
		assert.equal(cleaned.report.runningHeader, HEADER);
		assert.equal(cleaned.report.pageNumbersRemoved, 5);
		assert.equal(markdown.split(HEADER).length - 1, 1, "the header is gone from every page; only the title on page 1 remains");
		assert.ok(!/^#.*0\.0 0\.5 1\.0 1\.5/m.test(markdown), "axis ticks glued to a header line are not a heading");
	});

	it("keeps real headings, merges a title broken over two lines, and drops everything else in a large font", () => {
		assert.deepEqual(titles, [
			"Predicting Responses to Many Perturbations with a Language Model",
			"1. Introduction",
			"2. Results",
			"2.1. Defining Generalization Across Regimes",
			"METHODS",
			"M.1. Model",
			"M.1.1. Cell Sequence Representation & Prompt Design",
			"Appendix",
			"A.1. Supplementary Data Details",
		]);
		assert.deepEqual(doc.sections.map((s) => s.level), [1, 1, 1, 2, 1, 1, 2, 1, 1], "numbered headings take their level from the numbering");
		for (const false_ of ["(b)Model", "Figure 1", "This section summarizes", "0.4 GEARS", "0.30 Rhaister"]) assert.ok(!titles.some((t) => t.startsWith(false_)), `"${false_}" is not a section`);
		assert.equal(cleaned.report.headingsPromoted, 2, "the two unmarked numbered subsection lines");
	});

	it("keeps a short parent section that sits directly above its first subsection", () => {
		assert.ok(titles.includes("2. Results") && titles.includes("M.1. Model"));
	});

	it("leaves out a figure's labels with a pointer, and joins a table's cells into one marked line", () => {
		assert.match(markdown, /\[Figure 1 is here\. Its \d+ text labels are left out: show it with paper_figure/);
		assert.match(markdown, /\[Figure A\.3 is here\./);
		assert.match(markdown, /\[Table M\.1: cells in reading order, layout lost\] 0\.0 \| Unseen Drug 1 \| /);
		assert.ok(!/\n\nUnseen Drug 3\n\n/.test(markdown), "no label is left on a line of its own");
		assert.equal(cleaned.report.figureLabelRuns, 2);
		assert.equal(cleaned.report.tableCellRuns, 1);
	});

	it("joins a wrapped caption into one paragraph and finds prefixed ids", () => {
		const figures = findCaptions(cleaned.pages, "figure");
		assert.deepEqual(figures.map((f) => [f.number, f.label, f.page]), [[1, undefined, 3], [0, "A.3", 6]]);
		assert.match(figures[0]!.caption, /^Overview of the model\. \(a\) The model receives .* \(b\) Evaluation across 32 held-out settings\.$/);
		assert.deepEqual(doc.tables.map((t) => [t.label, t.page]), [["M.1", 5]]);
		assert.equal(findByPrintedId(figures, "Figure a.3")?.label, "A.3");
		assert.equal(findByPrintedId(figures, 1)?.number, 1);
		assert.equal(findByPrintedId(figures, "7"), undefined);
		const outline = paperOutline(doc, figures);
		assert.match(outline, /Figure A\.3 \(p\. 6\)/);
		assert.match(outline, /Table M\.1 \(p\. 5\)/);
	});

	it("lists only the paper's title as a heading it could not settle, and a model's answer can drop one", () => {
		assert.deepEqual(cleaned.uncertain.map((u) => [u.index, u.page]), [[0, 1]]);
		const dropped = cleanPaperText(paper(), new Set([0]));
		assert.ok(!dropped.pages[0]!.text.includes("# Predicting"), "the dropped heading is plain text");
		assert.deepEqual([...screenOutlineReview({ not_headings: [0, 5, "1", 0.5] }, cleaned.uncertain)], [0], "only known whole numbers are kept");
		assert.equal(screenOutlineReview("nonsense", cleaned.uncertain).size, 0);
	});

	it("does not mistake prose, ticks or captions for headings", () => {
		const odd = cleanPaperText([page(1, ["# 10%, 25% and 100% of the training mixture were used", "# 1-Wasserstein distance", "# Table A.9 | Pearson across settings", "# Conclusions", "5 Limitations", ...body(3, "x")])]);
		const kept = odd.pages[0]!.text.split("\n").filter((l) => l.startsWith("#"));
		assert.deepEqual(kept, ["# Conclusions"]);
	});

	it("recognises caption labels and orders printed ids", () => {
		assert.deepEqual(captionOf("Extended Data Fig. 4 | Controls."), { kind: "figure", label: "4", rest: "Controls." });
		assert.deepEqual(captionOf("## Table S2: Primers"), { kind: "table", label: "S2", rest: "Primers" });
		assert.equal(captionOf("As Figure 2 shows, it rises."), null);
		assert.deepEqual(["A.10", "2", "M.1", "10", "A.2", "1"].sort(compareLabels), ["1", "2", "10", "A.2", "A.10", "M.1"]);
	});
});

describe("what the formula pass reads", () => {
	it("counts numbered equations at line ends only", () => {
		assert.equal(countNumberedEquations("x = y (3)\nas in Equation (3) above\nz = w (M.12)\nq (A.2b)"), 3);
	});

	it("reads the opening and every section with numbered equations, however far in", () => {
		const intro = `# Title\n\n${"Opening text. ".repeat(3000)}`;
		const middle = `\n\n# 2. Results\n\n${"Results text. ".repeat(6000)}`;
		const methods = `\n\n# M.1. Model\n\nThe loss is\n\nL = a + b (M.1)\n\n${"Methods text. ".repeat(500)}`;
		const more = `\n\n# M.3. Evaluation\n\nR = c / d (M.7)\n\n${"Evaluation text. ".repeat(200)}`;
		const markdown = intro + middle + methods + more;
		assert.ok(markdown.indexOf("(M.1)") > 80_000, "the first equation is past the old 80,000-character cut");
		const windows = formulaWindows(markdown, describeDocument(markdown, "pdf-text", 40, "now").sections);
		assert.equal(windows.length, 1, "the opening and both sections fit one call");
		assert.match(windows[0]!, /^\[The paper's opening/);
		assert.ok(windows[0]!.includes("(M.1)") && windows[0]!.includes("(M.7)"));
		assert.ok(!windows[0]!.includes("Results text. Results text. Results text. ".repeat(900)), "a long section without equations is not sent");
	});

	it("splits many equation sections into a bounded number of calls, and falls back when there are none", () => {
		const sections = Array.from({ length: 12 }, (_, i) => `# M.${i + 1}. Part\n\nv = w (M.${i + 1})\n\n${"Text here. ".repeat(3500)}`).join("\n\n");
		const windows = formulaWindows(sections, describeDocument(sections, "pdf-text", 60, "now").sections);
		assert.ok(windows.length > 1 && windows.length <= MAX_FORMULA_PASSES);
		const plain = `# A paper\n\n${"No equations. ".repeat(100)}`;
		assert.deepEqual(formulaWindows(plain, describeDocument(plain, "pdf-text", 2, "now").sections), [plain]);
	});
});

describe("finding a figure or a table on its page", () => {
	const line = (text: string, x0: number, y0: number, x1: number, h = 0.012) => ({ text, box: { x0, y0, x1, y1: y0 + h } });
	const bodyLines = (from: number, n: number) => Array.from({ length: n }, (_, i) => line("Body text that fills the whole column from one margin to the other.", 0.1, from + i * 0.018, 0.9));

	it("takes the drawing that ends just above the caption, with its labels, and not the caption", () => {
		const layout = {
			lines: [...bodyLines(0.06, 4), line("Accuracy", 0.12, 0.3, 0.2), line("0.5", 0.07, 0.4, 0.095), line("Figure 2. Accuracy by read length across", 0.1, 0.56, 0.9), line("the four genomes.", 0.1, 0.575, 0.3), ...bodyLines(0.62, 6)],
			drawings: [{ x0: 0, y0: 0, x1: 1, y1: 1 }, { x0: 0.1, y0: 0.25, x1: 0.5, y1: 0.53 }, { x0: 0.52, y0: 0.27, x1: 0.9, y1: 0.54 }, { x0: 0.1, y0: 0.95, x1: 0.9, y1: 0.951 }],
		};
		const box = figureRegion(layout, "2")!;
		assert.ok(box.y0 > 0.2 && box.y0 < 0.26 && box.y1 <= 0.563 && box.y1 > 0.53, JSON.stringify(box));
		assert.ok(box.x0 < 0.08 && box.x1 > 0.89, "both panels and the axis label outside them");
		assert.deepEqual([captionBlock(layout, "figure", "2")!.first, captionBlock(layout, "figure", "2")!.last], [6, 7], "the wrapped caption line belongs to the caption");
	});

	it("returns nothing for a listing (no drawing), and does not take the next figure's drawing", () => {
		const layout = {
			lines: [line("for (i = 0; i < n; i++)", 0.1, 0.1, 0.4), line("Figure 1. Sample program.", 0.1, 0.2, 0.4), line("Figure 2. State machine.", 0.1, 0.6, 0.4)],
			drawings: [{ x0: 0.1, y0: 0.25, x1: 0.5, y1: 0.58 }],
		};
		assert.equal(figureRegion(layout, "1"), null);
		assert.ok(figureRegion(layout, "2"));
		assert.equal(figureRegion(layout, "9"), null, "no such caption");
	});

	it("keeps to the caption's column on a two-column page", () => {
		const layout = {
			lines: [line("Figure 3. Right-column plot.", 0.53, 0.5, 0.9)],
			drawings: [{ x0: 0.1, y0: 0.2, x1: 0.47, y1: 0.48 }, { x0: 0.53, y0: 0.25, x1: 0.9, y1: 0.48 }],
		};
		const box = figureRegion(layout, "3")!;
		assert.ok(box.x0 > 0.5, "the left column's drawing is another figure's");
	});

	it("cuts a table from its caption to its last rule, or to the first wide gap", () => {
		const rows = (from: number) => [line("Dataset Reads Samples", 0.1, from, 0.5), line("A 1000 3", 0.1, from + 0.02, 0.3), line("B 2500 8", 0.1, from + 0.04, 0.3)];
		const ruled = {
			lines: [line("Table 1. Datasets used.", 0.1, 0.2, 0.4), ...rows(0.23), ...bodyLines(0.31, 5)],
			drawings: [{ x0: 0.1, y0: 0.225, x1: 0.6, y1: 0.226 }, { x0: 0.1, y0: 0.29, x1: 0.6, y1: 0.291 }],
		};
		const a = tableRegion(ruled, "1")!;
		assert.ok(a.y0 < 0.2 && a.y1 > 0.29 && a.y1 < 0.31, JSON.stringify(a));
		const gapped = { lines: [line("Table 2. More.", 0.1, 0.2, 0.3), ...rows(0.23), ...bodyLines(0.4, 5)], drawings: [] };
		const b = tableRegion(gapped, "2")!;
		assert.ok(b.y1 > 0.28 && b.y1 < 0.4, JSON.stringify(b));
		assert.equal(tableRegion({ lines: [line("Table 3. Alone at the foot.", 0.1, 0.9, 0.5)], drawings: [] }, "3"), null);
	});
});

// A real paper, when one is at hand: LH_REAL_PAPER=/path/to/paper.pdf. The
// checks are loose on purpose: they catch the 2026-12-02 class of failure
// (an outline of noise, nothing cut out), not a paper's exact contents.
describe("a real paper", { skip: !process.env.LH_REAL_PAPER }, () => {
	it("converts to a sane outline with most drawn figures cut out", async () => {
		paperConverterKeys.mistral = () => undefined;
		const out = await ensurePaperDocument(process.env.LH_REAL_PAPER!, "bbbbbbbbbbbbbbbb");
		const sections = out.document.sections;
		assert.ok(sections.length >= 5 && sections.length <= Math.max(40, out.document.pages * 2), `${sections.length} sections for ${out.document.pages} pages`);
		for (const s of sections) assert.ok(!captionOf(s.title) && !/^\(?[a-z]\)/.test(s.title) && !/[.,;:]$/.test(s.title), `"${s.title}" reads like a heading`);
		assert.ok(out.figures.length > 0, "figures are found");
		assert.ok(out.figures.filter((f) => f.cropped).length * 3 >= out.figures.length, "at least a third of the figures are cut out");
		const lines = out.markdown.split("\n").filter((l) => l.trim());
		const tiny = lines.filter((l) => l.length <= 12 && !l.startsWith("<!--")).length;
		assert.ok(tiny < lines.length * 0.2, `${tiny} of ${lines.length} lines are a word or two`);
	});
});
