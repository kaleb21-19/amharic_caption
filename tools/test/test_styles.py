"""Caption styles (1.11): every style builds a valid script; the smoothness
rules hold; words get times from multi-word captions; caption text cannot
inject ASS commands; and (when a real ffmpeg with libass is around) a
transparent layer and a burned-in MP4 are really drawn.

  python tools/test/test_styles.py
"""
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, REPO)
import amh_styles as A  # noqa: E402

fails = 0


def check(cond, msg):
    global fails
    print(("  ok    " if cond else "  FAIL  ") + msg)
    if not cond:
        fails += 1
        if os.environ.get("GITHUB_ACTIONS"):    # readable on the run's page without signing in
            print("::error title=test_styles::" + str(msg).replace("%", "%25").replace("\n", "%0A")[:900], flush=True)


W = [("ሰላም", 0.0, 0.4), ("እንዴት", 0.5, 0.9), ("ነህ", 1.0, 1.3), ("ዛሬ", 1.5, 1.8), ("ደህና", 4.0, 4.4)]
TS = re.compile(r"^Dialogue: \d+,(\d+:\d\d:\d\d\.\d\d),(\d+:\d\d:\d\d\.\d\d),")


def secs(t):
    h, m, s = t.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


for st in A.STYLES:
    for (w, h) in ((1080, 1920), (1920, 1080)):
        t = A.build(W, st, w, h)
        ev = [l for l in t.splitlines() if l.startswith("Dialogue")]
        ok = bool(ev) and all(TS.match(l) and secs(TS.match(l).group(2)) > secs(TS.match(l).group(1)) for l in ev)
        ok = ok and ("PlayResX: %d" % w) in t and "Style: S," in t
        # every word appears, and the text never goes past the last word by more than the hold
        plain = re.sub(r"\{[^}]*\}", "", t)
        ok = ok and all(word in plain for word, _, _ in W)
        ok = ok and max(secs(TS.match(l).group(2)) for l in ev) <= 4.4 + 0.5
        check(ok, "%s %dx%d: valid events, every word, sane times" % (st, w, h))

# smoothness: no fade between back-to-back lines (same layer)
for st in A.STYLES:
    ev = [l for l in A.build(W, st, 1080, 1920).splitlines() if l.startswith("Dialogue")]
    bad = 0
    for l in ev:
        m = re.search(r"\\fad\((\d+),(\d+)\)", l)
        if not m:
            continue
        lay = l.split(",")[0]
        a, b = TS.match(l).group(1), TS.match(l).group(2)
        if int(m.group(2)) and any(x.split(",")[0] == lay and TS.match(x).group(1) == b for x in ev):
            bad += 1
        if int(m.group(1)) and any(x.split(",")[0] == lay and TS.match(x).group(2) == a for x in ev):
            bad += 1
    check(bad == 0, "%s: no fade between back-to-back captions" % st)

# the spoken word never changes size inside a line (that pushed the others)
for st in ("karaoke", "highlight", "bold", "podcast"):
    t = A.build(W, st, 1080, 1920)
    inline = [l for l in t.splitlines() if l.startswith("Dialogue") and re.search(r"\}[^{]+\{[^}]*\\fsc", l)]
    check(not inline, "%s: no in-line size change" % st)

# times from multi-word captions, by letters; edits keep the cue's time
ws = A.words_from_cues([("ሰላም እንዴት ነህ", 1.0, 2.2), ("ደህና", 3.0, 3.5), ("", 4, 5), ("x", 6, 6)])
check([w[0] for w in ws] == ["ሰላም", "እንዴት", "ነህ", "ደህና"], "words split from a 3-word caption; empty/zero-length dropped")
check(abs(ws[0][1] - 1.0) < 1e-9 and abs(ws[2][2] - 2.2) < 1e-9 and ws[0][2] < ws[1][1] + 1e-9, "word times cover the caption in order")

# caption text cannot inject ASS commands
t = A.build([("{\\pos(0,0)}hack\\N", 0, 1)], "clean", 1080, 1920)
check("\\pos(0,0)" not in t and "{\\pos" not in t, "caption text with { } \\ is neutralised")

# plan: the overlay covers only the captions
t0, dur, sw = A.plan([("ሰላም", 10.0, 10.5), ("ነህ", 12.0, 12.4)])
check(abs(t0 - 9.75) < 1e-9 and abs(dur - (12.4 - 9.75 + 0.6)) < 1e-9 and abs(sw[0][1] - 0.25) < 1e-9,
      "overlay starts just before the first caption and ends just after the last")

# customize options (1.12)
t0 = A.build(W, "karaoke", 1080, 1920)
check(A.build(W, "karaoke", 1080, 1920, opts={}) == t0 and A.build(W, "karaoke", 1080, 1920, opts=None) == t0,
      "no options = exactly the style as before")
t = A.build(W, "karaoke", 1080, 1920, opts={"color": "#FF3B30", "text": "#000000"})
check("&H00303BFF" in t and A.YELLOW not in t and "&H00000000," in t, "highlight and text colours applied")
sz = lambda tt: float([l for l in tt.splitlines() if l.startswith("Style:")][0].split(",")[2])
check(abs(sz(A.build(W, "bold", 1080, 1920, opts={"size": "xl"})) / sz(A.build(W, "bold", 1080, 1920)) - 1.45) < 0.02, "size XL = 1.45x")
st = lambda tt: [l for l in tt.splitlines() if l.startswith("Style:")][0].split(",")
check(st(A.build(W, "pop", 1080, 1920, opts={"pos": "top"}))[18] == "8", "top position")
check(st(A.build(W, "pop", 1080, 1920, opts={"pos": "middle"}))[18] == "5", "middle position")
check(int(st(A.build(W, "pop", 1080, 1920, opts={"pos": "safe"}))[21]) >= 0.29 * 1920, "TikTok-safe keeps clear of the bottom 30%")
check("\pos(540,960)" in A.build(W, "word", 1080, 1920, opts={"pos": "middle"}), "the one-word style moves too")
ev = lambda tt: len([l for l in tt.splitlines() if l.startswith("Dialogue")])
check(ev(A.build(W, "pop", 1080, 1920, opts={"words": 1})) == 5 and ev(A.build(W, "pop", 1080, 1920, opts={"words": 5})) == 2,
      "words per line")
check(st(A.build(W, "karaoke", 1080, 1920, opts={"box": True}))[15] == "3" and
      st(A.build(W, "neon", 1080, 1920, opts={"box": True}))[15] == "1", "box on (not for styles that are their own box/glow)")

# 1.40 animation pack: letters typed / waved one by one, never inside the ★ marks
tw = A.build(W, "bold", 1080, 1920, opts={"anim": "typewriter"})
first = [l for l in tw.splitlines() if l.startswith("Dialogue")][0]
check(first.count("a&HFF&") >= 3 and "\\t(" in first, "typewriter: letters appear one by one")
wv = A.build(W, "karaoke", 1080, 1920, opts={"anim": "wave"})
check(all(l.count("{") == l.count("}") for l in wv.splitlines() if l.startswith("Dialogue")) and "\\fscy35" in wv, "wave: every letter rises")
for an in ("slidecolor", "shake", "glow", "blurzoom"):
    tt = A.build(W, "neon", 1080, 1920, opts={"anim": an})
    check("%s" not in tt and chr(5) not in tt, an + ": a clean script")

o = A.options({"color": "red", "size": "huge", "pos": "left", "words": 9, "box": 1, "y": "x"})
check(o == {"color": None, "text": None, "size": "m", "k": 1.0, "y": None, "pos": "bottom", "words": 0, "box": True,
            "font": "sans", "anim": "auto", "emph": "auto", "lines": 1, "outline": None, "outline_col": None, "shadow": None, "box_col": None, "box_a": None, "box_r": None}, "bad options fall back safely")
# 1.94.40 Outline & shadow, Box: templates through their look, older styles on their style line
ob = A.options({"outline": 0.5, "outline_col": "#ff0000", "shadow": -1, "box_col": "nope", "box_a": 3, "box_r": 0.2})
check([ob["outline"], ob["outline_col"], ob["shadow"], ob["box_col"], ob["box_a"], ob["box_r"]] == [0.15, "#FF0000", 0.0, None, 1.0, 0.2],
      "outline / shadow / box options are clamped and cleaned")
lk = A._look_overrides(A.template("modern"), A.options({"outline": 0.1, "outline_col": "#FF0000", "shadow": 0.05}))
check(lk["outline_w"] == 0.1 and lk["outline"] == "#FF0000" and lk["shadow_w"] == 0.05, "a template takes the editor's outline and shadow")
gl = A.template("glass")
lk2 = A._look_overrides(gl, A.options({"box_col": "#FFE500", "box_a": 0.4, "box_r": 0.3}))
check(lk2["box"] == "#FFE500" and lk2["box_a"] == 0.4 and lk2["box_r"] == 0.3, "a template's own box takes colour, opacity, roundness")
check(A._look_overrides(A.template("modern"), A.options({"box_col": "#FFE500"})).get("box") == A.template("modern").get("box"),
      "a box colour alone does not switch a box on")
sb = A.build([(u"\u1230\u120b\u121d", 0.0, 1.0)], "bold", 1280, 720, opts={"outline": 0.1, "outline_col": "#FF0000", "shadow": 0})
stl = [l for l in sb.splitlines() if l.startswith("Style: S,")][0].split(",")
check(stl[5] == "&H000000FF" and float(stl[17]) == 0.0 and float(stl[16]) > 0, "an older style: outline colour, width and no shadow on its style line")
bb = A.build([(u"\u1230\u120b\u121d", 0.0, 1.0)], "bold", 1280, 720, opts={"box": True, "box_col": "#FFFFFF", "box_a": 0.5})
st2 = [l for l in bb.splitlines() if l.startswith("Style: S,")][0].split(",")
check(st2[15] == "3" and st2[5] == "&H80FFFFFF", "an older style's box: the colour and opacity chosen")
# 1.32: the Size slider's number and a dragged height
check(A.options({"size": 1.3})["k"] == 1.3 and A.options({"size": 9})["k"] == 1.8 and A.options({"size": True})["k"] == 1.0
      and A.options({"size": "xl"})["k"] == 1.45, "size: a number 0.6-1.8, or S/M/L/XL")
check(A.options({"y": 0.5})["y"] == 0.5 and A.options({"y": 5})["y"] == 0.97 and A.options({"y": None})["y"] is None, "height kept inside the frame")
bh = lambda t: float([l for l in t.splitlines() if l.startswith("; amh-bottom:")][0].split(":")[1])
for sname in A.STYLES:
    t = A.build(W, sname, 1080, 1920, opts={"y": 0.42})
    ok = abs(bh(t) - 0.42) < 1e-6
    for l in t.splitlines():
        if l.startswith("Style: "):
            f = l[7:].split(",")
            ok = ok and f[18] == "2" and f[21] == str(round(1920 * 0.58))
    check(ok, "%s: a dragged height puts the bottom edge there" % sname)
check(0.7 < bh(A.build(W, "karaoke", 1080, 1920)) < 0.8, "the script says where the caption sits (bottom)")
big = A.build(W, "karaoke", 1080, 1920, opts={"size": 1.5})
small = A.build(W, "karaoke", 1080, 1920, opts={"size": 0.8})
check(float(st(big)[2]) > float(st(small)[2]) * 1.8, "the size slider scales the text")
check(A.options({"font": "comic"})["font"] == "sans", "unknown font -> the default")
for fid, fam in A.FONTS.items():
    t = A.build(W, "bold", 1080, 1920, opts={"font": fid})
    check(all(l.split(",")[1] == fam for l in t.splitlines() if l.startswith("Style: ")), "font %s -> %s in every style line" % (fid, fam))
# entrance animations: every style x every animation is a clean script
check(A.options({"anim": "spin"})["anim"] == "auto", "unknown animation -> the style's own")
for st in A.STYLES:
    for an in A.ANIMS:
        t = A.build(W, st, 1080, 1920, opts={"anim": an})
        ev_lines = [l for l in t.splitlines() if l.startswith("Dialogue")]
        ok = not any(c in t for c in (chr(2), chr(3), chr(4))) and all(l.count("{") == l.count("}") for l in ev_lines)
        if an == "auto" and st not in A.SELF_PLACED:
            ok = ok and "\\org(" not in t
        if an in ("slide", "drop"):
            ok = ok and "\\org(" in t and "\\frz0" in t
        if an == "none":
            ok = ok and "\\t(" not in ev_lines[0].split("}")[0]
        check(ok, "%s + %s animation: clean script" % (st, an))
# modern styles (1.16): every word placed by us from the font metrics
m = A._metrics()
check(all("%s|1" % fam in m and "%s|0" % fam in m for fam in A.FONTS.values()), "letter widths shipped for every font")
check(abs(A._text_w(" ", "Noto Sans Ethiopic", 100) - 19.10) < 0.05 and A._text_w("ሰላም", "Noto Sans Ethiopic", 100) > 100,
      "widths in pixels (font units / (winAscent + winDescent))")
for pos in ("bottom", "middle", "top", "safe"):
    for (w, h) in ((1080, 1920), (1920, 1080)):
        for st in A.SELF_PLACED:
            t = A.build(W, st, w, h, opts={"pos": pos, "size": "xl", "words": 5})
            xy = [(int(a), int(b)) for a, b in re.findall(r"\\pos\((\d+),(\d+)\)", t)]
            ok = bool(xy) and all(0 < x < w and 0 < y < h for x, y in xy)
            if pos == "safe" and h > w:
                ok = ok and max(y for _, y in xy) < h * 0.72
            if pos == "top":
                ok = ok and max(y for _, y in xy) < h * 0.5
            check(ok, "%s %s %dx%d: every word inside the frame" % (st, pos, w, h))
long = [("ኢትዮጵያውያንንናንንናንንንን", 0.0, 1.0)]
t = A.build(long, "glide", 1080, 1920, opts={"size": "xl"})
size = float([l for l in t.splitlines() if l.startswith("Style: S,")][0].split(",")[2])
check(A._text_w(long[0][0], "Noto Sans Ethiopic", size) <= 1080 * 0.86 + 1, "a very long word still fits: the text gets smaller")
# legacy styles use WrapStyle 2 (no auto-wrap): a whole crowded phrase must
# shrink to fit a portrait frame instead of running off both edges (1.94.12)
crowded = [(w, i * 0.2, i * 0.2 + 0.18) for i, w in enumerate(
    ("ኢትዮጵያውያንንናንንናንንንን", "አስተዳደር", "መረጃዎችን", "ማግኘት", "እንችላለን"))]
# 1.94.63 (E2b): only the crowded LINE is drawn smaller (its own \fs), the
# look keeps its size for every other caption (was: the whole video shrank)
def _line_widths(txt):
    sty = {}
    for l in txt.splitlines():
        if l.startswith("Style: "):
            f = l[7:].split(",")
            sty[f[0]] = (f[1], float(f[2]), f[7].strip() == "-1")
    out = []
    for l in txt.splitlines():
        if not l.startswith("Dialogue: "):
            continue
        q = l.split(",", 9)
        font, size, bold = sty[q[3]]
        head = A._TAG.match(q[9])
        m = A._FS.search(head.group(0)) if head else None
        size = float(m.group(1)) if m else size
        vis = A._TAG.sub("", q[9])
        out.append((max([A._text_w(x, font, size, bold) for x in vis.split("\\N") if x.strip()] + [0]), bool(m)))
    return out
for st in A.STYLES:
    if st in A.SELF_PLACED:
        continue
    ws = _line_widths(A.build(crowded, st, 1080, 1920))
    check(ws and max(w for w, _ in ws) <= 1080 * A.FIT_TALL * 1.02, "%s: a crowded phrase is drawn smaller to fit, not cut off (%d px)" % (st, max(w for w, _ in ws)))
    nm = _line_widths(A.build(W, st, 1080, 1920))
    check(not any(f for w, f in nm if w < 1080 * A.FIT_TALL * 0.9), "%s: ordinary phrases keep the look's full size" % st)
t = A.build(W, "glide", 1080, 1920, opts={"color": "#FF3B30"})
check("&H00303BFF" in t and A.VIOLET not in t, "the colour option paints the glide pill")
t = A.build(W, "spotlight", 1080, 1920, opts={"color": "#FF3B30"})
check("&H00303BFF" in t and A.SPOT not in t, "the colour option tints the spoken word in spotlight")
# ★ emphasis (1.16.16): *marked* words and (auto) numbers / money pop
EW = A.words_from_cues([("ዋጋው *5,000 ብር* ነው *ልዩ* ዋጋ 20% ብቻ", 0, 6)])
marked = lambda mode: [w[0].startswith(A.EM) for w in A._mark_emphasis(EW, mode)]
check(marked("auto") == [False, True, True, False, True, False, True, False], "auto: *marked* words + numbers/percent")
check(marked("off") == [False, True, True, False, True, False, False, False], "off: only the *marked* words")
check(not any(A.EM in w[0] or "*" in w[0] for w in [(x[0].lstrip(A.EM),) for x in A._mark_emphasis(EW, "auto")]),
      "the * marks never reach the screen")
check(A.options({})["emph"] == "auto" and A.options({"emph": "off"})["emph"] == "off" and A.options({"emph": "x"})["emph"] == "auto",
      "emphasis option: auto by default")
for st in A.STYLES:
    t = A.build(EW, st, 1080, 1920)
    ok = t.count("\\fscx%d\\fscy%d" % (A.EMPH_SCALE, A.EMPH_SCALE)) >= 4 and A.EM not in t and "*" not in t
    check(ok, "%s: emphasized words drawn bigger in the accent colour" % st)
unm = A.words_from_cues([("ዋጋው 5000 ብር ነው", 0, 2)])
t0 = A.build(unm, "bold", 1080, 1920, opts={"emph": "off"})
check("fscx115" not in t0, "nothing marked + off: the style exactly as before")
pl = A._place([A.EM + "ሰላም", "ሰላም"], "Noto Sans Ethiopic", 100, 1080, 1920, A.options({}), 0.24)
check(abs(pl[0][2] / pl[1][2] - A.EMPH_SCALE / 100.0) < 0.01, "self-placed styles make room for a bigger word")

FONT_FILES = {"sans": "NotoSansEthiopic-Regular.ttf", "menbere": "Menbere-Regular.ttf", "serif": "NotoSerifEthiopic-Regular.ttf",
              "abyssinica": "AbyssinicaSIL-Regular.ttf", "yebse": "yebse.ttf", "washra": "washrab.ttf", "agbalumo": "Agbalumo-Regular.ttf",
              "tint": "tint.ttf", "fantuwua": "fantuwua.ttf", "jiret": "jiret.ttf", "hibur": "HiburMono-Regular.ttf",
              "gothic": "yigezubisratgothic.ttf",
              # 1.94.81
              "sanslight": "NotoSansEthiopic-Light.ttf", "sansmedium": "NotoSansEthiopic-Medium.ttf", "sansblack": "NotoSansEthiopic-Black.ttf",
              "sanssemi": "NotoSansEthiopic-SemiBold.ttf",
              "sanscond": "NotoSansEthiopic-CondensedBold.ttf", "sanscondblack": "NotoSansEthiopic-CondensedBlack.ttf",
              "seriflight": "NotoSerifEthiopic-Light.ttf", "serifmedium": "NotoSerifEthiopic-Medium.ttf", "serifblack": "NotoSerifEthiopic-Black.ttf",
              "serifcond": "NotoSerifEthiopic-CondensedBold.ttf", "menberethin": "Menbere-Thin.ttf", "menberelight": "Menbere-Light.ttf",
              "menberemedium": "Menbere-Medium.ttf", "washrasb": "washrasb.ttf", "zelan": "zelan.ttf", "hiwua": "hiwua.ttf",
              "wookianos": "wookianos.ttf", "goffer": "goffer.ttf", "gsans": "GoogleSans.ttf"}
shipped = os.listdir(os.path.join(REPO, "tools", "fonts"))
check(set(FONT_FILES) == set(A.FONTS) and all(FONT_FILES[f] in shipped for f in A.FONTS),
      "every font is shipped in tools/fonts (31)")
# 1.94.37 English partners: one line per font, shipped with their licence, measured
PARTNER_FILES = {"Lato": ("Lato-Regular.ttf", "Lato-Bold.ttf"), "Lato Black": ("Lato-Black.ttf",), "Caveat Brush": ("CaveatBrush-Regular.ttf",),
                 "Patrick Hand": ("PatrickHand-Regular.ttf",), "Noto Serif Ethiopic": ("NotoSerifEthiopic-Regular.ttf",)}
check(set(A.LATIN_PARTNER) == set(A.FONTS.values()) | set(A._VOICE_FAM.values()) | {A._GOLD_FAM},
      "every Ethiopic font has a line in LATIN_PARTNER (31 + the weight steps of the premium looks)")
check(all(f in shipped for fam in list(A._VOICE_FAM.values()) + [A._GOLD_FAM] for f in A.FAMILY_FILES[fam]), "every weight step is shipped")
check(all(all(f in shipped for f in PARTNER_FILES[p[0]]) for p in A.LATIN_PARTNER.values() if p),
      "every English partner is shipped in tools/fonts")
check(all(n in shipped for n in ("OFL-Lato.txt", "OFL-CaveatBrush.txt", "OFL-PatrickHand.txt")), "with its OFL licence")
check(all(A._face(p[0]) for p in A.LATIN_PARTNER.values() if p), "and measured in metrics.json")
check(all(0.9 <= p[1] <= 1.5 for p in A.LATIN_PARTNER.values() if p), "partner size factors are sane")
lt = A._latin_text(u"ሰላም Amharic 2026, እን {\\p1}m 0 0 l 10 10{\\p0}\\NOK", "Ethiopic Yebse", 60)
check(u"ሰላም {\\fnLato\\fs84.6}Amharic 2026,{\\fnEthiopic Yebse\\fs60} እን" in lt, "English + numbers drawn in the partner, sized")
check("m 0 0 l 10 10" in lt and "\\N{\\fnLato" in lt, "vector drawings and line breaks are never touched")
check(A._latin_text("Amharic", "Menbere", 60) == "Amharic", "a font with good English of its own is left alone")
check(A._latin_text("Amharic", "Hibur Mono", 60) == "Amharic", "the typewriter font keeps its typewriter English")
bs = A.build([(u"ሰላም Premiere Pro", 0.0, 1.0)], "bold", 1280, 720)
check("\\fnLato" in bs, "the real Bold style draws English in Lato")
w_mono = A._run_w("Amharic Captions", A._face("Ethiopic Fantuwua"), 60)
w_part = A._text_w("Amharic Captions", "Ethiopic Fantuwua", 60)
check(abs(w_part - A._run_w("Amharic Captions", A._face("Patrick Hand"), 60 * 1.36)) < 0.01 and w_part < w_mono,
      "English is measured in the partner it is drawn in (centring of self-placed styles)")
check(all(f in shipped for files in A.FAMILY_FILES.values() for f in files)
      and set(A.FONTS.values()) <= set(A.FAMILY_FILES), "FAMILY_FILES names real files for every font and partner")
need = A.fonts_used(bs)
check(need is not None and "Lato-Bold.ttf" in need and "NotoSansEthiopic-Bold.ttf" in need and "yebse.ttf" not in need,
      "a render copies only the fonts its caption uses (Bold: Noto Sans Ethiopic + Lato)")
check(A.fonts_used("Style: S,Some Other Font,40\n") is None, "an unknown font: every font is copied, as before")
# 1.94.42 the live canvas's style process: the same script as "render ... mode script"
import io as _io
import json as _json
_req = [{"id": 1, "cues": [[u"ሰላም Premiere", 1.0, 3.0]], "style": "bold", "opts": {"size": 1.2}, "width": 1280, "height": 720, "tag": True},
        {"id": 2, "cues": [], "style": "bold"}]
_out = _io.StringIO()
A.serve(_io.StringIO("\n".join(_json.dumps(r) for r in _req) + "\n"), _out)
_ans = [_json.loads(l) for l in _out.getvalue().splitlines()]
_want = A.build(A.words_from_cues(_req[0]["cues"]), "bold", 1280, 720, opts={"size": 1.2}) + A._tag_line(1280, 720, 0, 3.5) + "\n"
check(_ans[0]["ok"] and _ans[0]["id"] == 1 and _ans[0]["script"] == _want, "serve: the exact script the export draws (with the free tag)")
check("Lato-Bold.ttf" in (_ans[0]["fonts"] or []), "serve: says which font files the canvas needs")
check(_ans[1]["ok"] is False and _ans[1]["id"] == 2, "serve: a bad request answers an error, the process keeps going")
# 1.94.75: the warm process renders too (one caption fixed on the timeline, no new Python)
_seen = []
_real_render = A.render
A.render = lambda job, progress=None: (_seen.append(job), {"t0": 0.75, "duration": 1.85, "out": job.get("out"), "spans": [[0.25, 1.25]]})[1]
try:
    _out2 = _io.StringIO()
    _nl = chr(10)
    A.serve(_io.StringIO(_json.dumps({"id": 7, "op": "render", "job": {"cues": [[u"ሰላም", 1.0, 2.0]], "style": "bold", "out": "x.mov"}}) + _nl +
                         _json.dumps({"id": 8, "cues": [[u"ሰላም", 1.0, 2.0]], "style": "bold"}) + _nl), _out2)
    _a2 = [_json.loads(l) for l in _out2.getvalue().splitlines()]
    check(_a2[0]["id"] == 7 and _a2[0]["ok"] and _a2[0]["result"]["spans"] == [[0.25, 1.25]] and _seen and _seen[0]["out"] == "x.mov",
          "serve: op render runs the same render() and answers its result")
    check(_a2[1]["id"] == 8 and _a2[1]["ok"] and "script" in _a2[1], "serve: the next request still gets its script")
finally:
    A.render = _real_render
check(all(n in shipped for n in ("OFL.txt", "OFL-Menbere.txt", "OFL-NotoSerifEthiopic.txt", "OFL-AbyssinicaSIL.txt",
                                 "OFL-Agbalumo.txt", "OFL-HiburMono.txt", "OFL-Senamirmir.txt", "FONTLOG-Senamirmir.txt",
                                 "OFL-GoogleSans.txt", "TRADEMARKS-GoogleSans.md")),
      "every font's license is shipped")
_m = A._metrics()
check(all(("%s|1" % fam) in _m and ("%s|0" % fam) in _m for fam in A.FONTS.values()), "every font has letter widths (Glide / Spotlight / Bounce)")
check(all(f in shipped for f, _ in A.FONT_INSTALL) and len(A.FONT_INSTALL) == 36, "Install fonts: every shipped file, under its own name")

# Install fonts on this PC (1.28.0): into a test folder (and a test registry key on Windows), never the real ones
_fd = tempfile.mkdtemp()
_old = (os.environ.get("AMH_FONT_INSTALL_DIR"), os.environ.get("AMH_FONT_REG_KEY"))
os.environ["AMH_FONT_INSTALL_DIR"] = _fd
os.environ["AMH_FONT_REG_KEY"] = r"Software\AmharicCaptionsTest\Fonts"
try:
    _r1 = A.install_fonts(os.path.join(REPO, "tools", "fonts"))
    _r2 = A.install_fonts(os.path.join(REPO, "tools", "fonts"))
    _want = [f for f, n in A.FONT_INSTALL if sys.platform == "win32" or n not in A.WIN_ONLY_FONTS]
    check(len(_r1["installed"]) == len(_want) and not _r1["failed"] and sorted(os.listdir(_fd)) == sorted(_want),
          "install: all %d font files copied (%s)" % (len(_want), _r1["failed"]))
    # CapCut asks the fonts by name: ours must come before Windows' 8514oem
    import struct
    _b = open(os.path.join(REPO, "tools", "fonts", "AmharicForCapCut-Regular.ttf"), "rb").read()
    _tab = {_b[12 + 16 * k:16 + 16 * k]: struct.unpack(">I", _b[20 + 16 * k:24 + 16 * k])[0] for k in range(struct.unpack(">H", _b[4:6])[0])}
    _nt = _tab[b"name"]
    _cnt, _so = struct.unpack(">HH", _b[_nt + 2:_nt + 6])
    _fams = set()
    for k in range(_cnt):
        _pid, _e, _l, _nid, _len, _off = struct.unpack(">6H", _b[_nt + 6 + 12 * k:_nt + 18 + 12 * k])
        if _nid in (1, 16) and _pid == 3:
            _fams.add(_b[_nt + _so + _off:_nt + _so + _off + _len].decode("utf-16-be"))
    check(_fams == {"0 Amharic"} and "0 Amharic" < "8514oem", "the font that makes Amharic readable inside CapCut: its name comes first (%s)" % sorted(_fams))
    check(len(_r2["already"]) == len(_want) and not _r2["installed"], "install again: nothing copied twice")
    if sys.platform == "win32":
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\AmharicCaptionsTest\Fonts") as k:
            v, _t = winreg.QueryValueEx(k, "Ethiopic Yebse (TrueType)")
        check(v == os.path.join(_fd, "yebse.ttf"), "install: listed for this user in the registry (test key)")
finally:
    if sys.platform == "win32":
        import winreg
        for _k in (r"Software\AmharicCaptionsTest\Fonts", r"Software\AmharicCaptionsTest"):
            try:
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, _k)
            except OSError:
                pass
    for _n, _v in zip(("AMH_FONT_INSTALL_DIR", "AMH_FONT_REG_KEY"), _old):
        if _v is None:
            os.environ.pop(_n, None)
        else:
            os.environ[_n] = _v
    shutil.rmtree(_fd, ignore_errors=True)

# real drawing (needs an ffmpeg with libass; skipped otherwise)
ff = os.environ.get("AMH_FFMPEG") or shutil.which("ffmpeg")
if ff and A.supported(ff):
    tmp = tempfile.mkdtemp()
    try:
        fonts = os.path.join(REPO, "tools", "fonts")
        r = A.render({"cues": [("ሰላም እንዴት ነህ", 0.5, 2.0)], "style": "karaoke", "width": 320, "height": 568, "fps": 25,
                      "out": os.path.join(tmp, "o.mov"), "ffmpeg": ff, "fonts": fonts, "tag": True})
        info = subprocess.run([ff, "-hide_banner", "-i", r["out"]], capture_output=True, universal_newlines=True,
                              encoding="utf-8", errors="replace").stderr
        if sys.platform == "darwin":
            # Premiere on Apple Silicon showed qtrle as smeared streaks (customer, 1.16.7)
            check("prores" in info and "4444" in info and "yuva" in info and "320x568" in info,
                  "overlay on Mac: ProRes 4444 with alpha, the asked size")
        else:
            check("qtrle" in info and "argb" in info and "320x568" in info, "overlay: QuickTime Animation with alpha, the asked size")
        # ProRes 4444 (the Mac format) keeps the same transparency, on every OS
        rp = A.render({"cues": [("ሰላም እንዴት ነህ", 0.5, 2.0)], "style": "karaoke", "width": 320, "height": 568, "fps": 25,
                       "out": os.path.join(tmp, "p.mov"), "ffmpeg": ff, "fonts": fonts, "codec": "prores"})
        pinfo = subprocess.run([ff, "-hide_banner", "-i", rp["out"]], capture_output=True, universal_newlines=True,
                               encoding="utf-8", errors="replace").stderr
        praw = subprocess.run([ff, "-v", "error", "-ss", "1.0", "-i", rp["out"], "-frames:v", "1", "-vf", "alphaextract",
                               "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True).stdout
        if "prores" in pinfo:
            check(sum(1 for b in praw if b > 200) > 200 and sum(1 for b in praw if b == 0) > len(praw) * 0.8,
                  "ProRes 4444 overlay: the text is solid, the rest is see-through")
        else:
            print("  skip  ProRes check (this ffmpeg has no prores_ks)")
        raw = subprocess.run([ff, "-v", "error", "-ss", "1.0", "-i", r["out"], "-frames:v", "1", "-vf", "alphaextract",
                              "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True).stdout
        opaque = sum(1 for b in raw if b > 200)
        clear = sum(1 for b in raw if b == 0)
        check(opaque > 200 and clear > len(raw) * 0.8, "overlay frame: the text is solid, the rest is see-through")
        vid = os.path.join(tmp, "v.mp4")
        subprocess.run([ff, "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=320x568:r=25:d=3", vid], check=True)
        r2 = A.render({"cues": [("ሰላም", 0.5, 2.0)], "style": "bold", "width": 320, "height": 568, "mode": "burn",
                       "video": vid, "duration": 3, "out": os.path.join(tmp, "b.mp4"), "ffmpeg": ff, "fonts": fonts})
        check(os.path.getsize(r2["out"]) > 1000, "burn: the video with the captions drawn in")
        r3 = A.render({"cues": [("ሰላም እንዴት ነህ", 0.5, 2.0)], "style": "bold", "opts": {"color": "#FF3B30", "size": "l"},
                       "width": 1080, "height": 1920, "mode": "preview", "out": os.path.join(tmp, "p"), "ffmpeg": ff, "fonts": fonts})
        check(r3["out"].endswith((".webp", ".gif")) and 200 < os.path.getsize(r3["out"]) < 400000,
              "preview: a small animated picture (%s, %d bytes)" % (os.path.basename(r3["out"]), os.path.getsize(r3["out"])))
        # the preview is only the strip where the captions are (wide and short)
        head = open(r3["out"], "rb").read(30)
        if r3["out"].endswith(".gif"):
            pw_, ph_ = int.from_bytes(head[6:8], "little"), int.from_bytes(head[8:10], "little")
        else:
            pw_, ph_ = 1 + int.from_bytes(head[24:27], "little"), 1 + int.from_bytes(head[27:30], "little")
        check(pw_ == A.PREVIEW_PX and ph_ <= pw_ * 0.4, "preview: the caption strip only, %dx%d" % (pw_, ph_))
        # 1.16.14: the editor's own footage plays behind the captions; an
        # audio-only file (the voice clip) falls back to the plain background
        foot = os.path.join(tmp, "foot.mp4")
        subprocess.run([ff, "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x568:r=25:d=8", "-pix_fmt", "yuv420p", foot], check=True)
        voice = os.path.join(tmp, "voice.wav")
        subprocess.run([ff, "-y", "-v", "error", "-f", "lavfi", "-i", "sine=d=8", voice], check=True)
        save = A._has_encoder
        A._has_encoder = lambda f, n: False if n == "libwebp_anim" else save(f, n)   # GIF: ffmpeg can read it back
        try:
            def colours(job):
                rr = A.render(dict({"cues": [("ሰላም እንዴት ነህ", 4.5, 6.0)], "style": "bold", "width": 320, "height": 568,
                                    "mode": "preview", "ffmpeg": ff, "fonts": fonts}, **job))
                fr = subprocess.run([ff, "-v", "error", "-i", rr["out"], "-vf", "select=eq(n\\,8)", "-frames:v", "1",
                                     "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout
                # colourfulness: mean |R-G| + |G-B| (test pattern: bright bars; plain: grey-blue)
                px = [(fr[i], fr[i + 1], fr[i + 2]) for i in range(0, len(fr) - 2, 3 * 5)]
                return sum(abs(r - g) + abs(g - b) for r, g, b in px) / float(max(1, len(px)))
            on_foot = colours({"out": os.path.join(tmp, "pv1"), "video": foot, "videoOffset": -2.0})
            on_voice = colours({"out": os.path.join(tmp, "pv2"), "video": voice})
            plain = colours({"out": os.path.join(tmp, "pv3")})
            check(on_foot > plain * 3 and on_foot > 60, "preview over the editor's footage (colour %.0f vs %.0f plain)" % (on_foot, plain))
            check(on_voice > 0 and abs(on_voice - plain) < 10,
                  "preview from an audio-only file: the plain background, no error (%.0f vs %.0f)" % (on_voice, plain))
        finally:
            A._has_encoder = save
        # entrances: the text moves the right way with no jump (fast words, so
        # the word-by-word redraws start while the entrance still runs) and
        # ends exactly where the style puts it
        fast = [("ሰላም", 0.30, 0.42), ("እንዴት", 0.42, 0.54), ("ናችሁ", 0.54, 0.66), ("ዛሬ", 0.66, 1.4)]

        def tops(an):
            r5 = A.render({"cues": fast, "style": "karaoke", "opts": {"anim": an, "words": 4}, "width": 360, "height": 640,
                           "fps": 50, "out": os.path.join(tmp, "a_" + an + ".mov"), "ffmpeg": ff, "fonts": fonts})
            raw = subprocess.run([ff, "-v", "error", "-i", r5["out"], "-vf", "alphaextract", "-f", "rawvideo",
                                  "-pix_fmt", "gray", "-"], capture_output=True).stdout
            n, out = 360 * 640, []
            frames = [raw[k * n:(k + 1) * n] for k in range(len(raw) // n)]
            ink = [sum(1 for b in f if b > 128) for f in frames]
            for f, c in zip(frames, ink):
                # only frames where the fade-in is done (a half-faded first
                # frame shows just parts of the letters)
                if c > 0.8 * max(ink):
                    # the ink-weighted centre (sub-pixel; the top edge flickers
                    # by a pixel with anti-aliasing)
                    rows = [sum(f[y * 360:(y + 1) * 360]) for y in range(640)]
                    out.append(round(sum(y * v for y, v in enumerate(rows)) / float(sum(rows)), 2))
            return out
        base, up, down = tops("auto"), tops("slide"), tops("drop")
        check(up and down and abs(up[-1] - base[-1]) < 0.05 and abs(down[-1] - base[-1]) < 0.05, "slide up / down end where the style puts the text")
        check(all(b <= a + 0.1 for a, b in zip(up, up[1:])) and up[0] - up[-1] >= 4, "slide up only rises, no jump (%s)" % up[:12])
        check(all(b >= a - 0.1 for a, b in zip(down, down[1:])) and down[-1] - down[0] >= 4, "slide down only falls, no jump (%s)" % down[:12])
        # modern styles: words placed by us land exactly where libass would
        # put them in one line (same letters, same pixels)
        def alpha(script, w_, h_, at="0.5"):
            d = tempfile.mkdtemp()
            shutil.copytree(fonts, os.path.join(d, "fonts"))
            with open(os.path.join(d, "c.ass"), "w", encoding="utf-8") as fh:
                fh.write(script + "\n")
            raw = subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "color=c=black@0:s=%dx%d:d=2:r=50,format=rgba" % (w_, h_),
                                  "-vf", "subtitles=c.ass:fontsdir=fonts:alpha=1,alphaextract", "-ss", at, "-frames:v", "1",
                                  "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, cwd=d).stdout
            shutil.rmtree(d, ignore_errors=True)
            return raw
        phrase = ["ሰላም", "እንዴት", "ናችሁ"]
        for fam in A.FONTS.values():
            sty = "Style: S,%s,90,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1" % fam
            one = A._header(800, 300, sty) + "Dialogue: 0,0:00:00.00,0:00:01.00,S,,0,0,0,,{\\pos(400,150)}" + " ".join(phrase)
            wsz = [A._text_w(x, fam, 90) for x in phrase]
            spw = A._text_w(" ", fam, 90)
            x = 400 - (sum(wsz) + spw * 2) / 2
            parts = A._header(800, 300, sty)
            for word, tw in zip(phrase, wsz):
                parts += "Dialogue: 0,0:00:00.00,0:00:01.00,S,,0,0,0,,{\\pos(%.2f,150)}%s\n" % (x + tw / 2, word)
                x += tw + spw
            a, b = alpha(one, 800, 300), alpha(parts, 800, 300)
            ca = [sum(a[y * 800 + c] for y in range(300)) for c in range(800)]
            cb = [sum(b[y * 800 + c] for y in range(300)) for c in range(800)]
            diff = sum(abs(u - v) for u, v in zip(ca, cb)) / float(sum(ca))
            check(diff < 0.03, "%s: words placed by us match libass's own line (%.2f%% apart)" % (fam, diff * 100))

        # glide: even room around the word inside the pill, and the pill glides
        # (eased, straight, no jump) and lands exactly on the next word
        ww = [("ሰላም", 0.0, 0.5), ("እንዴት", 0.5, 1.0), ("ናችሁ", 1.0, 1.6)]
        g = A.build(ww, "glide", 540, 960)

        def layer(script, n, keep=None):
            return "\n".join(l for l in script.splitlines() if not l.startswith("Dialogue") or
                             (l.startswith("Dialogue: %d," % n) and (keep is None or keep in l)))

        def bbox(raw, w_, h_):
            ys = [y for y in range(h_) if max(raw[y * w_:(y + 1) * w_]) > 128]
            xs = [x for x in range(w_) if any(raw[y * w_ + x] > 128 for y in range(ys[0], ys[-1] + 1))]
            return xs[0], ys[0], xs[-1], ys[-1]
        nob = layer(g, 2, "እንዴት").replace("\\fad(120,90)}", "\\bord0\\shad0}")
        tb = bbox(alpha(nob, 540, 960, "0.8"), 540, 960)
        pb = bbox(alpha(layer(g, 1), 540, 960, "0.8"), 540, 960)
        pads = (tb[1] - pb[1], pb[3] - tb[3], tb[0] - pb[0], pb[2] - tb[2])
        check(min(pads) >= 8 and abs(pads[0] - pads[1]) <= 4 and abs(pads[2] - pads[3]) <= 3,
              "glide: the word sits in the middle of its pill (top, bottom, left, right: %s)" % (pads,))
        lefts = []
        for k in range(24, 40):
            raw = alpha(layer(g, 1), 540, 960, "%.2f" % (k / 50.0))
            lefts.append(bbox(raw, 540, 960)[0])
        steps = [b - a for a, b in zip(lefts, lefts[1:])]
        check(all(s_ >= 0 for s_ in steps) and max(steps) <= 0.35 * (lefts[-1] - lefts[0]) and lefts[-1] == pb[0],
              "glide: the pill slides to the next word smoothly and stops exactly on it (%s)" % lefts)
        # each font really draws (libass falls back to one font when a name is
        # not found, and then every frame would be the same)
        frames = {}
        for fid in A.FONTS:
            r4 = A.render({"cues": [("ሰላም እንዴት ነህ", 0.2, 2.0)], "style": "bold", "opts": {"font": fid}, "width": 480,
                           "height": 270, "fps": 25, "out": os.path.join(tmp, "f_" + fid + ".mov"), "ffmpeg": ff, "fonts": fonts})
            frames[fid] = subprocess.run([ff, "-v", "error", "-ss", "1.0", "-i", r4["out"], "-frames:v", "1", "-vf", "alphaextract",
                                          "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True).stdout
        # (1.95.90 no dark halo any more: a thin font at 480 x 270 has ~50 solid pixels, the halo added the rest)
        check(all(sum(1 for b in v if b > 200) > 30 for v in frames.values()) and len(set(frames.values())) == len(frames),
              "every font draws, and each one looks different")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
else:
    print("  skip  drawing tests (no ffmpeg with libass; set AMH_FFMPEG)")

# phrase times (1.27.0): one Premiere clip per phrase
A._SPAN_LOG = []
A.build(A.words_from_cues([("ሰላም እንዴት ነህ ደህና", 0.0, 2.0), ("እንደምን ዋልክ", 2.3, 3.5), ("ሩቅ", 6.0, 6.6)]), "bold", 1080, 1920,
        opts={"words": 2})
_sp = sorted(A._SPAN_LOG)
A._SPAN_LOG = None
check(len(_sp) == 4 and _sp[0][0] == 0.0 and all(abs(_sp[i][1] - _sp[i + 1][0]) < 1e-9 for i in range(2)) and _sp[2][1] < _sp[3][0] - 1,
      "phrase times: held through short pauses, a long pause stays empty (%s)" % (_sp,))

# a caption drawn again alone stays as long as it did next to the others
def _alone(style, hold):
    A._SPAN_LOG, A._HOLD_TO = [], hold
    try:
        A.build(A.words_from_cues([("ሰላም እንዴት", 1.0, 2.0)]), style, 1080, 1920)
        return max(b for a, b in A._SPAN_LOG)
    finally:
        A._SPAN_LOG = A._HOLD_TO = None
check(all(abs(_alone(s, 2.5) - 2.5) < 1e-6 for s in ("bold", "clean", "probold", "kvoice")), "alone: held until where its clip ended")
check(abs(_alone("bold", None) - 2.0) < 1e-6 and abs(_alone("bold", 9.0) - 2.0) < 1e-6 and abs(_alone("bold", 1.5) - 2.0) < 1e-6,
      "alone: no hold, a far one or an earlier one changes nothing")

# script mode (1.25.0): only the ASS script, for the Studio's single render
_sd = tempfile.mkdtemp()
try:
    _o = os.path.join(_sd, "c.ass")
    _r = A.render({"cues": [("ሰላም እንዴት ነህ", 0.5, 2.0)], "style": "bold", "mode": "script", "width": 1080, "height": 1920,
                   "duration": 12.0, "out": _o, "tag": True, "ffmpeg": "no-ffmpeg-needed", "fonts": _sd})
    _t = open(_o, encoding="utf-8").read()
    check(_r["out"] == _o and "PlayResX: 1080" in _t and "PlayResY: 1920" in _t and "ሰላም" in _t,
          "script mode writes the caption script at the given size, no ffmpeg")
    check(_t.count("\\an9") >= 1 and "0:00:12.00" in _t, "script mode keeps the free tag, as long as the video")
    _r = A.render({"cues": [("3 ልጆች ነበሩ", 0.5, 2.0)], "style": "probold", "opts": {"font": "sansblack"}, "mode": "script",
                   "width": 1080, "height": 1920, "duration": 3.0, "out": _o, "ffmpeg": "no-ffmpeg-needed", "fonts": _sd})
    _f = [os.path.basename(x) for x in _r["fonts"] or []]
    check("NotoSansEthiopic-Black.ttf" in _f and "Lato-Black.ttf" in _f,
          "script mode says which font files it needs, the numbers' font too (%s)" % (_f,))
finally:
    shutil.rmtree(_sd, ignore_errors=True)

# two lines (1.50): twice the words, broken where both halves are as long
_w = [(w, i * 0.4, i * 0.4 + 0.35) for i, w in enumerate("ሰላም ለሁላችሁ እንኳን ደህና መጣችሁ ዛሬ ስለ ቡና".split())]
check(A.options({"lines": 2})["lines"] == 2 and A.options({"lines": "2"})["lines"] == 2 and A.options({})["lines"] == 1
      and A.options({"lines": 7})["lines"] == 1, "lines: 1 or 2, anything else is 1")
def _vis(s):
    return [re.sub(r"\{[^}]*\}", "", l.split(",,0,0,0,,", 1)[1]) for l in s.split("\n") if l.startswith("Dialogue")]
_one, _two = _vis(A.build(_w, "karaoke", 1080, 1920)), _vis(A.build(_w, "karaoke", 1080, 1920, opts={"lines": 2}))
check(not any("\\N" in v for v in _one) and all("\\N" in v for v in _two), "karaoke: one line by default, two when asked")
check(len(set(_two)) <= 2 and _two[0] == "ሰላም ለሁላችሁ እንኳን\\Nደህና መጣችሁ ዛሬ",
      "two lines: twice the words, a balanced break, the same break on every word's redraw")
for _st in sorted(A.STYLES):
    for _an in ("auto", "typewriter", "wave"):
        _v = _vis(A.build(_w, _st, 1080, 1920, opts={"lines": 2, "anim": _an}))
        check(not any(re.search(r"\\(?![Nnh])", x) for x in _v), "%s + %s on two lines: the break is never split" % (_st, _an))
_b = A.build(_w, "bounce", 1080, 1920, opts={"lines": 2, "words": 3})
check(len(set(re.findall(r"\\pos\(\d+,(\d+)\)", _b))) >= 2, "glide / spotlight / bounce place the words on two rows")

# ── 1.94.62 (E2) the voice-locked word highlight and phrases of the captions ──
_c = [["ሰላም ውድ ተከታዮቻችን", 0.2, 1.6, [[0.2, 0.5], [0.6, 0.9], [1.0, 1.5]]]]
_w = A.words_from_cues(_c)
check([round(x[1], 2) for x in _w] == [0.2, 0.6, 1.0], "the engine's word times are used (was: shared by letters) %s" % ascii([x[1] for x in _w]))
check([round(x[2], 2) for x in _w] == [0.6, 1.0, 1.6], "a word shows until the next starts, the last to the caption's end")
_e = A.words_from_cues([["ሰላም ውድ ተከታዮቻችን ሁሉ", 0.2, 1.6, [[0.2, 0.5], [0.6, 0.9], [1.0, 1.5]]]])
_lens = [len(x[0]) for x in _e]
check(len(_e) == 4 and abs(_e[1][1] - (0.2 + 1.4 * _lens[0] / sum(_lens))) < 0.01, "edited text (4 words, 3 times): shared by letters as before")
_p = A.words_from_cues([["ሰላም ።", 0.0, 1.0, [[0.0, 0.6], [0.6, 0.7]]]])
check(len(_p) == 1 and _p[0][0] == "ሰላም።", "a mark typed as its own word joins the word before, times too")
_bad = A.words_from_cues([["ሰላም ውድ", 0.0, 1.0, [[0.5, 0.6], [0.1, 0.2]]]])
check(abs(_bad[1][1] - 0.5) < 0.01 or abs(_bad[1][1] - (1.0 * 3 / 5)) < 0.01, "times going backwards are not trusted")
check(A.words_from_cues([["ሰላም", 0.0, 1.0]])[0][1:] == (0.0, 1.0), "a 3-item cue (no times) as before")

_cap = [["ሰላም ውድ ተከታዮቻችን", 0.2, 1.6], ["ዛሬ ስለ ቢዝነስ እንነጋገራለን", 1.6, 3.4], ["በ2018 ዓ.ም. 500 ሺህ ብር", 3.4, 5.2], ["ትርፍ አግኝተናል።", 5.2, 6.4]]
_ww = A.words_from_cues(_cap)
_o = A.options({}); _o["_ends"] = A._CUE_ENDS
_ph = [" ".join(x[0] for x in g) for g in A._phrases(_ww, 3, _o)]
# 1.95.80: ስለ goes with its word (ዛሬ | ስለ ቢዝነስ), not at the end of a caption
check(_ph == ["ሰላም ውድ ተከታዮቻችን", "ዛሬ", "ስለ ቢዝነስ እንነጋገራለን", "በ2018 ዓ.ም.", "500 ሺህ ብር", "ትርፍ አግኝተናል።"],
      "phrases never run from one caption into the next; a long caption in even parts; an amount stays whole: %s" % ascii(_ph))
_o2 = A.options({}); _o2["_ends"] = frozenset()
check([" ".join(x[0] for x in g) for g in A._phrases(_ww, 3, _o2)][2] == "እንነጋገራለን በ2018 ዓ.ም.", "without caption ends: the old way (the mixed phrase)")
_one = A.words_from_cues([[w, i * 0.4, i * 0.4 + 0.4] for i, w in enumerate(["የዚህ", "ቪዲዮ", "ትርጉም", "በጣም", "ጥሩ"])])
_o3 = A.options({}); _o3["_ends"] = A._CUE_ENDS
check(len(A._phrases(_one, 5, _o3)) == 1, "whole short captions still go together (a look that shows 5 words keeps them)")
_s = A.words_from_cues([["አንድ። ሁለት ሶስት አራት አምስት", 0.0, 2.0]])
_o4 = A.options({}); _o4["_ends"] = A._CUE_ENDS
check([" ".join(x[0] for x in g) for g in A._phrases(_s, 3, _o4)][0] == "አንድ።", "a sentence mark inside a caption ends the phrase")
# build() uses the caption ends only for the words they were made for
_ass = A.build(A.words_from_cues(_cap), "bold", 1080, 1920)      # (the caption ends belong to the last words_from_cues)
check("እንነጋገራለን በ2018" not in re.sub(r"\{[^}]*\}", "", _ass), "a rendered look shows no phrase mixing two captions")
_stale = A.build([("ሀ", 0.0, 0.3), ("ለ", 0.3, 0.6), ("ሐ", 0.6, 0.9), ("መ", 0.9, 1.2)], "bold", 1080, 1920)
check("ሀ" in _stale, "words given straight to build() (no captions behind them) still render")

# 1.94.63 (E2b) _fit_lines: one line made smaller, every size in it alike
_scr = ("[V4+ Styles]\nStyle: S,Noto Sans Ethiopic,100,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,4,2,2,10,10,10,1\n[Events]\n"
        "Dialogue: 0,0:00:00.00,0:00:01.00,S,,0,0,0,,{\\an2}" + "\u1200" * 60 + "{\\fs100}ABC{\\fs100}\n"
        "Dialogue: 0,0:00:01.00,0:00:02.00,S,,0,0,0,,{\\an2}\u1200\u1208\n")
_fit = A._fit_lines(_scr, 1080, 1920).splitlines()
_d1 = [l for l in _fit if l.startswith("Dialogue") and "ABC" in l][0]
_szs = [float(x) for x in re.findall(r"\\fs(\d+(?:\.\d+)?)", _d1)]
check(_szs and all(x < 100 for x in _szs) and len(set(_szs)) == 1, "a too-wide line: every font size in it smaller by the same factor %s" % ascii(_szs))
check(_d1.split(",,", 1)[1].startswith("0,0,0,,{\\fs"), "its new size is set at the line's start")
check("\\fs" not in [l for l in _fit if l.startswith("Dialogue") and "ABC" not in l][0], "a short line is left as it was")
check(A._fit_lines(_scr, 4000, 1000) == _scr, "wide enough: nothing changes")

# 1.94.81 the editor's own font: a copy of Hiwua under another family name
# (same length, so the file stays valid) stands in for a font of the user's
_uf = tempfile.mkdtemp()
try:
    _src = open(os.path.join(REPO, "tools", "fonts", "hiwua.ttf"), "rb").read()
    _old_n, _new_n = "Ethiopic Hiwua", "Ethiopic Testx"
    _mine = _src.replace(_old_n.encode("utf-16-be"), _new_n.encode("utf-16-be")).replace(_old_n.encode("latin-1"), _new_n.encode("latin-1"))
    with open(os.path.join(_uf, "my font.ttf"), "wb") as _fh:
        _fh.write(_mine)
    with open(os.path.join(_uf, "notes.ttf"), "wb") as _fh:
        _fh.write(b"not a font at all")
    shutil.copy(os.path.join(REPO, "tools", "fonts", "Lato-Regular.ttf"), os.path.join(_uf, "Lato-Regular.ttf"))
    shutil.copy(os.path.join(REPO, "tools", "fonts", "zelan.ttf"), os.path.join(_uf, "zelan copy.ttf"))
    _c = A.font_check(os.path.join(_uf, "my font.ttf"))
    check(_c.get("ok") and _c.get("family") == "Ethiopic Testx", "a user font: accepted, its own family name (%s)" % ascii(_c))
    check(A.font_check(os.path.join(_uf, "notes.ttf")).get("why") == "notfont", "a user font: not a font file -> notfont")
    check(A.font_check(os.path.join(_uf, "Lato-Regular.ttf")).get("why") == "noamharic", "a user font: no Amharic letters -> noamharic")
    check(A.font_check(os.path.join(_uf, "zelan copy.ttf")).get("why") == "ours", "a user font: one of ours -> ours")
    check(A.user_font("../../etc/x.ttf", _uf) is None and A.user_font("notes.ttf", _uf) is None, "a user font: only a real font file in its folder")
    _ass_u = A.build([(u"ሰላም ዓለም", 0.0, 1.0)], "bold", 1280, 720, opts={"font": "u:my font.ttf", "ufonts": _uf})
    check("Ethiopic Testx" in _ass_u, "a user font: the caption is drawn in it")
    _fm = A._face("Ethiopic Testx")
    _hw = A._face("Ethiopic Hiwua")
    check(_fm and _hw and _fm["adv"] == _hw["adv"] and abs(_fm["scale"] - _hw["scale"]) < 0.01,
          "a user font: letter widths read from the file match make_metrics.py")
    check("my font.ttf" in (A.fonts_used(_ass_u) or []) and A.USER_FILES.get("my font.ttf") == os.path.join(_uf, "my font.ttf"),
          "a user font: the render copies the user's file")
    _ass_x = A.build([(u"ሰላም", 0.0, 1.0)], "bold", 1280, 720, opts={"font": "u:gone.ttf", "ufonts": _uf})
    check("Ethiopic Testx" not in _ass_x and "Noto Sans Ethiopic" in _ass_x, "a user font that is gone: the default font, no error")
finally:
    shutil.rmtree(_uf, ignore_errors=True)
    for _k in [k for k in A.FONTS if k.startswith("u:")]:
        _fam = A.FONTS.pop(_k)
        A.FAMILY_FILES.pop(_fam, None)
        A.LATIN_PARTNER.pop(_fam, None)
    A.USER_FILES.clear()
# 1.94.81 the thin / light / medium weights are never drawn Bold (libass would thicken them)
_lt = A.build([(u"ሰላም", 0.0, 1.0)], "bold", 1280, 720, opts={"font": "sanslight"})
_st = [l for l in _lt.splitlines() if l.startswith("Style:") and "Noto Sans Ethiopic Light" in l]
check(_st and _st[0].split(",")[7].strip() == "0", "a light weight: its Style line says Bold 0")

# 1.95.33: the highlight is a drawn box, not a thick blurred outline; a box fits its text
hl = A.build(W, "highlight", 1080, 1920)
check(any(",P,," in l and "\\p1" in l for l in hl.splitlines()), "highlight: a real box behind the spoken word")
for ln_ in (1, 2):
    bx = A.build([("የኢትዮጵያውያን", i * 0.5, i * 0.5 + 0.4) for i in range(6)], "subtitle", 1080, 1920, opts={"lines": ln_})
    xs = [int(l.split("pos(")[1].split(",")[0]) for l in bx.splitlines() if l.startswith("Dialogue") and ",B,," in l]
    check(xs and min(xs) > 0, "a caption box stays inside the frame (%d line)" % ln_)

# 1.95.54 black text (one of the panel's four colours) kept a black edge: the
# words not yet spoken were a smudge on a dark video (a Premiere job, glide).
# Dark letters get a light, solid edge; the editor's own outline colour wins.
def _edges(s):
    return [l.split(",") for l in s.splitlines() if l.startswith("Style: S,")]
for st in ("glide", "highlight", "bold"):
    blk = A.build(W, st, 720, 1280, opts={"text": "#000000"})
    f = _edges(blk)
    check(f and f[0][3] == "&H00000000" and f[0][5].endswith("FFFFFF") and float(f[0][16]) > 0,
          "%s, black text: a light edge %r" % (st, f and f[0][3:7]))
    check("\\3a&H70&" not in blk and "\\3a&H38&" not in blk, "%s: the light edge is solid, not see-through" % st)
    own = _edges(A.build(W, st, 720, 1280, opts={"text": "#000000", "outline_col": "#FF0000"}))
    check(own and own[0][5] == "&H000000FF", "%s: the editor's own outline colour stays" % st)
    wht = _edges(A.build(W, st, 720, 1280, opts={"text": "#FFFFFF"}))
    check(wht and not wht[0][5].endswith("FFFFFF"), "%s: white text keeps its dark edge" % st)
tb = A.build(W, "creator", 720, 1280, opts={"text": "#000000"})
check("\\3c&H00FFFFFF&" in tb or any(l.split(",")[5].endswith("FFFFFF") for l in tb.splitlines() if l.startswith("Style: ")),
      "a template with black text: a light edge")

# 1.95.60 the real render path (plan() moves the times to the overlay's start):
# phrases still follow the captions and stop at a sentence's end
def _screens(cues, style="bold"):
    t0, dur, ws = A.plan(cues)
    out = []
    for l in A.build(ws, style, 1080, 1920).splitlines():
        if l.startswith("Dialogue"):
            txt = re.sub(r"\{[^}]*\}", "", l.split(",", 9)[9]).strip()
            if txt and txt not in out:
                out.append(txt)
    return t0, out
kar = [["ምግብ", 5.278, 5.518], ["አገር", 5.518, 5.998], ["ለት።", 5.998, 6.998], ["ነገር", 7.078, 7.397],
       ["ግን", 7.397, 7.557], ["ጣፋጭ", 7.557, 7.957]]
t0, scr = _screens(kar)
check(t0 > 0, "the overlay starts later than 0 (the path that was broken)")
check(not any("ለት። ነገር" in x for x in scr), "one word a caption: no screen runs past a sentence end %s" % ascii(scr))
cap = [["እንነጋገራለን", 2.0, 2.9], ["በ2018 ዓ.ም ጀመርን", 3.0, 4.6]]
t0, scr = _screens(cap)
check(not any("እንነጋገራለን በ2018" in x for x in scr), "a phrase does not join two captions after the time shift %s" % ascii(scr))
check(A._phrases([("አ", 0, 0.2), ("ለት።", 0.2, 0.4), ("ነገር", 0.45, 0.6)], 3) == [[("አ", 0, 0.2), ("ለት።", 0.2, 0.4)], [("ነገር", 0.45, 0.6)]],
      "no caption ends known: a sentence's end still ends the group")

# 1.95.122 the overlay file starts on a frame, so a caption drawn alone lands on
# the same timeline frames as in the whole job (it came one frame late)
for fps in (30.0, 25.0, 24000 / 1001.0, 30000 / 1001.0):
    up = lambda x: math.floor(x + 0.505)
    fr = lambda t0, s: round((t0 + up((s - t0) * fps) / fps) * fps)          # as host.jsx places it
    one = [("ሰላም", 0.66, 1.4), ("ነህ", 3.89, 5.2), ("ወይ", 7.02, 9.236), ("አለ", 13.436, 15.156)]
    T = A.plan(one, fps)[0]
    check(abs(T * fps - round(T * fps)) < 0.01, "the file starts on a frame (%.2f fps)" % fps)
    for w in one[1:]:
        check(fr(T, w[1]) == fr(A.plan([w], fps)[0], w[1]) == up(w[1] * fps), "alone = in the job: %.3f s at %.2f fps" % (w[1], fps))

# 1.95.123 a long layer is drawn in parts at the same time: how many
GB = 1024 ** 3
check(A._part_count(4.0, 1080, 1920, True, 16, 16 * GB) == 1, "one short caption: one part")
check(A._part_count(240.0, 1080, 1920, True, 16, 16 * GB) == 6, "a long video on a strong computer: six")
check(A._part_count(240.0, 1080, 1920, True, 4, 8 * GB) == 2, "four cores: two")
check(A._part_count(240.0, 1080, 1920, True, 2, 8 * GB) == 1, "two cores: one")
check(A._part_count(240.0, 1080, 1920, True, 16, GB) == 1, "little memory: one")
check(A._part_count(240.0, 2160, 3840, True, 16, 8 * GB) == 3, "4K takes four times the memory: three, not six")
check(A._part_count(240.0, 1080, 1920, True, 16, None) == 2, "memory not known: careful")
check(A._free_memory() is None or A._free_memory() > 0, "free memory is a number")
_sc = "[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,S,a\nDialogue: 0,0:00:01.50,0:00:09.00,S,b\nDialogue: 0,1:00:01.00,1:00:02.00,S,c"
check([l[-1] for l in A._script_between(_sc, 3, 6).split("\n")[1:]] == ["b"], "a part gets the lines on screen in it")
check([l[-1] for l in A._script_between(_sc, 3601, 3606).split("\n")[1:]] == ["c"], "past an hour too")

# 1.95.123 the layer's frame rate: exact, never a hair faster than the sequence
check([A._rate(x) for x in (23.976023976024, 24, 25, 29.97, 29.97002997003, 30, 50, 59.9400599400599)] ==
      ["24000/1001", "24", "25", "30000/1001", "30000/1001", "30", "50", "60000/1001"], "the usual rates are exact")
check(all(-1e-12 <= x - A._rate_value(A._rate(x)) < 1e-7 for x in (29.9670362601139, 29.8300878204792, 30.020023354159, 12.5, 23.98, 29.9)), "a phone's odd rate is exact and never rounded up")
# 1.95.123 the timeline cuts a phrase at the nearest frame: that very frame must already show it
if ff:
    tmp = tempfile.mkdtemp(prefix="amh_cut_")
    try:
        ws = "\u1230\u120b\u121d \u12cd\u12f5 \u1313\u12f0\u129e\u127c \u12db\u122c \u1208\u1293\u1295\u1270 \u12a0\u12f2\u1235 \u1290\u1308\u122d \u12a0\u1208\u129d".split()
        for rate in (25, 30, 30000 / 1001.0, 24000 / 1001.0):
            cues = [[ws[i], 0.66 + 0.617 * i, 0.66 + 0.617 * (i + 1)] for i in range(8)]
            r = A.render({"cues": cues, "style": "prooneword", "width": 180, "height": 320, "fps": rate, "out": os.path.join(tmp, "c.mov"), "ffmpeg": ff, "fonts": fonts})
            raw = subprocess.run([ff, "-v", "error", "-i", r["out"], "-vf", "alphaextract", "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True).stdout
            fr = [raw[i:i + 57600] for i in range(0, len(raw), 57600)]

            def far(x, y):
                return sum(1 for p, q in zip(x, y) if abs(p - q) > 60)
            old = [i for i, (a, b) in enumerate(r["spans"][1:]) for k in [int(math.floor(a * rate + 0.505))] if far(fr[k], fr[k - 1]) <= far(fr[k + 1], fr[k])]
            check(len(r["spans"]) >= 6 and not old, "%.3f fps: the first frame of every clip shows its own words (%d clips, wrong: %s)" % (rate, len(r["spans"]), old))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

# ... and joined they are the very same frames at the same times as in one go
if ff:
    tmp = tempfile.mkdtemp(prefix="amh_parts_")
    try:
        long_cues = [["ሰላም ውድ ጓደኞቼ ዛሬ", 0.66 + 1.9 * i, 2.3 + 1.9 * i] for i in range(5)]
        for st, codec, rate in (("probold", "qtrle", 30), ("kcollage", "capcut", 30), ("kgold", "qtrle", 24000 / 1001.0), ("kglass", "prores", 25)):
            if codec == "prores" and not A._has_encoder(ff, "prores_ks"):
                continue
            seen = []
            for parts in (1, 3):
                r = A.render({"cues": long_cues, "style": st, "width": 270, "height": 480, "fps": rate, "tag": True, "codec": codec, "parts": parts,
                              "out": os.path.join(tmp, "%s%d.mov" % (st, parts)), "ffmpeg": ff, "fonts": fonts})
                m = subprocess.run([ff, "-v", "error", "-i", r["out"], "-f", "framemd5", "-"], capture_output=True, universal_newlines=True).stdout
                seen.append(([(l.split(",")[1].strip(), l.split(",")[2].strip(), l.split(",")[-1].strip()) for l in m.splitlines() if l and l[0] != "#"], r["t0"], r["duration"], r["spans"]))
            one, three = seen
            off = [i for i, (x, y) in enumerate(zip(one[0], three[0])) if x != y]
            check(len(one[0]) > 200 and one == three, "%s (%s, %.2f fps): in three parts = in one, frame by frame (%d)%s" % (st, codec, rate, len(one[0]),
                  "" if one == three else "; frames %d / %d, %d differ, first %s: %s / %s, rest %s / %s" % (
                      len(one[0]), len(three[0]), len(off), off[:4], one[0][off[0]] if off else "", three[0][off[0]] if off else "", one[1:3], three[1:3])))
        check(not [x for x in os.listdir(tmp) if not x.endswith(".mov")], "nothing else left behind")
        if sys.platform == "win32":             # Cancel kills only our python: its ffmpeg must end too
            code = ("import sys,subprocess,time;sys.path.insert(0,sys.argv[1]);import amh_styles as A;"
                    "p=subprocess.Popen([sys.argv[2],'-v','error','-re','-f','lavfi','-i','color=d=60','-f','null','-']);A._stop_with_me(p);"
                    "print(p.pid,flush=True);time.sleep(60)")
            par = subprocess.Popen([sys.executable, "-c", code, REPO, ff], stdout=subprocess.PIPE, universal_newlines=True)
            pid = par.stdout.readline().strip()

            def lives():
                return pid in subprocess.run(["tasklist", "/fi", "PID eq " + pid, "/nh"], capture_output=True, universal_newlines=True).stdout
            was = lives()
            par.kill()
            par.wait()
            par.stdout.close()
            for _ in range(20):
                if not lives():
                    break
                time.sleep(0.2)
            check(was and not lives(), "a cancelled drawing leaves no ffmpeg running")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

print("\nALL PASS" if not fails else "\nFAILURES: %d" % fails)
sys.exit(1 if fails else 0)
