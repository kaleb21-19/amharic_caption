#!/usr/bin/env python3
"""accuracy_eval.py - how accurate are the captions, and in what way are they wrong?

  PY tools/test/accuracy_eval.py cache dev              # model runs once (slow part)
  PY tools/test/accuracy_eval.py score dev              # whole product pipeline on it
  AMH_BG_DB=18 PY tools/test/accuracy_eval.py score dev # any engine switch, seconds
  PY tools/test/accuracy_eval.py score dev --json a.json / --compare a.json

PY = the product's Python; AMH_MODEL_DIR = the model of tools/model.lock.
Sets come from accuracy_sets.py; "cv" is tools/test/fixtures_real. Tune on dev,
report test. Only the model's raw output is cached (keyed by the audio AND the
model), so every score still runs the real engine code: windows, decoder,
corrections, background-voice filter and caption building.

Columns, all in % of the reference words unless noted:
  WER / CER  as in wer.py (homophone letters equal, digits spelled out), but
             summed over the set, so a short clip does not weigh like a long one
  space+     a space written INSIDE a real word ("unnecessary spaces")
  glued      a missing space between two words
  skip       a word with (nearly) nothing written for it
  made-up    a written word where nothing was said
  garbage    a written word that is mostly wrong letters AND no known word
Spaces are judged on a letter-by-letter alignment, so a misspelled word still
counts correctly as split / glued / whole.
"""
import argparse
import glob
import hashlib
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
DATA = os.environ.get("AMH_ACCURACY_DATA") or os.path.join(os.path.dirname(ROOT), "amh_accuracy_data")
ENGINE = os.environ.get("AMH_ENGINE_ROOT") or ROOT      # score another checkout's engine
sys.path.insert(0, HERE)
sys.path.insert(0, ENGINE)
os.environ.setdefault("AMH_VAD_MODEL", os.path.join(ROOT, "tools", "vad", "silero_vad.onnx"))

import numpy as np  # noqa: E402

KEYS = ("words", "err", "chars", "cerr", "split", "glued", "skip", "madeup", "garbage")
SHOW = (("WER", "err", "words"), ("CER", "cerr", "chars"), ("space+", "split", "words"),
        ("glued", "glued", "words"), ("skip", "skip", "words"), ("made-up", "madeup", "words"),
        ("garbage", "garbage", "words"))


# ------------------------------------------------------------------ scoring
def edit(a, b):
    """Edit distance of two sequences (numpy row by row)."""
    if not len(a) or not len(b):
        return max(len(a), len(b))
    ids = {}
    A = [ids.setdefault(x, len(ids)) for x in a]
    B = np.array([ids.setdefault(x, len(ids)) for x in b])
    idx = np.arange(len(B) + 1)
    row = idx.copy()
    for i, x in enumerate(A, 1):
        new = np.empty_like(row)
        new[0] = i
        new[1:] = np.minimum(row[1:] + 1, row[:-1] + (B != x))
        row = np.minimum.accumulate(new - idx) + idx
    return int(row[-1])


def align(r, h):
    """Letter alignment: for each r letter the h index it lines up with, or -1."""
    n, m = len(r), len(h)
    idx = np.arange(m + 1)
    H = np.array([ord(c) for c in h], dtype=np.int64)
    D = np.empty((n + 1, m + 1), dtype=np.int32)
    D[0] = idx
    for i in range(1, n + 1):
        new = np.empty(m + 1, dtype=np.int64)
        new[0] = i
        new[1:] = np.minimum(D[i - 1, 1:] + 1, D[i - 1, :-1] + (H != ord(r[i - 1])))
        D[i] = np.minimum.accumulate(new - idx) + idx
    to = [-1] * n
    i, j = n, m
    while i and j:
        if D[i, j] == D[i - 1, j - 1] + (r[i - 1] != h[j - 1]):
            i, j = i - 1, j - 1
            to[i] = j
        elif D[i, j] == D[i - 1, j] + 1:
            i -= 1
        else:
            j -= 1
    return to


def score(ref, hyp, known):
    """Error counts of one clip; ref / hyp are wer.normalize() token lists."""
    c = dict.fromkeys(KEYS, 0)
    r, h = "".join(ref), "".join(hyp)
    c["words"], c["chars"] = len(ref), len(" ".join(ref))
    c["err"], c["cerr"] = edit(ref, hyp), edit(" ".join(ref), " ".join(hyp))
    to = align(r, h) if r and h else [-1] * len(r)
    rw = [k for k, w in enumerate(ref) for _ in w]        # word of each letter
    hw = [k for k, w in enumerate(hyp) for _ in w]
    back = [-1] * len(h)
    for i, j in enumerate(to):
        if j >= 0:
            back[j] = i
    hits_r, good_h = [0] * len(ref), [0] * len(hyp)
    for i, j in enumerate(to):
        if j >= 0:
            hits_r[rw[i]] += 1
            good_h[hw[j]] += r[i] == h[j]
    for i in range(len(r) - 1):                           # neighbours, both placed
        a, b = to[i], to[i + 1]
        if a < 0 or b < 0:
            continue
        if rw[i] == rw[i + 1] and hw[a] != hw[b]:
            c["split"] += 1
        elif rw[i] != rw[i + 1] and hw[a] == hw[b]:
            c["glued"] += 1
    c["skip"] = sum(hits_r[k] <= 0.2 * len(w) for k, w in enumerate(ref))
    on_h = [0] * len(hyp)
    for j, i in enumerate(back):
        on_h[hw[j]] += i >= 0
    c["madeup"] = sum(on_h[k] <= 0.2 * len(w) for k, w in enumerate(hyp))
    c["garbage"] = sum(good_h[k] < 0.5 * len(w) and not known(w) for k, w in enumerate(hyp))
    return c


# ------------------------------------------------------------------ the engine
def load_engine():
    import ethio_srt as es
    import amh_license
    amh_license.engine_auth = lambda lease=None, ticket=None: (True, "test")
    es.require_license()        # tests only: the model checks permission (1.10.6)
    return es


class Cached:
    """The real engine whose model call reads / writes the cache."""

    def __init__(self, es, write):
        self.es, self.write = es, write
        with open(os.path.join(es.MODEL_DIR, "complete.json")) if os.path.exists(
                os.path.join(es.MODEL_DIR, "complete.json")) else open(
                os.path.join(es.MODEL_DIR, "model_meta.json")) as f:
            tag = hashlib.sha1((f.read() + str(os.path.getsize(os.path.join(es.MODEL_DIR, "model.bin")))
                                ).encode()).hexdigest()[:10]
        self.dir = os.path.join(DATA, "cache", tag)
        os.makedirs(self.dir, exist_ok=True)
        if write:
            self.eng = es.load_pipeline()
            self.model_call = self.eng._encode
        else:                    # scoring only: no model in memory
            self.eng = es._CT2Engine.__new__(es._CT2Engine)
            from ctc_beam import _is_control_glyph
            with open(os.path.join(es.MODEL_DIR, "vocab.json"), encoding="utf-8") as f:
                g = {int(t): k for k, t in json.load(f).items()}
            with open(os.path.join(es.MODEL_DIR, "model_meta.json"), encoding="utf-8") as f:
                blank = int(json.load(f).get("blank_id", 408))
            e = self.eng
            e.glyphs, e.blank_id, e.prefetch, e.workers = g, blank, None, 1
            e._skip = {"[PAD]", "[UNK]", "<s>", "</s>"}
            e._masked = es._masked_token_ids(g)
            e._skip_ids = {t for t, x in g.items() if x in e._skip or _is_control_glyph(x)} | set(e._masked or [])
            e._space_ids = {t for t, x in g.items() if x in ("|", "\u1360", "\u1361")}
            self.model_call = None
        self.eng._encode = self.encode

    def encode(self, wav):
        a = np.ascontiguousarray(wav, dtype=np.float32)
        p = os.path.join(self.dir, "%s_%d.npy" % (hashlib.sha1(a.tobytes()).hexdigest(), len(a)))
        if os.path.exists(p):
            return np.load(p)
        if self.model_call is None:
            raise SystemExit("not cached: run `accuracy_eval.py cache` first (same split, same AMH_WINDOW_SECS)")
        out = self.model_call(wav)
        tmp = p + ".%d.%s.npy" % (os.getpid(), hashlib.sha1(str(time.perf_counter_ns()).encode()).hexdigest()[:8])
        np.save(tmp, out)
        os.replace(tmp, p)
        return out


def clips(split, only):
    sets = {}
    for d in sorted(glob.glob(os.path.join(DATA, "sets", split, "*"))):
        with open(os.path.join(d, "manifest.jsonl"), encoding="utf-8") as f:
            sets[os.path.basename(d)] = [(os.path.join(d, r["wav"]), r["text"]) for r in map(json.loads, f)]
    if split == "test":
        cv = []
        for t in sorted(glob.glob(os.path.join(HERE, "fixtures_real", "cv_*.txt"))):
            with open(t, encoding="utf-8") as f:
                cv.append((t[:-4] + ".wav", f.read()))
        sets["cv"] = cv
    order = ["fleurs", "waxal", "cv", "long", "fast", "guest", "bgvoice", "music", "noise", "quiet"]
    names = sorted(sets, key=lambda n: order.index(n) if n in order else 99)
    return {n: sets[n] for n in names if not only or n in only}


def run_set(rows, es, eng, known, norm, detail=None):
    tot = dict.fromkeys(KEYS, 0)
    for wav, text in rows:
        x = es.read_wav(wav)
        t, spans, fd = eng.transcribe(x)
        cues = es.make_cues("grouped", 3, spans, fd, t, eng.glyphs, wav=x)
        ref, hyp = norm(text), norm(" ".join(c[0] for c in cues))
        c = score(ref, hyp, known)
        for k in KEYS:
            tot[k] += c[k]
        if detail is not None:
            detail.append({"wav": os.path.basename(wav), "ref": " ".join(ref), "hyp": " ".join(hyp), **c})
    return tot


def show(res, base=None):
    print("%-9s %6s" % ("set", "words") + "".join("%16s" % n if base else "%9s" % n for n, _, _ in SHOW))
    for name, t in res.items():
        line = "%-9s %6d" % (name, t["words"])
        for _, a, b in SHOW:
            v = 100.0 * t[a] / max(1, t[b])
            if base and name in base:
                o = base[name]
                line += "  %6.2f (%+5.2f)" % (v, v - 100.0 * o[a] / max(1, o[b]))
            else:
                line += "%9.2f" % v
        print(line)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["cache", "score"])
    ap.add_argument("split", choices=["dev", "test"])
    ap.add_argument("--sets", default="", help="comma list, default all")
    ap.add_argument("--json", help="write the totals (and every clip) here")
    ap.add_argument("--compare", help="a --json file: print the change against it")
    a = ap.parse_args()
    es = load_engine()
    c = Cached(es, a.what == "cache")
    sets = clips(a.split, [s for s in a.sets.split(",") if s])
    if a.what == "cache":
        t0, secs = time.time(), 0.0
        for name, rows in sets.items():
            wavs = [es.read_wav(w) for w, _ in rows]
            secs += sum(map(len, wavs)) / 16000.0
            if c.eng.prefetch is not None:       # clips side by side, like a batch job
                with ThreadPoolExecutor(c.eng.workers) as pool:
                    list(pool.map(lambda p: es._preflight_audio(p) or c.encode(p),
                                  [p for w in wavs for p in es._pieces(w)]))
            for w in wavs:                       # proves every piece is there
                c.eng.transcribe(w)
            print("[cache] %s/%s done, %.0f s of audio, %.0f s" % (a.split, name, secs, time.time() - t0), flush=True)
        return
    from wer import normalize
    from amh_lm import get_default_lm
    lm = get_default_lm()
    if not lm.available():
        sys.exit("word list missing: scores would not be the product's")
    t0, res, det = time.time(), {}, {}
    for name, rows in sets.items():
        det[name] = []
        res[name] = run_set(rows, es, c.eng, lm._is_known, normalize, det[name])
    base = None
    if a.compare:
        with open(a.compare, encoding="utf-8") as f:
            base = json.load(f)["totals"]
    show(res, base)
    print("(%.0f s)" % (time.time() - t0))
    if a.json:
        with open(a.json, "w", encoding="utf-8") as f:
            json.dump({"totals": res, "clips": det}, f, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
