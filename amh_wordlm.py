#!/usr/bin/env python3
"""The word-aware decoder's language model: how likely an Amharic word is after
the two words before it.

Reads amh_words.lm (tools/build_word_lm.py: the useful part of the Hohe model's
own n-gram file, CC-BY-4.0). numpy + stdlib. If the file is missing or broken,
amh_decode falls back to the older word / word-pair list (amh_lm.json.gz).
"""
import bisect
import os
import zipfile

import numpy as np

OOV = -15.5            # natural log-prob below which a word counts as unknown

# Two known words written as one ("ነውበዚህ") are split when the pair is at least
# this likely (natural log). On the tuning sets nearly every pair above it was a
# true pair; real words the list does not know (አርጎትን, መደብለብ) score lower.
SPLIT_MIN = float(os.environ.get("AMH_SPLIT", "-22"))
# Beginnings and endings of ONE word that also occur alone in the list.
_NOT_FIRST = set("እንደ ባለ የሚ እየ ስለ በስተ እንዲ ያለ አለ እስከ ወደ ከነ እነ እን እንዳ እስኪ ሊያ ሲያ".split())
_NOT_LAST = set("ዎች ዎቹ ዎችን ዎቹን ዎችና ዎቻችን ያን ያዊ ያው ኛው ኛዋ ኛ ዋን ንና ውን ውና ዋና በት ባት ለት ላት ችን ችው ቸው ቸውን "
                "ናል ኋል ሻል ሃል ሀል ታል ዋል ትን ትም ንም ውም ዋም ያት ያችን ታቸው".split())


class _Known:
    """`word in lm.uni` / `lm.uni.get(word)`, as with the older list."""

    def __init__(self, lm):
        self._lm = lm

    def get(self, w, default=None):
        return default if self._lm._id(w) < 0 else True

    __contains__ = get


class _Prefixes:
    """`"በሁ" in lm.prefixes`: does any known word start with it?"""

    def __init__(self, words):
        self._w, self._seen = words, {}

    def __contains__(self, s):
        r = self._seen.get(s)
        if r is None:
            k = bisect.bisect_left(self._w, s)
            r = self._seen[s] = k < len(self._w) and self._w[k].startswith(s)
        return r


def _keys(raw):
    d = np.frombuffer(raw, np.uint8).reshape(8, -1).T.copy().view("<i8").ravel()
    return np.cumsum(d)


class WordLM:
    context = 2            # how many earlier words word_score() looks at
    alpha, gamma = 0.4, -4.0   # its weights in the decoder (tuned on FLEURS + WAXAL dev)

    def __init__(self, path):
        with zipfile.ZipFile(path) as z:
            r = {n: z.read(n) for n in ("words", "u", "ub", "k2", "p2", "b2", "k3", "p3")}
        self.words = r["words"].decode("utf-8").split("\n")
        self.n = len(self.words)
        self.u, self.ub, self.p2, self.b2, self.p3 = r["u"], r["ub"], r["p2"], r["b2"], r["p3"]
        self.k2, self.k3 = _keys(r["k2"]), _keys(r["k3"])
        if len(self.u) != self.n or len(self.p2) != len(self.k2) or len(self.p3) != len(self.k3):
            raise ValueError("amh_words.lm is damaged")
        self.uni, self.prefixes, self.oov = _Known(self), _Prefixes(self.words), OOV
        self._ids, self._score = {}, {}

    def _id(self, w):
        i = self._ids.get(w)
        if i is None:
            k = bisect.bisect_left(self.words, w)
            i = self._ids[w] = k if k < self.n and self.words[k] == w else -1
        return i

    @staticmethod
    def _find(keys, key):
        k = int(np.searchsorted(keys, key))
        return k if k < len(keys) and keys[k] == key else -1

    def logp(self, ctx, w):
        """Natural log-prob of w after the words in ctx (a tuple, oldest first)."""
        i = self._id(w)
        if i < 0:
            return self.oov
        v = -self.u[i] / 12.0
        b = self._id(ctx[-1]) if ctx else -1
        if b < 0:
            return v
        e = self._find(self.k2, b * self.n + i)
        v = -self.p2[e] / 12.0 if e >= 0 else v + self.ub[b] / 24.0 - 5
        a = self._id(ctx[-2]) if len(ctx) > 1 else -1
        if a < 0:
            return v
        c = self._find(self.k2, a * self.n + b)
        if c < 0:
            return v
        e = self._find(self.k3, c * self.n + i)
        return -self.p3[e] / 12.0 if e >= 0 else v + self.b2[c] / 24.0 - 5

    def unglue(self, w):
        """[w], or the two words that were glued into w."""
        if len(w) < 4 or w in self.uni:
            return [w]
        best, parts = SPLIT_MIN, [w]
        for k in range(2, len(w) - 1):
            a, b = w[:k], w[k:]
            if a in _NOT_FIRST or b in _NOT_LAST or a not in self.uni or b not in self.uni:
                continue
            p = self.logp((), a) + self.logp((a,), b)
            if p > best:
                best, parts = p, [a, b]
        return parts

    def word_score(self, words, w, alpha, gamma):
        """What a finished word adds; an unknown word (a name) is neutral, so
        gluing two unknown words into one never pays."""
        key = (words[-self.context:], w)
        p = self._score.get(key)
        if p is None:
            p = self._score[key] = max(0.0, self.logp(*key) - self.oov)
            if len(self._score) > 400000:       # a very long job: start over
                self._score.clear()
        return alpha * p + gamma


def load(path=None):
    """WordLM, or None when the file is missing or unreadable."""
    here = os.path.dirname(os.path.abspath(__file__))
    for p in ([path] if path else [os.path.join(here, "amh_words.lm"),
                                   os.path.join(here, "tools", "lm", "amh_words.lm")]):
        try:
            return WordLM(p)
        except Exception:
            continue
    return None


if __name__ == "__main__":
    import sys
    sys.stdout.reconfigure(encoding="utf-8")
    lm = load(sys.argv[1] if len(sys.argv) > 1 else None)
    if lm is None:
        sys.exit("amh_words.lm missing or damaged")
    checks = [("ነው" in lm.uni, "ነው is known"), ("ዘብቀጨ" not in lm.uni, "a made-up word is not"),
              ("ኢትዮ" in lm.prefixes and "ጨጨጨ" not in lm.prefixes, "word beginnings"),
              (lm.logp(("አዲስ",), "አበባ") > lm.logp((), "አበባ") + 3, "አበባ is far likelier after አዲስ"),
              (lm.word_score(("አዲስ",), "ዘብቀጨ", 0.35, -3.0) == -3.0, "an unknown word is neutral"),
              (lm.unglue("ነውበዚህ") == ["ነው", "በዚህ"], "two glued words are split"),
              (all(lm.unglue(w) == [w] for w in ("ባህሪዎች", "ባለጣሪያ", "ኮሪያው", "እንደመጫወት", "ለማንጠልጠል")),
               "one long word stays whole")]
    for ok, msg in checks:
        print(("  ok    " if ok else "  FAIL  ") + msg)
    print("\nALL PASS" if all(c[0] for c in checks) else "\nFAILURES")
    sys.exit(0 if all(c[0] for c in checks) else 1)
