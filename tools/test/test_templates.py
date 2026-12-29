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
from concurrent.futures import ThreadPoolExecutor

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
          and all(w[0] in " ".join(texts(t)) or (look["mode"] == "kin" and set(w[0]) <= set("".join(texts(t)))) for w in W))   # (Rise draws letter by letter)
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
check("\\alpha&HFF&" in t or "\\1a&HFF&" in t, "modern: the words appear one by one")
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
r = A.build(W, "boldpop", 1080, 1920)
acc = [l for l in r.splitlines() if BAND in l and A._ass_color(A.template("boldpop")["acc_b"], "") in l]
check(acc, "boldpop: the spoken word has its own accent gradient")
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
    if A.template(tid)["mode"] == "kin":       # letters at their own top left corner: checked at the end
        continue
    if p is None:
        check(tid in ("chips",), "%s: placed by us" % tid)
        continue
    check(0 < p[1] < 1920 and 0 < p[0] <= 540, "%s: the caption sits inside the frame %s" % (tid, p))
    p = pos_of(A.build(W, tid, 1080, 1920, opts={"pos": "top"}))
    check(p is None or p[1] < 1920 * 0.35, "%s: the top position is near the top" % tid)

# 1.94.84 (owner: "the 2 and 3 line templates cannot be customized - remove
# them"): every template is ONE line; the removed ids still open (old projects)
_js = io.open(os.path.join(REPO, "panel", "js", "main.js"), encoding="utf-8").read()
check(all(A.template(t)["mode"] not in ("reels", "kinetic") and int(A.template(t).get("rows") or 1) < 2
          for t in A.template_ids()), "no template stacks its words on 2-3 lines")
check("STACKED_STYLES" not in _js, "the panel has no stacked group any more")
for old, new in A.TEMPLATE_ALIASES.items():
    check(old not in A.template_ids() and new in A.template_ids(), "%s is gone, %s takes its place" % (old, new))
    check(A.build(W, old, 1080, 1920) == A.build(W, new, 1080, 1920), "an old project with %s opens as %s" % (old, new))
    check(("'%s'" % old) not in _js.split("const TEMPLATE_LIST")[1].split("];")[0], "the panel does not list %s" % old)
check("TEMPLATE_ALIASES" in _js or "STYLE_ALIASES" in _js, "the panel maps an old saved look to its new one")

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

# ── one line: a long phrase is drawn smaller, never broken (1.94.84) ───────
TWO = [("የዚህ", 0.0, 0.4), ("ቪዲዮ", 0.4, 0.8), ("ትርጉም", 0.8, 1.2),
       ("በጣም", 1.2, 1.6), ("ጥሩ", 1.6, 2.0)]
LONGP = [("የምነግራችሁ", 0.0, 0.6), ("እጅግ", 0.6, 1.0), ("አስደናቂ", 1.0, 1.6), ("ሚስጥር", 1.6, 2.2), ("ነው", 2.2, 2.6)]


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


for tid in A.template_ids():
    if A.template(tid)["mode"] in ("arch", "word", "kin"):       # kin: its own one-line check at the end
        continue
    t = A.build(LONGP, tid, 1080, 1920, opts={"words": 5})
    check(len(rows_of(t)) == 1 and "\\N" not in t, "%s: a long phrase stays on one line (%s)" % (tid, sorted(rows_of(t))))
check("\\N" in A.build(LONGP, "boldpop", 1080, 1920, opts={"words": 5, "lines": 2}), "two lines only when the editor asks")

# the pill: a rounded box behind the spoken word only, its text in the pill colour
t = A.build(W, "creator", 1080, 1920)
ev = events(t)
check(not any(",B," in l for l in ev), "creator: no box behind the other words")
pills = [l for l in ev if ",C," in l]
check(len(pills) == len(W) and all("\\p1" in l for l in pills), "creator: one pill per spoken word (%d)" % len(pills))
kt = [l for l in ev if ",K," in l]
check(len(kt) == len(W), "creator: the spoken word is written in the pill's text colour")
check(any("Style: K," in l and A._ass_color(A.template("creator")["pill_text"], "") in l for l in t.splitlines()),
      "creator: the pill text has its own colour")
for l in kt:
    st, en = secs(l.split(",")[1]), secs(l.split(",")[2])
    pl = [x for x in pills if abs(secs(x.split(",")[1]) - st) < 0.02]
    check(pl and abs(secs(pl[0].split(",")[2]) - en) < 0.02, "creator: the word and its pill come and go together")

# arch: one position per line (a line has ONE \\pos - the old arch ran off the frame)
t = A.build(W, "arch", 1080, 1920)
arch = [l for l in events(t) if ",S," in l and BAND not in l]
check(arch and all(l.count("\\pos(") == 1 for l in arch), "arch: every word is its own line")
xs = [int(re.search(r"\\pos\((\d+),", l).group(1)) for l in arch]
check(min(xs) > 1080 * 0.08 and max(xs) < 1080 * 0.92, "arch: the curve stays inside the frame (%d-%d)" % (min(xs), max(xs)))

# the elite finish: a soft halo + soft shadow, never solid again after an entrance
t = A.build(W, "modern", 1080, 1920)
sl = [l for l in events(t) if ",S," in l and BAND not in l]
check(sl and all("\\3a&HFF&" in l and "\\yshad" in l for l in sl), "modern: the soft premium shadow is on every line, no stroke (1.95.90)")
check(not any("\\alpha&H00&" in l for l in sl), "modern: a word that appears keeps its halo soft")
own = A.build(W, "modern", 1080, 1920, opts={"outline": 0.1})
check(not any("\\3a&HFF&\\xshad0" in l or "\\bord1\\xshad0" in l for l in events(own)), "the editor's own outline wins over the finish")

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

# ── the glow and the motion pack ─────────────────────────────────────────
FOUR = [("ዛሬ", 0.2, 0.6), ("የምነግራችሁ", 0.6, 1.4), ("ሚስጥር", 1.4, 2.0), ("ነው", 2.0, 2.6)]
# the glow never shows its marks (1.66's Neon Glow drew a box and a number before the text)
for sid in ("neonglow", "hotpink", "flicker"):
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
_fl = A.build(FOUR, "boldpop", 1080, 1920, opts={"anim": "flicker"})
check("\\alpha&HD0&" in _fl or "\\1a&HD0&" in _fl, "flicker: it switches off and on")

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
        # the pill is really drawn (creator: a gold pill behind the spoken word)
        raw = frame("creator")
        gold = sum(1 for i in range(0, len(raw), 3)
                   if abs(raw[i] - 255) < 30 and abs(raw[i + 1] - 210) < 35 and abs(raw[i + 2] - 63) < 60)
        check(gold > 150, "creator: the pill is on the screen (%d pixels)" % gold)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
else:
    print("  skip  the drawing checks (no ffmpeg with libass)")

# ── 1.95.78 the Pro looks (owner: "too many styles, none perfect") ──────────
PRO = ["proclean", "probold", "prohighlight", "prokaraoke", "prooneword", "protv", "procinema", "progold"]
check(list(A.template_ids())[:8] == PRO, "the eight Pro looks are the first templates")
for tid in PRO:
    lk = A.template(tid)
    check(lk["outline_w"] <= 0.035, "%s: a thin edge, not a thick black stroke (owner's pick)" % tid)
    check(int(lk.get("rows") or 1) == 1, "%s: one line" % tid)
    check(lk["size_wide"] > 0, "%s: its own size on wide video" % tid)
NUM = [("እግዚአብሔር", 0.0, 0.5), ("ለሁላችንም", 0.5, 1.0), ("3", 1.0, 1.2), ("ጊዜ", 1.2, 1.5), ("እድል", 1.5, 1.8)]
for tid in ("probold", "boldpop"):
    for ws in (2, 3):
        caps = [re.sub(r"\{[^}]*\}", "", l.split(",", 9)[9]) for l in events(A.build(NUM, tid, 1080, 1920, opts={"words": ws}))]
        check(not any(c.strip().endswith("3") for c in caps) and any("3 ጊዜ" in c for c in caps),
              "%s, %d words: the number stays with its word (3 ጊዜ)" % (tid, ws))
check(A._tpl_rows(["ዛሬ", "ብዙ", "3", "ጊዜ"], A.FONTS["sansblack"], 120, A.template("probold"), 700)
      != [[0, 1, 2], [3]], "a line never ends on the number")
_lk = A.template("probold")
s_wide = A._tpl_size(_lk, 1920, 1080, A.options({}))[0]
s_same = A._tpl_size(dict(_lk, size_wide=0), 1920, 1080, A.options({}))[0]
check(s_wide > s_same * 1.25, "Bold on wide video gets its own, bigger size (%d vs %d)" % (s_wide, s_same))
check(A._tpl_size(_lk, 1080, 1920, A.options({}))[0] == A._tpl_size(dict(_lk, size_wide=0), 1080, 1920, A.options({}))[0],
      "the wide size does not change tall video")
check("\\fnLato Black" in A.build([("3 ጊዜ", 0.0, 1.0)], "probold", 1080, 1920),
      "numbers in the Black letters are drawn in Lato Black (as heavy as the letters)")
check(A.LATIN_PARTNER["Noto Sans Ethiopic"] == ("Lato", 1.0), "the regular weight keeps Lato")
check("'proclean', 'probold'" in _js and "const STUDIO_TOP_STYLES = PRO_LOOKS" in _js, "the panel shows the Pro looks first")
check(all(os.path.isfile(os.path.join(REPO, "panel", "img", "styles", t + ".jpg")) for t in PRO), "every Pro look has its picture")

# ── 1.95.80 the Pro looks in motion (checked frame by frame on real footage) ──
_k = A.build([("ዛሬ", 0.2, 0.55), ("ስለ", 0.55, 0.8), ("ህይወታችን", 0.8, 1.45)], "prokaraoke", 1080, 1920)
_ka = A._ass_color(A.template("prokaraoke")["accent"], "")
check(("\\1c%s&" % _ka) in _k and "\\2c&H00FFFFFF&" in _k,
      "karaoke: the said words fill in the accent, the coming words stay white (was the other way round)")
check(A.template("prohighlight")["anim"] not in ("pop", "zoom", "snap", "blurzoom"),
      "highlight: its pills and words enter as one piece (a scale grew every word around its own centre)")
_g = A._phrases([("ዛሬ", 0, 1), ("ስለ", 1, 2), ("ህይወታችን", 2, 3), ("እንነጋገራለን።", 3, 4)], 2)
check(all(g[-1][0] not in A._L_NO_END for g in _g[:-1]), "a caption never ends on ስለ / ለ / ወደ ...: %s" % [[w[0] for w in g] for g in _g])
_c = A._even_chunks([("ዛሬ", 0, 1), ("ስለ", 1, 2), ("ህይወታችን", 2, 3), ("እንነጋገራለን።", 3, 4)], 3)
check([w[0] for w in _c[0]] != ["ዛሬ", "ስለ"], "a long caption is not cut after ስለ: %s" % [[w[0] for w in g] for g in _c])

# ── the premium looks (every letter moves on its own curve; owner: "one line only") ──
KIN = [t for t in A.template_ids() if A.template(t)["mode"] == "kin"]
check(KIN == ["kvoice", "ksilk", "kgold", "kglide", "klight", "kpen", "kcarve", "kglass", "kpearl", "kember", "kcrystal", "krose", "kmended", "kdust", "kmercury", "kmirror", "kfrost", "ksmoke", "ksatin", "klamp", "kaurora", "ktitan", "ksunrise", "kmoon", "kamber", "kgarden", "kprism", "klagoon", "ksapphire", "kchampagne", "kwindow", "kvelvet", "kduo", "kheat", "kiris", "kink", "kpolar", "kgloss", "kbeam", "kjelly", "kstand", "kspin", "kflag", "kdrop", "krush", "ktwist", "kswirl", "kfan", "kripple", "kpour", "korbit", "kbrake", "kzip", "kfold", "kslice", "kreel", "kblock", "kswing", "kboard", "kretro", "kpunch", "kdots", "klines", "kkeys", "kglitch", "ksketch", "kstitch", "kpixel", "keclipse", "kstretch", "kfilament", "kdunes", "kcollage"] and len(set(A.template(t)["kin"] for t in KIN)) == 73, "seventy-three premium looks, each its own movement: %s" % KIN)
check([t for t in re.findall(r"'(\w+)'", _js[_js.index("const PRO_LOOKS"):].split("]")[0])][:len(KIN)] == KIN, "the panel offers them first")
check(all(os.path.isfile(os.path.join(REPO, "panel", "img", "styles", t + x)) for t in KIN for x in (".jpg", ".webp")), "each has its picture and its moving picture")
from kin_looks import LONG, MIXED, SAY  # noqa: E402,F401


# every look with every setting (kin_looks.py), side by side
def _look(tid):
    r = subprocess.run([sys.executable, os.path.join(REPO, "tools", "test", "kin_looks.py"), tid], capture_output=True, encoding="utf-8", errors="replace")
    return tid, r.returncode, r.stdout, r.stderr


with ThreadPoolExecutor(max(1, min(4, os.cpu_count() or 1))) as _pool:
    for _id, _code, _out, _err in _pool.map(_look, KIN):
        print(_out.rstrip("\n"))
        fails += _out.count("  FAIL  ")
        if _out.count("  ok    ") < 8 or (_code and "  FAIL  " not in _out):
            check(False, "%s: its checks ran to the end %s" % (_id, _err[-300:]))
_v = A.build(SAY[:3], "kvoice", 1080, 1920)
check("V350" in _v and "V800" in _v, "Voice: a word waits in thin letters and swells to heavy ones")
check(set(A.fonts_used(_v)) >= {"NotoSansEthiopic-V350.ttf", "NotoSansEthiopic-V800.ttf", "NotoSansEthiopic-SemiBold.ttf"}, "a render gets the weight steps it uses")
_a = A._ass_color("#FFDFA3", "").rstrip("&")
check(_a in A.build(MIXED, "kgold", 1080, 1920) and _a not in A.build([("ሲለው", 0, .5), ("የተለያየ", .5, 1.1), ("ነበር።", 1.1, 1.5)], "ksilk", 1080, 1920), "Key word: the number is gold; Silk stays white")
check(_a not in A.build([("ነገር", 0, .4), ("ግን", .4, .8)], "kgold", 1080, 1920), "Key word: nothing is gold when no word matters (ነገር ግን)")

# Gold light: metal in fine colour bands that meet exactly, a light that is gone before the caption is; one colour choice tints it all
_g = A.build(SAY[:3], "klight", 1080, 1920)
_b = sorted(set((int(a), int(b)) for a, b in re.findall(r"^Dialogue: [56],.*?\\clip\(0,(\d+),1080,(\d+)\)", _g, re.M)))
check(len(_b) >= 12 and all(p[1] == q[0] for p, q in zip(_b, _b[1:])), "Gold light: the colour bands meet, no gap and no overlap (%d)" % len(_b))
check([l for l in events(_g) if l.startswith("Dialogue: 7")] and not [l for l in events(A.build(SAY[:3], "klight", 1080, 1920, opts={"anim": "none"})) if l.startswith("Dialogue: 7")], "Gold light: a light passes; the plain entrance has none")
# Pen: every letter of the script is drawn from its own outline, and nothing of the line is left when it has filled
check(all(A._outline("Noto Sans Ethiopic V650", chr(c)) for c in list(range(0x1200, 0x1248)) + [0x12AD, 0x1303, 0x1325] + list(range(0x30, 0x3A)) + list(range(0x41, 0x5B))), "Pen: outlines for the Amharic letters, numbers and English")
_p = events(A.build(SAY, "kpen", 1080, 1920))
_ink = [l for l in _p if l.startswith("Dialogue: 6") and "\\p4" in l]
check(_ink and not [l for l in _p if l.startswith("Dialogue: 6") and "\\p4" not in l], "Pen: a line is drawn for every letter")
check("\\1a&HFF&" in "".join(l for l in events(A.build(SAY, "kpen", 1080, 1920, opts={"font": "menbere"})) if l.startswith("Dialogue: 6")), "Pen in another font: its hollow letters open instead")
_q = events(A.build([("ሰላም", 0.0, 0.3)], "kpen", 1080, 1920))
check(max(A._secs(l.split(",")[2]) for l in _q if l.startswith("Dialogue: 6")) <= max(A._secs(l.split(",")[2]) for l in _q if l.startswith("Dialogue: 5")), "Pen: a very short caption still ends filled")

# Carved and Glass: every letter has its lit sides, and together they cover the letter
_ar = lambda c: sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(c, c[1:] + c[:1])) / 2.0
_miss = []
for _c in list(range(0x1200, 0x1248)) + [0x12AD, 0x1303, 0x1325] + list(range(0x30, 0x3A)) + list(range(0x41, 0x5B)):
    _f, _o = A._facet("Noto Sans Ethiopic V700", chr(_c)), A._outline("Noto Sans Ethiopic V650", chr(_c))
    _s = _f and abs(sum(_ar(c) for _w, rs in _f[0] for c in rs))
    if not _f or not _f[1] or not 0.98 < _s / abs(sum(_ar(c) for c in _o)) < 1.2:      # V700 is a little heavier than V650
        _miss.append(chr(_c))
check(not _miss, "Carved, Glass: the lit sides cover every letter %s" % _miss[:5])
_c1, _c2 = A.build(SAY[:3], "kcarve", 1080, 1920), A.build(SAY[:3], "kcarve", 1080, 1920, opts={"font": "menbere"})
check("\\p4" in _c1 and "\\p4" not in _c2 and "\\clip(0," in _c2, "Carved in another font: polished metal bands instead")
_g1, _g2 = A.build(SAY[:3], "kglass", 1080, 1920), A.build(SAY[:3], "kglass", 1080, 1920, opts={"font": "menbere"})
check("\\p4" in _g1 and "\\p4" not in _g2 and "\\bord" in _g2, "Glass in another font: a bright line round the letters instead")
check([l for l in events(_g1) if l.startswith("Dialogue: 7") and l.endswith("}አስፈላጊ")] == [] and len([l for l in events(_g1) if l.startswith("Dialogue: 5") and A._secs(l.split(",")[1]) < 0.3]) == 3, "Glass: the whole line waits from the start")
check("\\clip(4,m" not in A.build(SAY, "kpearl", 1080, 1920), "Pearl: no slanted clips (they doubled the export time)")
for _id, _was in (("kpearl", "#FFD9E6"), ("kember", "#FF7A36"), ("kglass", "#D3E1F5"), ("kcarve", "#FFFFFF")):
    check(A.build(SAY[:3], _id, 1080, 1920) != A.build(SAY[:3], _id, 1080, 1920, opts={"color": "#33AAFF"}), "%s: the highlight colour is one choice" % _id)

# Crystal, Rose gold, Mended: the prepared pieces cover every letter
_miss = []
for _c in list(range(0x1200, 0x1248)) + [0x12AD, 0x1303, 0x1325] + list(range(0x30, 0x3A)) + list(range(0x41, 0x5B)):
    _m, _o = A._gem("Noto Sans Ethiopic V700", chr(_c)), A._facet("Noto Sans Ethiopic V700", chr(_c))
    _k = lambda rs: abs(sum(_ar([(r[i], r[i + 1]) for i in range(0, len(r), 2)]) for r in rs)) / 1e6
    _s = abs(sum(_ar(c) for _w, rs in _o[0] for c in rs))
    if not _m or not 0.98 < _k([r for g in _m[0] for r in g]) / _s < 1.12 or any(not 0.98 < _k([r for p in b[0] for r in p[2:]]) / _s < 1.02 for b in _m[2]) or not _s > _k(_m[1][0]) > _k(_m[1][3]):
        _miss.append(chr(_c))
check(not _miss, "Crystal, Rose gold, Mended: the pieces cover every letter %s" % _miss[:5])
for _id in ("kcrystal", "krose", "kmended"):
    _c1, _c2 = A.build(SAY[:3], _id, 1080, 1920), A.build(SAY[:3], _id, 1080, 1920, opts={"font": "menbere"})
    check("\\p4" in _c1 and "\\p4" not in _c2 and ("\\clip(0," in _c2 or "\\bord" in _c2), "%s in another font: its own simple finish" % _id)
    check("\\clip" not in _c1, "%s: no clips (slow)" % _id)
    check(_c1 != A.build(SAY[:3], _id, 1080, 1920, opts={"color": "#33AAFF"}), "%s: the highlight colour is one choice" % _id)
    check("\\move" not in A.build(SAY[:3], _id, 1080, 1920, opts={"anim": "none"}), "%s: without movement it just stands" % _id)

# Gold dust, Mercury, Mirror, Frost, Smoke: every letter has its pieces, and they stay in the letter
_miss = []
for _c in list(range(0x1200, 0x1248)) + [0x12AD, 0x1303, 0x1325] + list(range(0x30, 0x3A)) + list(range(0x41, 0x5B)):
    _w, _o = A._flow("Noto Sans Ethiopic V700", chr(_c)), A._facet("Noto Sans Ethiopic V700", chr(_c))
    _s = abs(sum(_ar(c) for _q, rs in _o[0] for c in rs))
    _pts = [p for _q, rs in _o[0] for c in rs for p in c]
    _x0, _x1 = min(p[0] for p in _pts) * 1000 - 20, max(p[0] for p in _pts) * 1000 + 20
    if (not _w or not 0.8 < _k([r for p in _w[2] for r in p[0]]) / _s < 1.02 or not 0.85 < _k(_w[1][-1][0]) / _s < 1.15 or sum(map(len, _w[0])) < 36 or sum(map(len, _w[3])) < 25
            or any(not _x0 <= g[v] <= _x1 for g in _w[0] for v in range(0, len(g), 3))):
        _miss.append(chr(_c))
check(not _miss, "Gold dust, Mercury, Mirror, Frost, Smoke: every letter has its pieces %s" % _miss[:5])
for _id in ("kdust", "kmercury", "kmirror", "kfrost", "ksmoke"):
    _c1, _c2 = A.build(SAY[:3], _id, 1080, 1920), A.build(SAY[:3], _id, 1080, 1920, opts={"font": "menbere"})
    check("\\p4" in _c1 and "\\p4" not in _c2 and ("\\clip(0," in _c2 or _id == "ksmoke"), "%s in another font: its own simple finish" % _id)
    check("\\clip" not in _c1, "%s: no clips (slow)" % _id)
    check(_c1 == A.build(SAY[:3], _id, 1080, 1920), "%s: the same every time (the preview is the export)" % _id)
    check(_c1 != A.build(SAY[:3], _id, 1080, 1920, opts={"color": "#33AAFF"}), "%s: the highlight colour is one choice" % _id)
    _n = A.build(SAY[:3], _id, 1080, 1920, opts={"anim": "none"})
    check("\\move" not in _n and "\\frz" not in _n, "%s: without movement it just stands" % _id)
    check(len(A.build(SAY, _id, 1080, 1920)) < 1500000, "%s: not a heavy script" % _id)
# Mercury: from the first drop to the settled metal there is never an empty moment
_m = {}
for _l in A.build(SAY[:3], "kmercury", 1080, 1920).split("\n"):
    _f = _l.split(",", 9)
    if re.match(r"Dialogue: (6|9),", _l) and "\\p4" in _l:
        _m.setdefault(round(float(re.search(r"\\pos\(([\d.]+)", _f[9]).group(1)) / 12), []).append((A._secs(_f[1]), A._secs(_f[2])))
check(_m and all(b[0] <= max(e for _s0, e in v[:k + 1]) + 0.001 for v in (sorted(x) for x in _m.values()) for k, b in enumerate(v[1:])), "Mercury: no gap between its moments")

# Satin, Lamp, Aurora, Titanium, Sunrise: soft light, only inside the letters
_miss = [chr(_c) for _c in list(range(0x1200, 0x1248)) + [0x12AD, 0x1303, 0x1325] + list(range(0x30, 0x3A)) + list(range(0x41, 0x5B))
         if not A._outline("Noto Sans Ethiopic V700", chr(_c)) or not 0.99 < abs(sum(_ar(r) for r in A._outline("Noto Sans Ethiopic V700", chr(_c))))
         / abs(sum(_ar(c) for _q, rs in A._facet("Noto Sans Ethiopic V700", chr(_c))[0] for c in rs)) < 1.01]
check(not _miss, "Satin, Lamp, Aurora, Titanium, Sunrise: every letter has its exact outline %s" % _miss[:5])
MOVING = ("kbeam", "kjelly", "kstand", "kspin", "kflag", "kdrop", "krush", "ktwist", "kswirl", "kfan", "kripple", "kpour", "korbit", "kbrake", "kzip", "kfold", "kslice", "kreel", "kblock", "kswing")
for _id in ("ksatin", "klamp", "kaurora", "ktitan", "ksunrise", "kmoon", "kamber", "kgarden", "kprism", "klagoon", "ksapphire", "kchampagne", "kwindow", "kvelvet", "kduo", "kheat", "kiris", "kink", "kpolar", "kgloss", "kbeam", "kjelly", "kstand", "kspin", "kflag", "kdrop", "krush", "ktwist", "kswirl", "kfan", "kripple", "kpour", "korbit", "kbrake", "kzip", "kfold", "kslice", "kreel", "kblock", "kswing"):
    _c1, _c2 = A.build(SAY[:3], _id, 1080, 1920), A.build(SAY[:3], _id, 1080, 1920, opts={"font": "menbere"})
    _in = [l for l in _c1.split("\n") if re.match(r"Dialogue: [6-9],", l) and "\\p4" in l]
    if _id in MOVING:                                      # the letters move, a clip would not go with them: each light is a piece of its own letter
        _box, _out = {}, []
        for l in _c1.split("\n"):
            _at = re.search(r"\\pos\(([^)]*)\).*\\p4\}(.*)", l)
            if not _at or "\\clip(" in l:
                continue
            _xy = [int(v) / 8.0 for v in re.findall(r"-?\d+", _at.group(2))]
            _b = (min(_xy[::2]), min(_xy[1::2]), max(_xy[::2]), max(_xy[1::2]))
            if l.startswith("Dialogue: 5,"):               # the letter's face
                _o = _box.get(_at.group(1), _b)
                _box[_at.group(1)] = (min(_o[0], _b[0]), min(_o[1], _b[1]), max(_o[2], _b[2]), max(_o[3], _b[3]))
            elif re.match(r"Dialogue: [6-9],", l):
                _out.append((_at.group(1), _b, max([0.0] + [float(v) for v in re.findall(r"\\blur([\d.]+)", l)])))
        check(len(_box) >= 6 and len(_out) > 12 and all(k in _box and _b[0] >= _box[k][0] - 1 and _b[1] >= _box[k][1] - 1 and _b[2] <= _box[k][2] + 1
                                                       and _b[3] <= _box[k][3] + 1 and _soft <= 2.5 for k, _b, _soft in _out), "%s: the light stays inside the letters while they move" % _id)
        _in = [l for l in _in if "\\clip(" in l]
        check((len(_in) > 0 or _id in ("kflag", "kfan")) and all("\\clip(4,m " in l for l in _in), "%s: what passes over the word is cut out by it" % _id)
    else:
        check(len(_in) > 12 and all("\\clip(4,m " in l for l in _in), "%s: the light stays inside the letters" % _id)
    check("\\p4" not in _c2 and ("\\clip(0," in _c2 or _id == "klamp"), "%s in another font: its own simple finish" % _id)
    check(_c1 == A.build(SAY[:3], _id, 1080, 1920), "%s: the same every time (the preview is the export)" % _id)
    if _id != "ktitan":
        check(_c1 != A.build(SAY[:3], _id, 1080, 1920, opts={"color": "#33AAFF"}), "%s: the highlight colour is one choice" % _id)
    _n = A.build(SAY[:3], _id, 1080, 1920, opts={"anim": "none"})
    check(not any(x in _n for x in ("\\move", "\\frz", "\\fry", "\\frx", "\\fax", "\\fay", "\\org")), "%s: without movement it just stands" % _id)
    check(len(A.build(SAY, _id, 1080, 1920)) < (2500000 if _id in MOVING[5:] else 1500000), "%s: not a heavy script" % _id)      # (the last fifteen bend: drawn step by step while they form)

# a change over time ends at the first closing bracket: what stands behind a clip in it would jump, not move (Stretch: a letter in two colours; one step of 255 in Key word does not show)
for _id in A.TEMPLATES:
    check(not re.search(r"\\t\([^()]*\([^()]*\)(?!\\1a&H0[01]&\))[^()]+\)", A.build(SAY[:3], _id, 1080, 1920)), "%s: nothing stands behind a clip in a change" % _id)

# the looks in flat colours (1.95.141, 1.95.143, 1.95.147): letters built of something else
FLAT = ("kboard", "kretro", "kpunch", "kdots", "klines", "kkeys", "kglitch", "ksketch", "kstitch", "kpixel", "keclipse", "kstretch", "kfilament", "kdunes", "kcollage")
for _id in FLAT:
    _c1, _n = A.build(SAY[:3], _id, 1080, 1920), A.build(SAY[:3], _id, 1080, 1920, opts={"anim": "none"})
    check(_c1 == A.build(SAY[:3], _id, 1080, 1920), "%s: the same every time (the preview is the export)" % _id)
    check(_c1 != A.build(SAY[:3], _id, 1080, 1920, opts={"color": "#33AAFF"}), "%s: the highlight colour is one choice" % _id)
    check(not any(x in _n for x in ("\\move", "\\frz", "\\fscy", "\\org")), "%s: without movement it just stands" % _id)
    check(len(A.build(SAY, _id, 1080, 1920).encode("utf-8")) < 600000, "%s: not a heavy script" % _id)
    check(all(_id in ("kpunch", "kdots", "ksketch") or "\\1a" not in l for l in events(_c1)), "%s: flat colour, nothing half there" % _id)
_abc = list(range(0x1200, 0x1248)) + [0x12AD, 0x1303, 0x1325] + list(range(0x30, 0x3A)) + list(range(0x41, 0x5B))
for _nm, _fn in (("Stitch: threads", lambda c: len(A._threads(A._VOICE_FAM[700], c) or ()) >= 8), ("Stitch: hem", lambda c: len(A._hem(A._VOICE_FAM[700], c)) >= 10),
                 ("Pixel: squares", lambda c: len(A._squares(A._VOICE_FAM[700], c, 0.031) or ()) >= 40), ("Sketch: line", lambda c: bool(A._drawn_line(A._VOICE_FAM[700], c, 0)))):
    _bad = [chr(_c) for _c in _abc if not _fn(chr(_c))]
    check(not _bad, "%s for every letter %s" % (_nm, _bad[:5]))
check(A._joined([(2, 0), (0, 0), (1, 0), (4, 0), (0, 1)]) == [[0, 3, 0], [4, 5, 0], [0, 1, 1]], "Pixel: neighbours in a row are one bar")
check(A._spans_at([[(0, 0), (4, 0), (4, 4), (0, 4)], [(1, 1), (1, 3), (3, 3), (3, 1)]], 2) == [(0, 1), (3, 4)], "a hole stays a hole")
_miss = [chr(_c) for _c in list(range(0x1200, 0x1248)) + [0x12AD, 0x1303, 0x1325] + list(range(0x30, 0x3A)) + list(range(0x41, 0x5B)) if len(A._dots("Noto Sans Ethiopic V800", chr(_c)) or ()) < 20]
check(not _miss, "Dots: every letter has its dots %s" % _miss[:5])
check(A._family("ስ", 3) == ["ሳ", "ሴ", "ስ"] or A._family("ስ", 3) == ["ሲ", "ሳ", "ሴ"], "Board: a letter flips through its own family: %s" % A._family("ስ", 3))
check(A._family("ሰ", 2) == ["ስ", "ሶ"] and A._family("5", 2) == ["5", "5"], "Board: round the end of the family; a number has none")
_bad = [chr(_c) for _c in _abc if not A._wire(A._VOICE_FAM[800], chr(_c)) or not A._outline(A._VOICE_FAM[800], chr(_c))]
check(not _bad, "Filament and Dunes: every letter has its wire and its outline %s" % _bad[:5])
_e = events(A.build(SAY[:3], "keclipse", 1080, 1920, opts={"lines": 2}))
_d = [(A._secs(l.split(",")[1]), A._secs(l.split(",")[2])) for l in _e if l.startswith("Dialogue: 4")]
check(_d and all(abs(a[1] - b[0]) < 0.001 or b[0] <= a[1] for a, b in zip(_d, _d[1:])), "Eclipse: the disc is never away between two words")
check(all("\\clip(4," in l for l in _e if l.startswith("Dialogue: 5")), "Eclipse: the turned colours show inside the disc only")
_s = A._exact_layer("x", 1080, 1920, A.build(SAY[:3], "kstretch", 1080, 1920))
_m = re.search(r"crop=\d+:(\d+):0:(\d+)", " ".join(_s))
check(_m and int(_m.group(1)) < 1000, "Stretch: only the strip it reaches is drawn (%s)" % (_m and _m.group(1)))
_b = [l for l in events(A.build(MIXED, "kboard", 1080, 1920)) if l.endswith("}5,000")]
check(not _b, "Board: every figure of a number has its own flap")
_p = [l for l in events(A.build(SAY[:3], "kpunch", 1080, 1920)) if l.startswith("Dialogue: 6") and "\\p4" in l]
check(max(len(l) for l in _p) > 600 and max(len(l) for l in events(A.build(SAY[:3], "kpunch", 1080, 1920, opts={"font": "menbere"})) if l.startswith("Dialogue: 6")) < 300, "Punch: the letters are holes in the strip; in another font they are printed on it")

check([[w[0] for w in p] for p in A._kin_phrases([("መንገዱ", 0, .4), ("ግን", .42, .6), ("አልጋ", .62, .8), ("በአልጋ", .82, 1.0), ("አልነበረም።", 1.02, 1.6)], 3, {"lines": 1})][-1][:2] == ["አልጋ", "በአልጋ"], "a doubled word (አልጋ በአልጋ) stays on one caption")
# 1.95.146 (owner: "when the user makes 2 words or 2 lines it does not work"): the
# choice works in every kind of look, also with captions of one word each
_T12 = [(w, round(.4 + i * .4, 3), round(.78 + i * .4, 3)) for i, w in enumerate("ዛሬ ስለ ቪዲዮ ስራ እንነጋገራለን ሰላም ለሁላችሁም እንኳን ደህና መጣችሁ ወደ ቻናላችን".split())]


def _on_screen(style, per, opts):
    """Words on each clip, and the rows each clip is drawn on (looks that move by letter)."""
    A._CUE_ENDS = frozenset(_T12[min(i + per, 12) - 1][2] for i in range(0, 12, per))
    A._CUE_SIG, A._SPAN_LOG = A._words_sig(_T12), []
    rows, real = [], A._kin_rows
    A._kin_rows = lambda *a, **k: (lambda r: (rows.append(len(r)), r)[1])(real(*a, **k))
    try:
        A.build(_T12, style, 1080, 1920, opts=opts)
        return [sum(1 for w in _T12 if a - .01 <= w[1] < b - .01) for a, b in A._SPAN_LOG], rows
    finally:
        A._kin_rows, A._SPAN_LOG, A._CUE_ENDS, A._CUE_SIG = real, None, frozenset(), None


for _id in ("kgold", "kglide", "kpunch", "prooneword", "probold", "protv"):
    check(_on_screen(_id, 1, {"words": 2})[0] == [2] * 6, "%s: 2 words, made with one word each" % _id)
    check(_on_screen(_id, 1, {"words": 3})[0] == [3] * 4, "%s: 3 words, made with one word each" % _id)
    check(max(_on_screen(_id, 3, {"words": 2})[0]) == 2, "%s: 2 words, made with three words each" % _id)
    check(min(_on_screen(_id, 1, {"lines": 2})[0]) >= 2, "%s: 2 lines have words for both" % _id)
    check(_on_screen(_id, 1, {"words": 1})[0] == [1] * 12, "%s: 1 word" % _id)
for _id in ("kgold", "ksilk", "kpunch"):
    for _per in (1, 2, 3, 5):
        for _o in ({"lines": 2}, {"lines": 2, "words": 2}):
            _g, _r = _on_screen(_id, _per, _o)
            check(len(_r) == len(_g) and set(_r) == {2}, "%s: two lines are two rows (%d words per caption, %s): %s" % (_id, _per, _o, _r))
check(_on_screen("kgold", 1, {})[0] == [1] * 12 and _on_screen("kgold", 3, {})[0] == [3] * 4, "nothing chosen: as before")
check(A.build(_T12[4:8], "prooneword", 1080, 1920, opts={"lines": 2}).count("\\N") >= 2, "One word on two lines: a word on each")
check(len(A._kin_rows(["ሰኔ", "30"], [100, 60], 20, 900, 2)) == 1, "a date is not cut in two rows")

# the layer Premiere gets shows what the preview shows (alpha=1 alone: grey white, half the shadow, a dark rim)
_ff = os.environ.get("AMH_FFMPEG") or ""
if os.path.isfile(_ff):
    import subprocess
    import tempfile
    for _id in ("ksilk", "klight", "kpen", "kcarve", "kglass", "kpearl", "kember", "kcrystal", "krose", "kmended", "kdust", "kmercury", "kmirror", "kfrost", "ksmoke", "ksatin", "klamp", "kaurora", "ktitan", "ksunrise", "kmoon", "kamber", "kgarden", "kprism", "klagoon", "ksapphire", "kchampagne", "kwindow", "kvelvet", "kduo", "kheat", "kiris", "kink", "kpolar", "kgloss", "kbeam", "kjelly", "kstand", "kspin", "kflag", "kdrop", "krush", "ktwist", "kswirl", "kfan", "kripple", "kpour", "korbit", "kbrake", "kzip", "kfold", "kslice", "kreel", "kblock", "kswing", "kboard", "kretro", "kpunch", "kdots", "klines", "kkeys", "kglitch", "ksketch", "kstitch", "kpixel", "keclipse", "kstretch", "kfilament", "kdunes", "kcollage"):
        _keep, _last = A.build, []
        A.build = lambda *a, **k: (_last.append(_keep(*a, **k)), _last[-1])[1]
        with tempfile.TemporaryDirectory() as _t:
            _o = os.path.join(_t, "o.mov")
            try:
                A.render({"cues": [("ሶስት ልጆች ነበሩት", 0.5, 2.5)], "style": _id, "width": 540, "height": 960, "fps": 30, "ffmpeg": _ff,
                          "fonts": os.path.join(REPO, "tools", "fonts"), "out": _o})
            finally:
                A.build = _keep
            with open(os.path.join(_t, "c.ass"), "w", encoding="utf-8") as fh:
                fh.write(_last[-1].replace("[Script Info]\n", "[Script Info]\nYCbCr Matrix: None\n", 1))
            shutil.copytree(os.path.join(REPO, "tools", "fonts"), os.path.join(_t, "fonts"), ignore=shutil.ignore_patterns("*.py", "*.txt", "*.json"))
            grab = lambda args: subprocess.run([_ff, "-v", "error"] + args + ["-f", "rawvideo", "-"], cwd=_t, capture_output=True).stdout
            _l = grab(["-i", _o, "-vf", "select=eq(n\\,45)", "-frames:v", "1", "-pix_fmt", "rgba"])
            _v = grab(["-f", "lavfi", "-i", "color=c=0xC8783C:s=540x960:r=30:d=3,format=gbrp", "-vf", "settb=AVTB,setpts=(N+0.495)/30/TB,subtitles=c.ass:fontsdir=fonts,select=eq(n\\,45)",
                       "-frames:v", "1", "-pix_fmt", "rgb24"])
            _n = 540 * 960
            _bad = max((abs(_l[4 * i + c] * _l[4 * i + 3] / 255.0 + _v[c] * (1 - _l[4 * i + 3] / 255.0) - _v[3 * i + c]) for i in range(_n) if _l[4 * i + 3] for c in (0, 1, 2)), default=255)
            check(len(_v) == 3 * _n and _bad < 6, "%s: Premiere's layer over a picture = the preview, to the pixel (worst difference %.1f of 255)" % (_id, _bad))
    # 1.95.139: and nothing of a letter's way in is cut off: the layer keeps only a strip of the picture (Rush, Beam, Drop, Jelly lost their tops in Premiere)
    from concurrent.futures import ThreadPoolExecutor

    def _outside(job):
        _id, _w, _h, _s = job
        _m = re.search(r"crop=\d+:(\d+):0:(\d+)", " ".join(A._exact_layer("x", _w, _h, _s)))
        _y0, _y1 = (int(_m.group(2)), int(_m.group(2)) + int(_m.group(1))) if _m else (0, _h)
        with tempfile.TemporaryDirectory() as _t:
            with open(os.path.join(_t, "c.ass"), "w", encoding="utf-8") as fh:
                fh.write(_s)
            os.makedirs(os.path.join(_t, "fonts"))
            for _n in A.fonts_used(_s) or []:
                shutil.copy(os.path.join(REPO, "tools", "fonts", _n), os.path.join(_t, "fonts"))
            _sw, _sh = _w // 3, _h // 3
            _p = subprocess.run([_ff, "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=%dx%d:r=30:d=2.4" % (_sw, _sh), "-vf",
                                 "format=gbrp,subtitles=c.ass:fontsdir=fonts,format=gray", "-f", "rawvideo", "-"], cwd=_t, capture_output=True).stdout
        _rows = [y for y in range(_sh) if any(max(_p[f + y * _sw:f + (y + 1) * _sw]) > 10 for f in range(0, len(_p), _sw * _sh))]
        return _id, _w, (max(0, _y0 - 3 * _rows[0], 3 * _rows[-1] + 3 - _y1) if _rows else 999)
    _kin = [i for i, t in A.TEMPLATES.items() if t.get("look", {}).get("mode") == "kin"]
    with ThreadPoolExecutor(4) as _pool:
        _far = [r for r in _pool.map(_outside, [(i, w, h, A.build(SAY, i, w, h)) for i in _kin for w, h in ((1080, 1920), (1920, 1080))]) if r[2] > 4]
    check(len(_kin) >= 53 and not _far, "Premiere's layer holds the whole way in of every look (cut: %s)" % _far)
else:
    print("  (skipped: no ffmpeg - the Premiere layer against the preview)")

print("ALL PASS" if not fails else "FAILURES: %d" % fails)
sys.exit(1 if fails else 0)
