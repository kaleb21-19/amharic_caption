import Link from "next/link";
import Tx from "@/components/Tx";
import { BOT_URL, BOT_USERNAME, SUPPORT_URL, GROUP_URL, TIKTOK_URL, TIKTOK_HANDLE, PRICE, PRICE_AM } from "@/lib/site";

export default function Footer() {
  return (
    <footer className="site-footer">
      <div className="container footer-grid">
        <div>
          <p className="footer-brand">
            <img className="brand-logo" src="/brand/logo.svg" width="221" height="40" alt="Amharic Captions Pro" />
          </p>
          <p className="footer-tag">
            <Tx
              am={`ለPremiere Pro፣ After Effects፣ CapCut እና DaVinci Resolve የአማርኛ ካፕሽን። ሙሉ በሙሉ በኮምፒውተርዎ ላይ ይሰራል — upload የለም፣ ክላውድ የለም። ከ500 ብር በወር፣ ወይም ${PRICE_AM} ለ1 ዓመት።`}
              en={`Amharic speech-to-text captions for Premiere Pro, After Effects, CapCut and DaVinci Resolve. Runs entirely on your computer — no uploads, no cloud. From ETB 500 a month, or ${PRICE} a year.`}
            />
          </p>
        </div>

        <div className="footer-col">
          <h4><Tx am="ምርት" en="Product" /></h4>
          <Link href="/#how"><Tx am="እንዴት ይሰራል" en="How it works" /></Link>
          <Link href="/#pricing"><Tx am="ዋጋ" en="Pricing" /></Link>
          <Link href="/install/"><Tx am="የመጫኛ መመሪያ" en="Install guide" /></Link>
          <Link href="/#faq"><Tx am="ጥያቄዎች" en="FAQ" /></Link>
        </div>

        <div className="footer-col">
          <h4><Tx am="ድጋፍ" en="Support" /></h4>
          <a href={BOT_URL} target="_blank" rel="noopener"><Tx am="ይግዙ" en="Buy" /> · @{BOT_USERNAME}</a>
          <a href={SUPPORT_URL} target="_blank" rel="noopener"><Tx am="ድጋፍ ያግኙ" en="Contact support" /></a>
          <a href={GROUP_URL} target="_blank" rel="noopener"><Tx am="ዝማኔዎችና ትምህርቶች" en="Updates & tutorials" /></a>
          <a className="footer-social" href={TIKTOK_URL} target="_blank" rel="noopener" aria-label="TikTok">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.6 5.82A4.28 4.28 0 0 1 15.54 3h-3.09v12.4a2.59 2.59 0 0 1-2.59 2.5c-1.42 0-2.6-1.16-2.6-2.6 0-1.72 1.66-3.01 3.37-2.48V9.66c-3.45-.46-6.47 2.22-6.47 5.64 0 3.33 2.76 5.7 5.69 5.7 3.14 0 5.69-2.55 5.69-5.7V9.01a7.35 7.35 0 0 0 4.3 1.38V7.3s-1.88.09-3.24-1.48z"/></svg>
            TikTok · @{TIKTOK_HANDLE}
          </a>
          <Link href="/legal/"><Tx am="ህጋዊ ውሎች" en="Legal" /></Link>
        </div>
      </div>

      <div className="footer-bottom">
        <div className="container footer-bottom-inner">
          <p>© {new Date().getFullYear()} Amharic Captions Pro. <Tx am="መብቱ በህግ የተጠበቀ ነው።" en="All rights reserved." /></p>
          <Link href="/legal/"><Tx am="ፈቃድ · ግላዊነት · ተመላሽ" en="EULA · Privacy · Refund" /></Link>
        </div>
      </div>
    </footer>
  );
}
