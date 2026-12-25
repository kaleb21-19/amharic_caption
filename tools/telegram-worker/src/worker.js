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
    return { url: DL_RELEASE_ORIGIN + (m[1] ? 'download/' + m[1] + '/' : 'latest/download/') + m[2], name: m[2], latest: !m[1] };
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
  out.set('Access-Control-Allow-Origin', 'https://web.telegram.org');   // the Mini App's download box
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
  try { const lr = await latestRelease(); ver = (lr && (/^mac-/.test(t) && lr.mac ? lr.mac.version : lr.version)) || ''; } catch (e) {}   // Windows first: a Mac file is the Mac version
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
    // Windows first: while the newest release has no Mac files, a Mac file is
    // only "old" against the newest release that has them
    const macV = (lr.mac && lr.mac.version) || latest;
    const want = (t) => (/^mac-/.test(t) ? macV : latest);
    const key = macV === latest ? latest : latest + '/' + macV;
    const s = await getSettings();
    if (s.tg_dl_reminded === key) return;
    const vnum = (x) => String(x || '0').split('.').map((n) => Number(n) || 0);
    const older = (a, b) => { const x = vnum(a), y = vnum(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); } return false; };
    const stale = ts.filter((t) => !files[t].version || older(files[t].version, want(t)));
    if (!stale.length) return;
    await setSetting('tg_dl_reminded', key);
    const lines = stale.map((t) => `• ${esc(TG_DL_TARGETS.find((x) => x[0] === t)[1])}: ${files[t].version ? 'v' + esc(files[t].version) : 'uploaded ' + esc(files[t].at || '?')} → send <code>amharic-captions-${t}.zip</code> of v${esc(want(t))}`);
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
  try { await sendGuideVideo(chatId, 'install'); } catch (e) { /* the file is what matters */ }
}

// ── 🎬 guide videos (owner, 2026-12-23) ──────────────────────────────────
// The owner sends a video to the bot with the caption install / premiere /
// capcut / davinci. The bot keeps its file_id: the chat gets it as a video, and
// the Mini App plays it from /v/<name>.mp4, streamed from Telegram by the
// worker (the bot token never reaches a phone). A bot may read files up to
// 20 MB, so a bigger video plays in the chat only.
const GUIDE_VIDEOS = [['install', '📲 Install · አጫጫን'], ['premiere', 'Premiere Pro / After Effects'], ['capcut', 'CapCut'], ['davinci', 'DaVinci Resolve']];
const GUIDE_MAX = 20 * 1048576;
async function guideVideos() {
  const s = await getSettings();
  const out = {};
  for (const [k] of GUIDE_VIDEOS) {
    try { const v = JSON.parse(s['tgvid_' + k] || 'null'); if (v && v.file_id) out[k] = v; } catch (e) { /* not set */ }
  }
  return out;
}
function guideName(caption) {
  const c = String(caption || '').trim().toLowerCase().replace(/^[#/]/, '');
  return GUIDE_VIDEOS.some(([k]) => k === c) ? c : null;
}
async function saveGuideVideo(chatId, uid, msg) {
  const name = guideName(msg.caption);
  const f = msg.video || msg.document;
  const v = { file_id: f.file_id, size: f.file_size || 0, dur: f.duration || 0, at: new Date().toISOString().slice(0, 10) };
  await setSetting('tgvid_' + name, JSON.stringify(v));
  await kvDel('tgvid_path:' + name);
  await audit(uid, 'guide_video', name);
  const info = [v.size ? Math.round(v.size / 104857.6) / 10 + ' MB' : '', v.dur ? Math.floor(v.dur / 60) + ':' + String(v.dur % 60).padStart(2, '0') : ''].filter(Boolean).join(', ');
  await sendText(chatId,
    `✅ <b>Saved as the ${esc(name)} video</b>${info ? ' (' + info + ')' : ''}.\n\n` +
    (name === 'install'
      ? 'Customers see it in the Mini App (Install guide, and while a download starts), and the bot sends it right after the program file.'
      : 'Customers see it in the Mini App with the install video (Install guide).') +
    (v.size > GUIDE_MAX
      ? '\n\n⚠️ It is over 20 MB: Telegram lets a bot read only 20 MB, so the app cannot play it inside: customers get it in the chat instead. Export it under 20 MB (720p is plenty) and send it again to play it in the app.'
      : '') +
    '\n\n<i>To replace it, send a new video with the same caption.</i>');
}
async function sendGuideVideo(chatId, name) {
  const v = (await guideVideos())[name];
  if (!v) return false;
  const label = (GUIDE_VIDEOS.find((x) => x[0] === name) || [])[1] || name;
  const r = await safeSend(tg(TOKEN, 'sendVideo', { chat_id: chatId, video: v.file_id, caption: '🎬 ' + esc(label), parse_mode: 'HTML', supports_streaming: true }));
  return !!(r && r.ok);
}
async function serveGuideVideo(request, name) {
  const v = (await guideVideos())[name];
  if (!v || v.size > GUIDE_MAX) return new Response('not found', { status: 404 });
  let path = await kvGet('tgvid_path:' + name);
  if (!path) {
    const r = await tg(TOKEN, 'getFile', { file_id: v.file_id });
    path = r && r.ok && r.result && r.result.file_path;
    if (!path) return new Response('not found', { status: 404 });
    await kvPut('tgvid_path:' + name, path, 3000);   // Telegram keeps a file path for an hour
  }
  const headers = {};
  const range = request.headers.get('Range') || '';
  if (/^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  let up;
  try { up = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${path}`, { method: request.method === 'HEAD' ? 'HEAD' : 'GET', headers }); }
  catch (e) { return new Response('unavailable', { status: 502 }); }
  if (!(up.status === 200 || up.status === 206)) { await kvDel('tgvid_path:' + name); return new Response('unavailable', { status: 502 }); }
  const out = new Headers();
  for (const k of ['Content-Length', 'Content-Range']) { const x = up.headers.get(k); if (x) out.set(k, x); }
  out.set('Content-Type', 'video/mp4');
  out.set('Accept-Ranges', 'bytes');
  out.set('Cache-Control', 'public, max-age=3600');
  return new Response(request.method === 'HEAD' ? null : up.body, { status: up.status, headers: out });
}

// ── 💬 support chat in the app (owner, 2026-12-23) ─────────────────────────
// A question written in the Mini App reaches the admins in the bot as a card
// (who it is, their license, their last order). An admin answers by replying
// to the card (or ✍️ Reply, then typing): the answer shows in the app and is
// sent to the customer's chat. The thread lives in D1 (support_msgs, 0031).
async function supportWho(uid) {
  const lines = [];
  try {
    const rows = await appLicRows(uid);
    const today = todayEatDate();
    for (const c of rows.slice(0, 3)) {
      const exp = String(c.expiry || '00000000');
      lines.push('🔑 ' + (c.revoked ? 'revoked' : exp === '00000000' ? 'forever' : (parseYmd(exp) > today ? 'until ' : 'ended ') + lastDay(exp)) + ' · <code>' + esc(c.machine_id) + '</code>');
    }
    if (!rows.length) lines.push('🔑 no license');
  } catch (e) { /* skip */ }
  try { const o = await appOrder(uid); if (o) lines.push('🧾 order #' + o.id + ' · ' + o.status); } catch (e) { /* skip */ }
  return lines.join('\n');
}
async function supportThread(uid) {
  const rows = ((await DB.prepare('SELECT id, dir, text, photo, created_at FROM support_msgs WHERE uid = ? ORDER BY id DESC LIMIT 60').bind(String(uid)).all()).results || []).reverse();
  await DB.prepare("UPDATE support_msgs SET seen = 1 WHERE uid = ? AND dir = 'out' AND seen = 0").bind(String(uid)).run();
  return rows.map((r) => ({ id: r.id, dir: r.dir, text: r.text || '', photo: !!r.photo, at: r.created_at }));
}
async function appSupport(user, body) {
  const uid = String(user.id);
  const text = String((body && body.text) || '').trim().slice(0, 2000);
  const img = String((body && body.image) || '');
  let m = null;
  if (img) {
    m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(img);
    if (!m || m[2].length < 2000 || m[2].length > 7000000) return { ok: false, error: 'image' };
  }
  if (!text && !m) return { ok: false, error: 'empty' };
  const who = await supportWho(uid);
  const nm = [user.first_name, user.last_name].filter(Boolean).join(' ') || 'Customer';
  const card = '💬 <b>Support · from the app</b>\n' + esc(nm) + (user.username ? ' (@' + esc(user.username) + ')' : '') + ' · <code>' + uid + '</code>\n' + who +
    '\n\n' + (text ? esc(text) : '<i>(a screenshot, above)</i>') +
    '\n\n<i>↩️ Reply to this message, or tap ✍️ Reply, to answer: it shows in their app and chat.</i>';
  const kb = [[{ text: '✍️ Reply', callback_data: 'admin:sup:' + uid }]];
  let photo = null;
  for (const adm of adminUids()) {
    let replyTo;
    if (m) {
      const r = await safeSend(tg(TOKEN, 'sendPhoto', { chat_id: adm, photo: photo || 'data:image/jpeg;base64,' + m[2], caption: '📷 ' + nm.slice(0, 60) }));
      const ph = r && r.ok && r.result && r.result.photo;
      if (ph && !photo) photo = ph[ph.length - 1].file_id;
      if (r && r.ok && r.result) replyTo = r.result.message_id;
    }
    const c = await safeSend(tg(TOKEN, 'sendMessage', Object.assign({ chat_id: adm, text: card, parse_mode: 'HTML', reply_markup: { inline_keyboard: kb } }, replyTo ? { reply_to_message_id: replyTo } : {})));
    if (c && c.ok && c.result) await kvPut('supcard:' + adm + ':' + c.result.message_id, uid, 60 * 86400);
  }
  await DB.prepare("INSERT INTO support_msgs (uid, dir, text, photo, created_at) VALUES (?, 'in', ?, ?, ?)").bind(uid, text, photo, Date.now()).run();
  await addFunnel(uid, 'app_support');
  return { ok: true, msgs: await supportThread(uid) };
}
// An admin's message that answers a support card: a reply to the card, or the
// next text after ✍️ Reply. Returns true when it was such an answer.
async function supportAdminReply(msg, adminUid, chatId, text) {
  if (text.startsWith('/')) { if (await kvGet('supto:' + adminUid)) await kvDel('supto:' + adminUid); return false; }
  let to = null;
  const rt = msg.reply_to_message;
  if (rt && rt.message_id) to = await kvGet('supcard:' + chatId + ':' + rt.message_id);
  if (!to) to = await kvGet('supto:' + adminUid);
  if (!to) return false;
  if (!text) { await sendText(chatId, '✍️ Text only: type the answer (a reply to the card).'); return true; }
  await kvDel('supto:' + adminUid);
  await DB.prepare("INSERT INTO support_msgs (uid, dir, text, created_at) VALUES (?, 'out', ?, ?)").bind(String(to), text.slice(0, 3000), Date.now()).run();
  const r = await safeSend(tg(TOKEN, 'sendMessage', {
    chat_id: to, text: '💬 <b>Amharic Captions · Support</b>\n\n' + esc(text), parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: '📱 በአፑ ይመልሱ · Reply in the app', web_app: { url: APP_URL + '#support' } }]] },
  }));
  await sendText(chatId, r && r.ok ? '✅ Sent: they see it in the app and in their chat.' : '✅ Saved: they see it in the app (the bot cannot write to their chat).');
  await audit(adminUid, 'support_reply', String(to));
  return true;
}

// ── 🆕 What's new, in the Mini App (owner, 2026-12-23) ─────────────────────
// The panel already has a hand-written list per version (panel/js/main.js
// WHATS_NEW, Amharic + English, newest first). The app shows its newest entry
// from the latest release, so the owner writes the news once. Cached per
// release; a failed read hides the card for 10 minutes.
function parseWhatsNew(src) {
  const a = String(src || '').indexOf('const WHATS_NEW = {');
  if (a < 0) return null;
  const S = "'((?:[^'\\\\]|\\\\.)*)'";
  const m = new RegExp("'(\\d{1,4}\\.\\d{1,4}\\.\\d{1,4})':\\s*\\{\\s*banner:\\s*\\{\\s*am:\\s*" + S + ",\\s*en:\\s*" + S + ",?\\s*\\},\\s*items:\\s*\\[([\\s\\S]*?)\\]\\s*,?\\s*\\}").exec(src.slice(a, a + 20000));
  if (!m) return null;
  const un = (s) => s.replace(/\\(.)/g, '$1');
  const amL = /\s*—?\s*ፈቃድዎ እንደቀድሞው ይቀጥላል።?/g, enL = /\s*—?\s*your license stays the same\.?/gi;
  const clean = (s, re) => un(s).replace(re, '').replace(/^⬆\s*/, '').trim();
  const items = [];
  const ir = new RegExp('\\{\\s*am:\\s*' + S + ',\\s*en:\\s*' + S + '[^}]*\\}', 'g');
  let it;
  while ((it = ir.exec(m[4])) && items.length < 3) items.push({ am: un(it[1]), en: un(it[2]) });
  return { v: m[1], am: clean(m[2], amL), en: clean(m[3], enL), items };
}
async function appNews() {
  const rel = await latestRelease();
  if (!rel || !rel.version) return null;
  const k = 'appnews:' + rel.version;
  let out = null;
  const c = await kvGet(k);
  if (c) { try { out = JSON.parse(c); } catch (e) { out = null; } }
  else {
    try {
      const res = await fetch('https://raw.githubusercontent.com/kaleb21-19/amharic_caption/v' + rel.version + '/panel/js/main.js', { headers: { 'User-Agent': 'amharic-captions-worker' } });
      if (res.ok) out = parseWhatsNew(await res.text());
    } catch (e) { log('warn', 'app_news_failed', { err: String((e && e.message) || e) }); }
    await kvPut(k, JSON.stringify(out || {}), out ? 7 * 86400 : 600);
  }
  return out && out.v ? Object.assign({}, out, { latest: rel.version }) : null;
}

// ── 🎁 Invite friends: free days (owner, 2026-12-24) ──────────────────────
// A buyer's reward is no longer cash sent by hand: when the owner approves a
// friend's payment, days are added to the inviter's license (+30 for a year,
// +14 for 3 months, +7 for 1 month) and the panel picks the new date up by
// itself. Only an inviter with no timed license (forever) keeps the cash
// reward. Partners (influencers) are unchanged: cash. Rows: referral_rewards
// status 'days' + days (0032); the friend's first name on referrals (0032).
const REF_DAYS = { y1: 30, forever: 30, m3: 14, m1: 7 };
// The license that gets the days: the active one that ends first, else the
// one that ended last (the days then count from today).
async function refDaysTarget(uid) {
  const rows = (await appLicRows(uid)).filter((r) => !r.revoked && r.expiry && r.expiry !== '00000000' && isValidMid(r.machine_id));
  if (!rows.length) return null;
  const today = ymd(todayEatDate());
  const act = rows.filter((r) => String(r.expiry) > today).sort((a, b) => (a.expiry < b.expiry ? -1 : 1));
  return act[0] || rows.sort((a, b) => (a.expiry < b.expiry ? 1 : -1))[0];
}
// An inviter with no timed license (forever): free days to GIVE instead — a
// gift code for that many days (owner, 2026-12-24), redeemed like any gift.
async function refGiveCode(o, days) {
  const claim = await DB.prepare("UPDATE referral_rewards SET status = 'gift', days = ?, paid_at = datetime('now') WHERE order_id = ? AND status = 'earned'").bind(days, o.id).run();
  if (!claim || !claim.meta || !claim.meta.changes) return null;
  for (let i = 0; i < 5; i++) {
    const code = newActivationCode();
    try {
      await DB.prepare("INSERT INTO activation_codes (code, order_id, uid, expiry) VALUES (?, ?, ?, '00000000')").bind(code, -o.id, String(o.referrer_uid)).run();
      await audit(String(o.referrer_uid), 'ref_gift', `${code} · ${days} days (order #${o.id})`);
      return { days, code };
    } catch (e) { if (/UNIQUE/i.test(String(e && e.message)) && i < 4) continue; break; }
  }
  await DB.prepare("UPDATE referral_rewards SET status = 'earned', days = NULL, paid_at = NULL WHERE order_id = ?").bind(o.id).run();
  return null;
}
async function refGiveDays(o) {
  if (!o || !o.referrer_uid || isPartnerKey(o.referrer_uid)) return null;
  // settings referral_reward_kind = 'cash': the old cash rewards for everyone (kept for the owner)
  if ((await getSettings()).referral_reward_kind === 'cash') return null;
  const days = REF_DAYS[o.plan] || 0;
  if (!days) return null;
  const c = await refDaysTarget(o.referrer_uid);
  if (!c) return isBuyer(o.referrer_uid).then((b) => (b ? refGiveCode(o, days) : null));
  const claim = await DB.prepare("UPDATE referral_rewards SET status = 'days', days = ?, paid_at = datetime('now') WHERE order_id = ? AND status = 'earned'").bind(days, o.id).run();
  if (!claim || !claim.meta || !claim.meta.changes) return null;
  try {
    const expiry = planExpiry(days, c.expiry);
    const key = await keyFor(c.machine_id, expiry);
    await DB.prepare('UPDATE customers SET expiry = ?, key = ? WHERE machine_id = ?').bind(expiry, key, c.machine_id).run();
    try { await DB.prepare('UPDATE customers SET renew_nudged = NULL WHERE machine_id = ?').bind(c.machine_id).run(); } catch (e) { /* 0028 */ }
    await audit(String(o.referrer_uid), 'ref_days', `+${days} days ${c.machine_id} → ${expiry} (order #${o.id})`);
    return { days, expiry, mid: c.machine_id };
  } catch (e) {
    await DB.prepare("UPDATE referral_rewards SET status = 'earned', days = NULL, paid_at = NULL WHERE order_id = ?").bind(o.id).run();
    log('error', 'ref_days_failed', { order: o.id, err: String((e && e.message) || e) });
    return null;
  }
}
// attachReferral, plus the friend's first name for the inviter's list.
async function attachRef(uid, code, name) {
  const r = await attachReferral(uid, code);
  if (r === 'ok' && name) { try { await DB.prepare('UPDATE referrals SET friend_name = ? WHERE friend_uid = ?').bind(String(name).slice(0, 40), String(uid)).run(); } catch (e) { /* 0032 */ } }
  return r;
}
const refAppLink = (code) => `${BOT_LINK}?startapp=r_${code}`;
// The inviter's screen in the app (null: programme off / not a buyer / a partner).
async function appInvite(user) {
  const uid = String(user.id);
  const t = refTerms(await getSettings());
  if (!t.on || !(await isBuyer(uid)) || (await partnerByUid(uid))) return null;
  const code = await refCodeFor(uid);
  if (user.first_name) await kvPut('refname:' + code, String(user.first_name).slice(0, 40), 90 * 86400);
  const target = await refDaysTarget(uid);
  const rows = ((await DB.prepare(
    `SELECT r.friend_name, r.created_at, w.status, w.days, w.amount_etb FROM referrals r
     LEFT JOIN referral_rewards w ON w.friend_uid = r.friend_uid AND w.referrer_uid = r.referrer_uid
     WHERE r.referrer_uid = ? ORDER BY r.created_at DESC LIMIT 30`).bind(uid).all()).results) || [];
  const friends = rows.map((r) => ({ name: r.friend_name || '', bought: !!r.status, days: r.status === 'days' ? (r.days || 0) : 0, gift: r.status === 'gift' ? (r.days || 0) : 0, etb: r.status === 'earned' || r.status === 'paid' ? (r.amount_etb || 0) : 0 }));
  const link = refAppLink(code);
  return {
    link, share: shareUrl(link, t), discount: t.discount,
    days: { y1: REF_DAYS.y1, m3: REF_DAYS.m3, m1: REF_DAYS.m1 },
    cash: 0, gift: !target,
    friends, bought: friends.filter((f) => f.bought).length,
    totalDays: friends.reduce((a, f) => a + f.days, 0), totalEtb: friends.reduce((a, f) => a + f.etb, 0), gifts: friends.filter((f) => f.gift).length,
  };
}
// A friend opened the app from an invite link: who invited them, the discount.
async function appInvitedBy(user, ref) {
  const m = /^r_([A-Za-z0-9]{3,20})$/.exec(String(ref || ''));
  if (m) await attachRef(String(user.id), m[1], user.first_name || '');
  const offer = await referralOffer(String(user.id));
  if (!offer || offer.partner) return offer ? { discount: offer.discount, name: '' } : null;
  const row = await DB.prepare('SELECT code FROM referrals WHERE friend_uid = ?').bind(String(user.id)).first();
  return { discount: offer.discount, name: (row && (await kvGet('refname:' + row.code))) || '' };
}

// ── ✅ Get started, for a new buyer (owner, 2026-12-24) ────────────────────
// After the latest approved order: Paid ✓ → Downloaded → Activated, so every
// buyer gets to the point where it works. Activated = the key (or the code)
// was used by the panel since the order; downloaded = the bot sent the file,
// or the app downloaded it (the app keeps that), or it is activated. Not for
// gifts, nor for a renewal of a computer already in use.
async function appStart(uid) {
  const o = await DB.prepare("SELECT id, machine_id, created_at FROM orders WHERE uid = ? AND status = 'approved' ORDER BY id DESC LIMIT 1").bind(String(uid)).first();
  if (!o) return null;
  if (await giftOf(o.id)) return null;
  const code = isCodePlaceholder(o.machine_id);
  let act = false;
  let mid = code ? null : String(o.machine_id || '').toLowerCase();
  if (code) {
    const ac = await DB.prepare('SELECT redeemed_mid FROM activation_codes WHERE order_id = ?').bind(o.id).first();
    if (ac && ac.redeemed_mid) { act = true; mid = String(ac.redeemed_mid).toLowerCase(); }
  }
  if (mid) {
    const before = await DB.prepare('SELECT 1 AS x FROM key_activations WHERE mid = ? AND first_seen < ? LIMIT 1').bind(mid, o.created_at).first();
    if (before) return null;
    if (!act) act = !!(await DB.prepare('SELECT 1 AS x FROM key_activations WHERE mid = ? AND last_seen >= ? LIMIT 1').bind(mid, o.created_at).first());
  }
  const dl = act || !!(await DB.prepare("SELECT 1 AS x FROM funnel WHERE uid = ? AND event IN ('tg_download', 'app_dl', 'app_dlf') AND ts >= ? LIMIT 1").bind(String(uid), o.created_at).first());
  return { id: o.id, code, dl, act };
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
    (t.on ? (t.week ? `🎁 <b>${freeAm(t)}</b> · <i>${freeEn(t)}</i>\n\n` : `🎁 <b>${t.minutes} ደቂቃ በነጻ</b> · <i>Try ${t.minutes} minutes free</i>\n\n`) : '\n') +
    '👇 ሁሉም ነገር በአፑ ውስጥ ነው · <i>Everything is in the app</i>' + invited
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
// ⏰ Early renewal bonus (owner, 2026-12-24): renewing a license BEFORE it
// ends adds these free days on top (approve, and a phone code that renews).
const EARLY_BONUS_DAYS = 7;
// The day (YYYYMMDD, Ethiopian time) of a UTC 'YYYY-MM-DD HH:MM:SS' stamp.
const eatYmdOf = (ts) => { const t = Date.parse(String(ts || '').replace(' ', 'T') + 'Z'); return Number.isFinite(t) ? ymd(new Date(t + 3 * 3600 * 1000)) : ymd(todayEatDate()); };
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
  let target = null;
  try { target = await refDaysTarget(uid); } catch (e) { target = null; }
  if (target || (await getSettings()).referral_reward_kind !== 'cash') {
    let dn = 0;
    try { const d = await DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(days), 0) AS d FROM referral_rewards WHERE referrer_uid = ? AND status IN ('days', 'gift')").bind(String(uid)).first(); dn = d || { n: 0, d: 0 }; } catch (e) { dn = { n: 0, d: 0 }; }
    await show('🎁 <b>ጓደኛ ይጋብዙ · Invite friends</b>\n\n' +
      'ይህን ሊንክ ለጓደኞችዎ ያጋሩ፦\n' + `<code>${refAppLink(await refCodeFor(uid))}</code>\n\n` +
      `ጓደኛዎ በሊንክዎ ሲገዛ${t.discount > 0 ? ` <b>${money(t.discount)} ብር</b> ይቀንስለታል፤ እርስዎ ደግሞ` : ''} <b>${target ? REF_DAYS.y1 + ' ነጻ ቀን' : 'ለሌላ ሰው የሚሰጡት ' + REF_DAYS.y1 + ' ቀን ስጦታ'}</b> ያገኛሉ።\n` +
      `<i>When a friend buys with your link${t.discount > 0 ? `, they save ${money(t.discount)} ETB and` : ','} you get ${target ? REF_DAYS.y1 + ' free days' : 'a ' + REF_DAYS.y1 + '-day gift code to give someone'}.</i>\n\n` +
      `<i>3 ወር ከገዛ ${REF_DAYS.m3} ቀን · 1 ወር ከገዛ ${REF_DAYS.m1} ቀን · if they buy 3 months: ${REF_DAYS.m3} days, 1 month: ${REF_DAYS.m1} days.</i>\n\n` +
      (dn.n ? `📊 <b>${dn.n}</b> ጓደኛ ገዝቷል · <b>${dn.d} ነጻ ቀን</b> አግኝተዋል\n<i>${dn.n} friend${dn.n > 1 ? 's' : ''} bought · you got ${dn.d} free days</i>\n\n` : '') +
      (target ? '✅ ቀኖቹ በራሳቸው ይጨመራሉ · <i>the days are added by themselves.</i>' : '✅ ኮዱ ክፍያቸው ሲረጋገጥ ይላክልዎታል · <i>the code is sent to you when their payment is approved.</i>'),
      [[{ text: '📱 በአፑ ይክፈቱ · Open in the app', web_app: { url: APP_URL + '#invite' } }],
       [{ text: '📤 ሊንኩን ያጋሩ · Share link', url: shareUrl(refAppLink(await refCodeFor(uid)), t) }],
       back]);
    return;
  }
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
  // 💬 an admin answering a support question from the app
  if (isAdmin(user.id) && (await supportAdminReply(msg, uid, chatId, text))) return;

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
    // ?start=tiktok (the link in the TikTok bio): count where people came from, then the usual home.
    if (privateChat && startArg && startArg[1] === 'tiktok') { try { await addFunnel(uid, 'src_tiktok'); } catch (e) {} }
    if (privateChat && startArg && startArg[1] === 'genna') {
      if ((await giftWindow()).on) { await openGennaGift(uid, chatId); return; }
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
        const reason = inv ? await attachRef(uid, inv[1], first) : null;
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
  // 🎬 the owner's guide video: a video with the caption install / premiere / capcut / davinci
  if (privateChat && isAdmin(user.id) && (msg.video || (msg.document && /^video\//i.test(String(msg.document.mime_type || '')))) && guideName(msg.caption)) {
    await saveGuideVideo(chatId, uid, msg);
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
const TIKTOK_URL = 'https://www.tiktok.com/@amhariccaptions';
const GROUP_POST_KB = () => [
  [{ text: '📱 አፑን ይክፈቱ · Open the app', url: BOT_LINK + '?startapp' }],
  [{ text: '📥 ነጻ ይሞክሩ · Try it free', url: BOT_LINK + '?start=dl' }],
  [{ text: '💬 ጥያቄ ካለዎት · Ask us', url: SUPPORT_URL }],
  [{ text: '🎵 TikTok · @amhariccaptions', url: TIKTOK_URL }],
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
    const t = trialTerms(await getSettings());
    if (t.week) return '🎁 ' + 'ፕሮግራሙን ይጫኑ፣ ቪዲዮ ያስገቡ፣ «ካፕሽን ፍጠር» ን ይጫኑ — <b>' + freeAm(t) + '</b>። ክፍያ አያስፈልግም።\n' +
      '<i>Install the program, add a video, press Make captions: ' + freeEn(t) + '. No payment.</i>';
    const mins = t.minutes;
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
  const jobsFree = trialTerms(await getSettings());
  const text =
    '📊 <b>የዚህ ሳምንት የኤዲቲንግ ስራዎች · This week in editing jobs</b>\n\n' +
    `💼 <b>${n}</b> ስራዎች ከ <b>${ch}</b> የስራ ቻናሎች ተለጥፈዋል።\n` +
    `<i>${n} video editing jobs from ${ch} job channels, posted as they appeared.</i>\n\n` +
    'አዳዲሶቹ በደቂቃዎች ውስጥ ይለጠፋሉ። ኤዲተር ጓደኛዎን ይጋብዙ!\n' +
    '<i>New ones appear within minutes. Know an editor? Share it.</i>\n\n' +
    `🎬 ለቪዲዮዎችዎ የአማርኛ ካፕሽን? <b>Amharic Captions Pro</b> — ${freeAm(jobsFree)}፣ ያለ ኢንተርኔት። @AmharicCaptionsBot\n` +
    `<i>Amharic captions for your videos? Amharic Captions Pro — ${freeEn(jobsFree)}, works offline.</i>`;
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
    '📲 እስከዚያው ፕሮግራሙን ያውርዱ (አፑ ውስጥ)። <i>Meanwhile, get the program (in the app).</i>';
}

async function homeScreen(uid, first = '', offer = null) {
  const st = await customerState(uid);
  if (st.kind === 'pending') {
    return { text: pendingText(st, first), kb: [[APP_BTN]] };
  }
  if (st.kind === 'owner') {
    const name = first ? `${esc(first)}, ` : '';
    return {
      text: `✅ ${name}<b>አማርኛ ካፕሽን ፕሮ አለዎት።</b>\n<i>You own Amharic Captions Pro.</i>\n\n` +
        '👇 ፈቃድዎ፣ ቁልፍዎ፣ ማደሻ እና ስጦታ — በአፑ ውስጥ · <i>Your license, key, renewal and gifts are in the app</i>',
      kb: [[APP_BTN], ...(await inviteRow(uid))],   // Invite only while referrals are ON
    };
  }
  return {
    text: await heroText(first, offer),
    // 2026-12-23 (owner): the app is the product; the chat shows one button.
    kb: [[APP_BTN]],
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
      const t = trialTerms(await getSettings());
      if (t.week) return '🎁 <b>በነጻ መሞከር / Free trial</b>\n\n' + 'ፕሮግራሙን ይጫኑ፣ ቪዲዮ ያስገቡ፣ «ካፕሽን ፍጠር» ን ይጫኑ — <b>' + freeAm(t) + '</b>። ክፍያ አያስፈልግም።\n' +
      '<i>Install the program, add a video, press Make captions: ' + freeEn(t) + '. No payment.</i>';
      const mins = t.minutes;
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
      const t = trialTerms(await getSettings());
      const mins = t.minutes;
      return '📱 <b>በስልክ ይሰራል? / Does it work on my phone?</b>\n\n' +
        '🛠 መሣሪያው <b>በኮምፒውተር ላይ ይሰራል</b> — Windows ወይም Mac።\n' +
        '<i>The tool runs on a computer — Windows or Mac.</i>\n\n' +
        '📱 የCapCut የስልክ መተግበሪያው .srt ፋይል አይገባውም።\n' +
        '<i>The CapCut phone app cannot import .srt files.</i>\n\n' +
        '💻 ኮምፒውተር ካለዎት፦ በ«Amharic Captions Studio» ካፕሽኖችን ይሥራሉ፤ ከዚያ በኮምፒውተሩ ላይ በCapCut ያስገቡ (Text → Captions → Import)።\n' +
        '<i>If you have a computer: make the captions in “Amharic Captions Studio”, then use CapCut on the computer (Text → Captions → Import).</i>\n\n' +
        (t.week ? `🎁 <b>${freeAm(t)}</b> — ይጫኑና ይጀምሩ።\n<i>${freeEn(t)}: install and start.</i>`
          : `🎁 በነጻ ይሞክሩ፦ <b>${mins} ደቂቃ በነጻ</b> — ይጫኑ፣ ከዚያ በፕሮግራሙ ውስጥ «በቴሌግራም ይቀበሉ» ይጫኑ።\n` +
        `<i>Try ${mins} minutes free — install, then press “Get them in Telegram” in the program.</i>`);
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
    const nudgeFree = trialTerms(await getSettings());
    const res = await sendText(uid,
      '👋 ቀደም ብለው የክፍያ ገጹን ከፍተው ነበር — ጥያቄ አለዎት? መልሶቹ ከታች ናቸው።\n' +
      '<i>You opened the payment page earlier — any questions? The answers are below.</i>\n\n' +
      (nudgeFree.week ? `🎁 መጀመሪያ በነጻ ይሞክሩ፦ <b>${freeAm(nudgeFree)}</b>።\n<i>Try it first: ${freeEn(nudgeFree)}.</i>\n\n`
        : `🎁 መጀመሪያ <b>${nudgeFree.minutes} ደቂቃ በነጻ</b> መሞከር ይችላሉ።\n<i>You can try ${nudgeFree.minutes} minutes free first.</i>\n\n`) +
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
  const inside = today >= start && today <= end;
  // With the full week on, the same dates carry the 7-day gift and the box stays closed.
  const gift = s.trial_week === '1' && s.genna_on !== '0';
  const on = s.genna_on !== '0' && !gift;
  return { on, start, end, inside, gift, open: on && inside, soon: on && today < start };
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
  if (t.gift && user && (await gennaRow(user.id))) { /* a box opened before the switch keeps its code */ }
  else if (!t.on || (!t.open && !t.soon)) return null;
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
  if (t.gift) {
    const n = await DB.prepare(
      'SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN week_start IS NOT NULL THEN 1 ELSE 0 END), 0) AS used, ' +
      `COALESCE(SUM(CASE WHEN (SELECT COUNT(DISTINCT date(r.created_at, '+3 hours')) FROM trial_runs r WHERE r.machine_id = g.machine_id AND r.seconds > 0 AND r.refunded = 0 AND r.created_at >= g.week_start) >= 3 THEN 1 ELSE 0 END), 0) AS habit, ` +
      'COALESCE(SUM(CASE WHEN lower(g.machine_id) IN (SELECT lower(machine_id) FROM customers WHERE revoked = 0) THEN 1 ELSE 0 END), 0) AS bought ' +
      'FROM trial_grants g WHERE gift_at IS NOT NULL').first();
    const today = ymdDash(ymd(todayEatDate()));
    const txt = `🎄 <b>Genna gift: ${WEEK_DAYS} full days</b> — ` + (t.inside ? '🟢 OPEN' : today < t.start ? '🕒 starts ' + t.start : '⚪ ended') + '\n\n' +
      `📅 ${t.start} → ${t.end} (Ethiopian time)\n\n` +
      `🎁 Opened the gift: <b>${n.n}</b>\n🎬 Made captions with it: <b>${n.used}</b>\n📆 Used it on 3+ days: <b>${n.habit}</b>\n💰 Bought: <b>${n.bought}</b>\n\n` +
      'For people who tried it before and have no license. The gift box is closed while the 7 full days are on.\n' +
      'Change dates: <code>/genna 2026-12-30 2027-01-08</code>';
    const k = [[{ text: '📣 Send the gift (preview first)', callback_data: 'admin:genna:send' }], [{ text: '⏸ Turn off', callback_data: 'admin:genna:off' }]];
    const e = messageId ? await editText(chatId, messageId, txt, k) : null;
    if (!e || !e.ok) await sendText(chatId, txt, k);
    return;
  }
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
    photo: FAST_BASE + '/brand/genna.jpg?v=2',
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
  if (Number(orderId) < 0) return { from: '', ref: true };   // an invite reward code (order_id = -the friend's order)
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
#mine{margin-bottom:28px}#mine:empty{display:none}#mine>:first-child{margin-top:0}#mine .ord+.mem{margin-top:12px}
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
.soc{display:flex;justify-content:center;margin-top:26px}
.soc a{display:inline-flex;align-items:center;gap:10px;padding:11px 18px;border-radius:99px;background:var(--card);border:1px solid var(--line2);color:var(--ink);font-size:14px;font-weight:600;text-decoration:none;cursor:pointer}
.soc a small{color:var(--muted);font-weight:400}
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
.sheet{position:fixed;inset:0;z-index:40;background:var(--bg);overflow-y:auto;transform:translateY(100%);transition:transform .32s cubic-bezier(.2,.8,.2,1);-webkit-overflow-scrolling:touch}
.sheet.on{transform:none}
.si .gst{margin-top:18px}.si .gst i{background:rgba(61,220,138,.12);color:var(--brand);border-color:var(--bl)}
.sheet:before{content:"";position:fixed;inset:0;pointer-events:none;background:radial-gradient(120% 45% at 50% -10%,rgba(61,220,138,.12),transparent 60%)}
.si{position:relative;max-width:480px;margin:0 auto;padding:14px 18px calc(40px + env(safe-area-inset-bottom))}
.stop{display:flex;align-items:center;gap:10px;padding:4px 0 18px}
.stop h3{margin:0;font-size:19px;font-weight:800;flex:1}
.x{width:34px;height:34px;border-radius:50%;border:1px solid var(--line2);background:var(--card);color:var(--dim);display:grid;place-items:center;cursor:pointer;flex:0 0 34px}
.sum{padding:18px;border-radius:20px;background:linear-gradient(135deg,#123526,#0b1814);border:1px solid var(--bl)}
.sum .k{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--brand);font-weight:700}
.sum .amt{font-family:var(--serif);font-size:38px;font-weight:700;line-height:1.1;margin:6px 0 2px}
.sum .amt small{font-family:var(--sans);font-size:15px;color:var(--muted);font-weight:500;margin-left:4px}
.sum .ln{font-size:13px;color:var(--dim)}
.step{display:flex;align-items:center;gap:10px;margin:24px 0 10px;font-weight:700;font-size:15px}
.step i{width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:13px;background:var(--brand);color:var(--on);flex:0 0 26px}
.step span{font-weight:400;color:var(--muted);font-size:12.5px;display:block}
.acc{display:flex;align-items:center;gap:12px;padding:13px 14px;border-radius:14px;background:var(--card);border:1px solid var(--line);margin-bottom:8px}
.acc .bk{flex:1;min-width:0}.acc .bk b{display:block;font-size:14px}.acc .bk code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:15.5px;letter-spacing:.03em;color:var(--ink)}
.cp{border:1px solid var(--line2);background:var(--card2);color:var(--brand);border-radius:10px;padding:7px 12px;font:inherit;font-size:12.5px;font-weight:700;cursor:pointer;flex:0 0 auto}
.cp.ok{color:var(--on);background:var(--brand);border-color:var(--brand)}
.note{display:flex;gap:9px;font-size:12.5px;color:var(--dim);margin:10px 2px 0}
.drop{display:flex;flex-direction:column;align-items:center;gap:8px;padding:26px 16px;border-radius:18px;border:1.5px dashed var(--line2);background:rgba(17,27,24,.6);text-align:center;cursor:pointer;color:var(--dim);font-size:13.5px}
.drop b{color:var(--ink);font-size:15px}
.drop input{display:none}
.prev{display:block;width:100%;max-height:340px;object-fit:contain;border-radius:16px;border:1px solid var(--line2);background:#000}
.btn.s{background:var(--card);color:var(--ink);border:1px solid var(--line2);margin-top:10px}
.btn[disabled]{opacity:.6}
.stt{text-align:center;padding:16px 4px 4px}
.ring{font-size:30px;color:var(--brand);width:84px;height:84px;margin:6px auto 14px;border-radius:50%;display:grid;place-items:center;background:rgba(61,220,138,.08);border:1px solid var(--bl);position:relative}
.ring.spin:after{content:"";position:absolute;inset:-5px;border-radius:50%;border:2px solid transparent;border-top-color:var(--brand);animation:rot 1.2s linear infinite}
@keyframes rot{to{transform:rotate(360deg)}}
.ring.bad{background:rgba(240,90,90,.08);border-color:rgba(240,90,90,.4);color:#ff8a8a}
.stt h4{margin:0 0 6px;font-size:21px}
.stt p{margin:0 auto;max-width:330px;color:var(--dim);font-size:13.5px}
.facts{margin:18px 0 0;border-radius:16px;background:var(--card);border:1px solid var(--line);text-align:left}
.facts div{display:flex;justify-content:space-between;gap:10px;padding:12px 14px;font-size:13.5px}
.facts div+div{border-top:1px solid var(--line)}.facts span{color:var(--muted)}
.codebox{display:flex;align-items:center;justify-content:center;gap:12px;margin:18px 0 4px;padding:14px;border-radius:16px;border:1px dashed var(--bl);background:rgba(61,220,138,.06)}
.codebox code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:22px;letter-spacing:.1em;color:#b8fbd7}
.kc{padding:16px;border-radius:18px;background:var(--card);border:1px solid var(--line);margin-bottom:10px}
.kc .top{display:flex;justify-content:space-between;gap:8px;font-size:12.5px;color:var(--muted)}
.kc .top b{color:var(--brand);font-weight:700}.kc.off .top b{color:var(--warn)}
.kc .kv{display:flex;align-items:center;gap:10px;margin-top:10px}
.kc .kv code{flex:1;min-width:0;overflow-wrap:anywhere;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:13px;color:var(--ink)}
.empty{text-align:center;color:var(--dim);padding:30px 10px;font-size:14px}
.qa{border-radius:16px;background:var(--card);border:1px solid var(--line);margin-bottom:8px;overflow:hidden}
.qa .q{display:flex;align-items:center;gap:10px;padding:14px 16px;font-weight:600;font-size:14.5px;cursor:pointer}
.qa .q:after{content:"+";margin-left:auto;color:var(--brand);font-size:20px;font-weight:400;transition:transform .2s}
.qa.on .q:after{transform:rotate(45deg)}
.qa .a{display:none;padding:0 16px 16px;font-size:13.5px;color:var(--dim);line-height:1.6}
.qa.on .a{display:block}.qa .a code{color:var(--ink)}.qa .a a{color:var(--brand)}
.osel{display:grid;gap:10px}
.os{display:flex;align-items:center;gap:14px;padding:16px;border-radius:18px;background:var(--card);border:1px solid var(--line);cursor:pointer}
.os b{display:block;font-size:15px}.os small{color:var(--muted);font-size:12.5px}
.os>div{flex:1;min-width:0}.os .go{width:38px;height:38px;border-radius:12px;display:grid;place-items:center;background:rgba(61,220,138,.1);color:var(--brand);flex:0 0 38px}
.os .here{display:inline-block;margin-left:8px;padding:2px 8px;border-radius:99px;background:var(--brand);color:var(--on);font-size:10.5px;font-weight:700;vertical-align:2px}
.si>div>p{color:var(--dim);font-size:13.5px;margin:0 2px 14px}
.pcnote{display:flex;gap:14px;align-items:flex-start;padding:16px;border-radius:18px;background:linear-gradient(135deg,#123526,#0b1814);border:1px solid var(--bl);margin-bottom:16px;color:var(--brand)}
.pcnote b{display:block;color:var(--ink);font-size:15px;margin-bottom:4px}.pcnote span{display:block;color:var(--dim);font-size:13px;line-height:1.5}
.web{margin-top:20px;font-size:12.5px;color:var(--muted)}.web .acc{margin-top:8px}.web .acc code{font-size:13.5px;letter-spacing:0;overflow-wrap:anywhere}
.ord{display:flex;align-items:center;gap:12px;margin-top:26px;padding:14px 16px;border-radius:18px;background:var(--card);border:1px solid var(--bl);cursor:pointer}
.ord .dot{width:10px;height:10px;border-radius:50%;background:var(--warn);box-shadow:0 0 0 5px rgba(240,180,41,.15);flex:0 0 10px}
.ord.ok .dot{background:var(--brand);box-shadow:0 0 0 5px rgba(61,220,138,.15)}
.ord b{display:block;font-size:14.5px}.ord small{color:var(--muted);font-size:12.5px}
.upl{position:relative;border-radius:16px;overflow:hidden;border:1px solid var(--line2);background:#000}
.upl img{display:block;width:100%;max-height:340px;object-fit:contain;transition:opacity .3s}
.upl.busy img{opacity:.35}
.upl .ov{position:absolute;inset:0;display:grid;place-items:center;pointer-events:none}
.upl .chk{width:68px;height:68px;border-radius:50%;background:var(--brand);color:var(--on);display:grid;place-items:center;font-size:32px;font-weight:800;transform:scale(0);transition:transform .4s cubic-bezier(.2,1.5,.4,1);box-shadow:0 0 0 10px rgba(61,220,138,.18)}
.upl.done .chk{transform:scale(1)}
.pbar{height:6px;border-radius:9px;background:var(--line);overflow:hidden;margin:16px 0 10px}
.pbar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#2fbf75,var(--brand));border-radius:9px;transition:width .25s}
.pbar.wait i{width:100%!important;animation:pulse 1.1s ease-in-out infinite}
@keyframes pulse{50%{opacity:.4}}
.pst{display:flex;justify-content:space-between;gap:10px;font-size:14px;font-weight:700}.pst span{color:var(--muted);font-weight:600;font-variant-numeric:tabular-nums}
.phint{font-size:12.5px;color:var(--muted);margin-top:4px}
.lnk{margin-top:18px;border-radius:16px;border:1px dashed var(--line2);padding:14px 16px}
.lnk .lh{display:flex;align-items:center;gap:10px;font-weight:700;font-size:14px;cursor:pointer}
.lnk .lh small{display:block;color:var(--muted);font-weight:500;font-size:12.5px}
.lnk input{width:100%;margin-top:12px;padding:13px 14px;border-radius:12px;border:1px solid var(--line2);background:var(--card2);color:var(--ink);font:15px ui-monospace,Menlo,Consolas,monospace;letter-spacing:.03em;outline:none}
.lnk input:focus{border-color:var(--brand)}
.lnk .err{color:#ff9b9b;font-size:12.5px;margin-top:8px}
.rnw{margin-top:14px;padding:12px 14px;border-radius:14px;background:rgba(61,220,138,.08);border:1px solid var(--bl)}
.rnw b{display:block;font-size:13.5px}.rnw span{display:block;font-size:12.5px;color:var(--dim);margin-top:3px;line-height:1.5}
.lk{background:none;border:0;padding:0;margin-top:8px;color:var(--brand);font:inherit;font-size:12.5px;font-weight:700;cursor:pointer;text-decoration:underline;text-underline-offset:3px}
.vbox{margin-bottom:8px}
.vid{display:block;width:100%;aspect-ratio:16/9;border-radius:16px;background:#000;border:1px solid var(--line2)}
.vh{display:flex;justify-content:space-between;align-items:baseline;gap:10px;margin:22px 2px 10px;font-size:14.5px}
.vh span{color:var(--muted);font-size:12.5px;font-variant-numeric:tabular-nums}
.vmore{margin:24px 2px 10px;font-weight:700;font-size:14px}
.sh2{font-size:12.5px;color:var(--muted);margin:-12px 2px 16px}
.chat{display:flex;flex-direction:column;gap:8px;min-height:calc(100vh - 250px);padding-bottom:6px}
.bub{max-width:84%;padding:10px 13px;border-radius:18px;font-size:14px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}
.bub.me{align-self:flex-end;background:#174532;border:1px solid var(--bl);border-bottom-right-radius:6px}
.bub.us{align-self:flex-start;background:var(--card);border:1px solid var(--line);border-bottom-left-radius:6px}
.bub small{display:block;font-size:10.5px;color:var(--muted);margin-top:3px;text-align:right}
.bub .who{font-size:11.5px;font-weight:700;color:var(--brand);margin-bottom:2px}
.bub .ph{font-size:12.5px;color:var(--dim)}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:2px 0 4px}
.chip{border:1px solid var(--line2);background:var(--card);color:var(--ink);border-radius:99px;padding:9px 13px;font:inherit;font-size:12.5px;cursor:pointer;text-align:left}
.wait{align-self:center;font-size:11.5px;color:var(--muted);margin-top:4px;text-align:center}
.att{display:flex;align-items:center;gap:10px;font-size:12.5px;color:var(--dim);margin:4px 0}
.att img{width:44px;height:44px;object-fit:cover;border-radius:10px;border:1px solid var(--line2)}.att .x{margin-left:auto;width:30px;height:30px;flex:0 0 30px}
.cmp{position:sticky;bottom:0;display:flex;align-items:flex-end;gap:8px;padding:10px 0 calc(6px + env(safe-area-inset-bottom));background:var(--bg)}
.cmp textarea{flex:1;min-height:44px;max-height:120px;resize:none;padding:11px 15px;border-radius:22px;border:1px solid var(--line2);background:var(--card2);color:var(--ink);font:inherit;font-size:14.5px;line-height:1.4;outline:none}
.cmp textarea:focus{border-color:var(--brand)}.cmp textarea::placeholder{color:var(--muted)}
.ib{width:44px;height:44px;flex:0 0 44px;border-radius:50%;border:1px solid var(--line2);background:var(--card);color:var(--dim);display:grid;place-items:center;cursor:pointer}
.ib.send{background:var(--brand);border-color:var(--brand);color:var(--on)}.ib[disabled]{opacity:.5}
.nb{margin-left:auto;margin-right:8px;min-width:20px;height:20px;padding:0 6px;border-radius:99px;background:var(--brand);color:var(--on);font-size:11.5px;font-weight:800;display:grid;place-items:center}
.nws{margin-top:12px;padding:16px;border-radius:20px;background:var(--card);border:1px solid var(--line)}
.nws .nh{display:flex;align-items:center;gap:8px;margin-bottom:10px}
.nws .nt{font-size:11.5px;font-weight:800;letter-spacing:.04em;text-transform:uppercase;color:var(--on);background:var(--brand);border-radius:99px;padding:3px 9px}
.nws .nv{font-size:12px;color:var(--muted)}.nws .x{margin-left:auto;width:30px;height:30px;flex:0 0 30px}
.nws .nb1{font-size:15px;font-weight:700;line-height:1.5}.nws .nb2{font-size:12.5px;color:var(--dim);margin-top:3px;line-height:1.5}
.nws ul{margin:12px 0 0;padding:0 0 0 18px;display:grid;gap:8px}.nws li{font-size:13.5px;line-height:1.5}.nws li::marker{color:var(--brand)}
.nws li small{display:block;font-size:12px;color:var(--muted)}
.nws .nhw{margin-top:12px;padding-top:12px;border-top:1px solid var(--line);font-size:13px;line-height:1.5}
.nws .nhw small{display:block;font-size:12px;color:var(--muted);margin-top:2px}
.ivc{display:flex;align-items:center;gap:12px;width:100%;margin-top:12px;padding:14px 16px;border-radius:20px;border:1px solid var(--line);background:var(--card);color:var(--ink);font:inherit;text-align:left;cursor:pointer}
.ivc .chev{margin-left:auto;color:var(--muted);flex:0 0 auto}
.ivi{width:40px;height:40px;flex:0 0 40px;border-radius:12px;display:grid;place-items:center;background:rgba(240,180,41,.14);font-size:20px}
.ivt b{display:block;font-size:14.5px}.ivt small{display:block;font-size:12px;color:var(--muted);margin-top:2px}
.ivh{text-align:center;padding:6px 0 18px}.ivn{font-size:54px;font-weight:800;line-height:1;color:var(--brand);letter-spacing:-.02em}
.ivu{font-size:13.5px;color:var(--dim);margin-top:8px}
.ivp{font-size:12.5px;color:var(--muted);text-align:center;margin:12px 0 16px}
.ivl{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:12.5px;margin:4px 0 12px;padding:13px 14px;border-radius:14px;border:1px dashed var(--line2);background:var(--card2);word-break:break-all;cursor:pointer}.ivl small{flex:0 0 auto;font-size:11px;font-weight:700;color:var(--brand);text-transform:uppercase}
.ivs{margin:22px 2px 10px}
.ive{font-size:13px;color:var(--muted);padding:14px;border:1px dashed var(--line2);border-radius:14px;text-align:center}
.ivtt{font-size:13.5px;margin:0 2px 8px}.ivtt span{color:var(--brand)}
.ivf{border:1px solid var(--line);border-radius:16px;overflow:hidden}
.ivf .r{display:flex;align-items:center;gap:10px;padding:11px 14px;border-top:1px solid var(--line)}.ivf .r:first-child{border-top:0}
.ivf .av{width:30px;height:30px;border-radius:50%;background:var(--card2);display:grid;place-items:center;font-size:13px;font-weight:700}
.ivf .nm{font-size:14px}.ivf .st{margin-left:auto;font-size:12px;color:var(--muted)}.ivf .st.ok{color:var(--brand);font-weight:700}
.ivb{display:flex;align-items:center;gap:12px;margin:0 0 12px;padding:14px 16px;border-radius:20px;border:1px solid rgba(240,180,41,.35);background:rgba(240,180,41,.07)}
.ivb b{display:block;font-size:14.5px}.ivb small{display:block;font-size:12px;color:var(--dim);margin-top:2px}
.gs{margin-top:12px;padding:16px;border-radius:20px;background:var(--card);border:1px solid var(--bl)}
.gsh{display:flex;align-items:center;gap:8px}.gsh b{font-size:16px}.gsn{margin-left:auto;font-size:12.5px;font-weight:700;color:var(--brand)}.gsh .x{margin-left:auto;width:30px;height:30px;flex:0 0 30px}
.gsb{height:5px;border-radius:9px;background:var(--line);margin:12px 0 6px;overflow:hidden}.gsb i{display:block;height:100%;background:var(--brand);border-radius:9px}
.gss{display:flex;gap:12px;padding:12px 0 2px}
.gsi{width:26px;height:26px;flex:0 0 26px;border-radius:50%;display:grid;place-items:center;font-size:12.5px;font-weight:800;border:1.5px solid var(--line2);color:var(--muted)}
.gss.ok .gsi{background:var(--brand);border-color:var(--brand);color:var(--on)}.gss.now .gsi{border-color:var(--brand);color:var(--brand)}
.gst2{flex:1;min-width:0}.gst2 b{display:block;font-size:14.5px}.gst2 small{display:block;font-size:12.5px;color:var(--muted);margin-top:1px;line-height:1.45}
.gss.ok .gst2 b{color:var(--dim)}.gss:not(.ok):not(.now) .gst2{opacity:.6}
.gsbt{display:grid;gap:8px;margin-top:10px}.gsbt .btn{margin:0}
.gsr{margin-top:12px;padding-top:12px;border-top:1px solid var(--line);font-size:13px;color:var(--dim);line-height:1.5}
.gsh2{display:block;width:100%;margin-top:12px;padding:10px 0 0;border:0;border-top:1px solid var(--line);background:none;color:var(--muted);font:inherit;font-size:12.5px;text-align:center;cursor:pointer}
.bon{margin-top:10px;padding:9px 12px;border-radius:12px;background:rgba(240,180,41,.1);border:1px solid rgba(240,180,41,.3);color:#f5cf6b;font-size:12.5px;font-weight:600;line-height:1.45}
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
    <div class="st"><b id="freeN">30</b><small class="am" id="freeL">ደቂቃ በነጻ<br>free minutes</small></div>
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
    <div class="trust"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#3ddc8a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v6c0 4.5 3.4 8.3 8 9 4.6-.7 8-4.5 8-9V6z"/><path d="m9 12 2 2 4-4"/></svg><span class="am">በባንክ ዝውውር · በራሱ አይታደስም · ኮዱ እዚሁ በአፑ ይታያል<span class="en">Bank transfer · never renews by itself · your code appears right here</span></span></div>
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
      <div class="li" id="bDl"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M5 21h14"/></svg></span><span class="t am">ፕሮግራሙን ያውርዱ<small>Windows · Mac</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bInstall"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg></span><span class="t am">እንዴት እንደሚጫን<small>Install guide</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bKey"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.2-8.2M16 7l2 2M14 9l2 2"/></svg></span><span class="t am">ቁልፌ<small>My key or code</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bFaq"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17.5v.01"/></svg></span><span class="t am">ጥያቄዎች<small>Questions and answers</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bShare"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="13" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3"/></svg></span><span class="t am">ቪዲዮዎን ያጋሩ<small>Share a video you made</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li" id="bHelp"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/></svg></span><span class="t am">ሰው ያናግሩ<small>Talk to a person</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
      <div class="li hide" id="bHome"><span class="ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M12 8v6"/><path d="M9 11h6"/><path d="M11 18h2"/></svg></span><span class="t am">ስልክዎ ላይ ያስቀምጡ<small>Add the app to your home screen</small></span><svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg></div>
    </div>
  </section>

  <div class="soc"><a id="bTik" href="https://www.tiktok.com/@amhariccaptions"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.6 5.82A4.28 4.28 0 0 1 15.54 3h-3.09v12.4a2.59 2.59 0 0 1-2.59 2.5c-1.42 0-2.6-1.16-2.6-2.6 0-1.72 1.66-3.01 3.37-2.48V9.66c-3.45-.46-6.47 2.22-6.47 5.64 0 3.33 2.76 5.7 5.69 5.7 3.14 0 5.69-2.55 5.69-5.7V9.01a7.35 7.35 0 0 0 4.3 1.38V7.3s-1.88.09-3.24-1.48z"/></svg>@amhariccaptions <small>· TikTok</small></a></div>
  <div class="foot"><svg class="lgo" viewBox="0 0 260 260"><use href="#lg"/></svg>amhariccaption.com</div>
</main>
<div class="dock hide" id="dock"><button class="btn p" id="dockBtn"></button></div>
<div class="sheet" id="sheet"><div class="si" id="si"></div></div>
<div class="toast" id="toast"></div>
<script>
(function () {
  var tg = window.Telegram && window.Telegram.WebApp;
  var initData = (tg && tg.initData) || '';
  var info = { tiktok: 'https://www.tiktok.com/@amhariccaptions', bot: 'https://t.me/AmharicCaptionsBot', site: 'https://amhariccaption.com', support: 'https://t.me/AmharicCaptionPro' };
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


  /* screens inside the app (nothing sends you to the chat) */
  var sheetPoll = null, sheetBack = null;
  function api(path, extra) {
    var b = { initData: initData }; if (extra) for (var k in extra) b[k] = extra[k];
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(function (r) { return r.json(); });
  }
  /* a POST that reports how much of the body has gone up */
  function upload(path, extra, onProg) {
    return new Promise(function (res, rej) {
      var x = new XMLHttpRequest(), b = { initData: initData };
      for (var k in extra) b[k] = extra[k];
      x.open('POST', path); x.setRequestHeader('Content-Type', 'application/json'); x.timeout = 120000;
      if (x.upload) x.upload.onprogress = function (e) { if (e.lengthComputable) onProg(e.loaded / e.total); };
      x.onload = function () { try { res(JSON.parse(x.responseText)); } catch (e) { rej(e); } };
      x.onerror = x.ontimeout = function () { rej(new Error('net')); };
      x.send(JSON.stringify(b));
    });
  }
  function nl(t) { return String(t).split(String.fromCharCode(10)).join('<br>'); }
  function copyBtn(text) {
    var b = el('button', 'cp', 'ቅዳ · Copy');
    b.onclick = function () { buzz(); try { navigator.clipboard.writeText(text); } catch (e) {} b.textContent = '✓'; b.className = 'cp ok'; setTimeout(function () { b.textContent = 'ቅዳ · Copy'; b.className = 'cp'; }, 1600); };
    return b;
  }
  function mainVisible(v) { try { if (v) cta(); else tg.MainButton.hide(); } catch (e) {} }
  function closeSheet() {
    if (sheetPoll) { clearInterval(sheetPoll); sheetPoll = null; }
    $('sheet').classList.remove('on');
    try { tg.BackButton.hide(); if (sheetBack) tg.BackButton.offClick(sheetBack); } catch (e) {}
    mainVisible(true);
  }
  function sheet(title) {
    if (sheetPoll) { clearInterval(sheetPoll); sheetPoll = null; }
    var si = $('si'); si.textContent = '';
    var top = el('div', 'stop'); top.appendChild(el('h3', 'am', title));
    var x = el('button', 'x', '✕'); x.onclick = closeSheet; top.appendChild(x);
    si.appendChild(top);
    var body = el('div'); si.appendChild(body);
    $('sheet').scrollTop = 0; $('sheet').classList.add('on');
    mainVisible(false);
    try { if (sheetBack) tg.BackButton.offClick(sheetBack); sheetBack = closeSheet; tg.BackButton.onClick(sheetBack); tg.BackButton.show(); } catch (e) {}
    return body;
  }
  function loading(body) { var r = el('div', 'stt'); var g = el('div', 'ring spin'); r.appendChild(g); body.appendChild(r); return r; }
  function failed(body, j) {
    body.textContent = '';
    if (j && j.error === 'nochat') return false;
    var r = el('div', 'stt'); var g = el('div', 'ring bad', '!'); r.appendChild(g);
    r.appendChild(el('h4', 'am', 'እንደገና ይሞክሩ')); r.appendChild(el('p', null, 'Something went wrong. Please try again.'));
    body.appendChild(r); return true;
  }
  function toChat(a, plan) { openTg(info.bot + '?start=app_' + a + (plan ? '_' + plan : '')); try { tg.close(); } catch (e) {} }

  /* checkout: pay by bank transfer, upload the screenshot, follow the order */
  function checkout(plan, gift, other) {
    if (!initData) { act(gift ? 'gift' : 'buy', plan); return; }
    buzz('medium');
    var body = sheet(gift ? 'በስጦታ ይስጡ · Give as a gift' : 'ይግዙ · Checkout');
    loading(body);
    api('/api/app/quote', { plan: plan, gift: gift ? 1 : 0, other: other ? 1 : 0 }).then(function (q) {
      if (!q || !q.ok) { failed(body, q); return; }
      body.textContent = '';
      var sm = el('div', 'sum');
      sm.appendChild(el('div', 'k', (gift ? 'Gift · ' : 'Plan · ') + q.label.en));
      var a = el('div', 'amt', money(q.amount)); a.appendChild(el('small', null, 'ETB')); sm.appendChild(a);
      sm.appendChild(el('div', 'ln am', gift ? q.days + ' ቀን — ጓደኛዎ ካነቃው ቀን ጀምሮ · ' + q.days + ' days from the day your friend activates it'
        : q.renew && !q.renew.ended ? '+' + q.days + ' ቀን ይጨመራል · ' + q.days + ' days added to the days you have'
        : q.days + ' ቀን — ካረጋገጥን ቀን ጀምሮ · ' + q.days + ' days from confirmation'));
      if (q.renew) {
        var rn = el('div', 'rnw am');
        rn.appendChild(el('b', null, (q.renew.ended ? '🔁 ፈቃድዎን ያድሳል · Renews' : '🔁 ፈቃድዎን ያራዝማል · Extends') + ' your license'));
        rn.appendChild(el('span', null, 'Computer ' + q.renew.mid8 + ' · ' + (q.renew.ended ? 'ended ' : 'until ') + q.renew.until + '. ምንም ኮድ አይጻፉም፤ ፓነሉ በራሱ ይታደሳል · Nothing to type: the panel updates by itself.'));
        if (q.renew.bonus) rn.appendChild(el('div', 'bon', '🎁 +' + q.renew.bonus + ' ነጻ ቀን · +' + q.renew.bonus + ' free days for renewing before it ends'));
        var oth = el('button', 'lk am', 'ለሌላ ኮምፒውተር ነው? · It is for another computer'); oth.onclick = function () { checkout(plan, false, true); }; rn.appendChild(oth);
        sm.appendChild(rn);
      } else if (q.other) {
        sm.appendChild(el('div', 'ln am', '💻 ለአዲስ ኮምፒውተር — የማግበሪያ ኮድ ያገኛሉ · For a new computer: you get an activation code'));
      }
      if (q.discount) sm.appendChild(el('div', 'ln am', q.discount === 'friend' ? 'የጓደኛ ቅናሽ · friend discount (was ETB ' + money(q.full) + ')' : 'የከፈሉት ተቀንሷል · what you already paid is deducted'));
      body.appendChild(sm);
      var s1 = el('div', 'step am'); s1.appendChild(el('i', null, '1')); var t1 = el('div', null, 'በባንክ ዝውውር ይክፈሉ'); t1.appendChild(el('span', null, 'Bank transfer to ' + q.name)); s1.appendChild(t1); body.appendChild(s1);
      q.accounts.forEach(function (ac) {
        var r = el('div', 'acc'); var bk = el('div', 'bk'); bk.appendChild(el('b', null, ac.bank)); bk.appendChild(el('code', null, ac.number)); r.appendChild(bk); r.appendChild(copyBtn(ac.number)); body.appendChild(r);
      });
      var w = el('div', 'note am'); w.appendChild(el('span', null, '⚠️')); w.appendChild(el('span', null, 'ለ ' + q.name + ' ብቻ ይክፈሉ · Pay only this name. Anyone asking for another account is not us.')); body.appendChild(w);
      var s2 = el('div', 'step am'); s2.appendChild(el('i', null, '2')); var t2 = el('div', null, 'የክፍያውን ስክሪንሾት ይላኩ'); t2.appendChild(el('span', null, 'Upload the payment screenshot')); s2.appendChild(t2); body.appendChild(s2);
      var zone = el('div'); body.appendChild(zone);
      function pick() {
        zone.textContent = '';
        var d = el('label', 'drop am'); var inp = el('input'); inp.type = 'file'; inp.accept = 'image/*';
        d.appendChild(el('b', null, 'ስክሪንሾት ይምረጡ · Choose screenshot')); d.appendChild(el('span', null, 'From your photos, the confirmation of the transfer')); d.appendChild(inp);
        inp.onchange = function () { if (inp.files && inp.files[0]) shrink(inp.files[0], ready); };
        zone.appendChild(d);
      }
      function ready(data) {
        zone.textContent = '';
        var box = el('div', 'upl'); var im = el('img'); im.src = data; im.alt = ''; box.appendChild(im);
        var ov = el('div', 'ov'); ov.appendChild(el('div', 'chk', '✓')); box.appendChild(ov); zone.appendChild(box);
        var prog = el('div'); zone.appendChild(prog);
        var send = el('button', 'btn p am', 'ላክ · Send for checking'); send.style.marginTop = '12px';
        var again = el('button', 'btn s am', 'ሌላ ምረጥ · Choose another'); again.onclick = pick;
        function idle(msg) {
          box.className = 'upl'; prog.textContent = ''; send.className = 'btn p am'; again.className = 'btn s am';
          if (msg) { var e = el('div', 'phint am', msg); e.style.color = '#ff9b9b'; e.style.marginTop = '10px'; prog.appendChild(e); send.textContent = 'እንደገና ላክ · Send again'; }
        }
        send.onclick = function () {
          buzz('medium');
          box.className = 'upl busy'; send.className = 'btn p am hide'; again.className = 'btn s am hide'; prog.textContent = '';
          var bar = el('div', 'pbar'); var fill = el('i'); bar.appendChild(fill);
          var row = el('div', 'pst am'); var lab = el('b', null, 'ስክሪንሾቱን በመላክ ላይ · Sending'); var pct = el('span', null, '0%'); row.appendChild(lab); row.appendChild(pct);
          prog.appendChild(bar); prog.appendChild(row); var hint = el('div', 'phint am', 'አፑን አይዝጉ፤ ጥቂት ሰከንዶች ብቻ ነው · Keep the app open, it takes a few seconds'); prog.appendChild(hint);
          upload('/api/app/pay', { image: data, plan: q.plan, gift: gift ? 1 : 0, other: q.other ? 1 : 0 }, function (f) {
            var n = Math.round(f * 100); fill.style.width = n + '%'; pct.textContent = n + '%';
            if (n >= 100) { bar.className = 'pbar wait'; lab.textContent = 'ደርሷል፤ ትዕዛዝዎን በመመዝገብ ላይ · Booking your order'; pct.textContent = ''; }
          }).then(function (j) {
            if (j && j.ok) {
              fill.style.width = '100%'; bar.className = 'pbar'; box.className = 'upl busy done'; lab.textContent = 'ደርሷል · Received'; pct.textContent = ''; hint.textContent = 'ትዕዛዝዎን በመክፈት ላይ… · Opening your order…';
              try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
              setTimeout(function () { showOrder(j.order); }, 1100); return;
            }
            if (j && j.error === 'nochat') { toChat(gift ? 'gift' : 'buy', q.plan); return; }
            idle(j && j.error === 'throttled' ? 'ብዙ ጊዜ ተልኳል፤ ጥቂት ደቂቃ ይጠብቁ · Sent too often, wait a few minutes' : (j && j.error === 'image' ? 'ይህ ምስል አልተከፈተም፤ ሌላ ይምረጡ · This picture could not be read, choose another' : 'አልተላከም፤ እንደገና ይሞክሩ · Not sent, please try again'));
          }).catch(function () { idle('አልተላከም፤ ኢንተርኔት ይፈትሹና እንደገና ይላኩ · Not sent: check your internet and send again'); });
        };
        zone.appendChild(send); zone.appendChild(again);
      }
      pick();
    }).catch(function () { failed(body, null); });
  }
  /* a big photo becomes a light JPEG before it is sent */
  function shrink(file, done) {
    var rd = new FileReader();
    rd.onload = function () {
      var im = new Image();
      im.onload = function () {
        var m = 1280, w = im.width, h = im.height, k = Math.min(1, m / Math.max(w, h));
        var c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
        c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
        done(c.toDataURL('image/jpeg', 0.8));
      };
      im.onerror = function () { toast('ምስል ይምረጡ · Choose an image'); };
      im.src = rd.result;
    };
    rd.readAsDataURL(file);
  }
  function showOrder(o) {
    var body = sheet('ትዕዛዝዎ · Your order');
    drawOrder(body, o);
    if (o && o.status === 'pending') sheetPoll = setInterval(function () {
      api('/api/app/order').then(function (j) { if (j && j.ok && j.order && j.order.status !== 'pending') { clearInterval(sheetPoll); sheetPoll = null; body.textContent = ''; drawOrder(body, j.order); try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} } });
    }, 15000);
  }
  function drawOrder(body, o) {
    var r = el('div', 'stt');
    if (!o) { r.appendChild(el('p', null, 'No order yet.')); body.appendChild(r); return; }
    var fact = function (k, v) { var d = el('div'); d.appendChild(el('span', null, k)); d.appendChild(el('b', null, v)); return d; };
    var facts = el('div', 'facts');
    facts.appendChild(fact('Order', '#' + o.id)); facts.appendChild(fact('Plan', o.label.en + (o.gift ? ' · gift' : '')));
    if (o.amount) facts.appendChild(fact('Amount', 'ETB ' + money(o.amount)));
    if (o.status === 'pending') {
      r.appendChild(el('div', 'ring spin', '⏳'));
      r.appendChild(el('h4', 'am', 'ክፍያዎ ደርሶናል · Received'));
      r.appendChild(el('p', 'am', 'በማረጋገጥ ላይ ነው — ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ። Being checked, usually within a few hours. You can close the app: we tell you in the chat too.'));
      facts.appendChild(fact('In line', '#' + (o.pos || 1)));
      r.appendChild(facts);
    } else if (o.status === 'approved') {
      r.appendChild(el('div', 'ring', '✓'));
      r.appendChild(el('h4', 'am', 'ተረጋግጧል · Confirmed'));
      if (o.code && !o.used) {
        r.appendChild(el('p', 'am', o.gift ? 'የስጦታ ኮዱ፦ ለጓደኛዎ ይላኩ (ካርዱም በቻቱ ውስጥ አለ)። Send this gift code to your friend; the gift card is in your chat too.' : 'ኮዱን በፓነሉ «የፈቃድ ቁልፍ» ላይ ይጻፉና «አግብር» ይጫኑ። Type the code into License key in the panel and press Activate.'));
        var cb = el('div', 'codebox'); cb.appendChild(el('code', null, o.code)); cb.appendChild(copyBtn(o.code)); r.appendChild(cb);
      } else {
        r.appendChild(el('p', 'am', o.code ? 'ኮዱ ነቅቷል። The code is activated.' : 'ፓነሉን ይክፈቱ፤ በራሱ ይታደሳል። Open the panel: it updates by itself.'));
      }
      r.appendChild(facts);
      if (!o.gift) { var dl = el('button', 'btn p am', 'ፕሮግራሙን ያውርዱ · Get the app'); dl.style.marginTop = '16px'; dl.onclick = download; r.appendChild(dl); }
    } else {
      r.appendChild(el('div', 'ring bad', '!'));
      r.appendChild(el('h4', 'am', 'ክፍያውን ማረጋገጥ አልቻልንም · Not confirmed'));
      r.appendChild(el('p', null, 'We could not confirm this payment. Talk to us and we will sort it out.'));
      r.appendChild(facts);
      var h = el('button', 'btn p am', 'ሰው ያናግሩ · Talk to a person'); h.style.marginTop = '16px'; h.onclick = support; r.appendChild(h);
    }
    body.appendChild(r);
    var ok = el('button', 'btn s am', 'ዝጋ · Done'); ok.onclick = closeSheet; body.appendChild(ok);
  }

  /* my key */
  function keys() {
    if (!initData) { act('mykey'); return; }
    buzz();
    var body = sheet('ቁልፌ · My key');
    loading(body);
    api('/api/app/keys').then(function (j) {
      if (!j || !j.ok) { failed(body, j); return; }
      body.textContent = '';
      var any = false;
      (j.codes || []).forEach(function (c) {
        any = true;
        var k = el('div', 'kc'); var t = el('div', 'top'); t.appendChild(el('b', null, 'Activation code')); t.appendChild(el('span', null, 'not used yet')); k.appendChild(t);
        var kv = el('div', 'kv'); kv.appendChild(el('code', null, c)); kv.appendChild(copyBtn(c)); k.appendChild(kv);
        k.appendChild(el('div', 'note am', 'ፓነሉ ወይም Studio ላይ «የፈቃድ ቁልፍ» → «አግብር» · type it into License key, then Activate'));
        body.appendChild(k);
      });
      (j.gifts || []).forEach(function (c) {
        var k = el('div', 'kc'); var t = el('div', 'top'); t.appendChild(el('b', null, '🎁 Gift code for a friend')); t.appendChild(el('span', null, 'not used yet')); k.appendChild(t);
        var kv = el('div', 'kv'); kv.appendChild(el('code', null, c)); kv.appendChild(copyBtn(c)); k.appendChild(kv);
        k.appendChild(el('div', 'note am', 'ለጓደኛዎ ይላኩ፤ በኮምፒውተሩ ላይ ይጽፈዋል · send it to your friend, they type it into their panel'));
        body.appendChild(k);
      });
      (j.licenses || []).forEach(function (l) {
        any = true;
        var k = el('div', 'kc' + (l.active ? '' : ' off')); var t = el('div', 'top');
        t.appendChild(el('b', null, l.active ? (l.forever ? 'Pro · forever' : 'Pro · ' + l.daysLeft + ' days left') : 'Pro · ended'));
        t.appendChild(el('span', null, 'Computer ' + String(l.mid).slice(0, 8) + (l.until ? ' · until ' + l.until : ''))); k.appendChild(t);
        if (l.key) { var kv = el('div', 'kv'); kv.appendChild(el('code', null, l.key)); kv.appendChild(copyBtn(l.key)); k.appendChild(kv); }
        if (!l.forever && (!l.active || l.daysLeft <= 7)) { var rn = el('button', 'btn p am', 'ያድሱ · Renew'); rn.style.marginTop = '12px'; rn.onclick = function () { checkout('y1', false); }; k.appendChild(rn); }
        body.appendChild(k);
      });
      if (j.genna && !j.genna.used) {
        any = true;
        var g = el('div', 'kc'); var gt = el('div', 'top'); gt.appendChild(el('b', null, 'Genna gift · ' + j.genna.days + ' days')); gt.appendChild(el('span', null, 'not activated yet')); g.appendChild(gt);
        var gv = el('div', 'kv'); gv.appendChild(el('code', null, j.genna.code)); gv.appendChild(copyBtn(j.genna.code)); g.appendChild(gv); body.appendChild(g);
      }
      if (!any) {
        var e = el('div', 'stt am'); e.appendChild(el('div', 'ring', '🔑')); e.appendChild(el('h4', null, 'እስካሁን ቁልፍ የለም · No key yet')); e.appendChild(el('p', null, 'Your code appears here as soon as your payment is confirmed.')); body.appendChild(e); e.style.marginBottom = '20px';
        var b = el('button', 'btn p am', 'ፈቃድ ይግዙ · Buy a license'); b.onclick = function () { checkout(sel, false); }; body.appendChild(b);
      }
      body.appendChild(linkBox(false));
    }).catch(function () { failed(body, null); });
  }

  /* a key from a gift: link it to this Telegram account */
  function linkBox(open) {
    var w = el('div', 'lnk am');
    var h = el('div', 'lh'); h.appendChild(el('span', null, '🔗'));
    var t = el('div', null, 'ቁልፍ አለዎት? ያክሉት'); t.appendChild(el('small', null, 'Got a key as a gift? Add it to see it here')); h.appendChild(t);
    w.appendChild(h);
    var form = el('div'); form.className = open ? '' : 'hide';
    var inp = el('input'); inp.placeholder = 'AMH-XXXX-XXXX-…'; inp.autocomplete = 'off'; inp.spellcheck = false; inp.setAttribute('autocapitalize', 'characters');
    var err = el('div', 'err'); var go = el('button', 'btn s am', 'ያክሉ · Add my key'); go.style.marginTop = '12px';
    form.appendChild(inp); form.appendChild(err); form.appendChild(go); w.appendChild(form);
    h.onclick = function () { buzz(); form.className = ''; inp.focus(); };
    go.onclick = function () {
      var v = inp.value.trim(); if (!v) { inp.focus(); return; }
      go.disabled = true; go.textContent = 'በማረጋገጥ ላይ… · Checking…'; err.textContent = '';
      api('/api/app/claim', { key: v }).then(function (j) {
        go.disabled = false; go.textContent = 'ያክሉ · Add my key';
        if (j && j.ok) {
          try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {}
          toast('✓ ቁልፉ ተጨምሯል · Key added');
          api('/api/app/me').then(function (m) { if (m && m.me) renderMine(m.me); });
          keys(); return;
        }
        var e = j && j.error;
        err.textContent = e === 'format' ? 'ይህ ቁልፍ አይመስልም፤ በ AMH- የሚጀምረውን ሙሉ ቁልፍ ይለጥፉ · That is not a key: paste the whole key that starts with AMH-'
          : e === 'taken' ? 'ይህ ቁልፍ በሌላ የቴሌግራም አካውንት ተመዝግቧል፤ ሰው ያናግሩ · This key is linked to another Telegram account: talk to a person'
          : e === 'throttled' ? 'ብዙ ጊዜ ተሞክሯል፤ ትንሽ ይጠብቁ · Too many tries, wait a little'
          : 'ይህ ቁልፍ አልተገኘም፤ ይፈትሹት ወይም ሰው ያናግሩ · We could not find this key: check it, or talk to a person';
      }).catch(function () { go.disabled = false; go.textContent = 'ያክሉ · Add my key'; err.textContent = 'ኢንተርኔት ይፈትሹ · Check your connection'; });
    };
    return w;
  }

  /* guide videos: played in the app; over 20 MB (or if it cannot play), sent to the chat */
  function vidOf(k) { return (info.videos || []).filter(function (v) { return v.k === k; })[0]; }
  function mmss(d) { return Math.floor(d / 60) + ':' + ('0' + (d % 60)).slice(-2); }
  function vidHead(title, v) { var h = el('div', 'vh am'); h.appendChild(el('b', null, title)); if (v.dur) h.appendChild(el('span', null, mmss(v.dur))); return h; }
  function toChatVid(box, v) {
    box.textContent = '';
    var b = el('button', 'btn p am', '▶ በቻቱ ይመልከቱ · Watch it in the chat');
    b.onclick = function () {
      buzz('medium'); b.disabled = true;
      api('/api/app/act', { act: 'vid', t: v.k }).then(function (j) {
        if (j && j.error === 'nochat') { openTg(info.bot); return; }
        b.disabled = false; toast(j && j.ok ? '✓ ወደ ቻትዎ ተልኳል · Sent to your chat' : 'እንደገና ይሞክሩ · Please try again');
      }).catch(function () { b.disabled = false; toast('ኢንተርኔት ይፈትሹ · Check your connection'); });
    };
    box.appendChild(b);
  }
  function player(v) {
    var box = el('div', 'vbox');
    if (!v.play) { toChatVid(box, v); return box; }
    var vd = document.createElement('video');
    vd.className = 'vid'; vd.controls = true; vd.preload = 'metadata'; vd.setAttribute('playsinline', ''); vd.src = '/v/' + v.k + '.mp4';
    vd.onerror = function () { toChatVid(box, v); };
    box.appendChild(vd);
    return box;
  }
  function guide(k) {
    var v = vidOf(k); if (!v) return;
    var body = sheet('ቪዲዮ መመሪያ · Video guide');
    body.appendChild(vidHead(v.label, v)); body.appendChild(player(v));
    var more = (info.videos || []).filter(function (x) { return x.k !== k; });
    if (more.length) {
      body.appendChild(el('div', 'vmore am', 'ሌሎች መመሪያዎች · More guides'));
      var g = el('div', 'osel');
      more.forEach(function (x) {
        var c = el('div', 'os'); var t = el('div'); t.appendChild(el('b', null, x.label)); t.appendChild(el('small', null, x.dur ? mmss(x.dur) : '')); c.appendChild(t);
        var ar = el('span', 'go', '▶'); c.appendChild(ar);
        c.onclick = function () { buzz(); guide(x.k); }; g.appendChild(c);
      });
      body.appendChild(g);
    }
  }

  /* 💬 support chat: the question goes to us in the bot; the answer comes back here (and to the chat) */
  function sp0() { return (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || ''; }
  var CHIPS = ['ቁልፌ አልሰራም · My key does not work', 'መጫን አልቻልኩም · I cannot install it', 'ከፍያለሁ፤ ኮዱ የት ነው? · I paid, where is my code?'];
  function support() {
    if (!initData) { openTg(info.support); return; }
    buzz();
    var nb = document.querySelector('#bHelp .nb'); if (nb) nb.parentNode.removeChild(nb);
    var body = sheet('ሰው ያናግሩ · Talk to us');
    body.appendChild(el('div', 'sh2 am', 'ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ እንመልሳለን · We usually answer within a few hours'));
    var list = el('div', 'chat'); body.appendChild(list);
    var att = el('div', 'att hide'); body.appendChild(att);
    var cmp = el('div', 'cmp');
    var pic = el('label', 'ib'); pic.setAttribute('aria-label', 'Add a screenshot');
    pic.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/></svg>';
    var fin = el('input'); fin.type = 'file'; fin.accept = 'image/*'; fin.style.display = 'none'; pic.appendChild(fin);
    var ta = document.createElement('textarea'); ta.rows = 1; ta.maxLength = 2000; ta.placeholder = 'መልእክት ይጻፉ · Message'; ta.className = 'am';
    var go = el('button', 'ib send'); go.setAttribute('aria-label', 'Send');
    go.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>';
    cmp.appendChild(pic); cmp.appendChild(ta); cmp.appendChild(go); body.appendChild(cmp);
    var img = null, lastId = -1;
    ta.oninput = function () { ta.style.height = 'auto'; ta.style.height = Math.min(120, ta.scrollHeight) + 'px'; };
    fin.onchange = function () {
      if (!fin.files || !fin.files[0]) return;
      shrink(fin.files[0], function (d) {
        img = d; att.textContent = ''; att.className = 'att';
        var im = el('img'); im.src = d; im.alt = ''; att.appendChild(im); att.appendChild(el('span', 'am', 'ስክሪንሾት ተያይዟል · Screenshot added'));
        var x = el('button', 'x', '✕'); x.onclick = function () { img = null; att.className = 'att hide'; fin.value = ''; }; att.appendChild(x);
      });
    };
    function hhmm(t) { var d = new Date(t); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
    function bubble(m, pending) {
      var b = el('div', 'bub ' + (m.dir === 'in' ? 'me' : 'us'));
      if (m.dir !== 'in') b.appendChild(el('div', 'who', 'Amharic Captions'));
      if (m.photo) b.appendChild(el('div', 'ph am', '📷 ስክሪንሾት · Screenshot'));
      if (m.text) b.appendChild(el('div', null, m.text));
      b.appendChild(el('small', null, pending ? 'በመላክ ላይ… · sending' : (m.at ? hhmm(m.at) : '')));
      return b;
    }
    function bottom() { var sh = $('sheet'); sh.scrollTop = sh.scrollHeight; }
    function draw(msgs, force) {
      var top = msgs.length ? msgs[msgs.length - 1].id : 0;
      if (!force && top === lastId) return;
      lastId = top; list.textContent = '';
      list.appendChild(bubble({ dir: 'out', text: 'ሰላም 👋 እንዴት ልንረዳዎ እንችላለን? · Hi! How can we help? Write below: you can add a screenshot too.' }));
      if (!msgs.length) {
        var ch = el('div', 'chips');
        CHIPS.forEach(function (c) { var b = el('button', 'chip am', c); b.onclick = function () { buzz(); ta.value = c; ta.oninput(); ta.focus(); }; ch.appendChild(b); });
        list.appendChild(ch);
      }
      msgs.forEach(function (m) { list.appendChild(bubble(m)); });
      if (msgs.length && msgs[msgs.length - 1].dir === 'in') list.appendChild(el('div', 'wait am', '✓ ደርሶናል፤ መልሱ እዚህ እና በቻትዎ ይመጣል · Received: the answer comes here and in your chat'));
      bottom();
    }
    function load() { api('/api/app/thread').then(function (j) { if (j && j.ok) draw(j.msgs || []); }); }
    go.onclick = function () {
      var t = ta.value.trim();
      if (!t && !img) { ta.focus(); return; }
      buzz('medium'); go.disabled = true;
      var ch = list.querySelector('.chips'); if (ch) ch.parentNode.removeChild(ch);
      var w = list.querySelector('.wait'); if (w) w.parentNode.removeChild(w);
      var pb = bubble({ dir: 'in', text: t, photo: !!img }, true); list.appendChild(pb); bottom();
      api('/api/app/support', { text: t, image: img || '' }).then(function (j) {
        go.disabled = false;
        if (j && j.ok) { ta.value = ''; ta.oninput(); img = null; att.className = 'att hide'; fin.value = ''; draw(j.msgs || [], true); try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} return; }
        pb.parentNode.removeChild(pb);
        toast(j && j.error === 'throttled' ? 'ብዙ መልእክት ተልኳል፤ ትንሽ ይጠብቁ · Too many messages, wait a little' : 'አልተላከም፤ እንደገና ይሞክሩ · Not sent, please try again');
      }).catch(function () { go.disabled = false; if (pb.parentNode) pb.parentNode.removeChild(pb); toast('ኢንተርኔት ይፈትሹ · Check your connection'); });
    };
    draw([], true); load();
    sheetPoll = setInterval(load, 6000);
  }

  /* questions */
  function faq() {
    buzz();
    var body = sheet('ጥያቄዎች · Questions');
    (info.faq || []).forEach(function (f) {
      var c = el('div', 'qa'); var q = el('div', 'q am', f.q); var a = el('div', 'a am'); a.innerHTML = nl(f.a);
      Array.prototype.forEach.call(a.querySelectorAll('a'), function (x) { x.onclick = function (ev) { ev.preventDefault(); var u = x.getAttribute('href') || ''; if (u.indexOf('https://t.me/') === 0) openTg(u); else openWeb(u); }; });
      q.onclick = function () { buzz(); c.classList.toggle('on'); };
      c.appendChild(q); c.appendChild(a); body.appendChild(c);
    });
    var h = el('button', 'btn s am', 'ሌላ ጥያቄ? ሰው ያናግሩ · Ask a person'); h.onclick = support; body.appendChild(h);
  }

  /* download. On a computer it downloads right here (Telegram's own download
     box, Bot API 8.0; older Telegram: the browser). On a phone the program is
     no use, so the file goes to the Telegram chat, which opens on the computer. */
  var DL_T = [['win-x64', 'Windows', 'Windows 10 / 11'], ['mac-arm64', 'Mac · Apple M1–M4', 'MacBook / iMac from 2020'], ['mac-x64', 'Mac · Intel', 'older Mac']];
  function onComputer() {
    var p = (tg && tg.platform) || '';
    if (p) return /^(tdesktop|macos|weba|webk|web|unigram)$/.test(p);
    return !/Android|iPhone|iPad/i.test(navigator.userAgent);
  }
  function dlSteps(t, first) {
    var mac = t.indexOf('mac') === 0, st = el('div', 'gst');
    [['1', first],
     ['2', mac ? 'ዚፑን ይክፈቱ → Install.command (Right-click → Open)' : 'Right-click → Extract All → Install.cmd'],
     ['3', 'ዴስክቶፕ ላይ «Amharic Captions Studio» · it appears on your desktop']].forEach(function (x) { var rr = el('div', 'am'); rr.appendChild(el('i', null, x[0])); rr.appendChild(el('span', null, x[1])); st.appendChild(rr); });
    return st;
  }
  function dlDone(body, t, title, first) { try { localStorage.setItem('gs_dl', '1'); } catch (e) {}
    body.textContent = '';
    var r = el('div', 'stt'); r.appendChild(el('div', 'ring', '✓'));
    r.appendChild(el('h4', 'am', title)); r.appendChild(dlSteps(t, first)); body.appendChild(r);
    var iv = vidOf('install');
    if (iv) { body.appendChild(vidHead('▶ እንዴት እንደሚጫን ይመልከቱ · Watch how to install', iv)); body.appendChild(player(iv)); }
    var ok = el('button', 'btn s am', 'ዝጋ · Done'); ok.onclick = closeSheet; body.appendChild(ok);
  }
  function osRow(label, sub, tag) {
    var c = el('div', 'os'); var t = el('div'); var b = el('b', null, label);
    if (tag) { var tg2 = el('span', 'here', tag); b.appendChild(tg2); }
    t.appendChild(b); t.appendChild(el('small', null, sub)); c.appendChild(t);
    var ar = el('span', 'go'); ar.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v12"/><path d="m6 10 6 6 6-6"/><path d="M5 20h14"/></svg>'; c.appendChild(ar);
    return c;
  }
  function download() {
    buzz();
    var body = sheet('ፕሮግራሙን ያውርዱ · Get the app');
    if (onComputer()) dlHere(body); else dlPhone(body);
  }
  function dlHere(body) {
    body.appendChild(el('p', 'am', 'ኮምፒውተርዎን ይምረጡ፤ ማውረዱ እዚሁ ይጀምራል። Choose your computer: the download starts right here.'));
    var mac = /Mac/i.test(navigator.platform || navigator.userAgent);
    var order = mac ? [1, 2, 0] : [0, 1, 2];
    var g = el('div', 'osel');
    order.forEach(function (n, k) {
      var d = DL_T[n];
      var c = osRow(d[1], d[2], k === 0 ? 'ይህ ኮምፒውተር · this one' : '');
      c.onclick = function () {
        buzz('medium');
        var name = 'amharic-captions-' + d[0] + '.zip', url = location.origin + '/dl/' + name;
        var done = function () { dlDone(body, d[0], 'ማውረድ ጀምሯል · Downloading', 'ሲጨርስ «Downloads» ፎልደር ውስጥ ያገኙታል · when it finishes, it is in your Downloads folder'); };
        if (tg && tg.downloadFile && tg.isVersionAtLeast && tg.isVersionAtLeast('8.0')) {
          try { tg.downloadFile({ url: url, file_name: name }, function (ok) { if (ok) done(); }); return; } catch (e) {}
        }
        openWeb(url); done();
      };
      g.appendChild(c);
    });
    body.appendChild(g);
    if (initData && (info.downloads || []).length) {
      var alt = el('button', 'btn s am', 'ኢንተርኔት ቀርፋፋ ነው? በቴሌግራም ይላክልኝ · Slow internet? Send it via Telegram');
      alt.style.marginTop = '16px'; alt.onclick = function () { body.textContent = ''; dlChat(body); }; body.appendChild(alt);
    }
  }
  function dlPhone(body) {
    var h = el('div', 'pcnote am');
    h.innerHTML = '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';
    var t = el('div'); t.appendChild(el('b', null, 'ፕሮግራሙ በኮምፒውተር ላይ ነው የሚሰራው'));
    t.appendChild(el('span', null, 'Amharic Captions runs on your computer. We send the file to your Telegram chat: open Telegram on your computer and it is there.'));
    h.appendChild(t); body.appendChild(h);
    dlChat(body);
    var w = el('div', 'web am'); w.appendChild(el('span', null, 'ወይም በኮምፒውተርዎ ብራውዘር · or in the computer’s browser:'));
    var r = el('div', 'acc'); var bk = el('div', 'bk'); bk.appendChild(el('code', null, 'amhariccaption.com/install')); r.appendChild(bk); r.appendChild(copyBtn('https://amhariccaption.com/install')); w.appendChild(r);
    body.appendChild(w);
  }
  function dlChat(body) {
    var list = info.downloads || [];
    if (!initData || !list.length) {
      var w = el('button', 'btn p', 'amhariccaption.com/install'); w.onclick = function () { openWeb(info.site + '/install'); }; body.appendChild(w);
      return;
    }
    var g = el('div', 'osel');
    list.forEach(function (d) {
      var lab = d.label.replace(/^[^A-Za-z]+/, '');
      var c = osRow(lab, d.mb ? d.mb + ' MB · ወደ ቻቱ ይላካል · to the chat' : 'ወደ ቻቱ ይላካል · to the chat', '');
      c.onclick = function () {
        buzz('medium'); c.style.opacity = '.6';
        api('/api/app/act', { act: 'dlf', t: d.t }).then(function (j) {
          if (j && j.error === 'nochat') { toChat('dl'); return; }
          dlDone(body, d.t, 'ወደ ቻትዎ ተልኳል · Sent to your chat', 'ቴሌግራምን በኮምፒውተርዎ ይክፈቱ፣ ፋይሉን ያውርዱ · open Telegram on your computer and download the file');
        }).catch(function () { c.style.opacity = '1'; toast('ኢንተርኔት ይፈትሹ · Check your connection'); });
      };
      g.appendChild(c);
    });
    body.appendChild(g);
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
  var quiet = false;   /* an active owner is not pushed to buy; choosing a plan brings the button back */
  function cta() {
    var p = current(); if (!p) return;
    if (quiet) { try { tg.MainButton.hide(); } catch (e) {} $('dock').classList.add('hide'); return; }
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
      l.appendChild(el('div', 'ds', p.days > 31 ? 'ETB ' + money(Math.round(p.etb / Math.round(p.days / 30))) + ' በወር · per month' : p.days + ' ቀን · ' + p.days + ' days'));
      var r = el('div', 'pr2'); r.appendChild(el('b', null, money(p.etb))); r.appendChild(el('small', null, 'ETB'));
      c.appendChild(l); c.appendChild(r);
      c.onclick = function () { quiet = false; sel = p.k; try { tg.HapticFeedback.selectionChanged(); } catch (e) {} renderPlans(); cta(); };
      box.appendChild(c);
    });
  }
  if (tg && tg.MainButton) tg.MainButton.onClick(function () { checkout(sel, false); });
  $('dockBtn').onclick = function () { checkout(sel, false); };
  $('giftBox').onclick = function () { checkout(sel, true); };
  $('bDl').onclick = download;
  $('bKey').onclick = keys;
  $('bInstall').onclick = function () { buzz(); if (vidOf('install')) guide('install'); else openWeb(info.site + '/install'); };
  $('bHelp').onclick = support;
  /* 📲 an icon on the phone's home screen (Telegram 8.0): only where it can be added and is not yet */
  (function () {
    var b = $('bHome');
    if (!tg || !tg.addToHomeScreen || !tg.checkHomeScreenStatus || onComputer()) return;
    try {
      tg.checkHomeScreenStatus(function (st) { if (st === 'missed' || st === 'unknown') b.classList.remove('hide'); });
      tg.onEvent('homeScreenAdded', function () { b.classList.add('hide'); toast('ተጨምሯል · Added to your home screen'); try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} });
    } catch (e) { return; }
    b.onclick = function () { buzz(); try { tg.addToHomeScreen(); } catch (e) {} };
  })();
  $('bFaq').onclick = faq;
  $('bTik').onclick = function (e) { e.preventDefault(); buzz(); openWeb(info.tiktok); };
  $('bShare').onclick = function () { act('share'); };

  var EB = 7;   /* the early renewal bonus (EARLY_BONUS_DAYS) */
  function renderMine(me) {
    var box = $('mine'); box.textContent = '';
    if (!me) return;
    var top = $('gn'); top.parentNode.insertBefore(box, top.nextSibling);
    if (me.order && (me.order.status === 'pending' || (me.order.status === 'approved' && me.order.code && !me.order.used))) {
      var o = me.order, oc = el('div', 'ord' + (o.status === 'approved' ? ' ok' : '')); oc.appendChild(el('span', 'dot'));
      var ot = el('div', 'am'); ot.appendChild(el('b', null, o.status === 'pending' ? 'ትዕዛዝ #' + o.id + ' በማረጋገጥ ላይ' : 'ትዕዛዝ #' + o.id + ' ተረጋግጧል')); ot.appendChild(el('small', null, o.status === 'pending' ? 'Order #' + o.id + ' is being checked · #' + (o.pos || 1) + ' in line' : 'Confirmed · tap for your code'));
      oc.appendChild(ot); oc.onclick = function () { showOrder(o); }; box.appendChild(oc);
    }
    if (me.start) start(box, me.start);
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
      if (!lic.forever && lic.active) { var bar = el('div', 'bar'); var f = el('i'); f.style.width = Math.max(4, Math.min(100, (lic.daysLeft || 0) / 365 * 100)) + '%'; bar.appendChild(f); c.appendChild(bar); }
      if (soon && lic.active) c.appendChild(el('div', 'bon am', '🎁 ከማብቃቱ በፊት ካደሱ +' + EB + ' ነጻ ቀን · Renew before it ends: +' + EB + ' free days'));
      if (!lic.forever && (soon || !lic.active)) { var b = el('button', 'btn p', 'ያድሱ · Renew'); b.onclick = function () { checkout('y1', false); }; c.appendChild(b); }
    } else if (me.codes) {
      c.appendChild(el('div', 'lbl', 'Pro · code ready'));
      c.appendChild(el('div', 'big', 'ኮድዎ ዝግጁ ነው'));
      c.appendChild(el('div', 'sub', 'Type it into the panel to activate'));
      var b2 = el('button', 'btn p', 'ኮዴን አሳይ · Show my code'); b2.onclick = keys; c.appendChild(b2);
    } else if (me.trial && !(me.order && me.order.status === 'pending')) {   /* paid and waiting: the order card says it all */
      c.appendChild(el('div', 'lbl', 'Free trial'));
      c.appendChild(el('div', 'big', me.trial.ended ? 'አብቅቷል' : me.trial.days ? me.trial.days + ' ቀን በነጻ' : me.trial.left + ' ደቂቃ ቀርቷል'));
      c.appendChild(el('div', 'sub', me.trial.ended ? 'Your free trial has ended' : me.trial.days ? (me.trial.started ? me.trial.days + ' days left, everything open' : 'Everything open. Starts with your first caption') : 'free minutes left' + (me.trial.until ? ' · until ' + me.trial.until : '')));
    } else return;
    box.appendChild(c);
    news(box);
    if (me.invite) {
      var iv = el('button', 'ivc'); iv.type = 'button';
      iv.innerHTML = '<span class="ivi">🎁</span>';
      var ivt = el('span', 'ivt am'); ivt.appendChild(el('b', null, me.invite.gift ? 'ጓደኛ ይጋብዙ፣ ነጻ ወር ለስጦታ ያግኙ' : 'ጓደኛ ይጋብዙ፣ ነጻ ቀን ያግኙ'));
      ivt.appendChild(el('small', null, me.invite.bought ? (me.invite.totalDays ? 'You got ' + me.invite.totalDays + ' free days from ' + me.invite.bought + ' friend' + (me.invite.bought > 1 ? 's' : '') : me.invite.gifts ? 'You got ' + me.invite.gifts + ' gift code' + (me.invite.gifts > 1 ? 's' : '') + ' · see My key' : me.invite.bought + ' friend' + (me.invite.bought > 1 ? 's' : '') + ' bought') : (me.invite.gift ? 'Invite a friend, get a free month to give' : 'Invite a friend, get ' + me.invite.days.y1 + ' free days')));
      iv.appendChild(ivt); iv.insertAdjacentHTML('beforeend', '<svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m9 6 6 6-6 6"/></svg>');
      iv.onclick = function () { invite(me.invite); }; box.appendChild(iv);
    }
    quiet = !!(lic && lic.active && (lic.forever || !(lic.daysLeft <= 7)));
    cta();
  }

  /* ✅ get started: Paid → Download → Activate, until it works */
  function start(box, g) {
    var ls = ''; try { ls = localStorage.getItem('gs_dl') || ''; } catch (e) {}
    var dl = g.dl || g.act || !!ls, act = g.act;
    var seen = ''; try { seen = localStorage.getItem('gs_done') || ''; } catch (e) {}
    if (dl && act && seen === String(g.id)) return;
    var c = el('div', 'gs');
    var n = 1 + (dl ? 1 : 0) + (act ? 1 : 0);
    var hd = el('div', 'gsh');
    if (dl && act) {
      hd.appendChild(el('b', 'am', '🎉 ዝግጁ ነዎት! · You are ready!'));
      var x = el('button', 'x', '✕'); x.setAttribute('aria-label', 'Close');
      x.onclick = function () { buzz(); try { localStorage.setItem('gs_done', String(g.id)); } catch (e) {} c.parentNode.removeChild(c); };
      hd.appendChild(x);
    } else {
      hd.appendChild(el('b', 'am', 'እንጀምር · Get started'));
      hd.appendChild(el('span', 'gsn', n + ' / 3'));
    }
    c.appendChild(hd);
    var bar = el('div', 'gsb'); var f = el('i'); f.style.width = (n / 3 * 100) + '%'; bar.appendChild(f); c.appendChild(bar);
    var next = !dl ? 2 : (!act ? 3 : 0);
    function step(k, ok, am, en, btns) {
      var r = el('div', 'gss' + (ok ? ' ok' : '') + (k === next ? ' now' : ''));
      r.appendChild(el('span', 'gsi', ok ? '✓' : String(k)));
      var t = el('div', 'gst2 am'); t.appendChild(el('b', null, am)); t.appendChild(el('small', null, en));
      if (k === next && btns) { var bw = el('div', 'gsbt'); btns.forEach(function (b) { bw.appendChild(b); }); t.appendChild(bw); }
      r.appendChild(t); c.appendChild(r);
    }
    function btn(cls, txt, fn) { var b = el('button', 'btn ' + cls + ' am', txt); b.onclick = fn; return b; }
    var hv = (info.videos || []).some(function (v) { return v.k === 'install'; });
    step(1, true, 'ከፍለዋል', 'Paid and approved');
    step(2, dl, 'ፕሮግራሙን ያውርዱና ይጫኑ', 'Download and install it on your computer',
      [btn('p', 'ያውርዱ · Download', download)].concat(hv ? [btn('s', '▶ እንዴት እንደሚጫን · Watch how', function () { guide('install'); })] : []));
    step(3, act, g.code ? 'ኮዱን ያስገቡ' : 'ፕሮግራሙን ይክፈቱ፣ ያግብሩ', g.code ? 'Type your code into the program (License key → Activate)' : 'Open the program: paste your key in License key → Activate',
      [btn('p', g.code ? 'ኮዴን አሳይ · Show my code' : 'ቁልፌን አሳይ · Show my key', keys)].concat(hv ? [btn('s', '▶ እንዴት · Watch how', function () { guide('install'); })] : []));
    if (dl && act) c.appendChild(el('div', 'gsr am', 'አሁን የመጀመሪያ ካፕሽንዎን ይስሩ፦ Premiere → Window → Extensions → Amharic Captions · Now make your first captions.'));
    else { var h = el('button', 'gsh2 am', 'ተቸግረዋል? ያናግሩን · Stuck? Talk to us'); h.onclick = support; c.appendChild(h); }
    box.appendChild(c);
  }

  /* 🆕 what's new: the newest entry of the panel's own list, until closed */
  function news(box) {
    var n = info.news, seen = '';
    try { seen = localStorage.getItem('news_seen') || ''; } catch (e) {}
    if (!n || !n.v || seen === n.v) return;
    var c = el('div', 'nws');
    var hd = el('div', 'nh'); hd.appendChild(el('span', 'nt', 'አዲስ · New'));
    hd.appendChild(el('span', 'nv', 'v' + (n.latest || n.v)));
    var x = el('button', 'x', '✕'); x.setAttribute('aria-label', 'Close');
    x.onclick = function () { buzz(); try { localStorage.setItem('news_seen', n.v); } catch (e) {} c.parentNode.removeChild(c); };
    hd.appendChild(x); c.appendChild(hd);
    c.appendChild(el('div', 'nb1 am', n.am)); c.appendChild(el('div', 'nb2', n.en));
    if (n.items && n.items.length) {
      var ul = el('ul');
      n.items.forEach(function (it) { var li = el('li', 'am', it.am); li.appendChild(el('small', null, it.en)); ul.appendChild(li); });
      c.appendChild(ul);
    }
    var hw = el('div', 'nhw am'); hw.innerHTML = 'ለማግኘት፦ ፓኔሉን ይክፈቱና <b>«🔄 አሁን አሻሽል»</b>ን ይጫኑ<small>To get it: open the panel and tap <b>🔄 Update now</b>. Your license stays the same.</small>';
    c.appendChild(hw);
    box.appendChild(c);
  }

  /* 🎁 invite friends: free days for each friend who buys */
  function invite(v) {
    buzz();
    var body = sheet('ጓደኛ ይጋብዙ · Invite friends');
    var hero = el('div', 'ivh');
    hero.appendChild(el('div', 'ivn', v.gift ? '1 ወር' : v.days.y1 + ' ቀን'));
    hero.appendChild(el('div', 'ivu am', v.gift ? 'ለስጦታ፣ ለእያንዳንዱ ጓደኛ · a free month to give, for every friend who buys' : 'ነጻ፣ ለእያንዳንዱ ጓደኛ · free, for every friend who buys'));
    body.appendChild(hero);
    var how = el('div', 'gst');
    [['1', 'ሊንክዎን ይላኩ · Send your link'],
     ['2', v.discount ? 'ጓደኛዎ ' + money(v.discount) + ' ብር ቀንሶ ይገዛል · They buy and save ETB ' + money(v.discount) : 'ጓደኛዎ በሊንኩ ይገዛል · They buy with it'],
     ['3', v.gift ? 'የ1 ወር የስጦታ ኮድ ይደርስዎታል፤ ለማንም ይስጡ · You get a 1-month code to give anyone' : v.days.y1 + ' ቀን በራሱ ይጨመርልዎታል · You get ' + v.days.y1 + ' days, automatically']]
      .forEach(function (x) { var r = el('div', 'am'); r.appendChild(el('i', null, x[0])); r.appendChild(el('span', null, x[1])); how.appendChild(r); });
    body.appendChild(how);
    if (!v.gift) body.appendChild(el('div', 'ivp am', '3 ወር ከገዛ ' + v.days.m3 + ' ቀን · 1 ወር ከገዛ ' + v.days.m1 + ' ቀን'));
    var lk = el('div', 'code ivl', v.link.replace('https://', '')); lk.appendChild(el('small', null, 'copy'));
    lk.onclick = function () { buzz(); try { navigator.clipboard.writeText(v.link); toast('ተቀድቷል · Copied'); } catch (e) { toast(v.link); } };
    body.appendChild(lk);
    var sh = el('button', 'btn p am', 'ሊንኩን ያጋሩ · Share my link'); sh.onclick = function () { buzz('medium'); openTg(v.share); }; body.appendChild(sh);
    body.appendChild(el('div', 'lbl ivs', 'Your friends'));
    if (!v.friends.length) body.appendChild(el('div', 'ive am', 'ሊንክዎን የከፈቱ ጓደኞች እዚህ ይታያሉ · Friends who open your link appear here'));
    else {
      var tot = el('div', 'ivtt am'); tot.appendChild(el('b', null, v.bought + ' ገዝተዋል · ' + v.bought + ' bought')); tot.appendChild(el('span', null, v.totalDays ? ' · you got ' + v.totalDays + ' free days' : (v.gifts ? ' · ' + v.gifts + ' gift code' + (v.gifts > 1 ? 's' : '') + ' in My key' : (v.totalEtb ? ' · ETB ' + money(v.totalEtb) + ' earned' : '')))); body.appendChild(tot);
      var ls = el('div', 'ivf');
      v.friends.forEach(function (f) {
        var r = el('div', 'r'); r.appendChild(el('span', 'av', (f.name || '?').charAt(0).toUpperCase()));
        r.appendChild(el('span', 'nm', f.name || 'ጓደኛ · A friend'));
        r.appendChild(el('span', 'st' + (f.bought ? ' ok' : ''), f.bought ? (f.days ? '✓ +' + f.days + ' ቀን' : (f.gift ? '✓ 🎁 ' + f.gift + ' ቀን ስጦታ' : (f.etb ? '✓ ' + money(f.etb) + ' ብር' : '✓ ገዝቷል'))) : 'ገና አልገዛም · not yet'));
        ls.appendChild(r);
      });
      body.appendChild(ls);
    }
  }
  function renderInvited(v) {
    if (!v || !v.discount) return;
    var b = el('div', 'ivb am');
    b.appendChild(el('span', 'ivi', '🎁'));
    var t = el('span'); t.appendChild(el('b', null, (v.name || 'ጓደኛዎ') + ' ጋብዘዎታል፤ ' + money(v.discount) + ' ብር ይቀንስልዎታል'));
    t.appendChild(el('small', null, (v.name || 'A friend') + ' invited you: you save ETB ' + money(v.discount) + '. It is already in the price.'));
    b.appendChild(t);
    var top = $('gn'); top.parentNode.insertBefore(b, top);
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
      var d = el('button', 'btn gd', 'ፕሮግራሙን ያውርዱ · Get the app'); d.onclick = download; z.appendChild(d);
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
  fetch('/api/app/me', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData: initData, ref: /^r_[A-Za-z0-9]{3,20}$/.test(sp0()) ? sp0() : '' }) })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j || !j.ok) throw 0;
      info.bot = j.bot; info.site = j.site; info.support = j.support; info.faq = j.faq || []; info.downloads = j.downloads || []; info.videos = j.videos || []; info.news = j.news || null; info.tiktok = j.tiktok || info.tiktok;
      plans = j.plans || []; renderPlans(); cta();
      if (j.freeDays) { $('freeN').textContent = j.freeDays; $('freeL').innerHTML = 'ቀን በነጻ<br>days free'; }
      else if (j.freeMinutes) $('freeN').textContent = j.freeMinutes;
      renderMine(j.me);
      if (j.me && j.me.unread) { var bd = el('span', 'nb', String(j.me.unread)); $('bHelp').insertBefore(bd, $('bHelp').querySelector('.chev')); }
      if (sp0() === 'support' || location.hash === '#support') support();
      renderInvited(j.invited);
      if (location.hash === '#invite' && j.me && j.me.invite) invite(j.me.invite);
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
    freeMinutes: trialTerms(s).minutes, freeDays: trialTerms(s).week ? WEEK_DAYS : 0,
    rating, reviews,
    support: SUPPORT_URL, site: SITE_URL, bot: BOT_LINK, tiktok: TIKTOK_URL,
    me: null,
    genna: null,
  };
  try { out.genna = await gennaInfo(user); } catch (e) { /* no box */ }
  try { out.faq = await appFaq(); } catch (e) { out.faq = []; }
  try { out.downloads = await appDownloads(); } catch (e) { out.downloads = []; }
  try { out.news = await appNews(); } catch (e) { out.news = null; }
  try {
    const gv = await guideVideos();
    out.videos = GUIDE_VIDEOS.filter(([k]) => gv[k]).map(([k, label]) => ({ k, label, dur: gv[k].dur || 0, play: (gv[k].size || 0) <= GUIDE_MAX }));
  } catch (e) { out.videos = []; }
  if (!user) return out;
  const me = { name: user.first_name, licenses: [], codes: 0, trial: null, unread: 0 };
  try { const u = await DB.prepare("SELECT COUNT(*) AS n FROM support_msgs WHERE uid = ? AND dir = 'out' AND seen = 0").bind(String(user.id)).first(); me.unread = (u && u.n) || 0; } catch (e) { /* 0031 not applied */ }
  try {
    const results = await appLicRows(user.id);
    const today = ymd(todayEatDate());
    for (const c of results) {
      const exp = String(c.expiry || '00000000');
      const forever = exp === '00000000';
      const daysLeft = forever ? null : Math.round((parseYmd(exp) - parseYmd(today)) / 86400000);
      me.licenses.push({ forever, until: forever ? null : lastDay(exp), daysLeft, active: !c.revoked && (forever || daysLeft > 0) });
    }
  } catch (e) {}
  try {
    const rs = (await DB.prepare('SELECT order_id FROM activation_codes WHERE uid = ? AND redeemed_mid IS NULL AND revoked = 0 LIMIT 20').bind(user.id).all()).results || [];
    let n = 0; for (const r of rs) if (!(await giftOf(r.order_id))) n++;
    me.codes = n;   // gift codes are for a friend: My key shows them apart
  } catch (e) {}
  try {
    const g = await DB.prepare("SELECT * FROM trial_grants WHERE uid = ?").bind(user.id).first();
    if (g && g.status === 'active') {
      me.trial = { left: Math.max(0, Math.floor((g.seconds_total - g.seconds_used) / 60)), until: g.expires_at ? eatDay(g.expires_at) : null, ended: trialExpired(g) };
      if (isWeek(g)) { me.trial.days = weekLeftDays(g); me.trial.started = !!g.week_start; }
    }
  } catch (e) {}
  try { me.order = await appOrder(user.id); } catch (e) { me.order = null; }
  try { me.start = await appStart(user.id); } catch (e) { me.start = null; }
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
// ── 📱 In the app, not the chat (2026-12-23, owner: "things should not
// redirect from the mini app to the bot") ───────────────────────────────────
// Checkout, the screenshot, the order's progress, keys, questions and the
// download all happen on app screens. The chat still gets the same messages
// (the screenshot, the status, the key), so it stays the record.
function bankAccounts() {
  return String(PAY_ACCOUNTS).split('·').map((p) => p.trim()).filter(Boolean).map((p) => {
    const m = /^(.*?)\s+([0-9][0-9\s-]*)$/.exec(p);
    return m ? { bank: m[1].trim(), number: m[2].replace(/[\s-]/g, '') } : { bank: '', number: p };
  });
}
// The purchase state the chat's pay screen sets, without sending it.
// gift: null, or { from } for a gift.
async function payState(uid, plan, gift, target) {
  const known = await getFsm(uid);
  let mid = gift ? null : known && known.mid;
  let nonce = gift ? null : known && known.nonce;
  // the app: not opened from the panel's QR, so the app decides the computer
  if (!gift && target !== undefined && !nonce) { mid = target ? target.mid : null; nonce = null; }
  if (!(known && known.step === 'payout')) await setFsm(uid, { step: 'photo', mid, nonce, hint: 1 });
  await setPlan(uid, plan);
  if (gift) await kvPut('gift:on:' + uid, JSON.stringify(gift), 3 * 86400);
  else await kvDel('gift:on:' + uid);
  const offer = await referralOffer(uid, mid);
  const shown = planOffer(offer, plan);
  const price = await planPrice(plan, offer, mid);
  if (offer && price === shown.price) await quoteOffer(uid, offer);
  return { price, shown, mid, nonce };
}
// What a purchase in the app is for: the computer of the license this account
// already has (the one that ends first). Approving it extends that license and
// the panel picks the new key up by itself (validate, 1.94.44): nothing to
// type. No license, a forever one, or "for another computer": a code.
async function appRenewTarget(uid) {
  try {
    const rows = (await appLicRows(uid)).filter((r) => !r.revoked && r.expiry && r.expiry !== '00000000' && isValidMid(r.machine_id));
    rows.sort((a, b) => String(a.expiry).localeCompare(String(b.expiry)));
    const r = rows[0];
    if (!r) return null;
    return { mid: String(r.machine_id).toLowerCase(), until: lastDay(r.expiry), ended: parseYmd(r.expiry) <= todayEatDate() };
  } catch (e) { return null; }
}
async function appQuote(user, plan, gift, other) {
  const pl = plan === 'm1' || plan === 'm3' ? plan : MAIN;
  const target = gift || other ? null : await appRenewTarget(user.id);
  const st = await payState(user.id, pl, gift ? { from: giftName(user) } : null, gift ? undefined : target);
  const p = PLANS[pl];
  const full = p ? p.etb : PRICE_ETB;
  await addFunnel(user.id, gift ? 'app_gift' : 'app_buy');
  return {
    ok: true, plan: pl, gift: !!gift,
    label: { am: p ? p.am : '1 ዓመት', en: p ? p.en : '1 year' },
    days: p ? p.days : MAIN_DAYS, amount: st.price, full,
    discount: st.price < full ? (st.shown && st.shown.discount > 0 && st.price === st.shown.price ? 'friend' : 'deducted') : null,
    name: ACCT_NAME, accounts: bankAccounts(), panel: !!st.nonce,
    renew: target && st.mid === target.mid ? { mid8: target.mid.slice(0, 8), until: target.until, ended: target.ended, bonus: target.ended ? 0 : EARLY_BONUS_DAYS } : null,
    other: !gift && !!other,
  };
}
// The order the app follows: the newest one, if it is waiting or recent.
async function appOrder(uid) {
  let o = null;
  try {
    o = await DB.prepare(
      "SELECT id, status, plan, amount_etb, machine_id, created_at FROM orders WHERE uid=? AND created_at >= datetime('now', '-3 days') ORDER BY id DESC LIMIT 1"
    ).bind(String(uid)).first();
  } catch (e) { return null; }
  if (!o) return null;
  const p = PLANS[o.plan];
  const out = {
    id: o.id, status: o.status, amount: o.amount_etb || null,
    label: { am: p ? p.am : '1 ዓመት', en: p ? p.en : '1 year' },
    gift: !!(await giftOf(o.id)), phone: isCodePlaceholder(o.machine_id),
  };
  if (o.status === 'pending') {
    const pos = await DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE status='pending' AND id<=?").bind(o.id).first();
    out.pos = (pos && pos.n) || 1;
  }
  if (o.status === 'approved') {
    try {
      const c = await DB.prepare('SELECT code, redeemed_mid FROM activation_codes WHERE order_id=?').bind(o.id).first();
      if (c) { out.code = c.code; out.used = !!c.redeemed_mid; }
    } catch (e) { /* no code: the panel turned itself on */ }
  }
  return out;
}
// The screenshot, uploaded from the app: the same order the chat would book.
async function appPay(user, body) {
  const uid = user.id;
  const img = String((body && body.image) || '');
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(img);
  if (!m || m[2].length < 2000 || m[2].length > 7000000) return { ok: false, error: 'image' };
  const can = await tg(TOKEN, 'sendChatAction', { chat_id: uid, action: 'upload_photo' });
  if (!can || !can.ok) return { ok: false, error: 'nochat' };
  const pl = body.plan === 'm1' || body.plan === 'm3' ? body.plan : MAIN;
  const gift = !!body.gift;
  // the chat keeps the screenshot too; its file_id is what the admin card shows
  const up = await safeSend(tg(TOKEN, 'sendPhoto', {
    chat_id: uid, photo: 'data:image/jpeg;base64,' + m[2],
    caption: '📸 የክፍያ ማረጋገጫ · <i>Payment screenshot, sent from the app</i>', parse_mode: 'HTML',
  }));
  const ph = up && up.ok && up.result && up.result.photo && up.result.photo[up.result.photo.length - 1];
  if (!ph || !ph.file_id) return { ok: false, error: 'upload' };
  const meta = { fileUid: ph.file_unique_id || null, forwarded: false };
  const pend = await DB.prepare("SELECT * FROM orders WHERE uid=? AND status='pending' ORDER BY id DESC LIMIT 1").bind(String(uid)).first();
  if (pend) {
    await replaceProof(pend, ph.file_id, uid, meta);
  } else {
    const target = gift || body.other ? null : await appRenewTarget(uid);
    const st = await payState(uid, pl, gift ? { from: giftName(user) } : null, gift ? undefined : target);
    await addFunnel(uid, 'screenshot_sent');
    await placeOrder(uid, uid, user.username || user.first_name || '', true,
      { step: 'photo', mid: st.mid, nonce: st.nonce, photo_key: ph.file_id, meta });
  }
  return { ok: true, order: await appOrder(uid) };
}
// The licenses this Telegram account holds: bought ones (customers.uid), plus
// the Genna gift it opened (that row keeps uid '' on purpose: a gift is not a
// sale). A gift license from a friend or the owner has no account until its
// holder links it with the key (appClaim).
async function appLicRows(uid) {
  const rows = ((await DB.prepare('SELECT machine_id, key, expiry, revoked FROM customers WHERE uid = ? ORDER BY machine_id LIMIT 20').bind(String(uid)).all()).results) || [];
  try {
    const g = await gennaRow(uid);
    if (g && g.redeemed_mid && !rows.some((r) => r.machine_id === g.redeemed_mid)) {
      const c = await DB.prepare("SELECT machine_id, key, expiry, revoked FROM customers WHERE machine_id = ? AND status = 'genna'").bind(g.redeemed_mid).first();
      if (c) rows.push(c);
    }
  } catch (e) { /* 0030 not applied */ }
  return rows;
}
// "I have a key" in the app: a key given as a gift (or bought by someone else)
// links to this account, so My key and renewal reminders find it. Holding the
// key already means holding the license; a key linked to another account stays
// there (a person sorts that out).
async function appClaim(user, raw) {
  const canon = canonicalLicenseKey(raw);
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{40})$/.test(canon)) return { ok: false, error: 'format' };
  const mid = canon.slice(0, canon.length - 24);
  const c = await DB.prepare('SELECT machine_id, key, uid, revoked FROM customers WHERE machine_id = ?').bind(mid).first();
  if (!c || c.revoked || canonicalLicenseKey(c.key) !== canon) return { ok: false, error: 'unknown' };
  const uid = String(user.id);
  if (c.uid && String(c.uid) !== uid) return { ok: false, error: 'taken' };
  if (!c.uid) {
    await DB.prepare("UPDATE customers SET uid = ? WHERE machine_id = ? AND (uid IS NULL OR uid = '')").bind(uid, mid).run();
    log('info', 'app_key_linked', { mid });
  }
  return { ok: true };
}
// My key, in the app: licenses, unused codes, the Genna gift.
async function appKeys(uid) {
  const today = ymd(todayEatDate());
  const lic = [];
  try {
    const rows = await appLicRows(uid);
    for (const c of rows) {
      const exp = String(c.expiry || '00000000');
      const forever = exp === '00000000';
      const daysLeft = forever ? null : Math.round((parseYmd(exp) - parseYmd(today)) / 86400000);
      lic.push({ mid: c.machine_id, key: c.revoked ? null : c.key, forever, until: forever ? null : lastDay(exp), daysLeft, active: !c.revoked && (forever || daysLeft > 0) });
    }
  } catch (e) {}
  const codes = [], gifts = [];
  try {
    const rs = (await DB.prepare('SELECT code, order_id FROM activation_codes WHERE uid = ? AND redeemed_mid IS NULL AND revoked = 0 ORDER BY created_at LIMIT 20').bind(String(uid)).all()).results || [];
    for (const r of rs) ((await giftOf(r.order_id)) ? gifts : codes).push(r.code);
  } catch (e) {}
  return { ok: true, licenses: lic, codes, gifts, genna: gennaView(await gennaRow(uid)) };
}
// The questions, for the app (the same answers the chat shows).
async function appFaq() {
  const out = [];
  for (const [k, f] of Object.entries(FAQ)) {
    try { out.push({ k, q: f.btn, a: String(await f.text()).replace(/^[^\n]{0,90}<\/b>[^\n]*\n+/, '') }); } catch (e) { /* skip */ }
  }
  return out;
}
async function appDownloads() {
  const files = await tgDlFiles();
  return TG_DL_TARGETS.filter(([t]) => files[t]).map(([t, label]) => ({ t, label, mb: files[t].size ? Math.round(files[t].size / 1048576) : null }));
}
const APP_ACTS = new Set(['buy', 'gift', 'dl', 'mykey', 'faq', 'share', 'dlf', 'vid']);
async function appAct(user, act, plan, target = '') {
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
  if (act === 'dlf') {
    if (!TG_DL_TARGETS.some(([x]) => x === target)) return false;
    await sendTgDownload(uid, uid, target);
    return true;
  }
  if (act === 'faq') { await showFaq(uid, null, null); return true; }
  if (act === 'vid') { if (!GUIDE_VIDEOS.some(([k]) => k === target)) return false; return await sendGuideVideo(uid, target); }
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
  const aud = kind === 'genna' ? giftAudienceSql() : broadcastAudienceSql(kind === 'buyers' ? 'buyers' : 'all');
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
    const res = b.kind === 'genna' ? await sendText(r.uid, b.text, GIFT_KB()) : await sendText(r.uid, b.text);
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
  // 🎁 7 full days instead of minutes (owner switch trial_week, default off)
  if (s.trial_week === '1') {
    return { on: s.trial_enabled !== '0', week: true, minutes: WEEK_SECONDS / 60, days: WEEK_DAYS, starter: WEEK_SECONDS / 60 };
  }
  return { on: s.trial_enabled !== '0', week: false, minutes,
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
// ── 🎁 7 days free, everything open (2026-12-25, owner) ─────────────────────
// 78 of 113 people who used the free minutes on one day only tried under two
// minutes of video: a counter makes people save, not work. With trial_week on,
// a computer gets a full week that starts with its FIRST caption (the 610 MB
// model can take a day to arrive), and the program shows days, never minutes.
// Inside it is still a grant in seconds, so every program since 1.10.7 works
// with it before it is updated. WEEK_SECONDS is only a fair-use stop.
const WEEK_DAYS = 7;
const WEEK_SECONDS = 10 * 3600;
const WEEK_WAIT_DAYS = 30;        // a new computer must make its first caption within
const GIFT_WAIT_DAYS = 14;        // an opened Genna gift must be used within
const WEEK_REFUNDS = 20;
const isWeek = (g) => !!(g && g.plan === 'week');
const weekLeftDays = (g) => (g.week_start && g.expires_at
  ? Math.max(0, Math.ceil((Date.parse(g.expires_at.replace(' ', 'T') + 'Z') - Date.now()) / 86400000)) : WEEK_DAYS);
async function weekVideos(g) {
  if (!g.week_start) return 0;
  const r = await DB.prepare(
    'SELECT COUNT(*) AS n FROM trial_runs WHERE machine_id = ? AND seconds > 0 AND refunded = 0 AND created_at >= ?'
  ).bind(g.machine_id, g.week_start).first();
  return r ? r.n : 0;
}
// What the bot promises everywhere: one sentence, from the live setting.
const freeAm = (t) => (t.week ? `${WEEK_DAYS} ቀን በነጻ፣ ሁሉም ክፍት` : `${t.minutes} ደቂቃ በነጻ`);
const freeEn = (t) => (t.week ? `${WEEK_DAYS} days free, everything open` : `${t.minutes} minutes free`);
const howToWork = '🎬 አሁን እየሰሩት ያለውን <b>ሙሉ ቪዲዮ</b> ያስገቡ፣ ከዚያ <b>«ካፕሽን ፍጠር»</b> ን ይጫኑ።\n' +
  '<i>Take the full video you are working on now and press Make captions.</i>';
function weekReadyText() {
  return `✅ <b>${WEEK_DAYS} ቀን በነጻ፣ ሁሉም ክፍት!</b>\n` +
    `<i>${WEEK_DAYS} days free, everything open!</i>\n\n` + howToWork + '\n\n' +
    `📅 ${WEEK_DAYS}ቱ ቀናት የሚጀምሩት የመጀመሪያውን ካፕሽን ሲሰሩ ነው።\n<i>The ${WEEK_DAYS} days start with your first caption.</i>`;
}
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
    if (terms.week) {
      await DB.prepare(
        'INSERT INTO trial_grants (machine_id, uid, name, hf, seconds_total, status, expires_at, plan) ' +
        "VALUES (?, ?, '', ?, ?, 'active', datetime('now', ?), 'week')"
      ).bind(mid, 'pc:' + mid, hf, WEEK_SECONDS, '+' + WEEK_WAIT_DAYS + ' days').run();
    } else {
      await DB.prepare(
        'INSERT INTO trial_grants (machine_id, uid, name, hf, seconds_total, status, expires_at) ' +
        "VALUES (?, ?, '', ?, ?, 'active', datetime('now', ?))"
      ).bind(mid, 'pc:' + mid, hf, terms.starter * 60, '+' + terms.days + ' days').run();
    }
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
  if (!g) {
    return Object.assign({ mode: 'minutes', status: terms.on ? 'none' : 'off', minutes: terms.minutes, seconds_total: 0, seconds_left: 0,
      starter_minutes: terms.on && !terms.week ? terms.starter : 0 }, terms.week ? { plan: 'week', week_days: WEEK_DAYS } : {});
  }
  const expired = g.status === 'active' && trialExpired(g);
  if (isWeek(g)) {
    // No `starter`: an older program would offer "1 more minute in Telegram".
    return {
      mode: 'minutes', status: expired ? 'expired' : g.status, minutes: WEEK_SECONDS / 60, plan: 'week', week_days: WEEK_DAYS,
      seconds_total: g.seconds_total, seconds_left: expired ? 0 : Math.max(0, g.seconds_total - g.seconds_used),
      expires: g.expires_at ? eatDay(g.expires_at) : undefined, ends: g.expires_at ? g.expires_at.replace(' ', 'T') + 'Z' : undefined,
      running: !!g.week_start, days_left: expired ? 0 : weekLeftDays(g), linked: !isPcUid(g.uid), videos: await weekVideos(g),
    };
  }
  return {
    gift: g.status === 'active' && (await giftWindow()).open ? { days: WEEK_DAYS } : undefined,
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
  if (isWeek(g) && g.status === 'active' && !trialExpired(g) && left > 0) {
    if (!g.week_start) return weekReadyText();
    return `🎁 <b>እስከ ${eatDay(g.expires_at)} ድረስ ሁሉም በነጻ ክፍት ነው።</b>\n<i>Everything is open and free until ${eatDay(g.expires_at)}.</i>\n\n` + howToWork;
  }
  if (isWeek(g) && g.status === 'active' && !trialExpired(g)) return WEEK_LIMIT_TEXT;
  if (g.status === 'pending') return '⏳ <b>ጥያቄዎ እየተረጋገጠ ነው።</b>\n<i>Your request is being checked — we will tell you here.</i>';
  if (g.status === 'blocked' || g.status === 'refused') {
    return '⛔ <b>ለዚህ ኮምፒውተር ነጻ ደቂቃዎች አልተሰጡም።</b>\n<i>Free minutes are not available for this computer.</i>';
  }
  if (left <= 0) return '🎬 <b>ነጻ ደቂቃዎችዎን ተጠቅመዋል።</b>\n<i>You have used your free minutes.</i>';
  if (trialExpired(g)) return '⌛ <b>የነጻ ሙከራ ጊዜዎ አብቅቷል።</b>\n<i>Your free trial time has ended.</i>';
  return `🎁 <b>ቀሪ ነጻ ደቂቃዎች፦ ${fmtMin(left)}</b>\n<i>Free minutes left: ${fmtMin(left)} — go back to the program and make your captions.</i>`;
}

// 10 hours of video in one free week: nobody has come close; a real person
// who does is worth talking to.
const WEEK_LIMIT_TEXT = '👏 <b>በዚህ ሳምንት 10 ሰዓት ቪዲዮ ሰርተዋል!</b> የነጻው ሳምንት ገደብ ይህ ነው። ለመቀጠል ይግዙ ወይም ይጻፉልን።\n' +
  '<i>You captioned 10 hours of video this week! That is the limit of the free week. Buy to continue, or write to us.</i>';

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
    if (terms.week) {
      await DB.prepare(
        'INSERT INTO trial_grants (machine_id, uid, name, hf, seconds_total, status, expires_at, plan) ' +
        "VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? = 'active' THEN datetime('now', ?) ELSE NULL END, 'week')"
      ).bind(mid, String(uid), String(who || '').slice(0, 64), req.hf || null, WEEK_SECONDS, why ? 'pending' : 'active',
        why ? 'pending' : 'active', '+' + WEEK_WAIT_DAYS + ' days').run();
    } else await DB.prepare(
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
  if (isWeek(made)) { await sendText(chatId, weekReadyText()); return; }
  await sendText(chatId, trialReadyText(terms.minutes, made && made.expires_at ? eatDay(made.expires_at) : ''));
}

// 1.77: the computer had its first minutes without Telegram; START links the
// account and brings the total to the full free minutes (a fresh week).
async function upgradeStarterGrant(uid, chatId, g, who, terms) {
  if (g.status === 'blocked' || g.status === 'refused') { await sendText(chatId, trialStatusText(g)); return; }
  const byUser = await DB.prepare('SELECT machine_id FROM trial_grants WHERE uid = ?').bind(String(uid)).first();
  if (byUser) {
    if (isWeek(g) && !trialExpired(g)) {      // the week on this computer goes on; only the link is refused
      await sendText(chatId, '👤 <b>ይህ ቴሌግራም ከሌላ ኮምፒውተር ጋር ተገናኝቷል</b> — የዚህ ኮምፒውተር ነጻ ቀናት ግን ይቀጥላሉ።\n' +
        '<i>This Telegram is connected to another computer. The free days on this computer continue.</i>');
      return;
    }
    await sendText(chatId,
      '👤 <b>ይህ የቴሌግራም መለያ ነጻ ደቂቃዎቹን አስቀድሞ ተቀብሏል</b> (በሌላ ኮምፒውተር)።\n' +
      '<i>This Telegram account already had its free minutes (on another computer).</i>', trialBuyKb());
    return;
  }
  // The week: START only connects Telegram, the dates stay. Minutes from
  // before the switch: START gives the full week (it always gave the rest).
  if (isWeek(g) || terms.week) {
    try {
      if (isWeek(g)) {
        await DB.prepare("UPDATE trial_grants SET uid = ?, name = ?, updated_at = datetime('now') WHERE machine_id = ? AND uid = ?")
          .bind(String(uid), String(who || '').slice(0, 64), g.machine_id, g.uid).run();
      } else {
        await DB.prepare("UPDATE trial_grants SET uid = ?, name = ? WHERE machine_id = ? AND uid = ?")
          .bind(String(uid), String(who || '').slice(0, 64), g.machine_id, g.uid).run();
        await openWeek(g.machine_id, WEEK_WAIT_DAYS, false);
      }
    } catch (e) { await sendText(chatId, TRIAL_COMPUTER_USED, trialBuyKb()); return; }
    try { await addFunnel(String(uid), 'trial_grant'); } catch (e) {}
    const w = await trialGrant(g.machine_id);
    await sendText(chatId, isWeek(g) && w && (w.week_start || trialExpired(w))
      ? '✅ <b>ቴሌግራም ተገናኝቷል።</b> ጥያቄ ካለዎት እዚሁ ይጻፉ።\n<i>Telegram is connected. Questions? Write to us here.</i>\n\n' + trialStatusText(w)
      : weekReadyText());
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

// Turn a grant into a full week that has not started yet. `gift`: the Genna
// gift, once per computer (gift_at) and never on top of a week.
async function openWeek(mid, waitDays, gift) {
  const r = await DB.prepare(
    "UPDATE trial_grants SET plan = 'week', week_start = NULL, week_step = 0, seconds_total = seconds_used + ?, refunds = 0, nudged = 0, " +
    "expiry_nudged = 2, expires_at = datetime('now', ?), updated_at = datetime('now')" + (gift ? ", gift_at = datetime('now')" : '') +
    " WHERE machine_id = ? AND status = 'active' AND plan <> 'week' AND gift_at IS NULL"
  ).bind(WEEK_SECONDS, '+' + waitDays + ' days', mid).run();
  return !!(r && r.meta && r.meta.changes > 0);
}
// ── 🎄 The Genna gift: 7 full days for people who tried it before ───────────
// While the full week is on, it replaces the Genna gift box on the box's own
// dates (/genna). One gift per computer. The program is asked to update first
// when it is old, but the gift works in the old one too.
async function giftWindow() {
  const s = await getSettings();
  const t = gennaTerms(s);
  return { on: t.gift && s.trial_enabled !== '0', open: t.gift && s.trial_enabled !== '0' && t.inside, start: t.start, end: t.end };
}
async function programIsCurrent(mid) {
  try {
    const b = JSON.parse((await kvGet('beacon:' + mid)) || 'null');
    const rel = await latestRelease();
    return !!(b && b.v && rel && rel.version && verAtLeast(b.v, rel.version));
  } catch (e) { return false; }
}
async function openGennaGift(uid, chatId) {
  const w = await giftWindow();
  const g = await DB.prepare('SELECT * FROM trial_grants WHERE uid = ?').bind(String(uid)).first();
  const lic = g ? await DB.prepare('SELECT revoked FROM customers WHERE machine_id = ?').bind(g.machine_id).first() : null;
  if ((lic && !lic.revoked) || (await isBuyer(uid))) {
    await sendText(chatId, '🔑 <b>እርስዎ ፈቃድ አለዎት</b> — ሁሉም ክፍት ነው። መልካም ገና! 🎄\n<i>You already have a license: everything is open. Merry Genna!</i>');
    return;
  }
  if (g && (isWeek(g) || g.gift_at || g.status !== 'active')) {
    const over = g.status === 'active' && (trialExpired(g) || g.seconds_used >= g.seconds_total);
    await sendText(chatId, trialStatusText(g), over ? trialBuyKb() : null);
    return;
  }
  if (!w.open) {
    await sendText(chatId, '🎄 <b>የገና ስጦታው አሁን ክፍት አይደለም።</b>\n<i>The Genna gift is not open now.</i>', [[INSTALL_BTN], [SUPPORT_BTN]]);
    return;
  }
  if (!g) {
    await addFunnel(String(uid), 'genna_gift_new');
    await sendText(chatId,
      `🎁 <b>ስጦታዎ፦ ${WEEK_DAYS} ቀን በነጻ፣ ሁሉም ክፍት!</b>\n<i>Your gift: ${WEEK_DAYS} days free, everything open!</i>\n\n` +
      '<b>①</b> በኮምፒውተርዎ ላይ ፕሮግራሙን ያውርዱና ይጫኑ · <i>download and install it on your computer</i>\n' +
      '<b>②</b> አንድ ሙሉ ቪዲዮ ያስገቡ፣ «ካፕሽን ፍጠር» ን ይጫኑ · <i>add one full video, press Make captions</i>\n\n' +
      'ኮድ አያስፈልግም። ቀናቱ የሚጀምሩት ከመጀመሪያው ካፕሽን ነው።\n<i>No code needed. The days start with your first caption.</i>',
      [[INSTALL_BTN], [SUPPORT_BTN]]);
    return;
  }
  if (!(await openWeek(g.machine_id, GIFT_WAIT_DAYS, true))) { await sendText(chatId, trialStatusText((await trialGrant(g.machine_id)) || g)); return; }
  await addFunnel(String(uid), 'genna_gift_open');
  log('info', 'genna_gift_open', { uid: String(uid), mid: g.machine_id });
  const now = await programIsCurrent(g.machine_id);
  const made = await trialGrant(g.machine_id);
  await sendText(chatId,
    `🎁 <b>ስጦታዎ ተከፍቷል፦ ${WEEK_DAYS} ቀን በነጻ፣ ሁሉም ክፍት!</b>\n<i>Your gift is open: ${WEEK_DAYS} days free, everything open!</i>\n\n` +
    (now ? '' : '<b>①</b> መጀመሪያ ያዘምኑ፦ ፕሮግራሙን ይክፈቱና <b>Update</b> ን ይጫኑ (ካልታየ ከታች ያውርዱት)።\n' +
      '<i>Update first: open the program and press Update (if you do not see it, download it below).</i>\n<b>②</b> ') +
    howToWork + '\n\n' +
    `📅 ቀናቱ የሚጀምሩት ከመጀመሪያው ካፕሽን ነው፤ እስከ <b>${eatDay(made.expires_at)}</b> ይጀምሩ።\n` +
    `<i>The days start with your first caption. Start by ${eatDay(made.expires_at)}.</i>`,
    now ? [[SUPPORT_BTN]] : [[INSTALL_BTN], [SUPPORT_BTN]]);
}
const GIFT_KB = () => [[{ text: '🎁 ስጦታዬን ክፈት · Open my gift', callback_data: 'gift:open' }]];
const GIFT_TEXT = '🎄 <b>መልካም ገና! ስጦታ አለዎት።</b>\n' +
  `<b>${WEEK_DAYS} ቀን ሙሉ ፕሮግራሙ በነጻ።</b>\n\n` +
  'አሁን እየሰሩት ያለውን አንድ ቪዲዮ ብቻ ይሞክሩ። ካፕሽኑን እኛ እንጽፋለን።\n\n' +
  `<i>Merry Genna! You have a gift: the full program, free for ${WEEK_DAYS} days. Try just the one video you are working on now. We write the captions.</i>`;
// Who gets it: everyone the bot knows who has no license, no order waiting or
// paid, no full week yet, and did not get this message already.
function giftAudienceSql() {
  const admins = adminUids();
  return {
    sql: "SELECT DISTINCT uid FROM (SELECT uid FROM funnel UNION SELECT uid FROM trial_grants UNION SELECT uid FROM orders) WHERE uid <> '' AND uid NOT LIKE 'pc:%'" +
      (admins.length ? ` AND uid NOT IN (${admins.map(() => '?').join(',')})` : '') +
      " AND uid NOT IN (SELECT uid FROM customers WHERE uid IS NOT NULL)" +
      " AND uid NOT IN (SELECT uid FROM orders WHERE uid IS NOT NULL AND status IN ('approved', 'pending'))" +
      " AND uid NOT IN (SELECT uid FROM trial_grants WHERE plan = 'week' OR gift_at IS NOT NULL OR status <> 'active'" +
      ' OR lower(machine_id) IN (SELECT lower(machine_id) FROM customers WHERE revoked = 0))' +
      " AND uid NOT IN (SELECT q.uid FROM broadcast_queue q JOIN broadcasts b ON b.id = q.broadcast_id WHERE b.kind = 'genna')",
    args: admins,
  };
}
// Owner: the preview (the real message) and the Send button. Nothing goes out before it.
async function draftGiftBroadcast(chatId) {
  const w = await giftWindow();
  if (!w.open) {
    await sendText(chatId, '🎄 The gift is not open: ' + (w.on ? `it opens on <b>${w.start}</b>.` : 'turn on <b>7 full days</b> in 🎁 Trial users, and the Genna gift in /genna.'));
    return;
  }
  const aud = giftAudienceSql();
  const c = await DB.prepare(`SELECT COUNT(*) AS n FROM (${aud.sql})`).bind(...aud.args).first();
  if (!c || !c.n) { await sendText(chatId, '🎄 No one left to send the gift to.'); return; }
  const ins = await DB.prepare("INSERT INTO broadcasts (admin_chat, text, status, kind) VALUES (?, ?, 'draft', 'genna')")
    .bind(String(chatId), GIFT_TEXT).run();
  const id = ins.meta.last_row_id;
  await sendText(chatId, GIFT_TEXT, GIFT_KB());
  await sendText(chatId,
    `🎄 <b>Preview above.</b> It goes to <b>${c.n}</b> people: no license, no order waiting, not on the full week.\n` +
    '<i>Nothing has been sent yet. Each person gets it once.</i>',
    [[{ text: `✅ Send to ${c.n}`, callback_data: `admin:bcast-send:${id}:genna` }], [{ text: '✖ Cancel', callback_data: `admin:bcast-cancel:${id}` }]]);
}
// Cron (6-hourly): at most three messages in a free week, by day.
async function remindWeeks() {
  try {
    const eatHour = new Date(Date.now() + 3 * 3600 * 1000).getUTCHours();
    if (eatHour < 8 || eatHour >= 21) return;
    const { results } = await DB.prepare(
      "SELECT g.*, (SELECT MAX(created_at) FROM trial_runs r WHERE r.machine_id = g.machine_id AND r.seconds > 0) AS last_run FROM trial_grants g " +
      "WHERE g.plan = 'week' AND g.status = 'active' AND g.week_step < 3 AND g.uid NOT LIKE 'pc:%' " +
      'AND lower(g.machine_id) NOT IN (SELECT lower(machine_id) FROM customers WHERE revoked = 0) AND (' +
      "(g.week_start IS NULL AND g.gift_at <= datetime('now', '-2 days') AND g.week_step = 0 AND g.expires_at > datetime('now')) " +
      "OR (g.week_start <= datetime('now', '-2 days') AND g.week_step = 0 AND g.expires_at > datetime('now', '+30 hours')) " +
      "OR (g.week_start IS NOT NULL AND g.week_step < 2 AND g.expires_at > datetime('now') AND g.expires_at <= datetime('now', '+30 hours')) " +
      "OR (g.week_start IS NOT NULL AND g.expires_at <= datetime('now') AND g.expires_at > datetime('now', '-4 days'))) " +
      'ORDER BY g.expires_at LIMIT 40').all();
    let sent = 0;
    for (const g of results || []) {
      if (sent >= 15) break;
      if (isAdmin(g.uid)) continue;
      const ended = trialExpired(g);
      const lastDay30 = !ended && !!g.week_start && Date.parse(g.expires_at.replace(' ', 'T') + 'Z') - Date.now() <= 30 * 3600 * 1000;
      const step = ended ? 3 : lastDay30 ? 2 : 1;
      // still working with it: leave them alone
      if (step === 1 && g.week_start && g.last_run && Date.parse(g.last_run.replace(' ', 'T') + 'Z') > Date.now() - 40 * 3600 * 1000) continue;
      const done = await DB.prepare('UPDATE trial_grants SET week_step = ? WHERE machine_id = ? AND week_step < ?').bind(step, g.machine_id, step).run();
      if (!done || !done.meta || done.meta.changes < 1) continue;
      sent++;
      const n = await weekVideos(g);
      const did = n > 1 ? [`በእነዚህ ቀናት <b>${n} ቪዲዮዎች</b> ላይ ካፕሽን ሰርተዋል።\n`, `You captioned <b>${n} videos</b> in these days. `] : ['', ''];
      if (step === 1 && !g.week_start) {
        await sendText(g.uid, `🎁 <b>ስጦታዎ ይጠብቅዎታል</b> — ${WEEK_DAYS} ቀን በነጻ፣ ሁሉም ክፍት።\n<i>Your gift is waiting: ${WEEK_DAYS} days free, everything open.</i>\n\n` +
          howToWork + `\n\n📅 እስከ <b>${eatDay(g.expires_at)}</b> ይጀምሩ · <i>start by ${eatDay(g.expires_at)}</i>`, [[INSTALL_BTN], [SUPPORT_BTN]]);
      } else if (step === 1) {
        await sendText(g.uid, '👋 <b>የሆነ ነገር ከበደዎት?</b> ይጻፉልን፤ ቀጣዩን ቪዲዮ አብረን እንጨርሳለን።\n' +
          '<i>Did something stop you? Write to us and we will finish your next video together.</i>\n\n' +
          `📅 እስከ <b>${eatDay(g.expires_at)}</b> ድረስ ሁሉም ክፍት ነው · <i>everything is open until ${eatDay(g.expires_at)}</i>`, [[SUPPORT_BTN]]);
      } else if (step === 2) {
        await sendText(g.uid, `⏳ <b>ነጻው ጊዜዎ ${eatDay(g.expires_at)} ያበቃል።</b>\n${did[0]}` +
          `ሳይቋረጥ ለመቀጠል፦ 1 ወር ETB ${money(PLANS.m1.etb)}።\n\n` +
          `<i>Your free days end on ${eatDay(g.expires_at)}. ${did[1]}To keep going without a break: 1 month ETB ${money(PLANS.m1.etb)}.</i>`, trialBuyKb());
      } else {
        await sendText(g.uid, `🎬 <b>ነጻ ቀናትዎ አብቅተዋል።</b>\n${did[0]}ለመቀጠል፦ 1 ወር ETB ${money(PLANS.m1.etb)}።\n\n` +
          `<i>Your free days have ended. ${did[1]}Keep going: 1 month ETB ${money(PLANS.m1.etb)}.</i>`, trialBuyKb());
      }
    }
    if (sent) log('info', 'week_reminders', { sent });
  } catch (e) { log('warn', 'week_reminders_failed', { err: String((e && e.message) || e) }); }
}

// The free minutes ran out: one friendly message with the Buy button.
async function nudgeTrialDone(mid) {
  const g = await trialGrant(mid);
  if (!g || g.nudged) return;
  const r = await DB.prepare('UPDATE trial_grants SET nudged = 1 WHERE machine_id = ? AND nudged = 0').bind(mid).run();
  if (!r || !r.meta || r.meta.changes < 1) return;
  if (isWeek(g)) { if (!isPcUid(g.uid)) await sendText(g.uid, WEEK_LIMIT_TEXT, trialBuyKb()); return; }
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
      if (isWeek(await trialGrant(g.machine_id))) {      // a full week has its own messages (remindWeeks)
        await DB.prepare('UPDATE trial_grants SET expiry_nudged = 2 WHERE machine_id = ?').bind(g.machine_id).run();
        continue;
      }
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
      const week = isWeek(await trialGrant(g.machine_id));
      const left = fmtMin(g.seconds_total);
      await sendText(g.uid,
        '🤔 <b>ካፕሽን ገና አልሰሩም?</b> ' + (week ? `${WEEK_DAYS} ነጻ ቀናትዎ ይጠብቁዎታል።\n\n` : `${left} ነጻ ደቂቃዎችዎ ይጠብቁዎታል።\n\n`) +
        'ብዙ ሰው የሚቆመው እዚህ ነው፦\n' +
        '1️⃣ <b>Premiere / After Effects</b>፦ Window → Extensions → Amharic Captions\n' +
        '     <b>CapCut / DaVinci</b>፦ ዴስክቶፕ ላይ «Amharic Captions Studio»\n' +
        '2️⃣ ቪዲዮውን ይምረጡ፣ <b>«ካፕሽን ፍጠር»</b> ን ይጫኑ\n' +
        '3️⃣ የመጀመሪያው ጊዜ የአማርኛ ሞዴሉ አንድ ጊዜ ሊወርድ ይችላል — ኢንተርኔት ይክፈቱ፣ ትንሽ ይጠብቁ\n\n' +
        'አሁንም ካልሰራ ይጻፉልን — እንረዳዎታለን። 🙏\n\n' +
        `<i>No captions yet? Your ${week ? WEEK_DAYS + ' free days' : left + ' free minutes'} are waiting. Open the panel (Premiere: Window → Extensions; CapCut / DaVinci: “Amharic Captions Studio” on your desktop), pick the video, press Generate. The first time, the Amharic model may download once — keep the internet on. Still stuck? Message us and we will help.</i>`,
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
        '<i>Renew to keep going — 1 month, 3 months or 1 year (the lowest price per month).</i>' +
        (ended ? '' : `\n\n🎁 ከማብቃቱ በፊት ካደሱ <b>+${EARLY_BONUS_DAYS} ነጻ ቀን</b> ያገኛሉ።\n<i>Renew before it ends and get ${EARLY_BONUS_DAYS} free days.</i>`),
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
    (terms.week ? `🎁 <b>Free trial — ${WEEK_DAYS} full days</b> · ${terms.on ? '🟢 ON' : '⚪ OFF'}\n<i>Everything open; the days start with the first caption (limit ${WEEK_SECONDS / 3600} hours of video).</i>\n\n`
      : `🎁 <b>Free trial — ${terms.minutes} free minutes via Telegram</b> · ${terms.on ? '🟢 ON' : '⚪ OFF'}\n`) +
    (terms.week ? '' : terms.starter ? `<i>The first ${terms.starter} of them on the computer itself, before Telegram (🖥).</i>\n\n` : '\n') +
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
  kb.push([{ text: terms.week ? '↩ Go back to free minutes' : `🎁 Switch to ${WEEK_DAYS} full days`, callback_data: 'admin:tweekq' }]);
  if (!terms.week) kb.push([
    { text: '− 5 min', callback_data: 'admin:tmin:-5' },
    { text: `${terms.minutes} min`, callback_data: 'admin:trials' },
    { text: '+ 5 min', callback_data: 'admin:tmin:5' },
  ]);
  if (!terms.week) kb.push([
    { text: '− 1', callback_data: 'admin:tstart:-1' },
    { text: terms.starter ? `🖥 first ${terms.starter} min without Telegram` : '🖥 without Telegram: off', callback_data: 'admin:trials' },
    { text: '+ 1', callback_data: 'admin:tstart:1' },
  ]);
  // 1.94.3: how long the free minutes last (8 people a week came back after
  // their week had ended — the minutes are limited anyway)
  if (!terms.week) kb.push([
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
  if (act === 'tweekq') {
    const on = trialTerms(await getSettings()).week;
    await answerCb(cbId, '');
    await editText(chatId, messageId, on
      ? '↩ <b>Go back to free minutes?</b>\n\nNew computers get minutes again. People already on their 7 days keep them.'
      : `🎁 <b>Switch to ${WEEK_DAYS} full days?</b>\n\nNew computers get ${WEEK_DAYS} days with everything open, from their first caption. The bot texts change by themselves. The Genna gift box becomes the ${WEEK_DAYS}-day gift.\n\n<i>Do it after the new program version and the website are out. You can switch back any time.</i>`,
      [[{ text: '✅ Yes', callback_data: 'admin:tweek:' + (on ? '0' : '1') }, { text: '✖ No', callback_data: 'admin:trials' }]]);
    return;
  }
  if (act === 'tweek') {
    const on = arg === '1';
    if (on) {
      try { await DB.prepare('SELECT plan, week_start, week_step, gift_at FROM trial_grants LIMIT 1').first(); await DB.prepare('SELECT kind FROM broadcasts LIMIT 1').first(); }
      catch (e) { await answerCb(cbId, 'Run the migration first (0033)'); await sendText(chatId, '⚠️ Not switched: run <code>npm run migrate</code> (0033) first, then deploy.'); return; }
    }
    await setSetting('trial_week', on ? '1' : '0');
    await audit(fromUid, 'trial_week', on ? 'on' : 'off');
    await answerCb(cbId, on ? `${WEEK_DAYS} full days: ON` : 'Free minutes again');
    await adminTrials(chatId, messageId, 0);
    return;
  }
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
        '+' + (isWeek(g) ? WEEK_WAIT_DAYS : terms.days) + ' days', mid);
      const ok = await trialGrant(mid);
      await sendText(g.uid, isWeek(g) ? weekReadyText() : trialReadyText(Math.round(g.seconds_total / 60), ok && ok.expires_at ? eatDay(ok.expires_at) : ''));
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
  } else if (act === 'tgadd' && (isWeek(g) || terms.week)) {
    // + a fresh full week: from their next caption
    await upd("UPDATE trial_grants SET plan = 'week', week_start = NULL, week_step = 0, seconds_total = seconds_used + ?, refunds = 0, nudged = 0, " +
      "expiry_nudged = 2, expires_at = datetime('now', ?), updated_at = datetime('now') WHERE machine_id = ?", WEEK_SECONDS, '+' + GIFT_WAIT_DAYS + ' days', mid);
    if (!isPcUid(g.uid)) await sendText(g.uid, weekReadyText());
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
  await answerCb(cbId, act === 'tgadd' ? (isWeek(g) || terms.week ? `+${WEEK_DAYS} days` : `+${terms.minutes} min`) : act === 'tgblk' ? 'Blocked' : 'Unblocked');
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
          : isWeek(g) ? (trialExpired(g) ? '⌛ 7 days ended' : g.week_start ? `🟢 7 full days, ${weekLeftDays(g)} left` : '🎁 7 full days, not started')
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
      { text: isWeek(g) || terms.week ? `➕ ${WEEK_DAYS} days` : `➕ ${terms.minutes} min`, callback_data: 'admin:tgq:tgadd:' + mid },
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
  const q = act === 'tgadd' && (isWeek(g) || terms.week)
    ? `➕ Give <b>${who}</b> ${WEEK_DAYS} new full days?\n\n<i>They start with the next caption. They get a message.</i>`
    : act === 'tgadd'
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
  let earlyBonus = 0;
  if (o.status !== 'approved' && (PLANS[o.plan] || o.plan === MAIN)) {
    // the year after months with what was paid deducted starts today (the
    // deduction already paid for those months); a renewal adds to the end
    const deducted = o.plan === MAIN && !o.referrer_uid && Number(o.amount_etb || PRICE_ETB) < PRICE_ETB;
    // ⏰ renewed while the license still worked (on the day the order was made): + bonus days
    const cur = String((customer && customer.expiry) || '');
    earlyBonus = !deducted && /^\d{8}$/.test(cur) && cur !== '00000000' && cur > eatYmdOf(o.created_at) ? EARLY_BONUS_DAYS : 0;
    expiry = planExpiry((PLANS[o.plan] ? PLANS[o.plan].days : MAIN_DAYS) + earlyBonus, deducted ? null : customer && customer.expiry);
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

  if (earlyBonus && delivered) {
    await sendText(o.uid,
      `🎁 <b>+${earlyBonus} ነጻ ቀን!</b> ፈቃድዎ ከማብቃቱ በፊት ስላደሱ ተጨምሯል።\n<i>+${earlyBonus} free days for renewing before your license ended.</i>\n\n` +
      `📅 አሁን እስከ <b>${lastDay(expiry)}</b> ይሰራል · <i>now works until ${lastDay(expiry)}</i>`);
  }
  const gotDays = rewardNew ? await refGiveDays(o) : null;
  const rewardTo = rewardNew ? await recipientOf(o.referrer_uid) : null;
  if (rewardNew && !rewardTo) {
    for (const adm of adminUids()) {
      await sendText(adm,
        `🤝 Sale #${o.id} credited to <b>${esc(String(o.referrer_uid).slice('partner:'.length))}</b> ` +
        `(${money(o.reward_etb)} ብር) — the partner has not connected yet. Send them the private link: /partners → 📨 Links.`);
    }
  }
  if (gotDays && gotDays.code && rewardTo) {
    let fn = '';
    try { const fr = await DB.prepare('SELECT friend_name FROM referrals WHERE friend_uid = ?').bind(String(o.uid)).first(); fn = (fr && fr.friend_name) || ''; } catch (e) { /* 0032 */ }
    await sendText(rewardTo,
      `🎉 <b>${fn ? esc(fn) : 'ጓደኛዎ'} በሊንክዎ ገዛ!</b>\n<i>${fn ? esc(fn) : 'Your friend'} bought with your link!</i>\n\n` +
      `🎁 ሽልማትዎ፦ ለሌላ ሰው የሚሰጡት <b>${gotDays.days} ቀን</b> ነጻ ስጦታ።\n<i>Your reward: ${gotDays.days} free days to give to someone.</i>\n\n` +
      `<code>${gotDays.code}</code>\n\n` +
      `ይህን ኮድ ለጓደኛዎ ይስጡ፤ በፕሮግራሙ «የፈቃድ ቁልፍ» ላይ ጽፈው «አግብር»ን ይጫናሉ።\n` +
      `<i>Give this code to a friend: they type it into the program (License key → Activate) and get ${gotDays.days} days.</i>`,
      [[{ text: '🎁 ተጨማሪ ይጋብዙ · Invite more', web_app: { url: APP_URL + '#invite' } }]]);
  }
  if (gotDays && !gotDays.code && rewardTo) {
    let fn = '';
    try { const fr = await DB.prepare('SELECT friend_name FROM referrals WHERE friend_uid = ?').bind(String(o.uid)).first(); fn = (fr && fr.friend_name) || ''; } catch (e) { /* 0032 */ }
    await sendText(rewardTo,
      `🎉 <b>${fn ? esc(fn) : 'ጓደኛዎ'} በሊንክዎ ገዛ!</b>\n<i>${fn ? esc(fn) : 'Your friend'} bought with your link!</i>\n\n` +
      `🎁 <b>${gotDays.days} ነጻ ቀን</b> ተጨመረልዎ።\n<i>You got ${gotDays.days} free days.</i>\n\n` +
      `📅 ፈቃድዎ እስከ <b>${lastDay(gotDays.expiry)}</b> ይሰራል።\n<i>Your license now works until ${lastDay(gotDays.expiry)}.</i>\n\n` +
      `✅ ምንም ማድረግ የለብዎትም፤ ፕሮግራሙ በራሱ ይቀበለዋል።\n<i>Nothing to do: the program updates by itself.</i>`,
      [[{ text: '🎁 ተጨማሪ ይጋብዙ · Invite more', web_app: { url: APP_URL + '#invite' } }]]);
  }
  if (rewardNew && rewardTo && !gotDays) {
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
        `🎁 <b>ጓደኛ ይጋብዙ፣ ነጻ ቀን ያግኙ!</b>\n<i>Invite a friend, get free days!</i>\n\n` +
        `ጓደኛዎ በሊንክዎ ሲገዛ${t.discount > 0 ? ` <b>${money(t.discount)} ብር</b> ይቀንስለታል፤ እርስዎ ደግሞ` : ''} <b>${REF_DAYS.y1} ነጻ ቀን</b> ያገኛሉ።\n` +
        `<i>When a friend buys with your link${t.discount > 0 ? `, they save ${money(t.discount)} ETB and` : ','} you get ${REF_DAYS.y1} free days.</i>`,
        [[{ text: '🎁 ጓደኛ ይጋብዙ · Invite friends', web_app: { url: APP_URL + '#invite' } }]]);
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
  if (data === 'gift:open') {      // 🎄 the Genna gift: 7 full days
    if (!isPrivateChat(chatId, fromUid)) { await answerCb(cbId, '🔒 በግል ቻት ይቀጥሉ · Continue in a private chat'); return; }
    await answerCb(cbId, '');
    await openGennaGift(fromUid, chatId);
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
    if (action === 'sup' && /^\d{3,15}$/.test(parts[2] || '')) {
      await kvPut('supto:' + fromUid, parts[2], 900);
      await answerCb(cbId, '');
      await sendText(chatId, '✍️ Type your answer now: it goes to the customer (or /cancel).');
      return;
    }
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
    else if (['tgok', 'tgno', 'tgblk', 'tgunb', 'tgadd', 'tmin', 'tstart', 'tdays', 'ttoggle', 'tweekq', 'tweek'].includes(action)) {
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
      if (a === 'send') await draftGiftBroadcast(chatId);
      else if (a === 'post') await draftGroupPost(chatId, gennaPostDraft(await getSettings()));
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
// 2026-12-23 Windows first: GitHub's Apple Silicon Macs did not start for a
// day and every release waited on them. A release can now be published with
// the Windows files first and the Mac files added to it later. Until they are
// there, a Mac is answered with the newest version that HAS its files (kept in
// 'latest:mac', no expiry): its update package, its download links - never a
// "new version" it cannot install. Windows always gets the newest.
const MAC_TARGETS = ['mac-arm64', 'mac-x64'];
const hasMacFiles = (update) => !!update && MAC_TARGETS.every((t) => update[t] && typeof update[t] === 'object');
const verNum = (v) => String(v || '').split('.').map(Number);
function verNewer(a, b) {
  const x = verNum(a), y = verNum(b);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
async function withMacFallback(out) {
  const pick = (o) => ({ version: o.version, update: Object.fromEntries(MAC_TARGETS.map((t) => [t, o.update[t]])) });
  if (hasMacFiles(out.update)) {
    await kvPut('latest:mac', JSON.stringify(pick(out)));
    delete out.mac;
    return out;
  }
  let mac = null;
  try { mac = JSON.parse((await kvGet('latest:mac')) || 'null'); } catch (e) {}
  // 1.95.86: a newer version may have shipped (Windows first) before the Mac
  // files of the one before it were added - look down the recent releases for
  // the newest one that has them now (once an hour at most: this answer is cached)
  if (out.update) try {               // a release with Windows files only, not one with none
    const found = await newestMacRelease(out.version, mac && mac.version);
    if (found) { mac = found; await kvPut('latest:mac', JSON.stringify(mac)); }
  } catch (e) { log('warn', 'mac_release_lookup_failed', { err: String((e && e.message) || e) }); }
  if (!mac) {                       // the first answer after this change: the last good one may have them
    try {
      const last = JSON.parse((await kvGet('latest:last')) || 'null');
      if (last && hasMacFiles(last.update)) { mac = pick(last); await kvPut('latest:mac', JSON.stringify(mac)); }
    } catch (e) {}
  }
  if (mac && hasMacFiles(mac.update) && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(String(mac.version)) && verNewer(out.version, mac.version)) out.mac = mac;
  else delete out.mac;
  return out;
}
async function newestMacRelease(newest, known) {
  const res = await fetch(RELEASES_API.replace(/\/latest$/, '?per_page=10'), {
    headers: { 'User-Agent': 'amharic-captions-worker', Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) return null;
  const list = await res.json();
  if (!Array.isArray(list)) return null;
  const cands = list
    .filter((r) => r && !r.draft && !r.prerelease)
    .map((r) => ({ r, v: String(r.tag_name || '').replace(/^v/, '') }))
    .filter((c) => /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(c.v) && verNewer(newest, c.v) && (!known || verNewer(c.v, known)))
    .sort((a, b) => (verNewer(a.v, b.v) ? -1 : 1));
  for (const c of cands) {
    const names = new Set((c.r.assets || []).map((a) => a && a.name));
    if (!MAC_TARGETS.every((t) => names.has('amharic-captions-update-' + t + '.zip'))) continue;
    const update = await releaseUpdates(c.r, c.v);
    if (hasMacFiles(update)) return { version: c.v, update: Object.fromEntries(MAC_TARGETS.map((t) => [t, update[t]])) };
  }
  return null;
}
// What one computer is told: a Mac (its panel says so in the User-Agent) gets
// the Mac version while the newest release has no Mac files yet.
function isMacClient(request) {
  return /Macintosh|Mac OS X/i.test(String(request.headers.get('User-Agent') || ''));
}
function latestFor(out, request) {
  if (!out) return out;
  const r = { version: out.version, url: out.url };
  if (out.mac && isMacClient(request)) {
    r.version = out.mac.version;
    r.update = out.mac.update;
  } else if (out.update) r.update = out.update;
  return r;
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
  if (out) out = await withMacFallback(out);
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
  const free = t.on ? (t.week ? `🎁 ${freeAm(t)}\n` : `🎁 ${t.minutes} ደቂቃ በነጻ ይሞክሩ\n`) : '';
  const description =
    '🎬 አማርኛ ካፕሽን ፕሮ — የአማርኛ ካፕሽን በደቂቃዎች\n\n' +
    'ንግግሩ በራሱ ወደ አማርኛ ጽሑፍ ይቀየራል።\n' +
    '✅ Premiere Pro · After Effects · CapCut · DaVinci Resolve\n' +
    '✅ ያለ ኢንተርኔት ይሠራል\n' + free +
    '🎵 TikTok: @amhariccaptions\n' +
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
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://telegram.org; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https://amhariccaption.com data:; media-src 'self' https://amhariccaption.com; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org",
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
    if (request.method === 'POST' && /^\/api\/app\/(me|act|genna|quote|pay|order|keys|claim|support|thread)$/.test(url.pathname)) {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'bad json' }, 400); }
      const user = await appUser(body && body.initData);
      if (url.pathname === '/api/app/me') {
        if (await rlHit('rl:appme:' + clientIp(), 60, 60)) return json({ ok: false, error: 'throttled' }, 429);
        const info = await appInfo(user);
        if (user && info.me) {
          try { info.me.invite = await appInvite(user); } catch (e) { info.me.invite = null; }
          try { info.invited = info.me.invite ? null : await appInvitedBy(user, body && body.ref); } catch (e) { info.invited = null; }
        }
        return json(info);
      }
      if (!user) return json({ ok: false, error: 'auth' }, 401);
      if (url.pathname === '/api/app/order' || url.pathname === '/api/app/keys') {
        if (await rlHit('rl:appread:' + user.id, 40, 60)) return json({ ok: false, error: 'throttled' }, 429);
        return json(url.pathname === '/api/app/keys' ? await appKeys(user.id) : { ok: true, order: await appOrder(user.id) });
      }
      if (url.pathname === '/api/app/quote') {
        if (await rlHit('rl:appquote:' + user.id, 20, 60)) return json({ ok: false, error: 'throttled' }, 429);
        return json(await appQuote(user, String((body && body.plan) || ''), !!(body && body.gift), !!(body && body.other)));
      }
      if (url.pathname === '/api/app/pay') {
        if (await rlHit('rl:apppay:' + user.id, 5, 600)) return json({ ok: false, error: 'throttled' }, 429);
        return json(await appPay(user, body || {}));
      }
      if (url.pathname === '/api/app/support') {
        if (await rlHit('rl:appsup:' + user.id, 15, 600)) return json({ ok: false, error: 'throttled' }, 429);
        return json(await appSupport(user, body || {}));
      }
      if (url.pathname === '/api/app/thread') {
        if (await rlHit('rl:appthr:' + user.id, 60, 60)) return json({ ok: false, error: 'throttled' }, 429);
        try { return json({ ok: true, msgs: await supportThread(user.id) }); } catch (e) { return json({ ok: true, msgs: [] }); }
      }
      if (url.pathname === '/api/app/claim') {
        if (await rlHit('rl:appclaim:' + user.id, 8, 600)) return json({ ok: false, error: 'throttled' }, 429);
        return json(await appClaim(user, String((body && body.key) || '').slice(0, 80)));
      }
      if (url.pathname === '/api/app/genna') {
        if (await rlHit('rl:genna:' + user.id, 5, 60)) return json({ ok: false, error: 'throttled' }, 429);
        return json(await gennaOpen(user, clientIp()));
      }
      if (await rlHit('rl:appact:' + user.id, 8, 60)) return json({ ok: false, error: 'throttled' }, 429);
      const done = await appAct(user, String((body && body.act) || ''), String((body && body.plan) || ''), String((body && body.t) || ''));
      if (done === 'nochat') return json({ ok: false, error: 'nochat' });
      return json({ ok: done }, done ? 200 : 400);
    }
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    // GET/HEAD /v/<name>.mp4 — a guide video for the Mini App
    if ((request.method === 'GET' || request.method === 'HEAD') && /^\/v\/[a-z]{3,12}\.mp4$/.test(url.pathname)) {
      const name = url.pathname.slice(3, -4);
      if (!GUIDE_VIDEOS.some(([k]) => k === name)) return new Response('not found', { status: 404 });
      if (await rlHit('rl:ip:' + clientIp() + ':v', 600, 3600)) return new Response('too many requests', { status: 429 });
      return serveGuideVideo(request, name);
    }
    // GET/HEAD /dl/<file> — fast downloads through Cloudflare (1.80.1)
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith('/dl/')) {
      let src = dlSource(url.pathname);
      if (!src) return new Response('not found', { status: 404 });
      // Windows first: a Mac file of the newest release that has none yet
      // comes from the newest release that has it
      if (src.latest && /-mac-(?:arm64|x64)/.test(src.name)) {
        const lr = await latestRelease();
        if (lr && lr.mac && lr.mac.version) src = dlSource('/dl/v' + lr.mac.version + '/' + src.name) || src;
      }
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
      const out = latestFor(await latestRelease(), request);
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
      if (state.status !== 'none' && !state.starter && !(state.plan === 'week' && state.linked === false)) return json(state);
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

    // POST /api/trial/gift {mid} → the Genna gift opened in the program (a
    // computer that had free minutes before; Telegram is not needed).
    if (request.method === 'POST' && url.pathname === '/api/trial/gift') {
      let body;
      try { body = await request.json(); } catch { return json({ error: 'bad json' }, 400); }
      const mid = String((body && body.mid) || '').trim().toLowerCase();
      if (!isValidMid(mid)) return json({ error: 'bad mid' }, 400);
      if (await rlHit('rl:ip:' + clientIp() + ':tgift', 30, 3600)) return json({ error: 'throttled' }, 429);
      const st = await trialMinutesState(mid, validHostFp(body && body.hf) ? body.hf : '');
      const opened = st.gift ? await openWeek(mid, GIFT_WAIT_DAYS, true) : false;
      if (opened) {
        const g = await trialGrant(mid);
        try { await addFunnel(String(g.uid), 'genna_gift_open'); } catch (e) {}
        log('info', 'genna_gift_open', { mid, where: 'program' });
      }
      return json(Object.assign(await trialMinutesState(mid), { opened }));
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
      if (!run || run.refunded || !run.seconds || !g || g.refunds >= (isWeek(g) ? WEEK_REFUNDS : TRIAL_REFUNDS)) {
        return json(Object.assign(await trialMinutesState(mid), { refunded: false }));
      }
      const done = await DB.prepare('UPDATE trial_runs SET refunded = 1 WHERE run_id = ? AND refunded = 0').bind(runId).run();
      if (done && done.meta && done.meta.changes >= 1) {
        await DB.prepare(
          "UPDATE trial_grants SET seconds_used = MAX(0, seconds_used - ?), refunds = refunds + 1, updated_at = datetime('now') WHERE machine_id = ?"
        ).bind(run.seconds, mid).run();
        // The very first caption failed: the week has not really started
        // (twice at most, so a stopped job cannot stretch it for ever).
        if (isWeek(g) && g.week_start && g.refunds < TRIAL_REFUNDS && (await weekVideos(g)) === 0) {
          await DB.prepare("UPDATE trial_grants SET week_start = NULL, expires_at = datetime('now', ?) WHERE machine_id = ?")
            .bind('+' + GIFT_WAIT_DAYS + ' days', mid).run();
        }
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
        // the free week starts with its first caption
        const start = isWeek(g) ? `week_start = COALESCE(week_start, datetime('now')), expires_at = CASE WHEN week_start IS NULL THEN datetime('now', '+${WEEK_DAYS} days') ELSE expires_at END, ` : '';
        const credit = await DB.prepare(
          'UPDATE trial_grants SET ' + start + "seconds_used = seconds_used + ?, updated_at = datetime('now') " +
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
      const have = await DB.prepare('SELECT revoked, expiry FROM customers WHERE machine_id=?').bind(mid).first();
      // 2026-12-23: a computer whose license is timed (ended or ending) takes
      // the code as a RENEWAL: the paid days are added on top. Before, a
      // customer who renewed from the phone was told "already has a license".
      const extend = !!(have && !have.revoked && have.expiry && have.expiry !== '00000000');
      if (have && !have.revoked && !extend) return json({ ok: false, reason: 'already_licensed' });
      const gift = await giftOf(ac.order_id);
      let acExpiry = ac.expiry || '00000000';
      if (gift || extend) {
        const go = await DB.prepare('SELECT plan FROM orders WHERE id=?').bind(ac.order_id).first();
        let gp = go && go.plan;
        if (gift && gift.ref) {
          const rw = await DB.prepare('SELECT days FROM referral_rewards WHERE order_id = ?').bind(-ac.order_id).first();
          gp = null; ac._days = (rw && rw.days) || REF_DAYS.y1;
        }
        const early = extend && String(have.expiry) > ymd(todayEatDate()) ? EARLY_BONUS_DAYS : 0;
        acExpiry = gp === 'forever' ? '00000000' : planExpiry((ac._days || (PLANS[gp] ? PLANS[gp].days : MAIN_DAYS)) + (ac._days ? 0 : early), extend ? have.expiry : null);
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
          key=excluded.key, name=excluded.name, expiry=excluded.expiry, status='sold',
          uid=CASE WHEN excluded.uid = '' THEN customers.uid ELSE excluded.uid END, revoked=0`)
        .bind(mid, gift ? (gift.ref ? '🎁 invite gift' : '🎁 gift from @' + ((ord && ord.username) || 'buyer')) : '@' + ((ord && ord.username) || 'buyer'), acExpiry, key, gift ? '' : (ac.uid || '')).run();
      if (gift || extend) await DB.prepare('UPDATE activation_codes SET expiry=? WHERE code=?').bind(acExpiry, code).run();
      if (extend) { try { await DB.prepare('UPDATE customers SET renew_nudged=NULL WHERE machine_id=?').bind(mid).run(); } catch (e) {} }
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
    await remindWeeks();
    await remindReviews();
    await helpStuckUsers();
    await remindGennaBoxes();
    await pruneOld();
    await remindReferralPayouts();
    await sendMonthlyPartnerReports();
  },
};

// 🎄 The Genna banner (1080x1350 JPEG, base64), served at /brand/genna.jpg.
const GENNA_JPG_B64 = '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/CEy00SuS1HW18I+lbScmpe2K9qr38GXlSpuTGk6C58IaXNzKZTCEkP2l5X3zA43hCKZGj6EsZNcWc9333hQ6uUmUzeEJ0fszyfuWDxvCMCXmipyTOg6S38I+lbScmpe2K9qr38KlpUlElrOt34QmWmiVyWo62vhH0raTk1L2xXtVe/gy8qVNyY0nQXPhDS5uZTKYQkh+0vK++YHG8IRTI0fQljJriznu++8KHVykymbwhOj9meT9yweN4RgS80VOSZ0HSW/hH0raTk1L2xXtVe/hUtKkoktZ1u/CN49NMZJRWTWrd1eClY3j00xvHpj3xvHppjePTHvjePTTGSUVk1q3dXgpWN49NMbx6aYySismtW7q8FKxvHppjePTHvjePTTG8emPfG8emmMkorJrVu6vBSsbx6aY3j00xklFZNat3V4KVjePTTG8emPfG8emmN49Me+N49NMZJRWTWrd1eClY3j00xvHppjJKKya1burwUrG8emmN49Me+N49NMbx6Y98bx6aYySismtW7q8FKxvHppjePTTGSUVk1q3dXgpWN49NMbx6Y98bx6aY3j0x743j00xklFZNat3V4KVjePTTG8emmMkorJrVu6vBSsbx6aY3j0x743j00xvHpj3xvHppjJKKya1burwUrG8emmN49NMZJRWTWrd1eClY3j00xvHpj3xvHppjePTHvjePTTGSUVk1q3dXgpWN49NMbx6aYySismtW7q8FKxvHppjePTHvjePTTG8emPfG8emmMkorJrVu6vBSsbx6aY3j00xklFZNat3V4KVjePTTG8emPfG8emmN49Me+N49NMZJRWTWrd1eClY3j00xvHppjJKKya1burwUrG8emmN49Me+N49NMbx6Y98bx6aYySismtW7q8FKxvHppjePTTGSUVk1q3dXgpWN49NMbx6Y98bx6aY3j0x743j00xklFZNat3V4KVjePTTG8emmMkorJrVu6vBSsbx6aY3j0x743j00xvHpj3xvHppjJKKya1burwUrG8emmN49NMZJRWTWrd1eClY3j00xvHpj3xvHppjePTHvjePTTGSUVk1q3dXgpWN49NMbx6aYySismtW7q8FKxvHppjePTHvjePTTG8emPfG8emmMkorJrVu6vBSsbx6aY3j00xklFZNat3V4KVjePTTG8emPfG8emmN49Me+N49NMZJRWTWrd1eClY3j00x9qTXVP5Y+1Jrqn8sfak11T+WPtSa6p/LH2pNdU/lj7Umuqfyx9qTXVP5Y+1JroP5Y+1JroP5Y+1JroP5Y+1JroP5Y+1JroP5Y+1JroP5Y+1JroP5Y+1JroP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+1JroP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05roP5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmuj5Y+05ro+WPtOa6Plj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Umug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Tmug/lj7Umug/lj7Umug/lj7Umug/lj7Umug/lj7Umug/lj7Umug/lj7Umug/lj7Umuqfyx9qTXVP5Y+1Jrqn8sfak11T+WPtSa6p/LH2pNdU/lj7Umuqfyx9qTXVP5YJtZ+97Jpx1u+aSqqkd8Icdl2cnaOhH9aoARZIGc7f/8AaWcxpMaTGkxpP9TpSVBFTSp1QpAUFgHuhr/iWlqUlV4K5sd2w2p1exIiqlMtnYVQVLZtoHGbNr/2EbYbFVuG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SZTN4QnR+zPJ+5YPG8IwJeaKnJM6DpLfwj6VtJyal7Yr2qvfwqWlSUSWs63fhCZaaJXJajra+EfStpOTUvbFe1V7+DLypU3JjSdBc+ENLm5lMphCSH7S8r75gcbwhFMjR9CWMmuLOe777wodXKTKZvCE6P2Z5P3LB43hGBLzRU5JnQdJb+EfStpOTUvbFe1V7+FS0qSiS1nW78I3j00xklFZNat3V4KVjePTTG8emPfG8emmN49Me+N49NMZJRWTWrd1eClY3j00xvHppjJKKya1burwUrG8emmN49Me+N49NMbx6Y98bx6aYySismtW7q8FKxvHppjePTTGSUVk1q3dXgpWN49NMbx6Y98bx6aY3j0x743j00xklFZNat3V4KVjePTTG8emmMkorJrVu6vBSsbx6aY3j0x743j00xvHpj3xvHppjJKKya1burwUrG8emmN49NMZJRWTWrd1eClY3j00xvHpj3xvHppjePTHvjePTTGSUVk1q3dXgpWN49NMbx6aYySismtW7q8FKxvHppjePTHvjePTTG8emPfG8emmMkorJrVu6vBSsbx6aY3j00xklFZNat3V4KVjePTTG8emPfG8emmN49Me+N49NMZJRWTWrd1eClY3j00xvHppjJKKya1burwUrG8emmN49Me+N49NMbx6Y98bx6aYySismtW7q8FKxvHppjePTTGSUVk1q3dXgpWN49NMbx6Y98bx6aY3j0x743j00xklFZNat3V4KVjePTTG8emmMkorJrVu6vBSsbx6aY3j0x743j00xvHpj3xvHppjJKKya1burwUrG8emmN49NMZJRWTWrd1eClY3j00xvHpj3xvHppjePTHvjePTTGSUVk1q3dXgpWN49NMbx6aYySismtW7q8FKxvHppjePTHvjePTTG8emPfG8emmMkorJrVu6vBSsbx6aY3j00xklFZNat3V4KVjePTTG8emPfG8emmN49Me+N49NMZJRWTWrd1eClY3j00xvHppjJKKya1burwUrG8emmN49Me+N49NMbx6Y98bx6aYySismtW7q8FKxvHppjePTTGSUVk1q3dXgpWN49NMbx6Y98bx6aY3j0x743j00xklFZNat3V4KVjePTTG/zXWHujf5rrD3Rv8ANdYe6N/musPdG/zXWHujf5rrD3Rv811h7o3+a6w90b/NdYe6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UCwAAAQAAAxTzzzzzywzcrdiVksC1ssam86/lzbhyQjpFNWAuWnc6qjM+BZ5nhHptV3kwYzzzTDzzwAwwwwwwwhehan0P9A9KTYffeW/v6rzsaETouKTmtbX6zlgxXMy+YqSlWr8L8IwwwwwwwDzzzzzyha4OLEb4SxDgnzad9uNqlfGwz2KD2YFMb9Bf3fU373pjo6F+O6VuTlDzzzzzwzzzzzzzAGOSWYeaIN2dExSZ+mkI7NjaDUnDJ8RNSlEEz07C2XxxyRqb0H4F+ZPTzjzzz3zzzzzwCbtM0I0Ofqy1tYEl/mDlOYsU4YV9OxYqjulNuY33zr2ovAnClgPYliNTzzzzzzzzzzzwtasH0HwlaqF27nmnD3F8RreEEvqDyo3p6LYeuLgb+SONH0cqiugkr0Dzzzzzzzzzzzzypf8D2hf4D6zrh0CsrdiKZxNewi7/bG7z9JHYD1wyldvr00pQzIaSz8L3zzzzzy0wwwxyh/8D2pf4LI7gKCs7IgrIGC2sMVxAxzz6a52XGzUdjyOjnSpbwDytf0P4xwwwz3zzzzzyjf8tJvp1db8f6EGYmuEmT8UikdH/JTKp3DXSq0UpGjY+NAILgHytP0P733zzzH333334N/7sEXCGbEGtftiAZAU3oE59+S9igprGB+GV02KefXBglCY1Qla9b0NT33333z33332oveOerOb5T0/8kij55+2qw72277J1YmNol2yqmqdTA9nz3NtrwlPdLWMH3333333333239MELDlLALHHfgp3xBTRKvfce8gTizpHgicmPUSykj7PbHCEfTB3m4Ne3333333333333ke0p7s4wo9IOg+c80nDfapJ4mn1lOUk1VlNA/T4+Ux/s1yh55t5ta9P/wB99999999999VjBCDXCAvY779N3ZE4GgJOB3XVk8I8m2/pZIqJNVeEG0NJCACVADCD3V999999999999/P97V5S/cbgByPDH1iJPa3Z7LPXsYKvojTsGT2ALJuQ1h4S82+/T8vd9999999999999t5LehFqndhy1YPAAVMA7HDJs1Xdx121j7dfyo1ae5P6ubn6MMtN3MPv999999999999993Dx5KacOzY0PHRZEu2+FpNI6Cm6wL2NMEbfkmzH9jBdwoCHUAdbiV3999999//wDffffff+ct4hLmuGQsQtJ55uERUPbqZwjkYsMde9Qa9tjPIGbUG3cZAFcc+/8A333333333333332/LHnRwjJ9W0GqsurgiXA+q2uyaCp5tgoDdZun6CN2d5iDr1rvPT333333333zzzzzzzyzLP8ANRam/sp1Vfxpsi+OxiJZ5MOvA9Pldq8HHknHq85GYYCfZyk88889888/9/8A/wD/AP8A/wD364/f52jGPoim0Th5cG7ZsD17HzaxUTKnONHo2HqGw7hpjXE/j333333/AP8A/P8A3333333301O2ff6irfCkthgJEfuyILbClb4V58i5g9XdMvnHIdpGWfsd/wB99999999999999999999tT78vU2L8UOv2eUKQbwMKz3DDKjYbrU0GHQacoo4ls7ZH/wDffffffffff/fffffffffffbU0+iDYL693lw0NOqLkM4YCu4dmqLMeIQVEkqViWGxR/wD3333333333333333333333332mffeSGcLf60ZbZNQb4z461x1UdBOPV95SVOiXSeWn/3333333333333/AP8A/wD/AP8A/fffffffy2GqSzNpqXd759gju4Av/wC72jRDreu4FxKvpot3/wD999999999/wD/AP3/AP8A/wD/AP8A/wD/AP8A/wD/AP8A76aYuLXhIP0JT/iQQc6f/QR5S1uF+z/OqaoK7f8A/wD/AP8A/wD/AP8A/wD/AP8A/wD9/wD/AP8A/wD/APjzTDzjTTznwwCrdMKh9W3l9rrb7jDpdEcntWpBc8xQaYLz7TjLT3nz/wD/AP8A/wD/AP8A/wD/AP8A/hC9NMuPviey9MPEHLeBYq56ijV/2BN+FMkJqfXC2jcPme5Fwey5j+zj/wD/AP8A/wD/AP8A/wD/AP8A/wD8cM/8I07UgT88gVZRWG6qgofTreJAx4tTVUm1tY//AN1x/lv+Cr+FCIP/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wC+vm9ydilqOPWCQSwxACGWNOPj3oVensv/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wD/AP7/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wDra3hxsPug+CGTvqemykNDWiyVludN87QRQ+17f/8A/wD/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wDu69BpzCnseAPAXfTSQwww0wzHLW2jWb+w7VPuSz7f/wD/AP8A/wD/AP8A/wD/AP8A/v8A/wD/AP8A/wD/AP8A/wD/AO+qKLGPE7bz7Wu9Bt9f/vd/9ctOq6dowl8wPFPrxze+fv8A/wD/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wD/AP8A/wDsqqurFMw1blx2aznPuc8f5E++O+MJr8E8MzczO6zSTWHo/wD/AP8A/wD/AP8A/wD/AP7777777777p4Yb3Ydb8ezNrNPiw0kf33NUsMNmf2+wFWOMvoO8Wr7VxIZZj777777777777777777SKf8A8YJ/wBk6vbOHrQ00qD//AMXf/wDvhPm+t0M2CVBTlToZkW2+Lbb777777777777776TotyWVFlGl6nOfF9G454G48NXVHHGAcuGHSl3NEfHkX7acyqXclK7b77777777777781kU3H0pZhoTkuhwT8aXvQ5nfbnC45v3r8ATG8YcaPADqWVnrBXmU5kd/b777777777e2yoln6s1PpZ4Q4zmXbQr+XxymIqaVg0JCcCXjo8iOCd/Ag49cKJvlwC+vzX777777xs0xpPUal/gAGN5G2aYLwTmK5DjGFrMUkEHHHjy9+jJgrqm6uC9Kxk66lxAgx9r/wC884reoN6BqogJeF2jD9fRYptIi0l9rDf9nzw84GDXfixbEch2AMg9GopTlCkUbPquj689+tMC2YzFp7miNT9WC1+/pg9qBVU8oC/qX9X/AA16vfAQvPvgl/KPgmWR9PemAa83Yx5Pvf70wQoVEc0OBDtI10RwN3NHLDl0wScK4GO1PzUaPoSHKlXqAP5MguNrjEf2p+KqCeBv/f8A+0gmJ6flx4w6oF8J72+iixvEaS5pP8vaiS5QZt+7EMwyxBZ5hwKnmg7lWlw6qMk//wD9/wD3xVuNxmk9if5A8j+9OYKdbyn09oTu7l+GuxkbNtxgc+PQF95Nkgjda6pYvte6rl3/AP8A/wC+9VrUf75V6Rm/bctorlWzqJcQYkqm+ee+OfyOy4VI5pHnxLp/sdPh5fxo7tRa/s+//wD++9VZN1bwGHu2pp4/o8i3k0v1m5EFnunS46o8TdMPXM7QUf01pEUpqSqqgf8AdRD/AB7/AP7IIKGFFKAJGDgKDJTy39422++7x46+/wBNsNMt9vvve8svvt9e/v8AbEgIkGk2AM0FMoAssgTBiThSjBSTBiThSjBSTBiThSjBSTBiThSjBSTBiThSjBSTBiThSjBSTBiThSjBSTBiQYUcgcAcoUYUcgcAcoUYUcgcAcoUYUcgcAcoUYUcgcAcoUYUcgcAcoUYUcgcAcoUYUcgcPffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff/EACoRAQACAQIEBQUBAQEAAAAAAAEAESExQRBRYZEgcbHR8DCBocHx4UBQ/9oACAEDAQE/ELilrLnImAd87lO+bilrLnP97NRSXkzncp3yhhHfNRSXkzm4pay5yJgHfO5Tvm4pay5z/ezUUl5M53Kd8oYR3zUUl5M5uKWsuciYB3zuU75uKWsuc/3s1FJeTOdynfKGEd81FJeTObilrLnImAd87lO+bilrLnP97NRSXkzncp3yhhHfNRSXkzm4pay5yJgHfO5Tvm4pay5z/ezUUl5M53Kd8oYR3zUUl5M5uKWsuciYB3zuU75uKWsuc/3s1FJeTOdynfKGEd81FJeTObilrLnImAd87lO+bilrLnP97NRSXkzncp3yhhHfNRSXkzm4pay5yJgHfO5Tvm4pay5z/eyJMa1LBHZYdywq+ZUTtW7su9fM+twYAzbvcnR29CGTGtSwR2XDuWFXzKmx45/kr9/frHJnehYq7pg6A3XNuXBgrFqti9Df0YnZOzsO1/MeikzvQsVd0wVyDdc24ZMa1LBvZYdywq+ZUTtW7su9fM+twYAzbvcnR29CGTGtSwR2XDuWFXzKmx45/kr9/frHJnehYq7pg6A3XNuXBgrFqti9Df0YnZOzsO1/MeikzvQsVd0wVyDdc24ZMa1LBvZYdywq+ZUTtW7su9fM+twYAzbvcnR29CGTGtSwR2XDuWFXzKmx45/kr9/frHJnehYq7pg6A3XNuXBgrFqti9Df0YnZOzsO1/MeikzvQsVd0wVyDdc24ZMa1LBvZYdywq+ZUTtW7su9fM+twYAzbvcnR29CGTGtSwR2XDuWFXzKmx45/kr9/frHJnehYq7pg6A3XNuXBgrFqti9Df0YnZOzsO1/MeikzvQsVd0wVyDdc24ZMa1LBvZYdywq+ZUTtW7su9fM+twYAzbvcnR29CGTGtSwR2XDuWFXzKmx45/kr9/frHJnehYq7pg6A3XNuXBgrFqti9Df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dZOsnWTrJ1k6ydZOsnWTrJ1k6ydZOsnWTrJ1k6ydZOsnWTrJ1k6ydZOsnWTrJ1k6ydZOsnWTrJ1k6ydZOsnWTrJ1k6ydZOsnWTrJ1k6ydZOsnWTrJ1k6ydZOsnWT/8QALBABAAICAQMCBgMBAQEBAQAAAQARITFBEFFhcYEgkaGx8PHB0eEwQFBgcP/aAAgBAQABPxD/APg5ppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppppv7BnPPE5D7z1G8T9gxgKgvX3ys05o0YZbZwu7ajAVBenvgYtzYsyT9gznnich956jeJ+wZ+wZzzxOQ+89RvE/YMYCoL198rNOaNGGW2cLu2owFQXp74GLc2LMk/YM554nIfeeo3ifsGfsGc88TkPvPUbxP2DGAqC9ffKzTmjRhltnC7tqMBUF6e+Bi3NizJP2DOeeJyH3nqN4n7Bn7BnPPE5D7z1G8T9gxgKgvX3ys05o0YZbZwu7ajAVBenvgYtzYsyT9gznnich956jeJ+wZ+wZzzxOQ+89RvE/YMYCoL198rNOaNGGW2cLu2owFQXp74GLc2LMk/YM554nIfeeo3ifsGfsGc88TkPvPUbxP2DGAqC9ffKzTmjRhltnC7tqMBUF6e+Bi3NizJP2DOeeJyH3nqN4n7Bn7BnPPE5D7z1G8T9gxgKgvX3ys05o0YZbZwu7ajAVBenvgYtzYsyT9gznnich956jeJ+wZ+wZzzxOQ+89RvE/YMYCoL198rNOaNGGW2cLu2owFQXp74GLc2LMk/YM554nIfeeo3ifsGfsGc88TkPvPUbxP2DGAqC9ffKzTmjRhltnC7tqMBUF6e+Bi3NizJP2DOeeJyH3nqN4n7Bn7BnPPE5D7z1G8T9gxgKgvX3ys05o0YZbZwu7ajAVBenvgYtzYsyT9gznnich956jeJ+wZ+wZzzxOQ+89RvE/YMYCoL198rNOaNGGW2cLu2owFQXp74GLc2LMk/YM554nIfeeo3ifsGfsGc88TkPvPUbxP2DGAqC9ffKzTmjRhltnC7tqMBUF6e+Bi3NizJP2DOeeJyH3nqN4n7Bn7BnPPE5D7z1G8T9gxgKgvX3ys05o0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';
