"""Which files filmed the same talk, and by how much they differ in time
(Amharic Captions Studio, 2 cameras in one click, 1.95.24).

    python amh_sync.py <ffmpeg> <file> <file> [...]

Prints "[sync] 0.42" progress lines, then one JSON line:
    {"ok": true, "ref": 0, "hz": 10, "dur": 61.2, "why": "",
     "files": [{"i": 0, "off": 0, "ppm": 0, "lev": [-31, ...], "score": 38.1}, ...]}
ref = the file with the best sound. Second t of it is second t + off + t * ppm
/ 1e6 of file i. lev = how loud file i is (dB) 10 times a second, in ref's time
(null where file i was not recording). Files that did not match are left out.

Only the sound is read: each file becomes 8 kHz mono. The rough offset comes
from how the loudness of four bands moves (works for two different microphones),
the exact one from the sound wave at many places along the recording - which also
gives the clock drift of long recordings, and is the proof that the match is real.
"""
import json
import os
import subprocess
import sys

if os.name == "nt":   # the VC++ runtime files in runtime/vcrt (see ethio_srt.py)
    _vc = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "runtime", "vcrt")
    if os.path.isdir(_vc):
        try:
            _vcrt = os.add_dll_directory(_vc)
        except (OSError, AttributeError):
            pass

import numpy as np

SR = 8000
HOP = 80          # 100 a second
WIN = 256
EPS = 1e-9


def read_mono(ffmpeg, path):
    flags = 0x08000000 if os.name == "nt" else 0          # no console window
    # async: a gap in the recording stays a gap (the times stay true)
    cmd = [ffmpeg, "-v", "error", "-nostdin", "-i", path, "-vn", "-sn", "-map", "0:a:0", "-ac", "1",
           "-af", "aresample=%d:async=1:min_hard_comp=0.01:first_pts=0" % SR, "-f", "s16le", "-"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, creationflags=flags)
    raw = p.stdout.read()
    p.wait()
    return np.frombuffer(raw[:len(raw) // 2 * 2], np.int16)


def features(x):
    """(frames, 4) log energy of four bands, 100 a second, without its slow changes."""
    n = max(0, (len(x) - WIN) // HOP + 1)
    if n < 100:
        return np.zeros((0, 4), np.float32)
    f = np.fft.rfftfreq(WIN, 1.0 / SR)
    bands = [(f >= a) & (f < b) for a, b in ((150, 400), (400, 1000), (1000, 2000), (2000, 3800))]
    w = np.hanning(WIN).astype(np.float32)
    out = np.empty((n, 4), np.float32)
    step = 20000
    for i in range(0, n, step):
        k = np.arange(i, min(n, i + step))
        fr = x[k[:, None] * HOP + np.arange(WIN)[None]].astype(np.float32) / 32768 * w
        p = np.abs(np.fft.rfft(fr, axis=1)) ** 2
        for b, m in enumerate(bands):
            out[k, b] = np.log(p[:, m].sum(1) + 1e-7)
    # minus a two-second moving average: the volume and the mic do not matter
    r = 100
    c = np.cumsum(np.vstack([np.zeros((1, 4)), out.astype(np.float64)]), axis=0)
    lo = np.maximum(0, np.arange(n) - r)
    hi = np.minimum(n, np.arange(n) + r)
    out = out - ((c[hi] - c[lo]) / (hi - lo)[:, None]).astype(np.float32)
    out /= out.std(0) + EPS
    return np.clip(out, -3, 3)


def rough(fa, fb):
    """(seconds to add to a time of A to get B's, how much the peak stands out)."""
    na, nb = len(fa), len(fb)
    if not na or not nb:
        return 0.0, 0.0
    size = 1
    while size < na + nb:
        size *= 2
    c = np.zeros(size)
    for b in range(fa.shape[1]):
        c += np.fft.irfft(np.fft.rfft(fb[:, b], size) * np.conj(np.fft.rfft(fa[:, b], size)), size)
    lags = np.arange(-(na - 1), nb)                      # B index = A index + lag
    v = c[lags]
    over = np.minimum(na, nb - lags) - np.maximum(0, -lags)
    least = min(2000, int(0.5 * min(na, nb)))            # 20 seconds together, or half of a short file
    ok = over >= max(100, least)
    if not ok.any():
        return 0.0, 0.0
    z = np.where(ok, v / np.sqrt(np.maximum(1, over)), 0)
    i = int(np.argmax(z))
    s = float(np.std(z[ok])) + EPS
    return lags[i] / 100.0, float(z[i] / s)


def wave_lag(a, b, reach):
    """where a sits in b (b starts `reach` samples early): samples, sharpness."""
    size = 1
    while size < len(a) + len(b):
        size *= 2
    A = np.fft.rfft(a * np.hanning(len(a)), size)
    B = np.fft.rfft(b, size)
    X = B * np.conj(A)
    f = np.fft.rfftfreq(size, 1.0 / SR)
    X = np.where((f > 120) & (f < 3400), X / (np.abs(X) ** 0.8 + EPS), 0)
    c = np.fft.irfft(X, size)[:2 * reach + 1]
    k = np.ones(9) / 9                                    # about 1 ms
    e = np.sqrt(np.convolve(c * c, k, "same"))
    i = int(np.argmax(e))
    return i - reach, float(e[i] / (np.median(e) + EPS))


def refine(xa, xb, off):
    """the exact offset and drift from many places -> (off, ppm, share that agrees, places)."""
    a0, a1 = max(0.0, -off), min(len(xa) / SR, len(xb) / SR - off)
    seg, reach = 6.0, 0.5
    if a1 - a0 < seg + 2:
        seg = max(1.5, (a1 - a0 - 1.2))
    if a1 - a0 < seg:
        return off, 0.0, 0.0, 0
    n = int(max(4, min(40, (a1 - a0) / 8)))
    T, D = [], []
    tried = 0
    for t in np.linspace(a0 + 0.1, max(a0 + 0.1, a1 - seg - 0.1), n):
        i = int(t * SR)
        a = xa[i:i + int(seg * SR)].astype(np.float32)
        if len(a) < SR or a.std() < 20:
            continue
        j = int(round((t + off - reach) * SR))
        m = len(a) + int(2 * reach * SR)
        b = np.zeros(m, np.float32)
        s, e = max(0, j), min(len(xb), j + m)
        if e - s < SR:
            continue
        b[s - j:e - j] = xb[s:e]
        tried += 1
        lag, sharp = wave_lag(a, b, int(reach * SR))
        if sharp > 4:
            T.append(t)
            D.append(lag / SR)
    if len(T) < 3:
        return off, 0.0, (len(T) / tried if tried else 0.0), tried
    T, D = np.array(T), np.array(D)
    # the line most places agree on (a slope only when the recording is long)
    best = (0, 0.0, 0.0)
    for x in range(len(T)):
        for y in range(x, len(T)):
            if x == y:
                k = 0.0
            else:
                if T[y] - T[x] < 120:
                    continue
                k = (D[y] - D[x]) / (T[y] - T[x])
                if abs(k) > 400e-6:
                    continue
            q = D[x] - k * T[x]
            good = int((np.abs(D - (q + k * T)) < 0.015).sum())
            if good > best[0] or (good == best[0] and abs(k) < abs(best[1])):
                best = (good, k, q)
    k, q = best[1], best[2]
    ok = np.abs(D - (q + k * T)) < 0.02
    if ok.sum() >= 3:
        if k and T[ok][-1] - T[ok][0] > 120:
            k, q = np.polyfit(T[ok], D[ok], 1)
        else:
            k, q = 0.0, float(np.median(D[ok]))
    return off + float(q), float(k * 1e6), float(ok.sum()) / max(1, tried), tried


def levels(x):
    """dB, 10 a second."""
    h = SR // 10
    n = len(x) // h
    if not n:
        return np.zeros(0)
    y = np.empty(n)
    for i in range(0, n, 5000):
        k = x[i * h:min(n, i + 5000) * h].astype(np.float32).reshape(-1, h) / 32768
        k = k - k.mean(1, keepdims=True)
        y[i:i + len(k)] = 10 * np.log10((k ** 2).mean(1) + 1e-9)
    return y


def sound_score(x, lev, video):
    """how good a file's sound is: how far the voice stands over the room."""
    if not len(lev):
        return -99.0
    s = float(np.percentile(lev, 92) - np.percentile(lev, 12))
    if np.percentile(lev, 92) < -55:
        s -= 30                                          # nearly silent
    s -= 400 * float((np.abs(x[::7].astype(np.int32)) > 32500).mean())     # crackles
    return s + (0 if video else 12)                      # a sound recorder was brought for its sound


def match(xa, fa, xb, fb):
    off, z = rough(fa, fb)
    if z < 5:
        return None
    off2, ppm, share, n = refine(xa, xb, off)
    if share >= 0.4 and n >= 3 or (share >= 0.25 and z > 12) or (z > 25 and share >= 0.1):
        return off2, ppm, z, share
    return None


def sync(data, video, say=lambda p: None):
    """data: the files' sound (int16, 8 kHz). -> the answer main() prints."""
    n = len(data)
    feats = [features(x) for x in data]
    lev = [levels(x) for x in data]
    pair = {}
    total, done = n * (n - 1) // 2, 0
    for i in range(n):
        for j in range(i + 1, n):
            m = match(data[i], feats[i], data[j], feats[j])
            if m:
                pair[i, j] = (m[0], m[1])
                pair[j, i] = (-m[0], -m[1])
            done += 1
            say(done / total)
    # the biggest set of files that go together
    left, best = set(range(n)), []
    while left:
        g = [left.pop()]
        for a in g:
            for b in sorted(left):
                if (a, b) in pair:
                    g.append(b)
                    left.discard(b)
        if len(g) > len(best):
            best = g
    if len(best) < 2:
        return {"ok": True, "files": [], "why": "nomatch"}
    longest = max(len(data[i]) for i in best)
    sc = {i: sound_score(data[i], lev[i], video[i]) for i in best}
    # the sound comes from a file that recorded (nearly) all of it
    ref = max((i for i in best if len(data[i]) >= 0.8 * longest), key=lambda i: sc[i])
    to = {ref: (0.0, 0.0)}
    todo = [ref]
    for a in todo:                                       # straight to ref when possible, else through another file
        for b in best:
            if b not in to and (a, b) in pair:
                to[b] = (to[a][0] + pair[a, b][0], to[a][1] + pair[a, b][1])
                todo.append(b)
    dur = len(data[ref]) / SR
    out = []
    t = np.arange(int(dur * 10)) / 10.0
    for i in best:
        off, ppm = to[i]
        k = np.round((t + off + t * ppm / 1e6) * 10).astype(int)
        ok = (k >= 0) & (k < len(lev[i]))
        row = [int(round(lev[i][a])) if o else None for a, o in zip(k, ok)]
        out.append({"i": i, "off": round(off, 4), "ppm": round(ppm, 2), "lev": row, "score": round(sc[i], 1)})
    out.sort(key=lambda f: f["i"])
    return {"ok": True, "ref": ref, "hz": 10, "dur": round(dur, 3), "files": out, "why": ""}


def main(argv):
    ffmpeg, files = argv[0], argv[1:]
    data, video = [], []
    for k, p in enumerate(files):
        isvid = not p.startswith("audio:")
        video.append(isvid)
        data.append(read_mono(ffmpeg, p if isvid else p[6:]))
        print("[sync] %.3f" % (0.6 * (k + 1) / len(files)), flush=True)
    res = sync(data, video, lambda q: print("[sync] %.3f" % (0.6 + 0.4 * q), flush=True))
    print(json.dumps(res), flush=True)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as e:  # one JSON line either way
        print(json.dumps({"ok": False, "error": str(e)}), flush=True)
        sys.exit(1)
