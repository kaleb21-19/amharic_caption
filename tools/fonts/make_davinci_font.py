"""1.95.70: "Amharic Captions Sans" Bold, for DaVinci only.

DaVinci's Text+ draws every letter from ONE font, with no fallback. The shipped
Noto Sans Ethiopic Bold has only Ethiopic letters, so "2026", "ABC" and "%"
came out as empty boxes (measured in DaVinci 21.1.1). The MP4 does not have
this: amh_styles writes Latin letters and digits in Lato.
So: Noto Sans Ethiopic Bold exactly as shipped (same letters, widths, line
height) + every letter it lacks from Lato Bold, as the MP4 shows them.

Both are OFL 1.1. Lato is a Reserved Font Name -> the font has its own name.

Developer tool only (needs fontTools):  python tools/fonts/make_davinci_font.py
"""
import os

from fontTools.pens.recordingPen import DecomposingRecordingPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

HERE = os.path.dirname(os.path.abspath(__file__))
FAMILY, OUT = "Amharic Captions Sans", "AmharicCaptionsSans-Bold.ttf"
# Latin, its accents, punctuation, money signs: what captions type
RANGES = [(0x20, 0x7E), (0xA0, 0x17F), (0x2010, 0x2027), (0x2030, 0x203A), (0x20A0, 0x20BF), (0x2122, 0x2122), (0x2212, 0x2212)]


def main():
    base = TTFont(os.path.join(HERE, "NotoSansEthiopic-Bold.ttf"))
    lato = TTFont(os.path.join(HERE, "Lato-Bold.ttf"))
    k = base["head"].unitsPerEm / lato["head"].unitsPerEm
    have, src, gs = set(base.getBestCmap()), lato.getBestCmap(), lato.getGlyphSet()
    # the old hinting would be applied to letters it was not made for
    for t in ("fpgm", "prep", "cvt ", "gasp", "DSIG", "hdmx", "VDMX", "LTSH"):
        if t in base:
            del base[t]
    for g in base["glyf"].glyphs.values():
        g.expand(base["glyf"])
        if hasattr(g, "program"):
            g.program.fromBytecode(b"")
    order, added = base.getGlyphOrder()[:], {}
    for a, b in RANGES:
        for u in range(a, b + 1):
            if u in have or u not in src:
                continue
            pen = TTGlyphPen(None)
            rec = DecomposingRecordingPen(gs)          # accents: plain outlines
            gs[src[u]].draw(rec)
            rec.replay(TransformPen(pen, (k, 0, 0, k, 0, 0)))
            name = "lat%04X" % u
            glyph = pen.glyph()
            glyph.recalcBounds(None)
            base["glyf"].glyphs[name] = glyph
            base["hmtx"][name] = (round(gs[src[u]].width * k), getattr(glyph, "xMin", 0) if glyph.numberOfContours else 0)
            order.append(name)
            added[u] = name
    base.setGlyphOrder(order)
    base["glyf"].glyphOrder = order
    base["maxp"].numGlyphs = len(order)
    for t in base["cmap"].tables:
        if t.isUnicode():
            t.cmap.update({u: n for u, n in added.items() if u < 0x10000})
    name = base["name"]
    cr = name.getDebugName(0)
    for nid in (3, 5, 7, 8, 9, 10, 11, 12, 16, 17, 21, 22, 25):
        name.removeNames(nameID=nid)
    for nid, v in ((0, cr + "; Latin letters: " + (lato["name"].getDebugName(0) or "")), (1, FAMILY), (2, "Bold"),
                   (3, "AmharicCaptionsSans-Bold;1.95.70"), (4, FAMILY + " Bold"), (5, "Version 1.000"), (6, "AmharicCaptionsSans-Bold")):
        name.setName(v, nid, 3, 1, 0x409)
        name.setName(v.encode("ascii", "ignore").decode(), nid, 1, 0, 0)
    base["OS/2"].recalcUnicodeRanges(base)
    base["OS/2"].recalcCodePageRanges(base)
    base.save(os.path.join(HERE, OUT))
    print("%s: %d letters added, %d KB" % (OUT, len(added), os.path.getsize(os.path.join(HERE, OUT)) // 1024))


if __name__ == "__main__":
    main()
