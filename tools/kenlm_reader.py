#!/usr/bin/env python3
"""kenlm_reader.py - read a KenLM binary (quantised trie, version 5) with numpy.

The Hohe model's own language model (snapwre/hohe-asr-amharic, lm/am-5gram.bin,
CC-BY-4.0) comes in this format. The product cannot ship KenLM (a compiled
module) nor 538 MB, so build tools read it here and keep the useful part.

  python tools/kenlm_reader.py am-5gram.bin      # sizes + a sanity check

Layout (kenlm lm/binary_format.cc, search_trie.cc, trie.cc, quantize.hh):
  header, n-gram counts, sorted word hashes, quantisation tables, unigrams
  (prob, backoff, first child), bit-packed middle orders, longest order, words.
The trie is stored backwards: the children of a word are the words BEFORE it.
All values are log10 in the file; this module returns natural logs.
"""
import sys

import numpy as np

LN10 = float(np.log(10.0))


def _bits(n):
    return int(n).bit_length()


class Trie:
    def __init__(self, path):
        m = self.m = np.memmap(path, dtype=np.uint8, mode="r")
        if bytes(m[:52]) != b"mmap lm http://kheafield.com/code format version 5\n\0":
            raise ValueError("not a KenLM version 5 binary")
        self.order = int(m[0x58])
        if int(self._u32(0x60)) != 3 or not m[0x64]:
            raise ValueError("not a quantised trie with its words included")
        self.counts = [int(x) for x in np.frombuffer(m[0x6c:0x6c + 8 * self.order].tobytes(), "<u8")]
        n = self.counts[0]
        at = ((0x6c + 8 * self.order + 7) & ~7) + 8 + 8 * n     # past the sorted word hashes
        at = self._find_tables(at)
        self.pb, self.bb = int(m[at + 1]), int(m[at + 2])
        at += 8
        self.tabs = []
        for k in range(2, self.order + 1):
            p = self._f32(at, 1 << self.pb)
            at += 4 << self.pb
            b = None
            if k < self.order:
                b = self._f32(at, 1 << self.bb)
                at += 4 << self.bb
            self.tabs.append((p, b))
        u = np.frombuffer(m[at:at + 16 * (n + 2)].tobytes(),
                          np.dtype([("p", "<f4"), ("b", "<f4"), ("next", "<u8")]))
        at += 16 * (n + 2)
        self.uni_p, self.uni_b = -np.abs(u["p"][:n]) * LN10, u["b"][:n] * LN10
        self.first = {2: u["next"][:n + 1].astype(np.int64)}
        self.wb = _bits(n)
        self.base = {}
        for k in range(2, self.order + 1):
            e = self.counts[k - 1]
            nb = _bits(self.counts[k]) if k < self.order else 0
            q = self.pb + (self.bb if k < self.order else 0)
            tot = self.wb + q + nb
            self.base[k] = (at, tot, nb)
            at += ((1 + e) * tot + 7) // 8 + 8
        self.words = bytes(m[at:]).split(b"\0")[:n]
        if self.words[0] != b"<unk>" or len(self.words) != n:
            raise ValueError("words not found where expected: %r" % self.words[:2])

    def _u32(self, at):
        return np.frombuffer(self.m[at:at + 4].tobytes(), "<u4")[0]

    def _f32(self, at, n):
        return np.frombuffer(self.m[at:at + 4 * n].tobytes(), "<f4")

    def _find_tables(self, at):
        """The quantiser's own header: version 2, then its two bit widths."""
        for a in (at, (at + 7) & ~7, (at + 4095) & ~4095):
            if self.m[a] == 2 and 1 <= self.m[a + 1] <= 25 and 1 <= self.m[a + 2] <= 25:
                return a
        raise ValueError("quantisation tables not found")

    def _read(self, off, bits):
        """`bits`-wide little-endian integers at the bit offsets `off`."""
        b = off >> 3
        v = np.zeros(len(off), dtype=np.uint64)
        for i in range(8):
            v |= self.m[b + i].astype(np.uint64) << np.uint64(8 * i)
        return ((v >> (off & 7).astype(np.uint64)) & np.uint64((1 << bits) - 1)).astype(np.int64)

    def level(self, k, idx):
        """(word id, log prob, log backoff, first child) of entries of order k."""
        base, tot, nb = self.base[k]
        off = base * 8 + np.asarray(idx, dtype=np.int64) * tot
        w = self._read(off, self.wb)
        off = off + self.wb
        p, b = self.tabs[k - 2]
        if k == self.order:
            return w, p[self._read(off, self.pb)] * LN10, None, None
        bo = b[self._read(off, self.bb)] * LN10
        pr = p[self._read(off + self.bb, self.pb)] * LN10
        return w, pr, bo, self._read(off + self.bb + self.pb, nb)


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    t = Trie(sys.argv[1])
    print("order %d, n-grams %s, %d+%d bit values" % (t.order, t.counts, t.pb, t.bb))
    top = np.argsort(-t.uni_p)[:12]
    print("most common:", " ".join(t.words[i].decode() for i in top))
    print("unigram probabilities add up to %.4f" % float(np.exp(t.uni_p.astype(np.float64)).sum()))
    for w in (int(i) for i in top[2:6]):
        a, b = int(t.first[2][w]), int(t.first[2][w + 1])
        c, p, _, _ = t.level(2, np.arange(a, b))
        if not (np.diff(c) > 0).all():
            raise SystemExit("children are not in order: the layout is read wrong")
        best = np.argsort(-p)[:5]
        print("before %s: %s" % (t.words[w].decode(), ", ".join(
            "%s (%.1f)" % (t.words[c[i]].decode(), p[i]) for i in best)))


if __name__ == "__main__":
    main()
