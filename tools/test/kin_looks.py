"""One premium look with every setting, for test_templates.py (which runs the
looks side by side: together they build about 1900 scripts).

  python tools/test/kin_looks.py kvoice [ksilk ...]
"""
import os
import re
import sys

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, REPO)
import amh_styles as A  # noqa: E402

BAND = ",,0,0,0,,{\\bord0\\shad0"     # 1.94.83: a gradient band (the fill drawn again in a strip)
fails = 0
_f = A._face("Noto Sans Ethiopic V700", False)
EM_ = 1000.0 * _f["upm"] / float(_f["em"])               # an em of the font at size 1000


def check(cond, msg):
    global fails
    print(("  ok    " if cond else "  FAIL  ") + msg)
    if not cond:
        fails += 1


def events(script):
    """The caption lines (not their gradient bands)."""
    return [l for l in script.splitlines() if l.startswith("Dialogue:") and BAND not in l]


SAY = [("ዛሬ", .1, .42), ("ስለ", .42, .68), ("ህይወታችን", .68, 1.3), ("በጣም", 1.42, 1.75), ("አስፈላጊ", 1.75, 2.3), ("ነገር", 2.3, 2.62), ("እነግራችኋለሁ።", 2.62, 3.4),
       ("በ2", 3.6, 3.95), ("ዓመት", 3.95, 4.3), ("ውስጥ", 4.3, 4.6), ("ስኬታማ", 4.6, 5.1), ("ትሆናላችሁ!", 5.1, 5.8)]
LONG = [("ስለሚያስፈልጋቸውና", 0, .8), ("እንደሚያስተዋውቋቸው", .8, 1.6), ("እየተንቀሳቀሱባቸው", 1.6, 2.4), ("ኢንተርናሽናል", 2.4, 3.0)]
MIXED = [("በ2026", 0, .5), ("TikTok", .5, 1), ("ላይ", 1, 1.3), ("5,000", 1.4, 1.9), ("ብር", 1.9, 2.2)]


def _ktext(script, layer=5):
    """The letters: (start, end, text, x0, x1 at the start and the end, the baseline then, alpha then)"""
    base = [l for l in script.split("\n") if l.startswith("Style: ")][0][7:].split(",")
    heavy = base[7] == "1"
    out = []
    for l in events(script):
        f = l.split(",", 9)
        if int(f[0].split(":")[1]) != layer or "\\p4" in l:        # (a drawn piece is no letter)
            continue
        tag, txt = re.match(r"\{([^}]*)\}(.*)$", f[9]).groups()
        fam = (re.search(r"\\fn([^\\]+)", tag) or [0, base[1]])[1]
        z = float(re.search(r"\\fs([\d.]+)", tag).group(1))
        m = re.search(r"\\(?:pos|move)\(([^)]*)\)", tag).group(1).split(",")
        xs, ys = [float(v) for v in m[0::2][:2]], [float(v) for v in m[1::2][:2]]
        fm, w = A._face(fam, heavy), A._text_w(txt, fam, z, heavy)
        dy = z * fm["ascent"] / float(fm["em"])
        al = re.findall(r"\\1a&H([0-9A-F]{2})&", tag)
        out.append((A._secs(f[1]), A._secs(f[2]), txt, xs[0], xs[-1] + w, ys[-1] + dy, 255 - int(al[0], 16) if al else 255, z))
    return out


DRAWN = ("kbeam", "kjelly", "kstand", "kspin", "kflag", "kdrop", "krush", "ktwist", "kswirl", "kfan", "kripple", "kpour", "korbit", "kbrake", "kzip", "kfold", "kslice", "kreel", "kblock", "kswing")      # here the letters are drawn, so that they can bend and turn
BENDS = ("kdrop", "ktwist", "kswirl", "kfan", "kripple", "kpour", "korbit", "kzip", "kfold", "kslice", "kreel", "kblock", "kswing")                  # ... and these bend while they form, a drawing for every step (few are on at one time: quicker to draw than Prism)
FLAT = {"kboard": 4, "kretro": 8, "kpunch": 3, "kdots": 3, "klines": 3,
        "kkeys": 6, "kglitch": 6, "ksketch": 4, "kstitch": 3, "kpixel": 3,
        "keclipse": 3, "kstretch": 5, "kfilament": 3, "kdunes": 3, "kcollage": 3}      # flat colours: the layer each look's letters stand on
_seen = {}


def _kdrawn(script, ws):
    """The same list for letters that are drawn: every group of pieces (one place)
    is put together and recognised by its shape - it must be a real letter of the font."""
    font, groups = "Noto Sans Ethiopic V700", {}
    for l in events(script):
        f = l.split(",", 9)
        if f[0] != "Dialogue: 5" or "\\p4" not in l:
            continue
        tag, _p, ds = re.match(r"\{([^}]*)\}(\{\\p4\})?(.*)$", f[9]).groups()
        at = re.search(r"\\pos\(([^)]*)\)", tag).group(1)
        al = re.findall(r"\\1a&H([0-9A-F]{2})&", tag)
        g = groups.setdefault((at, f[1], f[2]), [[], 255 - int(al[0], 16) if al else 255])
        g[0].append(ds)
    out = []
    for (at, a, b), (parts, alpha) in groups.items():
        key = "|".join(parts)
        if key not in _seen:
            n = [int(v) / 8.0 for v in re.findall(r"-?\d+", key)]
            P = set(zip(n[::2], n[1::2]))
            x0, y0, x1, y1 = min(p[0] for p in P), min(p[1] for p in P), max(p[0] for p in P), max(p[1] for p in P)
            near = set((round(x) + i, round(y) + j) for x, y in P for i in (-1, 0, 1) for j in (-1, 0, 1))
            hit = None
            for u in sorted(set(u for w in ws for t in (w[0], re.sub("[\u1361-\u1368!?.]+$", "", w[0])) for u in A._units(t))):
                rs = [A._outline(font, ch) for ch in u]
                if not all(rs):
                    continue
                O, x = [], 0.0
                for ch, r in zip(u, rs):
                    O += [(px + x, py) for c in r for px, py in c]
                    x += A._text_w(ch, font, 1000.0, False) / EM_
                ox0, oy0, ox1, oy1 = min(p[0] for p in O), min(p[1] for p in O), max(p[0] for p in O), max(p[1] for p in O)
                E = (y1 - y0) / (oy1 - oy0)
                if abs(E * (ox1 - ox0) - (x1 - x0)) < 1.5 and all((round(x0 + (px - ox0) * E), round(y0 + (py - oy0) * E)) in near for px, py in O):
                    hit = (u, x0 - ox0 * E, x0 - ox0 * E + x * E, y0 - oy0 * E, E)
                    break
            _seen[key] = hit
        hit = _seen[key]
        px, py = [float(v) for v in at.split(",")]
        if hit:
            out.append((A._secs(a), A._secs(b), hit[0], px + hit[1], px + hit[2], py + hit[3], alpha, hit[4]))
        else:
            out.append((A._secs(a), A._secs(b), "?", px, px, py, alpha, 0))
    return out



def _kflat(script, tid):
    """The same list for a look in flat colours. Board: the lower half of each
    letter once it has stopped (before, the flaps show its family)."""
    base = [l for l in script.split("\n") if l.startswith("Style: ")][0][7:].split(",")
    heavy, out = base[7] == "1", []
    evs = [l.split(",", 9) for l in events(script)]
    ends = set(f[2] for f in evs if f[0] == "Dialogue: 3")
    for f in evs:
        layer = int(f[0].split(":")[1])
        if layer != FLAT[tid] and not (tid == "kpunch" and layer == 7) and not (tid == "kcollage" and layer == 6) or "\\p4" in f[9] or (tid == "kglitch" and "\\clip" in f[9]):
            continue
        tag, txt = re.match(r"\{([^}]*)\}(.*)$", f[9]).groups()
        num = lambda t, d: float((re.search(r"\\%s([\d.]+)" % t, tag) or [0, d])[1])
        fam = (re.search(r"\\fn([^\\]+)", tag) or [0, base[1]])[1]
        z, sx, sy = num("fs", 0), num("fscx", 100) / 100, float((re.findall(r"\\fscy([\d.]+)", tag) or [100])[-1]) / 100      # (where it comes to stand)
        m = [float(v) for v in re.search(r"\\(?:pos|move)\(([^)]*)\)", tag).group(1).split(",")]
        fm, w = A._face(fam, heavy), A._text_w(txt, fam, z, heavy) + num("fsp", 0) * (len(txt) - 1)
        if tid == "kboard" and (f[2] not in ends or m[1] + z * fm["ascent"] / float(fm["em"]) - int(re.search(r"\\clip\(0,(\d+)", tag).group(1)) > z):
            continue
        out.append((A._secs(f[1]), A._secs(f[2]), txt, m[0], m[-2] + w * sx, m[-1] + z * sy * fm["ascent"] / float(fm["em"]), 255, z))
    return sorted(set(out))

_strip = lambda t: re.sub("[\u1361-\u1364.,\\s]", "", t)


def look(tid):
    bad = []
    _kpieces = (lambda sc, ws=SAY: _ktext(sc) + _kdrawn(sc, ws)) if tid in DRAWN else (lambda sc, ws=SAY: _kflat(sc, tid)) if tid in FLAT else (lambda sc, ws=SAY: _ktext(sc))
    for W, H in ((1080, 1920), (1920, 1080), (1080, 1080)):
        for ws in (SAY, LONG, MIXED, [("ሰላም", 0.0, 0.2)]):
            for op in ({}, {"words": 1}, {"words": 5}, {"lines": 2}, {"pos": "top"}, {"pos": "middle"}, {"y": 0.5}, {"size": 1.8}, {"anim": "fade"},
                       {"anim": "none"}, {"font": "menbere"}, {"outline": 0.1, "shadow": 0}):
                sc = A.build(ws, tid, W, H, opts=op)
                got = _kpieces(sc, ws)
                if set(_strip("".join(w[0] for w in ws))) != set(_strip("".join(g[2] for g in got))):
                    bad.append(("letters", W, op))
                seen = [g for g in got if g[6] > 25]
                if any(g[3] < W * 0.015 or g[4] > W * 0.985 or not 0 < g[5] < H for g in seen):
                    bad.append(("frame", W, op))
                if op.get("lines") != 2:                   # ONE line (owner): at any moment every settled letter stands on the same line
                    for t in range(5, 60, 7):
                        ys = [g[5] for g in got if g[0] <= t / 10.0 < g[1]]
                        if ys and max(ys) - min(ys) > H * 0.03:
                            bad.append(("two lines", W, op, t))
                # a caption is only written while its own words are on: nothing before the first word, nothing doubled
                if any(b <= a for a, b, *_r in got) or A.EM in sc or A.IN in sc or "nan" in sc or "%s" in sc:
                    bad.append(("marks", op))
    check(not bad, "%s: one line, every letter, inside the frame, with every setting %s" % (tid, bad[:3]))
    # the same letter is never drawn twice at one time (gaps or doubles would flicker)
    p_ = _kpieces(A.build(SAY[:3], tid, 1080, 1920))
    one = sorted((g[0], g[1]) for g in p_ if g[2] == ("ህይወታችን" if tid in ("klight", "kglass", "kpearl", "kember", "kpunch", "kdots", "klines", "kglitch", "kstitch", "kpixel", "keclipse", "kdunes") else "ህ"))   # in these a word moves as one piece
    check(one and all(abs(a[1] - b[0]) < 0.001 for a, b in zip(one, one[1:])), "%s: a letter's pieces meet exactly" % tid)
    # smooth: between two frames nothing jumps
    jumps = [abs(b[3] - a[3]) for a, b in zip(sorted(p_), sorted(p_)[1:]) if a[2] == b[2] == "ህ"]
    check(max(jumps or [0]) < 60, "%s: no jump inside a movement (%.0f px)" % (tid, max(jumps or [0])))
    a_, b_ = A.build(SAY, tid, 1080, 1920, opts={"y": 0.3}), A.build(SAY, tid, 1080, 1920, opts={"y": 0.7})
    check(min(g[5] for g in _kpieces(b_)) > max(g[5] for g in _kpieces(a_)), "%s: dragging moves the caption" % tid)
    red = A.build(SAY, tid, 1080, 1920, opts={"text": "#FF0000"})
    check("&H000000FF" in red.split("Dialogue")[0], "%s: the text colour is one choice" % tid)
    # Premiere draws one clip per caption: alone it looks as it does inside the whole video
    solo = A.build([(w, a - .1, b - .1) for w, a, b in SAY[:3]], tid, 1080, 1920)
    mid = lambda sc: sorted((g[2], round(g[3]), round(g[5])) for g in _kpieces(sc) if g[0] <= 0.75 < g[1])
    if tid == "kpen":                                      # the pen writes a little faster when the next caption is close: compare the place
        mid = lambda sc: sorted(set((g[2], round(g[3]), round(g[5])) for g in _kpieces(sc) if g[1] <= 1.3))
    if tid == "kcollage":                                  # (the same: compare where the letters lie)
        mid = lambda sc: sorted(set((g[2], round(g[3]), round(g[5])) for g in _kpieces(sc) if g[0] < 1.2 and g[1] - g[0] > 0.2))
    if tid in ("kmended", "kmercury") + BENDS:                                   # ... and so do the porcelain pieces: a whole letter follows them
        mid = lambda sc: sorted(set((g[2], round(g[3]), round(g[5])) for g in _kpieces(sc) if g[0] < 1.2))
    check(mid(solo) and mid(solo) == mid(A.build([(w, a - .1, b - .1) for w, a, b in SAY], tid, 1080, 1920)), "%s: a caption alone (its own clip in Premiere) sits as it does in the whole video" % tid)
    # calm: no thick edge, a soft shadow that never re-blurs while it moves (it stands on whole steps)
    check(("\\bord" not in solo or tid == "kpen" or tid in FLAT) and all("\\move" not in l for l in events(solo) if l[10] in "01"), "%s: shadow only, and quick to draw" % tid)
    check(len(events(A.build(SAY, tid, 1080, 1920))) < (2600 if tid in ("klight", "kmirror", "kmercury", "ktitan") else 9000 if tid in BENDS else 2000), "%s: a light script (%d lines for 6 s)" % (tid, len(events(A.build(SAY, tid, 1080, 1920)))))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    for one_ in sys.argv[1:]:
        look(one_)
    sys.exit(1 if fails else 0)
