#!/usr/bin/env python3
"""Animated caption styles (1.11): words with times -> an ASS script that the
bundled ffmpeg (libass) draws on a transparent layer (QuickTime Animation,
for Premiere / After Effects / DaVinci) or onto the video (burned-in MP4).

Smoothness rules, learned from the first prototype (the owner found it jumpy):
  * a phrase stays on screen until the next one starts when the pause is
    short (no blank flash between phrases);
  * the spoken word never changes size inside a line (that pushed the other
    words sideways every time the highlight moved) - only its colour fades;
  * animations last 150-300 ms with easing, never 3 frames.

The modern styles (glide, spotlight, bounce) place every word themselves
(fonts/metrics.json has each letter's width exactly as libass draws it), so
a highlight can glide from word to word and a word can grow without pushing
the others.

Styles:
  glide    a rounded colour pill glides smoothly behind the spoken word
  spotlight the phrase is dimmed; the spoken word lights up and grows a little
  bounce   words spring up one by one as they are spoken
  karaoke  3 words, the spoken word turns yellow (soft colour fade)
  fill     3 words, a smooth left-to-right colour sweep as they are spoken
  pop      1-2 big words that grow in with an ease-out, white / yellow
  clean    a subtitle on a soft dark box, gentle fade
  highlight 3 words, the spoken word on a yellow box (black letters)
  reveal   3 words appear one by one as they are spoken (the line never moves)
  word     one big word at a time in the middle, with a small bounce
  neon     glowing cyan text, soft light around it
  habesha  2 words, green / yellow / red (Ethiopian colours), dark outline
  bold     heavy black outline + solid 3D shadow, the spoken word bright green
  podcast  2 tidy lines for long interviews, the spoken word highlighted
  typewriter letters appear one by one as the phrase is spoken
  impact   words punch in with a small rotation that settles
  retro    white text with a long solid shadow (poster look)
  cinema   elegant: smaller, spaced letters, soft shadow, slow fade

Pure stdlib. Usage (tests / tools):
  python amh_styles.py words.json style out.ass WIDTH HEIGHT
"""
import cmath
import colorsys
import json
import random
import os
import math
import re
import sys

# 1.94.45 Ethiopian conventions: never break a caption or a line inside a date,
# time or amount, or before a punctuation mark (amh_correct ships beside this
# file in every runtime; without it nothing changes).
try:
    from amh_correct import keep_together as _keep_together
except Exception:  # pragma: no cover
    def _keep_together(a, b):
        return False
_PUNCT_ONLY = re.compile("^[\u1361-\u1368.,;:!?\u2026]+$")
# 1.95.78 (Pro looks): a number stays with the word after it ("3 ጊዜ", not "3"
# alone at the end of a caption or a line, or dropped onto the screen before)
_NUM_TOK = re.compile(r"^(?:እስከ|በ|ከ|የ|ለ)?\d[\d.,:\-]*$")
_keep_et = _keep_together


def _keep_together(a, b):
    if _keep_et(a, b):
        return True
    a = str(a or "").strip().lstrip("\x01")
    b = str(b or "").strip().lstrip("\x01")
    return bool(a and b and _NUM_TOK.match(a) and not _PUNCT_ONLY.match(b[0]))

STYLES = ("glide", "spotlight", "bounce", "karaoke", "fill", "highlight", "bold", "podcast", "reveal", "typewriter", "pop", "word", "impact",
          "neon", "retro", "habesha", "cinema", "clean")
YELLOW = "&H0057C8FF"   # 1.94.83: a warm gold (was a loud #FFE500)
BLACK = "&H00000000"
GREEN = "&H0071CC2E"
RED = "&H004A44F0"
CYAN = "&H00FFF04D"
LIME = "&H0097DC3D"     # 1.94.83: mint (was neon #39FF14)
WHITE = "&H00FFFFFF"
VIOLET = "&H00ED3A7C"   # glide's pill (#7C3AED)
SPOT = "&H00FFFFFE"     # spotlight's spoken word (white; the colour option tints it)
GAP_HOLD = 0.6     # a pause shorter than this keeps the phrase on screen
MIN_SHOW = 0.45    # a phrase shows at least this long
FONT = "Noto Sans Ethiopic"
# Amharic fonts shipped in runtime/fonts (all SIL Open Font License):
# id -> family name inside the font files.
FONTS = {
    "sans": "Noto Sans Ethiopic",     # clean, modern (default)
    "menbere": "Menbere",             # rounded, friendly
    "serif": "Noto Serif Ethiopic",   # classic, for documentaries / news
    "abyssinica": "Abyssinica SIL",   # traditional book letters
    # 1.28.0 (owner's pick for TikTok / Reels): Senamirmir fonts are shipped
    # UNMODIFIED (Reserved Font Names), like Abyssinica
    "yebse": "Ethiopic Yebse",        # heavy, blocky
    "washra": "Ethiopic WashRa Bold", # bold, clean
    "agbalumo": "Agbalumo",           # playful, rounded
    "tint": "Ethiopic Tint",          # brush
    "fantuwua": "Ethiopic Fantuwua",  # handwritten
    "jiret": "Ethiopia Jiret",        # book
    "hibur": "Hibur Mono",            # typewriter (TypeHabesha)
    "gothic": "Ethiopic Yigezu Bisrat Gothic",  # ornate
    # 1.94.81: every other free (OFL) Amharic font there is - the rest of the
    # Senamirmir family (unmodified), Google Sans (unmodified) and the other
    # weights of Noto Sans / Noto Serif / Menbere (tools/fonts/make_weights.py)
    "washrasb": "Ethiopic WashRa SemiBold",
    "zelan": "Ethiopic Zelan",
    "hiwua": "Ethiopic Hiwua",
    "wookianos": "Ethiopic Wookianos",
    "goffer": "Ethiopic Yigezu Bisrat Goffer",
    "gsans": "Google Sans",
    "sanslight": "Noto Sans Ethiopic Light",
    "sansmedium": "Noto Sans Ethiopic Medium",
    "sansblack": "Noto Sans Ethiopic Black",
    "sanscond": "Noto Sans Ethiopic Condensed",
    "sanscondblack": "Noto Sans Ethiopic Condensed Black",
    "seriflight": "Noto Serif Ethiopic Light",
    "serifmedium": "Noto Serif Ethiopic Medium",
    "serifblack": "Noto Serif Ethiopic Black",
    "serifcond": "Noto Serif Ethiopic Condensed",
    "menberethin": "Menbere Thin",
    "menberelight": "Menbere Light",
    "menberemedium": "Menbere Medium",
    "sanssemi": "Noto Sans Ethiopic SemiBold",    # slightly narrow, calm: the premium looks
}
# The same letters in small weight steps: a word swells while it is spoken
# (the Voice look). Never offered in the font list.
_VOICE_W = tuple(range(350, 801, 50))
_VOICE_FAM = {w: "Noto Sans Ethiopic " + ("SemiBold" if w == 600 else "V%d" % w) for w in _VOICE_W}
_GOLD_FAM = "Noto Serif Ethiopic V700"
# Thin / light / medium weights are drawn as they are: a style's Bold would
# make libass thicken them and they would look like the regular weight.
NO_BOLD = {"Noto Sans Ethiopic Light", "Noto Sans Ethiopic Medium", "Noto Sans Ethiopic SemiBold", "Noto Serif Ethiopic Light",
           "Noto Serif Ethiopic Medium", "Menbere Thin", "Menbere Light", "Menbere Medium"}

# ----------------------------------------------- English letters (1.94.37)
# Ethiopic fonts draw English badly: Noto Sans Ethiopic has no English
# letters at all (libass falls back to whatever the computer has), and the
# Senamirmir fonts carry monospaced, typewriter-like English. Every English /
# number run in a caption is drawn - and measured - in a matching partner
# font instead, sized so its capitals sit at the height of the Amharic
# letters (factor = 0.96 x Ethiopic letter height / partner cap height, the
# balance Lato already has next to Noto Sans Ethiopic). One line per font:
# (partner family, size factor), or None = the font's own English is right
# (proportional, or the typewriter look on purpose). All partners are OFL,
# shipped unmodified in runtime/fonts.
LATIN_PARTNER = {
    "Noto Sans Ethiopic": ("Lato", 1.0),
    "Menbere": None,
    "Noto Serif Ethiopic": None,
    "Abyssinica SIL": None,
    "Ethiopic Yebse": ("Lato", 1.41),
    "Ethiopic WashRa Bold": ("Lato", 1.23),
    "Agbalumo": None,
    "Ethiopic Tint": ("Caveat Brush", 1.34),
    "Ethiopic Fantuwua": ("Patrick Hand", 1.36),
    "Ethiopia Jiret": ("Noto Serif Ethiopic", 1.11),
    "Hibur Mono": None,                                   # typewriter: monospaced English IS the look
    "Ethiopic Yigezu Bisrat Gothic": ("Noto Serif Ethiopic", 1.36),
    # 1.94.81 (the same rule: 0.96 x the Ethiopic letter height / the partner's cap height)
    "Ethiopic WashRa SemiBold": ("Lato", 1.31),
    "Ethiopic Zelan": ("Lato", 1.3),
    "Ethiopic Hiwua": ("Lato", 1.33),
    "Ethiopic Wookianos": ("Lato", 1.4),
    "Ethiopic Yigezu Bisrat Goffer": ("Noto Serif Ethiopic", 1.5),
    "Google Sans": None,
    "Noto Sans Ethiopic Light": ("Lato", 1.0),
    "Noto Sans Ethiopic Medium": ("Lato", 1.0),
    "Noto Sans Ethiopic Black": ("Lato Black", 1.0),   # 1.95.78: numbers as heavy as the letters
    "Noto Sans Ethiopic Condensed": ("Lato", 1.0),
    "Noto Sans Ethiopic Condensed Black": ("Lato Black", 1.0),
    "Noto Serif Ethiopic Light": None,
    "Noto Serif Ethiopic Medium": None,
    "Noto Serif Ethiopic Black": None,
    "Noto Serif Ethiopic Condensed": None,
    "Menbere Thin": None,
    "Menbere Light": None,
    "Menbere Medium": None,
    _GOLD_FAM: None,
}
LATIN_PARTNER.update((f, None) for f in _VOICE_FAM.values())       # they carry English and numbers of the same weight
# the files of each family libass may be asked for (renders copy only the
# fonts a caption uses: fewer files for libass to read on every preview)
FAMILY_FILES = {
    "Noto Sans Ethiopic": ("NotoSansEthiopic-Regular.ttf", "NotoSansEthiopic-Bold.ttf"),
    "Menbere": ("Menbere-Regular.ttf", "Menbere-Bold.ttf"),
    "Noto Serif Ethiopic": ("NotoSerifEthiopic-Regular.ttf", "NotoSerifEthiopic-Bold.ttf"),
    "Abyssinica SIL": ("AbyssinicaSIL-Regular.ttf",),
    "Ethiopic Yebse": ("yebse.ttf",),
    "Ethiopic WashRa Bold": ("washrab.ttf",),
    "Agbalumo": ("Agbalumo-Regular.ttf",),
    "Ethiopic Tint": ("tint.ttf",),
    "Ethiopic Fantuwua": ("fantuwua.ttf",),
    "Ethiopia Jiret": ("jiret.ttf",),
    "Hibur Mono": ("HiburMono-Regular.ttf",),
    "Ethiopic Yigezu Bisrat Gothic": ("yigezubisratgothic.ttf",),
    "Lato": ("Lato-Regular.ttf", "Lato-Bold.ttf"),
    "Lato Black": ("Lato-Black.ttf",),
    "Caveat Brush": ("CaveatBrush-Regular.ttf",),
    "Patrick Hand": ("PatrickHand-Regular.ttf",),
    # 1.94.81
    "Ethiopic WashRa SemiBold": ("washrasb.ttf",),
    "Ethiopic Zelan": ("zelan.ttf",),
    "Ethiopic Hiwua": ("hiwua.ttf",),
    "Ethiopic Wookianos": ("wookianos.ttf",),
    "Ethiopic Yigezu Bisrat Goffer": ("goffer.ttf",),
    "Google Sans": ("GoogleSans.ttf",),
    "Noto Sans Ethiopic Light": ("NotoSansEthiopic-Light.ttf",),
    "Noto Sans Ethiopic Medium": ("NotoSansEthiopic-Medium.ttf",),
    "Noto Sans Ethiopic Black": ("NotoSansEthiopic-Black.ttf",),
    "Noto Sans Ethiopic Condensed": ("NotoSansEthiopic-CondensedBold.ttf",),
    "Noto Sans Ethiopic Condensed Black": ("NotoSansEthiopic-CondensedBlack.ttf",),
    "Noto Serif Ethiopic Light": ("NotoSerifEthiopic-Light.ttf",),
    "Noto Serif Ethiopic Medium": ("NotoSerifEthiopic-Medium.ttf",),
    "Noto Serif Ethiopic Black": ("NotoSerifEthiopic-Black.ttf",),
    "Noto Serif Ethiopic Condensed": ("NotoSerifEthiopic-CondensedBold.ttf",),
    "Menbere Thin": ("Menbere-Thin.ttf",),
    "Menbere Light": ("Menbere-Light.ttf",),
    "Menbere Medium": ("Menbere-Medium.ttf",),
    _GOLD_FAM: ("NotoSerifEthiopic-V700.ttf",),
}
FAMILY_FILES.update((f, ("NotoSansEthiopic-%s.ttf" % f.rsplit(" ", 1)[1],)) for f in _VOICE_FAM.values())


def fonts_used(script):
    """The font files a script needs (its styles' fonts and every \\fn), or
    None when a family is not known here - then every font is copied."""
    fams = set()
    for ln in script.split("\n"):
        if ln.startswith("Style: "):
            f = ln[7:].split(",")
            if len(f) > 1:
                fams.add(f[1].strip())
    for m in re.finditer(r"\\fn([^\\}]+)", script):
        fams.add(m.group(1).strip())
    files = set()
    for fam in fams:
        if fam not in FAMILY_FILES:
            return None
        files.update(FAMILY_FILES[fam])
    return files


# ── The editor's own fonts (1.94.81) ────────────────────────────────────────
# "＋ Add a font file" in the panel copies a .ttf / .otf into Documents /
# AmharicCaptions / Fonts (the Studio editor's folder too). A caption that
# uses one says opts.font = "u:<file name>" and opts.ufonts = that folder;
# the file is read here (plain Python, no fontTools in the product) for what
# the styles need: its family name, each letter's width and where the
# Amharic letters sit - the same facts make_metrics.py writes for ours.
USER_FILES = {}                      # file name -> full path (copied into renders)


def _sfnt_facts(path):
    """A TrueType / OpenType font (or a collection's first face) -> the
    metrics entry amh_styles uses, plus 'family'; None if it is not a font
    with Amharic letters."""
    import struct
    with open(path, "rb") as fh:
        data = fh.read(40 * 1024 * 1024)
    u16 = lambda o: struct.unpack_from(">H", data, o)[0]
    i16 = lambda o: struct.unpack_from(">h", data, o)[0]
    u32 = lambda o: struct.unpack_from(">I", data, o)[0]
    base = u32(12) if data[:4] == b"ttcf" else 0
    if data[base:base + 4] not in (b"\x00\x01\x00\x00", b"OTTO", b"true"):
        return None
    tables = {}
    for i in range(u16(base + 4)):
        r = base + 12 + 16 * i
        tables[data[r:r + 4].decode("latin-1")] = (u32(r + 8), u32(r + 12))
    for need in ("head", "hhea", "hmtx", "cmap", "name", "maxp"):
        if need not in tables:
            return None
    upm = u16(tables["head"][0] + 18)
    loc_long = i16(tables["head"][0] + 50) == 1
    nglyphs = u16(tables["maxp"][0] + 4)
    nhm = u16(tables["hhea"][0] + 34)
    hm = tables["hmtx"][0]
    advs = [u16(hm + 4 * i) for i in range(nhm)]
    adv_of = lambda g: advs[g] if g < nhm else advs[-1]
    # cmap: the Windows Unicode subtable (format 12 if there, else 4)
    cm = tables["cmap"][0]
    best = None
    for i in range(u16(cm + 2)):
        pid, eid, off = u16(cm + 4 + 8 * i), u16(cm + 6 + 8 * i), u32(cm + 8 + 8 * i)
        fmt = u16(cm + off)
        if pid in (0, 3) and fmt in (4, 12) and (best is None or fmt > best[0]):
            best = (fmt, cm + off)
    if not best:
        return None
    cmap = {}
    fmt, t = best
    if fmt == 12:
        for i in range(u32(t + 12)):
            s, e, g = u32(t + 16 + 12 * i), u32(t + 20 + 12 * i), u32(t + 24 + 12 * i)
            for cp in range(s, min(e, 0xFFFF) + 1):
                cmap[cp] = g + cp - s
    else:
        seg = u16(t + 6) // 2
        ends, starts = t + 14, t + 16 + 2 * seg
        deltas, ranges = starts + 2 * seg, starts + 4 * seg
        for i in range(seg):
            s, e = u16(starts + 2 * i), u16(ends + 2 * i)
            d, ro = i16(deltas + 2 * i), u16(ranges + 2 * i)
            for cp in range(s, e + 1):
                if cp == 0xFFFF:
                    continue
                if ro:
                    a = ranges + 2 * i + ro + 2 * (cp - s)
                    g = u16(a) if a + 2 <= len(data) else 0
                    g = (g + d) & 0xFFFF if g else 0
                else:
                    g = (cp + d) & 0xFFFF
                if g:
                    cmap[cp] = g
    if not any(0x1200 <= cp <= 0x137F for cp in cmap):
        return None
    # the family name (name ID 1, the one libass and Premiere match), Windows first
    nm = tables["name"][0]
    strs = nm + u16(nm + 4)
    family = None
    for i in range(u16(nm + 2)):
        r = nm + 6 + 12 * i
        pid, eid, lang, nid, ln, off = (u16(r + 2 * k) for k in range(6))
        if nid != 1:
            continue
        raw = data[strs + off:strs + off + ln]
        txt = raw.decode("utf-16-be", "replace") if pid in (0, 3) else raw.decode("latin-1")
        if txt.strip() and (family is None or pid == 3):
            family = txt.strip()
    if not family or "," in family or "\\" in family or "{" in family:
        return None
    if "OS/2" in tables:
        o2 = tables["OS/2"][0]
        asc, desc = u16(o2 + 74), u16(o2 + 76)
        cap = u16(o2 + 88) if u16(o2) >= 2 and tables["OS/2"][1] >= 90 else 0
    else:
        asc, desc, cap = i16(tables["hhea"][0] + 4), -i16(tables["hhea"][0] + 6), 0
    em = (asc + desc) or upm
    # where the Amharic letters really are: the glyph boxes (TrueType); a
    # CFF font (.otf) has none here - its cap height or 70 % of the ascent
    tops, bottoms = [], []
    if "glyf" in tables and "loca" in tables:
        gl, lo = tables["glyf"][0], tables["loca"][0]
        for cp in range(0x1200, 0x1380):
            g = cmap.get(cp)
            if not g or g >= nglyphs:
                continue
            a = u32(lo + 4 * g) if loc_long else 2 * u16(lo + 2 * g)
            b = u32(lo + 4 * g + 4) if loc_long else 2 * u16(lo + 2 * g + 2)
            if b > a:
                bottoms.append(i16(gl + a + 4))
                tops.append(i16(gl + a + 8))
    if tops:
        tops.sort()
        bottoms.sort()
        top, bottom = tops[len(tops) // 2], bottoms[len(bottoms) // 2]
    else:
        top, bottom = (cap or int(asc * 0.7)), 0
    adv = {str(cp): adv_of(g) for cp, g in cmap.items() if cp < 0x10000}
    widths = sorted(adv.values()) or [upm // 2]
    return {"family": family, "em": em, "ascent": asc, "descent": desc, "fallback": widths[len(widths) // 2],
            "ink_top": top, "ink_bottom": bottom, "upm": upm, "adv": adv}


def user_font(name, folder):
    """Register the editor's font file `name` (in `folder`) and return its
    FONTS id ("u:<name>"), or None when it cannot be used."""
    name = os.path.basename(name or "")
    fid = "u:" + name
    if fid in FONTS:
        return fid
    path = os.path.join(folder or "", name)
    if not name.lower().endswith((".ttf", ".otf", ".ttc")) or not os.path.isfile(path):
        return None
    try:
        f = _sfnt_facts(path)
    except Exception:
        f = None
    if not f or f["family"] in FAMILY_FILES:       # not a font, no Amharic, or the name of one of ours
        return None
    m = _metrics()
    base = m.get("Noto Sans Ethiopic|1")
    ink = lambda x: (x["ink_top"] - x["ink_bottom"]) / float(x["em"] or 1)
    if base and ink(f) > 0:
        f["scale"] = round(max(0.7, min(1.8, ink(base) / ink(f))), 3)
    else:
        f["scale"] = 1.0
    fam = f.pop("family")
    m["%s|0" % fam] = m["%s|1" % fam] = f
    FONTS[fid] = fam
    FAMILY_FILES[fam] = (name,)
    LATIN_PARTNER[fam] = None                    # its own English letters
    USER_FILES[name] = path
    return fid


def font_check(path):
    """{ok, family} for a font file the editor wants to add, else {ok: False,
    error, why}: why = "notfont" | "noamharic" | "ours"."""
    try:
        f = _sfnt_facts(path)
    except Exception:
        f = None
    if f is None:
        try:
            ok_font = open(path, "rb").read(4) in (b"\x00\x01\x00\x00", b"OTTO", b"true", b"ttcf")
        except Exception:
            ok_font = False
        return {"ok": False, "why": "noamharic" if ok_font else "notfont",
                "error": "that font has no Amharic letters" if ok_font else "that is not a font file"}
    if f["family"] in FAMILY_FILES:
        return {"ok": False, "why": "ours", "error": "that font is already in the list", "family": f["family"]}
    return {"ok": True, "family": f["family"]}


def _use_user_font(opts):
    """opts.font "u:<file>" + opts.ufonts -> registered (or the default font)."""
    if isinstance(opts, dict) and str(opts.get("font") or "").startswith("u:"):
        fid = user_font(opts["font"][2:], opts.get("ufonts"))
        opts = dict(opts, font=fid or "sans")
    return opts


# an English / number run: starts and ends on a letter or digit (trailing
# . , ! ? % allowed), spaces only between two such words
LATIN_RUN = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9'\u2019&$#@+/\-]|[.,:;!?%](?![A-Za-z0-9])|[.,:;](?=[A-Za-z0-9])| (?=[A-Za-z0-9]))*")


def _fs_num(x):
    return ("%.1f" % x).rstrip("0").rstrip(".")


def _latin_plain(seg, font, size, drawing):
    part = LATIN_PARTNER.get(font)
    if drawing or not part or not seg:
        return seg
    pf, k = part
    out = []
    for piece in re.split(r"(\\[Nnh])", seg):              # ASS line breaks / hard spaces stay as they are
        if piece.startswith("\\"):
            out.append(piece)
            continue
        out.append(LATIN_RUN.sub(lambda m: "{\\fn%s\\fs%s}%s{\\fn%s\\fs%s}" % (pf, _fs_num(size * k), m.group(0), font, _fs_num(size)), piece))
    return "".join(out)


def _latin_text(text, font, size):
    """One Dialogue text: English runs in the partner font. Follows the line's
    own \\fn / \\fs / \\p (vector drawings are never touched) / \\r."""
    res, pos = [], 0
    cur_font, cur_size, drawing = font, size, False
    for m in re.finditer(r"\{[^}]*\}", text):
        res.append(_latin_plain(text[pos:m.start()], cur_font, cur_size, drawing))
        blk = m.group(0)
        res.append(blk)
        for t in re.finditer(r"\\(fn|fs|p|r)([^\\}]*)", blk):
            tag, val = t.group(1), t.group(2)
            if tag == "fn" and val.strip():
                cur_font = val.strip()
            elif tag == "fs":
                mm = re.match(r"(\d+(?:\.\d+)?)", val)
                if mm:
                    cur_size = float(mm.group(1))
            elif tag == "p":
                mm = re.match(r"(\d+)", val)
                if mm:
                    drawing = int(mm.group(1)) > 0
            elif tag == "r" and not re.match(r"[a-z]", val):
                cur_font, cur_size = font, size
        pos = m.end()
    res.append(_latin_plain(text[pos:], cur_font, cur_size, drawing))
    return "".join(res)


def _latin_partners(script):
    """The whole script: every Dialogue line's English runs in its style
    font's partner (see LATIN_PARTNER)."""
    styles, out = {}, []
    for ln in script.split("\n"):
        if ln.startswith("Style: "):
            f = ln[7:].split(",")
            if len(f) > 2:
                try:
                    styles[f[0]] = (f[1], float(f[2]))
                except ValueError:
                    pass
        elif ln.startswith("Dialogue: "):
            parts = ln.split(",", 9)
            if len(parts) == 10 and parts[3] in styles:
                parts[9] = _latin_text(parts[9], *styles[parts[3]])
                ln = ",".join(parts)
        out.append(ln)
    return "\n".join(out)


# "Install Amharic fonts on this PC" (1.28.0): the shipped files and the
# names Windows lists them under, so Premiere's own titles, CapCut and
# DaVinci can use them too
FONT_INSTALL = [
    ("NotoSansEthiopic-Regular.ttf", "Noto Sans Ethiopic Regular"), ("NotoSansEthiopic-Bold.ttf", "Noto Sans Ethiopic Bold"),
    ("NotoSerifEthiopic-Regular.ttf", "Noto Serif Ethiopic Regular"), ("NotoSerifEthiopic-Bold.ttf", "Noto Serif Ethiopic Bold"),
    ("Menbere-Regular.ttf", "Menbere Regular"), ("Menbere-Bold.ttf", "Menbere Bold"),
    ("AbyssinicaSIL-Regular.ttf", "Abyssinica SIL Regular"),
    ("yebse.ttf", "Ethiopic Yebse"), ("washrab.ttf", "Ethiopic WashRa Bold"), ("Agbalumo-Regular.ttf", "Agbalumo Regular"),
    ("tint.ttf", "Ethiopic Tint"), ("fantuwua.ttf", "Ethiopic Fantuwua"), ("jiret.ttf", "Ethiopia Jiret"),
    ("HiburMono-Regular.ttf", "Hibur Mono Regular"), ("yigezubisratgothic.ttf", "Ethiopic Yigezu Bisrat Gothic"),
    # 1.94.81
    ("washrasb.ttf", "Ethiopic WashRa SemiBold"), ("zelan.ttf", "Ethiopic Zelan"), ("hiwua.ttf", "Ethiopic Hiwua"),
    ("wookianos.ttf", "Ethiopic Wookianos"), ("goffer.ttf", "Ethiopic Yigezu Bisrat Goffer"),
    ("GoogleSans.ttf", "Google Sans"),
    ("NotoSansEthiopic-Light.ttf", "Noto Sans Ethiopic Light"), ("NotoSansEthiopic-Medium.ttf", "Noto Sans Ethiopic Medium"),
    ("NotoSansEthiopic-Black.ttf", "Noto Sans Ethiopic Black"), ("NotoSansEthiopic-CondensedBold.ttf", "Noto Sans Ethiopic Condensed Bold"),
    ("NotoSansEthiopic-CondensedBlack.ttf", "Noto Sans Ethiopic Condensed Black"),
    ("NotoSerifEthiopic-Light.ttf", "Noto Serif Ethiopic Light"), ("NotoSerifEthiopic-Medium.ttf", "Noto Serif Ethiopic Medium"),
    ("NotoSerifEthiopic-Black.ttf", "Noto Serif Ethiopic Black"), ("NotoSerifEthiopic-CondensedBold.ttf", "Noto Serif Ethiopic Condensed Bold"),
    ("Menbere-Thin.ttf", "Menbere Thin"), ("Menbere-Light.ttf", "Menbere Light"), ("Menbere-Medium.ttf", "Menbere Medium"),
    ("NotoSansEthiopic-SemiBold.ttf", "Noto Sans Ethiopic SemiBold"),
    # 1.95.70: for DaVinci - Noto Sans Ethiopic Bold has no digits or Latin letters
    ("AmharicCaptionsSans-Bold.ttf", "Amharic Captions Sans Bold"),
    # Amharic readable in CapCut's own text box and lists (tools/fonts/make_capcut_font.py)
    ("AmharicForCapCut-Regular.ttf", "0 Amharic"),
]
WIN_ONLY_FONTS = {"0 Amharic"}


def install_fonts(src):
    """Copy the shipped fonts into THIS user's font folder (no administrator):
    Windows %LOCALAPPDATA%\\Microsoft\\Windows\\Fonts + the per-user font list in
    the registry (and loaded right away for running apps), Mac ~/Library/Fonts,
    Linux ~/.local/share/fonts. A font already there with the same size is
    left alone. Tests: AMH_FONT_INSTALL_DIR / AMH_FONT_REG_KEY redirect both.
    -> {"installed": [...], "already": [...], "failed": [...], "dir": ...}"""
    import shutil
    test_dir = os.environ.get("AMH_FONT_INSTALL_DIR")
    if test_dir:
        dest = test_dir
    elif sys.platform == "win32":
        dest = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "Microsoft", "Windows", "Fonts")
    elif sys.platform == "darwin":
        dest = os.path.expanduser("~/Library/Fonts")
    else:
        dest = os.path.expanduser("~/.local/share/fonts")
    os.makedirs(dest, exist_ok=True)
    res = {"installed": [], "already": [], "failed": [], "dir": dest}
    reg = None
    if sys.platform == "win32":
        try:
            import winreg
            key = os.environ.get("AMH_FONT_REG_KEY") or r"Software\Microsoft\Windows NT\CurrentVersion\Fonts"
            reg = winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_SET_VALUE)
        except Exception:
            reg = None
    for fname, name in FONT_INSTALL:
        if name in WIN_ONLY_FONTS and sys.platform != "win32":
            continue
        s = os.path.join(src, fname)
        if not os.path.isfile(s):
            continue
        d = os.path.join(dest, fname)
        try:
            if os.path.isfile(d) and os.path.getsize(d) == os.path.getsize(s):
                res["already"].append(name)
            else:
                shutil.copyfile(s, d)
                res["installed"].append(name)
            if reg is not None:
                import winreg
                winreg.SetValueEx(reg, name + " (TrueType)", 0, winreg.REG_SZ, d)
                if not test_dir:
                    # running apps see it now (Premiere may still need a restart)
                    import ctypes
                    ctypes.windll.gdi32.AddFontResourceW(d)
        except Exception as e:
            res["failed"].append("%s: %s" % (name, e))
    if reg is not None:
        try:
            import winreg
            winreg.CloseKey(reg)
            if not test_dir:
                import ctypes
                ctypes.windll.user32.SendMessageTimeoutW(0xFFFF, 0x001D, 0, 0, 0x0002, 1000, None)   # WM_FONTCHANGE
        except Exception:
            pass
    return res


def _ts(t):
    t = max(0.0, float(t))
    cs = int(round(t * 100))
    return "%d:%02d:%02d.%02d" % (cs // 360000, cs // 6000 % 60, cs // 100 % 60, cs % 100)


def _drawn_at(t):
    """The time as the script has it (hundredths): the cut uses the very same."""
    return round(int(round(max(0.0, float(t)) * 100)) / 100.0, 6)


def _secs(ts):
    h, m, s = ts.split(":")
    return int(h) * 3600 + int(m) * 60 + float(s)


def _clean(text):
    # ASS control characters must not come from the captions.
    return str(text).replace("\\", "").replace("{", "(").replace("}", ")").replace("\n", " ").strip()


# 1.94.62 (E2): the end time of every caption's last word (rounded) - a
# phrase never runs from one caption into the next. Set by words_from_cues;
# _CUE_SIG says which word list it belongs to (build() uses it only then).
_CUE_ENDS = frozenset()
_CUE_SIG = None


def _words_sig(words):
    return (len(words), round(float(words[0][1]), 3), round(float(words[-1][2]), 3)) if words else None


def _real_times(c, raw, s, e):
    """The engine's word times of cue c (its 4th item: [[start, end], ...], one
    per word of the text) on the caption's own words, punctuation-only tokens
    joined to the word before; None when they do not fit (edited text)."""
    wt = c[3] if len(c) > 3 else None
    if not isinstance(wt, (list, tuple)) or len(wt) != len(raw):
        return None
    try:
        tt = [(float(a), float(b)) for a, b in wt]
    except (TypeError, ValueError):
        return None
    out, prev = [], s
    for i, p in enumerate(raw):
        a, b = max(s, min(e, tt[i][0])), max(s, min(e, tt[i][1]))
        if _PUNCT_ONLY.match(p) and out:
            out[-1][1] = max(out[-1][1], b)
            continue
        if a < prev - 0.05 or b < a or tt[i][0] > e + 0.3 or tt[i][1] < s - 0.3:
            return None
        out.append([max(a, prev), max(b, a, prev)])
        prev = out[-1][1]
    return out


def words_from_cues(cues):
    """[(text, start, end)] per word. A cue with several words (grouped
    captions, or text edited in the review) shares its time by letters -
    1.94.62: unless the cue carries the engine's own word times (4th item)."""
    global _CUE_ENDS, _CUE_SIG
    out = []
    ends = set()
    for c in cues:
        text, s, e = c[0], float(c[1]), float(c[2])
        raw = _clean(text).split()
        real = _real_times(c, raw, s, e) if e > s else None
        parts = []
        for p in raw:
            # a mark typed as its own word ("ነው ።") belongs to the word before
            # it - also the last word of the caption before
            if _PUNCT_ONLY.match(p) and (parts or out):
                if parts:
                    parts[-1] += p
                else:
                    out[-1] = (out[-1][0] + p,) + tuple(out[-1][1:])
            elif p:
                parts.append(p)
        if not parts or e <= s:
            continue
        if real is not None and len(real) == len(parts):
            for i, p in enumerate(parts):
                # a word is shown until the next one starts (the last: to the caption's end)
                end = real[i + 1][0] if i + 1 < len(parts) else e
                out.append((p, real[i][0], max(real[i][0] + 0.04, end)))
        else:
            total = sum(len(p) for p in parts)
            t = s
            for i, p in enumerate(parts):
                end = e if i == len(parts) - 1 else t + (e - s) * len(p) / total
                out.append((p, t, end))
                t = end
        ends.add(round(out[-1][2], 3))
    _CUE_ENDS = frozenset(ends)
    _CUE_SIG = _words_sig(out)
    return out


# 1.94.63 (E2b): text on tall video (9:16, 4:5) 1.3x bigger - it was sized for
# the narrow width and read small on a phone (bold: 4.3% of the frame height).
# AMH_PORTRAIT_K sets it (1.0 = as before).
try:
    PORTRAIT_K = max(0.5, min(2.0, float(os.environ.get("AMH_PORTRAIT_K", "1.3"))))
except ValueError:
    PORTRAIT_K = 1.3
# how wide a caption line may be: wide video 92% of the frame; tall video 80%,
# clear of TikTok / Reels / Shorts' buttons down the right side
FIT_WIDE, FIT_TALL = 0.92, 0.80
_TAG = re.compile(r"\{[^}]*\}")
_FS = re.compile(r"\\fs(\d+(?:\.\d+)?)")


def _fit_lines(script, width, height):
    """1.94.63 (E2b): a caption line wider than the frame allows is drawn
    smaller - that line only, every font size in it by the same factor (the
    Latin partner font's too); the others keep their full size. Before, one
    long phrase made every caption of the video smaller (legacy looks), or ran
    off the frame ('modern', a long two-word line)."""
    lim = width * (FIT_TALL if height > width else FIT_WIDE)
    styles = {}
    for ln in script.split("\n"):
        if ln.startswith("Style: "):
            f = ln[7:].split(",")
            try:
                styles[f[0]] = (f[1], float(f[2]), f[7].strip() == "-1")
            except (IndexError, ValueError):
                pass
    out = []
    for ln in script.split("\n"):
        if not ln.startswith("Dialogue: "):
            out.append(ln)
            continue
        p = ln.split(",", 9)
        st = styles.get(p[3])
        if len(p) < 10 or not st:
            out.append(ln)
            continue
        font, size, bold = st
        base = size
        head = _TAG.match(p[9])
        if head:
            mm = _FS.search(head.group(0))
            if mm:
                base = float(mm.group(1))
        vis = _TAG.sub("", p[9]).replace("\\h", " ")
        widest = max([_text_w(x, font, base, bold) for x in vis.split("\\N") if x.strip()] + [0.0])
        if widest <= lim:
            out.append(ln)
            continue
        k = lim / widest
        text = _FS.sub(lambda q: "\\fs%s" % _fs_num(float(q.group(1)) * k), p[9])
        if not (head and _FS.search(head.group(0))):
            text = "{\\fs%s}" % _fs_num(size * k) + text
        p[9] = text
        out.append(",".join(p))
    return "\n".join(out)


_SENT_END = re.compile("[\u1362\u1367?!]$")


def _phrases(words, size, o=None):
    """Groups of up to `size` words; a long pause starts a new group. Two
    lines (o["lines"] == 2, 1.50) hold about twice the words."""
    if o and o.get("lines") == 2 and size >= 2:
        size = min(10, size * 2)
    ends = (o or {}).get("_ends") or frozenset()
    if ends and size >= 2:
        return _phrases_by_caption(words, size, ends)
    out, cur = [], []
    for w in words:
        # 1.94.45: a full group still takes the next word (up to 3 more) when the
        # break would split a date / time / amount (መስከረም | 17, 500 | ብር).
        # Not for one word at a time: those styles draw exactly one word.
        full = len(cur) >= size and not (size >= 2 and len(cur) < size + 3 and (
            _keep_together(cur[-1][0], w[0]) or cur[-1][0].lstrip(EM) in _L_NO_END))
        # 1.95.60 a sentence's end ends the group too (no "ለት። ነገር" on one screen)
        if cur and (full or w[1] - cur[-1][2] > GAP_HOLD or (size >= 2 and _SENT_END.search(cur[-1][0]))):
            out.append(cur)
            cur = []
        cur.append(w)
    if cur:
        out.append(cur)
    return out


def _even_chunks(g, size):
    """A caption longer than a phrase, in parts as even as possible (4 words,
    size 3 -> 2 + 2, never 3 + a lone word), never cut inside a date / time /
    amount (1.94.45: 500 | ሺህ ብር)."""
    out, rem = [], list(g)
    while len(rem) > size:
        k = -(-len(rem) // size)
        target = len(rem) / float(k)
        best = None
        for i in range(1, size + 1):
            if len(rem) - i < 1:
                break
            cost = (100 if _keep_together(rem[i - 1][0], rem[i][0]) else 0) + abs(i - target)
            if rem[i - 1][0].lstrip(EM) in _L_NO_END:
                cost += 3                     # 1.95.80 "ዛሬ ስለ | ህይወታችን": ስለ goes with its word
            if best is None or cost < best[0]:
                best = (cost, i)
        i = best[1]
        out.append(rem[:i])
        rem = rem[i:]
    if rem:
        out.append(rem)
    return out


def _phrases_by_caption(words, size, ends):
    """1.94.62 (E2): phrases made of the editor's captions. Whole captions go
    together while they fit (a look that shows 5 words still shows them); a
    longer caption is cut in even parts; a phrase never starts inside a caption
    or runs past a sentence mark (። ? !) or a long pause. Before, a phrase was
    the next N words: 'እንነጋገራለን በ2018' - one caption's last word with the
    next one's first - was on screen before '2018' was said."""
    caps, cur = [], []
    for w in words:
        cur.append(w)
        if round(float(w[2]), 3) in ends:
            caps.append(cur)
            cur = []
    if cur:
        caps.append(cur)
    out, ph = [], []
    for g in caps:
        if ph and (g[0][1] - ph[-1][2] > GAP_HOLD or _SENT_END.search(ph[-1][0]) or len(ph) + len(g) > size):
            out.append(ph)
            ph = []
        if len(g) > size:
            parts = []
            for piece in _split_sentences(g):
                parts.extend(_even_chunks(piece, size) if len(piece) > size else [piece])
            out.extend(parts[:-1])
            ph = list(parts[-1])
        else:
            ph.extend(g)
    if ph:
        out.append(ph)
    return out


def _split_sentences(g):
    out, cur = [], []
    for w in g:
        cur.append(w)
        if _SENT_END.search(w[0]):
            out.append(cur)
            cur = []
    if cur:
        out.append(cur)
    return out


# every phrase's (start, end) of the last build(), when render() asks for it:
# one Premiere clip per phrase (1.27.0), so each caption can be moved,
# trimmed or deleted on its own and redrawn alone after an edit
_SPAN_LOG = None
# one caption drawn again alone: the second its clip on the timeline ends (it was
# held over a short pause); None = nothing after it is known
_HOLD_TO = None


def _spans(groups):
    """(start, end) per group: held until the next group when the pause is
    short, and at least MIN_SHOW long (never overlapping the next one)."""
    spans = []
    for i, g in enumerate(groups):
        s, e = g[0][1], max(g[-1][2], g[0][1] + MIN_SHOW)
        if i + 1 < len(groups):
            nxt = groups[i + 1][0][1]
            if nxt - g[-1][2] <= GAP_HOLD:
                e = nxt
            e = min(e, nxt)
        elif _HOLD_TO and e < _HOLD_TO <= g[-1][2] + GAP_HOLD + 0.1:
            e = _HOLD_TO           # drawn alone: it stays until the next caption, like its neighbours
        spans.append((s, max(e, s + 0.05)))
    if _SPAN_LOG is not None:
        _SPAN_LOG.extend(spans)
    return spans


def _header(width, height, style_line):
    return ("[Script Info]\nScriptType: v4.00+\nPlayResX: %d\nPlayResY: %d\nWrapStyle: 2\n"
            "ScaledBorderAndShadow: yes\n\n[V4+ Styles]\n"
            "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
            "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
            "Alignment, MarginL, MarginR, MarginV, Encoding\n%s\n\n[Events]\n"
            "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n") % (width, height, style_line)


SIZES = {"s": 0.8, "m": 1.0, "l": 1.2, "xl": 1.45}
POSITIONS = ("bottom", "middle", "top", "safe")
NO_BOX = ("highlight", "neon", "retro", "clean", "glide", "spotlight", "bounce")
SELF_PLACED = ("glide", "spotlight", "bounce", "highlight")
# Entrance animations (Customize): "auto" = the style's own.
ANIMS = ("auto", "none", "fade", "slide", "drop", "pop", "zoom", "blur",
         # 1.40 animation pack (our own, in the spirit of TikTok editors' favourites)
         "typewriter", "wave", "slidecolor", "shake", "glow", "blurzoom",
         # 1.73 motion pack (our own takes on the moves editors love)
         "bounce", "flicker", "snap", "rampup", "fadeup")
# letter by letter: drawn by _letters() after the ★ words are coloured
LETTER_ANIMS = ("typewriter", "wave")


def _ass_color(hexrgb, default):
    """'#RRGGBB' -> ASS '&H00BBGGRR' (default when missing or not a colour)."""
    m = re.match(r"^#?([0-9a-fA-F]{6})$", str(hexrgb or ""))
    if not m:
        return default
    v = m.group(1).upper()
    return "&H00%s%s%s" % (v[4:6], v[2:4], v[0:2])


SIZE_RANGE = (0.6, 1.8)
Y_RANGE = (0.10, 0.97)


def _num(v, lo, hi):
    """A number inside lo..hi, else None (bools and text are not numbers)."""
    if isinstance(v, bool):
        return None
    try:
        v = float(v)
    except (TypeError, ValueError):
        return None
    return min(hi, max(lo, v)) if v == v else None


def options(opts):
    """Clean customize options: colour (the highlight), text, size s/m/l/xl
    or a number 0.6-1.8 (the Size slider, 1.32), pos bottom/middle/top/safe,
    y = where the caption's bottom edge sits (0-1 of the frame height from
    the top; dragged in the Studio player, 1.32 - wins over pos), words 1-5
    (0 = the style's own), box, font (an id of FONTS), anim (of ANIMS),
    lines 1 / 2 (1.50: two balanced lines per caption)."""
    o = opts or {}
    words = o.get("words")
    try:
        words = int(words)
    except (TypeError, ValueError):
        words = 0
    k = SIZES.get(o.get("size")) if isinstance(o.get("size"), str) else _num(o.get("size"), *SIZE_RANGE)
    return {
        "color": _ass_color(o.get("color"), None),
        "text": _ass_color(o.get("text"), None),
        "size": o.get("size") if o.get("size") in SIZES else "m",
        "k": k if k else 1.0,
        "y": _num(o.get("y"), *Y_RANGE),
        "pos": o.get("pos") if o.get("pos") in POSITIONS else "bottom",
        "words": words if 1 <= words <= 5 else 0,
        "box": bool(o.get("box")),
        "font": o.get("font") if o.get("font") in FONTS else "sans",
        "anim": o.get("anim") if o.get("anim") in ANIMS else "auto",
        "emph": "off" if o.get("emph") == "off" else "auto",
        "lines": 2 if str(o.get("lines")) == "2" else 1,
        # 1.94.40 Outline & shadow, Box (None = the look's own): sizes are x the
        # font size, colours '#RRGGBB', box opacity 0.1-1, corner radius x size
        "outline": _num(o.get("outline"), 0.0, 0.15),
        "outline_col": _hex_or_none(o.get("outline_col")),
        "shadow": _num(o.get("shadow"), 0.0, 0.15),
        "box_col": _hex_or_none(o.get("box_col")),
        "box_a": _num(o.get("box_a"), 0.1, 1.0),
        "box_r": _num(o.get("box_r"), 0.0, 0.6),
    }


def _hex_or_none(v):
    m = re.match(r"^#?([0-9a-fA-F]{6})$", str(v or ""))
    return ("#" + m.group(1).upper()) if m else None


def _look_overrides(look, o):
    """A template's look with the editor's Outline & shadow and Box settings."""
    look = dict(look)
    if o.get("outline") is not None:
        look["outline_w"] = o["outline"]
    if o.get("outline_col"):
        look["outline"] = o["outline_col"]
    if o.get("shadow") is not None:
        look["shadow_w"] = o["shadow"]
    if o.get("box_col") and (o.get("box") or look.get("box")):
        look["box"] = o["box_col"]
    if o.get("box_a") is not None:
        look["box_a"] = o["box_a"]
    if o.get("box_r") is not None:
        look["box_r"] = o["box_r"]
    return look


def _apply_layout(script, style, width, height, o):
    """Position and box on the finished script (style lines + \\pos tags).
    A dragged height (o["y"]) puts the caption's bottom edge exactly there:
    bottom-aligned style lines, \\pos lines anchored at their bottom."""
    h = float(height)
    portrait = height > width
    pos = o["pos"]
    y = o.get("y")
    out = []
    for line in script.split("\n"):
        if line.startswith("Style: "):
            f = line[7:].split(",")
            # f: 0 Name,1 Font,2 Size,3 Prim,4 Sec,5 Outline,6 Back,7 Bold,8 It,9 Und,10 Strike,
            #    11 ScX,12 ScY,13 Spacing,14 Angle,15 BorderStyle,16 Outline,17 Shadow,18 Align,
            #    19 ML,20 MR,21 MV,22 Enc
            if y is not None:
                f[18], f[21] = "2", str(round(h * (1 - y)))
            elif pos == "middle":
                f[18], f[21] = "5", "0"
            elif pos == "top":
                f[18], f[21] = "8", str(round(h * 0.08))
            elif pos == "safe":
                f[18], f[21] = "2", str(round(h * (0.30 if portrait else 0.16)))
            size = float(f[2])
            if f[1].strip() in NO_BOLD:          # 1.94.81: a thin / light / medium weight stays thin
                f[7] = "0"
            if f[15] != "3":                     # 1.94.40: the editor's outline / shadow
                if o.get("outline") is not None:
                    f[16] = "%.1f" % (size * o["outline"])
                if o.get("outline_col"):
                    f[5] = _ass_color(o["outline_col"], f[5])
                if o.get("shadow") is not None:
                    f[17] = "%.1f" % (size * o["shadow"])
            if o["box"] and style not in NO_BOX and style not in TEMPLATES:
                box = _ass_color_a(o.get("box_col") or "#000000", o["box_a"] if o.get("box_a") is not None else 0.75, "&H40000000")
                f[15], f[5], f[16], f[17] = "3", box, "%.1f" % (size * 0.28), "0"
            line = "Style: " + ",".join(f)
        elif line.startswith("Dialogue") and "\\pos(" in line and (pos != "bottom" or y is not None) \
                and style not in SELF_PLACED and style not in TEMPLATES:
            py = y if y is not None else {"middle": 0.50, "top": 0.18, "safe": 0.62 if portrait else 0.70}[pos]
            line = re.sub(r"\\pos\((\d+),\d+\)", lambda m: "\\pos(%s,%d)" % (m.group(1), round(h * py)), line, count=1)
        out.append(line)
    return "\n".join(out)


def caption_bottom(script, style, width, height, o):
    """Where the caption's bottom edge sits (0-1 from the top) - for the
    Studio's drag handle. Exact for a dragged height and for bottom-aligned
    lines, close for the others (the handle only needs a starting point)."""
    if o.get("y") is not None:
        return o["y"]
    h = float(height)
    portrait = height > width
    pos = o["pos"]
    if style in TEMPLATES:
        look = template(style)
        size, _font = _tpl_size(look, width, height, o)
        for line in script.split("\n"):
            if line.startswith("Style: S,"):
                size = float(line[7:].split(",")[2])     # the font the editor picked
                break
        _cx, cy = _tpl_pos(size, width, height, o, 0.24 if portrait else 0.10)
        return min(0.99, (cy + size * 0.62) / h)
    if style in SELF_PLACED:
        return {"bottom": 1 - (0.24 if portrait else 0.10), "safe": 1 - (0.30 if portrait else 0.16),
                "middle": 0.54, "top": 0.15}[pos]
    for line in script.split("\n"):
        if line.startswith("Style: "):
            f = line[7:].split(",")
            fs, mv = float(f[2]), float(f[21])
            if "\\pos(" in script and pos != "bottom":
                py = {"middle": 0.50, "top": 0.18, "safe": 0.62 if portrait else 0.70}[pos]
                return min(0.99, py + fs * 0.6 / h)
            if pos == "middle":
                return 0.5 + fs * 0.6 / h
            if pos == "top":
                return mv / h + fs * 1.25 / h
            if style == "word":
                return min(0.99, (0.62 if portrait else 0.75) + fs * 0.6 / h)
            return 1 - mv / h
    return 0.85


# ── Emphasis words (1.16.16) ────────────────────────────────────────────────
# A word that should POP: the editor wraps it in *asterisks* in the review
# ("*5,000 ብር*" = two words), and in "auto" numbers / money / percent pop by
# themselves. The word is drawn in the accent colour and EMPH_SCALE % bigger -
# the same size for the whole phrase, so nothing moves when the next word is
# spoken (the size is never animated inside a line).
EM = "\x01"
EMPH_SCALE = 115
_EMPH_WORDS = ("ብር", "ዶላር", "ሚሊዮን", "ቢሊዮን", "ሺህ", "ሺ", "ፐርሰንት", "በመቶ", "birr", "million", "billion")
_EMPH_NUM = re.compile("[0-9\u1369-\u137c%$]")


def _mark_emphasis(words, mode):
    """Words -> the same words, emphasized ones prefixed with EM, *marks* removed.
    "*word*" = one word; "*two words*" = both; an unclosed "*" stops after 6 words."""
    out, inside, run = [], False, 0
    for t, a, b in words:
        lead, trail = t.startswith("*"), t.endswith("*")
        clean = t.strip("*")
        if not clean:                       # a lone "*" between words
            inside, run = not inside, 0
            continue
        manual = inside or lead
        if lead and not trail:
            inside, run = True, 0
        elif trail and not lead:
            inside = False
        if inside:
            run += 1
            if run >= 6:
                inside = False
        auto = mode == "auto" and (_EMPH_NUM.search(clean) is not None or clean.lower().strip(".,!?።፣") in _EMPH_WORDS)
        out.append(((EM + clean) if (manual or auto) else clean, a, b))
    return out


def _emphasis_tags(lines, st):
    """EM-marked words -> accent colour + bigger, then back to the line's own
    colour and size (each line's style decides what "back" is)."""
    prim = {}
    for ln in st.split("\n"):
        f = ln[7:].split(",")
        if ln.startswith("Style: ") and len(f) > 3:
            prim[f[0]] = f[3]
    out = []
    for line in lines:
        if EM not in line:
            out.append(line)
            continue
        p = line.split(",", 9)
        base = prim.get(p[3], WHITE)
        p[9] = re.sub(EM + r"([^\s{}\\" + EM + r"]+)", lambda m: "{\\fscx%d\\fscy%d\\1c%s&}%s{\\fscx100\\fscy100\\1c%s&}" % (
            EMPH_SCALE, EMPH_SCALE, YELLOW, m.group(1), base), p[9])
        out.append(",".join(p).replace(EM, ""))
    return out


def build(words, style, width, height, font=FONT, opts=None):
    """The ASS script for `words` [(text, start, end)] in `style`, for a
    frame of width x height (sizes scale with the frame), customized by
    `opts` (see options())."""
    opts = _use_user_font(opts)                  # 1.94.81: the editor's own font
    style = TEMPLATE_ALIASES.get(style, style)
    if style in TEMPLATES:
        return _build_template(words, style, width, height, font, opts)
    if style not in STYLES:
        raise ValueError("unknown style: %s" % style)
    o = options(opts)
    if font == FONT:
        font = FONTS[o["font"]]
    K = o["k"] * float((_face(font) or {}).get("scale", 1.0))   # every font looks the same size (1.28.0)
    NW = o["words"]
    o["_ends"] = _CUE_ENDS if _CUE_SIG is not None and _CUE_SIG == _words_sig(words) else frozenset()
    words = _mark_emphasis([(_clean(w[0]), float(w[1]), float(w[2])) for w in words if _clean(w[0])], o["emph"])
    h = float(height)
    portrait = height > width
    # 1.94.63 (E2b): no more "every caption as small as the video's widest
    # phrase" (_legacy_fit) - a line too wide for the frame is made smaller
    # itself (_fit_lines); and tall video gets phone-size text
    if height > width:
        K *= PORTRAIT_K
    lines = []
    if style in ("karaoke", "fill"):
        size = round(K * h * (0.050 if portrait else 0.060))
        mv = round(h * (0.24 if portrait else 0.10))
        st = "Style: S,%s,%d,%s,%s,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, YELLOW if style == "fill" else WHITE, WHITE, size * 0.09, size * 0.04,
            round(width * 0.06), round(width * 0.06), mv)
        groups = _phrases(words, NW or 3, o)
        for g, (s, e) in zip(groups, _spans(groups)):
            intro = "{\\fad(120,90)}"
            if style == "fill":
                # one line for the whole phrase: \kf sweeps the colour across
                # each word exactly while it is spoken (no redraw, no jump)
                parts, t = [], s
                for w in g:
                    lead = max(0.0, w[1] - t)
                    if lead >= 0.01:
                        parts.append("{\\k%d}" % round(lead * 100))
                    parts.append("{\\kf%d}%s " % (max(1, round((w[2] - w[1]) * 100)), w[0]))
                    t = w[2]
                lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (_ts(s), _ts(e), IN + intro, "".join(parts).strip()))
                continue
            # karaoke: the same line redrawn per word with only a colour fade on
            # the spoken word - positions never move
            for i, w in enumerate(g):
                ws = s if i == 0 else w[1]
                we = g[i + 1][1] if i + 1 < len(g) else e
                if we <= ws:
                    continue
                txt = " ".join(
                    ("{\\1c%s&\\t(0,120,\\1c%s&)}%s{\\1c%s&}" % (WHITE, YELLOW, x[0], WHITE)) if j == i else x[0]
                    for j, x in enumerate(g))
                lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (
                    _ts(ws), _ts(we), (IN + intro) if i == 0 else _cont(ws - s), txt))
    elif style == "reveal":
        # The whole phrase is laid out from the start (so it never moves);
        # each word fades in when it is spoken.
        size = round(K * h * (0.050 if portrait else 0.060))
        mv = round(h * (0.24 if portrait else 0.10))
        st = "Style: S,%s,%d,%s,%s,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, WHITE, WHITE, size * 0.09, size * 0.04, round(width * 0.06), round(width * 0.06), mv)
        groups = _phrases(words, NW or 3, o)
        for g, (s0, e) in zip(groups, _spans(groups)):
            parts = []
            for w in g:
                t = max(0, int(round((w[1] - s0) * 1000)))
                parts.append("{\\alpha&HFF&\\t(%d,%d,\\alpha&H00&)}%s" % (t, t + 140, w[0]))
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s{\\fad(0,90)}%s" % (_ts(s0), _ts(e), IN, " ".join(parts)))
    elif style == "word":
        size = round(K * h * (0.085 if portrait else 0.095))
        st = "Style: S,%s,%d,%s,%s,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,5,%d,%d,0,1" % (
            font, size, WHITE, WHITE, size * 0.10, size * 0.05, round(width * 0.05), round(width * 0.05))
        groups = _phrases(words, NW or 1, o)
        for k, (g, (s0, e)) in enumerate(zip(groups, _spans(groups))):
            col = YELLOW if k % 3 == 2 else WHITE
            anim = ("{\\1c%s&\\pos(%d,%d)\\fscx86\\fscy86\\t(0,160,0.6,\\fscx106\\fscy106)"
                    "\\t(160,260,1.3,\\fscx100\\fscy100)}") % (col, width // 2, round(h * (0.62 if portrait else 0.75)))
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (_ts(s0), _ts(e), IN + anim, g[0][0]))
    elif style == "neon":
        size = round(K * h * (0.054 if portrait else 0.064))
        mv = round(h * (0.24 if portrait else 0.10))
        m = (round(width * 0.06), round(width * 0.06), mv)
        st = "\n".join([
            "Style: H,%s,%d,&HFF000000,&HFF000000,%s,&H00000000,-1,0,0,0,100,100,0,0,1,%.1f,0,2,%d,%d,%d,1" % ((font, size, CYAN, size * 0.30) + m),
            "Style: G,%s,%d,%s,%s,%s,&H00000000,-1,0,0,0,100,100,0,0,1,%.1f,0,2,%d,%d,%d,1" % ((font, size, CYAN, CYAN, CYAN, size * 0.07) + m),
            "Style: S,%s,%d,&H00FFFFFF,&H00FFFFFF,&H00FFF8D0,&H00000000,-1,0,0,0,100,100,0,0,1,%.1f,0,2,%d,%d,%d,1" % ((font, size, size * 0.015) + m),
        ])
        flick = "\\alpha&HFF&\\t(0,40,\\alpha&H20&)\\t(40,80,\\alpha&HA0&)\\t(80,150,\\alpha&H00&)"
        groups = _phrases(words, NW or 3, o)
        for g, (s0, e) in zip(groups, _spans(groups)):
            txt = " ".join(w[0] for w in g)
            lines.append("Dialogue: 0,%s,%s,H,,0,0,0,,\x02{%s\\blur16\\fad(0,140)}%s" % (_ts(s0), _ts(e), flick.replace("H20", "H70").replace("H00&)", "H60&)"), txt))
            lines.append("Dialogue: 1,%s,%s,G,,0,0,0,,\x02{%s\\blur5\\fad(0,140)}%s" % (_ts(s0), _ts(e), flick, txt))
            lines.append("Dialogue: 2,%s,%s,S,,0,0,0,,\x02{%s\\blur0.6\\fad(0,140)}%s" % (_ts(s0), _ts(e), flick, txt))
    elif style == "habesha":
        size = round(K * h * (0.060 if portrait else 0.070))
        mv = round(h * (0.26 if portrait else 0.11))
        st = "Style: S,%s,%d,%s,%s,&H00141414,&H80000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, WHITE, WHITE, size * 0.11, size * 0.05, round(width * 0.05), round(width * 0.05), mv)
        groups = _phrases(words, NW or 2, o)
        cols = (GREEN, YELLOW, RED)
        n = 0
        for g, (s0, e) in zip(groups, _spans(groups)):
            parts = []
            for w in g:
                parts.append("{\\1c%s&}%s" % (cols[n % 3], w[0]))
                n += 1
            anim = "{\\fad(90,70)\\fscx88\\fscy88\\t(0,180,0.6,\\fscx102\\fscy102)\\t(180,260,\\fscx100\\fscy100)}"
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (_ts(s0), _ts(e), IN + anim, " ".join(parts)))
    elif style == "bold":
        size = round(K * h * (0.058 if portrait else 0.068))
        mv = round(h * (0.25 if portrait else 0.11))
        st = "Style: S,%s,%d,%s,%s,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, WHITE, WHITE, size * 0.15, size * 0.09, round(width * 0.05), round(width * 0.05), mv)
        groups = _phrases(words, NW or 3, o)
        for g, (s0, e) in zip(groups, _spans(groups)):
            for i, w in enumerate(g):
                ws = s0 if i == 0 else w[1]
                we = g[i + 1][1] if i + 1 < len(g) else e
                if we <= ws:
                    continue
                txt = " ".join(("{\\1c%s&}%s{\\1c%s&}" % (LIME, x[0], WHITE)) if j == i else x[0] for j, x in enumerate(g))
                intro = "{\\fad(100,0)\\fscx90\\fscy90\\t(0,170,0.6,\\fscx100\\fscy100)}" if i == 0 else ""
                lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (_ts(ws), _ts(we), (IN + intro) if i == 0 else _cont(ws - s0), txt))
    elif style == "podcast":
        size = round(K * h * (0.040 if portrait else 0.050))
        mv = round(h * (0.19 if portrait else 0.08))
        st = "Style: S,%s,%d,%s,%s,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, "&H00E6E6E6", WHITE, size * 0.08, size * 0.05, round(width * 0.08), round(width * 0.08), mv)
        groups = _phrases(words, NW or (7 if o["lines"] == 2 else 4), o)
        for g, (s0, e) in zip(groups, _spans(groups)):
            half = (len(g) + 1) // 2 if o["lines"] == 2 else len(g)   # 1.94.83: one line by default
            # 1.94.45: the second line never starts inside a date / amount
            cut = [k for k in range(1, len(g)) if not _keep_together(g[k - 1][0], g[k][0])]
            if cut and half < len(g):
                half = min(cut, key=lambda k: (abs(2 * k - len(g)), -k))
            for i, w in enumerate(g):
                ws = s0 if i == 0 else w[1]
                we = g[i + 1][1] if i + 1 < len(g) else e
                if we <= ws:
                    continue
                cells = [("{\\1c%s&}%s{\\1c&H00E6E6E6&}" % (YELLOW, x[0])) if j == i else x[0] for j, x in enumerate(g)]
                txt = " ".join(cells[:half]) + ("\\N" + " ".join(cells[half:]) if len(g) > half else "")
                lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (_ts(ws), _ts(we), (IN + "{\\fad(150,0)}") if i == 0 else _cont(ws - s0), txt))
    elif style == "typewriter":
        size = round(K * h * (0.046 if portrait else 0.056))
        mv = round(h * (0.24 if portrait else 0.10))
        st = "Style: S,%s,%d,%s,%s,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, WHITE, WHITE, size * 0.08, size * 0.04, round(width * 0.06), round(width * 0.06), mv)
        groups = _phrases(words, NW or 4, o)
        for g, (s0, e) in zip(groups, _spans(groups)):
            parts = []
            for w in g:
                word = w[0].lstrip(EM)          # letter by letter: an emphasized word is tagged whole
                t0 = max(0, int(round((w[1] - s0) * 1000)))
                step = max(25, int(round((w[2] - w[1]) * 1000 / max(1, len(word)))))
                piece = "".join("{\\alpha&HFF&\\t(%d,%d,\\alpha&H00&)}%s" % (t0 + k * step, t0 + k * step + 30, ch)
                                for k, ch in enumerate(word))
                if w[0].startswith(EM):
                    piece = ("{\\fscx%d\\fscy%d\\1c%s&}" % (EMPH_SCALE, EMPH_SCALE, YELLOW) + piece +
                             "{\\fscx100\\fscy100\\1c%s&}" % WHITE)
                parts.append(piece)
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,\x02{\\fad(0,100)}%s" % (_ts(s0), _ts(e), " ".join(parts)))
    elif style == "impact":
        size = round(K * h * (0.070 if portrait else 0.082))
        mv = round(h * (0.27 if portrait else 0.12))
        st = "Style: S,%s,%d,%s,%s,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, WHITE, WHITE, size * 0.12, size * 0.07, round(width * 0.05), round(width * 0.05), mv)
        groups = _phrases(words, NW or 2, o)
        for k, (g, (s0, e)) in enumerate(zip(groups, _spans(groups))):
            tilt = -6 if k % 2 == 0 else 6
            col = YELLOW if k % 2 else WHITE
            anim = ("{\\1c%s&\\fad(60,70)\\frz%d\\fscx125\\fscy125\\t(0,140,0.5,\\frz0\\fscx97\\fscy97)"
                    "\\t(140,230,\\fscx100\\fscy100)}") % (col, tilt)
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (_ts(s0), _ts(e), IN + anim, " ".join(w[0] for w in g)))
    elif style == "retro":
        size = round(K * h * (0.060 if portrait else 0.070))
        mv = round(h * (0.25 if portrait else 0.11))
        st = "Style: S,%s,%d,&H00F2F7FF,&H00F2F7FF,&H00202020,&H00335CD6,-1,0,0,0,100,100,1,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, size * 0.06, size * 0.13, round(width * 0.05), round(width * 0.05), mv)
        groups = _phrases(words, NW or 2, o)
        for g, (s0, e) in zip(groups, _spans(groups)):
            anim = "{\\fad(110,90)\\yshad0\\xshad0\\t(0,200,0.6,\\xshad%.1f\\yshad%.1f)}" % (size * 0.10, size * 0.10)
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (_ts(s0), _ts(e), IN + anim, " ".join(w[0] for w in g)))
    elif style == "cinema":
        size = round(K * h * (0.040 if portrait else 0.044))
        mv = round(h * (0.19 if portrait else 0.07))
        st = "Style: S,%s,%d,&H00F0F0F0,&H00F0F0F0,&H00000000,&H96000000,0,0,0,0,100,100,2.5,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, size * 0.04, size * 0.08, round(width * 0.10), round(width * 0.10), mv)
        groups = _phrases(words, NW or 6, o)
        for g, (s0, e) in zip(groups, _spans(groups)):
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,\x02{\\fad(260,220)\\blur0.8}%s" % (_ts(s0), _ts(e), " ".join(w[0] for w in g)))
    elif style == "pop":
        size = round(K * h * (0.072 if portrait else 0.085))
        mv = round(h * (0.28 if portrait else 0.12))
        st = "Style: S,%s,%d,%s,%s,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,2,%d,%d,%d,1" % (
            font, size, WHITE, WHITE, size * 0.10, size * 0.05, round(width * 0.05), round(width * 0.05), mv)
        groups = _phrases(words, NW or 2, o)
        for k, (g, (s, e)) in enumerate(zip(groups, _spans(groups))):
            col = WHITE if k % 2 == 0 else YELLOW
            anim = ("{\\1c%s&\\fad(90,70)\\fscx78\\fscy78\\t(0,200,0.6,\\fscx104\\fscy104)"
                    "\\t(200,300,1.4,\\fscx100\\fscy100)}") % col
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s" % (_ts(s), _ts(e), IN + anim, " ".join(w[0] for w in g)))
    elif style in SELF_PLACED:
        lines, st = _modern(words, style, width, height, font, K, NW, o)
    else:  # clean
        size = round(K * h * (0.046 if portrait else 0.050))
        mv = round(h * (0.20 if portrait else 0.07))
        st = "Style: S,%s,%d,%s,%s,&H50000000,&H50000000,0,0,0,0,100,100,0,0,3,%.1f,0,2,%d,%d,%d,1" % (
            font, size, WHITE, WHITE, size * 0.30, round(width * 0.07), round(width * 0.07), mv)
        groups = _phrases(words, NW or 5, o)
        for g, (s, e) in zip(groups, _spans(groups)):
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,\x02{\\fad(140,120)}%s" % (_ts(s), _ts(e), " ".join(w[0] for w in g)))
    if o["lines"] == 2 and style not in SELF_PLACED:
        lines = [_two_lines(x) for x in lines]
    lines = _entrances(lines, o["anim"], st, width, height)
    lines = _emphasis_tags(lines, st)
    if o["anim"] in LETTER_ANIMS:
        lines = _letters(lines, o["anim"])
    script = _header(width, height, st) + "\n".join(_smooth_fades(lines)) + "\n"
    # colours: the highlight (yellow / green / cyan in the styles) and the text
    if o["color"] and style != "habesha":
        for c in (YELLOW, LIME, CYAN, VIOLET, SPOT):
            script = script.replace(c, o["color"])
    light = bool(o["text"]) and _dark(o["text"]) and not o.get("outline_col")
    if o["text"]:
        script = script.replace(WHITE, o["text"])
        if light:
            script = _light_edge(script, o["text"])
    # 1.95.33: the soft finish of the newer looks here too (the old one was a
    # solid black smoke around the letters)
    fin = style not in ("neon", "retro", "clean") and o.get("outline") is None and o.get("shadow") is None
    script = _fit_lines(_latin_partners(_apply_layout(script, style, width, height, o)), width, height)
    if light:                                     # 1.95.54 a crisp light edge (a soft one was lost)
        script = _solid_edge(script)
    elif style != "retro":                        # (retro's solid poster shadow stays sharp)
        script = _soften(script, fin, style not in ("cinema", "podcast", "spotlight"))
    return script.replace("[Events]\n", "; amh-bottom: %.4f\n[Events]\n" % caption_bottom(script, style, width, height, o), 1)


def _build_template(words, style, width, height, font=FONT, opts=None):
    """The ASS script for a caption template - a professional look that is
    drawn by one code for every template (see TEMPLATES)."""
    look = template(style)
    # the editor's own font wins over the template's (the panel starts a
    # template on the font it came with)
    raw_font = (opts or {}).get("font")
    if raw_font in FONTS and raw_font != look["font"]:
        look = dict(look)
        look["font"] = raw_font
    o = options(opts)
    o["_ends"] = _CUE_ENDS if _CUE_SIG is not None and _CUE_SIG == _words_sig(words) else frozenset()   # 1.94.62
    look = _look_overrides(look, o)               # 1.94.40 Outline & shadow, Box
    # 1.94.83 (owner: "make only one line - we can customize"): a stacked look
    # stands on ONE line unless the editor picks two lines
    if int(look.get("rows") or 1) >= 2 and o["lines"] != 2:
        look = dict(look, rows=1, words=min(3, int(look.get("words") or 3)))
    # 1.95.146 a one-word look takes the editor's words and lines too (it is
    # then a plain line of its letters); two lines alone = one word on each
    if look["mode"] == "word" and (o["words"] >= 2 or (o["lines"] == 2 and not o["words"])):
        look = dict(look, mode="line", hl="none", words=2, pair=not o["words"])
    light = bool(o.get("text")) and _dark(o["text"]) and not o.get("outline_col")
    if o.get("text"):
        look = dict(look, grad_a="", grad_b="")
    if light:                                     # 1.95.54 (see _light_edge)
        look = dict(look, outline="#FFFFFF", outline_w=max(float(look.get("outline_w") or 0), 0.08) if o.get("outline") is None else look["outline_w"])
    if o.get("color"):
        look = dict(look, acc_b="")
    ws = _mark_emphasis([(_clean(w[0]), float(w[1]), float(w[2])) for w in words if _clean(w[0])], o["emph"])
    if look["mode"] == "kin":
        script = _latin_partners(_kinetic(ws, look, width, height, o))
        return script.replace("[Events]\n", "; amh-bottom: %.4f\n[Events]\n" % caption_bottom(script, style, width, height, o), 1)
    lines, st = _tpl_script(ws, look, width, height, o)
    if o["lines"] == 2 and look["mode"] in ("line", "reveal") and int(look.get("rows") or 1) < 2:
        lines = [_two_lines(x) for x in lines]
    anim = o["anim"] if o["anim"] != "auto" else look["anim"]
    lines = _entrances(lines, anim, st, width, height)
    # (1.94.4: the template's OWN letter animation too - its marks were drawn
    # as a box and a number when only the editor's choice was looked at)
    if anim in LETTER_ANIMS:
        lines = _letters(lines, anim)
    script = _header(width, height, st) + "\n".join(_smooth_fades(lines)) + "\n"
    fin = o.get("outline") is None and o.get("shadow") is None
    script = _fit_lines(_latin_partners(_apply_layout(script, style, width, height, o)), width, height)
    script = _solid_edge(script) if light else _soften(script, fin,
                     style in ("minimal", "documentary", "editorial", "story", "royal", "sweep", "comic"))
    script = _vgrad(script, width, look)
    return script.replace("[Events]\n", "; amh-bottom: %.4f\n[Events]\n" % caption_bottom(script, style, width, height, o), 1)


# 1.94.83 premium fill: the letters go from one colour at the top to another at
# the bottom (silver-white, gold, the accent's light to deep). libass has no
# gradient fill, so every caption line is drawn again in thin horizontal bands,
# each clipped to its strip and filled with its own colour; the line under them
# keeps the outline, shadow and glow. The spoken word keeps its accent (its own
# gradient when the look has one) so it still stands out.
_VG_BANDS = 16      # 1.95.33 (8 showed as stripes on big letters)


def _vgrad(script, width, look):
    ga, gb = look.get("grad_a"), look.get("grad_b")
    aa, ab = look.get("accent"), look.get("acc_b")
    if not ((ga and gb) or (aa and ab)):
        return script
    size, plain = None, []
    for ln in script.split("\n"):
        if ln.startswith("Style: S,"):
            f = ln[7:].split(",")
            size = float(f[2])
            plain.append(f[3].strip())
    if size is None:
        return script
    if look.get("text"):
        plain.append(_ass_color(look["text"], ""))
    acc = _ass_color(aa, "") if aa else ""
    out = []
    for ln in script.split("\n"):
        out.append(ln)
        if not ln.startswith("Dialogue: "):
            continue
        head, sep, text = ln.partition(",,0,0,0,,")
        if not sep or head.split(",")[3] != "S" or "\\p1" in text:
            continue
        m = re.search(r"\\pos\(([-\d.]+),([-\d.]+)\)", text)
        if not m:
            continue
        y = float(m.group(2))
        an = re.search(r"\\an(\d)", text)
        a = int(an.group(1)) if an else 2
        fm = re.search(r"\\fs([\d.]+)", text)
        h = (float(fm.group(1)) if fm else size) * 1.3 * (text.count("\\N") + 1)
        y0 = y - h if a in (1, 2, 3) else (y if a in (7, 8, 9) else y - h / 2)
        # the fill only: no outline, shadow or blur in the bands
        body = re.sub(r"\\(?:x|y)?(?:bord|shad)-?[\d.]+|\\blur[\d.]+|\\be[\d.]+", "", text)
        for k in range(_VG_BANDS):
            t = k / float(_VG_BANDS - 1)
            b0 = -100000 if k == 0 else round(y0 + h * k / _VG_BANDS)
            b1 = 100000 if k == _VG_BANDS - 1 else round(y0 + h * (k + 1) / _VG_BANDS)
            bt = body
            lead = ""
            if ga and gb:
                c = _ass_color(_mix(ga, gb, t), "")
                for q in plain:
                    bt = bt.replace("\\1c" + q, "\\1c" + c)
                lead = "\\1c%s&" % c
            if acc and ab:
                bt = bt.replace("\\1c" + acc, "\\1c" + _ass_color(_mix(aa, ab, t), ""))
            out.append("%s%s{\\bord0\\shad0%s\\clip(%d,%d,%d,%d)}%s" % (
                head, sep, lead, -width, b0, 2 * width, b1, bt))
    return "\n".join(out)


# 1.94.83 premium finish: a hard black outline / hard drop shadow is what makes
# a caption look cheap. Every look keeps its outline width (it still reads on
# any picture) but its edge is softened (libass \blur blurs the outline and the
# shadow, never the letters): a soft dark halo and a soft shadow.
_SOFT_SKIP = ("G", "H", "B", "C", "P")


def _dark(col):
    m = re.match(r"&H([0-9A-Fa-f]{2})?([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})", col or "")
    if not m:
        return False
    bb, gg, rr = int(m.group(2), 16), int(m.group(3), 16), int(m.group(4), 16)
    return 0.2126 * rr + 0.7152 * gg + 0.0722 * bb < 90


def _light_edge(script, text):
    """1.95.54 a dark text colour (black is one of the panel's four) kept the
    look's dark edge: every word not yet spoken was a black smudge on a dark
    video (seen in Premiere: glide, highlight, bold). Letters in a dark colour
    get a light edge instead - readable on any picture (a light shadow drew
    a ghost copy of every word: the shadow stays). The editor's own outline
    colour still wins (the caller checks)."""
    out = []
    for ln in script.split("\n"):
        if ln.startswith("Style: "):
            f = ln[7:].split(",")
            if len(f) > 17 and f[15].strip() == "1" and f[3].strip().upper() == text.upper():
                if _dark(f[5]):
                    f[5] = f[5][:4] + "FFFFFF"
                    f[16] = "%.1f" % max(float(f[16] or 0), float(f[2]) * 0.08)
                ln = "Style: " + ",".join(f)
        out.append(ln)
    return "\n".join(out)


def _solid_edge(script):
    """1.95.54 the light edge of dark letters drawn solid: a see-through
    (\\3a&H70&) or blurred white edge on a bright or busy picture was lost.
    A hidden edge (&HFF&, the word on its pill) stays hidden."""
    out = []
    for ln in script.split("\n"):
        if ln.startswith("Dialogue: ") and "\\p1" not in ln:
            ln = re.sub(r"\\3a&H([0-9A-Fa-f]{2})&", lambda m: m.group(0) if int(m.group(1), 16) >= 0xC0 else "\\3a&H00&", ln)
        out.append(ln)
    return "\n".join(out)


_FIN = re.compile(r"\\alpha&H([0-9A-Fa-f]{2})&")


def _finish_tags(size):
    """1.94.84 elite finish of a template line: a soft shadow straight below.
    1.95.90 (owner: "I don't like the shadow ... also the stroke"): no dark
    halo around the letters any more - sharp letters on a soft shadow only.
    The 1 px outline is there but invisible (\\3a&HFF&): libass blurs the
    outline and the shadow then, never the letters."""
    return "\\bord1\\xshad0\\yshad%.1f\\3a&HFF&\\4a&H8C&" % (size * 0.06)


def _soften(script, finish=False, strong=False):
    soft, sizes = {}, {}
    for ln in script.split("\n"):
        if not ln.startswith("Style: "):
            continue
        f = ln[7:].split(",")
        if len(f) < 18 or f[0] in _SOFT_SKIP or f[15].strip() != "1":
            continue
        try:
            size, bord, shad = float(f[2]), float(f[16]), float(f[17])
        except ValueError:
            continue
        if (bord > 0 and _dark(f[5])) or shad > 0:
            soft[f[0]] = max(size * 0.085, shad * 1.4) if finish else max(bord * 0.75, shad * 0.9, size * 0.025)
            if finish:
                sizes[f[0]] = size
    if not soft:
        return script
    out = []
    for ln in script.split("\n"):
        if ln.startswith("Dialogue: "):
            head, sep, text = ln.partition(",,0,0,0,,")
            name = head.split(",")[3] if head.count(",") >= 3 else ""
            if sep and "\\p1" not in text:
                # the floor: the look's soft edge; a glow layer keeps its own first blur
                # (an entrance that ends on \blur0 must not make either sharp again)
                fl = soft.get(name)
                if name in sizes:
                    # the halo keeps its softness: an entrance's \\alpha&H00& would make it solid
                    # (1.95.90 the outline stays invisible through an entrance's \\alpha)
                    text = _FIN.sub(lambda m: "\\1a&H%s&\\2a&H%s&\\3a&HFF&\\4a&H%02X&" % (
                        m.group(1), m.group(1), max(0x70 if strong else 0x8C, int(m.group(1), 16))), text)
                    tag = _finish_tags(sizes[name])
                    if strong:                       # the bold styles: a darker shadow, so they read on white too
                        tag = tag.replace(chr(92) + "4a&H8C&", chr(92) + "4a&H70&")
                    text = ("{" + tag + text[1:]) if text.startswith("{") else ("{" + tag + "}" + text)
                if fl is None and name == "G":
                    m = re.search(r"\\blur([\d.]+)", text)
                    fl = float(m.group(1)) if m else None
                if fl:
                    text = re.sub(r"\\blur([\d.]+)", lambda m: "\\blur%.1f" % max(fl, float(m.group(1))), text)
                    if "\\blur" not in text:
                        tag = "\\blur%.1f" % fl
                        text = ("{" + tag + text[1:]) if text.startswith("{") else ("{" + tag + "}" + text)
                    ln = head + sep + text
        out.append(ln)
    return "\n".join(out)


_FAD = re.compile(r"\\fad\((\d+),(\d+)\)")


def _two_lines(line):
    """A dialogue's phrase on two balanced lines (1.50): the space nearest the
    middle of the VISIBLE letters becomes \\N. Tags are skipped, so every
    redraw of the same phrase (word-by-word styles) breaks at the same word;
    a phrase already on two lines, or of one word, stays."""
    head, sep, text = line.partition(",,0,0,0,,")
    if not sep or "\\N" in text:
        return line
    spaces, n, i, vis = [], 0, 0, []
    while i < len(text):
        ch = text[i]
        if ch == "{":
            j = text.find("}", i)
            i = len(text) if j < 0 else j + 1
            continue
        if ch in "\x03\x05":                     # a redraw / letter mark: its number is not text
            j = text.find("\x04" if ch == "\x03" else "\x06", i)
            i = len(text) if j < 0 else j + 1
            continue
        if ch in "\x01\x02\x04\x06":            # marks, not letters (\x01 = a starred word, 1.94.45)
            i += 1
            continue
        if ch == " ":
            spaces.append((n, i))
        vis.append(ch)
        n += 1
        i += 1
    if not spaces:
        return line
    # 1.94.45: not inside a date / time / amount, never before a mark
    v = "".join(vis)
    ok = [p for p in spaces
          if not _keep_together((v[:p[0]].split() or [""])[-1], (v[p[0] + 1:].split() or [""])[0])]
    if not ok:
        # 1.94.62: the whole phrase is one date / amount (a caption 'ሰኔ 30 ቀን' is
        # now its own phrase): one line, never broken inside it
        return line
    k = min(ok, key=lambda p: abs(n - 1 - 2 * p[0]))[1]
    return head + sep + text[:k] + "\\N" + text[k + 1:]

IN = "\x02"                    # marks the line where a phrase appears
_CONT = re.compile("\x03(\\d+)\x04")


def _cont(secs):
    """Marks a redraw of a phrase that appeared `secs` ago (word-by-word
    styles draw the same phrase again for every word)."""
    return "\x03%d\x04" % max(0, int(round(secs * 1000)))


def _anim_spec(anim, size, width, height, look=None):
    """(fade-in ms, start tags, [(t1, t2, accel, end tags)]) of an entrance.
    Slides ease out: the text turns a tiny angle around a point far to the
    left, so it moves straight up/down (libass \\move cannot ease).
    look: the style line's own colour / outline (what an entrance returns to)."""
    look = look or {}
    if anim in LETTER_ANIMS:
        return 60, "", []                              # the letters do it (_letters)
    if anim == "slidecolor":
        ang = math.degrees(math.atan(size * 0.8 / (20.0 * width)))
        org = "\\org(%d,%d)" % (-20 * width, height // 2)
        return 150, "%s\\frz%.4f\\1c%s&" % (org, -ang, look.get("hl", YELLOW)), \
            [(0, 280, 0.45, "\\frz0"), (120, 420, 1.0, "\\1c%s&" % look.get("prim", WHITE))]
    if anim == "shake":
        return 70, "\\frz-4", [(0, 60, 1.0, "\\frz4"), (60, 120, 1.0, "\\frz-3"), (120, 180, 1.0, "\\frz2"),
                                (180, 240, 1.0, "\\frz-1"), (240, 300, 1.0, "\\frz0")]
    if anim == "glow":
        return 90, "\\3c&H00FFFFFF&\\bord%.1f\\blur%s" % (size * 0.22, "%s"), \
            [(0, 420, 0.7, "\\3c%s&\\bord%.1f\\blur%s" % (look.get("outline", "&H00000000"), look.get("bord", size * 0.08), "%s"))]
    if anim == "blurzoom":
        return 160, "\\fscx145\\fscy145\\blur%s", [(0, 360, 0.45, "\\fscx100\\fscy100\\blur%s")]
    if anim == "fade":
        return 220, "", []
    # 1.73 motion pack
    if anim == "bounce":
        # falls in from above, lands, bounces twice and settles
        ang = math.degrees(math.atan(size * 1.1 / (20.0 * width)))
        org = "\\org(%d,%d)" % (-20 * width, height // 2)
        return 120, "%s\\frz%.4f" % (org, ang), [(0, 230, 1.8, "\\frz%.4f" % (-ang * 0.16)), (230, 330, 0.6, "\\frz%.4f" % (ang * 0.07)),
                                                 (330, 420, 1.6, "\\frz%.4f" % (-ang * 0.025)), (420, 480, 1.0, "\\frz0")]
    if anim == "flicker":
        # a sign switching on: off-on-off-on, then steady
        return 0, "\\alpha&HFF&", [(0, 1, 1.0, "\\alpha&H00&"), (70, 71, 1.0, "\\alpha&HD0&"), (120, 121, 1.0, "\\alpha&H00&"),
                                     (170, 171, 1.0, "\\alpha&H90&"), (220, 221, 1.0, "\\alpha&H00&")]
    if anim == "snap":
        # big and fast, then snaps to its size
        return 40, "\\fscx165\\fscy165", [(0, 110, 0.35, "\\fscx94\\fscy94"), (110, 170, 1.0, "\\fscx100\\fscy100")]
    if anim == "rampup":
        # grows from a flat line, faster and faster, a tiny overshoot
        return 110, "\\fscy8\\fscx92", [(0, 230, 2.2, "\\fscy112\\fscx100"), (230, 300, 1.0, "\\fscy100")]
    if anim == "fadeup":
        # a slow, soft rise
        ang = math.degrees(math.atan(size * 1.3 / (20.0 * width)))
        org = "\\org(%d,%d)" % (-20 * width, height // 2)
        return 380, "%s\\frz%.4f" % (org, -ang), [(0, 560, 0.35, "\\frz0")]
    if anim in ("slide", "drop"):
        ang = math.degrees(math.atan(size * 0.8 / (20.0 * width)))
        org = "\\org(%d,%d)" % (-20 * width, height // 2)
        # +angle turns counter-clockwise around a point on the left: up
        return 170, "%s\\frz%.4f" % (org, -ang if anim == "slide" else ang), [(0, 300, 0.45, "\\frz0")]
    if anim == "pop":
        return 90, "\\fscx70\\fscy70", [(0, 190, 0.6, "\\fscx106\\fscy106"), (190, 290, 1.4, "\\fscx100\\fscy100")]
    if anim == "zoom":
        return 170, "\\fscx135\\fscy135", [(0, 320, 0.45, "\\fscx100\\fscy100")]
    if anim == "blur":
        return 200, "\\blur%s", [(0, 340, 0.6, "\\blur%s")]
    return 0, "", []                                   # none: just appears


_OWN_IN = re.compile(r"\\t\([^)]*\)|\\fad\(\d+,\d+\)|\\fsc[xy][\d.]+|\\frz-?[\d.]+|\\[xy]shad-?[\d.]+|\\alpha&H[0-9A-Fa-f]+&")


def _entrances(lines, anim, st, width, height):
    """Replace each phrase's own entrance with the chosen one ("auto" keeps
    the style's). Redraws of a phrase (word-by-word styles) continue the same
    animation from where it is, so nothing jumps when the next word lights."""
    out = []
    f0 = st.split("\n")[0][7:].split(",")
    size = float(f0[2])
    look = {"prim": f0[3], "outline": f0[5], "bord": float(f0[16]) if len(f0) > 16 else size * 0.08,
            "hl": YELLOW if f0[3] != YELLOW else WHITE}
    fade_in, start, steps = _anim_spec(anim, size, width, height, look)
    total = max([fade_in] + [t2 for _, t2, _, _ in steps])
    for line in lines:
        head, text = line.split(",,0,0,0,,", 1)
        m = _CONT.match(text)
        if not text.startswith(IN) and not m:
            out.append(line)
            continue
        off = int(m.group(1)) if m else 0
        text = text[m.end():] if m else text[1:]
        if anim == "auto":
            out.append(head + ",,0,0,0,," + text)
            continue
        b = re.match(r"\{([^}]*)\}", text)
        block, rest = (b.group(1), text[b.end():]) if b else ("", text)
        fo = _FAD.search(block)
        fade_out = int(fo.group(2)) if fo else 0
        bl = re.search(r"\\blur([\d.]+)", block)
        base = float(bl.group(1)) if bl else 0.0
        # the style's own entrance goes, but its end look stays (neon's soft
        # halo, retro's shadow): the end values of its \t become plain tags
        finals = "".join(t[t.index("\\", 1):-1] for t in re.findall(r"\\t\([^)]*\)", block) if "\\" in t[1:])
        block = re.sub(r"\\blur[\d.]+", "", _OWN_IN.sub("", block) + finals)
        tags = ""
        if off == 0:
            tags += "\\fad(%d,%d)" % (fade_in, fade_out)
        elif off < fade_in:
            a0 = round(255 * (1 - off / float(fade_in)))
            p = head.split(",")
            dur = int(round((_secs(p[2]) - _secs(p[1])) * 1000))
            tags += "\\fade(%d,0,%d,0,%d,%d,%d)" % (a0, 255 if fade_out else 0, fade_in - off,
                                                   dur - fade_out if fade_out else fade_in - off, dur if fade_out else fade_in - off)
        elif fade_out:
            tags += "\\fad(0,%d)" % fade_out
        if off < total:
            tags += start
            for t1, t2, acc, end in steps:
                tags += "\\t(%d,%d,%s,%s)" % (t1 - off, t2 - off, acc, end)
        if anim in ("blur", "blurzoom", "glow"):
            tags = tags.replace("\\blur%s", "\\blur%g" % (base + (6 if anim == "glow" else 10)), 1).replace("\\blur%s", "\\blur%g" % base, 1) \
                if off < total else tags + ("\\blur%g" % base if base else "")
        elif base:
            tags += "\\blur%g" % base
        # letter by letter: a mark for _letters() (how long ago the phrase appeared)
        mark = (LETTER_MARK + str(off) + LETTER_END) if anim in LETTER_ANIMS else ""
        out.append(head + ",,0,0,0,," + ("{" + block + tags + "}" if block + tags else "") + mark + rest)
    return out


LETTER_MARK, LETTER_END = "\x05", "\x06"
_LETTER_RE = re.compile(LETTER_MARK + "(\\d+)" + LETTER_END)


def _letters(lines, anim):
    """Typewriter / wave (1.40): every letter of a phrase gets its own start
    (in reading order; a short phrase types faster, so it is complete well
    before the next one). A redraw of the same phrase (word-by-word styles)
    continues: letters already shown stay shown. Runs after the ★ words are
    coloured, so it never splits their marks; override blocks are kept."""
    out = []
    for line in lines:
        m = _LETTER_RE.search(line)
        if not m:
            out.append(line)
            continue
        off = int(m.group(1))
        head, text = line[:m.start()], line[m.end():]
        n = sum(1 for ch in re.sub(r"\{[^}]*\}", "", text) if not ch.isspace())
        step = max(18, min(55, 650 // max(1, n)))
        res, i, k = [], 0, 0
        while i < len(text):
            ch = text[i]
            if ch == "{":
                j = text.find("}", i)
                j = len(text) - 1 if j < 0 else j
                res.append(text[i:j + 1])
                i = j + 1
                continue
            if ch == "\\" and text[i + 1:i + 2] in ("N", "n", "h"):   # a line break stays one piece
                res.append(text[i:i + 2])
                i += 2
                continue
            if not ch.isspace():
                t = k * step - off
                k += 1
                if t > 0:
                    if anim == "typewriter":
                        res.append("{\\alpha&HFF&\\t(%d,%d,\\alpha&H00&)}" % (t, t + 1))
                    else:   # wave: each letter rises out of the line, one after another
                        res.append("{\\alpha&HFF&\\fscy35\\t(%d,%d,0.6,\\alpha&H00&\\fscy125)\\t(%d,%d,1.3,\\fscy100)}" % (
                            t, t + 110, t + 110, t + 230))
                        res.append(ch)
                        res.append("{\\fscy100\\alpha&H00&}")
                        i += 1
                        continue
                elif anim == "wave":
                    pass
            res.append(ch)
            i += 1
        out.append(head + "".join(res))
    return out


def _smooth_fades(lines):
    """No fade between back-to-back captions: a line that ends exactly when
    another line of the same layer starts does not fade out, and that line
    does not fade in (both half-transparent at once looked like a blink)."""
    def times(line):
        p = line.split(",", 3)
        return p[0], p[1], p[2]
    starts, ends = set(), set()
    for line in lines:
        lay, a, b = times(line)
        starts.add((lay, a))
        ends.add((lay, b))
    out = []
    for line in lines:
        lay, a, b = times(line)
        fin = (lay, a) not in ends
        fout = (lay, b) not in starts
        out.append(_FAD.sub(lambda m: "\\fad(%d,%d)" % (int(m.group(1)) if fin else 0, int(m.group(2)) if fout else 0),
                            line, count=1))
    return out


# ── modern styles: every word placed by us ──────────────────────────────────
_METRICS = {}


def _metrics():
    """Letter widths of the shipped fonts (runtime/fonts or tools/fonts)."""
    if "faces" not in _METRICS:
        here = os.path.dirname(os.path.abspath(__file__))
        faces = {}
        for d in (os.path.join(here, "fonts"), os.path.join(here, "tools", "fonts")):
            f = os.path.join(d, "metrics.json")
            if os.path.isfile(f):
                with open(f, encoding="utf-8") as fh:
                    faces = json.load(fh)
                break
        _METRICS["faces"] = faces
    return _METRICS["faces"]


def _outline(font, ch):
    """A letter's outlines for the Pen look, [[(x, y), ...], ...] in parts of
    the em (y down, baseline 0), or None (fonts/outlines.json, make_outlines.py)."""
    if "lines" not in _METRICS:
        here = os.path.dirname(os.path.abspath(__file__))
        got = {}
        for d in (os.path.join(here, "fonts"), os.path.join(here, "tools", "fonts")):
            f = os.path.join(d, "outlines.json")
            if os.path.isfile(f):
                with open(f, encoding="utf-8") as fh:
                    got = json.load(fh)
                break
        _METRICS["lines"] = got
    fam = _METRICS["lines"].get(font)
    rings = fam and fam["g"].get(str(ord(ch)))
    if not rings:
        return None
    u = float(fam["em"])
    return [[(c[k] / u, c[k + 1] / u) for k in range(0, len(c), 2)] for c in rings]


def _facet(font, ch):
    """A letter's surfaces for the Carved and Glass looks: (whole, rim), each
    [(direction 0-1 of a turn, [ring, ...]), ...] with rings as in _outline,
    or None (fonts/facets.json, make_facets.py)."""
    if "facets" not in _METRICS:
        here = os.path.dirname(os.path.abspath(__file__))
        got = {}
        for d in (os.path.join(here, "fonts"), os.path.join(here, "tools", "fonts")):
            f = os.path.join(d, "facets.json")
            if os.path.isfile(f):
                with open(f, encoding="utf-8") as fh:
                    got = json.load(fh)
                break
        _METRICS["facets"] = got
    fam = _METRICS["facets"]
    two = fam.get("font") == font and fam["g"].get(str(ord(ch)))
    if not two:
        return None
    u = float(fam["em"])
    return tuple([(s[0] / float(fam["bins"]), [[(c[k] / u, c[k + 1] / u) for k in range(0, len(c), 2)] for c in s[1:]]) for s in side] for side in two)


def _gem(font, ch):
    """A letter's pieces for Crystal, Rose gold and Mended: [cut, inner, broken]
    as in fonts/gems.json (make_gems.py), or None."""
    if "gems" not in _METRICS:
        here = os.path.dirname(os.path.abspath(__file__))
        got = {}
        for d in (os.path.join(here, "fonts"), os.path.join(here, "tools", "fonts")):
            f = os.path.join(d, "gems.json")
            if os.path.isfile(f):
                with open(f, encoding="utf-8") as fh:
                    got = json.load(fh)
                break
        _METRICS["gems"] = got
    fam = _METRICS["gems"]
    return fam["g"].get(str(ord(ch))) if fam.get("font") == font else None


def _flow(font, ch):
    """A letter's pieces for the looks that form in front of the viewer (Gold
    dust, Mercury, Mirror, Frost, Smoke): [dust, drops, shards, ferns] in 1/1000
    em (fonts/flow.json, make_flow.py), or None."""
    if "flow" not in _METRICS:
        here = os.path.dirname(os.path.abspath(__file__))
        got = {}
        for d in (os.path.join(here, "fonts"), os.path.join(here, "tools", "fonts")):
            f = os.path.join(d, "flow.json")
            if os.path.isfile(f):
                with open(f, encoding="utf-8") as fh:
                    got = json.load(fh)
                break
        _METRICS["flow"], _METRICS["flowed"] = got, {}
    fam, done = _METRICS["flow"], _METRICS["flowed"]
    if fam.get("font") != font:
        return None
    if ch not in done:
        sign = {c: k for k, c in enumerate(c for c in map(chr, range(35, 127)) if c != "\\")}
        nums = lambda t: [sign[t[k]] * 91 + sign[t[k + 1]] - 3000 for k in range(0, len(t), 2)]
        deep = lambda v: nums(v) if isinstance(v, str) else [deep(x) for x in v]
        raw = fam["g"].get(str(ord(ch)))
        done[ch] = raw and deep(raw)
    return done[ch]


def _dots(font, ch):
    """The dots of a letter for the Dots look, [(x, y, size), ...] in parts of
    the em, size 0-1 (fonts/dots.json, make_dots.py), or None."""
    if "dots" not in _METRICS:
        here = os.path.dirname(os.path.abspath(__file__))
        got = {}
        for d in (os.path.join(here, "fonts"), os.path.join(here, "tools", "fonts")):
            f = os.path.join(d, "dots.json")
            if os.path.isfile(f):
                with open(f, encoding="utf-8") as fh:
                    got = json.load(fh)
                break
        _METRICS["dots"] = got
    fam = _METRICS["dots"]
    d = fam["g"].get(str(ord(ch))) if fam.get("font") == font else None
    return d and [(d[k] / 1000.0, d[k + 1] / 1000.0, d[k + 2] / 100.0) for k in range(0, len(d), 3)]


def _wire(font, ch):
    """The wire inside a letter for the Filament look, rings as in _outline
    (fonts/wires.json, make_wires.py), or None."""
    if "wires" not in _METRICS:
        here = os.path.dirname(os.path.abspath(__file__))
        got = {}
        for d in (os.path.join(here, "fonts"), os.path.join(here, "tools", "fonts")):
            f = os.path.join(d, "wires.json")
            if os.path.isfile(f):
                with open(f, encoding="utf-8") as fh:
                    got = json.load(fh)
                break
        _METRICS["wires"] = got
    fam = _METRICS["wires"]
    d = fam["g"].get(str(ord(ch))) if fam.get("font") == font else None
    return d and [[(c[k] / 1000.0, c[k + 1] / 1000.0) for k in range(0, len(c), 2)] for c in d]


def _family(ch, k):
    """The k letters of the Ethiopic alphabet that stand before this one in its
    own row (ሰ ሱ ሲ for ሳ, round the end of the row); any other character: itself."""
    c = ord(ch)
    if not (0x1200 <= c < 0x1358) or c & 7 == 7:
        return [ch] * k
    known = (_face("Noto Sans Ethiopic V700") or {}).get("adv", {})
    row = [chr((c & ~7) + ((c & 7) - q) % 7) for q in range(k, 0, -1)]
    return [x if str(ord(x)) in known else ch for x in row]


_FLAT = ("board", "retro", "punch", "dots", "lines", "keys", "glitch", "sketch", "stitch", "pixel",
         "eclipse", "stretch", "filament", "dunes", "collage")        # looks in flat colours, drawn by flat_row


def _spans_at(rings, y):
    """Where a level line at height y lies inside a shape: [(x0, x1), ...]."""
    hit = []
    for c in rings:
        for p, q in zip(c, c[1:] + c[:1]):
            if (p[1] <= y) != (q[1] <= y):
                hit.append((p[0] + (q[0] - p[0]) * (y - p[1]) / (q[1] - p[1]), 1 if q[1] > p[1] else -1))
    out, wind = [], 0
    for x, way in sorted(hit):
        if wind == 0:
            start = x
        wind += way
        if wind == 0 and x > start:
            out.append((start, x))
    return out


_MADE = {}                                                  # what the drawn looks work out of an outline, once for each letter


def _threads(font, ch):
    """Stitch: the letter filled with slanting threads, [(x0, y0, x1, y1), ...] in em, or None."""
    key = ("thread", font, ch)
    if key not in _MADE:
        rings, got = _outline(font, ch), None
        if rings:
            n_ = math.hypot(0.62, 1.0)
            c_, s_ = 0.62 / n_, -1.0 / n_                  # along the thread: up and to the right
            turned = [[(x * c_ + y * s_, -x * s_ + y * c_) for x, y in r] for r in rings]
            ys = [p[1] for r in turned for p in r]
            got, y = [], min(ys) + 0.009
            while y < max(ys):
                for a, b in _spans_at(turned, y):
                    if b - a > 0.014:
                        got.append((a * c_ - y * s_, a * s_ + y * c_, b * c_ - y * s_, b * s_ + y * c_))
                y += 0.0185
            got.sort(key=lambda t: min(t[0], t[2]))
        _MADE[key] = got
    return _MADE[key]


def _walk(ring, step):
    """Points along a closed ring, the same distance apart: [(x, y, dx, dy), ...] (dx, dy: the way it runs)."""
    legs = [(p, q, math.hypot(q[0] - p[0], q[1] - p[1])) for p, q in zip(ring, ring[1:] + ring[:1])]
    legs = [t for t in legs if t[2] > 1e-6]
    whole = sum(t[2] for t in legs)
    n = max(8, int(round(whole / step)))
    out, k, gone = [], 0, 0.0
    for i in range(n):
        at = i * whole / n
        while k < len(legs) - 1 and gone + legs[k][2] < at:
            gone += legs[k][2]
            k += 1
        p, q, d = legs[k]
        f = (at - gone) / d
        out.append((p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f, (q[0] - p[0]) / d, (q[1] - p[1]) / d))
    return out


def _far(x, y, rings):
    """How far a point is from the edge of a shape."""
    best = 9.0
    for c in rings:
        for p, q in zip(c, c[1:] + c[:1]):
            dx, dy = q[0] - p[0], q[1] - p[1]
            f = max(0.0, min(1.0, ((x - p[0]) * dx + (y - p[1]) * dy) / ((dx * dx + dy * dy) or 1.0)))
            best = min(best, math.hypot(p[0] + dx * f - x, p[1] + dy * f - y))
    return best


def _hem(font, ch):
    """Stitch: the running stitch round a letter, 0.042 em outside it: [(x0, y0, x1, y1), ...]."""
    key = ("hem", font, ch)
    if key not in _MADE:
        got, rings, off = [], _outline(font, ch) or [], 0.042
        big = max(rings, key=lambda c: abs(sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(c, c[1:] + c[:1])))) if rings else []
        way = 1 if sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(big, big[1:] + big[:1])) > 0 else -1
        for c in rings:
            side = [(x + dy * off * way, y - dx * off * way) for x, y, dx, dy in _walk(c, 0.012)]
            side = [p for k, p in enumerate(side) if not k or math.hypot(p[0] - side[k - 1][0], p[1] - side[k - 1][1]) > 1e-5]
            if len(side) < 3:
                continue
            pts = _walk(side, 0.026)
            for a, b in zip(pts[::2], pts[1::2]):
                if min(_far(a[0], a[1], rings), _far(b[0], b[1], rings)) > off - 0.004 and math.hypot(a[0] - b[0], a[1] - b[1]) > 0.012:
                    got.append((a[0], a[1], b[0], b[1]))
        _MADE[key] = got
    return _MADE[key]


def _squares(font, ch, step):
    """Pixel: the squares of a letter, [(column, row), ...], or None."""
    key = ("square", font, ch, step)
    if key not in _MADE:
        rings, got = _outline(font, ch), None
        if rings:
            got, ys = [], [p[1] for c in rings for p in c]
            for row in range(int(math.floor(min(ys) / step)), int(math.ceil(max(ys) / step))):
                part = {}
                for k in range(4):
                    for a, b in _spans_at(rings, (row + (k + 0.5) / 4.0) * step):
                        for q in range(int(math.floor(a / step)), int(math.ceil(b / step))):
                            part[q] = part.get(q, 0.0) + max(0.0, min(b / step, q + 1) - max(a / step, q)) / 4.0
                got += [(q, row) for q in sorted(part) if part[q] > (0.5 if step < 0.05 else 0.4)]
        _MADE[key] = got
    return _MADE[key]


def _joined(cells):
    """Squares that touch in a row are one bar: [(first column, column after the last, row), ...]."""
    out = []
    for col, row in sorted(cells, key=lambda c: (c[1], c[0])):
        if out and out[-1][2] == row and out[-1][1] == col:
            out[-1][1] = col + 1
        else:
            out.append([col, col + 1, row])
    return out


def _drawn_line(font, ch, take):
    """Sketch: the letter's edge as a hand draws it, a little different at each take: [[(x, y, dx, dy), ...], ...]."""
    key = ("line", font, ch, take)
    if key not in _MADE:
        got, rnd = [], random.Random(take * 31 + ord(ch) * 7)
        for c in _outline(font, ch) or []:
            f = [rnd.uniform(0, 6.28) for _q in range(4)]
            pts, at = _walk(c, 0.055), 0.0
            pts = [(x + 0.0045 * (math.sin(k * 0.5 + f[0]) + 0.6 * math.sin(k * 1.27 + f[1])), y + 0.0045 * (math.sin(k * 0.44 + f[2]) + 0.6 * math.sin(k * 1.16 + f[3]))) for k, (x, y, _a, _b) in enumerate(pts)]
            n, out = len(pts), []
            for k, (x, y) in enumerate(pts):
                (xa, ya), (xb, yb) = pts[k - 1], pts[(k + 1) % n]
                d = math.hypot(xb - xa, yb - ya) or 1.0
                out.append((x, y, (xb - xa) / d, (yb - ya) / d))
            got.append(out)
        _MADE[key] = got
    return _MADE[key]


def _face(font, bold=True):
    m = _metrics()
    return m.get("%s|%d" % (font, 1 if bold else 0)) or m.get("%s|0" % font)


def _run_w(text, f, size):
    adv, fb = f["adv"], f["fallback"]
    return sum(adv.get(str(ord(ch)), fb) for ch in text) * size / float(f["em"])


def _text_w(text, font, size, bold=True):
    """Width in pixels of `text` at ASS font size `size`, as libass draws it
    (1.94.37: English runs measured in the partner font they are drawn in)."""
    f = _face(font, bold)
    if not f:
        return len(text) * size * 0.52             # no metrics: a fair guess
    part = LATIN_PARTNER.get(font)
    pf = _face(part[0], bold) if part else None
    if not pf:
        return _run_w(text, f, size)
    w, pos = 0.0, 0
    for m in LATIN_RUN.finditer(text):
        w += _run_w(text[pos:m.start()], f, size) + _run_w(m.group(0), pf, size * part[1])
        pos = m.end()
    return w + _run_w(text[pos:], f, size)


def _legacy_fit(words, font, size, width, NW, o):
    """Legacy styles draw with WrapStyle 2 (no auto-wrap). Shrink them when a
    whole phrase would be wider than the frame, the way the self-placed and
    template styles already do — otherwise Amharic captions are cut off at
    both ends on portrait video (1.94.12). Ordinary phrases are untouched."""
    widest = 1.0
    for g in _phrases(words, NW or 5, o):
        w = sum(_text_w(x[0].lstrip(EM), font, size) *
                (EMPH_SCALE / 100.0 if x[0].startswith(EM) else 1.0) for x in g)
        w += _text_w(" ", font, size) * (len(g) - 1)
        if w > widest:
            widest = w
    # Only the frame edge clips here (WrapStyle 2 ignores the side margins).
    # A smaller 0.86 aesthetic limit would shrink ordinary larger sizes too.
    return 1.0 if widest <= width * 0.98 else width * 0.98 / widest


def _ink_offset(font, size, bold=True):
    """How far below the line box centre the middle of Ethiopic letters is."""
    f = _face(font, bold)
    if not f:
        return size * 0.08
    em = float(f["em"])
    return ((f["ascent"] - (f["ink_top"] + f["ink_bottom"]) / 2.0) / em - 0.5) * size


def _place(words, font, size, width, height, o, bottom_frac, gap=0.28):
    """Centre x, centre y and width of every word of a phrase: rows no wider
    than 86% of the frame, the block placed like the other styles."""
    max_w = width * 0.86
    sp = _text_w(" ", font, size) + size * gap * 0.25
    # an emphasized word is drawn EMPH_SCALE bigger: give it that much room
    ws = [_text_w(w.lstrip(EM), font, size) * (EMPH_SCALE / 100.0 if w.startswith(EM) else 1) for w in words]
    rows, cur, cw = [], [], 0.0
    for i, w in enumerate(ws):
        need = w if not cur else cw + sp + w
        if cur and need > max_w:
            rows.append(cur)
            cur, cw = [i], w
        else:
            cur.append(i)
            cw = need
    if cur:
        rows.append(cur)
    # two lines (1.50): one row is cut where both halves are about as wide
    if o.get("lines") == 2 and len(rows) == 1 and len(words) >= 2:
        full = sum(ws) + sp * (len(ws) - 1)
        best, acc = 1, 0.0
        for j in range(1, len(ws)):
            acc += ws[j - 1] + (sp if j > 1 else 0)
            if abs(full - sp - 2 * acc) < abs(full - sp - 2 * (sum(ws[:best]) + sp * (best - 1))):
                best = j
        rows = [list(range(best)), list(range(best, len(ws)))]
    row_h = size * 1.18
    block_h = row_h * len(rows)
    h = float(height)
    portrait = height > width
    if o.get("y") is not None:
        top = h * o["y"] - block_h
    elif o["pos"] == "middle":
        top = h / 2 - block_h / 2
    elif o["pos"] == "top":
        top = h * 0.08
    elif o["pos"] == "safe":
        top = h - h * (0.30 if portrait else 0.16) - block_h
    else:
        top = h - h * bottom_frac - block_h
    out = [None] * len(words)
    for r, row in enumerate(rows):
        total = sum(ws[i] for i in row) + sp * (len(row) - 1)
        x = width / 2.0 - total / 2
        cy = top + row_h * r + row_h / 2
        for i in row:
            out[i] = (x + ws[i] / 2, cy, ws[i])
            x += ws[i] + sp
    return out


def _pill(w, h, r):
    """A rounded rectangle w x h (corner radius r) as an ASS drawing."""
    r = min(r, w / 2.0, h / 2.0)
    c = r * 0.4477                                   # bezier circle constant (1 - 0.5523)
    f = lambda v: ("%.1f" % v).rstrip("0").rstrip(".")
    return ("m %s 0 l %s 0 b %s 0 %s %s %s %s l %s %s b %s %s %s %s %s %s l %s %s b %s %s 0 %s 0 %s "
            "l 0 %s b 0 %s %s 0 %s 0") % (
        f(r), f(w - r), f(w - c), f(w), f(c), f(w), f(r), f(w), f(h - r), f(w), f(h - c), f(w - c), f(h), f(w - r), f(h),
        f(r), f(h), f(c), f(h), f(h - c), f(h - r), f(r), f(c), f(c), f(r))


def _glide_tags(x0, y0, x1, y1, dur, big):
    """Move a line from (x0, y0) to where it is drawn (x1, y1) with an ease-out.
    libass \\move cannot ease, so the line turns a tiny angle around a far
    point on the perpendicular bisector: that moves it along an almost
    straight path, and \\t eases the turn."""
    dx, dy = x0 - x1, y0 - y1
    d = math.hypot(dx, dy)
    if d < 0.5:
        return ""
    R = 60.0 * big
    mx, my = (x0 + x1) / 2.0, (y0 + y1) / 2.0
    ux, uy = -dy / d, dx / d                          # perpendicular to the move
    ox, oy = mx + ux * R, my + uy * R
    # angle that takes the drawn point (x1, y1) to the start (x0, y0)
    a1 = math.atan2(y1 - oy, x1 - ox)
    a0 = math.atan2(y0 - oy, x0 - ox)
    ang = -math.degrees(a0 - a1)                      # screen y points down: ASS \frz is counter-clockwise
    # ease-in-out: speeds up gently, then settles (two halves of the turn)
    half = dur // 2
    return "\\org(%d,%d)\\frz%.4f\\t(0,%d,2,\\frz%.4f)\\t(%d,%d,0.5,\\frz0)" % (
        round(ox), round(oy), ang, half, ang / 2, half, dur)


def _modern(words, style, width, height, font, K, NW, o):
    """glide / spotlight / bounce / highlight. Returns (dialogue lines, style lines)."""
    h = float(height)
    portrait = height > width
    big = max(width, height)
    size = round(K * h * ((0.056 if style != "spotlight" else 0.054) if portrait else (0.066 if style != "spotlight" else 0.062)))
    # one long word must still fit the frame: then everything gets smaller
    widest = max([_text_w(w[0].lstrip(EM), font, size) * (EMPH_SCALE / 100.0 if w[0].startswith(EM) else 1)
                  for w in words] + [1])
    if widest > width * 0.86:
        size = max(8, int(size * width * 0.86 / widest))
    bottom = 0.24 if portrait else 0.10
    bord = size * 0.075
    st = "\n".join([
        "Style: S,%s,%d,%s,%s,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,%.1f,%.1f,5,0,0,0,1" % (
            font, size, WHITE, WHITE, bord, size * 0.045),
        "Style: P,%s,%d,%s,%s,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1" % ((font, size) + ((YELLOW,) * 2 if style == "highlight" else (VIOLET,) * 2)),
    ])
    lines = []
    groups = _phrases(words, NW or {"glide": 3, "spotlight": 3, "bounce": 3, "highlight": 3}[style], o)
    slide_in = o.get("anim") in ("slide", "drop")
    for g, (s0, e) in zip(groups, _spans(groups)):
        # word gaps: the pill needs room around its word; a growing word too
        places = _place([w[0] for w in g], font, size, width, height, o, bottom,
                        gap={"glide": 0.9, "spotlight": 0.45, "bounce": 0.28, "highlight": 0.9}[style])
        if style == "highlight":
            # 1.95.33: the spoken word in black on a real rounded box (it was
            # its own thick, blurred outline - a smudge)
            ink = _ink_offset(font, size) - size * 0.025
            ph, padx = size * 1.08, size * 0.2
            for i, w in enumerate(g):
                cx, cy, tw = places[i]
                ws = s0 if i == 0 else w[1]
                we = g[i + 1][1] if i + 1 < len(g) else e
                if we <= ws:
                    continue
                pw = tw + 2 * padx
                grow = "" if i == 0 else "\\fscx88\\fscy88\\t(0,110,0.5,\\fscx100\\fscy100)"
                tags = "{\\an5\\pos(%d,%d)\\fad(%d,%d)}{\\bord0\\shad0\\blur0.6%s\\p1}%s" % (
                    round(cx), round(cy + ink), 100 if i == 0 else 50, 90 if i == len(g) - 1 else 0, grow, _pill(pw, ph, ph * 0.24))
                lines.append("Dialogue: 1,%s,%s,P,,0,0,0,,%s%s" % (_ts(ws), _ts(we), IN if i == 0 else _cont(ws - s0), tags))
            for i, w in enumerate(g):
                cx, cy, tw = places[i]
                a = 0 if i == 0 else max(0, int(round((w[1] - s0) * 1000)))
                b = int(round((g[i + 1][1] - s0) * 1000)) if i + 1 < len(g) else 0
                on = "\\1c%s&\\3a&HFF&\\4a&HFF&" % BLACK
                lit = "{%s}" % on if i == 0 else "{\\t(%d,%d,%s)}" % (a, a + 70, on)
                off = "{\\t(%d,%d,\\1c%s&\\3a&HFF&\\4a&H8C&)}" % (b, b + 70, WHITE) if b else ""
                lines.append("Dialogue: 2,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)\\fad(120,90)}%s%s%s" % (
                    _ts(s0), _ts(e), IN, round(cx), round(cy), lit, off, w[0]))
        elif style == "glide":
            ink = _ink_offset(font, size) - size * 0.025   # (measured: tall letters sit a little higher)
            ph = size * 1.06                                 # room for the letters and their outline
            padx = size * 0.26
            soft = "" if o.get("anim") == "blur" else "\\blur0.6"     # (blur-in sets its own)
            for i, w in enumerate(g):
                ws = s0 if i == 0 else w[1]
                we = g[i + 1][1] if i + 1 < len(g) else e
                if we <= ws:
                    continue
                cx, cy, tw = places[i]
                pw = tw + 2 * padx
                x, y = cx - pw / 2, cy + ink - ph / 2
                if i == 0:
                    # its own grow-in only with the style's own entrance
                    move = "\\fscx82\\fscy82\\t(0,180,0.5,\\fscx100\\fscy100)" if o.get("anim") == "auto" else ""
                    # the last piece of the pill fades out with the words
                    first = "{\\an7\\pos(%d,%d)\\fad(120,%d)}" % (round(x), round(y), 90 if i == len(g) - 1 else 0)
                    lines.append("Dialogue: 1,%s,%s,P,,0,0,0,,%s%s{\\bord0\\shad0%s%s\\p1}%s" % (
                        _ts(ws), _ts(we), IN, first, soft, move, _pill(pw, ph, ph * 0.32)))
                    continue
                px, py, pw0 = places[i - 1]
                x0, y0 = px - (pw0 + 2 * padx) / 2, py + ink - ph / 2
                dur = max(60, min(220, int((we - ws) * 1000 * 0.6)))
                s_from = 100.0 * (pw0 + 2 * padx) / pw
                scale = "\\fscx%.1f\\t(0,%d,2,\\fscx%.1f)\\t(%d,%d,0.5,\\fscx100)" % (
                    s_from, dur // 2, (s_from + 100) / 2, dur // 2, dur)
                if slide_in and ws - s0 < 0.32:
                    # the whole phrase is still sliding in (that turn is taken):
                    # a straight move for the pill
                    glide = "\\move(%d,%d,%d,%d,0,%d)" % (round(x0), round(y0), round(x), round(y), dur)
                    pos = ""
                else:
                    glide = _glide_tags(x0, y0, x, y, dur, big)
                    pos = "\\pos(%d,%d)" % (round(x), round(y))
                lines.append("Dialogue: 1,%s,%s,P,,0,0,0,,%s{\\an7%s%s}{\\bord0\\shad0%s%s%s\\p1}%s" % (
                    _ts(ws), _ts(we), _cont(ws - s0), pos, "\\fad(0,90)" if i == len(g) - 1 else "",
                    soft, glide, scale, _pill(pw, ph, ph * 0.32)))
            for i, w in enumerate(g):
                cx, cy, tw = places[i]
                # (on the pill the letters need no dark edge: it looked like smoke)
                a = max(0, int(round((w[1] - s0) * 1000)))
                b = int(round((g[i + 1][1] - s0) * 1000)) if i + 1 < len(g) else 0
                on = "\\3a&HFF&\\4a&HFF&"
                clean = ("{%s}" % on if i == 0 else "{\\t(%d,%d,%s)}" % (a, a + 160, on)) + (
                    "{\\t(%d,%d,\\3a&HFF&\\4a&H8C&)}" % (b, b + 160) if b else "")
                lines.append("Dialogue: 2,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)\\fad(120,90)}%s%s" % (
                    _ts(s0), _ts(e), IN, round(cx), round(cy), clean, w[0]))
        elif style == "spotlight":
            for i, w in enumerate(g):
                cx, cy, tw = places[i]
                a = max(0, int(round((w[1] - s0) * 1000)))
                b = max(a + 60, int(round((w[2] - s0) * 1000)))
                lit = ("{\\alpha&H99&\\1c%s&\\t(%d,%d,0.6,\\alpha&H00&\\1c%s&\\fscx112\\fscy112)"
                       "\\t(%d,%d,1.4,\\alpha&H40&\\1c%s&\\fscx100\\fscy100)}") % (
                    WHITE, max(0, a - 40), a + 110, SPOT, b, b + 160, WHITE)
                lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)\\fad(140,110)}%s%s" % (
                    _ts(s0), _ts(e), IN, round(cx), round(cy), lit, w[0]))
        else:  # bounce
            lift = size * 0.45
            for i, w in enumerate(g):
                cx, cy, tw = places[i]
                ws = s0 if i == 0 else max(s0, w[1] - 0.04)
                if ws >= e:
                    continue
                spoken = max(0, int(round((w[2] - ws) * 1000)))
                col = "{\\1c%s&\\t(%d,%d,\\1c%s&)}" % (YELLOW, spoken, spoken + 140, WHITE)
                # spring: up from below, a little past the line, settle (the
                # first word's spring is the phrase entrance, so it sits in the
                # first block where a chosen entrance replaces it)
                ang = math.degrees(math.atan(lift / (20.0 * width)))
                spring = ("\\org(%d,%d)\\frz%.4f\\fscx86\\fscy86\\t(0,170,0.5,\\frz%.4f\\fscx104\\fscy104)"
                          "\\t(170,280,1.3,\\frz0\\fscx100\\fscy100)") % (-20 * width, round(cy), -ang, ang * 0.14)
                if i == 0:
                    lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)\\fad(90,90)%s}%s%s" % (
                        _ts(ws), _ts(e), IN, round(cx), round(cy), spring, col, w[0]))
                    continue
                lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,{\\an5\\pos(%d,%d)\\fad(90,90)}{%s}%s%s" % (
                    _ts(ws), _ts(e), round(cx), round(cy), spring, col, w[0]))
    return lines, st


# ── Caption templates (1.66): professional looks, fully customizable ─────────
# A template is a look made of numbers: the font, the colours, the outline, the
# shadow, the glow, the box, the gradient and how the spoken word is marked.
# One drawing code draws every template, so a look is DATA - the editor can
# change it, save it under a name and share it as a file.
#
# mode: line   the phrase on one line, the spoken word marked
#       word   one word at a time, big
#       reveal the phrase is placed at once, each word appears when it is said
#       chip   every word in its own rounded box
#       arch   the words follow an upward curve
# hl:   none | colour | fill | box   (how the spoken word is marked)
TEMPLATE_DEFAULT = {
    "font": "sans",
    "size": 1.0,          # text size (1.0 = the size of the older styles)
    "size_wide": 0.0,     # 1.95.78 its size on wide video (0 = the same as "size")
    "upper": False,       # ALL CAPS
    "spacing": 0.0,       # letter spacing (x the font size)
    "text": "#FFFFFF",    # text colour
    "accent": "#FFD400",  # the colour of the spoken word
    "outline": "#000000",
    "outline_w": 0.0,     # outline width (x the font size)
    "shadow": "#000000",
    "shadow_w": 0.0,      # shadow depth (x the font size)
    "glow": "",           # glow colour ("" = no glow)
    "glow_w": 0.0,        # glow width (x the font size)
    "box": "",            # box colour ("" = no box)
    "box_a": 0.6,         # box opacity (0-1)
    "box_pad": 0.22,      # box padding (x the font size)
    "box_r": 0.0,         # box corner radius (x the font size; 0 = square)
    "grad_a": "",         # gradient start colour ("" = no gradient)
    "grad_b": "",         # gradient end colour
    "words": 3,           # words per caption
    "align": "center",    # center | left | right
    "hl": "colour",       # how the spoken word is marked
    "anim": "auto",       # entrance animation
    "mode": "line",
    "kin": "",            # mode "kin": which premium movement (_kinetic)
    "arc": 13.0,          # arch: degrees per word
    "bold": True,
    "rows": 1,            # 2 = the phrase may stack on two animated lines
    "wrap": 0.86,         # the widest a line may be (x the frame width)
    "line_gap": 1.14,     # distance between stacked lines (x the font size)
    "stagger": 0.09,      # seconds between the lines' entrances
    "exit": 0,            # fade-out of each line (ms; 0 = none)
    "pill_text": "",      # 1.94.84 chip look without boxes: a pill behind the spoken word, its text colour
    "acc_b": "",          # 1.94.83 the accent's bottom colour (the spoken word's own gradient)
}

# The built-in templates. Names are what the editor sees (Amharic in i18n.js).
TEMPLATES = {
    # 1.94.84 elite one-line looks (owner: "remove the 2 and 3 line templates -
    # they cannot be customized; make the one-line ones very elite and
    # professional"). Every look is ONE line. Each has its own idea, not just a
    # colour: a soft premium shadow (_soften finish) instead of a hard outline,
    # top-to-bottom gradient fills (_vgrad), a rounded pill behind the spoken
    # word, glass / paper / gold boxes, soft neon glows, spaced serif titles.
    # The old stacked ids still open (TEMPLATE_ALIASES).

    # 1.95.78 the Pro looks (owner: "too many styles, none perfect"): eight
    # hand-tuned looks, judged on real footage at 9:16 and 16:9 - heavy clean
    # letters, a thin edge with a soft shadow (owner's pick, not a thick black
    # stroke), one line in the same safe place, their own size on wide video.
    "proclean": {"name": "Clean", "look": {"font": "sansmedium", "size": 0.92, "bold": False, "text": "#FFFFFF", "accent": "#FFFFFF", "outline": "#000000", "outline_w": 0.03, "shadow_w": 0.07, "hl": "none", "mode": "line", "words": 4, "wrap": 0.8, "anim": "fade", "size_wide": 1.05}},
    "probold": {"name": "Bold", "look": {"font": "sansblack", "size": 1.08, "bold": False, "text": "#FFFFFF", "accent": "#FFD23F", "outline": "#000000", "outline_w": 0.03, "shadow_w": 0.07, "hl": "colour", "mode": "line", "words": 3, "wrap": 0.8, "anim": "pop", "size_wide": 1.45}},
    "prohighlight": {"name": "Highlight", "look": {"font": "sansblack", "size": 1.04, "bold": False, "text": "#FFFFFF", "accent": "#FFD23F", "pill_text": "#111111", "outline": "#000000", "outline_w": 0.03, "shadow_w": 0.07, "box_pad": 0.18, "hl": "colour", "mode": "chip", "words": 3, "wrap": 0.8, "anim": "slide", "size_wide": 1.4}},
    "prokaraoke": {"name": "Karaoke", "look": {"font": "sansblack", "size": 1.04, "bold": False, "text": "#FFFFFF", "accent": "#5CE1A0", "outline": "#000000", "outline_w": 0.03, "shadow_w": 0.07, "hl": "fill", "mode": "line", "words": 3, "wrap": 0.8, "anim": "fade", "size_wide": 1.4}},
    "prooneword": {"name": "One word", "look": {"font": "sansblack", "size": 1.5, "bold": False, "text": "#FFFFFF", "accent": "#FFD23F", "outline": "#000000", "outline_w": 0.035, "shadow_w": 0.07, "hl": "none", "mode": "word", "words": 1, "anim": "pop", "size_wide": 1.9}},
    "protv": {"name": "TV box", "look": {"font": "sansmedium", "size": 0.9, "bold": False, "text": "#FFFFFF", "accent": "#FFD27A", "box": "#0B0D12", "box_a": 0.72, "box_r": 0.28, "box_pad": 0.26, "hl": "colour", "mode": "line", "words": 4, "wrap": 0.8, "anim": "fade", "size_wide": 1.05}},
    "procinema": {"name": "Cinema", "look": {"font": "serifmedium", "size": 0.86, "bold": False, "spacing": 0.02, "text": "#F4F1EA", "accent": "#FFFFFF", "outline": "#000000", "outline_w": 0.03, "shadow_w": 0.07, "hl": "none", "mode": "line", "words": 5, "wrap": 0.78, "anim": "fade", "size_wide": 1.0}},
    "progold": {"name": "Gold", "look": {"font": "serifblack", "size": 1.04, "bold": False, "spacing": 0.01, "text": "#F3D38A", "accent": "#FFF6DA", "grad_a": "#FFEDB5", "grad_b": "#C08A2A", "outline": "#1A1000", "outline_w": 0.03, "shadow_w": 0.07, "hl": "colour", "mode": "line", "words": 3, "wrap": 0.8, "anim": "fadeup", "size_wide": 1.35}},
    # the premium looks (owner: "one line text only, very elite level"): one
    # line, calm letters, each with its own movement (see _kinetic)
    "kvoice": {"name": "Voice", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "voice", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FFFFFF", "words": 3, "wrap": 0.88, "size": 1.42, "size_wide": 1.85}},
    "ksilk": {"name": "Silk", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "silk", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FFDFA3", "words": 3, "wrap": 0.88, "size": 1.42, "size_wide": 1.85}},
    "kgold": {"name": "Key word", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "gold", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FFDFA3", "words": 3, "wrap": 0.88, "size": 1.38, "size_wide": 1.8}},
    "kglide": {"name": "Card", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "glide", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FFFFFF", "pill_text": "#101114", "words": 3, "wrap": 0.88, "size": 1.3, "size_wide": 1.7}},
    "klight": {"name": "Gold light", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "light", "font": "sanssemi", "text": "#ECBE68", "accent": "#FFFFFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kpen": {"name": "Pen", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "pen", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FFDFA3", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kcarve": {"name": "Carved", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "carve", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FFFFFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kglass": {"name": "Glass", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "glass", "font": "sanssemi", "text": "#FFFFFF", "accent": "#D3E1F5", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kpearl": {"name": "Pearl", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "pearl", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FFD9E6", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kember": {"name": "Ember", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "ember", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FF7A36", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kcrystal": {"name": "Crystal", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "crystal", "font": "sanssemi", "text": "#FFFFFF", "accent": "#A3B8E6", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "krose": {"name": "Rose gold", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "rose", "font": "sanssemi", "text": "#EDB8A4", "accent": "#FFE9DF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kmended": {"name": "Mended", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "mend", "font": "sanssemi", "text": "#FBFAF6", "accent": "#F0C264", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kdust": {"name": "Gold dust", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "dust", "font": "sanssemi", "text": "#E9B653", "accent": "#FFF3D0", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kmercury": {"name": "Mercury", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "mercury", "font": "sanssemi", "text": "#F4F8FC", "accent": "#8FA0B3", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kmirror": {"name": "Mirror", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "mirror", "font": "sanssemi", "text": "#FFFFFF", "accent": "#A9BAD0", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kfrost": {"name": "Frost", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "frost", "font": "sanssemi", "text": "#FFFFFF", "accent": "#79B1E2", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "ksmoke": {"name": "Smoke", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "smoke", "font": "sanssemi", "text": "#FFFFFF", "accent": "#E3E9F2", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "ksatin": {"name": "Satin", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "satin", "font": "sanssemi", "text": "#E4C08C", "accent": "#FFF0D2", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "klamp": {"name": "Lamp", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "lamp", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FFC873", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kaurora": {"name": "Aurora", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "aurora", "font": "sanssemi", "text": "#FFFFFF", "accent": "#B36BFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "ktitan": {"name": "Titanium", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "titan", "font": "sanssemi", "text": "#C4CCD6", "accent": "#FFFFFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "ksunrise": {"name": "Sunrise", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "sunrise", "font": "sanssemi", "text": "#FF9E66", "accent": "#A9C6F2", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kmoon": {"name": "Moon", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "moon", "font": "sanssemi", "text": "#FFFFFF", "accent": "#7E95C6", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kamber": {"name": "Amber", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "amber", "font": "sanssemi", "text": "#F79A1E", "accent": "#FFEDB8", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kgarden": {"name": "Garden", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "garden", "font": "sanssemi", "text": "#2E9F62", "accent": "#FFFCDC", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kprism": {"name": "Prism", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "prism", "font": "sanssemi", "text": "#FFFFFF", "accent": "#3C8CFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "klagoon": {"name": "Lagoon", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "lagoon", "font": "sanssemi", "text": "#27C4D2", "accent": "#FFFFFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "ksapphire": {"name": "Sapphire", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "sapphire", "font": "sanssemi", "text": "#2E62F0", "accent": "#A9D2FF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kchampagne": {"name": "Champagne", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "champagne", "font": "sanssemi", "text": "#EFCF8E", "accent": "#FFFBEA", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kwindow": {"name": "Window", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "window", "font": "sanssemi", "text": "#FFF0D0", "accent": "#A48CB4", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kvelvet": {"name": "Velvet", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "velvet", "font": "sanssemi", "text": "#E0304E", "accent": "#FFC2CB", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kduo": {"name": "Duo", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "duo", "font": "sanssemi", "text": "#7B55D9", "accent": "#FF4F7B", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kheat": {"name": "Heat", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "heat", "font": "sanssemi", "text": "#FFA51E", "accent": "#3B2FD0", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kiris": {"name": "Iris", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "iris", "font": "sanssemi", "text": "#EEF0FF", "accent": "#7A4DFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kink": {"name": "Ink", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "ink", "font": "sanssemi", "text": "#7C3DFF", "accent": "#FF63D8", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kpolar": {"name": "Polar", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "polar", "font": "sanssemi", "text": "#1FD6A8", "accent": "#A06BFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kgloss": {"name": "Gloss", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "gloss", "font": "sanssemi", "text": "#FF2F80", "accent": "#FFFFFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kbeam": {"name": "Beam", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "beam", "font": "sanssemi", "text": "#2E6BFF", "accent": "#7A3BFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kjelly": {"name": "Jelly", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "jelly", "font": "sanssemi", "text": "#2FD65B", "accent": "#D9FF5A", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kstand": {"name": "Stand", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "stand", "font": "sanssemi", "text": "#FFB21E", "accent": "#D8400C", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kspin": {"name": "Spin", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "spin", "font": "sanssemi", "text": "#F4F7FF", "accent": "#7F8CAA", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kflag": {"name": "Flag", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "flag", "font": "sanssemi", "text": "#FF3A4A", "accent": "#FFD9A8", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kdrop": {"name": "Drop", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "drop", "font": "sanssemi", "text": "#1FA2FF", "accent": "#7CE3FF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "krush": {"name": "Rush", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "rush", "font": "sanssemi", "text": "#F4F9FF", "accent": "#3E8FE8", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "ktwist": {"name": "Twist", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "twist", "font": "sanssemi", "text": "#23DCC0", "accent": "#FF5A4E", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kswirl": {"name": "Swirl", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "swirl", "font": "sanssemi", "text": "#FF6A3D", "accent": "#FFD24A", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kfan": {"name": "Fan", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "fan", "font": "sanssemi", "text": "#A43BFF", "accent": "#E7A6FF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kripple": {"name": "Ripple", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "ripple", "font": "sanssemi", "text": "#FF7C9C", "accent": "#FFE6C9", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kpour": {"name": "Pour", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "pour", "font": "sanssemi", "text": "#3BD46A", "accent": "#F1FF73", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "korbit": {"name": "Orbit", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "orbit", "font": "sanssemi", "text": "#FFB92E", "accent": "#FFF3C6", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kbrake": {"name": "Brake", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "brake", "font": "sanssemi", "text": "#E8102E", "accent": "#FF8D86", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kzip": {"name": "Zip", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "zip", "font": "sanssemi", "text": "#5468FF", "accent": "#C4D2FF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kfold": {"name": "Fold", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "fold", "font": "sanssemi", "text": "#FFB400", "accent": "#FFE21F", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kslice": {"name": "Slice", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "slice", "font": "sanssemi", "text": "#12CBEF", "accent": "#D6FBFF", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kreel": {"name": "Reel", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "reel", "font": "sanssemi", "text": "#F08A4B", "accent": "#FFE3C8", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kblock": {"name": "Block", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "block", "font": "sanssemi", "text": "#FF2FC6", "accent": "#FFB0EE", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kswing": {"name": "Swing", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "swing", "font": "sanssemi", "text": "#A8E62B", "accent": "#F6FFB8", "words": 3, "wrap": 0.88, "size": 1.36, "size_wide": 1.77}},
    "kboard": {"name": "Board", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "board", "font": "sanssemi", "text": "#FFD3E4", "accent": "#17513D", "words": 3, "wrap": 0.88, "size": 1.28, "size_wide": 1.67, "spacing": 0.11, "box": "#17513D", "box_a": 1}},
    "kretro": {"name": "Retro", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "retro", "font": "sanssemi", "text": "#FFF6E0", "accent": "#E4572E", "words": 3, "wrap": 0.88, "size": 1.4, "size_wide": 1.82, "spacing": 0.062}},
    "kpunch": {"name": "Punch", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "punch", "font": "sanssemi", "text": "#12060A", "accent": "#FF6B4A", "words": 3, "wrap": 0.88, "size": 1.32, "size_wide": 1.72, "spacing": 0.026, "box": "#FF6B4A", "box_a": 1}},
    "kdots": {"name": "Dots", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "dots", "font": "sanssemi", "text": "#DCC8FF", "accent": "#FFFFFF", "words": 3, "wrap": 0.88, "size": 1.52, "size_wide": 1.98, "spacing": 0.011}},
    "klines": {"name": "Lines", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "lines", "font": "sanssemi", "text": "#A6FFE0", "accent": "#08595C", "words": 3, "wrap": 0.88, "size": 1.56, "size_wide": 2.03, "spacing": 0.015}},
    "kkeys": {"name": "Keys", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "keys", "font": "sanssemi", "text": "#1D1B22", "accent": "#FFB52E", "words": 3, "wrap": 0.88, "size": 1.24, "size_wide": 1.61, "spacing": 0.125, "box": "#FBF7EF", "box_a": 1}},
    "kglitch": {"name": "Glitch", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "glitch", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FF1F4B", "words": 3, "wrap": 0.88, "size": 1.56, "size_wide": 2.03, "spacing": 0.012}},
    "ksketch": {"name": "Sketch", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "sketch", "font": "sanssemi", "text": "#FFF9EC", "accent": "#16C47F", "words": 3, "wrap": 0.88, "size": 1.54, "size_wide": 2.00, "spacing": 0.035}},
    "kstitch": {"name": "Stitch", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "stitch", "font": "sanssemi", "text": "#FF4F7E", "accent": "#3B1A4D", "words": 3, "wrap": 0.88, "size": 1.50, "size_wide": 1.95, "spacing": 0.06}},
    "kpixel": {"name": "Pixel", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "pixel", "font": "sanssemi", "text": "#FFFFFF", "accent": "#5BA8FF", "words": 3, "wrap": 0.88, "size": 1.58, "size_wide": 2.05, "spacing": 0.03}},
    "keclipse": {"name": "Eclipse", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "eclipse", "font": "sanssemi", "text": "#FFFFFF", "accent": "#FF9FD6", "words": 3, "wrap": 0.88, "size": 1.52, "size_wide": 1.98, "spacing": 0.02}},
    "kstretch": {"name": "Stretch", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "stretch", "font": "sanssemi", "text": "#FF7A2F", "accent": "#FFC21F", "words": 3, "wrap": 0.88, "size": 1.56, "size_wide": 2.03, "spacing": 0.02}},
    "kfilament": {"name": "Filament", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "filament", "font": "sanssemi", "text": "#FFF3C4", "accent": "#FF9A24", "words": 3, "wrap": 0.88, "size": 1.58, "size_wide": 2.05, "spacing": 0.035}},
    "kdunes": {"name": "Dunes", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "dunes", "font": "sanssemi", "text": "#FFF0CF", "accent": "#E8603F", "words": 3, "wrap": 0.88, "size": 1.6, "size_wide": 2.08, "spacing": 0.02}},
    "kcollage": {"name": "Collage", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "collage", "font": "sanssemi", "text": "#FFF4DC", "accent": "#F2452F", "words": 3, "wrap": 0.88, "size": 1.3, "size_wide": 1.69, "spacing": 0.135}},

    # clean
    "modern": {"name": "Modern", "look": {
        "font": "sansblack", "size": 1.0, "bold": False, "text": "#FFFFFF", "accent": "#FFFFFF",
        "grad_a": "#FFFFFF", "grad_b": "#D5DBE5", "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "none", "mode": "reveal", "words": 3, "anim": "fade"}},
    "minimal": {"name": "Minimal", "look": {
        "font": "sansmedium", "size": 0.95, "bold": False, "spacing": 0.02, "text": "#E4E8EE", "accent": "#FFFFFF",
        "outline_w": 0.05, "shadow_w": 0.06, "hl": "colour", "mode": "line", "words": 4, "anim": "fade"}},
    "subtitle": {"name": "Subtitle", "look": {
        "font": "sansmedium", "size": 0.88, "bold": False, "text": "#FFFFFF", "accent": "#FFD27A",
        "box": "#0A0C10", "box_a": 0.58, "box_r": 0.3, "box_pad": 0.24,
        "hl": "colour", "mode": "line", "words": 4, "anim": "fade"}},
    "documentary": {"name": "Documentary", "look": {
        "font": "serifmedium", "size": 1.0, "bold": False, "spacing": 0.02, "text": "#F1ECE1", "accent": "#FFFFFF",
        "outline_w": 0.05, "shadow_w": 0.06, "hl": "colour", "mode": "line", "words": 4, "anim": "fadeup"}},
    "editorial": {"name": "Editorial", "look": {
        "font": "serifmedium", "size": 1.06, "bold": False, "spacing": 0.02, "text": "#F6F2EA", "accent": "#F3DA9A",
        "acc_b": "#C99A3E", "outline_w": 0.05, "shadow_w": 0.06, "hl": "colour", "mode": "reveal", "words": 4, "anim": "fade"}},

    # creator
    "boldpop": {"name": "Bold Pop", "look": {
        "font": "sansblack", "size": 1.12, "bold": False, "text": "#FFFFFF", "accent": "#FFE29A", "acc_b": "#F2A23A",
        "grad_a": "#FFFFFF", "grad_b": "#D5DBE5", "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "line", "words": 2, "anim": "pop"}},
    "creator": {"name": "Creator", "look": {
        "font": "sansblack", "size": 1.0, "bold": False, "text": "#FFFFFF", "accent": "#FFD23F", "pill_text": "#111111",
        "outline_w": 0.05, "shadow_w": 0.06, "box_pad": 0.2, "upper": True,
        "hl": "colour", "mode": "chip", "words": 3, "anim": "pop"}},
    "bouncy": {"name": "Bouncy", "look": {
        "font": "sansblack", "size": 1.06, "bold": False, "text": "#FFFFFF", "accent": "#FF4F8B", "pill_text": "#FFFFFF",
        "outline_w": 0.05, "shadow_w": 0.06, "box_pad": 0.2,
        "hl": "colour", "mode": "chip", "words": 2, "anim": "bounce"}},
    "limepunch": {"name": "Lime Punch", "look": {
        "font": "sanscondblack", "size": 1.15, "bold": False, "text": "#FFFFFF", "accent": "#B8F34A", "pill_text": "#0E1A00",
        "outline_w": 0.05, "shadow_w": 0.06, "box_pad": 0.18,
        "hl": "colour", "mode": "chip", "words": 2, "anim": "snap"}},
    "snap": {"name": "Snap", "look": {
        "font": "sansblack", "size": 1.22, "bold": False, "text": "#FFFFFF", "accent": "#86F2C4", "acc_b": "#1FAE74",
        "grad_a": "#FFFFFF", "grad_b": "#D5DBE5", "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "word", "words": 1, "anim": "snap"}},
    "comic": {"name": "Comic", "look": {
        "font": "washra", "size": 1.12, "text": "#FFFFFF", "accent": "#FF9A7A", "acc_b": "#F0533A",
        "outline_w": 0.05, "shadow_w": 0.06, "hl": "colour", "mode": "line", "words": 2, "anim": "pop"}},
    "sweep": {"name": "Sweep", "look": {
        "font": "sansblack", "size": 1.05, "bold": False, "text": "#FFFFFF", "accent": "#7FE3FF",
        "outline_w": 0.05, "shadow_w": 0.06, "hl": "fill", "mode": "line", "words": 3, "anim": "pop"}},
    "arch": {"name": "Arch", "look": {
        "font": "sansblack", "size": 1.1, "bold": False, "text": "#FFFFFF", "accent": "#FFE29A", "acc_b": "#F2A23A",
        "grad_a": "#FFFFFF", "grad_b": "#D5DBE5", "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "arch", "arc": 16.0, "words": 3, "anim": "pop"}},

    # colour
    "gradient": {"name": "Gradient", "look": {
        "font": "sansblack", "size": 1.06, "bold": False, "text": "#FFFFFF", "accent": "#FFFDF8",
        "grad_a": "#FFD36B", "grad_b": "#FF5F3D", "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "line", "words": 3, "anim": "pop"}},
    "ocean": {"name": "Ocean", "look": {
        "font": "sansblack", "size": 1.05, "bold": False, "text": "#FFFFFF", "accent": "#FFFDF8",
        "grad_a": "#9AF2FF", "grad_b": "#2F7BF6", "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "line", "words": 3, "anim": "fadeup"}},
    "fire": {"name": "Fire", "look": {
        "font": "sansblack", "size": 1.1, "bold": False, "text": "#FFFFFF", "accent": "#FFFDF8",
        "grad_a": "#FFE9A0", "grad_b": "#FF4F1A", "glow": "#9E1F00", "glow_w": 0.1,
        "hl": "colour", "mode": "line", "words": 2, "anim": "rampup"}},
    "hotpink": {"name": "Hot Pink", "look": {
        "font": "sansblack", "size": 1.05, "bold": False, "text": "#FFFFFF", "accent": "#FF9CC6", "acc_b": "#FF4F97",
        "glow": "#4A0620", "glow_w": 0.1, "hl": "colour", "mode": "line", "words": 3, "anim": "bounce"}},
    "story": {"name": "Story", "look": {
        "font": "menberemedium", "size": 1.0, "bold": False, "text": "#FFF8EE", "accent": "#FFC48A", "acc_b": "#F08A3C",
        "grad_a": "#FFF8EE", "grad_b": "#EBD2AE", "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "line", "words": 4, "anim": "fade"}},

    # neon
    "neonglow": {"name": "Neon Glow", "look": {
        "font": "sansmedium", "size": 1.02, "bold": False, "text": "#FFFFFF", "accent": "#FFFFFF",
        "grad_a": "#FFFFFF", "grad_b": "#A8EBFF", "glow": "#1FA8FF", "glow_w": 0.2,
        "hl": "colour", "mode": "line", "words": 3, "anim": "fade"}},
    "flicker": {"name": "Flicker", "look": {
        "font": "sansmedium", "size": 1.02, "bold": False, "text": "#FFFFFF", "accent": "#FFC2C4",
        "grad_a": "#FFFFFF", "grad_b": "#FFC9CC", "glow": "#FF2D3A", "glow_w": 0.16,
        "hl": "colour", "mode": "line", "words": 3, "anim": "flicker"}},
    "ice": {"name": "Ice", "look": {
        "font": "sansmedium", "size": 1.0, "bold": False, "spacing": 0.03, "text": "#FFFFFF", "accent": "#FFFFFF",
        "grad_a": "#FFFFFF", "grad_b": "#B8E2FF", "glow": "#1E7FE0", "glow_w": 0.14,
        "hl": "colour", "mode": "line", "words": 3, "anim": "blurzoom"}},
    "retrowave": {"name": "Retro Wave", "look": {
        "font": "sansblack", "size": 1.05, "bold": False, "text": "#FFFFFF", "accent": "#FFFDF8",
        "grad_a": "#FF8AD8", "grad_b": "#7CE8FF", "glow": "#6D3FD6", "glow_w": 0.14,
        "hl": "colour", "mode": "line", "words": 3, "anim": "glow"}},
    "hacker": {"name": "Hacker", "look": {
        "font": "hibur", "size": 0.95, "text": "#8DFFA9", "accent": "#FFFFFF", "glow": "#00501C", "glow_w": 0.16,
        "hl": "colour", "mode": "line", "words": 4, "anim": "typewriter"}},

    # gold
    "luxgold": {"name": "Luxury Gold", "look": {
        "font": "serifblack", "size": 1.0, "bold": False, "spacing": 0.03, "text": "#E9C46A", "accent": "#FFF6DA",
        "grad_a": "#FFEDB5", "grad_b": "#B07A1E", "glow": "#4A2E00", "glow_w": 0.1, "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "reveal", "words": 3, "anim": "fadeup"}},
    "royal": {"name": "Royal", "look": {
        "font": "serifmedium", "size": 1.0, "bold": False, "spacing": 0.06, "text": "#F3E3B5", "accent": "#FFFFFF",
        "grad_a": "#FFF3CF", "grad_b": "#CFA24C", "glow": "#3A2400", "glow_w": 0.12, "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "reveal", "words": 3, "anim": "blur"}},
    "goldword": {"name": "Gold Word", "look": {
        "font": "serifblack", "size": 1.26, "bold": False, "spacing": 0.02, "text": "#E9C46A", "accent": "#FFF6DA",
        "grad_a": "#FFEDB5", "grad_b": "#B07A1E", "glow": "#4A2E00", "glow_w": 0.12, "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "word", "words": 1, "anim": "zoom"}},
    "archgold": {"name": "Arch Gold", "look": {
        "font": "serifblack", "size": 1.08, "bold": False, "text": "#E9C46A", "accent": "#FFF6DA",
        "grad_a": "#FFEDB5", "grad_b": "#B07A1E", "outline_w": 0.05, "shadow_w": 0.06,
        "hl": "colour", "mode": "arch", "arc": 16.0, "words": 3, "anim": "pop"}},
    "goldbox": {"name": "Gold Box", "look": {
        "font": "serifmedium", "size": 0.95, "bold": False, "spacing": 0.03, "text": "#F6F1E7", "accent": "#F3DA9A",
        "acc_b": "#C99A3E", "box": "#0B0A08", "box_a": 0.78, "box_r": 0.3, "box_pad": 0.28,
        "hl": "colour", "mode": "line", "words": 3, "anim": "slide"}},
    "goldchips": {"name": "Gold Chips", "look": {
        "font": "sansmedium", "size": 0.95, "bold": False, "text": "#FBF7EC", "accent": "#946410",
        "box": "#14100A", "box_a": 0.88, "box_r": 0.42, "hl": "colour", "mode": "chip", "words": 3, "anim": "pop"}},

    # boxes
    "glass": {"name": "Glass Box", "look": {
        "font": "sansmedium", "size": 0.95, "bold": False, "text": "#FFFFFF", "accent": "#9FDBFF",
        "box": "#0B0F14", "box_a": 0.55, "box_r": 0.42, "box_pad": 0.3,
        "hl": "colour", "mode": "line", "words": 3, "anim": "fade"}},
    "paperink": {"name": "Paper", "look": {
        "font": "serifmedium", "size": 0.88, "bold": False, "text": "#1A1A1E", "accent": "#B3261E",
        "box": "#FAF7F0", "box_a": 0.97, "box_r": 0.22, "box_pad": 0.28,
        "hl": "colour", "mode": "line", "words": 4, "anim": "fade"}},
    "sticker": {"name": "Sticker", "look": {
        "font": "sansblack", "size": 1.0, "bold": False, "text": "#111111", "accent": "#E11D48",
        "box": "#FFFFFF", "box_a": 0.98, "box_r": 0.45, "box_pad": 0.26,
        "hl": "colour", "mode": "line", "words": 3, "anim": "pop"}},
    "newsbar": {"name": "News Bar", "look": {
        "font": "sansmedium", "size": 0.9, "bold": False, "text": "#FFFFFF", "accent": "#FFD27A",
        "box": "#B3122E", "box_a": 0.95, "box_r": 0.12, "box_pad": 0.24,
        "hl": "colour", "mode": "line", "words": 4, "anim": "slide"}},
    "chips": {"name": "Chips", "look": {
        "font": "sansmedium", "size": 0.92, "bold": False, "text": "#FFFFFF", "accent": "#6F5BFF",
        "box": "#12151C", "box_a": 0.82, "box_r": 0.42, "hl": "colour", "mode": "chip", "words": 3, "anim": "pop"}},
    "candychips": {"name": "Candy Chips", "look": {
        "font": "menberemedium", "size": 0.95, "bold": False, "text": "#FFFFFF", "accent": "#6F5BFF",
        "box": "#FF7EB3", "box_a": 0.94, "box_r": 0.5, "hl": "colour", "mode": "chip", "words": 3, "anim": "bounce"}},

    # hand
    "brush": {"name": "Brush", "look": {
        "font": "tint", "size": 1.14, "text": "#FFFFFF", "accent": "#FFC48A", "acc_b": "#F08A3C", "glow": "#2A1A0A", "glow_w": 0.12,
        "outline_w": 0.05, "shadow_w": 0.06, "hl": "colour", "mode": "line", "words": 3, "anim": "wave"}},
    "handwritten": {"name": "Handwritten", "look": {
        "font": "fantuwua", "size": 1.3, "text": "#FFFFFF", "accent": "#FFB3C6", "glow": "#2A0A14", "glow_w": 0.12,
        "outline_w": 0.05, "shadow_w": 0.06, "hl": "colour", "mode": "reveal", "words": 4, "anim": "fade"}},
}

# 1.94.84: the stacked looks were removed; a project or preset that still names
# one opens with the closest one-line look
TEMPLATE_ALIASES = {
    "reels": "boldpop", "reelsgold": "luxgold", "reelsblue": "ocean",
    "kinetic": "boldpop", "kineticpop": "boldpop", "kineticice": "ice",
    "duo": "creator", "duogold": "royal",
}


def template(tid):
    """A template's look with the defaults filled in (None for an unknown id)."""
    tid = TEMPLATE_ALIASES.get(tid, tid)
    t = TEMPLATES.get(tid)
    if not t:
        return None
    look = dict(TEMPLATE_DEFAULT)
    look.update(t.get("look") or {})
    look["id"] = tid
    look["name"] = t.get("name") or tid
    return look


def template_ids():
    """The built-in template ids (the panel lists them next to the styles)."""
    return tuple(TEMPLATES.keys())


def _hex_rgb(h):
    m = re.match(r"^#?([0-9a-fA-F]{6})$", str(h or ""))
    if not m:
        return None
    v = m.group(1)
    return (int(v[0:2], 16), int(v[2:4], 16), int(v[4:6], 16))


def _mix(a, b, t):
    """Two colours mixed (t = 0 -> a, 1 -> b)."""
    ca, cb = _hex_rgb(a), _hex_rgb(b)
    if not ca or not cb:
        return a
    t = max(0.0, min(1.0, float(t)))
    return "#%02X%02X%02X" % tuple(int(round(ca[i] + (cb[i] - ca[i]) * t)) for i in range(3))


def _ass_color_a(hexrgb, opacity, default=None):
    """'#RRGGBB' with an opacity (0-1) -> ASS '&H<alpha>BBGGRR'."""
    rgb = _hex_rgb(hexrgb)
    if not rgb:
        return default
    a = int(round((1.0 - max(0.0, min(1.0, float(opacity)))) * 255))
    return "&H%02X%02X%02X%02X" % (a, rgb[2], rgb[1], rgb[0])


def _ass_hex(col):
    """An ASS colour ('&H00BBGGRR') back to '#RRGGBB' (the editor's colours are
    already ASS colours - see options())."""
    m = re.match(r"^&H([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$", str(col or ""))
    if not m:
        return ""
    return "#%s%s%s" % (m.group(4), m.group(3), m.group(2))


def _tpl_width(txts, font, size, look):
    """How wide the phrase is on the screen (the metrics of the font)."""
    sp = _text_w(" ", font, size) + size * look["spacing"]
    w = 0.0
    for x in txts:
        x = x.lstrip(EM)
        w += _text_w(x, font, size) + len(x) * size * look["spacing"]
    return w + sp * max(0, len(txts) - 1)


def _tpl_pos(size, width, height, o, bottom):
    """Where the caption block sits: (centre x, centre y)."""
    h = float(height)
    portrait = height > width
    block_h = size * 1.18
    if o.get("y") is not None:
        top = h * o["y"] - block_h
    elif o["pos"] == "middle":
        top = h / 2 - block_h / 2
    elif o["pos"] == "top":
        top = h * 0.08
    elif o["pos"] == "safe":
        top = h - h * (0.30 if portrait else 0.16) - block_h
    else:
        top = h - h * bottom - block_h
    return width / 2.0, top + block_h / 2


def _tpl_words(txts, look, tcol_a, acol_a, spoken=None):
    """The phrase in pieces: [[(colour, text, bigger)]] - one list per word.
    A gradient gives every letter its own colour, the spoken word and the
    *marked* words are in the accent colour."""
    ga, gb = look.get("grad_a"), look.get("grad_b")
    grad = False    # 1.94.83: top-to-bottom bands (_vgrad), not a colour per letter
    total = sum(len(x.lstrip(EM)) for x in txts) or 1
    out = []
    pos = 0
    for j, x in enumerate(txts):
        emph = x.startswith(EM)
        word = x.lstrip(EM)
        if look["upper"]:
            word = word.upper()
        if j == spoken or emph:
            out.append([(acol_a, word, emph)])
            pos += len(word)
            continue
        if grad:
            pieces = []
            for ch in word:
                pieces.append((_ass_color(_mix(ga, gb, pos / float(max(1, total - 1))), tcol_a), ch, False))
                pos += 1
            out.append(pieces)
        else:
            out.append([(tcol_a, word, False)])
            pos += len(word)
    return out


def _tpl_text(pieces):
    """The phrase's text with its colour tags."""
    out = []
    last = None
    for i, word in enumerate(pieces):
        if i:
            out.append(" ")
        for col, txt, big in word:
            if col != last:
                out.append("{\\1c%s&}" % col)
                last = col
            if big:
                out.append("{\\fscx%d\\fscy%d}" % (EMPH_SCALE, EMPH_SCALE))
            out.append(txt)
            if big:
                out.append("{\\fscx100\\fscy100}")
    return "".join(out)


def _tpl_arch(txts, font, size, width, height, o, look, bottom):
    """The words on an upward curve: (centre x, centre y, width, turn)."""
    n = len(txts)
    ws = [_text_w(x.lstrip(EM), font, size) for x in txts]
    sp = _text_w(" ", font, size)
    total = sum(ws) + sp * (n - 1)
    step = math.radians(max(1.0, float(look["arc"])))
    R = (total / float(max(1, n - 1))) / step if n > 1 else 1e6
    cx, cy = _tpl_pos(size, width, height, o, bottom)
    out = []
    at = 0.0
    for i in range(n):
        # 1.94.84: each word right after the one before it along the curve
        mid = at + ws[i] / 2.0
        a = (mid - total / 2.0) / R
        out.append((cx + R * math.sin(a), cy - R * (1 - math.cos(a)), ws[i], -math.degrees(a)))
        at += ws[i] + sp
    return out


def _tpl_size(look, width, height, o):
    """The font size of a template (the font's own scale and the editor's size
    slider included) and the font it uses."""
    h = float(height)
    portrait = height > width
    fid = look["font"] if look["font"] in FONTS else "sans"
    font = FONTS[fid]
    K = o["k"] * float((_face(font) or {}).get("scale", 1.0)) * (PORTRAIT_K if portrait else 1.0)
    k_look = look["size"] if portrait or not look.get("size_wide") else look["size_wide"]
    size = max(8, int(round(K * h * (0.050 if portrait else 0.060) * k_look)))
    return size, font


# Words that must not start a new line (conjunctions) and words that must not
# end one (prepositions/particles that belong to the word after them) - the
# same idea as the BBC and Netflix line-break rules, for Amharic.
_L_NO_START = {"እና", "ግን", "ወይም", "አሊያም", "እንዲሁም", "ስለዚህ", "ስለሆነም",
               "ምክንያቱም", "ወይስ", "በመሆኑም", "እንደነዚህ"}
_L_NO_END = {"በ", "ለ", "የ", "ከ", "ስለ", "እንደ", "ወደ", "ጋር", "ውስጥ", "ላይ", "በኩል"}


def _tpl_rows(txts, font, size, look, max_w):
    """The phrase's words on one line, or on two when they do not fit: the
    break goes to the most balanced point that is also a natural one (never
    before a conjunction, never after a preposition, no one-word last line)."""
    n = len(txts)
    if n < 2 or int(look.get("rows") or 1) < 2:
        return [list(range(n))]
    if _tpl_width(txts, font, size, look) <= max_w:
        return [list(range(n))]
    best, best_cost = None, None
    for k in range(1, n):
        wl = _tpl_width(txts[:k], font, size, look)
        wr = _tpl_width(txts[k:], font, size, look)
        if wl > max_w or wr > max_w:
            continue
        cost = abs(wl - wr) / float(max_w)
        if len(txts) - k == 1 and n > 2:
            cost += 0.60                                   # an orphan word
        if txts[k].lstrip(EM) in _L_NO_START:
            cost += 0.35
        if txts[k - 1].lstrip(EM) in _L_NO_END:
            cost += 0.25
        if _keep_together(txts[k - 1], txts[k]):
            cost += 1.0                                    # 1.95.78 "3 | ጊዜ"
        if best_cost is None or cost < best_cost:
            best, best_cost = k, cost
    if best is None:                                       # nothing fits: the narrowest blocks
        best = min(range(1, n), key=lambda k: max(
            _tpl_width(txts[:k], font, size, look), _tpl_width(txts[k:], font, size, look)))
    return [list(range(best)), list(range(best, n))]


def _tpl_row_y(cy, n, lh, o):
    """The centre y of each line: a block grows upwards from its bottom line
    (subtitles), downwards from the top, and stays centred in the middle."""
    if n < 2:
        return [cy]
    y = o.get("y")
    if o["pos"] == "middle":
        return [cy + (i - (n - 1) / 2.0) * lh for i in range(n)]
    if o["pos"] == "top" or (y is not None and y < 0.5):
        return [cy + i * lh for i in range(n)]
    return [cy - (n - 1 - i) * lh for i in range(n)]


def _row_text(pieces, row, acol_a, spoken=None):
    """One line's text: only its own words; the spoken word in the accent."""
    out = []
    for i in row:
        w = pieces[i]
        if i == spoken:
            out.append([(acol_a, "".join(p[1] for p in w), False)])
        else:
            out.append(w)
    return _tpl_text(out)


def _row_spans(row, g, e, shown):
    """(from, to, spoken word or None) for one line: the spoken word lights up
    while it is said; before its first word and after its last the line stays
    plain, so the reader can already read ahead."""
    n = len(g)
    a, b = row[0], row[-1]
    out = []
    if g[a][1] > shown + 0.001:
        out.append((shown, g[a][1], None))
    for i in row:
        st = max(g[i][1], shown)
        en = g[i + 1][1] if i + 1 < n else e
        if en - st > 0.01:
            out.append((st, en, i))
    if b < n - 1:
        out.append((max(g[b + 1][1], shown), e, None))
    merged = []
    for st, en, sp in out:
        if en - st <= 0.01:
            continue
        if merged and sp is None and merged[-1][2] is None and abs(merged[-1][1] - st) < 0.002:
            merged[-1] = (merged[-1][0], en, None)
        else:
            merged.append((st, en, sp))
    return merged


def _tpl_script(words, look, width, height, o):
    """Draw a caption template. Returns (dialogue lines, style lines)."""
    h = float(height)
    portrait = height > width
    size, font = _tpl_size(look, width, height, o)
    # a very long word must still fit the frame: then everything gets smaller
    widest = max([_tpl_width([w[0].lstrip(EM)], font, size, look) for w in words] + [1])
    if widest > width * 0.86:
        size = max(8, int(size * width * 0.86 / widest))
    tcol = look["text"]
    acol = look["accent"]
    tcol_a = o["text"] or _ass_color(tcol, WHITE)
    acol_a = o["color"] or _ass_color(acol, YELLOW)
    acol_hex = _ass_hex(acol_a) or acol
    bord = size * look["outline_w"]
    shad = size * look["shadow_w"]
    spc = size * look["spacing"]
    align = {"center": 2, "left": 1, "right": 3}.get(look["align"], 2)
    ml = mr = round(width * 0.06)
    mv = round(h * (0.24 if portrait else 0.10))
    bold = -1 if look["bold"] else 0
    styles = ["Style: S,%s,%d,%s,%s,%s,%s,%d,0,0,0,100,100,%.1f,0,1,%.1f,%.1f,%d,%d,%d,%d,1" % (
        font, size, tcol_a, acol_a, _ass_color(look["outline"], BLACK), _ass_color(look["shadow"], BLACK),
        bold, spc, bord, shad, align, ml, mr, mv)]
    if look["glow"]:
        styles.append("Style: G,%s,%d,&HFF000000,&HFF000000,%s,&H00000000,%d,0,0,0,100,100,%.1f,0,1,%.1f,0,%d,%d,%d,%d,1" % (
            font, size, _ass_color(look["glow"], CYAN), bold, spc, size * look["glow_w"], align, ml, mr, mv))
    box_col = look["box"] or ("#000000" if o["box"] else "")
    if box_col:
        bc = _ass_color_a(box_col, look["box_a"], BLACK)
        styles.append("Style: B,%s,%d,%s,%s,%s,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1" % (
            font, size, bc, bc, bc))
    if look["mode"] == "chip":
        ac = _ass_color_a(acol_hex, 1.0, BLACK)
        styles.append("Style: C,%s,%d,%s,%s,%s,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1" % (
            font, size, ac, ac, ac))
        if not box_col:
            # 1.94.84 pill: the spoken word's text on its pill (no halo on the pill)
            kt = _ass_color(look.get("pill_text") or "#111111", BLACK)
            styles.append("Style: K,%s,%d,%s,%s,&H00000000,&H00000000,%d,0,0,0,100,100,%.1f,0,1,0,0,%d,%d,%d,%d,1" % (
                font, size, kt, kt, bold, spc, align, ml, mr, mv))
    mode = look["mode"]
    NW = 1 if mode == "word" else (o["words"] or look["words"])
    groups = _phrases(words, NW, dict(o, lines=1) if look.get("pair") else o)
    bottom = 0.24 if portrait else 0.10
    lines = []
    for g, (s0, e) in zip(groups, _spans(groups)):
        txts = [w[0] for w in g]
        if mode == "line":
            cx, cy = _tpl_pos(size, width, height, o, bottom)
            rows = _tpl_rows(txts, font, size, look, width * float(look["wrap"]))
            nrows = len(rows)
            lh = size * float(look["line_gap"])
            ys = _tpl_row_y(cy, nrows, lh, o)
            exit_ms = int(look["exit"] or 0)
            stagger = float(look["stagger"] or 0.0) if nrows > 1 else 0.0
            fade = ("\\fad(0,%d)" % exit_ms) if exit_ms > 0 else ""
            if box_col:
                # 1.95.33: the box fits the letters as they are drawn (a long line
                # is drawn smaller: _fit_lines), with the same room above and below
                tw_ = max(_tpl_width([txts[i] for i in r], font, size, look) for r in rows)
                k_ = min(1.0, width * (FIT_TALL if portrait else FIT_WIDE) / max(1.0, tw_))
                two = o["lines"] == 2 and nrows == 1 and len(txts) > 1     # (_two_lines cuts it later)
                if two:
                    cut_ = min(range(1, len(txts)), key=lambda q: max(_tpl_width(txts[:q], font, size, look), _tpl_width(txts[q:], font, size, look)))
                    tw_ = max(_tpl_width(txts[:cut_], font, size, look), _tpl_width(txts[cut_:], font, size, look)) * 1.06
                    k_ = min(1.0, width * (FIT_TALL if portrait else FIT_WIDE) / max(1.0, tw_))
                pad = size * look["box_pad"] * k_
                bw = tw_ * k_ + 2 * pad + size * k_ * 0.16
                bh = ((nrows - 1) * lh + (size * 1.2 if two else 0)) * k_ + size * k_ * 0.86 + 2 * pad
                by = (min(ys) + max(ys)) / 2.0 + (_ink_offset(font, size) - size * 0.025) * k_
                lines.append("Dialogue: 0,%s,%s,B,,0,0,0,,%s{\\an7\\pos(%d,%d)\\bord0\\shad0%s\\p1}%s" % (
                    _ts(s0), _ts(e), IN, round(cx - bw / 2), round(by - bh / 2), fade,
                    _pill(bw, bh, size * look["box_r"])))
            if look["hl"] == "fill" and nrows == 1:
                # one line for the whole phrase: \kf sweeps the colour across
                parts, t = [], s0
                for w, x in zip(g, txts):
                    lead = max(0.0, w[1] - t)
                    if lead >= 0.01:
                        parts.append("{\\k%d}" % round(lead * 100))
                    parts.append("{\\kf%d}%s " % (max(1, round((w[2] - w[1]) * 100)), x.lstrip(EM)))
                    t = w[2]
                body = "".join(parts).strip()
                # 1.95.80: \kf turns the secondary colour into the primary one -
                # said words in the accent, the words still to come in the text
                # colour (the other way round coloured the coming words)
                lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)\\1c%s&\\2c%s&}%s" % (
                    _ts(s0), _ts(e), IN, round(cx), round(cy), acol_a, tcol_a, body))
                continue
            pieces = _tpl_words(txts, look, tcol_a, acol_a)
            for r, row in enumerate(rows):
                y = round(ys[r])
                shown = s0 + stagger * r
                if shown > e - 0.05:                  # a very short cue: no room to stagger
                    shown, y = s0, round(cy)
                pos = "{\\an5\\pos(%d,%d)%s}" % (round(cx), y, fade)
                if look["hl"] == "none":
                    lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s%s" % (
                        _ts(shown), _ts(e), IN + pos, "", _row_text(pieces, row, acol_a)))
                    continue
                # the spoken word is marked: the lines are drawn again per word
                for st, en, spoken in _row_spans(row, g, e, shown):
                    body = _row_text(pieces, row, acol_a, spoken)
                    lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s%s%s" % (
                        _ts(st), _ts(en),
                        (IN + pos) if st <= shown + 0.001 else (_cont(st - shown) + pos), "", body))
        elif mode == "reveal":
            cx, cy = _tpl_pos(size, width, height, o, bottom)
            parts = []
            for w, x in zip(g, txts):
                t = max(0, int(round((w[1] - s0) * 1000)))
                parts.append("{\\alpha&HFF&\\t(%d,%d,\\alpha&H00&)}%s" % (t, t + 140, x.lstrip(EM)))
            lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)\\fad(0,90)}%s" % (
                _ts(s0), _ts(e), IN, round(cx), round(cy), " ".join(parts)))
        elif mode == "word":
            cx, cy = _tpl_pos(size, width, height, o, bottom)
            for i, w in enumerate(g):
                x = w[0]
                big = x.startswith(EM)
                col = acol_a if big else tcol_a
                tag = "{\\1c%s&}" % col
                if big:
                    tag += "{\\fscx%d\\fscy%d}" % (EMPH_SCALE, EMPH_SCALE)
                anim = ("{\\fad(90,70)\\fscx78\\fscy78\\t(0,200,0.6,\\fscx104\\fscy104)"
                        "\\t(200,300,1.4,\\fscx100\\fscy100)}")
                lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)}%s%s%s" % (
                    _ts(s0), _ts(e), IN + anim, round(cx), round(cy), tag, x.lstrip(EM),
                    "{\\fscx100\\fscy100}" if big else ""))
        elif mode == "chip":
            pill = not box_col
            gap = 0.9 if not pill else 0.55
            # 1.94.84: always ONE line - a phrase too wide is drawn smaller, not broken
            sz = size
            if o.get("lines") != 2:
                sp = _text_w(" ", font, size) + size * gap * 0.25
                full = sum(_text_w(x.lstrip(EM), font, size) for x in txts) + sp * (len(txts) - 1)
                if full > width * 0.86:
                    sz = max(8, int(size * width * 0.86 / full))
            fs = ("\\fs%d" % sz) if sz != size else ""
            places = _place(txts, font, sz, width, height, o, bottom, gap=gap)
            pad = sz * look["box_pad"]
            ph = sz * 1.10
            if not pill:
                for i, x in enumerate(txts):
                    cx, cy, tw = places[i]
                    pw = tw + 2 * pad
                    lines.append("Dialogue: 0,%s,%s,B,,0,0,0,,%s{\\an7\\pos(%d,%d)\\bord0\\shad0\\fad(110,80)\\p1}%s" % (
                        _ts(s0), _ts(e), IN if i == 0 else _cont(0),
                        round(cx - pw / 2), round(cy - ph / 2), _pill(pw, ph, ph * 0.32)))
            spans = []
            for i, w in enumerate(g):
                ws = s0 if i == 0 else w[1]
                we = g[i + 1][1] if i + 1 < len(g) else e
                spans.append((ws, we))
                if we <= ws:
                    continue
                cx, cy, tw = places[i]
                pw = tw + 2 * pad
                lines.append("Dialogue: 1,%s,%s,C,,0,0,0,,%s{\\an7\\pos(%d,%d)\\bord0\\shad0\\p1}%s" % (
                    _ts(ws), _ts(we), (IN if pill and i == 0 else _cont(ws - s0)),
                    round(cx - pw / 2), round(cy - ph / 2), _pill(pw, ph, ph * 0.32)))
            for i, x in enumerate(txts):
                cx, cy, tw = places[i]
                word = x.lstrip(EM).upper() if look["upper"] else x.lstrip(EM)
                if not pill:
                    lines.append("Dialogue: 2,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)%s\\fad(110,80)}%s" % (
                        _ts(s0), _ts(e), IN if i == 0 else _cont(0), round(cx), round(cy), fs, word))
                    continue
                # the pill: the word in its own colour while it is said, plain before and after
                ws, we = spans[i]
                parts = [(s0, ws, "S"), (ws, we, "K"), (we, e, "S")]
                first = True
                for a_, b_, st_ in parts:
                    if b_ - a_ <= 0.01:
                        continue
                    lead = IN if (i == 0 and first and a_ <= s0 + 0.001) else _cont(a_ - s0)
                    lines.append("Dialogue: 2,%s,%s,%s,,0,0,0,,%s{\\an5\\pos(%d,%d)%s}%s" % (
                        _ts(a_), _ts(b_), st_, lead, round(cx), round(cy), fs, word))
                    first = False
        else:  # arch
            # 1.94.84: every word is its own line (a line has ONE position: the
            # whole phrase was drawn from the first word's place and ran off the
            # frame), and the curve is never wider than the frame allows
            sz = size
            sp = _text_w(" ", font, size)
            full = sum(_text_w(x.lstrip(EM), font, size) for x in txts) + sp * (len(txts) - 1)
            if full > width * 0.78:
                sz = max(8, int(size * width * 0.78 / full))
            fs = ("\\fs%d" % sz) if sz != size else ""
            places = _tpl_arch(txts, font, sz, width, height, o, look, bottom)
            for i, w in enumerate(g):
                ws = s0 if i == 0 else w[1]
                we = g[i + 1][1] if i + 1 < len(g) else e
                if we <= ws:
                    continue
                for j, x in enumerate(txts):
                    cx, cy, tw, rot = places[j]
                    col = acol_a if j == i else tcol_a
                    lead = IN if (i == 0 and j == 0) else _cont(ws - s0)
                    # (the turn in its own block: the entrance code clears the first block's \\frz)
                    lines.append("Dialogue: 0,%s,%s,S,,0,0,0,,%s{\\an5\\pos(%d,%d)%s}{\\frz%.2f\\1c%s&}%s" % (
                        _ts(ws), _ts(we), lead, round(cx), round(cy), fs, rot, col, x.lstrip(EM)))
    if look["glow"]:
        # the glow layer: the same text, blurred and thick-outlined, behind the
        # words (the same trick the neon style uses)
        blur = size * 0.18
        halo = []
        for line in lines:
            head, sep, text = line.partition(",,0,0,0,,")
            if not sep or not head.endswith(",S"):
                continue
            # the phrase's start / redraw mark stays in FRONT (1.73): the
            # entrance then animates the glow too, and the mark itself is
            # removed (before, it was drawn as a box and a number)
            m = _CONT.match(text)
            mark = m.group(0) if m else (IN if text.startswith(IN) else "")
            halo.append(head[:-2] + ",G" + sep + mark + "{\\blur%.1f}" % blur + text[len(mark):])
        lines = halo + lines
    return lines, "\n".join(styles)


# ── The premium looks: Voice, Silk, Key word, Card ─────────────────────────
# Every letter is a function of time (where, how clear, how sharp, how heavy).
# It is sampled on a fine grid and written as the few straight pieces that
# follow the curve closely (_chain): as smooth as drawing every frame, at a
# small part of the lines.
_EZ_OUT = (0.16, 1.0, 0.3, 1.0)        # quick start, long soft landing
_EZ_IN = (0.4, 0.0, 1.0, 1.0)          # gathers speed (an exit)
_EZ_GLIDE = (0.45, 0.0, 0.1, 1.0)      # a card on its way
_EZ_SOFT = (0.35, 0.0, 0.2, 1.0)
_EZ_CLEAR = (0.2, 0.7, 0.2, 1.0)       # a letter coming into focus
_EZ_POUR = (0.25, 0.7, 0.2, 1.0)        # Rose gold
_EZ_JOIN = (0.2, 0.8, 0.2, 1.0)         # Mended
_EZ_FLOW = (0.3, 0.2, 0.2, 1.0)                           # drops that run together
_EZ_EVEN = (0.2, 0.6, 0.2, 1.0)         # Crystal: the light settles
_EZ_PEN = (0.5, 0.0, 0.25, 1.0)        # a pen on its way round a letter
_EZ_SHINE = (0.4, 0.0, 0.4, 1.0)       # a light passing by
_EZ_TAB = {}


def _ez(c, x):
    """An eased 0-1 value (looked up: a long video asks for millions)."""
    if x <= 0:
        return 0.0
    if x >= 1:
        return 1.0
    tab = _EZ_TAB.get(c)
    if tab is None:
        tab = _EZ_TAB[c] = [_bez(c, i / 256.0) for i in range(257)]
    k = int(x * 256)
    return tab[k] + (tab[k + 1] - tab[k]) * (x * 256 - k)


def _bez(c, x):
    x1, y1, x2, y2 = c
    lo, hi = 0.0, 1.0
    for _ in range(24):
        t = (lo + hi) / 2
        if 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3 < x:
            lo = t
        else:
            hi = t
    t = (lo + hi) / 2
    return 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3


_K_AFTER = {"ውስጥ", "ላይ", "ጋር", "በኩል", "በፊት", "በኋላ", "ጀምሮ", "ድረስ", "ነው", "ናቸው", "ነበር", "ነበረ", "ነኝ", "ነን", "ግን"}     # they belong to the word before
# words that carry the sentence, not the meaning: never the gold word
_K_FILLER = {"በጣም", "ይህ", "ይህን", "ይህንን", "ይሄ", "ይሄን", "ያ", "ያን", "ነገር", "ማለት", "እንዲህ", "እንደዚህ", "ስለዚህ", "እነዚህ", "ከዚያ", "ከዛ",
             "እዚህ", "እዚያ", "አሁን", "እኔ", "እኛ", "አንተ", "አንቺ", "እናንተ", "እሱ", "እሷ", "እነሱ", "እርስዎ", "አለ", "አንድ", "ደግሞ", "ብቻ", "ሁሉ", "እንዴት", "ምን", "ያለ", "የሆነ"}


def _key_word(txts):
    """The word a phrase turns on: a starred word or a number first, else the
    longest word that carries meaning (a closing verb counts less)."""
    best, score = 0, -1.0
    for i, x in enumerate(txts):
        w = x.lstrip(EM)
        s = float(len(re.sub(r"[^\w]", "", w)))
        if w in _L_NO_START or w in _L_NO_END or w in _K_AFTER or w in _K_FILLER:
            s *= 0.3
        if i == len(txts) - 1 and len(txts) > 2:
            s *= 0.6
        if x.startswith(EM):
            s += 100
        if s > score:
            best, score = i, s
    return best


_K_NO_END = (_L_NO_END - _K_AFTER) | {"በጣም", "ይህ", "ይህን", "ያ", "ያለ", "እጅግ", "ሁሉም", "አንድ"}


def _kin_phrases(words, size, o, wide=None):
    """The phrases of a moving look: whole captions when the editor's captions
    are known, else sentences cut where they read well (never one word left
    alone, never after በጣም / ስለ, a number with its unit)."""
    # 1.95.146 the editor chose the words or two lines: counted like in every
    # other look (short captions go together). Before, a look of this kind never
    # joined two captions: made with 1 word each, "2 words" changed nothing.
    if size < 2 or o.get("words") or o["lines"] == 2:
        return _phrases(words, size, o)
    ends = o.get("_ends") or ()
    runs, cur = [], []
    for w in words:
        if cur and (w[1] - cur[-1][2] > GAP_HOLD or _SENT_END.search(cur[-1][0]) or round(float(cur[-1][2]), 3) in ends):
            runs.append(cur)
            cur = []
        cur.append(w)
    if cur:
        runs.append(cur)
    out = []
    for g in runs:
        n = len(g)
        best = [(0.0, [])] + [None] * n
        for j in range(1, n + 1):
            for i in range(max(0, j - size - 1), j):
                m = j - i
                c = best[i][0] + 1.0 + (3.0 if m > size else 0) + (2.2 if m == 1 and n > 1 else 0) + abs(m - size + 0.5) * 0.3
                if wide:                                   # one line: a phrase too wide would be drawn smaller than the others
                    c += 14 * max(0.0, wide([w[0].lstrip(EM) for w in g[i:j]]) - 1.0)
                if j < n:
                    a, b = g[j - 1][0].lstrip(EM), g[j][0].lstrip(EM)
                    c += (8 if _keep_together(a, b) else 0) + (8 if b == "በ" + a else 0) + (2.5 if a in _K_NO_END else 0) + (2.5 if b in _K_AFTER else 0)
                    c -= min(0.6, max(0.0, g[j][1] - g[j - 1][2]) * 3)
                if best[j] is None or c < best[j][0]:
                    best[j] = (c, best[i][1] + [(i, j)])
        out.extend(g[i:j] for i, j in best[n][1])
    return out


def _kin_rows(txts, wd, sp, max_w, most, block=False):
    """The phrase on 1..most rows: every row fits, the rows are even, and no
    row breaks a date / amount or ends on ስለ, starts on እና. Two rows asked for
    are two rows (1.95.146: a phrase that fitted stayed on one); only a phrase
    that is one date / amount is not cut."""
    n = len(txts)
    best = None
    for mask in range(1 << (n - 1)):
        rows, cur = [], [0]
        for i in range(1, n):
            if mask >> (i - 1) & 1:
                rows.append(cur)
                cur = []
            cur.append(i)
        rows.append(cur)
        if len(rows) > most:
            continue
        ws = [sum(wd[i] for i in r) + sp * (len(r) - 1) for r in rows]
        if block:                                          # every row is drawn equally wide: no row may turn tiny
            cost = 1.6 * math.log(max(ws) / min(ws)) + (0.0 if len(rows) > 1 else 1.1) + 0.06 * len(rows)
        else:
            cost = sum(max(0.0, w - max_w) for w in ws) * 10 / max_w + (max(ws) - min(ws)) / max_w + 0.05 * len(rows)
            cost += max(ws) / max_w * 0.9 + (1.95 if len(rows) == 1 and most > 1 else 0.0)
        for a, b in zip(rows, rows[1:]):
            l_, r_ = txts[a[-1]].lstrip(EM), txts[b[0]].lstrip(EM)
            cost += (2.0 if _keep_together(l_, r_) else 0) + ((0.12 if block else 0.8) if l_ in _K_NO_END else 0) + (0.8 if r_ in _L_NO_START else 0)
        if best is None or cost < best[0]:
            best = (cost, rows)
    return best[1]


def _steps(put, layer, times, vals, dress):
    """A shadow's life: it stands still on whole pixels until the next step, so
    the renderer uses its blurred picture again (blurring it anew for every
    small move made the export three times slower). Only the fade is smooth."""
    n = len(times)
    i = 0
    while i < n - 1:
        a = vals[i]
        if a[2] < 0.01 and vals[i + 1][2] < 0.01:
            i += 1
            continue
        j = i + 1
        while j < n - 1 and vals[j][0] == a[0] and vals[j][1] == a[1] and vals[j][3] == a[3]:
            b, k = vals[j + 1][2], (i + j + 1) // 2
            line = lambda c: a[2] + (b - a[2]) * (times[c] - times[i]) / float(times[j + 1] - times[i])
            if abs(line(k) - vals[k][2]) > 0.03 or abs(line(j) - vals[j][2]) > 0.03:
                break
            j += 1
        put(layer, times[i], times[j], a, a[:2] + (vals[j][2],) + a[3:], dress)
        i = j


def _chain(put, layer, times, vals, dress, eps):
    """One letter's life as Dialogue lines. vals[i] at times[i] (hundredths of
    a second) = (x, y, alpha 0-1, blur, face, clip left, clip right) or None =
    not there. A line covers as many samples as a straight move, fade and
    clip follow within eps."""
    n = len(times)
    i = 0
    ta, tb = 0.07 * eps, max(0.6, eps)
    while i < n - 1:
        a = vals[i]
        if a is None or (a[2] < 0.01 and (vals[i + 1] is None or vals[i + 1][2] < 0.01)):
            i += 1
            continue
        j = i + 1
        while j < n - 1 and j - i < 60:
            b = vals[j + 1]
            if b is None or vals[j] is None or vals[j][4] != a[4]:
                break
            # the samples between against the straight line: the ones that bend most (middle, quarters, the last)
            span = float(times[j + 1] - times[i])
            m = j - i
            ok = True
            for k in ({j} if m == 1 else {j, i + (m + 1) // 2, i + (m + 3) // 4, j - m // 4}):
                q = (times[k] - times[i]) / span
                v = vals[k]
                if (abs(a[0] + (b[0] - a[0]) * q - v[0]) > eps or abs(a[1] + (b[1] - a[1]) * q - v[1]) > eps
                        or abs(a[2] + (b[2] - a[2]) * q - v[2]) > ta or abs(a[3] + (b[3] - a[3]) * q - v[3]) > tb
                        or (a[5] is not None and (abs(a[5] + (b[5] - a[5]) * q - v[5]) > 0.8 or abs(a[6] + (b[6] - a[6]) * q - v[6]) > 0.8))):
                    ok = False
                    break
            if not ok:
                break
            j += 1
        b = vals[j] or a
        put(layer, times[i], times[j], a, b, dress)
        i = j


def _units(word):
    """A word in the pieces that move on their own: an Amharic letter; an
    English word or a number stays whole; a mark goes with the letter before."""
    out, pos = [], 0
    for m in LATIN_RUN.finditer(word):
        out += list(word[pos:m.start()]) + [m.group(0)]
        pos = m.end()
    out += list(word[pos:])
    res = []
    for u in out:
        if res and _PUNCT_ONLY.match(u):
            res[-1] += u
        else:
            res.append(u)
    return res


def _kinetic(words, look, width, height, o):
    """The whole script of a premium look (look["kin"]). ONE line (owner):
      voice   the line waits in thin letters; each word swells while it is said
      silk    letters come into focus one after another
      gold    the same calm line, the word that matters in gold serif letters
      glide   a card slides from word to word, the letters turn on it
      light   letters of warm metal; a soft light runs over the word being said
      pen     a hairline draws each letter, then the letter fills
      carve   letters cut like an inscription; the light turns round them
      glass   the line waits as clear glass, the voice fills it with light
      pearl   soft colours drift through white letters
      ember   a word arrives hot and cools from the top down
      crystal letters cut like crystal, every small face lights up at its moment
      rose    each letter is poured: a thin line swells into round rose gold
      mend    porcelain pieces come together, gold runs into the cracks
      satin   gold cloth moves inside the letters
      lamp    the line waits as unlit glass, each word is switched on from inside
      aurora  soft colours pass through white letters
      titan   letters of polished metal turn to the viewer, a reflection slides on
      sunrise one morning sky behind the line, the sun goes with the voice
      moon    moonlight crosses the word, thin clouds pass in front of it
      amber   light rises inside honey-coloured resin
      garden  spots of sun move on deep green, as under a tree
      prism   colours close into white and stay as a thin line at the sides
      lagoon  the sun's net of light on the floor of clear water
      sapphire  a star of light glides through deep blue stone, with the voice
      champagne fine bubbles rise in pale gold
      window  the sun comes in as blinds open
      velvet  red cloth, bright at its edges, a shine strokes over it
      duo     two studio lamps turn round each letter and settle
      heat    the voice warms the word, as a heat camera sees it
      iris    liquid chrome with colours in its reflections
      ink     drops of ink open in white
      polar   curtains of northern light
      gloss   wet lacquer, a studio window slides over it
      beam    tall columns of light shrink into the letters
      jelly   letters drop, squash and wobble
      stand   letters lie flat and stand up, solid, with a flash
      spin    solid metal letters turn like coins and settle
      flag    the word waves like silk in the wind
      drop    beads of liquid land and run out into the letters
      rush    letters fly in from behind the viewer, light behind them
      twist   every letter is a ribbon that untwists, its back is coral
      swirl   letters come out of a whirl, the colours keep turning
      fan     the word opens like folded paper
      ripple  the word is a reflection on water, the waves calm down
      pour    the word is poured up out of one point
      orbit   the word rides in on the front of a turning globe
      brake   the letters race in leaning, brake, tip over and stand
      zip     a line of light runs through and the word opens out of it
      fold    the word opens up from the ground like a folded sheet
      slice   two halves slide together along a cut
      reel    every letter is a wheel that rolls and clicks to rest
      block   solid letters push out of the wall
      swing   a sign swings in from its upper edge
      ... and five in flat colours, where the letters are built of something else:
      board   an airport board, every letter flips through its own family
      retro   bands of colour grow out of the word, one after the other
      punch   the word is cut out of a paper strip, the video shows through
      dots    the letters are fields of dots that open in a wave
      lines   the letters are stripes that shoot in from both sides
      keys    every letter is a key of a keyboard: it goes down, lights up and comes back
      glitch  a broken signal finds the word, and slips again now and then
      sketch  a hand draws the edge (it never stands quite still), a flat colour lands beside it
      stitch  the word is sewn on a piece of cloth, thread by thread
      pixel   big squares become small ones until the word can be read
      eclipse   a disc rolls to the word that is said and turns its colours round
      stretch   the letters shoot up like rubber and snap back
      filament  every letter is a bulb: the wire inside flickers and glows
      dunes     hills of a desert drift behind each other inside the word
      collage   every letter is cut out of another page
    Two lines only when the editor picks them."""
    portrait = height > width
    kind = look["kin"]
    size, font = _tpl_size(look, width, height, o)
    tcol = (o["text"] or _ass_color(look["text"], WHITE)).rstrip("&")
    acol = (o["color"] or _ass_color(look["accent"], YELLOW)).rstrip("&")
    ink = _ass_color("#FFFFFF" if _dark(acol) else look["pill_text"] or "#101114", BLACK).rstrip("&")
    own_face = font == FONTS["sanssemi"]
    swell = kind == "voice" and own_face                   # another font has one weight: the word only lights up
    base_f = _VOICE_FAM[{"gold": 500, "pen": 650}.get(kind, 700)] if kind not in ("voice", "silk", "glide") and own_face else font
    if kind in ("dots", "lines", "glitch", "eclipse", "stretch", "filament", "dunes") and own_face:
        base_f = _VOICE_FAM[800]
    key_f = _GOLD_FAM if own_face else font
    KEYK = 1.04 if own_face else 1.0
    heavy = len(FAMILY_FILES.get(font, ())) == 2           # a family with its own Bold file is drawn bold
    f1 = _face(font, heavy) or _face("Noto Sans Ethiopic SemiBold")
    em = f1["upm"] / float(f1["em"])                       # the letters' own size, x the ASS size
    ow = o["outline"] if o.get("outline") is not None else look["outline_w"]
    ocol = _ass_color(o.get("outline_col") or look["outline"], BLACK).rstrip("&")
    sw = o["shadow"] / 0.07 if o.get("shadow") is not None else 1.0
    move = o["anim"] == "auto"
    quick = {"none": 0.02}.get(o["anim"], 0.2)             # the editor's plain entrances: a fade, or nothing
    track = float(look["spacing"])
    gapk = {"glide": 0.52, "board": 0.40, "retro": 0.52, "punch": 0.47, "keys": 0.36, "stitch": 0.40, "sketch": 0.32, "pixel": 0.34, "eclipse": 0.34, "collage": 0.34}.get(kind, 0.30) * em
    max_w = width * float(look["wrap"])
    wide_f = _VOICE_FAM[650] if swell else base_f
    unit_w = lambda u, f, z: _text_w(u, f, z, heavy) + track * z * len(u)

    def swell_w(u, wt, z):                                 # the width between two weights, so nothing ticks
        lo = min(750, int(wt // 50) * 50)
        q = (wt - lo) / 50.0
        return unit_w(u, _VOICE_FAM[lo], z) * (1 - q) + unit_w(u, _VOICE_FAM[lo + 50], z) * q

    word_w = lambda x, z, k=False: unit_w(x, key_f if k else wide_f, z * (KEYK if k else 1.0))
    line_w = lambda tx, z, k=(): sum(word_w(x, z, i in k) for i, x in enumerate(tx)) + gapk * z * (len(tx) - 1) + (0.44 * em * z if kind == "glide" else 0)
    two = o["lines"] == 2
    groups = _kin_phrases(words, o["words"] or look["words"], o, None if two else (lambda tx: line_w(tx, size) / max_w))
    lines = []
    clock = lambda c: "%d:%02d:%02d.%02d" % (c // 360000, c // 6000 % 60, c // 100 % 60, c % 100)
    num = lambda v: ("%.2f" % v).rstrip("0").rstrip(".")
    al = lambda v: "&H%02X&" % int(round(255 * (1 - max(0.0, min(1.0, v)))))

    def put(layer, c0, c1, a, b, dress):
        u, z, col, soft = dress
        d = (c1 - c0) * 10
        face, k = a[4]
        zz = z * k
        fm = _face(face, heavy) or f1
        up = zz * fm["ascent"] / float(fm["em"])           # the baseline is given, libass wants the top
        still = abs(a[0] - b[0]) < 0.02 and abs(a[1] - b[1]) < 0.02
        t = "\\an7" + ("\\pos(%s,%s)" % (num(a[0]), num(a[1] - up)) if still else "\\move(%s,%s,%s,%s)" % (num(a[0]), num(a[1] - up), num(b[0]), num(b[1] - up)))
        if face != font:
            t += "\\fn" + face
        t += "\\fs" + _fs_num(zz) + ("\\1c%s&" % col if col != tcol else "") + ("\\1a" + al(a[2]) if a[2] < 0.998 else "")
        if track:
            t += "\\fsp%.2f" % (track * z)
        if ow > 0 and not soft:
            t += "\\bord%.1f\\3c%s&\\3a%s" % (z * ow, ocol, al(a[2]))
        if a[3] > 0.2 or b[3] > 0.2:
            t += "\\blur%.1f" % a[3]
        if a[5] is not None:
            t += "\\clip(%d,%d,%d,%d)" % (round(a[5]), a[7][0], round(a[6]), a[7][1])
        to = ""
        if al(a[2]) != al(b[2]):
            to += "\\1a" + al(b[2]) + ("\\3a" + al(b[2]) if ow > 0 and not soft else "")
        if abs(a[3] - b[3]) >= 0.1:
            to += "\\blur%.1f" % b[3]
        if a[5] is not None and (round(a[5]) != round(b[5]) or round(a[6]) != round(b[6])):
            to += "\\clip(%d,%d,%d,%d)" % (round(b[5]), a[7][0], round(b[6]), a[7][1])
        if to:
            t += "\\t(0,%d,%s)" % (d, to)
        lines.append("Dialogue: %d,%s,%s,S,,0,0,0,,{%s}%s" % (layer, clock(c0), clock(c1), t, u))

    if kind == "light":                                    # the metal: bright at the top, deep below the middle, a little light again at the foot
        rgb = [int(tcol[-6:][k:k + 2], 16) for k in (0, 2, 4)]
        tone = lambda q: "&H00" + "".join("%02X" % int(round(v + (255 - v) * q)) for v in rgb)
        METAL = [tone(0.78 * (1 - (b + 0.5) / 11.0)) for b in range(11)] + [tone(0.36 * (b + 0.5) / 5.0) for b in range(5)]
        SHINE = ((0.44, 0.13), (0.34, 0.18), (0.24, 0.26), (0.15, 0.36), (0.07, 0.42))      # half width (em), strength
    if kind == "pen":
        STROKES = 12                                       # a letter's line grows in this many strokes
        ink_at = [next(k for k in range(1001) if _ez(_EZ_PEN, k / 1000.0) >= m / float(STROKES)) / 1000.0 for m in range(STROKES)]
        dot8 = lambda pts, f=1.0: " ".join("%d %d" % (round(x_ * f), round(y_ * f)) for x_, y_ in pts)

    bgr = lambda c: [int(c[-6:][k:k + 2], 16) for k in (0, 2, 4)]
    hexa = lambda v: "&H00" + "".join("%02X" % max(0, min(255, int(round(c)))) for c in v)
    text_, extra = bgr(tcol), bgr(acol)
    blend = lambda a, b, q: [x_ + (y_ - x_) * q for x_, y_ in zip(a, b)]

    def ramp(stops, q):
        """A colour on the way through [(0-1, [b, g, r]), ...]."""
        q = max(stops[0][0], min(stops[-1][0], q))
        for (qa, ca), (qb, cb) in zip(stops, stops[1:]):
            if q <= qb:
                return blend(ca, cb, (q - qa) / ((qb - qa) or 1.0))
        return stops[-1][1]

    shade_ = lambda f: [c * k for c, k in zip(text_, f)]
    if kind == "carve":                                    # from the side in the dark to the side in the light
        TONES = [(0.0, shade_((0.604, 0.514, 0.467))), (0.35, shade_((0.788, 0.722, 0.682))), (0.62, shade_((0.937, 0.910, 0.890))), (0.85, text_), (1.0, extra)]
    elif kind == "glass":
        TONES = [(0.0, [c * k for c, k in zip(extra, (0.845, 0.751, 0.678))]), (0.5, extra), (0.8, blend(extra, [255] * 3, 0.9)), (1.0, [255] * 3)]
    elif kind == "pearl":
        SHEEN = [shade_([c / 255.0 for c in x_]) for x_ in ([255, 255, 255], extra, [255, 255, 255], [255, 230, 207], [255, 251, 244], [255, 218, 230], [255, 255, 255], [210, 240, 255])]
    elif kind == "ember":                                  # a hot colour cools through gold: its weakest part goes first
        weak = min(extra)
        heat = lambda k: [c * (max(4.0, a_) / 255.0) ** (k ** 0.7 if a_ == weak and k else k) for c, a_ in zip(text_, extra)]
        TONES = [(0.0, text_), (0.40, heat(0.03)), (0.60, heat(0.2)), (0.78, heat(0.49)), (0.92, heat(0.83)), (1.0, heat(1.0))]
    elif kind == "crystal":
        TONES = [(0.0, [c * k for c, k in zip(extra, (0.826, 0.73, 0.68))]), (0.30, extra), (0.55, blend(extra, text_, 0.55)), (0.78, blend(extra, text_, 0.9)), (1.0, text_)]
    elif kind == "rose":                                   # by the depth from the edge (1/1000 em)
        TONES = [(0.0, shade_((0.232, 0.272, 0.464))), (6.0, shade_((0.384, 0.435, 0.637))), (14.0, shade_((0.585, 0.636, 0.793))), (24.0, shade_((0.78, 0.815, 0.916))), (35.0, text_), (47.0, extra)]
        DEEP = (0, 6, 13, 21, 30, 39, 48, 57, 66)
    elif kind == "mend":
        dark_gold = [c * k for c, k in zip(extra, (0.46, 0.67, 0.771))]
    elif kind == "dust":
        TONES = [(0.0, shade_((0.29, 0.445, 0.523))), (0.35, shade_((0.65, 0.78, 0.833))), (0.65, blend(text_, extra, 0.30)), (0.88, extra), (1.0, [255] * 3)]
    elif kind == "mercury":
        TONES = [(0.0, [c * k for c, k in zip(extra, (0.27, 0.23, 0.21))]), (0.45, extra), (0.8, blend(extra, text_, 0.85)), (1.0, blend(text_, [255] * 3, 0.7))]
    elif kind == "mirror":
        TONES = [(0.0, [c * k for c, k in zip(extra, (0.62, 0.56, 0.53))]), (0.22, [c * k for c, k in zip(extra, (0.91, 0.88, 0.85))]), (0.45, blend(extra, text_, 0.45)), (0.7, blend(extra, text_, 0.88)), (1.0, text_)]
    elif kind == "frost":
        TONES = [(0.0, extra), (1.0, blend(extra, text_, 0.6))]
    elif kind == "satin":
        TONES = [(0.0, shade_((0.33, 0.484, 0.605))), (0.45, text_), (0.8, extra), (1.0, blend(extra, [255] * 3, 0.6))]
        FOLDS = ((0.02, 0.14, shade_((0.33, 0.484, 0.605)), 0.75, 0.034), (0.075, 0.12, shade_((0.17, 0.30, 0.417)), 0.45, 0.020), (-0.10, 0.0, extra, 0.95, 0.030), (-0.065, -0.035, blend(extra, [255] * 3, 0.85), 0.95, 0.012))
    elif kind == "titan":
        TONES = [(0.24, shade_((0.561, 0.51, 0.464))), (0.6, text_), (1.0, extra)]
        SKY = ((-1.25, -0.60, extra, 1.0, 0.09), (-0.60, -0.38, shade_((0.897, 0.858, 0.832)), 0.9, 0.07), (-0.46, -0.33, shade_((0.561, 0.51, 0.464)), 0.85, 0.045), (-0.32, -0.20, extra, 1.0, 0.035), (-0.20, 0.45, shade_((0.98, 0.97, 0.96)), 0.9, 0.11))
        def horizon(y):                                    # the same reflection as one colour a height, for a letter on its turn
            c_ = text_
            for y0_, y1_, col, a_, b_ in SKY:
                c_ = blend(c_, col, a_ * 0.5 * (math.erf((y - y0_) / (b_ * 0.85)) - math.erf((y - y1_) / (b_ * 0.85))))
            return c_
        HEIGHTS = [-0.95]                                  # thin bands where the colour changes fast
        for k in range(1, 245):
            y_ = -0.95 + k * 0.005
            if k == 244 or max(abs(a - b) for a, b in zip(horizon(y_), horizon(HEIGHTS[-1]))) > 13:
                HEIGHTS.append(y_)
    elif kind == "sunrise":
        pale = blend(text_, [255] * 3, 0.5)
        SKY = ((-1.25, -0.62, extra, 0.10), (-0.66, -0.44, blend(blend(extra, pale, 0.5), [235, 195, 230], 0.5), 0.08), (-0.46, -0.24, pale, 0.08), (-0.24, 0.45, text_, 0.11))
        SUN = tuple((rad, blend(pale, c, 0.75), a_, b_) for rad, c, a_, b_ in ((1.05, [150, 219, 255], 0.55, 0.28), (0.62, [200, 241, 255], 0.85, 0.16), (0.30, [255] * 3, 1.0, 0.035)))
        TONES = [(0.0, extra), (0.3, extra), (0.55, pale), (0.85, text_), (1.0, text_)]
    elif kind == "aurora":
        TONES = [(0.24, blend(text_, extra, 0.75)), (0.7, blend(text_, extra, 0.15)), (1.0, text_)]
        hue_ = colorsys.rgb_to_hls(*[c / 255.0 for c in extra[::-1]])
        HUES = []                                          # the highlight colour and its neighbours round the wheel
        for h_, l_, s_ in ((-0.117, 0.71, 1.0), (0.0, 0.71, 1.0), (0.175, 0.74, 1.0), (0.333, 0.71, 1.0), (-0.222, 0.62, 0.84), (-0.06, 0.74, 1.0), (0.222, 0.78, 1.0)):
            HUES.append([c * 255 for c in colorsys.hls_to_rgb((hue_[0] + h_) % 1, l_, s_ * min(1.0, hue_[2] * 1.3))][::-1])
    elif kind == "moon":
        NIGHT = [c * k for c, k in zip(extra, (0.84, 0.68, 0.60))]
        CLOUD = [c * k for c, k in zip(extra, (1.0, 0.93, 0.88))]
        TONES = [(0.24, NIGHT), (0.6, blend(extra, text_, 0.6)), (1.0, text_)]
    elif kind == "amber":
        DARK, RESIN = shade_((0.20, 0.33, 0.49)), shade_((0.40, 0.65, 0.81))
        TONES = [(0.24, RESIN), (0.6, text_), (1.0, blend(text_, extra, 0.7))]
    elif kind == "garden":
        LEAF, SHADE = blend(text_, extra, 0.26), shade_((0.75, 0.67, 0.24))
        HALO = [c * k for c, k in zip(blend(text_, extra, 0.68), (0.72, 1.06, 1.0))]
        TONES = [(0.24, SHADE), (0.55, text_), (0.8, LEAF), (1.0, extra)]
    elif kind == "prism":
        hue_ = colorsys.rgb_to_hls(*[c / 255.0 for c in extra[::-1]])
        wheel = lambda h_, l_: [c * 255 for c in colorsys.hls_to_rgb((hue_[0] + h_) % 1, l_, min(1.0, 0.94 * hue_[2]))][::-1]
        SPLIT = ((1, ((0.030, wheel(-0.473, 0.645)), (0.019, wheel(0.453, 0.618)), (0.009, wheel(0.354, 0.58)))),       # the left side of a stroke, the right side
                 (-1, ((0.030, wheel(-0.083, 0.64)), (0.019, extra), (0.009, wheel(0.10, 0.62)))))
        TONES = [(0.24, blend(text_, extra, 0.8)), (0.6, blend(text_, extra, 0.2)), (1.0, text_)]
    elif kind == "lagoon":
        DEPTH, SHALLOW = shade_((0.86, 0.68, 0.26)), blend(text_, extra, 0.65)
        TONES = [(0.24, DEPTH), (0.6, text_), (1.0, SHALLOW)]
    elif kind == "sapphire":
        DEEP_, TOP_, FOOT_ = shade_((0.82, 0.64, 0.59)), blend(text_, extra, 0.68), [c * k for c, k in zip(blend(text_, extra, 0.72), (1.0, 1.0, 0.65))]
        TONES = [(0.24, DEEP_), (0.6, text_), (0.85, TOP_), (1.0, extra)]
    elif kind == "champagne":
        FOOT_ = shade_((0.52, 0.744, 0.87))
        TONES = [(0.24, FOOT_), (0.6, text_), (1.0, extra)]
    elif kind == "window":
        DUSK = [c * k for c, k in zip(extra, (0.89, 0.74, 0.80))]
        WARM = shade_((0.66, 0.84, 1.0))
        TONES = [(0.24, extra), (0.5, WARM), (0.8, text_), (1.0, blend(text_, [255] * 3, 0.8))]
    elif kind == "velvet":
        PILE = (shade_((0.80, 0.62, 0.95)), shade_((0.62, 0.36, 0.82)))
        SHEEN_ = blend(text_, extra, 0.45)
        TONES = [(0.24, PILE[1]), (0.55, text_), (1.0, SHEEN_)]
    elif kind == "duo":
        hue_ = colorsys.rgb_to_hls(*[c / 255.0 for c in extra[::-1]])
        wheel = lambda h_, l_: [c * 255 for c in colorsys.hls_to_rgb((hue_[0] + h_) % 1, l_, min(1.0, 1.0 * hue_[2]))][::-1]
        LAMPS = ((205, ((0.085, 0.030, extra), (0.050, 0.018, wheel(0.077, 0.71)), (0.022, 0.008, wheel(0.118, 0.86)))),      # the highlight colour, and its cool partner across
                 (25, ((0.085, 0.030, wheel(-0.352, 0.59)), (0.050, 0.018, wheel(-0.418, 0.58)), (0.022, 0.008, wheel(-0.441, 0.885)))))
        TONES = [(0.24, LAMPS[1][1][0][2]), (0.6, text_), (1.0, LAMPS[0][1][1][2])]
    elif kind in ("heat", "iris"):
        hls_ = lambda c_: colorsys.rgb_to_hls(*[v / 255.0 for v in c_[::-1]])
        tint = lambda h_, l_, s_: [v * 255 for v in colorsys.hls_to_rgb(h_ % 1, max(0.0, min(1.0, l_)), min(1.0, s_))][::-1]
        cold, hot = hls_(extra), hls_(text_)
        if kind == "heat":                                 # from cold to hot, the short way round the wheel
            round_ = (hot[0] - cold[0] + 0.5) % 1 - 0.5
            step_ = lambda f_, l_: tint(cold[0] + round_ * f_, l_, cold[2] + (hot[2] - cold[2]) * min(1.0, f_ * 1.6))
            WARMTH = ((1.0, step_(0.27, 0.44), 0.060), (0.84, step_(0.58, 0.51), 0.045), (0.68, step_(0.86, 0.58), 0.036), (0.52, text_, 0.030),
                      (0.36, tint(hot[0] + 0.037, hot[1] + 0.085, hot[2]), 0.026), (0.20, blend(text_, [255] * 3, 0.92), 0.030))
            TONES = [(0.24, extra), (0.45, WARMTH[1][1]), (0.7, text_), (1.0, WARMTH[4][1])]
        else:
            near_ = lambda h_, l_: tint(cold[0] + h_, l_, cold[2])
            FILM = ((0.0, 0.14, [255] * 3, 0.018), (0.13, 0.22, near_(0.351, 0.81), 0.020), (0.20, 0.31, near_(0.212, 0.72), 0.022), (0.29, 0.41, extra, 0.022),
                    (0.39, 0.48, near_(-0.043, 0.32), 0.016), (0.465, 0.57, near_(-0.153, 0.59), 0.018), (0.55, 0.67, near_(-0.236, 0.825), 0.022), (0.65, 0.81, [255] * 3, 0.022))
            TONES = [(0.24, extra), (0.5, FILM[2][2]), (0.8, text_), (1.0, [255] * 3)]
    elif kind == "ink":
        DROP = ((1.12, blend(text_, [255] * 3, 0.60), 0.85, 0.050), (0.90, text_, 0.96, 0.016), (0.52, shade_((0.79, 0.51, 0.60)), 0.85, 0.040))
        TONES = [(0.24, DROP[2][1]), (0.6, text_), (0.85, DROP[0][1]), (1.0, [255] * 3)]
    elif kind == "polar":
        SEA_ = [min(255.0, c * k) for c, k in zip(text_, (1.19, 0.48, 0.58))]
        TONES = [(0.24, SEA_), (0.6, text_), (1.0, blend(text_, [255] * 3, 0.8))]
    elif kind == "gloss":
        TONES = [(0.24, shade_((0.734, 0.34, 0.83))), (0.6, text_), (1.0, blend(text_, extra, 0.64))]
    elif kind == "beam":
        TONES = [(0.24, [min(255.0, c * k) for c, k in zip(text_, (1.0, 1.86, 0.48))]), (0.6, text_), (1.0, extra)]
    elif kind == "jelly":
        TONES = [(0.24, extra), (0.6, text_), (1.0, shade_((1.01, 0.785, 0.32)))]
    elif kind == "stand":
        TONES = [(0.24, blend(text_, extra, 0.5)), (0.6, text_), (1.0, [min(255.0, c * k) for c, k in zip(text_, (3.5, 1.31, 1.0))])]
    elif kind == "spin":
        TONES = [(0.24, extra), (0.6, text_), (1.0, [255] * 3)]
    elif kind == "flag":
        TONES = [(0.24, shade_((1.03, 0.22, 0.76))), (0.6, text_), (1.0, extra)]
    elif kind == "drop":
        TONES = [(0.24, shade_((0.91, 0.426, 0.645))), (0.6, text_), (1.0, extra)]
    elif kind == "rush":
        TONES = [(0.24, extra), (0.6, text_), (1.0, [255] * 3)]
    elif kind == "twist":
        TONES = [(0.24, shade_((0.76, 0.636, 0.2))), (0.6, text_), (1.0, blend(text_, [255] * 3, 0.82))]
    elif kind == "swirl":
        TONES = [(0.24, [min(255.0, c * k) for c, k in zip(text_, (2.07, 0.425, 1.0))]), (0.6, text_), (1.0, extra)]
    elif kind == "fan":
        TONES = [(0.24, shade_((0.878, 0.525, 0.549))), (0.6, text_), (1.0, extra)]
    elif kind in ("ripple", "pour", "orbit", "zip"):
        TONES = [(0.24, [min(255.0, c * k) for c, k in zip(text_, {"ripple": (1.18, 0.427, 0.604), "pour": (1.0, 0.604, 0.068), "orbit": (0.217, 0.53, 0.831), "zip": (0.769, 0.173, 0.5)}[kind])]), (0.6, text_), (1.0, extra)]
    elif kind == "brake":
        TONES = [(0.24, shade_((0.74, 0.0, 0.612))), (0.6, text_), (1.0, extra)]
    elif kind in ("fold", "slice", "reel", "block", "swing"):
        UNDER = shade_((0.68, 0.68, 0.68) if o["text"] else (0.937, 0.704, 0.556))      # the lower half (blue goes deeper; another colour only darker)
        TONES = [(0.24, shade_({"fold": (0.0, 0.767, 1.0), "slice": (0.36, 0.36, 0.36) if o["text"] else (0.753, 0.345, 0.333), "reel": (0.267, 0.34, 0.59), "block": (1.01, 0.34, 0.753), "swing": (0.465, 0.643, 0.375)}[kind])), (0.6, text_), (1.0, extra)]
    elif kind == "lamp":
        OFF = [156, 136, 124]                              # glass with no light in it
    FLOW = kind in ("dust", "mercury", "mirror", "frost", "smoke")     # looks that form in front of the viewer
    LIT = kind in ("satin", "lamp", "aurora", "titan", "sunrise", "moon", "amber", "garden", "prism", "lagoon", "sapphire", "champagne", "window", "velvet", "duo", "heat", "iris", "ink", "polar", "gloss", "beam", "jelly", "stand", "spin", "flag", "drop", "rush", "twist", "swirl", "fan", "ripple", "pour", "orbit", "brake", "zip", "fold", "slice", "reel", "block", "swing")      # soft light inside the letters
    MOVES = {"beam": (0.06, 0.45), "jelly": (0.08, 0.80), "stand": (0.06, 0.62), "spin": (0.04, 0.95), "flag": (0.04, 0.40),
             "drop": (0.10, 0.64), "rush": (0.14, 0.60), "twist": (0.08, 0.82), "swirl": (0.10, 0.62), "fan": (0.08, 0.72),
             "ripple": (0.10, 0.80), "pour": (0.14, 0.80), "orbit": (0.10, 0.82), "brake": (0.12, 0.60), "zip": (0.14, 0.86),
             "fold": (0.12, 0.92), "slice": (0.12, 0.70), "reel": (0.16, 0.80), "block": (0.14, 0.72), "swing": (0.12, 0.95)}      # the letters themselves move: how much sooner, how long
    BENDS = ("drop", "rush", "twist", "swirl", "fan", "ripple", "pour", "orbit", "brake", "zip", "fold", "slice", "reel", "block", "swing")      # ... and bend while they form
    ONE = ("fan", "ripple", "pour", "orbit", "zip", "fold", "slice", "swing")        # ... as one word, no letter waits for another
    sides_, beads = {}, {}

    def facet_(ch):                                        # (each letter is read from the list once)
        if ch not in sides_:
            sides_[ch] = _facet(base_f, ch) if _outline(base_f, ch) else None
        return sides_[ch]
    solid_ = lambda u: not heavy and all(facet_(ch) for ch in u)
    FIXED = FLOW or LIT or kind in ("light", "pen", "carve", "glass", "pearl", "ember", "crystal", "rose", "mend")

    def live(layer, c0, keys, head, body):
        """One line for a whole life: keys = [(hundredths, alpha, blur, [b, g, r]), ...],
        thinned to the points where a straight change would show."""
        there = [k for k, v in enumerate(keys) if v[1] >= 0.01]
        if not there:
            return
        keys = keys[max(0, there[0] - 1):there[-1] + 2]
        keep, i = [0], 0
        while i < len(keys) - 1:
            j = i + 1
            while j < len(keys) - 1:
                a, b = keys[i], keys[j + 1]
                near = True
                for k in {i + 1, (i + j + 1) // 2, i + (j + 1 - i) // 4, j}:
                    v = keys[k]
                    q = (v[0] - a[0]) / float(b[0] - a[0])
                    if (abs(a[1] + (b[1] - a[1]) * q - v[1]) > 0.02 or abs(a[2] + (b[2] - a[2]) * q - v[2]) > 0.6
                            or max(abs(x_ + (y_ - x_) * q - w_) for x_, y_, w_ in zip(a[3], b[3], v[3])) > 3.5):
                        near = False
                        break
                if not near:
                    break
                j += 1
            keep.append(j)
            i = j
        a = keys[0]
        t = "%s\\1c%s&" % (head, hexa(a[3])) + ("\\1a" + al(a[1]) if al(a[1]) != "&H00&" else "") + ("\\blur%.1f" % a[2] if a[2] > 0.2 else "")
        for i, j in zip(keep, keep[1:]):
            a, b = keys[i], keys[j]
            to = ("\\1c%s&" % hexa(b[3]) if hexa(a[3]) != hexa(b[3]) else "") + ("\\1a" + al(b[1]) if al(a[1]) != al(b[1]) else "")
            if abs((a[2] if a[2] > 0.2 else 0) - (b[2] if b[2] > 0.2 else 0)) >= 0.1:
                to += "\\blur%.1f" % (b[2] if b[2] > 0.2 else 0)
            if to:
                t += "\\t(%d,%d,%s)" % ((a[0] - keys[0][0]) * 10, (b[0] - keys[0][0]) * 10, to)
        lines.append("Dialogue: %d,%s,%s,S,,0,0,0,,{\\an7%s}%s" % (layer, clock(keys[0][0]), clock(keys[-1][0]), t, body))

    def written(x, by, zz):
        """Where and how a piece of text stands (for live)."""
        fm = _face(base_f, heavy) or f1
        return "\\pos(%s,%s)%s\\fs%s%s" % (num(x), num(by - zz * fm["ascent"] / float(fm["em"])), "\\fn" + base_f if base_f != font else "", _fs_num(zz), "\\fsp%.2f" % (track * zz) if track else "")

    cut_ = {}

    def surfaces(u, zz, rim, light=None):
        """The lit sides of a piece's letters: [(direction, drawing), ...], or
        None when a letter has none (another font). light: the light stands
        there, sides of one tone are one drawing: [(tone 0-1, drawing), ...]."""
        key = (u, zz, rim, light)
        if key not in cut_:
            sides, at = {}, 0.0
            for ch in u:
                f = _facet(base_f, ch) if not heavy else None
                if not f:
                    sides = None
                    break
                for way, rings in f[1 if rim else 0]:
                    if light is None:                      # while it turns, 16 directions are plenty (every drawing costs its whole box)
                        way = int(way * 16 + 0.5) / 16.0 % 1
                    else:
                        way = round((0.5 + 0.5 * math.cos(way * 2 * math.pi - light)) * (4 if rim else 8)) / (4.0 if rim else 8.0)
                    for c in rings:
                        pts = ["%d %d" % (round((at + a * zz * em) * 8), round(b * zz * em * 8)) for a, b in c]
                        sides.setdefault(way, []).append("m %s l %s" % (pts[0], " ".join(pts[1:])))
                at += unit_w(ch, base_f, zz)
            cut_[key] = sides and [(way, " ".join(d)) for way, d in sorted(sides.items())]
        return cut_[key]

    def rings8(rs, x, E):
        """Rings of gems.json as a drawing (x in 1/8 pixels)."""
        k = E * 8 / 1000.0
        return " ".join("m " + " l ".join(["%d %d" % (round(c[0] * k + x), round(c[1] * k)), " ".join("%d %d" % (round(c[v] * k + x), round(c[v + 1] * k)) for v in range(2, len(c), 2))]) for c in rs)

    def glide_(layer, c0, keys, col, body):
        """A drawing on its way: keys = [(hundredths, x, y, alpha), ...]; few straight moves where nobody sees the difference."""
        i = 0
        while i < len(keys) - 1:
            j = i + 1
            while j < len(keys) - 1:
                a, b = keys[i], keys[j + 1]
                if any(abs(a[c] + (b[c] - a[c]) * (v[0] - a[0]) / float(b[0] - a[0]) - v[c]) > (0, 0.4, 0.4, 0.04)[c] for v in keys[i + 1:j + 1] for c in (1, 2, 3)):
                    break
                j += 1
            a, b = keys[i], keys[j]
            if max(a[3], b[3]) > 0.01:
                lines.append("Dialogue: %d,%s,%s,S,,0,0,0,,{\\an7\\move(%s,%s,%s,%s)\\1c%s&\\1a%s\\t(0,%d,\\1a%s)\\p4}%s" % (
                    layer, clock(a[0]), clock(b[0]), num(a[1]), num(a[2]), num(b[1]), num(b[2]), hexa(col), al(a[3]), (b[0] - a[0]) * 10, al(b[3]), body))
            i = j

    def square8(g, x, k):
        """Grains [x, y, size, ...] as a drawing."""
        out = []
        for v in range(0, len(g), 3):
            a, b, r_, f = round(g[v] * k + x), round(g[v + 1] * k), max(3, round(g[v + 2] * k)), v % 2 * 2 - 1
            out.append("m %d %d l %d %d %d %d" % (a - r_, b + r_ * f, a + r_, b + r_ * f, a, b - r_ * f))
        return " ".join(out)

    def needles8(g, x, k):
        """Ice needles [x, y, x, y, width, ...] as a drawing."""
        out = []
        for v in range(0, len(g), 5):
            ax, ay, bx, by_ = g[v] * k + x, g[v + 1] * k, g[v + 2] * k + x, g[v + 3] * k
            d_ = math.hypot(bx - ax, by_ - ay) or 1.0
            w_ = max(2.6, g[v + 4] * k / 10.0) / d_
            nx, ny = (ay - by_) * w_, (bx - ax) * w_
            out.append("m %d %d l %d %d %d %d" % (round(ax + nx), round(ay + ny), round(bx + (bx - ax) * 0.2), round(by_ + (by_ - ay) * 0.2), round(ax - nx), round(ay - ny)))
        return " ".join(out)

    star8 = lambda r_: "m %s" % " ".join(("l " if c == 1 else "") + "%d %d" % (round(math.sin(c * math.pi / 4) * r_ * 8 * (0.12 if c % 2 else 1)), round(-math.cos(c * math.pi / 4) * r_ * 8 * (0.12 if c % 2 else 1))) for c in range(8))
    round8 = lambda x, y, r_: "m " + " ".join(("l " if c == 1 else "") + "%d %d" % (round(x + math.cos(c * math.pi / 6) * r_), round(y + math.sin(c * math.pi / 6) * r_)) for c in range(12))

    def fly(layer, a, b, land, x, y, cx, cy, dx, dy, turn, slow, keys, soft, ds):
        """A piece that sails in on a curve and stays, one line for its whole life:
        it starts at a (hundredths) (dx, dy) away from its place, turned by turn
        (degrees), and has landed at land. (cx, cy) = its middle, keys = [(hundredths,
        alpha, [b, g, r]), ...], soft = (blur on the way, blur at rest)."""
        w_ = cmath.exp(-1j * math.radians(turn)) - 1
        o_ = complex(cx, cy) - complex(dx, dy) / w_
        t = "\\pos(%s,%s)\\org(%s,%s)\\frz%.2f\\t(0,%d,%.2f,\\frz0)" % (num(x), num(y), num(o_.real), num(o_.imag), turn, max(1, (land - a) * 10), slow)
        t += "\\1c%s&\\1a%s" % (hexa(keys[0][2]), al(keys[0][1])) + ("\\blur%.1f\\t(0,%d,\\blur%.1f)" % (soft[0], max(1, (land - a) * 10), soft[1]) if soft[0] > 0.2 else "")
        for v, n_ in zip(keys, keys[1:]):
            to = ("\\1c%s&" % hexa(n_[2]) if hexa(v[2]) != hexa(n_[2]) else "") + ("\\1a" + al(n_[1]) if al(v[1]) != al(n_[1]) else "")
            if to:
                t += "\\t(%d,%d,%s)" % ((v[0] - a) * 10, (n_[0] - a) * 10, to)
        lines.append("Dialogue: %d,%s,%s,S,,0,0,0,,{\\an7%s\\p4}%s" % (layer, clock(a), clock(b), t, ds))

    def polished(here, keys, tx, top, foot, by, at):
        """Another font has no prepared pieces: metal bands, bright above, dark below."""
        for b in range(16):
            hi, lo = (by - E * 1.5 if b == 0 else top + (foot - top) * b / 16.0), (by + E * 0.8 if b == 15 else top + (foot - top) * (b + 1) / 16.0)
            live(5, 0, [(c, a, f, ramp(TONES, at(b / 15.0, k))) for k, (c, a, f) in enumerate(keys)], here + "\\clip(0,%d,%d,%d)" % (round(hi), width, round(lo)), tx)

    def stroke(c0, c1, rise, fall, x, y, ds, z):
        """A hairline (there and back again, so only its edge is drawn)."""
        if c1 > c0:
            lines.append("Dialogue: 6,%s,%s,S,,0,0,0,,{\\an7\\pos(%s,%s)\\1a&HFF&\\3c%s&\\3a&H%s&\\bord%.2f%s%s\\p4}%s" % (
                clock(c0), clock(c1), num(x), num(y), acol, "FF" if rise else "00", z * em * 0.0175,
                "\\t(0,%d,\\3a&H00&)" % (rise * 10) if rise else "", "\\t(0,%d,\\3a&HFF&)" % (fall * 10) if fall else "", ds))

    def draw_letter(u, x, by, z, t0, k, c0, cend):
        """The Pen look: the letters of one piece, their line drawn from t0 on
        (k: 1, or less when the caption is short), then faded as they fill."""
        E = z * em
        fill0, fill1 = min(cend, c0 + int(round((t0 + 0.32 * k) * 100))), min(cend, c0 + int(round((t0 + 0.62 * k) * 100)))
        for ch in u:
            w_ = unit_w(ch, base_f, z)
            rings = _outline(base_f, ch) if not heavy else None
            if rings:
                parts, whole = [[] for _m in range(STROKES)], []
                for c in rings:
                    pts = [(a * E * 8, b * E * 8) for a, b in c]
                    ln = [0.0]
                    for a, b in zip(pts, pts[1:]):
                        ln.append(ln[-1] + math.hypot(b[0] - a[0], b[1] - a[1]))
                    q, seg = 0, [pts[0]]
                    for m in range(STROKES):
                        goal = ln[-1] * (m + 1) / STROKES
                        while q + 1 < len(pts) - 1 and ln[q + 1] <= goal:
                            q += 1
                            seg.append(pts[q])
                        f = (goal - ln[q]) / ((ln[q + 1] - ln[q]) or 1.0)
                        end = (pts[q][0] + (pts[q + 1][0] - pts[q][0]) * f, pts[q][1] + (pts[q + 1][1] - pts[q][1]) * f)
                        seg.append(end)
                        parts[m].append("m %s l %s" % (dot8(seg[:1]), dot8(seg[1:] + seg[-2::-1])))
                        seg = [end]
                    whole.append("m %s l %s" % (dot8(pts[:1]), dot8(pts[1:] + pts[-2::-1])))
                for m in range(STROKES):
                    a = max(c0, c0 + int(round((t0 + 0.46 * k * ink_at[m]) * 100)))
                    # the strokes give way to the whole line in one go: fading apart, their joints would show as beads
                    if a < fill0:
                        stroke(a, fill0, 0 if a == c0 else 4, 0, x, by, " ".join(parts[m]), z)
                stroke(fill0, fill1, 0, fill1 - fill0, x, by, " ".join(whole), z)
            else:                                          # another font: its hollow letter opens from the left
                a = max(c0, c0 + int(round(t0 * 100)))
                fm = _face(base_f, heavy) or f1
                y0, y1 = int(by - E * 1.3), int(by + E * 0.6)
                if fill1 > a:
                    lines.append("Dialogue: 6,%s,%s,S,,0,0,0,,{\\an7\\pos(%s,%s)%s\\fs%s\\1a&HFF&\\3c%s&\\bord%.2f\\clip(%d,%d,%d,%d)\\t(0,%d,\\clip(%d,%d,%d,%d))\\t(%d,%d,\\3a&HFF&)}%s" % (
                        clock(a), clock(fill1), num(x), num(by - z * fm["ascent"] / float(fm["em"])), "\\fn" + base_f if base_f != font else "", _fs_num(z), acol, z * em * 0.0175,
                        x - 4, y0, x - 4, y1, max(1, fill0 - a) * 10, x - 4, y0, x + w_ + 4, y1, max(0, fill0 - a) * 10, (fill1 - a) * 10, ch))
            x += w_

    def flat_row(ws, by, z, c0, c1, gone, after=None):
        """One line of a flat look (Board ... Pixel): text and
        plain shapes, so all but the dots work in any font. ws = [(word, when
        it is said), ...]. after: when the next line of the caption begins."""
        E = z * em
        up = z * (_face(base_f, heavy) or f1)["ascent"] / float((_face(base_f, heavy) or f1)["em"])
        tag = ("\\fn" + base_f if base_f != font else "") + "\\fs" + _fs_num(z) + ("\\fsp%.2f" % (track * z) if track else "")
        END, fade0 = (c1 - c0) / 100.0, c1 - int(gone * 100)
        left = lambda c: 1.0 if c <= fade0 or not gone else max(0.0, (c1 - c) / float(c1 - fade0))
        rgb = lambda h: [int(h[k:k + 2], 16) for k in (5, 3, 1)]
        col = lambda v, both=False: "\\1c%s&" % hexa(v) + ("\\3c%s&" % hexa(v) if both else "")
        dark = lambda v, k: [c * k for c in v]
        spring = lambda q, d, w: 1 - math.exp(-q * d) * math.cos(q * w) if q > 0 else 0.0
        e8 = lambda v: "%d" % round(v * 8)
        rect = lambda xa, ya, xb, yb: "m %s %s l %s %s %s %s %s %s" % tuple(e8(v) for v in (xa, ya, xb, ya, xb, yb, xa, yb))
        yc = lambda a, b: "\\clip(0,%d,%d,%d)" % (max(0, a), width, b)

        def ev(layer, a, b, x, y, tags, body, alpha=1.0, fin=0, to=None, end=None, anim="", mid=""):
            """One event from a to b (hundredths); it goes with the line at the end. to: moves there; end: its alpha at b."""
            a, b = max(c0, int(round(a))), min(c1, int(round(b)))
            if b <= a:
                return
            a0, a1 = alpha * left(a), (alpha if end is None else end) * left(b)
            t = "\\pos(%s,%s)" % (num(x), num(y)) if to is None or (abs(to[0] - x) < 0.02 and abs(to[1] - y) < 0.02) else "\\move(%s,%s,%s,%s)" % (num(x), num(y), num(to[0]), num(to[1]))
            t += tags + "\\alpha" + (al(a0) if not fin else "&HFF&")
            if fin:
                t += "\\t(0,%d,\\alpha%s)" % (fin * 10, al(a0))
            t += mid                                       # (what changes the alpha comes before the fade at the end)
            if end is not None:
                t += "\\t(0,%d,\\alpha%s)" % ((b - a) * 10, al(a1))
            elif a1 < a0:
                t += "\\t(%d,%d,\\alpha%s)" % (max(0, fade0 - a) * 10, (b - a) * 10, al(a1))
            lines.append("Dialogue: %d,%s,%s,S,,0,0,0,,{\\an7%s%s}%s" % (layer, clock(a), clock(b), t, anim, body))

        def soft(a, x, u, fin, more=""):
            """The two shadows under a word."""
            if sw > 0:
                for lay, d_, bl_, a_ in ((1, 0.035, 0.10, 0.40), (0, 0.045, 0.24, 0.24)):
                    ev(lay, a, c1, x, by - up + d_ * E, tag + "\\1c&H000000&\\3c&H000000&\\blur%.1f" % (E * bl_) + more, u, min(1.0, a_ * sw), fin)

        def keyed(layer, u, x, w_, tags, keys, alpha=1.0, py=-0.36):
            """A letter through keys [(hundredths, scale across, scale down, dx, dy, turn, alpha), ...] round its middle."""
            for p, q in zip(keys, keys[1:]):
                spot = []
                for _c, sx, sy, dx, dy, tn, _a in (p, q):
                    ox, oy, th = -w_ / 2.0 * sx, (-up - py * E) * sy, math.radians(-tn)
                    spot.append((x + w_ / 2.0 + dx + ox * math.cos(th) - oy * math.sin(th), by + py * E + dy + ox * math.sin(th) + oy * math.cos(th)))
                to = "".join("\\%s%s" % (n_, num(b_ * f_)) for n_, a_, b_, f_ in (("fscx", p[1], q[1], 100), ("fscy", p[2], q[2], 100), ("frz", p[5], q[5], 1)) if abs(a_ - b_) > 0.001)
                ev(layer, p[0], q[0], spot[0][0], spot[0][1], tags + "\\fscx%s\\fscy%s" % (num(100 * p[1]), num(100 * p[2])) + ("\\frz%s" % num(p[5]) if p[5] or q[5] else ""), u, alpha * p[6],
                   to=spot[1], end=alpha * q[6] if q[6] != p[6] else None, anim="\\t(0,%d,%s)" % ((q[0] - p[0]) * 10, to) if to else "")

        back = {"board": 0.34, "retro": 0.20, "punch": 0.32, "dots": 0.20, "lines": 0.22, "keys": 0.24, "glitch": 0.16, "sketch": 0.30, "stitch": 0.32, "pixel": 0.24,
                "eclipse": 0.22, "stretch": 0.24, "filament": 0.20, "dunes": 0.26, "collage": 0.22}[kind]
        length = {"board": 0.50, "retro": 0.55, "punch": 0.75, "dots": 0.62, "lines": 0.56, "keys": 0.34, "glitch": 0.42, "sketch": 0.46, "stitch": 0.50, "pixel": 0.30,
                  "eclipse": 0.30, "stretch": 0.46, "filament": 0.42, "dunes": 0.50, "collage": 0.46}[kind]
        space, x = gapk * z, (width - line_w([w for w, _s in ws], z)) / 2.0
        disc = []                                          # Eclipse: the words the disc visits
        for wi, (word, s_) in enumerate(ws):
            t0 = max(0.0, s_ - back) if move else max(0.0, s_)
            if wi:
                t0 = max(t0, 0.05 * wi)
            wd = unit_w(word, base_f, z)
            us, at = [], x
            for u in (v for t_ in _units(word) for v in (t_ if kind in ("board", "keys", "collage") and t_.isascii() else [t_])):      # (on the board every figure has its own flap)
                w_ = unit_w(u, base_f, z)
                us.append((u, at, w_ - track * z))
                at += w_
            many = len(us)
            k_ = max(0.25, min(1.0, (END - gone - 0.10 - t0) / (length + 0.03 * many)))       # a short caption: all of it goes faster
            C = lambda q: c0 + (t0 + q * k_) * 100       # seconds after the word starts -> its place on the clock
            fin = 0 if move else int(quick * 100)

            if kind == "retro":
                if o["color"]:
                    cols = [blend(extra, [255] * 3, 0.45), extra, dark(extra, 0.30)]
                else:
                    cols = [rgb("#F6B53C"), extra, rgb("#0C4A55")]
                for b_, (rad, c_) in enumerate(zip((0.190, 0.138, 0.078), cols)):
                    wait = 0.10 + 0.055 * (2 - b_)
                    a = C(wait) if move else C(0)
                    span = c1 - a
                    keys = [(0.0, 0.0)] + [(q * 100 * k_, spring(q, 8, 13)) for q in (0.05, 0.10, 0.15, 0.20, 0.26, 0.34, 0.44)] if move else [(0.0, 1.0)]
                    q = keys[-1][0] + 33                   # then the bands breathe
                    while move and q < span + 33:
                        keys.append((q, 1 + 0.05 * math.sin((a + q) / 100.0 * 2.4 - b_ * 0.9)))
                        q += 33
                    run = "".join("\\t(%d,%d,\\bord%.2f)" % (p_[0] * 10, q_[0] * 10, max(0.0, rad * q_[1] * E)) for p_, q_ in zip(keys, keys[1:]) if p_[0] < span)
                    line = tag + col(c_, True) + "\\bord%.2f" % (rad * keys[0][1] * E)
                    if b_ == 0 and sw > 0:
                        for d_, bl_, a_ in ((0.035, 0.10, 0.40), (0.05, 0.24, 0.24)):
                            ev(0, a, c1, x, by - up + d_ * E, tag + "\\1c&H000000&\\3c&H000000&\\bord%.2f\\blur%.1f" % (rad * keys[0][1] * E, bl_ * E), word, min(1.0, a_ * sw), fin or 6, anim=run)
                    ev(2 + b_, a, c1, x, by - up, line, word, 1.0, fin or 2, anim=run)
                if move:
                    for j, (u, ux, uw) in enumerate(us):
                        keys = [(C(min(0.02, 0.10 / many) * j + q), _ez((0.2, 1.3, 0.4, 1.0), q / 0.26)) for q in (0, 0.04, 0.08, 0.13, 0.19, 0.26)] + [(c1, 1.0)]
                        keyed(8, u, ux, uw, tag + col(text_), [(c, max(0.01, v), max(0.01, v), 0, 0, 0, 1) for c, v in keys])
                else:
                    ev(8, C(0), c1, x, by - up, tag + col(text_), word, 1.0, fin)

            elif kind == "lines":
                N, top, h = 7, -0.76, 0.79 / 7
                rows_ = [q for q in range(-4, N + 4)]
                under = extra if o["color"] or not o["text"] else dark(text_, 0.34)
                thick = lambda q, t: h * (0.46 + 0.30 * min(1.0, max(0.0, q / 6.0)) + 0.13 * math.sin(t * 2.6 - q * 0.85))
                bar_ = lambda q, t: rect(0, by + E * (top + (q + 0.5) * h - thick(q, t) / 2), width, by + E * (top + (q + 0.5) * h + thick(q, t) / 2))
                soft(C(0.15) if move else C(0), x, word, fin or 20)
                ev(3, C(0.22) if move else C(0), c1, x, by - up, tag + col(under), word, 1.0, fin or 22)
                rest = C(0.60) if move else C(0)
                if move:
                    for q in rows_:
                        a, way = 0.018 * (q % 5) + 0.012 * min(4, abs(q - 3)), 1 if q % 2 else -1
                        cut = "\\clip(4,%s)" % bar_(q, rest / 100.0)
                        run = [(v, (1 - _ez((0.1, 0.8, 0.15, 1.0), v / 0.42)) * 2.1 * E * way) for v in (0, 0.03, 0.06, 0.10, 0.16, 0.26, 0.42)]
                        for (va, da), (vb, db) in zip(run, run[1:]):
                            ev(5, C(a + va), C(a + vb), x + da, by - up, tag + col(text_) + cut, word, 0.35 if va == 0 else 1.0, to=(x + db, by - up), end=1.0 if va == 0 else None)
                        ev(5, C(a + 0.42), rest, x, by - up, tag + col(text_) + cut, word)
                c = int(round(rest))
                while c < c1:                              # the stripes swell and thin out, a slow wave
                    d = min(c1, c + 9) if move else c1
                    ev(5, c, d, x, by - up, tag + col(text_) + "\\clip(4,%s)" % " ".join(bar_(q, (c + d) / 200.0 if move else 0.0) for q in rows_), word, 1.0, fin if c == int(round(rest)) else 0)
                    c = d

            elif kind == "dots":
                under = dark(extra if o["color"] else text_, 0.30) if o["color"] or o["text"] else rgb("#2A1263")
                soft(C(0.10) if move else C(0), x, word, fin or 20)
                fields = [_dots(base_f, ch) if not heavy else None for u in us for ch in u[0]]
                step = 0.06
                if all(fields):
                    ev(3, C(0.06) if move else C(0), c1, x, by - up, tag + col(under), word, 0.84, fin or 20)
                    full, grow = step * 0.5, step * 0.5 * 0.60
                    at, waves = 0.0, {}
                    for ch, f_ in zip((ch for u in us for ch in u[0]), fields):
                        for dx, dy, v in f_:
                            px = at / E + dx
                            waves.setdefault((int(px / 1.2), int(round((2.2 * dy - 2.3 * px) / 0.42))), []).append((at + dx * E, dy * E, max(0.0035, full * 0.97 * v - grow) * E))
                        at += unit_w(ch, base_f, z)
                    for (_part, phase), pts in sorted(waves.items()):
                        ph = phase * 0.42
                        ds = " ".join("m %s %s l %s %s %s %s %s %s %s %s %s %s" % tuple(e8(v) for v in (px - r_, py, px - r_ / 2, py - 0.87 * r_, px + r_ / 2, py - 0.87 * r_, px + r_, py, px + r_ / 2, py + 0.87 * r_, px - r_ / 2, py + 0.87 * r_)) for px, py, r_ in pts)
                        mid = sum(p[0] for p in pts) / len(pts) / max(wd, 1.2 * E)
                        high = sum(p[1] for p in pts) / len(pts) / E
                        a = C(0.20 * mid + 0.13 * max(0.0, high + 0.75)) if move else C(0)
                        look_ = lambda c: math.sin(c / 100.0 * 3.0 + ph) if move else 0.0
                        keys = [(0.0, 0.0), (9 * k_, 0.9), (17 * k_, 1.18), (27 * k_, 0.96), (38 * k_, 1.0)] if move else [(0.0, 1.0)]
                        tone = lambda c: blend(text_, extra if o["color"] else [255] * 3, _ez(_EZ_SOFT, (look_(c) - 0.45) / 0.45))
                        run = "".join("\\t(%d,%d,\\bord%.2f)" % (p_[0] * 10, q_[0] * 10, grow * q_[1] * E) for p_, q_ in zip(keys, keys[1:]))
                        q, was = keys[-1][0], tone(a)
                        while move and a + q < c1:
                            now = tone(a + q + 21)
                            # the size goes in small steps (under half a pixel): a size that changes in every frame is drawn anew in every frame
                            run += "\\t(%d,%d,\\bord%.2f)" % (q * 10 + 100, q * 10 + 101, (grow + full * 0.13 * look_(a + q + 21)) * E)
                            if hexa(now) != hexa(was):
                                run += "\\t(%d,%d,%s)" % (q * 10, (q + 21) * 10, col(now, True))
                            was = now
                            q += 21
                        ev(5, a, c1, x, by, col(tone(a), True) + "\\bord%.2f" % (grow * keys[0][1] * E), "{\\p4}" + ds, 1.0, fin or 3, anim=run)
                else:                                      # another font: the same dots, cut to the letter
                    ev(3, C(0.06) if move else C(0), c1, x, by - up, tag + col(under), word, 0.84, fin or 20)
                    grid, q, y = [], 0, -1.15
                    while y < 0.45:
                        px = (step / 2 if q % 2 else 0.0)
                        while px * E < wd + 0.1 * E:
                            r_ = step * 0.47
                            grid.append("m " + " l ".join("%s %s" % (e8(x + (px + r_ * math.cos(v * math.pi / 3)) * E), e8(by + (y + r_ * math.sin(v * math.pi / 3)) * E)) for v in range(6)))
                            px += step
                        y += step * 0.866
                        q += 1
                    ev(5, C(0.10) if move else C(0), c1, x, by - up, tag + col(text_) + "\\clip(4,%s)" % " ".join(grid), word, 1.0, fin or 25)

            elif kind == "keys":
                night = not _dark(hexa(text_))             # light letters: dark keys
                FACE, EDGE, SIDE = [rgb(h) for h in (("#2A2833", "#4A4756", "#121117") if night else ("#FBF7EF", "#DDD6C9", "#A79F92"))]
                HOT = [extra, dark(extra, 0.88), dark(extra, 0.60)]
                T_, B_, H_, my = -1.00, 0.25, 0.13, by - 0.36 * E

                def key_(xa, ya, xb, yb, r_):
                    pts = [(cx + r_ * math.cos(math.radians(g)), cy + r_ * math.sin(math.radians(g)))
                           for cx, cy, g0 in ((xb - r_, ya + r_, -90), (xb - r_, yb - r_, 0), (xa + r_, yb - r_, 90), (xa + r_, ya + r_, 180)) for g in (g0, g0 + 22.5, g0 + 45, g0 + 67.5, g0 + 90)]
                    pts = ["%s %s" % (e8(px * E), e8((py + 0.36) * E)) for px, py in pts]
                    return "{\\p4}m " + pts[0] + " l " + " ".join(pts[1:])
                small = tag.replace("\\fs" + _fs_num(z), "\\fs" + _fs_num(z * 0.90), 1)      # the letter on its key
                times = [0.0, 0.04, 0.08, 0.12, 0.16, 0.20, 0.245, 0.29] if move else [0.0]
                grow = lambda q: 0.7 + 0.3 * _ez((0.2, 1.3, 0.4, 1.0), min(1.0, q / 0.16)) if move else 1.0
                down = lambda q: {0.20: 0.80, 0.245: 0.30}.get(q, 0.0) * H_ * E if move else 0.0
                hot = lambda q: 0.0 if not move or q < 0.17 else max(0.0, 1 - (q - 0.20) / 0.55) if q > 0.2 else 1.0
                for j, (u, ux, uw) in enumerate(us):
                    half, cx = uw / E / 2.0, ux + uw / 2.0
                    q0 = min(0.055, 0.30 / many) * j if move else 0.0
                    a = C(q0)
                    if sw > 0:
                        for d_, bl_, a_ in ((0.03, 0.10, 0.36), (0.05, 0.24, 0.22)):
                            ev(0, a, c1, cx, my + d_ * E, "\\1c&H000000&\\blur%.1f" % (bl_ * E), key_(-half - 0.075, T_, half + 0.075, B_ + H_, 0.10), min(1.0, a_ * sw), fin or 8)
                    shapes = [(3, SIDE, HOT[2], key_(-half - 0.075, T_ + 0.8 * H_, half + 0.075, B_ + H_, 0.10)), (4, EDGE, HOT[1], key_(-half - 0.075, T_, half + 0.075, B_, 0.10)),
                              (5, FACE, HOT[0], key_(-half - 0.032, T_ + 0.035, half + 0.032, B_ - 0.065, 0.075))]
                    for k, qa in enumerate(times):
                        last = k + 1 == len(times)
                        qb = 9.0 if last else times[k + 1]
                        ta, tb = C(q0 + qa), c1 if last else C(q0 + qb)
                        ga, gb = grow(qa), grow(qb)
                        size = "\\fscx%s\\fscy%s" % (num(100 * ga), num(100 * ga)) if ga != 1 or gb != 1 else ""
                        to_ = "\\t(\\fscx%s\\fscy%s)" % (num(100 * gb), num(100 * gb)) if ga != gb else ""
                        for lay, cool, warm, body in shapes:
                            ca, run = blend(cool, warm, hot(qa)), to_
                            if last and move:              # the light goes out again
                                run += "\\t(0,%d,%s)" % (460 * k_, col(cool))
                            elif not last and hot(qa) != hot(qb):
                                run += "\\t(%s)" % col(blend(cool, warm, hot(qb)))
                            y_ = [my + (0 if lay == 3 else down(q)) for q in (qa, qb)]
                            ev(lay, ta, tb, cx, y_[0], col(ca) + size, body, 1.0, (fin or 5) if k == 0 else 0, to=(cx, y_[1]), anim=run)
                        lw, zk = unit_w(u, base_f, z) - track * z, 0.90
                        spot = [(cx - lw / 2.0 * zk * g_, my + ((-up + 0.36 * E) * zk - 0.012 * E) * g_ + down(q)) for g_, q in ((ga, qa), (gb, qb))]
                        ev(6, ta, tb, spot[0][0], spot[0][1], small + col(text_) + size, u, 1.0, (fin or 5) if k == 0 else 0, to=spot[1],
                           anim=to_)

            elif kind == "glitch":
                pair = [(4, -1, blend(extra, [255] * 3, 0.55) if o["color"] else rgb("#00E5FF")), (5, 1, extra), (6, 0, text_)]
                rnd = random.Random(sum(map(ord, word)) * 977 + wi)
                a = C(0)
                soft(a, x, word, fin or 8)
                slips = [(0.0, 1.0), (0.067, 0.82), (0.133, 0.62), (0.2, 0.42), (0.267, 0.22), (0.333, 0.08)] if move else []
                rest = [(C(0.40) if move else C(0), c1)]
                w_, t_ = a / 100.0 + 0.9 + 0.13 * (wi % 3), 0.0
                while move and w_ * 100 < c1 - 45:        # now and then it slips again, for two pictures
                    rest[-1:] = [(rest[-1][0], int(w_ * 100)), (int(w_ * 100) + 14, c1)]
                    slips += [((w_ * 100 - a) / 100.0 / k_, 0.30), ((w_ * 100 + 7 - a) / 100.0 / k_, 0.50)]
                    w_ += 1.5
                for q_, pw in slips:
                    ta = C(q_)
                    tb = ta + (7 if q_ > 0.4 else 6.7 * k_)
                    cuts = [-1.10] + sorted(rnd.uniform(-0.80, 0.12) for _q in range(5)) + [0.42]
                    for ya, yb in zip(cuts, cuts[1:]):
                        dx = rnd.choice((-1, 1)) * rnd.random() * 0.42 * pw if rnd.random() < 0.75 else 0.0
                        ia, ib = int(round(by + ya * E)), int(round(by + yb * E))
                        if ib <= ia:
                            continue
                        for lay, way, c_ in pair:
                            ev(lay, ta, tb, x + (dx + way * (0.013 + 0.11 * pw)) * E, by - up, tag + col(c_) + yc(ia, ib), word)
                    for _q in range(4 if pw > 0.3 else 2 if pw > 0.2 else 0):
                        bx, bv, bw, bh = rnd.uniform(-0.1, wd / E - 0.2), rnd.uniform(-0.85, 0.05), rnd.uniform(0.15, 0.6), rnd.uniform(0.018, 0.055)
                        ev(7, ta, tb, x + bx * E, by + bv * E, col(rnd.choice(pair)[2]), "{\\p4}" + rect(0, 0, bw * E, bh * E))
                for k, (ta, tb) in enumerate(rest):
                    for lay, way, c_ in pair:
                        ev(lay, ta, tb, x + way * 0.013 * E, by - up, tag + col(c_), word, 1.0, fin if k == 0 else 0)

            elif kind == "sketch":
                takes = 3
                for j, (u, ux, uw) in enumerate(us):
                    q0 = min(0.045, 0.28 / many) * j if move else 0.0
                    a, pop = C(q0), C(q0 + 0.18) if move else C(0)
                    soft(C(q0 + 0.12) if move else a, ux + 0.04 * E, u, fin or 20)
                    keys = [(C(q0 + 0.18 + q), max(0.02, _ez((0.2, 1.35, 0.4, 1.0), q / 0.24))) for q in (0, 0.04, 0.08, 0.13, 0.18, 0.24)] + [(c1, 1.0)] if move else [(c0 + 0, 1.0), (c1, 1.0)]
                    fill = tag + col(extra, True) + "\\bord%.2f" % (0.008 * E)
                    if move:
                        keyed(4, u, ux + 0.042 * E, uw, fill, [(c_, k, k, 0, 0.036 * E, 0, 1.0) for c_, k in keys])
                    else:
                        ev(4, C(0), c1, ux + 0.042 * E, by - up + 0.036 * E, fill, u, 1.0, fin)
                    if heavy or not all(_outline(base_f, ch) for ch in u):      # another font: the same edge, without the hand
                        ev(7, a, c1, ux, by - up, tag + col(text_, True) + "\\bord%.2f" % (0.022 * E), u, mid="\\1a&HFF&")
                        continue

                    def edge(take, part):
                        out, dx = [], 0.0
                        for ch in u:
                            for pts in _drawn_line(base_f, ch, take):
                                n_, w_ = len(pts), 0.0165
                                m_ = n_ if part >= 1 else max(2, int(n_ * part) + 1)
                                side = [["%s %s" % (e8((px + g * dy * w_ + dx) * E), e8((py - g * dx_ * w_) * E)) for px, py, dx_, dy in pts[:m_]] for g in (1, -1)]
                                if part >= 1:
                                    out += ["m %s l %s" % (s__[0], " ".join(s__[1:])) for s__ in (side[0], side[1][::-1])]
                                else:
                                    s__ = side[0] + side[1][::-1]
                                    out.append("m %s l %s" % (s__[0], " ".join(s__[1:])))
                            dx += unit_w(ch, base_f, z) / E
                        return "{\\p4}" + " ".join(out)
                    begin = a
                    if move:
                        run = (0.06, 0.12, 0.18, 0.24, 0.30)
                        for k, q in enumerate(run):
                            ev(7, C(q0 + q - 0.06), C(q0 + q), ux, by, col(text_), edge(0, _ez((0.4, 0.0, 0.3, 1.0), q / 0.34)))
                        begin = C(q0 + 0.30)
                    begin = int(round(begin))
                    stop = max(begin + 1, fade0)
                    for take in range(takes if move else 1):      # three takes, one after the other: the line lives
                        on = [begin + k * 13 for k in range(int((stop - begin) / 13) + 1) if (k + j) % takes == take] if move else [begin]
                        if not on:
                            continue
                        flick = ""
                        for t_ in on:
                            if t_ > begin:
                                flick += "\\t(%d,%d,\\alpha&H00&)" % ((t_ - begin) * 10 - 1, (t_ - begin) * 10)
                            if move and t_ + 13 < stop:
                                flick += "\\t(%d,%d,\\alpha&HFF&)" % ((t_ + 13 - begin) * 10 - 1, (t_ + 13 - begin) * 10)
                        ev(7, begin, c1, ux, by, col(text_), edge(take, 1), 1.0, 0 if move else fin, mid=("\\alpha&HFF&" if on[0] > begin else "") + flick)

            elif kind == "stitch":
                cloth, a = extra, C(0)
                keys = [(0.0, 0.0)] + [(q * 100 * k_, spring(q, 11, 15)) for q in (0.04, 0.08, 0.12, 0.17, 0.24, 0.32)] if move else [(0.0, 1.0)]
                run = "".join("\\t(%d,%d,\\bord%.2f)" % (p_[0] * 10, q_[0] * 10, max(0.0, 0.062 * q_[1] * E)) for p_, q_ in zip(keys, keys[1:]))
                wide = "\\bord%.2f" % (0.062 * keys[0][1] * E)
                if sw > 0:
                    for d_, bl_, a_ in ((0.035, 0.10, 0.42), (0.05, 0.24, 0.24)):
                        ev(0, a, c1, x, by - up + d_ * E, tag + "\\1c&H000000&\\3c&H000000&\\blur%.1f" % (bl_ * E) + wide, word, min(1.0, a_ * sw), fin or 6, anim=run)
                ev(2, a, c1, x, by - up + 0.018 * E, tag + col(dark(cloth, 0.45), True) + wide, word, 1.0, fin or 5, anim=run)
                ev(3, a, c1, x, by - up, tag + col(cloth, True) + wide, word, 1.0, fin or 5, anim=run)
                light, deep = blend(text_, [255] * 3, 0.26), dark(text_, 0.90)
                glow = lambda px, c: max(0.0, math.sin(px * 1.9 - c / 100.0 * 2.2) - 0.35) / 0.65 if move else 0.0
                if heavy or not all(_outline(base_f, ch) for ch in word):      # another font: threads laid over the word
                    ev(5, C(0.12) if move else a, c1, x, by - up, tag + col(deep), word, 1.0, fin or 25)
                    bars, px = [], x - 1.0 * E
                    while px < x + wd + 0.2 * E:
                        bars.append("m %s %s l %s %s %s %s %s %s" % tuple(e8(v) for v in (px, by + 0.4 * E, px + 0.95 * E, by - 1.1 * E, px + 0.966 * E, by - 1.1 * E, px + 0.016 * E, by + 0.4 * E)))
                        px += 0.032 * E
                    ev(6, C(0.12) if move else a, c1, x, by - up, tag + col(light) + "\\clip(4,%s)" % " ".join(bars), word, 1.0, fin or 25)
                else:
                    hems, sewn, at, spots = {}, {}, 0.0, []
                    for ch in word:
                        spots.append((ch, at / E))
                        at += unit_w(ch, base_f, z)

                    def thread(xa, ya, xb, yb, w_, part=1.0):
                        dx, dy = xb - xa, yb - ya
                        d = math.hypot(dx, dy) or 1.0
                        nx, ny, ex, ey = -dy / d * w_ / 2, dx / d * w_ / 2, dx / d * w_ * 0.45, dy / d * w_ * 0.45
                        xb, yb = xa + dx * part, ya + dy * part
                        return "m %s %s l %s %s %s %s %s %s %s %s %s %s" % tuple(e8(v * E) for v in (xa - ex, ya - ey, xa + nx, ya + ny, xb + nx, yb + ny, xb + ex, yb + ey, xb - nx, yb - ny, xa - nx, ya - ny))
                    for k, (ch, dx) in enumerate(spots):
                        near = [(_outline(base_f, c_), d_) for c_, d_ in spots[max(0, k - 1):k] + spots[k + 1:k + 2]]
                        for xa, ya, xb, yb in _hem(base_f, ch):
                            if all(_far((xa + xb) / 2 + dx - d_, (ya + yb) / 2, r_) > 0.040 for r_, d_ in near):
                                hems.setdefault(int((dx + xa) / (wd / E) * 5), []).append(thread(xa + dx, ya, xb + dx, yb, 0.013))
                        for n_, (xa, ya, xb, yb) in enumerate(_threads(base_f, ch)):
                            sewn.setdefault((max(0, int((dx + min(xa, xb)) / (wd / E) * 14)), n_ % 3 == 0), []).append((xa + dx, ya, xb + dx, yb))
                    for q, ds in sorted(hems.items()):
                        ev(4, C(0.10 + 0.045 * max(0, q)) if move else a, c1, x, by, col(blend(cloth, [255] * 3, 0.62)), "{\\p4}" + " ".join(ds), 0.92, fin or 5)
                    ev(4, C(0.16) if move else a, c1, x, by - up + 0.010 * E, tag + col(dark(cloth, 0.45)) + "\\blur1", word, 0.8, fin or 25)
                    for (q, low), ts in sorted(sewn.items()):
                        t_ = C(0.12 + 0.30 * q / 14.0) if move else a
                        if move:
                            ev(6, t_, t_ + 4, x, by, col(deep if low else text_), "{\\p4}" + " ".join(thread(*(v + (0.0235, 0.5))) for v in ts))
                            t_ += 4
                        px, tone = (q + 0.5) / 14.0 * wd / E, lambda c: deep if low else blend(text_, light, glow(px, c))
                        shine, c = "", int(round(t_))
                        while move and not low and c < c1:
                            if hexa(tone(c)) != hexa(tone(c + 24)):
                                shine += "\\t(%d,%d,%s)" % ((c - t_) * 10, (c + 24 - t_) * 10, col(tone(c + 24)))
                            c += 24
                        ev(6 if low else 7, t_, c1, x, by, col(tone(t_)), "{\\p4}" + " ".join(thread(*(v + (0.0235,))) for v in ts), 1.0, fin, anim=shine)

            elif kind == "stretch":
                M_, h_ = -0.34, 0.07                       # the middle of a letter is the rubber: what is above it goes up, what is below stands
                ya, yb = int(round(by + (M_ - h_) * E)), int(round(by + (M_ + h_) * E))
                heat = lambda v: col(blend(text_, extra, min(1.0, abs(v) * 1.6)))

                def pulled(u, ux, keys):
                    """The letter through [(hundredths, how far the top is up, in em), ...]."""
                    for (ca, va), (cb, vb) in zip(keys, keys[1:]):
                        if min(c1, int(round(cb))) <= max(c0, int(round(ca))):
                            continue
                        first_ = 3 if ca == keys[0][0] and keys[0][1] < 0 else 0
                        d_, warm = (cb - ca) * 10, heat(vb) if heat(va) != heat(vb) else ""
                        (ka, pa, ta), (kb, pb, tb) = [((yb - ya + v * E) / (yb - ya), yb - (yb - (by - up)) * (yb - ya + v * E) / (yb - ya), ya - v * E) for v in (va, vb)]
                        ev(5, ca, cb, ux, by - up, tag + heat(va) + yc(yb, height), u, 1.0, first_, anim="\\t(0,%d,%s)" % (d_, warm) if warm else "")
                        ev(7, ca, cb, ux, pa, tag + heat(va) + "\\fscy%s" % num(100 * ka) + yc(int(round(ta)), yb), u, 1.0, first_, to=(ux, pb), anim="\\t(0,%d,%s\\fscy%s%s)" % (d_, warm, num(100 * kb), yc(int(round(tb)), yb)))
                        ev(6, ca, cb, ux, by - up - va * E, tag + heat(va) + yc(0, int(round(ta))), u, 1.0, first_, to=(ux, by - up - vb * E), anim="\\t(0,%d,%s%s)" % (d_, warm, yc(0, int(round(tb)))))      # (the colour first: libass ends a \t at the clip's bracket)
                soft(C(0.16) if move else C(0), x, word, fin or 18)
                for j, (u, ux, uw) in enumerate(us):
                    if not move:
                        ev(5, C(0), c1, ux, by - up, tag + col(text_), u, 1.0, fin)
                        continue
                    q0 = min(0.04, 0.24 / many) * j
                    keys = [(int(round(C(q0 + q))), v) for q, v in ((0, -0.10), (0.04, 0.95), (0.08, 0.78), (0.14, 0.18), (0.20, -0.10), (0.29, -0.05), (0.42, 0.0))]
                    pulled(u, ux, keys)
                    calm, n_ = keys[-1][0], 0
                    while True:                            # now and then the pull runs through the line
                        mid_ = c0 + int(round(100 * (0.35 + 1.9 * n_ + ux / E * 0.075) / 1.05))
                        n_ += 1
                        if mid_ + 24 > fade0 - 4:
                            break
                        if mid_ - 24 < calm:
                            continue
                        ev(5, calm, mid_ - 24, ux, by - up, tag + col(text_), u)
                        pulled(u, ux, [(mid_ + d_, v) for d_, v in ((-24, 0.0), (-14, 0.07), (-6, 0.21), (0, 0.26), (6, 0.21), (14, 0.07), (24, 0.0))])
                        calm = mid_ + 24
                    ev(5, calm, c1, ux, by - up, tag + col(text_), u)

            elif kind == "filament":
                cold, warm_ = (dark(extra, 0.18), dark(extra, 0.66)) if o["color"] else (rgb("#2A1206"), rgb("#C25A0C"))
                rim_, off_ = blend(extra, [255] * 3, 0.60), dark(blend(text_, extra, 0.5), 0.45)
                steps = [(0.10, 1.0), (0.15, 0.15), (0.19, 0.9), (0.23, 0.35), (0.27, 0.6), (0.38, 1.0)]      # it catches, stutters, and burns
                soft(C(0.04) if move else C(0), x, word, fin or 16)         # (one shadow for the word: twice as quick as one for each letter)
                for j, (u, ux, uw) in enumerate(us):
                    q0 = min(0.03, 0.20 / many) * j if move else 0.0
                    a = int(round(C(q0)))
                    at_ = [(max(1, int(round(C(q0 + q) - a)) * 10), v) for q, v in steps] if move else []
                    lit = lambda one, zero: "".join("\\t(%d,%d,%s)" % (t_ if v < 1 or k == 0 else at_[k - 1][0] + 10, t_ + 1 if v < 1 or k == 0 else t_, col(blend(zero, one, v), True)) for k, (t_, v) in enumerate(at_))
                    show = lambda c, one, zero: tag + col(zero if move else one, True) if c else col(zero if move else one, True)
                    glow = ""
                    if move:                               # the light is off, stutters with the wire, then breathes a little
                        glow = "\\alpha&HFF&" + "".join("\\t(%d,%d,\\alpha%s)" % (t_ if v < 1 or k == 0 else at_[k - 1][0] + 10, t_ + 1 if v < 1 or k == 0 else t_, al(0.95 * v)) for k, (t_, v) in enumerate(at_))
                        q, n_ = at_[-1][0], 0
                        while a + (q + 700) / 10 < fade0:
                            glow += "\\t(%d,%d,\\alpha%s)" % (q, q + 700, al(0.95 if n_ % 2 else 0.70 + 0.05 * (j % 3)))
                            q, n_ = q + 700, n_ + 1
                    wires = [_wire(base_f, ch) if not heavy else None for ch in u]
                    if all(wires):
                        ev(2, a, c1, ux, by - up, show(1, rim_, dark(rim_, 0.55)) + "\\bord%.2f" % (0.020 * E), u, 1.0, fin or 6, anim=lit(rim_, dark(rim_, 0.55)))
                        ev(3, a, c1, ux, by - up, show(1, warm_, cold) + "\\bord%.2f" % (0.008 * E), u, 1.0, fin or 6, anim=lit(warm_, cold))
                        ds, dx = [], 0.0
                        for ch, w_ in zip(u, wires):
                            ds += ["m " + " l ".join("%s %s" % (e8((px + dx) * E), e8(py * E)) for px, py in c_) for c_ in w_]
                            dx += unit_w(ch, base_f, z) / E
                        ds = "{\\p4}" + " ".join(ds)
                        ev(4, a, c1, ux, by, col(extra, True) + "\\bord%.2f\\blur%.1f" % (0.040 * E, 0.020 * E), ds, 0.95, 0 if move else fin, mid=glow)
                        ev(6, a, c1, ux, by, show(0, text_, off_) + "\\blur0.6", ds, 1.0, fin or 6, anim=lit(text_, off_))
                    else:                                  # another font: the letter itself is the wire, the glass goes round it
                        ev(2, a, c1, ux, by - up, show(1, rim_, dark(rim_, 0.55)) + "\\bord%.2f" % (0.056 * E), u, 1.0, fin or 6, anim=lit(rim_, dark(rim_, 0.55)))
                        ev(3, a, c1, ux, by - up, show(1, warm_, cold) + "\\bord%.2f" % (0.042 * E), u, 1.0, fin or 6, anim=lit(warm_, cold))
                        ev(4, a, c1, ux, by - up, tag + col(extra, True) + "\\bord%.2f\\blur%.1f" % (0.014 * E, 0.018 * E), u, 0.95, 0 if move else fin, mid=glow)
                        ev(6, a, c1, ux, by - up, show(1, text_, off_), u, 1.0, fin or 6, anim=lit(text_, off_))

            elif kind == "dunes":
                hills = [blend(extra, text_, 0.62), blend(extra, text_, 0.32), extra, dark(extra, 0.62)] if o["color"] else [rgb(h) for h in ("#FFC98A", "#FF9A5C", "#E8603F", "#B03352")]
                shape = ((0.30, 0.90, 0.05, 1.3), (0.44, 1.25, 0.10, 2.9), (0.58, 1.60, 0.17, 0.4), (0.74, 1.10, 0.27, 4.4))
                a, wide = C(0), wd / E
                soft(a, x, word, fin or 10)
                ev(3, a, c1, x, by - up, tag + col(text_) + "\\3c%s&\\bord%.2f" % (hexa(blend(text_, [255] * 3, 0.5)), 0.015 * E), word, 1.0, fin or 10)
                own = not heavy and all(_outline(base_f, ch) for ch in word)

                def ridge(f_, o_, h0, xa, xb, step=0.10):
                    n_ = max(4, int((xb - xa) / step))
                    return [(px, -0.80 + 0.92 * h0 - 0.10 * (abs(math.sin((px * f_ * 1.9 + o_) * 0.5)) * 2 - 1) + 0.03 * math.sin((px * f_ * 1.9 + o_) * 1.7)) for px in (xa + (xb - xa) * k / n_ for k in range(n_ + 1))]
                if own:
                    cut, at = [], x                        # the word as a window
                    for ch in word:
                        for c_ in _outline(base_f, ch):
                            cut.append("m " + " l ".join("%d %d" % (round((at + px * E) * 2), round((by + py * E) * 2)) for px, py in c_[:-1]))
                        at += unit_w(ch, base_f, z)
                    cut = "\\clip(2,%s)" % " ".join(cut)
                    rise = [(0.0, 1.0), (0.11, 0.26), (0.28, 0.0)] if move else [(0.0, 0.0)]
                    k4 = 0.5523 * 0.17
                    ball = "{\\p4}m %s %s b " % (e8(0.17 * E), 0) + " ".join(e8(v * E) for v in (0.17, k4, k4, 0.17, 0, 0.17, -k4, 0.17, -0.17, k4, -0.17, 0, -0.17, -k4, -k4, -0.17, 0, -0.17, k4, -0.17, 0.17, -k4, 0.17, 0))
                    runs = [(4, blend(extra, text_, 0.18) if o["color"] else rgb("#FF6B4A"), None, 0.02)] + [(5 + k, hills[k], shape[k], 0.04 + 0.05 * k) for k in range(4)]
                    for lay, c_, sh_, wait in runs:
                        speed = sh_[2] * 2.2 / (sh_[1] * 1.9) if sh_ and move else 0.0        # the hills go to the left, the near ones faster
                        b0 = C(wait) if move else a
                        if sh_:
                            far_ = wide + 0.25 + speed * (c1 - b0) / 100.0
                            body = "{\\p4}m %s %s l " % (e8(-0.2 * E), e8(1.5 * E)) + " ".join("%s %s" % (e8(px * E), e8(py * E)) for px, py in ridge(sh_[1], sh_[3], sh_[0], -0.2, far_)) + " %s %s" % (e8(far_ * E), e8(1.5 * E))
                        for k, (q, v) in enumerate(rise):
                            ta = b0 + q * k_ * 100
                            tb = b0 + rise[k + 1][0] * k_ * 100 if k + 1 < len(rise) else c1
                            va, vb = v * 0.95 * E, (rise[k + 1][1] if k + 1 < len(rise) else 0.0) * 0.95 * E
                            if sh_:
                                spot = [(x - speed * E * (t_ - b0) / 100.0, by + v_) for t_, v_ in ((ta, va), (tb, vb))]
                            else:
                                spot = [(x + min(0.34 * wd, 2.2 * E), by - 0.46 * E + v_) for v_ in (va, vb)]
                            ev(lay, ta, tb, spot[0][0], spot[0][1], col(c_) + cut, body if sh_ else ball, 1.0, fin, to=spot[1] if move else None)
                else:                                      # another font: the word in the hills' colours, one through the window of the other
                    c = C(0.06) if move else a
                    while c < c1:
                        d_ = min(c1, c + 10) if move else c1
                        for k in range(4):
                            f_, sp_ = shape[k][1], shape[k][2]
                            up_ = 1 - _ez((0.15, 1.15, 0.3, 1.0), (c - C(0.06)) / 32.0) if move else 0.0
                            pts = ridge(f_, shape[k][3] + (c - a) / 100.0 * sp_ * 2.2 if move else shape[k][3], shape[k][0], -0.1, wide + 0.1, 0.14)
                            win = "m %d %d l " % (round(x - 0.1 * E), round(by + 0.6 * E)) + " ".join("%d %d" % (round(x + px * E), round(by + (py + up_ * 0.95) * E)) for px, py in pts) + " %d %d" % (round(x + (wide + 0.1) * E), round(by + 0.6 * E))
                            ev(5 + k, c, d_, x, by - up, tag + col(hills[k]) + "\\clip(%s)" % win, word, 1.0, fin)
                        c = d_

            elif kind == "collage":
                CREAM, INK_ = rgb("#FFF4DC"), rgb("#17161A")
                pages = [(text_, INK_), (extra, CREAM), (rgb("#0B7A53"), rgb("#FFE9B0")), (rgb("#FFD02E"), INK_), (rgb("#2F8CF0"), [255] * 3), (text_, extra)]
                if o["color"] or o["text"]:                # the editor's colours: every letter still stands clear of its page
                    pages = [(pg, CREAM if _dark(hexa(pg)) else INK_) for pg, _c in pages]
                h_ = sum(map(ord, word))
                zk = 0.95
                small = tag.replace("\\fs" + _fs_num(z), "\\fs" + _fs_num(z * zk), 1)
                for j, (u, ux, uw) in enumerate(us):
                    rnd = random.Random(h_ * 31 + j * 7 + ord(u[0]))
                    page, letter = pages[(h_ + (0, 3, 1, 4, 2, 5)[j % 6] + j // 6) % 6]
                    half, cx = uw / E / 2.0 + 0.072, ux + uw / 2.0
                    top_, low_, jt = -0.57 - rnd.random() * 0.07, 0.53 + rnd.random() * 0.06, lambda f_=1.0: rnd.uniform(-0.028, 0.028) * f_
                    pts = [(-half + jt(), top_ + jt()), (0, top_ + jt(0.5)), (half + jt(), top_ + jt()), (half + jt(0.6), 0), (half + jt(), low_ + jt()), (0, low_ + jt(0.5)), (-half + jt(), low_ + jt()), (-half + jt(0.6), 0)]
                    turn, cy_ = rnd.uniform(1.6, 4.6) * (1 if j % 2 else -1), by + (-0.36 + rnd.uniform(-0.035, 0.035)) * E
                    cs, sn = (1.0, 0.0) if move else (math.cos(math.radians(turn)), math.sin(math.radians(turn)))      # without movement the page is drawn as it lies
                    paper = "{\\p4}m " + " l ".join("%s %s" % (e8((px * cs + py * sn) * E), e8((py * cs - px * sn) * E)) for px, py in pts)
                    lay = 2 if j % 2 == 0 else 5
                    q0 = min(0.06, 0.34 / many) * j if move else 0.0
                    a = int(round(C(q0)))
                    lie = "\\frz%s" % num(turn) if move else ""
                    if sw > 0:
                        for sl, d_, bl_, a_ in ((lay - 1, 0.045, 0.05, 0.42), (0, 0.03, 0.22, 0.20)):
                            ev(sl, C(q0 + 0.05) if move else a, c1, cx, cy_ + d_ * E, "\\1c&H000000&\\blur%.1f" % (bl_ * E) + lie, paper, min(1.0, a_ * sw), fin or 12)
                    lw = unit_w(u, base_f, z) - track * z
                    ox, oy = -lw / 2.0 * zk, (-up + 0.36 * E) * zk
                    if not move:
                        ev(lay, a, c1, cx, cy_, col(page), paper, 1.0, fin)
                        ev(lay + 1, a, c1, cx + ox, cy_ + oy, small + col(letter), u, 1.0, fin)
                        continue
                    keys = [(q, 1.55 - 0.55 * spring(q, 11, 15), turn + (1 - spring(q, 11, 15)) * (16 if j % 2 else -16)) for q in (0, 0.04, 0.08, 0.13, 0.19, 0.26, 0.36)]
                    keys[-1] = (0.36, 1.0, turn)
                    cs_ = [int(round(C(q0 + q))) for q, _k, _t in keys]
                    stir, t_ = "", cs_[-1] + 20            # afterwards the page never lies quite still, as in an animated film made by hand
                    while t_ < fade0:
                        stir += "\\t(%d,%d,\\frz%s)" % ((t_ - cs_[-1]) * 10 - 1, (t_ - cs_[-1]) * 10, num(turn + rnd.uniform(-0.8, 0.8)))
                        t_ += 20
                    run = "".join("\\t(%d,%d,\\fscx%s\\fscy%s\\frz%s)" % ((p_ - a) * 10, (q_ - a) * 10, num(100 * k__[1]), num(100 * k__[1]), num(k__[2])) for p_, q_, k__ in zip(cs_, cs_[1:], keys[1:]) if q_ > p_)
                    ev(lay, a, cs_[-1], cx, cy_, col(page) + "\\fscx155\\fscy155\\frz%s" % num(keys[0][2]), paper, 1.0, 4, anim=run)
                    ev(lay, cs_[-1], c1, cx, cy_, col(page) + lie, paper, 1.0, anim=stir)
                    for p_, q_, ka, kb in zip(cs_, cs_[1:], keys, keys[1:]):
                        spot = []
                        for _q, k__, tn in (ka, kb):
                            th = math.radians(-tn)
                            spot.append((cx + (ox * math.cos(th) - oy * math.sin(th)) * k__, cy_ + (ox * math.sin(th) + oy * math.cos(th)) * k__))
                        ev(lay + 1, p_, q_, spot[0][0], spot[0][1], small + col(letter) + "\\fscx%s\\fscy%s\\frz%s" % (num(100 * ka[1]), num(100 * ka[1]), num(ka[2])), u, 1.0, 4 if p_ == a else 0, to=spot[1],
                           anim="\\t(0,%d,\\fscx%s\\fscy%s\\frz%s)" % ((q_ - p_) * 10, num(100 * kb[1]), num(100 * kb[1]), num(kb[2])))
                    ev(lay + 1, cs_[-1], c1, cx + ox, cy_ + oy, small + col(letter) + "\\org(%s,%s)" % (num(cx), num(cy_)) + lie, u, 1.0, anim=stir)

            elif kind == "eclipse":
                a, lift = C(0), lambda c, a=C(0), k_=k_: (1 - _ez((0.2, 1.25, 0.35, 1.0), (c - a) / (26.0 * k_))) * 0.36 * E if move and c < a + 26 * k_ else 0.0
                disc.append((word, x, wd - track * z, c0 + s_ * 100, a, lift))
                soft(a, x, word, fin or 14)
                keys = [a + q * 100 * k_ for q in (0, 0.03, 0.06, 0.10, 0.15, 0.20, 0.26)] + [c1] if move else [a, c1]
                for k, (p_, q_) in enumerate(zip(keys, keys[1:])):
                    ev(3, p_, q_, x, by - up + lift(p_), tag + col(text_), word, 1.0, (fin or 8 if len(keys) == 2 else 3) if k == 0 and (fin or move) else 0, to=(x, by - up + lift(q_)) if move else None)

            elif kind == "pixel":
                BAY = ((0, 8, 2, 10), (12, 4, 14, 6), (3, 11, 1, 9), (15, 7, 13, 5))
                tone = lambda px, row, s_, ph: ((row + 0.5) * s_ + 0.72) / 0.72 + 0.10 * math.sin(ph - px * 1.6)
                xs = round(x)

                bars = lambda cells, s_: "{\\p4}" + " ".join(rect(a_ * s_ * E, r_ * s_ * E, b_ * s_ * E, (r_ + 1) * s_ * E) for a_, b_, r_ in _joined(cells))
                phases, turn, fine = 6, 48, 0.031
                under = dark(extra, 0.36) if o["color"] else rgb("#0B1B5E")
                drawn = not heavy and all(_outline(base_f, ch) for ch in word)
                soft(C(0.10) if move else C(0), xs, word, fin or 20)
                ev(3, C(0.17) if move else C(0), c1, xs, by - up, tag + col(under) + "\\blur0.8", word, 0.85, fin or 10)

                def shades(cells, s_, begin):
                    """The second ink: which squares have it changes with a slow wave."""
                    sets = {}
                    for i_, row in cells:
                        on = tuple(ph for ph in range(phases if move else 1) if tone(i_ * s_, row, s_, ph * 2 * math.pi / phases) * 16 > BAY[row % 4][i_ % 4] + 0.5)
                        if on:
                            sets.setdefault(on, []).append((i_, row))
                    begin = int(round(begin))
                    for on, some in sorted(sets.items()):
                        flick, was = "", 0 in on
                        first_ = was
                        for k in range(1, int((fade0 - begin) / turn) + 1) if move and len(on) < phases else ():
                            now = k % phases in on
                            if now != was:
                                flick += "\\t(%d,%d,\\alpha%s)" % (k * turn * 10, k * turn * 10 + 1, "&H00&" if now else "&HFF&")
                            was = now
                        if not first_ and not flick:
                            continue
                        mid_ = ("" if first_ else "\\alpha&HFF&") + flick
                        ev(6, begin, c1, xs, by, col(extra), bars(some, s_), 1.0, 0 if move else fin, mid=mid_)
                if drawn:
                    at, all_ = 0.0, []
                    for j, (u, ux, uw) in enumerate(us):
                        for ch in u:
                            shift = int(round(at / E / fine))
                            here_ = [(i_ + shift, row) for i_, row in _squares(base_f, ch, fine)]
                            q0 = min(0.035, 0.22 / many) * j if move else 0.0
                            if move:
                                for k, s_ in enumerate((0.186, 0.124, 0.062)):
                                    cells = _squares(base_f, ch, s_)
                                    lit = [c_ for c_ in cells if tone(at / E + c_[0] * s_, c_[1], s_, 0) * 16 > BAY[c_[1] % 4][c_[0] % 4] + 0.5]
                                    ta, tb = C(q0 + 0.085 * k), C(q0 + 0.085 * (k + 1))
                                    ev(5, ta, tb, xs + at, by, col(text_), bars(cells, s_), 1.0, 6 if k == 0 else 0)
                                    if lit:
                                        ev(6, ta, tb, xs + at, by, col(extra), bars(lit, s_), 1.0, 6 if k == 0 else 0)
                            ev(5, C(q0 + 0.255) if move else C(0), c1, xs, by, col(text_), bars(here_, fine), 1.0, 0 if move else fin)
                            all_.append((C(q0 + 0.255) if move else C(0), here_))
                            at += unit_w(ch, base_f, z)
                    for begin, cells in all_:
                        shades(cells, fine, begin)
                else:                                      # another font: its own letters in the two inks
                    ev(5, C(0), c1, xs, by - up, tag + col(text_), word, 1.0, fin or 15)
                    n_ = int(wd / E / fine) + 2
                    grid = [(i_, row) for row in range(-34, 9) for i_ in range(-1, n_)]
                    grid = [c_ for c_ in grid if tone(c_[0] * fine, c_[1], fine, 0) * 16 > BAY[c_[1] % 4][c_[0] % 4] + 0.5]
                    ds = [rect(xs + a_ * fine * E, by + r_ * fine * E, xs + b_ * fine * E, by + (r_ + 1) * fine * E) for a_, b_, r_ in _joined(grid)]
                    ev(6, C(0), c1, xs, by - up, tag + col(extra) + "\\clip(4,%s)" % " ".join(ds), word, 1.0, fin or 15)

            elif kind == "board":
                ym, gap = int(round(by - 0.36 * E)), max(1.0, 0.010 * E)
                hi, lo = 0.63 * E, 0.63 * E
                TL, TD = extra, dark(extra, 0.745)
                lift, fall = dark(blend(extra, [255] * 3, 0.16), 1.0), dark(extra, 0.52)
                fl = 10 * k_                               # one flap, in hundredths
                for j, (u, ux, uw) in enumerate(us):
                    xa, xb, c_ = -0.062 * E, uw + 0.062 * E, 0.05 * E
                    topd = "m %s %s l %s %s %s %s %s %s %s %s %s %s" % tuple(e8(v) for v in (xa, -hi + c_, xa + c_ * 0.3, -hi + c_ * 0.3, xa + c_, -hi, xb - c_, -hi, xb - c_ * 0.3, -hi + c_ * 0.3, xb, -hi + c_)) + " l %s %s %s %s" % tuple(e8(v) for v in (xb, -gap, xa, -gap))
                    botd = "m %s %s l %s %s" % tuple(e8(v) for v in (xa, gap, xb, gap)) + " l %s %s %s %s %s %s %s %s %s %s %s %s" % tuple(e8(v) for v in (xb, lo - c_, xb - c_ * 0.3, lo - c_ * 0.3, xb - c_, lo, xa + c_, lo, xa + c_ * 0.3, lo - c_ * 0.3, xa, lo - c_))
                    nf = (3 + j % 2 if len(u) == 1 and _family(u, 1) != [u] else 1) if move else 0
                    a = C(0.035 * j) if move else C(0)
                    seq = (_family(u, nf) if nf > 1 else [u] * nf) + [u]
                    f0 = fin or 8
                    if sw > 0:
                        for d_, bl_, a_ in ((0.035, 0.10, 0.32), (0.05, 0.24, 0.20)):
                            ev(0, a, c1, ux, ym + d_ * E, "\\1c&H000000&\\blur%.1f" % (bl_ * E), "{\\p4}" + rect(xa, -hi, xb, lo), min(1.0, a_ * sw), f0)
                    ev(3, a, c1, ux, ym, col(TL), "{\\p4}" + topd, 1.0, f0)
                    ev(3, a, c1, ux, ym, col(TD), "{\\p4}" + botd, 1.0, f0)

                    def half(ch, upper, lay, a_, b_, s0_=1.0, s1_=1.0, fin_=0):
                        """The upper or lower half of a letter, folding round the middle."""
                        cw = unit_w(ch, base_f, z) - track * z
                        sq = min(1.0, (uw + 0.05 * E) / max(1.0, cw))
                        y0, y1 = [ym - (ym - (by - up)) * v for v in (s0_, s1_)]
                        ev(lay, a_, b_, ux + (uw - cw * sq) / 2.0, y0, tag + col(text_) + ("\\fscx%s" % num(100 * sq) if sq < 1 else "") + ("\\fscy%s" % num(100 * s0_) if s0_ != 1 or s1_ != 1 else "")
                           + (yc(int(by - 2 * E), int(ym - gap)) if upper else yc(int(ym + gap + 0.5), int(by + 2 * E))), ch, 1.0, fin_, to=(ux + (uw - cw * sq) / 2.0, y1),
                           anim="\\t(\\fscy%s)" % num(100 * s1_) if s0_ != s1_ else "")

                    def flap(upper, c__, a_, b_, s0_, s1_):
                        ev(6, a_, b_, ux, ym, col(c__) + "\\fscy%s" % num(100 * s0_), "{\\p4}" + (topd if upper else botd), anim="\\t(\\fscy%s)" % num(100 * s1_))
                    for k in range(nf):
                        a_, b_ = a + k * fl, a + (k + 1) * fl
                        m_ = (a_ + b_) / 2.0
                        old, new = seq[k], seq[k + 1]
                        half(new, True, 4, a_, b_ if k + 1 < nf else c1, fin_=f0 if k == 0 else 0)
                        half(old, False, 4, a_, b_, fin_=f0 if k == 0 else 0)
                        flap(True, blend(TL, fall, 0.5), a_, m_, 1.0, 0.02)
                        half(old, True, 7, a_, m_, 1.0, 0.02)
                        flap(False, lift, m_, b_, 0.02, 1.0)
                        half(new, False, 7, m_, b_, 0.02, 1.0)
                    z_ = a + nf * fl
                    if nf == 0:
                        half(u, True, 4, a, c1, fin_=f0)
                    half(u, False, 4, z_, c1, fin_=f0 if nf == 0 else 0)
                    if nf:                                 # the last one lands with a tiny bounce
                        flap(False, blend(TD, lift, 0.6), z_, z_ + 5, 1.0, 0.91)
                        half(u, False, 7, z_, z_ + 5, 1.0, 0.91)
                        flap(False, blend(TD, lift, 0.6), z_ + 5, z_ + 10, 0.91, 1.0)
                        half(u, False, 7, z_ + 5, z_ + 10, 0.91, 1.0)

            elif kind == "punch":
                hi, lo = -1.02 * E, 0.27 * E
                xa = int(round(x - space / 2.0))
                xb = int(round(x + wd + space / 2.0)) + 1 if wi + 1 < len(ws) else int(round(x + wd - track * z + space / 2.0))
                plate = rect(0, hi, xb - xa, lo)
                rings = []
                for u, ux, _uw in us:
                    at = ux
                    for ch in u:
                        f_ = _outline(base_f, ch) if not heavy else None
                        if f_ is None:
                            rings = None
                            break
                        rings += [[(at - xa + a * E, b * E) for a, b in c] for c in f_]
                        at += unit_w(ch, base_f, z)
                    if rings is None:
                        break
                if rings:                                  # the letters run against the strip: they are holes in it
                    turn = lambda c: sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(c, c[1:] + c[:1]))
                    if turn(max(rings, key=lambda c: abs(turn(c)))) > 0:
                        rings = [c[::-1] for c in rings]
                    holes = plate + " " + " ".join("m " + " l ".join(["%s %s" % (e8(c[0][0]), e8(c[0][1])), " ".join("%s %s" % (e8(a), e8(b)) for a, b in c[1:])]) for c in rings)
                else:
                    holes = plate
                cut = C(0.30) if move else C(0)
                if move:
                    keys = [(q, max(0.01, _ez((0.15, 0.8, 0.2, 1.0), q / 0.30))) for q in (0, 0.03, 0.07, 0.12, 0.20, 0.30)]
                    after = max(ws[wi + 1][1] - back, 0.05 * (wi + 1)) - 0.034 if wi + 1 < len(ws) else END      # all out before the next strip starts: no gap between them
                    keys = [(q, 1.0 if t0 + q * k_ >= after and q else u_) for q, u_ in keys]
                    if wi + 1 < len(ws) and 0 < after - t0 < 0.30 * k_:
                        keys = sorted([p for p in keys if abs(t0 + p[0] * k_ - after) > 0.011 or not p[0]] + [((after - t0) / k_, 1.0)])
                    for (qa, ua), (qb, ub) in zip(keys, keys[1:]):
                        ev(6, C(qa), C(qb), xa, by, col(extra) + "\\fscx%s" % num(100 * ua), "{\\p4}" + plate, anim="\\t(\\fscx%s)" % num(100 * ub))
                        if sw > 0:
                            ev(4, C(qa), C(qb), xa, by + 0.035 * E, "\\1c&H000000&\\blur%.1f\\fscx%s" % (0.028 * E, num(100 * ua)), "{\\p4}" + plate, min(1.0, 0.70 * sw), anim="\\t(\\fscx%s)" % num(100 * ub))
                ev(6, cut, c1, xa, by, col(extra), "{\\p4}" + holes, 1.0, fin)
                if sw > 0:                                 # the strip's own shadow, seen through the letters too
                    ev(4, cut, c1, xa, by + 0.035 * E, "\\1c&H000000&\\blur%.1f" % (0.028 * E), "{\\p4}" + holes, min(1.0, 0.70 * sw), fin)
                    ev(0, C(0.10) if move else C(0), c1, xa, by + 0.05 * E, "\\1c&H000000&\\blur%.1f" % (0.22 * E), "{\\p4}" + holes, min(1.0, 0.24 * sw), fin or 20)
                ev(3 if rings else 7, cut, c1, x, by - up, tag + col(text_), word, 0.52 if rings else 0.92, fin)
                if move:
                    for j, (u, ux, uw) in enumerate(us):
                        go, turn_ = 0.32 + 0.04 * j, -9 if j % 2 else 11
                        ev(8, cut, C(go), ux, by - up, tag + col(extra, True) + "\\bord0.8", u)
                        keys = []
                        for f_ in (0, 0.2, 0.4, 0.6, 0.8, 1.0):      # the piece that was cut falls out
                            keys.append((C(go + 0.32 * f_), 1 - 0.25 * f_, 1 - 0.25 * f_, 0, (1.7 * f_ * f_ - 0.10 * math.sin(min(1.0, f_ * 2.2) * math.pi) * (f_ < 0.45)) * E, turn_ * f_, 1 - f_ ** 3))
                        keyed(8, u, ux, uw, tag + "\\1c&H000000&\\blur%.1f" % (0.05 * E), [p[:4] + (p[4] + 0.05 * E, p[5], p[6]) for p in keys], 0.30)
                        keyed(9, u, ux, uw, tag + col(extra), keys)
            x += wd + space

        if disc:                                           # Eclipse: one disc for the line, it rolls from word to word
            cy_, rad = by - 0.36 * E, 0.74 * E
            inner = [255] * 3 if _dark(hexa(extra)) else dark(extra, 0.24) if o["color"] else rgb("#3A0640")
            stop = c1 if after is None else min(c1, int(round(c0 + after * 100)))
            mids = [d_[1] + d_[2] / 2.0 for d_ in disc]

            def ring(cx, cy, v, f_):
                k4 = 0.5523 * v
                pts = [(v, 0), (v, k4), (k4, v), (0, v), (-k4, v), (-v, k4), (-v, 0), (-v, -k4), (-k4, -v), (0, -v), (k4, -v), (v, -k4), (v, 0)]
                pts = ["%d %d" % (round((cx + px) * f_), round((cy + py) * f_)) for px, py in pts]
                return "m " + pts[0] + " b " + " ".join(pts[1:])

            def show(ca, cb, c, cx, cy, v, f_=0):
                if v < 1:
                    return
                if sw > 0:
                    ev(1, ca, cb, cx, cy + 0.02 * E, "\\1c&H000000&\\blur%.1f" % (0.15 * E), "{\\p4}" + ring(0, 0, v, 8), min(1.0, 0.30 * sw), f_)
                ev(4, ca, cb, cx, cy, col(extra), "{\\p4}" + ring(0, 0, v, 8), 1.0, f_)
                for word, wx, ww, _c, a, lift in disc:
                    if a <= c and wx - v < cx < wx + ww + v:
                        ev(5, ca, cb, wx, by - up + lift(c), tag + col(inner) + "\\clip(4,%s)" % ring(cx, cy, v, 8), word, 1.0, f_)
            if not move:
                for k, d_ in enumerate(disc):
                    cb = disc[k + 1][4] if k + 1 < len(disc) else stop
                    show(d_[4], cb, d_[4], mids[k], cy_, rad, fin if k == 0 else 0)
            else:
                begin, trips = disc[0][4], []
                for k in range(1, len(disc)):
                    a_ = max(disc[k][3] - 26, trips[-1][0] + 12 if trips else begin + 6)
                    trips.append((a_, max(12.0, min(36.0, (disc[k + 1][3] - 26 if k + 1 < len(disc) else stop) - a_)), mids[k - 1], mids[k]))
                q = begin
                while q < stop:
                    busy = q < begin + 45 or q > stop - 20 or any(a_ - 5 < q < a_ + d_ for a_, d_, _m, _n in trips)
                    nxt = min(stop, q + (10 / 3.0 if busy else 5.0))
                    m_ = (q + nxt) / 2.0
                    cx, hop = mids[0], 0.0
                    for a_, d_, _m, there in trips:
                        f_ = max(0.0, min(1.0, (m_ - a_) / d_))
                        cx += (there - cx) * _ez((0.5, 0.0, 0.15, 1.0), f_)
                        hop = max(hop, math.sin(f_ * math.pi) * 0.16)
                    v = rad * max(0.0, spring((m_ - begin) / 100.0, 8, 13))
                    if after is not None:                  # the disc of the next line takes over
                        v *= 1 - _ez((0.4, 0.0, 0.8, 0.6), max(0.0, (m_ - stop + 20) / 20.0))
                    show(q, nxt, m_, cx + 0.07 * E * math.sin((m_ - begin) / 100.0 * 1.7), cy_ - hop * E, v)
                    q = nxt

    for g, (s0, e) in zip(groups, _spans(groups)):
        raw = [w[0] for w in g]
        txts = [x.lstrip(EM) for x in raw]
        ends_here = bool(_SENT_END.search(txts[-1]))
        bare = txts[-1].rstrip("\u1361\u1362\u1363\u1364.,")       # a line ends clean: no full stop or comma
        if bare:
            txts[-1] = bare
        n = len(g)
        c0, c1 = int(round(s0 * 100)), int(round(e * 100))
        END = (c1 - c0) / 100.0
        gone = 0.15 if END > 0.55 else 0.0                 # a very short caption just ends
        said = [0.0] + [max(0.0, w[1] - s0) for w in g[1:]]
        done = [max(w[2] - s0, a + 0.2) for w, a in zip(g, said)]
        # every word can be read: the last one is there at least half a second
        for q in range(n - 1, 0, -1):
            said[q] = max(0.07 * q, min(said[q], END - 0.55 - 0.1 * (n - 1 - q)))
        starred = [x.startswith(EM) for x in raw]
        keys = set()
        if kind == "gold":
            k = _key_word(raw)
            letters = len(re.sub(r"[^\w]", "", txts[k]))
            if raw[k].startswith(EM) or _NUM_TOK.match(txts[k]) or (letters >= 3 and txts[k] not in _K_FILLER and (n == 1 or k < n - 1 or not ends_here)):
                keys.add(k)
                if k + 1 < n and _NUM_TOK.match(txts[k]) and _keep_together(txts[k], txts[k + 1]):
                    keys.add(k + 1)
                keys.update(q for q in range(n) if starred[q])
        rows = _kin_rows(raw, [word_w(x, size, q in keys) for q, x in enumerate(txts)], size * gapk, max_w, 2) if two else [list(range(n))]
        z = size * min(1.0, max_w / max(line_w([txts[i] for i in r], size, {q for q, i in enumerate(r) if i in keys}) for r in rows))
        E = z * em
        _x, cy = _tpl_pos(size, width, height, o, 0.26 if portrait else 0.11)
        lh = E * (1.62 if kind == "glide" else 1.36)
        ink_h = z * f1["ink_top"] / float(f1["em"])
        if o.get("y") is None and o["pos"] in ("middle", "top"):
            first = cy + ink_h / 2 - (lh * (len(rows) - 1) / 2 if o["pos"] == "middle" else 0)
        else:
            first = cy + size * 0.26 - lh * (len(rows) - 1)
        # the clock: 30 ms steps, landing exactly on the caption's end
        times = list(range(c0, c1, 3)) + [c1]
        if len(times) > 2 and times[-1] - times[-2] < 2:
            del times[-2]
        T = [(c - c0) / 100.0 for c in times]
        off = [_ez(_EZ_IN, (t - (END - gone)) / gone) if gone else 0.0 for t in T]

        for row, r in enumerate(rows):
            by = first + lh * row
            if kind in _FLAT:
                flat_row([(txts[i], said[i]) for i in r], by, z, c0, c1, gone, said[rows[row + 1][0]] if row + 1 < len(rows) else None)
                continue
            U = []                                         # the letters: word, number in the word, text, number in the row
            for i in r:
                for m, u in enumerate(_units(txts[i])):
                    U.append((i, m, u, len(U)))
            seen = [[] for _u in U]                        # per letter: (x, y, alpha, blur, face)
            ready = {i: None for i in r}                   # the moment a word stands: from there it is one piece
            tint = [[] for _u in U]
            wid = [[] for _u in U]
            cards = []
            space = gapk * z
            if FIXED:      # every word has its place from the start
                x = (width - line_w([txts[i] for i in r], z)) / 2.0
                place, begin, pace = {}, {}, {}
                for i, m, u, q in U:
                    if m == 0 and i != r[0]:
                        x += space
                    place[q] = x
                    x += unit_w(u, base_f, z)
                    begin[i] = max(said[i] - (0.20 if FLOW else 0.12), -0.05)      # what forms needs a moment before the word is said
                    pace[i] = (min(0.045, 0.34 / (m + 1)), 1.0)     # the wait from letter to letter
                for i in r:                                # a short caption: the pen writes faster, the word still stands before it goes
                    lag = pace[i][0]
                    most_ = max(m for j_, m, _u, _q in U if j_ == i) * lag + (0.72 if FLOW else max(0.62, MOVES.get(kind, (0, 0))[1]))
                    pace[i] = (lag, max(0.25, min(1.0, (END - gone - 0.12 - begin[i]) / most_)))
            if kind == "glide":
                stop, x = {}, (width - (line_w([txts[i] for i in r], z) - 0.44 * em * z)) / 2.0
                for i in r:
                    w_ = word_w(txts[i], z)
                    stop[i] = (x, x + w_)
                    x += w_ + space
                pad = E * 0.22
                top_, bot_ = int(round(by - E * 0.90)), int(round(by + E * 0.27))
                row_in = said[r[0]] if row else 0.0
                row_out = said[rows[row + 1][0]] if row + 1 < len(rows) else None
                def card_at(t):
                    l_, r_ = stop[r[0]]
                    for a, b in zip(r, r[1:]):
                        r_ += (stop[b][1] - stop[a][1]) * _ez(_EZ_GLIDE, (t - said[b] + 0.12) / 0.30)
                        l_ += (stop[b][0] - stop[a][0]) * _ez(_EZ_GLIDE, (t - said[b] + 0.07) / 0.36)
                    a_ = _ez(_EZ_OUT, (t - row_in + 0.05) / (0.4 if move else quick))
                    if row_out is not None:
                        a_ *= 1 - _ez(_EZ_SOFT, (t - row_out) / 0.2)
                    return l_ - pad, r_ + pad, a_
            for ti, t in enumerate(T):
                left = 1 - off[ti]
                haze = E * 0.08 * off[ti] if move else 0.0
                if kind == "voice":
                    ws, st = [], []
                    for i, m, u, q in U:
                        lag = 0.03 * m
                        up = _ez(_EZ_SOFT, (t - (said[i] - 0.10 if i else -0.06) - lag) / 0.26)
                        rest = 0.0 if i == n - 1 or starred[i] else _ez(_EZ_SOFT, (t - max(done[i] - 0.04, said[i] + 0.2) - lag) / 0.5)
                        wt = 350 + 450 * up - 220 * rest
                        g_ = _ez(_EZ_OUT, (t + 0.05 - 0.014 * q) / 0.45) if move else _ez(_EZ_SOFT, t / quick)
                        ws.append(swell_w(u, wt, z) if swell else unit_w(u, font, z))
                        st.append((0.64 + 0.36 * up, g_, _VOICE_FAM[int(round(wt / 50.0)) * 50] if swell else font, up * (1 - rest) if not starred[i] else up))
                    total = sum(ws) + space * (len(r) - 1)
                    x = (width - total) / 2.0
                    for (i, m, u, q), w_, (lit, g_, face, hot) in zip(U, ws, st):
                        if m == 0 and i != r[0]:
                            x += space
                        seen[q].append((x, by, lit * g_ * left, (E * 0.10 * (1 - g_) if move else 0.0) + haze, (face, 1.0), None, None))
                        tint[q].append(hot)
                        wid[q].append(w_)
                        x += w_
                elif kind in ("silk", "gold"):
                    open_ = [1.0 if q == 0 else _ez(_EZ_SOFT, (t - said[i] + 0.30) / (0.6 if move else quick)) for q, i in enumerate(r)]
                    wds = [word_w(txts[i], z, i in keys) for i in r]
                    x = (width - sum(a * b for a, b in zip(open_, wds)) - space * sum(open_[1:])) / 2.0
                    still = {i: True for i in r}
                    for i, m, u, q in U:
                        k = i in keys
                        if m == 0 and i != r[0]:
                            x += space
                        at = max(said[i] - 0.10, -0.07) if i else -0.07
                        if row and i == r[0]:
                            at = said[i] - 0.10
                        if not move:
                            g_ = _ez(_EZ_SOFT, (t - said[i]) / quick)
                        elif kind == "silk":
                            g_ = _ez(_EZ_CLEAR, (t - at - 0.034 * m) / 0.5)
                        else:
                            g_ = _ez(_EZ_CLEAR, (t - at - (0.05 if k else 0.012) * m) / (0.6 if k else 0.4))
                        still[i] = still[i] and g_ >= 0.999
                        rise = (0.20 if kind == "silk" else 0.0 if k else 0.10) * E * (1 - g_) if move else 0.0
                        soft = (0.17 if kind == "silk" else 0.20 if k else 0.10) * E * (1 - g_) if move else 0.0
                        face = (key_f, KEYK) if k else (base_f, 1.0)
                        seen[q].append((x, by + rise, min(1.0, g_ * 1.1) * left, soft + haze, face, None, None))
                        wid[q].append(unit_w(u, face[0], z * face[1]))
                        x += wid[q][-1]
                    for i in r:
                        if ready[i] is None and still[i]:
                            ready[i] = ti
                    # a word on its way in never starts outside the picture: the line gives way
                    over = max((seen[q][-1][0] + wid[q][-1] - width * 0.97) * min(1.0, 5 * seen[q][-1][2]) for _i, _m, _u, q in U)
                    if over > 0:
                        for _i, _m, _u, q in U:
                            seen[q][-1] = (seen[q][-1][0] - over,) + seen[q][-1][1:]
                elif FIXED:
                    still = {i: True for i in r}
                    for i, m, u, q in U:
                        lag, k_ = pace[i]
                        if not move:
                            g_ = _ez(_EZ_SOFT, (t - (said[i] if i else 0.0)) / quick)
                        elif kind in ("light", "pearl", "ember"):
                            g_ = _ez(_EZ_CLEAR, (t - begin[i]) / (0.47 if kind == "light" else 0.42))
                        elif kind == "carve":
                            g_ = _ez(_EZ_CLEAR, (t - begin[i] - 0.8 * lag * m) / 0.40)
                        elif kind == "glass":              # the whole line is there from the start
                            g_ = _ez(_EZ_OUT, (t + 0.05 - 0.05 * r.index(i)) / 0.45)
                        elif kind == "crystal":
                            g_ = _ez(_EZ_CLEAR, (t - begin[i] - 0.7 * lag * m) / 0.42)
                        elif kind == "rose":
                            g_ = _ez(_EZ_POUR, (t - begin[i] - 0.8 * lag * m * k_) / (0.62 * k_))
                        elif kind == "mend":
                            g_ = _ez(_EZ_JOIN, (t - begin[i] - 0.7 * lag * m * k_) / (0.46 * k_))
                        elif kind == "lamp":               # the whole line is there from the start
                            g_ = _ez(_EZ_OUT, (t + 0.05) / 0.35)
                        elif kind == "titan":
                            g_ = _ez(_EZ_SOFT, (t - begin[i] - 0.9 * lag * m * k_) / 0.08)
                        elif kind in MOVES and solid_(u):  # (its shadow: there once the letter is)
                            a_, b_ = {"beam": (0.24, 0.20), "jelly": (0.14, 0.12), "stand": (0.16, 0.24), "spin": (0.0, 0.4), "flag": (0.0, 0.25),
                                      "drop": (0.36, 0.24), "rush": (0.24, 0.20), "twist": (0.45, 0.30), "swirl": (0.30, 0.28), "fan": (0.30, 0.30),
                                      "ripple": (0.08, 0.25), "pour": (0.34, 0.26), "orbit": (0.34, 0.28), "brake": (0.26, 0.18), "zip": (0.30, 0.30),
                                      "fold": (0.28, 0.24), "slice": (0.24, 0.18), "reel": (0.30, 0.25), "block": (0.30, 0.20), "swing": (0.10, 0.40)}[kind]
                            g_ = _ez(_EZ_SOFT, (t - max(begin[i] - MOVES[kind][0], -0.03) - (lag * m if kind not in ONE[1:] else 0.0) * k_ - a_ * k_) / (b_ * k_))
                        elif LIT:
                            g_ = _ez(_EZ_CLEAR, (t - begin[i] - 0.8 * lag * m * k_) / (0.36 * k_))
                        elif FLOW:                         # the solid letter under what forms
                            a_, b_ = {"dust": (0.36, 0.34), "mercury": (0.36, 0.20), "mirror": (0.32, 0.20), "frost": (0.22, 0.46), "smoke": (0.16, 0.52)}[kind]
                            g_ = _ez(_EZ_SOFT, (t - begin[i] - (0.8 * lag * m + a_) * k_) / (b_ * k_))
                        else:
                            g_ = _ez(_EZ_SOFT, (t - begin[i] - (lag * m + 0.30) * k_) / (0.30 * k_))
                        still[i] = still[i] and g_ >= 0.999
                        seen[q].append((place[q], by, g_ * left, (E * {"light": 0.12, "pearl": 0.11, "ember": 0.11, "carve": 0.09, "glass": 0.07, "crystal": 0.10, "smoke": 0.15, "satin": 0.06, "aurora": 0.06, "sunrise": 0.06, "moon": 0.05, "amber": 0.05, "garden": 0.06, "prism": 0.05, "lagoon": 0.05, "sapphire": 0.05, "champagne": 0.05, "window": 0.05, "velvet": 0.05, "duo": 0.05, "heat": 0.05, "iris": 0.05, "ink": 0.05, "polar": 0.05, "gloss": 0.05, "beam": 0.0, "jelly": 0.0, "stand": 0.0, "spin": 0.0, "flag": 0.0, "drop": 0.0, "rush": 0.0, "twist": 0.0, "swirl": 0.0, "fan": 0.0, "ripple": 0.0, "pour": 0.0, "orbit": 0.0, "brake": 0.0, "zip": 0.0, "fold": 0.0, "slice": 0.0, "reel": 0.0, "block": 0.0, "swing": 0.0, "lamp": 0.05}.get(kind, 0.0) * (1 - g_) if move else 0.0) + haze, (base_f, 1.0), None, None))
                        wid[q].append(unit_w(u, base_f, z))
                    for i in r:
                        if ready[i] is None and (still[i] or kind in ("light", "pearl", "ember", "glass", "lamp")):
                            ready[i] = ti
                else:
                    l_, r_, a_ = card_at(t)
                    x = 0.0
                    still = {i: True for i in r}
                    for i, m, u, q in U:
                        if m == 0:
                            x = stop[i][0]
                        g_ = _ez(_EZ_OUT, (t - row_in + 0.05 - 0.012 * q) / 0.42) if move else _ez(_EZ_SOFT, (t - row_in) / quick)
                        seen[q].append((x, by, g_ * left, (E * 0.10 * (1 - g_) if move else 0.0) + haze, (font, 1.0), None, None))
                        still[i] = still[i] and g_ >= 0.999
                        wid[q].append(unit_w(u, font, z))
                        x += wid[q][-1]
                    for i in r:
                        if ready[i] is None and still[i]:
                            ready[i] = ti
            # what is drawn: (from, to, letters) - each letter on its own until its word stands, then the word
            last = len(T) - 1
            draws = []
            for i in r:
                word = [q for j_, _m, _u, q in U if j_ == i]
                k0 = last if ready[i] is None or len(word) == 1 else ready[i]
                if k0 > 0:
                    draws += [(i, 0, k0, [q]) for q in word]
                if k0 < last:
                    draws.append((i, k0, last, word))
            if sw > 0:                                     # two soft shadows: one close, one wide and faint (never an edge)
                whole = kind in ("voice", "glide")         # these stand centred: one still wide piece (a big soft picture is what costs time)
                every = [q for _i, _m, _u, q in U]
                parts = [(True, 0, last, every)] if whole else [(True, 0, last, [q for j_, _m, _u, q in U if j_ == i]) for i in r]
                parts += [(False, 0, last, [q for j_, _m, _u, q in U if j_ == i]) for i in r] if whole else [(False, a, b, qs) for _i, a, b, qs in draws]
                for wide, k0, k1, qs in parts:
                    calm = (_VOICE_FAM[600], 1.0) if swell else seen[qs[0]][0][4]
                    deep, blur, dark = (0.045, 0.20, 0.38) if wide else (0.035, 0.11, 0.50)
                    tx, gap = "", ""
                    for q in qs:
                        if tx and U[q][1] == 0:            # the look's own word gap
                            gap = "{\\fsp%.2f}\u00a0{\\fsp%.2f}" % (space - _text_w("\u00a0", calm[0], z, heavy), track * z)
                            tx += gap
                        tx += U[q][2]
                    cw = sum(unit_w(U[q][2], calm[0], z * calm[1]) for q in qs) + space * (tx.count(gap) if gap else 0)
                    sh = []
                    grid = max(1, int(round(E * (0.03 if wide else 0.012))))
                    fog = max(1.0, E * 0.04)
                    for ti in range(k0, k1 + 1):
                        ps = [seen[q][ti] for q in qs]
                        c = sum(p[2] for p in ps) / len(ps)
                        mid = (ps[0][0] + ps[-1][0] + wid[qs[-1]][ti]) / 2.0
                        sh.append((grid * round((mid - cw / 2) / grid), grid * round((sum(p[1] for p in ps) / len(ps) + E * deep * min(2.0, sw)) / grid),
                                   min(1.0, c * c * dark * min(1.6, sw)), E * blur + (0 if wide else fog * round(ps[0][3] / fog)), calm, None, None))
                    _steps(put, 0 if wide else 1, times[k0:k1 + 1], sh, (tx, z, "&H000000", True))
            if kind == "pen" and move:
                for i, m, u, q in U:
                    lag, k_ = pace[i]
                    draw_letter(u, place[q], by, z, begin[i] + lag * m * k_, k_, c0, c1 - int(gone * 100))
            if kind in ("crystal", "rose", "mend"):        # one letter = one thing for its whole life
                for i, m, u, q in U:
                    lag, k_ = pace[i]
                    v, x0, here_ = seen[q], place[q], written(place[q], by, z)
                    since = [t - begin[i] - (0.8 if kind == "rose" else 0.7) * lag * m * (1.0 if kind == "crystal" else k_) for t in T]
                    leave = [1 - o_ for o_ in off]
                    gems = [_gem(base_f, ch) if not heavy else None for ch in u]
                    top, foot = by - E * 0.95, by + E * 0.27
                    if kind != "mend" and not all(gems):
                        polished(here_, [(c, p[2], p[3]) for c, p in zip(times, v)], u, top, foot, by,
                                 lambda f, k: (0.62 + 0.38 * math.cos((f * 1.15 - 0.1 + 0.8 * (1 - _ez(_EZ_CLEAR, since[k] / 1.2))) * math.pi)) * (1.0 if kind == "crystal" else 47.0))
                        continue
                    at_, xs = 0.0, []
                    for ch in u:
                        xs.append(at_ * 8)
                        at_ += unit_w(ch, base_f, z)
                    stand = "\\pos(%s,%s)" % (num(x0), num(by))
                    # 60 ms steps are plenty for a colour (libass blends between them), and once a letter stands it only drifts
                    calm_ = next((k for k in range(len(T)) if since[k] > 1.4), len(T))
                    away_ = next((k for k in range(len(T)) if off[k] > 0), len(T) - 1) - 1
                    some = [k for k in range(len(T)) if k >= away_ or k % (2 if k <= calm_ else 12) == 0]
                    if kind == "crystal":
                        live(5, c0, [(c, p[2], p[3], ramp(TONES, 0.6)) for c, p in zip(times, v)], here_, u)
                        shine = [_ez(_EZ_SOFT, (s_ - 0.10) / 0.3) * l_ * l_ if move else p[2] for s_, l_, p in zip(since, leave, v)]
                        turn = [5.2 * (1 - _ez(_EZ_EVEN, s_ / 1.2)) if move else 0.0 for s_ in since]
                        for k in range(12):
                            ds = " ".join(filter(None, (rings8(gm[0][k], x_, E) for gm, x_ in zip(gems, xs))))
                            if ds:
                                live(6, c0, [(c, a, 0.0, ramp(TONES, 0.62 + 0.42 * (0.55 + 0.45 * (k * 5 % 12) / 11.0) * math.cos(k * math.pi / 6 - turn[j] - (T[j] * 0.55 if move else 0.0)))) for j in some for c, a in ((times[j], shine[j]),)], stand, "{\\p4}" + ds)
                    elif kind == "rose":                   # nothing changes shape: the levels light up from the middle outwards
                        lack = [54.0 * (1 - p[2] / (l_ or 1.0)) if move else 0.0 for p, l_ in zip(v, leave)]
                        come = [(_ez(_EZ_OUT, s_ / 0.18) if move else 1.0) * (l_ if move else p[2]) for s_, l_, p in zip(since, leave, v)]
                        full = next((k for k in range(len(T)) if lack[k] < 0.4), len(T) - 1)
                        for n_, d_ in enumerate(DEEP):
                            ds = " ".join(filter(None, (rings8(gm[1][n_ - 1], x_, E) for gm, x_ in zip(gems, xs)))) if n_ else ""
                            if n_ and not ds:
                                continue
                            run = [(c, a * max(0.0, min(1.0, (d_ - w_) / 7.0 + 1.0)), (E * 0.011 if n_ else 0.0) + p[3] * 0.5, ramp(TONES, max(0.0, d_ - w_)))
                                   for j in some if d_ <= 50 or j <= full for c, a, w_, p in ((times[j], come[j], lack[j], v[j]),)]      # the deepest levels only make the first thin line
                            if len(run) > 1:
                                lift = min(d_, 48) / 48.0 * E
                                live(5 + min(3, n_ // 2), c0, run, here_ if not n_ else "\\pos(%s,%s)" % (num(x0 - lift * 0.014), num(by - lift * 0.017)), u if not n_ else "{\\p4}" + ds)
                    else:
                        whole_ = move and all(gems)
                        if whole_:
                            stop = next((k for k in range(len(T)) if v[k][2] >= 0.995 * leave[k] and since[k] > 0), len(T) - 1)
                            solid_ = [_ez(_EZ_OUT, s_ / (0.22 * k_)) * l_ for s_, l_ in zip(since, leave)]
                            for gm, x_ in zip(gems, xs):
                                for part in gm[2][(q + m) % 2][0]:
                                    away = [E * 0.16 * (1 - p[2] / (l_ or 1.0)) / 100.0 for p, l_ in zip(v, leave)]
                                    glide_(5, c0, [(times[k], x0 + part[0] * away[k], by + part[1] * away[k], solid_[k]) for k in range(max(0, next((k for k in range(len(T)) if since[k] > 0), 0) - 1), stop + 1)], text_, rings8(part[2:], x_, E))
                            if stop < len(T) - 1:
                                live(5, c0, [(c, a, p[3], text_) for c, a, p in list(zip(times, solid_, v))[stop:]], here_, u)
                        else:
                            live(5, c0, [(c, p[2], p[3], text_) for c, p in zip(times, v)], here_, u)
                        run_ = [(s_ / k_ - 0.30) / 0.42 if move else 1.0 for s_ in since]
                        soft_ = [p[3] * 0.7 for p in v]
                        fade_ = [l_ ** 3 if move else p[2] for l_, p in zip(leave, v)]
                        if all(gems):                      # the gold runs along the cracks from their middle outwards
                            for n_, w0 in ((2, 0.40), (1, 0.14), (0, 0.0)):
                                ds = " ".join(filter(None, (rings8(gm[2][(q + m) % 2][1][n_], x_, E) for gm, x_ in zip(gems, xs))))
                                if ds:
                                    run = [(c, _ez(_EZ_SOFT, (r_ - w0) / 0.6) * f_, b_, dark_gold if n_ == 2 else blend([255, 255, 255], extra, min(1.0, max(0.0, r_ * 0.6)))) for c, r_, f_, b_ in zip(times, run_, fade_, soft_)]
                                    if n_ == 0:            # under the wider one from then on
                                        run = run[:next((k for k in range(len(T)) if run_[k] > 0.8), len(T) - 1) + 1]
                                    if len(run) > 1:
                                        live(6 + (n_ < 2) + (n_ < 1), c0, run, stand if n_ == 2 else "\\pos(%s,%s)" % (num(x0 - E * 0.003), num(by - E * 0.003)), "{\\p4}" + ds)
                        else:                              # another font: a fine gold line round the porcelain
                            k = next((k for k in range(len(T)) if run_[k] > 0), len(T) - 1)
                            if k < len(T) - 1:
                                lines.append("Dialogue: 4,%s,%s,S,,0,0,0,,{\\an7%s\\1a&HFF&\\3c%s&\\3a&HFF&\\bord%.2f\\t(0,300,\\3a&H00&)\\t(%d,%d,\\3a%s)}%s" % (
                                    clock(times[k]), clock(c1), here_, hexa(extra), E * 0.016, max(1, (c1 - int(gone * 100) - times[k]) * 10), max(2, (c1 - times[k]) * 10), "&HFF&" if gone else "&H00&", u))
                continue
            if LIT:                                        # soft light inside the letter: blurred shapes cut out by its outline
                stay = c1 - int(gone * 100)
                left0 = place[U[0][3]]
                right0 = max(place[q] + wid[q][-1] for _i, _m, _u, q in U)
                row0 = begin[r[0]]

                def lit(layer, keys, path, soft, cl, ds):
                    """A drawing seen only inside the letters. keys = [(hundredths,
                    alpha, [b, g, r]), ...] on the clock; path = [(hundredths, x, y),
                    ...], straight between its points (one point: it stands)."""
                    there = [k for k, v in enumerate(keys) if v[1] >= 0.01]
                    if not there or not ds:
                        return
                    keys = keys[max(0, there[0] - 1):there[-1] + 2]
                    if len(path) == 1:
                        live(layer, 0, [(c, a, soft, col) for c, a, col in keys], "\\pos(%s,%s)%s" % (num(path[0][1]), num(path[0][2]), cl), "{\\p4}" + ds)
                        return
                    for (ca, xa, ya), (cb, xb, yb) in zip(path, path[1:]):
                        run = [(c, a, soft, col) for c, a, col in keys if ca <= c <= cb]
                        if len(run) < 2 or max(v[1] for v in run) < 0.01:
                            continue
                        while len(run) > 2 and run[1][1] < 0.01:
                            run = run[1:]
                        while len(run) > 2 and run[-2][1] < 0.01:
                            run = run[:-1]
                        at = lambda c: ((c - ca) / float(cb - ca))
                        qa, qb = at(run[0][0]), at(run[-1][0])
                        live(layer, 0, run, "\\move(%s,%s,%s,%s)%s" % (num(xa + (xb - xa) * qa), num(ya + (yb - ya) * qa), num(xa + (xb - xa) * qb), num(ya + (yb - ya) * qb), cl), "{\\p4}" + ds)

                def way(f, eps):
                    """A curve f(seconds) -> (x, y) as few straight pieces on the clock."""
                    pts = [(c,) + f(t) for c, t in zip(times, T)]
                    keep, i_ = [pts[0]], 0
                    while i_ < len(pts) - 1:
                        j_ = i_ + 1
                        while j_ < len(pts) - 1:
                            a, b = pts[i_], pts[j_ + 1]
                            if any(abs(a[d] + (b[d] - a[d]) * (v[0] - a[0]) / float(b[0] - a[0]) - v[d]) > eps for v in pts[i_ + 1:j_ + 1:1 + (j_ - i_) // 12 if kind in MOVES else 1] for d in (1, 2)):
                                break
                            j_ += 1
                        keep.append(pts[j_])
                        i_ = j_
                    return keep

                pts8 = lambda P: "m " + " l ".join(["%d %d" % (round(P[0][0] * 8), round(P[0][1] * 8)), " ".join("%d %d" % (round(x_ * 8), round(y_ * 8)) for x_, y_ in P[1:])])
                ell8 = lambda rx, ry, a=0.0: pts8([(rx * math.cos(c * math.pi / 12) * math.cos(a) - ry * math.sin(c * math.pi / 12) * math.sin(a), rx * math.cos(c * math.pi / 12) * math.sin(a) + ry * math.sin(c * math.pi / 12) * math.cos(a)) for c in range(24)])

                def belt(layer, step, speed, reach, make):
                    """Shapes that pass along the whole line, each word shows its part of them.
                    make(k) -> (y, drawing, softness, alpha, colour)"""
                    span = max(8.4 * E, right0 - left0 + 2.6 * E)
                    many = int(math.ceil(span / (step * E)))
                    pace_ = speed * E if move else 0.0
                    for k in range(many):
                        y_, ds, b_, a_, col = make(k)
                        for lap in range(-1, int(pace_ * END / span) + 1):
                            at_ = lambda t: left0 - 1.2 * E + k * span / many + pace_ * t - (lap + 1) * span
                            on_ = [c for c, t in zip(times, T) if x0 - reach * E < at_(t) < x0 + w_ + reach * E]
                            if len(on_) > 1:
                                a, b = on_[0], on_[-1]
                                lit(layer, [v for v in keys_(a_, col) if a <= v[0] <= b],
                                    [(a, at_((a - c0) / 100.0), y_), (b, at_((b - c0) / 100.0), y_)] if move else [(a, at_(0.0), y_)], E * b_, cl, ds)

                def sway(f, keys):
                    """A small sideways movement f(seconds) as tags, so a drawing sways in ONE
                    line: a turn round a point 40 em below is a shift to the side."""
                    if not move:
                        return ""
                    from_ = keys[max(0, next((k for k, v in enumerate(keys) if v[1] >= 0.01), 0) - 1)][0]
                    pts = [p_ for p_ in way(lambda t: (f(t), 0.0), 0.012 * E)]
                    ang = lambda v: "\\frz%.3f" % -math.degrees(v / (40.0 * E))
                    out = "\\org(%s,%s)" % (num(x0 + w_ / 2.0), num(by + 39.6 * E))
                    first = True
                    for (ca, va, _y), (cb, vb, _z) in zip(pts, pts[1:]):
                        if cb <= from_:
                            continue
                        if first:
                            va = va + (vb - va) * max(0.0, (from_ - ca) / float(cb - ca))
                            ca, first = max(ca, from_), False
                            out += ang(va)
                        out += "\\t(%d,%d,%s)" % ((ca - from_) * 10, (cb - from_) * 10, ang(vb))
                    return out

                def act(keys, *parts):
                    """Movements in ONE line: parts = (tag with a %.3f, f(seconds), exactness)."""
                    from_ = keys[max(0, next((k for k, v in enumerate(keys) if v[1] >= 0.01), 0) - 1)][0]
                    out = ""
                    for tag, f, eps in parts:
                        if not move:
                            out += tag % f(1e3)
                            continue
                        pts, first = way(lambda t: (f(t), 0.0), eps), True
                        for (ca, va, _y), (cb, vb, _z) in zip(pts, pts[1:]):
                            if cb <= from_:
                                continue
                            if first:
                                va, ca, first = va + (vb - va) * max(0.0, (from_ - ca) / float(cb - ca)), max(ca, from_), False
                                out += tag % va
                            out += "\\t(%d,%d,%s)" % ((ca - from_) * 10, (cb - from_) * 10, tag % vb)
                    return out

                def drop(keys, f, *more):
                    """f(seconds) = how far down (em), as a turn round a point 40 em to the left."""
                    if not move:
                        return act(keys, *more)
                    return "\\org(%s,%s)" % (num(x0 + w_ / 2.0 - 40 * E), num(by)) + act(keys, ("\\frz%.3f", lambda t: -math.degrees(f(t) / 40.0), 0.012), *more)

                def blob(rx, ry, ph):
                    """A soft-cornered drop, never a plain circle."""
                    turn = [c * math.pi / 18 for c in range(36)]
                    far = [1 + 0.20 * math.sin(3 * a + ph) + 0.13 * math.sin(5 * a - ph * 1.7) + 0.06 * math.sin(9 * a + ph * 2.3) for a in turn]
                    return pts8([(rx * E * k * math.cos(a), ry * E * k * math.sin(a)) for a, k in zip(turn, far)])

                def bar8(x_, y0_, y1_):
                    return pts8([(-0.3 * E, y0_ * E), (x_, y0_ * E), (x_, y1_ * E), (-0.3 * E, y1_ * E)])

                def cut8(rs, a, b, d):
                    """The part of the rings where a * x + b * y >= d."""
                    out = []
                    for c in rs:
                        got = []
                        for (px, py), (qx, qy) in zip(c, c[1:] + c[:1]):
                            f, g = a * px + b * py - d, a * qx + b * qy - d
                            if f >= 0:
                                got.append((px, py))
                            if (f >= 0) != (g >= 0):
                                got.append((px + (qx - px) * f / (f - g), py + (qy - py) * f / (f - g)))
                        if len(got) > 2:
                            out.append(got)
                    return out

                em8 = lambda rs: " ".join(pts8([(a * E, b * E) for a, b in c]) for c in rs)

                def fewer(c, eps=0.0035):
                    """A ring with only the points its shape needs."""
                    c, keep, i_ = c + c[:1], [c[0]], 0
                    while i_ < len(c) - 1:
                        j_ = i_ + 1
                        while j_ < len(c) - 1:
                            (ax, ay), (bx, by_) = c[i_], c[j_ + 1]
                            d_ = math.hypot(bx - ax, by_ - ay)
                            if d_ < 1e-9 or any(abs((bx - ax) * (py - ay) - (by_ - ay) * (px - ax)) > eps * d_ for px, py in c[i_ + 1:j_ + 1]):
                                break
                            j_ += 1
                        keep.append(c[j_])
                        i_ = j_
                    return keep[:-1]

                def swept(rs, f, g):
                    """The sides of a solid letter: its outline swept from f(x, y) to g(x, y) (pixels)."""
                    out = []

                    def strip(near, far, turn):            # neighbours that face the same way are one piece
                        if len(near) > 1:
                            P = near + far[::-1]
                            out.append(pts8(P if turn > 0 else P[::-1]))
                    for c in rs:
                        near, far = [f(*v) for v in c], [g(*v) for v in c]
                        a_, b_, was = [near[-1]], [far[-1]], 0
                        for k in range(len(c)):
                            four = [near[k - 1], near[k], far[k], far[k - 1]]
                            turn = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(four, four[1:] + four[:1]))
                            turn = 0 if abs(turn) <= 0.5 else 1 if turn > 0 else -1
                            if turn != was:
                                if was:
                                    strip(a_, b_, was)
                                a_, b_, was = [near[k - 1]], [far[k - 1]], turn
                            a_.append(near[k])
                            b_.append(far[k])
                        if was:
                            strip(a_, b_, was)
                    return " ".join(out)

                def knots(*sigs):
                    """The moments that matter: between them every signal is a straight line (to 0.008)."""
                    keep, i_, n_ = [0], 0, len(T)
                    while i_ < n_ - 1:
                        j_ = i_ + 1
                        while j_ < n_ - 1 and all(abs(f[i_] + (f[j_ + 1] - f[i_]) * (k - i_) / float(j_ + 1 - i_) - f[k]) < 0.008
                                                  for f in sigs for k in {i_ + 1, (i_ + j_ + 1) // 2, i_ + (j_ + 1 - i_) // 4, j_}):
                            j_ += 1
                        keep.append(j_)
                        i_ = j_
                    return keep

                def split(c, most):
                    """A ring with no side longer than most."""
                    out = []
                    for (ax, ay), (bx, by_) in zip(c, c[1:] + c[:1]):
                        n_ = max(1, int(math.ceil(math.hypot(bx - ax, by_ - ay) / most)))
                        out += [(ax + (bx - ax) * k / n_, ay + (by_ - ay) * k / n_) for k in range(n_)]
                    return out

                def creased(c, step, from_):
                    """A ring with a point wherever it crosses a fold."""
                    out = []
                    for (ax, ay), (bx, by_) in zip(c, c[1:] + c[:1]):
                        a, b = (ax + from_) / step, (bx + from_) / step
                        out.append((ax, ay))
                        for v in sorted(range(int(math.floor(min(a, b))) + 1, int(math.ceil(max(a, b)))), reverse=a > b):
                            out.append((ax + (bx - ax) * (v - a) / (b - a), ay + (by_ - ay) * (v - a) / (b - a)))
                    return out

                def morph(u, rs):
                    """A letter as beads: [(edge, the bead's edge point by point, how far out 0-1, [(hole, its middle), ...]), ...]."""
                    if u in beads:
                        return beads[u]
                    area = lambda c: sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(c, c[1:] + c[:1])) / 2.0
                    main = max(rs, key=lambda c: abs(area(c)))
                    way_ = area(main) > 0
                    outer = [split(c, 0.07) for c in rs if (area(c) > 0) == way_]
                    out = [[c, None, None, []] for c in outer]
                    for h in rs:
                        if (area(h) > 0) == way_:
                            continue
                        hx, hy = sum(p_[0] for p_ in h) / len(h), sum(p_[1] for p_ in h) / len(h)
                        for o in out:                      # (the part it lies in)
                            inside = False
                            for (ax, ay), (bx, by_) in zip(o[0], o[0][1:] + o[0][:1]):
                                if (ay > h[0][1]) != (by_ > h[0][1]) and h[0][0] < (bx - ax) * (h[0][1] - ay) / (by_ - ay) + ax:
                                    inside = not inside
                            if inside:
                                o[3].append((h, (hx, hy)))
                                break
                    for o in out:
                        c, A2 = o[0], area(o[0]) or 1e-6
                        cx = sum((a[0] + b[0]) * (a[0] * b[1] - b[0] * a[1]) for a, b in zip(c, c[1:] + c[:1])) / 6.0 / A2
                        cy = sum((a[1] + b[1]) * (a[0] * b[1] - b[0] * a[1]) for a, b in zip(c, c[1:] + c[:1])) / 6.0 / A2
                        size_ = math.sqrt(abs(A2) / math.pi) * 1.08
                        run, all_ = [0.0], 0.0
                        for a, b in zip(c, c[1:] + c[:1]):
                            all_ += math.hypot(b[0] - a[0], b[1] - a[1])
                            run.append(all_)
                        ring_ = lambda w: [(cx + size_ * math.cos((1 if A2 > 0 else -1) * 2 * math.pi * f / all_ + w), cy + size_ * math.sin((1 if A2 > 0 else -1) * 2 * math.pi * f / all_ + w)) for f in run[:-1]]
                        o[1] = min((ring_(k * math.pi / 18) for k in range(36)), key=lambda q_: sum((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 for a, b in zip(q_, c)))
                        far = [math.hypot(a[0] - cx, a[1] - cy) for a in c]
                        o[2] = [f / max(far) for f in far]
                    beads[u] = out
                    return out

                def moving(u, x_, wide_, i, m, v):
                    """One letter of a look in MOVES, from its first frame to its last."""
                    lag, k_ = pace[i]
                    begun = max(begin[i] - MOVES[kind][0], -0.03) + (lag * m if kind not in ONE else 0.0) * k_
                    s_ = [(t - begun) / k_ if move else 9.0 for t in T]
                    hw, mid = wide_ / E / 2.0, {"beam": -0.35, "swirl": -0.35, "rush": 0.07}.get(kind, 0.0)
                    xc, yc = x_ + wide_ / 2.0, by + mid * E
                    if kind == "rush":                     # it grows out of a point between its place and the middle of the picture
                        hw += (width / 2.0 - xc) / 2.0 / E
                        xc = (xc + width / 2.0) / 2.0
                    rs, hi, lo, at_ = [], [], [], 0.0
                    for ch in u:
                        put_ = lambda c: [(a + at_ / E - hw, b - mid) for a, b in c]
                        rs += [put_(c[:-1] if c[0] == c[-1] else c) for c in _outline(base_f, ch)]
                        for way_, sides in facet_(ch)[1]:
                            to = math.cos(way_ * 2 * math.pi - math.radians(55))
                            if abs(to) > 0.25:
                                (lo if to > 0 else hi).extend(put_(c) for c in sides)
                        at_ += unit_w(ch, base_f, z)
                    out_ = [p_[2] for p_ in v] if not move else [_ez(_EZ_CLEAR, a / 0.12) * (1 - o_) for a, o_ in zip(s_, off)]
                    parts = []
                    if kind == "beam":
                        grow = lambda t: _ez((0.55, 0.0, 0.1, 1.0), (t - begun) / k_ / 0.42)
                        parts = [("\\fscx%.1f", lambda t: 5 + 95 * grow(t), 0.8), ("\\fscy%.1f", lambda t: 100 + 700 * max(0.0, 1 - grow(t)) ** 1.6, 1.5)]
                    elif kind == "jelly":
                        def wob(t):
                            a = (t - begun) / k_
                            if a < 0.2:
                                a = max(0.0, a)
                                return 0.75 * (1 - (a / 0.2) ** 2), 1 + 0.22 * a / 0.2, 0.0
                            a -= 0.2
                            o = math.exp(-a * 4.6) * max(0.0, 1 - a / 1.2)
                            return 0.0, 1 - 0.42 * o * math.cos(a * 17) * (1 - 0.15 * math.exp(-a * 30)) * min(1.0, 0.2 + a / 0.03), 0.20 * o * math.sin(a * 14 + m) * min(1.0, a / 0.05)
                        parts = [("\\frz%.3f", lambda t: math.degrees(wob(t)[0] / 40.0), 0.012), ("\\fscx%.1f", lambda t: 100 / wob(t)[1] ** 0.75, 0.9), ("\\fscy%.1f", lambda t: 100 * wob(t)[1], 0.9), ("\\fax%.3f", lambda t: -wob(t)[2], 0.008)]
                    elif kind == "stand":
                        def lean(t):
                            a = (t - begun) / k_
                            return (1 - _ez((0.35, 0.0, 0.55, 1.0), a / 0.36)) * 1.30 if a < 0.36 else -0.30 * math.exp(-(a - 0.36) * 6) * math.sin((a - 0.36) * 13) * max(0.0, 1 - (a - 0.36) / 0.9)
                        parts = [("\\frx%.2f", lambda t: math.degrees(lean(t)), 0.8)]
                    elif kind == "spin":
                        def turned(t):
                            a = max(0.0, (t - begun) / k_)
                            return -(1 - _ez((0.15, 0.7, 0.2, 1.0), a / 0.72)) * math.pi * 1.08 + 0.26 * math.exp(-a * 2.4) * math.sin(a * 8) * min(1.0, a / 0.4) * max(0.0, 1 - a / 1.35)
                        parts = [("\\fry%.2f", lambda t: math.degrees(turned(t)), 0.8)]
                    elif kind == "flag":
                        blow = lambda t: 0.030 + 0.22 * math.exp(-max(0.0, (t - begun) / k_) * 2.9)
                        at_x = (xc - left0) / E * 2.5
                        parts = [("\\frz%.3f", lambda t: -math.degrees(blow(t) * math.sin(at_x - t * 5.2) / 40.0), 0.004), ("\\fay%.3f", lambda t: blow(t) * 2.5 * math.cos(at_x - t * 5.2), 0.008)]
                    made, clocks = {}, times

                    def piece(layer, a_, cols, ds, soft=0.0):
                        """alphas and colours on the clock (one colour: it stays)"""
                        if not ds:
                            return
                        run = [(c, a, b_, k) for c, a, b_, k in zip(clocks, a_, soft if isinstance(soft, list) else [soft] * len(clocks), cols if isinstance(cols[0], (list, tuple)) else [cols] * len(clocks))]
                        first = max(0, next((k for k, a in enumerate(run) if a[1] >= 0.01), 0) - 1)
                        if first not in made:
                            made[first] = ("\\org(%s,%s)" % (num(xc - 40 * E), num(yc)) if kind in ("jelly", "flag") else "\\org(%s,%s)" % (num(xc), num(yc + 400 * E)) if kind == "brake" else "") + act(run, *parts) if move else ""
                        live(layer, 0, run, "\\pos(%s,%s)%s" % (num(xc), num(yc), made[first]), "{\\p4}" + ds)

                    if kind == "flag":                     # folds of silk: slanted strips, each one takes the colour of the fold that passes
                        fold = lambda f, c_, w: math.exp(-((((f - c_ + math.pi) % (2 * math.pi)) - math.pi) / w) ** 2)
                        far = [a + 0.18 * b for c in rs for a, b in c]
                        n_ = max(1, int(math.ceil((max(far) - min(far)) / 0.075)))
                        ks = sorted(set(knots(out_)) | set(range(0, len(T), 2)))      # (the folds pass slowly: every second step is enough)
                        clocks, out_, tk = [times[k] for k in ks], [out_[k] for k in ks], [T[k] for k in ks]
                        for k in range(n_):
                            d_ = min(far) + (max(far) - min(far)) * k / n_
                            strip = cut8(rs, 1.0, 0.18, d_) if k else rs
                            if k < n_ - 1:
                                strip = cut8(strip, -1.0, -0.18, -(d_ + (max(far) - min(far)) / n_ + 0.75 / E))
                            f_ = [((d_ + 0.037) * 2.5 + (xc - left0) / E * 2.5 - (t if move else 0.4) * 5.2) for t in tk]
                            piece(5, out_, [blend(blend(blend(text_, TONES[0][1], fold(f, 1.55, 0.85)), [c * k for c, k in zip(extra, (0.47, 0.64, 1.0))], 0.95 * fold(f, 4.45, 1.35)), blend(extra, [255] * 3, fold(f, 4.6, 0.4)), 0.95 * fold(f, 4.55, 0.75)) for f in f_], em8(strip))
                        piece(8, [a * 0.9 for a in out_], blend(extra, [255] * 3, 0.6), em8(hi), E * 0.004)
                        piece(8, [a * 0.45 for a in out_], shade_((0.65, 0.10, 0.37)), em8(lo), E * 0.006)
                        return
                    if kind in BENDS:
                        ENDS = {"drop": (-0.62, -0.14), "twist": (-0.60, -0.12), "fan": (-0.54, -0.12), "ripple": (-0.58, -0.14), "pour": (-0.58, -0.14), "orbit": (-0.58, -0.14), "zip": (-0.58, -0.14),
                                "slice": (-0.60, 9.0), "reel": (-0.60, -0.16), "block": (-0.58, -0.12), "swing": (-0.58, -0.16)}
                        CREASE = -0.364

                        def face(y_):
                            if kind == "rush":
                                return blend(blend([255] * 3, extra, 0.92 * math.exp(-((y_ + 0.29) / 0.105) ** 2)), blend(extra, [255] * 3, 0.42), 0.9 * _ez(_EZ_SOFT, (y_ + 0.12) / 0.16))
                            if kind == "brake":            # car paint: the sky, the dark ground, a warm lower edge
                                return blend(blend(text_, extra, _ez(_EZ_SOFT, (-0.46 - y_) / 0.28)), TONES[0][1], 0.95 * _ez(_EZ_SOFT, (y_ + 0.46) / 0.08) * (1 - _ez(_EZ_SOFT, (y_ + 0.25) / 0.12)))
                            if kind == "fold":             # two halves of a sheet, darker at the crease
                                if y_ < CREASE - 0.005:
                                    return blend(extra, [255] * 3, 0.70 * _ez(_EZ_SOFT, (-0.44 - y_) / 0.36))
                                return blend(blend(text_, shade_((0.0, 0.68, 0.88)), _ez(_EZ_SOFT, (CREASE + 0.16 - y_) / 0.16)), TONES[0][1], _ez(_EZ_SOFT, (y_ + 0.22) / 0.40))
                            top_, bot_ = ENDS.get(kind, (-9.0, 9.0))
                            return blend(blend(text_, TONES[2][1], _ez(_EZ_SOFT, (top_ + 0.18 - y_) / 0.36)), TONES[0][1], _ez(_EZ_SOFT, (y_ - bot_ + 0.17) / 0.34))

                        def levels(near, face=face):
                            """The face from top to bottom: [(from, to, colour), ...]."""
                            got = []
                            for k in range(38):
                                y_ = -0.86 + 0.031 * k
                                if not got or max(abs(a - c) for a, c in zip(got[-1][1], face(y_))) >= near:
                                    got.append((y_, face(y_)))
                            return [(y_ if k else -9.0, got[k + 1][0] if k + 1 < len(got) else 9.0, c) for k, (y_, c) in enumerate(got)]

                        def slab(c, a, b):
                            c = cut8(c, 0.0, 1.0, a - mid) if a > -9 else c
                            return cut8(c, 0.0, -1.0, mid - b - 0.75 / E) if b < 9 else c

                        land_ = MOVES[kind][1]
                        first_ = min(next((k for k, a in enumerate(s_) if a >= land_), len(T)), max(0, len(T) - 2)) if move and kind not in ("rush", "brake") else 0

                        def shot(k, ds, col, a, soft=0.0, dy=0.0, only="", layer=4, fine_=3):
                            """One step of the letter while it forms (quarters of a pixel)."""
                            if ds and a >= 0.01:
                                lines.append("Dialogue: %d,%s,%s,S,,0,0,0,,{\\an7\\pos(%s,%s)\\1c%s&%s%s%s\\p%d}%s" % (layer, clock(times[k]), clock(times[k + 1]), num(xc), num(yc + dy), hexa(col), "\\1a" + al(a) if al(a) != "&H00&" else "", "\\blur%.1f" % soft if soft > 0.2 else "", only, fine_, ds))

                        def window(rings_, dy=0.0):
                            """These rings as a clip: what is drawn shows only inside them."""
                            return "\\clip(3,%s)" % " ".join("m %d %d l " % (round((xc + c[0][0] * E) * 4), round((yc + dy + c[0][1] * E) * 4)) + " ".join("%d %d" % (round((xc + a * E) * 4), round((yc + dy + b * E) * 4)) for a, b in c[1:]) for c in rings_)
                        tall_ = lambda y0_, y1_: pts4([(-1.4, y0_), (1.4, y0_), (1.4, y1_), (-1.4, y1_)])

                        def washed(k, now, o_, dy=0.0):
                            """The bent letter in its colours: soft light from above and below."""
                            only, (top_, bot_) = window(now, dy), ENDS[kind]
                            shot(k, em4(now), text_, o_, 0.0, dy)
                            shot(k, tall_(-1.6, top_), TONES[2][1], o_, E * 0.10, dy, only)
                            shot(k, tall_(bot_, 0.9), TONES[0][1], o_, E * 0.10, dy, only)
                            return only
                        steps = [(k, max(0.0, (s_[k] + s_[k + 1]) / 2.0), (out_[k] + out_[k + 1]) / 2.0) for k in range(first_) if out_[k + 1] >= 0.02]
                        pts4 = lambda P: "m %d %d l " % (round(P[0][0] * E * 4), round(P[0][1] * E * 4)) + " ".join("%d %d" % (round(a * E * 4), round(b * E * 4)) for a, b in P[1:])
                        em4 = lambda rs_: " ".join(pts4(c) for c in rs_)
                        fine, dark = [fewer(c, 0.005) for c in rs], blend(TONES[0][1], [0] * 3, 0.55)
                        if kind == "drop" and steps:       # a bead lands and its edge runs out to the letter's
                            bead = morph(u, fine)
                            for k, a, o_ in steps:
                                fall, r_ = 1 - (a / 0.17) ** 1.6 if a < 0.17 else 0.0, max(0.0, a - 0.17)
                                g_ = _ez((0.3, 0.0, 0.1, 1.0), r_ / 0.46)
                                wob = math.exp(-r_ * 6) * math.sin(r_ * 22) * 0.10 * max(0.0, 1 - r_ / 0.46)
                                sq = 1 + (0.30 if a < 0.17 else 0.30 * math.exp(-r_ * 30) + 2.2 * wob) * (1 - 0.6 * g_)
                                now = []
                                for own, disc, far, inner in bead:
                                    c = []
                                    for (px, py), (qx, qy), f in zip(own, disc, far):
                                        f = max(0.0, min(1.0, 1.35 * g_ - 0.35 * f))
                                        c.append(((qx + (px - qx) * f) / math.sqrt(sq), (qy + (py - qy) * f + 0.33) * sq - 0.33))
                                    now.append(c)
                                    o = _ez((0.4, 0.0, 0.2, 1.0), (g_ - 0.45) / 0.55)
                                    for h_, (hx, hy) in inner if o > 0.03 else ():
                                        now.append([((hx + (px - hx) * o) / math.sqrt(sq), (hy + (py - hy) * o + 0.33) * sq - 0.33) for px, py in h_])
                                now = [c[::3] for c in now] if g_ <= 0 else [fewer(c, 0.003) for c in now]
                                washed(k, now, o_, -fall * E)
                                shot(k, em4(slab(now, -0.55, -0.50)), [255] * 3, 0.9 * o_, E * 0.014, -fall * E)
                                if g_ < 0.5:
                                    shot(k, pts4([(-0.10 + 0.06 * math.cos(c * math.pi / 6) - 0.02 * math.sin(c * math.pi / 6), -0.60 + 0.035 * math.sin(c * math.pi / 6) - 0.02 * math.cos(c * math.pi / 6)) for c in range(12)]), [255] * 3, o_ * (1 - 2 * g_), E * 0.012, -fall * E)
                        elif kind == "twist" and steps:    # it untwists from the top down
                            thin = [[(y_, slab(fine, y_ - 0.57 / n_ if v else -9.0, y_ + 0.57 / n_ if v < n_ - 1 else 9.0)) for v, y_ in enumerate(-0.84 + 1.14 * v / n_ for v in range(n_))] for n_ in (15, 24)]
                            back = blend(extra, [255] * 3, 0.25)
                            for k, a, o_ in steps:
                                turn_ = lambda y_: (1 - _ez((0.25, 0.6, 0.2, 1.0), (a - (y_ + 0.9) * 0.22) / 0.56)) * math.pi * 1.42
                                got = []
                                for y_, c in thin[a > 0.42]:
                                    if not c:
                                        continue
                                    co = math.cos(turn_(y_))
                                    col = blend(dark, face(y_), 0.55 + 0.45 * co) if co > 0 else blend([v * 0.4 for v in extra], blend(back, extra, (y_ + 0.86) / 1.1), 0.55 - 0.45 * co)
                                    ds = em4([[(px * math.cos(turn_(py)), py) for px, py in r_] for r_ in c])
                                    if got and max(abs(v - w) for v, w in zip(got[-1][0], col)) < 11:
                                        got[-1][1].append(ds)
                                    else:
                                        got.append((col, [ds]))
                                for col, ds in got:
                                    shot(k, " ".join(ds), col, o_)
                        elif kind == "swirl":              # the colours lie round the letter's middle and turn
                            WEDGES = ((0.0, 0.95, extra, 0.09), (2.1, 1.0, TONES[0][1], 0.09), (-0.35, 0.22, blend(extra, [255] * 3, 0.65), 0.05))
                            tie = lambda f, w, to_=pts4, r_=1.5: " ".join(to_([(0.0, 0.0)] + [(r_ * math.cos(f + h_ + w * (v / 4.0 - 0.5)), r_ * math.sin(f + h_ + w * (v / 4.0 - 0.5))) for v in range(5)]) for h_ in (0.0, math.pi))
                            goes = lambda t: t * 0.9 + m * 0.7
                            soft_c = [q_ for c in fine for q_ in (split(c, 0.10),)] if steps else []
                            for k, a, o_ in steps:
                                e_ = 1 - _ez((0.2, 0.65, 0.2, 1.0), a / 0.60)
                                sz = (1 - 0.75 * e_) * (1 + 0.06 * math.exp(-max(0.0, a - 0.42) * 7) * math.sin(max(0.0, a - 0.42) * 20) * max(0.0, 1 - (a - 0.42) / 0.2))
                                now = []
                                for c in soft_c:
                                    r_ = []
                                    for px, py in c:
                                        w = e_ * (6.2 * math.exp(-1.5 * math.hypot(px, py)) + 1.2)
                                        co, si = math.cos(w) * sz, math.sin(w) * sz
                                        r_.append((px * co - py * si, px * si + py * co))
                                    now.append(fewer(r_, 0.003))
                                at = goes((T[k] + T[k + 1]) / 2.0) + 5 * e_
                                only = window(now)
                                shot(k, em4(now), text_, o_)
                                for c_, w, col, b_ in WEDGES:
                                    shot(k, tie(at + c_, w), col, 0.95 * o_, E * b_, 0.0, only)
                        elif kind == "fan":
                            PW = 0.175
                            u0, mid_x = (xc - x0) / E, x0 + w_ / 2.0
                            cols_ = range(int(math.floor((u0 - wide_ / E / 2.0) / PW)) - 1, int(math.floor((u0 + wide_ / E / 2.0) / PW)) + 2)
                            pleat = [(v, cut8(cut8(fine, 1.0, 0.0, v * PW - u0), -1.0, 0.0, u0 - (v + 1) * PW - 0.5 / E)) for v in cols_]
                            pleat = [(v, c) for v, c in pleat if c]
                            sides2 = [[r_ for v, c in pleat if v % 2 == odd for r_ in c] for odd in (0, 1)]
                            whole_ = [q_ for c in fine for q_ in (creased(c, PW, u0),)]
                            for k, a, o_ in steps:
                                o = _ez((0.3, 0.3, 0.15, 1.0), a / 0.64)
                                late = max(0.0, a - 0.40)
                                sz = (0.10 + 0.90 * o) * (1 + 0.045 * math.exp(-late * 6) * math.sin(late * 15) * max(0.0, 1 - late / 0.32))
                                def bent(px, py):
                                    tri = abs(((u0 + px) / PW) % 2 - 1) * 2 - 1
                                    return ((mid_x - xc) + (xc + px * E - mid_x) * sz) / E, -0.35 + (py + 0.35) * (1 + 0.26 * (1 - o) * tri)
                                washed(k, [[bent(*v) for v in r_] for r_ in whole_], o_)
                                shot(k, em4([[bent(*v) for v in r_] for r_ in sides2[1]]), dark, o_ * (0.20 + 0.55 * (1 - o)))
                                shot(k, em4([[bent(*v) for v in r_] for r_ in sides2[0]]), [255] * 3, o_ * (0.08 + 0.50 * (1 - o)))
                        elif kind in ("ripple", "pour", "orbit", "zip") and steps:
                            here_x, mid_x = (xc - x0) / E, x0 + w_ / 2.0
                            soft_c = [split(c, 0.09) for c in fine]
                            if kind == "zip":
                                opens = lambda a, px: max(0.0, a - 0.06 - 0.30 * max(0.0, min(1.0, (px - x0) / w_)))

                                def tall(r_):
                                    l_ = max(0.0, r_ - 0.30)
                                    return 0.02 + 0.98 * _ez((0.3, 0.0, 0.15, 1.0), r_ / 0.34) + 0.10 * math.exp(-l_ * 8) * math.sin(l_ * 20) * max(0.0, 1 - l_ / 0.2)
                            for k, a, o_ in steps:
                                over = None
                                if kind == "ripple":
                                    t, left_ = (T[k] + T[k + 1]) / 2.0, max(0.0, 1 - a / 0.8)
                                    am, st = 0.20 * math.exp(-a * 3.6) * left_, 0.30 * math.exp(-a * 5) * left_

                                    def put(px, py):
                                        g, w = here_x + hw + px, am * (0.45 + 0.75 * (py + 0.8))
                                        return px + w * math.sin(py * 8.5 + t * 8.5 + g * 0.5), -0.35 + (py + 0.35) * (1 + st) + w * 0.42 * math.sin(g * 2.6 - t * 6 + py * 3)
                                elif kind == "pour":
                                    l_ = max(0.0, a - 0.50)
                                    ov = 0.07 * math.exp(-l_ * 8) * math.sin(l_ * 20) * max(0.0, 1 - l_ / 0.3)
                                    pull = (mid_x - xc) / E

                                    def put(px, py):
                                        g = (py + 0.85) / 1.1
                                        ky, kx = _ez((0.35, 0.1, 0.2, 1.0), (a - g * 0.13) / 0.42), _ez((0.55, 0.0, 0.2, 1.0), (a - 0.03 - g * 0.17) / 0.40)
                                        return pull + (px - pull) * (0.03 + 0.97 * kx), 1.15 + (py - ov * (0.3 - py) - 1.15) * ky
                                    over = (blend(extra, [255] * 3, 0.65), 0.85 * (1 - _ez(_EZ_CLEAR, (a - 0.15) / 0.45)))
                                elif kind == "orbit":
                                    l_ = max(0.0, a - 0.52)
                                    e_ = max(1e-3, 1 - _ez((0.22, 0.55, 0.3, 1.0), a / 0.62))
                                    far, R_ = 2.0 * e_ + 0.05 * math.exp(-l_ * 6) * math.sin(l_ * 13) * max(0.0, 1 - l_ / 0.28), max(0.62 * w_, 1.15 * E)
                                    front = math.cos(e_ * (xc - mid_x) / R_ * 1.25 + far)
                                    if front < 0.04:       # still behind the globe
                                        continue

                                    def put(px, py):
                                        w = e_ * (xc + px * E - mid_x) / R_ * 1.25 + far
                                        return (mid_x - xc + R_ / (e_ * 1.25) * (math.sin(w) - math.sin(far)) + R_ * 0.9 * math.sin(far)) / E, -0.35 + (py + 0.35) * (1 - 0.34 * (1 - math.cos(w)))
                                    over = (dark, 0.85 * (1 - front))
                                else:
                                    if m == 0:             # the line of light it opens from
                                        gone_ = o_ * (1 - _ez(_EZ_CLEAR, (a - 0.40) / 0.22))
                                        to_ = (x0 - xc) / E + (w_ / E + 0.1) * _ez((0.3, 0.0, 0.6, 1.0), a / 0.30)
                                        from_ = (x0 - xc) / E - 0.06
                                        from_ += (to_ - from_) * _ez((0.5, 0.0, 0.7, 1.0), (a - 0.14) / 0.40)
                                        if to_ - from_ > 0.02:
                                            for h_, col, b_, n_, g_ in ((0.030, text_, 0.07, 3, 0.8), (0.016, [255] * 3, 0.0, 9, 1.0)):
                                                shot(k, pts4([(from_, -0.35 - h_), (to_, -0.35 - h_), (to_, -0.35 + h_), (from_, -0.35 + h_)]), col, gone_ * g_, E * b_, 0.0, "", n_)
                                    if opens(a, xc - hw * E) <= 0:
                                        continue
                                    put = lambda px, py: (px, -0.35 + (py + 0.35) * tall(opens(a, xc + px * E)))
                                    over = ([255] * 3, 0.9 * (1 - _ez(_EZ_CLEAR, (opens(a, xc) - 0.12) / 0.35)))
                                now = [fewer([put(px, py) for px, py in c], 0.003) for c in soft_c]
                                washed(k, now, o_)
                                if over:
                                    shot(k, em4(now), over[0], o_ * over[1])
                        off_x = (x0 + w_ / 2.0 - xc) / E if kind in ONE else 0.0          # the middle of the word, seen from this letter
                        bar4 = lambda y0_, y1_: pts4([(-2.6, y0_), (2.6, y0_), (2.6, y1_), (-2.6, y1_)])
                        if kind == "fold" and steps:
                            low, high = cut8(fine, 0.0, 1.0, CREASE), cut8(fine, 0.0, -1.0, -CREASE)
                            for k, a, o_ in steps:
                                l_ = max(0.0, a - 0.46)
                                th = math.pi * (1 - _ez((0.45, 0.0, 0.25, 1.0), (a - 0.05) / 0.43)) - 0.42 * math.exp(-l_ * 7) * math.sin(l_ * 17) * max(0.0, 1 - l_ / 0.46)
                                co, si, k1 = math.cos(th), math.sin(th), _ez((0.3, 0.0, 0.2, 1.0), a / 0.24)

                                def up(px, py):
                                    z_ = -(py - CREASE) * si
                                    return off_x + (px - off_x) * (1 + 0.20 * z_), CREASE * k1 + (py - CREASE) * co * (1 + 0.10 * z_)
                                now = [[(px, py * k1 if py < 0 else py) for px, py in c] for c in low]
                                if now:
                                    only = window(now)
                                    shot(k, em4(now), text_, o_)
                                    shot(k, bar4(CREASE * k1 - 0.05, CREASE * k1 + 0.10), shade_((0.0, 0.68, 0.88)), o_, E * 0.06, 0.0, only)
                                    shot(k, bar4(-0.02, 0.9), TONES[0][1], o_, E * 0.10, 0.0, only)
                                    shot(k, em4(now), shade_((0.0, 0.244, 0.42)), 0.6 * o_ * (1 - _ez(_EZ_CLEAR, (a - 0.10) / 0.26)))
                                now = [[up(px, py) for px, py in c] for c in high]
                                if now:
                                    shot(k, em4(now), blend(extra, shade_((0.0, 0.5, 0.706)), min(1.0, 0.75 * max(0.0, si))) if co > 0 else blend(shade_((0.0, 0.767, 0.85)), blend(extra, [255] * 3, 0.7), 0.35 * max(0.0, si)), o_)
                                    if co > 0.2:
                                        shot(k, bar4(-1.8, CREASE * k1 - 0.256 * co), blend(extra, [255] * 3, 0.70), o_ * co, E * 0.09, 0.0, window(now))
                        elif kind == "slice":
                            tilt = -0.16 * min(1.0, 2.2 * E / w_)
                            d_ = -0.36 - tilt * off_x      # the cut: y = d_ + tilt * x
                            half = lambda c: (cut8(c, tilt, -1.0, -d_), cut8(c, -tilt, 1.0, d_))
                            under, glow_ = UNDER, blend(text_, [255] * 3, 0.55)
                            for k, a, o_ in steps:
                                l_ = max(0.0, a - 0.34)
                                go = 0.85 * (1 - _ez((0.12, 0.7, 0.15, 1.0), a / 0.40))
                                gap = 0.035 * math.exp(-l_ * 11) * math.cos(l_ * 26) * max(0.0, 1 - l_ / 0.35)
                                hot_ = max(0.0, 1 - abs(a - 0.36) / 0.16)
                                for sg, part in zip((1, -1), half(fine)):
                                    if not part:
                                        continue
                                    dx, dy = sg * go, sg * go * tilt - sg * gap
                                    now = [[(px + dx, py + dy) for px, py in c] for c in part]
                                    only = window(now)
                                    shot(k, em4(now), text_ if sg > 0 else under, o_)
                                    shot(k, bar4(-1.8, -0.60 + dy) if sg > 0 else bar4(-0.12 + dy, 0.9), extra if sg > 0 else TONES[0][1], o_, E * 0.10, 0.0, only)
                                    e_ = 0.05 + 0.16 * hot_
                                    at = lambda px: d_ + tilt * (px - dx) + dy
                                    y0_, y1_ = (-e_, 0.0) if sg > 0 else (0.0, e_)
                                    shot(k, pts4([(-2.6, at(-2.6) + y0_), (2.6, at(2.6) + y0_), (2.6, at(2.6) + y1_), (-2.6, at(-2.6) + y1_)]), [255] * 3 if sg > 0 else glow_, o_ * (0.35 + 0.65 * max(hot_, min(1.0, go / 0.05))), E * (0.012 + 0.05 * hot_), 0.0, only)
                                z_ = max(0.0, 1 - abs(a - 0.34) / 0.20)
                                if m == 0 and z_ > 0.01:   # the light of the cut itself
                                    L_, y_ = w_ / E / 2.0 + 0.16, lambda px: d_ + tilt * px
                                    shot(k, pts4([(off_x + v * L_, y_(off_x + v * L_) + side * 0.020 * z_ * (1 - v * v)) for side, vs in ((-1, (-1.0, -0.5, 0.0, 0.5, 1.0)), (1, (0.5, 0.0, -0.5))) for v in vs]), [255] * 3, z_ * o_, E * 0.008, 0.0, "", 9)
                        elif kind == "reel" and steps:
                            soft_c, rim_ = [split(c, 0.08) for c in fine], shade_((0.08, 0.10, 0.24))
                            goes = lambda a: 2.6 * _ez((0.18, 0.45, 0.45, 1.0), a / 0.46)
                            for k, a, o_ in steps:
                                l_ = max(0.0, a - 0.46)
                                left_ = 2.6 - goes(a) - 0.085 * math.exp(-l_ * 11) * math.sin(l_ * 28) * max(0.0, 1 - l_ / 0.34)
                                fast = (goes(a + 0.01) - goes(a - 0.01)) / 0.02
                                flat = _ez((0.4, 0.0, 0.2, 1.0), (a - 0.41) / 0.25)
                                R_ = 0.50 + 7 * flat
                                for n_ in range(3):        # the wheel: the same letter again and again
                                    o = (n_ - left_) * 1.45
                                    ang = lambda py: (py + 0.36 + o) / R_
                                    if ang(0.20) < -1.45 or ang(-0.85) > 1.45 or n_ and (a > 0.44 or abs(ang(-0.36)) > 1.25):
                                        continue

                                    def put(px, py):
                                        w = max(-1.5, min(1.5, ang(py)))
                                        return px * (1 - 0.16 * (1 - math.cos(w))), -0.36 + R_ * math.sin(w)
                                    now = [fewer([put(px, py) for px, py in c], 0.003) for c in soft_c]
                                    now = [c for c in now if len(c) > 2]
                                    if not now:
                                        continue
                                    only = window(now)
                                    shot(k, em4(now), text_, o_, E * min(0.05, fast * 0.0035))
                                    shot(k, bar4(-1.6, -0.60), extra, o_, E * 0.10, 0.0, only)
                                    shot(k, bar4(-0.16, 0.9), TONES[0][1], o_, E * 0.10, 0.0, only)
                                    if flat < 1:           # it turns away into the dark above and below
                                        shot(k, bar4(-1.6, -0.74) + " " + bar4(0.02, 0.9), rim_, 0.75 * o_ * (1 - flat), E * 0.10, 0.0, only)
                        elif kind == "block":
                            wall, deep2 = shade_((0.798, 0.383, 0.478)), shade_((0.515, 0.128, 0.235))
                            rough = [fewer(c) for c in rs]
                            rough4 = [fewer(c, 0.012) for c in rs]      # (while it grows: its sides need less)
                            to3 = lambda d3: (lambda px, py: ((px + 0.62 * d3) * E, (py + 0.78 * d3) * E))
                            for k, a, o_ in steps:
                                l_ = max(0.0, a - 0.16)
                                d3 = 0.62 * _ez((0.2, 0.6, 0.2, 1.0), a / 0.16) if a < 0.16 else 0.62 - 0.50 * _ez((0.35, 0.0, 0.15, 1.0), l_ / 0.30) + 0.05 * math.exp(-l_ * 6) * math.sin(l_ * 19) * _ez(_EZ_SOFT, (a - 0.42) / 0.08) * max(0.0, 1 - l_ / 0.56)
                                back = lambda f_: em4([[(px + 0.62 * d3 * f_, py + 0.78 * d3 * f_) for px, py in c] for c in rough4])
                                shot(k, back(1.0), [0, 0, 0], 0.42 * o_, E * 0.10, 0.0, "", 2)
                                shot(k, swept(rough4, to3(0.0), to3(0.6 * d3)), wall, o_, 0.0, 0.0, "", 4, 4)
                                shot(k, swept(rough4, to3(0.55 * d3), to3(d3)), deep2, 0.9 * o_, 0.0, 0.0, "", 4, 4)
                                shot(k, back(1.0), deep2, 0.9 * o_)
                        elif kind == "swing" and steps:
                            shade2, near2 = shade_((0.14, 0.252, 0.083)), blend(extra, [255] * 3, 0.5)
                            for k, a, o_ in steps:
                                th = 1.62 * math.exp(-a * 4.2) * math.cos(a * 11.5) * max(0.0, 1 - a / 0.98) ** 0.3
                                co, si, wide2 = math.cos(th), math.sin(th), 0.22 * min(1.0, 2.4 * E / w_ + 0.35)

                                def put(px, py):
                                    h_ = py + 0.80
                                    k1 = 1 / (1 - wide2 * h_ * si)
                                    return off_x + (px - off_x) * k1, -0.80 + h_ * co * k1
                                now = [[put(px, py) for px, py in c] for c in fine]
                                only, z_ = window(now), max(0.12, co)
                                shot(k, em4(now), text_, o_)
                                shot(k, bar4(-1.8, put(0.0, -0.58)[1]), extra, o_, E * 0.10 * z_, 0.0, only)
                                shot(k, bar4(put(0.0, -0.16)[1], 1.2), TONES[0][1], o_, E * 0.10 * z_, 0.0, only)
                                shot(k, em4(now), shade2 if si < 0 else near2, o_ * min(0.82, 1.1 * abs(si)))      # leaning away it is in shade, toward us it catches the light
                        all_out = out_
                        clocks, tk, out_ = times[first_:], T[first_:], out_[first_:]
                        came = [_ez(_EZ_SOFT, (a - land_) / 0.18) if move else 1.0 for a in s_[first_:]]
                        if kind == "rush":
                            def near_(t):
                                a = max(0.0, (t - begun) / k_)
                                z_, r_ = (1 - min(1.0, a / 0.30)) ** 1.7, max(0.0, a - 0.30)
                                return 100 * (1 + 5.2 * z_) * (1 - 0.09 * math.exp(-r_ * 9) * math.sin(r_ * 24) * max(0.0, 1 - r_ / 0.5))
                            lean_ = lambda t: (14 if m % 2 else -14) * (1 - min(1.0, max(0.0, (t - begun) / k_) / 0.30)) ** 1.7
                            fly = lambda late: [("\\fscx%.1f", lambda t: near_(t - late), 0.4), ("\\fscy%.1f", lambda t: near_(t - late), 0.4), ("\\frz%.2f", lambda t: lean_(t - late), 0.15)]
                            parts = fly(0.0)
                            here = [_ez(_EZ_SOFT, (a - 0.16) / 0.13) if move else 1.0 for a in s_]
                            hot = [math.exp(-max(0.0, a - 0.34) * 7) if move else 0.0 for a in s_]
                            out_ = [_ez((0.4, 0.0, 0.6, 1.0), a / 0.16) * (1 - o_) if move else o2 for a, o_, o2 in zip(s_, off, out_)]
                            if move:
                                for g_ in range(1, 5):     # the light it leaves behind
                                    late = 0.032 * g_ * k_
                                    run = [(c, 0.26 * (1 - g_ / 5.5) * (_ez(_EZ_SOFT, (a - 0.032 * g_) / 0.05) * (1 - _ez(_EZ_SOFT, (a - 0.032 * g_ - 0.22) / 0.08))), E * (0.03 + 0.03 * g_), blend([255] * 3, extra, 0.3 + 0.12 * g_)) for c, a in zip(times, s_)]
                                    live(3, 0, run, "\\pos(%s,%s)%s" % (num(xc), num(yc), act(run, *fly(late))), "{\\p4}" + em8(fine))
                                piece(4, [a * (0.35 + 0.65 * h) * (1 - _ez(_EZ_SOFT, (b - 0.46) / 0.1)) for a, h, b in zip(out_, here, s_)], [255] * 3, em8(fine), [E * 0.05 * (1 - h) for h in here])
                            out_ = [a * min(1.0, max(0.0, (b - 0.31) / 0.05)) if move else a for a, b in zip(out_, s_)]
                            for y0_, y1_, col in levels(9):
                                piece(5, out_, [blend(col, [255] * 3, h) for h in hot], em8(slab(rs, y0_, y1_)))
                            came = [1 - h for h in hot]
                        elif kind == "brake":
                            def rolls(t):
                                """(how far to the right of its place, how far it leans)"""
                                a = max(0.0, (t - begun) / k_)
                                p_, r_ = 1 - min(1.0, a / 0.36), max(0.0, a - 0.36)
                                return 6.0 * p_ ** 2.4, 0.62 * p_ ** 0.8 - 0.34 * math.exp(-r_ * 6.5) * math.sin(r_ * 15) * max(0.0, 1 - r_ / 0.6)
                            slide = lambda late: [("\\frz%.4f", lambda t: -math.degrees(rolls(t - late)[0] / 400.0), 0.0008), ("\\fax%.3f", lambda t: -rolls(t - late)[1], 0.006)]
                            parts, came = slide(0.0), [1.0] * len(clocks)
                            if move:
                                for g_ in range(1, 7):     # the red light it leaves behind: deep and faint, because Premiere mixes in linear light (a bright red came out four times as strong)
                                    late = 0.014 * g_ * k_
                                    run = [(c, 0.15 * (1 - g_ / 7.5) * _ez(_EZ_SOFT, (a - 0.014 * g_) / 0.05) * (1 - _ez(_EZ_SOFT, (a - 0.014 * g_ - 0.24) / 0.10)), E * (0.07 + 0.022 * g_), blend(text_, [0, 0, 0], 0.5)) for c, a in zip(times, s_)]
                                    live(3, 0, run, "\\pos(%s,%s)\\org(%s,%s)%s" % (num(xc), num(yc), num(xc), num(yc + 400 * E), act(run, *slide(late))), "{\\p4}" + em8(fine))
                            for y0_, y1_, col in levels(5):
                                piece(5, out_, col, em8(slab(rs, y0_, y1_)))
                            piece(6, [0.95 * a for a in out_], [255] * 3, em8(slab(rs, -0.475, -0.43)), E * 0.010)
                        elif kind == "swirl":
                            piece(5, out_, text_, em8(rs))
                            only = "\\clip(4,%s)" % " ".join(pts8([(xc + a * E, yc + b * E) for a, b in c]) for c in rs)
                            for c_, w, col, b_ in WEDGES:
                                run = [(c, a * 0.95, E * b_, col) for c, a in zip(clocks, out_)]
                                live(6, 0, run, "\\pos(%s,%s)%s%s" % (num(xc), num(yc), act(run, ("\\frz%.1f", lambda t: -math.degrees(c_ + goes(t)), 0.6)) if move else "", only), "{\\p4}" + tie(0.0 if move else c_ + goes(0.0), w, pts8, 1.5 * E))
                        elif kind == "slice":
                            top2, low2 = half(rs)
                            for y0_, y1_, col in levels(5):
                                piece(5, out_, col, em8(slab(top2, y0_, y1_)))
                            for y0_, y1_, col in levels(5, lambda y_: blend(under, TONES[0][1], _ez(_EZ_SOFT, (y_ + 0.29) / 0.34))):
                                piece(5, out_, col, em8(slab(low2, y0_, y1_)))
                            piece(6, [0.35 * a for a in out_], [255] * 3, em8(cut8(top2, -tilt, 1.0, d_ - 0.05)), E * 0.012)
                            piece(6, [0.35 * a for a in out_], glow_, em8(cut8(low2, tilt, -1.0, -d_ - 0.05)), E * 0.012)
                        else:
                            if kind == "block":
                                piece(4, out_, wall, swept(rough, to3(0.0), to3(0.12)))
                                piece(4, [0.8 * a for a in out_], deep2, swept(rough, to3(0.07), to3(0.12)))
                                clocks, tk, out_ = times, T, all_out      # (its face never moves: one drawing from the first moment)
                                came = [_ez(_EZ_SOFT, (a - 0.10) / 0.30) if move else 1.0 for a in s_]
                                if move:
                                    piece(6, [0.85 * a * (1 - _ez(_EZ_CLEAR, (b_ - 0.05) / 0.30)) for a, b_ in zip(out_, s_)], blend(extra, [255] * 3, 0.8), em8(rs))
                            for y0_, y1_, col in levels(5):
                                piece(5, out_, col, em8(slab(rs, y0_, y1_)))
                            if kind == "fold":             # the crease stays in the sheet
                                piece(9, [0.75 * a * g_ for a, g_ in zip(out_, came)], [255] * 3, em8(slab(rs, CREASE - 0.012, CREASE + 0.010)), E * 0.006)
                            if kind == "fan":              # the folds stay in the paper, light runs over them
                                piece(6, [0.20 * a for a in out_], dark, " ".join(em8(c) for v, c in pleat if v % 2))
                                for v, c in pleat:
                                    if v % 2 == 0:
                                        piece(6, [a * (0.08 + 0.60 * g_ * max(0.0, math.sin((t if move else 0.9) * 2.0 - (x0 - left0) / E * 1.1 - v * PW * 1.1)) ** 5) for a, g_, t in zip(out_, came, tk)], [255] * 3, em8(c))
                        bright, deep_, d1 = {"drop": (blend(extra, [255] * 3, 0.82), shade_((0.51, 0.17, 0.32)), 0.7), "rush": ([255] * 3, [c * 0.5 for c in extra], 0.6), "twist": ([255] * 3, shade_((0.48, 0.37, 0.11)), 0.6),
                                             "swirl": (blend(extra, [255] * 3, 0.75), [c * k for c, k in zip(TONES[0][1], (0.48, 0.22, 0.54))], 0.6), "fan": (blend(extra, [255] * 3, 0.75), shade_((0.41, 0.1, 0.23)), 0.6),
                                             "ripple": (blend(extra, [255] * 3, 0.6), shade_((0.718, 0.161, 0.353)), 0.6), "pour": (blend(extra, [255] * 3, 0.8), shade_((0.566, 0.349, 0.05)), 0.6), "orbit": (blend(extra, [255] * 3, 0.7), shade_((0.0, 0.238, 0.478)), 0.6),
                                             "brake": (blend(extra, [255] * 3, 0.75), shade_((0.435, 0.0, 0.319)), 0.6), "zip": (blend(extra, [255] * 3, 0.75), shade_((0.416, 0.058, 0.214)), 0.6),
                                             "fold": (blend(extra, [255] * 3, 0.85), shade_((0.0, 0.344, 0.54)), 0.6), "slice": (blend(extra, [255] * 3, 0.6), shade_((0.50, 0.207, 0.167)), 0.6), "reel": (blend(extra, [255] * 3, 0.6), shade_((0.08, 0.13, 0.31)), 0.6),
                                             "block": (blend(extra, [255] * 3, 0.85), shade_((0.677, 0.213, 0.415)), 0.4), "swing": (blend(extra, [255] * 3, 0.75), shade_((0.23, 0.304, 0.12)), 0.6)}[kind]
                        piece(8, [a * g_ for a, g_ in zip(out_, came)], bright, em8(hi), E * 0.005)
                        piece(8, [a * g_ * d1 for a, g_ in zip(out_, came)], deep_, em8(lo), E * 0.007)
                        return
                    glare = [1.0] * len(T)                 # how much light falls on the letter's face
                    hot = [math.exp(-max(0.0, a - 0.30) * 4.5) if move else 0.0 for a in s_]
                    dark_ = extra
                    def settle():
                        """From here only the moments that matter."""
                        nonlocal clocks, out_, glare, hot, burst
                        ks = knots(out_, glare, hot, burst)
                        clocks, out_, glare, hot, burst = ([f[k] for k in ks] for f in (times, out_, glare, hot, burst))
                    burst = [math.exp(-((a - 0.36) / 0.12) ** 2) if kind == "stand" and move else 0.0 for a in s_]
                    if kind == "stand":
                        glare = [max(0.0, math.cos(lean(t))) ** 2 if move else 1.0 for t in T]
                        settle()
                        dark_ = [c * k for c, k in zip(extra, (0.7, 0.66, 0.64))]
                        rough = [fewer(c) for c in rs]
                        for f_, k in ((1.0, (0.0, 0.34, 0.56)), (0.6, (0.6, 0.7, 0.8))):
                            piece(4, out_, [c * a for c, a in zip(extra, k)], swept(rough, lambda a, b: (a * E, b * E), lambda a, b: ((a + 0.050 * f_) * E, (b + 0.062 * f_) * E)))
                    elif kind == "spin":
                        glare = [max(0.0, math.cos(turned(t))) ** 0.7 if move and math.cos(turned(t)) > 0 else 1.0 if not move else 0.35 for t in T]
                        dark_ = [c * 0.86 for c in extra]
                        rough = [fewer(c) for c in rs]
                        for k in range(len(T) - 1 if move else 0):
                            ang = turned((T[k] + T[k + 1]) / 2.0)
                            if out_[k + 1] < 0.02 or s_[k] > 1.35 or abs(ang) < 0.012:
                                continue
                            co, si = math.cos(ang), math.sin(ang)
                            def at3(d_):
                                def f(a, b):
                                    zz = (a * si + d_ * co) * E
                                    p_ = 312.5 / max(40.0, 312.5 + zz)
                                    return (a * co - d_ * si) * E * p_, b * E * p_
                                return f
                            col = blend([c * 0.5 for c in extra], blend(extra, text_, 0.36), min(1.0, 1.2 * abs(si)))
                            lines.append("Dialogue: 4,%s,%s,S,,0,0,0,,{\\an7\\pos(%s,%s)\\1c%s&\\1a%s\\p4}%s" % (clock(times[k]), clock(times[k + 1]), num(xc), num(yc), hexa(col), al((out_[k] + out_[k + 1]) / 2.0), swept(rough, at3(0.0), at3(0.13 if co > 0 else -0.13))))
                        settle()
                    elif kind == "jelly":
                        settle()
                    elif kind == "beam":
                        settle()
                        piece(3, [a * h * 0.75 if move else 0.0 for a, h in zip(out_, hot)], [min(255.0, c * k) for c, k in zip(text_, (1.0, 1.87, 1.93))], em8(rs), E * 0.10)
                    was, slices = None, []
                    for k in range(34):                    # the face, from top to bottom, in thin slices
                        y_ = -0.80 + 0.031 * k
                        if kind == "spin":
                            face = blend(text_, extra, 0.9 * math.exp(-((y_ + 0.25) / 0.14) ** 2))
                        else:
                            top_, bot_ = {"beam": (-0.62, -0.10), "jelly": (-0.60, -0.20), "stand": (-0.50, -0.12)}[kind]
                            up_, dn_ = _ez(_EZ_SOFT, (top_ + 0.18 - y_) / 0.36), _ez(_EZ_SOFT, (y_ - bot_ + 0.17) / 0.34)
                            face = blend(blend(text_, TONES[2][1], up_ * (0.8 if kind == "jelly" else 1.0)), TONES[0][1], dn_)
                            if kind == "jelly":
                                face = blend(face, blend(extra, [255] * 3, 0.3), 0.22 * (1 - up_) * (1 - dn_))
                        if was and max(abs(a - c) for a, c in zip(was, face)) < 5:
                            continue
                        was = face
                        slices.append((y_, face))
                    for (y_, face), (y2_, _f) in zip(slices, slices[1:] + [(9.0, None)]):      # (side by side: piled up they would harden the letter's edge)
                        ds = cut8(rs, 0.0, 1.0, y_ - mid) if y_ > slices[0][0] else rs
                        piece(5, out_, [blend(blend(dark_, face, g), [255] * 3, h if kind == "beam" else 0.0) for g, h in zip(glare, hot)], em8(cut8(ds, 0.0, -1.0, mid - y2_ - 0.75 / E) if y2_ < 9 else ds))
                    if kind == "stand" and move:
                        piece(7, [a * 0.9 * b for a, b in zip(out_, burst)], [255] * 3, em8(rs))
                    if kind == "jelly":                    # the wet light on top goes with the letter
                        piece(7, [a * 0.92 for a in out_], [255] * 3, em8(cut8(cut8(rs, 0.05, 1.0, -0.605), -0.05, -1.0, 0.515)), E * 0.012)
                    edge_ = [a * g * (1 - h if kind == "beam" else 1.0) for a, g, h in zip(out_, glare, hot)]
                    bright, deep_, d1 = {"beam": ([255] * 3, shade_((0.54, 0.28, 0.24)), 0.6), "jelly": (blend(extra, [255] * 3, 0.8), shade_((0.64, 0.49, 0.085)), 0.7), "stand": ([222, 253, 255] if text_[0] < 90 else [255] * 3, blend(text_, extra, 0.8), 0.4), "spin": ([255] * 3, [c * 0.42 for c in extra], 0.6)}[kind]
                    piece(8, edge_, bright, em8(hi), E * 0.005)
                    piece(8, [a * d1 for a in edge_], deep_, em8(lo), E * 0.007)

                noise = lambda a, b, c: (lambda v: v - math.floor(v))(math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.547)
                for i in r:
                    word = [(m, u, q) for j_, m, u, q in U if j_ == i]
                    x0 = place[word[0][2]]
                    w_ = place[word[-1][2]] + wid[word[-1][2]][-1] - x0
                    rings, cores = [], [[] for _d in range(4)]
                    for _m, u, q in word:
                        at_ = place[q] - x0
                        for ch in u:
                            f_, gm = (_outline(base_f, ch), _gem(base_f, ch)) if not heavy else (None, None)
                            if not f_ or not gm:
                                rings = None
                                break
                            rings += [[(at_ + a * E, b * E) for a, b in c] for c in f_]
                            for d_ in range(4):
                                cores[d_].append(rings8(gm[1][d_], at_ * 8, E))
                            at_ += unit_w(ch, base_f, z)
                        if rings is None:
                            break
                    since = [t - begin[i] for t in T]
                    stand = [(c0, x0, by)]
                    top, foot = by - E * 0.95, by + E * 0.27
                    if kind == "lamp":                     # the word is switched on from inside
                        on = [_ez(_EZ_SOFT, (t - said[i] + 0.13) / 0.42) if move else _ez(_EZ_SOFT, (t - (said[i] if i else 0.0)) / quick) for t in T]
                    shown = [min(seen[q][k][2] for _m, _u, q in word) for k in range(len(T))]
                    if kind in MOVES and rings:            # the letters themselves move: every piece of a letter is one line that bends with it
                        for m, u, q in word:
                            moving(u, place[q], wid[q][-1], i, m, seen[q])
                        if move:
                            lag, k_ = pace[i]
                            land = max(begin[i] - MOVES[kind][0], -0.03) + (lag * word[-1][0] + MOVES[kind][1]) * k_
                            shown = [(1 - o_) * _ez(_EZ_SOFT, (t - land) / 0.25) for t, o_ in zip(T, off)]
                    for m, u, q in word:
                        v, here_ = seen[q], written(place[q], by, z)
                        if kind in MOVES and rings:
                            continue
                        if kind == "lamp":
                            live(5, c0, [(c, p[2] * (0.74 + 0.26 * k_), p[3], blend(OFF, extra if rings else text_, k_)) for c, p, k_ in zip(times, v, on)], here_, u)
                            continue
                        if not rings:                      # another font: the same colours in bands
                            if kind == "sunrise":
                                polished(here_, [(c, p[2], p[3]) for c, p in zip(times, v)], u, top, foot, by, lambda f, k: f)
                            else:
                                polished(here_, [(c, p[2], p[3]) for c, p in zip(times, v)], u, top, foot, by,
                                         lambda f, k: 0.62 + 0.38 * math.cos((f * 1.3 - 0.1 + 0.8 * (1 - _ez(_EZ_CLEAR, since[k] / 1.2)) + (T[k] * 0.12 if move else 0.0)) * math.pi))
                            continue
                        if kind == "titan" and move:       # it turns to the viewer, the reflection already on it
                            lag, k_ = pace[i]
                            at_ = begin[i] + 0.9 * lag * m * k_
                            spin = "\\org(%s,%s)\\fry-82\\t(0,%d,0.42,\\fry0)" % (num(place[q] + wid[q][-1] / 2.0), num(by - 0.36 * E), 620 * k_)
                            live(5, c0, [(c, p[2], p[3], text_) for c, p in zip(times, v)], here_ + spin, u)
                            for h0, h1 in zip(HEIGHTS, HEIGHTS[1:]):
                                hi, lo = by + E * (-1.5 if h0 == HEIGHTS[0] else h0), by + E * (0.8 if h1 == HEIGHTS[-1] else h1)
                                live(6, c0, [(c, p[2] * (1 - _ez(_EZ_SOFT, (t - at_ - 0.62 * k_) / 0.2)), 0.0, horizon((h0 + h1) / 2)) for c, t, p in zip(times, T, v)],
                                     here_ + spin + "\\clip(0,%d,%d,%d)" % (round(hi), width, round(lo)), u)
                            continue
                        rise = [_ez(_EZ_SOFT, (s_ - 0.05) / 0.75) if move else 1.0 for s_ in since]
                        live(5, c0, [(c, p[2], p[3], extra if kind in ("moon", "window", "heat") else [255] * 3 if kind == "ink" else blend(DARK, RESIN, f_) if kind == "amber" else text_) for c, p, f_ in zip(times, v, rise)], here_, u)
                    if not rings:
                        continue
                    dr8 = lambda x_, y_: " ".join(pts8([(a + x_, b + y_) for a, b in c]) for c in rings)
                    cl = "\\clip(4,%s)" % dr8(x0, by)
                    lack = [1.0] * len(T)
                    if kind == "titan" and move:           # the reflection comes alive once the word stands
                        slow_ = begin[i] + (0.9 * pace[i][0] * word[-1][0] + 0.40) * pace[i][1]
                        lack = [_ez(_EZ_SOFT, (t - slow_) / 0.26) for t in T]
                    glow = [a * b for a, b in zip(shown, lack)]
                    keys_ = lambda a_, col: [(c, a_ * g_, col) for c, g_ in zip(times, glow)]
                    # the letter's own edge: light falls on it from above, its other side is in the shade
                    box = [(-0.3 * E, -1.35 * E), (w_ + 0.3 * E, -1.35 * E), (w_ + 0.3 * E, 0.7 * E), (-0.3 * E, 0.7 * E)]
                    big = max(rings, key=lambda c: abs(sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(c, c[1:]))))
                    if sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(big, big[1:])) > 0:
                        box = box[::-1]
                    around = pts8(box) + " " + dr8(0, 0)
                    def rim(hi, lo, ah, al_, w, soft, ang=55, dim=None):
                        ca, sa = math.cos(math.radians(ang)) * w * E, math.sin(math.radians(ang)) * w * E
                        for a_, col, f, b_ in ((al_, lo, -1.0, 1.3), (ah, hi, 0.8, 1.0)):
                            run = keys_(a_, col)
                            lit(8, [(c, a * d_, k) for (c, a, k), d_ in zip(run, dim)] if dim else run, [(c0, x0 + ca * f, by + sa * f)], E * soft * b_, cl, around)
                    if kind == "satin":                    # folds of cloth: two sets, one a little faster, so they never repeat
                        for g_ in (0, 1):
                            drift = (0.15 + 0.05 * g_) * E * END if move else 0.0
                            path = [(c0, left0, by), (c1, left0 + drift, by)] if move else [(c0, left0, by)]
                            # the cloth comes to rest: a turn of 1.2 degrees round a point far below is a slide that slows down, in one line
                            come = "\\org(%s,%s)\\frz1.2\\t(0,1100,0.38,\\frz0)" % (num(x0 + w_ / 2.0), num(by + 0.9 * E / math.radians(1.2))) if move else ""
                            v0, v1 = (x0 - left0 - drift) / E - 0.25, (x0 + w_ - left0) / E + (1.2 if move else 0.25)
                            for o0, o1, col, a_, b_ in FOLDS:
                                out = []
                                for k in range(-2 + g_, int(6 + v1 * 0.9) + 1, 2):
                                    f_ = lambda v, o: -0.98 + 0.27 * k + o + 0.10 * math.sin(v * 2.1 + k * 1.9) + 0.05 * math.sin(v * 4.3 + k * 0.8) - 0.23 * v
                                    run = []
                                    n_ = int((v1 - v0) / 0.17) + 2
                                    for h in range(n_ + 1):
                                        v = v0 + h * 0.17
                                        if h < n_ and -1.25 < f_(v, o0) < 0.55:
                                            run.append(v)
                                        elif run:
                                            if len(run) > 1:
                                                out.append(pts8([(v * E, f_(v, o0) * E) for v in run] + [(v * E, f_(v, o1) * E) for v in run[::-1]]))
                                            run = []
                                lit(6, keys_(a_, col), path, E * b_, cl + come, " ".join(out))
                        rim(blend(extra, [255] * 3, 0.7), shade_((0.2, 0.35, 0.47)), 0.9, 0.5, 0.022, 0.007)
                    elif kind == "titan":                  # sky, horizon, ground: a long wave passes through them
                        path = [(c0, left0, by), (c1, left0 + 0.13 * E * END, by)] if move else [(c0, left0, by)]
                        v0, v1 = (x0 - left0) / E - 0.3 - 0.13 * END, (x0 + w_ - left0) / E + 0.3
                        n_ = int((v1 - v0) / 0.16) + 2
                        for y0_, y1_, col, a_, b_ in SKY:
                            f_ = lambda v, y: (y + 0.035 * math.sin(v * 2.2)) * E
                            vs = [v0 + 0.16 * h for h in range(n_)]
                            lit(6, keys_(a_, col), path, E * b_, cl, pts8([(v * E, f_(v, y0_)) for v in vs] + [(v * E, f_(v, y1_)) for v in vs[::-1]]))
                        rim([255] * 3, shade_((0.248, 0.2, 0.158)), 1.0, 0.65, 0.022, 0.006)
                    elif kind == "sunrise":
                        for y0_, y1_, col, b_ in SKY:
                            lit(6, keys_(0.95, col), stand, E * b_, cl, pts8([(-0.3 * E, y0_ * E), (w_ + 0.3 * E, y0_ * E), (w_ + 0.3 * E, y1_ * E), (-0.3 * E, y1_ * E)]))
                        def sun(t):                        # it goes with the voice, and rises
                            if not move:
                                return ((left0 + right0) / 2.0, by - 0.40 * E)
                            x_ = left0 - 0.4 * E
                            for j_ in r:
                                x_ += (place[next(q for a, b, _u, q in U if a == j_)] + word_w(txts[j_], z) / 2.0 - x_) * _ez(_EZ_GLIDE, (t - begin[j_]) / 0.75)
                            return (x_, by - E * (0.16 + 0.26 * _ez(_EZ_SOFT, (t - row0) / 1.8)))
                        for rad, col, a_, b_ in SUN:
                            path = way(sun, E * (0.012 + 0.16 * b_)) if move else [(c0,) + sun(0.0)]
                            near = lambda x_: x0 - (rad + 1.2 * b_) * E < x_ < x0 + w_ + (rad + 1.2 * b_) * E
                            cuts = [[]]                    # only while the sun is by this word
                            for a, b in zip(path, path[1:]):
                                if near(a[1]) or near(b[1]) or min(a[1], b[1]) < x0 < max(a[1], b[1]):
                                    cuts[-1] = cuts[-1] or [a]
                                    cuts[-1].append(b)
                                elif cuts[-1]:
                                    cuts.append([])
                            for part in cuts if len(path) > 1 else [path] if near(path[0][1]) else []:
                                if part:
                                    lit(7, keys_(a_, col), part, E * b_, cl, ell8(rad * E, rad * E))
                        rim([255] * 3, shade_((0.45, 0.53, 0.71)), 0.75, 0.35, 0.018, 0.006, 70)
                    elif kind == "aurora":                 # soft colours pass through, strongest when the word comes
                        span, step = max(8.4 * E, right0 - left0 + 2.6 * E), 1.2 * E
                        many = int(math.ceil(span / step))
                        step = span / many
                        pace_ = 0.42 * E if move else 0.0
                        rich = [0.62 + 0.38 * math.exp(-max(0.0, s_ - 0.25) * 1.5) for s_ in since]
                        for k in range(many):
                            y_, ds = by - E * (0.36 + 0.30 * math.sin(k * 2.1)), ell8(0.55 * E, 0.30 * E, 0.5 * math.sin(k * 1.7))
                            for lap in range(-1, int(pace_ * END / span) + 1):
                                at_ = lambda t: left0 - 1.2 * E + k * step + pace_ * t - (lap + 1) * span + span * 0.0
                                on_ = [c for c, t in zip(times, T) if x0 - 1.05 * E < at_(t) < x0 + w_ + 1.05 * E]
                                if len(on_) < 2:
                                    continue
                                a, b = on_[0], on_[-1]
                                lit(6, [(c, g_ * s_, HUES[k % len(HUES)]) for c, g_, s_ in zip(times, glow, rich) if a <= c <= b],
                                    [(a, at_((a - c0) / 100.0), y_), (b, at_((b - c0) / 100.0), y_)] if move else [(a, at_(0.0), y_)], E * 0.16, cl, ds)
                        rim(text_, blend(HUES[5], [0] * 3, 0.15), 1.0, 0.40, 0.024, 0.009)
                    elif kind == "moon":                   # the light has a round edge, like the moon's own
                        lit(6, keys_(0.9, NIGHT), stand, E * 0.11, cl, bar8(w_ + 0.3 * E, -0.20, 0.4))
                        front = lambda t: (x0 - 0.75 * E + (w_ + 2.2 * E) * _ez((0.35, 0.0, 0.15, 1.0), t), by)
                        path = way(lambda t: front((t - begin[i]) / 0.70), 0.02 * E) if move else [(c0,) + front(1.0)]
                        for late, foot_, col, b_ in ((0.0, -0.24, blend(text_, extra, 0.18), 0.10), (0.35, -0.52, text_, 0.09)):
                            edge_ = [((-0.42 * (v / 8.0 - 1) ** 2 - late) * E, (-1.3 + (1.3 + foot_) * v / 16.0) * E) for v in range(0, 17, 2)]
                            lit(7, keys_(1.0, col), path, E * b_, cl, pts8([(-(w_ + 2.6 * E), -1.3 * E)] + edge_ + [(-(w_ + 2.6 * E), foot_ * E)]))
                        belt(8, 3.2, 1.15, 1.25, lambda k: (by - E * (0.50 - 0.13 * (k % 3)), ell8(0.95 * E, 0.075 * E, -0.10), 0.065, 0.85, CLOUD))
                        rim([255] * 3, [c * k for c, k in zip(extra, (0.54, 0.36, 0.27))], 1.0, 0.6, 0.026, 0.007)
                    elif kind == "amber":                  # the light rises in it, its middle glows
                        for y0_, up_, col, b_ in ((0.02, 0.50, text_, 0.13), (-0.08, 0.28, blend(text_, extra, 0.42), 0.09)):
                            at_ = lambda f_: (x0, by - (y0_ + up_ * f_) * E)
                            path = way(lambda t: at_(_ez(_EZ_SOFT, (t - begin[i] - 0.05) / 0.75)), 0.02 * E) if move else [(c0,) + at_(1.0)]
                            lit(6, keys_(1.0, col), path, E * b_, cl, bar8(w_ + 0.3 * E, 0.0, 1.0))
                        for d_, col, a_, b_ in ((2, blend(text_, extra, 0.55), 0.65, 0.030), (3, extra, 0.70, 0.022)):
                            lit(7, [(c, a * f_, k) for (c, a, k), f_ in zip(keys_(a_, col), rise)], stand, E * b_, cl, " ".join(filter(None, cores[d_])))
                        belt(7, 5.6, 2.3, 0.85, lambda k: (by - E * (0.30 + 0.2 * (k % 2)), ell8(0.55 * E, 0.17 * E, -0.35), 0.10, 0.85, blend(extra, [255] * 3, 0.3)))
                        rim(blend(extra, [255] * 3, 0.3), shade_((0.07, 0.27, 0.43)), 1.0, 0.7, 0.028, 0.008)
                    elif kind == "garden":                 # three sets of sun spots, each sways a little differently
                        lit(6, keys_(1.0, LEAF), stand, E * 0.14, cl, bar8(w_ + 0.3 * E, -1.25, -0.50))
                        lit(6, keys_(1.0, SHADE), stand, E * 0.12, cl, bar8(w_ + 0.3 * E, -0.15, 0.4))
                        v0 = int((x0 - left0) / E * 4.4) - 3
                        for g_ in range(3):
                            spots, halos = [], []
                            for k in range(v0, int((x0 + w_ - left0) / E * 4.4) + 4):
                                if k % 3 == g_:
                                    rad = 0.10 + 0.14 * noise(k, 1, 5)
                                    px, py = left0 - x0 + (k + 0.8 * noise(k, 2, 5)) / 4.4 * E, (-0.85 + 0.93 * noise(k, 3, 5)) * E
                                    turn = [(math.cos(c * math.pi / 8), math.sin(c * math.pi / 8)) for c in range(16)]
                                    oval = lambda rx, ry: pts8([(px + (rx * a * 0.878 - ry * b * 0.479) * E, py + (rx * a * 0.479 + ry * b * 0.878) * E) for a, b in turn])
                                    spots.append(oval(rad, rad * 0.72))
                                    halos.append(oval(rad * 1.5, rad * 1.15))
                            out_ = [_ez(_EZ_SOFT, (s_ - 0.08 - 0.14 * g_) / 0.62) if move else 1.0 for s_ in since]
                            go = lambda t: E * (0.10 * math.sin(t * 1.2 + g_ * 0.7) + 0.03 * math.sin(t * 2.7 + g_ * 2.1) - (0.30 - 0.3 * (g_ == 1) * 2) * (1 - _ez(_EZ_OUT, (t - begin[i]) / 1.1)))
                            for layer, a_, col, b_, ds in ((6, 0.6, HALO, 0.07, halos), (7, (0.95, 0.6, 0.95)[g_], extra, 0.022 + 0.010 * g_, spots)):
                                run = [(c, a * f_, k) for (c, a, k), f_ in zip(keys_(a_, col), out_)]
                                lit(layer, run, stand, E * b_, cl + sway(go, run), " ".join(ds))
                        rim(blend(extra, [255] * 3, 0.3), shade_((0.59, 0.57, 0.26)), 1.0, 0.6, 0.024, 0.007)
                    elif kind == "prism":                  # the colours gather at the two sides of a stroke, as in a lens
                        for side, cols in SPLIT:
                            for wide, col in cols:
                                at_ = lambda u_: (x0 + side * wide * E * (1 + 4.5 * (1 - u_)), by)
                                path = way(lambda t: at_(_ez((0.25, 0.1, 0.1, 1.0), (t - begin[i]) / 1.1)), 0.008 * E) if move else [(c0,) + at_(1.0)]
                                lit(6, [(c, g_ * (0.80 + (0.15 * math.exp(-max(0.0, s_) * 3) if move else 0.0)), col) for c, g_, s_ in zip(times, glow, since)], path, E * 0.010, cl, around)
                        rim([255] * 3, blend(SPLIT[1][1][2][1], [0] * 3, 0.4), 1.0, 0.4, 0.016, 0.005, 80)
                    elif kind == "lagoon":                 # two nets of light drift against each other
                        lit(6, keys_(1.0, SHALLOW), stand, E * 0.15, cl, bar8(w_ + 0.3 * E, -1.25, -0.50))
                        lit(6, keys_(1.0, DEPTH), stand, E * 0.13, cl, bar8(w_ + 0.3 * E, -0.16, 0.4))
                        out_ = [_ez(_EZ_SOFT, (s_ - 0.05) / 0.8) if move else 1.0 for s_ in since]
                        for g_, (cell, half) in enumerate(((0.36, 0.017), (0.46, 0.022))):
                            drift = (0.055 if g_ else -0.045) * E * END if move else 0.0
                            lo_, hi_ = (x0 - left0 - max(0.0, drift)) / E - 0.6, (x0 + w_ - left0 - min(0.0, drift)) / E + 0.6
                            high = cell * 0.866
                            def knot(a, b, up):            # the corners of a honeycomb, each a little off its place
                                x_ = (a + 0.5 * (b % 2)) * cell + (noise(a, b, up + 3 * g_) - 0.5) * 0.46 * cell
                                return x_, -1.1 + (b + (0.33 if up else -0.33)) * high + (noise(b, a, up + 9 + 3 * g_) - 0.5) * 0.46 * cell
                            net = []
                            for b in range(int(1.5 / high) + 2):
                                for a in range(int(lo_ / cell) - 1, int(hi_ / cell) + 2):
                                    here = knot(a, b, 1)
                                    for there_ in (knot(a, b, 0), knot(a + b % 2, b + 1, 0), knot(a + b % 2 - 1, b + 1, 0)):
                                        dx, dy = there_[0] - here[0], there_[1] - here[1]
                                        long_ = math.hypot(dx, dy) or 1.0
                                        nx_, ny_ = -dy / long_ * half, dx / long_ * half
                                        bow = (noise(a, b, dx) - 0.5) * 0.35
                                        mx_, my_ = -dy * bow, dx * bow
                                        P = lambda q_, n_: "%d %d" % (round((here[0] + dx * q_ + mx_ * min(1, q_ * (1 - q_) * 9) + nx_ * n_) * E * 8), round((here[1] + dy * q_ + my_ * min(1, q_ * (1 - q_) * 9) + ny_ * n_) * E * 8))
                                        net.append("m %s b %s %s %s l %s b %s %s %s" % (P(0, 1.5), P(0.3, 0.35), P(0.7, 0.35), P(1, 1.5), P(1, -1.5), P(0.7, -0.35), P(0.3, -0.35), P(0, -1.5)))
                            go = lambda t: E * (0.10 * math.sin(t * 0.8 + g_ * 2) + (0.35 if g_ else -0.35) * (1 - _ez(_EZ_OUT, (t - begin[i]) / 1.1)))
                            path = [(c0, left0, by), (c1, left0 + drift, by)] if move else [(c0, left0, by)]
                            for a_, col, b_ in ((0.5, blend(extra, text_, 0.1), 0.040), (0.6 if g_ else 0.85, extra, 0.011)):
                                run = [(c, a * f_, k) for (c, a, k), f_ in zip(keys_(a_, col), out_)]
                                lit(7, run, path, E * b_, cl + sway(go, run), " ".join(net))
                        rim(blend(extra, [255] * 3, 0.5), shade_((0.59, 0.44, 0.15)), 1.0, 0.55, 0.024, 0.007)
                    elif kind == "sapphire":               # a star of light, always by the word being said
                        for y0_, y1_, col, a_, b_ in ((-1.25, -0.58, TOP_, 1.0, 0.11), (-0.42, -0.20, DEEP_, 0.85, 0.09), (-0.10, 0.45, FOOT_, 0.95, 0.08)):
                            lit(6, keys_(a_, col), stand, E * b_, cl, bar8(w_ + 0.3 * E, y0_, y1_))
                        def star(t):
                            if not move:
                                return ((left0 + right0) / 2.0, by - 0.40 * E)
                            x_ = left0 - 1.2 * E
                            for j_ in r:
                                x_ += (place[next(q for a, b, _u, q in U if a == j_)] + word_w(txts[j_], z) / 2.0 + 0.12 * E - x_) * _ez((0.35, 0.0, 0.12, 1.0), (t - begin[j_]) / 1.0)
                            return (x_ + 0.10 * E * math.sin(t * 1.1), by - E * 0.40)
                        turn = lambda a, rx, ry: [(rx * math.cos(a), rx * math.sin(a)), (-ry * math.sin(a), ry * math.cos(a)), (-rx * math.cos(a), -rx * math.sin(a)), (ry * math.sin(a), -ry * math.cos(a))]
                        rays = lambda long_, wide: " ".join(pts8([(a * E, b * E) for a, b in turn(0.16 + k * math.pi / 3, long_, wide)]) for k in range(3))
                        for reach, a_, col, b_, ds in ((1.1, 0.75, extra, 0.17, ell8(0.62 * E, 0.50 * E)), (2.4, 0.9, blend(extra, [255] * 3, 0.52), 0.035, rays(2.3, 0.075)),
                                                       (2.0, 1.0, [255] * 3, 0.008, rays(1.9, 0.032)), (0.3, 1.0, [255] * 3, 0.045, ell8(0.13 * E, 0.13 * E))):
                            path = way(star, E * (0.022 + 0.25 * b_)) if move else [(c0,) + star(0.0)]
                            near = lambda x_: x0 - reach * E < x_ < x0 + w_ + reach * E
                            if len(path) == 1:
                                if near(path[0][1]):
                                    lit(7, keys_(a_, col), path, E * b_, cl, ds)
                                continue
                            for a, b in zip(path, path[1:]):
                                if near(a[1]) or near(b[1]) or min(a[1], b[1]) < x0 < max(a[1], b[1]):
                                    lit(7, keys_(a_, col), [a, b], E * b_, cl, ds)
                        rim(blend(extra, [255] * 3, 0.65), shade_((0.42, 0.29, 0.22)), 1.0, 0.65, 0.026, 0.007)
                    elif kind == "champagne":              # two sheets of bubbles, one faster; they rush up as the word comes
                        lit(6, keys_(1.0, extra), stand, E * 0.10, cl, bar8(w_ + 0.3 * E, -1.25, -0.58))
                        lit(6, keys_(1.0, FOOT_), stand, E * 0.15, cl, bar8(w_ + 0.3 * E, -0.20, 0.4))
                        for g_, speed in enumerate((0.20, 0.36)):
                            climb = speed * END if move else 0.0
                            thick = 20.0                   # bubbles for one em of width and height
                            white, inner = [], []
                            v0 = int(math.floor((x0 - left0) / E * 5)) - 1
                            for a in range(v0, int((x0 + w_ - left0) / E * 5) + 2):
                                for b in range(int((1.15 + climb) * thick / 5) + 1):
                                    rad = (0.012 + 0.020 * noise(a, b, 21 + g_) ** 1.6) * E
                                    px = left0 - x0 + (a + noise(a, b, 23 + g_)) / 5.0 * E
                                    py = (-1.0 + (b + noise(a, b, 25 + g_)) * 5 / thick) * E
                                    dot = lambda ox, oy, r_: "m %d %d l " % (round((ox + r_) * 8), round(oy * 8)) + " ".join("%d %d" % (round((ox + r_ * math.cos(c * math.pi / 4)) * 8), round((oy + r_ * math.sin(c * math.pi / 4)) * 8)) for c in range(1, 8))
                                    white.append(dot(px, py, rad))
                                    inner.append(dot(px + rad * 0.22, py + rad * 0.25, rad * 0.55))
                            rush = "\\org(%s,%s)\\frz%.3f\\t(0,1300,0.35,\\frz0)" % (num(x0 + w_ / 2.0 - 40 * E), num(by), -math.degrees(0.8 / 40.0)) if move else ""
                            path = [(c0, x0, by), (c1, x0, by - climb * E)] if move else stand
                            for layer, a_, col, b_, ds in ((7, 0.95, blend(extra, [255] * 3, 0.8), 0.005, white), (8, 0.75, blend(FOOT_, text_, 0.35), 0.006, inner)):
                                lit(layer, keys_(a_, col), path, E * b_, cl + rush, " ".join(ds))
                        rim([255] * 3, shade_((0.20, 0.435, 0.58)), 1.0, 0.55, 0.026, 0.007)
                    elif kind == "window":                 # stripes of sun, slim first, then wide
                        lit(6, keys_(0.8, DUSK), stand, E * 0.15, cl, bar8(w_ + 0.3 * E, -0.30, 0.4))
                        drift = lambda t: (x0, by + E * (-0.05 + 0.045 * math.sin(t * 0.8) + 0.02 * t))
                        path = way(drift, 0.008 * E) if move else [(c0,) + drift(0.0)]
                        gap = 0.34
                        for half, col, b_, a_, wait in ((1.12, WARM, 0.050, 0.9, 0.34), (0.80, text_, 0.026, 1.0, 0.20), (0.45, blend(text_, [255] * 3, 0.8), 0.030, 0.9, 0.06)):
                            ds = []
                            for k in range(-4, int((w_ / E * 0.26 + 1.3) / gap) + 4):
                                f_ = lambda v, o: (-0.35 + k * gap + o * gap * 0.36 - 0.26 * v) * E
                                ds.append(pts8([(-0.3 * E, f_(-0.3, -half)), (w_ + 0.3 * E, f_(w_ / E + 0.3, -half)), (w_ + 0.3 * E, f_(w_ / E + 0.3, half)), (-0.3 * E, f_(-0.3, half))]))
                            out_ = [_ez(_EZ_SOFT, (s_ - wait) / 0.42) if move else 1.0 for s_ in since]
                            lit(7, [(c, a * o_, k) for (c, a, k), o_ in zip(keys_(a_, col), out_)], path, E * b_, cl, " ".join(ds))
                        rim([255] * 3, [c * 0.5 for c in extra], 1.0, 0.5, 0.022, 0.007)
                    elif kind == "velvet":                 # the pile is dark where it is looked at straight, bright at the sides
                        out_ = [0.35 + 0.65 * f_ for f_ in rise]
                        for d_, col, a_, b_ in ((1, PILE[0], 0.95, 0.022), (2, PILE[1], 0.80, 0.026)):
                            lit(6, [(c, a * o_, k) for (c, a, k), o_ in zip(keys_(a_, col), out_)], stand, E * b_, cl, " ".join(filter(None, cores[d_])))
                        def stroke(k):
                            vs = [-1.4 + 0.2 * h for h in range(15)]
                            f_ = lambda v, o: (-0.52 + 0.05 * (k % 3) + 0.22 * math.sin(v * 1.6) + o * math.exp(-(v / 0.75) ** 2)) * E
                            return by, pts8([(v * E, f_(v, -0.11)) for v in vs] + [(v * E, f_(v, 0.13)) for v in vs[::-1]]), 0.055, 0.85, SHEEN_
                        belt(7, 3.3, 1.7, 1.45, stroke)
                        rim(extra, shade_((0.23, 0.0625, 0.33)), 1.0, 0.6, 0.030, 0.011)
                    elif kind == "duo":                    # the lamps stand across from each other and turn into place
                        for from_, rows in LAMPS:
                            for wide, b_, col in rows:
                                def spot(t):
                                    a_ = math.radians(from_ + (110 * (1 - _ez(_EZ_OUT, (t - begin[i]) / 1.2)) + 14 * math.sin(t * 1.1) if move else 0.0))
                                    return (x0 + math.cos(a_) * wide * E, by + math.sin(a_) * wide * E)
                                path = way(spot, E * max(0.004, 0.12 * wide)) if move else [(c0,) + spot(0.0)]
                                lit(7, keys_(0.95, col), path, E * b_, cl, around)
                    elif kind == "heat":                   # it spreads from the middle of the word, then cools a little
                        n_ = max(1, int(round(w_ / E / 1.15)))
                        for m_, (size_, col, b_) in enumerate(WARMTH):
                            for k in range(n_):
                                run = keys_(1.0, col)
                                def warm(t, a):
                                    s_ = t - begin[i]
                                    return 100 * ((_ez((0.2, 0.7, 0.1, 1.0), (s_ - 0.03) / 0.75) * (0.78 + 0.22 * math.exp(-max(0.0, s_ - 0.7) * 1.1)) if move else 0.86) + (0.045 * math.sin(t * 1.7 + m_ * 0.9 + k * 2 + a) * min(1.0, max(0.0, s_) * 2) if move else 0.0)) + 0.5
                                lit(6, run, [(c0, x0 + w_ * (k + 0.5) / n_, by - 0.34 * E)], E * b_, cl + act(run, ("\\fscx%.3f", lambda t: warm(t, 0.0), 0.8), ("\\fscy%.3f", lambda t: warm(t, 2.0), 0.8),
                                    *([("\\frz%.3f", lambda t: 7 * math.sin(t * 1.1 + k * 2 + m_ * 0.6), 0.5)] if move else [])), blob(1.02 * size_, 0.63 * size_, k * 2.0 + m_ * 0.35))
                        rim(blend(text_, [255] * 3, 0.75), [c * 0.45 for c in extra], 0.9, 0.5, 0.022, 0.006)
                    elif kind == "iris":                   # one film of colour runs behind the whole line
                        drift = 0.42 * END if move else 0.0
                        path = [(c0, left0, by), (c1, left0 - drift * E, by)] if move else [(c0, left0, by)]
                        v0, v1 = (x0 - left0) / E - 0.3, (x0 + w_ - left0) / E + 0.3 + drift
                        vs = [v0 + (v1 - v0) * h / float(int((v1 - v0) / 0.10) + 1) for h in range(int((v1 - v0) / 0.10) + 2)]
                        wave_ = lambda v: 0.17 * math.sin(v * 2.3) + 0.09 * math.sin(v * 4.7 + 1) + 0.05 * math.sin(v * 8.3 + 2)
                        for y0_, y1_, col, b_ in FILM:
                            run = keys_(1.0, col)
                            come = drop(run, lambda t: -0.9 * (1 - _ez(_EZ_OUT, (t - begin[i]) / 1.3)))
                            lit(6, run, path, E * b_, cl + come, " ".join(pts8([(v * E, (-1.3 + 0.8 * k + y0_ + wave_(v)) * E) for v in vs] + [(v * E, (-1.3 + 0.8 * k + y1_ + wave_(v)) * E) for v in vs[::-1]]) for k in range(-1, 4) if -1.36 < -1.3 + 0.8 * k + y1_ and -1.3 + 0.8 * k + y0_ < 1.61))
                        rim([255] * 3, [c * k for c, k in zip(extra, (0.5, 0.44, 0.34))], 1.0, 0.6, 0.024, 0.006)
                    elif kind == "ink":                    # one drop after the other, each opens and sinks
                        n_ = max(2, int(round(w_ / E / 0.62)))
                        for size_, col, a_, b_ in DROP + ((0.38, extra, 0.85, 0.045),):
                            for k in range(n_):
                                pink = size_ == 0.38
                                open_ = lambda t: 1 - math.exp(-max(0.0, t - begin[i] - 0.08 - min(0.08, 0.3 / n_) * k) * 2.0) if move else 1.0
                                run = [(c, a * (open_(t) if pink else min(1.0, open_(t) * 9)), v) for (c, a, v), t in zip(keys_(a_, col), T)]
                                at_ = (x0 + w_ * (k + 0.5) / n_ + (0.17 * E if pink else 0.0), by - (0.18 if pink else 0.14 - 0.08 * (1 - size_)) * E)
                                come = drop(run, lambda t: -0.52 * (1 - open_(t)) + 0.045 * math.sin(t * 0.9 + k * 1.9), ("\\fscx%.3f", lambda t: 100 * (0.09 + 0.91 * open_(t)) * (1 + (0.06 * math.sin(t * 1.3 + k * 2) if move else 0.0)), 0.8),
                                            ("\\fscy%.3f", lambda t: 100 * (0.09 + 0.91 * open_(t)) * (1 + (0.06 * math.sin(t * 1.6 + k + 1) if move else 0.0)), 0.8))
                                lit(7 if pink else 6, run, [(c0,) + at_], E * b_, cl + come, blob(0.47 * size_, 0.376 * size_, k * 2.4 + size_ + (2 if pink else 0)))
                        rim([255] * 3, shade_((0.50, 0.25, 0.35)), 1.0, 0.5, 0.026, 0.007)
                    elif kind == "polar":                  # the curtain rises on a line of light and drifts
                        lit(6, keys_(1.0, extra), stand, E * 0.10, cl, bar8(w_ + 0.3 * E, -1.25, -0.58))
                        drift = 0.38 * END if move else 0.0
                        base_y = by - 0.17 * E
                        path = [(c0, left0, base_y), (c1, left0 - drift * E, base_y)] if move else [(c0, left0, base_y)]
                        v0, v1 = (x0 - left0) / E - 0.3, (x0 + w_ - left0) / E + 0.3 + drift
                        vs = [v0 + (v1 - v0) * h / float(int((v1 - v0) / 0.14) + 1) for h in range(int((v1 - v0) / 0.14) + 2)]
                        foot_ = lambda v: 0.12 * math.sin(v * 1.5) + 0.06 * math.sin(v * 3.6 + 1)
                        sheet = lambda up, down: pts8([(v * E, (foot_(v) + up) * E) for v in vs] + [(v * E, (foot_(v) + down) * E if down < 0.5 else 0.7 * E) for v in vs[::-1]])
                        lit(6, keys_(1.0, SEA_), path, E * 0.035, cl, sheet(0.05, 1.0))
                        up_ = lambda t: 100 * _ez((0.2, 0.7, 0.1, 1.0), (t - begin[i]) / 1.2) + 0.5 if move else 100.0
                        for g_ in range(4):                # four sets of rays, each brightens in its own time
                            rays = []
                            for k in range(int(v0 / 0.085) - 1, int(v1 / 0.085) + 2):
                                if int(noise(k, 1, 31) * 4) == g_:
                                    v, tall = (k + 0.4 * noise(k, 2, 31)) * 0.085, 0.24 + 0.34 * noise(k, 3, 31)
                                    rays.append(pts8([(v * E, foot_(v) * E), ((v + 0.075) * E, foot_(v) * E), ((v + 0.052) * E, (foot_(v) - tall) * E), ((v + 0.022) * E, (foot_(v) - tall) * E)]))
                            run = [(c, a * (0.72 + 0.28 * math.sin(t * 1.7 + g_ * 1.6) if move else 0.85), v) for (c, a, v), t in zip(keys_(0.95, blend(text_, [255] * 3, 0.82 if g_ % 2 else 0.45)), T)]
                            lit(7, run, path, E * 0.020, cl + act(run, ("\\fscy%.3f", up_, 0.8)), " ".join(rays))
                        lit(7, [(c, a * f_, k) for (c, a, k), f_ in zip(keys_(1.0, [255] * 3), rise)], path, E * 0.020, cl, sheet(-0.075, 0.03))
                        rim(blend(text_, [255] * 3, 0.94), [c * k for c, k in zip(SEA_, (0.53, 0.52, 0.40))], 1.0, 0.55, 0.026, 0.007)
                    elif kind == "gloss":                  # a dark middle, bright above and below: wet, thick lacquer
                        drift = 0.64 * END if move else 0.0
                        path = [(c0, left0, by), (c1, left0 - drift * E, by)] if move else [(c0, left0, by)]
                        v0, v1 = (x0 - left0) / E - 0.3, (x0 + w_ - left0) / E + 0.3 + drift
                        vs = [v0 + (v1 - v0) * h / float(int((v1 - v0) / 0.2) + 1) for h in range(int((v1 - v0) / 0.2) + 2)]
                        for y0_, y1_, col, a_, b_ in ((-0.40, -0.10, shade_((0.734, 0.34, 0.83)), 1.0, 0.055), (-0.08, 1.2, blend(text_, extra, 0.45), 1.0, 0.040),
                                                      (-1.4, -0.47, blend(text_, extra, 0.64), 1.0, 0.012), (-1.4, -0.57, extra, 0.92, 0.030)):
                            run = keys_(a_, col)
                            come = drop(run, lambda t: -0.55 * (1 - _ez(_EZ_OUT, (t - begin[i]) / 1.2)))
                            lit(6, run, path, E * b_, cl + come, pts8([(v * E, (y0_ + 0.055 * math.sin(v * 1.25)) * E) for v in vs] + [(v * E, (y1_ + 0.055 * math.sin(v * 1.25)) * E) for v in vs[::-1]]))
                        pane = lambda o_, wide: pts8([((o_ + a) * E, b * E) for a, b in ((0.18, -1.1), (0.18 + wide, -1.1), (wide - 0.18, 0.3), (-0.18, 0.3))])
                        belt(7, 8.4, 2.7, 1.3, lambda k: (by, pane(0.0, 0.20) + " " + pane(0.29, 0.06), 0.010, 0.95, extra))
                        rim([255] * 3, shade_((0.42, 0.0, 0.49)), 1.0, 0.65, 0.024, 0.005)
                    elif kind in MOVES:                    # once the word stands: light goes over it
                        if kind == "beam":
                            belt(7, 1.45, 0.55, 0.4, lambda k: (by, pts8([(-0.10 * E, -1.2 * E), (0.10 * E, -1.2 * E), (0.10 * E, 0.5 * E), (-0.10 * E, 0.5 * E)]), 0.055, 0.95, [255] * 3))
                        elif kind in ("stand", "spin"):
                            belt(7, 8.4, 3.0, 0.8, lambda k: (by, pts8([(0.16 * E, -1.1 * E), (0.36 * E, -1.1 * E), (0.04 * E, 0.4 * E), (-0.16 * E, 0.4 * E)]), 0.025, 0.9, [255] * 3))
                        elif kind == "drop":
                            belt(7, 1.5, 0.35, 0.6, lambda k: (by - (0.53 + 0.04 * math.sin(k * 2.1)) * E, ell8(0.42 * E, 0.048 * E, -0.04), 0.022, 0.9, [255] * 3))
                        elif kind == "rush":
                            belt(7, 8.4, 5.0, 0.8, lambda k: (by, pts8([(0.16 * E, -1.1 * E), (0.40 * E, -1.1 * E), (0.08 * E, 0.4 * E), (-0.16 * E, 0.4 * E)]), 0.025, 0.9, [255] * 3))
                        elif kind == "twist":              # its back shines through, a soft light climbs up
                            belt(6, 2.4, 0.5, 0.9, lambda k: (by, pts8([(0.0, -1.2 * E), (0.32 * E, -1.2 * E), (-0.07 * E, 0.4 * E), (-0.39 * E, 0.4 * E)]), 0.09, 0.75, blend(extra, [255] * 3, 0.3)))
                            for lap in range(int(END / 3.4) + 2 if move else 1):
                                up_ = lambda t: by + E * (0.45 - ((t - (x0 - left0) / E * 0.08 + 1.2) / 3.4 - lap) * 1.8)
                                on_ = [c for c, t in zip(times, T) if by - 1.3 * E < up_(t) < by + 0.5 * E]
                                ds = pts8([(-0.2 * E, 0.09 * E), (w_ + 0.2 * E, (0.09 - 0.12 * w_ / E) * E), (w_ + 0.2 * E, (-0.05 - 0.12 * w_ / E) * E), (-0.2 * E, -0.05 * E)])
                                if len(on_) > 1:
                                    a, b = on_[0], on_[-1]
                                    lit(7, [v for v in keys_(0.7, [255] * 3) if a <= v[0] <= b], [(a, x0, up_((a - c0) / 100.0)), (b, x0, up_((b - c0) / 100.0))] if move else [(a, x0, by - 0.45 * E)], E * 0.045, cl, ds)
                        elif kind == "brake":
                            belt(7, 8.4, 5.0, 0.8, lambda k: (by, pts8([(0.16 * E, -1.1 * E), (0.29 * E, -1.1 * E), (-0.03 * E, 0.4 * E), (-0.16 * E, 0.4 * E)]), 0.025, 0.8, [255] * 3))
                        elif kind == "orbit":              # daylight wanders over it
                            belt(7, 8.4, 2.7, 1.2, lambda k: (by - 0.45 * E, ell8(0.60 * E, 0.58 * E), 0.17, 0.95, [255] * 3))
                        elif kind == "ripple":             # bright lines of water, slowly moving
                            drift, down = (0.35 * END, 0.07 * END) if move else (0.0, 0.0)
                            v0, v1 = (x0 - left0) / E - 0.3, (x0 + w_ - left0) / E + 0.3 + drift
                            vs = [v0 + (v1 - v0) * h / float(int((v1 - v0) / 0.16) + 1) for h in range(int((v1 - v0) / 0.16) + 2)]
                            wave_ = lambda n_, v, side: (0.2 * n_ + 0.035 * math.sin(v * 4.2 + n_) + side * 0.017 * (1 + 0.75 * math.sin(v * 2.1 + n_ * 1.7))) * E
                            ds = " ".join(pts8([(v * E, wave_(n_, v, -1)) for v in vs] + [(v * E, wave_(n_, v, 1)) for v in vs[::-1]]) for n_ in range(-4 - int(math.ceil(down / 0.2)), 2))
                            lit(7, keys_(0.8, [255] * 3), [(c0, left0, by), (c1, left0 - drift * E, by + down * E)] if move else [(c0, left0, by)], E * 0.014, cl, ds)
                        elif kind == "pour":               # soft lights keep rising inside the letters
                            for g_ in range(3):
                                ds = " ".join(pts8([(((0.12 + 0.24 * n_) + 0.13 * math.cos(c * math.pi / 6)) * E, (0.10 * math.sin(c * math.pi / 6) + 0.05 * math.sin(n_ * 2.3)) * E) for c in range(12)]) for n_ in range(g_, int(w_ / E / 0.24) + 1, 3))
                                for lap in range(int(END / 2.9) + 2 if move else 1):
                                    up_ = lambda t: by + E * (0.45 - ((t + 0.97 * g_) / 2.9 - lap) * 1.7) if move else by + E * (0.05 - 0.36 * g_)
                                    on_ = [c for c, t in zip(times, T) if by - 1.2 * E < up_(t) < by + 0.44 * E]
                                    if len(on_) > 1:
                                        a, b = on_[0], on_[-1]
                                        lit(7, [v for v in keys_(0.9, blend(extra, [255] * 3, 0.8)) if a <= v[0] <= b], [(a, x0, up_((a - c0) / 100.0)), (b, x0, up_((b - c0) / 100.0))] if move else [(a, x0, up_(0.0))], E * 0.045, cl, ds)
                        elif kind == "zip":                # the line keeps opening: two lights part from the middle
                            ds = pts8([(-0.2 * E, -0.035 * E), (w_ + 0.2 * E, -0.035 * E), (w_ + 0.2 * E, 0.035 * E), (-0.2 * E, 0.035 * E)])
                            for lap in range(int(END / 2.4) + 2 if move else 1):
                                go = land + 0.1 + 2.4 * lap if move else 0.0
                                on_ = [c for c, t in zip(times, T) if go <= t <= go + 1.1] if move else times
                                if len(on_) > 1:
                                    a, b = on_[0], on_[-1]
                                    run = [(c, v * (min(1.0, (t - go) * 8) * max(0.0, 1 - (t - go) / 1.1) if move else 0.6), col) for (c, v, col), t in zip(keys_(1.0, [255] * 3), T) if a <= c <= b]
                                    for side in (-1, 1):
                                        lit(7, run, [(a, x0, by - 0.35 * E), (b, x0, by - 0.35 * E + side * 0.62 * E)] if move else [(a, x0, by - 0.35 * E + side * 0.02 * E)], E * 0.022, cl, ds)
                        elif kind == "fold":               # light runs over the sheet and bends at the crease
                            belt(7, 8.4, 2.7, 1.3, lambda k: (by - 0.364 * E, pts8([(0.0, 0.0), (0.50 * E, -0.84 * E), (0.85 * E, -0.84 * E), (0.45 * E, 0.0), (0.20 * E, 0.86 * E), (-0.10 * E, 0.86 * E)]), 0.03, 0.85, [255] * 3))
                        elif kind == "slice":              # a spark keeps running along the cut
                            tilt = -0.16 * min(1.0, 2.2 * E / w_)
                            vs = [v / 6.0 for v in range(-6, 7)]
                            ds = pts8([(1.1 * v * E, (1.1 * tilt * v - 0.075 * (1 - v * v) ** 0.7) * E) for v in vs] + [(1.1 * v * E, (1.1 * tilt * v + 0.075 * (1 - v * v) ** 0.7) * E) for v in vs[::-1][1:-1]])
                            cut_y = lambda x_: by - 0.36 * E + tilt * (x_ - x0 - w_ / 2.0)
                            for lap in range(int(END / 3.4) + 2 if move else 1):
                                at_ = lambda t: x0 - 1.2 * E + 5.6 * E * (t - land - 0.25 - 3.4 * lap) if move else x0 + 0.7 * w_
                                on_ = [c for c, t in zip(times, T) if x0 - 1.2 * E < at_(t) < x0 + w_ + 1.2 * E]
                                if len(on_) > 1:
                                    a, b = on_[0], on_[-1]
                                    xa, xb = at_((a - c0) / 100.0), at_((b - c0) / 100.0)
                                    lit(7, [v for v in keys_(1.0, [255] * 3) if a <= v[0] <= b], [(a, xa, cut_y(xa)), (b, xb, cut_y(xb))] if move else [(a, xa, cut_y(xa))], E * 0.020, cl, ds)
                        elif kind in ("reel", "swing"):    # the light keeps rolling over the wheel; it slides up and down the sign
                            every = 3.1 if kind == "reel" else 2.6
                            ds = pts8([(-0.2 * E, -0.06 * E), (w_ + 0.2 * E, -0.06 * E), (w_ + 0.2 * E, 0.06 * E), (-0.2 * E, 0.06 * E)])
                            for lap in range(int(END / every) + 2 if move else 1):
                                def up_(t):
                                    f_ = (t - (x0 - left0) / E * 0.10 + 1.2) / every - lap
                                    return by + E * (-1.15 + 1.6 * (f_ if kind == "reel" or lap % 2 == 0 else 1 - f_))
                                on_ = [c for c, t in zip(times, T) if by - 1.15 * E < up_(t) < by + 0.45 * E] if move else times
                                if len(on_) > 1:
                                    a, b = on_[0], on_[-1]
                                    lit(7, [v for v in keys_(0.9, [255] * 3) if a <= v[0] <= b], [(a, x0, up_((a - c0) / 100.0)), (b, x0, up_((b - c0) / 100.0))] if move else [(a, x0, by - 0.42 * E)], E * 0.030, cl, ds)
                        elif kind == "block":
                            belt(7, 8.4, 3.0, 0.9, lambda k: (by, pts8([(0.16 * E, -1.1 * E), (0.36 * E, -1.1 * E), (0.04 * E, 0.4 * E), (-0.16 * E, 0.4 * E)]) + " " + pts8([(-0.16 * E, -1.1 * E), (-0.11 * E, -1.1 * E), (-0.43 * E, 0.4 * E), (-0.48 * E, 0.4 * E)]), 0.025, 0.85, [255] * 3))
                        elif kind == "jelly":
                            belt(7, 4.2, 0.9, 1.1, lambda k: (by, ell8(0.62 * E, 0.045 * E, -0.10) if k % 2 else pts8([(0.10 * E, -1.0 * E), (0.20 * E, -1.0 * E), (0.02 * E, 0.3 * E), (-0.08 * E, 0.3 * E)]), 0.03, 0.55, [255] * 3))
                    else:                                  # lamp
                        rim([255] * 3, [c * 0.42 for c in OFF], 0.75, 0.55, 0.022, 0.008, 55, [1 - 0.55 * k_ for k_ in on])
                        flash = [math.exp(-max(0.0, t - said[i] - 0.05) * 3) if move else 0.0 for t in T]
                        lit(3, [(c, g_ * k_ * (0.10 + 0.26 * f_), blend(extra, text_, 0.1)) for c, g_, k_, f_ in zip(times, glow, on, flash)], stand, E * 0.12, "", dr8(0, 0))
                        for n_, (d_, mix, b_, wait) in enumerate(((0, 0.45, 0.018, 0.12), (1, 0.8, 0.020, 0.06), (2, 1.0, 0.022, 0.0))):
                            up = [_ez(_EZ_SOFT, (t - said[i] + 0.13 - wait) / 0.34) if move else k_ for t, k_ in zip(T, on)]
                            lit(9, [(c, g_ * k_, blend(extra, text_, mix)) for c, g_, k_ in zip(times, glow, up)], stand, E * b_, cl, " ".join(filter(None, cores[d_])))
                    # a glint: over the metal, and through the soft colours
                    if kind in ("titan", "aurora", "prism") and move:
                        speed, every = (4.6, 3.6) if kind == "titan" else (3.2, 4.2) if kind == "prism" else (2.4, 4.2)
                        ds = pts8([(-0.05 * E, -1.1 * E), (0.14 * E, -1.1 * E), (-0.16 * E, 0.3 * E), (-0.35 * E, 0.3 * E)]) if kind != "aurora" else ell8(0.9 * E, 0.12 * E, -0.12)
                        for lap in range(int(END / every) + 1):
                            go = row0 + (0.5 if kind == "aurora" else 0.75) + lap * every
                            at_ = lambda t: left0 - 1.0 * E + speed * E * (t - go)
                            on_ = [c for c, t in zip(times, T) if x0 - 1.2 * E < at_(t) < x0 + w_ + 1.2 * E and t > go]
                            if len(on_) > 1:
                                a, b = on_[0], on_[-1]
                                y_ = by if kind != "aurora" else by - 0.62 * E
                                lit(7, [k for k in keys_(1.0 if kind == "titan" else 0.9, [255] * 3) if a <= k[0] <= b], [(a, at_((a - c0) / 100.0), y_), (b, at_((b - c0) / 100.0), y_)], E * (0.09 if kind == "aurora" else 0.05), cl, ds)
                continue
            if FLOW:                                       # the letter forms out of its pieces
                stay = c1 - int(gone * 100)
                for i, m, u, q in U:
                    lag, k_ = pace[i]
                    v, x0, here_ = seen[q], place[q], written(place[q], by, z)
                    flows = [_flow(base_f, ch) if not heavy else None for ch in u]
                    gems = [_gem(base_f, ch) if not heavy else None for ch in u]
                    keys_ = [(c, p[2], p[3]) for c, p in zip(times, v)]
                    t0 = c0 + (begin[i] + 0.8 * lag * m * k_) * 100      # the first piece sets off (hundredths)
                    if kind == "smoke":
                        live(5, c0, [(c, a, f, text_) for c, a, f in keys_], here_, u)
                    if not all(flows) or not all(gems):
                        if kind != "smoke":                # another font: polished metal or ice, the light passing down
                            low = {"dust": 0.45, "mercury": 0.62, "mirror": 0.62, "frost": 0.55}[kind]
                            polished(here_, keys_, u, by - E * 0.95, by + E * 0.27, by, lambda f, k: low + (1 - low) * math.cos((f * 1.15 - 0.1 + 0.8 * (1 - _ez(_EZ_CLEAR, (T[k] - begin[i]) / 1.2))) * math.pi))
                        continue
                    k8 = E * 8 / 1000.0
                    at_, xs = 0.0, []
                    for ch in u:
                        xs.append(at_)
                        at_ += unit_w(ch, base_f, z)
                    stand = "\\pos(%s,%s)" % (num(x0), num(by))
                    rnd = random.Random(ord(u[0]) * 131 + q)          # the same letter at the same place always flies the same way
                    inner = lambda n_: " ".join(filter(None, (rings8(gm[1][n_], x_ * 8, E) for gm, x_ in zip(gems, xs))))
                    if not move:                           # without movement: just the finished letter
                        t0 = c0 - 100
                    def life(a0, tone, rise, top_=1.0):
                        """Colour and strength of a piece from a0 to the end: tone(seconds) -> colour."""
                        if not move:
                            return [(c, p[2] * top_, tone((c - c0) / 100.0)) for c, p in list(zip(times, v))[::4] if c < c1] + [(c1, v[-1][2] * top_, tone((c1 - c0) / 100.0))]
                        at = sorted(set([a0, min(stay, a0 + rise)] + list(range(a0 + rise, stay, 24)) + [stay, c1]))
                        return [(c, 0.0 if c == a0 and a0 > c0 or c == c1 and gone else top_, tone((c - c0) / 100.0)) for c in at if a0 <= c <= c1]
                    if kind == "dust":
                        live(5, c0, [(c, a, f, text_) for c, a, f in keys_], here_, u)
                        for n_, a_ in ((0, 0.12), (3, 0.42)):
                            live(5, c0, [(c, a, f + E * 0.014, ramp(TONES, 0.56 + a_)) for c, a, f in keys_], "\\pos(%s,%s)" % (num(x0 - E * 0.004), num(by - E * 0.005)), "{\\p4}" + inner(n_))
                        for fl, x_ in zip(flows, xs):
                            for n_, g in enumerate(fl[0]):
                                if not g:
                                    continue
                                a0 = max(c0, min(stay - 8, int(round(t0 + n_ * 1.3 * k_))))
                                mx, my = sum(g[0::3]) / (len(g) / 3.0) * E / 1000.0 + x0 + x_, sum(g[1::3]) / (len(g) / 3.0) * E / 1000.0 + by
                                ph, side = rnd.random() * 6.28, rnd.choice((-1, 1))
                                # they glitter, and now and then a shine runs over the line
                                tone = lambda s_, mx=mx, ph=ph: ramp(TONES, 0.66 + 0.22 * math.cos(ph + s_ * 2.6) + 0.6 * math.exp(-(((s_ * 0.40 + mx / (E * 17.0)) % 1 - 0.5) / 0.05) ** 2))
                                ds = square8(g, x_ * 8, k8)
                                if move:
                                    fly(6, a0, c1, min(stay, a0 + int(62 * k_)), x0, by, mx, my, rnd.uniform(0.25, 0.75) * E, rnd.uniform(-0.42, 0.12) * E, side * rnd.uniform(18, 42), 0.42, life(a0, tone, 12), (E * 0.012, 0.4), ds)
                                else:
                                    live(6, c0, [(c, a, 0.0, col) for c, a, col in life(c0, tone, 12)], stand, "{\\p4}" + ds)
                    elif kind == "mercury":
                        STEPS = len(flows[0][1])
                        cols = [ramp(TONES, 0.0), ramp(TONES, 0.95), ramp(TONES, 0.86)]
                        full = next((c for c in times if c >= min(stay, t0 + 56 * k_)), c1)      # on the clock: the settled letter takes over at that very moment
                        if move:                           # drops run together; every moment is its own shape
                            edge = [max(c0, min(full, int(round(t0 + 56 * k_ * next(k for k in range(1001) if _ez(_EZ_FLOW, k / 1000.0) >= (n_ + 0.5) / (STEPS + 1.0)) / 1000.0)))) for n_ in range(STEPS)] + [full]
                            for n_ in range(STEPS):
                                if edge[n_ + 1] > edge[n_]:
                                    for d_ in range(3):
                                        ds = " ".join(filter(None, (rings8(fl[1][n_][d_], x_ * 8, E) for fl, x_ in zip(flows, xs)))) if d_ < 2 or n_ > 3 else ""
                                        if ds:
                                            lines.append("Dialogue: %d,%s,%s,S,,0,0,0,,{\\an7\\pos(%s,%s)\\1c%s&%s\\p4}%s" % (6 + d_, clock(edge[n_]), clock(edge[n_ + 1]), num(x0 - E * 0.004 * d_), num(by - E * 0.005 * d_), hexa(cols[d_]), "\\blur0.8" if d_ else "", ds))
                        melt = max(9, int(26 * k_))      # the metal shows while the drops still join, above them: no sudden change
                        come = [_ez(_EZ_SOFT, (c - full + melt) / float(melt)) for c in times]
                        some = [k for k in range(len(T)) if not move or times[k] >= full - melt]
                        if len(some) > 1:                  # the settled metal: seven depths, the light wanders in them
                            for n_, lit in ((-1, 0.0), (0, 0.45), (1, 0.93), (2, 1.0), (3, 0.40), (4, 0.74), (6, 1.0)):
                                ds = u if n_ < 0 else "{\\p4}" + inner(n_)
                                lift = (n_ + 1) * E
                                live(5 if n_ < 0 else 9 + n_, c0, [(times[k], left_ * come[k] if move else v[k][2], (0.8 if n_ >= 0 else 0.0) + v[k][3], ramp(TONES, lit + (0.16 * math.sin(T[k] * 2.2 + x0 / (E * 1.6) + n_) if 0 < lit < 0.9 and move else 0.0))) for k in some for left_ in (1 - off[k],)],
                                     here_ if n_ < 0 else "\\pos(%s,%s)" % (num(x0 - lift * 0.0012), num(by - lift * 0.0030)), ds)
                    elif kind == "mirror":
                        live(5, c0, [(c, a, f, extra) for c, a, f in keys_], here_, u)
                        for fl, x_ in zip(flows, xs):
                            for body, rim in fl[2]:
                                px, py = [a for r_ in body for a in r_[0::2]], [a for r_ in body for a in r_[1::2]]
                                mx, my = (min(px) + max(px)) / 2.0 * E / 1000.0 + x0 + x_, (min(py) + max(py)) / 2.0 * E / 1000.0 + by
                                a0 = max(c0, min(stay - 8, int(round(t0 + rnd.random() * 12 * k_))))
                                ph, turn = rnd.random() * 6.28, rnd.choice((-1, 1)) * rnd.uniform(40, 150)
                                way = (rnd.uniform(-0.5, 0.5) * E, rnd.uniform(-0.5, 0.32) * E)
                                tone = lambda s_, ph=ph, mx=mx, a0=a0: ramp(TONES, 0.56 + 0.42 * math.sin(ph + s_ * 1.5 + 6 * max(0.0, 1 - (s_ - (a0 - c0) / 100.0) / 0.5) ** 2))
                                white = lambda s_: [255] * 3
                                for lay, rs, col, top_ in ((6, body, tone, 1.0), (7, rim, white, 0.9)):
                                    if rs:
                                        ds = rings8(rs, x_ * 8, E)
                                        if move:
                                            fly(lay, a0, c1, min(stay, a0 + int(56 * k_)), x0, by, mx, my, way[0], way[1], turn, 0.40, life(a0, col, 10, top_), (0, 0), ds)
                                        else:
                                            live(lay, c0, [(c, a, 0.0, cl) for c, a, cl in life(c0, col, 10, top_)], stand, "{\\p4}" + ds)
                    elif kind == "frost":
                        live(5, c0, [(c, a, f, blend(extra, text_, 0.9)) for c, a, f in keys_], here_, u)
                        for n_, lit, b_ in ((0, 0.0, 0.006), (2, 0.38, 0.012), (4, 0.72, 0.014)):
                            live(5, c0, [(c, a, f + E * b_, ramp(TONES, lit)) for c, a, f in keys_], stand, "{\\p4}" + inner(n_))
                        for n_ in range(len(flows[0][3])):
                            ds = " ".join(filter(None, (needles8(fl[3][n_], x_ * 8, k8) for fl, x_ in zip(flows, xs))))
                            if ds:
                                a0 = max(c0, min(stay - 8, int(round(t0 + n_ * 5.2 * k_))))
                                run = life(a0, lambda s_: text_, 13)
                                live(6, c0, [(c, a, 0.3, col) for c, a, col in (run if run[0][0] <= c0 or not move else run)], stand, "{\\p4}" + ds)
                        for fl, x_ in zip(flows, xs):          # a few crystals catch the light
                            spots = [g[:2] for g in fl[3] if g]
                            for sx, sy in (rnd.sample(spots, min(2, len(spots))) if move else []):
                                a0 = int(c0 + (begin[i] + 0.8 + rnd.random() * 1.6) * 100)
                                if a0 + 40 < stay:
                                    lines.append("Dialogue: 8,%s,%s,S,,0,0,0,,{\\an7\\pos(%s,%s)\\fscx0\\fscy0\\blur0.5\\1c%s&\\t(0,180,0.6,\\fscx100\\fscy100)\\t(180,400,1.6,\\fscx0\\fscy0)\\p4}%s" % (
                                        clock(a0), clock(a0 + 40), num(x0 + x_ + sx * E / 1000.0), num(by + sy * E / 1000.0), hexa(text_), star8(E * 0.085)))
                    elif kind == "smoke" and move:
                        for fl, x_ in zip(flows, xs):          # a few soft clouds draw together where the letter will stand
                            for n_ in range(3):
                                g = sum((fl[0][c] for c in range(n_, len(fl[0]), 3)), [])[:3 * 40]
                                puffs = [g[c:c + 2] for c in range(0, len(g), 3 * 4)]
                                a0 = max(c0, int(round(t0 - 6 + n_ * 5 * k_)))
                                a1 = min(stay, a0 + int(80 * k_))
                                if not puffs or a1 - a0 < 12:
                                    continue
                                mx, my = sum(g_[0] for g_ in puffs) / len(puffs) * E / 1000.0 + x0 + x_, sum(g_[1] for g_ in puffs) / len(puffs) * E / 1000.0 + by
                                ds = " ".join(round8(g_[0] * k8 + x_ * 8, g_[1] * k8, k8 * rnd.uniform(50, 85)) for g_ in puffs)
                                third = (a1 - a0) // 3
                                fly(4, a0, a1, a1, x0, by, mx, my, rnd.uniform(-0.6, 0.1) * E, rnd.uniform(-0.12, 0.34) * E, rnd.choice((-1, 1)) * rnd.uniform(14, 34), 0.55,
                                    [(a0, 0.0, extra), (a0 + third, 0.42, extra), (a1, 0.0, extra)], (E * 0.075, E * 0.05), ds)
                continue
            for i, k0, k1, qs in draws:
                q = qs[0]
                tx = "".join(U[c][2] for c in qs)
                ts, v = times[k0:k1 + 1], seen[q][k0:k1 + 1]
                if kind == "light":
                    hi, lo = int(round(by - E * 0.95)), int(round(by + E * 0.27))
                    cut = [int(round(hi + (lo - hi) * b / float(len(METAL)))) for b in range(len(METAL) + 1)]
                    cut[0], cut[-1] = int(by - E * 1.5), int(by + E * 0.8)
                    for b, col in enumerate(METAL):
                        if cut[b + 1] > cut[b]:
                            _chain(put, 5 if b == 7 else 6, ts, [p[:5] + (0, width, (cut[b], cut[b + 1])) for p in v], (tx, z, col, False), 1.4)
                    if move:
                        x0, w_ = place[q], sum(wid[c][0] for c in qs)
                        for half, a_ in SHINE:
                            run = []
                            for ti, p in zip(range(k0, k1 + 1), v):
                                s_ = (T[ti] - begin[i]) / 0.75
                                mid = x0 - E * 0.6 + (w_ + E * 1.2) * _ez(_EZ_SHINE, s_)
                                run.append(p[:2] + (p[2] * a_,) + p[3:5] + (max(0, mid - half * E), min(width, mid + half * E), (cut[0], cut[-1])) if 0 < s_ < 1 else None)
                            _chain(put, 7, ts, run, (tx, z, acol, True), 1.4)
                    continue
                if kind in ("carve", "glass", "pearl", "ember"):
                    x0, w_ = place[q], sum(wid[c][0] for c in qs)
                    here_, solid_ = written(x0, by, z), [(c, p[2], p[3]) for c, p in zip(ts, v)]
                    since = [T[k] - begin[i] for k in range(k0, k1 + 1)]
                    top, foot = by - E * 0.95, by + E * 0.27
                if kind == "ember":                        # hot from the foot up, then only the foot stays warm
                    BANDS = 26
                    edge = [int(round(top + (foot - top) * b / float(BANDS))) for b in range(BANDS + 1)]
                    edge[0], edge[-1] = int(by - E * 1.5), int(by + E * 0.8)
                    sink = [_ez(_EZ_SOFT, (s_ - 0.16) / 0.95) if move else 1.0 for s_ in since]
                    for b in range(BANDS):
                        if edge[b + 1] > edge[b]:
                            live(5 if b == 14 else 6, c0, [(c, a, f, ramp(TONES, ((b + 0.5) / BANDS + 0.12 - 0.46 * k_) / 0.66)) for (c, a, f), k_ in zip(solid_, sink)],
                                 here_ + "\\clip(0,%d,%d,%d)" % (edge[b], width, edge[b + 1]), tx)
                    continue
                if kind == "pearl":                        # upright strips of colour; the colours move, the strips do not (a slanted clip doubled the export time)
                    live(5, c0, [(c, a, f, text_) for c, a, f in solid_], here_, tx)
                    wide_ = E * 0.075
                    turn = [0.10 * T[k] + (1.5 * (1 - _ez(_EZ_CLEAR, s_ / 1.3)) if move else 0.0) for k, s_ in zip(range(k0, k1 + 1), since)]
                    for b in range(int((w_ + E * 0.2) / wide_) + 1):
                        a_ = x0 - E * 0.1 + b * wide_
                        b_ = a_ + wide_
                        run = []
                        for (c, a, f), k_ in zip(solid_, turn):
                            q_ = ((a_ - width / 2.0) / E * 0.30 + k_) % 1 * len(SHEEN)
                            run.append((c, a, f, blend(SHEEN[int(q_) % len(SHEEN)], SHEEN[(int(q_) + 1) % len(SHEEN)], q_ - int(q_))))
                        live(6, c0, run, here_ + "\\clip(%d,%d,%d,%d)" % (round(a_), round(by - E * 1.5), round(b_), round(by + E * 0.8)), tx)
                    continue
                if kind == "carve":
                    # each letter's plain body until the word stands, then the word's
                    word = [c for j_, _m, _u, c in U if j_ == i]
                    parts_ = surfaces("".join(U[c][2] for c in word), z, False)
                    if parts_:
                        live(5, c0, [(c, a, f, ramp(TONES, 0.48)) for c, a, f in solid_], here_, tx)
                    rest_ = math.radians(-118)             # where the light comes to stand
                    spin = [rest_ - math.radians(215) * (1 - _ez((0.25, 0.6, 0.2, 1.0), (t - begin[i] - 0.03) / 1.05)) if move else rest_ for t in T]
                    if not parts_:                         # another font: polished metal, bright above, dark below, the light passing down it
                        for b in range(16):
                            hi, lo = (by - E * 1.5 if b == 0 else top + (foot - top) * b / 16.0), (by + E * 0.8 if b == 15 else top + (foot - top) * (b + 1) / 16.0)
                            live(5, c0, [(c, a, f, ramp(TONES, 0.62 + 0.38 * math.cos((b / 15.0 * 1.3 + (s_ - rest_) / 2.0) * math.pi))) for (c, a, f), s_ in zip(solid_, spin[k0:k1 + 1])],
                                 here_ + "\\clip(0,%d,%d,%d)" % (round(hi), width, round(lo)), tx)
                    elif k0 == 0 and q == word[0]:         # once a word: its sides
                        turns = next((k for k in range(last + 1) if abs(spin[k] - rest_) < 0.07), last)
                        whole_ = [(c, min(seen[c_][k][2] for c_ in word) * (1 - off[k])) for k, c in enumerate(times)]
                        stand = "\\pos(%s,%s)" % (num(place[q]), num(by))
                        for way, ds in parts_:
                            live(6, c0, [(c, a, 0.0, ramp(TONES, 0.5 + 0.5 * math.cos(way * 2 * math.pi - s_))) for (c, a), s_ in zip(whole_[:turns + 1], spin)], stand, "{\\p4}" + ds)
                        for way, ds in surfaces("".join(U[c][2] for c in word), z, False, rest_) if turns < last else ():
                            live(6, c0, [(c, a * min(1.0, (k + 1) / 6.0), 0.0, ramp(TONES, way)) for k, (c, a) in enumerate(whole_[max(0, turns - 5):])], stand, "{\\p4}" + ds)
                    continue
                if kind == "glass":
                    live(5, c0, [(c, a * 0.26, f, blend(extra, [255] * 3, 0.5)) for c, a, f in solid_], here_, tx)
                    parts_ = surfaces(tx, z, True, math.radians(-115))
                    if parts_:
                        for way, ds in parts_:
                            live(8, c0, [(c, a * a * 0.92, 0.0, ramp(TONES, way)) for c, a, _f in solid_],
                                 "\\pos(%s,%s)" % (num(x0), num(by)), "{\\p4}" + ds)
                    word_x = place[next(q_ for j_, m_, _u, q_ in U if j_ == i)]
                    word_l = word_w(txts[i], z)
                    dur = max(0.4, min(0.75, done[i] - said[i] + 0.1)) if move else quick
                    pour = [_ez(_EZ_SOFT, (s_ + (0.0 if move else begin[i] - said[i])) / dur) for s_ in since]
                    hi, lo = int(by - E * 1.5), int(by + E * 0.8)
                    if not parts_:                         # another font: a bright line round the clear letter
                        a_, b_ = times[k0], times[k1]
                        lines.append("Dialogue: 8,%s,%s,S,,0,0,0,,{\\an7%s\\1a&HFF&\\3c%s&\\3a%s\\bord%.2f\\t(0,%d,\\3a&H20&)\\t(%d,%d,\\3a%s)}%s" % (
                            clock(a_), clock(b_), here_, hexa(ramp(TONES, 0.6)), "&HFF&" if k0 == 0 else "&H20&", E * 0.011, 300 if k0 == 0 else 1,
                            max(1, (c1 - int(gone * 100) - a_) * 10), max(2, (c1 - a_) * 10), "&HFF&" if gone else "&H20&", tx))
                    for back, a_ in ((-0.10, 0.34), (-0.04, 0.34), (0.02, 0.40), (0.08, 1.0)):      # the edge of the light is soft
                        run = []
                        for p, r_, s_ in zip(v, pour, since):
                            front = word_x - E * 0.2 + (word_l + E * 0.4) * r_ - back * E
                            run.append(p[:2] + (p[2] * a_,) + p[3:5] + (0, max(0, min(width, front)), (hi, lo)) if r_ > 0 and (r_ < 1 or a_ == 1.0) else None)
                        _chain(put, 7, ts, run, (tx, z, tcol, True), 0.6)
                    continue
                col = acol if (kind == "gold" and i in keys) or (kind == "silk" and starred[i]) else tcol
                _chain(put, 5, ts, v, (tx, z, col, False), 0.35)
                if kind == "voice" and acol != tcol:       # the editor's highlight colour lights up with the word
                    _chain(put, 6, ts, [p[:2] + (p[2] * hot,) + p[3:] for p, hot in zip(v, tint[q])], (tx, z, acol, True), 0.35)
                if kind == "glide":
                    w_ = sum(wid[c][0] for c in qs)
                    dark = []
                    for ti, p in zip(range(k0, k1 + 1), v):
                        l_, r_, a_ = card_at(T[ti])
                        on = p[0] < r_ + 2 * E and p[0] + w_ > l_ - 2 * E     # early: the clip shows nothing yet
                        dark.append(p[:2] + (min(p[2], a_ * (1 - off[ti])), p[3], p[4], l_, r_, (top_, bot_)) if on else None)
                    _chain(put, 8, ts, dark, (tx, z, ink, True), 0.35)
            if kind == "glide":
                # the card: two halves that meet on a whole pixel, each riding its own edge on the letters' curve
                hh = bot_ - top_
                rad = min(hh / 2.0, E * float(o["box_r"] if o.get("box_r") is not None else 0.26))
                card_col = _ass_color(o["box_col"], WHITE).rstrip("&") if o.get("box_col") else acol
                top_a = float(o["box_a"]) if o.get("box_a") is not None else 1.0
                C = []
                for ti, t in enumerate(T):
                    l_, r_, a_ = card_at(t)
                    C.append((l_, r_, a_ * (1 - off[ti]) * top_a))
                span = int(width)
                pill = _pill(2 * span, hh, rad)
                a = 0
                while a < len(T) - 1:
                    b = a + 1
                    while b < len(T) - 1:
                        q = [(times[k] - times[a]) / float(times[b + 1] - times[a]) for k in range(a + 1, b + 1)]
                        if any(abs(C[a][c] + (C[b + 1][c] - C[a][c]) * q_ - C[a + 1 + k_][c]) > (0.35, 0.35, 0.02)[c] for k_, q_ in enumerate(q) for c in (0, 1, 2)):
                            break
                        b += 1
                    (l0, r0, a0), (l1, r1, a1) = C[a], C[b]
                    if max(a0, a1) > 0.01:
                        m0, m1 = int(round((l0 + r0) / 2)), int(round((l1 + r1) / 2))
                        for side in (0, 1):
                            x0, x1 = (l0, l1) if side == 0 else (r0 - 2 * span, r1 - 2 * span)
                            cut = lambda m: "\\clip(%d,%d,%d,%d)" % ((-span, top_ - 2, m, bot_ + 2) if side == 0 else (m, top_ - 2, 2 * span, bot_ + 2))
                            to = (cut(m1) if m1 != m0 else "") + ("\\1a" + al(a1) if al(a1) != al(a0) else "")
                            lines.append("Dialogue: 7,%s,%s,S,,0,0,0,,{\\an7%s\\1c%s&\\1a%s%s%s\\p1}%s" % (
                                clock(times[a]), clock(times[b]),
                                "\\pos(%s,%d)" % (num(x0), top_) if abs(x0 - x1) < 0.02 else "\\move(%s,%d,%s,%d)" % (num(x0), top_, num(x1), top_),
                                card_col, al(a0), cut(m0), "\\t(0,%d,%s)" % ((times[b] - times[a]) * 10, to) if to else "", pill))
                    a = b
    st = "Style: S,%s,%d,%s,%s,&H00000000,&H00000000,%d,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1" % (font, size, tcol, tcol, 1 if heavy else 0)
    return _header(width, height, st) + "\n".join(lines) + "\n"


TAG_TEXT = "Amharic Captions Pro"


def _tag_line(width, height, start, end):
    """The free version's small tag in the top corner (paid: none)."""
    size = max(12, round(min(width, height) * 0.028))
    return ("Dialogue: 5,%s,%s,S,,0,0,0,,{\\an9\\pos(%d,%d)\\fs%d\\bord%.1f\\shad0\\1c&H00FFFFFF&\\3c&H00000000&"
            "\\alpha&H30&\\fn%s}%s") % (_ts(start), _ts(end), width - round(width * 0.03), round(height * 0.03),
                                       size, size * 0.08, FONT, TAG_TEXT)


def plan(cues, fps=None):
    """(t0, duration, words shifted to t0): the overlay covers only the
    captions (from a moment before the first to a moment after the last)."""
    global _CUE_ENDS, _CUE_SIG
    words = words_from_cues(cues)
    if not words:
        return 0.0, 0.0, []
    t0 = max(0.0, words[0][1] - 0.25)
    # 1.95.122 live: the file starts ON a frame. A quarter second is 7.5 frames
    # at 30 fps, so the same caption drawn alone came one frame later than in the
    # whole job (one empty frame between two captions).
    if fps:
        t0 = math.floor(t0 * fps + 1e-3) / fps
    dur = words[-1][2] - t0 + 0.6
    moved = [(w[0], w[1] - t0, w[2] - t0) for w in words]
    # 1.95.60 the captions' ends move with the words. They stayed at the old
    # times, so build() never recognised them (signature mismatch) and every
    # overlay render (t0 > 0: nearly all) grouped words N at a time, across
    # captions and past a sentence's end (live 9:16 karaoke: "አገር ለት። ነገር").
    if _CUE_SIG is not None and _CUE_SIG == _words_sig(words):
        _CUE_ENDS = frozenset(round(m[2], 3) for w, m in zip(words, moved) if round(w[2], 3) in _CUE_ENDS)
        _CUE_SIG = _words_sig(moved)
    return t0, dur, moved


def _drawn_reach(line):
    """How far above and below its \\pos a drawn piece of a caption can reach, in
    pixels (for a line of letters: how far it swings). 1.95.139: Rush, Beam, Drop and
    Jelly come in from far outside the caption line; the strip was made for
    letters that stay on it, so in Premiere their arrival was cut off."""
    most = max([0.0] + [abs(math.sin(math.radians(float(v)))) for v in re.findall(r"\\frz(-?[\d.]+)", line)])
    at, org = (re.search(r"\\%s\((-?[\d.]+),(-?[\d.]+)" % t, line) for t in ("(?:pos|move)", "org"))
    arc = abs(float(at.group(1)) - float(org.group(1))) * most if at and org else 0.0      # Jelly: a hop is a small turn round a far point
    m = re.search(r"\\p(\d)\b[^}]*\}(.*)$", line)
    if not m or m.group(1) == "0":
        return -arc, arc
    xy = [float(v) for v in re.findall(r"-?\d+(?:\.\d+)?", m.group(2))]
    unit = 1.0 / 2 ** (int(m.group(1)) - 1)
    size = lambda tag: max([100.0] + [float(v) for v in re.findall(r"\\%s([\d.]+)" % tag, line)]) / 100.0
    ys, xs = [v * unit * size("fscy") for v in xy[1::2]] or [0.0], [abs(v) * unit * size("fscx") for v in xy[0::2]] or [0.0]
    soft = 2.5 * max([0.0] + [float(v) for v in re.findall(r"\\blur([\d.]+)", line)]) + (arc if org else most * max(xs))
    return min(ys) - soft, max(ys) + soft


def _exact_layer(size, w, h, script, shift=("", ""), ass="c.ass"):
    """The transparent layer exactly as the preview shows it. ffmpeg's own
    alpha=1 squares every half-transparent value (a 50 % shadow comes out at
    25 %) and leaves a dark rim on soft edges; so the caption is drawn on black
    and on white, and what differs between the two is the transparency (the
    colour is then divided by it; ffmpeg 8's unpremultiply does nothing here).
    The faintest steps (under 4 %) are eased to nothing: their colour is only
    rounding, and Premiere, which mixes in linear light, showed it as a thin
    outline round soft light (1.95.139). Only
    the strip the captions stand on is worked on."""
    top, bottom = h, 0
    for l in script.split("\n"):
        if not l.startswith("Dialogue"):
            continue
        ys = [float(v) for m in re.findall(r"\\(?:pos|move)\(([^)]*)\)", l) for v in m.split(",")[1:4:2]]
        z = max([float(v) for v in re.findall(r"\\fs([\d.]+)", l)] or [0])
        cut = re.findall(r"\\clip\(\d+,(\d+),\d+,(\d+)\)", l) if "\\fscy" in l and "\\p4" not in l else []
        if cut:                                              # Stretch: a letter pulled tall, seen through a level window: only the window counts
            top, bottom = min([top] + [int(v[0]) for v in cut]), max([bottom] + [min(h, int(v[1])) for v in cut])
            continue
        if not ys or "\\an7" not in l:                       # the free version's tag, or anything unknown: the whole frame
            top, bottom = 0, h
            break
        top, bottom = min(top, min(ys) - 0.25 * z), max(bottom, max(ys) + 1.9 * z)
        up, down = _drawn_reach(l)
        top, bottom = min(top, min(ys) + up), max(bottom, max(ys) + down)
    y0 = max(0, int(top) // 2 * 2)
    bh = max(2, (min(h, int(bottom) + 2) - y0) // 2 * 2)
    strip = "" if bh >= h - 2 else ",crop=%d:%d:0:%d" % (w, bh, y0)
    draw = "format=gbrp,%ssubtitles=%s:fontsdir=fonts%s" % (shift[0], ass, shift[1]) + strip
    back = ",pad=%d:%d:0:%d:color=black@0" % (w, h, y0) if strip else ""
    # two inputs: ffmpeg draws them at the same time
    return ["-f", "lavfi", "-i", "color=c=black:%s,%s" % (size, draw), "-f", "lavfi", "-i", "color=c=white:%s,%s" % (size, draw),
            "-filter_complex", "[0:v]split[b][k];[1:v][k]blend=all_mode=difference,negate,split[m][n];[n]extractplanes=g,lutyuv=y=val*clip((val-2)/8\\,0\\,1)[a];"
            "[b][m]blend=all_mode=divide[c];[c][a]alphamerge%s[o]" % back, "-map", "[o]"]


def _rate(fps):
    """The frame rate for ffmpeg: exact, and never higher than the sequence's.
    1.95.123: 29.97 went out as 29.97003, a hair too fast; Premiere then took
    every caption clip one frame too early in the file, and its first frame
    still showed the caption before (seen live at 29.97, 59.94 and phone rates)."""
    for n in (24, 30, 48, 60, 120):
        if abs(fps - n / 1.001) < 0.0005:
            return "%d/1001" % (n * 1000)
    from fractions import Fraction
    f = Fraction(fps).limit_denominator(100000)      # a phone's odd rate: as exact as a video file can say it
    while float(f) > fps + 1e-12 and f.denominator > 1:         # ... but from below
        f = Fraction(fps).limit_denominator(f.denominator - 1)
    return "%d/%d" % (f.numerator, f.denominator) if f.denominator > 1 else str(f.numerator)


def _on_cut(rate, first=0):
    """What goes before and after the subtitles filter: frame n shows the
    captions of the time just before its middle. The timeline cuts a phrase at
    the NEAREST frame, but the filter waits for the first frame after its
    start: in every second clip the first frame still held the phrase before
    (1.95.123). 0.495: exactly between two frames is the later one, as in the host.
    The Mac's ffmpeg 7.1 forgets the frame rate at setpts: the last frame of a
    file then has no length, and joined parts lost a frame there (1.95.133). So
    every layer is also written with -r."""
    return ("settb=AVTB,setpts=(N+%d.495)/(%s)/TB," % (first, rate), ",settb=%s,setpts=N" % "/".join((rate + "/1").split("/")[1::-1]))


def _rate_value(rate):
    a, _, b = rate.partition("/")
    return float(a) / float(b or 1)


# 1.95.123: a long caption layer is drawn in parts at the same time
PART_MIN = 5.0          # seconds: a shorter part costs more to start than it saves


def _free_memory():
    """Bytes of memory free now, or None when this computer does not say."""
    try:
        if sys.platform == "win32":
            import ctypes

            class Mem(ctypes.Structure):
                _fields_ = [("size", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [(n, ctypes.c_ulonglong) for n in "abcdefg"]
            m = Mem()
            m.size = ctypes.sizeof(Mem)
            return int(m.b) if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m)) else None
        import subprocess
        out = subprocess.run(["vm_stat"], capture_output=True, universal_newlines=True, timeout=5).stdout
        page = int(re.search(r"page size of (\d+)", out).group(1))
        return page * sum(int(x) for x in re.findall(r"Pages (?:free|inactive|speculative):\s+(\d+)", out))
    except Exception:
        return None


def _part_count(dur, w, h, exact, cores=None, free=-1, asked=None):
    """How many ffmpegs draw one layer: one for two cores, at most six, and
    never more than half of the free memory (Premiere needs the rest). One
    ffmpeg takes about 16 whole frames, an exact layer 36 (measured at 1080p:
    0.13 and 0.3 GB); counted a little higher."""
    if asked:
        return max(1, int(asked))
    n = min(6, (cores or os.cpu_count() or 2) // 2, int(dur // PART_MIN))
    if n < 2:
        return 1
    free = _free_memory() if free == -1 else free
    if free is None:
        return min(n, 2)
    return max(1, min(n, int(free * 0.5 // ((42 if exact else 20) * 4 * w * h))))


_JOB = None


def _stop_with_me(proc):
    """Windows: an ffmpeg we started ends when we end. The panel's Cancel kills
    only this program, and its ffmpegs went on drawing for nobody. (On a Mac
    they end by themselves at the next progress line: the pipe is gone.)"""
    global _JOB
    if sys.platform != "win32":
        return
    try:
        import ctypes
        from ctypes import wintypes
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.CreateJobObjectW.restype = wintypes.HANDLE
        k.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
        k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        if _JOB is None:
            class Basic(ctypes.Structure):
                _fields_ = [("t1", ctypes.c_int64), ("t2", ctypes.c_int64), ("flags", wintypes.DWORD),
                            ("lo", ctypes.c_size_t), ("hi", ctypes.c_size_t), ("n", wintypes.DWORD),
                            ("aff", ctypes.c_size_t), ("prio", wintypes.DWORD), ("sched", wintypes.DWORD)]

            class Limits(ctypes.Structure):
                _fields_ = [("basic", Basic), ("io", ctypes.c_uint64 * 6), ("mem", ctypes.c_size_t * 4)]
            job = k.CreateJobObjectW(None, None)
            lim = Limits()
            lim.basic.flags = 0x2000                    # end them when the last handle (ours) is gone
            if not job or not k.SetInformationJobObject(job, 9, ctypes.byref(lim), ctypes.sizeof(lim)):
                return
            _JOB = job                                  # kept open for as long as we live
        k.AssignProcessToJobObject(_JOB, int(proc._handle))
    except Exception:
        pass


def _ass_secs(t):
    a, b, c = t.split(":")
    return int(a) * 3600 + int(b) * 60 + float(c)


def _script_between(script, a, b):
    """The script with only the lines on screen between a and b (seconds)."""
    out = []
    for l in script.split("\n"):
        if l.startswith("Dialogue"):
            f = l.split(",", 3)
            if _ass_secs(f[2]) < a - 0.1 or _ass_secs(f[1]) > b + 0.1:
                continue
        out.append(l)
    return "\n".join(out)


def _render_parts(job, tmp, script, w, h, fps, dur, exact, parts, out, progress):
    """Draw the layer in `parts` pieces at the same time, each on whole frames
    with the time it has in the full layer, and join them without encoding
    again. True when the file is there; False -> the caller draws it in one."""
    import shutil
    import subprocess
    import threading
    rate = _rate(fps)
    per = _rate_value(rate)
    total = max(1, int(math.ceil(dur * per - 1e-6)))
    edge = [total * k // parts for k in range(parts + 1)]
    procs, done, errs = [], [0.0] * parts, []

    def listen(k, p):
        for line in p.stdout:
            if line.startswith("out_time_us=") and progress:
                try:
                    done[k] = max(done[k], int(line.split("=")[1]) / 1e6)
                    progress(min(0.98, sum(done) / dur))
                except ValueError:
                    pass

    def drain(p):
        errs.append(p.stderr.read())
    threads = []
    try:
        for k in range(parts):
            a, b = edge[k], edge[k + 1]
            name = "c%d.ass" % k
            with open(os.path.join(tmp, name), "w", encoding="utf-8") as f:
                f.write(_script_between(script, a / per, b / per))
            size = "s=%dx%d:r=%s" % (w, h, rate)
            go, back = _on_cut(rate, a)
            go = "trim=end_frame=%d," % (b - a) + go
            if exact:
                cmd = _exact_layer(size, w, h, script, (go, back), name)
            else:
                cmd = ["-f", "lavfi", "-i", "color=c=black@0.0:%s,format=rgba" % size,
                       "-vf", "%ssubtitles=%s:fontsdir=fonts:alpha=1%s" % (go, name, back)]
            cmd = [job["ffmpeg"], "-y", "-v", "error"] + cmd + _overlay_codec(job) + ["-r", rate, "-progress", "pipe:1", "-nostats", "p%d.mov" % k]
            p = subprocess.Popen(cmd, cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                 universal_newlines=True, encoding="utf-8", errors="replace")
            procs.append(p)
            _stop_with_me(p)
            for fn, args in ((listen, (k, p)), (drain, (p,))):
                t = threading.Thread(target=fn, args=args, daemon=True)
                t.start()
                threads.append(t)
        for p in procs:
            if p.wait() != 0:
                return False
        with open(os.path.join(tmp, "parts.txt"), "w", encoding="utf-8") as f:
            f.write("".join("file 'p%d.mov'\n" % k for k in range(parts)))
        r = subprocess.run([job["ffmpeg"], "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", "parts.txt", "-c", "copy", out],
                           cwd=tmp, capture_output=True)
        return r.returncode == 0 and os.path.exists(out)
    except (OSError, ValueError):
        return False
    finally:
        for p in procs:
            if p.poll() is None:
                p.kill()
                p.wait()
        for t in threads:
            t.join(5)


def _overlay_codec(job):
    """ffmpeg codec args for the transparent caption layer (.mov).

    Windows: QuickTime Animation (qtrle, argb) - Premiere on Windows shows it
    right. Mac: ProRes 4444 with alpha - Premiere on Apple Silicon decoded
    qtrle as smeared streaks (customer screenshot, 1.16.7). job["codec"]
    ("qtrle" / "prores") overrides, for tests. "capcut": the same picture in
    about half the space (a 10 minute video was over 2 GB): PNG frames on
    Windows, a lighter ProRes 4444 on a Mac."""
    want = job.get("codec")
    if want == "capcut":
        if sys.platform == "darwin" and _has_encoder(job["ffmpeg"], "prores_ks"):
            return ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le",
                    "-alpha_bits", "8", "-qscale:v", "9", "-vendor", "apl0"]
        if sys.platform != "darwin" and _has_encoder(job["ffmpeg"], "png"):
            return ["-c:v", "png", "-pix_fmt", "rgba", "-pred", "mixed"]
        want = None
    want = want or ("prores" if sys.platform == "darwin" else "qtrle")
    if want == "prores" and _has_encoder(job["ffmpeg"], "prores_ks"):
        return ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le",
                "-alpha_bits", "16", "-vendor", "apl0"]
    return ["-c:v", "qtrle", "-pix_fmt", "argb"]


def _caption_band(ffmpeg, tmp, w, h, dur):
    """The preview shows only the strip of the frame where the captions are
    (wide and short), so it is small in the panel and the words are big.
    A quick pass draws the captions alone to find that strip (any style, any
    position); returns ffmpeg's crop for it, or "" to keep the whole frame."""
    import subprocess
    try:
        raw = subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i",
                              "color=c=black@0.0:s=%dx%d:r=8:d=%.3f,format=rgba" % (w, h, dur),
                              "-vf", "subtitles=band.ass:fontsdir=fonts:alpha=1,alphaextract",
                              "-f", "rawvideo", "-pix_fmt", "gray", "-"], cwd=tmp, capture_output=True, timeout=60).stdout
    except Exception:
        return ""
    n = w * h
    rows = [False] * h
    cols = bytearray(w)
    for k in range(len(raw) // n):
        f = raw[k * n:(k + 1) * n]
        for y in range(h):
            line = f[y * w:(y + 1) * w]
            if max(line) > 40:
                rows[y] = True
                for x in range(w):
                    if line[x] > 40:
                        cols[x] = 1
    ink = [y for y in range(h) if rows[y]]
    if not ink:
        return ""
    xs = [x for x in range(w) if cols[x]]
    # a 3:1 box around the captions, drawn back at the full preview width. The
    # zoom is fixed per frame shape (landscape captions are small, so they are
    # zoomed more) - it grows only when the captions would not fit - so the
    # Size option still shows in the preview.
    pad = round(min(w, h) * 0.05)
    bw = max(xs[-1] - xs[0] + 2 * pad, (ink[-1] - ink[0] + 2 * pad) * 3, w * (1.0 if h > w else 0.45))
    bw = min(w, bw)
    bh = round(bw / 3.0)
    if bh >= h * 0.9:
        return ""
    bw, bh = int(bw) // 2 * 2, int(bh) // 2 * 2
    x0 = int(min(max(0, (xs[0] + xs[-1]) / 2.0 - bw / 2.0), w - bw)) // 2 * 2
    y0 = int(min(max(0, (ink[0] + ink[-1]) / 2.0 - bh / 2.0), h - bh)) // 2 * 2
    out_h = int(round(w / 3.0)) // 2 * 2
    return ",crop=%d:%d:%d:%d,scale=%d:%d:flags=lanczos" % (bw, bh, x0, y0, w, out_h)


def render(job, progress=None):
    """Render styled captions with ffmpeg. job: {cues, style, width, height,
    fps, out, ffmpeg, fonts, mode: "overlay" | "burn" | "script", video, tag}.
    overlay: a transparent QuickTime Animation .mov covering the captions only;
    returns {t0, duration}. burn: the video with the captions drawn in (MP4).
    script (1.25.0): only the ASS script, written to out (width, height and
    duration given) - the Studio draws it in its own single render.
    The ASS script and the fonts sit in a temp folder that ffmpeg runs in, so
    no Windows path ever has to be escaped inside the filter."""
    import shutil
    import subprocess
    import tempfile
    style, mode = job["style"], job.get("mode", "overlay")
    if mode == "burn" and not (job.get("width") and job.get("height")):
        pw, ph, pdur = probe(job["ffmpeg"], job["video"])
        job = dict(job, width=pw, height=ph, duration=job.get("duration") or pdur)
    w, h = int(job["width"]), int(job["height"])
    fps = float(job.get("fps") or 30)
    if mode in ("burn", "script"):
        t0, words = 0.0, words_from_cues(job["cues"])
        dur = float(job.get("duration") or (words[-1][2] if words else 0))
    else:
        t0, dur, words = plan(job["cues"], fps)
    if mode == "preview":
        # A few seconds of the first captions, small, on a neutral background:
        # an animated picture the panel can show while the editor customizes.
        words = [x for x in words if x[1] < PREVIEW_SECS]
        dur = min(PREVIEW_SECS + 0.4, (words[-1][2] + 0.5) if words else 0)
        scale = PREVIEW_PX / float(w)          # the full width: only the caption strip is kept
        w, h = max(2, int(w * scale) // 2 * 2), max(2, int(h * scale) // 2 * 2)
        fps = 15
    if not words:
        raise ValueError("no captions to style")
    global _SPAN_LOG, _HOLD_TO
    _SPAN_LOG = []
    _HOLD_TO = float(job["hold"]) - t0 if job.get("hold") else None
    try:
        script = build(words, style, w, h, opts=job.get("opts"))
        spans = sorted((_drawn_at(a), _drawn_at(b)) for a, b in _SPAN_LOG)
    finally:
        _SPAN_LOG = _HOLD_TO = None
    captions_only = script
    if job.get("tag"):
        script += _tag_line(w, h, 0, dur) + "\n"
    # the premium looks are made of soft shadows and fades: their Premiere layer is drawn exactly
    exact = mode not in ("burn", "script", "preview") and (template(style) or {}).get("mode") == "kin"
    if exact:                                  # without this line the renderer assumes TV colours: white comes out light grey (235)
        script = script.replace("[Script Info]\n", "[Script Info]\nYCbCr Matrix: None\n", 1)
    if mode == "script":
        with open(job["out"], "w", encoding="utf-8") as f:
            f.write(script)
        # 1.95.105: the font files it needs (the numbers' partner font too), so
        # the Studio's player draws with the same letters as the export
        used = fonts_used(script)
        fdir = job.get("fonts") or ""
        return {"t0": 0.0, "duration": round(dur, 3), "out": job["out"],
                "fonts": sorted(USER_FILES.get(n) or os.path.join(fdir, n) for n in used) if used else None}
    used_video = False          # preview over the real footage (falls back to the gradient)
    tmp = tempfile.mkdtemp(prefix="amh_style_")
    try:
        with open(os.path.join(tmp, "c.ass"), "w", encoding="utf-8") as f:
            f.write(script)
        with open(os.path.join(tmp, "band.ass"), "w", encoding="utf-8") as f:
            f.write(captions_only)          # the preview strip is found without the free tag
        os.makedirs(os.path.join(tmp, "fonts"))
        need = fonts_used(script)               # 1.94.37: only the fonts this caption uses
        for name in os.listdir(job["fonts"]):
            if name.lower().endswith((".ttf", ".otf")) and (need is None or name in need):
                shutil.copy(os.path.join(job["fonts"], name), os.path.join(tmp, "fonts", name))
        for name, path in USER_FILES.items():   # 1.94.81: the editor's own font
            if (need is None or name in need) and os.path.isfile(path):
                shutil.copy(path, os.path.join(tmp, "fonts", name))
        out = os.path.abspath(job["out"])
        if mode == "burn":
            cmd = [job["ffmpeg"], "-y", "-v", "error", "-i", os.path.abspath(job["video"]),
                   "-vf", "subtitles=c.ass:fontsdir=fonts", "-c:v", "libx264", "-preset", "veryfast",
                   "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart"]
        elif mode == "preview":
            bg = "gradients=s=%dx%d:c0=0x2a3646:c1=0x0b1110:x0=0:y0=0:x1=%d:y1=%d:speed=0:r=%d:d=%.3f" % (w, h, w, h, fps, dur)
            webp = _has_encoder(job["ffmpeg"], "libwebp_anim")
            # The editor's own footage behind the captions when we know it
            # (1.16.14): job["video"] + job["videoOffset"] (source seconds =
            # caption seconds + offset). Any trouble -> the plain background.
            src_in = ["-f", "lavfi", "-i", bg]
            pre = ""
            vid = job.get("video")
            if vid and os.path.isfile(vid):
                used_video = True
                start = max(0.0, t0 + float(job.get("videoOffset") or 0))
                src_in = ["-ss", "%.3f" % start, "-t", "%.3f" % dur, "-i", os.path.abspath(vid), "-an"]
                pre = ("scale=%d:%d:force_original_aspect_ratio=increase,crop=%d:%d,fps=%d,setsar=1,"
                       "eq=brightness=-0.06,format=yuv420p,") % (w, h, w, h, fps)
            cmd = [job["ffmpeg"], "-y", "-v", "error"] + src_in + [
                   "-vf", pre + "subtitles=c.ass:fontsdir=fonts" + _caption_band(job["ffmpeg"], tmp, w, h, dur) +
                   ("" if webp else ",split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse")]
            cmd += (["-c:v", "libwebp_anim", "-loop", "0", "-quality", "72", "-compression_level", "3", "-f", "webp"] if webp
                    else ["-loop", "0", "-f", "gif"])
            out = os.path.splitext(out)[0] + (".webp" if webp else ".gif")
        else:
            parts = _part_count(dur, w, h, exact, asked=job.get("parts"))
            if parts > 1 and _render_parts(job, tmp, script, w, h, fps, dur, exact, parts, out, progress):
                return {"t0": round(t0, 6), "duration": round(dur, 3), "out": out, "spans": [list(x) for x in spans]}
            size = "s=%dx%d:r=%s:d=%.3f" % (w, h, _rate(fps), dur)
            if exact:
                cmd = [job["ffmpeg"], "-y", "-v", "error"] + _exact_layer(size, w, h, script, _on_cut(_rate(fps))) + _overlay_codec(job) + ["-r", _rate(fps)]
            else:
                cmd = [job["ffmpeg"], "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black@0.0:%s,format=rgba" % size,
                       "-vf", "subtitles=c.ass:fontsdir=fonts:alpha=1".join(_on_cut(_rate(fps)))] + _overlay_codec(job) + ["-r", _rate(fps)]
        cmd += ["-progress", "pipe:1", "-nostats", out]
        proc = subprocess.Popen(cmd, cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                universal_newlines=True, encoding="utf-8", errors="replace")
        _stop_with_me(proc)
        for line in proc.stdout:
            if line.startswith("out_time_us=") and progress and dur > 0:
                try:
                    progress(min(0.99, int(line.split("=")[1]) / 1e6 / dur))
                except ValueError:
                    pass
        err = proc.stderr.read()
        if proc.wait() != 0 or not os.path.exists(out) or (used_video and os.path.getsize(out) < 200):
            if not used_video:
                raise RuntimeError("ffmpeg could not draw the styled captions: " + err.strip()[-300:])
        else:
            return {"t0": round(t0, 6), "duration": round(dur, 3), "out": out, "spans": [list(x) for x in spans]}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    # the footage could not be read (audio-only file, odd codec): plain background
    return render(dict(job, video=None), progress)


PREVIEW_SECS = 4.5      # the preview shows the first seconds of captions
PREVIEW_PX = 480        # its long side, in pixels


def _has_encoder(ffmpeg, name):
    import subprocess
    try:
        out = subprocess.run([ffmpeg, "-hide_banner", "-encoders"], capture_output=True, timeout=20,
                             universal_newlines=True, encoding="utf-8", errors="replace").stdout
        return (" %s " % name) in out
    except Exception:
        return False


def probe(ffmpeg, video):
    """(width, height, seconds) of a video, read from ffmpeg's own report
    (the bundled runtime has no ffprobe). Rotated phone videos report the
    turned size."""
    import subprocess
    err = subprocess.run([ffmpeg, "-hide_banner", "-i", video], capture_output=True, universal_newlines=True,
                         encoding="utf-8", errors="replace").stderr
    m = re.search(r"Stream #[^\n]*Video:[^\n]*?(\d{2,5})x(\d{2,5})", err)
    if not m:
        raise RuntimeError("could not read the video size")
    w, h = int(m.group(1)), int(m.group(2))
    if re.search(r"rotate\s*:\s*-?(90|270)|rotation of -?(90|270)", err):
        w, h = h, w
    d = re.search(r"Duration: (\d+):(\d+):([\d.]+)", err)
    secs = int(d.group(1)) * 3600 + int(d.group(2)) * 60 + float(d.group(3)) if d else 0.0
    return w, h, secs


def supported(ffmpeg):
    """True when this ffmpeg can draw ASS captions (libass)."""
    import subprocess
    try:
        out = subprocess.run([ffmpeg, "-hide_banner", "-filters"], capture_output=True, timeout=20,
                             universal_newlines=True, encoding="utf-8", errors="replace").stdout
        return " subtitles " in out
    except Exception:
        return False


def serve(stream_in=None, stream_out=None):
    """1.94.42 live canvas: one long-lived process answers style requests, one
    JSON line in, one JSON line out, so every change in Customize costs the
    script (well under a millisecond) instead of a new Python each time. The
    script is exactly what "render ... mode script" writes (the same build()
    + the free version's tag), so the panel's canvas draws what the export
    draws. Request: {id, cues: [[text, start, end]], style, opts, width,
    height, duration, tag} -> {id, ok, script, fonts} or {id, ok: false, error}."""
    fin = stream_in or sys.stdin
    fout = stream_out or sys.stdout
    for line in fin:
        line = line.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            # 1.94.75: {id, op: "render", job} - the same render() as "render job.json",
            # in this warm process (no new Python for a one-caption fix)
            # 1.94.81: {id, op: "fontinfo", path} - can this font file be used
            # (a font with Amharic letters, not one of ours)? -> its family name
            if req.get("op") == "fontinfo":
                fout.write(json.dumps(dict(font_check(req.get("path") or ""), id=rid), ensure_ascii=False) + "\n")
                fout.flush()
                continue
            if req.get("op") == "render":
                res = render(req.get("job") or {})
                fout.write(json.dumps({"id": rid, "ok": True, "result": res}, ensure_ascii=False) + "\n")
                fout.flush()
                continue
            w, h = int(req.get("width") or 1920), int(req.get("height") or 1080)
            words = words_from_cues(req.get("cues") or [])
            if not words:
                raise ValueError("no captions to style")
            dur = float(req.get("duration") or (words[-1][2] + 0.5))
            script = build(words, req.get("style") or "bold", w, h, opts=req.get("opts"))
            if req.get("tag"):
                script += _tag_line(w, h, 0, dur) + "\n"
            used = fonts_used(script)
            out = {"id": rid, "ok": True, "script": script, "fonts": sorted(used) if used else None}
        except Exception as e:
            out = {"id": rid, "ok": False, "error": str(e)}
        fout.write(json.dumps(out, ensure_ascii=False) + "\n")
        fout.flush()


if __name__ == "__main__":
    # python amh_styles.py serve  -> the live canvas's style process (1.94.42)
    if len(sys.argv) == 2 and sys.argv[1] == "serve":
        for _s in (sys.stdin, sys.stdout):
            try:
                _s.reconfigure(encoding="utf-8")
            except (AttributeError, ValueError):
                pass
        serve()
        sys.exit(0)
    # python amh_styles.py render job.json  -> "[style] <0..1>" lines, then one JSON line
    if len(sys.argv) == 3 and sys.argv[1] == "render":
        try:
            job = json.load(open(sys.argv[2], encoding="utf-8"))
            res = render(job, lambda x: print("[style] %.3f" % x, flush=True))
            print(json.dumps(dict(res, ok=True)), flush=True)
            sys.exit(0)
        except Exception as e:
            print(json.dumps({"ok": False, "error": str(e)}), flush=True)
            sys.exit(1)
    if len(sys.argv) == 3 and sys.argv[1] == "install-fonts":
        try:
            print(json.dumps(dict(install_fonts(sys.argv[2]), ok=True)), flush=True)
            sys.exit(0)
        except Exception as e:
            print(json.dumps({"ok": False, "error": str(e)}), flush=True)
            sys.exit(1)
    if len(sys.argv) == 3 and sys.argv[1] == "supported":
        print(json.dumps({"ok": supported(sys.argv[2])}))
        sys.exit(0)
    if len(sys.argv) == 6:
        ws = [tuple(w) for w in json.load(open(sys.argv[1], encoding="utf-8"))]
        with open(sys.argv[3], "w", encoding="utf-8") as f:
            f.write(build(ws, sys.argv[2], int(sys.argv[4]), int(sys.argv[5])))
        sys.exit(0)
    print(__doc__)
