# -*- coding: utf-8 -*-
"""1.95.30 the voice cleaner (app/amh_clean.py): noise goes, the sound stays in
step and as long, a file without a voice is told apart, blocks fill one wav."""
import json
import os
import subprocess
import sys
import tempfile

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "app"))
import amh_clean as c  # noqa: E402

assert len(c.WIDTHS) == 32 and c.WIDTHS.sum() == 481 and c.WIDTHS.min() == 2
# analysis + synthesis give the sound back exactly
assert np.allclose(c.WIN[:c.HOP] ** 2 + c.WIN[c.HOP:] ** 2, 1)
print("  PASS  the bands and the window")

SR = c.SR
rng = np.random.default_rng(3)
noise = rng.normal(0, 0.05, SR * 6)
m = c.Cleaner()
out = m.run(noise)
assert len(out) == len(noise)
assert (out[SR:] ** 2).mean() < (noise[SR:] ** 2).mean() * 0.01, "steady noise is taken out (20 dB or more)"
t = np.arange(SR * 6) / SR
tune = sum(np.sin(2 * np.pi * f * t) for f in (220, 277.2, 329.6, 440)) * 0.1
e = c.loud_energy(tune, m.run(tune))
assert e[1] / e[0] < 0.08, "music without a voice keeps almost nothing"
print("  PASS  noise and music are not a voice")

# a real voice, if the sample is there: kept, and in step
sample = [os.path.join(d, f) for d, _, fs in os.walk(os.path.join(ROOT, "app", "sample")) for f in fs if f.lower().endswith((".mp4", ".m4a", ".mp3", ".wav"))]
ff = os.environ.get("AMH_FFMPEG") or ""
if not ff:
    import shutil
    ff = shutil.which("ffmpeg") or ""
if sample and ff:
    with tempfile.TemporaryDirectory() as d:
        wav = os.path.join(d, "v.wav")
        x = c.read(ff, sample[0], 0, 8.0)
        run = lambda blocks, dur: json.loads(subprocess.run([sys.executable, os.path.join(ROOT, "app", "amh_clean.py"), ff, sample[0], wav, dur, blocks], stdout=subprocess.PIPE, check=True).stdout.decode().strip().splitlines()[-1])
        r = run("0", "8")
        assert r["ok"] and r["share"] > 0.5, r
        assert os.path.getsize(wav) == 44 + SR * 8 * 2
        y = np.frombuffer(open(wav, "rb").read()[44:], "<i2") / 32768
        lag = max(range(-480, 481, 8), key=lambda k: float(np.dot(x[1000:-1000], np.roll(y, k)[1000:-1000])))
        assert abs(lag) <= 8, ("in step", lag)
        assert run("0", "8") == r, "a second time: nothing to do, the same answer"
        assert run("0,1", "40")["ok"] and os.path.getsize(wav) == 44 + SR * 40 * 2, "another length: made again"
    print("  PASS  a voice is kept, in step with the file")
print("ALL PASS")
