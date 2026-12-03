/**
 * papersplainer: finding where a figure or a table sits on a PDF page, from
 * the page's own geometry (no model, no OCR). Pure.
 *
 * The page gives two things: where its text lines are, and where it draws
 * (vector paths and embedded images). A figure is the cluster of drawing
 * that ends just above its caption (or starts just below it); a table is the
 * block of text and rules that follows its caption. When the geometry is not
 * clear enough, no box is returned and the whole page is shown instead.
 *
 * Boxes are fractions of the page's width and height, top-left origin.
 */

import { captionOf } from "./paper-cleanup.ts";
import type { FractionBox } from "./paper-document.ts";

export interface LayoutLine { text: string; box: FractionBox }
export interface PageLayout {
	lines: LayoutLine[];
	/** Painted vector paths and embedded images. */
	drawings: FractionBox[];
}

const width = (b: FractionBox): number => b.x1 - b.x0;
const height = (b: FractionBox): number => b.y1 - b.y0;
const area = (b: FractionBox): number => Math.max(0, width(b)) * Math.max(0, height(b));
const union = (a: FractionBox, b: FractionBox): FractionBox => ({ x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) });
const overlapX = (a: FractionBox, b: FractionBox): number => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
const clamp = (b: FractionBox): FractionBox => ({ x0: Math.max(0, b.x0), y0: Math.max(0, b.y0), x1: Math.min(1, b.x1), y1: Math.min(1, b.y1) });

/** Gap a figure may leave between its parts, and to its caption. */
const GAP = 0.035;
const PAD = 0.01;

/** The caption's line and the lines wrapped under it, as one block. */
export function captionBlock(layout: PageLayout, kind: "figure" | "table", label: string): { first: number; last: number; box: FractionBox } | null {
	const first = layout.lines.findIndex((l) => { const c = captionOf(l.text); return c !== null && c.kind === kind && c.label === label; });
	if (first < 0) return null;
	let box = layout.lines[first]!.box;
	let last = first;
	const lineHeight = Math.max(0.006, height(box));
	// A caption wraps only after a line that fills its column; a short line
	// ends it (what follows is the table's first row, or body text).
	const left = layout.lines[first]!.box.x0;
	const column = Math.max(...layout.lines.filter((l) => Math.abs(l.box.x0 - left) <= 0.02).map((l) => width(l.box)));
	for (let i = first + 1; i < layout.lines.length; i++) {
		const next = layout.lines[i]!;
		if (width(layout.lines[i - 1]!.box) < column * 0.85) break;
		// Wrapped caption lines: directly below, same left edge, close leading.
		if (captionOf(next.text) || Math.abs(next.box.x0 - layout.lines[first]!.box.x0) > 0.02 || next.box.y0 - box.y1 > lineHeight * 0.9 || next.box.y0 < box.y0) break;
		box = union(box, next.box);
		last = i;
	}
	return { first, last, box };
}

function usable(d: FractionBox): boolean {
	// A page-sized fill is the background, not a figure.
	return area(d) < 0.85 && (width(d) > 0.002 || height(d) > 0.002);
}

function grow(drawings: readonly FractionBox[], band: FractionBox, edge: number, direction: "up" | "down"): FractionBox | null {
	let region: FractionBox | null = null;
	let reach = edge;
	let columns = band;
	const pool = drawings.filter((d) => usable(d) && (direction === "up" ? d.y1 <= edge + 0.01 : d.y0 >= edge - 0.01));
	for (let changed = true; changed;) {
		changed = false;
		for (let i = pool.length - 1; i >= 0; i--) {
			const d = pool[i]!;
			const near = direction === "up" ? d.y1 >= reach - GAP : d.y0 <= reach + GAP;
			// In the caption's column: mostly inside it, or covering most of it.
			const shared = overlapX(d, columns);
			const inColumn = shared >= Math.max(0.001, width(d)) * 0.5 || shared >= width(columns) * 0.5;
			if (!near || !inColumn) continue;
			region = region ? union(region, d) : d;
			reach = direction === "up" ? Math.min(reach, d.y0) : Math.max(reach, d.y1);
			columns = union(columns, { ...d, y0: columns.y0, y1: columns.y1 });
			pool.splice(i, 1);
			changed = true;
		}
	}
	return region;
}

/** Labels that belong to the figure: text inside its height, and a row just above it. */
function withLabels(region: FractionBox, lines: readonly LayoutLine[], skip: (index: number) => boolean): FractionBox {
	let out = region;
	lines.forEach((line, index) => {
		if (skip(index) || width(line.box) > width(region)) return;
		const middle = (line.box.y0 + line.box.y1) / 2;
		const beside = line.box.x1 >= region.x0 - 0.015 && line.box.x0 <= region.x1 + 0.015;
		// Only labels within the drawing's own height: a line above it is the
		// page's running header or the end of the paragraph before the figure.
		const inside = middle >= region.y0 && middle <= region.y1 + 0.005;
		if (beside && inside) out = union(out, line.box);
	});
	return out;
}

/**
 * Where a figure is on its page: the drawing that ends just above its
 * caption, or failing that starts just below it. Null when the page draws
 * nothing there (a listing or a text-only figure) or the result is not
 * believable.
 */
export function figureRegion(layout: PageLayout, label: string): FractionBox | null {
	const caption = captionBlock(layout, "figure", label);
	if (!caption) return null;
	const band = { x0: caption.box.x0 - 0.01, x1: caption.box.x1 + 0.01, y0: 0, y1: 1 };
	const inCaption = (index: number): boolean => index >= caption.first && index <= caption.last;
	for (const direction of ["up", "down"] as const) {
		const region = grow(layout.drawings, band, direction === "up" ? caption.box.y0 : caption.box.y1, direction);
		if (!region) continue;
		// Drawing under this caption that sits on another figure's caption is
		// that figure's (captions are normally below): a listing has no drawing.
		if (direction === "down" && layout.lines.some((l, i) => !inCaption(i) && captionOf(l.text)?.kind === "figure" && l.box.y0 >= region.y1 - 0.01 && l.box.y0 <= region.y1 + GAP + 0.03)) continue;
		const full = clamp(withLabels(region, layout.lines, inCaption));
		// The figure must not swallow its own caption.
		const bounded = direction === "up" ? { ...full, y1: Math.min(full.y1, caption.box.y0) } : { ...full, y0: Math.max(full.y0, caption.box.y1) };
		if (height(bounded) < 0.04 || area(bounded) < 0.015 || area(bounded) > 0.8) continue;
		return clamp({ x0: bounded.x0 - PAD, y0: bounded.y0 - PAD, x1: bounded.x1 + PAD, y1: bounded.y1 + (direction === "up" ? 0.002 : PAD) });
	}
	return null;
}

/**
 * Where a table is on its page: its caption and what follows, down to its
 * last rule, or to the first wide gap in the text, or to the next caption.
 * Null when nothing follows the caption on that page.
 */
export function tableRegion(layout: PageLayout, label: string): FractionBox | null {
	const caption = captionBlock(layout, "table", label);
	if (!caption) return null;
	const nextCaption = layout.lines.find((l, i) => i > caption.last && l.box.y0 > caption.box.y1 && captionOf(l.text) !== null);
	const floor = nextCaption ? nextCaption.box.y0 - 0.004 : 1;
	const below = layout.lines.filter((l, i) => i > caption.last && l.box.y0 >= caption.box.y1 - 0.002 && l.box.y1 <= floor).sort((a, b) => a.box.y0 - b.box.y0);
	if (below.length === 0) return null;
	// Horizontal rules under the caption: a ruled table ends at its last one.
	// Only the run of rules that belongs to this table — the page's own footer
	// rule is also a wide thin line, far below it, and taking that one returned
	// the whole page (seen on a real 92-page report, 2026-12-02).
	const all = layout.drawings.filter((d) => usable(d) && height(d) < 0.004 && width(d) > 0.15 && d.y0 >= caption.box.y1 - 0.002 && d.y1 <= floor).sort((a, b) => a.y0 - b.y0);
	const rules: FractionBox[] = [];
	for (const rule of all) {
		const from = rules.at(-1)?.y1 ?? caption.box.y1;
		// The first rule sits just under the caption; later ones follow the
		// rows above them, never a third of a page apart.
		if (rule.y0 - from > (rules.length === 0 ? 0.08 : 0.35)) break;
		rules.push(rule);
	}
	let bottom: number;
	if (rules.length >= 2) bottom = rules.at(-1)!.y1;
	else {
		bottom = caption.box.y1;
		for (const line of below) {
			if (line.box.y0 - bottom > 0.03) break;
			bottom = Math.max(bottom, line.box.y1);
		}
	}
	let region = caption.box;
	for (const line of below) if (line.box.y1 <= bottom + 0.004) region = union(region, line.box);
	for (const rule of rules) if (rule.y1 <= bottom + 0.004) region = union(region, rule);
	region = { ...region, y1: Math.max(region.y1, bottom) };
	if (height(region) - height(caption.box) < 0.02) return null;
	if (area(region) > 0.9) return null;
	return clamp({ x0: region.x0 - PAD, y0: region.y0 - PAD, x1: region.x1 + PAD, y1: region.y1 + PAD });
}
