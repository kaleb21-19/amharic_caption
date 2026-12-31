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
async function appNews(ctx) {
  if (ctx && ctx.waitUntil) {   // the last known news now; a newer version is looked up after the answer
    const c = await kvGet('app:news');
    ctx.waitUntil(appNewsFresh().then(async (n) => { const v = JSON.stringify(n); if (n && v !== c) await kvPut('app:news', v, 30 * 86400); }).catch(() => {}));
    try { return c ? JSON.parse(c) : null; } catch (e) { return null; }
  }
  return appNewsFresh();
}
async function appNewsFresh() {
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
  if (!t.on) return null;
  const [buyer, partner] = await Promise.all([isBuyer(uid), partnerByUid(uid)]);
  if (!buyer || partner) return null;
  const named = async () => {
    const c = await refCodeFor(uid);
    const n = String(user.first_name || '').slice(0, 40);
    if (n && (await kvGet('refname:' + c)) !== n) await kvPut('refname:' + c, n, 365 * 86400);
    return c;
  };
  const [code, target, list] = await Promise.all([named(), refDaysTarget(uid), DB.prepare(
    `SELECT r.friend_name, r.created_at, w.status, w.days, w.amount_etb FROM referrals r
     LEFT JOIN referral_rewards w ON w.friend_uid = r.friend_uid AND w.referrer_uid = r.referrer_uid
     WHERE r.referrer_uid = ? ORDER BY r.created_at DESC LIMIT 30`).bind(uid).all()]);
  const rows = (list && list.results) || [];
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
  const code = isCodePlaceholder(o.machine_id);
  const [gift, ac, got] = await Promise.all([
    giftOf(o.id),
    code ? DB.prepare('SELECT redeemed_mid FROM activation_codes WHERE order_id = ?').bind(o.id).first() : null,
    DB.prepare("SELECT 1 AS x FROM funnel WHERE uid = ? AND event IN ('tg_download', 'app_dl', 'app_dlf') AND ts >= ? LIMIT 1").bind(String(uid), o.created_at).first(),
  ]);
  if (gift) return null;
  let act = false;
  let mid = code ? null : String(o.machine_id || '').toLowerCase();
  if (ac && ac.redeemed_mid) { act = true; mid = String(ac.redeemed_mid).toLowerCase(); }
  if (mid) {
    const before = await DB.prepare('SELECT 1 AS x FROM key_activations WHERE mid = ? AND first_seen < ? LIMIT 1').bind(mid, o.created_at).first();
    if (before) return null;
    if (!act) act = !!(await DB.prepare('SELECT 1 AS x FROM key_activations WHERE mid = ? AND last_seen >= ? LIMIT 1').bind(mid, o.created_at).first());
  }
  const dl = act || !!got;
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
  ASSETS = env.ASSETS || null;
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
    `${name}<b>እንኳን ደህና መጡ!</b>\n\n` +
    'በአማርኛ ይናገሩ፣ ካፕሽኑ በራሱ ይሠራል። ለPremiere፣ After Effects፣ CapCut እና DaVinci፣ በኮምፒውተርዎ ላይ።\n\n' +
    (t.on ? (t.week ? `🎁 <b>${freeAm(t)}</b>\n\n` : `🎁 <b>${t.minutes} ደቂቃ በነጻ</b>\n\n`) : '') +
    '<i>Welcome to Amharic Captions Pro. Speak Amharic and the captions make themselves, on your computer.' +
    (t.on ? (t.week ? ` ${freeEn(t)}.` : ` Try ${t.minutes} minutes free.`) : '') + '</i>' + invited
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
  // Never an order that still waits for the owner, nor one whose paid code was
  // not used yet (2026-12-26: two orders with payment screenshots were days
  // from being deleted unanswered; a code needs its order for the plan).
  const o = await DB.prepare("DELETE FROM orders WHERE created_at < datetime('now', '-30 days') AND status <> 'pending' " +
    'AND id NOT IN (SELECT order_id FROM activation_codes WHERE redeemed_mid IS NULL AND revoked = 0)').run();
  // 45 days: for many people this row is the only trace of them, and the Genna
  // message goes to everyone the bot knows (2026-12-26: 17 of 295 would have
  // been deleted before 30 December).
  const f = await DB.prepare("DELETE FROM funnel WHERE ts < datetime('now', '-45 days')").run();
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
let ASSETS = null;   // the Worker's own files (public/)
let SETTINGS_CACHE = null;

async function getSettings() {
  if (SETTINGS_CACHE) return SETTINGS_CACHE;
  const mine = readSettings();   // the promise is kept, so callers at the same time share one read
  SETTINGS_CACHE = mine;
  return mine;
}
async function readSettings() {
  const s = { ...REF_DEFAULTS };
  try {
    const { results } = await DB.prepare('SELECT key, value FROM settings').all();
    for (const r of results || []) s[r.key] = String(r.value);
  } catch (e) {
    log('warn', 'settings_unavailable', { err: String((e && e.message) || e) });
  }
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
    // ?start=tiktok (the link in a bio, a post or on a banner; ?start=tiktok_v1
    // tells two videos apart): count where people came from, then the usual home.
    const src = privateChat && startArg && SOURCE_RE.exec(startArg[1].toLowerCase());
    if (src && !isAdmin(user.id)) { try { await addFunnel(uid, 'src_' + src[0]); } catch (e) {} }
    if (privateChat && startArg && startArg[1] === 'genna') {
      await openGennaGift(uid, chatId);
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
        await sendHome(chatId, home, offer || !inv ? '' : linkNote(reason));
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

async function startLabel() {
  const t = trialTerms(await getSettings());
  return t.on ? (t.week ? `🎁 ${WEEK_DAYS} ቀን በነጻ ይሞክሩ · Try it free` : '🎁 በነጻ ይሞክሩ · Try it free') : APP_BTN.text;
}
// A newcomer's welcome: the captions themselves, moving, with the text under
// them. If Telegram does not take the film, the text goes out as before.
async function sendHome(chatId, home, extra = '') {
  if (home.film) {
    const known = await kvGet('film:looks1');
    const r = await tg(TOKEN, 'sendAnimation', {
      chat_id: chatId, animation: known || APP_URL + '/s/hero.mp4', caption: home.text + extra, parse_mode: 'HTML',
      reply_markup: { inline_keyboard: home.kb },
    });
    if (r && r.ok) {
      const f = r.result && (r.result.animation || r.result.document || r.result.video);
      if (!known && f && f.file_id) await kvPut('film:looks1', f.file_id, 90 * 86400);
      return r;
    }
    if (known) await kvDel('film:looks1');
  }
  return sendText(chatId, home.text + extra, home.kb);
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
    kb: [[{ ...APP_BTN, text: await startLabel() }]],
    film: true,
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
// ── 🎄 Genna gift: its dates (EAT, settings genna_start / genna_end) ───────
// The gift is the 7 full days, for people who tried before (openGennaGift).
// It needs trial_week on. The random box (3/5/7/30 days) was removed 2026-12-25.
function gennaTerms(s) {
  const day = (v, d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : d);
  const start = day(s.genna_start, '2026-12-30');
  const end = day(s.genna_end, '2027-01-08');
  const today = ymdDash(ymd(todayEatDate()));
  const inside = today >= start && today <= end;
  return { start, end, inside, gift: s.trial_week === '1' && s.genna_on !== '0' };
}
// Owner: /genna — the numbers, the dates, on/off, the message to send.
async function adminGenna(chatId, messageId) {
  const s = await getSettings();
  const t = gennaTerms(s);
  if (!t.gift) {
    const week = s.trial_week === '1';
    const off = `🎄 <b>Genna gift: ${WEEK_DAYS} full days</b> — ⏸ OFF\n\n` + (week
      ? 'You turned the gift off. Turn it on to use it.'
      : `First turn on <b>${WEEK_DAYS} full days</b> in 🎁 Trial users.`) + `\n\n📅 ${t.start} → ${t.end} (Ethiopian time)`;
    const kb = [[week ? { text: '▶️ Turn on', callback_data: 'admin:genna:on' } : { text: '🎁 Trial users', callback_data: 'admin:trials' }]];
    const e = messageId ? await editText(chatId, messageId, off, kb) : null;
    if (!e || !e.ok) await sendText(chatId, off, kb);
    return;
  }
  const n = await DB.prepare(
    'SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN week_start IS NOT NULL THEN 1 ELSE 0 END), 0) AS used, ' +
    `COALESCE(SUM(CASE WHEN (SELECT COUNT(DISTINCT date(r.created_at, '+3 hours')) FROM trial_runs r WHERE r.machine_id = g.machine_id AND r.seconds > 0 AND r.refunded = 0 AND r.created_at >= g.week_start) >= 3 THEN 1 ELSE 0 END), 0) AS habit, ` +
    'COALESCE(SUM(CASE WHEN lower(g.machine_id) IN (SELECT lower(machine_id) FROM customers WHERE revoked = 0) THEN 1 ELSE 0 END), 0) AS bought ' +
    'FROM trial_grants g WHERE gift_at IS NOT NULL').first();
  const today = ymdDash(ymd(todayEatDate()));
  const txt = `🎄 <b>Genna gift: ${WEEK_DAYS} full days</b> — ` + (t.inside ? '🟢 OPEN' : today < t.start ? '🕒 starts ' + t.start : '⚪ ended') + '\n\n' +
    `📅 ${t.start} → ${t.end} (Ethiopian time)\n\n` +
    `🎁 Opened the gift: <b>${n.n}</b>\n🎬 Made captions with it: <b>${n.used}</b>\n📆 Used it on 3+ days: <b>${n.habit}</b>\n💰 Bought: <b>${n.bought}</b>\n\n` +
    'For people who tried it before and have no license.\n' +
    'Change dates: <code>/genna 2026-12-30 2027-01-08</code>';
  const k = [[{ text: '📣 Send the gift (preview first)', callback_data: 'admin:genna:send' }], [{ text: '⏸ Turn off', callback_data: 'admin:genna:off' }]];
  const e = messageId ? await editText(chatId, messageId, txt, k) : null;
  if (!e || !e.ok) await sendText(chatId, txt, k);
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
<style>
/* optional: letters never change shape while someone reads; the font is there from the next opening */
@font-face{font-family:AmhEth;font-weight:400 500;font-display:optional;src:url(/app/s/eth400.woff2) format("woff2");unicode-range:U+1200-137F}
@font-face{font-family:AmhEth;font-weight:600 800;font-display:optional;src:url(/app/s/eth700.woff2) format("woff2");unicode-range:U+1200-137F}
:root{--bg:#080d0c;--card:#101917;--card2:#172320;--ink:#f3f8f5;--dim:#c3d2ca;--muted:#8fa398;--brand:#3ddc8a;--on:#04150d;--line:#1d2a26;--line2:#2b3d36;--warn:#f0b429;--bad:#ff9b9b;
--sans:"AmhEth",system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans Ethiopic","Nyala","Ebrima","Kefa",sans-serif;--nav:calc(62px + env(safe-area-inset-bottom))}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--sans);font-size:15px;line-height:1.55;-webkit-font-smoothing:antialiased}
button{font:inherit;color:inherit}
h1,h2,h3,h4,p{margin:0}
.hide{display:none!important}
html[lang=am] .e,html[lang=en] .a{display:none}
main{position:relative;max-width:480px;margin:0 auto;padding:0 20px calc(var(--nav) + 28px);min-height:100vh}
.hd{position:relative;z-index:2;display:flex;align-items:center;gap:10px;height:60px}
.hd .lgo{width:32px;height:32px;flex:0 0 32px}
.wm{font-size:15.5px;font-weight:600;letter-spacing:-.01em;white-space:nowrap}
.hd.t .lgo{display:none}.hd.t .wm{font-size:22px;font-weight:700}
.lang{margin-left:auto;display:flex;padding:3px;border-radius:99px;background:rgba(8,13,12,.55);border:1px solid rgba(255,255,255,.14)}
.lang button{border:0;background:none;min-width:40px;height:30px;padding:0 10px;border-radius:99px;font-size:12.5px;font-weight:600;color:var(--dim);cursor:pointer}
.lang button.on{background:rgba(255,255,255,.16);color:#fff}
.tab.in{animation:in .18s ease-out}
@keyframes in{from{opacity:.2;transform:translateY(8px)}}
/* the opening: five of our looks, moving; the page fits the screen */
.hero{position:absolute;left:0;right:0;top:0;height:max(250px,calc(100svh - var(--nav) - 236px));overflow:hidden;background:#3b3a3a center 60%/cover}
.hero video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:center 60%}
.hero:after{content:"";position:absolute;inset:0;background:linear-gradient(rgba(8,13,12,.5),rgba(8,13,12,0) 26%,rgba(8,13,12,0) 58%,var(--bg) 98%)}
.hero.mini{height:210px;background-position:center 44%}.hero.mini video{object-position:center 44%}
.one{position:relative;z-index:1;display:flex;flex-direction:column;min-height:calc(100svh - 60px - var(--nav) - 16px)}
.one.new{justify-content:flex-end;min-height:max(500px,calc(100svh - 60px - var(--nav) - 16px))}
.pick{display:flex;gap:6px;margin-bottom:20px}
.pick button{flex:1;min-width:0;min-height:44px;padding:0;border:0;background:none;color:rgba(255,255,255,.72);font-size:13px;font-weight:600;cursor:pointer;text-shadow:0 1px 6px rgba(0,0,0,.6)}
.pick button.on{color:#fff}
.pick i{display:block;height:3px;margin-top:7px;border-radius:9px;background:rgba(255,255,255,.26);overflow:hidden}
.pick i:after{content:"";display:block;height:100%;width:100%;border-radius:9px;background:#fff;transform:translateX(calc(-102% + var(--p,0)*102%))}
h1{font-size:28px;line-height:1.32;font-weight:700;letter-spacing:-.02em;text-wrap:balance}
html[lang=en] h1{font-size:30px;line-height:1.16}
.lead{color:var(--dim);font-size:15.5px;margin:8px 0 20px;text-wrap:pretty}
.btn{display:flex;align-items:center;justify-content:center;gap:9px;width:100%;min-height:54px;border:0;border-radius:16px;padding:12px 18px;font-weight:700;font-size:16.5px;line-height:1.3;cursor:pointer;transition:transform .12s,opacity .12s;text-align:center}
.btn:active,.row:active,.os:active{transform:scale(.985)}
.btn.p{background:var(--brand);color:var(--on)}
.btn.s{background:var(--card2);color:var(--ink);margin-top:10px;font-weight:600;font-size:15.5px}
.btn[disabled]{opacity:.55}
.under{text-align:center;color:var(--muted);font-size:13.5px;margin-top:11px}
.sec{margin-top:32px}
.sec>h2{font-size:17px;font-weight:700;letter-spacing:-.01em;margin:0 0 12px}
.how{display:grid;gap:16px}
.how div{display:flex;gap:14px;align-items:flex-start}
.how i{flex:0 0 30px;height:30px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-weight:700;font-size:14px;background:var(--card2);color:var(--brand)}
.how b{display:block;font-size:15.5px;line-height:1.4;font-weight:600}
.how span{display:block;color:var(--muted);font-size:13.5px}
/* rows */
.rows{border-radius:18px;background:var(--card);overflow:hidden}
.row{display:flex;align-items:center;gap:14px;width:100%;min-height:60px;padding:12px 16px;border:0;background:none;text-align:left;cursor:pointer;color:var(--ink);text-decoration:none}
.row+.row{box-shadow:0 -1px 0 var(--line)}
.row>svg:first-child{flex:0 0 22px;color:var(--brand)}
.row .t{flex:1;min-width:0;font-size:15.5px;font-weight:600;line-height:1.4}
.row .t small{display:block;font-weight:400;color:var(--muted);font-size:13px}
.chev{flex:0 0 auto;color:var(--muted)}
.nb{min-width:22px;height:22px;padding:0 7px;border-radius:99px;background:var(--brand);color:var(--on);font-size:12px;font-weight:700;display:grid;place-items:center}
.gap{margin-top:14px}
/* where you stand: one ring, one next step */
.me{align-items:center;text-align:center;justify-content:space-between;gap:18px}
.me .mid{margin:auto 0;width:100%}
.dial{position:relative;width:min(232px,34svh);margin:0 auto 20px;aspect-ratio:1}
.dial>svg{display:block;width:100%;height:100%;transform:rotate(-90deg)}
.dial>svg circle{fill:none;stroke-width:9;stroke:var(--card2)}
.dial>svg .v{stroke:var(--brand);stroke-linecap:round;transition:stroke-dashoffset .7s cubic-bezier(.2,.7,.2,1)}
.dial.warn>svg .v{stroke:var(--warn)}
.dial.turn>svg{animation:rot 2.4s linear infinite}
.dial .in{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;color:var(--ink)}
.dial .in b{font-size:64px;line-height:1.05;font-weight:700;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.dial .in b.w{font-size:27px;letter-spacing:-.01em;line-height:1.3}
.dial .in span{font-size:15px;color:var(--dim);margin-top:2px}
.dial .in svg{width:58px;height:58px;color:var(--brand);transform:none}.dial.warn .in svg{color:var(--warn)}
.me h2{font-size:21px;font-weight:700;letter-spacing:-.01em;line-height:1.35}
.me .sub{color:var(--muted);font-size:14.5px;margin-top:3px}
.me .btn.p{margin-top:20px}
.tiles{display:flex;gap:10px;width:100%}
.tile{flex:1;min-width:0;min-height:88px;border:0;border-radius:20px;background:var(--card);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;padding:12px 6px;font-size:13.5px;font-weight:600;line-height:1.3;cursor:pointer;transition:transform .12s}
.tile:active,.col:active{transform:scale(.97)}
.tile svg{color:var(--brand)}
.now{border-radius:24px;background:var(--card);padding:20px;text-align:left;width:100%}
.now .btn{margin-top:18px}.now .btn+.btn{margin-top:10px}
.bon{margin-top:10px;font-size:14.5px;color:#f5cf6b;font-weight:600}
/* get started */
.gsh{display:flex;align-items:center;justify-content:space-between;gap:10px}.gsh b{font-size:18px}.gsn{font-size:13.5px;color:var(--muted)}
.gss{display:flex;gap:13px;padding-top:16px}
.gsi{width:28px;height:28px;flex:0 0 28px;border-radius:50%;display:grid;place-items:center;font-size:13px;font-weight:700;background:var(--card2);color:var(--muted)}
.gss.ok .gsi{background:var(--brand);color:var(--on)}.gss.nx .gsi{box-shadow:0 0 0 2px var(--brand) inset;color:var(--brand)}
.gst2{flex:1;min-width:0}.gst2 b{display:block;font-size:15.5px;font-weight:600;line-height:1.75}.gst2 small{display:block;font-size:13.5px;color:var(--muted)}
.gss.ok .gst2 b{color:var(--muted);font-weight:500}.gss:not(.ok):not(.nx) .gst2{opacity:.55}
.gst2 .btn{margin-top:12px}
.lk{display:block;width:100%;margin-top:16px;padding:8px 0;border:0;background:none;color:var(--dim);font-size:14px;cursor:pointer;text-decoration:underline;text-underline-offset:4px;text-decoration-color:var(--line2)}
/* the price: what you get, three plans side by side, one button */
.sell{padding-top:104px}
.sell h1{font-size:26px}
.inc{display:grid;gap:7px;margin:12px 0 20px}
.inc div{display:flex;gap:10px;font-size:15px;color:var(--dim);line-height:1.5}.inc svg{flex:0 0 18px;margin-top:3px;color:var(--brand)}
.cols{display:flex;gap:9px;align-items:stretch}
.col{position:relative;flex:1;min-width:0;border:0;border-radius:20px;background:var(--card);box-shadow:0 0 0 1px var(--line) inset;padding:22px 4px 15px;text-align:center;cursor:pointer;transition:transform .12s,background .15s,box-shadow .15s}
.col.sel{background:#12291f;box-shadow:0 0 0 2px var(--brand) inset}
.col .nm{display:block;font-size:14.5px;font-weight:600;color:var(--dim)}.col.sel .nm{color:var(--ink)}
.col b{display:block;font-size:25px;line-height:1.3;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.col s{display:block;font-size:13px;line-height:1.2;color:var(--muted)}
.col small{display:block;font-size:12.5px;color:var(--muted)}
.col em{position:absolute;top:-10px;left:50%;transform:translateX(-50%);white-space:nowrap;font-style:normal;font-size:12px;font-weight:700;line-height:20px;color:var(--on);background:var(--brand);border-radius:99px;padding:0 10px}
.buy{position:sticky;bottom:calc(var(--nav) + 10px);z-index:5}
.per{text-align:center;font-size:14.5px;color:var(--dim);margin:14px 0 16px;min-height:22px}
.two{display:flex;justify-content:center;gap:26px}.two .lk{width:auto;margin-top:8px}
/* the payment */
.bill{display:flex;align-items:center;gap:12px;padding:16px 18px;border-radius:20px;background:var(--card)}
.bill div{flex:1;min-width:0;font-weight:600;font-size:16px}.bill small{display:block;font-weight:400;font-size:13px;color:var(--muted);line-height:1.45}
.bill .amt{flex:0 0 auto;font-size:27px;white-space:nowrap}.bill .amt small{display:inline;font-size:15px}
.bks{display:flex;gap:4px;padding:4px;border-radius:16px;background:var(--card);margin-bottom:10px}
.bks button{flex:1;min-width:0;min-height:44px;border:0;border-radius:12px;background:none;color:var(--muted);font-size:14.5px;font-weight:600;cursor:pointer}
.bks button.on{background:var(--line2);color:var(--ink)}
.bank{border-radius:20px;background:var(--card);padding:4px 10px 4px 18px}
.bank>div{display:flex;align-items:center;gap:10px;min-height:68px;padding:8px 0}.bank>div+div{box-shadow:0 -1px 0 var(--line)}
.bank p{flex:1;min-width:0;font-size:16px;font-weight:600;line-height:1.4;overflow-wrap:anywhere}.bank p small{display:block;font-size:13px;font-weight:400;color:var(--muted)}
.bank p.no{font-size:21px;letter-spacing:.01em;font-variant-numeric:tabular-nums}
.fin{position:sticky;bottom:0;margin:0 -20px;padding:14px 20px calc(16px + env(safe-area-inset-bottom));background:linear-gradient(rgba(8,13,12,0),var(--bg) 18px)}
.fin input{display:none}
/* bottom menu */
nav{position:fixed;left:0;right:0;bottom:0;z-index:30;height:var(--nav);padding-bottom:env(safe-area-inset-bottom);background:rgba(10,16,14,.94);-webkit-backdrop-filter:blur(14px);backdrop-filter:blur(14px);box-shadow:0 -1px 0 var(--line)}
nav div{display:flex;max-width:480px;margin:0 auto;height:62px}
nav button{position:relative;flex:1;border:0;background:none;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;font-size:12px;font-weight:600;color:var(--muted);cursor:pointer}
nav button.on{color:var(--brand)}
nav .dot{position:absolute;top:8px;left:calc(50% + 9px);width:9px;height:9px;border-radius:50%;background:var(--brand);box-shadow:0 0 0 2px var(--bg)}
nav .dot.w{background:var(--warn)}
.toast{position:fixed;z-index:60;left:50%;bottom:calc(var(--nav) + 16px);transform:translate(-50%,10px);max-width:88vw;background:#24332e;color:var(--ink);padding:12px 18px;border-radius:14px;font-size:14.5px;opacity:0;transition:all .2s;pointer-events:none;text-align:center}
.toast.on{opacity:1;transform:translate(-50%,0)}
.sk{border-radius:18px;background:var(--card);animation:pulse 1.2s ease-in-out infinite}
@keyframes pulse{50%{opacity:.45}}
/* screens over the page */
.sheet{position:fixed;inset:0;z-index:40;background:var(--bg);overflow-y:auto;visibility:hidden;transform:translateY(100%);transition:transform .28s cubic-bezier(.2,.85,.25,1),visibility 0s .28s;-webkit-overflow-scrolling:touch}
.sheet.on{visibility:visible;transform:none;transition-delay:0s}
.si{max-width:480px;margin:0 auto;padding:0 20px calc(36px + env(safe-area-inset-bottom))}
.stop{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:12px;min-height:64px;margin:0 -20px 8px;padding:8px 20px;background:var(--bg)}
.stop h3{flex:1;font-size:20px;font-weight:700;line-height:1.3}
.x{width:44px;height:44px;margin-right:-8px;border-radius:50%;border:0;background:none;color:var(--dim);display:grid;place-items:center;cursor:pointer;flex:0 0 44px}
.amt{font-size:38px;font-weight:700;letter-spacing:-.02em;line-height:1.15;font-variant-numeric:tabular-nums}.amt small{font-size:17px;font-weight:500;color:var(--muted);margin-left:7px;letter-spacing:0}
.ln{color:var(--dim);font-size:14.5px;margin-top:4px}
.rnw{margin-top:14px;padding:14px 16px;border-radius:16px;background:var(--card);font-size:14px;color:var(--dim)}.rnw b{display:block;color:var(--ink);font-size:15px}
.step{display:flex;align-items:center;gap:12px;margin:30px 0 12px;font-weight:700;font-size:16.5px}
.step i{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-style:normal;font-size:14px;background:var(--brand);color:var(--on);flex:0 0 28px}
.acc{display:flex;align-items:center;gap:12px;padding:12px 8px 12px 16px;border-radius:16px;background:var(--card);margin-bottom:8px}
.acc .bk{flex:1;min-width:0}.acc .bk b{display:block;font-size:13.5px;font-weight:500;color:var(--muted)}
code{font-family:ui-monospace,Menlo,Consolas,monospace}
.acc code{font-size:17.5px;font-weight:600;letter-spacing:.02em;overflow-wrap:anywhere}
.cp{min-width:72px;min-height:44px;border:0;background:var(--card2);color:var(--brand);border-radius:12px;padding:0 14px;font-size:14px;font-weight:700;cursor:pointer;flex:0 0 auto}
.cp.ok{color:var(--on);background:var(--brand)}
.note{font-size:13.5px;color:var(--muted);margin-top:12px}.note b{color:var(--ink);font-weight:600}
.drop{display:flex;flex-direction:column;align-items:center;gap:4px;padding:28px 16px;border-radius:18px;border:1.5px dashed var(--line2);text-align:center;cursor:pointer;color:var(--muted);font-size:14px}
.drop svg{color:var(--brand);margin-bottom:6px}.drop b{color:var(--ink);font-size:16px}.drop input{display:none}
.upl{position:relative;margin-top:14px;border-radius:16px;overflow:hidden;background:#000}.upl img{display:block;width:100%;max-height:340px;object-fit:contain;transition:opacity .3s}.upl.busy img{opacity:.35}
.upl .ov{position:absolute;inset:0;display:grid;place-items:center;pointer-events:none}
.upl .chk{width:64px;height:64px;border-radius:50%;background:var(--brand);color:var(--on);display:grid;place-items:center;font-size:30px;font-weight:700;transform:scale(0);transition:transform .3s ease-out}.upl.done .chk{transform:none}
.pbar{height:6px;border-radius:9px;background:var(--line);overflow:hidden;margin:16px 0 10px}.pbar i{display:block;height:100%;width:0;background:var(--brand);border-radius:9px;transition:width .25s}.pbar.wait i{width:100%!important;animation:pulse 1.1s ease-in-out infinite}
.pst{display:flex;justify-content:space-between;gap:10px;font-size:15px;font-weight:600}.pst span{color:var(--muted);font-variant-numeric:tabular-nums}
.phint{font-size:13.5px;color:var(--muted);margin-top:4px}.err{color:var(--bad);font-size:14px;margin-top:10px}
.stt{text-align:center;padding:20px 0 4px}
.ring{width:80px;height:80px;margin:0 auto 18px;border-radius:50%;display:grid;place-items:center;background:var(--card2);color:var(--brand);position:relative}
.ring.spin:after{content:"";position:absolute;inset:-5px;border-radius:50%;border:2px solid transparent;border-top-color:var(--brand);animation:rot 1.2s linear infinite}
@keyframes rot{to{transform:rotate(360deg)}}
.ring.bad{color:var(--bad)}.ring.wt{color:var(--warn)}
.stt h4{font-size:22px;font-weight:700;line-height:1.35;margin-bottom:6px}.stt p{margin:0 auto;max-width:340px;color:var(--dim);font-size:15px}
.facts{margin:22px 0 0;border-radius:16px;background:var(--card);text-align:left;padding:4px 16px}
.facts div{display:flex;justify-content:space-between;gap:10px;padding:12px 0;font-size:14.5px}.facts div+div{border-top:1px solid var(--line)}.facts span{color:var(--muted)}.facts b{font-weight:600}
.codebox{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:20px 0 0;padding:14px 10px 14px 18px;border-radius:16px;background:var(--card2)}.codebox code{font-size:19px;font-weight:600;letter-spacing:.04em;overflow-wrap:anywhere;text-align:left}
.kc{padding:18px;border-radius:20px;background:var(--card);margin-bottom:12px}
.kc h4{font-size:18px;font-weight:700;line-height:1.4}.kc .sub{color:var(--muted);font-size:13.5px}.kc.off h4{color:var(--warn)}
.kv{display:flex;align-items:center;gap:10px;margin-top:14px;padding:8px 8px 8px 14px;border-radius:14px;background:var(--bg)}.kv code{flex:1;min-width:0;overflow-wrap:anywhere;font-size:14px}
.kc .btn{margin-top:14px}
.qa{border-radius:16px;background:var(--card);margin-bottom:8px;overflow:hidden}
.qa button{display:flex;align-items:center;gap:12px;width:100%;min-height:56px;padding:12px 16px;border:0;background:none;text-align:left;font-weight:600;font-size:15.5px;line-height:1.45;cursor:pointer}
.qa button svg{margin-left:auto;flex:0 0 18px;color:var(--muted);transition:transform .2s}.qa.on button svg{transform:rotate(90deg)}
.qa .an{display:none;padding:0 16px 18px;font-size:14.5px;color:var(--dim);line-height:1.65;white-space:pre-line}.qa.on .an{display:block}
.osel{display:grid;gap:10px}
.os{display:flex;align-items:center;gap:14px;width:100%;min-height:72px;padding:14px 16px;border-radius:18px;background:var(--card);border:0;text-align:left;cursor:pointer}
.os>div{flex:1;min-width:0}.os b{display:block;font-size:16px;line-height:1.4}.os small{color:var(--muted);font-size:13.5px}.os>svg{color:var(--brand);flex:0 0 22px}
.os .here{display:inline-block;margin-left:8px;padding:1px 9px;border-radius:99px;background:var(--card2);color:var(--brand);font-size:12px;font-weight:600}
.pcn{display:flex;gap:14px;align-items:flex-start;margin-bottom:20px;color:var(--brand)}.pcn svg{flex:0 0 34px}.pcn b{display:block;color:var(--ink);font-size:16.5px;line-height:1.45}.pcn span{display:block;color:var(--dim);font-size:14.5px;margin-top:2px}
.lnk{margin-top:14px}
.lnk input{width:100%;padding:15px 16px;border-radius:14px;border:1px solid var(--line2);background:var(--card);color:var(--ink);font:16px ui-monospace,Menlo,Consolas,monospace;outline:none}.lnk input:focus{border-color:var(--brand)}
.vid{display:block;width:100%;aspect-ratio:16/9;border-radius:16px;background:#000}
.vh{display:flex;justify-content:space-between;gap:10px;margin:26px 0 10px;font-size:16px}.vh span{color:var(--muted);font-size:13.5px}
.vmore{margin:26px 0 12px;font-weight:700;font-size:16px}
.chat{display:flex;flex-direction:column;gap:8px;min-height:calc(100vh - 210px);padding-bottom:8px}
.bub{max-width:84%;padding:11px 14px;border-radius:18px;font-size:15px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
.bub.me{align-self:flex-end;background:#174532;border-bottom-right-radius:6px}.bub.us{align-self:flex-start;background:var(--card2);border-bottom-left-radius:6px}
.bub small{display:block;font-size:11.5px;color:var(--muted);margin-top:3px;text-align:right}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:4px 0}.chip{min-height:44px;border:0;box-shadow:0 0 0 1px var(--line2) inset;background:none;border-radius:99px;padding:8px 16px;font-size:14px;cursor:pointer;text-align:left}
.wait{align-self:center;font-size:13px;color:var(--muted);margin-top:6px;text-align:center}
.att{display:flex;align-items:center;gap:10px;font-size:13.5px;color:var(--dim)}.att img{width:44px;height:44px;object-fit:cover;border-radius:10px}.att .x{margin-left:auto}
.cmp{position:sticky;bottom:0;display:flex;align-items:flex-end;gap:8px;padding:10px 0 calc(8px + env(safe-area-inset-bottom));background:var(--bg)}
.cmp textarea{flex:1;min-width:0;min-height:46px;max-height:120px;resize:none;padding:11px 16px;border-radius:23px;border:1px solid var(--line2);background:var(--card);color:var(--ink);font:inherit;font-size:16px;line-height:1.4;outline:none}.cmp textarea:focus{border-color:var(--brand)}.cmp textarea::placeholder{color:var(--muted)}
.ib{width:46px;height:46px;flex:0 0 46px;border-radius:50%;border:0;background:var(--card2);color:var(--dim);display:grid;place-items:center;cursor:pointer}.ib.send{background:var(--brand);color:var(--on)}.ib[disabled]{opacity:.5}
.ivn{font-size:46px;font-weight:700;line-height:1.1;letter-spacing:-.02em;color:var(--brand)}
.ivf{margin-top:8px}.ivf .r{display:flex;align-items:center;gap:12px;min-height:54px;font-size:15px}.ivf .r+.r{border-top:1px solid var(--line)}.ivf .av{width:34px;height:34px;border-radius:50%;background:var(--card2);display:grid;place-items:center;font-weight:700;color:var(--brand)}.ivf .st{margin-left:auto;font-size:13.5px;color:var(--muted)}.ivf .st.ok{color:var(--brand);font-weight:600}
.foot{text-align:center;color:var(--muted);font-size:13px;margin-top:28px}
.btn:focus-visible,button:focus-visible,.row:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
@media (max-width:350px){h1{font-size:25px}.col b{font-size:21px}.pick button{font-size:12px}.sell h1{font-size:23px}}
@media (max-height:600px){.one.new{min-height:0;padding-top:max(150px,calc(100svh - var(--nav) - 330px))}.hero:not(.mini){height:max(240px,calc(100svh - var(--nav) - 190px))}.one.new .under,.one.new .lead{display:none}.one.new h1{font-size:21px;margin-bottom:14px}.pick{margin-bottom:12px}.dial{width:min(190px,30svh);margin-bottom:12px}.tile{min-height:74px;gap:6px;font-size:12.5px}.me{gap:12px}.dial .in b{font-size:50px}.sell{padding-top:70px}.hero.mini{height:170px}.inc{gap:3px;margin:8px 0 18px}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
@media (max-width:370px){.wm{font-size:14px;white-space:nowrap}.lang button{padding-left:9px;padding-right:9px}.btn{font-size:15.5px;padding-left:12px;padding-right:12px}}
</style>
<script>
/* The login is in the address: ask for this person's data now, before anything
   else has loaded. Telegram's own script comes later and nothing waits for it. */
var BOOT = (function () {
  var b = { pub: /*PUB*/null, init: '', platform: '', me: null };
  try {
    var h = new URLSearchParams(location.hash.slice(1));
    b.init = h.get('tgWebAppData') || ''; b.platform = h.get('tgWebAppPlatform') || '';
    if (!b.init) { var o = JSON.parse(sessionStorage.getItem('__telegram__initParams') || '{}') || {}; b.init = o.tgWebAppData || ''; b.platform = b.platform || o.tgWebAppPlatform || ''; }
  } catch (e) {}
  try { b.sp = new URLSearchParams(b.init).get('start_param') || ''; } catch (e) { b.sp = ''; }
  try { b.uid = String(JSON.parse(new URLSearchParams(b.init).get('user') || '{}').id || ''); } catch (e) { b.uid = ''; }
  b.post = function (path, extra, ms) {
    var d = { initData: b.init }, c = window.AbortController ? new AbortController() : null, k;
    if (extra) for (k in extra) d[k] = extra[k];
    var t = c && setTimeout(function () { c.abort(); }, ms || 30000);
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d), signal: c ? c.signal : undefined })
      .then(function (r) { return r.json(); }).then(function (j) { clearTimeout(t); return j; }, function (e) { clearTimeout(t); throw e; });
  };
  b.ask = function () {
    var ref = { ref: /^r_[A-Za-z0-9]{3,20}$/.test(b.sp) ? b.sp : '' };
    return b.post('/api/app/me', ref, 12000).catch(function () { return b.post('/api/app/me', ref, 15000); });
  };
  b.me = b.ask(); b.me.catch(function () {});
  /* tell Telegram the page is there, without its script */
  try { var ev = function (n) { if (window.TelegramWebviewProxy) TelegramWebviewProxy.postEvent(n, '{}'); else if (window.external && 'notify' in window.external) window.external.notify(JSON.stringify({ eventType: n, eventData: {} })); else if (window.parent !== window) window.parent.postMessage(JSON.stringify({ eventType: n, eventData: {} }), 'https://web.telegram.org'); }; ev('web_app_ready'); ev('web_app_expand'); } catch (e) {}
  return b;
})();
</script>
<script async src="https://telegram.org/js/telegram-web-app.js" onload="if (window.onTg) onTg()"></script>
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
  <div class="hero hide" id="hero" aria-hidden="true"></div>
  <header class="hd">
    <svg class="lgo" viewBox="0 0 260 260" aria-hidden="true"><use href="#lg"/></svg>
    <div class="wm">Amharic Captions Pro</div>
    <div class="lang" role="group" aria-label="Language"><button type="button" id="lAm">አማ</button><button type="button" id="lEn">EN</button></div>
  </header>
  <div id="meTop"></div>
  <div id="view"><div class="sk" style="height:190px;margin-top:8px"></div><div class="sk" style="height:62px;margin-top:14px"></div><div class="sk" style="height:62px;margin-top:10px"></div></div>
</main>
<nav aria-label="Menu"><div id="nav"></div></nav>
<div class="sheet" id="sheet" role="dialog" aria-modal="true"><div class="si" id="si"></div></div>
<div class="toast" id="toast" role="status"></div>
<script>
(function () {
  var tg = null, initData = BOOT.init;
  var info = { tiktok: 'https://www.tiktok.com/@amhariccaptions', bot: 'https://t.me/AmharicCaptionsBot', site: 'https://amhariccaption.com', support: 'https://t.me/AmharicCaptionPro' };
  var data = null, plans = [], sel = 'y1', busy = false, tab = 'home', dirty = false;
  var KEEP = 'app:me:' + BOOT.uid, last = '', quotes = null, keysData = null, thread = null;
  function tgReady() {
    if (tg || !window.Telegram || !window.Telegram.WebApp) return;
    tg = window.Telegram.WebApp; if (!initData && tg.initData) { initData = BOOT.init = tg.initData; load(); }
    try { tg.ready(); tg.expand(); tg.setHeaderColor('#080d0c'); tg.setBackgroundColor('#080d0c'); if (tg.setBottomBarColor) tg.setBottomBarColor('#0a100e'); if (tg.MainButton) tg.MainButton.hide(); } catch (e) {}
    if (sheetBack) try { tg.BackButton.onClick(sheetBack); tg.BackButton.show(); } catch (e) {}
    homeIcon();
  }
  function closeApp() { try { if (tg) tg.close(); } catch (e) {} }

  /* one language at a time; Amharic first, the choice is kept */
  var lang = 'am'; try { if (localStorage.getItem('lang') === 'en') lang = 'en'; } catch (e) {}
  function T(am, en) { return lang === 'en' ? en : am; }

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; if (tag === 'button') e.type = 'button'; return e; }
  function add(p) { for (var i = 1; i < arguments.length; i++) if (arguments[i]) p.appendChild(arguments[i]); return p; }
  var ICO = {
    home: '<path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-5v-6h-4v6H5a1 1 0 0 1-1-1z"/>', tag: '<path d="M3 11V4a1 1 0 0 1 1-1h7l10 10-8 8z"/><path d="M7.5 7.5v.01"/>',
    key: '<circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.2-8.2M16 7l2 2M14 9l2 2"/>', help: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
    down: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>', play: '<path d="M7 4.5v15l12-7.5z"/>', gift: '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7M7.5 8a2.5 2.5 0 0 1 0-5C10 3 12 8 12 8s2-5 4.5-5a2.5 2.5 0 0 1 0 5"/>',
    chev: '<path d="m9 6 6 6-6 6"/>', ok: '<path d="m5 12.5 4.5 4.5L19 7.5"/>', x: '<path d="M6 6l12 12M18 6 6 18"/>', cam: '<rect x="3" y="5" width="13" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3"/>', phone: '<rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M12 8v6M9 11h6M11 18h2"/>',
    pc: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>', img: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>', send: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>', clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>', bang: '<path d="M12 6v8M12 18v.01"/>', star: '<path d="m12 4 2.4 5 5.6.8-4 3.9.9 5.5L12 16.6 7.1 19.2l.9-5.5-4-3.9 5.6-.8z"/>', globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>'
  };
  function ic(n, s, w) { var d = document.createElement('div'); d.innerHTML = '<svg width="' + (s || 22) + '" height="' + (s || 22) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (w || 1.9) + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICO[n] + '</svg>'; return d.firstChild; }
  function money(n) { return Number(n).toLocaleString('en-US'); }
  function birr(n) { return money(n) + T(' ብር', ' birr'); }
  function toast(t) { var x = $('toast'); x.textContent = t; x.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(function () { x.classList.remove('on'); }, 2600); }
  function buzz(k) { try { tg.HapticFeedback.impactOccurred(k || 'light'); } catch (e) {} }
  function good() { try { tg.HapticFeedback.notificationOccurred('success'); } catch (e) {} }
  function openTg(u) { if (tg && tg.openTelegramLink) tg.openTelegramLink(u); else location.href = u; }
  function openWeb(u) { if (tg && tg.openLink) tg.openLink(u); else location.href = u; }
  function again() { return T('እንደገና ይሞክሩ', 'Please try again'); }
  function net() { return T('ኢንተርኔትዎን ይፈትሹ', 'Check your internet connection'); }
  function btn(cls, text, fn, icon) { var b = el('button', 'btn ' + cls); if (icon) b.appendChild(ic(icon, 20, 2.1)); b.appendChild(el('span', null, text)); b.onclick = fn; return b; }
  function row(icon, text, sub, fn, badge) {
    var r = el('button', 'row'); r.appendChild(ic(icon)); var t = el('span', 't', text); if (sub) t.appendChild(el('small', null, sub)); r.appendChild(t);
    if (badge) r.appendChild(el('span', 'nb', String(badge))); var c = ic('chev', 18); c.setAttribute('class', 'chev'); r.appendChild(c); r.onclick = fn; return r;
  }
  function rows() { var b = el('div', 'rows'); for (var i = 0; i < arguments.length; i++) if (arguments[i]) b.appendChild(arguments[i]); return b; }
  function sec(title, sub) { var s = el('section', 'sec'); if (title) s.appendChild(el('h2', null, title)); if (sub) s.appendChild(el('div', 'h2s', sub)); return s; }

  var startOf = { buy: '', gift: 'gift', dl: 'dl', mykey: '', faq: '', share: '' };
  function act(a, plan) {
    if (busy) return; buzz('medium');
    if (!initData) { openTg(info.bot + (startOf[a] ? '?start=' + startOf[a] : '')); return; }
    busy = true; toast(T('ትንሽ ይጠብቁ…', 'One moment…'));
    api('/api/app/act', { act: a, plan: plan || '' }).then(function (j) {
      busy = false;
      if (j && j.ok) { good(); closeApp(); } else if (j && j.error === 'nochat') toChat(a, plan); else toast(again());
    }).catch(function () { busy = false; toast(net()); });
  }
  function toChat(a, plan) { openTg(info.bot + '?start=app_' + a + (plan ? '_' + plan : '')); closeApp(); }

  /* ---------- screens over the page ---------- */
  var sheetPoll = null, sheetBack = null, lastFocus = null;
  function api(path, extra) { return BOOT.post(path, extra); }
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
  function copy(text, done) {
    function old() { var a = document.createElement('textarea'); a.value = text; a.style.cssText = 'position:fixed;opacity:0'; document.body.appendChild(a); a.select(); var ok = false; try { ok = document.execCommand('copy'); } catch (e) {} document.body.removeChild(a); done(ok); }
    try { navigator.clipboard.writeText(text).then(function () { done(true); }, old); } catch (e) { old(); }
  }
  function copyBtn(text) {
    var b = el('button', 'cp', T('ቅዳ', 'Copy'));
    b.onclick = function () { buzz(); copy(text, function (ok) { if (!ok) { toast(text); return; } b.textContent = T('ተቀዳ', 'Copied'); b.className = 'cp ok'; setTimeout(function () { b.textContent = T('ቅዳ', 'Copy'); b.className = 'cp'; }, 1600); }); };
    return b;
  }
  function closeSheet() {
    if (sheetPoll) { clearInterval(sheetPoll); sheetPoll = null; }
    $('sheet').classList.remove('on'); document.body.style.overflow = '';
    try { tg.BackButton.hide(); if (sheetBack) tg.BackButton.offClick(sheetBack); } catch (e) {}
    sheetBack = null;
    try { if (lastFocus) lastFocus.focus({ preventScroll: true }); } catch (e) {}
    if (dirty) { dirty = false; if (data && !data.wait) render(); load(); }
  }
  function sheet(title) {
    if (sheetPoll) { clearInterval(sheetPoll); sheetPoll = null; }
    if (!$('sheet').classList.contains('on')) lastFocus = document.activeElement;
    var si = $('si'); si.textContent = '';
    var top = el('div', 'stop'); top.appendChild(el('h3', null, title));
    var x = el('button', 'x'); x.setAttribute('aria-label', T('ዝጋ', 'Close')); x.appendChild(ic('x')); x.onclick = closeSheet; top.appendChild(x);
    si.appendChild(top);
    var body = el('div'); si.appendChild(body);
    $('sheet').scrollTop = 0; $('sheet').classList.add('on'); document.body.style.overflow = 'hidden';
    var was = sheetBack; sheetBack = closeSheet;
    try { if (was) tg.BackButton.offClick(was); tg.BackButton.onClick(sheetBack); tg.BackButton.show(); } catch (e) {}
    return body;
  }
  function loading(body) { body.textContent = ''; body.appendChild(el('div', 'sk')).style.height = '120px'; var b = body.appendChild(el('div', 'sk')); b.style.height = '64px'; b.style.marginTop = '12px'; }
  function failed(body, retry) {
    body.textContent = '';
    var r = el('div', 'stt'); add(r.appendChild(el('div', 'ring bad')), ic('bang', 34, 2.2));
    add(r, el('h4', null, T('አልተከፈተም', 'This did not open')), el('p', null, T('ኢንተርኔትዎን ይፈትሹና እንደገና ይሞክሩ።', 'Check your internet connection and try again.'))); body.appendChild(r);
    var b = btn('p', again(), retry); b.style.marginTop = '20px'; body.appendChild(b);
  }

  /* ---------- pay ---------- */
  function planOf(k) { return plans.filter(function (p) { return p.k === k; })[0]; }
  function checkout(plan, gift, other) {
    if (!initData) { act(gift ? 'gift' : 'buy', plan); return; }
    buzz('medium');
    var body = sheet(gift ? T('በስጦታ ይስጡ', 'Give as a gift') : T('ክፍያ', 'Payment'));
    var ask = { plan: plan, gift: gift ? 1 : 0, other: other ? 1 : 0 }, pre = !other && quotes && quotes[plan + (gift ? 1 : 0)];
    function again2() { failed(body, function () { checkout(plan, gift, other); }); }
    if (pre) {
      draw(pre);   /* the order itself is still booked with the price the server says now */
      api('/api/app/quote', ask).then(function (q) { if (q && q.ok && q.amount !== pre.amount && body.parentNode && !body.querySelector('.upl')) draw(q); }).catch(function () {});
      return;
    }
    loading(body);
    api('/api/app/quote', ask).then(function (q) { if (q && q.ok) draw(q); else again2(); }).catch(again2);
    function draw(q) {
      body.textContent = '';
      var bill = el('div', 'bill'), wh = el('div', null, T(q.label.am, q.label.en)), a = el('span', 'amt', money(q.amount)); a.appendChild(el('small', null, T('ብር', 'birr')));
      wh.appendChild(el('small', null, gift ? T('ጓደኛዎ ካነቃው ቀን ጀምሮ', 'From the day your friend activates it') : q.renew && !q.renew.ended ? T('ባለዎት ቀን ላይ ይጨመራል', 'Added to the days you have') : T('ካረጋገጥን ቀን ጀምሮ', 'From the day we confirm it')));
      add(body, add(bill, wh, a));
      if (q.discount) body.appendChild(el('div', 'ln', q.discount === 'friend' ? T('የጓደኛ ቅናሽ ተቀንሷል፤ ዋጋው ' + birr(q.full) + ' ነበር', 'Your friend’s discount is taken off; it was ' + birr(q.full)) : T('ቀድሞ የከፈሉት ተቀንሷል', 'What you already paid is taken off')));
      if (q.renew) {
        var rn = el('div', 'rnw');
        rn.appendChild(el('b', null, q.renew.ended ? T('ፈቃድዎን ያድሳል', 'Renews your license') : T('ፈቃድዎን ያራዝማል', 'Extends your license')));
        rn.appendChild(el('span', null, T('ኮምፒውተር ', 'Computer ') + q.renew.mid8 + '. ' + T('ምንም ኮድ አይጻፉም፤ ፕሮግራሙ በራሱ ይታደሳል።', 'Nothing to type: the program updates by itself.')));
        if (q.renew.bonus) rn.appendChild(el('div', 'bon', T('ከማብቃቱ በፊት ስላደሱ +' + q.renew.bonus + ' ነጻ ቀን', '+' + q.renew.bonus + ' free days for renewing early')));
        var oth = el('button', 'lk', T('ለሌላ ኮምፒውተር ነው?', 'Is it for another computer?')); oth.onclick = function () { checkout(plan, false, true); }; rn.appendChild(oth);
        body.appendChild(rn);
      } else if (q.other) body.appendChild(el('div', 'ln', T('ለአዲስ ኮምፒውተር፤ የማግበሪያ ኮድ ያገኛሉ', 'For a new computer: you get an activation code')));
      function stp(n, t) { var s = el('div', 'step'); s.appendChild(el('i', null, n)); s.appendChild(el('span', null, t)); body.appendChild(s); }
      stp('1', T('ባንክ ይምረጡና ያስተላልፉ', 'Choose a bank and transfer'));
      var bks = el('div', 'bks'), bank = el('div', 'bank'), at = 0; try { at = Math.min(q.accounts.length - 1, +localStorage.getItem('bank') || 0); } catch (e) {}
      function line(label, text, copyText, cls) { var d = el('div'), p = el('p', cls || '', null); p.appendChild(el('small', null, label)); p.appendChild(document.createTextNode(text)); d.appendChild(p); if (copyText) d.appendChild(copyBtn(copyText)); return d; }
      function pickBank(n) {
        at = n; try { localStorage.setItem('bank', n); } catch (e) {} bank.textContent = ''; var ac = q.accounts[n];
        for (var i = 0; i < bks.childNodes.length; i++) { bks.childNodes[i].className = i === n ? 'on' : ''; bks.childNodes[i].setAttribute('aria-pressed', i === n); }
        add(bank, line(T('የሂሳብ ቁጥር', 'Account number'), ac.number, ac.number, 'no'), line(T('የሂሳቡ ስም', 'Account name'), q.name), line(T('መጠን', 'Amount'), birr(q.amount), String(q.amount)));
      }
      q.accounts.forEach(function (ac, n) { var b = el('button', '', ac.bank); b.onclick = function () { buzz(); pickBank(n); }; bks.appendChild(b); });
      if (q.accounts.length > 1) body.appendChild(bks); body.appendChild(bank); pickBank(at);
      body.appendChild(el('div', 'note', T('ከዚህ ውጭ ለሌላ ስም በጭራሽ አይክፈሉ።', 'Never pay any other name.')));
      stp('2', T('የክፍያውን ስክሪንሾት ይላኩ', 'Send the payment screenshot'));
      body.appendChild(el('div', 'note', T('ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ እናረጋግጣለን። ኮዱ እዚሁ ይደርስዎታል።', 'We usually confirm within a few hours. Your code arrives right here.'))).style.marginTop = '-4px';
      var zone = el('div'); zone.style.display = 'contents'; body.appendChild(zone);
      function pick() {
        zone.textContent = '';
        var f = el('div', 'fin'), d = el('label', 'btn p'), inp = el('input'); inp.type = 'file'; inp.accept = 'image/*';
        add(f, add(d, ic('img', 21, 2), el('span', null, T('ከፍያለሁ፣ ስክሪንሾት ልምረጥ', 'I paid: choose the screenshot')), inp));
        inp.onchange = function () { if (inp.files && inp.files[0]) shrink(inp.files[0], ready); };
        zone.appendChild(f);
      }
      function ready(img) {
        zone.textContent = ''; setTimeout(function () { box.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 60);
        var box = el('div', 'upl'); var im = el('img'); im.src = img; im.alt = ''; box.appendChild(im);
        var ov = el('div', 'ov'); ov.appendChild(el('div', 'chk', '✓')); box.appendChild(ov); zone.appendChild(box);
        var prog = el('div'); zone.appendChild(prog);
        var send = el('button', 'btn p', T('ላክ', 'Send')); send.style.marginTop = '14px';
        var other2 = el('button', 'btn s', T('ሌላ ምስል ምረጥ', 'Choose another picture')); other2.onclick = pick;
        function idle(msg) {
          box.className = 'upl'; prog.textContent = ''; send.className = 'btn p'; other2.className = 'btn s';
          if (msg) { prog.appendChild(el('div', 'err', msg)); send.textContent = T('እንደገና ላክ', 'Send again'); }
        }
        send.onclick = function () {
          buzz('medium');
          box.className = 'upl busy'; send.className = 'btn p hide'; other2.className = 'btn s hide'; prog.textContent = '';
          var bar = el('div', 'pbar'); var fill = el('i'); bar.appendChild(fill);
          var rw = el('div', 'pst'); var lab = el('b', null, T('በመላክ ላይ', 'Sending')); var pct = el('span', null, '0%'); rw.appendChild(lab); rw.appendChild(pct);
          prog.appendChild(bar); prog.appendChild(rw); var hint = el('div', 'phint', T('ጥቂት ሰከንዶች ብቻ፤ አፑን አይዝጉ', 'A few seconds; keep the app open')); prog.appendChild(hint);
          upload('/api/app/pay', { image: img, plan: q.plan, gift: gift ? 1 : 0, other: q.other ? 1 : 0 }, function (f) {
            var n = Math.round(f * 100); fill.style.width = n + '%'; pct.textContent = n + '%';
            if (n >= 100) { bar.className = 'pbar wait'; lab.textContent = T('ትዕዛዝዎን በመመዝገብ ላይ', 'Booking your order'); pct.textContent = ''; }
          }).then(function (j) {
            if (j && j.ok) {
              dirty = true; quotes = null; fill.style.width = '100%'; bar.className = 'pbar'; box.className = 'upl busy done'; lab.textContent = T('ደርሷል', 'Received'); pct.textContent = ''; hint.textContent = '';
              good(); setTimeout(function () { showOrder(j.order); }, 900); return;
            }
            if (j && j.error === 'nochat') { toChat(gift ? 'gift' : 'buy', q.plan); return; }
            idle(j && j.error === 'throttled' ? T('ብዙ ጊዜ ተልኳል፤ ጥቂት ደቂቃ ይጠብቁ', 'Sent too often: wait a few minutes') : (j && j.error === 'image' ? T('ይህ ምስል አልተከፈተም፤ ሌላ ይምረጡ', 'This picture could not be read: choose another') : T('አልተላከም፤ እንደገና ይሞክሩ', 'Not sent: please try again')));
          }).catch(function () { idle(T('አልተላከም፤ ኢንተርኔትዎን ይፈትሹና እንደገና ይላኩ', 'Not sent: check your internet and send again')); });
        };
        zone.appendChild(send); zone.appendChild(other2);
      }
      pick();
      body.appendChild(el('div', 'note', T('ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ እናረጋግጣለን። ክፍያው በራሱ አይደገምም።', 'We usually confirm within a few hours. It never charges again by itself.')));
    }
  }
  /* what this person would pay for each plan: asked when they come to the prices */
  function askPrices() {
    if (!initData || quotes || askPrices.on) return; askPrices.on = true;
    api('/api/app/quote', { peek: 1 }).then(function (j) { askPrices.on = false; if (j && j.ok) { quotes = j.q; if (pricePage.draw) pricePage.draw(); } }).catch(function () { askPrices.on = false; });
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
      im.onerror = function () { toast(T('ምስል ይምረጡ', 'Choose a picture')); };
      im.src = rd.result;
    };
    rd.readAsDataURL(file);
  }
  function showOrder(o) {
    var body = sheet(T('ትዕዛዝዎ', 'Your order'));
    drawOrder(body, o);
    if (o && o.status === 'pending') sheetPoll = setInterval(function () {
      api('/api/app/order').then(function (j) { if (j && j.ok && j.order && j.order.status !== 'pending') { clearInterval(sheetPoll); sheetPoll = null; dirty = true; body.textContent = ''; drawOrder(body, j.order); good(); } });
    }, 15000);
  }
  function drawOrder(body, o) {
    var r = el('div', 'stt');
    if (!o) { r.appendChild(el('p', null, T('ትዕዛዝ የለም', 'No order yet'))); body.appendChild(r); return; }
    function fact(k, v) { var d = el('div'); d.appendChild(el('span', null, k)); d.appendChild(el('b', null, v)); return d; }
    var facts = el('div', 'facts');
    facts.appendChild(fact(T('ትዕዛዝ', 'Order'), '#' + o.id)); facts.appendChild(fact(T('ፕላን', 'Plan'), T(o.label.am, o.label.en) + (o.gift ? T(' · ስጦታ', ' · gift') : '')));
    if (o.amount) facts.appendChild(fact(T('መጠን', 'Amount'), birr(o.amount)));
    if (o.status === 'pending') {
      add(r.appendChild(el('div', 'ring wt spin')), ic('clock', 34, 1.8));
      add(r, el('h4', null, T('ክፍያዎ ደርሶናል', 'We got your payment')), el('p', null, T('በማረጋገጥ ላይ ነን። ብዙ ጊዜ ጥቂት ሰዓታት ይወስዳል። አፑን መዝጋት ይችላሉ፤ በቻቱም እናሳውቅዎታለን።', 'We are checking it, usually within a few hours. You can close the app: we tell you in the chat too.')));
      facts.appendChild(fact(T('ተራዎ', 'Your turn'), '#' + (o.pos || 1)));
      r.appendChild(facts); body.appendChild(r);
      var d0 = btn('p', T('እስከዚያው ፕሮግራሙን ያውርዱ', 'Download the program meanwhile'), download, 'down'); d0.style.marginTop = '18px'; body.appendChild(d0);
    } else if (o.status === 'approved') {
      add(r.appendChild(el('div', 'ring')), ic('ok', 38, 2.4));
      r.appendChild(el('h4', null, T('ተረጋግጧል', 'Confirmed')));
      if (o.code && !o.used) {
        r.appendChild(el('p', null, o.gift ? T('ይህን የስጦታ ኮድ ለጓደኛዎ ይላኩ።', 'Send this gift code to your friend.') : T('በፕሮግራሙ «የፈቃድ ቁልፍ» ላይ ይለጥፉና «አግብር» ይጫኑ።', 'Paste it into License key in the program and press Activate.')));
        var cb = el('div', 'codebox'); cb.appendChild(el('code', null, o.code)); cb.appendChild(copyBtn(o.code)); r.appendChild(cb);
      } else r.appendChild(el('p', null, o.code ? T('ኮዱ ነቅቷል።', 'The code is activated.') : T('ፕሮግራሙን ይክፈቱ፤ በራሱ ይታደሳል።', 'Open the program: it updates by itself.')));
      r.appendChild(facts); body.appendChild(r);
      if (!o.gift) { var dl = btn('p', T('ፕሮግራሙን ያውርዱ', 'Download the program'), download, 'down'); dl.style.marginTop = '18px'; body.appendChild(dl); }
    } else {
      add(r.appendChild(el('div', 'ring bad')), ic('bang', 34, 2.2));
      add(r, el('h4', null, T('ክፍያውን ማረጋገጥ አልቻልንም', 'We could not confirm it')), el('p', null, T('ያናግሩን፤ አብረን እናስተካክለዋለን።', 'Talk to us and we will sort it out.')), facts); body.appendChild(r);
      var h = btn('p', T('ያናግሩን', 'Talk to us'), support, 'help'); h.style.marginTop = '18px'; body.appendChild(h);
    }
    body.appendChild(btn('s', T('ዝጋ', 'Close'), closeSheet));
  }

  /* ---------- my key ---------- */
  function keysPage(v) {
    var body = el('div'); v.appendChild(body);
    if (!initData) { body.appendChild(btn('p', T('በቴሌግራም ይክፈቱ', 'Open in Telegram'), function () { act('mykey'); })); return; }
    function go() {
      if (keysData) draw(keysData); else loading(body);
      api('/api/app/keys').then(function (j) {
        if (!j || !j.ok) { if (!keysData) failed(body, go); return; }
        var same = keysData && JSON.stringify(keysData) === JSON.stringify(j); keysData = j; if (!same) draw(j);
      }).catch(function () { if (!keysData) failed(body, go); });
    }
    function draw(j) {
        body.textContent = '';
        var any = false;
        function card(title, sub, code, cls) {
          var k = el('div', 'kc' + (cls || '')); k.appendChild(el('h4', null, title)); if (sub) k.appendChild(el('div', 'sub', sub));
          if (code) { var kv = el('div', 'kv'); kv.appendChild(el('code', null, code)); kv.appendChild(copyBtn(code)); k.appendChild(kv); }
          body.appendChild(k); return k;
        }
        (j.codes || []).forEach(function (c) { any = true; card(T('የማግበሪያ ኮድ', 'Activation code'), T('በፕሮግራሙ «የፈቃድ ቁልፍ» ላይ ይለጥፉና «አግብር» ይጫኑ', 'Paste it into License key in the program, then press Activate'), c); });
        (j.licenses || []).forEach(function (l) {
          any = true;
          var k = card(l.active ? (l.forever ? T('ፈቃድዎ ለዘለቄታው ነው', 'Your license is forever') : T(l.daysLeft + ' ቀን ቀርቷል', l.daysLeft + ' days left')) : T('ፈቃድዎ አብቅቷል', 'Your license has ended'),
            T('ኮምፒውተር ', 'Computer ') + String(l.mid).slice(0, 8) + (l.until ? T(' · እስከ ', l.active ? ' · until ' : ' · ended ') + l.until : ''), l.key, l.active ? '' : ' off');
          if (!l.forever && (!l.active || l.daysLeft <= 7)) k.appendChild(btn('p', T('ያድሱ', 'Renew'), function () { checkout('y1', false); }));
        });
        (j.gifts || []).forEach(function (c) { card(T('የስጦታ ኮድ', 'Gift code'), T('ለጓደኛዎ ይላኩ፤ በፕሮግራሙ ላይ ያስገባዋል', 'Send it to your friend: they paste it into the program'), c); });
        if (!any) {
          var e = el('div', 'stt'); add(e.appendChild(el('div', 'ring')), ic('key', 34, 1.8));
          add(e, el('h4', null, T('እስካሁን ቁልፍ የለም', 'No key yet')), el('p', null, T('ክፍያዎ እንደተረጋገጠ ኮዱ እዚህ ይታያል። ለነጻ ሙከራው ቁልፍ አያስፈልግም።', 'Your code appears here as soon as your payment is confirmed. The free trial needs no key.')));
          e.style.marginBottom = '22px'; body.appendChild(e); body.appendChild(btn('p', T('ዋጋዎችን ይመልከቱ', 'See the prices'), function () { show('price'); }));
        }
        body.appendChild(linkBox());
    }
    keysPage.go = go; go();
  }
  function keys() { closeSheet(); show('key'); }
  /* a key from a gift: link it to this Telegram account */
  function linkBox() {
    var w = el('div', 'lnk');
    var h = el('button', 'lk', T('ሌላ ቁልፍ አለዎት? እዚህ ያክሉት', 'Have another key? Add it here'));
    var form = el('div', 'hide');
    var inp = el('input'); inp.placeholder = 'AMH-XXXX-XXXX-…'; inp.autocomplete = 'off'; inp.spellcheck = false; inp.setAttribute('autocapitalize', 'characters'); inp.setAttribute('aria-label', T('ቁልፍ', 'Key'));
    var err = el('div', 'err'); var go = el('button', 'btn s', T('ያክሉ', 'Add'));
    add(form, inp, err, go); add(w, h, form);
    h.onclick = function () { buzz(); form.className = ''; h.className = 'hide'; inp.focus(); };
    go.onclick = function () {
      var v = inp.value.trim(); if (!v) { inp.focus(); return; }
      go.disabled = true; go.textContent = T('በማረጋገጥ ላይ…', 'Checking…'); err.textContent = '';
      function idle() { go.disabled = false; go.textContent = T('ያክሉ', 'Add'); }
      api('/api/app/claim', { key: v }).then(function (j) {
        idle();
        if (j && j.ok) { good(); toast(T('ቁልፉ ተጨምሯል', 'Key added')); quotes = null; load(); if (keysPage.go) keysPage.go(); return; }
        var e = j && j.error;
        err.textContent = e === 'format' ? T('ይህ ቁልፍ አይመስልም። በ AMH- የሚጀምረውን ሙሉ ቁልፍ ይለጥፉ።', 'That is not a key. Paste the whole key that starts with AMH-.')
          : e === 'taken' ? T('ይህ ቁልፍ በሌላ የቴሌግራም አካውንት ተመዝግቧል። ያናግሩን።', 'This key belongs to another Telegram account. Talk to us.')
          : e === 'throttled' ? T('ብዙ ጊዜ ተሞክሯል፤ ትንሽ ይጠብቁ።', 'Too many tries: wait a little.')
          : T('ቁልፉ አልተገኘም። ይፈትሹት ወይም ያናግሩን።', 'We could not find this key. Check it, or talk to us.');
      }).catch(function () { idle(); err.textContent = net(); });
    };
    return w;
  }

  /* ---------- guide videos: played in the app; over 20 MB (or if it cannot play), sent to the chat ---------- */
  var VN = { install: ['እንዴት እንደሚጫን', 'How to install'], premiere: ['በPremiere እና After Effects', 'In Premiere and After Effects'], capcut: ['በCapCut', 'In CapCut'], davinci: ['በDaVinci Resolve', 'In DaVinci Resolve'] };
  function vName(v) { var n = VN[v.k]; return n ? T(n[0], n[1]) : v.label; }
  function vidOf(k) { return (info.videos || []).filter(function (v) { return v.k === k; })[0]; }
  function mmss(d) { return Math.floor(d / 60) + ':' + ('0' + (d % 60)).slice(-2); }
  function toChatVid(box, v) {
    box.textContent = '';
    var b = btn('p', T('በቻቱ ይመልከቱ', 'Watch it in the chat'), function () {
      buzz('medium'); b.disabled = true;
      api('/api/app/act', { act: 'vid', t: v.k }).then(function (j) {
        if (j && j.error === 'nochat') { openTg(info.bot); return; }
        b.disabled = false; toast(j && j.ok ? T('ወደ ቻትዎ ተልኳል', 'Sent to your chat') : again());
      }).catch(function () { b.disabled = false; toast(net()); });
    }, 'play');
    box.appendChild(b);
  }
  function player(v) {
    var box = el('div');
    if (!v.play) { toChatVid(box, v); return box; }
    var vd = document.createElement('video');
    vd.className = 'vid'; vd.controls = true; vd.preload = 'metadata'; vd.setAttribute('playsinline', ''); vd.src = '/v/' + v.k + '.mp4';
    vd.onerror = function () { toChatVid(box, v); };
    box.appendChild(vd);
    return box;
  }
  function guide(k) {
    buzz();
    var v = vidOf(k) || (info.videos || [])[0]; if (!v) { openWeb(info.site + '/install'); return; }
    var body = sheet(vName(v));
    body.appendChild(player(v));
    var more = (info.videos || []).filter(function (x) { return x.k !== v.k; });
    if (more.length) {
      body.appendChild(el('div', 'vmore', T('ሌሎች ቪዲዮዎች', 'More videos')));
      var g = el('div', 'rows'); more.forEach(function (x) { g.appendChild(row('play', vName(x), x.dur ? mmss(x.dur) : '', function () { guide(x.k); })); }); body.appendChild(g);
    }
  }

  /* ---------- talk to us: the question goes to us in the bot; the answer comes back here (and to the chat) ---------- */
  function sp0() { return BOOT.sp || (tg && tg.initDataUnsafe && tg.initDataUnsafe.start_param) || ''; }
  function support() {
    if (!initData) { openTg(info.support); return; }
    buzz();
    if (data && data.me && data.me.unread) { data.me.unread = 0; dirty = true; nav(); }
    var CHIPS = [T('መጫን አልቻልኩም', 'I cannot install it'), T('ቁልፌ አልሰራም', 'My key does not work'), T('ከፍያለሁ፤ ኮዱ የት ነው?', 'I paid. Where is my code?')];
    var body = sheet(T('ያናግሩን', 'Talk to us'));
    var list = el('div', 'chat'); body.appendChild(list);
    var att = el('div', 'att hide'); body.appendChild(att);
    var cmp = el('div', 'cmp');
    var pic = el('label', 'ib'); pic.setAttribute('aria-label', T('ስክሪንሾት ያያይዙ', 'Add a screenshot')); pic.appendChild(ic('img', 20));
    var fin = el('input'); fin.type = 'file'; fin.accept = 'image/*'; fin.style.display = 'none'; pic.appendChild(fin);
    var ta = document.createElement('textarea'); ta.rows = 1; ta.maxLength = 2000; ta.placeholder = T('መልእክት ይጻፉ', 'Write a message');
    var go = el('button', 'ib send'); go.setAttribute('aria-label', T('ላክ', 'Send')); go.appendChild(ic('send', 20, 2.2));
    cmp.appendChild(pic); cmp.appendChild(ta); cmp.appendChild(go); body.appendChild(cmp);
    var img = null, lastId = -1;
    ta.oninput = function () { ta.style.height = 'auto'; ta.style.height = Math.min(120, ta.scrollHeight + 2) + 'px'; };
    fin.onchange = function () {
      if (!fin.files || !fin.files[0]) return;
      shrink(fin.files[0], function (d) {
        img = d; att.textContent = ''; att.className = 'att';
        var im = el('img'); im.src = d; im.alt = ''; att.appendChild(im); att.appendChild(el('span', null, T('ስክሪንሾት ተያይዟል', 'Screenshot added')));
        var x = el('button', 'x'); x.setAttribute('aria-label', T('አስወግድ', 'Remove')); x.appendChild(ic('x', 18)); x.onclick = function () { img = null; att.className = 'att hide'; fin.value = ''; }; att.appendChild(x);
      });
    };
    function hhmm(t) { var d = new Date(t); return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2); }
    function bubble(m, pending) {
      var b = el('div', 'bub ' + (m.dir === 'in' ? 'me' : 'us'));
      if (m.photo) b.appendChild(el('div', null, T('ስክሪንሾት', 'Screenshot')));
      if (m.text) b.appendChild(el('div', null, m.text));
      if (pending || m.at) b.appendChild(el('small', null, pending ? T('በመላክ ላይ…', 'Sending…') : hhmm(m.at)));
      return b;
    }
    function bottom() { var sh = $('sheet'); sh.scrollTop = sh.scrollHeight; }
    function draw(msgs, force) {
      var top = msgs.length ? msgs[msgs.length - 1].id : 0;
      if (!force && top === lastId) return;
      lastId = top; if (msgs.length) thread = msgs; list.textContent = '';
      list.appendChild(bubble({ dir: 'out', text: T('ሰላም! እንዴት ልንረዳዎ እንችላለን? ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ እንመልሳለን።', 'Hello! How can we help? We usually answer within a few hours.') }));
      if (!msgs.length) {
        var ch = el('div', 'chips');
        CHIPS.forEach(function (c) { var b = el('button', 'chip', c); b.onclick = function () { buzz(); ta.value = c; ta.oninput(); ta.focus(); }; ch.appendChild(b); });
        list.appendChild(ch);
      }
      msgs.forEach(function (m) { list.appendChild(bubble(m)); });
      if (msgs.length && msgs[msgs.length - 1].dir === 'in') list.appendChild(el('div', 'wait', T('ደርሶናል። መልሱ እዚህና በቻትዎ ይመጣል።', 'Received. The answer comes here and in your chat.')));
      bottom();
    }
    function pull() { api('/api/app/thread').then(function (j) { if (j && j.ok) draw(j.msgs || []); }).catch(function () {}); }
    go.onclick = function () {
      var t = ta.value.trim();
      if (!t && !img) { ta.focus(); return; }
      buzz('medium'); go.disabled = true;
      var ch = list.querySelector('.chips'); if (ch) ch.parentNode.removeChild(ch);
      var w = list.querySelector('.wait'); if (w) w.parentNode.removeChild(w);
      var pb = bubble({ dir: 'in', text: t, photo: !!img }, true); list.appendChild(pb); bottom();
      api('/api/app/support', { text: t, image: img || '' }).then(function (j) {
        go.disabled = false;
        if (j && j.ok) { ta.value = ''; ta.oninput(); img = null; att.className = 'att hide'; fin.value = ''; draw(j.msgs || [], true); good(); return; }
        pb.parentNode.removeChild(pb);
        toast(j && j.error === 'throttled' ? T('ብዙ መልእክት ተልኳል፤ ትንሽ ይጠብቁ', 'Too many messages: wait a little') : T('አልተላከም፤ እንደገና ይሞክሩ', 'Not sent: please try again'));
      }).catch(function () { go.disabled = false; if (pb.parentNode) pb.parentNode.removeChild(pb); toast(net()); });
    };
    draw(thread || [], true); pull();
    sheetPoll = setInterval(pull, 6000);
  }

  /* ---------- download. On a computer it downloads right here (Telegram's own download
     box, Bot API 8.0; older Telegram: the browser). On a phone the program is
     no use, so the file goes to the Telegram chat, which opens on the computer. ---------- */
  var DL_T = [['win-x64', 'Windows', 'Windows 10 / 11'], ['mac-arm64', 'Mac · M1–M4', 'MacBook, iMac · 2020+'], ['mac-x64', 'Mac · Intel', '–2020']];
  function onComputer() {
    var p = (tg && tg.platform !== 'unknown' && tg.platform) || BOOT.platform || '';
    if (p) return /^(tdesktop|macos|weba|webk|web|unigram)$/.test(p);
    return !/Android|iPhone|iPad/i.test(navigator.userAgent);
  }
  function dlDone(body, t, title, first) {
    try { localStorage.setItem('gs_dl', '1'); } catch (e) {} dirty = true;
    var mac = t.indexOf('mac') === 0;
    body.textContent = '';
    var r = el('div', 'stt'); add(r.appendChild(el('div', 'ring')), ic('ok', 38, 2.4)); r.appendChild(el('h4', null, title)); body.appendChild(r);
    var st = el('div', 'how'); st.style.marginTop = '20px';
    [first, mac ? T('ዚፑን ይክፈቱ፣ Install.command ላይ Right-click → Open', 'Open the zip, right-click Install.command → Open') : T('ፋይሉ ላይ Right-click → Extract All፣ ከዚያ Install.cmd ን ይክፈቱ', 'Right-click the file → Extract All, then open Install.cmd'),
      T('ዴስክቶፕ ላይ «Amharic Captions Studio» ን ይክፈቱ', 'Open “Amharic Captions Studio” on your desktop')].forEach(function (x, i) { var d = el('div'); d.appendChild(el('i', null, String(i + 1))); d.appendChild(el('b', null, x)); st.appendChild(d); });
    body.appendChild(st);
    var iv = vidOf('install');
    if (iv) { var h = el('div', 'vh'); h.appendChild(el('b', null, vName(iv))); if (iv.dur) h.appendChild(el('span', null, mmss(iv.dur))); body.appendChild(h); body.appendChild(player(iv)); }
    body.appendChild(btn('s', T('ገባኝ', 'Got it'), closeSheet));
  }
  function osRow(label, sub, tagText) {
    var c = el('button', 'os'); var t = el('div'); var b = el('b', null, label); if (tagText) b.appendChild(el('span', 'here', tagText));
    t.appendChild(b); t.appendChild(el('small', null, sub)); c.appendChild(t); c.appendChild(ic('down')); return c;
  }
  function download() {
    buzz();
    var body = sheet(T('ፕሮግራሙን ያውርዱ', 'Download the program'));
    if (onComputer()) dlHere(body); else dlPhone(body);
  }
  function dlHere(body) {
    body.appendChild(el('div', 'ps', T('ኮምፒውተርዎን ይምረጡ', 'Choose your computer')));
    var mac = /Mac/i.test(navigator.platform || navigator.userAgent), g = el('div', 'osel');
    (mac ? [1, 2, 0] : [0, 1, 2]).forEach(function (n, k) {
      var d = DL_T[n], c = osRow(d[1], d[2], k === 0 ? T('ይህ ኮምፒውተር', 'This one') : '');
      c.onclick = function () {
        buzz('medium');
        var name = 'amharic-captions-' + d[0] + '.zip', url = location.origin + '/dl/' + name;
        var done = function () { dlDone(body, d[0], T('ማውረድ ጀምሯል', 'Downloading'), T('ሲጨርስ «Downloads» ውስጥ ያገኙታል', 'When it finishes, it is in your Downloads folder')); };
        if (tg && tg.downloadFile && tg.isVersionAtLeast && tg.isVersionAtLeast('8.0')) {
          try { tg.downloadFile({ url: url, file_name: name }, function (ok) { if (ok) done(); }); return; } catch (e) {}
        }
        openWeb(url); done();
      };
      g.appendChild(c);
    });
    body.appendChild(g);
    if (initData && (info.downloads || []).length) body.appendChild(btn('s', T('ኢንተርኔት ቀርፋፋ ነው? በቴሌግራም ይላክልኝ', 'Slow internet? Send it in Telegram'), function () { body.textContent = ''; dlChat(body); }));
  }
  function dlPhone(body) {
    var h = el('div', 'pcn'); h.appendChild(ic('pc', 34, 1.7)); var t = el('div');
    t.appendChild(el('b', null, T('ፕሮግራሙ የሚሠራው በኮምፒውተር ላይ ነው', 'The program runs on a computer')));
    t.appendChild(el('span', null, T('ኮምፒውተርዎን ይምረጡ። ፋይሉን ወደ ቻትዎ እንልካለን፤ ቴሌግራምን በኮምፒውተርዎ ሲከፍቱ ያገኙታል።', 'Choose your computer. We send the file to your chat: open Telegram on the computer and it is there.')));
    h.appendChild(t); body.appendChild(h);
    dlChat(body);
    body.appendChild(el('div', 'note', T('ወይም በኮምፒውተርዎ ብራውዘር ይህን ይክፈቱ፦', 'Or open this in the browser on your computer:')));
    var r = el('div', 'acc'); r.style.marginTop = '8px'; var bk = el('div', 'bk'); var cd = el('code', null, 'amhariccaption.com/install'); cd.style.fontSize = '15px'; bk.appendChild(cd); r.appendChild(bk); r.appendChild(copyBtn('https://amhariccaption.com/install')); body.appendChild(r);
  }
  function dlChat(body) {
    var list = info.downloads || [];
    if (!initData || !list.length) { body.appendChild(btn('p', 'amhariccaption.com/install', function () { openWeb(info.site + '/install'); })); return; }
    var g = el('div', 'osel');
    list.forEach(function (d) {
      var c = osRow(d.label.replace(/^[^A-Za-z]+/, ''), (d.mb ? d.mb + ' MB · ' : '') + T('ወደ ቻትዎ ይላካል', 'sent to your chat'), '');
      c.onclick = function () {
        buzz('medium'); c.disabled = true; c.style.opacity = '.6';
        function idle() { c.disabled = false; c.style.opacity = '1'; }
        api('/api/app/act', { act: 'dlf', t: d.t }).then(function (j) {
          if (j && j.error === 'nochat') { toChat('dl'); return; }
          if (!j || !j.ok) { idle(); toast(again()); return; }
          dlDone(body, d.t, T('ወደ ቻትዎ ተልኳል', 'Sent to your chat'), T('ቴሌግራምን በኮምፒውተርዎ ይክፈቱና ፋይሉን ያውርዱ', 'Open Telegram on your computer and download the file'));
        }).catch(function () { idle(); toast(net()); });
      };
      g.appendChild(c);
    });
    body.appendChild(g);
  }

  /* ---------- invite friends: free days for each friend who buys ---------- */
  function invite(v) {
    buzz();
    var body = sheet(T('ጓደኛ ይጋብዙ', 'Invite a friend'));
    add(body, el('div', 'ivn', v.gift ? T('1 ወር', '1 month') : T('+' + v.days.y1 + ' ቀን', '+' + v.days.y1 + ' days')), el('div', 'ln', v.gift ? T('ለማንም የሚሰጡት፣ ለእያንዳንዱ ለሚገዛ ጓደኛ', 'free to give to anyone, for every friend who buys') : T('ነጻ፣ ለእያንዳንዱ ለሚገዛ ጓደኛ', 'free, for every friend who buys')));
    var how = el('div', 'how'); how.style.margin = '24px 0';
    [T('ሊንክዎን ለጓደኛዎ ይላኩ', 'Send your link to a friend'), v.discount ? T('በ' + birr(v.discount) + ' ቅናሽ ይገዛል', 'They buy and save ' + birr(v.discount)) : T('በሊንኩ ይገዛል', 'They buy with it'),
      v.gift ? T('የ1 ወር የስጦታ ኮድ ይደርስዎታል', 'You get a 1-month gift code') : T('ነጻ ቀኖቹ በራሳቸው ይጨመራሉ', 'Your free days are added by themselves')].forEach(function (x, i) { var d = el('div'); d.appendChild(el('i', null, String(i + 1))); d.appendChild(el('b', null, x)); how.appendChild(d); });
    body.appendChild(how);
    body.appendChild(btn('p', T('ሊንኩን ያጋሩ', 'Share my link'), function () { buzz('medium'); openTg(v.share); }));
    var lk = el('div', 'acc'); lk.style.marginTop = '10px'; var bk = el('div', 'bk'); var cd = el('code', null, v.link.replace('https://', '')); cd.style.cssText = 'font-size:13px;font-weight:500'; bk.appendChild(cd); lk.appendChild(bk); lk.appendChild(copyBtn(v.link)); body.appendChild(lk);
    if (!v.gift) body.appendChild(el('div', 'note', T('1 ዓመት ከገዛ ' + v.days.y1 + ' ቀን፣ 3 ወር ' + v.days.m3 + ' ቀን፣ 1 ወር ' + v.days.m1 + ' ቀን', '1 year gives ' + v.days.y1 + ' days, 3 months ' + v.days.m3 + ', 1 month ' + v.days.m1)));
    var s = sec(T('ጓደኞችዎ', 'Your friends')); body.appendChild(s);
    if (!v.friends.length) s.appendChild(el('div', 'note', T('ሊንክዎን የከፈቱ ጓደኞች እዚህ ይታያሉ', 'Friends who open your link appear here')));
    else {
      var ls = el('div', 'ivf');
      v.friends.forEach(function (f) {
        var r = el('div', 'r'); r.appendChild(el('span', 'av', (f.name || '?').charAt(0).toUpperCase())); r.appendChild(el('span', null, f.name || T('ጓደኛ', 'A friend')));
        r.appendChild(el('span', 'st' + (f.bought ? ' ok' : ''), f.bought ? (f.days ? T('+' + f.days + ' ቀን', '+' + f.days + ' days') : (f.gift ? T('የ' + f.gift + ' ቀን ስጦታ', f.gift + '-day gift') : (f.etb ? birr(f.etb) : T('ገዝቷል', 'Bought')))) : T('ገና አልገዛም', 'Not yet')));
        ls.appendChild(r);
      });
      s.appendChild(ls);
    }
  }

  /* ---------- the four pages ---------- */
  function freeText() { return data.freeDays ? T(data.freeDays + ' ቀን በነጻ ይሞክሩ', 'Try it free for ' + data.freeDays + ' days') : data.freeMinutes ? T(data.freeMinutes + ' ደቂቃ በነጻ ይሞክሩ', 'Try ' + data.freeMinutes + ' minutes free') : T('ፕሮግራሙን ያውርዱ', 'Download the program'); }
  function news() {
    var n = info.news;
    if (!n || !n.v) return null;
    return row('star', T('አዲስ ነገር', 'What is new'), T('ስሪት ', 'Version ') + (n.latest || n.v), function () {
      buzz();
      var b = sheet(T('አዲስ ነገር', 'What is new')); b.appendChild(el('p', null, T(n.am, n.en)));
      if (n.items && n.items.length) { var h = el('div', 'inc'); n.items.forEach(function (it) { var d = el('div'); d.appendChild(ic('ok', 18, 2.4)); d.appendChild(el('span', null, T(it.am, it.en))); h.appendChild(d); }); b.appendChild(h); }
      b.appendChild(el('div', 'note', T('ለማግኘት፦ ፕሮግራሙን ይክፈቱና «አሁን አሻሽል» ይጫኑ። ፈቃድዎ እንዳለ ይቀጥላል።', 'To get it: open the program and press Update now. Your license stays the same.')));
      b.appendChild(btn('s', T('ገባኝ', 'Got it'), closeSheet));
    });
  }
  function installRow() { return row('play', T('እንዴት እንደሚጫን', 'How to install'), vidOf('install') ? T('አጭር ቪዲዮ', 'A short video') : '', function () { guide('install'); }); }
  /* the ring: how much is left. parts = days shown one by one (the free week) */
  function dial(o) {
    var d = el('div', 'dial' + (o.warn ? ' warn' : '') + (o.turn ? ' turn' : '')), R = 60, C = 2 * Math.PI * R, h = '', i, k = o.parts || 0, one = k ? C / k : 0, gap = 17;
    if (k) for (i = 0; i < k; i++) h += '<circle cx="66" cy="66" r="60" class="' + (i < o.on ? 'v' : '') + '" stroke-linecap="round" stroke-dasharray="' + (one - gap) + ' ' + (C - one + gap) + '" stroke-dashoffset="' + (-(i * one + gap / 2)) + '"/>';
    else h = '<circle cx="66" cy="66" r="60"/>' + (o.part ? '<circle cx="66" cy="66" r="60" class="v" stroke-dasharray="' + C + '" stroke-dashoffset="' + C + '"/>' : '');
    d.innerHTML = '<svg viewBox="0 0 132 132" aria-hidden="true">' + h + '</svg>';
    if (!k && o.part) { var c = d.querySelector('.v'), end = C * (1 - Math.max(.02, Math.min(1, o.part))); requestAnimationFrame(function () { requestAnimationFrame(function () { c.style.strokeDashoffset = end; }); }); }
    var n = el('div', 'in'); if (o.icon) n.appendChild(ic(o.icon, 58, 1.6)); if (o.big != null) n.appendChild(el('b', /^\d+$/.test(o.big) ? '' : 'w', String(o.big))); if (o.small) n.appendChild(el('span', null, o.small)); d.appendChild(n);
    return d;
  }
  function tile(icon, text, fn) { var b = el('button', 'tile'); b.appendChild(ic(icon, 25, 1.8)); b.appendChild(el('span', null, text)); b.onclick = fn; return b; }

  /* paid: Paid, Download, Activate, until it works */
  function start(g) {
    var ls = '', seen = ''; try { ls = localStorage.getItem('gs_dl') || ''; seen = localStorage.getItem('gs_done') || ''; } catch (e) {}
    var dl = g.dl || g.act || !!ls, on = g.act;
    if (dl && on && seen === String(g.id)) return null;
    var c = el('div', 'now'), n = 1 + (dl ? 1 : 0) + (on ? 1 : 0), hd = el('div', 'gsh');
    hd.appendChild(el('b', null, dl && on ? T('ዝግጁ ነዎት!', 'You are ready!') : T('ከዚህ ይጀምሩ', 'Start here'))); if (!(dl && on)) hd.appendChild(el('span', 'gsn', T(n + ' ከ 3', n + ' of 3'))); c.appendChild(hd);
    var next = !dl ? 2 : (!on ? 3 : 0);
    function stp(k, ok, t, sub, bs) {
      var r = el('div', 'gss' + (ok ? ' ok' : '') + (k === next ? ' nx' : '')); r.appendChild(el('span', 'gsi', ok ? '✓' : String(k)));
      var x = el('div', 'gst2'); x.appendChild(el('b', null, t)); if (k === next) { if (sub) x.appendChild(el('small', null, sub)); (bs || []).forEach(function (b) { x.appendChild(b); }); } r.appendChild(x); c.appendChild(r);
    }
    stp(1, true, T('ክፍያዎ ተረጋግጧል', 'Your payment is confirmed'));
    stp(2, dl, T('ፕሮግራሙን በኮምፒውተርዎ ይጫኑ', 'Install the program on your computer'), '', [btn('p', T('ያውርዱ', 'Download'), download, 'down')].concat(vidOf('install') ? [btn('s', T('እንዴት እንደሚጫን', 'How to install'), function () { guide('install'); }, 'play')] : []));
    stp(3, on, T('ኮዱን ያስገቡ', 'Enter your code'), T('በፕሮግራሙ «የፈቃድ ቁልፍ» ላይ ይለጥፉና «አግብር» ይጫኑ', 'Paste it into License key in the program, then press Activate'), [btn('p', g.code ? T('ኮዴን አሳይ', 'Show my code') : T('ቁልፌን አሳይ', 'Show my key'), keys, 'key')]);
    if (dl && on) c.appendChild(btn('s', T('ገባኝ', 'Got it'), function () { buzz(); try { localStorage.setItem('gs_done', String(g.id)); } catch (e) {} render(); }));
    else { var h = el('button', 'lk', T('ተቸግረዋል? ያናግሩን', 'Stuck? Talk to us')); h.onclick = support; c.appendChild(h); }
    return c;
  }

  function homePage(v) {
    var me = data.me || {}, lic = (me.licenses || []).filter(function (x) { return x.active; })[0] || (me.licenses || [])[0], t = me.trial;
    var o = me.order, waiting = o && o.status === 'pending', st = me.start && !waiting ? start(me.start) : null, h = $('hero');
    if (!waiting && !st && !lic && !me.codes && !t) { newHome(v); return; }
    h.className = 'hero hide'; v.classList.add('one', 'me');
    var mid = el('div', 'mid'); v.appendChild(mid);
    function say(d, title, sub, text, fn, icon) { mid.appendChild(dial(d)); mid.appendChild(el('h2', null, title)); if (sub) mid.appendChild(el('div', 'sub', sub)); if (text) mid.appendChild(btn('p', text, fn, icon)); }
    function price() { show('price'); }
    if (waiting) {
      say({ part: .28, turn: true, warn: true, icon: 'clock' }, T('ክፍያዎን እያረጋገጥን ነው', 'We are checking your payment'), T('ብዙ ጊዜ ጥቂት ሰዓታት · ተራዎ #' + (o.pos || 1), 'Usually a few hours · you are #' + (o.pos || 1)), T('ትዕዛዜን አሳይ', 'Show my order'), function () { showOrder(o); });
    } else if (st) mid.appendChild(st);
    else if (lic) {
      var soon = !lic.forever && lic.active && lic.daysLeft <= 7;
      say(lic.forever ? { part: 1, big: T('ለዘለቄታው', 'Forever') } : { part: lic.active ? lic.daysLeft / 365 : 0, warn: soon || !lic.active, big: lic.active ? lic.daysLeft : 0, small: T('ቀን ቀርቷል', lic.daysLeft === 1 ? 'day left' : 'days left') },
        !lic.active ? T('ፈቃድዎ አብቅቷል', 'Your license has ended') : soon ? T('ፈቃድዎ ሊያበቃ ነው', 'Your license ends soon') : T('ፈቃድዎ እየሠራ ነው', 'Your license is active'),
        lic.forever ? '' : (lic.active ? T('እስከ ', 'Until ') : T('ያበቃው ', 'Ended ')) + lic.until, soon || !lic.active ? T('ያድሱ', 'Renew') : '', price);
      if (soon) mid.insertBefore(el('div', 'bon', T('አሁን ካደሱ +7 ነጻ ቀን', 'Renew now and get 7 days free')), mid.lastChild);
    } else if (me.codes) say({ part: 1, icon: 'key' }, T('ኮድዎ ዝግጁ ነው', 'Your code is ready'), T('በፕሮግራሙ ላይ ያስገቡት', 'Enter it in the program'), T('ኮዴን አሳይ', 'Show my code'), keys);
    else if (t.ended) say({ parts: data.freeDays || 7, on: 0, warn: true, big: 0, small: T('ቀን ቀርቷል', 'days left') }, T('ነጻ ቀኖችዎ አብቅተዋል', 'Your free days have ended'), T('ፕላን ሲመርጡ ሁሉም እንደገና ይከፈታል', 'Choose a plan and everything opens again'), T('ፕላን ይምረጡ', 'Choose a plan'), price);
    else if (t.days) say({ parts: data.freeDays || 7, on: t.days, big: t.days, small: T('ነጻ ቀን', t.days === 1 ? 'free day' : 'free days') }, t.started ? T('ሁሉም ነገር ክፍት ነው', 'Everything is open') : T('ነጻ ቀኖችዎ ዝግጁ ናቸው', 'Your free days are ready'),
      t.started ? T('ከዚያ በኋላ ፕላን ይመርጣሉ', 'After that you choose a plan') : T('የመጀመሪያውን ካፕሽን ሲሠሩ ይጀምራሉ', 'They start with your first caption'), t.started ? T('ፕላን ይምረጡ', 'Choose a plan') : T('ፕሮግራሙን ያውርዱ', 'Download the program'), t.started ? price : download, t.started ? '' : 'down');
    else say({ part: Math.min(1, t.left / (data.freeMinutes || t.left || 1)), big: t.left, small: T('ነጻ ደቂቃ', 'free minutes') }, T('ሁሉም ነገር ክፍት ነው', 'Everything is open'), t.until ? T('እስከ ', 'Until ') + t.until : '', T('ፕሮግራሙን ያውርዱ', 'Download the program'), download, 'down');
    var ts = el('div', 'tiles');
    if (!st) ts.appendChild(tile('down', T('ያውርዱ', 'Download'), download));
    ts.appendChild(tile('play', T('አጫጫን', 'Install'), function () { guide('install'); }));
    if (me.invite) ts.appendChild(tile('gift', T('ጓደኛ ይጋብዙ', 'Invite'), function () { invite(me.invite); }));
    ts.appendChild(tile('help', T('ያናግሩን', 'Contact'), support));
    v.appendChild(ts);
  }
  /* never here before: the captions themselves, and one button */
  var LOOKS = [['ወርቅ', 'Gold'], ['አውሮራ', 'Aurora'], ['ብዕር', 'Pen'], ['ሰንፔር', 'Sapphire'], ['ሮዝ', 'Rose']], EACH = 2.6;
  function newHome(v) {
    $('hero').className = 'hero'; heroOn(); v.classList.add('one', 'new');
    var p = el('div', 'pick'); p.id = 'pick';
    LOOKS.forEach(function (n, i) { var b = el('button', '', T(n[0], n[1])); b.appendChild(el('i')); b.onclick = function () { var f = $('hero').querySelector('video'); if (!f) return; try { tg.HapticFeedback.selectionChanged(); } catch (e) {} f.currentTime = i * EACH + .05; f.play(); beat(); }; p.appendChild(b); });
    add(v, p, el('h1', null, T('በአማርኛ ይናገሩ፣ ካፕሽኑ በራሱ ይሠራል', 'Speak Amharic. The captions make themselves.')));
    var iv = data.invited && data.invited.discount;
    v.appendChild(el('p', 'lead', iv ? T((data.invited.name || 'ጓደኛዎ') + ' ጋብዘዎታል፦ ሲገዙ ' + birr(iv) + ' ይቀንስልዎታል', (data.invited.name || 'A friend') + ' invited you: ' + birr(iv) + ' off when you buy') : T('ለPremiere፣ After Effects፣ CapCut እና DaVinci', 'For Premiere, After Effects, CapCut and DaVinci')));
    v.appendChild(btn('p', freeText(), download));
    v.appendChild(el('div', 'under', T('ክፍያ አያስፈልግም · በኮምፒውተር ላይ ይሠራል', 'No payment · Works on your computer')));
    beat();
  }
  /* which look the film is showing now */
  function beat() {
    if (beat.on) return; beat.on = true;
    (function step() {
      var p = $('pick'), f = $('hero').querySelector('video');
      if (!p || !f || document.hidden) { beat.on = false; return; }
      var t = f.currentTime / EACH, k = Math.min(LOOKS.length - 1, Math.floor(t));
      for (var i = 0; i < p.childNodes.length; i++) { var b = p.childNodes[i], on = i === k; if (b.className !== (on ? 'on' : '')) b.className = on ? 'on' : ''; b.lastChild.style.setProperty('--p', on ? (t - k).toFixed(3) : 0); }
      requestAnimationFrame(step);
    })();
  }

  /* the price: what they get, three plans, one button */
  function pricePage(v) {
    var me = data.me || {}, had = (me.licenses || []).length, lic = (me.licenses || []).filter(function (x) { return !x.forever; })[0];
    $('hero').className = 'hero mini'; heroOn(); v.classList.add('one', 'sell');
    v.appendChild(el('h1', null, lic ? T('ፈቃድዎን ያራዝሙ', 'Extend your license') : T('ካፕሽን መጻፍ ያቁሙ', 'Stop typing captions')));
    var inc = el('div', 'inc');
    [T('ከ50 በላይ የካፕሽን መልኮች', 'More than 50 caption looks'), T('Premiere፣ After Effects፣ CapCut፣ DaVinci', 'Premiere, After Effects, CapCut, DaVinci'), T('ለአንድ ኮምፒውተር፣ ማሻሻያዎች በነጻ', 'One computer, updates are free')].forEach(function (x) { var d = el('div'); d.appendChild(ic('ok', 18, 2.6)); d.appendChild(el('span', null, x)); inc.appendChild(d); });
    v.appendChild(inc);
    var month = (planOf('m1') || {}).etb, box = el('div', 'cols'), per = el('div', 'per'), buy = btn('p buy', '', function () { checkout(sel, false); }); box.setAttribute('role', 'radiogroup');
    function mine(p) { var q = quotes && quotes[p.k + '0']; return q ? q.amount : p.etb; }
    function draw() {
      box.textContent = '';
      plans.forEach(function (p) {
        var on = p.k === sel, a = mine(p), c = el('button', 'col' + (on ? ' sel' : '')); c.setAttribute('role', 'radio'); c.setAttribute('aria-checked', on ? 'true' : 'false');
        if (p.best && month) c.appendChild(el('em', null, T(Math.round((1 - p.etb / (month * 12)) * 100) + '% ቅናሽ', 'Save ' + Math.round((1 - p.etb / (month * 12)) * 100) + '%')));
        c.appendChild(el('span', 'nm', T(p.am, p.en))); if (a < p.etb) c.appendChild(el('s', null, money(p.etb))); c.appendChild(el('b', null, money(a))); c.appendChild(el('small', null, T('ብር', 'birr')));
        c.onclick = function () { sel = p.k; try { tg.HapticFeedback.selectionChanged(); } catch (e) {} draw(); }; box.appendChild(c);
      });
      var s = planOf(sel) || plans[0]; if (!s) return; var amt = mine(s), day = Math.ceil(amt / s.days);
      per.textContent = s.days > 31 ? T('በወር ' + birr(Math.round(amt / Math.round(s.days / 30))) + (s.best ? '፣ በቀን ከ' + day + ' ብር በታች' : ''), birr(Math.round(amt / Math.round(s.days / 30))) + ' a month' + (s.best ? ', less than ' + day + ' birr a day' : '')) : T(s.days + ' ቀን፣ ሙሉ ፕሮግራሙ', s.days + ' days of the full program');
      buy.lastChild.textContent = T('ይቀጥሉ · ' + birr(amt), 'Continue · ' + birr(amt));
    }
    draw(); pricePage.draw = draw; add(v, box, per, buy);
    v.appendChild(el('div', 'under', T('በባንክ ያስተላልፋሉ · በራሱ አይደገምም', 'Bank transfer · never charges by itself')));
    var two = el('div', 'two'), g = el('button', 'lk', T('በስጦታ ይስጡ', 'Give as a gift')); g.id = 'giftBox'; g.onclick = function () { checkout(sel, true); }; two.appendChild(g);
    if (data.freeDays && !had && !me.trial) { var tr = el('button', 'lk', T('መጀመሪያ በነጻ ይሞክሩ', 'Try it free first')); tr.onclick = download; two.appendChild(tr); }
    v.appendChild(two);
  }

  function helpPage(v) {
    var me = data.me || {};
    v.appendChild(rows(row('help', T('ያናግሩን', 'Talk to us'), T('ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ እንመልሳለን', 'We usually answer within a few hours'), support, me.unread), installRow(), row('down', T('ፕሮግራሙን ያውርዱ', 'Download the program'), 'Windows · Mac', download)));
    var s = sec(T('ጥያቄዎች', 'Questions'));
    (info.faq || []).forEach(function (f) {
      var c = el('div', 'qa'), q = el('button', null, T(f.q.am, f.q.en)); q.setAttribute('aria-expanded', 'false'); q.appendChild(ic('chev', 18)); c.appendChild(q); c.appendChild(el('div', 'an', T(f.a.am, f.a.en)));
      q.onclick = function () { buzz(); q.setAttribute('aria-expanded', c.classList.toggle('on') ? 'true' : 'false'); }; s.appendChild(c);
    });
    v.appendChild(s);
    var m = sec(T('ተጨማሪ', 'More')), mr = rows(news(), row('cam', T('ቪዲዮዎን ያጋሩ', 'Share a video you made'), T('ከወደድነው በግሩፓችን እንለጥፈዋለን', 'If we like it, we post it in our group'), function () { act('share'); }));
    var tk = el('a', 'row'); tk.id = 'bTik'; tk.href = info.tiktok; tk.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.6 5.82A4.28 4.28 0 0 1 15.54 3h-3.09v12.4a2.59 2.59 0 0 1-2.59 2.5c-1.42 0-2.6-1.16-2.6-2.6 0-1.72 1.66-3.01 3.37-2.48V9.66c-3.45-.46-6.47 2.22-6.47 5.64 0 3.33 2.76 5.7 5.69 5.7 3.14 0 5.69-2.55 5.69-5.7V9.01a7.35 7.35 0 0 0 4.3 1.38V7.3s-1.88.09-3.24-1.48z"/></svg>';
    var tt = el('span', 't', 'TikTok'); tt.appendChild(el('small', null, '@amhariccaptions')); tk.appendChild(tt); var ch = ic('chev', 18); ch.setAttribute('class', 'chev'); tk.appendChild(ch); tk.onclick = function (e) { e.preventDefault(); buzz(); openWeb(info.tiktok); }; mr.appendChild(tk);
    mr.appendChild(row('globe', T('ድረ-ገጽ', 'Website'), 'amhariccaption.com', function () { openWeb(info.site); }));
    /* an icon on the phone's home screen (Telegram 8.0): only where it can be added and is not yet */
    if (homeAdd) mr.appendChild(row('phone', T('ስልክዎ ላይ ያስቀምጡ', 'Put it on your home screen'), T('አፑ በአንድ ንክኪ ይከፈታል', 'Open the app with one tap'), function () { buzz(); try { tg.addToHomeScreen(); } catch (e) {} }));
    m.appendChild(mr); v.appendChild(m);
  }
  var homeAdd = false;
  function homeIcon() {
    if (!tg || !tg.isVersionAtLeast || !tg.isVersionAtLeast('8.0') || !tg.checkHomeScreenStatus || onComputer()) return;
    try {
      tg.checkHomeScreenStatus(function (st) { homeAdd = st === 'missed' || st === 'unknown'; if (homeAdd) redraw('help'); });
      tg.onEvent('homeScreenAdded', function () { homeAdd = false; toast(T('ተጨምሯል', 'Added')); good(); redraw('help'); });
    } catch (e) {}
  }

  function heroOn() {
    var h = $('hero'); if (h.firstChild) { try { h.firstChild.play().catch(function () {}); } catch (e) {} return; }
    h.style.backgroundImage = 'url(data:image/jpeg;base64,/9j//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgSEhUSFRgYGBgYGB0bHR4eHh0dHR0eHh4gICAmJiYgICAeHiAgJCQmJikqKScnJicqKi0tLTY2MzM/P0FNTV3/xACQAAACAwEBAQAAAAAAAAAAAAABAgADBAUGBwEBAQEBAQEAAAAAAAAAAAAAAAECAwQFEAACAgECBAMGBAUEAgMBAQAAARECAyExEgRRQWETcSIFsZGBoRTRMkLBclLhI6LiYxUz8EM0koJiEQEBAQACAgIBBAIDAQAAAAAAEQECEiFRMQNBIhNhgTJxM0LwI//AABEIAYYBhgMBIgACEQADEQD/2gAMAwEAAhEDEQA/AMkBgsDBh3iqAwWQNBFiqBh4DBCK4DBbAYBFUBgsgMEIrgMFkBgEVwGC2AwSqqgMFsBglFcBgtgMCqqgMFsDQSqqgMFsBglIqgMFsDQSimAwXQGBViiAwXQGCUimCQXwGBSM8EgvgMCkZ4JBogECkZ4BBogkCkZ4BBogEFpGeAQaIBApGeAQaIBBaM4IL4BBUjPAINECwKkUQLBogEFpFBC6AQWkUQGCwaDLamAwWhgJFUBgsgMEVXASyAwCK4DBZA0BVcBgsDBEiqBoLIGgixVAxZA0EqqoDBbAYBFcBgsgaCLFcEgugMEIqgMF0BgixVBIL4DAIpgMF0BglIogkGiAwSrGeCQXwSBSKIBBogkCkZoJBogEFpGeAQaIBApGeAQaIFgtSM8Ag0QLBakZ4BBogWBSM8Ag0QLBUiiBYNECwUighdBIKM0EgugMEaiqAwWQGCCuAwWQNAVSNBbBIBFcBgtgMEWKoGgsDBKRXA0FgYJSK4GgsgMCrFcBgtgMGasVwNBZA0EoqgaC2AwSrFcBgtgaCUiqAwXQGBVimCQaIJBKRTBINEEglIzwGDRAIFWM8Eg0QSC0jNAINMAgVIzwLBpgWBSM8AgvgEFpGeBYNEAgtSM0Ag0QLBaRngEF8CwWoogEF8CwWpFEEgtIWjMEtgkErSoJbAYFVVAxZAYJSK4JBbAYBFcBgtgMEVXAYLIDBBXA0FkDQRVcBgtgMEpFcDQWQNAqxXAYLIHggqgaCyBoM1VcDQWQNBFiqBoLoDBKsUwNBdA0EpFEEg0QGCVYzwSDTAIFIzwCDTBIFIywCDTAILUjNAsGmBYLSM8CwaYFgtRlgEGiBYLRngWDRAsFqM8AgvgWCoogEF8CwUiiCQWwSCpGaAwXQSCVVMDQWwGCUUwNBbAYJVVQGC2BoFFMBgugMEoqgMFsDQKqmBoLYGglFUBgugaCVVMDQXQNBmqqgaC2AwSiuBoLoDBKqqBoLoGgzVUwNBdA0EopgaC2BoApgMFxCJVUEguIEqiCQXggLWeAQaIBAVmgWDTAIKMsCQaoFgtGWBYNUCwWoywLBqgWDVGWBYNUCwWoywCDTAsFqM0EgvgEFoywGC6AwSiqCQXQNBKKYDBdBIJRVAYLYGglVTA0FsBgUVQGC6AwSqqgaC2BoJRVA0FsBglVXA0FkDQSiuBoLIGgiq4GgcYiECOMGaQYaBiM0kDDjQGargMFhsrTuzfHN5fDnvKMPC2NwvodYh6/2v5ef9xxYBB1rVTMDUHn5cd4u2cqzwKXgOLrVApfAsBuqQQXQKVqqIBBcANM8CwaAFqs0CwaYFgtGeBINIsFqM8Ag0QSBRkgMFsBgCqAwWwGCUVQGC2BoIKYDBdAYFVTA0FsBglFUDQWQNBBVA0FgRRXA0DjERWMOEMlCMEM0ow8BIzShgcIZpQjjEZpBoGGDFPRamwpoXH0/rz9Ly8vlCEIelhCm6lFoHsY5Zc1cc8UtAfFeyqRS4UrVVClwoaUgLhSt1SAtAGqqFLQFaqqBYLgBpTBILSCjNAYLAkaVQNBYQiK4DBYECuAjhIlIMMEJSBHCEpICMEM0oRwhKQYYYjNIMMEM0oR4GIzSDAdlXdpeo611KzUCMMRilGGCGTVLiguPf8AVz/G/wBOWiQhD6DCCvYYqZ5fs55xyflcUgLRT5LsqFLRStqgQWihqqoFLxIDdVALRStKgFoj0QUgAKyZaa3w2qAWQSCKoCOQNUgRghCkHIEKEYIQpBwhCBHIRKUYYS1lVTZpIrLl8xn8lKFNn8DfjuslVZd18jw+fJ5uR27bL0GwZnhtMSno0fQ/a/Tnv/3hiveNpKW4SMdeYxWXFMKeHXqzzPMcx50JJqq692conH6fHnxqV9NgJ5DFztqJVsuJaa94/ierpeuRcVXKPJy4bxRaEY5nM5lio/6nsv4nPMuxl5nmcryZH0rovzL6c3alK1SWj3fTocMY+10yZk+FfRaZaZEoa17Tr8jYfNK2dWmt1qfR8d1kpWy7o+b9n19fOfDGrRghPI5gMQIQCBIb7cvesgAYhgVgLBQ2rAWGS11VwalbzyuEGTT1QxFVALBQ0rF0Mrza7aGK1+JnbOGusdV6bnMvaWUOzZWejjwjcPJ1KviUnHJJvlx7K7bhbiyuqOK23vqKcf2/5HbCcWmV131Q18ze2g6aV2Ann6XdbTv1O/WyspRN4xBCMBwvocioEi11QwZKK2qptuEu470UvseE5jmLZnG1Vsuviztx4dtSvWW5jFWvFxJ+mrLKZqZKcaei36o+eGvFk4H4Pc9e/Tk/LNet89zsoPKZcts15f0XRGrJlURXWTlnXjwzPwugEgT0OaBIQgJfTJbG5rZr0M5AO5fnctqpL2Wt2u5ybXtdzZtvqyohjMzPjARhQmxYdTDzOTDooa6M5AxjczflX03DlWaisvqujNZ4vkMvDd0f7tvVHtT5HPj11598IQgDkwJAAkQMQWTHkyqmm7LFzK2iNpKWcj8TbojJfK7vX5HTprvnDfy32z9EYGzLxA4j05mY9WZmN9MnC/A66aezPLyTigzvGs7xrtZckaJ69zn2va27MskNZxzFzIYUAp0bMAUAQQEAVBAAgFBDmPProtCxZ69GdZrNbzI+Y4Lez27mJ5rPTYxm84+2N10PxOaZ42JfNa6jXXfxMQTcz1jFddc3euFY1o1+7w6FK5rOv3v7HPATrnrB6rLzdb4NH7VtGunU8jIGzdyNaZc/DdKy4W4f0JmZxsGGS073vDFiw46ulFVu0aejPM1ZrNqNQJEkuw0WbIqcXDM6xJVJIx1M/JvBjd+PihqVEb99zhKxLUaZEkzy24Wrex3qe7st1N7Knhu/yFg4/ETiPRf9X/zf6f8AcD/q/wDm/wBP+4z2z2PPcQ8ne/6v/m/0/wC4z5Pd+Wimtlkjts/oO2DmhMtWXybU0gkfDjebJwTGjcnZfu99sn2/uZpXMpZ1srLdOT6Jj5muSNIk+aZcWTA4ts9mtmdfl8k1a6HHnx7YszX0QRs89+KaSnXr1DXN5s8KenXY8HVw3juO3xmTJmWPxZkdLP8AfH0PP8xTJj9pviXU6ZwXOPt3fxF7VbVJ8TiPLOpp5G7tx9JRreLlrWa9nib24tZ9JO0zHfxn4cfzR6u1/wBKb9Dqvl+XqpahdXZr+JqpwUxvyoah7OdfUp2cCk5LcK3/ACKsjtjtw20ObylrWz0+s/I9dnz8vjslldZjSVJo3k875pbR2yW4a6s9P5eJqeCvyRlwZuXvZrFwz3hQROzm2Tx24bRPgNJmzz59p8I9ILEHXF4CAI0ICEAgAgAhCECPKkGCe15ykGIFAgxAFFZaUWIM0O1lWurbhHt+V5KvLvjdna8R4KeiPN8ik+YnpVtfZHR955r48NVVtcdobW8JHm5btziPR8xgpzFeG8qHKa6nz/Nhty1+F6p61fVfmD3Xmuszo7N1sm4bmGj0HvP/AMVH0vHzRnN3jyzj7R5Z2OtyvK5slqZU+Cqaab3cdEcrlsfn5q1e279Ee55zmPwuLiSUv2artP5I68uU3Mz50dfLXzMd6f1VaPkyZ9A5HPbPgVrObJtW+n9jxPN08vPkXZviX11OfDZu8R6L3bRN3yNTHsr+LH948/fl2seOFZqXbeF2SF92XXBkr3Vp+jRi948nlzZFkxrilJNSk1HqTdzvNPw9ZyWW2Xl8d7ubNOX9Webwc3nt7wvid5oneKwu23aTvcpjthwY6WiarWPWTxuDT3nkbha5NzOb55f6Hq/eWfJgwK2O3DbjSnTbXqX8hzF+Y5et7/qlpvaY7l2WuHNXhycFlMw7Lf5lNs2Dl6JJ1SS0rWPkkjn28SeWo8tzSVeZyJdU/q0mzMVO1st7Xe9nP9i89/4ZX8vzFOXta1k3pCgqpz+W3NVcxS1lXh7JP+IeXxVy5YspSTbO7+G5StlpVWUNe20/icuXLM0jp83XjwX8FxL1R4jDfhaZ7vIuOlqz+pNT6nzl0vhtw23+z8UY+vbca+Hpr20PR4Fw46+Kn5nzzzWlD2PfYrTjo+tV8DPP9LXy8ZfnczzezZxxQq9tz3eXXHef6X8Dk05bBitxxrvNnsYuZ5lOrpTWd32joYtkZjkY+ZyYqOtYU941L+T5fI8tcrXspty92Z8GPzMlavbd/Q9FzvMfhsM13fs18DpuzZ7HT5nF+IxPHxcMta77HNwctl5dOuPMmulq6fEw+7c7y47cVnaytLnozNy3LZ8fM2vZ+z7Ws/qnbQ52XN2RHPjNhz8C9m1tmttf4Gq/u/mLvitejfVt/kb8+XGuaxuzjgq59XsjDn5+7t/hcVXdrc6XdkHul+mO8R9jw+PkM9LSrVT6pv8AI9erezPhP2PHcv7wvx/5da+C2OWbvmLGmbu743NlodKpxs3M4XlbraZjZdzQuZxRu/SD0Td/Gt5ue3YIcp81jjSW+hmrzb14q+kF68vR2z27xDzF+Zvbb2V9/mYlkuv3W+bN59esd8eiy51j0Wr+yOXTmbVfte0v/djlzIDvnDMxw3luvcJppNbMY8vhz+Xo5a7eBv8AxlP6bfY8+8Nd854xkCE6oUgxAAQIQEM9jWZ7Igu5D/zW/kfxRo96a0x/zP4GfklGW38r+KL/AHiprj/mfwPDy3/7cW/+ri+79OZr/Lb4HpPeT/wr+dfBnA5Jf56+lvgd/n1OJfzr4Mc/+Xj/AEmf46w+7K65LeCRV7zbtbHXom/m/wCxy68S2bXo4LHVvdt+up6On6+1/pn8Ol7svwvJTrFl9NGXe8aa0v8A/wAv4o5WB+Xmo/GH6M9bzVOPFZdNfkebnvX7M323mXHhcd74bK9HD+K6M9Jj95WvatPKm1mlpbT4HAg63I4v8jv/AE6L1f8AY9H2Zxm7ufDGPXZcqxUtd/tU/Xt9z5equ7berbl+rPXc/fSuNd/af02OPSpy+nPF9tcmDyjRXFB1OEsg9jLPWpZBfACKzUyWwy6xr1OLlVslna2rZ3mjM6jxahuQy2pk8ttur2nszrc9Wcav3q/szgYlGanqd/nv/r5Pp8Txc/H2cZ+W8+NeCyZeyPa+7eY8zE6N+1R/Z7HC924a5Hd2qrJJLVTqz0Hn8nhu0nStlo4r+SOv28s88Mzd325cfdea5+l8GfzFPDfs9p6GGvMv+lHtLc3yl1Fr1sujT/IdY+Xz47PHWj0alLuY4/Z1zO3Df9tT1yc3kMqvkfZqrn+x6XNhx8wksimNVDg+TQ14GvluL8Ri1f6up35/Vd7Zs8Oec/xr2eblsXL47ZMXFWyiGrPqcdcxzFlHmM9Lzjjl7/T4niaZH0Ry+r9ebu+fP5deWyNvB3K3UrV7LvPqU3yuNtT3ddcu2Pp6/SvRfA4lMfJ5ZVOC3XheqOmtaL+VfA8ryXu+/L5Xkter0aSU9+p8LN/yuz1/L1b+PDHzXKrl2rUnhtpD3TMSZ3PeGRRXHOsy/A4FT7X1bvLhleLlk3w0kAQ9LmJAECCQBACQBAO4Qch5XsKEYgChGIFKVtF4CDDV3xuauHsC98mWFdzHgjXAIJM+YMFOLHbirozTbJkyKLuVvsi6BuEePQzqpZwmiBoA5lqGvz8z/d9kXQLwk3M35wYeEvrkyY1FXC9EZc2Xg9mu/wADm2y3uo29O516dvlz3lBy57Xs9Ze3F+Rm4rWiXsVwOenMzHn3d138GTj9l7r7o6Z5FN1crQ6VeZtOqTXyOO8fTtnL27gjaXdHAyZnk8EYydDeT1Oj7oRo84m1s4Lnku/3MvX+TuGW7rdcD1rrPiUX5nPkq62tKe+iFgWDXXPTndLjy5cVXWluFPeN/mYOA6UBg3MZc7gN+LJkwzwWanddvkPAYHyjPEtt9yKaWVq7rVGmCQFWW5nPkq62tKfaEZ0iyByZmZ8ZDfIGayNYsFQ/4zmVorr/APKKHzXM2/8Akf0SRIJwnPpx9Y1d9syTbl6vqbESBzogkIEAECQAECQABAQD0QQivTU8j2psZa5qXcJnKyZ3dNJQvuzmnfOHtw3l6eyCeUx5LY3K+XY035i9tvZ9PzJ01e+O+2lu0pLDxzbs5bbOpTmWtLKfHuOh3dd3rVpNw2XHkr2d7NvubKcxaijR9JHRO70UEcLdpHlHlvbezKdWOh3ep82nEqzv8hrZaU3f03PKENdGe7rfirT+lR07ld+YtbRez8TnBN9cY7aBBgm2ChCEigQYgAIEVtVUsBiFSvVqZOVkvxvTYsZ3Y7YTj0ytb6oteZzpt8RE7Y6ZG0t9CjHk4/CDnZb8VvBEi10fNrMSaTzZ0ceXar+ZYzmumQJDDqBBiAAgSAKEYgCjBCQKQYICkGIFIQcgCEGIEd6zVFL2OFlz8ahJpdyvNk8x6bLb8zEZ48XTeQEGGO7iQIwSBCDkAQIxAFIOQBQhCRShGCQKEYgACEgAIEx5MqrotWBTneir1ObLiJ0I27OWA6vNugEISslCEJFQASAAJCAdfDaVD7HQPNpurlB4nvLMR1zk9GQpx346+JpObsQIxApQhCQKEIQFIMEBSBCApBgAAgSAcOl+L1NZ59NpyjVbLZvTQ7x585OuE5fnudtDqrUy6ZtQpd61cNi3yKqcPXY4RYzux6JNW2cnFvks24ekmfYBqOe8ltclqvefA6uPKr6PRnFIVM2PThPOvJdxrtsegq+KqfU57jtm0xBgmWyhCEigQYICldrKqlsptmpWdZZw7Wtdy2azGN2OnfMtq66bnKCMdPhw3aUYIQgEGCApBiBShCQgBAgKAQJAi2l3R6G153xStuhzQkjVelq1dSiw5XLvVr6nXOOvTnkoRgkaIEYhACDEAUg5ApCDgAUgxAjxRDk0yOr11R0XkqlO89D1PCsNFclqbHKWfqoNyaalAAhYQikBBYQorIWACKjt4HNY6M5AU3VyiNZ4emCcz8Rp+nX7CU5j+rXxOUd+2Oo2q6twWHm8l+Nz27Iuw5OB67P7FidvLrZL+Wp3OVkzcei0Qma/HbTZGU1mMboBCMacwCQYABGCRQCEIUoRggIQcACilgAEAOAIUAxALKW4bJnpK2V1KPLGrHkeN9UzO43x2PSEDuMcHqKEISKUg5zcuSvC0nrsVN2LHmonuXK1bbNHmiHWOHZ6shhx5laE9zonJ3zyrIRtLdoXir1XzIr5WAch7HzCHQwW/aYSLRygO7a1abssWqlHn23Zyy7HfgnvJGq7hDCs9e6aKMmWWuF7Bp1CC1srqUWBSEGIEIQYgCkGIACBGAUYISKAxBwFGCMRQIMEilIMEBCDkAQA4AEFLAFRWAcUqFIMADv8vdOvD3XwOkeOOsuZ9iNeLr/E5bjvnJ3DJfLWi3npBzHzDeOP3dfA5ZM4rvL09As6tW3ZpHAIQ6Zkcd2oQglnwqTTK2Y1NH4//wDzPj/Y4dssqEoMZCz4eidnd8XUU5dMnCoZf51fEqOMAchXNWQcACAHAAgBwFFlLumx6CrVkmu55svpktTREarr2yKrSff7F55lttyy1ZL12bBXoCGDFlnS2/U6RGiEHKMl+BePYKpyZODxZZS6v69Dz5bS3DZMrFelOXbmO1V9WLfPKiqg5YN0/FaW5csnFaZlyKQrD0uK/mVnv3LLXrT9Tg87S9sblFdrOzlmXSvR+djn9SNh407tOYqqe1utPUkXNdYgZUTOm5w78y+L2YjxW5lt2xLWrXdpFdctbV4p23PMXs72bZYzuvWgPPYc3luHt8D0SaspWxF+SgLBQqsBYKaRWAcACEGAVAIEgACQxZbwuHqA7y1XiYLXdvQoIGKhAECCQAQCAcgVWAcgQgBwFFZByBFYCwAFYCwACGlZLKvDP5lJCjVXNZb6+pTe7u5KyBSBGIEKEYhApBwAKQYgCkGIAytZJpPR7lYwAAQYAAOngyqmlnp/E5xAr16aezkWUnEo8zTJbHsUty5ZmOlep4q9V8w7nlDZiy8D12f/ALIiV3xDmZc06V26mOuS1dmCutfIqeL6HK8y0zP5FG4Cs10K5nPtbeBa8yWyk5YJRSuis2m2pibbcsUhEQgSAAJAgAgSAWgLAEaVkHAVFZBwAIKWAAQA4AhQDgKEIOADPa6pE9y44+ZzaOgVlapHfr4BHYIYseRNe09TeFKEYgCkGIAhByAIQYgCkGIAoBwAUXfDVs5CvZOZNma37fqzmAdCuVuynY1XyKq6nFIBr8207iXu7PoUEA6azJJd+ots3avzOcQDb51vA6VbK6lHALa2dXoB2r24atnJpbhtPzBfI7lBB6QJgplUJPRl7yVSlOQM+S7ThGjHfiWu6OKWVs6uUB6AIqaspQ4UCBIBoKbWVIlxOhZZ8KbfY8hazs5ZFevAY8F+Ouu60NwCALDHkyrH4voA7sk0p1Y55W1nazZc8t2okrL0YDzKvarWr0PS1ask13CoAsABU9DnPOuyY+e8LhW73OMEFuXICEKiHUw5ElwvTocsgHqTjXzt/p08TJx2aidCoK3Y8sWmz33OzVq2zk8wXUu6OUB6Qhz/AMRWVo/HwOmRVLaqpegVD2cnO5iy0r9WYMeR0fh0A9CQx3zJVTrDbKPxG3s+oGvJbhq2cjzb6OSzLl40klBiKGbdnLFIQIhCEAgQEAJABAhCEAhCEAJABIIMKQC+t7V2Zo862nh9zAEDsXzQ1wxtJR59uiOeQK7nN3hKvXV+h54dt23bfqIEbMN+C66PRnqTxR6CnM1fCnppq+wXG3Jfgq38vU8razs5erNubL5jUbI54NQhCFZQ7vLWmrXT+JwjRjyPG53CuzfMqNqHJyHlu4126FNrcVm+pWQHcBCFRCEIBCEIBCEIBCEIBDrvN/jUP2tvkcggDNy5fcUgQAEhAqEIQIhCEAhCEAhCEAhCBABCBCoQhAIQhACQBACQAQIQhAEIQgRCEIBCEIBCEIBCEIBCBABCEIBAgCBABAASBABCEIACEIBAgCBCEIBCEIBCEIBCEIBCECACEIASEIBCEIBCEIGkIQgEIQgBAEAH/9k=)';
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var v = document.createElement('video'); v.muted = true; v.loop = true; v.autoplay = true; v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.disableRemotePlayback = true;
    v.onerror = function () { if (v.parentNode) h.removeChild(v); var p = $('pick'); if (p) p.className = 'hide'; }; v.onplaying = beat; v.src = '/app/s/hero.mp4?2'; h.appendChild(v);
    var p = v.play(); if (p && p.catch) p.catch(function () {});
  }

  var PAGES = { home: homePage, price: pricePage, key: keysPage, help: helpPage };
  function nav() {
    var n = $('nav'); n.textContent = ''; var me = (data && data.me) || {};
    [['home', 'home', T('መነሻ', 'Home')], ['price', 'tag', T('ዋጋ', 'Price')], ['key', 'key', T('ቁልፌ', 'My key')], ['help', 'help', T('እገዛ', 'Help')]].forEach(function (x) {
      var b = el('button', tab === x[0] ? 'on' : ''); if (tab === x[0]) b.setAttribute('aria-current', 'page'); b.appendChild(ic(x[1], 23)); b.appendChild(el('span', null, x[2]));
      if (x[0] === 'help' && me.unread) b.appendChild(el('span', 'dot')); if (x[0] === 'key' && me.codes) b.appendChild(el('span', 'dot'));
      b.onclick = function () { if (tab !== x[0]) { buzz(); show(x[0]); } else window.scrollTo(0, 0); }; n.appendChild(b);
    });
  }
  /* a page is built once and kept; it is built again only when its content changed */
  var made = {}, shown = '';
  function render() { made = {}; shown = ''; paint(); }
  function redraw(t) { delete made[t]; if (tab === t) { shown = ''; paint(); } }
  function paint(anim) {
    document.documentElement.lang = lang; $('lAm').className = lang === 'am' ? 'on' : ''; $('lEn').className = lang === 'en' ? 'on' : ''; $('lAm').setAttribute('aria-pressed', lang === 'am'); $('lEn').setAttribute('aria-pressed', lang === 'en');
    nav(); var hd = document.querySelector('.hd'), ti = { key: T('ቁልፌ', 'My key'), help: T('እገዛ', 'Help') }[tab]; hd.className = 'hd' + (ti ? ' t' : ''); hd.querySelector('.wm').textContent = ti || 'Amharic Captions Pro';
    if (ti) $('hero').className = 'hero hide';
    var v = $('view'), wait = !data || (tab === 'home' && data.wait);
    if (wait) { shown = ''; $('hero').className = 'hero hide'; v.textContent = ''; if (data && data.stale) reopen(); else v.appendChild(bones()); return; }
    if (tab === shown) return;
    var y = window.pageYOffset, p = made[tab];
    if (!p) { p = made[tab] = el('div', 'tab'); PAGES[tab](p); } else if (tab === 'home') $('hero').className = p.classList.contains('new') ? 'hero' : 'hero hide'; else if (tab === 'price') $('hero').className = 'hero mini'; else if (tab === 'key' && keysPage.go) keysPage.go();
    p.classList.toggle('in', !!anim); v.textContent = ''; v.appendChild(p); shown = tab; window.scrollTo(0, y);
    if (!$('hero').classList.contains('hide')) { heroOn(); beat(); }
    if (tab === 'price') askPrices();
  }
  function bones() { var b = el('div', 'one me'), m = el('div', 'mid'), d = el('div', 'dial sk'), x = el('div', 'sk'), t = el('div', 'tiles'); d.style.borderRadius = '50%'; x.style.cssText = 'height:26px;width:56%;margin:0 auto'; m.appendChild(d); m.appendChild(x); for (var i = 0; i < 3; i++) t.appendChild(el('div', 'tile sk')); b.appendChild(m); b.appendChild(t); return b; }
  function show(t) { tab = t; paint(true); window.scrollTo(0, 0); }
  function setLang(l) { if (l === lang) return; buzz(); lang = l; try { localStorage.setItem('lang', l); } catch (e) {} render(); }
  $('lAm').onclick = function () { setLang('am'); }; $('lEn').onclick = function () { setLang('en'); };

  function use(j) {
    ['bot', 'site', 'support', 'tiktok'].forEach(function (k) { if (j[k]) info[k] = j[k]; });
    info.faq = j.faq || []; info.downloads = j.downloads || []; info.videos = j.videos || []; info.news = j.news || null;
    data = j; plans = j.plans || [];
  }
  function sig(j) { return JSON.stringify(j); }
  /* the last answer stays on this phone (never a key or a code), so the next opening shows it at once */
  function keep(j) {
    if (!BOOT.uid || !j.me) return;
    try { var c = JSON.parse(JSON.stringify(j)); if (c.me.order) c.me.order.code = null; localStorage.setItem(KEEP, JSON.stringify({ t: Date.now(), j: c })); } catch (e) {}
  }
  function kept() {
    try { var c = JSON.parse(localStorage.getItem(KEEP) || 'null'); return BOOT.uid && c && c.j && c.j.me && Date.now() - c.t < 7 * 864e5 ? c.j : null; } catch (e) { return null; }
  }
  var opened = false, loading2 = false, lastLoad = 0;
  function open1(real) {   /* the place a link asked for, once */
    var sp = sp0(), hs = location.hash;
    if (opened) return;
    if (!real) {
      if (sp === 'gift' || sp === 'price' || hs === '#price') tab = 'price';
      if (sp === 'key' || hs === '#key') tab = 'key';
      return;
    }
    opened = true;
    if (sp === 'support' || hs === '#support') support();
    else if (sp === 'dl' || hs === '#dl') download();
    else if (hs === '#invite' && data.me && data.me.invite) invite(data.me.invite);
    else if (sp === 'gift' && $('giftBox')) $('giftBox').scrollIntoView({ block: 'center' });
  }
  function load(p) {
    if (loading2) { loading2 = 2; return; }
    loading2 = true;
    function end() { var more = loading2 === 2; loading2 = false; lastLoad = Date.now(); if (more) load(); }
    (p || BOOT.ask()).then(function (j) {
      if (!j || !j.ok) throw 0;
      if (initData && !j.me) {   /* the login Telegram gave is a day old: it gives a new one when the app is opened again */
        if (data && data.me) { toast(T('አፑን ዘግተው እንደገና ይክፈቱ', 'Close the app and open it again')); end(); return; }
        use(j); data.wait = data.stale = true; render(); end(); return;
      }
      var s = sig(j), same = s === last; last = s; keep(j);
      if (!same) { use(j); render(); if (tab !== 'price') quotes = null; }
      open1(true); end();
      if (j.me && !keysData) api('/api/app/keys').then(function (k) { if (k && k.ok && !keysData) keysData = k; }).catch(function () {});
    }).catch(function () {
      end();
      if (data && !data.wait) return;   /* the last known page stays; it asks again when the internet is back */
      if (tab === 'home' || !data) failed($('view'), function () { $('view').textContent = ''; $('view').appendChild(bones()); load(); });
    });
  }
  function reopen() {
    var v = $('view'); v.textContent = ''; var r = el('div', 'stt'); add(r.appendChild(el('div', 'ring wt')), ic('clock', 34, 1.8));
    add(r, el('h4', null, T('አፑን እንደገና ይክፈቱ', 'Open the app again')), el('p', null, T('ለደህንነትዎ መግቢያው በየቀኑ ይታደሳል። ዘግተው እንደገና ይክፈቱ።', 'For your safety the login is renewed every day. Close the app and open it again.'))); v.appendChild(r);
    var b = btn('p', T('ዝጋ', 'Close'), closeApp); b.style.marginTop = '20px'; v.appendChild(b);
  }
  /* coming back (from the chat, the bank app): look again, quietly */
  document.addEventListener('visibilitychange', function () { if (!document.hidden && Date.now() - lastLoad > 20000) load(); });
  window.addEventListener('online', function () { load(); });

  var old = kept();
  if (old) { use(old); last = sig(old); }
  else if (BOOT.pub) { use(BOOT.pub); data = JSON.parse(JSON.stringify(BOOT.pub)); data.me = null; data.wait = !!initData; }
  open1(false); paint();
  window.onTg = tgReady; tgReady();
  load(BOOT.me);
})();
</script>
</body>
</html>
`;
// What everybody sees: prices, questions, files, videos, news.
async function appPublic(ctx) {
  const s = await getSettings();
  let rating = null, reviews = [];
  try { const st = JSON.parse(s.review_stats || 'null'); if (st && st.n) rating = { avg: Math.round((st.sum / st.n) * 10) / 10, n: st.n }; } catch (e) {}
  try { reviews = JSON.parse(s.review_public || '[]').slice(0, 5); } catch (e) {}
  const or = (p, d) => p.catch(() => d);
  const [faq, downloads, news, gv] = await Promise.all([or(appFaq(), []), or(appDownloads(), []), or(appNews(ctx), null), or(guideVideos(), {})]);
  return {
    ok: true,
    plans: [
      { k: MAIN, am: '1 ዓመት', en: '1 year', etb: PRICE_ETB, days: MAIN_DAYS, best: true },
      { k: 'm3', am: PLANS.m3.am, en: PLANS.m3.en, etb: PLANS.m3.etb, days: PLANS.m3.days },
      { k: 'm1', am: PLANS.m1.am, en: PLANS.m1.en, etb: PLANS.m1.etb, days: PLANS.m1.days },
    ],
    freeMinutes: trialTerms(s).minutes, freeDays: trialTerms(s).week ? WEEK_DAYS : 0,
    rating, reviews,
    support: SUPPORT_URL, site: SITE_URL, bot: BOT_LINK, tiktok: TIKTOK_URL,
    faq, downloads, news,
    videos: GUIDE_VIDEOS.filter(([k]) => gv[k]).map(([k, label]) => ({ k, label, dur: gv[k].dur || 0, play: (gv[k].size || 0) <= GUIDE_MAX })),
  };
}
// The public part is also written into the page itself (GET /app), so prices
// and questions are there before the first answer. Copy in KV, renewed when it changed.
async function keepPublic(pub) {
  try { const v = JSON.stringify(pub); if ((await kvGet('app:pub')) !== v) await kvPut('app:pub', v, 30 * 86400); } catch (e) { /* the page asks for it */ }
}
async function appPage() {
  const v = await kvGet('app:pub');
  return v ? APP_HTML.replace('/*PUB*/null', () => v.replace(/</g, '\\u003c').replace(/\u2028|\u2029/g, ' ')) : APP_HTML;
}
// This person's part. Every question to the database goes out at the same time:
// one after another they took one to three seconds.
async function appMe(user) {
  const me = { name: user.first_name, licenses: [], codes: 0, trial: null, unread: 0, order: null, start: null };
  const part = (f) => f().catch(() => {});
  await Promise.all([
    part(async () => {
      const u = await DB.prepare("SELECT COUNT(*) AS n FROM support_msgs WHERE uid = ? AND dir = 'out' AND seen = 0").bind(String(user.id)).first();
      me.unread = (u && u.n) || 0;
    }),
    part(async () => {
      const today = ymd(todayEatDate());
      for (const c of await appLicRows(user.id)) {
        const exp = String(c.expiry || '00000000');
        const forever = exp === '00000000';
        const daysLeft = forever ? null : Math.round((parseYmd(exp) - parseYmd(today)) / 86400000);
        me.licenses.push({ forever, until: forever ? null : lastDay(exp), daysLeft, active: !c.revoked && (forever || daysLeft > 0) });
      }
    }),
    part(async () => {
      const rs = (await DB.prepare('SELECT order_id FROM activation_codes WHERE uid = ? AND redeemed_mid IS NULL AND revoked = 0 LIMIT 20').bind(user.id).all()).results || [];
      me.codes = (await Promise.all(rs.map((r) => giftOf(r.order_id)))).filter((g) => !g).length;   // gift codes are for a friend: My key shows them apart
    }),
    part(async () => {
      const g = await DB.prepare('SELECT * FROM trial_grants WHERE uid = ?').bind(user.id).first();
      if (g && g.status === 'active') {
        me.trial = { left: Math.max(0, Math.floor((g.seconds_total - g.seconds_used) / 60)), until: g.expires_at ? eatDay(g.expires_at) : null, ended: trialExpired(g) };
        if (isWeek(g)) { me.trial.days = weekLeftDays(g); me.trial.started = !!g.week_start; }
      }
    }),
    part(async () => { me.order = await appOrder(user.id); }),
    part(async () => { me.start = await appStart(user.id); }),
  ]);
  return me;
}
async function appInfo(user, ref, ctx) {
  const inv = user ? appInvite(user).catch(() => null) : null;
  const [pub, me] = await Promise.all([appPublic(ctx), user ? appMe(user) : null]);
  const keep = keepPublic(pub);
  if (ctx && ctx.waitUntil) ctx.waitUntil(keep); else await keep;
  const out = { ...pub, me };
  if (me) {
    me.invite = await inv;
    try { out.invited = me.invite ? null : await appInvitedBy(user, ref); } catch (e) { out.invited = null; }
  }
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
async function payState(uid, plan, gift, target, peek = false) {
  const known = await getFsm(uid);
  let mid = gift ? null : known && known.mid;
  let nonce = gift ? null : known && known.nonce;
  // the app: not opened from the panel's QR, so the app decides the computer
  if (!gift && target !== undefined && !nonce) { mid = target ? target.mid : null; nonce = null; }
  if (!peek) {
    if (!(known && known.step === 'payout')) await setFsm(uid, { step: 'photo', mid, nonce, hint: 1 });
    await setPlan(uid, plan);
    if (gift) await kvPut('gift:on:' + uid, JSON.stringify(gift), 3 * 86400);
    else await kvDel('gift:on:' + uid);
  }
  const offer = await referralOffer(uid, mid);
  const shown = planOffer(offer, plan);
  const price = await planPrice(plan, offer, mid);
  if (!peek && offer && price === shown.price) await quoteOffer(uid, offer);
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
// Every price this person would pay, asked while they look at the plans: the
// pay screen then opens at once. Nothing is written until they press Buy.
async function appPeek(user) {
  const q = {};
  await Promise.all([MAIN, 'm3', 'm1'].flatMap((p) => [0, 1].map(async (g) => { q[p + g] = await appQuote(user, p, !!g, false, true); })));
  return { ok: true, q };
}
async function appQuote(user, plan, gift, other, peek = false) {
  const pl = plan === 'm1' || plan === 'm3' ? plan : MAIN;
  const target = gift || other ? null : await appRenewTarget(user.id);
  const st = await payState(user.id, pl, gift ? { from: giftName(user) } : null, gift ? undefined : target, peek);
  const p = PLANS[pl];
  const full = p ? p.etb : PRICE_ETB;
  if (!peek) await addFunnel(user.id, gift ? 'app_gift' : 'app_buy');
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
// The licenses this Telegram account holds (customers.uid). A gift license from a friend or the owner has no account until its
// holder links it with the key (appClaim).
async function appLicRows(uid) {
  return ((await DB.prepare('SELECT machine_id, key, expiry, revoked FROM customers WHERE uid = ? ORDER BY machine_id LIMIT 20').bind(String(uid)).all()).results) || [];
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
// My key, in the app: licenses, unused codes.
async function appKeys(uid) {
  const licRows = appLicRows(uid);
  licRows.catch(() => {});
  const codeRows = Promise.resolve(DB.prepare('SELECT code, order_id FROM activation_codes WHERE uid = ? AND redeemed_mid IS NULL AND revoked = 0 ORDER BY created_at LIMIT 20').bind(String(uid)).all());
  codeRows.catch(() => {});
  const today = ymd(todayEatDate());
  const lic = [];
  try {
    for (const c of await licRows) {
      const exp = String(c.expiry || '00000000');
      const forever = exp === '00000000';
      const daysLeft = forever ? null : Math.round((parseYmd(exp) - parseYmd(today)) / 86400000);
      lic.push({ mid: c.machine_id, key: c.revoked ? null : c.key, forever, until: forever ? null : lastDay(exp), daysLeft, active: !c.revoked && (forever || daysLeft > 0) });
    }
  } catch (e) {}
  const codes = [], gifts = [];
  try {
    const rs = (await codeRows).results || [];
    const isGift = await Promise.all(rs.map((r) => giftOf(r.order_id)));
    rs.forEach((r, i) => (isGift[i] ? gifts : codes).push(r.code));
  } catch (e) {}
  return { ok: true, licenses: lic, codes, gifts };
}
// The questions, for the app: short, one language at a time (the chat keeps its own FAQ).
async function appFaq() {
  const t = trialTerms(await getSettings());
  const free = t.week ? [`${WEEK_DAYS} ቀን በነጻ፣ ሁሉም ክፍት`, `${WEEK_DAYS} days free, everything open`] : [`${t.minutes} ደቂቃ በነጻ`, `${t.minutes} minutes free`];
  const qa = (k, qAm, qEn, aAm, aEn) => ({ k, q: { am: qAm, en: qEn }, a: { am: aAm, en: aEn } });
  return [
    ...(t.on ? [qa('trial', 'በነጻ መሞከር እችላለሁ?', 'Can I try it free?',
      `አዎ፦ ${free[0]}። ፕሮግራሙን ይጫኑ፣ ቪዲዮ ይምረጡ፣ «ካፕሽን ፍጠር» ይጫኑ። ክፍያ አያስፈልግም።`,
      `Yes: ${free[1]}. Install the program, choose a video, press Make captions. No payment.`)] : []),
    qa('phone', 'በስልክ ይሠራል?', 'Does it work on a phone?',
      'ፕሮግራሙ የሚሠራው በኮምፒውተር ላይ ነው፦ Windows ወይም Mac። የተሠራውን ቪዲዮ ግን ወደ ስልክዎ መላክ ይችላሉ።',
      'The program runs on a computer: Windows or Mac. You can send the finished video to your phone.'),
    qa('need', 'ከየትኛው ኤዲተር ጋር ይሠራል?', 'Which editors does it work with?',
      'Premiere Pro እና After Effects (2022 ወይም ከዚያ በላይ)፣ CapCut በኮምፒውተር፣ DaVinci Resolve። ኤዲተር ከሌለዎት ቪዲዮውን በቀጥታ ከ Amharic Captions Studio ያውጡ።',
      'Premiere Pro and After Effects (2022 or newer), CapCut on a computer, and DaVinci Resolve. No editor? Export the video straight from Amharic Captions Studio.'),
    qa('private', 'ቪዲዮዬ ወደ ኢንተርኔት ይላካል?', 'Is my video sent online?',
      'አይላክም። ካፕሽኑ የሚሠራው በኮምፒውተርዎ ላይ ነው።', 'No. The captions are made on your own computer.'),
    qa('when', 'ኮዴ መቼ ይደርሰኛል?', 'When do I get my code?',
      'ስክሪንሾቱን ከላኩ በኋላ ብዙ ጊዜ በጥቂት ሰዓታት ውስጥ (በኢትዮጵያ የሥራ ሰዓት)። ኮዱ «ቁልፌ» ገጽ ላይ ይታያል፤ በቻቱም እናሳውቅዎታለን።',
      'Usually within a few hours of sending the screenshot (Ethiopian working hours). The code appears under My key, and we tell you in the chat.'),
    qa('key', 'ቁልፉ አልሠራም', 'My key does not work',
      '1. «ቁልፌ» ገጽ ላይ «ቅዳ» ን ተጭነው ሙሉውን ይቅዱ።\n2. ቁልፉ የሚሠራው ለተሠራለት ኮምፒውተር ብቻ ነው።\n3. ሲያግብሩ ኢንተርኔት ያስፈልጋል።\nአሁንም ካልሠራ የስህተቱን ስክሪንሾት ይላኩልን።',
      '1. Press Copy under My key, so nothing is missing.\n2. A key works only on the computer it was made for.\n3. You need internet while activating.\nStill not working? Send us a screenshot of the error.'),
    qa('newpc', 'ኮምፒውተር ቀየርኩ', 'I changed my computer',
      'በነጻ እናዛውርልዎታለን። በአዲሱ ኮምፒውተር ፕሮግራሙን ይክፈቱ፣ Machine ID ን ቀድተው «ያናግሩን» ላይ ይላኩልን።',
      'We move your license for free. Open the program on the new computer, copy the Machine ID and send it under Talk to us.'),
  ];
}
// Pictures and fonts are files of the Worker (public/app/s, wrangler [assets]):
// Cloudflare sends them without running this code. Only the film passes here:
// an iPhone plays one only when byte ranges are answered.
async function serveFilm(request) {
  let res = null;
  try { res = ASSETS && await ASSETS.fetch(new Request(new URL('/film/app-looks.mp4', request.url))); } catch (e) { /* below */ }
  if (!res || !res.ok) return new Response('not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  const buf = await res.arrayBuffer();
  const h = { 'Content-Type': 'video/mp4', 'Cache-Control': 'public, max-age=604800', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' };
  const r = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') || '');
  let from = 0;
  let to = buf.byteLength - 1;
  if (r && (r[1] || r[2])) {
    if (r[1]) { from = Number(r[1]); if (r[2]) to = Math.min(to, Number(r[2])); } else from = Math.max(0, buf.byteLength - Number(r[2]));
    if (from > to) return new Response(null, { status: 416, headers: { ...h, 'Content-Range': `bytes */${buf.byteLength}` } });
    h['Content-Range'] = `bytes ${from}-${to}/${buf.byteLength}`;
  }
  h['Content-Length'] = String(to - from + 1);
  return new Response(request.method === 'HEAD' ? null : buf.slice(from, to + 1), { status: h['Content-Range'] ? 206 : 200, headers: h });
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
          [{ text: '🎄 Genna gift', callback_data: 'admin:genna:show' }],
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
//   'users'  — everyone who ever used the bot (update news, with a download button)
function broadcastAudienceSql(kind = 'all') {
  const admins = adminUids();
  const not = admins.length ? ` AND uid NOT IN (${admins.map(() => '?').join(',')})` : '';
  const src = kind === 'users'
    ? "SELECT uid FROM (SELECT uid FROM funnel UNION SELECT uid FROM trial_grants UNION SELECT uid FROM orders UNION SELECT uid FROM customers) WHERE uid <> '' AND uid NOT LIKE 'pc:%'"
    : kind === 'buyers'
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

// The ready update message (📣 Broadcast → 🆕). Change the words here for the next one.
const NEWS_VERSION = '1.95.136';
const NEWS_TEXT =
  '🎉 <b>አዲሱ አማርኛ ካፕሽን ፕሮ ደርሷል!</b>\n\n' +
  '✨ ከ40 በላይ አዳዲስ የካፕሽን መልኮች\n' +
  '🎬 CapCut፦ በአንድ ንክኪ ቪዲዮዎና ካፕሽኑ CapCut ውስጥ ይገባሉ\n' +
  '🎞 DaVinci፦ ለከፈቱት ኤዲት ካፕሽን ይሠራል\n' +
  '✂️ ዝም ያለባቸውን ቦታዎች በተሻለ ይቆርጣል\n' +
  '✍️ የአማርኛ ጽሑፉ ይበልጥ ትክክል ሆኗል\n\n' +
  '<b>ፕሮግራሙ ካለዎት፦</b> ይክፈቱትና Update ይጫኑ። ፈቃድዎ እንዳለ ይቀጥላል።\n' +
  '<b>ገና ካልሞከሩት፦</b> 7 ቀን በነጻ፣ ሁሉም ክፍት። ከታች ያውርዱ። 👇\n\n' +
  '<i>The new version is here: 40+ new caption looks, one click to CapCut, captions for your open DaVinci edit, better silence cutting and more accurate Amharic. ' +
  'Have it? Open it and press Update; your license stays. New? 7 days free, everything open.</i>';
const NEWS_KB = () => [[{ text: '📥 አውርድ · Download', callback_data: 'dl:new' }]];

async function draftBroadcast(chatId, text) {
  const n = await audienceCount('all');
  const buyers = await audienceCount('buyers');
  const users = await audienceCount('users');
  if (!n && !users) {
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
    if (n) choices.push([{ text: `✅ Send to ${n}`, callback_data: `admin:bcast-send:${id}:all` }]);
  }
  if (users > n) choices.push([{ text: `✅ Everyone who used the bot (${users})`, callback_data: `admin:bcast-send:${id}:users` }]);
  if (text === NEWS_TEXT) {
    // the message sends people to the download: an old file would give them an old version
    const files = await tgDlFiles();
    const old = TG_DL_TARGETS.filter(([t]) => files[t] && !(files[t].version && verAtLeast(files[t].version, NEWS_VERSION)));
    if (old.length) {
      await sendText(chatId, '⚠️ <b>First send me the new program files.</b> The Telegram download is still old: ' +
        old.map(([t, label]) => `${esc(label)} ${files[t].version ? 'v' + esc(files[t].version) : ''}`).join(', ') + '.');
    }
  }
  choices.push([{ text: '✖ Cancel', callback_data: `admin:bcast-cancel:${id}` }]);
  await sendText(chatId,
    '📣 <b>Preview above.</b> Who should get it?\n\n' +
    `👤 <b>${buyers}</b> buyer(s) with an active key\n` +
    `👥 <b>${others}</b> other(s) who started an order but have no key\n` +
    (users > n ? `🌍 <b>${users}</b> people who ever used the bot (this one adds a 📥 Download button)\n` : '') + '\n' +
    '<i>Nothing has been sent yet.</i>',
    choices);
}

async function startBroadcast(chatId, messageId, cbId, id, kind = 'all') {
  // Claim the draft: a double tap or a Telegram retry cannot send it twice,
  // and a draft older than 30 minutes is no longer trusted.
  const claim = await DB.prepare(
    "UPDATE broadcasts SET status='sending', kind=CASE WHEN ?='users' THEN 'update' ELSE kind END WHERE id=? AND status='draft' AND created_at >= datetime('now','-30 minutes')"
  ).bind(kind, id).run();
  if (!claim || !claim.meta || claim.meta.changes < 1) {
    await answerCb(cbId, 'Already sent, cancelled or expired');
    return;
  }
  const aud = kind === 'genna' ? giftAudienceSql() : broadcastAudienceSql(kind === 'buyers' || kind === 'users' ? kind : 'all');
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
  const old = Date.now() - Date.parse(String(b.created_at).replace(' ', 'T') + 'Z') > 86400000;
  for (const r of results || []) {
    const res = b.kind === 'genna' ? await sendText(r.uid, b.text, GIFT_KB()) : await sendText(r.uid, b.text, b.kind === 'update' ? NEWS_KB() : undefined);
    // A short problem (network, Telegram busy or asking to slow down) is not
    // "blocked the bot": the row stays claimed and is tried again after 10
    // minutes, for a day. Before, that person never got the message at all.
    const code = (res && res.error_code) || 0;
    const later = !(res && res.ok) && (!code || code === 429 || code >= 500);
    if (later && !old) { if (code === 429) break; continue; }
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


// Where people come from: t.me/AmharicCaptionsBot?start=<place> or <place>_<name>.
const SOURCE_RE = /^(tiktok|instagram|facebook|youtube|telegram|group|website|banner|friend)(_[a-z0-9]{1,16})?$/;
async function sourceLines() {
  try {
    const { results } = await DB.prepare(
      "SELECT s.event AS e, COUNT(*) AS n, SUM(EXISTS(SELECT 1 FROM funnel f WHERE f.uid = s.uid AND f.event IN ('tg_download', 'trial_grant') AND f.ts >= s.ts)) AS got, " +
      "SUM(EXISTS(SELECT 1 FROM funnel f WHERE f.uid = s.uid AND f.event = 'approved' AND f.ts >= s.ts)) AS paid " +
      "FROM (SELECT uid, event, MIN(ts) AS ts FROM funnel WHERE event LIKE 'src!_%' ESCAPE '!' AND ts >= datetime('now', '-30 days') GROUP BY uid, event) s " +
      'GROUP BY s.event ORDER BY n DESC LIMIT 12').all();
    if (!results || !results.length) return '';
    return '<b>Where they came from — last 30 days:</b>\n' +
      results.map((r) => `   ${esc(String(r.e).slice(4))}: ${r.n} came · ${r.got || 0} got the program · ${r.paid || 0} paid`).join('\n') + '\n\n';
  } catch (e) { return ''; }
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
    `🟥 Approved: ${counts.approved} (${pct(counts.order_confirmed, counts.approved)} of confirmed)\n\n` + (await sourceLines()) +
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
  // 1.95.128: "Fix it for me" pressed, and how it ended
  'fix_engine', 'fix_engine_ok', 'fix_engine_fail',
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
// Open on its own dates (/genna) while the full week is on. One gift per computer. The program is asked to update first
// when it is old, but the gift works in the old one too.
async function giftWindow() {
  const s = await getSettings();
  const t = gennaTerms(s);
  return { on: t.gift && s.trial_enabled !== '0', open: t.gift && s.trial_enabled !== '0' && t.inside, start: t.start, end: t.end };
}
// The program speaks of the 7 days since 1.95.103. Newer than that needs no
// "update first" (it updates by itself; a Mac is often a version behind).
const GIFT_VERSION = '1.95.103';
async function programIsCurrent(mid) {
  try {
    const b = JSON.parse((await kvGet('beacon:' + mid)) || 'null');
    return !!(b && b.v && verAtLeast(b.v, GIFT_VERSION));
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
      '💻 <b>ፕሮግራሙ አስቀድሞ አለዎት?</b> ይክፈቱትና <b>Update</b> ን ይጫኑ፤ ስጦታው እዚያው ይከፈታል።\n' +
      '<i>Already have the program? Open it and press Update: your gift opens right there.</i>\n\n' +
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
  // people without the program take it from here: an old file starts them on an old version
  const files = await tgDlFiles();
  const oldFiles = TG_DL_TARGETS.filter(([t]) => files[t] && !(files[t].version && verAtLeast(files[t].version, GIFT_VERSION)));
  if (oldFiles.length) {
    await sendText(chatId, '⚠️ <b>First send me the new program files.</b> The Telegram download is still old: ' +
      oldFiles.map(([t, label]) => `${esc(label)} ${files[t].version ? 'v' + esc(files[t].version) : ''}`).join(', ') + '.');
  }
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
      if (step >= 2 && await codeInsteadOfBuy(g.uid)) continue;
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

// ── 💰 Paid, but not working yet (2026-12-26) ──────────────────────────────
// Real data: four people paid, got their code and never typed it in; one of
// them kept using the free minutes for three weeks. Two orders with payment
// screenshots waited 18 days. Nobody was told. Now the owner gets one message
// a day while money waits, with a button that reminds the buyers; and a buyer
// with an unused code never gets a "buy" message, but the code.
const CODE_REMIND_MAX = 3;
const CODE_REMIND_DAYS = 5;
async function unusedCodes(uid) {
  let rows = [];
  try {
    rows = (await DB.prepare(
      'SELECT a.code, a.uid, a.expiry, a.order_id, a.created_at, o.username FROM activation_codes a LEFT JOIN orders o ON o.id = a.order_id ' +
      "WHERE a.redeemed_mid IS NULL AND a.revoked = 0 AND a.order_id > 0 AND a.uid <> '' " +
      "AND (a.expiry = '00000000' OR a.expiry > ?) AND a.uid NOT IN (SELECT uid FROM customers WHERE revoked = 0 AND uid IS NOT NULL) " +
      (uid ? 'AND a.uid = ? ' : "AND a.created_at <= datetime('now', '-1 day') ") + 'ORDER BY a.created_at DESC LIMIT 40')
      .bind(...[ymd(todayEatDate())].concat(uid ? [String(uid)] : [])).all()).results || [];
  } catch (e) { return []; }                              // 0019 not applied
  const out = [];
  for (const a of rows) if (!isAdmin(a.uid) && !(await giftOf(a.order_id))) out.push(a);
  return out;
}
function codeReminderText(a) {
  const until = a.expiry && a.expiry !== '00000000' ? lastDay(a.expiry) : '';
  return '🔑 <b>ከፍለዋል፣ ግን ፕሮግራሙ ገና አልነቃም።</b>\n<i>You paid, but the program is not active yet.</i>\n\n' +
    `የማግበሪያ ኮድዎ · Your activation code:\n<code>${esc(a.code)}</code>\n\n` +
    '<b>①</b> በኮምፒውተርዎ ላይ ፕሮግራሙን ይክፈቱ · <i>open the program on your computer</i>\n' +
    '<b>②</b> ኮዱን <b>«የፈቃድ ቁልፍ»</b> ላይ ይጻፉ · <i>type the code into “License key”</i>\n' +
    '<b>③</b> <b>«አግብር»</b> ን ይጫኑ · <i>press Activate</i>\n\n' +
    (until ? `📅 ፈቃድዎ እስከ <b>${until}</b> ይሰራል · <i>your license works until ${until}</i>\n\n` : '') +
    'ከከበደዎት ይጻፉልን፤ እኛ እናነቃልዎታለን።\n<i>Need help? Write to us and we will do it with you.</i>';
}
const CODE_REMIND_KB = () => [[INSTALL_BTN], [SUPPORT_BTN]];
// True when this person already paid: they got their code instead of a "buy" message.
async function codeInsteadOfBuy(uid) {
  const a = (await unusedCodes(uid))[0];
  if (!a) return false;
  await sendText(uid, codeReminderText(a), CODE_REMIND_KB());
  return true;
}
async function codesToRemind() {
  const out = [];
  for (const a of await unusedCodes()) {
    let st = null;
    try { st = JSON.parse((await kvGet('coderem:' + a.code)) || 'null'); } catch (e) {}
    if (st && (st.n >= CODE_REMIND_MAX || Date.now() - st.at < CODE_REMIND_DAYS * 86400000)) continue;
    a.sent = (st && st.n) || 0;
    out.push(a);
  }
  return out;
}
// Cron (6-hourly), once a day by day: what waits for the owner.
async function remindMoneyWaiting() {
  try {
    const eat = new Date(Date.now() + 3 * 3600 * 1000);
    const day = eat.toISOString().slice(0, 10);
    if (eat.getUTCHours() < 8 || eat.getUTCHours() >= 21) return;
    if ((await getSettings()).money_digest_day === day) return;
    const p = await DB.prepare("SELECT COUNT(*) AS n, CAST(julianday('now') - julianday(MIN(created_at)) AS INTEGER) AS d FROM orders " +
      "WHERE status = 'pending' AND created_at <= datetime('now', '-3 hours')").first();
    const codes = await codesToRemind();
    if (!(p && p.n) && !codes.length) return;
    await setSetting('money_digest_day', day);
    const kb = [];
    let text = '💰 <b>Money is waiting</b>\n';
    if (p && p.n) {
      text += `\n📥 <b>${p.n}</b> order${p.n > 1 ? 's' : ''} sent a payment and wait${p.n > 1 ? '' : 's'} for your answer` + (p.d > 0 ? ` (the oldest: ${p.d} day${p.d > 1 ? 's' : ''})` : '') + '.\n';
      kb.push([{ text: `📥 Answer the orders (${p.n})`, callback_data: 'admin:queue' }]);
    }
    if (codes.length) {
      text += `\n🔑 <b>${codes.length}</b> paid but never activated:\n` + codes.slice(0, 10).map((a) =>
        `• #${a.order_id} ${a.username ? '@' + esc(a.username) : '<code>' + esc(a.uid) + '</code>'} · since ${String(a.created_at).slice(0, 10)}` + (a.sent ? ` · reminded ${a.sent}×` : '')).join('\n') +
        (codes.length > 10 ? `\n… and ${codes.length - 10} more` : '') +
        '\n\n<i>They get their code again with 3 easy steps. Press to see the message first.</i>\n';
      kb.push([{ text: `🔑 Remind them (${codes.length})`, callback_data: 'admin:coderem' }]);
      // the owner's own test orders: one press and they never come back
      const tests = codes.slice(0, 9).map((a) => ({ text: `🧪 #${a.order_id} is a test`, callback_data: 'admin:codetest:' + a.order_id }));
      for (let i = 0; i < tests.length; i += 3) kb.push(tests.slice(i, i + 3));
    }
    for (const adm of adminUids()) await sendText(adm, text, kb);
  } catch (e) { log('warn', 'money_waiting_failed', { err: String((e && e.message) || e) }); }
}
// Owner: "this one is a test" - never listed or reminded again (the code itself still works).
async function adminCodeTest(chatId, messageId, cbId, fromUid, orderId, markup) {
  const a = await DB.prepare('SELECT code FROM activation_codes WHERE order_id = ?').bind(Number(orderId) || 0).first();
  if (!a) { await answerCb(cbId, 'Not found'); return; }
  await kvPut('coderem:' + a.code, JSON.stringify({ n: CODE_REMIND_MAX, at: Date.now(), test: 1 }));
  await audit(fromUid, 'code_test', '#' + orderId);
  await answerCb(cbId, `#${orderId}: test, hidden`);
  const left = (await codesToRemind()).length;
  const kb = ((markup && markup.inline_keyboard) || [])
    .map((row) => row.filter((b) => b.callback_data !== 'admin:codetest:' + orderId && !(b.callback_data === 'admin:coderem' && !left))
      .map((b) => (b.callback_data === 'admin:coderem' ? { text: `🔑 Remind them (${left})`, callback_data: b.callback_data } : b)))
    .filter((row) => row.length);
  await editKeyboard(chatId, messageId, kb);
}
// Owner: the message first, then Send.
async function adminCodeRemind(chatId, cbId, fromUid, go) {
  const codes = await codesToRemind();
  if (!codes.length) { await answerCb(cbId, 'No one to remind now'); return; }
  if (!go) {
    await answerCb(cbId, 'Preview');
    await sendText(chatId, codeReminderText(Object.assign({}, codes[0], { code: 'XXXX-XXXX' })), CODE_REMIND_KB());
    await sendText(chatId, `🔑 <b>Preview above.</b> It goes to <b>${codes.length}</b>, each with their own code.\n<i>Nothing has been sent yet.</i>`,
      [[{ text: `✅ Send to ${codes.length}`, callback_data: 'admin:coderem:go' }]]);
    return;
  }
  await answerCb(cbId, 'Sending…');
  let ok = 0;
  for (const a of codes) {
    await kvPut('coderem:' + a.code, JSON.stringify({ n: a.sent + 1, at: Date.now() }), 200 * 86400);   // first: a second press never sends twice
    const r = await sendText(a.uid, codeReminderText(a), CODE_REMIND_KB());
    if (r && r.ok) ok++;
  }
  await audit(fromUid, 'code_reminders', `${ok}/${codes.length}`);
  await sendText(chatId, `🔑 Sent to <b>${ok}</b> of ${codes.length}.` + (ok < codes.length ? ' The others blocked the bot.' : ''));
}

// The free minutes ran out: one friendly message with the Buy button.
async function nudgeTrialDone(mid) {
  const g = await trialGrant(mid);
  if (!g || g.nudged) return;
  const r = await DB.prepare('UPDATE trial_grants SET nudged = 1 WHERE machine_id = ? AND nudged = 0').bind(mid).run();
  if (!r || !r.meta || r.meta.changes < 1) return;
  if (!isPcUid(g.uid) && await codeInsteadOfBuy(g.uid)) return;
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
      if (ended && await codeInsteadOfBuy(g.uid)) continue;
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
      : `🎁 <b>Switch to ${WEEK_DAYS} full days?</b>\n\nNew computers get ${WEEK_DAYS} days with everything open, from their first caption. The bot texts change by themselves. The ${WEEK_DAYS}-day Genna gift opens on its dates (/genna).\n\n<i>Do it after the new program version and the website are out. You can switch back any time.</i>`,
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
    if (t === 'new') { await answerCb(cbId, ''); await showTgDownload(chatId, null); return; } // from the news: the news stays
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
    else if (action === 'codetest') await adminCodeTest(chatId, messageId, cbId, fromUid, parts[2], cb.message && cb.message.reply_markup);
    else if (action === 'coderem') await adminCodeRemind(chatId, cbId, fromUid, parts[2] === 'go');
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
        '<i>You choose who gets it after the preview. Admins are skipped. Changed your mind? Send /start.</i>',
        [[{ text: '🆕 Use the ready update message', callback_data: 'admin:bcast-news' }]]);
    }
    else if (action === 'bcast-news') {
      await kvDel('bcast:await:' + fromUid);
      await answerCb(cbId, 'Preview');
      await draftBroadcast(chatId, NEWS_TEXT);
    }
    else if (action === 'genna') {
      const a = parts[2];
      if (a === 'on' || a === 'off') { await setSetting('genna_on', a === 'on' ? '1' : '0'); await audit(fromUid, 'genna_' + a); }
      await answerCb(cbId, '');
      if (a === 'send') await draftGiftBroadcast(chatId);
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
    'Amharic captions in minutes, offline.' + (t.on ? (t.week ? ` ${WEEK_DAYS} days free, everything open.` : ` Try ${t.minutes} minutes free.`) : '');
  const short = 'የአማርኛ ካፕሽን በደቂቃዎች · Premiere · CapCut · DaVinci' +
    (t.on ? (t.week ? ` · ${WEEK_DAYS} ቀን በነጻ` : ` · ${t.minutes} ደቂቃ በነጻ`) : '') + ' · amhariccaption.com';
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
  async fetch(request, env, ctx) {
    initEnv(env);
    const url = new URL(request.url);

    // GET /setwebhook?url=... helper (also acts as health check)
    if (request.method === 'GET' && (url.pathname === '/app' || url.pathname === '/app/')) {
      return new Response(await appPage(), { headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=60, stale-while-revalidate=604800',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://telegram.org; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' https://amhariccaption.com data:; media-src 'self' https://amhariccaption.com; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org",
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
        const row = await DB.prepare(
          `INSERT INTO rl_counters (k, n, window_end) VALUES (?, 1, ?)
           ON CONFLICT(k) DO UPDATE SET
             n          = CASE WHEN rl_counters.window_end <= ? THEN 1 ELSE rl_counters.n + 1 END,
             window_end = CASE WHEN rl_counters.window_end <= ? THEN ? ELSE rl_counters.window_end END
           RETURNING n`
        ).bind(k, end, now, now, end).first();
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
    if (request.method === 'POST' && /^\/api\/app\/(me|act|quote|pay|order|keys|claim|support|thread)$/.test(url.pathname)) {
      let body;
      try { body = await request.json(); } catch { return json({ ok: false, error: 'bad json' }, 400); }
      const user = await appUser(body && body.initData);
      if (url.pathname === '/api/app/me') {
        // a signed-in person counts alone (one mobile network shares an address between thousands), and does not wait for the count
        if (!user && await rlHit('rl:appme:' + clientIp(), 60, 60)) return json({ ok: false, error: 'throttled' }, 429);
        const [hit, info] = await Promise.all([user ? rlHit('rl:appme:u' + user.id, 60, 60) : false, appInfo(user, body && body.ref, ctx)]);
        return hit ? json({ ok: false, error: 'throttled' }, 429) : json(info);
      }
      if (!user) return json({ ok: false, error: 'auth' }, 401);
      if (url.pathname === '/api/app/order' || url.pathname === '/api/app/keys') {
        if (await rlHit('rl:appread:' + user.id, 40, 60)) return json({ ok: false, error: 'throttled' }, 429);
        return json(url.pathname === '/api/app/keys' ? await appKeys(user.id) : { ok: true, order: await appOrder(user.id) });
      }
      if (url.pathname === '/api/app/quote') {
        if (await rlHit('rl:appquote:' + user.id, 20, 60)) return json({ ok: false, error: 'throttled' }, 429);
        if (body && body.peek) return json(await appPeek(user));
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
    // GET/HEAD /app/s/hero.mp4 — the Mini App's opening film (its other files: public/app/s)
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/app/s/hero.mp4') return serveFilm(request);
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
        return json({ ok: false, reason: 'not_found' });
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
        // the order was deleted after 30 days: the sales record keeps the plan
        // (without it a 1-month gift opened late became a full year)
        if (!gp) { try { const sp = await DB.prepare('SELECT plan FROM sales WHERE order_id=?').bind(ac.order_id).first(); gp = sp && sp.plan; } catch (e) { /* 0028 */ } }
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
    await remindMoneyWaiting();
    await trialDigest();
    await remindTgDownload();
    await remindRenewals();
    await remindTrialWeek();
    await remindWeeks();
    await remindReviews();
    await helpStuckUsers();
    await pruneOld();
    await remindReferralPayouts();
    await sendMonthlyPartnerReports();
  },
};
