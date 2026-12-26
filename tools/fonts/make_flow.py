"""The letters' pieces for the looks that form in front of the viewer (Gold
dust, Mercury, Mirror, Frost, Smoke) -> flow.json (shipped with the fonts; the
product has no geometry library).

{"font", "em", "g": {code point: [dust, drops, shards, ferns]}}
  dust    COLS x 3 groups of grains, left to right: "xyr..." (a grain is a tiny
          triangle, r = half its size); Smoke gathers round the same places
  drops   STEPS moments of the metal running together, each [ring, ...] once for
          every depth in RIM (from the edge inwards)
  shards  [[ring, ...], [ring of the lit edge, ...]] for every piece of the mirror
  ferns   ice crystals in BINS groups, in the order they grow: "xyxyw..." (needles
          from a point to a point, w = half their width in 1/10000 em)
A ring is "xyxy...", a number is two characters (see num; 1/1000 em, y down,
the baseline is 0).

Developer tool only (needs fontTools and shapely):  python tools/fonts/make_flow.py
"""
import json
import math
import os
import random
from concurrent.futures import ProcessPoolExecutor

from fontTools.ttLib import TTFont
from shapely.affinity import translate
from shapely.geometry import LineString, Point, Polygon
from shapely.geometry.polygon import orient
from shapely.ops import split, unary_union

from make_facets import FAMILY, FILE, solid
from make_outlines import CODES, HERE, contours

COLS, STEPS, BINS = 5, 11, 10
RIM = (0, 12, 34)
SIGNS = "".join(chr(c) for c in range(35, 127) if chr(c) != "\\")      # 91 plain characters


def num(v):
    v = max(0, min(91 * 91 - 1, int(round(v)) + 3000))
    return SIGNS[v // 91] + SIGNS[v % 91]


def polys(s):
    return [q for q in getattr(s, "geoms", [s]) if q.geom_type == "Polygon" and q.area > 2e-5]


def rings(s):
    out = []
    for q in polys(s):
        q = orient(q)
        for r in [q.exterior] + list(q.interiors):
            c = [(int(round(x * 1000)), int(round(y * 1000))) for x, y in r.coords[:-1]]
            c = [p for p, o in zip(c, c[-1:] + c[:-1]) if p != o]
            if len(c) > 2:
                out.append("".join(num(v) for p in c for v in p))
    return out


def dust(s, rnd):
    x0, y0, x1, y1 = s.bounds
    out, n, tries = [[] for _ in range(COLS * 3)], max(12, int(s.area * 2000)), 0
    while n and tries < 60000:
        tries += 1
        q = Point(rnd.uniform(x0, x1), rnd.uniform(y0, y1))
        if s.contains(q):
            k = min(COLS - 1, int((q.x - x0) / (x1 - x0 + 1e-6) * COLS)) * 3 + rnd.randrange(3)
            out[k].append(num(q.x * 1000) + num(q.y * 1000) + num(rnd.uniform(9, 16)))
            n -= 1
    return ["".join(g) for g in out]


def drops(s, rnd):
    x0, y0, x1, y1 = s.bounds
    some = []
    for _ in range(1500):
        q = Point(rnd.uniform(x0, x1), rnd.uniform(y0, y1))
        if s.contains(q):
            some.append((s.boundary.distance(q), q))
    some.sort(key=lambda a: -a[0])
    seeds = []
    for h, q in some:
        if h > 0.02 and all(q.distance(o[1]) > 0.085 for o in seeds):
            seeds.append((h, q, rnd.uniform(-1, 1), rnd.uniform(-1, 0.3), rnd.uniform(0, 0.22)))
    out = []
    for z in range(1, STEPS + 1):
        g, m = z / (STEPS + 1.0), []
        for h, q, a, b, w in seeds:
            u = max(0.0, min(1.0, (g - w) / (1 - w)))
            if u > 0:
                m.append(Point(q.x + a * 0.10 * (1 - u) ** 2, q.y + b * 0.16 * (1 - u) ** 2).buffer(h * (0.35 + 0.75 * u + 1.6 * max(0.0, u - 0.55)), 6))
        b = unary_union(m).buffer(0.022).buffer(-0.022) if m else Point(0, 0)
        if g > 0.4:
            b = b.intersection(s.buffer(0.03 * (1 - g)))
        if g > 0.6:                      # the letter's own body rises inside the drops: no lumps at the end
            b = b.union(s.buffer(-0.075 * (1 - (g - 0.6) / 0.4) ** 1.3, join_style=1)).buffer(0.012).buffer(-0.012).intersection(s.buffer(0.03 * (1 - g)))
        out.append([rings(b.buffer(-d / 1000.0, join_style=1).simplify(0.0045)) for d in RIM])
    return out


def shards(s, rnd):
    parts = polys(s)
    x0, y0, x1, y1 = s.bounds
    for _ in range(9):
        a, cx, cy = rnd.uniform(0, 3.14), rnd.uniform(x0, x1), rnd.uniform(y0, y1)
        cut, new = LineString([(cx - 3 * math.cos(a), cy - 3 * math.sin(a)), (cx + 3 * math.cos(a), cy + 3 * math.sin(a))]), []
        for p in parts:
            new += [g for g in split(p, cut).geoms if g.geom_type == "Polygon"] if p.area > 0.008 and p.intersects(cut) else [p]
        parts = new
    out = []
    for p in parts:
        q = p.buffer(-0.0028, join_style=2)
        r = rings(q)
        if r:
            out.append([r, rings(q.difference(translate(q, 0.007, 0.008)))])
    return out


def ferns(s, rnd):
    x0, y0, x1, y1 = s.bounds
    inside, grid, segs, wait, last = s.buffer(-0.006), {}, [], [], [0]
    cell, step = 0.021, 0.011

    def near(x, y, own, d):
        a, b = int(x // cell), int(y // cell)
        return any(o not in own and (px - x) ** 2 + (py - y) ** 2 < d * d
                   for i in range(a - 1, a + 2) for j in range(b - 1, b + 2) for px, py, o in grid.get((i, j), ()))

    def stem(x, y, a, length, t0, deep, w, own):
        last[0] += 1
        me, line = last[0], []
        own = own | {me}
        for i in range(int(length / step)):
            a += rnd.uniform(-0.035, 0.035)
            qx, qy = x + math.cos(a) * step, y + math.sin(a) * step
            if not inside.contains(Point(qx, qy)) or (i and near(qx, qy, own, 0.0125)):
                break
            line.append((x, y, qx, qy, t0 + (i + 1) * step))
            x, y = qx, qy
        for i, (ax, ay, bx, by, t) in enumerate(line):
            segs.append((t, me, i, ax, ay, bx, by, w * (1 - 0.65 * i / len(line))))
            grid.setdefault((int(bx // cell), int(by // cell)), []).append((bx, by, me))
            if deep < 2 and i % 2 and i < len(line) - 1:
                for side in (-1, 1):
                    wait.append((bx, by, a + side * 1.047, length * (0.45 if deep else 0.5) * (1 - 0.45 * i / len(line)), t, deep + 1, w * 0.72, own))
        while wait and not deep:
            wait.sort(key=lambda v: v[4])
            stem(*wait.pop(0))

    for z in range(700):
        q = Point(rnd.uniform(x0, x1), rnd.uniform(y0, y1))
        if inside.contains(q) and not near(q.x, q.y, (), 0.026):
            ways = [rnd.uniform(0, 6.28) for _ in range(10)]
            far = max(ways, key=lambda a: inside.intersection(LineString([(q.x, q.y), (q.x + math.cos(a) * 0.6, q.y + math.sin(a) * 0.6)])).length)
            stem(q.x, q.y, far, 0.34, rnd.uniform(0, 0.06) + min(0.2, z * 0.0012), 0, 0.0066, frozenset())
    if not segs:
        return [""] * BINS
    end, out, run = max(v[0] for v in segs), [[] for _ in range(BINS)], {}
    for t, me, i, ax, ay, bx, by, w in segs:         # the steps of one branch in one group are one needle
        k = (min(BINS - 1, int(t / end * BINS)), me)
        run[k] = run[k][:2] + [bx, by, run[k][4]] if k in run else [ax, ay, bx, by, w]
    for (k, _me), (ax, ay, bx, by, w) in run.items():
        if math.hypot(bx - ax, by - ay) < 0.012:
            continue
        out[k].append("".join(num(v * 1000) for v in (ax, ay, bx, by)) + num(max(0.0024, w) * 10000))
    return ["".join(b) for b in out]


def one(code):
    t = TTFont(os.path.join(HERE, FILE))
    cmap, upm = t.getBestCmap(), t["head"].unitsPerEm
    cs = contours(t.getGlyphSet(), cmap[code]) if code in cmap else []
    if not cs:
        return code, None
    s, r = solid(cs, float(upm)), lambda k: random.Random(code * k)
    return code, [dust(s.buffer(-0.004), r(31)), drops(s, r(7919)), shards(s, r(104729)), ferns(s, r(613))]


def main():
    with ProcessPoolExecutor(5) as pool:
        g = {str(c): v for c, v in pool.map(one, CODES, chunksize=4) if v}
    out = os.path.join(HERE, "flow.json")
    with open(out, "w", encoding="utf-8", newline="\n") as fh:
        json.dump({"font": FAMILY, "em": 1000, "g": g}, fh, separators=(",", ":"))
    print("flow.json", len(g), "letters", os.path.getsize(out) // 1024, "KB")
    for k, name in enumerate(("dust", "drops", "shards", "ferns")):
        print(" ", name, sum(len(json.dumps(v[k], separators=(",", ":"))) for v in g.values()) // 1024, "KB")


if __name__ == "__main__":
    main()
