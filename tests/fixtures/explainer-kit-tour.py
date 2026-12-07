# papersplainer: every piece of explainer_kit.py in one scene, rendered by the
# real-Manim tests (LH_MANIM_PYTHON) so a change to the kit cannot break it unseen.
from manim import *
from explainer_kit import *


class Explainer(MovingCameraScene):
    def construct(self):
        frame = self.camera.frame
        cap = say(self, None, "matrix times vector, one row at a time", frame)
        W = [[1.0, 0.5, -1.0], [0.0, 2.0, 1.0]]
        v = [2.0, 1.0, 0.5]
        grid = value_grid(W).move_to(LEFT * 3)
        col = value_column(v, color=GREEN).next_to(grid, RIGHT, buff=0.6)
        self.play(FadeIn(grid, shift=RIGHT * 0.3), FadeIn(col, shift=LEFT * 0.3))
        result = matvec_sweep(self, grid, col)
        self.play(FadeOut(VGroup(grid, col, result, result.equals)))

        cap = say(self, cap, "attention: one token looks at the others", frame)
        toks = VGroup(*[token_chip(t) for t in ["the", "gene", "is", "silenced", "here"]]).arrange(RIGHT, buff=0.35).shift(DOWN * 0.5)
        self.play(LaggedStart(*[FadeIn(t, shift=UP * 0.2) for t in toks], lag_ratio=0.1))
        w = [0.05, 0.6, 0.05, 0.9, 0.1]
        arcs = attention_web(self, toks, w, query=1)
        mix = blend_tokens(self, toks, w, "gene'", toks[1].get_center() + DOWN * 1.4)
        self.play(FadeOut(VGroup(toks, arcs, mix)))

        cap = say(self, cap, "k-mers: a window slides along the sequence", frame)
        seq = sequence_chips("ACGTTGCA").shift(LEFT * 2 + UP * 0.5)
        self.play(FadeIn(seq, lag_ratio=0.1))
        kmers = slide_window(self, seq, 3, collect_at=RIGHT * 3 + UP * 1.5, limit=4)
        self.play(FadeOut(VGroup(seq, kmers)))

        cap = say(self, cap, "an embedding: cells move into clusters", frame)
        rng = np.random.default_rng(1)
        raw = rng.normal(size=(30, 2))
        cloud = dot_cloud(fit_points(raw, width=6, height=3.5), colors=GREY_B)
        self.play(FadeIn(cloud, lag_ratio=0.02))
        centers = np.array([[-2, 1, 0], [2, 1, 0], [0, -1.5, 0]])
        labels = [i % 3 for i in range(30)]
        target = np.array([centers[l] + 0.4 * np.append(rng.normal(size=2), 0) for l in labels])
        move_cloud(self, cloud, target, colors=[[BLUE, YELLOW, GREEN][l] for l in labels])
        self.play(FadeOut(cloud))

        cap = say(self, cap, "a distribution shifts", frame)
        base = Line(LEFT * 3.5, RIGHT * 3.5, color=DIM).shift(DOWN * 1.5)
        c = curve(lambda x: np.exp(-x * x), origin=DOWN * 1.5, height=2.5)
        self.play(Create(base), Create(c))
        morph_curve(self, c, lambda x: 0.7 * np.exp(-(x - 1.2) ** 2 / 0.5) + 0.4 * np.exp(-(x + 1.5) ** 2), color=YELLOW)
        self.play(FadeOut(VGroup(base, c)))

        cap = say(self, cap, "message passing on a graph", frame)
        g = node_graph({"A": (-2, 0), "B": (0, 1.2), "C": (0, -1.2), "D": (2, 0)}, [("A", "B"), ("A", "C"), ("B", "D"), ("C", "D")])
        self.play(FadeIn(g))
        pass_messages(self, g)
        t = ValueTracker(0)
        tick = ticker("rounds {:.0f}", t, place=lambda m: m.next_to(g, DOWN))
        self.add(tick)
        self.play(t.animate.set_value(3), run_time=1)
        self.play(FadeOut(VGroup(g, tick)))

        cap = say(self, cap, "the pipeline: the camera follows the data", frame)
        pipe = pipeline(["Tokenize", "Encode", "Attend", "Predict"]).shift(RIGHT * 4)
        self.play(FadeIn(pipe, lag_ratio=0.1), focus(frame, pipe.blocks[0], margin=3))
        packet = Dot(color=BLUE, radius=0.15).move_to(pipe.blocks[0].get_left() + LEFT)
        self.add(packet)
        fly_through(self, packet, pipe, frame=frame, colors=[BLUE, TEAL, YELLOW, GREEN])
        self.play(focus(frame, pipe, margin=1.1))
        self.wait(1.5)
