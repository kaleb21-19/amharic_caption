"""The letters' surfaces for the Carved and Glass looks -> facets.json (shipped
with the fonts). A carved letter is a V cut: every point belongs to its nearest
edge and is lit by the way that edge faces. The cells are worked out here once
(a Voronoi diagram of the outline), because the product has no geometry library.

{"font", "em", "bins", "g": {code point: [surface, rim]}}; surface and rim are
[direction, [x, y, x, y, ...], ring, ..., direction, ring ...] flattened as
[[direction, ring, ring, ...], ...] (y down, baseline 0; direction k = k / bins
of a turn, clockwise from "facing right"; the rim is the outer 0.02 em only)

Developer tool only (needs fontTools and shapely):  python tools/fonts/make_facets.py
"""
import json
import math
import os
from concurrent.futures import ProcessPoolExecutor

import shapely
from fontTools.ttLib import TTFont
from shapely import STRtree
from shapely.geometry import MultiPoint, Point, Polygon
from shapely.geometry.polygon import orient
from shapely.ops import unary_union, voronoi_diagram

from make_outlines import CODES, HERE, area, contours

FAMILY, FILE = "Noto Sans Ethiopic V700", "NotoSansEthiopic-V700.ttf"
BINS = 48
STEP = 0.0065                            # the outline is sampled this often (em)
RIM = 0.02


def solid(cs, upm):
    cs = [[(x / upm, -y / upm) for x, y in c] for c in cs]
    way = area(max(cs, key=lambda c: abs(area(c)))) > 0
    shape = unary_union([Polygon(c).buffer(0) for c in cs if (area(c) > 0) == way])
    holes = [Polygon(c).buffer(0) for c in cs if (area(c) > 0) != way]
    if holes:
        shape = shape.difference(unary_union(holes))
    return shape.simplify(0.0008).buffer(0)


def facets(shape, upm):
    pts, face = [], []
    for part in getattr(shape, "geoms", [shape]):
        for ring in [part.exterior] + list(part.interiors):
            r = list(ring.coords)
            q = [a for a, b in zip(r, r[1:]) if math.dist(a, b) > 1e-5]
            m, out = len(q), []
            for i in range(m):
                (x0, y0), (x1, y1) = q[i], q[(i + 1) % m]
                d = math.dist(q[i], q[(i + 1) % m])
                nx, ny = (y1 - y0) / d, -(x1 - x0) / d
                if shape.contains(Point((x0 + x1) / 2 + nx * 0.001, (y0 + y1) / 2 + ny * 0.001)):
                    nx, ny = -nx, -ny
                out.append((nx, ny))

            def turn(i):                 # smooth round a curve, hard at a corner
                a, b = out[i - 1], out[i % m]
                if a[0] * b[0] + a[1] * b[1] < 0.86:
                    return None
                v = (a[0] + b[0], a[1] + b[1])
                return v[0] / math.hypot(*v), v[1] / math.hypot(*v)

            for i in range(m):
                a, b, n = q[i], q[(i + 1) % m], out[i]
                d = math.dist(a, b)
                k = max(1, int(d / STEP + 0.5))
                va, vb = turn(i) or n, turn(i + 1) or n
                for z in range(k):
                    u = (z + 0.5 + 0.22 * math.sin(len(pts) * 12.9898)) / k      # uneven steps: no four points on one circle
                    if d > 0.11:         # a straight stem is flat, only its ends turn
                        f0, f1 = max(0, 1 - u * d / 0.03), max(0, 1 - (1 - u) * d / 0.03)
                        v = [n[j] * (1 - f0 - f1) + va[j] * f0 + vb[j] * f1 for j in (0, 1)]
                    else:
                        v = [va[j] * (1 - u) + vb[j] * u for j in (0, 1)]
                    pts.append((a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u))
                    face.append(int(round(math.atan2(v[1], v[0]) / (2 * math.pi) * BINS)) % BINS)
    tree, cells = STRtree([Point(p) for p in pts]), {}
    for g in voronoi_diagram(MultiPoint(pts)).geoms:
        i = tree.query(g, predicate="contains")
        if len(i):
            cells.setdefault(face[int(i[0])], []).append(g.buffer(0))
    res = []
    for band in (shape, shape.difference(shape.buffer(-RIM, join_style=2))):
        side = []
        for k in sorted(cells):
            u = shapely.union_all([c.intersection(band) for c in cells[k]], grid_size=1e-5).simplify(0.0007)
            rings = []
            for part in getattr(u, "geoms", [u]):
                if part.geom_type != "Polygon" or part.area < 2e-6:
                    continue
                part = orient(part)
                for ring in [part.exterior] + list(part.interiors):
                    c = [(int(round(x * upm)), int(round(y * upm))) for x, y in ring.coords[:-1]]
                    c = [p for p, o in zip(c, c[-1:] + c[:-1]) if p != o]
                    if len(c) > 2:
                        rings.append([v for p in c for v in p])
            if rings:
                side.append([k] + rings)
        res.append(side)
    return res


def one(code):
    t = TTFont(os.path.join(HERE, FILE))
    cmap, upm = t.getBestCmap(), t["head"].unitsPerEm
    cs = contours(t.getGlyphSet(), cmap[code]) if code in cmap else []
    if not cs:
        return code, None, 1
    shape = solid(cs, float(upm))
    f = facets(shape, upm)
    got = sum(area(list(zip(r[::2], r[1::2]))) for s in f[0] for r in s[1:]) / 2.0 / upm / upm
    return code, f, abs(got) / shape.area


def main():
    g = {}
    with ProcessPoolExecutor(6) as pool:
        for code, f, cover in pool.map(one, CODES, chunksize=8):
            if f:
                g[str(code)] = f
                if abs(cover - 1) > 0.012:
                    print("  look at", chr(code), "covered %.3f" % cover)
    upm = TTFont(os.path.join(HERE, FILE))["head"].unitsPerEm
    out = os.path.join(HERE, "facets.json")
    with open(out, "w", encoding="utf-8") as fh:
        json.dump({"font": FAMILY, "em": upm, "bins": BINS, "g": g}, fh, separators=(",", ":"))
    print("facets.json", len(g), "letters", os.path.getsize(out) // 1024, "KB")


if __name__ == "__main__":
    main()
