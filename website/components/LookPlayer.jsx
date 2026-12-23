"use client";

import { useEffect, useState } from "react";
import Tx from "@/components/Tx";

// The hero: an Amharic sentence captioned word by word, in the program's own
// 8 Pro looks (panel/js/main.js PRO_LOOKS). Tap a look and the caption
// changes, the way it does in the panel. CSS only, no video file: nothing to
// download on a metered phone connection. With "reduce motion" the words
// stand still.
export const LOOKS = [
  { id: "clean", am: "ንጹሕ", en: "Clean" },
  { id: "bold", am: "ደማቅ", en: "Bold" },
  { id: "highlight", am: "ማድመቂያ", en: "Highlight" },
  { id: "karaoke", am: "ካራኦኬ", en: "Karaoke" },
  { id: "oneword", am: "አንድ ቃል", en: "One word" },
  { id: "tv", am: "የቲቪ ሳጥን", en: "TV box" },
  { id: "cinema", am: "ሲኒማ", en: "Cinema" },
  { id: "gold", am: "ወርቅ", en: "Gold" },
];

// two caption lines, as a real video would show them one after the other
const LINES = [
  ["ሰላም", "ውድ", "ተከታዮቻችን"],
  ["ዛሬ", "ስለ", "ቡና", "እናወራለን"],
];
const WORD_MS = 560;

function stamp(ms) {
  const s = Math.floor(ms / 1000);
  return "0:" + String(s).padStart(2, "0");
}

export default function LookPlayer() {
  const [look, setLook] = useState("highlight");
  const [tick, setTick] = useState(1);

  useEffect(() => {
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const id = setInterval(() => setTick((t) => t + 1), WORD_MS);
    return () => clearInterval(id);
  }, []);

  // tick -> which line, which word (a short pause after each line)
  const total = LINES.reduce((a, l) => a + l.length + 1, 0);
  let t = tick % total, li = 0;
  while (t >= LINES[li].length + 1) { t -= LINES[li].length + 1; li++; }
  const words = LINES[li];
  const wi = Math.min(t, words.length - 1);
  const ms = (tick % total) * WORD_MS + 3000;

  return (
    <div className="lp">
      <div className={"lp-frame look-" + look} role="img" aria-label="An Amharic caption, styled with the chosen look">
        <div className="lp-scene" aria-hidden="true"><i /><i /><i /><i /></div>
        <p className="lp-cap" aria-hidden="true">
          {look === "oneword"
            ? <span className="w on" key={li + "-" + wi}>{words[wi]}</span>
            : words.map((w, i) => (
              <span key={i} className={"w" + (i === wi ? " on" : i < wi ? " said" : "")}>{w}</span>
            ))}
        </p>
        <div className="lp-bar" aria-hidden="true">
          <span className="lp-time">{stamp(ms)}</span>
          <span className="lp-track"><i style={{ width: ((tick % total) / (total - 1)) * 100 + "%" }} /></span>
          <span className="lp-time">0:08</span>
        </div>
      </div>

      <div className="lp-picks" role="radiogroup" aria-label="Caption look">
        {LOOKS.map((l) => (
          <button
            key={l.id}
            type="button"
            role="radio"
            aria-checked={look === l.id}
            className={look === l.id ? "lp-pick on" : "lp-pick"}
            onClick={() => setLook(l.id)}
          >
            <Tx am={l.am} en={l.en} />
          </button>
        ))}
      </div>
    </div>
  );
}
