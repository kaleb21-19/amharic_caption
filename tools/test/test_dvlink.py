#!/usr/bin/env python3
"""test_dvlink.py - captions for the edit that is open in DaVinci (1.95.136):
app/amh_dvlink.py puts them in the timeline's own file, corrects words without
touching the style, and brings quiet pieces up for the engine. Made-up files;
DaVinci itself was tried by hand (docs in GOTCHAS).

Run:  python tools/test/test_dvlink.py
"""
import os
import re
import sys
import tempfile
import zipfile

import numpy as np

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
sys.path.insert(0, os.path.join(ROOT, "app"))
import amh_dvlink as L  # noqa: E402

A, B, SA, SB = ("%08d-0000-0000-0000-000000000000" % i for i in (1, 2, 3, 4))
TMP = tempfile.mkdtemp()
P = lambda n: os.path.join(TMP, n)  # noqa: E731


def drt(name, subs="<SubtitleTrackVec/>"):
    """a timeline (A) with another one nested in it (B)"""
    seq = lambda s, v: "<X><Sequence>%s</Sequence><VideoTrackVec>clips of %s</VideoTrackVec>%s</X>" % (s, s, v)  # noqa: E731
    with zipfile.ZipFile(P(name), "w") as z:
        z.writestr("project.xml", "<P><TimelineHandleVec>\n <Element>%s</Element></TimelineHandleVec></P>" % A)
        z.writestr("MediaPool/Master/MpFolder.xml", '<Sm2Timeline DbId="%s"><Sm2Sequence DbId="%s"/></Sm2Timeline><Sm2Timeline DbId="%s"><Sm2Sequence DbId="%s"/></Sm2Timeline>' % (B, SB, A, SA))
        z.writestr("SeqContainer/b.xml", seq(SB, "<SubtitleTrackVec/>"))
        z.writestr("SeqContainer/a.xml", seq(SA, subs))
    return P(name)


def part(f, n="a"):
    with zipfile.ZipFile(f) as z:
        return z.read("SeqContainer/%s.xml" % n).decode("utf-8")


names = lambda f: re.findall(r"<Name>(.*?)</Name>", part(f))  # noqa: E731

# -- frames ------------------------------------------------------------------
assert abs(L.fps_exact("29.97") - 30000 / 1001) < 1e-9 and L.fps_exact("30") == 30 and abs(L.fps_exact("23.976") - 24000 / 1001) < 1e-9
assert abs(L.fps_exact(29.970030) - 30000 / 1001) < 1e-9
fr = L.frames([[2, 3, "ሁለት"], [0.5, 2.4, "አንድ"], [4, 5, " "], [9, 12, "መጨረሻ"], [30, 31, "ውጪ"]], "25", 90000, 90000 + 250)
assert fr == [(90013, 37, "አንድ"), (90050, 25, "ሁለት"), (90225, 25, "መጨረሻ")], fr
print("  PASS  times: exact rate, in order, never two at once, none past the end")

# -- put ---------------------------------------------------------------------
src = drt("e.drt")
job = dict(src=src, dst=P("c.drt"), cues=[[0, 1, "ሀ & <ለ>"], [1, 2, "ሐ"]], fps="25", start=90000, stop=90100)
assert L.put(job) == {"n": 2, "first": 90000, "last": 90025, "track": 1}
assert names(P("c.drt")) == ["ሀ &amp; &lt;ለ&gt;", "ሐ"]
assert part(P("c.drt"), "b") == part(src, "b"), "the nested timeline is not touched"
assert L.TRACKS.sub("<SubtitleTrackVec/>", part(P("c.drt"))) == part(src), "nothing but the captions"
own = drt("own.drt", re.search(r"<SubtitleTrackVec>.*</SubtitleTrackVec>", part(P("c.drt")), re.S).group(0))
r = L.put(dict(job, src=own, dst=P("own2.drt"), cues=[[3, 4, "መ"]]))
assert r["track"] == 2 and names(P("own2.drt")) == ["ሀ &amp; &lt;ለ&gt;", "ሐ", "መ"], "the editor's own subtitles stay"
for bad in ([], [[0, 1, " "]]):
    try:
        L.put(dict(job, cues=bad))
        raise SystemExit("no captions must be refused")
    except L.Bad:
        pass
print("  PASS  put: one track in the edit's own file, all else byte for byte")

# -- the size in a tall picture ----------------------------------------------
as_saved = ("000000010000000300000012004e0075006d004c006100790065007200730000000200000000000000003e004500780063006c0075006400650054007200610063006b00"
            "460072006f006d00530065007100750065006e0063006500430061006300680069006e00670000000100010000001e00450066006600650063007400460069006c00"
            "74006500720073004200410000000c0000000033000000020000002b800a2808880118004a004a004a0908131a050a0308dc014a004a004a004a004a004a004a004a004a004a00")
assert L.track_blob(110) == as_saved, "size 110 exactly as DaVinci 21.1 saved it"
assert L.track_blob(58) == L.TRACK_BLOB
assert L.fit(12, 1920, 1080) == L.fit(25, 1920, 1080) == L.fit(12, 0, 0) == L.fit(0, 1080, 1920) == L.fit(2, 1080, 1920) == 58
assert L.fit(12, 1080, 1920) == L.fit(12, 2160, 3840) == 45 and L.fit(21.44, 1080, 1080) == 45 and L.fit(60, 1080, 1920) == 20
L.put(dict(job, em=12, w=1080, h=1920))
assert L.track_blob(45) in part(P("c.drt")) and L.TRACK_BLOB + "<" not in part(P("c.drt"))
tall = dict(src=drt("tall.drt", L.TRACKS.search(part(P("c.drt"))).group(0)), dst=P("t2.drt"), old=job["cues"], fps="25", start=90000, stop=90100, w=1080, h=1920, em0=12, em=15)
for end in (1, 1.5):                                 # a longer word; captions cut anew
    L.fix(dict(tall, cues=[[0, end, "ሀ & <ለ> ሁሁሁ"], [2, 3, "ሐ"]]))
    assert L.track_blob(36) in part(P("t2.drt")) and L.track_blob(45) not in part(P("t2.drt")), "fitted to the longer line"
mine = drt("mine.drt", L.TRACKS.search(part(P("c.drt"))).group(0).replace(L.track_blob(45), L.track_blob(50)))
L.fix(dict(tall, src=mine, cues=[[0, 1, "ሀ & <ለ> ሁሁሁ"], [1, 2, "ሐ"]]))
assert L.track_blob(50) in part(P("t2.drt")), "a size the editor chose in DaVinci stays"
print("  PASS  size: a tall picture keeps the longest line inside, a wide one stays DaVinci's own")
L.put(job)

# -- fix ---------------------------------------------------------------------
x = part(P("c.drt")).replace("<UserDefinedName/>", "<Style>gold</Style>")
styled = drt("styled.drt", re.search(r"<SubtitleTrackVec>.*</SubtitleTrackVec>", x, re.S).group(0))
fix = dict(src=styled, dst=P("f.drt"), old=job["cues"], cues=[[0, 1, "ሀ & <በ>"], [1, 2, "ሐ"]], fps="25", start=90000, stop=90100)
r = L.fix(fix)
assert (r["changed"], r["missed"], r["again"], r["n"]) == (1, 0, False, 2), r
assert names(P("f.drt")) == ["ሀ &amp; &lt;በ&gt;", "ሐ"] and part(P("f.drt")) == part(styled).replace("&lt;ለ&gt;", "&lt;በ&gt;")
r = L.fix(dict(fix, old=[[0, 1, "ሌላ"], [1, 2, "ሐ"]]))
assert (r["changed"], r["missed"]) == (0, 1), "a caption the editor rewrote in DaVinci stays"
r = L.fix(dict(fix, cues=[[0, 2, "ሀ ሐ"]]))
assert r["again"] and r["n"] == 1 and names(P("f.drt")) == ["ሀ ሐ"] and "<Style>gold</Style>" in part(P("f.drt")), "joined: written anew in the same styled track"
try:
    L.fix(dict(fix, src=src))
    raise SystemExit("no captions there")
except L.Bad:
    pass
print("  PASS  fix: only the changed words, the style stays")

# -- the sound ---------------------------------------------------------------
rng, s = np.random.default_rng(1), L.RATE
loud = (rng.standard_normal(4 * s) * 4000).astype(np.int16)
q = np.concatenate([loud, (loud * 0.25).astype(np.int16), (loud * 0.0005).astype(np.int16), (loud[:s] * 0.25).astype(np.int16)])
g = L.gains(np, q, [(0, 4 * s, 1), (4 * s, 8 * s, 2), (8 * s, 12 * s, 3), (12 * s, 13 * s, 2)])
db = [round(k[2]) for k in g]
assert db == [0, 12, 0, 12], db
assert [round(k[2]) for k in L.gains(np, loud, [(0, len(loud), 1)])] == [0], "one camera: as it is"
assert sum(b - a for a, b, _ in g) == len(q)
print("  PASS  sound: the quiet camera comes up, silence does not")
R = L.recordings
assert R([(0, 5, 1), (5, 12, 1), (12, 20, 2), (20, 21, 1), (21, 30, 2)], 30) == [[0.0, 12], [12, 20], [20, 30]], R([(0, 5, 1), (5, 12, 1), (12, 20, 2), (20, 21, 1), (21, 30, 2)], 30)
assert R([(0, 5, 1), (5, 12, 2), (0, 12, 9)], 12) == [[0.0, 12]], "music or a microphone over the cut: one piece"
assert R([(0, 5, 1), (8, 12, 2)], 12) == [[0.0, 8], [8, 12]] and R([], 9) == [[0.0, 9]]
import shutil, wave  # noqa: E401,E402
ff = shutil.which("ffmpeg")
if ff:
    with wave.open(P("s.wav"), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(48000)  # noqa: E702
        w.writeframes(np.concatenate([loud] * 4).tobytes())
    r = L.sound(ff, dict(src=P("s.wav"), dst=P("o.wav"), parts=P("part"), fps="25", cuts=[[0, 100, 1], [100, 200, 2]]))
    assert [(p["offset"], round(p["duration"], 2)) for p in r["parts"]] == [(0.0, 4.0), (4.0, 4.0)] and abs(r["secs"] - 8) < 0.01 and not r["silent"], r
    assert wave.open(r["parts"][1]["wav"]).getparams()[1:4] == (2, 16000, 64000)
print("  PASS  recordings: read one at a time, only where every sound changes")
print("ALL PASS (6 checks)")
