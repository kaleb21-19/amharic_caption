"""1.94.81: the extra weights of Noto Sans / Noto Serif Ethiopic and Menbere as
static font files (libass and Premiere pick a font by family name, so each
weight is its own family: "Noto Sans Ethiopic Black", "Menbere Light", ...).

The sources are the variable fonts from github.com/google/fonts (ofl/
notosansethiopic, ofl/notoserifethiopic, ofl/menbere). All three are OFL 1.1
with NO Reserved Font Name, so these instances may keep their names.
Google Sans is shipped unmodified (its variable file as published).

Developer tool only (needs fontTools):
  python tools/fonts/make_weights.py <folder with the three variable fonts> [--steps]
(--steps: only the small weight steps of the premium looks)
then python tools/fonts/make_metrics.py
"""
import os
import sys

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

HERE = os.path.dirname(os.path.abspath(__file__))
# (source file, axis values, family name, bold?, output file)
WEIGHTS = [
    ("NotoSansEthiopic-VF.ttf", {"wght": 300, "wdth": 100}, "Noto Sans Ethiopic Light", False, "NotoSansEthiopic-Light.ttf"),
    ("NotoSansEthiopic-VF.ttf", {"wght": 500, "wdth": 100}, "Noto Sans Ethiopic Medium", False, "NotoSansEthiopic-Medium.ttf"),
    ("NotoSansEthiopic-VF.ttf", {"wght": 900, "wdth": 100}, "Noto Sans Ethiopic Black", False, "NotoSansEthiopic-Black.ttf"),
    ("NotoSansEthiopic-VF.ttf", {"wght": 700, "wdth": 62.5}, "Noto Sans Ethiopic Condensed", True, "NotoSansEthiopic-CondensedBold.ttf"),
    ("NotoSansEthiopic-VF.ttf", {"wght": 900, "wdth": 62.5}, "Noto Sans Ethiopic Condensed Black", False, "NotoSansEthiopic-CondensedBlack.ttf"),
    ("NotoSerifEthiopic-VF.ttf", {"wght": 300, "wdth": 100}, "Noto Serif Ethiopic Light", False, "NotoSerifEthiopic-Light.ttf"),
    ("NotoSerifEthiopic-VF.ttf", {"wght": 500, "wdth": 100}, "Noto Serif Ethiopic Medium", False, "NotoSerifEthiopic-Medium.ttf"),
    ("NotoSerifEthiopic-VF.ttf", {"wght": 900, "wdth": 100}, "Noto Serif Ethiopic Black", False, "NotoSerifEthiopic-Black.ttf"),
    ("NotoSerifEthiopic-VF.ttf", {"wght": 700, "wdth": 62.5}, "Noto Serif Ethiopic Condensed", True, "NotoSerifEthiopic-CondensedBold.ttf"),
    ("Menbere-VF.ttf", {"wght": 100}, "Menbere Thin", False, "Menbere-Thin.ttf"),
    ("Menbere-VF.ttf", {"wght": 300}, "Menbere Light", False, "Menbere-Light.ttf"),
    ("Menbere-VF.ttf", {"wght": 500}, "Menbere Medium", False, "Menbere-Medium.ttf"),
]
# The premium looks (Voice, Silk, Gold, Glide): slightly narrow letters in
# small weight steps, so a word can swell while it is spoken (amh_styles.
# _VOICE_W). 600 is also a font of its own ("SemiBold"); the others are only
# used by the looks. Drawn big and moving, never on a pixel grid: no hinting,
# which halves the files.
STEPS = [("NotoSansEthiopic-VF.ttf", {"wght": w, "wdth": 88},
          "Noto Sans Ethiopic " + ("SemiBold" if w == 600 else "V%d" % w), False,
          "NotoSansEthiopic-" + ("SemiBold" if w == 600 else "V%d" % w) + ".ttf") for w in range(350, 801, 50)]
STEPS.append(("NotoSerifEthiopic-VF.ttf", {"wght": 700, "wdth": 88}, "Noto Serif Ethiopic V700", False, "NotoSerifEthiopic-V700.ttf"))


def unhint(f):
    for t in ("fpgm", "prep", "cvt ", "cvar", "hdmx", "VDMX", "LTSH", "DSIG"):
        if t in f:
            del f[t]
    for g in f["glyf"].glyphs.values():
        g.expand(f["glyf"])
        g.removeHinting()
    f["gasp"].gaspRange = {65535: 0x000A} if "gasp" in f else {}


def rename(f, family, bold, wght):
    """One family per weight: name IDs 1/2/4/6, no typographic names, the
    weight class and the bold bits set to match."""
    style = "Bold" if bold else "Regular"
    full = family + (" Bold" if bold else "")
    ps = full.replace(" ", "")
    name = f["name"]
    for nid in (16, 17, 21, 22, 25):
        name.removeNames(nameID=nid)
    for nid, val in ((1, family), (2, style), (3, ps + ";1.94.81"), (4, full), (6, ps)):
        name.setName(val, nid, 3, 1, 0x409)
        name.setName(val, nid, 1, 0, 0)
    os2 = f["OS/2"]
    os2.usWeightClass = wght
    sel = os2.fsSelection & ~(1 | 32 | 64)            # italic, bold, regular bits off
    os2.fsSelection = sel | (32 if bold else 64)
    f["head"].macStyle = (f["head"].macStyle & ~1) | (1 if bold else 0)
    if "STAT" in f:
        del f["STAT"]


def main(src, only_steps=False):
    for vf, axes, family, bold, out in ([] if only_steps else WEIGHTS) + STEPS:
        f = TTFont(os.path.join(src, vf))
        axes = {k: v for k, v in axes.items() if k in [a.axisTag for a in f["fvar"].axes]}
        inst = instantiateVariableFont(f, axes, updateFontNames=False)
        rename(inst, family, bold, int(axes["wght"]) if out not in [s[4] for s in STEPS] else 400)
        if out in [s[4] for s in STEPS]:
            unhint(inst)
        inst.save(os.path.join(HERE, out))
        print("%-38s %s  %d KB" % (family + (" Bold" if bold else ""), out, os.path.getsize(os.path.join(HERE, out)) // 1024))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "src"), "--steps" in sys.argv)
