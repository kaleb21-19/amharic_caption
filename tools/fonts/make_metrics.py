"""Letter widths of the caption fonts -> metrics.json (shipped with the fonts).

The modern caption styles place every word themselves (a highlight that
glides from word to word, a word that grows without pushing the others), so
they need each word's width exactly as libass will draw it. libass sizes a
font so that usWinAscent + usWinDescent = the ASS font size; one font unit is
then size / (usWinAscent + usWinDescent) pixels (checked against real
renders in tools/test/test_styles.py).

Run after changing a font (needs fontTools, a developer tool only):
  python tools/fonts/make_metrics.py
"""
import json
import os

from fontTools.ttLib import TTFont

HERE = os.path.dirname(os.path.abspath(__file__))
ORIGINAL = ("Noto Sans Ethiopic", "Menbere", "Noto Serif Ethiopic", "Abyssinica SIL")
# (family name in the font, bold?, file libass uses for it)
FACES = [
    ("Noto Sans Ethiopic", 0, "NotoSansEthiopic-Regular.ttf"),
    ("Noto Sans Ethiopic", 1, "NotoSansEthiopic-Bold.ttf"),
    ("Menbere", 0, "Menbere-Regular.ttf"),
    ("Menbere", 1, "Menbere-Bold.ttf"),
    ("Noto Serif Ethiopic", 0, "NotoSerifEthiopic-Regular.ttf"),
    ("Noto Serif Ethiopic", 1, "NotoSerifEthiopic-Bold.ttf"),
    ("Abyssinica SIL", 0, "AbyssinicaSIL-Regular.ttf"),
    ("Abyssinica SIL", 1, "AbyssinicaSIL-Regular.ttf"),   # no bold file: libass thickens it
    # 1.28.0: more Amharic fonts (one file each: libass thickens it for bold)
    ("Ethiopic Yebse", 0, "yebse.ttf"),
    ("Ethiopic Yebse", 1, "yebse.ttf"),
    ("Ethiopic WashRa Bold", 0, "washrab.ttf"),
    ("Ethiopic WashRa Bold", 1, "washrab.ttf"),
    ("Agbalumo", 0, "Agbalumo-Regular.ttf"),
    ("Agbalumo", 1, "Agbalumo-Regular.ttf"),
    ("Ethiopic Tint", 0, "tint.ttf"),
    ("Ethiopic Tint", 1, "tint.ttf"),
    ("Ethiopic Fantuwua", 0, "fantuwua.ttf"),
    ("Ethiopic Fantuwua", 1, "fantuwua.ttf"),
    ("Ethiopia Jiret", 0, "jiret.ttf"),
    ("Ethiopia Jiret", 1, "jiret.ttf"),
    ("Hibur Mono", 0, "HiburMono-Regular.ttf"),
    ("Hibur Mono", 1, "HiburMono-Regular.ttf"),
    ("Ethiopic Yigezu Bisrat Gothic", 0, "yigezubisratgothic.ttf"),
    ("Ethiopic Yigezu Bisrat Gothic", 1, "yigezubisratgothic.ttf"),
    # 1.94.37: the English partners (amh_styles.LATIN_PARTNER) - measured so a
    # mixed Amharic + English line is placed where libass draws it
    ("Lato", 0, "Lato-Regular.ttf"),
    ("Lato", 1, "Lato-Bold.ttf"),
    ("Lato Black", 0, "Lato-Black.ttf"),       # 1.95.78 the numbers of the Black weights
    ("Lato Black", 1, "Lato-Black.ttf"),
    ("Caveat Brush", 0, "CaveatBrush-Regular.ttf"),
    ("Caveat Brush", 1, "CaveatBrush-Regular.ttf"),
    ("Patrick Hand", 0, "PatrickHand-Regular.ttf"),
    ("Patrick Hand", 1, "PatrickHand-Regular.ttf"),
]
# 1.94.81: the other free Amharic fonts (one file each; the thin / light /
# medium weights are drawn without Bold, so both entries measure the file)
for _fam, _file in (
        ("Ethiopic WashRa SemiBold", "washrasb.ttf"), ("Ethiopic Zelan", "zelan.ttf"),
        ("Ethiopic Hiwua", "hiwua.ttf"), ("Ethiopic Wookianos", "wookianos.ttf"),
        ("Ethiopic Yigezu Bisrat Goffer", "goffer.ttf"), ("Google Sans", "GoogleSans.ttf"),
        ("Noto Sans Ethiopic Light", "NotoSansEthiopic-Light.ttf"),
        ("Noto Sans Ethiopic Medium", "NotoSansEthiopic-Medium.ttf"),
        ("Noto Sans Ethiopic Black", "NotoSansEthiopic-Black.ttf"),
        ("Noto Sans Ethiopic Condensed", "NotoSansEthiopic-CondensedBold.ttf"),
        ("Noto Sans Ethiopic Condensed Black", "NotoSansEthiopic-CondensedBlack.ttf"),
        ("Noto Serif Ethiopic Light", "NotoSerifEthiopic-Light.ttf"),
        ("Noto Serif Ethiopic Medium", "NotoSerifEthiopic-Medium.ttf"),
        ("Noto Serif Ethiopic Black", "NotoSerifEthiopic-Black.ttf"),
        ("Noto Serif Ethiopic Condensed", "NotoSerifEthiopic-CondensedBold.ttf"),
        ("Menbere Thin", "Menbere-Thin.ttf"), ("Menbere Light", "Menbere-Light.ttf"),
        ("Menbere Medium", "Menbere-Medium.ttf")):
    FACES += [(_fam, 0, _file), (_fam, 1, _file)]
# the weight steps of the premium looks (make_weights.STEPS), always drawn as they are
for _w in ("SemiBold",) + tuple("V%d" % w for w in range(350, 801, 50) if w != 600):
    FACES += [("Noto Sans Ethiopic " + _w, 0, "NotoSansEthiopic-%s.ttf" % _w)]
FACES += [("Noto Sans Ethiopic SemiBold", 1, "NotoSansEthiopic-SemiBold.ttf"), ("Noto Serif Ethiopic V700", 0, "NotoSerifEthiopic-V700.ttf")]


def main():
    out = {}
    for family, bold, fname in FACES:
        f = TTFont(os.path.join(HERE, fname))
        o = f["OS/2"]
        hmtx = f["hmtx"]
        adv = {}
        for cp, g in sorted(f.getBestCmap().items()):
            if cp < 0x10000:
                adv[str(cp)] = hmtx[g][0]
        widths = sorted(adv.values())
        # where Ethiopic letters really are (font units above the baseline):
        # the highlight box is centred on the letters, not on the line box
        gs = f.getGlyphSet()
        from fontTools.pens.boundsPen import BoundsPen
        tops, bottoms = [], []
        for cp in range(0x1200, 0x1380):
            g = f.getBestCmap().get(cp)
            if g:
                pen = BoundsPen(gs)
                gs[g].draw(pen)
                if pen.bounds:
                    bottoms.append(pen.bounds[1])
                    tops.append(pen.bounds[3])
        if not tops:                                   # an English partner: its capitals instead
            pen = BoundsPen(gs)
            gs[f.getBestCmap()[ord("H")]].draw(pen)
            bottoms.append(0)
            tops.append(pen.bounds[3])
        tops.sort()
        bottoms.sort()
        out["%s|%d" % (family, bold)] = {
            "em": o.usWinAscent + o.usWinDescent,      # font units per ASS font size
            "ascent": o.usWinAscent,
            "descent": o.usWinDescent,
            "fallback": widths[len(widths) // 2],
            "ink_top": tops[len(tops) // 2],
            "ink_bottom": bottoms[len(bottoms) // 2],
            "upm": f["head"].unitsPerEm,                # a browser sizes the font by this
            "adv": adv,
        }
    # 1.28.0: the fonts added later draw their letters bigger or smaller than
    # Noto Sans at the same size; "scale" makes them look the same size (the
    # first four keep 1.0, so captions people already made do not change;
    # 1.94.81: up to 1.8 - Google Sans draws its Amharic small for its size)
    base = out["Noto Sans Ethiopic|1"]
    ink = lambda m: (m["ink_top"] - m["ink_bottom"]) / float(m["em"])
    for k, m in out.items():
        fam = k.split("|")[0]
        m["scale"] = 1.0 if fam in ORIGINAL else round(max(0.7, min(1.8, ink(base) / ink(m))), 3)
    with open(os.path.join(HERE, "metrics.json"), "w", encoding="utf-8") as fh:
        json.dump(out, fh, separators=(",", ":"), sort_keys=True)
    print("metrics.json: %d faces, %d bytes" % (len(out), os.path.getsize(os.path.join(HERE, "metrics.json"))))


if __name__ == "__main__":
    main()
