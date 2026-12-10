"""Clean the voice (Amharic Captions Studio, 1.95.30): the noise around a
speaker taken out - a fan, a street, wind, a humming room.

    python amh_clean.py <ffmpeg> <media> <out.wav> <seconds> <block,block,...>

out.wav = the file's whole length, 48 kHz mono, in step with the file. Only
the asked 20-second blocks are worked on and written into it (the rest stays
silent), so a short clip of a two-hour recording takes a moment. What is done
is remembered in out.wav.json ({"blocks": {"0": [in, out], ...}}: each block's
loud-part energy before and after).

Prints "[clean] 0.42" progress lines, then one JSON line:
    {"ok": true, "share": 0.83}
share = how much of the loud sound was kept (a voice: most of it; music
without a voice: little - the Studio then leaves that file as it is).

The model is DeepFilterNet3 (voice/LICENSE, MIT), run by the onnxruntime the
speech engine already ships. No internet, nothing leaves the computer.
"""
import json
import os
import struct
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

HERE = os.path.dirname(os.path.abspath(__file__))
MODELS = os.path.join(HERE, "voice")
SR, N, HOP, NERB, NDF, ORDER, LOOK = 48000, 960, 480, 32, 96, 5, 2
BLOCK = 20                      # seconds
WARM, TAIL = 3.0, 0.1           # heard before / after a block, not written
KEEP = 0.04                     # a little of the room stays (-28 dB): dead silence sounds cut out


def erb_widths():
    """How many of the 481 frequencies each of the 32 ERB bands holds."""
    to = lambda f: 9.265 * np.log1p(f / (24.7 * 9.265))
    back = lambda e: 24.7 * 9.265 * (np.exp(e / 9.265) - 1.0)
    step = to(SR / 2) / NERB
    out, prev, over = [], 0, 0
    for i in range(1, NERB + 1):
        fb = int(round(back(i * step) / (SR / N)))
        n = fb - prev - over
        if n < 2:
            over, n = 2 - n, 2
        else:
            over = 0
        out.append(n)
        prev = fb
    out[-1] += 1
    out[-1] -= max(0, sum(out) - (N // 2 + 1))
    return np.array(out)


WIDTHS = erb_widths()
EDGES = np.concatenate([[0], np.cumsum(WIDTHS)])
_x = (np.arange(N) + 0.5) / (N // 2)
WIN = np.sin(0.5 * np.pi * np.sin(0.5 * np.pi * _x) ** 2)


class Cleaner:
    def __init__(self, folder=MODELS):
        import onnxruntime as ort
        o = ort.SessionOptions()
        o.intra_op_num_threads = max(1, min(6, (os.cpu_count() or 4) - 2))
        o.log_severity_level = 3
        s = lambda n: ort.InferenceSession(os.path.join(folder, n + ".onnx"), o, providers=["CPUExecutionProvider"])
        self.enc, self.erb, self.df = s("enc"), s("erb_dec"), s("df_dec")

    def run(self, x):
        """x: mono float samples -> the voice in them, the same length."""
        n = len(x)
        T = (n + HOP - 1) // HOP + 1
        pad = np.zeros((T + 1) * HOP, np.float64)
        pad[HOP:HOP + n] = x
        fr = np.lib.stride_tricks.sliding_window_view(pad, N)[::HOP][:T]
        X = np.fft.rfft(fr * WIN, axis=1) / N
        # what the model listens to, against a running average
        e = 10 * np.log10(np.add.reduceat(np.abs(X) ** 2, EDGES[:-1], axis=1) / WIDTHS + 1e-10)
        a = np.abs(X[:, :NDF])
        ms, us = np.linspace(-60, -90, NERB), np.linspace(0.001, 0.0001, NDF)
        fe, fu = np.empty_like(e), np.empty_like(a)
        for t in range(T):
            ms = e[t] * 0.01 + ms * 0.99
            us = a[t] * 0.01 + us * 0.99
            fe[t], fu[t] = ms, us
        fe = ((e - fe) / 40).astype(np.float32)
        fs = X[:, :NDF] / np.sqrt(fu + 1e-20)
        ahead = lambda z: np.concatenate([z[LOOK:], np.zeros((LOOK,) + z.shape[1:], z.dtype)])
        fe, fs = ahead(fe), ahead(fs)
        spec = np.stack([fs.real, fs.imag]).astype(np.float32)[None]
        r = dict(zip([o.name for o in self.enc.get_outputs()], self.enc.run(None, {"feat_erb": fe[None, None], "feat_spec": spec})))
        m = self.erb.run(None, {k: r[k] for k in ("emb", "e3", "e2", "e1", "e0")})[0].reshape(T, NERB)
        co = self.df.run(None, {"emb": r["emb"], "c0": r["c0"]})[0].reshape(T, NDF, ORDER, 2)
        co = co[..., 0] + 1j * co[..., 1]
        Y = X * np.repeat(m, WIDTHS, axis=1)
        z = np.concatenate([np.zeros((ORDER - 1 - LOOK, NDF)), X[:, :NDF], np.zeros((LOOK, NDF))])
        Y[:, :NDF] = sum(z[i:i + T] * co[:, :, i] for i in range(ORDER))
        y = np.fft.irfft(Y * N, N, axis=1) * WIN
        out = np.zeros((T + 1) * HOP)
        out[:T * HOP] += y[:, :HOP].ravel()
        out[HOP:] += y[:, HOP:].ravel()
        return out[HOP:HOP + n]


def read(ffmpeg, path, start, dur):
    """48 kHz mono sound of [start, start + dur], on the file's own clock."""
    pre = min(start, 5.0)       # opened a little before: an exact start
    cmd = [ffmpeg, "-v", "error", "-nostdin", "-ss", "%.3f" % (start - pre), "-i", path, "-vn", "-map", "0:a:0", "-af",
           "aresample=48000:async=1:min_hard_comp=0.01:first_pts=0", "-ac", "1", "-t", "%.3f" % (pre + dur), "-f", "f32le", "-"]
    flags = 0x08000000 if os.name == "nt" else 0
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=flags)
    if p.returncode and not p.stdout:
        raise RuntimeError((p.stderr or b"")[-200:].decode("utf8", "replace"))
    a = np.frombuffer(p.stdout[:len(p.stdout) // 4 * 4], np.float32)[int(round(pre * SR)):]
    n = int(round(dur * SR))
    return np.concatenate([a[:n], np.zeros(max(0, n - len(a)), np.float32)])


def loud_energy(x, y):
    """Energy of the loud tenths of a second, before and after."""
    k = SR // 10
    n = len(x) // k
    if not n:
        return 0.0, 0.0
    ex = (x[:n * k].reshape(n, k) ** 2).sum(1)
    ey = (y[:n * k].reshape(n, k) ** 2).sum(1)
    on = ex > max(1e-3, np.percentile(ex, 95) * 0.03)
    return float(ex[on].sum()), float(ey[on].sum())


def main(argv):
    ffmpeg, media, out, dur = argv[0], argv[1], argv[2], float(argv[3])
    want = sorted({int(b) for b in argv[4].split(",") if b != "" and int(b) * BLOCK < dur})
    side = out + ".json"
    total = int(round(dur * SR))
    done = {}
    try:
        if os.path.getsize(out) == 44 + total * 2:
            with open(side, encoding="utf8") as f:
                done = json.load(f)["blocks"]
    except (OSError, ValueError, KeyError):
        done = {}
    if not done:
        with open(out, "wb") as f:
            f.write(b"RIFF" + struct.pack("<I", 36 + total * 2) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, SR, SR * 2, 2, 16) + b"data" + struct.pack("<I", total * 2))
            f.truncate(44 + total * 2)
    todo = [b for b in want if str(b) not in done]
    model = Cleaner() if todo else None
    for k, b in enumerate(todo):
        s = b * BLOCK
        a = max(0.0, s - WARM)
        n = min(BLOCK, dur - s)
        x = read(ffmpeg, media, a, (s - a) + n + TAIL)
        y = model.run(x) * (1 - KEEP) + x * KEEP if float(np.abs(x).max()) > 1e-5 else x
        i, m = int(round((s - a) * SR)), int(round(n * SR))
        x, y = x[i:i + m], y[i:i + m]
        pcm = (np.clip(y, -1, 1) * 32767).astype("<i2")[:max(0, total - s * SR)]
        with open(out, "r+b") as f:
            f.seek(44 + s * SR * 2)
            f.write(pcm.tobytes())
        done[str(b)] = list(loud_energy(x, y))
        with open(side + ".tmp", "w", encoding="utf8") as f:
            json.dump({"blocks": done}, f)
        os.replace(side + ".tmp", side)
        print("[clean] %.3f" % ((k + 1) / len(todo)), flush=True)
    ein = sum(done[str(b)][0] for b in want if str(b) in done)
    eout = sum(done[str(b)][1] for b in want if str(b) in done)
    print(json.dumps({"ok": True, "share": round(eout / ein, 3) if ein > 0 else 1}), flush=True)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception as e:                                  # one line the Studio can read
        print(json.dumps({"ok": False, "error": str(e)[:200]}), flush=True)
        sys.exit(1)
