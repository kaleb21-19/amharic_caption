#!/usr/bin/env python3
"""test_sync.py - 1.95.24: files of the same talk are found by their sound and
put in step (app/amh_sync.py): different microphones, a late start, a clock that
runs fast; another recording is left out. Made-up voices: no model, no files.

  python tools/test/test_sync.py
"""
import os
import sys

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(REPO, "app"))
import numpy as np  # noqa: E402
import amh_sync as s  # noqa: E402

SR = s.SR


def voice(sec, seed):
    """syllables: short bursts of a buzzing, changing tone with pauses"""
    r = np.random.default_rng(seed)
    x = np.zeros(int(sec * SR))
    t = 0.2
    while t < sec - 0.6:
        n = int(r.uniform(0.08, 0.25) * SR)
        k = np.arange(n) / SR
        f = r.uniform(110, 240)
        y = sum(np.sin(2 * np.pi * f * h * k) * r.uniform(0, 1) / h ** 0.5 for h in range(1, 14))
        y = (y + r.normal(0, 0.6, n)) * np.hanning(n)
        i = int(t * SR)
        x[i:i + n] += y[:len(x) - i]
        t += n / SR + (r.uniform(0.02, 0.1) if r.random() < 0.8 else r.uniform(0.3, 0.9))
    return x / np.abs(x).max() * 9000


def mic(x, noise, tone, seed):
    return np.clip(np.convolve(x, tone, "same") + np.random.default_rng(seed).normal(0, noise, len(x)), -32768, 32767).astype(np.int16)


talk = voice(200, 1)
a = mic(talk, 20, [1.0], 2)
b = mic(talk[int(7.36 * SR):int(190 * SR)] * 0.4, 120, [0.5, 0.3, -0.2], 3)
k = np.arange(int(170 * SR))                              # 80 ppm fast, starts at 12 s
c = mic(np.interp(12 * SR + k * (1 - 80e-6), np.arange(len(talk)), talk) * 0.6, 60, [0.2, 0.6, 0.2], 4)
other = mic(voice(120, 9), 30, [1.0], 5)

r = s.sync([a, b, c, other], [True] * 4)
assert r["ok"] and r["ref"] == 0, r["ref"]
got = {f["i"]: f for f in r["files"]}
assert sorted(got) == [0, 1, 2], sorted(got)
assert abs(got[1]["off"] + 7.36) < 0.004, got[1]["off"]
for t in (20, 90, 170):                                   # the drift: right at both ends
    want = (t - 12) / (1 - 80e-6)
    have = t + got[2]["off"] + t * got[2]["ppm"] / 1e6
    assert abs(have - want) < 0.01, (t, have, want)
assert len(got[1]["lev"]) == 2000 and got[1]["lev"][10] is None and got[1]["lev"][500] is not None
print("  PASS  three cameras in step, the other recording left out")

assert s.sync([a, other], [True, True])["files"] == []
assert s.sync([a, a[:0]], [True, True])["files"] == []
assert s.sync([a, np.zeros(SR * 60, np.int16)], [True, True])["files"] == []
print("  PASS  nothing in common, an empty or a silent file: no match")

r = s.sync([mic(talk * 0.2, 300, [1.0], 7), mic(talk, 5, [1.0], 8)], [True, False])
assert r["ref"] == 1, "the sound recorder's sound"
print("  PASS  the best sound is chosen")
print("ALL PASS (3 checks)")
