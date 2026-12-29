"""The wire inside each letter for the Filament look -> wires.json (shipped with
the fonts): the letter of Noto Sans Ethiopic V800 made thinner all round, so a
line runs down the middle of every stroke. The product has no shapely.

{"font": family, "em": 1000, "g": {code point: [[x, y, x, y, ...], ...]}}
(y down, the baseline is 0, a hole runs the other way round than its letter)

Developer tool only (needs shapely; run make_outlines.py first):  python tools/fonts/make_wires.py
"""
import json
import os

from shapely.geometry import Polygon
from shapely.geometry.polygon import orient

HERE = os.path.dirname(os.path.abspath(__file__))
FAMILY = "Noto Sans Ethiopic V800"
DEEP = 0.052                             # how far the wire lies inside the edge (of the em)


def thinner(rings, em):
    parts = [Polygon([(c[k], c[k + 1]) for k in range(0, len(c), 2)]).buffer(0) for c in rings]
    area = lambda c: sum(c[k] * c[(k + 3) % len(c)] - c[(k + 2) % len(c)] * c[k + 1] for k in range(0, len(c), 2))
    way = area(max(rings, key=lambda c: abs(area(c)))) > 0
    body = Polygon()
    for c, p in zip(rings, parts):
        if (area(c) > 0) == way:
            body = body.union(p)
    for c, p in zip(rings, parts):
        if (area(c) > 0) != way:
            body = body.difference(p)
    deep = DEEP
    while True:                          # a thin letter keeps a wire too
        got = body.buffer(-deep * em, quad_segs=4)
        if got.area > 0.10 * body.area or deep < 0.01:
            return got.simplify(0.0016 * em)
        deep *= 0.85


def main():
    with open(os.path.join(HERE, "outlines.json"), encoding="utf-8") as fh:
        fam = json.load(fh)[FAMILY]
    em, g = float(fam["em"]), {}
    for code, rings in fam["g"].items():
        got = thinner(rings, em)
        g[code] = [[int(round(v * 1000 / em)) for p in list(r.coords)[:-1] for v in p]
                   for part in getattr(got, "geoms", [got]) if not part.is_empty for o in [orient(part)] for r in [o.exterior] + list(o.interiors)]
    out = os.path.join(HERE, "wires.json")
    with open(out, "w", encoding="utf-8") as fh:
        json.dump({"font": FAMILY, "em": 1000, "g": g}, fh, separators=(",", ":"))
    print("wires.json", len(g), "letters", os.path.getsize(out) // 1024, "KB; without a wire:", [chr(int(c)) for c, v in g.items() if not v])


if __name__ == "__main__":
    main()
