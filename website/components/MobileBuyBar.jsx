"use client";

import { useEffect, useState } from "react";
import Tx from "@/components/Tx";
import { APP_URL, PRICE_NUM, PRICE_M1_NUM, PRICE_M3_NUM } from "@/lib/site";

const n = (v) => Number(v).toLocaleString("en-US");
// the three prices come from lib/site.js, so this bar can never disagree with
// the price table again (it said 900 for 3 months while the plan was 1,200)
const PRICES = [PRICE_M1_NUM, PRICE_M3_NUM, PRICE_NUM].map(n).join(" · ");

// Sticky buy bar, phones only.
//
// The purchase happens in Telegram on a phone, so the moment someone decides,
// the action has to be within thumb reach — not a scroll back to the hero.
// It stays hidden until the hero CTA has scrolled away (so it never duplicates
// a button already on screen) and hides again over the footer, where the real
// CTA lives.
export default function MobileBuyBar() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    const onScroll = () => {
      const y = window.scrollY;
      const nearBottom =
        window.innerHeight + y > document.body.scrollHeight - 560;
      setShow(y > 620 && !nearBottom);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, []);

  return (
    <div className={show ? "buybar is-up" : "buybar"} aria-hidden={!show}>
      <div className="buybar-inner">
        <div className="buybar-text">
          <strong><Tx am={PRICES + " ብር"} en={"ETB " + PRICES} /></strong>
          <span><Tx am="1 ወር · 3 ወር · 1 ዓመት · 30 ደቂቃ በነጻ" en="1 month · 3 months · 1 year · 30 min free" /></span>
        </div>
        <a
          className="btn btn-primary"
          href={APP_URL}
          target="_blank"
          rel="noopener"
          tabIndex={show ? 0 : -1}
        >
          <Tx am="ይግዙ" en="Buy" />
        </a>
      </div>
    </div>
  );
}
