"""Caption templates (1.66): the professional looks.

Every template is a look made of numbers, drawn by one code. The test checks
that each template builds a clean script, that the editor's options work on
it, that the old styles did not change - and (when a real ffmpeg with libass is
around) that the captions are really drawn where they belong.

  python tools/test/test_templates.py
"""
import io
import os
import re
import shutil
import subprocess
import sys
import tempfile

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, REPO)
import amh_styles as A  # noqa: E402

# the messages hold Amharic: a Windows console (cp1252) cannot print it
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

fails = 0


def check(cond, msg):
    global fails
    print(("  ok    " if cond else "  FAIL  ") + msg)
    if not cond:
        fails += 1


W = [("ሰላም", 0.0, 0.4), ("እንዴት", 0.5, 0.9), ("ነህ", 1.0, 1.3), ("ዛሬ", 1.5, 1.8)]
CUES = [("ሰላም ሁሉም", 0.4, 1.3), ("እንኳን ደህና መጡ", 1.4, 2.6)]
DIALOGUE = re.compile(r"^Dialogue: \d+,[^,]+,[^,]+,[^,]+,[^,]*,[^,]*,[^,]*,[^,]*,[^,]*,(.*)$")


BAND = ",,0,0,0,,{\\bord0\\shad0"     # 1.94.83: a gradient band (the fill drawn again in a strip)


def events(script):
    """The caption lines (not their gradient bands)."""
    return [l for l in script.splitlines() if l.startswith("Dialogue:") and BAND not in l]


def styles_of(script):
    return [l for l in script.splitlines() if l.startswith("Style: ")]


def style_fields(script, name="S"):
    for l in styles_of(script):
        f = l[7:].split(",")
        if f[0] == name:
            return f
    return None


def texts(script):
    out = []
    for l in events(script):
        m = DIALOGUE.match(l)
        if m:
            out.append(re.sub(r"\{[^}]*\}", "", m.group(1)))
    return out


def pos_of(script):
    """The (x, y) the caption is placed at."""
    m = re.search(r"\\pos\((\d+),(\d+)\)", script)
    return (int(m.group(1)), int(m.group(2))) if m else None


# ── every template builds a clean script ────────────────────────────────────
check(len(A.template_ids()) >= 10, "the built-in templates are there (%d)" % len(A.template_ids()))
for tid in A.template_ids():
    look = A.template(tid)
    t = A.build(W, tid, 1080, 1920)
    ev = events(t)
    ok = (t.startswith("[Script Info]") and t.count("{") == t.count("}")
          and len(ev) > 0 and style_fields(t) is not None
          and all(DIALOGUE.match(l) for l in ev)
          and all(w[0] in " ".join(texts(t)) for w in W))
    check(ok, "%s: a clean script with every word (%d events)" % (tid, len(ev)))
    check(A.template(tid) is not None and A.template("nope") is None, "%s: the look is readable" % tid)

# the old styles are untouched: they are still styles, not templates
check(all(s not in A.template_ids() for s in A.STYLES), "no template took a style's name")
check(A.build(W, "karaoke", 1080, 1920) != A.build(W, "modern", 1080, 1920), "a template is not an old style")

# ── how the spoken word is marked ───────────────────────────────────────────
t = A.build(W, "boldpop", 1080, 1920)
check(A._ass_color(A.template("boldpop")["accent"], "") in t, "boldpop: the spoken word is in the accent colour")
check("\\t(" in t, "boldpop: the colour fades in, it does not jump")
t = A.build(W, "modern", 1080, 1920)
check("\\alpha&HFF&" in t, "modern: the words appear one by one")
t = A.build(W, "neonglow", 1080, 1920)
check(style_fields(t, "G") is not None and any(",G," in l for l in events(t)),
      "neonglow: a glow layer behind the words")
check(t.index(",G,") < t.index(",S,"), "neonglow: the glow is drawn behind the text")
t = A.build(W, "glass", 1080, 1920)
check(style_fields(t, "B") is not None and any(",B," in l for l in events(t)), "glass: a box behind the words")
check(t.index(",B,") < t.index(",S,"), "glass: the box is behind the text")
t = A.build(W, "gradient", 1080, 1920)
cols = set(re.findall(r"\\1c&H([0-9A-F]{8})&", t))
check(len(cols) >= 6, "gradient: every letter has its own colour (%d)" % len(cols))
t = A.build(W, "comic", 1080, 1920)
check("AMHARIC" not in t and "ዛሬ" in t, "comic: Amharic is not changed by the caps")
t = A.build([("TikTok ብዙ ነው", 0.0, 1.2)], "creator", 1080, 1920)
check("TikTok" not in t and "TIKTOK" in t, "creator: Latin words go to caps")
t = A.build(W, "arch", 1080, 1920)
check("\\frz" in t, "arch: the words are turned along the curve")
check(len(set(re.findall(r"\\frz(-?\d+\.\d+)", t))) >= 2, "arch: every word has its own turn")
t = A.build(W, "chips", 1080, 1920)
check(any(",B," in l for l in events(t)) and any(",C," in l for l in events(t)),
      "chips: every word in a box, the spoken one in another colour")

# ── 1.94.83 premium fill: top-to-bottom gradient bands ─────────────────────
t = A.build(W, "luxgold", 1080, 1920)
bands = [l for l in t.splitlines() if BAND in l]
main = [l for l in events(t) if ",S," in l]
check(main and len(bands) == len(main) * A._VG_BANDS, "luxgold: every line has its %d gradient bands" % A._VG_BANDS)
check(all("\\clip(" in l and "\\blur" not in l for l in bands), "the bands are clipped strips, no blur on the fill")
top, bot = A._ass_color(A.template("luxgold")["grad_a"], ""), A._ass_color(A.template("luxgold")["grad_b"], "")
check(top in bands[0] and bot in bands[A._VG_BANDS - 1], "the gradient runs from its top colour to its bottom colour")
ys = [tuple(map(int, re.search(r"\\clip\(-?\d+,(-?\d+),-?\d+,(-?\d+)\)", l).groups())) for l in bands[:A._VG_BANDS]]
check(all(ys[k][1] == ys[k + 1][0] for k in range(len(ys) - 1)), "the strips meet exactly (no gap, no overlap)")
own = A.build(W, "luxgold", 1080, 1920, opts={"text": "#12AB34"})
check(not any(BAND in l for l in own.splitlines()), "the editor's own text colour turns the gradient off")
r = A.build(W, "reels", 1080, 1920)
acc = [l for l in r.splitlines() if BAND in l]
check(acc and A._ass_color(A.template("reels")["acc_b"], "") in acc[-1], "reels: the big word has its own accent gradient")
check(A.build(W, "subtitle", 1080, 1920).count(BAND) == 0, "a flat look stays flat")
SIX = [("w%d" % i, i * 0.4, i * 0.4 + 0.35) for i in range(6)]
pc = A.build(SIX, "podcast", 1080, 1920)
check("\\N" not in pc and "\\N" in A.build(SIX, "podcast", 1080, 1920, opts={"lines": 2}),
      "podcast: one line by default, two when asked")

# ── the panel knows the same templates ───────────────────────────────────────
panel_js = os.path.join(REPO, "panel", "js", "main.js")
src = open(panel_js, encoding="utf-8").read()
m = re.search(r"const TEMPLATE_LIST = \[(.*?)\];", src, re.S)
panel_ids = re.findall(r"'([^']+)'", m.group(1)) if m else []
check(panel_ids == list(A.template_ids()), "the panel lists the same templates (%s)" % ",".join(panel_ids[:4]))
m = re.search(r"const TEMPLATE_NAMES = \{(.*?)\};", src, re.S)
panel_names = dict(re.findall(r"(\w+): '([^']+)'", m.group(1))) if m else {}
check(panel_names == dict((k, v["name"]) for k, v in A.TEMPLATES.items()),
      "the panel names them like the engine")
m = re.search(r"const TEMPLATE_FONTS = \{(.*?)\};", src, re.S)
panel_fonts = dict(re.findall(r"(\w+): '(\w+)'", m.group(1))) if m else {}
check(panel_fonts == dict((k, v["look"]["font"]) for k, v in A.TEMPLATES.items()),
      "every template starts on its own font")
missing = [t for t in A.template_ids() if not os.path.isfile(os.path.join(REPO, "panel", "img", "styles", t + ".jpg"))]
check(not missing, "every template has its picture for the panel button (%s)" % ",".join(missing))
i18n = open(os.path.join(REPO, "panel", "js", "i18n.js"), encoding="utf-8").read()
check("'Templates':" in i18n, "the templates group has its Amharic name")

# ── the editor's options work on a template ─────────────────────────────────
base = A.build(W, "boldpop", 1080, 1920)
check("&H0000D4FF" not in A.build(W, "boldpop", 1080, 1920, opts={"color": "#FF3B30"}),
      "the colour option paints the spoken word")
check("&H0000FF00" in A.build(W, "boldpop", 1080, 1920, opts={"text": "#00FF00"}),
      "the text option paints the words")
check(float(style_fields(A.build(W, "boldpop", 1080, 1920, opts={"size": "xl"}))[2]) >
      float(style_fields(base)[2]) * 1.4, "the size slider makes the text bigger")
check(pos_of(A.build(W, "boldpop", 1080, 1920, opts={"pos": "middle"}))[1] <
      pos_of(A.build(W, "boldpop", 1080, 1920, opts={"pos": "bottom"}))[1], "the position option moves the caption")
one = texts(A.build(W, "boldpop", 1080, 1920, opts={"words": 1}))
five = texts(A.build(W, "boldpop", 1080, 1920, opts={"words": 5}))
check(one and five and len(one[0].split()) == 1 and len(five[0].split()) == len(W),
      "the words option groups the caption (%s / %s)" % (one[:1], five[:1]))
check(style_fields(A.build(W, "boldpop", 1080, 1920, opts={"font": "serif"}))[1] == A.FONTS["serif"],
      "the font option changes the font")
check(style_fields(A.build(W, "boldpop", 1080, 1920))[1] == A.FONTS[A.template("boldpop")["font"]],
      "without a font of its own the template keeps its font")
check(all(len(l.split(",")) == 10 or l.count(",") >= 9 for l in events(A.build(W, "boldpop", 1080, 1920, opts={"anim": "slide"}))),
      "the animation option keeps the script clean")
check(len(events(A.build(W, "boldpop", 1080, 1920, opts={"lines": 2}))) == len(events(base)),
      "two lines: the same captions")
check("\\N" in A.build(W, "boldpop", 1080, 1920, opts={"lines": 2}), "two lines: the phrase breaks in two")

# ── the caption is where it belongs ─────────────────────────────────────────
for tid in A.template_ids():
    t = A.build(W, tid, 1080, 1920)
    p = pos_of(t)
    if p is None:
        check(tid in ("chips",), "%s: placed by us" % tid)
        continue
    check(0 < p[1] < 1920 and 0 < p[0] <= 540, "%s: the caption sits inside the frame %s" % (tid, p))
    p = pos_of(A.build(W, tid, 1080, 1920, opts={"pos": "top"}))
    check(p is None or p[1] < 1920 * 0.35, "%s: the top position is near the top" % tid)

# 1.94.5: the Studio groups the stacked looks (2-3 lines) last - its list is
# exactly the templates that stack (mode reels / kinetic, or rows > 1)
_js = io.open(os.path.join(REPO, "panel", "js", "main.js"), encoding="utf-8").read()
_m = re.search(r"const STACKED_STYLES = \[([^\]]*)\]", _js)
_panel_stacked = sorted(re.findall(r"'([a-z0-9]+)'", _m.group(1))) if _m else []
_real_stacked = sorted(t for t in A.template_ids() if A.template(t)["mode"] in ("reels", "kinetic") or int(A.template(t).get("rows") or 1) > 1)
check(_panel_stacked == _real_stacked, "the Studio's stacked group = the stacked templates (%s)" % ",".join(_real_stacked))
_t = re.search(r"const STUDIO_TOP_STYLES = \[([^\]]*)\]", _js)
check(_t and not set(re.findall(r"'([a-z0-9]+)'", _t.group(1))) & set(_real_stacked), "the Studio's top styles are one-line looks")

# 1.94.4: no hidden mark is ever drawn (a template whose OWN animation is
# letter by letter showed a box and a number before the words)
for tid in A.template_ids():
    for an in ({}, {"anim": "wave"}, {"anim": "typewriter"}):
        t = A.build(W, tid, 1080, 1920, opts=an)
        check(not any(c in t for c in ""), "%s %s: no hidden mark left in the captions" % (tid, an))

# a very long word still fits
long = [("ድርባታይንጥርጥመንፈጥባይንጥርጥመን", 0.0, 2.0)]
for tid in A.template_ids():
    t = A.build(long, tid, 1080, 1920)
    check(len(events(t)) > 0, "%s: a long word still builds" % tid)

# ── two lines that enter one after the other (duo, 1.66) ────────────────────
TWO = [("የዚህ", 0.0, 0.4), ("ቪዲዮ", 0.4, 0.8), ("ትርጉም", 0.8, 1.2),
       ("በጣም", 1.2, 1.6), ("ጥሩ", 1.6, 2.0)]
SHORT = [("ሰላም", 0.0, 0.5), ("ሁሉም", 0.5, 1.0)]


def secs(ts):
    h, m, s = ts.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


def rows_of(script):
    """{y: (first start, last end, text of its last event)} per line."""
    out = {}
    for l in events(script):
        p = l.split(",", 9)
        m = re.search(r"\\pos\(\d+,(\d+)\)", p[9])
        if not m or ",S," not in l:
            continue
        y = int(m.group(1))
        a, b = secs(p[1]), secs(p[2])
        txt = re.sub(r"\{[^}]*\}", "", p[9])
        f, la, _ = out.get(y, (a, b, ""))
        out[y] = (min(f, a), max(la, b), txt)
    return out


check(len(rows_of(A.build(TWO, "duo", 1080, 1920))) == 1, "duo: one line by default (1.94.83)")
t = A.build(TWO, "duo", 1080, 1920, opts={"lines": 2})
rows = rows_of(t)
size = float(style_fields(t)[2])
check(len(rows) == 2, "duo: a long phrase stands on two lines (%s)" % sorted(rows))
ys = sorted(rows)
check(len(ys) == 2 and ys[1] - ys[0] >= size,
      "duo: the two lines never touch (%d px apart for %d px text)" % (
          ys[1] - ys[0] if len(ys) == 2 else 0, round(size)))
check(len(ys) == 2 and ys[1] + size * 0.7 < 1920 * 0.95,
      "duo: the lower line stays above the bottom of the frame")
if len(rows) == 2:
    stagger = rows[ys[1]][0] - rows[ys[0]][0]
    check(0.05 <= stagger <= 0.20, "duo: the second line comes %.0f ms after the first" % (stagger * 1000))
    check(abs(rows[ys[0]][1] - rows[ys[1]][1]) < 0.02, "duo: both lines leave together")
    top = rows[ys[0]][2].split()
    bottom = rows[ys[1]][2].split()
    check(top + bottom == [w[0] for w in TWO],
          "duo: every word is on exactly one line (%s | %s)" % (" ".join(top), " ".join(bottom)))
    check(len(top) >= 2 and len(bottom) >= 2, "duo: no line is left with a single word")
check(len(rows_of(A.build(SHORT, "duo", 1080, 1920))) == 1, "duo: a short phrase stays on one line")
check("\\N" not in A.build(TWO, "duo", 1080, 1920, opts={"lines": 2}),
      "duo: the two-lines option does not break it twice")

# the spoken word lights up on the line it belongs to
for i, w in enumerate(TWO):
    t = A.build(TWO, "duo", 1080, 1920, opts={"lines": 2})
    at = w[1] + 0.02
    live = []
    for l in events(t):
        p = l.split(",", 9)
        if secs(p[1]) <= at < secs(p[2]):
            live.append((int(re.search(r"\\pos\(\d+,(\d+)\)", p[9]).group(1)), p[9]))
    hot = [y for y, body in live if A._ass_color(A.template("duo")["accent"], "") + "&" in body]
    check(len(hot) == 1 and next(
        (body for y, body in live if y == hot[0]), "").find(w[0]) >= 0,
        "duo: while '%s' is said only its own line is lit" % w[0])

# a stacked look with a box gets one box behind both lines
A.TEMPLATES["_box2"] = {"name": "Box2",
                        "look": dict(A.template("glass"), rows=2, words=5, stagger=0.09)}
try:
    tb = A.build(TWO, "_box2", 1080, 1920, opts={"lines": 2})
finally:
    del A.TEMPLATES["_box2"]
box = [l for l in events(tb) if ",B," in l]
check(len(box) == 1, "a boxed two-line look draws one box (%d)" % len(box))
if box:
    by = int(re.search(r"\\pos\(\d+,(\d+)\)", box[0].split(",", 9)[9]).group(1))
    check(by < min(rows_of(tb)), "the box starts above both lines")
    check("\\p1" in box[0], "the box is a drawn shape")

# ── 1.73 kinetic pack: Reels emphasis, kinetic typography, the motion pack ──
FOUR = [("ዛሬ", 0.2, 0.6), ("የምነግራችሁ", 0.6, 1.4), ("ሚስጥር", 1.4, 2.0), ("ነው", 2.0, 2.6)]
FS = re.compile(r"\\fs(\d+)")
r = A.build(FOUR, "reels", 1080, 1920)
ev = [x for x in events(r) if ",S," in x or ",R," in x]
big = [x for x in ev if ",S," in x]
small = [x for x in ev if ",R," in x]
check(len(big) == 1 and len(small) == 2, "reels: one big word, the others in two small rows (%d big, %d small)" % (len(big), len(small)))
check("የምነግራችሁ" in big[0], "reels: the big word is the longest one when nothing is starred")
bs, ss = int(FS.search(big[0]).group(1)), int(FS.search(small[0]).group(1))
check(bs > ss * 2, "reels: the big word is much bigger (%d vs %d)" % (bs, ss))
check(A._ass_color(A.template("reels")["accent"], "") in big[0], "reels: the big word is in the accent colour")
check(not any(",G," in x and ",R," in x for x in events(r)), "reels: only the big word glows")
starred = A.build(FOUR, "reels", 1080, 1920, opts={"emph": "manual"})
ws = [("ዛሬ", 0.2, 0.6), ("*የምነግራችሁ*", 0.6, 1.4), ("ሚስጥር", 1.4, 2.0), ("*ነው*", 2.0, 2.6)]
k = A.build([("ዛሬ", 0.2, 0.6), ("የምነግራችሁ", 0.6, 1.4), ("ሚስጥር", 1.4, 2.0), ("★ነው", 2.0, 2.6)], "reels", 1080, 1920)
check(len([x for x in events(k) if ",S," in x]) == 1, "reels: a starred word works too")
kin = A.build(FOUR, "kinetic", 1080, 1920)
rows = [x for x in events(kin) if ",S," in x]
check(2 <= len(rows) <= 3, "kinetic: the caption stands on 2-3 rows (%d)" % len(rows))
sizes = [int(FS.search(x).group(1)) for x in rows]
check(max(sizes) > min(sizes) * 1.15, "kinetic: short rows are bigger (%s)" % sizes)
ys = [int(re.search(r"\\pos\(\d+,(\d+)\)", x).group(1)) for x in rows]
check(ys == sorted(ys) and len(set(ys)) == len(ys), "kinetic: the rows are stacked top to bottom")
check(sum(1 for x in rows if A._ass_color(A.template("kinetic")["accent"], "") in x) == 1, "kinetic: one row in the accent colour")
check(all(y < 1920 * 0.95 for y in ys), "kinetic: the block stays in the frame")
# the glow never shows its marks (1.66's Neon Glow drew a box and a number before the text)
for sid in ("neonglow", "reels", "flicker"):
    t = A.build(FOUR, sid, 1080, 1920)
    check(not re.search("[\x01-\x06]", t), "%s: no hidden mark reaches the script" % sid)
    glow = [x for x in events(t) if ",G," in x]
    check(glow and all("\\blur" in x for x in glow), "%s: the glow layer is there, blurred" % sid)
check("\\fad(" in [x for x in events(A.build(FOUR, "neonglow", 1080, 1920)) if ",G," in x][0],
      "neonglow: the glow comes in with its text (not before it)")
# the motion pack: every new entrance has its own moves
for an in ("bounce", "flicker", "snap", "rampup", "fadeup"):
    check(an in A.ANIMS, "%s is an entrance the editor can pick" % an)
    t = A.build(FOUR, "boldpop", 1080, 1920, opts={"anim": an})
    check("\\t(" in t and not re.search("[\x01-\x06]", t), "%s: animated, clean script" % an)
check("\\alpha&HD0&" in A.build(FOUR, "boldpop", 1080, 1920, opts={"anim": "flicker"}), "flicker: it switches off and on")

# ── real drawing (needs an ffmpeg with libass; skipped otherwise) ───────────
ff = os.environ.get("AMH_FFMPEG") or shutil.which("ffmpeg")
if ff and A.supported(ff):
    tmp = tempfile.mkdtemp()
    try:
        fonts = os.path.join(REPO, "tools", "fonts")
        vid = os.path.join(tmp, "v.mp4")
        subprocess.run([ff, "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=320x568:r=25:d=3",
                        "-pix_fmt", "yuv420p", vid], check=True)

        def frame(style, at=1.0, opts=None, cues=None):
            job = {"cues": cues or CUES, "style": style, "width": 320, "height": 568, "fps": 25, "mode": "burn",
                   "video": vid, "duration": 3, "out": os.path.join(tmp, "b.mp4"), "ffmpeg": ff, "fonts": fonts}
            if opts:
                job["opts"] = opts
            r = A.render(job)
            raw = subprocess.run([ff, "-v", "error", "-ss", str(at), "-i", r["out"], "-frames:v", "1",
                                  "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout
            return raw

        def bands(raw, w=320, h=568):
            """Rows of the frame that have lit pixels, grouped into blocks."""
            rows = [0] * h
            for i in range(0, len(raw), 3):
                if raw[i] + raw[i + 1] + raw[i + 2] > 40:
                    rows[(i // 3) // w] += 1
            lit = [y for y, c in enumerate(rows) if c > 0]
            out = []
            for y in lit:
                if out and y - out[-1][1] <= 2:
                    out[-1][1] = y
                else:
                    out.append([y, y])
            return out

        for style, what in (("boldpop", "the words are drawn"), ("glass", "the box is drawn"),
                            ("neonglow", "the glow is drawn"), ("chips", "the boxes are drawn")):
            raw = frame(style)
            ink = sum(1 for i in range(0, len(raw), 3) if raw[i] + raw[i + 1] + raw[i + 2] > 40)
            check(ink > 200, "%s: %s (%d lit pixels)" % (style, what, ink))
        # the accent colour of the spoken word is really on the screen
        raw = frame("boldpop")
        ylw = sum(1 for i in range(0, len(raw), 3)
                  if abs(raw[i] - 255) < 40 and abs(raw[i + 1] - 200) < 45 and abs(raw[i + 2] - 87) < 60)
        check(ylw > 100, "boldpop: the gold of the spoken word is on the screen (%d pixels)" % ylw)
        # the box of the glass template is really there
        raw = frame("glass")
        box = sum(1 for i in range(0, len(raw), 3)
                  if abs(raw[i] - 11) < 25 and abs(raw[i + 1] - 15) < 25 and abs(raw[i + 2] - 26) < 30)
        check(box > 300, "glass: the dark box is behind the words (%d pixels)" % box)
        # the caption is in the lower part of the frame (the "bottom" position)
        raw = frame("boldpop")
        rows = [0] * 568
        for i in range(0, len(raw), 3):
            if raw[i] + raw[i + 1] + raw[i + 2] > 40:
                rows[(i // 3) // 320] += 1
        lit = [r for r, c in enumerate(rows) if c > 0]
        check(lit and lit[0] > 568 * 0.55, "boldpop: the caption is in the lower part of the frame")
        # the two lines of duo are really drawn as two separate blocks
        raw = frame("duo", at=1.0, cues=TWO, opts={"lines": 2})
        bl = bands(raw)
        check(len(bl) == 2 and bl[1][0] - bl[0][1] >= 2,
              "duo: two separate lines are on the screen (%s)" % bl)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
else:
    print("  skip  the drawing checks (no ffmpeg with libass)")

print("ALL PASS" if not fails else "FAILURES: %d" % fails)
sys.exit(1 if fails else 0)
