export const BOT_USERNAME = "AmharicCaptionsBot";
export const BOT_URL = "https://t.me/AmharicCaptionsBot";
// opens the bot's app (checkout, order status, support) straight away
export const APP_URL = "https://t.me/AmharicCaptionsBot?startapp";
export const GROUP_URL = "https://t.me/+L-bMfmIRyEo3MDg0";
export const CONTACT_URL = "https://t.me/AmharicCaptionPro";
export const SUPPORT_URL = "https://t.me/AmharicCaptionPro";
export const TIKTOK_HANDLE = "amhariccaptions";
export const TIKTOK_URL = "https://www.tiktok.com/@amhariccaptions";
export const SITE_NAME = "Amharic Captions Pro";
// the address in links, the sitemap and the Telegram preview; the Yegara
// build sets it to the domain there (npm run build:yegara -- https://…)
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || "https://amharic-caption-pro.vercel.app").replace(/\/+$/, "");
export const PRICE = "ETB 2,500";
export const PRICE_AM = "2,500 ብር";
export const PRICE_NUM = "2500";
export const PRICE_M1 = "ETB 500";
export const PRICE_M1_AM = "500 ብር";
export const PRICE_M1_NUM = "500";
export const PRICE_M3 = "ETB 1,200";
export const PRICE_M3_AM = "1,200 ብር";
export const PRICE_M3_NUM = "1200";

// Official payment details. We publish these so buyers can always verify they
// are paying the real seller — never pay anyone who claims to accept payment
// to a different account or a different name.
export const ACCT_NAME = "KALEB TEGEGEN";
export const ACCOUNTS = [
  { bank: "CBE", number: "1000504159977" },
  { bank: "Abyssinia", number: "402393939" },
  { bank: "Zemen", number: "1031111343277015" },
];
export const ACCOUNTS_LABEL = "CBE 1000504159977 · Abyssinia 402393939 · Zemen 1031111343277015";

// Download links. Pointed at the MAIN repo (kaleb21-19/amharic_caption),
// which is public — its release assets download anonymously, no GitHub
// account needed. Every platform build publishes its zip straight to this
// repo's releases, so "releases/latest/download/..." always resolves to the
// newest published release.
export const RELEASES_URL = "https://github.com/kaleb21-19/amharic_caption/releases/latest";
export const DL_WIN =
  "https://amharic-captions-bot.amhcaps.workers.dev/dl/amharic-captions-win-x64.zip";
export const DL_MAC_ARM =
  "https://amharic-captions-bot.amhcaps.workers.dev/dl/amharic-captions-mac-arm64.zip";
// Intel Macs: same latest-tag mechanism — the x64 build runs on the arm64
// macOS runner (AMH_TARGET=mac-x64) and publishes with the others, so this
// link always resolves.
export const DL_MAC_X64 =
  "https://amharic-captions-bot.amhcaps.workers.dev/dl/amharic-captions-mac-x64.zip";

// Lite builds (~110-180 MB): same installer; the Amharic model (~612 MB) is
// downloaded once from inside the panel, resumably. These are the default
// download buttons; the full packages above are for offline / USB installs.
// Needs a release that carries the -lite assets (v1.7.1+): publish the release
// before deploying these links.
export const DL_WIN_LITE =
  "https://amharic-captions-bot.amhcaps.workers.dev/dl/amharic-captions-win-x64-lite.zip";
export const DL_MAC_ARM_LITE =
  "https://amharic-captions-bot.amhcaps.workers.dev/dl/amharic-captions-mac-arm64-lite.zip";
export const DL_MAC_X64_LITE =
  "https://amharic-captions-bot.amhcaps.workers.dev/dl/amharic-captions-mac-x64-lite.zip";

// Legal documents carry a FIXED effective date and version. (It used to be
// new Date() at build time, so the "effective" date silently moved on every
// deploy.) Bump both whenever the EULA / privacy / refund text changes.
export const LEGAL_EFFECTIVE = "2026-12-25";
export const LEGAL_VERSION = "2.0";

// localStorage key for the visitor's site language (components/LangToggle.jsx).
export const LANG_KEY = "amh-site-lang";
