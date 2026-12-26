/*
 * Amharic Captions — pure core helpers.
 *
 * Loaded as a classic <script> BEFORE main.js (so main.js can use these as
 * globals) and also requireable from Node for unit tests:
 *
 *   const core = require('./panel/js/core.js');
 *
 * Keep this file free of DOM / CEP / Node-fs dependencies so it stays testable.
 */
'use strict';

// ─────────────────────────────────────────────────────────────── SRT parsing
function parseSrt(text) {
  const cues = [];
  const blocks = String(text || '').split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim()).filter((l) => l.length);
    if (lines.length < 3) continue;
    const timeMatch = lines[1].match(/([\d:,.]+)\s*-->\s*([\d:,.]+)/);
    if (!timeMatch) continue;
    const toSec = (s) => {
      const p = s.trim().replace(',', '.').split(':');
      let sec = 0;
      for (const part of p) sec = sec * 60 + parseFloat(part);
      return sec;
    };
    const start = toSec(timeMatch[1]);
    const end = toSec(timeMatch[2]);
    const text = lines.slice(2).join('\n');
    if (text && start >= 0) cues.push({ start, end, text });
  }
  return cues;
}

function formatSrtTs(sec) {
  sec = Math.max(0, sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec - Math.floor(sec)) * 1000);
  const p = (n, w) => String(n).padStart(w, '0');
  return p(h, 2) + ':' + p(m, 2) + ':' + p(s, 2) + ',' + p(ms, 3);
}

// ──────────────────────────────────────────────────────── transcript cleanup
// Smart spacing/punctuation cleanup for caption lines. Runs per line so intended
// line breaks survive. Only normalizes whitespace, tightens spaces before
// punctuation, and adds one space after it (never between digits, so numbers
// like "1.5" and "1,000" are preserved). Ethiopic punctuation (። ፣ ፤ ፥ ፦) is
// treated the same as Latin punctuation.
const AMH_PUNCT_CHARS = '.,;:!?\u2026\u060c\u1362\u1363\u1364\u1365\u1366';
function cleanCueLines(text) {
  if (!text) return '';
  return String(text).split('\n').map((ln) => {
    return ln
      .replace(/[\u200b\u200c\u200d]/g, '')                       // zero-width
      .replace(/\s+/g, ' ')                                        // collapse spaces
      .replace(new RegExp('\\s+([' + AMH_PUNCT_CHARS + '])', 'g'), '$1')   // no space before punct
      // one space after punct (but not before digits, spaces or more punct)
      .replace(new RegExp('([' + AMH_PUNCT_CHARS + '])(?![\\s\\d])', 'g'), '$1 ')
      .trim();
  }).join('\n');
}

// ───────────────────────────────────────────────────────── cue serialization
// Optional 2-speaker diarization labels: cues may carry a `speaker` field
// ("S1"/"S2"). SRT/TXT use a "[S1] " prefix; VTT uses the <v> voice tag.
function speakerPrefix(cue) {
  return cue && cue.speaker ? '[' + cue.speaker + '] ' : '';
}

// Pull a leading "[S1] " (engine SRT/TXT label) or "S1: " out of cue.text and
// into cue.speaker, so exporters can emit the right tag per format. Idempotent.
function detectSpeaker(cue) {
  if (!cue || cue.speaker) return cue;
  const m = String(cue.text || '').match(/^\s*(?:\[(S\d+)\]|(S\d+):)\s*/);
  if (!m) return cue;
  // Preserve any other fields the cue already carries (e.g. `conf`) — only
  // text/speaker actually change here.
  return Object.assign({}, cue, { text: cue.text.replace(m[0], ''), speaker: m[1] || m[2] });
}

function normalizeCues(cues) {
  return (cues || []).map(detectSpeaker);
}

// Internal SRT (engine output, caches): keeps the "[S1] " labels so speaker
// information survives a round trip. NOT what viewers see — see
// displaySrtTextFromCues.
function srtTextFromCues(cues) {
  const sortable = (cues || []).slice().sort((a, b) => a.start - b.start);
  let out = '';
  let idx = 0;
  for (const cue of sortable) {
    idx += 1;
    out += idx + '\n';
    out += formatSrtTs(cue.start) + ' --> ' + formatSrtTs(cue.end) + '\n';
    out += speakerPrefix(cue) + cleanCueLines(cue.text) + '\n\n';
  }
  return out;
}

// What viewers see (Premiere captions, the saved .srt): the subtitle
// convention — a "– " dash where the speaker CHANGES, nothing otherwise.
// "[S1]" on screen meant nothing to a viewer and every editor deleted it.
// ★ marks (*word*) are for the styled captions only: never in what viewers
// see as plain captions, nor in exported files (1.16.16).
function noEmph(text) {
  return String(text || '').replace(/[*~]/g, '').replace(/ {2,}/g, ' ').trim();   // ★ and ✂ marks
}

function displaySrtTextFromCues(cues) {
  const sortable = (cues || []).slice().sort((a, b) => a.start - b.start);
  let out = '';
  let idx = 0;
  let prev = null;
  for (const cue of sortable) {
    idx += 1;
    const changed = !!(cue.speaker && prev && cue.speaker !== prev);
    if (cue.speaker) prev = cue.speaker;
    out += idx + '\n';
    out += formatSrtTs(cue.start) + ' --> ' + formatSrtTs(cue.end) + '\n';
    out += (changed ? '– ' : '') + noEmph(cleanCueLines(cue.text)) + '\n\n';
  }
  return out;
}

function vttEscape(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function vttTextFromCues(cues) {
  const ts = (sec) => {
    sec = Math.max(0, sec);
    const h = String(Math.floor(sec / 3600)).padStart(2, '0');
    const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    const s = String(Math.floor(sec % 60)).padStart(2, '0');
    const ms = String(Math.floor((sec - Math.floor(sec)) * 1000)).padStart(3, '0');
    return h + ':' + m + ':' + s + '.' + ms;
  };
  const sortable = (cues || []).slice().sort((a, b) => a.start - b.start);
  let out = 'WEBVTT\n\n';
  for (const cue of sortable) {
    out += ts(cue.start) + ' --> ' + ts(cue.end) + '\n';
    const text = vttEscape(noEmph(cleanCueLines(cue.text)));
    const voice = cue.speaker ? String(cue.speaker).replace(/[^A-Za-z0-9_-]/g, '') : '';
    out += (voice ? '<v ' + voice + '>' + text + '</v>' : text) + '\n\n';
  }
  return out;
}

// Plain-text transcript: one line per cue, "Speaker 1: text" when labelled —
// a transcript is read, so the speaker is spelled out.
function txtTextFromCues(cues) {
  const sortable = (cues || []).slice().sort((a, b) => a.start - b.start);
  return sortable.map((c) => {
    const text = noEmph(cleanCueLines(c.text));
    if (!text) return '';
    const n = c.speaker ? String(c.speaker).replace(/^S/, '') : '';
    return (n ? 'Speaker ' + n + ': ' : '') + text;
  }).filter(Boolean).join('\n');
}

// What the "Label speakers" option found, for the message after a run:
// 'two' (labels added), 'one' (a single voice — nothing added), 'off'.
function speakerSummary(cues, enabled) {
  if (!enabled) return 'off';
  const set = new Set((cues || []).map((c) => c && c.speaker).filter(Boolean));
  return set.size >= 2 ? 'two' : 'one';
}

// ────────────────────────────────────────────────────────── license check
// Local pre-flight for a license key. This is STRICTLY structural (shape,
// machine-id match, expiry range) — deliberately NOT a keyed HMAC check.
//
// WHY no HMAC here: the key's signature is HMAC-SHA256 over "mid|exp", and the
// verifying secret is the same secret used to MINT keys (tools/keygen.py,
// tools/telegram-worker worker.js). That minting secret must never be shipped
// in a bundle distributed to every buyer, or anyone could extract it and forge
// keys that pass BOTH the server and the client. The server is the authority:
//   - /api/validate re-derives the HMAC and only accepts authentic signatures
//     that also have a matching D1 customer row (see worker.js).
//   - first activation requires the server (fail-closed, see activateLicense());
//     offline re-activation is allowed only for keys previously confirmed
//     server-side and cached.
// So this function's only job is fast local rejection of obviously-wrong keys
// (typos, wrong case/length, a key pasted for a different machine).
function validateLicense(key, machineId) {
  // Tolerate how users paste keys: any-case "AMH" prefix, grouping dashes,
  // surrounding whitespace, and no separators at all.
  const clean = String(key || '').trim()
    .replace(/^amh/i, '')
    .replace(/[\s-]+/g, '')
    .toLowerCase();
  const midLength = clean.length === 32 ? 8 : (clean.length === 40 ? 16 : 0);
  if (!midLength || !/^[0-9a-f]+$/.test(clean)) return { ok: false, error: 'Invalid key format' };

  const mid  = clean.substring(0, midLength);
  const exp  = clean.substring(midLength, midLength + 8);
  const sig  = clean.substring(midLength + 8, midLength + 24);

  if (mid !== String(machineId || '').toLowerCase()) return { ok: false, error: 'Key is for a different machine' };

  // Check expiry
  if (exp !== '00000000') {
    const expDate = new Date(exp.substring(0,4) + '-' + exp.substring(4,6) + '-' + exp.substring(6,8));
    if (isNaN(expDate.getTime()) || Date.now() > expDate.getTime()) {
      return { ok: false, error: 'License expired on ' + exp.substring(0,4) + '-' + exp.substring(4,6) + '-' + exp.substring(6,8) };
    }
  }

  // Format/date valid. Acceptance still requires the server to confirm the key
  // (or a previously server-validated cached license) — see activateLicense().
  return { ok: true, expiry: exp };
}

// ─────────────────────────────────────────────── leased-license token check
// Server-signed install lease, verified locally with an embedded PUBLIC key.
//
// The old model ("valid:true" in localStorage, no local auth — see audit) let
// anyone unlock the panel by editing storage, once the client logic was public.
// The fix is asymmetric: the license server signs an install lease with an
// ECDSA P-256 key whose PRIVATE half lives only in the Worker (env secret
// AMH_LICENSE_SIGNING_KEY); the panel ships only the PUBLIC half below and
// rejects any stored license whose signature doesn't verify. Offline still
// works — a lease is signed once (at activation/about-to-expire) and then
// honored locally until its expiry — but a forged localStorage object has no
// valid signature and is refused.
//
// Token format (v1): "v1." + hex(mid|exp8) + "." + hex(64-byte raw ECDSA
// signature over the ASCII string "mid|exp"). New mid values are 16 hex
// characters; the parser also accepts legacy 8-hex IDs.

const LICENSE_TOKEN_PUBKEY_PEM =
  '-----BEGIN PUBLIC KEY-----\n' +
  'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEh4nYjxBierpwVmlfyDAGnpcqjZZl\n' +
  'u61OCN5dwuvbSoP0mmQoptRb/7PM5UOi4GBY0Wmn0kKHQLZtEanqvq9nbQ==\n' +
  '-----END PUBLIC KEY-----';

function licenseTokenParse(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const payloadHex = parts[1];
  const sigHex = parts[2];
  const midLength = payloadHex.length === 16 ? 8 : (payloadHex.length === 24 ? 16 : 0);
  if (!midLength || !/^[0-9a-f]+$/.test(payloadHex) || !/^[0-9a-f]{128}$/.test(sigHex)) return null;
  return {
    mid: payloadHex.slice(0, midLength),
    exp: payloadHex.slice(midLength, midLength + 8),
    sigHex: sigHex,
    message: payloadHex.slice(0, midLength) + '|' + payloadHex.slice(midLength, midLength + 8),
  };
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  return bytes;
}

function pemToBytes(pem) {
  const b64 = String(pem || '')
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Verify a stored lease token locally against mid + expiry. pubKeyPem is the
// server's public key (defaults to the embedded constant; tests may pass their
// own keypair). Async: uses WebCrypto (available in the CEP Chromium, modern
// browsers, and Node ≥ 20).
async function verifyLicenseToken(token, pubKeyPem, machineId) {
  try {
    const tok = licenseTokenParse(token);
    if (!tok) return { ok: false, error: 'Malformed license token' };
    if (tok.mid !== String(machineId || '').toLowerCase()) {
      return { ok: false, error: 'License token is for a different machine' };
    }
    if (tok.exp !== '00000000') {
      const expDate = new Date(tok.exp.slice(0, 4) + '-' + tok.exp.slice(4, 6) + '-' + tok.exp.slice(6, 8));
      if (isNaN(expDate.getTime()) || Date.now() > expDate.getTime()) {
        return { ok: false, error: 'License expired on ' + tok.exp.slice(0, 4) + '-' + tok.exp.slice(4, 6) + '-' + tok.exp.slice(6, 8) };
      }
    }
    const subtle = globalThis.crypto && globalThis.crypto.subtle ? globalThis.crypto.subtle : null;
    if (!subtle) return { ok: false, error: 'No WebCrypto available' };
    const key = await subtle.importKey(
      'spki', pemToBytes(pubKeyPem),
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const sig = hexToBytes(tok.sigHex);
    const data = new TextEncoder().encode(tok.message);
    const valid = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, data);
    return valid
      ? { ok: true, mid: tok.mid, expiry: tok.exp }
      : { ok: false, error: 'License token signature invalid' };
  } catch (e) {
    return { ok: false, error: 'License token verification failed' };
  }
}

// Inside After Effects every host call is wrapped so the After Effects
// implementations are the active ones at the moment of the call: load
// host.jsx if nothing is loaded yet, then (re)load host_ae.jsx whenever its
// stamp is missing (host.jsx loaded later replaces the same function names).
// If the After Effects code still is not active, the call is NOT run: the
// Premiere versions would answer with Premiere words ("No active sequence")
// inside After Effects. A clear error with the load failure is returned
// instead, so support sees the real cause.
function aeHostCall(call, hostJsx, aeJsx) {
  const H = JSON.stringify(String(hostJsx));
  const A = JSON.stringify(String(aeJsx));
  const AE_OK = 'typeof amharic_getSelectedClip!=="undefined"&&amharic_getSelectedClip.amhAE===true';
  return '(function(){var amhE="";' +
    'try{if(typeof amhGuard==="undefined"){$.evalFile(new File(' + H + '));}}catch(e){amhE="host.jsx: "+e;}' +
    'try{if(!(' + AE_OK + ')){$.evalFile(new File(' + A + '));}}' +
    'catch(e){amhE+=(amhE?"; ":"")+"host_ae.jsx: "+e+(e.line?" (line "+e.line+")":"");}' +
    'if(!(' + AE_OK + ')){' +
    'return "{\\"ok\\":false,\\"error\\":\\"The After Effects part of the panel did not load' +
    '"+(amhE?": "+String(amhE).replace(/[\\\\"\\r\\n]+/g," "):"")+' +
    '". Click Run diagnostics and send the result to support.\\"}";}' +
    'return ' + call + ';})()';
}

// ─────────────────────────────────────────── find & replace / auto-correct
// Whole-word (or whole-phrase) replacement: "ሰላም" never matches inside
// "ሰላምታ". Word edges are the text ends, whitespace and punctuation.
const WORD_EDGE = '[\\s' + AMH_PUNCT_CHARS.replace(/[\]\\^-]/g, '\\$&') + '"\'«»“”()\\[\\]]';
function escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function replaceWords(text, find, repl) {
  const f = String(find || '').trim().replace(/\s+/g, ' ');
  if (!f) return { text: String(text || ''), n: 0 };
  const re = new RegExp('(^|' + WORD_EDGE + ')' + escRe(f).replace(/ /g, '\\s+') + '(?=$|' + WORD_EDGE + ')', 'g');
  let n = 0;
  const out = String(text || '').replace(re, (m, pre) => { n++; return pre + String(repl || ''); });
  return { text: out, n };
}

const STRIP_PUNCT_RE = new RegExp('^[' + AMH_PUNCT_CHARS.replace(/[\]\\^-]/g, '\\$&') + ']+|[' +
  AMH_PUNCT_CHARS.replace(/[\]\\^-]/g, '\\$&') + ']+$', 'g');
const bareWord = (w) => String(w || '').replace(STRIP_PUNCT_RE, '');

// Word fixes an editor made: for each caption still carrying the id it had
// when the review opened, and still the same number of words, every word
// that changed (ignoring punctuation) is a [wrong, right] pair. Captions that
// were split / merged / rewritten teach nothing — too ambiguous to learn from.
// ── "Write it in English" (1.94.43) ───────────────────────────────────────────
// The engine writes every word in Amharic letters (Latin is masked, so
// "Premiere" comes out as ፕሪሚየር). Brand and app names are written in English
// by Ethiopian editors, so these are fixed like the editor's own word memory
// (green, put back, forget). ONLY names - never ordinary loanwords (ቪዲዮ,
// ኮምፒውተር, ላፕቶፕ are written in Amharic) and never a word that is also an
// Amharic word or ambiguous (አፕል = the fruit; bare ፕሪሚየር = Premiere or
// Premier League, so only the two-word names). Each spelling also with the
// one-letter prefixes በ ለ ከ የ (በዩቲዩብ -> በYouTube). The editor's memory and a
// client's words always win over this list.
const ENGLISH_WORD_RE = /^[A-Za-z][A-Za-z0-9'’&+.\-]*$/;
const ENGLISH_PREFIXES = ['በ', 'ለ', 'ከ', 'የ'];
const ENGLISH_WORDS = [
  ['YouTube', ['ዩቲዩብ', 'ዩትዩብ', 'ዩቱብ']],
  ['YouTuber', ['ዩቲዩበር', 'ዩትዩበር']],
  ['TikTok', ['ቲክቶክ', 'ቲክ ቶክ']],
  ['TikToker', ['ቲክቶከር']],
  ['Facebook', ['ፌስቡክ', 'ፌስ ቡክ']],
  ['Instagram', ['ኢንስታግራም']],
  ['Telegram', ['ቴሌግራም']],
  ['WhatsApp', ['ዋትስአፕ', 'ዋትሳፕ', 'ዋትስ አፕ']],
  ['Messenger', ['ሜሴንጀር']],
  ['Snapchat', ['ስናፕቻት']],
  ['Twitter', ['ትዊተር', 'ቲዊተር']],
  ['LinkedIn', ['ሊንክዲን', 'ሊንክድኢን']],
  ['Google', ['ጉግል', 'ጎግል']],
  ['Gmail', ['ጂሜይል', 'ጂሜል']],
  ['ChatGPT', ['ቻትጂፒቲ', 'ቻት ጂፒቲ']],
  ['Netflix', ['ኔትፍሊክስ']],
  ['Spotify', ['ስፖቲፋይ']],
  ['Amazon', ['አማዞን']],
  ['PayPal', ['ፔይፓል']],
  ['Safaricom', ['ሳፋሪኮም']],
  ['Starlink', ['ስታርሊንክ']],
  ['Tesla', ['ቴስላ']],
  ['iPhone', ['አይፎን']],
  ['MacBook', ['ማክቡክ']],
  ['Samsung', ['ሳምሰንግ']],
  ['Android', ['አንድሮይድ']],
  ['Windows', ['ዊንዶውስ']],
  ['Microsoft', ['ማይክሮሶፍት']],
  ['Excel', ['ኤክሴል']],
  ['Bluetooth', ['ብሉቱዝ']],
  ['Wi-Fi', ['ዋይፋይ']],
  ['PDF', ['ፒዲኤፍ']],
  ['USB', ['ዩኤስቢ']],
  ['CapCut', ['ካፕካት', 'ካፕ ካት']],
  ['Canva', ['ካንቫ']],
  ['Photoshop', ['ፎቶሾፕ']],
  ['Premiere Pro', ['ፕሪሚየር ፕሮ']],
  ['Premier League', ['ፕሪሚየር ሊግ']],
  ['After Effects', ['አፍተር ኢፌክት', 'አፍተር ኢፌክትስ']],
  ['DaVinci Resolve', ['ዳቪንቺ ሪዞልቭ']],
];
// every spelling -> its English name (prefixed ones too); skip = { spelling: 1 } the editor said no to
function englishStarter(skip) {
  const out = {};
  ENGLISH_WORDS.forEach(([en, forms]) => forms.forEach((f) => {
    if (skip && skip[f]) return;
    out[f] = en;
    if (f.indexOf(' ') < 0) ENGLISH_PREFIXES.forEach((p) => { out[p + f] = p + en; });
    else ENGLISH_PREFIXES.forEach((p) => { out[p + f] = p + en; });
  }));
  return out;
}
// the list spelling behind a (prefixed) word, or '' when it is not one of ours
function englishBase(word) {
  const w = String(word || '');
  const all = englishStarter();
  if (!(w in all)) return '';
  for (const [, forms] of ENGLISH_WORDS) {
    if (forms.indexOf(w) >= 0) return w;
    for (const p of ENGLISH_PREFIXES) if (w.indexOf(p) === 0 && forms.indexOf(w.slice(p.length)) >= 0) return w.slice(p.length);
  }
  return '';
}

function learnFixes(beforeCues, afterCues) {
  const before = {};
  (beforeCues || []).forEach((c) => { if (c && c._id != null) before[c._id] = String(c.text || ''); });
  const pairs = [];
  (afterCues || []).forEach((c) => {
    if (!c || c._id == null || !(c._id in before)) return;
    const a = before[c._id].split(/\s+/).filter(Boolean);
    const b = String(c.text || '').split(/\s+/).filter(Boolean);
    if (!a.length || a.length !== b.length) return;
    for (let i = 0; i < a.length; i++) {
      const w = bareWord(a[i]);
      const r = bareWord(b[i]);
      if (!w || !r || w === r) continue;
      // Amharic words - and (1.94.43) an Amharic word written in English (ዩቲዩብ -> YouTube)
      if (!/[ሀ-᎟]/.test(w) || !(/[ሀ-᎟]/.test(r) || ENGLISH_WORD_RE.test(r))) continue;
      if (w.length < 2) continue;
      pairs.push([w, r]);
    }
  });
  return pairs;
}

// Apply remembered fixes (wrong -> right) to one caption. Returns the new
// text and what was changed (for the "auto-fixed" note and Undo).
// Split a caption's text at `pos` (the cursor), moved to the nearest space so
// a word is never cut in half. No usable position -> the middle word. Returns
// [first, second] (both non-empty, trimmed) or null for a one-word caption.
function splitTextAt(text, pos) {
  const t = String(text || '').trim();
  const spaces = [];
  for (let k = 0; k < t.length; k++) if (/\s/.test(t[k]) && !/\s/.test(t[k - 1] || '')) spaces.push(k);
  if (!spaces.length) return null;
  let cut;
  if (typeof pos === 'number' && pos > 0 && pos < t.length) {
    cut = spaces.reduce((best, k) => (Math.abs(k - pos) < Math.abs(best - pos) ? k : best), spaces[0]);
  } else {
    cut = spaces[Math.floor((spaces.length - 1) / 2)];
  }
  const first = t.slice(0, cut).trim();
  const second = t.slice(cut).trim();
  return first && second ? [first, second] : null;
}

// Where the model's unsure words sit in a caption: [{start, end}], whole
// words only, left to right, never overlapping — for the review highlight.
function doubtRanges(text, words) {
  const t = String(text || '');
  const all = [];
  (words || []).forEach((w) => {
    w = String(w || '').trim();
    if (!w) return;
    const re = new RegExp('(^|' + WORD_EDGE + ')(' + escRe(w) + ')(?=$|' + WORD_EDGE + ')', 'g');
    let m;
    while ((m = re.exec(t))) {
      const s = m.index + m[1].length;
      all.push({ start: s, end: s + m[2].length });
      if (re.lastIndex === m.index) re.lastIndex++;
    }
  });
  all.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  all.forEach((r) => { if (!out.length || r.start >= out[out.length - 1].end) out.push(r); });
  return out;
}

function applyFixes(text, fixes) {
  let t = String(text || '');
  const applied = [];
  Object.keys(fixes || {}).forEach((wrong) => {
    const r = replaceWords(t, wrong, fixes[wrong]);
    if (r.n) { t = r.text; applied.push({ from: wrong, to: fixes[wrong], n: r.n }); }
  });
  return { text: t, applied };
}

// ── Clean-up cut (1.16.20) ───────────────────────────────────────────────────
// What the ✂ Clean up panel offers to cut from the timeline: long pauses (from
// the sound itself), repeated takes and Amharic hesitation sounds (from the
// captions). Pure functions: the panel measures the sound, the host cuts.
// Times are timeline seconds, like the captions.
const CLEANUP_FILLERS = ['እ', 'እእ', 'እእእ', 'ኧ', 'ኧኧ', 'ኧኧኧ', 'እም', 'እምም', 'ኧም', 'ኤ', 'ኤኤ', 'ም', 'ምም', 'ምምም', 'አአ', 'አአአ'];
// Words that are often only filling, but not always: offered, never ticked.
const CLEANUP_FILLER_WORDS = ['እንግዲህ', 'ያው', 'ማለቴ'];
const CLEANUP_STRIP = /[*~።፣፤፥፦፧፨?!.,;:"'“”‘’«»()[\]…-]/g;
function cleanupNorm(w) { return String(w || '').replace(CLEANUP_STRIP, '').trim(); }

// Every word of the captions with its time, in order:
// { w, n (normalized), s, e, cue, k (word index), exact }. The engine's exact
// word times (cue.wt, 1.16.26) when they still belong to this text — one per
// word, inside the caption; otherwise the caption's time shared by letters.
function exactWordTimes(c, n) {
  const wt = c && c.wt;
  if (!Array.isArray(wt) || wt.length !== n) return null;
  const a = Number(c.start) - 0.5, b = Number(c.end) + 0.5;
  return wt.every((x) => Array.isArray(x) && x[0] >= a && x[1] <= b && x[1] >= x[0]) ? wt : null;
}
// 1.95.117: one word fixed into two (or two into one) keeps the caption's word
// times: the words that stay keep theirs, the new ones share the time of the
// words they replace. Before, all the times of that caption were lost.
function keepWordTimes(c, before, after) {
  const split = (t) => String(t || '').replace(/\n/g, ' ').split(/\s+/).filter(Boolean);
  const a = split(before), b = split(after), wt = c && c.wt;
  if (!Array.isArray(wt) || !wt.length || wt.length !== a.length || a.length === b.length || !b.length) return;
  const n = (w) => w.replace(/[~*]/g, '');
  let i = 0, z = 0;
  while (i < a.length && i < b.length && n(a[i]) === n(b[i])) i++;
  while (z < a.length - i && z < b.length - i && n(a[a.length - 1 - z]) === n(b[b.length - 1 - z])) z++;
  let from = i, to = a.length - z, mid = b.slice(i, b.length - z);
  if (mid.length && from === to) {                 // only added: shares the time of the word beside it
    if (from > 0) { from--; mid = [b[from]].concat(mid); } else { to++; mid = mid.concat([b[mid.length]]); }
  }
  let s = mid.length ? Number(wt[from][0]) : 0;
  const span = mid.length ? Math.max(0, Number(wt[to - 1][1]) - s) : 0;
  const len = mid.map((w) => Array.from(n(w)).length + 1), sum = len.reduce((x, y) => x + y, 0);
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const made = mid.map((w, k) => { const e = s + span * len[k] / sum, o = [r3(s), r3(e)]; s = e; return o; });
  c.wt = wt.slice(0, from).concat(made, wt.slice(to));
}
function cleanupWords(cues) {
  const out = [];
  (cues || []).forEach((c, ci) => {
    const parts = String(c.text || '').replace(/\n/g, ' ').split(/\s+/).filter(Boolean);
    if (!parts.length) return;
    const wt = exactWordTimes(c, parts.length);
    if (wt) {
      parts.forEach((w, k) => out.push({ w, n: cleanupNorm(w), s: Number(wt[k][0]), e: Number(wt[k][1]), cue: ci, k, exact: true }));
      return;
    }
    const weight = parts.map((w) => Array.from(w.replace(/[~*]/g, '')).length + 1);   // marks take no time
    const total = weight.reduce((x, y) => x + y, 0);
    const span = Math.max(0, Number(c.end) - Number(c.start));
    let t = Number(c.start);
    parts.forEach((w, k) => {
      const d = span * weight[k] / total;
      out.push({ w, n: cleanupNorm(w), s: t, e: t + d, cue: ci, k });
      t += d;
    });
  });
  return out;
}

// Long pauses from the sound: env = { t0, step, db: [loudness per frame] }.
// The quiet level is measured on THIS recording (a noisy room is fine): a
// frame is quiet when it sits in the lower part between the room's own floor
// and the voice. Keeps `pad` seconds of breath on each side - except at the
// very start and end of the recording (1.94.28): dead air before the first
// word and after the last one goes completely.
function silenceLevels(env) {
  const db = (env && env.db) || [];
  if (db.length < 10) return { flat: false, short: true };
  let sorted = Array.from(db).filter((v) => v === v).sort((a, b) => a - b);   // (NaN = a picture, no sound to judge)
  if (sorted.length < 10) return { flat: false, short: true };
  // 1.95.31: digital silence (a black ending, a muted start) is not the room:
  // with it the line between room and voice fell so low that a breath broke a pause
  const dead = sorted.filter((v) => v <= sorted[0] + 0.01).length;
  if (dead >= sorted.length * 0.02 && dead <= sorted.length * 0.4) {
    const room = sorted.slice(dead);
    if (room[Math.floor(0.95 * room.length)] - room[Math.floor(0.1 * room.length)] >= 18) sorted = room;
  }
  const pct = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  const floor = pct(0.1);
  const loud = pct(0.95);
  // no clear voice/quiet difference (music or noise under the voice): pauses cannot be told apart
  return { floor, loud, flat: loud - floor < 12, short: false };
}
function findSilences(env, opts) {
  opts = opts || {};
  const minLen = Number(opts.minLen) || 0.7;
  const pad = opts.pad == null ? 0.15 : Number(opts.pad);
  const db = (env && env.db) || [];
  const lv = silenceLevels(env);
  if (lv.short || lv.flat) return [];               // cut nothing (the panel says why)
  const thr = lv.floor + Math.max(6, 0.3 * (lv.loud - lv.floor));
  const out = [];
  let runStart = -1;
  // a click, a lip or a breath inside a pause: shorter than any word, barely
  // over the line, and quiet on both sides (1.95.31)
  const q0 = Array.from(db, (v) => v < thr);
  const near = Math.round(0.24 / env.step), blip = Math.round(0.1 / env.step);
  const still = (a, b) => { if (a < 0 || b > q0.length) return false; for (let k = a; k < b; k++) if (!q0[k]) return false; return true; };
  for (let i = 0; i < q0.length; i++) {
    if (q0[i] || (i && !q0[i - 1])) continue;
    let j = i, top = -999;
    while (j < q0.length && db[j] >= thr) { top = Math.max(top, db[j]); j++; }
    if (j - i <= blip && top < Math.min(thr + 8, lv.loud - 10) && still(i - near, i) && still(j, j + near)) for (let k = i; k < j; k++) q0[k] = true;
  }
  for (let i = 0; i <= db.length; i++) {
    const quiet = i < db.length && q0[i];
    if (quiet && runStart < 0) runStart = i;
    if (!quiet && runStart >= 0) {
      const s = env.t0 + runStart * env.step;
      const e = env.t0 + i * env.step;
      const pa = runStart === 0 ? 0 : pad, pb = i === db.length ? 0 : pad;
      // len: the whole pause (the row says "Pause 0.6 s · cuts 0.3 s", 1.95.54)
      if (e - s >= minLen && e - s - pa - pb >= 0.2) out.push({ start: s + pa, end: e - pb, len: e - s });
      runStart = -1;
    }
  }
  return out;
}

// 1.95.112: the pauses between what was really said (runtime/amh_pauses.py
// listens: { len, speech: [[s, e]], breaths: [[s, e]] }, seconds). Every gap of
// minLen or more, `pad` s of air left at each word (none at the very start and
// end), whole breaths only. words: the captions' exact word times [[s, e]] - a
// word the listening missed is never cut. solid: stretches that are never a
// pause (a photo on the Studio's timeline).
function pausesFrom(part, opts) {
  opts = opts || {};
  const minLen = Number(opts.minLen) || 0.8;
  const pad = opts.pad == null ? 0.15 : Number(opts.pad);
  const speech = (part && part.speech) || [], breaths = (part && part.breaths) || [];
  const len = Number(part && part.len) || 0;
  if (!speech.length) return [];                    // nobody speaks: nothing to tidy
  const guard = speech.concat(opts.solid || []);
  (opts.words || []).forEach(([s, e]) => {
    const c = (s + e) / 2;
    if (e > s && !speech.some((x) => x[0] - 0.1 <= c && c <= x[1] + 0.1)) guard.push([s - 0.03, e + 0.03]);
  });
  guard.sort((x, y) => x[0] - y[0]);
  const gaps = [];
  let at = 0;
  guard.forEach(([s, e]) => { if (s > at) gaps.push([at, s]); at = Math.max(at, e); });
  if (len > at) gaps.push([at, len]);
  const out = [], r3 = (x) => Math.round(x * 1000) / 1000;
  gaps.forEach(([a, b]) => {
    if (b - a < minLen) return;
    let s = a <= 1e-6 ? a : a + pad;
    let e = b >= len - 1e-6 ? b : b - pad;
    breaths.forEach(([x, y]) => {
      // half a breath after the word: cut before it, or keep it whole
      if (x < s && s < y) s = x - a >= 0.06 ? x : Math.min(y + 0.02, a + 0.6);
      // half a breath before the next word
      if (x < e && e < y) e = b - y >= 0.06 ? y + 0.01 : Math.max(x - 0.03, b - 0.6);
    });
    if (e - s >= 0.2) out.push({ start: r3(s), end: r3(e), len: r3(b - a) });
  });
  return out;
}

// Repeated takes: the same 3+ words said again right after ("ዛሬ ስለ ቡና … ዛሬ ስለ
// ቡና ታሪክ"): the FIRST try is cut, the last one stays. Short repeats (two
// words, "በጣም በጣም") are how people speak and are never offered.
function findRepeats(cues) {
  // 1.95.39: a retake as people really make it - not only the same words
  // straight after: a sound or a filler word between the tries (ዛሬ ስለ ቡና እ…
  // ዛሬ ስለ ቡና ታሪክ), a two-word false start after a stop (ዛሬ ስለ… ዛሬ ስለ ቡና),
  // one word heard differently in a long sentence. The LAST take stays.
  const W = cleanupWords(cues).filter((x) => x.n);
  const filler = (x) => CLEANUP_FILLERS.indexOf(x.n) >= 0 || CLEANUP_FILLER_WORDS.indexOf(x.n) >= 0;
  const chars = (a, b) => W.slice(a, b).map((x) => x.n).join('').length;
  const out = [];
  let p = 0;
  while (p < W.length) {
    let hit = null;
    if (!filler(W[p])) {
      for (let k = Math.min(10, W.length - p - 1); k >= 2 && !hit; k--) {
        if (chars(p, p + k) < (k === 2 ? 4 : 5)) continue;
        for (let gap = 0; gap <= 3 && !hit; gap++) {
          const q = p + k + gap;
          if (q + Math.min(k, 2) > W.length) break;
          if (W[q].n !== W[p].n || W.slice(p + k, q).some((x) => !filler(x))) continue;
          const n = Math.min(k, W.length - q);
          let miss = k - n;
          for (let j = 0; j < n; j++) if (W[p + j].n !== W[q + j].n) miss++;
          if (miss > (k >= 6 ? 1 : 0)) continue;
          // two words again only after a stop or a sound (else: emphasis, how people talk)
          if (k === 2 && !(gap > 0 || W[q].s - W[p + 1].e >= 0.35)) continue;
          if (W[q].s - W[p + k - 1].e > 8) continue;           // much later: said again on purpose
          hit = q;
        }
      }
    }
    if (hit) {
      out.push({ start: W[p].s, end: W[hit].s, text: W.slice(p, hit).map((x) => x.w).join(' '),
        words: W.slice(p, hit).map((x) => [x.cue, x.k]) });
      p = hit;
    } else p++;
  }
  return out;
}

// Hesitation sounds (እ…, ኧ…, እም…) and, separately, words that are often only
// filling (እንግዲህ, ያው, ማለቴ) — those are offered but never ticked.
function findFillers(cues) {
  const out = [];
  cleanupWords(cues).forEach((x) => {
    const sound = CLEANUP_FILLERS.indexOf(x.n) >= 0;
    const word = CLEANUP_FILLER_WORDS.indexOf(x.n) >= 0;
    if (sound || word) out.push({ start: x.s, end: x.e, text: x.w, word: !sound, words: [[x.cue, x.k]], exact: !!x.exact });
  });
  return out;
}

// Move a cut edge to the quietest moment near it.
function snapQuiet(t, env, radius) {
  if (!env || !env.db || !env.db.length) return t;
  const r = radius == null ? 0.25 : radius;
  const i0 = Math.max(0, Math.floor((t - r - env.t0) / env.step));
  const i1 = Math.min(env.db.length - 1, Math.ceil((t + r - env.t0) / env.step));
  if (i1 < i0) return t;
  let best = -1;
  for (let i = i0; i <= i1; i++) if (best < 0 || env.db[i] < env.db[best]) best = i;
  return env.t0 + (best + 0.5) * env.step;
}

function mergeRanges(list) {
  const r = (list || []).filter((x) => x && x.end - x.start > 0.01)
    .map((x) => ({ start: x.start, end: x.end })).sort((a, b) => a.start - b.start);
  const out = [];
  r.forEach((x) => {
    const last = out[out.length - 1];
    if (last && x.start <= last.end + 0.05) last.end = Math.max(last.end, x.end);
    else out.push(x);
  });
  return out;
}

// Where timeline second t lands after the cuts (merged, sorted).
function cutTime(t, cuts) {
  let shift = 0;
  for (const c of cuts) {
    if (t >= c.end) shift += c.end - c.start;
    else if (t > c.start) shift += t - c.start;
  }
  return t - shift;
}

// 1.94.29 undo: where a second of the CUT timeline was before the cuts
// (cuts merged and sorted, in the original times) - the opposite of cutTime.
// A second exactly at a join belongs to what follows it.
function uncutTime(t, cuts) {
  let u = t;
  for (const c of cuts || []) {
    if (c.start <= u + 1e-9) u += c.end - c.start;
    else break;
  }
  return u;
}

// The captions after the cut: times follow the timeline; the words of a cut
// repeat / filler leave the text (`drop` = [[cue, wordIndex], ...]); a caption
// with nothing left goes.
function remapCuesAfterCut(cues, cuts, drop) {
  const gone = {};
  (drop || []).forEach((d) => { (gone[d[0]] = gone[d[0]] || {})[d[1]] = true; });
  const out = [];
  (cues || []).forEach((c, ci) => {
    let text = c.text;
    const parts = String(c.text || '').replace(/\n/g, ' ').split(/\s+/).filter(Boolean);
    if (gone[ci]) text = parts.filter((w, k) => !gone[ci][k]).join(' ');
    const start = cutTime(Number(c.start), cuts);
    const end = cutTime(Number(c.end), cuts);
    if (!String(text || '').trim() || end - start < 0.05) return;
    const q = Object.assign({}, c, { text, start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000 });
    const wt = exactWordTimes(c, parts.length);
    delete q.wt;
    if (wt) {
      q.wt = wt.filter((x, k) => !(gone[ci] && gone[ci][k]))
        .map((x) => [Math.round(cutTime(x[0], cuts) * 1000) / 1000, Math.round(cutTime(x[1], cuts) * 1000) / 1000]);
    }
    out.push(q);
  });
  return out;
}

// 1.94.46 (V8) undo ANY text cut, not only the last. base: the captions before
// the first cut (original times); stepCuts: each cut's ranges in original times;
// k: the cut undone; current: the captions now (after every cut, maybe edited).
// Captions away from cut k stay exactly as they are now (edits kept, times
// moved); the captions cut k touched come back from `base` with the other cuts
// applied (their words inside another cut stay out). -> captions on the
// timeline that has every cut but k.
function undoCutCues(base, stepCuts, k, current) {
  const all = mergeRanges([].concat(...(stepCuts || [])));
  const rest = mergeRanges([].concat(...(stepCuts || []).filter((x, i) => i !== k)));
  const undone = mergeRanges((stepCuts || [])[k] || []);
  const zone = undone.map((u) => ({ start: u.start, end: u.end }));
  (base || []).forEach((c) => {
    const s = Number(c.start), e = Number(c.end);
    if (undone.some((u) => u.start < e && u.end > s)) zone.push({ start: s, end: e });
  });
  const Z = mergeRanges(zone);
  // by the middle of the caption: one that only TOUCHES the zone stays out (both lists alike)
  const inZ = (s, e) => Z.some((z) => (s + e) / 2 > z.start && (s + e) / 2 < z.end);
  const back = (t, end) => (end ? uncutTime(t - 0.001, all) + 0.001 : uncutTime(t, all));
  const orig = [];
  (current || []).forEach((c) => {
    const s = back(Number(c.start), false), e = back(Number(c.end), true);
    if (inZ(s, e)) return;
    const q = Object.assign({}, c, { start: s, end: e });
    if (Array.isArray(c.wt)) q.wt = c.wt.map((x) => [back(Number(x[0]), false), back(Number(x[1]), true)]);
    orig.push(q);
  });
  (base || []).forEach((c, ci) => {
    const s = Number(c.start), e = Number(c.end);
    if (!inZ(s, e)) return;
    const words = cleanupWords([c]);
    const out = rest.length ? words.filter((w) => !rest.some((r) => (w.s + w.e) / 2 > r.start && (w.s + w.e) / 2 < r.end)) : words;
    if (!out.length) return;
    const q = Object.assign({}, c, { text: out.map((w) => w.w).join(' ') });
    delete q.wt;
    if (exactWordTimes(c, words.length)) q.wt = out.map((w) => [w.s, w.e]);
    orig.push(q);
  });
  const fwd = (t) => Math.round(cutTime(t, rest) * 1000) / 1000;
  return orig.map((c) => {
    const q = Object.assign({}, c, { start: fwd(Number(c.start)), end: fwd(Number(c.end)) });
    if (Array.isArray(c.wt)) q.wt = c.wt.map((x) => [fwd(x[0]), fwd(x[1])]);
    return q;
  }).filter((c) => c.end - c.start >= 0.05).sort((a, b) => a.start - b.start);
}

// The footage list after the cut: each kept stretch keeps pointing at the
// same second of its file (source = timeline + offset).
function remapMediaAfterCut(media, cuts) {
  const out = [];
  (media || []).forEach((m) => {
    let a = Number(m.from) || 0;
    const to = m.to == null ? 1e12 : Number(m.to);
    const pieces = [];
    cuts.forEach((c) => {
      if (c.end <= a || c.start >= to) return;
      if (c.start > a) pieces.push([a, c.start]);
      a = Math.max(a, c.end);
    });
    if (a < to) pieces.push([a, to]);
    pieces.forEach((pc) => {
      const ns = cutTime(pc[0], cuts);
      out.push({ path: m.path, offset: (Number(m.offset) || 0) + (pc[0] - ns), from: ns,
        to: pc[1] >= 1e12 ? 1e12 : cutTime(pc[1], cuts) });
    });
  });
  return out;
}

// ── 🔍 Auto zoom (1.16.23) ───────────────────────────────────────────────────
// The moments worth a zoom: a ★ word (*marked*) and — with "Numbers too" —
// numbers, money and percent (the same rule as the caption styles' emphasis,
// amh_styles._mark_emphasis). One moment per caption, never two zooms closer
// than `minGap` seconds (a zoom on every line stops meaning anything).
const ZOOM_WORDS = ['ብር', 'ዶላር', 'ሚሊዮን', 'ቢሊዮን', 'ሺህ', 'ሺ', 'ፐርሰንት', 'በመቶ', 'birr', 'million', 'billion'];
const ZOOM_NUM = /[0-9፩-፼%$]/;
function findZoomMoments(cues, opts) {
  opts = opts || {};
  const auto = opts.auto !== false;
  const minGap = opts.minGap == null ? 3 : Number(opts.minGap);
  const out = [];
  let lastEnd = -1e9;
  let inside = false;
  let run = 0;
  const W = cleanupWords(cues);
  let pick = null;
  const flush = () => {
    if (pick && pick.start >= lastEnd + minGap) { out.push(pick); lastEnd = pick.end; }
    pick = null;
  };
  W.forEach((x, n) => {
    if (n > 0 && W[n - 1].cue !== x.cue) flush();
    const lead = x.w.charAt(0) === '*';
    const trail = x.w.charAt(x.w.length - 1) === '*';
    const clean = x.w.replace(/\*/g, '');
    if (!clean) { inside = !inside; run = 0; return; }
    const manual = inside || lead;
    if (lead && !trail) { inside = true; run = 0; } else if (trail && !lead) inside = false;
    if (inside && ++run >= 6) inside = false;
    const plain = clean.toLowerCase().replace(/[.,!?።፣]/g, '');
    const hit = manual || (auto && (ZOOM_NUM.test(clean) || ZOOM_WORDS.indexOf(plain) >= 0));
    if (hit && !pick) {
      const c = cues[x.cue];
      pick = { cue: x.cue, start: Number(c.start), word: x.s, end: Number(c.end), text: clean, star: manual };
    }
  });
  flush();
  return out;
}

// ── ✂ Text cuts (1.16.24) ────────────────────────────────────────────────────
// The editor strikes words in the captions (✂ next to the text): they are
// written ~like this~ in the caption text, shown red and struck through,
// and offered in the ✂ Clean up list as "Your cut". Until they are cut from
// the video the words stay in the captions (only the ~ marks are dropped).
// A whole struck caption is cut exactly at the caption's own times; a few
// words inside a caption at their estimated times (the panel snaps the edges
// to the quietest moment nearby).
function cutRanges(text) {
  const t = String(text || '');
  const out = [];
  const re = /~([^~]+)~/g;
  let m;
  while ((m = re.exec(t)) !== null) out.push({ start: m.index, end: m.index + m[0].length });
  return out;
}
// 1.91 ▶ hear the edit: where the sound goes next from time t — the end of the
// cut it is in (or about to enter, `lead` seconds early), else null
function skipTarget(t, cuts, lead) {
  const x = Number(t) + (Number(lead) || 0);
  for (const c of cuts || []) if (x >= c.start - 0.005 && x < c.end) return c.end;
  return null;
}
// 1.91 ✂ a whole caption: is all of it struck (~…~)?
function wholeStruck(text) {
  const s = String(text || '').trim();
  return s.length > 2 && s[0] === '~' && s[s.length - 1] === '~' && s.indexOf('~', 1) === s.length - 1;
}
function findTextCuts(cues) {
  const out = [];
  (cues || []).forEach((c, ci) => {
    const text = String(c.text || '').replace(/\n/g, ' ');
    const ranges = cutRanges(text);
    if (!ranges.length) return;
    const W = cleanupWords([c]);                   // same words, same order as /\S+/
    const pos = [];
    const re = /\S+/g;
    let m;
    while ((m = re.exec(text)) !== null) pos.push([m.index, m.index + m[0].length]);
    const isCut = (k) => pos[k] && ranges.some((r) => pos[k][0] >= r.start && pos[k][1] <= r.end);
    const runs = [];
    W.forEach((x) => {
      if (!isCut(x.k)) return;
      const last = runs[runs.length - 1];
      if (last && last[last.length - 1].k === x.k - 1) last.push(x); else runs.push([x]);
    });
    const n = runs.reduce((a, r) => a + r.length, 0);
    if (!n) return;
    const whole = n === W.length;
    runs.forEach((r) => {
      const first = r[0], last = r[r.length - 1];
      out.push({
        start: whole ? Number(c.start) : first.s, end: whole ? Number(c.end) : last.e, whole,
        text: r.map((x) => x.w.replace(/[~*]/g, '')).join(' '), words: r.map((x) => [ci, x.k]), exact: !!first.exact,
      });
    });
  });
  return out;
}

// ── Regroup captions (Studio 1.18.0: "decide later, never redo") ────────────
// Words per caption and line length change AFTER transcription, instantly:
// the captions are rebuilt from their words and the words' times (exact
// engine times when they still fit, else estimated). The words themselves —
// edits, ★ *marks*, ✂ ~marks~ — stay exactly as the editor left them; the
// doubtful-word marks travel with their words.
// opts: { words: 1-12 (1 = karaoke), maxChars: line length, pause: seconds }
function regroupCues(cues, opts) {
  opts = opts || {};
  const per = Math.max(1, Math.min(12, Number(opts.words) || 1));
  const maxChars = Math.max(8, Number(opts.maxChars) || 42);
  const pause = opts.pause == null ? 0.8 : Number(opts.pause);
  const W = cleanupWords(cues);
  const groups = [];
  let cur = [];
  const len = (g) => g.reduce((n, x) => n + Array.from(x.w.replace(/[*~]/g, '')).length + 1, -1);
  // a ✂ run (~a b~) or a ★ run (*a b*) is never split across two captions
  let openStar = false, openCut = false;
  W.forEach((x, i) => {
    const prev = W[i - 1];
    const brk = cur.length && !openStar && !openCut && (
      cur.length >= per ||
      (prev && x.s - prev.e > pause) ||
      (per > 1 && len(cur.concat([x])) > maxChars) ||
      (prev && /[።?!፧]$/.test(prev.w.replace(/[*~]+$/, ''))));
    if (brk) { groups.push(cur); cur = []; }
    cur.push(x);
    const stars = (x.w.match(/\*/g) || []).length, cuts = (x.w.match(/~/g) || []).length;
    if (stars % 2) openStar = !openStar;
    if (cuts % 2) openCut = !openCut;
  });
  if (cur.length) groups.push(cur);
  const out = groups.map((g, gi) => {
    const text = g.map((x) => x.w).join(' ');
    const plain = g.map((x) => cleanupNorm(x.w));
    const from = (key) => {
      const all = [];
      g.forEach((x) => { const c = cues[x.cue]; (c && Array.isArray(c[key]) ? c[key] : []).forEach((w) => { if (all.indexOf(w) < 0) all.push(w); }); });
      return all.filter((w) => plain.indexOf(cleanupNorm(w)) >= 0);
    };
    const q = { text, start: Math.round(g[0].s * 1000) / 1000, end: Math.round(g[g.length - 1].e * 1000) / 1000, _id: 'g' + gi };
    const d = from('doubt'); if (d.length) q.doubt = d;
    const f = from('_fixed'); if (f.length) q._fixed = f;
    if (g.every((x) => x.exact)) q.wt = g.map((x) => [x.s, x.e]);
    return q;
  });
  // readable: at least 0.3 s on screen (karaoke words can be shorter than a
  // frame), never over the next caption
  out.forEach((q, i) => {
    const next = out[i + 1];
    const limit = next ? next.start : Infinity;
    if (q.end - q.start < 0.3) q.end = Math.round(Math.min(limit, q.start + 0.3) * 1000) / 1000;
  });
  return out;
}

// ── Amharic typing with Latin letters (1.26.0) ─────────────────────────────
// Like a phonetic keyboard: a consonant key writes its 6th form (s → ስ), the
// vowel after it turns it into that order (s e → ሰ, s a → ሳ), i e → 5th (ቤ).
// amhType(before, key, chained) -> null (let the key through) or
// { del, ins }: remove `del` characters before the caret, insert `ins`.
// before: the text before the caret; chained: how many of its last
// characters this typing just made (only those may still change).
const AMH_ROWS = {
  h: 0x1200, l: 0x1208, H: 0x1210, m: 0x1218, r: 0x1228, s: 0x1230, x: 0x1238, q: 0x1240,
  b: 0x1260, v: 0x1268, t: 0x1270, c: 0x1278, n: 0x1290, N: 0x1298, k: 0x12A8, w: 0x12C8,
  z: 0x12D8, Z: 0x12E0, y: 0x12E8, d: 0x12F0, j: 0x1300, g: 0x1308, T: 0x1320, C: 0x1328,
  P: 0x1330, S: 0x1338, f: 0x1348, p: 0x1350,
};
// the rows a key can never start but a combination can: ^s ሠ, ^h ኀ, ^S ፀ, ` ዐ, glottal አ
const AMH_ALT = { s: 0x1220, h: 0x1280, S: 0x1340 };
const AMH_GLOTTAL = 0x12A0, AMH_AYN = 0x12D0;
// the "wa" form of a row (ሏ ቋ ኳ ጓ …); rows without one are missing
const AMH_WA = {};
[0x1208, 0x1210, 0x1218, 0x1220, 0x1228, 0x1230, 0x1238, 0x1260, 0x1268, 0x1270, 0x1278, 0x1290, 0x1298,
  0x12D8, 0x12E0, 0x12F0, 0x1300, 0x1320, 0x1328, 0x1330, 0x1338, 0x1348, 0x1350].forEach((b) => { AMH_WA[b] = b + 7; });
AMH_WA[0x1240] = 0x124B; AMH_WA[0x1280] = 0x128B; AMH_WA[0x12A8] = 0x12B3; AMH_WA[0x1308] = 0x1313; AMH_WA[0x1200] = 0x128B;
const AMH_VOWEL = { e: 0, u: 1, i: 2, a: 3, E: 4, I: 5, o: 6, A: 3, U: 1, O: 6 };
// every row the typing knows, so a character can be read back as (row, order)
const AMH_ALL_ROWS = Object.keys(AMH_ROWS).map((k) => AMH_ROWS[k]).concat([0x1220, 0x1280, 0x1340, AMH_GLOTTAL, AMH_AYN]);
function amhRowOf(ch) {
  const c = ch ? ch.charCodeAt(0) : 0;
  for (const b of AMH_ALL_ROWS) if (c >= b && c <= b + 6) return { base: b, order: c - b };
  return null;
}
const amhChar = (base, order) => String.fromCharCode(base + order);
function amhType(before, key, chained) {
  before = String(before || '');
  chained = chained || 0;
  const prev = before.slice(-1), prev2 = before.slice(-2, -1);
  const pr = chained >= 1 ? amhRowOf(prev) : null;
  // punctuation by doubling: :: ።  ,, ፣  ;; ፤  :- ፦  (one alone stays itself)
  if (key === ':' || key === ',' || key === ';' || key === '-') {
    if (chained >= 1 && prev === ':' && key === ':') return { del: 1, ins: '።' };
    if (chained >= 1 && prev === ':' && key === '-') return { del: 1, ins: '፦' };
    if (chained >= 1 && prev === ',' && key === ',') return { del: 1, ins: '፣' };
    if (chained >= 1 && prev === ';' && key === ';') return { del: 1, ins: '፤' };
    return key === '-' ? null : { del: 0, ins: key };
  }
  if (!/^[A-Za-z]$/.test(key)) return null;
  // ^s ሥ, ^h ኅ, ^S ፅ (the rarer letters of the same sound)
  if (prev === '^' && AMH_ALT[key]) return { del: 1, ins: amhChar(AMH_ALT[key], 5) };
  if (key in AMH_VOWEL) {
    const o = AMH_VOWEL[key];
    // ` + vowel: the ዐ row (ዓመት)
    if (prev === '`') return { del: 1, ins: amhChar(AMH_AYN, o === 5 ? 5 : o) };
    if (pr) {
      // l w a -> ሏ (the consonant's own "wa" form)
      if (key === 'a' || key === 'A') {
        const p2 = chained >= 2 && prev === 'ው' ? amhRowOf(prev2) : null;
        if (p2 && p2.order === 5 && AMH_WA[p2.base]) return { del: 2, ins: String.fromCharCode(AMH_WA[p2.base]) };
      }
      if (pr.order === 5) return { del: 1, ins: amhChar(pr.base, o) };               // ስ + a -> ሳ
      if (pr.order === 2 && key === 'e') return { del: 1, ins: amhChar(pr.base, 4) }; // ቢ + e -> ቤ
    }
    // a vowel on its own: a አ, e እ, i ኢ, u ኡ, o ኦ, E ኤ (ኣ is Tigrinya)
    return { del: 0, ins: amhChar(AMH_GLOTTAL, key === 'e' ? 5 : (key === 'a' || key === 'A') ? 0 : o) };
  }
  // sh ሽ, ch ች, zh ዥ, ny ኝ (the common spellings of x, c, Z, N)
  if (pr && pr.order === 5) {
    if (key === 'h' && pr.base === AMH_ROWS.s) return { del: 1, ins: amhChar(AMH_ROWS.x, 5) };
    if (key === 'h' && pr.base === AMH_ROWS.c) return { del: 1, ins: amhChar(AMH_ROWS.c, 5) };
    if (key === 'h' && pr.base === AMH_ROWS.z) return { del: 1, ins: amhChar(AMH_ROWS.Z, 5) };
    if (key === 'y' && pr.base === AMH_ROWS.n) return { del: 1, ins: amhChar(AMH_ROWS.N, 5) };
  }
  const base = AMH_ROWS[key] || AMH_ROWS[key.toLowerCase()];
  if (!base) return null;
  return { del: 0, ins: amhChar(base, 5) };
}

// ── Styled captions placed as clips (1.27.0): what to redraw after an edit ──
// oldC / newC: style cues [text, start, end] (caption seconds) placed before
// and now. -> { whole, windows: [{ start, end, cues }] }. A window always
// covers whole "blocks" (captions with pauses of at most `gap` between them)
// of BOTH lists: the styles group words afresh after such a pause, so
// drawing only a window gives exactly what a full drawing gives there.
// whole: so much changed that drawing everything again is simpler.
function styledUpdatePlan(oldC, newC, gap) {
  gap = gap == null ? 0.6 : gap;
  oldC = oldC || []; newC = newC || [];
  const key = (c) => String(c[0]) + '|' + Number(c[1]).toFixed(3) + '|' + Number(c[2]).toFixed(3);
  const A = oldC.map(key), B = newC.map(key);
  const n = A.length, m = B.length;
  const keepA = new Array(n).fill(false), keepB = new Array(m).fill(false);
  let p = 0;
  while (p < n && p < m && A[p] === B[p]) { keepA[p] = keepB[p] = true; p++; }
  let q = 0;
  while (q < n - p && q < m - p && A[n - 1 - q] === B[m - 1 - q]) { keepA[n - 1 - q] = keepB[m - 1 - q] = true; q++; }
  const la = n - p - q, lb = m - p - q;
  if (la * lb > 4e6) return { whole: true, windows: [] };
  if (la && lb) {
    // the longest run of unchanged captions in the middle (classic LCS)
    const W = lb + 1;
    const dp = new Uint16Array((la + 1) * W);
    for (let i = la - 1; i >= 0; i--) {
      for (let j = lb - 1; j >= 0; j--) {
        dp[i * W + j] = A[p + i] === B[p + j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < la && j < lb) {
      if (A[p + i] === B[p + j]) { keepA[p + i] = keepB[p + j] = true; i++; j++; }
      else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) i++;
      else j++;
    }
  }
  let wins = [];
  oldC.forEach((c, i) => { if (!keepA[i]) wins.push({ start: Number(c[1]), end: Number(c[2]) }); });
  newC.forEach((c, i) => { if (!keepB[i]) wins.push({ start: Number(c[1]), end: Number(c[2]) }); });
  if (!wins.length) return { whole: false, windows: [] };
  const blocks = (list) => {
    const out = [];
    list.forEach((c) => {
      const s0 = Number(c[1]), e0 = Number(c[2]);
      const last = out[out.length - 1];
      if (last && s0 - last.end <= gap) last.end = Math.max(last.end, e0);
      else out.push({ start: s0, end: e0 });
    });
    return out;
  };
  const all = blocks(oldC).concat(blocks(newC));
  for (let changed = true; changed;) {
    changed = false;
    wins.forEach((w) => all.forEach((b) => {
      if (b.start <= w.end && b.end >= w.start && (b.start < w.start || b.end > w.end)) {
        w.start = Math.min(w.start, b.start); w.end = Math.max(w.end, b.end); changed = true;
      }
    }));
    wins.sort((x, y) => x.start - y.start);
    const merged = [];
    wins.forEach((w) => {
      const last = merged[merged.length - 1];
      if (last && w.start <= last.end) { if (w.end > last.end) { last.end = w.end; } changed = changed || false; }
      else merged.push({ start: w.start, end: w.end });
    });
    if (merged.length !== wins.length) changed = true;
    wins = merged;
  }
  const lo = Math.min.apply(null, all.map((b) => b.start)), hi = Math.max.apply(null, all.map((b) => b.end));
  const covered = wins.reduce((t, w) => t + (w.end - w.start), 0);
  const whole = hi > lo && covered > 0.6 * (hi - lo);
  return {
    whole,
    windows: wins.map((w) => ({ start: w.start, end: w.end, cues: newC.filter((c) => Number(c[1]) >= w.start - 1e-6 && Number(c[2]) <= w.end + 1e-6) })),
  };
}

// ── ✔ Check words: what a doubtful word probably is (1.48 Studio; 1.52
// shared with the panel, + the Amharic dictionary) ─────────────────────────
// Edit distance in letters (one Ethiopic letter = one syllable: a wrong vowel is 1).
function editDistance(a, b) {
  a = Array.from(String(a)); b = Array.from(String(b));
  let prev = b.map((_, j) => j + 1);
  prev.unshift(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
// The dictionary: "word<TAB>count" lines (made once from the Amharic language
// model) -> words grouped by length in letters, most used first.
function dictFromText(text) {
  const byLen = {};
  String(text || '').split('\n').forEach((line) => {
    const t = line.indexOf('\t');
    const w = (t < 0 ? line : line.slice(0, t)).trim();
    if (!w) return;
    const n = t < 0 ? 1 : (Number(line.slice(t + 1)) || 1);
    const len = Array.from(w).length;
    (byLen[len] = byLen[len] || []).push([w, n]);
  });
  Object.keys(byLen).forEach((k) => byLen[k].sort((x, y) => y[1] - x[1]));
  return { byLen };
}
// word -> up to `max` suggestions: the 🧠 / 👤 memory first (fixes:
// { wrong: right }), then words of THIS video that look like it and are not
// doubtful themselves (names and terms repeat), then the dictionary's
// look-alikes (most used first).
function suggestWords(word, cues, fixes, max, dict) {
  const clean = (w) => String(w || '').replace(/[*~]/g, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  const w = clean(word);
  max = max || 3;
  if (!w) return [];
  const out = [];
  const add = (x) => { if (x && x !== w && out.indexOf(x) < 0) out.push(x); };
  if (fixes && fixes[w]) add(fixes[w]);
  const len = Array.from(w).length;
  const lim = Math.max(1, Math.floor(len / 3));
  const freq = {};
  (cues || []).forEach((c) => {
    const doubt = {};
    (c.doubt || []).forEach((d) => { doubt[clean(d)] = 1; });
    String(c.text || '').replace(/~[^~]*~/g, ' ').split(/\s+/).forEach((raw) => {
      const x = clean(raw);
      if (!x || doubt[x] || x === w) return;
      freq[x] = (freq[x] || 0) + 1;
    });
  });
  Object.keys(freq).map((x) => ({ x, d: Math.abs(Array.from(x).length - len) <= lim ? editDistance(x, w) : 99, n: freq[x] }))
    .filter((o) => o.d <= lim)
    .sort((a, b) => a.d - b.d || b.n - a.n || (a.x < b.x ? -1 : 1))
    .forEach((o) => add(o.x));
  if (dict && dict.byLen && out.length < max) {
    const found = [];
    for (let L = Math.max(1, len - lim); L <= len + lim; L++) {
      (dict.byLen[L] || []).forEach(([x, n]) => {
        if (x === w) return;
        const d = editDistance(x, w);
        if (d <= lim) found.push({ x, d, n });
      });
    }
    found.sort((a, b) => a.d - b.d || b.n - a.n).forEach((o) => add(o.x));
  }
  return out.slice(0, max);
}

// ── 🔎 Footage search (1.75) ──────────────────────────────────────────────────
// Every word said in the editor's footage, with its time, found by the
// spelling people actually type: the letters that sound the same are one
// (ሀ ሐ ኀ, ሰ ሠ, አ ዐ, ጸ ፀ; and ሃ = ሀ, ኣ = አ), punctuation and case do not count.
const AMH_FOLD_ROWS = { 0x1210: 0x1200, 0x1280: 0x1200, 0x1220: 0x1230, 0x12D0: 0x12A0, 0x1340: 0x1338 };
function amhFold(text) {
  let out = '';
  for (const ch of String(text || '').toLowerCase()) {
    let c = ch.codePointAt(0);
    if (c >= 0x1360 && c <= 0x1368) continue;              // ፠ ። ፣ ፤ ፥ ፦ ፧ ፨ (punctuation)
    if (c >= 0x1200 && c <= 0x137F) {
      const row = c & ~7, ord = c & 7;
      const to = AMH_FOLD_ROWS[row];
      if (to != null) c = to + ord;
      const base = c & ~7;
      // the 4th form of the "a" letters sounds like the 1st (ሃ = ሀ, ኣ = አ)
      if ((base === 0x1200 || base === 0x12A0) && (c & 7) === 3) c = base;
      out += String.fromCodePoint(c);
    } else if (/[\p{L}\p{N}]/u.test(ch)) out += ch;
  }
  return out;
}
// The words of a query (folded), at most 6.
function searchTerms(query) {
  return String(query || '').split(/[\s፡።፣፤፥፦፧፨,.!?;:"'()]+/).map(amhFold).filter(Boolean).slice(0, 6);
}
// files: [{ path, name, words: [[word, start, end], ...] }]. A hit is where
// the query's words follow each other; each word may be inside a longer one
// (ለኢትዮጵያ has ኢትዮጵያ). Exact words rank first. -> [{ path, name, t, end,
// before, match, after, score }] (best first, at most max).
function searchFootage(files, query, max) {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const out = [];
  (files || []).forEach((f) => {
    const ws = f.words || [];
    const folded = f._fold || (f._fold = ws.map((w) => amhFold(w[0])));
    for (let i = 0; i + terms.length <= ws.length; i++) {
      let score = 0;
      for (let k = 0; k < terms.length; k++) {
        const w = folded[i + k], q = terms[k];
        if (w === q) score += 3;
        else if (w.startsWith(q) || w.endsWith(q)) score += 2;
        else if (q.length >= 2 && w.indexOf(q) >= 0) score += 1;
        else { score = 0; break; }
      }
      if (!score) continue;
      const j = i + terms.length - 1;
      out.push({
        path: f.path, name: f.name || '', t: ws[i][1], end: ws[j][2], score,
        before: ws.slice(Math.max(0, i - 5), i).map((w) => w[0]).join(' '),
        match: ws.slice(i, j + 1).map((w) => w[0]).join(' '),
        after: ws.slice(j + 1, j + 7).map((w) => w[0]).join(' '),
      });
    }
  });
  out.sort((a, b) => (b.score - a.score) || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.t - b.t));
  return out.slice(0, max || 200);
}
// A little before and after a hit, so the cut does not start mid-breath
// (seconds of the file, never past its ends).
function searchClipRange(hit, dur, lead, tail) {
  const a = Math.max(0, hit.t - (lead == null ? 0.6 : lead));
  const b = Math.min(dur || Infinity, hit.end + (tail == null ? 2.5 : tail));
  return { start: Math.round(a * 1000) / 1000, end: Math.round(b * 1000) / 1000 };
}
// The word-by-word captions of one listened piece -> [[word, start, end]]
// (a caption of several words shares its time between them by length).
function wordsFromCues(cues) {
  const out = [];
  (cues || []).forEach((c) => {
    const text = String(c.text || '').replace(/\[S\d+\]\s*/g, '').replace(/[*~]/g, '').trim();
    const ws = text.split(/\s+/).filter(Boolean);
    if (!ws.length) return;
    if (Array.isArray(c.wt) && c.wt.length === ws.length) { ws.forEach((w, k) => out.push([w, c.wt[k][0], c.wt[k][1]])); return; }
    const total = ws.reduce((n, w) => n + w.length, 0) || 1;
    let t = c.start;
    ws.forEach((w) => { const d = (c.end - c.start) * w.length / total; out.push([w, Math.round(t * 1000) / 1000, Math.round((t + d) * 1000) / 1000]); t += d; });
  });
  return out;
}

// Node (tests) — no-op in the CEP browser where `module` is undefined.

// ── 🔤 spelling hints (1.94.59, Studio S4) ─────────────────────────────────
// A word that is not in the Amharic word list (the language model's 109,612
// words), even with its common prefixes / endings taken off, AND is one letter
// from a common word (5+ uses) is underlined, with that word as the hint.
// Measured (owner chose "Balanced"): 39 of 50 seeded typos caught; correct
// words underlined 2.0% in speech transcripts, 10.6% in technical UI text
// (loanwords like ካፕሽን). A plain "not in the list" check underlined 23% of
// correct words: Amharic glues -ም -ና -ን -ው and በ- የ- ለ- onto words.
const SPELL_ROWS = [[0x1200, 0x1210, 0x1280], [0x1230, 0x1220], [0x1338, 0x1340], [0x12A0, 0x12D0]];
const SPELL_ROW_TO = {};
SPELL_ROWS.forEach((fam) => fam.forEach((r) => { SPELL_ROW_TO[r] = fam[0]; }));
// the letters Amharic writers swap freely (ሀ ሐ ኀ, ሰ ሠ, ጸ ፀ, አ ዐ) count as one
function spellNorm(w) {
  let o = '';
  for (const ch of String(w || '')) {
    const cp = ch.codePointAt(0);
    const row = cp - ((cp - 0x1200) % 8);
    o += SPELL_ROW_TO[row] != null && cp >= 0x1200 && cp <= 0x137F ? String.fromCodePoint(SPELL_ROW_TO[row] + (cp - row)) : ch;
  }
  return o;
}
const SPELL_WORD = /^[\u1200-\u135A]{2,}$/;
const SPELL_PRE = ['እንደ', 'ስለ', 'ወደ', 'እስከ', 'ከነ', 'የሚ', 'የማ', 'የተ', 'በተ', 'ለተ', 'የ', 'በ', 'ለ', 'ከ', 'ሲ', 'እና'];
const SPELL_SUF = ['ዎችን', 'ዎቹን', 'ዎቹ', 'ዎች', 'ውን', 'ችን', 'ም', 'ና', 'ስ', 'ን', 'ማ', 'ኮ', 'ሳ', 'ው', 'ዋ', 'ችሁ', 'ዎ', 'ዎን'];
const spellOrd = (ch) => { const cp = ch.codePointAt(0); return cp >= 0x1200 && cp <= 0x135A ? (cp - 0x1200) % 8 : -1; };
const spellSet = (ch, ord) => { const cp = ch.codePointAt(0); return String.fromCodePoint(cp - ((cp - 0x1200) % 8) + ord); };
// w and its forms with a prefix / ending taken off (two rounds); each with
// how to put the taken part back on a suggested stem
function spellStems(w) {
  const out = [{ s: w, wrap: (c) => c }];
  const seen = { [w]: 1 };
  const add = (s, wrap) => { if (s.length >= 2 && !seen[s]) { seen[s] = 1; out.push({ s, wrap }); } };
  for (let round = 0; round < 2; round++) {
    out.slice().forEach(({ s: x, wrap: f }) => {
      SPELL_PRE.forEach((p) => { if (x.startsWith(p) && x.length - p.length >= 2) add(x.slice(p.length), (c) => f(p + c)); });
      SPELL_SUF.forEach((q) => { if (x.endsWith(q) && x.length - q.length >= 2) add(x.slice(0, -q.length), (c) => f(c + q)); });
      // the definite -u / -a merged into the last letter: ካፕሽኑ -> ካፕሽን (+ -ን: ካፕሽኑን)
      const o1 = spellOrd(x[x.length - 1]);
      if (x.length >= 3 && (o1 === 1 || o1 === 3)) add(x.slice(0, -1) + spellSet(x[x.length - 1], 5), (c) => f(c.slice(0, -1) + spellSet(c[c.length - 1], o1)));
      if (x.length >= 3 && x[x.length - 1] === 'ን') {
        const o2 = spellOrd(x[x.length - 2]);
        if (o2 === 1 || o2 === 3) add(x.slice(0, -2) + spellSet(x[x.length - 2], 5), (c) => f(c.slice(0, -1) + spellSet(c[c.length - 1], o2) + 'ን'));
      }
    });
  }
  return out;
}
// the index: every word (normalized) and, for the common ones, their
// one-letter deletions - a look-up is a few Map reads, not a scan of 109k words
function spellIndex(text, minCommon) {
  minCommon = minCommon || 5;
  const counts = new Map();
  const shown = new Map();
  String(text || '').split('\n').forEach((line) => {
    const t = line.indexOf('\t');
    const w = (t < 0 ? line : line.slice(0, t)).trim();
    if (!w) return;
    const n = t < 0 ? 1 : (Number(line.slice(t + 1)) || 1);
    const k = spellNorm(w);
    counts.set(k, (counts.get(k) || 0) + n);
    if (!shown.has(k) || shown.get(k)[1] < n) shown.set(k, [w, n]);
  });
  const del = new Map();
  counts.forEach((n, k) => {
    if (n < minCommon) return;
    for (let i = 0; i < k.length; i++) {
      const d = k.slice(0, i) + k.slice(i + 1);
      const a = del.get(d);
      if (a) a.push(k); else del.set(d, [k]);
    }
  });
  return { counts, shown, del, minCommon };
}
function spellOneAway(q, idx) {
  const n = q.length;
  const near = (k) => {
    if (k === q) return false;
    if (k.length === n) { let d = 0; for (let i = 0; i < n && d < 2; i++) if (k[i] !== q[i]) d++; return d === 1; }
    const [a, b] = k.length > n ? [k, q] : [q, k];
    if (a.length - b.length !== 1) return false;
    for (let i = 0; i < a.length; i++) if (a.slice(0, i) + a.slice(i + 1) === b) return true;
    return false;
  };
  let best = null;
  const take = (k) => { const c = idx.counts.get(k) || 0; if (c >= idx.minCommon && near(k) && (!best || c > best[1])) best = [k, c]; };
  (idx.del.get(q) || []).forEach(take);                 // q + one letter
  for (let i = 0; i < n; i++) {
    const d = q.slice(0, i) + q.slice(i + 1);
    if (idx.counts.has(d)) take(d);                     // q - one letter
    (idx.del.get(d) || []).forEach(take);               // one letter different
  }
  return best;
}
// null when the word is fine (or not Amharic); else { suggest } - ok: words
// the editor said are right (and their fixes)
function spellCheck(word, idx, ok) {
  if (!idx) return null;
  const w = String(word || '').replace(/[*~]/g, '').replace(/^[^\u1200-\u135A]+|[^\u1200-\u135A]+$/g, '');
  if (!SPELL_WORD.test(w)) return null;
  const nw = spellNorm(w);
  if (ok && (ok[w] || ok[nw])) return null;
  const stems = spellStems(nw);
  if (stems.some((x) => idx.counts.has(x.s))) return null;
  let best = null;
  stems.forEach((x) => {
    const b = spellOneAway(x.s, idx);
    if (b && (!best || b[1] > best.n)) best = { n: b[1], k: x.wrap((idx.shown.get(b[0]) || [b[0]])[0]) };
  });
  return best ? { word: w, suggest: best.k } : null;
}
// the words of a caption to underline (each once)
function spellWordsIn(text, idx, ok) {
  if (!idx) return [];
  const out = [];
  String(text || '').replace(/~[^~]*~/g, ' ').split(/\s+/).forEach((raw) => {
    const r = spellCheck(raw, idx, ok);
    if (r && out.indexOf(r.word) < 0) out.push(r.word);
  });
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { keepWordTimes, skipTarget, wholeStruck,
    parseSrt, formatSrtTs, cleanCueLines, AMH_PUNCT_CHARS,
    detectSpeaker, normalizeCues,
    speakerPrefix, noEmph, srtTextFromCues, displaySrtTextFromCues, vttTextFromCues, txtTextFromCues,
    speakerSummary, aeHostCall, replaceWords, learnFixes, applyFixes, doubtRanges, splitTextAt,
    validateLicense,
    englishStarter, englishBase, ENGLISH_WORDS, ENGLISH_WORD_RE,
    cleanupWords, silenceLevels, findSilences, pausesFrom, findRepeats, findFillers, snapQuiet, mergeRanges, cutTime, uncutTime,
    remapCuesAfterCut, undoCutCues, remapMediaAfterCut, CLEANUP_FILLERS, CLEANUP_FILLER_WORDS,
    findZoomMoments, cutRanges, findTextCuts, exactWordTimes, regroupCues,
    LICENSE_TOKEN_PUBKEY_PEM, licenseTokenParse, verifyLicenseToken,
    amhType, amhRowOf, styledUpdatePlan,
    editDistance, dictFromText, suggestWords, spellNorm, spellStems, spellIndex, spellCheck, spellWordsIn,
    amhFold, searchTerms, searchFootage, searchClipRange, wordsFromCues,
  };
}
