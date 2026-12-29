"""The letters' outlines -> outlines.json (shipped with the fonts): V650 for the
Pen look, V700 for the looks with light inside the letters (Satin, Lamp, Aurora,
Titanium, Sunrise) and V800 for Dunes (in these two a hole runs the other way round than its letter). Pen draws a hairline round each letter before it fills; the product has
no fontTools, and a letter is often several overlapping parts, so the outlines
are joined and flattened here once.

{family: {"em": units per em, "g": {code point: [[x, y, x, y, ...], ...]}}}
(y down, the baseline is 0, each outline starts at its left edge and closes)

Developer tool only (needs fontTools and shapely):  python tools/fonts/make_outlines.py
"""
import json
import os

from fontTools.pens.basePen import decomposeQuadraticSegment
from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.ttLib import TTFont
from shapely.geometry import Polygon
from shapely.geometry.polygon import orient
from shapely.ops import unary_union

HERE = os.path.dirname(os.path.abspath(__file__))
FACES = {"Noto Sans Ethiopic V650": "NotoSansEthiopic-V650.ttf", "Noto Sans Ethiopic V700": "NotoSansEthiopic-V700.ttf", "Noto Sans Ethiopic V800": "NotoSansEthiopic-V800.ttf"}
CODES = list(range(0x21, 0x7F)) + list(range(0x1200, 0x13A0)) + [0xAB, 0xBB, 0x2013, 0x2014, 0x2018, 0x2019, 0x201C, 0x201D, 0x2026]
FINE = 0.0012                            # how far a flattened curve may leave the true one (of the em; V800 twice that: Dunes writes it out for every hill)


def area(c):
    return sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(c, c[1:] + c[:1]))


def contours(gs, name):
    pen = DecomposingRecordingPen(gs)
    gs[name].draw(pen)
    out, cur = [], []
    for op, a in pen.value:
        if op == "moveTo":
            cur = [a[0]]
        elif op == "lineTo":
            cur.append(a[0])
        elif op == "qCurveTo":
            if a[-1] is None:            # a closed curve with no point on it
                mid = ((a[-2][0] + a[0][0]) / 2.0, (a[-2][1] + a[0][1]) / 2.0)
                cur, a = [mid], a[:-1] + (mid,)
            for c, e in decomposeQuadraticSegment(a):
                s = cur[-1]
                cur += [tuple((1 - q) ** 2 * s[i] + 2 * q * (1 - q) * c[i] + q * q * e[i] for i in (0, 1)) for q in [k / 10.0 for k in range(1, 11)]]
        elif op in ("closePath", "endPath"):
            if len(cur) > 2:
                out.append(cur)
    return out


def main():
    res = {}
    for fam, f in FACES.items():
        t = TTFont(os.path.join(HERE, f))
        gs, cmap, upm = t.getGlyphSet(), t.getBestCmap(), t["head"].unitsPerEm
        g = {}
        for code in CODES:
            cs = contours(gs, cmap[code]) if code in cmap else []
            if not cs:
                continue
            solid = area(max(cs, key=lambda c: abs(area(c)))) > 0
            shape = unary_union([Polygon(c).buffer(0) for c in cs if (area(c) > 0) == solid])
            holes = [Polygon(c).buffer(0) for c in cs if (area(c) > 0) != solid]
            if holes:
                shape = shape.difference(unary_union(holes))
            rings = []
            for part in getattr(shape, "geoms", [shape]):
                if "V650" not in fam:
                    part = orient(part)
                for ring in [part.exterior] + list(part.interiors):
                    c = [(int(round(x)), int(round(-y))) for x, y in ring.simplify(FINE * upm * (2 if "V800" in fam else 1)).coords][:-1]
                    if len(c) < 3:
                        continue
                    k = min(range(len(c)), key=lambda q: (round(c[q][0] / (0.125 * upm)), -c[q][1]))
                    c = c[k:] + c[:k + 1]
                    rings.append([v for p in c for v in p])
            g[str(code)] = rings
        res[fam] = {"em": upm, "g": g}
        print(fam, len(g), "letters")
    with open(os.path.join(HERE, "outlines.json"), "w", encoding="utf-8") as fh:
        json.dump(res, fh, separators=(",", ":"))
    print("outlines.json", os.path.getsize(os.path.join(HERE, "outlines.json")) // 1024, "KB")


if __name__ == "__main__":
    main()
