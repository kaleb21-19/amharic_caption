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
import json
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
}
# Thin / light / medium weights are drawn as they are: a style's Bold would
# make libass thicken them and they would look like the regular weight.
NO_BOLD = {"Noto Sans Ethiopic Light", "Noto Sans Ethiopic Medium", "Noto Serif Ethiopic Light",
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
}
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
}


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
    # 1.95.70: for DaVinci - Noto Sans Ethiopic Bold has no digits or Latin letters
    ("AmharicCaptionsSans-Bold.ttf", "Amharic Captions Sans Bold"),
]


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
    "kin": "",            # 1.95.103 mode "kin": which moving layout (_kinetic)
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
    # 1.95.103 the moving looks (owner: "one line text only, very elite"): one
    # line, each with its own movement (see _kinetic), not a new colour.
    "krise": {"name": "Rise", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "rise", "font": "sanscondblack", "text": "#FFFFFF", "accent": "#FFFFFF", "words": 3, "wrap": 0.84, "size": 1.32, "size_wide": 1.7}},
    "kfocus": {"name": "Focus", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "focus", "font": "serifcond", "text": "#FFFFFF", "accent": "#FFFFFF", "words": 3, "wrap": 0.84, "size": 1.26, "size_wide": 1.6}},
    "kglide": {"name": "Glide", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "glide", "font": "sanscondblack", "text": "#FFFFFF", "accent": "#FFFFFF", "pill_text": "#0E0E10", "words": 3, "wrap": 0.84, "size": 1.24, "size_wide": 1.6}},
    "klight": {"name": "Light", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "light", "font": "sanscondblack", "text": "#FFFFFF", "accent": "#FFFFFF", "words": 4, "wrap": 0.84, "size": 1.26, "size_wide": 1.6}},
    "kisland": {"name": "Island", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "island", "font": "sanscond", "text": "#FFFFFF", "accent": "#FFD23F", "box": "#0B0C0F", "box_a": 0.9, "words": 3, "wrap": 0.72, "size": 1.0, "size_wide": 1.3}},
    "kmarker": {"name": "Marker", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "marker", "font": "sanscondblack", "text": "#FFFFFF", "accent": "#5CE1A0", "pill_text": "#0E0E10", "words": 3, "wrap": 0.84, "size": 1.26, "size_wide": 1.6}},
    "kbreathe": {"name": "Breathe", "look": {"bold": False, "mode": "kin", "anim": "auto", "kin": "breathe", "font": "sanscondblack", "text": "#FFFFFF", "accent": "#FFD23F", "words": 3, "wrap": 0.78, "size": 1.16, "size_wide": 1.5}},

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
    groups = _phrases(words, NW, o)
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


# ── 1.95.103 the moving looks ───────────────────────────────────────────────
# Every word is its own line with its own place, size and movement, drawn once
# for the whole phrase (no redraw per word, so nothing can jump). libass only
# knows straight-line changes: a real ease is cut into short straight pieces
# (_ez), an eased move is a tiny turn around a point far away (_shift).
_EZ_OUT = (0.16, 1.0, 0.3, 1.0)        # quick start, long soft landing
_EZ_IO = (0.6, 0.0, 0.2, 1.0)          # leaves softly, lands softly
_EZ_IN = (0.6, 0.0, 0.9, 0.4)          # gathers speed (an exit)
_EZ_GLIDE = (0.3, 0.0, 0.1, 1.0)       # a card on its way: soft start, long landing
_EZ_SOFT = (0.35, 0.0, 0.4, 1.0)
_FAR = 120000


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


def _clip_tag(r):
    return "\\clip(%d,%d,%d,%d)" % tuple(round(v) for v in r)


def _key_word(txts):
    """The word a phrase turns on: a starred word or a number first, else the
    longest word that carries meaning (a closing verb counts less)."""
    best, score = 0, -1.0
    for i, x in enumerate(txts):
        w = x.lstrip(EM)
        s = float(len(re.sub(r"[^\w]", "", w)))
        if w in _L_NO_START or w in _L_NO_END or w in ("በጣም", "ነው", "ነበር", "ይህ", "ያ"):
            s *= 0.3
        if i == len(txts) - 1 and len(txts) > 2:
            s *= 0.6
        if x.startswith(EM):
            s += 100
        if s > score:
            best, score = i, s
    return best


_K_AFTER = {"ውስጥ", "ላይ", "ጋር", "በኩል", "በፊት", "በኋላ", "ጀምሮ", "ድረስ", "ነው", "ናቸው", "ነበር", "ነበረ", "ነኝ", "ነን", "ግን"}     # they belong to the word before
_K_NO_END = (_L_NO_END - _K_AFTER) | {"በጣም", "ይህ", "ይህን", "ያ", "ያለ", "እጅግ", "ሁሉም", "አንድ"}


def _kin_phrases(words, size, o, wide=None):
    """The phrases of a moving look: whole captions when the editor's captions
    are known, else sentences cut where they read well (never one word left
    alone, never after በጣም / ስለ, a number with its unit)."""
    if size < 2:
        return _phrases(words, size, o)
    if o["lines"] == 2:
        size = min(10, size * 2)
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
                    c += (8 if _keep_together(a, b) else 0) + (2.5 if a in _K_NO_END else 0) + (2.5 if b in _K_AFTER else 0)
                    c -= min(0.6, max(0.0, g[j][1] - g[j - 1][2]) * 3)
                if best[j] is None or c < best[j][0]:
                    best[j] = (c, best[i][1] + [(i, j)])
        out.extend(g[i:j] for i, j in best[n][1])
    return out


def _kin_rows(txts, wd, sp, max_w, most, block=False):
    """The phrase on 1..most rows: every row fits, the rows are even, and no
    row breaks a date / amount or ends on ስለ, starts on እና."""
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
            cost += max(ws) / max_w * 0.9
        for a, b in zip(rows, rows[1:]):
            l_, r_ = txts[a[-1]].lstrip(EM), txts[b[0]].lstrip(EM)
            cost += (2.0 if _keep_together(l_, r_) else 0) + ((0.12 if block else 0.8) if l_ in _K_NO_END else 0) + (0.8 if r_ in _L_NO_START else 0)
        if best is None or cost < best[0]:
            best = (cost, rows)
    return best[1]


def _track(tag, start, steps, end, grid=33):
    """A value that travels: steps = [(ms, how long, to, curve)]. Steps may
    overlap - they add up, so a word on its way is never stopped or thrown.
    Written as short straight pieces, only where the value changes."""
    def val(t):
        v = prev = start
        for t0, dur, to, curve in steps:
            if t > t0:
                v += (to - prev) * (1.0 if t >= t0 + dur else _bez(curve, (t - t0) / float(dur)))
            prev = to
        return v
    marks = set()
    for t0, dur, _to, _c in steps:
        n = max(2, int(round(dur / float(grid))))
        marks.update(int(round(t0 + dur * i / float(n))) for i in range(n + 1))
    marks = sorted(m for m in marks if 0 < m <= end + 1)
    out, was, last = [tag(val(0))], 0, tag(val(0))
    for m in marks:
        now = tag(val(m))
        if now != last:
            out.append("\\t(%d,%d,%s)" % (was, m, now))
        was, last = m, now
    return "".join(out)


def _alpha(v):
    return "\\1a&H%02X&" % max(0, min(255, int(round(v))))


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
    """The whole script of a moving look (look["kin"]). ONE line (owner):
      rise    letters rise out of the line one after another
      focus   words come into focus, the line settles
      glide   a card slides from word to word, the letters turn on it
      light   the line waits dimmed; light runs through it, letter by letter
      island  a dark capsule that opens as the words arrive, always centred
      marker  the word that matters gets a block of colour as it is said
      breathe the spoken word grows, the others make room for it
    Two lines only when the editor picks them."""
    portrait = height > width
    kind = look["kin"]
    size, font = _tpl_size(look, width, height, o)
    tcol = (o["text"] or _ass_color(look["text"], WHITE)).rstrip("&")
    acol = (o["color"] or _ass_color(look["accent"], YELLOW)).rstrip("&")
    ink = _ass_color("#FFFFFF" if _dark(acol) else look["pill_text"] or "#0E0E10", BLACK).rstrip("&")
    f1 = _face(font)
    top = f1["ink_top"] / float(f1["em"])
    down = f1["ascent"] / float(f1["em"]) - 0.5
    ocol = _ass_color(look["outline"], BLACK)
    st = "Style: %s,%s,%d,%s,%s,%s,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1"
    ow = o["outline"] if o.get("outline") is not None else look["outline_w"]
    sw = o["shadow"] / 0.07 if o.get("shadow") is not None else 1.0
    anim = {"auto": "own", "none": "none"}.get(o["anim"], "fade")
    track = float(look["spacing"])
    gapk = {"glide": 0.37, "breathe": 0.30}.get(kind, 0.27)
    max_w = width * float(look["wrap"])
    tw = lambda x, z: _text_w(x, font, z) + track * z * max(0, len(x) - 1)
    line_w = lambda tx, z: sum(tw(x, z) for x in tx) + gapk * z * (len(tx) - 1) + (0.34 * z if kind == "marker" and len(tx) > 1 else 0)
    two = o["lines"] == 2
    groups = _kin_phrases(words, o["words"] or look["words"], o, None if two else (lambda tx: line_w(tx, size) / max_w))
    lines = []
    fsp = "\\fsp%.2f" % (track * size) if track else ""

    def put(layer, a, b, style, tags, body):
        if b - a > 0.02:
            lines.append("Dialogue: %d,%s,%s,%s,,0,0,0,,{%s}%s" % (layer, _ts(a), _ts(b), style, tags, body))

    OUT = 110                                              # ms of the exit
    for g, (s0, e) in zip(groups, _spans(groups)):
        raw = [w[0] for w in g]
        txts = [x.lstrip(EM) for x in raw]
        n = len(g)
        END = int(round((e - s0) * 1000))
        leave = END - OUT if END > 520 else END + 1        # a very short caption just ends
        key = key2 = _key_word(raw)
        if key + 1 < n and _NUM_TOK.match(txts[key]) and _keep_together(txts[key], txts[key + 1]):
            key2 = key + 1
        said = [0 if i == 0 else max(0, int(round((w[1] - s0) * 1000)) - 50) for i, w in enumerate(g)]
        over = [int(round((w[2] - s0) * 1000)) for w in g]
        rows = _kin_rows(raw, [tw(x, size) for x in txts], size * gapk, max_w, 2) if two else [list(range(n))]
        z = size * min(1.0, max_w / max(line_w([txts[i] for i in r], size) for r in rows))
        _x, cy = _tpl_pos(size, width, height, o, 0.26 if portrait else 0.11)
        lh = z * (1.5 if kind in ("island", "glide", "marker") else 1.15)
        ink_h = z * top
        if o.get("y") is None and o["pos"] in ("middle", "top"):
            first = cy + ink_h / 2 - (lh * (len(rows) - 1) / 2 if o["pos"] == "middle" else 0)
        else:
            first = cy + size * 0.26 - lh * (len(rows) - 1)

        def letters(layer, st_, a, b, x, y, col, body, tags="", shade=True, shtags=None):
            """the letters over their soft shadow; tags = the movement both share"""
            p = "\\fs%s%s" % (_fs_num(z), "\\fsp%.2f" % (track * z) if track else "")
            if shade and sw > 0:
                put(1, a, b, "S", "\\pos(%d,%d)%s\\1c&H000000&\\blur%.1f%s" % (round(x), round(y + z * 0.045 * sw), p, max(2.0, z * 0.085), tags if shtags is None else shtags), body)
            put(layer, a, b, st_, "\\pos(%d,%d)%s\\1c%s&%s%s" % (round(x), round(y), p, col, "\\bord%.1f" % (z * ow) if ow > 0 and shade else "", tags), body)

        for q, r in enumerate(rows):
            base = first + lh * q
            y = base - z * down
            wd = {i: tw(txts[i], z) for i in r}
            wide_ = lambda i, j: 0.17 * z if kind == "marker" and ((i < key <= j) or (i <= key2 < j)) else 0.0     # air beside the block
            total = sum(wd.values()) + gapk * z * (len(r) - 1) + sum(wide_(i, i + 1) for i in r[:-1])
            x = (width - total) / 2.0
            left = {}
            for i in r:
                left[i] = x
                x += wd[i] + gapk * z + wide_(i, i + 1)
            mid = {i: left[i] + wd[i] / 2 for i in r}
            t_in = said[r[0]] if q else 0
            veil = lambda t0, a0, d=200, to=0: _track(_alpha, a0, [(t0, d, to, _EZ_OUT)] + ([(leave, OUT, 255, _EZ_IO)] if leave < END else []), END)

            if anim != "own" and kind in ("rise", "focus"):
                for i in r:
                    a = said[i]
                    letters(4, "S", s0, e, mid[i], y, acol if key <= i <= key2 and kind == "rise" else tcol, txts[i],
                            veil(a, 255, 1 if anim == "none" else 200), shtags=veil(a, 255, 1 if anim == "none" else 200, 0x80))
            elif kind == "rise":
                clip = _clip_tag((0, base - ink_h * 1.32, width, base + ink_h * 0.36))
                dy = z * 0.98
                for i in r:
                    ux = left[i]
                    us = _units(txts[i])
                    lag = min(26, 190 / max(1, len(us)))
                    for m, u in enumerate(us):
                        uw = _text_w(u, font, z) + track * z * (len(u) - 1)
                        a = said[i] + int(lag * m)
                        out_ = [(leave + min(28, 2 * (m + 3 * i)), OUT - 30, -dy, _EZ_IN)] if leave < END else []
                        cx, cyy = round(ux + uw / 2), round(y)
                        mv = "\\org(%d,%d)" % (cx - _FAR, cyy) + _track(lambda v: "\\frz%.6f" % -math.degrees(v / _FAR), dy, [(a, 460, 0.0, _EZ_OUT)] + out_, END)
                        letters(4, "S", s0, e, cx, cyy, acol if key <= i <= key2 else tcol, u, mv + clip,
                                shtags=mv + _track(_alpha, 255, [(a + 90, 260, 0x80, _EZ_OUT)] + ([(leave, OUT - 30, 255, _EZ_OUT)] if leave < END else []), END))
                        ux += uw + track * z
            elif kind == "focus":
                for i in r:
                    a = said[i]
                    bl = _track(lambda v: "\\blur%.1f" % v, z * 0.20, [(a, 420, 0.0, _EZ_OUT)] + ([(leave, OUT, z * 0.10, _EZ_IO)] if leave < END else []), END)
                    sc = _track(lambda v: "\\fscx%.2f\\fscy%.2f" % (v, v), 109, [(a, 620, 100, _EZ_OUT)], END)
                    letters(4, "S", s0, e, mid[i], y, tcol, txts[i], bl + sc + veil(a, 255, 360), shtags=sc + veil(a + 60, 255, 360, 0x80))
            elif kind == "light":
                for i in r:
                    us = _units(txts[i])
                    a, b = said[i], max(over[i], said[i] + 140)
                    step = (b - a) / float(len(us))
                    body, shb = [], []
                    for m, u in enumerate(us):
                        t = a + step * m
                        body.append("{%s}%s" % (_track(_alpha, 255, [(0, 240, 0xA0, _EZ_OUT), (max(t, 1), max(170, step * 1.8), 0, _EZ_SOFT)] + ([(leave, OUT, 255, _EZ_IO)] if leave < END else []), END), u))
                    mv = "\\org(%d,%d)" % (round(mid[i]) - _FAR, round(y)) + _track(lambda v: "\\frz%.6f" % -math.degrees(v / _FAR), z * 0.22 if anim == "own" else 0.0, [(0, 480, 0.0, _EZ_OUT)], END)
                    letters(4, "S", s0, e, mid[i], y, acol, "".join(body), mv, shade=False)
                    if sw > 0:
                        put(1, s0, e, "S", "\\pos(%d,%d)\\fs%s%s\\1c&H000000&\\blur%.1f%s%s" % (round(mid[i]), round(y + z * 0.045 * sw), _fs_num(z), "\\fsp%.2f" % (track * z) if track else "", max(2.0, z * 0.085), mv, veil(0, 255, 240, 0x80)), txts[i])
            elif kind == "island":
                # the capsule and every word on it: always centred on what is there so far
                def spot(m):                                # after the m-th word of the row
                    have = r[:m + 1]
                    w_ = sum(wd[j] for j in have) + gapk * z * (len(have) - 1)
                    return w_, {j: (width - w_) / 2.0 + sum(wd[h] + gapk * z for h in have[:have.index(j)]) + wd[j] / 2 for j in have}
                px, h_ = z * 0.42, ink_h + z * 0.50
                yc = round(base - ink_h / 2.0)
                states = [spot(m) for m in range(len(r))]
                full = states[-1][0] + 2 * px
                D = 360
                # three pieces: round ends that travel, a straight middle that stretches
                rad = h_ / 2.0
                half = [w_ / 2.0 + px - rad for w_, _p in states]
                f_ = lambda v: ("%.1f" % v).rstrip("0").rstrip(".")
                c = rad * 0.5523
                capL = "m %s 0 l %s 0 l %s %s l %s %s b %s %s 0 %s 0 %s b 0 %s %s 0 %s 0" % tuple(f_(v) for v in (rad, rad, rad, h_, rad, h_, rad - c, h_, rad + c, rad, rad - c, rad - c, rad))
                capR = "m 0 0 b %s 0 %s %s %s %s b %s %s %s %s 0 %s l 0 0" % tuple(f_(v) for v in (c, rad, rad - c, rad, rad, rad, rad + c, c, h_, h_))
                va = int(round(255 * (1 - float(o["box_a"] if o.get("box_a") is not None else look["box_a"]))))
                bcol = _ass_color(o.get("box_col") or look["box"] or "#0B0C0F", BLACK).rstrip("&")
                av = _track(_alpha, 255, [(t_in, 160, va, _EZ_OUT)] + ([(leave, OUT, 255, _EZ_IO)] if leave < END else []), END)
                a0 = t_in
                hs = [(said[r[m]] - 20, D, half[m], _EZ_GLIDE) for m in range(1, len(r))]
                grow = _track(lambda v: "\\fscx%.3f" % max(0.1, v), 200 * half[0] / 100.0, [(t, d, 200 * hv / 100.0, cv) for t, d, hv, cv in hs], END)
                put(2, s0, e, "B", "\\an5\\pos(%d,%d)\\1c%s&%s%s\\p1" % (width / 2, yc, bcol, av, grow), "m 0 0 l 100 0 100 %s 0 %s" % (f_(h_), f_(h_)))
                for side, cap in ((-1, capL), (1, capR)):
                    x0 = width / 2.0 + side * half[-1]
                    trk = _track(lambda v, s_=side: "\\frz%.6f" % -math.degrees(s_ * (v - half[-1]) / _FAR), half[0], hs, END)
                    put(2, s0, e, "B", "\\an%d\\pos(%d,%d)\\org(%d,%d)\\1c%s&%s%s\\p1" % (6 if side < 0 else 4, round(x0), yc, round(x0), yc + _FAR, bcol, av, trk), cap)
                room = _track(lambda v: _clip_tag((width / 2.0 - v, yc - h_, width / 2.0 + v, yc + h_)), half[0] + rad * 0.72, [(t, d, hv + rad * 0.72, cv) for t, d, hv, cv in hs], END)
                for m, i in enumerate(r):
                    xs = [states[k_][1][i] if k_ >= m else (width + states[k_][0]) / 2.0 + sum(wd[r[q_]] + gapk * z for q_ in range(k_ + 1, m)) + gapk * z + wd[i] / 2 for k_ in range(len(r))]
                    fin = xs[-1]
                    a = said[i]
                    path = _track(lambda v: "\\frz%.6f" % -math.degrees((v - fin) / _FAR), xs[0], [(said[r[k_]] - 20, D, xs[k_], _EZ_GLIDE) for k_ in range(1, len(r))], END)
                    done = said[i + 1] if i + 1 < n else END + 5
                    al = _track(_alpha, 255, [(a + 30, 260, 0, _EZ_OUT)] + ([(done, 260, 0x70, _EZ_OUT)] if done < END else []) + ([(leave, OUT, 255, _EZ_IO)] if leave < END else []), END)
                    bl = _track(lambda v: "\\blur%.1f" % v, z * 0.14, [(a + 30, 300, 0.0, _EZ_OUT)], END)
                    letters(4, "S", s0, e, fin, y, acol if raw[i].startswith(EM) else tcol, txts[i], "\\org(%d,%d)" % (round(fin), round(y) + _FAR) + path + al + room + (bl if anim == "own" else ""), shade=False)
            elif kind == "breathe":
                big = 1.17
                def at_(m):
                    ws = {j: wd[j] * (big if j == r[m] else 1.0) for j in r}
                    x_ = (width - sum(ws.values()) - gapk * z * (len(r) - 1)) / 2.0
                    res = {}
                    for j in r:
                        res[j] = x_ + ws[j] / 2
                        x_ += ws[j] + gapk * z
                    return res
                pos_ = [at_(m) for m in range(len(r))]
                D = 300
                for m, i in enumerate(r):
                    fin = pos_[-1][i]
                    path = _track(lambda v: "\\frz%.6f" % -math.degrees((v - fin) / _FAR), pos_[0][i], [(said[r[k_]], D, pos_[k_][i], _EZ_GLIDE) for k_ in range(1, len(r))], END)
                    on = said[i]
                    off = said[i + 1] if i + 1 < n else END + 9
                    grow = [(on, D, 100 * big, _EZ_GLIDE)] if m else []
                    sc = _track(lambda v: "\\fscx%.2f\\fscy%.2f" % (v, v), 100.0 if m else 100 * big, grow + ([(off, D, 100, _EZ_GLIDE)] if off < END and m < len(r) - 1 else []), END)
                    al = _track(_alpha, 255, [(t_in + 40 * m, 220, 0x60 if m else 0, _EZ_OUT)] + ([(on, 180, 0, _EZ_OUT)] if m else []) + ([(off, 220, 0x60, _EZ_OUT)] if off < END and m < len(r) - 1 else [])
                                + ([(leave, OUT, 255, _EZ_IO)] if leave < END else []), END)
                    org = "\\org(%d,%d)" % (round(fin), round(y) + _FAR)
                    letters(4, "S", s0, e, fin, y, tcol, txts[i], org + path + sc + al, shtags=org + path + sc + veil(t_in + 40 * m, 255, 220, 0x80))
                    # the accent comes up only while the word is said
                    ac = _track(_alpha, 255, [(on, 160, 0, _EZ_OUT)] + ([(off, 220, 255, _EZ_OUT)] if off < END and m < len(r) - 1 else []) + ([(leave, OUT, 255, _EZ_IO)] if leave < END else []), END)
                    letters(5, "S", s0, e, fin, y, acol, txts[i], org + path + sc + ac, shade=False)
            else:                                          # glide / marker: letters that turn on a card
                for m, i in enumerate(r):
                    if kind == "marker" and key <= i <= key2:
                        continue                           # the block uncovers this word
                    lag = t_in + 45 * m if kind == "glide" else said[i]
                    dy = z * 0.30 if anim == "own" else 0.0
                    mv = "\\org(%d,%d)" % (round(mid[i]) - _FAR, round(y)) + _track(lambda v: "\\frz%.6f" % -math.degrees(v / _FAR), dy, [(lag, 480, 0.0, _EZ_OUT)], END)
                    letters(4, "S", s0, e, mid[i], y, tcol, txts[i], mv + veil(lag, 255, 240), shtags=mv + veil(lag, 255, 240, 0x80))
                padx, padt, padb = z * 0.155, z * 0.17, z * 0.16
                R = {i: (left[i] - padx, base - ink_h - padt, left[i] + wd[i] + padx, base + padb) for i in r}
                if kind == "marker":
                    if not r[0] <= key <= r[-1]:
                        continue
                    k2 = min(key2, r[-1])
                    legs = [(said[key], (R[key][0], R[key][1], R[k2][2], R[key][3]), said[key])]
                else:
                    legs = [(said[i] if m else t_in + 90, R[i], said[i]) for m, i in enumerate(r)]
                hB = legs[0][1][3] - legs[0][1][1]
                rr = hB * (0.20 if kind == "glide" else 0.10)      # the round corners
                D = 340 if kind == "glide" else 420
                x1 = [l_[1][0] for l_ in legs]
                x2 = [l_[1][2] for l_ in legs]
                t0 = legs[0][0]
                # its two edges travel on their own: the front runs ahead, the back follows (it stretches like a drop)
                def edges(t):
                    a_, b_ = x1[0], x1[0]
                    b_ += (x2[0] - x1[0]) * (_bez(_EZ_OUT, max(0.0, min(1.0, (t - t0) / float(D)))))
                    for m in range(1, len(legs)):
                        s_ = legs[m][0]
                        b_ += (x2[m] - x2[m - 1]) * _bez(_EZ_GLIDE, max(0.0, min(1.0, (t - s_ + 40) / float(D * 0.82))))
                        a_ += (x1[m] - x1[m - 1]) * _bez(_EZ_GLIDE, max(0.0, min(1.0, (t - s_ + 10) / float(D * 0.95))))
                    return a_, max(b_, a_ + 2 * rr)
                ts = {t0}
                for m, l_ in enumerate(legs):
                    ts.update(int(l_[0] - 40 + 22 * k_) for k_ in range(int((D + 60) / 22) + 2))
                ts = sorted(t for t in ts if t0 <= t < END)
                y1, y2 = legs[0][1][1], legs[0][1][3]
                clip = lambda t: "\\clip(%d,%d,%d,%d)" % (round(edges(t)[0]), round(y1), round(edges(t)[1]), round(y2))
                cl, was, prev = [clip(t0)], t0, clip(t0)
                for t in ts[1:]:
                    now = clip(t)
                    if now != prev:
                        cl.append("\\t(%d,%d,%s)" % (was - t0, t - t0, now))
                    was, prev = t, now
                # the card: drawn as wide as the line, cut by the travelling edges; round corners ride on them
                c_ = rr * 0.4477
                f_ = lambda v: ("%.1f" % v).rstrip("0").rstrip(".")
                a_abs = s0 + t0 / 1000.0
                vv = "" if leave >= END else "\\fad(0,%d)" % OUT
                # body between the round ends
                bodyc, was, first_ = [], t0, True
                inner = lambda t: "\\clip(%d,%d,%d,%d)" % (int(edges(t)[0] + rr) - 1, round(y1), max(int(edges(t)[0] + rr), int(edges(t)[1] - rr) + 2), round(y2))
                prev = inner(t0)
                bodyc.append(prev)
                for t in ts[1:]:
                    now = inner(t)
                    if now != prev:
                        bodyc.append("\\t(%d,%d,%s)" % (was - t0, t - t0, now))
                    was, prev = t, now
                xa, xb = min(x1) - 4, max(x2) + 4
                put(5, a_abs, e, "B", "\\an7\\pos(%d,%d)\\1c%s&%s%s\\p1" % (round(xa), round(y1), acol, vv, "".join(bodyc)), "m 0 0 l %s 0 %s %s 0 %s" % (f_(xb - xa), f_(xb - xa), f_(round(y2) - round(y1)), f_(round(y2) - round(y1))))
                hh = round(y2) - round(y1)
                endL = "m %s 0 l %s %s b %s %s 0 %s 0 %s l 0 %s b 0 %s %s 0 %s 0" % tuple(f_(v) for v in (rr, rr, hh, c_, hh, hh - c_, hh - rr, rr, c_, c_, rr))
                endR = "m 0 0 b %s 0 %s %s %s %s l %s %s b %s %s %s %s 0 %s l 0 0" % tuple(f_(v) for v in (rr - c_, rr, c_, rr, rr, rr, hh - rr, rr, hh - c_, rr - c_, hh, hh))
                for side, cap in ((0, endL), (1, endR)):
                    fin = edges(END + 999)[side]
                    fr = lambda t: "\\frz%.6f" % -math.degrees((edges(t)[side] - fin) / _FAR)
                    seq, was, prev = [fr(t0)], t0, fr(t0)
                    for t in ts[1:]:
                        now = fr(t)
                        if now != prev:
                            seq.append("\\t(%d,%d,%s)" % (was - t0, t - t0, now))
                        was, prev = t, now
                    X = round(fin)
                    put(5, a_abs, e, "B", "\\an%d\\pos(%d,%d)\\org(%d,%d)\\1c%s&%s%s\\p1" % (7 if side == 0 else 9, X, round(y1), X, round(y1) + _FAR, acol, vv, "".join(seq)), cap)
                for i in r:
                    if kind == "marker" and not key <= i <= key2:
                        continue
                    letters(6, "S", a_abs, e, mid[i], y, ink, txts[i], vv + "".join(cl), shade=False)
    styles = [st % ("S", font, size, tcol, tcol, ocol), st % ("B", font, size, acol, acol, acol)]
    return _header(width, height, "\n".join(styles)) + "\n".join(lines) + "\n"


TAG_TEXT = "Amharic Captions Pro"


def _tag_line(width, height, start, end):
    """The free version's small tag in the top corner (paid: none)."""
    size = max(12, round(min(width, height) * 0.028))
    return ("Dialogue: 5,%s,%s,S,,0,0,0,,{\\an9\\pos(%d,%d)\\fs%d\\bord%.1f\\shad0\\1c&H00FFFFFF&\\3c&H00000000&"
            "\\alpha&H30&\\fn%s}%s") % (_ts(start), _ts(end), width - round(width * 0.03), round(height * 0.03),
                                       size, size * 0.08, FONT, TAG_TEXT)


def plan(cues):
    """(t0, duration, words shifted to t0): the overlay covers only the
    captions (from a moment before the first to a moment after the last)."""
    global _CUE_ENDS, _CUE_SIG
    words = words_from_cues(cues)
    if not words:
        return 0.0, 0.0, []
    t0 = max(0.0, words[0][1] - 0.25)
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


def _overlay_codec(job):
    """ffmpeg codec args for the transparent caption layer (.mov).

    Windows: QuickTime Animation (qtrle, argb) - Premiere on Windows shows it
    right. Mac: ProRes 4444 with alpha - Premiere on Apple Silicon decoded
    qtrle as smeared streaks (customer screenshot, 1.16.7). job["codec"]
    ("qtrle" / "prores") overrides, for tests."""
    want = job.get("codec") or ("prores" if sys.platform == "darwin" else "qtrle")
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
        t0, dur, words = plan(job["cues"])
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
    global _SPAN_LOG
    _SPAN_LOG = []
    try:
        script = build(words, style, w, h, opts=job.get("opts"))
        spans = sorted((round(a, 3), round(b, 3)) for a, b in _SPAN_LOG)
    finally:
        _SPAN_LOG = None
    captions_only = script
    if job.get("tag"):
        script += _tag_line(w, h, 0, dur) + "\n"
    if mode == "script":
        with open(job["out"], "w", encoding="utf-8") as f:
            f.write(script)
        return {"t0": 0.0, "duration": round(dur, 3), "out": job["out"]}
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
            cmd = [job["ffmpeg"], "-y", "-v", "error", "-f", "lavfi",
                   "-i", "color=c=black@0.0:s=%dx%d:r=%s:d=%.3f,format=rgba" % (w, h, ("%.5f" % fps).rstrip("0").rstrip("."), dur),
                   "-vf", "subtitles=c.ass:fontsdir=fonts:alpha=1"] + _overlay_codec(job)
        cmd += ["-progress", "pipe:1", "-nostats", out]
        proc = subprocess.Popen(cmd, cwd=tmp, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                universal_newlines=True, encoding="utf-8", errors="replace")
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
            return {"t0": round(t0, 3), "duration": round(dur, 3), "out": out, "spans": [list(x) for x in spans]}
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
