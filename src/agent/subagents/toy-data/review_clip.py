"""papersplainer: what the manim maker looks at after each preview render.

Usage: python review_clip.py <clip.mp4> <out_dir>
Prints one JSON line:
  PAPERSPLAINER_REVIEW {"duration": s, "interval": s,
                        "sheets": [{"file", "from", "to"}], "last": file,
                        "motion": {"moving", "longest_still", "stills": [[from, to], ...]}}

Two things a handful of scattered still frames cannot show:

- SHEETS: frames taken every half second (wider apart for long clips),
  laid out 4 across, 12 to a sheet, each stamped with its time. Things are
  caught mid-move, so a title vanishing or captions scrambling shows up.
- MOTION: each frame is compared with the one before at a quarter of its
  resolution.
  `moving` is the share of the clip in which something on screen changes;
  `stills` are stretches of 2.5 s or more in which nothing does. The final
  hold on the answer is not counted. A slideshow scores low on `moving` and
  has stills; a 3Blue1Brown-style clip moves most of the time.

Reads the video with PyAV and draws with Pillow, both already installed
with Manim, so nothing new is needed.
"""
import json
import sys

import av
import numpy as np
from PIL import Image, ImageDraw, ImageFont

STILL_SECONDS = 2.5
PIXEL_DELTA = 10
MIN_CHANGED_PIXELS = 4
TILE_W, TILE_H = 480, 270
COLUMNS, ROWS = 4, 3
MAX_TILES = 72


def font(size):
    try:
        return ImageFont.load_default(size=size)
    except Exception:
        return ImageFont.load_default()


def main(video, out_dir):
    container = av.open(video)
    stream = container.streams.video[0]
    rate = float(stream.average_rate or 15)
    tiles, flags, prev, last, count, next_at = [], [], None, None, 0, 0.0
    for frame in container.decode(stream):
        t = count / rate
        img = frame.to_image()
        # Averaged (not sampled) down to a quarter, so a thin line being
        # drawn still registers. Renders are exact: a still frame changes
        # no pixel at all, so a handful changing means something moved.
        gray = np.asarray(img.convert("L").reduce(4)).astype(np.int16)
        if prev is not None:
            flags.append(int((np.abs(gray - prev) > PIXEL_DELTA).sum()) >= MIN_CHANGED_PIXELS)
        prev = gray
        if t + 1e-6 >= next_at:
            tiles.append((t, img.resize((TILE_W, TILE_H))))
            next_at += 0.5
        last = img
        count += 1
    container.close()
    if count == 0:
        raise SystemExit("the render produced no frames")
    duration = count / rate

    interval = 0.5
    if len(tiles) > MAX_TILES:
        step = -(-len(tiles) // MAX_TILES)
        tiles = tiles[::step]
        interval = 0.5 * step

    sheets = []
    per = COLUMNS * ROWS
    label_font = font(22)
    for s in range(0, len(tiles), per):
        group = tiles[s:s + per]
        rows = -(-len(group) // COLUMNS)
        sheet = Image.new("RGB", (COLUMNS * TILE_W + (COLUMNS - 1) * 6, rows * TILE_H + (rows - 1) * 6), (90, 90, 90))
        draw = ImageDraw.Draw(sheet)
        for n, (t, tile) in enumerate(group):
            x, y = (n % COLUMNS) * (TILE_W + 6), (n // COLUMNS) * (TILE_H + 6)
            sheet.paste(tile, (x, y))
            text = "%.1f s" % t
            draw.rectangle([x, y, x + 70, y + 28], fill=(0, 0, 0))
            draw.text((x + 6, y + 3), text, fill=(255, 220, 0), font=label_font)
        name = "%s/sheet%d.png" % (out_dir, len(sheets))
        sheet.save(name)
        sheets.append({"file": name, "from": round(group[0][0], 1), "to": round(group[-1][0], 1)})
    last_name = "%s/last.png" % out_dir
    last.save(last_name)

    # Motion, with the final hold on the answer left out.
    end = len(flags)
    while end > 0 and not flags[end - 1]:
        end -= 1
    body = flags[:end] if end > 0 else flags
    stills, start = [], None
    for i, moving in enumerate(body + [True]):
        if not moving and start is None:
            start = i
        elif moving and start is not None:
            if (i - start) / rate >= STILL_SECONDS:
                stills.append([round((start + 1) / rate, 1), round((i + 1) / rate, 1)])
            start = None
    runs, run = [], 0
    for moving in body:
        if moving:
            if run:
                runs.append(run)
            run = 0
        else:
            run += 1
    if run:
        runs.append(run)
    motion = {
        "moving": round(sum(body) / len(body), 2) if body else 0.0,
        "longest_still": round(max(runs, default=0) / rate, 1),
        "stills": stills,
    }
    print("PAPERSPLAINER_REVIEW " + json.dumps({
        "duration": round(duration, 2), "interval": interval, "sheets": sheets, "last": last_name, "motion": motion,
    }))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
