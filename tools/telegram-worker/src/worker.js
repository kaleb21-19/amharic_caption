/**
 * Amharic Captions — Telegram sales bot (Cloudflare Worker).
 *
 * Stateless webhook adaptation of tools/telegram/bot.py.
 *   - Telegram pushes updates to / (webhook). Replies via the Bot API.
 *   - State lives in D1 (orders/customers/fsm); screenshots stored in D1 as
 *     base64 BLOBs (R2 intentionally skipped — avoids needing a card).
 *   - HMAC license secret is a Worker secret (env), never served to clients.
 *
 * Deploy: see DEPLOY.md in this folder.
 */

const API = 'https://api.telegram.org/bot';

// ── tiny Telegram API helper (stateless) ────────────────────────────────────
async function tg(token, method, params = {}) {
  let url = `${API}${token}/${method}`;
  const init = { method: 'POST', headers: { 'Content-Type': 'application/json' } };
  if (method === 'sendPhoto') {
    // multipart photo upload — handled separately. photo is either:
    //   - a data URI string "data:image/jpeg;base64,...." (BLOB fetched from D1)
    //   - an existing Telegram file_id
    url = `${API}${token}/sendPhoto`;
    const fd = new FormData();
    if (typeof params.photo === 'string' && params.photo.startsWith('data:')) {
      // legacy base64 blob (kept for back-compat with old rows) — unlikely now
      const comma = params.photo.indexOf(',');
      const b64 = params.photo.slice(comma + 1);
      const bytes = base64ToArrayBuffer(b64);
      fd.append('photo', new Blob([bytes], { type: 'image/jpeg' }), 'proof.jpg');
    } else {
      // modern path: photo is a Telegram file_id — pass straight through
      fd.append('photo', params.photo);
    }
    ['chat_id', 'caption', 'parse_mode'].forEach((k) => {
      if (params[k] != null) fd.append(k, params[k]);
    });
    if (params.reply_markup) fd.append('reply_markup', JSON.stringify(params.reply_markup));
    init.body = fd;
    delete init.headers['Content-Type'];
  } else {
    init.body = JSON.stringify(params);
  }
  const res = await fetch(url, init);
  try {
    return await res.json();
  } catch {
    return { ok: false };
  }
}

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

// ── license key logic (identical to bot.py / keygen.py ─────────────────────
// NOTE: key derivation is async (HMAC via WebCrypto). The key is computed in
// `approve()`; do NOT derive it in a sync context.
async function keyFor(machineId, expiry = '00000000') {
  const mid = String(machineId).trim().toLowerCase();
  if (!((mid.length === 8 || mid.length === 16) && /^[0-9a-f]+$/.test(mid))) throw new Error('Invalid Machine ID');
  if (!isValidExpiry(expiry)) throw new Error('Invalid expiry');
  const sig = await hmacHex(SECRET, `${mid}|${expiry}`);
  const raw = mid + expiry + sig.slice(0, 16);
  return 'AMH-' + raw.match(/.{1,4}/g).join('-');
}

function hmacHex(secret, msg) {
  // WebCrypto HMAC-SHA256, hex output
  const enc = new TextEncoder();
  const keyPromise = crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return keyPromise.then(async (k) => {
    const sig = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
    return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  });
}

// License keys are displayed with a human-readable prefix and dashes, while
// D1 historically stored that formatted form. Compare one canonical body so
// `AMH-...`, spaced, dashless, and mixed-case pastes cannot select a different
// cache entry or miss the customer row.
function canonicalLicenseKey(value) {
  return String(value || '').trim().replace(/^amh/i, '').replace(/[\s-]+/g, '').toLowerCase();
}

function isValidMid(value) {
  return /^(?:[0-9a-f]{8}|[0-9a-f]{16})$/.test(String(value || '').trim().toLowerCase());
}

function isValidExpiry(value) {
  const exp = String(value || '');
  if (!/^\d{8}$/.test(exp)) return false;
  if (exp === '00000000') return true;
  const y = Number(exp.slice(0, 4));
  const m = Number(exp.slice(4, 6));
  const d = Number(exp.slice(6, 8));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// ── signed install lease (verify side: panel/js/core.js verifyLicenseToken) ─
// The panel ships only LICENSE_TOKEN_PUBKEY_PEM — the public half of the key
// below — so a stored localStorage license can be verified LOCALLY, and a
// hand-written {valid:true} cannot unlock the panel. The private half lives only
// in this worker: env secret AMH_LICENSE_SIGNING_KEY (PKCS8 PEM). The signing
// secret is required for successful validation; a missing or invalid key makes
// the endpoint fail closed rather than returning a boolean-only success.
async function signLease(machineId, expiry) {
  const mid = String(machineId).trim().toLowerCase();
  const exp = String(expiry || '00000000');
  const der = pemToDer(SIGN_KEY);
  if (!der) throw new Error('AMH_LICENSE_SIGNING_KEY not set');
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const msg = new TextEncoder().encode(mid + '|' + exp);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, msg));
  const sigHex = [...raw].map((b) => b.toString(16).padStart(2, '0')).join('');
  return 'v1.' + mid + exp + '.' + sigHex; // matches licenseTokenParse() in core.js
}

// A signed "trial ticket" for ONE free caption: the transcription engine
// refuses to run without either a license lease or this (1.10.3+), so the
// engine can no longer be started directly, or from an edited panel, to get
// captions for free. Bound to the computer and the run, valid for 2 hours.
// Message "trial|<mid>|<run_id>|<until unix seconds>" — the "trial|" prefix
// keeps it from ever passing as a lease (those sign "<mid>|<expiry>").
const TICKET_SECONDS = 2 * 60 * 60;
async function signTicket(machineId, runId) {
  const mid = String(machineId).trim().toLowerCase();
  const until = Math.floor(Date.now() / 1000) + TICKET_SECONDS;
  const der = pemToDer(SIGN_KEY);
  if (!der) throw new Error('AMH_LICENSE_SIGNING_KEY not set');
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const msg = new TextEncoder().encode('trial|' + mid + '|' + runId + '|' + until);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, msg));
  const sigHex = [...raw].map((b) => b.toString(16).padStart(2, '0')).join('');
  return 't1.' + mid + '.' + runId + '.' + until + '.' + sigHex;
}

// 1.10.7 free minutes: the ticket also says how many seconds of audio the
// engine may transcribe — "trial2|<mid>|<run_id>|<until>|<seconds>" (its own
// prefix, so it can never pass as a 1.10.3 ticket or a lease).
// How far (s) the computer's clock is ahead of ours; null when it did not say.
// A ticket lives TICKET_SECONDS, so a clock up to an hour ahead still works.
const CLOCK_AHEAD_MAX = 60 * 60;
function clockSkew(now) {
  const n = Number(now);
  if (now === undefined || now === null || now === '' || !Number.isFinite(n) || n <= 0) return null;
  return Math.round(n - Date.now() / 1000);
}
async function signTicket2(machineId, runId, seconds) {
  const mid = String(machineId).trim().toLowerCase();
  const until = Math.floor(Date.now() / 1000) + TICKET_SECONDS;
  const secs = Math.max(1, Math.floor(seconds));
  const der = pemToDer(SIGN_KEY);
  if (!der) throw new Error('AMH_LICENSE_SIGNING_KEY not set');
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const msg = new TextEncoder().encode('trial2|' + mid + '|' + runId + '|' + until + '|' + secs);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, msg));
  const sigHex = [...raw].map((b) => b.toString(16).padStart(2, '0')).join('');
  return 't2.' + mid + '.' + runId + '.' + until + '.' + secs + '.' + sigHex;
}

// 1.80 one-tap update: the program installs a release's update package only
// when this signature over "update|<version>|<target>|<sha256>|<size>" checks
// out with the public key it already ships (the license key pair). The
// package's SHA-256 comes from the release's own .sha256 asset.
const UPDATE_TARGETS = ['win-x64', 'mac-arm64', 'mac-x64'];
const UPDATE_URL_PREFIX = 'https://github.com/kaleb21-19/amharic_caption/releases/download/';
async function signUpdate(version, target, sha256, size) {
  const der = pemToDer(SIGN_KEY);
  if (!der) throw new Error('AMH_LICENSE_SIGNING_KEY not set');
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const msg = new TextEncoder().encode('update|' + version + '|' + target + '|' + sha256 + '|' + size);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, msg));
  return [...raw].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function releaseUpdates(rel, version) {
  const assets = Array.isArray(rel && rel.assets) ? rel.assets : [];
  const out = {};
  for (const t of UPDATE_TARGETS) {
    const name = 'amharic-captions-update-' + t + '.zip';
    const zip = assets.find((a) => a && a.name === name);
    const sum = assets.find((a) => a && a.name === name + '.sha256');
    if (!zip || !sum || !Number.isInteger(zip.size) || zip.size <= 0) continue;
    const url = String(zip.browser_download_url || '');
    const sumUrl = String(sum.browser_download_url || '');
    if (!url.startsWith(UPDATE_URL_PREFIX) || !sumUrl.startsWith(UPDATE_URL_PREFIX)) continue;
    try {
      const res = await fetch(sumUrl, { headers: { 'User-Agent': 'amharic-captions-worker' } });
      if (!res.ok) continue;
      const m = /\b([0-9a-f]{64})\b/.exec(String(await res.text()).toLowerCase());
      if (!m) continue;
      out[t] = {
        url, fast_url: FAST_BASE + '/dl/v' + version + '/' + name,
        sha256: m[1], size: zip.size, sig: await signUpdate(version, t, m[1], zip.size),
      };
    } catch (e) {
      log('warn', 'update_package_failed', { t, err: String((e && e.message) || e) });
    }
  }
  return Object.keys(out).length ? out : null;
}

// ── fast downloads (1.80.1) ────────────────────────────────────────────────
// Measured from an Ethiopian connection (2026-10-28): GitHub release files
// 13 KB/s (the 110 MB zip ≈ 2.5 h), Hugging Face 294 KB/s, Cloudflare
// 3,270 KB/s. So every download goes through this Worker: /dl/<release file>
// (latest release, or /dl/v1.2.3/<file>) and /dl/model/<model file> fetch
// from GitHub / Hugging Face inside Cloudflare's network and stream it on,
// with Range (a dropped connection continues). Only our own release files and
// the model's files — never an open proxy. The program still checks every
// file's SHA-256 (and the signed update hash), so nothing here can alter them.
const DL_RELEASE_RE = /^amharic-captions-(?:update-)?(?:win-x64|mac-arm64|mac-x64)(?:-lite)?\.zip(?:\.sha256)?$/;
const DL_MODEL_FILES = new Set(['config.json', 'lm_head_b.npy', 'lm_head_w.npy', 'mel_filters.npy', 'model.bin', 'model_meta.json', 'preprocessor_config.json', 'vocab.json', 'vocabulary.json', 'window.npy']);
const DL_MODEL_ORIGIN = 'https://huggingface.co/kal11/amharic-captions-model/resolve/main/';
const DL_RELEASE_ORIGIN = 'https://github.com/kaleb21-19/amharic_caption/releases/';
const FAST_BASE = 'https://amharic-captions-bot.amhcaps.workers.dev';
function dlSource(pathname) {
  let m = /^\/dl\/model\/([A-Za-z0-9_.-]{1,64})$/.exec(pathname);
  if (m) return DL_MODEL_FILES.has(m[1]) ? { url: DL_MODEL_ORIGIN + m[1], name: m[1] } : null;
  m = /^\/dl\/(?:(v\d{1,4}\.\d{1,4}\.\d{1,4})\/)?([A-Za-z0-9_.-]{1,80})$/.exec(pathname);
  if (m && DL_RELEASE_RE.test(m[2])) {
    return { url: DL_RELEASE_ORIGIN + (m[1] ? 'download/' + m[1] + '/' : 'latest/download/') + m[2], name: m[2] };
  }
  return null;
}
async function serveDownload(request, src) {
  const headers = { 'User-Agent': 'amharic-captions-worker' };
  const range = request.headers.get('Range') || '';
  if (/^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  let up;
  try {
    up = await fetch(src.url, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers, redirect: 'follow' });
  } catch (e) {
    return new Response('download source unreachable', { status: 502 });
  }
  if (up.status === 416) return new Response(null, { status: 416, headers: { 'Content-Range': up.headers.get('Content-Range') || '' } });
  if (!(up.status === 200 || up.status === 206)) return new Response('not found', { status: up.status === 404 ? 404 : 502 });
  const out = new Headers();
  for (const k of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified']) {
    const v = up.headers.get(k);
    if (v) out.set(k, v);
  }
  out.set('Accept-Ranges', 'bytes');
  out.set('Content-Type', 'application/octet-stream');
  out.set('Content-Disposition', 'attachment; filename="' + src.name + '"');
  out.set('Cache-Control', 'public, max-age=300');
  return new Response(request.method === 'HEAD' ? null : up.body, { status: up.status, headers: out });
}

// ── 📥 the program as a Telegram file (owner's idea, 2026-10-28) ───────────
// GitHub is slow from Ethiopia and the internet was slow that week; Telegram is
// fast, used every day, often on a cheap Telegram data package, and it resumes
// a broken download by itself. The owner sends the release zip to the bot once
// (admin only, file name amharic-captions-<target>[-lite].zip); the bot keeps
// its file_id and sends that file to anyone who taps 📥 — any size, nothing
// uploaded again. One-tap updates keep an older zip up to date, so a new
// upload is only needed when the installer itself changes.
const TG_DL_RE = /^amharic-captions-(win-x64|mac-arm64|mac-x64)(-lite)?\.zip$/i;
const TG_DL_TARGETS = [['win-x64', '🪟 Windows'], ['mac-arm64', '🍎 Mac (M1 / M2 / M3)'], ['mac-x64', '🍎 Mac (Intel)']];
const tgDlKey = (t) => 'tgfile_' + t.replace('-', '_');
async function tgDlFiles() {
  const s = await getSettings();
  const out = {};
  for (const [t] of TG_DL_TARGETS) {
    try {
      const v = JSON.parse(s[tgDlKey(t)] || 'null');
      if (v && typeof v.file_id === 'string' && v.file_id) out[t] = v;
    } catch (e) { /* not set */ }
  }
  return out;
}
async function saveTgDlFile(chatId, uid, doc) {
  const m = TG_DL_RE.exec(String(doc.file_name || ''));
  if (!m) return false;
  const t = m[1].toLowerCase();
  let ver = '';
  try { const lr = await latestRelease(); ver = (lr && lr.version) || ''; } catch (e) {}
  const v = { file_id: doc.file_id, name: doc.file_name, size: doc.file_size || 0, lite: !!m[2], at: new Date().toISOString().slice(0, 10), version: ver };
  await setSetting(tgDlKey(t), JSON.stringify(v));
  await audit(uid, 'tg_download_file', t + ' ' + v.name);
  const mb = v.size ? ' · ' + Math.round(v.size / 1048576) + ' MB' : '';
  const annKb = (await versionReadyToAnnounce(ver))
    ? [[{ text: `📣 Tell the group about v${ver}`, callback_data: 'admin:ann:' + ver }]] : undefined;
  await sendText(chatId,
    `✅ <b>Saved as the ${esc(TG_DL_TARGETS.find((x) => x[0] === t)[1])} download</b> (${esc(v.name)}${mb}).\n\n` +
    'Customers get it with 📥 <b>Download in Telegram</b> in the bot menu, or the link ' +
    `<code>${BOT_LINK}?start=dl</code> (also on the website).` +
    (v.lite ? '\n\n<i>Lite: the Amharic model (612 MB) downloads on first use. The full zip includes it.</i>' : ''), annKb);
  return true;
}
// 2026-11-29: the Telegram download was the 14 Nov upload (1.94.8) while the
// releases went on - new users started two weeks behind. Once a day: when a
// newer release than the Telegram file exists, the owner is told ONCE per
// release which files to send again.
async function remindTgDownload() {
  try {
    const files = await tgDlFiles();
    const ts = Object.keys(files);
    if (!ts.length) return;
    const lr = await latestRelease();
    const latest = lr && lr.version;
    if (!latest) return;
    const s = await getSettings();
    if (s.tg_dl_reminded === latest) return;
    const vnum = (x) => String(x || '0').split('.').map((n) => Number(n) || 0);
    const older = (a, b) => { const x = vnum(a), y = vnum(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); } return false; };
    const stale = ts.filter((t) => !files[t].version || older(files[t].version, latest));
    if (!stale.length) return;
    await setSetting('tg_dl_reminded', latest);
    const lines = stale.map((t) => `• ${esc(TG_DL_TARGETS.find((x) => x[0] === t)[1])}: ${files[t].version ? 'v' + esc(files[t].version) : 'uploaded ' + esc(files[t].at || '?')} → send <code>amharic-captions-${t}.zip</code> of v${esc(latest)}`);
    for (const adm of adminUids()) {
      await sendText(adm,
        `📥 <b>The Telegram download is older than v${esc(latest)}</b>\n\n` + lines.join('\n') +
        '\n\n<i>New users who download in Telegram start on the old version. Send the new zip(s) from the GitHub release to this chat — the bot replaces the file.</i>');
    }
  } catch (e) { log('warn', 'tg_dl_reminder_failed', { err: String((e && e.message) || e) }); }
}
async function showTgDownload(chatId, messageId) {
  const files = await tgDlFiles();
  const kb = TG_DL_TARGETS.filter(([t]) => files[t]).map(([t, label]) => [{
    text: label + (files[t].size ? ' · ' + Math.round(files[t].size / 1048576) + ' MB' : ''), callback_data: 'dl:' + t,
  }]);
  const text = kb.length
    ? '📥 <b>ፕሮግራሙን በቴሌግራም ያውርዱ</b>\nኮምፒውተርዎን ይምረጡ — ፋይሉ እዚሁ ይመጣል።\n<i>Choose your computer — the file comes right here in Telegram.</i>'
    : '📥 ፋይሉ ለጊዜው በቴሌግራም የለም — ከዌብሳይቱ ያውርዱ።\n<i>The file is not in Telegram yet — download it from the website.</i>';
  // the file is here: nothing else to read; no file yet: the website
  kb.push(...(kb.length ? [] : [[INSTALL_BTN]]), [MENU_BTN]);
  const r = messageId ? await editText(chatId, messageId, text, kb) : null;
  if (!r || !r.ok) await sendText(chatId, text, kb);
}
function tgDlCaption(t, f) {
  const win = t === 'win-x64';
  // The owner: customers did not know where the program is after installing.
  // The desktop icon is "Amharic Captions Studio" (1.94.79; it was "Make Amharic Captions").
  return (
    `📦 <b>አማርኛ ካፕሽን ፕሮ — ${win ? 'Windows' : 'Mac'}</b>\n\n` +
    '<b>①</b> ፋይሉን ይጫኑ — ይወርዳል\n' +
    (win
      ? '<b>②</b> ፋይሉ ላይ Right-click → <b>Extract All</b>\n<b>③</b> በተከፈተው አቃፊ <b>Install.cmd</b> ን ሁለቴ ይጫኑ\n'
      : '<b>②</b> ዚፑን ሁለቴ ይጫኑ — አቃፊ ይከፈታል\n<b>③</b> <b>Install.command</b> ላይ Right-click → <b>Open</b>\n') +
    '<b>④</b> ተጠናቋል! 🎉\n\n' +
    '💻 <b>ዴስክቶፕዎ ላይ «Amharic Captions Studio» የሚል አዶ ይታያል — ሁለቴ ይጫኑት።</b>\n' +
    '🎬 Premiere / After Effects፦ Window → Extensions → Amharic Captions\n\n' +
    (f.lite ? '🧠 የአማርኛ ሞዴሉ በመጀመሪያው አጠቃቀም አንድ ጊዜ ይወርዳል።\n' : '🧠 ሁሉም ተካትቷል — ሞዴሉን ማውረድ አያስፈልግም።\n') +
    '🔄 ማሻሻያ በፕሮግራሙ ውስጥ በአንድ ንክኪ።\n\n' +
    `<i>${win ? 'Extract All → Install.cmd' : 'Open the zip → Install.command'}, then double-click <b>Amharic Captions Studio</b> on your desktop.</i>`
  );
}
async function sendTgDownload(chatId, uid, t) {
  const files = await tgDlFiles();
  const f = files[t];
  if (!f) { await showTgDownload(chatId, null); return; }
  const r = await safeSend(tg(TOKEN, 'sendDocument', {
    chat_id: chatId, document: f.file_id, caption: tgDlCaption(t, f), parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[SUPPORT_BTN]] },
  }));
  if (!r || !r.ok) {
    log('error', 'tg_download_send_failed', { t, err: String((r && r.description) || '') });
    await sendText(chatId, '⚠️ ፋይሉን መላክ አልተቻለም — ከዌብሳይቱ ያውርዱ።\n<i>Could not send the file — please download it from the website.</i>', [[INSTALL_BTN], [SUPPORT_BTN]]);
    return;
  }
  try { await addFunnel(String(uid), 'tg_download'); } catch (e) {}
}

async function licenseServicesReady() {
  if (!SECRET || !SIGN_KEY) return false;
  try {
    // Exercise both cryptographic services before an approval changes order
    // state. This catches a missing HMAC secret or malformed signing PEM.
    await keyFor('00000000', '00000000');
    await signLease('00000000', '00000000');
    return true;
  } catch (e) {
    log('error', 'license_service_preflight_failed', { err: String(e && e.message || e) });
    return false;
  }
}

function pemToDer(pem) {
  const b64 = String(pem || '')
    .replace(/-----BEGIN [\s\S]*?-----/g, '')
    .replace(/-----END [\s\S]*?-----/g, '')
    .replace(/\s+/g, '');
  return b64 ? base64ToArrayBuffer(b64) : null;
}

// Since generateKey must be sync in places but WebCrypto is async, we cache.
// For simplicity we compute keys lazily with an await in approve (async anyway).
let SECRET = '';
// Previous HMAC secret, accepted at VALIDATION only — never used to mint.
// Without it, one `wrangler secret put AMH_SECRET` silently invalidates every
// key ever issued: the signature check runs before the database lookup, so
// every existing customer gets "Key not recognized" with nothing in the logs
// tying it to the rotation. Set AMH_SECRET_PREV to the old value when
// rotating, leave it for a release or two, then clear it.
let SECRET_PREV = '';
let TOKEN = '';
let ADMIN_ID = ''; // may be comma-separated (multi-admin)
let ADMIN_PIN = '';
let GROUP_ID = '';
let PRICE = 'ETB 2,500'; // display string
let PRICE_ETB = 2500;    // numeric (source of truth for revenue/orders)
let ACCT_NAME = 'KALEB TEGEGEN';
let PAY_ACCOUNTS = 'CBE 1000504159977 · Abyssinia 402393939 · Zemen 1031111343277015';

// Render the accounts one per line with each NUMBER in <code>. Telegram makes
// <code> tap-to-copy on mobile, and copying one account number into a banking
// app is the single most error-prone action in the whole sale. As a run-on
// bold string ("CBE 100… · Abyssinia 402… · Zemen 103…") it wrapped across
// two or three lines on a phone and the buyer had to hand-select a substring.
function accountLines() {
  return String(PAY_ACCOUNTS)
    .split('·')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^(.*?)\s+([0-9][0-9\s-]*)$/.exec(part);
      return m ? `🏦 <b>${m[1].trim()}</b> · <code>${m[2].replace(/[\s-]/g, '')}</code>`
               : `🏦 <code>${part}</code>`;
    })
    .join('\n');
}
let ALLOWED_ORIGIN = ''; // comma-separated CORS allow-list ('' => * open)
const SUPPORT_URL = 'https://t.me/AmharicCaptionPro';
const SITE_URL = 'https://amhariccaption.com';   // what people see (2026-12-23: the company domain)
// /api/latest keeps the old address: installed panels (main.js UPDATE_SITE)
// only trust it and would swap any other site for their own download link.
const APP_SITE_URL = 'https://amharic-caption-pro.vercel.app';
let WEBHOOK_SECRET = '';
let API_KEY = ''; // Optional deployment-level gate; never a license security boundary.
let API_KEY_REQUIRED = false;
let SIGN_KEY = ''; // PKCS8 PEM (ECDSA P-256) for signing install leases. Required for activation.
let CACHE = null; // optional KV namespace (AMH_KV). Absent => graceful fallback.
let BLOCK_SHARED = false;  // when '1', /api/validate refuses a key seen from too many IPs
let SHARE_ALERT_HOSTS = 2; // different computers per key (30 days) before the owner is told
let SHARE_HOSTS = 3;       // ... before AMH_BLOCK_SHARED=1 refuses it
let FRESH_MID_LIMIT = 5;   // max new (never-before-seen) mids per IP/day before trial use saturates
// Invite link for the support group. Configurable so the link can be rotated or
// swapped without a code change; this is the same link the Support button has
// always used.
let SUPPORT_INVITE = 'https://t.me/+L-bMfmIRyEo3MDg0';
// Optional public channel that mirrors every job card (AMH_JOBS_CHANNEL,
// '@name' or -100… id; the bot must be an admin there). Channels are easy to
// find and forward, so they grow faster than a group; every card links back.
let JOBS_PUBLIC = '';
// Public username of the support group (AMH_GROUP_USERNAME, no @).
let GROUP_USERNAME = '';

// ── config / env ────────────────────────────────────────────────────────────
function initEnv(env) {
  TOKEN = env.AMH_TG_TOKEN || '';
  // Fail-safe: never fall back to a hardcoded admin. Without AMH_ADMIN_ID
  // nobody is admin (approve/reject/broadcast all refuse), which is better than
  // silently granting an arbitrary Telegram user admin rights by default.
  ADMIN_ID = (env.AMH_ADMIN_ID || '').toString();
  if (!ADMIN_ID) log('warn', 'admin_id_missing', { hint: 'set AMH_ADMIN_ID (comma-separated chat ids) via wrangler secret put' });
  GROUP_ID = env.AMH_GROUP_ID || '';
  GROUP_TOPICS = parseGroupTopics(env.AMH_GROUP_TOPICS);
  SUPPORT_GROUP = String(env.AMH_SUPPORT_GROUP || '');
  JOBS_PUBLIC = String(env.AMH_JOBS_CHANNEL || '').trim();
  GROUP_USERNAME = String(env.AMH_GROUP_USERNAME || '').trim().replace(/^@/, '').replace(/[^A-Za-z0-9_]/g, '');
  SUPPORT_INVITE = String(env.AMH_SUPPORT_INVITE || SUPPORT_INVITE);
  JOB_CHANNELS = String(env.AMH_JOB_CHANNELS || '').split(',')
    .map((c) => c.trim().replace(/^@/, '')).filter((c) => /^[A-Za-z0-9_]{4,40}$/.test(c));
  PRICE = env.AMH_PRICE || 'ETB 2,500';
  ACCT_NAME = env.AMH_ACCT_NAME || ACCT_NAME;
  PAY_ACCOUNTS = env.AMH_PAY_ACCOUNTS || PAY_ACCOUNTS;
  SECRET = env.AMH_SECRET || '';
  SECRET_PREV = env.AMH_SECRET_PREV || '';
  WEBHOOK_SECRET = env.AMH_WEBHOOK_SECRET || '';
  // Optional step-up PIN for money / broadcast / export actions (see "admin
  // security" below). Unset = those actions work without it (dashboard warns).
  ADMIN_PIN = String(env.AMH_ADMIN_PIN || '').trim();
  API_KEY = env.AMH_API_KEY || '';
  // The client cannot keep a secret: a desktop panel is public code. API-key
  // enforcement is therefore opt-in infrastructure gating, not the auth model.
  API_KEY_REQUIRED = String(env.AMH_REQUIRE_API_KEY || '') === '1';
  SIGN_KEY = env.AMH_LICENSE_SIGNING_KEY || '';
  ALLOWED_ORIGIN = env.AMH_ALLOWED_ORIGIN || '';
  PLAN_RULES_FROM = env.AMH_PLAN_RULES_FROM || '2026-12-12';
  PRICE_ETB = parseInt(env.AMH_PRICE_ETB, 10) || parseInt(PRICE.replace(/[^\d]/g, ''), 10) || 2500;
  BLOCK_SHARED = String(env.AMH_BLOCK_SHARED || '').toLowerCase() === '1';
  SHARE_ALERT_HOSTS = parseInt(env.AMH_SHARE_ALERT_HOSTS, 10) || 2;
  SHARE_HOSTS = parseInt(env.AMH_SHARE_HOSTS, 10) || 3;
  FRESH_MID_LIMIT = parseInt(env.AMH_FRESH_MID_DAY, 10) || 5;
  CACHE = env.AMH_KV || null;
  SETTINGS_CACHE = null;   // owner settings are re-read on every request
  globalThis.DB = env.DB;
}

// ── tiny shared helpers (KV cache, rate-limit marker, throttle) ─────────────
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function kvGet(key) {
  try {
    return CACHE ? await CACHE.get(key) : null;
  } catch (e) {
    log('error', 'kv_get_failed', { message: String((e && e.message) || e) });
    return null;
  }
}
async function kvPut(key, val, ttl) {
  try {
    if (!CACHE) return false;
    const options = {};
    if (ttl !== undefined && ttl !== null) {
      const seconds = Number(ttl);
      if (!Number.isFinite(seconds) || seconds < 60) {
        log('error', 'kv_ttl_invalid', { seconds: String(ttl) });
        return false;
      }
      options.expirationTtl = Math.floor(seconds);
    }
    await CACHE.put(key, String(val), options);
    return true;
  } catch (e) {
    // KV failures must be visible. Silently swallowing them previously made
    // rate-limit writes look successful while no marker was stored.
    log('error', 'kv_put_failed', { message: String((e && e.message) || e) });
    return false;
  }
}
async function kvDel(key) {
  try {
    if (!CACHE) return false;
    await CACHE.delete(key);
    return true;
  } catch (e) {
    log('error', 'kv_delete_failed', { message: String((e && e.message) || e) });
    return false;
  }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ── structured logging (single JSON line per event → wrangler tail / dashboard)
function log(level, event, payload = {}) {
  console.log(JSON.stringify({ level, event, ts: new Date().toISOString(), ...payload }));
}

// ── multi-admin support: AMH_ADMIN_ID may be "111,222"
function adminUids() {
  return (ADMIN_ID || '').split(',').map((s) => String(s).trim()).filter(Boolean);
}
function isAdmin(uid) {
  return adminUids().includes(String(uid));
}

// ── admin security: audit log + step-up PIN ─────────────────────────────────
// The whole shop is controlled from the owner's Telegram account. If that
// account is taken over (SIM swap, a stolen session on another device), the
// attacker must not be able to broadcast a fake bank account to every
// customer, redirect partner payouts, mark money as paid, or export every
// license key. Those actions need a PIN that lives only in the owner's head
// (Worker secret AMH_ADMIN_PIN): /unlock PIN opens them for 12 hours on that
// account; 5 wrong PINs lock it for an hour and alert every admin.
const UNLOCK_HOURS = 12;
const PIN_MAX_FAILS = 5;

async function audit(adminUid, action, detail = '') {
  try {
    await DB.prepare('INSERT INTO admin_audit (admin_uid, action, detail) VALUES (?, ?, ?)')
      .bind(String(adminUid || ''), String(action), String(detail).slice(0, 300)).run();
  } catch (e) { /* migration 0020 not applied: never block the action */ }
}

async function adminUnlocked(uid) {
  if (!ADMIN_PIN) return true;
  return !!(await kvGet('adminunlock:' + uid));
}

// true = go ahead. Otherwise tells the admin how to unlock and returns false.
async function requireUnlock(uid, chatId, cbId, what) {
  if (await adminUnlocked(uid)) return true;
  if (cbId) await answerCb(cbId, '🔒 PIN needed — send /unlock PIN');
  await sendText(chatId,
    `🔒 <b>${esc(what)}</b> needs your admin PIN.\n\n` +
    `Send <code>/unlock YOUR-PIN</code> — it stays unlocked for ${UNLOCK_HOURS} hours on this account ` +
    '(the PIN message is deleted right away). Then tap again.\n\n' +
    '<i>This protects the shop if someone ever gets into your Telegram.</i>');
  await audit(uid, 'blocked_locked', what);
  return false;
}

async function handleUnlock(uid, chatId, messageId, pin) {
  // Never leave the PIN sitting in the chat history.
  if (messageId) await safeSend(tg(TOKEN, 'deleteMessage', { chat_id: chatId, message_id: messageId }));
  if (!ADMIN_PIN) {
    await sendText(chatId, 'ℹ️ No admin PIN is set, so nothing is locked. Set one: <code>npx wrangler secret put AMH_ADMIN_PIN</code>');
    return;
  }
  if (await kvGet('pinlock:' + uid)) {
    await sendText(chatId, '⛔ Too many wrong PINs — locked for an hour. Try again later.');
    return;
  }
  if (safeEqual(String(pin || '').trim(), ADMIN_PIN)) {
    await kvPut('adminunlock:' + uid, '1', UNLOCK_HOURS * 3600);
    await kvDel('pinfail:' + uid);
    await audit(uid, 'unlock', 'ok');
    await sendText(chatId, `🔓 Unlocked for ${UNLOCK_HOURS} hours. <i>/lock locks again now.</i>`,
      [[{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
    return;
  }
  const fails = (parseInt((await kvGet('pinfail:' + uid)) || '0', 10) || 0) + 1;
  await kvPut('pinfail:' + uid, String(fails), 3600);
  await audit(uid, 'unlock_failed', `attempt ${fails}`);
  if (fails >= PIN_MAX_FAILS) {
    await kvPut('pinlock:' + uid, '1', 3600);
    for (const adm of adminUids()) {
      await sendText(adm,
        `🚨 <b>${PIN_MAX_FAILS} wrong admin PINs</b> on account <code>${esc(uid)}</code> — PIN locked for 1 hour.\n` +
        '<i>If this was not you, someone may be in your Telegram: Settings → Devices → terminate other sessions, and turn on Two-Step Verification.</i>');
    }
    return;
  }
  await sendText(chatId, `❌ Wrong PIN (${fails}/${PIN_MAX_FAILS}).`);
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// A Telegram message's own formatting (bold, italic, links… as "entities") →
// Bot API HTML, with every other character escaped. Offsets are UTF-16 code
// units, the same as JavaScript string indexes.
const ENTITY_TAGS = {
  bold: ['<b>', '</b>'], italic: ['<i>', '</i>'], underline: ['<u>', '</u>'],
  strikethrough: ['<s>', '</s>'], spoiler: ['<tg-spoiler>', '</tg-spoiler>'],
  code: ['<code>', '</code>'], pre: ['<pre>', '</pre>'], blockquote: ['<blockquote>', '</blockquote>'],
};
function entitiesToHtml(text, entities) {
  text = String(text || '');
  const opens = {};
  const closes = {};
  for (const e of entities || []) {
    let tags = ENTITY_TAGS[e.type];
    if (e.type === 'text_link' && /^https?:\/\//i.test(String(e.url || ''))) {
      tags = [`<a href="${esc(e.url).replace(/"/g, '&quot;')}">`, '</a>'];
    }
    if (!tags || !(e.length > 0)) continue;
    (opens[e.offset] = opens[e.offset] || []).push({ tag: tags[0], len: e.length });
    (closes[e.offset + e.length] = closes[e.offset + e.length] || []).unshift({ tag: tags[1], len: e.length });
  }
  let out = '';
  for (let i = 0; i <= text.length; i++) {
    // Inner (shorter) entities close first; outer (longer) ones open first.
    if (closes[i]) out += closes[i].sort((a, b) => a.len - b.len).map((x) => x.tag).join('');
    if (opens[i]) out += opens[i].sort((a, b) => b.len - a.len).map((x) => x.tag).join('');
    if (i < text.length) out += esc(text[i]);
  }
  return out;
}

// ── menu text (port from bot.py) ────────────────────────────────────────────
async function heroText(first = '', offer = null) {
  const name = first ? `${esc(first)}, ` : '';
  const invited = offer && offer.discount > 0
    ? `\n\n🎁 <b>በጓደኛዎ ግብዣ</b> የ1 ዓመት ፈቃድ <b>ETB ${money(offer.price)}</b> ብቻ (<s>${PRICE}</s>)።\n` +
      `<i>Invited by a friend: the 1-year license is ETB ${money(offer.price)} instead of ${PRICE}.</i>`
    : '';
  const t = trialTerms(await getSettings());
  return (
    `👋 ${name}<b>እንኳን ወደ አማርኛ ካፕሽን ፕሮ በደህና መጡ</b>\n` +
    '<i>Welcome to Amharic Captions Pro</i>\n\n' +
    'የአማርኛ ንግግርን በራሱ ወደ ካፕሽን ይቀይራል — Premiere፣ After Effects፣ CapCut፣ DaVinci።\n' +
    '<i>Spoken Amharic turned into timed captions, on your own computer.</i>\n\n' +
    (t.on ? `🎁 <b>${t.minutes} ደቂቃ በነጻ</b> — ክፍያ አያስፈልግም · <i>Try ${t.minutes} minutes free, no payment</i>\n\n` : '\n') +
    '📱 ዋጋ፣ ስታይሎች፣ ስጦታ እና ፈቃድዎ — <b>አፑን ይክፈቱ</b>።\n<i>Prices, styles, gifts and your license: open the app.</i>' + invited
  );
}
// One button per row on purpose: Amharic labels are longer than their English
// equivalents, and two per row truncates them with an ellipsis on a phone.
// `invite` adds the referral button (programme ON and the user is a buyer).
const FAQ_BTN = { text: '❓ ጥያቄዎች · Questions', callback_data: 'faq:home' };
const heroKeyboard = (invite = false) => [
  [{ text: '📥 ፕሮግራሙን በቴሌግራም ያውርዱ · Download in Telegram', callback_data: 'dl:menu' }],
  [{ text: '💳 ፈቃድ ይግዙ · Buy a license', callback_data: 'menu:pay' }],
  [FAQ_BTN],
  [{ text: '🔑 ቁልፌ · My Key', callback_data: 'menu:mykey' }],
  ...(invite ? [[{ text: '🎁 ጓደኛ ይጋብዙ · Invite friends', callback_data: 'ref:invite' }]] : []),
  [{ text: '🎁 በስጦታ ይስጡ · Give as a gift', callback_data: 'gift:start' }],
  [{ text: '🎬 ቪዲዮዎን ያጋሩ · Share your video', callback_data: 'share:start' }],
  [{ text: '💬 ድጋፍ · Support', url: SUPPORT_URL }],
];

// The shop owner's /start opens the same dashboard as /admin (adminPanel):
// one admin home, with every button, instead of a shorter greeting screen.

// Amharic first, English under it. This is the screen where someone parts with
// ETB 2,500, and it was English-only — the panel and the website both speak
// Amharic, but the one moment that involves their money did not.
// ── plans: 1 month · 3 months · 1 year (2 months until 2026-12; Forever until 2026-11-27) ──
// The main offer (ETB 2,500, partner/referral discounts below). 1 and 3 months give a cheap first step; their key ends N days
// after approval (a renewal adds to the current end). Forever after a timed
// plan: see upgradePrice (14 days). Partners earn a smaller reward on the short plans.
const PLANS = {
  m1: { days: 30, etb: 500, reward: 100, discount: 50, am: '1 ወር', en: '1 month' },
  // not offered since 2026-12 (3 months took its place): kept for the licenses
  // and orders already made, and for /setplan
  m2: { days: 60, etb: 900, reward: 150, discount: 0, am: '2 ወር', en: '2 months', old: true },
  m3: { days: 90, etb: 1200, reward: 200, discount: 100, am: '3 ወር', en: '3 months' },
};
// `discount` / `reward`: what a partner's (or inviter's) link gives on that
// plan - never more than the terms agreed with that partner for the year, so a
// partner set to "no discount" gives none on the months either.
function planOffer(offer, plan) {
  const p = PLANS[plan];
  if (!offer || !p) return offer;
  const discount = Math.min(p.discount, Math.max(offer.discount || 0, 0));
  return Object.assign({}, offer, { discount, reward: Math.min(p.reward, Math.max(offer.reward || 0, 0)), price: p.etb - discount });
}
// Yearly (owner, 2026-11-27): the main plan is 1 year for ETB 2,500 (the
// referral / partner discounts and the "what you paid for months is deducted"
// upgrade apply to it, as they did to Forever). 'forever' stays ONLY for
// orders booked before the switch (they keep forever, like every Forever key
// already sold: expiry 00000000 is never touched).
const MAIN = 'y1';
let PLAN_RULES_FROM = '2026-12-12';   // AMH_PLAN_RULES_FROM overrides it
const MAIN_DAYS = 365;
const planLabel = (p) => (PLANS[p] ? `${PLANS[p].am} / ${PLANS[p].en}` : p === 'forever' ? 'ለዘለቄታው / Forever' : '1 ዓመት / 1 year');
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const ymdDash = (e) => `${String(e).slice(0, 4)}-${String(e).slice(4, 6)}-${String(e).slice(6, 8)}`;
function todayEatDate() {
  const d = new Date(Date.now() + 3 * 3600 * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
const parseYmd = (e) => new Date(Date.UTC(+String(e).slice(0, 4), +String(e).slice(4, 6) - 1, +String(e).slice(6, 8)));
// End of a timed license (the key stops working ON that date): `days` from
// today, or from the current end if that is still ahead (renewal).
function planExpiry(days, currentExpiry) {
  let start = todayEatDate();
  const cur = String(currentExpiry || '');
  if (/^\d{8}$/.test(cur) && cur !== '00000000') {
    const c = parseYmd(cur);
    if (c > start) start = c;
  }
  return ymd(new Date(start.getTime() + days * 86400000));
}
// The last day a key with this expiry works.
const lastDay = (e) => ymdDash(ymd(new Date(parseYmd(e).getTime() - 86400000)));
async function currentLicense(mid) {
  if (!mid) return null;
  try { return await DB.prepare('SELECT key, expiry, revoked, uid FROM customers WHERE machine_id = ?').bind(mid).first(); }
  catch (e) { return null; }
}
const isTimedLicense = (c) => !!(c && c.key && !c.revoked && c.expiry && c.expiry !== '00000000');
// The year after months (owner, 2026-12): the LATEST months payment is deducted
// when it is at most 14 days old. Before that every month ever paid was
// deducted without a limit, so paying by the month and upgrading cost the same
// as the year and lasted longer. Months bought before PLAN_RULES_FROM keep the
// old rule for 30 days from that day.
const UPGRADE_DAYS = 14;
async function upgradePrice(mid) {
  const timed = Object.keys(PLANS).map((k) => `'${k}'`).join(', ');
  // only months paid AFTER the last year (or Forever) are ever deducted
  const since = `machine_id = ? AND status = 'sold' AND plan IN (${timed}) AND sold_at > COALESCE((SELECT MAX(sold_at) FROM sales ` +
    `WHERE machine_id = ? AND status = 'sold' AND plan NOT IN (${timed})), '')`;
  let paid = 0;
  try {
    // one day of grace: the price seen on the last evening is still right next morning
    const last = await DB.prepare(
      `SELECT amount_etb AS s FROM sales WHERE ${since} AND sold_at >= datetime('now', ?) ORDER BY sold_at DESC, order_id DESC LIMIT 1`
    ).bind(mid, mid, `-${UPGRADE_DAYS + 1} days`).first();
    paid = last ? last.s : 0;
    const old = await DB.prepare(
      `SELECT COALESCE(SUM(amount_etb), 0) AS s FROM sales WHERE ${since} AND sold_at < ? AND datetime('now') < datetime(?, '+30 days')`
    ).bind(mid, mid, PLAN_RULES_FROM, PLAN_RULES_FROM).first();
    paid = Math.max(paid, old ? old.s : 0);
  } catch (e) { /* 0028 not applied */ }
  return Math.max(PRICE_ETB - paid, 500);
}
async function getPlan(uid) { const p = await kvGet('plan:' + uid); return PLANS[p] ? p : MAIN; }
async function setPlan(uid, plan) {
  if (PLANS[plan]) await kvPut('plan:' + uid, plan, 3 * 86400);
  else await kvDel('plan:' + uid);
}
// What this buyer pays for `plan` (renewal / upgrade aware when the computer is known).
async function planPrice(plan, offer, mid) {
  if (PLANS[plan]) return offer ? planOffer(offer, plan).price : PLANS[plan].etb;
  if (isTimedLicense(await currentLicense(mid))) return upgradePrice(mid);
  return offer ? offer.price : PRICE_ETB;
}

// ── paying (1.10.13): 1) choose a plan, 2) the order: amount, accounts, steps ─
// The first screen is the plan menu (every plan is the full program); the
// second is one clear order: what, how much, who to pay, and the two steps.
// A screenshot sent at any point books the order (Forever if no plan chosen).
function planMenuText(offer = null, foreverPrice = null) {
  const fp = foreverPrice != null ? foreverPrice : (offer && offer.discount > 0 ? offer.price : PRICE_ETB);
  const foreverNote = fp < PRICE_ETB
    ? (offer && offer.discount > 0 && fp === offer.price
      ? ` <s>ETB ${money(PRICE_ETB)}</s> · የጓደኛ ቅናሽ / friend discount`
      : ' · የከፈሉት ተቀንሷል / what you paid is deducted')
    : '';
  const monthLine = (k) => {
    const o = planOffer(offer, k);
    const cut = o && o.discount > 0;
    return `📅 <b>${PLANS[k].am} · ${PLANS[k].en} — ETB ${money(cut ? o.price : PLANS[k].etb)}</b>${cut ? ` <s>ETB ${money(PLANS[k].etb)}</s>` : ''}\n`;
  };
  return (
    '💳 <b>ፈቃድ ይግዙ · Buy a license</b>\n\n' +
    'ፕላን ይምረጡ — ሁሉም ፕላኖች ሙሉ ፕሮግራሙን ይሰጣሉ።\n' +
    '<i>Choose a plan — every plan is the full program: unlimited captions, Premiere, After Effects, CapCut and DaVinci.</i>\n\n' +
    `⭐ <b>1 ዓመት · 1 year — ETB ${money(fp)}</b>${foreverNote}\n` +
    '      365 ቀን — በወር ዝቅተኛው ዋጋ · <i>365 days — the lowest price per month</i>\n\n' +
    monthLine('m3') + monthLine('m1') +
    '      <i>በራሳቸው አይታደሱም · they never renew or charge by themselves</i>\n\n' +
    `💡 በወር ጀምረው በ${UPGRADE_DAYS} ቀን ውስጥ ወደ 1 ዓመት ካሳደጉ፣ የከፈሉት ይቀነስልዎታል።\n` +
    `<i>Start with months: move to 1 year within ${UPGRADE_DAYS} days and what you paid is deducted.</i>\n\n` +
    '🔒 ከከፈሉ በኋላ ስክሪንሾቱን ይልካሉ — ካረጋገጥን በኋላ ፈቃዱ እዚሁ ይደርሳል።\n' +
    '<i>After paying you send the screenshot; your license arrives here once we confirm.</i>'
  );
}
const monthPrice = (k, offer) => { const o = planOffer(offer, k); return o ? o.price : PLANS[k].etb; };
const planMenuKeyboard = (fromPanel = false, foreverPrice = PRICE_ETB, offer = null) => [
  [{ text: `⭐ 1 ዓመት · 1 year — ETB ${money(foreverPrice)}`, callback_data: 'plan:y1' }],
  [{ text: `3 ወር · ETB ${money(monthPrice('m3', offer))}`, callback_data: 'plan:m3' },
   { text: `1 ወር · ETB ${money(monthPrice('m1', offer))}`, callback_data: 'plan:m1' }],
  ...(fromPanel ? [] : [[{ text: '🎁 መጀመሪያ በነጻ ልሞክር · Try free first', url: `${SITE_URL}/install` }]]),
];

function payText(offer = null, plan = MAIN, price = null, gift = false) {
  const p = PLANS[plan];
  const full = p ? p.etb : PRICE_ETB;
  const amount = price != null ? price : (offer && offer.discount > 0 ? offer.price : full);
  const term = gift
    ? `🎁 <b>ስጦታ</b> — ${p ? p.days : MAIN_DAYS} ቀን ጓደኛዎ ካነቃው ቀን ጀምሮ · <i>a gift: ${p ? p.days : MAIN_DAYS} days from the day your friend activates it</i>\n`
    : p
    ? `📅 ${p.days} ቀን — ካረጋገጥን ቀን ጀምሮ · <i>${p.days} days from confirmation</i>\n`
    : plan === 'forever' ? '♾ ለዘለቄታው · <i>forever, one payment</i>\n'
      : '📅 1 ዓመት (365 ቀን) — ካረጋገጥን ቀን ጀምሮ · <i>1 year (365 days) from confirmation</i>\n';
  const note = amount < full
    ? (offer && offer.discount > 0 && amount === offer.price
      ? `🎁 የጓደኛ ቅናሽ · <i>friend discount</i> (<s>ETB ${money(full)}</s>)\n`
      : '🔁 የከፈሉት ተቀንሷል · <i>what you already paid is deducted</i>\n')
    : '';
  return (
    '🧾 <b>ትዕዛዝዎ · Your order</b>\n\n' +
    `📦 ፕላን / Plan: <b>${planLabel(plan)}</b>\n` +
    `💰 የሚከፈለው / Amount: <b>ETB ${money(amount)}</b>\n` +
    term + note + '\n' +
    `<b>1️⃣ ይክፈሉ · Pay</b> — ለ <b>${ACCT_NAME}</b> (በባንክ ዝውውር / bank transfer)\n` +
    accountLines() + '\n' +
    '<i>ቁጥሩን ለመቅዳት ይንኩት · tap a number to copy it</i>\n\n' +
    '<b>2️⃣ የክፍያውን ስክሪንሾት እዚሁ ይላኩ · Send the payment screenshot here</b>\n' +
    '<i>ካረጋገጥን በኋላ ፈቃድዎ እዚሁ ይደርሳል — ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ።\n' +
    'Your license arrives here once we confirm — usually within a few hours.</i>\n\n' +
    `⚠️ ለ <b>${ACCT_NAME}</b> ብቻ ይክፈሉ — ሌላ ስም ወይም አካውንት ቢጠየቁ እኛ አይደለንም።\n` +
    '<i>Pay only this name. Anyone asking for another name or account is not us.</i>'
  );
}

const payKeyboard = (fromPanel = false, plan = MAIN) => [
  [{ text: '📸 ከፍያለሁ — ስክሪንሾት ልላክ · I’ve paid', callback_data: 'pay:proof' }],
  [{ text: '🔄 ፕላን ቀይር · Change plan', callback_data: 'plan:menu' }],
  ...(fromPanel ? [] : [[{ text: '🎁 መጀመሪያ በነጻ ልሞክር · Try free first', url: `${SITE_URL}/install` }]]),
];

const MENU = 'ሰላም! 👋 ከታች ይምረጡ / Choose below:';
// Was a byte-identical copy of heroKeyboard(). Two definitions of one menu is
// how they drift apart — this one still said "Pay" in English after the other
// had been translated.
const MENU_KEYBOARD = heroKeyboard();

// ── D1 helpers ──────────────────────────────────────────────────────────────
async function findKey(mid) {
  const r = await DB.prepare('SELECT key FROM customers WHERE machine_id = ? LIMIT 1').bind(mid).first();
  return r ? r.key : null;
}
async function countSold() {
  const r = await DB.prepare("SELECT COUNT(*) AS n FROM customers WHERE status='sold'").first();
  return r ? r.n : 0;
}
async function pendingCount() {
  const cached = await kvGet('pending:count');
  if (cached) { const n = parseInt(cached, 10); if (!isNaN(n)) return n; }
  const r = await DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE status='pending'").first();
  const n = r ? r.n : 0;
  await kvPut('pending:count', n, 60);
  return n;
}
// Auto-prune: keep only the last 30 days of orders + funnel events. Called on
// every admin action + the cron trigger so history stays small.
async function pruneOld() {
  const o = await DB.prepare("DELETE FROM orders WHERE created_at < datetime('now', '-30 days')").run();
  const f = await DB.prepare("DELETE FROM funnel WHERE ts < datetime('now', '-30 days')").run();
  // key_activations stores raw source IPs for spread detection — keep a 30-day
  // window, then drop them (run_set ttl; privacy: do not hold IPs indefinitely).
  const k = await DB.prepare("DELETE FROM key_activations WHERE last_seen < datetime('now', '-30 days')").run();
  try { await DB.prepare("DELETE FROM key_hosts WHERE last_seen < datetime('now', '-30 days')").run(); } catch (e) { /* 0024 */ }
  try { await DB.prepare("DELETE FROM events_daily WHERE day < date('now', '-120 days')").run(); } catch (e) { /* 0025 */ }
  const c = await DB.prepare("DELETE FROM ip_counters WHERE updated_at < datetime('now', '-30 days')").run();
  // Rate-limit rows whose window has already closed (0021). Windows are short
  // (60 s on the panel endpoints), so the table stays small; this just stops it
  // growing for good between deploys.
  const rl = await DB.prepare('DELETE FROM rl_counters WHERE window_end < ?').bind(Math.floor(Date.now() / 1000)).run();
  // Jobs-feed dedupe markers (0022): the KV form carried a 30-day TTL, so the
  // same window is applied by hand now. Only rows older than that can be
  // re-posted anyway, since the feed ignores anything past JOB_SEED_HOURS.
  const js = await DB.prepare("DELETE FROM jobs_seen WHERE seen_at < datetime('now', '-30 days')").run();
  // Abandoned purchase flows: getFsm ignores them after 24h, this clears the rows.
  const fs = await DB.prepare("DELETE FROM fsm WHERE updated_at < datetime('now', '-2 days')").run();
  const tu = await DB.prepare("DELETE FROM trial_uses WHERE used_at < datetime('now', '-30 days')").run();
  const wu = await DB.prepare("DELETE FROM webhook_updates WHERE received_at < datetime('now', '-30 days')").run();
  // The audit log is kept for a year (who approved / paid / broadcast what).
  try { await DB.prepare("DELETE FROM admin_audit WHERE ts < datetime('now', '-365 days')").run(); } catch (e) { /* 0020 */ }
  // Finished broadcasts: the per-recipient queue is only needed while sending.
  await DB.prepare(
    "DELETE FROM broadcast_queue WHERE broadcast_id IN (SELECT id FROM broadcasts " +
    "WHERE status IN ('done','cancelled','draft') AND created_at < datetime('now', '-30 days'))").run();
  await DB.prepare(
    "DELETE FROM broadcasts WHERE status IN ('done','cancelled','draft') AND created_at < datetime('now', '-30 days')").run();
  log('info', 'prune_run', {
    orders: o && o.meta ? o.meta.changes : 0,
    funnel: f && f.meta ? f.meta.changes : 0,
    key_activations: k && k.meta ? k.meta.changes : 0,
    ip_counters: c && c.meta ? c.meta.changes : 0,
    rl_counters: rl && rl.meta ? rl.meta.changes : 0,
    jobs_seen: js && js.meta ? js.meta.changes : 0,
    fsm: fs && fs.meta ? fs.meta.changes : 0,
    trial_uses: tu && tu.meta ? tu.meta.changes : 0,
    webhook_updates: wu && wu.meta ? wu.meta.changes : 0,
  });
}
// An in-progress purchase is only meaningful for a day. Without this, a buyer
// who tapped "I've paid", sent a Machine ID and then wandered off would come
// back WEEKS later, send an unrelated photo, and have it booked as payment
// proof against that ancient flow — or get "I'm waiting for your screenshot"
// for something they no longer remember starting.
const FSM_TTL_HOURS = 24;
async function getFsm(uid) {
  const r = await DB.prepare(
    "SELECT * FROM fsm WHERE uid = ? AND updated_at >= datetime('now', ?)")
    .bind(uid, `-${FSM_TTL_HOURS} hours`).first();
  if (r) return r;
  // Self-healing: drop the stale row so the buyer starts clean rather than
  // sitting in a step the bot no longer honours.
  await DB.prepare('DELETE FROM fsm WHERE uid = ?').bind(uid).run();
  return null;
}
async function setFsm(uid, s) {
  if (!s) {
    await DB.prepare('DELETE FROM fsm WHERE uid = ?').bind(uid).run();
    return;
  }
  const args = [
    uid, s.step, s.mid || null, s.photo_key || null, s.ref || '', s.hint ? 1 : 0,
    s.status_msg_id != null ? s.status_msg_id : null,
  ];
  try {
    // nonce: the panel's secret from its Buy button (migration 0019), which
    // lets that panel activate itself after approval.
    await DB.prepare(
      `INSERT INTO fsm (uid, step, mid, photo_key, ref, hint, status_msg_id, nonce, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(uid) DO UPDATE SET
         step=excluded.step, mid=excluded.mid, photo_key=excluded.photo_key,
         ref=excluded.ref, hint=excluded.hint, status_msg_id=excluded.status_msg_id,
         nonce=excluded.nonce, updated_at=datetime('now')`
    ).bind(...args, s.nonce || null).run();
  } catch (e) {
    // Migration 0019 not applied yet: everything but self-activation works.
    await DB.prepare(
      `INSERT INTO fsm (uid, step, mid, photo_key, ref, hint, status_msg_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(uid) DO UPDATE SET
         step=excluded.step, mid=excluded.mid, photo_key=excluded.photo_key,
         ref=excluded.ref, hint=excluded.hint, status_msg_id=excluded.status_msg_id,
         updated_at=datetime('now')`
    ).bind(...args).run();
  }
}
async function addFunnel(uid, event) {
  await DB.prepare('INSERT INTO funnel (uid, event) VALUES (?, ?)').bind(uid, event).run();
}

// ── referral programme ("invite a friend") ─────────────────────────────────
// The owner controls it from the admin panel (🎁 Referrals): ON/OFF, friend
// discount, reward per sale and the waiting period (migration 0015). It is OFF
// until switched on.
//
// Safety rule for everything below: every read is defensive. If the tables are
// missing (deploy without `npm run migrate`) or a query fails, the bot behaves
// as if the programme were OFF — a referral problem can never block or change
// a normal sale.
const REF_DEFAULTS = {
  referral_enabled: '0',
  referral_discount_etb: '200',
  referral_reward_etb: '300',
  referral_hold_days: '14',
};
// No 0/O, 1/I/L: codes are read aloud and typed from screenshots.
const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const BOT_LINK = 'https://t.me/AmharicCaptionsBot';
let SETTINGS_CACHE = null;

async function getSettings() {
  if (SETTINGS_CACHE) return SETTINGS_CACHE;
  const s = { ...REF_DEFAULTS };
  try {
    const { results } = await DB.prepare('SELECT key, value FROM settings').all();
    for (const r of results || []) s[r.key] = String(r.value);
  } catch (e) {
    log('warn', 'settings_unavailable', { err: String((e && e.message) || e) });
  }
  SETTINGS_CACHE = s;
  return s;
}

async function setSetting(key, value) {
  await DB.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
  ).bind(key, String(value)).run();
  SETTINGS_CACHE = null;
}

function refTerms(s) {
  const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
  return {
    on: s.referral_enabled === '1',
    discount: Math.min(Math.max(int(s.referral_discount_etb, 200), 0), PRICE_ETB - 1),
    reward: Math.max(int(s.referral_reward_etb, 300), 0),
    hold: Math.min(Math.max(int(s.referral_hold_days, 14), 0), 365),
  };
}
const refCutoff = (t) => `-${t.hold} days`;

async function isBuyer(uid) {
  const r = await DB.prepare('SELECT 1 AS x FROM customers WHERE uid = ? AND revoked = 0 LIMIT 1')
    .bind(String(uid)).first();
  if (r) return true;
  // Paid from the phone and holding an activation code not used yet.
  try {
    const c = await DB.prepare('SELECT 1 AS x FROM activation_codes WHERE uid = ? AND revoked = 0 LIMIT 1')
      .bind(String(uid)).first();
    return !!c;
  } catch (e) { return false; }
}

async function refCodeFor(uid) {
  const have = await DB.prepare('SELECT code FROM referral_codes WHERE uid = ?').bind(String(uid)).first();
  if (have) return have.code;
  for (let i = 0; i < 6; i++) {
    const bytes = crypto.getRandomValues(new Uint8Array(7));
    const code = Array.from(bytes, (b) => REF_ALPHABET[b % REF_ALPHABET.length]).join('');
    if (await partnerByCode(code)) continue;
    const r = await DB.prepare('INSERT OR IGNORE INTO referral_codes (uid, code) VALUES (?, ?)')
      .bind(String(uid), code).run();
    if (r && r.meta && r.meta.changes) return code;
    const again = await DB.prepare('SELECT code FROM referral_codes WHERE uid = ?').bind(String(uid)).first();
    if (again) return again.code; // a parallel request created it first
  }
  throw new Error('could not allocate a referral code');
}
const refLink = (code) => `${BOT_LINK}?start=r_${code}`;

// Partner sales are credited to the partner CODE ("partner:EDITGROUP"), not to
// a Telegram account. So the public link works before the partner connects
// (rewards wait for them), and a partner who changes phone/account keeps every
// sale and every birr owed (/partnerreset issues a new private link).
const partnerKey = (code) => 'partner:' + code;
const isPartnerKey = (k) => String(k || '').startsWith('partner:');
const ATTRIBUTION_DAYS = 60;   // an unused link stops holding a person after this
const QUOTE_HOURS = 48;        // the price shown on the pay screen is honoured this long

// The Telegram account that receives messages and payouts for a referrer key
// (null: a partner who has not connected yet).
async function recipientOf(key) {
  if (!isPartnerKey(key)) return String(key);
  const partner = await partnerByCode(String(key).slice('partner:'.length));
  return partner && partner.uid ? partner.uid : null;
}

// Is this link still able to give a discount right now?
async function codeIsLive(code) {
  const b = await DB.prepare('SELECT 1 AS x FROM referral_codes WHERE code = ?').bind(code).first();
  if (b) return refTerms(await getSettings()).on;
  const partner = await partnerByCode(code);
  return !!(partner && partner.active);
}

// Someone opened a link (/start r_CODE) or typed a partner code. The first LIVE
// link wins: an earlier link keeps the person only while it is still active and
// younger than ATTRIBUTION_DAYS — a paused or forgotten link cannot hold them
// forever. The referrer's own link, admins and existing buyers do nothing.
// Returns 'ok' (link applied) or why not: 'buyer', 'inactive', 'self',
// 'kept' (still held by another live link), 'admin', 'error'.
async function attachReferral(uid, code) {
  try {
    code = String(code).toUpperCase();
    if (isAdmin(uid)) return 'admin';
    let owner = null;
    const buyerCode = await DB.prepare('SELECT uid FROM referral_codes WHERE code = ?').bind(code).first();
    if (buyerCode) {
      if (!refTerms(await getSettings()).on) return 'inactive';   // buyer links follow the programme switch
      owner = buyerCode.uid;
    } else {
      const partner = await partnerByCode(code);                // partner links have their own switch
      if (!partner || !partner.active) return 'inactive';
      if (partner.uid && partner.uid === String(uid)) return 'self';
      owner = partnerKey(partner.code);
    }
    if (owner === String(uid)) return 'self';
    if (await isBuyer(uid)) return 'buyer';
    const cur = await DB.prepare(
      "SELECT referrer_uid, code, (created_at >= datetime('now', ?)) AS fresh FROM referrals WHERE friend_uid = ?"
    ).bind(`-${ATTRIBUTION_DAYS} days`, String(uid)).first();
    if (!cur) {
      await DB.prepare('INSERT OR IGNORE INTO referrals (friend_uid, referrer_uid, code) VALUES (?, ?, ?)')
        .bind(String(uid), owner, code).run();
      return 'ok';
    }
    if (cur.code === code) return 'ok';
    if (cur.fresh && (await codeIsLive(cur.code))) return 'kept';
    await DB.prepare(
      `UPDATE referrals SET referrer_uid = ?, code = ?, created_at = datetime('now'),
         quoted_discount = NULL, quoted_reward = NULL, quoted_at = NULL
       WHERE friend_uid = ?`
    ).bind(owner, code, String(uid)).run();
    return 'ok';
  } catch (e) {
    log('error', 'referral_attach_failed', { err: String((e && e.message) || e) });
    return 'error';
  }
}

// One line under the welcome when a link opened but gives no discount, so the
// person knows why instead of thinking the link is broken.
function linkNote(reason) {
  if (reason === 'buyer') {
    return '\n\nℹ️ ቀደም ብለው ፈቃድ ስላለዎት ይህ ቅናሽ ለእርስዎ አይሰራም — ለአዲስ ደንበኞች ብቻ ነው።\n' +
      '<i>You already have a license, so this discount is for new customers only.</i>';
  }
  if (reason === 'inactive') {
    return '\n\nℹ️ ይህ የቅናሽ ሊንክ አሁን አይሰራም።\n<i>This discount link is not active right now.</i>';
  }
  if (reason === 'self') {
    return '\n\nℹ️ የራስዎን ሊንክ ነው የከፈቱት — ለሌሎች ያጋሩት።\n<i>This is your own link — share it with others.</i>';
  }
  return '';
}

// Current terms of a referral row, or null when its link gives nothing now.
async function liveTerms(r) {
  const partner = await partnerByCode(r.code);
  if (partner) {
    if (!partner.active || r.referrer_uid !== partnerKey(partner.code)) return null;
    const pt = await partnerTerms(partner);
    return { discount: pt.discount, reward: pt.reward, partner: partner.code, partnerUid: partner.uid };
  }
  const g = refTerms(await getSettings());
  if (!g.on) return null;
  return { discount: g.discount, reward: g.reward, partner: null, partnerUid: null };
}

// Self-referral, existing buyers and the referrer's own computer never qualify.
async function referralEligible(uid, mid, r, partnerUid) {
  if (partnerUid && partnerUid === String(uid)) return false;
  if (await isBuyer(uid)) return false;
  if (mid) {
    // a computer that already bought is not a new customer, whatever Telegram
    // account asks (a new account every month would get the discount every month)
    const bought = await DB.prepare("SELECT 1 AS x FROM sales WHERE machine_id = ? AND status = 'sold' LIMIT 1")
      .bind(String(mid).toLowerCase()).first();
    if (bought) return false;
    const ownerUid = isPartnerKey(r.referrer_uid) ? partnerUid : r.referrer_uid;
    if (ownerUid) {
      const own = await DB.prepare('SELECT 1 AS x FROM customers WHERE uid = ? AND machine_id = ?')
        .bind(ownerUid, String(mid).toLowerCase()).first();
      if (own) return false;
    }
  }
  return true;
}

// The live offer for an invited person, or null.
async function referralOffer(uid, mid = null) {
  try {
    const r = await DB.prepare('SELECT * FROM referrals WHERE friend_uid = ?').bind(String(uid)).first();
    if (!r || r.referrer_uid === String(uid)) return null;
    const t = await liveTerms(r);
    if (!t || !(await referralEligible(uid, mid, r, t.partnerUid))) return null;
    return { referrer: r.referrer_uid, discount: t.discount, reward: t.reward, price: PRICE_ETB - t.discount, partner: t.partner };
  } catch (e) {
    log('error', 'referral_offer_failed', { err: String((e && e.message) || e) });
    return null;
  }
}

// Remember the price shown on the pay screen (the buyer may transfer it now).
async function quoteOffer(uid, offer) {
  if (!offer) return;
  try {
    await DB.prepare(
      "UPDATE referrals SET quoted_discount = ?, quoted_reward = ?, quoted_at = datetime('now') WHERE friend_uid = ?"
    ).bind(offer.discount, offer.reward, String(uid)).run();
  } catch (e) { /* migration 0017 not applied: live terms only */ }
}

// The offer for the review screen and the order: the price the buyer SAW
// (valid QUOTE_HOURS) even if the link was paused or the terms changed since;
// otherwise the live offer.
async function orderOffer(uid, mid) {
  try {
    const r = await DB.prepare(
      "SELECT *, (quoted_at >= datetime('now', ?)) AS quote_ok FROM referrals WHERE friend_uid = ?"
    ).bind(`-${QUOTE_HOURS} hours`, String(uid)).first();
    if (r && r.quote_ok && r.quoted_discount != null && r.referrer_uid !== String(uid)) {
      const partner = await partnerByCode(r.code);
      if (!(await referralEligible(uid, mid, r, partner ? partner.uid : null))) return null;
      return {
        referrer: r.referrer_uid, discount: r.quoted_discount, reward: r.quoted_reward,
        price: PRICE_ETB - r.quoted_discount, partner: partner ? partner.code : null,
      };
    }
  } catch (e) { /* no quote columns yet: live terms */ }
  return referralOffer(uid, mid);
}

// Main menu for a user: the 🎁 button only for buyers while the programme is ON.
// The referral button, for buyers / partners while the programme is ON.
async function inviteRow(uid) {
  return (await menuRows(uid)).some((r) => r[0] && r[0].callback_data === 'ref:invite')
    ? [[{ text: '🎁 ጓደኛ ይጋብዙ · Invite friends', callback_data: 'ref:invite' }]] : [];
}
async function menuKeyboardFor(uid) {
  return [[APP_BTN], ...(await menuRows(uid))];
}
async function menuRows(uid) {
  try {
    const partner = await partnerByUid(uid);
    if (partner && partner.active) return heroKeyboard(true);
    if (refTerms(await getSettings()).on && (await isBuyer(uid))) return heroKeyboard(true);
  } catch (e) { /* plain menu */ }
  return heroKeyboard(false);
}

async function rewardStats(uid) {
  const row = await DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status IN ('earned','paid') THEN 1 ELSE 0 END), 0) AS bought,
       COALESCE(SUM(CASE WHEN status IN ('earned','paid') THEN amount_etb ELSE 0 END), 0) AS earned,
       COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_etb ELSE 0 END), 0) AS paid,
       COALESCE(SUM(CASE WHEN status = 'earned' THEN amount_etb ELSE 0 END), 0) AS owed,
       COALESCE(SUM(CASE WHEN status IN ('earned','paid') AND earned_at >= date('now','start of month') THEN 1 ELSE 0 END), 0) AS month_n,
       COALESCE(SUM(CASE WHEN status IN ('earned','paid') AND earned_at >= date('now','start of month') THEN amount_etb ELSE 0 END), 0) AS month_etb
     FROM referral_rewards WHERE referrer_uid = ?`
  ).bind(String(uid)).first();
  return row || { bought: 0, earned: 0, paid: 0, owed: 0, month_n: 0, month_etb: 0 };
}

function shareUrl(link, t) {
  const text = 'አማርኛ ካፕሽን ፕሮ — የአማርኛ ካፕሽን በደቂቃዎች፣ ለPremiere፣ After Effects፣ CapCut እና DaVinci።' +
    (t.discount > 0 ? ` በዚህ ሊንክ ሲገዙ ${money(t.discount)} ብር ቅናሽ ያገኛሉ 👇` : ' 👇');
  return `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
}

// Buyer's "🎁 Invite friends" screen (/invite, the menu button, and the
// message that follows a new buyer's key).
async function showInvite(uid, chatId, messageId) {
  const asPartner = await partnerByUid(uid);
  if (asPartner) { await showPartner(asPartner, uid, chatId, messageId); return; }
  const back = [{ text: '⬅ ወደ ዋና ገጽ · Menu', callback_data: 'menu:home' }];
  const show = async (text, kb) => {
    const r = messageId ? await editText(chatId, messageId, text, kb) : null;
    if (!r || !r.ok) await sendText(chatId, text, kb);
  };
  let t;
  let st;
  let acct;
  try {
    t = refTerms(await getSettings());
    st = await rewardStats(uid);
    acct = await DB.prepare('SELECT details FROM payout_accounts WHERE uid = ?').bind(String(uid)).first();
  } catch (e) {
    await show('🎁 የግብዣ ፕሮግራሙ አሁን አይገኝም።\n<i>The invite programme is not available right now.</i>', [back]);
    return;
  }
  const acctLine = acct
    ? `🏦 የክፍያ አካውንት / Payout account: <code>${esc(acct.details)}</code>`
    : '🏦 የክፍያ አካውንት አልተመዘገበም — ከታች ያስገቡ።\n<i>No payout account yet — add it below.</i>';
  const stats = st.bought
    ? `📊 በሊንክዎ የገዙ፦ <b>${st.bought}</b> · ያገኙት፦ <b>${money(st.earned)} ብር</b> · የተከፈለ፦ <b>${money(st.paid)} ብር</b>\n` +
      `<i>Friends who bought: ${st.bought} · earned ${money(st.earned)} ብር · paid ${money(st.paid)} ብር</i>`
    : '';

  if (!t.on) {
    const owed = st.owed > 0;
    const text = '🎁 <b>ጓደኛ ይጋብዙ · Invite friends</b>\n\n' +
      'የግብዣ ፕሮግራሙ አሁን ዝግ ነው።' + (owed ? ' ቀደም ብለው ያገኙት ሽልማት ግን ይከፈልዎታል።' : '') + '\n' +
      '<i>The invite programme is paused.' + (owed ? ' Rewards you already earned will still be paid.' : '') + '</i>' +
      (stats ? '\n\n' + stats : '') + (owed ? '\n\n' + acctLine : '');
    await show(text, owed ? [[{ text: '🏦 የክፍያ አካውንት · Payout account', callback_data: 'ref:payout' }], back] : [back]);
    return;
  }
  if (!(await isBuyer(uid))) {
    await show(
      '🎁 <b>ጓደኛ ይጋብዙ · Invite friends</b>\n\n' +
      'የግብዣ ሊንክ የሚሰጠው ፈቃድ ለገዙ ደንበኞች ነው።\n' +
      '<i>Invite links are for customers who bought a license.</i>',
      [[{ text: '💳 ክፍያ · Pay', callback_data: 'menu:pay' }], back]);
    return;
  }

  const link = refLink(await refCodeFor(uid));
  const offer = t.discount > 0
    ? `👥 ጓደኛዎ በሊንክዎ ሲገዛ <b>${money(t.discount)} ብር ቅናሽ</b> ያገኛል፤ እርስዎ ደግሞ <b>${money(t.reward)} ብር</b> ያገኛሉ።\n` +
      `<i>Your friend gets ${money(t.discount)} ብር off, and you earn ${money(t.reward)} ብር for each friend who buys.</i>`
    : `👥 ጓደኛዎ በሊንክዎ ሲገዛ እርስዎ <b>${money(t.reward)} ብር</b> ያገኛሉ።\n` +
      `<i>You earn ${money(t.reward)} ብር for each friend who buys with your link.</i>`;
  const text =
    '🎁 <b>ጓደኛ ይጋብዙ · Invite friends</b>\n\n' +
    'ይህን ሊንክ ለጓደኞችዎ ያጋሩ፦\n' +
    `<code>${link}</code>\n\n` +
    offer + '\n\n' +
    (stats ? stats + '\n\n' : '') +
    `💸 ሽልማቱ ጓደኛዎ ከገዛ ከ${t.hold} ቀን በኋላ፣ በወር አንድ ጊዜ በባንክ ይላክልዎታል።\n` +
    `<i>Rewards are sent by bank transfer once a month, ${t.hold} days after your friend's purchase.</i>\n\n` +
    acctLine;
  await show(text, [
    [{ text: '📤 ሊንኩን ያጋሩ · Share link', url: shareUrl(link, t) }],
    [{ text: '🏦 የክፍያ አካውንት · Payout account', callback_data: 'ref:payout' }],
    [{ text: '📜 ውሎች · Terms', url: `${SITE_URL}/legal/#referral` }],
    back,
  ]);
}

// ── partner links (a group, channel or influencer) ─────────────────────────
// Created by the owner with their own terms and their own on/off switch,
// independent of the buyer-referral switch (migration 0016). The partner
// opens a private claim link once, which connects their Telegram account:
// that is where their stats are shown and where their rewards are paid.
// Every read is defensive: without the table, partner links simply do nothing.
const PARTNER_CODE_RE = /^[A-Z0-9]{3,20}$/;

async function partnerByCode(code) {
  try {
    return await DB.prepare('SELECT * FROM partners WHERE code = ?').bind(String(code).toUpperCase()).first();
  } catch (e) { return null; }
}
async function partnerByUid(uid) {
  try {
    return await DB.prepare('SELECT * FROM partners WHERE uid = ?').bind(String(uid)).first();
  } catch (e) { return null; }
}
// The partner's payout account: the one they saved themselves, else the one
// the owner recorded for them (/partnerbank — before or without connecting).
async function partnerAccount(p) {
  if (!p) return null;
  if (p.uid) {
    const own = await DB.prepare('SELECT details, updated_at FROM payout_accounts WHERE uid = ?').bind(p.uid).first();
    if (own) return { ...own, byOwner: false };
  }
  const rec = await DB.prepare('SELECT details, updated_at FROM payout_accounts WHERE uid = ?').bind(partnerKey(p.code)).first();
  return rec ? { ...rec, byOwner: true } : null;
}
// Payout account for any referrer key (a buyer's uid or "partner:CODE").
async function accountOf(key) {
  if (isPartnerKey(key)) return partnerAccount(await partnerByCode(String(key).slice('partner:'.length)));
  return DB.prepare('SELECT details, updated_at FROM payout_accounts WHERE uid = ?').bind(String(key)).first();
}
// What is payable right now for a referrer key (older than the hold days).
async function payableOf(key, t) {
  const r = await DB.prepare(
    `SELECT COALESCE(SUM(amount_etb), 0) AS etb, COUNT(*) AS n, GROUP_CONCAT(order_id) AS orders
     FROM referral_rewards WHERE referrer_uid = ? AND status = 'earned' AND earned_at <= datetime('now', ?)`
  ).bind(String(key), refCutoff(t)).first();
  return r || { etb: 0, n: 0, orders: null };
}
async function partnerSold(p) {
  if (!p) return 0;
  const r = await DB.prepare(
    "SELECT COUNT(*) AS n FROM referral_rewards WHERE referrer_uid = ? AND status IN ('earned','paid')")
    .bind(partnerKey(p.code)).first();
  return r ? r.n : 0;
}
// Terms for the partner's NEXT sale (the reward steps up after tier_after sales).
async function partnerTerms(p) {
  const sold = await partnerSold(p);
  const tier = p.tier_after > 0 && p.tier_reward > 0 && sold >= p.tier_after;
  return {
    discount: Math.min(Math.max(p.discount_etb || 0, 0), PRICE_ETB - 1),
    reward: Math.max(tier ? p.tier_reward : (p.reward_etb || 0), 0),
    sold,
    tier,
  };
}

// "1 month 450 / you earn 100" for every plan, from this partner's own terms.
function partnerPlanRows(discount, reward) {
  const main = { discount, reward, price: PRICE_ETB - discount };
  const keys = [...Object.keys(PLANS).filter((k) => !PLANS[k].old), MAIN];
  return keys.map((k) => ({ am: PLANS[k] ? PLANS[k].am : '1 ዓመት', en: PLANS[k] ? PLANS[k].en : '1 year', full: PLANS[k] ? PLANS[k].etb : PRICE_ETB, ...planOffer(main, k) }));
}
function partnerPlanText(discount, reward) {
  return partnerPlanRows(discount, reward).map((x) =>
    `• <b>${x.am} · ${x.en}</b> — ` + (x.discount > 0 ? `<s>${money(x.full)}</s> ` : '') + `${money(x.price)} ብር → ` +
    `እርስዎ / you <b>${money(x.reward)} ብር</b>`).join('\n') + '\n';
}

function partnerTermsText(p) {
  return `friend −${money(p.discount_etb)} ብር · ${money(p.reward_etb)} ብር/sale` +
    (p.tier_after > 0 && p.tier_reward > 0 ? ` (${money(p.tier_reward)} after ${p.tier_after} sales)` : '');
}

// The partner's own screen (/invite, the menu button, the claim link).
async function showPartner(p, uid, chatId, messageId) {
  const back = [{ text: '⬅ ወደ ዋና ገጽ · Menu', callback_data: 'menu:home' }];
  const show = async (text, kb) => {
    const r = messageId ? await editText(chatId, messageId, text, kb) : null;
    if (!r || !r.ok) await sendText(chatId, text, kb);
  };
  const pt = await partnerTerms(p);
  const st = await rewardStats(partnerKey(p.code));
  const opened = await DB.prepare('SELECT COUNT(*) AS n FROM referrals WHERE code = ?').bind(p.code).first();
  const openedN = opened ? opened.n : 0;
  const conv = openedN ? Math.round((100 * st.bought) / openedN) : 0;
  const acct = await partnerAccount(p);
  const hold = refTerms(await getSettings()).hold;
  const link = refLink(p.code);
  const offer = (pt.discount > 0
    ? '👥 በሊንክዎ የሚገዙ የሚከፍሉት፣ እና እርስዎ የሚያገኙት፦\n<i>What people pay through your link, and what you earn:</i>\n'
    : '👥 በሊንክዎ በሚደረግ በእያንዳንዱ ሽያጭ የሚያገኙት፦\n<i>What you earn for every sale through your link:</i>\n') +
    partnerPlanText(pt.discount, pt.reward) +
    '<i>ቅናሹ ለአዲስ ደንበኞች የመጀመሪያ ግዢ ነው · the discount is for a new customer\'s first purchase.</i>';
  let tierLine = '';
  if (p.tier_after > 0 && p.tier_reward > 0) {
    tierLine = pt.tier
      ? `\n🏆 ከ${p.tier_after} ሽያጭ በላይ ደርሰዋል — በእያንዳንዱ ሽያጭ <b>${money(p.tier_reward)} ብር</b>!\n` +
        `<i>Top tier reached: ${money(p.tier_reward)} ብር per sale.</i>`
      : `\n🏆 ${p.tier_after} ሽያጭ ሲደርሱ በእያንዳንዱ ሽያጭ <b>${money(p.tier_reward)} ብር</b> ያገኛሉ (አሁን ${pt.sold}/${p.tier_after})።\n` +
        `<i>After ${p.tier_after} sales you earn ${money(p.tier_reward)} ብር per sale (now ${pt.sold}/${p.tier_after}).</i>`;
  }
  const acctLine = acct
    ? `🏦 የክፍያ አካውንት / Payout account: <code>${esc(acct.details)}</code>`
    : '🏦 የክፍያ አካውንት አልተመዘገበም — ከታች ያስገቡ።\n<i>No payout account yet — add it below.</i>';
  const text =
    `🤝 <b>የአጋር ሊንክ · Partner link</b> — ${esc(p.label)}\n\n` +
    (p.active ? '' : '⏸ ይህ ሊንክ ለጊዜው ቆሟል።\n<i>This link is paused for now.</i>\n\n') +
    'ሊንክዎ / Your link:\n' +
    `<code>${link}</code>\n` +
    `ወይም በቦቱ ውስጥ <b>${esc(p.code)}</b> ብለው ይጻፉ (ለTikTok/YouTube)።\n` +
    `<i>Or people can type <b>${esc(p.code)}</b> in the bot (for TikTok/YouTube).</i>\n\n` +
    offer + tierLine + '\n\n' +
    `📊 ሊንኩን የከፈቱ፦ <b>${openedN}</b> · የገዙ፦ <b>${st.bought}</b> (${conv}%)\n` +
    `📅 ይህ ወር፦ <b>${st.month_n}</b> ሽያጭ · <b>${money(st.month_etb)} ብር</b>\n` +
    `💰 ያገኙት፦ <b>${money(st.earned)} ብር</b> · የተከፈለ፦ <b>${money(st.paid)} ብር</b> · የሚከፈልዎ፦ <b>${money(st.owed)} ብር</b>\n` +
    `<i>Opened: ${openedN} · bought: ${st.bought} (${conv}%) · this month: ${st.month_n} sales, ${money(st.month_etb)} ብር · ` +
    `earned ${money(st.earned)} · paid ${money(st.paid)} · owed ${money(st.owed)} ብር</i>\n\n` +
    `💸 ክፍያ በወር አንድ ጊዜ፣ ከእያንዳንዱ ሽያጭ ${hold} ቀን በኋላ በባንክ ይላካል።\n` +
    `<i>Paid monthly by bank transfer, ${hold} days after each sale.</i>\n\n` +
    acctLine + '\n\n' +
    '💬 ጥያቄ ካለዎት እዚሁ ይጻፉ — ለቡድናችን ይደርሳል።\n<i>Questions? Just write here — it reaches our team.</i>';
  const kb = [];
  if (p.active) kb.push([{ text: '📤 ሊንኩን ያጋሩ · Share link', url: shareUrl(link, pt) }]);
  if (st.bought) kb.push([{ text: '📄 ሽያጮቼ · My sales', callback_data: 'ref:sales' }]);
  kb.push([{ text: '🏦 የክፍያ አካውንት · Payout account', callback_data: 'ref:payout' }]);
  kb.push([{ text: '📜 ውሎች · Terms', url: `${SITE_URL}/legal/#referral` }]);
  kb.push(back);
  await show(text, kb);
}

// The partner opened their private claim link (/start p_TOKEN).
async function claimPartner(uid, chatId, token, who) {
  let p;
  try {
    p = await DB.prepare('SELECT * FROM partners WHERE claim_token = ?').bind(token).first();
  } catch (e) { p = null; }
  if (!p) {
    await sendText(chatId, '⚠️ ይህ የአጋር ሊንክ አይሰራም።\n<i>This partner link is not valid.</i>', MENU_KEYBOARD);
    return;
  }
  if (p.uid && p.uid !== String(uid)) {
    await sendText(chatId,
      '⚠️ ይህ የአጋር ሊንክ ቀድሞ በሌላ የቴሌግራም አካውንት ተመዝግቧል። እባክዎ ሻጩን ያግኙ።\n' +
      '<i>This partner link was already connected to another Telegram account. Please contact the seller.</i>');
    return;
  }
  if (!p.uid) {
    const other = await partnerByUid(uid);
    if (other && other.code !== p.code) {
      await sendText(chatId,
        `⚠️ የእርስዎ አካውንት ቀድሞ ለሌላ የአጋር ሊንክ (${esc(other.code)}) ተመዝግቧል።\n` +
        `<i>Your Telegram account is already the partner for ${esc(other.code)}. Please contact the seller.</i>`);
      return;
    }
    let r;
    try {
      r = await DB.prepare(
        "UPDATE partners SET uid = ?, tg_username = ?, connected_at = datetime('now') WHERE code = ? AND uid IS NULL"
      ).bind(String(uid), who, p.code).run();
    } catch (e) {
      r = await DB.prepare('UPDATE partners SET uid = ? WHERE code = ? AND uid IS NULL').bind(String(uid), p.code).run();
    }
    if (r && r.meta && r.meta.changes) {
      log('info', 'partner_claimed', { code: p.code, uid });
      for (const adm of adminUids()) {
        await sendText(adm, `🤝 Partner <b>${esc(p.code)}</b> (${esc(p.label)}) connected: ${esc(who)} (id <code>${esc(uid)}</code>). Their stats and rewards now reach them.`);
      }
    }
    p = await partnerByCode(p.code);
  }
  await showPartner(p, uid, chatId, null);
}

// ── partner links: owner side ───────────────────────────────────────────────
function claimLink(p) { return `${BOT_LINK}?start=p_${p.claim_token}`; }

// One query for the whole list (stays inside the 50-queries-per-request limit
// with any number of partners), best partners first, 10 per page.
const PARTNERS_PAGE = 10;
async function adminPartners(chatId, messageId, page = 0) {
  let list = [];
  try {
    const t = refTerms(await getSettings());
    const { results } = await DB.prepare(
      `SELECT p.*,
         (SELECT COUNT(*) FROM referrals x WHERE x.code = p.code) AS opened,
         COALESCE(SUM(CASE WHEN r.status IN ('earned','paid') THEN 1 ELSE 0 END), 0) AS sold,
         COALESCE(SUM(CASE WHEN r.status IN ('earned','paid') AND r.earned_at >= date('now','start of month') THEN 1 ELSE 0 END), 0) AS month_n,
         COALESCE(SUM(CASE WHEN r.status IN ('earned','paid') THEN r.amount_etb ELSE 0 END), 0) AS earned,
         COALESCE(SUM(CASE WHEN r.status = 'earned' THEN r.amount_etb ELSE 0 END), 0) AS owed,
         COALESCE(SUM(CASE WHEN r.status = 'earned' AND r.earned_at <= datetime('now', ?) THEN r.amount_etb ELSE 0 END), 0) AS payable
       FROM partners p LEFT JOIN referral_rewards r ON r.referrer_uid = 'partner:' || p.code
       GROUP BY p.code ORDER BY p.active DESC, sold DESC, p.created_at`
    ).bind(refCutoff(t)).all();
    list = results || [];
  } catch (e) {
    await sendText(chatId, '⚠️ Partner table missing — run <code>npm run migrate</code>, then deploy.');
    return;
  }
  const sum = (k) => list.reduce((a, p) => a + (p[k] || 0), 0);
  const pages = Math.max(1, Math.ceil(list.length / PARTNERS_PAGE));
  page = Math.min(Math.max(page || 0, 0), pages - 1);
  const shown = list.slice(page * PARTNERS_PAGE, (page + 1) * PARTNERS_PAGE);
  const lines = shown.map((p) =>
    `${p.active ? '🟢' : '⏸'} <b>${esc(p.code)}</b> — ${esc(p.label)} · ${p.uid ? '✅' : '⏳ not connected'}\n` +
    `   ${partnerTermsText(p)}\n` +
    `   opened ${p.opened} · sold ${p.sold} (${p.opened ? Math.round((100 * p.sold) / p.opened) : 0}%) · ` +
    `this month ${p.month_n} · owed ${money(p.owed)} ብር` + (p.payable ? ` (💰 ${money(p.payable)} due)` : ''));
  const kb = shown.map((p) => [{ text: `📋 ${p.code} — ${p.label}`.slice(0, 60), callback_data: `admin:partner:${p.code}` }]);
  if (pages > 1) {
    const nav = [];
    if (page > 0) nav.push({ text: '◀ Prev', callback_data: `admin:partners:${page - 1}` });
    nav.push({ text: `${page + 1}/${pages}`, callback_data: `admin:partners:${page}` });
    if (page < pages - 1) nav.push({ text: 'Next ▶', callback_data: `admin:partners:${page + 1}` });
    kb.push(nav);
  }
  if (sum('payable')) kb.push([{ text: `💰 Pay rewards (${money(sum('payable'))} ብር due)`, callback_data: 'admin:ref-pay' }]);
  kb.push([{ text: '🎁 Referrals', callback_data: 'admin:ref' }, { text: '🛠 Admin', callback_data: 'admin:panel' }]);
  const totals = list.length
    ? `${list.filter((p) => p.active).length} active · ${list.filter((p) => p.uid).length} connected · ` +
      `${sum('sold')} sales (${sum('month_n')} this month)\n` +
      `💰 earned ${money(sum('earned'))} · owed <b>${money(sum('owed'))} ብር</b> · due now <b>${money(sum('payable'))} ብር</b>\n\n`
    : '';
  const text =
    `🤝 <b>Partners</b> (${list.length})\n` + totals +
    (lines.length ? lines.join('\n\n') : 'No partners yet.') + '\n\n' +
    '📋 Tap a partner for the full card: bank, sales, payouts, messages, actions.\n\n' +
    '➕ Create: <code>/partner EDITGROUP Editors Ethiopia</code>\n' +
    '⚙ Terms: <code>/partnerterms EDITGROUP 300 200 20 400</code>\n' +
    '<i>(reward per sale · buyer discount · optional: after N sales · reward then)</i>\n' +
    '✏️ Rename: <code>/partnername EDITGROUP New name</code> · 📱 New phone/account: <code>/partnerreset EDITGROUP</code>\n' +
    '🏦 Bank for them: <code>/partnerbank EDITGROUP CBE 1000123456789 Name</code>\n' +
    '<i>Partner links have their own switch — the buyer-referral ON/OFF does not affect them.</i>';
  const r = messageId ? await editText(chatId, messageId, text, kb) : null;
  if (!r || !r.ok) await sendText(chatId, text, kb);
}

async function sendPartnerLinks(chatId, p, created) {
  await sendText(chatId,
    `🤝 Partner <b>${esc(p.code)}</b> ${created ? 'created' : ''} — ${esc(p.label)}\n` +
    `Terms: ${partnerTermsText(p)}\n\n` +
    '1️⃣ <b>Private link — send it only to the partner</b> (opening it once connects their Telegram account, where they see their stats and receive rewards):\n' +
    `<code>${claimLink(p)}</code>\n\n` +
    '2️⃣ <b>Public link for their group post</b> — works right away; rewards wait for them until step 1 is done:\n' +
    `<code>${refLink(p.code)}</code>\n` +
    `<i>On TikTok/YouTube (no clickable links) people can type <b>${esc(p.code)}</b> in the bot instead.</i>\n\n` +
    `<i>Change terms: /partnerterms ${esc(p.code)} 300 200 20 400</i>`,
    [[{ text: '🤝 Partners', callback_data: 'admin:partners' }]]);
}

const PARTNER_DEFAULT_REWARD = 300;
const PARTNER_DEFAULT_DISCOUNT = 200;
function newClaimToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => REF_ALPHABET[b % REF_ALPHABET.length]).join('');
}

async function adminCreatePartner(chatId, code, label) {
  code = code.toUpperCase();
  if (!PARTNER_CODE_RE.test(code)) {
    await sendText(chatId, '⚠️ The code must be 3–20 letters or digits, e.g. <code>EDITGROUP</code>.');
    return;
  }
  if (/^[0-9A-F]{8}([0-9A-F]{8})?$/.test(code)) {
    await sendText(chatId, '⚠️ That code looks like a Machine ID — pick a name-like code, e.g. <code>EDITGROUP</code>.');
    return;
  }
  label = String(label || '').trim().slice(0, 60) || code;
  try {
    const clash = await DB.prepare('SELECT 1 AS x FROM referral_codes WHERE code = ?').bind(code).first();
    if (clash || (await partnerByCode(code))) {
      await sendText(chatId, `⚠️ <b>${esc(code)}</b> is already in use — pick another code.`);
      return;
    }
    await DB.prepare(
      'INSERT INTO partners (code, label, claim_token, reward_etb, discount_etb) VALUES (?, ?, ?, ?, ?)'
    ).bind(code, label, newClaimToken(), PARTNER_DEFAULT_REWARD, PARTNER_DEFAULT_DISCOUNT).run();
  } catch (e) {
    await sendText(chatId, '⚠️ Could not create the partner — run <code>npm run migrate</code>, then deploy.');
    return;
  }
  await sendPartnerLinks(chatId, await partnerByCode(code), true);
}

async function adminPartnerTerms(chatId, code, reward, discount, after, tierReward) {
  const p = await partnerByCode(code);
  if (!p) { await sendText(chatId, `⚠️ No partner <b>${esc(code)}</b>. See /partners.`); return; }
  if (reward > PRICE_ETB || discount >= PRICE_ETB || (after && !tierReward) || tierReward > PRICE_ETB) {
    await sendText(chatId, `⚠️ Check the numbers: reward ≤ ${PRICE_ETB}, discount < ${PRICE_ETB}, and a tier needs both "after" and its reward.`);
    return;
  }
  await DB.prepare(
    'UPDATE partners SET reward_etb = ?, discount_etb = ?, tier_after = ?, tier_reward = ? WHERE code = ?'
  ).bind(reward, discount, after || 0, tierReward || 0, p.code).run();
  const np = await partnerByCode(p.code);
  const warn = [];
  const cost = Math.max(reward, tierReward || 0) + discount;
  if (cost > PRICE_ETB / 2) {
    warn.push(`⚠️ Reward + discount = ${money(cost)} ብር — ${Math.round((100 * cost) / PRICE_ETB)}% of the ETB ${money(PRICE_ETB)} price.`);
  }
  if (tierReward && tierReward < reward) warn.push('⚠️ The tier reward is LOWER than the normal reward — did you swap them?');
  await sendText(chatId,
    `✅ <b>${esc(np.code)}</b> terms updated\n` +
    `   before: ${partnerTermsText(p)}\n` +
    `   now: <b>${partnerTermsText(np)}</b>\n` +
    (warn.length ? warn.join('\n') + '\n' : '') +
    `<i>New orders use these terms; orders already placed keep theirs.${np.uid ? ' The partner was told.' : ''}</i>`,
    [[{ text: `📋 ${np.code}`, callback_data: `admin:partner:${np.code}` }]]);
  if (np.uid) {
    const tierAm = np.tier_after > 0 && np.tier_reward > 0
      ? `\n• ከ${np.tier_after} ሽያጭ በኋላ፦ <b>${money(np.tier_reward)} ብር</b> በሽያጭ` : '';
    const tierEn = np.tier_after > 0 && np.tier_reward > 0
      ? ` · ${money(np.tier_reward)} ብር after ${np.tier_after} sales` : '';
    await sendText(np.uid,
      '🤝 <b>የአጋር ውሎችዎ ተሻሽለዋል · Your partner terms were updated</b>\n\n' +
      `• በእያንዳንዱ የ1 ዓመት ሽያጭ፦ <b>${money(np.reward_etb)} ብር</b>${tierAm}\n` +
      `• የ1 ዓመት ገዢዎች የሚያገኙት ቅናሽ፦ <b>${money(np.discount_etb)} ብር</b> (ETB ${money(PRICE_ETB - np.discount_etb)} ይከፍላሉ)\n` +
      `<i>Per 1-year sale: ${money(np.reward_etb)} ብር${tierEn} · buyers get ${money(np.discount_etb)} ብር off (pay ETB ${money(PRICE_ETB - np.discount_etb)})</i>\n\n` +
      'ቀደም ያሉ ሽያጮች ሽልማታቸውን ይዘው ይቀጥላሉ።\n<i>Sales already made keep their rewards.</i>',
      [[{ text: '🤝 የአጋር ገጽ · Partner page', callback_data: 'ref:invite' }]]);
  }
}

// The owner records a partner's bank account (given by phone, or before they
// connect). Once connected, the partner's own saved account is used first.
async function adminPartnerBank(chatId, code, details) {
  const p = await partnerByCode(code);
  if (!p) { await sendText(chatId, `⚠️ No partner <b>${esc(code)}</b>. See /partners.`); return; }
  details = String(details || '').replace(/\s+/g, ' ').trim();
  if (details === '-') {
    await DB.prepare('DELETE FROM payout_accounts WHERE uid = ?').bind(partnerKey(p.code)).run();
    await adminPartnerCard(chatId, null, p.code);
    return;
  }
  if (details.length < 8 || details.length > 200 || (details.match(/\d/g) || []).length < 6) {
    await sendText(chatId, `⚠️ Give bank, account number and name: <code>/partnerbank ${esc(p.code)} CBE 1000123456789 Abebe Kebede</code>`);
    return;
  }
  const key = p.uid || partnerKey(p.code);
  await DB.prepare(
    `INSERT INTO payout_accounts (uid, details, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(uid) DO UPDATE SET details=excluded.details, updated_at=excluded.updated_at`
  ).bind(key, details).run();
  if (p.uid) {
    await sendText(p.uid,
      `🏦 የክፍያ አካውንትዎ ተመዝግቧል፦ <code>${esc(details)}</code>\n<i>Your payout account was recorded by our team. If it is wrong, tap below to fix it.</i>`,
      [[{ text: '🏦 የክፍያ አካውንት · Payout account', callback_data: 'ref:payout' }]]);
  }
  await adminPartnerCard(chatId, null, p.code);
}

// Delete a partner created by mistake — only while it has no sales at all
// (with sales, pause it instead: the books must keep every sale).
async function adminPartnerDelete(chatId, messageId, code, confirmed) {
  const p = await partnerByCode(code);
  if (!p) { await sendText(chatId, `⚠️ No partner <b>${esc(code)}</b>.`); return; }
  const key = partnerKey(p.code);
  const used = await DB.prepare(
    `SELECT (SELECT COUNT(*) FROM referral_rewards WHERE referrer_uid = ?) +
            (SELECT COUNT(*) FROM orders WHERE referrer_uid = ? AND status = 'pending') AS n`
  ).bind(key, key).first();
  if (used && used.n) {
    await sendText(chatId, `⚠️ <b>${esc(p.code)}</b> has sales or a pending order, so it cannot be deleted — use ⏸ Pause instead.`,
      [[{ text: `📋 ${p.code}`, callback_data: `admin:partner:${p.code}` }]]);
    return;
  }
  if (!confirmed) {
    await sendText(chatId,
      `🗑 <b>Delete ${esc(p.code)} — ${esc(p.label)}?</b>\n\nIt has no sales. Its links stop working and people who opened it are released.`,
      [[{ text: '🗑 Yes, delete', callback_data: `admin:partner-del-yes:${p.code}` },
        { text: '✖ Cancel', callback_data: `admin:partner:${p.code}` }]]);
    return;
  }
  await DB.prepare('DELETE FROM referrals WHERE code = ?').bind(p.code).run();
  await DB.prepare('DELETE FROM payout_accounts WHERE uid = ?').bind(key).run();
  await DB.prepare('DELETE FROM partners WHERE code = ?').bind(p.code).run();
  log('info', 'partner_deleted', { code: p.code });
  await sendText(chatId, `🗑 <b>${esc(p.code)}</b> deleted.`, [[{ text: '🤝 Partners', callback_data: 'admin:partners' }]]);
}

// Pay one partner from the card: shows the amount and the bank account to copy
// first; marks paid (and tells the partner) only after the second tap, and only
// if the amount is still exactly what the owner saw.
async function adminPartnerPay(chatId, messageId, cbId, code, amount) {
  const p = await partnerByCode(code);
  if (!p) return;
  const t = refTerms(await getSettings());
  const due = await payableOf(partnerKey(p.code), t);
  if (!due.etb) {
    await answerCb(cbId, 'Nothing payable right now');
    await adminPartnerCard(chatId, messageId, p.code);
    return;
  }
  if (amount != null && amount === due.etb) {
    const total = await payReferrer(partnerKey(p.code));
    await answerCb(cbId, total ? `✅ Marked paid · ${money(total)} ብር` : 'Already marked paid');
    await adminPartnerCard(chatId, messageId, p.code);
    return;
  }
  const acct = await partnerAccount(p);
  const text =
    (amount != null ? '⚠️ <b>The amount changed since you opened this</b> — check it again.\n\n' : '') +
    `💰 <b>Pay ${esc(p.code)}</b> — ${esc(p.label)}\n\n` +
    `Amount: <b>${money(due.etb)} ብር</b> (${due.n} sale${due.n === 1 ? '' : 's'}: #${esc(String(due.orders || '').split(',').join(', #'))})\n` +
    (acct ? `🏦 To: <code>${esc(acct.details)}</code>\n\n` : '🏦 ⚠️ No payout account — ask them first.\n\n') +
    `1️⃣ Transfer <b>${money(due.etb)} ብር</b> from your bank.\n` +
    '2️⃣ Then tap ✅ — it is recorded as paid' + (p.uid ? ' and the partner is told.' : '.');
  const kb = [
    [{ text: `✅ I sent ${money(due.etb)} ብር`, callback_data: `admin:partner-paid:${p.code}:${due.etb}` }],
    [{ text: '✖ Cancel', callback_data: `admin:partner:${p.code}` }],
  ];
  await answerCb(cbId, '');
  const r = messageId ? await editText(chatId, messageId, text, kb) : null;
  if (!r || !r.ok) await sendText(chatId, text, kb);
}

// New phone / new Telegram account: a fresh private link; the old connection is
// removed. Sales and money owed stay with the partner code.
async function adminPartnerReset(chatId, code) {
  const p = await partnerByCode(code);
  if (!p) { await sendText(chatId, `⚠️ No partner <b>${esc(code)}</b>. See /partners.`); return; }
  // Keep their bank account with the partner code, so payouts still have one
  // until they save it again from the new account.
  if (p.uid) {
    await DB.prepare(
      `INSERT INTO payout_accounts (uid, details, updated_at)
       SELECT ?, details, updated_at FROM payout_accounts WHERE uid = ?
       ON CONFLICT(uid) DO UPDATE SET details=excluded.details, updated_at=excluded.updated_at`
    ).bind(partnerKey(p.code), p.uid).run();
  }
  await DB.prepare('UPDATE partners SET uid = NULL, claim_token = ? WHERE code = ?').bind(newClaimToken(), p.code).run();
  try {
    await DB.prepare('UPDATE partners SET tg_username = NULL, connected_at = NULL WHERE code = ?').bind(p.code).run();
  } catch (e) { /* 0018 not applied */ }
  if (p.uid) {
    await sendText(p.uid,
      '🤝 የአጋር ገጽዎ ወደ አዲስ የቴሌግራም አካውንት እየተዛወረ ነው። ሽያጮችዎና የሚከፈልዎ ገንዘብ አይጠፉም።\n' +
      '<i>Your partner page is being moved to a new Telegram account. Your sales and money owed are kept.</i>');
  }
  await sendText(chatId, `♻ <b>${esc(p.code)}</b>: the old connection is removed. Sales and money owed stay. Send the new private link below to the partner.`);
  await sendPartnerLinks(chatId, await partnerByCode(p.code), false);
}

async function adminPartnerName(chatId, code, label) {
  const p = await partnerByCode(code);
  if (!p) { await sendText(chatId, `⚠️ No partner <b>${esc(code)}</b>. See /partners.`); return; }
  label = String(label || '').trim().slice(0, 60);
  if (!label) { await sendText(chatId, '⚠️ Give the new name after the code.'); return; }
  await DB.prepare('UPDATE partners SET label = ? WHERE code = ?').bind(label, p.code).run();
  await sendText(chatId, `✅ <b>${esc(p.code)}</b> is now called <b>${esc(label)}</b>.`);
}

const PAYOUT_PROMPT =
  '🏦 <b>የክፍያ አካውንት · Payout account</b>\n\n' +
  'ሽልማትዎ የሚላክበትን ባንክ፣ የአካውንት ቁጥር እና የአካውንት ስም በአንድ መልዕክት ይላኩ፦\n' +
  'ለምሳሌ፦ <code>CBE 1000123456789 Abebe Kebede</code>\n' +
  '<i>Send your bank, account number and account name in one message.</i>';

async function savePayoutAccount(uid, chatId, text) {
  const details = String(text || '').replace(/\s+/g, ' ').trim();
  const digits = (details.match(/\d/g) || []).length;
  // A lone Machine ID / key pasted by mistake is not a bank account.
  const looksLikeId = /^[0-9a-f]{8}([0-9a-f]{8})?$/i.test(details) || /^AMH-/i.test(details);
  if (details.length < 8 || details.length > 200 || digits < 6 || looksLikeId || !/[^\d\s]/.test(details)) {
    await sendText(chatId,
      '⚠️ ባንክ፣ የአካውንት ቁጥር እና ስም በአንድ መልዕክት ይላኩ (ለምሳሌ፦ <code>CBE 1000123456789 Abebe Kebede</code>)።\n' +
      '<i>Please send the bank, account number and name in one message.</i>',
      [[{ text: '⬅ ተመለስ · Back', callback_data: 'ref:invite' }]]);
    return;
  }
  const old = await DB.prepare('SELECT details FROM payout_accounts WHERE uid = ?').bind(String(uid)).first();
  await DB.prepare(
    `INSERT INTO payout_accounts (uid, details, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(uid) DO UPDATE SET details=excluded.details, updated_at=excluded.updated_at`
  ).bind(String(uid), details).run();
  await setFsm(uid, null);
  // A partner's bank account decides where real money goes: the owner sees
  // every addition or change (a stolen phone cannot quietly redirect payouts).
  const partner = await partnerByUid(uid);
  if (partner && (!old || old.details !== details)) {
    for (const adm of adminUids()) {
      await sendText(adm,
        `🏦 Partner <b>${esc(partner.code)}</b> (${esc(partner.label)}) ${old ? 'CHANGED' : 'added'} their payout account:\n` +
        (old ? `   old: <code>${esc(old.details)}</code>\n` : '') +
        `   new: <code>${esc(details)}</code>\n` +
        (old ? '<i>If you did not expect this, call the partner before paying.</i>' : ''),
        [[{ text: `📋 ${partner.code}`, callback_data: `admin:partner:${partner.code}` }]]);
    }
  }
  await sendText(chatId,
    `✅ ተመዝግቧል፦ <code>${esc(details)}</code>\n<i>Saved — rewards will be sent to this account.</i>`,
    [[{ text: '🎁 ጓደኛ ይጋብዙ · Invite friends', callback_data: 'ref:invite' }]]);
}

// Buyer-side buttons: ref:invite, ref:payout
async function handleRefCallback(data, cbId, fromUid, chatId, messageId) {
  await answerCb(cbId, '');
  const action = data.split(':')[1];
  if (action === 'invite') {
    const s = await getFsm(fromUid);
    if (s && s.step === 'payout') await setFsm(fromUid, null);   // leaving the payout prompt
    await showInvite(fromUid, chatId, messageId);
  } else if (action === 'payout') {
    await setFsm(fromUid, { step: 'payout' });
    await sendText(chatId, PAYOUT_PROMPT, [[{ text: '⬅ ተመለስ · Back', callback_data: 'ref:invite' }]]);
  } else if (action === 'sales') {
    await showMySales(fromUid, chatId, messageId);
  }
}

// A partner's (or referrer's) own sales: date, reward and when it is paid.
// Only order numbers — never who bought.
async function showMySales(uid, chatId, messageId) {
  const partner = await partnerByUid(uid);
  const key = partner ? partnerKey(partner.code) : String(uid);
  const t = refTerms(await getSettings());
  const rows = (await DB.prepare(
    `SELECT order_id, earned_at, amount_etb, status, paid_at, date(earned_at, ?) AS payable_on
     FROM referral_rewards WHERE referrer_uid = ? ORDER BY order_id DESC LIMIT 20`
  ).bind(`+${t.hold} days`, key).all()).results || [];
  const lines = rows.map((r) => {
    const state = r.status === 'paid' ? `✅ ተከፍሏል ${fmtDate(r.paid_at)}`
      : r.status === 'cancelled' ? '🚫 ተሰርዟል (ተመላሽ)'
        : `⏳ ${fmtDate(r.payable_on)} ይከፈላል`;
    return `#${r.order_id} · ${fmtDate(r.earned_at)} · <b>${money(r.amount_etb)} ብር</b> · ${state}`;
  });
  const text = '📄 <b>ሽያጮቼ · My sales</b>' + (rows.length === 20 ? ' (የመጨረሻዎቹ 20 · latest 20)' : '') + '\n\n' +
    (lines.length ? lines.join('\n') : 'እስካሁን ሽያጭ የለም።\n<i>No sales yet.</i>') + '\n\n' +
    '<i>✅ paid · ⏳ payable on that date · 🚫 cancelled (refund)</i>';
  const kb = [[{ text: '⬅ ተመለስ · Back', callback_data: 'ref:invite' }]];
  const r = messageId ? await editText(chatId, messageId, text, kb) : null;
  if (!r || !r.ok) await sendText(chatId, text, kb);
}

// ── referral programme: owner side ─────────────────────────────────────────
async function adminReferrals(chatId, messageId) {
  const t = refTerms(await getSettings());
  let body;
  let ready = { n: 0, etb: 0, people: 0 };
  try {
    const cut = refCutoff(t);
    ready = await DB.prepare(
      "SELECT COUNT(*) AS n, COALESCE(SUM(amount_etb),0) AS etb, COUNT(DISTINCT referrer_uid) AS people " +
      "FROM referral_rewards WHERE status='earned' AND earned_at <= datetime('now', ?)").bind(cut).first();
    const waiting = await DB.prepare(
      "SELECT COALESCE(SUM(amount_etb),0) AS etb FROM referral_rewards WHERE status='earned' AND earned_at > datetime('now', ?)")
      .bind(cut).first();
    const paid = await DB.prepare("SELECT COALESCE(SUM(amount_etb),0) AS etb FROM referral_rewards WHERE status='paid'").first();
    const sold = await DB.prepare("SELECT COUNT(*) AS n FROM referral_rewards WHERE status IN ('earned','paid')").first();
    const links = await DB.prepare('SELECT COUNT(*) AS n FROM referral_codes').first();
    const invited = await DB.prepare('SELECT COUNT(*) AS n FROM referrals').first();
    body =
      `🔗 Links shared: ${links.n} · 👥 friends invited: ${invited.n} · 🛒 bought: ${sold.n}\n` +
      `💰 Ready to pay: <b>${money(ready.etb)} ብር</b> (${ready.people} people)\n` +
      `⏳ Waiting (inside the ${t.hold}-day refund window): ${money(waiting.etb)} ብር\n` +
      `✅ Paid so far: ${money(paid.etb)} ብር`;
  } catch (e) {
    body = '⚠️ Referral tables are missing — run <code>npm run migrate</code>, then deploy.';
  }
  const text =
    `🎁 <b>Referrals · ${t.on ? '🟢 ON' : '⚪ OFF'}</b>\n\n` +
    `Friend discount: <b>${money(t.discount)} ብር</b> (friend pays ETB ${money(PRICE_ETB - t.discount)})\n` +
    `Reward: <b>${money(t.reward)} ብር</b> per sale · paid <b>${t.hold} days</b> after the sale\n\n` +
    body + '\n\n' +
    '⚙ Change: <code>/refdiscount 200</code> · <code>/refreward 300</code> · <code>/refhold 14</code>\n' +
    (t.on
      ? '<i>Turning it OFF stops new links and discounts at once. Rewards already earned stay owed and listed here.</i>'
      : '<i>While OFF nobody gets a link or a discount. Rewards already earned stay owed and listed here.</i>');
  const kb = [[{ text: t.on ? '⚪ Turn OFF' : '🟢 Turn ON', callback_data: 'admin:ref-toggle' }]];
  if (ready.n) kb.push([{ text: `💰 Pay rewards (${ready.people} · ${money(ready.etb)} ብር)`, callback_data: 'admin:ref-pay' }]);
  if (t.on) kb.push([{ text: '📣 Announce to buyers', callback_data: 'admin:ref-announce' }]);
  kb.push([{ text: '🤝 Partners (groups & channels)', callback_data: 'admin:partners' }]);
  kb.push([{ text: '🛠 Admin', callback_data: 'admin:panel' }]);
  const r = messageId ? await editText(chatId, messageId, text, kb) : null;
  if (!r || !r.ok) await sendText(chatId, text, kb);
}

async function adminRefPayList(chatId, messageId) {
  const t = refTerms(await getSettings());
  let list = [];
  try {
    const { results } = await DB.prepare(
      `SELECT r.referrer_uid AS uid, SUM(r.amount_etb) AS total, COUNT(*) AS n,
              GROUP_CONCAT(r.order_id) AS orders,
              COALESCE(
                (SELECT details FROM payout_accounts pa WHERE pa.uid =
                   (SELECT p.uid FROM partners p WHERE 'partner:' || p.code = r.referrer_uid)),
                (SELECT details FROM payout_accounts pa2 WHERE pa2.uid = r.referrer_uid)) AS acct,
              COALESCE((SELECT '🤝 ' || p2.label FROM partners p2 WHERE 'partner:' || p2.code = r.referrer_uid),
                       (SELECT name FROM customers c WHERE c.uid = r.referrer_uid LIMIT 1)) AS name
       FROM referral_rewards r
       WHERE r.status = 'earned' AND r.earned_at <= datetime('now', ?)
       GROUP BY r.referrer_uid ORDER BY total DESC LIMIT 20`
    ).bind(refCutoff(t)).all();
    list = results || [];
  } catch (e) { /* tables missing: shown as nothing to pay */ }
  const show = async (text, kb) => {
    const r = messageId ? await editText(chatId, messageId, text, kb) : null;
    if (!r || !r.ok) await sendText(chatId, text, kb);
  };
  if (!list.length) {
    await show(`💰 <b>Nothing to pay right now.</b>\n\nA reward becomes payable ${t.hold} days after the friend's purchase.`,
      [[{ text: '🎁 Referrals', callback_data: 'admin:ref' }]]);
    return;
  }
  const lines = list.map((p, i) =>
    `${i + 1}. <b>${esc(p.name || 'buyer')}</b> (id ${esc(p.uid)}) — <b>${money(p.total)} ብር</b> · order #${esc(String(p.orders).split(',').join(', #'))}\n` +
    (p.acct ? `   🏦 <code>${esc(p.acct)}</code>` : '   ⚠️ no payout account yet'));
  const kb = list.map((p) => [p.acct
    ? { text: `✅ Paid ${p.name || p.uid} · ${money(p.total)} ብር`, callback_data: `admin:ref-paid:${p.uid}` }
    : { text: `📩 Ask ${p.name || p.uid} for an account`, callback_data: `admin:ref-ask:${p.uid}` }]);
  kb.push([{ text: '🎁 Referrals', callback_data: 'admin:ref' }]);
  await show(`💰 <b>Rewards ready to pay</b> (older than ${t.hold} days)\n\n` + lines.join('\n\n') +
    '\n\n<i>Transfer each amount from your bank, then tap ✅ Paid. The referrer is told automatically.</i>', kb);
}

async function adminRefMarkPaid(chatId, messageId, cbId, uid) {
  // Only what is payable right now (payReferrer), so a reward still inside the
  // refund window is never marked paid by accident.
  const total = await payReferrer(uid);
  await answerCb(cbId, total ? `✅ Marked paid · ${money(total)} ብር` : 'Already marked paid');
  await adminRefPayList(chatId, messageId);
}

// Ready-made announcement the owner can send (it goes through the normal
// broadcast preview: Buyers only / Everyone / Cancel).
function referralAnnouncement(t) {
  return (
    '🎁 <b>አዲስ፦ ጓደኛ ይጋብዙ፣ ሽልማት ያግኙ!</b>\n\n' +
    'ጓደኛዎ በእርስዎ ሊንክ አማርኛ ካፕሽን ፕሮን ሲገዛ፦\n' +
    (t.discount > 0 ? `• ጓደኛዎ <b>${money(t.discount)} ብር ቅናሽ</b> ያገኛል\n` : '') +
    `• እርስዎ <b>${money(t.reward)} ብር</b> ያገኛሉ\n\n` +
    'የእርስዎን ሊንክ ለማግኘት /invite ይጫኑ።\n\n' +
    '<i>New: invite friends. ' +
    (t.discount > 0 ? `Your friend gets ${money(t.discount)} ብር off and ` : '') +
    `you earn ${money(t.reward)} ብር for each friend who buys. Tap /invite for your link.</i>`
  );
}

// Once a month (checked by the 6-hour cron): tell the owner when rewards are
// payable, so payouts happen in one short session instead of one by one.
async function remindReferralPayouts() {
  try {
    const s = await getSettings();
    const month = new Date().toISOString().slice(0, 7);
    if (s.referral_last_reminder === month) return;
    const t = refTerms(s);
    const ready = await DB.prepare(
      "SELECT COUNT(DISTINCT referrer_uid) AS people, COALESCE(SUM(amount_etb),0) AS etb " +
      "FROM referral_rewards WHERE status='earned' AND earned_at <= datetime('now', ?)").bind(refCutoff(t)).first();
    if (!ready || !ready.etb) return;
    await setSetting('referral_last_reminder', month);
    for (const adm of adminUids()) {
      await sendText(adm,
        `💰 <b>Referral rewards ready to pay:</b> ${money(ready.etb)} ብር to ${ready.people} people.`,
        [[{ text: '💰 Pay rewards', callback_data: 'admin:ref-pay' }]]);
      await sleep(90);
    }
  } catch (e) {
    log('warn', 'referral_reminder_skipped', { err: String((e && e.message) || e) });
  }
}

// ── partner management centre (owner) ───────────────────────────────────────
// One card per partner with everything the owner needs — identity, terms, bank
// account, performance, each sale with its reward status, payout history — and
// every action as a button. Two-way messages, monthly statements, private notes.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  return m ? `${parseInt(m[3], 10)} ${MONTHS[parseInt(m[2], 10) - 1]} ${m[1]}` : '—';
}
function fmtMonth(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
  return m ? `${MONTHS[parseInt(m[2], 10) - 1]} ${m[1]}` : ym;
}

// Everything the card and the monthly statement need, in one place.
async function partnerFacts(p) {
  const key = partnerKey(p.code);
  const t = refTerms(await getSettings());
  const cut = refCutoff(t);
  const opened = await DB.prepare('SELECT COUNT(*) AS n FROM referrals WHERE code = ?').bind(p.code).first();
  const st = await rewardStats(key);
  const money2 = await DB.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN r.status='earned' AND r.earned_at <= datetime('now', ?) THEN r.amount_etb ELSE 0 END), 0) AS payable,
       MIN(CASE WHEN r.status='earned' AND r.earned_at > datetime('now', ?) THEN date(r.earned_at, ?) END) AS next_date,
       COALESCE(SUM(CASE WHEN r.status='earned' AND r.earned_at > datetime('now', ?) THEN r.amount_etb ELSE 0 END), 0) AS waiting,
       MAX(CASE WHEN r.status IN ('earned','paid') THEN r.earned_at END) AS last_sale,
       COUNT(r.order_id) AS reward_rows,
       COALESCE(SUM(CASE WHEN r.status IN ('earned','paid') THEN s.amount_etb ELSE 0 END), 0) AS revenue
     FROM referral_rewards r LEFT JOIN sales s ON s.order_id = r.order_id
     WHERE r.referrer_uid = ?`
  ).bind(cut, cut, `+${t.hold} days`, cut, key).first();
  const acct = await partnerAccount(p);
  const pt = await partnerTerms(p);
  return { t, st, pt, acct, openedN: opened ? opened.n : 0, ...(money2 || {}) };
}

async function adminPartnerCard(chatId, messageId, code) {
  const p = await partnerByCode(code);
  if (!p) { await sendText(chatId, `⚠️ No partner <b>${esc(code)}</b>. See /partners.`); return; }
  const f = await partnerFacts(p);
  const key = partnerKey(p.code);
  const sales = (await DB.prepare(
    `SELECT r.order_id, r.earned_at, r.amount_etb AS reward, r.status, r.paid_at, s.amount_etb AS price,
            date(r.earned_at, ?) AS payable_on, (r.earned_at <= datetime('now', ?)) AS payable_now
     FROM referral_rewards r LEFT JOIN sales s ON s.order_id = r.order_id
     WHERE r.referrer_uid = ? ORDER BY r.order_id DESC LIMIT 8`
  ).bind(`+${f.t.hold} days`, refCutoff(f.t), key).all()).results || [];
  const payouts = (await DB.prepare(
    `SELECT paid_at, SUM(amount_etb) AS etb, COUNT(*) AS n FROM referral_rewards
     WHERE referrer_uid = ? AND status = 'paid' GROUP BY paid_at ORDER BY paid_at DESC LIMIT 6`
  ).bind(key).all()).results || [];
  const conv = f.openedN ? Math.round((100 * f.st.bought) / f.openedN) : 0;
  const who = p.uid
    ? `👤 Telegram: ${p.tg_username ? esc(p.tg_username) + ' · ' : ''}id <code>${esc(p.uid)}</code> · connected ${fmtDate(p.connected_at)}`
    : '👤 ⏳ <b>Not connected yet</b> — send them the private link (📨 Links). Sales still count and wait for them.';
  const tierLine = p.tier_after > 0 && p.tier_reward > 0
    ? ` · ${money(p.tier_reward)} after ${p.tier_after} sales (${f.pt.tier ? '🏆 reached' : `now ${f.pt.sold}/${p.tier_after}`})`
    : '';
  const saleLines = sales.length
    ? sales.map((r) => {
      const state = r.status === 'paid' ? `✅ paid ${fmtDate(r.paid_at)}`
        : r.status === 'cancelled' ? '🚫 cancelled (refund/revoke)'
          : r.payable_now ? '💰 payable now' : `⏳ payable ${fmtDate(r.payable_on)}`;
      return `   #${r.order_id} · ${fmtDate(r.earned_at)} · ETB ${money(r.price || 0)} → ${money(r.reward)} ብር · ${state}`;
    }).join('\n')
    : '   (no sales yet)';
  const payoutLines = payouts.length
    ? payouts.map((x) => `   ${fmtDate(x.paid_at)} — <b>${money(x.etb)} ብር</b> (${x.n} sale${x.n === 1 ? '' : 's'})`).join('\n')
    : '   (none yet)';
  const text =
    `🤝 <b>${esc(p.code)}</b> — ${esc(p.label)} · ${p.active ? '🟢 Active' : '⏸ Paused'}\n` +
    `${who}\n` +
    `📅 Partner since ${fmtDate(p.created_at)}` + (f.last_sale ? ` · last sale ${fmtDate(f.last_sale)}` : '') + '\n' +
    `📋 Terms: <b>${money(p.reward_etb)} ብር</b>/sale · buyer −${money(p.discount_etb)} ብር (pays ETB ${money(PRICE_ETB - p.discount_etb)})${tierLine}\n` +
    `   months: ${partnerPlanRows(f.pt.discount, f.pt.reward).slice(0, -1).map((x) => `${x.en} ${money(x.price)} → ${money(x.reward)} ብር`).join(' · ')}\n` +
    (f.acct
      ? `🏦 Bank: <code>${esc(f.acct.details)}</code> (${f.acct.byOwner ? 'entered by you' : 'updated'} ${fmtDate(f.acct.updated_at)})\n`
      : `🏦 Bank: ⚠️ no payout account yet — ${p.uid ? 'ask them (✉️) or' : ''} set it: <code>/partnerbank ${esc(p.code)} …</code>\n`) +
    (p.note ? `📝 Note: <i>${esc(p.note)}</i>\n` : '') +
    '\n<b>📊 Performance</b>\n' +
    `   Opened ${f.openedN} · bought ${f.st.bought} (${conv}%) · this month ${f.st.month_n} (${money(f.st.month_etb)} ብር)\n` +
    `   Revenue they brought: <b>ETB ${money(f.revenue || 0)}</b>\n` +
    '\n<b>💰 Rewards</b>\n' +
    `   Earned ${money(f.st.earned)} · paid ${money(f.st.paid)} · owed <b>${money(f.st.owed)} ብር</b>\n` +
    `   → payable now <b>${money(f.payable || 0)} ብር</b>` +
    (f.waiting ? ` · ${money(f.waiting)} ብር on ${fmtDate(f.next_date)}` : '') + '\n' +
    '\n<b>🛒 Latest sales</b>\n' + saleLines + '\n' +
    '\n<b>💸 Payouts</b>\n' + payoutLines;
  const c = p.code;
  const kb = [
    [p.active
      ? { text: '⏸ Pause', callback_data: `admin:partner-pause:${c}` }
      : { text: '▶ Resume', callback_data: `admin:partner-toggle:${c}:card:tell` },
    ...(f.payable && f.acct ? [{ text: `💰 Pay ${money(f.payable)} ብር`, callback_data: `admin:partner-pay:${c}` }] : [])],
    [{ text: '✉️ Message', callback_data: `admin:partner-msg:${c}` },
      { text: '📊 Send report', callback_data: `admin:partner-report:${c}` }],
    [{ text: '📄 All sales', callback_data: `admin:partner-sales:${c}` },
      { text: '📨 Links', callback_data: `admin:partner-links:${c}` }],
    [{ text: '📝 Note / terms help', callback_data: `admin:partner-help:${c}` },
      { text: '♻ New phone', callback_data: `admin:partner-reset:${c}` }],
    ...(f.reward_rows ? [] : [[{ text: '🗑 Delete (no sales)', callback_data: `admin:partner-del:${c}` }]]),
    [{ text: '🤝 Partners', callback_data: 'admin:partners' }, { text: '🛠 Admin', callback_data: 'admin:panel' }],
  ];
  const r = messageId ? await editText(chatId, messageId, text, kb) : null;
  if (!r || !r.ok) await sendText(chatId, text, kb);
}

// Every sale of one partner (bookkeeping / dispute answers).
async function adminPartnerSales(chatId, code) {
  const p = await partnerByCode(code);
  if (!p) return;
  const rows = (await DB.prepare(
    `SELECT r.order_id, r.earned_at, r.amount_etb AS reward, r.status, r.paid_at, s.amount_etb AS price
     FROM referral_rewards r LEFT JOIN sales s ON s.order_id = r.order_id
     WHERE r.referrer_uid = ? ORDER BY r.order_id`
  ).bind(partnerKey(p.code)).all()).results || [];
  if (!rows.length) { await sendText(chatId, `📄 <b>${esc(p.code)}</b>: no sales yet.`); return; }
  let chunk = `📄 <b>${esc(p.code)} — all sales (${rows.length})</b>\n\n<pre>order\tdate\tprice\treward\tstatus\n`;
  for (const r of rows) {
    const line = esc(`${r.order_id}\t${String(r.earned_at).slice(0, 10)}\t${r.price || 0}\t${r.reward}\t${r.status}${r.paid_at ? ' ' + String(r.paid_at).slice(0, 10) : ''}`);
    if (chunk.length + line.length > 3500) { await sendText(chatId, chunk + '</pre>'); chunk = '<pre>'; }
    chunk += line + '\n';
  }
  await sendText(chatId, chunk + '</pre>', [[{ text: `📋 ${p.code}`, callback_data: `admin:partner:${p.code}` }]]);
}

// Statement for the partner: one month's sales plus all-time money.
async function partnerStatement(p, ym, t) {
  // Two queries only: the monthly run sends many of these in one request.
  const f = { t, st: await rewardStats(partnerKey(p.code)) };
  const m = await DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount_etb), 0) AS etb FROM referral_rewards
     WHERE referrer_uid = ? AND status IN ('earned','paid') AND strftime('%Y-%m', earned_at) = ?`
  ).bind(partnerKey(p.code), ym).first();
  return (
    `📊 <b>የወር ሪፖርት · Monthly report</b> — ${esc(p.label)}\n<b>${fmtMonth(ym)}</b>\n\n` +
    `🛒 ሽያጭ፦ <b>${m.n}</b> · ያገኙት፦ <b>${money(m.etb)} ብር</b>\n<i>Sales: ${m.n} · earned ${money(m.etb)} ብር</i>\n\n` +
    `💰 በአጠቃላይ፦ ያገኙት ${money(f.st.earned)} · የተከፈለ ${money(f.st.paid)} · የሚከፈልዎ <b>${money(f.st.owed)} ብር</b>\n` +
    `<i>All time: earned ${money(f.st.earned)} · paid ${money(f.st.paid)} · owed ${money(f.st.owed)} ብር</i>\n` +
    (f.st.owed
      ? `💸 የሚከፈልዎ በወሩ ክፍያ ከ${f.t.hold} ቀን በኋላ ይላካል።\n<i>Money owed is sent in the monthly payout, ${f.t.hold} days after each sale.</i>\n`
      : '') +
    `\n🔗 <code>${refLink(p.code)}</code>\nስላጋሩን እናመሰግናለን! 🙏 <i>Thank you for sharing us!</i>`
  );
}

async function sendPartnerStatement(p, ym, t) {
  if (!p.uid) return false;
  t = t || refTerms(await getSettings());
  const r = await sendText(p.uid, await partnerStatement(p, ym, t),
    [[{ text: '🤝 የአጋር ገጽ · Partner page', callback_data: 'ref:invite' }]]);
  return !!(r && r.ok);
}

// 1st of the month (6-hour cron): last month's statement to every connected
// partner. The first run after deploy only records the month (no old report).
// At most PARTNER_REPORTS_PER_RUN per run (Workers' 50-query / 50-subrequest
// limit); the rest go out on the next runs, each partner exactly once.
const PARTNER_REPORTS_PER_RUN = 10;
async function sendMonthlyPartnerReports() {
  try {
    const s = await getSettings();
    const month = new Date().toISOString().slice(0, 7);
    if (s.partner_report_month === month) return;
    if (!s.partner_report_month) { await setSetting('partner_report_month', month); return; }
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    const last = d.toISOString().slice(0, 7);
    const [doneMonth, doneList] = String(s.partner_report_done || '').split('|');
    const done = new Set(doneMonth === month ? String(doneList || '').split(',').filter(Boolean) : []);
    const { results } = await DB.prepare('SELECT * FROM partners WHERE uid IS NOT NULL ORDER BY code').all();
    const todo = (results || []).filter((p) => !done.has(p.code));
    const t = refTerms(s);
    for (const p of todo.slice(0, PARTNER_REPORTS_PER_RUN)) {
      done.add(p.code);   // once each, even if Telegram refuses (blocked bot)
      await sendPartnerStatement(p, last, t);
      await sleep(90);
    }
    if (todo.length <= PARTNER_REPORTS_PER_RUN) await setSetting('partner_report_month', month);
    else await setSetting('partner_report_done', `${month}|${[...done].join(',')}`);
  } catch (e) {
    log('warn', 'partner_reports_skipped', { err: String((e && e.message) || e) });
  }
}

// Owner → partner message (✉️ button, or /pmsg CODE text).
async function messagePartner(chatId, code, text) {
  const p = await partnerByCode(code);
  if (!p) { await sendText(chatId, `⚠️ No partner <b>${esc(code)}</b>.`); return; }
  if (!p.uid) { await sendText(chatId, `⚠️ <b>${esc(p.code)}</b> has not connected yet — send them the private link first.`); return; }
  const r = await sendText(p.uid,
    `📩 <b>ከአማርኛ ካፕሽን ፕሮ · From Amharic Captions Pro</b>\n\n${esc(text)}`,
    [[{ text: '🤝 የአጋር ገጽ · Partner page', callback_data: 'ref:invite' }]]);
  await sendText(chatId, r && r.ok
    ? `✅ Sent to <b>${esc(p.code)}</b>${p.tg_username ? ' (' + esc(p.tg_username) + ')' : ''}.`
    : '⚠️ Telegram could not deliver it (they may have blocked the bot).',
  [[{ text: `📋 ${p.code}`, callback_data: `admin:partner:${p.code}` }]]);
}

// Owner → free-trial user (1.69): ✉️ on the Trial card and on a problem
// report. Their next messages in the next 3 days come back to the owner.
const TRIAL_REPLY_SECONDS = 3 * 86400;
async function messageTrialUser(chatId, mid, text) {
  const g = isValidMid(mid) ? await trialGrant(mid) : null;
  if (!g || !g.uid) { await sendText(chatId, '⚠️ No Telegram account is linked to that computer.'); return; }
  const r = await sendText(g.uid,
    `📩 <b>ከአማርኛ ካፕሽን ፕሮ ድጋፍ · From Amharic Captions Pro support</b>\n\n${esc(text)}\n\n` +
    '<i>እዚሁ ይመልሱ — ቡድኑ ያነበዋል። · Reply here — the team reads it.</i>');
  if (r && r.ok) await kvPut('treply:' + g.uid, mid, TRIAL_REPLY_SECONDS);
  await sendText(chatId, r && r.ok
    ? `✅ Sent to <b>${esc(g.name || g.uid)}</b>. Their reply comes here.`
    : '⚠️ Telegram could not deliver it (they may have blocked the bot).',
  [[{ text: '👤 Trial card', callback_data: 'admin:tgcardn:' + mid }]]);
}
async function forwardFromTrialUser(mid, chatId, text, from) {
  const name = (from && (from.username ? '@' + from.username : from.first_name)) || '';
  for (const adm of adminUids()) {
    await sendText(adm,
      `📨 <b>Reply from ${esc(name || 'a free-trial user')}</b> · <code>${esc(mid)}</code>\n\n${esc(text)}`,
      [[{ text: '✉️ Reply', callback_data: 'admin:tgmsg:' + mid }, { text: '👤 Trial card', callback_data: 'admin:tgcardn:' + mid }]]);
  }
  await sendText(chatId, '✅ መልዕክትዎ ለቡድኑ ደርሷል።\n<i>Your message was sent to the team.</i>');
}

// Partner → owner: a connected partner's free text goes to the owner.
async function forwardFromPartner(p, chatId, text, username) {
  for (const adm of adminUids()) {
    await sendText(adm,
      `📨 <b>From partner ${esc(p.code)}</b> (${esc(p.label)}${username ? ' · @' + esc(username) : ''}):\n\n${esc(text)}`,
      [[{ text: `✉️ Reply`, callback_data: `admin:partner-msg:${p.code}` }, { text: `📋 ${p.code}`, callback_data: `admin:partner:${p.code}` }]]);
  }
  await sendText(chatId, '✅ መልዕክትዎ ለቡድኑ ደርሷል።\n<i>Your message was sent to the team.</i>',
    [[{ text: '🤝 የአጋር ገጽ · Partner page', callback_data: 'ref:invite' }]]);
}

async function adminPartnerNote(chatId, code, note) {
  const p = await partnerByCode(code);
  if (!p) { await sendText(chatId, `⚠️ No partner <b>${esc(code)}</b>.`); return; }
  const v = String(note || '').trim().slice(0, 300);
  try {
    await DB.prepare('UPDATE partners SET note = ? WHERE code = ?').bind(v === '-' ? null : v, p.code).run();
  } catch (e) {
    await sendText(chatId, '⚠️ Run <code>npm run migrate</code>, then deploy.');
    return;
  }
  await adminPartnerCard(chatId, null, p.code);
}

// Pay everything payable for one referrer key; tells the recipient. → total
async function payReferrer(key) {
  const t = refTerms(await getSettings());
  const { results } = await DB.prepare(
    `UPDATE referral_rewards SET status='paid', paid_at=datetime('now')
     WHERE referrer_uid = ? AND status = 'earned' AND earned_at <= datetime('now', ?)
     RETURNING amount_etb`
  ).bind(String(key), refCutoff(t)).all();
  const total = (results || []).reduce((a, r) => a + (r.amount_etb || 0), 0);
  if (!total) return 0;
  const to = await recipientOf(key);
  if (to) {
    const acct = await accountOf(key);
    await sendText(to,
      `💸 <b>${money(total)} ብር ተልኮልዎታል!</b>` + (acct ? ` ወደ፦ <code>${esc(acct.details)}</code>` : '') + '\n' +
      `<i>Your referral reward of ${money(total)} ብር has been sent. Thank you for recommending us!</i>`);
  }
  log('info', 'referral_paid', { uid: key, total });
  return total;
}

// ── message senders (never throw: an outbound failure must not abort the
// ─────────────────── handler or bubble up into a Telegram 500 retry loop) ──
function safeSend(promise) { return promise.catch(() => ({ ok: false })); }
// Safety net: a formatting mistake (a bare "&" or "<") makes Telegram refuse
// the WHOLE message, and the screen silently never appears. Retry the same
// words as plain text so a screen can never go missing over formatting.
const refusedFormatting = (r) => !!(r && !r.ok && /parse entities/i.test(String(r.description || '')));
function plainText(html) {
  return String(html).replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}
async function sendText(chatId, text, kb) {
  // 1.77: a free trial taken on the computer, before Telegram ('pc:<mid>'),
  // has no chat to write to.
  if (isPcUid(chatId)) return null;
  const params = { chat_id: chatId, text, parse_mode: 'HTML' };
  if (kb) params.reply_markup = { inline_keyboard: kb };
  const r = await safeSend(tg(TOKEN, 'sendMessage', params));
  if (!refusedFormatting(r)) return r;
  log('error', 'html_refused', { method: 'sendMessage', err: r.description });
  delete params.parse_mode;
  return safeSend(tg(TOKEN, 'sendMessage', { ...params, text: plainText(text) }));
}
// Edit a message in place. Order cards with the payment screenshot are photo /
// document messages: they have a CAPTION, not text, and editMessageText is
// refused on them — Approve / Decline then changed nothing on screen. So a
// refused text edit is retried as a caption edit, and failing that the result
// is sent as a new message, so every tap visibly does something.
async function editText(chatId, messageId, text, kb) {
  const params = { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML' };
  if (kb) params.reply_markup = { inline_keyboard: kb };
  let r = await safeSend(tg(TOKEN, 'editMessageText', params));
  if (refusedFormatting(r)) {
    log('error', 'html_refused', { method: 'editMessageText', err: r.description });
    const { parse_mode, ...plain } = params;
    r = await safeSend(tg(TOKEN, 'editMessageText', { ...plain, text: plainText(text) }));
  }
  if (r && !r.ok && /no text in the message/i.test(String(r.description || ''))) {
    const { text: _t, ...base } = params;
    const fits = String(text).length <= 1024;
    const capParams = fits
      ? { ...base, caption: text }
      : (({ parse_mode, ...p }) => ({ ...p, caption: plainText(text).slice(0, 1020) + '…' }))(base);
    const c = await safeSend(tg(TOKEN, 'editMessageCaption', capParams));
    if (c && c.ok) return c;
    return sendText(chatId, text, kb);
  }
  return r;
}
// Swap only the buttons on an existing message. The order card can be a PHOTO
// (the payment screenshot) as well as text, and editMessageText fails on a
// photo message — editMessageReplyMarkup works for both, which matters because
// the decline-reason picker replaces the buttons under whichever it is.
// Show the main menu, whatever state the tapped message is in.
//
// editText goes through safeSend, which swallows EVERY error and returns
// {ok:false}: editing fails on a photo message, and Telegram also rejects an
// edit whose content is unchanged. Either way nothing moved on screen and
// nobody was told — which is what "Back to menu doesn't work" looked like.
// Fall back to sending the menu so the tap always produces something visible.
async function showMenu(chatId, messageId) {
  const home = await homeScreen(chatId);
  if (messageId) {
    const r = await editText(chatId, messageId, home.text, home.kb);
    if (r && r.ok) return r;
  }
  return sendText(chatId, home.text, home.kb);
}

function editKeyboard(chatId, messageId, kb) {
  return safeSend(tg(TOKEN, 'editMessageReplyMarkup', {
    chat_id: chatId, message_id: messageId,
    reply_markup: { inline_keyboard: kb },
  }));
}

// Payment-proof card for the admin. A screenshot sent "as a file" has a
// Document file_id (BQAC…), and Telegram refuses it in sendPhoto — the admin
// used to get nothing: no card, no buttons, an empty detail view. So: photo →
// document → plain text with Telegram's reason. The buttons always arrive.
async function sendPhoto(chatId, photo, caption, kb) {
  const markup = kb ? { reply_markup: { inline_keyboard: kb } } : {};
  const r = await safeSend(tg(TOKEN, 'sendPhoto', { chat_id: chatId, photo, caption, parse_mode: 'HTML', ...markup }));
  if (r && r.ok) return r;
  const d = await safeSend(tg(TOKEN, 'sendDocument', { chat_id: chatId, document: photo, caption, parse_mode: 'HTML', ...markup }));
  if (d && d.ok) return d;
  const why = String((r && r.description) || (d && d.description) || 'unknown');
  log('error', 'proof_send_failed', { photo: r && r.description, document: d && d.description });
  const t = await sendText(chatId,
    caption + `\n\n⚠️ <i>Screenshot could not be shown (${esc(why)}).</i>`, kb);
  if (t && t.ok) return t;
  // Last resort: the caption itself was refused (bad HTML) — send it as plain text.
  return safeSend(tg(TOKEN, 'sendMessage', {
    chat_id: chatId,
    text: String(caption).replace(/<[^>]+>/g, '') + `\n\n⚠️ Screenshot could not be shown (${why}).`,
    ...markup,
  }));
}
function answerCb(id, text) {
  return safeSend(tg(TOKEN, 'answerCallbackQuery', { callback_query_id: id, text: text || '' }));
}

// One-time reply keyboard hint for the Machine ID prompt (a cheap affordance —
// the keyboard vanishes after the first tap thanks to one_time_keyboard).
// Kept only so the old reply-keyboard button still works for anyone who has
// one stuck in their chat from a previous version.
const MACHINE_ID_HINT_KEY = '📍 Show me where to find my Machine ID';

// Where the Machine ID really is (panel/index.html, section-license). Keep in
// step with the panel's wording: "ፈቃድ ይግዙ" (lic.buy), "👇 ይቅዱ · ከክፍያው ጋር
// ይላኩ" (lic.copyLabel), "📋 ቅዳ" (lic.copy).
function midHelpText() {
  return (
    '📍 <b>Machine ID የት ነው? / Where is my Machine ID?</b>\n\n' +
    '<b>ቀላሉ መንገድ፦</b> በፓነሉ ላይ <b>«ፈቃድ ይግዙ»</b> ይጫኑ — ቦቱ ከMachine ID ዎ ጋር ይከፈታል፣ መጻፍ አያስፈልግዎትም።\n' +
    '<i>Easiest: press “Buy a license” in the panel — this bot opens with your Machine ID already filled in.</i>\n\n' +
    '<b>ወይም፦</b> Window → Extensions → Amharic Captions Pro ይክፈቱ። ከፓነሉ ግርጌ «👇 ይቅዱ · ከክፍያው ጋር ይላኩ» ስር ያለውን <b>16 ፊደል</b> ኮድ <b>📋 ቅዳ</b> ብለው እዚህ ይለጥፉ።\n' +
    '<i>Or open the panel and, at the bottom, copy the 16-character code under “Copy · send with payment” (📋 Copy), then paste it here.</i>\n\n' +
    '<b>CapCut ወይም DaVinci?</b> ዴስክቶፕ ላይ «Amharic Captions Studio» ን ይክፈቱ — እዚያም «ፈቃድ ይግዙ» እና Machine ID አለ።\n' +
    '<i>CapCut or DaVinci? Open “Amharic Captions Studio” on your desktop — it has the same “Buy a license” button and Machine ID.</i>'
  );
}
const MID_HELP_BTN = { text: '📍 Machine ID የት ነው? · Where is it?', callback_data: 'help:mid' };

// The Machine ID prompt used to carry a REPLY keyboard (the bar pinned to the
// bottom of the chat). Telegram leaves those on screen until something removes
// them, and Cancel never did — so "Send your Machine ID (16 characters)" stayed
// visible after the buyer had abandoned the flow. It also duplicated an inline
// "Where is it?" button that was already on the same message. Inline only now,
// so nothing can get stuck.
const MID_HELP_KB = [
  [MID_HELP_BTN],
  [{ text: '⬅ ተመለስ · Back', callback_data: 'proof:cancel' }],
];
function sendHintKb(chatId, text) {
  return sendText(chatId, text, MID_HELP_KB);
}

// Generic thin reply via raw Bot API for any method.
async function apiCall(method, params) {
  return tg(TOKEN, method, params);
}

// ── inline keyboard for pending orders (admin approve/decline) ──────────────
// See adminKeyboardPend() in the admin section below (it now includes Details).

// ── message handler: the stateless re-implementation of bot.py ─────────────
async function handleMessage(msg, env) {
  const text = (msg.text || '').trim();
  const user = msg.from || {};
  const uid = String(user.id || '');
  const chatId = msg.chat.id;
  const chatType = msg.chat.type;
  const privateChat = chatType === 'private';
  const first = user.first_name || '';

  // Groups (the support group) have their own, quiet handler: the buying flow
  // below answers every message, which in a group would reply to everyone.
  if (!privateChat) {
    await handleGroupMessage(msg, text);
    return;
  }

  // /start etc.
  const lower = text.toLowerCase();
  // Any command cancels a broadcast that is being composed, so a later "ok" or
  // note can never go out to every customer by accident.
  if (privateChat && isAdmin(user.id) && lower.startsWith('/')) await cancelBroadcastCompose(uid);
  // "/start r_CODE" = a friend opened a buyer's invite link.
  const startArg = text.match(/^\/start(?:@\w+)?\s+(\S+)$/i);
  if (startArg || ['/start', '/start@amhariccaptionsbot', '/menu', 'menu'].includes(lower)) {
    // The panel's free-minutes button (1.10.7): t_<nonce>.
    if (privateChat && startArg && startArg[1] === 'dl') { await showTgDownload(chatId, null); return; }
    const appStart = privateChat && startArg && /^app_(buy|gift|dl|mykey|faq|share)(?:_(y1|m3|m1))?$/.exec(startArg[1]);
    if (appStart) {
      await appAct({ id: uid, first_name: user.first_name || '', username: user.username || '' }, appStart[1], appStart[2] || MAIN);
      return;
    }
    if (privateChat && startArg && startArg[1] === 'genna') {
      await sendText(chatId, '🎄 <b>የገና ስጦታ ሳጥን · The Genna gift box</b>\n\nሳጥንዎን በአፑ ውስጥ ይክፈቱ። · <i>Open your box in the app.</i>',
        [[{ text: '🎁 ሳጥኑን ይክፈቱ · Open the box', web_app: { url: APP_URL + '#genna' } }]]);
      return;
    }
    if (privateChat && startArg && startArg[1] === 'gift') { await startGift(uid, chatId, null, msg.from); return; }
    const trialLink = privateChat && startArg && /^t_([a-z0-9]{16})$/.exec(startArg[1]);
    if (trialLink) {
      await startTrialGrant(uid, chatId, trialLink[1], user.username ? '@' + user.username : (first || String(uid)));
      return;
    }
    if (privateChat) {
      if (isAdmin(user.id)) {
        await adminPanel(chatId, null);
      } else {
        // The panel's Buy button: m_<MachineID>_<secret>. Telegram keeps a
        // /start payload through the START tap (a pre-typed message is lost).
        // 1.94.3: "_q" = it came from the panel's QR code (the phone), so the
        // owner sees which way buyers arrive (13 pressed Buy, 4 reached the bot)
        const buy = startArg && /^m_([0-9a-fA-F]{16}|[0-9a-fA-F]{8})(?:_([A-Za-z0-9]{12,32}))?(_q)?$/.exec(startArg[1]);
        if (buy) {
          if (buy[3]) await addFunnel(uid, 'panel_buy_qr');
          await startPanelPurchase(uid, chatId, buy[1].toLowerCase(), buy[2] || null, null);
          return;
        }
        const claim = startArg && /^p_([A-Za-z0-9]{10,40})$/.exec(startArg[1]);
        if (claim) {
          await claimPartner(uid, chatId, claim[1], user.username ? '@' + user.username : (first || uid));
          return;
        }
        const inv = startArg && /^r_([A-Za-z0-9]{3,20})$/.exec(startArg[1]);
        const reason = inv ? await attachReferral(uid, inv[1]) : null;
        const offer = await referralOffer(uid);
        const home = await homeScreen(uid, first, offer);
        await sendText(chatId, home.text + (offer || !inv ? '' : linkNote(reason)), home.kb);
      }
    }
    return;
  }
  if (lower === '/download' || lower === '/download@amhariccaptionsbot') {
    await showTgDownload(chatId, null);
    return;
  }
  if (lower === '/invite' || lower === '/invite@amhariccaptionsbot') {
    if (privateChat) await showInvite(uid, chatId, null);
    return;
  }
  if (lower === '/mykey' || lower === '/mykey@amhariccaptionsbot') {
    if (privateChat) await showMyKey(msg, chatId, null);
    return;
  }
  if (lower === '/admin' || lower === '/admin@amhariccaptionsbot') {
    if (privateChat && isAdmin(user.id)) await adminPanel(chatId, null);
    else await sendText(chatId, '🔒 ይህ ለአስተዳዳሪ ብቻ ነው። <i>Admin only.</i>');
    return;
  }

  if (lower === '/topics' || lower === '/topics@amhariccaptionsbot') {
    if (privateChat && isAdmin(user.id)) await adminTopics(chatId);
    else await sendText(chatId, '🔒 ይህ ለአስተዳዳሪ ብቻ ነው። <i>Admin only.</i>');
    return;
  }

  // admin security: /unlock PIN, /lock, /audit, and the PIN gate for the
  // commands that move money, change bank details or revoke licenses.
  if (privateChat && isAdmin(user.id)) {
    const un = text.match(/^\/unlock(?:\s+(\S+))?$/i);
    if (un) { await handleUnlock(uid, chatId, msg.message_id, un[1] || ''); return; }
    if (lower === '/lock') {
      await kvDel('adminunlock:' + uid);
      await audit(uid, 'lock');
      await sendText(chatId, '🔒 Locked. Money, broadcast and export actions need /unlock again.');
      return;
    }
    if (lower === '/audit') { await adminAudit(chatId); return; }
    const gn = /^\/genna(?:\s+(\d{4}-\d{2}-\d{2})\s+(\d{4}-\d{2}-\d{2}))?$/i.exec(text.trim());
    if (gn) {
      if (gn[1]) {
        if (gn[2] < gn[1]) { await sendText(chatId, '⚠️ The end date is before the start date.'); return; }
        await setSetting('genna_start', gn[1]); await setSetting('genna_end', gn[2]);
        await audit(uid, 'genna_dates', gn[1] + ' ' + gn[2]);
      }
      await adminGenna(chatId, null);
      return;
    }
    const sensitive = /^\/(partnerbank|partnerterms|refdiscount|refreward|refhold|revoke|unrevoke|ban|unban|revoke-mid|unrevoke-mid|setexpiry)\b/i.exec(text);
    if (sensitive && !(await requireUnlock(uid, chatId, null, '/' + sensitive[1]))) return;
    if (sensitive) await audit(uid, 'command', text.slice(0, 120));
  }

  // admin: referral programme amounts → /refdiscount 200, /refreward 300, /refhold 14
  if (privateChat && isAdmin(user.id)) {
    if (lower === '/referrals' || lower === '/referral') { await adminReferrals(chatId, null); return; }
    if (lower === '/partners') { await adminPartners(chatId, null); return; }
    const pinfo = text.match(/^\/partnerinfo\s+([A-Za-z0-9]+)$/i);
    if (pinfo) { await adminPartnerCard(chatId, null, pinfo[1].toUpperCase()); return; }
    const pmsg = text.match(/^\/pmsg\s+([A-Za-z0-9]+)\s+([\s\S]+)$/i);
    if (pmsg) { await messagePartner(chatId, pmsg[1].toUpperCase(), pmsg[2].trim()); return; }
    const pnote = text.match(/^\/partnernote\s+([A-Za-z0-9]+)\s+([\s\S]+)$/i);
    if (pnote) { await adminPartnerNote(chatId, pnote[1].toUpperCase(), pnote[2]); return; }
    const pbank = text.match(/^\/partnerbank\s+([A-Za-z0-9]+)\s+([\s\S]+)$/i);
    if (pbank) { await adminPartnerBank(chatId, pbank[1].toUpperCase(), pbank[2]); return; }
    const prs = text.match(/^\/partnerreset\s+([A-Za-z0-9]+)$/i);
    if (prs) { await adminPartnerReset(chatId, prs[1]); return; }
    const pnm = text.match(/^\/partnername\s+([A-Za-z0-9]+)\s+(.+)$/i);
    if (pnm) { await adminPartnerName(chatId, pnm[1], pnm[2]); return; }
    const pc = text.match(/^\/partner\s+([A-Za-z0-9]+)(?:\s+(.+))?$/i);
    if (pc) { await adminCreatePartner(chatId, pc[1], pc[2]); return; }
    const pt = text.match(/^\/partnerterms\s+([A-Za-z0-9]+)\s+(\d{1,5})\s+(\d{1,5})(?:\s+(\d{1,5})\s+(\d{1,5}))?$/i);
    if (pt) {
      await adminPartnerTerms(chatId, pt[1], parseInt(pt[2], 10), parseInt(pt[3], 10),
        pt[4] ? parseInt(pt[4], 10) : 0, pt[5] ? parseInt(pt[5], 10) : 0);
      return;
    }
    const rc = text.match(/^\/(refdiscount|refreward|refhold)\s+(\d{1,6})$/i);
    if (rc) {
      const which = rc[1].toLowerCase();
      const n = parseInt(rc[2], 10);
      const spec = {
        refdiscount: ['referral_discount_etb', 0, PRICE_ETB - 1, 'Friend discount', ' ብር'],
        refreward: ['referral_reward_etb', 0, PRICE_ETB, 'Reward per sale', ' ብር'],
        refhold: ['referral_hold_days', 0, 90, 'Waiting period', ' days'],
      }[which];
      if (n < spec[1] || n > spec[2]) {
        await sendText(chatId, `⚠️ /${which} must be between ${spec[1]} and ${spec[2]}.`);
        return;
      }
      try {
        await setSetting(spec[0], n);
        await sendText(chatId, `✅ ${spec[3]} set to <b>${money(n)}${spec[4]}</b>. ` +
          'New orders use it; orders already placed keep their terms.');
      } catch (e) {
        await sendText(chatId, '⚠️ Could not save — run <code>npm run migrate</code>, then deploy.');
        return;
      }
      await adminReferrals(chatId, null);
      return;
    }
  }

  // admin: custom expiry for a pending/rejected order → /setexpiry ORDERID YYYYMMDD
  if (privateChat && isAdmin(user.id)) {
    const ex = text.match(/^\/(?:setexpiry|expiry)\s+(\d+)\s+(\d{4})(\d{2})(\d{2})$/i);
    if (ex) {
      const id = ex[1];
      const exp = ex[2] + ex[3] + ex[4];
      if (!isValidExpiry(exp)) {
        await sendText(chatId, '⚠️ Expiry must be a real calendar date in YYYYMMDD form, or 00000000 for perpetual.');
        return;
      }
      const r = await DB.prepare(
        "UPDATE orders SET expiry=? WHERE id=? AND status IN ('pending','rejected')"
      ).bind(exp, id).run();
      const n = r && r.meta ? r.meta.changes : 0;
      await sendText(chatId, n
        ? `⏰ Order <b>#${id}</b> → expiry <code>${exp}</code>. Approve it and the key will embed this date.`
        : `⚠️ Order <b>#${id}</b> was not found or has already been issued.`);
      return;
    }
  }

  // admin: the plan of an APPROVED order (owner 2026-11-28: a buyer chose the
  // year, paid ETB 500, and was approved by mistake) → /setplan ORDERID m1|m3|y1 (m2: the old 2 months)
  if (privateChat && isAdmin(user.id)) {
    const sp = text.match(/^\/setplan\s+(\d+)\s+(m1|m2|m3|y1)$/i);
    if (sp) { await setOrderPlan(chatId, user.id, sp[1], sp[2].toLowerCase()); return; }
    if (/^\/setplan\b/i.test(text)) {
      await sendText(chatId, 'ℹ️ <code>/setplan ORDER m1</code> — change an approved order to 1 month (<code>m3</code> = 3 months, <code>y1</code> = 1 year). ' +
        'The key gets the new end date (counted from the approval); the buyer\'s panel picks it up by itself.');
      return;
    }
  }

  // admin: revoke / unrevoke a sold license → /revoke ORDERID, /unrevoke ORDERID
  if (privateChat && isAdmin(user.id)) {
    const rv = text.match(/^\/(?:revoke|ban)\s+(\d+)$/i);
    if (rv) {
      await revokeOrder(chatId, rv[1], true);
      return;
    }
    const urv = text.match(/^\/(?:unrevoke|unban)\s+(\d+)$/i);
    if (urv) {
      await revokeOrder(chatId, urv[1], false);
      return;
    }
    const rm = text.match(/^\/revoke-mid\s+([0-9a-f]{8}|[0-9a-f]{16})$/i);
    if (rm) {
      await revokeMid(chatId, rm[1], true);
      return;
    }
    const urm = text.match(/^\/unrevoke-mid\s+([0-9a-f]{8}|[0-9a-f]{16})$/i);
    if (urm) {
      await revokeMid(chatId, urm[1], false);
      return;
    }

    // Look a customer up by Machine ID. This is THE support request — someone
    // messages "my key doesn't work" and gives their installation id — and
    // there was no way to answer it: history is browsable but not searchable,
    // and /revoke needs an ORDER id nobody has to hand. Paste the machine id
    // and get the whole picture, with the actions attached.
    const look = text.match(/^\/(?:find|lookup|who)\s+([0-9a-fA-F]{8}|[0-9a-fA-F]{16})$/);
    if (look) { await adminFind(chatId, look[1].toLowerCase()); return; }

    // New computer / reinstalled Windows: /move OLD-MACHINE-ID NEW-MACHINE-ID
    const mv = text.match(/^\/move\s+([0-9a-fA-F]{8}|[0-9a-fA-F]{16})\s+([0-9a-fA-F]{8}|[0-9a-fA-F]{16})$/);
    if (mv) { await moveLicense(chatId, uid, mv[1], mv[2]); return; }
    if (/^\/move\b/i.test(text)) {
      await sendText(chatId, 'ℹ️ <code>/move OLD-MACHINE-ID NEW-MACHINE-ID</code>\n\n' +
        '<i>Easier: /find the old Machine ID and tap 🔁 Move to a new computer.</i>');
      return;
    }
    // Fill a new public jobs channel once with the recent real jobs.
    if (/^\/postjobs(?:\s+force)?$/i.test(text)) { await backfillJobsChannel(chatId, /force/i.test(text)); return; }
    // Free license (partner, tester, reviewer): /givekey MACHINE-ID [name] (1 year);
    // /givekey-forever MACHINE-ID [name] (no end, for testers)
    const gk = text.match(/^\/givekey(-forever)?\s+([0-9a-fA-F]{8}|[0-9a-fA-F]{16})(?:\s+(.{1,60}))?$/);
    if (gk) { await giveKey(chatId, uid, gk[2], gk[3], !!gk[1]); return; }
    if (/^\/givekey\b/i.test(text)) {
      await sendText(chatId, 'ℹ️ <code>/givekey MACHINE-ID name</code> — a free key for 1 year, e.g. <code>/givekey 1a2b3c4d5e6f7a8b Panda</code>\n' +
        '<code>/givekey-forever MACHINE-ID name</code> — a key with no end (testers)');
      return;
    }
    // What happens in the program before people buy (opened, errors, …)
    const fun = text.match(/^\/funnel(?:\s+(7|30))?$/i);
    if (fun) { await adminUsage(chatId, null, parseInt(fun[1] || '7', 10)); return; }
    // Did the customer really activate? /active MACHINE-ID or /active CODE
    const act = text.match(/^\/active\s+(\S{8,19})$/i);
    if (act) { await adminActive(chatId, act[1]); return; }
    if (/^\/active\b/i.test(text)) {
      await sendText(chatId, 'ℹ️ <code>/active MACHINE-ID</code> or <code>/active XXXX-XXXX</code> — is the license activated on that computer?');
      return;
    }
    if (['/help', '/help@amhariccaptionsbot', '/commands'].includes(lower)) { await adminHelp(chatId); return; }
    if (lower === '/post') { await askGroupPost(uid, chatId); return; }
  }

  // admin: composing a broadcast → the next free-text message becomes a DRAFT
  // that is shown back as a preview with Send / Cancel. Nothing goes out
  // without that second tap.
  if (privateChat && isAdmin(user.id)) {
    const bd = await kvGet('bcast:await:' + uid);
    if (bd && !lower.startsWith('/')) {
      await kvDel('bcast:await:' + uid);
      // The owner's words exactly as typed ("Premiere & After Effects" used to
      // be refused by Telegram), keeping the bold / italic / links they set.
      await draftBroadcast(chatId, entitiesToHtml(msg.text || '', msg.entities).trim());
      return;
    }
    // 📣 the next message is the group post (anything but a release zip)
    if (await kvGet('gpost:await:' + uid) && !lower.startsWith('/') &&
        !(msg.document && TG_DL_RE.test(String(msg.document.file_name || '')))) {
      await kvDel('gpost:await:' + uid);
      await draftGroupPost(chatId, { k: 'copy', from: chatId, mid: msg.message_id });
      return;
    }
    const gn = await kvGet('gann:await:' + uid);
    if (gn && text && !lower.startsWith('/')) {
      await kvDel('gann:await:' + uid);
      const [pid, ver] = gn.split('|');
      await kvDel('gpost:' + pid);
      await draftGroupPost(chatId, { k: 'text', ver, html: versionPostHtml(ver, text) });
      return;
    }
    const pm = await kvGet('pmsg:await:' + uid);
    if (pm && !lower.startsWith('/')) {
      await kvDel('pmsg:await:' + uid);
      await messagePartner(chatId, pm, text);
      return;
    }
    const tm = await kvGet('tmsg:await:' + uid);
    if (tm && !lower.startsWith('/')) {
      await kvDel('tmsg:await:' + uid);
      await messageTrialUser(chatId, tm, text);
      return;
    }
    // "🔍 Find a customer" / "🔁 Move" buttons: the next message is a Machine ID.
    const midTyped = /^\s*([0-9a-fA-F]{8}|[0-9a-fA-F]{16})\s*$/.exec(text);
    const mvFrom = await kvGet('move:await:' + uid);
    if (mvFrom && !lower.startsWith('/')) {
      if (!midTyped) {
        await sendText(chatId, '⚠️ That is not a Machine ID (8 or 16 letters/numbers). Send the NEW computer\'s Machine ID, or /start to cancel.');
        return;
      }
      await kvDel('move:await:' + uid);
      await moveLicense(chatId, uid, mvFrom, midTyped[1]);
      return;
    }
    if (await kvGet('find:await:' + uid) && !lower.startsWith('/')) {
      if (!midTyped) {
        await sendText(chatId, '⚠️ Send a Machine ID (8 or 16 letters/numbers), or /start to cancel.');
        return;
      }
      await kvDel('find:await:' + uid);
      await adminFind(chatId, midTyped[1].toLowerCase());
      return;
    }
  }

  // 📥 the owner sends a release zip: it becomes the Telegram download
  // ⭐ the words of a review (after they tapped the stars)
  if (privateChat && text && !lower.startsWith('/') && !msg.photo && !msg.document) {
    const rid = await kvGet('review:await:' + uid);
    if (rid && (await reviewDone(uid, chatId, rid, text))) return;
  }
  // 🎬 a customer's video for the group (after they tapped Share your video).
  // Anything else ends the wait and is handled as usual (a payment photo!).
  if (privateChat && (await kvGet('share:await:' + uid))) {
    await kvDel('share:await:' + uid);
    if (isVideoMsg(msg)) { await submitShareVideo(msg, uid, chatId); return; }
  }
  if (privateChat && (lower === '/share' || lower === '/share@amhariccaptionsbot')) { await askShareVideo(uid, chatId); return; }
  if (privateChat && (lower === '/gift' || lower === '/gift@amhariccaptionsbot')) { await startGift(uid, chatId, null, msg.from); return; }

  if (msg.document && isAdmin(user.id) && TG_DL_RE.test(String(msg.document.file_name || ''))) {
    await saveTgDlFile(chatId, uid, msg.document);
    return;
  }
  // photos / documents (payment screenshot)
  if (msg.photo || msg.document) {
    if (!privateChat) {
      await sendText(chatId, '🔒 የክፍያ ፎቶና Machine ID በግል ቻት ብቻ ይላኩ።\n<i>For your privacy, send payment screenshots and Machine IDs in a private chat with this bot.</i>');
      return;
    }
    await handlePhoto(msg, uid, chatId, privateChat, text);
    return;
  }

  // generic buy-flow commands
  if (['/buy', '/buy@amhariccaptionsbot'].includes(lower)) {
    await setPlan(uid, MAIN);
    const offer = await referralOffer(uid);
    await quoteOffer(uid, offer);
    await sendText(chatId, planMenuText(offer), planMenuKeyboard(false, offer ? offer.price : PRICE_ETB));
    return;
  }

  // /support — a private chat with the owner. 2026-12-20: members cannot write
  // in the group (news only), so it is no longer offered for questions.
  if (['/support', '/support@amhariccaptionsbot'].includes(lower)) {
    await sendText(chatId,
      '💬 <b>ድጋፍ / Support</b>\n\n' +
      'ጥያቄ ወይም ችግር ካለዎት በግል ይጻፉልን፦ @AmharicCaptionPro\n' +
      '<i>Questions or a problem? Message us privately: @AmharicCaptionPro</i>\n\n' +
      '📣 አዳዲስ ዝማኔዎችና ትምህርቶች በግሩፓችን ይለጠፋሉ።\n' +
      '<i>New versions and tutorials are posted in our group.</i>',
      [[{ text: '🙋 ሰው ያናግሩ · Ask a person', url: SUPPORT_URL }],
       [{ text: '👥 ግሩፑን ይክፈቱ · Open the group', url: SUPPORT_INVITE }],
       [MENU_BTN]]);
    return;
  }

  // /help — a buyer who is stuck types this before anything else, and the bot
  // used to answer "I didn't understand that" and show a menu, which reads as
  // "you are on your own". Answer the three questions support actually gets.
  if (['/help', '/help@amhariccaptionsbot'].includes(lower)) {
    await sendText(chatId,
      '❓ <b>እገዛ / Help</b>\n\n' +
      '<b>1. እንዴት እገዛለሁ? / How do I buy?</b>\n' +
      `ከታች <b>ክፍያ</b> ይንኩ → ${PRICE} በባንክ ይላኩ → የክፍያ ፎቶ ይላኩ → ቁልፍዎ በዚሁ ቻት ይደርሳል።\n` +
      '<i>Tap Pay, transfer the amount, send the screenshot, get your key here.</i>\n\n' +
      '<b>2. Machine ID የት ነው? / Where is my Machine ID?</b>\n' +
      'በፓነሉ ላይ «ፈቃድ ይግዙ» ሲጫኑ በራሱ ይላካል፤ ወይም ከፓነሉ ግርጌ ያለውን 16 ፊደል ኮድ ይቅዱ።\n' +
      '<i>Press “Buy a license” in the panel and it is sent for you — or copy the 16-character code at the bottom of the panel.</i>\n\n' +
      '<b>3. ቁልፌ አይሰራም / My key does not work</b>\n' +
      'አንድ ቁልፍ ለአንድ ኮምፒውተር ነው። ኮምፒውተር ከቀየሩ ወይም Windows እንደገና ከጫኑ ይጻፉልን — ፈቃድዎን እናዛውርልዎታለን።\n' +
      '<i>One key works on one computer. Changed computer or reinstalled Windows? Message us and we will move your license.</i>',
      [[{ text: '💳 ክፍያ · Pay', callback_data: 'menu:pay' }],
       [MID_HELP_BTN],
       [{ text: '🔑 ቁልፌ · My Key', callback_data: 'menu:mykey' }],
       [{ text: '💬 ድጋፍ · Contact support', url: SUPPORT_URL }]]);
    return;
  }

  // FSM buy flow
  await handleBuyerMessage(msg, uid, chatId, privateChat, text);
}

// ── support group ───────────────────────────────────────────────────────────
// In a group the bot stays quiet. It only: removes the "X joined / X left"
// lines (no welcome message), takes down a
// license key / Machine ID / activation code someone posts by mistake, removes
// members' spam links (groupLinkOk is the list of allowed places), and
// answers the three questions everyone asks (price, free trial, install) —
// each at most once per half hour, so people still talk to people.
// The bot needs admin rights "Delete messages" (and topics: "Manage topics").
const BOT_URL = 'https://t.me/AmharicCaptionsBot';
const OPEN_BOT_BTN = { text: '🤖 ቦቱን ይክፈቱ · Open the bot', url: BOT_URL };
const GROUP_FAQ_COOLDOWN = 30 * 60;

// What must never sit in a group: a key (AMH-xxxx-…, also without dashes), a
// Machine ID (16 hex, or 8 hex mixing letters and digits so plain numbers and
// words pass) or a phone activation code (K7QD-3MXP: it has a digit).
function groupSecretKind(text) {
  const t = String(text || '');
  if (/AMH[-\s]?[0-9a-f]{4}(?:[-\s]?[0-9a-f]{4}){3,}/i.test(t) || /\b[0-9a-f]{32,}\b/i.test(t)) return 'key';
  if (/\b[0-9a-f]{16}\b/i.test(t) || /\b(?=[0-9a-f]{0,7}[a-f])(?=[0-9a-f]{0,7}\d)[0-9a-f]{8}\b/i.test(t)) return 'mid';
  const codes = t.match(/\b(?=[A-HJ-NP-Z2-9-]{0,8}\d)[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}\b/g) || [];
  if (codes.some((c) => !c.split('-').some((h) => VIDEO_WORDS.has(h)))) return 'code';
  return null;
}
// Editors write "H264-HEVC"; those are formats, not codes.
const VIDEO_WORDS = new Set(['H264', 'H265', 'X264', 'X265', 'HEVC', 'AVC1', 'PRORES', 'MPEG', 'UHD4', 'HDR10']);

// ── spam links in the support group (owner, 2026-12-20) ─────────────────────
// Members may link our own pages and the places editors really share from;
// any other link (other Telegram groups and bots, betting, shops, short links)
// is taken down. Links are read from Telegram's own entities, so text that only
// looks like an address is not one. Admins are never touched.
const GROUP_OK_HOSTS = [
  'amhariccaption.com', 'amharic-caption-pro.vercel.app', 'amharic-captions-bot.amhcaps.workers.dev',
  'youtube.com', 'youtu.be', 'tiktok.com', 'instagram.com', 'facebook.com', 'fb.watch', 'vimeo.com',
  'drive.google.com', 'photos.app.goo.gl', 'imgur.com',
  'capcut.com', 'adobe.com', 'blackmagicdesign.com',
];
const GROUP_OK_TG = new Set(['amhariccaptionsbot', 'amhariccaptionspro', 'amhariccaptionpro']);
// Telegram also marks file names as links ("clip.mov", "final.zip"): not links.
const FILE_NAME_RE = /^[^\s\/:]+\.(mov|zip|pro|ai|ps|py|sh|app)$/i;

function groupLinkOk(raw) {
  const s = String(raw || '').trim();
  if (FILE_NAME_RE.test(s)) return true;
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/]+:\d/.test(s) ? s : 'https://' + s); } catch (e) { return false; }
  const ownTg = (name) => GROUP_OK_TG.has(name.toLowerCase()) || (GROUP_USERNAME && name.toLowerCase() === GROUP_USERNAME.toLowerCase());
  if (u.protocol === 'tg:') return ownTg(u.searchParams.get('domain') || '');
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.split('/').filter(Boolean);
  if (['t.me', 'telegram.me', 'telegram.dog'].includes(host)) {
    if (path[0] === 'c') return path[1] === SUPPORT_GROUP.replace(/^-100/, '');
    return ownTg(path[0] || '') || '/' + path.join('/') === new URL(SUPPORT_INVITE).pathname || path[0] === '+L-bMfmIRyEo3MDg0';
  }
  if (host === 'github.com') return (path[0] || '').toLowerCase() === 'kaleb21-19';
  return GROUP_OK_HOSTS.some((h) => host === h || host.endsWith('.' + h));
}

// The first link in the message that does not belong in the group, or ''.
function groupSpamLink(msg) {
  const body = String(msg.text || msg.caption || '');
  for (const e of msg.entities || msg.caption_entities || []) {
    const part = body.slice(e.offset, e.offset + e.length);      // both count UTF-16 units
    if (e.type === 'url' && !groupLinkOk(part)) return part;
    if (e.type === 'text_link' && !groupLinkOk(e.url)) return String(e.url);
    // @name: a person is fine; every bot's name ends in "bot".
    if (e.type === 'mention' && /bot$/i.test(part) && !GROUP_OK_TG.has(part.slice(1).toLowerCase())) return part;
  }
  for (const row of (msg.reply_markup && msg.reply_markup.inline_keyboard) || []) {
    for (const b of row) if (b.url && !groupLinkOk(b.url)) return String(b.url);
  }
  return '';
}

// May this sender post any link? The owner, the group's admins, and the group
// itself (an anonymous admin) or its linked channel. When Telegram cannot say,
// yes: a real customer's message must not vanish because a lookup failed.
async function groupMayLink(msg) {
  if (msg.is_automatic_forward) return true;
  if (msg.sender_chat) return String(msg.sender_chat.id) === String(msg.chat.id);
  const uid = (msg.from || {}).id;
  if (!uid || isAdmin(uid)) return true;
  const r = await safeSend(tg(TOKEN, 'getChatMember', { chat_id: msg.chat.id, user_id: uid }));
  const st = r && r.ok && r.result && r.result.status;
  if (!st) { log('warn', 'group_link_sender_unknown', { err: r && r.description }); return true; }
  return st === 'administrator' || st === 'creator';
}

// A message reads as a question: a question mark, or a question word.
function looksLikeQuestion(text) {
  const t = ' ' + String(text || '').toLowerCase() + ' ';
  return /[?፧]/.test(t) ||
    /(እንዴት|ስንት|የት|ምንድን|ይቻላል|አለ ወይ|ነው ወይ|endet|sint|how |what |where |can i|is it|does it)/.test(t);
}

// Same message to the same topic the person wrote in.
async function groupSend(msg, text, kb, reply) {
  const params = { chat_id: msg.chat.id, text, parse_mode: 'HTML', disable_web_page_preview: true };
  if (msg.is_topic_message && msg.message_thread_id) params.message_thread_id = msg.message_thread_id;
  if (reply) params.reply_parameters = { message_id: msg.message_id, allow_sending_without_reply: true };
  if (kb) params.reply_markup = { inline_keyboard: kb };
  return safeSend(tg(TOKEN, 'sendMessage', params));
}
const groupDelete = (chatId, messageId) =>
  safeSend(tg(TOKEN, 'deleteMessage', { chat_id: chatId, message_id: messageId }));

// AMH_GROUP_TOPICS = "questions:91,problems:92,ideas:93,work:94,windows:75,mac:80,payment:41"
// (the topic ids of the support group). With it, topic names in the bot's
// group messages are links that open the topic — on a phone a new member
// otherwise lands in one topic and never sees the others.
let GROUP_TOPICS = {};
function parseGroupTopics(spec) {
  const out = {};
  for (const part of String(spec || '').split(',')) {
    const m = /^\s*([a-z]+)\s*:\s*(\d{1,9})\s*$/i.exec(part);
    if (m) out[m[1].toLowerCase()] = m[2];
  }
  return out;
}
// Link into one topic of the support group. A public group (AMH_GROUP_USERNAME)
// gets t.me/<username>/<topic>, which opens for anyone — also people who have
// not joined yet, who then see that topic first with a Join button. Without
// it, t.me/c/<id>/<topic> (members only).
function topicUrl(key, chatId = SUPPORT_GROUP) {
  const id = GROUP_TOPICS[key];
  if (!id) return '';
  if (GROUP_USERNAME) return `https://t.me/${GROUP_USERNAME}/${id}`;
  const chat = String(chatId).replace(/^-100/, '');
  return chat === String(chatId) ? '' : `https://t.me/c/${chat}/${id}`;
}
// "Discussion" as a link into that topic of this group, or bold if unknown.
function topicRef(chatId, key, label) {
  const url = topicUrl(key, chatId);
  return url ? `<a href="${url}">${label}</a>` : '<b>' + label + '</b>';
}

// ── forum topic inventory ────────────────────────────────────────────────
// Telegram exposes no getForumTopics: a bot cannot enumerate a group's topics,
// and cannot read history to recover any it missed. So we record only what we
// are genuinely told — forum_topic_created / edited / closed / reopened service
// messages, plus the thread id on every message we see — and report from that.
// A topic listed from config but never heard from is reported as such rather
// than dressed up as confirmed.
async function noteTopic(chatId, tid, patch) {
  if (!tid) return;
  let cur = {};
  try { cur = JSON.parse((await kvGet('topics:' + chatId)) || '{}'); } catch (e) { cur = {}; }
  if (!cur || typeof cur !== 'object') cur = {};
  const prev = cur[tid] || {};
  cur[tid] = {
    n: patch.n !== undefined ? patch.n : (prev.n || ''),
    s: patch.s !== undefined ? patch.s : (prev.s || ''),
    at: Date.now(),
  };
  await kvPut('topics:' + chatId, JSON.stringify(cur), 60 * 60 * 24 * 90);
}

// Admin report of the support group's forum topics: what the bot has seen,
// what is only configured, and what Telegram will never let a bot remove.
async function adminTopics(chatId) {
  let seen = {};
  try { seen = JSON.parse((await kvGet('topics:' + SUPPORT_GROUP)) || '{}'); } catch (e) { seen = {}; }
  if (!seen || typeof seen !== 'object') seen = {};

  const rows = {};
  const slot = (id) => (rows[id] = rows[id] || { name: '', state: '', cfg: '' });
  slot('1').name = 'General — all chat';
  for (const key in GROUP_TOPICS) slot(String(GROUP_TOPICS[key])).cfg = key;
  for (const id in seen) {
    const r = seen[id] || {};
    const s = slot(String(id));
    if (r.n) s.name = r.n;
    s.state = r.s === 'closed' ? '🔒 closed to new posts' : r.s === 'open' ? '👁 reopened' : '👂 seen';
  }

  const ids = Object.keys(rows).sort((a, b) => Number(a) - Number(b));
  const unheard = ids.filter((id) => id !== '1' && !rows[id].state && !rows[id].name);
  const out = ids.map((id) => {
    const r = rows[id];
    const note = id === '1'
      ? '⛔ Telegram always keeps this one — a bot cannot delete it, only close or rename it'
      : (r.state || '❔ never heard from by the bot') + (r.cfg ? ` · configured as <code>${esc(r.cfg)}</code>` : '');
    return `<b>${esc(id)}</b> · ${esc(r.name || '(name unknown)')}\n   <i>${note}</i>`;
  });

  await sendText(chatId,
    '🗂 <b>Forum topics</b> — support group\n\n' +
    '<i>Telegram gives bots no API to list a group\'s topics. This is only what the bot has been told: ' +
    'service messages it received, plus the ids in AMH_GROUP_TOPICS. A topic nobody has posted in since ' +
    'the last deploy cannot appear here.</i>\n\n' +
    out.join('\n\n') +
    (unheard.length ? `\n\n❔ Configured, never heard from: ${unheard.map((i) => '<code>' + esc(i) + '</code>').join(', ')}` : '') +
    '\n\n<b>To clear the “all chat” section</b> — it cannot be deleted, but it can be closed so nobody ' +
    'can post there and everyone is pushed into a topic. <i>The button needs the bot to be an admin ' +
    'with “Manage Topics”; it is reversible.</i>',
    [[(seen['1'] && seen['1'].s === 'closed')
      ? { text: '👁 Reopen “all chat”', callback_data: 'admin:topics-open' }
      : { text: '🔒 Close “all chat”', callback_data: 'admin:topics-close' }],
    [{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
}

// Close or reopen the support group's General topic. Telegram will not let a
// bot delete thread 1, so this is the practical equivalent of removing the
// "all chat" section: nobody can post there and everyone is pushed into a
// topic. Fully reversible, and audited like every other admin change.
async function adminTopicsGeneral(chatId, cbId, fromUid, close) {
  const gid = SUPPORT_GROUP;
  if (!gid) { await answerCb(cbId, 'AMH_SUPPORT_GROUP is not set'); return; }
  const method = close ? 'closeForumTopic' : 'reopenForumTopic';
  const r = await safeSend(tg(TOKEN, method, { chat_id: gid, message_thread_id: 1 }));
  if (!r || !r.ok) {
    const why = String((r && r.description) || 'unknown error');
    log('error', 'topic_toggle_failed', { method, err: why });
    await answerCb(cbId, '⚠️ ' + (close ? 'Could not close' : 'Could not reopen') + ': ' + why.slice(0, 140));
    return;
  }
  await audit(fromUid, close ? 'topics-close' : 'topics-open', String(gid) + ':1');
  await noteTopic(gid, 1, { s: close ? 'closed' : 'open' });
  await answerCb(cbId, close ? '🔒 “All chat” closed' : '👁 “All chat” reopened');
  await adminTopics(chatId);
}

// ── support-group membership ──────────────────────────────────────────────────
// The bot could only ever ASK for a join before (a static invite-link button),
// never check one. Telegram has no API to force membership — no bot can compel
// anyone into a group — so the strongest honest lever is to detect the gap and
// gate on it, rather than ask once and hope.
//
// Deliberate rule: every path here fails OPEN. If the API call fails, or the
// table is missing, we do nothing. Nudging a customer who is already inside the
// group is a much worse bug than staying quiet.

// Live membership. Returns true / false, or null when we genuinely cannot tell
// (API error, bot not an admin, rate limited) — callers must treat null as
// "leave them alone". `restricted` still counts as inside: the person is a
// member who happens to be under some restriction.
async function isGroupMember(uid) {
  if (!SUPPORT_GROUP) return null;
  const r = await safeSend(tg(TOKEN, 'getChatMember', {
    chat_id: SUPPORT_GROUP, user_id: uid,
  }));
  if (!r || !r.ok || !r.result) {
    log('warn', 'group_member_unknown', { uid: String(uid), err: r && r.description });
    return null;
  }
  const s = String(r.result.status || '');
  return s === 'member' || s === 'administrator' || s === 'creator' || s === 'restricted';
}

// A private supergroup id looks like -1003962455059; Telegram's public link
// form drops the -100. Only usable once the person is already a member.
function groupTopicLink(topicId) {
  if (!SUPPORT_GROUP || !topicId) return SUPPORT_INVITE;
  return `https://t.me/c${String(SUPPORT_GROUP).replace(/^-100/, '')}/${Number(topicId)}`;
}

async function markGroupPrompt(uid) {
  try {
    await DB.prepare(
      `INSERT INTO group_members (uid, prompted_at) VALUES (?, datetime('now'))
       ON CONFLICT(uid) DO UPDATE SET prompted_at = datetime('now')`
    ).bind(String(uid)).run();
  } catch (e) {
    log('error', 'group_prompt_failed', { uid: String(uid), message: String((e && e.message) || e) });
  }
}

// joined_at is written once and never rewritten, so it answers "did they ever
// join"; left_at is cleared on re-join so a lapsed member is distinguishable
// from a never-member.
async function markGroupJoined(uid) {
  try {
    await DB.prepare(
      `INSERT INTO group_members (uid, joined_at) VALUES (?, datetime('now'))
       ON CONFLICT(uid) DO UPDATE SET
         joined_at = COALESCE(group_members.joined_at, datetime('now')),
         left_at   = NULL`
    ).bind(String(uid)).run();
  } catch (e) {
    log('error', 'group_joined_failed', { uid: String(uid), message: String((e && e.message) || e) });
  }
}

async function markGroupLeft(uid) {
  try {
    await DB.prepare(
      `INSERT INTO group_members (uid, left_at) VALUES (?, datetime('now'))
       ON CONFLICT(uid) DO UPDATE SET left_at = datetime('now')`
    ).bind(String(uid)).run();
  } catch (e) {
    log('error', 'group_left_failed', { uid: String(uid), message: String((e && e.message) || e) });
  }
}

const JOIN_PROMPT_KB = [
  [{ text: '👥 ግሩፑን ይቀላቀሉ · Join the group', url: SUPPORT_INVITE }],
  [{ text: '✅ ተቀላቅያለሁ · I have joined', callback_data: 'grp-check' }],
];

// 2026-12-14: the group is about Amharic captions only (no jobs)
const JOIN_PROMPT_TEXT =
  '👥 <b>የአማርኛ ካፕሽን ግሩፓችንን ይቀላቀሉ</b>\n' +
  '<i>Join our Amharic captions group.</i>\n\n' +
  'አዳዲስ ዝማኔዎችና አጫጭር ትምህርቶች እዚያ ይለጠፋሉ።\n' +
  '<i>New versions and short tutorials are posted there.</i>';

const JOINED_TEXT =
  '✅ <b>እንኳን ወደ ግሩፑ በደህና መጡ!</b>\n' +
  '<i>You are in. Questions? Message us privately: @AmharicCaptionPro</i>\n\n' +
  'ጥያቄ ካለዎት በግል ይጻፉልን፦ @AmharicCaptionPro';

// Ask a buyer, once, to join the group — but only if we can positively confirm
// they are not already in it. Returns true when a prompt was sent.
async function nudgeGroupJoin(uid) {
  if (!SUPPORT_GROUP || !SUPPORT_INVITE) return false;
  const member = await isGroupMember(uid);
  if (member === true) { await markGroupJoined(uid); return false; }
  if (member === null) return false;      // cannot tell: stay quiet
  await markGroupPrompt(uid);
  const sent = await sendText(uid, JOIN_PROMPT_TEXT, JOIN_PROMPT_KB);
  log('info', sent && sent.ok ? 'group_prompt_sent' : 'group_prompt_failed_send', { uid: String(uid) });
  return !!(sent && sent.ok);
}

function groupWelcomeNew(names, chatId) {
  const who = names.length ? ' ' + names.map((n) => '<b>' + esc(n) + '</b>').join(', ') : '';
  const t = (key, label) => topicRef(chatId, key, label);
  return (
    `👋 እንኳን ወደ <b>አማርኛ ካፕሽን ፕሮ</b> ግሩፕ በደህና መጡ${who}!\n` +
    '<i>Welcome to the Amharic Captions Pro group!</i>\n\n' +
    (Object.keys(GROUP_TOPICS).length
      ? `💬 ጥያቄ፣ ችግር ወይም ሀሳብ → ${t('discussion', 'Discussion')}\n` +
        '<i>Questions, problems or ideas → Discussion (the only topic where members write).</i>\n' +
        `🪟 ${t('windows', 'Windows guide')} · 🍎 ${t('mac', 'Mac guide')} · 💳 ${t('payment', 'Payment')}\n` +
        (GROUP_TOPICS.jobs ? `💼 የኤዲቲንግ ስራዎች → ${t('jobs', 'Editing Jobs')}\n` : '') +
        '<i>Tap a name to open that topic.</i>\n\n'
      // 2026-12-20: only the owner posts in the group; questions go to a person
      : '💬 ጥያቄ ካለዎት በግል ይጻፉልን፦ @AmharicCaptionPro\n' +
        '<i>Questions? Message us privately: @AmharicCaptionPro</i>\n\n') +
    '⚠️ ክፍያ በ @AmharicCaptionsBot ብቻ — Key ወይም Machine ID በግሩፑ አይለጥፉ።\n' +
    '<i>Pay only through @AmharicCaptionsBot. Never post your key or Machine ID here.</i>'
  );
}

// ── 📣 the group as a company page (2026-12-23, owner) ───────────────────────
// Only the owner posts in the group; members read. The bot makes every post
// look like a company's: the owner sends a post to the bot, sees it exactly as
// it will look, and the bot posts it in the group with two real buttons under
// it. Also: a new version is announced from the "Saved" message of the zips,
// and customers can send a video they captioned — the owner approves it and it
// is posted with their first name. Polls need no code: Telegram's own (📎 →
// Poll) in the group.
const GROUP_POST_KB = () => [
  [{ text: '📱 አፑን ይክፈቱ · Open the app', url: BOT_LINK + '?startapp' }],
  [{ text: '📥 ነጻ ይሞክሩ · Try it free', url: BOT_LINK + '?start=dl' }],
  [{ text: '💬 ጥያቄ ካለዎት · Ask us', url: SUPPORT_URL }],
];
function groupPostUrl(messageId) {
  if (GROUP_USERNAME) return `https://t.me/${GROUP_USERNAME}/${Number(messageId)}`;
  return `https://t.me/c/${String(SUPPORT_GROUP).replace(/^-100/, '')}/${Number(messageId)}`;
}
const newPostId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// A draft is {k:'copy', from, mid} (a message the owner sent: photo, video,
// text… copied as it is) or {k:'text', html, ver} (a version announcement).
async function sendGroupDraft(chatId, d, kb) {
  if (d.kb) kb = d.kb;
  if (d.k === 'photo') {
    return safeSend(tg(TOKEN, 'sendPhoto', {
      chat_id: chatId, photo: d.photo, caption: d.html, parse_mode: 'HTML',
      reply_markup: { inline_keyboard: kb },
    }));
  }
  if (d.k === 'copy') {
    return safeSend(tg(TOKEN, 'copyMessage', {
      chat_id: chatId, from_chat_id: d.from, message_id: d.mid,
      ...(d.caption ? { caption: d.caption, parse_mode: 'HTML' } : {}),
      reply_markup: { inline_keyboard: kb },
    }));
  }
  return safeSend(tg(TOKEN, 'sendMessage', {
    chat_id: chatId, text: d.html, parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: kb },
  }));
}
async function draftGroupPost(chatId, d) {
  if (!SUPPORT_GROUP) { await sendText(chatId, 'ℹ️ No group is set (AMH_SUPPORT_GROUP).'); return; }
  const id = newPostId();
  await kvPut('gpost:' + id, JSON.stringify(d), 60 * 60 * 24);
  // The preview IS the post, buttons included, exactly as members will see it.
  const shown = await sendGroupDraft(chatId, d, GROUP_POST_KB());
  if (!shown || !shown.ok) {
    await kvDel('gpost:' + id);
    await sendText(chatId, '⚠️ Telegram could not show that post, so nothing was posted. Try again with /post.');
    return;
  }
  const kb = [[{ text: '✅ Post in the group', callback_data: 'admin:gp-go:' + id }],
    [{ text: '📌 Post and pin it', callback_data: 'admin:gp-pin:' + id }]];
  if (d.ver) kb.push([{ text: '✏️ Add what is new', callback_data: 'admin:ann-note:' + id }]);
  kb.push([{ text: '✖ Cancel', callback_data: 'admin:gp-no:' + id }]);
  await sendText(chatId,
    '👆 <b>Preview</b> — this is exactly how it will look in the group, with the two buttons.\n' +
    '<i>The bot posts it under its own name and logo (Amharic Captions Pro), not under your name. Nothing is posted yet.</i>', kb);
}
async function postGroupDraft(chatId, messageId, cbId, uid, id, pin) {
  const raw = await kvGet('gpost:' + id);
  if (!raw || (await kvGet('gpost:done:' + id))) { await answerCb(cbId, 'Already posted, cancelled or expired'); return; }
  await kvPut('gpost:done:' + id, '1', 60 * 60 * 24);   // a double tap posts once
  await kvDel('gpost:' + id);
  const d = JSON.parse(raw);
  const r = await sendGroupDraft(SUPPORT_GROUP, d, GROUP_POST_KB());
  if (!r || !r.ok || !r.result) {
    await kvDel('gpost:done:' + id);
    await kvPut('gpost:' + id, raw, 60 * 60 * 24);
    await answerCb(cbId, 'Telegram refused it');
    await sendText(chatId, '⚠️ Telegram refused the post' + (r && r.description ? ': ' + esc(r.description) : '') +
      '. The bot must be an admin of the group.');
    return;
  }
  let pinned = '';
  if (pin) {
    const p = await safeSend(tg(TOKEN, 'pinChatMessage', { chat_id: SUPPORT_GROUP, message_id: r.result.message_id }));
    pinned = p && p.ok ? ' and pinned' : ' (pinning failed: the bot needs the "Pin messages" right)';
  }
  if (d.ver) await setSetting('group_announced', d.ver);
  await audit(uid, 'group_post', (d.ver ? 'v' + d.ver : d.k) + ' #' + r.result.message_id + (pin ? ' pinned' : ''));
  await answerCb(cbId, 'Posted');
  const t = `✅ <b>Posted in the group${pinned}.</b>`;
  const kb = [[{ text: '👀 Open the post', url: groupPostUrl(r.result.message_id) }], [{ text: '📣 New post', callback_data: 'admin:gpost' }]];
  const e = messageId ? await editText(chatId, messageId, t, kb) : null;
  if (!e || !e.ok) await sendText(chatId, t, kb);
}

// New version: one tap from the "Saved" message once Windows and a Mac zip of
// the same version are in the bot.
function versionPostHtml(ver, note) {
  return `🆕 <b>አዲስ ስሪት v${esc(ver)} ወጥቷል!</b>\n<i>Version ${esc(ver)} is out.</i>\n\n` +
    (note ? note.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => '✨ ' + esc(l)).join('\n') + '\n\n' : '') +
    '🔄 ፕሮግራሙ ካለዎት፦ ፓነሉ ውስጥ <b>Update</b> ን ይጫኑ — በአንድ ንክኪ።\n' +
    '<i>Already have it? Press Update in the panel — one tap.</i>\n\n' +
    '📥 አዲስ ከሆኑ፦ ከታች ያውርዱ፤ በነጻ ይሞክሩ።\n<i>New here? Download below and try it free.</i>';
}
async function versionReadyToAnnounce(ver) {
  if (!ver || !SUPPORT_GROUP) return false;
  const files = await tgDlFiles();
  const same = (t) => files[t] && files[t].version === ver;
  if (!same('win-x64') || !(same('mac-arm64') || same('mac-x64'))) return false;
  return (await getSettings()).group_announced !== ver;
}

// Members' videos.
const SHARE_PROMPT =
  '🎬 <b>ቪዲዮዎን ያጋሩ</b>\n\n' +
  'በአማርኛ ካፕሽን ፕሮ ካፕሽን ያደረጉትን ቪዲዮ አሁን እዚህ ይላኩ። ከወደድነው በግሩፓችን በስምዎ እንለጥፈዋለን። 🎉\n\n' +
  '<i>Send a video you captioned with Amharic Captions Pro. If we like it, we post it in our group with your first name.</i>';
const SHARE_DAILY = 3;
async function askShareVideo(uid, chatId) {
  await kvPut('share:await:' + uid, '1', 30 * 60);
  await sendText(chatId, SHARE_PROMPT, [[{ text: '✖ ይቅር · Cancel', callback_data: 'share:no' }]]);
}
const isVideoMsg = (m) => !!(m.video || m.animation || (m.document && /^video\//i.test(String(m.document.mime_type || ''))));
async function submitShareVideo(msg, uid, chatId) {
  const user = msg.from || {};
  const nkey = 'share:n:' + uid + ':' + new Date().toISOString().slice(0, 10);
  const n = Number((await kvGet(nkey)) || 0);
  if (n >= SHARE_DAILY) {
    await sendText(chatId, '🙏 ዛሬ በቂ ቪዲዮ ልከዋል — ነገ ይላኩ።\n<i>That is enough videos for today — send more tomorrow.</i>', [[MENU_BTN]]);
    return;
  }
  await kvPut(nkey, String(n + 1), 60 * 60 * 26);
  const id = newPostId();
  const name = String(user.first_name || user.username || 'a member').slice(0, 40);
  await kvPut('share:' + id, JSON.stringify({ from: chatId, mid: msg.message_id, uid, name }), 60 * 60 * 24 * 7);
  await sendText(chatId,
    '🙏 <b>አመሰግናለሁ!</b> ቪዲዮዎን እናየዋለን፤ በግሩፑ ከለጠፍነው እዚህ እንነግርዎታለን።\n' +
    '<i>Thank you! We will watch it, and tell you here if it is posted in the group.</i>', [[MENU_BTN]]);
  for (const adm of adminUids()) {
    const c = await safeSend(tg(TOKEN, 'copyMessage', { chat_id: adm, from_chat_id: chatId, message_id: msg.message_id }));
    if (!c || !c.ok) continue;
    await sendText(adm,
      `🎬 <b>A video from ${esc(name)}</b>${user.username ? ' (@' + esc(user.username) + ')' : ''}\n\n` +
      'Post it in the group with their first name and the two buttons?',
      [[{ text: '✅ Post in the group', callback_data: 'admin:sv-ok:' + id }],
       [{ text: '✖ No', callback_data: 'admin:sv-no:' + id }]]);
  }
}
async function decideShareVideo(chatId, messageId, cbId, uid, id, ok) {
  const raw = await kvGet('share:' + id);
  if (!raw) { await answerCb(cbId, 'Already done or expired'); return; }
  await kvDel('share:' + id);
  const s = JSON.parse(raw);
  if (!ok) {
    await answerCb(cbId, 'Not posted');
    await editText(chatId, messageId, `✖ Not posted — the video from ${esc(s.name)}. They are not told.`);
    return;
  }
  const r = await sendGroupDraft(SUPPORT_GROUP, {
    k: 'copy', from: s.from, mid: s.mid,
    caption: `🎬 በ<b>${esc(s.name)}</b> የተሰራ — በአማርኛ ካፕሽን ፕሮ\n<i>Made by ${esc(s.name)} with Amharic Captions Pro</i>`,
  }, GROUP_POST_KB());
  if (!r || !r.ok || !r.result) {
    await kvPut('share:' + id, raw, 60 * 60 * 24 * 7);
    await answerCb(cbId, 'Telegram refused it');
    await sendText(chatId, '⚠️ Telegram refused the post — maybe they deleted the video. The bot must be an admin of the group.');
    return;
  }
  const url = groupPostUrl(r.result.message_id);
  await audit(uid, 'group_member_video', s.uid + ' #' + r.result.message_id);
  await answerCb(cbId, 'Posted');
  await editText(chatId, messageId, `✅ <b>Posted</b> — the video from ${esc(s.name)}. They were told.`, [[{ text: '👀 Open the post', url }]]);
  await sendText(s.from, '🎉 <b>ቪዲዮዎ በግሩፓችን ተለጥፏል!</b> እናመሰግናለን።\n<i>Your video is posted in our group. Thank you!</i>',
    [[{ text: '👀 ይመልከቱ · See it', url }]]);
}
async function askGroupPost(uid, chatId) {
  await kvPut('gpost:await:' + uid, '1', 900);
  await sendText(chatId,
    '📣 <b>Post in the group</b>\n\nSend me the post now: a banner or video <b>with its caption</b>, or just text.\n' +
    'You will see it with the buttons <b>📥 Try it free</b> and <b>💬 Ask us</b> under it before anything is posted.\n' +
    '<i>The bot posts it under its own name, not yours. /start to cancel.</i>');
}

// ── ⭐ customer reviews (2026-12-23, owner) ───────────────────────────────────
// 7 days after a sale the buyer is asked ONCE for 1–5 stars and a few words.
// 4–5 stars: they choose whether it may be posted in the group with their
// first name; the owner sees it with ✅ Post in the group. 1–3 stars: only the
// owner sees it, with the buyer's name as a tap-to-open chat, to fix it
// privately. Nothing is ever posted without both the buyer's yes and the
// owner's tap.
const REVIEW_AFTER_DAYS = 7;
// 5 a run (4 runs a day): the 6-hourly tick shares the free plan's ~50
// outside calls with renewals, trial reminders and partner reports.
const REVIEW_PER_RUN = 5;
function reviewLine(s) {
  let st = { n: 0, sum: 0 };
  try { st = JSON.parse((s && s.review_stats) || '{"n":0,"sum":0}'); } catch (e) { /* none */ }
  return st.n ? `• <b>Reviews</b> — ⭐ ${(st.sum / st.n).toFixed(1)} from ${st.n} customer${st.n === 1 ? '' : 's'} (asked once, 7 days after buying)\n`
    : '• <b>Reviews</b> — buyers are asked once, 7 days after buying\n';
}
const starLine = (n) => '⭐'.repeat(Math.max(1, Math.min(5, Number(n) || 0)));
async function remindReviews() {
  try {
    const eatHour = new Date(Date.now() + 3 * 3600 * 1000).getUTCHours();
    if (eatHour < 8 || eatHour >= 21) return;   // never at night
    const { results } = await DB.prepare(
      "SELECT DISTINCT c.uid AS uid FROM sales s JOIN customers c ON lower(c.machine_id) = lower(s.machine_id) " +
      "WHERE s.status = 'sold' AND c.revoked = 0 AND c.uid IS NOT NULL AND c.uid != '' " +
      `AND s.sold_at <= datetime('now', '-${REVIEW_AFTER_DAYS} days') AND s.sold_at >= datetime('now', '-30 days') LIMIT 60`
    ).all();
    let sent = 0;
    for (const r of results || []) {
      if (sent >= REVIEW_PER_RUN) break;
      const uid = String(r.uid);
      if (isPcUid(uid) || isAdmin(uid) || (await kvGet('review:asked:' + uid))) continue;
      await kvPut('review:asked:' + uid, '1');
      sent++;
      await sendText(uid,
        '⭐ <b>አማርኛ ካፕሽን ፕሮ እንዴት ነው?</b>\nአንድ ንክኪ ብቻ — አስተያየትዎ ፕሮግራሙን ያሻሽላል።\n\n' +
        '<i>How is Amharic Captions Pro for you? One tap — your opinion makes it better.</i>',
        [[5, 4].map((n) => ({ text: starLine(n), callback_data: 'rv:s:' + n })),
         [3, 2, 1].map((n) => ({ text: starLine(n), callback_data: 'rv:s:' + n }))]);
    }
    if (sent) log('info', 'review_asked', { sent });
  } catch (e) { log('warn', 'review_reminders_failed', { err: String((e && e.message) || e) }); }
}
async function reviewStars(uid, chatId, messageId, stars, from) {
  // Only a buyer the bot asked can review (a hand-made rv:s:5 press from
  // anyone else would otherwise reach the owner as a "customer" review).
  if (!(await kvGet('review:asked:' + uid))) return;
  if (await kvGet('review:done:' + uid)) {
    await editText(chatId, messageId, '🙏 አስተያየትዎ ደርሶናል — እናመሰግናለን!\n<i>We already have your review — thank you!</i>');
    return;
  }
  const id = newPostId();
  const name = String(from.first_name || from.username || '').slice(0, 40) || 'a customer';
  await kvPut('review:' + id, JSON.stringify({ uid, name, user: from.username || '', stars, text: '' }), 60 * 60 * 24 * 30);
  await kvPut('review:await:' + uid, id, 60 * 60 * 24);
  const good = stars >= 4;
  await editText(chatId, messageId,
    `${starLine(stars)}\n\n` + (good
      ? '🙏 <b>እናመሰግናለን!</b> በአንድ ወይም በሁለት ዓረፍተ ነገር ይጻፉልን፦ ለምን ቪዲዮ ይጠቀሙበታል? ምን ወደዱ?\n' +
        '<i>Thank you! Write one or two sentences: what do you use it for, what do you like?</i>'
      : '😔 <b>ይቅርታ!</b> ምን ችግር ገጠመዎት? እዚህ ይጻፉ — እኛ ራሳችን እናነበዋለን፤ እናስተካክላለን።\n' +
        '<i>Sorry! What went wrong? Write it here — we read every message ourselves and will fix it.</i>'),
    [[{ text: '⏭ ይዝለሉ · Skip', callback_data: 'rv:skip:' + id }]]);
}
async function reviewDone(uid, chatId, id, text) {
  const raw = await kvGet('review:' + id);
  if (!raw) return false;
  const r = JSON.parse(raw);
  if (String(r.uid) !== String(uid)) return false;
  r.text = String(text || '').trim().slice(0, 400);
  await kvPut('review:' + id, JSON.stringify(r), 60 * 60 * 24 * 30);
  await kvDel('review:await:' + uid);
  await kvPut('review:done:' + uid, '1');
  try {
    const s = await getSettings();
    const st = JSON.parse(s.review_stats || '{"n":0,"sum":0}');
    await setSetting('review_stats', JSON.stringify({ n: st.n + 1, sum: st.sum + r.stars }));
  } catch (e) { /* stats only */ }
  if (r.stars >= 4 && r.text) {
    await sendText(chatId,
      '🙏 <b>በጣም እናመሰግናለን!</b>\n\nአስተያየትዎን በግሩፓችን በስምዎ (' + esc(r.name) + ') እንለጥፈው?\n' +
      `<i>Thank you so much! May we post it in our group with your first name (${esc(r.name)})?</i>`,
      [[{ text: '✅ አዎ · Yes', callback_data: 'rv:pub:' + id }], [{ text: '🔒 አይ፣ ለእናንተ ብቻ · No, just for you', callback_data: 'rv:priv:' + id }]]);
    return true;
  }
  await sendText(chatId, r.stars >= 4
    ? '🙏 <b>እናመሰግናለን!</b>\n<i>Thank you!</i>'
    : '🙏 <b>እናመሰግናለን።</b> መልዕክትዎ ለባለቤቱ ደርሷል።\n<i>Thank you. Your message reached the owner.</i>', [[MENU_BTN]]);
  await reviewToOwner(id, r, false);
  return true;
}
async function reviewToOwner(id, r, publicOk) {
  const who = `<a href="tg://user?id=${encodeURIComponent(r.uid)}">${esc(r.name)}</a>` + (r.user ? ' (@' + esc(r.user) + ')' : '');
  const text = `${starLine(r.stars)} <b>A review from ${who}</b>\n\n` +
    (r.text ? '«' + esc(r.text) + '»\n\n' : '<i>(no words)</i>\n\n') +
    (r.stars <= 3 ? '⚠️ <i>Only you see this. Tap their name to open the chat and help them.</i>'
      : publicOk ? '✅ <i>They said it may be posted in the group with their first name.</i>'
        : '🔒 <i>They asked to keep it private.</i>');
  const kb = publicOk ? [[{ text: '✅ Post in the group', callback_data: 'admin:rvok:' + id }], [{ text: '✖ Not now', callback_data: 'admin:rvno:' + id }]] : null;
  for (const adm of adminUids()) await sendText(adm, text, kb);
}
function reviewPostHtml(r) {
  return `${starLine(r.stars)}\n\n«${esc(r.text)}»\n\n— <b>${esc(r.name)}</b>, የአማርኛ ካፕሽን ፕሮ ተጠቃሚ\n<i>${esc(r.name)}, an Amharic Captions Pro customer</i>`;
}
async function postReview(chatId, messageId, cbId, adminUid, id, ok) {
  const raw = await kvGet('review:' + id);
  const r = raw ? JSON.parse(raw) : null;
  if (!r || !r.pub || (await kvGet('review:posted:' + id))) { await answerCb(cbId, 'Already done or expired'); return; }
  if (!ok) { await answerCb(cbId, 'Not posted'); await editText(chatId, messageId, `✖ Not posted — the review from ${esc(r.name)}.`); return; }
  await kvPut('review:posted:' + id, '1', 60 * 60 * 24 * 30);
  const p = await sendGroupDraft(SUPPORT_GROUP, { k: 'text', html: reviewPostHtml(r) }, GROUP_POST_KB());
  if (!p || !p.ok || !p.result) {
    await kvDel('review:posted:' + id);
    await answerCb(cbId, 'Telegram refused it');
    await sendText(chatId, '⚠️ Telegram refused the post. The bot must be an admin of the group.');
    return;
  }
  const url = groupPostUrl(p.result.message_id);
  await audit(adminUid, 'group_review', r.uid + ' ' + r.stars + '* #' + p.result.message_id);
  try {
    const list = JSON.parse((await getSettings()).review_public || '[]');
    list.unshift({ stars: r.stars, text: String(r.text || '').slice(0, 300), name: String(r.name || '').slice(0, 32) });
    await setSetting('review_public', JSON.stringify(list.slice(0, 8)));
  } catch (e) { log('warn', 'review_public_failed', { err: String((e && e.message) || e) }); }
  await answerCb(cbId, 'Posted');
  await editText(chatId, messageId, `✅ <b>Posted</b> — the review from ${esc(r.name)}. They were told.`, [[{ text: '👀 Open the post', url }]]);
  await sendText(r.uid, '🎉 <b>አስተያየትዎ በግሩፓችን ተለጥፏል!</b> እናመሰግናለን።\n<i>Your review is posted in our group. Thank you!</i>',
    [[{ text: '👀 ይመልከቱ · See it', url }]]);
}

const GROUP_FAQ = {
  price: () => `💰 <b>${PRICE}</b> ለ1 ዓመት — ወይም 1 ወር ETB ${money(PLANS.m1.etb)} · 3 ወር ETB ${money(PLANS.m3.etb)}። ዝማኔዎች በነጻ።\n` +
    `<i>${PRICE} for 1 year — or 1 month ETB ${money(PLANS.m1.etb)} · 3 months ETB ${money(PLANS.m3.etb)}. Free updates.</i>\n\n` +
    `🏦 ክፍያ በ @AmharicCaptionsBot ብቻ — ለ <b>${ACCT_NAME}</b>።\n` +
    `<i>Pay only through @AmharicCaptionsBot, to ${ACCT_NAME}.</i>`,
  trial: async () => {
    const mins = trialTerms(await getSettings()).minutes;
    return `🎁 ፓነሉን ይጫኑ — <b>${mins} ደቂቃ በነጻ</b> ይሞክሩ (በፕሮግራሙ ውስጥ «በቴሌግራም ይቀበሉ»)፤ ክፍያ አያስፈልግም።\n` +
      `<i>Install the panel and try ${mins} minutes free (press “Get them in Telegram” in it) — no payment.</i>`;
  },
  install: (chatId) => '📲 <b>①</b> ያውርዱ · <i>download</i>  <b>②</b> Premiere / After Effects ይዝጉ፣ <b>Install</b> ን ያስኪዱ · <i>close them, run Install</i>\n' +
    '<b>③</b> Premiere ይክፈቱ → <b>Window → Extensions → Amharic Captions Pro</b>\n' +
    '✂️ CapCut / DaVinci፦ ዴስክቶፕ ላይ <b>Amharic Captions Studio</b> ን ይክፈቱ · <i>open Amharic Captions Studio on your desktop</i>\n\n' +
    (GROUP_TOPICS.windows || GROUP_TOPICS.mac
      ? `🪟 / 🍎 ሙሉ መመሪያ፦ ${topicRef(chatId, 'windows', 'Windows guide')} · ${topicRef(chatId, 'mac', 'Mac guide')} <i>(full steps in the guide topics)</i>`
      : ''),
};
const GROUP_FAQ_KB = {
  price: () => [[OPEN_BOT_BTN]],
  trial: () => [[INSTALL_BTN]],
  install: () => [[INSTALL_BTN]],
};

// ── editing jobs feed ───────────────────────────────────────────────────────
// Public job channels (AMH_JOB_CHANNELS) are read from their public web page
// (t.me/s/<channel>, the page anyone can open in a browser — a bot cannot
// join other people's channels). Only video-editing jobs are kept, posted as
// a short card with a link to the original post, into the support group's
// jobs topic (AMH_SUPPORT_GROUP + "jobs:<id>" in AMH_GROUP_TOPICS). A job seen
// in two channels is posted once. Off until the owner turns it on in the admin
// dashboard. Two channels per minute, so each is checked every few minutes.
let SUPPORT_GROUP = '';
let JOB_CHANNELS = [];
const JOBS_PER_TICK = 2;
const JOBS_MAX_POSTS_PER_TICK = 5;
const JOB_SEED_HOURS = 24;
// (JOB_SEEN_TTL is gone: the dedupe markers moved from KV to the jobs_seen
// table in migration 0022, where the same 30-day window is applied by
// pruneOld() instead of by a KV TTL.)
// Strong: clearly video work. Weak: "editor" / "editing" — kept only when
// nothing says it is about text (copy editor, editor-in-chief…).
const JOB_STRONG = /video\s*-?\s*edit|film\s*edit|premiere|after\s*effects|motion\s*graphic|videograph|capcut|davinci|post[- ]?production|colou?rist|reels?\s*edit|youtube\s*edit|ቪዲዮ|ቪድዮ|ኤዲተር|ኢዲተር|ኤዲቲንግ/i;
const JOB_WEAK = /\bedit(or|ors|ing)\b/i;
const JOB_TEXT_EDITOR = /copy\s*-?\s*edit|editor[- ]?in[- ]?chief|news\s*editor|text\s*editor|code\s*editor|proof\s*-?read|language\s*editor|journal|content\s*writer/i;

const jobsEnabled = async () => (await getSettings()).jobs_feed === '1';

function htmlToText(h) {
  return String(h || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

// Posts on a t.me/s/<channel> page: [{ id, text, at }], oldest first.
function parseJobPage(html) {
  const out = [];
  for (const p of String(html || '').split('data-post="').slice(1)) {
    const id = /^[^/"]+\/(\d+)"/.exec(p);
    const body = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(p);
    if (!id || !body) continue;
    const time = /<time datetime="([^"]+)"/.exec(p);
    out.push({ id: Number(id[1]), text: htmlToText(body[1]).trim(), at: time ? Date.parse(time[1]) : NaN });
  }
  return out.sort((a, b) => a.id - b.id);
}

const cleanJobLine = (s) => String(s || '')
  .replace(/^[\s\d.)\-–•*#:]+/, '')
  .replace(/^(job\s*(?:title|position)|position(\s*\d+)?|title|vacancy|role|የ[ሥስ]ራው?\s*(?:መደብ|መጠሪያ|ርዕስ))\s*[:：\-–]\s*/i, '')
  .replace(/\s+/g, ' ').trim();

// Lines that only list acceptable fields/requirements. A job's role is named in
// its title and bullets; "Film Production" inside a qualification list must not
// make a Commercial Nominative Officer post look like an editing job.
const JOB_NON_ROLE = /^(?:qualification|qualifications|requirement|requirements|field of study|discipline|experience)\b|^(?:ቅምቆል|የሚፈቀዳቸው|የሚጠበቀው|የልምድ)/i;
const stripLead = (l) => String(l).replace(/^[^\p{L}\p{N}]+/u, '');
// Where a post names its role: "Job Title: …", "Job Position: …", "Position 2: …",
// Afriwork's "የስራው መጠሪያ: …".
const JOB_TITLE_LABEL = /^(?:job\s*(?:title|position)|position(?:\s*\d+)?|title|vacancy|role|የ[ሥስ]ራው?\s*(?:መደብ|መጠሪያ|ርዕስ))\s*[:：]/i;
// Video roles without the word "edit" — editing jobs in practice. (TikTok /
// YouTube alone are not: "TikTok live ልብስ አስተዋዋቂ" is a live seller.)
const JOB_VIDEO_ROLE = /content\s*creator|videograph|camera\s*(?:man|operator|person)|multimedia|\bmotion\b/i;
const isVideoRole = (l) => JOB_STRONG.test(l) || JOB_VIDEO_ROLE.test(l) || (JOB_WEAK.test(l) && !JOB_TEXT_EDITOR.test(l));

// A video-editing job in this post? → { title, company, location, deadline, salary, type } or null.
function jobFromText(text) {
  const t = String(text || '');
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  // The role is what the post is TITLED, not what it asks for. A Content
  // Creator post whose requirements said "Basic video editing or graphic
  // design skills." went out with that line as its title, and a Graphic
  // Designer asking for Premiere looked like an editing job. Title lines are
  // the labelled ones if the post has any, else its first two lines.
  const labelled = lines.filter((l) => JOB_TITLE_LABEL.test(stripLead(l)));
  const heads = labelled.length ? labelled : lines.filter((l) => !JOB_NON_ROLE.test(stripLead(l))).slice(0, 2);
  const titleLine = heads.find((l) => l.length < 140 && isVideoRole(cleanJobLine(stripLead(l))));
  if (!titleLine) return null;
  const field = (re) => {
    for (const l of lines) {
      const m = re.exec(l);
      // "Addis Ababa, Ethiopia Position Type: Freelance": stop at the next label.
      if (m && m[1].trim()) {
        return m[1].replace(/\s+(?:position\s*type|job\s*type|salary|deadline|experience)\s*[:：].*$/i, '').trim().slice(0, 60);
      }
    }
    return '';
  };
  const title = cleanJobLine(stripLead(titleLine)).slice(0, 90);
  if (!title) return null;
  return {
    title,
    // English labels, Afriwork's Amharic labels, and Ethiojobs' "at COMPANY" line.
    company: field(/^(?:company(?:\s*name)?|employer|organi[sz]ation|hiring\s*company|ድርጅት|የድርጅቱ\s*ስም|ቀጣሪ)\s*[:：]\s*(.+)$/i) ||
      field(/^at\s+([A-Z0-9][A-Z0-9&.,'()\- ]{2,59})$/),
    location: field(/^(?:work\s*location|job\s*location|location|place\s*of\s*work|city|የ[ሥስ]ራው?\s*ቦታ)\s*[:：]\s*(.+)$/i),
    deadline: field(/^(?:application\s*deadline|deadline(?:\s*date)?|apply\s*before|closing\s*date|የማመልከቻ\s*ማብቂያ\s*ቀን)\s*[:：]\s*(.+)$/i),
    salary: field(/^(?:salary(?:\s*\/\s*compensation)?|compensation|ደሞዝ(?:\s*\/\s*ክፍያ)?|ደመወዝ)\s*[:：]\s*(.+)$/i),
    type: field(/^(?:job\s*type|employment(?:\s*type)?|የ[ሥስ]ራው?\s*አይነት)\s*[:：]\s*(.+)$/i),
  };
}

// Same title at the same company = the same job, whichever channel posted it.
// Posts that name no company (Afriwork) use the deadline's digits instead, so
// its English and Amharic copies of one job match ("October 7th, 2026" → 72026).
async function jobKey(j) {
  const who = j.company || String(j.deadline || '').replace(/\D+/g, '');
  const norm = (j.title + '|' + who).toLowerCase()
    .replace(/&amp;|&|\band\b|እና/g, ' ').replace(/[^\p{L}\p{N}|]+/gu, '');
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(norm));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// One job card. Compact labelled rows read best on a phone; fields the post
// did not mention are omitted rather than left blank, so a sparse vacancy
// renders cleanly. The chip is a label, not a link — the tappable button
// under the card does the acting.
function jobMessage(j, channel) {
  const rows = [
    j.company && `🏢 ${esc(j.company)}`,
    j.location && `📍 ${esc(j.location)}`,
    j.type && `🕒 ${esc(j.type)}`,
    j.deadline && `⏰ ${esc(j.deadline)}`,
    j.salary && `💰 ${esc(j.salary)}`,
  ].filter(Boolean);
  const body = rows.length ? `\n\n${rows.join('\n')}\n` : '';
  return (
    `🎬 <b>${esc(j.title)}</b>${body}\n` +
    `━━━━ [ ዝርዝር እና ማመልከቻ ] ━━━━\n` +
    `<i>Source: @${esc(channel)}</i>\n\n` +
    '⚠️ ለስራ ማመልከቻ ገንዘብ አይክፈሉ። <i>Never pay to apply for a job.</i>'
  );
}

// The same card in the public jobs channel, with a way into the group. A
// failure here never blocks the group post or the "seen" mark.
async function postJobToPublicChannel(job, channel, postId) {
  if (!JOBS_PUBLIC) return;
  const r = await safeSend(tg(TOKEN, 'sendMessage', {
    chat_id: JOBS_PUBLIC, text: jobMessage(job, channel), parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [
      [{ text: '👆 Details & how to apply', url: `https://t.me/${channel}/${postId}` }],
      [{ text: '💬 ግሩፑን ይቀላቀሉ · Discuss in the group', url: topicUrl('discussion') || SUPPORT_INVITE }],
      // Jobs bring editors in; the tool is one quiet tap away, never the post.
      [{ text: '🎬 ነጻ የአማርኛ ካፕሽን · Free Amharic captions', url: BOT_URL + '?start=jobs' }],
    ] },
  }));
  if (!(r && r.ok)) log('warn', 'jobs_public_post_failed', { channel, id: postId, err: r && r.description });
}

// One-time fill (admin: /postjobs) of the public jobs channel, or — with no
// channel — of the group's Editing Jobs topic (e.g. after it was emptied). The
// jobs sent in the last 10 days are re-read from their source post and
// re-checked with today's rules — the title decides, English/Amharic copies
// merge — so the duplicates and mistakes of the feed's first days never come
// back. Oldest first. Runs once; '/postjobs force' repeats it.
async function backfillJobsChannel(chatId, force) {
  const toTopic = !JOBS_PUBLIC;
  if (toTopic && (!SUPPORT_GROUP || !GROUP_TOPICS.jobs)) {
    await sendText(chatId, 'ℹ️ No Editing Jobs topic is set (AMH_SUPPORT_GROUP / AMH_GROUP_TOPICS jobs:ID).');
    return;
  }
  const doneKey = toTopic ? 'jobs_backfill_topic_done' : 'jobs_backfill_done';
  const done = (await getSettings())[doneKey];
  if (done && !force) {
    await sendText(chatId, `ℹ️ Already done (${esc(done)}). Send <code>/postjobs force</code> to post them again.`);
    return;
  }
  // 20 rows max: each one is a fetch + a send, inside the Worker's subrequest budget.
  const { results } = await DB.prepare(
    "SELECT source FROM jobs_seen WHERE seen_at >= datetime('now', '-10 days') ORDER BY seen_at ASC LIMIT 20").all();
  const keys = new Set();
  let posted = 0;
  let skipped = 0;
  for (const r of results || []) {
    const m = /^([A-Za-z0-9_]{4,40})\/(\d+)$/.exec(String(r.source || ''));
    let html = '';
    if (m) {
      try {
        const res = await fetch(`https://t.me/${m[1]}/${m[2]}?embed=1&mode=tme`, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AmharicCaptionsBot job feed)', 'Accept-Language': 'en' },
        });
        if (res.ok) html = await res.text();
      } catch (e) { /* unreadable: skipped */ }
    }
    const body = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(html);
    const job = body ? jobFromText(htmlToText(body[1]).trim()) : null;
    const k = job ? await jobKey(job) : '';
    if (!job || keys.has(k)) { skipped++; continue; }
    keys.add(k);
    if (toTopic) {
      const res = await safeSend(tg(TOKEN, 'sendMessage', {
        chat_id: SUPPORT_GROUP, message_thread_id: Number(GROUP_TOPICS.jobs), text: jobMessage(job, m[1]),
        parse_mode: 'HTML', disable_web_page_preview: true,
        reply_markup: { inline_keyboard: [[{ text: '👆 Details & how to apply', url: `https://t.me/${m[1]}/${m[2]}` }]] },
      }));
      if (!(res && res.ok)) { skipped++; log('warn', 'jobs_backfill_post_failed', { source: r.source, err: res && res.description }); continue; }
    } else {
      await postJobToPublicChannel(job, m[1], Number(m[2]));
    }
    posted++;
  }
  await setSetting(doneKey, new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' '));
  await sendText(chatId, `📢 Posted <b>${posted}</b> job(s) to ${toTopic ? 'the Editing Jobs topic' : esc(JOBS_PUBLIC)}.\n` +
    `Skipped ${skipped}: duplicates (e.g. the Amharic copy of an Afriwork job), not editing jobs, or unreadable.`);
  log('info', 'jobs_backfill', { posted, skipped });
}

// Monday morning (Ethiopian time) once a week: how many editing jobs went out
// in the last 7 days — the post people forward. Counts the jobs feed's own
// ledger (jobs_seen), so it needs nothing new stored.
async function postWeeklyJobsDigest() {
  if (!SUPPORT_GROUP || !GROUP_TOPICS.jobs) return false;
  if (!(await jobsEnabled())) return false;
  const eat = new Date(Date.now() + 3 * 3600 * 1000);
  if (eat.getUTCDay() !== 1 || eat.getUTCHours() < 8 || eat.getUTCHours() >= 14) return false;
  const week = eat.toISOString().slice(0, 10);
  if ((await getSettings()).jobs_digest_week === week) return false;
  const row = await DB.prepare(
    "SELECT COUNT(*) AS n, COUNT(DISTINCT substr(source, 1, instr(source, '/') - 1)) AS ch " +
    "FROM jobs_seen WHERE seen_at >= datetime('now', '-7 days')").first();
  const n = row ? Number(row.n) || 0 : 0;
  const ch = row ? Number(row.ch) || 0 : 0;
  await setSetting('jobs_digest_week', week);   // once, even if nothing to say
  if (!n) return false;
  const jobsUrl = topicUrl('jobs') || SUPPORT_INVITE;
  // Share the jobs themselves: the public channel when there is one, else the
  // Editing Jobs topic (t.me/<group>/<topic> opens for non-members too).
  const jobsHome = /^@[A-Za-z0-9_]{4,}$/.test(JOBS_PUBLIC) ? 'https://t.me/' + JOBS_PUBLIC.slice(1) : jobsUrl;
  const share = 'https://t.me/share/url?url=' + encodeURIComponent(jobsHome) +
    '&text=' + encodeURIComponent('Every video editing job in Ethiopia, in one place — free.');
  const jobsMins = trialTerms(await getSettings()).minutes;
  const text =
    '📊 <b>የዚህ ሳምንት የኤዲቲንግ ስራዎች · This week in editing jobs</b>\n\n' +
    `💼 <b>${n}</b> ስራዎች ከ <b>${ch}</b> የስራ ቻናሎች ተለጥፈዋል።\n` +
    `<i>${n} video editing jobs from ${ch} job channels, posted as they appeared.</i>\n\n` +
    'አዳዲሶቹ በደቂቃዎች ውስጥ ይለጠፋሉ። ኤዲተር ጓደኛዎን ይጋብዙ!\n' +
    '<i>New ones appear within minutes. Know an editor? Share it.</i>\n\n' +
    `🎬 ለቪዲዮዎችዎ የአማርኛ ካፕሽን? <b>Amharic Captions Pro</b> — ${jobsMins} ደቂቃ በነጻ፣ ያለ ኢንተርኔት። @AmharicCaptionsBot\n` +
    `<i>Amharic captions for your videos? Amharic Captions Pro — ${jobsMins} minutes free, works offline.</i>`;
  const kb = [[{ text: '💼 ስራዎቹን ይመልከቱ · See the jobs', url: jobsUrl }],
              [{ text: '📣 ለጓደኛ ያጋሩ · Share with a friend', url: share }]];
  await safeSend(tg(TOKEN, 'sendMessage', { chat_id: SUPPORT_GROUP, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: kb } }));
  if (JOBS_PUBLIC) {
    await safeSend(tg(TOKEN, 'sendMessage', { chat_id: JOBS_PUBLIC, text, parse_mode: 'HTML', disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[{ text: '💬 ግሩፑን ይቀላቀሉ · Join the group', url: SUPPORT_INVITE }], kb[1]] } }));
  }
  log('info', 'jobs_digest_posted', { n, channels: ch });
  return true;
}

async function scanJobChannel(channel, budget) {
  let html = '';
  try {
    const r = await fetch(`https://t.me/s/${encodeURIComponent(channel)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AmharicCaptionsBot job feed)', 'Accept-Language': 'en' },
    });
    if (!r.ok) { log('warn', 'jobs_fetch_failed', { channel, status: r.status }); return 0; }
    html = await r.text();
  } catch (e) {
    log('warn', 'jobs_fetch_failed', { channel, err: String((e && e.message) || e) });
    return 0;
  }
  const posts = parseJobPage(html);
  if (!posts.length) return 0;
  // High-water mark in D1, not KV. See migration 0022: when this write used to
  // fail (KV over quota answers 429 and kvPut swallows it) `last` stayed 0, so
  // every tick treated every post as new and re-sent the whole batch to the
  // group once a minute. This read can no longer silently return nothing.
  const chKey = channel.toLowerCase();
  const st = await DB.prepare('SELECT last_id FROM jobs_state WHERE channel = ?').bind(chKey).first();
  const first = !st;
  const last = st ? Number(st.last_id) || 0 : 0;
  const now = Date.now();
  let sent = 0;
  let upTo = last;
  for (const p of posts) {
    if (p.id <= last) continue;
    // Only today's jobs, never a channel's whole history — including the very
    // first look. (The old `!first ||` short-circuited the age check, so adding
    // a channel dumped its last 20 posts, old ones included, into the topic.)
    const fresh = Number.isFinite(p.at) && now - p.at < JOB_SEED_HOURS * 3600 * 1000;
    const job = fresh ? jobFromText(p.text) : null;
    if (job) {
      if (sent >= budget) break; // pick it up on the next pass
      const jk = await jobKey(job);
      const seen = await DB.prepare('SELECT 1 FROM jobs_seen WHERE k = ?').bind(jk).first();
      if (!seen) {
        const r = await safeSend(tg(TOKEN, 'sendMessage', {
          chat_id: SUPPORT_GROUP, message_thread_id: Number(GROUP_TOPICS.jobs), text: jobMessage(job, channel),
          parse_mode: 'HTML', disable_web_page_preview: true,
          reply_markup: { inline_keyboard: [[{ text: '👆 Details & how to apply', url: `https://t.me/${channel}/${p.id}` }]] },
        }));
        if (!(r && r.ok)) { log('warn', 'jobs_post_failed', { channel, id: p.id, err: r && r.description }); break; }
        await postJobToPublicChannel(job, channel, p.id);
        await DB.prepare(
          `INSERT INTO jobs_seen (k, source) VALUES (?, ?)
           ON CONFLICT(k) DO UPDATE SET source = excluded.source, seen_at = datetime('now')`
        ).bind(jk, channel + '/' + p.id).run();
        sent++;
      }
    }
    upTo = p.id;
  }
  if (first) upTo = Math.max(upTo, posts[posts.length - 1].id);
  if (upTo > last) {
    await DB.prepare(
      `INSERT INTO jobs_state (channel, last_id, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(channel) DO UPDATE SET last_id = excluded.last_id, updated_at = datetime('now')`
    ).bind(chKey, upTo).run();
  }
  if (sent) log('info', 'jobs_posted', { channel, sent });
  return sent;
}

// Every minute (cron): the next two channels in turn.
async function scanJobs() {
  if (!SUPPORT_GROUP || !GROUP_TOPICS.jobs || !JOB_CHANNELS.length) return 0;
  if (!(await jobsEnabled())) return 0;
  const rr = (Math.floor(Date.now() / 60000) * JOBS_PER_TICK) % JOB_CHANNELS.length;
  let sent = 0;
  for (let i = 0; i < Math.min(JOBS_PER_TICK, JOB_CHANNELS.length); i++) {
    sent += await scanJobChannel(JOB_CHANNELS[(rr + i) % JOB_CHANNELS.length], JOBS_MAX_POSTS_PER_TICK - sent);
    if (sent >= JOBS_MAX_POSTS_PER_TICK) break;
  }
  // No cursor write here any more. It was an unconditional KV put with no TTL,
  // rewritten on every one of the 1,440 daily cron ticks: 1,440 puts/day by
  // itself, which exceeds the 1,000/day free-tier limit before any user
  // traffic, and it re-broke the quota every day. It only had to remember
  // "which channels to check next", which the clock above now answers.
  // (minute * JOBS_PER_TICK) steps by exactly JOBS_PER_TICK per tick, as the
  // stored counter did, so coverage is unchanged; a missed or delayed tick just
  // shifts the sweep phase, which costs nothing because every channel keeps its
  // own jobs:last high-water mark and skips posts it has already seen.
  return sent;
}

async function handleGroupMessage(msg, text) {
  const chatId = msg.chat.id;
  const user = msg.from || {};

  // Forum topics: remember ids and names as Telegram reports them. There is no
  // listing API, so these service messages are the only inventory /topics has.
  if (msg.message_thread_id) {
    const patch = {};
    const named = msg.forum_topic_created || msg.forum_topic_edited;
    if (named && named.name) patch.n = String(named.name);
    if (msg.forum_topic_closed) patch.s = 'closed';
    else if (msg.forum_topic_reopened) patch.s = 'open';
    await noteTopic(chatId, msg.message_thread_id, patch);
  }

  // Joins: drop the service line. No welcome message (2026-12-23, owner): one
  // per join filled the read-only group and pinged everyone; the pinned post
  // and the description already say what it said. A welcome left from before
  // is taken down at the next join.
  if (msg.new_chat_members) {
    await groupDelete(chatId, msg.message_id);
    const people = msg.new_chat_members.filter((m) => !m.is_bot);
    if (!people.length) return;
    // Membership we are being told about anyway — record it, so "did they join"
    // is answerable later without asking the API for every customer.
    for (const m of people) await markGroupJoined(m.id);
    const wkey = 'grp:welcome:' + chatId;
    const prev = await kvGet(wkey);
    if (prev) { await groupDelete(chatId, Number(prev)); await kvDel(wkey); }
    return;
  }
  if (msg.left_chat_member) {
    await groupDelete(chatId, msg.message_id);
    await markGroupLeft(msg.left_chat_member.id);
    return;
  }

  // A key / Machine ID / code posted in the open: take it down, say why.
  const body = text || String(msg.caption || '');
  const secret = groupSecretKind(body);
  if (secret) {
    await groupDelete(chatId, msg.message_id);
    const name = esc(user.first_name || user.username || '');
    const what = secret === 'key' ? 'license key' : secret === 'code' ? 'activation code' : 'Machine ID';
    await groupSend(msg,
      `🔒 ${name ? name + '፣ ' : ''}መልዕክትዎን አጥፍቼዋለሁ — ${what} ነበረበት። ይህን በግል ለ @AmharicCaptionsBot ብቻ ይላኩ።\n` +
      `<i>I removed your message because it contained a ${what}. Send it only to @AmharicCaptionsBot in a private chat.</i>`,
      [[OPEN_BOT_BTN]]);
    log('info', 'group_secret_removed', { kind: secret });
    return;
  }

  // A spam link in the support group: take it down. One notice per 10 minutes,
  // so a spam wave does not become a wave of bot messages.
  if (SUPPORT_GROUP && String(chatId) === SUPPORT_GROUP && groupSpamLink(msg) && !(await groupMayLink(msg))) {
    const del = await groupDelete(chatId, msg.message_id);
    if (!del || !del.ok) { log('error', 'group_link_delete_failed', { err: del && del.description }); return; }
    log('info', 'group_link_removed', {});
    const nkey = 'grp:linknote:' + chatId;
    if (!(await kvGet(nkey))) {
      await kvPut(nkey, '1', 10 * 60);
      await groupSend(msg,
        '🔗 አንድ ሊንክ አጥፍቻለሁ — ይህ ግሩፕ ስለ አማርኛ ካፕሽን ብቻ ነው። የቪዲዮ ሊንክ (YouTube፣ TikTok፣ Instagram፣ Google Drive) ይቻላል።\n' +
        '<i>I removed a link: this group is about Amharic captions only. Video links (YouTube, TikTok, Instagram, Google Drive) are fine.</i>');
    }
    return;
  }

  // /start or /help in the group: a short guide, never prices or accounts.
  const lower = text.toLowerCase();
  if (/^\/(start|help|menu)(@amhariccaptionsbot)?\b/.test(lower)) {
    await groupSend(msg, groupWelcomeNew([], chatId), [[INSTALL_BTN], [OPEN_BOT_BTN]]);
    return;
  }

  // Common questions from members (admins answer themselves; replies to a
  // person are a conversation, not a question for the bot).
  if (!text || isAdmin(user.id) || msg.sender_chat || msg.reply_to_message && !msg.reply_to_message.forum_topic_created) return;
  if (!looksLikeQuestion(text)) return;
  const intent = intentOf(text);
  if (!GROUP_FAQ[intent]) return;
  const ckey = `grp:faq:${chatId}:${intent}`;
  if (await kvGet(ckey)) return;
  await kvPut(ckey, '1', GROUP_FAQ_COOLDOWN);
  await groupSend(msg, await GROUP_FAQ[intent](chatId), GROUP_FAQ_KB[intent](), true);
}

// ── Buyer FSM flow (port of handle_buyer_message) ───────────────────────────
const MACHINE_ID_RE = /\b(?:[0-9a-f]{16}|[0-9a-f]{8})\b/i;
function suspiciousMid(mid) {
  mid = mid.toLowerCase();
  if (mid.length !== 8 && mid.length !== 16) return true;
  if (new Set(mid).size === 1) return true;
  if (['00000000', '11111111', '12345678', 'abcdef01', 'deadbeef', 'feedface', 'cafebabe'].includes(mid)) return true;
  if (mid.length === 16 && mid === mid.slice(0, 8).repeat(2)) return true;
  const seq = '0123456789abcdef';
  for (let i = 0; i <= seq.length - 8; i++) {
    if (mid === seq.slice(i, i + 8) || mid === [...seq.slice(i, i + 8)].reverse().join('')) return true;
  }
  return false;
}

// ── the customer's home screen, FAQ and plain-language answers ──────────────
// The home screen depends on where the customer is: a newcomer sees the offer,
// someone who paid sees their place in line, an owner sees their key — never
// the sales pitch again.
async function customerState(uid) {
  let pend = null;
  try {
    pend = await DB.prepare("SELECT id FROM orders WHERE uid=? AND status='pending' ORDER BY id DESC LIMIT 1")
      .bind(String(uid)).first();
  } catch (e) { /* fall through */ }
  if (pend) {
    const pos = await DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE status='pending' AND id<=?").bind(pend.id).first();
    return { kind: 'pending', id: pend.id, pos: (pos && pos.n) || 1 };
  }
  if (await isBuyer(uid)) return { kind: 'owner' };
  return { kind: 'new' };
}

const INSTALL_BTN = { text: '📲 አጫጫን · Install guide', url: `${SITE_URL}/install` };
const SUPPORT_BTN = { text: '💬 ሰው ያናግሩ · Ask a person', url: SUPPORT_URL };
const MENU_BTN = { text: '⬅ ወደ ዋና ገጽ · Menu', callback_data: 'menu:home' };

function pendingText(st, first = '') {
  const name = first ? `${esc(first)}, ` : '';
  return `⏳ ${name}<b>ትዕዛዝ #${st.id} እየተረጋገጠ ነው</b> — በተራ <b>#${st.pos}</b>\n` +
    `<i>Order #${st.id} is being checked — #${st.pos} in line.</i>\n\n` +
    '🔑 ሲረጋገጥ እዚሁ ቻት እናሳውቅዎታለን — ሌላ ምንም ማድረግ አያስፈልግም።\n' +
    '<i>We will tell you right here once it is confirmed — nothing else to do.</i>\n\n' +
    '⏱ አብዛኛውን ጊዜ በጥቂት ሰዓታት ውስጥ (በኢትዮጵያ የስራ ሰዓት)።\n' +
    '<i>Usually within a few hours (Ethiopian working hours).</i>\n\n' +
    '📲 እስከዚያው መተግበሪያውን ይጫኑ። <i>Meanwhile, install the app.</i>';
}

async function homeScreen(uid, first = '', offer = null) {
  const st = await customerState(uid);
  if (st.kind === 'pending') {
    return { text: pendingText(st, first), kb: [[INSTALL_BTN], [FAQ_BTN], [SUPPORT_BTN]] };
  }
  if (st.kind === 'owner') {
    const name = first ? `${esc(first)}, ` : '';
    return {
      text: `✅ ${name}<b>አማርኛ ካፕሽን ፕሮ አለዎት።</b>\n<i>You own Amharic Captions Pro.</i>\n\n` +
        '📱 ፈቃድዎ፣ ማደሻ፣ ስጦታ እና ጥያቄዎች — ሁሉም በአፑ ውስጥ ናቸው።\n' +
        '<i>Your license, renewal, gifts and answers are all in the app.</i>',
      kb: [[APP_BTN], [{ text: '🔑 ቁልፌ · My key', callback_data: 'menu:mykey' }], [SUPPORT_BTN], ...(await inviteRow(uid))],
    };
  }
  return {
    text: await heroText(first, offer),
    kb: [[APP_BTN], [{ text: '📥 በነጻ ይሞክሩ · Try it free', callback_data: 'dl:menu' }], [SUPPORT_BTN], ...(await inviteRow(uid))],
  };
}

const FAQ = {
  price: {
    btn: '💰 ዋጋው ስንት ነው? · Price',
    text: () => `💰 <b>ዋጋ / Price</b>\n\n` +
      `• <b>1 ዓመት — ${PRICE}</b> ⭐\n` +
      `• 1 ወር — ETB ${money(PLANS.m1.etb)}\n• 3 ወር — ETB ${money(PLANS.m3.etb)}\n` +
      `<i>1 year ${PRICE} · 1 month ETB ${money(PLANS.m1.etb)} · 3 months ETB ${money(PLANS.m3.etb)}. ` +
      `Start with months — take the year within ${UPGRADE_DAYS} days and what you paid is deducted.</i>\n\n` +
      '✅ ለአንድ ኮምፒውተር · ዝማኔዎች በነጻ\n<i>For one computer · updates are free.</i>\n\n' +
      '🏦 ክፍያ በባንክ ዝውውር (CBE፣ አቢሲኒያ፣ ዘመን) — «ክፍያ» ይንኩ።\n<i>Bank transfer (CBE, Abyssinia, Zemen) — tap Pay.</i>',
    kb: () => [[{ text: '💳 ክፍያ · Pay', callback_data: 'menu:pay' }]],
  },
  trial: {
    btn: '🎁 በነጻ መሞከር እችላለሁ? · Free trial',
    text: async () => {
      const mins = trialTerms(await getSettings()).minutes;
      return '🎁 <b>በነጻ መሞከር / Free trial</b>\n\n' +
        `ፓነሉን ይጫኑ — <b>${mins} ደቂቃ በነጻ</b> ይሞክሩ (በፕሮግራሙ ውስጥ «በቴሌግራም ይቀበሉ» ይጫኑ)፤ ክፍያ አያስፈልግም። ከወደዱት በኋላ ብቻ ይክፈሉ።\n` +
        `<i>Install the panel and try ${mins} minutes free (press “Get them in Telegram” in it) — no payment. Pay only if you like it.</i>`;
    },
    kb: () => [[INSTALL_BTN]],
  },
  need: {
    btn: '🖥 ምን ያስፈልገኛል? · Requirements',
    text: () => '🖥 <b>ምን ያስፈልጋል? / What do I need?</b>\n\n' +
      '• Windows (64-bit) ወይም Mac (Intel ወይም M1/M2/M3)\n<i>  Windows (64-bit) or Mac (Intel or Apple silicon)</i>\n' +
      '• <b>Premiere Pro</b> ወይም <b>After Effects</b> 2022+ — ካፕሽኑ በቀጥታ ታይምላይኑ ላይ ይገባል\n<i>  Premiere Pro or After Effects 2022+ — captions go straight onto the timeline</i>\n' +
      '• <b>CapCut</b> ወይም <b>DaVinci Resolve</b> — «Amharic Captions Studio» መተግበሪያ፦ ቪዲዮውን እያዩ ያስተካክሉ፣ የ .srt ፋይሉን ያስገቡ\n<i>  CapCut or DaVinci Resolve — the Amharic Captions Studio app: fix the captions while watching the video, then import the .srt</i>\n' +
      '• ቪዲዮዎ ከኮምፒውተርዎ አይወጣም — ካፕሽኑ በኮምፒውተርዎ ላይ ይሰራል።\n<i>  Your video never leaves your computer — captions are made on it.</i>',
    kb: () => [[INSTALL_BTN]],
  },
  install: {
    btn: '📲 እንዴት እጭነዋለሁ? · How to install',
    text: () => '📲 <b>አጫጫን / Installing</b>\n\n' +
      '<b>①</b> ከድረ-ገጹ ያውርዱ · <i>download it from the website</i>\n' +
      '<b>②</b> Premiere እና After Effects ይዝጉ፣ ከዚያ <b>Install</b> ን ያስኪዱ · <i>close Premiere / After Effects, then run Install</i>\n' +
      '<b>③</b> Premiere ይክፈቱ → <b>Window → Extensions → Amharic Captions Pro</b>\n' +
      '✂️ CapCut / DaVinci፦ ዴስክቶፕ ላይ <b>Amharic Captions Studio</b> ን ይክፈቱ · <i>open Amharic Captions Studio on your desktop</i>\n\n' +
      'ሙሉ መመሪያው ከታች ነው። <i>The full guide is below.</i>',
    kb: () => [[INSTALL_BTN]],
  },
  when: {
    btn: '⏱ ቁልፌ መቼ ይደርሳል? · When do I get my key?',
    text: () => '⏱ <b>ቁልፌ መቼ ይደርሳል? / When do I get my key?</b>\n\n' +
      'ስክሪንሾቱን ከላኩ በኋላ በጥቂት ሰዓታት ውስጥ (በኢትዮጵያ የስራ ሰዓት) — እዚሁ ቻት ውስጥ።\n' +
      '<i>A few hours after you send the screenshot (Ethiopian working hours) — right here in this chat.</i>\n\n' +
      '🖥 ከፓነሉ «ፈቃድ ይግዙ» ከገዙ ፓነሉ በራሱ ይነቃል። 📱 ከስልክ ከገዙ አጭር ኮድ ይደርስዎታል።\n' +
      '<i>Bought with the panel’s Buy button? It activates itself. From your phone? You get a short code.</i>',
    kb: () => [[{ text: '💳 ክፍያ · Pay', callback_data: 'menu:pay' }]],
  },
  newpc: {
    btn: '🔁 ኮምፒውተር ቀየርኩ · New computer',
    text: () => '🔁 <b>ኮምፒውተር ቀየሩ? / New computer?</b>\n\n' +
      'አንድ ፈቃድ ለአንድ ኮምፒውተር ነው — ኮምፒውተር ከቀየሩ ወይም Windows እንደገና ከጫኑ ግን <b>በነጻ እናዛውርልዎታለን</b>።\n' +
      '<i>One license = one computer — but if you change computer or reinstall Windows, we move it for free.</i>\n\n' +
      'በአዲሱ ኮምፒውተር ፓነሉን ይክፈቱ፣ ከግርጌ ያለውን <b>Machine ID</b> ቀድተው «ሰው ያናግሩ» ላይ ይላኩ።\n' +
      '<i>Open the panel on the new computer, copy the Machine ID at the bottom and send it via “Ask a person”.</i>',
    kb: () => [[MID_HELP_BTN], [SUPPORT_BTN]],
  },
  key: {
    btn: '🔑 ቁልፉ አልሰራም · Key not working',
    text: () => '🔑 <b>ቁልፉ አልሰራም? / Key not working?</b>\n\n' +
      '<b>①</b> ከ«ቁልፌ» ሙሉውን ይቅዱ — ፊደል ሳይቀንሱ · <i>copy all of it from My Key</i>\n' +
      '<b>②</b> የሚሰራው ለተሰራለት ኮምፒውተር ብቻ ነው · <i>it only works on the computer it was made for</i>\n' +
      '<b>③</b> ለማግበር ኢንተርኔት ያስፈልጋል · <i>activating needs internet</i>\n\n' +
      'አሁንም ካልሰራ የስህተቱን ስክሪንሾት ይላኩልን — እናስተካክላለን።\n<i>Still not working? Send us a screenshot of the error — we will fix it.</i>',
    kb: () => [[{ text: '🔑 ቁልፌ · My Key', callback_data: 'menu:mykey' }], [SUPPORT_BTN]],
  },
  // Typed only (not one of the seven buttons): the customer asks about their
  // phone in their own words — "capcut phone lay yiseral", "ስልኬ ላይ ይሰራል".
  phone: {
    btn: '📱 በስልክ ይሰራል? · On my phone?',
    text: async () => {
      const mins = trialTerms(await getSettings()).minutes;
      return '📱 <b>በስልክ ይሰራል? / Does it work on my phone?</b>\n\n' +
        '🛠 መሣሪያው <b>በኮምፒውተር ላይ ይሰራል</b> — Windows ወይም Mac።\n' +
        '<i>The tool runs on a computer — Windows or Mac.</i>\n\n' +
        '📱 የCapCut የስልክ መተግበሪያው .srt ፋይል አይገባውም።\n' +
        '<i>The CapCut phone app cannot import .srt files.</i>\n\n' +
        '💻 ኮምፒውተር ካለዎት፦ በ«Amharic Captions Studio» ካፕሽኖችን ይሥራሉ፤ ከዚያ በኮምፒውተሩ ላይ በCapCut ያስገቡ (Text → Captions → Import)።\n' +
        '<i>If you have a computer: make the captions in “Amharic Captions Studio”, then use CapCut on the computer (Text → Captions → Import).</i>\n\n' +
        `🎁 በነጻ ይሞክሩ፦ <b>${mins} ደቂቃ በነጻ</b> — ይጫኑ፣ ከዚያ በፕሮግራሙ ውስጥ «በቴሌግራም ይቀበሉ» ይጫኑ።\n` +
        `<i>Try ${mins} minutes free — install, then press “Get them in Telegram” in the program.</i>`;
    },
    kb: () => [[INSTALL_BTN]],
  },
};
const FAQ_ORDER = ['price', 'trial', 'need', 'install', 'when', 'newpc', 'key'];

async function showFaq(chatId, messageId, topic) {
  let text;
  let kb;
  if (FAQ[topic]) {
    text = await FAQ[topic].text();
    kb = FAQ[topic].kb().concat([[{ text: '❓ ሌላ ጥያቄ · Other questions', callback_data: 'faq:home' }], [MENU_BTN]]);
  } else {
    text = '❓ <b>ጥያቄዎች / Questions</b>\n\nጥያቄዎን ይምረጡ — ወይም በራስዎ ቃላት ይጻፉልኝ።\n' +
      '<i>Pick a question — or just type it in your own words.</i>';
    kb = FAQ_ORDER.map((k) => [{ text: FAQ[k].btn, callback_data: 'faq:' + k }]).concat([[SUPPORT_BTN], [MENU_BTN]]);
  }
  if (messageId) {
    const r = await editText(chatId, messageId, text, kb);
    if (r && r.ok) return;
  }
  await sendText(chatId, text, kb);
}

// What a typed message is about. Amharic, English and Amharic typed in Latin
// letters ("waga sint", "eske meche", "aysera"), because that is how people
// actually write in Telegram. Order matters: the first match wins.
const INTENTS = [
  ['when', ['መቼ', 'meche', 'mechee', 'how long', 'when will', 'when do', 'status', 'ከፈልኩ', 'ከፍያለሁ', 'ከፍዬ', 'kefelku', 'kefeyalehu', 'kefye', 'i paid', 'i have paid', 'already paid', 'still waiting', 'ቆየ', 'koye', 'እስካሁን', 'eskahun']],
  ['newpc', ['new computer', 'new laptop', 'new pc', 'another computer', 'other computer', 'reinstall', 'format', 'ፎርማት', 'ቀየርኩ', 'ቀይሬ', 'ሌላ ኮምፒውተር', 'አዲስ ኮምፒውተር', 'keyerku', 'change computer', 'changed computer']],
  ['key', ['not work', 'doesnt work', "doesn't work", 'not activ', 'invalid', 'error', 'አይሰራም', 'አልሰራም', 'አልሰራ', 'aysera', 'alsera', 'ችግር', 'chigir', 'problem', 'wrong key', 'activation fail']],
  ['price', ['ዋጋ', 'ስንት', 'waga', 'sint', 'price', 'cost', 'how much', 'birr', 'ብር', 'discount', 'ቅናሽ']],
  ['trial', ['ነጻ', 'ነፃ', 'free', 'trial', 'try', 'ሙከራ', 'ልሞክር', 'mokir', 'demo']],
  ['install', ['install', 'setup', 'set up', 'download', 'ጫን', 'ልጫን', 'አጫጫን', 'ማውረድ', 'አውርድ', 'chan', 'how to use', 'how do i use', 'እንዴት ልጠቀም', 'extension', 'window → ext']],
  ['need', ['mac', 'windows', 'premiere', 'after effect', 'version', 'ቨርሽን', 'capcut', 'davinci', 'requirement', 'laptop', 'ram', 'offline', 'internet', 'ኢንተርኔት']],
  ['thanks', ['thank', 'thx', 'አመሰግናለሁ', 'እናመሰግናለን', 'amesegnalehu', 'amesegnalew', 'ተባረክ', 'tebarek', 'god bless']],
  ['hello', ['selam', 'ሰላም', 'hello', 'hi', 'hey', 'ጤና', 'tena', 'good morning', 'endet']],
];
// "Does it work on my phone?" needs BOTH word groups in one message: a phone
// word AND an editing word ("capcut phone lay yiseral", "ስልኬ ላይ ይሰራል").
// Either group alone is a different question — "I paid from my phone" is about
// payment, "ስልክ ቁጥሬ 0911" is no question at all — so it is checked before
// INTENTS, and the "doesn't work" words ("alsera") cannot claim it either.
const PHONE_Q_WORDS = [
  ['phone', 'mobile', 'android', 'iphone', 'ስልክ', 'ስልኬ', 'silk'],
  ['capcut', 'edit', 'caption', 'ካፕሽን', 'app', 'ይሰራል', 'yiseral'],
];
// The phone question must never win when the message is about paying —
// "I paid with the app on my phone" is a payment question, not this one.
const PAY_Q_WORDS = ['paid', 'pay', 'payment', 'transfer', 'screenshot', 'ከፈልኩ', 'ክፍያ', 'kefelku', 'birr', 'ብር'];

function intentOf(text) {
  const t = ' ' + String(text || '').toLowerCase().replace(/[?!.,።፣፤]+/g, ' ').replace(/\s+/g, ' ') + ' ';
  // Short Latin words must be whole words ("hi" is not in "this").
  const has = (w) => (/^[a-z]{1,4}$/.test(w) ? t.includes(' ' + w + ' ') : t.includes(w));
  if (PHONE_Q_WORDS.every((group) => group.some(has)) && !PAY_Q_WORDS.some(has)) return 'phone';
  for (const [name, words] of INTENTS) {
    for (const w of words) {
      if (has(w)) return name;
    }
  }
  return null;
}

// Answer a typed question. `waiting` = the buyer is in the middle of paying:
// answer, then remind them the screenshot is the only thing left.
async function answerQuestion(uid, chatId, text, waiting, first = '') {
  const intent = intentOf(text);
  if (!intent) return false;
  if (waiting && (intent === 'hello' || intent === 'thanks')) return false;
  const tail = waiting
    ? '\n\n📸 <b>ከከፈሉ በኋላ ስክሪንሾቱን እዚሁ ይላኩ።</b>\n<i>Once you have paid, send the screenshot right here.</i>'
    : '';
  if (intent === 'thanks') {
    await sendText(chatId, '🙏 ምንም አይደል! መልካም ስራ። <i>You are welcome — happy editing!</i>', [[MENU_BTN]]);
    return true;
  }
  if (intent === 'hello') {
    const h = await homeScreen(uid, first);
    await sendText(chatId, '👋 ' + h.text, h.kb);
    return true;
  }
  const st = await customerState(uid);
  if (intent === 'when' && st.kind === 'pending') {
    await sendText(chatId, pendingText(st, first), [[INSTALL_BTN], [SUPPORT_BTN]]);
    return true;
  }
  if (intent === 'when' && st.kind === 'owner') {
    await sendText(chatId, '✅ <b>ክፍያዎ ተረጋግጧል</b> — ቁልፍዎ ወይም ኮድዎ «ቁልፌ» ውስጥ ነው።\n' +
      '<i>Your payment is confirmed — your key or code is under My Key.</i>',
      [[{ text: '🔑 ቁልፌ · My Key', callback_data: 'menu:mykey' }], [FAQ_BTN]]);
    return true;
  }
  const f = FAQ[intent];
  if (!f) return false;
  const kb = waiting
    ? [[{ text: '💳 የባንክ አካውንቶች · Bank accounts', callback_data: 'menu:pay' }], [FAQ_BTN]]
    : f.kb().concat([[FAQ_BTN], [MENU_BTN]]);
  await sendText(chatId, (await f.text()) + tail, kb);
  try { await addFunnel(uid, 'faq_' + intent); } catch (e) { /* stats only */ }
  return true;
}

// One friendly follow-up for someone who opened the payment page and then went
// quiet: at most once a month, only if they have no order and no license.
const NUDGE_DAYS = 30;
async function nudgeQuietBuyers() {
  let rows = [];
  try {
    rows = (await DB.prepare(
      "SELECT uid FROM fsm WHERE step='photo' AND updated_at <= datetime('now','-3 hours') " +
      "AND updated_at >= datetime('now','-24 hours') LIMIT 40").all()).results || [];
  } catch (e) { return 0; }
  let sent = 0;
  for (const r of rows) {
    const uid = String(r.uid || '');
    if (!uid || isAdmin(uid)) continue;
    if (await kvGet('nudge:' + uid)) continue;
    const o = await DB.prepare('SELECT 1 AS x FROM orders WHERE uid=? LIMIT 1').bind(uid).first();
    if (o || (await isBuyer(uid))) continue;
    await kvPut('nudge:' + uid, '1', NUDGE_DAYS * 86400);
    const nudgeMins = trialTerms(await getSettings()).minutes;
    const res = await sendText(uid,
      '👋 ቀደም ብለው የክፍያ ገጹን ከፍተው ነበር — ጥያቄ አለዎት? መልሶቹ ከታች ናቸው።\n' +
      '<i>You opened the payment page earlier — any questions? The answers are below.</i>\n\n' +
      `🎁 መጀመሪያ <b>${nudgeMins} ደቂቃ በነጻ</b> መሞከር ይችላሉ።\n<i>You can try ${nudgeMins} minutes free first.</i>\n\n` +
      '📸 ከፍለው ከሆነ ስክሪንሾቱን እዚሁ ብቻ ይላኩ።\n<i>Already paid? Just send the screenshot here.</i>',
      [[FAQ_BTN], [{ text: '💳 የባንክ አካውንቶች · Bank accounts', callback_data: 'menu:pay' }],
       [{ text: '🎁 በነጻ ልሞክር · Try free', url: `${SITE_URL}/install` }], [SUPPORT_BTN]]);
    if (res && res.ok) { sent++; try { await addFunnel(uid, 'nudge'); } catch (e) { /* stats only */ } }
  }
  if (sent) log('info', 'buyer_nudges_sent', { sent });
  return sent;
}

async function handleBuyerMessage(msg, uid, chatId, privateChat, text) {
  if (!privateChat) {
    await sendText(chatId, '🔒 ለግላዊነትዎ በግል ቻት ይቀጥሉ።\n<i>Please continue in a private chat with this bot so your Machine ID and payment stay private.</i>');
    return;
  }
  const s = await getFsm(uid);
  const step = s ? s.step : null;

  // referral payout account (bank + number + name, one message)
  if (step === 'payout') {
    await savePayoutAccount(uid, chatId, text);
    return;
  }

  // reply-keyboard hint tapped → show where to find the Machine ID
  if (text === MACHINE_ID_HINT_KEY) {
    await sendText(chatId, midHelpText());
    return;
  }

  // Waiting for the screenshot (step 'mid' is the old flow's name for it).
  if (step === 'photo' || step === 'mid' || step === 'proof_ask') {
    const mm = text.match(MACHINE_ID_RE);
    if (mm && !suspiciousMid(mm[0].toLowerCase()) && (await findKey(mm[0].toLowerCase()))) {
      await setFsm(uid, null);
      await sendText(chatId,
        `🔑 ይህ ኮምፒውተር (<code>${mm[0].toLowerCase()}</code>) ቀድሞውኑ ቁልፍ አለው — ሁለተኛ ጊዜ አይክፈሉ።\n` +
        '<i>This computer already has a key — do not pay twice.</i>',
        [[{ text: '🔑 ቁልፌ · My Key', callback_data: 'proof:mykey' }], [{ text: '💬 ድጋፍ · Support', url: SUPPORT_URL }]]);
      return;
    }
    if (mm && !suspiciousMid(mm[0].toLowerCase())) {
      // They typed their Machine ID anyway: keep it, still one step left.
      await setFsm(uid, { ...s, step: 'photo', mid: mm[0].toLowerCase() });
      await addFunnel(uid, 'mid_sent');
      await sendText(chatId,
        `✅ ኮምፒውተርዎ ተመዝግቧል (<code>${mm[0].toLowerCase()}</code>)።\n` +
        '📸 አሁን የክፍያውን ስክሪንሾት ብቻ ይላኩ።\n' +
        '<i>Got your computer. Now just send the payment screenshot.</i>',
        [[{ text: '⬅ ተመለስ · Back', callback_data: 'proof:cancel' }]]);
      return;
    }
    if (await answerQuestion(uid, chatId, text, true, (msg.from && msg.from.first_name) || '')) return;
    await sendText(chatId,
      '📸 የክፍያውን <b>ስክሪንሾት</b> እየጠበቅሁ ነው — እዚሁ ይላኩት (ፎቶ ወይም ፋይል)።\n' +
      '<i>Waiting for the payment screenshot — send it right here (photo or file).</i>',
      [[{ text: '💳 የባንክ አካውንቶች · Bank accounts', callback_data: 'menu:pay' }],
       [FAQ_BTN],
       [{ text: '⬅ ተመለስ · Back', callback_data: 'proof:cancel' }]]);
    return;
  }

  // step confirm: a stray text while reviewing -> resend the review
  if (step === 'confirm') {
    await reviewConfirm(uid, chatId);
    return;
  }

  // A partner code typed in the chat — TikTok/YouTube videos cannot carry a
  // clickable link, so "EDITGROUP" works like opening r_EDITGROUP.
  if (/^[A-Za-z0-9]{3,20}$/.test(text) && !MACHINE_ID_RE.test(text)) {
    const typed = await partnerByCode(text);
    if (typed && typed.active) {
      const reason = await attachReferral(uid, typed.code);
      const offer = await referralOffer(uid);
      await sendText(chatId, (await heroText((msg.from && msg.from.first_name) || '', offer)) + (offer ? '' : linkNote(reason)),
        await menuKeyboardFor(uid));
      return;
    }
  }

  // Not in FSM: a bare Machine ID
  const m = text.match(MACHINE_ID_RE);
  if (!m) {
    // A connected partner writing to the bot: forward it to the owner.
    const asPartner = privateChat ? await partnerByUid(uid) : null;
    if (asPartner && text) {
      await forwardFromPartner(asPartner, chatId, text, msg.from && msg.from.username);
      return;
    }
    // A free-trial user answering the owner's ✉️ message (1.69).
    const replyMid = privateChat && text ? await kvGet('treply:' + uid) : null;
    if (replyMid) {
      await forwardFromTrialUser(replyMid, chatId, text, msg.from);
      return;
    }
    // A question in their own words → a real answer.
    const buyerName = (msg.from && msg.from.first_name) || '';
    if (privateChat && (await answerQuestion(uid, chatId, text, false, buyerName))) return;
    // unknown input
    if (privateChat) await sendText(chatId,
      `😊 ${esc(buyerName)}, ይቅርታ — ይህን አልተረዳሁም። ከጥያቄዎቹ ይምረጡ ወይም ሰው ያናግሩ።\n` +
      '<i>Sorry, I did not get that — pick a question below, or ask a person.</i>',
      [[FAQ_BTN], [SUPPORT_BTN], [MENU_BTN]]);
    else await sendText(chatId, MENU, MENU_KEYBOARD);
    return;
  }
  // Remember it. The panel's Buy button opens this chat with the Machine ID
  // already in the message, and we used to acknowledge it and then ask for it
  // again later — throwing away the one thing the panel had just prefilled and
  // making the buyer hand-copy a 16-character id after all. Stash it now and
  // the proof flow skips straight to the screenshot.
  const seen = m[0].toLowerCase();
  if (!suspiciousMid(seen)) {
    await startPanelPurchase(uid, chatId, seen, null);
    return;
  }
  await sendText(chatId,
    '👋 ይህ Machine ID ይመስላል። ለመክፈል ከታች ይጀምሩ።\n' +
    '<i>That looks like a Machine ID — tap Pay to start.</i>',
    [[{ text: '💳 ክፍያ · Pay', callback_data: 'menu:pay' }]]);
}

// ── simple buying: no Machine ID for the customer ───────────────────────────
// Two ways in, one step each:
//  • From the panel's Buy button (/start m_<mid>_<secret>): the bot already
//    knows the computer. Pay, send the screenshot — after approval the panel
//    asks /api/license with its secret and activates ITSELF.
//  • From the phone (a group post, TikTok, a partner link): no Machine ID at
//    all. Pay, send the screenshot — approval sends a short activation code
//    (K7QD-3MXP) that the panel redeems once (/api/redeem), binding it there.
// Until redeemed, a phone order carries a placeholder "machine id"
// code-<code> (never a valid Machine ID); redeeming rewrites it everywhere to
// the real one, so revoke / find / sales keep working exactly as before.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no 0/O/1/I
function newActivationCode() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  const s = Array.from(b, (x) => CODE_ALPHABET[x % CODE_ALPHABET.length]).join('');
  return s.slice(0, 4) + '-' + s.slice(4);
}
// "k7qd 3mxp", "K7QD3MXP", "k7qd-3mxp" → "K7QD-3MXP" (or null).
function normActivationCode(c) {
  const s = String(c || '').toUpperCase().replace(/[\s-]+/g, '');
  return /^[A-HJ-NP-Z2-9]{8}$/.test(s) ? s.slice(0, 4) + '-' + s.slice(4) : null;
}
const isCodePlaceholder = (mid) => /^code-[a-z2-9]{8}$/.test(String(mid || ''));
const placeholderCode = (mid) => {
  const s = String(mid).slice(5).toUpperCase();
  return s.slice(0, 4) + '-' + s.slice(4);
};
// What the admin sees where a Machine ID would be.
const midLabel = (mid) => (isCodePlaceholder(mid) ? '📱 phone order (activation code)' : String(mid || ''));

// The Machine ID is known (panel Buy button, or typed): straight to paying.
async function startPanelPurchase(uid, chatId, mid, nonce) {
  const have = await currentLicense(mid);
  if (have && !have.revoked && !isTimedLicense(have)) {
    await setFsm(uid, null);
    await sendText(chatId,
      '🔑 <b>ይህ ኮምፒውተር ቀድሞውኑ ፈቃድ አለው።</b>\n<i>This computer already has a license.</i>\n\n' +
      'ፓነሉ ካልነቃ ቁልፍዎን ከ«ቁልፌ» ይቅዱና ይለጥፉ፣ ወይም ይጻፉልን።\n' +
      '<i>If the panel is not activated, copy your key from My Key and paste it — or message us.</i>',
      [[{ text: '🔑 ቁልፌ · My Key', callback_data: 'proof:mykey' }], [{ text: '💬 ድጋፍ · Support', url: SUPPORT_URL }]]);
    return;
  }
  // Paid already and waiting: attach this computer to that order.
  const pend = await DB.prepare(
    "SELECT id, machine_id FROM orders WHERE uid=? AND status='pending' ORDER BY id DESC LIMIT 1").bind(uid).first();
  if (pend) {
    let linked = false;
    if (isCodePlaceholder(pend.machine_id) || pend.machine_id === mid) {
      try {
        await DB.prepare("UPDATE orders SET machine_id=? WHERE id=? AND status='pending'").bind(mid, pend.id).run();
        linked = true;
        if (nonce) await DB.prepare('UPDATE orders SET nonce=? WHERE id=?').bind(nonce, pend.id).run();
      } catch (e) { /* another pending order already holds this machine, or 0019 missing */ }
    }
    await sendText(chatId,
      `⏳ <b>ትዕዛዝ #${pend.id} እየተረጋገጠ ነው</b> — ሌላ ምንም አያስፈልግም።\n<i>Order #${pend.id} is being confirmed — nothing else needed.</i>` +
      (linked
        ? (nonce
          ? '\n\n🖥 ይህ ኮምፒውተር ከትዕዛዙ ጋር ተገናኝቷል — ሲረጋገጥ ፓነሉ በራሱ ይነቃል።\n<i>This computer is linked — the panel activates itself once confirmed.</i>'
          : '\n\n🖥 ይህ ኮምፒውተር ከትዕዛዙ ጋር ተገናኝቷል — ሲረጋገጥ ቁልፍዎ እዚህ ይደርሳል።\n<i>This computer is linked — your key arrives here once confirmed.</i>')
        : ''));
    return;
  }
  const prior = await getFsm(uid);
  await setFsm(uid, { step: 'photo', mid, nonce: nonce || (prior && prior.mid === mid ? prior.nonce : null), photo_key: null, hint: 1 });
  await addFunnel(uid, nonce ? 'panel_buy' : 'mid_sent');
  await setPlan(uid, MAIN);
  const offer = await referralOffer(uid, mid);
  const price = await planPrice(MAIN, offer, mid);
  if (offer && price === offer.price) await quoteOffer(uid, offer);
  await sendText(chatId,
    '🖥 <b>ኮምፒውተርዎ ተገናኝቷል ✅</b> — ምንም መጻፍ አያስፈልግም።\n<i>Your computer is connected — nothing to type.</i>\n\n' +
    planMenuText(offer, price), planMenuKeyboard(true, price, offer));
}

// ── payment-screenshot fraud signals ────────────────────────────────────────
// Bank transfers are checked by eye, so the cheap frauds are an OLD genuine
// receipt used again (by the same or another person) and someone else's
// receipt forwarded in. Telegram's file_unique_id is the same for the same
// image from every user and every re-send, and `proofs` keeps it forever.
async function proofSignals(fileUid, forwarded, uid, orderId) {
  const flags = [];
  if (forwarded) flags.push('⚠️ Forwarded screenshot — the buyer did not take it themselves.');
  if (fileUid) {
    try {
      const prev = await DB.prepare('SELECT order_id, uid, created_at FROM proofs WHERE file_unique_id=?').bind(fileUid).first();
      if (prev && prev.order_id !== orderId) {
        flags.push(`🚨 SAME screenshot was already used for order #${prev.order_id} ` +
          `(${prev.uid === String(uid) ? 'same buyer' : 'a DIFFERENT buyer'}, ${String(prev.created_at).slice(0, 10)}).`);
      }
    } catch (e) { /* 0020 not applied */ }
  }
  return flags.length ? flags.join('\n') : null;
}
async function recordProof(fileUid, orderId, uid, flag) {
  try {
    if (fileUid) {
      await DB.prepare('INSERT OR IGNORE INTO proofs (file_unique_id, order_id, uid) VALUES (?, ?, ?)')
        .bind(fileUid, orderId, String(uid)).run();
    }
    await DB.prepare('UPDATE orders SET proof_flag=? WHERE id=?').bind(flag, orderId).run();
  } catch (e) { /* 0020 not applied: the order itself is unaffected */ }
}

// A new screenshot while an order waits replaces it (wrong / clearer photo).
async function replaceProof(o, fileId, chatId, meta = {}) {
  await DB.prepare("UPDATE orders SET photo_key=? WHERE id=? AND status='pending'").bind(fileId, o.id).run();
  const flag = await proofSignals(meta.fileUid, meta.forwarded, o.uid, o.id);
  await recordProof(meta.fileUid, o.id, o.uid, flag);
  await sendText(chatId,
    `🔄 የትዕዛዝ #${o.id} ስክሪንሾት ተቀይሯል — አዲሱን እንመለከታለን።\n<i>Screenshot for order #${o.id} updated — we will check the new one.</i>`);
  for (const adm of adminUids()) {
    await sendPhoto(adm, fileId,
      `🔄 <b>New screenshot for #${o.id}</b> · @${esc(o.username)}\n${esc(midLabel(o.machine_id))}\n` +
      (flag ? `\n${esc(flag)}\n` : '') + '\nCheck it, then Approve or Decline:',
      adminKeyboardPend(o.id));
    await sleep(90);
  }
}

// ── screenshots (photo/document) ────────────────────────────────────────────
async function handlePhoto(msg, uid, chatId, privateChat, text) {
  const s = await getFsm(uid);
  const step = s ? s.step : null;
  const fileId = msg.photo ? msg.photo[msg.photo.length - 1].file_id
    : (msg.document && msg.document.file_id) || '';
  const isDocument = !msg.photo && !!msg.document;
  const mime = (msg.document && msg.document.mime_type) || '';

  if (!fileId) return;
  if (isDocument && !mime.startsWith('image/')) {
    await sendText(chatId,
      '📁 ይህን ፋይል ማንበብ አንችልም — የክፍያውን ማረጋገጫ እንደ <b>ፎቶ</b> ወይም ምስል ይላኩ።\n' +
      '<i>We cannot read that file — send the payment screenshot as a photo or image.</i>');
    return;
  }
  const from = msg.from || {};
  const uname = from.username || from.first_name || '';
  // Fraud signals: the image's permanent fingerprint, and whether it was
  // forwarded from someone else's chat rather than sent by the buyer.
  const meta = {
    fileUid: msg.photo ? msg.photo[msg.photo.length - 1].file_unique_id : (msg.document && msg.document.file_unique_id) || null,
    forwarded: !!(msg.forward_origin || msg.forward_date || msg.forward_from || msg.forward_from_chat),
  };

  // An order is already waiting: this screenshot replaces its proof.
  const pend = await DB.prepare(
    "SELECT * FROM orders WHERE uid=? AND status='pending' ORDER BY id DESC LIMIT 1").bind(uid).first();
  if (pend) { await replaceProof(pend, fileId, chatId, meta); return; }

  // Inside a purchase (they opened Pay, came from the panel, or typed their
  // Machine ID): the screenshot IS the order — no review step, no Confirm.
  const inPurchase = s && ['photo', 'mid', 'have_mid', 'confirm', 'proof_ask'].includes(step);
  if (!inPurchase) {
    // A picture out of the blue may be something else (an error screenshot):
    // one tap to say it is the payment.
    await setFsm(uid, { step: 'proof_ask', mid: s && s.mid, nonce: s && s.nonce, photo_key: fileId, hint: 1 });
    await kvPut('proofmeta:' + uid, JSON.stringify(meta), 86400);
    await sendText(chatId,
      '📸 <b>ይህ የክፍያ ማረጋገጫ ነው?</b>\n<i>Is this your payment screenshot?</i>',
      [[{ text: '✅ አዎ — የከፈልኩበት ነው · Yes, my payment', callback_data: 'proof:yes' }],
       [{ text: '✖ አይደለም · No', callback_data: 'proof:cancel' }]]);
    return;
  }
  await addFunnel(uid, 'screenshot_sent');
  await placeOrder(uid, chatId, uname, privateChat, { ...s, photo_key: await storeProof(fileId), meta });
}

async function storeProof(fileId) {
  // A file_id that arrived inside a real Telegram update is always valid to
  // re-send via sendPhoto. We deliberately do NOT round-trip through getFile:
  // that extra network call is the only place a screenshot could get dropped.
  return fileId || null;
}

// ── review + confirm ────────────────────────────────────────────────────────
async function reviewConfirm(uid, chatId, lead = '') {
  const s = await getFsm(uid);
  if (!s) return;
  const offer = await orderOffer(uid, s.mid);
  const amount = offer && offer.discount > 0
    ? `<b>ETB ${money(offer.price)}</b> (የጓደኛ ቅናሽ / friend discount)`
    : `<b>${PRICE}</b>`;
  const text = lead +
    '🧾 <b>ትዕዛዝዎን ያረጋግጡ / Review your order</b>\n\n' +
    `🤖 Machine ID: <code>${s.mid}</code>\n` +
    `💵 ዋጋ / Amount: ${amount}\n` +
    `🏦 የተከፈለው ለ / Paid to: <b>${ACCT_NAME}</b>\n\n` +
    '🔑 ከተረጋገጠ በኋላ ቁልፍዎ በዚሁ ቻት ይደርስዎታል።\n' +
    '<i>Once approved, your key arrives right here.</i>\n\n' +
    'ትክክል ከሆነ <b>አረጋግጥ</b> ይንኩ።\n<i>If this looks right, tap Confirm.</i>';
  const kb = [
    [{ text: '✅ ትዕዛዙን አረጋግጥ · Confirm', callback_data: 'proof:confirm' }],
    [{ text: '⬅ ተመለስ · Back', callback_data: 'proof:cancel' }],
  ];
  const r = await sendText(chatId, text, kb);
  if (r && r.ok) await setFsm(uid, { ...s, status_msg_id: r.result.message_id });
}

// ── the order ───────────────────────────────────────────────────────────────
// Legacy: a buyer who was on the old "Review your order → Confirm" screen
// when this version was deployed can still finish with Confirm.
async function completeProof(uid, chatId, uname, privateChat) {
  const s = await getFsm(uid);
  if (!s || !s.photo_key) return;
  await placeOrder(uid, chatId, uname, privateChat, s);
}

// The screenshot arrived: book the order at once. s = { mid?, nonce?, photo_key }.
async function placeOrder(uid, chatId, uname, privateChat, s) {
  if (!s || !s.photo_key) return;
  const mid = s.mid && isValidMid(s.mid) && !suspiciousMid(s.mid) ? String(s.mid).toLowerCase() : null;
  const plan = await getPlan(uid);
  const curLic = mid ? await currentLicense(mid) : null;
  if (mid && curLic && curLic.key && !curLic.revoked && !isTimedLicense(curLic)) {
    await setFsm(uid, null);
    await sendText(chatId,
      `🔑 ይህ ኮምፒውተር (<code>${mid}</code>) ቀድሞውኑ ቁልፍ አለው — ሁለተኛ ጊዜ አይክፈሉ።\n` +
      '<i>This computer already has a key — do not pay twice.</i>\n\n' +
      'ለማየት <b>ቁልፌ</b> ይንኩ፣ ወይም ይጻፉልን።\n<i>Tap My Key to see it, or message us.</i>',
      [[{ text: '🔑 ቁልፌ · My Key', callback_data: 'proof:mykey' }], [{ text: '💬 ድጋፍ · Support', url: SUPPORT_URL }]]);
    return;
  }
  // No Machine ID (paid from the phone): a placeholder that later becomes the
  // activation code — see "simple buying" above.
  const machineId = mid || ('code-' + newActivationCode().replace('-', '').toLowerCase());

  // Atomically insert + claim: the unique partial index on
  // (machine_id WHERE status='pending') blocks duplicate pending orders
  // for the same machine.
  let orderId;
  try {
    const order = await DB.prepare(
      `INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb)
       VALUES (?, ?, ?, '', ?, ?, 'pending', ?)`
    ).bind(uid, uname || 'anon', machineId, s.photo_key, String(chatId), PRICE_ETB).run();
    orderId = order.meta.last_row_id;
  } catch (err) {
    const isDupe = /UNIQUE/i.test(String(err));
    await setFsm(uid, null);
    await sendText(chatId, isDupe
      ? '⏳ ለዚህ ኮምፒውተር ትዕዛዝ ቀድሞውኑ በመጠባበቅ ላይ ነው — ቁልፍዎ በዚሁ ቻት ይደርሳል።\n' +
        '<i>An order for this computer is already waiting for approval — your key will arrive here.</i>'
      : '⚠️ ትዕዛዝዎን ማስቀመጥ አልተቻለም። እባክዎ እንደገና ይሞክሩ፣ ወይም @AmharicCaptionPro ን ያግኙ።\n' +
        '<i>We could not save your order. Please try again, or message @AmharicCaptionPro.</i>');
    return;
  }
  const meta = s.meta || {};
  const flag = await proofSignals(meta.fileUid, meta.forwarded, uid, orderId);
  await recordProof(meta.fileUid, orderId, uid, flag);
  if (flag) log('warn', 'proof_flagged', { orderId, uid, flag });
  if (mid && s.nonce) {
    try { await DB.prepare('UPDATE orders SET nonce=? WHERE id=?').bind(s.nonce, orderId).run(); }
    catch (e) { /* 0019 not applied: the key is still sent in the chat */ }
  }

  // Referral terms are locked onto the order now (price, discount, reward), so
  // changing the amounts or switching the programme off later never changes an
  // order in flight.
  // Plans: the months have their own price, discount and reward (planOffer);
  // the year after months costs what is left (no link discount).
  const upgrade = !PLANS[plan] && isTimedLicense(curLic);
  let offer = upgrade ? null : await orderOffer(uid, mid);
  if (offer && PLANS[plan]) {
    offer = planOffer(offer, plan);
  }
  let amountEtb = PLANS[plan] ? PLANS[plan].etb : upgrade ? await upgradePrice(mid) : PRICE_ETB;
  if (offer) {
    try {
      await DB.prepare(
        'UPDATE orders SET referrer_uid=?, discount_etb=?, reward_etb=?, amount_etb=? WHERE id=?'
      ).bind(offer.referrer, offer.discount, offer.reward, offer.price, orderId).run();
      amountEtb = offer.price;
    } catch (e) {
      log('error', 'referral_order_tag_failed', { orderId, err: String((e && e.message) || e) });
    }
  } else if (amountEtb !== PRICE_ETB) {
    await DB.prepare('UPDATE orders SET amount_etb=? WHERE id=?').bind(amountEtb, orderId).run();
  }
  try { await DB.prepare('UPDATE orders SET plan=? WHERE id=?').bind(plan, orderId).run(); }
  catch (e) { log('error', 'order_plan_failed', { orderId, err: String((e && e.message) || e) }); }
  await setPlan(uid, MAIN);
  // 🎁 a gift (no Machine ID): marked for good, so approval sends a gift card
  const gift = mid ? null : await giftFlag(uid);
  if (gift) await kvPut('gift:ord:' + orderId, JSON.stringify(gift));
  await kvDel('gift:on:' + uid);

  await setFsm(uid, null);
  await kvDel('pending:count');
  await addFunnel(uid, 'order_confirmed');
  log('info', 'order_created', { orderId, mid: machineId, uid, amount_etb: amountEtb, referred: !!offer, panel: !!s.nonce, source: privateChat ? 'DM' : 'Group' });

  // What happens next, in the customer's words — no Machine ID, no key talk
  // for someone who has not installed yet.
  const pos = await pendingCount();
  const next = gift
    ? '🎁 ሲረጋገጥ <b>የስጦታ ካርዱ</b> ከኮዱ ጋር እዚሁ ይደርሳል — ለጓደኛዎ Forward ያድርጉት።\n' +
      '<i>Once confirmed, the gift card with the code arrives here — forward it to your friend.</i>'
    : mid && s.nonce
    ? '🖥 ሲረጋገጥ <b>ፓነሉ በራሱ ይነቃል</b> — ምንም መለጠፍ አያስፈልግም።\n' +
      '<i>Once confirmed, the panel on your computer activates by itself — nothing to paste.</i>'
    : mid
      ? '🔑 ሲረጋገጥ ደረሰኝና ቁልፍዎ እዚሁ ይደርሳል።\n<i>Once confirmed, your receipt and key arrive right here.</i>'
      : '🔑 ሲረጋገጥ ደረሰኝና <b>አጭር የማግበሪያ ኮድ</b> እዚሁ ይደርስዎታል።\n' +
        '<i>Once confirmed, your receipt and a short activation code arrive right here.</i>\n\n' +
        '📲 እስከዚያው መተግበሪያውን ይጫኑ (ከታች «አጫጫን»)።\n<i>Meanwhile, install the app (Install guide below).</i>';
  const statusText =
    '📥 <b>ክፍያዎ ደርሶናል · Received</b>\n\n' +
    `🧾 ትዕዛዝ / Order: <b>#${orderId}</b>\n` +
    `📦 ፕላን / Plan: <b>${planLabel(plan)}</b>\n` +
    `💰 መጠን / Amount: <b>ETB ${money(amountEtb)}</b>\n` +
    `⏳ ሁኔታ / Status: <b>በማረጋገጥ ላይ · being checked</b> — በተራ / in line: <b>#${pos}</b>\n\n` +
    next + '\n\n' +
    '⏱ ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ እናረጋግጣለን (በኢትዮጵያ የስራ ሰዓት)።\n<i>We usually confirm within a few hours (Ethiopian working hours).</i>\n' +
    '🔄 የተሳሳተ ስክሪንሾት ከሆነ ትክክለኛውን ብቻ ይላኩ።\n<i>Wrong screenshot? Just send the right one.</i>';
  const r = await sendText(chatId, statusText,
    mid || gift ? null : [[{ text: '📲 አጫጫን · Install guide', url: `${SITE_URL}/install` }]]);
  const statusMsgId = r && r.ok ? r.result.message_id : null;
  if (statusMsgId) await DB.prepare('UPDATE orders SET status_msg_id=? WHERE id=?').bind(statusMsgId, orderId).run();

  // notify admin (throttled so a queue of cards doesn't hit Telegram 429)
  for (const adm of adminUids()) {
    const caption =
      '🧾 <b>New order — payment proof</b>\n\n' +
      (mid
        ? `Machine ID: <code>${esc(mid)}</code>${s.nonce ? ' · 🖥 from the panel (activates itself)' : ''}\n`
        : gift
          ? `🎁 <b>GIFT</b>${gift.from ? ` from ${esc(gift.from)}` : ''} — approving sends a gift card with an activation code to forward.\n`
          : '📱 <b>Paid from the phone</b> — no Machine ID; approving sends an activation code.\n') +
      `User: @${esc(uname)} (id ${esc(uid)})\nSource: ${privateChat ? 'DM' : 'Group'}\n` +
      `📦 Plan: <b>${esc(planLabel(plan))}</b>${upgrade && amountEtb < PRICE_ETB ? ' (upgrade — the months just paid are deducted)' : ''}\n` +
      (offer ? `👥 <b>Referred${offer.partner ? ` via partner ${esc(offer.partner)}` : ''}</b> — expect <b>ETB ${money(amountEtb)}</b> (discount ${money(offer.discount)})\n` : '') +
      (flag ? `\n${esc(flag)}\n` : '') + '\n' +
      `✔ Check your bank app shows <b>ETB ${money(amountEtb)}</b> received, then Approve or Decline:`;
    await sendPhoto(adm, s.photo_key, caption, adminKeyboardPend(orderId));
    await sleep(90); // ~11 msg/s — admin cards have 1 photo each; calm under 30/s
  }
}

// multi-admin support (comma-separated AMH_ADMIN_ID)
async function adminList() {
  return adminUids();
}

// ── show my key ─────────────────────────────────────────────────────────────
// Paid from the phone: a short code, typed once into the panel.
// The receipt at the top of the license message (1.10.13): order, date,
// plan, amount paid and until when it works.
function receiptBlock(r) {
  if (!r) return '';
  const exp = String(r.expiry || '00000000');
  const until = exp === '00000000' ? 'ለዘለቄታው · Forever' : `${lastDay(exp)}`;
  return (
    '🧾 <b>ደረሰኝ · Receipt</b>\n' +
    `ትዕዛዝ / Order: <b>#${esc(r.id)}</b>\n` +
    `ቀን / Date: ${esc(ymdDash(ymd(todayEatDate())))}\n` +
    `ፕላን / Plan: <b>${planLabel(r.plan)}</b>\n` +
    `የተከፈለ / Paid: <b>ETB ${money(r.amount || PRICE_ETB)}</b> → ${esc(ACCT_NAME)}\n` +
    `የሚሰራው እስከ / Valid until: <b>${until}</b>\n\n`
  );
}

// ── 🎁 gift a license (2026-12-23, owner: for Genna, Timket, birthdays) ─────
// A gift is a phone order (no Machine ID) marked in KV: the buyer pays as
// usual; approval sends them a gift card with the activation code to forward.
// The plan's days start when the friend ACTIVATES it (not at approval), and
// the friend's license is never tied to the giver's Telegram account.
// KV: gift:on:<uid> = {from} while choosing/paying (3 days);
//     gift:ord:<orderId> = {from} for good.
async function giftFlag(uid) {
  try { const v = await kvGet('gift:on:' + uid); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
// ── 🎄 Genna gift box (2026-12-23, owner) ─────────────────────────────────
// Between genna_start and genna_end (EAT, settings) every Telegram account
// can open ONE box in the app: a full Pro license for 3, 5 or 7 days, or
// rarely 30 (the golden box). The prize is drawn here, never in the page.
// The days start when the code is activated. One gift per computer, ever:
// a computer that activated a box code can never activate another one, and
// a computer with a running license cannot take one. Boxes are not sales.
const GENNA_PRIZES = [[40, 3], [35, 5], [22, 7], [3, 30]]; // percent, days
const GENNA_IP_DAY = 5;
function gennaTerms(s) {
  const day = (v, d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : d);
  const start = day(s.genna_start, '2026-12-30');
  const end = day(s.genna_end, '2027-01-08');
  const today = ymdDash(ymd(todayEatDate()));
  const on = s.genna_on !== '0';
  return { on, start, end, open: on && today >= start && today <= end, soon: on && today < start };
}
function gennaDraw() {
  const r = crypto.getRandomValues(new Uint32Array(1))[0] % 100;
  let acc = 0;
  for (const [p, days] of GENNA_PRIZES) { acc += p; if (r < acc) return days; }
  return 3;
}
const gennaDaysAm = (d) => (d === 30 ? '30 ቀን (1 ወር)' : d + ' ቀን');
const GENNA_LINK = () => `${BOT_LINK}?startapp=genna`;
const GENNA_SHARE = () => 'https://t.me/share/url?url=' + encodeURIComponent(GENNA_LINK()) +
  '&text=' + encodeURIComponent('🎄 የገና ስጦታ ሳጥን — Amharic Captions Pro. Open your own box:');
async function gennaRow(uid) {
  try { return await DB.prepare('SELECT * FROM genna_boxes WHERE uid = ?').bind(String(uid)).first(); }
  catch (e) { return null; }
}
function gennaView(g) {
  if (!g) return null;
  const today = ymd(todayEatDate());
  const exp = g.expiry || null;
  const daysLeft = exp ? Math.max(0, Math.round((parseYmd(exp) - parseYmd(today)) / 86400000)) : null;
  return {
    days: g.days, golden: g.days >= 30, code: g.code,
    active: !!g.redeemed_mid && daysLeft > 0, used: !!g.redeemed_mid,
    until: exp ? lastDay(exp) : null, daysLeft,
  };
}
// The box for the app: what this person sees in the Genna section.
async function gennaInfo(user) {
  const t = gennaTerms(await getSettings());
  if (!t.on || (!t.open && !t.soon)) return null;
  const out = { open: t.open, start: t.start, end: t.end, share: GENNA_SHARE(), link: GENNA_LINK(), box: null, owner: false };
  if (user) {
    out.box = gennaView(await gennaRow(user.id));
    if (!out.box) out.owner = await isBuyer(user.id);
  }
  return out;
}
function gennaCardText(v) {
  return (
    (v.golden ? '🌟 <b>ወርቃማው ሳጥን! · The golden box!</b>\n\n' : '🎄 <b>መልካም ገና! · Merry Genna!</b>\n\n') +
    `🎁 የገና ስጦታዎ፦ <b>${gennaDaysAm(v.days)} ሙሉ አማርኛ ካፕሽን ፕሮ</b>\n` +
    `<i>Your Genna gift: ${v.days} days of full Amharic Captions Pro.</i>\n\n` +
    `🔑 ኮድዎ / Your code:\n<code>${esc(v.code)}</code>\n\n` +
    '<b>①</b> ፕሮግራሙን ያውርዱና ይጫኑ · <i>download and install the app</i>\n' +
    '<b>②</b> ኮዱን <b>«የፈቃድ ቁልፍ»</b> ላይ ይጻፉ → <b>«አግብር»</b> · <i>type the code into “License key” → Activate</i>\n\n' +
    '📅 ቀኖቹ የሚጀምሩት ሲያነቁት ነው · <i>the days start when you activate it</i>\n' +
    '🖥 አንድ ኮምፒውተር አንድ ስጦታ ብቻ · <i>one gift per computer</i>'
  );
}
const GENNA_CARD_KB = () => [
  [{ text: '📥 ፕሮግራሙን ያውርዱ · Get the app', callback_data: 'dl:menu' }],
  [{ text: '🎁 ለጓደኛ ሳጥን ይላኩ · Send a box to a friend', url: GENNA_SHARE() }],
];
// Open the box (once per account). → {ok, box} | {ok:false, error}
async function gennaOpen(user, ip) {
  const t = gennaTerms(await getSettings());
  if (!t.open) return { ok: false, error: t.soon ? 'soon' : 'closed' };
  const have = await gennaRow(user.id);
  if (have) return { ok: true, box: gennaView(have), again: true };
  if (await isBuyer(user.id)) return { ok: false, error: 'owner' };
  const today = ymdDash(ymd(todayEatDate()));
  const n = await DB.prepare("SELECT COUNT(*) AS n FROM genna_boxes WHERE ip = ? AND date(created_at, '+3 hours') = ?")
    .bind(String(ip), today).first();
  if (n && n.n >= GENNA_IP_DAY) return { ok: false, error: 'limit' };
  const days = gennaDraw();
  let code = null;
  for (let i = 0; i < 5 && !code; i++) {
    const c = newActivationCode();
    const a = await DB.prepare('SELECT 1 AS x FROM activation_codes WHERE code = ?').bind(c).first();
    if (a) continue;
    const r = await DB.prepare('INSERT OR IGNORE INTO genna_boxes (uid, days, code, ip, name) VALUES (?,?,?,?,?)')
      .bind(String(user.id), days, c, String(ip), giftName(user)).run();
    if (r && r.meta && r.meta.changes > 0) code = c;
    else { const g = await gennaRow(user.id); if (g) return { ok: true, box: gennaView(g), again: true }; }
  }
  if (!code) return { ok: false, error: 'busy' };
  const box = gennaView(await gennaRow(user.id));
  await addFunnel(user.id, 'genna_open');
  log('info', 'genna_box_opened', { uid: String(user.id), days });
  // The card in the chat too: the code is kept where the person finds it.
  await safeSend(tg(TOKEN, 'sendMessage', {
    chat_id: user.id, text: gennaCardText(box), parse_mode: 'HTML',
    reply_markup: { inline_keyboard: GENNA_CARD_KB() },
  }));
  return { ok: true, box };
}
// /api/redeem for a box code. → a JSON body for the panel.
async function gennaRedeem(code, mid) {
  let g = null;
  try { g = await DB.prepare('SELECT * FROM genna_boxes WHERE code = ?').bind(code).first(); } catch (e) { return null; }
  if (!g) return null;
  if (g.redeemed_mid && g.redeemed_mid !== mid) return { ok: false, reason: 'used' };
  if (g.redeemed_mid === mid) {
    const c = await DB.prepare('SELECT key, revoked FROM customers WHERE machine_id=?').bind(mid).first();
    return c && !c.revoked ? { ok: true, key: c.key } : { ok: false, reason: c ? 'revoked' : 'not_found' };
  }
  const tell = (am, en) => sendText(g.uid, `🎄 ${am}\n<i>${en}</i>`, [[SUPPORT_BTN]]);
  const before = await DB.prepare('SELECT 1 AS x FROM genna_boxes WHERE redeemed_mid = ?').bind(mid).first();
  if (before) {
    await tell('ይህ ኮምፒውተር የገና ስጦታ ቀድሞ ተጠቅሟል — አንድ ኮምፒውተር አንድ ስጦታ ብቻ።',
      'This computer already used a Genna gift: one gift per computer.');
    return { ok: false, reason: 'used' };
  }
  const have = await DB.prepare('SELECT expiry, revoked FROM customers WHERE machine_id=?').bind(mid).first();
  const today = ymd(todayEatDate());
  if (have && !have.revoked && (have.expiry === '00000000' || have.expiry > today)) {
    await tell('ይህ ኮምፒውተር ፈቃድ አለው — ስጦታውን ለጓደኛ ይስጡ።',
      'This computer already has a license: pass the gift to a friend.');
    return { ok: false, reason: 'already_licensed' };
  }
  const expiry = planExpiry(g.days, null);
  const key = await keyFor(mid, expiry);
  const claim = await DB.prepare(
    "UPDATE genna_boxes SET redeemed_mid=?, redeemed_at=datetime('now'), expiry=? WHERE code=? AND redeemed_mid IS NULL"
  ).bind(mid, expiry, code).run();
  if (!claim || !claim.meta || claim.meta.changes < 1) return { ok: false, reason: 'used' };
  await DB.prepare(`INSERT INTO customers (machine_id, name, expiry, key, status, uid)
    VALUES (?,?,?,?, 'genna', '') ON CONFLICT(machine_id) DO UPDATE SET
      key=excluded.key, name=excluded.name, expiry=excluded.expiry, status='genna', uid='', revoked=0`)
    .bind(mid, '🎄 Genna ' + g.days + 'd · ' + (g.name || g.uid), expiry, key).run();
  await addFunnel(g.uid, 'genna_activated');
  log('info', 'genna_box_redeemed', { uid: g.uid, mid, days: g.days });
  await sendText(g.uid,
    `🎉 <b>የገና ስጦታዎ ነቅቷል!</b> እስከ <b>${lastDay(expiry)}</b> ድረስ ሙሉ ፕሮ።\n` +
    `<i>Your Genna gift is active: full Pro until ${lastDay(expiry)}.</i>\n\n` +
    '🎬 ጥሩ ቪዲዮ ሰርተዋል? ያጋሩን! · <i>Made something good? Share it with us!</i>',
    [[{ text: '🎬 ቪዲዮዎን ያጋሩ · Share your video', callback_data: 'share:start' }]]);
  return { ok: true, key };
}
// Cron: a box not activated after 2 days; the last day; the end (normal prices).
async function remindGennaBoxes() {
  let rows = [];
  try {
    rows = (await DB.prepare(
      "SELECT * FROM genna_boxes WHERE (redeemed_mid IS NULL AND nudge = 0 AND created_at <= datetime('now', '-2 days')) " +
      'OR (redeemed_mid IS NOT NULL AND nudge < 3) ORDER BY created_at LIMIT 40'
    ).all()).results || [];
  } catch (e) { return; }
  const today = ymd(todayEatDate());
  let sent = 0;
  for (const g of rows) {
    if (sent >= 20) break;
    let step = 0, text = '', kb = null;
    if (!g.redeemed_mid) {
      step = 1;
      text = `🎁 <b>የገና ስጦታዎ ይጠብቅዎታል</b> — ${gennaDaysAm(g.days)} ሙሉ ፕሮ፣ ገና አልነቃም።\n` +
        `<i>Your Genna gift is waiting: ${g.days} days of full Pro, not activated yet.</i>\n\n` +
        `🔑 <code>${esc(g.code)}</code>\n<i>Install the app, type the code into “License key”, press Activate.</i>`;
      kb = [[{ text: '📥 ፕሮግራሙን ያውርዱ · Get the app', callback_data: 'dl:menu' }]];
    } else {
      const left = Math.round((parseYmd(g.expiry) - parseYmd(today)) / 86400000);
      if (left <= 0) {
        step = 3;
        text = '🎄 <b>የገና ስጦታዎ ተጠናቀቀ።</b> ስለሞከሩን እናመሰግናለን! 🙏\n' +
          '<i>Your Genna gift has ended. Thank you for trying Amharic Captions Pro!</i>\n\n' +
          `💳 ለመቀጠል፦ 1 ወር ETB ${money(PLANS.m1.etb)} · 1 ዓመት ${PRICE}\n` +
          `<i>To keep going: 1 month ETB ${money(PLANS.m1.etb)} · 1 year ${PRICE}.</i>`;
        kb = [[APP_BTN], [SUPPORT_BTN]];
      } else if (left === 1 && g.nudge < 2) {
        step = 2;
        text = '⏳ <b>ዛሬ የገና ስጦታዎ የመጨረሻ ቀን ነው።</b> እንዴት ነበር?\n' +
          '<i>Today is the last day of your Genna gift. How was it?</i>\n\n' +
          '💳 ሳይቋረጥ ለመቀጠል አፑን ይክፈቱ። · <i>To keep going without a break, open the app.</i>';
        kb = [[APP_BTN], [SUPPORT_BTN]];
      }
    }
    if (!step) continue;
    await DB.prepare('UPDATE genna_boxes SET nudge = ? WHERE uid = ?').bind(step, g.uid).run();
    await sendText(g.uid, text, kb);
    sent++;
  }
}
// Owner: /genna — the numbers, the dates, on/off and the group post.
async function adminGenna(chatId, messageId) {
  const s = await getSettings();
  const t = gennaTerms(s);
  const st = await DB.prepare(
    'SELECT COUNT(*) AS n, SUM(CASE WHEN redeemed_mid IS NOT NULL THEN 1 ELSE 0 END) AS used, ' +
    'SUM(CASE WHEN days >= 30 THEN 1 ELSE 0 END) AS gold FROM genna_boxes').first();
  const paid = await DB.prepare(
    "SELECT COUNT(DISTINCT o.uid) AS n FROM orders o JOIN genna_boxes g ON g.uid = o.uid WHERE o.status = 'approved' AND o.created_at >= g.created_at").first();
  const state = t.open ? '🟢 OPEN' : t.soon ? '🕒 starts ' + t.start : t.on ? '⚪ ended' : '⏸ OFF';
  const text = '🎄 <b>Genna gift box</b> — ' + state + '\n\n' +
    `📅 ${t.start} → ${t.end} (Ethiopian time)\n` +
    `🎁 Opened: <b>${(st && st.n) || 0}</b> · activated: <b>${(st && st.used) || 0}</b> · golden: ${(st && st.gold) || 0}\n` +
    `💳 Paid after their box: <b>${(paid && paid.n) || 0}</b>\n\n` +
    'Prizes: 3 days 40% · 5 days 35% · 7 days 22% · 🌟 30 days 3%\n' +
    'Change dates: <code>/genna 2026-12-30 2027-01-08</code>';
  const kb = [
    [{ text: t.on ? '⏸ Turn off' : '▶️ Turn on', callback_data: 'admin:genna:' + (t.on ? 'off' : 'on') }],
    [{ text: '📣 Group post (preview first)', callback_data: 'admin:genna:post' }],
  ];
  const r = messageId ? await editText(chatId, messageId, text, kb) : null;
  if (!r || !r.ok) await sendText(chatId, text, kb);
}
const gennaDay = (d) => ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][+d.slice(5, 7) - 1] + ' ' + (+d.slice(8, 10));
function gennaPostDraft(s) {
  return {
    k: 'photo',
    photo: FAST_BASE + '/brand/genna.jpg?v=1',
    html: '🎄 <b>የገና ስጦታ ሳጥን · The Genna gift box</b>\n\n' +
      'ለገና ለእያንዳንዳችሁ ስጦታ አዘጋጅተናል! ሳጥኑን ይክፈቱ — ውስጥ <b>ሙሉ አማርኛ ካፕሽን ፕሮ</b> አለ፦ ' +
      '3፣ 5 ወይም 7 ቀን… ዕድለኛ ከሆኑ ደግሞ 🌟 <b>ወርቃማው ሳጥን — 30 ቀን!</b>\n' +
      '<i>A Genna gift for each of you: open the box for full Amharic Captions Pro — 3, 5 or 7 days, or the rare golden box: 30 days.</i>\n\n' +
      '🎁 አንድ ሰው አንድ ሳጥን · ቀኖቹ የሚጀምሩት ሲያነቁት ነው\n' +
      '<i>One box per person · the days start when you activate it</i>\n\n' +
      `⏳ ሳጥኖቹ የሚከፈቱት እስከ <b>${gennaDay(gennaTerms(s).end)}</b> ብቻ ነው · <i>boxes open until ${gennaDay(gennaTerms(s).end)}</i>`,
    kb: [[{ text: '🎁 ሳጥንዎን ይክፈቱ · Open your box', url: GENNA_LINK() }]],
  };
}

async function giftOf(orderId) {
  try { const v = await kvGet('gift:ord:' + orderId); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
const giftName = (from) => String((from && (from.first_name || from.username)) || '').replace(/\s+/g, ' ').trim().slice(0, 32);
async function startGift(uid, chatId, messageId, from) {
  await setFsm(uid, { step: 'photo', mid: null, nonce: null, hint: 1 });
  await setPlan(uid, MAIN);
  await kvPut('gift:on:' + uid, JSON.stringify({ from: giftName(from) }), 3 * 86400);
  const t =
    '🎁 <b>ስጦታ ይስጡ · Give it as a gift</b>\n\n' +
    'አማርኛ ካፕሽን ፕሮን ለጓደኛዎ፣ ለቤተሰብዎ ወይም ለኤዲተርዎ ይስጡ።\n' +
    '<i>Give Amharic Captions Pro to a friend, family member or your editor.</i>\n\n' +
    '<b>①</b> ፕላን ይምረጡና ይክፈሉ · <i>choose a plan and pay</i>\n' +
    '<b>②</b> የሚያምር <b>የስጦታ ካርድ</b> ከኮዱ ጋር እዚሁ ይደርስዎታል · <i>a gift card with the code arrives here</i>\n' +
    '<b>③</b> ለጓደኛዎ <b>Forward</b> ያድርጉት · <i>forward it to your friend</i>\n\n' +
    '📅 ቀኖቹ የሚቆጠሩት ጓደኛዎ ካነቃው ቀን ጀምሮ ነው።\n<i>The days count from the day your friend activates it.</i>';
  const kb = planMenuKeyboard(true, PRICE_ETB, null);
  const r = messageId ? await editText(chatId, messageId, t, kb) : null;
  if (!r || !r.ok) await sendText(chatId, t, kb);
}
function giftHoliday() {
  const d = new Date(Date.now() + 3 * 3600 * 1000);
  const m = d.getUTCMonth() + 1, day = d.getUTCDate();
  return (m === 12 && day >= 20) || m === 1 ? '🎄 <b>መልካም በዓል! · Happy holidays!</b>\n\n' : '';
}
// The message the buyer forwards: it must make sense to someone who has
// never heard of the app (what it is, the code, three steps, two buttons).
function giftCardMessage(code, plan, from) {
  const who = from ? esc(from) : '';
  return (
    giftHoliday() +
    '🎁 <b>ስጦታ ደርሶዎታል! · You received a gift!</b>\n\n' +
    (who
      ? `<b>${who}</b> <b>አማርኛ ካፕሽን ፕሮ</b> (${planLabel(plan)}) ሰጥተውዎታል።\n<i>${who} gave you Amharic Captions Pro (${esc(PLANS[plan] ? PLANS[plan].en : '1 year')}).</i>\n\n`
      : `<b>አማርኛ ካፕሽን ፕሮ</b> (${planLabel(plan)}) ተሰጥቶዎታል።\n<i>You were given Amharic Captions Pro (${esc(PLANS[plan] ? PLANS[plan].en : '1 year')}).</i>\n\n`) +
    '🎬 የአማርኛ ንግግርን በራሱ ወደ ካፕሽን ይቀይራል — Premiere፣ After Effects፣ CapCut፣ DaVinci።\n' +
    '<i>It turns spoken Amharic into captions by itself — Premiere, After Effects, CapCut, DaVinci.</i>\n\n' +
    `🔑 የስጦታ ኮድ / Gift code:\n<code>${esc(code)}</code>\n\n` +
    '<b>①</b> ፕሮግራሙን ያውርዱና ይጫኑ (ከታች) · <i>download and install the app (below)</i>\n' +
    '<b>②</b> ፓነሉን ወይም <b>Amharic Captions Studio</b> ን ይክፈቱ፣ ኮዱን <b>«የፈቃድ ቁልፍ»</b> ላይ ይጻፉ · <i>open the panel or Amharic Captions Studio, type the code into “License key”</i>\n' +
    '<b>③</b> <b>«አግብር»</b> ይጫኑ · <i>press Activate</i>\n\n' +
    '📅 ቀኖቹ የሚጀምሩት ሲያነቁት ነው · <i>the days start when you activate it</i>\n' +
    '🖥 አንድ ኮድ = አንድ ኮምፒውተር · <i>one code = one computer</i>'
  );
}
const GIFT_CARD_KB = () => [
  [{ text: '📥 ፕሮግራሙን ያውርዱ · Get the app', url: `${BOT_LINK}?start=dl` }],
  [{ text: '📲 አጫጫን · Install guide', url: `${SITE_URL}/install` }],
];
function giftReadyMessage(receipt) {
  return (
    '✅ <b>ክፍያዎ ተረጋግጧል · Payment confirmed</b>\n\n' +
    receiptBlock(receipt).replace(/የሚሰራው እስከ \/ Valid until: <b>[^<]*<\/b>\n/, '') +
    '🎁 <b>ስጦታዎ ዝግጁ ነው! · Your gift is ready!</b>\n' +
    'ከታች ያለውን ካርድ ተጭነው ይያዙት → <b>Forward</b> → ለጓደኛዎ ይላኩ።\n' +
    '<i>Press and hold the card below → Forward → send it to your friend.</i>\n\n' +
    '🔔 ጓደኛዎ ሲያነቃው እዚሁ እንነግርዎታለን።\n<i>We will tell you here when your friend activates it.</i>'
  );
}

// ── 📱 Mini App (2026-12-23, owner: "very professional") ────────────────────
// GET /app is a one-page app inside Telegram (web_app button in the private
// menu). It shows the demo, plans, reviews and the person's own license, and
// its buttons hand back to the chat (/api/app/act → the bot sends the screen
// and the app closes), so paying, gifting and keys keep their one tested path.
// Identity = Telegram's signed initData (HMAC with the bot token), checked
// on every call and at most 24 h old. Without it: public information only.
const APP_URL = FAST_BASE + '/app';
const APP_BTN = { text: '📱 አፑን ይክፈቱ · Open the app', web_app: { url: APP_URL } };
async function hmacRaw(key, data) {
  const k = await crypto.subtle.importKey('raw', typeof key === 'string' ? new TextEncoder().encode(key) : key,
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(data)));
}
async function appUser(initData) {
  try {
    if (!initData || !TOKEN || String(initData).length > 4096) return null;
    const p = new URLSearchParams(String(initData));
    const hash = p.get('hash') || '';
    p.delete('hash');
    const check = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = await hmacRaw('WebAppData', TOKEN);
    const want = [...(await hmacRaw(secret, check))].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (!safeEqual(hash, want)) return null;
    const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
    if (!(age < 86400 && age > -300)) return null;
    const u = JSON.parse(p.get('user') || 'null');
    return u && u.id ? { id: String(u.id), first_name: String(u.first_name || '').slice(0, 64), username: u.username || '' } : null;
  } catch (e) { return null; }
}
const APP_HTML = String.raw`<!DOCTYPE html>
<html lang="am">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Amharic Captions Pro</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Noto+Sans+Ethiopic:wght@400;500;600;700;800&family=Noto+Serif+Ethiopic:wght@700&family=Source+Serif+4:opsz,wght@8..60,600;8..60,700&display=swap" rel="stylesheet">
<style>
:root{--bg:#080d0c;--card:#111b18;--card2:#16211d;--ink:#f1f7f3;--dim:#c7d6ce;--muted:#8fa398;--muted2:#798c81;--brand:#3ddc8a;--b6:#22b86c;--on:#04150d;--bl:rgba(61,220,138,.28);--line:#1e2c27;--line2:#2a3d35;--warn:#f0b429;
--sans:"Inter","Noto Sans Ethiopic",system-ui,-apple-system,"Segoe UI",sans-serif;--serif:"Source Serif 4",Georgia,serif}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--sans);font-size:15px;line-height:1.5;-webkit-font-smoothing:antialiased}
body:before{content:"";position:fixed;inset:0;pointer-events:none;background:radial-gradient(120% 55% at 50% -10%,rgba(61,220,138,.14),transparent 60%),linear-gradient(rgba(255,255,255,.02) 1px,transparent 1px) 0 0/28px 28px,linear-gradient(90deg,rgba(255,255,255,.02) 1px,transparent 1px) 0 0/28px 28px;-webkit-mask:linear-gradient(#000,transparent 60%);mask:linear-gradient(#000,transparent 60%)}
main{position:relative;max-width:480px;margin:0 auto;padding:12px 18px calc(110px + env(safe-area-inset-bottom))}
.am{font-family:"Noto Sans Ethiopic",var(--sans)}
.en{display:block;color:var(--muted);font-size:12.5px;font-weight:400}
.hd{display:flex;align-items:center;gap:10px;padding:4px 0 20px}
.hd .lgo{width:34px;height:34px;flex:0 0 34px}
.wm{font-size:15.5px;letter-spacing:-.01em;color:var(--dim)}.wm b{color:var(--brand);font-weight:700}
.who{margin-left:auto;display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dim)}
.av{width:30px;height:30px;border-radius:50%;background:var(--card2);border:1px solid var(--line2);display:grid;place-items:center;font-weight:700;color:var(--brand);font-size:13px}
.eyebrow{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border:1px solid var(--bl);background:rgba(61,220,138,.06);border-radius:99px;font-size:12.5px;color:var(--dim)}
.eyebrow i{width:7px;height:7px;border-radius:50%;background:var(--brand);box-shadow:0 0 0 4px rgba(61,220,138,.18)}
h1{font-size:27px;line-height:1.3;letter-spacing:-.01em;margin:14px 0 8px;font-weight:800}
h1 em{font-style:normal;background:linear-gradient(90deg,#5bf0a2,#b8fbd7);-webkit-background-clip:text;background-clip:text;color:transparent}
.lead{color:var(--dim);margin:0 0 22px;font-size:14.5px}
.stage{position:relative;margin:0 auto;width:min(74%,280px)}
.stage:after{content:"";position:absolute;inset:16% -14% -6%;background:radial-gradient(closest-side,rgba(61,220,138,.22),transparent);z-index:-1;filter:blur(12px)}
.phone{position:relative;aspect-ratio:9/16;border-radius:32px;padding:7px;background:linear-gradient(160deg,#26372f,#0d1613);border:1px solid var(--line2);box-shadow:0 30px 80px rgba(0,0,0,.55)}
.screen{position:relative;height:100%;border-radius:26px;overflow:hidden;background:radial-gradient(90% 55% at 30% 30%,#3a2a1c 0,#1a1410 45%,#090807 100%)}
.screen:before{content:"";position:absolute;inset:0;background:radial-gradient(60% 40% at 72% 20%,rgba(240,180,41,.22),transparent 70%)}
.bok{position:absolute;inset:0;background:radial-gradient(circle at 18% 24%,rgba(255,196,120,.55) 0 7%,transparent 8%),radial-gradient(circle at 78% 16%,rgba(255,170,90,.45) 0 9%,transparent 10%),radial-gradient(circle at 64% 40%,rgba(120,200,255,.25) 0 6%,transparent 7%),radial-gradient(circle at 30% 52%,rgba(255,140,80,.3) 0 5%,transparent 6%),radial-gradient(circle at 88% 58%,rgba(255,220,160,.35) 0 6%,transparent 7%),radial-gradient(circle at 10% 70%,rgba(61,220,138,.22) 0 8%,transparent 9%);filter:blur(7px);animation:drift 9s ease-in-out infinite alternate}
@keyframes drift{to{transform:scale(1.08) translateY(-6px)}}
.screen:after{content:"";position:absolute;inset:0;background:linear-gradient(transparent 45%,rgba(0,0,0,.65))}
.pill{position:absolute;z-index:2;top:12px;padding:3px 9px;border-radius:99px;font-size:10.5px;font-weight:600;background:rgba(0,0,0,.5);border:1px solid rgba(255,255,255,.12);color:#e6efe9}
.pill.l{left:12px}.pill.r{right:12px;color:var(--brand);border-color:var(--bl)}
.rec{display:inline-block;width:6px;height:6px;border-radius:50%;background:#ff4d4d;margin-right:5px;vertical-align:1px;animation:blink 1.2s infinite}
@keyframes blink{50%{opacity:.25}}
.cap{position:absolute;z-index:2;left:7%;right:7%;bottom:27%;display:flex;flex-wrap:wrap;justify-content:center;gap:2px 7px;font-family:"Noto Sans Ethiopic",sans-serif;font-weight:800;font-size:21px;line-height:1.35;color:#fff;text-shadow:0 2px 8px rgba(0,0,0,.85);animation:capin .28s ease-out}
@keyframes capin{from{opacity:0;transform:translateY(6px)}}
.cap .w{padding:0 4px;border-radius:6px;transition:all .15s}
.cap.bold .w.on{color:var(--brand);transform:scale(1.07)}
.cap.highlight .w.on{background:#ffd400;color:#111;text-shadow:none}
.cap.glide .w.on{background:#7c3aed;color:#fff;text-shadow:none;box-shadow:0 0 0 2px rgba(124,58,237,.35)}
.cap.gold{font-family:"Noto Serif Ethiopic",serif;color:#e9c46a;text-shadow:0 0 10px rgba(184,134,11,.8),0 2px 4px rgba(0,0,0,.8)}
.cap.gold .w.on{color:#fff4c2;text-shadow:0 0 14px rgba(255,215,0,.95),0 2px 4px rgba(0,0,0,.8)}
.tl{position:absolute;z-index:2;left:10px;right:10px;bottom:10px;height:46px;border-radius:12px;background:rgba(8,13,12,.82);border:1px solid rgba(255,255,255,.08);padding:7px 8px}
.tl .caps{display:flex;gap:3px;height:8px}.tl .caps i{flex:1;border-radius:3px;background:#2a3d35;transition:background .2s}.tl .caps i.on{background:var(--brand)}
.tl .wave{display:flex;align-items:center;gap:2px;height:22px;margin-top:5px}.tl .wave b{flex:1;border-radius:2px;background:#3c5a4d;height:var(--h)}
.tl .head{position:absolute;top:4px;bottom:4px;width:2px;background:#ff5a5a;border-radius:2px;transition:left .45s linear}
.eds{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:28px 0 0}
.ed{display:flex;flex-direction:column;align-items:center;gap:6px;font-size:11px;color:var(--dim);text-align:center}
.ed span{width:42px;height:42px;border-radius:11px;display:grid;place-items:center;font-weight:800;font-size:15px;font-family:Inter,sans-serif;border:1px solid}
.pr{background:#00005b;color:#9999ff;border-color:#2a2aa8}.ae{background:#1f0040;color:#d291ff;border-color:#4b2a78}.cc{background:#111;color:#fff;border-color:#333}.dv{background:#1b1710;color:#e8b34b;border-color:#4a3b1e}
.stats{display:grid;grid-template-columns:repeat(3,1fr);margin:22px 0 0;border:1px solid var(--line);border-radius:18px;background:rgba(17,27,24,.6);overflow:hidden}
.st{padding:14px 6px;text-align:center}.st+.st{border-left:1px solid var(--line)}
.st b{display:block;font-family:var(--serif);font-size:26px;line-height:1.1;color:#b8fbd7;font-weight:700}
.st small{font-size:11px;color:var(--muted);line-height:1.35;display:block;margin-top:4px}
.sec{margin-top:32px}
.sh{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin:0 0 12px}
.sh h2{margin:0;font-size:18px;letter-spacing:-.01em}
.sh span{font-size:12px;color:var(--muted);text-align:right}
.styles{display:flex;gap:10px;overflow-x:auto;scroll-snap-type:x mandatory;scroll-padding:0 18px;margin:0 -18px;padding:0 18px 4px;scrollbar-width:none}
.styles::-webkit-scrollbar{display:none}
.sty{flex:0 0 46%;scroll-snap-align:start;border-radius:14px;overflow:hidden;border:1px solid var(--line);background:#0c100f}
.sv{aspect-ratio:2/1;display:grid;place-items:center;background:radial-gradient(80% 90% at 50% 40%,#1a2220,#0a0e0d);font-weight:800;font-size:22px}
.sv span{padding:2px 8px}.sv i{font-style:normal}
.sv.lux span{font-family:"Noto Serif Ethiopic",serif;color:#e9c46a;text-shadow:0 0 12px rgba(212,160,23,.9),0 2px 4px #000}
.sv.hl span{color:#fff}.sv.hl i{background:#ffd400;color:#111;border-radius:6px;padding:0 5px}
.sv.neon span{color:#eafcff;text-shadow:0 0 6px #22d3ee,0 0 14px #22d3ee,0 0 26px #ec4899}
.sv.pop span{color:#fff;-webkit-text-stroke:1px #000;text-shadow:3px 3px 0 #000}.sv.pop i{color:#3ddc8a}
.sv.fire span{background:linear-gradient(180deg,#ffe259,#ff7a18 55%,#e52e2e);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 8px rgba(255,90,20,.6))}
.sv.box span{background:linear-gradient(180deg,#f7d774,#d4a017);color:#111;border-radius:8px;padding:3px 12px}
.sn{padding:7px 10px;font-size:12px;color:var(--dim);border-top:1px solid var(--line)}
.mem{position:relative;overflow:hidden;border-radius:22px;padding:18px;margin-top:26px;background:linear-gradient(135deg,#123526 0,#0d1f19 55%,#0a1512 100%);border:1px solid var(--bl);box-shadow:0 20px 50px rgba(0,0,0,.45)}
.mem:before{content:"";position:absolute;right:-50px;top:-50px;width:190px;height:190px;border-radius:50%;background:radial-gradient(closest-side,rgba(61,220,138,.28),transparent)}
.mlg{position:absolute;right:16px;top:16px}.mlg .lgo{width:32px;height:32px;display:block}
.mem .lbl{position:relative;font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--brand);font-weight:700}
.mem .big{position:relative;font-family:"Noto Sans Ethiopic",var(--serif);font-size:28px;line-height:1.2;margin:8px 0 2px;font-weight:800}
.mem .sub{position:relative;font-size:13px;color:var(--dim)}
.bar{position:relative;height:6px;border-radius:9px;background:rgba(255,255,255,.08);margin:14px 0 2px;overflow:hidden}.bar i{display:block;height:100%;border-radius:9px;background:linear-gradient(90deg,var(--b6),#b8fbd7)}
.mem.warn{border-color:rgba(240,180,41,.4)}.mem.warn .lbl{color:var(--warn)}.mem.warn .bar i{background:linear-gradient(90deg,#c98a12,var(--warn))}
.mem .btn{position:relative;margin-top:14px}
.plans{display:grid;gap:10px}
.pl{position:relative;display:flex;align-items:center;gap:14px;padding:16px;border-radius:18px;background:var(--card);border:1px solid var(--line);cursor:pointer;transition:border-color .15s,background .15s}
.pl .rd{width:22px;height:22px;flex:0 0 22px;border-radius:50%;border:2px solid var(--line2);display:grid;place-items:center}
.pl.sel{border-color:var(--brand);background:linear-gradient(180deg,rgba(61,220,138,.08),var(--card));box-shadow:0 0 0 1px var(--brand) inset}
.pl.sel .rd{border-color:var(--brand);background:var(--brand)}.pl.sel .rd:after{content:"";width:8px;height:8px;border-radius:50%;background:var(--on)}
.pl .nm{font-weight:700;font-size:16px}.pl .nm small{font-weight:400;color:var(--muted);font-size:12.5px;margin-left:6px;font-family:Inter,sans-serif}
.pl .ds{font-size:12.5px;color:var(--muted);margin-top:1px}
.pl .pr2{margin-left:auto;text-align:right}
.pl .pr2 b{font-family:var(--serif);font-size:22px;font-weight:700;display:block;line-height:1.1}
.pl .pr2 small{font-size:11px;color:var(--muted);letter-spacing:.08em}
.save{position:absolute;top:-10px;right:14px;background:var(--brand);color:var(--on);font-size:11px;font-weight:800;padding:3px 10px;border-radius:99px}
.trust{display:flex;align-items:flex-start;gap:9px;font-size:12.5px;color:var(--dim);margin:14px 2px 0}
.trust svg{flex:0 0 16px;margin-top:3px}
.gift{position:relative;display:flex;align-items:center;gap:14px;padding:16px;border-radius:18px;margin-top:16px;cursor:pointer;background:linear-gradient(120deg,#1d1c10,#132018 65%);border:1px solid #3d4824;overflow:hidden}
.gift:after{content:"";position:absolute;right:-30px;top:-40px;width:140px;height:140px;background:radial-gradient(closest-side,rgba(240,180,41,.16),transparent);pointer-events:none}
.gift .ic{width:44px;height:44px;flex:0 0 44px;border-radius:12px;display:grid;place-items:center;background:rgba(240,180,41,.12);border:1px solid rgba(240,180,41,.3);color:var(--warn)}
.gift b{display:block;font-size:15px}.chev{margin-left:auto;flex:0 0 auto;color:var(--muted2)}
.rv{padding:16px;border-radius:18px;background:var(--card);border:1px solid var(--line);margin-bottom:10px}
.rv .s{color:var(--warn);letter-spacing:2px;font-size:13px}
.rv p{margin:6px 0 8px;font-size:14.5px}
.rv .n{font-size:12.5px;color:var(--muted)}
.list{border-radius:18px;background:var(--card);border:1px solid var(--line);overflow:hidden}
.li{display:flex;align-items:center;gap:12px;padding:14px 16px;cursor:pointer}
.li+.li{border-top:1px solid var(--line)}
.li .ic{width:34px;height:34px;flex:0 0 34px;border-radius:10px;display:grid;place-items:center;background:var(--card2);color:var(--brand);border:1px solid var(--line2)}
.li .t{font-size:14.5px;font-weight:600}.li .t small{display:block;font-weight:400;color:var(--muted);font-size:12px;font-family:Inter,sans-serif}
.li:active,.pl:active,.gift:active{transform:scale(.99)}
.btn{display:flex;align-items:center;justify-content:center;gap:8px;width:100%;border:0;border-radius:14px;padding:14px;font:inherit;font-weight:700;font-size:15px;cursor:pointer}
.btn.p{background:var(--brand);color:var(--on);box-shadow:0 8px 24px rgba(61,220,138,.25)}
.dock{position:fixed;left:0;right:0;bottom:0;padding:14px 18px calc(14px + env(safe-area-inset-bottom));background:linear-gradient(rgba(8,13,12,0),var(--bg) 35%)}
.dock .btn{max-width:444px;margin:0 auto}
.foot{display:flex;align-items:center;justify-content:center;gap:8px;margin-top:30px;color:var(--muted2);font-size:12px}
.foot .lgo{width:18px;height:18px;opacity:.85}
.toast{position:fixed;left:50%;bottom:96px;transform:translate(-50%,10px);background:#1c2a25;border:1px solid var(--line2);color:var(--ink);padding:10px 16px;border-radius:12px;font-size:13.5px;opacity:0;transition:all .2s;pointer-events:none;white-space:nowrap}
.gn{position:relative;overflow:hidden;margin:0 0 26px;padding:22px 18px 20px;border-radius:24px;text-align:center;background:radial-gradient(120% 70% at 50% 0,rgba(240,180,41,.16),transparent 60%),linear-gradient(170deg,#14241d,#0a1310);border:1px solid rgba(240,180,41,.32);box-shadow:0 24px 60px rgba(0,0,0,.5)}
.gn:before{content:"";position:absolute;inset:0;pointer-events:none;opacity:.55;background:radial-gradient(circle at 12% 18%,#fff 0 1px,transparent 1.5px),radial-gradient(circle at 84% 12%,#fff 0 1px,transparent 1.5px),radial-gradient(circle at 70% 42%,#f5d77a 0 1px,transparent 1.5px),radial-gradient(circle at 22% 64%,#fff 0 1px,transparent 1.5px),radial-gradient(circle at 90% 70%,#f5d77a 0 1px,transparent 1.5px),radial-gradient(circle at 40% 30%,#fff 0 .8px,transparent 1.2px);animation:tw 3.2s ease-in-out infinite alternate}
@keyframes tw{to{opacity:.2}}
.gn .gl{position:relative;font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#f5d77a;font-weight:700}
.gn h2{position:relative;margin:6px 0 4px;font-size:23px;line-height:1.3;font-weight:800}
.gn .gs{position:relative;margin:0 auto;max-width:330px;font-size:13.5px;color:var(--dim)}
.gn .gs b{color:#f5d77a}
.gbx{position:relative;width:132px;height:124px;margin:18px auto 6px;cursor:pointer}
.gbx:after{content:"";position:absolute;left:50%;top:58%;width:220px;height:220px;margin:-110px 0 0 -110px;border-radius:50%;background:radial-gradient(closest-side,rgba(245,215,122,.30),transparent);z-index:-1;animation:gp 2.4s ease-in-out infinite}
@keyframes gp{50%{transform:scale(1.12);opacity:.7}}
.gbx .bd{position:absolute;left:12px;right:12px;bottom:0;height:80px;border-radius:10px;background:linear-gradient(160deg,#21734c,#0e3a28);box-shadow:inset 0 -12px 22px rgba(0,0,0,.35),0 18px 34px rgba(0,0,0,.55)}
.gbx .lid{position:absolute;left:4px;right:4px;top:26px;height:26px;border-radius:8px;background:linear-gradient(160deg,#2c9264,#155638);box-shadow:0 6px 12px rgba(0,0,0,.35);transition:transform .7s cubic-bezier(.2,.9,.3,1.2),opacity .7s}
.gbx .bd:before,.gbx .lid:before{content:"";position:absolute;left:50%;top:0;bottom:0;width:18px;margin-left:-9px;background:linear-gradient(90deg,#b8860b,#f5d77a 50%,#b8860b)}
.gbx .bow{position:absolute;left:50%;top:6px;width:64px;height:26px;margin-left:-32px}
.gbx .bow:before,.gbx .bow:after{content:"";position:absolute;top:0;width:30px;height:22px;border:6px solid #e9c46a;border-radius:50% 50% 50% 50%/60% 60% 40% 40%;box-sizing:border-box}
.gbx .bow:before{left:0;transform:rotate(-18deg)}.gbx .bow:after{right:0;transform:rotate(18deg)}
.gbx.idle{animation:bob 2.6s ease-in-out infinite}
@keyframes bob{50%{transform:translateY(-5px)}}
.gbx.shake{animation:shk .9s ease-in-out}
@keyframes shk{10%,50%,90%{transform:rotate(-7deg)}30%,70%{transform:rotate(7deg)}100%{transform:none}}
.gbx.open .lid{transform:translateY(-70px) rotate(-22deg);opacity:0}
.gbx.open:before{content:"";position:absolute;left:50%;top:40px;width:10px;height:10px;margin-left:-5px;border-radius:50%;background:#fff6d5;box-shadow:0 0 40px 30px rgba(245,215,122,.8);animation:burst .7s ease-out forwards}
@keyframes burst{to{transform:scale(9);opacity:0}}
.gn .btn{position:relative;margin-top:14px}
.btn.gd{background:linear-gradient(90deg,#d4a017,#f5d77a);color:#1a1404;box-shadow:0 8px 24px rgba(240,180,41,.25)}
.btn.gh{background:rgba(240,180,41,.08);color:#f5d77a;border:1px solid rgba(240,180,41,.35);margin-top:10px}
.gn .gf{position:relative;margin-top:10px;font-size:12px;color:var(--muted)}
.gpz{position:relative;animation:pz .6s cubic-bezier(.2,.9,.3,1.2)}
@keyframes pz{from{opacity:0;transform:scale(.85)}}
.gpz .dn{font-family:var(--serif);font-size:64px;line-height:1;font-weight:700;margin:14px 0 0;background:linear-gradient(180deg,#fff4c2,#e9c46a);-webkit-background-clip:text;background-clip:text;color:transparent}
.gpz .du{font-size:16px;font-weight:700;margin-top:4px}
.gpz .code{display:inline-flex;align-items:center;gap:10px;margin:16px 0 4px;padding:11px 16px;border-radius:14px;border:1px dashed rgba(245,215,122,.55);background:rgba(0,0,0,.25);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:21px;letter-spacing:.12em;color:#fff4c2;cursor:pointer}
.gpz .code small{font-family:var(--sans);font-size:11px;letter-spacing:0;color:var(--muted)}
.gst{display:grid;gap:8px;margin:14px 0 0;text-align:left}
.gst div{display:flex;gap:10px;align-items:flex-start;font-size:13.5px;color:var(--dim)}
.gst i{flex:0 0 22px;height:22px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:12px;font-weight:800;background:rgba(245,215,122,.14);color:#f5d77a;border:1px solid rgba(245,215,122,.35)}
.gtag{display:inline-block;margin-top:12px;padding:5px 12px;border-radius:99px;font-size:12.5px;background:rgba(61,220,138,.1);color:var(--brand);border:1px solid var(--bl)}
.gtag.w{background:rgba(240,180,41,.1);color:#f5d77a;border-color:rgba(240,180,41,.35)}
.gn.gold{border-color:rgba(245,215,122,.7);background:radial-gradient(120% 80% at 50% 0,rgba(245,215,122,.30),transparent 62%),linear-gradient(170deg,#2a2210,#0f0d07)}
.toast.on{opacity:1;transform:translate(-50%,0)}
.hide{display:none!important}
.rv-in{opacity:0;transform:translateY(12px);transition:opacity .5s,transform .5s}.rv-in.vis{opacity:1;transform:none}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}.rv-in{opacity:1;transform:none}}
</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
<linearGradient id="cG" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5BF0A2"/><stop offset=".55" stop-color="#2FE38A"/><stop offset="1" stop-color="#13A862"/></linearGradient>
<linearGradient id="bG" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#2FE38A"/><stop offset="1" stop-color="#B8FBD7"/></linearGradient>
<linearGradient id="tG" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#16211D"/><stop offset="1" stop-color="#080E0C"/></linearGradient>
<linearGradient id="gT" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#52EE9C"/><stop offset="1" stop-color="#10A15C"/></linearGradient>
<radialGradient id="hl" cx=".5" cy=".38" r=".7"><stop offset="0" stop-color="#2FE38A" stop-opacity=".20"/><stop offset="1" stop-color="#2FE38A" stop-opacity="0"/></radialGradient>
<linearGradient id="rim" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity=".16"/><stop offset=".5" stop-color="#ffffff" stop-opacity=".03"/><stop offset="1" stop-color="#2FE38A" stop-opacity=".25"/></linearGradient>
<symbol id="lg" viewBox="0 0 260 260"><rect x="0" y="0" width="260" height="260" rx="58.162" fill="url(#tG)"/><rect x="0" y="0" width="260" height="260" rx="58.162" fill="url(#hl)"/><rect x="1.04" y="1.04" width="257.92" height="257.92" rx="58.162" fill="none" stroke="url(#rim)" stroke-width="2.08"/><path d="M192.24 88.02 A75.08 75.08 0 1 0 192.24 171.98" fill="none" stroke="url(#cG)" stroke-width="20.48" stroke-linecap="round"/><path d="M99.29 165.83 L124.88 81.37 L150.48 165.83" fill="none" stroke="#F5F8F6" stroke-width="20.48" stroke-linecap="round" stroke-linejoin="round"/><rect x="99.91" y="119.76" width="115.40" height="20.48" rx="10.24" fill="url(#bG)"/></symbol></defs></svg>
<main>
  <header class="hd">
    <svg class="lgo" viewBox="0 0 260 260"><use href="#lg"/></svg>
    <div class="wm">Amharic Captions <b>Pro</b></div>
    <div class="who hide" id="who"><span id="whoName"></span><span class="av" id="av"></span></div>
  </header>

  <section class="gn hide" id="gn"></section>

  <span class="eyebrow am"><i></i>ለአማርኛ ብቻ የተሰራ · ያለ ኢንተርኔት</span>
  <h1 class="am">የአማርኛ ንግግር፣ ወደ <em>ፕሮ ካፕሽን</em> — በአንድ ክሊክ</h1>
  <p class="lead am">ቪዲዮዎን ይምረጡ፣ «ካፕሽን ፍጠር»ን ይጫኑ። እያንዳንዱ ቃል በጊዜው ይቀመጣል።<span class="en">Spoken Amharic becomes timed, styled captions — on your own computer.</span></p>

  <div class="stage" aria-hidden="true">
    <div class="phone"><div class="screen">
      <div class="bok"></div>
      <span class="pill l"><span class="rec"></span>9:16</span>
      <span class="pill r" id="lookName">Bold</span>
      <div class="cap bold" id="cap"></div>
      <div class="tl"><div class="caps" id="tlc"></div><div class="wave" id="wave"></div><span class="head" id="head"></span></div>
    </div></div>
  </div>

  <div class="eds">
    <div class="ed"><span class="pr">Pr</span>Premiere</div>
    <div class="ed"><span class="ae">Ae</span>After Effects</div>
    <div class="ed"><span class="cc"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/></svg></span>CapCut</div>
    <div class="ed"><span class="dv"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="8" cy="9" r="4"/><circle cx="16" cy="9" r="4" opacity=".6"/><circle cx="12" cy="16" r="4" opacity=".8"/></svg></span>DaVinci</div>
  </div>

  <div class="stats">
    <div class="st"><b>1</b><small class="am">ክሊክ<br>one click</small></div>
    <div class="st"><b>0</b><small class="am">ፋይል ወደ ኢንተርኔት<br>files sent online</small></div>
    <div class="st"><b id="freeN">30</b><small class="am">ደቂቃ በነጻ<br>free minutes</small></div>
  </div>

  <div id="mine"></div>

  <section class="sec rv-in">
    <div class="sh"><h2 class="am">ዝግጁ ስታይሎች</h2><span>Ready styles →</span></div>
    <div class="styles">
      <div class="sty"><div class="sv lux am"><span>ካፕሽን</span></div><div class="sn">Luxury Gold</div></div>
      <div class="sty"><div class="sv hl am"><span><i>ፕሮ</i> ካፕሽን</span></div><div class="sn">Highlight</div></div>
      <div class="sty"><div class="sv neon am"><span>ካፕሽን</span></div><div class="sn">Neon Glow</div></div>
      <div class="sty"><div class="sv pop am"><span>አማርኛ <i>ካፕሽን</i></span></div><div class="sn">Bold Pop</div></div>
      <div class="sty"><div class="sv fire am"><span>ካፕሽን</span></div><div class="sn">Fire</div></div>
      <div class="sty"><div class="sv box am"><span>ካፕሽን</span></div><div class="sn">Gold Box</div></div>
    </div>
  </section>

  <section class="sec rv-in" id="plansSec">
    <div class="sh"><h2 class="am">ፕላን ይምረጡ</h2><span>Every plan is the full program</span></div>
    <div class="plans" id="plans"></div>
    <div class="trust"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#3ddc8a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/></svg><span class="am">በባንክ ዝውውር · በራሱ አይታደስም · ፈቃዱ እዚሁ ይደርሳል<span class="en">Bank transfer · never renews by itself · your license arrives in this chat</span></span></div>
    <div class="gift" id="giftBox">
      <div class="ic"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7M7.5 8a2.5 2.5 0 0 1 0-5C10 3 12 8 12 8s2-5 4.5-5a2.5 2.5 0 0 1 0 5"/></svg></div>
      <div><b class="am">በስጦታ ይስጡ</b><span class="en">Give the selected plan as a gift</span></div>
      <svg class="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg>
    </div>
  </section>

  <section class="sec rv-in hide" id="revSec">
    <div class="sh"><h2 class="am">ደንበኞቻችን</h2><span id="revSum"></span></div>
    <div id="revs"></div>
  </section>

  <section class="sec rv-in">
    <div class="list">
      <div class="li" id="bDl"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg></span><span class="t am">ፕሮግራሙን ያውርዱ<small>Download in Telegram</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bInstall"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg></span><span class="t am">እንዴት እንደሚጫን<small>Install guide</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bKey"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.2-8.2M16 7l2 2M14 9l2 2"/></svg></span><span class="t am">ቁልፌ<small>My key or code</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bFaq"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17.5v.01"/></svg></span><span class="t am">ጥያቄዎች<small>Questions and answers</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bShare"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="13" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg></span><span class="t am">ቪዲዮዎን ያጋሩ<small>Share a video you made</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bHelp"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg></span><span class="t am">ሰው ያናግሩ<small>Talk to a person</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
    </div>
  </section>

  <div class="foot"><svg class="lgo" viewBox="0 0 260 260"><use href="#lg"/></svg>amhariccaption.com</div>
</main>
<div class="dock hide" id="dock"><button class="btn p" id="dockBtn"></button></div>
<div class="toast" id="toast"></div>
<script>
(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  var initData = (tg && tg.initData) || '';
  var info = { bot: 'https://t.me/AmharicCaptionsBot', site: 'https://amhariccaption.com', support: 'https://t.me/AmharicCaptionPro' };
  var plans = [], sel = 'y1', busy = false;
  if (tg) { try { tg.ready(); tg.expand(); tg.setHeaderColor('#080d0c'); tg.setBackgroundColor('#080d0c'); if (tg.setBottomBarColor) tg.setBottomBarColor('#080d0c'); } catch (e) {} }
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function money(n) { return Number(n).toLocaleString('en-US'); }
  function toast(t) { var x = $('toast'); x.textContent = t; x.classList.add('on'); setTimeout(function () { x.classList.remove('on'); }, 2600); }
  function buzz(k) { try { tg.HapticFeedback.impactOccurred(k || 'light'); } catch (e) {} }
  function openTg(u) { if (tg && tg.openTelegramLink) tg.openTelegramLink(u); else location.href = u; }
  function openWeb(u) { if (tg && tg.openLink) tg.openLink(u); else location.href = u; }
  var startOf = { buy: '', gift: 'gift', dl: 'dl', mykey: '', faq: '', share: '' };
  function done() { busy = false; try { tg.MainButton.hideProgress(); } catch (e) {} }
  function act(a, plan) {
    if (busy) return; buzz('medium');
    if (!initData) { openTg(info.bot + (startOf[a] ? '?start=' + startOf[a] : '')); return; }
    busy = true; try { tg.MainButton.showProgress(); } catch (e) {}
    fetch('/api/app/act', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData, act: a, plan: plan || '' }) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        done();
        if (j && j.ok) { try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} tg.close(); }
        else if (j && j.error === 'nochat') { openTg(info.bot + '?start=app_' + a + (plan ? '_' + plan : '')); try { tg.close(); } catch (e) {} }
        else toast('እንደገና ይሞክሩ · Please try again');
      })
      .catch(function () { done(); toast('ኢንተርኔት ይፈትሹ · Check your connection'); });
  }

  /* the Studio, drawn: words light up one by one, the style changes */
  var PH = [['የተከበሩ', 'ታዳሚዎች'], ['ዛሬ', 'ስለ', 'ቡና', 'እናወራለን'], ['በአማርኛ', 'ካፕሽን', 'በደቂቃዎች']];
  var LOOKS = [['bold', 'Bold'], ['highlight', 'Highlight'], ['glide', 'Glide'], ['gold', 'Luxury Gold']];
  var i, wave = $('wave');
  for (i = 0; i < 34; i++) { var bb = el('b'); bb.style.setProperty('--h', (26 + ((i * 37) % 66)) + '%'); wave.appendChild(bb); }
  for (i = 0; i < PH.length; i++) $('tlc').appendChild(el('i'));
  var total = 0; for (i = 0; i < PH.length; i++) total += PH[i].length + 1;
  var step = 0, loop = 0;
  function draw() {
    var left = step, pi = 0;
    while (pi < PH.length - 1 && left >= PH[pi].length + 1) { left -= PH[pi].length + 1; pi++; }
    var wi = Math.min(left, PH[pi].length - 1);
    var look = LOOKS[(loop + pi) % LOOKS.length];
    var cap = $('cap');
    if (cap.getAttribute('data-k') !== pi + look[0]) {
      var n = cap.cloneNode(false); cap.parentNode.replaceChild(n, cap); cap = n;
      cap.setAttribute('data-k', pi + look[0]);
      cap.className = 'cap ' + look[0]; $('lookName').textContent = look[1];
      for (var w = 0; w < PH[pi].length; w++) cap.appendChild(el('span', 'w', PH[pi][w]));
    }
    var ws = cap.children; for (var k = 0; k < ws.length; k++) ws[k].className = 'w' + (k === wi ? ' on' : '');
    var cs = $('tlc').children; for (var c = 0; c < cs.length; c++) cs[c].className = c === pi ? 'on' : '';
    $('head').style.left = (6 + ((step + 1) / total) * 88) + '%';
  }
  draw();
  if (!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
    setInterval(function () { step++; if (step >= total) { step = 0; loop++; } draw(); }, 450);
  }

  var io = 'IntersectionObserver' in window ? new IntersectionObserver(function (es) { es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('vis'); io.unobserve(e.target); } }); }, { threshold: 0.1 }) : null;
  Array.prototype.forEach.call(document.querySelectorAll('.rv-in'), function (s) { if (io) io.observe(s); else s.classList.add('vis'); });

  /* plans: choose one, one button buys it (Telegram's own button inside Telegram) */
  function current() { for (var i = 0; i < plans.length; i++) if (plans[i].k === sel) return plans[i]; return plans[0]; }
  function cta() {
    var p = current(); if (!p) return;
    var t = 'ይግዙ · ' + p.en + ' — ETB ' + money(p.etb);
    if (tg && tg.MainButton && initData) tg.MainButton.setParams({ text: t, color: '#3ddc8a', text_color: '#04150d', is_visible: true });
    else { $('dockBtn').textContent = t; $('dock').classList.remove('hide'); }
  }
  function renderPlans() {
    var box = $('plans'); box.textContent = '';
    var month = 0; plans.forEach(function (p) { if (p.k === 'm1') month = p.etb; });
    plans.forEach(function (p) {
      var c = el('div', 'pl' + (p.k === sel ? ' sel' : ''));
      if (p.best && month) c.appendChild(el('span', 'save', 'ምርጥ ዋጋ · save ' + Math.round((1 - p.etb / (month * 12)) * 100) + '%'));
      c.appendChild(el('span', 'rd'));
      var l = el('div'); var nm = el('div', 'nm am', p.am); nm.appendChild(el('small', null, p.en)); l.appendChild(nm);
      l.appendChild(el('div', 'ds', p.best ? 'ETB ' + money(Math.round(p.etb / 12)) + ' በወር · per month' : p.days + ' ቀን · ' + p.days + ' days'));
      var r = el('div', 'pr2'); r.appendChild(el('b', null, money(p.etb))); r.appendChild(el('small', null, 'ETB'));
      c.appendChild(l); c.appendChild(r);
      c.onclick = function () { if (sel !== p.k) { sel = p.k; try { tg.HapticFeedback.selectionChanged(); } catch (e) {} renderPlans(); cta(); } };
      box.appendChild(c);
    });
  }
  if (tg && tg.MainButton) tg.MainButton.onClick(function () { act('buy', sel); });
  $('dockBtn').onclick = function () { act('buy', sel); };
  $('giftBox').onclick = function () { act('gift', sel); };
  $('bDl').onclick = function () { act('dl'); };
  $('bKey').onclick = function () { act('mykey'); };
  $('bInstall').onclick = function () { buzz(); openWeb(info.site + '/install'); };
  $('bHelp').onclick = function () { buzz(); openTg(info.support); };
  $('bFaq').onclick = function () { act('faq'); };
  $('bShare').onclick = function () { act('share'); };

  function renderMine(me) {
    var box = $('mine'); box.textContent = '';
    if (!me) return;
    if (me.name) { $('whoName').textContent = me.name; $('av').textContent = me.name.charAt(0).toUpperCase(); $('who').classList.remove('hide'); }
    var lic = (me.licenses || []).filter(function (x) { return x.active; })[0] || (me.licenses || [])[0];
    var c = el('div', 'mem');
    var lw = el('div', 'mlg'); lw.innerHTML = '<svg class="lgo" viewBox="0 0 260 260"><use href="#lg"/></svg>'; c.appendChild(lw);
    if (lic) {
      var soon = !lic.forever && lic.daysLeft != null && lic.daysLeft <= 7;
      if (soon || !lic.active) c.className = 'mem warn';
      c.appendChild(el('div', 'lbl', lic.active ? (soon ? 'Pro · ends soon' : 'Pro · active') : 'Pro · ended'));
      c.appendChild(el('div', 'big', lic.forever ? 'ለዘለቄታው' : (lic.active ? lic.daysLeft + ' ቀን ቀርቷል' : 'አብቅቷል')));
      c.appendChild(el('div', 'sub', lic.forever ? 'Forever license' : (lic.active ? 'until ' + lic.until + ' · ' + lic.daysLeft + ' days left' : 'ended ' + lic.until)));
      if (!lic.forever) { var bar = el('div', 'bar'); var f = el('i'); f.style.width = Math.max(4, Math.min(100, (lic.daysLeft || 0) / 365 * 100)) + '%'; bar.appendChild(f); c.appendChild(bar); }
      if (!lic.forever && (soon || !lic.active)) { var b = el('button', 'btn p', 'ያድሱ · Renew'); b.onclick = function () { act('buy', 'y1'); }; c.appendChild(b); }
    } else if (me.codes) {
      c.appendChild(el('div', 'lbl', 'Pro · code ready'));
      c.appendChild(el('div', 'big', 'ኮድዎ ዝግጁ ነው'));
      c.appendChild(el('div', 'sub', 'Type it into the panel to activate'));
      var b2 = el('button', 'btn p', 'ኮዴን አሳይ · Show my code'); b2.onclick = function () { act('mykey'); }; c.appendChild(b2);
    } else if (me.trial) {
      c.appendChild(el('div', 'lbl', 'Free trial'));
      c.appendChild(el('div', 'big', me.trial.ended ? 'አብቅቷል' : me.trial.left + ' ደቂቃ ቀርቷል'));
      c.appendChild(el('div', 'sub', me.trial.ended ? 'Your free trial has ended' : 'free minutes left' + (me.trial.until ? ' · until ' + me.trial.until : '')));
    } else return;
    box.appendChild(c);
  }

  /* the Genna gift box */
  var genna = null;
  function gnBox() { var b = el('div', 'gbx idle'); b.appendChild(el('div', 'bd')); b.appendChild(el('div', 'lid')); b.appendChild(el('div', 'bow')); return b; }
  function gnHead(sec, title, sub) {
    sec.appendChild(el('div', 'gl', 'Genna · የገና ስጦታ'));
    sec.appendChild(el('h2', 'am', title));
    var p = el('p', 'gs am'); p.innerHTML = sub; sec.appendChild(p);
  }
  function gnDate(d) { var m = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']; return m[+d.slice(5, 7) - 1] + ' ' + (+d.slice(8, 10)); }
  function gnFriend(sec, primary) {
    var f = el('button', 'btn ' + (primary ? 'gd' : 'gh'), 'ለጓደኛ ሳጥን ይላኩ · Send a box to a friend');
    f.onclick = function () { buzz(); openTg(genna.share); }; sec.appendChild(f);
  }
  function gnPrize(b, fresh) {
    var sec = $('gn'); sec.textContent = ''; sec.className = 'gn' + (b.golden ? ' gold' : '');
    var z = el('div', 'gpz');
    z.appendChild(el('div', 'gl', b.golden ? 'ወርቃማው ሳጥን · The golden box' : (fresh ? 'እንኳን ደስ አለዎት · Congratulations' : 'የገና ስጦታዎ · Your Genna gift')));
    z.appendChild(el('div', 'dn', String(b.days)));
    z.appendChild(el('div', 'du am', 'ቀን ሙሉ ፕሮ · days of full Pro'));
    if (b.used) {
      z.appendChild(el('div', 'gtag' + (b.active ? '' : ' w'), b.active ? 'ነቅቷል · active until ' + b.until + ' · ' + b.daysLeft + ' days left' : 'አብቅቷል · ended ' + b.until));
    } else {
      var c = el('div', 'code', b.code); c.appendChild(el('small', null, 'copy'));
      c.onclick = function () { buzz(); try { navigator.clipboard.writeText(b.code); toast('ተቀድቷል · Copied'); } catch (e) { toast(b.code); } };
      z.appendChild(c);
      var st = el('div', 'gst');
      [['1', 'ፕሮግራሙን ያውርዱና ይጫኑ · download and install the app'], ['2', 'ኮዱን «የፈቃድ ቁልፍ» ላይ ይጻፉ · type the code into License key'], ['3', '«አግብር»ን ይጫኑ — ቀኖቹ ከዚያ ይጀምራሉ · press Activate, the days start then']]
        .forEach(function (x) { var r = el('div', 'am'); r.appendChild(el('i', null, x[0])); r.appendChild(el('span', null, x[1])); st.appendChild(r); });
      z.appendChild(st);
      var d = el('button', 'btn gd', 'ፕሮግራሙን ያውርዱ · Get the app'); d.onclick = function () { act('dl'); }; z.appendChild(d);
    }
    sec.appendChild(z);
    gnFriend(sec, b.used && !b.active);
    sec.appendChild(el('div', 'gf', 'አንድ ኮምፒውተር አንድ ስጦታ · one gift per computer'));
    sec.classList.remove('hide');
  }
  function gnOpen(box, btn) {
    if (busy) return;
    if (!initData) { openTg(genna.link); return; }
    busy = true; buzz('heavy'); btn.disabled = true;
    box.className = 'gbx shake';
    var t0 = Date.now();
    fetch('/api/app/genna', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData }) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        setTimeout(function () {
          busy = false;
          if (j && j.ok && j.box) {
            box.className = 'gbx open';
            try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
            setTimeout(function () { gnPrize(j.box, true); }, 650);
          } else {
            box.className = 'gbx idle'; btn.disabled = false;
            if (j && j.error === 'owner') { genna.owner = true; renderGenna(); }
            else toast(j && j.error === 'limit' ? 'ዛሬ ከዚህ ኢንተርኔት በቂ ሳጥኖች ተከፍተዋል · Too many boxes from this network today' : (j && (j.error === 'closed' || j.error === 'soon') ? 'ሳጥኖቹ አሁን ዝግ ናቸው · The boxes are closed now' : 'እንደገና ይሞክሩ · Please try again'));
          }
        }, Math.max(0, 900 - (Date.now() - t0)));
      })
      .catch(function () { busy = false; box.className = 'gbx idle'; btn.disabled = false; toast('ኢንተርኔት ይፈትሹ · Check your connection'); });
  }
  function renderGenna() {
    var g = genna, sec = $('gn');
    if (!g) return;
    sec.textContent = ''; sec.className = 'gn';
    if (g.box) { gnPrize(g.box, false); return; }
    if (!g.open) {
      gnHead(sec, 'የገና ስጦታ ሳጥን', 'ከ<b>' + gnDate(g.start) + '</b> ጀምሮ ለእያንዳንዳችሁ ስጦታ አለን።<span class="en">A Genna gift for everyone, from ' + gnDate(g.start) + '.</span>');
      var b0 = gnBox(); sec.appendChild(b0);
    } else if (g.owner) {
      gnHead(sec, 'መልካም ገና!', 'ፕሮ አለዎት — ስጦታውን ለጓደኛዎ ያካፍሉ።<span class="en">You already have Pro. Share the gift with a friend: each friend opens their own box.</span>');
      sec.appendChild(gnBox());
      gnFriend(sec, true);
    } else {
      gnHead(sec, 'የገና ስጦታ ሳጥን', 'ውስጥ <b>ሙሉ አማርኛ ካፕሽን ፕሮ</b> አለ — 3፣ 5 ወይም 7 ቀን፣ ወይም ወርቃማው ሳጥን፦ <b>30 ቀን</b>።<span class="en">Full Pro inside: 3, 5 or 7 days, or the rare golden box with 30 days.</span>');
      var box = gnBox(); sec.appendChild(box);
      var ob = el('button', 'btn gd', 'ሳጥኑን ይክፈቱ · Open the box');
      box.onclick = ob.onclick = function () { gnOpen(box, ob); };
      sec.appendChild(ob);
      sec.appendChild(el('div', 'gf', 'አንድ ሰው አንድ ሳጥን · until ' + gnDate(g.end)));
    }
    sec.classList.remove('hide');
  }
  function renderReviews(rating, reviews) {
    if (!rating || !rating.n || !reviews || !reviews.length) return;
    $('revSum').textContent = rating.avg + ' ★ · ' + rating.n + ' customers';
    reviews.slice(0, 3).forEach(function (r) {
      var c = el('div', 'rv');
      c.appendChild(el('div', 's', '★★★★★'.slice(0, r.stars)));
      c.appendChild(el('p', 'am', '«' + r.text + '»'));
      c.appendChild(el('div', 'n', '— ' + r.name));
      $('revs').appendChild(c);
    });
    $('revSec').classList.remove('hide');
  }
  fetch('/api/app/me', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData }) })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j || !j.ok) throw 0;
      info.bot = j.bot; info.site = j.site; info.support = j.support;
      plans = j.plans || []; renderPlans(); cta();
      if (j.freeMinutes) $('freeN').textContent = j.freeMinutes;
      renderMine(j.me);
      renderReviews(j.rating, j.reviews);
      genna = j.genna || null; renderGenna();
      var sp = (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || '';
      if ((sp === 'genna' || location.hash === '#genna') && genna) { $('gn').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      if (sp === 'gift') { var g = $('giftBox'); g.scrollIntoView({ behavior: 'smooth', block: 'center' }); g.style.boxShadow = '0 0 0 2px #f0b429'; }
    })
    .catch(function () { toast('ኢንተርኔት ይፈትሹ · Check your connection'); });
})();
</script>
</body>
</html>
`;
async function appInfo(user) {
  const s = await getSettings();
  let rating = null, reviews = [];
  try { const st = JSON.parse(s.review_stats || 'null'); if (st && st.n) rating = { avg: Math.round((st.sum / st.n) * 10) / 10, n: st.n }; } catch (e) {}
  try { reviews = JSON.parse(s.review_public || '[]').slice(0, 5); } catch (e) {}
  const out = {
    ok: true,
    plans: [
      { k: MAIN, am: '1 ዓመት', en: '1 year', etb: PRICE_ETB, days: MAIN_DAYS, best: true },
      { k: 'm3', am: PLANS.m3.am, en: PLANS.m3.en, etb: PLANS.m3.etb, days: PLANS.m3.days },
      { k: 'm1', am: PLANS.m1.am, en: PLANS.m1.en, etb: PLANS.m1.etb, days: PLANS.m1.days },
    ],
    freeMinutes: trialTerms(s).minutes,
    rating, reviews,
    support: SUPPORT_URL, site: SITE_URL, bot: BOT_LINK,
    me: null,
    genna: null,
  };
  try { out.genna = await gennaInfo(user); } catch (e) { /* no box */ }
  if (!user) return out;
  const me = { name: user.first_name, licenses: [], codes: 0, trial: null };
  try {
    const { results } = await DB.prepare('SELECT expiry, revoked FROM customers WHERE uid = ? ORDER BY machine_id LIMIT 10').bind(user.id).all();
    const today = ymd(todayEatDate());
    for (const c of results || []) {
      const exp = String(c.expiry || '00000000');
      const forever = exp === '00000000';
      const daysLeft = forever ? null : Math.round((parseYmd(exp) - parseYmd(today)) / 86400000);
      me.licenses.push({ forever, until: forever ? null : lastDay(exp), daysLeft, active: !c.revoked && (forever || daysLeft > 0) });
    }
  } catch (e) {}
  try {
    const r = await DB.prepare('SELECT COUNT(*) AS n FROM activation_codes WHERE uid = ? AND redeemed_mid IS NULL AND revoked = 0').bind(user.id).first();
    me.codes = (r && r.n) || 0;
  } catch (e) {}
  try {
    const g = await DB.prepare("SELECT seconds_total, seconds_used, expires_at, status FROM trial_grants WHERE uid = ?").bind(user.id).first();
    if (g && g.status === 'active') {
      me.trial = { left: Math.max(0, Math.floor((g.seconds_total - g.seconds_used) / 60)), until: g.expires_at ? eatDay(g.expires_at) : null, ended: trialExpired(g) };
    }
  } catch (e) {}
  out.me = me;
  return out;
}
// The pay screen for `plan`, sent to the chat (the same one plan:<k> shows).
async function sendPayScreen(uid, plan, gift = false) {
  const known = await getFsm(uid);
  const mid = gift ? null : known && known.mid;
  const nonce = gift ? null : known && known.nonce;
  await setFsm(uid, { step: 'photo', mid, nonce, hint: 1 });
  await setPlan(uid, plan);
  const offer = await referralOffer(uid, mid);
  const shown = planOffer(offer, plan);
  const price = await planPrice(plan, offer, mid);
  if (offer && price === shown.price) await quoteOffer(uid, offer);
  await sendText(uid, payText(shown, plan, price, gift), payKeyboard(!!nonce, plan));
}
const APP_ACTS = new Set(['buy', 'gift', 'dl', 'mykey', 'faq', 'share']);
async function appAct(user, act, plan) {
  const uid = user.id;
  const pl = plan === 'm1' || plan === 'm3' ? plan : MAIN;
  if (!APP_ACTS.has(act)) return false;
  // Opened from a link (t.me/<bot>?startapp) without ever pressing START:
  // the bot cannot write first. The app then opens the chat with
  // /start app_<act>_<plan>, which does the same thing (see handleMessage).
  const can = await tg(TOKEN, 'sendChatAction', { chat_id: uid, action: 'typing' });
  if (!can || !can.ok) return 'nochat';
  await addFunnel(uid, 'app_' + act);
  if (act === 'buy') { await kvDel('gift:on:' + uid); await sendPayScreen(uid, pl, false); return true; }
  if (act === 'gift') {
    await kvPut('gift:on:' + uid, JSON.stringify({ from: giftName(user) }), 3 * 86400);
    await sendPayScreen(uid, pl, true);
    return true;
  }
  if (act === 'dl') { await showTgDownload(uid, null); return true; }
  if (act === 'faq') { await showFaq(uid, null, null); return true; }
  if (act === 'share') { await askShareVideo(uid, uid); return true; }
  if (act === 'mykey') { await showMyKey({ chat: { id: Number(uid), type: 'private' }, from: { id: Number(uid) } }, uid, null); return true; }
  return false;
}

function activationCodeMessage(code, receipt = null) {
  return (
    '✅ <b>ክፍያዎ ተረጋግጧል · Payment confirmed</b>\n\n' +
    receiptBlock(receipt) +
    '🔑 የማግበሪያ ኮድዎ / Your activation code:\n' +
    `<code>${esc(code)}</code>\n\n` +
    '<b>①</b> አማርኛ ካፕሽን ፕሮን ይጫኑ (ከታች «አጫጫን») · <i>install the app (Install guide below)</i>\n' +
    '<b>②</b> ፓነሉን (Premiere / After Effects) ወይም <b>Amharic Captions Studio</b> ን (CapCut / DaVinci) ይክፈቱ፣ ኮዱን <b>«የፈቃድ ቁልፍ»</b> ላይ ይጻፉ · <i>open the panel or Amharic Captions Studio and type the code into “License key”</i>\n' +
    '<b>③</b> <b>«አግብር»</b> ይጫኑ — ተጠናቋል! · <i>press Activate — done!</i>\n\n' +
    '🖥 ኮዱ ለአንድ ኮምፒውተር ብቻ ነው። <i>One code = one computer.</i>\n\n' +
    '💬 ጥያቄ ካለ እዚሁ ይጻፉልን። <i>Questions? Just write here.</i>\n' +
    '🙏 አማርኛ ካፕሽን ፕሮን ስለመረጡ እናመሰግናለን! <i>Thank you for choosing Amharic Captions Pro!</i>'
  );
}

function keyDeliveryMessage(key, expiry, chatType, selfActivating = false, receipt = null) {
  expiry = String(expiry || '00000000');
  if (chatType !== 'private') {
    return '🔒 ቁልፍዎ የሚላከው በግል ቻት ብቻ ነው።\n' +
      '<i>For your security, the key is only sent in a private chat — open a DM with this bot and tap My Key.</i>';
  }
  if (selfActivating) {
    // Bought with the panel's Buy button: the panel turns itself on. The key
    // is here only as a fallback.
    return [
      '✅ <b>ክፍያዎ ተረጋግጧል · Payment confirmed</b>', '',
      receiptBlock(receipt) +
      '🖥 <b>ፓነሉ በራሱ ይነቃል</b> — ክፍት ከሆነ በአንድ ደቂቃ ውስጥ፣ ካልሆነ ሲከፍቱት።',
      '<i>Your panel activates by itself — within a minute if it is open, otherwise the next time you open it.</i>', '',
      'ካልነቃ ብቻ ይህን ቁልፍ ይንኩ (ይቀዳል)፣ በፓነሉ «የፈቃድ ቁልፍ» ላይ ይለጥፉና «አግብር» ይጫኑ፦',
      '<i>Only if it does not: tap this key to copy it, paste it into “License key” and press Activate:</i>',
      `<code>${esc(key)}</code>`, '',
      '💬 ጥያቄ ካለ እዚሁ ይጻፉልን። <i>Questions? Just write here.</i>',
      '🙏 አማርኛ ካፕሽን ፕሮን ስለመረጡ እናመሰግናለን! <i>Thank you for choosing Amharic Captions Pro!</i>',
    ].join('\n');
  }
  const lines = [
    '✅ <b>ክፍያዎ ተረጋግጧል · Payment confirmed</b>',
    '<i>Your license key is ready.</i>', '',
    receiptBlock(receipt) + '🔑 <b>ፈቃድ ቁልፍ · License key</b>',
    `<code>${esc(key)}</code>`, '',
    '<b>①</b> ቁልፉን ይንኩት — ይቀዳል · <i>tap the key to copy it</i>',
    '<b>②</b> ፓነሉን ይክፈቱ (Premiere ወይም After Effects)፣ ከግርጌ <b>«የፈቃድ ቁልፍ»</b> ላይ ይለጥፉ · <i>open the panel and paste it into “License key” at the bottom</i>',
    '<b>③</b> <b>«አግብር»</b> ይጫኑ · <i>press Activate</i>',
    '',
    '✂️ <b>CapCut / DaVinci</b>፦ በ «Amharic Captions Studio» ውስጥም «የፈቃድ ቁልፍ» ላይ ይለጥፉ።',
    '<i>CapCut / DaVinci: paste it into “License key” in Amharic Captions Studio too.</i>',
  ];
  if (expiry !== '00000000' && !receipt) lines.push('', `⏰ የሚሰራው እስከ / Valid until: ${esc(lastDay(expiry))}`);
  lines.push('', '💬 ጥያቄ ካለ እዚሁ ይጻፉልን። <i>Questions? Just write here.</i>',
    '🙏 አማርኛ ካፕሽን ፕሮን ስለመረጡ እናመሰግናለን! <i>Thank you for choosing Amharic Captions Pro!</i>');
  return lines.join('\n');
}

const MY_KEY_KB = [[{ text: '⬅ ወደ ዋና ገጽ · Menu', callback_data: 'menu:home' }]];
async function showMyKey(msg, chatId, messageId) {
  const chat = (msg && msg.chat) || (msg && msg.message && msg.message.chat);
  if (!chat || chat.type !== 'private') {
    await sendText(chatId, '🔒 ቁልፍዎ የሚታየው በግል ቻት ብቻ ነው።\n<i>Your key is only shown in a private chat — open a DM with this bot and tap My Key.</i>');
    return;
  }
  const user = msg.from || {};
  const uid = String(user.id || '');
  // Customers.uid is stamped at approve time — read directly so buyers
  // retain "My Key" access even after the 30-day orders prune deletes
  // the linking order row.  (Previously this JOINed orders — which broke
  // after pruning.)
  const rows = await DB.prepare(
    `SELECT machine_id, key, expiry FROM customers
     WHERE uid = ? ORDER BY machine_id LIMIT 50`
  ).bind(uid).all();
  const list = rows.results || [];
  // Activation codes bought from the phone and not typed into a panel yet.
  let codes = [];
  try {
    codes = (await DB.prepare(
      'SELECT code FROM activation_codes WHERE uid = ? AND redeemed_mid IS NULL AND revoked = 0 ORDER BY created_at LIMIT 20'
    ).bind(uid).all()).results || [];
  } catch (e) { /* 0019 not applied */ }
  if (!list.length && !codes.length) {
    const text =
      '🔑 <b>ቁልፌ / My Key</b>\n\n' +
      'በዚህ የቴሌግራም አካውንት የተመዘገበ ቁልፍ እስካሁን የለም።\n' +
      '<i>No key is linked to this Telegram account yet.</i>\n\n' +
      'ክፍያዎ ሲረጋገጥ እዚህ ይታያል። ከፍለው ካላገኙት @AmharicCaptionPro ን ያግኙ።\n' +
      '<i>It appears here once your payment is approved. Paid but nothing here? Message @AmharicCaptionPro.</i>';
    const r = messageId ? await editText(chatId, messageId, text, MY_KEY_KB) : null;
    if (!r || !r.ok) await sendText(chatId, text, MY_KEY_KB);
    return;
  }
  const text =
    '🔑 <b>ቁልፍዎ / Your key</b>\n\n' +
    (codes.length
      ? '📱 <b>የማግበሪያ ኮድ / Activation code</b> (ገና ያልተጠቀሙበት · not used yet):\n' +
        codes.map((c) => `🔑 <code>${esc(c.code)}</code>`).join('\n') +
        '\n<i>ፓነሉን ይክፈቱ፣ ኮዱን «የፈቃድ ቁልፍ» ላይ ይጻፉና «አግብር» ይጫኑ። · Type it into “License key” in the panel and press Activate.</i>\n' +
        '<i>CapCut / DaVinci፦ «Amharic Captions Studio» ቪዲዮ ሲጥሉበት ቁልፍ ሲጠይቅ ኮዱን ይለጥፉ። · CapCut / DaVinci: paste it when “Amharic Captions Studio” asks for a key (version 1.8.13 or newer).</i>\n\n'
      : '') +
    list.map((r) => `🖥 <code>${esc(r.machine_id)}</code>\n🔑 <code>${esc(r.key)}</code>\n`).join('\n') +
    (list.length
      ? '\nቁልፉን ይንኩት — ይቀዳል። በፓነሉ <b>«የፈቃድ ቁልፍ»</b> ላይ ይለጥፉና <b>«አግብር»</b> ይጫኑ።\n' +
        '<i>Tap to copy, paste into “License key” in the panel, then press Activate.</i>'
      : '');
  const r = messageId ? await editText(chatId, messageId, text, MY_KEY_KB) : null;
  if (!r || !r.ok) await sendText(chatId, text, MY_KEY_KB);
}

// ── admin panel (modern dashboard + queue + audit) ─────────────────────────
const money = (n) => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const shortTs = (s) => (s ? String(s).slice(5, 16).replace(' ', ' ') : '—');
const orderSummary = (o) =>
  `${o.proof_flag ? '🚨 ' : ''}<b>#${o.id}</b> · ${o.username ? '@' + esc(o.username) : 'anon'} · ${isCodePlaceholder(o.machine_id) ? '📱 phone order' : `<code>${esc(o.machine_id)}</code>`} · ${shortTs(o.created_at)}` +
  (o.referrer_uid ? ` · 👥 ETB ${money(o.amount_etb || 0)}` : '');

// The last 30 admin actions (who / what / when), newest first.
async function adminAudit(chatId) {
  let rows = [];
  try {
    rows = (await DB.prepare('SELECT ts, admin_uid, action, detail FROM admin_audit ORDER BY id DESC LIMIT 30').all()).results || [];
  } catch (e) {
    await sendText(chatId, '⚠️ The audit log needs migration 0020 — run <code>npm run migrate</code>, then deploy.');
    return;
  }
  const multi = adminUids().length > 1;
  const lines = rows.map((r) =>
    `<code>${esc(eatTs(r.ts))}</code> ${esc(r.action)}${r.detail ? ' · ' + esc(r.detail) : ''}${multi ? ' · ' + esc(r.admin_uid) : ''}`);
  await sendText(chatId,
    '🧾 <b>Audit log</b> — latest 30 admin actions (Ethiopia time)\n\n' +
    (lines.length ? lines.join('\n') : 'Nothing yet.') +
    '\n\n<i>Anything you do not recognise? Telegram → Settings → Devices → end other sessions, then change your PIN.</i>',
    [[{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
}

function adminKeyboardPend(orderId) {
  return [[
    { text: '✅ Approve', callback_data: `approve:${orderId}` },
    { text: '❌ Decline', callback_data: `reject:${orderId}` },
    { text: '👁 Details', callback_data: `admin:detail:${orderId}` },
  ]];
}

// How many buyers we asked to join actually joined. This is the number that was
// impossible to get before: the old flow only ever handed out an invite link,
// so there was nothing to count. "Asked but not joined" is also the actionable
// list — those are the customers who may not know the jobs feed exists.
async function adminGroup(chatId, messageId, cbId) {
  await answerCb(cbId, '');
  let row = { prompted: 0, joined: 0, joinedPrompted: 0 };
  try {
    row = await DB.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN prompted_at IS NOT NULL THEN 1 ELSE 0 END),0) AS prompted,
         COALESCE(SUM(CASE WHEN joined_at   IS NOT NULL THEN 1 ELSE 0 END),0) AS joined,
         COALESCE(SUM(CASE WHEN joined_at IS NOT NULL AND prompted_at IS NOT NULL THEN 1 ELSE 0 END),0) AS joinedPrompted
       FROM group_members`
    ).first() || row;
  } catch (e) {
    await sendText(chatId, '⚠️ <i>group_members table is missing — run <code>npm run migrate</code>.</i>');
    return;
  }
  const prompts = row.prompted || 0;
  const converted = row.joinedPrompted || 0;
  const pct = prompts ? Math.round((converted / prompts) * 100) : 0;
  const missing = prompts - converted;

  let lines =
    `👥 <b>Support group</b>\n\n` +
    `📣 Asked to join: <b>${prompts}</b>\n` +
    `✅ Of those, joined: <b>${converted}</b> (${pct}%)\n` +
    `⬜ Did not join yet: <b>${missing}</b>\n` +
    `👤 Ever joined (any path): <b>${row.joined || 0}</b>\n`;

  if (missing > 0) {
    const laggards = await DB.prepare(
      `SELECT gm.uid, gm.prompted_at FROM group_members gm
       WHERE gm.prompted_at IS NOT NULL AND gm.joined_at IS NULL
       ORDER BY gm.prompted_at DESC LIMIT 15`
    ).all();
    const names = (laggards.results || []).map((r) =>
      `${esc(String(r.uid))} <i>(${String(r.prompted_at || '').slice(0, 16)})</i>`).join('\n');
    lines += `\n\n📋 <b>Not joined yet (latest 15):</b>\n${names}\n` +
      `<i>Send them: /broadcast — the jobs feed only lives in the group.</i>`;
  }
  const back = [[{ text: '⬅ ተመለስ · Back', callback_data: 'admin:panel' }]];
  if (messageId) {
    const r = await editText(chatId, messageId, lines, back);
    if (r && r.ok) return;
  }
  await sendText(chatId, lines, back);
}

// The admin home: what needs the owner now, today's and the month's numbers,
// and six sections. Everything else lives one tap down (adminSection), so
// the home screen stays short.
async function adminPanel(chatId, messageId) {
  await pruneOld();
  const pend = await pendingCount();
  const one = async (sql) => {
    try { return (await DB.prepare(sql).first()) || {}; } catch (e) { return {}; }
  };
  const today = "date(%s, '+3 hours')=date('now', '+3 hours')";
  const sToday = await one("SELECT COUNT(*) AS n, COALESCE(SUM(amount_etb),0) AS etb FROM sales " +
    "WHERE status='sold' AND " + today.replace('%s', 'sold_at'));
  const s30 = await one("SELECT COUNT(*) AS n, COALESCE(SUM(amount_etb),0) AS etb FROM sales " +
    "WHERE status='sold' AND sold_at >= datetime('now','-30 days')");
  const tToday = await one("SELECT COUNT(*) AS n FROM trial_grants WHERE " + today.replace('%s', 'created_at'));
  const t30 = await one("SELECT COUNT(*) AS n FROM trial_grants WHERE created_at >= datetime('now','-30 days')");
  const tPend = await one("SELECT COUNT(*) AS n FROM trial_grants WHERE status='pending'");
  const oToday = await one("SELECT COALESCE(SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END),0) AS ap, " +
    "COALESCE(SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END),0) AS rj FROM orders WHERE " +
    today.replace('%s', 'created_at'));
  const trialWait = Number(tPend.n || 0);
  const now = new Date(Date.now() + 3 * 3600 * 1000);
  const when = now.toISOString().slice(0, 10) + ' · ' + now.toISOString().slice(11, 16);

  const needs = [];
  if (pend) needs.push(`📥 <b>${pend}</b> order${pend === 1 ? '' : 's'} waiting for you`);
  if (trialWait) needs.push(`🎁 <b>${trialWait}</b> free-minutes request${trialWait === 1 ? '' : 's'} to check`);
  let security;
  if (!ADMIN_PIN) security = '⚠️ <b>No admin PIN</b> — set one: <code>npx wrangler secret put AMH_ADMIN_PIN</code>';
  else security = (await adminUnlocked(chatId)) ? '🔓 PIN on · unlocked' : '🔒 PIN on · locked — /unlock PIN for money &amp; exports';

  const text =
    `🛠 <b>Admin · Dashboard</b>\n<i>${when} (Addis Ababa)</i>\n\n` +
    `<b>Needs you</b>\n` +
    (needs.length ? needs.map((x) => '• ' + x).join('\n') : '✅ Nothing waiting') + `\n\n` +
    `<b>Today</b>\n` +
    `💵 ${sToday.n || 0} sale${Number(sToday.n) === 1 ? '' : 's'} · ETB ${money(sToday.etb || 0)}\n` +
    `🎁 ${tToday.n || 0} new free user${Number(tToday.n) === 1 ? '' : 's'}\n` +
    `📦 ${oToday.ap || 0} approved · ${oToday.rj || 0} declined\n\n` +
    `<b>Last 30 days</b>\n` +
    `💵 ${s30.n || 0} sale${Number(s30.n) === 1 ? '' : 's'} · <b>ETB ${money(s30.etb || 0)}</b>\n` +
    `🎁 ${t30.n || 0} free user${Number(t30.n) === 1 ? '' : 's'}\n\n` +
    security;
  const kb = [
    [{ text: pend ? `📥 Orders (${pend})` : '📥 Orders', callback_data: 'admin:sec:orders' },
     { text: '🔍 Find customer', callback_data: 'admin:findask' }],
    [{ text: trialWait ? `👥 Customers (${trialWait})` : '👥 Customers', callback_data: 'admin:sec:people' },
     { text: '📈 Reports', callback_data: 'admin:sec:reports' }],
    [{ text: '📣 Marketing', callback_data: 'admin:sec:market' },
     { text: '⚙️ Settings', callback_data: 'admin:sec:settings' }],
    [{ text: '🔄 Refresh', callback_data: 'admin:panel' }],
  ];
  if (messageId) await editText(chatId, messageId, text, kb);
  else await sendText(chatId, text, kb);
}

// One section of the admin home: a short title, one line per item, buttons.
async function adminSection(chatId, messageId, name) {
  const home = [{ text: '◀ Admin home', callback_data: 'admin:panel' }];
  let text, kb;
  if (name === 'orders') {
    const pend = await pendingCount();
    text = '📥 <b>Orders</b>\n\n' +
      `• <b>Waiting</b> — ${pend ? pend + ' to approve or decline' : 'nothing waiting'}\n` +
      '• <b>History</b> — every order of the last 30 days, open one to see it';
    kb = [[{ text: pend ? `📥 Waiting (${pend})` : '📥 Waiting', callback_data: 'admin:queue' },
           { text: '🧾 History', callback_data: 'admin:history' }], home];
  } else if (name === 'people') {
    text = '👥 <b>Customers</b>\n\n' +
      '• <b>Find</b> — by Machine ID: move, revoke or restore a license\n' +
      '• <b>Free-minutes users</b> — who tried, minutes used, approve or block\n' +
      '• <b>Group members</b> — the Telegram group\n' +
      '• <b>Export</b> — all customers as a file (PIN)';
    kb = [[{ text: '🔍 Find customer', callback_data: 'admin:findask' }, { text: '🎁 Free-minutes users', callback_data: 'admin:trials' }],
          [{ text: '👥 Group members', callback_data: 'admin:group' }, { text: '📤 Export', callback_data: 'admin:export' }], home];
  } else if (name === 'reports') {
    text = '📈 <b>Reports</b>\n\n' +
      '• <b>Sales &amp; funnel</b> — sales, plans, from trial to buyer\n' +
      '• <b>In the program</b> — what people do before they buy, and failures\n' +
      '• <b>Audit log</b> — every money, export and license action';
    kb = [[{ text: '📈 Sales & funnel', callback_data: 'admin:sales' }, { text: '🧭 In the program', callback_data: 'admin:usage:7' }],
          [{ text: '🔐 Audit log', callback_data: 'admin:audit' }], home];
  } else if (name === 'market') {
    const refOn = refTerms(await getSettings()).on;
    text = '📣 <b>Marketing</b>\n\n' +
      '• <b>Post in the group</b> — a banner, video or text with Try free / Ask us buttons (/post)\n' +
      reviewLine(await getSettings()) +
      '• <b>Broadcast</b> — one message to every buyer (preview first)\n' +
      '• <b>Partners</b> — their links, sales and payouts\n' +
      `• <b>Referrals</b> — customers bring customers · ${refOn ? '🟢 ON' : '⚪ OFF'}`;
    kb = [[{ text: '📣 Post in the group', callback_data: 'admin:gpost' }],
          [{ text: '🎄 Genna gift box', callback_data: 'admin:genna:show' }],
          [{ text: '📣 Broadcast', callback_data: 'admin:broadcast' }, { text: '🤝 Partners', callback_data: 'admin:partners' }],
          [{ text: `🎁 Referrals · ${refOn ? '🟢 ON' : '⚪ OFF'}`, callback_data: 'admin:ref' }], home];
  } else {
    // 2026-12-14: the group is about Amharic captions only - the jobs feed
    // shows here only while a jobs topic is configured (it is not)
    const jobsCfg = !!(SUPPORT_GROUP && GROUP_TOPICS.jobs && JOB_CHANNELS.length);
    const jobsOn = jobsCfg && await jobsEnabled();
    text = '⚙️ <b>Settings</b>\n\n' +
      (jobsCfg ? `• <b>Jobs feed</b> — editing jobs posted in the group · ${jobsOn ? '🟢 ON' : '⚪ OFF'}\n` : '') +
      `• <b>Security</b> — ${ADMIN_PIN ? 'PIN on' : '⚠️ no PIN set'}\n` +
      '• <b>Commands</b> — everything you can type';
    kb = (jobsCfg ? [[{ text: `💼 Jobs feed · ${jobsOn ? '🟢 ON' : '⚪ OFF'}`, callback_data: 'admin:jobs-toggle' }]] : [])
      .concat([[{ text: '📖 Commands', callback_data: 'admin:help' }], home]);
  }
  if (messageId) await editText(chatId, messageId, text, kb);
  else await sendText(chatId, text, kb);
}

const QUEUE_PAGE = 10;
async function adminQueue(chatId, messageId, cbId, offset = 0) {
  await pruneOld();
  const totalRow = await DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE status='pending'").first();
  const total = totalRow ? totalRow.n : 0;
  if (!total) {
    await answerCb(cbId, 'Queue empty');
    await editText(chatId, messageId,
      '📥 <b>No pending requests.</b>\n\nNew orders appear here the moment a buyer submits proof.',
      [[{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
    return;
  }
  const { results } = await DB.prepare(
    "SELECT * FROM orders WHERE status='pending' ORDER BY id DESC LIMIT ? OFFSET ?")
    .bind(QUEUE_PAGE + 1, offset).all();
  const page = results.slice(0, QUEUE_PAGE);
  const hasMore = results.length > QUEUE_PAGE;
  // Send each pending order as its own card (newest first) with inline actions.
  for (const o of page) {
    const cap = `${orderSummary(o)}\n`;
    if (o.photo_key) await sendPhoto(chatId, o.photo_key, cap, adminKeyboardPend(o.id));
    else await sendText(chatId, cap, adminKeyboardPend(o.id));
    await sleep(90); // throttle: stay well under Telegram's 30 msg/s per chat
  }
  await answerCb(cbId, `${total} pending`);
  const shown = `${offset + 1}–${offset + page.length}`;
  const kb = [
    hasMore ? [{ text: '▶ More', callback_data: 'admin:queuep:' + (offset + QUEUE_PAGE) }] : [],
    [{ text: '🛠 Admin', callback_data: 'admin:panel' }],
  ].filter((r) => r.length);
  const msg = hasMore
    ? `📥 <b>${total} pending</b> — showing <b>${shown}</b> of ${total}. Newest first.`
    : `📥 <b>${total} pending</b> — newest first. Approve, decline, or view details on each card.`;
  await sendText(chatId, msg, kb);
}

async function adminExport(chatId, messageId, cbId) {
  const { results: licensed } = await DB.prepare(
    'SELECT machine_id, name, expiry, key, status, revoked, uid FROM customers ORDER BY machine_id').all();
  // Paid from the phone, code not typed into a panel yet: still a customer.
  let codes = [];
  try {
    codes = (await DB.prepare(
      "SELECT a.code, a.expiry, a.revoked, a.uid, o.username FROM activation_codes a LEFT JOIN orders o ON o.id = a.order_id WHERE a.redeemed_mid IS NULL ORDER BY a.created_at"
    ).all()).results || [];
  } catch (e) { /* 0019 not applied */ }
  const results = licensed.concat(codes.map((c) => ({
    machine_id: '(code)', name: c.username ? '@' + c.username : '', expiry: c.expiry, key: c.code,
    status: 'code-not-used', revoked: c.revoked, uid: c.uid,
  })));
  if (!results.length) { await answerCb(cbId, 'No customers'); return; }
  const lines = results.map((c) =>
    esc(`${c.machine_id}\t${c.name || ''}\t${c.expiry || '00000000'}\t${String(c.key || '').replace('AMH-', '')}\t${c.revoked ? 'revoked' : c.status}\t${c.uid || ''}`));
  const header = `📤 <b>Customers (${results.length})</b> — machine | name | expiry | key | status | uid\n\n<pre>machine\tname\texpiry\tkey\tstatus\tuid\n`;
  const prefix = '<pre>';
  const suffix = '</pre>';
  let sent = 0;
  let chunk = header;
  let count = 0;
  const flush = async () => {
    if (!count) return;
    const r = await sendText(chatId, chunk + suffix);
    if (r && r.ok) sent += count;
    chunk = prefix;
    count = 0;
  };
  for (const line of lines) {
    if (count && chunk.length + line.length + 1 > 3500) await flush();
    chunk += line + '\n';
    count += 1;
  }
  await flush();
  if (sent !== results.length) log('error', 'admin_export_incomplete', { sent, expected: results.length });
  await answerCb(cbId, sent === results.length ? `${sent} customers exported` : `exported ${sent}/${results.length}`);
}

// ── broadcast: preview → confirm → batched sending ──────────────────────────
// Two audiences, minus the admins:
//   'all'    — everyone who ever started an order or holds a key (promotions)
//   'buyers' — only people holding an active (not revoked) key (update news)
function broadcastAudienceSql(kind = 'all') {
  const admins = adminUids();
  const not = admins.length ? ` AND uid NOT IN (${admins.map(() => '?').join(',')})` : '';
  const src = kind === 'buyers'
    ? "SELECT uid FROM customers WHERE uid <> '' AND revoked = 0"
    : "SELECT uid FROM customers WHERE uid <> '' UNION SELECT uid FROM orders WHERE uid <> ''";
  return {
    sql: `SELECT DISTINCT uid FROM (${src}) WHERE 1=1${not}`,
    args: admins,
  };
}

async function audienceCount(kind) {
  const aud = broadcastAudienceSql(kind);
  const r = await DB.prepare(`SELECT COUNT(*) AS n FROM (${aud.sql})`).bind(...aud.args).first();
  return r ? r.n : 0;
}

async function cancelBroadcastCompose(uid) {
  await kvDel('bcast:await:' + uid);
  await kvDel('pmsg:await:' + uid);
  await kvDel('tmsg:await:' + uid);
  await kvDel('move:await:' + uid);
  await kvDel('find:await:' + uid);
  await kvDel('gpost:await:' + uid);
  await kvDel('gann:await:' + uid);
  // Runs before EVERY admin command. It must never be able to break them: a
  // missing table (a deploy whose migration was not applied yet) once made
  // /start, /admin and /find all fail silently for the owner.
  try {
    await DB.prepare("UPDATE broadcasts SET status='cancelled' WHERE admin_chat=? AND status='draft'")
      .bind(String(uid)).run();
  } catch (e) {
    log('error', 'broadcast_cancel_failed', { err: String((e && e.message) || e) });
  }
}

async function draftBroadcast(chatId, text) {
  const n = await audienceCount('all');
  const buyers = await audienceCount('buyers');
  if (!n) {
    await sendText(chatId, '📣 No customers to send to yet — nothing was sent.');
    return;
  }
  const ins = await DB.prepare("INSERT INTO broadcasts (admin_chat, text, status) VALUES (?, ?, 'draft')")
    .bind(String(chatId), text).run();
  const id = ins.meta.last_row_id;
  // The preview IS the message, exactly as customers will receive it.
  const shown = await sendText(chatId, text);
  if (!shown || !shown.ok) {
    await DB.prepare("UPDATE broadcasts SET status='cancelled' WHERE id=?").bind(id).run();
    await sendText(chatId,
      '⚠️ Telegram could not display that message, so it was not sent to anyone.\n' +
      'Check for stray &lt; &gt; &amp; characters, then tap 📣 Broadcast again.');
    return;
  }
  const others = n - buyers;
  const choices = [];
  if (buyers > 0 && others > 0) {
    choices.push([{ text: `✅ Buyers only (${buyers})`, callback_data: `admin:bcast-send:${id}:buyers` }]);
    choices.push([{ text: `✅ Everyone (${n})`, callback_data: `admin:bcast-send:${id}:all` }]);
  } else {
    choices.push([{ text: `✅ Send to ${n}`, callback_data: `admin:bcast-send:${id}:all` }]);
  }
  choices.push([{ text: '✖ Cancel', callback_data: `admin:bcast-cancel:${id}` }]);
  await sendText(chatId,
    '📣 <b>Preview above.</b> Who should get it?\n\n' +
    `👤 <b>${buyers}</b> buyer(s) with an active key\n` +
    `👥 <b>${others}</b> other(s) who started an order but have no key\n\n` +
    '<i>Nothing has been sent yet.</i>',
    choices);
}

async function startBroadcast(chatId, messageId, cbId, id, kind = 'all') {
  // Claim the draft: a double tap or a Telegram retry cannot send it twice,
  // and a draft older than 30 minutes is no longer trusted.
  const claim = await DB.prepare(
    "UPDATE broadcasts SET status='sending' WHERE id=? AND status='draft' AND created_at >= datetime('now','-30 minutes')"
  ).bind(id).run();
  if (!claim || !claim.meta || claim.meta.changes < 1) {
    await answerCb(cbId, 'Already sent, cancelled or expired');
    return;
  }
  const aud = broadcastAudienceSql(kind === 'buyers' ? 'buyers' : 'all');
  const q = await DB.prepare(
    `INSERT OR IGNORE INTO broadcast_queue (broadcast_id, uid) SELECT ?, uid FROM (${aud.sql})`
  ).bind(id, ...aud.args).run();
  const total = q && q.meta ? q.meta.changes : 0;
  await DB.prepare('UPDATE broadcasts SET total=? WHERE id=?').bind(total, id).run();
  await answerCb(cbId, 'Sending…');
  await editText(chatId, messageId,
    `📣 <b>Sending to ${total} ${kind === 'buyers' ? 'buyer(s)' : 'people'}…</b>\n<i>Large lists go out in batches, about 40 a minute. You will get a report when it is done.</i>`);
  log('info', 'broadcast_started', { id, total });
  await processBroadcast(BCAST_BATCH_TAP);
}

async function cancelBroadcast(chatId, messageId, cbId, id) {
  const r = await DB.prepare("UPDATE broadcasts SET status='cancelled' WHERE id=? AND status='draft'").bind(id).run();
  await answerCb(cbId, r && r.meta && r.meta.changes ? 'Cancelled' : 'Already sent or cancelled');
  if (r && r.meta && r.meta.changes) {
    await editText(chatId, messageId, '✖ <b>Broadcast cancelled</b> — nothing was sent.');
  }
}

// Sends one batch of the oldest running broadcast. Kept to a fixed, small
// number of D1 queries plus one Telegram call per recipient, so it fits the
// free plan's 50 subrequests / 50 D1 queries per invocation.
const BCAST_BATCH_TAP = 20;   // inside the admin's confirm tap
const BCAST_BATCH_CRON = 40;  // each every-minute cron run
async function processBroadcast(limit) {
  const b = await DB.prepare("SELECT * FROM broadcasts WHERE status='sending' ORDER BY id LIMIT 1").first();
  if (!b) return 0;
  // A run that crashed mid-batch leaves rows in 'sending': retry them later.
  await DB.prepare(
    "UPDATE broadcast_queue SET status='queued', claimed_at=NULL " +
    "WHERE broadcast_id=? AND status='sending' AND claimed_at < datetime('now','-10 minutes')"
  ).bind(b.id).run();
  const { results } = await DB.prepare(
    `UPDATE broadcast_queue SET status='sending', claimed_at=datetime('now')
     WHERE broadcast_id=? AND uid IN (
       SELECT uid FROM broadcast_queue WHERE broadcast_id=? AND status='queued' ORDER BY uid LIMIT ?)
     RETURNING uid`
  ).bind(b.id, b.id, limit).all();
  const ok = [];
  const bad = [];
  for (const r of results || []) {
    const res = await sendText(r.uid, b.text);
    (res && res.ok ? ok : bad).push(r.uid);
    await sleep(40); // ~25 msg/s, under Telegram's 30/s bulk limit
  }
  const mark = async (list, st) => {
    if (!list.length) return;
    await DB.prepare(
      `UPDATE broadcast_queue SET status='${st}' WHERE broadcast_id=? AND uid IN (${list.map(() => '?').join(',')})`
    ).bind(b.id, ...list).run();
  };
  await mark(ok, 'sent');
  await mark(bad, 'failed');
  if (ok.length || bad.length) {
    await DB.prepare('UPDATE broadcasts SET sent=sent+?, failed=failed+? WHERE id=?')
      .bind(ok.length, bad.length, b.id).run();
  }
  const left = await DB.prepare(
    "SELECT COUNT(*) AS n FROM broadcast_queue WHERE broadcast_id=? AND status IN ('queued','sending')"
  ).bind(b.id).first();
  if (!left || left.n === 0) {
    const fin = await DB.prepare(
      "UPDATE broadcasts SET status='done', finished_at=datetime('now') WHERE id=? AND status='sending' " +
      'RETURNING sent, failed, total, admin_chat'
    ).bind(b.id).all();
    const f = fin && fin.results && fin.results[0];
    if (f) {
      await sendText(f.admin_chat,
        `📣 Broadcast delivered to <b>${f.sent}</b> of <b>${f.total}</b> customer(s).` +
        (f.failed ? `\n<i>${f.failed} could not be reached (they blocked the bot or never opened it).</i>` : ''));
      log('info', 'broadcast_sent', { id: b.id, recipients: f.total, delivered: f.sent, failed: f.failed });
    }
  }
  return ok.length + bad.length;
}

// ── revoke / unrevoke a sold license ────────────────────────────────────────
async function setCustomerRevoked(machineId, revoke) {
  const mid = String(machineId || '').toLowerCase();
  let cust = null;
  if (isCodePlaceholder(mid)) {
    // A phone order: its activation code, or the computer it was used on.
    const code = placeholderCode(mid);
    let ac = null;
    try { ac = await DB.prepare('SELECT redeemed_mid FROM activation_codes WHERE code=?').bind(code).first(); } catch (e) {}
    if (!ac) return { ok: false, error: 'activation code not issued yet' };
    if (ac.redeemed_mid) return setCustomerRevoked(ac.redeemed_mid, revoke);
    await DB.prepare('UPDATE activation_codes SET revoked=? WHERE code=?').bind(revoke ? 1 : 0, code).run();
    cust = { key: code };
  } else {
    if (!isValidMid(mid)) return { ok: false, error: 'invalid mid' };
    cust = await DB.prepare('SELECT key FROM customers WHERE machine_id=?').bind(mid).first();
    if (!cust) return { ok: false, error: 'customer not found' };
    await DB.prepare('UPDATE customers SET revoked=? WHERE machine_id=?').bind(revoke ? 1 : 0, mid).run();
  }
  // A revoked sale (fraud, refund) no longer counts as revenue; restoring it does.
  await DB.prepare('UPDATE sales SET status=? WHERE machine_id=?').bind(revoke ? 'revoked' : 'sold', mid).run();
  // A refunded / revoked friend's sale cancels the referrer's unpaid reward.
  try {
    await DB.prepare(revoke
      ? "UPDATE referral_rewards SET status='cancelled' WHERE friend_mid=? AND status='earned'"
      : "UPDATE referral_rewards SET status='earned' WHERE friend_mid=? AND status='cancelled'").bind(mid).run();
  } catch (e) { /* referral tables not migrated yet */ }
  // Keep order/admin views consistent with the authoritative customer flag.
  // Pending/rejected orders are never silently turned into sales by a MID-wide
  // revoke; only an already-issued approval changes state.
  await DB.prepare(
    revoke
      ? "UPDATE orders SET status='revoked' WHERE machine_id=? AND status='approved'"
      : "UPDATE orders SET status='approved' WHERE machine_id=? AND status='revoked'"
  ).bind(mid).run();
  const canonical = canonicalLicenseKey(cust.key);
  const cacheKey = 'val:' + mid + ':' + canonical;
  let cacheDeleted = await kvDel(cacheKey);
  if (String(cust.key).toLowerCase() !== canonical) {
    cacheDeleted = (await kvDel('val:' + mid + ':' + String(cust.key))) && cacheDeleted;
  }
  // Validation also checks D1 on a positive cache hit, so a failed KV delete
  // cannot leave a revoked key usable.
  return { ok: true, mid, key: cust.key, cacheDeleted };
}

async function revokeMid(chatId, mid, revoke) {
  const result = await setCustomerRevoked(mid, revoke);
  if (!result.ok) {
    await sendText(chatId, `⚠️ Cannot ${revoke ? 'revoke' : 'restore'} <code>${String(mid).toLowerCase()}</code>: ${result.error}.`);
    return result;
  }
  const word = revoke ? '⛔' : '✅';
  await sendText(chatId, `${word} License for Machine ID <code>${result.mid}</code> ${revoke ? 'revoked' : 'restored'}.`);
  if (!result.cacheDeleted) log('warn', 'revocation_cache_delete_failed', { mid: result.mid });
  log('info', revoke ? 'mid_revoke' : 'mid_restore', { machine_id: result.mid });
  return result;
}

// The plan of an approved order, changed: a new key with the end date of that
// plan counted from the approval (key_issued_at), the order and the sale say
// that plan and its price (the sales numbers are right), the buyer is told in
// the bot. Their panel takes the new key on its next check (validate: an
// authentic key of THIS computer replaced by another one returns the new key).
// A referred order keeps its link when its plan is changed: the price and the
// reward of the new plan. null = not referred.
async function setPlanTerms(o, plan) {
  if (!o.referrer_uid) return null;
  const main = { discount: 200, reward: 300, price: PRICE_ETB - 200 };
  try {
    if (isPartnerKey(o.referrer_uid)) {
      const p = await partnerByCode(String(o.referrer_uid).slice('partner:'.length));
      if (p) { const t = await partnerTerms(p); main.discount = t.discount; main.reward = t.reward; }
    } else {
      const g = refTerms(await getSettings()); main.discount = g.discount; main.reward = g.reward;
    }
  } catch (e) { /* the normal terms */ }
  main.price = PRICE_ETB - main.discount;
  return planOffer(main, plan);
}
async function saveSetPlanTerms(o, plan) {
  const t = await setPlanTerms(o, plan);
  if (!t) return;
  try {
    await DB.prepare('UPDATE orders SET discount_etb=?, reward_etb=? WHERE id=?').bind(t.discount, t.reward, o.id).run();
    // a reward already paid out is never rewritten
    await DB.prepare("UPDATE referral_rewards SET amount_etb=? WHERE order_id=? AND status='earned'").bind(t.reward, o.id).run();
  } catch (e) { log('warn', 'setplan_terms_failed', { orderId: o.id, err: String((e && e.message) || e) }); }
}
async function setOrderPlan(chatId, adminUid, orderId, plan) {
  if (!(await requireUnlock(adminUid, chatId, null, 'Change a plan'))) return false;
  const o = await DB.prepare('SELECT * FROM orders WHERE id=?').bind(orderId).first();
  if (!o) { await sendText(chatId, `⚠️ Order <b>#${orderId}</b> not found.`); return false; }
  if (o.status !== 'approved') { await sendText(chatId, `⚠️ Order <b>#${orderId}</b> is ${esc(o.status)} — only an approved order. (Before approving, choose the plan in the bot or use /setexpiry.)`); return false; }
  const days = PLANS[plan] ? PLANS[plan].days : MAIN_DAYS;
  const terms = await setPlanTerms(o, plan);
  const price = terms ? terms.price : PLANS[plan] ? PLANS[plan].etb : PRICE_ETB;
  // the approval day in Ethiopian time (key_issued_at is UTC), like planExpiry
  const iss = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(String(o.key_issued_at || '')) ? new Date(String(o.key_issued_at).replace(' ', 'T').slice(0, 19) + 'Z') : null;
  const eat = iss && !isNaN(iss.getTime()) ? new Date(iss.getTime() + 3 * 3600 * 1000) : null;
  const at = eat ? eat.toISOString().slice(0, 10) : null;
  const start = eat ? new Date(Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate())) : todayEatDate();
  const expiry = ymd(new Date(start.getTime() + days * 86400000));
  if (expiry <= ymd(todayEatDate())) { await sendText(chatId, `⚠️ ${planLabel(plan)} from the approval (${at || 'today'}) would already be over — not changed.`); return false; }
  // owner 2026-12-07: a phone order (activation code) paid for 1 month but sent
  // as the year - the code is not used yet, so the CODE gets the new end date
  if (isCodePlaceholder(o.machine_id)) return setCodePlan(chatId, adminUid, o, plan, expiry, price);
  const mid = String(o.machine_id || '').toLowerCase();
  const c = await DB.prepare('SELECT key, expiry, revoked FROM customers WHERE machine_id=?').bind(mid).first();
  if (!c || c.revoked) { await sendText(chatId, `⚠️ No active license for <code>${esc(mid)}</code>.`); return false; }
  if (!(await licenseServicesReady())) { await sendText(chatId, '⚠️ License signing is not ready (secrets missing?) — nothing changed.'); return false; }
  const key = await keyFor(mid, expiry);
  await DB.prepare('UPDATE customers SET key=?, expiry=? WHERE machine_id=?').bind(key, expiry, mid).run();
  await DB.prepare('UPDATE orders SET plan=?, expiry=?, amount_etb=? WHERE id=?').bind(plan, expiry, price, orderId).run();
  await saveSetPlanTerms(o, plan);
  try { await DB.prepare('UPDATE sales SET plan=?, amount_etb=? WHERE order_id=?').bind(plan, price, orderId).run(); } catch (e) {}
  try { await kvDel('val:' + mid + ':' + canonicalLicenseKey(c.key)); } catch (e) {}
  // the key it replaced may still be in the panel: validate hands it the new one
  try { await kvPut('swap:' + mid, canonicalLicenseKey(c.key), 400 * 86400); } catch (e) {}
  await audit(adminUid, 'setplan', `#${orderId} ${mid} ${plan} ${expiry}`);
  log('info', 'order_setplan', { orderId, mid, plan, expiry });
  let told = false;
  if (o.chat_id) {
    try {
      const r = await sendText(o.chat_id,
        `🔄 <b>ፈቃድዎ ወደ ${PLANS[plan] ? PLANS[plan].am : '1 ዓመት'} ተቀይሯል</b> — እስከ <b>${lastDay(expiry)}</b> ይሰራል።\n` +
        `<i>Your license is now ${PLANS[plan] ? PLANS[plan].en : '1 year'} — it works until ${lastDay(expiry)}.</i>\n\n` +
        'ፓነሉ አዲሱን ቁልፍ በራሱ ይወስዳል — ምንም ማድረግ አያስፈልግም።\n<i>Your panel takes the new key by itself — nothing to do.</i>\n\n' +
        `<code>${esc(key)}</code>`);
      told = !!(r && r.ok);
    } catch (e) {}
  }
  await sendText(chatId,
    `✅ Order <b>#${orderId}</b> → <b>${planLabel(plan)}</b> · ETB ${money(price)} · until <b>${lastDay(expiry)}</b>\n` +
    `<code>${esc(mid)}</code> · new key:\n<code>${esc(key)}</code>\n` +
    (told ? '📨 The buyer was told in the bot.' : '⚠️ Could not message the buyer — send them the key above.') +
    '\n<i>Their panel picks up the new key on its next check.</i>');
  return true;
}

// /setplan for an approved phone order whose activation code is not used yet:
// the code, the order and the sale get the new plan; the buyer keeps the same
// code and gets the new end date when they type it in the panel. (A used code
// has moved the order to that computer, so /setplan takes the normal path.)
async function setCodePlan(chatId, adminUid, o, plan, expiry, price) {
  const orderId = o.id;
  const code = placeholderCode(o.machine_id);
  let ac = null;
  try { ac = await DB.prepare('SELECT * FROM activation_codes WHERE code=?').bind(code).first(); } catch (e) {}
  if (!ac) { await sendText(chatId, `⚠️ Order <b>#${orderId}</b>: its activation code was not issued — nothing changed.`); return false; }
  if (ac.revoked) { await sendText(chatId, `⚠️ Order <b>#${orderId}</b>: the activation code <code>${esc(code)}</code> is revoked — /unrevoke ${orderId} first.`); return false; }
  const r = await DB.prepare('UPDATE activation_codes SET expiry=? WHERE code=? AND redeemed_mid IS NULL')
    .bind(expiry, code).run();
  if (!r || !r.meta || r.meta.changes < 1) {
    // used a moment ago: the order now carries that computer
    await sendText(chatId, `⚠️ The code <code>${esc(code)}</code> was just used — send <code>/setplan ${orderId} ${plan}</code> again.`);
    return false;
  }
  await DB.prepare('UPDATE orders SET plan=?, expiry=?, amount_etb=? WHERE id=?').bind(plan, expiry, price, orderId).run();
  await saveSetPlanTerms(o, plan);
  try { await DB.prepare('UPDATE sales SET plan=?, amount_etb=? WHERE order_id=?').bind(plan, price, orderId).run(); } catch (e) {}
  await audit(adminUid, 'setplan', `#${orderId} ${code} ${plan} ${expiry}`);
  log('info', 'order_setplan', { orderId, code, plan, expiry });
  let told = false;
  if (o.chat_id) {
    try {
      const m = await sendText(o.chat_id,
        `🔄 <b>ፈቃድዎ ወደ ${PLANS[plan] ? PLANS[plan].am : '1 ዓመት'} ተቀይሯል</b> — እስከ <b>${lastDay(expiry)}</b> ይሰራል።\n` +
        `<i>Your license is now ${PLANS[plan] ? PLANS[plan].en : '1 year'} — it works until ${lastDay(expiry)}.</i>\n\n` +
        'ያው የማስነሻ ኮድ ይሠራል — በፓነሉ ላይ ያስገቡት።\n<i>Use the same activation code in the panel.</i>\n\n' +
        `<code>${esc(code)}</code>`);
      told = !!(m && m.ok);
    } catch (e) {}
  }
  await sendText(chatId,
    `✅ Order <b>#${orderId}</b> → <b>${planLabel(plan)}</b> · ETB ${money(price)} · until <b>${lastDay(expiry)}</b>\n` +
    `📱 activation code <code>${esc(code)}</code> (not used yet) now gives this end date.\n` +
    (told ? '📨 The buyer was told in the bot.' : '⚠️ Could not message the buyer — tell them the code still works, until ' + lastDay(expiry) + '.'));
  return true;
}

async function revokeOrder(chatId, orderId, revoke) {
  const o = await DB.prepare('SELECT machine_id, chat_id, status_msg_id FROM orders WHERE id=?').bind(orderId).first();
  if (!o) { await sendText(chatId, `⚠️ Order <b>#${orderId}</b> not found.`); return; }
  const result = await setCustomerRevoked(o.machine_id, revoke);
  if (!result.ok) {
    await sendText(chatId, `⚠️ No customer row for order <b>#${orderId}</b>.`);
    return;
  }
  if (!result.cacheDeleted) log('warn', 'revocation_cache_delete_failed', { orderId, machine_id: o.machine_id });

  const targetStatus = revoke ? 'revoked' : 'approved';
  await DB.prepare('UPDATE orders SET status=? WHERE id=?').bind(targetStatus, orderId).run();
  if (o.chat_id) {
    const msg = revoke
      ? '⚠️ <b>ፈቃድዎ ተሰርዟል።</b> ለእገዛ @AmharicCaptionPro ን በቴሌግራም ያግኙ።\n<i>Your license was revoked. Contact @AmharicCaptionPro on Telegram for help.</i>'
      : '✅ <b>ፈቃድዎ ተመልሷል።</b>\n<i>Your license has been restored.</i>';
    if (o.status_msg_id) {
      try { await editText(o.chat_id, o.status_msg_id, msg); } catch (e) {}
    } else {
      await sendText(o.chat_id, msg);
    }
  }
  const word = revoke ? '⛔' : '✅';
  await sendText(chatId, `${word} Order <b>#${orderId}</b> → ${targetStatus}.`);
  log('info', 'order_revoke', { orderId, machine_id: o.machine_id, revoke });
}

// ── support: find a customer, move a license, give a free key ──────────────
// Ethiopian time (UTC+3, no daylight saving) for everything the owner reads.
function eatTs(ts) {
  const d = new Date(String(ts || '').replace(' ', 'T') + 'Z');
  if (isNaN(d.getTime())) return shortTs(ts);
  return new Date(d.getTime() + 3 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
}

async function moveCount(uid, mid) {
  try {
    const r = await DB.prepare(
      "SELECT COUNT(*) AS n FROM admin_audit WHERE action='move' AND (detail LIKE ? OR detail LIKE ?)"
    ).bind('%uid:' + (uid || '-') + '%', '%' + mid + '%').first();
    return r ? r.n : 0;
  } catch (e) { return 0; }
}

async function adminFind(chatId, mid) {
  const c = await DB.prepare('SELECT * FROM customers WHERE machine_id=?').bind(mid).first();
  const o = await DB.prepare(
    'SELECT * FROM orders WHERE machine_id=? ORDER BY id DESC LIMIT 1').bind(mid).first();
  const t = await DB.prepare('SELECT used, max_free FROM trials WHERE machine_id=?').bind(mid).first();
  let moved = null;
  try {
    moved = await DB.prepare(
      "SELECT ts, detail FROM admin_audit WHERE action='move' AND detail LIKE ? ORDER BY id DESC LIMIT 1"
    ).bind(mid + ' -> %').first();
  } catch (e) { /* 0020 not applied */ }
  if (!c && !o && !t) {
    await sendText(chatId,
      `🔍 Nothing found for <code>${mid}</code>.\n\n` +
      'They may have typed it wrong, or never opened the panel on this machine.',
      [[{ text: '🎁 Give a free key (1 year) to this computer', callback_data: `admin:gift:${mid}` }],
       [{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
    return;
  }
  const lines = [`🔍 <b>Machine</b> <code>${mid}</code>`, ''];
  if (c) {
    const kind = c.status === 'gift' ? ' · 🎁 free key' : '';
    lines.push(
      `🔑 <b>Licensed</b>${c.revoked ? ' — <b>REVOKED</b> 🚫' : ' ✅'}${kind}`,
      `Key: <code>${esc(c.key)}</code>`,
      `Expiry: ${c.expiry === '00000000' ? 'perpetual' : esc(c.expiry)}`,
      `Buyer: ${esc(c.name || 'unknown')}${c.uid ? ' · Telegram id ' + esc(c.uid) : ''}`,
      '', await activationLine(mid));
    if (moved) {
      const to = String(moved.detail).split(' -> ')[1] || '';
      lines.push('', `🔁 Moved to <code>${esc(to.split(' ')[0])}</code> on ${eatTs(moved.ts)}`);
    }
    const n = await moveCount(c.uid, mid);
    if (n) lines.push(`🔁 This buyer's license was moved ${n} time(s).`);
  } else {
    lines.push('🔑 <b>No license</b> on this machine.');
  }
  if (t) lines.push('', `🎁 Trial: ${t.used}/${t.max_free} used`);
  if (o) lines.push('', `🧾 Last order <b>#${o.id}</b> · ${o.status} · ${eatTs(o.created_at)}`);
  const kb = [];
  if (c && !c.revoked) kb.push([{ text: '🔁 Move to a new computer', callback_data: `admin:move:${mid}` }]);
  if (o) kb.push([{ text: `🧾 Open order #${o.id}`, callback_data: `admin:detail:${o.id}` }]);
  if (c && o) {
    kb.push([c.revoked
      ? { text: '♻ Restore key', callback_data: `admin:unrevoke:${o.id}` }
      : { text: '🚫 Revoke key', callback_data: `admin:revoke:${o.id}` }]);
  } else if (c) {
    kb.push([{ text: c.revoked ? '♻ Restore key' : '🚫 Revoke key', callback_data: `admin:${c.revoked ? 'unrevoke' : 'revoke'}-mid:${mid}` }]);
  }
  if (!c) kb.push([{ text: '🎁 Give a free key (1 year) to this computer', callback_data: `admin:gift:${mid}` }]);
  kb.push([{ text: '🛠 Admin', callback_data: 'admin:panel' }]);
  await sendText(chatId, lines.join('\n'), kb);
}

// Was the key ever accepted on this computer? Every server-confirmed
// /api/validate (panel or SRT maker) stamps key_activations, kept 30 days.
async function activationLine(mid) {
  let a = null;
  try {
    a = await DB.prepare(
      'SELECT SUM(n) AS n, MIN(first_seen) AS first, MAX(last_seen) AS last, COUNT(DISTINCT ip) AS places FROM key_activations WHERE mid=?'
    ).bind(mid).first();
  } catch (e) { /* 0006 not applied */ }
  if (!a || !a.n) return '⏳ <b>Not activated yet</b> — the key was never entered on this computer (last 30 days).';
  return `✅ <b>Activated</b> — first ${eatTs(a.first)}, last check ${eatTs(a.last)} (Ethiopia time)\n` +
    `   ${a.n} check(s) from ${a.places} internet connection(s)`;
}

// /active MACHINE-ID | XXXX-XXXX — the short answer to "did it work for them?"
async function adminActive(chatId, arg) {
  const raw = String(arg || '').trim();
  let mid = raw.toLowerCase();
  // A dash, or letters a Machine ID never has, means an activation code.
  const code = (raw.includes('-') || !isValidMid(mid)) ? normActivationCode(raw) : null;
  if (code) {
    let ac = null;
    try { ac = await DB.prepare('SELECT * FROM activation_codes WHERE code=?').bind(code).first(); } catch (e) { /* 0019 */ }
    if (!ac) { await sendText(chatId, `🔍 No activation code <code>${code}</code>.`); return; }
    const ord = ac.order_id ? await DB.prepare('SELECT id, username FROM orders WHERE id=?').bind(ac.order_id).first() : null;
    const who = ord ? `order <b>#${ord.id}</b>${ord.username ? ' · @' + esc(ord.username) : ''}` : 'no order';
    if (!ac.redeemed_mid) {
      await sendText(chatId,
        `📱 Code <code>${code}</code> · ${who}\n\n` +
        (ac.revoked ? '🚫 <b>Revoked</b>.' :
          '⏳ <b>Not used yet</b> — not typed into any panel or SRT maker.\n' +
          '<i>CapCut / DaVinci buyers need version 1.8.13 or newer to paste it.</i>'),
        [[{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
      return;
    }
    mid = ac.redeemed_mid;
    await sendText(chatId,
      `📱 Code <code>${code}</code> · ${who}\nUsed on <code>${esc(mid)}</code> · ${eatTs(ac.redeemed_at)}\n\n` +
      await activationLine(mid),
      [[{ text: '🔍 Open this computer', callback_data: `admin:find:${mid}` }], [{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
    return;
  }
  if (!isValidMid(mid)) {
    await sendText(chatId, '⚠️ Send a Machine ID (8 or 16 letters/numbers) or an activation code like <code>TKSL-4EYX</code>.');
    return;
  }
  const c = await DB.prepare('SELECT revoked, name FROM customers WHERE machine_id=?').bind(mid).first();
  const lic = !c ? '🔑 <b>No license</b> on this computer (free trial only).'
    : c.revoked ? '🔑 License <b>REVOKED</b> 🚫'
      : `🔑 Licensed ✅ · ${esc(c.name || 'unknown')}`;
  await sendText(chatId, `🖥 <code>${mid}</code>\n${lic}\n` + (c ? await activationLine(mid) : ''),
    [[{ text: '🔍 Open this computer', callback_data: `admin:find:${mid}` }], [{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
}

// Changed computer / reinstalled Windows: the buyer's license follows them.
// The old computer's key is revoked, a key for the new Machine ID is minted
// with the same expiry, and the sale, order and referral records move along
// (revenue is unchanged — it is still one sale). The buyer gets the new key.
async function moveLicense(chatId, adminUid, oldMid, newMid) {
  oldMid = String(oldMid || '').trim().toLowerCase();
  newMid = String(newMid || '').trim().toLowerCase();
  if (!isValidMid(oldMid) || !isValidMid(newMid)) {
    await sendText(chatId, '⚠️ Both Machine IDs must be 8 or 16 letters/numbers.');
    return false;
  }
  if (oldMid === newMid) {
    await sendText(chatId, '⚠️ That is the same computer — nothing to move. If the key does not work there, check /find.');
    return false;
  }
  if (!(await requireUnlock(adminUid, chatId, null, 'Move a license'))) return false;
  const c = await DB.prepare('SELECT * FROM customers WHERE machine_id=?').bind(oldMid).first();
  if (!c) {
    await sendText(chatId, `⚠️ No license on <code>${oldMid}</code>. /find it first — maybe the buyer sent the new ID instead of the old one.`);
    return false;
  }
  if (c.revoked) {
    await sendText(chatId, `⚠️ The license on <code>${oldMid}</code> is revoked. Restore it first if the buyer should keep it.`);
    return false;
  }
  const have = await DB.prepare('SELECT revoked, name FROM customers WHERE machine_id=?').bind(newMid).first();
  if (have && !have.revoked) {
    await sendText(chatId, `⚠️ <code>${newMid}</code> already has its own license (${esc(have.name || 'unknown')}). Nothing moved.`);
    return false;
  }
  if (!(await licenseServicesReady())) {
    await sendText(chatId, '⚠️ License signing is not ready (secrets missing?) — nothing was changed.');
    return false;
  }
  const expiry = c.expiry || '00000000';
  const key = await keyFor(newMid, expiry);
  await DB.prepare(`INSERT INTO customers (machine_id, name, expiry, key, status, uid)
    VALUES (?,?,?,?,?,?) ON CONFLICT(machine_id) DO UPDATE SET
      key=excluded.key, name=excluded.name, expiry=excluded.expiry, status=excluded.status, uid=excluded.uid, revoked=0`)
    .bind(newMid, c.name || '', expiry, key, c.status || 'sold', c.uid || '').run();
  await DB.prepare('UPDATE customers SET revoked=1 WHERE machine_id=?').bind(oldMid).run();
  await DB.prepare('UPDATE sales SET machine_id=? WHERE machine_id=?').bind(newMid, oldMid).run();
  await DB.prepare('UPDATE orders SET machine_id=? WHERE machine_id=?').bind(newMid, oldMid).run();
  try { await DB.prepare('UPDATE referral_rewards SET friend_mid=? WHERE friend_mid=?').bind(newMid, oldMid).run(); } catch (e) {}
  const canonical = canonicalLicenseKey(c.key);
  await kvDel('val:' + oldMid + ':' + canonical);
  if (String(c.key).toLowerCase() !== canonical) await kvDel('val:' + oldMid + ':' + String(c.key));
  await audit(adminUid, 'move', `${oldMid} -> ${newMid} uid:${c.uid || '-'}`);
  log('info', 'license_moved', { from: oldMid, to: newMid });
  let told = false;
  if (c.uid) {
    const r = await sendText(c.uid,
      '🔁 <b>ፈቃድዎ ወደ አዲሱ ኮምፒውተር ተዛውሯል!</b>\n<i>Your license has moved to your new computer.</i>\n\n' +
      `<code>${esc(key)}</code>\n\n` +
      '<b>①</b> ቁልፉን ይንኩት — ይቀዳል · <i>tap the key to copy it</i>\n' +
      '<b>②</b> በአዲሱ ኮምፒውተር ፓነሉን ይክፈቱ፣ <b>«የፈቃድ ቁልፍ»</b> ላይ ይለጥፉ · <i>on the new computer, paste it into “License key”</i>\n' +
      '<b>③</b> <b>«አግብር»</b> ይጫኑ · <i>press Activate</i>\n\n' +
      '<i>የቀድሞው ኮምፒውተር ቁልፍ ከእንግዲህ አይሰራም። The old computer\'s key no longer works.</i>');
    told = !!(r && r.ok);
  }
  const n = await moveCount(c.uid, newMid);
  await sendText(chatId,
    `✅ <b>License moved</b>\n<code>${oldMid}</code> → <code>${newMid}</code>\n\n` +
    `New key: <code>${esc(key)}</code>\n` +
    (told ? '📨 The buyer got the new key in the bot.' : '⚠️ Could not message the buyer — copy the key above and send it to them.') +
    (n > 2 ? `\n\n⚠️ This license has now been moved <b>${n}</b> times — if that seems a lot, it may be being shared.` : ''),
    [[{ text: '🔍 Open the new computer', callback_data: `admin:find:${newMid}` }],
     [{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
  return true;
}

// A free license (partner, tester, reviewer, a friend helping with videos).
// Status 'gift': never counted as a sale or as revenue; revocable like any key.
// Yearly (2026-11-27, owner: creators get a free year for a video): a gift is
// 1 year like the plan sold; /givekey-forever keeps the old forever key for
// testers. An ended gift can be given again (the next year).
async function giveKey(chatId, adminUid, mid, name, forever = false) {
  mid = String(mid || '').trim().toLowerCase();
  if (!isValidMid(mid)) {
    await sendText(chatId, '⚠️ A Machine ID is 8 or 16 letters/numbers — they copy it from the bottom of the panel.');
    return false;
  }
  if (!(await requireUnlock(adminUid, chatId, null, 'Give a free key'))) return false;
  const have = await DB.prepare('SELECT key, revoked, status, expiry FROM customers WHERE machine_id=?').bind(mid).first();
  const ended = have && isTimedLicense(have) && String(have.expiry) <= ymd(todayEatDate());
  if (have && !have.revoked && !ended) {
    await sendText(chatId, `ℹ️ <code>${mid}</code> already has a license (${esc(have.status)}` +
      (isTimedLicense(have) ? `, until ${lastDay(have.expiry)}` : '') + `):\n<code>${esc(have.key)}</code>`);
    return false;
  }
  if (!(await licenseServicesReady())) {
    await sendText(chatId, '⚠️ License signing is not ready (secrets missing?) — no key was made.');
    return false;
  }
  const expiry = forever ? '00000000' : planExpiry(MAIN_DAYS, null);
  const key = await keyFor(mid, expiry);
  const who = String(name || '').trim().slice(0, 60) || 'free key';
  await DB.prepare(`INSERT INTO customers (machine_id, name, expiry, key, status, uid)
    VALUES (?,?,?,?,'gift','') ON CONFLICT(machine_id) DO UPDATE SET
      key=excluded.key, name=excluded.name, expiry=excluded.expiry, status='gift', uid='', revoked=0`)
    .bind(mid, who, expiry, key).run();
  await audit(adminUid, 'givekey', `${mid} ${who} ${forever ? 'forever' : expiry}`);
  log('info', 'gift_key', { mid, forever });
  await sendText(chatId,
    `🎁 <b>Free key for ${esc(who)}</b> · <code>${mid}</code>\n` +
    (forever ? '♾ Forever\n\n' : `📅 1 year — works until <b>${lastDay(expiry)}</b>\n\n`) +
    `<code>${esc(key)}</code>\n\n` +
    'Tap the key to copy it and send it to them: panel → «የፈቃድ ቁልፍ» → paste → «አግብር».\n' +
    '<i>Not counted as a sale. Revoke any time from /find.</i>',
    [[{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
  return true;
}

async function adminHelp(chatId) {
  await sendText(chatId,
    '📖 <b>Admin commands</b>\n\n' +
    '<b>Customers</b>\n' +
    '<code>/find MACHINE-ID</code> — everything about a computer, with buttons\n' +
    '<code>/move OLD-ID NEW-ID</code> — new computer / reinstalled Windows\n' +
    '<code>/givekey MACHINE-ID name</code> — free key for 1 year (not a sale)\n' +
    '<code>/givekey-forever MACHINE-ID name</code> — free key with no end (testers)\n' +
    '<code>/active MACHINE-ID</code> or <code>/active CODE</code> — did the customer activate?\n' +
    '<code>/funnel</code> or <code>/funnel 30</code> — what happens in the program before people buy\n' +
    '<code>/revoke-mid ID</code> · <code>/unrevoke-mid ID</code> — kill / restore a key\n' +
    '<code>/revoke ORDER</code> · <code>/unrevoke ORDER</code> — same, by order number\n' +
    '<code>/setexpiry ORDER YYYYMMDD</code> — time-limited key (before approving)\n' +
    '<code>/setplan ORDER m1</code> — change an APPROVED order to 1 month (m3, y1); a phone order too, before its code is used\n\n' +
    '<b>Partners</b>\n' +
    '<code>/partner CODE name</code> — new partner · <code>/partners</code> — list\n' +
    '<code>/partnerterms CODE reward discount</code> — their amounts\n' +
    '<code>/partnerinfo CODE</code> · <code>/pmsg CODE text</code>\n\n' +
    '<b>Group</b>\n' +
    '<code>/post</code> — post a banner, video or text in the group, with Try free / Ask us buttons (preview first)\n' +
    '<code>/topics</code> — the support group\'s forum topics, and which ones the bot has seen\n\n' +
    '<b>Security</b>\n' +
    '<code>/unlock PIN</code> · <code>/lock</code> · <code>/audit</code>\n\n' +
    '<i>Buyers see the normal /help — you get this one because you are the admin.</i>',
    [[{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
}

// ── anti-piracy: which COMPUTERS use a key ───────────────────────────────────
// A key only validates against the machine_id embedded in it, so sharing
// means copying the license + machine record to another PC. That PC sends a
// different computer fingerprint (`hf`: sha256 of username|home|platform, 8
// hex) — whatever the network. Source IPs are NOT a share signal here:
// Ethio Telecom gives one computer a new address all the time, and the old
// 3-IP rule refused the owner's own key and two customers (2026-10-07).
//   SHARE_ALERT_HOSTS (2) computers in 30 days -> one admin alert per key/day
//   SHARE_HOSTS (3) computers in 30 days + AMH_BLOCK_SHARED=1 -> refused
// Clients that send no fingerprint (panels before 1.10.1) are never refused.
// IPs are still stamped in key_activations, for support only (/find).
function validHostFp(hf) {
  return typeof hf === 'string' && /^[0-9a-f]{8}$/.test(hf);
}

// Free captions this computer (fingerprint) has used under ANY Machine ID
// (0026). 0 when the table is not migrated yet — never blocks the money path.
async function hostTrialUsed(hf) {
  try {
    const r = await DB.prepare('SELECT used FROM trial_hosts WHERE hf = ?').bind(hf).first();
    return r ? r.used : 0;
  } catch (e) { return 0; }
}

async function recordKeyActivation(key, mid, ip, hf) {
  try {
    await DB.prepare(
      `INSERT INTO key_activations (key, ip, mid) VALUES (?, ?, ?)
       ON CONFLICT(key, ip) DO UPDATE SET
         n = n + 1, mid = excluded.mid, last_seen = datetime('now')`
    ).bind(key, ip, mid).run();
    if (!validHostFp(hf)) return true;
    await DB.prepare(
      `INSERT INTO key_hosts (key, hf, mid) VALUES (?, ?, ?)
       ON CONFLICT(key, hf) DO UPDATE SET
         n = n + 1, mid = excluded.mid, last_seen = datetime('now')`
    ).bind(key, hf, mid).run();
    const row = await DB.prepare(
      "SELECT COUNT(*) AS n FROM key_hosts WHERE key = ? AND last_seen >= datetime('now', '-30 days')"
    ).bind(key).first();
    const hosts = row ? row.n : 1;
    if (hosts >= SHARE_ALERT_HOSTS) {
      log('warn', 'key_shared_hosts', { key: key.slice(0, 12) + '…', mid, hosts });
      await alertKeySpread(key, mid, ip, hosts);
    }
    if (BLOCK_SHARED && hosts >= SHARE_HOSTS) {
      // Only a computer this key has NOT been used on before is refused; the
      // first ones (the buyer's) keep working.
      // (insertion order: first_seen only has 1-second precision)
      const older = await DB.prepare(
        "SELECT COUNT(*) AS n FROM key_hosts WHERE key = ? AND last_seen >= datetime('now', '-30 days') " +
        "AND rowid < (SELECT rowid FROM key_hosts WHERE key = ? AND hf = ?)"
      ).bind(key, key, hf).first();
      if ((older ? older.n : 0) >= SHARE_HOSTS - 1) return false;
    }
  } catch (e) {
    // Telemetry must never break the money path.
    log('error', 'key_activation_record_failed', { err: String((e && e.message) || e) });
  }
  return true;
}

async function alertKeySpread(key, mid, ip, hosts) {
  const seen = await kvGet('alert:keyspread:' + key);
  if (seen) return;
  await kvPut('alert:keyspread:' + key, '1', 86400);
  const text =
    '🚨 <b>License on more than one computer</b>\n\n' +
    `Machine <code>${mid}</code>: its key was used on <b>${hosts}</b> different computers in 30 days.\n\n` +
    'One buyer who reinstalled Windows or made a new user account shows 2. Three or more usually means the license files were copied to friends. ' +
    `Check with /find ${mid}` + (BLOCK_SHARED ? '' : ' (nothing is blocked: AMH_BLOCK_SHARED is off).');
  for (const adm of adminUids()) { await sendText(adm, text); await sleep(90); }
}

// ── anti-trial-abuse: fresh-machine flood per IP ─────────────────────────────
// /api/trial/use referencing a mid never seen in D1 trials is "fresh" — the
// classic clearing-localStorage reset. Cap fresh mids per IP per 24h
// (AMH_FRESH_MID_DAY, default 5).
async function recordFreshTrialUse(ip, mid) {
  const existing = await DB.prepare('SELECT 1 FROM trials WHERE machine_id = ?').bind(mid).first();
  if (existing) return 0;
  // Per-IP daily counter in SQL — atomic increment (a KV read-then-write
  // could double count under eventual consistency).
  const bucket = 'fresh:' + new Date().toISOString().slice(0, 10);
  await DB.prepare(
    `INSERT INTO ip_counters (ip, bucket, n) VALUES (?, ?, 1)
     ON CONFLICT(ip, bucket) DO UPDATE SET n = n + 1, updated_at = datetime('now')`
  ).bind(ip, bucket).run();
  const row = await DB.prepare('SELECT n FROM ip_counters WHERE ip = ? AND bucket = ?').bind(ip, bucket).first();
  const n = row ? row.n : 1;
  if (n > FRESH_MID_LIMIT && !(await kvGet('alert:fresh:' + ip + ':' + bucket))) {
    await kvPut('alert:fresh:' + ip + ':' + bucket, '1', 86400);
    log('warn', 'trial_fresh_flood', { ip, fresh: n });
  }
  return n;
}

async function adminDetail(chatId, messageId, cbId, orderId) {
  const o = await DB.prepare('SELECT * FROM orders WHERE id=?').bind(orderId).first();
  if (!o) { await answerCb(cbId, 'Order not found'); return; }
  const cap =
    `🧾 <b>Order #${o.id} · ${o.status.toUpperCase()}</b>\n\n` +
    `${orderSummary(o)}\n` +
    `UID: <code>${o.uid}</code>\n` +
    (isCodePlaceholder(o.machine_id) ? `${esc(midLabel(o.machine_id))}\n` : `Machine ID: <code>${esc(o.machine_id)}</code>\n`) +
    `Amount: ${o.amount_etb ? `ETB ${money(o.amount_etb)}` : esc(PRICE)}` +
    (o.referrer_uid ? ` (👥 referred · discount ${money(o.discount_etb || 0)} · reward ${money(o.reward_etb || 0)})` : '') + '\n' +
    `Expiry: ${o.expiry === '00000000' ? 'perpetual' : esc(o.expiry)}\n` +
    `Received: ${shortTs(o.created_at)}` +
    (o.proof_flag ? `\n\n${esc(o.proof_flag)}` : '');
  // A decided order used to offer NO actions at all — so an order approved to
  // the wrong person, or declined by mistake, could not be corrected through
  // the interface. revokeOrder() already existed and was reachable only by
  // typing "/revoke 42" from memory; it is a button now.
  let actions;
  if (o.status === 'pending') {
    actions = [
      { text: '✅ Approve', callback_data: `approve:${o.id}` },
      { text: '❌ Decline', callback_data: `reject:${o.id}` },
    ];
  } else if (o.status === 'approved') {
    // Kills the key on the next panel check (revokeOrder busts the KV cache).
    actions = [];
    if (o.delivery_status === 'pending' || o.delivery_status === 'failed' || o.delivery_status === 'sending') {
      actions.push({ text: '📨 Retry key delivery', callback_data: `admin:retry-delivery:${o.id}` });
    }
    actions.push({ text: '🚫 Revoke key', callback_data: `admin:revoke:${o.id}` });
  } else if (o.status === 'revoked') {
    actions = [{ text: '♻ Restore key', callback_data: `admin:unrevoke:${o.id}` }];
  } else if (o.status === 'rejected') {
    // Declined by mistake, or the buyer sorted out whatever was wrong — approve
    // without making them resubmit everything.
    actions = [{ text: '✅ Approve anyway', callback_data: `approve:${o.id}` }];
  } else {
    actions = [];
  }
  const kb = [
    ...(actions.length ? [actions] : []),
    [{ text: '🧾 History', callback_data: 'admin:history' },
     { text: '🛠 Admin', callback_data: 'admin:panel' }],
  ];
  await answerCb(cbId, '');
  if (o.photo_key) await sendPhoto(chatId, o.photo_key, cap, kb);
  else await sendText(chatId, cap, kb);
}

const HISTORY_PAGE = 8;

// History is browsable, not a dead list. It used to print 25 orders as plain
// text with no button on any of them, "+N more" for the rest, and a footer
// telling the admin to "tap any order in the queue" — but the queue only holds
// PENDING orders, so anything already decided was unreachable through the
// interface at all.
async function adminHistory(chatId, messageId, cbId, offset = 0) {
  await pruneOld();
  const totalRow = await DB.prepare(
    "SELECT COUNT(*) AS n FROM orders WHERE created_at >= datetime('now','-30 days')").first();
  const total = totalRow ? totalRow.n : 0;
  if (!total) {
    await editText(chatId, messageId,
      '🧾 <b>No orders in the last 30 days.</b>',
      [[{ text: '🛠 Admin', callback_data: 'admin:panel' }]]);
    return;
  }

  const sums = await DB.prepare(
    "SELECT COALESCE(SUM(status='approved'),0) AS ap, " +
    "COALESCE(SUM(status='rejected'),0) AS rj, " +
    "COALESCE(SUM(status='pending'),0) AS pd, " +
    "COALESCE(SUM(status='revoked'),0) AS rv, " +
    "COALESCE(SUM(CASE WHEN status='approved' THEN (CASE WHEN amount_etb > 0 THEN amount_etb ELSE ? END) ELSE 0 END),0) AS revenue " +
    "FROM orders WHERE created_at >= datetime('now','-30 days')"
  ).bind(PRICE_ETB).first();
  const revenue = sums.revenue || 0;

  const { results } = await DB.prepare(
    "SELECT * FROM orders WHERE created_at >= datetime('now','-30 days') " +
    "ORDER BY id DESC LIMIT ? OFFSET ?").bind(HISTORY_PAGE, offset).all();

  const statusEmoji = { approved: '✅', rejected: '❌', pending: '📥', revoked: '🚫' };
  const lines = results.map((o) =>
    `${statusEmoji[o.status] || '·'} <b>#${o.id}</b> · ${o.username ? '@' + esc(o.username) : 'anon'} · ` +
    `${isCodePlaceholder(o.machine_id) ? '📱' : `<code>${esc(o.machine_id)}</code>`} · ETB ${money(o.amount_etb || PRICE_ETB)} · ${shortTs(o.created_at)}`
  ).join('\n');

  const from = offset + 1;
  const to = offset + results.length;
  const text =
    '🧾 <b>History · last 30 days</b>\n\n' +
    `✅ ${sums.ap} approved · ❌ ${sums.rj} declined · 📥 ${sums.pd} pending` +
    `${sums.rv ? ` · 🚫 ${sums.rv} revoked` : ''}\n` +
    `💵 Revenue: <b>ETB ${money(revenue)}</b>\n\n` +
    `${lines}\n\n` +
    `Showing <b>${from}–${to}</b> of <b>${total}</b> · tap an order below to open it.`;

  // One button per order — this is the part that was missing.
  const kb = results.map((o) => ([{
    text: `${statusEmoji[o.status] || '·'} #${o.id} · ${isCodePlaceholder(o.machine_id) ? '📱 phone order' : o.machine_id}`,
    callback_data: `admin:detail:${o.id}`,
  }]));
  const nav = [];
  if (offset > 0) nav.push({ text: '◀ Newer', callback_data: 'admin:histp:' + Math.max(0, offset - HISTORY_PAGE) });
  if (to < total) nav.push({ text: 'Older ▶', callback_data: 'admin:histp:' + (offset + HISTORY_PAGE) });
  if (nav.length) kb.push(nav);
  kb.push([
    { text: '📥 Requests', callback_data: 'admin:queue' },
    { text: '🛠 Admin', callback_data: 'admin:panel' },
  ]);

  if (cbId) await answerCb(cbId, `${total} in 30 days`);
  if (messageId) await editText(chatId, messageId, text, kb);
  else await sendText(chatId, text, kb);
}


async function adminSales(chatId, messageId) {
  // Money comes from the permanent sales ledger, so it is really all-time.
  const all = await DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(amount_etb), 0) AS etb FROM sales WHERE status='sold'").first();
  const revoked = await DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE status='revoked'").first();
  const months = (await DB.prepare(
    "SELECT strftime('%Y-%m', sold_at) AS m, COUNT(*) AS n, SUM(amount_etb) AS etb " +
    "FROM sales WHERE status='sold' GROUP BY m ORDER BY m DESC LIMIT 6").all()).results || [];
  const counts = {};
  const events = ['proof_start', 'mid_sent', 'screenshot_sent', 'order_confirmed', 'approved', 'rejected'];
  for (const ev of events) {
    const r = await DB.prepare('SELECT COUNT(DISTINCT uid) AS n FROM funnel WHERE event=?').bind(ev).first();
    counts[ev] = r ? r.n : 0;
  }
  const pct = (a, b) => (a ? Math.round(100 * b / a) + '%' : '–');
  const started = counts.proof_start;
  let refLine = '';
  try {
    const rr = await DB.prepare(
      "SELECT COALESCE(SUM(CASE WHEN status='paid' THEN amount_etb ELSE 0 END),0) AS paid, " +
      "COALESCE(SUM(CASE WHEN status='earned' THEN amount_etb ELSE 0 END),0) AS owed, " +
      "COALESCE(SUM(CASE WHEN status IN ('earned','paid') THEN 1 ELSE 0 END),0) AS n FROM referral_rewards").first();
    if (rr && rr.n) refLine = `\n🎁 Referral sales: ${rr.n} · rewards paid ETB ${money(rr.paid)} · owed ETB ${money(rr.owed)}`;
  } catch (e) { /* referral tables not migrated yet */ }
  const monthLines = months.length
    ? months.map((r) => `   ${r.m}: ${r.n} · ETB ${money(r.etb || 0)}`).join('\n')
    : '   (no sales yet)';
  const text =
    '📈 <b>Sales &amp; Funnel</b>\n\n' +
    `💵 <b>All time:</b> ${all ? all.n : 0} sale(s) = <b>ETB ${money(all ? all.etb : 0)}</b>` +
    `${revoked && revoked.n ? `\n🚫 Revoked / refunded: ${revoked.n}` : ''}${refLine}\n\n` +
    '<b>By month:</b>\n' + monthLines + '\n\n' +
    '<b>Funnel — last 30 days:</b>\n' +
    `🟦 Started: ${started}\n` +
    `🟩 Machine ID: ${counts.mid_sent} (${pct(started, counts.mid_sent)} of started)\n` +
    `🟨 Screenshot: ${counts.screenshot_sent} (${pct(counts.mid_sent, counts.screenshot_sent)} of mid)\n` +
    `🟧 Confirmed: ${counts.order_confirmed} (${pct(counts.screenshot_sent, counts.order_confirmed)} of screenshot)\n` +
    `🟥 Approved: ${counts.approved} (${pct(counts.order_confirmed, counts.approved)} of confirmed)\n\n` +
    '<i>The biggest drop-off step = your sales opportunity.</i>';
  const kb = [
    [{ text: '📄 Sales list', callback_data: 'admin:sales-export' }],
    [{ text: '🧭 In the program (before buying)', callback_data: 'admin:usage:7' }],
    [{ text: '🛠 Admin', callback_data: 'admin:panel' }],
  ];
  if (messageId) await editText(chatId, messageId, text, kb);
  else await sendText(chatId, text, kb);
}

// ── 🧭 In the program: what happens before anyone buys ─────────────────────
// Anonymous daily counts the panel / desktop app send (/api/event, migration
// 0025): each step at most once per computer per day, no Machine ID or IP.
// Only Ethiopia is shown by default — GitHub's test Macs open the product
// abroad on every release check.
const EVENT_NAMES = new Set([
  'open', 'model_needed', 'model_dl_start', 'model_dl_ok', 'model_dl_fail',
  'run_click', 'blocked_model', 'blocked_trial', 'blocked_runtime', 'run_ok', 'placed',
  'buy_click', 'buy_again', 'buy_close', 'activate_ok', 'activate_fail', 'trial_link',
  // 1.94.44: Renew pressed in the panel (a timed license about to end / ended)
  'renew_click',
  // 1.77: the free-minutes step, by reason, and the first minutes on the computer
  // 1.78: a computer's first time ever; a finished run (not a reopened project)
  'first_open', 'cap_new',
  // 1.80: one-tap update
  'update_start', 'update_ok', 'update_fail', 'update_auto',
  // 1.94.80: WHY an update / the model download failed (a fixed bucket, no text)
  'upfail_net', 'upfail_ssl', 'upfail_checksum', 'upfail_disk', 'upfail_locked', 'upfail_denied', 'upfail_start', 'upfail_other', 'upfail_runtime', 'upfail_nopkg', 'upfail_sig',
  'mdlfail_net', 'mdlfail_ssl', 'mdlfail_checksum', 'mdlfail_disk', 'mdlfail_locked', 'mdlfail_denied', 'mdlfail_start', 'mdlfail_other',
  'model_dl_pause', 'model_dl_reopen', 'model_dl_slow',
  // 1.81: the model download offered the full program in Telegram
  'model_tg',
  'trial_starter', 'trial_more', 'gate_none', 'gate_used', 'gate_expired', 'gate_pending', 'gate_offline', 'gate_blocked',
  'err_av_blocked', 'err_too_short', 'err_no_speech', 'err_no_clips', 'err_no_clip', 'err_no_media',
  'err_media_unreadable', 'err_no_audio', 'err_disk_full', 'err_engine', 'err_runtime', 'err_license', 'err_other',
  'err_memory', 'err_engine_hang', 'err_clock', 'err_id_unsaved', 'report_sent', 'feedback_sent',
  'err_host_empty', 'err_host_timeout',
  // the editor a Studio user says they use (1.38)
  'editor_capcut', 'editor_davinci', 'editor_premiere', 'editor_other',
]);
const ERROR_LABELS = {
  err_no_clip: 'no clip selected', err_no_clips: 'no clips in range', err_no_media: 'item has no media file',
  err_media_unreadable: 'media file unreadable', err_no_audio: 'clip has no sound', err_no_speech: 'no speech found', err_too_short: 'clip too short',
  err_engine: 'engine stopped', err_runtime: 'runtime missing', err_av_blocked: 'antivirus / Windows blocked',
  err_memory: 'out of memory', err_engine_hang: 'engine stopped responding', err_clock: 'computer clock wrong',
  err_id_unsaved: 'ID file blocked (a license would not stay)',
  err_disk_full: 'disk full', err_license: 'no license / free captions used up', err_other: 'other',
  err_host_empty: 'Premiere / After Effects did not answer', err_host_timeout: 'Premiere / After Effects took too long',
};

async function usageCounts(days, cc) {
  // Ethiopia = the address (ET) or Ethiopian time behind a VPN (E3, 1.78)
  const where = "day >= date('now', ?) " + (cc ? "AND cc IN ('ET', 'E3')" : "AND cc NOT IN ('ET', 'E3')");
  const binds = ['-' + (days - 1) + ' days'];
  const { results } = await DB.prepare(
    `SELECT e, host, cc, SUM(n) AS n FROM events_daily WHERE ${where} GROUP BY e, host, cc`).bind(...binds).all();
  const by = {}, hosts = {};
  let vpn = 0;
  for (const r of results || []) {
    by[r.e] = (by[r.e] || 0) + r.n;
    if (r.e === 'open') hosts[r.host] = (hosts[r.host] || 0) + r.n;
    if (r.e === 'open' && r.cc === 'E3') vpn += r.n;
  }
  return { by, hosts, vpn };
}

async function adminUsage(chatId, messageId, days = 7) {
  days = days === 30 ? 30 : 7;
  let et, other;
  try {
    et = await usageCounts(days, 'ET');
    other = await usageCounts(days, null);
  } catch (e) {
    await sendText(chatId, 'ℹ️ No program steps yet — run <code>npm run migrate</code> (0025) and update the panel to 1.10.2+.');
    return;
  }
  const c = (k) => et.by[k] || 0;
  const pct = (a, b) => (a ? Math.round(100 * b / a) + '%' : '–');
  const errs = Object.keys(ERROR_LABELS)
    .filter((k) => c(k))
    .sort((a, b) => c(b) - c(a))
    .map((k) => `   • ${ERROR_LABELS[k]}: ${c(k)}`);
  const hostLine = Object.keys(et.hosts).length
    ? ' (' + Object.entries(et.hosts).map(([h, n]) => ({ PPRO: 'Premiere', AEFT: 'After Effects', APP: 'CapCut/DaVinci app' }[h] || h) + ' ' + n).join(' · ') + ')'
    : '';
  const otherOpen = other.by.open || 0;
  // 1.82: how many of those who pressed Buy in the program got to the bot
  // (the program's Buy link carries m_<Machine ID>; counted per person, all countries)
  let reachedBot = null, reachedQr = 0;
  try {
    const rb = await DB.prepare("SELECT COUNT(DISTINCT uid) AS n FROM funnel WHERE event = 'panel_buy' AND ts > datetime('now', ?)")
      .bind('-' + days + ' days').first();
    reachedBot = rb ? rb.n : 0;
    const rq = await DB.prepare("SELECT COUNT(DISTINCT uid) AS n FROM funnel WHERE event = 'panel_buy_qr' AND ts > datetime('now', ?)")
      .bind('-' + days + ' days').first();
    reachedQr = rq ? rq.n : 0;
  } catch (e) { /* older table: leave it out */ }
  const gates = [['gate_none', 'none yet'], ['gate_used', 'used up'], ['gate_expired', 'week ended'],
    ['gate_pending', 'waiting for OK'], ['gate_offline', 'no internet'], ['gate_blocked', 'blocked']]
    .filter(([k]) => c(k)).map(([k, n]) => n + ' ' + c(k));
  // 1.94.80: the reasons behind failed updates / model downloads
  const WHY = [['net', 'internet'], ['ssl', 'certificate/clock'], ['checksum', 'broken file'], ['disk', 'disk full'],
    ['locked', 'file in use'], ['denied', 'no permission'], ['runtime', 'needs full installer'], ['nopkg', 'no package'],
    ['sig', 'bad signature'], ['start', 'could not start'], ['other', 'other']];
  const why = (pre) => WHY.filter(([k]) => c(pre + k)).map(([k, n]) => n + ' ' + c(pre + k));
  const upWhy = why('upfail_');
  const mdWhy = why('mdlfail_');
  const mdStop = [['model_dl_pause', 'paused'], ['model_dl_reopen', 'closed mid-download'], ['model_dl_slow', 'slow (>20 min)']]
    .filter(([k]) => c(k)).map(([k, n]) => n + ' ' + c(k));
  const eds = [['editor_capcut', 'CapCut'], ['editor_davinci', 'DaVinci'], ['editor_premiere', 'Premiere'], ['editor_other', 'other']]
    .filter(([k]) => c(k)).map(([k, n]) => n + ' ' + c(k));
  const text =
    `🧭 <b>In the program — last ${days} days</b> · Ethiopia\n` +
    '<i>Each computer counts once per day per step.</i>\n\n' +
    `💻 Opened: <b>${c('open')}</b>${hostLine}\n` +
    (et.vpn ? `   <i>incl. ${et.vpn} on a VPN (Ethiopian time, address abroad)</i>\n` : '') +
    (c('first_open') ? `🆕 New computers (first time ever): <b>${c('first_open')}</b>\n` : '') +
    (eds.length ? `🎬 Their editor: ${eds.join(' · ')}\n` : '') +
    (c('model_needed')
      ? `📦 Needed the model download: ${c('model_needed')}\n` +
        `   ├ started: ${c('model_dl_start')}\n` +
        `   ├ ✅ finished: ${c('model_dl_ok')}\n` +
        `   └ ❌ failed: ${c('model_dl_fail')}\n` +
        (mdWhy.length ? `      why: ${mdWhy.join(' · ')}\n` : '') +
        (mdStop.length ? `   ⏸ ${mdStop.join(' · ')}\n` : '') +
        (c('model_tg') ? `   → 📥 took the full program from Telegram instead: ${c('model_tg')}\n` : '')
      : '') +
    `▶️ Pressed “Make captions”: <b>${c('run_click')}</b> (${pct(c('open'), c('run_click'))} of opened)\n` +
    ((c('blocked_model') + c('blocked_trial') + c('blocked_runtime'))
      ? `⛔ Stopped before starting: no model ${c('blocked_model')} · free minutes ${c('blocked_trial')} · runtime ${c('blocked_runtime')}\n`
      : '') +
    (gates.length ? `   └ free minutes, why: ${gates.join(' · ')}\n` : '') +
    (c('trial_starter') ? `🖥 Got the first minutes without Telegram: <b>${c('trial_starter')}</b>` +
      (c('trial_more') ? ` · then pressed “more in Telegram”: ${c('trial_more')}` : '') + '\n' : '') +
    (errs.length ? '❌ Errors:\n' + errs.join('\n') + '\n' : '') +
    (c('cap_new')
      ? `✅ New captions made: <b>${c('cap_new')}</b> (${pct(c('run_click'), c('cap_new'))} of pressed)\n` +
        `📂 Caption editor opened (new + old projects): ${c('run_ok')}\n`
      : `✅ Captions made: <b>${c('run_ok')}</b> (${pct(c('run_click'), c('run_ok'))} of pressed)\n`) +
    `🎬 Placed / saved: ${c('placed')}\n` +
    `🎁 Pressed “Try free”: ${c('trial_link')}\n` +
    (c('update_start') ? `🔄 One-tap updates: ${c('update_start')} · ✅ ${c('update_ok')} · ❌ ${c('update_fail')}\n` +
      (upWhy.length ? `   └ why: ${upWhy.join(' · ')}\n` : '') : '') +
    (c('report_sent') ? `📨 Problem reports sent: ${c('report_sent')}\n` : '') +
    (c('feedback_sent') ? `💡 Feedback sent: ${c('feedback_sent')}\n` : '') +
    `💳 Pressed Buy: ${c('buy_click')}` + (reachedBot !== null ? ` → reached the bot: <b>${reachedBot}</b>` +
      (reachedQr ? ` (📱 by phone: ${reachedQr})` : '') : '') +
    ` · 🔑 Activated: ${c('activate_ok')}` +
    (c('buy_again') || c('buy_close')
      ? `\n   └ 💻 "Telegram did not open — open again": ${c('buy_again')} · closed without going on: ${c('buy_close')}` : '') +
    (c('activate_fail') ? ` · activation failed: ${c('activate_fail')}` : '') +
    (c('renew_click') ? `\n🔁 Pressed Renew (timed license ending / ended): ${c('renew_click')}` : '') + '\n\n' +
    `<i>Outside Ethiopia (mostly our test machines): opened ${otherOpen}.</i>`;
  const kb = [
    [{ text: days === 7 ? '📅 Last 30 days' : '📅 Last 7 days', callback_data: 'admin:usage:' + (days === 7 ? 30 : 7) }],
    [{ text: '📈 Sales & funnel', callback_data: 'admin:sales' }, { text: '🛠 Admin', callback_data: 'admin:panel' }],
  ];
  if (messageId) await editText(chatId, messageId, text, kb);
  else await sendText(chatId, text, kb);
}

// Before 1.10.7: computers that used the 2 free captions but never got a
// license. Newest activity first; when the same Machine ID also opened Pay /
// ordered in the bot, the Telegram account is linked.
const TRIALS_PAGE = 10;
async function adminTrialsOld(chatId, messageId, offset = 0) {
  const notLicensed = 't.used > 0 AND lower(t.machine_id) NOT IN (SELECT lower(machine_id) FROM customers)';
  const tot = await DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN t.used >= t.max_free THEN 1 ELSE 0 END), 0) AS done ` +
    `FROM trials t WHERE ${notLicensed}`).first();
  const total = tot ? tot.n : 0;
  const { results } = await DB.prepare(
    'SELECT t.machine_id AS mid, t.used, t.max_free, t.created_at, ' +
    '(SELECT MAX(used_at) FROM trial_uses u WHERE u.machine_id = t.machine_id) AS last_at, ' +
    'COALESCE((SELECT uid FROM orders o WHERE lower(o.machine_id) = lower(t.machine_id) ORDER BY o.id DESC LIMIT 1), ' +
    '         (SELECT uid FROM fsm f WHERE lower(f.mid) = lower(t.machine_id) LIMIT 1)) AS uid, ' +
    '(SELECT status FROM orders o WHERE lower(o.machine_id) = lower(t.machine_id) ORDER BY o.id DESC LIMIT 1) AS ostatus ' +
    `FROM trials t WHERE ${notLicensed} ` +
    'ORDER BY COALESCE((SELECT MAX(used_at) FROM trial_uses u WHERE u.machine_id = t.machine_id), t.created_at) DESC ' +
    'LIMIT ? OFFSET ?').bind(TRIALS_PAGE, offset).all();
  const rows = results || [];
  const linked = rows.filter((r) => r.uid).length;
  const lines = rows.map((r, i) => {
    const who = r.uid
      ? `\n   👤 <a href="tg://user?id=${esc(r.uid)}">Telegram ${esc(r.uid)}</a>` +
        (r.ostatus ? ` · order ${esc(r.ostatus)}` : ' · opened Pay')
      : '';
    return `${offset + i + 1}. <code>${esc(r.mid)}</code> · ${r.used}/${r.max_free} free · ${eatTs(r.last_at || r.created_at)}${who}`;
  });
  const text =
    '📜 <b>Before 1.10.7 — 2 free captions, not licensed</b>\n\n' +
    `💻 Tried the free captions: <b>${total}</b> computer(s)\n` +
    `   ├ Used both free captions: ${tot ? tot.done : 0}\n` +
    `   └ Still have a free caption left: ${total - (tot ? tot.done : 0)}\n\n` +
    (lines.length ? lines.join('\n') : '<i>No one yet — trial users show up here after their first free caption.</i>') +
    (linked ? '\n\n<i>👤 = also opened the bot; tap to message them.</i>' : '') +
    '\n<i>Times are Ethiopian time. Machine IDs without 👤 never opened the bot.</i>';
  const kb = [];
  if (offset + TRIALS_PAGE < total) kb.push([{ text: '⬇ Load more', callback_data: `admin:trialsold:${offset + TRIALS_PAGE}` }]);
  kb.push([{ text: '🎁 Free minutes (now)', callback_data: 'admin:trials' }, { text: '🛠 Admin', callback_data: 'admin:panel' }]);
  if (messageId && !offset) await editText(chatId, messageId, text, kb);
  else await sendText(chatId, text, kb);
}

// ── free minutes via Telegram (1.10.7) ──────────────────────────────────────
// The free trial is N free minutes of audio (owner setting, default 20), given
// by this bot to a Telegram account: the panel asks /api/trial/request for a
// one-time link t_<nonce>, the person opens it here, and that computer gets the
// minutes — one trial per Telegram account and one per computer. Every free
// caption is charged in seconds (/api/trial/use with "seconds"); the engine's
// ticket carries the seconds it may transcribe. Automatic, except when many
// requests come from one internet address in a day or many new trials arrive
// in one hour: then the owner gets an Approve / Refuse card.
const TRIAL_FLOOD_HOUR = 15;
const TRIAL_REFUNDS = 2;
function trialTerms(s) {
  const n = parseInt(s.trial_free_minutes, 10);
  const d = parseInt(s.trial_days, 10);
  const minutes = Number.isFinite(n) ? Math.min(Math.max(n, 1), 600) : 20;
  const st = parseInt(s.trial_starter_minutes, 10);
  return { on: s.trial_enabled !== '0', minutes,
           days: Number.isFinite(d) ? Math.min(Math.max(d, 1), 365) : 7,
           starter: Math.min(Number.isFinite(st) ? Math.max(st, 0) : TRIAL_STARTER_DEFAULT, minutes) };
}
// 1.77: the first video without Telegram. 51 of 137 people who pressed
// "Make captions" in 30 days were stopped by the free-minutes step (Telegram
// first) and only 39 pressed it. Now a new computer gets the first few
// minutes right in the program (one per computer fingerprint, the same
// address and hourly limits); Telegram adds the rest of the free minutes.
// Such a grant has uid 'pc:<mid>' until START in the bot links the account.
const TRIAL_STARTER_DEFAULT = 5;
const isPcUid = (u) => typeof u === 'string' && u.startsWith('pc:');
const trialWho = (g) => (isPcUid(g.uid) ? '🖥 ' + String(g.machine_id).slice(0, 8) + ' (no Telegram yet)' : (g.name || g.uid));
// Free minutes are valid for a limited time (1.10.20, default 7 days): a
// reason to try now, not "someday". expires_at is UTC "YYYY-MM-DD HH:MM:SS".
const sqlNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const trialExpired = (g) => !!(g && g.expires_at && g.expires_at <= sqlNow());
const eatDay = (s) => new Date(Date.parse(String(s).replace(' ', 'T') + 'Z') + 3 * 3600 * 1000).toISOString().slice(0, 10);
const fmtMin = (secs) => {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};
async function trialGrant(mid) {
  try { return await DB.prepare('SELECT * FROM trial_grants WHERE machine_id = ?').bind(mid).first(); }
  catch (e) { return null; }
}
// 1.77: the first minutes on this computer, without Telegram. Only for a
// panel that sends its computer fingerprint, never twice for one computer,
// and not while many new trials arrive in one hour.
async function giveStarterGrant(mid, hf) {
  const terms = trialTerms(await getSettings());
  if (!terms.on || terms.starter <= 0) return false;
  const byHost = await DB.prepare('SELECT 1 AS x FROM trial_grants WHERE hf = ?').bind(hf).first();
  if (byHost) return false;
  const hour = await DB.prepare(
    "SELECT COUNT(*) AS n FROM trial_grants WHERE created_at > datetime('now', '-1 hour')").first();
  if (hour && hour.n >= TRIAL_FLOOD_HOUR) return false;
  try {
    await DB.prepare(
      'INSERT INTO trial_grants (machine_id, uid, name, hf, seconds_total, status, expires_at) ' +
      "VALUES (?, ?, '', ?, ?, 'active', datetime('now', ?))"
    ).bind(mid, 'pc:' + mid, hf, terms.starter * 60, '+' + terms.days + ' days').run();
  } catch (e) { return false; }
  return true;
}

// What the panel shows (GET /api/trial?v=2, POST /api/trial/request).
async function adoptHostGrant(mid, hf) {
  try {
    const old = await DB.prepare('SELECT machine_id FROM trial_grants WHERE hf = ? ORDER BY created_at DESC LIMIT 1').bind(hf).first();
    if (!old || old.machine_id === mid) return false;
    const lic = await DB.prepare('SELECT revoked FROM customers WHERE machine_id = ?').bind(old.machine_id).first();
    if (lic && !lic.revoked) return false;
    const r = await DB.prepare("UPDATE trial_grants SET machine_id = ?, updated_at = datetime('now') WHERE machine_id = ?").bind(mid, old.machine_id).run();
    if (r && r.meta && r.meta.changes > 0) { log('info', 'trial_grant_moved', { from: old.machine_id, to: mid }); return true; }
  } catch (e) { log('error', 'trial_grant_move_failed', { err: String((e && e.message) || e) }); }
  return false;
}
async function trialMinutesState(mid, hf) {
  const terms = trialTerms(await getSettings());
  const lic = await DB.prepare('SELECT revoked FROM customers WHERE machine_id = ?').bind(mid).first();
  if (lic && !lic.revoked) return { mode: 'minutes', status: 'licensed', minutes: terms.minutes };
  let g = await trialGrant(mid);
  // 2026-11 (owner screenshots): free minutes belong to the COMPUTER. A
  // reinstall (a new Machine ID) on a computer that already had them saw
  // "🎁 Get your free minutes", and the bot refused it by the fingerprint —
  // 9 taps, and the 4:30 it still had were lost (6 computers in 3 days, some
  // with most of their minutes unused). The new ID takes the computer's grant
  // over (seconds used and the week kept); START in the bot tops it up as before.
  if (!g && hf && (await adoptHostGrant(mid, hf))) g = await trialGrant(mid);
  // 1.77.1: starter_minutes = what a new computer gets without Telegram (the
  // panel says "press Make captions" instead of "Telegram first").
  if (!g) return { mode: 'minutes', status: terms.on ? 'none' : 'off', minutes: terms.minutes, seconds_total: 0, seconds_left: 0, starter_minutes: terms.on ? terms.starter : 0 };
  const expired = g.status === 'active' && trialExpired(g);
  return {
    mode: 'minutes', status: expired ? 'expired' : g.status, minutes: terms.minutes,
    seconds_total: g.seconds_total, seconds_left: expired ? 0 : Math.max(0, g.seconds_total - g.seconds_used),
    expires: g.expires_at ? eatDay(g.expires_at) : undefined,
    starter: isPcUid(g.uid) ? true : undefined,
  };
}
function verAtLeast(v, min) {
  const a = String(v).split('.').map(Number);
  const b = String(min).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
}
// Panels before 1.10.7 count two free captions of ANY length with no Telegram
// account behind them. They keep working only until 1.10.7 is the published
// release — then everyone can update to the free minutes. (Owner override:
// setting trial_legacy = 1 keeps them, 0 stops them now.)
async function legacyTrialsOpen() {
  const s = await getSettings();
  if (s.trial_legacy === '1') return true;
  if (s.trial_legacy === '0') return false;
  const rel = await latestRelease();
  return !(rel && verAtLeast(rel.version, '1.10.7'));
}
const trialBuyKb = () => [
  [{ text: '💳 ይግዙ · Buy', callback_data: 'menu:pay' }],
  [{ text: '💬 ድጋፍ · Support', url: SUPPORT_URL }],
];
function trialReadyText(minutes, until) {
  const valid = until
    ? `📅 እስከ <b>${until}</b> ድረስ ይጠቀሙባቸው።\n<i>Use them by <b>${until}</b>.</i>\n\n`
    : '';
  return `✅ <b>${minutes} ደቂቃ ነጻ ሙከራ ተዘጋጅቷል!</b>\n` +
    'ወደ ፕሮግራሙ ይመለሱ — በራሱ ይዘመናል — ከዚያ ካፕሽን ይፍጠሩ።\n' +
    `<i>${minutes} free minutes are ready! Go back to the program — it updates by itself — and make your captions.</i>\n\n` +
    valid +
    '💡 በማንኛውም ቪዲዮ ይጠቀሙባቸው፤ ደቂቃዎቹ ሲያልቁ ቀሪው ፈቃድ ይፈልጋል።\n' +
    '<i>Use them on any videos; when they run out, the rest needs a license.</i>';
}
const TRIAL_COMPUTER_USED =
  '🖥 <b>ይህ ኮምፒውተር ነጻ ደቂቃዎቹን አስቀድሞ ተቀብሏል።</b>\n' +
  '<i>This computer already had its free minutes.</i>\n\n' +
  'ውጤቱ ከወደዱት ፈቃዱ አንድ ጊዜ ብቻ ይከፈላል።\n<i>If you liked the result, the license is a one-time payment.</i>';
function trialStatusText(g) {
  const left = Math.max(0, g.seconds_total - g.seconds_used);
  if (g.status === 'pending') return '⏳ <b>ጥያቄዎ እየተረጋገጠ ነው።</b>\n<i>Your request is being checked — we will tell you here.</i>';
  if (g.status === 'blocked' || g.status === 'refused') {
    return '⛔ <b>ለዚህ ኮምፒውተር ነጻ ደቂቃዎች አልተሰጡም።</b>\n<i>Free minutes are not available for this computer.</i>';
  }
  if (left <= 0) return '🎬 <b>ነጻ ደቂቃዎችዎን ተጠቅመዋል።</b>\n<i>You have used your free minutes.</i>';
  if (trialExpired(g)) return '⌛ <b>የነጻ ሙከራ ጊዜዎ አብቅቷል።</b>\n<i>Your free trial time has ended.</i>';
  return `🎁 <b>ቀሪ ነጻ ደቂቃዎች፦ ${fmtMin(left)}</b>\n<i>Free minutes left: ${fmtMin(left)} — go back to the program and make your captions.</i>`;
}

// /start t_<nonce> — the panel's "free minutes" button.
async function startTrialGrant(uid, chatId, nonce, who) {
  let req = null;
  try {
    req = await DB.prepare(
      "SELECT * FROM trial_requests WHERE nonce = ? AND created_at > datetime('now', '-1 day')").bind(nonce).first();
  } catch (e) { log('error', 'trial_tables_missing', { err: String((e && e.message) || e) }); }
  if (!req) {
    await sendText(chatId,
      '⌛ <b>ይህ ሊንክ ጊዜው አልፏል።</b> በፕሮግራሙ ውስጥ የነጻ ደቂቃዎች ቁልፉን እንደገና ይጫኑ።\n' +
      '<i>This link has expired — press the free-minutes button in the program again.</i>');
    return;
  }
  const mid = req.machine_id;
  const terms = trialTerms(await getSettings());
  const lic = await DB.prepare('SELECT revoked FROM customers WHERE machine_id = ?').bind(mid).first();
  if (lic && !lic.revoked) {
    await sendText(chatId, '🔑 <b>ይህ ኮምፒውተር ፈቃድ አለው</b> — ነጻ ደቂቃ አያስፈልገውም።\n<i>This computer is already licensed — no free minutes needed.</i>');
    return;
  }
  const mine = await trialGrant(mid);
  if (mine && isPcUid(mine.uid)) { await upgradeStarterGrant(uid, chatId, mine, who, terms); return; }
  if (mine) {
    if (String(mine.uid) === String(uid)) {
      const used = mine.status === 'active' && mine.seconds_used >= mine.seconds_total;
      await sendText(chatId, trialStatusText(mine), used ? trialBuyKb() : null);
    } else {
      await sendText(chatId, TRIAL_COMPUTER_USED, trialBuyKb());
    }
    return;
  }
  if (!terms.on) {
    await sendText(chatId,
      '⏸ <b>ነጻ ሙከራ ለጊዜው ቆሟል።</b>\n<i>Free trials are paused for now — message us, or buy a license.</i>', trialBuyKb());
    return;
  }
  const byUser = await DB.prepare('SELECT machine_id FROM trial_grants WHERE uid = ?').bind(String(uid)).first();
  if (byUser) {
    await sendText(chatId,
      '👤 <b>ይህ የቴሌግራም መለያ ነጻ ደቂቃዎቹን አስቀድሞ ተቀብሏል</b> (በሌላ ኮምፒውተር)።\n' +
      '<i>This Telegram account already had its free minutes (on another computer).</i>', trialBuyKb());
    return;
  }
  if (req.hf) {
    const byHost = await DB.prepare('SELECT 1 AS x FROM trial_grants WHERE hf = ?').bind(req.hf).first();
    if (byHost) { await sendText(chatId, TRIAL_COMPUTER_USED, trialBuyKb()); return; }
  }
  const hour = await DB.prepare(
    "SELECT COUNT(*) AS n FROM trial_grants WHERE created_at > datetime('now', '-1 hour')").first();
  const why = req.flagged ? 'many free-minute requests from one internet address today'
    : (hour && hour.n >= TRIAL_FLOOD_HOUR ? `${hour.n} new trials in the last hour` : '');
  try {
    await DB.prepare(
      'INSERT INTO trial_grants (machine_id, uid, name, hf, seconds_total, status, expires_at) ' +
      "VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? = 'active' THEN datetime('now', ?) ELSE NULL END)"
    ).bind(mid, String(uid), String(who || '').slice(0, 64), req.hf || null, terms.minutes * 60, why ? 'pending' : 'active',
      why ? 'pending' : 'active', '+' + terms.days + ' days').run();
  } catch (e) {
    // Two taps at once, or the same account/computer in a race: one row wins.
    await sendText(chatId, TRIAL_COMPUTER_USED, trialBuyKb());
    return;
  }
  try { await addFunnel(String(uid), why ? 'trial_pending' : 'trial_grant'); } catch (e) {}
  if (why) {
    await sendText(chatId,
      '⏳ <b>ጥያቄዎ ደርሷል።</b> በቅርቡ እናረጋግጣለን፤ ሲጸድቅ እዚሁ እንነግርዎታለን።\n' +
      '<i>Request received — we will confirm soon and tell you here.</i>');
    for (const adm of adminUids()) {
      await sendText(adm,
        '🎁 <b>Free minutes — needs your OK</b>\n\n' +
        `👤 <a href="tg://user?id=${esc(uid)}">${esc(who || uid)}</a>\n` +
        `💻 <code>${esc(mid)}</code>\n` +
        `Why: ${esc(why)}`,
        [[{ text: '✅ Approve', callback_data: 'admin:tgok:' + mid }, { text: '❌ Refuse', callback_data: 'admin:tgno:' + mid }]]);
    }
    return;
  }
  const made = await trialGrant(mid);
  await sendText(chatId, trialReadyText(terms.minutes, made && made.expires_at ? eatDay(made.expires_at) : ''));
}

// 1.77: the computer had its first minutes without Telegram; START links the
// account and brings the total to the full free minutes (a fresh week).
async function upgradeStarterGrant(uid, chatId, g, who, terms) {
  if (g.status === 'blocked' || g.status === 'refused') { await sendText(chatId, trialStatusText(g)); return; }
  const byUser = await DB.prepare('SELECT machine_id FROM trial_grants WHERE uid = ?').bind(String(uid)).first();
  if (byUser) {
    await sendText(chatId,
      '👤 <b>ይህ የቴሌግራም መለያ ነጻ ደቂቃዎቹን አስቀድሞ ተቀብሏል</b> (በሌላ ኮምፒውተር)።\n' +
      '<i>This Telegram account already had its free minutes (on another computer).</i>', trialBuyKb());
    return;
  }
  try {
    await DB.prepare(
      "UPDATE trial_grants SET uid = ?, name = ?, seconds_total = MAX(seconds_total, ?), nudged = 0, expiry_nudged = 0, " +
      "expires_at = datetime('now', ?), updated_at = datetime('now') WHERE machine_id = ? AND uid = ?"
    ).bind(String(uid), String(who || '').slice(0, 64), terms.minutes * 60, '+' + terms.days + ' days', g.machine_id, g.uid).run();
  } catch (e) {
    await sendText(chatId, TRIAL_COMPUTER_USED, trialBuyKb());
    return;
  }
  try { await addFunnel(String(uid), 'trial_grant'); } catch (e) {}
  const made = await trialGrant(g.machine_id);
  const left = made ? Math.max(0, made.seconds_total - made.seconds_used) : 0;
  await sendText(chatId,
    `✅ <b>ነጻ ደቂቃዎችዎ ተጨምረዋል — ቀሪ፦ ${fmtMin(left)}</b>\n` +
    'ወደ ፕሮግራሙ ይመለሱ — በራሱ ይዘመናል — ከዚያ ካፕሽን ይፍጠሩ።\n' +
    `<i>Your free minutes were added — ${fmtMin(left)} left. Go back to the program — it updates by itself.</i>` +
    (made && made.expires_at ? `\n\n📅 እስከ <b>${eatDay(made.expires_at)}</b> · <i>use them by ${eatDay(made.expires_at)}.</i>` : ''));
}

// The free minutes ran out: one friendly message with the Buy button.
async function nudgeTrialDone(mid) {
  const g = await trialGrant(mid);
  if (!g || g.nudged) return;
  const r = await DB.prepare('UPDATE trial_grants SET nudged = 1 WHERE machine_id = ? AND nudged = 0').bind(mid).run();
  if (!r || !r.meta || r.meta.changes < 1) return;
  await sendText(g.uid,
    '🎬 <b>ነጻ ደቂቃዎችዎን ተጠቅመዋል።</b>\n' +
    `ውጤቱ ከወደዱት፦ 1 ወር ETB ${money(PLANS.m1.etb)} · 3 ወር ETB ${money(PLANS.m3.etb)} · 1 ዓመት ETB ${money(PRICE_ETB)}።\n` +
    `<i>You have used your free minutes. If you liked the result: 1 month ETB ${money(PLANS.m1.etb)} · 3 months ETB ${money(PLANS.m3.etb)} · 1 year ETB ${money(PRICE_ETB)}.</i>`,
    trialBuyKb());
}

// Free week (1.10.20): 2 days before it ends, if minutes are left, one
// reminder to use them; when it ends with minutes left, one message with the
// plans. Each once (expiry_nudged 1 / 2), 6-hourly cron.
async function remindTrialWeek() {
  try {
    const { results } = await DB.prepare(
      "SELECT machine_id, uid, seconds_total, seconds_used, expires_at, expiry_nudged FROM trial_grants " +
      "WHERE status = 'active' AND expires_at IS NOT NULL AND seconds_used < seconds_total AND expiry_nudged < 2 " +
      "AND expires_at <= datetime('now', '+2 days') AND expires_at >= datetime('now', '-3 days') LIMIT 25").all();
    for (const g of results || []) {
      const ended = trialExpired(g);
      if (!ended && g.expiry_nudged >= 1) continue;
      const tag = ended ? 2 : 1;
      const done = await DB.prepare('UPDATE trial_grants SET expiry_nudged = ? WHERE machine_id = ? AND expiry_nudged < ?')
        .bind(tag, g.machine_id, tag).run();
      if (!done || !done.meta || done.meta.changes < 1) continue;
      const left = fmtMin(g.seconds_total - g.seconds_used);
      if (ended) {
        await sendText(g.uid,
          '⌛ <b>የነጻ ሙከራ ጊዜዎ አብቅቷል።</b>\n' +
          `ካፕሽኖቹ ከወደዱት፦ 1 ወር ETB ${money(PLANS.m1.etb)} · 3 ወር ETB ${money(PLANS.m3.etb)} · 1 ዓመት ETB ${money(PRICE_ETB)}።\n` +
          `<i>Your free trial time has ended. If you liked the captions: 1 month ETB ${money(PLANS.m1.etb)} · 3 months ETB ${money(PLANS.m3.etb)} · 1 year ETB ${money(PRICE_ETB)}.</i>`,
          trialBuyKb());
      } else {
        await sendText(g.uid,
          `⏳ <b>${left} ነጻ ደቂቃዎች ቀርተውዎታል</b> — እስከ <b>${eatDay(g.expires_at)}</b> ይጠቀሙባቸው።\n` +
          `<i>You still have <b>${left}</b> free minutes — use them by <b>${eatDay(g.expires_at)}</b>.</i>\n\n` +
          '💡 ማንኛውንም ቪዲዮ ይክፈቱ፣ «ካፕሽን ፍጠር»ን ይጫኑ።\n<i>Open any video and press Generate.</i>');
      }
    }
  } catch (e) { log('warn', 'trial_week_reminders_failed', { err: String((e && e.message) || e) }); }
}

// Stuck free users (2026-12-23, owner): they took free minutes from the
// program (so it is installed and opened) but 2 days later have made no
// caption at all. One message, by day, with the three places people stop and
// a person to ask. Once per computer; buyers and computer-only trials skipped.
const STUCK_PER_RUN = 5;
async function helpStuckUsers() {
  try {
    const eatHour = new Date(Date.now() + 3 * 3600 * 1000).getUTCHours();
    if (eatHour < 8 || eatHour >= 21) return;
    const { results } = await DB.prepare(
      "SELECT machine_id, uid, seconds_total FROM trial_grants WHERE status = 'active' AND seconds_used = 0 " +
      "AND created_at <= datetime('now', '-2 days') AND created_at >= datetime('now', '-6 days') " +
      "AND uid NOT LIKE 'pc:%' AND lower(machine_id) NOT IN (SELECT lower(machine_id) FROM customers WHERE revoked = 0) LIMIT 20"
    ).all();
    let sent = 0;
    for (const g of results || []) {
      if (sent >= STUCK_PER_RUN) break;
      if (isAdmin(g.uid) || (await kvGet('stuck:' + g.machine_id))) continue;
      await kvPut('stuck:' + g.machine_id, '1');
      sent++;
      const left = fmtMin(g.seconds_total);
      await sendText(g.uid,
        '🤔 <b>ካፕሽን ገና አልሰሩም?</b> ' + `${left} ነጻ ደቂቃዎችዎ ይጠብቁዎታል።\n\n` +
        'ብዙ ሰው የሚቆመው እዚህ ነው፦\n' +
        '1️⃣ <b>Premiere / After Effects</b>፦ Window → Extensions → Amharic Captions\n' +
        '     <b>CapCut / DaVinci</b>፦ ዴስክቶፕ ላይ «Amharic Captions Studio»\n' +
        '2️⃣ ቪዲዮውን ይምረጡ፣ <b>«ካፕሽን ፍጠር»</b> ን ይጫኑ\n' +
        '3️⃣ የመጀመሪያው ጊዜ የአማርኛ ሞዴሉ አንድ ጊዜ ሊወርድ ይችላል — ኢንተርኔት ይክፈቱ፣ ትንሽ ይጠብቁ\n\n' +
        'አሁንም ካልሰራ ይጻፉልን — እንረዳዎታለን። 🙏\n\n' +
        `<i>No captions yet? Your ${left} free minutes are waiting. Open the panel (Premiere: Window → Extensions; CapCut / DaVinci: “Amharic Captions Studio” on your desktop), pick the video, press Generate. The first time, the Amharic model may download once — keep the internet on. Still stuck? Message us and we will help.</i>`,
        [[INSTALL_BTN], [{ text: '💬 ሰው ያናግሩ · Ask a person', url: SUPPORT_URL }]]);
    }
    if (sent) log('info', 'stuck_helped', { sent });
  } catch (e) { log('warn', 'stuck_help_failed', { err: String((e && e.message) || e) }); }
}

// 3 days before a timed license ends, and on the day it ends: one message
// each, with Renew buttons: 1 month · 3 months · 1 year (6-hourly cron).
async function remindRenewals() {
  try {
    const today = ymd(todayEatDate());
    const soon = ymd(new Date(todayEatDate().getTime() + 3 * 86400000));
    const old = ymd(new Date(todayEatDate().getTime() - 14 * 86400000));
    const { results } = await DB.prepare(
      "SELECT machine_id, uid, expiry, renew_nudged FROM customers WHERE revoked = 0 AND expiry != '00000000' " +
      "AND expiry <= ? AND expiry >= ? AND uid IS NOT NULL AND uid != '' LIMIT 25"
    ).bind(soon, old).all();
    for (const r of results || []) {
      const ended = r.expiry <= today;
      const tag = (ended ? 'post:' : 'pre:') + r.expiry;
      if (r.renew_nudged === tag) continue;
      const done = await DB.prepare('UPDATE customers SET renew_nudged = ? WHERE machine_id = ? AND (renew_nudged IS NULL OR renew_nudged != ?)')
        .bind(tag, r.machine_id, tag).run();
      if (!done || !done.meta || done.meta.changes < 1) continue;
      const up = await upgradePrice(r.machine_id);
      await sendText(r.uid,
        (ended
          ? '⌛ <b>ፈቃድዎ አብቅቷል።</b>\n<i>Your license has ended.</i>\n\n'
          : `⏳ <b>ፈቃድዎ ${lastDay(r.expiry)} ያበቃል።</b>\n<i>Your license ends on ${lastDay(r.expiry)}.</i>\n\n`) +
        'ለመቀጠል ያድሱ — 1 ወር፣ 3 ወር ወይም 1 ዓመት (በወር ዝቅተኛው ዋጋ)።\n' +
        '<i>Renew to keep going — 1 month, 3 months or 1 year (the lowest price per month).</i>',
        [
          [{ text: `🔁 1 ወር · ETB ${money(PLANS.m1.etb)}`, callback_data: `renew:m1:${r.machine_id}` },
           { text: `3 ወር · ETB ${money(PLANS.m3.etb)}`, callback_data: `renew:m3:${r.machine_id}` }],
          [{ text: `⭐ 1 ዓመት · 1 year · ETB ${money(up)}`, callback_data: `renew:y1:${r.machine_id}` }],
        ]);
    }
  } catch (e) { log('warn', 'renew_reminders_failed', { err: String((e && e.message) || e) }); }
}

// Once a day (6-hourly cron, after 18:00 Ethiopian time): a short summary.
async function trialDigest() {
  try {
    const eatNow = new Date(Date.now() + 3 * 3600 * 1000);
    const day = eatNow.toISOString().slice(0, 10);
    if (eatNow.getUTCHours() < 18) return;
    const s = await getSettings();
    if (s.trial_digest_day === day) return;
    await setSetting('trial_digest_day', day);
    const r = await DB.prepare(
      "SELECT COUNT(*) AS n, " +
      "COALESCE(SUM(CASE WHEN seconds_used >= seconds_total THEN 1 ELSE 0 END), 0) AS done, " +
      "COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pend, " +
      "COALESCE(SUM(CASE WHEN lower(machine_id) IN (SELECT lower(machine_id) FROM customers WHERE revoked = 0) THEN 1 ELSE 0 END), 0) AS bought " +
      "FROM trial_grants WHERE date(created_at, '+3 hours') = ?").bind(day).first();
    if (!r || !r.n) return;
    for (const adm of adminUids()) {
      await sendText(adm,
        `🎁 <b>Free minutes today</b>\n\nNew: ${r.n} · used all: ${r.done} · bought: ${r.bought}` +
        (r.pend ? ` · ⏳ waiting for your OK: ${r.pend}` : ''),
        [[{ text: '🎁 Trial users', callback_data: 'admin:trials' }]]);
    }
  } catch (e) { log('warn', 'trial_digest_failed', { err: String((e && e.message) || e) }); }
}

// 🎁 Trial users: the Telegram free-minutes trials, newest activity first.
async function adminTrials(chatId, messageId, offset = 0) {
  const terms = trialTerms(await getSettings());
  const boughtSql = '(lower(g.machine_id) IN (SELECT lower(machine_id) FROM customers WHERE revoked = 0))';
  let tot = null;
  let rows = [];
  try {
    tot = await DB.prepare(
      'SELECT COUNT(*) AS n, ' +
      "COALESCE(SUM(CASE WHEN g.status = 'active' AND g.seconds_used < g.seconds_total THEN 1 ELSE 0 END), 0) AS live, " +
      'COALESCE(SUM(CASE WHEN g.seconds_used >= g.seconds_total THEN 1 ELSE 0 END), 0) AS done, ' +
      "COALESCE(SUM(CASE WHEN g.status = 'pending' THEN 1 ELSE 0 END), 0) AS pend, " +
      `COALESCE(SUM(CASE WHEN ${boughtSql} THEN 1 ELSE 0 END), 0) AS bought FROM trial_grants g`).first();
    rows = (await DB.prepare(
      `SELECT g.*, ${boughtSql} AS bought FROM trial_grants g ORDER BY g.updated_at DESC, g.created_at DESC LIMIT ? OFFSET ?`
    ).bind(TRIALS_PAGE, offset).all()).results || [];
  } catch (e) {
    const text = '🎁 <b>Trial users</b>\n\n⚠️ The free-minutes tables are missing — run <code>npm.cmd run migrate</code> (0027), then deploy.';
    const kb = [[{ text: '📜 Before 1.10.7', callback_data: 'admin:trialsold' }], [{ text: '🛠 Admin', callback_data: 'admin:panel' }]];
    if (messageId) await editText(chatId, messageId, text, kb); else await sendText(chatId, text, kb);
    return;
  }
  const total = tot ? tot.n : 0;
  const state = (r) => (r.bought ? '💰 bought'
    : r.status === 'pending' ? '⏳ needs your OK'
      : r.status === 'blocked' ? '⛔ blocked'
        : r.status === 'refused' ? '❌ refused'
          : r.seconds_used >= r.seconds_total ? '✅ used all' : '🟢 has minutes');
  const lines = rows.map((r, i) =>
    `${offset + i + 1}. ` + (isPcUid(r.uid) ? esc(trialWho(r)) : `👤 <a href="tg://user?id=${esc(r.uid)}">${esc(r.name || r.uid)}</a>`) + ' · ' +
    `${fmtMin(r.seconds_used)}/${fmtMin(r.seconds_total)} · ${state(r)}\n` +
    `   <code>${esc(r.machine_id)}</code> · ${eatTs(r.created_at)}`);
  const text =
    `🎁 <b>Free trial — ${terms.minutes} free minutes via Telegram</b> · ${terms.on ? '🟢 ON' : '⚪ OFF'}\n` +
    (terms.starter ? `<i>The first ${terms.starter} of them on the computer itself, before Telegram (🖥).</i>\n\n` : '\n') +
    `👥 Got free minutes: <b>${total}</b>\n` +
    `   ├ Still have minutes: ${tot ? tot.live : 0}\n` +
    `   ├ Used all: ${tot ? tot.done : 0}\n` +
    `   ├ Bought: ${tot ? tot.bought : 0}\n` +
    `   └ Waiting for your OK: ${tot ? tot.pend : 0}\n\n` +
    (lines.length ? lines.join('\n') : '<i>No one yet — people show up here when they take their free minutes in the bot.</i>') +
    '\n\n<i>Tap a button below for a person\'s card (every free job, ➕ minutes, block). Tap a name above to message them. Times are Ethiopian time.</i>';
  const kb = [];
  // One button per person: their card (every free job, and the actions).
  for (let i = 0; i < rows.length; i += 2) {
    kb.push(rows.slice(i, i + 2).map((r) => ({
      text: isPcUid(r.uid) ? trialWho(r).slice(0, 18) : `${r.status === 'pending' ? '⏳' : '👤'} ${String(r.name || r.uid).slice(0, 16)}`,
      callback_data: 'admin:tgcard:' + r.machine_id,
    })));
  }
  if (offset + TRIALS_PAGE < total) kb.push([{ text: '⬇ Load more', callback_data: `admin:trials:${offset + TRIALS_PAGE}` }]);
  kb.push([
    { text: '− 5 min', callback_data: 'admin:tmin:-5' },
    { text: `${terms.minutes} min`, callback_data: 'admin:trials' },
    { text: '+ 5 min', callback_data: 'admin:tmin:5' },
  ]);
  kb.push([
    { text: '− 1', callback_data: 'admin:tstart:-1' },
    { text: terms.starter ? `🖥 first ${terms.starter} min without Telegram` : '🖥 without Telegram: off', callback_data: 'admin:trials' },
    { text: '+ 1', callback_data: 'admin:tstart:1' },
  ]);
  // 1.94.3: how long the free minutes last (8 people a week came back after
  // their week had ended — the minutes are limited anyway)
  kb.push([
    { text: '− days', callback_data: 'admin:tdays:-1' },
    { text: `📅 valid ${terms.days} days`, callback_data: 'admin:trials' },
    { text: '+ days', callback_data: 'admin:tdays:1' },
  ]);
  kb.push([{ text: terms.on ? '⏸ Turn free trials OFF' : '▶ Turn free trials ON', callback_data: 'admin:ttoggle' }]);
  kb.push([{ text: '📜 Before 1.10.7 (2 free captions)', callback_data: 'admin:trialsold' }, { text: '🛠 Admin', callback_data: 'admin:panel' }]);
  if (messageId && !offset) await editText(chatId, messageId, text, kb);
  else await sendText(chatId, text, kb);
}

// Approve / refuse / block / unblock / +minutes on one trial; settings.
async function adminTrialAction(chatId, messageId, cbId, fromUid, act, arg) {
  if (act === 'tmin') {
    const terms = trialTerms(await getSettings());
    const next = Math.min(Math.max(terms.minutes + (parseInt(arg, 10) || 0), 5), 600);
    await setSetting('trial_free_minutes', next);
    await audit(fromUid, 'trial_minutes', String(next));
    await answerCb(cbId, `New trials get ${next} minutes`);
    await adminTrials(chatId, messageId, 0);
    return;
  }
  if (act === 'tdays') {
    // 7 → 14 → 30 → 60 (and back): the usual choices, one tap each
    const STEPS = [3, 7, 14, 30, 60, 90];
    const terms = trialTerms(await getSettings());
    let i = STEPS.indexOf(terms.days);
    if (i < 0) i = STEPS.findIndex((d) => d > terms.days) - 1;
    i = Math.min(Math.max(i + ((parseInt(arg, 10) || 0) > 0 ? 1 : -1), 0), STEPS.length - 1);
    const next = STEPS[i];
    await setSetting('trial_days', next);
    await audit(fromUid, 'trial_days', String(next));
    await answerCb(cbId, `New free minutes last ${next} days`);
    await adminTrials(chatId, messageId, 0);
    return;
  }
  if (act === 'tstart') {
    const terms = trialTerms(await getSettings());
    const next = Math.min(Math.max(terms.starter + (parseInt(arg, 10) || 0), 0), terms.minutes);
    await setSetting('trial_starter_minutes', next);
    await audit(fromUid, 'trial_starter_minutes', String(next));
    await answerCb(cbId, next ? `New computers: first ${next} min without Telegram` : 'Telegram first (off)');
    await adminTrials(chatId, messageId, 0);
    return;
  }
  if (act === 'ttoggle') {
    const on = trialTerms(await getSettings()).on;
    await setSetting('trial_enabled', on ? '0' : '1');
    await audit(fromUid, 'trial_toggle', on ? 'off' : 'on');
    await answerCb(cbId, on ? 'Free trials OFF' : 'Free trials ON');
    await adminTrials(chatId, messageId, 0);
    return;
  }
  const mid = String(arg || '').toLowerCase();
  const g = isValidMid(mid) ? await trialGrant(mid) : null;
  if (!g) { await answerCb(cbId, 'Not found'); return; }
  const terms = trialTerms(await getSettings());
  const upd = (sql, ...a) => DB.prepare(sql).bind(...a).run();
  const who = esc(trialWho(g));
  if (act === 'tgok' || act === 'tgno') {
    if (g.status !== 'pending') { await answerCb(cbId, 'Already decided: ' + g.status); return; }
    if (act === 'tgok') {
      await upd("UPDATE trial_grants SET status = 'active', expires_at = datetime('now', ?), updated_at = datetime('now') WHERE machine_id = ?",
        '+' + terms.days + ' days', mid);
      const ok = await trialGrant(mid);
      await sendText(g.uid, trialReadyText(Math.round(g.seconds_total / 60), ok && ok.expires_at ? eatDay(ok.expires_at) : ''));
    } else {
      await upd("UPDATE trial_grants SET status = 'refused', updated_at = datetime('now') WHERE machine_id = ?", mid);
      await sendText(g.uid,
        '😔 <b>ይቅርታ — በዚህ ጊዜ ነጻ ደቂቃዎችን መስጠት አልቻልንም።</b>\n<i>Sorry — we could not give free minutes this time.</i>',
        trialBuyKb());
    }
    await audit(fromUid, 'trial_' + act, mid);
    await answerCb(cbId, act === 'tgok' ? 'Approved' : 'Refused');
    await editText(chatId, messageId,
      `🎁 Free minutes for ${who} (<code>${esc(mid)}</code>): <b>${act === 'tgok' ? '✅ approved' : '❌ refused'}</b>`,
      [[{ text: '🎁 Trial users', callback_data: 'admin:trials' }]]);
    return;
  }
  if (act === 'tgblk') {
    await upd("UPDATE trial_grants SET status = 'blocked', updated_at = datetime('now') WHERE machine_id = ?", mid);
  } else if (act === 'tgunb') {
    await upd("UPDATE trial_grants SET status = 'active', updated_at = datetime('now') WHERE machine_id = ?", mid);
  } else if (act === 'tgadd') {
    await upd(
      "UPDATE trial_grants SET seconds_total = seconds_total + ?, nudged = 0, expiry_nudged = 0, " +
      "expires_at = CASE WHEN expires_at IS NULL OR expires_at < datetime('now', ?) THEN datetime('now', ?) ELSE expires_at END, " +
      "status = CASE WHEN status = 'active' THEN 'active' ELSE status END, updated_at = datetime('now') WHERE machine_id = ?",
      terms.minutes * 60, '+' + terms.days + ' days', '+' + terms.days + ' days', mid);
    await sendText(g.uid,
      `🎁 <b>+${terms.minutes} ነጻ ደቂቃዎች ተጨምረዋል!</b>\n<i>+${terms.minutes} free minutes were added — go back to the program.</i>`);
  } else { await answerCb(cbId, ''); return; }
  await audit(fromUid, 'trial_' + act, mid);
  await answerCb(cbId, act === 'tgadd' ? `+${terms.minutes} min` : act === 'tgblk' ? 'Blocked' : 'Unblocked');
  await adminTrialCard(chatId, messageId, mid);
}

// One person's free trial: who, minutes, every free job (newest first), and
// the actions — each asks "Are you sure?" first (a mis-tap once gave a
// stranger extra minutes and a message saying so).
const TRIAL_JOBS_SHOWN = 25;
async function adminTrialCard(chatId, messageId, mid) {
  const g = await trialGrant(mid);
  const back = [{ text: '⬅ Trial users', callback_data: 'admin:trials' }];
  if (!g) {
    const t = '🎁 Not found — this computer has no free trial.';
    if (messageId) await editText(chatId, messageId, t, [back]); else await sendText(chatId, t, [back]);
    return;
  }
  const terms = trialTerms(await getSettings());
  const lic = await DB.prepare('SELECT revoked FROM customers WHERE machine_id = ?').bind(mid).first();
  const bought = !!(lic && !lic.revoked);
  const runs = (await DB.prepare(
    'SELECT created_at, seconds, refunded FROM trial_runs WHERE machine_id = ? AND seconds > 0 ORDER BY created_at DESC LIMIT ?'
  ).bind(mid, TRIAL_JOBS_SHOWN).all()).results || [];
  const tot = await DB.prepare(
    'SELECT COUNT(*) AS n, MAX(created_at) AS last FROM trial_runs WHERE machine_id = ? AND seconds > 0').bind(mid).first();
  const left = Math.max(0, g.seconds_total - g.seconds_used);
  const state = bought ? '💰 bought a license'
    : g.status === 'pending' ? '⏳ waiting for your OK'
      : g.status === 'blocked' ? '⛔ blocked'
        : g.status === 'refused' ? '❌ refused'
          : left <= 0 ? '✅ used all free minutes' : '🟢 has free minutes';
  const jobs = runs.map((r) => `   ${eatTs(r.created_at)} · ${fmtMin(r.seconds)}${r.refunded ? ' · ↩ given back (failed)' : ''}`);
  const text =
    (isPcUid(g.uid) ? `<b>${esc(trialWho(g))}</b>\n` : `👤 <b><a href="tg://user?id=${esc(g.uid)}">${esc(g.name || g.uid)}</a></b>\n`) +
    `💻 <code>${esc(mid)}</code>\n\n` +
    `Status: ${state}\n` +
    `⏱ Used <b>${fmtMin(g.seconds_used)}</b> of ${fmtMin(g.seconds_total)} · left ${fmtMin(left)}\n` +
    (g.expires_at ? `📅 ${trialExpired(g) ? 'Week ended' : 'Valid until'} <b>${eatDay(g.expires_at)}</b>\n` : '') +
    `🎬 Free jobs: <b>${tot ? tot.n : 0}</b>` + (tot && tot.last ? ` · last ${eatTs(tot.last)}` : '') + '\n' +
    `📅 Started: ${eatTs(g.created_at)}` + (g.refunds ? ` · failed jobs given back: ${g.refunds}` : '') + '\n\n' +
    (jobs.length ? `<b>Jobs</b> (newest first, Ethiopian time · audio length):\n${jobs.join('\n')}` +
      (tot && tot.n > runs.length ? `\n   … and ${tot.n - runs.length} older` : '')
      : '<i>No free job yet.</i>') +
    '\n\n<i>Tap the name to message them.</i>';
  const kb = [];
  if (g.status === 'pending') {
    kb.push([{ text: '✅ Approve', callback_data: 'admin:tgok:' + mid }, { text: '❌ Refuse', callback_data: 'admin:tgno:' + mid }]);
  } else if (!bought) {
    kb.push([
      { text: `➕ ${terms.minutes} min`, callback_data: 'admin:tgq:tgadd:' + mid },
      g.status === 'blocked' || g.status === 'refused'
        ? { text: '↩ Unblock', callback_data: 'admin:tgq:tgunb:' + mid }
        : { text: '⛔ Block', callback_data: 'admin:tgq:tgblk:' + mid },
    ]);
  }
  if (g.uid && !isPcUid(g.uid)) kb.push([{ text: '✉️ Message', callback_data: 'admin:tgmsg:' + mid }]);
  kb.push(back);
  if (messageId) await editText(chatId, messageId, text, kb); else await sendText(chatId, text, kb);
}

// "Are you sure?" before ➕ minutes / block / unblock.
async function adminTrialConfirm(chatId, messageId, act, mid) {
  const g = isValidMid(mid) ? await trialGrant(mid) : null;
  if (!g || !['tgadd', 'tgblk', 'tgunb'].includes(act)) { await adminTrialCard(chatId, messageId, mid); return; }
  const terms = trialTerms(await getSettings());
  const who = esc(trialWho(g));
  const q = act === 'tgadd'
    ? `➕ Give <b>${who}</b> ${terms.minutes} more free minutes?\n\n<i>They get a message: “+${terms.minutes} free minutes were added”.</i>`
    : act === 'tgblk'
      ? `⛔ Block <b>${who}</b>?\n\n<i>Their free minutes stop working (they are not told).</i>`
      : `↩ Unblock <b>${who}</b>?\n\n<i>Their free minutes work again.</i>`;
  await editText(chatId, messageId, q, [[
    { text: '✅ Yes', callback_data: `admin:${act}:${mid}` },
    { text: '✖ No', callback_data: 'admin:tgcard:' + mid },
  ]]);
}

// Every sale ever recorded, for bookkeeping: order | date | Machine ID | ETB | status.
async function adminSalesExport(chatId, cbId) {
  const { results } = await DB.prepare(
    'SELECT order_id, sold_at, machine_id, amount_etb, status FROM sales ORDER BY order_id').all();
  if (!results.length) { await answerCb(cbId, 'No sales yet'); return; }
  const lines = results.map((r) =>
    esc(`${r.order_id}\t${String(r.sold_at).slice(0, 10)}\t${r.machine_id}\t${r.amount_etb}\t${r.status}`));
  let chunk = `📄 <b>Sales (${results.length})</b>\n\n<pre>order\tdate\tmachine\tETB\tstatus\n`;
  let count = 0;
  let sent = 0;
  for (const line of lines) {
    if (count && chunk.length + line.length + 1 > 3500) {
      const r = await sendText(chatId, chunk + '</pre>');
      if (r && r.ok) sent += count;
      chunk = '<pre>';
      count = 0;
    }
    chunk += line + '\n';
    count += 1;
  }
  const r = await sendText(chatId, chunk + '</pre>');
  if (r && r.ok) sent += count;
  await answerCb(cbId, sent === results.length ? `${sent} sales` : `sent ${sent}/${results.length}`);
}

// ── approve / reject (admin callbacks) ─────────────────────────────────────
async function approve(chatId, messageId, orderId, cbId) {
  const o = await DB.prepare('SELECT * FROM orders WHERE id=?').bind(orderId).first();
  if (!o) { await answerCb(cbId, 'Order not found.'); return; }
  if (!(await licenseServicesReady())) {
    await answerCb(cbId, 'License service is not ready; order was not changed.');
    log('error', 'approval_blocked_unready', { orderId });
    return;
  }

  // Paid from the phone (no Machine ID yet): approval issues an activation code.
  const codeOrder = isCodePlaceholder(o.machine_id);
  let customer = codeOrder ? null
    : await DB.prepare('SELECT key, expiry FROM customers WHERE machine_id=?').bind(o.machine_id).first();
  let key = customer && customer.key;
  let issuedNow = false;
  // Plans (1.10.12): a short plan's key ends N days after THIS approval (or
  // after the current end — a renewal). Fixed on the order at the first
  // approval, so a retry never extends it twice.
  let expiry = String(o.expiry || '00000000');
  if (o.status !== 'approved' && (PLANS[o.plan] || o.plan === MAIN)) {
    // the year after months with what was paid deducted starts today (the
    // deduction already paid for those months); a renewal adds to the end
    const deducted = o.plan === MAIN && !o.referrer_uid && Number(o.amount_etb || PRICE_ETB) < PRICE_ETB;
    expiry = planExpiry(PLANS[o.plan] ? PLANS[o.plan].days : MAIN_DAYS, deducted ? null : customer && customer.expiry);
    await DB.prepare('UPDATE orders SET expiry=? WHERE id=?').bind(expiry, o.id).run();
  }

  // A completed delivery is idempotent: a duplicate Telegram callback must not
  // send a second copy of the key. Failed deliveries remain retryable.
  if (o.status === 'approved' && o.delivery_status === 'delivered') {
    await answerCb(cbId, 'Already delivered');
    return;
  }

  if (!codeOrder && (!customer || !key || String(customer.expiry || '00000000') !== expiry)) {
    try {
      key = await keyFor(o.machine_id, expiry);
    } catch (e) {
      log('error', 'key_generation_failed', { orderId, err: String(e && e.message || e) });
      await answerCb(cbId, 'Could not generate key; order remains pending.');
      return;
    }
  }

  // Claim only pending/rejected orders. An already-approved order with a
  // missing customer row is repaired below, which covers a crash between the
  // status update and the D1 upsert.
  if (o.status !== 'approved') {
    const claim = await DB.prepare(
      `UPDATE orders
       SET status='approved', key_issued_at=COALESCE(key_issued_at, datetime('now')),
           delivery_status=CASE WHEN delivery_status='delivered' THEN 'delivered' ELSE 'pending' END
       WHERE id=? AND status IN ('pending','rejected')`
    ).bind(orderId).run();
    if (!claim || !claim.meta || claim.meta.changes < 1) {
      await answerCb(cbId, 'Already handled');
      return;
    }
    issuedNow = true;
    await kvDel('pending:count');
  } else if (!o.key_issued_at) {
    issuedNow = true;
  }

  if (codeOrder) {
    // The code IS the placeholder's suffix, so it is stable across retries.
    key = placeholderCode(o.machine_id);
    try {
      await DB.prepare(
        'INSERT OR IGNORE INTO activation_codes (code, order_id, uid, expiry) VALUES (?, ?, ?, ?)'
      ).bind(key, o.id, o.uid || '', expiry).run();
      await DB.prepare('UPDATE activation_codes SET revoked=0 WHERE code=?').bind(key).run();
    } catch (e) {
      log('error', 'activation_code_failed', { orderId, err: String((e && e.message) || e) });
      await DB.prepare("UPDATE orders SET status='pending' WHERE id=? AND status='approved'").bind(orderId).run();
      await answerCb(cbId, 'Run npm run migrate (0019) first — order kept pending.');
      return;
    }
    if (issuedNow && !o.key_issued_at) await addFunnel(o.uid, 'approved');
  }
  // Record/repair the customer before attempting delivery. If Telegram is down,
  // the key remains available for a later redelivery instead of being lost.
  if (!codeOrder && (!customer || !customer.key || issuedNow)) {
    await DB.prepare(`INSERT INTO customers (machine_id, name, expiry, key, status, uid)
      VALUES (?,?,?,?, 'sold', ?) ON CONFLICT(machine_id) DO UPDATE SET
        key=excluded.key, name=excluded.name, expiry=excluded.expiry,
        status='sold', uid=excluded.uid`)
      .bind(o.machine_id, '@' + (o.username || 'anon'), expiry, key, o.uid || '').run();
    try { await DB.prepare('UPDATE customers SET renew_nudged=NULL WHERE machine_id=?').bind(o.machine_id).run(); }
    catch (e) { /* 0028 not applied */ }
    await DB.prepare(
      `UPDATE orders SET key_issued_at=COALESCE(key_issued_at, datetime('now')),
       delivery_status=CASE WHEN delivery_status='delivered' THEN 'delivered' ELSE 'pending' END
       WHERE id=?`
    ).bind(orderId).run();
    if (issuedNow && !o.key_issued_at) await addFunnel(o.uid, 'approved');
  }
  // Permanent sales record (orders are pruned after 30 days). INSERT OR IGNORE
  // keeps it one row per order however many times approve is retried.
  await DB.prepare(
    "INSERT OR IGNORE INTO sales (order_id, machine_id, amount_etb, status) VALUES (?, ?, ?, 'sold')"
  ).bind(o.id, o.machine_id, o.amount_etb > 0 ? o.amount_etb : PRICE_ETB).run();
  try { await DB.prepare('UPDATE sales SET plan=? WHERE order_id=?').bind(o.plan || 'forever', o.id).run(); }
  catch (e) { /* 0028 not applied */ }

  // Referred order: one reward for the referrer (terms locked on the order).
  let rewardNew = false;
  if (o.referrer_uid && o.reward_etb > 0) {
    try {
      const rw = await DB.prepare(
        'INSERT OR IGNORE INTO referral_rewards (order_id, referrer_uid, friend_uid, friend_mid, amount_etb) VALUES (?, ?, ?, ?, ?)'
      ).bind(o.id, o.referrer_uid, o.uid, o.machine_id, o.reward_etb).run();
      rewardNew = !!(rw && rw.meta && rw.meta.changes);
    } catch (e) {
      log('error', 'referral_reward_failed', { orderId, err: String((e && e.message) || e) });
    }
  }

  // Claim the delivery itself, not just the order status. A second admin tap
  // or Telegram retry cannot send the bearer key concurrently. A crashed send
  // becomes retryable after the five-minute lease.
  const deliveryClaim = await DB.prepare(
    `UPDATE orders
     SET delivery_status='sending', delivery_lease_until=datetime('now','+5 minutes')
     WHERE id=? AND status='approved'
       AND (
         delivery_status IN ('pending','failed')
         OR (delivery_status='sending'
             AND (delivery_lease_until IS NULL OR delivery_lease_until='' OR delivery_lease_until < datetime('now')))
       )
       AND (delivery_lease_until IS NULL OR delivery_lease_until='' OR delivery_lease_until < datetime('now'))`
  ).bind(orderId).run();
  if (!deliveryClaim || !deliveryClaim.meta || deliveryClaim.meta.changes < 1) {
    await answerCb(cbId, 'Delivery is already in progress.');
    return;
  }
  await DB.prepare(
    'UPDATE orders SET delivery_attempts=COALESCE(delivery_attempts, 0)+1 WHERE id=?'
  ).bind(orderId).run();
  const gift = codeOrder ? await giftOf(o.id) : null;
  let delivery = null;
  if (gift) {
    // two messages: the receipt + how to forward, then the card on its own
    await sendText(o.uid, giftReadyMessage({ id: o.id, plan: o.plan, amount: o.amount_etb, expiry }));
    delivery = await sendText(o.uid, giftCardMessage(key, o.plan, gift.from), GIFT_CARD_KB());
  } else delivery = codeOrder
    ? await sendText(o.uid, activationCodeMessage(key, { id: o.id, plan: o.plan, amount: o.amount_etb, expiry }),
      [[{ text: '📲 አጫጫን · Install guide', url: `${SITE_URL}/install` }]])
    : await sendText(o.uid, keyDeliveryMessage(key, expiry, 'private', !!o.nonce,
      { id: o.id, plan: o.plan, amount: o.amount_etb, expiry }));
  const delivered = !!(delivery && delivery.ok);
  await DB.prepare(
    delivered
      ? "UPDATE orders SET delivery_status='delivered', delivered_at=datetime('now'), delivery_lease_until=NULL WHERE id=?"
      : "UPDATE orders SET delivery_status='failed', delivery_lease_until=NULL WHERE id=?"
  ).bind(orderId).run();

  const buyerStatusMsg = o.status_msg_id;
  const what = gift
    ? { am: 'የስጦታ ካርዱ', en: 'the gift card' }
    : codeOrder
    ? { am: 'የማግበሪያ ኮድዎ', en: 'your activation code' }
    : { am: 'ቁልፍዎ', en: 'your key' };
  if (buyerStatusMsg) {
    await editText(o.chat_id || o.uid, buyerStatusMsg, delivered
      ? (`✅ <b>ተረጋግጧል · Order approved</b>\n\n` +
         `🧾 #${o.id} · ${planLabel(o.plan)} · ETB ${money(o.amount_etb || PRICE_ETB)}\n` +
         `⬇️ ደረሰኙና ${what.am} ከታች ባለው መልዕክት ናቸው።\n` +
         `<i>Your receipt and ${what.en} are in the message below.</i>`)
      : (`⚠️ <b>ትዕዛዝዎ ተረጋግጧል፣ ግን ${what.am}ን መላክ አልተሳካም።</b> በቅርቡ እንደገና እንልካለን።\n` +
         `<i>Order approved, but sending ${what.en} failed. We will send it again shortly.</i>`));
  }

  // The key has already gone out — this never withholds what they paid for.
  // It only checks, and if they are not in the group yet, offers the jobs feed
  // once, at the point of highest intent, with a one-tap way to confirm.
  if (delivered) await nudgeGroupJoin(o.uid);

  const left = await pendingCount();
  const sentWhat = gift ? `🎁 gift card (code <code>${esc(key)}</code>)` : codeOrder ? `activation code <code>${esc(key)}</code>` : 'key';
  await editText(chatId, messageId, delivered
    ? (`✅ <b>Approved #${orderId}</b> — ${sentWhat} delivered and logged.\n` +
       `${esc(midLabel(o.machine_id))} · @${esc(o.username)} · DM: ✅\n` +
       `${left ? `📥 ${left} request(s) left in queue.` : '🎉 Queue is clear.'}`)
    : (`⚠️ <b>Approved #${orderId}</b> — ${sentWhat} stored, delivery failed.\n` +
       `${esc(midLabel(o.machine_id))}\n` +
       `Retry approval to send it again.`));
  await answerCb(cbId, delivered ? '✅ Approved & key sent' : '⚠️ Approved; delivery failed — retry');

  const rewardTo = rewardNew ? await recipientOf(o.referrer_uid) : null;
  if (rewardNew && !rewardTo) {
    for (const adm of adminUids()) {
      await sendText(adm,
        `🤝 Sale #${o.id} credited to <b>${esc(String(o.referrer_uid).slice('partner:'.length))}</b> ` +
        `(${money(o.reward_etb)} ብር) — the partner has not connected yet. Send them the private link: /partners → 📨 Links.`);
    }
  }
  if (rewardNew && rewardTo) {
    const t = refTerms(await getSettings());
    const acct = await DB.prepare('SELECT 1 AS x FROM payout_accounts WHERE uid = ?').bind(rewardTo).first();
    await sendText(rewardTo,
      `🎉 <b>በሊንክዎ ሽያጭ ተፈጽሟል!</b> <b>${money(o.reward_etb)} ብር</b> አግኝተዋል።\n` +
      `<i>Someone bought with your link — you earned ${money(o.reward_etb)} ብር.</i>\n\n` +
      `💸 ሽልማቱ ከ${t.hold} ቀን በኋላ በወሩ ክፍያ ይላካል።\n<i>It is sent in the monthly payout after ${t.hold} days.</i>` +
      (acct ? '' : '\n\n🏦 ሽልማትዎ እንዲደርስ የባንክ አካውንትዎን ያስመዝግቡ።\n<i>Add your bank account so we can send it.</i>'),
      [[{ text: acct ? '🎁 ጓደኛ ይጋብዙ · Invite friends' : '🏦 የክፍያ አካውንት · Payout account', callback_data: acct ? 'ref:invite' : 'ref:payout' }]]);
  }
  // First delivery to a new buyer while the programme is ON: offer their own link.
  if (delivered && o.delivery_status !== 'delivered') {
    const t = refTerms(await getSettings());
    if (t.on && t.reward > 0) {
      await sendText(o.uid,
        `🎁 ጓደኛ ይጋብዙ፦ ጓደኛዎ በሊንክዎ ሲገዛ <b>${money(t.reward)} ብር</b> ያገኛሉ።\n` +
        `<i>Invite friends: earn ${money(t.reward)} ብር for each friend who buys with your link.</i>`,
        [[{ text: '🎁 ሊንኬን አሳየኝ · My invite link', callback_data: 'ref:invite' }]]);
    }
  }
  log('info', delivered ? 'order_approved' : 'order_delivery_failed', {
    orderId, mid: o.machine_id, uid: o.uid, amount_etb: o.amount_etb,
    delivery_attempt: true,
  });
}

// Decline reasons. The admin used to have one ❌ and the buyer got a generic
// list of everything that MIGHT have been wrong, so they guessed — and often
// guessed wrong and were declined twice. One extra tap here removes a support
// conversation: the buyer is told exactly what to fix.
const REJECT_REASONS = {
  photo: {
    admin: '📷 Unclear photo',
    buyer: 'ፎቶው ግልጽ አይደለም — የክፍያውን ማረጋገጫ በግልጽ የሚያሳይ ፎቶ ይላኩ።\n' +
           '<i>The screenshot was unclear. Send one that clearly shows the transfer.</i>',
  },
  amount: {
    admin: '💵 Wrong amount',
    buyer: 'የተላከው መጠን ትክክል አይደለም።\n' +
           '<i>The amount did not match. Please send exactly the price shown, then try again.</i>',
  },
  account: {
    admin: '🏦 Wrong account',
    buyer: 'ክፍያው ወደ ሌላ አካውንት ተልኳል — ከታች ካሉት አካውንቶች ወደ አንዱ ብቻ ይላኩ።\n' +
           '<i>The payment went to a different account. Use only the accounts listed under Pay.</i>',
  },
  other: {
    admin: '❔ Other',
    buyer: 'ማረጋገጫው ሊረጋገጥ አልቻለም።\n<i>We could not verify the payment proof.</i>',
  },
};

function rejectReasonKeyboard(orderId) {
  return [
    [{ text: REJECT_REASONS.photo.admin, callback_data: `rej:photo:${orderId}` },
     { text: REJECT_REASONS.amount.admin, callback_data: `rej:amount:${orderId}` }],
    [{ text: REJECT_REASONS.account.admin, callback_data: `rej:account:${orderId}` },
     { text: REJECT_REASONS.other.admin, callback_data: `rej:other:${orderId}` }],
    [{ text: '↩ Back', callback_data: `admin:detail:${orderId}` }],
  ];
}

async function reject(chatId, messageId, orderId, cbId, reasonKey) {
  const o = await DB.prepare('SELECT * FROM orders WHERE id=?').bind(orderId).first();
  if (!o) return;
  const claim = await DB.prepare(
    "UPDATE orders SET status='rejected' WHERE id=? AND status='pending'"
  ).bind(orderId).run();
  if (!claim || !claim.meta || claim.meta.changes < 1) {
    await answerCb(cbId, 'Already handled'); return;
  }
  await kvDel('pending:count');
  await addFunnel(o.uid, 'rejected');
  const left = await pendingCount();
  await editText(chatId, messageId,
    `❌ <b>Declined #${orderId}</b> — ${(REJECT_REASONS[reasonKey] || REJECT_REASONS.other).admin}\n` +
    `@${esc(o.username)} ${esc(midLabel(o.machine_id))}\n` +
    `${left ? `📥 ${left} request(s) left in queue.` : '🎉 Queue is clear.'}`);
  // The buyer was watching a live status message that said "Pending — you're
  // #N in line". approve() edits it; reject() never did, so a declined buyer
  // was left with two contradictory messages in the same chat: a pending
  // status that never resolves, and a refusal underneath it.
  if (o.status_msg_id) {
    await editText(o.chat_id || o.uid, o.status_msg_id,
      `🔴 <b>ትዕዛዝ #${o.id} አልተረጋገጠም · Order declined</b>\n\n` +
      '⬇️ ምክንያቱና ምን ማድረግ እንዳለብዎ ከታች ነው።\n<i>The reason and what to do are in the message below.</i>');
  }
  // And it was a dead end: no reason, no way to retry, no way to reach a human
  // — at the single worst moment in the product, where someone believes they
  // have paid. Give the usual causes and two buttons out.
  if (o.chat_id) {
    const reason = REJECT_REASONS[reasonKey] || REJECT_REASONS.other;
    await sendText(o.chat_id,
      '⚠️ <b>ክፍያዎን ማረጋገጥ አልቻልንም · We could not confirm your payment</b>\n' +
      `🧾 ትዕዛዝ / Order: <b>#${o.id}</b> · ETB ${money(o.amount_etb || PRICE_ETB)}\n\n` +
      '<b>ምክንያት · Reason</b>\n' + reason.buyer + '\n\n' +
      '<b>ምን ያድርጉ · What to do</b>\n' +
      '• ትክክለኛውን ስክሪንሾት እዚሁ ይላኩ — ትዕዛዙ እንደገና ይታያል።\n<i>  Send the correct screenshot here — the order is checked again.</i>\n' +
      '• ከፍለው ስህተት መስሎ ከታየዎት ይጻፉልን — እናስተካክላለን።\n<i>  Paid and think this is a mistake? Message us — we will sort it out.</i>',
      [[{ text: '🔄 እንደገና ልሞክር · Try again', callback_data: 'pay:proof' }],
       [{ text: '💬 ድጋፍ · Contact support', url: SUPPORT_URL }]]);
  }
  await answerCb(cbId, '❌ Declined');
  log('warn', 'order_rejected', { orderId, mid: o.machine_id, uid: o.uid });
}

// ── callback handler ────────────────────────────────────────────────────────
async function handleCallback(cb) {
  const data = cb.data || '';
  const cbId = cb.id;
  const fromUser = cb.from || {};
  const fromUid = String(fromUser.id || '');
  const chat = cb.message || { chat: {} };
  const chatId = chat.chat && chat.chat.id;
  const messageId = chat.message_id;

  // admin-only gates
  if (data.startsWith('approve:') || data.startsWith('approvef:') || data.startsWith('reject:') || data.startsWith('rej:') || data.startsWith('admin:')) {
    if (!isAdmin(fromUid)) { await answerCb(cbId, '🔒 Admin only'); return; }
    // Admin cards, exports, and revoke actions can contain full bearer keys or
    // buyer data; never render them into a group chat.
    if (!isPrivateChat(chatId, fromUid)) {
      await answerCb(cbId, '🔒 Admin actions are private-chat only.');
      return;
    }
  }

  if (data === 'help:mid') {
    await answerCb(cbId, '');
    await sendText(chatId, midHelpText());
    return;
  }

  // referral (buyer side): private chat only
  if (data.startsWith('ref:')) {
    if (!isPrivateChat(chatId, fromUid)) {
      await answerCb(cbId, '🔒 በግል ቻት ይቀጥሉ · Continue in a private chat');
      return;
    }
    await handleRefCallback(data, cbId, fromUid, chatId, messageId);
    return;
  }

  // menu navigation
  if (data.startsWith('faq:')) {
    await answerCb(cbId, '');
    const topic = data.split(':')[1];
    await showFaq(chatId, messageId, topic);
    if (FAQ[topic]) { try { await addFunnel(fromUid, 'faq_' + topic); } catch (e) { /* stats only */ } }
    return;
  }

  // Plans (1.10.12): switch the plan on the pay screen; Renew / Forever from
  // a reminder (only the license's own Telegram account).
  if (data.startsWith('plan:') || data.startsWith('renew:')) {
    if (!isPrivateChat(chatId, fromUid)) { await answerCb(cbId, '🔒 በግል ቻት ይቀጥሉ · Continue in a private chat'); return; }
    await answerCb(cbId, '');
    const parts = data.split(':');
    const plan = PLANS[parts[1]] ? parts[1] : MAIN;   // (an old 'plan:forever' button: the year)
    let known = await getFsm(fromUid);
    const retired = !!(PLANS[parts[1]] && PLANS[parts[1]].old);   // a 2-months button in an old message: choose again
    if (data === 'plan:menu' || (retired && parts[0] === 'plan')) {
      const mm = known && known.mid;
      const off = await referralOffer(fromUid, mm);
      const fp = await planPrice(MAIN, off, mm);
      const mt = planMenuText(off, fp);
      const mk = planMenuKeyboard(!!(known && known.nonce), fp, off);
      const rr = await editText(chatId, messageId, mt, mk);
      if (!rr || !rr.ok) await sendText(chatId, mt, mk);
      return;
    }
    if (parts[0] === 'renew') {
      const rmid = String(parts[2] || '').toLowerCase();
      const cur = isValidMid(rmid) ? await currentLicense(rmid) : null;
      if (!cur || String(cur.uid) !== String(fromUid)) {
        await sendText(chatId, '⚠️ ይህ ፈቃድ በዚህ የቴሌግራም መለያ አልተገዛም — ይጻፉልን።\n<i>This license was not bought with this Telegram account — message us.</i>',
          [[{ text: '💬 ድጋፍ · Support', url: SUPPORT_URL }]]);
        return;
      }
      await setFsm(fromUid, { step: 'photo', mid: rmid, nonce: null, hint: 1 });
      known = await getFsm(fromUid);
    } else if (!(known && known.step === 'payout')) {
      await setFsm(fromUid, { step: 'photo', mid: known && known.mid, nonce: known && known.nonce, hint: 1 });
    }
    const mid = known && known.mid;
    if (retired) {
      const up = await planPrice(MAIN, null, mid);
      await sendText(chatId, planMenuText(null, up), planMenuKeyboard(true, up));
      return;
    }
    await setPlan(fromUid, plan);
    const offer = await referralOffer(fromUid, mid);
    const shown = planOffer(offer, plan);
    const price = await planPrice(plan, offer, mid);
    if (offer && price === shown.price) await quoteOffer(fromUid, offer);   // (the year's terms: the months follow from them)
    const pt = payText(shown, plan, price, !mid && !!(await giftFlag(fromUid)));
    const kb = payKeyboard(!!(known && known.nonce), plan);
    const r = parts[0] === 'plan' ? await editText(chatId, messageId, pt, kb) : null;
    if (!r || !r.ok) await sendText(chatId, pt, kb);
    return;
  }

  if (data.startsWith('rv:')) {
    if (!isPrivateChat(chatId, fromUid)) { await answerCb(cbId, ''); return; }
    await answerCb(cbId, '');
    const [, act, arg] = data.split(':');
    if (act === 's' && /^[1-5]$/.test(arg)) await reviewStars(fromUid, chatId, messageId, Number(arg), fromUser);
    else if (act === 'skip') {
      await reviewDone(fromUid, chatId, arg, '');
      await editText(chatId, messageId, '⏭ ተዘሏል · Skipped');
    } else if (act === 'pub' || act === 'priv') {
      const raw = await kvGet('review:' + arg);
      const r = raw ? JSON.parse(raw) : null;
      if (!r || String(r.uid) !== fromUid || r.answered) return;
      r.answered = 1; r.pub = act === 'pub';
      await kvPut('review:' + arg, JSON.stringify(r), 60 * 60 * 24 * 30);
      await editText(chatId, messageId, r.pub
        ? '🙏 እናመሰግናለን! ስንለጥፈው እዚህ እንነግርዎታለን።\n<i>Thank you! We will tell you here when it is posted.</i>'
        : '🙏 እናመሰግናለን! ለእኛ ብቻ ይቀራል።\n<i>Thank you! It stays just for us.</i>', [[MENU_BTN]]);
      await reviewToOwner(arg, r, r.pub);
    }
    return;
  }
  if (data === 'gift:start') {
    if (!isPrivateChat(chatId, fromUid)) { await answerCb(cbId, '🔒 በግል ቻት ይቀጥሉ · Continue in a private chat'); return; }
    await answerCb(cbId, '');
    await startGift(fromUid, chatId, messageId, fromUser);
    return;
  }
  if (data === 'share:start' || data === 'share:no') {
    if (!isPrivateChat(chatId, fromUid)) { await answerCb(cbId, '🔒 በግል ቻት ይቀጥሉ · Continue in a private chat'); return; }
    await answerCb(cbId, '');
    if (data === 'share:start') await askShareVideo(fromUid, chatId);
    else {
      await kvDel('share:await:' + fromUid);
      await editText(chatId, messageId, '✖ ተሰርዟል · Cancelled', [[MENU_BTN]]);
    }
    return;
  }
  if (data.startsWith('dl:')) {
    const t = data.slice(3);
    if (t === 'menu') { await answerCb(cbId, ''); await showTgDownload(chatId, messageId); return; }
    if (!TG_DL_TARGETS.some(([x]) => x === t)) { await answerCb(cbId, ''); return; }
    await answerCb(cbId, '📥 …');
    await sendTgDownload(chatId, fromUid, t);
    return;
  }
  if (data.startsWith('menu:')) {
    await answerCb(cbId, '');
    const kind = data.split(':')[1];
    if (kind === 'home') await showMenu(chatId, messageId);
    else if (kind === 'pay') {
      await kvDel('gift:on:' + fromUid);   // an ordinary purchase, not a gift
      // Opening Pay starts the purchase: the next screenshot is the order
      // (keeping a Machine ID / panel secret the bot already has).
      const known = isPrivateChat(chatId, fromUid) ? await getFsm(fromUid) : null;
      if (isPrivateChat(chatId, fromUid) && !(known && known.step === 'payout')) {
        await setFsm(fromUid, { step: 'photo', mid: known && known.mid, nonce: known && known.nonce, hint: 1 });
      }
      await setPlan(fromUid, MAIN);
      const payOffer = await referralOffer(fromUid, known && known.mid);
      const payPrice = await planPrice(MAIN, payOffer, known && known.mid);
      if (payOffer && payPrice === payOffer.price) await quoteOffer(fromUid, payOffer);
      const pt = planMenuText(payOffer, payPrice);
      const kb = planMenuKeyboard(!!(known && known.nonce), payPrice, payOffer);
      const r = await editText(chatId, messageId, pt, kb);
      // Same fallback as showMenu: an edit that fails must not leave the buyer
      // staring at an unchanged screen after tapping Pay.
      if (!r || !r.ok) await sendText(chatId, pt, kb);
    } else if (kind === 'mykey') await showMyKey(cb, chatId, messageId);
    return;
  }

  // Payment-flow callbacks are private-chat only. A stale group button must
  // never advance an FSM or attach a screenshot/order to a public chat.
  if (data.startsWith('pay:') && !isPrivateChat(chatId, fromUid)) {
    await answerCb(cbId, '🔒 በግል ቻት ይቀጥሉ · Continue in a private chat');
    await sendText(chatId, '🔒 ለግላዊነትዎ በግል ቻት ይቀጥሉ።\n<i>Please continue in a private chat so your payment details stay private.</i>');
    return;
  }

  // pay:proof start
  if (data.startsWith('pay:')) {
    await answerCb(cbId, '');
    const action = data.split(':')[1];
    if (action === 'proof') {
      // ONE message. This used to edit the tapped message AND send a second
      // one saying the same thing ("Send proof — Step 1/2" followed by "Send
      // your Machine ID (16 characters)"), so tapping "I've paid" produced two
      // near-identical prompts at once — and the second was English with no
      // way back. Editing the tapped message keeps the chat to a single
      // screen the buyer is already looking at.
      // ONE step, whoever they are: send the screenshot. No Machine ID —
      // a phone buyer gets an activation code; a panel buyer is already known.
      const known = await getFsm(fromUid);
      await setFsm(fromUid, { step: 'photo', mid: known && known.mid, nonce: known && known.nonce, photo_key: null, hint: 1 });
      await addFunnel(fromUid, 'proof_start');
      const t =
        '📸 <b>የክፍያውን ስክሪንሾት እዚሁ ይላኩ</b> — ፎቶ ወይም ፋይል፣ ያ ብቻ ነው።\n' +
        '<i>Send the payment screenshot right here — photo or file, that is all.</i>' +
        (known && known.mid && !suspiciousMid(known.mid) ? '\n\n🖥 ኮምፒውተርዎ ተገናኝቷል ✅ <i>Your computer is connected.</i>' : '');
      const kb = [[{ text: '⬅ ተመለስ · Back', callback_data: 'proof:cancel' }]];
      const r = await editText(chatId, messageId, t, kb);
      if (!r || !r.ok) await sendText(chatId, t, kb);
    }
    return;
  }

  // proof: callbacks
  if (data.startsWith('proof:')) {
    const action = data.split(':')[1];
    if (action === 'cancel') {
      // Answer FIRST. Telegram spins the button until the callback query is
      // answered; none of the buyer-facing branches did this, so every buyer
      // button sat "loading" for ~30s even when it had worked.
      await answerCb(cbId, '⬅');
      await setFsm(fromUid, null);
      await showMenu(chatId, messageId);
      return;
    }
    if (action === 'mykey') { await answerCb(cbId, ''); await showMyKey(cb, chatId, messageId); return; }
    // "I have joined" on the post-purchase prompt. Re-checks live rather than
    // trusting the button press — joining takes a second, and people do tap
    // before it lands, so an instant re-read would produce a false "no".
    if (action === 'grp-check') {
      const member = await isGroupMember(fromUid);
      if (member === true) {
        await markGroupJoined(fromUid);
        const jobsLink = groupTopicLink(GROUP_TOPICS.jobs);
        const kb = GROUP_TOPICS.jobs
          ? [[{ text: '🎬 ስራዎች · Open the Jobs topic', url: jobsLink }]]
          : null;
        await answerCb(cbId, '✅ ተግባርላለሁ · Confirmed');
        await editText(chatId, messageId, JOINED_TEXT, kb);
      } else if (member === false) {
        await answerCb(cbId, '👥 ግሩን አልገቡም · Not in the group yet');
        await sendText(chatId,
          '👥 እስካሁን በግሩኑ አይወሉም። ከላይ ያለውን አዝና ይግቡ፣ ከዚያ እነገራለሁ።\n' +
          '<i>Not in the group yet. Tap the button above, join, then press it again.</i>',
          JOIN_PROMPT_KB);
      } else {
        await answerCb(cbId, '⚠️ ማረጋገጥ አልተቻለም · Could not verify');
      }
      return;
    }
    if (action === 'yes') {
      // "Yes, this picture is my payment" (it arrived outside a purchase).
      await answerCb(cbId, '');
      if (!isPrivateChat(chatId, fromUid)) return;
      const s = await getFsm(fromUid);
      if (s && s.step === 'proof_ask' && s.photo_key) {
        await addFunnel(fromUid, 'screenshot_sent');
        let meta = {};
        try { meta = JSON.parse((await kvGet('proofmeta:' + fromUid)) || '{}'); } catch (e) { /* none */ }
        await placeOrder(fromUid, chatId, fromUser.username || fromUser.first_name || '', true, { ...s, meta });
      }
      return;
    }
    if (action === 'confirm') {
      if (!isPrivateChat(chatId, fromUid)) {
        await answerCb(cbId, '🔒 በግል ቻት ይቀጥሉ · Continue in a private chat');
        await sendText(chatId, '🔒 ትዕዛዙን በግል ቻት ያረጋግጡ።\n<i>Please confirm the order in a private chat.</i>');
        return;
      }
      await answerCb(cbId, '');
      const s = await getFsm(fromUid);
      if (s && s.step === 'confirm' && s.mid) {
        await completeProof(fromUid, chatId, fromUser.username || fromUser.first_name || '', isPrivateChat(chatId, fromUid));
      }
      return;
    }
    return;
  }

  // admin:
  if (data.startsWith('admin:')) {
    const parts = data.split(':');
    const action = parts[1];
    // Money, broadcast, export and license-killing buttons need the PIN (when
    // one is set) and are always written to the audit log.
    const SENSITIVE = {
      export: 'Export customers (all keys)', 'sales-export': 'Export sales',
      'bcast-send': 'Send a broadcast', 'ref-toggle': 'Referral ON/OFF',
      'ref-paid': 'Mark a reward paid', 'partner-paid': 'Mark a partner paid',
      'partner-del-yes': 'Delete a partner', 'partner-reset-yes': 'Move a partner to a new account',
      revoke: 'Revoke a license', unrevoke: 'Restore a license',
      'revoke-mid': 'Revoke a license', 'unrevoke-mid': 'Restore a license',
    };
    if (SENSITIVE[action]) {
      if (!(await requireUnlock(fromUid, chatId, cbId, SENSITIVE[action]))) return;
      await audit(fromUid, action, parts.slice(2).join(':'));
    }
    if (action === 'panel') await adminPanel(chatId, messageId);
    else if (action === 'sec') { await answerCb(cbId, ''); await adminSection(chatId, messageId, String(parts[2] || '')); }
    else if (action === 'audit') await adminAudit(chatId);
    else if (action === 'queue' || action === 'pending') await adminQueue(chatId, messageId, cbId, 0);
    else if (action === 'queuep') await adminQueue(chatId, messageId, cbId, parseInt(parts[2] || '0', 10));
    else if (action === 'history') await adminHistory(chatId, messageId, cbId, 0);
    else if (action === 'histp') await adminHistory(chatId, messageId, cbId, parseInt(parts[2] || '0', 10));
    else if (action === 'revoke' || action === 'unrevoke') {
      await revokeOrder(chatId, parts[2], action === 'revoke');
      await answerCb(cbId, action === 'revoke' ? '🚫 Key revoked' : '♻ Key restored');
      // Redraw the card. Without this the order still reads APPROVED with a
      // Revoke button under it after a successful revoke, so the action looks
      // like it did nothing even though the key is already dead.
      await adminDetail(chatId, null, null, parts[2]);
    }
    else if (action === 'revoke-mid' || action === 'unrevoke-mid') {
      await revokeMid(chatId, parts[2], action === 'revoke-mid');
      await answerCb(cbId, action === 'revoke-mid' ? '🚫 Key revoked' : '♻ Key restored');
    }
    else if (action === 'detail') await adminDetail(chatId, messageId, cbId, parts[2]);
    else if (action === 'find' && isValidMid(parts[2])) { await answerCb(cbId, ''); await adminFind(chatId, parts[2].toLowerCase()); }
    else if (action === 'findask') {
      await kvDel('move:await:' + fromUid);
      await kvPut('find:await:' + fromUid, '1', 900);
      await answerCb(cbId, 'Send the Machine ID');
      await sendText(chatId, '🔍 <b>Find a customer</b>\n\nSend me their Machine ID (they copy it from the bottom of the panel). <i>/start to cancel.</i>');
    }
    else if (action === 'move' && isValidMid(parts[2])) {
      if (!(await requireUnlock(fromUid, chatId, cbId, 'Move a license'))) return;
      await kvDel('find:await:' + fromUid);
      await kvPut('move:await:' + fromUid, parts[2].toLowerCase(), 900);
      await answerCb(cbId, 'Send the new Machine ID');
      await sendText(chatId,
        `🔁 <b>Move the license from</b> <code>${esc(parts[2].toLowerCase())}</code>\n\n` +
        'Send me the NEW computer\'s Machine ID. The old key stops working and the buyer gets the new key here in the bot.\n' +
        '<i>/start to cancel.</i>');
    }
    else if (action === 'gift' && isValidMid(parts[2])) { await answerCb(cbId, ''); await giveKey(chatId, fromUid, parts[2], ''); }
    else if (action === 'help') { await answerCb(cbId, ''); await adminHelp(chatId); }
    else if (action === 'retry-delivery') {
      await approve(chatId, messageId, parts[2], cbId);
      await adminDetail(chatId, null, null, parts[2]);
    }
    else if (action === 'sales') await adminSales(chatId, messageId);
    else if (action === 'usage') await adminUsage(chatId, messageId, parseInt(parts[2] || '7', 10));
    else if (action === 'trials') await adminTrials(chatId, messageId, Math.max(0, parseInt(parts[2] || '0', 10) || 0));
    else if (action === 'trialsold') await adminTrialsOld(chatId, messageId, Math.max(0, parseInt(parts[2] || '0', 10) || 0));
    else if (['tgok', 'tgno', 'tgblk', 'tgunb', 'tgadd', 'tmin', 'tstart', 'tdays', 'ttoggle'].includes(action)) {
      await adminTrialAction(chatId, messageId, cbId, fromUid, action, parts[2]);
    }
    else if (action === 'tgcard') { await answerCb(cbId, ''); await adminTrialCard(chatId, messageId, String(parts[2] || '').toLowerCase()); }
    // 1.94.7: from a problem report / feedback — the card as a NEW message (it
    // used to replace the report, and its error text was gone)
    else if (action === 'tgcardn') { await answerCb(cbId, ''); await adminTrialCard(chatId, 0, String(parts[2] || '').toLowerCase()); }
    else if (action === 'tgmsg') {
      const tmid = String(parts[2] || '').toLowerCase();
      const tg = isValidMid(tmid) ? await trialGrant(tmid) : null;
      if (!tg || !tg.uid) {
        await answerCb(cbId, 'No Telegram account is linked to that computer');
      } else {
        await kvPut('tmsg:await:' + fromUid, tmid, 900);
        await answerCb(cbId, 'Write the message');
        await sendText(chatId,
          `✉️ <b>Message to ${esc(tg.name || tg.uid)}</b>\n\n` +
          'Send me the text now — it goes to them from the bot. <i>Changed your mind? Send /start.</i>');
      }
    }
    else if (action === 'tgq') { await answerCb(cbId, ''); await adminTrialConfirm(chatId, messageId, parts[2], String(parts[3] || '').toLowerCase()); }
    else if (action === 'export') await adminExport(chatId, messageId, cbId);
    else if (action === 'broadcast') {
      await kvPut('bcast:await:' + fromUid, '1', 900);
      await answerCb(cbId, 'Compose broadcast');
      await sendText(chatId,
        '📣 <b>Broadcast</b>\n\nSend me the <b>exact message</b> for every customer (their DM with this bot).\n' +
        'You will see a <b>preview</b> with Send / Cancel before anything goes out.\n\n' +
        '<i>Only buyers receive it — admins are skipped. Changed your mind? Send /start.</i>');
    }
    else if (action === 'genna') {
      const a = parts[2];
      if (a === 'on' || a === 'off') { await setSetting('genna_on', a === 'on' ? '1' : '0'); await audit(fromUid, 'genna_' + a); }
      await answerCb(cbId, a === 'post' ? 'Preview' : '');
      if (a === 'post') await draftGroupPost(chatId, gennaPostDraft(await getSettings()));
      else await adminGenna(chatId, messageId);
    }
    else if (action === 'gpost') { await answerCb(cbId, 'Send the post'); await askGroupPost(fromUid, chatId); }
    else if (action === 'gp-go' || action === 'gp-pin') await postGroupDraft(chatId, messageId, cbId, fromUid, parts[2], action === 'gp-pin');
    else if (action === 'gp-no') {
      await kvDel('gpost:' + parts[2]);
      await answerCb(cbId, 'Cancelled');
      await editText(chatId, messageId, '✖ <b>Cancelled</b> — nothing was posted.');
    }
    else if (action === 'ann' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(parts[2] || '')) {
      await answerCb(cbId, '');
      await draftGroupPost(chatId, { k: 'text', ver: parts[2], html: versionPostHtml(parts[2], '') });
    }
    else if (action === 'ann-note') {
      const raw = await kvGet('gpost:' + parts[2]);
      const d = raw ? JSON.parse(raw) : null;
      if (!d || !d.ver) { await answerCb(cbId, 'Expired — tap the version button again'); }
      else {
        await kvPut('gann:await:' + fromUid, parts[2] + '|' + d.ver, 900);
        await answerCb(cbId, 'Write what is new');
        await sendText(chatId, '✏️ <b>What is new in v' + esc(d.ver) + '?</b>\n\nSend one short line per change, in simple Amharic. ' +
          'Each line gets a ✨. You will see the post again before it goes out. <i>/start to cancel.</i>');
      }
    }
    else if (action === 'rvok' || action === 'rvno') await postReview(chatId, messageId, cbId, fromUid, parts[2], action === 'rvok');
    else if (action === 'sv-ok' || action === 'sv-no') await decideShareVideo(chatId, messageId, cbId, fromUid, parts[2], action === 'sv-ok');
    else if (action === 'bcast-send') await startBroadcast(chatId, messageId, cbId, parseInt(parts[2] || '0', 10), parts[3] || 'all');
    else if (action === 'bcast-cancel') await cancelBroadcast(chatId, messageId, cbId, parseInt(parts[2] || '0', 10));
    else if (action === 'sales-export') await adminSalesExport(chatId, cbId);
    else if (action === 'ref') await adminReferrals(chatId, messageId);
    else if (action === 'group') await adminGroup(chatId, messageId, cbId);
    else if (action === 'jobs-toggle') {
      const on = await jobsEnabled();
      if (!on && (!SUPPORT_GROUP || !GROUP_TOPICS.jobs || !JOB_CHANNELS.length)) {
        await answerCb(cbId, 'Set AMH_SUPPORT_GROUP, jobs:<topic id> in AMH_GROUP_TOPICS and AMH_JOB_CHANNELS first');
      } else {
        await setSetting('jobs_feed', on ? '0' : '1');
        await answerCb(cbId, on ? '⚪ Jobs feed OFF' : '🟢 Jobs feed ON');
        await adminSection(chatId, messageId, 'settings');
      }
    }
    else if (action === 'topics-close') await adminTopicsGeneral(chatId, cbId, fromUid, true);
    else if (action === 'topics-open') await adminTopicsGeneral(chatId, cbId, fromUid, false);
    else if (action === 'ref-toggle') {
      const on = refTerms(await getSettings()).on;
      try {
        await setSetting('referral_enabled', on ? '0' : '1');
        await answerCb(cbId, on ? '⚪ Referrals OFF' : '🟢 Referrals ON');
      } catch (e) {
        await answerCb(cbId, '⚠️ Run npm run migrate first');
      }
      await adminReferrals(chatId, messageId);
    }
    else if (action === 'ref-pay') await adminRefPayList(chatId, messageId);
    else if (action === 'ref-paid') await adminRefMarkPaid(chatId, messageId, cbId, parts.slice(2).join(':'));
    else if (action === 'ref-ask') {
      const askTo = await recipientOf(parts.slice(2).join(':'));
      if (!askTo) {
        await answerCb(cbId, 'Not connected yet — send them the private link (📨 Links)');
        return;
      }
      await sendText(askTo,
        '🎁 <b>ሽልማት አለዎት!</b> እንድንልክልዎ የባንክ አካውንትዎን ያስመዝግቡ።\n' +
        '<i>You have a referral reward waiting — add your bank account so we can send it.</i>',
        [[{ text: '🏦 የክፍያ አካውንት · Payout account', callback_data: 'ref:payout' }]]);
      await answerCb(cbId, '📩 Asked for their account');
    }
    else if (action === 'partners') await adminPartners(chatId, messageId, parseInt(parts[2] || '0', 10) || 0);
    else if (action === 'partner-toggle') {
      const pp = await partnerByCode(parts[2]);
      if (pp) {
        await DB.prepare('UPDATE partners SET active = ? WHERE code = ?').bind(pp.active ? 0 : 1, pp.code).run();
        await answerCb(cbId, pp.active ? `⏸ ${pp.code} paused` : `▶ ${pp.code} resumed`);
        if (parts[4] === 'tell' && pp.uid) {
          await sendText(pp.uid, pp.active
            ? '⏸ የአጋር ሊንክዎ ለጊዜው ቆሟል — አዲስ ገዢዎች ቅናሽ አያገኙም። ያገኙት ሽልማት አይጠፋም።\n' +
              '<i>Your partner link is paused for now — new buyers get no discount. Rewards you already earned are kept.</i>'
            : '▶ የአጋር ሊንክዎ እንደገና ይሰራል! ማጋራት ይችላሉ።\n<i>Your partner link is active again — you can share it.</i>',
          [[{ text: '🤝 የአጋር ገጽ · Partner page', callback_data: 'ref:invite' }]]);
        }
      }
      if (parts[3] === 'card' && pp) await adminPartnerCard(chatId, messageId, pp.code);
      else await adminPartners(chatId, messageId);
    }
    else if (action === 'partner-pause') {
      const c = parts[2];
      await sendText(chatId,
        `⏸ <b>Pause ${esc(c)}?</b>\n\nNew people get no discount through the link and no new sales are credited. ` +
        'Rewards already earned stay owed. Anyone who saw the price in the last 48 h still gets it.',
        [[{ text: '⏸ Pause & tell them', callback_data: `admin:partner-toggle:${c}:card:tell` }],
          [{ text: '⏸ Pause quietly', callback_data: `admin:partner-toggle:${c}:card` }],
          [{ text: '✖ Cancel', callback_data: `admin:partner:${c}` }]]);
    }
    else if (action === 'partner') await adminPartnerCard(chatId, messageId, parts[2]);
    else if (action === 'partner-pay') await adminPartnerPay(chatId, messageId, cbId, parts[2], null);
    else if (action === 'partner-paid') await adminPartnerPay(chatId, messageId, cbId, parts[2], parseInt(parts[3] || '-1', 10));
    else if (action === 'partner-del') await adminPartnerDelete(chatId, messageId, parts[2], false);
    else if (action === 'partner-del-yes') await adminPartnerDelete(chatId, messageId, parts[2], true);
    else if (action === 'partner-msg') {
      const pp = await partnerByCode(parts[2]);
      if (pp && !pp.uid) {
        await answerCb(cbId, 'Not connected yet — send the private link first');
      } else if (pp) {
        await kvPut('pmsg:await:' + fromUid, pp.code, 900);
        await answerCb(cbId, 'Write the message');
        await sendText(chatId,
          `✉️ <b>Message to ${esc(pp.code)}</b>${pp.tg_username ? ' (' + esc(pp.tg_username) + ')' : ''}\n\n` +
          'Send me the text now — it goes to them from the bot. <i>Changed your mind? Send /start.</i>\n' +
          `<i>Shortcut: /pmsg ${esc(pp.code)} your text</i>`);
      }
    }
    else if (action === 'partner-report') {
      const pp = await partnerByCode(parts[2]);
      const sent = pp ? await sendPartnerStatement(pp, new Date().toISOString().slice(0, 7)) : false;
      await answerCb(cbId, sent ? '📊 Report sent to the partner' : 'Not connected yet — nothing sent');
    }
    else if (action === 'partner-sales') await adminPartnerSales(chatId, parts[2]);
    else if (action === 'partner-help') {
      const c = esc(parts[2]);
      await sendText(chatId,
        `⚙ <b>${c}</b> — commands\n\n` +
        `📝 Private note: <code>/partnernote ${c} your note</code> (<code>-</code> clears it)\n` +
        `📋 Terms: <code>/partnerterms ${c} 300 200 20 400</code>\n` +
        `✏️ Rename: <code>/partnername ${c} New name</code>\n` +
        `🏦 Bank for them: <code>/partnerbank ${c} CBE 1000123456789 Name</code> (<code>-</code> clears it)\n` +
        `✉️ Message: <code>/pmsg ${c} your text</code>\n` +
        `📋 This card: <code>/partnerinfo ${c}</code>`,
        [[{ text: `📋 ${parts[2]}`, callback_data: `admin:partner:${parts[2]}` }]]);
    }
    else if (action === 'partner-reset') {
      await sendText(chatId,
        `♻ <b>Move ${esc(parts[2])} to a new phone/account?</b>\n\n` +
        'Their current Telegram account is disconnected and you get a NEW private link to send them. ' +
        'Sales and money owed are kept.',
        [[{ text: '✅ Yes, new private link', callback_data: `admin:partner-reset-yes:${parts[2]}` },
          { text: '✖ Cancel', callback_data: `admin:partner:${parts[2]}` }]]);
    }
    else if (action === 'partner-reset-yes') await adminPartnerReset(chatId, parts[2]);
    else if (action === 'partner-links') {
      const pp = await partnerByCode(parts[2]);
      if (pp) await sendPartnerLinks(chatId, pp, false);
    }
    else if (action === 'ref-announce') {
      await answerCb(cbId, 'Preview below');
      await draftBroadcast(chatId, referralAnnouncement(refTerms(await getSettings())));
    }
    // Stop the loading spinner for screens that did not answer themselves (a
    // second answer is rejected by Telegram and ignored by safeSend).
    await answerCb(cbId, '');
    return;
  }

  // approve:id / reject:id. A flagged order (reused or forwarded screenshot)
  // needs a second, deliberate tap: "the money is in my bank".
  if (data.startsWith('approve:') || data.startsWith('approvef:')) {
    const forced = data.startsWith('approvef:');
    const orderId = data.split(':')[1];
    if (!forced) {
      let flag = null;
      try {
        const f = await DB.prepare('SELECT proof_flag FROM orders WHERE id=?').bind(orderId).first();
        flag = f && f.proof_flag;
      } catch (e) { /* 0020 not applied */ }
      if (flag) {
        await answerCb(cbId, '⚠️ Flagged order — check below');
        await sendText(chatId,
          `🚨 <b>Order #${esc(orderId)} is flagged</b>\n${esc(flag)}\n\n` +
          '👉 Open your <b>bank app</b> and check the money really arrived before approving.',
          [[{ text: '✅ The money is in my bank — approve', callback_data: `approvef:${orderId}` }],
           [{ text: '❌ Decline', callback_data: `reject:${orderId}` }]]);
        return;
      }
    }
    await audit(fromUid, forced ? 'approve_flagged' : 'approve', '#' + orderId);
    await approve(chatId, messageId, orderId, cbId);
    return;
  }
  if (data.startsWith('reject:')) {
    // Ask WHY before declining — the buyer needs it more than we do.
    const orderId = data.split(':')[1];
    await editKeyboard(chatId, messageId, rejectReasonKeyboard(orderId));
    await answerCb(cbId, 'Pick a reason');
    return;
  }
  if (data.startsWith('rej:')) {
    const [, reasonKey, orderId] = data.split(':');
    await audit(fromUid, 'decline', '#' + orderId + ' ' + reasonKey);
    await reject(chatId, messageId, orderId, cbId, reasonKey);
    return;
  }

  await answerCb(cbId, '');
}

function isPrivateChat(chatId, uid) {
  return String(chatId) === String(uid);
}

// ── newest published release (update-available notice) ─────────────────────
// One cached answer for every customer: 'latest:release' (1 h) is what callers
// get; 'latest:last' (no expiry) is the last good answer, served when GitHub is
// unreachable; 'latest:fail' (5 min) stops a GitHub outage turning into a
// request per customer. Only a plain x.y.z version and our own install page are
// ever returned, never text taken from the release body.
const RELEASES_API = 'https://api.github.com/repos/kaleb21-19/amharic_caption/releases/latest';
// 2026-11-21: the owner's panel kept being told 1.94.29 while GitHub's latest
// was 1.94.32 for hours - GitHub's API refuses unauthenticated callers past
// 60 requests an hour per address, and Cloudflare's addresses are shared, so
// the lookup failed and the last good answer was served forever. When the API
// refuses, the plain release page is used instead (no such limit): its
// redirect names the newest tag, and the update packages are found by their
// fixed names on our own release (size from a HEAD request).
const RELEASES_PAGE = 'https://github.com/kaleb21-19/amharic_caption/releases/latest';
async function releaseFromPage() {
  const ua = { 'User-Agent': 'amharic-captions-worker' };
  const res = await fetch(RELEASES_PAGE, { method: 'HEAD', redirect: 'manual', headers: ua });
  const loc = String((res.headers && res.headers.get('location')) || '');
  const m = /^https:\/\/github\.com\/kaleb21-19\/amharic_caption\/releases\/tag\/(v\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(loc);   // our own release page only
  if (!m) return null;
  const tag = m[1], assets = [];
  for (const t of UPDATE_TARGETS) {
    const name = 'amharic-captions-update-' + t + '.zip';
    const url = UPDATE_URL_PREFIX + tag + '/' + name;
    try {
      const h = await fetch(url, { method: 'HEAD', headers: ua });       // follows on to the file host
      const size = Number(h.headers.get('content-length'));
      if (h.ok && Number.isInteger(size) && size > 0) {
        assets.push({ name, size, browser_download_url: url },
          { name: name + '.sha256', size: 1, browser_download_url: url + '.sha256' });
      }
    } catch (e) {}
  }
  return { tag_name: tag, assets };
}
async function latestRelease() {
  const cached = await kvGet('latest:release');
  if (cached) { try { return JSON.parse(cached); } catch (e) {} }
  let out = null;
  if (!(await kvGet('latest:fail'))) {
    try {
      let rel = null;
      try {
        const res = await fetch(RELEASES_API, {
          headers: { 'User-Agent': 'amharic-captions-worker', Accept: 'application/vnd.github+json' },
        });
        if (res.ok) rel = await res.json();
        else log('warn', 'latest_release_api_refused', { status: res.status });
      } catch (e) {
        log('warn', 'latest_release_api_failed', { err: String((e && e.message) || e) });
      }
      if (!rel) rel = await releaseFromPage();
      if (rel) {
        const v = String((rel && rel.tag_name) || '').replace(/^v/, '');
        if (/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(v)) {
          out = { version: v, url: APP_SITE_URL + '/install/' };
          const update = await releaseUpdates(rel, v);
          if (update) out.update = update;
        }
      }
    } catch (e) {
      log('warn', 'latest_release_fetch_failed', { err: String((e && e.message) || e) });
    }
  }
  if (out) {
    await kvPut('latest:release', JSON.stringify(out), 3600);
    await kvPut('latest:last', JSON.stringify(out));
    return out;
  }
  await kvPut('latest:fail', '1', 300);
  const last = await kvGet('latest:last');
  if (last) { try { return JSON.parse(last); } catch (e) {} }
  return null;
}

// ── CORS allow-list ─────────────────────────────────────────────────────────
// ALLOWED_ORIGIN (env AMH_ALLOWED_ORIGIN, comma-separated). DEFAULT IS
// FAIL-CLOSED: unset => no Access-Control-Allow-Origin header, so browser
// callers cannot read cross-origin responses. CEP panels should use the
// explicit `null` origin in AMH_ALLOWED_ORIGIN.
function corsFor(request) {
  const base = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Api-Key',
  };
  const list = (ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return base; // no allow-origin → browser blocks reads
  const origin = request.headers.get('Origin') || '';
  if (list.includes('*')) return { ...base, 'Access-Control-Allow-Origin': '*' };
  if (origin && list.includes(origin)) {
    return { ...base, 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  }
  return base; // no allow-origin header → the browser blocks cross-origin reads
}

// ── entry point: webhook ────────────────────────────────────────────────────
// ── the "/" command menu ────────────────────────────────────────────────────
// The list behind the Menu button and "/" used to live only in @BotFather and
// had drifted to a single "invite" entry — customers tapping Menu saw nothing
// else (and invite is off while referrals are off). The bot now owns the list:
// a cron tick compares it with what was last sent and calls setMyCommands only
// when it changed, so a deploy or the referral switch updates it within a minute.
async function botCommands() {
  const cmds = [
    // 2026-12-23 (owner: "too many menus"): the app is the one menu; the
    // "/" list keeps only what people type. /download, /buy, /share, /support
    // and /gift still work when typed.
    { command: 'start', description: 'ዋና ገጽ · Home' },
    { command: 'mykey', description: 'ቁልፌ · My key' },
    { command: 'help', description: 'ጥያቄዎች · Questions' },
  ];
  try {
    if (refTerms(await getSettings()).on) cmds.push({ command: 'invite', description: 'ጓደኛ ይጋብዙ · Invite friends' });
  } catch (e) { /* settings unavailable: base list */ }
  return cmds;
}
// The bot's first look (2026-12-23, owner: "very professional"): the text in an
// empty chat before START (description, 512 max) and on the profile / when the
// bot is shared (short description, 120 max). Kept here, synced with the
// commands, so the free minutes it promises are always the live setting.
function botProfile(settings) {
  const t = trialTerms(settings || {});
  const free = t.on ? `🎁 ${t.minutes} ደቂቃ በነጻ ይሞክሩ\n` : '';
  const description =
    '🎬 አማርኛ ካፕሽን ፕሮ — የአማርኛ ካፕሽን በደቂቃዎች\n\n' +
    'ንግግሩ በራሱ ወደ አማርኛ ጽሑፍ ይቀየራል።\n' +
    '✅ Premiere Pro · After Effects · CapCut · DaVinci Resolve\n' +
    '✅ ያለ ኢንተርኔት ይሠራል\n' + free +
    '\n👇 START ን ይጫኑ\n\n' +
    'Amharic captions in minutes, offline.' + (t.on ? ` Try ${t.minutes} minutes free.` : '');
  const short = 'የአማርኛ ካፕሽን በደቂቃዎች · Premiere · CapCut · DaVinci' +
    (t.on ? ` · ${t.minutes} ደቂቃ በነጻ` : '') + ' · amhariccaption.com';
  return { description: description.slice(0, 512), short: short.slice(0, 120) };
}
async function syncBotCommands() {
  const cmds = await botCommands();
  let prof = null;
  try { prof = botProfile(await getSettings()); } catch (e) { /* base */ }
  const sig = 'app1|' + cmds.map((c) => c.command + '=' + c.description).join('|') +
    (prof ? '#' + prof.description + '#' + prof.short : '');
  let have = '';
  try { have = (await getSettings()).bot_commands || ''; } catch (e) { return; }
  if (have === sig) return;
  const r = await safeSend(tg(TOKEN, 'setMyCommands', { commands: cmds }));
  if (!(r && r.ok)) { log('warn', 'set_commands_failed', { err: r && r.description }); return; }
  await safeSend(tg(TOKEN, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'App', web_app: { url: APP_URL } } }));
  if (prof) {
    const d = await safeSend(tg(TOKEN, 'setMyDescription', { description: prof.description }));
    const sd = await safeSend(tg(TOKEN, 'setMyShortDescription', { short_description: prof.short }));
    if (!(d && d.ok && sd && sd.ok)) { log('warn', 'set_profile_failed', { err: (d && d.description) || (sd && sd.description) }); return; }
  }
  try { await setSetting('bot_commands', sig); } catch (e) { /* retried next tick */ }
  log('info', 'bot_commands_synced', { commands: cmds.map((c) => c.command).join(',') });
}

export default {
  async fetch(request, env) {
    initEnv(env);
    const url = new URL(request.url);

    // GET /setwebhook?url=... helper (also acts as health check)
    // The Genna banner for the group post (designed for the brand; served here so Telegram can fetch it).
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/brand/genna.jpg') {
      const bin = Uint8Array.from(atob(GENNA_JPG_B64), (c) => c.charCodeAt(0));
      return new Response(request.method === 'HEAD' ? null : bin, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' } });
    }
    if (request.method === 'GET' && (url.pathname === '/app' || url.pathname === '/app/')) {
      return new Response(APP_HTML, { headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://telegram.org; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https://amhariccaption.com data:; media-src https://amhariccaption.com; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org",
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      } });
    }
    if (request.method === 'GET' && url.pathname === '/ok') {
      return new Response('ok', { status: 200 });
    }
    if (request.method === 'GET' && url.pathname === '/ready') {
      const missing = [];
      if (!TOKEN) missing.push('AMH_TG_TOKEN');
      if (!ADMIN_ID) missing.push('AMH_ADMIN_ID');
      if (!WEBHOOK_SECRET) missing.push('AMH_WEBHOOK_SECRET');
      if (API_KEY_REQUIRED && !API_KEY) missing.push('AMH_API_KEY');
      if (!SECRET) missing.push('AMH_SECRET');
      if (!SIGN_KEY) missing.push('AMH_LICENSE_SIGNING_KEY');
      if (!DB) missing.push('DB');
      if (!CACHE) missing.push('AMH_KV');
      if (!missing.length && !(await licenseServicesReady())) {
        missing.push('license crypto preflight');
      }
      if (missing.length) {
        return new Response(JSON.stringify({ ok: false, missing }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // ── Extension API ──────────────────────────────────────────────────────
    // CORS for extension calls. CEP panels run from file:// origins, which the
    // browser exposes as "Origin: null"; deployments should explicitly include
    // that origin in AMH_ALLOWED_ORIGIN.
    const corsHeaders = corsFor(request);
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
      status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders },
    });
    // Rate limiting: at most `max` hits per `ttl`-second fixed window.
    //
    // This is backed by D1, not KV. The KV version wrote a marker on every
    // request that PASSED the check (not only the ones it blocked), so ordinary
    // panel polling — ping/trial/validate, 4 markers at 60 s each — is what
    // actually burned the 1,000 puts/day free-tier allowance, not abuse. It
    // also failed CLOSED on write failure, so while KV was over quota and
    // returning 429 these endpoints rejected EVERY caller, not just abusers.
    // And it never really enforced anything: KV is eventually consistent
    // (~60 s), so parallel requests read the same stale marker and all got
    // through anyway. Migration 0007 moved the analogous trial counter into
    // SQL for exactly that reason; see migration 0021.
    const rlHit = async (k, max, ttl) => {
      const now = Math.floor(Date.now() / 1000);
      const end = now + ttl;
      try {
        // One atomic upsert: an expired window resets n to 1 and rolls the
        // deadline forward in the same statement, so concurrent callers cannot
        // race a read-then-write the way the KV version did.
        await DB.prepare(
          `INSERT INTO rl_counters (k, n, window_end) VALUES (?, 1, ?)
           ON CONFLICT(k) DO UPDATE SET
             n          = CASE WHEN rl_counters.window_end <= ? THEN 1 ELSE rl_counters.n + 1 END,
             window_end = CASE WHEN rl_counters.window_end <= ? THEN ? ELSE rl_counters.window_end END`
        ).bind(k, end, now, now, end).run();
        const row = await DB.prepare('SELECT n FROM rl_counters WHERE k = ?').bind(k).first();
        return (row ? row.n : 1) > max;
      } catch (e) {
        // Still fail closed, but this can now only happen if D1 itself is
        // unreachable, and the log says so instead of blaming a KV quota.
        log('error', 'rate_limit_db_failed', { key: String(k), message: String((e && e.message) || e) });
        return true;
      }
    };
    // Marker-style limiter (one hit per window) is exactly a max of 1.
    const rateLimited = (k, ttl) => rlHit(k, 1, ttl);
    const clientIp = () => request.headers.get('CF-Connecting-IP') || '0.0.0.0';
    if (request.method === 'POST' && (url.pathname === '/api/app/me' || url.pathname === '/api/app/act' || url.pathname === '/api/app/genna')) {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'bad json' }, 400); }
      const user = await appUser(body && body.initData);
      if (url.pathname === '/api/app/me') {
        if (await rlHit('rl:appme:' + clientIp(), 60, 60)) return json({ ok: false, error: 'throttled' }, 429);
        return json(await appInfo(user));
      }
      if (!user) return json({ ok: false, error: 'auth' }, 401);
      if (url.pathname === '/api/app/genna') {
        if (await rlHit('rl:genna:' + user.id, 5, 60)) return json({ ok: false, error: 'throttled' }, 429);
        return json(await gennaOpen(user, clientIp()));
      }
      if (await rlHit('rl:appact:' + user.id, 8, 60)) return json({ ok: false, error: 'throttled' }, 429);
      const done = await appAct(user, String((body && body.act) || ''), String((body && body.plan) || ''));
      if (done === 'nochat') return json({ ok: false, error: 'nochat' });
      return json({ ok: done }, done ? 200 : 400);
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    // GET/HEAD /dl/<file> — fast downloads through Cloudflare (1.80.1)
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith('/dl/')) {
      const src = dlSource(url.pathname);
      if (!src) return new Response('not found', { status: 404 });
      // a download resumes with many Range requests; this only stops a flood
      if (await rlHit('rl:ip:' + clientIp() + ':dl', 900, 3600)) return new Response('too many requests', { status: 429 });
      return serveDownload(request, src);
    }
    // The extension API is intentionally public at the transport layer: a
    // desktop client cannot hold a meaningful shared secret. License checks
    // are protected by the HMAC + D1 row; optional API-key gating is only for
    // deployments that put the Worker behind an additional network policy.
    if (url.pathname.startsWith('/api/')) {
      if (API_KEY_REQUIRED && !API_KEY) {
        log('error', 'api_key_missing');
        return json({ error: 'server not configured' }, 503);
      }
      if (!CACHE) {
        log('error', 'api_kv_missing');
        return json({ error: 'server not configured' }, 503);
      }
      if (API_KEY_REQUIRED) {
        const givenKey = request.headers.get('X-Api-Key') || '';
        if (!safeEqual(givenKey, API_KEY)) {
          log('warn', 'api_unauthorized', { ip: clientIp() });
          return json({ error: 'unauthorized' }, 401);
        }
      }
    }
    // Telemetry for /api calls (used once to lock down CORS:
    // the Origin header a real CEP panel sends is what AMH_ALLOWED_ORIGIN
    // must whitelist).
    if (url.pathname.startsWith('/api/')) {
      log('info', 'api_call', {
        route: request.method + ' ' + url.pathname,
        origin: request.headers.get('Origin') || '(none)',
        ip: clientIp(),
      });
    }

    // POST /api/ping → {v?} → {ok:true}. Version + Origin telemetry fired once
    // per machine per day from the panel boot — shows which build is in the
    // field (support triage) and what Origin a real CEP panel sends (used to
    // lock AMH_ALLOWED_ORIGIN).
    // POST /api/event {e, h, os, v} — one anonymous step from the panel /
    // desktop app ("opened", "model download failed", "pressed Make
    // captions", "error: no clip selected" …). Counted per day; nothing that
    // identifies the computer or the person is stored (see 0025).
    if (request.method === 'POST' && url.pathname === '/api/event') {
      let b = {};
      try { b = await request.json(); } catch (e) {}
      const e = String((b && b.e) || '');
      const host = ['PPRO', 'AEFT', 'APP'].includes(b && b.h) ? b.h : '';
      const os = ['win', 'mac'].includes(b && b.os) ? b.os : '';
      const v = String((b && b.v) || '');
      if (!EVENT_NAMES.has(e) || !host || !os || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v)) {
        return json({ error: 'bad event' }, 400);
      }
      // A panel sends each step at most once a day; this only stops a loop or
      // a flood from inflating the counts.
      if (await rateLimited('rl:ip:' + clientIp() + ':ev:' + e, 20)) return json({ ok: true, dropped: true });
      let cc = /^[A-Z]{2}$/.test(String((request.cf && request.cf.country) || '')) ? request.cf.country : '??';
      // 1.78: Ethiopian time (UTC+3) from an address abroad is almost always
      // an Ethiopian editor on a VPN (Telegram is often blocked). Kept apart
      // as 'E3' and counted with Ethiopia; test machines run on UTC.
      if (cc !== 'ET' && Number(b && b.tz) === 180) cc = 'E3';
      try {
        await DB.prepare(
          `INSERT INTO events_daily (day, e, host, os, v, cc, n) VALUES (date('now'), ?, ?, ?, ?, ?, 1)
           ON CONFLICT(day, e, host, os, v, cc) DO UPDATE SET n = n + 1`
        ).bind(e, host, os, v, cc).run();
      } catch (err) {
        log('warn', 'event_store_failed', { err: String((err && err.message) || err) });
      }
      return json({ ok: true });
    }

    if (request.method === 'POST' && url.pathname === '/api/ping') {
      let b = {};
      try { b = await request.json(); } catch (e) {}
      const mid = String((b && b.mid) || '').toLowerCase();
      const v = String((b && b.v) || '');
      if (!isValidMid(mid) || !v || v.length > 32) {
        return json({ error: 'bad ping payload' }, 400);
      }
      // Telemetry must not become an unbounded KV-cost write endpoint for
      // arbitrary Machine IDs. A normal panel pings once per day; one request
      // per source IP per minute is ample and still allows multiple installs
      // behind a shared NAT to report eventually.
      if (await rateLimited('rl:ip:' + clientIp() + ':ping', 60)) {
        return json({ error: 'throttled', retry: true }, 429);
      }
      const throttleKey = 'ping:' + mid;
      if (!(await kvGet(throttleKey))) {
        const origin = (request.headers.get('Origin') || '(none)').slice(0, 128);
        log('info', 'panel_ping', { v, mid, origin, ip: clientIp() });
        await kvPut(throttleKey, '1', 86400);
        await kvPut('beacon:' + mid, JSON.stringify({ v, mid, origin, ip: clientIp(), ts: new Date().toISOString() }), 30 * 86400);
      }
      return json({ ok: true });
    }

    // GET /api/latest → {version, url}: the newest published release, for the
    // panel's and SRT maker's "update available" notice. Answered from KV, so
    // GitHub is asked at most about once an hour for ALL customers together.
    if (request.method === 'GET' && url.pathname === '/api/latest') {
      const out = await latestRelease();
      return out ? json(out) : json({ error: 'unavailable' }, 503);
    }

    // POST /api/feedback — "💡 Ideas" in the program (1.10.12): a short
    // message, forwarded to the owner with who it is (Machine ID, licensed /
    // trial, the Telegram account if we know it or they typed it). Not stored.
    if (request.method === 'POST' && url.pathname === '/api/feedback') {
      let b;
      try { b = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const mid = String((b && b.mid) || '').trim().toLowerCase();
      const text = String((b && b.text) || '').trim().slice(0, 1500);
      if (!isValidMid(mid) || text.length < 3) return json({ error: 'bad request' }, 400);
      if (await rlHit('rl:ip:' + clientIp() + ':feedback', 10, 3600) || await rlHit('rl:mid:' + mid + ':feedback', 6, 86400)) {
        return json({ error: 'throttled' }, 429);
      }
      const clip = (x, n) => String(x == null ? '' : x).slice(0, n);
      const tg = /^@[A-Za-z0-9_]{4,32}$/.test(String(b.tg || '')) ? String(b.tg) : '';
      const g = await trialGrant(mid);
      const cust = await DB.prepare('SELECT uid, name FROM customers WHERE machine_id = ? AND revoked = 0').bind(mid).first();
      const known = (cust && cust.uid) ? { uid: cust.uid, name: cust.name } : (g ? { uid: g.uid, name: g.name } : null);
      const who = [
        known ? `👤 <a href="tg://user?id=${esc(known.uid)}">${esc(known.name || known.uid)}</a> (tap to reply)` : '',
        tg ? `✍️ wrote: ${esc(tg)}` : '',
      ].filter(Boolean).join(' · ') || '👤 unknown — no Telegram given';
      const msgText =
        '💡 <b>Feedback</b> (from the program)\n\n' +
        `<blockquote>${esc(text)}</blockquote>\n\n` +
        `${who}\n` +
        `💻 <code>${esc(mid)}</code> · v${esc(clip(b.v, 12))} · ${esc(clip(b.host, 8))} · ` +
        (b.licensed ? '💰 licensed' : `🎁 ${esc(clip(b.trial, 40)) || 'no license'}`);
      const kb = g ? [[{ text: '✉️ Message', callback_data: 'admin:tgmsg:' + mid }, { text: '👤 Trial card', callback_data: 'admin:tgcardn:' + mid }]] : null;
      for (const adm of adminUids()) {
        const r = await sendText(adm, msgText, kb);
        if (!r || !r.ok) await sendText(adm, '💡 Feedback: ' + esc(text) + '\n' + who, kb);
      }
      log('info', 'feedback', { mid, len: text.length });
      return json({ ok: true });
    }

    // POST /api/report — "Send problem report" after a failed run (1.10.11):
    // the program's error, the engine's last lines and the end of its Log
    // (home folder, keys and tickets already removed by the program), version
    // and system, forwarded to the owner. Nothing is stored. Only when the
    // person presses the button; limited per address and per computer.
    if (request.method === 'POST' && url.pathname === '/api/report') {
      let b;
      try { b = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const mid = String((b && b.mid) || '').trim().toLowerCase();
      if (!isValidMid(mid)) return json({ error: 'bad mid' }, 400);
      if (await rlHit('rl:ip:' + clientIp() + ':report', 6, 3600) || await rlHit('rl:mid:' + mid + ':report', 4, 86400)) {
        return json({ error: 'throttled' }, 429);
      }
      const clip = (x, n) => String(x == null ? '' : x).slice(0, n);
      const lines = (x, n) => (Array.isArray(x) ? x : []).slice(-n).map((l) => clip(l, 300));
      const sys = (b && typeof b.sys === 'object' && b.sys) || {};
      const g = await trialGrant(mid);
      const head =
        '🆘 <b>Problem report</b> (sent from the program)\n\n' +
        `💻 <code>${esc(mid)}</code> · v${esc(clip(b.v, 12))} · ${esc(clip(b.host, 8))} · ` +
        `${esc(clip(sys.platform, 10))} ${esc(clip(sys.release, 20))} ${esc(clip(sys.arch, 8))}\n` +
        `🧠 RAM ${esc(clip(sys.ram_gb, 6))} GB (free ${esc(clip(sys.free_gb, 6))}) · ${esc(clip(sys.cpus, 4))} CPU\n` +
        `🎫 ${b.licensed ? 'licensed' : 'free trial: ' + esc(clip(b.trial, 40))}` +
        (g ? ` · 👤 <a href="tg://user?id=${esc(g.uid)}">${esc(g.name || g.uid)}</a>` : '') + '\n' +
        `❌ <b>${esc(clip(b.step, 30) || 'error')}</b>: ${esc(clip(b.error, 500))}`;
      const tail = lines(b.tail, 20).join('\n');
      const logTxt = lines(b.log, 60).join('\n');
      let body = (tail ? '\n\n<b>Engine said</b>\n<pre>' + esc(tail.slice(-1400)) + '</pre>' : '') +
        (logTxt ? '\n\n<b>Log (end)</b>\n<pre>' + esc(logTxt.slice(-(3400 - Math.min(tail.length, 1400)))) + '</pre>' : '');
      if (head.length + body.length > 4000) body = body.slice(body.length - (4000 - head.length));
      const kb = g ? [[{ text: '✉️ Message', callback_data: 'admin:tgmsg:' + mid }, { text: '👤 Trial card', callback_data: 'admin:tgcardn:' + mid }]] : null;
      for (const adm of adminUids()) {
        const r = await sendText(adm, head + body, kb);
        if (!r || !r.ok) await sendText(adm, head, kb);     // a broken <pre> never hides the report
      }
      log('info', 'problem_report', { mid, step: clip(b.step, 30), v: clip(b.v, 12) });
      return json({ ok: true });
    }

    // POST /api/trial/request {mid, hf} → the free-minutes state, plus a
    // one-time bot link (t_<nonce>) when this computer has none yet (1.10.7).
    if (request.method === 'POST' && url.pathname === '/api/trial/request') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const mid = String((body && body.mid) || '').trim().toLowerCase();
      const hf = validHostFp(body && body.hf) ? body.hf : '';
      if (!isValidMid(mid)) return json({ error: 'bad mid' }, 400);
      if (await rlHit('rl:ip:' + clientIp() + ':treq', 30, 3600)) return json({ error: 'throttled' }, 429);
      let state = await trialMinutesState(mid, hf);
      // A computer-only start still gets a link: Telegram adds the rest.
      if (state.status !== 'none' && !state.starter) return json(state);
      // Many links from one internet address in a day: the owner approves.
      // 1.90.2: count COMPUTERS per address, not requests — one person with
      // several videos in the queue asked 30 times in 3 minutes and was held
      // for the owner's OK (@tujjaar_tg). A computer counts once a day.
      const seenKey = 'treq:' + clientIp() + ':' + mid;
      const seen = await kvGet(seenKey);
      const flagged = seen ? seen === '2' : await rlHit('rl:ip:' + clientIp() + ':treqday', 10, 86400);
      if (!seen) await kvPut(seenKey, flagged ? '2' : '1', 86400);
      if (state.status === 'none' && body && body.starter === true && hf && !flagged && (await giveStarterGrant(mid, hf))) {
        state = Object.assign(await trialMinutesState(mid), { started: true });
      }
      const b = crypto.getRandomValues(new Uint8Array(16));
      const nonce = Array.from(b, (x) => 'abcdefghijklmnopqrstuvwxyz0123456789'[x % 36]).join('');
      await DB.prepare('INSERT INTO trial_requests (nonce, machine_id, hf, flagged) VALUES (?, ?, ?, ?)')
        .bind(nonce, mid, hf || null, flagged ? 1 : 0).run();
      return json(Object.assign(state, { nonce, link: BOT_LINK + '?start=t_' + nonce }));
    }

    // POST /api/trial/refund {mid, run_id} → a free caption that failed gives
    // its seconds back (at most TRIAL_REFUNDS per trial, within 3 hours).
    if (request.method === 'POST' && url.pathname === '/api/trial/refund') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const mid = String((body && body.mid) || '').trim().toLowerCase();
      const runId = String((body && body.run_id) || '');
      if (!isValidMid(mid) || !/^[A-Za-z0-9._:-]{8,96}$/.test(runId)) return json({ error: 'bad mid or run_id' }, 400);
      const run = await DB.prepare(
        "SELECT * FROM trial_runs WHERE run_id = ? AND machine_id = ? AND created_at > datetime('now', '-3 hours')").bind(runId, mid).first();
      const g = await trialGrant(mid);
      if (!run || run.refunded || !run.seconds || !g || g.refunds >= TRIAL_REFUNDS) {
        return json(Object.assign(await trialMinutesState(mid), { refunded: false }));
      }
      const done = await DB.prepare('UPDATE trial_runs SET refunded = 1 WHERE run_id = ? AND refunded = 0').bind(runId).run();
      if (done && done.meta && done.meta.changes >= 1) {
        await DB.prepare(
          "UPDATE trial_grants SET seconds_used = MAX(0, seconds_used - ?), refunds = refunds + 1, updated_at = datetime('now') WHERE machine_id = ?"
        ).bind(run.seconds, mid).run();
      }
      return json(Object.assign(await trialMinutesState(mid), { refunded: true }));
    }

    // GET /api/trial?mid=XXXX → {used, max, remaining}
    if (request.method === 'GET' && url.pathname === '/api/trial') {
      const mid = (url.searchParams.get('mid') || '').trim().toLowerCase();
      if (!mid || !isValidMid(mid)) {
        return json({ error: 'bad mid' }, 400);
      }
      const qhf = url.searchParams.get('hf') || '';
      const hfq = validHostFp(qhf) ? qhf : '';
      // 1.10.7 panels: the free-minutes state (not cached — the panel watches
      // it while the person is in the bot).
      if (url.searchParams.get('v') === '2') {
        if (await rlHit('rl:ip:' + clientIp() + ':trial2', 600, 3600)) return json({ error: 'throttled' }, 429);
        return json(await trialMinutesState(mid, hfq));
      }
      if (!(await legacyTrialsOpen())) return json({ used: 2, max: 2, remaining: 0 });
      const cacheKey = 'trial:' + mid + (hfq ? ':' + hfq : '');
      const cached = await kvGet(cacheKey);
      if (cached) { try { return json(JSON.parse(cached)); } catch (e) {} }
      // Per-IP throttle so a scraper spraying many machine IDs can't burn
      // D1 reads. A legit user only ever queries their own mid (cache hit).
      if (await rateLimited('rl:ip:' + clientIp() + ':trial', 60)) {
        return json({ error: 'throttled' }, 429);
      }
      const row = await DB.prepare('SELECT used, max_free FROM trials WHERE machine_id = ?').bind(mid).first();
      let used = row ? row.used : 0;
      const maxFree = row ? row.max_free : 2;
      if (hfq) used = Math.max(used, await hostTrialUsed(hfq));
      const out = { used: Math.min(used, maxFree), max: maxFree, remaining: Math.max(0, maxFree - used) };
      await kvPut(cacheKey, JSON.stringify(out), 60);
      return json(out);
    }

    // POST /api/trial/use → {mid, run_id} → idempotent charge; return
    // {used, remaining, charged}. charged=false must block placement.
    if (request.method === 'POST' && url.pathname === '/api/trial/use') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const mid = String((body && body.mid) || '').trim().toLowerCase();
      const runId = body && body.run_id != null ? String(body.run_id) : '';
      const hf = validHostFp(body && body.hf) ? body.hf : '';
      if (!isValidMid(mid) || (runId && !/^[A-Za-z0-9._:-]{8,96}$/.test(runId))) {
        return json({ error: 'bad mid or run_id' }, 400);
      }
      // 1.10.7 panels charge free MINUTES: {mid, run_id, seconds} → the seconds
      // granted (≤ asked, ≤ left) and the engine ticket that says so.
      if (body && body.seconds !== undefined) {
        const asked = Math.ceil(Number(body.seconds));
        if (!runId || !(asked >= 1 && asked <= 86400)) return json({ error: 'bad run_id or seconds' }, 400);
        // 1.69: the engine checks the ticket against the computer's own clock.
        // A clock far ahead (often a wrong time zone with the hour set by hand)
        // would reject the ticket as "expired" after the minutes were taken —
        // say so first and charge nothing.
        const skew = clockSkew(body && body.now);
        if (skew !== null && skew > CLOCK_AHEAD_MAX) {
          return json(Object.assign(await trialMinutesState(mid), { charged: false, reason: 'clock', skew }));
        }
        const claim = await DB.prepare('INSERT OR IGNORE INTO trial_runs (run_id, machine_id) VALUES (?, ?)').bind(runId, mid).run();
        if (!claim || !claim.meta || claim.meta.changes < 1) {
          const prior = await DB.prepare('SELECT machine_id, result_json FROM trial_runs WHERE run_id = ?').bind(runId).first();
          if (!prior || prior.machine_id !== mid) return json({ mode: 'minutes', error: 'run_id_conflict', charged: false });
          if (prior.result_json) { try { return json(Object.assign(JSON.parse(prior.result_json), { duplicate: true })); } catch (e) {} }
          return json(Object.assign(await trialMinutesState(mid), { charged: false, pending: true }));
        }
        const finish = async (out) => {
          await DB.prepare('UPDATE trial_runs SET seconds = ?, result_json = ? WHERE run_id = ?')
            .bind(out.charged ? out.seconds : 0, JSON.stringify(out), runId).run();
          return json(out);
        };
        const g = await trialGrant(mid);
        const left = g ? Math.max(0, g.seconds_total - g.seconds_used) : 0;
        if (!g || g.status !== 'active' || left <= 0 || trialExpired(g)) {
          const reason = !g ? 'need_telegram' : g.status !== 'active' ? g.status : trialExpired(g) ? 'expired' : 'minutes_used';
          return finish(Object.assign(await trialMinutesState(mid), { charged: false, reason }));
        }
        const give = Math.min(asked, left);
        const credit = await DB.prepare(
          "UPDATE trial_grants SET seconds_used = seconds_used + ?, updated_at = datetime('now') " +
          "WHERE machine_id = ? AND status = 'active' AND seconds_total - seconds_used >= ? " +
          "AND (expires_at IS NULL OR expires_at > datetime('now'))").bind(give, mid, give).run();
        if (!credit || !credit.meta || credit.meta.changes < 1) {
          return finish(Object.assign(await trialMinutesState(mid), { charged: false, reason: 'minutes_used' }));
        }
        const out = Object.assign(await trialMinutesState(mid), { charged: true, seconds: give });
        try { out.ticket = await signTicket2(mid, runId, give); }
        catch (e) { log('error', 'ticket_sign_failed', { err: String((e && e.message) || e) }); }
        if (out.seconds_left <= 0) {
          try { await nudgeTrialDone(mid); } catch (e) { log('warn', 'trial_nudge_failed', { err: String((e && e.message) || e) }); }
        }
        return finish(out);
      }
      // Older panels (two free captions of any length) — only until 1.10.7
      // is the published release.
      if (!(await legacyTrialsOpen())) {
        return json({ used: 2, max: 2, remaining: 0, charged: false, reason: 'update' });
      }
      // A run ID makes retries idempotent and is bound to the MID that created
      // it. Pending rows are leases: a crashed worker can be reclaimed after a
      // short timeout instead of acknowledging a lost update forever.
      const trialState = async (machineId) => {
        const prior = await DB.prepare('SELECT used, max_free FROM trials WHERE machine_id = ?').bind(machineId).first();
        const priorUsed = prior ? prior.used : 0;
        const priorMax = prior ? prior.max_free : 2;
        return { used: priorUsed, max: priorMax, remaining: Math.max(0, priorMax - priorUsed) };
      };
      const finishReservation = async (out) => {
        if (runId) {
          await DB.prepare(
            `UPDATE trial_uses SET completed_at=datetime('now'), result_json=?
             WHERE run_id=? AND machine_id=?`
          ).bind(JSON.stringify(out), runId, mid).run();
        }
        await kvPut('trial:' + mid, JSON.stringify(out), 60);
        return json(out);
      };
      if (runId) {
        const claim = await DB.prepare(
          `INSERT OR IGNORE INTO trial_uses
             (run_id, machine_id, claimed_at, completed_at, result_json)
           VALUES (?, ?, datetime('now'), NULL, NULL)`
        ).bind(runId, mid).run();
        if (!claim || !claim.meta || claim.meta.changes < 1) {
          const prior = await DB.prepare(
            'SELECT machine_id, completed_at, result_json FROM trial_uses WHERE run_id=?'
          ).bind(runId).first();
          if (!prior || prior.machine_id !== mid) {
            // Fail closed for clients that otherwise fall back to a local
            // counter on non-2xx responses.
            return json({ error: 'run_id_conflict', used: 2, max: 2, remaining: 0, charged: false });
          }
          if (prior.completed_at) {
            const state = await trialState(mid);
            if (prior.result_json) {
              try { return json(Object.assign(JSON.parse(prior.result_json), { duplicate: true })); } catch (e) {}
            }
            return json(Object.assign(state, { duplicate: true, charged: false }));
          }
          const reclaimed = await DB.prepare(
            `UPDATE trial_uses SET claimed_at=datetime('now')
             WHERE run_id=? AND machine_id=? AND completed_at IS NULL
               AND (claimed_at IS NULL OR claimed_at='' OR claimed_at < datetime('now','-30 seconds'))`
          ).bind(runId, mid).run();
          if (!reclaimed || !reclaimed.meta || reclaimed.meta.changes < 1) {
            return json(Object.assign(await trialState(mid), { duplicate: true, pending: true, charged: false }));
          }
        }
      }
      // Fresh-machine flood guard: a mid with no prior trial row is the classic
      // clearing-localStorage reset. Cap fresh mids per IP per day — SATURATE at
      // the cap instead of 429 so the panel syncs to remaining:0 and its trial
      // gate actually blocks, rather than dipping into the local fallback.
      if (await recordFreshTrialUse(clientIp(), mid) > FRESH_MID_LIMIT) {
        return finishReservation({ used: 2, remaining: 0, charged: false });
      }
      await DB.prepare('INSERT OR IGNORE INTO trials (machine_id, used, max_free) VALUES (?, 0, 2)').bind(mid).run();
      // The same computer under a new Machine ID (the machine file deleted)
      // gets no new free captions once it has used its two.
      if (hf) {
        const mine = await DB.prepare('SELECT used, max_free FROM trials WHERE machine_id = ?').bind(mid).first();
        const hostUsed = await hostTrialUsed(hf);
        if (hostUsed >= (mine ? mine.max_free : 2) && (mine ? mine.used : 0) < hostUsed) {
          log('warn', 'trial_reset_blocked', { mid, hf });
          return finishReservation({ used: 2, max: 2, remaining: 0, charged: false, reason: 'computer' });
        }
      }
      const updateTrial = runId
        ? `UPDATE trials SET used = used + 1, last_at = datetime('now')
           WHERE machine_id = ? AND used < max_free`
        : `UPDATE trials SET used = used + 1, last_at = datetime('now')
           WHERE machine_id = ? AND used < max_free
             AND (last_at = '' OR last_at IS NULL OR last_at < datetime('now', '-2 seconds'))`;
      let charged = false;
      if (runId && typeof DB.batch === 'function') {
        // D1 batch is transactional: the credit and the completed reservation
        // commit together, so a crash cannot charge twice on reclaim.
        const batchResults = await DB.batch([
          DB.prepare(updateTrial).bind(mid),
          DB.prepare(
            `UPDATE trial_uses SET completed_at=datetime('now'), result_json=?
             WHERE run_id=? AND machine_id=?`
          ).bind(null, runId, mid),
        ]);
        const credit = batchResults && batchResults[0];
        charged = !!(credit && credit.meta && credit.meta.changes >= 1);
      } else {
        const credit = await DB.prepare(updateTrial).bind(mid).run();
        charged = !!(credit && credit.meta && credit.meta.changes >= 1);
        if (runId) {
          await DB.prepare(
            `UPDATE trial_uses SET completed_at=datetime('now')
             WHERE run_id=? AND machine_id=?`
          ).bind(runId, mid).run();
        }
      }
      const out = Object.assign(await trialState(mid), { charged });
      if (charged && hf) {
        try {
          await DB.prepare(
            `INSERT INTO trial_hosts (hf, used) VALUES (?, 1)
             ON CONFLICT(hf) DO UPDATE SET used = used + 1, updated_at = datetime('now')`
          ).bind(hf).run();
        } catch (e) { log('warn', 'trial_host_store_failed', { err: String((e && e.message) || e) }); }
      }
      if (charged && runId && SIGN_KEY) {
        // The engine's permission for this one free caption (stored with the
        // result, so a retry of the same run gets the same ticket back).
        try { out.ticket = await signTicket(mid, runId); }
        catch (e) { log('error', 'ticket_sign_failed', { err: String((e && e.message) || e) }); }
      }
      if (runId) {
        // Store the actual post-charge result for duplicate retries.
        await DB.prepare('UPDATE trial_uses SET result_json=? WHERE run_id=? AND machine_id=?')
          .bind(JSON.stringify(out), runId, mid).run();
      }
      return finishReservation(out);

    }

    // Up to `max` requests per `ttl` seconds. D1-backed — see rlHit() above.
    const tooMany = (k, max, ttl) => rlHit(k, max, ttl);

    // POST /api/redeem → {mid, code} → {ok:true, key} | {ok:false, reason}
    // A phone buyer's activation code, typed once into the panel: binds the
    // license to THIS computer. The panel then activates with the key through
    // /api/validate as usual (signed lease). One code = one computer.
    if (request.method === 'POST' && url.pathname === '/api/redeem') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const mid = String((body && body.mid) || '').trim().toLowerCase();
      const code = normActivationCode(body && body.code);
      if (!isValidMid(mid) || !code) return json({ ok: false, reason: 'bad_code' });
      // 32^8 codes; 10 tries per IP per 10 minutes keeps guessing hopeless.
      if (await tooMany('rl:redeem:' + clientIp(), 10, 600)) return json({ ok: false, reason: 'throttled' }, 429);
      let ac = null;
      try { ac = await DB.prepare('SELECT * FROM activation_codes WHERE code=?').bind(code).first(); }
      catch (e) { return json({ ok: false, reason: 'unavailable' }, 503); }
      if (!ac) {
        if (!SECRET) return json({ ok: false, reason: 'unavailable' }, 503);
        const gb = await gennaRedeem(code, mid);
        return json(gb || { ok: false, reason: 'not_found' });
      }
      if (ac.revoked) return json({ ok: false, reason: 'revoked' });
      if (ac.redeemed_mid && ac.redeemed_mid !== mid) return json({ ok: false, reason: 'used' });
      if (!SECRET) return json({ ok: false, reason: 'unavailable' }, 503);
      if (ac.redeemed_mid === mid) {
        const c = await DB.prepare('SELECT key, revoked FROM customers WHERE machine_id=?').bind(mid).first();
        if (c && !c.revoked) return json({ ok: true, key: c.key });
        return json({ ok: false, reason: c ? 'revoked' : 'not_found' });
      }
      const have = await DB.prepare('SELECT revoked FROM customers WHERE machine_id=?').bind(mid).first();
      if (have && !have.revoked) return json({ ok: false, reason: 'already_licensed' });
      const gift = await giftOf(ac.order_id);
      let acExpiry = ac.expiry || '00000000';
      if (gift) {
        const go = await DB.prepare('SELECT plan FROM orders WHERE id=?').bind(ac.order_id).first();
        const gp = go && go.plan;
        acExpiry = gp === 'forever' ? '00000000' : planExpiry(PLANS[gp] ? PLANS[gp].days : MAIN_DAYS, null);
      }
      const key = await keyFor(mid, acExpiry);
      // Claim the code first (race-safe: two panels typing it at once).
      const claim = await DB.prepare(
        "UPDATE activation_codes SET redeemed_mid=?, redeemed_at=datetime('now') WHERE code=? AND redeemed_mid IS NULL AND revoked=0"
      ).bind(mid, code).run();
      if (!claim || !claim.meta || claim.meta.changes < 1) return json({ ok: false, reason: 'used' });
      const ord = await DB.prepare('SELECT username FROM orders WHERE id=?').bind(ac.order_id).first();
      await DB.prepare(`INSERT INTO customers (machine_id, name, expiry, key, status, uid)
        VALUES (?,?,?,?, 'sold', ?) ON CONFLICT(machine_id) DO UPDATE SET
          key=excluded.key, name=excluded.name, expiry=excluded.expiry, status='sold', uid=excluded.uid, revoked=0`)
        .bind(mid, gift ? '🎁 gift from @' + ((ord && ord.username) || 'buyer') : '@' + ((ord && ord.username) || 'buyer'), acExpiry, key, gift ? '' : (ac.uid || '')).run();
      if (gift) await DB.prepare('UPDATE activation_codes SET expiry=? WHERE code=?').bind(acExpiry, code).run();
      // From now on this is an ordinary sale of this computer: orders, the
      // sales ledger and referral rewards carry the real Machine ID.
      const ph = 'code-' + code.replace('-', '').toLowerCase();
      await DB.prepare('UPDATE orders SET machine_id=? WHERE machine_id=?').bind(mid, ph).run();
      await DB.prepare('UPDATE sales SET machine_id=? WHERE machine_id=?').bind(mid, ph).run();
      try { await DB.prepare('UPDATE referral_rewards SET friend_mid=? WHERE friend_mid=?').bind(mid, ph).run(); } catch (e) {}
      log('info', 'activation_code_redeemed', { code, mid, orderId: ac.order_id });
      if (ac.uid && gift) {
        await sendText(ac.uid,
          '🎉 <b>ስጦታዎ ነቅቷል!</b> ጓደኛዎ አሁን የአማርኛ ካፕሽን መሥራት ይችላል። 🙏\n' +
          `<i>Your gift was activated! Your friend can now make Amharic captions ${acExpiry === '00000000' ? '' : ` — until ${ymdDash(acExpiry)}`}.</i>`,
          [[{ text: '🎁 ሌላ ስጦታ · Give another', callback_data: 'gift:start' }]]);
      } else if (ac.uid) {
        await sendText(ac.uid,
          '🎉 <b>አማርኛ ካፕሽን ፕሮ በኮምፒውተርዎ ላይ ነቅቷል!</b>\n<i>Amharic Captions Pro is now activated on your computer.</i>\n\n' +
          'እርስዎ ካልሆኑ ወዲያውኑ ይጻፉልን። <i>If this was not you, message us right away.</i>');
      }
      return json({ ok: true, key });
    }

    // POST /api/license → {mid, nonce} → {status: none|pending|rejected|revoked|approved, key?}
    // The panel that pressed Buy keeps a random secret (nonce) that only it and
    // this order know. Once the order is approved, the panel fetches its key
    // with it and activates itself — nothing for the customer to paste.
    if (request.method === 'POST' && url.pathname === '/api/license') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const mid = String((body && body.mid) || '').trim().toLowerCase();
      const nonce = String((body && body.nonce) || '');
      if (!isValidMid(mid) || !/^[A-Za-z0-9]{12,32}$/.test(nonce)) return json({ error: 'bad request' }, 400);
      if (await tooMany('rl:lic:' + clientIp(), 12, 60)) return json({ status: 'wait', retry: true }, 429);
      let o = null;
      try {
        o = await DB.prepare(
          'SELECT status FROM orders WHERE machine_id=? AND nonce=? ORDER BY id DESC LIMIT 1').bind(mid, nonce).first();
      } catch (e) { return json({ status: 'none' }); }
      if (!o) return json({ status: 'none' });
      if (o.status === 'pending') return json({ status: 'pending' });
      if (o.status !== 'approved') return json({ status: o.status === 'revoked' ? 'revoked' : 'rejected' });
      const c = await DB.prepare('SELECT key, revoked FROM customers WHERE machine_id=?').bind(mid).first();
      if (!c || c.revoked) return json({ status: c ? 'revoked' : 'pending' });
      return json({ status: 'approved', key: c.key });
    }

    // POST /api/validate → {mid, key} → {valid, expiry?}
    if (request.method === 'POST' && url.pathname === '/api/validate') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const { mid, key } = body || {};
      const hf = validHostFp(body && body.hf) ? body.hf : '';
      if (!mid || !key || !isValidMid(mid) || typeof key !== 'string' || key.length > 256) {
        return json({ error: 'missing mid or key' }, 400);
      }
      if (!SECRET) {
        log('error', 'license_hmac_secret_missing');
        return json({ error: 'license validation unavailable' }, 503);
      }
      if (!SIGN_KEY) {
        log('error', 'lease_signing_key_missing');
        return json({ error: 'lease signing unavailable' }, 503);
      }
      const midKey = String(mid).trim().toLowerCase();
      const clean = canonicalLicenseKey(key);
      const keyMidLength = clean.length === 32 ? 8 : (clean.length === 40 ? 16 : 0);
      const hasValidKeyShape = keyMidLength > 0 && /^[0-9a-f]+$/.test(clean);
      // Do not cache malformed input: a later correctly-formatted key with the
      // same Machine ID must not inherit the malformed request's result.
      const cacheKey = hasValidKeyShape ? ('val:' + midKey + ':' + clean) : null;
      let out = null;
      let renewedKey = '';   // 1.94.44: canonical new key when this old key was renewed
      if (cacheKey) {
        const cached = await kvGet(cacheKey);
        if (cached) { try { out = JSON.parse(cached); } catch (e) {} }
      }
      // A positive KV hit is only a performance hint. Re-check the authoritative
      // customer row so revocation/expiry cannot remain live for an hour when a
      // cache invalidation request fails or races with a deploy.
      if (out && out.valid) {
        const row = await DB.prepare('SELECT expiry, revoked, key FROM customers WHERE machine_id=?').bind(midKey).first();
        let rowReason = '';
        if (!row || canonicalLicenseKey(row.key) !== clean) rowReason = 'not_found';
        else if (row.revoked) rowReason = 'revoked';
        else {
          const cachedMid = clean.slice(0, keyMidLength);
          const cachedExp = clean.slice(keyMidLength, keyMidLength + 8);
          const cachedSig = clean.slice(keyMidLength + 8, keyMidLength + 24).toLowerCase();
          const primarySig = await hmacHex(SECRET, `${cachedMid}|${cachedExp}`);
          const previousSig = SECRET_PREV ? await hmacHex(SECRET_PREV, `${cachedMid}|${cachedExp}`) : '';
          if (!safeEqual(cachedSig, primarySig.slice(0, 16)) && !safeEqual(cachedSig, previousSig.slice(0, 16))) {
            rowReason = 'bad_signature';
          }
        }
        if (!rowReason && row.expiry && row.expiry !== '00000000') {
          const expDate = new Date(row.expiry.slice(0, 4) + '-' + row.expiry.slice(4, 6) + '-' + row.expiry.slice(6, 8));
          if (isNaN(expDate.getTime()) || expDate < new Date()) rowReason = 'expired';
        }
        if (rowReason === 'not_found' && row) {
          // the key was replaced (a renewal?): the full check below decides
          await kvDel(cacheKey);
          out = null;
        } else if (rowReason) {
          out = { valid: false, reason: rowReason };
          await kvDel(cacheKey);
        }
      }
      if (!out) {
        // Brute-force/throttle guards cover EVERY cache miss (malformed keys
        // included) — a spray of random keys must be cooled per IP before it
        // even reaches signature checks, let alone D1.
        if (await rateLimited('rl:ip:' + clientIp() + ':validate', 60)) {
          return json({ valid: false, reason: 'throttled', retry: true }, 429);
        }
        if (await rateLimited('rl:val:' + midKey, 60)) {
          return json({ valid: false, reason: 'throttled', retry: true }, 429);
        }
        if (!hasValidKeyShape) {
          out = { valid: false, retry: true };
        } else {
          const kmid = clean.slice(0, keyMidLength);
          const kexp = clean.slice(keyMidLength, keyMidLength + 8);
          const ksig = clean.slice(keyMidLength + 8, keyMidLength + 24);
          // Cryptographic gate (the row check alone is NOT an auth boundary: a
          // key leaked from logs/exports must not validate). Re-derive the HMAC
          // over mid|expiry exactly like keygen.py / keyFor() does at mint time.
          if (!SECRET) {
            log('error', 'validate_missing_secret');
            return json({ error: 'server not configured' }, 503);
          }
          const expected = await hmacHex(SECRET, `${kmid}|${kexp}`);
          let sigOk = safeEqual(expected.slice(0, 16), ksig);
          // Rotation grace: a key minted under the previous secret is still
          // honoured. Checked ONLY after the current secret fails, and never
          // used for minting, so rotating still takes effect for new keys.
          if (!sigOk && SECRET_PREV) {
            const prev = await hmacHex(SECRET_PREV, `${kmid}|${kexp}`);
            sigOk = safeEqual(prev.slice(0, 16), ksig);
            if (sigOk) {
              // Tells you whether the old secret is still load-bearing, i.e.
              // whether it is safe to clear AMH_SECRET_PREV yet.
              log('warn', 'key_validated_with_previous_secret', { mid: String(mid) });
            }
          }
          if (kmid !== String(mid).trim().toLowerCase()) {
            out = { valid: false, reason: 'machine_mismatch' };
          } else if (!sigOk) {
            out = { valid: false, reason: 'bad_signature', retry: true };
          } else {
            // Signature is authentic → fall through to the authoritative DB row
            // (revoked / expiry / shared-spread logic unchanged).
            // Read by the unique Machine ID, then compare canonical key bodies
            // in JS. This supports both legacy formatted rows and the new
            // canonical representation without trusting presentation format.
            const row = await DB.prepare('SELECT expiry, revoked, key FROM customers WHERE machine_id = ?').bind(midKey).first();
            // 1.94.44: renewed - this authentic key of THIS computer was replaced
            // by a later one (renewal or Forever upgrade). The panel still holds
            // the old key and used to lose its license on the daily check; it now
            // gets the new key back (bound to this Machine ID like every lease).
            // 2026-11-28: or exactly the key /setplan replaced with a SHORTER
            // one (the year approved by mistake for ETB 500 -> 1 month): the
            // panel takes the new key instead of losing its license. Any other
            // key later than the row stays refused (never sold).
            const swapped = row && !row.revoked && row.key && canonicalLicenseKey(row.key) !== clean &&
              (await kvGet('swap:' + midKey)) === clean;
            const replaced = row && !row.revoked && row.key && canonicalLicenseKey(row.key) !== clean &&
              kexp !== '00000000' && (swapped || row.expiry === '00000000' || String(row.expiry || '') > kexp);
            if (replaced && row.expiry !== '00000000' &&
                new Date(row.expiry.slice(0, 4) + '-' + row.expiry.slice(4, 6) + '-' + row.expiry.slice(6, 8)) < new Date()) {
              out = { valid: false, reason: 'expired' };
            } else if (replaced) {
              renewedKey = canonicalLicenseKey(row.key);
              out = { valid: true, expiry: row.expiry, key: row.key };
            } else if (!row || canonicalLicenseKey(row.key) !== clean) {
              out = { valid: false };
            } else if (row.revoked) {
              out = { valid: false, reason: 'revoked' };
            } else if (row.expiry && row.expiry !== '00000000') {
              const expDate = new Date(row.expiry.slice(0, 4) + '-' + row.expiry.slice(4, 6) + '-' + row.expiry.slice(6, 8));
              out = (isNaN(expDate.getTime()) || expDate < new Date())
                ? { valid: false, reason: 'expired' }
                : { valid: true, expiry: row.expiry };
            } else {
              out = { valid: true, expiry: row.expiry };
            }
          }
        }
        if (cacheKey && !renewedKey) await kvPut(cacheKey, JSON.stringify(out), out.valid ? 3600 : 60);
      }
      // A known-good key is served from cache for an hour — but every VALID
      // response still records the activation (IP for support, computer
      // fingerprint for sharing), not just the first one.
      if (out.valid) {
        const okActivation = await recordKeyActivation(renewedKey || clean, midKey, clientIp(), hf);
        if (!okActivation) {
          // Not cached: the answer depends on WHICH computer asks — the
          // buyer's own one must keep working.
          out = { valid: false, reason: 'shared' };
        }
      }
      if (out.valid) {
        try {
          // A valid license without a signed lease is not activatable by the
          // current panel. Never return a boolean-only success to a client
          // that is required to verify a lease.
          out.token = await signLease(midKey, out.expiry || '00000000');
        } catch (e) {
          log('error', 'lease_sign_failed', { err: String(e && e.message || e) });
          return json({ error: 'lease signing unavailable' }, 503);
        }
      }
      return json(out);
    }

    // Telegram POSTs updates here
    if (request.method === 'POST') {
      // Webhook authenticity: Telegram sends X-Telegram-Bot-Api-Secret-Token
      // when setWebhook registers a secret_token. Without it, a stranger
      // could forge updates (admin callbacks) and approve/decline orders.
      // FAIL CLOSED: if the secret is not configured the worker refuses
      // updates entirely (Telegram will surface this as a webhook error).
      if (!WEBHOOK_SECRET) {
        log('error', 'webhook_secret_missing');
        return new Response('webhook secret not configured', { status: 500 });
      }
      if (!TOKEN || !ADMIN_ID) {
        log('error', 'telegram_config_missing');
        return new Response('telegram configuration incomplete', { status: 503 });
      }
      const given = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
      if (!safeEqual(given, WEBHOOK_SECRET)) {
        log('warn', 'webhook_auth_failed');
        return new Response('unauthorized', { status: 401 });
      }
      let update;
      try { update = await request.json(); } catch { return new Response('bad', { status: 400 }); }
      const updateId = Number(update && update.update_id);
      if (!Number.isSafeInteger(updateId) || updateId < 0) {
        return new Response('missing update_id', { status: 400 });
      }

      // Claim the Telegram update before doing any work. Completed retries are
      // acknowledged; a still-running claim returns 5xx so Telegram retries,
      // and an abandoned claim older than the lease is reclaimed atomically.
      try {
        const claim = await DB.prepare(
          `INSERT OR IGNORE INTO webhook_updates
             (update_id, completed_at, claimed_at)
           VALUES (?, NULL, datetime('now'))`
        ).bind(updateId).run();
        if (!claim || !claim.meta || claim.meta.changes < 1) {
          const prior = await DB.prepare(
            'SELECT completed_at, claimed_at FROM webhook_updates WHERE update_id=?'
          ).bind(updateId).first();
          if (prior && prior.completed_at) return new Response('duplicate', { status: 200 });
          const reclaimed = await DB.prepare(
            `UPDATE webhook_updates SET claimed_at=datetime('now')
             WHERE update_id=? AND completed_at IS NULL
               AND (claimed_at IS NULL OR claimed_at='' OR claimed_at < datetime('now','-10 minutes'))`
          ).bind(updateId).run();
          if (!reclaimed || !reclaimed.meta || reclaimed.meta.changes < 1) {
            return new Response('update already processing', { status: 503 });
          }
        }
      } catch (e) {
        log('error', 'webhook_claim_failed', { update_id: updateId, err: String(e && e.message || e) });
        return new Response('webhook storage unavailable', { status: 503 });
      }

      try {
        if (update.message) await handleMessage(update.message, env);
        else if (update.callback_query) await handleCallback(update.callback_query);
        await DB.prepare(
          'UPDATE webhook_updates SET completed_at = datetime(\'now\'), claimed_at = NULL WHERE update_id = ?'
        ).bind(updateId).run();
        return new Response('ok', { status: 200 });
      } catch (e) {
        try {
          await DB.prepare('DELETE FROM webhook_updates WHERE update_id = ?').bind(updateId).run();
        } catch (cleanupError) {
          log('error', 'webhook_claim_release_failed', { update_id: updateId });
        }
        log('error', 'handler_error', { update_id: updateId, err: String(e && e.message || e) });
        return new Response('handler error', { status: 500 });
      }
    }

    return new Response('method not allowed', { status: 405 });
  },

  // Cron trigger: prune the 30-day window on a schedule so unmetered admin
  // activity is never depended on (see wrangler.toml [triggers] crons).
  async scheduled(event, env) {
    initEnv(env);
    // Every minute: send the next batch of a running broadcast (one cheap
    // query when there is none). Every 6 hours: housekeeping.
    if (event && event.cron === '* * * * *') {
      await processBroadcast(BCAST_BATCH_CRON);
      try { await syncBotCommands(); } catch (e) { log('error', 'commands_sync_failed', { err: String((e && e.message) || e) }); }
      try { await scanJobs(); } catch (e) { log('error', 'jobs_scan_failed', { err: String((e && e.message) || e) }); }
      return;
    }
    try { await postWeeklyJobsDigest(); } catch (e) { log('error', 'jobs_digest_failed', { err: String((e && e.message) || e) }); }
    await nudgeQuietBuyers();
    await trialDigest();
    await remindTgDownload();
    await remindRenewals();
    await remindTrialWeek();
    await remindReviews();
    await helpStuckUsers();
    await remindGennaBoxes();
    await pruneOld();
    await remindReferralPayouts();
    await sendMonthlyPartnerReports();
  },
};

// 🎄 The Genna banner (1080x1350 JPEG, base64), served at /brand/genna.jpg.
const GENNA_JPG_B64 = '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lG2WMn+7x4oWyxj5vHijbbGfmjj8rS7HvePFaXY97x4rS7HvePFaXY97x4qKyC7WTjtUkBidRyks74aZwUriFFZBdrJx2rQ337nmpbILtY+O1R2d81c2K0xKjgMrqNUtlF2sfHaorILtZOO1SQGJ1HKSzvhpnBSuIUVkF2snHatDffuealsgu1j47VHZ3zVzYrTEqOAyuo1S2UXax8dqisgu1k47VJAYnUcpLO+GmcFK4hRWQXaycdq0N9+55qWyC7WPjtUdnfNXNitMSo4DK6jVLZRdrHx2qKyC7WTjtUkBidRyks74aZwUriFFZBdrJx2rQ337nmpbILtY+O1R2d81c2K0xKjgMrqNUtlF2sfHaorILtZOO1SQGJ1HKSzvhpnBSuIUVkF2snHatDffuealsgu1j47VHZ3zVzYrTEqOAyuo1S2UXax8dqisgu1k47VJAYnUcpLO+GmcFK4hRWQXaycdq0N9+55qWyC7WPjtUdnfNXNitMSo4DK6jVLZRdrHx2qKyC7WTjtUkBidRyks74aZwUriFFZBdrJx2rQ337nmpbILtY+O1R2d81c2K0xKjgMrqNUtlF2sfHaorILtZOO1SQGJ1HKSzvhpnBSuIUVkF2snHapIHxupRRcpQtbde4HZinW6N7rznjxRtsbudIPFRcpQtbde4HZiv6g2/nM4K/dS8pQubdY4DbihbY282QeKbbo2OvNePFS8pQubdY4DbiouUoWtuvcDsxTrdG915zx4o22N3OkHiouUoWtuvcDsxX9QbfzmcFfupeUoXNuscBtxQtsbebIPFNt0bHXmvHipeUoXNuscBtxUXKULW3XuB2Yp1uje68548UbbG7nSDxUXKULW3XuB2Yr+oNv5zOCv3UvKULm3WOA24oW2NvNkHim26NjrzXjxUvKULm3WOA24qLlKFrbr3A7MU63Rvdec8eKNtjdzpB4qLlKFrbr3A7MV/UG385nBX7qXlKFzbrHAbcULbG3myDxTbdGx15rx4qXlKFzbrHAbcVFylC1t17gdmKdbo3uvOePFG2xu50g8VFylC1t17gdmK/qDb+czgr91LylC5t1jgNuKFtjbzZB4ptujY68148VLylC5t1jgNuKi5Sha269wOzFOt0b3XnPHijbY3c6QeKi5Sha269wOzFf1Bt/OZwV+6l5Shc26xwG3FC2xt5sg8U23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1x7Y0HrpjQeuPbGg9dMYpRWLWreCwgpWNB66Y0HrpjFKKxa1bwWEFKxoPXTGg9ce2NB66Y0Hrj2xoPXTGKUVi1q3gsIKVjQeumPrSa80/tj60mvNP7Y+tJrzT+2PrSa80/tj60mvNP7Y+tJrzT+2PrSa80/tj60muo/tj60muo/tj60muo/tj60muo/tj60muo/tj60muo/tj60muo/tj60muo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj60muo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmuo/tj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6vdj6zmur3Y+s5rq92PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrSa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrOa6j+2PrSa6j+2PrSa6j+2PrSa6j+2PrSa6j+2PrSa6j+2PrSa6j+2PrSa6j+2PrSa80/tj60mvNP7Y+tJrzT+2PrSa80/tj60mvNP7Y+tJrzT+2PrSa80/tj60mvNP7YJtZfB7ppx1vDNJVVSPCEOOy7OLtHMj+tUAIskDKdv/3SymM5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4nAzvNprxBtMVY3jps5h2mKubw12cTgZ3m014hv6arGZ00DmAuVFJ9Kd5xUq0q76/aEuVFZ9K9ob+mqzmNdQ4nAzvNprxBtMVY3jps5h2mKubw12cTgZ3m014hv6arGZ00DmAuVFJ9Kd5xUq0q76/aEuVFZ9K9ob+mqzmNdQ4nAzvNprxBtMVY3jps5h2mKubw12cTgZ3m014hv6arGZ00DmAuVFJ9Kd5xUq0q76/aEuVFZ9K9ob+mqzmNdQ4nAzvNprxBtMVY3jps5h2mKubw12cTgZ3m014hv6arGZ00DmAuVFJ9Kd5xUq0q76/aEuVFZ9K9ob+mqzmNdQ4nAzvNprxBtMVY3jps5m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3m18N55/HG82vhvA8kYRVuNr5bwrNkEHbja+G88/jjebXw3/8AB8+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fPnz58+fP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vkiLMJb/ANDuH3G9LlzA2CefOQtalWr8L8IwwwwwwwDzzzzzyhK5M/YnQqdjknzac0lqKJW/G1Tz754GUvYLZIsw73/pjo6F+O6VuTlDzzzzzwzzzzzzzAXUvWlO7M7Zh0DbjfWfpDBTxnBH/KXYJst9HXabC2XxxyRqb0H4F+ZPTzjzzz3zzzzzwDatW7E3KpywrmbJsk+awOEDbY7BQcKAoKl927YrtDVGs3oBuZmX8t6NTzzzzzzzzzzzwtasH0HwlaqF27nmnC1nMACty5wTahUubw8bJItoDnU//qJwJ6tXqP0Dzzzzzzzzzzzzypf8D2hf4D6zrhUO1xWqRawOfwj68ZF6w9IFYL1wyldvq12gb8L2tf0L3zzzzzy0wwwxyh/8D2pfoD0Oun3wKimrIGC2sMVxAxzz6a52aT0kpb2OjnSpbwDytf0P4xwwwz3zzzzzyjf8FWpMIAEOtlAOYmur+T8UikdH/JTKp3DXSryNe/8AQIpQCC4B8rT9D+99888x99999+Df/A9BGKEIDrX7YgFWXf6BOffkvYoKaxgfhn+Fin2C/ApBuCcJWvW9DU99999899999qL3jQ8J2+U9P/JMrHB/tqsO9tu+ydWJjaJdsqu1GUwPJetf+W+ne/S1jB99999999999t/TBCw5SwCxx35XqCQUwGr33HvIE4s6R4InJj1DbRD+z2xwiSSRoBCDXt9999999999995HtKe7OMKPPbOLmPNI/wC9qkniafWU5STVWU1D9Pzjo3ezXKHvifKfr0//AH33333333331WMEINcICIERMY3dkRcgAk4HddWTwjybb+lkkIk1Uyc9IUkIAJUAMIPdX3333333333338/3tX3zbpHCHI8Mwqas9bVnsodG9g2WilywaPsAsk3uHHJLzb79Py9333333333333323kt6My456PLVg9v1CwDrYgmmFd/PWSmOsj7Koftfk/p/CHY4y03cw+/33333333333333cPH8d0w7NjQsLeeS7b14k0wMLVTAmoUxnx+SEzf2MF3IWwZ4h1uJXf333333//AN99999/5y3DEua4ZG5LHnnmgoOQ9yrnBBRyq714kKr2nhngZtQb6MtAVxz7/wDffffffffffffffb8sedHCMn6EWS6y+XXpcGmTK6coKreWCr1Xm6W6WXZ3mIGDWe89Pfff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';
