# -*- coding: utf-8 -*-
"""1.95.110 where a pause is (amh_pauses.py, tools/vad/silero_vad6.onnx): real
Amharic speech (tools/test/fixtures) with pauses of a known place put in, in a
quiet room, a noisy one and under music; breaths; and which other sound on the
timeline is a second microphone, not music. The cuts themselves are made by
pausesFrom (panel/js/core.js), as in the panel."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import wave

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, ROOT)
import amh_pauses as P  # noqa: E402

SR = 16000
rng = np.random.default_rng(11)


def load(name):
    w = wave.open(os.path.join(ROOT, "tools", "test", "fixtures", name))
    assert w.getframerate() == SR and w.getnchannels() == 1
    return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(np.float32) / 32768


def rms(x):
    return float(np.sqrt((x * x).mean()))


def pink(n):
    f = np.fft.rfftfreq(n, 1 / SR)
    x = np.fft.irfft((rng.normal(size=len(f)) + 1j * rng.normal(size=len(f))) / np.sqrt(np.maximum(f, 40)), n)
    return (x / rms(x)).astype(np.float32)


def music(n):
    t, x = np.arange(n) / SR, np.zeros(n)
    for b in range(int(n / SR / 0.6) + 1):
        i = int(b * 0.6 * SR)
        m = min(n - i, 24000)
        if m <= 0:
            break
        tt = np.arange(m) / SR
        for f in ((220, 277, 330), (196, 247, 294), (175, 220, 262))[(b // 4) % 3]:
            x[i:i + m] += np.sin(2 * np.pi * f * tt) * np.exp(-tt * 2.2)
        k = min(m, 3000)
        x[i:i + k] += 1.5 * np.sin(2 * np.pi * 60 * tt[:k]) * np.exp(-tt[:k] * 14)
    return (x / rms(x)).astype(np.float32)


def cuts(wav, min_len=0.8):
    sp, br = P.speech_and_breaths(wav)
    req = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
    json.dump({"len": len(wav) / SR, "speech": sp, "breaths": br}, req)
    req.close()
    out = subprocess.run(["node", "-e", "const C=require(process.argv[1]);console.log(JSON.stringify(C.pausesFrom(JSON.parse("
                          "require('fs').readFileSync(process.argv[2],'utf8')),{minLen:+process.argv[3]}).map(c=>[c.start,c.end])))",
                          os.path.join(ROOT, "panel", "js", "core.js"), req.name, str(min_len)], stdout=subprocess.PIPE, check=True).stdout
    os.unlink(req.name)
    return json.loads(out)


def edge(x):
    """the speech in a piece: first and last moment within 30 dB of its voice"""
    n = len(x) // 160
    e = 20 * np.log10(np.sqrt((x[:n * 160].reshape(n, 160) ** 2).mean(axis=1)) + 1e-6)
    k = np.flatnonzero(e > np.percentile(e, 95) - 30)
    return k[0] * 160, (k[-1] + 1) * 160


say = []
for name in ("news.wav", "numbers.wav", "names.wav"):
    a = load(name)[:SR * 8]
    i, j = edge(a)
    say.append(a[i:j] * (0.08 / rms(a[i:j])))
GAP = int(2.0 * SR)
x, holes = np.zeros(GAP, dtype=np.float32), [(0.0, 2.0)]
for s in say:
    x = np.concatenate([x, s, np.zeros(GAP, dtype=np.float32)])
    holes.append((len(x) / SR - 2.0, len(x) / SR))
br = pink(int(0.3 * SR)) * np.hanning(int(0.3 * SR)) * 0.006           # a breath 0.3 s before the third sentence
q = int((holes[2][1] - 0.36) * SR)
x[q:q + len(br)] += br
sb = rms(x[np.abs(x) > 1e-3])
beds = {"quiet room": pink(len(x)) * sb * 10 ** (-48 / 20), "noisy room": pink(len(x)) * sb * 10 ** (-18 / 20), "music": music(len(x)) * sb * 10 ** (-20 / 20)}
for name, bed in beds.items():
    got = cuts(x + bed.astype(np.float32))
    for s, e in got:
        inside = [h for h in holes if s >= h[0] - 0.02 and e <= h[1] + 0.02]
        # a natural pause of the speaker's own is fine; a cut over a sentence's edge is not
        assert inside or not any(s < h[0] - 0.02 < e or s < h[1] + 0.02 < e for h in holes), "%s: the cut %.2f-%.2f eats a word" % (name, s, e)
    found = [h for h in holes if any(s >= h[0] - 0.02 and e <= h[1] + 0.02 and e - s > 1.0 for s, e in got)]
    assert len(found) >= (4 if name == "quiet room" else 3), "%s: %d of 4 pauses found: %r" % (name, len(found), got)
    assert name != "quiet room" or not any(q / SR + 0.04 < t < (q + len(br)) / SR - 0.04 for c in got for t in c), "half a breath left"
print("  PASS  pauses found in a quiet room, a noisy one and under music; no word and no half breath cut")

for name, w in (("nothing", np.zeros(SR * 5)), ("noise", pink(SR * 8) * 0.02), ("music", music(SR * 12) * 0.05), ("0.1 s", np.zeros(1600)), ("empty", np.zeros(0))):
    sp, _ = P.speech_and_breaths(w.astype(np.float32))
    assert name in ("0.1 s", "empty") or not sp, name + ": nobody speaks there"
print("  PASS  silence, noise and music alone: nobody speaks, nothing is cut")

talk = np.concatenate([say[0], np.zeros(SR), say[1]])[:SR * 15]
other = np.concatenate([np.zeros(SR), say[2], np.zeros(SR * 2)])
assert P.is_voice(talk * 0.3 + pink(len(talk)) * 0.001, talk), "a second microphone on the same talk"
assert P.is_voice(other + pink(len(other)) * 0.0005), "another person's microphone"
assert not P.is_voice(music(len(talk)) * 0.05, talk), "music is not a voice"
assert not P.is_voice(pink(len(talk)) * 0.01, talk), "room noise is not a voice"
assert not P.is_voice(talk + music(len(talk)) * 0.08), "a song with a singer is music"
print("  PASS  a second microphone is told apart from music, noise and a song")

# the command the panel runs
ff = os.environ.get("AMH_FFMPEG") or shutil.which("ffmpeg")
if ff:
    d = tempfile.mkdtemp(prefix="amh_pauses_")
    try:
        def put(name, w):
            p = os.path.join(d, name)
            with wave.open(p, "wb") as h:
                h.setnchannels(1); h.setsampwidth(2); h.setframerate(SR)
                h.writeframes((np.clip(w, -1, 1) * 32767).astype("<i2").tobytes())
            return p
        L = len(x) / SR
        guest = np.zeros(len(x), dtype=np.float32)                       # somebody answers in the second pause
        k = int((holes[1][0] + 0.5) * SR)
        guest[k:k + SR] = say[2][:SR]
        main, mic, song = put("ሰላም talk.wav", x + beds["quiet room"]), put("guest.wav", guest + pink(len(x)) * 1e-4), put("song.wav", music(len(x)) * 0.03)
        others = [{"path": p, "ss": 0, "t": L, "at": 0} for p in (mic, song)]
        req = os.path.join(d, "req.json")

        def ask(judge):
            with open(req, "w", encoding="utf-8") as h:
                json.dump({"parts": [{"path": main, "ss": 0, "t": L, "others": others}], "judge": judge}, h, ensure_ascii=False)
            r = subprocess.run([sys.executable, "-E", "-s", os.path.join(ROOT, "amh_pauses.py"), ff, req], stdout=subprocess.PIPE, check=True)
            return json.loads(r.stdout.decode("utf-8").strip().splitlines()[-1])
        r = ask(True)
        assert r["ok"] and r["voices"] == [mic] and r["parts"] == [], r
        r = ask(False)
        t = holes[1][0] + 1.0
        assert r["voices"] == [mic] and any(a <= t <= b for a, b in r["parts"][0]["speech"]), "the guest's words are speech, though the first microphone is quiet"
        print("  PASS  the panel's command: Amharic file name, the guest's words are kept, the song is not a voice")
    finally:
        shutil.rmtree(d, ignore_errors=True)
print("ALL PASS")
