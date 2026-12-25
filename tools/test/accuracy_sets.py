#!/usr/bin/env python3
"""accuracy_sets.py - build the Amharic accuracy sets (public data, CC-BY-4.0).

  python tools/test/accuracy_sets.py --fetch     # ~1.1 GB, resumes
  python tools/test/accuracy_sets.py             # wavs + manifests from it

Two splits that never share a clip:
  dev   FLEURS dev  + WAXAL validation   -> tune on this
  test  FLEURS test + WAXAL test         -> final numbers only, never tune
WAXAL speakers found in both splits are removed from dev, so the split is by
speaker there. FLEURS publishes no speaker ids: its splits share no sentences,
but a shared voice cannot be ruled out.

Every split also gets harder versions made from its own clips (exact
transcripts, seeded, so every run degrades the audio identically):
  long    one ~2 min file per group of clips, 0.12 s apart (window edges)
  music   music bed 10 dB under the voice     noise  pink noise at 10 dB
  quiet   the whole clip 40 dB down, 16 bit   fast   1.3x speed, same pitch
  guest   loud host, then a real second speaker 18 dB quieter, turn by turn;
          BOTH are in the reference (the quiet person must not be skipped)
  bgvoice a voice 20 dB down under and between the speaker's sentences that is
          NOT in the reference (it must not be written)

Data folder: AMH_ACCURACY_DATA, else ../amh_accuracy_data next to the repo.
Needs numpy, soundfile, pyarrow (a dev venv, not the product runtime), ffmpeg.
"""
import argparse
import csv
import io
import json
import os
import random
import subprocess
import sys
import tarfile
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
DATA = os.environ.get("AMH_ACCURACY_DATA") or os.path.join(os.path.dirname(ROOT), "amh_accuracy_data")
DL = os.path.join(DATA, "dl")
FL = "https://huggingface.co/datasets/google/fleurs/resolve/main/data/am_et/"
WX = "https://huggingface.co/datasets/google/WaxalNLP/resolve/main/data/ASR/amh/"
WX_API = "https://huggingface.co/api/datasets/google/WaxalNLP/tree/main/data/ASR/amh"
SR = 16000
SEED = 20261225


def fetch():
    os.makedirs(DL, exist_ok=True)
    jobs = [(FL + s + ".tsv", "fleurs_%s.tsv" % s) for s in ("dev", "test")]
    jobs += [(FL + "audio/%s.tar.gz" % s, "fleurs_%s.tar.gz" % s) for s in ("dev", "test")]
    with urllib.request.urlopen(WX_API, timeout=60) as r:
        files = [(e["path"].split("/")[-1], e.get("size", 0)) for e in json.load(r)]
    for tag in ("validation", "test"):            # the smallest shard of each
        name = min((f for f in files if "-%s-" % tag in f[0]), key=lambda f: f[1])[0]
        jobs.append((WX + name, name))
    for url, name in jobs:
        print("[fetch]", name, flush=True)
        subprocess.run(["curl", "-sSL", "--retry", "8", "--retry-all-errors", "-C", "-",
                        "-o", os.path.join(DL, name), url], check=True)


def to16k(raw):
    import numpy as np
    import soundfile as sf
    try:
        x, sr = sf.read(io.BytesIO(raw), dtype="float32")
    except Exception:
        x, sr = None, 0
    if x is None or sr != SR or x.ndim > 1:
        r = subprocess.run(["ffmpeg", "-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", str(SR),
                            "-f", "f32le", "pipe:1"], input=raw, capture_output=True, check=True)
        x = np.frombuffer(r.stdout, dtype=np.float32)
    return x


def fleurs(split, n):
    """[(id, speaker, text, wav)] - one recording per sentence, seeded pick."""
    rows = {}
    with open(os.path.join(DL, "fleurs_%s.tsv" % split), encoding="utf-8") as f:
        for r in csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE):
            if len(r) >= 4:
                rows.setdefault(r[0], (r[1], r[2]))
    pick = sorted(rows.values())
    random.Random(SEED).shuffle(pick)
    pick = dict(pick[:n])
    out = []
    with tarfile.open(os.path.join(DL, "fleurs_%s.tar.gz" % split)) as t:
        for m in t:
            b = os.path.basename(m.name)
            if m.isfile() and b in pick:
                out.append((b[:-4], "", pick[b], to16k(t.extractfile(m).read())))
    return sorted(out, key=lambda r: r[0])


def waxal_rows(split):
    import pyarrow.parquet as pq
    tag = "validation" if split == "dev" else "test"
    for name in sorted(os.listdir(DL)):
        if name.endswith(".parquet") and "-%s-" % tag in name:
            for b in pq.ParquetFile(os.path.join(DL, name)).iter_batches(batch_size=32):
                for r in b.to_pylist():
                    if (r.get("transcription") or "").strip():
                        yield r


def waxal(split, n, ban):
    """Round-robin over speakers, so one voice cannot dominate the score."""
    by = {}
    for r in waxal_rows(split):
        spk = str(r.get("speaker_id") or "")
        if spk not in ban:
            by.setdefault(spk, []).append((r["id"], spk, r["transcription"].strip(), r["audio"]["bytes"]))
    rng = random.Random(SEED)
    for v in by.values():
        rng.shuffle(v)
    order, k = [], 0
    while len(order) < n and any(len(v) > k for v in by.values()):
        order += [by[s][k] for s in sorted(by) if len(by[s]) > k]
        k += 1
    print("[waxal %s] %d speakers, %d clips available" % (split, len(by), sum(map(len, by.values()))))
    return [(i, s, t, to16k(raw)) for i, s, t, raw in order[:n]]


def save(split, name, rows):
    import soundfile as sf
    d = os.path.join(DATA, "sets", split, name)
    os.makedirs(d, exist_ok=True)
    for f in os.listdir(d):
        os.remove(os.path.join(d, f))
    secs = 0.0
    with open(os.path.join(d, "manifest.jsonl"), "w", encoding="utf-8") as f:
        for i, spk, text, x in rows:
            fn = "".join(c if c.isalnum() or c in "-_" else "_" for c in str(i))[:60] + ".wav"
            sf.write(os.path.join(d, fn), x, SR, subtype="PCM_16")
            secs += len(x) / SR
            f.write(json.dumps({"wav": fn, "speaker": spk, "text": text}, ensure_ascii=False) + "\n")
    print("[%s/%s] %d clips, %.1f min" % (split, name, len(rows), secs / 60), flush=True)


def level(x, db):
    """Scale so the voice (not the pauses) sits at `db` dBFS."""
    import numpy as np
    n = max(1, len(x) // 320)
    e = np.sqrt((x[: n * 320].reshape(n, 320) ** 2).mean(1) + 1e-12)
    v = float(np.sqrt((e[e >= np.percentile(e, 60)] ** 2).mean()))
    return x * (10 ** (db / 20) / v)


def speed(x, r):
    import numpy as np
    p = subprocess.run(["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "pipe:0",
                        "-af", "atempo=%s" % r, "-f", "f32le", "pipe:1"],
                       input=x.astype("float32").tobytes(), capture_output=True, check=True)
    return np.frombuffer(p.stdout, dtype=np.float32)


def hard(split, rows, n):
    import numpy as np
    sys.path.insert(0, HERE)
    from robustness_report import _mix_at_snr, _music_bed, _pink_noise
    rng = np.random.default_rng(SEED)
    # half FLEURS, half WAXAL; clips of a normal length
    ok = {k: [r for r in v if 4 * SR <= len(r[3]) <= 25 * SR] for k, v in rows.items()}
    base = [r for p in zip(ok["fleurs"], ok["waxal"]) for r in p][:n]
    lv = [(i, s, t, level(x, -23)) for i, s, t, x in base]
    save(split, "music", [(i, s, t, _mix_at_snr(x, _music_bed(len(x), rng), 10)) for i, s, t, x in lv])
    save(split, "noise", [(i, s, t, _mix_at_snr(x, _pink_noise(len(x), rng), 10)) for i, s, t, x in lv])
    save(split, "quiet", [(i, s, t, level(x, -63)) for i, s, t, x in base])
    save(split, "fast", [(i, s, t, speed(x, 1.3)) for i, s, t, x in lv])
    gap = np.zeros(int(0.25 * SR), np.float32)
    guest, bg = [], []
    for k in range(0, len(lv) - 3, 4):            # host, guest, host, guest
        a, b, c, d = lv[k:k + 4]
        parts = [a[3], gap, b[3] * 10 ** (-18 / 20), gap, c[3], gap, d[3] * 10 ** (-18 / 20)]
        guest.append(("g%02d" % k, "", " ".join(r[2] for r in (a, b, c, d)), np.concatenate(parts)))
    for k in range(0, len(lv) - 2, 3):
        a, b, c = lv[k:k + 3]
        main = np.concatenate([a[3], np.zeros(int(2.0 * SR), np.float32), b[3]])
        under = np.resize(c[3], len(main)) * 10 ** (-20 / 20)
        bg.append(("b%02d" % k, "", a[2] + " " + b[2], main + under))
    save(split, "guest", guest)
    save(split, "bgvoice", bg)
    # long: same-source clips back to back, almost no pause
    out, tiny = [], np.zeros(int(0.12 * SR), np.float32)
    for src in ("fleurs", "waxal"):
        buf, txt, k = [], [], 0
        for i, s, t, x in ok[src]:
            buf += [level(x, -23), tiny]
            txt.append(t)
            if sum(map(len, buf)) >= 120 * SR:
                out.append(("%s_%d" % (src, k), "", " ".join(txt), np.concatenate(buf)))
                buf, txt, k = [], [], k + 1
                if k == 3:
                    break
    save(split, "long", out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fetch", action="store_true")
    ap.add_argument("--n", type=int, default=120, help="clips per clean set")
    ap.add_argument("--hard", type=int, default=36, help="clips per hard version")
    a = ap.parse_args()
    if a.fetch:
        fetch()
    test_spk = {str(r.get("speaker_id") or "") for r in waxal_rows("test")}
    for split in ("dev", "test"):
        rows = {"fleurs": fleurs(split, a.n), "waxal": waxal(split, a.n, test_spk if split == "dev" else set())}
        for k, v in rows.items():
            save(split, k, v)
        hard(split, rows, a.hard)


if __name__ == "__main__":
    main()
