"""The letters as fields of dots, for the Dots look -> dots.json (shipped with
the fonts): the points of a honeycomb that lie in each letter of Noto Sans
Ethiopic V800. A dot at the letter's edge is smaller, so the edge stays smooth.

{"font": family, "step": distance of two dots, "g": {code point: [x, y, size, ...]}}
(x, y in 1/1000 em, y down, the baseline is 0; size in 1/100 of a full dot)

Developer tool only (needs fontTools and shapely):  python tools/fonts/make_dots.py
"""
import json
import math
import os

from fontTools.ttLib import TTFont
from shapely.geometry import Point, Polygon
from shapely.ops import unary_union

from make_outlines import CODES, contours

HERE = os.path.dirname(os.path.abspath(__file__))
FAMILY, FILE = "Noto Sans Ethiopic V800", "NotoSansEthiopic-V800.ttf"      # (not Black: its numbers and English come from another font)
STEP = 60


def main():
    t = TTFont(os.path.join(HERE, FILE))
    gs, cmap, upm = t.getGlyphSet(), t.getBestCmap(), t["head"].unitsPerEm
    g = {}
    for code in CODES:
        if code not in cmap:
            continue
        # a part that runs the other way round is a hole
        area = lambda c: sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(c, c[1:] + c[:1]))
        parts = [[(x * 1000.0 / upm, -y * 1000.0 / upm) for x, y in c] for c in contours(gs, cmap[code])]
        if not parts:
            continue
        way = area(max(parts, key=lambda c: abs(area(c)))) > 0
        body = unary_union([Polygon(c).buffer(0) for c in parts if (area(c) > 0) == way])
        for c in parts:
            if (area(c) > 0) != way:
                body = body.difference(Polygon(c).buffer(0))
        x0, y0, x1, y1 = body.bounds
        out, row, y = [], 0, math.floor(y0 / STEP) * STEP
        while y < y1 + STEP:
            x = x0 - STEP + (STEP / 2.0 if row % 2 else 0)
            while x < x1 + STEP:
                dot = Point(x, y).buffer(STEP * 0.56)
                part = body.intersection(dot).area / dot.area
                if part > 0.30:
                    out += [int(round(x)), int(round(y)), int(round(100 * math.sqrt(part)))]
                x += STEP
            y += STEP * 0.866
            row += 1
        g[str(code)] = out
    with open(os.path.join(HERE, "dots.json"), "w", encoding="utf-8") as fh:
        json.dump({"font": FAMILY, "step": STEP, "g": g}, fh, separators=(",", ":"))
    print("dots.json", len(g), "letters", os.path.getsize(os.path.join(HERE, "dots.json")) // 1024, "KB")


if __name__ == "__main__":
    main()
