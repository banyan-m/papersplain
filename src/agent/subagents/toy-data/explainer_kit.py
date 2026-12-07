"""papersplainer: a kit of moving pieces for explaining how data moves
through a model, copied beside every scene the manim maker renders.

The motion in here was designed and checked by hand once, so a scene that
composes these pieces moves the way a 3Blue1Brown explainer does without
its author inventing that motion (and its bugs) every time. A scene uses it
with `from explainer_kit import *`.

No LaTeX anywhere: every number and label is Text, so it renders on a
computer without a TeX install.

Lessons baked in (each one cost a broken render):
- Playing an animation on one part of a group re-adds that part on top of
  its siblings: a filled box then hides its own title. Boxes here have no
  fill, so their outline can be animated alone; never set_stroke on a whole
  block, which outlines (and fattens) the title's letters too.
- Never Transform one Text into another: the glyphs scramble mid-change.
  Captions slide out and in instead (say()).
- Long gene-like names need font 18 and 1.25 spacing to stay apart.

Functions that take `scene` play their own animations; the others return
an animation (or a mobject) for the scene to play.
"""
from manim import *
import numpy as np

INK = WHITE
DIM = GREY_B


# ---------- data as geometry ----------

def bar_strip(values, labels, *, color=BLUE, scale=1.0, spacing=1.0, base=0.0, width=0.5, font_size=18):
    """A row of bars standing on one baseline (y=base), one per value, labels
    beneath. Each column is VGroup(bar, label) with .value and .name."""
    n = len(values)
    strip = VGroup()
    for i, (v, name) in enumerate(zip(values, labels)):
        h = max(abs(v) * scale, 0.03)
        bar = Rectangle(width=width, height=h).set_fill(color if v != 0 else DIM, 1).set_stroke(width=0)
        x = (i - (n - 1) / 2) * spacing
        bar.move_to([x, base + h / 2, 0])
        label = Text(str(name), font_size=font_size, color=DIM).next_to([x, base, 0], DOWN, buff=0.15)
        col = VGroup(bar, label)
        col.value = v
        col.name = str(name)
        strip.add(col)
    return strip


def grow_strip(strip, lag=0.08):
    """Animation: bars rise from the baseline one after another, labels fade in."""
    return LaggedStart(
        *[AnimationGroup(GrowFromEdge(c[0], DOWN), FadeIn(c[1], shift=0.1 * UP)) for c in strip],
        lag_ratio=lag,
    )


def sort_strip(scene, strip, *, run_time=2.6, arc=PI / 2.2, descending=True):
    """Columns physically move into order, arcing past each other.
    Reorders the strip's submobjects to match."""
    slots = sorted(c.get_x() for c in strip)
    order = sorted(range(len(strip)), key=lambda i: (-strip[i].value if descending else strip[i].value))
    anims = [strip[i].animate(path_arc=arc if k % 2 else -arc).set_x(slots[k]) for k, i in enumerate(order)]
    scene.play(*anims, run_time=run_time, rate_func=smooth)
    strip.submobjects = [strip[i] for i in order]


def value_cell(value, *, color=BLUE, size=0.9, font_size=26, fmt="{:.1f}", vmax=None, opaque=False):
    """One square cell showing a number, tinted by its size. .value holds it."""
    strength = 0.15 + 0.6 * min(1.0, abs(value) / vmax) if vmax else 0.35
    box = Square(side_length=size).set_stroke(color, 2)
    if opaque:
        box.set_fill(interpolate_color(BLACK, color, strength), 1)
    else:
        box.set_fill(color, strength)
    label = Text(fmt.format(value), font_size=font_size, color=INK)
    if label.width > size * 0.9:
        label.scale_to_fit_width(size * 0.9)
    label.move_to(box)
    cell = VGroup(box, label)
    cell.value = value
    return cell


def value_column(values, *, color=BLUE, size=0.9, font_size=26, fmt="{:.1f}"):
    """A vector drawn as a vertical column of value cells."""
    vmax = max((abs(v) for v in values), default=1) or 1
    return VGroup(*[value_cell(v, color=color, size=size, font_size=font_size, fmt=fmt, vmax=vmax) for v in values]).arrange(DOWN, buff=0)


def value_grid(rows, *, color=BLUE, size=0.9, font_size=26, fmt="{:.1f}"):
    """A matrix drawn as cells: a VGroup of rows, each a VGroup of cells."""
    vmax = max((abs(v) for row in rows for v in row), default=1) or 1
    grid = VGroup(*[
        VGroup(*[value_cell(v, color=color, size=size, font_size=font_size, fmt=fmt, vmax=vmax) for v in row]).arrange(RIGHT, buff=0)
        for row in rows
    ]).arrange(DOWN, buff=0)
    return grid


def matvec_sweep(scene, grid, column, *, color=YELLOW, row_time=1.3, fmt="{:.1f}", buff=0.5):
    """Matrix times vector, one row at a time: a cursor lands on the row, the
    vector's cells fly onto that row and become the products, and the
    products pour into that row's slot of the result. Returns the result
    column (placed right of `column`, aligned with the grid's rows); its
    .equals is the "=" sign drawn before it."""
    size = column[0].height
    equals = Text("=", font_size=40).next_to(column, RIGHT, buff=0.3)
    x = equals.get_right()[0] + buff * 0.6 + size / 2
    result = VGroup()
    cursor = SurroundingRectangle(grid[0], color=color, buff=0.05, stroke_width=4)
    scene.play(Create(cursor), FadeIn(equals), run_time=0.6)
    for i, row in enumerate(grid):
        if i:
            scene.play(cursor.animate.move_to(row), run_time=0.4)
        total = sum(c.value * v.value for c, v in zip(row, column))
        products = VGroup(*[value_cell(c.value * v.value, color=color, size=size * 0.92, fmt=fmt, opaque=True).move_to(c)
                            for c, v in zip(row, column)])
        flying = column.copy()
        scene.play(LaggedStart(*[ReplacementTransform(f, p, path_arc=-PI / 3) for f, p in zip(flying, products)], lag_ratio=0.12),
                   run_time=row_time)
        cell = value_cell(total, color=color, size=size, fmt=fmt, opaque=True).move_to([x, row.get_y(), 0])
        scene.play(
            LaggedStart(*[p.animate.move_to(cell).scale(0.35).set_opacity(0) for p in products], lag_ratio=0.08),
            FadeIn(cell, scale=0.6),
            run_time=row_time * 0.8,
        )
        scene.remove(products)
        result.add(cell)
    scene.play(FadeOut(cursor), run_time=0.4)
    result.equals = equals
    return result


# ---------- tokens and sequences ----------

def token_chip(text, *, color=BLUE, font_size=20, fill=0.22):
    """A rounded chip with a word in it: one token."""
    label = Text(str(text), font_size=font_size, color=INK)
    box = RoundedRectangle(corner_radius=0.08, width=label.width + 0.28, height=max(0.46, label.height + 0.2))
    box.set_fill(color, fill).set_stroke(color, 2)
    label.move_to(box)
    return VGroup(box, label)


def bars_to_tokens(scene, strip, *, y=0.0, buff=0.1, color=BLUE, lag=0.07, run_time=2.4):
    """Each bar collapses into the token for its name, landing in a row: the
    bar becomes the chip's box, the label becomes the chip's text."""
    chips = VGroup(*[token_chip(c.name, color=color) for c in strip]).arrange(RIGHT, buff=buff).move_to([0, y, 0])
    scene.play(
        LaggedStart(*[AnimationGroup(ReplacementTransform(c[0], chip[0]), ReplacementTransform(c[1], chip[1]))
                      for c, chip in zip(strip, chips)], lag_ratio=lag),
        run_time=run_time,
    )
    return chips


BASE_COLORS = {"A": GREEN, "C": BLUE, "G": YELLOW, "T": RED, "U": RED}


def sequence_chips(seq, *, size=0.45, font_size=22, colors=None):
    """A DNA/RNA/protein sequence as a row of square letter chips."""
    colors = colors or BASE_COLORS
    chips = VGroup()
    for ch in seq:
        c = colors.get(ch.upper(), GREY_C)
        box = Square(side_length=size).set_fill(c, 0.3).set_stroke(c, 2)
        letter = Text(ch, font_size=font_size, color=INK).move_to(box)
        chip = VGroup(box, letter)
        chip.letter = ch
        chips.add(chip)
    return chips.arrange(RIGHT, buff=0.04)


def slide_window(scene, chips, k, *, color=YELLOW, collect_at=None, step_time=0.45, limit=None):
    """A window k chips wide slides along the row. With collect_at (a point),
    each window's contents is copied out into a growing column there: the
    k-mers. Returns the collected k-mers (empty VGroup without collect_at)."""
    window = SurroundingRectangle(VGroup(*chips[:k]), color=color, buff=0.05, stroke_width=4)
    scene.play(Create(window), run_time=0.5)
    collected = VGroup()
    positions = range(0, len(chips) - k + 1)
    if limit:
        positions = list(positions)[:limit]
    for n, start in enumerate(positions):
        part = VGroup(*chips[start:start + k])
        if n:
            scene.play(window.animate.move_to(part), run_time=step_time)
        if collect_at is not None:
            copy = part.copy()
            target = part.copy().scale(0.8)
            target.move_to(np.array(collect_at) + DOWN * n * (target.height + 0.08))
            scene.play(Transform(copy, target, path_arc=-PI / 4), run_time=step_time)
            collected.add(copy)
    scene.play(FadeOut(window), run_time=0.3)
    return collected


def attention_web(scene, tokens, weights, *, query, color=YELLOW, run_time=1.6):
    """Arcs from one token (the query) to every other token, thick and bright
    where the weight is high. Returns the arcs so a scene can fade them."""
    q = tokens[query]
    top = max(weights) or 1
    arcs = VGroup()
    for j, (tok, w) in enumerate(zip(tokens, weights)):
        if j == query:
            continue
        start, end = q.get_top(), tok.get_top()
        bend = 0.9 + 0.25 * abs(j - query)
        arc = ArcBetweenPoints(start, end, angle=-min(bend, 2.4) if end[0] > start[0] else min(bend, 2.4))
        arc.set_stroke(color, width=1 + 9 * w / top, opacity=0.2 + 0.8 * w / top)
        arcs.add(arc)
    scene.play(Indicate(q, color=color), LaggedStart(*[Create(a) for a in arcs], lag_ratio=0.1), run_time=run_time)
    return arcs


def blend_tokens(scene, tokens, weights, text, at, *, color=YELLOW, run_time=1.8):
    """Copies of the tokens flow to one point, each as bright as its weight,
    and fuse into a new chip there: a weighted mix. Returns the new chip."""
    top = max(weights) or 1
    copies = VGroup(*[t.copy().set_opacity(0.25 + 0.75 * w / top) for t, w in zip(tokens, weights)])
    chip = token_chip(text, color=color).move_to(at)
    scene.play(
        LaggedStart(*[c.animate(path_arc=-PI / 4).move_to(at).scale(0.3).set_opacity(0) for c in copies], lag_ratio=0.06),
        FadeIn(chip, scale=0.5),
        run_time=run_time,
    )
    scene.remove(copies)
    return chip


# ---------- the model ----------

def model_block(name, *, width=3.0, height=1.9, color=INK, font_size=34, title_shift=0.0):
    """A rounded box with a name: a model, or one component of it. The box
    has no fill. title_shift moves the name up (in units) to leave room
    below it for data passing through."""
    box = RoundedRectangle(corner_radius=0.25, width=width, height=height).set_stroke(color, 3).set_fill(BLACK, 0)
    title = Text(name, font_size=font_size, color=color)
    if title.width > width * 0.88:
        title.scale_to_fit_width(width * 0.88)
    title.move_to(box).shift(UP * title_shift)
    return VGroup(box, title)


def stream_into(items, block, *, lag=0.09, run_time=3.0):
    """Animation: items fly into the block one after another, shrinking as they enter."""
    return LaggedStart(
        *[item.animate(path_arc=-PI / 3).scale(0.25).move_to(block.get_center()).set_opacity(0) for item in items],
        lag_ratio=lag, run_time=run_time,
    )


def glow(block, color=YELLOW):
    """Animation: the block's outline lights up while it works (the title is
    left alone)."""
    box = block[0]
    return Succession(
        box.animate(run_time=0.5).set_stroke(color, 7),
        box.animate(run_time=0.8).set_stroke(INK, 3),
    )


def pipeline(names, *, width=2.3, height=1.4, buff=0.8, font_size=24):
    """Blocks in a row joined by arrows, names in the upper half so data can
    pass through the lower half. .blocks and .arrows."""
    blocks = VGroup(*[model_block(n, width=width, height=height, font_size=font_size, title_shift=height * 0.2)
                      for n in names]).arrange(RIGHT, buff=buff)
    arrows = VGroup(*[Arrow(a.get_right(), b.get_left(), buff=0.08, color=DIM) for a, b in zip(blocks, blocks[1:])])
    pipe = VGroup(blocks, arrows)
    pipe.blocks, pipe.arrows = blocks, arrows
    return pipe


def fly_through(scene, packet, pipe, *, frame=None, colors=None, stage_time=1.1):
    """A packet of data travels block to block; each block glows as the
    packet passes, and the packet can change colour at each stage (colors:
    one per block). With frame (MovingCameraScene) the camera follows."""
    for n, block in enumerate(pipe.blocks):
        spot = block.get_center() + DOWN * block.height * 0.2
        move = packet.animate.move_to(spot)
        if colors:
            move = move.set_color(colors[n])
        anims = [move]
        if frame is not None:
            anims.append(frame.animate.move_to(block.get_center()))
        scene.play(*anims, run_time=stage_time)
        scene.play(glow(block), packet.animate.scale(1.15), run_time=0.6)
        scene.play(packet.animate.scale(1 / 1.15), run_time=0.2)


# ---------- points, curves, graphs ----------

def fit_points(points, *, width=6.0, height=4.0, center=ORIGIN):
    """Scale an N x 2 array of raw coordinates into a width x height box."""
    p = np.asarray(points, dtype=float)
    lo, hi = p.min(axis=0), p.max(axis=0)
    span = np.where(hi - lo == 0, 1, hi - lo)
    unit = (p - lo) / span - 0.5
    out = np.zeros((len(p), 3))
    out[:, 0] = unit[:, 0] * width
    out[:, 1] = unit[:, 1] * height
    return out + np.array(center)


def dot_cloud(points, *, colors=BLUE, radius=0.07):
    """One dot per point (N x 3 scene coordinates, see fit_points); colors is
    one colour or one per point."""
    colors = colors if isinstance(colors, (list, tuple)) else [colors] * len(points)
    return VGroup(*[Dot(p, radius=radius, color=c) for p, c in zip(points, colors)])


def move_cloud(scene, cloud, new_points, *, colors=None, run_time=2.2, lag=0.01):
    """Every dot glides to its new position (and colour): an embedding
    changing, clusters forming, a projection."""
    anims = []
    for n, (dot, p) in enumerate(zip(cloud, new_points)):
        a = dot.animate.move_to(p)
        if colors:
            a = a.set_color(colors[n])
        anims.append(a)
    scene.play(LaggedStart(*anims, lag_ratio=lag), run_time=run_time)


def curve(fn, *, x_range=(-3, 3), width=6.0, height=2.5, origin=ORIGIN, color=BLUE, samples=120):
    """A curve y = fn(x) with no axes and no LaTeX: x_range is stretched over
    `width`, fn's value is multiplied by `height`, `origin` is where x's
    midpoint meets y = 0. Remembers its settings for morph_curve."""
    x0, x1 = x_range
    xs = np.linspace(x0, x1, samples)
    pts = [np.array(origin) + np.array([(x - x0) / (x1 - x0) * width - width / 2, fn(x) * height, 0]) for x in xs]
    mob = VMobject().set_points_smoothly(pts).set_stroke(color, 4)
    mob.spec = dict(x_range=x_range, width=width, height=height, origin=origin, color=color, samples=samples)
    return mob


def morph_curve(scene, mob, fn, *, color=None, run_time=2.0):
    """The curve bends smoothly into the shape of a new function."""
    spec = dict(mob.spec)
    if color is not None:
        spec["color"] = color
    target = curve(fn, **spec)
    scene.play(Transform(mob, target), run_time=run_time)
    mob.spec = spec


def node_graph(positions, edges, *, color=BLUE, radius=0.3, font_size=20):
    """Nodes (name -> (x, y)) joined by edges [(a, b), ...]. .nodes and .edges
    are dicts; edges are keyed by (a, b)."""
    nodes = {}
    for name, (x, y) in positions.items():
        circle = Circle(radius=radius).set_fill(color, 0.25).set_stroke(color, 3).move_to([x, y, 0])
        label = Text(str(name), font_size=font_size, color=INK).move_to(circle).set_z_index(1)
        if label.width > radius * 1.7:
            label.scale_to_fit_width(radius * 1.7)
        nodes[name] = VGroup(circle, label)
    lines = {}
    for a, b in edges:
        lines[(a, b)] = Line(nodes[a].get_center(), nodes[b].get_center(), buff=radius, color=DIM, stroke_width=3)
    graph = VGroup(*lines.values(), *nodes.values())
    graph.nodes, graph.edges = nodes, lines
    return graph


def pass_messages(scene, graph, edges=None, *, color=YELLOW, run_time=1.4):
    """A dot travels along each edge (a to b) at once; each receiving node
    then lights up: one round of message passing."""
    edges = edges or list(graph.edges.keys())
    dots, moves = [], []
    for a, b in edges:
        start, end = graph.nodes[a].get_center(), graph.nodes[b].get_center()
        dot = Dot(start, radius=0.09, color=color)
        dots.append(dot)
        moves.append(dot.animate.move_to(end))
    scene.add(*dots)
    scene.play(*moves, run_time=run_time, rate_func=smooth)
    receivers = sorted({b for _, b in edges}, key=str)
    scene.play(*[FadeOut(d, scale=2) for d in dots],
               *[graph.nodes[r][0].animate.set_fill(color, 0.55) for r in receivers], run_time=0.6)


# ---------- camera, captions and live values ----------

def focus(frame, mobject, *, margin=1.5):
    """Animation (MovingCameraScene): the camera moves to and zooms on a mobject."""
    width = max(mobject.width * margin, mobject.height * margin * 16 / 9, 2.0)
    return frame.animate.move_to(mobject.get_center()).set(width=width)


def live_text(fn, *, font_size=26, color=INK, place=lambda m: m):
    """A line of text recomputed every frame from fn(): numbers that tick."""
    return always_redraw(lambda: place(Text(fn(), font_size=font_size, color=color)))


def ticker(template, tracker, *, font_size=26, color=INK, place=lambda m: m):
    """live_text for one ValueTracker: ticker("loss {:.2f}", t)."""
    return live_text(lambda: template.format(tracker.get_value()), font_size=font_size, color=color, place=place)


def pinned(mobject, frame, corner=UL, buff=0.35):
    """Keep a caption fixed to the camera frame while the camera moves or
    zooms: it keeps its place and its size on screen. In a plain Scene,
    pass frame=None and it stays put at that corner."""
    if frame is None:
        return mobject.to_corner(corner, buff=buff) if not np.allclose(corner, UP) else mobject.to_edge(UP, buff=buff)
    ratio = mobject.width / frame.width
    def follow(m):
        scale = frame.width / config.frame_width
        m.set(width=ratio * frame.width)
        m.move_to(frame.get_corner(corner) - buff * scale * corner, aligned_edge=corner)
    mobject.add_updater(follow)
    follow(mobject)
    return mobject


def say(scene, old, text, frame=None, *, font_size=28, extra=()):
    """Swap the caption: the old line lifts away as the new one rises in.
    old may be None for the first caption. Returns the new caption."""
    new = pinned(Text(text, font_size=font_size), frame, UP)
    anims = [FadeIn(new, shift=0.25 * UP), *extra]
    if old is not None:
        old.clear_updaters()
        anims.insert(0, FadeOut(old, shift=0.25 * UP))
    scene.play(*anims, run_time=0.7)
    return new
