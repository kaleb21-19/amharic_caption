"""The font that makes Amharic readable INSIDE CapCut (its text box, its caption
list and the labels on its timeline). Windows only.

CapCut's own interface has no Amharic letters and asks Windows' fonts one after
the other, by name. The first, the old "8514oem" (on every Windows), says it has
every letter and draws nothing - so the editor saw an empty box while the video
picture was right (CapCut 9.6, and the same in a plain Qt program).
So: Noto Sans Ethiopic Regular exactly as shipped, under a name that comes before
it: "0 Amharic". Checked in CapCut 9.6: text box, list and labels all readable.

OFL 1.1; Noto Sans Ethiopic has no Reserved Font Name.
Developer tool only (needs fontTools):  python tools/fonts/make_capcut_font.py
"""
import os

from fontTools.ttLib import TTFont

HERE = os.path.dirname(os.path.abspath(__file__))
FAMILY, OUT = "0 Amharic", "AmharicForCapCut-Regular.ttf"


def main():
    f = TTFont(os.path.join(HERE, "NotoSansEthiopic-Regular.ttf"), recalcTimestamp=False)
    for n in list(f["name"].names):
        if n.nameID in (16, 17, 21, 22, 25):
            f["name"].removeNames(nameID=n.nameID)
        elif n.nameID in (1, 4):
            n.string = FAMILY
        elif n.nameID == 6:
            n.string = "AmharicForCapCut-Regular"
        elif n.nameID == 3:
            n.string = "AmharicForCapCut-1"
    f.save(os.path.join(HERE, OUT))


if __name__ == "__main__":
    main()
