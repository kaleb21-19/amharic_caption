#!/usr/bin/env python3
"""amh_pauses.py - where a pause really is, for Clean silence / Clean up.

    python amh_pauses.py <ffmpeg> <request.json>     -> one JSON line
    request: {"parts": [{"path": ..., "ss": s, "t": s,
                         "others": [{"path", "ss", "t", "at"}, ...]}, ...],
              "judge": false}
             (others: the other sounds on the timeline there, `at` seconds
             into the part)
    answer:  {"ok": true, "parts": [{"len": s, "speech": [[s, e]...],
              "breaths": [[s, e]...]}, ...],
              "voices": [paths of the others that are somebody talking]}
             speech: of the part and of every other voice, sorted
             judge: only "voices" (a few samples of each file: quick)

Loudness alone (the panel's findSilences) cannot tell a quiet word from a
noisy room, and hears no pause at all under music. The speech detector alone
(Silero) misses short quiet words and soft word endings. Together:

  1. the detector says roughly where nobody speaks;
  2. inside each such gap the sound itself sets the edges, measured against
     THAT gap's own background (a fan that comes and goes is fine): soft word
     endings (s, t, f) and quiet word starts are given back to the speech, and
     a voice the detector missed splits the gap;
  3. a breath is not a word: it goes with the pause - whole. If it sits right
     against the next word it stays whole. Never half a breath;
  4. another microphone on the timeline counts too: nobody is cut while they
     talk, and it is told apart from background music (which plays on across
     a cut, while every voice has to be cut together with its picture).

What is then cut out of a pause: pausesFrom in panel/js/core.js (the panel and
the Studio use the same rule).

The detector here is Silero 6.3 (silero_vad6.onnx, MIT): it lets go of a word
in 0.1 s where the older one of the caption engine (amh_vad.py, left alone so
the captions stay exactly as they are) needs up to 2 s in a noisy room.
Numpy + onnxruntime only. Nothing leaves the computer.
"""
import json
import os
import subprocess
import sys

import numpy as np

SR = 16000
HOP = 160                      # 10 ms
BANDS = ((100, 1000), (1000, 3500), (3500, 7800))


def detector(wav):
    """Chance of speech for every 32 ms, or None when it cannot run."""
    here = os.path.dirname(os.path.abspath(__file__))
    model = next((p for p in (os.environ.get("AMH_VAD6_MODEL"), os.path.join(here, "silero_vad6.onnx"),
                              os.path.join(here, "tools", "vad", "silero_vad6.onnx")) if p and os.path.isfile(p)), None)
    if not model:
        return None
    try:
        import amh_vad
        amh_vad._vcrt_search()                       # msvcp140.dll of runtime/vcrt
    except Exception:
        pass
    try:
        import onnxruntime as ort
        o = ort.SessionOptions()
        o.intra_op_num_threads = 1
        ses = ort.InferenceSession(model, o, providers=["CPUExecutionProvider"])
    except Exception:
        return None
    n = -(-len(wav) // 512)
    x = np.zeros(64 + n * 512, dtype=np.float32)     # each window with the 64 samples before it
    x[64:64 + len(wav)] = wav
    state, sr, out = np.zeros((2, 1, 128), dtype=np.float32), np.array(SR, dtype=np.int64), np.zeros(n, dtype=np.float32)
    for i in range(n):
        y, state = ses.run(None, {"input": x[None, i * 512:i * 512 + 576], "state": state, "sr": sr})
        out[i] = y[0, 0]
    return out


def pitched(wav, a, b):
    """How much of wav[a:b] (10 ms frames) has a pitch, 0-1: a voice has, a breath has not."""
    hit = tot = 0
    for i in range(a, b, 2):
        x = wav[max(0, i * HOP - 120):i * HOP + 520]
        if len(x) < 640:
            continue
        x = (x - x.mean()) * np.hanning(640)
        r = np.fft.irfft(np.abs(np.fft.rfft(x, 1280)) ** 2)
        if r[0] <= 0:
            continue
        w = np.hanning(640)
        rw = np.fft.irfft(np.abs(np.fft.rfft(w, 1280)) ** 2)
        k = (r[40:214] / r[0]) / (rw[40:214] / rw[0])
        tot += 1
        hit += float(k.max()) > 0.55
    return hit / float(tot) if tot else 0.0


def band_db(wav):
    """Loudness in three bands, 100 times a second (25 ms windows)."""
    n = max(0, (len(wav) - 400) // HOP + 1)
    out = np.full((n, 3), -100.0, dtype=np.float32)
    win = np.hanning(400).astype(np.float32)
    f = np.fft.rfftfreq(512, 1.0 / SR)
    sel = [(f >= a) & (f < b) for a, b in BANDS]
    for i in range(0, n, 4000):                      # 40 s at a time: a long video stays light
        k = min(4000, n - i)
        idx = (np.arange(k)[:, None] + i) * HOP + np.arange(400)[None, :]
        p = np.abs(np.fft.rfft(wav[idx] * win, 512)) ** 2
        for b in range(3):
            out[i:i + k, b] = 10 * np.log10(p[:, sel[b]].sum(axis=1) / 38400.0 + 1e-10)
    return out


def _runs(mask):
    """[(first, end)] of the True stretches."""
    m = np.concatenate([[False], np.asarray(mask, dtype=bool), [False]])
    d = np.flatnonzero(m[1:] != m[:-1])
    return [(int(a), int(b)) for a, b in zip(d[::2], d[1::2])]


def _level(wav):
    """The voice at the level the detector knows, whatever the recording's own."""
    n = len(wav) // 800
    if not n:
        return wav
    r = np.sqrt((wav[:n * 800].reshape(n, 800) ** 2).mean(axis=1))
    top = float(np.percentile(r, 95))
    return wav * min(300.0, 0.1 / top) if top > 1e-5 else wav


def speech_and_breaths(wav, prob=None):
    """([[s, e] speech], [[s, e] breath]) in seconds, or None without the detector."""
    wav = np.asarray(wav, dtype=np.float32)
    wav = _level(wav - (float(wav.mean()) if len(wav) else 0.0))
    if prob is None:
        prob = detector(wav)
        if prob is None:
            return None
    db = band_db(wav)
    n = len(db)
    if n < 30:
        return [[0.0, len(wav) / float(SR)]], []
    p = np.asarray(prob)[np.minimum(np.arange(n) * HOP // 512, len(prob) - 1)]
    if float(np.max(prob)) < 0.5:
        return [], []
    talk = p >= 0.5
    top = np.percentile(db[talk] if talk.sum() > 20 else db, 90, axis=0)      # the voice, per band
    # 1. gaps: the detector is unsure or says no
    gaps = []
    for a, b in _runs(p < 0.35):
        if b - a >= 12:
            gaps.append((a, b))
    speech = np.ones(n, dtype=bool)
    breath = np.zeros(n, dtype=bool)
    for a, b in gaps:
        # look a little into the speech too: the detector is 30-60 ms late or early
        lo, hi = (a if a == 0 else max(0, a - 6)), (b if b >= n - 2 else min(n, b + 6))
        g = db[lo:hi]
        mid = db[a + 8:b - 8] if b - a > 40 else db[a:b]
        ref = np.percentile(mid, 40, axis=0)
        wob = np.percentile(mid, 75, axis=0) - ref                            # how much the background itself moves
        thr = np.maximum(ref + np.clip(6 + wob, 7, 14), top - 38)
        act = (g > thr).any(axis=1)
        clear = float((top - ref)[:2].max())                                  # voice over background
        steady = float(wob[:2].max()) < 5
        rs = [r for r in _runs(act)]
        # holes of 30 ms inside one sound
        j = []
        for r in rs:
            if j and r[0] - j[-1][1] <= 3:
                j[-1] = (j[-1][0], r[1])
            else:
                j.append(r)
        m = hi - lo
        head, tail = 0, m                 # gap = [head, tail) after the edges are given back
        used = set()
        if lo > 0:                        # the end of the word before: up to a release after a short stop
            for q, r in enumerate(j):
                hole = r[0] - head
                if hole <= 4 or (hole <= 16 and r[1] - r[0] <= 24):       # ...ch, ...t after a stop
                    head = max(head, min(r[1], head + 45)); used.add(q)
                else:
                    break
            head = max(head, 6 if a > 0 else 0)
        if hi < n:                        # the start of the word after
            for q in range(len(j) - 1, -1, -1):
                r = j[q]
                hole = tail - r[1]
                if q in used:
                    break
                if hole <= 4 or (hole <= 14 and r[1] - r[0] <= 14):
                    tail = min(tail, r[0]); used.add(q)
                else:
                    break
            tail = min(tail, m - 6 if b < n else m)
        if tail - head < 10:
            continue
        speech[lo + head:lo + tail] = False
        # what else sounds inside the gap
        for q, r in enumerate(j):
            s, e = max(r[0], head), min(r[1], tail)
            if q in used or e - s < 5:
                continue
            x = g[s:e]
            over = (x - ref).max(axis=0)
            pk = float(p[lo + s:lo + e].max())
            loudish = float((x.max(axis=0) - top).max())
            is_word = pk > 0.35 and e - s >= 6
            if not is_word and clear > 24 and steady and e - s >= 7 and loudish > -30:
                is_word = pitched(wav, lo + s, lo + e) > 0.5       # a quiet room: a quiet voice is still a word
            if is_word:
                speech[lo + max(0, s - 2):lo + min(m, e + 2)] = True
            elif e - s >= 12 and over.max() > 8 and steady:
                breath[lo + s:lo + e] = True
    # every word has a vowel, and a vowel has a pitch: a lone sound without any
    # is a breath, a rustle or a knock, whatever the detector thinks (not for a
    # whispered recording, and not under music or noise that hides the pitch)
    floor = np.percentile(db[~speech], 50, axis=0) if (~speech).sum() > 20 else top - 60
    if float((top - floor)[:2].max()) > 15:
        rs = _runs(speech)
        long = [r for r in rs if r[1] - r[0] > 60][:12]
        if long and np.median([pitched(wav, a, min(b, a + 300)) for a, b in long]) > 0.35:
            for q, (a, b) in enumerate(rs):
                before = a - (rs[q - 1][1] if q else 0)
                after = (rs[q + 1][0] if q + 1 < len(rs) else n) - b
                if b - a <= 60 and before >= 6 and after >= 4 and pitched(wav, a, b) < 0.12:
                    speech[a:b] = False
                    breath[a:b] = b - a >= 12
    # a lone unsure blip, shorter than any word (a drum, a knock), is not speech
    rs = _runs(speech)
    for q, (a, b) in enumerate(rs):
        before = a - (rs[q - 1][1] if q else 0)
        after = (rs[q + 1][0] if q + 1 < len(rs) else n) - b
        pk = float(p[a:b].max())
        if (b - a <= 18 and min(before, after) >= 25 and pk < 0.75 and pitched(wav, a, b) < 0.8) or \
                (b - a <= 12 and min(before, after) >= 12 and pk < 0.6):
            speech[a:b] = False
    if speech.sum() < 40:                            # 0.4 s in all: no talk, only a start-up blip in music
        return [], [[r * HOP / float(SR) for r in x] for x in _runs(breath)]
    # 25 ms windows: the sound starts a little after the window does
    f = lambda i: i * HOP / float(SR) + 0.0075
    end = len(wav) / float(SR)
    sp = [[0.0 if a == 0 else f(a), end if b >= n else f(b)] for a, b in _runs(speech)]
    return sp, [[f(a), f(b)] for a, b in _runs(breath)]


def read_audio(ffmpeg, path, ss, t):
    cmd = [ffmpeg, "-v", "error", "-ss", "%.3f" % max(0.0, ss)]
    if t:
        cmd += ["-t", "%.3f" % t]
    cmd += ["-i", path, "-vn", "-ac", "1", "-ar", str(SR), "-f", "s16le", "-"]
    kw = {"creationflags": 0x08000000} if os.name == "nt" else {}
    raw = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, **kw).stdout
    return np.frombuffer(raw[: len(raw) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0


def is_voice(wav, main=None):
    """Somebody talking (a second microphone), not background music or ambience?
    main: the captions' own sound at the same time, when there is one.
    None: next to nothing sounds there."""
    if len(wav) < SR:
        return False
    n = len(wav) // 800
    env = lambda x: 20 * np.log10(np.sqrt((x[:n * 800].reshape(n, 800) ** 2).mean(axis=1)) + 1e-5)
    e = env(wav)
    if float(np.percentile(e, 98)) < -50:
        return None
    if main is not None and len(main) >= n * 800:       # the same talk through another microphone
        m = env(main)
        if e.std() > 2 and m.std() > 2 and max(
                float(np.corrcoef(e[max(0, k):n + min(0, k)], m[max(0, -k):n - max(0, k)])[0, 1]) for k in range(-3, 4)) > 0.6:
            return True
    r = speech_and_breaths(wav)
    if not r or sum(b - a for a, b in r[0]) < 0.6:
        return False
    said = np.zeros(n, dtype=bool)
    for a, b in r[0]:
        said[int(a * 20):int(np.ceil(b * 20))] = True
    rest = e[~said]
    if len(rest) < 10:
        return True
    # a voice stops and the room is left: far quieter, or steady. A song goes on.
    lo, mid, hi = np.percentile(rest, [20, 50, 80])
    return bool(np.percentile(e[said], 60) - mid > 18 or hi - lo < 4)


def voices_of(ffmpeg, parts):
    """The paths among the parts' others that are somebody talking."""
    spots = {}
    for p in parts:
        for o in p.get("others") or []:
            spots.setdefault(o["path"], []).append((p, o))
    out = []
    for path, at in spots.items():
        at.sort(key=lambda x: -float(x[1]["t"]))
        said = []
        for p, o in at[:3]:
            t = float(o["t"])
            for k in ([0.5] if t <= 60 else [0.5, 0.25, 0.75, 0.05, 0.95]):      # a long one: samples of 20 s
                d = t if t <= 60 else 20.0
                s = min(max(0.0, k * t - d / 2), t - d)
                a = float(o["at"]) + s
                m = read_audio(ffmpeg, p["path"], float(p.get("ss") or 0) + a, d) if a >= 0 else None
                said.append(is_voice(read_audio(ffmpeg, path, float(o["ss"]) + s, d), m))
                if said[-1]:
                    break
            if said[-1]:
                break
        # somebody talks - or nothing sounds at all: the microphone of someone
        # who says little (cutting its silence costs nothing; leaving it whole
        # would put their one answer out of step)
        if any(said) or all(x is None for x in said):
            out.append(path)
    return out


def main(argv):
    with open(argv[2], encoding="utf-8-sig") as h:
        req = json.load(h)
    parts = req.get("parts") or []
    if detector(np.zeros(1024, dtype=np.float32)) is None:
        print(json.dumps({"ok": False, "error": "no detector"}))
        return 0
    voices = voices_of(argv[1], parts)
    out = []
    for part in ([] if req.get("judge") else parts):
        wav = read_audio(argv[1], part["path"], float(part.get("ss") or 0), float(part.get("t") or 0))
        if len(wav) < SR // 5:
            out.append(None)
            continue
        sp, br = speech_and_breaths(wav)
        length = len(wav) / float(SR)
        del wav
        said = list(sp)
        for o in part.get("others") or []:
            if o["path"] not in voices:
                continue
            r = speech_and_breaths(read_audio(argv[1], o["path"], float(o["ss"]), float(o["t"])))
            said += [[max(0.0, a + float(o["at"])), min(length, b + float(o["at"]))] for a, b in r[0]]
        said = sorted(x for x in said if x[1] > x[0])
        r3 = lambda x: [[round(a, 3), round(b, 3)] for a, b in x]
        out.append({"len": round(length, 3), "speech": r3(said), "breaths": r3(br)})
    print(json.dumps({"ok": True, "parts": out, "voices": voices}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
