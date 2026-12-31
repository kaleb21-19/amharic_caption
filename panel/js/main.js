/*
 * Amharic Captions panel controller.
 * Runs inside CEP Chromium with Node integration, so it can spawn ffmpeg and
 * the Ethio-ASR Python transcription, then hand the SRT to Premiere via
 * ExtendScript.
 */
'use strict';

const APP_VERSION = '1.95.150';

// Panel language (js/i18n.js). L() returns the Amharic for a known English UI
// string when the panel is in Amharic, else the English; it degrades to a
// no-op if i18n.js is not loaded.
function L(s) { return (typeof T === 'function') ? T(s) : s; }

// Language switch (header / onboarding toggle): re-render every piece of
// dynamic text that was built in the old language. Static HTML is handled by
// i18n.js itself; the engine Log intentionally stays English. Registered this
// early (callbacks run later, on click) and each step is guarded, so a panel
// that failed part-way through loading still switches what it did render.
if (typeof i18nOnChange === 'function') {
  i18nOnChange(() => {
    const steps = [
      () => { LICENSED_REFRESH = true; updateLicenseUI(); }, // re-render only; no scroll
      () => renderFontPill(AMH_FONT),
      () => renderHealthList(),
      () => {
        const txt = document.getElementById('statusText');
        if (txt && STATUS_EN) txt.textContent = L(STATUS_EN);
      },
      () => {
        const rv = document.getElementById('review');
        if (rv && rv.classList.contains('show')) renderReview();
      },
      () => { syncClientButton(); renderClientPanel(); },
      () => syncMemoryButton(),   // 1.95.76: «Memory (24)» stayed English after EN / አማ
      () => {
        const pl = document.getElementById('progLabel');
        if (pl && PROGRESS_EN) pl.textContent = L(PROGRESS_EN);
      },
      () => renderStyleStrip(),   // 1.94.4: the NEW tags follow the language
      () => refreshSourceLine(true),   // 1.95.88: "▶ seq · 1 ክሊፕ" stayed Amharic after አማ -> EN
    ];
    steps.forEach((step) => { try { step(); } catch (e) {} });
  });
}

const csi = new CSInterface();

// Host application: 'PPRO' (Premiere Pro) or 'AEFT' (After Effects). The panel
// is shared; only the ExtendScript layer differs (jsx/host_ae.jsx overrides
// host.jsx's entry points inside After Effects, see loadHostLayer()).
const HOST_APP = (() => {
  try {
    const env = JSON.parse(window.__adobe_cep__.getHostEnvironment());
    if (env && env.appName === 'AEFT') return 'AEFT';
  } catch (e) {}
  return 'PPRO';
})();
const IS_AE = HOST_APP === 'AEFT';
const HOST_NAME = IS_AE ? 'After Effects' : 'Premiere';

// True in a lite package until the one-time model download has finished
// (see resolveModelDir / initModelDownload). Generate stays disabled.
let MODEL_MISSING = false;

// After Effects words for the source picker (a comp has layers, not clips).
// Re-keyed so the language toggle keeps the AE wording in both languages.
if (IS_AE) {
  [['srcClip', 'src.clip.ae', 'Selected Layer'],
   ['srcWhole', 'src.whole.ae', 'Whole Comp'],
   ['reviewPlace', 'rev.place.ae', '✓ Add to composition'],
   ['reviewSub', 'rev.sub.ae', 'edit text & times, then add them to the composition']].forEach(([id, key, en]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute('data-i18n', key);
    el.__i18nEn = en;
    el.textContent = en;
  });
  if (typeof i18nApplyStatic === 'function') i18nApplyStatic();
}

// ─────────────────────────────────────────────────────────────────────────────
// License system (runs FIRST, independently of CEP Node, so it also works in a
// plain browser for testing). New Machine IDs are random 16-hex installation
// identifiers, stored locally. Legacy 8-hex IDs remain readable for recovery.
// License keys are HMAC-SHA256 signed and displayed in AMH- groups.
// ─────────────────────────────────────────────────────────────────────────────
// No HMAC secret is embedded here (ever). Key authenticity is decided by the
// server /api/validate; this file only does a quick structural check so a
// wrong key is rejected locally before a network round-trip.

// ── Cloudflare Worker API URL (server-side trial + key validation) ──────────
// Deployed Worker URL — see tools/telegram-worker/DEPLOY.md.
const API_URL = 'https://amharic-captions-bot.amhcaps.workers.dev';

// The extension API is public by design: a desktop panel cannot keep a
// meaningful shared secret. License authenticity is enforced by the Worker's
// HMAC + D1 lookup; do not treat a client-embedded API key as authentication.
// Deployments may set AMH_REQUIRE_API_KEY=1 as an optional infrastructure gate,
// but that gate cannot protect a public desktop client.
const API_KEY_HINT = '';

function apiHeaders() {
  const headers = {};
  if (API_KEY_HINT) headers['X-Api-Key'] = API_KEY_HINT;
  return headers;
}

const API_TIMEOUT_MS = 15000;
const TRIAL_SYNC_TIMEOUT_MS = 3000;
async function apiGet(path, timeoutMs) {
  timeoutMs = timeoutMs || API_TIMEOUT_MS;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { if (controller) controller.abort(); }, timeoutMs);
  try {
    const res = await fetch(API_URL + path, { method: 'GET', headers: apiHeaders(), signal: controller && controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) { return null; }
  finally { clearTimeout(timer); }
}

async function apiPost(path, body) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(() => { if (controller) controller.abort(); }, API_TIMEOUT_MS);
  try {
    const headers = { 'Content-Type': 'application/json', ...apiHeaders() };
    const res = await fetch(API_URL + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller && controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) { return null; }
  finally { clearTimeout(timer); }
}

// ── Machine identity — Node-persisted, outside CEP's removable storage ───────
// The panel runs inside CEP Chromium with Node integration (manifest has
// --enable-nodejs, so `require` exists here — but NOT in a plain-browser test
// page). The license anchor mid stays a random 16-hex value (legacy 8-hex
// records remain readable), but its source file
// now lives in the user's HOME directory: clearing CEP cookies, uninstalling
// the extension, or reinstalling CEP does NOT reset it, so deleting
// localStorage no longer regenerates a fresh trial/license machine. A host
// fingerprint (username + home-directory + platform) is stored alongside so
// support can spot a record that was copied onto another PC. New records use a
// random 16-hex installation ID; legacy 8-hex IDs remain readable. Degrades to
// localStorage-only when Node's fs/os are unavailable (plain browser test page).
const NODE = (typeof require === 'function') ? require : null;
const nodeFs = (() => { try { return NODE && NODE('fs'); } catch (e) { return null; } })();
const nodeOs = (() => { try { return NODE && NODE('os'); } catch (e) { return null; } })();
const nodePath = (() => { try { return NODE && NODE('path'); } catch (e) { return null; } })();

function identityHome() {
  if (!nodeOs) return null;
  // AMH_MACHINE_HOME optionally relocates the identity store (support /
  // portable installs / tests). Defaults to the user's home directory.
  return (process && process.env && process.env.AMH_MACHINE_HOME)
    || (nodeOs.homedir && nodeOs.homedir()) || null;
}

function identityFile(name) {
  const home = identityHome();
  if (!home) return null;
  if (nodePath && nodePath.join) return nodePath.join(home, name);
  return home + '/' + name;
}

function machineFilePath() {
  return identityFile('.amharic_captions_machine.json');
}

// 1.90.2: a second copy of the Machine ID in the system's app-data folder
// (amh_license.py reads the same two places). On one computer the home-folder
// file could not be kept — 141 new IDs in a week, one per start — and a
// license is tied to the ID, so it would have stopped at the next start.
function machineAltPath() {
  const env = (typeof process !== 'undefined' && process.env) || {};
  if (env.AMH_MACHINE_HOME) return identityFile('.amharic_captions_machine.alt.json');
  if (!nodeOs || !nodePath || !nodePath.join) return null;
  const home = nodeOs.homedir && nodeOs.homedir();
  const plat = nodeOs.platform && nodeOs.platform();
  const base = plat === 'win32' ? (env.APPDATA || (home && nodePath.join(home, 'AppData', 'Roaming')))
    : plat === 'darwin' ? (home && nodePath.join(home, 'Library', 'Application Support'))
      : (home && nodePath.join(home, '.config'));
  return base ? nodePath.join(base, 'AmharicCaptions', 'machine.json') : null;
}
function saveMachineAlt(id, host) {
  const a = machineAltPath();
  if (!a || !nodeFs) return false;
  try {
    nodeFs.mkdirSync(nodePath.dirname(a), { recursive: true });
    nodeFs.writeFileSync(a, JSON.stringify({ id: id, host: host || null, hv: HOST_FP_VERSION }), { encoding: 'utf8' });
    return !!parseMachineRecord(nodeFs.readFileSync(a, 'utf8'));
  } catch (e) { return false; }
}
function loadMachineAlt() {
  const a = machineAltPath();
  if (!a || !nodeFs) return null;
  try { return parseMachineRecord(nodeFs.readFileSync(a, 'utf8')); } catch (e) { return null; }
}

// The license lives in the HOME DIRECTORY, not just localStorage. CEP's
// localStorage is per-extension AND per-host-version — the real cache path is
//   ~/Library/Caches/CSXS/cep_cache/PPRO_<ver>_com.amharic.captions.panel/
// so a Premiere upgrade hands the panel a brand-new empty store and the
// customer silently loses a license they paid for, with no way back (the
// server has no mid-only lookup; /api/validate needs the key itself).
// Observed in the wild 2026-09-22. Keep this file separate from the machine
// record so a license write can never endanger the machine ID.
function licenseFilePath() {
  return identityFile('.amharic_captions_license.json');
}

// Bump when the fingerprint inputs change, so records stamped by an older
// algorithm are never compared against a newer one (that would flag every
// existing install as "moved to another computer" exactly once).
const HOST_FP_VERSION = 2;

function hostFingerprint() {
  try {
    if (!nodeOs || !NODE) return null;
    const u = nodeOs.userInfo && nodeOs.userInfo();
    // Deliberately NOT os.hostname(). On macOS it follows the network —
    // "Name.local" on Wi-Fi, "Name.lan" on some routers, bare "Name"
    // otherwise — so a paying customer changing networks saw "This machine
    // record was created on another computer. ... contact support", for a
    // machine that had not changed at all. username+homedir+platform still
    // catches a record copied to a different PC or a different account, which
    // is the only thing this flag is for.
    const raw = [
      String((u && u.username) || ''),
      String((u && u.homedir) || ''),
      String((nodeOs.platform && nodeOs.platform()) || '')
    ].join('|');
    return NODE('crypto').createHash('sha256').update(raw).digest('hex').slice(0, 8);
  } catch (e) { return null; }
}

const MACHINE_ID_LENGTH = 16; // 64 bits for new installation identities

function randomMachineId() {
  if (NODE) {
    try {
      return Array.from(NODE('crypto').randomBytes(MACHINE_ID_LENGTH / 2))
        .map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (e) {}
  }
  return Array.from((window.crypto || globalThis.crypto).getRandomValues(new Uint8Array(MACHINE_ID_LENGTH / 2)))
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

function parseMachineRecord(raw) {
  try {
    const rec = JSON.parse(raw);
    if (rec && (/^[0-9a-f]{8}$/.test(rec.id) || new RegExp('^[0-9a-f]{' + MACHINE_ID_LENGTH + '}$').test(rec.id))) {
      return {
        id: rec.id,
        host: typeof rec.host === 'string' ? rec.host : null,
        hv: Number(rec.hv) || 1
      };
    }
  } catch (e) {}
  return null;
}

function loadMachineRecord() {
  const p = machineFilePath();
  if (!p || !nodeFs) return null;
  // 1.80.1: the Studio reads through its local bridge, and one failed read at
  // start made up a NEW Machine ID while the engine kept the file's — a free
  // job then failed with "Trial ticket is for a different machine" (a
  // customer's problem report). A read that throws is tried again; only a
  // missing or unreadable-as-a-record file counts as "no record".
  for (let i = 0; i < 3; i++) {
    try {
      const primary = parseMachineRecord(nodeFs.readFileSync(p, 'utf8'));
      if (primary) return primary;
      break;                                   // read fine, not a record
    } catch (e) {
      if (e && e.code === 'ENOENT') break;     // no file: nothing to retry
    }
  }
  // A crash during a direct write must not mint a new paid license identity.
  // Recover the last complete record before considering a fresh machine.
  try {
    const backup = parseMachineRecord(nodeFs.readFileSync(p + '.bak', 'utf8'));
    if (backup) {
      saveMachineRecord(backup.id, backup.host);
      return backup;
    }
  } catch (e) {}
  // 1.90.2: the second copy, when the home-folder file is gone or unreadable
  const alt = loadMachineAlt();
  if (alt) {
    saveMachineRecord(alt.id, alt.host);
    return alt;
  }
  return null;
}

function saveMachineRecord(id, host) {
  const altOk = saveMachineAlt(id, host);
  return saveMachinePrimary(id, host) || altOk;
}
function saveMachinePrimary(id, host) {
  const p = machineFilePath();
  if (!p || !nodeFs) return false;
  const tmp = p + '.tmp-' + process.pid + '-' + Date.now();
  try {
    nodeFs.mkdirSync(require('path').dirname(p), { recursive: true });
    nodeFs.writeFileSync(tmp, JSON.stringify({ id: id, host: host || null, hv: HOST_FP_VERSION }), { encoding: 'utf8', mode: 0o600 });
    try { nodeFs.chmodSync(tmp, 0o600); } catch (e) {}
    // Keep one known-good copy before replacing the primary. Never overwrite a
    // valid backup with a truncated primary while recovering from corruption.
    try {
      if (nodeFs.existsSync(p)) {
        const current = parseMachineRecord(nodeFs.readFileSync(p, 'utf8'));
        if (current) nodeFs.copyFileSync(p, p + '.bak');
      }
    } catch (e) {}
    try {
      nodeFs.renameSync(tmp, p);
    } catch (e) {
      // Windows can refuse rename-over-existing; the backup still protects the
      // next boot if this fallback is interrupted.
      nodeFs.copyFileSync(tmp, p);
      nodeFs.unlinkSync(tmp);
    }
    try { nodeFs.chmodSync(p, 0o600); } catch (e) {}
    return true;
  } catch (e) {
    try { nodeFs.unlinkSync(tmp); } catch (cleanupError) {}
    return false;
  }
}

// 1.90.2: true when neither copy could be kept (the warning under the license)
let MACHINE_ID_UNSAVED = false;
function getOrCreateMachineId() {
  // 1) Node-persisted record is the source of truth.
  const rec = loadMachineRecord();
  if (rec) {
    try { localStorage.setItem('amh.machineId', rec.id); } catch (e) {}
    // keep the second copy the same (installs from before 1.90.2 have none)
    const alt = loadMachineAlt();
    if (!alt || alt.id !== rec.id) saveMachineAlt(rec.id, rec.host);
    return rec.id;
  }
  // 2) A legacy localStorage id migrates into the Node file so existing
  //    license holders keep the same machine (no re-key after this update).
  const legacy = localStorage.getItem('amh.machineId');
  if (legacy && (/^[0-9a-f]{8}$/.test(legacy) || new RegExp('^[0-9a-f]{' + MACHINE_ID_LENGTH + '}$').test(legacy))) {
    if (!saveMachineRecord(legacy, hostFingerprint()) && NODE) MACHINE_ID_UNSAVED = true;
    return legacy;
  }
  // 3) Brand-new machine.
  const id = randomMachineId();
  if (!saveMachineRecord(id, hostFingerprint()) && NODE) MACHINE_ID_UNSAVED = true;
  try { localStorage.setItem('amh.machineId', id); } catch (e) {}
  return id;
}

// True when the home-dir record was created on a different host than the one
// it is now running on (record copied onto another PC / user reinstalled under
// a different account). We flag it for the UI instead of silently cycling the
// identity, which would make a legitimately-reinstalled license invalid.
const MACHINE_HOST_MISMATCH = (() => {
  const rec = loadMachineRecord();
  const cur = hostFingerprint();
  if (!rec || !cur) return false;
  if (rec.hv !== HOST_FP_VERSION) {
    // Stamped by the old hostname-based algorithm, so its value is not
    // comparable to `cur`. Re-stamp with the stable fingerprint and stay
    // quiet: warning here would show "created on another computer" to every
    // existing install exactly once, which is the false alarm this removes.
    // The machine ID is passed through untouched, so the license stays valid.
    saveMachineRecord(rec.id, cur);
    return false;
  }
  return !!rec.host && cur !== rec.host;
})();

const MACHINE_ID = getOrCreateMachineId();
if (MACHINE_ID_UNSAVED) { try { setTimeout(() => track('err_id_unsaved'), 0); } catch (e) {} }

// Boot ping: announce {version, mid} so support can tell which build a machine
// is running. Fire-and-forget, and genuinely once per day.
//
// The comment here used to claim "once per day" while the code pinged on EVERY
// panel open — an editor who opens Premiere four times a day sent four. That
// is free at one customer and is the difference between fitting in a request
// budget and not at ten thousand, for telemetry nobody reads more than once.
const PING_KEY = 'amh.lastPing';
const PING_EVERY_MS = 24 * 60 * 60 * 1000;
function pingPanel() {
  try {
    let last = 0;
    try { last = Number(localStorage.getItem(PING_KEY)) || 0; } catch (e) {}
    const now = Date.now();
    // A clock that jumped backwards must not silence the ping forever.
    if (last && now - last < PING_EVERY_MS && now >= last) return;
    try { localStorage.setItem(PING_KEY, String(now)); } catch (e) {}
    apiPost('/api/ping?v=1', { v: APP_VERSION, mid: MACHINE_ID });
  } catch (e) {}
}
setTimeout(pingPanel, 800);

// ── Anonymous step counts (what happens before people buy) ──────────────
// Half of the computers in Ethiopia that opened the panel never made a
// caption, and nothing said why. track('step') reports one fixed step name
// (opened, model download failed, pressed Make captions, error type, …) at
// most once per computer per day. Only the step, the app (Premiere / After
// Effects / desktop app), the OS and the version are sent — no Machine ID,
// no text, nothing from the video. The server keeps daily totals only
// (/api/event, migration 0025).
const TRACK_HOST = (typeof window !== 'undefined' && window.__amhApp) ? 'APP' : HOST_APP;
const TRACK_OS = (typeof process !== 'undefined' && process.platform === 'darwin') ? 'mac' : 'win';
function track(step) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const key = 'amh.ev.' + step;
    if (localStorage.getItem(key) === day) return;
    localStorage.setItem(key, day);
    // tz (1.78): minutes ahead of UTC. Ethiopia is +180; many Ethiopian
    // editors use a VPN, so the address alone counted them as "abroad".
    const p = apiPost('/api/event', { e: step, h: TRACK_HOST, os: TRACK_OS, v: APP_VERSION, tz: -new Date().getTimezoneOffset() });
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (e) {}
}
// 1.94.80 (7-day data: 3 of 5 one-tap updates failed; 17 computers needed the
// model, 12 finished it): WHY a download / update failed, as a fixed bucket in
// the event name (upfail_net, mdlfail_disk, ...). Only the bucket is sent - never
// the error text, a path or a name.
function failBucket(msg) {
  const m = String(msg || '').toLowerCase();
  if (m === 'runtime' || m === 'target') return 'runtime';
  if (/could not start the updater|the updater stopped/.test(m)) return 'start';
  if (/checksum|integrity check/.test(m)) return 'checksum';
  if (/no space left|disk full|not enough space|winerror 112|errno 28/.test(m)) return 'disk';
  if (/winerror 32|being used by another process|resource busy|text file busy/.test(m)) return 'locked';
  if (/winerror 5\b|access is denied|permission denied|errno 13|operation not permitted/.test(m)) return 'denied';
  if (/ssl|certificate/.test(m)) return 'ssl';
  if (/urlopen|timed out|timeout|connection|getaddrinfo|name or service|temporary failure|network|http error|incomplete download|download failed|could not download|reset by peer|refused|unreachable|eof occurred|remote end closed/.test(m)) return 'net';
  return 'other';
}
// The error TYPE behind a failed run (the same buckets as humanError()).
// What the engine said last (stderr), for the error type and the problem
// report: a crash's reason is often only there, not in the error itself.
let WORKER_TAIL = [];
function noteEngineLine(line) {
  WORKER_TAIL.push(String(line).slice(0, 300));
  if (WORKER_TAIL.length > 40) WORKER_TAIL.shift();
}
const MEMORY_RE = /memoryerror|bad_alloc|out of memory|not enough memory|cannot allocate|insufficient memory|paging file is too small/i;
// ffmpeg found no sound in the file (a stock video without audio)
const NO_AUDIO_RE = /does not contain any stream|matches no streams|no audio stream|contains no audio/i;
// 1.95.11: "spawn UNKNOWN" (a paying customer, 2026-12-09): Windows refused to
// START the engine - Smart App Control or an antivirus blocking an unsigned
// program (libuv has no name for that Windows error). It fell into "other".
const BLOCKED_RE = /access is denied|permissionerror|\[winerror 5\]|operation not permitted|winerror 225|virus|spawn (unknown|eperm|eacces)\b|winerror 4551|winerror 1260/i;
// 1.94.4: an Amharic message (L() of an English one) is classified by its
// English words — in the Amharic panel these all fell into "other"
let AM_TO_EN = null;
function errorEnglish(raw) {
  const s = String(raw || '');
  if (!/[ሀ-፿]/.test(s) || typeof AM_TEXT === 'undefined') return s;
  if (!AM_TO_EN) { AM_TO_EN = {}; Object.keys(AM_TEXT).forEach((k) => { AM_TO_EN[AM_TEXT[k]] = k; }); }
  return AM_TO_EN[s] || s;
}
function errorStep(raw) {
  raw = errorEnglish(raw);
  const t = String(raw || '').toLowerCase();
  const tail = WORKER_TAIL.join('\n');
  if (workerDllError || t.includes('dll load failed')) return 'err_av_blocked';
  if (MEMORY_RE.test(t) || MEMORY_RE.test(tail)) return 'err_memory';
  if (BLOCKED_RE.test(t) || BLOCKED_RE.test(tail)) return 'err_av_blocked';
  if (t.includes('worker timeout')) return 'err_engine_hang';
  // 1.94.4: Premiere / After Effects itself did not answer (After Effects:
  // 7 computers pressed Make captions in 30 days, 0 captions, 6 "other")
  if (t.includes('script timed out')) return 'err_host_timeout';
  if (t.includes('no result from') || t.includes('script error in') || t.includes('did not answer')) return 'err_host_empty';
  if (t.includes('audio too short')) return 'err_too_short';
  // 1.95.55 no sequence open (a new project, the first thing a new editor
  // does): was 'err_other' - a red "failed" and "Send problem report"
  if (t.includes('no active sequence') || t.includes('no active composition')) return 'err_no_sequence';
  if (t.includes('no speech')) return 'err_no_speech';
  if (t.includes('audio-bearing')) return 'err_no_clips';
  if (t.includes('caption layer made by amharic captions')) return 'err_no_clip';
  if (t.includes('nested sequence has no clip with sound')) return 'err_no_media';
  if (t.includes('precomp has no layer with sound')) return 'err_no_media';
  if (t.includes('no clip found') || t.includes('no selected clip') || t.includes('select a clip')) return 'err_no_clip';
  if (t.includes('source path') || t.includes('no media file')) return 'err_no_media';
  if (NO_AUDIO_RE.test(t)) return 'err_no_audio';
  if (t.includes('ffmpeg')) return 'err_media_unreadable';
  if (t.includes('enospc') || t.includes('no space')) return 'err_disk_full';
  if (t.includes('clock is wrong') || t.includes('trial ticket expired')) return 'err_clock';
  if (t.includes('license required') || t.includes('trial used up') || t.includes('needs internet')) return 'err_license';
  if (t.includes('python failed') || t.includes('worker')) return 'err_engine';
  if (t.includes('runtime')) return 'err_runtime';
  if (t.includes('cancel')) return '';
  return 'err_other';
}
// 1.78: a computer's first time ever — nothing of ours in its storage yet
// (the daily ping and the "open" step are written within 2 s of every open,
// so an update never looks new). "Opened" mixes new and returning people.
const FIRST_OPEN = (() => {
  try {
    if (localStorage.getItem(PING_KEY) || localStorage.getItem('amh.ev.open') || localStorage.getItem('amh.firstOpen')) return false;
    localStorage.setItem('amh.firstOpen', String(Date.now()));
    return true;
  } catch (e) { return false; }
})();
setTimeout(() => { if (FIRST_OPEN) track('first_open'); track('open'); }, 1200);

// ── What's new (once per release) ───────────────────────────────────────────
// One entry per release: what an editor who updates actually gets. This list is
// the ONLY place to edit for a new version — the first open after a version
// change shows the card once (never again, never on a first install), and the
// update banner takes its one short line from the newest entry here. A panel
// cannot know what a release newer than itself contains, so `banner` must also
// stay true of any later update. Amharic first, then English.
const WHATS_NEW = {
  '1.95.72': {
    banner: {
      am: '💬 ጥያቄ ወይም ችግር ካለዎት ከፕሮግራሙ በቀጥታ በቴሌግራም ይጻፉልን። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '💬 A question or a problem? Message us on Telegram straight from the program. Your license stays the same.',
    },
    items: [
      { am: '💬 ከነጻ ካፕሽን በኋላ የሚመጣው ካርድ አሁን በቀጥታ ወደ @AmharicCaptionPro ይወስድዎታል', en: '💬 The card after a free caption now takes you straight to @AmharicCaptionPro' },
    ],
  },
  '1.95.71': {
    banner: {
      am: '🎬 በStudio የመጀመሪያው ካፕሽን ከእንግዲህ «ካፕሽን እየተሰራ ነው…» ላይ አይቆምም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 In the Studio, your first captions no longer stop at “Making captions…”. Your license stays the same.',
    },
    items: [
      { am: '🎬 Studio፦ ከመጀመሪያው ካፕሽን በፊት የሚመጣው ካርድ ከኤዲተሩ ጀርባ ተደብቆ ነበር — አሁን ይታያል፣ ስራውም ይቀጥላል', en: '🎬 Studio: the card before your first captions was hidden behind the editor — now you see it, and the work goes on' },
      { am: '💳 የነጻ ደቂቃ፣ የግዢና የሀሳብ መስጫ ካርዶችም በStudio ኤዲተር ላይ ይታያሉ', en: '💳 The free minutes, Buy and feedback cards now show over the Studio editor too' },
    ],
  },
  '1.95.70': {
    banner: {
      am: '⚡ ካፕሽኖች DaVinci Resolve ታይምላይን ላይ በሰከንዶች ይገባሉ — ከእንግዲህ ደቂቃ መጠበቅ የለም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⚡ Captions now land on your DaVinci Resolve timeline in seconds, not minutes, and your license stays the same.',
    },
    items: [
      { am: '⚡ «ወደ DaVinci ላክ»፦ 60 ካፕሽኖች ከ66 ሰከንድ ወደ 6 ሰከንድ ገደማ (DaVinci 21.1.1 እና ከዚያ በላይ)', en: '⚡ “Send to DaVinci”: 60 captions went from 66 seconds to about 6 (DaVinci 21.1.1 and newer)' },
      { am: '🔢 ቁጥሮችና የእንግሊዝኛ ፊደላት (2026፣ ABC፣ %) በDaVinci ካፕሽኖች ላይ ከእንግዲህ ባዶ ሳጥን አይሆኑም', en: '🔢 Numbers and English letters (2026, ABC, %) no longer show as empty boxes in DaVinci captions' },
      { am: '🔤 የWashRa ፎንት ካፕሽኖች DaVinci ላይ ይታያሉ', en: '🔤 Captions in the WashRa font now show in DaVinci' },
      { am: '✏ እያንዳንዱ ካፕሽን እንደቀድሞው DaVinci ውስጥ የሚስተካከል Text+ ነው', en: '✏ Every caption is still its own Text+ you can edit in DaVinci' },
    ],
  },
  '1.95.69': {
    banner: {
      am: '✂ በCapCut የአማርኛ ካፕሽኖች ከእንግዲህ በቃል መሐል አይሰበሩም — መስመሩ ሁልጊዜ በክፍተት ላይ ይቀየራል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ Amharic captions in CapCut no longer break in the middle of a word — lines always change at a space, and your license stays the same.',
    },
    items: [
      { am: '✂ «ወደ CapCut ላክ»፦ ረጅም ካፕሽን በቃላት መካከል በእኩል መስመሮች ይከፈላል', en: '✂ “Send to CapCut”: a long caption is split into even lines between words' },
      { am: '🔤 የመስመሩ ርዝመት በመረጡት ፊደልና መጠን ይለካል', en: '🔤 The line length follows the font and size you chose' },
      { am: '⬛ ሳጥን ያላቸው ስታይሎች በCapCut ሳጥናቸውን ይዘው ይገባሉ', en: '⬛ Styles with a box keep their box in CapCut' },
    ],
  },
  '1.95.68': {
    banner: {
      am: '✂ «ወደ CapCut ላክ» አሁን አንድ ነገር ብቻ ያሳያል፦ ካፕሽኖቹ ወደ CapCut ታይምላይንዎ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ “Send to CapCut” now shows one thing: your captions going onto your CapCut timeline, and your license stays the same.',
    },
    items: [
      { am: '✂ «ወደ CapCut ላክ» የራሱ ንጹሕ ገጽ አለው — የቪዲዮ ምርጫዎች አይቀላቀሉም', en: '✂ “Send to CapCut” has its own clean screen — no video choices mixed in' },
      { am: '1️⃣ አንድ ቁልፍ፦ «ወደ CapCut ላክ» ቪዲዮዎንና ካፕሽኖቹን እንደ አዲስ CapCut ፕሮጀክት ያዘጋጃል — CapCutን መዝጋት አያስፈልግም', en: '1️⃣ One button: “Send to CapCut” makes a new CapCut project with your video and captions — no need to close CapCut' },
      { am: '⚙ የCapCut እንቅስቃሴ ምርጫ ወደ «አማራጮች» ተሰብስቧል', en: '⚙ The CapCut animation choice moved under “Options”' },
      { am: '✓ ውጤቱ ግልጽ ነው፦ «በCapCut ዝግጁ ነው — 91 ካፕሽኖች» እና የሚከፍቱት ፕሮጀክት ስም', en: '✓ A clear result: “Ready in CapCut — 91 captions” and the project to open' },
    ],
  },
  '1.95.67': {
    panel: true,
    banner: {
      am: '✂ በፕሪሚየር የካፕሽኑን ጠርዝ ጎትተው ካሳጠሩት ወይም ካረዘሙት፣ ከካርዱ ሲቀይሩት በአዲሱ ጊዜው ይሣላል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ A caption you trimmed or lengthened in Premiere keeps its new start and end when you change it from the card, and your license stays the same.',
    },
    items: [
      { am: '✂ ያሳጠሩት ካፕሽን ተመልሶ አይረዝምም፤ በቆረጡበት ቦታ ያልቃል', en: '✂ A trimmed caption no longer grows back — it ends where you cut it' },
      { am: '↔ ያረዘሙት ካፕሽን በስክሪኑ ላይ ረዘም ብሎ ይቆያል', en: '↔ A caption you lengthened stays on screen longer' },
      { am: '🎨 «ሁሉም ካፕሽኖች» ሲጫኑም እያንዳንዱ ካፕሽን አዲሱን ጊዜውን ይይዛል', en: '🎨 “All captions” keeps every caption’s new timing too' },
      { am: '🎯 የቃላቱ ጊዜ በአዲሱ ርዝመት ውስጥ ይቆያል', en: '🎯 Word timings stay inside the new length' },
    ],
  },
  '1.95.66': {
    panel: true,
    banner: {
      am: '🎛 በፕሪሚየር Effect Controls ያንቀሳቀሱት፣ ያሳነሱት ወይም ያደበዘዙት ካፕሽን ከካርዱ ሲቀይሩት እንደዚያው ይቆያል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎛 A caption you moved, resized or faded in Premiere’s Effect Controls stays that way when you change it from the card, and your license stays the same.',
    },
    items: [
      { am: '📍 በEffect Controls የቀየሩት ቦታ፣ መጠን፣ መዞርና ግልጽነት ካፕሽኑ እንደገና ሲሣል አይጠፋም', en: '📍 The position, size, rotation and opacity you set in Effect Controls survive a redraw' },
      { am: '🎨 «ሁሉም ካፕሽኖች» ሲጫኑም እያንዳንዱ ካፕሽን የራሱን ቦታ ይይዛል', en: '🎨 With “All captions” every caption keeps its own place too' },
      { am: '🔑 ኪፍሬም ያለው ካፕሽን ካለ ፓነሉ በግልጽ ይነግርዎታል', en: '🔑 If a caption had keyframes, the panel tells you clearly' },
      { am: '🔒 ሌሎች የጨመሩት ኢፌክቶች አይነኩም', en: '🔒 Other effects you added are never touched' },
    ],
  },
  '1.95.65': {
    panel: true,
    banner: {
      am: '🛠 በፕሪሚየር 2026 ላይ በቀጥታ ተፈትሸው የተገኙ ሦስት ችግሮች ተስተካክለዋል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🛠 Three problems found by testing live in Premiere 2026 are fixed, and your license stays the same.',
    },
    items: [
      { am: '⏪ ወደ ኋላ የሚጫወት (reverse) ክሊፕ ከአሁን በኋላ የተገለበጠ ካፕሽን አያገኝም፤ ፓነሉ በግልጽ ይነግርዎታል', en: '⏪ A clip played in reverse no longer gets captions in the wrong order — the panel tells you instead' },
      { am: '🎬 ካፕሽኖችን በአንድ ሲክዌንስ ውስጥ ደግመው ሲያስቀምጡ፣ ሁለት ጊዜ እንዳይታዩ የቀድሞውን Subtitle ትራክ እንዴት እንደሚያጠፉ ይነገርዎታል', en: '🎬 Placing captions again in the same sequence tells you how to delete the earlier Subtitle track, so nothing shows twice' },
      { am: '🧹 ያገለገሉ የካፕሽን ፋይሎች ከፕሮጀክቱ ቢን በደህና ይወገዳሉ', en: '🧹 Caption files that are no longer used leave the project bin safely' },
      { am: '🔒 በታይምላይኑ ላይ ያለ ነገር ፓነሉ ማረጋገጥ ካልቻለ ፈጽሞ አይጠፋም', en: '🔒 Nothing is ever deleted when the panel can’t confirm it is unused' },
    ],
  },
  '1.95.64': {
    panel: true,
    banner: {
      am: '↔ ካፕሽኖቹን ካስቀመጡ በኋላ ቪዲዮውን ቢቆርጡ ወይም ካፕሽን ቢያንቀሳቅሱ ፓነሉ ትክክለኛውን ካፕሽን ያገኛል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '↔ Cut your video or move a caption after placing them — the panel still finds the right caption, and your license stays the same.',
    },
    items: [
      { am: '✂ ቪዲዮውን ቆርጠው ካፕሽኖቹ ቢንሸራተቱም የሚመርጡት ካፕሽን በትክክል ይከፈታል', en: '✂ After a cut slides your captions along, the caption you select is the one that opens' },
      { am: '📍 የቀየሩት ካፕሽን አሁን ባለበት ቦታ ይሣላል፤ ወደ ድሮው ቦታ አይመለስም', en: '📍 A caption you change is drawn where it is now, never back at its old place' },
      { am: '🗑 በፕሪሚየር ያጠፉት ካፕሽን «ሁሉም ካፕሽኖች» ሲጫኑ ተመልሶ አይመጣም', en: '🗑 A caption you deleted in Premiere does not come back with “All captions”' },
      { am: '🎯 ያንቀሳቀሱት ካፕሽን ቃላቱ ከድምፁ ጋር አብረው ይሄዳሉ', en: '🎯 A moved caption keeps its words in time with the voice' },
      { am: '⏩ በግምገማው ላይ ካፕሽን ወይም ሞገዱን ሲነኩ የፕሪሚየር ማጫወቻ እዚያ ይሄዳል', en: '⏩ Clicking a caption or the waveform in the review moves Premiere’s playhead there again' },
    ],
  },
  '1.95.63': {
    panel: true,
    banner: {
      am: '✎ በታይምላይኑ ላይ ካፕሽን ሲመርጡ ጽሑፉ፣ መጠኑ፣ ቦታውና ቀለሙ እዚሁ ፓነል ውስጥ ይከፈታሉ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✎ Select a caption on the timeline and its text, size, place and colours open right here in the panel — and your license stays the same.',
    },
    items: [
      { am: '✎ ፕሪሚየር ስታይል ያላቸውን ካፕሽኖች እንደ ቪዲዮ ብቻ ያሳያል፤ አሁን ፓነሉ የካፕሽኑ «Properties» ሆኗል', en: '✎ Premiere shows styled captions only as video — now the panel is the caption\u2019s Properties' },
      { am: '🔠 A− / A+፣ ↑ / ↓ እና ቀለሞች፤ ሲቀይሩት በታይምላይኑ ላይ ራሱ ይታያል፣ «Place» መጫን አያስፈልግም', en: '🔠 A− / A+, ↑ / ↓ and colours — each change shows on the timeline by itself, no Place button' },
      { am: '🎯 «ይህ ካፕሽን» አንዱን ብቻ፣ «ሁሉም ካፕሽኖች» በሙሉ ይቀይራል፤ ↺ ወደ ሌሎቹ ስታይል ይመልሳል', en: '🎯 “This caption” changes one, “All captions” changes every one; ↺ brings one back to the others\u2019 look' },
      { am: '💾 ለአንድ ካፕሽን የቀየሩት ስታይል ሁሉንም እንደገና ሲያስቀምጡም ይቆያል', en: '💾 A look you gave one caption stays when you place all captions again' },
    ],
  },
  '1.95.62': {
    panel: true,
    banner: {
      am: '▦ «ሁሉንም ስታይሎች ይመልከቱ» በአጭር ፓነልም በቀላሉ ይሰራል፤ «ነገር ግን» አይለያይም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '▦ “See all styles” is easy to use in a short panel too, and “ነገር ግን” stays together — and your license stays the same.',
    },
    items: [
      { am: '▦ ሁሉም ስታይሎች ሲከፈቱ የራሳቸው መሸብለያ አላቸው፤ የመረጡት ስታይል ስሙ ሳይደበቅ ይታያል', en: '▦ With all styles open, the grid scrolls on its own and your picked style shows with its name' },
      { am: '📋 ስታይሎችን ሲመርጡ የካፕሽኖቹ ዝርዝር ቦታ ይለቃል፤ ሲዘጉ ይመለሳል', en: '📋 While you choose a style the caption list makes room, and comes back when you close it' },
      { am: '🔗 «ነገር ግን»፣ «ከዚያ በኋላ»፣ «ከዚህ በፊት»፣ «በሌላ በኩል» በሁለት ካፕሽኖች አይከፈሉም', en: '🔗 “ነገር ግን”, “ከዚያ በኋላ”, “ከዚህ በፊት”, “በሌላ በኩል” are no longer split across two captions' },
      { am: '🧪 ለዚህ አዲስ ሙከራዎች ተጨምረዋል', en: '🧪 New tests cover this' },
    ],
  },
  '1.95.61': {
    panel: true,
    banner: {
      am: '✓ «በታይምላይኑ ላይ አስቀምጥ» አሁን ሁልጊዜ ከታች ይታያል — ስታይሎችን ሲከፍቱም አይደበቅም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✓ “Place on timeline” now always stays at the bottom — opening the styles no longer hides it — and your license stays the same.',
    },
    items: [
      { am: '✓ በአጭር ፓነል ላይ ስታይሎቹን ሲከፍቱ የማስቀመጫ ቁልፉ ከታች ተደብቆ ነበር — አሁን ተሰክቶ ይቆያል', en: '✓ In a short panel, opening the styles pushed the Place button out of sight — it is now pinned' },
      { am: '📋 በአጭር ፓነል የካፕሽኖቹ ዝርዝር ለስታይሎቹ ቦታ ይለቃል', en: '📋 In a short panel the caption list makes room for the styles' },
      { am: '🎨 በPremiere ተፈትኗል፦ ማድመቂያ፣ ሁለት መስመር እና ሌሎች ስታይሎች አንድ ካፕሽን አንድ ክሊፕ ሆነው ይቀመጣሉ', en: '🎨 Checked in Premiere: Highlight, two lines and other styles place one clip per caption' },
      { am: '🧪 ለዚህ አዲስ ሙከራ ተጨምሯል', en: '🧪 A new test covers this' },
    ],
  },
  '1.95.60': {
    panel: true,
    banner: {
      am: '🎨 ስታይል ያላቸው ካፕሽኖች ዓረፍተ ነገር ሲያልቅ (።) አዲስ ማያ ይጀምራሉ — የሚቀጥለው ዓረፍተ ነገር ቃል አይቀላቀልም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎨 Styled captions start a new screen when a sentence ends (።) — no word from the next sentence joins in — and your license stays the same.',
    },
    items: [
      { am: '🎨 «አገር ለት። ነገር» በአንድ ማያ ላይ ይታይ ነበር — አሁን «አገር ለት።» ከዚያ «ነገር ግን ጣፋጭ»', en: '🎨 “አገር ለት። ነገር” showed on one screen — now “አገር ለት።”, then “ነገር ግን ጣፋጭ”' },
      { am: '✂ የራስዎ ካፕሽኖች አብረው ይቆያሉ፤ የሁለት ካፕሽኖች ቃላት በአንድ ማያ አይቀላቀሉም (በPremiere ስታይል ሲደረግ)', en: '✂ Your own captions stay together; words from two captions no longer share one screen (styled in Premiere)' },
      { am: '📱 ቁመታዊ ቪዲዮ በራሱ «TikTok» ቅርጽ ይመረጣል — በPremiere ተፈትኗል', en: '📱 A vertical sequence picks the TikTok shape by itself — checked in Premiere' },
      { am: '🎤 ካራኦኬ በPremiere ተፈትኗል፦ በጣም አጭሩ ቃል አሁን 0.16 ሰከንድ ይቆያል (ቀድሞ 0.01)', en: '🎤 Karaoke checked in Premiere: the shortest word now stays 0.16 s (was 0.01)' },
    ],
  },
  '1.95.59': {
    panel: true,
    banner: {
      am: '✎ በታይምላይኑ ላይ ካፕሽን ሲመርጡ «ጽሑፉን አስተካክል» ወዲያው ይታያል — ፓነሉን መንካት አያስፈልግም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✎ Select a caption on the timeline and “Fix text” appears at once — no click in the panel needed — and your license stays the same.',
    },
    items: [
      { am: '✎ የተመረጠ ካፕሽን ቀድሞ ፓነሉን ሲጫኑ ብቻ ይታይ ነበር — አሁን በራሱ ይታያል', en: '✎ A selected caption only showed after a click in the panel — now it shows by itself' },
      { am: '✓ በPremiere ተፈትኗል፦ ስታይል ያላቸው ካፕሽኖች አንድ ካፕሽን አንድ ክሊፕ ሆነው ይቀመጣሉ፣ አንዱን ማስተካከል ያንን ብቻ ይቀይራል', en: '✓ Checked in Premiere: styled captions are placed one clip per caption, and fixing one changes only that one' },
      { am: '💡 በሃሳብ መላኪያው የቴሌግራም ሳጥን ጽሑፍ ከእንግዲህ አይቆረጥም', en: '💡 The Telegram box hint in Ideas is no longer cut off' },
      { am: '🧪 ለዚህ አዲስ ሙከራ ተጨምሯል', en: '🧪 A new test covers this' },
    ],
  },
  '1.95.58': {
    panel: true,
    banner: {
      am: '🎤 ካራኦኬ (አንድ ቃል)፦ እያንዳንዱ ቃል ቀጣዩ እስኪመጣ ይቆያል — ብልጭ ብሎ አይጠፋም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎤 Karaoke (one word): each word stays until the next one — no more blinking — and your license stays the same.',
    },
    items: [
      { am: '🎤 አንድ ቃል በአንድ ጊዜ ሲሆን ቃላት ለአፍታ (እስከ 0.01 ሰከንድ) ብቻ ታይተው በመካከላቸው ባዶ ይሆን ነበር — አሁን ያለማቋረጥ ይከተላሉ', en: '🎤 One word at a time: words showed for a blink (as little as 0.01 s) with a blank after each — now they follow each other smoothly' },
      { am: '➕ «ካፕሽን ጨምር» አዲሱን ካፕሽን ጠቋሚው ባለበት ቦታ ያስገባል (ቀድሞ ከቪዲዮው መጨረሻ በኋላ ነበር)', en: '➕ Add caption puts the new caption where the playhead is (it went after the end of the video)' },
      { am: '👁 «Premiereን ተከተል» እና ቁመታዊ ቪዲዮ ተፈትነዋል — በትክክል ይሰራሉ', en: '👁 Follow Premiere and vertical video were checked — they work' },
      { am: '💡 የሃሳብ መላኪያው እና እገዛ ተፈትነዋል', en: '💡 Ideas and Help were checked' },
    ],
  },
  '1.95.57': {
    panel: true,
    banner: {
      am: '⬇ «ፋይሎች» አሁን በአንድ ጠቅታ SRT፣ VTT እና TXT ያስቀምጣል፣ ፎልደሩንም ይከፍታል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬇ Files now saves SRT, VTT and TXT in one click and opens the folder — and your license stays the same.',
    },
    items: [
      { am: '⬇ «ፋይሎች»፦ የፎልደር መምረጫው ከPremiere ጀርባ ተደብቆ ፓነሉ የቆመ ይመስል ነበር — አሁን በአንድ ጠቅታ ይቀመጣል፤ «ፎልደር ይቀይሩ» ሌላ ቦታ ይመርጣል', en: '⬇ Files: the folder picker hid behind Premiere and the panel looked stuck — now it saves in one click; "Change folder" picks another place' },
      { am: '🧠 «ማስታወሻ» እና «ደንበኛ» አሁን ከ«ቃላት ይመልከቱ» ካርድ በላይ ይታያሉ (ቀድሞ ተሸፍነው ነበር)', en: '🧠 Memory and Client now open above the words-to-check card (it covered them)' },
      { am: '⚠ የሚታዩ ቃላት ቁጥር አንድ ቦታ ብቻ ይታያል፣ «1 ቃል» በትክክል ይጻፋል', en: '⚠ The words-to-check number shows in one place only, and "1 word" reads right' },
      { am: '🎞 «የተመረጠ ክሊፕ» Sequence ሳይከፈት «ቪዲዮዎን ወደ ታይምላይኑ ይጎትቱ» ይላል', en: '🎞 Selected Clip with no sequence open now says to drag your video onto the timeline' },
    ],
  },
  '1.95.56': {
    panel: true,
    banner: {
      am: '✎ በPremiere ስታይል ያለው እያንዳንዱ ካፕሽን የራሱ ክሊፕ ሆኖ ይቀመጣል — አንዱን መርጠው ጽሑፉን ብቻ ያስተካክሉ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✎ In Premiere, each styled caption is its own clip again — select one and fix just its text — and your license stays the same.',
    },
    items: [
      { am: '✂️ ስታይል ያላቸው ካፕሽኖች በPremiere 2026 እንደ አንድ ረጅም ንብርብር ይቀመጡ ነበር — አሁን እያንዳንዱ ካፕሽን የራሱ ክሊፕ ነው', en: '✂️ Styled captions landed as one long layer in Premiere 2026 — now every caption is its own clip again' },
      { am: '✎ ካፕሽን በታይምላይኑ ላይ ሲመርጡ «ጽሑፍ አስተካክል» እና የካፕሽኑ ቃላት ይታያሉ (ቀድሞ በጠባብ ፓነል ተደብቀው ነበር)', en: '✎ Select a caption on the timeline and you now see "Fix text" and its words (a narrow panel hid them)' },
      { am: '🎞 የምንጭ መስመሩ ወዲያው ይታደሳል፦ Sequence ሲፈጥሩ ወይም ምንጭ ሲቀይሩ የድሮ መልእክት አይቀርም', en: '🎞 The source line now updates by itself: no old message after you make a sequence or switch source' },
      { am: '📍 ዎርክ ኤሪያ ካፕሽን የሚሰራበትን ክፍል በጊዜ ያሳያል (ለምሳሌ 0:30–2:20)', en: '📍 Work Area now shows the part that gets captions (for example 0:30–2:20)' },
    ],
  },
  '1.95.55': {
    panel: true,
    banner: {
      am: '🎬 Premiere፦ ፓነሉ አሁን Sequenceዎን ይከተላል፤ ያልተከፈተ Sequence ስህተት ሳይሆን ቀጣዩን እርምጃ ይነግርዎታል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 Premiere: the panel now follows your sequence, and a sequence not yet open tells you the next step instead of an error — your license stays the same.',
    },
    items: [
      { am: '🎞 አዲስ ፕሮጀክት ላይ Sequence ሳይከፈት ሲጫኑ «አልተሳካም» አይልም — ቪዲዮዎን ወደ ታይምላይኑ እንዲጎትቱ ይነግርዎታል', en: '🎞 In a new project with no sequence open, you no longer get "failed" — it tells you to drag your video onto the timeline' },
      { am: '📐 የቪዲዮ ቅርፅ (ወደጎን / ቁመታዊ) ከተከፈተው Sequence ጋር ራሱ ይስተካከላል፤ በእጅ የመረጡት ይቆያል', en: '📐 Video shape (horizontal / vertical) now follows the open sequence by itself; a shape you pick by hand stays' },
      { am: '🔍 ራስ-ሰር ዙም አሁን በስሙ ይታያል — ቀድሞ ፍለጋ የሚመስል ምልክት ብቻ ነበር', en: '🔍 Auto zoom now shows its name — before it was only an icon that looked like search' },
      { am: '🕘 የቅርብ ጊዜ ዝርዝር በSequenceዎ ስም ይታያል፣ «sequence» ብቻ አይደለም', en: '🕘 Recent now lists each job by your sequence’s name, not just "sequence"' },
    ],
  },
  '1.95.54': {
    panel: true,
    banner: {
      am: '🎬 በPremiere ሙሉ ሥራ ተፈትሿል፦ ጥቁር ጽሑፍ አሁን ይነበባል፣ ካፕሽኖች በዓረፍተ ነገር መጨረሻ ይቆማሉ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 A full Premiere job was checked: black text now reads, and captions end where the sentence ends — and your license stays the same.',
    },
    items: [
      { am: '🔤 ጥቁር የጽሑፍ ቀለም ሲመርጡ ያልተነገሩት ቃላት በጨለማ ቪዲዮ ላይ ይጠፉ ነበር — አሁን ነጭ ጠርዝ አላቸው', en: '🔤 With black text, the words not yet spoken disappeared on a dark video — now they get a white edge' },
      { am: '✂️ አንድ ካፕሽን ከአንድ ዓረፍተ ነገር ወደ ሌላው አይሻገርም፤ የዓረፍተ ነገሩ የመጨረሻ ቃል ብቻውን አይቀርም', en: '✂️ A caption no longer runs from one sentence into the next, and a sentence\u2019s last word is not left alone' },
      { am: '🔇 ዝምታን ማጽዳት፦ እያንዳንዱ መስመር የዝምታውን ሙሉ ርዝመትና የሚቆረጠውን ይናገራል', en: '🔇 Clean silence: each row says the whole pause and how much is cut' },
      { am: '🧹 በPremiere ውስጥ «አዲስ የመጣ» የሚያሳየው ለPremiere ያሉትን ብቻ ነው', en: '🧹 In Premiere, What\u2019s new shows only what changed for Premiere' },
    ],
  },
  '1.95.53': {
    banner: {
      am: '⬛ ካሬ (1:1) እና 4:5 ቪዲዮዎች ወደ CapCut ሲላኩ ጽሑፎች አሁን ልክ እንደ MP4ው መጠን ይመጣሉ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬛ Square (1:1) and 4:5 videos sent to CapCut now get captions at the MP4\u2019s size — and your license stays the same.',
    },
    items: [
      { am: '⬛ በካሬ ቪዲዮ ጽሑፎች በCapCut ከMP4ው ግማሽ ያህል ትንሽ ይመጡ ነበር — አሁን እኩል ናቸው', en: '⬛ On square videos, captions came into CapCut at about half the MP4\u2019s size — now they match' },
      { am: '📱 በ4:5 (Instagram) ጽሑፎች በCapCut በጣም ትልቅ እንዳይሆኑ ተስተካክሏል', en: '📱 On 4:5 (Instagram), captions no longer come into CapCut too big' },
      { am: '🔤 በDaVinci በካሬና በ16:9 ርዕሶች ጥቁር ይመስሉ ነበር — አሁን ነጭ ፊደል በቀጭን ጥቁር ጠርዝ ናቸው', en: '🔤 In DaVinci, titles on square and 16:9 looked black — now they are white letters with a thin black edge' },
      { am: '✅ ሙሉ የካሬ ሥራ በCapCut እና DaVinci ተፈትሿል፦ ርዕሶች፣ የስም መስመር፣ ሥዕሎችና B-roll በMP4ው ቦታ', en: '✅ A full square job was checked in CapCut and DaVinci: titles, name line, pictures and B-roll in the MP4\u2019s place' },
    ],
  },
  '1.95.52': {
    banner: {
      am: '📐 16:9 ቪዲዮ ወደ CapCut ሲላክ ርዕሶች አሁን ልክ እንደ MP4ው መጠን ይመጣሉ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '📐 When a 16:9 video goes to CapCut, titles now come in at the MP4\u2019s size — and your license stays the same.',
    },
    items: [
      { am: '📐 በ16:9 ርዕሶች በCapCut ከMP4ው ትንሽ አንሰው ይመጡ ነበር — አሁን እኩል ናቸው (በCapCut 9.6 ተለክቷል)', en: '📐 16:9 titles came into CapCut a little smaller than in the MP4 — now they match (measured in CapCut 9.6)' },
      { am: '✅ ሙሉ የ16:9 (YouTube) ሥራ በCapCut ተፈትሿል፦ ጽሑፎች፣ ርዕሶች፣ የስም መስመር፣ ሳጥንና B-roll በMP4ው ቦታ', en: '✅ A full 16:9 (YouTube) job was checked in CapCut: captions, titles, name line, box and B-roll in the MP4\u2019s place' },
      { am: '📱 9:16 እና ካሬ ቪዲዮዎች እንደነበሩ ናቸው', en: '📱 9:16 and square videos are unchanged' },
      { am: '▶️ በCapCut ቆሞ ባለ ምስል ላይ ጽሑፍ አንዳንዴ ላይታይ ይችላል — Play ሲጫኑ ይታያል', en: '▶️ In CapCut a paused frame sometimes shows no captions — press Play and they appear' },
    ],
  },
  '1.95.51': {
    banner: {
      am: '🔤 ርዕሶች አሁን ወደ DaVinci ይሄዳሉ — የሚታረም ጽሑፍ ሆነው፣ በMP4ው ቦታ፣ መጠንና ቀለም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🔤 Titles now go to DaVinci as text you can edit — in the MP4\u2019s place, size and colour — and your license stays the same.',
    },
    items: [
      { am: '🔤 ርዕሶችና የስም መስመሮች በDaVinci የሚታረሙ Text ርዕሶች ሆነው ይገባሉ', en: '🔤 Titles and name lines come into DaVinci as Text titles you can edit' },
      { am: '📐 ልክ እንደ MP4ው ቦታ፣ መጠን፣ ፊደልና ቀለም — በDaVinci 21 በ9:16 እና 16:9 ተለክቷል', en: '📐 The same place, size, font and colour as in the MP4 — measured in DaVinci 21, 9:16 and 16:9' },
      { am: '✒️ የርዕሱ ጠርዝ አብሮ ይሄዳል', en: '✒️ The title\u2019s outline comes along' },
      { am: 'ℹ የርዕሶቹ እንቅስቃሴና ከጀርባቸው ያለው ሳጥን በMP4 ብቻ ይቀራሉ', en: 'ℹ The titles\u2019 animation and the box behind them stay in the MP4' },
    ],
  },
  '1.95.50': {
    banner: {
      am: '🔤 ርዕሶች አሁን ወደ CapCut ይሄዳሉ — የሚታረም ጽሑፍ ሆነው፣ በMP4ው ቦታ፣ መጠንና ቀለም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🔤 Titles now go to CapCut as text you can edit — in the MP4\u2019s place, size and colour — and your license stays the same.',
    },
    items: [
      { am: '🔤 ርዕሶች፣ የስም መስመሮችና ቴምፕሌቶች በCapCut የሚታረም ጽሑፍ ሆነው ይገባሉ', en: '🔤 Titles, name lines and templates come into CapCut as text you can edit' },
      { am: '📐 ልክ እንደ MP4ው ቦታ፣ መጠን፣ ፊደልና ቀለም — በCapCut 9.6 ተለክቷል', en: '📐 The same place, size, font and colour as in the MP4 — measured in CapCut 9.6' },
      { am: '🟨 ከጽሑፉ ጀርባ ያለው ሳጥን (Box፣ Pill) እና ጠርዙ አብረው ይሄዳሉ', en: '🟨 The box behind the words (Box, Pill) and the outline come along' },
      { am: 'ℹ የርዕሶቹ እንቅስቃሴ በMP4 ብቻ ይቀራል፤ ለDaVinci ርዕሶች ገና በMP4 ብቻ ናቸው', en: 'ℹ The titles\u2019 animation stays in the MP4; for DaVinci, titles are still MP4-only' },
    ],
  },
  '1.95.49': {
    banner: {
      am: '🖼 B-roll፣ ፎቶዎችና ሙዚቃ አሁን ወደ CapCut እና DaVinci ይሄዳሉ — በMP4ው ቦታ፣ መጠንና ድምፅ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🖼 B-roll, photos and music now go to CapCut and DaVinci too — in the MP4\u2019s place, size and level — and your license stays the same.',
    },
    items: [
      { am: '🎬 B-roll በCapCut እና DaVinci በራሱ ትራክ ይገባል — ልክ እንደ MP4ው ቦታና መጠን', en: '🎬 B-roll comes into CapCut and DaVinci on a track of its own, where and as big as in the MP4' },
      { am: '🖼 ፎቶዎችና ሎጎዎች ወደ CapCut ይሄዳሉ', en: '🖼 Photos and logos go to CapCut' },
      { am: '🎵 ሙዚቃው በMP4ው ድምፅ መጠን፣ በመግቢያና መውጫው ቀስ ብሎ', en: '🎵 The music comes along at the MP4\u2019s level, with its fade in and out' },
      { am: '🧹 ከላክ በኋላ በአንድ መስመር፦ ምን እንደገባና በMP4 ብቻ ምን እንደቀረ', en: '🧹 After sending, one line says what came along and what only the MP4 has' },
    ],
  },
  '1.95.48': {
    banner: {
      am: '🎞️ «ወደ DaVinci» አሁን ኤዲቱን ራሱን ይልካል፦ 9:16፣ ቁርጦቹ፣ ፍጥነት፣ ፊትን መከተልና ማጉላት። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎞️ Send to DaVinci now sends your edit itself: the 9:16 frame, the cuts, speed, face-follow and zooms — and your license stays the same.',
    },
    items: [
      { am: '🎞️ ኤዲትዎ በDaVinci ውስጥ እንደ አዲስ Timeline ይገባል (በፊት ያልተቆረጠው ሙሉ ቪዲዮ ነበር)', en: '🎞️ Your edit comes into DaVinci as its own timeline (it used to be the whole uncut video)' },
      { am: '🎯 ፊትን መከተልና ማጉላት እንደ DaVinci keyframe — ማረም ይቻላል', en: '🎯 Face-follow and zooms come in as DaVinci keyframes you can change' },
      { am: '🔤 ካፕሽኖቹ በDaVinci ውስጥ ልክ እንደ MP4ዎ መጠን፣ ቦታና ጥቁር ጠርዝ (በፊት ትንሽ፣ ጠርዛቸውም ቀይ ነበር)', en: '🔤 Captions in DaVinci have the size, place and black outline of your MP4 (they were small, with a red outline)' },
      { am: '🧹 የDaVinci ካርድ አጭር ሆኗል — የሚከተሉት አንድ መስመር ብቻ', en: '🧹 A shorter DaVinci card — one line to follow' },
    ],
  },
  '1.95.47': {
    banner: {
      am: '✂️ «ወደ CapCut» አሁን ኤዲቱን ራሱን ይልካል፦ 9:16፣ ቁርጦቹ፣ ፊትን መከተልና ማጉላት። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂️ Send to CapCut now sends your edit itself: the 9:16 frame, the cuts, face-follow and zooms — and your license stays the same.',
    },
    items: [
      { am: '✂️ ያቆረጧቸው ክፍሎች በCapCut ውስጥም ተቆርጠው ይመጣሉ (በፊት ሙሉው ቪዲዮ ነበር)', en: '✂️ The parts you cut stay cut in CapCut (it used to get the whole raw video)' },
      { am: '🎯 ፊትን መከተልና ማጉላት እንደ CapCut keyframe — ማረም ይቻላል', en: '🎯 Face-follow and zooms come in as CapCut keyframes you can change' },
      { am: '🔤 ካፕሽኖቹ በCapCut ውስጥ ልክ እንደ MP4ዎ መጠን (በፊት 9:16 ላይ ትንሽ ነበሩ)', en: '🔤 Captions in CapCut are as big as in your MP4 (on 9:16 they were too small)' },
      { am: '⚡ ሁለተኛው መላክ በፍጥነት — ፎንቱ አንድ ጊዜ ብቻ ይፈተሻል', en: '⚡ Sending again is quicker — the font is checked only once' },
    ],
  },
  '1.95.46': {
    banner: {
      am: '🎯 ሰፊ ቪዲዮ ወደ TikTok ሲቀየር ጽሑፉ ከአፍ ላይ ተነሥቶ ከራስ በላይ ይቀመጣል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎯 When a wide video becomes a TikTok, the captions move off the mouth to above the head — and your license stays the same.',
    },
    items: [
      { am: '👄 ቅርብ በሆነ ፊት ጽሑፉ ከንፈርን አይሸፍንም', en: '👄 On a close face the captions no longer cover the lips' },
      { am: '⬆️ ቦታ ከሌለ ከራስ በላይ፣ ከTikTok ቁልፎች ርቆ', en: '⬆️ With no room below, they go above the head, clear of the TikTok buttons' },
      { am: '📱 የተለመደ ሰልፊ እንደቀድሞው ከታች ይቀራል', en: '📱 A usual selfie keeps its captions at the bottom, as before' },
      { am: '✅ በ15 ደቂቃ ቪዲዮ ተሞክሯል፦ ፊቱን መከተል + Make it pro + ማውጣት', en: '✅ Tried on a 15-minute video: follow the face + Make it pro + export' },
    ],
  },
  '1.95.45': {
    banner: {
      am: '⚡ ረጅም ቪዲዮዎች በእጥፍ ፍጥነት ይወጣሉ፣ ኮምፒውተሩንም አያጨናንቁም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⚡ Long videos export twice as fast and no longer fill up your computer — and your license stays the same.',
    },
    items: [
      { am: '⚡ የ22 ደቂቃ ቪዲዮ፦ ከ4½ ደቂቃ ወደ 2½ ደቂቃ', en: '⚡ A 22-minute video: from 4½ minutes down to 2½' },
      { am: '🧠 ሜሞሪ፦ ከ7 GB ወደ 1.5 ገደማ — 8 GB ያለው ላፕቶፕም ይችላል', en: '🧠 Memory: from 7 GB down to about 1.5 — an 8 GB laptop can do it' },
      { am: '🔊 ድምጹ ሲለካ ምስሉ በዚያው ጊዜ ይሠራል', en: '🔊 The picture is made while the sound is being measured' },
      { am: '✕ «አቁም» ሁሉንም በአንድ ጊዜ ያቆማል', en: '✕ Stop ends every part at once' },
    ],
  },
  '1.95.44': {
    banner: {
      am: '🎬 ረጅም ቪዲዮዎች (20+ ደቂቃ) ከ«ፕሮ አድርግ» በኋላ አሁን ይሠራሉ — በፍጥነትም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 Long videos (20+ minutes) after Make it pro now export — and faster. And your license stays the same.',
    },
    items: [
      { am: '🎬 ረጅም ንግግር ከብዙ ዙም ጋር አሁን ይሠራል (ከዚህ በፊት «Not made» ይል ነበር)', en: '🎬 A long talk with many face zooms now exports (it said «Not made» before)' },
      { am: '⚡ ዙሞቹ 4 እጥፍ በፍጥነት ይሠራሉ', en: '⚡ The zooms are made 4x faster' },
      { am: '📊 መቶኛው ከመጀመሪያው ጀምሮ ይንቀሳቀሳል — 0% ላይ አይቆምም', en: '📊 The progress moves from the start — it no longer sits at 0%' },
      { am: '✅ የ24 ደቂቃ ቪዲዮ ከመጀመሪያ እስከ መጨረሻ ተሞከረ', en: '✅ A 24-minute video was tested from start to finish' },
    ],
  },
  '1.95.43': {
    banner: {
      am: '🎨 ከሁለት ስልክ የተቀረጹ ቪዲዮዎች አሁን አንድ አይነት ይመስላሉ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎨 Videos from two phones now look like one — and your license stays the same.',
    },
    items: [
      { am: '🎨 «ፕሮ አድርግ» ሁለተኛውን ቪዲዮ ከዋናው ጋር ያመሳስላል — ብርሃኑና የቆዳው ቀለም', en: '🎨 Make it pro matches the second video to the main one — the light and the skin colour' },
      { am: '🌗 ጨለማ ወይም ቢጫ ስልክ የተቀረጸው ከዋናው ጋር እኩል ይበራል', en: '🌗 A darker or yellower phone comes out as bright as the main one' },
      { am: '🏞 ሌላ ቦታ የተቀረጸ B-roll የራሱን መልክ ይይዛል', en: '🏞 B-roll filmed somewhere else keeps its own look' },
      { am: '↶ አንድ «ተመለስ» ሁሉንም ይመልሳል', en: '↶ One Undo takes it all back' },
    ],
  },
  '1.95.42': {
    banner: {
      am: '🎚 ከሁለት ስልክ የተቀረጹ ቪዲዮዎች — ድምፃቸው እኩል፣ ካፕሽናቸው በቦታው። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎚 Videos from two phones — one sound level, each with its own captions. And your license stays the same.',
    },
    items: [
      { am: '🎚 «ፕሮ አድርግ» የቪዲዮዎቹን ድምፅ እኩል ያደርጋል — በመገጣጠሚያው ድምፁ አይወርድም', en: '🎚 Make it pro evens out the videos — no sudden drop in sound at the join' },
      { am: '📄 ብዙ .srt ፋይሎች በአንድ ጊዜ — እያንዳንዱ በስሙ ወደ ራሱ ቪዲዮ ይሄዳል', en: '📄 Several .srt files at once — each goes to the video with its own name' },
      { am: '🔢 «ካፕሽኖቹ ዝግጁ ናቸው» ሁሉንም ካፕሽኖች ይቆጥራል', en: '🔢 «Captions are ready» counts all the captions' },
      { am: '✅ ሁለት ቪዲዮ ያለው ኤዲት ከመጀመሪያ እስከ መጨረሻ ተፈትኗል', en: '✅ An edit of two videos was tested from start to finish' },
    ],
  },
  '1.95.41': {
    banner: {
      am: '🏷 ሎጎ፣ ርዕስና ሙዚቃ — በአንድ ጠቅታ በትክክለኛ ቦታቸው። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🏷 Logo, title and music — each in the right place in one click. And your license stays the same.',
    },
    items: [
      { am: '🏷 «＋ ሎጎ» — ሎጎው ትንሽ ሆኖ በላይኛው ጥግ፣ በሙሉ ቪዲዮው ላይ ይቀመጣል', en: '🏷 «＋ Logo» — your logo goes small in the top corner, on the whole video' },
      { am: '🔠 ርዕሱ ፊት ላይ አይወድቅም — ከራስ በላይ ወይም ከአገጭ በታች ይሄዳል', en: '🔠 A title never lands on the face — it goes over the head or under the chin' },
      { am: '📏 ርዕሱ በማጫወቻውና በተላከው ቪዲዮ እኩል በአንድ መስመር ይታያል', en: '📏 A title wraps the same in the player and in the video you export' },
      { am: '🎵 ሙዚቃው ከድምፅዎ በታች ይቀራል — ሲናገሩ ይቀንሳል', en: '🎵 Music stays under your voice — quieter while you speak' },
    ],
  },
  '1.95.40': {
    banner: {
      am: '📐 ከአንድ ፕሮጀክት ለዩቲዩብ፣ ለኢንስታግራምና ለካሬ ፖስት — ፊቱ ሁልጊዜ በፍሬሙ ውስጥ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '📐 One project for YouTube, Instagram and a square post — the face is always in the frame. And your license stays the same.',
    },
    items: [
      { am: '▦ የስልክ ቪዲዮ ለዩቲዩብ 16:9 ሙሉውን በደብዛዛ ጀርባ ይወጣል — ግንባሩ ብቻ አይቆረጥም', en: '▦ A phone video for YouTube 16:9 comes out whole on a blurred back — not cut to the forehead' },
      { am: '🎯 ኢንስታግራም 4:5 እና ካሬ 1:1 ፊቱን ተከትለው ይቆረጣሉ', en: '🎯 Instagram 4:5 and Square 1:1 are framed on the face' },
      { am: '🎬 በማጫወቻው ያዩት ቅርጽ ከሚወጣው ቪዲዮ ጋር አንድ ነው', en: '🎬 The shape you see in the player is the video you get' },
      { am: '💾 የተገኙት ፊቶች ፕሮጀክቱ እንደገና ሲከፈት አይጠፉም', en: '💾 The faces found stay when the project is opened again' },
    ],
  },
  '1.95.39': {
    banner: {
      am: '✂ ማጽጃው አሁን እንደገና የተጀመሩ ዓረፍተ ነገሮችን በደንብ ያገኛል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ Clean up now finds restarted sentences much better — and your license stays the same.',
    },
    items: [
      { am: '🔁 «ዛሬ ስለ… ዛሬ ስለ ቡና» — የተቋረጠ የመጀመሪያ ሙከራ ይቆረጣል', en: '🔁 «ዛሬ ስለ… ዛሬ ስለ ቡና» — a stopped first try is cut' },
      { am: '😶 መሃል ላይ «እ…» ቢኖርም ድግግሞሹ ይገኛል', en: '😶 A retake is found even with an «እ…» between the tries' },
      { am: '🎯 ሁልጊዜ የመጨረሻው (ጥሩው) ሙከራ ይቀራል', en: '🎯 The last (good) try is always the one that stays' },
      { am: '🗣 ለማጉላት የተደገመ ቃል አይቆረጥም', en: '🗣 Words repeated for emphasis are not cut' },
    ],
  },
  '1.95.38': {
    banner: {
      am: '⬆ ሰፊ ቪዲዮ ወደ ቲክቶክ ሲቀየር ካፕሽኑ ፊት ላይ አይወድቅም። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ A wide video turned into TikTok keeps the caption off the face — and your license stays the same.',
    },
    items: [
      { am: '🎯 ፊቱ ሙሉውን ምስል ሲሞላ ካፕሽኑ ከራስ በላይ ይሄዳል — አፉን አይሸፍንም', en: '🎯 When the face fills the whole picture, the caption goes over the head — never on the mouth' },
      { am: '📱 የቲክቶክ ቁልፎችና ጽሑፎች ያሉበት ቦታ ይጠበቃል', en: '📱 The places of the TikTok buttons and text stay clear' },
      { am: '🎬 ቅድመ እይታውና የተላከው ቪዲዮ አንድ ናቸው', en: '🎬 The preview and the exported video are the same' },
      { am: '✅ ሁለት ሰው ያለበት ሰፊ ቪዲዮ ከመጀመሪያ እስከ መጨረሻ ተፈትኗል', en: '✅ A wide two-person video was tested from start to finish' },
    ],
  },
  '1.95.37': {
    banner: {
      am: '⬆ ካፕሽን በዙም ጊዜም ከአፍ በታች ይቆያል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ Captions stay under the mouth during zooms too — and your license stays the same.',
    },
    items: [
      { am: '🔍 «ፕሮ አድርግ» ዙም ሲያደርግ አፉ ባለበት ይቆያል — ካፕሽኑ አይሸፍነውም', en: '🔍 Make it pro zooms keep the mouth in place — the caption never covers it' },
      { am: '👄 ካፕሽኑ ዙሙን አይቶ ቦታውን ይመርጣል', en: '👄 The caption takes the zooms into account when it picks its place' },
      { am: '📄 በ.srt ካፕሽን ሲያስገቡ የቀድሞው የስህተት መልእክት ይጠፋል', en: '📄 Adding captions from an .srt clears the old error message' },
      { am: '✅ ሙሉ ቪዲዮ ከመጀመሪያ እስከ መጨረሻ ተፈትኗል', en: '✅ A full edit was tested from start to finish' },
    ],
  },
  '1.95.36': {
    banner: {
      am: '⬆ መነሻ ገጹና የመላኪያው መስኮት ንጹህ ሆነዋል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ A cleaner home page and Export window — and your license stays the same.',
    },
    items: [
      { am: '🎬 «ቪዲዮ ይስሩ» አሁን ትልቅና ሁልጊዜ የሚታይ አዝራር ነው', en: '🎬 Make video is now one big button, always in view' },
      { am: '📐 የቪዲዮውን ቅርጽ በምስል ይምረጡ — ረጅም፣ ሰፊ ወይም ካሬ', en: '📐 Pick the video shape by its picture — tall, wide or square' },
      { am: '⏳ የሥራው ሂደት ከአዝራሩ በላይ ይታያል', en: '⏳ The progress shows right above the button' },
      { am: '🏠 መነሻ ገጹ ላይ ፕሮጀክቶችዎን በቀላሉ ያገኛሉ', en: '🏠 Your projects are easier to find on the home page' },
    ],
  },
  '1.95.35': {
    banner: {
      am: '⬆ የስቱዲዮው አዝራሮች ንጹህና ቀላል ሆነዋል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ Clean, simple buttons in the Studio — and your license stays the same.',
    },
    items: [
      { am: '✨ ሁሉም አዝራሮች አንድ ዓይነት መጠንና ቅርጽ አላቸው', en: '✨ Every button has the same size and shape' },
      { am: '🟢 አረንጓዴው አዝራር ዋናው ሥራ ነው — የቀሩት ጸጥ ያሉ ናቸው', en: '🟢 The green button is the main action — the rest stay quiet' },
      { am: '📁 በሚዲያ ላይ አንድ ዋና አዝራር — ሌላው በ⋯ ውስጥ', en: '📁 One main button on each Media card — the rest are under ⋯' },
      { am: '⚙ «ክሊፕ» ሲጫኑ ክሊፑ ራሱ ይመረጣል', en: '⚙ Press Clip and the clip is selected for you' },
      { am: '💻 በትንሽ ላፕቶፕ ላይ «ፕሮ አድርግ» ምናሌ አይቆረጥም', en: '💻 On a small laptop the Make it pro menu is no longer cut off' },
    ],
  },
  '1.95.34': {
    banner: {
      am: '⬆ ✍ ርዕሶች ተሻሽለዋል — ረጅም ርዕስም ትልቅና ግልጽ ነው። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✍ Better titles — a long title stays big and clear, and your license stays the same.',
    },
    items: [
      { am: '✍ ረጅም ርዕስ ራሱ በ2 ወይም 3 መስመር ይከፈላል — ከምስሉ አይወጣም', en: '✍ A long title splits into 2 or 3 lines by itself — it never runs off the screen' },
      { am: '🙂 አዲስ ርዕስ የተናጋሪውን ፊት አይሸፍንም', en: '🙂 A new title keeps off the speaker’s face' },
      { am: '🥇 እውነተኛ ወርቅ፣ እሳትና በረዶ — 20ዎቹም የርዕስ መልኮች ተሻሽለዋል', en: '🥇 Real gold, fire and ice — all 20 title looks improved' },
      { am: '📱 በ9:16 ቪዲዮ ላይ ጽሑፎች ትልቅ ሆነዋል', en: '📱 Bigger text on 9:16 video' },
    ],
  },
  '1.95.33': {
    banner: {
      am: '⬆ 👄 ካፕሽኖች የተናጋሪውን አፍ አይሸፍኑም፣ ስታይሎቹም ጠርተዋል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 👄 Captions stay off the speaker’s mouth, and every style is cleaner — your license stays the same.',
    },
    items: [
      { am: '👄 ካፕሽኑ የተናጋሪውን አፍ አይሸፍንም — ራሱ ወደ ታች ይወርዳል', en: '👄 Captions no longer cover the speaker’s mouth — they move down by themselves' },
      { am: '✨ ስታይሎቹ ጠርተዋል — በፊደሎቹ ዙሪያ ጥቁር ጭስ የለም', en: '✨ Cleaner styles — no black smoke around the letters' },
      { am: '🟨 እየተነገረ ያለው ቃል በግልጽ ይለያል', en: '🟨 The word being said stands out clearly' },
      { am: '▭ የካፕሽን ሳጥኑ በጽሑፉ ልክ ነው — በሁለት መስመርም', en: '▭ Caption boxes fit their text — with two lines too' },
    ],
  },
  '1.95.32': {
    banner: {
      am: '⬆ 🎨 የቪዲዮ ቀለም አሁን እንደ ባለሙያ ነው — ቆዳ ተፈጥሯዊ ሆኖ ይቆያል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎨 Video colour now looks professional, and skin stays natural — your license stays the same.',
    },
    items: [
      { am: '🎨 14 አዲስ የተሠሩ መልኮች — ቆዳ ብርቱካናማ ወይም ግራጫ አይሆንም', en: '🎨 14 looks made again — skin no longer turns orange or grey' },
      { am: '👀 እያንዳንዱን መልክ በራስዎ ቪዲዮ ላይ አይተው ይምረጡ', en: '👀 See every look on your own video before you choose' },
      { am: '🪄 ምስሉን አስተካክል — ጨለማ፣ ደብዛዛ ወይም ቢጫ ቪዲዮ በአንድ ጠቅታ', en: '🪄 Fix the picture — dark, washed-out or yellow video in one click' },
      { am: '🎚 የመልኩን ጥንካሬ በአንድ ተንሸራታች ይወስኑ', en: '🎚 One slider sets how strong the look is' },
    ],
  },
  '1.95.31': {
    banner: {
      am: '⬆ ✂ ዝምታን መቁረጥና 🎯 ተናጋሪውን መከተል በጣም ተሻሽሏል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✂ Cutting pauses and 🎯 following the speaker are much better — your license stays the same.',
    },
    items: [
      { am: '🎯 ሁለት ሰዎች? በ 9:16 ካሜራው ወደሚናገረው ሰው ራሱ ይቀየራል', en: '🎯 Two people? In 9:16 the frame cuts to whoever is speaking' },
      { am: '✂ ማጽዳት — በአንድ ጠቅታ ዝምታው ይቆረጣል፣ የምስሉ ዝላይም ይደበቃል', en: '✂ Clean up — one click cuts the pauses and hides the jumps' },
      { am: '▶ ከመቁረጥዎ በፊት ይስሙት — ሲጫወት የሚቆረጠውን ይዘላል', en: '▶ Hear it before you cut — playing skips what will go' },
      { am: '👂 ትንፋሽ ወይም ፎቶ ቢኖርም ዝምታዎች በትክክል ይገኛሉ', en: '👂 Pauses are found even with breaths or photos in the video' },
    ],
  },
  '1.95.30': {
    banner: {
      am: '⬆ 🎙 የስቱዲዮ ድምፅ ማጽጃ አሁን በጣም ኃይለኛ ነው። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎙 Studio voice cleaning is now far stronger — your license stays the same.',
    },
    items: [
      { am: '🎙 ድምፁን አጽዳ — የመንገድ፣ የንፋስና የክፍል ጫጫታን ያስወግዳል፣ ያለ ኢንተርኔት', en: '🎙 Clean the voice — takes out street, wind and room noise, without internet' },
      { am: '👂 በፊት / በኋላ — ልዩነቱን ከመላክዎ በፊት ይሰማሉ', en: '👂 Before / After — hear the difference before you export' },
      { am: '♪ ሙዚቃ ሲጨምሩ ድምፁ ራሱ ይስተካከላል፤ ሲናገሩ በለስላሳ ይቀንሳል', en: '♪ New music sets its own volume, and dips smoothly under speech' },
      { am: '📢 የቪዲዮው ድምፅ ለ YouTube እና TikTok በትክክል ይለካል', en: '📢 Loudness is measured, so your video is right for YouTube and TikTok' },
    ],
  },
  '1.95.29': {
    banner: {
      am: '⬆ 🎞 B-roll አሁን እንደ ባለሙያ ይገባል፣ ቦታውንም ራሱ ይመርጣል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎞 B-roll now comes in like a professional’s and finds its own place — your license stays the same.',
    },
    items: [
      { am: '✦ ብቅ እና ቀርቦ — አዲስ አገባቦች', en: '✦ Pop and Zoom — smoother ways to come in' },
      { am: '▢ ክብ ጥግ፣ ክብ ቅርፅ እና ጥላ', en: '▢ Rounded corners, a circle, and a shadow' },
      { am: '🎯 ትንሹ መስኮት የተናጋሪውን ፊት አይሸፍንም', en: '🎯 The small picture keeps off the speaker’s face' },
      { am: '◫ በግማሽ ገጽ ላይ ተናጋሪው ወደ ባዶው ግማሽ ይንሸራተታል', en: '◫ With a half-screen B-roll, the speaker glides into the free half' },
    ],
  },
  '1.95.28': {
    banner: {
      am: '⬆ ⧓ የስቱዲዮ ሽግግሮች አሁን እንደ ባለሙያ ናቸው። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ⧓ Studio transitions now move like a professional’s — your license stays the same.',
    },
    items: [
      { am: '⧓ ዙም፣ ዙሪት፣ ፈጣን ውርወራ፣ ግፊት — በእውነተኛ የእንቅስቃሴ ብዥታ', en: '⧓ Zoom, Spin, Whip and Push — with real motion blur' },
      { am: '▶ ሽግግሩን ሲመርጡ ወዲያውኑ ይታያል', en: '▶ Pick a transition and it plays right away' },
      { am: '← → ↑ ↓ ከየት እንደሚመጣ ይመርጣሉ', en: '← → ↑ ↓ Choose which side it comes from' },
      { am: '🔊 የድምፅ ውጤት ካበሩ እያንዳንዱ የራሱ ድምፅ አለው', en: '🔊 With sound effects on, each has its own sound' },
    ],
  },
  '1.95.27': {
    banner: {
      am: '⬆ ✨ «ፕሮ አድርግ» አሁን እንደ ባለሙያ ያቀናብራል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Make it pro now edits like a professional — your license stays the same.',
    },
    items: [
      { am: '🔍 ዙሞች አሁን ወደ ተናጋሪው ፊት በራሳቸው ይቀርባሉ', en: '🔍 Zooms now go to the speaker’s face by themselves' },
      { am: '✂ ዝምታ ሲቆረጥ የሚታየው ዝላይ በራሱ ይደበቃል', en: '✂ The jump after a cut pause is hidden by itself' },
      { am: '🎨 ጨለማ፣ ደብዛዛ ወይም ቢጫ ቪዲዮ በአንድ ጠቅታ ይስተካከላል፤ ጥሩው አይነካም', en: '🎨 A dark, dull or yellow video is fixed in one click; a good one is left alone' },
      { am: '↶ አንድ ጊዜ በመጫን ሁሉም ይመለሳል', en: '↶ One undo brings everything back' },
    ],
  },
  '1.95.26': {
    banner: {
      am: '⬆ ⚡ ብዙ ምስልና ሽግግር ያለበት ቪዲዮ አሁን በፍጥነት ይወጣል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ⚡ Videos with many B-rolls, photos and transitions export much faster — your license stays the same.',
    },
    items: [
      { am: '⚡ ብዙ B-roll፣ ፎቶና ሽግግር ያለበት ቪዲዮ አሁን በጣም በፍጥነት ይወጣል', en: '⚡ A video with many B-rolls, photos and transitions now exports much faster' },
      { am: '💻 ከባድ ቪዲዮ ሲወጣ ኮምፒውተርዎ ላይ ያነሰ ሜሞሪ ይጠቀማል', en: '💻 Big edits use less of your computer’s memory' },
      { am: '🎞 በሽግግሮች ላይ ምስሉ ይበልጥ ለስላሳ ነው', en: '🎞 The picture is smoother around transitions' },
      { am: '✅ ምንም መቀየር አያስፈልግዎትም — እንደቀድሞው ይጠቀሙ', en: '✅ Nothing to change — use it as before' },
    ],
  },
  '1.95.25': {
    banner: {
      am: '⬆ ⚡ ረጅም ቪዲዮዎች ከስቱዲዮ በጣም በፍጥነት ይወጣሉ። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ⚡ Long videos export from the Studio much faster — your license stays the same.',
    },
    items: [
      { am: '⚡ ብዙ ቁርጥ ያለበት ረጅም ቪዲዮ (ለምሳሌ ከ✂ ማጽዳት በኋላ) አሁን በጣም በፍጥነት ይወጣል', en: '⚡ A long video with many cuts (for example after ✂ Clean up) now exports much faster' },
      { am: '🔍 ዙም ያለበት ቪዲዮም በፍጥነት ይወጣል', en: '🔍 A video with zooms exports faster too' },
      { am: '🔊 በረጅም ቪዲዮ ድምፅና ምስል እስከ መጨረሻው አብረው ይሄዳሉ', en: '🔊 Sound and picture stay together to the end of a long video' },
      { am: '✅ ምንም መቀየር አያስፈልግዎትም — እንደቀድሞው ይጠቀሙ', en: '✅ Nothing to change — use it as before' },
    ],
  },
  '1.95.24': {
    banner: {
      am: '⬆ 🎥 አዲስ በስቱዲዮ፦ በ2 ወይም 3 ካሜራ የተቀረጸ ንግግር በአንድ ጠቅታ ይቀናበራል። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎥 New in the Studio: a talk filmed by 2 or 3 cameras, edited in one click — your license stays the same.',
    },
    items: [
      { am: '🎥 ፖድካስት ወይም ቃለ መጠይቅ በ2 ወይም 3 ካሜራ? በስቱዲዮ 📁 ሚዲያ ውስጥ «ካሜራዎቹን አቀናብር» ይጫኑ', en: '🎥 A podcast or interview with 2 or 3 cameras? In the Studio’s 📁 Media, press “Switch the cameras for me”' },
      { am: '🔊 ቪዲዮዎቹን በድምፃቸው ያዛምዳል፤ ጥርት ያለውን ድምፅ ይመርጣል', en: '🔊 It lines the videos up by their sound and keeps the clearest sound' },
      { am: '🗣 የሚናገረውን ሰው ካሜራ ያሳያል — ረጋ ያለ፣ መደበኛ ወይም ፈጣን ይምረጡ', en: '🗣 It shows the camera of whoever speaks — choose Calm, Normal or Quick' },
      { am: '✋ የአንዱን ክፍል ካሜራ በ⚙ ክሊፕ ይቀይሩ፤ ↶ ሁሉንም ይመልሳል', en: '✋ Change one shot’s camera in ⚙ Clip; ↶ undoes it all' },
    ],
  },
  '1.95.23': {
    banner: {
      am: '⬆ 💬 የእገዛ አድራሻችን ተቀይሯል — አዲሱ @AmharicCaptionPro ነው። ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 💬 Our support address changed — it is now @AmharicCaptionPro — your license stays the same.',
    },
    items: [
      { am: '💬 አዲሱ የቴሌግራም እገዛ፦ @AmharicCaptionPro', en: '💬 New Telegram support: @AmharicCaptionPro' },
      { am: '⚠️ እባክዎ የድሮውን አድራሻ አይጠቀሙ', en: '⚠️ Please do not use the old address' },
      { am: '💳 ክፍያ እንደቀድሞው በ@AmharicCaptionsBot ብቻ ነው', en: '💳 Payment is still only through @AmharicCaptionsBot' },
      { am: '✅ ፈቃድዎ እንዳለ ይቀጥላል — ምንም ማድረግ አያስፈልግዎትም', en: '✅ Your license stays the same — nothing for you to do' },
    ],
  },
  '1.95.22': {
    banner: {
      am: '⬆ 💳 አዲስ የ3 ወር ፈቃድ በ1,200 ብር — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 💳 New: a 3-month license for ETB 1,200 — your license stays the same.',
    },
    items: [
      { am: '💳 3 ወር በ1,200 ብር — በ2 ወሩ ምትክ', en: '💳 3 months for ETB 1,200, in place of the 2 months' },
      { am: '✅ ቀደም ብለው የገዙት ፈቃድ ሙሉ ጊዜውን ይሠራል', en: '✅ A license you already bought runs its full time' },
      { am: '⭐ በወር ጀምረው በ14 ቀን ውስጥ ወደ 1 ዓመት ካሳደጉ የከፈሉት ይቀነሳል', en: '⭐ Start with months; move to 1 year within 14 days and what you paid is deducted' },
      { am: '🎁 በአጋር ሊንክ ሲገዙ በሁሉም ፕላኖች ቅናሽ አለ', en: '🎁 Buying through a partner’s link: a discount on every plan' },
    ],
  },
  '1.95.21': {
    banner: {
      am: '⬆ 🎬 ስቱዲዮው ብዙ ቪዲዮዎችን፣ ፎቶዎችንና ሽግግሮችን እንደ ፕሮፌሽናል ያስተናግዳል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎬 The Studio now handles several videos, photos and transitions like a pro editor — your license stays the same.',
    },
    items: [
      { am: '📱 የስልክ ቪዲዮና ፎቶ በሰፊ ቪዲዮ ውስጥ፦ «የደበዘዘ ዳራ» በራሱ ይመረጣል', en: '📱 A phone video or photo in a wide edit gets a «Blurred back» by itself' },
      { am: '🔀 ሽግግሮች፦ ድምፁ በእኩል ኃይል ይቀላቀላል፣ ቅድመ እይታው እንደ ኤክስፖርቱ ይሰማል', en: '🔀 Transitions: the sound blends at constant power, the preview sounds like the export' },
      { am: '🎚 «የክሊፖቹን ድምፅ እኩል አድርግ»፦ ስልክና ካሜራ በአንድ ጠቅታ እኩል ይሰማሉ', en: '🎚 «Even out the clips»: phone and camera sound alike in one click' },
      { am: '⚡ ደካማ ኮምፒውተር ላይ ቅድመ እይታው ለስላሳ ይሆናል፤ 📄 ያለዎትን .srt ይጠቀሙ', en: '⚡ A smooth preview on slower PCs; 📄 use the .srt captions you already have' },
    ],
  },
  '1.95.20': {
    banner: {
      am: '⬆ 📄 ያለዎትን የ.srt ካፕሽን በስቱዲዮ ውስጥ ይጠቀሙ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 📄 Use the .srt captions you already have in the Studio — your license stays the same.',
    },
    items: [
      { am: '📄 ሚዲያ → «.srt ይጠቀሙ»፦ ከዩቲዩብ፣ ከተርጓሚ ወይም ከቀድሞ ስራ ያለ ካፕሽን', en: '📄 Media → «Use an .srt»: captions from YouTube, a translator or earlier work' },
      { am: '🖱 የ.srt ፋይሉን ወደ ስቱዲዮው ይጣሉት፦ ማጫወቻው ባለበት ክሊፕ ላይ ይገባል', en: '🖱 Drop the .srt on the Studio: it goes to the clip at the playhead' },
      { am: '🏠 ቪዲዮውንና .srt ፋይሉን አብረው በመጀመሪያው ገጽ ላይ ይጣሉ', en: '🏠 Drop the video and its .srt together on the home screen' },
      { am: '🎨 ሁሉም ስታይሎች፣ ስክሪፕቱና ኤክስፖርቱ ይጠቀሙበታል — ምንም ደቂቃ አይቀነስም', en: '🎨 Every style, the Script and the export use them — no minutes are used' },
    ],
  },
  '1.95.19': {
    banner: {
      am: '⬆ 🔀 ሽግግሮች እንደ ፕሮፌሽናል ኤዲተር ይሰማሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🔀 Transitions now sound like a pro editor’s — your license stays the same.',
    },
    items: [
      { am: '🎧 የድምፅ ሽግግሩ አሁን «እኩል ኃይል» ነው፦ በመሃል ድምፁ አይቀንስም', en: '🎧 The sound cross-fade is now constant power: no dip in the middle' },
      { am: '🎬 ኤክስፖርቱና ቅድመ እይታው አንድ ዓይነት ይሰማሉ', en: '🎬 The export and the preview sound the same' },
      { am: '🖼 ክሊፑ ከሽግግሩ በፊት ካለቀ ቅድመ እይታው እንደ ኤክስፖርቱ የቆመ ምስል ያሳያል (ቀድሞ ተመሳሳይ ቅጽበት ይደጋገም ነበር)', en: '🖼 When a clip has no more footage at a transition, the preview holds a still frame like the export (the same moment repeated before)' },
      { am: '✅ ስልክ፣ ካሜራ፣ ፎቶ፣ ቢ-ሮልና ሽግግሮች ያሉበት ፕሮጀክት ሙሉ በሙሉ ተፈትኗል', en: '✅ A full project with phone, camera, photo, B-roll and transitions was export-tested end to end' },
    ],
  },
  '1.95.18': {
    banner: {
      am: '⬆ 🔀 በሽግግሮች ላይ ድምፁ በቅድመ እይታውም ቀስ ብሎ ይቀላቀላል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🔀 At transitions the sound now blends in the preview too — your license stays the same.',
    },
    items: [
      { am: '🔀 በሽግግር ጊዜ የሚወጣው ክሊፕ ድምፅ ቀስ ብሎ ይጠፋል፣ የሚገባው ቀስ ብሎ ይመጣል', en: '🔀 At a transition the outgoing clip’s sound fades out as the next one fades in' },
      { am: '🎧 ቅድመ እይታው አሁን እንደ ኤክስፖርቱ ይሰማል (ቀድሞ በመሃል ድንገት ይቆረጥ ነበር)', en: '🎧 The preview now sounds like the export (it was a sudden cut halfway)' },
      { am: '🔊 የእያንዳንዱ ክሊፕ የድምፅ መጠን በሽግግሩም ይጠበቃል', en: '🔊 Each clip’s Volume is kept through the transition' },
      { am: '✨ ሁሉም ሽግግሮች፦ ማደብዘዝ፣ ወደ ጥቁር፣ ወደ ነጭ፣ መንሸራተት፣ መጥረግ፣ ክብ፣ ዙም', en: '✨ Every transition: Dissolve, Dip to black / white, Slide, Wipe, Circle, Zoom' },
    ],
  },
  '1.95.17': {
    banner: {
      am: '⬆ ⚡ ደካማ ኮምፒውተር ላይ ቅድመ እይታው ለስላሳ ይሆናል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ⚡ A smooth preview on slower PCs — your license stays the same.',
    },
    items: [
      { am: '⚡ ቅድመ እይታው ሲቆራረጥ ስቱዲዮው ራሱ ቀላል ቅጂ ያዘጋጃል (4K፣ 60 fps፣ ትልልቅ የስልክ ቪዲዮዎች)', en: '⚡ When the preview stutters, the Studio makes light copies by itself (4K, 60 fps, big phone videos)' },
      { am: '🎬 ኤክስፖርቱ ሁልጊዜ ዋናውን ፋይል በሙሉ ጥራት ይጠቀማል', en: '🎬 The export always uses the original files in full quality' },
      { am: '⏩ ወደ ጊዜ መስመሩ መዝለልም ፈጣን ይሆናል', en: '⏩ Jumping around the timeline gets quicker too' },
      { am: '▶ ቅጂው ሲደርስ ቪዲዮው ከነበረበት መጫወቱን ይቀጥላል (ቀድሞ ወደ 0:00 ይመለስ ነበር)', en: '▶ When a copy arrives the video keeps playing where it was (it went back to 0:00)' },
    ],
  },
  '1.95.16': {
    banner: {
      am: '⬆ 🎚 «የክሊፖቹን ድምፅ እኩል አድርግ» አሁን በጣም ዝቅተኛ ካሜራንም ያስተካክላል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎚 «Even out the clips» now fixes even a very quiet camera — your license stays the same.',
    },
    items: [
      { am: '🎚 በጣም ዝቅተኛ ክሊፕ እስከ +12 dB ይነሳል (ቀድሞ +6 dB ብቻ)', en: '🎚 A very quiet clip is raised up to +12 dB (was +6 dB)' },
      { am: '🛡 ድምፁ ፈጽሞ አይሰበርም፦ ከፍተኛው ጫፍ ከ -1 dB በታች ይቆያል', en: '🛡 The sound never distorts: its peaks stay under -1 dB' },
      { am: '🔊 የክሊፕ የድምፅ መጠን እስከ 400% ይታያል ሲያስፈልግ', en: '🔊 A clip’s Volume shows up to 400 % when it needs it' },
      { am: '↶ አንድ መመለስ ሁሉንም ይመልሳል', en: '↶ One undo brings it all back' },
    ],
  },
  '1.95.15': {
    banner: {
      am: '⬆ 🎞 የክሊፖቹ ምስሎች ሁልጊዜ ይታያሉ፣ ጊዜ መስመሩ ሁሉንም ያሳያል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎞 Clip pictures always show, the timeline shows it all — your license stays the same.',
    },
    items: [
      { am: '🎞 የአጭር ክሊፖች ምስሎች (ብዙ ካሜራዎች) አሁን በሚዲያና በጊዜ መስመሩ ይታያሉ', en: '🎞 Short clips from many cameras now show their pictures in Media and on the timeline' },
      { am: '⤢ ብዙ ፋይሎች ሲጨመሩ ጊዜ መስመሩ ሙሉውን ቪዲዮ ያሳያል', en: '⤢ When several files arrive, the timeline keeps the whole video on show' },
      { am: '📏 ትራኮቹ ሲሸበለሉ የሰዓት መስመሩ ከላይ ይቆያል፤ ሲከፈት ዋናው ትራክ ይታያል', en: '📏 The time ruler stays on top when the tracks scroll; the main track is on show when it opens' },
      { am: '📂 የተቀመጠ ፕሮጀክት ሲከፈት አብረው የተጣሉት ፋይሎች አሁን ይጨመራሉ', en: '📂 Files dropped together with a video that reopens its saved edit are now added too' },
    ],
  },
  '1.95.14': {
    banner: {
      am: '⬆ 🎚 የክሊፖቹን ድምፅ በአንድ ጠቅታ እኩል ያድርጉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎚 Even out the clips’ sound in one click — your license stays the same.',
    },
    items: [
      { am: '🎚 ድምፅ → «የክሊፖቹን ድምፅ እኩል አድርግ»፦ የስልክና የካሜራ ድምፅ እኩል ይሰማሉ', en: '🎚 Sound → «Even out the clips»: phone and camera sound alike' },
      { am: '🔊 የክሊፕ የድምፅ መጠን አሁን በቅድመ እይታውም ይሰማል (እስከ 200%)', en: '🔊 A clip’s Volume is now heard in the preview too (up to 200 %)' },
      { am: '↶ አንድ መመለስ ሁሉንም ይመልሳል', en: '↶ One undo brings it all back' },
      { am: '🎬 ክሊፖችን ማንቀሳቀስና መቁረጥ የድምፅ መጠናቸውን ይጠብቃል', en: '🎬 Moving and trimming clips keeps their volume' },
    ],
  },
  '1.95.13': {
    banner: {
      am: '⬆ 🎬 ሽግግሮችና B-roll በቅድመ እይታው እንደ ውጤቱ ይታያሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎬 Transitions and B-roll look in the preview as they export — your license stays the same.',
    },
    items: [
      { am: '⧓ ሽግግር ወደ ደብዛዛ-ጀርባ ክሊፕ ሲገባ ጀርባውም አብሮ ይደበዝዛል — ድንገት አይዘልም', en: '⧓ A transition into a Blurred back clip fades its blur in too — no jump at the cut' },
      { am: '🎞 የስልክ B-roll በሰፊ ቪዲዮ ላይ ሙሉ ይታያል፣ ጀርባው ደብዝዞ', en: '🎞 A phone B-roll over a wide video shows whole, on its own blur' },
      { am: '🖼 የቪዲዮ B-roll «ደብዛዛ ጀርባ» በቅድመ እይታው ጥቁር አይሆንም', en: '🖼 A video B-roll on «Blurred back» is no longer black at the sides in the preview' },
      { am: '🎢 «ለሁሉም ቁርጦች» ሽግግር የፍጥነት ለውጥን አያበላሽም', en: '🎢 «Apply to all cuts» no longer breaks a speed ramp' },
    ],
  },
  '1.95.12': {
    banner: {
      am: '⬆ 🎬 ብዙ ቪዲዮና ፎቶ በአንድ ላይ — ስልክ ቪዲዮ አይቆረጥም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎬 Many videos and photos together — phone videos no longer cut off — your license stays the same.',
    },
    items: [
      { am: '📱 የስልክ (ቁመታዊ) ቪዲዮ በሰፊ ቪዲዮ ውስጥ ሙሉ ይታያል፣ ጀርባው ራሱ ደብዝዞ', en: '📱 A phone (tall) video in a wide edit shows whole, on a blurred copy of itself' },
      { am: '▣ ክሊፕ → ፍሬም፦ ሙሉ ገጽ · ደብዛዛ ጀርባ · ሙሉውን — ለሁሉም ተመሳሳይ ክሊፖች በአንድ ጊዜ', en: '▣ Clip → Framing: Fill · Blurred back · Whole — for all clips of that shape at once' },
      { am: '🖼 ፎቶዎች በዋናው መስመር ላይ በቅደም ተከተል (4 ሰከንድ፣ እስከ 20 ይዘረጋሉ)', en: '🖼 Photos go on the main track, in order (4 s, stretch up to 20)' },
      { am: '📁 ሚዲያው «በጊዜ መስመሩ» ያለውን ወዲያው ያሳያል', en: '📁 Media shows at once what is on the timeline' },
    ],
  },
  '1.95.11': {
    banner: {
      am: '⬆ 🛡 Windows ፕሮግራሙን ሲያግድ አሁን በአንድ ቁልፍ ይስተካከላል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🛡 When Windows blocks the engine, one button now shows the fix — your license stays the same.',
    },
    items: [
      { am: '🛡 «Windows Security ክፈት» — የሚያስፈልገውን ገጽ በቀጥታ ይከፍታል', en: '🛡 «Open Windows Security» — opens the page you need' },
      { am: '💬 Smart App Control ከሆነ በግልጽ ይነግርዎታል', en: '💬 Says so plainly when Smart App Control is the cause' },
      { am: '🧭 ምን እንደሚጫኑ ደረጃ በደረጃ ይናገራል', en: '🧭 Tells you exactly what to press' },
      { am: '🧰 «የምርመራ ውጤት» ፕሮግራሙን በትክክል አስጀምሮ ምን እንደከለከለው ይናገራል', en: '🧰 Diagnostics now start the engine and say what blocks it' },
    ],
  },
  '1.95.10': {
    banner: {
      am: '⬆ ✨ «አስተካክል» አጭርና ንጹህ ሆኗል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Customize is shorter and cleaner — your license stays the same.',
    },
    items: [
      { am: '🔤 12ቱ ዋና ፊደሎች ይታያሉ — ሌሎቹ ውፍረቶች በ«ተጨማሪ ፊደሎች» ውስጥ', en: '🔤 The 12 main fonts show — the other weights wait behind «More fonts»' },
      { am: '✓ የሚጠቀሙበት ፊደል ሁልጊዜ ይታያል', en: '✓ The font you use always shows' },
      { am: '🧹 «ተጨማሪ ስታይሎች» ከአስተካክል ውስጥ ተነስቷል — «← ስታይሎች» ይመልስዎታል', en: '🧹 «More styles» left Customize — «← Styles» takes you back' },
      { am: '📏 አስተካክል ከ1,547 ወደ 1,190 ፒክሰል አጠረ', en: '📏 Customize went from 1,547 to 1,190 px tall' },
    ],
  },
  '1.95.9': {
    banner: {
      am: '⬆ ✨ በጽሑፍ ማረሚያው ሁሉም ቁልፎች ይታያሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Every button shows in the Script view — your license stays the same.',
    },
    items: [
      { am: '✎ ቃል ሲመርጡ «አርም» እና «አጫውት» ከአምዱ ውጭ አይቆረጡም', en: '✎ Pick a word: «Fix» and «Play» are no longer cut off past the column' },
      { am: '💬 ዙም፣ B-roll እና አጫውት ምን እንደሚሰሩ ይናገራሉ', en: '💬 Zoom, B-roll and Play say what they do' },
      { am: '🌐 ማብራሪያዎቹ በአማርኛም', en: '🌐 The tips in Amharic too' },
      { am: '📏 የቃል ቁልፎቹ በጠባብ አምድ ሁለት መስመር ይሆናሉ', en: '📏 The word buttons take two lines in a narrow column' },
    ],
  },
  '1.95.8': {
    banner: {
      am: '⬆ ✨ ሽግግሮች ቀላል ሆነው ይገኛሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Transitions are easy to find — your license stays the same.',
    },
    items: [
      { am: '⧓ «ከቀደመው ክሊፕ ሽግግር» ከመልኮቹ በላይ — ከታች መፈለግ አያስፈልግም', en: '⧓ «Transition from the clip before» sits above the looks — no scrolling to the bottom' },
      { am: '▶ ሽግግር ሲመርጡ ማጫወቻው ወደ ቁርጡ ይሄዳል', en: '▶ Picking a transition takes the player to the cut' },
      { am: '⧓ «ለሁሉም ቁርጦች» እና ርዝመቱ ከሽግግሩ ጋር አብረው', en: '⧓ «Apply to all cuts» and its length stay with it' },
      { am: '🔎 ዙም፣ ሙዚቃና መነሻ ገጽ ተፈትሸዋል', en: '🔎 Zoom, music and the first-visit home checked' },
    ],
  },
  '1.95.7': {
    banner: {
      am: '⬆ ✨ ቀለል ያሉ ምስልና B-roll ቅንብሮች — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Simpler picture and B-roll settings — your license stays the same.',
    },
    items: [
      { am: '🎬 ዝግጁ እንቅስቃሴ በአንድ ጠቅታ፤ በእጅ ማስተካከያው በ«ፕሮ» ውስጥ በአንድ ስር', en: '🎬 A ready motion in one click; the hand-made one in a single «Pro» fold' },
      { am: '🖼 ለምስልና ለሙዚቃ «ካፕሽን የለውም» አይጻፍም', en: '🖼 Photos and songs no longer say «no captions»' },
      { am: '📍 ገና ያልተጨመረ ሚዲያ «ገና አልተጨመረም» ይላል', en: '📍 Media not used yet says so' },
      { am: '🧹 በቀላል ሁነታ ባዶ «ግልጽነትና ድምፅ» ርዕስ የለም', en: '🧹 No empty «Opacity and sound» heading in Simple' },
    ],
  },
  '1.95.6': {
    banner: {
      am: '⬆ 🛡 ጥገና፦ ስቱዲዮው እንደተከፈተ ፕሮጀክት ሲከፍቱ የጊዜ መስመሩ ሙሉ ይመጣል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🛡 Fix: a project opened right after the Studio starts comes with its whole timeline — your license stays the same.',
    },
    items: [
      { am: '🛡 ስቱዲዮው እንደተከፈተ ፕሮጀክት ቢከፍቱ የጊዜ መስመሩ ባዶ አይሆንም፤ ለውጦችዎም ይቀመጣሉ', en: '🛡 A project opened in the Studio’s first second no longer shows an empty timeline; your changes are saved' },
      { am: '🔤 የጽሑፍ ፎንቶች እንደ ካፕሽን ስታይሎቹ፦ «ሰላም» በራሱ ፊደል', en: '🔤 Text fonts like the caption styles: «ሰላም» in its own letters' },
      { am: '🏷 የፎንቶቹ ስሞች በሁሉም ቦታ አንድ ናቸው (ዘመናዊ፣ ክብ፣ ክላሲክ…)', en: '🏷 The same font names everywhere (Modern, Rounded, Classic…)' },
      { am: '🌐 የፎንት ስሞች በአማርኛም ይታያሉ', en: '🌐 Font names in Amharic too' },
    ],
  },
  '1.95.5': {
    banner: {
      am: '⬆ ✨ ፎንቶቹን በራሳቸው ፊደል ይዩ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ See every font in its own letters — your license stays the same.',
    },
    items: [
      { am: '🔤 በ«አስተካክል» እያንዳንዱ ፎንት «ሰላም» በራሱ ፊደል ያሳያል', en: '🔤 In Customize every font shows «ሰላም» in its own letters' },
      { am: '📄 «ካፕሽኖቹን እንደገና ይከፋፍሉ» ለብቻው — ሁለት «ቃላት በአንድ ካፕሽን» አይታዩም', en: '📄 «Split the captions again» on its own — no second «Words per caption»' },
      { am: '⌨ አቋራጮች፦ Ctrl+B እና Ctrl+D በጽሑፉ ውስጥ ምን እንደሚሰሩ ግልጽ ሆኗል', en: '⌨ Shortcuts: what Ctrl+B and Ctrl+D do in the script is clear' },
      { am: '🎨 የፎንቶቹ ናሙና ሲታይ ብቻ ይጫናል — ስቱዲዮው አይዘገይም', en: '🎨 Font samples load only when shown — the Studio stays fast' },
    ],
  },
  '1.95.4': {
    banner: {
      am: '⬆ ✨ የስቱዲዮ ጥገና፦ ፕሮጀክት ሲከፈት ስራዎ አይጠፋም፣ በትንሽ ስክሪን ትልቅ ቪዲዮ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Studio fix: your work is safe while a project opens, a bigger picture on small screens — your license stays the same.',
    },
    items: [
      { am: '🛡 ፕሮጀክት ሲከፈት የሚደረግ ማስቀመጥ የጊዜ መስመሩን አያጠፋም', en: '🛡 A save while a project opens no longer empties its timeline' },
      { am: '🖥 በ720 ስክሪን ቪዲዮው ይበልጣል — የጊዜ መስመሩ ቦታ ይሰጣል', en: '🖥 On a 720 px screen the picture is bigger — the timeline makes room' },
      { am: '📑 የቀኝ ትሮች (ካፕሽን፣ ክሊፕ፣ ድምፅ፣ ማጽዳት) በአንድ መስመር ይቀራሉ', en: '📑 The side tabs (Captions, Clip, Sound, Clean up) stay on one line' },
      { am: '🧹 «አዲስ ነገር» ዝርዝሩ ያለ ተደጋጋሚ ነጥቦች', en: '🧹 The «What’s new» list without double bullets' },
    ],
  },
  '1.95.3': {
    banner: {
      am: '⬆ ✨ ቀላል መላኪያ፦ ቅርጽ ይምረጡ፣ ቪዲዮ ይስሩ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Simpler export: pick a shape, make the video — your license stays the same.',
    },
    items: [
      { am: '⬆ መላኪያ፦ ዝርዝር ቅንብሮቹ በአንድ «⚙ ቅንብሮች» መስመር ውስጥ — የሚያሳየው የተመረጠውን ነው', en: '⬆ Export: the exact settings sit in one «⚙ Settings» line that shows what is chosen' },
      { am: '📏 የመላኪያ መስኮቱ ሳይሸበለል ይገባል', en: '📏 The export window fits without scrolling' },
      { am: '✂️ «በCapCut ውስጥ የሚደርሰው» አንድ መስመር ሆኗል — የካፕሽን ስታይሎቹ ከፍ ብለዋል', en: '✂️ «What reaches CapCut» is one line — the caption styles sit higher' },
      { am: '✏️ የCapCut መላኪያ ጽሑፍ አጭርና ግልጽ', en: '✏️ A shorter, clearer CapCut export text' },
    ],
  },
  '1.95.2': {
    banner: {
      am: '⬆ ✨ ቀለል ያለ ስቱዲዮ፦ ንጹሕ መነሻ፣ በአንድ ጠቅታ የሚሠራ ድምፅ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ A calmer Studio: a tidy home, one-click sound — your license stays the same.',
    },
    items: [
      { am: '🏠 መነሻው አዲሶቹን 8 ፕሮጀክቶች ብቻ ያሳያል — «ሁሉንም ፕሮጀክቶች ይዩ» ሁሉንም ይከፍታል', en: '🏠 The home shows your newest 8 projects — «See all projects» opens the rest' },
      { am: '🎙 ድምፅ፦ ድምፁን አጽዳ፣ የድምፅ ዓይነት (Podcast፣ ሬዲዮ…)፣ loudness — በአንድ ጠቅታ፤ ሚክሰሩ በመጨረሻ', en: '🎙 Sound: clean voice, a voice sound (Podcast, Radio…), loudness — one click each; the mixer last' },
      { am: '✏️ የCapCut ፕሮጀክቶች በአንድ መስመር — ሲጫኑ ይከፈታሉ', en: '✏️ CapCut projects in one line — they open on a click' },
      { am: '🎬 «ካፕሽን ይስሩ» ካርዱ ለቀድሞ ተጠቃሚ አጭር ሆኗል', en: '🎬 A slimmer «Make captions» card once you have projects' },
    ],
  },
  '1.95.1': {
    banner: {
      am: '⬆ ✨ ስቱዲዮ ይበልጥ ተጠርጓል፦ አጭር የክሊፕ ፓነል፣ ሙሉ አማርኛ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ A tidier Studio: a shorter Clip panel, Amharic everywhere — your license stays the same.',
    },
    items: [
      { am: '🎛 የቀለም ማስተካከያዎች በአንድ «ቀለሙን በትክክል ያስተካክሉ» ውስጥ — መልክ አንድ ጠቅታ ነው', en: '🎛 The exact colour tools sit in one «Fine-tune colour» — a look is one click' },
      { am: '🌐 የቁልፎቹ ማብራሪያ በአማርኛም ይቀየራል', en: '🌐 Button tips switch language too' },
      { am: '✂ ማጽዳት፦ የሚቆረጠው በሰከንድ (0.5 s) ይታያል', en: '✂ Clean up shows what is cut in seconds (0.5 s)' },
      { am: '⌨ Tab ቁልፍ ከኤዲተሩ ጀርባ ወዳለው መነሻ አይሄድም', en: '⌨ Tab no longer wanders to the home page behind the editor' },
    ],
  },
  '1.95.0': {
    banner: {
      am: '⬆ ✨ ስቱዲዮ ተጠርጓል፦ አንድ የመልክ ዝርዝር፣ ግልጽ ቁልፎች — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ A cleaner Studio: one list of looks, clearer buttons — your license stays the same.',
    },
    items: [
      { am: '🎨 ሁሉም መልኮች (ሞቅ ያለ፣ ፊልም፣ ሲኒማ…) በአንድ ዝርዝር — አንዱ ሌላውን ይተካል', en: '🎨 Every look (Warm, Film, Cinematic…) in one list — one replaces the other' },
      { am: '⏩ ፍጥነት (2×) በቀላል ሁነታም ይታያል፣ ከፍጥነት ኩርባ በፊት', en: '⏩ Speed (2×) in Simple too, before the speed ramps' },
      { am: '🏠 መነሻው ከላይ ይከፈታል', en: '🏠 The home opens at the top' },
      { am: '💬 ቁልፎች ምን እንደሚሰሩ ይናገራሉ', en: '💬 Buttons say what they do' },
    ],
  },
  '1.94.99': {
    banner: {
      am: '⬆ ✂ ስቱዲዮ፦ እንደ እውነተኛ ኤዲተር መከርከም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✂ Studio: trimming like a real editor — your license stays the same.',
    },
    items: [
      { am: '✂ የክሊፕን ጫፍ ሲጎትቱ ምን ያህል እንደተቀየረ እና አዲሱ ርዝመት ይታያል', en: '✂ Dragging a clip’s edge shows how much it changes and its new length' },
      { am: '⇆ Alt ይዘው መገጣጠሚያውን ይጎትቱ — ሁለቱም ክሊፖች ይቀየራሉ፣ ርዝመቱ አይቀየርም', en: '⇆ Alt + drag a cut: both clips change, the length stays' },
      { am: '🧲 የክሊፑ መጨረሻ ወደ ማጫወቻው እና ወደ ሌሎች ቁርጦች ይጣበቃል', en: '🧲 A clip’s end snaps to the playhead and to other cuts' },
      { am: '💳 በስቱዲዮ የፈቃድ ካርዱ ተስተካክሏል (ዋጋዎቹ ተለያይተው፣ የኮድ ሳጥኑ ሲጠየቅ ብቻ)', en: '💳 The Studio’s license card is fixed (the prices apart, the code box only on request)' },
    ],
  },
  '1.94.98': {
    banner: {
      am: '⬆ 🖥 ስቱዲዮ፦ ትልቅ ቅድመ እይታ እና የቪዲዮ ምስሎች በሚዲያ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🖥 Studio: a bigger preview and real pictures in Media — your license stays the same.',
    },
    items: [
      { am: '🖥 ቪዲዮው ትልቅ ሆኖ ይታያል — ሁሉም መቆጣጠሪያዎች ከሥሩ በአንድ መስመር', en: '🖥 The picture is bigger — every control in one bar under it' },
      { am: '⏱ ሰዓቱ በግራ፣ ማጫወቻው በመሃል፣ ቅርጹ እና ሙሉ ማያ በቀኝ', en: '⏱ The time on the left, play in the middle, the shape and full screen on the right' },
      { am: '🖼 በሚዲያ ውስጥ እያንዳንዱ ቪዲዮ የራሱን ምስል ያሳያል', en: '🖼 Each video in Media shows a picture of itself' },
      { am: '📐 በትንሽ መስኮት አሞሌው ራሱን ያስተካክላል', en: '📐 In a small window the bar adapts by itself' },
    ],
  },
  '1.94.97': {
    banner: {
      am: '⬆ 🎬 ስቱዲዮ፦ የጊዜ መስመሩ እንደ እውነተኛ የኤዲቲንግ ሶፍትዌር — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎬 Studio: the timeline now looks like a real editor’s — your license stays the same.',
    },
    items: [
      { am: '🎬 ረጃጅም ትራኮች፣ በቀለም የተለዩ የትራክ ራሶች', en: '🎬 Taller tracks, track headers marked by colour' },
      { am: '📏 ትክክለኛ የጊዜ ማስመሪያ ከትናንሽ ምልክቶች ጋር፣ ግልጽ የማጫወቻ ራስ', en: '📏 A real time ruler with fine ticks, a clear playhead' },
      { am: '✂ የተመረጠው ክሊፕ ለመከርከም መያዣዎች አሉት፤ ሲጎትቱ ቢጫ መስመር የሚጣበቅበትን ያሳያል', en: '✂ The selected clip shows trim handles; a yellow line shows where a drag snaps' },
      { am: '⏱ ያለው ሰዓት ትልቅና ግልጽ', en: '⏱ The current time, big and clear' },
    ],
  },
  '1.94.96': {
    banner: {
      am: '⬆ 💳 ቀላል የፈቃድ ካርድ፦ ሦስቱ ዋጋዎች በአንድ እይታ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 💳 A simpler license card: the three prices at a glance — your license stays the same.',
    },
    items: [
      { am: '💳 1 ወር፣ 2 ወር እና 1 ዓመት ዋጋዎች በአንድ እይታ', en: '💳 1 month, 2 months and 1 year prices at a glance' },
      { am: '🛒 አንድ የግዢ ቁልፍ እና አንድ አጭር መስመር — ረጅሙ ጽሑፍ ተወግዷል', en: '🛒 One Buy button and one short line — the long paragraph is gone' },
      { am: '🔑 ኮድ ካለዎት «የማግበሪያ ኮድ አለኝ» ይጫኑ', en: '🔑 Have a code? Tap "I have an activation code"' },
      { am: '⚡ ከክፍያ በኋላ ፓነሉ እንደቀድሞው በራሱ ይነቃል', en: '⚡ After paying, the panel still activates itself' },
    ],
  },
  '1.94.95': {
    banner: {
      am: '⬆ 📝 በአጭር ፓነል ላይ ለካፕሽኖቹ ተጨማሪ ቦታ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 📝 More room for the captions on a short panel — your license stays the same.',
    },
    items: [
      { am: '📝 ፓነሉ አጭር ሲሆን የስታይል ክፍሉ ወደ አንድ መስመር ይታጠፋል — ካፕሽኖቹ ይበዛሉ', en: '📝 On a short panel the style section folds to one line — more captions fit' },
      { am: '🎨 የታጠፈው መስመር አሁን ያለውን ስታይል ያሳያል፤ ሲጫኑት ይከፈታል', en: '🎨 The folded line names the style in use; tap it to open' },
      { am: '💾 የመረጡት (ክፍት ወይም የታጠፈ) ይታወሳል', en: '💾 Your choice (open or folded) is remembered' },
      { am: '⚙ በአስተካክል ገጹ ሁሉም ነገር እንደቀድሞው ይታያል', en: '⚙ The Customize page still shows everything' },
    ],
  },
  '1.94.94': {
    banner: {
      am: '⬆ ✨ ፓነሉ ተጠርጓል፦ የማያስፈልጉ ጽሑፎች እና ቁልፎች ተወግደዋል፣ ምንም ነገር አይቆረጥም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ The panel is cleaner: needless text and buttons are gone, nothing is cut off — your license stays the same.',
    },
    items: [
      { am: '🧹 የማይሠሩ ወይም የሚደገሙ ጽሑፎች እና ቁልፎች ተወግደዋል', en: '🧹 Text and buttons that repeated or did nothing are gone' },
      { am: '⚠ መታየት ያለባቸው ቃላት ሲኖሩ ብቻ «⚠ 3 ቃላት ይመልከቱ» ይታያል', en: '⚠ «⚠ 3 words to check» shows only when there are words to check' },
      { am: '🎨 «ሁሉንም ስታይሎች» ከ«አስተካክል» አጠገብ — ለካፕሽኖቹ ተጨማሪ ቦታ', en: '🎨 «See all styles» sits next to «Customize» — more room for the captions' },
      { am: '📏 በጠባብ ፓነል ላይም ምንም ጽሑፍ አይቆረጥም', en: '📏 Nothing is cut off, even on a narrow panel' },
    ],
  },
  '1.94.93': {
    banner: {
      am: '⬆ ⚙ የአስተካክል ገጹ በአንድ ጊዜ ይሸበለላል — ማስተካከል ቀላል ሆኗል፤ ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ⚙ The Customize page scrolls as one page — customizing is easier; your license stays the same.',
    },
    items: [
      { am: '⚙ ስታይሎቹ እና ማስተካከያዎቹ በአንድ ገጽ አብረው ይሸበለላሉ', en: '⚙ The styles and the settings scroll together as one page' },
      { am: '📌 ትሮቹ ከላይ፣ «አስቀምጥ» ከታች ሁልጊዜ ይታያሉ', en: '📌 The tabs stay on top and «Save» at the bottom' },
      { am: '🔤 ሁሉም ፊደሎች ሙሉ በሙሉ ይታያሉ፤ መጠን እና ቀለም መጀመሪያ', en: '🔤 Every font shows in full; size and colour come first' },
      { am: '🎨 ከ«ሁሉንም ስታይሎች» ሲመርጡ ማስተካከያዎቹ ወዲያው ከስሩ ናቸው', en: '🎨 Pick from «See all styles» and the settings are right below it' },
    ],
  },
  '1.94.92': {
    banner: {
      am: '⬆ 🎨 ሁሉም 55 ስታይሎች ይታያሉ፣ እና ካፕሽን ሲጫኑ ድምፅ በራሱ አይጀምርም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎨 All 55 styles show, and clicking a caption no longer starts the sound by itself — your license stays the same.',
    },
    items: [
      { am: '🎨 ሁሉም ስታይሎች ይታያሉ — «ሁሉንም ስታይሎች ይመልከቱ» በአንድ ገጽ ያሳያቸዋል', en: '🎨 Every style shows — «See all styles» lays them all out on one page' },
      { am: '▶ ካፕሽን ለመስማት ከሰዓቱ በፊት ያለውን ▶ ይጫኑ፤ ■ ያቆማል', en: '▶ To hear a caption press the ▶ before its time; ■ stops it' },
      { am: '✎ ካፕሽን ላይ ሲጫኑ ለማረም ብቻ ነው — ድምፅ በራሱ አይጀምርም', en: '✎ Clicking a caption is only for editing — no sound starts by itself' },
      { am: '⚙ በአስተካክል ገጹም ሁሉም ስታይሎች አሉ', en: '⚙ All styles are on the Customize page too' },
    ],
  },
  '1.94.91': {
    banner: {
      am: '⬆ 🛡 ስቱዲዮ፦ Esc ቁልፍ ፕሮጀክቱን አይዘጋም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🛡 Studio: the Esc key no longer closes your project — your license stays the same.',
    },
    items: [
      { am: '🛡 በስቱዲዮ ውስጥ Esc ፕሮጀክቱን አይዘጋም — ወደ መነሻ ለመመለስ ⌂ ይጫኑ', en: '🛡 In the Studio, Esc no longer closes the project — press ⌂ to go home' },
      { am: '⋯ Esc የ«ተጨማሪ» ምናሌውን ይዘጋል', en: '⋯ Esc closes the «More» menu' },
      { am: '✎ በጽሑፍ ሳጥን ውስጥ Esc ከሳጥኑ ብቻ ያወጣል', en: '✎ In a text box, Esc only leaves the box' },
      { am: '🎬 በPremiere ፓነሉ ውስጥ ምንም አልተቀየረም', en: '🎬 Nothing changes in the Premiere panel' },
    ],
  },
  '1.94.90': {
    banner: {
      am: '⬆ 💳 በቴሌግራም የመግዣው እና የአስተያየት ካርዶቹ በአዲስ ፕሮፌሽናል መልክ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 💳 The buy-in-Telegram and feedback cards have a new professional look — your license stays the same.',
    },
    items: [
      { am: '💳 በመግዣው ካርድ ሦስቱ ዕቅዶች ጎን ለጎን', en: '💳 The three plans side by side on the buy card' },
      { am: '1·2·3 የመግዛት ደረጃዎቹ በቁጥር ተራ በተራ', en: '1·2·3 The buying steps numbered, one after another' },
      { am: '📱 የስልኩ QR ኮድ ለብቻው በግልጽ', en: '📱 The phone QR code clearly on its own' },
      { am: '💡 የአስተያየት መጻፊያው ትልቅ እና ለማንበብ ቀላል', en: '💡 The feedback box is larger and easier to read' },
    ],
  },
  '1.94.89': {
    banner: {
      am: '⬆ ✨ የ«አዲስ ነገር»፣ የማሻሻያ እና የነጻ ደቂቃ ካርዶች በአዲስ ፕሮፌሽናል መልክ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ The What\'s new, update and free-minutes cards have a new professional look — your license stays the same.',
    },
    items: [
      { am: '✨ «አዲስ ነገር» እና የማሻሻያ ማሳሰቢያው የተረጋጋ ካርድ ሆነዋል', en: '✨ What\'s new and the update notice are now calm cards' },
      { am: '💳 ሦስቱ የፈቃድ ዕቅዶች ጎን ለጎን — ዋጋውን በአንድ እይታ', en: '💳 The three license plans side by side — the prices at a glance' },
      { am: '✓ የክፍያ እና የገንዘብ መመለሻ መረጃው ለማንበብ ቀላል ሆኗል', en: '✓ The payment and refund details are easier to read' },
      { am: '↕ ፓነሉ አጭር ሲሆን ካርዱ ይሸበለላል — ቁልፎቹ ሁልጊዜ ይታያሉ', en: '↕ In a short panel the card scrolls — the buttons always show' },
    ],
  },
  '1.94.88': {
    banner: {
      am: '⬆ 👋 የእንኳን ደህና መጡ ገጹ በአዲስ ፕሮፌሽናል መልክ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 👋 The welcome screen has a new professional look — your license stays the same.',
    },
    items: [
      { am: '👋 የመጀመሪያው ገጽ፦ ትልቅ ምልክት፣ ስሙ እና ፕሮግራሙ ምን እንደሚሠራ በአንድ መስመር', en: '👋 The first-run screen: a larger mark, the name and one line on what it does' },
      { am: '1·2·3 ሦስቱ ደረጃዎች በተያያዘ መስመር — ለማንበብ ቀላል', en: '1·2·3 The three steps on one connected line — easier to read' },
      { am: '🩺 መስተካከል ያለበት ነገር ካለ በተረጋጋ ዝርዝር ይታያል', en: '🩺 Anything that needs fixing shows in a calm list' },
      { am: '▶ «ጀምር» ቁልፉ ከታች፣ ትልቅ እና ግልጽ', en: '▶ The «Start» button sits at the bottom, bigger and clearer' },
    ],
  },
  '1.94.87': {
    banner: {
      am: '⬆ ✨ የፓነሉ የመጀመሪያ ገጽ በአዲስ ፕሮፌሽናል መልክ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ The first screen of the panel has a new professional look — your license stays the same.',
    },
    items: [
      { am: '✨ ምርጫዎቹ (ክሊፕ፣ ቃላት፣ የቪዲዮ ቅርጽ) እንደ አስተካክል ገጹ በአንድ ዓይነት ዘመናዊ መልክ', en: '✨ The choices (clip, words, video shape) in the same modern style as the Customize page' },
      { am: '▶ «ካፕሽን ፍጠር» ቁልፉ ትልቅ እና ግልጽ ሆኗል', en: '▶ The «Generate Captions» button is bigger and clearer' },
      { am: '🏷 የፕሮግራሙ ስም ሁልጊዜ በአንድ መስመር ይታያል', en: '🏷 The program name always shows on one line' },
      { am: '💳 የፈቃድ መግዣው ሳጥን የተረጋጋ እና ለማንበብ ቀላል ሆኗል', en: '💳 The license box is calmer and easier to read' },
    ],
  },
  '1.94.86': {
    banner: {
      am: '⬆ 📝 ካፕሽኖችን ማረም ቀለለ፦ እያንዳንዱ ካፕሽን በሙሉ ስፋት፣ በትልቅ እና ግልጽ ፊደል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 📝 Easier caption review: every caption across the full width, in larger, clearer letters — your license stays the same.',
    },
    items: [
      { am: '📝 እያንዳንዱ ካፕሽን በሙሉ ስፋት ይታያል — ሰዓቱ እና መሣሪያዎቹ ከላይ በአንድ መስመር', en: '📝 Each caption uses the full width — its times and tools sit on one line above it' },
      { am: '🔤 ካፕሽኖቹ በትልቅ እና ግልጽ የአማርኛ ፊደል (ከፓነሉ ጋር የሚመጣው) — በማንኛውም ኮምፒውተር ላይ አንድ ዓይነት', en: '🔤 Captions in a larger, clear Amharic font (shipped with the panel) — the same on every computer' },
      { am: '▶ አሁን የሚሰማው ካፕሽን እና እያረሙት ያለው በግልጽ ይለያሉ', en: '▶ The caption playing now and the one you are editing are clearly marked' },
      { am: '↔ ጠባብ ፓነል ላይም ሰዓቱ፣ ★ ✂ እና መሣሪያዎቹ አይደራረቡም', en: '↔ On a narrow panel too, the times, ★ ✂ and the tools never overlap' },
    ],
  },
  '1.94.85': {
    banner: {
      am: '⬆ ⚙ አዲስ የአስተካክል ገጽ፦ ሁሉም ማስተካከያዎች በአንድ ንክኪ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ⚙ A new Customize page: every setting one tap away — your license stays the same.',
    },
    items: [
      { am: '⚙ አስተካክል በስድስት ትሮች፦ ጽሑፍ፣ ማጉላት፣ ጠርዝ፣ ሳጥን፣ አቀማመጥ፣ እንቅስቃሴ — ሁሉም በአንድ ንክኪ', en: '⚙ Customize in six tabs: Text, Highlight, Outline, Box, Layout, Motion — each one tap away' },
      { am: '🔤 እያንዳንዱ ፊደል ሰላም ብሎ በራሱ መልክ ይታያል — ከመምረጥዎ በፊት ያዩታል', en: '🔤 Every font shows ሰላም in its own letters — see it before you pick it' },
      { am: '🎬 እንቅስቃሴዎች እንደ ቁልፍ፦ የተለመዱት መጀመሪያ፣ ሌሎቹ ከታች', en: '🎬 Animations as buttons: the common ones first, the rest below' },
      { am: '🎨 ትልልቅ የቀለም ምርጫዎች፣ እና ማንኛውም ቀለም ከቀለም ክበቡ', en: '🎨 Bigger colour swatches, and any colour from the colour wheel' },
    ],
  },
  '1.94.84': {
    banner: {
      am: '⬆ ✨ የካፕሽን ቴምፕሌቶች፦ ሁሉም በአንድ መስመር፣ በአዲስ ፕሮፌሽናል ዲዛይን — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Caption templates: all on one line, with a new professional design — your license stays the same.',
    },
    items: [
      { am: '➖ ሁለት እና ሦስት መስመር የነበሩት ቴምፕሌቶች (Reels፣ Kinetic፣ Two Line) ተወግደዋል፤ የቀድሞ ፕሮጀክቶች በቅርብ ባለው የአንድ መስመር ቴምፕሌት ይከፈታሉ', en: '➖ The two- and three-line templates (Reels, Kinetic, Two Line) are gone; old projects open with the closest one-line template' },
      { am: '✨ 37ቱ የአንድ መስመር ቴምፕሌቶች እንደገና ተሠርተዋል፦ እያንዳንዱ የራሱ መልክ አለው — ኒዮን፣ ወርቅ፣ መስታወት፣ ወረቀት፣ ከቀለም ወደ ቀለም', en: '✨ The 37 one-line templates are redrawn, each with its own look: neon, gold, glass, paper, gradients' },
      { am: '💊 አዲስ፦ የሚነገረው ቃል በቀለም ክኒን ውስጥ (Creator፣ Bouncy፣ Lime Punch)', en: '💊 New: the spoken word sits in a coloured pill (Creator, Bouncy, Lime Punch)' },
      { am: '🌙 Arch ተስተካክሏል፦ ቃላቱ በቅስት ላይ በእኩል ይቀመጣሉ፣ ከስክሪኑ አይወጡም', en: '🌙 Arch fixed: the words sit evenly on the curve and stay inside the frame' },
    ],
  },
  '1.94.83': {
    banner: {
      am: '⬆ ✨ የካፕሽን ስታይሎች በአዲስ ፕሮፌሽናል መልክ — ለስላሳ ጠርዝ፣ የተመረጡ ቀለሞች — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Caption styles have a new professional look — soft edges, refined colours — your license stays the same.',
    },
    items: [
      { am: '✨ ሁሉም 63 የካፕሽን ስታይሎች እንደገና ተሠርተዋል፦ ወፍራም ጥቁር ጠርዝ ቀርቶ ለስላሳ ጥላ፣ ፊደሉ ግን እንደበፊቱ ይነበባል', en: '✨ All 63 caption styles redrawn: the thick black outline became a soft shadow, and the words still read on any picture' },
      { am: '🎨 የተመረጡ ቀለሞች፦ ሞቅ ያለ ወርቅ፣ ሚንት፣ ኮራል፣ ሰማያዊ — ደማቁ ቢጫ እና ኒዮን አረንጓዴ ቀርተዋል', en: '🎨 Refined colours: warm gold, mint, coral, blue — instead of loud yellow and neon green' },
      { am: '🔠 Reels እና Kinetic፦ ትልቁ ቃል ወፍራም፣ ትንሾቹ ቃላት ቀጭን — ልዩነቱ ጎልቶ ይታያል', en: '🔠 Reels and Kinetic: the big word heavy, the small words light — a much clearer contrast' },
      { am: '🌈 ከላይ ወደ ታች የሚቀየር ቀለም፦ ብር-ነጭ፣ ወርቅ፣ የሚነገረው ቃልም የራሱ ቀለም አለው', en: '🌈 Gradient fills from top to bottom: silver-white, gold, and the spoken word has its own gradient' },
      { am: '➖ ሁሉም ካፕሽን በአንድ መስመር ይመጣል — ሁለት መስመር ከፈለጉ በ⚙ ማስተካከያ ይምረጡ፤ የቀድሞ ፕሮጀክቶች ይሠራሉ', en: '➖ Every caption comes on one line — pick two lines in ⚙ Customize; old projects keep working' },
    ],
  },
  '1.94.82': {
    banner: {
      am: '⬆ ✨ ስቱዲዮ፦ የጽሑፍ ቴምፕሌቶች በአዲስ ፕሮፌሽናል መልክ — ኪነቲክ እና የወርቅ ርዕሶችም ተጨምረዋል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✨ Studio: the text templates have a new professional look — plus kinetic and gold titles — your license stays the same.',
    },
    items: [
      { am: '✨ ሁሉም የጽሑፍ ቴምፕሌቶች እንደገና ተሠርተዋል፦ ትልቅ ወፍራም ርዕስ ከቀጭን ትንሽ ጽሑፍ ጋር፣ ለስላሳ ጥላ፣ ጥቁር የመስታወት ካርዶች፣ ለስላሳ እንቅስቃሴ — የሠሯቸውም ቴምፕሌቶች አዲሱን መልክ ይይዛሉ', en: '✨ Every text template redrawn: a big heavy title with a light small line, soft shadows, dark glass cards, smooth motion — templates you already placed get the new look too' },
      { am: '🔠 ኪነቲክ ጽሑፍ (6 አዲስ)፦ አንድ ቃል በጣም ትልቅ፣ ሌሎቹ ትንሽ — ትልቅ እንዲሆን የሚፈልጉትን ቃል በ * ይጀምሩ (ለምሳሌ «በ *3 ደቂቃ»)', en: '🔠 Kinetic type (6 new): one word huge, the others small — start the word you want big with * (for example «in *3 minutes»)' },
      { am: '🥇 ወርቅ (4 አዲስ)፦ የወርቅ ርዕስ፣ የስም ጽሑፍ፣ ፍሬም እና ቅናሽ — የወርቅ ቀለም ከብርሃን ጋር; ቀለሙን ቀይረው ብር ወይም ሮዝ ወርቅ ማድረግ ይችላሉ', en: '🥇 Gold (4 new): gold title, lower third, frame and offer — a gold gradient with a passing light; change the colour for silver or rose gold' },
      { am: 'ረጅም ጽሑፍ ከፍሬሙ አይወጣም፦ ይጠብባል ወይም በሁለት መስመር ይከፈላል፤ ቴምፕሌቶቹ ከፊት በታች ይቀመጣሉ', en: 'Long text never leaves the frame: it shrinks or splits into two lines; templates sit below the face' },
    ],
  },
  '1.94.81': {
    banner: {
      am: '⬆ 🔤 30 የአማርኛ ፊደሎች — የራስዎንም ፊደል ማከል ይችላሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🔤 30 Amharic fonts — and you can add your own font — your license stays the same.',
    },
    items: [
      { am: '🔤 18 አዲስ ፊደሎች፦ ዘመናዊ፣ ክላሲክ እና ክብ ፊደሎች በብዙ ውፍረት (ከቀጭን እስከ ወፍራም፣ ጠባብም)፣ Zelan፣ Hiwua፣ Wookianos፣ Google Sans እና ሌሎችም', en: '🔤 18 new fonts: Modern, Classic and Rounded in more weights (thin to black, and narrow), plus Zelan, Hiwua, Wookianos, Google Sans and more' },
      { am: '＋ ፊደል ያክሉ፦ ማንኛውንም የአማርኛ ፊደል (.ttf / .otf) ይምረጡ — በሁሉም ስታይል ይሰራል', en: '＋ Add a font file: choose any Amharic font (.ttf / .otf) — it works with every style' },
      { am: 'የጨመሩት ፊደል በ★ ምልክት በፊደሎቹ መጨረሻ ይታያል', en: 'Fonts you add show at the end of the font list with a ★' },
      { am: '«⬇ እነዚህን ፊደሎች በዚህ ኮምፒውተር ላይ ይጫኑ» አዲሶቹንም ይጭናል — ለPremiere ጽሑፎች፣ CapCut እና DaVinci', en: '«⬇ Install these fonts on this PC» now installs the new ones too — for Premiere titles, CapCut and DaVinci' },
    ],
  },
  '1.93.0': {
    banner: {
      am: '⬆ ✂ በጽሑፍ ኤዲት፦ መቀሱን ሲጫኑ ወዲያው ከታይምላይኑ ይቆረጣል — ምስልና ድምፅ፣ በአንድ ንክኪ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✂ Edit with text: press the scissors and it is cut from the timeline at once — picture and sound, one click — your license stays the same.',
    },
    items: [
      { am: '✂ በካፕሽን ላይ ያለውን መቀስ ይጫኑ — ካፕሽኑ ወዲያው ከPremiere ታይምላይን ይቆረጣል (ምስልና ድምፅ፣ ክፍተቱ ይዘጋል)', en: '✂ Press the scissors on a caption — it is cut from the Premiere timeline at once (picture and sound, the gap closes)' },
      { am: 'ቃላትን ብቻ፦ ቃላቱን መርጠው ✂ ወይም Ctrl+D', en: 'Only some words: select them, then ✂ or Ctrl+D' },
      { am: 'Shift+✂፦ ከመጨረሻው ✂ እስከዚህ ያሉት ካፕሽኖች በአንድ ቁርጥ', en: 'Shift+✂: every caption from the last ✂ to here in one cut' },
      { am: 'ሁለተኛ ቁልፍ የለም፤ የመጀመሪያው ሴክዌንስዎ «… - before text edit» ተብሎ ይቀመጣል', en: 'No second button; your original sequence is kept as «… - before text edit»' },
      { am: '🎨 በታይምላይኑ ላይ ስታይል፦ ስታይል ያለውን ካፕሽን በታይምላይኑ ላይ ይጫኑ፣ «🎨» — የሚቀይሩት ሁሉ በዚያው ካፕሽን ላይ ወዲያው ይታያል', en: '🎨 Style on the timeline: click a styled caption on the timeline, then 🎨 — every change shows on that caption at once' },
      { am: 'ቀለል ያለ ፓነል፦ ምንጭ፣ አማራጮች እና ካፕሽን ፍጠር ብቻ', en: 'A simpler panel: only Source, Options and Generate' },
    ],
  },
  '1.91.0': {
    banner: {
      am: '⬆ ✂ በጽሑፍ ኤዲት ማድረግ ቀለለ — ካፕሽንን በአንድ ንክኪ ይቁረጡ፣ ከመቁረጥዎ በፊት ▶ ያዳምጡ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✂ Editing by text got easier — cut a whole caption in one click, ▶ hear the edit before you cut — your license stays the same.',
    },
    items: [
      { am: '✂ በካፕሽን ላይ ያለውን ✂ ይጫኑ — ካፕሽኑ በሙሉ ከቪዲዮው ይቆረጣል (መጥፎ ቴክ፣ የማይፈለግ ታሪክ)', en: '✂ Click ✂ on a caption — the whole caption is cut from the video (a bad take, a story you do not want)' },
      { am: 'Shift+✂፦ ከመጨረሻው ✂ እስከዚህ ያሉት ካፕሽኖች በሙሉ — ብዙ ካፕሽን የሚሸፍን ዓረፍተ ነገር በሁለት ንክኪ', en: 'Shift+✂: every caption from the last ✂ to here — a sentence over several captions in two clicks' },
      { am: '▶ ኤዲቱን ያዳምጡ፦ የተመረጡት ክፍሎች ተዘልለው ይሰማሉ — ከመቁረጥዎ በፊት፤ በእያንዳንዱ ቁርጥ ላይም ▶', en: '▶ Hear the edit: the marked parts are skipped — before anything is cut; ▶ on each cut too' },
      { am: 'ቃላትን ለብቻቸው መቁረጥ እንደበፊቱ፦ ጠቋሚውን በቃሉ ላይ አድርገው ✂ ወይም Ctrl+D', en: 'Cutting single words works as before: cursor on the word, then ✂ or Ctrl+D' },
      { am: 'ያለበትን ቦታ አስቀምጦ ፈቃድ እንዲቆይ፣ ማጫወቻው ላይ ያለ አጭር ቁራጭ አይወሰድም፣ ፈጣን መላክ', en: 'A license that stays, no more tiny leftover clips at the playhead, faster export' },
    ],
  },
  '1.90.0': {
    banner: {
      am: '⬆ ከብዙ ቪዲዮዎች አንድ ቪዲዮ — ሁለተኛውን ቪዲዮ «＋ ወደ ጊዜ መስመሩ» ይጫኑ ወይም ይጎትቱ፤ ፈጣን መላክና ትንሽ ፋይል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ One video from many shots — press «＋ Add to the timeline» or drag your next video in; faster export and smaller files — your license stays the same.',
    },
    items: [
      { am: '📁 ሚዲያ፦ እያንዳንዱ ቪዲዮ ትልቅ «＋ ወደ ጊዜ መስመሩ» ቁልፍ አለው — ከማጫወቻው ክፍል በኋላ ይገባል', en: '📁 Media: every video has a big «＋ Add to the timeline» button — it goes in after the shot at the playhead' },
      { am: 'ቪዲዮን ከሚዲያ ወይም ከኮምፒውተሩ ወደ ጊዜ መስመሩ ይጎትቱ — በሁለት ክፍሎች መካከል ይገባል (ቢጫ መስመሩ ቦታውን ያሳያል)', en: 'Drag a video from Media or from your computer onto the timeline — it goes in between two shots (the yellow line shows where)' },
      { am: 'ክፍሎቹን በመጎተት ቅደም ተከተላቸውን ይቀይሩ', en: 'Drag the shots to change their order' },
      { am: 'መላክ እስከ 3 እጥፍ ፈጣን፣ ፋይሉ እስከ 3 እጥፍ ያነሰ፤ ኤዲቲንግ አይቆምም', en: 'Export up to 3× faster, files up to 3× smaller; editing no longer freezes' },
    ],
  },
  '1.89.0': {
    banner: {
      am: '⬆ ፈጣን መላክና ትንሽ ፋይል፣ ኤዲቲንግ አይቆምም — ስቱዲዮው ቀጥታ ኤዲተር ነው፣ ካፕሽን ሲፈልጉ 📝 ጽሑፍ ይስሩ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ Faster export and smaller files, editing no longer freezes — the Studio is an editor straight away, 📝 Transcribe when you want captions — your license stays the same.',
    },
    items: [
      { am: 'መላክ እስከ 3 እጥፍ ፈጣን፣ ፋይሉ እስከ 3 እጥፍ ያነሰ — ጥራቱ እንደዛው', en: 'Export up to 3× faster and files up to 3× smaller — the same look' },
      { am: 'ራስ-ሰር መጠን ቪዲዮውን ከተቀረፀበት በላይ አያሰፋውም (በስልክ የተቀረፀ 720p እንደ 720p ይላካል)', en: 'Auto size never makes a video bigger than it was filmed (a 720p phone video exports as 720p)' },
      { am: 'ረጅም ቪዲዮ ብዙ ካፕሽን ሲኖረው ቆርጦ፣ መልሶ፣ ርዕስ ሲጨመር አይቆምም', en: 'Cutting, undo and adding titles no longer freeze on long videos with many captions' },
      { am: 'ስቱዲዮው ቀጥታ ኤዲተር ነው፦ ቪዲዮና ምስል ያስገቡ፣ ካፕሽን ሲፈልጉ 📝 ጽሑፍ ይስሩ', en: 'The Studio is an editor straight away: bring in videos and pictures, 📝 Transcribe when you want captions' },
    ],
  },
  '1.88.0': {
    banner: {
      am: '⬆ ስቱዲዮው አሁን በቀጥታ ኤዲተር ነው — ቪዲዮና ምስል ያስገቡ፣ ወዲያው ኤዲት ያድርጉ፣ ካፕሽን ሲፈልጉ 📝 ጽሑፍ ይስሩ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ The Studio is now an editor straight away — bring in videos and pictures, edit at once, 📝 Transcribe when you want captions — your license stays the same.',
    },
    items: [
      { am: 'ቪዲዮ ሲያስገቡ ኤዲተሩ ወዲያው ይከፈታል — ጽሑፍ እስኪሰራ መጠበቅ የለም', en: 'A video opens straight in the editor — no waiting for a transcription' },
      { am: 'ብዙ ፋይሎችን በአንድ ጊዜ ይጎትቱ፦ ቪዲዮዎች በዋናው መስመር፣ ምስሎች ከላይ፣ ድምፆች እንደ ሙዚቃ', en: 'Drop many files at once: videos on the main track, pictures on top, sounds as music' },
      { am: '📝 ጽሑፍ ይስሩ (Transcribe)፦ ካፕሽን ሲፈልጉ ብቻ — ኤዲቲንጉ እያለ ይሰራል፣ ኤዲቱን አይነካም', en: '📝 Transcribe: only when you want captions — it works while you edit and never touches the edit' },
      { am: '🎚 የድምፅ ሚክሰር፣ 🎨 ፕሮ ቀለም፣ ✍ ርዕስ ስቱዲዮ፣ 🎬 ያለ ኪፍሬም እንቅስቃሴ', en: '🎚 Audio mixer, 🎨 pro colour, ✍ Title studio, 🎬 motion with no keyframes' },
    ],
  },
  '1.87.0': {
    banner: {
      am: '⬆ 🎚 የድምፅ ሚክሰር — ለንግግር፣ ለቪዲዮ፣ ለሙዚቃና ለውጤቶች የራሳቸው ድምፅ፣ EQ እና ኮምፕረሰር፤ 🎨 ፕሮ ቀለም፤ ✍ ርዕስ ስቱዲዮ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎚 Audio mixer — voice, video, music and effects each with their own level, EQ and compressor; 🎨 pro colour; ✍ Title studio — your license stays the same.',
    },
    items: [
      { am: '🎚 🔊 ድምፅ → ሚክሰር፦ ንግግር፣ ቪዲዮ፣ ሙዚቃ፣ ውጤቶችና ማስተር — እያንዳንዱ የራሱ ማንሸራተቻ፣ ሜትር፣ M (ድምፀ-ከል)፣ S (ብቻውን ማዳመጥ) እና ግራ ↔ ቀኝ', en: '🎚 🔊 Sound → Mixer: voice, video, music, effects and master — each with its own fader, meter, M (mute), S (listen alone) and left ↔ right' },
      { am: 'EQ (ዝቅተኛ፣ ግልጽነት፣ ከፍተኛ) እና ኮምፕረሰር፤ ዝግጁ ድምፆች፦ ግልጽ ድምፅ፣ ሞቅ ያለ፣ ፖድካስት፣ ሬዲዮ፣ ስልክ፣ ሙዚቃ ከድምፁ ስር', en: 'EQ (low, presence, air) and a compressor; ready sounds: Clear voice, Warm, Podcast, Radio, Phone, Music under the voice' },
      { am: 'ማስተር፦ የደህንነት ሊሚተር (አይሰነጠቅም) እና ሲጫወት የLUFS ንባብ — የሚሰሙት ልክ ሲላክ የሚሆነው ነው', en: 'Master: a safety limiter (no crackle) and a live LUFS reading — what you hear is what you export' },
      { am: '🎨 ፕሮ ቀለም፦ LUT፣ የቀለም ጎማዎች፣ ከርቮች፣ ቀለም በቀለም፣ ስኮፖች', en: '🎨 Pro colour: LUTs, colour wheels, curves, colour by colour, scopes' },
      { am: '✍ ርዕስ ስቱዲዮ (ማንኛውም ፊደል፣ 30 እንቅስቃሴዎች)፣ 🎬 ያለ ኪፍሬም እንቅስቃሴ፣ 4K እና ProRes መላክ', en: '✍ Title studio (any font, 30 animations), 🎬 motion with no keyframes, 4K and ProRes export' },
    ],
  },
  '1.86.0': {
    banner: {
      am: '⬆ 🎨 ፕሮ ቀለም — LUT፣ የቀለም ጎማዎች፣ ከርቮች፣ ቀለም በቀለም እና ስኮፖች፤ ✍ ርዕስ ስቱዲዮ፤ 🎬 ያለ ኪፍሬም እንቅስቃሴ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎨 Pro colour — LUTs, colour wheels, curves, colour by colour and scopes; ✍ Title studio; 🎬 motion with no keyframes — your license stays the same.',
    },
    items: [
      { am: '🎨 ክሊፑን ይምረጡ → ቀለም፦ 8 ፕሮ መልኮች (ቲል እና ብርቱካን፣ ፊልም፣ ወርቃማ ሰዓት፣ ንጹሕ ቆዳ…) በአንድ ንክኪ', en: '🎨 Select a clip → Colour: 8 pro looks (Teal & orange, Film, Golden hour, Clean skin…) in one tap' },
      { am: 'ኤክስፖዠር፣ ብሩህ ቦታዎች፣ ጥላዎች፣ ነጮች፣ ጥቁሮች፣ ቅልም፣ ሕያውነት፤ ማንኛውንም .cube LUT ያስገቡ (ከጥንካሬው ጋር)', en: 'Exposure, highlights, shadows, whites, blacks, tint, vibrance; import any .cube LUT (with its strength)' },
      { am: 'የቀለም ጎማዎች (ጥላ፣ መሃል፣ ብሩህ)፣ ከርቮች (ሁሉም፣ R፣ G፣ B)፣ ቀለም በቀለም (8 ቀለሞች)', en: 'Colour wheels (shadows, midtones, highlights), curves (all, R, G, B), colour by colour (8 colours)' },
      { am: '📈 ዌቭፎርምና ቬክተርስኮፕ (ከቆዳ ቀለም መስመር ጋር)፣ ◐ በፊት / በኋላ — የተላከው ቪዲዮ ልክ እንዳዩት ነው', en: '📈 Waveform and vectorscope (with the skin-tone line), ◐ before / after — the exported video is exactly what you saw' },
      { am: '✍ ርዕስ ስቱዲዮ (ማንኛውም ፊደል፣ ጠርዝ፣ ጥላ፣ 30 እንቅስቃሴዎች)፣ 🎬 ያለ ኪፍሬም እንቅስቃሴ፣ 4K እና ProRes መላክ', en: '✍ Title studio (any font, outline, shadow, 30 animations), 🎬 motion with no keyframes, 4K and ProRes export' },
    ],
  },
  '1.85.0': {
    banner: {
      am: '⬆ ✍ ርዕስ ስቱዲዮ — ማንኛውም የአማርኛ ፊደል፣ ጠርዝ፣ ጥላና ብርሃን፣ 30 እንቅስቃሴዎች፤ 🎬 ያለ ኪፍሬም እንቅስቃሴ፤ ፕሮፌሽናል መላክ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ ✍ Title studio — any Amharic font, outline, shadow and glow, 30 animations; 🎬 motion with no keyframes; professional export — your license stays the same.',
    },
    items: [
      { am: '✍ ＋ ጽሑፍ → ርዕስ ስቱዲዮ፦ 8 ዝግጁ መልኮች (ኒዮን፣ ወርቅ፣ በሳጥን፣ ማርከር…) — ከዚያ ሁሉንም ይቀይሩ', en: '✍ ＋ Text → Title studio: 8 ready looks (Neon, Gold, On a box, Marker…) — then change everything' },
      { am: 'ማንኛውም ፊደል፦ 12ቱ የአማርኛ ፊደሎች፣ በኮምፒውተርዎ ያሉት የአማርኛ ፊደሎች (ለምሳሌ Nyala፣ Ebrima) በራሳቸው ይገባሉ፣ ወይም የራስዎን .ttf ያክሉ', en: 'Any font: the 12 Amharic fonts, the Amharic fonts already on your computer (e.g. Nyala, Ebrima) join by themselves, or add your own .ttf' },
      { am: 'ጠርዝ (ውፍረትና ቀለም)፣ ጥላ (ርቀት፣ ልስላሴ፣ ቀለም)፣ ብርሃን፣ ዳራ (ሳጥን፣ ካፕሱል፣ ማርከር፣ ከስር መስመር)፣ የፊደል ክፍተት፣ አሰላለፍ', en: 'Outline (width, colour), shadow (distance, softness, colour), glow, background (box, pill, marker, underline), letter spacing, alignment' },
      { am: '🎬 30 እንቅስቃሴዎች፦ ሙሉው መስመር፣ ቃል በቃል ወይም ፊደል በፊደል — የተላከው ቪዲዮ ልክ እንዳዩት ነው', en: '🎬 30 animations: the whole line, word by word or letter by letter — the exported video is exactly what you saw' },
      { am: 'ምስል ወይም ቪዲዮ ያለ ኪፍሬም ከመጀመሪያ → እስከ መጨረሻ ይንቀሳቀሳል፤ 4K፣ ProRes እና ካፕሽን ብቻ በግልጽ ዳራ ይላኩ', en: 'Pictures and videos move Start → End with no keyframes; export 4K, ProRes and captions alone on a transparent background' },
    ],
  },
  '1.84.0': {
    banner: {
      am: '⬆ 🎬 ከመጀመሪያ → እስከ መጨረሻ እንቅስቃሴ ያለ ኪፍሬም፣ እና ፕሮፌሽናል መላክ (4K፣ ProRes፣ ካፕሽን ብቻ በግልጽ ዳራ) — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ 🎬 Start → End motion with no keyframes, and professional export (4K, ProRes, captions alone on a transparent background) — your license stays the same.',
    },
    items: [
      { am: 'ምስል ወይም ቪዲዮ በላይ ሲያደርጉ፦ መጀመሪያና መጨረሻ ላይ ቦታውን፣ መጠኑንና መዞሩን ይምረጡ — በመካከሉ በራሱ በለስላሳ ይንቀሳቀሳል', en: 'For a picture or video on top: choose its place, size and turn at its start and at its end — it moves smoothly in between by itself' },
      { am: 'በአንድ ንክኪ፦ አቋርጦ፣ ከታች፣ ያድጋል፣ ያንሳል፣ እየዞረ፣ ብቅ፣ ቀስ', en: 'One tap: Across, Rise, Grow, Shrink, Spin in, Pop, Drift' },
      { am: 'የተላከው ቪዲዮ ልክ በቅድመ እይታው እንዳዩት ይንቀሳቀሳል', en: 'The exported video moves exactly as you saw in the preview' },
      { am: 'ፕሮፌሽናል መላክ፦ 4K፣ ጥራት፣ H.265፣ ProRes፣ ድምፅ ብቻ፣ ካፕሽን ብቻ በግልጽ ዳራ፣ የሚቀመጥበት አቃፊ', en: 'Professional export: 4K, quality, H.265, ProRes, sound only, captions alone on a transparent background, your folder' },
    ],
  },
  '1.83.0': {
    banner: {
      am: '⬆ ፕሮፌሽናል መላክ — 4K፣ ጥራት፣ H.265፣ ProRes፣ ድምፅ ብቻ፣ እና የአማርኛ ካፕሽን ብቻ በግልጽ ዳራ ከማንኛውም ኤዲት ላይ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ Professional export — 4K, quality, H.265, ProRes, sound only, and Amharic captions alone on a transparent background for any edit — your license stays the same.',
    },
    items: [
      { am: 'መጠን (720p እስከ 4K)፣ ጥራት (ትንሽ ፋይል እስከ ማስተር) እና ፍሬም በሰከንድ ይምረጡ — የፋይሉ መጠን ቀድሞ ይታያል', en: 'Choose the size (720p to 4K), quality (small file to master) and frame rate — the file size shows before you export' },
      { am: 'MP4 H.265 (ግማሽ መጠን)፣ MOV ProRes ለቀጣይ ኤዲቲንግ፣ ድምፅ ብቻ (WAV / MP3)', en: 'MP4 H.265 (half the size), MOV ProRes to keep editing on, sound only (WAV / MP3)' },
      { am: '🔤 ካፕሽን ብቻ በግልጽ ዳራ — በPremiere፣ DaVinci ወይም Final Cut ውስጥ ከቪዲዮዎ በላይ ያድርጉት', en: '🔤 Captions only on a transparent background — put it above your video in Premiere, DaVinci or Final Cut' },
      { am: 'የሚቀመጥበትን አቃፊ ይምረጡ', en: 'Choose the folder the files go to' },
      { am: 'የዴስክቶፕ አዶው አሁን የአማርኛ ካፕሽን ፕሮ ምልክት ነው፤ ክፍያ በዚህ ኮምፒውተር ቴሌግራም በቀጥታ ይከፍታል', en: 'The desktop icon is now the Amharic Captions Pro logo; Buy opens Telegram on this computer straight away' },
    ],
  },
  '1.80.1': {
    banner: {
      am: '⚡ ፕሮግራሙና ማሻሻያዎች በጣም በፍጥነት ይወርዳሉ። ከዚህ በኋላ ማሻሻያ በአንድ ንክኪ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⚡ The program and updates now download much faster. From now on, updates take one tap — your license stays the same.',
    },
    items: [
      { am: 'የአማርኛ ሞዴሉ አንዱ መንገድ ቢቋረጥ በሌላ መንገድ ይወርዳል', en: 'The Amharic model has a second download route if the first one fails' },
      { am: 'ማሻሻያዎችም በፈጣን መንገድ፤ ፈጣኑ መንገድ ቢቋረጥ በራሱ ወደ ሌላው ይቀየራል', en: 'Updates too; if the fast route is down, it switches to the other one by itself' },
      { am: 'ከዚህ በኋላ አዲስ ስሪት ሲወጣ «🔄 አሁን አሻሽል»ን ብቻ ይጫኑ — ዌብሳይትና ዳግም መጫን አያስፈልግም', en: 'From now on, when a new version is out just press "🔄 Update now" — no website, no reinstalling' },
      { am: 'ማሻሻያው ትንሽ ነው (13 MB ገደማ) — ፕሮግራሙን በሙሉ (110 MB) እንደገና ማውረድ አያስፈልግም', en: 'An update is small (about 13 MB) — no need to download the whole program (110 MB) again' },
    ],
  },
  '1.80.0': {
    banner: {
      am: '🔄 ከአሁን ጀምሮ ማሻሻያ በአንድ ንክኪ — ዳግም ማውረድና መጫን የለም። በተጨማሪ፦ የመጀመሪያው ቪዲዮ በነጻ፣ ሁሉም ፕሮጀክቶች በስቱዲዮ፣ የአማርኛ ቪዲዮ ፍለጋ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🔄 From now on, updates take one tap — no more downloading and installing. Also: your first video free, every project in the Studio, Amharic footage search — your license stays the same.',
    },
    items: [
      { am: 'አዲስ ስሪት ሲወጣ «🔄 አሁን አሻሽል»ን ይጫኑ — ትንሽ ፋይል ብቻ ይወርዳል፣ ከዚያ ፕሮግራሙን ዘግተው ይክፈቱ', en: 'When a new version is out, press "🔄 Update now" — only a small file downloads, then close and reopen the program' },
      { am: 'ማሻሻያው በአገልጋያችን የተፈረመ ብቻ ይጫናል፤ የሆነ ነገር ቢበላሽ የቀድሞው ስሪት እንዳለ ይቆያል', en: 'Only an update signed by our server is installed; if anything goes wrong, your current version stays as it is' },
      { am: 'አዲስ ኮምፒውተር፦ የመጀመሪያዎቹ ደቂቃዎች ያለ ቴሌግራም — «ካፕሽን ፍጠር»ን ብቻ ይጫኑ', en: 'New computer: the first minutes without Telegram — just press Make captions' },
      { am: 'ስቱዲዮ፦ ሁሉም ፕሮጀክቶች፣ በስም ወይም በተነገረ ቃል ፍለጋ፣ ስም መቀየር፣ ማጥፋት ከመልስ ጋር', en: 'Studio: every project, search by name or by a word said, rename, delete with undo' },
      { am: 'የተነገረውን ፈልግ፦ አንድ ቃል የተነገረበትን ቦታ በሁሉም ቪዲዮዎች ያግኙ', en: 'Footage search: find every place a word was said, across all your videos' },
    ],
  },
  '1.66.0': {
    banner: {
      am: '✨ 14 አዳዲስ የካፕሽን ቅርጾሮች — ብሩት ፖፕ፣ ግራዲየንት፣ ኒዮን ግሎ፣ መስተዋት ዳሳች፣ ሁለት መስመር እና ተመሳሳይ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✨ 14 new caption templates — Bold Pop, gradient, neon glow, glass box, two-line and more — your license stays the same.',
    },
    items: [
      { am: 'በካፕሽን አሞሌው ላይ "ቅርጾሮች" ቡድን ተጨምሯል — 14 አዳዲስ እድታ', en: 'A new "Templates" group in the style strip — 14 new looks' },
      { am: 'ብሩት ፖፕ፣ ግራዲየንት ፊል፣ ኒዮን ግሎ፣ መስተዋት ዳሳች፣ ቋርቭ፣ አርች፣ ኤዲቶሪያል፣ ቢት፣ ጽሑፍና ታሪክ', en: 'Bold Pop, Gradient fill, Neon glow, Glass box, Arch, Editorial, Chips, Paper and Story' },
      { am: 'አዲሱ "ሁለት መስመር" ቅርጾሮ ረጅሙን ንግግር በሁለት መስመር ይከፍላል — ሁለተኛው መስመር ከመጀመሪያው በኋላ በለስላሳ ይገባል', en: 'The new "Two Line" template splits a long phrase on two lines — the second line glides in right after the first' },
      { am: 'እያንዳንዱም ቅርጾሮ ቀለም፣ ፊደል፣ መጠን፣ ቦታና ንግግር ሊለወጥ ይችላል', en: 'Every template lets you change the colour, font, size, place and motion' },
      { am: 'በእያንዳንዱ ቅርጾሮ የተናገረው ቃል ብቻ ይታራል — የአማርኛ ጽሑፍ ስር ያልቀየረም', en: 'In every template only the word being spoken lights up — the Amharic text itself never changes' },
    ],
  },
  '1.42.0': {
    banner: {
      am: '⬇ የአማርኛ ሞዴሉ ማውረድ አሁን ሁልጊዜ ይጨርሳል — ኢንተርኔት ቢቋረጥም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬇ The Amharic model download now always finishes — even when the internet drops — your license stays the same.',
    },
    items: [
      { am: 'ኢንተርኔት ቢቋረጥ ተስፋ አይቆርጥም — ፕሮግራሙ እስኪዘጋ ድረስ በየ5 ደቂቃው እንደገና ይሞክራል', en: 'It never gives up when the internet drops — it tries again every 5 minutes while the program is open' },
      { am: 'ፕሮግራሙን ዘግተው ሲከፍቱ ወይም ኮምፒውተሩ ከተነሳ በኋላ በራሱ ይቀጥላል', en: 'It continues by itself when you open the program again, even after a restart' },
      { am: 'ቢያቆሙት ያቆሙበት ይቆያል — "ቀጥል" ሲጫኑ ይቀጥላል', en: 'If you pause it, it stays paused until you press Resume' },
      { am: 'የመጀመሪያው ማውረድ ያለ እርስዎ ፈቃድ አይጀምርም — የሞባይል ዳታዎን አይጨርስም', en: 'The first download never starts without you — it will not use your mobile data on its own' },
    ],
  },
  '1.41.0': {
    banner: {
      am: '📱 ፈቃድ በስልክዎ ይግዙ — QR ያንሱ፣ በባንክ መተግበሪያዎ ይክፈሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '📱 Buy a license with your phone — scan the QR, pay in your bank app — your license stays the same.',
    },
    items: [
      { am: '"ፈቃድ ይግዙ" አሁን QR ያሳያል — በስልክዎ ካሜራ ያንሱት', en: '"Buy a license" now shows a QR code — scan it with your phone camera' },
      { am: 'ቦቱ፣ የባንክ መተግበሪያውና ስክሪንሾቱ ሁሉም በስልክዎ ላይ — በጥቂት ንክኪ', en: 'The bot, your bank app and the screenshot are all on your phone — a few taps' },
      { am: 'ክፍያው ሲረጋገጥ ይህ ኮምፒውተር በራሱ ይነቃል — ምንም መለጠፍ የለም', en: 'Once the payment is confirmed this computer unlocks itself — nothing to paste' },
      { am: 'ከፈለጉ "ቴሌግራምን በዚህ ኮምፒውተር ክፈት" አሁንም አለ', en: '"Open Telegram on this computer" is still there if you prefer' },
    ],
  },
  '1.40.0': {
    banner: {
      am: '✨ 6 አዳዲስ የካፕሽን እንቅስቃሴዎች — መተየብ፣ ሞገድ፣ ብርሃን እና ሌሎች — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✨ 6 new caption animations — typing, wave, glow and more — your license stays the same.',
    },
    items: [
      { am: '⌨ መተየብ እና 〰 ሞገድ፦ ፊደሎቹ አንድ በአንድ ይታያሉ', en: '⌨ Typing and 〰 Wave: the letters appear one by one' },
      { am: '✨ ብርሃን፣ ደብዝዞ ማጉላት፣ መንቀጥቀጥ፣ ተንሸራቶ + ቀለም', en: '✨ Glow, Blur zoom, Shake, Slide + colour' },
      { am: 'በPremiere፣ After Effects እና Studio ውስጥ ይሰራሉ — ከሁሉም ስታይሎችና ፊደሎች ጋር', en: 'In Premiere, After Effects and the Studio — with every style and font' },
      { am: 'ⓘ አስተካክል → እንቅስቃሴ', en: 'ⓘ Customize → Animation' },
    ],
  },
  '1.39.0': {
    banner: {
      am: '✍ በCapCut ውስጥ ያረሙት ካፕሽን አይጠፋም — "አዘምን" ይጠብቀዋል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✍ Captions you fix inside CapCut are never lost — "Update" keeps them — your license stays the same.',
    },
    items: [
      { am: 'በCapCut ውስጥ ካፕሽን ቢያርሙ፣ "↻ አዘምን" ማስተካከያዎን (ቀለሙንም) ይጠብቃል', en: 'Fix a caption inside CapCut: "↻ Update" keeps your fix (its colour too)' },
      { am: 'ቃል በቃል ያረሙት (ለምሳሌ ተዎድሮስ → ቴዎድሮስ) ወደ 🧠 ማስታወሻ ይገባል — በሁሉም ቪዲዮዎች ይስተካከላል', en: 'A word you replace (e.g. ተዎድሮስ → ቴዎድሮስ) goes into 🧠 memory — fixed in every video' },
      { am: 'ቦታው የተቆረጠ ማስተካከያ ካለ ይነገርዎታል', en: 'You are told if a fix was in a part you cut away' },
      { am: 'ከዚህ በፊት የላኳቸው ፕሮጀክቶችም ይጠበቃሉ', en: 'Projects you sent before are protected too' },
    ],
  },
  '1.38.0': {
    banner: {
      am: '🎬 Studio በሚጠቀሙት ኤዲተር (CapCut፣ DaVinci፣ Premiere) መንገድ ይመራዎታል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 The Studio follows your editor (CapCut, DaVinci, Premiere) — your license stays the same.',
    },
    items: [
      { am: 'Studio መነሻ፦ "በየትኛው ኤዲተር ይሰራሉ?" — አንድ ጊዜ ይምረጡ', en: 'Studio home: "Which editor do you use?" — pick once' },
      { am: 'CapCut፦ የCapCut ፕሮጀክቶችዎ ከላይ፣ በ⬆ ይላኩ ውስጥም CapCut መጀመሪያ', en: 'CapCut: your CapCut projects on top, and CapCut first in ⬆ Export' },
      { am: 'Premiere እና DaVinci፦ የሚቀጥለውን ደረጃ የሚያሳይ አጭር መመሪያ', en: 'Premiere and DaVinci: a short hint for the next step' },
      { am: 'በማንኛውም ጊዜ "ቀይር" ይጫኑ', en: 'Press "change" any time' },
    ],
  },
  '1.37.0': {
    banner: {
      am: '✨ በCapCut ውስጥ ለአንድ ካፕሽን የሰጡትን እንቅስቃሴ ለሁሉም ይስጡ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✨ Give all your captions the animation you chose for one in CapCut — your license stays the same.',
    },
    items: [
      { am: 'በCapCut ውስጥ ለአንድ ካፕሽን እንቅስቃሴ (Animation) ይስጡ — በStudio መነሻ "ለሁሉም ካፕሽኖች" ይጫኑ', en: 'Give one caption an animation in CapCut — press "Use for all captions" on the Studio home' },
      { am: 'እያንዳንዱ ካፕሽን በርዝመቱ ልክ ይንቀሳቀሳል፤ በCapCut ያረሙት ጽሑፍ ይቆያል', en: 'Each caption gets it at its own length; text you fixed in CapCut stays' },
      { am: '"↻ አዘምን" የመረጡትን እንቅስቃሴ ይጠብቃል', en: '"↻ Update" keeps the animation you chose' },
      { am: 'ማንኛውንም የCapCut እንቅስቃሴ መጠቀም ይችላሉ (In፣ Out፣ Loop)', en: 'Any CapCut animation works (In, Out, Loop)' },
    ],
  },
  '1.36.0': {
    banner: {
      am: '✏️ የCapCut ፕሮጀክትዎን በአንድ ጠቅታ ካፕሽን ያድርጉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✏️ Caption your CapCut project in one click — your license stays the same.',
    },
    items: [
      { am: 'Studio መነሻ፦ የCapCut ፕሮጀክቶችዎ ይታያሉ — "ካፕሽን ጨምር" ይጫኑ', en: 'Studio home: your CapCut projects are listed — press "Add captions"' },
      { am: 'በፕሮጀክቱ ውስጥ ያሉ ሁሉም ቪዲዮዎች ካፕሽን ያገኛሉ', en: 'Every video in the project gets captions' },
      { am: 'በCapCut ውስጥ እንደገና ቢቆርጡ፣ "↻ አዘምን" በሰከንዶች ያስተካክላል — እንደገና መጻፍ የለም', en: 'Re-cut in CapCut? "↻ Update" fixes it in seconds — nothing is transcribed again' },
      { am: 'በMac ላይ ያለው CapCutም ይሰራል', en: 'CapCut on Mac works too' },
    ],
  },
  '1.35.0': {
    banner: {
      am: '✏️ ካፕሽኖችዎን በስታይሉ ወደ CapCut ይላኩ — እያንዳንዱ ካፕሽን እንደሚታረም ጽሑፍ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✏️ Send your styled captions to CapCut — every caption an editable text — your license stays the same.',
    },
    items: [
      { am: 'Studio ⬆ ይላኩ → CapCut፦ ካፕሽኖቹ በፊደሉ፣ በቀለሙ፣ በመጠኑና በቦታው ወደ CapCut ፕሮጀክትዎ ይገባሉ', en: 'Studio ⬆ Export → CapCut: the captions go into your CapCut project with their font, colours, size and position' },
      { am: 'ቪዲዮውን በCapCut ውስጥ ቢቆርጡ ወይም ቢያንቀሳቅሱም ካፕሽኖቹ በትክክለኛው ጊዜ ይቀመጣሉ', en: 'Even if you trimmed or moved the video in CapCut, the captions land at the right time' },
      { am: 'ከመቀየሩ በፊት ፕሮጀክቱ ይቀመጣል — ↶ እንደነበረው ይመልሰዋል፤ እንደገና ሲልኩ አይደገምም', en: 'The project is backed up first — ↶ puts it back; sending again never doubles the captions' },
      { am: '★ ቃላትና ቁጥሮች በጎላ ቀለማቸው ይሄዳሉ', en: '★ words and numbers keep their highlight colour' },
    ],
  },
  '1.34.0': {
    banner: {
      am: '✂ ቪዲዮዎን ጽሑፉን በማረም ያርትዑ — ቃላትን ይሰርዙ፣ ክፍሎችን ያንቀሳቅሱ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ Edit your video by editing the text — delete words, move parts — your license stays the same.',
    },
    items: [
      { am: 'Studio ¶ ጽሑፍ፦ ቃላትን መርጠው Delete ይጫኑ — ያ የቪዲዮው ክፍል ከካፕሽኑ ጋር ይቆረጣል', en: 'Studio ¶ Script: select words and press Delete — that part of the video goes, captions too' },
      { am: 'አንድን ክፍል በ⋮⋮ ይዘው ወደ ሌላ ቦታ ይጎትቱት — ቪዲዮውም አብሮ ይንቀሳቀሳል', en: 'Drag a paragraph by its ⋮⋮ to another place — the video moves with it' },
      { am: 'ሁሉም ለውጥ በአንድ ↶ (Ctrl+Z) ይመለሳል', en: 'One ↶ (Ctrl+Z) brings any change back' },
      { am: 'ቁርጡ በቃላቱ መካከል ይሆናል፤ ግማሽ ቃል ወይም ትንፋሽ አይቀርም', en: 'Cuts fall between words: no half words or breaths are left' },
    ],
  },
  '1.33.0': {
    banner: {
      am: '🛠 ጥገናዎች፦ ፕሮጀክቶች የራሳቸውን የካፕሽን ገጽታ ያስታውሳሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🛠 Fixes: projects remember their own caption look — your license stays the same.',
    },
    items: [
      { am: 'Studio፦ ፕሮጀክት ሲከፍቱ የራሱ መጠን፣ ቦታና ቀለም ይመለሳል (ሌላ ፕሮጀክት ቢቀይረውም)', en: 'Studio: opening a project brings back its own size, position and colours (even if another project changed the style)' },
      { am: 'Studio፦ "ቃላት በአንድ ካፕሽን" ከፕሮጀክቱ ጋር ይቀመጣል', en: 'Studio: "Words per caption" is saved with the project' },
      { am: 'After Effects፦ "ሙሉ ኮምፕ" እና "Work Area" በፕሪኮምፖች ውስጥ ያለውን ድምፅም ይወስዳሉ', en: 'After Effects: "Whole comp" and "Work Area" also take the sound inside precomps' },
      { am: 'ጠባብ ፓነል ላይ "1 · ካራኦኬ" ሙሉ ይታያል', en: '"1 · Karaoke" shows in full on a narrow panel' },
    ],
  },
  '1.32.0': {
    banner: {
      am: '🎨 ካፕሽንዎን በቪዲዮው ውስጥ ያስተካክሉ — ይጎትቱት፣ መጠኑን ይቀይሩ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎨 Style your captions right in the video — drag them, size them — your license stays the same.',
    },
    items: [
      { am: 'Studio፦ "⚙ አስተካክል" ከስታይሎቹ ፈንታ ይከፈታል — እያንዳንዱ ለውጥ በቪዲዮው ውስጥ ወዲያው ይታያል', en: 'Studio: "⚙ Customize" opens in place of the styles — every change shows in the video at once' },
      { am: 'Studio፦ ካፕሽኑን በቪዲዮው ውስጥ ወደ ላይ ወይም ወደ ታች ይጎትቱት (9:16 ላይ የTikTok መስመር ይታያል)', en: 'Studio: drag the caption up or down in the video (9:16 shows the TikTok line)' },
      { am: 'መጠን አሁን ተንሸራታች ነው (60–180%)፣ ቦታም በትክክል (↕) — Premiere ላይም', en: 'Size is now a slider (60–180%) and the height is exact (↕) — in Premiere too' },
      { am: 'Studio፦ የእንግሊዝኛ ቃላት በቅድመ እይታው ውስጥ በትክክል ይታያሉ', en: 'Studio: English words now show properly in the preview' },
    ],
  },
  '1.31.0': {
    banner: {
      am: '✨ ይበልጥ ንጹህ Studio — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✨ A cleaner Studio — your license stays the same.',
    },
    items: [
      { am: 'Studio፦ በዝርዝሩ ውስጥ ረጅም ካፕሽኖች ሙሉ በሙሉ ይታያሉ', en: 'Studio: long captions show in full in the List' },
      { am: 'Studio፦ ቀጭን፣ ጸጥ ያሉ የማሸብለያ አሞሌዎች', en: 'Studio: thin, quiet scroll bars' },
      { am: 'Studio፦ ከላይ አጭር "🔑 ፈቃድ" — ሙሉ መረጃው ሲጠቁሙበት ይታያል', en: 'Studio: a short "🔑 License" at the top — point at it for the details' },
      { am: 'Studio፦ የስታይል ማስታወሻው በራሱ መስመር፣ የ"ዝርዝር" ቁልፍ ሙሉ ስሙ ይታያል', en: 'Studio: the style note has its own line, and "List" shows its whole name' },
    ],
  },
  '1.30.0': {
    banner: {
      am: '✨ ይበልጥ ንጹህ ፓነል — ትንሽ ቁልፎች፣ ብዙ ቦታ ለካፕሽኖችዎ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✨ A cleaner panel — fewer buttons, more room for your captions — your license stays the same.',
    },
    items: [
      { am: 'ከታች፦ ተወው እና ✓ በታይምላይን ላይ አስቀምጥ ብቻ', en: 'At the bottom: just Discard and ✓ Place on timeline' },
      { am: '"+ ካፕሽን ጨምር" ከካፕሽኖቹ ዝርዝር በታች፣ "⬇ ፋይሎች" (SRT፣ VTT፣ TXT) ከደረጃዎቹ ጋር', en: '"+ Add caption" under the caption list, "⬇ Files" (SRT, VTT, TXT) next to the steps' },
      { am: 'ዝመና ይፈትሹ፣ ስለ ምርቱ እና ውሎች በግርጌው "⋯" ውስጥ', en: 'Check for updates, About and Terms are in the "⋯" at the bottom' },
      { am: 'ፈቃድ ያላቸው፦ ትልቁ ሳጥን ቀርቶ በግርጌው ትንሽ "✓ ፈቃድ አለዎት"', en: 'Licensed: a small "✓ Licensed" at the bottom instead of the big box' },
    ],
  },
  '1.29.0': {
    banner: {
      am: '🎬 Studio፦ የመረጡት የካፕሽን ስታይል በማጫወቻው ውስጥ ይታያል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 Studio: the caption style you choose now plays in the player — your license stays the same.',
    },
    items: [
      { am: 'የመረጡት ስታይል (Glide፣ Bounce…) በማጫወቻው ውስጥ በእንቅስቃሴው ልክ እንደሚላከው ይታያል', en: 'The style you choose (Glide, Bounce…) plays in the player exactly as it is exported, animations too' },
      { am: 'ካፕሽን ሲያርሙ ወይም ስታይል ሲቀይሩ ወዲያው ይታደሳል', en: 'It updates as soon as you fix a caption or change the style' },
      { am: '📁 ሚዲያ፦ ለሌሎቹ ቪዲዮዎችም "💬 ካፕሽን ይስሩ"', en: '📁 Media: "💬 Make captions" for your other videos too' },
      { am: 'ጽሑፍ፣ ተደራቢ ወይም ሙዚቃ ሲያስተካክሉ ከእንግዲህ አይጠፋም (አይለቀቅም)', en: 'A text, overlay or music no longer gets unselected while you change its settings' },
    ],
  },
  '1.28.0': {
    banner: {
      am: '🔤 8 አዳዲስ የአማርኛ ፊደሎች — አሁን 12 ፊደሎች ለካፕሽንና ለርዕስ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🔤 8 new Amharic fonts — now 12 fonts for captions and titles — your license stays the same.',
    },
    items: [
      { am: 'አዲስ፦ Yebse (ወፍራም)፣ WashRa (ደማቅ)፣ Agbalumo (ተጫዋች)፣ Tint (ብሩሽ)፣ Fantuwua (የእጅ ጽሑፍ)፣ Jiret (መጽሐፍ)፣ Hibur Mono (ታይፕራይተር)፣ Gothic (ያጌጠ)',
        en: 'New: Yebse (heavy), WashRa (bold), Agbalumo (playful), Tint (brush), Fantuwua (handwritten), Jiret (book), Hibur Mono (typewriter), Gothic (ornate)' },
      { am: 'ሁሉም ፊደሎች በአንድ መጠን ይታያሉ — ለTikTok እና Reels የተዘጋጁ', en: 'Every font looks the same size — made for TikTok and Reels' },
      { am: '⬇ "እነዚህን ፊደሎች በዚህ ኮምፒውተር ላይ ይጫኑ"፦ በPremiere ርዕሶች፣ CapCut እና DaVinci ውስጥም ይጠቀሙባቸው', en: '⬇ "Install these fonts on this PC": use them in Premiere titles, CapCut and DaVinci too' },
      { am: 'Studio፦ የርዕሶች መጠን በማጫወቻው ልክ እንደሚላከው ይታያል', en: 'Studio: titles now show in the player at exactly the size they are exported' },
    ],
  },
  '1.27.0': {
    banner: {
      am: '✎ የስታይል ካፕሽኖች አሁን ይታረማሉ፦ እያንዳንዱ ካፕሽን የራሱ ክሊፕ ነው — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✎ Styled captions can now be edited: every caption is its own clip — your license stays the same.',
    },
    items: [
      { am: 'በPremiere እያንዳንዱ ካፕሽን የራሱ ክሊፕ ነው፦ ለብቻው ያንቀሳቅሱት፣ ያሳጥሩት ወይም ይሰርዙት', en: 'In Premiere every caption is its own clip: move, trim or delete it on its own' },
      { am: 'ካፕሽኑን በጊዜ መስመሩ ላይ ይምረጡ → በፓነሉ "✎ የተመረጠውን ካፕሽን ያስተካክሉ" → ያርሙ → ያስቀምጡ', en: 'Select a caption on the timeline → "✎ Edit the selected caption" in the panel → fix it → Place' },
      { am: 'የተቀየሩት ካፕሽኖች ብቻ እንደገና ይሰራሉ — በሰከንዶች', en: 'Only the captions you changed are drawn again — in seconds' },
      { am: 'ከ🕘 የቅርብ ጊዜ ሲከፍቱም እንዲሁ፦ የቀየሩት ብቻ ይታደሳል', en: 'The same from 🕘 Recent: only what you changed is updated' },
    ],
  },
  '1.26.0': {
    banner: {
      am: '⌨ ያለ አማርኛ ኪቦርድ አማርኛ ይጻፉ፦ selam → ሰላም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⌨ Type Amharic without an Amharic keyboard: selam → ሰላም — your license stays the same.',
    },
    items: [
      { am: 'በካፕሽን፣ በማረሚያ እና በStudio ጽሑፍ ውስጥ በላቲን ፊደል ሲጽፉ አማርኛ ይወጣል', en: 'In captions, fixes and Studio titles, Latin letters write Amharic as you type' },
      { am: 'biet → ቤት · gwada → ጓዳ · TEna → ጤና · :: → ።', en: 'biet → ቤት · gwada → ጓዳ · TEna → ጤና · :: → ።' },
      { am: 'ሳጥኑ ላይ ያለውን አ ይጫኑ ወይም Ctrl+Space (Mac ⌘⇧Space) — ለእንግሊዝኛ', en: 'Click the አ on the box or press Ctrl+Space (Mac ⌘⇧Space) — for English' },
      { am: 'የአማርኛ ኪቦርድ ያላቸውም እንደቀድሞው ይጽፋሉ', en: 'An Amharic keyboard keeps working as before' },
    ],
  },
  '1.25.0': {
    banner: {
      am: '⬆ Studio፦ ለYouTube፣ TikTok፣ Instagram፣ ቴሌግራም በአንድ ጊዜ ይላኩ — በግራፊክስ ካርድ በጣም ፈጣን — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⬆ Studio: export for YouTube, TikTok, Instagram and Telegram at once — much faster with the graphics card — your license stays the same.',
    },
    items: [
      { am: 'ለብዙ መድረኮች በአንድ ጊዜ፦ YouTube · TikTok/Reels/Shorts · Instagram · ካሬ · ቴሌግራም (ቀላል ፋይል) · ማስተር', en: 'Several platforms at once: YouTube · TikTok/Reels/Shorts · Instagram · Square · Telegram (light file) · Master' },
      { am: '⚡ የግራፊክስ ካርድ (NVIDIA፣ Intel፣ AMD፣ Apple) ካለ በራሱ ይጠቀማል', en: '⚡ Uses your graphics card (NVIDIA, Intel, AMD, Apple) when there is one' },
      { am: 'ካፕሽኑ ከቪዲዮው ጋር በአንድ ዙር ይጻፋል — ፈጣንና ጥራቱ አይቀንስም', en: 'Captions are drawn in the same pass as the video — faster, no quality lost' },
      { am: 'ተራ፦ ቪዲዮው ሲሰራ ማረምዎን ይቀጥሉ፤ የቀረው ጊዜ ይታያል፣ ማቆም ይቻላል', en: 'Queue: keep editing while it works; time left shown; stop any time' },
    ],
  },
  '1.24.0': {
    banner: {
      am: '⧓ Studio፦ ሽግግሮች፣ ፍጥነት (0.25×–4×) እና ቀለም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '⧓ Studio: transitions, speed (0.25×–4×) and colour — your license stays the same.',
    },
    items: [
      { am: '⧓ ሽግግር፦ መቀላቀል፣ በጥቁር፣ በነጭ፣ መንሸራተት፣ መጥረግ፣ ክብ፣ ማጉላት', en: '⧓ Transitions: dissolve, dip to black / white, slide, wipe, circle, zoom' },
      { am: 'ሽግግሩ የቪዲዮውን ርዝመትና ካፕሽኖቹን አይቀይርም', en: 'A transition never changes the video length or moves the captions' },
      { am: '⏩ ፍጥነት፦ ቀርፋፋ ወይም ፈጣን — ድምፁ ቅላጼውን ይይዛል፣ ካፕሽኖቹ ከቃላቱ ጋር ይሄዳሉ', en: '⏩ Speed: slow motion or fast — the voice keeps its pitch, captions stay on their words' },
      { am: '🎨 ቀለም፦ ሞቅ ያለ፣ ቀዝቃዛ፣ ጥቁርና ነጭ፣ ደማቅ፣ ሲኒማ፣ የደበዘዘ + ብርሃን፣ ንፅፅር፣ ሙሌት፣ ሙቀት', en: '🎨 Colour: Warm, Cool, B&W, Vivid, Cinematic, Faded + brightness, contrast, saturation, temperature' },
      { am: 'በቅድመ-እይታ የሚያዩት ልክ የሚላከው ነው', en: 'What you see in the preview is what you export' },
    ],
  },
  '1.23.0': {
    banner: {
      am: '♪ Studio፦ ሙዚቃ፣ ሰው ሲናገር ራሱ የሚቀንስ ሙዚቃ፣ የድምፅ ማጽጃ እና የYouTube/TikTok የድምፅ መጠን — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '♪ Studio: music, music that gets quieter by itself while people speak, voice cleaning and YouTube/TikTok loudness — your license stays the same.',
    },
    items: [
      { am: '♪ የሙዚቃ መስመር፦ mp3፣ wav፣ m4a ይጎትቱ — ከዋናው መስመር በታች ይገባል', en: '♪ Music track: drop an mp3, wav or m4a — it goes under the main track' },
      { am: 'ሰው ሲናገር ሙዚቃው ራሱ ይቀንሳል፣ ዝም ሲል ይመለሳል', en: 'The music gets quieter by itself while someone speaks, and comes back in the pauses' },
      { am: 'የሙዚቃ መግቢያና መውጫ (fade)፣ ድምፅ', en: 'Music fade in / fade out, volume' },
      { am: '🔊 ድምፅ፦ የንግግር ድምፅ ማጽጃ (ጫጫታና ጉምጉምታ)', en: '🔊 Sound: clean the voice (hiss and rumble)' },
      { am: 'የድምፅ መጠን፦ YouTube · TikTok (−14 LUFS) ወይም ቲቪ (−23)', en: 'Loudness: YouTube · TikTok (−14 LUFS) or TV (−23)' },
    ],
  },
  '1.22.0': {
    banner: {
      am: 'T Studio፦ ርዕስ፣ የስም ጽሑፍ (lower third) እና በሳጥን ላይ ጽሑፍ በአማርኛ ፊደሎች — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: 'T Studio: titles, lower thirds and text on a box in Amharic fonts — your license stays the same.',
    },
    items: [
      { am: 'T ጽሑፍ መስመር፦ ርዕስ፣ የስምና ማዕረግ ጽሑፍ፣ በሳጥን ላይ፣ ቀላል', en: 'T Text track: title, name and title (lower third), on a box, plain' },
      { am: 'አራት የአማርኛ ፊደሎች፣ መጠን፣ ቀለም', en: 'Four Amharic fonts, size, colour' },
      { am: 'እንቅስቃሴ፦ Fade · Slide · Pop', en: 'Animation: Fade · Slide · Pop' },
      { am: 'በምስሉ ላይ ጎትተው ቦታውን ያስተካክሉ፤ በጊዜ መስመሩ ላይ ያንቀሳቅሱና ያሳጥሩ', en: 'Drag it on the picture; move and trim it on the timeline' },
      { am: 'የሚያዩት ፊደል ልክ የሚላከው ነው', en: 'The font you see is exactly the font you export' },
    ],
  },
  '1.21.0': {
    banner: {
      am: '🎞 Studio፦ B-roll፣ ፎቶና ሎጎ ከዋናው ቪዲዮ በላይ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎞 Studio: B-roll, photos and a logo above the main video — your license stays the same.',
    },
    items: [
      { am: '🎞 ተደራቢ መስመር፦ B-roll ቪዲዮ፣ ፎቶ ወይም ሎጎ በማንኛውም ሰዓት', en: '🎞 Overlay track: B-roll, a photo or a logo at any time' },
      { am: 'በምስሉ ላይ ጎትተው ቦታውን ያስተካክሉ፤ መጠን፣ ግልጽነት፣ ሙላ/ሙሉውን አሳይ', en: 'Drag it on the picture; size, opacity, fill / whole' },
      { am: 'በጊዜ መስመሩ ላይ ጎትተው ያንቀሳቅሱ፣ ጠርዙን ጎትተው ያሳጥሩ — ወደ ማጫወቻውና ወደ ክሊፕ ጠርዝ ይጣበቃል', en: 'Drag it on the timeline, trim its edges — it snaps to the playhead and clip edges' },
      { am: 'B-roll በነባሪ ድምፅ የለውም፤ ከፈለጉ ድምፁን ከፍ ያድርጉ', en: 'B-roll is silent by default; raise its volume if you want' },
      { am: 'ሲልኩ ሁሉም በአንድ ቪዲዮ ውስጥ በትክክል እንዳዩት', en: 'Export shows them exactly as you placed them' },
    ],
  },
  '1.20.0': {
    banner: {
      am: '🎬 Amharic Captions Studio አሁን እውነተኛ ኤዲተር ነው፦ ክሊፖች፣ ቁረጥ፣ አንቀሳቅስ፣ 9:16 — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 Amharic Captions Studio is now a real editor: clips, split, move, 9:16 — your license stays the same.',
    },
    items: [
      { am: '🎬 የጊዜ መስመር፦ ብዙ ክሊፖች፤ ✂ ቁረጥ (S)፣ 🗑 ሰርዝ፣ ጠርዙን ጎትተው ያሳጥሩ፣ ክሊፑን ጎትተው ያንቀሳቅሱ', en: '🎬 Timeline: many clips; ✂ Split (S), 🗑 Delete, drag an edge to trim, drag a clip to move it' },
      { am: '📁 ሚዲያ፦ ተጨማሪ ቪዲዮዎችን ያስገቡ ወይም ይጎትቱ', en: '📁 Media: import or drop more videos' },
      { am: 'መጠን፦ 16:9 · 9:16 (TikTok) · 1:1 · 4:5 — ምስሉን ጎትተው ቦታውን ይቀይሩ', en: 'Format: 16:9 · 9:16 (TikTok) · 1:1 · 4:5 — drag the picture to place it' },
      { am: '⚙ ክሊፕ፦ መጠን፣ ቦታና ድምፅ ለእያንዳንዱ ክሊፕ', en: '⚙ Clip: size, position and volume for each clip' },
      { am: 'ካፕሽኖቹ ኤዲቱን ይከተላሉ — ያረሙት ቃል መቼም አይጠፋም፤ ↶ ↷ ለሁሉም', en: 'Captions follow the edit — a fixed word is never lost; ↶ ↷ for everything' },
      { am: '⬆ ይላኩ፦ ሙሉው ኤዲት በአንድ ቪዲዮ፣ ካፕሽኑ በስታይልዎ ተጽፎበት', en: '⬆ Export: the whole edit as one video, captions in your style' },
    ],
  },
  '1.19.0': {
    banner: {
      am: '✂ Studio፦ ዝምታ፣ የተደገመ አባባልና እ… ድምፆችን ቆርጠው የጸዳ ቪዲዮ ይላኩ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ Studio: cut pauses, repeated takes and እ… sounds, and export a clean video — your license stays the same.',
    },
    items: [
      { am: '✂ ማጽዳት፦ ዝምታ፣ የተደገመ አባባልና እ… ድምፆች ይገኛሉ፤ የሚቆረጠውን ይመርጣሉ', en: '✂ Clean up: pauses, repeated takes and እ… sounds are found; you choose what goes' },
      { am: 'በጽሑፉ ውስጥ ቃላትን ይምረጡ → ✂ ቁረጥ', en: 'Select words in the Script → ✂ Cut' },
      { am: 'ሲጫወት የሚቆረጠውን ይዘላል — የጸዳውን ወዲያው ይሰማሉ፤ በጊዜ መስመሩ ላይ በቀይ ይታያል', en: 'Playback skips the cuts — you hear the clean edit at once; red on the timeline' },
      { am: 'ይላኩ፦ ካፕሽን ያለው የጸዳ ቪዲዮ፣ ያለ ካፕሽን የጸዳ ቪዲዮ፣ ከእሱ ጋር የሚሄድ .srt', en: 'Export: the clean video with captions, without captions, and the .srt that matches' },
      { am: 'ዋናው ቪዲዮዎ ፈጽሞ አይነካም', en: 'Your original video is never changed' },
    ],
  },
  '1.18.1': {
    banner: {
      am: '¶ Studio፦ ጽሑፉን እንደ ሰነድ ያንብቡና ያርሙ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '¶ Studio: read and fix the words like a document — your license stays the same.',
    },
    items: [
      { am: '¶ ጽሑፍ፦ ካፕሽኖቹ እንደ አንቀጽ ይነበባሉ፤ የሚነገረው ቃል በአረንጓዴ ይታያል', en: '¶ Script: the captions read as paragraphs; the word being spoken is green' },
      { am: 'ቃላትን ይምረጡ — ★ ጎልቶ · ✎ አርም · ▶ አጫውት እዚያው ይታያሉ', en: 'Select words — ★ Pop · ✎ Fix · ▶ Play appear right there' },
      { am: 'ቃሉን ሁለቴ ይጫኑ፦ ወዲያውኑ ያርሙት', en: 'Double-click a word to fix it at once' },
      { am: '⚠ ቁጥሩን ሲጫኑ ወደ መጀመሪያው የሚፈተሽ ቃል ይሄዳል', en: 'Click ⚠ to go to the first word to check' },
      { am: '☰ ዝርዝር፦ ለትክክለኛ ጊዜ የካፕሽን ሳጥኖቹ አንድ ጠቅታ ርቀው ናቸው', en: '☰ List: the caption boxes for exact timing are one click away' },
    ],
  },
  '1.18.0': {
    banner: {
      am: '🎬 Amharic Captions Studio በአዲስ መልክ፦ ቪዲዮ ይጣሉ፣ ወዲያውኑ ይጀምራል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 Amharic Captions Studio, redesigned: drop a video and it starts at once — your license stays the same.',
    },
    items: [
      { am: 'ቪዲዮ ሲጥሉ ስራው ወዲያውኑ ይጀምራል — ደረጃዎች የሉም', en: 'Drop a video and the work starts at once — no steps' },
      { am: 'አንድ ስክሪን፦ ጽሑፍ በግራ፣ ቪዲዮ በመሃል፣ ስታይል በቀኝ፣ የጊዜ መስመር ከታች', en: 'One screen: text left, video middle, style right, timeline below' },
      { am: 'ቃላት በአንድ ካፕሽን ከተጻፈ በኋላ ወዲያውኑ ይቀየራል — እንደገና መጻፍ የለም', en: 'Words per caption change instantly after transcription — nothing is redone' },
      { am: '⬆ ይላኩ፦ .srt፣ ካፕሽን ያለው ቪዲዮ፣ ሌሎች ፋይሎች — በአንድ ቦታ', en: '⬆ Export: .srt, video with captions, more files — in one place' },
      { am: 'ፕሮጀክቶች በራሳቸው ይቀመጣሉ፤ ያለ ቪዲዮ ፕሮጀክት ሲከፍቱ እንደገና አይጻፍም', en: 'Projects save themselves; an opened video with a project is never transcribed again' },
    ],
  },
  '1.17.0': {
    banner: {
      am: '🎬 አዲስ፦ Amharic Captions Studio — ለCapCut እና DaVinci ተጠቃሚዎች ሙሉ የስራ ቦታ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🎬 New: Amharic Captions Studio — a full workspace for CapCut and DaVinci users — your license stays the same.',
    },
    items: [
      { am: '🎬 የዴስክቶፕ መተግበሪያው አሁን «Amharic Captions Studio» ነው', en: '🎬 The desktop app is now "Amharic Captions Studio"' },
      { am: 'ትልቅ ቪዲዮ ማጫወቻ፣ ካፕሽኖቹ በላዩ ላይ፤ በቀኝ የካፕሽን ዝርዝሩ', en: 'A big video player with the captions on it; the caption list on the right' },
      { am: 'የጊዜ መስመር፦ የሙሉ ቪዲዮው የድምፅ ሞገድ፣ ካፕሽኖቹን ጎትተው ጊዜያቸውን ያስተካክሉ', en: 'A timeline: the whole video\u2019s sound wave; drag captions to retime them' },
      { am: '📁 ፕሮጀክቶች በራሳቸው ይቀመጣሉ — «የቅርብ ጊዜ ፕሮጀክቶች» እንደገና ሳይጻፉ ይከፈታሉ', en: '📁 Projects save themselves — "Recent projects" reopen without transcribing again' },
      { am: 'ቁልፎች፦ Space ያጫውቱ/ያቁሙ · J/L ±1 ሰከንድ · ←/→ አንድ ፍሬም', en: 'Keys: Space play/pause · J/L ±1 s · ←/→ one frame' },
    ],
  },
  '1.16.26': {
    banner: {
      am: '✂ እና 🔍 አሁን በትክክል በቃሉ ላይ ይሠራሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ and 🔍 now land exactly on the word — your license stays the same.',
    },
    items: [
      { am: '✂ አንድ ቃል ሲቆርጡ በትክክል ያ ቃል ብቻ ይቆረጣል', en: '✂ Cutting one word cuts exactly that word' },
      { am: '🔍 ዙም በትክክል ቃሉ በሚነገርበት ቅጽበት ይጀምራል', en: '🔍 The zoom starts exactly when the word is said' },
      { am: 'እ… ድምፆችም በትክክለኛ ቦታቸው ይቆረጣሉ', en: 'እ… sounds are cut at their exact place too' },
      { am: 'ቅጂ መስራት አይዘገይም — ልክ እንደበፊቱ ፈጣን ነው', en: 'Transcription is just as fast as before' },
    ],
  },
  '1.16.25': {
    banner: {
      am: 'ፓነሉ ይበልጥ ቀላልና ፈጣን ሆኗል፦ ደረጃዎች፣ አቋራጭ ቁልፎችና ሌሎችም — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: 'A clearer, faster panel: steps, keyboard shortcuts and more — your license stays the same.',
    },
    items: [
      { am: '▶ ከGenerate በፊት የሚጻፍለትን ክሊፕና ርዝመቱን ያያሉ', en: '▶ Before Generate you see which clip will be captioned, and how long it is' },
      { am: 'ቃላት በአንድ ካፕሽን፦ 1 · 2 · 3 · 4 · 5 — በአንድ መስመር', en: 'Words per caption: 1 · 2 · 3 · 4 · 5 — in one row' },
      { am: 'በግምገማው ላይ ደረጃዎች፦ ① ጽሑፍ ② ✂ ③ 🔍 ④ 🎨 ⑤ ያስቀምጡ', en: 'Steps in the review: ① Text ② ✂ ③ 🔍 ④ 🎨 ⑤ Place' },
      { am: '① ሲጫኑ ወደ መጀመሪያው አጠራጣሪ ቃል ይወስድዎታል', en: '① takes you to the first doubtful word' },
      { am: 'አቋራጮች፦ Ctrl+B = ★ · Ctrl+D = ✂ · Ctrl+↓/↑ = ቀጣይ/ቀዳሚ ካፕሽን', en: 'Shortcuts: Ctrl+B = ★ · Ctrl+D = ✂ · Ctrl+↓/↑ = next/previous caption' },
    ],
  },
  '1.16.24': {
    banner: {
      am: '✂ ቪዲዮውን በጽሑፍ ያርትዑ፦ ቃላትን ይሰርዙ፣ ከቪዲዮው ይቆረጣሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ Edit the video by its text: strike words and they are cut from the video — your license stays the same.',
    },
    items: [
      { am: '✂ በካፕሽኑ አጠገብ፦ ቃል ወይም ሙሉ ካፕሽን ይምረጡና ✂ ይጫኑ', en: '✂ next to each caption: pick a word or a whole caption and press ✂' },
      { am: 'የተሰረዙት ቃላት በቀይ መስመር ይታያሉ፤ ✂ እንደገና = ይቆያል', en: 'Struck words show red with a line through; ✂ again keeps them' },
      { am: 'በ«✂ ያጽዱ» ዝርዝር ውስጥ «የእርስዎ ቁርጥ» ሆነው ይመጣሉ', en: 'They come up in the ✂ Clean up list as "Your cut"' },
      { am: 'ሲቆረጡ ከካፕሽኑም ይወጣሉ፤ ዋናው ሴኩዌንስ አይነካም', en: 'Once cut they leave the captions too; your sequence is never touched' },
    ],
  },
  '1.16.23': {
    banner: {
      am: '🔍 ራስ-ሰር ዙም፦ ቪዲዮዎ በ★ ቃላት፣ በቁጥሮችና በብር ላይ ይቀርባል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '🔍 Auto zoom: your video zooms in on ★ words, numbers and money — your license stays the same.',
    },
    items: [
      { am: '🔍 ዙም፦ ★ ባደረጉባቸው ቃላት፣ በቁጥሮችና በብር ላይ ቪዲዮው ይቀርባል', en: '🔍 Zoom: the video moves in on your ★ words, numbers and money' },
      { am: 'ቀስ ብሎ ወይም በድንገት፤ 110%፣ 115% ወይም 125%', en: 'Smooth or punch; 110%, 115% or 125%' },
      { am: 'ዝርዝሩን ያዩታል፣ ማንኛውንም ያስቀራሉ', en: 'You see the list and untick any moment' },
      { am: 'በቅጂ ላይ ይሠራል፤ የራስዎ የScale እንቅስቃሴ አይነካም', en: 'Works on a copy; your own Scale animation is never touched' },
    ],
  },
  '1.16.22': {
    banner: {
      am: '✂ ማጽዳት በረጅም ቪዲዮዎች ላይ በጣም ፈጣን ሆኗል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ Clean up is much faster on long videos — your license stays the same.',
    },
    items: [
      { am: '✂ ማጽዳት በረጅም ቪዲዮዎች ላይ በጣም ፈጣን ሆኗል', en: '✂ Clean up is much faster on long videos' },
      { am: 'ሲቆርጥ ሂደቱን ያያሉ፦ «እየቆረጠ ነው 10 ከ 40…»', en: 'You see the progress while it cuts: "Cutting 10 of 40…"' },
      { am: '✕ ያቁሙ፦ በማንኛውም ጊዜ ማቆም ይችላሉ፤ የተቆረጠው ይቀራል', en: '✕ Stop at any time; what is already cut stays' },
      { am: 'ቪዲዮዎ በNested sequence ውስጥ ቢሆንም ይሠራል', en: 'Works when your video is inside a nested sequence' },
    ],
  },
  '1.16.20': {
    banner: {
      am: '✂ በአንድ ቁልፍ ያጽዱ፦ ዝምታ፣ የተደገመ አባባልና እ… ድምፆች ይቆረጣሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: '✂ Clean up in one click: pauses, repeated takes and እ… sounds are cut — your license stays the same.',
    },
    items: [
      { am: '✂ ያጽዱ፦ ረጅም ዝምታዎች ከቪዲዮዎ ድምፅ ይገኛሉ', en: '✂ Clean up: long pauses are found in your video\u2019s own sound' },
      { am: 'የተደገመ አባባል — የመጀመሪያው ሙከራ ይቆረጣል፣ የመጨረሻው ይቀራል', en: 'Repeated takes — the first try is cut, the last one stays' },
      { am: 'እ…፣ ኧ…፣ እም… ድምፆች ይቆረጣሉ፤ እንግዲህ/ያው እርስዎ ከመረጡ ብቻ', en: 'እ…, ኧ…, እም… sounds are cut; እንግዲህ/ያው only if you tick them' },
      { am: 'ዝርዝሩን ያዩታል፣ ማንኛውንም ያስቀራሉ፣ መስመሩን ሲነኩ Premiere እዚያ ይሄዳል', en: 'You see the list, untick anything, click a line and Premiere goes there' },
      { am: 'ዋናው ሴኩዌንስ አይነካም — የሚቆረጠው ቅጂው ነው፤ ካፕሽኖቹ አብረው ይስተካከላሉ', en: 'Your sequence is never touched — a copy is cut; the captions move with it' },
    ],
  },
  '1.16.19': {
    banner: {
      am: 'የካፕሽን ጊዜን በድምፅ ሞገድ ላይ በመጎተት ያስተካክሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: 'Fix caption timing by dragging on the sound wave — your license stays the same.',
    },
    items: [
      { am: '〰 ካፕሽን ሲያስተካክሉ የቪዲዮዎ ድምፅ ሞገድ ከስሩ ይታያል', en: "〰 Editing a caption shows your video's sound wave right under it" },
      { am: 'አረንጓዴውን ክፍል ጫፎች ይጎትቱ፦ ካፕሽኑ የሚጀምርበትና የሚያልቅበት', en: "Drag the green part's edges: when the caption starts and ends" },
      { am: 'ከጎረቤት ካፕሽኖች ጋር አይደራረብም፤ ↶ ይመልሳል', en: 'It never overlaps the next caption; ↶ undoes it' },
      { am: 'ሞገዱን ይንኩ — Premiere ያንን ቦታ ያሳያል', en: 'Click the wave — Premiere jumps there' },
    ],
  },
  '1.16.16': {
    banner: {
      am: 'ቃላትን ጎልተው እንዲታዩ ያድርጉ (★) — ቁጥሮችና ብር ራሳቸው ይጎላሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: 'Make words pop (★) — numbers and money pop by themselves — your license stays the same.',
    },
    items: [
      { am: '★ ቃልን ጎልቶ ማሳያ፦ በካፕሽኑ ⋯ ምናሌ ውስጥ', en: '★ Make a word pop: in the ⋯ menu of each caption' },
      { am: 'ቁጥሮች፣ ብርና መቶኛ ራሳቸው ይጎላሉ (በCustomize ማጥፋት ይቻላል)', en: 'Numbers, money and percent pop by themselves (can be turned off in Customize)' },
      { am: 'ጎልቶ የሚታየው ቃል በአጽንኦት ቀለምና ትልቅ ሆኖ ይታያል', en: 'A popped word is bigger, in the accent colour' },
      { am: '🕘 የቅርብ ጊዜ፦ ያስቀመጧቸውን ካፕሽኖች ከፍተው ያስተካክሉ', en: '🕘 Recent: reopen and edit captions you placed' },
    ],
  },
  '1.16.15': {
    banner: {
      am: 'ያስቀመጧቸውን ካፕሽኖች እንደገና ከፍተው ማስተካከል ይችላሉ — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: 'Reopen and edit captions you placed — your license stays the same.',
    },
    items: [
      { am: '🕘 የቅርብ ጊዜ፦ ያስቀመጧቸውን ካፕሽኖች ከፍተው ያስተካክሉ፣ እንደገና ያስቀምጡ', en: '🕘 Recent: reopen captions you placed, edit them, place them again' },
      { am: 'እንደገና ሲያስቀምጡ የቀድሞውን ይተካል — ሁለት ጊዜ አይደገምም', en: 'Placing again replaces the old captions — no doubles' },
      { am: 'ስታይሉና ቅንብሮቹ አብረው ይመለሳሉ', en: 'The style and its settings come back too' },
      { am: 'የስታይል ቅድመ እይታው በራስዎ ቪዲዮ ላይ ይታያል', en: 'The style preview plays on your own video' },
    ],
  },
  '1.16.14': {
    banner: {
      am: 'የስታይል ቅድመ እይታው በራስዎ ቪዲዮ ላይ ይታያል፤ በMac እና በተቆረጡ ክሊፖች ላይ ያሉ ችግሮች ተስተካክለዋል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: 'The style preview now plays on your own video; fixes for Mac and cut clips — your license stays the same.',
    },
    items: [
      { am: 'የስታይል ቅድመ እይታው አሁን በራስዎ ቪዲዮ ላይ ይታያል', en: 'The style preview now plays on your own video' },
      { am: 'በMac ላይ ስታይሎቹ በትክክል ይታያሉ', en: 'Caption styles show correctly on Mac' },
      { am: 'የተቆረጡ ክሊፖች፣ nested sequence እና precomp ይሰራሉ', en: 'Cut clips, nested sequences and precomps work' },
      { am: 'አንዱ ክፍል ሌላውን የስታይል ንብርብር አያጠፋም', en: 'Styling one part no longer removes another part' },
    ],
  },
  '1.16.5': {
    banner: {
      am: 'አዲስ ስታይሎች፣ ፎንቶችና አገባቦች ይዞ ይመጣል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: 'Comes with new styles, fonts and animations — your license stays the same.',
    },
    items: [
      { am: 'አዲስ ስታይሎች፦ Glide · Spotlight · Bounce', en: 'New styles: Glide · Spotlight · Bounce' },
      { am: '4 የካፕሽን ፊደሎች፦ ዘመናዊ · ክብ · ክላሲክ · ባህላዊ', en: '4 caption fonts: Modern · Rounded · Classic · Traditional' },
      { am: '8 አገባቦች፦ Fade · Slide · Pop · Zoom · Blur …', en: '8 animations: Fade · Slide · Pop · Zoom · Blur …' },
      { am: '«የኔ ስታይል» — የራስዎን ገጽታ አስቀምጠው በአንድ ንክኪ ይጠቀሙ', en: 'My styles — save your own look and reuse it in one tap' },
      { am: 'ትንሽና ፈጣን ቅድመ እይታ — የካፕሽን ስላይስ ብቻ', en: 'A smaller, faster preview — just the caption strip' },
    ],
  },
  '1.16.6': {
    banner: {
      am: 'የደንበኛ ቃላት መዝገብ ተጨምሯል — ፈቃድዎ እንደቀድሞው ይቀጥላል።',
      en: 'Adds a per-client word list — your license stays the same.',
    },
    items: [
      { am: '👤 የደንበኛ ቃላት፦ የአንድ ደንበኛ ስሞችና ቃላት አስተምረው፣ በዚያ ደንበኛ ቪዲዮዎች ውስጥ ብቻ በራሳቸው ይታረማሉ (የማሽኑ ማስታወሻ አይቀየርም)', en: '👤 Client words: teach one client’s names and terms — fixed only in that client’s videos (your 🧠 memory stays as it is)' },
      { am: 'በዚህ ኮምፒውተር ላይ ብቻ ይቀመጣል — ወደ ኢንተርኔት አይላክም', en: 'Kept on this computer only — nothing is uploaded' },
      { am: 'የደንበኛውን ዝርዝር አውጥተው (.txt / .json) ለተባባሪዎ ማስተላለፍ ይችላሉ', en: 'Export a client’s list (.txt / .json) to share it with a colleague' },
      { am: 'ወደ ሌላ ደንበኛ ሲቀይሩ የቀድሞው ቃላት በራሳቸው ይወጣሉ — አንድ ↩ Undo ብቻ', en: 'Changing client takes the old client’s words back out — one ↩ Undo' },
    ],
  },
};
const WHATSNEW_KEY = 'amh.whatsnew.seen';          // version whose news was shown
// "Try it" before the review exists: said inside the card for a few seconds
// (and in the log, which keeps it). Amharic first, then English.
const WN_TRY_HINT = {
  am: 'Generate ይጫኑ፣ ከዚያ ስታይል ይምረጡ',
  en: 'Press Generate, then choose a style',
};
const WN_HINT_MS = 6000;                           // read it, then the card goes

// ── Update-available notice ──────────────────────────────────────────────────
// Asks our Worker (GET /api/latest, one cached GitHub lookup for everyone) at
// most once a day and remembers the answer, so the banner survives restarts
// and offline days. ✕ snoozes it for 3 days for that version only; a newer
// release shows again at once. The button only ever opens our own website —
// an owner who updates lands on its download section, not on the new-user
// install steps (the footer's "Check for updates" forces a lookup).
const UPDATE_LATEST_KEY = 'amh.update.latest';     // {version, url}
const UPDATE_CHECKED_KEY = 'amh.update.checked';   // epoch ms of last lookup
const UPDATE_SNOOZE_KEY = 'amh.update.snooze';     // {version, until}
const UPDATE_EVERY_MS = 24 * 60 * 60 * 1000;
const UPDATE_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;
const UPDATE_SITE = 'https://amharic-caption-pro.vercel.app/';
const UPDATE_PAGE = UPDATE_SITE + 'install/#download';

function versionNewer(a, b) {           // true when version a > version b
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}
function readJson(key) { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; } }

// The one short line the banner shows: what an update brings. It comes from the
// newest entry in WHATS_NEW (see the note above the list); null when the list is
// empty, and then the banner says the version only.
function newestWhatsNewBanner() {
  let best = null;
  Object.keys(WHATS_NEW).forEach((v) => { if (wnItems(v).length && (!best || versionNewer(v, best))) best = v; });
  return best ? WHATS_NEW[best].banner : null;
}
// 1.95.54 news about the Studio's own work (CapCut, DaVinci, exports, B-roll)
// is not news inside Premiere / After Effects: a Premiere job opened on four
// CapCut lines. There the card shows only releases marked panel: true (what
// changed in this panel); the Studio app shows every release.
function wnItems(v) {
  const e = WHATS_NEW[v];
  if (!e || !Array.isArray(e.items)) return [];
  return IS_APP_MODE() || e.panel ? e.items : [];
}
function wnText(pair) {          // the panel language (Amharic by default)
  return (typeof i18nGetLang === 'function' && i18nGetLang() === 'am') ? pair.am : pair.en;
}

// ── 1.95.145 The Update button in the header ───────────────────────────────
// Owner: "some people do not update because it is hidden". Checking sat in the
// footer's "⋯", and ✕ on the banner took the only other way away for 3 days.
// This button is always there, in the Studio and in the panel: nothing new ->
// it asks the server and answers in its own place; a new version -> filled,
// one press installs it. ✕ on the banner does not hide it.
let UPD_SAY = null;             // a short answer shown for a few seconds: {text, ok}
let UPD_SAY_TIMER = 0;
function updateWaiting() {
  const latest = readJson(UPDATE_LATEST_KEY);
  return !!(latest && /^\d+\.\d+\.\d+$/.test(String(latest.version || '')) && versionNewer(latest.version, APP_VERSION));
}
function updBtnState() {
  const st = UPDATE_RUN && UPDATE_RUN.state;
  if (st === 'running') return { text: '⏳ ' + (UPDATE_RUN.pct >= 0 ? UPDATE_RUN.pct + '%' : L('Updating…')), tip: UPDATE_RUN.text, cls: '' };
  if (st === 'done') return canOpenNewVersion()
    ? { text: L('Open the new version'), tip: UPDATE_RUN.text, cls: 'new' }
    : { text: L('✓ Updated'), tip: UPDATE_RUN.text, cls: 'ok' };
  if (UPD_SAY) return { text: L(UPD_SAY.text), tip: L(UPD_SAY.text), cls: UPD_SAY.ok ? 'ok' : '' };
  if (st === 'failed') return { text: L('↻ Try again'), tip: UPDATE_RUN.text, cls: 'new' };
  if (st === 'full' || updateWaiting()) {
    const v = (readJson(UPDATE_LATEST_KEY) || {}).version;
    return { text: L('⬆ Update now'), tip: st === 'full' ? UPDATE_RUN.text : L('Version ' + v + ' is available.'), cls: 'new' };
  }
  return { text: L('↻ Update'), tip: L('↻ Check for updates') + ' · v' + APP_VERSION, cls: '' };
}
function renderUpdBtn() {
  const b = document.getElementById('updBtn');
  if (!b) return;
  const s = updBtnState();
  if (b.textContent !== s.text) b.textContent = s.text;
  b.title = s.tip || '';
  ['new', 'ok'].forEach((c) => b.classList.toggle(c, s.cls === c));
}
function updSay(text, ok, ms) {
  clearTimeout(UPD_SAY_TIMER);
  UPD_SAY = { text, ok: !!ok };
  renderUpdBtn();
  if (ms) UPD_SAY_TIMER = setTimeout(() => { UPD_SAY = null; renderUpdBtn(); }, ms);
}
async function onUpdBtn() {
  const st = UPDATE_RUN && UPDATE_RUN.state;
  if (st === 'running') return;
  if (st === 'done') { if (canOpenNewVersion()) openNewVersion(); else toast(UPDATE_RUN.text); return; }
  if (UPD_SAY && UPD_SAY.text === 'Checking…') return;
  if (st === 'full') { openDownloadPage(); return; }
  if (!updateWaiting()) {
    updSay('Checking…');
    const fresh = await checkForUpdate(true);
    if (!updateWaiting()) { updSay(fresh ? '✓ Newest version' : 'No internet', fresh, 6000); return; }
    UPD_SAY = null;
    renderUpdBtn();                       // now filled: installing is the editor's next press
    return;
  }
  // the update stops the engine: never under captions that are being made
  if (busyForUpdate()) { toast(L('Your captions are still being made. Update when they are ready.'), 'warn'); return; }
  updateNow();
}

function renderUpdateBanner() {
  renderUpdBtn();
  const banner = document.getElementById('updateBanner');
  if (!banner) return;
  const latest = readJson(UPDATE_LATEST_KEY);
  const snooze = readJson(UPDATE_SNOOZE_KEY);
  const newer = !!(latest && /^\d+\.\d+\.\d+$/.test(latest.version) &&
    versionNewer(latest.version, APP_VERSION) &&
    !(snooze && snooze.version === latest.version && Date.now() < snooze.until));
  banner.style.display = newer ? 'flex' : 'none';
  const txt = document.getElementById('updateText');
  if (txt && newer) {
    const news = newestWhatsNewBanner();
    txt.textContent = L('Version ' + latest.version + ' is available.') +
      (news ? ' ' + String(wnText(news)).replace(/^\s*⬆\s*/, '') : '');
  }
  const go = document.getElementById('updateGo');
  const now = document.getElementById('updateNow');
  const oneTap = newer && !!updateOffered(latest);
  if (UPDATE_RUN) {                      // updating, updated, or failed: say so
    banner.style.display = 'flex';
    if (txt) txt.textContent = UPDATE_RUN.text;
    const open = UPDATE_RUN.state === 'done' && canOpenNewVersion();
    if (now) now.style.display = UPDATE_RUN.state === 'failed' || open ? '' : 'none';
    if (now && open) now.textContent = L('Open the new version');
    if (now && UPDATE_RUN.state === 'failed') now.textContent = L('↻ Try again');
    if (go) go.style.display = UPDATE_RUN.state === 'failed' || UPDATE_RUN.state === 'full' ? '' : 'none';
    return;
  }
  if (now) {
    now.style.display = oneTap ? '' : 'none';
    now.textContent = L('🔄 Update now');
  }
  if (go) go.style.display = newer && !oneTap ? '' : 'none';   // nothing to open when up to date
}

// ── One-tap update (1.80) ───────────────────────────────────────────────────
// 88% of the opens in Ethiopia (7 days) ran a version older than the last
// fixes: updating meant the website, a 110 MB zip and the installer again.
// Now "Update now" fetches the release's small update package (the program's
// own files, ~15 MB, never Python / ffmpeg / the model) and amh_update.py puts
// it in place. Only a package whose SHA-256 is SIGNED by our server (the
// license key pair: the public half ships in core.js) is installed;
// amh_update.py checks the download against that SHA-256, refuses any path
// outside the program, and puts every file back if something fails. A package
// built on another Python / ffmpeg ("runtime") needs the full installer: the
// website button comes back.
let UPDATE_PUBKEY_PEM = LICENSE_TOKEN_PUBKEY_PEM;     // tests use their own key pair
const UPDATE_URL_PREFIX = 'https://github.com/kaleb21-19/amharic_caption/releases/download/';
const UPDATE_FAST_PREFIX = API_URL + '/dl/';      // 1.80.1: GitHub is ~13 KB/s from Ethiopia
let UPDATE_RUN = null;          // { state: 'running' | 'done' | 'failed' | 'full', text }
function updateOffered(latest) {
  if (!latest || !latest.update || typeof latest.update !== 'object') return false;
  // only an installed program updates itself (never a developer's runtime)
  if (!RUNTIME || RUNTIME === DEV_RUNTIME || path.resolve(RUNTIME) !== path.resolve(path.join(EXT_DIR, 'runtime'))) return false;
  return fs.existsSync(runtimePath('amh_update.py'));
}
function updatePackageFor(latest, target) {
  const u = latest && latest.update && latest.update[target];
  if (!u || typeof u !== 'object') return null;
  if (typeof u.url !== 'string' || u.url.indexOf(UPDATE_URL_PREFIX) !== 0) return null;
  if (!/^[0-9a-f]{64}$/.test(String(u.sha256)) || !/^[0-9a-f]{128}$/.test(String(u.sig))) return null;
  if (!Number.isInteger(u.size) || u.size <= 0 || u.size > 300 * 1024 * 1024) return null;
  const fast = typeof u.fast_url === 'string' && u.fast_url.indexOf(UPDATE_FAST_PREFIX) === 0 ? u.fast_url : '';
  return { version: latest.version, target, url: u.url, fast, sha256: u.sha256, size: u.size, sig: u.sig };
}
async function updateSignatureOk(u) {
  try {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle) return false;
    const key = await subtle.importKey('spki', pemToBytes(UPDATE_PUBKEY_PEM), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const msg = new TextEncoder().encode('update|' + u.version + '|' + u.target + '|' + u.sha256 + '|' + u.size);
    return await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, hexToBytes(u.sig), msg);
  } catch (e) { return false; }
}
// One run of amh_update.py: resolves with the JSON line it ends with.
function runUpdater(args, onLine, exe) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe || PYTHON, ['-E', '-s', exe ? path.join(EXT_DIR, 'runtime', 'amh_update.py') : runtimePath('amh_update.py')].concat(args), { env: AMH_ENV, windowsHide: true });
    } catch (e) { resolve({ ok: false, error: 'could not start the updater' }); return; }
    let out = '';
    let last = null;
    child.stdout.on('data', (buf) => {
      out += buf.toString('utf8');
      let nl;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (line.charAt(0) === '{') { try { last = JSON.parse(line); } catch (e) {} } else if (line && onLine) onLine(line);
      }
    });
    child.stderr.on('data', () => {});
    child.on('error', () => resolve({ ok: false, error: 'could not start the updater' }));
    child.on('close', () => {
      const rest = out.trim();
      if (!last && rest.charAt(0) === '{') { try { last = JSON.parse(rest); } catch (e) {} }
      if (!last && rest && onLine) onLine(rest);
      resolve(last || { ok: false, error: 'the updater stopped' });
    });
  });
}
function setUpdateRun(state, text, pct) {
  UPDATE_RUN = state ? { state, text, pct } : null;
  renderUpdateBanner();
}
// 1.95.144 Premiere: the new version opens in the panel itself (loadHostLayer
// puts the new timeline part in place), Premiere stays open. Only on the
// editor's press, and never over work that is not finished.
function canOpenNewVersion() { return !IS_AE && !IS_APP_MODE(); }
function openNewVersion() {
  if (busyForUpdate() || reviewOpen || INSP.busy || INSP.timer || INSP.typed != null) {
    toast(L('Finish what is open first, then press «Open the new version».'), 'warn');
    return false;
  }
  location.reload();
  return true;
}
async function updateNow() {
  if (UPDATE_RUN && UPDATE_RUN.state === 'running') return;
  if (UPDATE_RUN && UPDATE_RUN.state === 'done') { if (canOpenNewVersion()) openNewVersion(); return; }
  const latest = readJson(UPDATE_LATEST_KEY);
  if (!updateOffered(latest)) { openDownloadPage(); return; }
  setUpdateRun('running', L('Getting the update ready…'));
  track('update_start');
  let target = '';
  await runUpdater(['target'], (line) => { if (/^(win|mac)-/.test(line)) target = line; });
  const u = updatePackageFor(latest, target);
  const signed = !!u && await updateSignatureOk(u);
  if (!signed) {
    // nothing we can trust for this computer: the website, as before
    UPDATE_WHY = u ? 'sig' : (target ? 'nopkg' : 'start');
    track('update_fail');
    track(u ? 'upfail_sig' : (target ? 'upfail_nopkg' : 'upfail_start'));
    setUpdateRun('full', L('Version ' + latest.version + ' needs the full download.'));
    return;
  }
  // the engine must not hold any program file while files are replaced
  try { if (warmChild && !warmChild.killed) warmChild.kill(); } catch (e) {}
  warmChild = null; warmReady = false;
  const mbs = (n) => (n / 1048576).toFixed(1);
  const r = await runUpdater(['apply'].concat(u.fast ? ['--url', u.fast] : [], ['--url', u.url, '--sha256', u.sha256, '--size', String(u.size)],
    ['--ext', EXT_DIR, '--version', u.version]), (line) => {
    // 1.95.75: the Studio and the Adobe panel share the program folder: one updates, the other waits
    if (/^\[wait\]/.test(line)) { setUpdateRun('running', L('Another window of the program is updating — waiting for it…')); return; }
    const m = /^\[up\] (\d+) (\d+)$/.exec(line);
    if (m) setUpdateRun('running', L('Downloading the update… ' + mbs(Number(m[1])) + ' / ' + mbs(u.size) + ' MB'),
      Math.max(0, Math.min(100, Math.floor(Number(m[1]) / Math.max(1, Number(u.size)) * 100))));
  });
  if (r && r.ok) {
    track('update_ok');
    log('✓ Updated to ' + u.version + ' (' + r.changed + ' files).');
    setUpdateRun('done', IS_APP_MODE()
      ? L('✓ Updated to ' + u.version + '. Close the Studio and open it again.')
      : canOpenNewVersion() ? L('✓ Updated to ' + u.version + '.')
      : L('✓ Updated to ' + u.version + '. Close After Effects and open it again.'));
    return;
  }
  track('update_fail');
  UPDATE_WHY = failBucket(r && r.error);
  track('upfail_' + failBucket(r && r.error));
  log('Update failed: ' + ((r && r.error) || 'unknown') + ' — nothing was changed.');
  if (r && (r.error === 'runtime' || r.error === 'target')) {
    setUpdateRun('full', L('Version ' + u.version + ' needs the full download.'));
  } else {
    setUpdateRun('failed', L('The update could not finish — nothing was changed. Check the internet and try again.'));
  }
}

// `force` = the footer's "Check for updates": ignore the once-a-day memory.
// Returns true when the server answered during this call.
async function checkForUpdate(force) {
  let last = 0;
  try { last = Number(localStorage.getItem(UPDATE_CHECKED_KEY)) || 0; } catch (e) {}
  const now = Date.now();
  let fresh = false;
  if (force || !(last && now - last < UPDATE_EVERY_MS && now >= last)) {
    const data = await apiGet('/api/latest', 5000);
    if (data && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(String(data.version || ''))) {
      fresh = true;
      const url = (typeof data.url === 'string' && data.url.indexOf(UPDATE_SITE) === 0)
        ? data.url : UPDATE_PAGE;
      const update = (data.update && typeof data.update === 'object') ? data.update : undefined;
      try {
        localStorage.setItem(UPDATE_LATEST_KEY, JSON.stringify({ version: data.version, url, update }));
        localStorage.setItem(UPDATE_CHECKED_KEY, String(now));
      } catch (e) {}
    }
    // Offline / server error: nothing stored, asked again in a while (Premiere stays open for days).
    else if (!force) setTimeout(checkForUpdate, 30 * 60 * 1000);
  }
  renderUpdateBanner();
  autoUpdateSoon();
  return fresh;
}

// ── 1.94.78 automatic update ─────────────────────────────────────────────────
// 60-day data: ~25 one-tap updates started while most computers ran versions
// weeks old - few press a button. Now a version the one-tap update can install
// (signed, same runtime) installs by itself once the panel is idle (no
// captions running, nothing placed or cut), the same updateNow() as the
// button; the banner then offers to open it. ⋯ -> Automatic updates switches it off.
// 1.95.108 (14 days: 87 updates started, 71 finished, 5 said why): a version was
// marked "tried" BEFORE its download, so one lost connection or Premiere closed
// halfway ended it for good. Now it is tried again (the download continues where
// it stopped), up to AUTO_UPDATE_TRIES times; only a failure that another try
// cannot help (AUTO_UPDATE_FINAL) leaves it to the button.
const AUTO_UPDATE_KEY = 'amh.update.auto';      // {v: version, n: tries so far, stop: true = leave it to the button}
const AUTO_UPDATE_TRIES = 6;
const AUTO_UPDATE_AGAIN_MS = 10 * 60 * 1000;
const AUTO_UPDATE_FINAL = ['sig', 'nopkg', 'runtime', 'denied', 'disk'];
let UPDATE_WHY = '';                             // the last failure's bucket
function autoUpdateState(version) {
  const s = readJson(AUTO_UPDATE_KEY);           // (a plain string: an older version's mark, one try)
  if (s === version) return { v: version, n: 1 };
  return s && s.v === version ? { v: version, n: Number(s.n) || 0, stop: !!s.stop } : { v: version, n: 0 };
}
function saveAutoUpdate(s) { try { localStorage.setItem(AUTO_UPDATE_KEY, JSON.stringify(s)); } catch (e) {} }
let AUTO_UPDATE_TIMER = 0;
function autoUpdateOn() { try { return loadSettings().autoUpdate !== false; } catch (e) { return true; } }
function busyForUpdate() {
  return !!(runInProgress || runStartInProgress || reviewPlacing || (TEXTCUT && TEXTCUT.busy) || (CLEAN && CLEAN.cutting) || QFIX.busy ||
    modelChild ||                                  // the first captions need the model: never share the line with it
    (UPDATE_RUN && UPDATE_RUN.state === 'running'));
}
function autoUpdateSoon(waitMs) {
  const idle = () => autoUpdateOn() && (!UPDATE_RUN || UPDATE_RUN.state === 'failed');
  if (!idle()) return false;
  const latest = readJson(UPDATE_LATEST_KEY);
  if (!latest || !/^\d+\.\d+\.\d+$/.test(String(latest.version || '')) || !versionNewer(latest.version, APP_VERSION) || !updateOffered(latest)) return false;
  const was = autoUpdateState(latest.version);
  if (was.stop || was.n >= AUTO_UPDATE_TRIES) return false;              // the button offers it
  clearTimeout(AUTO_UPDATE_TIMER);
  AUTO_UPDATE_TIMER = setTimeout(async () => {
    AUTO_UPDATE_TIMER = 0;
    if (!idle()) return;
    if (busyForUpdate()) { autoUpdateSoon(60000); return; }              // after the job
    const st = { v: latest.version, n: autoUpdateState(latest.version).n + 1 };
    saveAutoUpdate(st);
    track('update_auto');
    log('🔄 Updating to ' + latest.version + ' by itself (⋯ → Automatic updates turns this off).');
    UPDATE_WHY = '';
    await updateNow();
    if (!UPDATE_WHY) return;
    // a wrong file starts from zero: one more time at most (data costs money)
    if (AUTO_UPDATE_FINAL.indexOf(UPDATE_WHY) >= 0 || (UPDATE_WHY === 'checksum' && st.n >= 2)) saveAutoUpdate(Object.assign(st, { stop: true }));
    else autoUpdateSoon(AUTO_UPDATE_AGAIN_MS);                           // the connection: it continues later
  }, waitMs === undefined ? 20000 : waitMs);
  return true;
}
function syncAutoUpdateItem() {
  const el = document.getElementById('autoUpdateToggle');
  if (el) el.textContent = '🔄 ' + L(autoUpdateOn() ? 'Automatic updates: on' : 'Automatic updates: off');
}

// "Check for updates" in the footer (it is otherwise at most once a day by
// itself): answer straight away, in the place the user pressed. The label goes
// back to normal after a few seconds.
async function onUpdateCheck() {
  const el = document.getElementById('updateCheck');
  const label = L('↻ Check for updates');
  const say = (msg) => { if (el) el.textContent = L(msg); };
  say('Checking…');
  const fresh = await checkForUpdate(true);
  const latest = readJson(UPDATE_LATEST_KEY);
  if (!fresh) say('Could not check — no internet.');
  else if (latest && versionNewer(latest.version, APP_VERSION)) say('Version ' + latest.version + ' is available.');
  else say('You are up to date (v' + APP_VERSION + ').');
  setTimeout(() => { if (el) el.textContent = label; }, 8000);
}

// Where "Download" goes: the website's download section (#download on the
// install page), never the new-user install steps. A url from the Worker wins
// when it is ours; an answer stored by an older panel ("…/install/") goes to
// the downloads as well.
function updateUrl() {
  const latest = readJson(UPDATE_LATEST_KEY);
  const raw = (latest && typeof latest.url === 'string' && latest.url.indexOf(UPDATE_SITE) === 0)
    ? latest.url : UPDATE_PAGE;
  if (raw.indexOf('#') >= 0) return raw;
  const base = raw.replace(/\/+$/, '');
  if (base === UPDATE_SITE.replace(/\/+$/, '')) return UPDATE_PAGE;   // the site root
  return /\/install$/.test(base) ? base + '/#download' : raw;
}
function openDownloadPage() {
  const url = updateUrl();
  try { window.__adobe_cep__ && window.cep.util.openURLInDefaultBrowser(url); }
  catch (err) { window.open(url, '_blank'); }
}

// Footer "⋯" (1.30): Check for updates · About · Terms, shown only while
// used. About / Terms close it; Check for updates keeps it open so its answer
// is seen. A click anywhere else closes it.
function initFootMenu() {
  const box = document.getElementById('footMore');
  const btn = document.getElementById('footMoreBtn');
  if (!box || !btn) return;
  const setOpen = (on) => {
    box.classList.toggle('open', on);
    btn.setAttribute('aria-expanded', on ? 'true' : 'false');
  };
  btn.addEventListener('click', (e) => { e.preventDefault(); setOpen(!box.classList.contains('open')); });
  ['credits', 'legalLink'].forEach((id) => {
    const a = document.getElementById(id);
    if (a) a.addEventListener('click', () => setOpen(false));
  });
  document.addEventListener('click', (e) => {
    if (box.classList.contains('open') && !(box.contains && box.contains(e.target))) setOpen(false);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
}

function initUpdateBanner() {
  const go = document.getElementById('updateGo');
  const later = document.getElementById('updateLater');
  const check = document.getElementById('updateCheck');
  if (go) go.addEventListener('click', (e) => { e.preventDefault(); openDownloadPage(); });
  const now = document.getElementById('updateNow');
  if (now) now.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); updateNow(); });
  if (check) check.addEventListener('click', (e) => { e.preventDefault(); onUpdateCheck(); });
  const upd = document.getElementById('updBtn');
  if (upd) upd.addEventListener('click', () => { onUpdBtn(); });
  const auto = document.getElementById('autoUpdateToggle');
  if (auto) {
    syncAutoUpdateItem();
    auto.addEventListener('click', (e) => {
      if (e && e.preventDefault) e.preventDefault();
      saveSettings({ autoUpdate: !autoUpdateOn() });
      syncAutoUpdateItem();
      if (autoUpdateOn()) autoUpdateSoon(); else { clearTimeout(AUTO_UPDATE_TIMER); AUTO_UPDATE_TIMER = 0; }
    });
  }
  initFootMenu();
  const recent = document.getElementById('recentLink');
  if (recent) {
    if (IS_APP_MODE()) recent.style.display = 'none';    // Premiere / After Effects only
    else recent.addEventListener('click', (e) => { e.preventDefault(); toggleRecent(); });
  }
  const recentClose = document.getElementById('recentClose');
  if (recentClose) recentClose.addEventListener('click', (e) => { e.preventDefault(); hideRecent(); });
  if (later) later.addEventListener('click', () => {
    const latest = readJson(UPDATE_LATEST_KEY);
    if (latest) {
      try {
        localStorage.setItem(UPDATE_SNOOZE_KEY,
          JSON.stringify({ version: latest.version, until: Date.now() + UPDATE_SNOOZE_MS }));
      } catch (e) {}
    }
    renderUpdateBanner();
  });
  if (typeof i18nOnChange === 'function') i18nOnChange(renderUpdateBanner);
  renderUpdateBanner();                 // last known answer, even offline
  setTimeout(checkForUpdate, 1500);
}

// ── What's new card ─────────────────────────────────────────────────────────
// Shown once, on the first open after a version change (see WHATS_NEW above).
// A first install never sees it: onboarding is the first-run story, so that
// path just remembers the version silently. ✕ and "Try it" both hide it for
// this version — "the card hides after use".
function seenWhatsNew() {
  try { return localStorage.getItem(WHATSNEW_KEY) || ''; } catch (e) { return ''; }
}
function markWhatsNewSeen(version) {
  try { localStorage.setItem(WHATSNEW_KEY, String(version)); } catch (e) {}
}
function renderWhatsNew() {
  const card = document.getElementById('whatsNew');
  if (!card) return;
  const nv = newsVersion();
  const entry = nv ? WHATS_NEW[nv] : null;
  const seen = seenWhatsNew();
  const show = !!entry && !needsOnboarding() && (!seen || versionNewer(nv, seen));
  card.style.display = show ? 'block' : 'none';
  if (!show) return;
  // Fresh card: no leftover hint, "Try it" pressable again (a language change
  // re-renders this while the card is up).
  const hint = document.getElementById('wnHint');
  if (hint) { hint.textContent = ''; hint.style.display = 'none'; }
  const tryBtn = document.getElementById('wnTry');
  if (tryBtn) tryBtn.style.display = '';
  const title = document.getElementById('wnTitle');
  if (title) title.textContent = L("What's new in " + APP_VERSION);
  const list = document.getElementById('wnList');
  if (list) {
    list.textContent = '';
    wnItems(nv).forEach((item) => {
      const li = document.createElement('li');
      li.textContent = wnText(item);
      list.appendChild(li);
    });
  }
}
// The newest news this panel has (a fix release needs no entry of its own, and
// someone who skipped versions still sees the last news once) (1.16.7).
function newsVersion() {
  let best = '';
  Object.keys(WHATS_NEW).forEach((v) => {
    if (!versionNewer(v, APP_VERSION) && wnItems(v).length && (!best || versionNewer(v, best))) best = v;
  });
  return best;
}
function hideWhatsNew() {
  markWhatsNewSeen(APP_VERSION);
  const card = document.getElementById('whatsNew');
  if (card) card.style.display = 'none';
}
// "Try it": the new styles, fonts and animations live in the review's style
// strip. With the review open, go there and let the card go at once. Before
// that, the card itself says what to do first (hint + log), then hides.
function whatsNewTry() {
  const strip = document.getElementById('styleStrip');
  const review = document.getElementById('review');
  const reviewOpen = !!(review && review.classList.contains('show'));
  if (reviewOpen && strip && strip.style.display !== 'none') {
    hideWhatsNew();
    try { strip.scrollIntoView({ block: 'center' }); } catch (e) { strip.scrollIntoView(); }
    log('Pick a style — the preview updates as you tap one.');
    return;
  }
  const hint = document.getElementById('wnHint');
  if (!hint) { hideWhatsNew(); return; }        // nowhere to say it: just close
  hint.textContent = wnText(WN_TRY_HINT);
  hint.style.display = 'block';
  const tryBtn = document.getElementById('wnTry');
  if (tryBtn) tryBtn.style.display = 'none';    // one press is enough
  const opts = document.getElementById('capSeg');
  if (opts) { try { opts.scrollIntoView({ block: 'center' }); } catch (e) {} }
  log('Styles, fonts and animations appear in the review after you press');
  log('Generate. Choose a style there, then press Customize.');
  setTimeout(hideWhatsNew, WN_HINT_MS);
}
function initWhatsNew() {
  const card = document.getElementById('whatsNew');
  if (!card) return;
  const close = document.getElementById('wnClose');
  const tryBtn = document.getElementById('wnTry');
  if (close) close.addEventListener('click', hideWhatsNew);
  if (tryBtn) tryBtn.addEventListener('click', whatsNewTry);
  if (typeof i18nOnChange === 'function') i18nOnChange(renderWhatsNew);
  if (needsOnboarding()) markWhatsNewSeen(APP_VERSION);   // first install: never "new"
  renderWhatsNew();
}

// Dark only (1.10.18): no light theme, whatever the host's brightness.
document.documentElement.setAttribute('data-theme', 'dark');

// ── Editing shortcuts stay in the panel ──────────────────────────────────────
// Unless a CEP panel registers interest, the host app takes Ctrl/Cmd + C, V,
// X, A, Z, Y even while the panel's text box has focus. In After Effects,
// copying a caption word or the Machine ID ran AE's own Copy and showed "After
// Effects must have keyframes selected in order to export them as text"; in
// Premiere, Ctrl+Z in the review box could undo the timeline instead.
// Key codes are the OS virtual-key codes (Windows VK_*, macOS kVK_ANSI_*).
const SHORTCUT_MOD = (typeof process !== 'undefined' && process.platform === 'darwin') ? '⌘' : 'Ctrl+';
const PANEL_SHORTCUT_KEYS = (() => {
  const mac = (typeof process !== 'undefined' && process.platform === 'darwin');
  const codes = mac ? { a: 0, z: 6, x: 7, c: 8, v: 9, y: 16, b: 11, d: 2, down: 125, up: 126 }
                    : { a: 65, c: 67, v: 86, x: 88, y: 89, z: 90, b: 66, d: 68, down: 40, up: 38 };
  const mod = mac ? 'metaKey' : 'ctrlKey';
  const list = [];
  Object.keys(codes).forEach((k) => {
    list.push({ keyCode: codes[k], [mod]: true });
    // Shift only for the editing keys (redo = Shift+Z); B / D / arrows (1.16.25:
    // ★, ✂, next/previous caption) leave Shift+ to Premiere
    if (k.length === 1 && 'acvxyz'.indexOf(k) >= 0) list.push({ keyCode: codes[k], [mod]: true, shiftKey: true });
  });
  // Amharic typing on / off (1.26.0): Ctrl+Space, on a Mac ⌘⇧Space (⌃Space and ⌘Space belong to macOS)
  list.push(mac ? { keyCode: 49, metaKey: true, shiftKey: true } : { keyCode: 32, ctrlKey: true });
  return list;
})();
try {
  if (window.__adobe_cep__ && window.__adobe_cep__.registerKeyEventsInterest) {
    window.__adobe_cep__.registerKeyEventsInterest(JSON.stringify(PANEL_SHORTCUT_KEYS));
  }
} catch (e) {}

// ── Amharic typing with Latin letters (1.26.0) ──────────────────────────────
// In the fields marked data-amh-type (caption text, fixes, Studio titles…)
// Latin keys write Amharic as you type (selam → ሰላም; core.js amhType). A
// small አ badge on the field shows it is on: click it — or Ctrl+Space (Mac
// ⌘⇧Space) — to type English. Real Amharic keyboards are not touched (their
// keys are not Latin letters). Typing goes through insertText, so Ctrl+Z
// still undoes it.
const AMH_TYPE_MAC = (typeof process !== 'undefined' && process.platform === 'darwin');
const AMH_TYPE_KEY = AMH_TYPE_MAC ? '⌘⇧Space' : 'Ctrl+Space';
let AMH_TYPE_ON = true;
try { AMH_TYPE_ON = localStorage.getItem('amh.type') !== '0'; } catch (e) {}
const amhTypeRun = { el: null, end: -1, n: 0 };
let amhTypeBadge = null;
let amhTypeBadgeFor = null;
const AMH_TYPE_TIPS = 'selam → ሰላም · biet → ቤት · tEwodros → ቴዎድሮስ · shi → ሺ · nya → ኛ · gwada → ጓዳ\n' +
  'T → ጥ · C → ጭ · P → ጵ · S → ጽ · H → ሕ · ^s → ሥ · ^h → ኅ · ^S → ፅ · `a → ዓ\n' +
  ':: → ።   ,, → ፣   ;; → ፤   :- → ፦';
function amhTypeField(el) { return !!el && !!el.matches && el.matches('textarea[data-amh-type], input[data-amh-type]'); }
function amhTypeSet(on) {
  AMH_TYPE_ON = !!on;
  try { localStorage.setItem('amh.type', AMH_TYPE_ON ? '1' : '0'); } catch (e) {}
  amhTypeRun.el = null;
  amhTypeBadgeShow(document.activeElement);
}
function amhTypeBadgeShow(el) {
  amhTypeBadgeFor = amhTypeField(el) ? el : null;
  if (!amhTypeField(el)) { if (amhTypeBadge) amhTypeBadge.style.display = 'none'; return; }
  if (!amhTypeBadge) {
    amhTypeBadge = document.createElement('button');
    amhTypeBadge.type = 'button';
    amhTypeBadge.className = 'amh-type-badge';
    amhTypeBadge.tabIndex = -1;
    // mousedown, not click: the caret stays in the field
    amhTypeBadge.addEventListener('mousedown', (e) => { e.preventDefault(); amhTypeSet(!AMH_TYPE_ON); });
    document.body.appendChild(amhTypeBadge);
  }
  amhTypeBadge.textContent = AMH_TYPE_ON ? 'አ' : 'A';
  amhTypeBadge.classList.toggle('off', !AMH_TYPE_ON);
  amhTypeBadge.title = (AMH_TYPE_ON
    ? L('Amharic typing: Latin letters write Amharic (selam → ሰላም).') + ' ' + L('For English:') + ' ' + AMH_TYPE_KEY
    : L('English typing.') + ' ' + L('For Amharic:') + ' ' + AMH_TYPE_KEY) + '\n\n' + AMH_TYPE_TIPS;
  const r = el.getBoundingClientRect();
  if (!r.width) { amhTypeBadge.style.display = 'none'; return; }
  amhTypeBadge.style.display = '';
  amhTypeBadge.style.left = Math.round(r.right - 21) + 'px';
  amhTypeBadge.style.top = Math.round(r.top + 3) + 'px';
}
document.addEventListener('focusin', (e) => amhTypeBadgeShow(e.target));
// focus events can be missed (a window without focus): a click or key in the field shows it too
document.addEventListener('mouseup', (e) => { if (amhTypeField(e.target) && amhTypeBadgeFor !== e.target) amhTypeBadgeShow(e.target); });
document.addEventListener('focusout', () => setTimeout(() => amhTypeBadgeShow(document.activeElement), 0));
window.addEventListener('scroll', () => { if (amhTypeBadge && amhTypeBadge.style.display !== 'none') amhTypeBadgeShow(document.activeElement); }, true);
window.addEventListener('resize', () => amhTypeBadgeShow(document.activeElement));
document.addEventListener('keydown', (e) => {
  const el = e.target;
  if (!amhTypeField(el)) return;
  if (amhTypeBadgeFor !== el) amhTypeBadgeShow(el);
  const toggle = AMH_TYPE_MAC ? (e.metaKey && e.shiftKey && e.code === 'Space') : (e.ctrlKey && !e.shiftKey && e.code === 'Space');
  if (toggle) { e.preventDefault(); amhTypeSet(!AMH_TYPE_ON); return; }
  if (!AMH_TYPE_ON || e.ctrlKey || e.metaKey || e.altKey || e.isComposing || !e.key || e.key.length !== 1) return;
  const a = el.selectionStart, b = el.selectionEnd;
  if (a == null) return;
  const chained = (amhTypeRun.el === el && amhTypeRun.end === a && a === b) ? amhTypeRun.n : 0;
  const r = amhType(el.value.slice(0, a), e.key, chained);
  if (!r) { amhTypeRun.el = null; return; }
  e.preventDefault();
  const del = Math.min(r.del, a);
  el.setSelectionRange(a - del, b);
  let ok = false;
  try { ok = document.execCommand('insertText', false, r.ins); } catch (x) { ok = false; }
  if (!ok || el.value.slice(el.selectionStart - r.ins.length, el.selectionStart) !== r.ins) {
    el.setRangeText(r.ins, a - del, b, 'end');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  amhTypeRun.el = el; amhTypeRun.end = el.selectionStart;
  amhTypeRun.n = Math.min(3, Math.max(0, chained - del) + r.ins.length);
}, true);

// ── Amharic font detection: which installed font renders አማርኛ well? ───────
// The caption track in Premiere uses the operating system's default for the
// Ethiopic script; we surface the best available font so users know what they
// will see (and can install Abyssinica SIL for the nicest result).
const AMH_CANDIDATE_FONTS = [
  'Abyssinica SIL',        // best glyphs, most popular Ethiopic-capable font
  'Noto Sans Ethiopic',
  'Noto Serif Ethiopic',
  'Kefa',
  'Ebrima',
  'Nyala',
  'Visual Geez Unicode',
];

// Authoritative detection: force each candidate font through FontFaceSet.load()
// and accept the first one that actually produced a matching face. Falls back
// to a canvas width probe when the FontFaceSet API is missing or lies.
function detectAmharicFont() {
  return new Promise((resolve) => {
    const probe = '\u1200\u1228';
    // The filesystem scan is authoritative. When it has already answered, the
    // weaker browser probe must not clobber it (the probe cannot be trusted in
    // the embedded Chromium). When fs is unavailable it stays null and the
    // browser result stands as the best available answer.
    const finish = (info) => {
      if (AMH_FONT_FS) { resolve(info); return; }
      applyFontInfo(info);
      resolve(info);
    };

    const tryCanvas = () => {
      try {
        const c = document.createElement('canvas');
        const ctx = c.getContext('2d');
        ctx.font = '24px "monospace"';
        const narrow = ctx.measureText(probe).width;
        for (const name of AMH_CANDIDATE_FONTS) {
          ctx.font = '24px "' + name + '", "monospace"';
          // If the named font exists it wins the CSS font stack; if it is
          // missing, monospace renders the probe (typically tofu, and wider).
          if (Math.abs(ctx.measureText(probe).width - narrow) > 0.5) {
            return finish({ ok: true, font: name, support: true });
          }
        }
        return finish({ ok: false, font: null, support: true });
      } catch (e) {
        return finish({ ok: true, font: null, support: false });
      }
    };

    if (typeof document === 'undefined' || !document.fonts ||
        typeof document.fonts.load !== 'function') {
      return tryCanvas();
    }

    const fontToLoad = AMH_CANDIDATE_FONTS.slice();
    const tryNext = () => {
      const name = fontToLoad.shift();
      if (!name) return tryCanvas(); // none loaded → canvas probe
      let faces;
      try {
        faces = document.fonts.load('16px "' + name + '"', probe);
      } catch (e) { return tryNext(); }
      if (!faces || typeof faces.then !== 'function') return tryNext();
      faces.then((list) => {
        const ok = Array.isArray(list) && list.some((f) => f && f.family === name);
        if (ok) return finish({ ok: true, font: name, support: true });
        return tryNext();
      }).catch(() => tryNext());
    };
    tryNext();
  });
}

let AMH_FONT = { ok: true, font: null, support: false };
let AMH_FONT_FS = null; // set once the filesystem-backed scan (below) has run
function applyFontInfo(info) {
  AMH_FONT = info;
  renderFontPill(info);
  renderHealthList();
}
// Kick off the browser-based detection (fast, but not authoritative inside the
// embedded Chromium). It is overridden by the filesystem scan once fs is live.
detectAmharicFont();

function renderFontPill(info) {
  const pill = document.getElementById('fontPill');
  const txt = document.getElementById('fontText');
  if (!pill || !txt) return;
  // Nothing to say when the Amharic font is fine: the pill only appears when
  // the customer has something to fix (keeps the header uncluttered).
  pill.style.display = (info.support && info.ok && info.font) ? 'none' : '';
  if (!info.support) {
    pill.className = 'warn';
    txt.textContent = L('font: unknown');
    pill.title = L('Could not detect installed fonts on this system.');
    return;
  }
  if (info.ok && info.font) {
    pill.className = 'ok';
    txt.textContent = info.font;
    pill.title = L('Captions will render in ' + info.font + '.' +
      ' For the clearest Amharic, install "Abyssinica SIL" for free.');
  } else {
    pill.className = 'warn';
    txt.textContent = L('font: install');
    pill.title = L('No Ethiopic-capable font detected. Install "Abyssinica SIL" ' +
      '(free) so captions render correctly in Premiere.');
  }
}
// Drop-in guard: renders 'font: …' placeholder until async detection resolves.
if (document.getElementById('fontPill')) renderFontPill(AMH_FONT);

// ── First-run onboarding ────────────────────────────────────────────────────
const ONBOARD_KEY = 'amh.onboarded';
function needsOnboarding() {
  try { return !localStorage.getItem(ONBOARD_KEY); } catch (e) { return false; }
}
function showOnboarding() {
  const ob = document.getElementById('onboard');
  if (!ob) return;
  ob.classList.add('show');
}
function hideOnboarding() {
  const ob = document.getElementById('onboard');
  if (ob) ob.classList.remove('show');
  try { localStorage.setItem(ONBOARD_KEY, '1'); } catch (e) {}
}

// Health checks (also reused by diagnostics later).
function healthChecks() {
  let runtime = false, python = false, ffmpeg = false, model = false;
  try {
    const features = !!RUNTIME && (isDegradedRuntime(RUNTIME) || ['amh_lm.py', 'amh_lm.json.gz', 'amh_vad.py', 'silero_vad.onnx']
      .every((f) => fs.existsSync(path.join(RUNTIME, f))));
    runtime = !!RUNTIME && fs.existsSync(PYTHON) && fs.existsSync(FFMPEG) && fs.existsSync(MODEL_DIR) && features;
    python = !!RUNTIME && fs.existsSync(PYTHON);
    ffmpeg = !!RUNTIME && fs.existsSync(FFMPEG);
    model = !!RUNTIME && !MODEL_MISSING && (
      fs.existsSync(path.join(MODEL_DIR, 'model_meta.json')) ||
      fs.existsSync(path.join(MODEL_DIR, 'config.json'))
    );
  } catch (e) {}
  return { runtime, python, ffmpeg, model, font: AMH_FONT.ok };
}

function renderHealthList() {
  const h = healthChecks();
  const map = {
    runtime: ['Transcription engine', h.runtime],
    model:   ['Amharic model',        h.model],
    ffmpeg:  ['Audio extractor',      h.ffmpeg],
    python:  ['Python runtime',       h.python],
    font:    ['Amharic font',         AMH_FONT.ok],
  };
  document.querySelectorAll('#healthList .row-check').forEach((row) => {
    const key = row.getAttribute('data-check');
    const state = row.querySelector('.state');
    const [label, good] = map[key] || [key, false];
    row.querySelector('span:first-child').textContent = L(label);
    row.classList.toggle('ok', good);
    row.classList.toggle('bad', !good);
    state.textContent = L(good ? 'OK' : 'Missing');
    row.style.display = good ? 'none' : '';
  });
  // All fine: say nothing. Something missing: show only those rows.
  const allGood = Object.keys(map).every((k) => map[k][1]);
  const list = document.getElementById('healthList');
  const title = document.getElementById('healthTitle');
  if (list) list.style.display = allGood ? 'none' : '';
  if (title) title.style.display = allGood ? 'none' : '';
}

function initOnboarding() {
  const btn = document.getElementById('onboardStart');
  if (btn) btn.addEventListener('click', hideOnboarding);

  // Health checks depend on RUNTIME etc. which are resolved later in the file;
  // so render when the environment is ready (after setup()) via a resechedule.
  // We simply re-render on every open and after setup is wired.
  renderHealthList();

  if (needsOnboarding() && typeof RUNTIME !== 'undefined') {
    // Small delay so RUNTIME/PYTHON/FFMPEG (declared further down) are defined.
    setTimeout(() => { showOnboarding(); renderHealthList(); }, 60);
  }
}

// Support link: open Telegram DM to the seller, pre-filling the machine ID.
function initSupport() {
  const a = document.getElementById('supportLink');
  if (a) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const msg = encodeURIComponent('ሰላም! በአማርኛ ካፕሽን ፕሮ ላይ እገዛ እፈልጋለሁ።\nMachine ID: ' + MACHINE_ID);
      const url = 'https://t.me/AmharicCaptionPro?text=' + msg;
      try { window.__adobe_cep__ && window.cep.util.openURLInDefaultBrowser(url); }
      catch (err) { window.open(url, '_blank'); }
    });
  }
}

// 1.94.96: the code box opens on "I have an activation code" (or by itself
// when a code is already typed in it)
(function initLicenseKeyOpen() {
  if (typeof document === 'undefined' || !document.getElementById) return;
  const f = document.getElementById('licenseKeyField');
  const b = document.getElementById('licenseKeyOpen');
  const inp = document.getElementById('licenseInput');
  if (!f || !b) return;
  if (inp && String(inp.value || '').trim() && f.classList) f.classList.remove('lk-folded');
  b.addEventListener('click', (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (f.classList) f.classList.remove('lk-folded');
    try { if (inp) inp.focus(); } catch (err) {}
  });
})();
// ── simple buying: Buy → pay in Telegram → this panel activates itself ──────
// The Buy button opens the bot with a /start link carrying this Machine ID and
// a random secret (nonce) kept here. Telegram keeps a /start link through the
// START tap — the old pre-typed message was dropped for first-time users, who
// then had to copy a 16-character id by hand. After the payment is approved
// the panel asks /api/license with that secret and activates by itself.
const PENDING_BUY_KEY = 'amh.pendingBuy';
const PENDING_BUY_DAYS = 14;
const BUY_POLL_MS = 30000;
let BUY_POLL = null;

function getPendingBuy() {
  try {
    const p = JSON.parse(localStorage.getItem(PENDING_BUY_KEY) || 'null');
    if (p && /^[A-Za-z0-9]{12,32}$/.test(String(p.nonce)) && p.mid === MACHINE_ID &&
        Date.now() - Number(p.at || 0) < PENDING_BUY_DAYS * 86400000) return p;
  } catch (e) { /* unreadable: treat as none */ }
  return null;
}
function setPendingBuy(p) {
  try {
    if (p) localStorage.setItem(PENDING_BUY_KEY, JSON.stringify(p));
    else localStorage.removeItem(PENDING_BUY_KEY);
  } catch (e) { /* storage blocked: the key still arrives in Telegram */ }
}
function newBuyNonce() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (x) => abc[x % abc.length]).join('');
}
function showBuyPending(text, color) {
  const rn = document.getElementById('renewNote');      // 1.94.44: the renew box says it too
  if (rn) { rn.style.display = text ? '' : 'none'; rn.textContent = text ? L(text) : ''; rn.style.color = color || ''; }
  const el = document.getElementById('buyPending');
  if (!el) return;
  el.style.display = text ? '' : 'none';
  el.textContent = text ? L(text) : '';
  el.style.color = color || '';
}
function stopBuyPoll() {
  if (BUY_POLL) { clearInterval(BUY_POLL); BUY_POLL = null; }
}
async function checkPendingBuy() {
  const p = getPendingBuy();
  if (LICENSED && !(p && p.renew)) { setPendingBuy(null); stopBuyPoll(); showBuyPending(''); return; }
  if (!p) { stopBuyPoll(); showBuyPending(''); return; }
  const r = await apiPost('/api/license', { mid: MACHINE_ID, nonce: p.nonce });
  if (!r) return;   // offline or busy: the next tick tries again
  if (r.status === 'approved' && r.key) {
    stopBuyPoll();
    showBuyPending('✓ Payment confirmed — activating…', 'var(--ok)');
    const input = document.getElementById('licenseInput');
    const had = getLicense();
    if (LICENSED && had && canonicalPanelKey(had.key) === canonicalPanelKey(r.key)) {
      setPendingBuy(null); showBuyPending(''); return;    // already this key (picked up by the daily check)
    }
    if (input) input.value = r.key;
    const kf = document.getElementById('licenseKeyField');   // 1.94.96: show the code if activation needs a hand
    if (kf && kf.classList) kf.classList.remove('lk-folded');
    await activateLicense();
    const now = getLicense();
    if (LICENSED && now && canonicalPanelKey(now.key) === canonicalPanelKey(r.key)) { setPendingBuy(null); showBuyPending(''); }
    return;
  }
  if (r.status === 'pending') {
    showBuyPending('⏳ Payment received — waiting for confirmation. The program activates itself.', 'var(--text-secondary)');
  } else if (r.status === 'rejected') {
    hideBuyQr();
    showBuyPending('⚠️ The payment could not be confirmed — see the bot’s message in Telegram.', 'var(--err)');
  } else if (r.status === 'revoked') {
    showBuyPending('License revoked — contact @AmharicCaptionPro on Telegram', 'var(--err)');
  } else {
    showBuyPending('After paying, send the screenshot to the bot in Telegram — the program then activates itself.', 'var(--text-secondary)');
  }
}
// The bot link of a purchase: it carries this computer and the purchase's
// secret, so the computer activates itself once the payment is confirmed —
// whichever device opens it.
function buyUrl(p) { return 'https://t.me/AmharicCaptionsBot?start=m_' + MACHINE_ID + '_' + p.nonce; }
function openUrl(url) {
  try { if (window.__adobe_cep__) { window.cep.util.openURLInDefaultBrowser(url); return; } } catch (err) {}
  try { window.open(url, '_blank'); } catch (err) {}
}
// The QR code (qrcode.js, MIT): error correction M, auto size, black on white
// with the 4-module quiet zone phones need. No QR library -> straight to
// Telegram on this computer, as before.
function buyQrSvg(url) {
  if (typeof qrcode !== 'function') return '';
  const q = qrcode(0, 'M');
  q.addData(url);
  q.make();
  return q.createSvgTag({ cellSize: 4, margin: 16, scalable: true, alt: 'QR' });
}
// 1.94.49 dialogs (WCAG 2.4.3): focus goes into the dialog, Tab stays inside,
// Escape closes it, and focus comes back to what opened it.
const DLG = [];
function dlgFocusables(card) {
  // in page order (the browser's own Tab order): a walk through the dialog
  const out = [];
  const walk = (n) => {
    const kids = n && n.children ? Array.from(n.children) : [];
    kids.forEach((e) => {
      const tag = String(e.tagName || '').toUpperCase();
      if ((tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'A') &&
          !e.disabled && !(e.getClientRects && !e.getClientRects().length)) out.push(e);
      walk(e);
    });
  };
  walk(card);
  return out;
}
function dlgOpen(card, close) {
  if (!card || DLG.some((d) => d.card === card)) return;
  DLG.push({ card, close, back: document.activeElement || null });
  const f = dlgFocusables(card);
  const first = f[0];
  if (first && typeof first.focus === 'function') { try { first.focus(); } catch (e) {} }
}
function dlgClose(card) {
  const i = DLG.findIndex((d) => d.card === card);
  if (i < 0) return;
  const d = DLG.splice(i, 1)[0];
  const back = d.back;
  // nothing to go back to: the focus must not stay on a hidden button
  const act = document.activeElement;
  if (act && card.contains && card.contains(act) && typeof act.blur === 'function') { try { act.blur(); } catch (e) {} }
  if (back && typeof back.focus === 'function' && (!document.body || !document.body.contains || document.body.contains(back) || back.isConnected)) {
    try { back.focus(); } catch (e) {}
  }
}
if (typeof document !== 'undefined' && document.addEventListener) {
  // capture: the dialog answers before the review's own Escape / shortcuts
  document.addEventListener('keydown', (e) => {
    const d = DLG[DLG.length - 1];
    if (!d) return;
    if (e.key === 'Escape') {
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      d.close();
      return;
    }
    if (e.key !== 'Tab') return;
    const f = dlgFocusables(d.card);
    if (!f.length) return;
    const at = f.indexOf(document.activeElement);
    let next = -1;
    if (at < 0) next = e.shiftKey ? f.length - 1 : 0;
    else if (e.shiftKey && at === 0) next = f.length - 1;
    else if (!e.shiftKey && at === f.length - 1) next = 0;
    if (next >= 0) {
      if (e.preventDefault) e.preventDefault();
      try { f[next].focus(); } catch (x) {}
    }
  }, true);
}
function showBuyQr(url) {
  const card = document.getElementById('buyQrCard');
  const box = document.getElementById('buyQr');
  const svg = buyQrSvg(url);
  if (!card || !box || !svg) { openUrl(url); return; }
  box.innerHTML = svg;
  box.dataset.url = url;
  card.classList.add('show');
  dlgOpen(card, hideBuyQr);
}
function hideBuyQr() {
  const card = document.getElementById('buyQrCard');
  if (card) { card.classList.remove('show'); dlgClose(card); }
}
// Buy (no license) and Renew (a timed license about to end or ended): the same
// bot link with this computer and a secret; the bot shows the plans (the year
// with what was paid for months deducted), and this panel picks up the new key itself.
function startPurchase(renew) {
  track(renew ? 'renew_click' : 'buy_click');
  // Reuse the secret of an unfinished purchase so a second tap never
  // orphans the order that is already waiting.
  let p = getPendingBuy();
  if (!p) p = { nonce: newBuyNonce(), mid: MACHINE_ID };
  p.at = Date.now();
  if (renew) p.renew = true;
  setPendingBuy(p);
  // 1.41: buy on the PHONE — the bank app, the screenshot and Telegram
  // are all there; this computer still unlocks itself (the same link).
  showBuyQr(buyUrl(p) + '_q');    // 1.94.3: the phone's link is marked (the bot counts it apart)
  openUrl(buyUrl(p));          // 1.82: Telegram on this computer at once
  startBuyPoll();
}
function startBuyPoll() {
  if (!BUY_POLL) BUY_POLL = setInterval(checkPendingBuy, BUY_POLL_MS);
  checkPendingBuy();
}


// ── 🔎 Footage search (1.75) ────────────────────────────────────────────────
// The panel listens ONCE to every video / audio file of the project (and the
// folders the editor adds) - in the background, a minute of sound at a time,
// only while nothing else is being transcribed - and keeps every word with
// its time in Documents/AmharicCaptions/.index (nothing leaves the computer).
// Then the editor types a word or a sentence: every place it was said, ▶ to
// hear it, ➕ to put that moment on the timeline. With a license only (it
// listens to hours of sound).
const sEl = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const IDX_CHUNK = 60;                        // seconds of sound per piece
const IDX_EXT = /\.(mp4|mov|m4v|mkv|avi|mxf|mts|m2ts|webm|wmv|mpg|mpeg|mp3|wav|m4a|aac|flac|ogg|wma)$/i;
const IDX_AUDIO = /\.(mp3|wav|m4a|aac|flac|ogg|wma)$/i;
const IDX = { files: {}, queue: [], busy: false, paused: false, loaded: false, msg: '' };
const idxDir = () => path.join(USER_CAPTIONS_DIR, '.index');
const idxKey = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
const idxFile = (p) => path.join(idxDir(), crypto.createHash('sha1').update(idxKey(p)).digest('hex').slice(0, 16) + '.json');
function idxLoad() {
  if (IDX.loaded) return;
  IDX.loaded = true;
  let names = [];
  try { names = fs.readdirSync(idxDir()).filter((n) => /\.json$/.test(n)); } catch (e) { return; }
  names.forEach((n) => {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(idxDir(), n), 'utf8'));
      if (rec && rec.path) IDX.files[idxKey(rec.path)] = rec;
    } catch (e) {}
  });
}
function idxSave(rec) {
  try {
    if (!fs.existsSync(idxDir())) fs.mkdirSync(idxDir(), { recursive: true });
    const f = idxFile(rec.path);
    const t = f + '.tmp';
    fs.writeFileSync(t, JSON.stringify(rec), { encoding: 'utf8' });
    fs.renameSync(t, f);
  } catch (e) {}
}
// a file changed since it was listened to (or never was): from the start
function idxRecord(p, name) {
  let st = null;
  try { st = fs.statSync(p); } catch (e) { return null; }
  const k = idxKey(p);
  let rec = IDX.files[k];
  if (!rec || rec.size !== st.size || Math.floor(rec.mtime) !== Math.floor(st.mtimeMs)) {
    rec = { v: 1, path: p, name: name || path.basename(p), size: st.size, mtime: Math.floor(st.mtimeMs), dur: 0, done: 0, words: [] };
    IDX.files[k] = rec;
  }
  return rec;
}
const idxComplete = (rec) => !!rec && (rec.err || (rec.dur > 0 && rec.done >= rec.dur - 0.05));
function idxDuration(p) {
  return new Promise((resolve) => {
    execFile(FFMPEG, ['-hide_banner', '-i', p], { timeout: 60000 }, (err, out, errText) => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(String(errText || ''));
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : 0);
    });
  });
}
// one piece of sound (its own ffmpeg: Cancel and the editor's runs are never touched)
function idxWav(p, from, dur) {
  const wav = path.join(os.tmpdir(), 'amh_idx_' + Date.now() + '_' + Math.floor(Math.random() * 1e5) + '.wav');
  return new Promise((resolve, reject) => {
    execFile(FFMPEG, ['-v', 'error', '-y', '-ss', String(from), '-i', p, '-t', String(dur), '-vn', '-sn', '-af', AUDIO_CLEAN_FILTER,
      '-ac', '1', '-ar', '16000', wav], { timeout: 10 * 60 * 1000 }, (err) => {
      if (err) { try { fs.unlinkSync(wav); } catch (e) {} reject(err); } else resolve(wav);
    });
  });
}
// the files to listen to: the project's (Premiere / the Studio's) and the editor's folders
async function idxSources() {
  const out = [];
  if (IS_APP_MODE()) {
    try {
      const ed = window.__amhEditor;
      const media = ed && ed.state ? ed.state().media || {} : {};
      Object.keys(media).forEach((k) => { const m = media[k]; if (m && m.path && !m.image && !m.made) out.push({ path: m.path, name: m.name }); });
      const c = window.__amhAppChosen && window.__amhAppChosen();
      if (c && c.path) out.push({ path: c.path, name: c.name });
    } catch (e) {}
  } else if (!IS_AE) {
    try { const r = await evalScript('amh_projectMedia()', 60000); if (r && r.ok) (r.media || []).forEach((m) => out.push(m)); } catch (e) {}
  }
  (loadSettings().searchFolders || []).forEach((d) => {
    const walk = (dir, depth) => {
      let names = [];
      try { names = fs.readdirSync(dir); } catch (e) { return; }
      names.forEach((n) => {
        if (out.length > 3000) return;
        const q = path.join(dir, n);
        let st = null;
        try { st = fs.statSync(q); } catch (e) { return; }
        if (st.isDirectory && st.isDirectory()) { if (depth < 3 && !/^\./.test(n)) walk(q, depth + 1); return; }
        if (IDX_EXT.test(n)) out.push({ path: q, name: n });
      });
    };
    walk(d, 0);
  });
  const seen = {};
  return out.filter((m) => { const k = idxKey(m.path); if (seen[k]) return false; seen[k] = true; return true; });
}
async function idxRefresh() {
  idxLoad();
  const list = await idxSources();
  IDX.all = list.map((m) => idxKey(m.path));
  IDX.queue = list.filter((m) => !idxComplete(idxRecord(m.path, m.name)));
  renderSearchStatus();
  idxNext();
}
const idxIdle = () => !(runInProgress || runStartInProgress || REVIEW_LIVE || (typeof CLEAN !== 'undefined' && CLEAN && CLEAN.cutting));
let idxTimer = 0;
function idxNext(ms) {
  clearTimeout(idxTimer);
  idxTimer = setTimeout(idxStep, ms == null ? 300 : ms);
}
// one piece: the next minute of the next file
async function idxStep() {
  if (IDX.busy || IDX.paused || !LICENSED || !IDX.queue.length) { renderSearchStatus(); return; }
  if (!idxIdle()) { idxNext(4000); return; }
  const m = IDX.queue[0];
  const rec = idxRecord(m.path, m.name);
  if (!rec) { IDX.queue.shift(); idxNext(); return; }
  if (idxComplete(rec)) { IDX.queue.shift(); idxSave(rec); renderSearchStatus(); idxNext(); return; }
  IDX.busy = true;
  renderSearchStatus();
  let wav = null;
  const out = path.join(os.tmpdir(), 'amh_idx_' + Date.now() + '.srt');
  try {
    if (!rec.dur) rec.dur = await idxDuration(rec.path);
    if (!rec.dur) throw new Error('no sound');
    const from = rec.done, len = Math.min(IDX_CHUNK, rec.dur - rec.done);
    wav = await idxWav(rec.path, from, len);
    if (!warmStart()) throw new Error('engine');
    const lic = getLicense();
    await warmSend({ wav, out_srt: out, offset: from, mode: 'words', group: 0, max_chars: MAX_CHARS, lease: lic && lic.token });
    let cues = [];
    try { cues = withWordTimes(parseSrt(fs.readFileSync(out, 'utf8')), out); } catch (e) {}
    rec.words = rec.words.filter((w) => w[1] < from).concat(wordsFromCues(cues));
    rec.done = Math.min(rec.dur, from + len);
    idxSave(rec);
  } catch (e) {
    const msg = String((e && e.message) || e);
    // a file with no sound / that cannot be read: marked, never tried again
    if (/no sound|ffmpeg|Invalid|does not contain|matches no streams/i.test(msg)) { rec.err = msg.slice(0, 120); idxSave(rec); IDX.queue.shift(); }
    else { IDX.msg = msg; IDX.busy = false; renderSearchStatus(); idxNext(20000); return; }
  } finally {
    [wav, out, out + '.words.json', out + '.doubt.json'].forEach((f) => { if (f) { try { fs.unlinkSync(f); } catch (e) {} } });
  }
  IDX.busy = false;
  if (idxComplete(rec)) IDX.queue.shift();
  renderSearchStatus();
  if (SEARCH_Q) runSearch();
  idxNext();
}
// the card
let SEARCH_Q = '';
const fmtHMS = (sec) => { const s = Math.max(0, Math.floor(sec)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? h + ':' + String(m).padStart(2, '0') + ' ' + L('h') : (m || '<1') + ' ' + L('min'); };
function renderSearchStatus() {
  const st = $('searchStatus');
  if (!st) return;
  const pz = $('searchPause');
  if (!LICENSED) {
    st.textContent = '🔒 ' + L('With a license: search every word said in all your videos.');
    if (pz) pz.style.display = 'none';
    return;
  }
  const keys = IDX.all || [];
  const recs = keys.map((k) => IDX.files[k]).filter(Boolean);
  const done = recs.filter(idxComplete).length;
  const heard = recs.reduce((n, r) => n + (r.done || 0), 0);
  let t = '';
  if (!keys.length) t = L('No video or audio found yet — open a project, or add a folder.');
  else if (done < keys.length) t = (IDX.paused ? '⏸ ' : '👂 ') + L('Listening to your footage') + ' — ' + done + ' / ' + keys.length + ' ' + L('files') + ' · ' + fmtHMS(heard);
  else t = '✓ ' + L('Every file listened to') + ' — ' + keys.length + ' ' + L('files') + ' · ' + fmtHMS(heard);
  if (IDX.msg) t += ' · ⚠ ' + IDX.msg;
  st.textContent = t;
  if (pz) { pz.style.display = done < keys.length ? '' : 'none'; pz.textContent = IDX.paused ? '▶ ' + L('Listen again') : '⏸ ' + L('Pause listening'); }
}
function searchFiles() {
  idxLoad();
  const keys = IDX.all && IDX.all.length ? IDX.all : Object.keys(IDX.files);
  return keys.map((k) => IDX.files[k]).filter((r) => r && r.words && r.words.length);
}
function runSearch() {
  const box = $('searchResults');
  if (!box) return;
  box.textContent = '';
  if (!SEARCH_Q.trim()) return;
  const hits = searchFootage(searchFiles(), SEARCH_Q, 100);
  if (!hits.length) { box.appendChild(sEl('div', 'hint', L('Not found yet.') + (IDX.queue.length ? ' ' + L('Still listening — it may come.') : ''))); return; }
  box.appendChild(sEl('div', 'hint', hits.length + ' ' + L('places')));
  hits.forEach((h) => {
    const r = sEl('div', 'search-hit');
    const head = sEl('div', 'search-head');
    head.appendChild(sEl('b', '', h.name));
    head.appendChild(sEl('span', 'search-time', fmtClipTime(h.t)));
    r.appendChild(head);
    const txt = sEl('div', 'search-txt');
    txt.appendChild(sEl('span', '', h.before ? '… ' + h.before + ' ' : ''));
    txt.appendChild(sEl('mark', '', h.match));
    txt.appendChild(sEl('span', '', h.after ? ' ' + h.after + ' …' : ''));
    r.appendChild(txt);
    const acts = sEl('div', 'search-acts');
    const play = sEl('button', 'btn btn-neutral', '▶ ' + L('Listen'));
    play.type = 'button';
    play.addEventListener('click', () => searchPlay(h));
    acts.appendChild(play);
    if (!IS_AE) {
      const put = sEl('button', 'btn btn-primary', '➕ ' + (IS_APP_MODE() ? L('Into the edit') : L('On the timeline')));
      put.type = 'button';
      put.title = L('At the playhead, a little before and after the words');
      put.addEventListener('click', () => searchPut(h, put));
      acts.appendChild(put);
    }
    r.appendChild(acts);
    box.appendChild(r);
  });
}
function searchUrl(p) {
  if (IS_APP_MODE()) { try { return window.__amhApp.call('media', [p]); } catch (e) { return ''; } }
  return 'file:///' + encodeURI(String(p).replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F');
}
let searchStop = 0;
function searchPlay(h) {
  const v = $('searchVideo');
  if (!v) return;
  const u = searchUrl(h.path);
  if (!u) return;
  const rg = searchClipRange(h, (IDX.files[idxKey(h.path)] || {}).dur);
  v.style.display = IDX_AUDIO.test(h.path) ? 'none' : '';
  if (v.dataset.p !== h.path) { v.dataset.p = h.path; v.src = u; }
  const go = () => { try { v.currentTime = rg.start; } catch (e) {} const pr = v.play(); if (pr && pr.catch) pr.catch(() => {}); };
  if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
  clearTimeout(searchStop);
  searchStop = setTimeout(() => { try { v.pause(); } catch (e) {} }, (rg.end - rg.start) * 1000 + 300);
}
async function searchPut(h, b) {
  const rec = IDX.files[idxKey(h.path)] || {};
  const rg = searchClipRange(h, rec.dur);
  if (b) b.disabled = true;
  try {
    if (IS_APP_MODE()) {
      const ed = window.__amhEditor;
      if (!ed || !ed.insertFound) throw new Error(L('Open a project in the Studio first.'));
      await ed.insertFound(h.path, rg.start, rg.end);
      log('🔎 ' + h.name + ' ' + fmtClipTime(rg.start) + '–' + fmtClipTime(rg.end) + ' → ' + L('into the edit'));
    } else {
      const r = await evalScript('amh_insertFound(' + escJson(JSON.stringify({ path: h.path, start: rg.start, end: rg.end, video: !IDX_AUDIO.test(h.path) })) + ')', 60000);
      if (!r || !r.ok) throw new Error(L((r && r.error) || 'Premiere did not answer.'));
      log('🔎 ' + h.name + ' ' + fmtClipTime(rg.start) + '–' + fmtClipTime(rg.end) + ' → ' + r.track);
    }
    if (b) { b.textContent = '✓ ' + L('Put'); setTimeout(() => { b.disabled = false; b.textContent = '➕ ' + (IS_APP_MODE() ? L('Into the edit') : L('On the timeline')); }, 1800); }
  } catch (e) {
    if (b) b.disabled = false;
    const st = $('searchStatus');
    if (st) st.textContent = '⚠ ' + String((e && e.message) || e);
  }
}
async function searchAddFolder() {
  let dir = '';
  try {
    const r = window.cep.fs.showOpenDialog(false, true, L('A folder with your videos'));
    dir = (r && r.data && r.data[0]) || '';
  } catch (e) {}
  if (!dir) return;
  const f = (loadSettings().searchFolders || []).filter((x) => idxKey(x) !== idxKey(dir)).concat([dir]);
  saveSettings({ searchFolders: f });
  idxRefresh();
}
function openSearch(on) {
  const card = $('searchCard');
  if (!card) return;
  card.classList.toggle('open', on !== false);
  if (on !== false) {
    // from now on the panel listens in the background (only once asked for)
    if (LICENSED && !loadSettings().searchOn) saveSettings({ searchOn: true });
    renderSearchStatus();
    idxRefresh();
    const q = $('searchQ');
    if (q) setTimeout(() => q.focus(), 50);
  }
}
function initSearch() {
  const q = $('searchQ');
  if (!q) return;
  // 1.93 (owner: "remove unnecessary things"): Premiere / After Effects show
  // only Source, Options and Generate; the Studio keeps its 🔎 search sheet
  if (!IS_APP_MODE()) { const card = $('searchCard'); if (card) card.style.display = 'none'; return; }
  let t = 0;
  q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { SEARCH_Q = q.value; runSearch(); }, 180); });
  const f = $('searchFolderBtn');
  if (f) f.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); searchAddFolder(); });
  const pz = $('searchPause');
  if (pz) pz.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); IDX.paused = !IDX.paused; renderSearchStatus(); if (!IDX.paused) idxNext(); });
  const head = $('searchHead');
  if (head) head.addEventListener('click', () => openSearch(!$('searchCard').classList.contains('open')));
  window.__amhOpenSearch = () => openSearch(true);
  // an editor who uses search: listening goes on a little after the panel opens
  setTimeout(() => { if (LICENSED && loadSettings().searchOn) idxRefresh(); }, 15000);
}

function initBuy() {
  showZipWarning();
  initFeedback();
  initReport();
  initSearch();
  initTrialCard();
  initFreeMinutes();
  const b = document.getElementById('buyBtn');
  if (b) b.addEventListener('click', (e) => { e.preventDefault(); startPurchase(false); });
  const rb = document.getElementById('renewBtn');      // 1.94.44
  if (rb) rb.addEventListener('click', (e) => { e.preventDefault(); startPurchase(true); });
  const pc = document.getElementById('buyQrPc');
  // 1.94.3: which way buyers get stuck — Telegram did not open on this
  // computer (they press it again), or they closed the window (the price?)
  if (pc) pc.addEventListener('click', () => { track('buy_again'); const p = getPendingBuy(); if (p) openUrl(buyUrl(p)); });
  const close = document.getElementById('buyQrClose');
  if (close) close.addEventListener('click', () => { if (!LICENSED) track('buy_close'); hideBuyQr(); });
  // A purchase started earlier (the panel was closed meanwhile): keep checking.
  if (getPendingBuy()) startBuyPoll();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', () => { const p = getPendingBuy(); if (p && (!LICENSED || p.renew)) checkPendingBuy(); });
  }
  // Bank details stay one tap away rather than occupying the panel by
  // default — they matter at payment time, not while reading.
  const t = document.getElementById('bankDetails');
  const box = document.getElementById('bankBox');
  if (t && box) {
    t.addEventListener('click', (e) => {
      e.preventDefault();
      box.style.display = box.style.display === 'none' ? 'block' : 'none';
    });
  }
}

// Terms link: open the license, privacy & refund page in the default browser.
function initLegal() {
  const a = document.getElementById('legalLink');
  if (a) {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const url = 'https://amharic-caption-pro.vercel.app/legal/';
      try {
        if (window.__adobe_cep__) { window.cep.util.openURLInDefaultBrowser(url); }
        else { window.open(url, '_blank'); }
      } catch (err) { window.open(url, '_blank'); }
    });
  }
}

// ── Version badge in footer (keep in sync with CSXS manifest.xml) ──────────
function initVersion() {
  const el = document.getElementById('panelVersion');
  if (el) el.textContent = APP_VERSION;
}

function readLicenseFile() {
  const p = licenseFilePath();
  if (!p || !nodeFs) return null;
  try {
    const o = JSON.parse(nodeFs.readFileSync(p, 'utf8'));
    return (o && typeof o === 'object') ? o : null;
  } catch (e) { return null; }
}

function writeLicenseFile(obj) {
  const p = licenseFilePath();
  if (!p || !nodeFs) return false;
  const tmp = p + '.tmp-' + process.pid + '-' + Date.now();
  try {
    const dir = nodePath && nodePath.dirname ? nodePath.dirname(p) : path.dirname(p);
    nodeFs.mkdirSync(dir, { recursive: true });
    // Write beside the destination, restrict permissions, then rename. A
    // partially written license file must never become the durable copy.
    nodeFs.writeFileSync(tmp, JSON.stringify(obj), { encoding: 'utf8', mode: 0o600 });
    try { nodeFs.chmodSync(tmp, 0o600); } catch (e) {}
    try {
      nodeFs.renameSync(tmp, p);
    } catch (e) {
      // Windows may refuse rename-over-existing; retain atomic behavior on
      // POSIX and use a guarded copy fallback only on that platform.
      nodeFs.copyFileSync(tmp, p);
      nodeFs.unlinkSync(tmp);
    }
    try { nodeFs.chmodSync(p, 0o600); } catch (e) {}
    return true;
  } catch (e) {
    try { nodeFs.unlinkSync(tmp); } catch (cleanupError) {}
    return false;
  }
}

// localStorage is a CACHE, the home-dir file is the durable copy. CEP wipes
// localStorage on a Premiere upgrade (the cache dir is keyed by host version),
// which silently de-licensed a paying customer with no way to recover — the
// server has no mid-only lookup, so they had to find their key again.
// Copying the file to another machine gains nothing: the lease is an ECDSA
// signature bound to THIS Machine ID and verifyLicenseToken() checks that.
function getLicense() {
  // The home-dir file is the durable source of truth. CEP may wipe or retain a
  // stale localStorage value independently, so never let that mask a valid file.
  const fromFile = readLicenseFile();
  if (fromFile) {
    try { localStorage.setItem('amh.license', JSON.stringify(fromFile)); }
    catch (e) {}
    return fromFile;
  }
  // If the durable file is genuinely absent (for example a pre-file install),
  // allow the cache as a recovery path; once a file exists it is authoritative.
  let ls = null;
  try { ls = JSON.parse(localStorage.getItem('amh.license') || 'null'); }
  catch (e) { ls = null; }
  return ls;
}

function setLicense(licenseObj) {
  let localOk = true;
  try { localStorage.setItem('amh.license', JSON.stringify(licenseObj)); }
  catch (e) { localOk = false; }
  const fileOk = writeLicenseFile(licenseObj);
  // A normal CEP build has Node fs and must persist the lease. Development
  // browser shims without Node can still use localStorage; a packaged build
  // never silently downgrades a paid activation to that cache.
  return nodeFs ? fileOk : localOk;
}

function canonicalPanelKey(value) {
  return String(value || '').trim().replace(/^amh/i, '').replace(/[\s-]+/g, '').toLowerCase();
}

// validateLicense() (structural-only key check) lives in js/core.js so it can
// be unit-tested in Node. It intentionally does NOT recompute the key's HMAC:
// the minting secret must never ship in the public panel bundle (anyone could
// then forge keys that pass the server too). The cryptographic authority is
// the server (/api/validate), which re-derives the HMAC and requires a real D1
// customer row; core.js only rejects obviously-wrong keys fast, locally.

let LICENSED = false;
let LICENSED_REFRESH = false;
let LICENSE_NOTE = '';
// 1.94.44 (V3): a timed license - the days left (today included) while it
// works, and the last day of one that ended. An ended license used to drop the
// panel back to the free-trial screen without a word.
let LICENSE_DAYS_LEFT = null;
let LICENSE_LAST_DAY = '';
let LICENSE_ENDED = '';
const RENEW_DAYS = 3;
function localYmd(t) { const d = t || new Date(); return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); }
// whole days from today to YYYY-MM-DD (0 = today)
function daysUntil(dash) {
  const [y, m, d] = String(dash).split('-').map(Number);
  const t = new Date();
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(t.getFullYear(), t.getMonth(), t.getDate())) / 86400000);
}
// the last day of a stored timed key that has ended, else ''
function endedDay(stored, err) {
  if (!stored || !stored.key || stored.revoked) return '';
  let exp = /^\d{8}$/.test(String(stored.expiry || '')) ? String(stored.expiry) : '';
  const m = /License expired on (\d{4})-(\d{2})-(\d{2})/.exec(String(err || ''));
  if (!exp && m) exp = m[1] + m[2] + m[3];
  if (!exp || exp === '00000000' || exp > localYmd()) return '';
  return lastLicenseDay(exp);
}
// A key that ends on YYYYMMDD works until the day before.
function lastLicenseDay(exp) {
  const d = new Date(Date.UTC(+exp.slice(0, 4), +exp.slice(4, 6) - 1, +exp.slice(6, 8)) - 86400000);
  return d.toISOString().slice(0, 10);
}

// Signed leases are mandatory. Legacy `{valid, serverValidated, activated}`
// objects are intentionally rejected because every field is user-controlled.

// Recompute LICENSED / LICENSE_NOTE from cryptographic evidence only.
// Runs on boot and after every activation attempt.
async function assessLicense() {
  const stored = getLicense();
  LICENSED = false;
  LICENSE_NOTE = '';
  LICENSE_DAYS_LEFT = null;
  LICENSE_LAST_DAY = '';
  LICENSE_ENDED = '';
  if (!stored) return;
  if (!stored.token) { LICENSE_ENDED = endedDay(stored); return; }

  const v = await verifyLicenseToken(stored.token, LICENSE_TOKEN_PUBKEY_PEM, MACHINE_ID);
  if (v.ok) {
    LICENSED = true;
    // A 1- or 2-month plan (1.10.12): show the last day it works.
    LICENSE_NOTE = (v.expiry && /^\d{8}$/.test(v.expiry) && v.expiry !== '00000000')
      ? 'Licensed until ' + lastLicenseDay(v.expiry) : 'Licensed';
    if (v.expiry && /^\d{8}$/.test(v.expiry) && v.expiry !== '00000000') {
      LICENSE_LAST_DAY = lastLicenseDay(v.expiry);
      LICENSE_DAYS_LEFT = daysUntil(LICENSE_LAST_DAY) + 1;
    }
    return;
  }
  // Definitive signature/shape failures clear the lease. A transient WebCrypto
  // or runtime failure must not destroy a valid offline license; it is simply
  // not unlocked for this session and can be retried on the next boot/focus.
  const transient = /No WebCrypto|verification failed/i.test(String(v.error || ''));
  if (!transient) setLicense(Object.assign({}, stored, { valid: false, token: null }));
  LICENSE_ENDED = endedDay(stored, v.error);
}

// Online revocation check. Local signature verification remains the offline
// gate; this best-effort check makes a revoked key fail on the next boot (or
// focus) when the panel can reach the server. A network failure never destroys
// a valid offline lease.
const LICENSE_RECHECK_INTERVAL = 24 * 60 * 60 * 1000;
async function revalidateLicenseOnline(force) {
  const stored = getLicense();
  if (!stored || !stored.key || (!stored.token && !LICENSE_ENDED)) return;
  let last = 0;
  try { last = parseInt(localStorage.getItem('amh.license.lastCheck') || '0', 10) || 0; } catch (e) {}
  // 1.94.44: an ended license is asked about every 10 minutes (renewed in the bot -> unlocked)
  if (!force && last && Date.now() - last < (LICENSE_ENDED ? 10 * 60 * 1000 : LICENSE_RECHECK_INTERVAL)) return;
  const result = await apiPost('/api/validate', { mid: MACHINE_ID, key: stored.key, hf: hostFingerprint() || undefined });
  // Only a real semantic response starts the retry interval. Network errors,
  // 5xx responses, and malformed payloads must be retried on the next focus.
  if (!result || (result.valid !== true && result.valid !== false)) return;
  try { localStorage.setItem('amh.license.lastCheck', String(Date.now())); } catch (e) {}
  if (result.valid === false) {
    log('License revoked or rejected by server' + (result.reason ? ' (' + result.reason + ')' : '') + '.');
    setLicense(Object.assign({}, stored, { valid: false, token: null }, result.reason === 'revoked' ? { revoked: true } : {}));
    await assessLicense();
    updateLicenseUI();
    return;
  }
  if (result.valid === true && result.token) {
    // 1.94.44: renewed (in the bot or here) - the server hands back the new key
    const renewedKey = result.key && canonicalPanelKey(result.key) !== canonicalPanelKey(stored.key) &&
      validateLicense(result.key, MACHINE_ID).ok ? result.key : '';
    if (renewedKey) log('Renewed license picked up' + (result.expiry && result.expiry !== '00000000' ? ' (until ' + lastLicenseDay(result.expiry) + ').' : ' (forever).'));
    const durable = setLicense(Object.assign({}, stored, {
      key: renewedKey || stored.key,
      revoked: false,
      valid: true,
      token: result.token,
      expiry: result.expiry || stored.expiry || '00000000',
      serverValidated: true,
    }));
    if (!durable) log('WARNING: refreshed lease could not be written to the durable license file.');
    await assessLicense();
    updateLicenseUI();
  }
}

// ── Free trial: free MINUTES from the Telegram bot (1.10.7) ─────────────────
// An unlicensed computer gets N free minutes of audio (the live owner setting;
// 20 is only the fallback until the server answers) from
// our Telegram bot: the free-minutes box asks /api/trial/request for a
// one-time link, the person presses START in the bot, and this panel notices
// by itself. Each free job is charged in seconds when the engine starts; the
// engine's ticket says how many seconds of this job the free minutes cover
// (the rest of a longer video needs a license). The server decides
// everything; no server, no free caption (a license works offline).
let TRIAL_MIN = null;        // { status, seconds_left, seconds_total, minutes }
let TRIAL_WAIT = 0;          // when the bot link was opened (waiting for START)
let TRIAL_POLL = null;
let TRIAL_CHARGED_RUN = null; // run id of a charged free job (refund if it fails)
let TRIAL_CUT = null;         // seconds the free minutes covered, when less than the job
function trialRemaining() {
  return TRIAL_MIN && TRIAL_MIN.status === 'active' ? Math.max(0, TRIAL_MIN.seconds_left || 0) : 0;
}
// The live number comes from the server (owner setting); 20 is ONLY the
// fallback until the first answer, never a promise shown to a customer.
function trialMinutes() { return (TRIAL_MIN && TRIAL_MIN.minutes) || 20; }
function fmtMinSec(s) {
  s = Math.max(0, Math.round(Number(s) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function setTrialState(data) {
  if (!data || data.mode !== 'minutes') return;
  TRIAL_MIN = {
    status: data.status, minutes: data.minutes || 20,
    seconds_left: data.seconds_left || 0, seconds_total: data.seconds_total || 0,
    expires: /^\d{4}-\d{2}-\d{2}$/.test(String(data.expires || '')) ? data.expires : '',
    starter: !!data.starter,
    starterMinutes: Math.max(0, parseInt(data.starter_minutes, 10) || 0),
    // 🎁 7 full days (the bot's switch): days instead of minutes
    week: data.plan === 'week', weekDays: Math.max(1, parseInt(data.week_days, 10) || 7),
    daysLeft: Math.max(0, parseInt(data.days_left, 10) || 0), running: !!data.running,
    linked: data.linked !== false, videos: Math.max(0, parseInt(data.videos, 10) || 0),
    giftDays: data.gift ? Math.max(1, parseInt(data.gift.days, 10) || 7) : 0,
  };
  // the end of the week, so a video saved offline inside it has no tag either
  try {
    if (weekOpen() && data.ends) localStorage.setItem(WEEK_KEY, String(Date.parse(data.ends) || 0));
    else localStorage.removeItem(WEEK_KEY);
  } catch (e) {}
}
// ── 🎁 7 days free, everything open (2026-12-25, owner) ─────────────────────
// The server says plan 'week': the program then speaks of days, never of
// minutes, and the free version's tag is off - it is the full program.
const WEEK_KEY = 'amh.week.ends';
function weekPlan() { return !!(TRIAL_MIN && TRIAL_MIN.week); }
function weekOpen() { return weekPlan() && trialRemaining() > 0; }
function giftDays() { return !LICENSED && TRIAL_MIN ? TRIAL_MIN.giftDays || 0 : 0; }
function needsTag() {
  if (LICENSED || weekOpen()) return false;
  if (TRIAL_MIN) return true;
  try { return !(Number(localStorage.getItem(WEEK_KEY)) > Date.now()); } catch (e) { return true; }
}
function weekLeftText() {
  const t = TRIAL_MIN;
  if (!t.running) return t.weekDays + ' days free, everything open. They start with your first captions.';
  return t.daysLeft <= 1 ? 'Last day of your free days. Everything is open.' : t.daysLeft + ' days left, everything open.';
}
// 🎄 The Genna gift, opened right here (once per computer; the server decides).
let GIFT_BUSY = false;
async function openGiftHere(resume) {
  if (GIFT_BUSY) return;
  GIFT_BUSY = true;
  let r = null;
  try { r = await apiPost('/api/trial/gift', { mid: MACHINE_ID, hf: hostFingerprint() || undefined }); } catch (e) { r = null; } finally { GIFT_BUSY = false; }
  if (!r || r.mode !== 'minutes') {
    for (const id of ['trialGateWait', 'freeMinWait']) {
      const el = document.getElementById(id);
      if (el) { el.textContent = L('Cannot reach the server — check the internet and try again.'); el.style.display = ''; }
    }
    return;
  }
  setTrialState(r);
  if (weekOpen()) log('🎁 Your gift is open: ' + weekLeftText());
  updateLicenseUI();
  if (weekOpen() && resume && GATE_RESUME === resume) resumeAfterTrial();
  else if (weekOpen()) hideTrialGate();
}
// 1.77: the first minutes were given on this computer, before Telegram; the
// bot adds the rest. How many more the bot gives:
function trialMoreMinutes() {
  if (!TRIAL_MIN || !TRIAL_MIN.starter) return 0;
  return Math.max(1, trialMinutes() - Math.round((TRIAL_MIN.seconds_total || 0) / 60));
}
// Why the free-minutes step stopped a job, for the anonymous step counts.
function gateReason(st) {
  if (!st) return 'offline';
  if (st === 'none' || st === 'pending' || st === 'expired') return st;
  if (st === 'blocked' || st === 'refused') return 'blocked';
  return 'used';
}
// Free captions are counted per computer too: the fingerprint goes along.
function trialHostParam() {
  const hf = hostFingerprint();
  return hf ? '&hf=' + encodeURIComponent(hf) : '';
}

let trialSyncPromise = null;
async function refreshTrialFromServer() {
  if (LICENSED) return trialRemaining();
  if (trialSyncPromise) return trialSyncPromise;
  trialSyncPromise = (async () => {
    try {
      const data = await apiGet('/api/trial?v=2&mid=' + encodeURIComponent(MACHINE_ID) + trialHostParam(), TRIAL_SYNC_TIMEOUT_MS);
      if (data && data.mode === 'minutes') {
        setTrialState(data);
        updateLicenseUI();
      }
    } catch (e) {}
    return trialRemaining();
  })();
  try {
    return await trialSyncPromise;
  } finally {
    trialSyncPromise = null;
  }
}
// Generate pressed without free minutes (1.10.16). 12 of 21 people who
// pressed Generate in two days stopped here: the old answer was one line in
// the Log. Now a card under Generate says exactly what to do, with one big
// button, and the job that was asked for starts by itself when the free
// minutes arrive.
let TRIAL_GATE = null;       // null | 'none' | 'pending' | 'offline'
let GATE_RESUME = null;      // the run to start when the minutes arrive
function showTrialGate(kind, resume) {
  TRIAL_GATE = kind;
  if (resume) GATE_RESUME = resume;
  renderTrialGate();
  renderFreeMinBox();
  const g = document.getElementById('trialGate');
  if (g && typeof g.scrollIntoView === 'function') { try { g.scrollIntoView({ block: 'center' }); } catch (e) {} }
}
function hideTrialGate() {
  TRIAL_GATE = null;
  GATE_RESUME = null;
  renderTrialGate();
  renderFreeMinBox();
}
function renderTrialGate() {
  const g = document.getElementById('trialGate');
  if (!g) return;
  const kind = LICENSED ? null : TRIAL_GATE;
  g.style.display = kind ? '' : 'none';
  if (!kind) return;
  const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text ? L(text) : ''; };
  const mins = trialMinutes();
  const body = document.getElementById('trialGateBody');
  const btn = document.getElementById('trialGateBtn');
  const wait = document.getElementById('trialGateWait');
  if (body) body.textContent = '';
  const week = weekPlan();
  const lines = (arr) => {
    if (!body) return;
    const ol = document.createElement('ol');
    for (const t of arr) { const li = document.createElement('li'); li.textContent = L(t); ol.appendChild(li); }
    body.appendChild(ol);
  };
  if (kind === 'gift') {
    set('trialGateTitle', '🎄 Merry Genna! ' + (giftDays() || 7) + ' days free, everything open');
    lines(['Tap the button: your gift opens right here.',
           'Take the full video you are working on now.',
           'The days start with your first captions.']);
    if (btn) { btn.style.display = ''; btn.textContent = L('🎁 Open my gift'); }
    if (wait) wait.style.display = 'none';
    set('trialGateKey', 'Free, no payment. Already have a license key? Enter it below.');
  } else if (kind === 'none') {
    set('trialGateTitle', week ? '🎁 ' + TRIAL_MIN.weekDays + ' days free, everything open' : '🎁 First, get your ' + mins + ' free minutes');
    lines(['Tap the button below — our Telegram bot opens.',
           'Press START in Telegram.',
           'Come back here — your captions start by themselves.']);
    if (btn) { btn.style.display = ''; btn.textContent = L(week ? '🎁 Start my free days — 1 tap' : '🎁 Get ' + mins + ' free minutes — 1 tap'); }
    const msg = TRIAL_WAIT ? 'Waiting for Telegram… press START there. Your captions start by themselves.' : '';
    if (wait) { wait.textContent = msg ? L(msg) : ''; wait.style.display = msg ? '' : 'none'; }
    set('trialGateKey', 'Free, no payment. Already have a license key? Enter it below.');
  } else if (kind === 'more') {
    const more = trialMoreMinutes();
    set('trialGateTitle', '🎁 Get ' + more + ' more free minutes');
    lines(['Your first free minutes on this computer are used.',
           'Tap the button below — our Telegram bot opens — and press START.',
           'Come back here — your captions start by themselves.']);
    if (btn) { btn.style.display = ''; btn.textContent = L('🎁 Get ' + more + ' more free minutes — 1 tap'); }
    const msg = TRIAL_WAIT ? 'Waiting for Telegram… press START there. Your captions start by themselves.' : '';
    if (wait) { wait.textContent = msg ? L(msg) : ''; wait.style.display = msg ? '' : 'none'; }
    set('trialGateKey', 'Free, no payment. Already have a license key? Enter it below.');
  } else if (kind === 'pending') {
    set('trialGateTitle', week ? '⏳ Your request is being checked' : '⏳ Your free minutes are being checked');
    lines(['We check a few requests by hand. You will get a message in Telegram.',
           'Then press Generate again.']);
    if (btn) btn.style.display = 'none';
    if (wait) wait.style.display = 'none';
    set('trialGateKey', 'Already have a license key? Enter it below.');
  } else {
    set('trialGateTitle', '📶 Cannot reach our server');
    lines(['The free trial needs the internet (a license works offline).',
           'Check the internet, then tap Try again.']);
    if (btn) { btn.style.display = ''; btn.textContent = L('↻ Try again'); }
    if (wait) wait.style.display = 'none';
    set('trialGateKey', 'Already have a license key? Enter it below.');
  }
}
async function onTrialGateButton() {
  if (TRIAL_GATE === 'gift') { await openGiftHere(GATE_RESUME); return; }
  if (TRIAL_GATE === 'offline') {
    const resume = GATE_RESUME;
    hideTrialGate();
    if (resume) resume();
    return;
  }
  await startFreeMinutes();
  renderTrialGate();
}
// The minutes are here: close the card and start the job that was asked for.
function resumeAfterTrial() {
  const resume = GATE_RESUME;
  const was = TRIAL_GATE;
  hideTrialGate();
  if (was && resume && !LICENSED && trialRemaining() > 0 && !runInProgress && !runStartInProgress) {
    log(weekPlan() ? '✓ Your free days are open — starting your captions.' : '✓ Free minutes received — starting your captions.');
    resume();
  }
}

// Shared license/trial gate for EVERY transcription entry point (run() and
// runFile()): licensed, or free minutes left. Otherwise say what to do.
function assertCanRun(resume) {
  if (LICENSED || trialRemaining() > 0) { hideTrialGate(); return true; }
  const st = TRIAL_MIN ? TRIAL_MIN.status : null;
  // 1.77: 51 of 137 people who pressed Make captions in 30 days stopped here
  // ("Telegram first"). A new computer now gets its first minutes right
  // here and the job starts; Telegram is for the rest.
  if (st === 'none' && !STARTER_ASKED) {
    STARTER_ASKED = true;
    askStarterMinutes(resume);
    return false;
  }
  // 🎄 a gift is waiting for this computer: offer it, not the Buy card
  if (giftDays()) { showTrialGate('gift', resume); log('🎄 You have a gift: ' + giftDays() + ' days free. Press 🎁 Open my gift.'); return false; }
  track('blocked_trial');
  track('gate_' + gateReason(st));
  const more = trialMoreMinutes();
  if (more && st !== 'blocked' && st !== 'refused') {
    showTrialGate('more', resume);
    log('Your first free minutes are used — get ' + more + ' more free minutes in Telegram (the button under Generate).');
    return false;
  }
  if (st === 'none') showTrialGate('none', resume);
  else if (st === 'pending') showTrialGate('pending', null);
  else if (!st) showTrialGate('offline', resume);
  else showBuyOffer(st === 'expired');
  if (!st) {
    log('Connect to the internet for the free trial (a license works offline).');
  } else if (st === 'none') {
    log(weekPlan() ? 'Start your free days first — the button under Generate.' : 'Get your ' + trialMinutes() + ' free minutes in Telegram first — the button under Generate.');
  } else if (st === 'pending') {
    log(weekPlan() ? 'Your request is being checked — we will tell you in Telegram.' : 'Your free-minutes request is being checked — we will tell you in Telegram.');
  } else if (st === 'expired') {
    log('Your free trial time has ended.');
    log('Buy a license (below) to keep making captions.');
  } else {
    log(weekPlan() ? WEEK_LIMIT : 'Your free minutes are used up.');
    log('Buy a license (below) to keep making captions.');
  }
  return false;
}
// 1.94.3: the first minutes for a job that cannot wait on a card (the
// Studio's Make captions / Transcribe): ask, WAIT for the answer, true when
// minutes are there. Asked once per run of the program, like the panel.
const WEEK_LIMIT = 'You captioned 10 hours of video: that is the limit of the free days.';
async function starterBeforeJob() {
  if (LICENSED || trialRemaining() > 0) return true;
  const st = TRIAL_MIN ? TRIAL_MIN.status : null;
  if (st !== 'none' || STARTER_ASKED) return false;
  STARTER_ASKED = true;
  let r = null;
  try { r = await apiPost('/api/trial/request', { mid: MACHINE_ID, hf: hostFingerprint() || undefined, starter: true }); } catch (e) { r = null; }
  if (r && r.mode === 'minutes') setTrialState(r);
  else STARTER_ASKED = false;           // no answer: ask again next time
  updateLicenseUI();
  if (trialRemaining() > 0) {
    if (r && r.started) track('trial_starter');
    log(weekPlan() ? '🎁 ' + weekLeftText() : '🎁 ' + fmtMinSec(trialRemaining()) + ' free minutes on this computer — your captions start now.');
    return true;
  }
  return false;
}
if (typeof window !== 'undefined') window.__amhGetFreeMinutes = () => (giftDays() ? openGiftHere(null) : startFreeMinutes());
// 1.77: the first free minutes on this computer, without Telegram (the
// server gives them once per computer). Then the job that was asked for
// starts; when the server says no, the usual Telegram card.
let STARTER_ASKED = false;
async function askStarterMinutes(resume) {
  const r = await apiPost('/api/trial/request', { mid: MACHINE_ID, hf: hostFingerprint() || undefined, starter: true });
  if (r && r.mode === 'minutes') setTrialState(r);
  else STARTER_ASKED = false;           // no answer: ask again next time
  updateLicenseUI();
  if (trialRemaining() > 0) {
    if (r.started) track('trial_starter');
    log(weekPlan() ? '🎁 ' + weekLeftText() : '🎁 ' + fmtMinSec(trialRemaining()) + ' free minutes on this computer — your captions start now.');
    if (resume && !runInProgress && !runStartInProgress) resume();
    return;
  }
  if (!assertCanRun(resume)) return;
  if (resume) resume();
}
function newRunId() {
  try {
    if (crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (e) {}
  return 'run-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

// Charge free minutes for one job of `seconds` of audio. The answer carries
// the engine's ticket and how many seconds it allows (≤ asked, ≤ left).
async function consumeTrialCredit(runId, seconds) {
  if (LICENSED) return { allowed: true, licensed: true };
  const chargeRunId = runId || activeRunId || newRunId();
  const body = {
    mid: MACHINE_ID, run_id: chargeRunId, hf: hostFingerprint() || undefined,
    seconds: Math.max(1, Math.ceil(Number(seconds) || 1)),
    // 1.69: this computer's clock, so the server can refuse (and charge
    // nothing) when it is so far ahead that the engine would call the
    // ticket "expired".
    now: Math.floor(Date.now() / 1000),
  };
  let r = await apiPost('/api/trial/use', body);
  if (r && r.pending) {
    // The same run is still being booked by an earlier request: ask once more.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    r = await apiPost('/api/trial/use', body);
  }
  if (!r || r.mode !== 'minutes') return { allowed: false, charged: false, offline: !r };
  setTrialState(r);
  if (r.charged) {
    log(weekPlan() ? '🎁 ' + weekLeftText() : 'Free trial: ' + fmtMinSec(r.seconds) + ' of free minutes for this job, ' + fmtMinSec(r.seconds_left) + ' left.');
  }
  return {
    allowed: !!r.charged, charged: !!r.charged, ticket: r.ticket, seconds: r.seconds,
    remaining: r.seconds_left, run: chargeRunId, reason: r.reason, skew: r.skew,
  };
}
// A free job that failed or was cancelled gives its minutes back (the server
// allows this twice per trial).
async function refundTrialRun() {
  const run = TRIAL_CHARGED_RUN;
  TRIAL_CHARGED_RUN = null;
  if (!run || LICENSED) return;
  const r = await apiPost('/api/trial/refund', { mid: MACHINE_ID, run_id: run });
  if (r && r.mode === 'minutes') {
    setTrialState(r);
    if (r.refunded && !weekPlan()) log('The free minutes of the stopped job were given back.');
    updateLicenseUI();
  }
}
// Seconds of audio in a 16 kHz mono 16-bit WAV (what extractToWav writes).
function wavSeconds(p) {
  try { return Math.max(1, (fs.statSync(p).size - 44) / 32000); } catch (e) { return 1; }
}

// The free-minutes box → the bot. The panel then checks every few seconds
// (and when it gets focus back) until the minutes are there.
function openExternal(url) {
  try { window.__adobe_cep__ && window.cep.util.openURLInDefaultBrowser(url); }
  catch (err) { window.open(url, '_blank'); }
}
async function startFreeMinutes() {
  track('trial_link');
  if (TRIAL_MIN && TRIAL_MIN.starter) track('trial_more');
  const status = document.getElementById('freeMinWait');
  const r = await apiPost('/api/trial/request', { mid: MACHINE_ID, hf: hostFingerprint() || undefined, starter: true });
  if (r && r.started) track('trial_starter');
  if (!r || r.mode !== 'minutes') {
    if (status) { status.textContent = L('Cannot reach the server — check the internet and try again.'); status.style.display = ''; }
    return;
  }
  setTrialState(r);
  if (r.link) {
    openExternal(r.link);
    TRIAL_WAIT = Date.now();
    startTrialPoll();
  }
  updateLicenseUI();
}
function startTrialPoll() {
  if (TRIAL_POLL) return;
  TRIAL_POLL = setInterval(async () => {
    if (LICENSED || !TRIAL_WAIT || Date.now() - TRIAL_WAIT > 15 * 60 * 1000) {
      clearInterval(TRIAL_POLL); TRIAL_POLL = null; TRIAL_WAIT = 0; updateLicenseUI();
      return;
    }
    await refreshTrialFromServer();
    if (TRIAL_MIN && TRIAL_MIN.status !== 'none' && !TRIAL_MIN.starter && TRIAL_MIN.linked) {
      clearInterval(TRIAL_POLL); TRIAL_POLL = null; TRIAL_WAIT = 0;
      updateLicenseUI();
      if (TRIAL_MIN.status === 'active') {
        if (GATE_RESUME) resumeAfterTrial();
        else log(weekPlan() ? '✓ Telegram is connected. ' + weekLeftText() : '✓ ' + fmtMinSec(TRIAL_MIN.seconds_left) + ' free minutes are ready — press Generate.');
      } else if (TRIAL_GATE) {
        TRIAL_GATE = TRIAL_MIN.status === 'pending' ? 'pending' : null;
        renderTrialGate();
      }
    }
  }, 4000);
}
function renderFreeMinBox() {
  const box = document.getElementById('freeMinBox');
  if (!box) return;
  const st = !LICENSED && TRIAL_MIN ? TRIAL_MIN.status : null;
  const more = !LICENSED && st !== 'blocked' && st !== 'refused' ? trialMoreMinutes() : 0;
  const gift = giftDays();
  box.style.display = (st === 'none' || st === 'pending' || more || gift) && !TRIAL_GATE ? '' : 'none';
  box.classList.toggle('fm-gift', !!gift);
  const fbtn = document.getElementById('freeMinBtn');
  if (fbtn) fbtn.textContent = L(gift ? '🎁 Open my gift' : weekPlan() ? '🎁 Start my free days — 1 tap' : 'Get them in Telegram');
  if (gift || (weekPlan() && st === 'none')) {
    const w = document.getElementById('freeMinWait');
    const refused = !gift && !!TRIAL_WAIT;
    box.classList.toggle('fm-first', !gift && !refused);
    const ti = document.getElementById('freeMinTitle');
    if (ti) ti.textContent = L(gift ? 'Merry Genna! ' + gift + ' days free, everything open' : TRIAL_MIN.weekDays + ' days free, everything open');
    const no = document.getElementById('freeMinNote');
    if (no) no.textContent = L(gift ? 'Your gift for trying us before. The days start with your first captions.' : IS_APP_MODE() ? 'Choose your full video — the captions start by themselves. No payment.' : 'Choose your full video and press Generate Captions. No payment.');
    if (fbtn) fbtn.style.display = '';
    if (w) { w.textContent = refused ? L('Waiting for Telegram — press START there, then come back. This updates by itself.') : ''; w.style.display = refused ? '' : 'none'; }
    return;
  }
  const title = document.getElementById('freeMinTitle');
  if (title) title.textContent = L('Try ' + trialMinutes() + ' minutes free');
  if (title && more) title.textContent = L('Get ' + more + ' more free minutes');
  // 1.77.1: a new computer starts by pressing Make captions — not Telegram.
  const first = st === 'none' && !TRIAL_WAIT && TRIAL_MIN.starterMinutes > 0 ? TRIAL_MIN.starterMinutes : 0;
  box.classList.toggle('fm-first', !!first);
  // 1.88: in the Studio, captions are made from the editor (📝 Transcribe)
  const studioUi = typeof document !== 'undefined' && document.documentElement.classList.contains('amh-studio');
  // 1.95.105: they start by themselves when a video is chosen
  if (title && first) title.textContent = L((studioUi ? 'Free: choose a video — the first ' : 'Free: press Generate Captions — the first ') + first + ' minutes start right here');
  const note = document.getElementById('freeMinNote');
  if (note) note.textContent = first ? L('Then ' + Math.max(1, trialMinutes() - first) + ' more free minutes in Telegram — one tap.') : '';
  const btn = document.getElementById('freeMinBtn');
  const wait = document.getElementById('freeMinWait');
  if (btn) btn.style.display = st === 'pending' ? 'none' : '';
  if (wait) {
    const msg = st === 'pending' ? 'Your request is being checked — we will tell you in Telegram.'
      : (TRIAL_WAIT ? 'Waiting for Telegram — press START there, then come back. This updates by itself.' : '');
    wait.textContent = msg ? L(msg) : '';
    wait.style.display = msg ? '' : 'none';
  }
}
function initFreeMinutes() {
  const b = document.getElementById('freeMinBtn');
  if (b) b.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); if (giftDays()) openGiftHere(null); else startFreeMinutes(); });
  const gb = document.getElementById('trialGateBtn');
  if (gb) gb.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); onTrialGateButton(); });
  const gc = document.getElementById('trialGateClose');
  if (gc) gc.addEventListener('click', () => { hideTrialGate(); updateLicenseUI(); });
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', () => { if (TRIAL_WAIT && !LICENSED) refreshTrialFromServer(); });
  }
}

function updateLicenseUI() {
  const midEl = document.getElementById('machineIdDisplay');
  const licInput = document.getElementById('licenseInput');
  const licBtn = document.getElementById('licenseActivate');
  const licStatus = document.getElementById('licenseStatus');
  const runBtn = document.getElementById('runBtn');
  const banner = document.getElementById('trialBanner');

  if (midEl) midEl.textContent = MACHINE_ID;

  if (LICENSED) {
    if (banner) banner.style.display = 'none';
    if (licStatus) {
      licStatus.textContent = L(LICENSE_NOTE || 'Licensed');
      licStatus.style.color = 'var(--ok)';
      // The thank-you note already says it; only a dated key needs this line.
      licStatus.style.display = /until/.test(LICENSE_NOTE || '') ? '' : 'none';
    }
    if (runBtn) runBtn.disabled = false;
    if (licInput) licInput.style.display = 'none';
    if (licBtn) licBtn.style.display = 'none';
    const keyField = document.getElementById('licenseKeyField');
    if (keyField) keyField.style.display = 'none';
    // Licensed: lock the Machine ID so it can't be copied or changed anymore.
    const midSection = document.getElementById('machineIdSection');
    if (midSection) {
      midSection.style.display = 'none';
    }
    const mmHide = document.getElementById('machineMismatch');
    if (mmHide) mmHide.style.display = 'none';
    // 1.30: no big thank-you box any more; the footer says "✓ Licensed".
    const licNote = document.getElementById('licensedNote');
    if (licNote) licNote.style.display = 'none';
    const ansL = document.getElementById('licenseAnswer');      // 1.95.73: its "Validating…" is over
    if (ansL) ansL.style.display = 'none';
  } else {
    LICENSED = false;
    // Ensure the license entry fields are always visible while unlicensed,
    // including right after the trial runs out.
    if (licInput) licInput.style.display = '';
    if (licBtn) licBtn.style.display = '';
    const keyFieldU = document.getElementById('licenseKeyField');
    if (keyFieldU) keyFieldU.style.display = '';
    // Unlicensed: show the Machine ID again and hide the licensed note.
    const midSectionU = document.getElementById('machineIdSection');
    if (midSectionU) midSectionU.style.display = '';
    const mmEl = document.getElementById('machineMismatch');
    if (mmEl) mmEl.style.display = MACHINE_HOST_MISMATCH ? '' : 'none';
    const unsEl = document.getElementById('machineUnsaved');
    if (unsEl) unsEl.style.display = MACHINE_ID_UNSAVED ? '' : 'none';
    const licNoteU = document.getElementById('licensedNote');
    if (licNoteU) licNoteU.style.display = 'none';
    const rem = trialRemaining();
    const st = TRIAL_MIN ? TRIAL_MIN.status : null;
    if (rem > 0) {
      // Free minutes left: Generate works.
      if (banner) banner.style.display = 'none';
      if (licStatus) {
        licStatus.textContent = weekPlan() ? '🎁 ' + L(weekLeftText()) : L('Free trial: ' + fmtMinSec(rem) + ' minutes left') +
          (TRIAL_MIN.expires ? ' · ' + L('until ' + TRIAL_MIN.expires) : '');
        licStatus.style.color = weekPlan() && !(TRIAL_MIN.running && TRIAL_MIN.daysLeft <= 1) ? 'var(--accent)' : 'var(--warn)';   // days left = good news
        licStatus.style.display = '';
      }
      if (runBtn) runBtn.disabled = false;
    } else if (!st || st === 'none' || st === 'pending' || trialMoreMinutes() || giftDays()) {
      // No free minutes yet (or the server not reached): the free-minutes box
      // above says what to do; Generate explains it too.
      if (banner) banner.style.display = 'none';
      if (licStatus) licStatus.style.display = 'none';
      if (runBtn) runBtn.disabled = false;
    } else {
      // Trial used up: make the path to purchase unmistakable — and say
      // which (1.94.3: an ended free time read "Free trials used up" and the
      // customer thought it was a mistake)
      if (banner) {
        const key = st === 'expired' ? 'lic.trialEnded' : weekPlan() ? 'lic.weekLimit' : 'lic.trialBanner';
        const en = st === 'expired'
          ? '<b>Your free trial time has ended</b> — buy a license below to keep making captions.'
          : weekPlan() ? '<b>You captioned 10 hours of video</b>, the limit of the free days. Buy a license below to keep going.'
          : '<b>Your free minutes are used up</b> — buy a license below to keep making captions.';
        banner.setAttribute('data-i18n-html', key);
        banner.__i18nEn = en;
        banner.innerHTML = (typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am' && typeof AM_STATIC !== 'undefined' && AM_STATIC[key]) ? AM_STATIC[key] : en;
        banner.style.display = 'block';
      }
      // (1.95.0: not in the Studio - its home opened scrolled down, the
      // "Make Amharic captions" card cut off; the banner is on the home already)
      if (banner && typeof banner.scrollIntoView === 'function' && !LICENSED_REFRESH && !IS_APP_MODE()) {
        try { banner.scrollIntoView({ block: 'center' }); } catch (e) {}
      }
      if (licStatus) {
        licStatus.textContent = L('Trial used. Enter your license key above to continue.');
        licStatus.style.color = 'var(--warn)';
        licStatus.style.display = 'none';   // the trial banner says it once
      }
      if (runBtn) runBtn.disabled = true;
    }
  }
  // 1.94.50: one main action at a time - Buy is primary only while Generate cannot run
  const buyB = document.getElementById('buyBtn');
  // (not UI_BUSY: it is declared further down and this runs at startup; a
  // running job shows Cancel and disables Generate - Buy then stays as it is)
  const cancelEl = document.getElementById('cancelBtn');      // ($ is declared further down too)
  const cancelShown = !!(cancelEl && cancelEl.style.display && cancelEl.style.display !== 'none');
  if (buyB && !cancelShown) {
    const blocked = !LICENSED && !!(runBtn && runBtn.disabled);
    buyB.classList.toggle('btn-primary', blocked);
    buyB.classList.toggle('btn-neutral', !blocked);
  }
  const footPrice = document.getElementById('footPrice');
  if (footPrice) footPrice.style.display = LICENSED ? 'none' : '';
  const footLic = document.getElementById('footLicensed');
  if (footLic) footLic.style.display = LICENSED ? '' : 'none';
  // 1.94.44: an ended license says so (not "free minutes used up")
  if (!LICENSED && LICENSE_ENDED && banner) banner.style.display = 'none';
  renderRenewBox();
  renderTrialGate();
  renderFreeMinBox();
  LICENSED_REFRESH = false;
}
// 1.94.44 (V3): the last 3 days of a timed license, and after it ended -
// one box with the day and a Renew button (the bot is already on this computer)
function renderRenewBox() {
  const box = document.getElementById('renewBox');
  if (!box) return;
  let title = '';
  if (LICENSED && LICENSE_DAYS_LEFT != null && LICENSE_DAYS_LEFT <= RENEW_DAYS) {
    title = '⏳ ' + (LICENSE_DAYS_LEFT <= 1
      ? L('Today is the last day of your license')
      : L('Your license ends on ' + LICENSE_LAST_DAY + ' — ' + LICENSE_DAYS_LEFT + ' days left'));
  } else if (!LICENSED && LICENSE_ENDED) {
    title = '⌛ ' + L('Your license ended on ' + LICENSE_ENDED);
  }
  box.style.display = title ? 'block' : 'none';
  if (!title) return;
  const t = document.getElementById('renewTitle');
  if (t) t.textContent = title;
  const s = document.getElementById('renewSub');
  if (s) s.textContent = L('Renew in Telegram: 1 month, 3 months or 1 year (the lowest price per month). This panel updates itself.');
  const b = document.getElementById('renewBtn');
  if (b) b.textContent = L('🔁 Renew');
}

// "k7qd 3mxp" / "K7QD3MXP" / "K7QD-3MXP" → "K7QD-3MXP"; null for anything else
// (a full AMH-… license key is 40+ characters and never matches).
function normActivationCode(s) {
  const c = String(s || '').toUpperCase().replace(/[\s-]+/g, '');
  return /^[A-HJ-NP-Z2-9]{8}$/.test(c) ? c.slice(0, 4) + '-' + c.slice(4) : null;
}

async function activateLicense() {
  const licInput = document.getElementById('licenseInput');
  const licStatus = document.getElementById('licenseStatus');
  if (!licInput) return;
  // 1.95.73: every answer is SEEN, right under the code box. It went to the
  // status line above the prices, which updateLicenseUI hides while there are
  // free minutes to get: a wrong code answered nothing at all.
  const answer = document.getElementById('licenseAnswer');
  const say = (m, c) => {
    [licStatus, answer].forEach((e) => { if (e) { e.textContent = L(m); e.style.color = c || 'var(--err)'; } });
    if (answer) { answer.style.display = ''; if (licStatus) licStatus.style.display = 'none'; }   // said once
  };

  let key = licInput.value.trim();
  if (!key) {
    say('Paste your activation code or license key first');
    return;
  }

  // A short activation code (paid from the phone): redeem it once for THIS
  // computer, then activate with the key it returns exactly like a pasted key.
  const code = normActivationCode(key);
  if (code) {
    say('Checking your activation code…', 'var(--text-secondary)');
    const red = await apiPost('/api/redeem', { mid: MACHINE_ID, code: code });
    if (!red) { say('Cannot reach the license server (or too many tries) — check the internet and try again in a few minutes.'); return; }
    if (!red.ok || !red.key) {
      say({
        used: 'This activation code was already used on another computer. Contact @AmharicCaptionPro on Telegram.',
        revoked: 'License revoked — contact @AmharicCaptionPro on Telegram',
        already_licensed: 'This computer already has a license — use your key from “My Key” in the bot.',
      }[red.reason] || 'Activation code not found — check the letters in the bot message.');
      return;
    }
    key = red.key;
    licInput.value = key;
  }

  say('Validating…', 'var(--text-secondary)');

  try {
    // 1) Local structural check (fast shape check — not a keyed HMAC; see the
    //    comment near validateLicense()).
    const result = validateLicense(key, MACHINE_ID);
    if (!result.ok) {
      say(result.error || 'Invalid key');
      return;
    }

    // 2) Server-side check: key must exist in D1 for this machine.
    //    fail-closed: a first activation REQUIRES the server to confirm the key.
    //    After a key is once confirmed, offline re-activation is allowed via cache.
    const cached = getLicense();
    // hf: which computer (user account + home folder, hashed) — lets the
    // server tell a license copied to another PC from an honest buyer whose
    // internet address changes.
    const serverResult = await apiPost('/api/validate', { mid: MACHINE_ID, key: key, hf: hostFingerprint() || undefined });
    if (serverResult && serverResult.valid === false) {
      const reason = serverResult.reason === 'expired'
        ? 'License expired'
        : serverResult.reason === 'revoked'
        ? 'License revoked — contact @AmharicCaptionPro on Telegram'
        : serverResult.reason === 'shared'
        ? 'This key is used on other computers — contact @AmharicCaptionPro on Telegram'
        : 'Key not recognized — contact @AmharicCaptionPro on Telegram';
      say(reason);
      track('activate_fail');
      return;
    }
    if (serverResult && serverResult.valid === true && serverResult.token) {
      // A successful first activation is not complete until the server has
      // issued a signed lease. Never cache a boolean-only "valid" response.
      const serverExpiry = (serverResult.expiry && /^\d{8}$/.test(String(serverResult.expiry))) ? serverResult.expiry : result.expiry;
      const store = {
        key: key,
        valid: true,
        expiry: serverExpiry,
        activated: Date.now(),
        serverValidated: true,
        token: serverResult.token
      };
      const durable = setLicense(store);
      await assessLicense();
      updateLicenseUI();
      if (!durable) {
        setLicense(Object.assign({}, store, { valid: false, token: null }));
        await assessLicense();
        updateLicenseUI();
        say('Could not save the signed lease to this installation. Check folder permissions and try again.');
        return;
      }
      if (!LICENSED) {
        say('Server returned no valid lease token. Contact support.');
        return;
      }
      const logBox = document.getElementById('logBox');
      if (logBox) logBox.textContent += (logBox.textContent ? '\n' : '') + 'License activated successfully.';
      toast(L('License activated — thank you!'), 'success');
      track('activate_ok');
      return;
    }
    if (serverResult && serverResult.valid === true && !serverResult.token) {
      say('License server is not signing leases. Contact support.');
      return;
    }
    // Server unreachable: only a previously verified signed lease may be reused.
    if (cached && canonicalPanelKey(cached.key) === canonicalPanelKey(key) && cached.token) {
      const store = {
        key: key,
        valid: true,
        expiry: result.expiry,
        serverValidated: true,
        activated: cached.activated || Date.now(),
        token: cached.token
      };
      const durable = setLicense(store);
      await assessLicense();
      updateLicenseUI();
      if (!durable) {
        setLicense(Object.assign({}, store, { valid: false, token: null }));
        await assessLicense();
        updateLicenseUI();
        say('Could not save the cached lease to this installation. Check folder permissions and try again.');
        return;
      }
      if (!LICENSED) {
        say('Cached lease could not be verified.');
        return;
      }
      const logBox = document.getElementById('logBox');
      if (logBox) logBox.textContent += (logBox.textContent ? '\n' : '') + 'License activated (offline, previously verified).';
      return;
    }
    // Not previously verified and server unreachable → refuse (fail-closed)
    if (licStatus) {
      licStatus.textContent = L('Cannot verify license — no connection to the license server. Try again online.');
      licStatus.style.color = 'var(--err)';
    }
  } catch (e) {
    say('Validation error');
  }
}

// Initialize license UI immediately (works in plain browser AND CEP).
(function initLicense() {
  const licBtn = document.getElementById('licenseActivate');
  if (licBtn) licBtn.addEventListener('click', activateLicense);
  const copyBtn = document.getElementById('machineIdCopy');
  const midEl = document.getElementById('machineIdDisplay');
  if (copyBtn && midEl) {
    copyBtn.addEventListener('click', (e) => {
      try {
        const mid = midEl.textContent.trim();
        if (mid && mid !== 'loading…') {
          const ta = document.createElement('textarea');
          ta.value = mid;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          const old = copyBtn.textContent;
          copyBtn.textContent = L('✓ Copied');
          setTimeout(() => { copyBtn.textContent = old; }, 1600);
        }
      } catch (err) { /* ignore */ }
      e.stopPropagation();
    });
  }
  updateLicenseUI();

  // Recompute LICENSED only from a signed lease. Unsigned legacy state is
  // deliberately ignored and must be activated again online. After the local
  // check, make a best-effort online revocation check.
  assessLicense().then(() => {
    updateLicenseUI();
    revalidateLicenseOnline();
    // A stored lease that turned out invalid: show the free-minutes state too.
    if (!LICENSED) refreshTrialFromServer();
  });

  // Free minutes left (best effort — offline the free-minutes box waits).
  const storedLicense = getLicense();
  if (!storedLicense || !storedLicense.token) refreshTrialFromServer();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('focus', () => revalidateLicenseOnline());
  }
})();
// ─────────────────────────────────────────────────────────────────────────────
// End license system
// ─────────────────────────────────────────────────────────────────────────────

const nodeRequire = window.require || (window.cep_node && window.cep_node.require);
if (!nodeRequire) {
  const logBox = document.getElementById('logBox');
  if (logBox && logBox.textContent) {
    logBox.textContent = 'Node.js integration is not enabled. Reinstall the extension so the ' +
      'CEFCommandLine flags take effect, then restart Premiere Pro.';
  }
  throw new Error('CEP Node integration unavailable');
}

const { execFile, spawn } = nodeRequire('child_process');
// 1.95.11: Windows 11 Smart App Control blocks programs without a publisher
// signature - our engine - and has no "Allow" (it can only be turned off).
// Read once at start (on / off / eval / ''), so a blocked run names it.
let SAC_STATE = '';
function checkSmartAppControl() {
  if (process.platform !== 'win32') return;
  try {
    execFile('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy', '/v', 'VerifiedAndReputablePolicyState'],
      { windowsHide: true, timeout: 8000 }, (err, out) => {
        const m = /VerifiedAndReputablePolicyState\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(String(out || ''));
        if (!m) { SAC_STATE = err ? '' : 'off'; return; }
        const v = parseInt(m[1], 16);
        SAC_STATE = v === 1 ? 'on' : v === 2 ? 'eval' : 'off';
      });
  } catch (e) {}
}
setTimeout(checkSmartAppControl, 2500);
function openWindowsSecurity() {
  // Smart App Control lives under App & browser control; an antivirus block
  // is listed (with Allow) in Protection history
  const page = SAC_STATE === 'on' ? 'windowsdefender://appbrowser' : 'windowsdefender://protectionhistory';
  try { spawn('cmd.exe', ['/c', 'start', '', page], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch (e) {}
}
const crypto = nodeRequire('crypto');
const fs = nodeRequire('fs');
const os = nodeRequire('os');
const path = nodeRequire('path');

// --------------------------------------------------------------------------
// Amharic font detection (authoritative, filesystem-backed).
//
// The browser FontFaceSet/canvas probes cannot be trusted inside the embedded
// Chromium used by CEP. Node has real filesystem access, so we scan the OS
// font directories for the candidates instead — deterministic on every rig.
// --------------------------------------------------------------------------

const AMH_FONT_DIRS = (() => {
  if (process.platform === 'win32') {
    return [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts')];
  }
  return [
    '/System/Library/Fonts',
    '/System/Library/Fonts/Supplemental',
    '/Library/Fonts',
    path.join(os.homedir(), 'Library', 'Fonts'),
  ];
})();

// candidate name -> filename substrings that identify it (case-insensitive)
const AMH_FONT_FILES = [
  ['Abyssinica SIL',       ['abyssinica']],
  ['Noto Sans Ethiopic',   ['notosansethiopic', 'noto sans ethiopic']],
  ['Noto Serif Ethiopic',  ['notoserifethiopic', 'noto serif ethiopic']],
  ['Kefa',                 ['kefa']],
  ['Ebrima',               ['ebrima']],
  ['Nyala',                ['nyala']],
  ['Visual Geez Unicode',  ['visualgeez', 'visual geez']],
];

function scanAmharicFontFs() {
  try {
    const found = {}; // name -> { file, dir }
    for (const dir of AMH_FONT_DIRS) {
      let names;
      try { names = fs.readdirSync(dir); } catch (e) { continue; }
      for (const n of names) {
        const low = n.toLowerCase();
        for (const [name, needles] of AMH_FONT_FILES) {
          if (!found[name] && needles.some((nd) => low.includes(nd))) {
            found[name] = { file: n, dir };
          }
        }
      }
    }
    for (const [name] of AMH_FONT_FILES) {
      if (found[name]) {
        const f = found[name];
        return Object.assign({ ok: true, font: name, support: true },
                             { path: path.join(f.dir, f.file), dir: f.dir, file: f.file });
      }
    }
    // No candidate present, but we did scan at least one real dir => trusted.
    return { ok: false, font: null, support: true };
  } catch (e) {
    return { ok: true, font: null, support: false };
  }
}

// Locate the on-disk font file for a specific candidate. Used by the review
// to point libass at the font directory and tell it the family name.
function findAmhFontFile(name) {
  try {
    const rec = AMH_FONT_FILES.find(([n]) => n === name);
    if (!rec) return null;
    const [, needles] = rec;
    for (const dir of AMH_FONT_DIRS) {
      let names;
      try { names = fs.readdirSync(dir); } catch (e) { continue; }
      for (const n of names) {
        const low = n.toLowerCase();
        if (needles.some((nd) => low.includes(nd))) {
          return { file: n, dir, path: path.join(dir, n), family: name };
        }
      }
    }
  } catch (e) {}
  return null;
}

AMH_FONT_FS = scanAmharicFontFs();
// Applied below, after RUNTIME/etc. are declared (renderHealthList reads them).

// --------------------------------------------------------------------------
// Cross-platform runtime resolution.
//
// The panel is self-contained: everything it needs lives in a "runtime"
// folder. On a shipped machine this is bundled INSIDE the extension directory
// as ./runtime (so the whole extension is one folder the user copies).
//
//   <extension>/runtime/
//     bin/ffmpeg[.exe]
//     python/                       <- relocatable python 3.11 + site-packages
//     ethio_srt.py
//     amh_mel.py                    <- standalone numpy mel extractor
//     model/                        <- CTranslate2 int8 (model_meta.json) or ethio-asr
//
// mac/win only differ in the binary names and the python/ffmpeg executables;
// the panel code is identical. In development (no bundled runtime) we fall
// back to the original ~/Documents/amharic-captions location, which keeps
// this repo working on the author's machine.
// --------------------------------------------------------------------------

const IS_WIN   = process.platform === 'win32';
const IS_MAC   = process.platform === 'darwin';
const IS_64BIT = process.arch === 'x64' || process.arch === 'arm64';

// The extension's own folder (folder containing js/ -> the extension root).
// 1.94.34: the extension's own folder = the one holding CSXS/manifest.xml.
// CEP's __dirname is the js/ folder on some installs and the extension root on
// others (pickRuntime always allowed both); taking dirname() blindly gave the
// PARENT of the extension on the owner's Premiere - so one-tap update refused
// ("it shows Download, not Update": runtime/ was not under that folder) and
// After Effects looked for jsx/host_ae.jsx in the wrong place.
const EXT_DIR = (() => {
  const here = __dirname;
  for (const d of [path.dirname(here), here]) {
    try { if (fs.existsSync(path.join(d, 'CSXS', 'manifest.xml'))) return d; } catch (e) {}
  }
  return path.dirname(here);
})();

const DEV_RUNTIME = path.join(os.homedir(), 'Documents', 'amharic-captions');

// Inside After Effects, load the AE implementations of the host entry points
// on top of host.jsx (the manifest's ScriptPath).
// 1.94.33: the AE code is sent as TEXT and evaluated at the script's top level
// (so it is defined for every later call), not read from disk by After
// Effects ($.evalFile): reports from AE 24 and 26 kept saying "ae-code false"
// - the AE code was not there - and a file read inside a call can fail on a
// user folder with non-English letters or land in the wrong scope. The load
// answers "amh-ae-ok" or the exact error and line; every AE call waits for it,
// and a call that finds the AE code missing reloads it and runs once more.
const AE_LOAD = { ok: false, err: '', p: null, tries: 0 };
function aeLoadScript() {
  const src = fs.readFileSync(path.join(EXT_DIR, 'jsx', 'host_ae.jsx'), 'utf8');
  return 'try{eval(' + escJson(src) + ');' +
    '(typeof amharic_getSelectedClip!=="undefined"&&amharic_getSelectedClip.amhAE===true)?"amh-ae-ok":"amh-ae-missing"}' +
    'catch(e){"amh-ae-error: "+e+(e.line?" (line "+e.line+")":"")}';
}
function aeReady(force) {
  if (!IS_AE) return Promise.resolve(true);
  if (AE_LOAD.ok && !force) return Promise.resolve(true);
  if (AE_LOAD.p) return AE_LOAD.p;
  AE_LOAD.tries++;
  AE_LOAD.p = new Promise((resolve) => {
    let script;
    try { script = aeLoadScript(); } catch (e) { AE_LOAD.ok = false; AE_LOAD.err = 'host_ae.jsx could not be read: ' + (e && e.message); resolve(false); return; }
    let done = false;
    const end = (ok, err) => { if (done) return; done = true; clearTimeout(timer); AE_LOAD.ok = ok; AE_LOAD.err = err; resolve(ok); };
    const timer = setTimeout(() => end(false, 'After Effects did not answer the load'), 20000);
    try {
      csi.evalScript(script, (res) => {
        const s = String(res == null ? '' : res);
        if (s === 'amh-ae-ok') end(true, '');
        else if (s === 'amh-ae-missing') end(false, 'loaded, but the After Effects functions are not there');
        else if (s.indexOf('amh-ae-error: ') === 0) end(false, s.slice('amh-ae-error: '.length));
        else end(false, s ? 'unexpected answer: ' + s.slice(0, 120) : 'no answer to the load');
      });
    } catch (e) { end(false, String((e && e.message) || e)); }
  }).then((ok) => { AE_LOAD.p = null; return ok; });
  return AE_LOAD.p;
}
// 1.95.144 Premiere reads jsx/host.jsx (the manifest's ScriptPath) once, when it
// starts. After an update the panel was new and the timeline part stayed the
// old one until Premiere itself was closed. Now each start of the panel puts
// its own host.jsx in place; one that is already this version is left alone.
// It is the page's first host call, and Premiere answers calls in order, so
// everything later runs on it.
function hostLoadScript() {
  const read = (f) => fs.readFileSync(path.join(EXT_DIR, 'jsx', f), 'utf8');
  const src = read('json2.jsx') + '\n' + read('host.jsx').replace(/^#include .*$/m, '');
  const v = escJson(APP_VERSION);
  return 'try{(typeof AMH_HOST_V!=="undefined"&&AMH_HOST_V===' + v + ')?"amh-host-same":(eval(' + escJson(src) + '),AMH_HOST_V=' + v + ',"amh-host-ok")}' +
    'catch(e){"amh-host-error: "+e+(e.line?" (line "+e.line+")":"")}';
}
function loadHostLayer() {
  if (IS_AE) { aeReady(); return; }
  if (IS_APP_MODE()) return;
  try {
    csi.evalScript(hostLoadScript(), (res) => {
      const s = String(res == null ? '' : res);
      if (s.indexOf('amh-host-error: ') === 0) log('The timeline part of the program could not be loaded: ' + s.slice(16) + '. Close Premiere Pro and open it again.');
    });
  } catch (e) {}
}
loadHostLayer();

function isDegradedRuntime(base) {
  try {
    return fs.existsSync(path.join(base, '..', 'DEGRADED_BUILD.txt')) ||
      fs.existsSync(path.join(base, 'DEGRADED_BUILD.txt'));
  } catch (e) { return false; }
}

// Released packages ship the license-relevant modules compiled (1.10.4,
// tools/compile_runtime.py): ethio_srt.pyc instead of ethio_srt.py. Python runs
// either directly. The compiled one wins if a stray .py sits next to it.
function engineFileIn(base, name) {
  const pyc = path.join(base, name + '.pyc');
  return fs.existsSync(pyc) ? pyc : path.join(base, name + '.py');
}

function runtimeComplete(base) {
  if (!base || !fs.existsSync(base)) return false;
  if (!fs.existsSync(engineFileIn(base, 'ethio_srt'))) return false;
  // A shipped, self-contained runtime must include the model, ffmpeg and a
  // python interpreter. (The dev fallback is handled separately below.)
  const degraded = isDegradedRuntime(base);
  const modelOk = fs.existsSync(path.join(base, 'model', 'model_meta.json'))
             || (degraded && fs.existsSync(path.join(base, 'model', 'config.json')))
             || fs.existsSync(path.join(base, 'ethio-asr', 'config.json'))
             || fs.existsSync(path.join(base, 'model_manifest.json'));   // lite: downloaded later
  let binOk = fs.existsSync(path.join(base, 'bin', IS_WIN ? 'ffmpeg.exe' : 'ffmpeg'))
           || fs.existsSync(path.join(base, 'bin', 'ffmpeg'));
  let pyOk = IS_WIN
    ? fs.existsSync(path.join(base, 'python', 'python.exe'))
    : fs.existsSync(path.join(base, 'python', 'bin', 'python3'));
  const featureOk = isDegradedRuntime(base) || (
    fs.existsSync(path.join(base, 'amh_lm.py')) &&
    fs.existsSync(path.join(base, 'amh_lm.json.gz')) &&
    fs.existsSync(path.join(base, 'amh_vad.py')) &&
    fs.existsSync(path.join(base, 'silero_vad.onnx'))
  );
  return modelOk && binOk && pyOk && featureOk;
}

function pickRuntime() {
  // CEP's __dirname is not reliably the same across OSes/builds: it may be the
  // extension root OR the js/ folder. So we probe several candidate "extension
  // root" locations and, for each, look for a complete runtime/ among them.
  const here = (typeof __dirname !== 'undefined' && __dirname) ? __dirname : EXT_DIR;
  const roots = [];
  // If here is .../extensions/com.amharic.captions (root) and also if it is js/
  const dirs = [here, path.dirname(here), path.join(path.dirname(here), 'js'),
                path.join(path.dirname(here), '..')];
  for (const d of dirs) {
    if (!d || roots.indexOf(d) >= 0) continue;
    roots.push(d);
  }
  const seen = {};
  for (const base of roots) {
    if (seen[base]) continue;
    seen[base] = true;
    const cand = path.join(base, 'runtime');
    if (runtimeComplete(cand)) return cand;
  }
  const devRt = path.join(DEV_RUNTIME, 'runtime');
  if (runtimeComplete(devRt)) return devRt;
  // Dev fallback uses the .venv, so it doesn't need bin/ffmpeg.
  if (fs.existsSync(path.join(DEV_RUNTIME, 'ethio_srt.py'))) {
    return DEV_RUNTIME;
  }
  return null;
}

const RUNTIME = pickRuntime();

function runtimePath(...parts) {
  if (!RUNTIME) return path.join.apply(path, parts);
  return path.join.apply(path, [RUNTIME].concat(parts));
}

// FFMPEG: prefer the staged static binary in bin/, else dev Homebrew path.
function resolveFFMPEG() {
  if (RUNTIME) {
    const cand = path.join(RUNTIME, 'bin', IS_WIN ? 'ffmpeg.exe' : 'ffmpeg');
    if (fs.existsSync(cand)) return cand;
  }
  if (RUNTIME === DEV_RUNTIME && !IS_WIN) {
    const devFfmpeg = '/opt/homebrew/bin/ffmpeg';
    return fs.existsSync(devFfmpeg) ? devFfmpeg : null;
  }
  return null;
}
const FFMPEG = resolveFFMPEG();

// PYTHON: bundled runtime has python/; the dev layout has .venv/.
function resolvePython() {
  if (RUNTIME && RUNTIME !== DEV_RUNTIME) {
    if (IS_WIN) {
      const c1 = path.join(RUNTIME, 'python', 'python.exe');
      if (fs.existsSync(c1)) return c1;
    } else {
      const c1 = path.join(RUNTIME, 'python', 'bin', 'python3');
      if (fs.existsSync(c1)) return c1;
    }
  }
  const devPy = path.join(DEV_RUNTIME, '.venv', 'bin', 'python');
  if (fs.existsSync(devPy)) return devPy;
  return path.join(DEV_RUNTIME, '.venv', 'bin', 'python');
}
const PYTHON = resolvePython();

const SCRIPT = RUNTIME ? engineFileIn(RUNTIME, 'ethio_srt') : runtimePath('ethio_srt.py');
// ── Where the model lives ─────────────────────────────────────────────────
// Full packages bundle it in runtime/model. Lite packages ship only
// runtime/model_manifest.json and download the model ONCE into a per-user
// folder outside the extension, so installing an update never deletes it.
// Mirrors amh_model.py resolve(): keep the two in sync.
function modelSharedRoot() {
  if (process.env.AMH_MODEL_HOME) return process.env.AMH_MODEL_HOME;
  if (IS_WIN) return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AmharicCaptions', 'models');
  if (IS_MAC) return path.join(os.homedir(), 'Library', 'Application Support', 'AmharicCaptions', 'models');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'AmharicCaptions', 'models');
}
function fileSize(p) { try { return fs.statSync(p).size; } catch (e) { return -1; } }
const MODEL_MANIFEST = (() => {
  if (!RUNTIME || RUNTIME === DEV_RUNTIME) return null;
  try {
    const m = JSON.parse(fs.readFileSync(runtimePath('model_manifest.json'), 'utf8'));
    return (m && m.id && Array.isArray(m.files)) ? m : null;
  } catch (e) { return null; }
})();
const MODEL_TOTAL_BYTES = MODEL_MANIFEST ? MODEL_MANIFEST.files.reduce((a, f) => a + f.size, 0) : 0;
function sharedModelDir() { return path.join(modelSharedRoot(), MODEL_MANIFEST.id); }
function resolveModelDir() {
  if (!RUNTIME || RUNTIME === DEV_RUNTIME) return runtimePath('ethio-asr');   // dev layout
  const bundled = runtimePath('model');
  if (!MODEL_MANIFEST) return bundled;                                     // full, pre-manifest
  const bin = MODEL_MANIFEST.files.find((f) => f.name === 'model.bin');
  if (fs.existsSync(path.join(bundled, 'model_meta.json')) &&
      (!bin || fileSize(path.join(bundled, 'model.bin')) === bin.size)) return bundled;
  const d = sharedModelDir();
  try {
    const done = JSON.parse(fs.readFileSync(path.join(d, 'complete.json'), 'utf8'));
    if (done.id === MODEL_MANIFEST.id &&
        MODEL_MANIFEST.files.every((f) => fileSize(path.join(d, f.name)) === f.size)) return d;
  } catch (e) {}
  return null;
}
let MODEL_DIR = resolveModelDir();
MODEL_MISSING = MODEL_DIR === null;
if (MODEL_MISSING) MODEL_DIR = sharedModelDir();   // where it will be downloaded


// Where the runtime folder actually is (for the status pill / diagnostics).
const RUNTIME_LABEL = RUNTIME ? RUNTIME : '(not found)';

// Apply the authoritative filesystem font result now that RUNTIME etc. exist.
if (AMH_FONT_FS) applyFontInfo(AMH_FONT_FS);

// Environment passed to the transcription process so it finds the model.
// Child Python must emit UTF-8. On Windows the console code page is often
// cp1252, which cannot encode Amharic and would crash when the transcript is
// printed to stdout. Force UTF-8 for stdout/stderr and locale.
const AMH_ENV = Object.assign({}, process.env, {
  AMH_MODEL_DIR: MODEL_DIR,
  PYTHONIOENCODING: 'utf-8',
  PYTHONUTF8: '1',
  PYTHONUNBUFFERED: '1'
});

const $ = (id) => document.getElementById(id);

const logEl = $('logBox');
function log(msg) {
  const line = typeof msg === 'string' ? msg : String(msg);
  logEl.textContent += (logEl.textContent ? '\n' : '') + line;
  logEl.scrollTop = logEl.scrollHeight;
  // Errors/warnings are the reason the Log box exists — surface them instead of
  // hiding them behind the collapsed disclosure. Success stays quiet.
  if (/^ERROR/i.test(line) || /warning/i.test(line)) {
    const disc = document.getElementById('logDisc');
    if (disc && !disc.classList.contains('open')) disc.classList.add('open');
  }
}
function clearLog() { logEl.textContent = ''; }
// 1.94.51 toast: an outcome the editor must see - it used to go only to the
// collapsed support log ("Nothing to export yet", "No speech detected", a time
// typed wrongly...). info / success / warn go away by themselves (4 s, warn
// 6 s); an error stays until closed. At most three at a time.
function toast(text, kind, action) {
  kind = kind || 'info';
  const box = document.getElementById('toasts');
  if (!box || !text) return null;
  const t = document.createElement('div');
  t.className = 'toast toast-' + kind;
  t.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  const s = document.createElement('span');
  s.className = 'toast-text';
  s.textContent = text;
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'toast-x';
  x.textContent = '✕';
  x.setAttribute('aria-label', L('Close'));
  const close = () => { if (t.parentNode) t.parentNode.removeChild(t); };
  x.addEventListener('click', close);
  t.appendChild(s);
  // 1.95.57 one optional action (e.g. "Change folder")
  if (action && action.label && typeof action.run === 'function') {
    const a = document.createElement('button');
    a.type = 'button';
    a.className = 'toast-act';
    a.textContent = action.label;
    a.addEventListener('click', () => { close(); action.run(); });
    t.appendChild(a);
  }
  t.appendChild(x);
  box.appendChild(t);
  while (box.children.length > 3) box.removeChild(box.children[0]);
  if (kind !== 'error') setTimeout(close, kind === 'warn' ? 6000 : 4000);
  return t;
}
// the support log keeps every line; the editor sees the outcome
function notify(msg, kind) { log(msg); return toast(L(msg), kind); }

let STATUS_EN = '';
function setStatus(state, text) {
  const pill = $('statusPill');
  const txt = $('statusText');
  if (!pill || !txt) return;
  pill.classList.remove('ready', 'busy', 'err');
  if (state) pill.classList.add(state);
  STATUS_EN = text || '';
  txt.textContent = L(STATUS_EN);
  pill.title = txt.textContent;            // a long message: the whole text on hover
}
function setSuccess(text) {
  // Green "ready" pill, but with a concrete outcome so the user sees success
  // without having to open the collapsed Log box.
  setStatus('ready', text || '✓ Done');
}
const BUSY_LOCK = ['srcClip', 'srcWork', 'srcWhole', 'wpc1', 'wpc2', 'wpc3', 'wpc4', 'wpc5', 'fmtH', 'fmtV'];
function setBusy(busy) {
  if (busy) {
    showReportOffer(false);
    hideRunFix();
    WORKER_TAIL = [];
    setStatus('busy', 'working…');
  } else {
    // Keep a freshly-confirmed success pill ("✓ Captions on timeline") instead
    // of immediately overwriting it with the generic "ready" state.
    const pill = $('statusPill');
    const txt = $('statusText');
    const keep = pill && ((pill.classList.contains('ready') && txt && /^✓/.test(txt.textContent)) || pill.classList.contains('err'));
    if (!keep) setStatus('ready', 'ready');
  }
  $('runBtn').disabled = busy;
  // 1.94.51: the source and the options cannot change under a running job
  BUSY_LOCK.forEach((id) => {
    const el = $(id);
    if (!el) return;
    if (busy) { if (el.dataset.busyWas === undefined) el.dataset.busyWas = el.disabled ? '1' : '0'; el.disabled = true; }
    else if (el.dataset.busyWas !== undefined) { el.disabled = el.dataset.busyWas === '1'; delete el.dataset.busyWas; }
  });
  const cancel = $('cancelBtn');
  if (cancel) cancel.style.display = busy ? 'inline-block' : 'none';
  UI_BUSY = !!busy;
  runTips(UI_BUSY);
  syncProgressRow();
}

// ------------------------------------------------------------ evalScript
// Escape U+2028 (LINE SEPARATOR) / U+2029 (PARAGRAPH SEPARATOR) before JSON
// crosses the bridge. ExtendScript parses inbound JSON with `eval(...)` (see
// panel/jsx/json2.jsx), and ES3/ES5 treats those two code points as string
// terminators — a payload containing either would splice/terminate the string
// literal (classic injection; also breaks any filename/path that contains one).
// escJ() is safe in BOTH JS string literals and JSON.parse, so it is applied
// to every outbound payload serialized into the JSX envelope.
function escJson(s) {
  const j = JSON.stringify(s);
  return j === undefined ? 'null'
    : String(j).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
// Asked only after a host call came back empty: plain ES3, no JSON / helper
// dependency, every step guarded — it must answer even when our code is broken.
const HOST_PROBE_JSX = '(function(){var s=[];' +
  'try{s.push("app "+app.version);}catch(e){s.push("app ?");}' +
  'try{s.push("json "+typeof JSON);}catch(e){}' +
  'try{s.push("helpers "+typeof amhGuard);}catch(e){}' +
  'try{s.push("ae-code "+(typeof amharic_getSelectedClip!=="undefined"&&amharic_getSelectedClip.amhAE===true));}catch(e){}' +
  'try{var p=app.project;s.push("project "+(p?"open":"none"));' +
  'if(p&&p.activeItem){s.push("active "+(p.activeItem.typeName||"item"));}else{s.push("active none");}}catch(e){s.push("project ? "+e);}' +
  'return s.join(", ");})()';

let EVAL_INFLIGHT = 0;               // 1.94.31: Premiere calls running now (follow waits for 0)
function evalScript(jsx, timeoutMs) {
  if (!IS_AE) return evalScriptRaw(jsx, timeoutMs);
  const wrapped = aeHostCall(jsx,
    path.join(EXT_DIR, 'jsx', 'host.jsx').replace(/\\/g, '/'),
    path.join(EXT_DIR, 'jsx', 'host_ae.jsx').replace(/\\/g, '/'));
  // the AE code was not active, so the call did not run: load it again, try once more
  const missing = (r) => !!(r && r.ok === false &&
    (/did not load/.test(String(r.error || '')) || (/^No result from/.test(String(r.error || '')) && /ae-code false/.test(String(r.error || '')))));
  return aeReady().then(() => evalScriptRaw(wrapped, timeoutMs)).then((r) => {
    if (!missing(r)) return r;
    return aeReady(true).then((ok) => (ok ? evalScriptRaw(wrapped, timeoutMs) : r)).then((r2) => {
      if (r2 && r2.ok === false && AE_LOAD.err && String(r2.error || '').indexOf('[AE code:') < 0) {
        r2.error = String(r2.error || '') + ' [AE code: ' + AE_LOAD.err + ']';
      }
      return r2;
    });
  });
}
function evalScriptRaw(jsx, timeoutMs) {
  EVAL_INFLIGHT++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      EVAL_INFLIGHT = Math.max(0, EVAL_INFLIGHT - 1);
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, error: HOST_NAME + ' script timed out' }), timeoutMs || 20000);
    try {
      csi.evalScript(jsx, (result) => {
        const failed = result === 'EvalScript error.';
        if (typeof result === 'string' && result.length > 0 && !failed) {
          try { finish(JSON.parse(result)); }
          catch (e) { finish({ ok: true, _raw: result }); }
        } else {
          // An empty answer (or CEP's bare "EvalScript error.") hides the
          // cause. Ask the host what it can see, so the customer's screenshot
          // says why (seen: After Effects on a Mac, Work Area, right after the load-error fix).
          const what = failed ? 'script error in ' + HOST_NAME : 'No result from ' + HOST_NAME;
          try {
            csi.evalScript(HOST_PROBE_JSX, (probe) => finish({ ok: false,
              error: what + ' (' + (probe && probe !== 'EvalScript error.' ? probe : 'the host did not answer a test either') + ')' }));
          } catch (e) { finish({ ok: false, error: what }); }
        }
      });
    } catch (e) {
      finish({ ok: false, error: String(e && e.message || e) });
    }
  });
}

function findFootage()      { return evalScript('amharic_findFootage()'); }
function importCaptions(srtPath, startSeconds, baseName) {
  const font = (AMH_FONT && AMH_FONT.font) || '';
  const args = escJson({ srtPath, startSeconds: startSeconds || 0, baseName: baseName || '', font });
  // After Effects writes one Source Text keyframe per cue; a long karaoke
  // run can take well over the default 20 s.
  return evalScript('amh_importCaptions(' + escJson(args) + ')', IS_AE ? 180000 : 20000);
}
function getSelectedClip()  { return evalScript('amharic_getSelectedClip()'); }
function getSequenceInfo(all) {
  return evalScript('amharic_getSequenceInfo(' + (all ? 'true' : 'false') + ')');
}
function seekPlayhead(seconds) {
  return evalScript('amharic_seekPlayhead(' + escJson(String(seconds)) + ')');
}

function runDiagnostics() {
  clearLog();
  if (IS_AE) log('After Effects code: ' + (AE_LOAD.ok ? 'loaded' : 'NOT loaded' + (AE_LOAD.err ? ' — ' + AE_LOAD.err : '')) + ' (load tries: ' + AE_LOAD.tries + ')');
  log('Dumping project media tree…');
  return evalScript('amharic_diag()');
}

// ------------------------------------------------------------- settings
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('amh.settings') || '{}');
    return s;
  } catch (e) { return {}; }
}
// 1.94.23 smooth joins: a 30 ms fade out / in at every cut (no click).
// 1.94.24: on by default - checked in Premiere 2026 (Run diagnostics >
// "Smooth joins": ready, all keyframe functions there). Setting cutFades:
// false switches it off.
function cutFadesOn() { try { return loadSettings().cutFades !== false; } catch (e) { return true; } }
// 1.94.27 keep music: music / ambience under a cut plays on (only picture and
// the voice are cut). 1.94.30: on by default - checked in Premiere 2026 by the
// owner (music one piece, plays smoothly across the cuts). "Cut it too" = false.
function cutKeepMusic() { try { return loadSettings().cutKeepMusic !== false; } catch (e) { return true; } }
function logMusic(r) {
  if (r && (r.musicKept || r.musicError)) log('🎵 Music kept playing at ' + (r.musicKept || 0) + ' cut(s)' + (r.musicError ? ' — ' + r.musicError : ''));
}
function saveSettings(over) {
  const s = loadSettings();
  for (const k in over) s[k] = over[k];
  try { localStorage.setItem('amh.settings', JSON.stringify(s)); } catch (e) {}
  return s;
}

let SOURCE = 'clip';
let CAP = 'words';   // same default as the HTML and applySettings()
let GROUP_SIZE = 3;
// Video shape → caption length: horizontal keeps the standard 42-letter
// subtitle line; vertical (TikTok / Reels / Shorts) needs short captions.
const FORMAT_CHARS = { h: 42, v: 22 };
let FORMAT = 'h';
let MAX_CHARS = FORMAT_CHARS.h;
// 1.95.55 the shape follows the open sequence / comp: it was a sticky choice,
// so yesterday's TikTok gave today's YouTube video 22-letter captions (seen in
// a Premiere job: a 16:9 sequence, "Vertical · TikTok" still lit). A shape the
// editor picks by hand stays for frames of that shape.
let FMT_PICKED = '';                 // '<frame kind>:<shape>' the editor chose by hand
function frameKind(w, h) { return w > h * 1.2 ? 'wide' : (h > w * 1.2 ? 'tall' : 'square'); }
function setFormat(f, save) {
  FORMAT = f === 'v' ? 'v' : 'h';
  MAX_CHARS = FORMAT_CHARS[FORMAT];
  document.querySelectorAll('#fmtSeg button').forEach((b) => b.classList.toggle('active', b.dataset.fmt === FORMAT));
  if (save) saveSettings({ format: FORMAT, chars: MAX_CHARS });
}
async function followShape() {
  if (IS_APP_MODE()) return null;
  try {
    const fr = await evalScript('amharic_getFrame()');
    if (!fr || !fr.ok || !(fr.width > 0 && fr.height > 0)) return null;
    const kind = frameKind(fr.width, fr.height);
    FMT_FRAME = kind;
    const want = kind === 'wide' ? 'h' : 'v';
    if (FMT_PICKED === kind + ':' + FORMAT) return FORMAT;   // the editor's own pick for this kind of frame
    if (want !== FORMAT) { setFormat(want, true); log('Video shape follows the sequence: ' + (want === 'v' ? 'Vertical' : 'Horizontal') + ' (' + fr.width + '×' + fr.height + ').'); }
    return FORMAT;
  } catch (e) { return null; }
}
let FMT_FRAME = '';                  // the kind of frame last seen
let cancelRequested = false;
let lastSrtPath = null;
let lastCues = [];
let activeChild = null;

// Stable folder for placed caption SRTs, the same for every customer and
// chosen automatically (never prompted). Premiere keeps a file link to the
// imported caption SRT — deleting it makes Premiere ask to "Locate file"
// (both right after adding the captions and every time the project reopens).
// So placed SRTs live here permanently instead of a temp dir that gets wiped.
// Documents (not Desktop) so customer desktops stay clean.
// AMH_CAPTIONS_DIR: tests point this at a temporary folder (they once filled
// the owner's real Documents/AmharicCaptions and his 🕘 Recent list, 1.16.18).
const USER_CAPTIONS_DIR = (typeof process !== 'undefined' && process.env && process.env.AMH_CAPTIONS_DIR) ||
  path.join(os.homedir(), 'Documents', 'AmharicCaptions');
// 1.94.74: the old styled caption files no sequence uses any more, in two
// steps. (1) An item in the "Amharic Captions" bin that NO sequence of the
// open project uses (Premiere checks every sequence; fail closed) leaves the
// bin - harmless: nothing uses it, and the saved project keeps it until the
// editor saves. (2) Its FILE is deleted only when the SAVED project on disk no
// longer names it (saved after step 1) - closing without saving keeps every
// file the saved project needs. A project never saved: nothing on disk can
// name it, it goes at once. Only amhstyle_*.mov in our captions folder; a file
// Premiere still holds is tried next time. (Measured in the owner's Premiere:
// a saved project names every bin item, used or not.)
// 1.95.122 (found live): Ctrl+Z after a change first undid this clean-up, and
// then Premiere asked for missing media - the old captions it went back to were
// deleted already. An old caption now stays a whole day, in the bin and on
// disk, so Premiere's own Undo always finds it. Only when they take more than
// KEEP_BYTES do the oldest go sooner (a full disk stops the editor completely).
let CLEAN_OLD_BUSY = false;
const KEEP_MS = 24 * 3600 * 1000;
const KEEP_BYTES = 4 * 1024 * 1024 * 1024;
// the day counts from when a caption was REPLACED (first seen unused), not from
// when it was drawn: one placed last week and changed today must stay too
function oldEnough(items) {
  const now = Date.now(), was = loadSettings().oldCaptionsSeen || {}, seen = {}, young = [], go = [];
  items.forEach((it) => {
    const at = Number(was[it.name]) || now;
    seen[it.name] = at;
    let size = -1;
    try { size = fs.statSync(String(it.path)).size; } catch (e) {}
    if (size < 0 || now - at > KEEP_MS) go.push(it); else young.push({ it, at, size });
  });
  saveSettings({ oldCaptionsSeen: seen });
  let kept = 0;
  young.sort((a, b) => b.at - a.at).forEach((y) => { kept += y.size; if (kept > KEEP_BYTES) go.push(y.it); });
  return go;
}
const STYLED_FILE = /^amhstyle_[^\/:]+\.mov$/i;
function savedProjectText(pp) {
  if (!pp) return null;
  try {
    const buf = fs.readFileSync(pp);
    try { return nodeRequire('zlib').gunzipSync(buf).toString('utf8'); } catch (e) { return buf.toString('utf8'); }
  } catch (e) { return null; }
}
function inCaptionsDir(p) {
  try { return path.resolve(path.dirname(String(p))).toLowerCase() === path.resolve(ensureCaptionsDir()).toLowerCase(); } catch (e) { return false; }
}
function oursToDelete(p) {
  const b = path.basename(String(p || ''));
  return !!p && inCaptionsDir(p) && STYLED_FILE.test(b) && !/^amhstyle_livepreview/i.test(b);
}
// After a change on the timeline the old files are cleared once the editor has
// paused: Premiere does one thing at a time, and clearing in the middle of the
// next change made that change about 1.4 s slower (measured in Premiere).
const CLEAN_IDLE_MS = 12000;
let CLEAN_OLD_TIMER = 0;
function cleanOldSoon() {
  clearTimeout(CLEAN_OLD_TIMER);
  CLEAN_OLD_TIMER = setTimeout(() => {
    CLEAN_OLD_TIMER = 0;
    if (INSP.busy || INSP.timer || QFIX.busy) { cleanOldSoon(); return; }
    cleanOldCaptionFiles();
  }, CLEAN_IDLE_MS);
}
async function cleanOldCaptionFiles() {
  if (IS_AE || IS_APP_MODE() || CLEAN_OLD_BUSY) return 0;
  CLEAN_OLD_BUSY = true;
  let n = 0, bytes = 0;
  // true = gone (or never ours / already gone); false = keep trying
  const del = (p) => {
    if (!oursToDelete(p)) return true;
    try { if (!fs.existsSync(p)) return true; const sz = fs.statSync(p).size; fs.unlinkSync(p); n++; bytes += sz; return true; } catch (e) { return false; }
  };
  // a file waits until the saved project (if any) no longer names it
  const settle = (list) => list.filter((it) => {
    if (!it || !it.p) return false;
    if (it.prj) {
      const saved = savedProjectText(it.prj);
      if (saved === null || saved.indexOf(path.basename(it.p)) >= 0) return true;    // not saved since / unreadable: wait
    }
    return !del(it.p);
  });
  try {
    let pend = settle((loadSettings().oldCaptionsPending || []).filter((it) => it && typeof it === 'object'));
    const r = await hostCall('amh_unusedStyledItems', {});
    if (r && r.ok && r.complete && Array.isArray(r.items) && r.items.length) {
      const names = oldEnough(r.items.filter((it) => it && STYLED_FILE.test(String(it.name)) && oursToDelete(it.path) &&
        path.basename(String(it.path)) === String(it.name))).map((it) => String(it.name));
      if (names.length) {
        const d = await hostCall('amh_dropStyledItems', { names });
        if (d && d.ok && Array.isArray(d.dropped) && d.dropped.length) {
          const prj = String(r.projectPath || '');
          pend = pend.concat(settle(d.dropped.filter((it) => it && it.path).map((it) => ({ p: String(it.path), prj }))));
        }
      }
    }
    const seen = {};
    pend = pend.filter((it) => { const k = String(it.p).toLowerCase(); if (seen[k]) return false; seen[k] = 1; return true; });   // 1.94.76: each file once
    saveSettings({ oldCaptionsPending: pend.slice(-300) });
    return n;
  } catch (e) { return n; } finally {
    CLEAN_OLD_BUSY = false;
    if (n) log('🧹 ' + L('Removed ' + n + ' old caption file(s) no sequence uses any more') + ' (' + (bytes / 1048576).toFixed(1) + ' MB).');
  }
}
function ensureCaptionsDir() {
  try {
    fs.mkdirSync(USER_CAPTIONS_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(USER_CAPTIONS_DIR, 0o700);
  } catch (e) {}
  return USER_CAPTIONS_DIR;
}

function applySettings() {
  const s = loadSettings();
  SOURCE = s.source || 'clip';
  CAP = s.cap || 'words';
  GROUP_SIZE = s.group || 3;
  // 1.94.5: a new editor starts with 3 words per caption (one word flashing
  // was hard to read: 27 s of talk = 53 captions) — 1.94.6: in Premiere and
  // After Effects too (a caption track of single words)
  if (!s.cap) CAP = 'grouped';
  // Old settings stored a raw number; 25 or fewer meant short captions.
  FORMAT = s.format === 'v' || s.format === 'h' ? s.format : ((s.chars && s.chars <= 25) ? 'v' : 'h');
  MAX_CHARS = FORMAT_CHARS[FORMAT];
  // 1.94.5: and with a real caption style — Plain is captions for another
  // editor (.srt), so a new Studio editor's exported video had NO captions
  // (earlier Studios saved Plain for everyone: Plain counts only when the
  // editor tapped it — plainChosen)
  // 1.94.35 (UI audit: a first Premiere result was Premiere's grey captions):
  // Premiere / After Effects start on the same strong look as the Studio too.
  // Only a look never picked changes - an editor who chose Plain keeps Plain.
  STYLE = LOOK_LIST.indexOf(lookId(s.style)) >= 0 && !studioUnchosenPlain(s.style) ? lookId(s.style) : STUDIO_FIRST_STYLE;
  document.querySelectorAll('#srcSeg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.src === SOURCE);
  });
  document.querySelectorAll('#capSeg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.cap === CAP);
  });
  $('groupSize').value = GROUP_SIZE;
  document.querySelectorAll('#fmtSeg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.fmt === FORMAT);
  });
}

// ----------------------------------------------------------------- SRT
// parseSrt / formatSrtTs / cleanCueLines / *TextFromCues live in js/core.js
// (pure, unit-tested). writeSrt / writeVtt below only add disk I/O + state.
function writeSrt(outPath) {
  fs.writeFileSync(outPath, srtTextFromCues(lastCues), { encoding: 'utf8', mode: 0o600 });
  lastSrtPath = outPath;
  return outPath;
}

function writeVtt(outPath) {
  fs.writeFileSync(outPath, vttTextFromCues(lastCues), { encoding: 'utf8', mode: 0o600 });
  lastSrtPath = outPath;
  return outPath;
}

// ----------------------------------------------------------- extraction
// Light audio cleanup for noisy/music backgrounds: high-pass removes rumble,
// low-pass kills hiss above speech range, afftdn reduces stationary noise.
// Keeps speech intact but stops background content confusing the ASR.
const AUDIO_CLEAN_FILTER = 'highpass=f=80,lowpass=f=7500,afftdn=nf=-25';

// Extract a timeline clip's trimmed source audio to a 16k mono wav via ffmpeg.
function protectTempFile(filePath) {
  try { if (filePath) fs.chmodSync(filePath, 0o600); } catch (e) {}
}

function extractAudio(clip, wav) {
  return new Promise((resolve, reject) => {
    // -ss BEFORE -i = fast input seek (jumps to the keyframe, then we use
    //  -ss 0 -t for frame-accurate position) — decodes far less for clips
    //  deep in long files. -vn -sn skips decoding video/subtitle streams we
    //  discard anyway (~15-30% faster on video files).
    const pre = ['-v', 'error', '-y', '-ss', String(clip.sourceIn || 0)];
    const post = ['-ss', '0'];
    if (clip.duration > 0) post.push('-t', String(clip.duration));
    post.push('-vn', '-sn', '-af', AUDIO_CLEAN_FILTER, '-ac', '1', '-ar', '16000', wav);
    // Track as the active child so Cancel kills the ffmpeg mid-extraction.
    activeChild = execFile(FFMPEG, pre.concat(['-i', clip.sourcePath], post), { timeout: 30 * 60 * 1000 }, (err) => {
      activeChild = null;
      if (err) {
        try { fs.unlinkSync(wav); } catch (e) {}
        reject(new Error('ffmpeg failed for ' + clip.name + ': ' + (err.message || err)));
      } else {
        protectTempFile(wav);
        resolve();
      }
    });
  });
}

// --------------------------------------------------------- transcription
// Extract the full-transcript blocks from a python stdout stream.
function extractTranscripts(stdout) {
  const transcripts = [];
  const lines = String(stdout || '').split('\n');
  let inBlock = false;
  let buf = [];
  for (const ln of lines) {
    if (ln.indexOf('--- full transcription ---') === 0) { inBlock = true; buf = []; continue; }
    if (ln.indexOf('[info]') === 0 || ln.indexOf('[batch]') === 0) {
      if (inBlock) { transcripts.push(buf.join('\n').trim()); inBlock = false; }
      continue;
    }
    if (inBlock) buf.push(ln);
  }
  if (inBlock) transcripts.push(buf.join('\n').trim());
  return transcripts;
}

function pyFlags() {
  const f = [];
  if (CAP === 'words') f.push('--words');
  else f.push('--group', String(GROUP_SIZE));
  f.push('--max-chars', String(MAX_CHARS));
  return f;
}

const WARM_TRANSPORT_ERRS = new Set(['worker error', 'worker exited', 'worker write failed']);

// A native extension (numpy, ctranslate2, onnxruntime) that cannot
// load its compiled DLL crashes the worker at import time with this signature.
// In the field the cause is almost always a security app (antivirus) that
// quarantined or deleted an engine file, a download that was not fully
// unzipped, or a missing Visual C++ runtime — never anything the editor did.
// Flag it so the one-line failure names the real fix (whitelist + reinstall)
// instead of a generic "engine stopped unexpectedly".
const DLL_ERROR_RE = /DLL load failed|Importing the numpy C-extensions failed|ImportError:\s*Error importing numpy/i;
let workerDllError = false;
function noteWorkerStderr(line) {
  if (workerDllError || !DLL_ERROR_RE.test(line)) return;
  workerDllError = true;
  // English in the Log on purpose (support reads it); the customer-facing line
  // under Generate is translated by humanError().
  log('HINT: A security app (antivirus) most likely blocked or deleted an engine');
  log('      file, or the download was not fully unzipped. Add this folder to your');
  log('      antivirus exclusions, then run Install.cmd again and restart Premiere:');
  log('      ' + EXT_DIR);
}

// --------------------------------------------------------------------------
// Warm ASR worker: ONE long-lived Python process keeps the model loaded.
// Requests are JSON lines on stdin; replies (and per-clip progress) are JSON
// lines on stdout tagged with the same id. Falls back to one-shot mode below
// if the server cannot start.
// --------------------------------------------------------------------------
const WARM_IDLE_MS = 20 * 60 * 1000; // kill the worker after 20 min idle
// Per-request watchdog (worker hung): fires only after this long WITHOUT any
// output from the worker. The engine reports progress every window (10-30 s
// even on a slow laptop), so a long video on a slow computer is never cut off
// — only a worker that has gone silent is.
const WARM_SEND_TIMEOUT_MS = 20 * 60 * 1000;
let warmChild = null;
let warmReady = false;
let warmIdleTimer = null;
let warmSeq = 0;
const warmPending = new Map(); // id -> {resolve, reject, onProgress}

function warmStart() {
  if (warmChild && !warmChild.killed) return true;
  let child;
  try {
    child = spawn(PYTHON, [SCRIPT, '--server'], {
      env: AMH_ENV,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  } catch (e) { return false; }
  // Assign BEFORE attaching handlers so the exit/error guards can compare
  // identity: a stale 'exit' from a previous child must never null a newer one.
  warmChild = child;
  warmReady = false;
  child.stdout.setEncoding('utf8');
  let buf = '';
  child.stdout.on('data', (d) => {
    warmBeat();
    buf += d;
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) warmOnLine(line);
      nl = buf.indexOf('\n');
    }
  });
  // ALWAYS drain stderr. An unread pipe fills in seconds (64KB) and then the
  // worker BLOCKS on its next write — a silent deadlock that looks like the
  // worker "hung" on a transcription. Log every line so crashes surface in the
  // panel log instead of vanishing.
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    warmBeat();
    // Split: a single chunk can carry several lines, and progress lines must
    // be consumed individually rather than logged as one blob.
    String(d).split('\n').forEach((raw) => {
      const t = raw.trim();
      if (!t) return;
      if (consumeProgressLine(t)) return;
      noteWorkerStderr(t);
      noteEngineLine(t);
      log('[worker] ' + t);
    });
  });
  child.on('error', () => { if (warmChild === child) warmDiscard('worker error'); });
  child.on('exit', () => { if (warmChild === child) warmDiscard('worker exited'); });
  return true;
}

function warmDiscard(reason) {
  try { if (warmChild) warmChild.kill(); } catch (e) {}
  warmChild = null;
  warmReady = false;
  const rejectReason = cancelRequested ? new Error('Cancelled') : new Error(reason);
  for (const [, p] of warmPending) {
    if (p.timer) clearTimeout(p.timer);
    try { p.reject(rejectReason); } catch (e) {}
  }
  warmPending.clear();
}

function warmOnLine(line) {
  let msg = null;
  try { msg = JSON.parse(line); } catch (e) { return; }
  if (msg.type === 'ready') { warmReady = true; return; }
  if (typeof msg.id !== 'number') return;
  const p = warmPending.get(msg.id);
  if (!p) return;
  if (msg.type === 'prog' && p.onProgress) { p.onProgress(msg); return; }
  if ('ok' in msg) {
    warmPending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (cancelRequested) { p.reject(new Error('Cancelled')); return; }
    if (msg.ok) p.resolve(msg); else p.reject(new Error(msg.error || 'Worker error'));
  }
}

function warmSend(req) {
  // 1.77.2: the worker can exit while the free minutes are being checked
  // (the await between warmStart() and here). Writing to it then threw
  // "Cannot read property 'stdin' of null" and the job failed (problem
  // report, Premiere, 33 clips). A gone worker is a transport error: the
  // caller falls back to the one-shot engine.
  if (!warmChild || !warmChild.stdin || warmChild.killed) return Promise.reject(new Error('worker exited'));
  req.id = ++warmSeq;
  return new Promise((resolve, reject) => {
    const p = { resolve, reject, onProgress: req.onProgress, timer: null };
    warmPending.set(req.id, p);
    if (warmIdleTimer) { clearTimeout(warmIdleTimer); warmIdleTimer = null; }
    // Hardware watchdog for a silently-stuck worker. A legit transcription of
    // the longest clips is far under this; if it fires the worker is hung (a
    // deadlock we no longer let happen, but a hard clamp beats an eternal
    // spinner). The worker is discarded afterward — a stuck process can't be
    // trusted to answer the next request.
    p.onTimeout = () => {
      warmPending.delete(req.id);
      const err = new Error('worker timeout');
      warmDiscard('worker timeout');
      reject(err);
    };
    p.timer = setTimeout(p.onTimeout, WARM_SEND_TIMEOUT_MS);
    try {
      const ok = warmChild.stdin.write(JSON.stringify(req) + '\n');
      if (!ok) setImmediate(warmDiscard, 'worker write failed');
    } catch (e) { warmPending.delete(req.id); if (p.timer) clearTimeout(p.timer); reject(e); }
  });
}

// Any output from the worker proves it is alive: restart every pending
// request's watchdog.
function warmBeat() {
  for (const [, p] of warmPending) {
    if (!p.onTimeout) continue;
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(p.onTimeout, WARM_SEND_TIMEOUT_MS);
  }
}

function warmIdleKill() {
  // Idle GC: no requests can be pending (it only fires 20 min after the LAST
  // activity), but be defensive and settle them rather than leaving promises
  // hanging on a dead worker.
  if (warmPending.size > 0) { warmDiscard('idle shutdown'); return; }
  if (warmChild && !warmChild.killed) { try { warmChild.kill(); } catch (e) {} }
  warmChild = null;
  warmReady = false;
}
// Idle GC so a warm python doesn't linger forever after the user stops using
// the panel. Killed only after 20 min of NO transcription activity.
function warmTouch() {
  if (warmIdleTimer) clearTimeout(warmIdleTimer);
  warmIdleTimer = setTimeout(warmIdleKill, WARM_IDLE_MS);
}

// Always reap the warm worker AND any in-flight child when the panel closes.
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('beforeunload', () => {
    try { if (warmChild && !warmChild.killed) warmChild.kill(); } catch (e) {}
    try { if (activeChild && !activeChild.killed) activeChild.kill(); } catch (e) {}
    warmChild = null;
    activeChild = null;
  });
}

// --------------------------------------------------------------------------
// Transcript cache: skip re-transcribing the exact same (source, range, style).
// Keyed on media path + trim + caption style + model dir + file size + mtime,
// so edited files and caption-style changes invalidate naturally.
// --------------------------------------------------------------------------
const CACHE_FILE = process.env.AMH_CACHE_FILE || path.join(os.tmpdir(), 'amh_transcript_cache.json');
let transcriptCache = null;

function cacheLoad() {
  if (transcriptCache) return transcriptCache;
  try {
    transcriptCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) || {};
  } catch (e) { transcriptCache = {}; }
  return transcriptCache;
}
function cacheSave() {
  const tmp = CACHE_FILE + '.tmp-' + process.pid + '-' + Date.now();
  try {
    fs.writeFileSync(tmp, JSON.stringify(transcriptCache), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) {}
    try { fs.renameSync(tmp, CACHE_FILE); }
    catch (e) { fs.copyFileSync(tmp, CACHE_FILE); fs.unlinkSync(tmp); }
    try { fs.chmodSync(CACHE_FILE, 0o600); } catch (e) {}
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (cleanupError) {}
  }
}

// Lazy engine-version hash — includes mtimes of the shipped Python scripts
// + the bundled word-LM data, so any code/data change to the decode path
// (ethio_srt / ctc_beam / amh_correct / amh_vad / amh_lm) busts cached results.
let _engineHash = null;
function engineHash() {
  if (_engineHash) return _engineHash;
  const h = crypto.createHash('sha1');
  for (const f of ['ethio_srt.py', 'ctc_beam.py', 'amh_correct.py', 'amh_decode.py', 'amh_vad.py', 'amh_lm.py', 'amh_lm.json.gz', 'amh_wordlm.py', 'amh_words.lm']) {
    try {
      const base = RUNTIME || DEV_RUNTIME;
      const p = f === 'ethio_srt.py' ? engineFileIn(base, 'ethio_srt') : path.join(base, f);
      h.update(f + ':' + Math.floor(fs.statSync(p).mtimeMs));
    } catch (e) { h.update(f + ':x'); }
  }
  _engineHash = h.digest('hex').slice(0, 8);
  return _engineHash;
}

function cacheKey(sourcePath, range, offset) {
  const h = crypto.createHash('sha1');
  h.update(sourcePath);
  if (range) {
    h.update(':' + String(range.sourceIn || 0));
    h.update(':' + String(range.duration || 0));
  }
  h.update(':' + CAP + ':' + GROUP_SIZE + ':' + MAX_CHARS);
  h.update(':' + engineHash() + ':' + MODEL_DIR);
  h.update(':' + String(offset || 0));
  try {
    const st = fs.statSync(sourcePath);
    h.update(':' + st.size + ':' + Math.floor(st.mtimeMs));
  } catch (e) {}
  return h.digest('hex').slice(0, 24);
}

// Per-clip cache key for one batch item. Same dimensions as cacheKey() so a
// clip transcribed alone shares the entry with the batch path — an edit then
// re-transcribes ONLY the clips whose key actually changed.
function clipCacheKey(it) {
  return cacheKey(it.sourcePath, { sourceIn: it.sourceIn, duration: it.duration }, it.offset);
}

// Canonical SRT serializer. Keep every output path on core.js so speaker
// labels cannot diverge between cache files, exports, and Premiere placement.
function srtFromCues(cues) {
  return srtTextFromCues(cues);
}

// Items whose timeline window overlaps another item's. Per-clip caching is
// UNSOUND for these: when two clips play at once (dialogue + music bed, a
// J-cut, B-roll audio over an interview, a duplicated safety track) a cue's
// start time cannot identify which clip produced it.
//
// Left unhandled this duplicates captions, which a customer sees directly:
// attributeCues() gives every overlapping cue to the FIRST item, so the second
// item caches nothing; an empty entry reads back as a cache MISS, so next run
// it is transcribed again while the first item replays the same cues from
// cache. Run 1 yields 3 captions, run 2 yields 6 — see tools/test/test_panel_dom.js
// "work area: overlapping clips must not duplicate captions on re-run".
//
// Overlapping items therefore neither READ nor WRITE the cache: they are
// re-transcribed every run. That costs time on sequences with a music bed,
// but it is always correct, and non-overlapping clips still cache normally.
function overlappingItems(items) {
  const bad = new Set();
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    const aStart = a.offset || 0;
    const aEnd = aStart + (a.duration || 0);
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      const bStart = b.offset || 0;
      const bEnd = bStart + (b.duration || 0);
      // Touching end-to-start is not an overlap; a shared instant is fine.
      if (aStart < bEnd && bStart < aEnd) { bad.add(a); bad.add(b); }
    }
  }
  return bad;
}

// Map freshly-transcribed cues back to their source item. For items with
// disjoint timeline ranges a cue belongs to the item whose [offset,
// offset+duration] window holds its start (nearest item if none does).
// Overlapping items are excluded from caching by overlappingItems() above, so
// their attribution here is best-effort and only affects the current run,
// where every cue is written out exactly once regardless of attribution.
function attributeCues(cues, items) {
  const byItem = new Map();
  for (const it of items) byItem.set(it, []);
  for (const cue of cues) {
    let pick = items[0] || null;
    let best = Infinity;
    for (const it of items) {
      const o = it.offset || 0;
      const d = it.duration || 0;
      if (cue.start >= o - 0.05 && cue.start <= o + d + 0.5) { pick = it; best = 0; break; }
      const dist = Math.min(Math.abs(cue.start - o), Math.abs(cue.start - (o + d)));
      if (dist < best) { best = dist; pick = it; }
    }
    if (pick) byItem.get(pick).push(cue);
  }
  return byItem;
}

// Doubtful-word marks from the engine (<srt>.doubt.json, keyed by SRT cue
// number): the words the model was unsure of, shown in orange in the review
// so the editor checks those first. Missing/broken file = no marks.
// Exact word times from the engine (<srt>.words.json, 1.16.26, keyed by SRT
// cue number): ✂ and 🔍 land on the word itself. Missing file = estimated.
function withWordTimes(cues, srtPath) {
  let d = null;
  try { d = JSON.parse(fs.readFileSync(srtPath + '.words.json', 'utf8')); } catch (e) { d = null; }
  if (!d || typeof d !== 'object') return cues;
  return cues.map((c, i) => {
    const w = d[String(i + 1)];
    return Array.isArray(w) && w.length ? Object.assign({}, c, { wt: w }) : c;
  });
}
function withDoubts(cues, srtPath) {
  cues = withWordTimes(cues, srtPath);
  let d = null;
  try { d = JSON.parse(fs.readFileSync(srtPath + '.doubt.json', 'utf8')); } catch (e) { d = null; }
  if (!d || typeof d !== 'object') return cues;
  return cues.map((c, i) => {
    const w = d[String(i + 1)];
    return Array.isArray(w) && w.length ? Object.assign({}, c, { doubt: w.map(String) }) : c;
  });
}

function cacheLookup(key) {
  const c = cacheLoad()[key];
  if (!c || !c.srt) return null;
  let cues = [];
  try { cues = normalizeCues(parseSrt(c.srt)); } catch (e) { cues = []; }
  if (!cues.length) return null;
  if (Array.isArray(c.doubts) && c.doubts.length === cues.length) {
    cues = cues.map((q, i) => (c.doubts[i] && c.doubts[i].length ? Object.assign({}, q, { doubt: c.doubts[i] }) : q));
  }
  // 1.74: the exact word times too (without them ✂ cut by an estimate)
  if (Array.isArray(c.wts) && c.wts.length === cues.length) {
    cues = cues.map((q, i) => (Array.isArray(c.wts[i]) && c.wts[i].length ? Object.assign({}, q, { wt: c.wts[i] }) : q));
  }
  return { srt: c.srt, cues, transcript: c.transcript || '' };
}

async function cacheStore(key, srt, transcript, cues) {
  const doubts = (cues || []).map((c) => (c && c.doubt) || []);
  const wts = (cues || []).map((c) => (c && Array.isArray(c.wt) ? c.wt : []));
  cacheLoad()[key] = Object.assign({ srt, transcript, at: Date.now() },
    doubts.some((d) => d.length) ? { doubts } : {}, wts.some((w) => w.length) ? { wts } : {});
  // Per-clip caching means one entry per clip (plus whole-file entries), so
  // keep a generous bound and drop the oldest beyond it.
  const CAP_N = 200;
  const keys = Object.keys(cacheLoad());
  if (keys.length > CAP_N) {
    const olds = keys.map((k) => ({ k, at: cacheLoad()[k].at || 0 }))
      .sort((a, b) => a.at - b.at);
    for (const o of olds.slice(0, keys.length - CAP_N)) delete cacheLoad()[o.k];
  }
  cacheSave();
}

// --------------------------------------------------------------------------
// Transcription entry points. Both check the transcript cache first, then go
// through the WARM worker (one model load), falling back to one-shot Python.
// --------------------------------------------------------------------------

// Warm-worker style options.
function warmStyle() {
  return { mode: CAP === 'words' ? 'words' : 'grouped',
           group: CAP === 'grouped' ? GROUP_SIZE : 0,
           max_chars: MAX_CHARS };
}

// Extract a trimmed source segment to 16k mono wav.
function extractToWav(sourcePath, range) {
  const wav = path.join(os.tmpdir(), 'amharic_warm_' + Date.now() + '_' + Math.floor(Math.random() * 1e5) + '.wav');
  return new Promise((resolve, reject) => {
    const ffArgs = ['-v', 'error', '-y'];
    if (range && range.sourceIn) ffArgs.push('-ss', String(range.sourceIn));
    ffArgs.push('-i', sourcePath, '-ss', '0');
    if (range && range.duration > 0) ffArgs.push('-t', String(range.duration));
    ffArgs.push('-vn', '-sn', '-af', AUDIO_CLEAN_FILTER);
    ffArgs.push('-ac', '1', '-ar', '16000', wav);
    activeChild = execFile(FFMPEG, ffArgs, { timeout: 30 * 60 * 1000 }, (err) => {
      activeChild = null;
      if (err) {
        try { fs.unlinkSync(wav); } catch (e) {}
        reject(new Error('ffmpeg failed: ' + (err.message || err)));
      } else {
        protectTempFile(wav);
        resolve(wav);
      }
    });
  });
}

// A Work Area / Whole edit run's work file is named after its clips and
// caption style, so running the same edit again finds its resume journal.
const LIVE_MIN_SECS = 300;
function batchWorkKey(items) {
  const h = crypto.createHash('sha1');
  for (const it of items) h.update((it.sourcePath ? clipCacheKey(it) : String(it.wav)) + '|');
  return h.digest('hex').slice(0, 23);
}

function resumeWorkPath(key) {
  return path.join(os.tmpdir(), 'amh_work_' + String(key).slice(0, 24) + '.srt');
}

// Move the finished work file (and its doubt marks) to the run's own output.
function finishWork(work, outSrt) {
  for (const ext of ['', '.doubt.json', '.words.json']) {
    try {
      if (fs.existsSync(work + ext)) {
        fs.copyFileSync(work + ext, outSrt + ext);
        fs.unlinkSync(work + ext);
      } else if (ext) {
        try { fs.unlinkSync(outSrt + ext); } catch (e) {}
      }
    } catch (e) {}
  }
}

// Transcribe a single source (already a file path). range = {sourceIn, duration};
// offset shifts cue times to the timeline. Result: { outSrt, cues, transcript }.
// 1.94.3: opened from INSIDE the downloaded zip (Windows unpacks only part of
// it into …\Temp\Temp1_….zip\…): the engine's files are missing and it
// failed with a DLL error. Said plainly at start, and no job starts.
function runningFromZip(dirs) {
  dirs = dirs || [typeof EXT_DIR !== 'undefined' ? EXT_DIR : '', typeof RUNTIME !== 'undefined' ? RUNTIME : ''];
  return dirs.some((d) => /\.zip[\\/]/i.test(String(d || '')) || /[\\/]Temp\d+_[^\\/]*\.zip/i.test(String(d || '')));
}
// 1.94.79: the engine could not load a Windows component (Visual C++ runtime)
const VCRT_HELP = 'A Windows component is missing (Microsoft Visual C++ Runtime). Install it from https://aka.ms/vs/17/release/vc_redist.x64.exe , then try again. · የWindows ክፍል ይጎድላል (Microsoft Visual C++)። ከዚህ ይጫኑት፦ https://aka.ms/vs/17/release/vc_redist.x64.exe — ከዚያ እንደገና ይሞክሩ።';
function pythonFailed(perr) {
  const m = String((perr && perr.message) || perr || '');
  if (/ctypes\.CDLL|DLL load failed|Could not find module|WinError 126/i.test(m) && /ctranslate2|onnxruntime|\.dll/i.test(m)) return new Error(VCRT_HELP);
  return new Error('Python failed: ' + m);
}
const ZIP_HELP = 'The program was opened from inside the zip file. Right-click the zip → Extract All → Extract, then open «Make Amharic Captions» from the extracted folder.';
function showZipWarning() {
  const box = document.getElementById('zipWarn');
  const zip = runningFromZip();
  if (box) box.style.display = zip ? '' : 'none';
  if (!box || !zip) return false;
  log('⚠ ' + ZIP_HELP);
  return true;
}
async function transcribe(sourcePath, outSrt, range, offset) {
  if (runningFromZip()) throw new Error(L(ZIP_HELP));
  workerDllError = false;
  const key = cacheKey(sourcePath, range, offset);
  const hit = cacheLookup(key);
  if (hit) {
    fs.writeFileSync(outSrt, hit.srt, 'utf8');
    protectTempFile(outSrt);
    lastCues = hit.cues;
    lastSrtPath = outSrt;
    return { outSrt, cues: hit.cues, transcript: hit.transcript, cached: true };
  }

  const wav = await extractToWav(sourcePath, range);
  let livePoll = null;
  let extraPoll = null;
  let finished = false;
  try {
    if (!warmStart()) {
      // Server unavailable → one-shot process.
      return await transcribeOneShot(sourcePath, outSrt, range, offset, wav);
    }
    // The engine writes to a work file named after THIS video + settings and
    // keeps a progress journal next to it (<work>.part.json). If the run is
    // interrupted (power cut, sleep, crash, Cancel) the next run of the same
    // video continues where it stopped instead of starting again.
    const auth = await engineAuth(wavSeconds(wav));
    const work = resumeWorkPath(key);
    livePoll = startLivePoll(work);
    extraPoll = startExtraPoll(work);
    const r = await warmSend(Object.assign({
      wav, out_srt: work, offset: offset || 0
    }, warmStyle(), auth));
    warmTouch();
    finishWork(work, outSrt);
    protectTempFile(outSrt);
    let cues = [];
    try { cues = withDoubts(normalizeCues(parseSrt(fs.readFileSync(outSrt, 'utf8'))), outSrt); } catch (e) {}
    lastCues = cues;
    lastSrtPath = outSrt;
    await cacheStore(key, fs.readFileSync(outSrt, 'utf8'), r.text || '', cues);
    finished = true;
    return { outSrt, cues, transcript: r.text || '', cached: false };
  } catch (e) {
    // Cancel kills the warm worker, which surfaces here as a transport error
    // ("worker exited"). Treat any failure while a cancel is pending as a
    // clean cancellation — never fall back into a new one-shot process.
    if (cancelRequested) throw new Error('Cancelled');
    if (e && e.message === 'Cancelled') throw e;
    if (!e || !WARM_TRANSPORT_ERRS.has(e.message)) throw e;
    // One-shot fallback (worker missing or failed this request).
    return await transcribeOneShot(sourcePath, outSrt, range, offset, wav);
  } finally {
    if (livePoll) clearInterval(livePoll);
    if (extraPoll) clearInterval(extraPoll);
    // Stopped before the end with a live review open: keep what is written.
    if (!finished && REVIEW_LIVE) {
      if (LIVE_OPENING) { try { await LIVE_OPENING; } catch (e) {} }
      finishLiveReview(null, false);
    }
    try { fs.unlinkSync(wav); } catch (e) {}
  }
}

// ── Permission for the engine (1.10.3) ──────────────────────────────────
// The engine refuses a job without either this computer's license lease or a
// server-signed trial ticket for one free caption (ethio_srt.require_license),
// so an edited panel or the engine started by hand no longer gives free
// captions. A free caption is therefore charged when the engine starts (it
// used to be charged when the review opened); a retry of the same run reuses
// the same ticket. Free captions need internet once, to get the ticket.
let ENGINE_AUTH = null;     // { run, auth } for the current run
// 1.80.1: the engine accepts a lease or a free-minutes ticket only for the ID
// in the machine file. Checked before anything is charged: a different ID in
// the file means this session started with a wrong one — charge nothing,
// remember the file's ID and reopen; a missing file is written back.
function machineFileId() {
  const p = machineFilePath();
  if (!p || !nodeFs) return undefined;            // cannot tell (browser tests)
  for (let i = 0; i < 3; i++) {
    try {
      const rec = parseMachineRecord(nodeFs.readFileSync(p, 'utf8'));
      return rec ? rec.id : null;
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
    }
  }
  return undefined;
}
function checkMachineIdForEngine() {
  const fileId = machineFileId();
  if (fileId === null) { saveMachineRecord(MACHINE_ID, hostFingerprint()); return; }
  if (!fileId || fileId === MACHINE_ID) return;
  log('This computer\'s ID was read wrong when the program started (' + MACHINE_ID.slice(0, 6) + '… instead of ' +
      fileId.slice(0, 6) + '…). Nothing was charged — reopening with the right one.');
  try { localStorage.setItem('amh.machineId', fileId); } catch (e) {}
  setTimeout(() => { try { location.reload(); } catch (e) {} }, 2500);
  throw new Error('machine id changed: reopening');
}
async function engineAuth(seconds) {
  if (ENGINE_AUTH && ENGINE_AUTH.run === activeRunId) return ENGINE_AUTH.auth;
  checkMachineIdForEngine();
  const stored = getLicense();
  let auth;
  if (LICENSED && stored && stored.token) {
    auth = { lease: stored.token };
  } else {
    // Free minutes (1.10.7): charged in seconds of this job's audio.
    const r = await consumeTrialCredit(activeRunId, seconds);
    if (r && r.reason === 'clock') throw new Error('computer clock is wrong (ahead ' + Math.round((r.skew || 0) / 60) + ' min); nothing charged');
    if (!r || !r.allowed) throw new Error(r && r.offline ? 'free caption needs internet' : 'trial used up');
    if (!r.ticket) throw new Error('free caption needs internet');
    reviewTrialCharged = true;
    TRIAL_CHARGED_RUN = r.run;
    TRIAL_CUT = (seconds && r.seconds < Math.ceil(seconds) - 1) ? r.seconds : null;
    if (!r.licensed && r.charged) TRIAL_CARD_DUE = { remaining: r.remaining, cut: TRIAL_CUT, seconds: r.seconds };
    auth = { ticket: r.ticket };
  }
  ENGINE_AUTH = { run: activeRunId, auth };
  return auth;
}
function authArgs(auth) {
  return auth.lease ? ['--lease', auth.lease] : (auth.ticket ? ['--ticket', auth.ticket] : []);
}

// Original per-run python process (fallback when the warm worker is absent).
// `onProgress` used to be a parameter here that every caller passed as an empty
// function and nothing ever invoked. Progress now flows the same way as on the
// warm path — parsed off the child's stderr — so the dead parameter is gone.
// 1.94.8: the Studio's job shows the captions as they are written (the engine
// keeps a valid partial .srt of a long video in `file`)
function startExtraPoll(file) {
  if (!EXTRA_HOOKS || !EXTRA_HOOKS.onPartial) return null;
  const hooks = EXTRA_HOOKS;
  let seen = 0;
  return setInterval(() => {
    try {
      if (hooks !== EXTRA_HOOKS || cancelRequested || !fs.existsSync(file)) return;
      const part = normalizeCues(parseSrt(fs.readFileSync(file, 'utf8')));
      if (part.length > seen) { seen = part.length; hooks.onPartial(part); }
    } catch (e) {}
  }, LIVE_POLL_MS);
}
async function transcribeOneShot(sourcePath, outSrt, range, offset, wav) {
  const auth = await engineAuth(wavSeconds(wav));
  return new Promise((resolve, reject) => {
    const pyArgs = [SCRIPT, wav, outSrt].concat(pyFlags(), authArgs(auth));
    if (offset && offset !== 0) pyArgs.push('--offset', String(offset));
    const xpoll = startExtraPoll(outSrt);
    activeChild = execFile(PYTHON, pyArgs, { maxBuffer: 32 * 1024 * 1024, env: AMH_ENV, timeout: 4 * 60 * 60 * 1000 }, (perr, stdout) => {
      activeChild = null;
      if (xpoll) clearInterval(xpoll);
      if (cancelRequested) { reject(new Error('Cancelled')); return; }
      if (perr) { reject(pythonFailed(perr)); return; }
      const transcript = extractTranscripts(stdout).join('\n');
      protectTempFile(outSrt);
      let cues = [];
      try { cues = withDoubts(normalizeCues(parseSrt(fs.readFileSync(outSrt, 'utf8'))), outSrt); } catch (e) {}
      lastCues = cues;
      lastSrtPath = outSrt;
      resolve({ outSrt, cues, transcript });
    });
    // execFile buffers stderr for the callback, but we also want it live so
    // the bar moves while the run is happening rather than all at once at the
    // end. Attaching a listener does not disturb the buffered copy.
    try {
      if (activeChild && activeChild.stderr) {
        activeChild.stderr.setEncoding('utf8');
        activeChild.stderr.on('data', (d) => {
          String(d).split('\n').forEach((raw) => {
            const t = raw.trim();
            if (!t || consumeProgressLine(t)) return;
            noteWorkerStderr(t);
            noteEngineLine(t);
          });
        });
      }
    } catch (e) {}
  });
}

// Transcribe the given clips, using the per-clip cache so only CHANGED clips
// are actually run through the model. Cached and freshly-produced cues are
// merged (sorted) into one SRT in item order.
// items: [{ sourcePath?, sourceIn?, duration?, wav?, offset, name?, cached? }].
async function transcribeBatch(items, outSrt, onProgress) {
  workerDllError = false;
  // Clips that share timeline time can't be cached per-clip without risking
  // duplicated or misattributed captions — see overlappingItems().
  const ambiguous = overlappingItems(items);
  const hits = items.map((it) => (ambiguous.has(it) ? null : (it.cached ||
    (it.sourcePath ? cacheLookup(clipCacheKey(it)) : null))));
  const misses = items.filter((it, i) => !hits[i]);

  const finish = (byItem, transcript) => {
    const all = [];
    items.forEach((it, i) => {
      const cs = hits[i] ? hits[i].cues : (byItem.get(it) || []);
      for (const c of cs) all.push(c);
    });
    all.sort((a, b) => a.start - b.start);
    fs.writeFileSync(outSrt, srtFromCues(all), 'utf8');
    protectTempFile(outSrt);
    lastCues = all;
    lastSrtPath = outSrt;
    return { outSrt, cues: all, transcript: transcript || '', cached: misses.length === 0 };
  };

  if (misses.length === 0) {
    if (onProgress) onProgress(items.length, items.length, 'cached');
    return finish(new Map(), '');
  }

  let byItem = new Map();
  let transcript = '';
  try {
    if (warmStart()) {
      // Work Area / Whole edit while it works (1.10.9): a long run (over 5
      // minutes of audio, nothing from the cache, no overlapping clips) is
      // written as it goes into a work file named after these clips, with a
      // resume journal next to it — the review opens with the first captions
      // and a run stopped by sleep or a power cut continues next time.
      const secs = misses.reduce((s, it) => s + wavSeconds(it.wav), 0);
      const live = misses.length === items.length && !ambiguous.size &&
        secs > LIVE_MIN_SECS && liveReviewAllowed();
      const work = live ? resumeWorkPath('b' + batchWorkKey(misses)) : outSrt;
      const req = Object.assign({
        batch: misses.map((it) => ({ wav: it.wav, offset: it.offset, name: it.name || '' })),
        out_srt: work
      }, await engineAuth(secs));
      if (live) req.live = true;
      if (onProgress) req.onProgress = onProgress;
      const livePoll = live ? startLivePoll(work) : null;
      let r;
      try {
        r = await warmSend(Object.assign(req, warmStyle()));
      } finally {
        if (livePoll) clearInterval(livePoll);
      }
      warmTouch();
      if (live) finishWork(work, outSrt);
      if (r && r.skipped) {
        log('Note: skipped ' + r.skipped + ' clip(s) that could not be transcribed.');
      }
      let parsed = [];
      try { parsed = withDoubts(normalizeCues(parseSrt(fs.readFileSync(outSrt, 'utf8'))), outSrt); } catch (e) {}
      byItem = attributeCues(parsed, misses);
      transcript = r.text || '';
    } else {
      // Server unavailable → one-shot process (one model load, misses only).
      const one = await transcribeBatchOneShot(misses, outSrt, onProgress);
      byItem = one.byItem;
      transcript = one.transcript;
    }
  } catch (e) {
    // Stopped with a live review open: keep what is written (the next run
    // continues from the work file's journal).
    const stopLive = async () => {
      if (!REVIEW_LIVE) return;
      if (LIVE_OPENING) { try { await LIVE_OPENING; } catch (x) {} }
      finishLiveReview(null, false);
    };
    // Same as the single-clip path: a pending cancel must not respawn work.
    if (cancelRequested) { await stopLive(); throw new Error('Cancelled'); }
    if (e && e.message === 'Cancelled') { await stopLive(); throw e; }
    if (!e || !WARM_TRANSPORT_ERRS.has(e.message)) { await stopLive(); throw e; }
    const one = await transcribeBatchOneShot(misses, outSrt, onProgress);
    byItem = one.byItem;
    transcript = one.transcript;
  }

  for (const it of misses) {
    if (!it.sourcePath) continue;
    if (ambiguous.has(it)) continue;   // overlapping clip: attribution unreliable
    const cs = byItem.get(it) || [];
    if (!cs.length) continue;
    await cacheStore(clipCacheKey(it), srtFromCues(cs), '', cs);
  }
  return finish(byItem, transcript);
}

// Original multi-clip one-shot fallback (one process, one model load).
async function transcribeBatchOneShot(items, outSrt, onProgress) {
  const auth = await engineAuth(items.reduce((s, it) => s + wavSeconds(it.wav), 0));
  const reqPath = path.join(os.tmpdir(), 'amharic_batch_' + Date.now() + '.json');
  try {
    fs.writeFileSync(reqPath, JSON.stringify(items.map((it) => ({
      wav: it.wav, offset: it.offset
    }))), { encoding: 'utf8', mode: 0o600 });
    protectTempFile(reqPath);
  } catch (e) {
    try { fs.unlinkSync(reqPath); } catch (cleanupError) {}
    throw e;
  }
  const pyArgs = [SCRIPT, '--batch', reqPath, outSrt].concat(pyFlags(), authArgs(auth));
  return new Promise((resolve, reject) => {
    const cleanupReq = () => { try { fs.unlinkSync(reqPath); } catch (e) {} };
    let child;
    try {
      child = execFile(PYTHON, pyArgs, { maxBuffer: 64 * 1024 * 1024, env: AMH_ENV, timeout: 4 * 60 * 60 * 1000 }, (perr, stdout) => {
        activeChild = null;
        if (cancelRequested) { cleanupReq(); reject(new Error('Cancelled')); return; }
        if (perr) { cleanupReq(); reject(pythonFailed(perr)); return; }
        let transcript = '';
        const lines = String(stdout || '').split('\n');
        let inBlock = false, buf = [];
        for (const ln of lines) {
          const prog = ln.match(/^\[batch\] %+ (\d+)\/(\d+) (.+)$/);
          if (prog) {
            const name = String(prog[3]).replace(/\\/g, '/').split('/').pop() || prog[3];
            if (onProgress) onProgress(parseInt(prog[1], 10), parseInt(prog[2], 10), name);
            continue;
          }
          if (ln.indexOf('--- full transcription ---') === 0) { inBlock = true; buf = []; continue; }
          if (ln.indexOf('[info]') === 0) { if (inBlock) { transcript += (transcript ? '\n' : '') + buf.join('\n').trim(); inBlock = false; } continue; }
          if (inBlock) buf.push(ln);
        }
        if (inBlock) transcript += (transcript ? '\n' : '') + buf.join('\n').trim();
        protectTempFile(outSrt);
        let cues = [];
        try { cues = withDoubts(normalizeCues(parseSrt(fs.readFileSync(outSrt, 'utf8'))), outSrt); } catch (e) {}
        cleanupReq();
        let byItem;
        try { byItem = attributeCues(cues, items); }
        catch (e) { reject(new Error('Could not attribute batch captions: ' + (e && e.message ? e.message : String(e)))); return; }
        lastCues = cues;
        lastSrtPath = outSrt;
        resolve({ outSrt, cues, transcript: transcript.trim(), byItem });
      });
    } catch (e) {
      cleanupReq();
      reject(e);
      return;
    }
    // Track the child so the Cancel button can kill it immediately (the setup
    // cancel handler clears activeChild via child.kill()). The once-listener
    // is dropped — it stacked one listener per run and never detached.
    activeChild = child;
    // execFile buffers stderr for its callback; attaching a listener leaves that
    // copy intact but lets a blocked-DLL crash surface the same actionable fix
    // as the warm path (the warm worker usually catches it first, but this is
    // the only engine process when the warm worker never started).
    try {
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d) => {
          String(d).split('\n').forEach((raw) => {
            const t = raw.trim();
            if (t) noteWorkerStderr(t);
          });
        });
      }
    } catch (e) {}
  });
}

// --------------------------------------------------------------------------
// Placement & import
// --------------------------------------------------------------------------

// 1.95.65 checked live in Premiere 2026: scripts cannot see caption tracks
// (seq.captionTracks is gone), so placing captions again in the same sequence
// adds a second Subtitle track and the old one can't be removed for the user.
// Say so, once per placement, only for a sequence this panel captioned before.
const CAPTIONED_SEQ_KEY = 'amh.captionedSeqs';
function noteCaptionedSequence(imp) {
  const id = imp && imp.sequenceID ? String(imp.sequenceID) : '';
  if (!id) return false;
  const hidden = !(imp.diag && Number(imp.diag.captionTracks) >= 0);
  let seen = {};
  try { seen = JSON.parse(localStorage.getItem(CAPTIONED_SEQ_KEY) || '{}') || {}; } catch (e) { seen = {}; }
  const before = !!seen[id];
  seen[id] = Date.now();
  const ids = Object.keys(seen).sort((a, b) => seen[b] - seen[a]).slice(0, 200);
  const keep = {}; ids.forEach((k) => { keep[k] = seen[k]; });
  try { localStorage.setItem(CAPTIONED_SEQ_KEY, JSON.stringify(keep)); } catch (e) {}
  if (before && hidden) {
    notify('If an earlier Subtitle track from this panel is still on the timeline, delete it so the captions don\u2019t show twice: right-click its name at the left of the timeline \u2192 Delete Track. Premiere doesn\u2019t let add-ons remove it.', 'warn');
    return true;
  }
  return false;
}

async function finishImport(outSrt, label, startSeconds) {
  log(IS_AE ? 'Adding the caption text layer to your composition…' : 'Placing captions on your timeline…');
  const imp = await importCaptions(outSrt, startSeconds || 0, label);
  if (imp && imp.ok && imp.placed === true) {
    log('✓ Captions added: ' + imp.captionItemName);
    setSuccess('✓ Captions on timeline');
    if (imp.requestedStart !== undefined && imp.landedStart !== undefined &&
        imp.landedStart !== null) {
      log('Timeline position ' + imp.landedStart.toFixed(2) + 's → ' +
          (imp.landedEnd !== null ? imp.landedEnd.toFixed(2) + 's' : '?') +
          '  (requested ' + imp.requestedStart.toFixed(2) + 's)');
    }
    if (imp.note) log('Placement method: ' + imp.note);
    if (!IS_AE) noteCaptionedSequence(imp);
    if (IS_AE) {
      log('Captions are one text layer at the top of the comp. Restyle it in the');
      log('  Character panel; Ctrl+Z (Cmd+Z) removes it in one step.');
    } else {
      log('Can\'t see them? Expand the caption track (bottom of the timeline) and');
      log('  turn on the CC toggle in the Program Monitor.');
      log('To restyle, open Essential Graphics and set the caption font.');
    }
    return true;
  }

  const reason = (imp && imp.error) ||
    (imp && imp._raw ? (HOST_NAME + ' returned an unexpected response: ' + imp._raw) : null) ||
    (imp && imp.note) ||
    (HOST_NAME + ' did not confirm that the captions were placed.');
  log('ERROR: ' + reason);
  log('Your existing captions were kept. Review the log and try again.');
  setStatus('err', 'placement failed');
  return false;
}

// ---------------------------------------------------------------------------
// Review & edit step: shown after transcription, before anything hits the
// timeline. The user edits cue text/times, adds/deletes cues, picks a preview
// font, then places (writes the edited SRT to the timeline) or discards.
// ---------------------------------------------------------------------------

let REVIEW = null; // { outSrt, label, startSeconds }
let reviewOpen = false;
let reviewPlacing = false;
let reviewTrialCharged = false;
let activeRunId = '';

function fmtReviewTs(sec) {
  sec = Math.max(0, sec || 0);
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return m + ':' + s.toFixed(2).padStart(5, '0');
}
function parseReviewTs(str) {
  const t = String(str || '').trim();
  if (!/^\d{1,3}:\d{1,2}([.,]\d{1,3})?$/.test(t)) return NaN;
  const [m, rest] = t.split(':');
  return Number(m) * 60 + Number(rest.replace(',', '.'));
}

// editable working copy of the cues (the real lastCues is only overwritten on
// place, so cache/transcript stay pristine if the user discards)
let reviewCues = [];


// ── auto-correct memory ─────────────────────────────────────────────────
// The editor's own fixes, kept in the home folder (survives Premiere
// upgrades) and applied to every later transcription. Nothing leaves the
// computer. A rule exists ONLY because the editor tapped "🧠 Always fix" —
// the panel never learns silently (it used to, after the same hand fix in two
// videos; in Amharic a fix that is right in one sentence is often wrong in
// the next, and a rule nobody chose surprises the editor). Rules learned that
// way by older versions are ignored.
const FIXES_FILE = '.amharic_captions_fixes.json';
const FIX_MAX = 500;
function fixStorePath() { return identityFile(FIXES_FILE); }
function loadFixStore() {
  try {
    const j = JSON.parse(fs.readFileSync(fixStorePath(), 'utf8'));
    if (j && j.fixes && typeof j.fixes === 'object') {
      Object.keys(j.fixes).forEach((w) => { if (!(j.fixes[w] && j.fixes[w].strong)) delete j.fixes[w]; });
      if (!Array.isArray(j.noEnglish)) j.noEnglish = [];
      return j;
    }
  } catch (e) { /* none yet */ }
  return { v: 1, fixes: {}, noEnglish: [] };
}
function saveFixStore(st) {
  try { fs.writeFileSync(fixStorePath(), JSON.stringify(st), { encoding: 'utf8', mode: 0o600 }); } catch (e) {}
}
// 1.94.43 "write it in English": the built-in names, minus the ones the editor
// put back for good (fix store `noEnglish`); setting englishWords:false = none
function englishOn() { try { return loadSettings().englishWords !== false; } catch (e) { return true; } }
function englishFixesNow() {
  if (!englishOn()) return {};
  const skip = {};
  try { (loadFixStore().noEnglish || []).forEach((w) => { skip[w] = 1; }); } catch (e) {}
  return englishStarter(skip);
}
function activeFixes(st) {
  const out = {};
  Object.keys(st.fixes || {}).forEach((w) => {
    const f = st.fixes[w];
    if (f && f.to && f.to !== w && f.strong) out[w] = f.to;
  });
  return out;
}
function rememberFix(st, wrong, right, strong, max) {
  wrong = String(wrong || '').trim(); right = String(right || '').trim();
  if (!wrong || wrong === right) return;
  const cur = st.fixes[wrong];
  if (cur && cur.to === right) {
    cur.n = (cur.n || 0) + 1;
    if (strong) cur.strong = true;
  } else {
    st.fixes[wrong] = { to: right, n: 1, strong: !!strong };
  }
  st.fixes[wrong].at = Date.now();
  // Never keep the opposite rule (it would flip the word back and forth).
  if (st.fixes[right] && st.fixes[right].to === wrong) delete st.fixes[right];
  const cap = max || FIX_MAX;         // a client's own list is bigger than the machine's
  const keys = Object.keys(st.fixes);
  if (keys.length > cap) {
    keys.sort((a, b) => (st.fixes[a].at || 0) - (st.fixes[b].at || 0));
    keys.slice(0, keys.length - cap).forEach((k) => delete st.fixes[k]);
  }
}
// ── client glossaries ───────────────────────────────────────────────────
// A freelancer works for the same few clients (a clinic, a school, a shop) and
// retypes the same names in every video. A client list keeps those words on
// THIS computer (~/.amharic_captions_clients.json, 0600) and fixes them in
// that client's videos only. A client's spelling must never leak into another
// client's job, so a client word is kept out of the computer-wide memory — and
// nothing here leaves the machine: no cloud, no bot, no account, no upload.
const CLIENTS_FILE = '.amharic_captions_clients.json';
const CLIENT_MAX = 30;            // clients kept
const CLIENT_WORD_MAX = 2000;     // words per client
const CLIENT_PROJECT_MAX = 100;   // remembered "this project belongs to" links
let ACTIVE_CLIENT = '';           // '' = no client: exactly the old behaviour
function clientsPath() { return identityFile(CLIENTS_FILE); }
function loadClients() {
  try {
    const j = JSON.parse(fs.readFileSync(clientsPath(), 'utf8'));
    if (j && j.clients && typeof j.clients === 'object') {
      if (!j.projects || typeof j.projects !== 'object') j.projects = {};
      return j;
    }
  } catch (e) { /* none yet */ }
  return { v: 1, clients: {}, last: '', projects: {} };
}
function saveClients(st) {
  try { fs.writeFileSync(clientsPath(), JSON.stringify(st), { encoding: 'utf8', mode: 0o600 }); } catch (e) {}
}
// Oldest first, so the client used last is at the top of the picker.
function pruneClients(st) {
  const names = Object.keys(st.clients || {});
  if (names.length > CLIENT_MAX) {
    names.sort((a, b) => (st.clients[a].at || 0) - (st.clients[b].at || 0));
    names.slice(0, names.length - CLIENT_MAX).forEach((n) => { delete st.clients[n]; });
  }
  const keys = Object.keys(st.projects || {});
  if (keys.length > CLIENT_PROJECT_MAX) keys.slice(0, keys.length - CLIENT_PROJECT_MAX).forEach((k) => { delete st.projects[k]; });
  return st;
}
function clientWords(st, name) { const c = (st.clients || {})[name]; return (c && c.words) || {}; }
// One client's rules, in the same shape as the computer memory's.
function clientFixes(name) {
  const st = loadClients();
  return (name && st.clients[name]) ? activeFixes({ fixes: clientWords(st, name) }) : {};
}
function clientWordCount(name) { return Object.keys(clientFixes(name)).length; }
function createClient(name) {
  name = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!name) return '';
  const st = loadClients();
  if (!st.clients[name]) st.clients[name] = { at: Date.now(), words: {} };
  st.last = name;
  pruneClients(st);
  saveClients(st);
  return name;
}
function rememberClientFix(name, wrong, right) {
  const st = loadClients();
  if (!name || !st.clients[name]) return false;
  const holder = { fixes: clientWords(st, name) };
  rememberFix(holder, wrong, right, true, CLIENT_WORD_MAX);
  pruneClientWords(holder.fixes);
  st.clients[name].at = Date.now();
  st.last = name;
  saveClients(st);
  return true;
}
function forgetClientWord(name, wrong) {
  const st = loadClients();
  if (!name || !clientWords(st, name)[wrong]) return false;
  delete st.clients[name].words[wrong];
  saveClients(st);
  return true;
}
// Keep one client's list bounded: the least recently used words go first.
function pruneClientWords(words) {
  const keys = Object.keys(words || {});
  if (keys.length > CLIENT_WORD_MAX) {
    keys.sort((a, b) => (words[a].at || 0) - (words[b].at || 0));
    keys.slice(0, keys.length - CLIENT_WORD_MAX).forEach((k) => { delete words[k]; });
  }
  return words;
}
// Which project a client belongs to. Only a real, stable name of the editor's
// own material: the clip or video file name (the sequence name for a Work Area
// / Whole edit run). Never the temporary .srt the panel works in — those are
// made fresh for every run (amh_captions_<time>.srt), so a key taken from one
// would never match the next run and the client would be forgotten every time.
// A generic name (or none) means NO link: the editor picks the client again,
// which is better than one client's words landing in another client's video.
// That includes the names an editor never chose — Premiere's own "Sequence 01"
// appears in every project, so it can never identify a client's job.
// No folder paths are kept, so nothing about the editor's disk travels.
const GENERIC_PROJECTS = /^(captions?|clip|video|timeline|sequence|comp|composition|untitled|work area|whole edit)(\s*\d+)?$/;
function projectKey(name) {
  const base = String(name || '').replace(/^.*[\\/]/, '').replace(/\.[a-z0-9]+$/i, '')
    .replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 120);
  if (!base || GENERIC_PROJECTS.test(base)) return '';
  return base;
}
function activeClientForProject(st) {
  const key = (REVIEW && REVIEW.projectKey) || '';
  if (!key || !Object.prototype.hasOwnProperty.call(st.projects || {}, key)) return '';
  const name = String(st.projects[key] || '');
  return (name && st.clients[name]) ? name : '';
}
function setActiveClient(name) {
  const st = loadClients();
  name = String(name || '');
  if (name && !st.clients[name]) return false;
  const prev = ACTIVE_CLIENT;
  const same = prev === name;
  // ONE undo step for a whole switch (the old client's words out, the new
  // client's in). The snapshot is taken FIRST, while the header still shows the
  // old client, so the text and "which client wrote this word" agree again
  // after an undo. A no-op switch leaves no undo step behind.
  const snapshot = reviewOpen && !same;
  if (snapshot) pushReviewUndo('client words');
  let changed = false;
  if (prev && !same && unapplyClientWords(prev, { keepUndo: true })) changed = true;
  ACTIVE_CLIENT = name;
  st.last = name;
  const key = (REVIEW && REVIEW.projectKey) || '';
  if (key) st.projects[key] = name;
  pruneClients(st);
  saveClients(st);
  syncClientButton();
  if (applyClientWords(true, { keepUndo: snapshot })) changed = true;
  if (snapshot && !changed) { REVIEW_UNDO.pop(); syncReviewUndo(); }
  if (!changed) renderClientPanel();
  return true;
}
// Take the words one client had applied back out of this review (the editor
// switched client, or chose "No client"). Pushes ONE undo step, and only when
// the text really changes; no log of its own — the caller decides.
function unapplyClientWords(scope, opts) {
  opts = opts || {};
  if (!reviewOpen || !scope) return false;
  const words = Object.keys(REVIEW_CLIENT_WORDS).filter((w) => REVIEW_CLIENT_WORDS[w].scope === scope);
  if (!words.length) return false;
  // The words the computer memory also knows: while the client was chosen the
  // memory had no say, so it takes those words back at the end.
  const back = {};
  words.forEach((w) => { const f = REVIEW_CLIENT_WORDS[w].from; if (REVIEW_MEM_FIXES[f]) back[f] = REVIEW_MEM_FIXES[f]; });
  if (!opts.keepUndo) {
    let hits = 0;
    words.forEach((word) => {
      const from = REVIEW_CLIENT_WORDS[word].from;
      reviewCues.forEach((c) => { hits += replaceWords(c.text, word, from).n; });
    });
    if (hits) pushReviewUndo('client words');
  }
  let changed = false;
  words.forEach((word) => {
    const from = REVIEW_CLIENT_WORDS[word].from;
    reviewCues.forEach((c) => {
      const x = replaceWords(c.text, word, from);
      if (x.n) { c.text = x.text; changed = true; }
      if ((c._fixed || []).indexOf(word) >= 0) c._fixed = c._fixed.filter((v) => v !== word);
      const b = REVIEW_BASE.find((z) => String(z._id) === String(c._id));
      if (b) { const y = replaceWords(b.text, word, from); if (y.n) b.text = y.text; }
    });
    if (REVIEW_AUTOFIX.rules[from] === word) delete REVIEW_AUTOFIX.rules[from];
    delete REVIEW_CLIENT_WORDS[word];
  });
  // Give the memory its rule back for those words — the editor is now working
  // with "no client" (or another one), where the memory applies as everywhere.
  Object.keys(back).forEach((from) => {
    const to = back[from];
    reviewCues.forEach((c) => {
      const x = replaceWords(c.text, from, to);
      if (x.n) {
        c.text = x.text; changed = true;
        if ((c._fixed || []).indexOf(to) < 0) c._fixed = (c._fixed || []).concat([to]);
      }
      const b = REVIEW_BASE.find((z) => String(z._id) === String(c._id));
      if (b) { const y = replaceWords(b.text, from, to); if (y.n) b.text = y.text; }
    });
    REVIEW_AUTOFIX.rules[from] = to;
  });
  clearRowHint();
  renderReview();
  syncClientButton();
  renderClientPanel();
  return changed;
}
// The client's own words, applied to the captions as ONE undo step (nothing
// happens silently: the words turn green and ↩ Undo puts them back).
function applyClientWords(announce, opts) {
  opts = opts || {};
  if (!reviewOpen || !ACTIVE_CLIENT) return 0;
  const fx = clientFixes(ACTIVE_CLIENT);
  if (!Object.keys(fx).length) return 0;
  // A client's spelling beats the computer memory's for the same word — even
  // when the memory wrote its version first (the client was picked after the
  // review opened, or a memory rule was learned while it was open). Put the
  // memory's version back for those words, then apply the client's.
  const memTo = (from) => {
    const to = REVIEW_AUTOFIX.rules[from];
    return (to && to !== fx[from]) ? to : '';
  };
  const keys = Object.keys(fx).filter((from) => memTo(from));
  let total = keys.length;
  reviewCues.forEach((c) => { total += applyFixes(c.text, fx).applied.length; });
  if (!total) return 0;
  if (!opts.keepUndo) pushReviewUndo('client words');
  if (keys.length) {
    reviewCues.forEach((c) => {
      keys.forEach((from) => {
        const was = memTo(from);
        const x = replaceWords(c.text, was, from);
        if (x.n) c.text = x.text;
        if ((c._fixed || []).indexOf(was) >= 0) c._fixed = c._fixed.filter((v) => v !== was);
        const b = REVIEW_BASE.find((z) => String(z._id) === String(c._id));
        if (b) { const y = replaceWords(b.text, was, from); if (y.n) b.text = y.text; }
      });
    });
    keys.forEach((from) => { delete REVIEW_AUTOFIX.rules[from]; });
  }
  let n = 0;
  reviewCues.forEach((c) => {
    const r = applyFixes(c.text, fx);
    if (!r.applied.length) return;
    c.text = r.text;
    n += r.applied.length;
    r.applied.forEach((x) => { REVIEW_AUTOFIX.rules[x.from] = x.to; REVIEW_CLIENT_WORDS[x.to] = { from: x.from, scope: ACTIVE_CLIENT }; });
    c._fixed = (c._fixed || []).concat(r.applied.map((x) => x.to));
    // The "before" copy moves with it, so a client word is never learned as a
    // new fix (which would put it in the computer memory).
    const b = REVIEW_BASE.find((z) => String(z._id) === String(c._id));
    if (b) b.text = c.text;
  });
  clearRowHint();
  renderReview();
  syncClientButton();
  renderClientPanel();
  if (announce !== false) log('Client words: ' + n + ' word(s) fixed in this project.');
  return n;
}

let REVIEW_BASE = [];        // captions as the editor first saw them (after auto-fix)
let REVIEW_AUTOFIX = { rules: {} };   // this review's applied fixes: wrong -> right
let REVIEW_MEM_FIXES = {};    // the computer memory's own rules for this review (🧠)
let REVIEW_CLIENT_WORDS = {}; // this review: green word -> { from, scope } (a client's word)
let FIX_OFFER = null;        // { w, r } offered by the fix bar (Change all / Remember)
let REVIEW_UNDO = [];        // snapshots before split / join / delete / shift / add
let REVIEW_NEXT_ID = 0;      // _id for captions made by split / add

async function openReview(outSrt, label, startSeconds, opts) {
  opts = opts || {};
  if (!IS_AE && !IS_APP_MODE()) setTimeout(() => { cleanOldCaptionFiles(); }, 3000);   // 1.94.74
  // A transcription consumes a trial credit when it is produced, not only
  // when the user chooses to place it. This prevents unlimited discard/retry
  // loops. Licensed users are unaffected.
  // Free minutes are charged when the engine starts (engineAuth); a result
  // from the cache was charged when it was made. Nothing more to charge.
  reviewTrialCharged = true;
  TEXTCUT.hist = null;                 // 1.94.29: undo is for the cuts of THIS review
  if (!opts || !opts.projectId) STYLED_PREV = null;
  REVIEW = {
    outSrt, label: label || 'captions', startSeconds: startSeconds || 0,
    projectKey: projectKey(opts.projectId || label || 'captions'),
    // 1.95.55 the sequence's own name for 🕘 Recent (every whole-edit job was
    // listed as "sequence" - five alike after a week)
    title: (opts && typeof opts.projectId === 'string' && opts.projectId.trim()) ? opts.projectId.trim().slice(0, 80) : '',
  };
  // Transcript cleanup pass: normalize spacing/punctuation in every cue as it
  // enters the review so the user edits (and we write) tidy Amharic.
  reviewCues = JSON.parse(JSON.stringify(lastCues)).map((c, i) =>
    Object.assign({}, c, { text: cleanCueLines(c.text), _id: i }));
  // Remembered fixes first, so the editor starts from their own spellings; the
  // client's own words win over them (that is why the client was chosen).
  REVIEW_AUTOFIX = { rules: {} };
  REVIEW_CLIENT_WORDS = {};
  FIX_OFFER = null;
  // The client of this project — only if THIS project used one before. Never
  // guessed for a new project, so one client's words cannot land in another
  // client's video. No client at all = exactly the old behaviour.
  ACTIVE_CLIENT = activeClientForProject(loadClients());
  const cfx = clientFixes(ACTIVE_CLIENT);
  // The computer memory's own rules are kept apart: a client's rule overrides
  // one of them while the client is chosen, and gives the word back to the
  // memory when the editor takes the client off again.
  REVIEW_MEM_FIXES = activeFixes(loadFixStore());
  const fx = Object.assign({}, englishFixesNow(), REVIEW_MEM_FIXES, cfx);   // 1.94.43 names in English (memory wins)
  if (Object.keys(fx).length) {
    reviewCues.forEach((c) => {
      const r = applyFixes(c.text, fx);
      if (r.applied.length) {
        c.text = r.text;
        r.applied.forEach((x) => {
          REVIEW_AUTOFIX.rules[x.from] = x.to;
          if (cfx[x.from]) REVIEW_CLIENT_WORDS[x.to] = { from: x.from, scope: ACTIVE_CLIENT };
        });
        c._fixed = r.applied.map((x) => x.to);   // shown green: fixed from memory
      }
    });
  }
  REVIEW_BASE = JSON.parse(JSON.stringify(reviewCues));
  clearRowHint();
  REVIEW_UNDO = [];
  REVIEW_NEXT_ID = reviewCues.length;
  syncReviewUndo();
  syncMemoryButton();
  closeMemoryPanel();
  syncClientButton();
  closeClientPanel();
  reviewOpen = true;
  FOLLOW.row = -1; FOLLOW.word = -1; FOLLOW.last = null;
  renderReview();
  $('review').classList.add('show');
  followStart();
  fitReviewBoxes();   // heights can only be measured once the overlay shows
  STYLE_CUSTOM_OPEN = false;      // closed again for every caption
  $('review').classList.remove('customizing');
  renderStyleStrip();
  liveClear();                        // 1.94.39: a live caption left from before (panel closed mid-review)
  loadStyleFrame().then(schedulePreview, schedulePreview);
  if (!opts.live) log('Review your captions below — edit, then click "Place on timeline".');
  track('run_ok');
  return true;
}

// ── Review while it is still working (long videos) ──────────────────────
// A 10-minute video takes minutes on a laptop; the editor used to stare at a
// bar. The engine writes a valid partial SRT after every window of a long
// video (>5 min, _run_long), so the review opens as soon as the first
// captions exist and new ones are added every few seconds — the editor fixes
// the start while the rest is being written. Never while typing: new rows
// wait until the editor leaves the text box. "Place on timeline" / "Save
// SRT" stay locked until everything is done.
// Licensed users and free minutes alike (1.10.19): free minutes are charged
// when the engine starts (engineAuth), never when the review opens, and a run
// that fails or is stopped gives them back as before.
let LIVE_WANTED = null;      // { outSrt, label, projectId } — set by the run that may go live
let REVIEW_LIVE = null;      // { seen, pending } while a live review is open
let LIVE_OPENING = null;     // the live review's openReview() while it runs
const LIVE_POLL_MS = 2000;

function liveReviewAllowed() {
  return !!LIVE_WANTED;
}

function startLivePoll(work) {
  if (!liveReviewAllowed()) return null;
  const want = LIVE_WANTED;
  let busy = false;
  const tick = async () => {
    if (busy || cancelRequested || want !== LIVE_WANTED) return;
    busy = true;
    try {
      if (!fs.existsSync(work)) return;
      let cues = [];
      try { cues = withDoubts(normalizeCues(parseSrt(fs.readFileSync(work, 'utf8'))), work); } catch (e) { return; }
      const seen = REVIEW_LIVE ? REVIEW_LIVE.seen : 0;
      if (REVIEW_LIVE && REVIEW_LIVE.pending && reviewOpen && !editingReview()) renderLive();
      if (cues.length <= seen) return;
      if (!REVIEW_LIVE) {
        if (reviewOpen) return;            // another review is open: leave it alone
        lastCues = cues;
        REVIEW_LIVE = { seen: cues.length, pending: false };
        LIVE_OPENING = openReview(want.outSrt, want.label, 0, { live: true, projectId: want.projectId });
        const opened = await LIVE_OPENING;
        LIVE_OPENING = null;
        if (!opened) { REVIEW_LIVE = null; return; }
        lockLivePlace(PROGRESS_EN || 'Transcribing…');
        log('The first captions are ready — you can start fixing them while the rest is written.');
      } else if (reviewOpen) {
        appendLiveCues(cues.slice(REVIEW_LIVE.seen));
        REVIEW_LIVE.seen = cues.length;
      }
    } finally { busy = false; }
  };
  return setInterval(tick, LIVE_POLL_MS);
}

// New captions enter the review exactly like the first ones did (tidy text,
// remembered fixes), then the list is redrawn — unless the editor is typing.
function appendLiveCues(cues) {
  if (!cues.length) return;
  const cfx = clientFixes(ACTIVE_CLIENT);
  const fx = Object.assign({}, englishFixesNow(), activeFixes(loadFixStore()), cfx);   // 1.94.43
  cues.forEach((c) => {
    const cue = Object.assign({}, JSON.parse(JSON.stringify(c)), { text: cleanCueLines(c.text), _id: REVIEW_NEXT_ID++ });
    if (Object.keys(fx).length) {
      const r = applyFixes(cue.text, fx);
      if (r.applied.length) {
        cue.text = r.text;
        r.applied.forEach((x) => {
          REVIEW_AUTOFIX.rules[x.from] = x.to;
          if (cfx[x.from]) REVIEW_CLIENT_WORDS[x.to] = { from: x.from, scope: ACTIVE_CLIENT };
        });
        cue._fixed = r.applied.map((x) => x.to);
      }
    }
    reviewCues.push(cue);
    REVIEW_BASE.push(JSON.parse(JSON.stringify(cue)));
  });
  renderLive();
}

function editingReview() {
  const list = $('reviewList');
  return !!(list && document.activeElement && list.contains(document.activeElement));
}

// Redraw now, or — while the editor is typing — on a later poll tick, so
// the text box they are in is never rebuilt under their fingers.
function renderLive() {
  if (editingReview()) {
    if (REVIEW_LIVE) REVIEW_LIVE.pending = true;
    updateReviewCount();
    return;
  }
  if (REVIEW_LIVE) REVIEW_LIVE.pending = false;
  renderKeepingScroll();
}

// After the run: draw the waiting captions once the editor leaves the box.
function renderWhenNotTyping() {
  if (!editingReview()) { if (reviewOpen) renderKeepingScroll(); return; }
  const t = setInterval(() => {
    if (!reviewOpen) { clearInterval(t); return; }
    if (!editingReview()) { clearInterval(t); renderKeepingScroll(); }
  }, 1000);
}

function renderKeepingScroll() {
  const list = $('reviewList');
  const box = $('review');
  const a = list ? list.scrollTop : 0;
  const b = box ? box.scrollTop : 0;
  renderReview();
  if (list) list.scrollTop = a;
  if (box) box.scrollTop = b;
  updateReviewCount();
}

function lockLivePlace(progressText) {
  const btn = $('reviewPlace');
  if (btn) {
    if (btn.dataset.liveLabel === undefined) btn.dataset.liveLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '⏳ ' + L(progressText || 'Transcribing…');
  }
  const ex = $('reviewExport');
  if (ex) ex.disabled = true;
}

function unlockLivePlace() {
  const btn = $('reviewPlace');
  if (btn) {
    if (btn.dataset.liveLabel !== undefined) {
      btn.textContent = btn.dataset.liveLabel;
      delete btn.dataset.liveLabel;
    }
    btn.disabled = false;
  }
  const ex = $('reviewExport');
  if (ex) ex.disabled = false;
}

// The run finished: add the last captions and unlock "Place". If the run
// stopped early (error), keep what is there — Make captions again continues
// where it stopped (1.9.7 resume), Place/Save keeps the part that is done.
function finishLiveReview(finalCues, ok) {
  if (!REVIEW_LIVE) return false;
  const live = REVIEW_LIVE;
  if (ok && reviewOpen && finalCues && finalCues.length > live.seen) {
    appendLiveCues(finalCues.slice(live.seen));
  }
  REVIEW_LIVE = null;
  unlockLivePlace();
  if (!reviewOpen) return true;          // discarded while it was working
  if (live.pending) renderWhenNotTyping();
  log(ok ? 'All captions are written — check the last ones, then save or place them.'
         : 'Stopped before the end. The captions written so far are kept; Make captions again continues where it stopped.');
  return true;
}

// After a run: finish the live review, or open the review as before.
async function showRunResult(outSrt, label, r, projectId) {
  track('cap_new');      // 1.78: a run finished (run_ok also counts reopened projects)
  if (LIVE_OPENING) { try { await LIVE_OPENING; } catch (e) {} }
  if (REVIEW_LIVE && reviewOpen) {
    if (REVIEW) { REVIEW.outSrt = outSrt; if (projectId) REVIEW.projectKey = projectKey(projectId); }
    finishLiveReview(r.cues, true);
    return true;
  }
  REVIEW_LIVE = null;
  return openReview(outSrt, label, 0, { projectId });
}

function removeTempCaptionArtifact(filePath) {
  try {
    if (!filePath) return;
    const resolved = path.resolve(String(filePath));
    const tempRoot = path.resolve(os.tmpdir());
    const inTemp = resolved.indexOf(tempRoot + path.sep) === 0;
    const generatedReview = path.basename(resolved).startsWith('amh_review_');
    if (!inTemp && !generatedReview) return;
    if (!path.basename(resolved).startsWith('amh_')) return;
    fs.unlinkSync(resolved);
  } catch (e) {}
}

function closeReview(keepArtifact) {
  if ($('review')) $('review').classList.remove('customizing');   // 1.94.54
  tlStop();
  hideTiming();
  stopHearing();
  followStop();
  liveClear();                        // 1.94.39: the live caption leaves the timeline
  lcStop();                           // 1.94.42: the style process and the renderer stop
  CLEAN = null;
  closeCleanupPanel();
  ZOOM = null;
  closeZoomPanel();
  if (!keepArtifact && REVIEW && REVIEW.outSrt) removeTempCaptionArtifact(REVIEW.outSrt);
  if (!keepArtifact) lastSrtPath = null;
  reviewOpen = false;
  reviewPlacing = false;
  REVIEW = null;
  ACTIVE_CLIENT = '';        // a client is never carried into another project
  REVIEW_CLIENT_WORDS = {};
  closeClientPanel();
  reviewCues = [];
  $('review').classList.remove('show');
  showTrialCardIfDue();
}

// ── After a free caption: the next step ─────────────────────────────────────
// 7 of the first 9 trial users stopped after one free caption, and the panel
// gave them no way to ask anything — most never opened the bot, so nobody
// could help them. After each free caption (placed or discarded) a small card
// offers a person to message, and Buy once the trial is used up. 1.95.72: it was
// the Telegram group, but members cannot write there any more (owner). Licensed users
// never see it; it never covers the review.
const SUPPORT_CHAT_URL = 'https://t.me/AmharicCaptionPro';
let TRIAL_CARD_DUE = null;   // { remaining } set when a free caption was charged
let TRIAL_CARD_MORE = 0;     // 1.77: the card's main button gets more free minutes

function showTrialCardIfDue() {
  const due = TRIAL_CARD_DUE;
  TRIAL_CARD_DUE = null;
  if (!due || LICENSED) return;
  const card = $('trialCard');
  if (!card) return;
  const last = !(due.remaining > 0);
  const cut = !!due.cut;
  // 🎁 7 full days: one card, after the first captions only
  if (weekOpen() && !cut) { showWeekCard(card, due); return; }
  card.classList.remove('tc-week');
  // 1.77: the first minutes on this computer: the bot gives more for free
  const more = !(due.remaining > 0) || cut ? trialMoreMinutes() : 0;
  card.classList.toggle('tc-left', !last && !cut);
  card.classList.toggle('tc-last', last && !cut && !more);
  card.classList.toggle('tc-cut', cut && !more);
  card.classList.toggle('tc-more', !!more);
  TRIAL_CARD_MORE = more;
  const mt = $('tcMoreTitle');
  if (mt && more) mt.textContent = L('Liked it? Get ' + more + ' more free minutes');
  const mx = $('tcMoreText');
  if (mx && more) mx.textContent = L((cut ? 'Your free minutes covered the first ' + fmtMinSec(due.cut) + ' of this video. ' : '') +
    'One tap in our Telegram bot, press START, and come back — it continues by itself.');
  const lt = $('tcLeftText');
  if (lt) lt.textContent = L('You have ' + fmtMinSec(due.remaining) + ' free minutes left.');
  const lst = $('tcLastTitle');
  if (lst) lst.textContent = L(due.expired ? (weekPlan() && TRIAL_MIN.videos > 1 ? 'You captioned ' + TRIAL_MIN.videos + ' videos in your free days' : 'Your free trial has ended') : weekPlan() ? 'You captioned 10 hours of video' : 'Your free minutes are used up');
  const ct = $('tcCutText');
  if (ct && cut) ct.textContent = weekPlan() ? L(WEEK_LIMIT) : L('Your free minutes covered the first ' + fmtMinSec(due.cut) + ' of this video.');
  const buyFirst = last || cut;
  // The main action first: message us while a free caption is left, Buy after.
  $('tcGroup').className = 'btn ' + (buyFirst ? 'btn-neutral' : 'btn-primary');
  $('tcBuy').className = 'btn ' + (buyFirst ? 'btn-primary' : 'btn-neutral');
  const tm = $('tcMore');
  if (tm && more) tm.textContent = L('🎁 Get ' + more + ' more free minutes — 1 tap');
  card.classList.add('show');
  dlgOpen(card, hideTrialCard);
  log(cut ? 'Free minutes covered part of this video — showing the next-step card (buy).'
    : last ? 'Free trial finished — showing the next-step card (buy).'
      : 'Free caption done — showing the next-step card (message us).');
}
// After the first captions of the free days: what comes next (a full video)
// and, when Telegram is not connected yet, the one tap that connects it.
const WEEK_CARD_KEY = 'weekCardSeen';
function showWeekCard(card, due) {
  if (loadSettings()[WEEK_CARD_KEY]) return;
  saveSettings({ [WEEK_CARD_KEY]: true });
  const link = !TRIAL_MIN.linked;
  for (const c of ['tc-left', 'tc-last', 'tc-cut', 'tc-more']) card.classList.toggle(c, c === (link ? 'tc-more' : 'tc-left'));
  card.classList.add('tc-week');
  TRIAL_CARD_MORE = link ? 1 : 0;
  const next = (due.seconds || 0) < 90 ? 'Looks good? Now do your full video. ' : '';
  const text = (next ? L(next.trim()) + ' ' : '') + L(weekLeftText());
  const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
  set('tcMoreTitle', L('Your first captions are ready'));
  set('tcMoreText', text + ' ' + L('Connect Telegram and we help you if you get stuck.'));
  set('tcLeftText', text);
  set('tcMore', L('Connect Telegram — 1 tap'));
  $('tcGroup').className = 'btn ' + (link ? 'btn-neutral' : 'btn-primary');
  $('tcBuy').className = 'btn btn-neutral';
  card.classList.add('show');
  dlgOpen(card, hideTrialCard);
}
// 1.94.71: Make captions with no free minutes left (used up / the trial time
// ended) only wrote "Buy a license (below)" in the log - the bot's 'In the
// program' (7 days): 10 stopped there, 9 pressed Buy all week. Now the card
// opens at that moment: the plans, the refund, who to pay, Buy first.
function showBuyOffer(expired) {
  if (LICENSED) return;
  TRIAL_CARD_DUE = { remaining: 0, cut: null, expired: !!expired };
  showTrialCardIfDue();
}
function hideTrialCard() {
  const card = $('trialCard');
  if (card) { card.classList.remove('show'); dlgClose(card); }
}
// 1.94.72: "it made mistakes" is decided by the first result - and the first
// job is often a phone recording with music under it. Trial users get three
// tips with their first captions on this computer; paying users never do.
// 1.95.105 the Studio, 1.95.106 the panel: the job starts at once and the tips
// are read beside its progress (they were a window over it, and nothing ran
// until its button was found).
const AUDIO_TIP_KEY = 'audioTipSeen';
let AUDIO_TIP_INLINE = false;
function audioTipDue() { return !LICENSED && !loadSettings()[AUDIO_TIP_KEY]; }
function audioTipInline() { return AUDIO_TIP_INLINE || audioTipDue(); }
function audioTipWait() {
  if (audioTipDue()) { AUDIO_TIP_INLINE = true; saveSettings({ [AUDIO_TIP_KEY]: true }); }
  return Promise.resolve();
}
// the panel: under the progress bar while the first job works. A job that
// failed or was cancelled leaves them for the next one.
function runTips(on) {
  const box = $('runTips');
  if (!box || IS_APP_MODE()) return;
  if (on) audioTipWait();
  box.style.display = on && AUDIO_TIP_INLINE ? '' : 'none';
  if (!on && !runFailed && !cancelRequested) AUDIO_TIP_INLINE = false;
}
function initTrialCard() {
  const open = (url) => {
    try { window.__adobe_cep__ && window.cep.util.openURLInDefaultBrowser(url); }
    catch (err) { window.open(url, '_blank'); }
  };
  const g = $('tcGroup'); if (g) g.addEventListener('click', () => { open(SUPPORT_CHAT_URL); hideTrialCard(); });
  const b = $('tcBuy');
  if (b) b.addEventListener('click', () => { hideTrialCard(); const buy = $('buyBtn'); if (buy) buy.click(); });
  const mo = $('tcMore');
  if (mo) mo.addEventListener('click', () => { hideTrialCard(); if (TRIAL_CARD_MORE) startFreeMinutes(); });
  const l = $('tcLater'); if (l) l.addEventListener('click', hideTrialCard);
}

// 1.89 (Studio): while the caption list is hidden (the script view or Media
// shows), an edit no longer rebuilds hundreds of rows behind it — that froze
// every cut, split and undo on a long video. One small marker goes in instead
// (whoever listens to the list still hears the change); the rows are built
// when the list is shown, or when something needs a row.
let REVIEW_ROWS_LATER = false;
function ensureReviewRows() { if (REVIEW_ROWS_LATER) { REVIEW_ROWS_LATER = false; renderReview(true); } }
function renderReview(force) {
  SPELL_OK = null; SPELL_VER++;     // 1.94.59: a fix / "Correct" since the last draw
  // Sort by start time so playback order matches what gets written.
  reviewCues.sort((a, b) => a.start - b.start);
  const list = $('reviewList');
  if (!force && typeof window !== 'undefined' && typeof window.__amhListHidden === 'function' && window.__amhListHidden()) {
    list.textContent = '';
    const later = document.createElement('div');
    later.className = 'review-later';
    list.appendChild(later);
    REVIEW_ROWS_LATER = true;
    updateReviewCount();
    return;
  }
  REVIEW_ROWS_LATER = false;
  list.textContent = '';
  const ts = (sec) => fmtReviewTs(sec);

  let shown = 0;
  for (let i = 0; i < reviewCues.length; i++) {
    const cue = reviewCues[i];
    shown++;
    const row = document.createElement('div');
    row.className = 'review-row';

    const timeBox = document.createElement('div');
    timeBox.className = 'time-box';
    const tIn = document.createElement('input');
    tIn.className = 't'; tIn.value = ts(cue.start); tIn.title = L('Start (m:ss.cc)');
    const tOut = document.createElement('input');
    tOut.className = 't'; tOut.value = ts(cue.end); tOut.title = L('End (m:ss.cc)');
    timeBox.appendChild(tIn);
    timeBox.appendChild(tOut);
    // 1.94.92 (owner: "clicked, it follows the text and has sound - the user
    // must control it"): a click into a caption only edits it; ▶ plays this
    // caption from its start, ■ (the same button, or Esc) stops it. It is
    // the row's last child (the times, text and tools keep their places);
    // the CSS shows it before the times.
    let rowPlay = null;
    if (!IS_APP_MODE()) {
      const play = rowPlay = document.createElement('button');
      play.type = 'button';
      play.className = 'row-play';
      play.title = L('Play this caption') + ' / ' + L('Stop');
      play.setAttribute('aria-label', L('Play this caption'));
      play.innerHTML = '<svg class="rp-play" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5v9l7.5-4.5z" fill="currentColor"/></svg>' +
        '<svg class="rp-stop" viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg>';
      play.addEventListener('click', (e) => {
        if (e && e.stopPropagation) e.stopPropagation();
        if (HEAR.a && !HEAR.a.paused && HEAR.row === i) { stopHearing(); return; }
        hearFrom(i, 0);
      });
    }

    // Split, join and delete are one click, always visible (Premiere hides
    // its own in an overflow menu on a narrow panel and editors cannot find
    // them). Shifting the time and adding a caption live behind "⋯".
    const acts = document.createElement('div');
    acts.className = 'row-acts';
    const act = (cls, title) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'act ' + cls; b.title = L(title);
      b.setAttribute('aria-label', L(title));
      const ic = document.createElement('span');
      ic.className = 'ic';
      b.appendChild(ic);
      return b;
    };
    const splitBtn = act('act-split', 'Split at the cursor (Enter)');
    const mergeBtn = act('act-join', 'Join with the next caption');
    const more = document.createElement('div');
    more.className = 'row-more';
    const moreBtn = act('act-more', 'More actions');
    const menu = document.createElement('div');
    menu.className = 'row-menu';
    if (i >= 3 && i >= reviewCues.length - 2) menu.classList.add('up');   // near the bottom: open upwards
    more.appendChild(moreBtn);
    more.appendChild(menu);
    const del = act('act-del', 'Delete this caption');
    acts.appendChild(splitBtn);
    acts.appendChild(mergeBtn);
    acts.appendChild(more);
    acts.appendChild(del);
    const mk = (icon, title) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'tool'; b.textContent = icon + '  ' + L(title);
      menu.appendChild(b);
      return b;
    };
    // 1.94.48: the menu's buttons are made when it first opens (four buttons
    // in every row that is almost never opened were a fifth of the list)
    const buildMenu = () => {
      if (menu.children.length) return;
      const nudgeBack = mk('←', 'Shift this caption −0.1s');     // 1.94.86: an arrow (the amount was written twice)
      const nudgeFwd = mk('→', 'Shift this caption +0.1s');
      const addBelow = mk('+', 'Add a caption below');
      const popBtn = mk('★', 'Make the selected word pop');
      nudgeBack.addEventListener('click', () => nudgeReview(i, -0.1));
      nudgeFwd.addEventListener('click', () => nudgeReview(i, 0.1));
      addBelow.addEventListener('click', () => { const j = addReviewCue(i); focusReviewCue(j, 0); });
      // the textarea keeps its selection after the menu takes the focus
      popBtn.addEventListener('click', () => { closeRowMenus(); toggleEmphasis(i, ta.selectionStart, ta.selectionEnd); });
    };
    moreBtn.addEventListener('click', () => {
      const wasOpen = more.classList.contains('open');
      closeRowMenus();
      if (!wasOpen) {
        buildMenu(); more.classList.add('open');
        // 1.95.91 up or down by the room really left in the list (the tools now sit under the text)
        try {
          const lr = list.getBoundingClientRect(), br = moreBtn.getBoundingClientRect(), mh = menu.offsetHeight || 0;
          if (mh && lr.bottom && br.bottom) menu.classList.toggle('up', br.bottom + mh > lr.bottom && br.top - mh >= lr.top);
        } catch (e) {}
      }
    });
    const nextCue = reviewCues[i + 1];
    mergeBtn.disabled = !canJoin(i);
    splitBtn.disabled = !splitTextAt(cue.text || '', -1);
    splitBtn.addEventListener('click', () => {
      const j = splitReview(i, cue._caret);
      if (j >= 0) focusReviewCue(j, 0);
    });
    mergeBtn.addEventListener('click', () => mergeReview(i));
    // Hovering Join lights up the two captions that will become one; hovering
    // Delete tints the caption that will go.
    const joinPreview = (on) => {
      row.classList.toggle('join-preview', on);
      const nx = row.nextSibling || (row.parentNode && row.parentNode.children[i + 1]);
      if (nx && nx.classList) nx.classList.toggle('join-preview', on && !!nextCue);
    };
    mergeBtn.addEventListener('mouseenter', () => { if (!mergeBtn.disabled) joinPreview(true); });
    mergeBtn.addEventListener('mouseleave', () => joinPreview(false));
    // 1.95.57 the strike-through preview stuck when the row slid under a still
    // pointer (the ✕ of the word check closed above it): the caption looked
    // deleted. Any move off 🗑 now clears it, wherever the pointer went.
    const delOff = (e) => {
      if (e && e.target && del.contains && del.contains(e.target)) return;
      row.classList.remove('del-preview');
      document.removeEventListener('mousemove', delOff, true);
    };
    del.addEventListener('mouseenter', () => { row.classList.add('del-preview'); document.addEventListener('mousemove', delOff, true); });
    del.addEventListener('mouseleave', () => delOff(null));

    const textBox = document.createElement('div');
    textBox.className = 'text-box';
    const ta = document.createElement('textarea');
    ta.value = cue.text || ''; ta.placeholder = L('caption text');
    ta.rows = 1;
    ta.dataset.amhType = '1';
    // The captions are Amharic. Without this the whole review list is read as
    // English, and a screen reader pronounces Ge'ez with the wrong voice.
    ta.setAttribute('lang', 'am');
    ta.setAttribute('aria-label', 'Caption ' + (i + 1) + ' text');


    // Time edits re-sort and re-render; text edits update the live cue only.
    tIn.addEventListener('change', () => {
      const v = parseReviewTs(tIn.value);
      if (isNaN(v)) { notify('Time format: m:ss.cc (e.g. 1:23.45)', 'warn'); return; }
      cue.start = v;
      if (cue.end < cue.start + 0.3) cue.end = cue.start + 0.3;
      renderReview();
    });
    tOut.addEventListener('change', () => {
      const v = parseReviewTs(tOut.value);
      if (isNaN(v)) { notify('Time format: m:ss.cc (e.g. 1:23.45)', 'warn'); return; }
      cue.end = Math.max(cue.start + 0.3, v);
      renderReview();
    });
    // The words the model was unsure of are highlighted orange right where
    // they are: an identical copy of the text sits behind the transparent
    // text box with only those words marked. Fixing a word clears its mark.
    const back = document.createElement('div');
    back.className = 'hl-back';
    back.setAttribute('aria-hidden', 'true');
    // Words fixed from the memory are marked green the same way.
    const paint = () => {
      const t = cue.text || '';
      const rs = doubtRanges(t, cue.doubt);
      const all = rs.map((r) => ({ start: r.start, end: r.end, cls: '' }));
      doubtRanges(t, cue._fixed).forEach((r) => {
        if (!all.some((x) => r.start < x.end && x.start < r.end)) all.push({ start: r.start, end: r.end, cls: 'fix' });
      });
      // 🔤 1.94.59 a word that is probably misspelled
      doubtRanges(t, cueSpell(cue)).forEach((r) => {
        if (!all.some((x) => r.start < x.end && x.start < r.end)) all.push({ start: r.start, end: r.end, cls: 'spell' });
      });
      // 1.94.31 the word being played (Premiere's playhead or the panel's own ▶) wins over the other marks
      if (FOLLOW.row === i && FOLLOW.word >= 0) {
        const nr = wordCharRange(t, FOLLOW.word);
        if (nr) {
          for (let q = all.length - 1; q >= 0; q--) if (all[q].start < nr.end && nr.start < all[q].end) all.splice(q, 1);
          all.push({ start: nr.start, end: nr.end, cls: 'now' });
        }
      }
      // ✂ struck words (1.16.24) win over the other marks
      const cr = cutRanges(t);
      if (cr.length) {
        for (let q = all.length - 1; q >= 0; q--) if (cr.some((r) => all[q].start < r.end && r.start < all[q].end)) all.splice(q, 1);
        cr.forEach((r) => all.push({ start: r.start, end: r.end, cls: 'cut' }));
      }
      row.classList.toggle('has-cut', cr.length > 0);
      row.classList.toggle('cut-whole', wholeStruck(t));
      all.sort((a, b) => a.start - b.start);
      back.textContent = '';
      let at = 0;
      const put = (tag, s, cls) => {
        if (!s) return;
        const n = document.createElement(tag);
        n.textContent = s;
        if (cls) n.className = cls;
        back.appendChild(n);
      };
      all.forEach((r) => { put('span', t.slice(at, r.start)); put('mark', t.slice(r.start, r.end), r.cls); at = r.end; });
      put('span', t.slice(at) + '\u200b');   // keeps a trailing line break the same height
      row.classList.toggle('doubt', rs.length > 0);
    };
    row.__paint = paint;
    if (FOLLOW.row === i) row.classList.add('hearing');
    textBox.appendChild(ta);
    textBox.appendChild(back);
    // ★ right next to the text (1.16.17): click a word, press ★ - it pops.
    // mousedown + preventDefault keeps the cursor / selection in the text.
    const pop = document.createElement('button');
    pop.type = 'button';
    pop.className = 'pop-word';
    pop.textContent = '★';
    pop.title = L('Make the word at the cursor pop (★ again: back to normal)') + ' — ' + SHORTCUT_MOD + 'B';
    pop.addEventListener('mousedown', (e) => {
      if (e && e.preventDefault) e.preventDefault();
      toggleEmphasis(i, ta.selectionStart, ta.selectionEnd);
    });
    textBox.appendChild(pop);
    const cutBtn = document.createElement('button');
    cutBtn.type = 'button';
    cutBtn.className = 'cut-word';
    cutBtn.textContent = '✂';
    cutBtn.title = instantCutOn()
      ? L('✂ Cut this caption out of the timeline now — picture and sound (Shift: every caption from the last ✂ to here). Select words first to cut only them.') + ' — ' + SHORTCUT_MOD + 'D'
      : L('✂ Cut this caption from the video (Shift: every caption from the last ✂ to here). With the cursor in the text: the word at the cursor or the selected words — ✂ again: keep it') + ' — ' + SHORTCUT_MOD + 'D';
    cutBtn.addEventListener('mousedown', (e) => {
      if (e && e.preventDefault) e.preventDefault();
      const words = document.activeElement === ta && !(e && e.shiftKey);
      // 1.93 Premiere: one click cuts the timeline at once (no list, no second button)
      if (instantCutOn()) {
        if (words && ta.selectionEnd > ta.selectionStart) cutWordsNow(i, ta.selectionStart, ta.selectionEnd);
        else cutCaptionsNow(i, !!(e && e.shiftKey));
        return;
      }
      // 1.91: typing in this caption = its words; otherwise the whole caption
      if (words) toggleTextCut(i, ta.selectionStart, ta.selectionEnd);
      else toggleWholeCut(i, !!(e && e.shiftKey));
    });
    if (textCutAvailable()) textBox.appendChild(cutBtn);   // where something can cut (Premiere Clean up, Studio export)
    paint();
    ta.addEventListener('input', () => {
      spellTyped(cue, cue.text, ta.value);     // 🔤 1.94.59
      keepWordTimes(cue, cue.text, ta.value);
      cue.text = ta.value; paint(); fitReviewBox(ta); updateReviewCount();
      if (FIX_OFFER && FIX_OFFER.cue !== cue) clearRowHint();   // the line under another caption goes away
    });
    ta.addEventListener('scroll', () => { back.scrollTop = ta.scrollTop; });
    ta.addEventListener('change', () => offerFixAll(cue));
    const keepCaret = () => { cue._caret = ta.selectionStart; };
    ta.addEventListener('keyup', keepCaret);
    ta.addEventListener('select', keepCaret);
    ta.addEventListener('focus', () => { setTimeout(keepCaret, 0); });
    // Enter = split here, Shift+Enter = a line break inside the caption,
    // Backspace at the very start = join with the caption above (like the
    // transcript editors people know). Never while an Amharic keyboard (IME)
    // is still composing a letter.
    ta.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      // 1.16.25: Ctrl/⌘+B = ★, Ctrl/⌘+D = ✂, Ctrl/⌘+↓ / ↑ = next / previous caption
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = String(e.key || '').toLowerCase();
        if (k === 'b' || (k === 'd' && textCutAvailable())) {
          if (e.preventDefault) e.preventDefault();
          cue.text = ta.value;
          const at = ta.selectionEnd;
          if (k === 'b') toggleEmphasis(i, ta.selectionStart, ta.selectionEnd);
          else if (instantCutOn()) { cutWordsNow(i, ta.selectionStart, ta.selectionEnd); return; }
          else toggleTextCut(i, ta.selectionStart, ta.selectionEnd);
          focusReviewCue(i, at + 1);
          return;
        }
        if ((e.key === 'ArrowDown' && i + 1 < reviewCues.length) || (e.key === 'ArrowUp' && i > 0)) {
          if (e.preventDefault) e.preventDefault();
          cue.text = ta.value;
          focusReviewCue(e.key === 'ArrowDown' ? i + 1 : i - 1, 0);
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.preventDefault) e.preventDefault();
        cue.text = ta.value;
        const j = splitReview(i, ta.selectionStart);
        if (j >= 0) focusReviewCue(j, 0);
        return;
      }
      if (e.key === 'Backspace' && ta.selectionStart === 0 && ta.selectionEnd === 0 && i > 0 && canJoin(i - 1)) {
        if (e.preventDefault) e.preventDefault();
        cue.text = ta.value;
        const at = (reviewCues[i - 1].text || '').trim().length + 1;
        mergeReview(i - 1);
        focusReviewCue(i - 1, at);
      }
    });
    // Click an orange word: it is selected, so typing replaces it, and the
    // playhead goes to this caption so the word can be heard.
    // Click a green word (fixed by the memory): a line under the caption says
    // what it was, with "put back" and "forget this fix".
    ta.addEventListener('click', () => {
      const pos = ta.selectionStart;
      if (typeof pos !== 'number' || ta.selectionEnd !== pos) return;
      const r = doubtRanges(ta.value, cue.doubt).find((x) => pos >= x.start && pos <= x.end);
      if (r) {
        try { ta.setSelectionRange(r.start, r.end); } catch (e) {}
        seekPlayhead(cue.start);
        return;
      }
      const g = doubtRanges(ta.value, cue._fixed).find((x) => pos >= x.start && pos <= x.end);
      if (g) offerMemoryWord(cue, ta.value.slice(g.start, g.end));
    });
    del.addEventListener('click', () => deleteReviewCue(i));

    row.appendChild(timeBox);
    row.appendChild(textBox);
    row.appendChild(acts);
    if (rowPlay) row.appendChild(rowPlay);
    // the timing editor of the caption being edited (it survives a re-render)
    if (TIMING_I === i) showTiming(i, row, tIn, tOut);
    // 1.54 (owner): the sound-wave timing strip no longer opens on every click
    // into the text — exact times stay in the time boxes; a click on a word
    // plays the video from that word instead (Premiere panel)
    // Click a caption row to jump the Premiere playhead to that caption's start.
    row.addEventListener('click', (e) => {
      const el = e.target;
      if (el === tIn || el === tOut) return; // time inputs handle their own edits
      if (el.tagName === 'BUTTON' || el.tagName === 'TEXTAREA') return;
      if (el.parentNode && el.parentNode.tagName === 'BUTTON') return;
      seekPlayhead(cue.start);
      if (LC.i !== i) { LC.i = i; lcDraw(); }        // 1.94.42: the live canvas follows the caption clicked
    });
    list.appendChild(row);
  }

  if (shown === 0) {
    const empty = document.createElement('div');
    empty.className = 'review-empty';
    empty.textContent = L('No captions yet — click "+ Add cue".');
    list.appendChild(empty);
  }
  updateReviewCount();
  fitReviewBoxes();
}

// Review editor ops: nudge a caption's timing, split its text, merge with the
// next caption. All operate on the working copy; nothing reaches the timeline
// until the user places.
// Every structural edit (split, join, delete, shift, add, change all) saves a
// snapshot first, so "↩ Undo" puts it back — a one-click delete is safe. The
// client-word record and the chosen client travel with it: after an undo the
// text and "which client wrote this word" must agree again.
function pushReviewUndo(what) {
  REVIEW_UNDO.push({
    what, cues: JSON.stringify(reviewCues),
    client: JSON.stringify(REVIEW_CLIENT_WORDS), active: ACTIVE_CLIENT,
    // Which fixes are in the captions travels too: after an undo the panel must
    // believe exactly what the text says (a stale rule would silently stop the
    // next client's word from landing).
    fixes: JSON.stringify(REVIEW_AUTOFIX.rules), mem: JSON.stringify(REVIEW_MEM_FIXES),
  });
  if (REVIEW_UNDO.length > 30) REVIEW_UNDO.shift();
  syncReviewUndo();
}
function syncReviewUndo() {
  const b = $('revUndo');
  if (!b) return;
  const top = REVIEW_UNDO[REVIEW_UNDO.length - 1];
  b.style.display = top ? '' : 'none';
  b.textContent = top ? '↩ ' + L('Undo ' + top.what) : '';
  b.title = L('Undo the last change (Ctrl+Z)');
}
function undoReview() {
  const top = REVIEW_UNDO.pop();
  if (!top) return;
  reviewCues = JSON.parse(top.cues);
  if (top.client) REVIEW_CLIENT_WORDS = JSON.parse(top.client);
  if (top.fixes) REVIEW_AUTOFIX.rules = JSON.parse(top.fixes);
  if (top.mem) REVIEW_MEM_FIXES = JSON.parse(top.mem);
  if (typeof top.active === 'string') { ACTIVE_CLIENT = top.active; syncClientButton(); }
  if (reviewOpen) renderClientPanel();     // an open 👤 panel shows the right client again
  clearRowHint();
  renderReview();
  syncReviewUndo();
}
function canJoin(i) {
  const cue = reviewCues[i];
  const next = reviewCues[i + 1];
  return !!(cue && next && !(cue.speaker && next.speaker && cue.speaker !== next.speaker));
}
// Put the cursor in caption `i` at `caret` (after a split / join / add).
function focusReviewCue(i, caret) {
  ensureReviewRows();
  const list = $('reviewList');
  const row = list && list.children ? list.children[i] : null;
  const ta = row && row.querySelector ? row.querySelector('textarea') : null;
  if (!ta) return;
  try {
    if (ta.focus) ta.focus();
    const at = Math.max(0, Math.min(caret || 0, (ta.value || '').length));
    if (ta.setSelectionRange) ta.setSelectionRange(at, at);
  } catch (e) { /* not focusable */ }
}

// ★ Emphasis (1.16.16): the selected word(s) - or the word at the cursor -
// get *asterisks*; pressing ★ on a marked word takes them off. The styled
// captions draw a marked word bigger in the accent colour; plain captions and
// exported files never show the asterisks.
// ✂ next to the text (1.16.24): strike the word at the cursor or the selected
// words (whole words; ✂ again on struck words takes the strike away). Struck
// words are written ~like this~; ✂ Clean up offers them as "Your cut".
function toggleTextCut(i, from, to) {
  const cue = reviewCues[i];
  if (!cue) return false;
  const text = String(cue.text || '');
  let a = Math.max(0, Math.min(Number(from) || 0, text.length));
  let b = Math.max(a, Math.min(Number(to) || a, text.length));
  while (a > 0 && !/\s/.test(text[a - 1])) a--;
  while (b < text.length && !/\s/.test(text[b])) b++;
  while (a < b && /\s/.test(text[a])) a++;
  while (b > a && /\s/.test(text[b - 1])) b--;
  if (a === b) return false;
  pushReviewUndo('cut mark');
  const inner = text.slice(a, b);
  if (inner.startsWith('~') && inner.endsWith('~') && inner.length > 2 && inner.indexOf('~', 1) === inner.length - 1) {
    cue.text = text.slice(0, a) + inner.slice(1, -1) + text.slice(b);
  } else {
    cue.text = text.slice(0, a) + '~' + inner.replace(/~/g, '') + '~' + text.slice(b);
  }
  renderReview();
  schedulePreview();
  return true;
}
// ── 1.93 ✂ one click = cut (Premiere) ───────────────────────────────────
// The owner: "no button — when they click the cut icon it cuts from the
// timeline, not 2 steps". The scissors on a caption cut it out of the OPEN
// sequence at once — picture and sound on every track, the gap closed — and
// the captions after it move up. Words selected in the text: only those words.
// The first cut keeps an untouched copy in the project ("… - before text
// edit"). Clicks wait their turn (one Premiere edit at a time).
const TEXTCUT = { chain: Promise.resolve(), busy: 0, note: '', bad: false, hist: null, listOpen: false };
// 1.94.29 undo: this session's text cuts on one sequence, in the ORIGINAL
// times (the "- before text edit" copy), with the captions as they were
// before each cut. hist = { keepName, sequenceID, steps: [{ what, cuts, cues, media }] }
// 1.94.2 (owner: "edit with text does not work in the List" — in the Studio
// ✂ only struck the words and the cut came at export): the Studio has its
// own timeline, so ✂ cuts there at once too (the editor's cutRanges, with ↶ Undo).
function studioCutHere() { return !!(IS_APP_MODE() && window.__amhEditor && typeof window.__amhEditor.cutRanges === 'function'); }
function instantCutOn() { return cleanupAvailable() || studioCutHere(); }
function textCutNote(text, bad) {
  TEXTCUT.note = text || ''; TEXTCUT.bad = !!bad;
  const n = $('textCutNote');
  if (!n) return;
  n.textContent = TEXTCUT.note;
  n.className = 'textcut-note' + (bad ? ' bad' : '');
  n.style.display = TEXTCUT.note ? '' : 'none';
  syncTextCutUndo();
}
function syncTextCutUndo() {
  const b = $('textCutUndo');
  if (!b) return;
  const H = TEXTCUT.hist;
  const on = !!(H && H.steps.length && cleanupAvailable());
  b.style.display = on ? '' : 'none';
  b.disabled = TEXTCUT.busy > 0;
  b.textContent = '↶ ' + L('Undo last cut') + (on && H.steps.length > 1 ? ' (' + H.steps.length + ')' : '');
  if (!b.__amhBound) {
    b.__amhBound = true;
    b.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); undoTextCut(); });
  }
  // 1.94.46 (V8): every cut of this review, each with its own ↶ (not only the last)
  const more = $('textCutMore'), list = $('textCutList');
  if (!more || !list) return;
  const many = on && H.steps.length > 1;
  more.style.display = many ? '' : 'none';
  more.disabled = TEXTCUT.busy > 0;
  more.textContent = (TEXTCUT.listOpen && many ? '▴ ' : '▾ ') + L('All cuts');
  if (!more.__amhBound) {
    more.__amhBound = true;
    more.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); TEXTCUT.listOpen = !TEXTCUT.listOpen; syncTextCutUndo(); });
  }
  list.style.display = many && TEXTCUT.listOpen ? '' : 'none';
  list.textContent = '';
  if (!many || !TEXTCUT.listOpen) return;
  for (let k = H.steps.length - 1; k >= 0; k--) {
    const step = H.steps[k];
    const row = document.createElement('div');
    row.className = 'textcut-row';
    const txt = document.createElement('span');
    const sec = step.cuts.reduce((n, c) => n + c.end - c.start, 0);
    txt.textContent = (k + 1) + '. ✂ ' + step.what + ' · ' + sec.toFixed(1) + ' s';
    const ub = document.createElement('button');
    ub.type = 'button';
    ub.className = 'btn btn-neutral textcut-one';
    ub.textContent = '↶';
    ub.title = L('Undo this cut');
    ub.disabled = TEXTCUT.busy > 0;
    ub.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); undoTextCut(step); });
    row.appendChild(txt);
    row.appendChild(ub);
    list.appendChild(row);
  }
}
// step: the cut to undo (default the last one)
function undoTextCut(step) {
  const H = TEXTCUT.hist;
  if (!H || !H.steps.length || TEXTCUT.busy) return false;
  const st = step && H.steps.indexOf(step) >= 0 ? step : H.steps[H.steps.length - 1];
  TEXTCUT.busy++;
  textCutNote('↶ ' + L('Undoing') + ' ' + st.what + '…');
  TEXTCUT.chain = TEXTCUT.chain.then(() => runTextUncut(st)).catch(() => {}).then(() => { TEXTCUT.busy--; syncTextCutUndo(); });
  return true;
}
async function runTextUncut(which) {
  const H = TEXTCUT.hist;
  const k = which ? H.steps.indexOf(which) : H.steps.length - 1;
  if (k < 0) return null;
  const step = H.steps[k];
  // Premiere: rebuilt from the untouched copy with every cut but this one
  const rest = mergeRanges([].concat(...H.steps.filter((s, i) => i !== k).map((s) => s.cuts)));
  const media = Array.from(new Set((H.baseMedia || step.media).map((m) => m.path)));
  const voices = await cutVoices();
  const r = await evalScript('amh_textUncut(' + escJson(JSON.stringify({ sequenceID: H.sequenceID, keepName: H.keepName,
    cuts: rest.map((c) => [c.start, c.end]), media, voices, fade: cutFadesOn(), keepMusic: cutKeepMusic() })) + ')', 300000);
  if (!r || !r.ok) {
    log('↶ Undo: ' + ((r && r.error) || 'no answer'));
    textCutNote(L((r && r.error) || 'Premiere did not answer.'), true);
    return null;
  }
  // the captions: as they are now, with the ones this cut touched brought back
  const cues = H.base ? undoCutCues(H.base, H.steps.map((s) => s.cuts), k, reviewCues) : step.cues;
  const med = H.baseMedia ? remapMediaAfterCut(H.baseMedia, rest) : step.media;
  H.steps.splice(k, 1);
  H.sequenceID = r.sequenceID;
  hideTiming();
  clearRowHint();
  reviewCues = cues;
  setPreviewMedia(med);
  REVIEW_UNDO.length = 0;
  syncReviewUndo();
  renderReview();
  schedulePreview();
  cleanupStale();
  log('↶ Undo ' + step.what + ' — "' + r.sequence + '" rebuilt with ' + r.cuts + ' cut(s); the replaced one is "' + r.old + '"');
  textCutNote('↶ ' + L('Cut undone') + ': ' + step.what + ' — ' + L('your sequence before the undo is kept as') + ' “' + r.old + '”');
  return r;
}
// The whole word(s) a selection touches, struck: the same rule as toggleTextCut
function markWordsCut(text, from, to) {
  text = String(text || '');
  let a = Math.max(0, Math.min(Number(from) || 0, text.length));
  let b = Math.max(a, Math.min(Number(to) || a, text.length));
  while (a > 0 && !/\s/.test(text[a - 1])) a--;
  while (b < text.length && !/\s/.test(text[b])) b++;
  while (a < b && /\s/.test(text[a])) a++;
  while (b > a && /\s/.test(text[b - 1])) b--;
  if (a === b) return null;
  return text.slice(0, a).replace(/~/g, '') + '~' + text.slice(a, b).replace(/~/g, '') + '~' + text.slice(b).replace(/~/g, '');
}
function cutCaptionsNow(i, range) {
  if (!reviewCues[i]) return false;
  let a = i, b = i;
  if (range && WHOLE_LAST >= 0 && WHOLE_LAST < reviewCues.length) { a = Math.min(WHOLE_LAST, i); b = Math.max(WHOLE_LAST, i); }
  WHOLE_LAST = -1;
  const drop = [];
  for (let j = a; j <= b; j++) {
    const n = String(reviewCues[j].text || '').replace(/\n/g, ' ').split(/\s+/).filter(Boolean).length;
    for (let k = 0; k < n; k++) drop.push([j, k]);
  }
  const what = b > a ? (b - a + 1) + ' ' + L('captions') : '“' + String(reviewCues[a].text || '').replace(/[~*]/g, '').trim().slice(0, 40) + '”';
  return queueTextCut([{ start: Number(reviewCues[a].start), end: Number(reviewCues[b].end) }], drop, what, a);
}
function cutWordsNow(i, from, to) {
  const cue = reviewCues[i];
  if (!cue) return false;
  const marked = markWordsCut(cue.text, from, to);
  if (!marked) return false;
  const found = findTextCuts([Object.assign({}, cue, { text: marked })]);
  if (!found.length) return false;
  if (found[0].whole) return cutCaptionsNow(i, false);
  const env = cleanupEnvAt(found[0].start);
  const r = found[0].exact ? 0.06 : 0.15;
  const ranges = found.map((c) => ({ start: snapQuiet(c.start, env, r), end: snapQuiet(c.end, env, r) }));
  const drop = [];
  found.forEach((c) => c.words.forEach((w) => drop.push([i, w[1]])));
  return queueTextCut(ranges, drop, '“' + found.map((c) => c.text).join(' … ') + '”', i);
}
function queueTextCut(ranges, drop, what, focusAt) {
  if (studioCutHere()) {
    // the Studio: cut its own timeline now; the captions follow the clips
    const cuts = mergeRanges(ranges.filter((c) => c.end - c.start > 0.03));
    if (!cuts.length) return false;
    try { window.__amhEditor.cutRanges(cuts); } catch (e) { textCutNote(L('The cut did not work') + ': ' + (e && e.message ? e.message : e), true); return false; }
    const sec = cuts.reduce((n, c) => n + c.end - c.start, 0).toFixed(1);
    textCutNote('✂ ' + L('Cut from the timeline') + ': ' + what + ' · ' + sec + ' s — ' + L('↶ Undo brings it back'));
    if (focusAt != null) { try { focusReviewCue(Math.min(focusAt, reviewCues.length - 1), 0); } catch (e) {} }
    return true;
  }
  TEXTCUT.busy++;
  textCutNote('✂ ' + L('Cutting') + ' ' + what + '…');
  // 1.94.51: the caption being cut is busy until Premiere answers
  const rowsNow = $('reviewList') ? $('reviewList').children : [];
  if (focusAt != null && rowsNow[focusAt] && rowsNow[focusAt].classList) rowsNow[focusAt].classList.add('cutting');
  // times are read when the turn comes: an earlier cut moves everything after it
  const job = { ranges, drop, what, focusAt, cues: reviewCues };
  // 1.94.32: redraw ↶ Undo once the cut is really done (it was drawn while busy = greyed out for good)
  TEXTCUT.chain = TEXTCUT.chain.then(() => runTextCut(job)).catch(() => {}).then(() => {
    TEXTCUT.busy--; syncTextCutUndo();
    const rows = $('reviewList') ? $('reviewList').children : [];
    for (let k = 0; k < rows.length; k++) if (rows[k].classList) rows[k].classList.remove('cutting');
  });
  return true;
}
async function runTextCut(job) {
  // the captions changed under a waiting click (an earlier cut): skip it, never cut the wrong place
  if (job.cues !== reviewCues) { textCutNote(L('Press the scissors again — the captions moved after the last cut.'), true); return null; }
  const media = Array.from(new Set(PREVIEW_MEDIA.map((m) => m.path)));
  const cuts = mergeRanges(job.ranges.filter((c) => c.end - c.start > 0.03));
  if (!cuts.length) return null;
  const voices = await cutVoices();
  if (job.cues !== reviewCues) { textCutNote(L('Press the scissors again — the captions moved after the last cut.'), true); return null; }
  const r = await evalScript('amh_textCutNow(' + escJson(JSON.stringify({ cuts: cuts.map((c) => [c.start, c.end]), media, voices, fade: cutFadesOn(), keepMusic: cutKeepMusic() })) + ')', 120000);
  if (!r || !r.ok) {
    const msg = L((r && r.error) || 'Premiere did not answer.');
    log('✂ Cut: ' + ((r && r.error) || 'no answer'));
    textCutNote(msg, true);
    return null;
  }
  if (r.faded || r.fadeError) log('✂ Smooth joins: ' + (r.faded || 0) + ' faded' + (r.fadeError ? ' — ' + r.fadeError : ''));
  logMusic(r);
  const done = (r.list || []).map((c) => ({ start: c[0], end: c[1] })).sort((x, y) => x.start - y.start);
  // 1.94.29 undo: remember this cut (original times) and the captions before it
  if (r.kept) TEXTCUT.hist = { keepName: r.kept, sequenceID: r.sequenceID, steps: [],
    // 1.94.46: the captions and footage before the first cut (any cut can be undone)
    base: JSON.parse(JSON.stringify(reviewCues)), baseMedia: PREVIEW_MEDIA.map((m) => Object.assign({}, m)) };
  const H = TEXTCUT.hist;
  if (H && r.sequenceID && H.sequenceID === r.sequenceID) {
    const prev = mergeRanges([].concat(...H.steps.map((s) => s.cuts)));
    // (1.94.46: a cut's END belongs to what comes before it - at a join it used to
    // reach over the earlier cut, so undoing that earlier cut alone left it cut)
    const back = (t, end) => Math.round((end ? uncutTime(t - 1e-6, prev) + 1e-6 : uncutTime(t, prev)) * 1000) / 1000;
    H.steps.push({ what: job.what, cuts: done.map((c) => ({ start: back(c.start, false), end: back(c.end, true) })),
      cues: JSON.parse(JSON.stringify(reviewCues)), media: PREVIEW_MEDIA.map((m) => Object.assign({}, m)) });
  }
  hideTiming();
  clearRowHint();
  reviewCues = remapCuesAfterCut(reviewCues, done, job.drop);
  setPreviewMedia(remapMediaAfterCut(PREVIEW_MEDIA, done));
  REVIEW_UNDO.length = 0;             // the old captions no longer match the timeline
  syncReviewUndo();
  renderReview();
  schedulePreview();
  cleanupStale();                     // 1.95.112: the pauses found before are somewhere else now
  const sec = (Number(r.removedSeconds) || 0).toFixed(1);
  log('✂ Cut ' + job.what + ' — ' + sec + ' s out of "' + r.sequence + '"' + (r.kept ? ' (kept a copy: "' + r.kept + '")' : ''));
  textCutNote('✂ ' + L('Cut from the timeline') + ': ' + job.what + ' · ' + sec + ' s' +
    (r.kept ? ' — ' + L('your original is kept as') + ' “' + r.kept + '”' : ''));
  if (job.focusAt != null) { try { focusReviewCue(Math.min(job.focusAt, reviewCues.length - 1), 0); } catch (e) {} }
  return r;
}

// 1.91 ✂ a whole caption in one click (a bad take, a story you do not want);
// Shift: every caption from the last ✂ to this one, all struck (or all kept
// when this one was struck). Struck = ~the whole text~, as before.
let WHOLE_LAST = -1;
function toggleWholeCut(i, range) {
  const c = reviewCues[i];
  if (!c) return false;
  const strike = !wholeStruck(c.text);
  let a = i, b = i;
  if (range && WHOLE_LAST >= 0 && WHOLE_LAST < reviewCues.length) { a = Math.min(WHOLE_LAST, i); b = Math.max(WHOLE_LAST, i); }
  pushReviewUndo('cut mark');
  for (let j = a; j <= b; j++) {
    const q = reviewCues[j];
    const plain = String((q && q.text) || '').replace(/~/g, '').trim();
    if (!plain) continue;
    q.text = strike ? '~' + plain + '~' : plain;
  }
  WHOLE_LAST = i;
  renderReview();
  schedulePreview();
  if (CLEAN && CLEAN_MODE === 'text') { try { cleanupFindAll(); renderCleanupPanel(); } catch (e) {} }
  return true;
}
// 1.94.35 (UI audit: word emphasis was invisible until hover): one short tip
// above the captions until the editor makes a word pop once, or closes it
function starTipShown() {
  try { if (loadSettings().starTipDone) return false; } catch (e) {}
  return !!(STYLE_OK && STYLE !== 'plain');
}
function syncStarTip() {
  const t = $('starTip');
  if (!t) return;
  const on = reviewOpen && starTipShown();
  t.style.display = on ? '' : 'none';
  if (!on) return;
  if (!t.dataset.wired) {
    t.dataset.wired = '1';
    const x = $('starTipClose');
    if (x) x.addEventListener('click', () => { saveSettings({ starTipDone: true }); syncStarTip(); });
  }
  const txt = $('starTipText');
  if (txt) txt.textContent = L('Tip: put the cursor on a word and press ★ — that word pops (bigger, in colour).');
}
function toggleEmphasis(i, from, to) {
  const cue = reviewCues[i];
  if (!cue) return false;
  try { if (!loadSettings().starTipDone) { saveSettings({ starTipDone: true }); syncStarTip(); } } catch (e) {}
  const text = String(cue.text || '');
  let a = Math.max(0, Math.min(Number(from) || 0, text.length));
  let b = Math.max(a, Math.min(Number(to) || a, text.length));
  // whole words only (a selection that cuts a word grows to the full word;
  // no selection = the word at the cursor)
  while (a > 0 && !/\s/.test(text[a - 1])) a--;
  while (b < text.length && !/\s/.test(text[b])) b++;
  while (a < b && /\s/.test(text[a])) a++;
  while (b > a && /\s/.test(text[b - 1])) b--;
  if (a === b) return false;
  pushReviewUndo('emphasis');
  const inner = text.slice(a, b);
  if (inner.startsWith('*') && inner.endsWith('*') && inner.length > 2) {
    cue.text = text.slice(0, a) + inner.slice(1, -1) + text.slice(b);
  } else if (text[a - 1] === '*' && text[b] === '*') {
    cue.text = text.slice(0, a - 1) + inner + text.slice(b + 1);
  } else {
    cue.text = text.slice(0, a) + '*' + inner.replace(/\*/g, '') + '*' + text.slice(b);
  }
  renderReview();
  schedulePreview();
  return true;
}
// ── Timing editor (1.16.19) ──────────────────────────────────────────────────
// Click into a caption: a small sound wave of the editor's own footage opens
// UNDER that caption (nothing stays above the list), a little before and
// after it. The caption is the green part; drag its two handles to move the
// start / end - never over the neighbouring captions, never shorter than
// 0.2 s, one undo step per drag. Clicking the wave moves the Premiere
// playhead there. No footage known (an audio-only run is fine: the voice
// file IS the footage) -> nothing extra appears.
let TIMING_I = -1;
// ── ▶ click a word: hear the video from that word (1.54, Premiere panel) ──
// The panel plays the clip's own file from the word (a caption knows its file
// and offset, PREVIEW_MEDIA) and moves Premiere's playhead there too; the
// caption being heard is marked. ■ on top, Esc, or closing the list stops it.
const HEAR = { a: null, m: null, row: -1 };
function fileUrl(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const segs = s.split('/');
  return 'file://' + (s.charAt(0) === '/' ? '' : '/') + segs.map((x, j) => (j === 0 && /^[A-Za-z]:$/.test(x) ? x : encodeURIComponent(x))).join('/');
}
function hearFrom(i, caret) {
  const c = reviewCues[i];
  if (!c) return;
  const text = String(c.text || '');
  const before = text.slice(0, Math.max(0, caret || 0));
  const k = before.trim() ? before.trim().split(/\s+/).length - (/\s$/.test(before) ? 0 : 1) : 0;
  const ws = cleanupWords([c]);
  const w = ws[Math.max(0, Math.min(ws.length - 1, k))];
  const t = w ? w.s : Number(c.start) || 0;
  try { seekPlayhead(t); } catch (e) {}
  const m = previewMediaFor([[text, t, t]]);
  if (!m) return;
  try {
    if (!HEAR.a) {
      HEAR.a = new Audio();
      HEAR.a.addEventListener('timeupdate', hearFollow);
      HEAR.a.addEventListener('ended', stopHearing);
    }
    if (HEAR.m !== m.path) { HEAR.a.src = fileUrl(m.path); HEAR.m = m.path; }
    HEAR.a.currentTime = Math.max(0, t + m.offset);
    const p = HEAR.a.play();
    if (p && p.catch) p.catch(() => {});
    HEAR.off = m.offset;
    hearButton(true);
  } catch (e) {}
}
function hearFollow() {
  if (!HEAR.a) return;
  markPlaying(HEAR.a.currentTime - (HEAR.off || 0));
  HEAR.row = FOLLOW.row;
}
// ── 1.94.31 👁 Follow Premiere: the caption and the WORD under Premiere's
// playhead are marked while it plays or is dragged (the panel's own ▶ marks
// the word too). A light read of the playhead about 4 times a second, only
// while the captions are open in Premiere and no other Premiere work runs.
// The list scrolls to the caption, except while the editor is typing.
const FOLLOW = { timer: 0, busy: false, last: null, row: -1, word: -1, fails: 0 };
function followOn() { try { return loadSettings().followPlayhead === true; } catch (e) { return false; } }
// the characters of word k (k = the k-th run of non-spaces, as the cut code counts)
function wordCharRange(text, k) {
  const re = /\S+/g;
  let m, n = 0;
  while ((m = re.exec(String(text || ''))) !== null) {
    if (n === k) return { start: m.index, end: m.index + m[0].length };
    n++;
  }
  return null;
}
function markPlaying(t, scroll) {
  const list = $('reviewList');
  const rows = (list && list.children) || [];
  const i = reviewCues.findIndex((c) => t >= c.start && t < c.end);
  let k = -1;
  if (i >= 0) {
    const w = cleanupWords([reviewCues[i]]).find((x) => t >= x.s && t < x.e);
    k = w ? w.k : -1;
  }
  if (i === FOLLOW.row && k === FOLLOW.word) return false;
  const was = FOLLOW.row;
  FOLLOW.row = i; FOLLOW.word = k;
  if (was >= 0 && was !== i && rows[was]) {
    if (rows[was].classList) rows[was].classList.remove('hearing');
    if (rows[was].__paint) rows[was].__paint();
  }
  const r = i >= 0 ? rows[i] : null;
  if (r) {
    if (r.classList) r.classList.add('hearing');
    if (r.__paint) r.__paint();
    const typing = document.activeElement && document.activeElement.tagName === 'TEXTAREA';
    if (scroll && was !== i && !typing && typeof r.scrollIntoView === 'function') {
      try { r.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
  }
  return true;
}
function clearPlaying() {
  if (FOLLOW.row < 0) return;
  const list = $('reviewList');
  const r = list && list.children ? list.children[FOLLOW.row] : null;
  FOLLOW.row = -1; FOLLOW.word = -1;
  if (r) { if (r.classList) r.classList.remove('hearing'); if (r.__paint) r.__paint(); }
}
function followStart() {
  FOLLOW.fails = 0;
  if (!FOLLOW.timer && followOn() && reviewOpen && cleanupAvailable()) FOLLOW.timer = setTimeout(followTick, 250);
}
function followStop() {
  if (FOLLOW.timer) { clearTimeout(FOLLOW.timer); FOLLOW.timer = 0; }
  FOLLOW.last = null;
  if (!(HEAR.a && !HEAR.a.paused)) clearPlaying();
}
function followTick() {
  FOLLOW.timer = 0;
  if (!followOn() || !reviewOpen || !cleanupAvailable()) { followStop(); return; }
  FOLLOW.timer = setTimeout(followTick, 250);
  const own = HEAR.a && !HEAR.a.paused;                      // the panel's own ▶ is marking already
  const hidden = typeof document !== 'undefined' && document.hidden;
  // 1.94.73: Customize covers the list - nothing to mark (it asked 4 times a second)
  const customizing = $('review') && $('review').classList.contains('customizing');
  if (FOLLOW.busy || EVAL_INFLIGHT > 0 || own || hidden || customizing || TEXTCUT.busy || (CLEAN && CLEAN.cutting)) return;
  FOLLOW.busy = true;
  evalScript('amh_playerPos()', 2000).then((r) => {
    FOLLOW.busy = false;
    if (!r || !r.ok) {
      if (++FOLLOW.fails >= 5) { log('👁 Follow Premiere stopped: ' + ((r && r.error) || 'no answer')); saveSettings({ followPlayhead: false }); followStop(); syncReviewSteps(); }
      return;
    }
    FOLLOW.fails = 0;
    const t = Number(r.t);
    if (r.t === null || isNaN(t)) return;
    if (FOLLOW.last !== null && Math.abs(t - FOLLOW.last) < 0.01) return;    // not moving: nothing to redraw
    FOLLOW.last = t;
    markPlaying(t, true);
  }, () => { FOLLOW.busy = false; });
}
function toggleFollow() {
  const on = !followOn();
  saveSettings({ followPlayhead: on });
  if (on) followStart(); else followStop();
  syncReviewSteps();
}
// 1.91 ▶ hear the edit: the footage's own sound with the ticked parts skipped
// (a frame early, so a cut word is not heard), across clips, before anything
// is cut. until = stop there (one cut heard with a second around it).
const EDITHEAR = { on: false, raf: 0 };
function hearPlayAt(t) {
  const m = previewMediaFor([['', t, t]]);
  if (!m) return false;
  try {
    if (!HEAR.a) {
      HEAR.a = new Audio();
      HEAR.a.addEventListener('timeupdate', hearFollow);
      HEAR.a.addEventListener('ended', stopHearing);
    }
    if (HEAR.m !== m.path) { HEAR.a.src = fileUrl(m.path); HEAR.m = m.path; }
    HEAR.off = m.offset;
    HEAR.to = m.to;
    HEAR.a.currentTime = Math.max(0, t + m.offset);
    const p = HEAR.a.play();
    if (p && p.catch) p.catch(() => {});
    return true;
  } catch (e) { return false; }
}
function hearEdit(from, until, extra) {
  stopHearing();
  const cuts = mergeRanges(cleanupSelected().concat(extra || [])).sort((a, b) => a.start - b.start);
  let t = Math.max(0, Number(from) || 0);
  const first = skipTarget(t, cuts, 0);
  if (first !== null) t = first;
  if (!hearPlayAt(t)) return false;
  EDITHEAR.on = true;
  hearButton(true);
  renderCleanupPanel();
  const tick = () => {
    EDITHEAR.raf = 0;
    if (!EDITHEAR.on || !HEAR.a || HEAR.a.paused) return;
    const now = HEAR.a.currentTime - (HEAR.off || 0);
    if (until && now >= until) { stopHearing(); return; }
    const to = skipTarget(now, cuts, 0.02);
    if (to !== null) { if (!hearPlayAt(to)) { stopHearing(); return; } }
    else if (HEAR.to && now >= HEAR.to - 0.02 && !hearPlayAt(now + 0.04)) { stopHearing(); return; }
    EDITHEAR.raf = requestAnimationFrame(tick);
  };
  EDITHEAR.raf = requestAnimationFrame(tick);
  return true;
}
function stopHearing() {
  if (EDITHEAR.on) {
    EDITHEAR.on = false;
    if (EDITHEAR.raf) { try { cancelAnimationFrame(EDITHEAR.raf); } catch (e) {} EDITHEAR.raf = 0; }
    try { renderCleanupPanel(); } catch (e) {}
  }
  if (HEAR.a) { try { HEAR.a.pause(); } catch (e) {} }
  if (HEAR.row >= 0) clearPlaying();
  HEAR.row = -1;
  hearButton(false);
}
function hearButton(on) {
  const bar = $('reviewSteps');
  if (!bar) return;
  let b = $('hearStop');
  if (on && !b) {
    b = document.createElement('button');
    b.type = 'button'; b.id = 'hearStop'; b.className = 'rstep hearstop';
    b.textContent = '■ ' + L('Stop');
    b.title = L('Stop') + ' (Esc)';
    b.addEventListener('click', stopHearing);
    bar.insertBefore(b, bar.firstChild);
  }
  if (b) b.style.display = on ? '' : 'none';
  const list = $('reviewList');
  if (list && list.classList) list.classList.toggle('hear-on', !!on);
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && HEAR.a && !HEAR.a.paused) stopHearing(); });

let TIMING_EL = null;
const WAVE_CACHE = {};
const TIMING_MIN = 0.2;
function timingWindow(c) {
  const pad = Math.max(1, Math.min(3, (c.end - c.start) * 0.6));
  return { from: Math.max(0, c.start - pad), to: c.end + pad };
}
function waveformPeaks(media, from, to, n, ff) {   // ff: tests only
  const key = media.path + '|' + (from + media.offset).toFixed(2) + '|' + (to - from).toFixed(2) + '|' + n;
  if (WAVE_CACHE[key]) return Promise.resolve(WAVE_CACHE[key]);
  return new Promise((resolve) => {
    const ss = Math.max(0, from + media.offset);
    try {
      execFile(ff || FFMPEG, ['-v', 'error', '-ss', ss.toFixed(3), '-t', (to - from).toFixed(3), '-i', media.path,
        '-vn', '-ac', '1', '-ar', '4000', '-f', 's16le', '-'],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 20000 }, (err, out) => {
        if (err || !out || out.length < 4) { resolve(null); return; }
        const samples = Math.floor(out.length / 2);
        const per = Math.max(1, Math.floor(samples / n));
        const peaks = [];
        let max = 1;
        for (let b = 0; b < n; b++) {
          let m = 0;
          for (let k = b * per; k < Math.min(samples, (b + 1) * per); k++) {
            const v = Math.abs(out.readInt16LE(k * 2));
            if (v > m) m = v;
          }
          peaks.push(m);
          if (m > max) max = m;
        }
        const res = peaks.map((v) => v / max);
        WAVE_CACHE[key] = res;
        resolve(res);
      });
    } catch (e) { resolve(null); }
  });
}
// Move one edge of caption i to time t (seconds), kept between the
// neighbours and at least TIMING_MIN long. Returns the time it got.
function setTimingEdge(i, which, t) {
  const c = reviewCues[i];
  if (!c) return null;
  const prev = reviewCues[i - 1];
  const next = reviewCues[i + 1];
  t = Math.round(Number(t) * 100) / 100;
  // never shorter than TIMING_MIN — but a caption already shorter (one
  // karaoke word) only cannot shrink; it never jumps longer (1.17.0)
  const min = Math.min(TIMING_MIN, Math.max(0.05, c.end - c.start));
  if (which === 'start') {
    t = Math.max(prev ? prev.end : 0, Math.min(t, c.end - min));
    c.start = t;
  } else {
    t = Math.min(next ? next.start : 1e9, Math.max(t, c.start + min));
    c.end = t;
  }
  return t;
}
function hideTiming() {
  if (TIMING_EL && TIMING_EL.parentNode) {
    if (TIMING_EL.parentNode.className) TIMING_EL.parentNode.className = TIMING_EL.parentNode.className.replace(/ ?timing-open/g, '');
    TIMING_EL.parentNode.removeChild(TIMING_EL);
  }
  TIMING_EL = null;
  TIMING_I = -1;
}
function showTiming(i, row, tIn, tOut) {
  const c = reviewCues[i];
  if (!c || !row) return null;
  const media = previewMediaFor([[c.text, c.start, c.end]]);
  if (!media) return null;                       // no footage known: nothing extra
  if (TIMING_EL && TIMING_I !== i) hideTiming();
  if (TIMING_EL && TIMING_EL.parentNode === row) return TIMING_EL;
  TIMING_I = i;
  const win = timingWindow(c);
  const span = win.to - win.from;
  const pct = (t) => Math.max(0, Math.min(100, (t - win.from) / span * 100));
  const strip = document.createElement('div');
  strip.className = 'timing-strip';
  const wave = document.createElement('div');
  wave.className = 'wave';
  const region = document.createElement('div');
  region.className = 'region';
  const hs = document.createElement('div');
  hs.className = 'handle';
  hs.title = L('Drag: when this caption starts');
  const he = document.createElement('div');
  he.className = 'handle';
  he.title = L('Drag: when this caption ends');
  strip.appendChild(wave);
  strip.appendChild(region);
  strip.appendChild(hs);
  strip.appendChild(he);
  const place = () => {
    region.style.left = pct(c.start) + '%';
    region.style.width = (pct(c.end) - pct(c.start)) + '%';
    hs.style.left = pct(c.start) + '%';
    he.style.left = pct(c.end) + '%';
    if (tIn) tIn.value = fmtReviewTs(c.start);
    if (tOut) tOut.value = fmtReviewTs(c.end);
  };
  place();
  const timeAt = (clientX) => {
    const r = strip.getBoundingClientRect ? strip.getBoundingClientRect() : { left: 0, width: 1 };
    return win.from + Math.max(0, Math.min(1, (clientX - r.left) / Math.max(1, r.width))) * span;
  };
  const drag = (which) => (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (e && e.stopPropagation) e.stopPropagation();
    pushReviewUndo('timing');
    const move = (ev) => { setTimingEdge(i, which, timeAt(ev.clientX)); place(); };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      schedulePreview();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  };
  hs.addEventListener('mousedown', drag('start'));
  he.addEventListener('mousedown', drag('end'));
  strip.addEventListener('click', (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    if (e && typeof e.clientX === 'number') seekPlayhead(timeAt(e.clientX));
  });
  row.className = (row.className || '') + ' timing-open';
  row.appendChild(strip);
  TIMING_EL = strip;
  waveformPeaks(media, win.from, win.to, 90).then((peaks) => {
    if (TIMING_EL !== strip) return;
    if (!peaks) { strip.className += ' no-wave'; return; }
    peaks.forEach((v) => {
      const bar = document.createElement('i');
      bar.style.height = Math.max(4, Math.round(v * 100)) + '%';
      wave.appendChild(bar);
    });
  });
  return strip;
}

// ── ✂ Clean-up cut (1.16.20) ─────────────────────────────────────────────────
// One button in the review header: the panel listens to the editor's own
// footage for long pauses, and reads the captions for repeated takes and
// hesitation sounds (core.js). Everything found is listed with a tick box (a
// click on a line jumps the playhead there to listen); "Cut on a copy" takes
// the ticked parts out of a COPY of the sequence (host amh_cleanupCut), and
// the captions follow the cut. Premiere only.
let CLEAN = null;            // { envs, items, busy, done, error }
const CLEAN_PAUSES = [0.5, 0.8, 1.2];
function cleanupAvailable() { return !IS_AE && !IS_APP_MODE(); }
// ✂ text cuts: Premiere (Clean up cuts the sequence) and the Studio, whose
// export cuts the video (1.19.0, window.__amhStudioCuts)
function textCutAvailable() { return cleanupAvailable() || !!(typeof window !== 'undefined' && window.__amhStudioCuts); }
// 1.94.30: how much a cut removes - a short one in tenths ("0.4 s"), never "0:00"
function fmtCut(sec) {
  const s = Math.max(0, Number(sec) || 0);
  return s < 60 ? (Math.round(s * 10) / 10).toFixed(1) + ' s' : fmtDur(s);
}
function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
// Loudness of the footage, 50 times a second, for a stretch of the timeline.
function audioEnvelope(media, from, to, ff) {
  return new Promise((resolve) => {
    const ss = Math.max(0, from + media.offset);
    const dur = to - from;
    if (!(dur > 0.2)) { resolve(null); return; }
    try {
      execFile(ff || FFMPEG, ['-v', 'error', '-ss', ss.toFixed(3), '-t', dur.toFixed(3), '-i', media.path,
        '-vn', '-ac', '1', '-ar', '4000', '-f', 's16le', '-'],
      { encoding: 'buffer', maxBuffer: Math.ceil(dur * 8000) + (1 << 20), timeout: 300000 }, (err, out) => {
        if (err || !out || out.length < 160) { resolve(null); return; }
        const per = 80;                                  // 20 ms at 4 kHz
        const n = Math.floor(out.length / 2 / per);
        const db = new Array(n);
        for (let f = 0; f < n; f++) {
          let sum = 0;
          for (let k = 0; k < per; k++) { const v = out.readInt16LE((f * per + k) * 2); sum += v * v; }
          db[f] = 20 * Math.log10(Math.sqrt(sum / per) / 32768 + 1e-6);
        }
        resolve({ t0: from, step: 0.02, db });
      });
    } catch (e) { resolve(null); }
  });
}
// 1.95.112: runtime/amh_pauses.py listens like an editor: where somebody
// speaks (a soft word ending and a quiet word are speech, a breath is not),
// also under music, and which other sounds on the timeline are somebody
// talking. -> its answer, or null (then the loudness finder does it, as before).
let PAUSE_N = 0;
function listenPauses(parts, judge) {
  return new Promise((resolve) => {
    let req = '';
    try {
      const script = runtimePath('amh_pauses.py');
      if (!RUNTIME || !parts.length || !fs.existsSync(script) || !fs.existsSync(PYTHON)) { resolve(null); return; }
      req = path.join(os.tmpdir(), 'amh_pauses_' + process.pid + '_' + Date.now() + '_' + (++PAUSE_N) + '.json');
      fs.writeFileSync(req, JSON.stringify({ parts, judge: !!judge }), { encoding: 'utf8' });
      execFile(PYTHON, ['-E', '-s', script, FFMPEG, req], { env: AMH_ENV, windowsHide: true, maxBuffer: 64 << 20, timeout: 20 * 60 * 1000 }, (err, out) => {
        try { fs.unlinkSync(req); } catch (e) {}
        let r = null;
        try { r = JSON.parse(String(out).trim().split('\n').pop()); } catch (e) {}
        if (!r || !r.ok) { log('Pauses: the finder did not run (' + String((r && r.error) || (err && err.message) || 'no answer').slice(0, 200) + ') — by loudness instead'); r = null; }
        resolve(r);
      });
    } catch (e) { try { if (req) fs.unlinkSync(req); } catch (e2) {} resolve(null); }
  });
}
// The other sounds under the captions' footage (Premiere): with each part of
// it, the ones that play there -> parts for listenPauses
async function cutParts(ranges) {
  const media = Array.from(new Set(PREVIEW_MEDIA.map((m) => m.path)));
  let sounds = [];
  if (cleanupAvailable() && media.length) {
    const r = await evalScript('amh_cutSounds(' + escJson(JSON.stringify({ media })) + ')', 60000);
    if (r && r.ok && Array.isArray(r.sounds)) sounds = r.sounds;
  }
  const parts = ranges.map((r) => ({ path: r.m.path, ss: Math.max(0, r.a + r.m.offset), t: r.b - r.a, t0: r.a, others: [] }));
  sounds.forEach((o) => parts.forEach((p) => {
    const a = Math.max(o.start, p.t0), b = Math.min(o.end, p.t0 + p.t);
    if (b - a >= 1) p.others.push({ path: o.path, ss: o.ss + a - o.start, t: b - a, at: a - p.t0 });
  }));
  return { parts, sounds };
}
// Which of the sounds on the timeline are somebody talking (a second
// microphone): they are cut with the picture; only music and ambience play on.
// A few samples of each file, remembered. A sound that could not be judged is
// cut too: music with a jump is a pity, a voice out of step is a broken video.
const VOICE_FILES = {};
async function cutVoices() {
  if (!cutKeepMusic()) return [];
  const hi = Math.max.apply(null, reviewCues.map((c) => c.end).concat([0])) + 0.5;
  const { parts, sounds } = await cutParts(PREVIEW_MEDIA.map((m) => ({ m, a: Math.max(0, m.from, -m.offset), b: m.to < 1e11 ? m.to : hi })).filter((r) => r.b - r.a > 0.5));
  const files = Array.from(new Set(sounds.map((o) => o.path)));
  const ask = files.filter((p) => VOICE_FILES[p] === undefined);
  parts.forEach((p) => { p.others = p.others.filter((o) => ask.indexOf(o.path) >= 0); });
  if (parts.some((p) => p.others.length)) {
    const r = await listenPauses(parts.filter((p) => p.others.length), true);
    if (r) parts.forEach((p) => p.others.forEach((o) => { VOICE_FILES[o.path] = r.voices.indexOf(o.path) >= 0; }));
    else return files.filter((p) => VOICE_FILES[p] !== false);
  }
  const v = files.filter((p) => VOICE_FILES[p]);
  if (v.length) log('🎙 Cut together with the picture (somebody talks there): ' + v.map((p) => path.basename(p)).join(', '));
  return v;
}
// The timeline moved under a list of cuts found earlier: find them again
function cleanupStale() {
  if (!CLEAN || CLEAN.done) return;
  CLEAN = null;
  const p = $('cleanupPanel');
  if (p && p.style.display !== 'none') analyzeCleanup();
}
function cleanupEnvAt(t) {
  return ((CLEAN && CLEAN.envs) || []).find((e) => t >= e.t0 && t <= e.t0 + e.db.length * e.step) || null;
}
function cleanupPause() {
  const v = Number(loadSettings().cleanupPause);
  return CLEAN_PAUSES.indexOf(v) >= 0 ? v : 0.8;
}
// Find everything (the sound is measured once per review; the pause length
// only re-reads it).
async function analyzeCleanup(ff) {
  const mine = CLEAN = { envs: [], items: [], busy: true };
  renderCleanupPanel();
  if (!reviewCues.length) { CLEAN.busy = false; renderCleanupPanel(); return CLEAN; }
  // 1.94.28: the WHOLE clip, not only from the first caption to the last -
  // dead air before the first word and after the last one is found too
  const hi = Math.max.apply(null, reviewCues.map((c) => c.end)) + 0.5;
  const ranges = PREVIEW_MEDIA.map((m) => {
    const a = Math.max(0, m.from, -m.offset);               // never before the file's own start
    return { m, a, b: m.to < 1e11 ? m.to : Math.max(hi, a) + 3600 };   // length unknown (a file): read to its end
  }).filter((r) => r.b - r.a > 0.5);
  const listening = cutParts(ranges).then(async ({ parts, sounds }) => {
    const r = await listenPauses(parts);
    if (!r) return null;
    parts.forEach((p) => p.others.forEach((o) => { VOICE_FILES[o.path] = r.voices.indexOf(o.path) >= 0; }));
    return r.parts.map((p, i) => p && Object.assign(p, { t0: parts[i].t0 })).filter(Boolean);
  });
  for (const r of ranges) {
    const env = await audioEnvelope(r.m, r.a, r.b, ff);
    if (env) mine.envs.push(env);
  }
  mine.heard = await listening;
  if (CLEAN !== mine) return CLEAN;                         // the timeline changed meanwhile: a newer look is on its way
  cleanupFindAll();
  CLEAN.busy = false;
  renderCleanupPanel();
  return CLEAN;
}
function cleanupFindAll() {
  const items = [];
  const pause = (s, t0) => items.push({ kind: 'pause', start: s.start + t0, end: s.end + t0, len: s.len, on: true });
  if (CLEAN.heard && CLEAN.heard.length) {
    const said = cleanupWords(reviewCues).filter((w) => w.exact);
    CLEAN.heard.forEach((p) => pausesFrom(p, { minLen: cleanupPause(),
      words: said.filter((w) => w.e > p.t0 && w.s < p.t0 + p.len).map((w) => [w.s - p.t0, w.e - p.t0]) }).forEach((s) => pause(s, p.t0)));
    CLEAN.flat = false;
  } else {
    CLEAN.envs.forEach((env) => findSilences(env, { minLen: cleanupPause() }).forEach((s) => pause(s, 0)));
    // 1.94.28: music or noise as loud as the voice - say so, never "already tight"
    CLEAN.flat = CLEAN.envs.length > 0 && CLEAN.envs.every((env) => silenceLevels(env).flat);
  }
  findTextCuts(reviewCues).forEach((c) => {
    const env = cleanupEnvAt(c.start);
    const r = c.exact ? 0.06 : 0.15;                    // exact engine times: only a nudge
    items.push({ kind: 'text', text: c.text, words: c.words, on: true,
      start: c.whole ? c.start : snapQuiet(c.start, env, r), end: c.whole ? c.end : snapQuiet(c.end, env, r) });
  });
  findRepeats(reviewCues).forEach((r) => items.push({ kind: 'repeat', start: r.start, end: r.end, text: r.text, words: r.words, on: true }));
  findFillers(reviewCues).forEach((f) => {
    const env = cleanupEnvAt(f.start);
    const r = f.exact ? 0.06 : 0.2;
    items.push({ kind: f.word ? 'word' : 'filler', text: f.text, words: f.words, on: !f.word,
      start: snapQuiet(f.start, env, r), end: snapQuiet(f.end, env, r) });
  });
  items.sort((x, y) => x.start - y.start);
  CLEAN.items = items.filter((x) => x.end - x.start > 0.05);
}
// 1.54 (owner): two buttons on top — '🔇 Clean silence' (pauses, repeated
// takes, እ… sounds) and '✂ Edit with text' (the words marked ✂ in the text).
// One list underneath; each button shows and cuts only its own kind.
let CLEAN_MODE = 'silence';
const cleanupKindOf = (it) => (it.kind === 'text' ? 'text' : 'silence');
function cleanupShown() { return ((CLEAN && CLEAN.items) || []).filter((x) => cleanupKindOf(x) === CLEAN_MODE); }
function cleanupSelected() { return cleanupShown().filter((x) => x.on); }
function renderCleanupPanel() {
  syncReviewSteps();
  const p = $('cleanupPanel');
  if (!p || p.style.display === 'none') return;
  p.textContent = '';
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const textMode = CLEAN_MODE === 'text';
  p.appendChild(el('div', 'mem-head', textMode ? '✂ ' + L('Edit with text') : '🔇 ' + L('Clean silence')));
  p.appendChild(el('div', 'mem-sub', textMode
    ? L('Click ✂ on a caption to cut all of it (Shift+click: every caption up to it), or put the cursor on words and press ✂ / Ctrl+D. ▶ hear it first — then it is cut on a copy of your sequence.')
    : L('Cuts long pauses, repeated takes and እ… sounds — on a copy of your sequence.')));
  if (!CLEAN || CLEAN.busy) { p.appendChild(el('div', 'mem-sub', L('Listening for pauses…'))); return; }
  if (CLEAN.done) {
    p.appendChild(el('div', 'clean-done', L('Done') + ': ' + L('removed') + ' ' + fmtCut(CLEAN.done.removedSeconds) +
      ' — “' + CLEAN.done.sequence + '” ' + L('is open. Your captions moved with the cuts: press Place to put them on it.')));
    if (CLEAN.done.cuts < CLEAN.done.total) {
      p.appendChild(el('div', 'mem-sub', L('Stopped after') + ' ' + CLEAN.done.cuts + ' ' + L('of') + ' ' + CLEAN.done.total + ' ' +
        L('cuts — the ones nearer the start were not cut.')));
    }
    if (CLEAN.done.error) p.appendChild(el('div', 'clean-err', CLEAN.done.error));
    return;
  }
  if (!textMode) {
    const seg = el('div', 'clean-opt');
    seg.appendChild(el('span', '', L('Pauses longer than')));
    CLEAN_PAUSES.forEach((v) => {
      const b = el('button', 'sc-opt' + (v === cleanupPause() ? ' active' : ''), v + ' s');
      b.type = 'button';
      b.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); saveSettings({ cleanupPause: v }); cleanupFindAll(); renderCleanupPanel(); });
      seg.appendChild(b);
    });
    p.appendChild(seg);
    if (!CLEAN.envs.length) p.appendChild(el('div', 'mem-sub', L('Pauses: your footage could not be read here — repeats and sounds only.')));
    else if (CLEAN.flat) p.appendChild(el('div', 'clean-err', L('Pauses: music or noise under your voice is almost as loud as the voice, so pauses cannot be told apart — none are offered. Repeats and sounds still are.')));
  }
  // 1.94.27 music under the cuts: plays on, or is cut with the voice
  const mus = el('div', 'clean-opt');
  mus.appendChild(el('span', '', '🎵 ' + L('Background music')));
  [[true, L('Keep playing')], [false, L('Cut it too')]].forEach(([v, text]) => {
    const b = el('button', 'sc-opt' + (v === cutKeepMusic() ? ' active' : ''), text);
    b.type = 'button';
    b.title = v ? L('Music and other sounds that run across a cut keep playing; only the picture and your voice are cut.')
                : L('Every track is cut, music too.');
    b.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); saveSettings({ cutKeepMusic: v }); renderCleanupPanel(); });
    mus.appendChild(b);
  });
  p.appendChild(mus);
  const names = { text: '✂ ' + L('Your cut'), pause: L('Pause'), repeat: L('Repeated take'), filler: L('Sound'), word: L('Filler word?') };
  const list = el('div', 'clean-list');
  const shown = cleanupShown();
  if (!shown.length) list.appendChild(el('div', 'mem-sub', textMode
    ? L('Nothing marked yet: click ✂ on a caption (Shift+click for several), or select words and press ✂ / Ctrl+D.')
    : (CLEAN.flat || !CLEAN.envs.length ? L('No repeated takes or እ… sounds found.')
      : L('No pauses longer than {s} s, no repeated takes or እ… sounds.').replace('{s}', cleanupPause()))));
  shown.forEach((it) => {
    const row = el('label', 'clean-row' + (it.on ? '' : ' off'));
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = it.on;
    cb.addEventListener('change', () => { it.on = cb.checked; renderCleanupPanel(); });
    row.appendChild(cb);
    // 1.91 ▶ this cut: a second before and after, joined
    const hear = el('button', 'clean-hear', '▶');
    hear.type = 'button';
    hear.title = L('Hear this cut: a second before and after it, joined');
    hear.addEventListener('click', (e) => { if (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); }
      hearEdit(it.start - 1.5, it.end + 1.5, [{ start: it.start, end: it.end }]); });
    row.appendChild(hear);
    row.appendChild(el('span', 'clean-t', fmtReviewTs(it.start)));
    // 1.95.54 a pause says its own length and what goes: "Pause · 0.3 s" under
    // "Pauses longer than 0.5 s" read like a mistake (0.15 s of breath stays
    // on each side) - seen in a Premiere job
    const what = it.kind === 'pause' && it.len
      ? L('Pause {p} s · cuts {c} s').replace('{p}', it.len.toFixed(1)).replace('{c}', (it.end - it.start).toFixed(1))
      : names[it.kind] + (it.text ? ' «' + it.text + '»' : '') + ' · ' + (it.end - it.start).toFixed(1) + ' s';
    const txt = el('span', 'clean-what', what);
    txt.title = L('Listen: moves the playhead here');
    txt.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); seekPlayhead(Math.max(0, it.start - 1)); });
    row.appendChild(txt);
    list.appendChild(row);
  });
  p.appendChild(list);
  const sel = mergeRanges(cleanupSelected());
  const total = sel.reduce((x, c) => x + c.end - c.start, 0);
  const length = Math.max.apply(null, reviewCues.map((c) => c.end).concat([0]));
  p.appendChild(el('div', 'clean-sum', L('Removes') + ' ' + fmtCut(total) + ' ' + L('of') + ' ' + fmtDur(length)));
  if (CLEAN.error) p.appendChild(el('div', 'clean-err', CLEAN.error));
  if (CLEAN.cutting) {
    const pr = CLEAN.progress || { done: 0, total: 0 };
    const bar = el('div', 'clean-progress');
    const fill = el('i');
    fill.style.width = (pr.total ? Math.round(pr.done / pr.total * 100) : 0) + '%';
    bar.appendChild(fill);
    p.appendChild(bar);
    p.appendChild(el('div', 'clean-sum', CLEAN.stop ? L('Stopping…')
      : L('Cutting') + ' ' + pr.done + ' ' + L('of') + ' ' + pr.total + '…'));
    const stop = el('button', 'btn btn-neutral clean-go', '✕ ' + L('Stop'));
    stop.type = 'button';
    stop.disabled = !!CLEAN.stop;
    stop.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); CLEAN.stop = true; renderCleanupPanel(); });
    p.appendChild(stop);
  } else {
    // 1.91 ▶ hear the whole edit before cutting
    if (sel.length) {
      const hearAll = el('button', 'btn btn-neutral clean-go', EDITHEAR.on ? '■ ' + L('Stop listening') : '▶ ' + L('Hear the edit (the marked parts are skipped)'));
      hearAll.type = 'button';
      hearAll.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation();
        if (EDITHEAR.on) stopHearing(); else hearEdit(Math.max(0, sel[0].start - 3)); });
      p.appendChild(hearAll);
    }
    const go = el('button', 'btn btn-primary clean-go', '✂ ' + L('Cut on a copy of the sequence'));
    go.type = 'button';
    go.disabled = !sel.length;
    go.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); applyCleanup(); });
    p.appendChild(go);
  }
  p.appendChild(el('div', 'mem-sub', L('Your sequence stays as it is; the clean copy opens next to it. Clean up before you place the captions.')));
}
// Cut in small groups, last group first (1.16.22): the panel shows "Cutting
// 10 of 40…" and ✕ Stop between groups. A stop keeps what is already cut on
// the copy (in sync — each group is whole) and the captions follow exactly
// the cuts that were made.
const CLEAN_CHUNK = 5;
async function applyCleanup() {
  const sel = cleanupSelected();
  const cuts = mergeRanges(sel);
  if (!cuts.length || CLEAN.cutting) return null;
  CLEAN.cutting = true;
  CLEAN.stop = false;
  CLEAN.error = '';
  CLEAN.progress = { done: 0, total: cuts.length };
  renderCleanupPanel();
  const media = Array.from(new Set(PREVIEW_MEDIA.map((m) => m.path)));
  const fail = (r) => {
    CLEAN.cutting = false;
    CLEAN.error = L((r && r.error) || 'Premiere did not answer.');
    log('Clean up: ' + ((r && r.error) || 'no answer'));
    log('  (the captions were made from: ' + media.join(', ') + ')');
    renderCleanupPanel();
    return r;
  };
  log('✂ ' + cuts.length + ' cut(s) in: ' + PREVIEW_MEDIA.map((m) => path.basename(m.path) + ' ' + fmtClipTime(m.from) + '–' + fmtClipTime(m.to)).join('; '));
  log('  first: ' + cuts.slice(0, 3).map((c) => fmtClipTime(c.start) + '–' + fmtClipTime(c.end)).join(', ') + (cuts.length > 3 ? ' …' : ''));
  const voices = await cutVoices();
  const p = await evalScript('amh_cleanupPrepare(' + escJson(JSON.stringify({ cuts: cuts.map((c) => [c.start, c.end]), media })) + ')', 120000);
  if (!p || !p.ok) return fail(p);
  const list = p.list || [];
  CLEAN.progress.total = list.length;
  const applied = [];
  let removedSeconds = 0, faded = 0, fadeErr = "", musicKept = 0, musicErr = "";
  let err = null;
  for (let end = list.length; end > 0 && !CLEAN.stop; end -= CLEAN_CHUNK) {
    const chunk = list.slice(Math.max(0, end - CLEAN_CHUNK), end);
    const r = await evalScript('amh_cleanupSome(' + escJson(JSON.stringify({ sequenceID: p.sequenceID, fps: p.fps, cuts: chunk, fade: cutFadesOn(), media, voices, keepMusic: cutKeepMusic() })) + ')', 120000);
    if (!r || !r.ok) { err = r || { error: 'Premiere did not answer.' }; break; }
    applied.push(...(Array.isArray(r.made) ? r.made : chunk));   // only what Premiere really took out: the captions follow it
    removedSeconds += Number(r.removedSeconds) || 0;
    faded += Number(r.faded) || 0;
    if (r.fadeError && !fadeErr) fadeErr = r.fadeError;
    musicKept += Number(r.musicKept) || 0;
    if (r.musicError && !musicErr) musicErr = r.musicError;
    CLEAN.progress.done = applied.length;
    renderCleanupPanel();
    if (r.stopped) { err = { error: r.stopped }; break; }
  }
  CLEAN.cutting = false;
  if (!applied.length) {
    if (err) return fail(err);
    CLEAN.error = L('Stopped — nothing was cut.') + ' “' + p.sequence + '”';
    renderCleanupPanel();
    return null;
  }
  const done = applied.map((c) => ({ start: c[0], end: c[1] })).sort((x, y) => x.start - y.start);
  const inCut = (it) => done.some((c) => it.start >= c.start - 0.1 && it.end <= c.end + 0.1);
  const drop = [];
  sel.forEach((it) => { if (it.words && inCut(it)) it.words.forEach((w) => drop.push(w)); });
  hideTiming();
  reviewCues = remapCuesAfterCut(reviewCues, done, drop);
  setPreviewMedia(remapMediaAfterCut(PREVIEW_MEDIA, done));
  REVIEW_UNDO.length = 0;             // the old captions no longer match the timeline
  syncReviewUndo();
  renderReview();
  schedulePreview();
  CLEAN.done = { sequence: p.sequence, removedSeconds, cuts: applied.length, total: list.length,
    error: err ? L(err.error || 'Premiere did not answer.') : '' };
  log('✂ Clean up: removed ' + fmtCut(removedSeconds) + ' in ' + applied.length + ' of ' + list.length + ' cut(s) — "' + p.sequence + '"');
  if (faded || fadeErr) log('✂ Smooth joins: ' + faded + ' faded' + (fadeErr ? ' — ' + fadeErr : ''));
  logMusic({ musicKept, musicError: musicErr });
  renderCleanupPanel();
  return CLEAN.done;
}
function toggleCleanupPanel(mode) {
  const p = $('cleanupPanel');
  if (!p) return;
  mode = mode === 'text' ? 'text' : (mode === 'silence' ? 'silence' : CLEAN_MODE);
  // the other button while open: switch the list, keep it open
  const open = p.style.display === 'none' || mode !== CLEAN_MODE;
  CLEAN_MODE = mode;
  closeMemoryPanel();
  closeClientPanel();
  closeZoomPanel();
  p.style.display = open ? '' : 'none';
  if (open) {
    const b = $(mode === 'text' ? 'revCleanup' : 'revSilence') || $('revCleanup');
    if (b && typeof b.offsetTop === 'number' && b.offsetHeight) p.style.top = (b.offsetTop + b.offsetHeight + 4) + 'px';
    if (!CLEAN || CLEAN.done) analyzeCleanup(); else renderCleanupPanel();
  }
}
function closeCleanupPanel() {
  const p = $('cleanupPanel');
  if (p) p.style.display = 'none';
}

// ── 🔍 Auto zoom (1.16.23) ───────────────────────────────────────────────────
// One button in the review header: the moments worth a zoom (★ words, and
// numbers / money unless "★ only") are listed with tick boxes (a click on a
// line jumps the playhead there); "Add zooms" puts Scale keyframes on the
// footage in a copy of the sequence (host amh_autoZoom). Premiere only.
let ZOOM = null;             // { items, busy, done, error }
const ZOOM_STRENGTHS = [110, 115, 125];
function zoomSettings() {
  const s = loadSettings();
  return {
    style: s.zoomStyle === 'punch' ? 'punch' : 'smooth',
    strength: ZOOM_STRENGTHS.indexOf(Number(s.zoomStrength)) >= 0 ? Number(s.zoomStrength) : 115,
    stars: !!s.zoomStars,
  };
}
function zoomFind() {
  const st = zoomSettings();
  ZOOM.items = findZoomMoments(reviewCues, { auto: !st.stars }).map((m) => Object.assign(m, { on: true }));
}
function renderZoomPanel() {
  syncReviewSteps();
  const p = $('zoomPanel');
  if (!p || p.style.display === 'none') return;
  p.textContent = '';
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  p.appendChild(el('div', 'mem-head', '🔍 ' + L('Auto zoom')));
  p.appendChild(el('div', 'mem-sub', L('A zoom on your video where it matters: ★ words, numbers and money — on a copy of your sequence.')));
  if (!ZOOM) return;
  if (ZOOM.done) {
    p.appendChild(el('div', 'clean-done', L('Done') + ': ' + ZOOM.done.zoomed + ' ' + L('zooms') + ' — “' + ZOOM.done.sequence + '” ' + L('is open.')));
    if (ZOOM.done.animated) p.appendChild(el('div', 'mem-sub', ZOOM.done.animated + ' ' + L('left alone: that clip already has your own Scale animation.')));
    if (ZOOM.done.noClip) p.appendChild(el('div', 'mem-sub', ZOOM.done.noClip + ' ' + L('left alone: no video clip there.')));
    return;
  }
  const st = zoomSettings();
  const seg = (label, options, cur, key) => {
    const row = el('div', 'clean-opt');
    row.appendChild(el('span', '', label));
    options.forEach(([v, text]) => {
      const b = el('button', 'sc-opt' + (v === cur ? ' active' : ''), text);
      b.type = 'button';
      b.addEventListener('click', (e) => {
        if (e && e.stopPropagation) e.stopPropagation();
        const o = {}; o[key] = v; saveSettings(o);
        if (key === 'zoomStars') zoomFind();
        renderZoomPanel();
      });
      row.appendChild(b);
    });
    p.appendChild(row);
  };
  seg(L('Zoom'), [['smooth', L('Smooth')], ['punch', L('Punch')]], st.style, 'zoomStyle');
  seg(L('Strength'), ZOOM_STRENGTHS.map((v) => [v, v + '%']), st.strength, 'zoomStrength');
  seg(L('Where'), [[false, L('★ + numbers')], [true, L('★ only')]], st.stars, 'zoomStars');
  const list = el('div', 'clean-list');
  if (!ZOOM.items.length) list.appendChild(el('div', 'mem-sub', L('No moments yet: mark words with ★ in the captions (or numbers and money with “★ + numbers”).')));
  ZOOM.items.forEach((it) => {
    const row = el('label', 'clean-row' + (it.on ? '' : ' off'));
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = it.on;
    cb.addEventListener('change', () => { it.on = cb.checked; renderZoomPanel(); });
    row.appendChild(cb);
    row.appendChild(el('span', 'clean-t', fmtReviewTs(it.word)));
    const txt = el('span', 'clean-what', (it.star ? '★ ' : '') + '«' + it.text + '»');
    txt.title = L('Listen: moves the playhead here');
    txt.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); seekPlayhead(Math.max(0, it.start - 1)); });
    row.appendChild(txt);
    list.appendChild(row);
  });
  p.appendChild(list);
  if (ZOOM.error) p.appendChild(el('div', 'clean-err', ZOOM.error));
  const n = ZOOM.items.filter((x) => x.on).length;
  const go = el('button', 'btn btn-primary clean-go', ZOOM.busy ? L('Adding zooms…') : '🔍 ' + L('Add zooms on a copy') + (n ? ' (' + n + ')' : ''));
  go.type = 'button';
  go.disabled = !n || !!ZOOM.busy;
  go.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); applyZoom(); });
  p.appendChild(go);
  p.appendChild(el('div', 'mem-sub', L('Your sequence stays as it is. On your “- clean” copy the zooms go straight onto it.')));
}
async function applyZoom() {
  const sel = ((ZOOM && ZOOM.items) || []).filter((x) => x.on);
  if (!sel.length || ZOOM.busy) return null;
  const st = zoomSettings();
  ZOOM.busy = true;
  ZOOM.error = '';
  renderZoomPanel();
  const media = Array.from(new Set(PREVIEW_MEDIA.map((m) => m.path)));
  const r = await evalScript('amh_autoZoom(' + escJson(JSON.stringify({
    moments: sel.map((m) => ({ start: m.start, word: m.word, end: m.end })), style: st.style, strength: st.strength, media,
  })) + ')', 120000);
  ZOOM.busy = false;
  if (!r || !r.ok) {
    ZOOM.error = L((r && r.error) || 'Premiere did not answer.');
    log('Auto zoom: ' + ((r && r.error) || 'no answer'));
    renderZoomPanel();
    return r;
  }
  ZOOM.done = r;
  log('🔍 Auto zoom: ' + r.zoomed + ' zoom(s) — "' + r.sequence + '"' + (r.animated ? ', ' + r.animated + ' left alone (own animation)' : ''));
  renderZoomPanel();
  return r;
}
function toggleZoomPanel() {
  const p = $('zoomPanel');
  if (!p) return;
  const open = p.style.display === 'none';
  closeMemoryPanel();
  closeClientPanel();
  closeCleanupPanel();
  p.style.display = open ? '' : 'none';
  if (open) {
    const b = $('revZoom');
    if (b && typeof b.offsetTop === 'number' && b.offsetHeight) p.style.top = (b.offsetTop + b.offsetHeight + 4) + 'px';
    ZOOM = { items: [] };
    zoomFind();
    renderZoomPanel();
  }
}
function closeZoomPanel() {
  const p = $('zoomPanel');
  if (p) p.style.display = 'none';
}

// ── Review step bar (1.16.25) ────────────────────────────────────────────────
// One row under the review title shows the way through, in order:
// ① Text (doubtful words left, or ✓) → ② ✂ Clean up → ③ 🔍 Zoom → ④ 🎨 Style
// → ⑤ Place. A finished step gets ✓; each step is a button that goes there.
// Clean up / Zoom are Premiere only; Style only where styles can be drawn —
// the numbers follow what is shown.
const STEP_NUMS = ['①', '②', '③', '④', '⑤'];
function reviewDoubtCount() {
  return reviewCues.reduce((n, c) => n + cueMarks(c).length, 0);
}
// 1.95.90 (owner: "the buttons on top - remove anything unnecessary"): in
// Premiere the top is one row - words to check, Clean silence and ⋯; Follow
// Premiere and Files (SRT, VTT, TXT) live in the ⋯ menu.
function revMoreOn() { return !!REV_MORE; }
function initRevMore() {
  const bar = $('reviewSteps');
  const follow = $('revFollow');
  const files = $('reviewExport');
  if (!bar || !follow || !files || REV_MORE || !document.createElement) return;
  const wrap = document.createElement('span');
  wrap.className = 'row-more rev-more';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'revMore';
  btn.className = 'rstep rev-more-btn';
  btn.textContent = '⋯';
  btn.title = L('More');
  btn.setAttribute('aria-label', L('More'));
  btn.setAttribute('aria-haspopup', 'menu');
  btn.setAttribute('aria-expanded', 'false');
  const menu = document.createElement('div');
  menu.className = 'row-menu';
  menu.id = 'revMoreMenu';
  menu.setAttribute('role', 'menu');
  [follow, files].forEach((b) => {
    b.className = 'tool';
    b.setAttribute('role', b === follow ? 'menuitemcheckbox' : 'menuitem');
    b.style.display = '';
    menu.appendChild(b);
  });
  if (files.removeAttribute) files.removeAttribute('data-i18n');   // (its words come from syncReviewSteps)
  files.textContent = '⬇ ' + L('Save SRT, VTT, TXT');
  const close = () => { wrap.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', (e) => {
    if (e && e.stopPropagation) e.stopPropagation();
    const open = !wrap.classList.contains('open');
    wrap.classList.toggle('open', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  files.addEventListener('click', close);
  follow.addEventListener('click', () => setTimeout(syncReviewSteps, 0));
  wrap.appendChild(btn);
  wrap.appendChild(menu);
  // 1.95.91 the ⋯ sits in the header's corner (the tools line keeps the tools)
  const head = document.querySelector ? document.querySelector('#review .review-head') : null;
  (head || bar).appendChild(wrap);
  REV_MORE = btn;
  REV_MORE_CLOSE = close;
}
let REV_MORE = null, REV_MORE_CLOSE = null;
function syncReviewSteps() {
  const box = $('reviewSteps');
  if (!box) return;
  const tools = cleanupAvailable();
  const strip = $('styleStrip');
  const styles = !!(strip && strip.style.display !== 'none');
  const doubts = reviewDoubtCount();
  // 1.54 (owner: "too many steps, confusing"): only the main tools on top —
  // Text and Clean up (with the parts marked ✂ in the text); Zoom a small
  // icon; Style and Place are already at the bottom (the style row and the
  // big Place button), so no numbered steps and no repeats up here
  let marked = 0;
  try { marked = findTextCuts(reviewCues).length; } catch (e) {}
  void styles; void STEP_NUMS;
  const steps = [
    // 1.94.94 (owner: "anything that confuses or has no function goes"):
    // "Text ✓" did nothing useful - it shows only when words wait for a check
    ['stepText', doubts > 0, '⚠ ' + doubts + ' ' + L(doubts === 1 ? 'word to check' : 'words to check'), 'warn'],
    ['revSilence', tools, '🔇 ' + L('Clean silence'), ''],
    ['revCleanup', tools && !instantCutOn(), '✂ ' + L('Edit with text') + (marked ? ' · ' + marked : '') + (CLEAN && CLEAN.done ? ' ✓' : ''), marked ? 'warn' : (CLEAN && CLEAN.done ? 'done' : '')],
    // 1.95.55 a bare 🔍 read as "search": Auto zoom was never found
    // 1.95.90 (owner: "the zoom - did it really work or disappoint?"): it
    // found one spot in a normal video and asked three settings first, so
    // the button is gone (the code stays for a better comeback)
    ['revZoom', false, '', ''],
    ['revFollow', tools, '👁 ' + L('Follow Premiere'), followOn() ? 'done' : ''],
    ['stepStyle', false, '', ''],
    ['stepPlace', false, '', ''],
  ];
  if (revMoreOn()) {                      // 1.95.90: in the ⋯ menu, with its state
    const f = $('revFollow');
    if (f) {
      f.textContent = '👁 ' + L('Follow Premiere') + (followOn() ? ' ✓' : '');
      f.setAttribute('aria-checked', followOn() ? 'true' : 'false');
    }
    const x = $('reviewExport');
    if (x) x.textContent = '⬇ ' + L('Save SRT, VTT, TXT');
    const m = REV_MORE;
    if (m) { m.title = L('More'); m.setAttribute('aria-label', L('More')); }
  }
  steps.forEach(([id, show, text, cls]) => {
    const b = $(id);
    if (!b || (revMoreOn() && (id === 'revFollow' || id === 'reviewExport'))) return;   // (the ⋯ menu's own)
    b.style.display = show ? '' : 'none';
    if (!show) return;
    b.textContent = text;
    b.className = 'rstep' + (cls ? ' ' + cls : '');
  });
}
// ① goes to the first doubtful word (selected, so typing replaces it).
function goFirstDoubt() {
  for (let i = 0; i < reviewCues.length; i++) {
    const r = cueMarks(reviewCues[i])[0];
    if (!r) continue;
    focusReviewCue(i, r.start);
    const row = $('reviewList') && $('reviewList').children[i];
    const ta = row && row.querySelector ? row.querySelector('textarea') : null;
    try { if (ta && ta.setSelectionRange) ta.setSelectionRange(r.start, r.end); } catch (e) {}
    try { if (row && row.scrollIntoView) row.scrollIntoView({ block: 'center' }); } catch (e) {}
    return i;
  }
  focusReviewCue(0, 0);
  return -1;
}
// ── ✔ Check words in the panel (1.52; the Studio has had it since 1.48) ──────
// One pass over the doubtful (orange) words: the Premiere playhead goes to the
// word; Enter = it is right (no longer doubtful) or the typed fix goes in and,
// one word for one word, is learned in 🧠; Tab = next, Shift+Tab = back,
// ↑ = to the word again, Esc = stop; Alt+1..3 = a suggestion (🧠 memory, this
// video's words, the Amharic dictionary). Every step is one undo.
const PCHK = { on: false, done: 0, note: '', at: [0, 0] };
function panelDoubts() {
  const out = [];
  reviewCues.forEach((c, i) => cueMarks(c).forEach((r) => out.push({ i, start: r.start, end: r.end, spell: r.spell, word: String(c.text).slice(r.start, r.end) })));
  return out;
}
function panelCheckFixes() {
  let f = {};
  try { f = activeFixes(loadFixStore()); } catch (e) {}
  try { if (REVIEW_AUTOFIX && REVIEW_AUTOFIX.rules) f = Object.assign({}, f, REVIEW_AUTOFIX.rules); } catch (e) {}
  return f;
}
function startPanelCheck() {
  PCHK.on = true; PCHK.done = 0; PCHK.note = ''; PCHK.at = [0, 0];
  amhDict(); spellIdx();
  showPanelCheck(false);
}
function stopPanelCheck() {
  PCHK.on = false;
  const c = $('chkCard');
  if (c) c.remove();
  const list = $('reviewList');
  if (list) Array.prototype.forEach.call(list.children || [], (r) => r.classList && r.classList.remove('chk-row'));
}
// the next doubtful word at/after PCHK.at (or before it, back); wraps around
function showPanelCheck(back) {
  if (!PCHK.on) return;
  const all = panelDoubts();
  const key = (d) => d.i * 1e6 + d.start;
  const at = PCHK.at[0] * 1e6 + PCHK.at[1];
  let d = back ? all.slice().reverse().find((x) => key(x) < at) : all.find((x) => key(x) >= at);
  if (!d) d = back ? all[all.length - 1] : all[0];
  let card = $('chkCard');
  const list = $('reviewList');
  if (!card) {
    card = document.createElement('div');
    card.id = 'chkCard';
    card.className = 'chk-card';
    if (list && list.parentNode) list.parentNode.insertBefore(card, list);
  }
  card.textContent = '';
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const head = el('div', 'chk-head');
  if (!d) {
    head.appendChild(el('b', 'chk-ok', '✓ ' + L('Every word is checked') + (PCHK.done ? ' (' + PCHK.done + ')' : '')));
    if (PCHK.note) head.appendChild(el('span', 'chk-note', PCHK.note));
    const x = el('button', 'chk-x', '✕'); x.type = 'button';
    x.addEventListener('click', stopPanelCheck);
    head.appendChild(x);
    card.appendChild(head);
    PCHK.on = false;
    setTimeout(() => { if (!PCHK.on) stopPanelCheck(); }, 4000);
    return;
  }
  PCHK.at = [d.i, d.start];
  head.appendChild(el('b', 'chk-left', '⚠ ' + all.length + ' ' + L('left')));
  if (PCHK.done) head.appendChild(el('span', '', '✓ ' + PCHK.done + ' ' + L('checked')));
  if (PCHK.note) head.appendChild(el('span', 'chk-note', PCHK.note));
  const x = el('button', 'chk-x', '✕'); x.type = 'button'; x.title = L('Stop') + ' (Esc)';
  x.addEventListener('click', stopPanelCheck);
  head.appendChild(x);
  card.appendChild(head);
  // the caption, the word marked
  const cue = reviewCues[d.i];
  const t = String(cue.text || '');
  const ctx = el('div', 'chk-ctx');
  ctx.appendChild(document.createTextNode(noEmph(t.slice(0, d.start))));
  ctx.appendChild(el('mark', '', noEmph(d.word)));
  ctx.appendChild(document.createTextNode(noEmph(t.slice(d.end))));
  card.appendChild(ctx);
  const row = el('div', 'chk-row-in');
  const was = noEmph(d.word).trim();
  const inp = el('input', 'chk-in');
  inp.type = 'text'; inp.value = was; inp.setAttribute('dir', 'auto');
  inp.setAttribute('data-amh-type', '1');
  const ok = el('button', 'btn btn-primary chk-okb', ''); ok.type = 'button';
  const sync = () => { ok.textContent = '✓ ' + (inp.value.replace(/\s+/g, ' ').trim() === was ? L('Correct') : L('Fix')); };
  inp.addEventListener('input', sync); sync();
  const wordTime = cue.start + (cue.end - cue.start) * (d.start / Math.max(1, t.length));
  const hear = () => { try { seekPlayhead(Math.max(0, wordTime - 0.3)); } catch (e) {} };
  const play = el('button', 'btn', '▶'); play.type = 'button'; play.title = L('To the word') + ' (↑)';
  const next = el('button', 'btn', '→'); next.type = 'button'; next.title = L('Skip') + ' (Tab)';
  [inp, ok, play, next].forEach((b) => row.appendChild(b));
  card.appendChild(row);
  let sug = suggestWords(d.word, reviewCues, panelCheckFixes(), 3, AMH_DICT);
  if (d.spell) {
    const hint = spellCheck(d.word, spellIdx(), spellOkMap());
    if (hint && hint.suggest) sug = [hint.suggest].concat(sug.filter((x) => x !== hint.suggest)).slice(0, 3);
  }
  if (sug.length) {
    const sr = el('div', 'chk-sug');
    sug.forEach((w2, k) => {
      const b = el('button', '', w2); b.type = 'button'; b.title = 'Alt+' + (k + 1);
      b.addEventListener('click', () => { inp.value = w2; sync(); apply(); });
      sr.appendChild(b);
    });
    card.appendChild(sr);
  }
  if (list) {
    Array.prototype.forEach.call(list.children || [], (r, k) => r.classList && r.classList.toggle('chk-row', k === d.i));
    const r = list.children && list.children[d.i];
    try { if (r && r.scrollIntoView) r.scrollIntoView({ block: 'nearest' }); } catch (e) {}
  }
  hear();
  try { inp.focus(); inp.select(); } catch (e) {}
  function apply() {
    const v = inp.value.replace(/\s+/g, ' ').trim();
    const c = reviewCues[d.i];
    const clean = (w) => noEmph(String(w || '')).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (v === was) {
      pushReviewUndo('check');
      c.doubt = (c.doubt || []).filter((w) => clean(w) !== clean(was));
      if (d.spell) { spellRemember(clean(was)); PCHK.note = '🔤 ' + clean(was) + ' — ' + L('kept as a right word'); }
      PCHK.at = [d.i, d.end];
    } else {
      pushReviewUndo('edit');
      const s = String(c.text || '');
      const lead = (d.word.match(/^[*~]+/) || [''])[0], trail = (d.word.match(/[*~]+$/) || [''])[0];
      const nt = (s.slice(0, d.start) + (v ? lead + v + trail : '') + s.slice(d.end)).replace(/\s{2,}/g, ' ').trim();
      spellTyped(c, s, nt);
      keepWordTimes(c, s, nt);
      c.text = nt;
      c.doubt = (c.doubt || []).filter((w) => clean(w) !== clean(was));
      if (v && !/\s/.test(v)) {
        try {
          const st = loadFixStore();
          rememberFix(st, was, v, true);
          saveFixStore(st);
          syncMemoryButton();
          PCHK.note = '🧠 ' + was + ' → ' + v;
        } catch (e) {}
      }
      PCHK.at = [d.i, d.start + (v ? (lead + v + trail).length : 0)];
    }
    PCHK.done++;
    renderReview();
    showPanelCheck(false);
  }
  ok.addEventListener('click', apply);
  play.addEventListener('click', hear);
  next.addEventListener('click', () => { PCHK.at = [d.i, d.end]; showPanelCheck(false); });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); apply(); }
    else if (e.key === 'Tab') { e.preventDefault(); if (e.shiftKey) { PCHK.at = [d.i, d.start]; showPanelCheck(true); } else { PCHK.at = [d.i, d.end]; showPanelCheck(false); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); hear(); }
    else if (e.key === 'Escape') { e.preventDefault(); stopPanelCheck(); }
    else if (e.altKey && /^[1-3]$/.test(e.key) && sug[Number(e.key) - 1]) { e.preventDefault(); inp.value = sug[Number(e.key) - 1]; sync(); apply(); }
  });
}
function initReviewSteps() {
  const on = (id, fn) => { const b = $(id); if (b) b.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); fn(); }); };
  // ① Text: the doubtful words, one by one (1.52); none left -> the first caption
  on('stepText', () => { if (reviewDoubtCount() && !IS_APP_MODE()) startPanelCheck(); else goFirstDoubt(); });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'F7' || IS_APP_MODE() || !$('review') || !$('review').classList.contains('show')) return;
    e.preventDefault();
    if (PCHK.on) stopPanelCheck(); else if (reviewDoubtCount()) startPanelCheck();
  });
  on('stepStyle', () => {
    const s = $('styleStrip');
    try { if (s && s.scrollIntoView) s.scrollIntoView({ block: 'nearest' }); } catch (e) {}
  });
  on('stepPlace', () => {
    const b = $('reviewPlace');
    if (!b) return;
    try { if (b.scrollIntoView) b.scrollIntoView({ block: 'nearest' }); if (b.focus) b.focus(); } catch (e) {}
    b.classList.add('pulse');
    setTimeout(() => b.classList.remove('pulse'), 1400);
  });
}

// ── What will be captioned (1.16.25) ────────────────────────────────────────
// A line under Source, before Generate: the clip (or the edit) the panel would
// use right now, with its length — or, in orange, why there is nothing to use.
// Asked again when the mouse comes back to the panel (the editor just clicked
// something in the timeline), when the source changes, and after a run.
let SRC_PEEK_BUSY = false;
let SRC_PEEK_AT = 0;
// 1.95.56 Premiere tells a panel nothing when a sequence is made or a clip
// dropped: "No sequence is open" stayed until the mouse came back to the
// panel. While the line says the timeline is empty (cheap to ask) it looks
// again by itself; a timeline with clips is never polled.
let SRC_RETRY = null;
const SRC_RETRY_MS = 2500;
// 1.95.56 a source picked while the last look was still out: the old answer
// (Whole Edit's "zz_talk · 1 clip") was shown under Selected Clip. A forced
// look that finds one running now waits for it and runs after.
let SRC_PEEK_AGAIN = false;
function srcRetry(on) {
  if (SRC_RETRY) { clearTimeout(SRC_RETRY); SRC_RETRY = null; }
  if (!on) return;
  SRC_RETRY = setTimeout(() => { SRC_RETRY = null; refreshSourceLine(true); }, SRC_RETRY_MS);
}
async function refreshSourceLine(force) {
  const el = $('srcLine');
  if (!el || IS_APP_MODE()) return null;
  const now = Date.now();
  if (SRC_PEEK_BUSY && force) { SRC_PEEK_AGAIN = true; return null; }
  if (SRC_PEEK_BUSY || reviewOpen || (!force && now - SRC_PEEK_AT < 1500)) return null;
  srcRetry(false);
  const src = SOURCE;
  if ($('runBtn') && $('runBtn').disabled && $('progWrap') && $('progWrap').style.display !== 'none') return null;   // a run is going
  SRC_PEEK_BUSY = true;
  SRC_PEEK_AT = now;
  followShape();
  const show = (ok, text) => {
    if (SOURCE !== src) { SRC_PEEK_AGAIN = true; return; }   // asked for another source meanwhile
    el.className = 'src-line ' + (ok ? 'ok' : 'warn'); el.textContent = text; el.style.display = '';
    // 1.95.55 the editor fixed what stopped the run (opened a sequence, picked
    // a clip): the red "check the message" and its fix buttons go away
    if (ok && runFailed && !LAST_FAIL && !runInProgress) {
      runFailed = false;
      hideRunFix();
      setProgress(0, '');
      setStatus('ready', 'ready');
    }
  };
  try {
    if (SOURCE === 'clip') {
      const c = await getSelectedClip();
      if (c && c.ok && c.name) {
        const at = /playhead/.test(String(c.via || '')) ? ' · ' + L('the clip under the playhead') : '';
        show(true, '▶ ' + c.name + ' · ' + fmtDur(c.duration) + at);
      } else if (c && !c.ok && /no active (sequence|composition)/i.test(String(c.error || ''))) {
        // 1.95.57 Selected Clip in a new project said "select the clip on the
        // timeline" - there was no timeline yet
        show(false, '⚠ ' + L(IS_AE ? 'No composition is open. Open your comp and click its timeline, then press Generate Captions.' : 'No sequence is open — drag your video onto the timeline.'));
        srcRetry(true);
      } else {
        show(false, '⚠ ' + L(IS_AE ? 'Select the layer with the speech in the composition.' : 'Select the clip with the speech on the timeline.'));
      }
    } else {
      const info = await getSequenceInfo(SOURCE === 'whole');
      const clips = ((info && info.clips) || []).filter((x) => !x.unsupported);
      if (info && info.ok && clips.length) {
        const a = Math.min.apply(null, clips.map((x) => x.timelineStart));
        const b = Math.max.apply(null, clips.map((x) => x.timelineStart + x.duration));
        if (SOURCE === 'work') {
          // 1.95.56 the part that gets captions (it read exactly like Whole Edit)
          const lo = Math.max(a, Number(info.inPoint) || 0);
          const hi = Math.min(b, Number(info.outPoint) > lo ? Number(info.outPoint) : b);
          show(true, '▶ ' + L('Work Area') + ' ' + fmtDur(lo) + '–' + fmtDur(hi) + ' · ' + clips.length + ' ' + L(clips.length === 1 ? 'clip' : 'clips'));
        } else {
          show(true, '▶ ' + (info.sequence ? info.sequence + ' · ' : '') + clips.length + ' ' + L(clips.length === 1 ? 'clip' : 'clips') + ' · ' + fmtDur(b - a));
        }
      } else if (info && !info.ok && /no active (sequence|composition)/i.test(String(info.error || ''))) {
        // 1.95.55 a new project: not "no clips in this sequence" - there is none
        show(false, '⚠ ' + L(IS_AE ? 'No composition is open. Open your comp and click its timeline, then press Generate Captions.' : 'No sequence is open — drag your video onto the timeline.'));
        srcRetry(true);
      } else {
        // an empty timeline: look again soon (Work Area with clips outside it is not empty)
        if (info && info.ok && !((info.clips || []).length) && !info.outside) srcRetry(true);
        show(false, '⚠ ' + L(SOURCE === 'work' ? 'Nothing with speech inside the Work Area — move the Work Area bar over your video.' : 'No clips with speech in this sequence.'));
      }
    }
  } catch (e) {
    el.style.display = 'none';
  } finally {
    SRC_PEEK_BUSY = false;
  }
  if (SRC_PEEK_AGAIN) { SRC_PEEK_AGAIN = false; return refreshSourceLine(true); }
  return el.textContent;
}
function initSourceLine() {
  if (IS_APP_MODE()) return;
  const body = document.querySelector ? document.querySelector('.panel-body') : null;
  if (body) body.addEventListener('mouseenter', () => refreshSourceLine(false));
  window.addEventListener('focus', () => refreshSourceLine(false));
  document.querySelectorAll('#srcSeg button').forEach((b) => b.addEventListener('click', () => refreshSourceLine(true)));
  setTimeout(() => refreshSourceLine(true), 1200);
}

// ── Words per caption (1.16.25) ─────────────────────────────────────────────
// One row: 1 (karaoke) · 2 · 3 · 4 · 5 — instead of "Karaoke / Grouped" plus a
// number box (both kept, hidden, as the settings underneath).
function syncWpc() {
  const n = CAP === 'words' ? 1 : GROUP_SIZE;
  document.querySelectorAll('#wpcSeg button').forEach((b) => b.classList.toggle('active', Number(b.dataset.wpc) === n));
}
function setWpc(n) {
  n = Math.max(1, Math.min(12, Number(n) || 1));
  CAP = n === 1 ? 'words' : 'grouped';
  if (n > 1) { GROUP_SIZE = n; if ($('groupSize')) $('groupSize').value = n; saveSettings({ group: n }); }
  saveSettings({ cap: CAP });
  document.querySelectorAll('#capSeg button').forEach((x) => x.classList.toggle('active', x.dataset.cap === CAP));
  syncWpc();
}

function nudgeReview(i, delta) {
  const cue = reviewCues[i];
  if (!cue) return;
  pushReviewUndo('shift');
  cue.start = Math.max(0, cue.start + delta);
  cue.end = Math.max(cue.start + 0.3, cue.end + delta);
  renderReview();
}

// Split at the cursor (snapped to the nearest space), or in the middle when
// the cursor is not inside the text. The time is shared by the length of the
// two halves. Returns the index of the second half, or -1.
function splitReview(i, pos) {
  const cue = reviewCues[i];
  if (!cue) return -1;
  const parts = splitTextAt(cue.text || '', pos);
  if (!parts) return -1;
  pushReviewUndo('split');
  const [first, second] = parts;
  const frac = (first.length + 1) / (first.length + second.length + 2);
  const cutAt = cue.start + (cue.end - cue.start) * Math.max(0.1, Math.min(0.9, frac));
  const original = cue.end;
  const keep = (words) => (words || []).filter((w) => doubtRanges(second, [w]).length);
  const secondCue = { start: Math.max(cue.start + 0.3, cutAt), end: original, text: second, _id: 'n' + (REVIEW_NEXT_ID++) };
  if (cue.speaker) secondCue.speaker = cue.speaker;
  if (cue.doubt) secondCue.doubt = keep(cue.doubt);
  if (cue._fixed) secondCue._fixed = keep(cue._fixed);
  cue.text = first;
  cue.end = secondCue.start;
  cue._caret = undefined;
  reviewCues.splice(i + 1, 0, secondCue);
  clearRowHint();
  renderReview();
  return i + 1;
}

function mergeReview(i) {
  if (!canJoin(i)) return;
  const cue = reviewCues[i];
  const next = reviewCues[i + 1];
  pushReviewUndo('join');
  cue.text = (cleanCueLines(cue.text) + ' ' + cleanCueLines(next.text)).trim();
  cue.end = next.end;
  if (next.doubt) cue.doubt = (cue.doubt || []).concat(next.doubt);
  if (next._fixed) cue._fixed = (cue._fixed || []).concat(next._fixed);
  reviewCues.splice(i + 1, 1);
  clearRowHint();
  renderReview();
}

function deleteReviewCue(i) {
  if (!reviewCues[i]) return;
  pushReviewUndo('delete');
  reviewCues.splice(i, 1);
  clearRowHint();
  renderReview();
}

// A new empty caption right after caption `i` (or at the end), in the gap
// when there is one. Returns its index.
function addReviewCue(i) {
  pushReviewUndo('add');
  const prev = i >= 0 ? reviewCues[i] : reviewCues[reviewCues.length - 1];
  const next = i >= 0 ? reviewCues[i + 1] : null;
  const start = prev ? prev.end : 0;
  const end = next ? Math.max(start + 0.3, Math.min(start + 2, next.start)) : start + 2;
  const at = i >= 0 ? i + 1 : reviewCues.length;
  reviewCues.splice(at, 0, { start, end, text: '', _id: 'n' + (REVIEW_NEXT_ID++) });
  renderReview();
  return at;
}

// 1.95.58 + Add caption where the editor is (the playhead), not after the
// last caption (live job: added at 19.5-21.5 s, past a 19.6 s video, while
// the playhead was at 15 s). Inside a caption: right after it. In a gap: the
// gap, from the playhead, up to 2 s.
function addReviewCueAt(t) {
  t = Number(t);
  if (!isFinite(t) || t < 0 || !reviewCues.length) return addReviewCue(-1);
  const inside = reviewCues.findIndex((c) => t >= c.start && t < c.end);
  if (inside >= 0) return addReviewCue(inside);
  let i = -1;
  for (let k = 0; k < reviewCues.length; k++) if (reviewCues[k].end <= t) i = k;
  const next = reviewCues[i + 1] || null;
  if (!next) return addReviewCue(-1);                       // after the last caption: as before
  pushReviewUndo('add');
  const start = Math.max(t, i >= 0 ? reviewCues[i].end : 0);
  const end = Math.max(start + 0.3, Math.min(start + 2, next.start));
  if (end > next.start) return addReviewCue(i >= 0 ? i : -1);   // no room: right after the previous one
  reviewCues.splice(i + 1, 0, { start, end, text: '', _id: 'n' + (REVIEW_NEXT_ID++) });
  renderReview();
  return i + 1;
}

// The doubtful words still present in a cue's (possibly edited) text.
function cueDoubts(cue) {
  const t = String((cue && cue.text) || '');
  return ((cue && cue.doubt) || []).filter((w) => w && doubtRanges(t, [w]).length);
}
function closeRowMenus() {
  const list = $('reviewList');
  const open = list && list.querySelectorAll ? list.querySelectorAll('.row-more') : [];
  for (let k = 0; k < open.length; k++) open[k].classList.remove('open');
}
// Each caption box is exactly as tall as its text (one line = one line).
// 1.94.48: a caption box takes its height from the copy of its text behind it
// (CSS), so nothing is measured here any more. Measuring cost one forced
// layout per caption - 650 ms for 200 captions on every redraw and resize.
function fitReviewBox() {}
function fitReviewBoxes() {}
function updateReviewCount() {
  const toCheck = reviewCues.filter((c) => cueDoubts(c).length).length;
  // 1.95.57 "⚠ 6 to check" (captions) next to "⚠ 7 words to check" (words):
  // two numbers for one thing. The orange button says it when it shows.
  const said = reviewDoubtCount() > 0;                    // = when the orange button shows
  $('reviewCount').textContent = L(reviewCues.length + ' caption' + (reviewCues.length === 1 ? '' : 's')) +
    (toCheck && !said ? ' · ⚠ ' + L(toCheck + ' to check') : '');
}

function writeReviewSrt(outDir) {
  // This file is what Premiere shows: speaker changes as "– ", never "[S1]".
  const out = displaySrtTextFromCues(reviewCues);
  const dest = path.join(outDir || os.tmpdir(), 'amh_review_' + Date.now() + '.srt');
  try { fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 }); fs.chmodSync(path.dirname(dest), 0o700); } catch (e) {}
  fs.writeFileSync(dest, out, { encoding: 'utf8', mode: 0o600 });
  protectTempFile(dest);
  return dest;
}

// ── Caption styles (1.11) ───────────────────────────────────────────────────
// Plain = the host's own captions (Premiere caption track / AE text layer),
// editable there. A style is drawn by our ffmpeg into a transparent video
// layer (amh_styles.py, Noto Sans Ethiopic) that goes on an empty video track
// above the footage. If anything fails, the plain captions are placed
// instead, so the editor never ends up with nothing. The strip only shows
// when this computer's ffmpeg can draw them (libass).
const STYLE_LIST = ['plain', 'glide', 'spotlight', 'bounce', 'karaoke', 'fill', 'highlight', 'bold', 'podcast', 'reveal', 'typewriter',
  'pop', 'word', 'impact', 'neon', 'retro', 'habesha', 'cinema', 'clean'];
// 1.66: caption templates - professional looks that the editor can change
// (the engine has the full look: amh_styles.TEMPLATES).
// 1.94.84: one-line looks only (the stacked ones were removed; TEMPLATE_ALIASES)
const TEMPLATE_LIST = [
  // 1.95.78 the Pro looks: first everywhere (PRO_LOOKS)
  'proclean', 'probold', 'prohighlight', 'prokaraoke', 'prooneword', 'protv', 'procinema', 'progold',
  'kvoice', 'ksilk', 'kgold', 'kglide', 'klight', 'kpen', 'kcarve', 'kglass', 'kpearl', 'kember', 'kcrystal', 'krose', 'kmended', 'kdust', 'kmercury', 'kmirror', 'kfrost', 'ksmoke', 'ksatin', 'klamp', 'kaurora', 'ktitan', 'ksunrise', 'kmoon', 'kamber', 'kgarden', 'kprism', 'klagoon', 'ksapphire', 'kchampagne', 'kwindow', 'kvelvet', 'kduo', 'kheat', 'kiris', 'kink', 'kpolar', 'kgloss', 'kbeam', 'kjelly', 'kstand', 'kspin', 'kflag', 'kdrop', 'krush', 'ktwist', 'kswirl', 'kfan', 'kripple', 'kpour', 'korbit', 'kbrake', 'kzip', 'kfold', 'kslice', 'kreel', 'kblock', 'kswing', 'kboard', 'kretro', 'kpunch', 'kdots', 'klines', 'kkeys', 'kglitch', 'ksketch', 'kstitch', 'kpixel', 'keclipse', 'kstretch', 'kfilament', 'kdunes', 'kcollage',   // the premium looks: every letter moves on its own curve (amh_styles._kinetic)
  'modern', 'minimal', 'subtitle', 'documentary', 'editorial', 'boldpop', 'creator', 'bouncy', 'limepunch',
  'snap', 'comic', 'sweep', 'arch', 'gradient', 'ocean', 'fire', 'hotpink', 'story', 'neonglow', 'flicker',
  'ice', 'retrowave', 'hacker', 'luxgold', 'royal', 'goldword', 'archgold', 'goldbox', 'goldchips', 'glass',
  'paperink', 'sticker', 'newsbar', 'chips', 'candychips', 'brush', 'handwritten'];
const TEMPLATE_NAMES = {
  proclean: 'Clean', probold: 'Bold', prohighlight: 'Highlight', prokaraoke: 'Karaoke', prooneword: 'One word',
  protv: 'TV box', procinema: 'Cinema', progold: 'Gold',
  kvoice: 'Voice', ksilk: 'Silk', kgold: 'Key word', kglide: 'Card', klight: 'Gold light', kpen: 'Pen', kcarve: 'Carved', kglass: 'Glass', kpearl: 'Pearl', kember: 'Ember', kcrystal: 'Crystal', krose: 'Rose gold', kmended: 'Mended', kdust: 'Gold dust', kmercury: 'Mercury', kmirror: 'Mirror', kfrost: 'Frost', ksmoke: 'Smoke', ksatin: 'Satin', klamp: 'Lamp', kaurora: 'Aurora', ktitan: 'Titanium', ksunrise: 'Sunrise', kmoon: 'Moon', kamber: 'Amber', kgarden: 'Garden', kprism: 'Prism', klagoon: 'Lagoon', ksapphire: 'Sapphire', kchampagne: 'Champagne', kwindow: 'Window', kvelvet: 'Velvet', kduo: 'Duo', kheat: 'Heat', kiris: 'Iris', kink: 'Ink', kpolar: 'Polar', kgloss: 'Gloss', kbeam: 'Beam', kjelly: 'Jelly', kstand: 'Stand', kspin: 'Spin', kflag: 'Flag', kdrop: 'Drop', krush: 'Rush', ktwist: 'Twist', kswirl: 'Swirl', kfan: 'Fan', kripple: 'Ripple', kpour: 'Pour', korbit: 'Orbit', kbrake: 'Brake', kzip: 'Zip', kfold: 'Fold', kslice: 'Slice', kreel: 'Reel', kblock: 'Block', kswing: 'Swing', kboard: 'Board', kretro: 'Retro', kpunch: 'Punch', kdots: 'Dots', klines: 'Lines', kkeys: 'Keys', kglitch: 'Glitch', ksketch: 'Sketch', kstitch: 'Stitch', kpixel: 'Pixel', keclipse: 'Eclipse', kstretch: 'Stretch', kfilament: 'Filament', kdunes: 'Dunes', kcollage: 'Collage',
  modern: 'Modern', minimal: 'Minimal', subtitle: 'Subtitle', documentary: 'Documentary',
  editorial: 'Editorial', boldpop: 'Bold Pop', creator: 'Creator', bouncy: 'Bouncy', limepunch: 'Lime Punch',
  snap: 'Snap', comic: 'Comic', sweep: 'Sweep', arch: 'Arch', gradient: 'Gradient', ocean: 'Ocean',
  fire: 'Fire', hotpink: 'Hot Pink', story: 'Story', neonglow: 'Neon Glow', flicker: 'Flicker', ice: 'Ice',
  retrowave: 'Retro Wave', hacker: 'Hacker', luxgold: 'Luxury Gold', royal: 'Royal', goldword: 'Gold Word',
  archgold: 'Arch Gold', goldbox: 'Gold Box', goldchips: 'Gold Chips', glass: 'Glass Box', paperink: 'Paper',
  sticker: 'Sticker', newsbar: 'News Bar', chips: 'Chips', candychips: 'Candy Chips', brush: 'Brush',
  handwritten: 'Handwritten',
};
// the font each template comes with (the editor's font choice starts there)
const TEMPLATE_FONTS = {
  proclean: 'sansmedium', probold: 'sansblack', prohighlight: 'sansblack', prokaraoke: 'sansblack',
  prooneword: 'sansblack', protv: 'sansmedium', procinema: 'serifmedium', progold: 'serifblack',
  kvoice: 'sanssemi', ksilk: 'sanssemi', kgold: 'sanssemi', kglide: 'sanssemi', klight: 'sanssemi', kpen: 'sanssemi', kcarve: 'sanssemi', kglass: 'sanssemi', kpearl: 'sanssemi', kember: 'sanssemi', kcrystal: 'sanssemi', krose: 'sanssemi', kmended: 'sanssemi', kdust: 'sanssemi', kmercury: 'sanssemi', kmirror: 'sanssemi', kfrost: 'sanssemi', ksmoke: 'sanssemi', ksatin: 'sanssemi', klamp: 'sanssemi', kaurora: 'sanssemi', ktitan: 'sanssemi', ksunrise: 'sanssemi', kmoon: 'sanssemi', kamber: 'sanssemi', kgarden: 'sanssemi', kprism: 'sanssemi', klagoon: 'sanssemi', ksapphire: 'sanssemi', kchampagne: 'sanssemi', kwindow: 'sanssemi', kvelvet: 'sanssemi', kduo: 'sanssemi', kheat: 'sanssemi', kiris: 'sanssemi', kink: 'sanssemi', kpolar: 'sanssemi', kgloss: 'sanssemi', kbeam: 'sanssemi', kjelly: 'sanssemi', kstand: 'sanssemi', kspin: 'sanssemi', kflag: 'sanssemi', kdrop: 'sanssemi', krush: 'sanssemi', ktwist: 'sanssemi', kswirl: 'sanssemi', kfan: 'sanssemi', kripple: 'sanssemi', kpour: 'sanssemi', korbit: 'sanssemi', kbrake: 'sanssemi', kzip: 'sanssemi', kfold: 'sanssemi', kslice: 'sanssemi', kreel: 'sanssemi', kblock: 'sanssemi', kswing: 'sanssemi', kboard: 'sanssemi', kretro: 'sanssemi', kpunch: 'sanssemi', kdots: 'sanssemi', klines: 'sanssemi', kkeys: 'sanssemi', kglitch: 'sanssemi', ksketch: 'sanssemi', kstitch: 'sanssemi', kpixel: 'sanssemi', keclipse: 'sanssemi', kstretch: 'sanssemi', kfilament: 'sanssemi', kdunes: 'sanssemi', kcollage: 'sanssemi',
  modern: 'sansblack', minimal: 'sansmedium', subtitle: 'sansmedium', documentary: 'serifmedium',
  editorial: 'serifmedium', boldpop: 'sansblack', creator: 'sansblack', bouncy: 'sansblack',
  limepunch: 'sanscondblack', snap: 'sansblack', comic: 'washra', sweep: 'sansblack', arch: 'sansblack',
  gradient: 'sansblack', ocean: 'sansblack', fire: 'sansblack', hotpink: 'sansblack', story: 'menberemedium',
  neonglow: 'sansmedium', flicker: 'sansmedium', ice: 'sansmedium', retrowave: 'sansblack', hacker: 'hibur',
  luxgold: 'serifblack', royal: 'serifmedium', goldword: 'serifblack', archgold: 'serifblack',
  goldbox: 'serifmedium', goldchips: 'sansmedium', glass: 'sansmedium', paperink: 'serifmedium',
  sticker: 'sansblack', newsbar: 'sansmedium', chips: 'sansmedium', candychips: 'menberemedium', brush: 'tint',
  handwritten: 'fantuwua',
};
// the removed stacked looks -> the one-line look an old setting opens with
// (the same map as amh_styles.TEMPLATE_ALIASES)
const TEMPLATE_ALIASES = {
  reels: 'boldpop', reelsgold: 'luxgold', reelsblue: 'ocean', kinetic: 'boldpop', kineticpop: 'boldpop',
  kineticice: 'ice', duo: 'creator', duogold: 'royal',
};
const lookId = (id) => TEMPLATE_ALIASES[id] || id;
// every look the editor can pick (the old styles and the templates)
const LOOK_LIST = STYLE_LIST.concat(TEMPLATE_LIST);
const isTemplate = (id) => TEMPLATE_LIST.indexOf(id) >= 0;
// the newest looks get a small NEW mark on their button
// 1.94.5: the first look until the editor picks one (Studio, Premiere, After Effects);
// 1.95.78 the Pro Bold (was the old 'bold')
const STUDIO_FIRST_STYLE = 'probold';
function studioUnchosenPlain(st) {
  if (st !== 'plain' || !IS_APP_MODE()) return false;
  try { return !loadSettings().plainChosen; } catch (e) { return true; }
}
const STYLE_NEW = [];   // 1.94.38: the 1.94.4 pack is not new any more (a future pack goes here)
const STYLE_NAMES = {
  plain: 'Plain', glide: 'Glide', spotlight: 'Spotlight', bounce: 'Bounce', karaoke: 'Karaoke', fill: 'Fill', highlight: 'Highlight', bold: 'Bold', podcast: 'Podcast',
  reveal: 'Reveal', typewriter: 'Typewriter', pop: 'Pop', word: 'Word', impact: 'Impact', neon: 'Neon',
  retro: 'Retro', habesha: 'Habesha', cinema: 'Cinema', clean: 'Clean',
};
// 1.94.58 (S3): the style names in Amharic (an Amharic panel showed only these
// in English). Loanwords people already say stay as they are said (ካራኦኬ,
// ኒዮን, ሪልስ); the rest say what the look is. By id, not through L(): short
// names like 'Word' or 'Clean' are other UI words too. English is unchanged.
const STYLE_NAMES_AM = {
  plain: 'መደበኛ', glide: 'ተንሸራታች', spotlight: 'ስፖትላይት', bounce: 'ዝላይ', karaoke: 'ካራኦኬ', fill: 'ሙሌት', highlight: 'ማድመቂያ',
  bold: 'ደማቅ', podcast: 'ፖድካስት', reveal: 'መገለጥ', typewriter: 'ታይፕራይተር', pop: 'ፖፕ', word: 'ቃል በቃል', impact: 'ኃይለኛ',
  neon: 'ኒዮን', retro: 'ሬትሮ', habesha: 'ሐበሻ', cinema: 'ሲኒማ', clean: 'ንጹሕ',
  modern: 'ዘመናዊ', boldpop: 'ደማቅ ፖፕ', creator: 'ፈጣሪ', comic: 'ኮሚክ', gradient: 'ቀለም ቅልቅል', neonglow: 'ኒዮን ብርሃን',
  glass: 'የመስታወት ሳጥን', subtitle: 'ንዑስ ጽሑፍ', arch: 'ቅስት', editorial: 'የመጽሔት', chips: 'ቺፕስ', paperink: 'ወረቀት',
  story: 'ስቶሪ',
  bouncy: 'ዝላይ ዝላይ', flicker: 'ብልጭታ', snap: 'ፈጣን', luxgold: 'የቅንጦት ወርቅ', goldbox: 'የወርቅ ሳጥን', royal: 'ንጉሣዊ',
  goldword: 'የወርቅ ቃል', sweep: 'ማንሸራተት', limepunch: 'ሎሚ አረንጓዴ', hotpink: 'ደማቅ ሮዝ', ocean: 'ውቅያኖስ', fire: 'እሳት',
  ice: 'በረዶ', retrowave: 'ሬትሮ ሞገድ', hacker: 'ሃከር', minimal: 'ቀለል ያለ', documentary: 'ዘጋቢ ፊልም', newsbar: 'የዜና ባር',
  sticker: 'ስቲከር', candychips: 'ከረሜላ', goldchips: 'የወርቅ ቺፕስ', archgold: 'የወርቅ ቅስት',
  brush: 'ብሩሽ', handwritten: 'የእጅ ጽሑፍ',
  proclean: 'ንጹሕ', probold: 'ደማቅ', prohighlight: 'ማድመቂያ', prokaraoke: 'ካራኦኬ', prooneword: 'አንድ ቃል',
  protv: 'የቲቪ ሳጥን', procinema: 'ሲኒማ', progold: 'ወርቅ',
  kvoice: 'ድምፅ', ksilk: 'ሐር', kgold: 'ቁልፍ ቃል', kglide: 'ካርድ', klight: 'የወርቅ ብርሃን', kpen: 'ብዕር', kcarve: 'የተቀረጸ', kglass: 'መስታወት', kpearl: 'ዕንቁ', kember: 'ፍም', kcrystal: 'ክሪስታል', krose: 'ሮዝ ወርቅ', kmended: 'የተጠገነ', kdust: 'የወርቅ ብናኝ', kmercury: 'ሜርኩሪ', kmirror: 'መስታወት ስባሪ', kfrost: 'ውርጭ', ksmoke: 'ጭስ', ksatin: 'ሳቲን', klamp: 'ፋኖስ', kaurora: 'የሰማይ ቀለማት', ktitan: 'ቲታኒየም', ksunrise: 'ንጋት', kmoon: 'ጨረቃ', kamber: 'ማር', kgarden: 'የአትክልት ቦታ', kprism: 'ፕሪዝም', klagoon: 'ሐይቅ', ksapphire: 'ሰንፔር', kchampagne: 'ሻምፓኝ', kwindow: 'መስኮት', kvelvet: 'ቬልቬት', kduo: 'ሁለት ብርሃን', kheat: 'ሙቀት', kiris: 'አይሪስ', kink: 'ቀለም', kpolar: 'የሰሜን ብርሃን', kgloss: 'አንጸባራቂ', kbeam: 'ጨረር', kjelly: 'ጄሊ', kstand: 'የቆመ', kspin: 'ሽክርክሪት', kflag: 'ባንዲራ', kdrop: 'ጠብታ', krush: 'ጥድፊያ', ktwist: 'ጥምዝ', kswirl: 'አዙሪት', kfan: 'ማራገቢያ', kripple: 'ሞገድ', kpour: 'ፍሰት', korbit: 'ምሕዋር', kbrake: 'ፍሬን', kzip: 'ዚፕ', kfold: 'እጥፋት', kslice: 'ቁራጭ', kreel: 'መዘውር', kblock: 'ብሎክ', kswing: 'ዥዋዥዌ', kboard: 'የበረራ ሰሌዳ', kretro: 'ሬትሮ', kpunch: 'ቁርጥ ወረቀት', kdots: 'ነጠብጣብ', klines: 'መስመሮች', kkeys: 'ቁልፎች', kglitch: 'ግሊች', ksketch: 'ንድፍ', kstitch: 'ስፌት', kpixel: 'ፒክስል', keclipse: 'ግርዶሽ', kstretch: 'ላስቲክ', kfilament: 'አምፖል', kdunes: 'አሸዋ', kcollage: 'ኮላጅ',
};
function styleLabel(id) {
  const en = (typeof TEMPLATE_NAMES !== 'undefined' && TEMPLATE_NAMES[id]) || STYLE_NAMES[id] || id;
  return (typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am' && STYLE_NAMES_AM[id]) || en;
}
let STYLE = 'plain';
let STYLE_OK = false;
// Customize starts closed for every caption: it opens only when pressed.
let STYLE_CUSTOM_OPEN = false;
function styleFilesHere() {
  try {
    return !!(RUNTIME && FFMPEG && fs.existsSync(runtimePath('amh_styles.py')) && fs.existsSync(runtimePath('fonts')));
  } catch (e) { return false; }
}
function checkStyles() {
  if (!styleFilesHere()) { STYLE_OK = false; renderStyleStrip(); return Promise.resolve(false); }
  return new Promise((resolve) => {
    try {
      execFile(FFMPEG, ['-hide_banner', '-filters'], { timeout: 20000, windowsHide: true }, (err, stdout) => {
        STYLE_OK = !err && / subtitles /.test(String(stdout || ''));
        renderStyleStrip();
        resolve(STYLE_OK);
      });
    } catch (e) { STYLE_OK = false; renderStyleStrip(); resolve(false); }
  });
}
function styleNote() {
  if (STYLE === 'plain') {
    return IS_APP_MODE() ? 'Plain: the exported video has no captions — only the .srt file.'
      : 'Plain: ' + HOST_NAME + '\'s own captions — you can edit and restyle them there.';
  }
  // 1.94.5: the Studio says it in one short line (it was three)
  if (IS_APP_MODE()) return !needsTag() ? '' : 'Free version adds a small tag — a license removes it.';
  // 1.94.38 (UI audit: two sentences, always cut off at panel width): one short line
  return !needsTag() ? 'Drawn as a video layer above your video.' : 'Free version adds a small tag — a license removes it.';
}
// 1.95.76: the licensed Premiere line only informs ("Drawn as a video layer…");
// a short panel hides it (st-info) to show more captions. The free-version
// line and Plain's line always show.
// 1.95.100: for a CapCut / DaVinci user, what this look does only in the MP4
// (their captions are texts that stand still; Clean and Cinema lose nothing)
function editorStyleNote() {
  const ed = IS_APP_MODE() ? loadSettings().editor : '';
  const name = ed === 'capcut' ? 'CapCut' : ed === 'davinci' ? 'DaVinci' : '';
  // 1.95.102: DaVinci gets the words only, whatever the style
  if (ed === 'davinci') return typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am' ? 'ስታይሉ ለMP4 ነው፤ ወደ DaVinci ተራ ጽሑፍ ይሄዳል።' : 'The style is for the MP4; DaVinci gets plain text.';
  if (!name || PRO_LOOKS.indexOf(STYLE) < 0 || STYLE === 'proclean' || STYLE === 'procinema') return '';
  const am = typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am';
  if (STYLE === 'prooneword') {
    return am ? 'በ' + name + ' ሙሉ ካፕሽን ይገባል፤ ቃል በቃል በMP4 ብቻ።' : 'Whole captions in ' + name + '; word by word is MP4 only.';
  }
  // a premium look IS its movement: say so plainly
  if (/^k(voice|silk|gold|glide)$/.test(STYLE)) {
    return am ? 'እንቅስቃሴው በMP4 ብቻ፤ በ' + name + ' ቆሞ ይታያል።' : 'It moves in the MP4 only; still text in ' + name + '.';
  }
  return am ? 'የሚቀያየር የቃል ቀለም በMP4 ብቻ፤ በ' + name + ' የለም።' : 'Moving word colours: MP4 only, not in ' + name + '.';
}
function setStyleNote(note) {
  if (!note) return;
  const t = styleNote();
  note.textContent = [L(t), editorStyleNote()].filter(Boolean).join(' ');
  if (note.classList) note.classList.toggle('st-info', t === 'Drawn as a video layer above your video.');
}
function IS_APP_MODE() { return typeof window !== 'undefined' && !!window.__amhApp; }
// ── My styles (1.13) ─────────────────────────────────────────────────────────
// A customized look saved under a name ("My channel", "Client X"): its own
// button in the strip, one click to use it again. Kept on this computer.
const MY_MAX = 20;
function myStyles() {
  const l = loadSettings().myStyles;
  if (!Array.isArray(l)) return [];
  l.forEach((x) => { if (x && x.style) x.style = lookId(x.style); });
  return l.filter((x) => x && typeof x.name === 'string' && x.name.trim() && LOOK_LIST.indexOf(x.style) > 0 && x.id)
    .slice(0, MY_MAX);
}
function sameLook(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function activeMyStyle() {
  const cur = styleOpts(STYLE);
  return myStyles().find((x) => x.style === STYLE && sameLook(styleOpts(null, x.opts), cur)) || null;
}
function saveMyStyle(name, style, opts) {
  style = style || STYLE;
  name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!name || style === 'plain') return false;
  const list = myStyles().filter((x) => x.name.toLowerCase() !== name.toLowerCase());
  if (list.length >= MY_MAX) list.shift();
  // unique even for two saves in the same millisecond (same id = ✕ deleted both)
  let id = 'm' + Date.now().toString(36);
  for (let n = 1; list.some((x) => x.id === id); n++) id = 'm' + Date.now().toString(36) + '_' + n;
  list.push({ id, name, style, opts: opts || styleOpts(style) });
  saveSettings({ myStyles: list });
  renderStyleStrip();
  const note = $('styleNote');
  if (note) note.textContent = '★ ' + L('Saved as') + ' "' + name + '"';
  return true;
}
function applyMyStyle(id) {
  const m = myStyles().find((x) => x.id === id);
  if (!m) return;
  lookStep('');
  const all = loadSettings().styleOpts || {};
  all[m.style] = styleOpts(null, m.opts);
  STYLE = m.style;
  saveSettings({ style: m.style, styleOpts: all });
  renderStyleStrip();
  schedulePreview();
}
function deleteMyStyle(id) {
  saveSettings({ myStyles: myStyles().filter((x) => x.id !== id) });
  renderStyleStrip();
}
function styleChip(id, label, img, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'style-chip';
  b.title = label;
  const pic = document.createElement('img');
  pic.src = 'img/styles/' + img + '.jpg';
  pic.alt = '';
  // 1.95.82: a Pro look's tile plays the look (its own entrance and word
  // timing) under the mouse and while chosen - the still picture otherwise
  if (PRO_LOOKS.indexOf(img) >= 0) {
    b.dataset.moving = img;
    b.addEventListener('mouseenter', () => { b._hover = true; syncStyleMotion(b); });
    b.addEventListener('mouseleave', () => { b._hover = false; syncStyleMotion(b); });
  }
  const name = document.createElement('span');
  name.textContent = label;
  b.appendChild(pic);
  b.appendChild(name);
  b.addEventListener('click', onClick);
  return b;
}
// 1.95.82: which tiles move - the chosen one and the one under the mouse
// (not when the computer asks for less motion)
function syncStyleMotion(b) {
  const id = b && b.dataset && b.dataset.moving;
  const pic = id && b.querySelector && b.querySelector('img');
  if (!pic) return;
  let still = false;
  try { still = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}
  const want = 'img/styles/' + id + (!still && (b._hover || b.classList.contains('active')) ? '.webp' : '.jpg');
  if (pic.getAttribute('src') !== want) pic.setAttribute('src', want);
}
function renderStyleStrip() {
  syncReviewSteps();
  syncStarTip();
  const strip = $('styleStrip');
  const chips = $('styleChips');
  if (!strip || !chips) return;
  // 1.95.84: the row has no scroll bar of its own - the mouse wheel moves it
  // sideways (and the page again once the row is at its end)
  if (!chips.dataset.wheel && chips.addEventListener) {
    chips.dataset.wheel = '1';
    chips.addEventListener('wheel', (e) => {
      if (chips.classList.contains('st-grid') || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const max = chips.scrollWidth - chips.clientWidth;
      if (max <= 0) return;
      const to = Math.max(0, Math.min(max, chips.scrollLeft + e.deltaY));
      if (to === chips.scrollLeft) return;
      chips.scrollLeft = to;
      e.preventDefault();
    }, { passive: false });
  }
  strip.style.display = STYLE_OK ? '' : 'none';
  if (!STYLE_OK) return;
  const mine = activeMyStyle();
  const list = myStyles();
  // Rebuilt only when the saved looks change: rebuilding on every click
  // would also jump the strip back to the start after scrolling to a style.
  // (1.94.4: the language too — the NEW tag stayed «አዲስ» in English)
  const sig = JSON.stringify([typeof AMH_LANG !== 'undefined' ? AMH_LANG : '', PRO_LOOKS.indexOf(STYLE) < 0 && STYLE !== 'plain' ? STYLE : ''].concat(list.map((m) => [m.id, m.name, m.style, m.opts && m.opts.color])));
  if (chips.dataset.sig === sig && chips.children.length) {
    for (const b of Array.from(chips.children)) {
      const on = b.dataset.my ? !!mine && mine.id === b.dataset.my : b.dataset.style === STYLE && !mine;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      syncStyleMotion(b);
    }
    setStyleNote($('styleNote'));
    syncStyleMore(chips);
    renderStyleCustom();
    return;
  }
  chips.dataset.sig = sig;
  chips.textContent = '';
  const builtIn = (id) => {
    const b = styleChip(id, styleLabel(id), id, () => {
      if (STYLE !== id) lookStep('');
      STYLE = id;
      saveSettings(id === 'plain' ? { style: id, plainChosen: true } : { style: id });
      // 1.94.93: on the Customize page "See all styles" is a picker - a pick
      // folds it back so the settings are right under the chosen style
      const rv = $('review');
      const folded = STYLE_MORE && !IS_APP_MODE() && !!(rv && rv.classList && rv.classList.contains('customizing'));
      if (folded) STYLE_MORE = false;
      renderStyleStrip();
      if (folded) {
        const ss = $('styleStrip');
        if (ss) ss.scrollTop = 0;
        try { b.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) {}
      }
      schedulePreview();
    });
    b.dataset.style = id;
    // 1.94.4 (owner: "the user has to go up for Customize"): the chosen
    // style's own small ⚙ opens Customize where you are (shown by CSS on the
    // active tile, the Studio only)
    if (id !== 'plain' && customizeHere()) {
      const g = document.createElement('span');
      g.className = 'style-gear';
      g.setAttribute('role', 'button');
      g.textContent = '⚙';
      g.title = L('Customize');
      g.addEventListener('click', (e) => {
        if (e && e.stopPropagation) e.stopPropagation();
        if (STYLE !== id) { b.click(); }
        if (!STYLE_CUSTOM_OPEN) { const tog = $('styleCustomToggle'); if (tog) tog.click(); }
        const sc = b.closest ? b.closest('.st-panes') : null;   // the settings from their top
        if (sc) sc.scrollTop = 0;
      });
      b.appendChild(g);
    }
    if (STYLE_NEW.indexOf(id) >= 0) {
      const tag = document.createElement('i');
      tag.className = 'style-new';
      tag.textContent = L('NEW');
      b.appendChild(tag);
    }
    const on = id === STYLE && !mine;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    chips.appendChild(b);
  };
  builtIn('plain');
  list.forEach((m) => {
    const b = styleChip(m.id, m.name, m.style, () => applyMyStyle(m.id));
    b.classList.add('mine');
    b.dataset.style = m.style;
    b.dataset.my = m.id;
    if (m.opts && m.opts.color) b.style.setProperty('--my-color', m.opts.color);
    const on = !!mine && mine.id === m.id;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    const star = document.createElement('i');
    star.className = 'my-star';
    star.textContent = '★';
    b.appendChild(star);
    const del = document.createElement('i');
    del.className = 'my-del';
    del.textContent = '✕';
    del.title = L('Delete');
    del.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); deleteMyStyle(m.id); });
    b.appendChild(del);
    chips.appendChild(b);
  });
  // 1.95.79 (owner: "the previous 55 are very unprofessional - do not let the
  // user use them; excellent, not very good"): only the eight Pro looks are
  // offered. A project, setting or My style that uses an older look still
  // opens and draws with it (that one look shows while it is in use).
  PRO_LOOKS.forEach(builtIn);
  if (STYLE !== 'plain' && PRO_LOOKS.indexOf(STYLE) < 0 && LOOK_LIST.indexOf(STYLE) >= 0) builtIn(STYLE);
  Array.from(chips.children).forEach(syncStyleMotion);
  setStyleNote($('styleNote'));
  syncStyleMore(chips);
  renderStyleCustom();
}
// 1.94.5 (owner: "64 styles is a lot — show the good ones, with More styles"):
// in the Studio 8 good looks come first (and the editor's own saved looks, and
// the one in use); "+ More styles" shows the rest. Premiere keeps its strip.
// (only one-line looks: the owner — a stacked 2-3 line look on a whole video
// covers the picture and tires; those are for short clips, grouped last)
// 1.95.78 (owner: "too many styles, none perfect"): the eight Pro looks come
// first - in the Studio and in Premiere / After Effects; every other look is
// still there under "See all styles" / "More styles"
// the thirteen premium looks lead, then the eight Pro looks
const PRO_LOOKS = ['kvoice', 'ksilk', 'kgold', 'kglide', 'klight', 'kpen', 'kcarve', 'kglass', 'kpearl', 'kember', 'kcrystal', 'krose', 'kmended', 'kdust', 'kmercury', 'kmirror', 'kfrost', 'ksmoke', 'ksatin', 'klamp', 'kaurora', 'ktitan', 'ksunrise', 'kmoon', 'kamber', 'kgarden', 'kprism', 'klagoon', 'ksapphire', 'kchampagne', 'kwindow', 'kvelvet', 'kduo', 'kheat', 'kiris', 'kink', 'kpolar', 'kgloss', 'kbeam', 'kjelly', 'kstand', 'kspin', 'kflag', 'kdrop', 'krush', 'ktwist', 'kswirl', 'kfan', 'kripple', 'kpour', 'korbit', 'kbrake', 'kzip', 'kfold', 'kslice', 'kreel', 'kblock', 'kswing', 'kboard', 'kretro', 'kpunch', 'kdots', 'klines', 'kkeys', 'kglitch', 'ksketch', 'kstitch', 'kpixel', 'keclipse', 'kstretch', 'kfilament', 'kdunes', 'kcollage',
  'proclean', 'probold', 'prohighlight', 'prokaraoke', 'prooneword', 'protv', 'procinema', 'progold'];
const STUDIO_TOP_STYLES = PRO_LOOKS;
let STYLE_MORE = false;
// 1.94.92 (owner: "it should show all 55 captions but it shows 13"):
// Premiere / After Effects hide no style any more - all of them are in the
// row, and ▦ "See all styles" lays every one out at once (a grid, with the
// Templates and short-clip groups). The Studio keeps 8 first + More styles.
function strip0() { return $('styleStrip'); }
// 1.94.95 (owner: "do it" - more room for the captions on a short panel):
// in Premiere / After Effects the style section can fold to one line that
// names the style in use ("🎨 Caption style · Bold ▾"); a tap opens it. A
// short panel starts folded, a tall one open; the editor's own choice is
// remembered. The Customize page always shows everything.
const STYLE_FOLD_H = 640;
function styleFolded() {
  let s = {};
  try { s = loadSettings() || {}; } catch (e) {}
  if (s.styleOpen === true) return false;
  if (s.styleOpen === false) return true;
  const h = typeof window !== 'undefined' ? Number(window.innerHeight) || 0 : 0;
  return h > 0 && h < STYLE_FOLD_H;
}
function syncStyleFold(head) {
  const strip = strip0();
  if (!strip || !head || IS_APP_MODE()) return;
  let b = $('styleFold');
  if (!b && typeof document !== 'undefined' && document.createElement) {
    b = document.createElement('button');
    b.type = 'button';
    b.id = 'styleFold';
    b.className = 'style-fold';
    b.addEventListener('click', () => {
      saveSettings({ styleOpen: styleFolded() });
      syncStyleFold(head);
    });
    const title = head.querySelector ? head.querySelector('.style-title') : null;
    try { head.insertBefore(b, title ? title.nextSibling : head.firstChild); } catch (e) { return; }
  }
  if (!b) return;
  const folded = styleFolded();
  if (strip.classList) strip.classList.toggle('st-folded', folded);
  const mine = activeMyStyle();
  const name = mine ? mine.name : styleLabel(STYLE);
  b.textContent = (folded ? name + ' ' : '') + (folded ? '▾' : '▴');
  b.title = folded ? L('Show the styles') : L('Fold the styles');
  b.setAttribute('aria-expanded', folded ? 'false' : 'true');
  fitStyleHead();
}
// 1.95.92 (seen live with the styles open, in Amharic): the style line did
// not fit, so Customize fell onto a line of its own. Then Customize goes up
// next to the title and See all styles takes the line under it.
function fitStyleHead() {
  if (IS_APP_MODE()) return;
  const run = () => {
    const strip = $('styleStrip');
    const head = strip && strip.querySelector ? strip.querySelector('.style-head') : null;
    const title = head && head.querySelector('.style-title');
    const cus = $('styleCustomToggle');
    if (!head || !title || !cus || !head.classList || !cus.getBoundingClientRect) return;
    head.classList.remove('st-stack');
    const t = title.getBoundingClientRect(), c = cus.getBoundingClientRect();
    if (c.height && t.height && c.top > t.bottom - 2) head.classList.add('st-stack');
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run); else run();
}
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('resize', () => fitStyleHead());
if (typeof i18nOnChange === 'function') i18nOnChange(() => fitStyleHead());
function syncStyleMore(chips) {
  const more = $('styleMore');
  const studio = IS_APP_MODE();
  let extra = 0, total = 0;
  Array.from(chips.children).forEach((b) => {
    if (b.dataset && b.dataset.my) { b.style.order = '-30'; return; }
    if (b.classList.contains('st-shortgrp')) { b.style.order = '999'; return; }
    if (!b.dataset || !b.dataset.style) return;
    // Premiere / After Effects: Plain (their own editable captions) is first and always there
    if (b.dataset.style === 'plain' && !studio) { b.style.order = '-40'; b.classList.remove('st-extra'); return; }
    total++;
    const top = STUDIO_TOP_STYLES.indexOf(b.dataset.style);
    b.style.order = top >= 0 ? String(top - 20) : '';
    b.classList.toggle('st-extra', studio && top < 0);
    if (top < 0) extra++;
  });
  chips.classList.toggle('st-few', studio && !STYLE_MORE);
  chips.classList.toggle('st-grid', !studio && STYLE_MORE);
  // 1.95.62 live Premiere (short floating panel): the 55-style grid grew the
  // whole review, so the picked style sat behind the pinned Place bar. The
  // grid now scrolls on its own and the caption list gives it room; the
  // picked style is brought into view.
  const rv = $('review');
  if (rv && rv.classList) rv.classList.toggle('st-grid-open', !studio && STYLE_MORE);
  if (!studio && STYLE_MORE) {
    const act = chips.querySelector ? chips.querySelector('.style-chip.active') : null;
    if (act && typeof act.scrollIntoView === 'function') { try { act.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
  }
  if (!more) return;
  if (studio) {
    more.style.display = extra ? '' : 'none';
    more.textContent = STYLE_MORE ? '− ' + L('Fewer styles') : '＋ ' + L('More styles') + ' (' + extra + ')';
  } else {
    // 1.94.94: in the style title line (was a whole dashed row under the styles)
    const head = more.parentNode && strip0() ? strip0().querySelector('.style-head') : null;
    const tog = $('styleCustomToggle');
    if (head && more.parentNode !== head && typeof head.insertBefore === 'function') {
      try { head.insertBefore(more, tog && tog.parentNode === head ? tog : null); } catch (e) {}
    }
    more.style.display = total ? '' : 'none';
    more.textContent = STYLE_MORE ? '− ' + L('Show as one row') : '▦ ' + L('See all styles') + ' (' + total + ')';
    more.title = STYLE_MORE ? L('Show as one row') : L('See all styles') + ' (' + total + ')';
    syncStyleFold(head);
  }
  more.setAttribute('aria-expanded', STYLE_MORE ? 'true' : 'false');
  if (!more.dataset.wired) {
    more.dataset.wired = '1';
    more.addEventListener('click', () => { STYLE_MORE = !STYLE_MORE; syncStyleMore($('styleChips')); });
  }
}
// 1.94.62 (E2): the engine's own time of every word goes along (c.wt, one
// [start, end] per word) - the styles' word highlight follows the voice; the
// renderer shares the caption's time by letters only when they do not match
// the words (the text was edited)
function styleCues(cues) {
  return (cues || []).filter((c) => (c.text || '').trim()).map((c) => {
    const row = [String(c.text).replace(/~/g, '').replace(/\s+/g, ' ').trim(), c.start, c.end];
    if (Array.isArray(c.wt) && c.wt.length) row.push(c.wt);
    return row;
  });
}
// Runs runtime/amh_styles.py render: "[style] 0.42" progress lines, then one
// JSON line {ok, out, t0, duration}.
// ffmpeg reports progress twice a second. Only a renderer that has gone
// COMPLETELY silent is hung (odd codec, blocked pipe); kill it instead of
// leaving "Styling captions…" spinning forever (1.94.12).
const STYLE_SEND_TIMEOUT_MS = 5 * 60 * 1000;
function silenceWatchdog(kill, ms) {
  let timer = null;
  let done = false;
  return {
    beat() {
      if (done) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        kill();
      }, ms);
    },
    clear() {
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
    }
  };
}
function renderStyled(job, onProgress) {
  return new Promise((resolve, reject) => {
    const jobPath = path.join(os.tmpdir(), 'amh_style_job_' + Date.now() + '_' + Math.floor(Math.random() * 1e5) + '.json');
    const drop = () => { try { fs.unlinkSync(jobPath); } catch (e) {} };
    let child;
    try {
      fs.writeFileSync(jobPath, JSON.stringify(Object.assign({ ffmpeg: FFMPEG, fonts: runtimePath('fonts') }, job)),
        { encoding: 'utf8', mode: 0o600 });
      child = spawn(PYTHON, ['-E', '-s', runtimePath('amh_styles.py'), 'render', jobPath], { env: AMH_ENV, windowsHide: true });
    } catch (e) { drop(); reject(e); return; }
    activeChild = child;
    let out = '';
    let err = '';
    let result = null;
    let timedOut = false;
    const watchdog = silenceWatchdog(() => {
      timedOut = true;
      try { child.kill(); } catch (e) {}
    }, STYLE_SEND_TIMEOUT_MS);
    const settle = (fn, value) => {
      watchdog.clear();
      if (activeChild === child) activeChild = null;
      drop();
      fn(value);
    };
    watchdog.beat();
    child.stdout.on('data', (buf) => {
      watchdog.beat();
      out += buf.toString('utf8');
      let nl;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        const m = /^\[style\] ([\d.]+)$/.exec(line);
        if (m) { if (onProgress) onProgress(Number(m[1])); continue; }
        if (line.charAt(0) === '{') { try { result = JSON.parse(line); } catch (e) {} }
      }
    });
    // Drain stderr (a full pipe deadlocks the renderer) and keep the tail for
    // the diagnostic log. Never put it in the message humanError() reads.
    child.stderr.on('data', (buf) => {
      watchdog.beat();
      err = (err + buf.toString('utf8')).slice(-2000);
    });
    child.on('close', () => {
      if (result && result.ok) { settle(resolve, result); return; }
      if (err.trim()) log('Style renderer: ' + err.trim().slice(-300));
      settle(reject, new Error(timedOut ? 'the styled captions timed out'
        : ((result && result.error) || 'the styled captions could not be drawn')));
    });
    child.on('error', (e) => settle(reject, e));
  });
}
// Premiere / After Effects: render the transparent layer at the sequence's
// size and rate, then put it above the footage.
// ── Styled captions you can edit (1.27.0) ───────────────────────────────────
// Premiere: every caption on screen is its own clip (cut from one rendered
// file), so it can be moved, trimmed or deleted on its own. Placing again
// after an edit (Recent, or "✎ Edit the selected caption") redraws only the
// captions that changed. Any trouble -> one layer for all, as before.
let STYLED_PREV = null;          // the placement a reopened review came from
let STYLED_LAST = null;          // the placement just made (saved in Recent)
const hostCall = (fn, obj, ms) => evalScript(fn + '(' + escJson(escJson(obj)) + ')', ms || 60000);
// 1.95.142 every clip on the timeline is compared with the plan; one that is
// missing, too short or too long is placed again, and never called done
async function checkSpans(spans, base, prep) {
  const look = () => hostCall('amh_overlayCheck', { itemName: prep.itemName, track: prep.track, base, spans, live: !!prep.live }, 180000);
  let r = await look();
  if (!r || !r.ok || !Array.isArray(r.bad) || !r.bad.length) return;
  log('Placed again: ' + r.bad.length + ' caption clip(s) did not stand as planned.');
  await hostCall('amh_overlaySpans', { itemName: prep.itemName, track: prep.track, base, spans: r.bad.map((k) => spans[k]), live: !!prep.live }, 180000);
  r = await look();
  if (r && r.ok && Array.isArray(r.bad) && r.bad.length) throw new Error(L('Premiere did not keep every caption. Press Ctrl+Z, then try again.') + ' (' + r.bad.length + ')');
}
async function placeSpans(file, spans, base, prep, show, done, total) {
  noteFileBase(file, base);
  noteFileSpans(file, spans);
  const CH = 40;             // 1.95.142 three minutes each: 40 clips could take over a minute on a slow computer
  let kept = 0, keyed = 0;   // 1.95.66 Effect Controls changes carried to the new clips
  for (let i = 0; i < spans.length; i += CH) {
    const res = await hostCall('amh_overlaySpans', { itemName: prep.itemName, track: prep.track, base, spans: spans.slice(i, i + CH), check: i === 0, live: !!prep.live, tail: prep.tail || 0 }, 180000);
    if (!res || !res.ok) {
      const e = new Error((res && res.error) || HOST_NAME + ' did not place the captions');
      e.range = !!(res && res.range);
      throw e;
    }
    done += res.placed || 0;
    kept += Number(res.keptLook) || 0;
    keyed += Number(res.keyedLook) || 0;
    if (show) show(0.5 + 0.5 * Math.min(1, done / Math.max(1, total)), L('Placing captions') + ' ' + done + '/' + total);
  }
  await checkSpans(spans, base, prep);
  if (kept) log('🎛 Your Effect Controls changes (position, size, rotation, opacity) were kept on ' + kept + ' caption(s).');
  if (keyed) notify('Keyframes you set in Effect Controls are not copied when a caption is drawn again \u2014 set them again on the new clip.', 'warn');
  return done;
}
// 1.95.63 a caption changed on its own in the card keeps that change when the
// whole review is placed again (drawn once more in its own look, on its clip)
async function keepOwnLooks(cues, base0) {
  if (!STYLED_LAST || !(cues || []).some((c) => c && c.look && Object.keys(c.look).length)) return 0;
  try { return await redrawOwnLooks({ placed: STYLED_LAST, style: STYLED_LAST.style, opts: STYLED_LAST.opts, startSeconds: base0, cues }); }
  catch (e) { log('Could not keep a caption’s own look (' + ((e && e.message) || e) + ').'); return 0; }
}
async function placeStyled(cues, label, startSeconds) {
  const fr = await evalScript('amharic_getFrame()');
  if (!fr || !fr.ok) throw new Error((fr && fr.error) || 'could not read the sequence frame size');
  const btn = $('reviewPlace');
  if (btn && btn.dataset.styleLabel === undefined) btn.dataset.styleLabel = btn.textContent;
  const show = (x, what) => { if (btn) btn.textContent = '⏳ ' + (what || L('Styling captions…')) + ' ' + Math.round(Math.max(0, Math.min(1, x)) * 100) + '%'; };
  show(0);
  const prefix = 'amhstyle_' + safeFileName(label || 'captions') + '__';
  const sc = styleCues(cues);
  const opts = styleOpts(STYLE);
  const base0 = Number(startSeconds) || 0;
  const job = (list, out) => ({ cues: list, style: STYLE, opts, width: fr.width, height: fr.height, fps: fr.fps, out, mode: 'overlay', tag: needsTag() });
  const newOut = () => path.join(ensureCaptionsDir(), prefix + STYLE + '_' + Date.now() + '.mov');
  STYLED_LAST = null;
  const prev = STYLED_PREV;
  // an edit of captions placed as clips: only the changed ones are drawn again
  if (!IS_AE && prev && prev.mode === 'cut' && prev.prefix === prefix && prev.style === STYLE && JSON.stringify(prev.opts) === JSON.stringify(opts) &&
      Math.abs((Number(prev.start) || 0) - base0) < 1e-6 && prev.frame && prev.frame.width === fr.width && prev.frame.height === fr.height) {
    const plan = styledUpdatePlan(prev.cues, sc);
    if (!plan.whole) {
      try {
        let file = null, done = 0, track = prev.track;
        const total = plan.windows.length;
        for (let k = 0; k < plan.windows.length; k++) {
          const w = plan.windows[k];
          const from = base0 + w.start - 0.05, to = base0 + w.end + 0.6;
          if (!w.cues.length) { await hostCall('amh_removeStyledRange', { replacePrefix: prefix, rangeStart: from, rangeEnd: to }); continue; }
          const r = await renderStyled(job(w.cues, newOut()), (x) => show((k + x * 0.5) / Math.max(1, total), L('Updating captions…')));
          const prep = await hostCall('amh_overlayPrepare', { path: r.out, rangeStart: Math.min(from, base0 + r.t0), rangeEnd: Math.max(to, base0 + r.t0 + r.duration),
            replacePrefix: prefix, preferTrack: track });
          if (!prep || !prep.ok) throw new Error((prep && prep.error) || 'prepare');
          track = prep.track;
          await placeSpans(r.out, r.spans || [], base0 + (r.t0 || 0), prep, null, 0, 0);
          file = r.out; done++;
        }
        STYLED_LAST = { mode: 'cut', prefix, style: STYLE, opts, start: base0, frame: { width: fr.width, height: fr.height }, cues: sc, track };
        await keepOwnLooks(cues, base0);
        log('✓ Updated only the changed captions (' + plan.windows.length + (plan.windows.length === 1 ? ' place' : ' places') + ').');
        return { file: file || '', track, addedTrack: false, replaced: done, updated: plan.windows.length };
      } catch (e) {
        log('Could not update only the changed captions (' + (e && e.message ? e.message : e) + ') — placing them all again.');
      }
    }
  }
  const out = newOut();
  const r = await renderStyled(job(sc, out), (x) => show(IS_AE ? x : x * 0.5));
  const base = base0 + (r.t0 || 0);
  if (!IS_AE && Array.isArray(r.spans) && r.spans.length) {
    try {
      const prep = await hostCall('amh_overlayPrepare', { path: r.out, rangeStart: base, rangeEnd: base + (r.duration || 0), replacePrefix: prefix });
      if (!prep || !prep.ok) throw new Error((prep && prep.error) || 'prepare');
      prep.tail = r.duration || 0;   // 1.95.123 the track is free for the whole file: placed the quick way
      await placeSpans(r.out, r.spans, base, prep, show, 0, r.spans.length);
      STYLED_LAST = { mode: 'cut', prefix, style: STYLE, opts, start: base0, frame: { width: fr.width, height: fr.height }, cues: sc, track: prep.track };
      await keepOwnLooks(cues, base0);
      return { file: r.out, track: prep.track, addedTrack: prep.addedTrack, replaced: prep.replaced || 0, clips: r.spans.length };
    } catch (e) {
      if (!e.range) throw e;
      log('This ' + HOST_NAME + ' did not cut the captions into clips (' + e.message + ') — placing them as one layer.');
    }
  }
  const args = escJson({ path: r.out, startSeconds: base, duration: r.duration || 0, replacePrefix: prefix });
  const pl = await evalScript('amh_placeOverlay(' + escJson(args) + ')', 60000);
  if (!pl || !pl.ok || pl.placed !== true) throw new Error((pl && pl.error) || HOST_NAME + ' did not confirm the styled captions');
  STYLED_LAST = { mode: 'layer', prefix, style: STYLE, opts, start: base0, frame: { width: fr.width, height: fr.height }, cues: sc, track: pl.track };
  return { file: r.out, track: pl.track, addedTrack: pl.addedTrack, replaced: pl.replaced || 0 };
}

// "✎ Edit the selected caption": a styled caption clip selected on the
// Premiere timeline opens that caption in the review (via Recent).
let SELCAP_AT = 0;
let SELCAP_BUSY = false;
// ── 1.95.64 captions moved in Premiere ─────────────────────────────────────
// Editors trim, ripple-delete and nudge AFTER captions are placed. The card
// found a caption by its old time: a moved caption opened the wrong card, and
// a change drew it back at the old time over another caption. Every caption
// clip is cut from a file placed at a known timeline time (`base`), so
// clip.start - clip.inPoint - base = how far Premiere moved that clip.
const FILE_BASE_KEY = 'amh.styledBase';
function fileBases() { try { return JSON.parse(localStorage.getItem(FILE_BASE_KEY) || '{}') || {}; } catch (e) { return {}; } }
function noteFileBase(file, base) {
  try {
    const k = path.basename(String(file || ''));
    if (!k || !isFinite(Number(base))) return;
    const m = fileBases();
    delete m[k]; m[k] = Number(base);
    const ks = Object.keys(m);
    for (let i = 0; i < ks.length - 400; i++) delete m[ks[i]];      // the newest 400 files
    localStorage.setItem(FILE_BASE_KEY, JSON.stringify(m));
  } catch (e) {}
}
// 1.95.67 where each caption clip's edges were drawn (file seconds), so a
// clip trimmed or extended in Premiere is seen: the newest 400 files
const FILE_SPANS_KEY = 'amh.styledSpans';
function fileSpans() { try { return JSON.parse(localStorage.getItem(FILE_SPANS_KEY) || '{}') || {}; } catch (e) { return {}; } }
function noteFileSpans(file, spans) {
  try {
    const k = path.basename(String(file || ''));
    if (!k || !Array.isArray(spans) || !spans.length) return;
    const m = fileSpans();
    delete m[k];
    m[k] = spans.map((x) => [Math.round(Number(x[0]) * 1000) / 1000, Math.round(Number(x[1]) * 1000) / 1000]);
    const ks = Object.keys(m);
    for (let i = 0; i < ks.length - 400; i++) delete m[ks[i]];
    localStorage.setItem(FILE_SPANS_KEY, JSON.stringify(m));
  } catch (e) {}
}
const EDGE_EPS = 0.08;     // more than two frames: a real trim, not frame rounding
// how far a clip's start / end were dragged since it was placed (file seconds;
// head > 0 = starts later, tail < 0 = ends sooner); null when not known
function clipEdges(c, spansMap) {
  const sp = (spansMap || fileSpans())[String((c && c.name) || '')];
  const ip = c ? c.inPoint : null;
  if (!Array.isArray(sp) || ip === null || ip === undefined || !isFinite(Number(ip))) return null;
  const a = Number(ip), z = a + (Number(c.end) - Number(c.start));
  let best = null, bo = -Infinity;
  sp.forEach((x) => { const ov = Math.min(z, x[1]) - Math.max(a, x[0]); if (ov > bo) { bo = ov; best = x; } });
  if (!best || bo <= 0) return null;
  // 1.95.142 made longer over its neighbours: still the caption it starts (or ends) with, not the longest one under it
  const from = sp.find((x) => Math.abs(x[0] - a) < EDGE_EPS), to = sp.find((x) => Math.abs(x[1] - z) < EDGE_EPS);
  if (!from !== !to) best = from || to;
  const r = (v) => (Math.abs(v) < EDGE_EPS ? 0 : Math.round(v * 1000) / 1000);
  return { a, z, head: r(a - best[0]), tail: r(z - best[1]), span: best };
}
// a cue starting / ending where its clip's dragged edge is now (record time,
// before any move); too short = unchanged
function cueTrimmed(cue, e) {
  const c2 = { start: Number(cue.start), end: Number(cue.end), text: String(cue.text || '') };
  if (Array.isArray(cue.wt)) c2.wt = cue.wt.map((w) => (Array.isArray(w) ? w.slice() : w));
  if (!e || (!e.head && !e.tail)) return c2;
  const s0 = e.head ? shiftT(e.aT, 0) : c2.start, e0 = e.tail ? shiftT(e.zT, 0) : c2.end;
  if (!(e0 - s0 >= 0.2)) return c2;
  c2.start = s0; c2.end = e0;
  if (c2.wt) c2.wt = c2.wt.map((w) => (Array.isArray(w) ? [Math.min(Math.max(Number(w[0]), s0), e0), Math.min(Math.max(Number(w[1]), s0), e0)].concat(w.slice(2)) : w));
  return c2;
}
// 1.95.142 the middle of every word of a caption (record time)
function wordMids(cue) {
  const ws = String((cue && cue.text) || '').replace(/[~*]/g, ' ').split(/\s+/).filter(Boolean);
  const s = Number(cue && cue.start), e = Number(cue && cue.end);
  if (!ws.length || !(e >= s)) return [];
  if (Array.isArray(cue.wt) && cue.wt.length === ws.length && cue.wt.every((w) => Array.isArray(w) && isFinite(Number(w[0])) && isFinite(Number(w[1])))) return cue.wt.map((w) => (Number(w[0]) + Number(w[1])) / 2);
  const total = ws.reduce((n, w) => n + w.length, 0);
  let t = s;
  return ws.map((w) => { const d = (e - s) * w.length / total; t += d; return t - d / 2; });
}
const fileStamp = (name) => { const m = /_(\d{10,})\.mov$/.exec(String(name || '')); return m ? Number(m[1]) : NaN; };
// The captions whose words were drawn in one clip [s, e] of a file. With few
// words per caption a look puts two or three captions on ONE clip, and a short
// word stays on screen long after it was said. The clip was given to the one
// caption nearest to its middle; the others looked "deleted in Premiere" and
// All captions left them out for good (a customer: half of the captions gone
// after a new size; live: 68 of 105).
function cuesInSpan(rec, name, s, e) {
  const own = rec.cues.some((c) => c && c.f === name), at = fileStamp(name), out = [];
  rec.cues.forEach((c, i) => {
    if (!c || (own ? c.f !== name : c.f)) return;
    if (c.off && !(typeof c.off === 'number' && at < c.off)) return;      // drawn without it (an older file still has it: Ctrl+Z)
    if (wordMids(c).some((m) => m > s - 0.005 && m < e + 0.005)) out.push(i);
  });
  return out;
}
// every caption's clips on the timeline now -> Map(cue index -> { d, head, tail, mates })
function timelineEdits(rec, clips) {
  const base0 = Number(rec.startSeconds) || 0, bases = fileBases(), sps = fileSpans();
  const per = new Map();
  let unknown = 0;
  for (const c of clips) {
    if (bases[c.name] === undefined || c.inPoint === null || c.inPoint === undefined) { unknown++; continue; }
    const d = clipShift(c, bases);
    const e = clipEdges(c, sps);
    // Ctrl+Z goes back one step of the placing at a time: a clip that still has the
    // rest of the file behind it is not a clip the editor made longer, and the
    // captions after it were not deleted
    const sp = e && sps[c.name], lastEnd = sp ? Math.max(...sp.map((x) => x[1])) : 0;
    if (e && e.span[1] < lastEnd - 0.01 && e.z > lastEnd + 0.2) { e.z = e.span[1]; e.tail = 0; unknown++; }
    const off = Number(bases[c.name]) - base0;      // file second -> record second
    const mid = (Number(c.start) + Number(c.end)) / 2 - d - base0;
    let hit = e ? cuesInSpan(rec, c.name, e.span[0] + off, e.span[1] + off) : [];
    if (!hit.length) {
      const i = cueForClip(rec, c.name, mid, true);
      if (i >= 0) hit = [i];
      else if (rec.cues.length && mid > Number(rec.cues[0].start) - 0.1 && mid < Number(rec.cues[rec.cues.length - 1].end) + 0.7) unknown++;   // whose is it? then nothing is called deleted
    }
    hit.forEach((i, n) => {
      const cur = per.get(i) || { d, head: 0, tail: 0, a: Infinity, z: -Infinity, mates: [] };
      // a clip of several captions: its start is the first one's, its end the last one's
      if (e && e.a < cur.a) { cur.a = e.a; cur.head = n ? 0 : e.head; cur.aT = e.a + off; }
      if (e && e.z > cur.z) { const last = n === hit.length - 1; cur.z = e.z; cur.tail = last ? e.tail : 0; cur.zT = last ? e.z + off : undefined; }
      hit.forEach((k) => { if (k !== i && cur.mates.indexOf(k) < 0) cur.mates.push(k); });
      per.set(i, cur);
    });
  }
  return { per, unknown };
}
// one caption's place and edges on the timeline now (null = could not read);
// group = the captions that share a clip with it, each with its own place
let TL_EMPTY = false;      // the open sequence holds no caption of this video at all
async function cueOnTimeline(rec, i) {
  TL_EMPTY = false;
  try {
    const r = await hostCall('amh_styledClips', { prefix: rec.placed.prefix });
    if (!r || !r.ok || !Array.isArray(r.clips)) return null;
    TL_EMPTY = !r.clips.length;
    const { per } = timelineEdits(rec, r.clips), e = per.get(i) || null;
    if (e) {
      const seen = [i];
      for (let n = 0; n < seen.length; n++) per.get(seen[n]).mates.forEach((k) => { if (seen.indexOf(k) < 0) seen.push(k); });
      e.group = seen.slice(1).map((k) => ({ k, e: per.get(k) }));
    }
    return e;
  } catch (e) { return null; }
}
// Draw one caption again WITH the captions that share its clip (their words
// went away with the old clip). c2 = the caption as it is to be drawn; look =
// its own look, which the others on the clip now have too (undefined = only tried).
async function redrawWithMates(rec, i, c2, e, d, opts, noSelect, style, look) {
  const all = [{ k: i, c2, e }].concat(((e && e.group) || []).map((g) => ({ k: g.k, c2: cueNow(rec.cues[g.k], g.e, 0), e: g.e })))
    .filter((g) => g.k === i || String(g.c2.text || '').trim()).sort((a, b) => a.c2.start - b.c2.start);
  const last = all[all.length - 1];
  all.forEach((g) => { rec.cues[g.k].part = true; });          // until it is on the timeline: never taken for deleted
  const r = await redrawOneCaption(rec, all.map((g) => g.c2), opts, noSelect, heldTo(last.c2, last.e), style);
  const filed = !!d || all.some((g) => rec.cues[g.k].f || (g.e && g.e.d));
  all.forEach((g) => {
    const cue = rec.cues[g.k];
    delete cue.part;
    if (filed) cue.f = path.basename(String(r.out || ''));
    if (g.k === i) return;
    if (g.c2.start !== Number(cue.start) || g.c2.end !== Number(cue.end)) setCueTimes(cue, g.c2);
    if (look !== undefined) { if (look && Object.keys(look).length) cue.look = JSON.parse(JSON.stringify(look)); else delete cue.look; }
  });
  r.drawn = all.map((g) => g.k);
  return r;
}
// the cue as it is on the timeline now: trimmed, then moved
function cueNow(cue, e, d) {
  const t = cueTrimmed(cue, e);
  return cueMoved(t, e ? e.d : (d || 0));
}
// A caption is held on screen over a short pause, until the next one starts.
// Drawn again alone it has no next one, and it went away up to 0.6 s sooner
// than before: it stays until where its clip ends on the timeline now
// (record time; 0 = as its words end, or its end was dragged by the editor).
function heldTo(c2, e) {
  if (!e || e.tail || !isFinite(Number(e.zT))) return 0;
  const z = shiftT(e.zT, e.d || 0), gap = z - Number(c2.end);
  return gap > 0.02 && gap <= 0.7 ? z : 0;
}
function setCueTimes(cue, c2) {
  cue.start = c2.start; cue.end = c2.end;
  if (c2.wt) cue.wt = c2.wt;
}
// seconds a placed clip was moved since it was placed (0 = not moved or not known)
function clipShift(c, bases) {
  const b = (bases || fileBases())[String((c && c.name) || '')];
  const ip = c ? c.inPoint : null;
  if (b === undefined || ip === null || ip === undefined || !isFinite(Number(ip)) || !isFinite(Number(c.start))) return 0;
  const d = Number(c.start) - Number(ip) - Number(b);
  return Math.abs(d) < 0.02 ? 0 : Math.round(d * 1000) / 1000;
}
const shiftT = (x, d) => Math.round((Number(x) + d) * 1000) / 1000;
// a cue at its place on the timeline now (times and word times moved by d)
function cueMoved(cue, d) {
  const c2 = { start: shiftT(cue.start, d), end: shiftT(cue.end, d), text: String(cue.text || '') };
  if (Array.isArray(cue.wt) && cue.wt.length) c2.wt = cue.wt.map((w) => (Array.isArray(w) ? [shiftT(w[0], d), shiftT(w[1], d)].concat(w.slice(2)) : w));
  return c2;
}
// The caption a clip belongs to. A caption drawn again where it was moved
// keeps the name of its file (cue.f): its times are that file's, so it is
// matched by file first (its new time may be another caption's old time).
// Captions deleted in Premiere (cue.off) are never matched.
function cueForClip(rec, name, t, exact) {
  const cs = rec.cues;
  const own = cs.some((c) => c && c.f === name);
  const ok = (c) => c && !c.off && (own ? c.f === name : !c.f);
  const dist = (c) => (t < Number(c.start) ? Number(c.start) - t : (t > Number(c.end) ? t - Number(c.end) : 0));
  let best = -1;
  cs.forEach((c, i) => { if (ok(c) && (best < 0 || dist(c) < dist(cs[best]))) best = i; });
  if (best >= 0 && exact && dist(cs[best]) > 0.1) return -1;
  return best;
}
// "All captions": every caption takes its place on the timeline now; a caption
// whose clips were all deleted in Premiere is left out (it stays deleted).
async function syncFromTimeline(rec) {
  const none = { moved: 0, trimmed: 0, gone: new Set() };
  let r = null;
  TL_EMPTY = false;
  try { r = await hostCall('amh_styledClips', { prefix: rec.placed.prefix }); } catch (e) { r = null; }
  if (!r || !r.ok || !Array.isArray(r.clips)) return none;
  TL_EMPTY = !r.clips.length;
  const { per, unknown } = timelineEdits(rec, r.clips);
  let moved = 0, trimmed = 0;
  per.forEach((e, i) => {
    const cue = rec.cues[i];
    delete cue.off;                                    // its clip is back (Ctrl+Z)
    const c2 = cueNow(cue, e);
    if (c2.start !== Number(cue.start) || c2.end !== Number(cue.end)) {
      if (e.d) moved++;
      if (e.head || e.tail) { const t = cueTrimmed(cue, e); if (t.start !== Number(cue.start) || t.end !== Number(cue.end)) trimmed++; }
      setCueTimes(cue, c2);
    }
  });
  // only when every clip could be read: a caption with no clip left was deleted
  // 1.95.142 and only a caption known to have had a clip of its own; never after a
  // placing that stopped halfway (part): those captions are missing, not deleted
  const bases = fileBases(), base0 = Number(rec.startSeconds) || 0, files = Object.entries(fileSpans()).filter(([n]) => n.indexOf(rec.placed.prefix) === 0 && bases[n] !== undefined);
  const had = new Set();
  files.forEach(([n, sp]) => sp.forEach((x) => cuesInSpan(rec, n, x[0] + Number(bases[n]) - base0, x[1] + Number(bases[n]) - base0).forEach((i) => had.add(i))));
  const gone = (unknown || !per.size || rec.placed.part) ? new Set() : new Set(rec.cues.map((_, i) => i).filter((i) => !per.has(i) && !rec.cues[i].part && (!files.length || had.has(i)) && String(rec.cues[i].text || '').trim()));
  rec.cues.forEach((c, i) => { if (c && c.off) gone.add(i); });
  return { moved, trimmed, gone };
}
function findStyledRecent(sel) {
  const mid = (Number(sel.start) + Number(sel.end)) / 2;
  return readHistory().find((h) => {
    const pl = h.placed;
    // 1.93.3: one layer for all captions too (a Premiere that does not cut the
    // drawn captions into clips) — the owner's 🎨 did not show for those
    if (!pl || (pl.mode !== 'cut' && pl.mode !== 'layer') || String(sel.name).indexOf(pl.prefix) !== 0) return false;
    const cs = h.cues;
    const a = (Number(h.startSeconds) || 0) + Number(cs[0].start), z = (Number(h.startSeconds) || 0) + Number(cs[cs.length - 1].end);
    return mid >= a - 1 && mid <= z + 2;
  }) || null;
}
async function checkSelectedCaption() {
  const bar = $('selCapBar');
  if (!bar || IS_AE || SELCAP_BUSY) return;
  if ((bar.classList && bar.classList.contains('editing')) || QFIX.busy) return;     // 1.94.75: a quick fix is open
  if (reviewOpen) { bar.style.display = 'none'; return; }
  if (INSP.busy) return;                               // 1.95.122 its clip is being swapped: nothing is selected for a moment
  SELCAP_BUSY = true;
  try {
    const r = await evalScript('amh_selectedStyled()', 5000);
    if (INSP.busy || ((!r || !r.ok) && edCard())) return;     // Premiere did not answer: the open caption stays open
    // 1.95.64 a clip moved in Premiere is found by where it was placed
    const d = r && r.ok && !r.none ? clipShift(r) : 0;
    const r0 = r && r.ok && !r.none ? Object.assign({}, r, { start: Number(r.start) - d, end: Number(r.end) - d }) : r;
    const rec = r0 && r0.ok && !r0.none ? findStyledRecent(r0) : null;
    if (!rec) { if (inspLeave()) return; bar.style.display = 'none'; return; }
    const t = (Number(r0.start) + Number(r0.end)) / 2 - (Number(rec.startSeconds) || 0);
    const ci = cueForClip(rec, String(r.name || ''), t, false);
    const cue = rec.cues[ci >= 0 ? ci : 0];
    // 1.95.63 a caption that is its own clip: its card (text, size, place, colours)
    if (rec.placed && rec.placed.mode === 'cut') { inspShow(rec, rec.cues.indexOf(cue), t, d); return; }
    if (inspLeave()) return;
    inspReset();
    bar.textContent = '';
    // 1.93 🎨 the look of the captions, seen on the timeline while it changes
    const look = document.createElement('button');
    look.type = 'button';
    look.className = 'btn btn-neutral sel-cap-btn';     // 1.95.56 ✎ Fix text is the main move
    look.textContent = '🎨 ' + L('Style on the timeline');
    look.addEventListener('click', () => styleSelectedCaption(rec, t));
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-primary sel-cap-btn';
    b.id = 'selCapFix';
    b.textContent = '✎ ' + L('Fix text') + ' (E)';
    b.title = L('Edit the selected caption');
    const qi = rec.cues.indexOf(cue);
    QFIX.rec = rec; QFIX.i = qi; QFIX.t = t; QFIX.btn = b;
    b.addEventListener('click', () => { if (rec.placed && rec.placed.mode === 'cut') quickFixOpen(rec, qi); else editSelectedCaption(rec, t); });
    const txt = document.createElement('span');
    txt.className = 'sel-cap-text';
    txt.textContent = '“' + String(cue.text || '').replace(/[*~]/g, '').slice(0, 40) + '”';
    bar.appendChild(look);
    bar.appendChild(b);
    bar.appendChild(txt);
    bar.style.display = '';
  } catch (e) {
    if (!edCard()) bar.style.display = 'none';
  } finally { SELCAP_BUSY = false; }
}
// ── 1.94.75 ✎ Fix a placed caption in one move ────────────────────────────
// Owner's brief: select the caption in Premiere -> a key -> the panel opens
// that caption with the cursor in it -> Enter redraws ONLY that clip. Before:
// ✎ reopened the whole review and Place drew every caption again. Now the
// text opens in the bar (Latin typing works there too), Enter renders that one
// caption in the warm style process and swaps its clip; the word is learned
// like a fix in the review and the record keeps the new text. Captions placed
// as one layer still open the review (their one file has every caption).
const QFIX = { rec: null, i: -1, t: 0, busy: false, lastMs: 0, note: null, btn: null };
function quickFixOpen(rec, i) {
  const bar = $('selCapBar');
  const cue = rec && rec.cues && rec.cues[i];
  if (!bar || !cue) return false;
  QFIX.rec = rec; QFIX.i = i;
  bar.textContent = '';
  const inp = document.createElement('input');
  inp.type = 'text';
  inp.id = 'selCapInput';
  inp.className = 'sel-cap-input';
  inp.value = String(cue.text || '');
  inp.setAttribute('data-amh-type', '');
  inp.setAttribute('aria-label', L('Caption text'));
  const go = document.createElement('button');
  go.type = 'button';
  go.id = 'selCapGo';
  go.className = 'btn btn-primary sel-cap-btn';
  go.textContent = '✓ ' + L('Fix');
  go.title = L('Fix on the timeline') + ' (Enter)';
  const no = document.createElement('button');
  no.type = 'button';
  no.className = 'btn btn-neutral sel-cap-btn';
  no.textContent = '✕';
  no.title = L('Cancel') + ' (Esc)';
  no.setAttribute('aria-label', L('Cancel'));
  const note = document.createElement('div');
  note.id = 'selCapNote';
  note.className = 'sel-cap-note';
  note.textContent = L('Enter = fix on the timeline · Esc = cancel');
  QFIX.note = note;
  const apply = () => { quickFixApply(rec, i, inp.value); };
  go.addEventListener('click', apply);
  no.addEventListener('click', quickFixClose);
  inp.addEventListener('keydown', (e) => {
    if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); apply(); }
    else if (e && e.key === 'Escape') { if (e.preventDefault) e.preventDefault(); quickFixClose(); }
  });
  bar.classList.add('editing');
  bar.appendChild(inp); bar.appendChild(go); bar.appendChild(no); bar.appendChild(note);
  bar.style.display = '';
  try { inp.focus(); const n = inp.value.length; inp.setSelectionRange(n, n); } catch (e) {}
  return true;
}
function quickFixClose() {
  const bar = $('selCapBar');
  if (bar) { bar.classList.remove('editing'); bar.style.display = 'none'; bar.textContent = ''; }
  QFIX.rec = null; QFIX.i = -1; QFIX.note = null;
}
async function quickFixApply(rec, i, value) {
  const cue = rec && rec.cues && rec.cues[i];
  const pl = rec && rec.placed;
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  const note = (m, bad) => { const n = QFIX.note || $('selCapNote'); if (n) { n.textContent = m; if (n.classList) n.classList.toggle('bad', !!bad); } };
  if (!cue || !pl || QFIX.busy) return false;
  if (!text) { note(L('A caption cannot be empty — delete it in the review instead.'), true); return false; }
  const was = String(cue.text || '').trim();
  if (text === was) { quickFixClose(); return true; }
  QFIX.busy = true;
  const t0 = Date.now();
  note('⏳ ' + L('Fixing it on the timeline…'));
  try {
    const d = (INSP.rec === rec && INSP.i === i && INSP.shift) || 0;     // 1.95.64 a caption moved in Premiere
    const e = await cueOnTimeline(rec, i);                               // 1.95.67 ... or trimmed there
    const c2 = cueNow({ start: cue.start, end: cue.end, text, wt: cue.wt }, e, d);
    const moved = c2.start !== Number(cue.start) || c2.end !== Number(cue.end);
    const dd = e ? e.d : d;
    // the engine's word times stay when the words are the same in number
    if (!(Array.isArray(cue.wt) && cue.wt.length === text.split(' ').length)) delete c2.wt;
    await redrawWithMates(rec, i, c2, e, dd, cueLookOpts(rec, cue), false, lookStyle(rec, cue.look), cue.look || null);
    if (moved) { cue.start = c2.start; cue.end = c2.end; if (c2.wt) cue.wt = c2.wt; }
    if (dd || moved) INSP.shift = 0;
    // learned like a fix in the review: one word changed for one word
    const a = was.split(' '), b = text.split(' ');
    if (a.length === b.length) {
      const diff = a.map((w, k) => [w, b[k]]).filter(([x, y]) => x !== y);
      if (diff.length === 1) {
        const clean = (w) => noEmph(String(w || '')).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
        const [w0, w1] = [clean(diff[0][0]), clean(diff[0][1])];
        if (w0 && w1 && w0 !== w1) { try { const st = loadFixStore(); rememberFix(st, w0, w1, true); saveFixStore(st); } catch (e) {} }
      }
    }
    // the record keeps the new text (reopening it shows the fix)
    cue.text = text;
    if (!c2.wt) delete cue.wt;
    saveRecord(rec);
    QFIX.lastMs = Date.now() - t0;
    log('✎ Fixed on the timeline: “' + was + '” → “' + text + '” (' + (QFIX.lastMs / 1000).toFixed(1) + ' s).');
    note('✓ ' + L('Fixed on the timeline') + ' (' + (QFIX.lastMs / 1000).toFixed(1) + ' s)');
    if (!INSP.rec) setTimeout(() => { quickFixClose(); }, 1800);     // the card stays open
    cleanOldSoon();
    return true;
  } catch (e) {
    note(L('Could not fix it on the timeline') + ': ' + L((e && e.message) || String(e)), true);
    return false;
  } finally { QFIX.busy = false; }
}
// ── 1.95.63 The selected caption's own card ────────────────────────────────
// Owner, live in Premiere: "the caption looks like a video - Properties only
// shows Transform, the customer cannot change the text or anything". Premiere
// gives a panel no way to make styled Amharic text that Premiere itself can
// edit (no caption-style or text API; MOGRT was tried twice and rolled back),
// so the panel IS the caption's Properties: select a caption on the timeline
// and its text, size, place and colours open here. Every change is drawn on
// the timeline by itself (that caption, or every caption with "All captions")
// - no Place button, no review to open. A caption's own changes are kept in
// the record (cue.look) and survive a later Place of the whole review.
const INSP = { key: '', rec: null, i: -1, t: 0, shift: 0, scope: 'one', timer: 0, busy: false, again: false, closed: '', pend: null, lastMs: 0, els: null,
  doAll: false, leaving: false, after: null, hist: [], carried: false };
// the preview answers at once, so the timeline can wait until the editor stops
const INSP_WAIT_MS = 900;
function saveRecord(rec) {
  try { if (rec && rec.file && String(rec.file).endsWith(HISTORY_EXT)) { const keep = Object.assign({}, rec); delete keep.file; fs.writeFileSync(rec.file, JSON.stringify(keep), { encoding: 'utf8', mode: 0o600 }); } } catch (e) {}
}
function recStyle(rec) { return (rec && rec.placed && rec.placed.style) || (rec && rec.style) || STYLE; }
function recBaseOpts(rec) { const pl = (rec && rec.placed) || {}; return pl.opts || rec.opts || styleOpts(recStyle(rec)); }
// the look one caption is drawn in: the job's look + that caption's own changes
function cueLookOpts(rec, cue) {
  const base = recBaseOpts(rec);
  if (!cue || !cue.look || !Object.keys(cue.look).length) return base;
  return ownOpts(rec, cue.look);
}
// 1.95.122 a caption's own changes can name another look (look.style). Another
// look starts from its own colours and letters, at the place and with the
// words per caption the job has.
function lookStyle(rec, look) { return look && look.style && LOOK_LIST.indexOf(look.style) >= 0 ? look.style : recStyle(rec); }
function ownOpts(rec, look) {
  const st = lookStyle(rec, look), b = recBaseOpts(rec), own = Object.assign({}, look || {});
  delete own.style;
  return styleOpts(st, Object.assign({}, st === recStyle(rec) ? b : { pos: b.pos, y: b.y, words: b.words, lines: b.lines }, own));
}
// Draw ONE caption (c2 = {start, end, text, wt?}, or a list: the captions of one clip) in `opts` and swap its clip.
async function redrawOneCaption(rec, c2, opts, noSelect, hold, ownStyle) {
  const pl = rec.placed, list = [].concat(c2);
  const fr = await evalScript('amharic_getFrame()');
  if (!fr || !fr.ok) throw new Error((fr && fr.error) || 'could not read the sequence frame size');
  const base = Number(rec.startSeconds) || 0;
  const style = ownStyle || recStyle(rec);
  const out = path.join(ensureCaptionsDir(), pl.prefix + style + '_' + Date.now() + '.mov');
  const job = { cues: styleCues(list), style, opts, width: fr.width, height: fr.height, fps: fr.fps, out, mode: 'overlay', tag: needsTag() };
  if (hold) job.hold = hold;
  const r = await renderStyledFast(job);
  if (!Array.isArray(r.spans) || !r.spans.length) throw new Error('nothing to place');
  // 1.95.63 live: only the time this caption really covers (its old clip or the
  // new one). A padded range reached the NEXT caption's clip, so its own track
  // looked busy and Premiere got a new track for one caption.
  const at = base + (r.t0 || 0);
  const lo = Math.min(...r.spans.map((x) => Number(x[0]))), hi = Math.max(...r.spans.map((x) => Number(x[1])));
  const from = Math.min(base + Math.min(...list.map((c) => Number(c.start))), at + lo), to = Math.max(base + Math.max(...list.map((c) => Number(c.end))), at + hi);
  const prep = await hostCall('amh_overlayPrepare', { path: r.out, rangeStart: from, rangeEnd: to, replacePrefix: pl.prefix, preferTrack: pl.track });
  if (!prep || !prep.ok) throw new Error((prep && prep.error) || HOST_NAME + ' did not take the caption');
  await placeSpans(r.out, r.spans, base + (r.t0 || 0), prep, null, 0, 0);
  // 1.95.63 live: the new clip is selected again, so the card stays on it
  if (!noSelect) try { await hostCall('amh_selectStyledAt', { prefix: pl.prefix, track: prep.track, rangeStart: from, rangeEnd: to }); } catch (e) {}
  return r;
}
// Draw EVERY caption of a record again in `opts` (one render, one swap).
async function redrawAllCaptions(rec, opts, show, skip, newStyle) {
  const pl = rec.placed;
  const fr = await evalScript('amharic_getFrame()');
  if (!fr || !fr.ok) throw new Error((fr && fr.error) || 'could not read the sequence frame size');
  const base0 = Number(rec.startSeconds) || 0;
  const style = newStyle || recStyle(rec);
  const out = path.join(ensureCaptionsDir(), pl.prefix + style + '_' + Date.now() + '.mov');
  const list = rec.cues.filter((c, i) => !(skip && skip.has(i)));
  if (!list.length) throw new Error('nothing to place');
  const r = await renderStyled({ cues: styleCues(list), style, opts, width: fr.width, height: fr.height, fps: fr.fps, out, mode: 'overlay', tag: needsTag() },
    (x) => { if (show) show(x * 0.5); });
  if (!Array.isArray(r.spans) || !r.spans.length) throw new Error('nothing to place');
  const base = base0 + (r.t0 || 0);
  const first = base0 + Math.min(...list.map((c) => Number(c.start))) - 0.05, last = base0 + Math.max(...list.map((c) => Number(c.end))) + 0.6;
  pl.part = true;            // until every clip stands: a caption missing now was not deleted by the editor
  saveRecord(rec);
  const prep = await hostCall('amh_overlayPrepare', { path: r.out, rangeStart: Math.min(first, base), rangeEnd: Math.max(last, base + (r.duration || 0)),
    replacePrefix: pl.prefix, preferTrack: pl.track, wipeFrom: base + r.spans[0][0], wipeTo: base + (r.duration || 0) - 0.1 }, 180000);
  if (!prep || !prep.ok) throw new Error((prep && prep.error) || HOST_NAME + ' did not take the captions');
  prep.tail = r.duration || 0;
  await placeSpans(r.out, r.spans, base, prep, show ? (x) => show(x) : null, 0, r.spans.length);
  delete pl.part;
  pl.track = prep.track;
  return r;
}
// captions with their own look, drawn again after the whole job was placed
async function redrawOwnLooks(rec, skip) {
  let n = 0;
  const done = new Set();                  // drawn with a caption on the same clip
  for (const [k, c] of rec.cues.entries()) {
    if ((skip && skip.has(k)) || done.has(k)) continue;
    if (!c || !c.look || !Object.keys(c.look).length || !String(c.text || '').trim()) continue;
    const c2 = { start: Number(c.start), end: Number(c.end), text: String(c.text) };
    if (Array.isArray(c.wt) && c.wt.length) c2.wt = c.wt;
    const r = await redrawWithMates(rec, k, c2, await cueOnTimeline(rec, k), 0, cueLookOpts(rec, c), true, lookStyle(rec, c.look), c.look);   // other captions: the selection stays where it is
    r.drawn.forEach((x) => done.add(x));
    n++;
  }
  return n;
}
// 1.95.63 live: EN / አማ while the card is open builds it again in that
// language (same caption, same scope, what is typed stays)
if (typeof i18nOnChange === 'function') i18nOnChange(() => {
  const bar = $('selCapBar');
  if (!INSP.rec || INSP.busy || !bar || bar.style.display === 'none') return;
  const { rec, i, t, scope, pend, carried, hist, shift } = INSP;
  const box = INSP.els && INSP.els.input;
  const typed = box && box.value !== box.dataset.was ? box.value : null;
  INSP.key = '';
  bar.textContent = '';
  INSP.els = null;
  inspShow(rec, i, t, shift);
  Object.assign(INSP, { scope, typed, pend, carried, hist });
  if (typed != null && INSP.els) { INSP.els.input.value = typed; INSP.els.go.style.display = ''; }
  inspRefresh();
});
function inspReset() {
  clearTimeout(INSP.timer);
  const bar = $('selCapBar');
  if (bar && bar.classList) { bar.classList.remove('insp'); bar.classList.remove('ed'); }
  Object.assign(INSP, { key: '', rec: null, i: -1, timer: 0, pend: null, els: null, typed: null, carried: false, hist: [] });
}
function inspClose() {
  if (inspLeave()) { INSP.after = inspClose; return; }   // 1.95.87 All first, then closed
  INSP.closed = INSP.key;                // hidden until another caption is selected
  const bar = $('selCapBar');
  // a change made just now is still drawn, the page need not wait for it
  if (INSP.timer && INSP.rec && !INSP.busy) { clearTimeout(INSP.timer); INSP.timer = 0; if (bar) bar.style.display = 'none'; inspApply().then(inspClose); return; }
  if (INSP.busy) { if (bar) bar.style.display = 'none'; INSP.after = inspClose; return; }
  inspReset();
  QFIX.rec = null; QFIX.i = -1; QFIX.note = null; QFIX.btn = null;
  if (bar) { bar.style.display = 'none'; bar.textContent = ''; }
}
function inspNote(m, bad) {
  const n = INSP.els && INSP.els.note;
  if (!n) return;
  n.textContent = m;
  n.className = 'sel-cap-note' + (bad ? ' bad' : '');
}
// The look on screen: this caption's own, with what is being tried for all.
// The controls, the preview and the drawing on the timeline all use this one.
function inspShown() {
  const rec = INSP.rec, cue = rec.cues[INSP.i];
  if (!INSP.pend) return { style: lookStyle(rec, cue.look), o: cueLookOpts(rec, cue) };
  const own = {};
  Object.keys(cue.look || {}).forEach((k) => { if (!INSP.pend.style || ['y', 'pos', 'size'].indexOf(k) >= 0) own[k] = cue.look[k]; });
  const look = Object.assign(own, INSP.pend);
  return { style: lookStyle(rec, look), o: ownOpts(rec, look) };
}
function inspBusyNow() { return !!(INSP.busy || INSP.timer || QFIX.busy); }
// the caption's page: built once, then only its parts change (the live
// picture stays, so the next caption shows at once)
function inspShell(bar) {
  const mk = edEl;
  const btn = (cls, text, title, fn) => {
    const b = mk('button', cls, text);
    b.type = 'button';
    if (title) { b.title = title; b.setAttribute('aria-label', title); }
    b.addEventListener('click', fn);
    return b;
  };
  const els = {};
  bar.textContent = '';
  const head = mk('div', 'insp-head');
  head.appendChild(btn('insp-x', '✕', L('Close'), inspClose));
  els.title = mk('span', 'insp-title', L('Selected caption'));
  head.appendChild(els.title);
  els.grid = btn('ed-btn', '', '', () => { INSP.grid = !INSP.grid; inspChips(); });
  els.undo = btn('ed-btn', '', '', inspUndo);
  edBarButtons(els.grid, els.undo);
  head.appendChild(els.grid); head.appendChild(els.undo);
  const nav = mk('span', 'custom-nav');
  els.prev = btn('', '‹', L('Previous caption'), () => inspGo(-1));
  els.at = mk('span', 'insp-at');
  els.next = btn('', '›', L('Next caption'), () => inspGo(1));
  nav.appendChild(els.prev); nav.appendChild(els.at); nav.appendChild(els.next);
  head.appendChild(nav);
  bar.appendChild(head);
  const body = els.body = mk('div', 'ed-body');
  els.chips = mk('div', 'style-chips');
  els.chips.setAttribute('role', 'group');
  els.chips.setAttribute('aria-label', L('Caption style'));
  body.appendChild(els.chips);
  const pin = mk('div', 'sc-stage-pin');
  els.stage = mk('div', 'sc-stage');
  if (!liveCanvasOn() || LC.failed) els.stage.style.display = 'none';
  pin.appendChild(els.stage);
  body.appendChild(pin);
  edDrag(els.stage);
  // the text (Enter = on the timeline)
  const trow = mk('div', 'insp-text');
  const inp = els.input = mk('input', 'sel-cap-input');
  inp.type = 'text';
  inp.id = 'selCapInput';
  inp.setAttribute('data-amh-type', '');
  inp.setAttribute('lang', 'am');
  inp.setAttribute('aria-label', L('Caption text'));
  els.go = btn('btn btn-primary sel-cap-btn', '✓', L('Fix on the timeline') + ' (Enter)', () => inspText());
  els.go.id = 'selCapGo';
  const typed = () => {
    INSP.typed = inp.value === inp.dataset.was ? null : inp.value;
    els.go.style.display = INSP.typed == null ? 'none' : '';
    lcDraw();
  };
  inp.addEventListener('input', typed);
  inp.addEventListener('keydown', (e) => {
    if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); inspText(); }
    else if (e && e.key === 'Escape') { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); if (INSP.typed == null) { inp.blur(); return; } inp.value = inp.dataset.was; typed(); }
  });
  trow.appendChild(inp); trow.appendChild(els.go);
  body.appendChild(trow);
  els.ctl = mk('div', 'sc-compact ed-ctl');
  body.appendChild(els.ctl);
  bar.appendChild(body);
  // for this caption or every caption, and where the change is
  const foot = mk('div', 'ed-foot');
  const seg = mk('span', 'sc-seg');
  els.one = btn('sc-opt', L('This caption'), L('Changes only this caption'), () => inspScope('one'));
  els.all = btn('sc-opt', L('All captions'), L('Changes every caption of this video'), () => inspScope('all'));
  seg.appendChild(els.one); seg.appendChild(els.all);
  foot.appendChild(seg);
  els.note = mk('div', 'sel-cap-note');
  els.note.id = 'selCapNote';
  els.note.setAttribute('role', 'status');
  foot.appendChild(els.note);
  // 1.95.87 (owner: "one change redraws everything - unprofessional"): with
  // All captions, a change is shown on THIS caption at once; every caption is
  // drawn ONCE, here (or by itself when the card is left)
  els.apply = btn('btn btn-primary insp-apply', '', L('Draws every caption of this video in this look, once'), inspApplyAll);
  els.apply.id = 'inspApply';
  foot.appendChild(els.apply);
  bar.appendChild(foot);
  return els;
}
function inspShow(rec, i, t, shift) {
  const bar = $('selCapBar');
  const cue = rec && rec.cues && rec.cues[i];
  if (!bar || !cue) return;
  const key = String(rec.file || rec.placed.prefix) + '#' + i;
  if (INSP.closed && INSP.closed === key) return;         // ✕ on this caption
  if (INSP.key !== key && inspLeave()) return;             // 1.95.87 another caption: "All captions" is applied first
  INSP.closed = '';
  if (INSP.key === key && bar.style.display !== 'none') { if (!INSP.busy && !QFIX.busy) INSP.shift = Number(shift) || 0; return; }   // already open: keep what is typed
  if (INSP.busy || QFIX.busy) return;                      // drawing: the page stays on its caption
  if (INSP.typed != null && INSP.els && bar.style.display !== 'none') return;     // a text not kept yet
  if (INSP.timer && INSP.rec) { clearTimeout(INSP.timer); INSP.timer = 0; inspApply(); return; }   // the last change first, then this caption (the next look finds it)
  const els = INSP.els && INSP.els.body && INSP.els.body.parentNode === bar ? INSP.els : inspShell(bar);
  Object.assign(INSP, { key, rec, i, t, shift: Number(shift) || 0, timer: 0, pend: null, again: false, scope: 'one', doAll: false, leaving: false, after: null,
    typed: null, carried: false, hist: [], els });   // a new caption: changes start on it alone
  QFIX.rec = rec; QFIX.i = i; QFIX.t = t;
  bar.className = 'sel-cap-bar insp ed';
  els.input.value = String(cue.text || '');
  els.input.dataset.was = els.input.value;
  els.go.style.display = 'none';
  QFIX.note = els.note;
  QFIX.btn = { click() { try { els.input.focus(); } catch (e) {} } };   // E = into the text
  bar.style.display = '';
  inspNote('✓ ' + L('On the timeline'));
  inspRefresh();
  lcDraw();
}
// the looks: the same tiles as on the Customize page (Plain is Premiere's own
// captions, a placed picture cannot become one)
function inspChips(again) {
  const els = INSP.els;
  if (!els || !INSP.rec) return;
  const now = inspShown(), mine = myStyles();
  const ids = PRO_LOOKS.concat(PRO_LOOKS.indexOf(now.style) < 0 ? [now.style] : []);
  const sig = JSON.stringify([typeof AMH_LANG !== 'undefined' ? AMH_LANG : '', ids.length, mine.map((m) => [m.id, m.name])]);
  if (els.chipSig !== sig || again) {
    els.chipSig = sig;
    els.chips.textContent = '';
    mine.forEach((m) => {
      const b = styleChip(m.id, m.name, m.style, () => inspLook(m.style, m.opts));
      b.classList.add('mine');
      b.dataset.my = m.id;
      if (m.opts && m.opts.color) b.style.setProperty('--my-color', m.opts.color);
      b.appendChild(edEl('i', 'my-star', '★'));
      els.chips.appendChild(b);
    });
    ids.forEach((id) => { const b = styleChip(id, styleLabel(id), id, () => inspLook(id)); b.dataset.style = id; els.chips.appendChild(b); });
  }
  const my = mine.find((m) => m.style === now.style && sameLook(styleOpts(m.style, m.opts), styleOpts(now.style, now.o)));
  Array.from(els.chips.children).forEach((b) => {
    const on = my ? b.dataset.my === my.id : !b.dataset.my && b.dataset.style === now.style;
    const was = b.classList.contains('active');
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    syncStyleMotion(b);
    if (on && !was && b.scrollIntoView) try { b.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) {}
  });
  els.chips.classList.toggle('st-grid', !!INSP.grid);
  els.grid.classList.toggle('on', !!INSP.grid);
  els.grid.setAttribute('aria-pressed', INSP.grid ? 'true' : 'false');
}
function inspRefresh() {
  const els = INSP.els;
  if (!els || !INSP.rec || !INSP.rec.cues[INSP.i]) return;
  const now = inspShown(), n = INSP.rec.cues.length;
  els.at.textContent = (INSP.i + 1) + ' / ' + n;
  els.prev.disabled = inspNext(-1) < 0;
  els.next.disabled = inspNext(1) < 0;
  els.undo.disabled = !INSP.hist.length;
  inspChips();
  edControls(els.ctl, { card: true, style: now.style, o: now.o, set: inspSet, live: (ov) => lcDraw(ov) });
  els.one.className = 'sc-opt' + (INSP.scope === 'one' ? ' active' : '');
  els.all.className = 'sc-opt' + (INSP.scope === 'all' ? ' active' : '');
  els.one.setAttribute('aria-pressed', INSP.scope === 'one' ? 'true' : 'false');
  els.all.setAttribute('aria-pressed', INSP.scope === 'all' ? 'true' : 'false');
  els.apply.textContent = '✓ ' + L('Apply to all captions') + ' (' + INSP.rec.cues.filter((c) => !c.off).length + ')';
  els.apply.style.display = INSP.scope === 'all' && INSP.pend && Object.keys(INSP.pend).length ? '' : 'none';
  els.apply.disabled = !!(INSP.busy && INSP.doAll);
}
// This caption / All captions. A look tried on this caption goes with it: All
// captions offers it for every caption, and nothing is drawn until Apply.
function inspScope(scope) {
  if (INSP.scope === scope || !INSP.rec) return;
  const cue = INSP.rec.cues[INSP.i];
  if (scope === 'all') { if (hasOwnLook(cue)) { INSP.pend = Object.assign({}, cue.look); INSP.carried = true; } }
  else if (INSP.carried) { INSP.pend = null; INSP.carried = false; }
  else if (INSP.pend) inspApplyAll();                             // what was asked for All is drawn first
  INSP.scope = scope;
  inspRefresh();
}
function lookCopy(l) { return l ? JSON.parse(JSON.stringify(l)) : null; }
// ↶ one step back: a change of this caption, a change being tried for all, or
// "Apply to all" (every caption gets back the look it had)
function allSnap(rec) { return { full: true, style: recStyle(rec), opts: lookCopy(recBaseOpts(rec)), looks: rec.cues.map((c) => lookCopy(c && c.look)) }; }
function inspStepNow() {
  const all = INSP.scope === 'all';
  INSP.hist.push({ all, carried: INSP.carried, look: lookCopy(all ? INSP.pend : INSP.rec.cues[INSP.i].look) });
  if (INSP.hist.length > 60) INSP.hist.shift();
}
function inspUndo() {
  const rec = INSP.rec, h = INSP.hist.pop();
  if (!rec || !h) return false;
  const cue = rec.cues[INSP.i];
  const put = (c, look) => { if (look && Object.keys(look).length) c.look = look; else delete c.look; };
  if (h.full) {
    rec.placed.style = rec.style = h.style;
    rec.placed.opts = rec.opts = h.opts;
    rec.cues.forEach((c, i) => put(c, h.looks[i]));
    INSP.pend = {}; INSP.undoing = true;
    inspApplyAll();
  } else {
    if (h.all) { INSP.scope = 'all'; INSP.pend = h.look; INSP.carried = !!h.carried; }
    else { INSP.scope = 'one'; INSP.pend = null; INSP.carried = false; put(cue, h.look); }
    inspSchedule();
  }
  inspRefresh();
  lcDraw();
  return true;
}
function inspTake(change) {
  const cue = INSP.rec && INSP.rec.cues[INSP.i];
  if (!cue) return;
  inspStepNow();
  if (INSP.scope === 'all') { INSP.pend = change(INSP.pend || {}); INSP.carried = false; }
  else cue.look = change(cue.look || {});
  inspRefresh();
  inspSchedule();
  lcDraw();
}
// 1.95.146 "2 words" or "2 lines" on a caption of one word: alone it has
// nothing to show (the press did nothing). Short captions can go together, and
// that is a change of every caption.
const wordsIn = (c) => String((c && c.text) || '').trim().split(/\s+/).filter(Boolean).length;
function inspNeedsAll(key, value) {
  const rec = INSP.rec, cue = rec && rec.cues[INSP.i], n = wordsIn(cue);
  if (!cue || !((key === 'words' && value >= 2 && n < value) || (key === 'lines' && value === 2 && n < 2))) return false;
  const o = inspShown().o, size = (key === 'words' ? value : (o.words || 3)) * ((key === 'lines' ? value : o.lines) === 2 ? 2 : 1);
  const fits = (a, b) => !!(a && b && !a.off && !b.off && Number(b.start) - Number(a.end) <= 0.6 && !/[\u1362\u1367?!]$/.test(String(a.text || '').trim()) && wordsIn(a) + wordsIn(b) <= size);
  return fits(rec.cues[INSP.i - 1], cue) || fits(cue, rec.cues[INSP.i + 1]);
}
function inspSet(key, value) {
  if (inspNeedsAll(key, value)) {
    const own = INSP.rec.cues[INSP.i].look;
    inspStepNow();
    INSP.scope = 'all';
    INSP.pend = Object.assign({}, INSP.pend || own || {}, { [key]: value });
    INSP.carried = false;
    inspRefresh();
    inspNote(L('This caption is short, so the change is for all captions. Press «Apply to all captions».'));
    lcDraw();
    return;
  }
  inspTake((l) => { const n = Object.assign({}, l, { [key]: value }); if (key === 'pos') n.y = null; return n; });
}
// another look: its own colours and letters, at the caption's place and size
function inspLook(id, opts) {
  if (INSP.grid) INSP.grid = false;
  const o = inspShown().o;
  inspTake((l) => {
    const n = { style: id };
    ['y', 'pos', 'size'].forEach((k) => { if (l[k] !== undefined) n[k] = l[k]; });
    if (opts) return Object.assign(n, lookCopy(opts), typeof o.y === 'number' ? { y: o.y } : {});
    if (n.size === undefined && sizeNum(o.size) !== 1) n.size = o.size;
    return n;
  });
}
function inspResetLook() {
  const cue = INSP.rec && INSP.rec.cues[INSP.i];
  if (!cue) return;
  if (INSP.scope === 'all') { inspStepNow(); INSP.pend = Object.assign({}, styleOpts(inspShown().style, {}), { style: inspShown().style }); INSP.carried = false; }
  else { if (!cue.look) return; inspStepNow(); delete cue.look; }
  inspRefresh();
  inspSchedule();
  lcDraw();
}
// ‹ › the caption before / after, selected on the timeline too
function inspNext(d) {
  const cs = INSP.rec ? INSP.rec.cues : [];
  let j = INSP.i + d;
  while (cs[j] && (cs[j].off || !String(cs[j].text || '').trim())) j += d;
  return cs[j] ? j : -1;
}
async function inspGo(d) {
  const rec = INSP.rec, j = inspNext(d);
  if (!rec || j < 0 || SELCAP_BUSY) return false;
  if (INSP.typed != null) { if (!(await inspText())) return false; }
  if (inspLeave() || INSP.busy) { INSP.after = () => inspGo(d); return false; }
  if (INSP.timer) { clearTimeout(INSP.timer); INSP.timer = 0; await inspApply(); }
  SELCAP_BUSY = true;                                      // the 2 s look must not answer with the old selection
  try {
    const e = await cueOnTimeline(rec, j), c = cueNow(rec.cues[j], e, 0), base = Number(rec.startSeconds) || 0;
    const from = base + Number(c.start), to = base + Number(c.end);
    try { await hostCall('amh_selectStyledAt', { prefix: rec.placed.prefix, track: rec.placed.track, rangeStart: from, rangeEnd: to }); } catch (x) {}
    try { await seekPlayhead((from + to) / 2); } catch (x) {}
    inspShow(rec, j, (Number(rec.cues[j].start) + Number(rec.cues[j].end)) / 2, e ? e.d : 0);
  } finally { SELCAP_BUSY = false; }
  return true;
}
if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('keydown', (e) => {
  if (!e || e.key !== 'Escape' || !edCard() || e.defaultPrevented) return;
  const a = document.activeElement;
  if (a && a === INSP.els.input) return;
  inspClose();
});
// every caption, once: the Apply button, or leaving the card with All changes waiting
function inspApplyAll() {
  if (!INSP.pend || !INSP.rec) return false;
  INSP.carried = false;
  clearTimeout(INSP.timer);
  INSP.timer = 0;
  INSP.doAll = true;
  inspRefresh();
  if (INSP.busy) { INSP.again = true; return true; }
  inspApply();
  return true;
}
// the card is about to change or close: All changes still waiting are applied
// first (never left half done: the shown caption in one look, the rest in another)
function inspLeave() {
  if (INSP.carried) { INSP.pend = null; INSP.carried = false; return false; }   // only offered, never asked for
  if (!INSP.pend || !INSP.rec || !Object.keys(INSP.pend).length) return false;
  INSP.leaving = true;
  if (!INSP.doAll) inspApplyAll();
  return true;
}
function inspSchedule() {
  clearTimeout(INSP.timer);
  inspNote('⏳ ' + L('Updating on the timeline…'));
  const h = setTimeout(() => { INSP.timer = 0; inspApply(); }, INSP_WAIT_MS);
  INSP.timer = h;
}
async function inspApply() {
  if (INSP.busy) { INSP.again = true; return false; }
  const rec = INSP.rec;
  if (!rec) return false;
  INSP.busy = true;
  const t0 = Date.now();
  try {
    do {
      INSP.again = false;
      if (INSP.pend && INSP.doAll) {
        const pend = INSP.pend;
        INSP.pend = null;
        INSP.doAll = false;
        const style = lookStyle(rec, pend);
        const opts = ownOpts(rec, pend);
        if (!INSP.undoing) { INSP.hist = INSP.hist.filter((h) => !h.all); INSP.hist.push(allSnap(rec)); }
        INSP.undoing = false;
        // "All captions" wins over a caption's own change of the same thing;
        // another look for all takes every own colour too (its place and size stay)
        const wins = pend.style ? ['style'].concat(Object.keys(styleOpts(style, {})).filter((k) => ['y', 'pos', 'size'].indexOf(k) < 0), Object.keys(pend)) : Object.keys(pend);
        rec.cues.forEach((c) => { if (c.look) { wins.forEach((k) => { delete c.look[k]; }); if (!Object.keys(c.look).length) delete c.look; } });
        // 1.95.64 every caption where it is on the timeline now; deleted ones stay deleted
        const sync = await syncFromTimeline(rec), offAt = Date.now();
        if (TL_EMPTY) throw new Error('These captions are not in the open sequence. Open their sequence, then try again.');
        INSP.shift = 0;
        const n = rec.cues.length - sync.gone.size;
        await redrawAllCaptions(rec, opts, (x) => inspNote('⏳ ' + L('Updating all captions…') + ' ' + Math.round(Math.max(0, Math.min(1, x)) * 100) + '%'), sync.gone, style);
        rec.placed.style = style;
        rec.style = style;
        rec.placed.opts = opts;
        rec.opts = opts;
        rec.cues.forEach((c, i) => { delete c.f; delete c.part; if (sync.gone.has(i)) c.off = c.off || offAt; });   // one file (one time) for all again
        await redrawOwnLooks(rec, sync.gone);
        if (sync.moved) log('↔ ' + sync.moved + ' caption(s) were moved in ' + HOST_NAME + ' — drawn where they are now.');
        if (sync.trimmed) log('✂ ' + sync.trimmed + ' caption(s) were trimmed or lengthened in ' + HOST_NAME + ' — drawn with their new start and end.');
        if (sync.gone.size) log('🗑 ' + sync.gone.size + ' caption(s) deleted in ' + HOST_NAME + ' stay deleted.');
        // 1.95.63 live: every clip is new; the card's caption is selected again so the card stays
        const cc = rec.cues[INSP.i], b0 = Number(rec.startSeconds) || 0;
        if (cc && !INSP.leaving) try { await hostCall('amh_selectStyledAt', { prefix: rec.placed.prefix, track: rec.placed.track, rangeStart: b0 + Number(cc.start), rangeEnd: b0 + Number(cc.end) }); } catch (e) {}
        // the next Place (and the next video) start from this look
        try { const all = loadSettings().styleOpts || {}; all[style] = opts; STYLE = style; saveSettings({ style, styleOpts: all }); renderStyleStrip(); } catch (e) {}
        log('🎨 Changed every caption on the timeline (' + n + ').');
      } else {
        const cue = rec.cues[INSP.i];
        if (!cue) break;
        // 1.95.64 where it is on the timeline now; 1.95.67 with the edges the editor dragged
        const e = await cueOnTimeline(rec, INSP.i);
        const d = e ? e.d : (INSP.shift || 0);
        const c2 = cueNow(cue, e, INSP.shift || 0);
        // 1.95.87 All captions: shown on this caption first (its own changes of other things stay)
        const now = inspShown();
        if (TL_EMPTY) throw new Error('These captions are not in the open sequence. Open their sequence, then try again.');
        await redrawWithMates(rec, INSP.i, c2, e, d, now.o, false, now.style, INSP.pend ? undefined : cue.look || null);
        if (c2.start !== Number(cue.start) || c2.end !== Number(cue.end)) setCueTimes(cue, c2);
        INSP.shift = 0;
      }
      saveRecord(rec);
    } while (INSP.again && INSP.rec === rec);
    INSP.lastMs = Date.now() - t0;
    if (INSP.pend && INSP.scope === 'all') inspNote('✓ ' + L('Shown on this caption.'));
    else inspNote('✓ ' + L('On the timeline') + ' (' + (INSP.lastMs / 1000).toFixed(1) + ' s)');
    inspRefresh();
    cleanOldSoon();
    return true;
  } catch (e) {
    INSP.doAll = false;
    inspNote(L('Could not change it on the timeline') + ': ' + L((e && e.message) || String(e)), true);
    return false;
  } finally {
    INSP.busy = false;
    INSP.leaving = false;
    if (INSP.again && INSP.doAll) { INSP.again = false; inspApply(); }
    else if (!INSP.pend && INSP.after) { const f = INSP.after; INSP.after = null; f(); }
    else if (INSP.els) inspRefresh();
  }
}
async function inspText() {
  const els = INSP.els;
  if (!els || !INSP.rec || INSP.busy) return false;
  if (els.input.value.replace(/\s+/g, ' ').trim() === String(INSP.rec.cues[INSP.i].text || '').trim()) { els.go.style.display = 'none'; return true; }
  QFIX.note = els.note;
  const ok = await quickFixApply(INSP.rec, INSP.i, els.input.value);
  if (ok && INSP.els) { INSP.typed = null; INSP.els.input.dataset.was = String(INSP.rec.cues[INSP.i].text || ''); INSP.els.go.style.display = 'none'; }
  return ok;
}
// E (or Enter) in the panel with a styled caption selected: the quick fix
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('keydown', (e) => {
    if (!e || !QFIX.rec || QFIX.busy) return;
    const bar = $('selCapBar');
    if (!bar || bar.style.display === 'none' || (bar.classList && bar.classList.contains('editing'))) return;
    if (INSP.busy) return;
    const a = document.activeElement;
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName || '')) return;
    if (e.key !== 'e' && e.key !== 'E' && e.key !== 'Enter') return;
    if (e.preventDefault) e.preventDefault();
    const fix = QFIX.btn || $('selCapFix');
    if (fix) fix.click();
  });
}
async function editSelectedCaption(rec, t) {
  const bar = $('selCapBar');
  if (bar) bar.style.display = 'none';
  if (!(await reopenHistory(rec))) return;
  let best = 0;
  (reviewCues || []).forEach((c, i) => { if (Math.abs((c.start + c.end) / 2 - t) < Math.abs((reviewCues[best].start + reviewCues[best].end) / 2 - t)) best = i; });
  if (typeof focusReviewCue === 'function' && reviewCues && reviewCues.length) focusReviewCue(best, 0);
}
// ── 🎨 Style on the timeline (1.93) ─────────────────────────────────────
// The owner: "show the selected caption style and customize it on the
// timeline". A styled caption selected on the Premiere timeline → 🎨: the
// look controls open, the playhead goes to that caption, and every change
// redraws THAT caption on the timeline (~1 s, seen in the Program monitor).
// ✓ Place gives every caption the look; Discard puts that caption back.
const TL = { on: false, i: -1, timer: 0, busy: false, again: false, dirty: false, base: 0, prefix: '', track: null, orig: null };
function tlCueIndex(t) {
  let best = 0;
  (reviewCues || []).forEach((c, i) => { if (Math.abs((c.start + c.end) / 2 - t) < Math.abs((reviewCues[best].start + reviewCues[best].end) / 2 - t)) best = i; });
  return best;
}
async function styleSelectedCaption(rec, t) {
  const bar = $('selCapBar');
  if (bar) bar.style.display = 'none';
  if (!rec || !rec.placed || (rec.placed.mode !== 'cut' && rec.placed.mode !== 'layer')) return false;
  if (!(await reopenHistory(rec))) return false;
  const i = tlCueIndex(t);
  LC.i = i;                 // 1.95.88 (live in Premiere): "More looks" opened on caption 1, not the one selected
  Object.assign(TL, { on: true, i, busy: false, again: false, dirty: false, base: Number(rec.startSeconds) || 0, mode: rec.placed.mode,
    prefix: rec.placed.prefix, track: rec.placed.track, orig: { style: rec.placed.style, opts: rec.placed.opts } });
  STYLE_CUSTOM_OPEN = true;
  renderStyleStrip();
  try { focusReviewCue(i, 0); } catch (e) {}
  const strip = $('styleStrip');
  if (strip && strip.scrollIntoView) { try { strip.scrollIntoView({ block: 'start' }); } catch (e) {} }
  const c = reviewCues[i];
  if (c) { try { await seekPlayhead(TL.base + (c.start + c.end) / 2); } catch (e) {} }
  textCutNote('🎬 ' + L('Change the look — the selected caption on the timeline shows it at once. ✓ Place gives every caption this look.'));
  return true;
}
function tlSchedule() {
  if (!TL.on) return;
  clearTimeout(TL.timer);
  TL.timer = setTimeout(() => { tlRedraw(false); }, 700);
}
// Draw one caption in a look and put it in its place on the timeline
// (replacing what is there). restore = back to the look it was placed with.
async function tlRedraw(restore, cueArg) {
  const cue = cueArg || reviewCues[TL.i];
  if (!cue || !TL.prefix) return false;
  if (TL.busy) { if (!restore) TL.again = true; return false; }
  const style = restore ? TL.orig.style : STYLE;
  const opts = restore ? TL.orig.opts : styleOpts(STYLE);
  if (!restore && style === 'plain') {
    textCutNote(L('Choose a styled look to see it on the timeline (Plain is Premiere’s own captions).'));
    return false;
  }
  TL.busy = true;
  if (!restore) textCutNote('⏳ ' + L('Showing it on the timeline…'));
  try {
    const fr = await evalScript('amharic_getFrame()');
    if (!fr || !fr.ok) throw new Error((fr && fr.error) || 'could not read the sequence frame size');
    const out = path.join(ensureCaptionsDir(), TL.prefix + style + '_' + Date.now() + '.mov');
    if (TL.mode === 'layer') {
      // one layer for all captions: the whole layer is drawn again in the look
      const all = styleCues(cueArg ? (TL.cuesAtStop || reviewCues) : reviewCues);
      const rl = await renderStyled({ cues: all, style, opts, width: fr.width, height: fr.height, fps: fr.fps, out, mode: 'overlay', tag: needsTag() });
      const pl = await evalScript('amh_placeOverlay(' + escJson(escJson({ path: rl.out, startSeconds: TL.base + (rl.t0 || 0), duration: rl.duration || 0, replacePrefix: TL.prefix })) + ')', 60000);
      if (!pl || !pl.ok || pl.placed !== true) throw new Error((pl && pl.error) || HOST_NAME + ' did not take the captions');
      TL.dirty = !restore;
      if (!restore) textCutNote('🎬 ' + L('On the timeline now.') + ' ' + L('✓ Place gives every caption this look.'));
      return true;
    }
    const r = await renderStyled({ cues: styleCues([cue]), style, opts, width: fr.width, height: fr.height, fps: fr.fps, out, mode: 'overlay', tag: needsTag() });
    if (!Array.isArray(r.spans) || !r.spans.length) throw new Error('nothing to place');
    const from = TL.base + cue.start - 0.05, to = TL.base + cue.end + 0.6;
    const prep = await hostCall('amh_overlayPrepare', { path: r.out, rangeStart: Math.min(from, TL.base + (r.t0 || 0)),
      rangeEnd: Math.max(to, TL.base + (r.t0 || 0) + (r.duration || 0)), replacePrefix: TL.prefix, preferTrack: TL.track });
    if (!prep || !prep.ok) throw new Error((prep && prep.error) || HOST_NAME + ' did not take the caption');
    TL.track = prep.track;
    await placeSpans(r.out, r.spans, TL.base + (r.t0 || 0), prep, null, 0, 0);
    TL.dirty = !restore;
    if (!restore) textCutNote('🎬 ' + L('On the timeline now.') + ' ' + L('✓ Place gives every caption this look.'));
    return true;
  } catch (e) {
    textCutNote(L('Could not show it on the timeline') + ': ' + L((e && e.message) || String(e)), true);
    return false;
  } finally {
    TL.busy = false;
    if (TL.again) { TL.again = false; if (TL.on) tlSchedule(); }
  }
}
function tlStop() {
  clearTimeout(TL.timer);
  TL.on = false;
}
// ── ⚡ Live canvas: every Customize change drawn in the panel at once (1.94.42) ──
// The owner: "changing a setting means waiting - boring, not professional".
// Measured (2026-11-22): the look itself is ready in 0.4 ms; the ~1.5-2.5 s
// went to a fixed 700 ms wait, a new Python, ffmpeg encoding a .mov, and
// Premiere importing it. Now, while ⚙ Customize is open, the SAME caption
// script (amh_styles.py serve: one long-lived process, ~1 ms a change) is drawn
// by libass itself in WebAssembly (JASSUB - already shipped for the Studio in
// <extension>/app/vendor) on a canvas over a still of the editor's footage:
// a slider or colour picker redraws while it moves (measured 2-4 ms a frame).
// The Program monitor still follows when a control is let go (📺). JASSUB, its
// worker, its WebAssembly and the fonts come from a tiny read-only server on
// 127.0.0.1 (a file:// page cannot fetch WebAssembly or start a worker from
// files). Anything missing -> no canvas, nothing else changes. Setting
// liveCanvas: false switches it off.
// 1.94.53: the renderer runs in a small page of its own (an iframe from the
// same 127.0.0.1 server). The panel's security policy allows scripts from the
// panel only (script-src 'self'), so importing JASSUB into the panel itself
// failed in Premiere ("Failed to fetch dynamically imported module", owner's
// log 2026-11-22). The page has no such policy: JASSUB, its worker and its
// WebAssembly load there; the panel only allows that frame (frame-src
// 127.0.0.1) and talks to it with messages. The still of the footage is
// shown in the page too (served from the temp folder, our own files only).
const LC = { child: null, buf: '', wait: new Map(), seq: 0, http: null, httpP: null, base: '',
  frame: null, frameP: null, ready: null, pend: new Map(), rid: 0, still: '', frames: {}, busy: false, want: null, failed: '', i: 0, lastMs: 0, draws: 0 };
function liveCanvasOn() {
  if (IS_AE || IS_APP_MODE()) return false;
  try { return loadSettings().liveCanvas !== false; } catch (e) { return true; }
}
function lcVendor() {
  const c = [path.join(EXT_DIR, 'app', 'vendor'), path.join(EXT_DIR, '..', 'app', 'vendor')];
  return c.find((d) => { try { return fs.existsSync(path.join(d, 'jassub', 'dist', 'jassub.js')); } catch (e) { return false; } }) || '';
}
// the style process: one JSON line in, one out; the newest answer is used
// 1.95.122 live: the captions for the timeline are drawn in a second one (DRAW).
// In the same process the preview waited until the timeline's caption was
// drawn: another look was chosen and the picture showed the old one for seconds.
const DRAW = { child: null, buf: '', wait: new Map() };
function lcProcess(q) {
  q = q || LC;
  if (q.child) return q.child;
  const child = spawn(PYTHON, ['-E', '-s', runtimePath('amh_styles.py'), 'serve'], { env: AMH_ENV, windowsHide: true });
  child.stdout.on('data', (b) => {
    q.buf += b.toString('utf8');
    let nl;
    while ((nl = q.buf.indexOf('\n')) >= 0) {
      const line = q.buf.slice(0, nl);
      q.buf = q.buf.slice(nl + 1);
      let r = null;
      try { r = JSON.parse(line); } catch (e) {}
      if (r && q.wait.has(r.id)) { const fn = q.wait.get(r.id); q.wait.delete(r.id); fn(r); }
    }
  });
  const gone = () => {
    if (q.child === child) { q.child = null; q.buf = ''; }
    q.wait.forEach((fn) => fn({ ok: false, error: 'the style process stopped' }));
    q.wait.clear();
  };
  child.on('exit', gone);
  child.on('error', gone);
  if (child.stdin && child.stdin.on) child.stdin.on('error', () => {});
  q.child = child;
  return child;
}
function lcAsk(req, ms, q) {
  q = q || LC;
  return new Promise((resolve) => {
    let child;
    try { child = lcProcess(q); } catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }); return; }
    const id = ++LC.seq;
    const timer = setTimeout(() => { if (q.wait.has(id)) { q.wait.delete(id); resolve({ ok: false, error: 'the style process did not answer' }); } }, ms || 8000);
    q.wait.set(id, (r) => { clearTimeout(timer); resolve(r); if (q === DRAW) drawRest(); });
    try { child.stdin.write(JSON.stringify(Object.assign({ id }, req)) + '\n'); }
    catch (e) { q.wait.delete(id); clearTimeout(timer); resolve({ ok: false, error: String((e && e.message) || e) }); }
  });
}
// 1.94.75: one caption rendered in the warm style process (no new Python:
// ~0.35 s less a fix); the usual renderStyled when that cannot
let DRAW_REST = 0;
// two minutes without a drawing: the second process goes
function drawRest() {
  clearTimeout(DRAW_REST);
  DRAW_REST = setTimeout(() => { if (DRAW.wait.size) return drawRest(); drawStop(); }, 120000);
  if (DRAW_REST && DRAW_REST.unref) DRAW_REST.unref();
}
function drawStop() {
  clearTimeout(DRAW_REST);
  if (DRAW.child) { try { DRAW.child.kill(); } catch (e) {} DRAW.child = null; }
  DRAW.buf = '';
}
async function renderStyledFast(job) {
  const r = await lcAsk({ op: 'render', job: Object.assign({ ffmpeg: FFMPEG, fonts: runtimePath('fonts') }, job) }, 60000, DRAW);
  if (r && r.ok && r.result && r.result.out && Array.isArray(r.result.spans)) return r.result;
  return renderStyled(job);
}
// read-only files for the renderer, on this computer only
const LC_TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.ttf': 'font/ttf', '.otf': 'font/otf' };
// the renderer page: JASSUB draws the caption over the still, on a message
const LC_PAGE = `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="dark"><style>
:root{color-scheme:dark}html,body{margin:0;height:100%;background:transparent;overflow:hidden}
#bg,#c{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}#bg{display:none}#c{transition:opacity .18s linear}
</style><img id="bg" alt=""><canvas id="c"></canvas><script type="module">
let J = null, jas = null; const got = {};
let play = null;
const say = (m) => parent.postMessage(Object.assign({ amhLive: 1 }, m), '*');
// 1.94.65: the caption's own motion, over and over (entrance, each word, exit)
// 1.94.66 (owner, Premiere: 'it blinks, blinks'): the loop hid the canvas for
// 0.85 s each round (before and after the caption) and the new round showed
// the old last frame for a moment. Now only the caption itself plays, its
// finished look stays for a moment, then a short fade and it starts again;
// the canvas is never hidden, and every time drawn is inside the caption.
function loop(now) {
  if (!play || !jas) return;
  const dur = Math.max(0.2, play.ce - play.cs);
  const round = dur + play.hold;
  const p = ((now - play.t0) / 1000) % round;
  const t = p < dur ? play.cs + p : play.ce - 0.02;
  const c = document.getElementById('c');
  // fade out at the very end of the hold; back in once the new round is drawn
  const o = p > round - 0.2 ? '0' : p > 0.06 ? '1' : c.style.opacity;
  if (c.style.opacity !== o) c.style.opacity = o;
  try { jas.manualRender({ mediaTime: t, width: play.w, height: play.h, expectedDisplayTime: now }, true); } catch (e) {}
  requestAnimationFrame(loop);
}
const abs = (u) => new URL(u, location.href).href;
addEventListener('message', async (e) => {
  const d = e.data;
  if (!d || !d.amhLive || e.source !== parent) return;
  if (d.type === 'still') { const bg = document.getElementById('bg'); if (d.src) { bg.src = d.src; bg.style.display = 'block'; } else bg.style.display = 'none'; return; }
  if (d.type === 'play') { if (jas) { const go = !play; play = { cs: d.cs, ce: d.ce, hold: d.hold || 0.9, w: d.width, h: d.height, t0: performance.now() }; if (go) requestAnimationFrame(loop); } return; }
  if (d.type === 'stop') { play = null; document.getElementById('c').style.opacity = ''; return; }
  if (d.type !== 'draw') return;
  play = null;
  document.getElementById('c').style.opacity = '';
  try {
    const t0 = performance.now();
    if (typeof OffscreenCanvas === 'undefined' || typeof WebAssembly === 'undefined') throw new Error('no OffscreenCanvas / WebAssembly here');
    if (!J) J = (await import('/v/jassub/dist/jassub.js')).default;
    const fonts = (d.fonts || []).filter((f) => !got[f]).map((f) => { got[f] = 1; return abs('/f/' + encodeURIComponent(f)); });
    if (!jas) {
      jas = new J({ canvas: document.getElementById('c'), subContent: d.script, fonts, defaultFont: 'Noto Sans Ethiopic', queryFonts: false,
        workerUrl: abs('/v/jassub/dist/worker/worker.js'), wasmUrl: abs('/v/jassub/dist/wasm/jassub-worker.wasm'),
        modernWasmUrl: abs('/v/jassub/dist/wasm/jassub-worker-modern.wasm') });
      await jas.ready;
    } else {
      if (fonts.length) await jas.renderer.addFonts(fonts);
      await jas.renderer.setTrack(d.script);
    }
    jas.manualRender({ mediaTime: d.time, width: d.width, height: d.height, expectedDisplayTime: performance.now() }, true);
    say({ type: 'drawn', id: d.id, ms: Math.round(performance.now() - t0) });
  } catch (err) { say({ type: 'error', id: d.id, message: String((err && err.message) || err) }); }
});
say({ type: 'ready' });
</script>`;
const LC_STILL = /^amh_lcframe_\d+\.jpg$/;
function lcServe(roots, req, res) {
  const url = String(req.url || '');
  const no = () => { res.writeHead(404, { 'Access-Control-Allow-Origin': '*' }); res.end(); };
  if (req.method === 'GET' && /^\/c\/live\.html(?:[?#]|$)/.test(url)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(LC_PAGE);
    return;
  }
  // the still of the footage: only our own temp files by name
  const st = /^\/s\/([^/?#]+)/.exec(url);
  if (st) {
    if (req.method !== 'GET' || !roots.s || !LC_STILL.test(st[1])) return no();
    fs.readFile(path.join(roots.s, st[1]), (err, data) => {
      if (err) return no();
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(data);
    });
    return;
  }
  const m = /^\/(v|f)\/([^?#]*)/.exec(url);
  if (req.method !== 'GET' || !m || !roots[m[1]]) return no();
  const root = path.resolve(roots[m[1]]);
  let full;
  try { full = path.resolve(root, decodeURIComponent(m[2])); } catch (e) { return no(); }
  if (full.indexOf(root + path.sep) !== 0) return no();                       // never outside its folder
  const type = LC_TYPES[path.extname(full).toLowerCase()];
  if (!type) return no();
  // 1.94.81: a font that is not one of ours: the editor's own Fonts folder
  // (only a plain file name there, nothing below it)
  let own = '';
  if (m[1] === 'f' && roots.u && path.dirname(full) === root) own = path.join(path.resolve(roots.u), path.basename(full));
  fs.readFile(full, (err, data) => {
    if (err && own) { fs.readFile(own, (err2, data2) => { if (err2) return no(); res.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }); res.end(data2); }); return; }
    if (err) return no();
    res.writeHead(200, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'max-age=3600' });
    res.end(data);
  });
}
function lcHttp() {
  if (LC.base) return Promise.resolve(LC.base);
  if (LC.httpP) return LC.httpP;
  LC.httpP = new Promise((resolve, reject) => {
    const vendor = lcVendor();
    if (!vendor) { reject(new Error('the caption renderer (app/vendor/jassub) is not in this install')); return; }
    const roots = { v: vendor, f: runtimePath('fonts'), s: os.tmpdir(), u: USER_FONTS_DIR };
    let srv;
    try { srv = nodeRequire('http').createServer((req, res) => lcServe(roots, req, res)); } catch (e) { reject(e); return; }
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      LC.http = srv;
      LC.base = 'http://127.0.0.1:' + srv.address().port + '/';
      resolve(LC.base);
    });
  }).catch((e) => { LC.httpP = null; throw e; });
  return LC.httpP;
}
function lcStage() {
  if (edCard()) return INSP.els.stage;
  const wrap = $('styleCustom');
  return wrap && wrap.querySelector ? wrap.querySelector('.sc-stage') : null;
}
function lcShown() {
  if (edCard()) return STYLE_OK && liveCanvasOn() && !LC.failed;
  return reviewOpen && STYLE_OK && STYLE !== 'plain' && STYLE_CUSTOM_OPEN && liveCanvasOn() && !LC.failed;
}
// the caption shown: the one the live caption last used, else the first
function lcCue() {
  if (edCard()) {
    const c = INSP.rec.cues[INSP.i];
    if (!c || INSP.typed == null || !INSP.typed.trim()) return c || null;
    return { start: c.start, end: c.end, text: INSP.typed };
  }
  const list = reviewCues || [];
  if (!list.length) return null;
  return list[Math.max(0, Math.min(list.length - 1, LC.i || 0))];
}
// 1.94.67: what the moving preview plays - the caption and the ones right after
// it, up to 3.5 s (at most 12). Watched inside Premiere (remote debugging,
// owner's project): the captions were ONE WORD each, 0.05-0.15 s long; a loop
// of one 0.05 s word was a blink every second (1.94.65 and .66). Now the words
// follow each other like in the video.
function lcWindow(cue) {
  const card = edCard(), list = (card ? INSP.rec.cues : reviewCues) || [];
  let k = card ? INSP.i : list.indexOf(cue);
  if (k < 0) return [cue];
  const win = [cue];
  const s0 = Number(cue.start);
  if (hasOwnLook(cue) && !(card && INSP.scope === 'all')) return win;                 // drawn in its own look, so alone
  if (card) {      // 1.95.146 the card shows its own caption; one that shares the screen with the next ones is shown with them
    const o = inspShown().o;
    if (wordsIn(cue) >= (o.words || 2) * (o.lines === 2 ? 2 : 1)) return win;
  }
  while (++k < list.length && win.length < 12 && !list[k].off && !hasOwnLook(list[k]) && Number(list[k].end) - s0 <= 3.5) win.push(list[k]);
  return win;
}
function lcTime(cue) { return Number(cue.start) + 0.7 * Math.max(0, Number(cue.end) - Number(cue.start)); }   // the look settled, not mid-entrance
// a still of the editor's footage behind the caption (one ffmpeg grab per caption, kept)
function lcFrame(cue) {
  const frame = LC.frame;
  if (!frame) return;
  const t = lcTime(cue);
  const m = previewMediaFor([[String(cue.text || ''), t, t]], edCard() ? (INSP.rec.media || []) : null);
  const still = (src) => { LC.still = src; lcPost({ type: 'still', src }); };
  if (!m || !FFMPEG) { still(''); return; }
  const src = Math.max(0, t + (Number(m.offset) || 0));
  const key = m.path + '|' + src.toFixed(1);
  // the page shows it, from our server (the panel's own policy keeps file:// images out of the frame)
  const show = (f) => { if (LC.frame === frame) still(LC.base + 's/' + path.basename(f)); };
  if (LC.frames[key]) { if (LC.frames[key] !== 'busy') show(LC.frames[key]); return; }
  LC.frames[key] = 'busy';
  const out = path.join(os.tmpdir(), 'amh_lcframe_' + Math.abs(key.split('').reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7)) + '.jpg');
  try {
    execFile(FFMPEG, ['-v', 'error', '-y', '-ss', src.toFixed(3), '-i', m.path, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', out],
      { timeout: 20000, windowsHide: true }, (err) => {
        if (err || !fs.existsSync(out)) { delete LC.frames[key]; return; }
        LC.frames[key] = out;
        show(out);
      });
  } catch (e) { delete LC.frames[key]; }
}
async function lcEnsureCanvas(stage, fr) {
  if (!LC.frame || LC.frame.parentNode !== stage) {
    const base = await lcHttp();
    stage.textContent = '';
    stage.classList.add('lc-stage');
    LC.frameP = null; LC.still = '';
    lcFrameReady().catch(() => {});
    LC.frame = document.createElement('iframe');
    LC.frame.className = 'lc-canvas';
    LC.frame.setAttribute('title', 'caption preview');
    LC.frame.setAttribute('tabindex', '-1');
    LC.frame.src = base + 'c/live.html';
    stage.appendChild(LC.frame);
  }
}
// 1.95.76: Customize's tabs stick right under the pinned preview, so its
// height is kept in --cc-pin-h on #review (the preview's size follows the
// panel and the video's shape)
(function pinTabsUnderPreview() {
  if (typeof document === 'undefined' || typeof ResizeObserver !== 'function') return;
  const pin = document.querySelector('.sc-stage-pin');
  const rv = document.getElementById('review');
  if (!pin || !rv || !rv.style || !rv.style.setProperty) return;
  const set = () => { try { rv.style.setProperty('--cc-pin-h', (pin.offsetHeight || 0) + 'px'); } catch (e) {} };
  try { new ResizeObserver(set).observe(pin); } catch (e) {}
  set();
})();
// messages from the renderer page (only from our own frame)
function lcOnMessage(e) {
  const d = e && e.data;
  if (!d || !d.amhLive || !LC.frame || e.source !== LC.frame.contentWindow) return;
  if (d.type === 'ready') { if (LC.ready) { LC.ready(); LC.ready = null; } if (LC.still) lcPost({ type: 'still', src: LC.still }); return; }
  const p = LC.pend.get(d.id);
  if (!p) return;
  LC.pend.delete(d.id);
  if (d.type === 'drawn') p.ok(d); else p.no(new Error(d.message || 'the renderer failed'));
}
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('message', lcOnMessage);
function lcPost(m) {
  const w = LC.frame && LC.frame.contentWindow;
  if (w && w.postMessage) w.postMessage(Object.assign({ amhLive: 1 }, m), '*');
}
// the renderer page loaded and ready (8 s, else the canvas is given up)
function lcFrameReady() {
  if (LC.frameP) return LC.frameP;
  LC.frameP = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('the caption renderer page did not start')), 8000);
    LC.ready = () => { clearTimeout(t); resolve(); };
  });
  return LC.frameP;
}
async function lcRender(script, fonts, fr, time) {
  await lcHttp();
  await lcFrameReady();
  const id = ++LC.rid;
  const want = (fonts || []).concat(['NotoSansEthiopic-Regular.ttf', 'NotoSansEthiopic-Bold.ttf']);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { if (LC.pend.has(id)) { LC.pend.delete(id); reject(new Error('the caption renderer did not answer')); } }, 10000);
    LC.pend.set(id, { ok: (d) => { clearTimeout(t); resolve(d); }, no: (err) => { clearTimeout(t); reject(err); } });
    lcPost({ type: 'draw', id, script, fonts: want, time, width: fr.width, height: fr.height });
  });
}
// draw now; while one draw runs the newest request waits (never a queue of old ones)
async function lcDraw(override) {
  if (!lcShown()) return false;
  LC.want = Object.assign({}, override || {});
  if (LC.busy) return true;
  LC.busy = true;
  try {
    while (LC.want) {
      const ov = LC.want;
      LC.want = null;
      const cue = lcCue();
      const stage = lcStage();
      if (!cue || !stage) break;
      const fr = previewFrame();
      const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      const win = lcWindow(cue);
      const last = win[win.length - 1];
      const shown = edShown(cue, ov);
      const r = await lcAsk({ cues: styleCues(win), style: shown.style, opts: shown.o, width: fr.width, height: fr.height,
        duration: Number(last.end) + 1, tag: needsTag() });
      if (!r || !r.ok) throw new Error((r && r.error) || 'no script');
      if (!lcShown()) break;
      await lcEnsureCanvas(stage, fr);
      edLay(stage, win.map((c) => c.text), shown.o, shown.style);
      lcFrame(cue);
      await lcRender(r.script, r.fonts, fr, lcTime(cue));
      // 1.94.65 (owner: 'it shows one word of the caption, hard to customize -
      // let us see the movement and how it passes'): the captions play in a
      // loop; 1.94.66: no empty gap; 1.94.67: this caption and the next ones
      // (lcWindow), the last one held 0.6 s
      if (!LC.want) lcPost({ type: 'play', cs: Number(cue.start), ce: Number(last.end), hold: 0.6, width: fr.width, height: fr.height });
      LC.lastMs = Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0);
      LC.draws++;
      if (INSP.rec && !DRAW.child) { lcProcess(DRAW); drawRest(); }      // ready before the first change
      LC.retried = false;
      stage.style.display = '';
    }
  } catch (e) {
    // 1.94.73: one failed drawing (a slow first load on a weak PC, the renderer
    // page reloaded) turned the live preview off until Premiere restarted -
    // seen in the owner's Premiere. Now a fresh renderer gets one more try.
    if (!LC.retried) {
      LC.retried = true;
      try { if (LC.frame && LC.frame.parentNode) LC.frame.parentNode.removeChild(LC.frame); } catch (e2) {}
      LC.frame = null; LC.frameP = null; LC.still = '';
      const again = Object.assign({}, override || {});
      Promise.resolve().then(() => lcDraw(again));     // after this run's finally (LC.busy is free then)
      return true;
    }
    LC.failed = String((e && e.message) || e);
    log('The live caption preview is not available here (' + LC.failed + ') \u2014 the look still shows in Premiere once it is placed.');
    const stage = lcStage();
    if (stage) stage.style.display = 'none';
  } finally {
    LC.busy = false;
  }
  return true;
}
// the review ends / the panel closes: nothing left running
function lcStop() {
  LC.want = null;
  if (LC.frame) { try { LC.frame.src = 'about:blank'; if (LC.frame.parentNode) LC.frame.parentNode.removeChild(LC.frame); } catch (e) {} }
  LC.frame = null; LC.frameP = null; LC.ready = null; LC.still = '';
  LC.pend.forEach((p) => p.no(new Error('closed'))); LC.pend.clear();
  if (LC.child) { try { LC.child.kill(); } catch (e) {} LC.child = null; }
  LC.buf = '';
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('beforeunload', () => { lcStop(); drawStop(); if (LC.http) { try { LC.http.close(); } catch (e) {} } });
}
// ── 📺 Live on the Program monitor (1.94.39 - removed 1.94.81) ───────────────
// It drew the chosen look as a temporary clip on the timeline (seconds of
// Premiere work a click; off by default since 1.94.73). The owner, 1.94.81:
// "the left part, what is the use" - the panel's own live preview shows the
// same at once, so the button is gone. What stays: taking away a preview clip
// and its files left by an older version (review open / close / place).
const LIVE_PREFIX = 'amhstyle_livepreview__';
const LIVE = { timer: 0, shown: false, key: '' };
function liveClear() {
  clearTimeout(LIVE.timer);
  const was = LIVE.shown;
  LIVE.shown = false;
  LIVE.key = '';
  if (IS_AE || IS_APP_MODE()) return Promise.resolve(null);
  void was;
  let p;
  try { p = Promise.resolve(hostCall('amh_liveClear', { prefix: LIVE_PREFIX })); } catch (e) { p = Promise.resolve(null); }
  // 1.94.41: and its files on disk (every redraw wrote one, ~150 KB; the owner's
  // first session left 33) - only once Premiere has let go of them
  return p.then((r) => { if (r && r.ok && !r.stillUsed && !r.binKept) liveDeleteFiles(); return r; }, () => null);
}
function liveDeleteFiles() {
  let n = 0;
  try {
    const dir = ensureCaptionsDir();
    fs.readdirSync(dir).forEach((f) => {
      if (f.indexOf(LIVE_PREFIX) !== 0 || !/\.mov$/i.test(f)) return;
      try { fs.unlinkSync(path.join(dir, f)); n++; } catch (e) {}   // still open in Premiere: the next clear tries again
    });
  } catch (e) {}
  return n;
}

// asked when the editor comes back to the panel (no polling while it is away)
function selCapSoon() {
  if (IS_AE || Date.now() - SELCAP_AT < 1500) return;
  SELCAP_AT = Date.now();
  checkSelectedCaption();
}
document.addEventListener('mousemove', selCapSoon, { passive: true });
window.addEventListener('focus', selCapSoon);
// 1.95.59 live Premiere: a caption selected on the timeline showed "✎ Fix
// text" only after a CLICK in the panel - a floating panel gets no mouse
// moves until it has focus, so the editor saw nothing happen. While styled
// captions are on the timeline the panel now looks every 2 s (one small call;
// not while hidden, busy, in the review or while Premiere is answering).
const SELCAP_POLL = { timer: 0, on: false };
function selCapPollStart() {
  if (IS_AE || SELCAP_POLL.on) return;
  SELCAP_POLL.on = true;
  selCapPollNext();
}
function selCapPollNext() {
  const h = setTimeout(selCapPollTick, 2000);
  if (h && typeof h.unref === 'function') h.unref();
  SELCAP_POLL.timer = h;
}
function selCapPollTick() {
  SELCAP_POLL.timer = 0;
  const hidden = typeof document !== 'undefined' && document.hidden;
  if (!hidden && !reviewOpen && !runInProgress && EVAL_INFLIGHT === 0 && !QFIX.busy && Date.now() - SELCAP_AT >= 1500) {
    SELCAP_AT = Date.now();
    checkSelectedCaption();
  }
  selCapPollNext();
}
function selCapPollMaybe() {
  try { if (!IS_AE && readHistory().some((h) => h && h.placed && (h.placed.mode === 'cut' || h.placed.mode === 'layer'))) selCapPollStart(); } catch (e) {}
}
if (typeof setTimeout === 'function') { const h0 = setTimeout(selCapPollMaybe, 3000); if (h0 && typeof h0.unref === 'function') h0.unref(); }

// ── Install the Amharic fonts on this computer (1.28.0) ──────────────────────
// runtime/amh_styles.py install-fonts: this user's font folder (no admin),
// so Premiere's own titles, CapCut and DaVinci get the same 12 fonts.
function installFonts() {
  return new Promise((resolve, reject) => {
    let out = '';
    let child;
    try {
      child = spawn(PYTHON, ['-E', '-s', runtimePath('amh_styles.py'), 'install-fonts', runtimePath('fonts')], { env: AMH_ENV, windowsHide: true });
    } catch (e) { reject(e); return; }
    child.stdout.on('data', (b) => { out += b.toString('utf8'); });
    child.stderr.on('data', () => {});
    child.on('error', reject);
    child.on('close', () => {
      let r = null;
      try { r = JSON.parse(out.trim().split('\n').pop()); } catch (e) {}
      if (r && r.ok) resolve(r); else reject(new Error((r && r.error) || 'the fonts could not be installed'));
    });
  });
}
// ── the Amharic dictionary for ✔ Check words (1.52) ─────────────────────────
// The language model's words used at least twice (~69,000), made ONCE into a
// small text file (Python reads the model in about half a second) and kept in
// the captions folder; until it exists the suggestions come without it.
var AMH_DICT = null;   // var: renderReview (1.94.59 spelling) may reach it before this line runs
var AMH_DICT_BUSY = false;
var AMH_DICT_TEXT = "";
// 1.94.59: v2 keeps every word (v1: used twice or more) - a word the model
// saw once is still a word, not a spelling mistake
function amhDictFile() { return path.join(USER_CAPTIONS_DIR, '.cache', 'amh_words_v2.txt'); }
function amhDict() {
  if (AMH_DICT) return AMH_DICT;
  const f = amhDictFile();
  try {
    if (fs.existsSync(f)) { AMH_DICT_TEXT = fs.readFileSync(f, 'utf8'); AMH_DICT = dictFromText(AMH_DICT_TEXT); return AMH_DICT; }
  } catch (e) {}
  if (!AMH_DICT_BUSY) makeAmhDict();
  return null;
}
function makeAmhDict() {
  let lm = '';
  try { lm = runtimePath('amh_lm.json.gz'); } catch (e) {}
  if (!lm || !fs.existsSync(lm) || typeof PYTHON === 'undefined' || !fs.existsSync(PYTHON)) return;
  const f = amhDictFile();
  const tmp = f + '.part';
  const code = 'import gzip,json,re,sys\n' +
    "d=json.load(gzip.open(sys.argv[1],'rt',encoding='utf-8'))['counts']\n" +
    "e=re.compile('^[\\u1200-\\u137F]+$')\n" +
    'w=sorted(((k,v) for k,v in d.items() if v>=1 and e.match(k)),key=lambda x:-x[1])\n' +
    "open(sys.argv[2],'w',encoding='utf-8').write('\\n'.join(k+'\\t'+str(v) for k,v in w))\n";
  AMH_DICT_BUSY = true;
  try {
    if (!fs.existsSync(path.dirname(f))) fs.mkdirSync(path.dirname(f), { recursive: true });
    const child = spawn(PYTHON, ['-E', '-s', '-c', code, lm, tmp], { env: AMH_ENV, windowsHide: true });
    child.on('error', () => { AMH_DICT_BUSY = false; });
    child.on('close', () => {
      AMH_DICT_BUSY = false;
      try { if (fs.existsSync(tmp)) fs.renameSync(tmp, f); } catch (e) {}
    });
  } catch (e) { AMH_DICT_BUSY = false; }
}
// ── 🔤 spelling hints (1.94.59, Studio S4; core.js spellCheck) ──────────────
// A word not in the word list (endings taken off) and one letter from a common
// word is underlined; it joins ✔ Check words with that word as the first
// suggestion. "Correct" there remembers it (settings.spellOk). The index is
// made once, in the background, from the same word list (~0.2 s).
// settings.spellHints = false turns it off.
var AMH_SPELL = null;
var AMH_SPELL_BUSY = false;
var SPELL_OK = null;
function spellOn() { try { return loadSettings().spellHints !== false; } catch (e) { return true; } }
function spellIdx() {
  if (AMH_SPELL || !spellOn()) return AMH_SPELL;
  if (AMH_SPELL_BUSY) return null;
  amhDict();
  if (!AMH_DICT_TEXT) return null;
  AMH_SPELL_BUSY = true;
  setTimeout(() => {
    try { AMH_SPELL = spellIndex(AMH_DICT_TEXT, 5); } catch (e) { AMH_SPELL = null; }
    AMH_SPELL_BUSY = false;
    if (AMH_SPELL && typeof reviewOpen !== 'undefined' && reviewOpen) { try { renderReview(); } catch (e) {} }
  }, 0);
  return null;
}
function spellOkMap() {
  if (SPELL_OK) return SPELL_OK;
  const o = {};
  const put = (w) => { w = String(w || '').trim(); if (w) { o[w] = 1; o[spellNorm(w)] = 1; } };
  try { (loadSettings().spellOk || []).forEach(put); } catch (e) {}
  try { const f = activeFixes(loadFixStore()); Object.keys(f).forEach((k) => put(f[k])); } catch (e) {}   // a fix is a right word
  SPELL_OK = o;
  return o;
}
function spellRemember(w) {
  w = String(w || '').trim();
  if (!w) return;
  try {
    const list = (loadSettings().spellOk || []).filter((x) => x !== w);
    list.push(w);
    saveSettings({ spellOk: list.slice(-5000) });
  } catch (e) {}
  SPELL_OK = null;
}
// Only the words the editor TYPED are judged ("underlined while typing"):
// the engine's own words are its to doubt (orange). Its right-but-rare words
// would otherwise collect red lines - the sample's first caption had three
// (አቀረበለት, ትወድ, አላሾፈም). Kept for the session, per caption.
function spellTyped(c, before, after) {
  if (!c) return;
  const had = {};
  String(before || '').split(/\s+/).forEach((w) => { had[w.replace(/[*~]/g, '')] = 1; });
  let t = c._typed;
  if (!t) { t = {}; Object.defineProperty(c, '_typed', { value: t, writable: true, configurable: true, enumerable: false }); }
  String(after || '').split(/\s+/).forEach((w) => {
    const x = w.replace(/[*~]/g, '');
    if (x && !had[x]) { t[x.replace(/^[^\u1200-\u135A]+|[^\u1200-\u135A]+$/g, '')] = 1; }
  });
}
// the words of a caption to underline: typed, not the orange ones (already marked)
function cueSpell(c) {
  const idx = spellIdx();
  if (!idx || !c || !c._typed) return [];
  const t = String(c.text || '');
  if (c._spellT === t && c._spellV === SPELL_VER) return c._spell;
  const doubt = (c.doubt || []).map((w) => String(w).trim());
  const out = spellWordsIn(t, idx, spellOkMap()).filter((w) => doubt.indexOf(w) < 0 && c._typed[w]);
  Object.defineProperty(c, '_spell', { value: out, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(c, '_spellT', { value: t, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(c, '_spellV', { value: SPELL_VER, writable: true, configurable: true, enumerable: false });
  return out;
}
var SPELL_VER = 0;
// the orange words and the underlined ones, in text order (for ✔ Check words)
function cueMarks(c) {
  const t = String(c.text || '');
  const d = doubtRanges(t, c.doubt).map((r) => Object.assign(r, { spell: false }));
  doubtRanges(t, cueSpell(c)).forEach((r) => { if (!d.some((x) => r.start < x.end && x.start < r.end)) d.push(Object.assign(r, { spell: true })); });
  return d.sort((a, b) => a.start - b.start);
}

// 1.94.11: Premiere's own captions use the editor's caption font — the panel
// cannot choose it. Without an Amharic font they show boxes. After the first
// plain captions on a computer without our fonts: one note, install in one
// tap, then which font to choose. "Not needed" hides it for good.
function amhFontDirs() {
  if (process.platform === 'win32') {
    return [path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts'), path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts')];
  }
  return [path.join(os.homedir(), 'Library', 'Fonts'), '/Library/Fonts'];
}
function amhFontsHere() {
  const names = ['NotoSansEthiopic-Regular.ttf', 'NotoSansEthiopic-Bold.ttf'];
  return amhFontDirs().some((d) => names.some((n) => { try { return fs.existsSync(path.join(d, n)); } catch (e) { return false; } }));
}
function showFontNote() {
  const box = $('fontNote');
  if (!box) return false;
  let done = false;
  try { done = !!loadSettings().fontNoteDone; } catch (e) {}
  if (done || amhFontsHere()) { box.style.display = 'none'; return false; }
  box.style.display = '';
  const b = $('fontNoteBtn'), x = $('fontNoteClose');
  if (b && !b.dataset.wired) {
    b.dataset.wired = '1';
    b.addEventListener('click', async () => {
      await installFontsClick(b);
      if (/✓/.test(b.textContent)) {
        saveSettings({ fontNoteDone: true });
        const t = $('fontNoteText');
        if (t) t.textContent = L('Fonts installed. Restart Premiere, then click a caption and choose Noto Sans Ethiopic in Essential Graphics.');
      }
    });
  }
  if (x && !x.dataset.wired) {
    x.dataset.wired = '1';
    x.addEventListener('click', () => { saveSettings({ fontNoteDone: true }); box.style.display = 'none'; });
  }
  return true;
}
async function installFontsClick(btn) {
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  btn.textContent = '⏳ ' + L('Installing the fonts…');
  try {
    const r = await installFonts();
    const n = (r.installed || []).length + (r.already || []).length;
    btn.textContent = '✓ ' + L('Fonts installed') + ' (' + n + ')';
    log(L('Amharic fonts installed on this PC') + ' (' + n + '): ' + r.dir + ' — ' +
      L('restart Premiere, CapCut or DaVinci to see them in their own font lists.'));
    if ((r.failed || []).length) log('Not installed: ' + r.failed.join('; '));
  } catch (e) {
    btn.disabled = false;
    btn.textContent = '⬇ ' + L('Install these fonts on this PC');
    log(L('The fonts could not be installed') + ': ' + (e && e.message ? e.message : e));
  }
}

// ── Customize + live preview (1.12) ──────────────────────────────────────────
// Per style: highlight colour, text colour, size, position (incl. TikTok-safe),
// words per line, box. Remembered per style. The preview is a few seconds of
// THIS video's first captions, drawn by the same code that places them.
const STYLE_COLORS = ['', '#FFC857', '#3DDC97', '#FF5A5F', '#4C9BFF', '#FF6FA8', '#FFB86B', '#FFFFFF'];
const TEXT_COLORS = ['', '#FFFFFF', '#000000', '#FFC857'];
const STYLE_SIZES = ['s', 'm', 'l', 'xl'];
const STYLE_POS = ['bottom', 'middle', 'top', 'safe'];
const STYLE_WORDS = [0, 1, 2, 3, 4, 5];
// The Amharic fonts in runtime/fonts (amh_styles.FONTS ids), all OFL.
// Entrance animations (amh_styles.ANIMS); Auto = the style's own.
const STYLE_ANIMS = [['auto', 'Auto'], ['none', 'None'], ['fade', 'Fade'], ['slide', '↑ Slide'], ['drop', '↓ Slide'],
  ['pop', 'Pop'], ['zoom', 'Zoom'], ['blur', 'Blur'],
  // 1.40 animation pack
  ['typewriter', '⌨ Typing'], ['wave', '〰 Wave'], ['slidecolor', '↑ Slide + colour'], ['shake', 'Shake'], ['glow', '✨ Glow'], ['blurzoom', 'Blur zoom'],
  // 1.73 motion pack
  ['bounce', '⤵ Bounce'], ['flicker', '💡 Flicker'], ['snap', '⚡ Snap'], ['rampup', '⇡ Ramp up'], ['fadeup', '☁ Fade up']];
const STYLE_FONTS = [['sans', 'Modern'], ['menbere', 'Rounded'], ['serif', 'Classic'], ['abyssinica', 'Traditional'],
  // 1.28.0
  ['yebse', 'Heavy'], ['washra', 'Strong'], ['agbalumo', 'Playful'], ['tint', 'Brush'], ['fantuwua', 'Handwritten'],
  ['jiret', 'Book'], ['hibur', 'Typewriter'], ['gothic', 'Ornate'],
  // 1.94.81: every other free Amharic font - more weights of the first three,
  // the rest of the Senamirmir family and Google Sans
  ['sanslight', 'Modern Light'], ['sansmedium', 'Modern Medium'], ['sanssemi', 'Modern Semi-bold'], ['sansblack', 'Modern Black'],
  ['sanscond', 'Narrow'], ['sanscondblack', 'Narrow Black'],
  ['seriflight', 'Classic Light'], ['serifmedium', 'Classic Medium'], ['serifblack', 'Classic Black'], ['serifcond', 'Classic Narrow'],
  ['menberethin', 'Rounded Thin'], ['menberelight', 'Rounded Light'], ['menberemedium', 'Rounded Medium'],
  ['washrasb', 'Semi-bold'], ['zelan', 'Zelan'], ['hiwua', 'Hiwua'], ['wookianos', 'Wookianos'], ['goffer', 'Ornate 2'],
  ['gsans', 'Google Sans']];
// 1.95.78 (owner: "too many fonts, none perfect and clean"): five clean
// families in the list (with the weights the Pro looks use); the others still
// work for a look or a project that already uses one (it shows while in use)
const CLEAN_FONTS = ['sans', 'sanslight', 'sansmedium', 'sansblack', 'menbere', 'menberemedium',
  'serif', 'serifmedium', 'serifblack', 'washra', 'abyssinica'];
// 1.94.81: the editor's own fonts - "＋ Add a font file" copies a .ttf / .otf
// into Documents / AmharicCaptions / Fonts (the Studio editor's folder too).
// A caption that uses one sends font "u:<file>" + ufonts (that folder);
// amh_styles.py reads the file itself (name, letter widths).
const USER_FONTS_DIR = path.join(USER_CAPTIONS_DIR, 'Fonts');
const USER_FONT_FILE = /^[^\\/:*?"<>|]+\.(ttf|otf|ttc)$/i;
function userFonts() {
  let names = [];
  try { names = fs.readdirSync(USER_FONTS_DIR).filter((x) => USER_FONT_FILE.test(x)).sort(); } catch (e) {}
  const fam = loadSettings().userFonts || {};
  return names.map((n) => ['u:' + n, '★ ' + (fam[n] || n.replace(/\.(ttf|otf|ttc)$/i, ''))]);
}
function isUserFont(id) {
  const n = String(id || '').slice(2);
  if (String(id || '').indexOf('u:') !== 0 || !USER_FONT_FILE.test(n)) return false;
  try { return fs.existsSync(path.join(USER_FONTS_DIR, n)); } catch (e) { return false; }
}
// 1.95.88 (owner, live in Premiere: "only the fonts"): the panel shows ONE tile
// per family - Modern, Rounded, Classic, Strong, Traditional. The weight is
// the look's own (Bold stays black in every family that has it); the weights
// still work for a look, a project or a saved style that uses one.
const FONT_FAMILIES = [
  ['sans', 'Modern', { '': 'sans', light: 'sanslight', medium: 'sansmedium', semi: 'sanssemi', black: 'sansblack' }],
  ['menbere', 'Rounded', { '': 'menbere', medium: 'menberemedium' }],
  ['serif', 'Classic', { '': 'serif', medium: 'serifmedium', black: 'serifblack' }],
  ['washra', 'Strong', { '': 'washra' }],
  ['abyssinica', 'Traditional', { '': 'abyssinica' }]];
function fontWeight(id) { const m = /(light|medium|semi|black)$/.exec(String(id || '')); return m ? m[1] : ''; }
function fontFamilyOf(id) { return FONT_FAMILIES.find((f) => Object.keys(f[2]).some((k) => f[2][k] === id)) || null; }
// the font a family tile gives: the look's own weight (else the one in use), the nearest the family has
function familyFont(fam, cur, style) {
  const w = fontWeight(TEMPLATE_FONTS[style || STYLE]) || fontWeight(cur);   // the look's weight first: it never drifts
  const order = { black: ['black', 'medium', ''], medium: ['medium', ''], semi: ['semi', 'medium', ''], light: ['light', ''], '': [''] }[w] || [''];
  for (const k of order) if (fam[2][k]) return fam[2][k];
  return fam[0];
}
function fontChoices(cur) {
  const at = (id) => (CLEAN_FONTS.indexOf(id) + 1) || 99;     // by family, a font in use last
  return STYLE_FONTS.filter(([id]) => CLEAN_FONTS.indexOf(id) >= 0 || id === cur)
    .sort((a, b) => at(a[0]) - at(b[0]))
    .map(([id, name]) => [id, L(name)]).concat(userFonts());
}
async function addFontFile(btn) {
  let file = '';
  try {
    const r = window.cep.fs.showOpenDialog(false, false, L('A font file (.ttf / .otf)'), '', ['ttf', 'otf', 'ttc']);
    file = (r && r.data && r.data[0]) || '';
  } catch (e) {}
  if (!file) return;
  const r = await lcAsk({ op: 'fontinfo', path: file }, 20000);
  if (!r || !r.ok) {
    const why = r && r.why;
    toast(why === 'noamharic' ? L('That font has no Amharic letters.') : why === 'ours' ? L('That font is already in the list.')
      : why === 'notfont' ? L('That is not a font file.') : L('The font could not be added.'), 'error');
    return;
  }
  const name = path.basename(file);
  if (!USER_FONT_FILE.test(name)) { toast(L('The font could not be added.'), 'error'); return; }
  try {
    fs.mkdirSync(USER_FONTS_DIR, { recursive: true });
    const dest = path.join(USER_FONTS_DIR, name);
    if (path.resolve(dest) !== path.resolve(file)) fs.copyFileSync(file, dest);
  } catch (e) { toast(L('The font could not be added.'), 'error'); return; }
  const s = loadSettings();
  saveSettings({ userFonts: Object.assign({}, s.userFonts || {}, { [name]: r.family }) });
  toast('✓ ' + L('Font added') + ': ' + r.family, 'success');
  setStyleOpt('font', 'u:' + name);
  if (btn && btn.blur) btn.blur();
}
function addFontButton(row) {
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'sc-install sc-addfont';
  add.textContent = '＋ ' + L('Add a font file');
  add.title = L('Any Amharic font (.ttf / .otf) - it works with every style.');
  add.addEventListener('click', () => addFontFile(add));
  row.appendChild(add);
}
let STYLE_FRAME = null;          // { width, height } of the sequence / video
let PREVIEW_TIMER = null;
let PREVIEW_SEQ = 0;
// The footage behind the captions being reviewed (1.16.14): the style preview
// plays the editor's own video under the captions. Each item: a media file and
// the caption-time range it covers; source second = caption second + offset.
let PREVIEW_MEDIA = [];
function setPreviewMedia(list) {
  PREVIEW_MEDIA = (list || []).filter((m) => m && m.path)
    .map((m) => ({ path: m.path, offset: Number(m.offset) || 0, from: Number(m.from) || 0, to: Number(m.to) || 1e12 }));
}
function previewMediaFor(cues, media) {
  const t = cues.length ? Number(cues[0][1]) || 0 : 0;
  return (media || PREVIEW_MEDIA).find((m) => t >= m.from - 0.5 && t < m.to) || null;
}
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
// Size (1.32): a slider, 60-180 % (S/M/L/XL of older settings still work).
const SIZE_STEP = { s: 0.8, m: 1, l: 1.2, xl: 1.45 };
function cleanSize(v) {
  if (STYLE_SIZES.indexOf(v) >= 0) return v;
  const n = typeof v === 'number' ? v : NaN;
  return n >= 0.6 && n <= 1.8 ? Math.round(n * 20) / 20 : 'm';
}
function sizeNum(v) { return typeof v === 'number' ? v : (SIZE_STEP[v] || 1); }
// Height (1.32): where the caption's bottom edge sits, 0-1 of the frame from
// the top (dragged in the Studio player, or the ↕ slider). null = Position.
function cleanY(v) {
  const n = typeof v === 'number' ? v : NaN;
  return n >= 0.1 && n <= 0.97 ? Math.round(n * 1000) / 1000 : null;
}
// About where a Position puts the bottom edge (the ↕ slider's start)
function posBottom(pos) {
  const tall = FORMAT === 'v' || (STYLE_FRAME && STYLE_FRAME.height > STYLE_FRAME.width);
  return { bottom: tall ? 0.76 : 0.9, middle: 0.54, top: 0.16, safe: tall ? 0.7 : 0.84 }[pos] || 0.85;
}
function styleOpts(style, raw) {
  const all = raw ? null : (loadSettings().styleOpts || {});
  const o = raw || all[style || STYLE] || {};
  return {
    color: HEX_COLOR.test(o.color || '') ? o.color.toUpperCase() : '',
    text: HEX_COLOR.test(o.text || '') ? o.text.toUpperCase() : '',
    size: cleanSize(o.size),
    pos: STYLE_POS.indexOf(o.pos) >= 0 ? o.pos : 'bottom',
    y: cleanY(o.y),
    words: STYLE_WORDS.indexOf(Number(o.words)) >= 0 ? Number(o.words) : 0,
    box: !!o.box,
    font: STYLE_FONTS.some((f) => f[0] === o.font) || isUserFont(o.font) ? o.font : (TEMPLATE_FONTS[style || STYLE] || 'sans'),
    anim: STYLE_ANIMS.some((a) => a[0] === o.anim) ? o.anim : 'auto',
    emph: o.emph === 'off' ? 'off' : 'auto',
    lines: Number(o.lines) === 2 ? 2 : 1,          // 1.50: two balanced lines per caption
    // 1.94.40 Outline & shadow, Box (null = the look's own)
    outline: optNum(o.outline, 0, 0.15),
    outline_col: HEX_COLOR.test(o.outline_col || '') ? o.outline_col.toUpperCase() : '',
    shadow: optNum(o.shadow, 0, 0.15),
    box_col: HEX_COLOR.test(o.box_col || '') ? o.box_col.toUpperCase() : '',
    box_a: optNum(o.box_a, 0.1, 1),
    box_r: optNum(o.box_r, 0, 0.6),
    ufonts: isUserFont(o.font) ? USER_FONTS_DIR : undefined,   // 1.94.81 the editor's own font
  };
}
function optNum(v, lo, hi) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return isNaN(n) ? null : Math.max(lo, Math.min(hi, n));
}
// 1.95.117 the Studio: a look is one ↶ step (studio_edit.js); 1.95.122 Premiere's Customize page keeps its own (edRemember)
function lookStep(key) { edRemember(); if (typeof window !== 'undefined' && typeof window.__amhLookStep === 'function') window.__amhLookStep(key); }
function setStyleOpt(key, value) {
  lookStep('opt:' + key);
  const s = loadSettings();
  const all = s.styleOpts || {};
  const o = styleOpts(STYLE);
  o[key] = value;
  if (key === 'pos') o.y = null;          // a Position button: its own height again
  all[STYLE] = o;
  saveSettings({ styleOpts: all });
  renderStyleCustom();
  schedulePreview();
}
function resetStyleOpts() {
  lookStep('');
  const s = loadSettings();
  const all = s.styleOpts || {};
  delete all[STYLE];
  saveSettings({ styleOpts: all });
  renderStyleCustom();
  schedulePreview();
}
// Dark check mark on a light colour, white on a dark one.
function inkFor(hex) {
  if (!HEX_COLOR.test(hex || '')) return '#ffffff';
  const n = parseInt(hex.slice(1), 16);
  const lum = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
  return lum > 150 ? '#111111' : '#ffffff';
}
function scRow(parent, label) {
  const row = document.createElement('div');
  row.className = 'sc-row';
  const l = document.createElement('span');
  l.className = 'sc-label';
  l.textContent = L(label);
  row.appendChild(l);
  parent.appendChild(row);
  return row;
}
// Round swatches (✓ on the chosen one), "Auto" = the style's own colour,
// and a rainbow swatch that opens the full colour picker (any brand colour).
function colorRow(parent, label, presets, current, key) {
  const row = scRow(parent, label);
  const box = document.createElement('span');
  box.className = 'sc-swatches';
  const add = (value, cls, title) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-sw' + (cls ? ' ' + cls : '');
    b.dataset.value = value;
    b.title = title;
    b.setAttribute('aria-label', title);
    if (value && cls !== 'custom') b.style.background = value;
    b.classList.toggle('active', value === current && (cls !== 'custom' || presets.indexOf(current) < 0));
    b.style.setProperty('--sw-ink', inkFor(value));
    box.appendChild(b);
    return b;
  };
  presets.forEach((c) => {
    const b = add(c, c ? '' : 'auto', c ? c : L('Style colour'));
    b.addEventListener('click', () => setStyleOpt(key, c));
  });
  const own = current && presets.indexOf(current) < 0 ? current : '';
  const custom = add(own || '#custom', 'custom', L('Any colour…'));
  if (own) { custom.style.background = own; custom.classList.add('picked'); custom.classList.add('active'); }
  const input = document.createElement('input');
  input.type = 'color';
  input.className = 'sc-color-input';
  input.value = own || current || '#FFC857';
  input.tabIndex = -1;
  input.addEventListener('change', () => setStyleOpt(key, String(input.value).toUpperCase()));
  custom.addEventListener('click', () => { try { input.click(); } catch (e) {} });
  box.appendChild(input);
  row.appendChild(box);
}
function segRow(parent, label, items, current, key, pills) {
  const row = scRow(parent, label);
  const box = document.createElement('span');
  box.className = pills ? 'sc-seg pills' : 'sc-seg';
  items.forEach(([value, text]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-opt';
    b.textContent = text;
    b.dataset.value = String(value);
    b.classList.toggle('active', value === current);
    b.setAttribute('aria-pressed', value === current ? 'true' : 'false');
    b.addEventListener('click', () => setStyleOpt(key, value));
    box.appendChild(b);
  });
  row.appendChild(box);
  return row;
}
// A slider (1.32): `live` while it moves (the Studio shows it in the video at
// once), `done` when let go (saved, and the captions are drawn again).
function rangeRow(parent, label, min, max, step, value, fmt, live, done, cls) {
  const row = /(^|\s)sc-row(\s|$)/.test(parent.className || '') ? parent : scRow(parent, label);
  const box = document.createElement('span');
  box.className = 'sc-range' + (cls ? ' ' + cls : '');
  if (row === parent) {
    const l = document.createElement('span');
    l.className = 'sc-rlab';
    l.textContent = label;
    box.appendChild(l);
  }
  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min); input.max = String(max); input.step = String(step);
  input.value = String(value);
  input.setAttribute('aria-label', L(label));
  const out = document.createElement('span');
  out.className = 'sc-rval';
  out.textContent = fmt(value);
  input.addEventListener('input', () => { const v = Number(input.value); out.textContent = fmt(v); if (live) live(v); });
  input.addEventListener('change', () => done(Number(input.value)));
  box.appendChild(input);
  box.appendChild(out);
  row.appendChild(box);
  return row;
}
function switchRow(parent, label, on, key) {
  const row = scRow(parent, label);
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'sc-switch';
  b.dataset.value = on ? 'true' : 'false';
  b.setAttribute('role', 'switch');
  b.setAttribute('aria-checked', on ? 'true' : 'false');
  b.classList.toggle('on', on);
  b.addEventListener('click', () => setStyleOpt(key, !on));
  row.appendChild(b);
  row.className += ' sc-inline';
}
// 1.94.2 (owner: "an extension for Premiere, not editing software — remove
// the caption customization"): in Premiere and After Effects the look is
// chosen with one tap on a style, no Customize box. The Studio keeps it.
let PANEL_CUSTOMIZE = null;      // tests: true = the Customize box in the panel too
function customizeHere() { return PANEL_CUSTOMIZE !== null ? !!PANEL_CUSTOMIZE : IS_APP_MODE(); }
// 1.94.2 (owner: "add the customization back, a professional design, not
// much space"): the panel's Customize is one compact block — a short line
// each for Size, Position, Colour, Text, Font and Animation, closed until ⚙.
// No preview picture, no tabs, nothing to save: the look shows on the
// timeline after Place. The same settings as the Studio's big box.
const ANIM_COMMON = ['auto', 'none', 'fade', 'pop', 'slide', 'typewriter'];   // 1.94.38
// 1.95.81 (owner: "few, perfect" - the same as the looks and fonts): six clean
// entrances are offered; the others (wave, shake, flicker, glow, ...) still
// work for a look or project that uses one, and show while in use
const CLEAN_ANIMS = ['auto', 'none', 'fade', 'pop', 'slide', 'fadeup'];
// 1.94.85 the Customize tabs: id, name, icon (24 x 24, drawn with the text colour)
const CC_TABS = [
  ['text', 'Text', '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>'],
  ['outline', 'Outline', '<path d="M6 19 11 5h2l5 14M8.2 13h7.6"/><circle cx="12" cy="12" r="10" stroke-dasharray="2.5 2.5"/>'],
  ['box', 'Box', '<rect x="3" y="7" width="18" height="10" rx="3"/><path d="M8 12h8"/>'],
  ['place', 'Words', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 15h10M9 18h6"/>'],
  ['motion', 'Motion', '<path d="M4 12h9M4 7h5M4 17h5"/><path d="m15 7 5 5-5 5"/>'],
];
let STYLE_SECTION = 'text';          // 1.94.39: the open Customize section
const OUTLINE_COLORS = ['', '#000000', '#FFFFFF', '#1A1A2E'];          // 1.94.40 ('' = the look's own)
const BOX_COLORS = ['', '#000000', '#FFFFFF', '#FFC857', '#FF6FA8', '#4C9BFF'];
const SIZE_PICK = [['s', 'S', 0.8], ['m', 'M', 1], ['l', 'L', 1.25], ['xl', 'XL', 1.5]];
const AUTO_KEYS = ['outline', 'shadow', 'box_a', 'box_r'];      // 1.94.73: sliders with the look's own value (↺)
// 1.94.54 the Customize page: the caption list steps aside, the look gets the
// whole panel; ‹ › shows the look on another caption; ← Captions goes back
function customPage(open) {
  const rv = $('review');
  if (!rv) return;
  const was = rv.classList.contains('customizing');
  rv.classList.toggle('customizing', !!open);
  rv.classList.toggle('ed', !!open);
  if (open && !was) ED.undo = [];                     // ↶ goes back to how the page was opened
  if (!open) {
    if (was) premiereNow();                            // 1.94.73: Premiere follows once, now
    if (was) {                                         // back at the caption that was being looked at
      const row = $('reviewList') && $('reviewList').children[LC.i || 0];
      if (row && typeof row.scrollIntoView === 'function') { try { row.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
    }
    return;
  }
  const back = $('customBack');
  if (back) {
    // 1.95.74: every time, not once: after a language switch they stayed in the old one
    back.textContent = '← ' + L('Captions');
    const title = $('customBar').querySelector ? $('customBar').querySelector('.custom-title') : null;
    if (title) title.textContent = L('Customize');
    edBarButtons($('edGrid'), $('edUndo'));
    $('customPrev').setAttribute('aria-label', L('Previous caption'));
    $('customNext').setAttribute('aria-label', L('Next caption'));
  }
  if (back && !back.dataset.wired) {
    back.dataset.wired = '1';
    back.addEventListener('click', () => { STYLE_CUSTOM_OPEN = false; renderStyleCustom(); });
    if ($('edGrid')) $('edGrid').addEventListener('click', () => { const m = $('styleMore'); if (m) m.click(); edSync(); });
    if ($('edUndo')) $('edUndo').addEventListener('click', edUndo);
    const step = (d) => {
      const n = (reviewCues || []).length;
      if (!n) return;
      LC.i = Math.max(0, Math.min(n - 1, (LC.i || 0) + d));
      customBarSync();
      renderStyleCustom();                 // its text, and its own look if it has one
    };
    $('customPrev').addEventListener('click', () => step(-1));
    $('customNext').addEventListener('click', () => step(1));
  }
  customBarSync();
  // 1.95.84: the chosen look in view when the page opens (it was cut at the edge)
  if (!was) {
    const chips = $('styleChips');
    const on = chips && chips.querySelector ? chips.querySelector('.style-chip.active') : null;
    if (on && chips.scrollTo) {
      const x = on.offsetLeft - (chips.clientWidth - on.offsetWidth) / 2;
      try { chips.scrollTo({ left: Math.max(0, x) }); } catch (e) {}
    }
  }
}
function customBarSync() {
  const n = (reviewCues || []).length;
  const i = Math.max(0, Math.min(n - 1, LC.i || 0));
  const at = $('customAt');
  if (at) at.textContent = n ? (i + 1) + ' / ' + n : '';
  const cue = (reviewCues || [])[i];
  if (at) at.title = cue ? String(cue.text || '').slice(0, 80) : '';
  if ($('customPrev')) $('customPrev').disabled = i <= 0;
  if ($('customNext')) $('customNext').disabled = i >= n - 1;
}
// ── 1.95.122 The one caption editor ───────────────────────────────────────
// The owner picked it from four designs: ONE page for how a caption looks, the
// same before Place (Customize) and for a caption selected on the timeline.
// The caption is shown close up (about three times bigger than the whole
// frame in a small panel), with the looks, the text, size, position and the
// two colours right there; everything else is under "More choices".
//   place - #review.customizing: the whole job (STYLE + styleOpts)
//   card  - #selCapBar.insp: one caption on the timeline, or all of them
// Both give the same small object to the same controls:
//   { card, style, o, set(key, value), live(changes) }
const ED = { undo: [], quiet: false, more: false, drag: null };
const ED_TEXT = ['', '#FFFFFF', '#000000', '#FFC857', '#3DDC97', '#4C9BFF'];
const ED_HL = ['', '#FFC857', '#3DDC97', '#FF5A5F', '#4C9BFF', '#FF6FA8'];
function hasOwnLook(cue) { return !!(cue && cue.look && typeof cue.look === 'object' && Object.keys(cue.look).length); }
function edCard() {
  if (reviewOpen || !INSP.rec || !INSP.els || !INSP.els.stage) return false;
  const bar = $('selCapBar');
  return !!bar && bar.style.display !== 'none';
}
function edPlace() { return { card: false, style: STYLE, o: styleOpts(STYLE), set: setStyleOpt, live: (ov) => lcDraw(ov) }; }
function edNow() {
  if (!edCard()) return edPlace();
  const now = inspShown();
  return { card: true, style: now.style, o: now.o, set: inspSet, live: (ov) => lcDraw(ov) };
}
// what the preview draws: exactly what the timeline shows for this caption,
// its own look included (before, Customize showed every caption in the common one)
function edShown(cue, ov) {
  if (edCard()) { const now = inspShown(); return { style: now.style, o: Object.assign({}, now.o, ov || {}) }; }
  const opts = Object.assign(styleOpts(STYLE), ov || {});
  if (!hasOwnLook(cue)) return { style: STYLE, o: opts };
  const rec = { placed: { style: STYLE, opts } };
  return { style: lookStyle(rec, cue.look), o: ownOpts(rec, cue.look) };
}
// ↶ on the Customize page: every change asks lookStep first, so each is a step
function edRemember() {
  if (ED.quiet || IS_APP_MODE() || !STYLE_CUSTOM_OPEN) return;
  try { ED.undo.push({ style: STYLE, all: JSON.stringify(loadSettings().styleOpts || {}) }); if (ED.undo.length > 60) ED.undo.shift(); } catch (e) {}
}
function edUndo() {
  const b = ED.undo.pop();
  if (!b) return false;
  STYLE = b.style;
  saveSettings({ style: b.style, styleOpts: JSON.parse(b.all) });
  renderStyleStrip();
  schedulePreview();
  return true;
}
// where the caption's bottom edge sits (0-1 of the frame from the top)
// - the same numbers as amh_styles.py, where the word-by-word looks (k…) sit a little higher
const edKin = (style) => /^k/.test(style || '') && PRO_LOOKS.indexOf(style) >= 0;
function edY(o, style, fr) {
  if (typeof o.y === 'number') return o.y;
  const f = fr || previewFrame(), tall = Number(f.height) > Number(f.width), k = edKin(style);
  return { bottom: tall ? (k ? 0.74 : 0.76) : (k ? 0.89 : 0.9), middle: 0.54, top: 0.16, safe: tall ? 0.7 : 0.84 }[o.pos] || 0.85;
}
// The close-up: the whole frame is drawn as wide as the panel (a wide video
// wider still, as long as the caption fits) and moved so the caption is in the
// middle. `keep` = while dragging: the picture follows only at the edges.
function edLay(stage, texts, o, style, keep) {
  if (!stage || !LC.frame || LC.frame.parentNode !== stage) return;
  const sw = stage.clientWidth || 0, h = stage.clientHeight || 0;
  if (!sw || !h) return;
  const fr = previewFrame(), ratio = fr.height / fr.width, size = sizeNum(o.size);
  const longest = Math.max(1, ...(texts || []).map((t) => String(t || '').replace(/[*~]/g, '').trim().length));
  let w = ratio > 1 ? sw : sw * Math.max(1, Math.min(1.9, 38 / (longest * size)));
  w = Math.max(Math.min(w, h / 0.2 / ratio), Math.min(sw, h / ratio));      // never closer than a fifth of the frame
  const fh = w * ratio, cy = (edY(o, style, fr) - (edKin(style) ? 0.052 : 0.035) * size) * fh;
  let top = h / 2 - cy;
  if (keep && stage.__ed) { const edge = Math.min(30, h / 3); top = Math.max(edge - cy, Math.min(h - edge - cy, stage.__ed.top)); }
  top = Math.min(0, Math.max(h - fh, top));
  if (fh < h) top = (h - fh) / 2;
  const f = LC.frame.style;
  f.width = w + 'px'; f.height = fh + 'px'; f.left = (sw - w) / 2 + 'px'; f.top = top + 'px';
  stage.__ed = { texts, o, style, top, fh };
  // the small frame in the corner: where in the video the caption is
  let map = stage.__map;
  if (!map || map.parentNode !== stage) {
    map = stage.__map = document.createElement('span');
    map.className = 'ed-map';
    map.setAttribute('aria-hidden', 'true');
    map.appendChild(document.createElement('i'));
    stage.appendChild(map);
  }
  const mh = ratio > 1 ? (sw < 300 ? 30 : 44) : (sw < 300 ? 16 : 22);
  map.style.height = mh + 'px';
  map.style.width = Math.round(mh / ratio) + 'px';
  map.children[0].style.top = Math.max(0, edY(o, style, fr) * mh - 5) + 'px';
  map.style.display = fh > h + 4 ? '' : 'none';
}
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('resize', () => {
  const st = LC.frame && LC.frame.parentNode;
  if (st && st.__ed) edLay(st, st.__ed.texts, st.__ed.o, st.__ed.style);
});
// the caption is dragged up and down in the picture itself
function edDrag(stage) {
  if (!stage || !stage.dataset || stage.dataset.drag || !stage.addEventListener) return;
  stage.dataset.drag = '1';
  stage.title = L('Drag the caption up or down');
  const yAt = (e) => Math.max(0.1, Math.min(0.97, Math.round((ED.drag.y + (e.clientY - ED.drag.at) / ED.drag.fh) * 200) / 200));
  stage.addEventListener('pointerdown', (e) => {
    if (!stage.__ed || (e.button !== undefined && e.button !== 0)) return;
    const ed = edNow();
    ED.drag = { y: edY(ed.o, ed.style), at: e.clientY, fh: stage.__ed.fh, now: null, ed };
    try { stage.setPointerCapture(e.pointerId); } catch (x) {}
    stage.classList.add('dragging');
  });
  stage.addEventListener('pointermove', (e) => {
    if (!ED.drag) return;
    const y = yAt(e);
    if (y === ED.drag.now || (ED.drag.now === null && Math.abs(e.clientY - ED.drag.at) < 3)) return;
    ED.drag.now = y;
    edLay(stage, stage.__ed.texts, Object.assign({}, ED.drag.ed.o, { y }), ED.drag.ed.style, true);
    ED.drag.ed.live({ y });
  });
  const end = () => {
    const d = ED.drag;
    ED.drag = null;
    stage.classList.remove('dragging');
    if (d && d.now !== null) d.ed.set('y', d.now);
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
}
// the buttons both pages have in their top line
function edBarButtons(grid, undo) {
  if (grid) {
    grid.textContent = '▦ ' + PRO_LOOKS.length;
    grid.title = L('See all styles') + ' (' + PRO_LOOKS.length + ')';
    grid.setAttribute('aria-label', grid.title);
  }
  if (undo) {
    undo.textContent = '↶';
    undo.title = L('Undo the last change');
    undo.setAttribute('aria-label', undo.title);
  }
}
// the Customize page after any change: text, buttons
function edSync() {
  const g = $('edGrid'), u = $('edUndo');
  if (g) { g.classList.toggle('on', !!STYLE_MORE); g.setAttribute('aria-pressed', STYLE_MORE ? 'true' : 'false'); }
  if (u) u.disabled = !ED.undo.length;
  const host = $('edText');
  if (!host) return;
  let inp = host.children && host.children[0];
  if (!inp) {
    inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'sel-cap-input';
    inp.setAttribute('data-amh-type', '');
    inp.setAttribute('lang', 'am');
    host.appendChild(inp);
    // the same caption as in the list: typed here, it changes there
    inp.addEventListener('input', () => {
      const c = lcCue(), i = (reviewCues || []).indexOf(c);
      if (!c) return;
      ensureReviewRows();
      const row = $('reviewList') && $('reviewList').children[i];
      const ta = row && row.querySelector ? row.querySelector('textarea') : null;
      if (ta && ta.dispatchEvent && typeof Event === 'function') { ta.value = inp.value; ta.dispatchEvent(new Event('input', { bubbles: true })); }
      else c.text = inp.value;
      lcDraw();
    });
    inp.addEventListener('keydown', (e) => { if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); inp.blur(); } });
  }
  inp.setAttribute('aria-label', L('Caption text'));
  const cue = lcCue();
  if (typeof document === 'undefined' || document.activeElement !== inp) inp.value = cue ? String(cue.text || '') : '';
}
function edEl(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
// ↓ the settings, the same on both pages
function edControls(opts, ed) {
  const o = ed.o, el = edEl;
  // the control in use stays in use after its change is drawn (arrow keys on a slider)
  const act = typeof document !== 'undefined' ? document.activeElement : null;
  const inUse = act && act.dataset && act.dataset.k && opts.contains && opts.contains(act) ? act.dataset.k : '';
  opts.textContent = '';
  let host = opts;
  const line = (label) => { const r = el('div', 'cc-row'); r.appendChild(el('span', 'cc-label', L(label))); host.appendChild(r); return r; };
  const seg = (row, items, current, onPick) => {
    const box = el('span', 'cc-seg');
    items.forEach(([v, t]) => {
      const b = el('button', 'cc-opt' + (String(v) === String(current) ? ' active' : ''), t);
      b.type = 'button';
      b.dataset.value = v;
      b.setAttribute('aria-pressed', String(v) === String(current) ? 'true' : 'false');
      b.addEventListener('click', () => onPick(v));
      box.appendChild(b);
    });
    row.appendChild(box);
    return box;
  };
  const colours = (row, list, current, key, fallback) => {
    if (row.classList) row.classList.add('cc-has-dots');      // 1.95.84: a narrow panel puts the swatches under the name
    const box = el('span', 'cc-dots');
    list.forEach((c) => {
      const b = el('button', 'cc-dot' + (c === current ? ' active' : '') + (c ? '' : ' auto'));
      b.type = 'button';
      b.dataset.value = c;
      b.dataset.k = key + c;
      b.title = c || L('Style colour');
      b.setAttribute('aria-label', L(row.__label || '') + ': ' + b.title);
      b.setAttribute('aria-pressed', c === current ? 'true' : 'false');
      if (c) b.style.background = c;
      b.addEventListener('click', () => ed.set(key, c));
      box.appendChild(b);
    });
    const c = el('input', 'cc-pick' + (current && list.indexOf(current) < 0 ? ' active' : ''));
    c.type = 'color';
    c.title = L('Any colour');
    c.setAttribute('aria-label', L('Any colour'));
    c.value = HEX_COLOR.test(current || '') ? current : (fallback || '#FFFFFF');
    c.addEventListener('input', () => { const o2 = {}; o2[key] = String(c.value).toUpperCase(); ed.live(o2); });   // 1.94.42 while picking
    c.addEventListener('change', () => ed.set(key, String(c.value).toUpperCase()));
    box.appendChild(c);
    row.appendChild(box);
    return box;
  };
  const slider = (row, min, max, step, value, fmt, onDone, autoLabel, liveKey, toOpt) => {
    const conv = toOpt || ((x) => x / 100);
    const r = el('input', 'cc-range');
    r.type = 'range'; r.min = min; r.max = max; r.step = step; r.value = value;
    r.dataset.k = liveKey;
    r.setAttribute('aria-label', L(row.__label || ''));
    const v = el('span', 'cc-val', autoLabel ? L('Auto') : fmt(value));
    if (autoLabel) r.classList.add('cc-isauto');      // 1.94.85: a hollow handle = the style's own value
    r.addEventListener('input', () => {
      r.classList.remove('cc-isauto');
      v.textContent = fmt(Number(r.value));
      const o2 = {}; o2[liveKey] = conv(Number(r.value)); ed.live(o2);     // 1.94.42 while it moves
    });
    r.addEventListener('change', () => onDone(Number(r.value)));     // kept when the slider is let go
    row.appendChild(r);
    row.appendChild(v);
    // 1.94.73: back to the look's own value (only "Reset all" did that)
    if (!autoLabel && AUTO_KEYS.indexOf(liveKey) >= 0) {
      const a = el('button', 'cc-auto', '↺');
      a.type = 'button';
      a.dataset.auto = liveKey;
      a.title = L('Back to the style’s own');
      a.setAttribute('aria-label', L('Back to the style’s own'));
      a.addEventListener('click', () => ed.set(liveKey, null));
      row.appendChild(a);
    }
    return r;
  };
  const named = (label) => { const r = line(label); r.__label = label; return r; };
  const pctOf = (x) => Math.round(x * 100);
  // the five things almost every change is
  slider(named('Size'), 60, 180, 5, pctOf(sizeNum(o.size)), (x) => x + '%', (x) => ed.set('size', x / 100), false, 'size');
  // right = higher, like the caption in the picture; the number is the height from the bottom
  slider(named('Position'), 3, 90, 1, Math.round((1 - edY(o, ed.style)) * 100), (x) => x + '%', (x) => ed.set('y', (100 - x) / 100), false, 'y', (x) => (100 - x) / 100);
  colours(named('Text colour'), ED_TEXT, o.text, 'text');
  colours(named('Highlight colour'), ED_HL, o.color, 'color', '#FFC857');
  const more = el('button', 'ed-more' + (ED.more ? ' open' : ''));
  more.type = 'button';
  more.dataset.k = 'more';
  more.setAttribute('aria-expanded', ED.more ? 'true' : 'false');
  more.appendChild(el('span', 'ed-more-t', (ED.more ? '▾ ' : '▸ ') + L('More choices')));
  if (!ED.more) more.appendChild(el('span', 'ed-more-s', L('font, outline, box, words, motion')));
  more.addEventListener('click', () => { ED.more = !ED.more; edAgain(); if (ED.more) edScrollTo(opts); });
  opts.appendChild(more);
  if (ED.more) edMore();
  if (inUse) { const k = Array.from(opts.querySelectorAll ? opts.querySelectorAll('[data-k]') : []).find((n) => n.dataset.k === inUse); if (k) try { k.focus({ preventScroll: true }); } catch (e) {} }

  function edMore() {
    // 1.94.85: one row of tabs, one group on screen
    if (!CC_TABS.some((t) => t[0] === STYLE_SECTION)) STYLE_SECTION = 'text';
    const bar = el('div', 'cc-tabs');
    bar.setAttribute('role', 'tablist');
    CC_TABS.forEach(([id, label]) => {
      const on = STYLE_SECTION === id;
      const b = el('button', 'cc-sec' + (on ? ' open' : ''));
      b.type = 'button';
      b.dataset.sec = id;
      b.dataset.k = 'sec' + id;
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.appendChild(el('span', 'cc-tab-name', L(label)));
      b.addEventListener('click', () => { if (STYLE_SECTION !== id) { STYLE_SECTION = id; edAgain(); } });
      bar.appendChild(b);
    });
    opts.appendChild(bar);
    const section = (id) => STYLE_SECTION === id;
    if (section('text')) {
      // every font as a tile that shows ሰላም in its own letters (a name alone
      // does not show how an Amharic font looks)
      const fr = line('Font');
      fr.classList.add('cc-stack');
      const grid = el('div', 'cc-fonts');
      grid.setAttribute('role', 'listbox');
      const later = [];
      // 1.95.88: one tile per family (+ a font in use that is in none of them, + the editor's own)
      const curFam = fontFamilyOf(o.font);
      const tiles = FONT_FAMILIES.map((f) => [f === curFam ? o.font : familyFont(f, o.font, ed.style), L(f[1]), f]);
      if (!curFam && !isUserFont(o.font)) { const n = STYLE_FONTS.find((f) => f[0] === o.font); if (n) tiles.push([o.font, L(n[1]), null]); }
      userFonts().forEach(([v, t]) => tiles.push([v, t, null]));
      tiles.forEach(([v, t, fam]) => {
        const on = fam ? fam === curFam : v === o.font;
        v = on ? o.font : v;
        const b = el('button', 'cc-font' + (on ? ' active' : ''));
        b.type = 'button';
        b.dataset.value = v;
        b.dataset.k = 'font' + t;
        b.title = t;
        b.setAttribute('role', 'option');
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        const sample = el('span', 'cc-fsample', 'ሰላም');
        if (FONT_LOADED[v] !== undefined) fontSample(sample, v);
        else if (on) later.unshift([sample, v]);
        else later.push([sample, v]);
        b.appendChild(sample);
        b.appendChild(el('span', 'cc-fname', t));
        b.addEventListener('click', () => { if (!on) ed.set('font', v); });
        grid.appendChild(b);
      });
      fr.appendChild(grid);
      addFontButton(fr);
      // 1.94.85: 30 font files are ~19 MB - read one at a time between frames
      // (the chosen one first), never all at once while Premiere waits
      const step = () => {
        const it = later.shift();
        if (!it) return;
        fontSample(it[0], it[1]);
        setTimeout(step, 16);
      };
      if (later.length) setTimeout(step, 0);
      seg(line('Highlight'), [['auto', L('On')], ['off', L('Off')]], o.emph, (v) => ed.set('emph', v));
    }
    // 1.94.40 Outline & shadow, Box
    if (section('outline')) {
      // 1.95.81: up to 8 % - more is the thick black stroke the owner found cheap
      slider(named('Outline'), 0, 8, 1, o.outline === null ? 0 : pctOf(o.outline), (x) => x + '%', (x) => ed.set('outline', x / 100), o.outline === null, 'outline');
      colours(named('Colour'), OUTLINE_COLORS, o.outline_col, 'outline_col', '#000000');
      slider(named('Shadow'), 0, 15, 1, o.shadow === null ? 0 : pctOf(o.shadow), (x) => x + '%', (x) => ed.set('shadow', x / 100), o.shadow === null, 'shadow');
    }
    if (section('box')) {
      seg(line('Box'), [[true, L('On')], [false, L('Off')]], o.box, (v) => ed.set('box', v === true || v === 'true'));
      colours(named('Colour'), BOX_COLORS, o.box_col, 'box_col', '#000000');
      slider(named('Opacity'), 10, 100, 5, o.box_a === null ? 75 : pctOf(o.box_a), (x) => x + '%', (x) => ed.set('box_a', x / 100), o.box_a === null, 'box_a');
      if (isTemplate(ed.style)) {                     // the older styles draw a square box
        slider(named('Roundness'), 0, 60, 5, o.box_r === null ? 0 : pctOf(o.box_r), (x) => x + '%', (x) => ed.set('box_r', x / 100), o.box_r === null, 'box_r');
      }
    }
    if (section('place')) {
      seg(line('Position'), [['bottom', L('Bottom')], ['middle', L('Middle')], ['top', L('Top')], ['safe', 'TikTok']], typeof o.y === 'number' ? '' : o.pos,
        (v) => ed.set('pos', v));
      seg(line('Words per caption'), [[0, L('Auto')], [1, '1'], [2, '2'], [3, '3'], [4, '4'], [5, '5']], o.words, (v) => ed.set('words', Number(v)));
      seg(line('Lines'), [[1, '1'], [2, '2']], o.lines, (v) => ed.set('lines', Number(v)));
    }
    if (section('motion')) {
      // 1.94.85: every animation is a chip; 1.95.81: only the clean ones (one row)
      const r = line('Animation');
      r.classList.add('cc-stack');
      const box = el('div', 'cc-chips');
      box.dataset.group = 'common';
      STYLE_ANIMS.filter(([id]) => CLEAN_ANIMS.indexOf(id) >= 0 || id === o.anim).forEach(([v, t]) => {
        // 1.95.88 (live in Premiere): words only - "☁ Fade up" / "↑ Slide" had odd symbols the others did not
        const b = el('button', 'cc-opt' + (v === o.anim ? ' active' : ''), String(L(t)).replace(/^[^\p{L}\p{N}]+/u, '').trim() || L(t));
        b.type = 'button';
        b.dataset.value = v;
        b.dataset.k = 'anim' + v;
        b.addEventListener('click', () => ed.set('anim', v));
        box.appendChild(b);
      });
      r.appendChild(box);
    }
    // rare things last: back to the look's own, and keep it as My style
    const foot = el('div', 'cc-foot');
    const reset = el('button', 'cc-reset', '↺ ' + L('Reset'));
    reset.type = 'button';
    reset.id = ed.card ? 'inspReset' : 'edReset';
    reset.title = L('Back to the style’s own');
    reset.addEventListener('click', () => (ed.card ? inspResetLook() : resetStyleOpts()));
    foot.appendChild(reset);
    // 1.94.35: keep a look for the next video (it becomes a ★ tile at the start of the strip)
    const name = el('input', 'cc-name');
    name.type = 'text';
    name.id = 'myStyleName';
    name.maxLength = 24;
    name.placeholder = L('Name, e.g. My channel');
    const save = el('button', 'cc-save', '★ ' + L('Save as My style'));
    save.type = 'button';
    save.id = 'myStyleSave';
    const doSave = () => { if (saveMyStyle(name.value, ed.style, ed.o)) { name.value = ''; if (ed.card) inspChips(true); } else if (name.focus) name.focus(); };
    save.addEventListener('click', doSave);
    name.addEventListener('keydown', (e) => { if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); doSave(); } });
    foot.appendChild(name);
    foot.appendChild(save);
    opts.appendChild(foot);
  }
}
// the opened choices come up right under the picture
function edScrollTo(opts) {
  const box = opts.closest ? opts.closest('.ed-body, .style-strip') : null, m = opts.querySelector ? opts.querySelector('.ed-more') : null;
  const pin = box && box.querySelector ? box.querySelector('.sc-stage-pin') : null;
  if (!box || !m || !box.scrollTo) return;
  box.scrollTo({ top: box.scrollTop + m.getBoundingClientRect().top - box.getBoundingClientRect().top - (pin ? pin.offsetHeight : 0), behavior: 'smooth' });
}
function edAgain() { if (edCard()) inspRefresh(); else renderStyleCustom(); }
function renderCompactCustom(wrap, opts) {
  const styled = STYLE_OK && STYLE !== 'plain';
  const open = styled && STYLE_CUSTOM_OPEN;
  const tog = $('styleCustomToggle');
  if (tog) {
    tog.style.display = styled ? '' : 'none';
    tog.textContent = (open ? '▾ ' : '⚙ ') + L('Customize');     // 1.94.35: words, not a bare icon
    tog.title = L('Customize');
    tog.classList.toggle('open', open);
    if (!tog.dataset.wired) {
      tog.dataset.wired = '1';
      tog.addEventListener('click', () => { STYLE_CUSTOM_OPEN = !STYLE_CUSTOM_OPEN; renderStyleCustom(); });
    }
  }
  wrap.classList.add('sc-compact');
  customPage(open);                                   // 1.94.54: the whole panel while it is open
  // 1.94.39 (owner: "the space should feel comfortable"): no preview picture in
  // the panel - the caption shows live on Premiere's Program monitor.
  // 1.94.42: while Customize is OPEN, the live canvas (drawn in the panel at once)
  wrap.style.display = open ? '' : 'none';
  const tabs = $('styleTabs');
  if (tabs) tabs.style.display = 'none';
  const stage = wrap.querySelector ? wrap.querySelector('.sc-stage') : null;
  ['stylePreview', 'stylePreviewNote'].forEach((id) => { const e = $(id); if (e) e.style.display = 'none'; });
  const canvasNow = open && liveCanvasOn() && !LC.failed;
  if (stage) stage.style.display = canvasNow ? '' : 'none';     // its place is kept from the start: nothing jumps
  if (!open) { opts.textContent = ''; return; }
  if (canvasNow) lcDraw();
  if (stage) edDrag(stage);
  edControls(opts, edPlace());
  edSync();
}
function renderStyleCustom() {
  const wrap = $('styleCustom');
  const opts = $('styleOpts');
  if (!wrap || !opts) return;
  if (!customizeHere()) { renderCompactCustom(wrap, opts); return; }
  const styled = STYLE_OK && STYLE !== 'plain';
  const open = styled && STYLE_CUSTOM_OPEN;
  const tog = $('styleCustomToggle');
  if (tog) {
    tog.style.display = styled ? '' : 'none';
    tog.textContent = (open ? '▾ ' : '⚙ ') + L('Customize');
    tog.classList.toggle('open', open);
    if (!tog.dataset.wired) {
      tog.dataset.wired = '1';
      tog.addEventListener('click', () => {
        STYLE_CUSTOM_OPEN = !STYLE_CUSTOM_OPEN;
        renderStyleCustom();
        schedulePreview();
      });
    }
  }
  wrap.style.display = open ? '' : 'none';
  if (!open) return;
  const o = styleOpts(STYLE);
  opts.textContent = '';
  const fontRow = segRow(opts, 'Font', fontChoices(o.font), o.font, 'font', true);
  if (fontRow) {
    fontRow.className = (fontRow.className || '') + ' wrap';
    const inst = document.createElement('button');
    inst.type = 'button';
    inst.className = 'sc-install';
    inst.id = 'fontInstall';
    inst.textContent = '⬇ ' + L('Install these fonts on this PC');
    inst.title = L('So Premiere titles, CapCut and DaVinci can use the same Amharic fonts.');
    inst.addEventListener('click', () => installFontsClick(inst));
    fontRow.appendChild(inst);
    addFontButton(fontRow);
  }
  rangeRow(opts, 'Size', 60, 180, 5, Math.round(sizeNum(o.size) * 100), (v) => v + '%',
    (v) => { if (window.__amhCapLive) window.__amhCapLive({ size: v / 100 }); },
    (v) => setStyleOpt('size', v / 100));
  const posRow = segRow(opts, 'Position', [['bottom', L('Bottom')], ['middle', L('Middle')], ['top', L('Top')], ['safe', 'TikTok']],
    o.y === null ? o.pos : '', 'pos');
  if (posRow) {
    posRow.className = (posRow.className || '') + ' wrap';
    const y0 = o.y === null ? posBottom(o.pos) : o.y;
    rangeRow(posRow, '↕ ' + L('Exact height'), 10, 97, 1, Math.round(y0 * 100), (v) => (o.y === null && v === Math.round(y0 * 100) ? '' : v + '%'),
      (v) => { if (window.__amhCapLive) window.__amhCapLive({ y: v / 100, from: y0 }); },
      (v) => setStyleOpt('y', v / 100), 'sc-sub');
    if (document.documentElement.classList.contains('amh-studio')) {
      const dh = document.createElement('div');
      dh.className = 'sc-hint';
      dh.textContent = L('Or drag the caption up or down in the video.');
      posRow.appendChild(dh);
    }
  }
  colorRow(opts, 'Highlight colour', STYLE_COLORS, o.color, 'color');
  colorRow(opts, 'Text colour', TEXT_COLORS, o.text, 'text');
  segRow(opts, 'Pop words', [['auto', L('Numbers too')], ['off', L('My ★ only')]], o.emph, 'emph');
  const popHint = document.createElement('div');
  popHint.className = 'sc-hint';
  popHint.textContent = L('★ = click a word in a caption, then press the ★ next to it. Numbers and money can pop by themselves.');
  const popRow = opts.lastChild;            // the hint sits inside the Pop words row
  if (popRow) { popRow.className = (popRow.className || '') + ' wrap'; popRow.appendChild(popHint); }
  switchRow(opts, 'Box', o.box, 'box');
  segRow(opts, 'Animation', STYLE_ANIMS.filter(([id]) => CLEAN_ANIMS.indexOf(id) >= 0 || id === o.anim).map(([id, name]) => [id, L(name)]), o.anim, 'anim', true);
  segRow(opts, 'Lines', [[1, '1'], [2, '2']], o.lines, 'lines');
  segRow(opts, 'Words per caption', [[0, L('Auto')], [1, '1'], [2, '2'], [3, '3'], [4, '4'], [5, '5']], o.words, 'words');
  // 1.95.5: the Studio too - there each shipped font is already an @font-face
  // ('AC <id>', loaded by the browser only when a sample shows it)
  if (!document.documentElement.classList.contains('amh-studio')) fontSamples(opts.firstChild);
  else fontSamples(opts.firstChild, (id) => (FONT_FILES[id] ? 'AC ' + id : ''));
  const foot = document.createElement('div');
  foot.className = 'sc-foot';
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'sc-reset';
  reset.textContent = '↺ ' + L('Reset');
  reset.addEventListener('click', resetStyleOpts);
  foot.appendChild(reset);
  const name = document.createElement('input');
  name.type = 'text';
  name.className = 'sc-name';
  name.id = 'myStyleName';
  name.maxLength = 24;
  name.placeholder = L('Name, e.g. My channel');
  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'sc-save';
  save.id = 'myStyleSave';
  save.textContent = '★ ' + L('Save as My style');
  const doSave = () => { if (saveMyStyle(name.value)) name.value = ''; else if (name.focus) name.focus(); };
  save.addEventListener('click', doSave);
  name.addEventListener('keydown', (e) => { if (e && e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); doSave(); } });
  foot.appendChild(name);
  foot.appendChild(save);
  opts.appendChild(foot);
  styleTabs(opts);
}
// ── 1.58: Customize in four tabs (owner: one long list was hard to use) ──────
// The rows stay in one list (same order as before); each belongs to a tab and
// only the open tab's rows show. Font · Colour · Place & lines · Motion — the
// order the caption apps use (captions.ai, CapCut, Descript). The Studio keeps
// its own one-column layout.
const STYLE_TABS = [['font', 'Font'], ['color', 'Colour'], ['place', 'Place & lines'], ['motion', 'Motion']];
const STYLE_ROW_TAB = ['font', 'font', 'place', 'color', 'color', 'color', 'color', 'motion', 'place', 'place'];
let STYLE_TAB = 'font';
const TAB_ICONS = {
  font: '<path d="M4 20 10 4h1l6 16M6.5 14h8"/><path d="M17 20v-6a2.5 2.5 0 0 1 5 0v6M17 17h5"/>',
  color: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
  place: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 15h10M9 18h6"/>',
  motion: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
};
function styleTabs(opts) {
  const bar = $('styleTabs');
  const tabbed = !!bar && !document.documentElement.classList.contains('amh-studio');
  if (bar) bar.style.display = tabbed ? '' : 'none';
  if (opts.classList) opts.classList.toggle('tabbed', tabbed);
  if (!tabbed) return;
  bar.textContent = '';
  STYLE_TABS.forEach(([id, label]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sc-tab' + (id === STYLE_TAB ? ' active' : '');
    b.dataset.tab = id;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', id === STYLE_TAB ? 'true' : 'false');
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + TAB_ICONS[id] + '</svg>';
    const t = document.createElement('span');
    t.textContent = L(label);
    b.appendChild(t);
    b.addEventListener('click', () => { STYLE_TAB = id; styleTabs(opts); });
    bar.appendChild(b);
  });
  Array.from(opts.children).forEach((row, i) => {
    const tab = STYLE_ROW_TAB[i];
    if (tab) row.style.display = tab === STYLE_TAB ? '' : 'none';
  });
}
// Each font button says ሰላም in its own letters (W3C elreq: Ethiopic letter
// heights differ a lot between fonts, so a name alone does not show it).
// The shipped font files, read from the runtime (also in the Studio); on any
// trouble the button keeps the panel's font.
const FONT_FILES = { sans: 'NotoSansEthiopic-Bold.ttf', menbere: 'Menbere-Bold.ttf', serif: 'NotoSerifEthiopic-Bold.ttf',
  abyssinica: 'AbyssinicaSIL-Regular.ttf', yebse: 'yebse.ttf', washra: 'washrab.ttf', agbalumo: 'Agbalumo-Regular.ttf',
  tint: 'tint.ttf', fantuwua: 'fantuwua.ttf', jiret: 'jiret.ttf', hibur: 'HiburMono-Regular.ttf', gothic: 'yigezubisratgothic.ttf',
  // 1.94.81
  sanslight: 'NotoSansEthiopic-Light.ttf', sansmedium: 'NotoSansEthiopic-Medium.ttf', sanssemi: 'NotoSansEthiopic-SemiBold.ttf', sansblack: 'NotoSansEthiopic-Black.ttf',
  sanscond: 'NotoSansEthiopic-CondensedBold.ttf', sanscondblack: 'NotoSansEthiopic-CondensedBlack.ttf',
  seriflight: 'NotoSerifEthiopic-Light.ttf', serifmedium: 'NotoSerifEthiopic-Medium.ttf', serifblack: 'NotoSerifEthiopic-Black.ttf',
  serifcond: 'NotoSerifEthiopic-CondensedBold.ttf', menberethin: 'Menbere-Thin.ttf', menberelight: 'Menbere-Light.ttf',
  menberemedium: 'Menbere-Medium.ttf', washrasb: 'washrasb.ttf', zelan: 'zelan.ttf', hiwua: 'hiwua.ttf',
  wookianos: 'wookianos.ttf', goffer: 'goffer.ttf', gsans: 'GoogleSans.ttf' };
// a shipped font's file, or the editor's own ("u:<file>" in the Fonts folder)
function fontPath(id) {
  if (FONT_FILES[id]) return runtimePath('fonts', FONT_FILES[id]);
  return isUserFont(id) ? path.join(USER_FONTS_DIR, String(id).slice(2)) : '';
}
const FONT_LOADED = {};
function fontFace(id) {
  if (FONT_LOADED[id] !== undefined) return FONT_LOADED[id];
  FONT_LOADED[id] = '';
  try {
    const file = fontPath(id);
    if (typeof FontFace !== 'function' || !document.fonts || !file) return '';
    const fam = 'amhpv-' + Object.keys(FONT_LOADED).length;
    const bin = atob(fileBase64(file));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const f = new FontFace(fam, bytes.buffer);
    f.load().then((x) => { document.fonts.add(x); }).catch(() => {});
    FONT_LOADED[id] = fam;
  } catch (e) {}
  return FONT_LOADED[id];
}
function fontSample(sample, id) {
  const fam = fontFace(id);
  if (fam) sample.style.fontFamily = '"' + fam + '", "AMH Ethiopic", sans-serif';
}
function fontSamples(row, famOf) {
  const box = row && row.children && row.children[1];
  if (!box || !box.children) return;
  if (box.classList) box.classList.add('sc-fonts');
  Array.from(box.children).forEach((b) => {
    if (!b.dataset || !fontPath(b.dataset.value)) return;
    const name = b.textContent;
    b.textContent = '';
    const sample = document.createElement('span');
    sample.className = 'sc-fsample';
    sample.textContent = 'ሰላም';
    const fam = famOf ? famOf(b.dataset.value) : fontFace(b.dataset.value);
    if (fam) sample.style.fontFamily = '"' + fam + '", "Noto Sans Ethiopic", sans-serif';
    const n = document.createElement('span');
    n.className = 'sc-fname';
    n.textContent = name;
    b.appendChild(sample);
    b.appendChild(n);
    b.title = name;
  });
  fontsFew(box);
}
// 1.95.10 (owner: "make the current state elite"): 29 font tiles made
// Customize 1,500 px tall. The 12 main fonts (and ★ your own) show; the other
// weights of the same fonts wait behind "＋ More fonts" - the font in use
// always shows.
const FONTS_MAIN = 12;
let FONT_MORE = false;
function fontsFew(box) {
  const main = STYLE_FONTS.slice(0, FONTS_MAIN).map((f) => f[0]);
  let extra = 0;
  Array.from(box.children).forEach((b) => {
    const v = b.dataset && b.dataset.value;
    if (!v || !b.classList || main.indexOf(v) >= 0 || v.indexOf('u:') === 0 || !STYLE_FONTS.some((f) => f[0] === v)) return;
    const on = b.classList.contains('active');
    b.classList.toggle('sc-fextra', !on);
    if (!on) extra++;
  });
  if (!extra || typeof box.appendChild !== 'function') return;
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'sc-fmore';
  const show = () => {
    if (box.classList) box.classList.toggle('sc-fall', FONT_MORE);
    more.textContent = FONT_MORE ? '− ' + L('Fewer fonts') : '＋ ' + L('More fonts') + ' (' + extra + ')';
  };
  more.addEventListener('click', () => { FONT_MORE = !FONT_MORE; show(); });
  box.appendChild(more);
  show();
}

// The preview picture as base64: the desktop app reads binary files through
// its own bridge (its readFileSync is text-only).
function fileBase64(p) {
  if (typeof fs.readBase64 === 'function') return fs.readBase64(p);
  return fs.readFileSync(p).toString('base64');
}
function previewFrame() {
  if (edCard()) { const f = INSP.rec.placed && INSP.rec.placed.frame; if (f && f.width && f.height) return f; }
  if (STYLE_FRAME && STYLE_FRAME.width && STYLE_FRAME.height) return STYLE_FRAME;
  return FORMAT === 'v' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
}
// Asked once per review (the sequence can change between reviews).
async function loadStyleFrame() {
  STYLE_FRAME = null;
  if (IS_APP_MODE() || !STYLE_OK) return;
  try {
    const fr = await evalScript('amharic_getFrame()');
    if (fr && fr.ok && fr.width > 0 && fr.height > 0) STYLE_FRAME = { width: fr.width, height: fr.height };
  } catch (e) {}
}
let PREVIEW_KEY = '';
// 1.94.73 (owner: "update Premiere when I am done"): while ⚙ Customize is open
// and its live preview works, a change is drawn in the panel only; Premiere
// (the caption on the timeline, or 📺) is drawn ONCE when Customize closes.
let PREMIERE_LATER = false;
function customizingLive() { return STYLE_CUSTOM_OPEN && !customizeHere() && liveCanvasOn() && !LC.failed; }
function premiereNow() {
  if (!PREMIERE_LATER) return;
  PREMIERE_LATER = false;
  if (TL.on) tlSchedule();
}
function schedulePreview() {
  if (customizingLive()) PREMIERE_LATER = true;
  else if (TL.on) tlSchedule();      // 1.93: the caption on the timeline follows
  if (PREVIEW_TIMER) clearTimeout(PREVIEW_TIMER);
  PREVIEW_TIMER = setTimeout(renderPreview, 300);
}
async function renderPreview() {
  PREVIEW_TIMER = null;
  const img = $('stylePreview');
  const note = $('stylePreviewNote');
  if (!img || !STYLE_OK || STYLE === 'plain' || !reviewOpen || reviewPlacing) return;
  // 1.94.39: the Studio only - Premiere shows the caption on its own Program monitor (live)
  if (!customizeHere() || !STYLE_CUSTOM_OPEN) return;
  const cues = styleCues(reviewCues);
  if (!cues.length) return;
  // 1.94.36: the preview shows the first seconds only - typing in a later
  // caption (or anything else that changes nothing there) draws nothing again
  const pm = previewMediaFor(cues);
  const key = JSON.stringify([STYLE, styleOpts(STYLE), cues.filter((c) => Number(c[1]) < 8), previewFrame(), !LICENSED,
    pm ? [pm.path, pm.offset] : null]);
  if (key === PREVIEW_KEY && img.style.display !== 'none') return;
  const seq = ++PREVIEW_SEQ;
  if (note) { note.textContent = L('Making the preview…'); note.style.display = ''; }
  const fr = previewFrame();
  try {
    const media = previewMediaFor(cues);
    const r = await renderStyled(Object.assign({ cues, style: STYLE, opts: styleOpts(STYLE), width: fr.width, height: fr.height,
      mode: 'preview', out: path.join(os.tmpdir(), 'amh_style_preview_' + Date.now()), tag: needsTag() },
      media ? { video: media.path, videoOffset: media.offset } : {}));
    if (seq !== PREVIEW_SEQ) return;              // a newer preview is on its way
    const b64 = fileBase64(r.out);
    try { fs.unlinkSync(r.out); } catch (e) {}
    img.src = 'data:image/' + (/\.gif$/i.test(r.out) ? 'gif' : 'webp') + ';base64,' + b64;
    img.style.display = '';
    PREVIEW_KEY = key;
    if (note) note.style.display = 'none';
  } catch (e) {
    if (seq !== PREVIEW_SEQ) return;
    if (note) { note.textContent = L('No preview — the captions are still placed in this style.'); note.style.display = ''; }
  }
}

async function placeReview() {
  if (!reviewOpen || !REVIEW || reviewPlacing || REVIEW_LIVE) return;
  if (!LICENSED && !reviewTrialCharged) {
    log('Placement blocked: the trial credit was not confirmed.');
    setStatus('err', 'trial credit required');
    return;
  }
  reviewCues = reviewCues.filter((c) => (c.text || '').trim().length > 0);
  if (reviewCues.length === 0) { notify('All captions are empty — nothing to place.', 'warn'); return; }

  reviewPlacing = true;
  const placeBtn = $('reviewPlace');
  const discardBtn = $('reviewDiscard');
  if (placeBtn) placeBtn.disabled = true;
  if (discardBtn) discardBtn.disabled = true;
  try {
    // Commit the edited cues only after we have a concrete placement target.
    lastCues = JSON.parse(JSON.stringify(reviewCues));
    const originalReviewSrt = REVIEW.outSrt;
    const dest = writeReviewSrt(ensureCaptionsDir());
    removeTempCaptionArtifact(originalReviewSrt);
    REVIEW.outSrt = dest;
    lastSrtPath = dest;
    if (STYLE !== 'plain' && STYLE_OK) {
      log('Placing your captions in the "' + STYLE_NAMES[STYLE] + '" style (' + reviewCues.length + ')…');
      try {
        await liveClear();              // 1.94.39: the live caption is not left under the real ones
        const st = await placeStyled(reviewCues, REVIEW.label || 'captions', REVIEW.startSeconds);
        if (!st.updated) {
          log('✓ Styled captions on track V' + st.track + (st.addedTrack ? ' (a new track)' : '') +
            (st.clips ? ' — ' + st.clips + ' clips, one per caption: select one in the timeline to edit it' : '') +
            (st.replaced ? ' — replaced the earlier styled captions' : '') + ': ' + st.file);
        }
        if (needsTag()) log('Free version: a small "Amharic Captions Pro" tag is in the corner — a license removes it.');
        // 1.95.77 (Premiere audit: after Place nothing said what comes next) the
        // pill names the next step: a caption clicked on the timeline opens its card
        setSuccess(IS_AE ? '✓ Styled captions on timeline' : '✓ Placed — click a caption on the timeline to edit');
        selCapPollStart();                                       // 1.95.59 ✎ shows when a caption is selected
        track('placed');
        saveHistory(dest);
        closeReview(true);
        setTimeout(() => { cleanOldCaptionFiles(); }, 1500);     // 1.94.74: the versions this Place replaced
        return;
      } catch (e) {
        log('The style could not be used (' + (e && e.message ? e.message : String(e)) + ') — placing plain captions instead.');
      }
    }
    log('Placing your edited captions (' + reviewCues.length + ')…');
    const placed = await finishImport(dest, REVIEW.label || 'captions', REVIEW.startSeconds);
    if (!placed) return; // keep the review and edits open for recovery
    // Premiere's caption item links to this file. Deleting it triggers a
    // "Locate file" prompt on every project open.
    log('Captions saved to ' + dest + '  (Premiere keeps a file link to this).');
    // 1.93: plain captions are Premiere's own captions — styled right on the timeline
    if (!IS_AE && !IS_APP_MODE()) {
      setSuccess('✓ ' + L('Captions on the timeline — click one and change its font, size and colour in Essential Graphics (Window → Essential Graphics).'));
      showFontNote();
    }
    track('placed');
    saveHistory(dest);
    closeReview(true);
  } catch (e) {
    log('ERROR: placement failed: ' + (e && e.message ? e.message : String(e)));
  } finally {
    reviewPlacing = false;
    if (placeBtn) {
      placeBtn.disabled = false;
      if (placeBtn.dataset.styleLabel !== undefined) {
        placeBtn.textContent = placeBtn.dataset.styleLabel;
        delete placeBtn.dataset.styleLabel;
      }
    }
    if (discardBtn) discardBtn.disabled = false;
  }
}

// ── Recent captions: reopen and edit what was placed (1.16.15) ───────────────
// After a successful placement a small companion file is saved next to the
// .srt in Documents/AmharicCaptions (captions, style + options, name, timeline
// position, footage). "🕘 Recent" lists the newest; one tap reopens it in the
// review, and placing again REPLACES the old captions (same name = the
// existing replace rules for plain captions and styled layers).
// Safety: a reopened review works on a fresh TEMPORARY copy - the .srt that
// Premiere links to is never the review file (Place / Discard clean up the
// review file). Deleting an entry removes only the companion file.
const HISTORY_MAX = 30;
const HISTORY_EXT = '.amh.json';
function saveHistory(srtPath) {
  try {
    if (!srtPath || !REVIEW) return;
    const rec = {
      v: 1, at: Date.now(), srt: srtPath, label: REVIEW.label || 'captions', title: REVIEW.title || '',
      startSeconds: Number(REVIEW.startSeconds) || 0, host: HOST_NAME,
      style: STYLE_OK ? STYLE : 'plain', opts: (STYLE_OK && STYLE !== 'plain') ? styleOpts(STYLE) : null,
      media: PREVIEW_MEDIA.slice(0, 50),
      cues: (lastCues || []).map((c) => Object.assign({ start: c.start, end: c.end, text: c.text }, Array.isArray(c.wt) && c.wt.length ? { wt: c.wt } : {},
        c.look && Object.keys(c.look).length ? { look: c.look } : {})),
      placed: (STYLED_LAST && STYLE_OK && STYLE === STYLED_LAST.style) ? STYLED_LAST : null,
    };
    fs.writeFileSync(srtPath + HISTORY_EXT, JSON.stringify(rec), { encoding: 'utf8', mode: 0o600 });
    const all = readHistory();
    all.slice(HISTORY_MAX).forEach((h) => { try { fs.unlinkSync(h.file); } catch (e) {} });
  } catch (e) {}
}
function readHistory() {
  const out = [];
  try {
    const dir = ensureCaptionsDir();
    fs.readdirSync(dir).filter((f) => f.endsWith(HISTORY_EXT)).forEach((f) => {
      try {
        const file = path.join(dir, f);
        const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (rec && rec.v === 1 && Array.isArray(rec.cues) && rec.cues.length) out.push(Object.assign(rec, { file }));
      } catch (e) {}
    });
  } catch (e) {}
  return out.sort((a, b) => (b.at || 0) - (a.at || 0));
}
function deleteHistory(file) {
  try { if (String(file).endsWith(HISTORY_EXT)) fs.unlinkSync(file); } catch (e) {}
}
async function reopenHistory(rec) {
  if (!rec || !Array.isArray(rec.cues) || !rec.cues.length) {
    toast(L('This project has no captions left to open.'), 'warn');                 // 1.94.51
    return false;
  }
  if (reviewOpen) closeReview();
  hideRecent();
  lastCues = rec.cues.map((c) => Object.assign({ start: Number(c.start) || 0, end: Number(c.end) || 0, text: String(c.text || '') },
    c.look && typeof c.look === 'object' && Object.keys(c.look).length ? { look: c.look } : {}));
  setPreviewMedia(rec.media || []);
  // 1.95.142 captions missing on the timeline: Place puts every one of them back
  STYLED_PREV = rec.placed && !rec.placed.part && !rec.cues.some((c) => c && (c.off || c.part)) ? rec.placed : null;
  if (rec.style) rec.style = lookId(rec.style);
  if (rec.style && LOOK_LIST.indexOf(rec.style) >= 0) {
    STYLE = rec.style;
    const s = { style: rec.style };
    if (rec.opts && rec.style !== 'plain') {
      const all = loadSettings().styleOpts || {};
      all[rec.style] = styleOpts(rec.style, rec.opts);
      s.styleOpts = all;
    }
    saveSettings(s);
  }
  // a TEMPORARY copy: the review file is cleaned up after Place / Discard
  const tmp = path.join(os.tmpdir(), 'amh_reopen_' + Date.now() + '.srt');
  try { fs.writeFileSync(tmp, displaySrtTextFromCues(lastCues), { encoding: 'utf8', mode: 0o600 }); } catch (e) {}
  log('Reopened "' + rec.label + '" (' + lastCues.length + ' captions). Edit, then press Place — it replaces the old ones.');
  try {
    await openReview(tmp, rec.label, rec.startSeconds, { projectId: rec.title || rec.label });
  } catch (e) {
    log('Reopen failed: ' + (e && e.message ? e.message : e));
    toast(L('This project could not be opened') + ': ' + (e && e.message ? e.message : e), 'error');   // 1.94.51
    return false;
  }
  return true;
}
function fmtWhen(ms) {
  const d = new Date(ms || 0);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
function hideRecent() {
  const box = $('recentBox');
  if (box) box.style.display = 'none';
}
function renderRecent() {
  const box = $('recentBox');
  const list = $('recentList');
  if (!box || !list) return;
  const items = readHistory().slice(0, HISTORY_MAX);
  list.textContent = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'recent-empty';
    empty.textContent = L('No captions placed yet.');
    list.appendChild(empty);
  }
  items.forEach((rec) => {
    const row = document.createElement('div');
    row.className = 'recent-row';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'recent-open';
    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = rec.title || rec.label;
    const meta = document.createElement('span');
    meta.className = 'recent-meta';
    meta.textContent = fmtWhen(rec.at) + ' · ' + styleLabel(rec.style || 'plain') + ' · ' + rec.cues.length;
    open.appendChild(name);
    open.appendChild(meta);
    open.addEventListener('click', () => { reopenHistory(rec); });
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'recent-del';
    del.title = L('Remove from this list');
    del.textContent = '✕';
    del.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); deleteHistory(rec.file); renderRecent(); });
    row.appendChild(open);
    row.appendChild(del);
    list.appendChild(row);
  });
}
function toggleRecent() {
  const box = $('recentBox');
  if (!box) return;
  const show = box.style.display === 'none' || !box.style.display;
  if (show) renderRecent();
  box.style.display = show ? 'block' : 'none';
}

function discardReview() {
  if (!reviewOpen || reviewPlacing) return;
  if (REVIEW_LIVE) {
    cancelRequested = true;
    try { if (activeChild) activeChild.kill(); } catch (e) {}
    try { if (warmChild && !warmChild.killed) warmChild.kill(); } catch (e) {}
  }
  log('Discarded — nothing was placed on the timeline.');
  if (TL.on && TL.dirty) {
    const cue = reviewCues[TL.i] ? Object.assign({}, reviewCues[TL.i]) : null;
    TL.cuesAtStop = (reviewCues || []).map((c) => Object.assign({}, c));
    tlStop();
    if (cue) tlRedraw(true, cue).then((ok) => { if (ok) log('The caption on the timeline is back to its look.'); });
  }
  tlStop();
  closeReview();
}

// Export the (edited) captions: <name>.srt + .vtt + .txt together (overwriting).
// 1.95.57 one click (Premiere job): the folder picker opened BEHIND Premiere
// and the panel looked stuck. Now the files go straight to the export folder
// (Documents/AmharicCaptions/Exports, or the one the editor chose once) and
// that folder opens with the file selected; "Change folder" in the message
// picks another one (remembered).
function exportDir() {
  let d = '';
  try { d = String(loadSettings().exportDir || ''); } catch (e) {}
  try { if (d && fs.existsSync(d) && fs.statSync(d).isDirectory()) return d; } catch (e) {}
  const def = path.join(USER_CAPTIONS_DIR, 'Exports');
  try { fs.mkdirSync(def, { recursive: true }); } catch (e) {}
  return def;
}
function revealFile(file) {
  if (typeof process === 'undefined' || (process.env && process.env.AMH_CAPTIONS_DIR) || IS_APP_MODE()) return false;   // tests / the Studio: no Explorer window
  try {
    if (process.platform === 'win32') execFile('explorer.exe', ['/select,', file], () => {});
    else if (process.platform === 'darwin') execFile('open', ['-R', file], () => {});
    else return false;
    return true;
  } catch (e) { return false; }
}
function pickExportDir() {
  try {
    if (window.cep && window.cep.fs && window.cep.fs.showOpenDialog) {
      const r = window.cep.fs.showOpenDialog(false, true, L('Choose a folder for your caption files'), exportDir());
      if (r && r.err === 0 && r.data && r.data.length) {
        saveSettings({ exportDir: r.data[0] });
        return r.data[0];
      }
    }
  } catch (e) {}
  return null;
}
function exportReviewFiles(toDir) {
  if (!reviewOpen || REVIEW_LIVE) return;
  const cues = (reviewCues && reviewCues.length ? reviewCues : lastCues)
    .filter((c) => (c.text || '').trim().length > 0);
  if (!cues.length) { notify('Nothing to export yet.', 'warn'); return; }
  const label = (REVIEW && (REVIEW.title || REVIEW.label)) || 'captions';
  const dir = (typeof toDir === 'string' && toDir) || exportDir();
  const base = safeFileName(label);
  const srt = path.join(dir, base + '.srt');
  const vtt = path.join(dir, base + '.vtt');
  const txt = path.join(dir, base + '.txt');
  try {
    fs.writeFileSync(srt, displaySrtTextFromCues(cues), { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(vtt, vttTextFromCues(cues), { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(txt, txtTextFromCues(cues), { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    log('Export failed: ' + (e && e.message ? e.message : String(e)));
    toast(L('The files could not be written to that folder — try another folder.'), 'error',
      { label: L('Change folder'), run: () => { const d = pickExportDir(); if (d) exportReviewFiles(d); } });
    return;
  }
  log('Exported ' + cues.length + ' captions to ' + dir +
    '  (' + base + '.srt / ' + base + '.vtt / ' + base + '.txt)');
  revealFile(srt);
  toast(L('Saved SRT, VTT and TXT ({n} captions) — the folder is open.').replace('{n}', cues.length), 'success',
    { label: L('Change folder'), run: () => { const d = pickExportDir(); if (d) exportReviewFiles(d); } });
}

// Sanitize a clip/label name into a safe cross-platform file stem.
function safeFileName(name) {
  const s = String(name || 'captions')
    .replace(/[\/\\:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return s || 'captions';
}

function initReview() {
  // Font is fixed for the review preview: uses the detected Amharic
  // font (or Abyssinica SIL). Premiere's timeline caption style cannot be
  // scripted, so no font/size pickers are exposed in the panel anymore.
  // 1.94.86: the captions are read in the panel's own Amharic face (Noto Sans
  // Ethiopic, shipped with the panel) - most PCs only have Ebrima / Nyala,
  // which drew the list wide and uneven. The detected font stays the fallback.
  const font = (AMH_FONT && AMH_FONT.font) || 'Abyssinica SIL';
  $('reviewList').style.setProperty('--review-font',
    '"AMH Ethiopic", "' + font + '"');

  $('reviewPlace').addEventListener('click', placeReview);
  $('reviewDiscard').addEventListener('click', discardReview);
  const expBtn = $('reviewExport');
  if (expBtn) expBtn.addEventListener('click', () => exportReviewFiles());
  $('reviewAdd').addEventListener('click', async () => {
    let t = NaN;
    if (cleanupAvailable() && !REVIEW_LIVE) {
      try { const r = await evalScript('amh_playerPos()', 1500); if (r && r.ok && r.t !== null) t = Number(r.t); } catch (e) {}
    }
    const j = isFinite(t) ? addReviewCueAt(t) : addReviewCue(-1);
    focusReviewCue(j, 0);
  });
  const undoEdit = $('revUndo');
  if (undoEdit) undoEdit.addEventListener('click', undoReview);
  const memBtn = $('revMemory');
  if (memBtn) memBtn.addEventListener('click', toggleMemoryPanel);
  const cliBtn = $('revClient');
  if (cliBtn) cliBtn.addEventListener('click', toggleClientPanel);
  const cleanBtn = $('revCleanup');
  if (cleanBtn) {
    if (cleanupAvailable() && !instantCutOn()) cleanBtn.addEventListener('click', () => toggleCleanupPanel('text'));
    else cleanBtn.style.display = 'none';                   // 1.93: in Premiere the ✂ on each caption cuts at once
  }
  const silenceBtn = $('revSilence');
  if (silenceBtn) {
    if (cleanupAvailable()) silenceBtn.addEventListener('click', () => toggleCleanupPanel('silence'));
    else silenceBtn.style.display = 'none';                 // Premiere only
  }
  const followBtn = $('revFollow');
  if (followBtn) {
    if (cleanupAvailable()) {
      followBtn.title = L('Mark the caption and the word under Premiere\u2019s playhead while it plays');
      followBtn.addEventListener('click', toggleFollow);
    } else followBtn.style.display = 'none';                // Premiere only
  }
  const zoomBtn = $('revZoom');
  if (zoomBtn) {
    if (cleanupAvailable()) zoomBtn.addEventListener('click', toggleZoomPanel);
    zoomBtn.style.display = 'none';                         // 1.95.90: hidden (see syncReviewSteps)
  }
  if (cleanupAvailable()) initRevMore();                    // 1.95.90 Premiere: one row + ⋯
  initReviewSteps();
  initSourceLine();



  // Keyboard shortcuts while the overlay is open:
  //   Cmd/Ctrl+Enter → place; Esc → discard.
  // A click anywhere else closes an open "⋯" menu; so does the panel resizing
  // (which also re-fits the caption boxes to the new width).
  document.addEventListener('click', (e) => {
    if (!reviewOpen) return;
    const el = e && e.target;
    // 1.55: where the click WAS — the clicked icon may already be gone (a
    // button re-draws its label while it opens its list), so the event's own
    // path is asked first; then the element itself
    const path = (e && e.composedPath && e.composedPath()) || [];
    const inside = (sel) => path.some((n) => n && n.matches && n.matches(sel)) || !!(el && el.closest && el.closest(sel));
    if (!inside('#memoryPanel, #revMemory')) closeMemoryPanel();
    if (!inside('#clientPanel, #revClient')) closeClientPanel();
    if (!inside('#cleanupPanel, #revCleanup, #revSilence')) closeCleanupPanel();
    if (!inside('#zoomPanel, #revZoom')) closeZoomPanel();
    if (REV_MORE_CLOSE && !inside('.rev-more')) REV_MORE_CLOSE();
    if (inside('.row-more')) return;
    closeRowMenus();
  });

  document.addEventListener('keydown', (e) => {
    if (!reviewOpen) return;
    if (e.key === 'Escape') {
      if ($('review').classList.contains('customizing')) { STYLE_CUSTOM_OPEN = false; renderStyleCustom(); return; }   // 1.94.54
      const list = $('reviewList');
      if (list && list.querySelector && list.querySelector('.row-more.open')) { closeRowMenus(); return; }
      const mp = $('memoryPanel');
      if (mp && mp.style.display !== 'none') { closeMemoryPanel(); return; }
      const cp = $('clientPanel');
      if (cp && cp.style.display !== 'none') { closeClientPanel(); return; }
      // While typing in a caption/time field, Esc just cancels that edit
      // (moves focus away) instead of wiping the whole review.
      const el = e.target;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && document.activeElement === el) {
        el.blur();
        return;
      }
      // 1.94.91: in the Studio the review is the whole project - Escape closed
      // it (one stray key and the editor was gone). There Escape only closes
      // menus and leaves fields; ⌂ goes home.
      if (IS_APP_MODE()) return;
      discardReview();
    }
    else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { placeReview(); }
    else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      // In a text box Ctrl+Z undoes typing (the browser's own); elsewhere it
      // undoes the last split / join / delete.
      const el = e.target;
      if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) return;
      if (e.preventDefault) e.preventDefault();
      undoReview();
    }
  });
}

// ── review: the fix line under a caption, and the memory ────────────────
// Nothing appears at the top of the list and nothing stays open: after a
// word is fixed, one slim line appears UNDER THAT CAPTION — change it in the
// other captions, or "Always fix" (here, now, and in every new video). It
// goes away after the tap, when another caption is edited, or with ✕.
let ROW_HINT_TIMER = null;
function clearRowHint() {
  if (ROW_HINT_TIMER) { clearTimeout(ROW_HINT_TIMER); ROW_HINT_TIMER = null; }
  FIX_OFFER = null;
  const list = $('reviewList');
  const old = list && list.querySelectorAll ? list.querySelectorAll('.row-hint') : [];
  for (let k = 0; k < old.length; k++) if (old[k].parentNode) old[k].parentNode.removeChild(old[k]);
}
function showRowHint(cue, parts, offer) {
  clearRowHint();
  ensureReviewRows();
  const list = $('reviewList');
  const row = list && list.children ? list.children[reviewCues.indexOf(cue)] : null;
  if (!row) return null;
  FIX_OFFER = offer || { cue };
  const h = document.createElement('div');
  h.className = 'row-hint';
  parts.forEach((p) => {
    if (p.text != null) {
      const t = document.createElement('span');
      t.className = p.cls || 'hint-text';
      t.textContent = p.text;
      h.appendChild(t);
      return;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'hint-btn' + (p.cls ? ' ' + p.cls : '');
    b.textContent = p.btn;
    if (p.title) b.title = p.title;
    b.addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); p.onClick(); });
    h.appendChild(b);
  });
  row.appendChild(h);
  return h;
}
// A short "✓ done" in the same place, gone by itself.
function flashRowHint(cue, text) {
  const h = showRowHint(cue, [{ text, cls: 'hint-ok' }]);
  if (h) ROW_HINT_TIMER = setTimeout(clearRowHint, 2500);
}

function offerFixAll(cue) {
  if (!reviewOpen) return;
  const base = REVIEW_BASE.find((b) => String(b._id) === String(cue._id));
  if (!base) return;
  const pairs = learnFixes([base], [cue]);
  if (!pairs.length) return;
  const w = pairs[0][0], r = pairs[0][1];
  const n = reviewCues.filter((c) => c !== cue && replaceWords(c.text, w, r).n).length;
  const st = loadFixStore();
  const known = !!(st.fixes[w] && st.fixes[w].to === r && st.fixes[w].strong);
  const clientKnown = !!(ACTIVE_CLIENT && clientFixes(ACTIVE_CLIENT)[w] === r);
  if (known && clientKnown && !n) return;   // already fixed everywhere and remembered: nothing to ask
  const parts = [{ text: w + ' → ' + r, cls: 'hint-pair' }];
  if (n) parts.push({ btn: L('Change all') + ' (' + n + ')', cls: 'primary', title: L('Change this word in the other captions of this video'), onClick: () => applyFix(false) });
  if (!known) parts.push({ btn: '🧠 ' + L('Always fix'), cls: n ? '' : 'primary', title: L('Change this word in every caption now and in every new video'), onClick: () => applyFix(true) });
  // A client has its own words: keeping them in the client's list means one
  // client's spelling can never turn up in another client's video.
  if (ACTIVE_CLIENT && !clientKnown) parts.push({
    btn: '👤 ' + L('For this client'),
    cls: (n || known || clientKnown) ? '' : 'primary',
    title: L('Fix this word in this client’s videos only'),
    onClick: () => applyFix(false, 'client'),
  });
  parts.push({ btn: '✕', cls: 'close', title: L('Close'), onClick: clearRowHint });
  showRowHint(cue, parts, { w, r, cue });
}
// Change all (this video) — and, with `always`, remember it for every new
// video too, or, with scope "client", for this client's videos only.
// The changed words turn green so the memory is visible.
function applyFix(always, scope) {
  if (!FIX_OFFER || !FIX_OFFER.w) return;
  const w = FIX_OFFER.w, r = FIX_OFFER.r, cue = FIX_OFFER.cue;
  const forClient = scope === 'client' && !!ACTIVE_CLIENT;
  pushReviewUndo('change all');
  let n = 0;
  reviewCues.forEach((c) => {
    const x = replaceWords(c.text, w, r);
    if (x.n) { keepWordTimes(c, c.text, x.text); c.text = x.text; n += x.n; if (always || forClient) c._fixed = (c._fixed || []).concat([r]); }
  });
  if (always || forClient) {
    cue._fixed = (cue._fixed || []).concat([r]);
    REVIEW_AUTOFIX.rules[w] = r;
    if (forClient) {
      rememberClientFix(ACTIVE_CLIENT, w, r);
      REVIEW_CLIENT_WORDS[r] = { from: w, scope: ACTIVE_CLIENT };
      syncClientButton();
      log('Client words: "' + w + '" → "' + r + '" will be fixed in this client’s videos.');
    } else {
      const st = loadFixStore();
      rememberFix(st, w, r, true);
      saveFixStore(st);
      syncMemoryButton();
      renderMemoryPanel();
      log('Auto-correct memory: "' + w + '" → "' + r + '" will be fixed in every new transcription.');
    }
  }
  if (n) log('Changed "' + w + '" to "' + r + '" in ' + n + ' place(s).');
  clearRowHint();
  renderReview();
  if (always || forClient) {
    flashRowHint(cue, '✓ ' + (forClient ? '👤 ' : '🧠 ') + w + ' → ' + r + ' · ' +
      L(forClient ? 'Fixed in this client’s videos' : 'Will be fixed automatically from now on'));
  }
  renderClientPanel();
}

// Which remembered rule produced `word` (a green word) — and where it lives:
// the active client's own list, or the computer-wide memory.
function memoryRuleFor(word) {
  if (ACTIVE_CLIENT) {
    const words = clientWords(loadClients(), ACTIVE_CLIENT);
    const fromClient = Object.keys(words).find((k) => words[k] && words[k].to === word);
    if (fromClient) return { from: fromClient, scope: ACTIVE_CLIENT };
  }
  const st = loadFixStore();
  const fromStore = Object.keys(st.fixes).find((k) => st.fixes[k] && st.fixes[k].to === word);
  if (fromStore) return { from: fromStore, scope: '' };
  const fromReview = Object.keys(REVIEW_AUTOFIX.rules || {}).find((k) => REVIEW_AUTOFIX.rules[k] === word);
  if (fromReview) return { from: fromReview, scope: (REVIEW_CLIENT_WORDS[word] || {}).scope || '' };
  return null;
}
function offerMemoryWord(cue, word) {
  const rule = memoryRuleFor(word);
  if (!rule) return;
  const from = rule.from, scope = rule.scope;
  const builtIn = !scope && englishBase(from) && !(loadFixStore().fixes[from]);   // 1.94.43
  showRowHint(cue, [
    { text: (scope ? '👤 ' + L('from the client list') : builtIn ? '🔤 ' + L('name written in English') : '🧠 ' + L('from memory')) + ' ' + from + ' → ' + word, cls: 'hint-pair' },
    { btn: '↩ ' + L('Put back'), title: L('Put the original word back in this caption'), onClick: () => putBackWord(cue, word, from, false, scope) },
    { btn: L('Forget this fix'), cls: 'danger', title: scope ? L('Stop fixing this word in this client’s videos, and put the original back everywhere') : L('Stop fixing this word, and put the original back everywhere'), onClick: () => putBackWord(cue, word, from, true, scope) },
    { btn: '✕', cls: 'close', title: L('Close'), onClick: clearRowHint },
  ], { cue });
}
// Put the original word back — in this caption, or (forget) everywhere the
// memory changed it, and drop the rule. The "before" copy is updated too, so
// putting a word back is never mistaken for a new fix to learn.
function putBackWord(cue, word, from, forget, scope) {
  pushReviewUndo(forget ? 'forget' : 'put back');
  const targets = forget ? reviewCues.filter((c) => (c._fixed || []).indexOf(word) >= 0) : [cue];
  targets.forEach((c) => {
    const x = replaceWords(c.text, word, from);
    if (x.n) { keepWordTimes(c, c.text, x.text); c.text = x.text; }
    c._fixed = (c._fixed || []).filter((v) => v !== word);
    const b = REVIEW_BASE.find((z) => String(z._id) === String(c._id));
    if (b) { const y = replaceWords(b.text, word, from); if (y.n) b.text = y.text; }
  });
  if (forget) {
    if (scope) {
      forgetClientWord(scope, from);
      delete REVIEW_CLIENT_WORDS[word];
      log('Client words: forgot "' + from + '" → "' + word + '".');
    } else {
      const st = loadFixStore();
      if (st.fixes[from] && st.fixes[from].to === word) delete st.fixes[from];
      const base = englishBase(from);                   // 1.94.43: a built-in English name
      if (base && st.noEnglish.indexOf(base) < 0) st.noEnglish.push(base);
      saveFixStore(st);
      syncMemoryButton();
      log('Auto-correct memory: forgot "' + from + '" → "' + word + '".');
    }
    delete REVIEW_AUTOFIX.rules[from];
    renderMemoryPanel();
    renderClientPanel();
  }
  clearRowHint();
  renderReview();
  if (forget) flashRowHint(cue, '✓ ' + L('Forgotten — it will not be changed again'));
}
function syncMemoryButton() {
  const b = $('revMemory');
  if (!b) return;
  const n = Object.keys(activeFixes(loadFixStore())).length;
  // Hidden until the editor has remembered something: a new user never sees it.
  b.style.display = n ? '' : 'none';
  const full = L('Memory') + (n ? ' (' + n + ')' : '');
  b.textContent = '🧠 ' + (reviewCompact() ? String(n || '') : full);
  if (!n) closeMemoryPanel();
  b.title = (reviewCompact() ? full + ' — ' : '') + L('Words you taught the panel — they are fixed automatically in every new transcription.');
  b.setAttribute('aria-label', full);
}
// The memory list is a small dropdown under its button: it closes on any
// click outside it, on Esc, and on a second tap of the button.
function toggleMemoryPanel() {
  const p = $('memoryPanel');
  if (!p) return;
  const open = p.style.display === 'none';
  p.style.display = open ? '' : 'none';
  if (open) {
    // Just below the 🧠 button, wherever the header wrapped it to.
    const b = $('revMemory');
    if (b && typeof b.offsetTop === 'number' && b.offsetHeight) p.style.top = (b.offsetTop + b.offsetHeight + 4) + 'px';
    renderMemoryPanel();
  }
}
function closeMemoryPanel() {
  const p = $('memoryPanel');
  if (p) p.style.display = 'none';
}
function renderMemoryPanel() {
  const p = $('memoryPanel');
  if (!p || p.style.display === 'none') return;
  const st = loadFixStore();
  const words = Object.keys(activeFixes(st)).sort((a, b) => (st.fixes[b].at || 0) - (st.fixes[a].at || 0));
  p.textContent = '';
  const head = document.createElement('div');
  head.className = 'mem-head';
  head.textContent = '🧠 ' + L('Remembered fixes');
  p.appendChild(head);
  const sub = document.createElement('div');
  sub.className = 'mem-sub';
  sub.textContent = words.length
    ? L('Words you taught the panel — they are fixed automatically in every new transcription.')
    : L('Nothing remembered yet — fix a word, then tap “🧠 Remember”.');
  p.appendChild(sub);
  const list = document.createElement('div');
  list.className = 'mem-list';
  words.forEach((w) => {
    const f = st.fixes[w];
    const line = document.createElement('div');
    line.className = 'mem-row';
    const txt = document.createElement('span');
    txt.className = 'mem-pair';
    txt.textContent = w + ' → ' + f.to;
    line.appendChild(txt);
    const state = document.createElement('span');
    state.className = 'mem-state';
    state.textContent = '✓';
    line.appendChild(state);
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'mem-del'; x.textContent = '✕';
    x.title = L('Forget this fix');
    x.addEventListener('click', () => {
      const cur = loadFixStore();
      delete cur.fixes[w];
      saveFixStore(cur);
      syncMemoryButton();
      renderMemoryPanel();
    });
    line.appendChild(x);
    list.appendChild(line);
  });
  p.appendChild(list);
  if (words.length) {
    const all = document.createElement('button');
    all.type = 'button'; all.className = 'mem-all';
    all.textContent = L('Forget all');
    all.addEventListener('click', () => {
      if (all.dataset.armed !== '1') { all.dataset.armed = '1'; all.textContent = L('Tap again to forget all'); return; }
      saveFixStore({ v: 1, fixes: {} });
      log('Auto-correct memory cleared.');
      syncMemoryButton();
      renderMemoryPanel();
    });
    p.appendChild(all);
  }
}

// ── the client picker (👤, a dropdown like 🧠 Memory) ───────────────────
// Nothing sits above the caption list: one button in the review header, a
// panel that opens on demand and closes on a click elsewhere. The list lives
// on this computer only (see the note in the storage block above).
// 1.95.76 (owner: "yes, do it" - more captions in sight on a small panel): in
// a short, narrow Premiere panel (the 340x560 floating default) Memory and
// Client show their icon (and the number) so they stay on the title line; the
// full name is in the tooltip. The same size as the @media rule in index.html.
function reviewCompact() {
  if (IS_APP_MODE() || typeof window === 'undefined') return false;
  const w = Number(window.innerWidth) || 0, h = Number(window.innerHeight) || 0;
  return w > 0 && h > 0 && w <= 420 && h <= 680;
}
if (typeof window !== 'undefined' && window.addEventListener) {
  let was = null;
  window.addEventListener('resize', () => {
    const now = reviewCompact();
    if (now === was) return;
    was = now;
    try { syncMemoryButton(); syncClientButton(); } catch (e) {}
  });
}
function syncClientButton() {
  const b = $('revClient');
  if (!b) return;
  // 1.94.6: a freelancer's word list per client — in the Premiere / After
  // Effects review only when it is in use (one button less in the header)
  let has = !!ACTIVE_CLIENT;
  if (!has) { try { has = Object.keys(loadClients().clients || {}).length > 0; } catch (e) {} }
  b.style.display = IS_APP_MODE() || has ? '' : 'none';
  const n = ACTIVE_CLIENT ? clientWordCount(ACTIVE_CLIENT) : 0;
  const full = (ACTIVE_CLIENT || L('Client')) + (n ? ' (' + n + ')' : '');
  b.textContent = '👤' + (reviewCompact() ? (ACTIVE_CLIENT ? ' ' + ACTIVE_CLIENT : '') : ' ' + full);
  b.title = (reviewCompact() ? full + ' — ' : '') + (ACTIVE_CLIENT
    ? L('This client’s words are fixed in this project')
    : L('Choose a client — their names and words are fixed automatically'));
  b.setAttribute('aria-label', full);
}
function toggleClientPanel() {
  const p = $('clientPanel');
  if (!p) return;
  const open = p.style.display === 'none';
  closeMemoryPanel();                      // one dropdown at a time
  p.style.display = open ? '' : 'none';
  if (open) {
    // Just below the 👤 button, wherever the header wrapped it to.
    const b = $('revClient');
    if (b && typeof b.offsetTop === 'number' && b.offsetHeight) p.style.top = (b.offsetTop + b.offsetHeight + 4) + 'px';
    renderClientPanel();
  }
}
function closeClientPanel() {
  const p = $('clientPanel');
  if (p) p.style.display = 'none';
}
function cliButton(text, cls, title, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.textContent = text;
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
}
function renderClientPanel() {
  const p = $('clientPanel');
  if (!p || p.style.display === 'none') return;
  const st = loadClients();
  p.textContent = '';

  const head = document.createElement('div');
  head.className = 'mem-head';
  head.textContent = '👤 ' + L('Client words');
  p.appendChild(head);

  const sub = document.createElement('div');
  sub.className = 'mem-sub';
  sub.textContent = ACTIVE_CLIENT
    ? L('This client’s names and words — fixed automatically in this project.')
    : L('Choose a client — their names and words are fixed in that client’s videos only.');
  p.appendChild(sub);

  // The clients, newest first; then "no client" and "new client".
  const chips = document.createElement('div');
  chips.className = 'cli-chips';
  Object.keys(st.clients || {})
    .sort((a, b) => (st.clients[b].at || 0) - (st.clients[a].at || 0))
    .forEach((name) => {
      const n = clientWordCount(name);
      chips.appendChild(cliButton(
        name + (n ? ' (' + n + ')' : ''),
        'cli-chip' + (name === ACTIVE_CLIENT ? ' active' : ''),
        L('Use this client in this project'),
        () => { setActiveClient(name === ACTIVE_CLIENT ? '' : name); renderClientPanel(); }));
    });
  if (ACTIVE_CLIENT) {
    chips.appendChild(cliButton(L('No client'), 'cli-chip', L('Fix no client words in this project'),
      () => { setActiveClient(''); renderClientPanel(); }));
  }
  chips.appendChild(cliButton('➕ ' + L('New client…'), 'cli-chip add', L('Add a client of this computer'),
    () => clientNewForm()));
  p.appendChild(chips);

  if (ACTIVE_CLIENT) {
    const fx = clientFixes(ACTIVE_CLIENT);
    const words = Object.keys(fx).sort((a, b) => (fx[b].at || 0) - (fx[a].at || 0));
    const list = document.createElement('div');
    list.className = 'mem-list';
    words.forEach((w) => {
      const line = document.createElement('div');
      line.className = 'mem-row';
      const txt = document.createElement('span');
      txt.className = 'mem-pair';
      txt.textContent = w + ' → ' + fx[w];
      line.appendChild(txt);
      const x = cliButton('✕', 'mem-del', L('Forget this fix'), () => {
        forgetClientWord(ACTIVE_CLIENT, w);
        log('Client words: forgot "' + w + '".');
        renderClientPanel();
        syncClientButton();
      });
      line.appendChild(x);
      list.appendChild(line);
    });
    p.appendChild(list);
    if (!words.length) {
      const none = document.createElement('div');
      none.className = 'mem-sub';
      none.textContent = L('Nothing in this client’s list yet — fix a word in a caption, then tap “👤 For this client”, or add one here.');
      p.appendChild(none);
    }

    const acts = document.createElement('div');
    acts.className = 'cli-actions';
    acts.appendChild(cliButton('➕ ' + L('Add a word'), 'mem-all', L('Add a word to this client’s list'),
      () => clientNewWordForm()));
    const imp = cliButton('⬆ ' + L('Import'), 'mem-all', L('Import a client word list from a .txt or .json file'),
      () => clientImport());
    const exp = cliButton('⬇ ' + L('Export'), 'mem-all', L('Export this client’s list as .txt and .json'),
      () => clientExport());
    acts.appendChild(imp);
    acts.appendChild(exp);
    p.appendChild(acts);

    if (words.length) {
      const all = cliButton(L('Forget all'), 'mem-all', L('Forget every word of this client'),
        () => {
          if (all.dataset.armed !== '1') { all.dataset.armed = '1'; all.textContent = L('Tap again to forget all'); return; }
          const cur = loadClients();
          if (cur.clients[ACTIVE_CLIENT]) cur.clients[ACTIVE_CLIENT].words = {};
          saveClients(cur);
          log('Client words: the list was cleared.');
          renderClientPanel();
          syncClientButton();
        });
      p.appendChild(all);
    }

    const note = document.createElement('div');
    note.className = 'cli-note';
    note.textContent = '🔒 ' + L('Saved on this computer only — nothing is uploaded.');
    p.appendChild(note);
  }
}
function clientNewForm() {
  const p = $('clientPanel');
  if (!p) return;
  const box = document.createElement('div');
  box.className = 'cli-form';
  const inp = document.createElement('input');
  inp.type = 'text'; inp.className = 'cli-input'; inp.placeholder = L('Client name'); inp.maxLength = 60;
  box.appendChild(inp);
  const save = cliButton(L('Save'), 'cli-save', '', () => {
    const name = createClient(inp.value);
    if (!name) { inp.focus(); return; }
    log('Client list: a client was added.');
    setActiveClient(name);
    renderClientPanel();
  });
  const cancel = cliButton(L('Cancel'), 'cli-cancel', '', () => renderClientPanel());
  box.appendChild(save);
  box.appendChild(cancel);
  p.appendChild(box);
  try { inp.focus(); } catch (e) {}
}
function clientNewWordForm() {
  const p = $('clientPanel');
  if (!p || !ACTIVE_CLIENT) return;
  const box = document.createElement('div');
  box.className = 'cli-form';
  const w = document.createElement('input');
  w.type = 'text'; w.className = 'cli-input'; w.placeholder = L('Wrong word'); w.maxLength = 120; w.dataset.amhType = '1';
  const r = document.createElement('input');
  r.type = 'text'; r.className = 'cli-input'; r.placeholder = L('Right word'); r.maxLength = 120; r.dataset.amhType = '1';
  box.appendChild(w);
  box.appendChild(r);
  const save = cliButton(L('Save'), 'cli-save', '', () => {
    const wrong = w.value.trim(), right = r.value.trim();
    if (!wrong || !right || wrong === right) { log('Client words: nothing added — the two words must be different.'); return; }
    rememberClientFix(ACTIVE_CLIENT, wrong, right);
    log('Client words: "' + wrong + '" → "' + right + '" will be fixed in this client’s videos.');
    setActiveClient(ACTIVE_CLIENT);      // applies it and redraws the panel
    renderClientPanel();
  });
  const cancel = cliButton(L('Cancel'), 'cli-cancel', '', () => renderClientPanel());
  box.appendChild(save);
  box.appendChild(cancel);
  p.appendChild(box);
  try { w.focus(); } catch (e) {}
}
// A file dialog (the app's own chooser; CEP's on the panel side).
function pickDialogPath(chooseDir, title) {
  try {
    if (window.cep && window.cep.fs && window.cep.fs.showOpenDialog) {
      const res = window.cep.fs.showOpenDialog(false, chooseDir, title, '');
      if (res && res.err === 0 && res.data && res.data.length) return res.data[0];
    }
  } catch (e) {}
  return null;
}
// One line per word: "wrong=right" (the same shape a translator can keep).
function clientExport() {
  if (!ACTIVE_CLIENT) return;
  const fx = clientFixes(ACTIVE_CLIENT);
  const words = Object.keys(fx);
  if (!words.length) { notify('The client list is empty — nothing to export.', 'warn'); return; }
  const dir = pickDialogPath(true, 'Choose a folder for the client word list') || ensureCaptionsDir();
  const base = safeFileName(ACTIVE_CLIENT) || 'client';
  const pairs = {};
  words.forEach((w) => { pairs[w] = fx[w]; });
  const txt = words.map((w) => w + '=' + fx[w]).join('\n') + '\n';
  const json = JSON.stringify({ v: 1, client: ACTIVE_CLIENT, words: pairs }, null, 2) + '\n';
  try {
    fs.writeFileSync(path.join(dir, base + '.amhglossary.txt'), txt, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(path.join(dir, base + '.amhglossary.json'), json, { encoding: 'utf8', mode: 0o600 });
  } catch (e) { notify('Could not write the client list to that folder — try another folder.', 'error'); return; }
  notify('Exported ' + words.length + ' word(s) to the folder you chose.', 'success');
}
// Read a word list: our .json, or plain "wrong=right" lines (.txt). # starts
// a comment in the text form. Unknown lines are ignored, never an error box.
function parseGlossary(raw) {
  const out = {};
  const text = String(raw || '').replace(/^\uFEFF/, '').trim();
  if (!text) return out;
  if (text.charAt(0) === '{') {
    let j = null;
    try { j = JSON.parse(text); } catch (e) { return out; }
    const words = (j && j.words) || j || {};
    Object.keys(words).forEach((k) => {
      const v = words[k];
      const to = (v && typeof v === 'object') ? v.to : v;
      const from = String(k || '').trim();
      if (from && typeof to === 'string' && to.trim()) out[from] = to.trim();
    });
    return out;
  }
  text.split(/\r?\n/).forEach((line) => {
    const cut = line.split('#')[0];
    const i = cut.indexOf('=');
    if (i < 1) return;
    const w = cut.slice(0, i).trim(), to = cut.slice(i + 1).trim();
    if (w && to && w !== to) out[w] = to;
  });
  return out;
}
function clientImport() {
  if (!ACTIVE_CLIENT) return;
  const file = pickDialogPath(false, 'Choose a client word list (.txt or .json)');
  if (!file) { log('Import cancelled.'); return; }
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { notify('Could not read that file.', 'error'); return; }
  const words = parseGlossary(raw);
  const keys = Object.keys(words);
  if (!keys.length) { notify('No words found in that file.', 'warn'); return; }
  const st = loadClients();
  if (!st.clients[ACTIVE_CLIENT]) return;
  const holder = { fixes: clientWords(st, ACTIVE_CLIENT) };
  let added = 0, updated = 0;
  keys.forEach((w) => {
    const had = !!(holder.fixes[w] && holder.fixes[w].strong && holder.fixes[w].to === words[w]);
    rememberFix(holder, w, words[w], true, CLIENT_WORD_MAX);
    if (had) updated++; else added++;
  });
  pruneClientWords(holder.fixes);
  st.clients[ACTIVE_CLIENT].at = Date.now();
  saveClients(st);
  notify('Imported ' + added + ' new word(s), ' + updated + ' already there.', 'success');
  setActiveClient(ACTIVE_CLIENT);
  renderClientPanel();
}
// ---------------------------------------------------------------- runners
let PROGRESS_EN = '';
let UI_BUSY = false;
// The progress row (bar, label, Cancel) takes space only while a run is going
// or there is something to say (a failure message); idle, it is hidden.
function syncProgressRow() {
  const wrap = $('progWrap');
  if (!wrap) return;
  const bar = $('progBar');
  const moving = bar && parseFloat(bar.style.width) > 0;
  wrap.style.display = (UI_BUSY || moving || PROGRESS_EN) ? '' : 'none';
  // A message on its own (e.g. after a failure) shows without an empty bar.
  const track = $('progTrack');
  if (track) track.style.display = (UI_BUSY || moving) ? '' : 'none';
}
function setProgress(pct, text) {
  const value = Math.round(pct * 100);
  const bar = $('progBar');
  if (bar) bar.style.width = value + '%';
  const label = $('progLabel');
  PROGRESS_EN = text || '';
  if (label) label.textContent = L(PROGRESS_EN);
  syncProgressRow();
  // Keep the exposed value in step with the painted width, otherwise a screen
  // reader announces a bar that never moves while the sighted one fills.
  const track = $('progTrack');
  if (track) track.setAttribute('aria-valuenow', String(value));
}

// Set while a single clip is transcribing. The engine streams
// `[progress] done/total` on stderr once per window; the warm worker's stderr
// drain routes matching lines here. Null at every other time, so batch runs
// (which drive the bar from their own clip counter) are unaffected.
let windowProgress = null;
let onBattery = false;

// Parse one engine stderr line. Returns true when it was a progress line and
// has been consumed, so the caller can keep it out of the log — one line per
// 20s window would otherwise bury real messages on a long clip.
function consumeProgressLine(line) {
  // `[power] battery`: a long job on a laptop running on battery (2-3x
  // slower). The progress line then suggests plugging in the charger.
  if (/^\[power\]\s+battery\s*$/.test(String(line).trim())) {
    if (!onBattery) log('🔌 This computer is on battery — plug in the charger and captions are made 2-3x faster.');
    onBattery = true;
    return true;
  }
  const m = /^\[progress\]\s+(\d+)\/(\d+)\s*$/.exec(String(line).trim());
  if (!m) return false;
  if (!windowProgress) return true;
  const done = Number(m[1]);
  const total = Number(m[2]);
  if (!total) return true;
  windowProgress(done, total);
  return true;
}

// Toggle indeterminate (pulsing) progress bar for short clips that emit
// no per-window progress. The bar slides left-right to show "working".
function setIndeterminate(on) {
  const track = $('progTrack');
  if (track) track.classList.toggle('indeterminate', !!on);
}

// Set up the windowProgress callback for a transcription run. After the
// first real progress event the bar switches from indeterminate to
// determinate (fraction-based) mode automatically.
function setWindowProgress(startedAt) {
  onBattery = false;
  // The time estimate is measured from the FIRST progress line: a resumed
  // job starts at e.g. 20/39 at once, which would otherwise look instant.
  let first = null;
  windowProgress = (done, total) => {
    const frac = Math.max(0, Math.min(1, done / total));
    let eta = '';
    if (!first) first = { done: done, at: done > 0 ? startedAt : Date.now() };
    if (done > first.done && done < total) {
      const perWindow = (Date.now() - first.at) / (done - first.done);
      const left = Math.round((perWindow * (total - done)) / 1000);
      if (left > 0) {
        eta = left >= 60
          ? ' · about ' + Math.ceil(left / 60) + ' min left'
          : ' · about ' + left + 's left';
      }
    }
    if (onBattery && done < total) eta += ' · 🔌 plug in the charger to go faster';
    setIndeterminate(false);
    setProgress(0.15 + frac * 0.75, 'Transcribing ' + done + '/' + total + eta);
    if (REVIEW_LIVE && reviewOpen) lockLivePlace(PROGRESS_EN);
  };
}

function clearWindowProgress() {
  windowProgress = null;
  setIndeterminate(false);
}

async function run() {
  if (reviewPlacing) {
    log('Wait for the current placement to finish.');
    return;
  }
  if (runInProgress || runStartInProgress) {
    log('A transcription is already running. Wait for it to finish or cancel it first.');
    return;
  }
  // A fresh run replaces whatever review/overlay was showing.
  if (reviewOpen) closeReview();
  track('run_click');
  clearLog();
  cancelRequested = false;
  runFailed = false;
  reviewTrialCharged = false;
  activeRunId = newRunId();
  setProgress(0, '');
  if (!RUNTIME) {
    track('blocked_runtime');
    log('ERROR: Transcription runtime not found.');
    log('The extension folder is missing the bundled "runtime" directory.');
    log('Reinstall the correct platform build, then restart Premiere.');
    if (typeof EXT_DIR !== 'undefined') log('Looking in: ' + EXT_DIR);
    engineMissing();
    return;
  }
  if (!PYTHON || !FFMPEG || !fs.existsSync(PYTHON) || !fs.existsSync(FFMPEG)) {
    track('blocked_runtime');
    log('ERROR: Runtime is incomplete — missing python or ffmpeg.');
    log('python: ' + PYTHON + ' -> ' + (fs.existsSync(PYTHON) ? 'OK' : 'MISSING'));
    log('ffmpeg: ' + FFMPEG + ' -> ' + (fs.existsSync(FFMPEG) ? 'OK' : 'MISSING'));
    log('Reinstall the correct platform build and restart Premiere.');
    engineMissing();
    return;
  }
  if (!modelReadyForRun(() => run())) return;
  runStartInProgress = true;
  try { await refreshTrialFromServer(); }
  finally { runStartInProgress = false; }
  if (cancelRequested) return;
  if (!assertCanRun(() => run())) return;
  runInProgress = true;
  setBusy(true);
  try {
    await followShape();
    if (SOURCE === 'clip') { await runSelectedClip(); return; }
    await runWorkArea();
  } catch (e) {
    if (!cancelRequested) {
      const raw = (e && e.message) ? e.message : String(e);
      log('ERROR: ' + raw);
      // Say it where the user is actually looking. Previously a failed run
      // only printed into the Log and silently reset the bar to zero, which
      // is indistinguishable from "nothing happened" — the user re-clicks
      // Generate, it fails again, and they message support with "it doesn't
      // work" and no detail.
      failRun(raw);
    }
  } finally {
    if (cancelRequested) {
      removeTempCaptionArtifact(lastSrtPath);
      lastSrtPath = null;
    }
    if (TRIAL_CHARGED_RUN && (cancelRequested || runFailed)) refundTrialRun();
    else TRIAL_CHARGED_RUN = null;
    runInProgress = false;
    setBusy(false);
    if (!cancelRequested && !runFailed) setProgress(0, '');
    updateLicenseUI();
  }
}

// Set for the duration of one failed run so the finally block does not wipe
// the message it just put on screen.
let runFailed = false;
let runInProgress = false;
// Held only while the asynchronous trial preflight is in flight. This closes
// the click race where two Generate presses could both pass the preflight
// before either one sets runInProgress.
let runStartInProgress = false;

// Turn an engine/transport error into something an editor can act on. The raw
// text is still written to the Log for support; this is the one line they see.
function humanError(raw) {
  const t = String(raw || '').toLowerCase();
  const kind = errorStep(raw);
  if (kind === 'err_memory') {
    return 'Your computer ran out of memory. Close other programs (Chrome, other editors), then try again.';
  }
  if (kind === 'err_av_blocked' && !workerDllError && !t.includes('dll load failed')) {
    if (SAC_STATE === 'on') return 'Windows Smart App Control stopped the transcription engine. Press «Open Windows Security», choose Smart App Control settings → Off, then restart Premiere.';
    if (engineFixOffered()) return ENGINE_FIX_MSG;
    if (process.platform === 'win32') return 'Windows could not start the transcription engine: an antivirus blocked it, or the install is damaged. Press «Open Windows Security» and Allow anything blocked. If nothing is listed there, install Amharic Captions again from your download.';
    return 'Windows or an antivirus blocked the transcription engine. Allow Amharic Captions in your antivirus, then try again.';
  }
  if (kind === 'err_engine_hang') {
    return 'The transcription engine stopped responding. Close other programs, plug in the charger, and try again.';
  }
  if (workerDllError || t.includes('dll load failed')) {
    if (engineFixOffered()) return ENGINE_FIX_MSG;
    return 'Your antivirus or an incomplete install blocked part of the transcription engine. Add the extension folder to your antivirus exclusions, then reinstall and restart Premiere.';
  }
  if (kind === 'err_clock') return clockHelp();
  if (t.includes('trial used up')) {
    return TRIAL_MIN && TRIAL_MIN.status === 'none'
      ? (weekPlan() ? 'Start your free days first (the button above the license).' : 'Get your free minutes in Telegram first (the button above the license).')
      : TRIAL_MIN && TRIAL_MIN.status === 'expired'
        ? 'Your free trial time has ended. Buy a license to keep making captions.'
        : weekPlan() ? 'You captioned 10 hours of video, the limit of the free days. Buy a license to keep going.'
        : 'Your free minutes are used up. Buy a license to keep making captions.';
  }
  if (t.includes('free caption needs internet')) return 'Connect to the internet for the free trial (a license works offline).';
  if (t.includes('license required')) return 'This computer has no active license. Activate your license key (or connect to the internet for the free trial).';
  if (kind === 'err_no_sequence') {
    return IS_AE ? 'No composition is open. Open your comp and click its timeline, then press Generate Captions.'
      : 'No sequence is open. Drag your video onto the timeline (or open your sequence), then press Generate Captions.';
  }
  if (t.includes('audio too short')) return 'That clip is too short to transcribe.';
  if (t.includes('no speech')) return 'No speech found in that audio.';
  if (t.includes('audio-bearing')) return NO_CLIPS_HELP || 'No transcribable clips in that range.';
  if (t.includes('precomp has no layer with sound')) {
    return 'This precomp has no layer with sound in that part. Open it and select the layer, or use Whole comp.';
  }
  if (t.includes('nested sequence has no clip with sound')) {
    return 'This nested sequence has no clip with sound in that part. Open it and select the clip, or use Whole edit.';
  }
  if (t.includes('caption layer made by amharic captions')) {
    return 'That is a caption layer made by Amharic Captions. Select your video or audio clip instead.';
  }
  if (t.includes('no clip found') || t.includes('no selected clip') || t.includes('select a clip')) {
    return 'Select a clip on the timeline (or put the playhead on it), then try again.';
  }
  if (t.includes('source path') || t.includes('no media file')) {
    return 'That item has no media file — try a regular video or audio clip.';
  }
  if (NO_AUDIO_RE.test(t)) {
    return 'This clip has no sound. Select the clip with the voice (usually on an audio track, A1), then try again.';
  }
  if (t.includes('styled captions timed out')) {
    return 'The styled captions took too long. Try a shorter clip or close other programs.';
  }
  if (t.includes('ffmpeg')) return 'Could not read that media file.';
  if (t.includes('enospc') || t.includes('no space')) return 'Your disk is full.';
  if (t.includes('python failed') || t.includes('worker')) return 'The transcription engine stopped unexpectedly.';
  if (t.includes('runtime')) return 'The transcription runtime is missing or incomplete.';
  if (t.includes('cancel')) return 'Cancelled.';
  return 'Transcription failed.';
}

// 1.69: a clock far ahead (usually the wrong time zone with the hour set by
// hand — it looks right) makes the engine reject the free-minutes ticket.
function openClockSettings() {
  try {
    if (process.platform === 'darwin') spawn('open', ['x-apple.systempreferences:com.apple.Date-Time-Settings.extension'], { detached: true, stdio: 'ignore' }).unref();
    else spawn('cmd.exe', ['/c', 'start', '', 'ms-settings:dateandtime'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (e) { log(clockHelp()); }
}
function clockHelp() {
  return process.platform === 'darwin'
    ? 'Your computer’s clock is wrong. Open System Settings → General → Date & Time, turn on “Set time and date automatically” and choose the right time zone (Addis Ababa), then try again.'
    : 'Your computer’s clock is wrong. Open Settings → Time & language → Date & time, turn on “Set time automatically” and “Set time zone automatically” (or choose (UTC+03:00) Nairobi), press “Sync now”, then try again.';
}

// 1.94.9: a mistake the editor fixes in a second (no clip selected, clip too
// short or silent, the clock, no license) is not a failure of the program:
// only the friendly message — no "see Details", no technical Log opened, no
// "Send problem report" (5 of the 30-day report's errors were "no clip")
// 1.94.41 (V2, journey audit: 19 % of Generate runs failed, half of them on
// the editor's side): a failed run offers the way out under the message -
// the whole edit when no clip / too short a clip / nothing in the range was
// found, and Try again for anything a retry can fix (never a license problem).
const RUN_FIX_SELECTION = ['err_no_clip', 'err_no_clips', 'err_too_short'];
function pickSource(src) {
  let b = null;
  try { b = Array.from(document.querySelectorAll('#srcSeg button')).find((x) => x.dataset && x.dataset.src === src) || null; } catch (e) {}
  if (b && typeof b.click === 'function') { b.click(); if (SOURCE === src) return; }
  SOURCE = src;
  saveSettings({ source: src });
}
function hideRunFix() {
  const box = $('runFix');
  if (box) { box.textContent = ''; box.style.display = 'none'; }
}
function showRunFix(step) {
  const box = $('runFix');
  if (!box) return;
  box.textContent = '';
  const add = (text, ev, fn) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ' + (box.children.length ? 'btn-neutral' : 'btn-primary');
    b.textContent = text;
    b.addEventListener('click', () => { if (ev) track(ev); hideRunFix(); fn(); });
    box.appendChild(b);
  };
  // 1.94.76: the computer clock (3 stops in 30 days): the settings page in one tap
  if (step === 'err_clock') add('🕒 ' + L('Open date & time settings'), 'fix_clock', openClockSettings);
  // 1.95.128: the program repairs its own engine (Smart App Control: a new copy
  // of the file changes nothing, its settings page stays the first way out)
  const fixFirst = ENGINE_FIX_STEPS.indexOf(step) >= 0 && engineFixOffered();
  const addFix = () => { add('🔧 ' + L('Fix it for me'), '', fixEngine); };
  if (fixFirst && SAC_STATE !== 'on') addFix();
  // 1.95.11: the engine was blocked - the right Windows Security page in one tap
  if (step === 'err_av_blocked' && process.platform === 'win32') add('🛡 ' + L('Open Windows Security'), 'fix_av', openWindowsSecurity);
  if (fixFirst && SAC_STATE === 'on') addFix();
  if (RUN_FIX_SELECTION.indexOf(step) >= 0 && SOURCE !== 'whole') {
    add('▶ ' + L(IS_AE ? 'Caption the whole comp instead' : 'Caption the whole edit instead'), 'fix_whole', () => { pickSource('whole'); run(); });
  }
  if (!/license|trial|runtime/.test(String(step || ''))) add('↻ ' + L('Try again'), 'fix_retry', retryRun);
  if (fixFirst) {
    const hint = document.createElement('div');
    hint.className = 'hint run-fix-hint';
    hint.textContent = L('Finds the broken part of the program and downloads it again. If that does not help, the error is sent to us (no video, audio or captions).');
    box.appendChild(hint);
  }
  box.style.display = box.children.length ? '' : 'none';
}

// The same job once more. In the Studio that is the chosen file: run() would
// look for a Premiere sequence there.
let LAST_RUN_FILE = null;
function retryRun() {
  return IS_APP_MODE() && LAST_RUN_FILE ? runFile(LAST_RUN_FILE.path, LAST_RUN_FILE.name) : run();
}

// ── 🔧 Fix it for me (1.95.128) ─────────────────────────────────────────────
// A paying, non-technical customer (2026-12-26) had to be sent to Windows
// Security: Protection history, Actions, Allow. Now one button compares every
// engine file with the build's own list, downloads only the wrong ones, checks
// that the engine starts and makes the captions. When Windows still refuses,
// the report with the exact reason goes to us. No security setting is touched.
const ENGINE_FIX_STEPS = ['err_av_blocked', 'err_engine', 'err_runtime'];
const ENGINE_FIX_MSG = 'Windows stopped a part of the program, or a file is damaged. Press «Fix it for me».';
let ENGINE_FIX = { running: false, retried: false };
function engineFixOffered() {
  try {
    if (!IS_WIN || ENGINE_FIX.running) return false;
    const own = path.join(EXT_DIR, 'runtime');
    if (RUNTIME && path.resolve(RUNTIME) !== path.resolve(own)) return false;       // a developer's runtime
    return fs.existsSync(path.join(own, 'engine_files.json')) && fs.existsSync(path.join(own, 'amh_update.py'));
  } catch (e) { return false; }
}
function engineFixUrls() {
  const d = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'runtime', 'engine_files.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(d.version) || !/^win-[a-z0-9]+$/.test(d.target)) throw new Error('engine list');
  const file = 'v' + d.version + '/amharic-captions-' + d.target + '-lite.zip';
  return [UPDATE_FAST_PREFIX + file, UPDATE_URL_PREFIX + file];
}
async function repairEngine(onLine) {
  const urls = engineFixUrls();
  const args = ['repair', '--ext', EXT_DIR];
  urls.forEach((u) => args.push('--url', u));
  const noStart = (r) => !r || r.error === 'could not start the updater' || r.error === 'the updater stopped';
  let r = null;
  for (const exe of ['python.exe', 'pythonw.exe']) {       // one of them may be the blocked file
    const f = path.join(EXT_DIR, 'runtime', 'python', exe);
    if (!fs.existsSync(f)) continue;
    r = await runUpdater(args, onLine, f);
    if (!noStart(r)) return r;
  }
  // nothing of ours starts: the panel's own Node.js does it (Premiere / After Effects)
  if (!IS_APP_MODE() && window.AmhRepair) {
    return window.AmhRepair.make({ fs, path, crypto, zlib: nodeRequire('zlib'), http: nodeRequire('http'), https: nodeRequire('https') })
      .repair({ ext: EXT_DIR, urls, onLine });
  }
  return r || { ok: false, error: 'could not start the updater' };
}
async function engineStarts() {
  const dir = path.join(EXT_DIR, 'runtime');
  const py = await runQuiet(path.join(dir, 'python', 'python.exe'), ['-E', '-s', '-c', 'import numpy, ctranslate2, soundfile; print(12345)']);
  if (py.out !== '12345') return false;
  const ff = await runQuiet(path.join(dir, 'bin', 'ffmpeg.exe'), ['-hide_banner', '-version']);
  return !ff.err;
}
// The work, for both places that have the button: the panel's run card
// (fixEngine) and the Studio's text column (studio_script.js). say(part, text)
// shows progress; the answer is { ok, reload, again, text }.
async function repairAndCheck(say) {
  if (ENGINE_FIX.running) return { ok: false, busy: true, text: '' };
  ENGINE_FIX.running = true;
  track('fix_engine');
  say(0.02, 'Checking the program files…');
  try { if (warmChild && !warmChild.killed) warmChild.kill(); } catch (e) {}
  warmChild = null; warmReady = false;
  let r, starts = false;
  try {
    r = await repairEngine((line) => {
      if (/^\[wait\]/.test(line)) { say(0.02, 'Another window of the program is updating — waiting for it…'); return; }
      const m = /^\[up\] (\d+) (\d+)$/.exec(line);
      if (m && Number(m[2])) say(0.05 + 0.85 * Math.min(1, Number(m[1]) / Number(m[2])), 'Downloading the missing part…');
    });
    if (r && r.ok) { say(0.95, 'Checking that the engine starts…'); starts = await engineStarts(); }
  } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
  ENGINE_FIX.running = false;
  const fixed = (r && r.fixed) || [];
  const said = 'repair: ' + (r && r.ok ? 'ok' : 'FAILED ' + ((r && r.error) || '')) + ' · replaced ' + (fixed.length ? fixed.slice(0, 6).join(', ') + (fixed.length > 6 ? ' +' + (fixed.length - 6) : '') : 'nothing') +
    (r && r.files ? ' · blocked again: ' + r.files.slice(0, 6).join(', ') : '') + ' · engine starts: ' + (starts ? 'yes' : 'no');
  log(said);
  // healthy files and the engine starts: whatever held it is over - but the same
  // failure right after such a "repair" is not repaired twice
  if (r && r.ok && starts && (fixed.length || !ENGINE_FIX.retried)) {
    ENGINE_FIX.retried = !fixed.length;
    track('fix_engine_ok');
    workerDllError = false;
    WORKER_TAIL = [];
    LAST_FAIL = null;
    // the window opened without its engine: load it fresh
    const reload = !RUNTIME || !FFMPEG || path.resolve(PYTHON) !== path.resolve(path.join(EXT_DIR, 'runtime', 'python', 'python.exe'));
    return { ok: true, reload, text: reload ? '✓ Repaired. The program opens again…' : '✓ Repaired. Making your captions…' };
  }
  track('fix_engine_fail');
  const why = failBucket(r && r.error);
  if (r && !r.ok && ['net', 'ssl', 'disk'].indexOf(why) >= 0) {
    return { ok: false, again: true, text: why === 'disk' ? 'The disk is full. Free some space, then press «Fix it for me» again.'
      : 'The internet stopped. Connect, then press «Fix it for me» again — it continues where it stopped.' };
  }
  if (!LAST_FAIL) LAST_FAIL = { raw: 'engine repair', step: 'err_av_blocked', at: Date.now(), log: [] };
  LAST_FAIL.log = (LAST_FAIL.log || []).concat([said]);
  say(0, 'We could not repair it on this computer. We are sending the reason to our support…');
  const sent = await sendReport();
  return { ok: false, text: sent ? 'We could not repair it on this computer, but we now know the reason. Write to @AmharicCaptionsBot and we will help you.'
    : 'We could not repair it on this computer. Press «Send problem report», or write to @AmharicCaptionsBot.' };
}
function reopenRepaired() { setTimeout(() => { try { location.reload(); } catch (e) {} }, 1500); }
async function fixEngine() {
  if (ENGINE_FIX.running) return;
  const btn = $('runBtn'), cancel = $('cancelBtn');
  const cancelWas = cancel ? cancel.style.display : '', btnWas = !!(btn && btn.disabled);
  if (btn) btn.disabled = true;
  if (cancel) cancel.style.display = 'none';
  showReportOffer(false);
  setStatus('busy', 'working…');
  const r = await repairAndCheck(setProgress);
  if (btn) btn.disabled = btnWas;
  if (cancel) cancel.style.display = cancelWas;
  if (r.ok) {
    setProgress(1, r.text);
    setStatus('ready', '✓ Done');
    if (r.reload) { reopenRepaired(); return; }
    await retryRun();
    return;
  }
  setStatus('err', 'failed');
  setProgress(0, r.text);
  const st = $('reportStatus');
  const told = st && st.style.display !== 'none' ? st.textContent : '';
  showReportOffer(true);
  if (told) { st.textContent = told; st.style.display = ''; const b = $('reportBtn'); if (b) b.disabled = true; }
  if (r.again) showRunFix('err_av_blocked');
}
// Python or ffmpeg is gone (an antivirus removed it): this used to be a line in
// the closed Log and nothing else.
function engineMissing() {
  if (!engineFixOffered()) return;
  const wrap = $('progWrap');
  if (wrap) wrap.style.display = '';
  setStatus('err', 'failed');
  setProgress(0, ENGINE_FIX_MSG);
  LAST_FAIL = { raw: 'runtime incomplete', step: 'err_runtime', at: Date.now(), log: String(($('logBox') || {}).textContent || '').split('\n').slice(-60) };
  showReportOffer(true);
  showRunFix('err_runtime');
}
const USER_FIXABLE = ['err_no_sequence', 'err_no_clip', 'err_no_clips', 'err_too_short', 'err_no_audio', 'err_no_speech', 'err_no_media', 'err_clock', 'err_license'];
function failRun(raw) {
  runFailed = true;
  const step = errorStep(raw);
  if (step) track(step);
  removeTempCaptionArtifact(lastSrtPath);
  const msg = humanError(raw);
  if (USER_FIXABLE.indexOf(step) >= 0) {
    setStatus('err', 'check the message');
    setProgress(0, msg);
    const disc = document.getElementById('logDisc');
    if (disc) disc.classList.remove('open');
    LAST_FAIL = null;
    showReportOffer(false);
    showRunFix(step);
    return;
  }
  setStatus('err', 'failed');
  // progLabel is an aria-live region, so this is announced as well as shown.
  setProgress(0, msg + ' See “Details for support” below.');
  // The Log as it is NOW: opening a review afterwards resets it, and the
  // report used to go out without the error (1.69).
  LAST_FAIL = { raw: String(raw || ''), step: step || '', at: Date.now(), log: String((document.getElementById('logBox') || {}).textContent || '').split('\n').slice(-60) };
  showReportOffer(true);
  showRunFix(step);
}

// ── Problem report (1.10.11) ────────────────────────────────────────────────
// After a failed run: "📨 Send problem report". Only on that tap, the error,
// the engine's last lines, the end of the Log (home folder and keys/tickets
// removed), the version, the system (Windows/macOS, memory, processors) and
// the Machine ID go to our bot, which forwards them to the owner — the cause
// of a failure on a customer's computer was otherwise invisible. Never any
// video, audio or captions.
let LAST_FAIL = null;
function showReportOffer(on) {
  const box = document.getElementById('reportBox');
  if (!box) return;
  box.style.display = on ? '' : 'none';
  const st = document.getElementById('reportStatus');
  if (st && on) { st.textContent = ''; st.style.display = 'none'; }
  const b = document.getElementById('reportBtn');
  if (b && on) b.disabled = false;
}
function scrubReport(s) {
  let out = String(s == null ? '' : s);
  try {
    const home = os.homedir();
    if (home) out = out.split(home).join('~');
  } catch (e) {}
  return out
    .replace(/AMH-[0-9A-Za-z-]{8,}/g, 'AMH-…')
    .replace(/\b[vt][12]\.[0-9A-Za-z._:-]{20,}/g, '[ticket]')
    .replace(/[A-Z2-9]{4}-[A-Z2-9]{4}\b/g, '[code]');
}
// 1.94.41 (V2): what support asked for in Telegram every time ("press Run
// diagnostics and send it") - but private: no project, file or clip names,
// only the program's own state. Sent as the last Log lines (the bot always
// shows the end of the Log).
async function reportChecks() {
  const out = ['── checks ──'];
  const has = (p) => { try { return !!p && fs.existsSync(p); } catch (e) { return false; } };
  out.push('panel ' + APP_VERSION + ' · ' + HOST_APP + ' · runtime ' + (RUNTIME ? 'found' : 'MISSING') +
    ' · python ' + (has(PYTHON) ? 'ok' : 'MISSING') + ' · ffmpeg ' + (has(FFMPEG) ? 'ok' : 'MISSING') +
    ' · model ' + (MODEL_MISSING ? 'MISSING' : 'ok') + ' · styles ' + (STYLE_OK ? 'ok' : 'off'));
  out.push('extension folder ' + (has(path.join(EXT_DIR, 'CSXS', 'manifest.xml')) ? 'ok' : 'WRONG') + ': ' + EXT_DIR);
  if (IS_AE) out.push('After Effects code: ' + (AE_LOAD.ok ? 'loaded' : 'NOT loaded' + (AE_LOAD.err ? ' — ' + AE_LOAD.err : '')));
  out.push('live canvas: ' + (!liveCanvasOn() ? 'off' : LC.failed ? 'FAILED — ' + LC.failed : LC.draws ? LC.draws + ' draws, last ' + LC.lastMs + ' ms' : 'not used yet') +
    ' · renderer ' + (lcVendor() ? 'installed' : 'MISSING'));
  const probe = await new Promise((resolve) => {
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; resolve('no answer in 3 s'); } }, 3000);
    try { csi.evalScript(HOST_PROBE_JSX, (r) => { if (!done) { done = true; clearTimeout(t); resolve(String(r || 'empty')); } }); }
    catch (e) { done = true; clearTimeout(t); resolve('error ' + (e && e.message)); }
  });
  out.push('host: ' + probe);
  if (!IS_AE) {
    try {
      const f = await evalScript('amh_fadeProbe()', 3000);
      if (f && f.ok) out.push('smooth joins: ' + (f.fade || '') + (f.api ? ' · ' + f.api : ''));
    } catch (e) {}
  }
  // the engine checks start programs (a few seconds): only after a run the engine itself failed
  if (IS_WIN && LAST_FAIL && ['err_av_blocked', 'err_engine'].indexOf(LAST_FAIL.step) >= 0) (await engineChecks()).forEach((l) => out.push(l));
  return out;
}
// 1.95.11 (a paying customer: "spawn UNKNOWN" with every check ok, Smart App
// Control off - still blocked): "python ok" only meant the file EXISTS. Start
// it for real and say why Windows refuses: the file (size, a real program?),
// Windows' own words when cmd.exe starts it, the antivirus products Windows
// knows, the system. One report names the cause - no photos back and forth.
function runQuiet(file, args, opts) {
  return new Promise((resolve) => {
    const guard = setTimeout(() => resolve({ err: { code: 'TIMEOUT' }, out: '', errOut: '' }), 20000);
    try {
      execFile(file, args, Object.assign({ windowsHide: true, timeout: 15000 }, opts || {}), (err, so, se) => {
        clearTimeout(guard);
        resolve({ err, out: String(so || '').trim(), errOut: String(se || '').trim() });
      });
    } catch (e) { clearTimeout(guard); resolve({ err: e, out: '', errOut: '' }); }
  });
}
async function engineChecks() {
  const out = [];
  try {
    const st = fs.statSync(PYTHON);
    let mz = '?';
    try { const fd = nodeFs.openSync(PYTHON, 'r'); const b = Buffer.alloc(2); nodeFs.readSync(fd, b, 0, 2, 0); nodeFs.closeSync(fd); mz = b.toString('latin1') === 'MZ' ? 'program' : 'NOT a program'; } catch (e) { mz = 'unreadable (' + (e.code || e.message) + ')'; }
    out.push('engine file: ' + st.size + ' bytes · ' + mz);
  } catch (e) { out.push('engine file: ' + (e.code || e.message)); }
  const direct = await runQuiet(PYTHON, ['-E', '-s', '-c', 'print(12345)']);
  out.push('engine start: ' + (direct.out === '12345' ? 'ok' : 'FAILED ' + ((direct.err && (direct.err.code || direct.err.message)) || '') + (direct.errOut ? ' · ' + direct.errOut.slice(0, 200) : '')));
  if (direct.out !== '12345') {
    // cmd.exe prints Windows' own reason ("contains a virus", "not compatible",
    // "blocked by your administrator"...) where Node only says UNKNOWN
    const viaCmd = await runQuiet('cmd.exe', ['/d', '/s', '/c', '"' + '"' + PYTHON + '" -E -s -c "print(12345)"' + '"'], { windowsVerbatimArguments: true });
    out.push('engine via cmd: ' + (viaCmd.out === '12345' ? 'ok' : (viaCmd.errOut || viaCmd.out || (viaCmd.err && viaCmd.err.message) || '').replace(/\s+/g, ' ').slice(0, 300)));
  }
  const av = await runQuiet('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct | ForEach-Object { $_.displayName }']);
  out.push('antivirus: ' + ((av.out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).join(', ') || 'unknown'));
  out.push('smart app control: ' + (SAC_STATE || 'unknown') + ' · windows ' + os.release() + ' ' + (process.env.PROCESSOR_ARCHITECTURE || os.arch()));
  return out;
}
function buildReport(extra) {
  const logLines = ((LAST_FAIL && LAST_FAIL.log) || String((document.getElementById('logBox') || {}).textContent || '').split('\n').slice(-60))
    .concat(Array.isArray(extra) ? extra : []);
  let sys = {};
  try {
    sys = {
      platform: process.platform, release: os.release(), arch: process.arch,
      ram_gb: Math.round(os.totalmem() / 1e8) / 10, free_gb: Math.round(os.freemem() / 1e8) / 10,
      cpus: (os.cpus() || []).length,
    };
  } catch (e) {}
  return {
    mid: MACHINE_ID, v: APP_VERSION, host: TRACK_HOST, sys,
    licensed: !!LICENSED,
    trial: TRIAL_MIN ? (TRIAL_MIN.status + ' ' + (TRIAL_MIN.week ? 'week, ' + (TRIAL_MIN.running ? TRIAL_MIN.daysLeft + ' days' : 'not started') : fmtMinSec(TRIAL_MIN.seconds_left)) + ' left') : '',
    step: LAST_FAIL ? LAST_FAIL.step : '',
    error: scrubReport(LAST_FAIL ? (LAST_FAIL.raw || '(no message)') : '(no failure recorded)').slice(0, 500),
    tail: WORKER_TAIL.slice(-20).map(scrubReport),
    log: logLines.map(scrubReport),
  };
}
async function sendReport() {
  const b = document.getElementById('reportBtn');
  const st = document.getElementById('reportStatus');
  if (b) b.disabled = true;
  let checks = [];
  try { checks = await reportChecks(); } catch (e) { checks = ['checks failed: ' + (e && e.message)]; }
  const r = await apiPost('/api/report', buildReport(checks));
  track('report_sent');
  if (st) {
    st.textContent = L(r && r.ok
      ? 'Sent — thank you. We will look at it and reply in Telegram.'
      : 'Could not send — check the internet and try again, or send a screenshot of the Log to @AmharicCaptionsBot.');
    st.style.display = '';
  }
  if (b && !(r && r.ok)) b.disabled = false;
  return !!(r && r.ok);
}
// ── Feedback (1.10.12) ──────────────────────────────────────────────────────
// "💡 Ideas" in the footer: a short message (and, if they like, their
// Telegram @username) goes to the owner's bot with the Machine ID, version
// and whether this computer is licensed or on the free trial. Nothing else.
function openFeedback(on) {
  const card = document.getElementById('feedbackCard');
  if (!card) return;
  card.classList.toggle('show', !!on);
  if (on) dlgOpen(card, () => openFeedback(false)); else dlgClose(card);
  const st = document.getElementById('feedbackStatus');
  if (st && on) { st.textContent = ''; st.style.display = 'none'; }
  const send = document.getElementById('feedbackSend');
  if (send && on) send.disabled = false;
}
async function sendFeedback() {
  const box = document.getElementById('feedbackText');
  const tgBox = document.getElementById('feedbackTg');
  const st = document.getElementById('feedbackStatus');
  const send = document.getElementById('feedbackSend');
  const text = String((box && box.value) || '').trim();
  const say = (m) => { if (st) { st.textContent = L(m); st.style.display = ''; } };
  if (text.length < 3) { say('Write a few words first.'); return; }
  const tg = String((tgBox && tgBox.value) || '').trim().replace(/^(?:https?:\/\/)?t\.me\//i, '').replace(/^@?/, '@');
  if (send) send.disabled = true;
  const r = await apiPost('/api/feedback', {
    mid: MACHINE_ID, v: APP_VERSION, host: TRACK_HOST, text: text.slice(0, 1500),
    tg: /^@[A-Za-z0-9_]{4,32}$/.test(tg) ? tg : '',
    licensed: !!LICENSED,
    trial: TRIAL_MIN ? (TRIAL_MIN.status + ' ' + (TRIAL_MIN.week ? 'week, ' + (TRIAL_MIN.running ? TRIAL_MIN.daysLeft + ' days' : 'not started') : fmtMinSec(TRIAL_MIN.seconds_left)) + ' left') : '',
  });
  track('feedback_sent');
  if (r && r.ok) {
    if (box) box.value = '';
    say('Thank you! We read every message.');
  } else {
    if (send) send.disabled = false;
    say('Could not send — check the internet and try again.');
  }
}
function initFeedback() {
  openFeedback(false);
  const link = document.getElementById('feedbackLink');
  if (link) link.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); openFeedback(true); });
  const send = document.getElementById('feedbackSend');
  if (send) send.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); sendFeedback(); });
  const close = document.getElementById('feedbackCancel');
  if (close) close.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); openFeedback(false); });
}

function initReport() {
  showReportOffer(false);
  const b = document.getElementById('reportBtn');
  if (b) b.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); sendReport(); });
}

async function runSelectedClip() {
  log('Checking your selected clip…');
  const c = await getSelectedClip();
  if (!c.ok || !c.sourcePath) throw new Error(c.error || 'No selected clip.');
  // 1.94.11: several clips selected -> all of them, in one pass
  if (Array.isArray(c.others) && c.others.length) {
    const all = [c].concat(c.others).map((x) => ({ name: x.name, sourcePath: x.sourcePath, sourceIn: Number(x.sourceIn) || 0,
      duration: Number(x.duration) || 0, timelineStart: Number(x.timelineStart) || 0, timelineEnd: Number(x.timelineEnd) || 0 }))
      .filter((x) => x.duration >= 0.5)
      .sort((a, b) => a.timelineStart - b.timelineStart);
    log('✓ ' + all.length + ' selected clips: ' + all.map((x) => x.name).slice(0, 6).join(', ') + (all.length > 6 ? '…' : ''));
    if (c.skippedRetimed) log('Skipping ' + c.skippedRetimed + ' selected clip(s) with a speed change or reverse.');
    await runWorkArea({ ok: true, clips: all, unsupported: [], inPoint: 0, outPoint: 1e12, sequence: c.sequence || '',
      label: all.length + ' selected clips' });
    return;
  }
  setPreviewMedia([{ path: c.sourcePath, offset: c.sourceIn - c.timelineStart, from: c.timelineStart,
    to: c.timelineStart + c.duration }]);
  log('✓ Clip: ' + c.name + (c.via ? ('  [' + c.via + ']') : ''));
  log('  on the timeline ' + fmtClipTime(c.timelineStart) + '–' + fmtClipTime(c.timelineStart + c.duration) +
    (c.sourceIn > 0.05 ? ' (from ' + fmtClipTime(c.sourceIn) + ' of the file)' : ''));
  log('Listening to ' + c.duration.toFixed(1) + 's of audio…');

  // 2026-11: a sliver (a leftover of a razor cut) — say what to do, before any
  // free minute is touched or the engine starts
  if (c.duration < 0.5) {
    log(L('ERROR: The clip at the playhead is only ' + c.duration.toFixed(2) + ' s long — select the clip you want on the timeline (click it), or choose Work area or Whole edit, then press Generate again.'));
    return;
  }

  // Clean base name WITHOUT any media extension ("mehari", not "mehari.mp3").
  // Embedding ".mp3" in the temp SRT filename confuses Premiere's media-type
  // detection so it stops importing the file as a caption track.
  const cleanName = (c.name.replace(/\.[^.]+$/, '') || 'captions');

  const outSrt = path.join(os.tmpdir(), 'amh_captions_' + Date.now() + '.srt');
  lastSrtPath = outSrt;
  setProgress(0.15, 'Transcribing…');

  // Drive the bar from the engine's real per-window progress instead of
  // parking it at a fixed percentage. Before this, a single clip — the
  // DEFAULT source — sat at 40% with "Transcribing…" from start to finish,
  // so a ten-minute interview looked exactly like a hang and invited the user
  // to kill Premiere mid-run. Batch mode already had per-clip progress; this
  // gives the single-clip path the same honesty.
  // Window work spans 0.15 -> 0.9, leaving room for extraction before and
  // placement after.
  // Short clips (single window) emit no per-window progress, so show an
  // indeterminate pulsing bar until the first real progress event arrives.
  const startedAt = Date.now();
  setWindowProgress(startedAt);
  setIndeterminate(true);
  setProgress(0.5, 'Transcribing…');

  // Bake the clip's absolute timeline position into the SRT timestamps (so the
  // cues carry their real timeline times), then place the caption band at 0.
  let r;
  LIVE_WANTED = { outSrt, label: cleanName };
  try {
    try {
      r = await transcribe(c.sourcePath, outSrt,
        { sourceIn: c.sourceIn, duration: c.duration }, c.timelineStart);
    } catch (e) {
      // The video file has no sound, but the voice is a clip on an audio
      // track under it: use that, for the same part of the timeline (1.16.8).
      const alt = c.audioAlt;
      if (!alt || !alt.sourcePath || !NO_AUDIO_RE.test(String((e && e.message) || e))) throw e;
      log('The video has no sound — using the audio under it: ' + alt.name);
      r = await transcribe(alt.sourcePath, outSrt,
        { sourceIn: alt.sourceIn, duration: alt.duration }, alt.timelineStart);
    }
  } finally {
    // Always clear, including on cancel or error — a stale reporter would
    // otherwise keep moving the bar during the next run.
    clearWindowProgress();
    LIVE_WANTED = null;
  }
  setProgress(0.9, 'Transcription complete');

  if (!r.cues.length) notify('No speech detected in this audio — nothing to place.', 'warn');
  log('Done writing captions.');

  // Review flow: let the user edit before anything hits the timeline (or
  // finish the review that opened while it was still working).
  await showRunResult(outSrt, cleanName, r);
}

// Why Work Area / Whole Edit found nothing, in words the editor can act on
// (customer report, 1.10.15: "no clips" alone did not say what to do).
let NO_CLIPS_HELP = '';
function fmtClipTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(r).padStart(2, '0');
}
function noClipsHelp(info, unsupportedCount) {
  if (info && info.outside && info.outside.count) {
    return 'The Work Area bar is not over your clips (they are at ' + fmtClipTime(info.outside.first) +
      '–' + fmtClipTime(info.outside.last) + '). Drag the Work Area bar over them, or choose Whole Edit.';
  }
  if (unsupportedCount) {
    return 'These clips have a speed change or play in reverse, so captions cannot follow them. ' +
      'Set the speed to 100% (right-click › Speed/Duration), or export the audio and caption that file.';
  }
  if (info && info.noMedia) {
    return 'These clips have no media file (titles, graphics, adjustment layers). ' +
      'Put the video or audio with the speech on the timeline, then try again.';
  }
  return IS_AE ? 'There are no video or audio layers in this composition.'
               : 'There are no clips on this timeline. Open the sequence with your video, then try again.';
}

// `given` (1.94.11): several selected clips, already read — the same proven
// path as the Work Area (one pass, each clip's captions at its own place)
async function runWorkArea(given) {
  NO_CLIPS_HELP = '';
  if (!given) log('Reading your edit area…');
  const info = given || await getSequenceInfo(SOURCE === 'whole');
  if (!info.ok || !info.clips) throw new Error(info.error || 'No sequence info.');
  const unsupported = Array.isArray(info.unsupported) ? info.unsupported : [];
  if (unsupported.length) {
    log('Skipping ' + unsupported.length + ' clip(s) with unsupported speed/retime/reverse mapping.');
    unsupported.slice(0, 8).forEach((u) => log('  - ' + (u.name || 'unnamed clip') + ': ' + (u.reason || 'unsupported')));
  }
  const clips = (info.clips || []).filter((c) => !c.unsupported);
  setPreviewMedia(clips.map((c) => ({ path: c.sourcePath, offset: c.sourceIn - c.timelineStart,
    from: c.timelineStart, to: c.timelineStart + c.duration })));
  if (clips.length === 0) {
    NO_CLIPS_HELP = noClipsHelp(info, unsupported.length);
    log('Nothing to transcribe: ' + NO_CLIPS_HELP);
    throw new Error('No audio-bearing clips with a resolvable source in this range.');
  }
  // Whole-edit mode: ignore the work-area bounds (transcribe every clip).
  const rangeLabel = given ? given.label : (SOURCE === 'whole')
    ? 'whole edit (all clips)'
    : 'work area ' + info.inPoint.toFixed(2) + 's → ' +
      (info.outPoint >= 1e10 ? 'end' : info.outPoint.toFixed(2)) + 's';
  log('Found ' + clips.length + ' clip(s) to transcribe (' + rangeLabel + ').');
  log('Extracting audio per clip, then writing captions in one pass…');

  const outSrt = path.join(os.tmpdir(), 'amh_sequence_' + Date.now() + '.srt');
  lastSrtPath = outSrt;
  const stamp = Date.now();
  // Wire per-window progress from the engine (long clips) into the batch bar.
  // Short clips show an indeterminate pulsing bar until the first window event.
  setWindowProgress(Date.now());
  setIndeterminate(true);
  setProgress(0.5, 'Preparing…');

  // Fast path: if every clip (by path+offset+mtime) is in the transcript cache,
  // skip audio extraction AND transcription entirely.
  // Per-clip cache: build an item per clip and look each one up. Only clips
  // whose key changed are extracted + transcribed below.
  const items = clips.map((clip) => ({
    offset: clip.timelineStart, name: clip.name, duration: clip.duration,
    sourcePath: clip.sourcePath, sourceIn: clip.sourceIn, cached: null
  }));
  // Clips sharing timeline time are never served from cache — their cues
  // cannot be attributed to one clip, and doing so duplicates captions on the
  // next run. Entries written by an older build may still exist, so this also
  // guards against a stale one.
  const ambiguous = overlappingItems(items);
  for (const it of items) {
    if (it.sourcePath && !ambiguous.has(it)) it.cached = cacheLookup(clipCacheKey(it));
  }

  // Fast path: every clip already cached → skip extraction AND transcription.
  if (items.length && items.every((it) => it.cached)) {
    setProgress(0.95, 'Reading cached captions');
    const all = [];
    for (const it of items) for (const c of it.cached.cues) all.push(c);
    all.sort((a, b) => a.start - b.start);
    fs.writeFileSync(outSrt, srtFromCues(all), 'utf8');
    protectTempFile(outSrt);
    lastCues = all;
    lastSrtPath = outSrt;
    if (all.length === 0) notify('No speech detected in these clips — nothing to place.', 'warn');
    log('Done — ' + all.length + ' captions written (' +
        items.length + ' clip(s) cached).');
    track('cap_new');
    await openReview(outSrt, 'sequence', 0, { projectId: info.sequence });
    return;
  }

  const misses = items.filter((it) => !it.cached);
  if (misses.length < items.length) {
    log('Using cached captions for ' + (items.length - misses.length) +
        ' unchanged clip(s); transcribing ' + misses.length + ' changed clip(s).');
  }
  let extractionFailures = 0;
  try {
    for (let n = 0; n < misses.length; n++) {
      if (cancelRequested) {
        log('Cancelled by user.');
        removeTempCaptionArtifact(outSrt);
        lastSrtPath = null;
        return;
      }
      const it = misses[n];
      setProgress((n + 1) / misses.length / 2, 'Extracting audio ' + (n + 1) + '/' + misses.length);
      const wav = path.join(os.tmpdir(), 'amh_extract_' + stamp + '_' + n + '.wav');
      try {
        await extractAudio(it, wav);
        it.wav = wav;
      } catch (e) {
        extractionFailures += 1;
        it.extractionError = String((e && e.message) || e);
        log('WARNING: skipped "' + (it.name || path.basename(it.sourcePath || 'clip')) +
            '" — ' + it.extractionError);
        try { fs.unlinkSync(wav); } catch (cleanupError) {}
      }
    }

    if (cancelRequested) { log('Cancelled by user.'); return; }
    if (extractionFailures) {
      log('Skipped ' + extractionFailures + ' clip(s) whose audio could not be extracted.');
    }

    // Cached clips plus successfully extracted clips are transcribed together;
    // failed clips are excluded rather than poisoning the whole batch.
    const batchItems = items.filter((it) => !it.extractionError);
    if (!batchItems.length) {
      throw new Error('No clip audio could be prepared for transcription.');
    }

    log('Transcribing ' + batchItems.length + ' clip(s) in one pass…');
    const batchStart = Date.now();
    LIVE_WANTED = { outSrt, label: 'sequence', projectId: info.sequence };
    const r = await transcribeBatch(batchItems, outSrt, (msgOrN, total, name) => {
      // Warm-worker callback passes {at, of, name}; one-shot passes (n, total, name).
      const done = typeof msgOrN === 'object' ? msgOrN.at : msgOrN;
      const ofTotal = typeof msgOrN === 'object' ? msgOrN.of : total;
      const label = typeof msgOrN === 'object' ? msgOrN.name : name;
      // Live ETA from measured throughput.
      const elapsedSec = (Date.now() - batchStart) / 1000;
      const secPerClip = done > 0 ? elapsedSec / done : 0;
      const etaSec = secPerClip * (ofTotal - done);
      const etaText = etaSec > 0 ? (' · ~' + Math.ceil(etaSec) + 's left') : '';
      setProgress(0.5 + (done / Math.max(1, ofTotal)) * 0.5,
        'Transcribing ' + done + '/' + ofTotal + etaText +
        (label && label.trim() ? ' (' + path.basename(label) + ')' : ''));
    });

    LIVE_WANTED = null;
    if (!r.cues.length) notify('No speech detected in these clips — nothing to place.', 'warn');
    log('Done — ' + r.cues.length + ' captions written.');
    await showRunResult(outSrt, 'sequence', r, info.sequence);
  } finally {
    // Always remove every temporary WAV, including failures and cancellation.
    for (const it of items) {
      if (it.wav) { try { fs.unlinkSync(it.wav); } catch (e) {} }
    }
    // Temporary WAVs are gone; do not retain audio paths after this block.
    clearWindowProgress();
    LIVE_WANTED = null;
  }
}

// ------------------------------------------------------------ choose file
async function runFromFile(input) {
  if (reviewPlacing) {
    log('Wait for the current placement to finish.');
    return;
  }
  if (runInProgress || runStartInProgress) {
    log('A transcription is already running. Wait for it to finish or cancel it first.');
    return;
  }
  if (!input.files || input.files.length === 0) return;
  const f = input.files[0];
  clearLog();
  if (!f.path) {
    log('ERROR: CEP did not expose a filesystem path for "' + f.name + '".');
    log('On this Premiere build the file picker returns no path. Try the ' +
        '"Selected Clip" or "Work Area" source instead.');
    return;
  }
  try {
    localStorage.setItem('amh.lastFile', JSON.stringify({ path: f.path, name: f.name }));
  } catch (e) {}
  log('Using chosen file: ' + f.name);
  log('Path: ' + f.path);
  return runFile(f.path, f.name);
}

async function runFile(filePath, fileName) {
  LAST_RUN_FILE = { path: filePath, name: fileName };
  if (reviewOpen) closeReview();
  setPreviewMedia([{ path: filePath, offset: 0 }]);
  track('run_click');
  clearLog();
  cancelRequested = false;
  reviewTrialCharged = false;
  runFailed = false;
  activeRunId = newRunId();
  if (!RUNTIME || !PYTHON || !FFMPEG || !fs.existsSync(PYTHON) || !fs.existsSync(FFMPEG)) {
    track('blocked_runtime');
    log('ERROR: Transcription runtime is missing or incomplete.');
    log('Reinstall the correct platform build and restart Premiere.');
    engineMissing();
    return;
  }
  if (!modelReadyForRun(() => runFile(filePath, fileName))) return;
  runStartInProgress = true;
  try { await refreshTrialFromServer(); }
  finally { runStartInProgress = false; }
  if (cancelRequested) return;
  if (!assertCanRun(() => runFile(filePath, fileName))) return;
  runInProgress = true;
  setBusy(true);
  setProgress(0, '');
  try {
    const base = filePath.replace(/\.[^.]+$/, '');
    const outSrt = path.join(os.tmpdir(), 'amh_file_' + Date.now() + '.srt');
    lastSrtPath = outSrt;
    const cleanName = (fileName || path.basename(base) || 'captions').replace(/\.[^.]+$/, '');
    log('Writing captions… this can take a minute.');
    setWindowProgress(Date.now());
    setIndeterminate(true);
    setProgress(0.5, 'Transcribing…');
    let r;
    LIVE_WANTED = { outSrt, label: cleanName };
    try {
      r = await transcribe(filePath, outSrt);
    } finally {
      clearWindowProgress();
      LIVE_WANTED = null;
    }
    setProgress(0.9, 'Transcription complete');
    if (!r.cues.length) notify('No speech detected in this audio — nothing to place.', 'warn');
    log('Done writing captions.');
    await showRunResult(outSrt, cleanName, r);
  } catch (e) {
    if (!cancelRequested) {
      const raw = (e && e.message) ? e.message : String(e);
      log('ERROR: ' + raw);
      failRun(raw);
    }
  } finally {
    if (cancelRequested) {
      removeTempCaptionArtifact(lastSrtPath);
      lastSrtPath = null;
    }
    if (TRIAL_CHARGED_RUN && (cancelRequested || runFailed)) refundTrialRun();
    else TRIAL_CHARGED_RUN = null;
    runInProgress = false;
    setBusy(false);
    if (!cancelRequested && !runFailed) setProgress(0, '');
    updateLicenseUI();
  }
}

// ── Captions for another video of a Studio project (1.29.0) ────────────────
// The same engine and the same rules as a normal run (runtime, model,
// license or free minutes, refund when it fails), but the open review, its
// captions and its file are left exactly as they are. -> the captions.
// 1.94.2 (owner: "the user can not cancel" Make captions in the Studio): ■ Stop
// there = the panel's Cancel — the engine stops, free minutes are given back.
function cancelCaptions() {
  if (!runInProgress) return false;
  cancelRequested = true;
  try { if (activeChild) activeChild.kill(); } catch (e) {}
  try { if (warmChild && !warmChild.killed) warmChild.kill(); } catch (e) {}
  return true;
}
if (typeof window !== 'undefined') window.__amhCancelCaptions = cancelCaptions;
// hooks (1.94.8): onProgress(fraction 0-1, seconds left or 0), onPartial(cues so far)
let EXTRA_HOOKS = null;
async function transcribeExtra(filePath, hooks) {
  if (runInProgress || runStartInProgress) throw new Error(L('Captions are already being made — wait for them to finish.'));
  if (!RUNTIME || !PYTHON || !FFMPEG || !fs.existsSync(PYTHON) || !fs.existsSync(FFMPEG)) {
    throw new Error(L('The transcription runtime is missing — reinstall the app.'));
  }
  if (!modelReadyForRun(null)) throw new Error(L('The Amharic model is downloading — try again when it is ready.'));
  runStartInProgress = true;
  try { await refreshTrialFromServer(); } finally { runStartInProgress = false; }
  // 1.94.3: a new computer's first minutes (without Telegram) — WAIT for them.
  // Before, the request went out and the job failed at once with "No free
  // minutes left"; the minutes arrived a moment later, the editor had left
  // (Studio, 30 days: ~100 stopped at "none yet", ~10 got the first minutes).
  await starterBeforeJob();
  if (!assertCanRun(null)) {
    const st = TRIAL_MIN ? TRIAL_MIN.status : null;
    throw new Error(L(giftDays() ? 'You have a gift: 7 days free. Press 🎁 Open my gift.'
      : weekPlan() && st === 'none' ? 'Start your free days first: press 🎁 Start — Telegram opens, press START there.'
      : st === 'none' || (st && trialMoreMinutes())
      ? 'Get your free minutes first: press 🎁 Get free minutes — Telegram opens, press START there.'
      : !st ? 'Connect to the internet for the free trial (a license works offline).'
        : st === 'expired' ? 'Your free trial time has ended. Buy a license to keep making captions.'
          : weekPlan() ? 'You captioned 10 hours of video, the limit of the free days. Buy a license to keep going.'
          : 'No free minutes left — a license makes captions for every video.'));
  }
  await audioTipWait();
  const keep = { cues: lastCues, srt: lastSrtPath, charged: reviewTrialCharged };
  const outSrt = path.join(os.tmpdir(), 'amh_extra_' + Date.now() + '.srt');
  cancelRequested = false;
  runFailed = false;
  activeRunId = newRunId();
  runInProgress = true;
  track('run_click');
  EXTRA_HOOKS = hooks || null;
  if (hooks && hooks.onProgress) {
    // the engine's "[progress] done/total" lines (one per 20 s of a long video)
    let first = null;
    const t0 = Date.now();
    windowProgress = (done, total) => {
      let left = 0;
      if (!first) first = { done, at: done > 0 ? t0 : Date.now() };
      if (done > first.done && done < total) left = Math.round(((Date.now() - first.at) / (done - first.done)) * (total - done) / 1000);
      try { hooks.onProgress(Math.max(0, Math.min(1, done / total)), left); } catch (e) {}
    };
  }
  try {
    // 1.95.136: an edit from DaVinci made of several recordings is read one
    // recording at a time (studio_dvlink.js gives the parts): next to a loud
    // voice the engine lost whole sentences of another recording
    const parts = (hooks && hooks.parts) || [];
    let r;
    if (parts.length > 1) {
      const all = parts.reduce((s, q) => s + q.duration, 0), show = windowProgress;
      let at = 0;
      const upTo = (n) => parts.slice(0, n).reduce((s, q) => s + q.duration, 0);
      if (show) windowProgress = (done, total) => show(upTo(at) + parts[at].duration * done / (total || 1), all);
      r = await transcribeBatch(parts, outSrt, (m) => {
        at = Math.max(0, Math.min(parts.length, Number(m && m.at) || Number(m) || 1) - 1);
        if (show) show(upTo(at), all);
      });
    } else r = await transcribe(filePath, outSrt);
    // 1.94.4: the Studio's captions were never counted (nor its errors) —
    // the 30-day report showed 16 for 434 Studio computers
    track('cap_new');
    return (r.cues || []).map((c) => Object.assign({}, c));
  } catch (e) {
    runFailed = true;
    if (!cancelRequested) {
      const step = errorStep(e && e.message || e);
      if (step) track(step);
      // 1.95.128: the Studio showed "spawn UNKNOWN" as it is, with no way out
      if (ENGINE_FIX_STEPS.indexOf(step) >= 0 && engineFixOffered()) {
        LAST_FAIL = { raw: String((e && e.message) || e), step, at: Date.now(), log: String(($('logBox') || {}).textContent || '').split('\n').slice(-60) };
        const err = new Error(L(humanError(e && e.message || e)));
        err.engineFix = true;
        throw err;
      }
    }
    throw e;
  } finally {
    EXTRA_HOOKS = null;
    windowProgress = null;
    if (TRIAL_CHARGED_RUN && (cancelRequested || runFailed)) refundTrialRun();
    else TRIAL_CHARGED_RUN = null;
    lastCues = keep.cues;
    lastSrtPath = keep.srt;
    reviewTrialCharged = keep.charged;
    runInProgress = false;
    try { fs.unlinkSync(outSrt); } catch (e) {}
    updateLicenseUI();
  }
}

// ------------------------------------------------------------------ wiring
// ── One-time model download (lite packages) ────────────────────────────────
// Runs runtime/amh_model.py download, which resumes a partial file, verifies
// every file's SHA-256 and only then marks the model complete. Pause kills the
// child; the partial file stays, so Resume continues from the same byte.
//
// 1.10.17: of 25 computers that needed the model in two days, 6 never started
// the download (Generate was greyed out with no word why) and 2 stopped when
// the internet dropped (the download then waited for a tap). Now Generate
// always answers: it starts the download and the captions follow by
// themselves; a dropped connection is retried by itself (it keeps every byte);
// the card shows the time left.
let modelChild = null;
let MODEL_RESUME = null;       // the job to start when the model is ready
const MODEL_STARTED_KEY = 'amh.model.started';
const MODEL_PAUSED_KEY = 'amh.model.paused';
let MODEL_RETRY = { n: 0, timer: null, tick: null, at: 0 };
const MODEL_RETRY_S = [10, 20, 30, 60, 60, 120, 120, 300, 300, 300];
let MODEL_SPEED = { t: 0, bytes: 0, bps: 0 };
function modelReadyForRun(resume) {
  if (!MODEL_MISSING) return true;
  track('blocked_model');
  if (resume) MODEL_RESUME = resume;
  log('First the Amharic model is downloaded (' + mb(MODEL_TOTAL_BYTES) + ' MB, one time only).');
  log('Your captions start by themselves when it is ready.');
  // 1.94.41: a job waiting for the model is queued, not failed (the pill was red)
  // (1.95.73: the Studio's wait too: downloading is not a fault)
  setStatus('busy', L('captions start when the model is ready'));
  if (!modelChild) {
    if (MODEL_UI.state === 'retrying') retryModelNow();
    else startModelDownload();
  }
  const card = $('modelCard');
  if (card && typeof card.scrollIntoView === 'function') { try { card.scrollIntoView({ block: 'center' }); } catch (e) {} }
  return false;
}
function clearModelRetry() {
  if (MODEL_RETRY.timer) clearTimeout(MODEL_RETRY.timer);
  if (MODEL_RETRY.tick) clearInterval(MODEL_RETRY.tick);
  MODEL_RETRY.timer = null; MODEL_RETRY.tick = null;
}
function retryModelNow() {
  clearModelRetry();
  if (MODEL_MISSING && !modelChild) startModelDownload();
}
// The connection dropped: try again by itself, later and later. Every byte
// already downloaded is kept (amh_model.py resumes with HTTP Range).
// 1.42: never gives up while the program is open — after the list, every
// 5 minutes (Ethiopian connections often come back after a long while).
function scheduleModelRetry() {
  clearModelRetry();
  const wait = MODEL_RETRY_S[Math.min(MODEL_RETRY.n, MODEL_RETRY_S.length - 1)];
  MODEL_RETRY.n++;
  MODEL_RETRY.at = Date.now() + wait * 1000;
  modelUi('retrying');
  MODEL_RETRY.tick = setInterval(() => { if (MODEL_UI.state === 'retrying') setModelUi('retrying', MODEL_UI.done); }, 1000);
  MODEL_RETRY.timer = setTimeout(retryModelNow, wait * 1000);
}
function modelTimeLeft(done) {
  const now = Date.now();
  if (!MODEL_SPEED.t || done < MODEL_SPEED.bytes) { MODEL_SPEED = { t: now, bytes: done, bps: MODEL_SPEED.bps }; return ''; }
  const dt = (now - MODEL_SPEED.t) / 1000;
  if (dt >= 3) {
    const bps = (done - MODEL_SPEED.bytes) / dt;
    MODEL_SPEED = { t: now, bytes: done, bps: MODEL_SPEED.bps ? MODEL_SPEED.bps * 0.7 + bps * 0.3 : bps };
  }
  if (!MODEL_SPEED.bps || MODEL_SPEED.bps < 1000) return '';
  const left = Math.max(0, MODEL_TOTAL_BYTES - done) / MODEL_SPEED.bps;
  return left >= 90 ? ' · about ' + Math.round(left / 60) + ' min left' : ' · less than 2 min left';
}
function mb(n) { return Math.round(n / 1e6); }
// 1.81: /funnel 7 days — 22 people pressed Make captions and stopped at "no
// model", 6 of 35 downloads failed. When the download is slow or failing, the
// card offers the program WITH the model in Telegram (fast and resumable in
// Ethiopia; the owner keeps the full zip in the bot's 📥 Download).
const MODEL_TG_URL = 'https://t.me/AmharicCaptionsBot?start=dl';
const MODEL_TG_SLOW_S = 20 * 60;          // more than 20 minutes left = slow
function modelSecondsLeft(done) {
  if (!MODEL_SPEED.bps || MODEL_SPEED.bps < 1) return null;
  return Math.max(0, (MODEL_TOTAL_BYTES || 612e6) - (done || 0)) / MODEL_SPEED.bps;
}
function renderModelTg(state, done) {
  const box = $('modelTgBox');
  if (!box) return;
  const left = modelSecondsLeft(done);
  const why = state === 'retrying' || state === 'failed' ? 'stuck'
    : (state === 'running' && left !== null && left > MODEL_TG_SLOW_S ? 'slow' : '');
  box.style.display = why ? '' : 'none';
  if (!why) return;
  if (why === 'slow') track('model_dl_slow');      // 1.94.80: more than 20 minutes left
  const w = $('modelTgWhy');
  if (w) w.textContent = L(why === 'slow'
    ? 'Slow internet? Get the program with the Amharic model already inside — in Telegram, fast, and it continues if the connection drops.'
    : 'The download keeps stopping? Get the program with the Amharic model already inside — in Telegram.');
  const b = $('modelTg');
  if (b) b.textContent = L('📥 Get it in Telegram — model included');
}
function setModelUi(state, done) {
  const btn = $('modelBtn'), bar = $('modelBar'), label = $('modelLabel'), card = $('modelCard');
  if (!card) return;
  card.style.display = MODEL_MISSING || state === 'done' ? 'block' : 'none';
  const total = MODEL_TOTAL_BYTES || 1;
  if (bar && typeof done === 'number') bar.style.width = Math.min(100, (100 * done) / total).toFixed(1) + '%';
  if (state === 'idle') {
    btn.textContent = L('⬇ Download now — ' + mb(MODEL_TOTAL_BYTES) + ' MB, one time only');
    btn.disabled = false;
    if (label) label.textContent = L('Wi-Fi is best. Pause any time — it continues exactly where it stopped, nothing is lost.');
  } else if (state === 'running') {
    btn.textContent = L('Pause');
    btn.disabled = false;
    if (label) label.textContent = L('Downloading… ' + mb(done || 0) + ' / ' + mb(MODEL_TOTAL_BYTES) + ' MB' + modelTimeLeft(done || 0));
  } else if (state === 'retrying') {
    const s = Math.max(0, Math.ceil((MODEL_RETRY.at - Date.now()) / 1000));
    btn.textContent = L('Try now');
    btn.disabled = false;
    if (label) label.textContent = L('Internet connection lost at ' + mb(done || 0) + ' / ' + mb(MODEL_TOTAL_BYTES) +
      ' MB — trying again in ' + s + ' s. Nothing downloaded is lost.');
  } else if (state === 'paused') {
    btn.textContent = L('Resume download');
    btn.disabled = false;
    if (label) label.textContent = L('Paused at ' + mb(done || 0) + ' / ' + mb(MODEL_TOTAL_BYTES) + ' MB');
  } else if (state === 'failed') {
    btn.textContent = L('Resume download');
    btn.disabled = false;
    if (label) label.textContent = L('Download stopped. Check your internet and press Resume; it continues where it stopped.');
  } else if (state === 'waiting') {
    btn.textContent = L('Pause');
    btn.disabled = false;
    if (label) label.textContent = L('Connecting…');
  } else if (state === 'done') {
    btn.textContent = L('✓ Model ready');
    btn.disabled = true;
    if (label) label.textContent = '';
    setTimeout(() => { const c = $('modelCard'); if (c && !MODEL_MISSING) c.style.display = 'none'; }, 2500);
  }
  card.setAttribute('data-state', state);
  renderModelTg(state, done);
}
let MODEL_UI = { state: 'idle', done: 0 };
function modelUi(state, done) {
  MODEL_UI = { state, done: typeof done === 'number' ? done : MODEL_UI.done };
  // 1.95.73: a download on its way is not a red fault
  const going = state === 'waiting' || state === 'running';
  if (going && STATUS_EN === 'model needed') setStatus('busy', 'downloading the model');
  else if (!going && state !== 'retrying' && STATUS_EN === 'downloading the model') setStatus('busy', 'model needed');
  setModelUi(MODEL_UI.state, MODEL_UI.done);
  const card = $('modelCard');
  if (card) card.classList.toggle('dl-going', going);   // Pause is quiet while it runs
}
function modelDownloadFinished(dir) {
  MODEL_DIR = dir;
  MODEL_MISSING = false;
  AMH_ENV.AMH_MODEL_DIR = dir;
  modelUi('done', MODEL_TOTAL_BYTES);
  track('model_dl_ok');
  log('✓ Amharic model downloaded and verified: ' + dir);
  setStatus('ready', 'ready');
  renderHealthList();
  updateLicenseUI();
  clearModelRetry();
  const resume = MODEL_RESUME;
  MODEL_RESUME = null;
  if (resume && !runInProgress && !runStartInProgress) {
    log('✓ Model ready — starting your captions.');
    resume();
  }
}
function startModelDownload() {
  if (modelChild) return;
  const script = runtimePath('amh_model.py');
  if (!fs.existsSync(script)) { log('ERROR: amh_model.py is missing from the runtime. Reinstall.'); return; }
  clearModelRetry();
  MODEL_SPEED = { t: 0, bytes: 0, bps: 0 };
  modelUi('waiting');
  if (!MODEL_RETRY.n) track('model_dl_start');
  // 1.42: remember it was started (and not paused), so it goes on by itself
  // when the program opens again — after closing it or a restart.
  try { localStorage.setItem(MODEL_STARTED_KEY, '1'); localStorage.removeItem(MODEL_PAUSED_KEY); } catch (e) {}
  log('Downloading the Amharic model…');
  let out = '';
  let child;
  try {
    child = spawn(PYTHON, ['-E', '-s', script, 'download'], { env: AMH_ENV, windowsHide: true });
  } catch (e) {
    log('ERROR: could not start the model download: ' + (e.message || e));
    modelUi('failed');
    return;
  }
  modelChild = child;
  child.stdout.on('data', (buf) => {
    out += buf.toString('utf8');
    let nl;
    while ((nl = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, nl).trim();
      out = out.slice(nl + 1);
      const m = /^\[dl\] (\d+) (\d+)$/.exec(line);
      if (m) {
        const got = Number(m[1]);
        // 1.95.73: the first line only says what is already on the disk. Until a
        // byte arrives it stays "Connecting…" (offline it said "Downloading… 0"
        // for 40 s)
        if (child.__from == null) { child.__from = got; if (MODEL_UI.state === 'waiting') modelUi('waiting', got); continue; }
        if (MODEL_UI.state === 'waiting' || MODEL_UI.state === 'running') {
          // Bytes are flowing again: the next drop starts the waits over.
          if (got > MODEL_UI.done && MODEL_UI.state === 'running') MODEL_RETRY.n = 0;
          modelUi('running', got);
        }
        continue;
      }
      if (line.charAt(0) === '{') {
        try {
          const r = JSON.parse(line);
          if (r.ok && r.dir) child.__result = r;
          else if (r.error) { child.__err = r.error; log('Model download: ' + r.error); }
        } catch (e) {}
      }
    }
  });
  child.stderr.on('data', () => {});
  child.on('close', () => {
    modelChild = null;
    if (child.__result) { modelDownloadFinished(child.__result.dir); return; }
    if (child.__paused) { modelUi('paused'); return; }
    if (MODEL_RETRY.n === 0) { track('model_dl_fail'); track('mdlfail_' + failBucket(child.__err)); }
    scheduleModelRetry();
  });
  child.on('error', () => { modelChild = null; modelUi('failed'); track('model_dl_fail'); track('mdlfail_start'); });
}
function initModelDownload() {
  const btn = $('modelBtn');
  if (!btn) return;
  const tgb = $('modelTg');
  if (tgb) tgb.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); track('model_tg'); openUrl(MODEL_TG_URL); });
  if (!MODEL_MISSING) { const c = $('modelCard'); if (c) c.style.display = 'none'; return; }
  track('model_needed');
  // 1.94.80: started before and not paused, but the model is still missing:
  // the program was closed during the download (it goes on by itself now)
  try { if (localStorage.getItem(MODEL_STARTED_KEY) === '1' && localStorage.getItem(MODEL_PAUSED_KEY) !== '1') track('model_dl_reopen'); } catch (e) {}
  btn.addEventListener('click', () => {
    if (modelChild) {
      track('model_dl_pause');
      modelChild.__paused = true;
      try { localStorage.setItem(MODEL_PAUSED_KEY, '1'); } catch (e) {}
      clearModelRetry();
      try { modelChild.kill(); } catch (e) {}
      return;
    }
    MODEL_RETRY.n = 0;
    retryModelNow();
  });
  // Internet back: do not wait for the timer.
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => { if (MODEL_UI.state === 'retrying') retryModelNow(); });
  }
  modelUi('idle', 0);
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setModelUi(MODEL_UI.state, MODEL_UI.done));
  // 1.42: started before and not paused -> continue by itself (never a first
  // download on its own: 612 MB can cost real money on mobile data)
  let started = false, paused = false;
  try { started = localStorage.getItem(MODEL_STARTED_KEY) === '1'; paused = localStorage.getItem(MODEL_PAUSED_KEY) === '1'; } catch (e) {}
  if (started && paused) modelUi('paused', 0);
  else if (started) setTimeout(() => { if (MODEL_MISSING && !modelChild && MODEL_UI.state === 'idle') { log('Continuing the Amharic model download…'); startModelDownload(); } }, 2500);
}

function setup() {
  applySettings();
  checkStyles();

  // Words-per-caption and Video shape only matter in Grouped mode: karaoke is
  // one word per caption, which always fits either shape. Hidden otherwise,
  // so the options card stays short.
  const syncStyleControls = () => {
    $('groupSize').disabled = (CAP !== 'grouped');
    const fmt = $('fmtField');
    if (fmt) fmt.style.display = (CAP === 'grouped') ? '' : 'none';
    // the number box only for an old setting above 5 (the row has 1-5)
    const gs = $('groupSizeField');
    if (gs) gs.style.display = (CAP === 'grouped' && GROUP_SIZE > 5) ? '' : 'none';
    syncWpc();
  };
  syncStyleControls();
  document.querySelectorAll('#wpcSeg button').forEach((b) => {
    b.addEventListener('click', () => { setWpc(Number(b.dataset.wpc)); syncStyleControls(); });
  });

  // Source segmented control
  document.querySelectorAll('#srcSeg button').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#srcSeg button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      SOURCE = b.dataset.src;
      saveSettings({ source: SOURCE });
    });
  });

  // Caption style segmented control
  document.querySelectorAll('#capSeg button').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#capSeg button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      CAP = b.dataset.cap;
      saveSettings({ cap: CAP });
      syncStyleControls();
    });
  });

  $('groupSize').addEventListener('input', (e) => {
    GROUP_SIZE = Math.max(1, Math.min(12, Number(e.target.value) || 3));
    saveSettings({ group: GROUP_SIZE });
    syncWpc();
  });
  document.querySelectorAll('#fmtSeg button').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('#fmtSeg button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      FORMAT = b.dataset.fmt === 'v' ? 'v' : 'h';
      MAX_CHARS = FORMAT_CHARS[FORMAT];
      saveSettings({ format: FORMAT, chars: MAX_CHARS });
      if (FMT_FRAME) FMT_PICKED = FMT_FRAME + ':' + FORMAT;     // 1.95.55 by hand: stays for this kind of frame
    });
  });

  $('runBtn').addEventListener('click', run);
  $('cancelBtn').addEventListener('click', () => {
    cancelRequested = true;
    try { if (activeChild) activeChild.kill(); } catch (e) {}
    try { if (warmChild && !warmChild.killed) warmChild.kill(); } catch (e) {}
  });

  $('fileInput').addEventListener('change', () => runFromFile($('fileInput')));

  $('diag').addEventListener('click', async (e) => {
    e.preventDefault();
    $('logDisc').classList.add('open');
    clearLog();
    log('Dumping project media tree…');
    const r = await runDiagnostics();
    if (r.ok && r.lines) {
      r.lines.forEach((l) => log(l));
      log('---');
      log('If every clip shows "path=(none)", Premiere is not exposing on-disk paths.');
    } else {
      log('ERROR: ' + (r.error || 'unknown'));
    }
    // 1.95.11: can the engine start at all (and if not, why)
    if (IS_WIN) { log('── engine ──'); (await engineChecks()).forEach((l) => log(scrubReport(l))); }
  });

  // Disclosures
  $('logDisc').addEventListener('click', () => {
    $('logDisc').classList.toggle('open');
  });

  // About: version + the attribution required by the CC-BY-4.0 licensed
  // acoustic model this product redistributes (snapwre/hohe-asr-amharic, a
  // fine-tune of badrex/Ethio-ASR-multilingual-600M).
  $('credits').addEventListener('click', (e) => {
    e.preventDefault();
    $('logDisc').classList.add('open');
    clearLog();
    log('Amharic Captions v' + APP_VERSION);
    log('---');
    log('Acoustic model: "hohe-asr-amharic" by snapwre (Hugging Face), fine-tuned');
    log('from "Ethio-ASR-multilingual-600M" by badrex.');
    log('License: CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).');
    log('Model page: https://huggingface.co/snapwre/hohe-asr-amharic');
    log('Converted to CTranslate2 int8 for offline CPU inference; no other changes.');
    log('Word model: a reduced copy of the same project\'s Amharic 5-gram (CC BY 4.0).');
    log('');
    log('Caption styles fonts, all SIL Open Font License 1.1:');
    log('Noto Sans Ethiopic and Noto Serif Ethiopic (https://github.com/notofonts/ethiopic),');
    log('Menbere (https://github.com/SorkinType/Menbere), Abyssinica SIL (https://software.sil.org/abyssinica/),');
    log('Agbalumo (https://github.com/SorkinType/Agbalumo), Hibur Mono by TypeHabesha (https://github.com/typehabesha/HiburMono),');
    log('the Senamirmir fonts Yebse, WashRa, Tint, Fantuwua, Jiret, Yigezu Bisrat Gothic (http://www.senamirmir.org).');
    log('');
    log('Desktop app, live caption style in the Studio player: JASSUB (MIT, https://github.com/ThaUnknown/jassub) =');
    log('libass + FreeType + HarfBuzz + FriBidi (LGPL-2.1) in WebAssembly; notices in app/vendor/NOTICE.txt.');
    log('');
    log('Voice activity detection: Silero VAD (https://github.com/snakers4/silero-vad).');
    log('License: MIT.');
    log('');
    log('Audio/video processing: FFmpeg (https://ffmpeg.org), bundled unmodified as a');
    log('separate executable and run as a child process. FFmpeg is licensed to you');
    log('under the GNU GPL. The full license text and a written offer for the');
    log('corresponding source code ship in the "legal" folder of the installed extension.');
    log('');
    log('Runtime: CPython (PSF-2.0) with CTranslate2 (MIT), NumPy (BSD-3-Clause),');
    log('onnxruntime (MIT) and soundfile (BSD-3-Clause).');
    log('Panel: Adobe CSInterface.js (BSD-3-Clause), json2 (Public Domain).');
    log('');
    log('Full per-component attribution: legal/THIRD-PARTY-NOTICES.md');
  });

  // Runtime availability.
  if (!RUNTIME) {
    setStatus('err', 'runtime missing');
    $('runBtn').disabled = true;
    log('ERROR: could not find the transcription runtime.');
    log('Expected it at:');
    log('  ' + path.join(EXT_DIR, 'runtime'));
    log('  or ' + DEV_RUNTIME);
    log('');
    log('This extension folder is: ' + EXT_DIR);
    log('If this path is NOT the ...\\extensions\\com.amharic.captions folder,');
    log('or if runtime/ is missing/nested inside another folder, re-extract the');
    log('zip so that js/, runtime/, jsx/ and CSXS/ sit directly inside the');
    log('com.amharic.captions folder. Then restart Premiere.');
    engineMissing();
  } else if (MODEL_MISSING && fs.existsSync(PYTHON) && fs.existsSync(FFMPEG)) {
    setStatus('busy', 'model needed');
    log('The Amharic model is not on this computer yet (' + Math.round(MODEL_TOTAL_BYTES / 1e6) + ' MB).');
    log('Press Generate (or "Download the Amharic model" at the top). It is a');
    log('one-time download; if the connection drops it continues where it stopped.');
  } else if (!fs.existsSync(PYTHON) || !fs.existsSync(FFMPEG) || !fs.existsSync(MODEL_DIR)) {
    setStatus('err', 'runtime incomplete');
    $('runBtn').disabled = true;
    log('ERROR: runtime found at ' + RUNTIME + ' but is incomplete.');
    log('  python: ' + (fs.existsSync(PYTHON) ? 'ok' : 'MISSING (' + PYTHON + ')'));
    log('  ffmpeg: ' + (fs.existsSync(FFMPEG) ? 'ok' : 'MISSING (' + FFMPEG + ')'));
    log('  model:  ' + (fs.existsSync(MODEL_DIR) ? 'ok' : 'MISSING (' + MODEL_DIR + ')'));
    log('Reinstall the correct runtime for your platform and restart Premiere.');
  } else {
    setStatus('ready', 'ready');
    // silero_vad.onnx is OPTIONAL to run (tools/build.sh will cut a zip without
    // it and amh_vad.py just returns no segments) — but its absence silently
    // changes transcription: speech-gap detection collapses to one segment, so
    // captions are cut and timed differently and accuracy moves measurably.
    // Losing that quietly is the worst outcome, so say so. Status stays 'ready'
    // because the panel really does still work. See TESTING.md 1.2j.
    if (!fs.existsSync(path.join(RUNTIME, 'silero_vad.onnx'))) {
      log('WARNING: silero_vad.onnx is missing from the runtime.');
      log('Transcription still works, but speech-gap detection is disabled,');
      log('which changes caption timing and accuracy. Re-extract the zip or');
      log('reinstall to restore it.');
    }
  }

  // P0 polish: token theme applied already; keep health + onboarding in sync.
  renderHealthList();
  initOnboarding();
  initSupport();
  initBuy();
  initLegal();
  initVersion();
  initReview();
  initModelDownload();
  initUpdateBanner();
  initWhatsNew();
  syncProgressRow();   // idle: no empty progress row
}

setup();
