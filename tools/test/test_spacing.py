#!/usr/bin/env python3
"""test_spacing.py - no unnecessary spaces inside Amharic words (a customer's
complaint, 2026-12), and the "check this word" marks on unfamiliar words.
No model, no audio: the real word list and hand-made word streams.

    python tools/test/test_spacing.py
"""
import math
import os
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass
for k in ("AMH_LM", "AMH_JOIN", "AMH_JOIN_GAP", "AMH_KEEP_BREAK", "AMH_DOUBT", "AMH_DOUBT_NEW"):
    os.environ.pop(k, None)
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
import numpy as np  # noqa: E402
import amh_correct as C  # noqa: E402
import amh_decode as D  # noqa: E402
import ethio_srt as es  # noqa: E402

fails = 0


def check(cond, msg):
    global fails
    print(("  ok    " if cond else "  FAIL  ") + msg)
    fails += not cond


def stream(text, gap=0.05):
    """'a b c' -> words of 0.3 s with `gap` seconds between them."""
    return [(w, k * (0.3 + gap), k * (0.3 + gap) + 0.3) for k, w in enumerate(text.split())]


def joined(text, gap=0.05):
    return " ".join(w[0] for w in C.rejoin_split_words(stream(text, gap)))


# 1. real words the list does not know are no longer cut into pieces
GLYPHS = {0: "[PAD]", 1: "|"}
IDS = {}
for ch in "ባህሪዎችይገለላሉማጆርካን":
    if ch not in IDS:
        IDS[ch] = len(GLYPHS)
        GLYPHS[IDS[ch]] = ch
for word in ("ባህሪዎች", "ይገለገላሉ", "ማጆርካን"):
    spans = [(IDS[ch], 2 * k, 2 * k) for k, ch in enumerate(word)]
    got = [w[0] for w in es.get_words(spans, 0.02, GLYPHS)]
    check(got == [word], "%s stays one word: %s" % (word, got))

# ... and two words said without a breath are still written as two, on time
word = "ነውበዚህ"
for ch in word:
    if ch not in IDS:
        IDS[ch] = len(GLYPHS)
        GLYPHS[IDS[ch]] = ch
got = es.get_words([(IDS[ch], 10 * k, 10 * k) for k, ch in enumerate(word)], 0.02, GLYPHS)
check([w[0] for w in got] == ["ነው", "በዚህ"], "two glued words are split: %s" % got)
check(got[0][1] == 0.0 and abs(got[-1][1] - 0.4) < 0.05, "the second word starts when it is said")

# 2. one word written as two is put back together
check(joined("ሰው እንደ ነበረ ሰማሁ") == "ሰው እንደነበረ ሰማሁ", "a split word the list knows is joined")
check(joined("መግለጫው ን ሰጡ") == "መግለጫውን ሰጡ", "a lone word ending goes back to its word")
t = [(w, s, round(e, 3)) for w, s, e in C.rejoin_split_words(stream("እንደ ነበረ"))]
check(t == [("እንደነበረ", 0.0, 0.65)], "the joined word keeps the start and the end: %s" % t)

# 3. what must stay two words
for text in ("ሰላም ነው", "በቤተ ክርስቲያን", "ወደ ፊት", "ኢትዮጵያ ውስጥ", "ነው አሉ", "ሁለት ሺህ", "አንድ ሰው"):
    check(joined(text) == text, "%s stays two words" % text)
check(joined("እንደ ነበረ", gap=0.6) == "እንደ ነበረ", "a pause between the pieces keeps them apart")
check(C.rejoin_split_words([]) == [], "no words -> nothing")

# 4. the decoder puts a hesitant space back into an unknown word no more, a sure one still
lm = D.get_lm()
g = {0: "[PAD]", 1: "|", 2: "ፋ", 3: "ል", 4: "ማ", 5: "ስ"}


def breaks(p_space):
    seq = [2, 3, 1, 4, 5]
    lp = np.full((len(seq), 6), math.log(1e-4), dtype=np.float32)
    for f, tok in enumerate(seq):
        lp[f, tok] = math.log(p_space if tok == 1 else 0.99)
    toks = [2, 3, 4, 5]
    spans = [(2, 0, 0), (3, 1, 1), (4, 3, 3), (5, 4, 4)]
    return D.keep_greedy_breaks(lp, toks, spans, 0, g, {1}, lm)


check(breaks(0.6) == [2, 3, 4, 5], "a space the model hesitated on stays out")
check(breaks(0.98) == [2, 3, 1, 4, 5], "a space the model was sure of stays (names are not glued)")

# 5. orange marks: an unfamiliar word needs less doubt than a known one
words = [("ኢትዮጵያ", 0.0, 0.5), ("ሰቅብጨ", 0.6, 1.0), ("2026", 1.1, 1.4)]
cue = [("ኢትዮጵያ ሰቅብጨ 2026", 0.0, 1.5)]


def marks(conf):
    return es._attach_doubts(cue, words, [(a, b, conf) for _, a, b in words])[0].doubt


check(marks(0.9) == ["ሰቅብጨ"], "fairly sure: only the unfamiliar word is marked: %s" % marks(0.9))
check(marks(0.99) == [], "very sure: nothing is marked")
check(marks(0.5) == ["ኢትዮጵያ", "ሰቅብጨ", "2026"], "unsure: every word is marked")

print("\nALL PASS" if not fails else "\nFAILURES: %d" % fails)
sys.exit(1 if fails else 0)
