# papersplainer: the worked example shown to the manim maker. It is rendered
# by the real-Manim tests, so it must keep working with explainer_kit.py.
# The data is illustrative, not from the paper.
from manim import *
from explainer_kit import *

GENES  = ["TP53", "FOS", "ACTB", "MYC", "MDM2", "EGFR", "BRAF", "GAPDH", "JUN", "STAT3", "KRAS", "CDKN1A"]
LEVELS = [1.1,    0.0,   3.0,    0.7,   0.3,    1.6,    0.0,    2.6,     0.5,   0.9,     1.3,    0.6]
# Response to a TP53 knockdown, illustrative: the average shift every cell shows,
# and how THIS cell differs from it (what the model predicts).
OUT    = ["TP53", "CDKN1A", "MDM2", "MYC", "JUN", "ACTB"]
MEAN   = [-1.4,   -0.6,     -0.5,   0.4,   0.3,   0.05]
RESID  = [-0.2,   -0.6,      0.3,   0.5,  -0.4,   0.0]


class Explainer(MovingCameraScene):
    def construct(self):
        frame = self.camera.frame
        caption = say(self, None, "one cell: how much of each gene it expresses", frame)

        # 1. a cell's expression, as bars
        base = Line(LEFT * 6.4, RIGHT * 6.4, color=DIM).shift(DOWN * 1.4)
        strip = bar_strip(LEVELS, GENES, base=-1.4, spacing=1.05)
        self.play(Create(base), grow_strip(strip), run_time=2.2)
        self.wait(0.5)

        # 2. rank them: the bars physically sort themselves
        caption = say(self, caption, "ranked: most expressed first", frame)
        sort_strip(self, strip)

        # 3. unexpressed genes drop out
        silent = VGroup(*[c for c in strip if c.value == 0])
        self.play(silent.animate.shift(DOWN * 0.8).set_opacity(0), run_time=1.0)
        strip.remove(*silent)

        # 4. each bar becomes one token: a cell sentence
        caption = say(self, caption, "each gene is one token: a cell sentence", frame, extra=[FadeOut(base)])
        sentence = bars_to_tokens(self, strip, y=0.0)
        self.wait(0.6)

        # 5. the sentence and the perturbation stream into the model
        block = model_block("CellGemma").move_to(RIGHT * 3.6)
        perturb = token_chip("TP53 knockdown", color=ORANGE)
        self.play(sentence.animate.scale(0.62).to_edge(LEFT, buff=0.4).shift(UP * 0.5))
        self.play(FadeIn(block, scale=0.9))
        perturb.next_to(sentence, DOWN, buff=0.45).align_to(sentence, LEFT)
        caption = say(self, caption, "with what was done to the cell", frame, extra=[FadeIn(perturb, shift=UP * 0.3)])
        self.play(stream_into([*sentence, perturb], block), glow(block))

        # 6. pan to the output: the model predicts only the deviation
        out_base = -0.4
        arrow = Arrow(block.get_right(), RIGHT * 7.4, buff=0.15, color=DIM)
        self.play(GrowArrow(arrow), frame.animate.move_to(RIGHT * 8.7), run_time=1.6)
        caption = say(self, caption, "the average response, shared by every cell", frame)
        xs = [8.2 + 1.25 * i for i in range(len(OUT))]
        axis = Line([7.6, out_base, 0], [15.0, out_base, 0], color=DIM)
        names = VGroup(*[Text(g, font_size=18, color=DIM).move_to([x, -2.9, 0]) for g, x in zip(OUT, xs)])
        def seg(x, y0, y1, color):
            lo, hi = sorted((y0, y1))
            return Rectangle(width=0.5, height=max(hi - lo, 0.02)).set_fill(color, 1).set_stroke(width=0).move_to([x, (lo + hi) / 2, 0])
        means = VGroup(*[seg(x, out_base, out_base + m, GREY_C) for x, m in zip(xs, MEAN)])
        self.play(Create(axis), FadeIn(names), LaggedStart(*[GrowFromEdge(b, UP if m < 0 else DOWN) for b, m in zip(means, MEAN)], lag_ratio=0.1), run_time=1.8)

        # 7. this cell's deviation grows out of each average bar, numbers ticking
        caption = say(self, caption, "CellGemma predicts only how THIS cell differs", frame)
        t = ValueTracker(0.0)
        resid = always_redraw(lambda: VGroup(*[seg(x, out_base + m, out_base + m + r * t.get_value(), YELLOW) for x, m, r in zip(xs, MEAN, RESID)]))
        k = OUT.index("CDKN1A")
        readout = live_text(lambda: f"CDKN1A   average {MEAN[k]:+.2f}   this cell {RESID[k] * t.get_value():+.2f}",
                            font_size=24, place=lambda m: m.move_to([(xs[0] + xs[-1]) / 2, 1.7, 0]))
        self.add(resid, readout)
        self.play(t.animate.set_value(1.0), run_time=2.6, rate_func=smooth)
        self.wait(0.4)

        # 8. average + deviation fuse into the prediction for this cell
        frozen = resid.copy().clear_updaters()
        self.remove(resid); self.add(frozen)
        preds = VGroup(*[seg(x, out_base, out_base + m + r, GREEN) for x, m, r in zip(xs, MEAN, RESID)])
        self.play(*[ReplacementTransform(VGroup(mb, rb), pb) for mb, rb, pb in zip(means, frozen, preds)], FadeOut(readout), run_time=1.6)
        caption = say(self, caption, "average + this cell's difference = its predicted response", frame)
        self.play(Indicate(preds[k], color=GREEN_A, scale_factor=1.15))
        self.wait(2.0)
