#!/usr/bin/env python3
"""amh_dvlink.py - captions for the edit that is open in DaVinci Resolve.

    python amh_dvlink.py sound <ffmpeg> <job.json>   the edit's sound, every piece about as loud
    python amh_dvlink.py put   <job.json>            the captions as a subtitle track in the edit's own file
    python amh_dvlink.py fix   <job.json>            corrected words in a captions track, its style kept

A DaVinci timeline file (.drt) is a zip of XML. DaVinci writes it, we add one
subtitle track and nothing else, DaVinci reads it back (measured in the free
21.1.1: same clips, same media, same pictures). The answer is one JSON line.
"""
import json
import re
import struct
import subprocess
import sys
import uuid
import zipfile
from xml.sax.saxutils import escape, unescape

RATE = 24000
ITEM = re.compile(r"<Element>\s*<Sm2TiGenerator .*?</Sm2TiGenerator>\s*</Element>\s*", re.S)
TRACKS = re.compile(r"<SubtitleTrackVec>.*?</SubtitleTrackVec>", re.S)
TRACK = re.compile(r"<Element>\s*<Sm2TiTrack .*?</Sm2TiTrack>\s*</Element>", re.S)
TRACK_BLOB = ("000000010000000200000012004e0075006d004c006100790065007200730000000200000000000000003e00450078"
              "0063006c0075006400650054007200610063006b00460072006f006d00530065007100750065006e00630065004300"
              "61006300680069006e0067000000010001")


class Bad(Exception):
    pass


def fps_exact(v):
    """DaVinci says 29.97: 30000/1001."""
    f = float(str(v).split()[0])
    n = round(f)
    return n * 1000 / 1001.0 if abs(f - n) > 0.005 else float(n)


def frames(cues, fps, start, stop=None):
    """[(first frame, frames, text)] in order, never two at once, none past the end."""
    f = fps_exact(fps)
    out = []
    for a, b, t in sorted((float(c[0]), float(c[1]), str(c[2]).strip()) for c in cues):
        if not t:
            continue
        s, e = start + int(a * f + 0.5), start + int(b * f + 0.5)
        if out and s <= out[-1][0]:
            s = out[-1][0] + 1
        if out and out[-1][0] + out[-1][1] > s:
            out[-1] = (out[-1][0], s - out[-1][0], out[-1][2])
        if stop is not None:
            e = min(e, stop)
            if s >= stop:
                continue
        out.append((s, max(1, e - s), t))
    return out


def _varint(n):
    o = b""
    while True:
        b, n = n & 127, n >> 7
        if not n:
            return o + bytes([b])
        o += bytes([b | 128])


def item(s, n, text):
    body = b"\x80\x0a\x05\xa8\x01" + _varint(s) + bytes.fromhex("121100000024789c6366606420040000b20005")
    blob = struct.pack(">II", 2, len(body)).hex() + body.hex()
    return ('<Element><Sm2TiGenerator DbId="%s"><FieldsBlob>%s</FieldsBlob><PrettyType>Subtitle</PrettyType><Name>%s</Name>'
            "<Start>%d</Start><Duration>%d</Duration><LinkedItemSync/><WasDisbanded>false</WasDisbanded><MarkersBA/>"
            "<UiMemento>0</UiMemento><Flags>0</Flags><PriorityIndex>0</PriorityIndex><EffectFiltersBA/><ImportExportMetadataBA/>"
            "<RenderTextEnabled>true</RenderTextEnabled><RenderTextGanged>true</RenderTextGanged>"
            "<RenderTextPrefixed>true</RenderTextPrefixed><In/></Sm2TiGenerator></Element>\n") % (uuid.uuid4(), blob, escape(text), s, n)


def main_sequence(z):
    """The exported timeline, not the ones nested in it: the project's list names
    it, its sequence is in the media list."""
    p, m = z.read("project.xml").decode("utf-8"), ""
    tid = re.search(r"<TimelineHandleVec>\s*<Element>([0-9a-f-]{36})", p)
    if not tid:
        raise Bad("no timeline in the file")
    for n in z.namelist():
        if n.startswith("MediaPool/") and n.endswith("MpFolder.xml"):
            m = z.read(n).decode("utf-8")
            at = m.find('<Sm2Timeline DbId="' + tid.group(1))
            q = re.search(r'<Sm2Sequence DbId="([0-9a-f-]{36})"', m[at:]) if at >= 0 else None
            if q:
                return q.group(1)
    raise Bad("the timeline's own part was not found")


def rewrite(src, dst, change):
    """src -> dst; change(xml, sequence id) for the timeline's own part only."""
    with zipfile.ZipFile(src) as zi:
        main, res = main_sequence(zi), None
        with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as zo:
            for i in zi.infolist():
                d = zi.read(i)
                if i.filename.startswith("SeqContainer/") and res is None:
                    x = d.decode("utf-8")
                    q = re.search(r"<Sequence>([0-9a-f-]{36})</Sequence>", x)
                    if q and q.group(1) == main:
                        x, res = change(x, main)
                        d = x.encode("utf-8")
                zo.writestr(i.filename, d)
    if res is None:
        raise Bad("the timeline's tracks were not found")
    return res


def _span(fr):
    return {"n": len(fr), "first": min(f[0] for f in fr), "last": max(f[0] for f in fr)}


def put(job):
    fr = frames(job["cues"], job["fps"], int(job["start"]), int(job["stop"]) if job.get("stop") else None)
    if not fr:
        raise Bad("no captions")

    def change(x, seq):
        tr = ('<Element><Sm2TiTrack DbId="%s"><FieldsBlob>%s</FieldsBlob><Type>2</Type><SubType>0</SubType><Flags>0</Flags>'
              "<Sequence>%s</Sequence><Items>\n%s</Items><FusionCompHolderItems/><UserDefinedName/><LayersVec/></Sm2TiTrack></Element>"
              ) % (uuid.uuid4(), TRACK_BLOB, seq, "".join(item(*f) for f in fr))
        if "<SubtitleTrackVec/>" in x:
            return x.replace("<SubtitleTrackVec/>", "<SubtitleTrackVec>" + tr + "</SubtitleTrackVec>", 1), 1
        old = TRACKS.search(x)
        if not old:
            raise Bad("no place for subtitles")
        n = len(TRACK.findall(old.group(0)))          # the editor's own subtitles stay where they are
        return x[:old.end() - len("</SubtitleTrackVec>")] + tr + x[old.end() - len("</SubtitleTrackVec>"):], n + 1

    return dict(_span(fr), track=rewrite(job["src"], job["dst"], change))


def _items(track):
    out = []
    for q in ITEM.finditer(track):
        g = q.group(0)
        n, s = re.search(r"<Name>(.*?)</Name>|<Name/>", g, re.S), re.search(r"<Start>(-?\d+)", g)
        if s:
            out.append([q.start(), q.end(), unescape(n.group(1) or "", {"&quot;": '"', "&apos;": "'"}) if n else "", int(s.group(1)), g])
    return out


def fix(job):
    """old = the captions as they were sent, cues = as they are now. The same
    captions with other words: only those words change (a caption moved,
    styled or reworded in DaVinci stays as the editor left it, and is counted).
    Captions joined, split or moved in the Studio: the track is written anew."""
    a, b = int(job["start"]), int(job["stop"]) if job.get("stop") else None
    old, new = frames(job["old"], job["fps"], a, b), frames(job["cues"], job["fps"], a, b)
    if not new:
        raise Bad("no captions")
    res = {"changed": 0, "missed": 0, "again": [f[:2] for f in old] != [f[:2] for f in new]}

    def change(x, seq):
        vec = TRACKS.search(x)
        tracks = [(m.start(), m.end(), m.group(0)) for m in TRACK.finditer(vec.group(0))] if vec else []
        texts = set(f[2] for f in old)
        best = max(range(len(tracks)), key=lambda k: sum(i[2] in texts for i in _items(tracks[k][2])), default=None)
        if best is None or not any(i[2] in texts for i in _items(tracks[best][2])):
            raise Bad("captions not found")
        s, e, t = tracks[best]
        its = _items(t)
        if res["again"]:
            body = "".join(item(*f) for f in new)
            t = t[:its[0][0]] + body + t[its[-1][1]:]
            left = new
        else:
            used, edits = set(), []
            for o, w in zip(old, new):
                if o[2] == w[2]:
                    continue
                c = sorted((abs(i[3] - o[0]), k) for k, i in enumerate(its) if i[2] == o[2] and k not in used)
                if not c:
                    res["missed"] += 1
                    continue
                k = c[0][1]
                used.add(k)
                edits.append((its[k][0], its[k][1], re.sub(r"<Name>.*?</Name>", lambda _: "<Name>" + escape(w[2]) + "</Name>", its[k][4], count=1, flags=re.S)))
                res["changed"] += 1
            for p, q, g in sorted(edits, reverse=True):
                t = t[:p] + g + t[q:]
            left = [(i[3],) for i in its]
        res.update(_span(left))
        at = vec.start()
        return x[:at + s] + t + x[at + e:], best + 1

    res["track"] = rewrite(job["src"], job["dst"], change)
    return res


# -- the sound ----------------------------------------------------------------
# Two cameras in one edit are seldom equally loud. The engine reads the whole
# sound at once, and next to a loud voice it lost a quiet one (measured: a piece
# 9-12 dB lower came back empty, alone it was read well). Each piece of the edit
# is brought near the loudest one; nearly silent pieces are left alone.
def _level(np, p):
    n = len(p) // (RATE // 20)
    if n < 4:
        return None
    r = np.sqrt((p[:n * (RATE // 20)].reshape(n, -1).astype(np.float32) ** 2).mean(1) + 1e-3)
    return 20 * float(np.log10(np.percentile(r, 85) / 32768.0))


def gains(np, x, cuts, cap=15.0, quiet=-55.0, near=1.5):
    """cuts [(first, last sample, file)] -> [(first, last sample, gain dB)]"""
    edges = sorted({0, len(x)} | {min(len(x), max(0, c[k])) for c in cuts for k in (0, 1)})
    parts = []
    for a, b in zip(edges, edges[1:]):
        who = tuple(sorted({c[2] for c in cuts if c[0] <= a and c[1] >= b}))
        parts.append([a, b, who, _level(np, x[a:b])])
    file = {}
    for a, b, who, v in parts:
        if v is not None and v > quiet:
            file.setdefault(who, []).append((b - a, v))
    whole = {w: sum(n * v for n, v in q) / sum(n for n, _ in q) for w, q in file.items()}
    out = []
    for p in parts:                                  # a very short piece: the level of its file
        if p[1] - p[0] < near * RATE or p[3] is None:
            p[3] = whole.get(p[2], p[3])
    ref = max([p[3] for p in parts if p[3] is not None and p[3] > quiet and p[2]] or [0.0])
    for a, b, who, v in parts:
        g = 0.0 if v is None or v <= quiet or not who else min(cap, ref - v)
        out.append((a, b, g if g >= 3.0 else 0.0))
    return out


def sound(ffmpeg, job):
    import wave

    import numpy as np
    r = subprocess.run([ffmpeg, "-v", "error", "-nostdin", "-i", job["src"], "-vn", "-ac", "1", "-ar", str(RATE), "-f", "s16le", "-"],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=0x08000000 if sys.platform == "win32" else 0)
    x = np.frombuffer(r.stdout[:len(r.stdout) // 2 * 2], "<i2")
    if r.returncode or len(x) < RATE // 5:
        raise Bad("the sound could not be read")
    f = fps_exact(job["fps"])
    cuts = [(int(a / f * RATE), int(b / f * RATE), m) for a, b, m in job.get("cuts") or []]
    g = gains(np, x, cuts) if cuts else []
    with wave.open(job["dst"], "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        for a, b, db in g or [(0, len(x), 0.0)]:
            for k in range(a, b, RATE * 60):
                p = x[k:min(b, k + RATE * 60)]
                w.writeframes((np.clip(p * 10 ** (db / 20), -32768, 32767).astype("<i2") if db else p).tobytes())
    return {"secs": len(x) / RATE, "silent": bool(np.abs(x[::7].astype(np.int32)).max() < 60), "raised": sum(1 for q in g if q[2])}


def main(argv):
    try:
        with open(argv[-1], encoding="utf-8") as fh:
            job = json.load(fh)
        r = sound(argv[1], job) if argv[0] == "sound" else {"put": put, "fix": fix}[argv[0]](job)
        r["ok"] = True
    except Exception as e:                           # said in the Studio, never a trace
        r = {"ok": False, "err": str(e) or type(e).__name__}
    print(json.dumps(r))


if __name__ == "__main__":
    main(sys.argv[1:])
