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
check(KIN == ["kvoice", "ksilk", "kgold", "kglide", "klight", "kpen", "kcarve", "kglass", "kpearl", "kember", "kcrystal", "krose", "kmended"] and len(set(A.template(t)["kin"] for t in KIN)) == 13, "thirteen premium looks, each its own movement: %s" % KIN)
check(all("'%s'" % t in _js[_js.index("const PRO_LOOKS"):][:200] for t in KIN), "the panel offers them first")
check(all(os.path.isfile(os.path.join(REPO, "panel", "img", "styles", t + x)) for t in KIN for x in (".jpg", ".webp")), "each has its picture and its moving picture")
SAY = [("ዛሬ", .1, .42), ("ስለ", .42, .68), ("ህይወታችን", .68, 1.3), ("በጣም", 1.42, 1.75), ("አስፈላጊ", 1.75, 2.3), ("ነገር", 2.3, 2.62), ("እነግራችኋለሁ።", 2.62, 3.4),
       ("በ2", 3.6, 3.95), ("ዓመት", 3.95, 4.3), ("ውስጥ", 4.3, 4.6), ("ስኬታማ", 4.6, 5.1), ("ትሆናላችሁ!", 5.1, 5.8)]
LONG = [("ስለሚያስፈልጋቸውና", 0, .8), ("እንደሚያስተዋውቋቸው", .8, 1.6), ("እየተንቀሳቀሱባቸው", 1.6, 2.4), ("ኢንተርናሽናል", 2.4, 3.0)]
MIXED = [("በ2026", 0, .5), ("TikTok", .5, 1), ("ላይ", 1, 1.3), ("5,000", 1.4, 1.9), ("ብር", 1.9, 2.2)]


def _kpieces(script, layer=5):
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


_strip = lambda t: re.sub("[\u1361-\u1364.,\\s]", "", t)
for tid in KIN:
    bad = []
    for W, H in ((1080, 1920), (1920, 1080), (1080, 1080)):
        for ws in (SAY, LONG, MIXED, [("ሰላም", 0.0, 0.2)]):
            for op in ({}, {"words": 1}, {"words": 5}, {"lines": 2}, {"pos": "top"}, {"pos": "middle"}, {"y": 0.5}, {"size": 1.8}, {"anim": "fade"},
                       {"anim": "none"}, {"font": "menbere"}, {"outline": 0.1, "shadow": 0}):
                sc = A.build(ws, tid, W, H, opts=op)
                got = _kpieces(sc)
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
    one = sorted((g[0], g[1]) for g in p_ if g[2] == ("ህይወታችን" if tid in ("klight", "kglass", "kpearl", "kember") else "ህ"))   # in these a word moves as one piece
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
    if tid == "kmended":                                   # ... and so do the porcelain pieces: a whole letter follows them
        mid = lambda sc: sorted(set((g[2], round(g[3]), round(g[5])) for g in _kpieces(sc) if g[0] < 1.2))
    check(mid(solo) and mid(solo) == mid(A.build([(w, a - .1, b - .1) for w, a, b in SAY], tid, 1080, 1920)), "%s: a caption alone (its own clip in Premiere) sits as it does in the whole video" % tid)
    # calm: no thick edge, a soft shadow that never re-blurs while it moves (it stands on whole steps)
    check(("\\bord" not in solo or tid == "kpen") and all("\\move" not in l for l in events(solo) if l[10] in "01"), "%s: shadow only, and quick to draw" % tid)
    check(len(events(A.build(SAY, tid, 1080, 1920))) < (2600 if tid == "klight" else 2000), "%s: a light script (%d lines for 6 s)" % (tid, len(events(A.build(SAY, tid, 1080, 1920)))))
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

check([[w[0] for w in p] for p in A._kin_phrases([("መንገዱ", 0, .4), ("ግን", .42, .6), ("አልጋ", .62, .8), ("በአልጋ", .82, 1.0), ("አልነበረም።", 1.02, 1.6)], 3, {"lines": 1})][-1][:2] == ["አልጋ", "በአልጋ"], "a doubled word (አልጋ በአልጋ) stays on one caption")

# the layer Premiere gets shows what the preview shows (alpha=1 alone: grey white, half the shadow, a dark rim)
_ff = os.environ.get("AMH_FFMPEG") or ""
if os.path.isfile(_ff):
    import subprocess
    import tempfile
    for _id in ("ksilk", "klight", "kpen", "kcarve", "kglass", "kpearl", "kember", "kcrystal", "krose", "kmended"):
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
            _v = grab(["-f", "lavfi", "-i", "color=c=0xC8783C:s=540x960:r=30:d=3,format=gbrp", "-vf", "subtitles=c.ass:fontsdir=fonts,select=eq(n\\,45)",
                       "-frames:v", "1", "-pix_fmt", "rgb24"])
            _n = 540 * 960
            _bad = max((abs(_l[4 * i + c] * _l[4 * i + 3] / 255.0 + _v[c] * (1 - _l[4 * i + 3] / 255.0) - _v[3 * i + c]) for i in range(_n) if _l[4 * i + 3] for c in (0, 1, 2)), default=255)
            check(len(_v) == 3 * _n and _bad < 6, "%s: Premiere's layer over a picture = the preview, to the pixel (worst difference %.1f of 255)" % (_id, _bad))
else:
    print("  (skipped: no ffmpeg - the Premiere layer against the preview)")

print("ALL PASS" if not fails else "FAILURES: %d" % fails)
sys.exit(1 if fails else 0)
