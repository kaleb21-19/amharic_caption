"""The letters' pieces for the Crystal, Rose gold and Mended looks -> gems.json
(shipped with the fonts; the product has no geometry library).

{"font", "em", "deep", "wide", "g": {code point: [cut, inner, broken]}}, rings as
[x, y, x, y, ...] (y down, the baseline is 0):
  cut     the small faces of a crystal in GROUPS groups, [[ring, ...], ...]; a
          group catches the light at one moment
  inner   the letter made thinner by each of "deep" (from the edge inwards)
  broken  two ways to break the letter: [pieces, seams]; pieces = [[vx, vy, ring,
          ...], ...] (the way a piece flies, 1/100), seams = the cracks, once for
          each width in "wide"

Developer tool only (needs fontTools and shapely):  python tools/fonts/make_gems.py
"""
import json
import math
import os
import random
from concurrent.futures import ProcessPoolExecutor

from fontTools.ttLib import TTFont
from shapely.geometry import LineString, MultiPoint, Point, box
from shapely.geometry.polygon import orient
from shapely.ops import triangulate, unary_union, voronoi_diagram

from make_facets import FAMILY, FILE, solid
from make_outlines import CODES, HERE, contours

GROUPS = 12
DEEP = (6, 13, 21, 30, 39, 48, 57, 66)   # 1/1000 em
WIDE = (4, 10, 17)                       # half the width of a crack, 1/1000 em


def rings(shape, upm, least=2e-5):
    out = []
    for q in getattr(shape, "geoms", [shape]):
        if q.geom_type != "Polygon" or q.area < least:
            continue
        q = orient(q)
        for r in [q.exterior] + list(q.interiors):
            c = [(int(round(x * upm)), int(round(y * upm))) for x, y in r.coords[:-1]]
            c = [p for p, o in zip(c, c[-1:] + c[:-1]) if p != o]
            if len(c) > 2:
                out.append([v for p in c for v in p])
    return out


def crystal(s, upm, rnd):
    pts = []
    for g in getattr(s, "geoms", [s]):
        for r in [g.exterior] + list(g.interiors):
            k = max(3, int(r.length / 0.15))
            pts += [r.interpolate((z + rnd.uniform(-0.25, 0.25)) / k, normalized=True) for z in range(k)]
            c = list(r.coords)
            pts += [Point(b) for a, b, d in zip(c, c[1:], c[2:] + c[1:2]) if abs((b[0] - a[0]) * (d[1] - b[1]) - (b[1] - a[1]) * (d[0] - b[0])) > 0.004]
    x0, y0, x1, y1 = s.bounds
    for _ in range(400):
        q = Point(rnd.uniform(x0, x1), rnd.uniform(y0, y1))
        if s.contains(q) and all(q.distance(o) > 0.085 for o in pts):
            pts.append(q)
    side, last = [[] for _ in range(GROUPS)], None
    for t in triangulate(MultiPoint(pts)):
        i = t.intersection(s)
        if i.is_empty or i.area < 2e-5:
            continue
        k = rnd.choice([z for z in range(GROUPS) if z != last])
        last = k
        side[k] += rings(i.buffer(0.0012, join_style=2).intersection(s), upm)
    return side


def broken(s, upm, rnd):
    x0, y0, x1, y1 = s.bounds
    pts = []
    for _ in range(300):
        q = (rnd.uniform(x0, x1), rnd.uniform(y0, y1))
        if len(pts) < 4 and all(math.dist(q, o) > 0.26 for o in pts):
            pts.append(q)
    if len(pts) < 2:                     # a small mark stays whole
        return [[[0, 0] + rings(s, upm)], [[] for _w in WIDE]]
    cells = list(voronoi_diagram(MultiPoint(pts), envelope=box(-1, -2, 3, 1)).geoms)
    mx, my, parts, seams = (x0 + x1) / 2, (y0 + y1) / 2, [], []
    for g in cells:
        i = g.intersection(s)
        r = rings(i, upm)
        if r:
            a = math.atan2(i.centroid.y - my, i.centroid.x - mx) + rnd.uniform(-0.5, 0.5)
            parts.append([int(round(math.cos(a) * 100)), int(round(math.sin(a) * 100))] + r)
    for a in range(len(cells)):
        for b in range(a + 1, len(cells)):
            e = cells[a].intersection(cells[b])
            if e.geom_type != "LineString" or e.length < 0.01:
                continue
            (ax, ay), (bx, by) = e.coords[0], e.coords[-1]
            d, line = math.hypot(bx - ax, by - ay), []
            for z in range(8):           # a crack is never straight
                f, o = z / 7.0, 0 if z in (0, 7) else rnd.uniform(-0.014, 0.014)
                line.append((ax + (bx - ax) * f - (by - ay) / d * o, ay + (by - ay) * f + (bx - ax) / d * o))
            seams.append(LineString(line))
    return [parts, [rings(unary_union([q.buffer(w / 1000.0, cap_style=2, join_style=1) for q in seams]).simplify(0.0006).intersection(s), upm) if seams else [] for w in WIDE]]


def one(code):
    t = TTFont(os.path.join(HERE, FILE))
    cmap, upm = t.getBestCmap(), t["head"].unitsPerEm
    cs = contours(t.getGlyphSet(), cmap[code]) if code in cmap else []
    if not cs:
        return code, None
    s = solid(cs, float(upm))
    inner = [rings(s.buffer(-d / 1000.0, join_style=1).simplify(0.0008), upm) for d in DEEP]
    return code, [crystal(s, upm, random.Random(code * 7919)), inner, [broken(s, upm, random.Random(code * 104729 + k)) for k in (0, 1)]]


def main():
    with ProcessPoolExecutor(6) as pool:
        g = {str(c): v for c, v in pool.map(one, CODES, chunksize=8) if v}
    upm = TTFont(os.path.join(HERE, FILE))["head"].unitsPerEm
    out = os.path.join(HERE, "gems.json")
    with open(out, "w", encoding="utf-8") as fh:
        json.dump({"font": FAMILY, "em": upm, "deep": DEEP, "wide": WIDE, "g": g}, fh, separators=(",", ":"))
    print("gems.json", len(g), "letters", os.path.getsize(out) // 1024, "KB")


if __name__ == "__main__":
    main()
