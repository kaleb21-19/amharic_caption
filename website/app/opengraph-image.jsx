// made once at build time (also needed for the static export: npm run build:yegara)
export const dynamic = "force-static";
import { ImageResponse } from "next/og";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PRICE } from "@/lib/site";

const LOGO = "data:image/png;base64," + readFileSync(join(process.cwd(), "app", "og-logo.png")).toString("base64");

// Social preview card, generated at build time.
//
// This matters commercially more than it looks: the product is sold by pasting
// this link into Telegram, and Telegram renders og:image large. With no image
// the link appeared as a bare grey text row — the least persuasive possible
// form of the one thing a buyer is sent.
//
// Generated rather than a static PNG so the price can never drift out of sync
// with lib/site.js, which is exactly how the old panel screenshot ended up
// advertising ETB 1,500.

export const runtime = "nodejs";
export const alt = "Amharic Captions Pro — Amharic subtitles for Premiere, After Effects, CapCut & DaVinci";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OgImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "72px 80px",
          background: "linear-gradient(135deg, #080d0c 0%, #0f1a16 55%, #123024 100%)",
          color: "#f1f7f3",
          fontFamily: "sans-serif",
        }}
      >
        {/* the owner's logo, 1438.9 x 260 */}
        <img src={LOGO} width={387} height={70} alt="" />

        <div style={{ display: "flex", flexDirection: "column" }}>
          <div
            style={{
              fontSize: 76,
              fontWeight: 700,
              lineHeight: 1.05,
              letterSpacing: -2,
              maxWidth: 900,
            }}
          >
            Amharic subtitles in minutes, not hours.
          </div>
          <div
            style={{
              marginTop: 24,
              fontSize: 30,
              color: "#8fa398",
              maxWidth: 820,
              lineHeight: 1.4,
            }}
          >
            For Premiere Pro, After Effects, CapCut and DaVinci Resolve.
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          {["No internet needed", "Nothing uploaded", `${PRICE} a year`].map((t) => (
            <div
              key={t}
              style={{
                display: "flex",
                padding: "10px 22px",
                borderRadius: 999,
                border: "1px solid rgba(61,220,138,0.35)",
                background: "rgba(61,220,138,0.10)",
                color: "#3ddc8a",
                fontSize: 24,
                fontWeight: 600,
              }}
            >
              {t}
            </div>
          ))}
        </div>
      </div>
    ),
    size
  );
}
