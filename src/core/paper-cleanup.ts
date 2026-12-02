/**
 * papersplainer: tidying a paper's text when it comes from the PDF's own
 * text layer (no OCR). Pure.
 *
 * The text-layer converter marks any line in a large font as a heading and
 * emits a figure's or table's inner text one label per line. On a real paper
 * (Michael's CellGemma report, 2026-12-02) that produced an outline of 58
 * "sections" of which about 15 were real, and tens of thousands of one-word
 * lines. This module:
 *
 *  - removes the running header and the page-number line of each page;
 *  - keeps a heading only when it reads like one (numbered, a standard name,
 *    or a short stand-alone title), and gives numbered headings a level from
 *    their numbering;
 *  - promotes unmarked numbered subsection lines ("M.1.2. Architecture");
 *  - replaces a figure's label soup by a one-line pointer, and joins a
 *    table's cells into one line.
 *
 * Headings it is unsure about are listed so a model can be asked once
 * (agent/subagents/paper-outline.ts); `dropHeadings` applies the answer.
 */

export interface PageText { page: number; text: string }

export interface UncertainHeading {
	/** Position among the uncertain headings (stable for one input). */
	index: number;
	title: string;
	page: number;
}

export interface CleanupReport {
	runningHeader?: string;
	pageNumbersRemoved: number;
	headingsKept: number;
	headingsDemoted: number;
	headingsPromoted: number;
	figureLabelRuns: number;
	tableCellRuns: number;
	otherRuns: number;
}

export interface CleanedPaper {
	pages: PageText[];
	uncertain: UncertainHeading[];
	report: CleanupReport;
}

/** "Figure 2", "Fig. S3", "Table A.9", "Extended Data Fig. 4": the label kind and its printed id. */
export const CAPTION_LABEL = /^(?:[#>*_\s]*)(?:(?:Extended\s+Data|Supplementary|Supplemental|Supp\.)\s+)?(Figure|Fig\.?|FIGURE|FIG\.?|Table|TABLE)\s*((?:[A-Z]{1,2}\.?)?\d{1,3}(?:\.\d{1,2})?)\s*(?:[.:|]|\*\*|__|—|–|-\s)\s*(.*)$/;

export function captionOf(line: string): { kind: "figure" | "table"; label: string; rest: string } | null {
	const m = CAPTION_LABEL.exec(line.trim());
	if (!m) return null;
	return { kind: /^t/i.test(m[1]!) ? "table" : "figure", label: m[2]!, rest: m[3]! };
}

const HEADING_LINE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const stripMarks = (line: string): string => line.replace(/^#{1,6}\s+/, "").trim();
const wordsOf = (text: string): string[] => text.split(/\s+/).filter(Boolean);

// No leading zero: "0.4 GEARS" is an axis tick beside a label, not a heading.
const NUMBERED = /^((?:[A-Z]\.)?[1-9]\d?(?:\.\d{1,2}){0,3})\.?\s+(\p{Lu}.*)$/u;
const ROMAN = /^([IVX]{1,4})\.\s+(\p{Lu}.*)$/u;
const KNOWN = /^(?:abstract|introduction|background|related work|results?(?: and discussion)?|discussion|conclusions?|(?:online |star |materials and )?methods?|experimental procedures|references|bibliography|acknowledge?ments?|appendi(?:x|ces)|supplementary (?:information|materials?|data|notes?|methods|results|figures|tables)|(?:data|code) (?:and code )?availability|author contributions|competing interests|declaration of interests|funding|limitations(?: of the study)?|significance|summary|highlights|key points)\b.{0,40}$/i;

const endsLikeProse = (text: string): boolean => /[.,;:]$/.test(text);
const numericTokens = (text: string): number => wordsOf(text).filter((w) => /^[-+−]?\d+(?:[.,]\d+)?%?$/.test(w)).length;

/** How deep a numbered heading sits: "2." 1, "2.1." 2, "M.1." 1, "M.3.3.1." 3. */
function numberedDepth(id: string): number {
	return Math.min(3, Math.max(1, id.replace(/^[A-Z]\./, "").split(".").length));
}

/** A heading by its numbering: its level, or null when the line is not one. */
function numberedHeading(text: string): { level: 1 | 2 | 3 } | null {
	if (endsLikeProse(text) || wordsOf(text).length > 14) return null;
	const m = NUMBERED.exec(text);
	if (m) {
		// "100 200 300" and "10 mM NaCl" are not headings: need a real word.
		if (!/\p{L}{3,}/u.test(m[2]!) || numericTokens(m[2]!) >= 2) return null;
		return { level: numberedDepth(m[1]!) as 1 | 2 | 3 };
	}
	return ROMAN.test(text) ? { level: 1 } : null;
}

const isKnown = (text: string): boolean => KNOWN.test(text) && wordsOf(text).length <= 8 && !endsLikeProse(text);

/** A short stand-alone title that is neither numbered nor a standard name. */
function plausibleTitle(text: string): boolean {
	const words = wordsOf(text);
	// A line that fills the column is wrapped prose in a large font.
	if (words.length === 0 || words.length > 12 || text.length >= 80) return false;
	if (endsLikeProse(text) || /^\(?[a-z]\)/.test(text) || /^\p{Ll}/u.test(text)) return false;
	if (numericTokens(text) >= 2 || !/\p{L}{3,}/u.test(text)) return false;
	return captionOf(text) === null;
}

/** An unmarked line that is a numbered subsection title ("M.1.2. Architecture & Training"). */
function promotable(line: string): { level: 1 | 2 | 3 } | null {
	const text = line.trim();
	const m = /^(?:[A-Z]\.[1-9]\d?(?:\.\d{1,2}){0,3}|[1-9]\d?(?:\.\d{1,2}){1,3})(\.?)\s+\p{Lu}/u.exec(text);
	if (!m) return null;
	const words = wordsOf(text);
	// Without the closing dot ("2.1 Data") a single word is too thin to trust.
	if (words.length < (m[1] ? 2 : 3) || words.length > 14) return null;
	const long = words.slice(1).filter((w) => /\p{L}{4,}/u.test(w));
	if (long.length === 0 || long.filter((w) => /^\p{Lu}/u.test(w)).length * 2 < long.length) return null;
	return numberedHeading(text);
}

const isShort = (line: string): boolean => {
	const words = wordsOf(line);
	return words.length > 0 && words.length <= 5 && line.trim().length <= 40;
};

const MIN_RUN = 10;
const MAX_CAPTION_CHARS = 2500;

/** Join each caption's wrapped lines into one paragraph. A caption ends
 *  with its paragraph: a line that closes a sentence well short of the
 *  column, or the start of a heading, another caption, or a run of labels. */
function joinCaptions(lines: readonly Line[]): Line[] {
	const out: Line[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.heading || !captionOf(line.text)) { out.push(line); continue; }
		let text = line.text.trim();
		let widest = text.length;
		let last = text;
		while (i + 1 < lines.length && text.length < MAX_CAPTION_CHARS) {
			const next = lines[i + 1]!;
			if (/[.!?]$/.test(last) && last.length < widest * 0.8) break;
			if (next.heading || captionOf(next.text) || isShort(next.text)) break;
			last = next.text.trim();
			widest = Math.max(widest, last.length);
			// A word broken at the line end ("Fig-" / "ure") is rejoined.
			text = /\p{L}-$/u.test(text) && /^\p{Ll}/u.test(last) ? `${text.slice(0, -1)}${last}` : `${text} ${last}`;
			i++;
		}
		out.push({ text });
	}
	return out;
}

interface Line { text: string; heading?: { level: 1 | 2 | 3; uncertain?: number } }

/**
 * Clean the pages of a text-layer conversion. `dropHeadings` holds indices
 * from a previous run's `uncertain` list to demote (the model's answer).
 */
export function cleanPaperText(input: readonly PageText[], dropHeadings: ReadonlySet<number> = new Set()): CleanedPaper {
	const report: CleanupReport = { pageNumbersRemoved: 0, headingsKept: 0, headingsDemoted: 0, headingsPromoted: 0, figureLabelRuns: 0, tableCellRuns: 0, otherRuns: 0 };
	const split = input.map((p) => ({ page: p.page, lines: p.text.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim() !== "") }));

	// 1. The running header: the same first line on many pages.
	const tops = new Map<string, number>();
	for (const p of split) {
		const top = p.lines[0] ? stripMarks(p.lines[0]) : "";
		if (top.length >= 8) tops.set(top, (tops.get(top) ?? 0) + 1);
	}
	let header: string | undefined;
	for (const [text, count] of tops) {
		if (count >= Math.max(3, Math.ceil(split.length * 0.25)) && (!header || count > tops.get(header)!)) header = text;
	}
	if (header) report.runningHeader = header;
	const endsInNumber = split.filter((p) => /^\d{1,4}$/.test(p.lines.at(-1)?.trim() ?? "")).length;
	const stripPageNumbers = split.length >= 3 && endsInNumber >= split.length * 0.5;
	for (const p of split) {
		if (header && p.lines[0]) {
			const top = stripMarks(p.lines[0]);
			// A figure's first label is sometimes glued to the header line.
			if (top === header) p.lines.shift();
			else if (top.startsWith(`${header} `)) p.lines[0] = top.slice(header.length).trim();
		}
		if (stripPageNumbers && /^\d{1,4}$/.test(p.lines.at(-1)?.trim() ?? "")) { p.lines.pop(); report.pageNumbersRemoved++; }
	}

	// 2. Headings. A run is adjacent heading lines: a paragraph set in a
	// large font (a caption, an appendix intro) comes out as a long run.
	const uncertain: UncertainHeading[] = [];
	const pages: { page: number; lines: Line[] }[] = [];
	for (const p of split) {
		const out: Line[] = [];
		for (let i = 0; i < p.lines.length; i++) {
			const m = HEADING_LINE.exec(p.lines[i]!);
			if (!m) {
				const promoted = promotable(p.lines[i]!);
				if (promoted) { out.push({ text: p.lines[i]!.trim(), heading: promoted }); report.headingsPromoted++; } else out.push({ text: p.lines[i]! });
				continue;
			}
			let end = i;
			while (end + 1 < p.lines.length && HEADING_LINE.test(p.lines[end + 1]!)) end++;
			const run = p.lines.slice(i, end + 1).map((l) => HEADING_LINE.exec(l)![2]!.replace(/[*_`]+/g, "").trim());
			let inCaption = false;
			const decided: Line[] = run.map((text) => {
				if (captionOf(text)) { inCaption = true; return { text }; }
				const numbered = numberedHeading(text);
				if (numbered) { inCaption = false; return { text, heading: numbered }; }
				if (isKnown(text)) { inCaption = false; return { text, heading: { level: 1 } }; }
				// Inside a long run, or after a caption began, anything else is prose.
				if (inCaption || run.length >= 3 || !plausibleTitle(text)) return { text };
				return { text, heading: { level: 1, uncertain: -1 } };
			});
			// A title broken over two lines is one heading.
			if (decided.length === 2 && decided.every((d) => d.heading?.uncertain === -1)) decided.splice(0, 2, { text: `${decided[0]!.text} ${decided[1]!.text}`, heading: { level: 1, uncertain: -1 } });
			for (const d of decided) {
				if (d.heading?.uncertain === -1) {
					const index = uncertain.length;
					uncertain.push({ index, title: d.text, page: p.page });
					if (dropHeadings.has(index)) delete d.heading;
					else d.heading.uncertain = index;
				}
				if (d.heading) report.headingsKept++;
				else report.headingsDemoted++;
				out.push(d);
			}
			i = end;
		}
		pages.push({ page: p.page, lines: joinCaptions(out) });
	}

	// 3. Label soup: long runs of very short lines.
	const cleaned: PageText[] = pages.map((p) => {
		const captions = p.lines.map((l, at) => ({ at, cap: l.heading ? null : captionOf(l.text) })).filter((c): c is { at: number; cap: NonNullable<ReturnType<typeof captionOf>> } => c.cap !== null);
		const out: string[] = [];
		const flush = (run: Line[], start: number): void => {
			if (run.length < MIN_RUN) { out.push(...run.map((l) => l.text)); return; }
			const before = captions.filter((c) => c.at < start).at(-1);
			const after = captions.find((c) => c.at >= start + run.length);
			const cells = run.map((l) => l.text.trim());
			if (before?.cap.kind === "table") {
				report.tableCellRuns++;
				out.push(`[Table ${before.cap.label}: cells in reading order, layout lost] ${cells.join(" | ")}`);
			} else if (after?.cap.kind === "figure" || before?.cap.kind === "figure") {
				report.figureLabelRuns++;
				const label = (after?.cap.kind === "figure" ? after : before!).cap.label;
				out.push(`[Figure ${label} is here. Its ${cells.length} text labels are left out: show it with paper_figure, and have the pdf tool read it when you need what it shows.]`);
			} else {
				report.otherRuns++;
				out.push(cells.join(" | "));
			}
		};
		let run: Line[] = [];
		let runStart = 0;
		p.lines.forEach((line, at) => {
			if (!line.heading && isShort(line.text)) { if (run.length === 0) runStart = at; run.push(line); return; }
			flush(run, runStart);
			run = [];
			out.push(line.heading ? `${"#".repeat(line.heading.level)} ${line.text}` : line.text);
		});
		flush(run, runStart);
		return { page: p.page, text: out.join("\n\n") };
	});
	return { pages: cleaned, uncertain, report };
}

/** A natural order for printed labels: 1, 2, 10, then A.1, A.2, M.1, S1. */
export function compareLabels(a: string, b: string): number {
	const plainA = /^\d/.test(a), plainB = /^\d/.test(b);
	if (plainA !== plainB) return plainA ? -1 : 1;
	return a.localeCompare(b, "en", { numeric: true });
}

/** Sections that carry numbered equations ("(3)", "(M.12)" ending a line). */
const EQUATION_NUMBER = /\((?:[A-Z]{1,2}\.?)?\d{1,3}[a-z]?\)\s*$/gm;
export function countNumberedEquations(text: string): number {
	return (text.match(EQUATION_NUMBER) ?? []).length;
}
