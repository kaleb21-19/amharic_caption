#!/usr/bin/env python3
"""build_word_lm.py - the word-aware decoder's language model, small enough to ship.

  python tools/build_word_lm.py am-5gram.bin amh_words.lm [--words 400000]
                                [--pairs 1500000] [--triples 1000000]

Source: snapwre/hohe-asr-amharic, lm/am-5gram.bin (538 MB, CC-BY-4.0, by Chapi
and the Dataset.ET contributors). Credit it wherever the model is credited.
Keeps the most used Amharic words, and the word pairs / triples that change a
probability the most in running speech; everything else backs off, as in any
n-gram model. amh_wordlm.py reads the result.

File: zip with raw little-endian arrays (numpy only at run time)
  words      utf-8, sorted, one per line     (word id = line number)
  u, ub      uint8 log-prob / backoff of a word
  k2, p2, b2 pairs   key = id1 * W + id2, ascending, stored as differences
  k3, p3     triples key = (row of pair 1-2) * W + id3, the same
  log-prob = -value / 12, backoff = value / 24 - 5   (natural logs)
"""
import argparse
import json
import os
import re
import sys
import zipfile

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from kenlm_reader import Trie  # noqa: E402

AMHARIC = re.compile("^[\u1200-\u135a]+$")


def qp(x):
    return np.clip(np.round(-x * 12), 0, 255).astype(np.uint8)


def qb(x):
    return np.clip(np.round((x + 5) * 24), 0, 255).astype(np.uint8)


def dp(q):
    return q.astype(np.float32) / -12


def db(q):
    return q.astype(np.float32) / 24 - 5


def level(t, k, chunk=1 << 20):
    """Every entry of order k (columns as in Trie.level)."""
    n = t.counts[k - 1]
    parts = [t.level(k, np.arange(a, min(n, a + chunk))) for a in range(0, n, chunk)]
    return [None if c[0] is None else np.concatenate(c) for c in zip(*parts)]


def parents(first, n):
    """Which parent each of the n children belongs to."""
    return np.repeat(np.arange(len(first) - 1), np.diff(first))[:n]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("out")
    ap.add_argument("--words", type=int, default=400000)
    ap.add_argument("--pairs", type=int, default=1500000)
    ap.add_argument("--triples", type=int, default=1000000)
    a = ap.parse_args()
    t = Trie(a.src)
    keep = []
    for i in np.argsort(-t.uni_p, kind="stable"):
        w = t.words[i].decode("utf-8", "ignore")
        if AMHARIC.match(w):
            keep.append((w, int(i)))
            if len(keep) == a.words:
                break
    keep.sort()
    W = len(keep)
    old = np.array([i for _, i in keep])
    new = np.full(t.counts[0], -1, dtype=np.int64)
    new[old] = np.arange(W)
    up, ub = t.uni_p[old].astype(np.float64), t.uni_b[old].astype(np.float64)

    # pairs: an entry of order 2 is (second word -> child: the word before it)
    c2, p2, b2, n2 = level(t, 2)
    second, one = new[parents(t.first[2], len(c2))], new[c2]
    ok = np.flatnonzero((second >= 0) & (one >= 0))
    gain = np.exp(up[one[ok]] + p2[ok]) * np.abs(p2[ok] - (up[second[ok]] + ub[one[ok]]))

    # triples: child of a pair entry (w2 w3) is w1; the context pair is (w1 w2)
    c3, p3, _, _ = level(t, 3)
    first3 = np.concatenate([n2, [t.counts[2]]])
    par = parents(first3, len(c3))
    w1, w2, w3 = new[c3], one[par], second[par]
    ok3 = np.flatnonzero((w1 >= 0) & (w2 >= 0) & (w3 >= 0))
    key2 = one[ok] * W + second[ok]
    srt = np.argsort(key2)
    skey, sidx = key2[srt], ok[srt]
    ctx = np.searchsorted(skey, w1[ok3] * W + w2[ok3])
    hit = (ctx < len(skey)) & (skey[np.minimum(ctx, len(skey) - 1)] == w1[ok3] * W + w2[ok3])
    ok3, ctx = ok3[hit], ctx[hit]                      # context pair, as a row of skey
    low = np.where(True, p2[par[ok3]], 0) + b2[sidx[ctx]]
    pctx = np.exp(up[one[sidx[ctx]]] + p2[sidx[ctx]])
    g3 = pctx * np.exp(p3[ok3]) * np.abs(p3[ok3] - low)
    if len(ok3) > a.triples:
        top = np.argpartition(-g3, a.triples)[:a.triples]
        ok3, ctx = ok3[top], ctx[top]

    # keep the best pairs, and every pair a kept triple needs
    need = np.zeros(len(skey), dtype=bool)
    need[ctx] = True
    lowp = np.searchsorted(skey, w2[ok3] * W + w3[ok3])
    need[lowp] = True
    g = gain[srt]
    if len(g) > a.pairs:
        need[np.argpartition(-g, a.pairs)[:a.pairs]] = True
    else:
        need[:] = True
    row = np.cumsum(need) - 1
    k2 = skey[need]
    e2 = sidx[need]
    k3 = row[ctx] * W + w3[ok3]
    o3 = np.argsort(k3)
    k3, e3 = k3[o3], ok3[o3]

    def diffs(k):
        d = np.diff(k, prepend=0).astype("<i8")        # byte planes compress well
        return d.view(np.uint8).reshape(-1, 8).T.tobytes()

    blobs = {"words": "\n".join(w for w, _ in keep).encode("utf-8"),
             "u": qp(up).tobytes(), "ub": qb(ub).tobytes(),
             "k2": diffs(k2), "p2": qp(p2[e2]).tobytes(), "b2": qb(b2[e2]).tobytes(),
             "k3": diffs(k3), "p3": qp(p3[e3]).tobytes(),
             "about.json": json.dumps({"v": 1, "words": W, "pairs": len(k2), "triples": len(k3),
                                       "source": "snapwre/hohe-asr-amharic lm/am-5gram.bin, CC-BY-4.0"})}
    with zipfile.ZipFile(a.out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for k, v in blobs.items():
            z.writestr(zipfile.ZipInfo(k, (2026, 1, 1, 0, 0, 0)), v, zipfile.ZIP_DEFLATED, 9)
    print("%d words, %d pairs, %d triples -> %.1f MB" % (W, len(k2), len(k3), os.path.getsize(a.out) / 1e6))


if __name__ == "__main__":
    main()
