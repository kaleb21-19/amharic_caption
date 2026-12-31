#!/usr/bin/env node
/*
 * test_panel_dom.js — DOM-level tests for panel/js/main.js.
 *
 * Loads main.js (plus core.js) inside Node's vm with a minimal no-dependency
 * DOM shim (tools/test/dom_shim.js), then drives the panel as a browser would:
 * segmented-control clicks, settings persistence across a reload, the license
 * gate (bad keys, trial exhausted, activation), a full cache-hit
 * transcribe -> review -> edit -> export path writing real SRT/VTT/TXT files
 * to a temp folder with speaker tags intact, and the per-clip batch cache:
 * a sequence run serves unchanged clips from the single-clip-entry cache and
 * re-transcribes only the clips whose key changed. Warm-worker IO is faked
 * (opts.hooks warmStart/warmSend) so no python process is needed.
 *
 * Run:  node tools/test/test_panel_dom.js
 * No dependencies (Node's assert + vm only). Exits non-zero on any failure.
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const vm     = require('vm');

const REPO     = path.resolve(__dirname, '..', '..');
const PANEL_JS = path.join(REPO, 'panel', 'js');
const DEV      = path.join(os.homedir(), 'Documents', 'amharic-captions');
const { makeDocument, makeLocalStorage } = require('./dom_shim.js');

// Never touch the real ~/.amharic_captions_* files. loadPanel() points each
// panel at a temp home and restores the variable on close(), but a panel's
// async license check can finish AFTER close() — it once overwrote the dev
// PC's real license with a test lease. So the whole run defaults to a
// throwaway home, and the end of the run checks the real files are untouched.
const REAL_IDENTITY = ['.amharic_captions_license.json', '.amharic_captions_machine.json']
  .map((f) => path.join(os.homedir(), f));
const realIdentityState = () => REAL_IDENTITY.map((f) => {
  try { const s = fs.statSync(f); return f + ':' + s.size + ':' + s.mtimeMs; } catch (e) { return f + ':-'; }
}).join('|');
const REAL_IDENTITY_BEFORE = realIdentityState();
process.env.AMH_MACHINE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_panel_home_'));
// Placed captions + 🕘 Recent entries go to a temporary folder, never the
// real Documents/AmharicCaptions (checked again at the end of the run).
const REAL_CAPTIONS = path.join(os.homedir(), 'Documents', 'AmharicCaptions');
const realCaptionsState = () => { try { return fs.readdirSync(REAL_CAPTIONS).length; } catch (e) { return -1; } };
const REAL_CAPTIONS_BEFORE = realCaptionsState();
process.env.AMH_CAPTIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_panel_captions_'));

// The tests' own transcript cache (never the real one the installed panel
// uses: a full real cache — 200 entries — pushed the test's entry out)
const CACHE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'amh_test_cache_')), 'amh_transcript_cache.json');
process.env.AMH_CACHE_FILE = CACHE_FILE;
const ENGINE_FILES = ['ethio_srt.py','ctc_beam.py','amh_correct.py','amh_decode.py','amh_vad.py','amh_lm.py','amh_lm.json.gz','amh_wordlm.py','amh_words.lm'];

const CUE1 = '\u1230\u120b\u121d \u12a5\u1295\u12f5\u1275 \u1290\u1205';
const CUE2 = '\u12f0\u1205\u1293 \u1290\u129d \u12a0\u121d\u1235\u1325\u1293\u1208\u1209';
const CACHE_SEED_SRT = ['1','00:00:01,000 --> 00:00:03,000','[S1] '+CUE1,'','2','00:00:03,000 --> 00:00:06,000','[S2] '+CUE2,''].join('\n');

/* ---------- runtime replication ---------- */
function detectRuntime() {
  const dirs = [PANEL_JS,path.dirname(PANEL_JS),path.join(path.dirname(PANEL_JS),'js'),path.join(path.dirname(PANEL_JS),'..')];
  const roots = []; for (const d of dirs) { if (!d || roots.indexOf(d) >= 0) continue; roots.push(d); }
  const complete = (base) => {
    if (!base || !fs.existsSync(base)) return false;
    if (!fs.existsSync(path.join(base,'ethio_srt.py'))) return false;
    const modelOk = fs.existsSync(path.join(base,'model','model_meta.json')) || fs.existsSync(path.join(base,'ethio-asr','config.json'));
    const binOk   = fs.existsSync(path.join(base,'bin','ffmpeg'))   || fs.existsSync(path.join(base,'bin','ffmpeg.exe'));
    const pyOk    = fs.existsSync(path.join(base,'python','bin','python3')) || fs.existsSync(path.join(base,'python','python.exe'));
    const featureOk = ['amh_lm.py','amh_lm.json.gz','amh_vad.py','silero_vad.onnx']
      .every((f) => fs.existsSync(path.join(base, f)));
    return modelOk && binOk && pyOk && featureOk;
  };
  for (const base of roots) { const c = path.join(base,'runtime'); if (complete(c)) return c; }
  if (complete(path.join(DEV,'runtime'))) return path.join(DEV,'runtime');
  if (fs.existsSync(path.join(DEV,'ethio_srt.py'))) return DEV;
  // Portable last resort: REPO is derived from this file's own location
  // (path.resolve(__dirname, '..', '..')), so it's correct in ANY checkout —
  // local dev under a differently-named folder, a fresh clone, or a CI
  // runner (whose $HOME never matches the hardcoded DEV guess above, so a
  // freshly checked-out CI repo used to throw here before this fallback
  // existed). MODEL_DIR only ever feeds a cache-key hash in this file, never
  // reads from disk, so it doesn't need to actually exist.
  if (fs.existsSync(path.join(REPO,'ethio_srt.py'))) return REPO;
  throw new Error('cannot replicate runtime detection');
}
const RUNTIME   = detectRuntime();
const MODEL_DIR = (RUNTIME === DEV || RUNTIME === REPO) ? path.join(RUNTIME,'ethio-asr') : path.join(RUNTIME,'model');

function engineHashFor() {
  const h = crypto.createHash('sha1');
  for (const f of ENGINE_FILES) {
    try { h.update(f + ':' + Math.floor(fs.statSync(path.join(RUNTIME,f)).mtimeMs)); }
    catch (e) { h.update(f + ':x'); }
  }
  return h.digest('hex').slice(0,8);
}

function cacheKeyFor(src, opts) {
  opts = opts || {};
  const h = crypto.createHash('sha1');
  h.update(src);
  if (opts.range) { h.update(':' + String(opts.range.sourceIn||0)); h.update(':' + String(opts.range.duration||0)); }
  h.update(':' + (opts.cap||'words') + ':' + (opts.group||3) + ':' + (opts.chars||42));
  h.update(':' + engineHashFor() + ':' + MODEL_DIR);
  h.update(':' + String(opts.offset||0));
  try { const st = fs.statSync(src); h.update(':' + st.size + ':' + Math.floor(st.mtimeMs)); } catch (e) {}
  return h.digest('hex').slice(0,24);
}

function snapshotCache() { try { return fs.readFileSync(CACHE_FILE,'utf8'); } catch (e) { return null; } }
function restoreCache(raw) {
  try { if (raw === null) fs.unlinkSync(CACHE_FILE); else fs.writeFileSync(CACHE_FILE,raw,'utf8'); } catch (e) {}
}

/* ---------- harness ---------- */
// The license server, with this computer's free minutes already given in the
// Telegram bot (1.10.7): 20 free minutes, each job charged in seconds.
const minutesState = (left, extra) => Object.assign({ mode: 'minutes', status: 'active', minutes: 20, seconds_total: 1200, seconds_left: left }, extra || {});
const trialServer = (opts) => {
  opts = opts || {};
  let left = opts.left === undefined ? 1200 : opts.left;
  const st = opts.status || 'active';
  return async (url, init) => {
    const u = String(url);
    if (u.includes('/api/trial?v=2')) return { ok: true, json: async () => minutesState(left, { status: st }) };
    if (u.includes('/api/trial/use')) {
      const b = JSON.parse((init && init.body) || '{}');
      const give = st === 'active' && !opts.deny ? Math.min(b.seconds || 1, left) : 0;
      left -= give;
      if (opts.onUse) opts.onUse(b, give);
      return { ok: true, json: async () => minutesState(left, { status: st, charged: give > 0, seconds: give, ticket: give > 0 ? 't2.' + b.mid + '.' + b.run_id + '.9999999999.' + give + '.' + '0'.repeat(128) : undefined }) };
    }
    if (opts.more) { const r = opts.more(u, init); if (r) return r; }
    return { ok: false, json: async () => null };
  };
};
const defaultFetch = trialServer();
const defaultCsiReply = {ok:true,captionItemName:'Caption',placed:true,requestedStart:0,landedStart:1,landedEnd:3,note:null};

function loadPanel(opts) {
  opts = opts || {};
  const prevHome  = process.env.AMH_MACHINE_HOME;
  const storage   = opts.storage || makeLocalStorage();
  // New installs default to Amharic; these tests assert the English strings,
  // so pin English unless a test chose a language itself.
  if (!storage.getItem('amh.lang')) storage.setItem('amh.lang', 'en');
  const document  = makeDocument();
  const madeHome  = opts.machineHome;
  const machineHome = madeHome || fs.mkdtempSync(path.join(os.tmpdir(),'amh_dom_mach_'));
  process.env.AMH_MACHINE_HOME = machineHome;

  const sandbox = {
    console,
    require:    module.require.bind(module),
    process, Buffer,
    setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate,
    crypto: globalThis.crypto,
    navigator:  { userAgent: 'dom-shim-test' },
    localStorage: storage,
    document,
    CSInterface: class { evalScript(jsx,cb) {
      if (/^try\{\(typeof AMH_HOST_V/.test(jsx)) { if (opts.hostLoad) opts.hostLoad.push(jsx); cb('amh-host-ok'); return; }   // 1.95.144 the panel's own host.jsx
      if (opts.evalLog) opts.evalLog.push(jsx);
      if (opts.csiRaw) { cb(opts.csiRaw(jsx)); return; }
      cb(JSON.stringify(opts.csiReply || defaultCsiReply));
    } },
    cep: { fs:{ showOpenDialog(multi, chooseDir, title){ return opts.openDialog ? opts.openDialog(multi, chooseDir, title) : (opts.folderDialog ? opts.folderDialog() : {err:1}); } },
            util:{ openURLInDefaultBrowser(u){ if (opts.openUrl) opts.openUrl.push(u); } } },
    __adobe_cep__:{
      getHostEnvironment(){ return JSON.stringify({appName: opts.hostApp || 'PPRO', appSkinInfo:{appBackgroundColor:{red:30,green:30,blue:30}}}); },
      addEventListener(){},
      registerKeyEventsInterest(json){ if (opts.keyLog) opts.keyLog.push(json); },
    },
    fetch: opts.fetch || defaultFetch,
    addEventListener(){}, removeEventListener(){}, open(){},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    atob: (b64) => Buffer.from(String(b64), 'base64').toString('binary'),   // as in CEP / the Studio's webview
    TextEncoder,                                                            // likewise
  };
  sandbox.window = sandbox;
  sandbox.__dirname  = opts.dirname || PANEL_JS;
  sandbox.__filename = path.join(PANEL_JS,'main.js');

  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(PANEL_JS,'core.js'),'utf8'),  ctx);
  vm.runInContext(fs.readFileSync(path.join(PANEL_JS,'qrcode.js'),'utf8'),  ctx);
  vm.runInContext(fs.readFileSync(path.join(PANEL_JS,'i18n.js'),'utf8'),  ctx);
  vm.runInContext(fs.readFileSync(path.join(PANEL_JS,'main.js'),'utf8'),  ctx);

  // Optional warm-worker fakes (so batch-transcribe tests never spawn python).
  // main.js's function declarations are writable globals, so reassigning them
  // here bypasses the real warmStart()/warmSend() transport entirely.
  if (opts.hooks) {
    ctx.__hooks = opts.hooks;
    vm.runInContext('warmStart = __hooks.warmStart; warmSend = __hooks.warmSend;', ctx);
    // The fake engine needs no permission (1.10.3 engineAuth is tested in 10e).
    vm.runInContext('engineAuth = async () => ({ lease: "test" });', ctx);
  }

  // 1.94.2: the Customize box is the Studio's only; the tests of its
  // controls switch it on in the panel (opts.realPanel keeps the real panel)
  if (!opts.realPanel) vm.runInContext('PANEL_CUSTOMIZE = true;', ctx);
  // 1.94.72: the first-captions tips are tested in 5d3; elsewhere a run goes straight on
  vm.runInContext('saveSettings({ audioTipSeen: true, autoUpdate: false });', ctx);   // 1.94.78: tested in 4w

  let mid = null;
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(machineHome,'.amharic_captions_machine.json'),'utf8'));
    if (rec && /^(?:[0-9a-f]{8}|[0-9a-f]{16})$/.test(rec.id)) mid = rec.id;
  } catch (e) {}

  return {
    document, storage, machineHome, mid,
    els: (id) => document.getElementById(id),
    // Evaluate an expression inside the main.js vm context (e.g. fetch a
    // function declaration by name: evalVm('clipCacheKey')).
    evalVm: (code) => vm.runInContext(code, ctx),
    close() {
      // Assigning undefined to process.env stores the string "undefined",
      // which later panels treat as a relative home dir (./undefined/).
      if (prevHome === undefined) delete process.env.AMH_MACHINE_HOME;
      else process.env.AMH_MACHINE_HOME = prevHome;
      if (!madeHome) { try { fs.rmSync(machineHome,{recursive:true,force:true}); } catch(e){} }
    },
  };
}

const flush = (ms) => new Promise((r) => setTimeout(r, ms));

function mkKey(mid, exp, sig) { return 'AMH-' + (mid+exp+sig).match(/.{4}/g).join('-'); }
function has(text, needle, label) {
  assert.ok(String(text).indexOf(needle) >= 0,
    (label||'string') + ' should contain ' + JSON.stringify(needle) + ' got: ' + JSON.stringify(String(text).slice(0,300)));
}

/* ---------- tests ---------- */
let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  [OK] ' + name); }
  catch (e) { fail++; console.log('  [FAIL] ' + name + '\n        ' + (e.stack ? String(e.stack).split('\n').slice(0,4).join('\n        ') : e)); }
}

(async () => {
await t('1. load: theme, runtime, version, font pill, health rows, onboarding', async () => {
  const p = loadPanel();
  try {
    await flush(10);
    assert.ok(p.mid && /^(?:[0-9a-f]{8}|[0-9a-f]{16})$/.test(p.mid), 'machine id created');
    assert.strictEqual(p.els('machineIdDisplay').textContent, p.mid);
    assert.strictEqual(p.document.documentElement.getAttribute('data-theme'), 'dark');
    assert.strictEqual(p.els('panelVersion').textContent, '1.95.148');
    assert.ok(p.els('statusPill').classList.contains('ready'), 'status pill ready');
    assert.match(String(p.els('statusText').textContent), /^ready/);
    assert.strictEqual(p.els('healthList').children.length, 5, '5 health rows');
    assert.ok(['ok','warn'].includes(p.els('fontPill').className), 'font pill: ' + p.els('fontPill').className);
    await flush(80);
    assert.ok(p.els('onboard').classList.contains('show'), 'onboarding visible on first run');
  } finally { p.close(); }
});

await t('2. settings: defaults, live toggles, persistence across reload', async () => {
  const storage = makeLocalStorage();
  const p1 = loadPanel({ storage });
  const homeDir = p1.machineHome;
  p1.close();

  const p = loadPanel({ storage, machineHome: homeDir });
  try {
    // 1.94.6: a new editor starts with 3 words per caption (grouped)
    assert.strictEqual(p.els('capGroup').classList.contains('active'), true);
    assert.strictEqual(p.els('capWords').classList.contains('active'), false);
    assert.strictEqual(p.els('srcClip').classList.contains('active'), true);
    p.els('capWords').fire('click');
    assert.strictEqual(p.els('capWords').classList.contains('active'), true);
    assert.strictEqual(p.els('groupSize').disabled, true, 'groupSize disabled in words mode');

    p.els('capGroup').fire('click');
    assert.strictEqual(p.els('capGroup').classList.contains('active'), true);
    assert.strictEqual(p.els('capWords').classList.contains('active'), false);
    assert.strictEqual(p.els('groupSize').disabled, false);
    assert.strictEqual(JSON.parse(storage.getItem('amh.settings')||'{}').cap, 'grouped');

    p.els('srcWork').fire('click');
    p.els('groupSize').value = '5';
    p.els('groupSize').fire('input');
    assert.ok(p.els('fmtH').classList.contains('active'), 'horizontal by default');
    p.els('fmtV').fire('click');
    assert.ok(p.els('fmtV').classList.contains('active') && !p.els('fmtH').classList.contains('active'), 'vertical selected');
    const s = JSON.parse(storage.getItem('amh.settings')||'{}');
    assert.strictEqual(s.speakers, undefined, 'no speaker setting any more');
    assert.strictEqual(s.source, 'work');
    assert.strictEqual(s.group, 5);
    assert.strictEqual(s.format, 'v', 'video shape saved');
    assert.strictEqual(s.chars, 22, 'vertical = short captions');
    // reset group so cache key stays deterministic
    p.els('groupSize').value = '3'; p.els('groupSize').fire('input');

    // reload: shared storage + same machine home
    const p2 = loadPanel({ storage, machineHome: homeDir, folderDialog: () => ({err:1}) });
    try {
      assert.strictEqual(p2.els('capGroup').classList.contains('active'), true, 'cap grouped remembered');
      assert.strictEqual(p2.els('groupSize').disabled, false, 'syncStyleControls on reload');
      assert.strictEqual(p2.els('srcWork').classList.contains('active'), true, 'source remembered');
      assert.strictEqual(p2.els('fmtV').classList.contains('active'), true, 'video shape remembered');
    } finally { p2.close(); }
  } finally { p.close(); }
});

await t('3. license: initial trial, bad keys, activation', async () => {
  const p = loadPanel();
  try {
    await flush(5);
    assert.strictEqual(p.els('runBtn').disabled, false);
    assert.strictEqual(p.els('licenseStatus').textContent, 'Free trial: 20:00 minutes left', 'free minutes shown');

    // empty key
    p.els('licenseInput').value = '   ';
    p.els('licenseActivate').fire('click');
    assert.strictEqual(p.els('licenseStatus').textContent, 'Paste your activation code or license key first');

    // garbage
    p.els('licenseInput').value = 'hello';
    p.els('licenseActivate').fire('click');
    await flush(5);
    assert.strictEqual(p.els('licenseStatus').textContent, 'Invalid key format');
    // 1.95.73: seen under the code box, and a status refresh does not take it away
    p.evalVm("TRIAL_MIN = { status: 'none' }; updateLicenseUI()");
    assert.strictEqual(p.els('licenseAnswer').textContent, 'Invalid key format');
    assert.strictEqual(p.els('licenseAnswer').style.display, '');

    // wrong machine
    p.els('licenseInput').value = mkKey('ffffffff','00000000','0123456789abcdef');
    p.els('licenseActivate').fire('click');
    await flush(5);
    assert.match(p.els('licenseStatus').textContent, /different machine/i);

    // valid key + server confirm -> Licensed
    let validateBody = null;
    const licFetch = async (url, o) => {
      const u = String(url);
      if (u.includes('/api/validate')) {
        validateBody = JSON.parse((o && o.body) || '{}');
        return { ok:true, json:async()=>({valid:true, token:'v1.b1b2c3d400000000.' + '0'.repeat(128)}) };
      }
      if (u.includes('/api/trial'))    return { ok:true, json:async()=>({used:0}) };
      return { ok:true, json:async()=>({ok:true}) };
    };
    const p2 = loadPanel({ storage: p.storage, machineHome: p.machineHome, fetch: licFetch, folderDialog: () => ({err:1}) });
    try {
      p2.evalVm('verifyLicenseToken = async (t, pk, m) => ({ ok: true, expiry: "00000000" });');
      p2.els('licenseInput').value = mkKey(p.mid, '00000000', '0123456789abcdef');
      p2.els('licenseActivate').fire('click');
      await flush(30);
      assert.strictEqual(p2.els('licenseStatus').textContent, 'Licensed');
      assert.strictEqual(p2.els('licenseAnswer').style.display, 'none', 'nothing left under the code box');
      assert.strictEqual(p2.els('runBtn').disabled, false);
      assert.strictEqual(p2.els('machineIdSection').style.display, 'none');
      assert.strictEqual(p2.els('footLicensed').style.display, '', 'footer says Licensed');
      // main.js must append the success message even when the log box is
      // empty (fresh panel), so it is the on-screen confirmation.
      assert.strictEqual(JSON.parse(p2.storage.getItem('amh.license') || 'null').valid, true);
      assert.ok(fs.existsSync(path.join(p2.machineHome, '.amharic_captions_license.json')),
        'activation persists a durable license file');
      assert.ok(/License activated successfully./.test(p2.els('logBox').textContent),
        'activation message appended to log');
      // which computer (not which internet address) — the server counts
      // computers per key to spot a license copied to friends
      assert.ok(validateBody && /^[0-9a-f]{8}$/.test(validateBody.hf || ''), 'activation sends the computer fingerprint: ' + JSON.stringify(validateBody && validateBody.hf));
      assert.strictEqual(validateBody.hf, p2.evalVm('hostFingerprint()'), 'the same one the machine record keeps');
    } finally { p2.close(); }
  } finally { p.close(); }
});

await t('3.5 license: unsigned legacy state is always refused', async () => {
  // Legacy-shaped state is not a license. It is rejected even when its
  // timestamp is current or in the future.
  const forged = makeLocalStorage();
  forged.setItem('amh.license', JSON.stringify({
    key: mkKey('00000000', '00000000', '0123456789abcdef'),
    valid: true, serverValidated: true,
    activated: Date.now() + 365 * 86400000,
  }));
  const pf = loadPanel({ storage: forged, fetch: trialServer({ left: 0 }) });
  try {
    await flush(30);
    assert.strictEqual(pf.els('runBtn').disabled, true, 'unsigned legacy state must NOT enable Generate');
    assert.ok(/Trial used/.test(pf.els('licenseStatus').textContent), 'shows trial-exhausted state: ' + pf.els('licenseStatus').textContent);
    assert.strictEqual(pf.els('licensedNote').style.display, 'none', 'no licensed note');
  } finally { pf.close(); }

  // (b) Present-but-forged token: verify FAILS → license invalidated, no fallback.
  const badTok = makeLocalStorage();
  badTok.setItem('amh.license', JSON.stringify({
    valid: true, token: 'v1.a1b2c3d400000000.' + 'f'.repeat(128),
  }));
  const pb = loadPanel({ storage: badTok, fetch: trialServer({ left: 0 }) });
  try {
    await flush(30);
    assert.strictEqual(JSON.parse(pb.storage.getItem('amh.license') || 'null').valid, false, 'invalid token clears valid');
    assert.strictEqual(pb.els('runBtn').disabled, true, 'bad token must NOT enable Generate');
  } finally { pb.close(); }

  // (c) Valid server-signed token path: locally verified → Licensed.
  const good = makeLocalStorage();
  const pg = loadPanel({ storage: good });
  try {
    pg.evalVm('verifyLicenseToken = async (t, pk, m) => ({ ok: true, expiry: "00000000" });');
    pg.storage.setItem('amh.license', JSON.stringify({ valid: false, token: 'v1.' + 'b1b2b3b4' + '00000000' + '.' + '0'.repeat(128) }));
    await pg.evalVm('assessLicense()');
    pg.evalVm('updateLicenseUI()');
    assert.strictEqual(pg.els('runBtn').disabled, false, 'signed token enables Generate');
    assert.strictEqual(pg.els('footLicensed').style.display, '', 'footer says Licensed');
    assert.strictEqual(pg.els('licenseStatus').textContent, 'Licensed');
  } finally { pg.close(); }
});

await t('3.6 license: legacy state is not silently upgraded or trusted', async () => {
  // Unsigned client state cannot be migrated securely. The customer must
  // activate a key online once and receive a signed lease.
  const legacy = makeLocalStorage();
  legacy.setItem('amh.license', JSON.stringify({
    key: mkKey('00000000', '00000000', '0123456789abcdef'),
    valid: true, serverValidated: true, activated: Date.now() - 5 * 86400000,
  }));
  const migFetch = trialServer({ left: 0, more: (u) => (u.includes('/api/validate')
    ? { ok:true, json:async()=>({valid:true, token:'v1.b1b2b3b400000000.' + '0'.repeat(128)}) }
    : { ok:true, json:async()=>({ok:true}) }) });
  const p = loadPanel({ storage: legacy, fetch: migFetch, folderDialog: () => ({err:1}) });
  try {
    await flush(40);
    const stored = JSON.parse(p.storage.getItem('amh.license') || 'null');
    assert.ok(!stored.token, 'legacy state must not be upgraded without explicit activation');
    assert.strictEqual(p.els('runBtn').disabled, true, 'legacy state must not enable Generate');
    assert.strictEqual(p.els('licensedNote').style.display, 'none', 'no licensed note');
  } finally { p.close(); }
});

await t('3.7 simple buying: Buy link carries a secret, the panel activates itself, activation codes redeem', async () => {
  let licState = 'pending';
  let KEY = null;
  let KEY2 = null;
  const calls = [];
  const f = async (url, init) => {
    const u = String(url);
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ u, body });
    if (u.includes('/api/license')) return { ok: true, json: async () => (licState === 'approved' ? { status: 'approved', key: KEY } : { status: licState }) };
    if (u.includes('/api/redeem')) return { ok: true, json: async () => (body.code === 'K7QD-3MXP' ? { ok: true, key: KEY2 } : { ok: false, reason: 'not_found' }) };
    if (u.includes('/api/validate')) return { ok: true, json: async () => ({ valid: true, token: 'v1.x.' + '0'.repeat(128) }) };
    if (u.includes('/api/trial')) return { ok: true, json: async () => ({ used: 0 }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };

  // Buy → Telegram /start link with this computer + a secret → waits → activates itself.
  const p = loadPanel({ fetch: f });
  try {
    p.evalVm('verifyLicenseToken = async () => ({ ok: true, expiry: "00000000" });');
    p.evalVm('var __opened = null; cep.util.openURLInDefaultBrowser = (u) => { __opened = u; };');
    KEY = mkKey(p.mid, '00000000', '0123456789abcdef');
    await flush(5);
    p.els('buyBtn').fire('click', { preventDefault() {} });
    await flush(20);
    // 1.82: Telegram opens on this computer at once; the card guides, with the
    // prices, and keeps the QR code for paying on the phone (the same link)
    assert.ok(p.els('buyQrCard').classList.contains('show'), 'the card shows');
    const qrUrl = p.els('buyQr').dataset.url;
    assert.strictEqual(p.evalVm('__opened') + '_q', qrUrl, 'Telegram opened on this computer at once (the phone code is the same link, marked _q)');
    assert.ok(/^<svg[\s\S]*<\/svg>$/.test(String(p.els('buyQr').innerHTML).trim()), 'the QR code for the phone');
    p.evalVm('__opened = null;');
    p.els('buyQrPc').fire('click');
    assert.strictEqual(p.evalVm('__opened') + '_q', qrUrl, '"open it again" opens the same link');
    assert.ok(p.els('buyQrCard').classList.contains('show'), 'the card stays as the guide');
    const opened = p.evalVm('__opened');
    assert.match(opened, new RegExp('^https://t\\.me/AmharicCaptionsBot\\?start=m_' + p.mid + '_[A-Za-z0-9]{16}$'), 'deep link: ' + opened);
    assert.ok(opened.length - 'https://t.me/AmharicCaptionsBot?start='.length <= 64, 'fits Telegram’s 64-char /start limit');
    const nonce = opened.split('_').pop();
    assert.strictEqual(JSON.parse(p.storage.getItem('amh.pendingBuy')).nonce, nonce, 'secret kept by the panel');
    has(p.els('buyPending').textContent, 'activates itself', 'waiting note');
    // The Machine ID lives in "Details for support" (buying never needs it).
    assert.strictEqual(p.els('machineIdDisplay').textContent, p.mid, 'Machine ID still shown for support');
    assert.deepStrictEqual(calls.filter((c) => c.u.includes('/api/license')).at(-1).body, { mid: p.mid, nonce }, 'asks with its own secret');
    p.els('buyBtn').fire('click', { preventDefault() {} });
    await flush(5);
    assert.strictEqual(p.els('buyQr').dataset.url, opened + '_q', 'a second tap reuses the same secret (no orphaned order)');
    p.els('buyQrClose').fire('click');
    assert.ok(!p.els('buyQrCard').classList.contains('show'), 'Close closes it');
    licState = 'approved';
    await p.evalVm('checkPendingBuy()');
    await flush(40);
    assert.strictEqual(p.els('licenseStatus').textContent, 'Licensed', 'activated with nothing pasted');
    assert.strictEqual(p.els('footLicensed').style.display, '', 'footer says Licensed');
    assert.strictEqual(p.storage.getItem('amh.pendingBuy'), null, 'pending purchase cleared');
  } finally { p.close(); }

  // Paid from the phone: a short activation code typed into the key box.
  const q = loadPanel({ fetch: f });
  try {
    q.evalVm('verifyLicenseToken = async () => ({ ok: true, expiry: "00000000" });');
    KEY2 = mkKey(q.mid, '00000000', 'fedcba9876543210');
    await flush(5);
    q.els('licenseInput').value = 'ABCD-EFGH';
    q.els('licenseActivate').fire('click');
    await flush(20);
    assert.strictEqual(q.els('licenseStatus').textContent, 'Activation code not found — check the letters in the bot message.');
    q.els('licenseInput').value = ' k7qd 3mxp ';
    q.els('licenseActivate').fire('click');
    await flush(40);
    assert.deepStrictEqual(calls.filter((c) => c.u.includes('/api/redeem')).at(-1).body, { mid: q.mid, code: 'K7QD-3MXP' }, 'code normalised, sent with this computer');
    assert.strictEqual(q.els('licenseStatus').textContent, 'Licensed', 'code → key → activated');
  } finally { q.close(); }
});

await t('3.8 review: no speaker marks (removed in 1.10.14), even for old speaker-tagged captions', async () => {
  const p = loadPanel();
  try {
    assert.ok(!/speakersToggle/.test(fs.readFileSync(path.join(REPO, 'panel', 'index.html'), 'utf8')), 'no speaker option');
    p.evalVm('reviewTrialCharged = true; lastCues = [' +
      '{start:0,end:1,text:"a",speaker:"S1"},{start:1,end:2,text:"b",speaker:"S2"}];');
    await p.evalVm('openReview("x.srt", "t", 0, {})');
    assert.strictEqual(p.els('reviewList').children[0].children[0].children.length, 2, 'only the two time boxes');
    assert.ok(!/speaker/i.test(p.els('reviewCount').textContent), 'no speaker note');
    assert.ok(!/--speakers/.test(p.evalVm('pyFlags().join(" ")')), 'engine never asked for speakers');
    assert.strictEqual(p.evalVm('"speakers" in warmStyle()'), false, 'warm worker never asked for speakers');
  } finally { p.close(); }
});

await t('3.9 review: doubtful words from the engine are marked; fixing one clears it', async () => {
  const p = loadPanel();
  try {
    // The engine writes <srt>.doubt.json next to the SRT, keyed by cue number.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_doubt_'));
    const srt = path.join(dir, 'x.srt');
    fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:01,000\nሰላም ወንድሜ\n\n2\n00:00:01,000 --> 00:00:02,000\nደህና ነኝ\n\n');
    fs.writeFileSync(srt + '.doubt.json', JSON.stringify({ 1: ['ወንድሜ'] }));
    p.evalVm('reviewTrialCharged = true; lastCues = withDoubts(normalizeCues(parseSrt(fs.readFileSync(' +
      JSON.stringify(srt) + ', "utf8"))), ' + JSON.stringify(srt) + ');');
    await p.evalVm('openReview("x.srt", "t", 0, {})');
    const rows = p.els('reviewList').children;
    assert.ok(rows[0].classList.contains('doubt'), 'row with a doubtful word is marked');
    assert.ok(!rows[1].classList.contains('doubt'), 'clean row is not');
    const textBox = rows[0].children[1];
    const marks = () => textBox.children[1].children.filter((c) => c.tagName === 'MARK').map((c) => c.textContent);
    assert.deepStrictEqual(marks(), ['ወንድሜ'], 'the unsure word itself is marked orange, in place');
    assert.strictEqual(textBox.children[1].children.map((c) => c.textContent).join(''), 'ሰላም ወንድሜ\u200b', 'the copy behind the box is the same text');
    assert.ok(!rows[0].querySelector('.doubt-line'), 'no "check:" label line any more');
    // 1.95.57 the orange "⚠ 1 word to check" button says it; the header does not say it twice
    assert.strictEqual(p.els('reviewCount').textContent, '2 captions', 'header: no second count');
    assert.strictEqual(p.els('stepText').textContent, '⚠ 1 word to check');
    const ta = textBox.children[0];
    // Clicking inside the orange word selects the whole word (type to replace it).
    ta.selectionStart = ta.selectionEnd = 6;
    ta.fire('click', {});
    assert.deepStrictEqual([ta.selectionStart, ta.selectionEnd], [4, 8], 'the whole word is selected');
    ta.selectionStart = ta.selectionEnd = 1;
    ta.fire('click', {});
    assert.deepStrictEqual([ta.selectionStart, ta.selectionEnd], [1, 1], 'a click on a normal word just places the cursor');
    // The editor fixes the word: the mark and the count go away.
    ta.value = 'ሰላም ወንድሜ፣';
    ta.value = 'ሰላም ወንድሞቼ';
    ta.fire('input', {});
    assert.ok(!rows[0].classList.contains('doubt'), 'fixed word clears the mark');
    assert.deepStrictEqual(marks(), [], 'no orange left');
    assert.ok(p.els('reviewCount').textContent.indexOf('to check') < 0, 'count cleared');
    // No sidecar → no marks, nothing breaks.
    fs.unlinkSync(srt + '.doubt.json');
    const n = p.evalVm('withDoubts(normalizeCues(parseSrt(fs.readFileSync(' + JSON.stringify(srt) + ', "utf8"))), ' +
      JSON.stringify(srt) + ').filter((c) => c.doubt).length');
    assert.strictEqual(n, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { p.close(); }
});

await t('3.10 review: fix a word -> a line UNDER that caption (Change all / 🧠 Always fix); never learns silently; nothing at the top', async () => {
  const machineHome = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_fix_'));
  const p = loadPanel({ machineHome });
  const store = path.join(machineHome, '.amharic_captions_fixes.json');
  const open = async (cues) => {
    p.evalVm('reviewTrialCharged = true; lastCues = ' + JSON.stringify(cues) + ';');
    await p.evalVm('openReview("x.srt", "t", 0, {})');
  };
  const texts = () => JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))'));
  const row = (i) => p.els('reviewList').children[i];
  const editRow = (i, text) => {
    const ta = row(i).children[1].children[0];
    ta.value = text;
    ta.fire('input', {});
    ta.fire('change', {});
  };
  const hint = (i) => row(i).children.find((c) => c.className === 'row-hint');
  const hintBtn = (i, text) => hint(i).children.find((c) => c.tagName === 'BUTTON' && c.textContent.includes(text));
  try {
    // Nothing above the list any more: no search, no Next, no bar, no second 🧠 button.
    const html = fs.readFileSync(path.join(REPO, 'panel', 'index.html'), 'utf8');
    for (const gone of ['revNext', 'revReplace', 'replaceBar', 'rfFind', 'fixAllBar', 'revUndoFix']) {
      assert.ok(!html.includes('id="' + gone + '"'), gone + ' removed');
    }
    // Fix a word once -> the line appears under THAT caption only.
    await open([{ start: 0, end: 1, text: 'ሰላም ፈታን' }, { start: 1, end: 2, text: 'ፈታን መጣ ፈታንታ' },
      { start: 2, end: 3, text: 'ሌላ ቃል' }, { start: 3, end: 4, text: 'እሱ ፈታን ነው' }]);
    editRow(0, 'ሰላም ፈጣን');
    assert.ok(hint(0), 'the line is under the edited caption');
    assert.ok(!hint(1) && !hint(3), 'and nowhere else');
    has(hint(0).children[0].textContent, 'ፈታን → ፈጣን', 'says what changes');
    has(hintBtn(0, 'Change all').textContent, '(2)', 'Change all says how many captions');
    hintBtn(0, 'Change all').fire('click', {});
    assert.deepStrictEqual(texts(), ['ሰላም ፈጣን', 'ፈጣን መጣ ፈታንታ', 'ሌላ ቃል', 'እሱ ፈጣን ነው']);
    assert.ok(!hint(0), 'the line goes away after the tap');
    assert.ok(!fs.existsSync(store) || !JSON.parse(fs.readFileSync(store, 'utf8')).fixes['ፈታን'], 'Change all alone does not remember');
    // ✕ closes it; editing another caption also closes it.
    await open([{ start: 0, end: 1, text: 'ገላት ነው' }, { start: 1, end: 2, text: 'ገላት' }]);
    editRow(0, 'ገነት ነው');
    hintBtn(0, '✕').fire('click', {});
    assert.ok(!hint(0));
    assert.deepStrictEqual(texts(), ['ገነት ነው', 'ገላት']);
    editRow(0, 'ገነት ናት');   // not a single-word fix of the original any more
    const ta1 = row(1).children[1].children[0];
    await open([{ start: 0, end: 1, text: 'ማበታ ነው' }, { start: 1, end: 2, text: 'ሌላ' }]);
    editRow(0, 'ማታ ነው');
    assert.ok(hint(0) && !hintBtn(0, 'Change all'), 'nothing else to change: only 🧠 Always fix is offered');
    row(1).children[1].children[0].value = 'ሌላ ነገር';
    row(1).children[1].children[0].fire('input', {});
    assert.ok(!hint(0), 'typing in another caption hides the line');

    // The panel never learns silently: the same hand fix in several videos
    // (placed and exported) creates no rule — only "🧠 Always fix" does.
    assert.strictEqual(p.els('revMemory').style.display, 'none', 'no memory yet -> no 🧠 button');
    for (let round = 1; round <= 3; round++) {
      await open([{ start: 0, end: 1, text: 'ትናንት መጣ' }]);
      assert.deepStrictEqual(texts(), ['ትናንት መጣ'], 'never applied (round ' + round + ')');
      editRow(0, 'ትላንት መጣ');
    }
    assert.ok(!fs.existsSync(store) || !JSON.parse(fs.readFileSync(store, 'utf8')).fixes['ትናንት'], 'no rule learned by itself');
    assert.strictEqual(typeof p.evalVm('typeof learnFromReview'), 'string');
    assert.strictEqual(p.evalVm('typeof learnFromReview'), 'undefined', 'the silent learner is gone');
    // A rule an OLDER version learned silently (not chosen) is ignored.
    p.evalVm('saveFixStore({ v: 1, fixes: { "ትናንት": { to: "ትላንት", n: 2, strong: false, at: 1 } } })');
    await open([{ start: 0, end: 1, text: 'ትናንት ሄደ' }]);
    assert.deepStrictEqual(texts(), ['ትናንት ሄደ'], 'old silent rule not applied');
    assert.strictEqual(p.els('revMemory').style.display, 'none', 'and not shown');
  } finally { p.close(); fs.rmSync(machineHome, { recursive: true, force: true }); }
});

await t('3.11 review: split / join / delete one click; Enter & Backspace; undo; 🧠 always fix, green words, put back / forget, memory dropdown', async () => {
  const machineHome = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_act_'));
  const p = loadPanel({ machineHome });
  const store = path.join(machineHome, '.amharic_captions_fixes.json');
  const open = async (cues) => {
    p.evalVm('reviewTrialCharged = true; lastCues = ' + JSON.stringify(cues) + ';');
    await p.evalVm('openReview("x.srt", "t", 0, {})');
  };
  const texts = () => JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))'));
  const row = (i) => p.els('reviewList').children[i];
  const acts = (i) => row(i).children[2];
  const btn = (i, cls) => acts(i).children.find((b) => (b.className || '').includes(cls));
  const ta = (i) => row(i).children[1].children[0];
  const key = (i, k, pos) => { const t = ta(i); t.selectionStart = t.selectionEnd = pos; t.fire('keydown', { key: k, preventDefault() {} }); };
  try {
    await open([{ start: 0, end: 4, text: 'ሰላም ውድ ተመልካቾቼ እንኳን ደህና', doubt: ['ደህና'] },
      { start: 4, end: 6, text: 'መጣችሁ ዛሬ' }, { start: 6, end: 8, text: 'ቻው' }]);
    // Always visible, one click each: ✂ split, ⤓ join, 🗑 delete (+ ⋯ for the rest).
    for (const c of ['act-split', 'act-join', 'row-more', 'act-del']) assert.ok(btn(0, c), c + ' is on the row');
    assert.ok(btn(2, 'act-join').disabled, 'the last caption cannot join a next one');
    assert.ok(btn(2, 'act-split').disabled, 'a one-word caption cannot be split');

    // Enter splits AT THE CURSOR (snapped to the space), time shared by length.
    key(0, 'Enter', 'ሰላም ውድ ተመልካቾቼ እ'.length);
    assert.deepStrictEqual(texts(), ['ሰላም ውድ ተመልካቾቼ', 'እንኳን ደህና', 'መጣችሁ ዛሬ', 'ቻው']);
    const times = JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => [c.start, c.end]))'));
    assert.ok(times[0][1] > 0 && times[0][1] < 4 && times[1][0] === times[0][1] && times[1][1] === 4, 'time shared: ' + JSON.stringify(times));
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(reviewCues[1].doubt)')), ['ደህና'], 'the orange word moves with its half');
    has(p.els('revUndo').textContent, 'Undo split', 'undo offered');

    // Backspace at the very start joins with the caption above.
    key(1, 'Backspace', 0);
    assert.deepStrictEqual(texts(), ['ሰላም ውድ ተመልካቾቼ እንኳን ደህና', 'መጣችሁ ዛሬ', 'ቻው']);
    key(1, 'Backspace', 3);
    assert.strictEqual(texts().length, 3, 'Backspace inside the text is just typing');
    // Shift+Enter is a line break, not a split.
    ta(0).selectionStart = ta(0).selectionEnd = 3;
    ta(0).fire('keydown', { key: 'Enter', shiftKey: true, preventDefault() { throw new Error('must not block Shift+Enter'); } });
    assert.strictEqual(texts().length, 3);

    // The buttons: join (with the next), split (at the remembered cursor), delete.
    btn(0, 'act-join').fire('click', {});
    assert.deepStrictEqual(texts(), ['ሰላም ውድ ተመልካቾቼ እንኳን ደህና መጣችሁ ዛሬ', 'ቻው']);
    ta(0).selectionStart = ta(0).selectionEnd = 'ሰላም ውድ'.length;
    ta(0).fire('keyup', {});
    btn(0, 'act-split').fire('click', {});
    assert.deepStrictEqual(texts(), ['ሰላም ውድ', 'ተመልካቾቼ እንኳን ደህና መጣችሁ ዛሬ', 'ቻው'], 'split at the cursor, not the middle');
    btn(1, 'act-del').fire('click', {});
    assert.deepStrictEqual(texts(), ['ሰላም ውድ', 'ቻው']);
    has(p.els('revUndo').textContent, 'Undo delete');
    // Undo, step by step: delete, split, join.
    p.els('revUndo').fire('click', {});
    assert.deepStrictEqual(texts(), ['ሰላም ውድ', 'ተመልካቾቼ እንኳን ደህና መጣችሁ ዛሬ', 'ቻው'], 'undo delete');
    p.els('revUndo').fire('click', {});
    p.els('revUndo').fire('click', {});
    assert.deepStrictEqual(texts(), ['ሰላም ውድ ተመልካቾቼ እንኳን ደህና', 'መጣችሁ ዛሬ', 'ቻው'], 'undo split, then join');
    // ⋯ keeps the rarer edits: shift ±0.1s and add a caption below.
    const more = acts(1).children[2];
    more.children[0].fire('click');                   // open ⋯ (1.94.48: its buttons are made then)
    more.children[1].children[2].fire('click');
    assert.strictEqual(texts().length, 4, '⋯ → add a caption below');
    assert.strictEqual(texts()[2], '', 'the new caption sits right below');

    // 🧠 Always fix: changes it everywhere NOW (green) and in every new video.
    await open([{ start: 0, end: 1, text: 'ፈታን ነው' }, { start: 1, end: 2, text: 'እሱም ፈታን' }, { start: 2, end: 3, text: 'ሌላ ቃል' }]);
    ta(0).value = 'ፈጣን ነው'; ta(0).fire('input', {}); ta(0).fire('change', {});
    const hint0 = () => row(0).children.find((c) => c.className === 'row-hint');
    hint0().children.find((c) => c.tagName === 'BUTTON' && c.textContent.includes('Always fix')).fire('click', {});
    assert.deepStrictEqual(texts(), ['ፈጣን ነው', 'እሱም ፈጣን', 'ሌላ ቃል'], 'changed in this video right away');
    const greens = (i) => row(i).children[1].children[1].children.filter((c) => c.tagName === 'MARK' && c.className === 'fix').map((c) => c.textContent);
    assert.deepStrictEqual([greens(0), greens(1)], [['ፈጣን'], ['ፈጣን']], 'and shown green');
    has(hint0().children[0].textContent, 'fixed automatically from now on', 'a short ✓ in the same place');
    assert.strictEqual(JSON.parse(fs.readFileSync(store, 'utf8')).fixes['ፈታን'].strong, true, 'saved as a rule');
    has(p.els('revMemory').textContent, '(1)', 'memory count in the header');
    assert.strictEqual(p.els('revMemory').style.display, '', 'the 🧠 button appears once something is remembered');
    await new Promise((r) => setTimeout(r, 2700));
    assert.ok(!hint0(), 'the ✓ goes away by itself');
    await open([{ start: 0, end: 1, text: 'እሱ ፈታን ነው' }, { start: 1, end: 2, text: 'ፈታን' }]);
    assert.deepStrictEqual(texts(), ['እሱ ፈጣን ነው', 'ፈጣን'], 'applied to the next transcription straight away');
    assert.deepStrictEqual(greens(0), ['ፈጣን'], 'the memory fix is green');
    // Clicking a green word explains it: put back HERE keeps the memory.
    ta(0).selectionStart = ta(0).selectionEnd = 'እሱ ፈ'.length;
    ta(0).fire('click', {});
    has(hint0().children[0].textContent, 'ፈታን → ፈጣን', 'says what the memory changed');
    hint0().children.find((c) => c.tagName === 'BUTTON' && c.textContent.includes('Put back')).fire('click', {});
    assert.deepStrictEqual(texts(), ['እሱ ፈታን ነው', 'ፈጣን'], 'put back in this caption only');
    assert.ok(JSON.parse(fs.readFileSync(store, 'utf8')).fixes['ፈታን'], 'the memory is kept');
    // Forget this fix: back everywhere, rule gone.
    const ta1 = row(1).children[1].children[0];
    ta1.selectionStart = ta1.selectionEnd = 1;
    ta1.fire('click', {});
    row(1).children.find((c) => c.className === 'row-hint').children
      .find((c) => c.tagName === 'BUTTON' && c.textContent.includes('Forget this fix')).fire('click', {});
    assert.deepStrictEqual(texts(), ['እሱ ፈታን ነው', 'ፈታን'], 'original back everywhere');
    assert.ok(!JSON.parse(fs.readFileSync(store, 'utf8')).fixes['ፈታን'], 'forgotten');
    // The memory list: a dropdown that closes on a click elsewhere; ✕ forgets one.
    p.evalVm('saveFixStore({ v: 1, fixes: { "ሀለ": { to: "ሀሎ", n: 1, strong: true, at: 1 } } }); syncMemoryButton();');
    p.els('revMemory').fire('click', {});
    const panel = p.els('memoryPanel');
    assert.strictEqual(panel.style.display, '', 'opens');
    const rows = () => panel.children.find((c) => c.className === 'mem-list').children;
    has(rows()[0].children[0].textContent, 'ሀለ → ሀሎ');
    rows()[0].children[2].fire('click', {});
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(store, 'utf8')).fixes, {}, 'forgotten from the list');
    assert.ok(!p.els('revMemory').textContent.includes('('), 'count gone');
    assert.strictEqual(p.els('revMemory').style.display, 'none', 'nothing left -> the 🧠 button hides again');
    assert.strictEqual(panel.style.display, 'none', 'and its list closes');
  } finally { p.close(); fs.rmSync(machineHome, { recursive: true, force: true }); }
});

await t('3.12 review: 👤 client words — a list per client, on this computer only, never in the 🧠 memory, import/export', async () => {
  const machineHome = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_cli_'));
  const store = path.join(machineHome, '.amharic_captions_fixes.json');
  const cli = path.join(machineHome, '.amharic_captions_clients.json');
  const p = loadPanel({ machineHome });
  const open = async (cues, label, projectId) => {
    p.evalVm('reviewTrialCharged = true; lastCues = ' + JSON.stringify(cues) + ';');
    // A real run works in a fresh temporary .srt (amh_captions_<time>.srt): the
    // client link must not depend on it, or it would never match again.
    const out = path.join(os.tmpdir(), 'amh_captions_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.srt');
    await p.evalVm('openReview(' + JSON.stringify(out) + ', ' + JSON.stringify(label || 'mehari') + ', 0, ' +
      (projectId ? JSON.stringify({ projectId }) : '{}') + ')');
  };
  const texts = () => JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))'));
  const row = (i) => p.els('reviewList').children[i];
  const ta = (i) => row(i).children[1].children[0];
  const hint = (i) => row(i).children.find((c) => c.className === 'row-hint');
  const hintBtn = (i, text) => hint(i).children.find((c) => c.tagName === 'BUTTON' && c.textContent.includes(text));
  const editRow = (i, text) => { ta(i).value = text; ta(i).fire('input', {}); ta(i).fire('change', {}); };
  const greens = (i) => row(i).children[1].children[1].children.filter((c) => c.tagName === 'MARK' && c.className === 'fix').map((c) => c.textContent);
  const panel = () => p.els('clientPanel');
  const chips = () => panel().children.find((c) => c.className === 'cli-chips');
  const chip = (txt) => chips().children.find((c) => c.textContent.indexOf(txt) >= 0);
  const clientFile = () => JSON.parse(fs.readFileSync(cli, 'utf8'));
  try {
    // (a) Nobody chose a client: exactly today's behaviour, and nothing written.
    await open([{ start: 0, end: 1, text: 'ሰላም ላሊቤላ' }]);
    assert.strictEqual(p.els('revClient').textContent, '👤 Client', 'no client -> the plain 👤 button');
    assert.ok(!fs.existsSync(cli), 'no client file before a client is used');
    p.els('revClient').fire('click', {});
    assert.strictEqual(panel().style.display, '', 'the picker opens');
    has(panel().children[0].textContent, 'Client words', 'and says what it is');

    // (b) A new client lives in its own local file; this project remembers it.
    chip('New client').fire('click', {});
    const form = panel().children.find((c) => c.className === 'cli-form');
    form.children[0].value = 'ጤና ክሊኒክ';
    form.children[1].fire('click', {});                    // Save
    assert.strictEqual(p.els('revClient').textContent, '👤 ጤና ክሊኒክ', 'the header shows the client');
    assert.deepStrictEqual(Object.keys(clientFile().clients), ['ጤና ክሊኒክ']);
    assert.strictEqual(clientFile().projects['mehari'], 'ጤና ክሊኒክ', 'this project remembers its client');

    // (c) "👤 For this client" keeps the fix in the client's list ONLY — it must
    //     never reach the computer memory (another client's video would get it).
    editRow(0, 'ሰላም ላሊበላ');
    assert.ok(hint(0), 'the fix line offers the choices');
    hintBtn(0, 'For this client').fire('click', {});
    assert.deepStrictEqual(texts(), ['ሰላም ላሊበላ']);
    assert.strictEqual(clientFile().clients['ጤና ክሊኒክ'].words['ላሊቤላ'].to, 'ላሊበላ', 'kept in the client list');
    assert.ok(!fs.existsSync(store) || !Object.keys(JSON.parse(fs.readFileSync(store, 'utf8')).fixes).length,
      'and never in the computer memory');
    has(p.els('revClient').textContent, '(1)', 'the count sits in the 👤 button');

    // (d) The next run of the same clip (a NEW temporary .srt, the same clip
    //     name) brings the client's spelling back, green, and it beats the 🧠 rule.
    p.evalVm('saveFixStore({ v: 1, fixes: { "ላሊቤላ": { to: "ላልቤላ", n: 3, strong: true, at: 1 } } })');
    await open([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }]);
    assert.strictEqual(p.els('revClient').textContent, '👤 ጤና ክሊኒክ (1)', 'the same clip picks the same client by itself');
    assert.deepStrictEqual(texts(), ['ላሊበላ ደርሰናል'], 'the client spelling wins over the 🧠 rule');
    assert.deepStrictEqual(greens(0), ['ላሊበላ'], 'shown green like any remembered word');
    ta(0).selectionStart = ta(0).selectionEnd = 3;
    ta(0).fire('click', {});
    has(hint(0).children[0].textContent, 'from the client list', 'the line says where the rule lives');
    hintBtn(0, 'Put back').fire('click', {});
    assert.deepStrictEqual(texts(), ['ላሊቤላ ደርሰናል'], 'put back in this caption only');
    assert.strictEqual(clientFile().clients['ጤና ክሊኒክ'].words['ላሊቤላ'].to, 'ላሊበላ', 'the client list keeps it');

    // (e) A different clip does NOT get that client, and a run with only a
    //     generic name (no clip/sequence name) is not linked at all — the words
    //     of one client must never turn up in another client's job.
    await open([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }], 'sports');
    assert.strictEqual(p.els('revClient').textContent, '👤 Client', 'another clip starts with no client');
    assert.deepStrictEqual(texts(), ['ላልቤላ ደርሰናል'], 'only the computer memory applies');
    await open([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }], 'sequence');
    p.evalVm('setActiveClient("ጤና ክሊኒክ")');                 // the editor picks it by hand
    assert.deepStrictEqual(texts(), ['ላሊበላ ደርሰናል'],
      'the client still wins over the 🧠 rule the review already applied');
    p.evalVm('setActiveClient("")');                        // ...and off again
    assert.deepStrictEqual(texts(), ['ላልቤላ ደርሰናል'], 'the computer memory gets its word back');
    assert.strictEqual(p.els('revClient').textContent, '👤 Client', 'and the header goes back to no client');
    await open([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }], 'sequence');
    assert.strictEqual(p.els('revClient').textContent, '👤 Client',
      'an unnamed run is never linked — no leaking into the next sequence');

    // (e2) Work Area / Whole edit: the same sequence name links again.
    await open([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }], 'sequence', 'Mehari interview');
    p.evalVm('setActiveClient("ጤና ክሊኒክ")');
    assert.deepStrictEqual(texts(), ['ላሊበላ ደርሰናል'], 'picked for that sequence');
    await open([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }], 'sequence', 'Mehari interview');
    assert.strictEqual(p.els('revClient').textContent, '👤 ጤና ክሊኒክ (1)', 'the sequence brings it back');
    assert.deepStrictEqual(texts(), ['ላሊበላ ደርሰናል'], 'its words are applied');

    // (e3) A sequence the editor never named (Premiere's own "Sequence 01" shows
    //      up in every project) is not an identity either.
    await open([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }], 'sequence', 'Sequence 01');
    p.evalVm('setActiveClient("ጤና ክሊኒክ")');
    await open([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }], 'sequence', 'Sequence 01');
    assert.strictEqual(p.els('revClient').textContent, '👤 Client', 'an auto-named sequence is never remembered');
    assert.strictEqual(clientFile().projects['mehari interview'], 'ጤና ክሊኒክ',
      'while the sequence the editor did name still knows its client');

    // (f) Import a shared list (plain "wrong=right" lines), then export it back.
    const list = path.join(machineHome, 'clinic.txt');
    fs.writeFileSync(list, '# names\nሚኪያስ=ሚካኤል\nጎንደር=ጎንደር ከተማ\nnot a line\n', 'utf8');
    const p2 = loadPanel({ machineHome, openDialog: (multi, chooseDir) => (chooseDir ? { err: 0, data: [machineHome] } : { err: 0, data: [list] }) });
    try {
      const t2 = () => JSON.parse(p2.evalVm('JSON.stringify(reviewCues.map((c) => c.text))'));
      p2.evalVm('reviewTrialCharged = true; lastCues = ' + JSON.stringify([{ start: 0, end: 1, text: 'ሚኪያስ ነው' }]) + ';');
      await p2.evalVm('openReview("C:/tmp/amh_captions_2.srt", "mehari", 0, {})');
      assert.strictEqual(p2.els('revClient').textContent, '👤 ጤና ክሊኒክ (1)', 'the clip brings its client back');
      assert.deepStrictEqual(t2(), ['ሚኪያስ ነው'], 'not applied before the import');
      p2.els('revClient').fire('click', {});
      const p2panel = p2.els('clientPanel');
      const act = (txt) => p2panel.children.find((c) => c.className === 'cli-actions').children
        .find((c) => c.textContent.includes(txt));
      act('Import').fire('click', {});
      assert.deepStrictEqual(Object.keys(clientFile().clients['ጤና ክሊኒክ'].words).sort(),
        ['ላሊቤላ', 'ሚኪያስ', 'ጎንደር'].sort(), 'both words in, the broken line ignored');
      assert.deepStrictEqual(t2(), ['ሚካኤል ነው'], 'and applied straight away');
      has(p2.els('logBox').textContent, 'Imported 2 new word(s)', 'the log says how many');
      assert.strictEqual(p2.els('logBox').textContent.indexOf('ጤና ክሊኒክ'), -1, 'the customer name never reaches the log');
      act('Import').fire('click', {});
      has(p2.els('logBox').textContent, 'Imported 0 new word(s), 2 already there', 'the same file twice changes nothing');
      const before = Object.keys(clientFile().clients['ጤና ክሊኒክ'].words).length;

      // Export writes both shapes next to each other; the .json reads back.
      act('Export').fire('click', {});
      const base = p2.evalVm('safeFileName(ACTIVE_CLIENT)');
      has(fs.readFileSync(path.join(machineHome, base + '.amhglossary.txt'), 'utf8'), 'ሚኪያስ=ሚካኤል', 'the .txt is a plain list');
      const back = path.join(machineHome, base + '.amhglossary.json');
      const js = JSON.parse(fs.readFileSync(back, 'utf8'));
      assert.strictEqual(js.v, 1, 'the .json says which version it is');
      assert.strictEqual(js.words['ጎንደር'], 'ጎንደር ከተማ', 'and carries the same words');
      assert.deepStrictEqual(JSON.parse(p2.evalVm('JSON.stringify(parseGlossary(fs.readFileSync(' + JSON.stringify(back) + ', "utf8")))')),
        { 'ላሊቤላ': 'ላሊበላ', 'ሚኪያስ': 'ሚካኤል', 'ጎንደር': 'ጎንደር ከተማ' }, 'a .json list imports back');
      has(p2.els('logBox').textContent, 'Exported ' + before + ' word(s)', 'the export says how many');

      // (g) ✕ forgets one word; "Forget all" needs a second tap.
      const rows2 = () => p2panel.children.find((c) => c.className === 'mem-list').children;
      const first = rows2()[0];
      const word = first.children[0].textContent.split(' → ')[0];
      first.children[1].fire('click', {});
      assert.ok(!clientFile().clients['ጤና ክሊኒክ'].words[word], 'forgotten from the client list');
      const all = p2panel.children.find((c) => c.textContent.indexOf('Forget all') === 0);
      all.fire('click', {});
      assert.ok(Object.keys(clientFile().clients['ጤና ክሊኒክ'].words).length, 'the first tap only arms it');
      all.fire('click', {});
      assert.deepStrictEqual(clientFile().clients['ጤና ክሊኒክ'].words, {}, 'the second tap clears the list');
      assert.strictEqual(p2.els('revClient').textContent, '👤 ጤና ክሊኒክ', 'and the count goes with it');
    } finally { p2.close(); }

    // (h) The lists stay bounded (oldest goes first) — never an endless file.
    const prunedClients = JSON.parse(p.evalVm('(function(){ const st = { clients: {}, projects: {} };' +
      ' for (let i = 0; i < 33; i++) st.clients["c" + i] = { at: i, words: {} }; pruneClients(st);' +
      ' return JSON.stringify([Object.keys(st.clients).length, Object.keys(st.clients)[0]]); })()'));
    assert.deepStrictEqual(prunedClients, [30, 'c3'], '30 clients kept, the oldest ones drop out');
    const prunedWords = JSON.parse(p.evalVm('(function(){ const w = {};' +
      ' for (let i = 0; i < 2005; i++) w["w" + i] = { to: "x" + i, n: 1, strong: true, at: i }; pruneClientWords(w);' +
      ' return JSON.stringify([Object.keys(w).length, "w4" in w, "w5" in w]); })()'));
    assert.deepStrictEqual(prunedWords, [2000, false, true], '2000 words per client, the oldest drop out');
    // ...and the real path keeps them too (the machine memory's 500 cap used to
    // trim a client's list while it was being filled).
    const cap = JSON.parse(p.evalVm('(function(){ createClient("cap");' +
      ' for (let i = 0; i < 505; i++) rememberClientFix("cap", "w" + i, "x" + i);' +
      ' return JSON.stringify(clientWordCount("cap")); })()'));
    assert.strictEqual(cap, 505, 'a client list is not cut at the machine memory’s 500');

    // (i) Switching client mid-review is ONE undo step: the old client's words
    //     go back out and the new client's go in.
    const home4 = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_cli2_'));
    const p4 = loadPanel({ machineHome: home4 });
    try {
      const t4 = () => JSON.parse(p4.evalVm('JSON.stringify(reviewCues.map((c) => c.text))'));
      p4.evalVm('reviewTrialCharged = true; lastCues = ' + JSON.stringify([{ start: 0, end: 1, text: 'ሰላም ላሊቤላ' }]) + ';');
      await p4.evalVm('openReview("z.srt", "sports clip", 0, {})');
      p4.evalVm('createClient("ሀ"); rememberClientFix("ሀ", "ላሊቤላ", "ላሊበላ");' +
        ' createClient("ለ"); rememberClientFix("ለ", "ላሊቤላ", "ላሊበላ አደራሽ")');
      p4.evalVm('setActiveClient("ሀ")');
      assert.deepStrictEqual(t4(), ['ሰላም ላሊበላ'], 'client A applied');
      p4.els('revClient').fire('click', {});
      p4.els('clientPanel').children.find((c) => c.className === 'cli-chips').children
        .find((c) => c.textContent.indexOf('ለ') === 0).fire('click', {});
      assert.deepStrictEqual(t4(), ['ሰላም ላሊበላ አደራሽ'], 'A out, B in — nothing of A left behind');
      has(p4.els('revUndo').textContent, 'Undo client words', 'offered as one step');
      p4.els('revUndo').fire('click', {});
      assert.deepStrictEqual(t4(), ['ሰላም ላሊበላ'], 'one undo returns to A’s spelling');
      assert.strictEqual(p4.els('revClient').textContent, '👤 ሀ (1)',
        'and the header shows the client whose words are in the text');
      // "No client" is a real choice and is remembered for the project.
      p4.evalVm('setActiveClient("")');
      assert.deepStrictEqual(t4(), ['ሰላም ላሊቤላ'], 'changing your mind puts the original back');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home4, '.amharic_captions_clients.json'), 'utf8')).projects['sports clip'], '',
        'and the project remembers "no client"');
    } finally { p4.close(); fs.rmSync(home4, { recursive: true, force: true }); }

    // (j) Undo puts the panel's belief back with the text: after ↩ the rules
    //     that are "in" the captions are the ones the text really shows, so the
    //     next client's word still lands (a stale rule used to make it silent).
    const home5 = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_cli3_'));
    const p5 = loadPanel({ machineHome: home5 });
    try {
      const t5 = () => JSON.parse(p5.evalVm('JSON.stringify(reviewCues.map((c) => c.text))'));
      p5.evalVm('saveFixStore({ v: 1, fixes: { "ላሊቤላ": { to: "ላልቤላ", n: 3, strong: true, at: 1 } } })');
      p5.evalVm('createClient("X"); rememberClientFix("X", "ላሊቤላ", "ላሊበላ");' +
        ' createClient("Y"); rememberClientFix("Y", "ላሊቤላ", "ላሊበላ ከተማ")');
      p5.evalVm('reviewTrialCharged = true; lastCues = ' + JSON.stringify([{ start: 0, end: 1, text: 'ላሊቤላ ደርሰናል' }]) + ';');
      await p5.evalVm('openReview("C:/tmp/amh_captions_9.srt", "clinic clip", 0, {})');
      assert.deepStrictEqual(t5(), ['ላልቤላ ደርሰናል'], 'the 🧠 rule is in the text');
      p5.evalVm('setActiveClient("X")');
      assert.deepStrictEqual(t5(), ['ላሊበላ ደርሰናል'], 'X overrides it');
      p5.els('revUndo').fire('click', {});
      assert.deepStrictEqual(t5(), ['ላልቤላ ደርሰናል'], '↩ puts the 🧠 spelling back');
      assert.strictEqual(p5.els('revClient').textContent, '👤 Client', 'and no client is left in the header');
      p5.evalVm('setActiveClient("Y")');
      assert.deepStrictEqual(t5(), ['ላሊበላ ከተማ ደርሰናል'], 'the next client’s word still lands after the undo');
      assert.strictEqual(p5.els('revClient').textContent, '👤 Y (1)', 'and its header agrees with the text');
    } finally { p5.close(); fs.rmSync(home5, { recursive: true, force: true }); }
  } finally { p.close(); fs.rmSync(machineHome, { recursive: true, force: true }); }
});

await t('4. license: free minutes used up block Generate', async () => {
  const p = loadPanel({ fetch: trialServer({ left: 0 }) });
  try {
    await flush(10);
    assert.strictEqual(p.els('runBtn').disabled, true, 'Generate disabled');
    assert.ok(/Trial used/.test(p.els('licenseStatus').textContent), 'trial-used banner');
    assert.strictEqual(p.els('trialBanner').style.display, 'block');
    assert.strictEqual(p.els('freeMinBox').style.display, 'none', 'no free-minutes offer once used');
    p.evalVm('assertCanRun()');
    assert.ok(/free minutes are used up/.test(p.els('logBox').textContent), 'gate logged');
    assert.strictEqual(p.els('runBtn').disabled, true, 'still disabled');
  } finally { p.close(); }
});

await t('4b. free minutes from Telegram: offer, one-time bot link, the panel notices by itself', async () => {
  let status = 'none';
  let opened = null;
  const reqs = [];
  const f = trialServer({ left: 0, more: (u, init) => {
    if (u.includes('/api/trial/request')) {
      reqs.push(JSON.parse(init.body));
      return { ok: true, json: async () => minutesState(0, { status: 'none', seconds_total: 0, nonce: 'abcdefghijklmnop', link: 'https://t.me/AmharicCaptionsBot?start=t_abcdefghijklmnop' }) };
    }
    return null;
  } });
  const g = async (url, init) => {
    if (String(url).includes('/api/trial?v=2')) {
      return { ok: true, json: async () => (status === 'none'
        ? minutesState(0, { status: 'none', seconds_total: 0 }) : minutesState(1200)) };
    }
    return f(url, init);
  };
  const p = loadPanel({ fetch: g });
  try {
    await flush(10);
    p.evalVm('cep.util.openURLInDefaultBrowser = (u) => { globalThis.__opened = u; };');
    assert.strictEqual(p.els('freeMinBox').style.display, '', 'the free-minutes box shows');
    assert.strictEqual(p.els('freeMinTitle').textContent, 'Try 20 minutes free');
    assert.strictEqual(p.els('runBtn').disabled, false, 'Generate stays clickable and explains');
    assert.strictEqual(p.evalVm('assertCanRun()'), false, 'no free caption before Telegram');
    await flush(10);                           // 1.77: first asks for the first minutes (an old server: none)
    assert.strictEqual(reqs.length, 1);
    assert.strictEqual(reqs[0].starter, true, '1.77: asks for the first minutes on this computer');
    assert.ok(/Get your 20 free minutes in Telegram first/.test(p.els('logBox').textContent));
    p.evalVm('hideTrialGate(); updateLicenseUI();');
    p.els('freeMinBtn').fire('click');
    await flush(10);
    opened = p.evalVm('globalThis.__opened');
    assert.strictEqual(opened, 'https://t.me/AmharicCaptionsBot?start=t_abcdefghijklmnop', 'opens the one-time bot link');
    assert.strictEqual(reqs.length, 2);
    assert.strictEqual(reqs[1].mid, p.mid);
    assert.ok(/^[0-9a-f]{8}$/.test(reqs[1].hf || ''), 'with the computer fingerprint');
    assert.ok(/Waiting for Telegram/.test(p.els('freeMinWait').textContent), 'says it is waiting');
    status = 'active';                         // the person pressed START
    await p.evalVm('refreshTrialFromServer()');
    p.evalVm('updateLicenseUI()');
    assert.strictEqual(p.els('freeMinBox').style.display, 'none', 'box gone once the minutes are there');
    assert.strictEqual(p.els('licenseStatus').textContent, 'Free trial: 20:00 minutes left');
    assert.strictEqual(p.evalVm('assertCanRun()'), true, 'Generate works');
  } finally { p.evalVm('if (TRIAL_POLL) clearInterval(TRIAL_POLL); TRIAL_POLL = null;'); p.close(); }
});

await t('4d. Generate without free minutes: a clear card under Generate, one tap, the job starts by itself (1.10.16)', async () => {
  let status = 'none';
  const f = async (url, init) => {
    if (String(url).includes('/api/trial/request')) {
      return { ok: true, json: async () => minutesState(0, { status: 'none', seconds_total: 0, link: 'https://t.me/AmharicCaptionsBot?start=t_abcdefghijklmnop' }) };
    }
    if (String(url).includes('/api/trial?v=2')) {
      return { ok: true, json: async () => (status === 'none' ? minutesState(0, { status: 'none', seconds_total: 0 })
        : status === 'pending' ? minutesState(0, { status: 'pending', seconds_total: 1200 }) : minutesState(1200)) };
    }
    return { ok: true, json: async () => ({}) };
  };
  const p = loadPanel({ fetch: f });
  try {
    await flush(10);
    p.evalVm('cep.util.openURLInDefaultBrowser = (u) => { globalThis.__opened = u; }; setInterval = (fn) => { globalThis.__tick = fn; return 77; }; clearInterval = () => {};');
    p.evalVm('globalThis.__runs = 0;');
    assert.strictEqual(p.evalVm('assertCanRun(() => { globalThis.__runs++; })'), false);
    await flush(10);
    assert.strictEqual(p.els('trialGate').style.display, '', 'the card shows under Generate');
    assert.strictEqual(p.els('freeMinBox').style.display, 'none', 'no second free-minutes box at the same time');
    assert.strictEqual(p.els('trialGateTitle').textContent, '🎁 First, get your 20 free minutes');
    const steps = () => p.els('trialGateBody').children[0].children.map((li) => li.textContent);
    assert.deepStrictEqual(steps(), ['Tap the button below — our Telegram bot opens.', 'Press START in Telegram.',
      'Come back here — your captions start by themselves.'], '3 simple steps');
    assert.strictEqual(p.els('trialGateBtn').textContent, '🎁 Get 20 free minutes — 1 tap');
    p.els('trialGateBtn').fire('click');
    await flush(10);
    assert.strictEqual(p.evalVm('globalThis.__opened'), 'https://t.me/AmharicCaptionsBot?start=t_abcdefghijklmnop', 'one tap opens the bot');
    assert.ok(/Waiting for Telegram/.test(p.els('trialGateWait').textContent), 'says it is waiting');
    // Still waiting: nothing starts.
    await p.evalVm('__tick()');
    assert.strictEqual(p.evalVm('__runs'), 0);
    // The person pressed START: the job they asked for starts by itself, once.
    status = 'active';
    await p.evalVm('__tick()');
    await flush(5);
    assert.strictEqual(p.evalVm('__runs'), 1, 'the captions start by themselves');
    assert.strictEqual(p.els('trialGate').style.display, 'none', 'card gone');
    assert.ok(/Free minutes received — starting your captions/.test(p.els('logBox').textContent));
    p.evalVm('resumeAfterTrial()');
    assert.strictEqual(p.evalVm('__runs'), 1, 'never twice');
    // Amharic.
    p.evalVm('AMH_LANG = "am"; TRIAL_MIN = { status: "none", minutes: 20, seconds_left: 0, seconds_total: 0 }; showTrialGate("none", null);');
    assert.strictEqual(p.els('trialGateBtn').textContent, '🎁 20 ነጻ ደቂቃ ያግኙ — 1 ንክኪ');
    assert.strictEqual(steps()[1], 'በቴሌግራም START ይጫኑ።');
    p.evalVm('AMH_LANG = "en";');
    // ✕ closes it.
    p.els('trialGateClose').fire('click');
    assert.strictEqual(p.els('trialGate').style.display, 'none');
    // Waiting for the owner: says so, no button; offline: Try again runs it again.
    p.evalVm('TRIAL_MIN = { status: "pending", minutes: 20, seconds_left: 0, seconds_total: 1200 };');
    assert.strictEqual(p.evalVm('assertCanRun(() => { globalThis.__runs++; })'), false);
    assert.ok(/being checked/.test(p.els('trialGateTitle').textContent) && p.els('trialGateBtn').style.display === 'none');
    p.evalVm('TRIAL_MIN = null;');
    assert.strictEqual(p.evalVm('assertCanRun(() => { globalThis.__runs++; })'), false);
    assert.ok(/Cannot reach our server/.test(p.els('trialGateTitle').textContent));
    p.els('trialGateBtn').fire('click');
    await flush(5);
    assert.strictEqual(p.evalVm('__runs'), 2, 'Try again runs the job again');
    // A license hides the card.
    p.evalVm('showTrialGate("none", null); LICENSED = true; updateLicenseUI();');
    assert.strictEqual(p.els('trialGate').style.display, 'none', 'licensed: no card');
  } finally { p.close(); }
});

await t('4w. 7 full days: days not minutes, no tag, the Genna gift, one card after the first captions', async () => {
  const week = (x) => JSON.stringify(Object.assign({ mode: 'minutes', status: 'active', plan: 'week', week_days: 7, minutes: 600, seconds_total: 36000, seconds_left: 35000,
    expires: '2027-01-08', ends: new Date(Date.now() + 5.5 * 86400e3).toISOString(), running: true, days_left: 6, linked: false, videos: 1 }, x || {}));
  const posts = [];
  let giftAnswer = null;
  const p = loadPanel({ fetch: async (url, init) => {
    if (String(url).includes('/api/trial/gift')) { posts.push(JSON.parse(init.body)); return { ok: true, json: async () => JSON.parse(giftAnswer) }; }
    return { ok: true, json: async () => ({}) };
  } });
  const say = (id) => p.els(id).textContent;
  const noMinutes = () => { for (const id of ['licenseStatus', 'freeMinTitle', 'freeMinNote', 'freeMinBtn', 'trialGateTitle', 'trialGateBtn', 'tcMoreText', 'tcLeftText', 'tcLastTitle']) assert.ok(!/minute|ደቂቃ/.test(say(id)) || p.els(id).parentNode === null, id + ': ' + say(id)); };
  try {
    await flush(5);
    // a new computer: press Make captions, nothing else
    p.evalVm(`LICENSED = false; setTrialState(${week({ status: 'none', seconds_left: 0, seconds_total: 0, running: false, days_left: 0, ends: undefined })}); updateLicenseUI();`);
    assert.strictEqual(p.els('freeMinBox').style.display, '');
    assert.strictEqual(say('freeMinTitle'), '7 days free, everything open');
    assert.strictEqual(say('freeMinNote'), 'Choose your full video and press Generate Captions. No payment.');
    assert.ok(p.els('freeMinBox').classList.contains('fm-first'), 'no Telegram button first');
    assert.strictEqual(p.evalVm('needsTag()'), true);
    // running
    p.evalVm(`setTrialState(${week()}); updateLicenseUI();`);
    assert.strictEqual(say('licenseStatus'), '🎁 6 days left, everything open.');
    assert.strictEqual(p.els('freeMinBox').style.display, 'none');
    assert.strictEqual(p.evalVm('needsTag()'), false, 'the full program: no tag');
    p.evalVm('globalThis.__keep = TRIAL_MIN; TRIAL_MIN = null;');
    assert.strictEqual(p.evalVm('needsTag()'), false, 'offline inside the week: no tag');
    p.evalVm('TRIAL_MIN = __keep;');
    p.evalVm(`setTrialState(${week({ days_left: 1 })}); updateLicenseUI();`);
    assert.strictEqual(say('licenseStatus'), '🎁 Last day of your free days. Everything is open.');
    // the card: once, says what is next, connects Telegram
    p.evalVm(`setTrialState(${week()}); TRIAL_CARD_DUE = { remaining: 35000, cut: null, seconds: 40 }; showTrialCardIfDue();`);
    assert.ok(p.els('trialCard').classList.contains('show') && p.els('trialCard').classList.contains('tc-more'));
    assert.strictEqual(say('tcMoreText'), 'Looks good? Now do your full video. 6 days left, everything open. Connect Telegram and we help you if you get stuck.');
    assert.strictEqual(say('tcMore'), 'Connect Telegram — 1 tap');
    p.evalVm('hideTrialCard(); TRIAL_CARD_DUE = { remaining: 35000, cut: null, seconds: 40 }; showTrialCardIfDue();');
    assert.ok(!p.els('trialCard').classList.contains('show'), 'never again');
    // ended
    p.evalVm(`setTrialState(${week({ status: 'expired', seconds_left: 0, days_left: 0, videos: 6 })}); updateLicenseUI();`);
    assert.strictEqual(p.evalVm('needsTag()'), true, 'the tag is back');
    p.evalVm('TRIAL_MIN = null;'); assert.strictEqual(p.evalVm('needsTag()'), true, 'also offline'); p.evalVm(`setTrialState(${week({ status: 'expired', seconds_left: 0, videos: 6 })});`);
    assert.strictEqual(p.evalVm('assertCanRun()'), false);
    assert.strictEqual(say('tcLastTitle'), 'You captioned 6 videos in your free days');
    p.evalVm('hideTrialCard();');
    // the limit
    p.evalVm(`setTrialState(${week({ seconds_left: 0 })}); updateLicenseUI(); assertCanRun();`);
    assert.strictEqual(say('tcLastTitle'), 'You captioned 10 hours of video');
    p.evalVm('hideTrialCard();');
    // the Genna gift for someone whose minutes ended: offered instead of Buy, opened here, the job starts
    p.evalVm('setTrialState({ mode: "minutes", status: "expired", minutes: 30, seconds_total: 1800, seconds_left: 0, gift: { days: 7 } }); updateLicenseUI(); globalThis.__runs = 0;');
    assert.strictEqual(p.els('trialBanner').style.display, 'none', 'no Buy wall');
    assert.strictEqual(p.els('runBtn').disabled, false, 'Make captions can be pressed');
    assert.strictEqual(say('freeMinTitle'), 'Merry Genna! 7 days free, everything open');
    assert.strictEqual(say('freeMinBtn'), '🎁 Open my gift');
    assert.strictEqual(p.evalVm('assertCanRun(() => { globalThis.__runs++; })'), false);
    assert.strictEqual(say('trialGateTitle'), '🎄 Merry Genna! 7 days free, everything open');
    noMinutes();
    giftAnswer = week({ opened: true, running: false, days_left: 7 });
    p.els('trialGateBtn').fire('click');
    await flush(10);
    assert.ok(posts.length === 1 && posts[0].mid, 'asked the server once');
    assert.strictEqual(p.evalVm('__runs'), 1, 'the captions start by themselves');
    assert.strictEqual(p.els('trialGate').style.display, 'none');
    // Amharic: every new text is translated
    p.evalVm('AMH_LANG = "am";');
    for (const s of ['7 days free, everything open', '🎄 Merry Genna! 7 days free, everything open', '3 days left, everything open.', '🎁 3 days left, everything open.', 'Last day of your free days. Everything is open.',
      '7 days free, everything open. They start with your first captions.', '🎁 Your gift is open: 7 days free, everything open. They start with your first captions.', '🎁 Open my gift', '🎁 Start my free days — 1 tap',
      'Connect Telegram — 1 tap', 'Looks good? Now do your full video.', 'You captioned 6 videos in your free days', '✓ Telegram is connected. 6 days left, everything open.',
      'You have a gift: 7 days free. Press 🎁 Open my gift.', 'You captioned 10 hours of video, the limit of the free days. Buy a license to keep going.']) {
      assert.ok(/[ሀ-፿]/.test(p.evalVm('L(' + JSON.stringify(s) + ')')), 'Amharic: ' + s);
    }
    p.evalVm('AMH_LANG = "en";');
    // the switch is off: minutes and Telegram as before
    p.evalVm('setTrialState({ mode: "minutes", status: "none", minutes: 30, seconds_total: 0, seconds_left: 0 }); updateLicenseUI();');
    assert.strictEqual(say('freeMinTitle'), 'Try 30 minutes free'); assert.strictEqual(say('freeMinBtn'), 'Get them in Telegram');
    assert.ok(!p.els('freeMinBox').classList.contains('fm-gift'));
  } finally { p.close(); }
});

await t('4f. 1.77 the first video without Telegram: first minutes here, the job starts, the bot for the rest', async () => {
  let st = 'none';
  const reqs = [];
  const f = async (url, init) => {
    if (String(url).includes('/api/trial/request')) {
      const b = JSON.parse(init.body);
      reqs.push(b);
      if (st === 'none' && b.starter) st = 'starter';
      return { ok: true, json: async () => (st === 'starter' || st === 'used'
        ? minutesState(st === 'used' ? 0 : 300, { seconds_total: 300, starter: true, started: reqs.length === 1, link: 'https://t.me/AmharicCaptionsBot?start=t_abcdefghijklmnop' })
        : minutesState(0, { status: 'none', seconds_total: 0 })) };
    }
    if (String(url).includes('/api/trial?v=2')) {
      return { ok: true, json: async () => (st === 'linked' ? minutesState(900, { seconds_total: 1200 })
        : st === 'used' ? minutesState(0, { seconds_total: 300, starter: true })
          : st === 'starter' ? minutesState(300, { seconds_total: 300, starter: true }) : minutesState(0, { status: 'none', seconds_total: 0 })) };
    }
    return { ok: true, json: async () => ({}) };
  };
  const p = loadPanel({ fetch: f });
  try {
    await flush(10);
    p.evalVm('cep.util.openURLInDefaultBrowser = (u) => { globalThis.__opened = u; }; setInterval = (fn) => { globalThis.__tick = fn; return 78; }; clearInterval = () => {}; globalThis.__runs = 0;');
    // Make captions on a new computer: no Telegram card, the job starts
    assert.strictEqual(p.evalVm('assertCanRun(() => { globalThis.__runs++; })'), false);
    await flush(10);
    assert.strictEqual(p.evalVm('__runs'), 1, 'the captions start at once');
    assert.strictEqual(p.els('trialGate').style.display, 'none', 'no Telegram card');
    assert.strictEqual(p.evalVm('globalThis.__opened'), undefined, 'Telegram not opened');
    assert.ok(/5:00 free minutes on this computer — your captions start now/.test(p.els('logBox').textContent));
    assert.strictEqual(reqs[0].starter, true);
    assert.ok(/^[0-9a-f]{8}$/.test(reqs[0].hf || ''), 'with the computer fingerprint');
    assert.strictEqual(p.evalVm('assertCanRun()'), true, 'minutes left: Generate works');
    // the box under Generate offers the rest
    assert.strictEqual(p.els('freeMinBox').style.display, '');
    assert.strictEqual(p.els('freeMinTitle').textContent, 'Get 15 more free minutes');
    // used up: no "buy" wall — the card offers 15 more free minutes
    st = 'used';
    await p.evalVm('refreshTrialFromServer()');
    p.evalVm('updateLicenseUI()');
    assert.strictEqual(p.els('runBtn').disabled, false, 'Generate stays clickable');
    assert.strictEqual(p.els('trialBanner').style.display, 'none', 'no "trial used up" banner');
    assert.strictEqual(p.evalVm('assertCanRun(() => { globalThis.__runs++; })'), false);
    assert.strictEqual(p.els('trialGateTitle').textContent, '🎁 Get 15 more free minutes');
    assert.strictEqual(p.els('trialGateBtn').textContent, '🎁 Get 15 more free minutes — 1 tap');
    p.els('trialGateBtn').fire('click');
    await flush(10);
    assert.strictEqual(p.evalVm('globalThis.__opened'), 'https://t.me/AmharicCaptionsBot?start=t_abcdefghijklmnop', 'the bot for the rest');
    // still computer-only: keeps waiting; START pressed: the job starts by itself
    await p.evalVm('__tick()');
    assert.strictEqual(p.evalVm('__runs'), 1);
    st = 'linked';
    await p.evalVm('__tick()');
    await flush(5);
    assert.strictEqual(p.evalVm('__runs'), 2, 'continues by itself after START');
    assert.strictEqual(p.els('freeMinBox').style.display, 'none');
    // the card after a free caption: "15 more free minutes" instead of Buy
    p.evalVm('LICENSED = false; setTrialState({ mode: "minutes", status: "active", minutes: 20, seconds_total: 300, seconds_left: 0, starter: true }); TRIAL_CARD_DUE = { remaining: 0, cut: 120 }; showTrialCardIfDue();');
    assert.ok(p.els('trialCard').classList.contains('tc-more') && !p.els('trialCard').classList.contains('tc-cut'), 'more, not "needs a license"');
    assert.strictEqual(p.els('tcMore').textContent, '🎁 Get 15 more free minutes — 1 tap');
    assert.ok(/covered the first 2:00 of this video/.test(p.els('tcMoreText').textContent));
    // Amharic
    p.evalVm('AMH_LANG = "am"; renderFreeMinBox(); showTrialGate("more", null);');
    assert.strictEqual(p.els('trialGateBtn').textContent, '🎁 15 ተጨማሪ ነጻ ደቂቃ ያግኙ — 1 ንክኪ');
    assert.strictEqual(p.els('trialGateBody').children[0].children[0].textContent, 'በዚህ ኮምፒውተር ላይ የመጀመሪያዎቹ ነጻ ደቂቃዎች ተጠቅመዋል።');
    p.evalVm('AMH_LANG = "en";');
  } finally { p.close(); }
});

await t('4g. 1.77.1 a new computer: the box says "press Generate Captions", not "Telegram first"', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    p.evalVm('LICENSED = false; setTrialState({ mode: "minutes", status: "none", minutes: 30, seconds_total: 0, seconds_left: 0, starter_minutes: 5 }); updateLicenseUI();');
    assert.strictEqual(p.els('freeMinBox').style.display, '');
    assert.ok(p.els('freeMinBox').classList.contains('fm-first'), 'Telegram button hidden');
    assert.strictEqual(p.els('freeMinTitle').textContent, 'Free: press Generate Captions — the first 5 minutes start right here');
    assert.strictEqual(p.els('freeMinNote').textContent, 'Then 25 more free minutes in Telegram — one tap.');
    p.evalVm('AMH_LANG = "am"; renderFreeMinBox();');
    assert.strictEqual(p.els('freeMinTitle').textContent, 'ነጻ፦ «ካፕሽን ፍጠር»ን ይጫኑ — የመጀመሪያዎቹ 5 ደቂቃዎች እዚሁ ይጀምራሉ');
    p.evalVm('AMH_LANG = "en";');
    // an old server (no starter_minutes): as before
    p.evalVm('setTrialState({ mode: "minutes", status: "none", minutes: 30, seconds_total: 0, seconds_left: 0 }); updateLicenseUI();');
    assert.ok(!p.els('freeMinBox').classList.contains('fm-first'));
    assert.strictEqual(p.els('freeMinTitle').textContent, 'Try 30 minutes free');
  } finally { p.close(); }
});

await t('4h. 1.77.2 the worker exited while the free minutes were checked: a transport error (fallback), not "stdin of null"', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const msg = await p.evalVm('warmChild = null; warmSend({ wav: "x.wav" }).then(() => "resolved", (e) => e.message)');
    assert.strictEqual(msg, 'worker exited');
    assert.strictEqual(p.evalVm('WARM_TRANSPORT_ERRS.has("worker exited")'), true, 'the caller falls back to the one-shot engine');
    assert.strictEqual(p.evalVm('warmPending.size'), 0, 'nothing left pending');
  } finally { p.close(); }
});

await t('4j. 1.80 one-tap update: only a package signed by our server is installed; failures change nothing', async () => {
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pem = kp.publicKey.export({ type: 'spki', format: 'pem' });
  const sign = (msg) => crypto.sign('sha256', Buffer.from(msg), { key: kp.privateKey, dsaEncoding: 'ieee-p1363' }).toString('hex');
  const SHA = 'ab'.repeat(32);
  const URL = 'https://github.com/kaleb21-19/amharic_caption/releases/download/v1.99.5/amharic-captions-update-win-x64.zip';
  const latest = (sig, sha = SHA) => JSON.stringify({ version: '1.99.5', url: 'https://amharic-caption-pro.vercel.app/install/',
    update: { 'win-x64': { url: URL, sha256: sha, size: 2097152, sig } } });
  const p = loadPanel({});
  const settle = async () => { for (let i = 0; i < 400; i++) { await flush(2); if (p.evalVm('!UPDATE_RUN || UPDATE_RUN.state !== "running"')) return; } };
  try {
    await flush(5);
    // a developer's or test runtime (not <program>/runtime) never updates itself
    p.evalVm('localStorage.setItem(UPDATE_LATEST_KEY, ' + JSON.stringify(latest('00')) + ');');
    assert.strictEqual(p.evalVm('updateOffered(readJson(UPDATE_LATEST_KEY))'), false);
    p.evalVm('globalThis.__calls = []; globalThis.__apply = { ok: true, changed: 3, version: "1.99.5" };');
    p.evalVm('UPDATE_PUBKEY_PEM = ' + JSON.stringify(pem) + '; updateOffered = () => true;' +
      'runUpdater = async (args, onLine) => { __calls.push(args); if (args[0] === "target") { onLine("win-x64"); return { ok: false }; }' +
      ' onLine("[up] 1048576 2097152"); globalThis.__mid = document.getElementById("updateText").textContent; return __apply; };');
    p.evalVm('localStorage.setItem(UPDATE_LATEST_KEY, ' + JSON.stringify(latest(sign('update|1.99.5|win-x64|' + SHA + '|2097152'))) + '); renderUpdateBanner();');
    assert.strictEqual(p.els('updateNow').style.display, '', 'Update now shows');
    assert.strictEqual(p.els('updateNow').textContent, '🔄 Update now');
    assert.strictEqual(p.els('updateGo').style.display, 'none', 'no website button while one tap works');
    p.els('updateNow').fire('click');
    await settle();
    const calls = JSON.parse(p.evalVm('JSON.stringify(__calls)'));
    assert.deepStrictEqual(calls[0], ['target']);
    assert.deepStrictEqual(calls[1].slice(0, 7), ['apply', '--url', URL, '--sha256', SHA, '--size', '2097152']);
    // 1.80.1: with a fast (Cloudflare) address it goes first, GitHub second; a foreign one is ignored
    const FAST = 'https://amharic-captions-bot.amhcaps.workers.dev/dl/v1.99.5/amharic-captions-update-win-x64.zip';
    const withFast = (fast) => { const o = JSON.parse(latest(sign('update|1.99.5|win-x64|' + SHA + '|2097152'))); o.update['win-x64'].fast_url = fast; return JSON.stringify(o); };
    p.evalVm('localStorage.setItem(UPDATE_LATEST_KEY, ' + JSON.stringify(withFast(FAST)) + ');');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(updatePackageFor(readJson(UPDATE_LATEST_KEY), "win-x64").fast)')), FAST);
    p.evalVm('localStorage.setItem(UPDATE_LATEST_KEY, ' + JSON.stringify(withFast('https://evil.example/x.zip')) + ');');
    assert.strictEqual(p.evalVm('updatePackageFor(readJson(UPDATE_LATEST_KEY), "win-x64").fast'), '', 'only our own bot');
    p.evalVm('UPDATE_RUN = null; __calls.length = 0; localStorage.setItem(UPDATE_LATEST_KEY, ' + JSON.stringify(withFast(FAST)) + ');');
    p.els('updateNow').fire('click');
    await settle();
    const c2 = JSON.parse(p.evalVm('JSON.stringify(__calls)'));
    assert.deepStrictEqual(c2[1].slice(0, 5), ['apply', '--url', FAST, '--url', URL], 'Cloudflare first, GitHub second');
    p.evalVm('UPDATE_RUN = null; __calls.length = 0;');
    assert.strictEqual(calls[1][calls[1].length - 1], '1.99.5');
    assert.strictEqual(p.evalVm('__mid'), 'Downloading the update… 1.0 / 2.0 MB', 'progress');
    // 1.95.144 Premiere stays open: one press opens the new version, never over unfinished work
    assert.strictEqual(p.els('updateText').textContent, '✓ Updated to 1.99.5.');
    assert.strictEqual(p.els('updateNow').style.display, '');
    assert.strictEqual(p.els('updateNow').textContent, 'Open the new version');
    p.evalVm('globalThis.__re = 0; globalThis.location = { reload() { __re++; } }; reviewOpen = true;');
    p.els('updateNow').fire('click'); await flush(2);
    assert.strictEqual(p.evalVm('__re'), 0, 'captions are open: not now');
    p.evalVm('reviewOpen = false; INSP.typed = "x";'); p.els('updateNow').fire('click'); await flush(2);
    assert.strictEqual(p.evalVm('__re'), 0, 'a word not kept yet: not now');
    p.evalVm('INSP.typed = null; __calls.length = 0;'); p.els('updateNow').fire('click'); await flush(2);
    assert.strictEqual(p.evalVm('__re + "," + __calls.length'), '1,0', 'opened, not downloaded again');

    // a signature for another file (a swapped or tampered package): never installed
    p.evalVm('UPDATE_RUN = null; __calls.length = 0;');
    p.evalVm('localStorage.setItem(UPDATE_LATEST_KEY, ' + JSON.stringify(latest(sign('update|1.99.5|win-x64|' + 'cd'.repeat(32) + '|2097152'))) + '); renderUpdateBanner();');
    p.els('updateNow').fire('click');
    await settle();
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(__calls.map((a) => a[0]))')), ['target'], 'nothing applied');
    assert.strictEqual(p.els('updateText').textContent, 'Version 1.99.5 needs the full download.');
    assert.strictEqual(p.els('updateGo').style.display, '', 'the website button instead');

    // a package for another Python: the full download
    p.evalVm('UPDATE_RUN = null; __apply = { ok: false, error: "runtime" };');
    p.evalVm('localStorage.setItem(UPDATE_LATEST_KEY, ' + JSON.stringify(latest(sign('update|1.99.5|win-x64|' + SHA + '|2097152'))) + '); renderUpdateBanner();');
    p.els('updateNow').fire('click');
    await settle();
    assert.strictEqual(p.els('updateText').textContent, 'Version 1.99.5 needs the full download.');
    // a dropped connection: nothing changed, try again
    p.evalVm('UPDATE_RUN = null; __apply = { ok: false, error: "download failed: timeout" };');
    p.els('updateNow').fire('click');
    await settle();
    assert.ok(/nothing was changed/.test(p.els('updateText').textContent));
    assert.strictEqual(p.els('updateNow').textContent, '↻ Try again');
    // Amharic
    p.evalVm('AMH_LANG = "am"; UPDATE_RUN = null; renderUpdateBanner();');
    assert.strictEqual(p.els('updateNow').textContent, '🔄 አሁን አሻሽል');
    p.evalVm('AMH_LANG = "en";');
  } finally { p.close(); }
});

await t('4l. 1.90.2 the ID survives a home folder that cannot keep its file (141 new IDs in a week on one computer); a warning when nothing can be kept', async () => {
  // the home-folder file cannot be written (a folder stands in its place): the second copy keeps the ID
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_dom_blocked_'));
  fs.mkdirSync(path.join(home, '.amharic_captions_machine.json'));
  let first = null;
  let p = loadPanel({ machineHome: home });
  try {
    await flush(5);
    first = p.evalVm('MACHINE_ID');
    assert.strictEqual(p.evalVm('MACHINE_ID_UNSAVED'), false, 'kept in the second copy');
    const alt = JSON.parse(fs.readFileSync(path.join(home, '.amharic_captions_machine.alt.json'), 'utf8'));
    assert.strictEqual(alt.id, first);
    assert.strictEqual(p.els('machineUnsaved').style.display, 'none');
  } finally { p.close(); }
  // the next start (a fresh store, as the Studio's can be): the same ID
  p = loadPanel({ machineHome: home });
  try {
    await flush(5);
    assert.strictEqual(p.evalVm('MACHINE_ID'), first, 'the same computer at the next start');
  } finally { p.close(); }
  // nothing can be kept: the program says so (a license would not stay)
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_dom_blocked2_'));
  fs.mkdirSync(path.join(home2, '.amharic_captions_machine.json'));
  fs.mkdirSync(path.join(home2, '.amharic_captions_machine.alt.json'));
  p = loadPanel({ machineHome: home2 });
  try {
    await flush(5);
    assert.strictEqual(p.evalVm('MACHINE_ID_UNSAVED'), true);
    p.evalVm('updateLicenseUI()');
    assert.strictEqual(p.els('machineUnsaved').style.display, '', 'the warning shows');
  } finally { p.close(); }
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(home2, { recursive: true, force: true });
});

await t('4n3s. 1.94.2 the Studio List: ✂ on a caption cuts the Studio timeline at once (its editor, with Undo)', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    p.evalVm(`globalThis.__cuts = []; IS_APP_MODE = () => true; window.__amhEditor = { cutRanges: (r) => { __cuts.push(r); } };
      reviewCues = [{ text: 'ሀ ለ', start: 0, end: 1 }, { text: 'መጥፎ ቴክ', start: 1, end: 2.5 }, { text: 'ሰ ቀ በ', start: 2.5, end: 4, wt: [[2.5, 3], [3, 3.5], [3.5, 4]] }];
      schedulePreview = () => {}; renderReview();`);
    assert.strictEqual(p.evalVm('instantCutOn()'), true, 'the Studio cuts at once');
    p.evalVm('cutCaptionsNow(1, false)');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(__cuts)')), [[{ start: 1, end: 2.5 }]], 'the caption’s time, to the Studio editor');
    assert.match(p.els('textCutNote').textContent, /Cut from the timeline|ከታይምላይኑ ተቆርጧል/);
    p.evalVm('cutWordsNow(2, 2, 3)');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(__cuts[1])')), [{ start: 3, end: 3.5 }], 'selected words only (exact times)');
  } finally { p.close(); }
});

await t('4n3c. 1.94.2 ■ Stop for the Studio Make captions: the engine stops (like Cancel); nothing when nothing runs', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    p.evalVm('globalThis.__k = 0; activeChild = { kill: () => { __k++; } }; runInProgress = false;');
    assert.strictEqual(p.evalVm('window.__amhCancelCaptions()'), false, 'nothing running: nothing to stop');
    p.evalVm('runInProgress = true; cancelRequested = false;');
    assert.strictEqual(p.evalVm('window.__amhCancelCaptions()'), true);
    assert.strictEqual(p.evalVm('cancelRequested'), true, 'free minutes are given back on a cancelled run');
    assert.strictEqual(p.evalVm('__k'), 1, 'the engine is stopped');
    p.evalVm('runInProgress = false; activeChild = null;');
  } finally { p.close(); }
});

await t('4n3b. 1.94.3 Buy: the phone code carries _q; "open again" and closing are counted', async () => {
  const sent = [];
  const p = loadPanel({ fetch: async (url, o) => { if (/\/api\/event/.test(url)) { sent.push(JSON.parse(o.body).e); } return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}' }; } });
  try {
    await flush(5);
    p.evalVm('LICENSED = false; globalThis.__opened = []; openUrl = (u) => __opened.push(u); try { localStorage.clear(); } catch (e) {}');
    p.els('buyBtn').fire('click', { preventDefault() {} });
    await flush(5);
    const opened = JSON.parse(p.evalVm('JSON.stringify(__opened)'));
    assert.ok(opened[0] && !/_q$/.test(opened[0]), 'this computer: the plain link');
    assert.match(p.els('buyQr').dataset.url, /_q$/, 'the phone code: marked _q');
    p.els('buyQrPc').fire('click', { preventDefault() {} });
    p.els('buyQrClose').fire('click', { preventDefault() {} });
    await flush(5);
    assert.ok(sent.includes('buy_click') && sent.includes('buy_again') && sent.includes('buy_close'), JSON.stringify(sent));
  } finally { p.close(); }
});

await t('4n3z. 1.94.3 opened from inside the downloaded zip: said at once, no job starts', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const z = "C:/Users/a/AppData/Local/Temp/Temp1_amharic-captions-win-x64.zip/com.amharic.captions/runtime";
    assert.strictEqual(p.evalVm('runningFromZip(' + JSON.stringify([z]) + ')'), true, 'the Temp1_….zip path');
    assert.strictEqual(p.evalVm('runningFromZip(["C:/Users/a/AppData/Roaming/Adobe/CEP/extensions/com.amharic.captions"])'), false, 'an installed program');
    assert.strictEqual(p.evalVm('runningFromZip()'), false, 'the test install is not in a zip');
    assert.strictEqual(p.els('zipWarn').style.display, 'none', 'no warning when installed');
    p.evalVm('runningFromZip = () => true; showZipWarning();');
    assert.notStrictEqual(p.els('zipWarn').style.display, 'none', 'the warning shows');
    let err = '';
    try { await p.evalVm('transcribe("C:/v/a.mp4", "C:/v/a.srt")'); } catch (e) { err = String(e && e.message); }
    assert.match(err, /inside the zip|zip ፋይሉ ውስጥ/, 'no engine error: the plain instruction');
  } finally { p.close(); }
});

await t('4n3f. 1.94.3 the Studio job WAITS for a new computer’s first minutes (it used to fail at once with "No free minutes left")', async () => {
  let answer = { mode: 'minutes', status: 'active', seconds_left: 300, seconds_total: 300, minutes: 30, starter: true, started: true };
  const asked = [];
  const p = loadPanel({ fetch: async (url, o) => {
    if (/\/api\/trial\/request/.test(url)) { asked.push(JSON.parse(o.body)); return { ok: true, status: 200, json: async () => answer, text: async () => JSON.stringify(answer) }; }
    return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}' };
  } });
  try {
    await flush(5);
    p.evalVm(`LICENSED = false; STARTER_ASKED = false; TRIAL_MIN = { status: 'none', minutes: 30, seconds_left: 0, seconds_total: 0 };`);
    assert.strictEqual(await p.evalVm('starterBeforeJob()'), true, 'the minutes came, and the job can go on');
    assert.ok(asked.length === 1 && asked[0].starter === true, 'asked once, for the first minutes');
    assert.strictEqual(p.evalVm('trialRemaining()'), 300);
    // the server says no (this computer had them before): not "buy", but the way to get free minutes
    answer = { mode: 'minutes', status: 'none', minutes: 30, seconds_left: 0, seconds_total: 0 };
    p.evalVm(`STARTER_ASKED = false; TRIAL_MIN = { status: 'none', minutes: 30, seconds_left: 0, seconds_total: 0 };
      refreshTrialFromServer = async () => {};`);
    assert.strictEqual(await p.evalVm('starterBeforeJob()'), false);
    assert.strictEqual(await p.evalVm('starterBeforeJob()'), false, 'asked only once per run');
    assert.strictEqual(asked.length, 2);
  } finally { p.close(); }
});

await t('4n3g. 1.94.4 the Studio job is counted: cap_new when captions come, the error type when it fails', async () => {
  const p = loadPanel();
  try {
    await flush(5);
    if (!p.evalVm('!!(RUNTIME && PYTHON && FFMPEG && fs.existsSync(PYTHON) && fs.existsSync(FFMPEG))')) { console.log('        (skipped: no engine files here)'); return; }
    p.evalVm(`globalThis.__tr = []; track = (e) => __tr.push(e); LICENSED = true; MODEL_MISSING = false;
      refreshTrialFromServer = async () => {}; starterBeforeJob = async () => true;
      transcribe = async () => ({ cues: [{ text: 'ሀ', start: 0, end: 1 }] });`);
    const cues = await p.evalVm(`transcribeExtra('C:/v/a.mp4')`);
    assert.strictEqual(cues.length, 1);
    assert.strictEqual(p.evalVm('JSON.stringify(__tr)'), '["run_click","cap_new"]');
    p.evalVm(`__tr.length = 0; transcribe = async () => { throw new Error('No result from After Effects (x)'); };`);
    await assert.rejects(p.evalVm(`transcribeExtra('C:/v/a.mp4')`));
    assert.strictEqual(p.evalVm('JSON.stringify(__tr)'), '["run_click","err_host_empty"]');
  } finally { p.close(); }
});

await t('4n3h. 1.94.4 the chosen style has its own ⚙: Customize opens without going up', async () => {
  const p = loadPanel();
  try {
    await flush(5);
    p.evalVm('STYLE_OK = true; STYLE = "neon"; STYLE_CUSTOM_OPEN = false; renderStyleStrip();');
    const chips = p.els('styleChips').children;
    const neon = chips.find((c) => c.dataset.style === 'neon');
    const gear = neon.children.find((c) => c.className === 'style-gear');
    assert.ok(gear, 'the style has its ⚙');
    assert.ok(!chips.find((c) => c.dataset.style === 'plain').children.find((c) => c.className === 'style-gear'), 'Plain has nothing to customize');
    gear.fire('click');
    assert.strictEqual(p.evalVm('STYLE_CUSTOM_OPEN'), true, 'Customize is open');
    assert.strictEqual(p.evalVm('STYLE'), 'neon');
  } finally { p.close(); }
  const q = loadPanel({ realPanel: true });
  try {
    await flush(5);
    q.evalVm('STYLE_OK = true; STYLE = "neon"; renderStyleStrip();');
    assert.ok(!q.els('styleChips').children.some((c) => (c.children || []).some((x) => x.className === 'style-gear')), 'not in Premiere / After Effects');
  } finally { q.close(); }
});

await t('4n3i. 1.94.5 a new Studio editor starts with a real style (Bold) and 3 words; a Plain they never chose does not count', async () => {
  const p = loadPanel();
  try {
    await flush(5);
    const look = (settings, app) => p.evalVm(`IS_APP_MODE = () => ${app}; localStorage.setItem('amh.settings', ${JSON.stringify(JSON.stringify(settings))}); applySettings(); JSON.stringify([STYLE, CAP, GROUP_SIZE])`);
    // 1.95.78: the Pro Bold (probold) is the first look
    assert.strictEqual(look({}, true), '["probold","grouped",3]', 'new in the Studio: Bold, 3 words (an exported video has captions)');
    assert.strictEqual(look({ style: 'plain' }, true), '["probold","grouped",3]', 'Plain saved by an older Studio, never chosen');
    assert.strictEqual(look({ style: 'plain', plainChosen: true, cap: 'words' }, true), '["plain","words",3]', 'Plain the editor chose stays');
    assert.strictEqual(look({ style: 'ocean', cap: 'grouped', group: 4 }, true), '["ocean","grouped",4]', 'their own choice stays');
    // 1.94.84: a stacked look saved before (reels) opens as its one-line replacement
    assert.strictEqual(look({ style: 'reels', cap: 'grouped', group: 4 }, true), '["boldpop","grouped",4]', 'old stacked look -> one line');
    // 1.94.35 (UI audit): Premiere / After Effects start on Bold too; a Plain they saved stays Plain
    assert.strictEqual(look({}, false), '["probold","grouped",3]', 'Premiere / After Effects: new = Bold, 3 words');
    assert.strictEqual(look({ style: 'plain' }, false), '["plain","grouped",3]', 'Premiere: a saved Plain stays (their own editable captions)');
    assert.strictEqual(look({ cap: 'words' }, false), '["probold","words",3]', 'a chosen 1 word stays');
    // tapping Plain marks it as chosen
    p.evalVm(`IS_APP_MODE = () => true; localStorage.setItem('amh.settings', '{}'); applySettings(); STYLE_OK = true; renderStyleStrip();`);
    const plain = Array.from(p.els('styleChips').children).find((c) => c.dataset.style === 'plain');
    plain.fire('click');
    assert.strictEqual(p.evalVm(`JSON.parse(localStorage.getItem('amh.settings')).plainChosen`), true);
  } finally { p.close(); }
});

await t('4n3j. 1.94.5 the Studio shows the 81 good styles first; + More styles shows the rest (1.94.92: Premiere shows all, as a grid on demand)', async () => {
  const p = loadPanel();
  try {
    await flush(5);
    p.evalVm('IS_APP_MODE = () => true; STYLE_OK = true; STYLE = "bold"; STYLE_MORE = false; renderStyleStrip();');
    const chips = p.els('styleChips');
    assert.ok(chips.classList.contains('st-few'), 'few at first');
    const extra = chips.children.filter((c) => c.classList.contains('st-extra')).map((c) => c.dataset.style);
    const top = chips.children.filter((c) => c.dataset.style && !c.classList.contains('st-extra')).map((c) => c.dataset.style).sort();
    assert.strictEqual(JSON.stringify(top), JSON.stringify(p.evalVm('STUDIO_TOP_STYLES.slice().sort()')), 'the good ones are not hidden');
    assert.strictEqual(p.evalVm('STUDIO_TOP_STYLES.length'), 81);
    // 1.95.79 only the Pro looks are offered; an older look in use (bold) still shows
    assert.ok(extra.indexOf('plain') >= 0 && extra.indexOf('bold') >= 0 && extra.indexOf('neon') < 0, JSON.stringify(extra));
    assert.match(p.els('styleMore').textContent, new RegExp('\(' + extra.length + '\)'));
    assert.notStrictEqual(p.els('styleMore').style.display, 'none');
    p.els('styleMore').fire('click');
    assert.ok(!chips.classList.contains('st-few'), 'More styles: all of them');
    assert.match(p.els('styleMore').textContent, /Fewer styles/);
    p.els('styleMore').fire('click');
    assert.ok(chips.classList.contains('st-few'));
  } finally { p.close(); }
  const q = loadPanel({ realPanel: true });
  try {
    await flush(5);
    q.evalVm('STYLE_OK = true; STYLE_MORE = false; renderStyleStrip();');
    // 1.94.92 (owner: "it should show all 55"): Premiere hides no style; the button lays them all out
    const qc = q.els('styleChips');
    assert.ok(!qc.classList.contains('st-few'), 'Premiere: no style hidden');
    assert.strictEqual(qc.children.filter((c) => c.classList.contains('st-extra')).length, 0);
    const n = qc.children.filter((c) => c.dataset.style && c.dataset.style !== 'plain' && !c.dataset.my).length;
    assert.strictEqual(n, 81, '1.95.79 (owner: the old 55 are not professional): the seventy-three premium and the eight Pro looks only');
    assert.ok(q.els('styleMore').textContent.indexOf('See all styles (' + n + ')') >= 0, q.els('styleMore').textContent);
    q.els('styleMore').fire('click');
    assert.ok(qc.classList.contains('st-grid') && !qc.classList.contains('st-few'), 'See all styles: the grid');
    assert.match(q.els('styleMore').textContent, /Show as one row/);
    assert.ok(q.els('review').classList.contains('st-grid-open'), '1.95.62 the review knows the grid is open (it scrolls on its own)');
    q.els('styleMore').fire('click');
    assert.ok(!qc.classList.contains('st-grid'), 'back to the row');
    assert.ok(!q.els('review').classList.contains('st-grid-open'), 'and the list gets its room back');
    // 1.94.93: on the Customize page a pick from the grid folds it back
    q.els('review').classList.add('customizing');
    q.els('styleMore').fire('click');
    assert.ok(qc.classList.contains('st-grid'));
    qc.children.find((c) => c.dataset.style === 'progold').fire('click');
    assert.ok(!qc.classList.contains('st-grid'), 'a pick on the Customize page folds the grid');
    assert.strictEqual(q.evalVm('STYLE'), 'progold');
    q.els('review').classList.remove('customizing');
    const plainQ = q.els('styleChips').children.find((c) => c.dataset.style === 'plain');
    assert.ok(!plainQ.classList.contains('st-extra') && plainQ.style.order === '-40', 'Premiere: Plain first, never hidden');
    q.evalVm('syncClientButton();');
    assert.strictEqual(q.els('revClient').style.display, 'none', '1.94.6: no 👤 Client in the Premiere review until someone has clients');
  } finally { q.close(); }
});

await t('4n3k. 1.94.8 the Studio job reports how far it is (and cleans up after itself)', async () => {
  const p = loadPanel();
  try {
    await flush(5);
    if (!p.evalVm('!!(RUNTIME && PYTHON && FFMPEG && fs.existsSync(PYTHON) && fs.existsSync(FFMPEG))')) { console.log('        (skipped: no engine files here)'); return; }
    p.evalVm(`globalThis.__pg = []; track = () => {}; LICENSED = true; MODEL_MISSING = false;
      refreshTrialFromServer = async () => {}; starterBeforeJob = async () => true;
      transcribe = async () => { windowProgress(1, 4); windowProgress(2, 4); windowProgress(4, 4); return { cues: [{ text: 'ሀ', start: 0, end: 1 }] }; };`);
    await p.evalVm(`transcribeExtra('C:/v/a.mp4', { onProgress: (f, left) => __pg.push([f, left >= 0]) })`);
    assert.strictEqual(p.evalVm('JSON.stringify(__pg)'), '[[0.25,true],[0.5,true],[1,true]]', 'the fraction of each step');
    assert.strictEqual(p.evalVm('String(windowProgress) + String(EXTRA_HOOKS)'), 'nullnull', 'nothing left behind for the next job');
    // 1.95.136: an edit from DaVinci, read one recording at a time, one bar over all of them
    p.evalVm(`__pg.length = 0; globalThis.__b = null; transcribeBatch = async (items, out, prog) => { __b = items.length;
      prog({ at: 1, of: 2 }); windowProgress(1, 2); prog({ at: 2, of: 2 }); windowProgress(1, 1); return { cues: [{ text: 'ሀ', start: 11, end: 12 }] }; };`);
    const pc = await p.evalVm(`transcribeExtra('C:/v/a.wav', { onProgress: (f) => __pg.push(f), parts: [{ wav: 'p1', offset: 0, duration: 30 }, { wav: 'p2', offset: 30, duration: 10 }] })`);
    assert.deepStrictEqual([pc.length, p.evalVm('__b'), p.evalVm('JSON.stringify(__pg)')], [1, 2, '[0,0.375,0.75,1]']);
    // a job without hooks (older callers) still works
    p.evalVm(`transcribe = async () => ({ cues: [] });`);
    assert.strictEqual((await p.evalVm(`transcribeExtra('C:/v/a.mp4')`)).length, 0);
    assert.strictEqual(p.evalVm('startExtraPoll("x")'), null, 'no poll without a listener');
  } finally { p.close(); }
});

await t('4n3l. 1.94.9 a mistake the editor fixes (no clip) gets only the friendly message; a real failure still offers the report', async () => {
  const p = loadPanel();
  try {
    await flush(5);
    p.evalVm(`track = () => {}; failRun('No clip found. Select a clip on the timeline (or put the playhead on it), then try again.');`);
    assert.strictEqual(p.els('reportBox').style.display, 'none', 'no problem report for a missing clip');
    assert.ok(!/Details for support/.test(p.els('progLabel').textContent), 'no "see Details" either');
    assert.ok(!p.els('logDisc').classList.contains('open'), 'the technical log stays closed');
    assert.strictEqual(p.evalVm('LAST_FAIL'), null);
    p.evalVm(`failRun('Python failed: worker exited with code 3221225477');`);
    assert.notStrictEqual(p.els('reportBox').style.display, 'none', 'a crash still offers the report');
    assert.match(p.els('progLabel').textContent, /Details for support/);
  } finally { p.close(); }
});

await t('4n3m. 1.94.11 several selected clips go through the one-pass path, each at its own place', async () => {
  const p = loadPanel();
  try {
    await flush(5);
    p.evalVm(`globalThis.__wa = null; runWorkArea = async (g) => { __wa = g; };
      getSelectedClip = async () => ({ ok: true, name: 'a.mp4', sourcePath: 'C:/v/a.mp4', sourceIn: 10, duration: 5, timelineStart: 0, timelineEnd: 5,
        sequence: 'Interview', skippedRetimed: 1,
        others: [{ name: 'b.wav', sourcePath: 'C:/v/b.wav', sourceIn: 0, duration: 3, timelineStart: 8, timelineEnd: 11 },
                 { name: 'sliver.mp4', sourcePath: 'C:/v/s.mp4', sourceIn: 0, duration: 0.2, timelineStart: 12, timelineEnd: 12.2 }] });`);
    await p.evalVm('runSelectedClip()');
    const g = p.evalVm('JSON.stringify(__wa)');
    const w = JSON.parse(g);
    assert.ok(w, 'the Work-Area path ran');
    assert.strictEqual(JSON.stringify(w.clips.map((c) => [c.sourcePath, c.timelineStart, c.sourceIn])), JSON.stringify([['C:/v/a.mp4', 0, 10], ['C:/v/b.wav', 8, 0]]), 'both real clips, a sliver left out');
    assert.strictEqual(w.sequence, 'Interview');
    assert.match(w.label, /2 selected clips/);
    // one clip only: the single-clip path as before (no Work-Area run)
    p.evalVm(`__wa = null; getSelectedClip = async () => ({ ok: false, error: 'No clip found.' });`);
    await assert.rejects(p.evalVm('runSelectedClip()'));
    assert.strictEqual(p.evalVm('__wa'), null);
  } finally { p.close(); }
});

await t('4n3n. 1.94.11 after Premiere captions: the Amharic font note only when the fonts are missing; "Not needed" hides it for good', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`amhFontsHere = () => false;`);
    assert.strictEqual(p.evalVm('showFontNote()'), true);
    assert.notStrictEqual(p.els('fontNote').style.display, 'none', 'shown');
    p.els('fontNoteClose').fire('click');
    assert.strictEqual(p.els('fontNote').style.display, 'none');
    assert.strictEqual(p.evalVm('showFontNote()'), false, 'not again');
    p.evalVm(`saveSettings({ fontNoteDone: false }); amhFontsHere = () => true;`);
    assert.strictEqual(p.evalVm('showFontNote()'), false, 'fonts there: nothing to say');
  } finally { p.close(); }
});

await t('4n3. 1.93 ✂ one click on a caption cuts the Premiere timeline at once; the captions after it move up', async () => {
  const log = [];
  const p = loadPanel({ evalLog: log, csiRaw: (jsx) => {
    if (/amh_textCutNow/.test(jsx)) {
      const a = JSON.parse(JSON.parse(jsx.slice(jsx.indexOf('(') + 1, jsx.lastIndexOf(')'))));
      return JSON.stringify({ ok: true, sequence: 'Talk', sequenceID: 's1', kept: log.filter((j) => /amh_textCutNow/.test(j)).length === 1 ? 'Talk - before text edit' : '',
        list: a.cuts, removedSeconds: a.cuts.reduce((n, c) => n + c[1] - c[0], 0) });
    }
    if (/amh_textUncut/.test(jsx)) return JSON.stringify({ ok: true, sequence: 'Talk', sequenceID: 's2', old: 'Talk - undone 1', cuts: 1 });
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    p.evalVm(`setPreviewMedia([{ path: 'C:/v/talk.mp4', offset: 0 }]);
      reviewCues = [{ text: 'ሀ ለ', start: 0, end: 1 }, { text: 'መጥፎ ቴክ', start: 1, end: 2.5 }, { text: 'ሰ ቀ በ', start: 2.5, end: 4, wt: [[2.5, 3], [3, 3.5], [3.5, 4]] }];
      schedulePreview = () => {}; renderReview();`);
    const find = (n, cls) => { if ((n.className || '') === cls) return n; for (const c of (n.children || [])) { const x = find(c, cls); if (x) return x; } return null; };
    const btn = find(p.els('reviewList').children[1], 'cut-word');
    assert.ok(btn, 'the scissors are on the caption');
    btn.fire('mousedown', { preventDefault() {}, shiftKey: false });
    await flush(10);
    const call = log.find((j) => /amh_textCutNow/.test(j));
    assert.ok(call && /\[\[1,2\.5\]\]/.test(call.split(String.fromCharCode(92)).join('')), call);
    const cues = JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => [c.text, c.start, c.end]))'));
    assert.deepStrictEqual(cues, [['ሀ ለ', 0, 1], ['ሰ ቀ በ', 1, 2.5]], 'the caption is gone, the next one moved up');
    assert.ok(/Talk - before text edit/.test(p.els('textCutNote').textContent), p.els('textCutNote').textContent);
    assert.notStrictEqual(p.els('textCutNote').style.display, 'none');
    // selected words only: the middle word (exact engine times)
    p.evalVm('cutWordsNow(1, 2, 3)');
    await flush(10);
    const c2 = JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => [c.text, c.start, c.end]))'));
    assert.deepStrictEqual(c2, [['ሀ ለ', 0, 1], ['ሰ በ', 1, 2]], JSON.stringify(c2));
    // 1.94.29 ↶ undo the last cut: Premiere rebuilds with the cuts that stay (original times), the captions come back
    const undo = p.els('textCutUndo');
    assert.notStrictEqual(undo.style.display, 'none', 'undo is offered after a cut');
    assert.ok(/\(2\)/.test(undo.textContent), undo.textContent);
    assert.strictEqual(undo.disabled, false, 'the button can be pressed once the cuts are done (owner: "the undo button is disabled")');
    undo.fire('click', { stopPropagation() {} });
    await flush(10);
    const uc = log.find((j) => /amh_textUncut/.test(j)).split(String.fromCharCode(92)).join('');
    assert.ok(/"sequenceID":"s1"/.test(uc) && /"keepName":"Talk - before text edit"/.test(uc) && /"cuts":\[\[1,2\.5\]\]/.test(uc), uc);
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => [c.text, c.start, c.end]))')), [['ሀ ለ', 0, 1], ['ሰ ቀ በ', 1, 2.5]], 'the word is back');
    assert.ok(/Talk - undone 1/.test(p.els('textCutNote').textContent), p.els('textCutNote').textContent);
    assert.ok(!/\(2\)/.test(undo.textContent) && undo.style.display !== 'none', 'one more undo left');
    assert.strictEqual(undo.disabled, false, 'and it can be pressed again');
    // Premiere says no: the captions stay, the reason is shown in red
    p.evalVm(`evalScript = async () => ({ ok: false, error: 'A track is locked. Unlock all tracks (the lock icons), then press the scissors again.' });`);
    p.evalVm('cutCaptionsNow(0, false)');
    await flush(10);
    assert.strictEqual(p.evalVm('reviewCues.length'), 2);
    assert.ok(/bad/.test(p.els('textCutNote').className) && /locked|ተቆልፏል/.test(p.els('textCutNote').textContent));
    assert.strictEqual(p.els('revCleanup').style.display, 'none', 'no second step to press');
  } finally { p.close(); }
});
await t('4l2. 1.95.112 clean silence: listens like an editor; another microphone is cut with the picture; captions follow only the cuts Premiere made; a list from before a scissors cut is found again', async () => {
  const log = [];
  let made = null;
  const args = (jsx) => JSON.parse(JSON.parse(jsx.slice(jsx.indexOf('(') + 1, jsx.lastIndexOf(')'))));
  const p = loadPanel({ evalLog: log, csiRaw: (jsx) => {
    if (/amh_cutSounds/.test(jsx)) return JSON.stringify({ ok: true, sounds: [{ path: 'C:/v/guest.wav', start: 0, end: 60, ss: 5 }, { path: 'C:/v/song.mp3', start: 0, end: 60, ss: 0 }] });
    if (/amh_textCutNow/.test(jsx)) return JSON.stringify({ ok: true, sequence: 'Talk', sequenceID: 's1', kept: 'Talk - before text edit', list: args(jsx).cuts, removedSeconds: 1 });
    if (/amh_cleanupPrepare/.test(jsx)) return JSON.stringify({ ok: true, sequence: 'Talk - clean', sequenceID: 's2', fps: 25, list: args(jsx).cuts });
    if (/amh_cleanupSome/.test(jsx)) return JSON.stringify(Object.assign({ ok: true, removedSeconds: 1 }, made));
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    p.evalVm(`globalThis.asked = []; audioEnvelope = async () => null;
      listenPauses = async (parts, judge) => { asked.push([JSON.parse(JSON.stringify(parts)), !!judge]);
        return { ok: true, voices: ['C:/v/guest.wav'], parts: judge ? [] : [{ len: 30, speech: [[0, 4], [7, 12], [15, 30]], breaths: [] }] }; };
      setPreviewMedia([{ path: 'C:/v/talk.mp4', offset: 2, from: 10, to: 40 }]);
      reviewCues = [{ text: 'ሀ ለ', start: 10, end: 14 }, { text: 'ሐ መ', start: 17, end: 22 }, { text: 'ሠ ረ', start: 25, end: 40 }];
      schedulePreview = () => {}; renderReview(); CLEAN_MODE = 'silence';`);
    p.els('cleanupPanel').style.display = '';
    await p.evalVm('analyzeCleanup(null)');
    const asked = JSON.parse(p.evalVm('JSON.stringify(asked)'));
    assert.deepStrictEqual(asked[0], [[{ path: 'C:/v/talk.mp4', ss: 12, t: 30, t0: 10, others: [{ path: 'C:/v/guest.wav', ss: 15, t: 30, at: 0 }, { path: 'C:/v/song.mp3', ss: 10, t: 30, at: 0 }] }], false], 'the footage and the sounds under it, each from its own place');
    const pauses = () => JSON.parse(p.evalVm('JSON.stringify((CLEAN.items || []).filter((x) => x.kind === "pause").map((x) => [x.start, x.end]))'));
    assert.deepStrictEqual(pauses(), [[14.15, 16.85], [22.15, 24.85]]);
    // Premiere makes the later cut and refuses the first: the captions follow the one that was made
    made = { made: [[22.15, 24.85]], cuts: 1, stopped: 'Premiere did not cut at 14.15-16.85 s.' };
    await p.evalVm('applyCleanup()');
    const some = args(log.find((j) => /amh_cleanupSome/.test(j)));
    assert.deepStrictEqual(some.voices, ['C:/v/guest.wav'], 'the guest is cut with the picture, the song plays on');
    const at = () => JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => Math.round(c.start * 100) / 100))'));
    assert.deepStrictEqual(at(), [10, 17, 22.3], 'only the cut that was made moves the captions');
    assert.ok(/did not cut at 14/.test(p.evalVm('CLEAN.done.error')), 'and it says so');
    // a scissors cut after the pauses were found: the old list would cut the wrong places
    await p.evalVm('analyzeCleanup(null)');
    const n = JSON.parse(p.evalVm('asked.length'));
    p.evalVm('cutCaptionsNow(0, false)');
    await flush(20);
    assert.deepStrictEqual(args(log.find((j) => /amh_textCutNow/.test(j))).voices, ['C:/v/guest.wav'], 'the scissors know the guest too');
    assert.strictEqual(JSON.parse(p.evalVm('asked.length')), n + 1, 'listened to again');
    p.els('cleanupPanel').style.display = 'none';
    p.evalVm('cutCaptionsNow(0, false)');
    await flush(20);
    assert.strictEqual(p.evalVm('CLEAN'), null, 'closed: found again when it is opened');
  } finally { p.close(); }
});
await t('4n3v. 1.94.46 V8 undo ANY cut: "All cuts" lists every cut, ↶ on the first one rebuilds Premiere with the others and brings only its caption back', async () => {
  const log = [];
  let n = 0;
  const p = loadPanel({ evalLog: log, csiRaw: (jsx) => {
    if (/amh_textCutNow/.test(jsx)) {
      const a = JSON.parse(JSON.parse(jsx.slice(jsx.indexOf('(') + 1, jsx.lastIndexOf(')'))));
      n++;
      return JSON.stringify({ ok: true, sequence: 'Talk', sequenceID: 's1', kept: n === 1 ? 'Talk - before text edit' : '', list: a.cuts, removedSeconds: a.cuts.reduce((x, c) => x + c[1] - c[0], 0) });
    }
    if (/amh_textUncut/.test(jsx)) return JSON.stringify({ ok: true, sequence: 'Talk', sequenceID: 's2', old: 'Talk - undone 1', cuts: 2 });
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    p.evalVm(`setPreviewMedia([{ path: 'C:/v/talk.mp4', offset: 0 }]);
      reviewCues = [{ text: 'አንድ', start: 0, end: 1 }, { text: 'ሁለት', start: 1, end: 2 }, { text: 'ሶስት', start: 2, end: 3 }, { text: 'አራት', start: 3, end: 4 }, { text: 'አምስት', start: 4, end: 5 }];
      schedulePreview = () => {}; renderReview();`);
    const texts = () => JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => [c.text, c.start, c.end]))'));
    p.evalVm('cutCaptionsNow(1, false)');              // ሁለት (1-2 s)
    assert.ok(p.els('reviewList').children[1].classList.contains('cutting'), '1.94.51: the caption being cut is busy');
    await flush(10);
    assert.ok(!p.els('reviewList').children.some((r) => r.classList.contains('cutting')), 'and not after');
    p.evalVm('cutCaptionsNow(2, false)');              // አራት (now 2-3 s, originally 3-4)
    await flush(10);
    p.evalVm('cutCaptionsNow(0, false)');              // አንድ
    await flush(10);
    assert.deepStrictEqual(texts(), [['ሶስት', 0, 1], ['አምስት', 1, 2]]);
    // a fix the editor makes after the cuts
    p.evalVm("reviewCues[1].text = 'አምስት!'; renderReview();");
    const more = p.els('textCutMore');
    assert.notStrictEqual(more.style.display, 'none', '"All cuts" once there are two or more');
    assert.strictEqual(p.els('textCutList').style.display, 'none', 'closed until pressed');
    more.fire('click', { stopPropagation() {} });
    const list = p.els('textCutList');
    assert.notStrictEqual(list.style.display, 'none');
    assert.strictEqual(list.children.length, 3, 'every cut');
    assert.match(list.children[0].children[0].textContent, /^3\. ✂ “አንድ” · 1\.0 s$/, 'newest first: ' + JSON.stringify(list.children[0].children[0].textContent));
    assert.match(list.children[2].children[0].textContent, /^1\. ✂ “ሁለት”/);
    list.children[2].children[1].fire('click', { stopPropagation() {} });      // ↶ on the FIRST cut
    await flush(10);
    const uc = log.filter((j) => /amh_textUncut/.test(j)).pop().split(String.fromCharCode(92)).join('');
    assert.ok(/"cuts":\[\[0,1\],\[3,4\]\]/.test(uc), 'Premiere rebuilt with the two other cuts, original times: ' + uc);
    assert.ok(/"media":\["C:\/v\/talk.mp4"\]/.test(uc), uc);
    assert.deepStrictEqual(texts(), [['ሁለት', 0, 1], ['ሶስት', 1, 2], ['አምስት!', 2, 3]], 'only ሁለት back; the fix kept');
    assert.strictEqual(p.evalVm('TEXTCUT.hist.steps.length'), 2);
    assert.strictEqual(list.children.length, 2, 'the list follows');
    assert.ok(/\(2\)/.test(p.els('textCutUndo').textContent));
    // undo the last after that: the order of the rest is right
    p.els('textCutUndo').fire('click', { stopPropagation() {} });
    await flush(10);
    const uc2 = log.filter((j) => /amh_textUncut/.test(j)).pop().split(String.fromCharCode(92)).join('');
    assert.ok(/"cuts":\[\[3,4\]\]/.test(uc2), uc2);
    assert.deepStrictEqual(texts(), [['አንድ', 0, 1], ['ሁለት', 1, 2], ['ሶስት', 2, 3], ['አምስት!', 3, 4]]);
    assert.strictEqual(more.style.display, 'none', 'one cut left: no list');
  } finally { p.close(); }
});
await t('4n3w. 1.94.48 speed: caption boxes get their height from CSS (nothing measured), the ⋯ menu is made when it first opens and still works', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    p.evalVm(`schedulePreview = () => {};
      reviewCues = Array.from({ length: 200 }, (_, i) => ({ text: 'ሰላም ውድ ተመልካቾች ' + i, start: i * 2, end: i * 2 + 1.5 }));
      renderReview();`);
    const rows = p.els('reviewList').children;
    assert.strictEqual(rows.length, 200);
    const find = (n, test) => { if (test(n)) return n; for (const c of (n.children || [])) { const x = find(c, test); if (x) return x; } return null; };
    const all = (n, test, out) => { out = out || []; if (test(n)) out.push(n); (n.children || []).forEach((c) => all(c, test, out)); return out; };
    // no JS height on any caption box (it used to measure each one: a forced layout per caption)
    const tas = all(p.els('reviewList'), (n) => n.tagName === 'TEXTAREA');
    assert.strictEqual(tas.length, 200);
    assert.ok(tas.every((ta) => !ta.style.height), 'no caption box has a height set from JS');
    // the CSS that does it: the copy of the text is in the flow, the box lies on it
    const html = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'panel', 'index.html'), 'utf8');
    assert.match(html, /\.review-row \.text-box textarea \{\s*position: absolute; inset: 0; height: 100%;/);
    assert.match(html, /\.review-row \.text-box \.hl-back \{\s*position: relative;/);
    // the ⋯ menu: empty until opened, then its four actions, and they work
    const menu = find(rows[5], (n) => (n.className || '') === 'row-menu');
    assert.strictEqual(menu.children.length, 0, 'not made in every row');
    find(rows[5], (n) => /act-more/.test(n.className || '')).fire('click');
    assert.strictEqual(menu.children.length, 4, 'made on first open');
    find(rows[5], (n) => /act-more/.test(n.className || '')).fire('click');
    find(rows[5], (n) => /act-more/.test(n.className || '')).fire('click');
    assert.strictEqual(menu.children.length, 4, 'made once');
    menu.children[1].fire('click');                    // +0.1 s
    assert.strictEqual(p.evalVm('reviewCues[5].start'), 10.1, 'shift +0.1 s still works');
  } finally { p.close(); }
});
await t('4n3x. 1.94.49 dialogs take the keyboard: focus goes in, Tab stays inside, Escape closes, focus comes back', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const key = (k, shift) => p.evalVm(`document._listeners.keydown.forEach((f) => f({ key: ${JSON.stringify(k)}, shiftKey: ${!!shift}, preventDefault() {}, stopPropagation() {} }))`);
    const active = () => p.evalVm('document.activeElement && (document.activeElement.id || document.activeElement.tagName)');
    // the buy dialog's two buttons live inside it (the test DOM keeps ids flat)
    p.evalVm(`$('buyQrPc').tagName = 'BUTTON'; $('buyQrClose').tagName = 'BUTTON'; $('feedbackSend').tagName = 'BUTTON'; $('feedbackText').tagName = 'TEXTAREA';
      $('buyQrCard').appendChild($('buyQrPc')); $('buyQrCard').appendChild($('buyQrClose'));
      cep.util.openURLInDefaultBrowser = () => {}; $('buyBtn').focus();`);
    p.els('buyBtn').fire('click', { preventDefault() {} });
    await flush(5);
    assert.ok(p.els('buyQrCard').classList.contains('show'));
    assert.strictEqual(active(), 'buyQrPc', 'focus goes into the dialog');
    // between the ends the browser moves the focus itself; at the ends it wraps
    p.evalVm("$('buyQrClose').focus()");
    key('Tab');
    assert.strictEqual(active(), 'buyQrPc', 'Tab from the last control wraps to the first');
    key('Tab', true);
    assert.strictEqual(active(), 'buyQrClose', 'Shift+Tab from the first wraps to the last');
    p.evalVm("$('runBtn').focus()");
    key('Tab');
    assert.strictEqual(active(), 'buyQrPc', 'focus outside the open dialog is pulled back in');
    p.evalVm("$('buyQrClose').focus()");
    key('Escape');
    assert.ok(!p.els('buyQrCard').classList.contains('show'), 'Escape closes it');
    assert.strictEqual(active(), 'buyBtn', 'focus back on what opened it');
    key('Escape');
    assert.strictEqual(active(), 'buyBtn', 'no dialog: Escape does nothing here');
    // the feedback dialog: focus in the text box, Escape closes, focus returns
    p.evalVm(`$('feedbackCard').appendChild($('feedbackText')); $('feedbackCard').appendChild($('feedbackSend'));
      $('runBtn').focus(); openFeedback(true);`);
    assert.strictEqual(active(), 'feedbackText');
    key('Escape');
    assert.ok(!p.els('feedbackCard').classList.contains('show'));
    assert.strictEqual(active(), 'runBtn');
    // closed by its own button: also gives the focus back
    p.evalVm(`$('buyBtn').focus(); showBuyQr('https://t.me/AmharicCaptionsBot?start=m_x'); hideBuyQr();`);
    assert.strictEqual(active(), 'buyBtn');
    assert.strictEqual(p.evalVm('DLG.length'), 0, 'nothing left open');
  } finally { p.close(); }
});
await t('4n3y. 1.94.50 one main action: Buy is secondary while Generate can run, primary once Generate is blocked', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const has = (c) => p.els('buyBtn').classList.contains(c);
    p.evalVm("LICENSED = false; TRIAL_MIN = { status: 'active', seconds_left: 600, seconds_total: 1200, minutes: 20 }; updateLicenseUI();");
    assert.strictEqual(p.evalVm("$('runBtn').disabled"), false);
    assert.ok(has('btn-neutral'));
    assert.ok(!has('btn-primary'), 'Generate is the main action while it can run');
    p.evalVm("TRIAL_MIN = { status: 'used', seconds_left: 0, seconds_total: 1200, minutes: 20 }; updateLicenseUI();");
    assert.strictEqual(p.evalVm("$('runBtn').disabled"), true);
    assert.ok(has('btn-primary'), 'Generate blocked: Buy is the main action');
    assert.ok(!has('btn-neutral'));
    // a running job (Cancel shown): Buy is left as it is
    p.evalVm("$('cancelBtn').style.display = 'inline-block'; TRIAL_MIN = { status: 'active', seconds_left: 600, seconds_total: 1200, minutes: 20 }; updateLicenseUI();");
    assert.ok(has('btn-primary'), 'not switched in the middle of a job');
  } finally { p.close(); }
});
await t('4n3z2. 1.94.51 states: outcomes as toasts (not only the support log), settings lock during a run, a failed reopen says why, the caption being cut is busy', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const toasts = () => p.els('toasts').children.map((t) => ({ text: t.children[0].textContent, cls: t.className, role: t.getAttribute('role') }));
    // a toast: the text, its kind, ✕ closes it, at most three
    p.evalVm("notify('Nothing to export yet.', 'warn')");
    assert.deepStrictEqual(toasts(), [{ text: 'Nothing to export yet.', cls: 'toast toast-warn', role: 'status' }]);
    has(p.evalVm('logEl.textContent'), 'Nothing to export yet.', 'the support log keeps it');
    p.els('toasts').children[0].children[1].fire('click');
    assert.strictEqual(p.els('toasts').children.length, 0, '✕ closes it');
    p.evalVm("toast('a', 'error'); toast('b'); toast('c'); toast('d');");
    assert.deepStrictEqual(toasts().map((x) => x.text), ['b', 'c', 'd'], 'at most three, the oldest goes');
    p.evalVm("while ($('toasts').children.length) $('toasts').removeChild($('toasts').children[0]); toast('x', 'error');");
    assert.strictEqual(toasts()[0].role, 'alert', 'an error is announced');
    p.evalVm("while ($('toasts').children.length) $('toasts').removeChild($('toasts').children[0]);");
    // the outcomes that only reached the log: export with nothing, a time typed wrongly
    p.evalVm(`schedulePreview = () => {}; reviewOpen = true; REVIEW_LIVE = false; reviewCues = []; lastCues = []; exportReviewFiles();`);
    assert.strictEqual(toasts()[0].text, 'Nothing to export yet.');
    p.evalVm(`while ($('toasts').children.length) $('toasts').removeChild($('toasts').children[0]);
      reviewCues = [{ text: 'ሰላም', start: 1, end: 2 }]; renderReview();`);
    const tIn = p.els('reviewList').children[0].children[0].children[0];
    tIn.value = 'abc'; tIn.fire('change');
    assert.strictEqual(toasts()[0].text, 'Time format: m:ss.cc (e.g. 1:23.45)');
    assert.strictEqual(toasts()[0].cls, 'toast toast-warn');
    p.evalVm("while ($('toasts').children.length) $('toasts').removeChild($('toasts').children[0]); reviewOpen = false;");
    // a run locks the source and the options, and gives back exactly what was there
    p.evalVm("$('fmtV').disabled = true; setBusy(true);");
    assert.deepStrictEqual(JSON.parse(p.evalVm("JSON.stringify(BUSY_LOCK.map((id) => $(id).disabled))")), Array(10).fill(true));
    p.evalVm('setBusy(false);');
    assert.deepStrictEqual(JSON.parse(p.evalVm("JSON.stringify(['srcWork', 'wpc2', 'fmtH', 'fmtV'].map((id) => $(id).disabled))")), [false, false, false, true],
      'unlocked; one that was disabled before stays disabled');
    // Recent: a project that cannot open says why
    const ok = await p.evalVm(`(async () => { openReview = async () => { throw new Error('disk full'); };
      return await reopenHistory({ label: 'talk', cues: [{ start: 0, end: 1, text: 'ሰላም' }], startSeconds: 0 }); })()`);
    assert.strictEqual(ok, false);
    assert.deepStrictEqual(toasts()[0], { text: 'This project could not be opened: disk full', cls: 'toast toast-error', role: 'alert' });
    assert.strictEqual(await p.evalVm('reopenHistory({ label: "x", cues: [] })'), false);
    assert.strictEqual(toasts()[1].text, 'This project has no captions left to open.');
  } finally { p.close(); }
});
await t('4n4. 1.94.31 Follow Premiere: the caption and the word under the playhead are marked; off by default; off = no reads', async () => {
  let pos = 1.2, reads = 0;
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/amh_playerPos/.test(jsx)) { reads++; return JSON.stringify({ ok: true, t: pos }); }
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    p.evalVm(`reviewCues = [{ text: 'ሀ ለ', start: 0, end: 1 }, { text: 'ሰላም እንዴት ናችሁ', start: 1, end: 2.5, wt: [[1, 1.4], [1.4, 2], [2, 2.5]] }];
      schedulePreview = () => {}; reviewOpen = true; renderReview(); followStart();`);
    await new Promise((r) => setTimeout(r, 400));
    assert.strictEqual(reads, 0, 'off by default: Premiere is never asked');
    assert.strictEqual(p.evalVm('followOn()'), false);
    p.els('revFollow').fire('click');                     // the 👁 button
    assert.strictEqual(p.evalVm('followOn()'), true);
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(reads > 0, 'reads the playhead');
    const rows = p.els('reviewList').children;
    assert.ok(rows[1].classList.contains('hearing'), 'the caption under the playhead');
    const nowText = () => { const out = []; const walk = (n) => { if (n.tagName === 'MARK' && n.className === 'now') out.push(n.textContent); (n.children || []).forEach(walk); }; walk(p.els('reviewList')); return out; };
    assert.deepStrictEqual(nowText(), ['ሰላም'], 'the word at 1.2 s');
    pos = 2.1;
    await new Promise((r) => setTimeout(r, 700));
    assert.deepStrictEqual(nowText(), ['ናችሁ'], 'follows the playhead');
    pos = 0.5;
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(rows[0].classList.contains('hearing') && !p.els('reviewList').children[1].classList.contains('hearing'), 'moves to the other caption');
    p.els('revFollow').fire('click');                     // off again
    const n = reads;
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(reads - n <= 1, 'off: no more reads');
    assert.deepStrictEqual(nowText(), [], 'marks cleared');
  } finally { p.close(); }
});
await t('4f2. 1.94.35 Premiere styling: the star tip once, a labelled Customize, Save as My style in the compact box', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`localStorage.setItem('amh.settings', '{}'); STYLE_OK = true; STYLE = 'bold'; reviewOpen = true;
      reviewCues = [{ text: 'ሰላም እንዴት', start: 0, end: 1 }]; schedulePreview = () => {}; renderReview(); renderStyleStrip();`);
    assert.notStrictEqual(p.els('starTip').style.display, 'none', 'the tip shows on a styled look');
    assert.match(p.els('starTipText').textContent, /★/);
    p.evalVm('toggleEmphasis(0, 0, 3)');
    assert.strictEqual(p.els('starTip').style.display, 'none', 'gone after the first star');
    assert.strictEqual(p.evalVm('loadSettings().starTipDone'), true, 'for good');
    const tog = p.els('styleCustomToggle');
    assert.match(tog.textContent, /Customize|አስተካክል/, 'Customize in words, not a bare icon');
    tog.fire('click');
    const find = (n, id) => { if (n.id === id) return n; for (const c of (n.children || [])) { const x = find(c, id); if (x) return x; } return null; };
    p.evalVm('ED.more = true; renderStyleCustom()');       // 1.95.122 rare things are under More choices
    const name = find(p.els('styleOpts'), 'myStyleName');
    const save = find(p.els('styleOpts'), 'myStyleSave');
    assert.ok(name && save, 'Save as My style is in the Premiere box');
    const size0 = p.evalVm('styleOpts(STYLE).size');
    p.evalVm("setStyleOpt('size', 1.4)");
    assert.notStrictEqual(p.evalVm('styleOpts(STYLE).size'), size0);
    find(p.els('styleOpts'), 'edReset').fire('click');
    assert.strictEqual(p.evalVm('styleOpts(STYLE).size'), size0, 'Reset puts the size back');
    // 1.95.122 ↶ in the top line: one change back at a time, the reset too
    assert.strictEqual(p.els('edUndo').disabled, false);
    p.els('edUndo').fire('click');
    assert.strictEqual(p.evalVm('styleOpts(STYLE).size'), 1.4, '↶ undoes the reset');
    p.els('edUndo').fire('click');
    assert.strictEqual(p.evalVm('styleOpts(STYLE).size'), size0, '↶ undoes the size');
    assert.strictEqual(p.els('edUndo').disabled, true, 'nothing left to undo');
    // 1.94.38: Animation in two groups - the six used most, then More (every animation still there)
    p.evalVm("STYLE_SECTION = 'motion'; renderStyleCustom()");      // 1.94.39: in its own section
    // 1.94.85: chips, not a drop-down - the six common ones, then the rest
    const groups = []; const walk = (n) => { if (n.className === 'cc-chips') groups.push(n); (n.children || []).forEach(walk); }; walk(p.els('styleOpts'));
    // 1.95.81: one row of six clean entrances (the others still work while in use)
    assert.deepStrictEqual(groups.map((g) => g.dataset.group), ['common'], 'one row of animations');
    assert.deepStrictEqual(groups[0].children.map((b) => b.dataset.value), ['auto', 'none', 'fade', 'slide', 'pop', 'fadeup'], 'six clean ones');
    assert.deepStrictEqual(groups[0].children.map((b) => b.textContent), ['Auto', 'None', 'Fade', 'Slide', 'Pop', 'Fade up'], '1.95.88 (live) words only, no odd symbols');
    groups[0].children.find((b) => b.dataset.value === 'fadeup').fire('click');
    assert.strictEqual(p.evalVm('styleOpts(STYLE).anim'), 'fadeup', 'a chip picks the animation');
    p.evalVm("setStyleOpt('anim', 'bounce'); STYLE_SECTION = 'motion'; renderStyleCustom()");
    const g2 = []; const walk2 = (n) => { if (n.className === 'cc-chips') g2.push(n); (n.children || []).forEach(walk2); }; walk2(p.els('styleOpts'));
    assert.ok(g2[0].children.some((b) => b.dataset.value === 'bounce'), 'an older animation in use still shows');
    p.evalVm("STYLE_SECTION = 'motion'; renderStyleCustom()");
    name.value = 'My channel';
    save.fire('click');
    assert.strictEqual(p.evalVm('myStyles().length'), 1, 'saved');
    assert.ok(Array.from(p.els('styleChips').children).some((b) => b.dataset && b.dataset.my), 'and shown as a tile');
  } finally { p.close(); }
});

await t('4f3. 1.94.81: no 📺 Program-monitor button; a preview clip left by an older version is still cleared on close', async () => {
  const log = [];
  const p = loadPanel({ realPanel: true, evalLog: log, csiRaw: (jsx) => {
    if (/amh_playerPos/.test(jsx)) return JSON.stringify({ ok: true, t: 20.5 });
    if (/amharic_getFrame/.test(jsx)) return JSON.stringify({ ok: true, width: 1920, height: 1080, fps: 25 });
    if (/amh_overlayPrepare/.test(jsx)) return JSON.stringify({ ok: true, itemName: 'x.mov', track: 3, addedTrack: false });
    if (/amh_overlaySpans/.test(jsx)) return JSON.stringify({ ok: true, placed: 1 });
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    p.evalVm(`LICENSED = true; globalThis.__lj = []; renderStyled = async (job) => { __lj.push(job.cues[0][0]); return { ok: true, out: 'C:/caps/x.mov', t0: 0, duration: 1, spans: [[0, 1]] }; };
      REVIEW = { startSeconds: 0, label: 't' }; STYLE_OK = true; STYLE = 'bold'; reviewOpen = true;
      reviewCues = [{ text: 'ሰላም እንዴት', start: 0.5, end: 1.2 }];`);
    p.evalVm('saveSettings({ liveMonitor: true }); renderStyleStrip();');
    assert.ok(!/liveToggle|liveNote/.test(fs.readFileSync(path.join(REPO, 'panel', 'index.html'), 'utf8')), 'no 📺 button in the panel');
    log.length = 0;
    p.evalVm("setStyleOpt('color', '#FF3B30')");
    await flush(10);
    assert.ok(!log.some((x) => /amh_overlayPrepare/.test(x)), 'a style change puts nothing on the timeline');
    // a preview clip + file from an older version: closing the review still takes them away
    const capDir = p.evalVm('ensureCaptionsDir()');
    const liveFile = path.join(capDir, 'amhstyle_livepreview__bold_1.mov');
    const realFile = path.join(capDir, 'amhstyle_talk__bold_1.mov');
    fs.writeFileSync(liveFile, 'x'); fs.writeFileSync(realFile, 'x');
    log.length = 0;
    p.evalVm('closeReview(true)');
    await flush(5);
    assert.ok(log.some((x) => /amh_liveClear/.test(x) && /amhstyle_livepreview/.test(x)), 'cleared on close');
    assert.ok(!fs.existsSync(liveFile), 'the old preview file is deleted from disk');
    assert.ok(fs.existsSync(realFile), 'real caption files are never touched');
    fs.unlinkSync(realFile);
  } finally { p.close(); }
});

await t('4q. 1.94.41 V2: a failed run offers the way out; the report carries private checks; a queued job is not an error', async () => {
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/s\.push\("app "/.test(jsx)) return 'app 25.0x1, json object, helpers function, ae-code false, project open, active Sequence';
    if (/amh_fadeProbe/.test(jsx)) return JSON.stringify({ ok: true, fade: 'ready', api: 'setTimeVarying+ addKey+' });
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    p.evalVm("globalThis.__runs = 0; run = async () => { __runs++; }; SOURCE = 'clip';");
    // no clip: the whole edit, or try again
    p.evalVm("failRun('No clip found under the playhead')");
    const box = p.els('runFix');
    assert.notStrictEqual(box.style.display, 'none', 'the way out is shown');
    assert.strictEqual(box.children.length, 2, 'whole edit + try again');
    assert.match(box.children[0].textContent, /whole edit|ሙሉውን/);
    box.children[0].fire('click');
    assert.strictEqual(p.evalVm('SOURCE'), 'whole', 'switched to the whole edit');
    assert.strictEqual(p.evalVm('__runs'), 1, 'and started again');
    assert.strictEqual(box.style.display, 'none', 'gone once used');
    // the engine stopped: try again only
    p.evalVm("SOURCE = 'clip'; failRun('python failed: worker exited 1')");
    assert.strictEqual(box.children.length, 1);
    assert.match(box.children[0].textContent, /Try again|እንደገና/);
    box.children[0].fire('click');
    assert.strictEqual(p.evalVm('__runs'), 2);
    // 1.94.76: the computer clock - its settings page in one tap, then try again
    p.evalVm("globalThis.__clock = 0; openClockSettings = () => { __clock++; }; SOURCE = 'clip'; failRun('Your computer clock is wrong')");
    assert.strictEqual(box.children.length, 2, 'settings + try again');
    assert.match(box.children[0].textContent, /date & time|ቀንና ሰዓት/);
    box.children[0].fire('click');
    assert.strictEqual(p.evalVm('__clock'), 1, 'the date & time settings open');
    // a license problem: nothing a retry can fix
    p.evalVm("failRun('license required')");
    assert.strictEqual(box.style.display, 'none', 'no button for a license problem');
    // a new run hides it
    p.evalVm("failRun('No clip found'); setBusy(true); setBusy(false);");
    assert.strictEqual(box.style.display, 'none', 'a new run clears it');
    // the problem report ends with the private checks
    p.evalVm("globalThis.__rep = null; apiPost = async (u, b) => { if (u === '/api/report') __rep = b; return { ok: true }; }; LAST_FAIL = { raw: 'boom', step: 'err_engine', log: ['line a'] };");
    await p.evalVm('sendReport()');
    const rep = JSON.parse(p.evalVm('JSON.stringify(__rep)'));
    const tail = rep.log.join('\n');
    assert.match(tail, /── checks ──/);
    assert.match(tail, /panel 1\.\d+\.\d+ · PPRO · runtime /);
    assert.match(tail, /extension folder ok/);
    assert.match(tail, /host: app 25\.0x1/);
    assert.match(tail, /smooth joins: ready · setTimeVarying\+/);
    assert.ok(tail.indexOf(os.homedir()) < 0, 'no home folder in the report');
    assert.ok(rep.log[0] === 'line a', 'the Log as it was comes first');
    // a job waiting for the model: queued, not an error
    p.evalVm("MODEL_MISSING = true; startModelDownload = () => {}; modelReadyForRun(() => {});");
    assert.match(p.els('statusText').textContent, /model is ready|ሞዴሉ ሲዘጋጅ/);
    assert.ok(!p.els('statusPill').classList.contains('err'), 'not shown as an error');
    p.evalVm('MODEL_MISSING = false; MODEL_RESUME = null;');
  } finally { p.close(); }
});

await t('4t. 1.94.73 Customize: Premiere is drawn once when it closes (not on every click); no playhead polling meanwhile; ↺ back to Auto', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`globalThis.__tl = 0; globalThis.__live = 0; tlSchedule = () => { __tl++; };
      lcDraw = async () => true; LC.failed = ''; LICENSED = true; STYLE_OK = true; STYLE = 'bold'; reviewOpen = true;
      reviewCues = [{ text: 'ሰላም', start: 1, end: 2 }]; TL.on = true; STYLE_CUSTOM_OPEN = false; renderStyleStrip();`);
    p.evalVm("setStyleOpt('size', 1.2)");
    assert.strictEqual(p.evalVm('__tl'), 1, 'Customize closed: the timeline caption follows a change as before');
    p.evalVm('STYLE_CUSTOM_OPEN = true; renderStyleCustom();');
    assert.ok(p.els('review').classList.contains('customizing'), 'the Customize page');
    p.evalVm("setStyleOpt('size', 1.3); setStyleOpt('text', '#FFFFFF'); setStyleOpt('outline', 0.1);");
    assert.strictEqual(p.evalVm('__tl'), 1, 'while Customize is open: nothing drawn in Premiere');
    assert.strictEqual(p.evalVm('PREMIERE_LATER'), true, 'it is remembered');
    // no playhead questions while the list is covered
    p.evalVm(`globalThis.__pos = 0; const ev0 = evalScript; evalScript = (s, t) => { if (/amh_playerPos/.test(s)) __pos++; return ev0(s, t); };
      FOLLOW.busy = false; EVAL_INFLIGHT = 0; followOn = () => true; cleanupAvailable = () => true; followTick(); followStop();`);
    assert.strictEqual(p.evalVm('__pos'), 0, 'no playhead polling while Customize is open');
    // ↺ on a slider set by the editor: back to the look's own value
    p.evalVm("ED.more = true; STYLE_SECTION = 'outline'; renderStyleCustom();");
    const find = (n, test) => { if (test(n)) return n; for (const c of (n.children || [])) { const x = find(c, test); if (x) return x; } return null; };
    const auto = find(p.els('styleOpts'), (n) => n.dataset && n.dataset.auto === 'outline');
    assert.ok(auto, 'a ↺ next to the outline slider the editor set');
    auto.fire('click');
    assert.strictEqual(p.evalVm('styleOpts(STYLE).outline'), null, 'back to the style’s own outline');
    assert.ok(!find(p.els('styleOpts'), (n) => n.dataset && n.dataset.auto === 'outline'), 'no ↺ when it is the style’s own');
    // closing Customize: Premiere follows once
    p.evalVm('STYLE_CUSTOM_OPEN = false; renderStyleCustom();');
    assert.strictEqual(p.evalVm('__tl'), 2, 'closed: the timeline caption is drawn once');
    assert.strictEqual(p.evalVm('PREMIERE_LATER'), false);
    const html = fs.readFileSync(path.join(REPO, 'panel', 'index.html'), 'utf8');
    assert.ok(/\.sc-stage-pin \{ position: sticky/.test(html) && /class="sc-stage-pin"><div class="sc-stage">/.test(html), 'the preview stays pinned at the top');
  } finally { p.close(); }
});

await t('4u. 1.94.74 old caption files: deleted only when no sequence uses them AND the saved project does not name them; ours only', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_oldcaps_'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_oldother_'));
  const mk = (d, n) => { const f = path.join(d, n); fs.writeFileSync(f, 'x'.repeat(1000)); return f; };
  const oldA = mk(dir, 'amhstyle_talk__bold_1.mov');          // unused, not in the saved project: goes
  const oldB = mk(dir, 'amhstyle_talk__bold_2.mov');          // unused now, but the saved project uses it: stays
  const elsewhere = mk(other, 'amhstyle_talk__bold_3.mov');   // not in our folder: stays
  const prj = path.join(other, 'my.prproj');
  fs.writeFileSync(prj, require('zlib').gzipSync('<Project><Media>amhstyle_talk__bold_2.mov</Media></Project>'));
  const H = { unused: null, dropped: [] };
  const p = loadPanel({ realPanel: true, csiRaw: (jsx) => {
    if (/^amh_unusedStyledItems/.test(jsx)) return JSON.stringify(H.unused);
    if (/^amh_dropStyledItems/.test(jsx)) {
      const a = JSON.parse(JSON.parse(jsx.slice(jsx.indexOf('(') + 1, jsx.lastIndexOf(')'))));
      H.dropped.push(a.names);
      return JSON.stringify({ ok: true, binDeleted: true, dropped: a.names.map((n) => ({ name: n, path: path.join(dir, n) })) });
    }
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    p.evalVm('ensureCaptionsDir = () => ' + JSON.stringify(dir) + ';');
    // 1.95.122 replaced two days ago (Undo keeps the ones replaced today)
    const ago = (h, ...n) => p.evalVm('saveSettings({ oldCaptionsSeen: Object.assign({}, loadSettings().oldCaptionsSeen, ' + JSON.stringify(Object.fromEntries(n.map((x) => ['amhstyle_' + x + '.mov', Date.now() - h * 3600e3]))) + ') })');
    ago(48, 'talk__bold_1', 'talk__bold_2', 'talk__bold_3');
    H.unused = { ok: true, complete: true, projectPath: prj, items: [
      { name: 'amhstyle_talk__bold_1.mov', path: oldA }, { name: 'amhstyle_talk__bold_2.mov', path: oldB }, { name: 'amhstyle_talk__bold_3.mov', path: elsewhere }] };
    assert.strictEqual(await p.evalVm('cleanOldCaptionFiles()'), 1, 'one file removed at once');
    assert.deepStrictEqual(H.dropped, [['amhstyle_talk__bold_1.mov', 'amhstyle_talk__bold_2.mov']], 'both unused items of our folder leave the bin (the other folder: never)');
    assert.ok(!fs.existsSync(oldA), 'the saved project does not name it: deleted');
    assert.ok(fs.existsSync(oldB), 'the saved project still names it: the FILE waits');
    assert.ok(fs.existsSync(elsewhere), 'outside our folder: kept');
    // the editor saves (the item is gone from the saved project): the file goes next time
    H.unused = { ok: true, complete: true, projectPath: prj, items: [] };
    assert.strictEqual(await p.evalVm('cleanOldCaptionFiles()'), 0, 'not saved yet: still waits');
    fs.writeFileSync(prj, require('zlib').gzipSync('<Project><Media>other.mov</Media></Project>'));
    assert.strictEqual(await p.evalVm('cleanOldCaptionFiles()'), 1, 'saved without it: deleted');
    assert.ok(!fs.existsSync(oldB));
    // a project never saved: nothing on disk names it - it goes at once
    const fresh = mk(dir, 'amhstyle_new__bold_1.mov');
    ago(48, 'new__bold_1');
    H.unused = { ok: true, complete: true, projectPath: '', items: [{ name: 'amhstyle_new__bold_1.mov', path: fresh }] };
    assert.strictEqual(await p.evalVm('cleanOldCaptionFiles()'), 1, 'never saved: goes');
    // 1.95.122 changed today: Ctrl+Z in Premiere can still go back to it - it stays in the bin and on disk
    const today = mk(dir, 'amhstyle_talk__bold_4.mov');
    fs.utimesSync(today, 1e9, 1e9);                       // drawn long ago, replaced now: the day starts now
    const nT = H.dropped.length;
    H.unused = { ok: true, complete: true, projectPath: '', items: [{ name: 'amhstyle_talk__bold_4.mov', path: today }] };
    assert.strictEqual(await p.evalVm('cleanOldCaptionFiles()'), 0, 'a caption replaced today is kept');
    ago(23, 'talk__bold_4');
    assert.strictEqual(await p.evalVm('cleanOldCaptionFiles()'), 0, 'the whole day');
    assert.ok(fs.existsSync(today) && H.dropped.length === nT, 'Undo still finds it');
    ago(25, 'talk__bold_4');
    assert.strictEqual(await p.evalVm('cleanOldCaptionFiles()'), 1, 'then it goes');
    // ... unless they fill the disk: the oldest go first
    const t5 = mk(dir, 'amhstyle_talk__bold_5.mov'), t6 = mk(dir, 'amhstyle_talk__bold_6.mov');
    H.unused = { ok: true, complete: true, projectPath: '', items: [{ name: 'amhstyle_talk__bold_5.mov', path: t5 }, { name: 'amhstyle_talk__bold_6.mov', path: t6 }] };
    ago(3, 'talk__bold_5'); ago(1, 'talk__bold_6');
    const st0 = fs.statSync;
    fs.statSync = (f, ...r) => (/__bold_[56]\.mov$/.test(String(f)) ? { size: 3 * 1024 ** 3 } : st0(f, ...r));
    try { await p.evalVm('cleanOldCaptionFiles()'); } finally { fs.statSync = st0; }
    assert.ok(!fs.existsSync(t5) && fs.existsSync(t6), 'over the limit: the older one goes, the newest stays');
    // Premiere could not show everything: nothing leaves the bin
    const n0 = H.dropped.length;
    H.unused = { ok: true, complete: false, items: [] };
    assert.strictEqual(await p.evalVm('cleanOldCaptionFiles()'), 0);
    assert.strictEqual(H.dropped.length, n0, 'nothing asked to leave the bin');
  } finally { p.close(); try { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); } catch (e) {} }
});

await t('4v. 1.95.63 the selected caption\u2019s card: text (Enter redraws ONLY that clip, learns the word), size / place / colours by themselves, This caption or All captions', async () => {
  const dir = process.env.AMH_CAPTIONS_DIR;
  const recFile = path.join(dir, 'qfix_talk.srt.amh.json');
  fs.writeFileSync(recFile, JSON.stringify({ v: 1, at: Date.now(), srt: path.join(dir, 'qfix_talk.srt'), label: 'talk', startSeconds: 10,
    cues: [{ start: 1, end: 2, text: 'ሰላም ውድ', wt: [[1, 1.4], [1.5, 2]] }, { start: 3, end: 4, text: 'ናችሁ' }],
    placed: { mode: 'cut', prefix: 'amhstyle_qfixtalk__', track: 3, style: 'bold', opts: { size: 1.2 }, frame: { width: 1080, height: 1920 } } }));
  const H = { prep: [], spans: 0, selAt: [], sel: { ok: true, name: 'amhstyle_qfixtalk__bold_1.mov', start: 11, end: 12 } };
  const p = loadPanel({ realPanel: true, csiRaw: (jsx) => {
    const arg = () => JSON.parse(JSON.parse(jsx.slice(jsx.indexOf('(') + 1, jsx.lastIndexOf(')'))));
    if (/^amh_selectedStyled/.test(jsx)) return JSON.stringify(H.sel);
    if (/^amharic_getFrame/.test(jsx)) return JSON.stringify({ ok: true, width: 1080, height: 1920, fps: 30 });
    if (/^amh_overlayPrepare/.test(jsx)) { H.prep.push(arg()); return JSON.stringify({ ok: true, itemName: 'x.mov', track: 3, addedTrack: false, replaced: 1 }); }
    if (/^amh_overlaySpans/.test(jsx)) { H.spans++; return JSON.stringify({ ok: true, placed: 1 }); }
    if (/^amh_selectStyledAt/.test(jsx)) { H.selAt.push(arg()); return JSON.stringify({ ok: true, selected: true }); }
    if (/^amh_unusedStyledItems/.test(jsx)) return JSON.stringify({ ok: true, complete: true, items: [], projectPath: '' });
    return JSON.stringify({ ok: true });
  } });
  const bar = () => p.els('selCapBar');
  const find = (pred) => bar()._all().find(pred) || null;
  const byId = (id) => find((n) => n.id === id);
  const byText = (t) => find((n) => n.tagName === 'BUTTON' && String(n.textContent).indexOf(t) >= 0);
  const byCls = (c) => find((n) => String(n.className).split(/\s+/).includes(c));
  // 1.95.122 the same sliders and swatches as on the Customize page
  const slide = (k, v) => { const r = find((n) => n.dataset && n.dataset.k === k); r.value = String(v); r.fire('input'); r.fire('change'); };
  const swatch = (k, c) => find((n) => n.dataset && n.dataset.k === k + c);
  const look = (id) => find((n) => n.dataset && n.dataset.style === id);
  const jobs = () => JSON.parse(p.evalVm('JSON.stringify(__jobs)'));
  const rec = () => JSON.parse(fs.readFileSync(recFile, 'utf8'));
  const settle = async (n) => { await new Promise((r) => setTimeout(r, 1000)); for (let k = 0; k < 60 && p.evalVm('INSP.busy || !!INSP.timer'); k++) await flush(5); await flush(5); };
  try {
    await flush(5);
    p.evalVm(`LICENSED = true; reviewOpen = false; globalThis.__jobs = []; globalThis.__all = [];
      renderStyledFast = async (job) => { __jobs.push(job); return { out: job.out, t0: 0.75, duration: 1.85, spans: [[0.25, 1.25]] }; };
      renderStyled = async (job) => { __all.push(job); return { out: job.out, t0: 0.5, duration: 4, spans: [[0.5, 1.5], [2.5, 3.5]] }; };`);
    await p.evalVm('checkSelectedCaption()');
    assert.strictEqual(bar().style.display, '', 'the card shows for the selected styled caption');
    assert.ok(String(bar().className).indexOf('insp') >= 0, 'as the caption card');
    has(byCls('insp-at').textContent, '1 / 2');
    assert.strictEqual(byId('selCapInput').value, 'ሰላም ውድ', 'its text, ready to change (no review opened)');
    assert.strictEqual(p.evalVm('reviewOpen'), false, 'the review did not open');
    has(byCls('cc-val').textContent, '120%');
    // asked again while it is open (the 2 s look): nothing is rebuilt, what is typed stays
    byId('selCapInput').value = 'ሰላም ው';
    await p.evalVm('checkSelectedCaption()');
    assert.strictEqual(byId('selCapInput').value, 'ሰላም ው', 'typing is kept');
    // E (outside a box) goes into the text
    p.evalVm('document.activeElement = document.body');
    p.evalVm("document._listeners.keydown.forEach((f) => f({ key: 'e', preventDefault() {} }))");
    assert.strictEqual(p.evalVm('document.activeElement && document.activeElement.id'), 'selCapInput', 'E = into the text');
    // Enter: ONLY that caption, new text, its look, learned, kept
    const i1 = byId('selCapInput'); i1.value = 'ሰላም ውዴ'; i1.fire('keydown', { key: 'Enter', preventDefault() {} });
    for (let k = 0; k < 50 && !p.evalVm('QFIX.lastMs'); k++) await flush(5);
    let j = jobs();
    assert.strictEqual(j.length, 1, 'one render');
    assert.deepStrictEqual(j[0].cues.map((c) => c[0]), ['ሰላም ውዴ'], 'ONLY that caption, with the new text');
    assert.deepStrictEqual(j[0].cues[0][3], [[1, 1.4], [1.5, 2]], 'the engine word times stay (same number of words)');
    assert.ok(j[0].style === 'bold' && j[0].opts.size === 1.2, 'in the look it was placed with');
    const pr = H.prep[0];
    assert.ok(pr.replacePrefix === 'amhstyle_qfixtalk__' && pr.rangeStart <= 11 && pr.rangeEnd >= 12 && pr.rangeEnd <= 12.01 && pr.rangeStart >= 10.99 && pr.preferTrack === 3,   // 1.95.63 live: no padding into the next caption's clip (it pushed the redraw onto a new track)
      'its clip only is replaced, on its own track: ' + JSON.stringify(pr));
    assert.strictEqual(H.spans, 1, 'placed');
    // 1.95.63 live: the new clip is selected again, or Premiere has nothing selected and the card closed 2 s later
    assert.strictEqual(H.selAt.length, 1, 'the new clip is selected again');
    assert.ok(H.selAt[0].prefix === 'amhstyle_qfixtalk__' && H.selAt[0].track === 3 && H.selAt[0].rangeStart === pr.rangeStart && H.selAt[0].rangeEnd === pr.rangeEnd, JSON.stringify(H.selAt[0]));
    assert.strictEqual(rec().cues[0].text, 'ሰላም ውዴ', 'the record keeps the fix');
    assert.strictEqual(p.evalVm("(loadFixStore().fixes['ውድ'] || {}).to"), 'ውዴ', 'the word is learned');
    has(byId('selCapNote').textContent, 'Fixed on the timeline');
    await new Promise((r) => setTimeout(r, 1900));
    assert.strictEqual(bar().style.display, '', 'the card stays open after a fix');

    // bigger twice and higher: drawn ONCE, only this caption; kept as its own look
    slide('size', 130); slide('size', 140); slide('y', 28);
    has(byCls('cc-val').textContent, '140%');
    await settle();
    j = jobs();
    assert.strictEqual(j.length, 2, 'three quick changes are drawn once');
    assert.deepStrictEqual(j[1].cues.map((c) => c[0]), ['ሰላም ውዴ'], 'only this caption');
    assert.strictEqual(j[1].opts.size, 1.4, 'bigger');
    assert.strictEqual(j[1].opts.y, 0.72, 'higher (tall frame, from the bottom place 0.76)');
    assert.deepStrictEqual(rec().cues[0].look, { size: 1.4, y: 0.72 }, 'kept in the record');
    assert.ok(!rec().cues[1].look, 'the other caption is untouched');
    has(byId('selCapNote').textContent, 'On the timeline');
    // a text colour for this caption
    swatch('text', '#FFC857').fire('click');
    await settle();
    assert.strictEqual(jobs()[2].opts.text, '#FFC857');
    assert.ok(String(swatch('text', '#FFC857').className).indexOf('active') >= 0, 'the chosen colour is marked');
    // ↺ back to the look of all captions
    p.evalVm('ED.more = true; inspRefresh()');
    byId('inspReset').fire('click');
    await settle();
    assert.strictEqual(jobs()[3].opts.size, 1.2, 'back to the job look');
    assert.ok(!rec().cues[0].look, 'its own look is gone');

    // All captions: one render of EVERY caption, the job look and the next Place change
    byText('All captions').fire('click');
    assert.strictEqual(byId('inspApply').style.display, 'none', 'nothing to apply yet');
    byText('This caption').fire('click');
    slide('size', 130);                                        // own look again (1.3)
    await settle();
    // 1.95.122 the look tried on this caption is offered for all; only offered
    const pj0 = jobs().length;
    byText('All captions').fire('click');
    assert.strictEqual(byId('inspApply').style.display, '', 'one click more gives it to all');
    byText('This caption').fire('click');
    assert.deepStrictEqual(rec().cues[0].look, { size: 1.3 }, 'back to this caption: nothing lost');
    assert.ok(p.evalVm('INSP.pend === null') && jobs().length === pj0, 'and nothing drawn');
    byText('All captions').fire('click');
    // 1.95.87 (owner: "one change redraws everything"): each change is shown on
    // THIS caption only; every caption is drawn once, with Apply
    const pj = jobs().length;
    slide('size', 100); slide('size', 105); slide('size', 110);   // all: 1.2 -> 1.1
    await settle();
    assert.strictEqual(JSON.parse(p.evalVm('JSON.stringify(__all)')).length, 0, 'no caption but this one is drawn while choosing');
    assert.strictEqual(jobs().length, pj + 1, 'three quick changes: one drawing');
    assert.deepStrictEqual(jobs()[pj].cues.map((c) => c[0]), ['ሰላም ውዴ'], 'only the shown caption');
    assert.strictEqual(jobs()[pj].opts.size, 1.1, 'in the All look');
    assert.strictEqual(rec().placed.opts.size, 1.2, 'the job look is not changed yet');
    assert.strictEqual(byId('inspApply').style.display, '', 'Apply shows');
    has(byId('inspApply').textContent, 'Apply to all captions (2)');
    has(byId('selCapNote').textContent, 'Shown on this caption');
    byId('inspApply').fire('click');
    await settle();
    const all = JSON.parse(p.evalVm('JSON.stringify(__all)'));
    assert.strictEqual(all.length, 1, 'one render for every caption');
    assert.deepStrictEqual(all[0].cues.map((c) => c[0]), ['ሰላም ውዴ', 'ናችሁ'], 'every caption');
    assert.strictEqual(all[0].opts.size, 1.1);
    const pa = H.prep[H.prep.length - 1];
    assert.ok(pa.rangeStart <= 11 && pa.rangeEnd >= 14 && pa.preferTrack === 3, 'the whole job, on its track: ' + JSON.stringify(pa));
    assert.strictEqual(rec().placed.opts.size, 1.1, 'the record keeps the new look');
    assert.ok(!rec().cues[0].look, '"All" wins over the caption\u2019s own size');
    assert.strictEqual(p.evalVm('styleOpts("bold").size'), 1.1, 'the next Place uses it too');
    has(p.els('logBox').textContent, 'Changed every caption');
    const sa = H.selAt[H.selAt.length - 1];
    assert.ok(sa.rangeStart === 11 && sa.rangeEnd === 12 && sa.track === 3, 'after All, the card\u2019s own caption is selected again: ' + JSON.stringify(sa));
    assert.strictEqual(byId('inspApply').style.display, 'none', 'applied: the button goes');
    // 1.95.87 All changes still waiting when another caption is selected: applied
    // once first (never half done), and the new selection is left alone
    slide('size', 120);                                        // all: 1.1 -> 1.2, shown on this caption
    await settle();
    const s1 = H.selAt.length;
    H.sel = { ok: true, name: 'amhstyle_qfixtalk__bold_2.mov', start: 13, end: 14 };
    await p.evalVm('checkSelectedCaption()');
    await settle();
    const all2 = JSON.parse(p.evalVm('JSON.stringify(__all)'));
    assert.strictEqual(all2.length, 2, 'every caption drawn once more');
    assert.strictEqual(all2[1].opts.size, 1.2);
    assert.strictEqual(rec().placed.opts.size, 1.2);
    assert.strictEqual(H.selAt.length, s1, 'the caption the editor went to stays selected');
    await p.evalVm('checkSelectedCaption()');
    has(byCls('insp-at').textContent, '2 / 2');
    H.sel = { ok: true, name: 'amhstyle_qfixtalk__bold_1.mov', start: 11, end: 12 };
    await p.evalVm('checkSelectedCaption()');
    has(byCls('insp-at').textContent, '1 / 2');

    // ✕ hides it until another caption is selected
    byCls('insp-x').fire('click');
    assert.strictEqual(bar().style.display, 'none');
    await p.evalVm('checkSelectedCaption()');
    assert.strictEqual(bar().style.display, 'none', 'the same caption: stays closed');
    H.sel = { ok: true, name: 'amhstyle_qfixtalk__bold_2.mov', start: 13, end: 14 };
    await p.evalVm('checkSelectedCaption()');
    assert.strictEqual(bar().style.display, '', 'another caption: its card');
    assert.strictEqual(byId('selCapInput').value, 'ናችሁ');
    has(byCls('insp-at').textContent, '2 / 2');
    // 1.95.63 live: EN / አማ while it is open builds it again in that language, the text kept
    byId('selCapInput').value = 'ናችሁ ዛሬ';
    p.evalVm("i18nSetLang('am')");
    has(byCls('insp-title').textContent, 'የተመረጠው ካፕሽን');
    has(byCls('insp-at').textContent, '2 / 2');
    assert.strictEqual(byId('selCapInput').value, 'ናችሁ ዛሬ', 'what was typed stays');
    p.evalVm("i18nSetLang('en')");
    has(byCls('insp-title').textContent, 'Selected caption');
    byId('selCapInput').value = 'ናችሁ';
    // Esc puts the text back without drawing
    const n0 = jobs().length;
    byId('selCapInput').value = 'xx'; byId('selCapInput').fire('keydown', { key: 'Escape', preventDefault() {} });
    assert.strictEqual(byId('selCapInput').value, 'ናችሁ', 'Esc = the text it had');
    assert.strictEqual(jobs().length, n0, 'nothing drawn');
    // a whole-review Place later keeps a caption's own look
    p.evalVm('inspSet("size", 1.5)');
    await settle();
    assert.strictEqual(rec().cues[1].look.size, 1.5);
    const r2 = JSON.parse(p.evalVm('JSON.stringify(readHistory().find((h) => h.label === "talk"))'));
    p.evalVm('STYLED_LAST = ' + JSON.stringify(Object.assign({}, r2.placed, { opts: { size: 1.1 } })) + ';');
    const m0 = jobs().length, s0 = H.selAt.length;
    const kept = await p.evalVm('keepOwnLooks(' + JSON.stringify(r2.cues) + ', 10)');
    assert.strictEqual(kept, 1, 'the caption with its own look is drawn again');
    assert.deepStrictEqual([jobs()[m0].cues[0][0], jobs()[m0].opts.size], ['ናችሁ', 1.5]);
    assert.strictEqual(H.selAt.length, s0, 'drawn in the background: the selection is left alone');
    // the record round trip keeps it (reopen -> lastCues)
    await p.evalVm('reopenHistory(readHistory().find((h) => h.label === "talk"))');
    assert.strictEqual(p.evalVm('lastCues[1].look && lastCues[1].look.size'), 1.5, 'reopening keeps the look');
  } finally { p.close(); try { fs.unlinkSync(recFile); } catch (e) {} }
});

await t('4v5. 1.95.67 a caption clip trimmed or lengthened in Premiere is drawn with its new start / end (card and All), moved + trimmed both count, unknown files change nothing', async () => {
  const H = { clips: [] };
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/^amh_styledClips/.test(jsx)) return JSON.stringify({ ok: true, clips: H.clips });
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    p.evalVm(`localStorage.setItem('amh.styledBase', JSON.stringify({ 'amhstyle_t__bold_F.mov': 11 }));
      noteFileSpans('C:/x/amhstyle_t__bold_F.mov', [[0, 1.2], [2, 2.6], [2.6, 3.5], [5, 6]]);`);
    const mk = () => JSON.stringify({ startSeconds: 10, placed: { prefix: 'amhstyle_t__', track: 2 }, cues: [
      { start: 1, end: 2.2, text: 'a b', wt: [[1, 1.5], [1.6, 2.2]] },
      { start: 3, end: 4.5, text: 'c' },
      { start: 6, end: 7, text: 'd' }] });
    const F = 'amhstyle_t__bold_F.mov';
    const one = async (i) => JSON.parse(await p.evalVm('(async () => { const rec = ' + mk() + '; const e = await cueOnTimeline(rec, ' + i + '); const c = cueNow(rec.cues[' + i + '], e, 0); return JSON.stringify([c.start, c.end]); })()'));
    // caption 0: end trimmed 2.2 -> 1.7; caption 1 (two clips): head trimmed
    // 3 -> 3.3 and moved +1 s; caption 2: lengthened 7 -> 7.5
    H.clips = [
      { name: F, track: 2, start: 11, end: 11.7, inPoint: 0 },
      { name: F, track: 2, start: 14.3, end: 14.6, inPoint: 2.3 },
      { name: F, track: 2, start: 14.6, end: 15.5, inPoint: 2.6 },
      { name: F, track: 2, start: 16, end: 17.5, inPoint: 5 }];
    const r = JSON.parse(await p.evalVm('(async () => { const rec = ' + mk() + '; const s = await syncFromTimeline(rec); return JSON.stringify({ moved: s.moved, trimmed: s.trimmed, gone: [...s.gone], cues: rec.cues.map((c) => [c.start, c.end, c.wt || null]) }); })()'));
    assert.deepStrictEqual(r.cues[0].slice(0, 2), [1, 1.7], 'ends where the clip was cut');
    assert.deepStrictEqual(r.cues[0][2], [[1, 1.5], [1.6, 1.7]], 'word times stay inside');
    assert.deepStrictEqual(r.cues[1].slice(0, 2), [4.3, 5.5], 'starts later by the trim, then moved by 1 s');
    assert.deepStrictEqual(r.cues[2].slice(0, 2), [6, 7.5], 'lengthened');
    assert.strictEqual(r.trimmed, 3);
    assert.strictEqual(r.moved, 1);
    assert.deepStrictEqual(r.gone, []);
    assert.deepStrictEqual(await one(0), [1, 1.7], 'the card: its own edges');
    // less than 0.2 s left: the caption keeps its times
    H.clips = [{ name: F, track: 2, start: 11, end: 11.1, inPoint: 0 }];
    assert.deepStrictEqual(await one(0), [1, 2.2]);
    // a frame off its drawn edges is frame rounding, not a trim
    H.clips = [{ name: F, track: 2, start: 11.033, end: 12.167, inPoint: 0.033 }];
    assert.deepStrictEqual(await one(0), [1, 2.2]);
    // a file placed before 1.95.67 (edges not known): nothing changes
    p.evalVm("localStorage.setItem('amh.styledSpans', '{}')");
    H.clips = [{ name: F, track: 2, start: 11, end: 11.7, inPoint: 0 }];
    assert.deepStrictEqual(await one(0), [1, 2.2]);
    // the newest 400 files are remembered
    p.evalVm("for (let i = 0; i < 405; i++) noteFileSpans('C:/x/f' + i + '.mov', [[0, 1]]);");
    const keys = Object.keys(JSON.parse(p.evalVm("localStorage.getItem('amh.styledSpans')")));
    assert.strictEqual(keys.length, 400);
    assert.ok(keys.includes('f404.mov') && !keys.includes('f0.mov'));
  } finally { p.close(); }
});
await t('4v7. 1.95.142 few words per caption (two or three captions on one clip, a short word held on screen): All captions loses none, one caption is drawn with the others on its clip, only what the editor deleted stays deleted', async () => {
  const dir = process.env.AMH_CAPTIONS_DIR, recFile = path.join(dir, 'few_talk.srt.amh.json');
  const cue = (start, end, text) => ({ start, end, text, wt: [[start, end]] });
  const cues = [cue(1, 1.3, 'ነገር'), cue(1.32, 1.6, 'ግን'), cue(1.62, 2, 'ዛሬ'),      // one clip: 1 - 2.5
    cue(2.5, 2.7, 'እኔ'),                                                              // held: 2.5 - 3.25 (its middle is after the word)
    cue(3.25, 3.6, 'ቤት'), cue(3.62, 4, 'ነው'),                                        // one clip: 3.25 - 4
    cue(6, 6.4, 'ስልክ'), cue(6.42, 7, 'ብቻ')];                                        // one clip: 6 - 7
  fs.writeFileSync(recFile, JSON.stringify({ v: 1, at: Date.now() + 5000, srt: path.join(dir, 'few_talk.srt'), label: 'few', startSeconds: 10, cues,
    placed: { mode: 'cut', prefix: 'amhstyle_few__', track: 2, style: 'probold', opts: { size: 1 }, frame: { width: 1080, height: 1920 } } }));
  const F = 'amhstyle_few__probold_1700000000000.mov', SP = [[1, 2.5], [2.5, 3.25], [3.25, 4], [6, 7]];
  const clip = (s) => ({ name: F, track: 2, start: 10 + s[0], end: 10 + s[1], inPoint: s[0] });
  const H = { clips: SP.map(clip), sel: { ok: true, name: F, start: 11, end: 12.5, inPoint: 1 }, bad: [], spans: [], stop: false };
  const p = loadPanel({ realPanel: true, csiRaw: (jsx) => {
    const arg = () => JSON.parse(JSON.parse(jsx.slice(jsx.indexOf('(') + 1, jsx.lastIndexOf(')'))));
    if (/^amh_selectedStyled/.test(jsx)) return JSON.stringify(H.sel);
    if (/^amharic_getFrame/.test(jsx)) return JSON.stringify({ ok: true, width: 1080, height: 1920, fps: 30 });
    if (/^amh_overlayPrepare/.test(jsx)) return JSON.stringify({ ok: true, itemName: 'x.mov', track: 2, addedTrack: false, replaced: 1 });
    if (/^amh_overlayCheck/.test(jsx)) return JSON.stringify({ ok: true, bad: H.bad.length ? H.bad.shift() : [] });
    if (/^amh_overlaySpans/.test(jsx)) { H.spans.push(arg()); return JSON.stringify(H.stop ? { ok: false, error: 'stopped' } : { ok: true, placed: arg().spans.length }); }
    if (/^amh_styledClips/.test(jsx)) return JSON.stringify({ ok: true, clips: H.clips });
    if (/^amh_unusedStyledItems/.test(jsx)) return JSON.stringify({ ok: true, complete: true, items: [], projectPath: '' });
    return JSON.stringify({ ok: true });
  } });
  const get = (js) => JSON.parse(p.evalVm('JSON.stringify(' + js + ')'));
  const rec = () => JSON.parse(fs.readFileSync(recFile, 'utf8'));
  const settle = async () => { await new Promise((r) => setTimeout(r, 1000)); for (let k = 0; k < 60 && p.evalVm('INSP.busy || !!INSP.timer'); k++) await flush(5); await flush(5); };
  const words = (job) => job.cues.map((c) => c[0]);
  const all = async (size) => { p.evalVm("INSP.scope = 'all'; INSP.pend = { size: " + size + ' }; inspApplyAll();'); await settle(); return get('__all[__all.length - 1]'); };
  try {
    await flush(5);
    p.evalVm(`LICENSED = true; reviewOpen = false; globalThis.__jobs = []; globalThis.__all = []; lcDraw = async () => true;
      renderStyledFast = async (job) => { __jobs.push(job); return { out: job.out, t0: 0, duration: 9, spans: [[job.cues[0][1], job.cues[job.cues.length - 1][2]]] }; };
      renderStyled = async (job) => { __all.push(job); return { out: job.out, t0: 0, duration: 9, spans: ${JSON.stringify(SP)} }; };
      noteFileBase('C:/c/${F}', 10); noteFileSpans('C:/c/${F}', ${JSON.stringify(SP)});`);
    await p.evalVm('checkSelectedCaption()');
    // every caption of the video, though 8 captions stand on 4 clips
    assert.deepStrictEqual(words(await all(1.2)), cues.map((c) => c.text), 'none is taken for deleted');
    assert.ok(rec().cues.every((c) => !c.off && !c.part) && !rec().placed.part);
    assert.ok(H.spans[0].spans.length === 4 && H.spans.length === 1);
    // one caption: the others on its clip are drawn with it, held as long as the clip was, and have its look
    p.evalVm("INSP.scope = 'one'; INSP.i = 1; inspSet('size', 1.5);");
    await settle();
    const j = get('__jobs[__jobs.length - 1]');
    assert.deepStrictEqual([words(j), j.hold], [['ነገር', 'ግን', 'ዛሬ'], 2.5]);
    assert.deepStrictEqual(rec().cues.map((c) => (c.look || {}).size || 0), [1.5, 1.5, 1.5, 0, 0, 0, 0, 0]);
    // the editor deletes one clip: exactly its captions stay deleted; Ctrl+Z brings the clip and the captions back
    H.clips = [SP[0], SP[1], SP[3]].map(clip);
    assert.deepStrictEqual(words(await all(1.1)), ['ነገር', 'ግን', 'ዛሬ', 'እኔ', 'ስልክ', 'ብቻ']);
    assert.deepStrictEqual(rec().cues.map((c) => !!c.off), [false, false, false, false, true, true, false, false]);
    H.clips = SP.map(clip);
    assert.strictEqual((await all(1.3)).cues.length, 8, 'its clip is back: so are its captions');
    // Ctrl+Z pressed a few times: the last clips are gone, the one before has the rest of the file behind it
    H.clips = [clip(SP[0]), clip(SP[1]), clip([3.25, 7.6])];
    assert.deepStrictEqual(words(await all(1.35)), cues.map((c) => c.text), 'half undone is not deleted');
    assert.ok(rec().cues[5].end <= 4.01, 'and no caption gets longer: ' + rec().cues[5].end);
    H.clips = SP.map(clip);
    // a clip that does not stand as planned is placed again; when that fails too it is said, and nothing counts as deleted
    H.spans = []; H.bad = [[2]];
    await all(1.4);
    assert.deepStrictEqual(H.spans.map((s) => s.spans.length), [4, 1]);
    assert.deepStrictEqual(H.spans[1].spans, [SP[2]]);
    H.stop = true;
    await all(1.5);
    has(p.evalVm('INSP.els.note.textContent'), 'Could not change it');
    assert.strictEqual(rec().placed.part, true);
    H.stop = false; H.clips = [clip(SP[0])];                      // Premiere stopped after the first clip
    assert.strictEqual((await all(1.5)).cues.length, 8, 'missing after a stop is not deleted');
    assert.ok(!rec().placed.part);
    // another sequence is open: nothing is drawn into it
    const n = get('__all.length'); H.clips = [];
    await all(1.6);
    assert.strictEqual(get('__all.length'), n);
    has(p.evalVm('INSP.els.note.textContent'), 'not in the open sequence');
  } finally { p.close(); try { fs.unlinkSync(recFile); } catch (e) {} }
});
await t('4v6. a caption changed alone stays on screen as long as before (held over a short pause), and old files are cleared only once the editor pauses', async () => {
  const H = { clips: [] };
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/^amh_styledClips/.test(jsx)) return JSON.stringify({ ok: true, clips: H.clips });
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    const F = 'amhstyle_t__bold_F.mov';
    p.evalVm(`localStorage.setItem('amh.styledBase', JSON.stringify({ '${F}': 10 })); noteFileSpans('C:/x/${F}', [[1, 2.5], [2.5, 4]]);`);
    const rec = JSON.stringify({ startSeconds: 10, placed: { prefix: 'amhstyle_t__', track: 2 }, cues: [{ start: 1, end: 2, text: 'a' }, { start: 2.5, end: 4, text: 'b' }] });
    const held = async (i) => p.evalVm('(async () => { const rec = ' + rec + '; const e = await cueOnTimeline(rec, ' + i + '); return heldTo(cueNow(rec.cues[' + i + '], e, 0), e); })()');
    const next = { name: F, track: 2, start: 12.5, end: 14, inPoint: 2.5 };
    H.clips = [{ name: F, track: 2, start: 11, end: 12.5, inPoint: 1 }, next];
    assert.strictEqual(await held(0), 2.5, 'until the next caption starts');
    assert.strictEqual(await held(1), 0, 'nothing to hold: its clip ends with its words');
    H.clips = [{ name: F, track: 2, start: 11, end: 12.2, inPoint: 1 }, next];
    assert.strictEqual(await held(0), 0, 'an end the editor dragged is theirs');
    H.clips = [{ name: F, track: 2, start: 13, end: 14.5, inPoint: 1 }];
    assert.strictEqual(await held(0), 4.5, 'moved by 2 s: the hold moves with it');
    H.clips = [];
    assert.strictEqual(await held(0), 0, 'clip not readable: as its words end');
    // clean-up: one timer, started again by every change
    p.evalVm('cleanOldSoon(); globalThis.__a = CLEAN_OLD_TIMER; cleanOldSoon();');
    assert.ok(p.evalVm('CLEAN_OLD_TIMER && CLEAN_OLD_TIMER !== __a && CLEAN_IDLE_MS >= 8000'));
    p.evalVm('clearTimeout(CLEAN_OLD_TIMER)');
  } finally { p.close(); }
});
await t('4v4. 1.95.66 a caption drawn again keeps the editor\u2019s Effect Controls: the log says so, keyframes left behind get one clear notice', async () => {
  const H = { reply: [] };
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/^amh_overlaySpans/.test(jsx)) return JSON.stringify(H.reply.shift() || { ok: true, placed: 1 });
    return JSON.stringify({ ok: true });
  } });
  try {
    await flush(5);
    const toasts = () => p.els('toasts').children.map((x) => x.children[0].textContent);
    const spans = JSON.stringify(Array.from({ length: 45 }, (_, i) => [i, i + 0.5]));
    const prep = "{ itemName: 'x.mov', track: 2 }";
    // 45 spans = two host calls: the counts add up, one line, no notice
    H.reply = [{ ok: true, placed: 40, keptLook: 2, keyedLook: 0 }, { ok: true, placed: 5, keptLook: 1, keyedLook: 0 }];
    assert.strictEqual(await p.evalVm('placeSpans("C:/x/a.mov", ' + spans + ', 10, ' + prep + ', null, 0, 45)'), 45);
    const lg = () => p.evalVm('logEl.textContent');
    assert.strictEqual(lg().split('were kept on 3 caption(s)').length, 2, 'one line for the whole placement: ' + lg().slice(-200));
    assert.deepStrictEqual(toasts(), []);
    // a keyframed caption: one notice, in Amharic too
    p.evalVm("i18nSetLang('am')");
    H.reply = [{ ok: true, placed: 1, keptLook: 0, keyedLook: 1 }];
    await p.evalVm('placeSpans("C:/x/b.mov", [[0, 1]], 10, ' + prep + ', null, 0, 1)');
    assert.strictEqual(toasts().length, 1);
    assert.ok(/ኪፍሬም/.test(toasts()[0]), toasts()[0]);
    // an older host (no counts): nothing said
    p.evalVm("while ($('toasts').children.length) $('toasts').removeChild($('toasts').children[0]);");
    const before = lg().length;
    H.reply = [{ ok: true, placed: 1 }];
    await p.evalVm('placeSpans("C:/x/c.mov", [[0, 1]], 10, ' + prep + ', null, 0, 1)');
    assert.strictEqual(lg().length, before);
    assert.deepStrictEqual(toasts(), []);
  } finally { p.close(); }
});
await t('4v3. 1.95.65 placing captions again where Premiere hides caption tracks: one clear warning, only the second time, only for that sequence', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const toasts = () => p.els('toasts').children.map((x) => x.children[0].textContent);
    const hidden = (id) => JSON.stringify({ ok: true, placed: true, sequenceID: id, diag: { captionTracks: -1 } });
    assert.strictEqual(p.evalVm('noteCaptionedSequence(' + hidden('seq-A') + ')'), false, 'first time: no warning');
    assert.deepStrictEqual(toasts(), []);
    assert.strictEqual(p.evalVm('noteCaptionedSequence(' + hidden('seq-B') + ')'), false, 'another sequence: no warning');
    assert.strictEqual(p.evalVm('noteCaptionedSequence(' + hidden('seq-A') + ')'), true, 'same sequence again: warned');
    assert.strictEqual(toasts().length, 1);
    assert.ok(/Delete Track/.test(toasts()[0]) && /twice/.test(toasts()[0]), toasts()[0]);
    assert.ok(/Delete Track/.test(p.evalVm('logEl.textContent')), 'the support log keeps it');
    // a Premiere that shows caption tracks replaces the old track itself: no warning
    const visible = JSON.stringify({ ok: true, placed: true, sequenceID: 'seq-A', diag: { captionTracks: 2 } });
    assert.strictEqual(p.evalVm('noteCaptionedSequence(' + visible + ')'), false);
    // no id (older host): nothing stored, no warning
    assert.strictEqual(p.evalVm('noteCaptionedSequence({ ok: true, diag: { captionTracks: -1 } })'), false);
    // Amharic
    p.evalVm("while ($('toasts').children.length) $('toasts').removeChild($('toasts').children[0]); i18nSetLang('am'); noteCaptionedSequence(" + hidden('seq-B') + ');');
    assert.ok(/Delete Track/.test(toasts()[0]) && /ሁለት ጊዜ/.test(toasts()[0]), 'Amharic text: ' + toasts()[0]);
    // the list stays small
    p.evalVm("for (let i = 0; i < 260; i++) noteCaptionedSequence({ sequenceID: 's' + i, diag: { captionTracks: -1 } });");
    assert.strictEqual(Object.keys(JSON.parse(p.evalVm("localStorage.getItem('amh.captionedSeqs')"))).length, 200);
  } finally { p.close(); }
});
await t('4v8. 1.95.146 "2 words" / "2 lines" on a caption too short for it: offered for all captions and said so; the preview shows the short ones together', async () => {
  const p = loadPanel({ realPanel: true });
  const get = (js) => JSON.parse(p.evalVm('JSON.stringify(' + js + ')'));
  try {
    await flush(5);
    p.evalVm(`i18nSetLang('en'); globalThis.__one = 0; globalThis.__say = ''; edCard = () => true; inspRefresh = () => {}; lcDraw = async () => true; inspSchedule = () => { __one++; }; inspNote = (m) => { __say = m; };
      globalThis.__set = (texts) => { __one = 0; __say = ''; INSP.scope = 'one'; INSP.pend = null; INSP.hist = []; INSP.i = 1;
        INSP.rec = { placed: { style: 'kgold', opts: {} }, cues: texts.map((x, i) => ({ start: i * 0.5, end: i * 0.5 + 0.45, text: x })) }; };`);
    for (const [k, v] of [['words', 2], ['words', 3], ['lines', 2]]) {
      p.evalVm(`__set(['አንድ', 'ሁለት', 'ሶስት']); inspSet('${k}', ${v})`);
      assert.deepStrictEqual(get('[INSP.scope, INSP.pend, !!INSP.rec.cues[1].look, __one]'), ['all', { [k]: v }, false, 0], k + ' ' + v + ': for all captions, nothing drawn before Apply');
      assert.match(p.evalVm('__say'), /for all captions\. Press «Apply to all captions»/);
      assert.deepStrictEqual(get('lcWindow(INSP.rec.cues[1]).map((c) => c.text)'), ['ሁለት', 'ሶስት'], 'the preview shows them together');
      p.evalVm('inspUndo()');
      assert.deepStrictEqual(get('[INSP.scope, INSP.pend]'), ['one', null], '↶ takes it back');
    }
    // a caption with enough words, or nothing to go together with: only this caption, as before
    for (const [texts, k, v] of [[['አንድ', 'ሁለት ሶስት አራት', 'አምስት'], 'words', 2], [['አንድ', 'ሁለት ሶስት', 'አራት'], 'lines', 2], [['አንድ', 'ሁለት', 'ሶስት'], 'words', 1], [['አንድ።', 'ሁለት።', 'ሶስት'], 'words', 2]]) {
      p.evalVm(`__set(${JSON.stringify(texts)}); inspSet('${k}', ${v})`);
      assert.deepStrictEqual(get('[INSP.scope, INSP.rec.cues[1].look, __one]'), ['one', { [k]: v }, 1], JSON.stringify(texts) + ' ' + k);
    }
    p.evalVm("__set(['አንድ', 'ሁለት ሶስት አራት', 'አምስት'])");
    assert.strictEqual(p.evalVm('lcWindow(INSP.rec.cues[1]).length'), 1, 'a caption that stands alone is shown alone');
  } finally { p.close(); }
});

await t('4v3. 1.95.122 the one caption editor: a look for one caption or for all, ↶, ‹ ›, and a preview that shows what the timeline shows', async () => {
  const dir = process.env.AMH_CAPTIONS_DIR;
  const recFile = path.join(dir, 'edone_talk.srt.amh.json');
  fs.writeFileSync(recFile, JSON.stringify({ v: 1, at: Date.now() + 5000, srt: path.join(dir, 'edone_talk.srt'), label: 'edone', startSeconds: 10,
    cues: [{ start: 1, end: 2, text: 'አንድ' }, { start: 3, end: 4, text: 'ሁለት' }, { start: 5, end: 6, text: 'ሶስት', look: { text: '#FFC857' } }],
    placed: { mode: 'cut', prefix: 'amhstyle_edone__', track: 3, style: 'probold', opts: { size: 1.2, y: 0.6 }, frame: { width: 1080, height: 1920 } } }));
  const H = { selAt: [], seek: [], sel: { ok: true, name: 'amhstyle_edone__probold_1.mov', start: 11, end: 12 } };
  const p = loadPanel({ realPanel: true, csiRaw: (jsx) => {
    const arg = () => JSON.parse(JSON.parse(jsx.slice(jsx.indexOf('(') + 1, jsx.lastIndexOf(')'))));
    if (/^amh_selectedStyled/.test(jsx)) return H.fail ? '{"ok":false}' : JSON.stringify(H.sel);
    if (/^amharic_getFrame/.test(jsx)) return JSON.stringify({ ok: true, width: 1080, height: 1920, fps: 30 });
    if (/^amh_overlayPrepare/.test(jsx)) return JSON.stringify({ ok: true, itemName: 'x.mov', track: 3, addedTrack: false, replaced: 1 });
    if (/^amh_overlaySpans/.test(jsx)) return JSON.stringify({ ok: true, placed: 1 });
    if (/^amh_selectStyledAt/.test(jsx)) { H.selAt.push(arg()); return JSON.stringify({ ok: true, selected: true }); }
    if (/^amharic_seekPlayhead/.test(jsx)) { H.seek.push(jsx); return '{"ok":true}'; }
    if (/^amh_unusedStyledItems/.test(jsx)) return JSON.stringify({ ok: true, complete: true, items: [], projectPath: '' });
    return JSON.stringify({ ok: true });
  } });
  const bar = () => p.els('selCapBar');
  const find = (pred) => bar()._all().find(pred) || null;
  const byCls = (c) => find((n) => String(n.className).split(/\s+/).includes(c));
  const byText = (x) => find((n) => n.tagName === 'BUTTON' && String(n.textContent).indexOf(x) >= 0);
  const look = (id) => find((n) => n.dataset && n.dataset.style === id);
  const rec = () => JSON.parse(fs.readFileSync(recFile, 'utf8'));
  const get = (js) => JSON.parse(p.evalVm('JSON.stringify(' + js + ')'));
  const settle = async () => { await new Promise((r) => setTimeout(r, 1000)); for (let k = 0; k < 60 && p.evalVm('INSP.busy || !!INSP.timer'); k++) await flush(5); await flush(5); };
  try {
    await flush(5);
    p.evalVm(`LICENSED = true; reviewOpen = false; globalThis.__jobs = []; globalThis.__all = []; lcDraw = async () => true;
      renderStyledFast = async (job) => { __jobs.push(job); return { out: job.out, t0: 0, duration: 1, spans: [[0, 1]] }; };
      renderStyled = async (job) => { __all.push(job); return { out: job.out, t0: 0, duration: 6, spans: [[1, 2], [3, 4], [5, 6]] }; };`);
    await p.evalVm('checkSelectedCaption()');
    has(byCls('insp-at').textContent, '1 / 3');
    assert.ok(look('probold').classList.contains('active'), 'its look is marked');
    // another look, two clicks in all: this caption only, at its place and size
    look('kgold').fire('click');
    assert.strictEqual(p.evalVm('edShown(lcCue()).style'), 'kgold', 'the preview shows it at once, before anything is drawn');
    await settle();
    let j = get('__jobs');
    assert.strictEqual(j.length, 1);
    assert.ok(j[0].style === 'kgold' && j[0].opts.y === 0.6 && j[0].opts.size === 1.2, 'the new look where the caption was, as big as it was: ' + JSON.stringify([j[0].style, j[0].opts.y, j[0].opts.size]));
    assert.strictEqual(rec().cues[0].look.style, 'kgold', 'kept');
    assert.strictEqual(rec().placed.style, 'probold', 'the others keep theirs');
    // Premiere does not answer for a moment: the page stays
    H.fail = true; await p.evalVm('checkSelectedCaption()'); H.fail = false;
    assert.strictEqual(bar().style.display, '', 'never blinks away');
    // the same look for all: one click, then Apply
    byText('All captions').fire('click');
    find((n) => n.id === 'inspApply').fire('click');
    await settle();
    let a = get('__all');
    assert.ok(a.length === 1 && a[0].style === 'kgold' && a[0].cues.length === 3, 'every caption, one drawing, in the new look');
    assert.ok(rec().placed.style === 'kgold' && !rec().cues.some((c) => c.look && (c.look.style || c.look.text)), 'the job has the look now; own colours of the old look are gone');
    assert.strictEqual(p.evalVm('STYLE'), 'kgold', 'the next video starts with it');
    // the timeline's drawing never holds up the preview: two processes
    p.evalVm(`globalThis.__sp = [0, 1].map(() => { const c = { got: [], kill() { c.dead = true; }, stdin: { write(x) { c.got.push(JSON.parse(x)); } } }; return c; });
      DRAW.child = __sp[0]; LC.child = __sp[1]; globalThis.__a = [];
      lcAsk({ op: 'render' }, 60000, DRAW).then((r) => __a.push('drawn')); lcAsk({ cues: [] }).then((r) => __a.push('preview ' + r.ok));`);
    assert.deepStrictEqual(get('__sp.map((c) => c.got.length)'), [1, 1], 'one for the timeline, one for the preview');
    p.evalVm('LC.wait.get(__sp[1].got[0].id)({ ok: true })');
    await flush(3);
    assert.deepStrictEqual(get('__a'), ['preview true'], 'the preview answers while the timeline caption is still being drawn');
    p.evalVm('lcStop()');
    assert.ok(p.evalVm('__sp[1].dead && !__sp[0].dead'), 'closing the preview does not stop a drawing');
    p.evalVm('DRAW.wait.get(__sp[0].got[0].id)({ ok: true })');
    await flush(3);
    assert.strictEqual(p.evalVm('__a.length'), 2);
    p.evalVm('drawStop()');
    assert.ok(p.evalVm('__sp[0].dead && DRAW.child === null'));
    // ↶ gives every caption back exactly what it had
    p.evalVm('inspUndo()');
    await settle();
    a = get('__all');
    assert.ok(a.length === 2 && a[1].style === 'probold' && a[1].opts.size === 1.2, 'all in the old look again');
    assert.deepStrictEqual(rec().cues[2].look, { text: '#FFC857' }, 'the third caption has its own colour back');
    assert.strictEqual(rec().cues[0].look.style, 'kgold', 'and the first its own look');
    p.evalVm('inspUndo()');
    await settle();
    assert.ok(!rec().cues[0].look, '↶ once more: the first caption as it was placed');
    assert.strictEqual(p.evalVm('INSP.hist.length'), 0);
    // › the next caption: selected on the timeline, the playhead on it, the same page
    const root = p.evalVm('INSP.els.body');
    H.selAt.length = 0;
    await p.evalVm('inspGo(1)'); await p.evalVm('inspGo(1)');
    has(byCls('insp-at').textContent, '3 / 3');
    assert.deepStrictEqual([H.selAt[1].rangeStart, H.selAt[1].rangeEnd, H.seek.length], [15, 16, 2]);
    assert.strictEqual(p.evalVm('INSP.els.body'), root, 'the page is not built again (the live picture stays)');
    assert.strictEqual(p.evalVm('edShown(lcCue()).o.text'), '#FFC857', 'the preview has this caption’s own colour');
    assert.strictEqual(await p.evalVm('inspGo(1)'), false, 'not past the last');
    // before Place too: a caption with its own colour is shown with it (it was shown white)
    p.evalVm(`inspClose(); reviewOpen = true; STYLE = 'probold'; reviewCues = [{ start: 0, end: 1, text: 'ሀ' }, { start: 1, end: 2, text: 'ለ', look: { text: '#FFC857' } }];`);
    assert.strictEqual(p.evalVm('edShown(reviewCues[1]).o.text'), '#FFC857');
    assert.strictEqual(p.evalVm('edShown(reviewCues[0]).o.text'), '');
    assert.strictEqual(p.evalVm('lcWindow(reviewCues[0]).length'), 1, 'and never mixed with its neighbours');
  } finally { p.close(); try { fs.unlinkSync(recFile); } catch (e) {} }
});

await t('4v2. 1.95.64 captions moved in Premiere (ripple, nudge, delete): the card finds the right one, draws it where it is now, All keeps deleted ones deleted', async () => {
  const dir = process.env.AMH_CAPTIONS_DIR;
  const recFile = path.join(dir, 'moved_talk.srt.amh.json');
  fs.writeFileSync(recFile, JSON.stringify({ v: 1, at: Date.now() + 5000, srt: path.join(dir, 'moved_talk.srt'), label: 'mv', startSeconds: 10,
    cues: [{ start: 1, end: 2, text: 'ሰላም ውድ', wt: [[1, 1.4], [1.5, 2]] }, { start: 3, end: 4, text: 'ናችሁ' }, { start: 5, end: 6, text: 'እንዴት ናችሁ' }],
    placed: { mode: 'cut', prefix: 'amhstyle_mv__', track: 2, style: 'bold', opts: { size: 1 }, frame: { width: 1920, height: 1080 } } }));
  const F1 = 'amhstyle_mv__bold_1.mov';
  // the editor cut 2 s out before the 2nd caption: the 3rd caption's clip is now at 13 s (placed at 15 s)
  const H = { prep: [], selAt: [], clips: [], sel: { ok: true, name: F1, start: 13, end: 14, inPoint: 4.5 } };
  const p = loadPanel({ realPanel: true, csiRaw: (jsx) => {
    const arg = () => JSON.parse(JSON.parse(jsx.slice(jsx.indexOf('(') + 1, jsx.lastIndexOf(')'))));
    if (/^amh_selectedStyled/.test(jsx)) return JSON.stringify(H.sel);
    if (/^amharic_getFrame/.test(jsx)) return JSON.stringify({ ok: true, width: 1920, height: 1080, fps: 25 });
    if (/^amh_overlayPrepare/.test(jsx)) { H.prep.push(arg()); return JSON.stringify({ ok: true, itemName: 'x.mov', track: 2, addedTrack: false, replaced: 1 }); }
    if (/^amh_overlaySpans/.test(jsx)) return JSON.stringify({ ok: true, placed: 1 });
    if (/^amh_selectStyledAt/.test(jsx)) { H.selAt.push(arg()); return JSON.stringify({ ok: true, selected: true }); }
    if (/^amh_styledClips/.test(jsx)) return JSON.stringify({ ok: true, clips: H.clips.length ? H.clips : [Object.assign({ track: 2 }, H.sel)] });
    if (/^amh_unusedStyledItems/.test(jsx)) return JSON.stringify({ ok: true, complete: true, items: [], projectPath: '' });
    return JSON.stringify({ ok: true });
  } });
  const bar = () => p.els('selCapBar');
  const find = (pred) => bar()._all().find(pred) || null;
  const byId = (id) => find((n) => n.id === id);
  const byText = (t) => find((n) => n.tagName === 'BUTTON' && String(n.textContent).indexOf(t) >= 0);
  const byCls = (c) => find((n) => String(n.className).split(/\s+/).includes(c));
  // 1.95.122 the same sliders and swatches as on the Customize page
  const slide = (k, v) => { const r = find((n) => n.dataset && n.dataset.k === k); r.value = String(v); r.fire('input'); r.fire('change'); };
  const swatch = (k, c) => find((n) => n.dataset && n.dataset.k === k + c);
  const look = (id) => find((n) => n.dataset && n.dataset.style === id);
  const jobs = () => JSON.parse(p.evalVm('JSON.stringify(__jobs)'));
  const rec = () => JSON.parse(fs.readFileSync(recFile, 'utf8'));
  const settle = async () => { await new Promise((r) => setTimeout(r, 1000)); for (let k = 0; k < 60 && p.evalVm('INSP.busy || !!INSP.timer || QFIX.busy'); k++) await flush(5); await flush(5); };
  try {
    await flush(5);
    p.evalVm(`LICENSED = true; reviewOpen = false; globalThis.__jobs = []; globalThis.__all = [];
      renderStyledFast = async (job) => { __jobs.push(job); return { out: job.out, t0: 0, duration: 9, spans: job.cues.map((c) => [c[1], c[2]]) }; };
      renderStyled = async (job) => { __all.push(job); return { out: job.out, t0: 0, duration: 9, spans: job.cues.map((c) => [c[1], c[2]]) }; };
      noteFileBase('C:/caps/${F1}', 10.5);`);
    // the place it was placed is remembered per file
    assert.strictEqual(p.evalVm(`fileBases()['${F1}']`), 10.5);
    assert.strictEqual(p.evalVm(`clipShift(${JSON.stringify(H.sel)})`), -2, 'moved 2 s to the left');
    assert.strictEqual(p.evalVm(`clipShift({ name: 'unknown.mov', start: 13, inPoint: 1 })`), 0, 'a file placed before 1.95.64: not known, not moved');
    assert.strictEqual(p.evalVm(`clipShift({ name: '${F1}', start: 13, inPoint: null })`), 0, 'no in point (older host): not moved');
    await p.evalVm('checkSelectedCaption()');
    assert.strictEqual(bar().style.display, '');
    has(byCls('insp-at').textContent, '3 / 3');
    assert.strictEqual(byId('selCapInput').value, 'እንዴት ናችሁ', 'the moved caption itself, not the one whose old time is there now (ናችሁ)');
    // a text fix: drawn where the caption is now, and the record follows the timeline
    const i1 = byId('selCapInput'); i1.value = 'እንዴት ናችሁ ዛሬ'; i1.fire('keydown', { key: 'Enter', preventDefault() {} });
    await settle();
    let j = jobs();
    assert.strictEqual(j.length, 1);
    assert.deepStrictEqual([j[0].cues[0][0], j[0].cues[0][1], j[0].cues[0][2]], ['እንዴት ናችሁ ዛሬ', 3, 4], 'at 3-4 (10 + 3 = 13 s, where the clip is), not 5-6');
    const pr = H.prep[0];
    assert.ok(pr.rangeStart >= 12.9 && pr.rangeEnd <= 14.1, 'replaces the clip where it is now, never the old place (15 s): ' + JSON.stringify(pr));
    assert.deepStrictEqual([rec().cues[2].start, rec().cues[2].end, rec().cues[2].text], [3, 4, 'እንዴት ናችሁ ዛሬ'], 'the record follows the timeline');
    assert.strictEqual(p.evalVm('INSP.shift'), 0);
    // its new clip (placed at 10 s) is not moved: a size change stays at 3-4
    const F2 = path.basename(j[0].out);
    assert.strictEqual(p.evalVm(`fileBases()['${F2}']`), 10);
    H.sel = { ok: true, name: F2, start: 13, end: 14, inPoint: 3 };
    await p.evalVm('checkSelectedCaption()');
    slide('size', Math.round(p.evalVm('sizeNum(inspShown().o.size)') * 100) + 10);
    await settle();
    j = jobs();
    assert.deepStrictEqual([j[1].cues[0][1], j[1].cues[0][2]], [3, 4]);
    assert.strictEqual(p.evalVm('INSP.i'), 2, 'its new clip is still that caption (its new time is the old time of none other)');
    assert.strictEqual(rec().cues[2].look.size, 1.1);
    const F3 = path.basename(j[1].out);
    assert.strictEqual(rec().cues[2].f, F3, 'drawn again: it keeps its newest file');
    // the editor nudged the 1st caption 0.5 s later and deleted the 2nd caption's clip; then All captions
    H.clips = [{ name: F1, track: 2, start: 11.5, end: 12.5, inPoint: 0.5 }, { name: F3, track: 2, start: 13, end: 14, inPoint: 3 }];
    byText('All captions').fire('click');
    slide('size', Math.round(p.evalVm('sizeNum(inspShown().o.size)') * 100) - 10);
    await settle();
    H.clips[1].name = path.basename(jobs()[jobs().length - 1].out);   // the shown caption's clip was swapped (as in Premiere)
    byId('inspApply').fire('click');                           // 1.95.87 every caption: once, with Apply
    await settle();
    const all = JSON.parse(p.evalVm('JSON.stringify(__all)'));
    assert.strictEqual(all.length, 1);
    assert.deepStrictEqual(all[0].cues.map((c) => [c[0], c[1], c[2]]), [['ሰላም ውድ', 1.5, 2.5], ['እንዴት ናችሁ ዛሬ', 3, 4]],
      'the nudged caption where it is now; the deleted one stays deleted');
    assert.deepStrictEqual(all[0].cues[0][3], [[1.5, 1.9], [2, 2.5]], 'its word times move with it');
    const r2 = rec();
    assert.deepStrictEqual([r2.cues[0].start, r2.cues[0].end], [1.5, 2.5], 'the record follows');
    assert.strictEqual(r2.cues.length, 3, 'nothing is removed from the job itself');
    assert.ok(r2.cues[1].off && !r2.cues[0].f && !r2.cues[2].f, 'the deleted caption is marked; all others share one file again');
    has(p.els('logBox').textContent, 'moved in');
    has(p.els('logBox').textContent, 'stay deleted');
    // a clip that cannot be read (placed by an older version): nothing is called deleted, nothing moves
    H.clips = [{ name: 'amhstyle_mv__bold_0.mov', track: 2, start: 11, end: 12, inPoint: 1 }];
    const s = await p.evalVm('syncFromTimeline(INSP.rec).then((x) => JSON.stringify({ moved: x.moved, gone: x.gone.size }))');
    assert.deepStrictEqual(JSON.parse(s), { moved: 0, gone: 1 }, 'only the caption already known as deleted (unreadable clips never make more)');
  } finally { p.close(); try { fs.unlinkSync(recFile); } catch (e) {} }
});

await t('4w. 1.94.78 automatic update: an installable newer version updates by itself when idle; never mid-job; a lost connection is tried again (1.95.108); ⋯ switches it off', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`globalThis.__upd = 0; updateNow = async () => { __upd++; }; updateOffered = () => true;
      localStorage.setItem(UPDATE_LATEST_KEY, JSON.stringify({ version: '9.9.9', url: 'x' })); localStorage.removeItem(AUTO_UPDATE_KEY);
      saveSettings({ autoUpdate: true }); runInProgress = true;`);
    assert.strictEqual(p.evalVm('autoUpdateSoon(0)'), true, 'scheduled');
    await flush(5);
    assert.strictEqual(p.evalVm('__upd'), 0, 'never while captions are being made');
    p.evalVm('runInProgress = false; clearTimeout(AUTO_UPDATE_TIMER); autoUpdateSoon(0);');
    await flush(5);
    assert.strictEqual(p.evalVm('__upd'), 1, 'idle: it updates by itself');
    // 1.95.108: Premiere closed halfway (nothing came back): tried again, six times at most
    assert.strictEqual(p.evalVm('autoUpdateState("9.9.9").n'), 1);
    assert.strictEqual(p.evalVm('autoUpdateSoon(999999)'), true, 'tried again after an unfinished update');
    p.evalVm("clearTimeout(AUTO_UPDATE_TIMER); saveAutoUpdate({ v: '9.9.9', n: 6 });");
    assert.strictEqual(p.evalVm('autoUpdateSoon(0)'), false, 'six tries: the button offers it after that');
    p.evalVm('localStorage.setItem(AUTO_UPDATE_KEY, JSON.stringify("9.9.9"))');
    assert.strictEqual(p.evalVm('autoUpdateState("9.9.9").n'), 1, "an older version's mark counts as one try");
    // the model download has the line to itself
    p.evalVm('modelChild = {}; __upd = 0; autoUpdateSoon(0);');
    await flush(5);
    assert.strictEqual(p.evalVm('__upd'), 0, 'never beside the model download');
    // why it failed decides: the connection is tried again, a full disk is not
    const fails = async (why, n) => {
      p.evalVm(`modelChild = null; clearTimeout(AUTO_UPDATE_TIMER); saveAutoUpdate({ v: '9.9.9', n: ${n} }); UPDATE_RUN = null;
        updateNow = async () => { UPDATE_WHY = '${why}'; UPDATE_RUN = { state: 'failed', text: '' }; }; autoUpdateSoon(0);`);
      await flush(5);
      const r = p.evalVm('JSON.stringify({ stop: !!autoUpdateState("9.9.9").stop, again: !!AUTO_UPDATE_TIMER })');
      p.evalVm('clearTimeout(AUTO_UPDATE_TIMER); AUTO_UPDATE_TIMER = 0;');
      return JSON.parse(r);
    };
    assert.deepStrictEqual(await fails('net', 0), { stop: false, again: true }, 'no connection: again in a while');
    assert.deepStrictEqual(await fails('locked', 0), { stop: false, again: true });
    assert.deepStrictEqual(await fails('disk', 0), { stop: true, again: false }, 'a full disk: the button');
    assert.deepStrictEqual(await fails('checksum', 0), { stop: false, again: true }, 'a broken file: once more');
    assert.deepStrictEqual(await fails('checksum', 1), { stop: true, again: false }, 'not a third time');
    p.evalVm('UPDATE_RUN = null; UPDATE_WHY = "";');
    // older or the same version: nothing
    p.evalVm("localStorage.removeItem(AUTO_UPDATE_KEY); localStorage.setItem(UPDATE_LATEST_KEY, JSON.stringify({ version: APP_VERSION, url: 'x' }));");
    assert.strictEqual(p.evalVm('autoUpdateSoon(0)'), false, 'up to date: nothing');
    // switched off in the ⋯ menu
    p.evalVm("localStorage.setItem(UPDATE_LATEST_KEY, JSON.stringify({ version: '9.9.10', url: 'x' }));");
    p.els('autoUpdateToggle').fire('click', { preventDefault() {} });
    assert.strictEqual(p.evalVm('autoUpdateOn()'), false);
    assert.match(p.els('autoUpdateToggle').textContent, /off|ጠፍቷል/);
    assert.strictEqual(p.evalVm('autoUpdateSoon(0)'), false, 'off: never by itself');
  } finally { p.close(); }
});

await t('4f4. 1.94.42 live canvas: drawn while Customize is open, sliders redraw as they move (newest wins), failure hides it, close stops it', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`globalThis.__asks = []; globalThis.__renders = []; globalThis.__mr = 0; globalThis.__answer = null;
      lcAsk = async (req) => { __asks.push(req); await new Promise((r) => setTimeout(r, 5)); return __answer || { ok: true, script: 'SCRIPT ' + JSON.stringify(req.opts.size), fonts: ['yebse.ttf'] }; };
      lcRender = async (script, fonts, fr, time) => { __renders.push([script, fonts, time]); __mr++; };
      globalThis.__posts = []; lcPost = (m) => { __posts.push(m); };
      { const st = document.createElement('div'); st.className = 'sc-stage'; $('styleCustom').appendChild(st); }
      LICENSED = true; STYLE_OK = true; STYLE = 'bold'; STYLE_CUSTOM_OPEN = false; reviewOpen = true;
      reviewCues = [{ text: 'ሰላም Amharic', start: 1, end: 3 }, { text: 'ናችሁ', start: 4, end: 5 }]; renderStyleStrip();`);
    assert.strictEqual(p.evalVm('__asks.length'), 0, 'nothing while Customize is closed');
    p.els('styleCustomToggle').fire('click');
    await flush(10);
    assert.ok(p.evalVm('__asks.length') >= 1, 'opening Customize draws');
    const first = JSON.parse(p.evalVm('JSON.stringify(__asks[0])'));
    assert.deepStrictEqual(first.cues, [['ሰላም Amharic', 1, 3]], 'the caption shown');
    assert.strictEqual(first.style, 'bold');
    assert.ok(p.evalVm('__mr') >= 1, 'drawn at a moment of the caption');
    const stage = p.evalVm("$('styleCustom').querySelector('.sc-stage')");
    assert.ok(stage && stage.style.display !== 'none', 'the canvas is shown');
    // 1.94.53: drawn in a frame from this computer's server (the panel's own policy blocks the renderer's scripts)
    assert.ok(p.evalVm("!!LC.frame && LC.frame.tagName === 'IFRAME' && /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/c\\/live\\.html$/.test(LC.frame.src)"), 'the renderer page');
    assert.ok(p.evalVm('typeof __renders[0][2] === "number"'), 'drawn at a moment of the caption');
    // 1.94.65 (owner: 'it shows one word - let us see the movement'): the caption then plays in a loop
    const play = JSON.parse(p.evalVm("JSON.stringify(__posts.filter((m) => m.type === 'play').pop() || null)"));
    assert.ok(play, 'the motion plays after a drawing');
    // 1.94.66 (owner: 'it blinks'): only the caption itself, its finished look held - no empty gap
    assert.deepStrictEqual([play.cs, play.ce, play.hold, play.from, play.to], [1, 3, 0.6, undefined, undefined], 'the caption (the next one ends past 3.5 s), then a hold');
    // 1.94.67 (watched in Premiere: one-word captions, 0.05 s each, blinked): the next words play too
    { const w = JSON.parse(p.evalVm(`(() => { const words = []; for (let k = 0; k < 20; k++) words.push({ text: 'w' + k, start: 0.3 * k, end: 0.3 * k + 0.1 });
        return JSON.stringify([lcWindow(words[0]).length, lcWindow(words[5]).map((c) => c.text)]); })()`));
      assert.strictEqual(w[0], 1, 'a caption that is not in the list: itself');
      p.evalVm(`globalThis.__words = []; for (let k = 0; k < 20; k++) __words.push({ text: 'w' + k, start: 0.3 * k, end: 0.3 * k + 0.1 }); reviewCues = __words;`);
      const win = JSON.parse(p.evalVm('JSON.stringify(lcWindow(reviewCues[5]).map((c) => c.text))'));
      assert.deepStrictEqual(win, ['w5', 'w6', 'w7', 'w8', 'w9', 'w10', 'w11', 'w12', 'w13', 'w14', 'w15', 'w16'], 'the word and the next ones: up to 3.5 s, 12 at most');
      const tail = JSON.parse(p.evalVm('JSON.stringify(lcWindow(reviewCues[18]).map((c) => c.text))'));
      assert.deepStrictEqual(tail, ['w18', 'w19'], 'near the end: what is left');
      p.evalVm("reviewCues = [{ text: 'ሰላም Amharic', start: 1, end: 3 }, { text: 'ናችሁ', start: 4, end: 5 }];"); }
    { const page = p.evalVm('LC_PAGE');
      assert.ok(!/visibility/.test(page), 'the canvas is never hidden (that blinked)');
      assert.ok(/play\.ce - 0\.02/.test(page) && /opacity/.test(page), 'the hold draws the finished caption; a short fade between rounds'); }
    // the size slider: drawn while it moves, not saved until let go; the newest value wins
    p.evalVm("STYLE_SECTION = 'text'; renderStyleCustom();");
    await flush(10);
    const find = (n, test) => { if (test(n)) return n; for (const c of (n.children || [])) { const x = find(c, test); if (x) return x; } return null; };
    const size = find(p.els('styleOpts'), (n) => n.className === 'cc-range');
    const before = p.evalVm('__asks.length');
    for (const v of [70, 90, 110, 130, 150]) { size.value = String(v); size.fire('input'); }
    await flush(20);
    const asks = JSON.parse(p.evalVm('JSON.stringify(__asks.slice(' + before + '))'));
    assert.ok(asks.length >= 2 && asks.length <= 3, 'five moves, at most three drawings (newest wins): ' + asks.length);
    assert.strictEqual(asks[asks.length - 1].opts.size, 1.5, 'the last position is what is drawn');
    assert.strictEqual(p.evalVm('styleOpts("bold").size'), 'm', 'not saved while moving');
    size.fire('change');
    assert.strictEqual(p.evalVm('styleOpts("bold").size'), 1.5, 'saved when let go');
    // a caption clicked in the list: the canvas shows that one
    p.evalVm('LC.i = 1; lcDraw();');
    await flush(10);
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(__asks[__asks.length - 1].cues)')), [['ናችሁ', 4, 5]]);
    // the renderer fails: the canvas goes, Customize still works
    await flush(20);                       // the drawing before has finished
    const asksBefore = p.evalVm('__asks.length');
    p.evalVm("__answer = { ok: false, error: 'no WebAssembly here' }; lcDraw();");
    for (let k = 0; k < 100 && !p.evalVm('LC.failed'); k++) await flush(5);     // both tries done (a busy PC is slower)
    assert.match(p.evalVm('LC.failed'), /WebAssembly/);
    assert.strictEqual(p.evalVm('__asks.length') - asksBefore, 2, '1.94.73: one more try with a fresh renderer before giving up');
    assert.strictEqual(p.evalVm("$('styleCustom').querySelector('.sc-stage').style.display"), 'none', 'hidden on failure');
    const n = p.evalVm('__asks.length');
    p.evalVm('renderStyleCustom();');
    await flush(5);
    assert.strictEqual(p.evalVm('__asks.length'), n, 'not tried again in this session');
    // switched off: never drawn; closing the review stops the style process
    p.evalVm("LC.failed = ''; saveSettings({ liveCanvas: false }); lcDraw();");
    await flush(5);
    assert.strictEqual(p.evalVm('__asks.length'), n, 'liveCanvas false: never');
    p.evalVm("globalThis.__killed = 0; LC.child = { kill() { __killed++; } }; closeReview(true);");
    assert.strictEqual(p.evalVm('__killed'), 1, 'the style process is stopped');
    assert.strictEqual(p.evalVm('LC.child'), null);
  } finally { p.close(); }
});

await t('4f9. 1.94.62 styled captions carry the engine\'s word times (the highlight follows the voice)', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(3);
    const rows = p.evalVm(`JSON.stringify(styleCues([{ text: 'ሰላም ~ውድ~ ሁሉ', start: 0, end: 2, wt: [[0, 0.5], [0.6, 1], [1.1, 2]] }, { text: 'ብቻ', start: 2, end: 3 }, { text: '  ', start: 3, end: 4 }]))`);
    assert.deepStrictEqual(JSON.parse(rows), [['ሰላም ውድ ሁሉ', 0, 2, [[0, 0.5], [0.6, 1], [1.1, 2]]], ['ብቻ', 2, 3]]);
  } finally { p.close(); }
});

await t('4f8. 1.94.59 spelling hints: a probably misspelled word is underlined, joins Check words with the hint first, and "Correct" keeps it', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`AMH_DICT_TEXT = 'ቤተሰብ\\t50\\nሰላም\\t80\\nሁሉ\\t90\\nነው\\t99'; AMH_DICT = dictFromText(AMH_DICT_TEXT); AMH_SPELL = spellIndex(AMH_DICT_TEXT, 5);
      saveSettings({ spellOk: [] }); LICENSED = true; reviewOpen = true; if (!$('reviewList').parentNode) $('review').appendChild($('reviewList'));
      reviewCues = [{ text: 'ሰላም ሁሉ', start: 0, end: 2 }, { text: 'ሰላም ነው', start: 2, end: 4 }]; renderReview();`);
    const marks = (i) => p.els('reviewList').children[i].querySelector('.hl-back').children.filter((n) => n.tagName === 'MARK' || n.tagName === 'mark');
    const typeIn = (i, v) => { const ta = p.els('reviewList').children[i].querySelector('textarea'); ta.value = v; ta.fire('input'); };
    // the engine's own words are never underlined - only what the editor types
    p.evalVm(`reviewCues[1].text = 'ሰላም ቤተስብ'; renderReview();`);
    assert.strictEqual(marks(1).filter((m) => m.className === 'spell').length, 0, 'not typed: not judged');
    p.evalVm(`reviewCues[1].text = 'ሰላም ነው'; renderReview();`);
    typeIn(0, 'ሰላም ቤተስብ ሁሉ');
    const sp = marks(0).filter((m) => m.className === 'spell');
    assert.strictEqual(sp.length, 1, 'one word underlined');
    assert.strictEqual(sp[0].textContent, 'ቤተስብ');
    assert.strictEqual(marks(1).length, 0, 'a clean caption: nothing');
    assert.strictEqual(p.evalVm('reviewDoubtCount()'), 1, 'counted in Text · ⚠ N');
    // an orange (doubtful) word is not marked twice
    p.evalVm(`reviewCues[0].doubt = ['ቤተስብ']; renderReview();`);
    assert.strictEqual(marks(0).filter((m) => m.className === 'spell').length, 0);
    assert.strictEqual(p.evalVm('reviewDoubtCount()'), 1);
    p.evalVm(`reviewCues[0].doubt = []; renderReview(); startPanelCheck();`);
    const card = p.els('reviewList').parentNode.children.find((c) => c.id === 'chkCard');   // made at run time
    assert.ok(card, 'the check card opens');
    const sug = card.children.find((c) => c.className === 'chk-sug');
    assert.ok(sug && sug.children[0].textContent === 'ቤተሰብ', 'the hint is the first suggestion');
    // "Correct" (Enter on the word as it is): kept as a right word, no longer underlined
    const okb = card.querySelector('.chk-okb');
    okb.fire('click');
    assert.ok(p.evalVm("(loadSettings().spellOk || []).indexOf('ቤተስብ') >= 0"), 'remembered');
    assert.strictEqual(marks(0).filter((m) => m.className === 'spell').length, 0, 'not underlined any more');
    assert.strictEqual(p.evalVm('reviewDoubtCount()'), 0);
    // a fix from the suggestion: the right word goes in
    p.evalVm(`stopPanelCheck(); saveSettings({ spellOk: [] }); renderReview();`);
    typeIn(1, 'ሰላም ቤተስብም');
    assert.strictEqual(marks(1).filter((m) => m.className === 'spell').length, 1, 'typed with an ending: underlined');
    assert.strictEqual(p.evalVm("spellCheck('ቤተስብም', AMH_SPELL, spellOkMap()).suggest"), 'ቤተሰብም', 'the hint keeps the ending of the word');
    // settings.spellHints = false: nothing underlined
    p.evalVm(`saveSettings({ spellHints: false }); AMH_SPELL = null; renderReview();`);
    assert.strictEqual(marks(1).filter((m) => m.className === 'spell').length, 0);
    p.evalVm(`saveSettings({ spellHints: true });`);
  } finally { p.close(); }
});

await t('4f7. 1.94.58 the style names in Amharic: every look has one, the chips show it, English stays English', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    const ids = p.evalVm('Object.keys(STYLE_NAMES).concat(Object.keys(TEMPLATE_NAMES))');
    const missing = ids.filter((id) => !/[\u1200-\u137F]/.test(p.evalVm('STYLE_NAMES_AM[' + JSON.stringify(id) + '] || ""')));
    assert.strictEqual(missing.length, 0, 'every look has an Amharic name: ' + JSON.stringify(missing.slice(0, 8)));
    assert.ok(ids.length >= 55, String(ids.length)); // 1.94.84: 18 styles + 37 one-line looks (8 stacked looks removed)
    p.evalVm("i18nSetLang('am')");
    assert.strictEqual(p.evalVm("styleLabel('karaoke')"), 'ካራኦኬ');
    assert.strictEqual(p.evalVm("styleLabel('goldbox')"), 'የወርቅ ሳጥን');
    p.evalVm('LICENSED = true; STYLE_OK = true; STYLE = "bold"; reviewOpen = true; reviewCues = [{ text: "አንድ", start: 0, end: 1 }]; renderStyleStrip();');
    const chipText = (id) => { const b = p.els('styleChips').children.find((c) => c.dataset.style === id && !c.dataset.my); return b && b.children.find((x) => x.tagName === 'SPAN' || x.tagName === 'span').textContent; };
    assert.strictEqual(chipText('procinema'), 'ሲኒማ', 'the chip shows the Amharic name');
    p.evalVm("i18nSetLang('en'); renderStyleStrip();");
    assert.strictEqual(p.evalVm("styleLabel('goldbox')"), 'Gold Box', 'English: as before');
    assert.strictEqual(chipText('procinema'), 'Cinema');
    assert.strictEqual(p.evalVm("styleLabel('nosuch')"), 'nosuch');
    p.evalVm("i18nSetLang('am')");
  } finally { p.close(); }
});

await t('4f6. 1.94.54 the Customize page: Customize takes the whole panel, ‹ › shows another caption, ← Captions and Escape go back', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`globalThis.__draws = 0; lcDraw = async () => { __draws++; return true; };
      { const st = document.createElement('div'); st.className = 'sc-stage'; $('styleCustom').appendChild(st); }
      LICENSED = true; STYLE_OK = true; STYLE = 'bold'; STYLE_CUSTOM_OPEN = false; reviewOpen = true;
      reviewCues = [{ text: 'አንድ', start: 0, end: 1 }, { text: 'ሁለት', start: 1, end: 2 }, { text: 'ሶስት', start: 2, end: 3 }]; LC.i = 0; renderStyleStrip();`);
    const page = () => p.els('review').classList.contains('customizing');
    assert.strictEqual(page(), false, 'the captions while Customize is closed');
    p.els('styleCustomToggle').fire('click');
    assert.strictEqual(page(), true, 'Customize opens the page');
    assert.strictEqual(p.els('customAt').textContent, '1 / 3');
    assert.strictEqual(p.els('customPrev').disabled, true);
    p.els('customNext').fire('click');
    p.els('customNext').fire('click');
    assert.strictEqual(p.evalVm('LC.i'), 2, '› shows the next caption');
    assert.strictEqual(p.els('customAt').textContent, '3 / 3');
    assert.strictEqual(p.els('customNext').disabled, true, 'not past the last');
    assert.ok(p.evalVm('__draws') >= 2, 'drawn again for it');
    p.els('customBack').fire('click');
    assert.strictEqual(page(), false, '← Captions goes back');
    assert.strictEqual(p.evalVm('STYLE_CUSTOM_OPEN'), false);
    p.els('styleCustomToggle').fire('click');
    assert.strictEqual(page(), true);
    p.evalVm(`document._listeners.keydown.forEach((f) => f({ key: 'Escape', preventDefault() {}, stopPropagation() {} }))`);
    assert.strictEqual(page(), false, 'Escape goes back to the captions');
    assert.strictEqual(p.evalVm('reviewOpen'), true, 'and does not close the review');
    p.els('styleCustomToggle').fire('click');
    p.evalVm('closeReview(true)');
    assert.strictEqual(page(), false, 'never left on after the review closes');
  } finally { p.close(); }
});

await t('4f6f. 1.94.96 the license card: prices at a glance, the code box opens on request', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    const f = p.els('licenseKeyField');
    f.classList.add('lk-folded');   // as in index.html (the shim has no markup classes)
    p.els('licenseKeyOpen').fire('click');
    assert.ok(!f.classList.contains('lk-folded'), 'I have an activation code opens it');
  } finally { p.close(); }
});

await t('4f6e. 1.94.95 the style section folds on a short panel; the editor\'s own choice wins', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    const folded = (h, open) => p.evalVm(`window.innerHeight = ${h}; saveSettings({ styleOpen: ${open === undefined ? 'undefined' : open} }); styleFolded()`);
    assert.strictEqual(folded(520), true, 'short panel: folded');
    assert.strictEqual(folded(900), false, 'tall panel: open');
    assert.strictEqual(folded(520, true), false, 'opened by the editor: stays open');
    assert.strictEqual(folded(900, false), true, 'folded by the editor: stays folded');
  } finally { p.close(); }
});

await t('4f6d. 1.94.94 clean-up: no "Text ✓" with nothing to check (See all styles in the title line: checked in the real panel)', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`reviewOpen = true; reviewCues = [{ text: 'አንድ ሁለት', start: 0, end: 1 }]; reviewDoubtCount = () => 0; syncReviewSteps();`);
    assert.strictEqual(p.els('stepText').style.display, 'none', 'nothing to check: no chip');
    p.evalVm(`reviewDoubtCount = () => 3; syncReviewSteps();`);
    assert.notStrictEqual(p.els('stepText').style.display, 'none');
    assert.strictEqual(p.els('stepText').textContent, '⚠ 3 words to check');
    p.evalVm('STYLE_OK = true; STYLE_MORE = false; renderStyleStrip();');   // the move into the title line: checked in the real panel (the shim has no .style-head)
  } finally { p.close(); }
});

await t('4f6c. 1.94.92 a click into a caption never plays sound; the play button plays it', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    p.evalVm(`globalThis.__h = []; hearFrom = (i, c) => { __h.push([i, c]); };
      reviewOpen = true; reviewCues = [{ text: 'አንድ ሁለት', start: 0, end: 1 }, { text: 'ሶስት አራት', start: 1, end: 2 }]; renderReview();`);
    const rows = p.els('reviewList').children;
    const ta = rows[1].querySelector('textarea');
    ta.selectionStart = ta.selectionEnd = 3;
    ta.fire('click');
    assert.strictEqual(p.evalVm('__h.length'), 0, 'no sound on a click into the text');
    const play = rows[1].querySelector('.row-play');
    assert.ok(play, 'each caption has a play button');
    play.fire('click');
    assert.strictEqual(p.evalVm('JSON.stringify(__h)'), '[[1,0]]', 'it plays this caption from its start');
  } finally { p.close(); }
});

await t('4f6b. 1.94.91 Escape in the Studio never closes the project (the panel still discards the review)', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    const esc = () => p.evalVm(`document._listeners.keydown.forEach((f) => f({ key: 'Escape', target: document.body, preventDefault() {}, stopPropagation() {} }))`);
    p.evalVm(`reviewOpen = true; reviewPlacing = false; REVIEW_LIVE = false; window.__amhApp = {};`);
    esc();
    assert.strictEqual(p.evalVm('reviewOpen'), true, 'the Studio: the project stays open');
    p.evalVm(`delete window.__amhApp;`);
    esc();
    assert.strictEqual(p.evalVm('reviewOpen'), false, 'Premiere: Escape still discards the review');
  } finally { p.close(); }
});

await t('4f5. 1.94.42 the live canvas file server: JASSUB from this install only, CORS for the worker, never outside its folder', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(5);
    const base = await p.evalVm('lcHttp()');
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/$/, 'this computer only');
    const get = (u) => new Promise((resolve) => require('http').get(base + u, (res) => {
      let n = 0; res.on('data', (c) => { n += c.length; }); res.on('end', () => resolve({ code: res.statusCode, cors: res.headers['access-control-allow-origin'], type: res.headers['content-type'], n }));
    }).on('error', () => resolve({ code: 0 })));
    const js = await get('v/jassub/dist/jassub.js');
    assert.ok(js.code === 200 && js.cors === '*' && /javascript/.test(js.type) && js.n > 1000, JSON.stringify(js));
    const wasm = await get('v/jassub/dist/wasm/jassub-worker.wasm');
    assert.ok(wasm.code === 200 && wasm.type === 'application/wasm', JSON.stringify(wasm));
    assert.strictEqual((await get('v/..%2F..%2Fpanel%2Fjs%2Fmain.js')).code, 404, 'no way out of the folder');
    assert.strictEqual((await get('v/../../panel/js/main.js')).code, 404);
    assert.strictEqual((await get('v/jassub/NOTICE.txt')).code, 404, 'only scripts, WebAssembly and fonts');
    assert.strictEqual((await get('x/anything.js')).code, 404);
    // 1.94.53 the renderer page and the stills of the footage
    const page = await new Promise((resolve) => require('http').get(base + 'c/live.html', (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ code: res.statusCode, type: res.headers['content-type'], b }));
    }));
    assert.ok(page.code === 200 && /text\/html/.test(page.type), JSON.stringify(page.code));
    assert.match(page.b, /import\('\/v\/jassub\/dist\/jassub\.js'\)/, 'JASSUB from the same server');
    assert.match(page.b, /color-scheme" content="dark"/, 'a dark frame (no white backdrop)');
    assert.match(page.b, /e\.source !== parent/, 'only the panel can ask it to draw');
    const still = path.join(os.tmpdir(), 'amh_lcframe_424242.jpg');
    fs.writeFileSync(still, 'jpg');
    try {
      const s = await get('s/amh_lcframe_424242.jpg');
      assert.ok(s.code === 200 && s.type === 'image/jpeg', JSON.stringify(s));
      assert.strictEqual((await get('s/other.jpg')).code, 404, 'only our own stills');
      assert.strictEqual((await get('s/..%2Famh_lcframe_424242.jpg')).code, 404);
      assert.strictEqual((await get('s/amh_lcframe_1.png')).code, 404);
    } finally { try { fs.unlinkSync(still); } catch (e) {} }
    p.evalVm('LC.http.close(); LC.http = null; LC.base = ""; LC.httpP = null;');
  } finally { p.close(); }
});

await t('4r. 1.94.43 write it in English: names fixed in green on review open, memory wins, forget keeps it Amharic, off = none', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const tmp = path.join(os.tmpdir(), 'amh_en_' + Date.now() + '.srt');
    fs.writeFileSync(tmp, '1\n00:00:01,000 --> 00:00:03,000\nዛሬ በዩቲዩብ እና ቲክ ቶክ ላይ\n\n2\n00:00:03,500 --> 00:00:05,000\nፕሪሚየር ፕሮ ቪዲዮ\n');
    p.evalVm(`fixStorePath = () => ${JSON.stringify(path.join(os.tmpdir(), 'amh_en_fix_' + Date.now() + '.json'))}; saveSettings({ englishWords: true });`);
    const open = async () => { p.evalVm("lastCues = [{ start: 1, end: 3, text: 'ዛሬ በዩቲዩብ እና ቲክ ቶክ ላይ' }, { start: 3.5, end: 5, text: 'ፕሪሚየር ፕሮ ቪዲዮ' }];"); await p.evalVm('openReview(' + JSON.stringify(tmp) + ', "talk.mp4", 0, {})'); };
    await open();
    const texts = () => JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))'));
    assert.deepStrictEqual(texts(), ['ዛሬ በYouTube እና TikTok ላይ', 'Premiere Pro ቪዲዮ'], 'names in English, ቪዲዮ kept');
    assert.ok(p.evalVm('reviewCues[0]._fixed.indexOf("በYouTube") >= 0'), 'marked green like a memory fix');
    // the editor's own rule wins over the list
    p.evalVm(`(() => { const st = loadFixStore(); rememberFix(st, 'ቲክ ቶክ', 'ቲክቶክ', true); saveFixStore(st); })()`);
    p.evalVm('closeReview(true)');
    await open();
    assert.strictEqual(texts()[0], 'ዛሬ በYouTube እና ቲክቶክ ላይ', 'memory wins');
    // forget a built-in name: put back everywhere, and not changed again
    p.evalVm(`putBackWord(reviewCues[0], 'በYouTube', 'በዩቲዩብ', true, '')`);
    assert.strictEqual(texts()[0], 'ዛሬ በዩቲዩብ እና ቲክቶክ ላይ');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(loadFixStore().noEnglish)')), ['ዩቲዩብ']);
    p.evalVm('closeReview(true)');
    await open();
    assert.strictEqual(texts()[0], 'ዛሬ በዩቲዩብ እና ቲክቶክ ላይ', 'forgotten for good');
    assert.strictEqual(texts()[1], 'Premiere Pro ቪዲዮ', 'the other names still in English');
    // switched off: nothing from the list
    p.evalVm('closeReview(true); saveSettings({ englishWords: false });');
    await open();
    assert.strictEqual(texts()[1], 'ፕሪሚየር ፕሮ ቪዲዮ', 'off: the engine\'s Amharic letters');
    p.evalVm('closeReview(true)');
  } finally { p.close(); }
});

await t('4s. 1.94.44 V3 renew: 3 days before a timed license ends, an ended one says so (never the trial screen), Renew follows the purchase, a key renewed in the bot is picked up', async () => {
  let licState = 'none', NEWKEY = '', validate = () => ({ valid: true, expiry: '00000000', token: 'v1.x.' + '0'.repeat(128) });
  const f = async (u, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null;
    if (u.includes('/api/license')) return { ok: true, json: async () => (licState === 'approved' ? { status: 'approved', key: NEWKEY } : { status: licState }) };
    if (u.includes('/api/validate')) return { ok: true, json: async () => validate(body) };
    if (u.includes('/api/trial')) return { ok: true, json: async () => ({ used: 0 }) };
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const ymd = (days) => { const d = new Date(Date.now() + days * 86400000); return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0'); };
  const canon = (k) => String(k || '').replace(/^amh/i, '').replace(/[\s-]+/g, '').toLowerCase();
  const tok = 'v1.x.' + '0'.repeat(128);
  const p = loadPanel({ fetch: f });
  try {
    await flush(5);
    // a key whose expiry day is the day after tomorrow: today and tomorrow left
    const lic = async (exp, extra) => {
      const key = mkKey(p.mid, exp, '0123456789abcdef');
      p.evalVm(`verifyLicenseToken = async () => ({ ok: true, expiry: ${JSON.stringify(exp)} });
        setLicense(Object.assign({ key: ${JSON.stringify(key)}, valid: true, expiry: ${JSON.stringify(exp)}, token: 'tok' }, ${JSON.stringify(extra || {})}));`);
      await p.evalVm('assessLicense()');
      p.evalVm('updateLicenseUI()');
      return key;
    };
    await lic(ymd(10));
    assert.strictEqual(p.els('renewBox').style.display, 'none', '10 days left: nothing');
    const oldKey = await lic(ymd(2));
    assert.strictEqual(p.els('renewBox').style.display, 'block', 'two days left: the box');
    assert.strictEqual(p.els('renewTitle').textContent, '⏳ Your license ends on ' + p.evalVm(`lastLicenseDay(${JSON.stringify(ymd(2))})`) + ' — 2 days left');
    has(p.els('renewSub').textContent, '1 year (the lowest price per month)');   // 1.94.70: yearly, not Forever
    assert.strictEqual(p.evalVm('$("runBtn").disabled'), false, 'still works');
    await lic(ymd(1));
    assert.strictEqual(p.els('renewTitle').textContent, '⏳ Today is the last day of your license');
    await lic('00000000');
    assert.strictEqual(p.els('renewBox').style.display, 'none', 'Forever: never');
    // Renew while still licensed: the bot link with this computer, followed until the new key arrives
    await lic(ymd(2));
    p.evalVm('var __opened = null; cep.util.openURLInDefaultBrowser = (u) => { __opened = u; };');
    p.els('renewBtn').fire('click', { preventDefault() {} });
    await flush(20);
    const pend = JSON.parse(p.storage.getItem('amh.pendingBuy'));
    assert.ok(pend && pend.renew, 'a renew purchase is kept');
    assert.strictEqual(p.evalVm('__opened'), 'https://t.me/AmharicCaptionsBot?start=m_' + p.mid + '_' + pend.nonce, 'the bot on this computer');
    has(p.els('renewNote').textContent, 'send the screenshot', 'the renew box says what to do');
    assert.ok(p.storage.getItem('amh.pendingBuy'), 'not dropped because the panel is still licensed');
    NEWKEY = mkKey(p.mid, '00000000', 'fedcba9876543210');
    licState = 'approved';
    p.evalVm('verifyLicenseToken = async () => ({ ok: true, expiry: "00000000" });');
    await p.evalVm('checkPendingBuy()');
    await flush(40);
    assert.strictEqual(canon(p.evalVm('getLicense().key')), canon(NEWKEY), 'the new key is in');
    assert.strictEqual(p.storage.getItem('amh.pendingBuy'), null, 'purchase done');
    assert.strictEqual(p.els('renewBox').style.display, 'none', 'Forever now: the box goes');

    // ended (the lease cleared, the key kept): it says so - not "free minutes used up"
    const past = ymd(-3);
    const endedKey = mkKey(p.mid, past, '00112233445566aa');
    p.evalVm(`setLicense({ key: ${JSON.stringify(endedKey)}, valid: false, expiry: ${JSON.stringify(past)}, token: null });
      TRIAL_MIN = { status: 'used', seconds_left: 0, seconds_total: 1200, minutes: 20 };`);
    await p.evalVm('assessLicense()');
    p.evalVm('updateLicenseUI()');
    assert.strictEqual(p.evalVm('LICENSED'), false);
    assert.strictEqual(p.els('renewBox').style.display, 'block');
    assert.strictEqual(p.els('renewTitle').textContent, '⌛ Your license ended on ' + p.evalVm(`lastLicenseDay(${JSON.stringify(past)})`));
    assert.strictEqual(p.els('trialBanner').style.display, 'none', 'not the free-trial banner');
    // an expired lease (token still there) ends the same way, never silently
    p.evalVm(`verifyLicenseToken = async () => ({ ok: false, error: 'License expired on ' + ${JSON.stringify(past.slice(0, 4) + '-' + past.slice(4, 6) + '-' + past.slice(6))} });
      setLicense({ key: ${JSON.stringify(endedKey)}, valid: true, expiry: ${JSON.stringify(past)}, token: 'tok' });`);
    await p.evalVm('assessLicense()');
    assert.ok(p.evalVm('LICENSE_ENDED'), 'expired lease -> ended');
    assert.strictEqual(p.evalVm('getLicense().key'), endedKey, 'the key is kept for the renewal check');
    // renewed in the bot (no panel purchase): the next check, 10 minutes on, brings the new key
    const later = ymd(30);
    const botKey = mkKey(p.mid, later, '99887766554433aa');
    validate = (b) => (canon(b.key) === canon(endedKey) ? { valid: true, expiry: later, key: botKey, token: tok } : { valid: false });
    p.evalVm(`verifyLicenseToken = async () => ({ ok: true, expiry: ${JSON.stringify(later)} });`);
    p.storage.setItem('amh.license.lastCheck', String(Date.now() - 11 * 60000));
    await p.evalVm('revalidateLicenseOnline()');
    await flush(10);
    assert.strictEqual(p.evalVm('LICENSED'), true, 'unlocked without pasting');
    assert.strictEqual(canon(p.evalVm('getLicense().key')), canon(botKey), 'the renewed key stored');
    assert.strictEqual(p.els('renewBox').style.display, 'none');
    has(p.evalVm('$("logBox").textContent'), 'Renewed license picked up');
    // the bug it fixes: a renewed key used to be answered "not valid" -> license deleted
    validate = () => ({ valid: false, reason: 'revoked' });
    await p.evalVm('revalidateLicenseOnline(true)');
    assert.strictEqual(p.evalVm('LICENSED'), false);
    assert.strictEqual(p.evalVm('LICENSE_ENDED'), '', 'a revoked license is not "ended - renew"');
    assert.strictEqual(p.els('renewBox').style.display, 'none');
  } finally { p.close(); }
});

await t('4m. 1.91 ✂ a whole caption in one click; Shift+✂ = every caption in between; ✂ again keeps them', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    p.evalVm(`reviewCues = [{ text: 'ሀ ለ', start: 0, end: 1 }, { text: 'መ ረ', start: 1, end: 2 }, { text: 'ሰ ቀ', start: 2, end: 3 }, { text: 'በ ተ', start: 3, end: 4 }];
      renderReview = () => {}; schedulePreview = () => {}; WHOLE_LAST = -1;`);
    p.evalVm('toggleWholeCut(0, false)');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))')), ['~ሀ ለ~', 'መ ረ', 'ሰ ቀ', 'በ ተ'], 'one click: the whole caption');
    p.evalVm('toggleWholeCut(2, true)');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))')), ['~ሀ ለ~', '~መ ረ~', '~ሰ ቀ~', 'በ ተ'], 'Shift: every caption from the last ✂ to here');
    p.evalVm('toggleWholeCut(1, true)');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))')), ['~ሀ ለ~', 'መ ረ', 'ሰ ቀ', 'በ ተ'], 'Shift on a struck one: keeps them again');
    // words struck inside a caption become part of the whole cut, no double marks
    p.evalVm(`reviewCues[3].text = 'በ ~ተ~'; toggleWholeCut(3, false);`);
    assert.strictEqual(p.evalVm('reviewCues[3].text'), '~በ ተ~');
    assert.strictEqual(p.evalVm('findTextCuts(reviewCues).length'), 2, 'two cuts: caption 1 and caption 4');
  } finally { p.close(); }
});

await t('4k. 1.80.1 the program and the engine always mean the same computer: a wrong ID is caught before charging', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const file = p.evalVm('machineFilePath()');
    const mid = p.evalVm('MACHINE_ID');
    assert.strictEqual(p.evalVm('machineFileId()'), mid, 'the file holds this session\'s ID');
    p.evalVm('globalThis.__charged = 0; consumeTrialCredit = async () => { __charged++; return { allowed: true, ticket: "t2.x" }; }; globalThis.location = { reload: () => { globalThis.__reloaded = true; } };');
    // the file says another computer ID (the session started with a wrong one)
    const other = mid === 'aaaaaaaaaaaaaaaa' ? 'bbbbbbbbbbbbbbbb' : 'aaaaaaaaaaaaaaaa';
    fs.writeFileSync(file, JSON.stringify({ id: other, host: null, hv: 2 }));
    const err = await p.evalVm('engineAuth(30).then(() => "ran", (e) => e.message)');
    assert.strictEqual(err, 'machine id changed: reopening');
    assert.strictEqual(p.evalVm('__charged'), 0, 'nothing charged');
    assert.strictEqual(p.evalVm('localStorage.getItem("amh.machineId")'), other, 'the file\'s ID is kept for the reopen');
    await new Promise((r) => setTimeout(r, 2700));
    assert.strictEqual(p.evalVm('!!globalThis.__reloaded'), true, 'reopens');
    assert.ok(/read wrong when the program started/.test(p.els('logBox').textContent));
    // the file is gone: it is written back with this session's ID, and the job goes on
    fs.unlinkSync(file);
    try { fs.unlinkSync(file + '.bak'); } catch (e) {}
    p.evalVm('ENGINE_AUTH = null; LICENSED = false;');
    await p.evalVm('engineAuth(30).then(() => "ran", (e) => e.message)');
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).id, mid, 'written back');
    assert.strictEqual(p.evalVm('__charged'), 1, 'then charged once, as normal');
  } finally { p.close(); }
});

await t('4l. 1.81 a slow or stuck model download offers the program with the model in Telegram', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    p.evalVm('globalThis.__opened = []; openUrl = (u) => __opened.push(u); MODEL_MISSING = true;');
    p.evalVm('MODEL_SPEED = { t: 1, bytes: 0, bps: 0 }; setModelUi("idle", 0);');
    assert.strictEqual(p.els('modelTgBox').style.display, 'none', 'not before the download');
    // 100 KB/s for 612 MB: well over 20 minutes
    p.evalVm('MODEL_SPEED = { t: 1, bytes: 0, bps: 100000 }; setModelUi("running", 1000000);');
    assert.strictEqual(p.els('modelTgBox').style.display, '', 'slow: offered');
    assert.ok(/Slow internet/.test(p.els('modelTgWhy').textContent));
    assert.strictEqual(p.els('modelTg').textContent, '📥 Get it in Telegram — model included');
    // fast: not offered
    p.evalVm('MODEL_SPEED = { t: 1, bytes: 0, bps: 5000000 }; setModelUi("running", 1000000);');
    assert.strictEqual(p.els('modelTgBox').style.display, 'none', 'fast: not offered');
    // the connection dropped: offered
    p.evalVm('MODEL_RETRY.at = Date.now() + 10000; setModelUi("retrying", 0);');
    assert.ok(/keeps stopping/.test(p.els('modelTgWhy').textContent));
    p.els('modelTg').fire('click');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(__opened)')), ['https://t.me/AmharicCaptionsBot?start=dl'], 'opens the bot\'s 📥 Download');
    p.evalVm('AMH_LANG = "am"; setModelUi("failed", 0);');
    assert.strictEqual(p.els('modelTg').textContent, '📥 በቴሌግራም ያውርዱ — ሞዴሉ ተካትቶ');
    p.evalVm('AMH_LANG = "en";');
  } finally { p.close(); }
});

await t('4e. free week (1.10.20): the panel shows until when, and says when the week has ended', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    p.evalVm('LICENSED = false; setTrialState({ mode: "minutes", status: "active", minutes: 30, seconds_total: 1800, seconds_left: 1500, expires: "2026-10-19" }); updateLicenseUI();');
    assert.strictEqual(p.els('licenseStatus').textContent, 'Free trial: 25:00 minutes left · until 2026-10-19');
    p.evalVm('setTrialState({ mode: "minutes", status: "active", minutes: 30, seconds_total: 1800, seconds_left: 1500, expires: "<b>x" }); updateLicenseUI();');
    assert.strictEqual(p.els('licenseStatus').textContent, 'Free trial: 25:00 minutes left', 'only a real date is shown');
    p.evalVm('setTrialState({ mode: "minutes", status: "expired", minutes: 30, seconds_total: 1800, seconds_left: 0, expires: "2026-10-19" }); updateLicenseUI();');
    assert.strictEqual(p.evalVm('assertCanRun()'), false);
    has(p.els('logBox').textContent, 'Your free trial time has ended.');
    assert.match(p.els('trialBanner').innerHTML, /free trial time has ended/, '1.94.3: the box says the time ended (not "used up")');
    assert.strictEqual(p.els('trialBanner').style.display, 'block', 'the buy banner shows');
    assert.strictEqual(p.evalVm('humanError("trial used up")'), 'Your free trial time has ended. Buy a license to keep making captions.');
    p.evalVm('AMH_LANG = "am"; setTrialState({ mode: "minutes", status: "active", minutes: 30, seconds_total: 1800, seconds_left: 1500, expires: "2026-10-19" }); updateLicenseUI();');
    has(p.els('licenseStatus').textContent, 'እስከ 2026-10-19');
  } finally { p.close(); }
});

await t('4f0. 1.94.39 the panel Customize: four sections (one open at a time), a size slider, any colour, height, words, lines', async () => {
  const p = loadPanel({ realPanel: true });
  try {
    await flush(10);
    // 1.93 owner: no 🔎 Search card in Premiere / After Effects (the Studio keeps it)
    assert.strictEqual(p.els('searchCard').style.display, 'none', 'no Search card in the panel');
    p.evalVm('STYLE_OK = true; STYLE = "bounce"; STYLE_CUSTOM_OPEN = false; STYLE_SECTION = "text"; renderStyleStrip();');
    assert.notStrictEqual(p.els('styleCustomToggle').style.display, 'none', 'the ⚙ button is there');
    assert.strictEqual(p.els('styleCustom').style.display, 'none', 'closed until ⚙ (no preview picture in the panel any more)');
    p.els('styleCustomToggle').fire('click');
    assert.notStrictEqual(p.els('styleCustom').style.display, 'none', 'open');
    const kids = () => Array.from(p.els('styleOpts').children);
    // 1.95.122 what almost every change is, first; everything else behind one line
    const lab0 = kids().filter((r) => /cc-row/.test(r.className)).map((r) => r.children[0].textContent);
    assert.deepStrictEqual(lab0, ['Size', 'Position', 'Text colour', 'Highlight colour'], 'four settings, no tabs');
    assert.ok(!kids().some((r) => r.className === 'cc-tabs'), 'More choices is closed');
    kids().find((r) => /ed-more/.test(r.className)).fire('click');
    // 1.94.85: the six sections are one row of icon tabs
    const bar = () => kids().find((r) => r.className === 'cc-tabs');
    const secs = () => Array.from(bar().children).filter((r) => r.className && r.className.indexOf('cc-sec') === 0);
    assert.deepStrictEqual(secs().map((b) => b.dataset.sec), ['text', 'outline', 'box', 'place', 'motion'], 'five sections (the highlight colour is up front)');
    assert.strictEqual(secs().filter((b) => b.getAttribute('aria-selected') === 'true').map((b) => b.dataset.sec).join(), 'text', 'one tab chosen');
    const rows = () => kids().filter((r) => r.className && r.className.split(' ')[0] === 'cc-row');
    const label = (r) => r.children[0].textContent;
    assert.deepStrictEqual(rows().map(label).map((x) => x.replace(/[^A-Za-z ]/g, '').trim()).filter(Boolean).length, 6, 'the four settings, then Font and Highlight');
    const find = (n, test) => { if (test(n)) return n; for (const c of (n.children || [])) { const x = find(c, test); if (x) return x; } return null; };
    // the size slider (was S / M / L / XL)
    // 1.94.85: every font is a tile that shows its own letters
    const tiles = []; const walkF = (n) => { if (n.className && n.className.split(' ')[0] === 'cc-font') tiles.push(n); (n.children || []).forEach(walkF); }; walkF(p.els('styleOpts'));
    // 1.95.88 (owner, live in Premiere: "only the fonts"): one tile per family
    assert.deepStrictEqual(tiles.map((b) => b.title), ['Modern', 'Rounded', 'Classic', 'Strong', 'Traditional'], 'five families, no weights');
    assert.strictEqual(tiles.filter((b) => /active/.test(b.className)).length, 1, 'the chosen font is marked');
    assert.ok(tiles.every((b) => b.children[0].textContent === 'ሰላም'), 'each tile shows ሰላም');
    tiles.find((b) => b.dataset.value === 'serif').fire('click');
    assert.strictEqual(p.evalVm('styleOpts("bounce").font'), 'serif', 'a tile picks the font');
    // the weight is the look's own and never drifts: a black look stays black where the family has it
    p.evalVm("TEMPLATE_FONTS.__t = 'sansblack'");
    assert.deepStrictEqual(['sans', 'menbere', 'serif', 'washra'].map((id) => p.evalVm(`familyFont(FONT_FAMILIES.find((f) => f[0] === '${id}'), 'menberemedium', '__t')`)),
      ['sansblack', 'menberemedium', 'serifblack', 'washra'], 'the nearest weight in each family');
    assert.strictEqual(p.evalVm("familyFont(FONT_FAMILIES[0], 'washra', 'bounce')"), 'sans', 'a regular look: regular');
    assert.strictEqual(p.evalVm("familyFont(FONT_FAMILIES[0], 'serif', 'kvoice')"), 'sanssemi', 'Voice gets its own letters back (they swell)');
    assert.strictEqual(p.evalVm("fontFamilyOf('serifmedium')[1]"), 'Classic', 'a weight belongs to its family');
    p.evalVm("delete TEMPLATE_FONTS.__t");
    const size = find(p.els('styleOpts'), (n) => n.className === 'cc-range');
    assert.ok(size && Number(size.min) === 60 && Number(size.max) === 180, 'a 60-180 % slider');
    size.value = '135';
    size.fire('change');
    assert.strictEqual(p.evalVm('styleOpts("bounce").size'), 1.35);
    // any colour for the text
    const pickc = find(p.els('styleOpts'), (n) => n.className === 'cc-pick');
    pickc.value = '#12ab34';
    pickc.fire('change');
    assert.strictEqual(p.evalVm('styleOpts("bounce").text'), '#12AB34');
    // one section at a time: Place & lines
    secs().find((b) => b.dataset.sec === 'place').fire('click');
    assert.strictEqual(p.evalVm('STYLE_SECTION'), 'place');
    assert.ok(!find(p.els('styleOpts'), (n) => n.className === 'cc-fonts'), 'the Text section closed');
    const pos = rows().filter((r) => /Position|ቦታ/.test(label(r)))[1];
    pos.children[1].children.find((b) => b.dataset.value === 'top').fire('click');
    assert.strictEqual(p.evalVm('styleOpts("bounce").pos'), 'top');
    const byK = (k) => find(p.els('styleOpts'), (n) => n.dataset && n.dataset.k === k);
    const h = byK('y');
    h.value = '60'; h.fire('change');
    assert.strictEqual(p.evalVm('styleOpts("bounce").y'), 0.4, 'the fine height: right = higher, 60 % from the bottom');
    const words = rows().find((r) => /Words|ቃላት/.test(label(r)));
    words.children[1].children.find((b) => String(b.dataset.value) === '2').fire('click');
    assert.strictEqual(p.evalVm('styleOpts("bounce").words'), 2);
    const lines = rows().find((r) => /Lines|መስመር/.test(label(r)));
    lines.children[1].children.find((b) => String(b.dataset.value) === '2').fire('click');
    assert.strictEqual(p.evalVm('styleOpts("bounce").lines'), 2);
    // Highlight word: a colour dot, on / off
    secs().find((b) => b.dataset.sec === 'text').fire('click');
    byK('color#FF5A5F').fire('click');
    assert.strictEqual(p.evalVm('styleOpts("bounce").color'), '#FF5A5F');
    rows().find((r) => /^(Highlight|ማጉላት)$/.test(label(r))).children[1].children.find((b) => b.dataset.value === 'off').fire('click');
    assert.strictEqual(p.evalVm('styleOpts("bounce").emph'), 'off');
    // 1.94.40 Outline & shadow: Auto until moved, then the editor's own
    secs().find((b) => b.dataset.sec === 'outline').fire('click');
    const ol = byK('outline');
    assert.match(rows().find((r) => /Outline|ጠርዝ/.test(label(r))).children[2].textContent, /Auto|ራሱ/, 'Auto until moved');
    ol.value = '8'; ol.fire('change');
    assert.strictEqual(p.evalVm('styleOpts("bounce").outline'), 0.08);
    byK('outline_col#FFFFFF').fire('click');
    assert.strictEqual(p.evalVm('styleOpts("bounce").outline_col'), '#FFFFFF');
    // Box: on, colour, opacity; roundness only for a template
    secs().find((b) => b.dataset.sec === 'box').fire('click');
    rows().find((r) => /Box|ሳጥን/.test(label(r))).children[1].children.find((b) => String(b.dataset.value) === 'true').fire('click');
    assert.strictEqual(p.evalVm('styleOpts("bounce").box'), true);
    const op = byK('box_a');
    op.value = '40'; op.fire('change');
    assert.strictEqual(p.evalVm('styleOpts("bounce").box_a'), 0.4);
    assert.ok(!rows().some((r) => /Roundness|ክብነት/.test(label(r))), 'an older style: no roundness (its box is square)');
    p.evalVm('STYLE = "glass"; renderStyleStrip(); renderStyleCustom();');
    assert.ok(rows().some((r) => /Roundness|ክብነት/.test(label(r))), 'a template: roundness');
    p.evalVm('STYLE = "bounce"; renderStyleStrip(); renderStyleCustom();');
    // no tabs, no preview picture in the panel
    assert.strictEqual(p.els('styleTabs').style.display, 'none');
    assert.strictEqual(p.els('stylePreview').style.display, 'none', 'the caption shows on the Program monitor instead');
  } finally { p.close(); }
});

await t('4f. caption styles (1.11): strip, choice remembered, styled layer placed above, plain captions if anything fails', async () => {
  const evalLog = [];
  const answers = (jsx) => {
    if (/amharic_getFrame\(/.test(jsx)) return JSON.stringify({ ok: true, width: 1080, height: 1920, fps: 29.97 });
    if (/amh_placeOverlay\(/.test(jsx)) return JSON.stringify({ ok: true, placed: true, track: 3, addedTrack: false });
    if (/amh_importCaptions\(/.test(jsx)) return JSON.stringify({ ok: true, placed: true, captionItemName: 'plain.srt' });
    return '{"ok":true}';
  };
  const storage = makeLocalStorage();
  const p = loadPanel({ storage, evalLog, csiRaw: answers });
  const calls = (re) => evalLog.filter((j) => re.test(j));
  const open = async (start) => {
    p.evalVm('reviewTrialCharged = true; lastCues = [{start:0.5,end:1.2,text:"ሰላም እንዴት"},{start:1.3,end:2.0,text:"ናችሁ"}];');
    await p.evalVm('openReview("x.srt", "clip", ' + start + ', {})');
  };
  try {
    await flush(10);
    assert.strictEqual(p.els('styleStrip').style.display, 'none', 'hidden when this ffmpeg cannot draw styles');
    p.evalVm('STYLE_OK = true; renderStyleStrip();');
    assert.strictEqual(p.els('styleStrip').style.display, '', 'shown when it can');
    const chips = p.els('styleChips').children;
    // Plain + the 18 styles + the templates group + the 14 templates (1.66)
    // (1.95.78: minus the older looks a Pro look replaces, unless one is in use)
    // 1.95.79: Plain + the 81 looks (+ an older look while it is in use)
    const wantChips = 1 + 81 + p.evalVm("(PRO_LOOKS.indexOf(STYLE) < 0 && STYLE !== 'plain' ? 1 : 0)");
    assert.strictEqual(chips.length, wantChips, 'Plain + 18 styles + the templates');
    assert.strictEqual(chips[0].dataset.style, 'plain');
    // 1.94.35: a strong look (Bold) is the default; Plain is still the first tile, one click away
    assert.ok(Array.from(chips).find((x) => x.dataset.style === 'probold').classList.contains('active'), 'the Pro Bold is the default');
    assert.ok(!Array.from(chips).some((x) => x.dataset.style === 'bold'), 'the old Bold is not listed twice');
    chips[0].fire('click');
    assert.ok(chips[0].classList.contains('active'), 'Plain: one click');
    assert.match(p.els('styleNote').textContent, /own captions/);
    const kar = Array.from(chips).find((b) => b.dataset.style === 'prokaraoke');
    kar.fire('click');
    assert.strictEqual(p.evalVm('STYLE'), 'prokaraoke');
    assert.ok(kar.classList.contains('active') && !chips[0].classList.contains('active'));
    assert.strictEqual(JSON.parse(storage.getItem('amh.settings')).style, 'prokaraoke', 'the choice is remembered');
    // 1.94.38: one short line - where it goes (licensed) or the free-version tag (trial)
    assert.match(p.els('styleNote').textContent, /video layer|small tag/);
    assert.ok(p.els('styleNote').textContent.length < 70, 'one short line: ' + p.els('styleNote').textContent);
    // the templates (1.66): their own group, their own font, the choice is remembered
    const tpl = Array.from(chips).find((b) => b.dataset.style === 'progold');
    assert.ok(tpl, 'the templates are in the strip');
    assert.ok(!Array.from(chips).some((b) => b.dataset.style === 'boldpop' || b.dataset.style === 'neon'), '1.95.79: the older looks are not offered');
    assert.strictEqual(p.evalVm('styleOpts("progold").font'), 'serifblack', 'a template starts on its own font');
    tpl.fire('click');
    assert.strictEqual(p.evalVm('STYLE'), 'progold');
    assert.strictEqual(JSON.parse(storage.getItem('amh.settings')).style, 'progold', 'the template is remembered');
    assert.ok(tpl.classList.contains('active'), 'the template is the one in use');
    p.evalVm('STYLE = "karaoke"; renderStyleStrip();');

    // styled place: render at the sequence size/rate, then on a track above
    p.evalVm('LICENSED = true; globalThis.__jobs = []; renderStyled = async (job, prog) => { __jobs.push(job); prog(0.5); ' +
      'return { ok: true, out: "C:/caps/x_karaoke.mov", t0: 0.25, duration: 2.35 }; };');
    await open(12.5);
    await p.evalVm('placeReview()');
    const job = JSON.parse(p.evalVm('JSON.stringify(__jobs[0])'));
    assert.deepStrictEqual([job.style, job.width, job.height, job.fps, job.mode, job.tag], ['karaoke', 1080, 1920, 29.97, 'overlay', false]);
    assert.deepStrictEqual(job.cues, [['ሰላም እንዴት', 0.5, 1.2], ['ናችሁ', 1.3, 2.0]]);
    const ov = calls(/amh_placeOverlay\(/)[0];
    const args = JSON.parse(JSON.parse(/amh_placeOverlay\((.*)\)/.exec(ov)[1]));
    assert.deepStrictEqual(args, { path: 'C:/caps/x_karaoke.mov', startSeconds: 12.75, duration: 2.35, replacePrefix: 'amhstyle_clip__' },
      'placed at the clip start + the layer start; placing again replaces the earlier layer of these captions');
    assert.deepStrictEqual(job.opts, { color: '', text: '', size: 'm', pos: 'bottom', y: null, words: 0, box: false, font: 'sans', anim: 'auto', emph: 'auto', lines: 1, outline: null, outline_col: '', shadow: null, box_col: '', box_a: null, box_r: null }, 'default look');
    assert.strictEqual(calls(/amh_importCaptions\(/).length, 0, 'no plain caption track as well');
    assert.strictEqual(p.evalVm('reviewOpen'), false, 'done');
    has(p.els('logBox').textContent, 'Styled captions on track V3');

    // free version: the tag
    p.evalVm('LICENSED = false; __jobs = [];');
    await open(0);
    await p.evalVm('placeReview()');
    assert.strictEqual(p.evalVm('__jobs[0].tag'), true, 'free version adds the tag');

    // the style fails: the plain captions are placed instead; the button reads normally again
    p.evalVm('LICENSED = true; renderStyled = async () => { throw new Error("ffmpeg exploded"); };');
    await open(0);
    const label = p.evalVm('$("reviewPlace").textContent');
    await p.evalVm('placeReview()');
    assert.strictEqual(calls(/amh_importCaptions\(/).length, 1, 'plain captions placed instead');
    has(p.els('logBox').textContent, 'placing plain captions instead');
    assert.strictEqual(p.evalVm('reviewOpen'), false);
    assert.strictEqual(p.evalVm('$("reviewPlace").textContent'), label, 'button text restored');

    // Plain: only the host captions; a remembered style without ffmpeg support is not used
    p.evalVm('STYLE = "plain"; renderStyled = async () => { throw new Error("must not run"); };');
    await open(0);
    await p.evalVm('placeReview()');
    assert.strictEqual(calls(/amh_importCaptions\(/).length, 2);
    p.evalVm('STYLE = "neon"; STYLE_OK = false;');
    await open(0);
    await p.evalVm('placeReview()');
    assert.strictEqual(calls(/amh_importCaptions\(/).length, 3, 'no ffmpeg support -> plain');
    assert.strictEqual(calls(/amh_placeOverlay\(/).length, 2);
  } finally { p.close(); }
});

await t('4g. customize (1.12): colour, size, position, words, box remembered per style; live preview of these captions', async () => {
  const storage = makeLocalStorage();
  const p = loadPanel({ storage, csiRaw: (jsx) => /amharic_getFrame\(/.test(jsx)
    ? JSON.stringify({ ok: true, width: 1080, height: 1920, fps: 25 }) : '{"ok":true}' });
  const prev = path.join(os.tmpdir(), 'amh_test_preview_' + Date.now() + '.webp');
  try {
    await flush(10);
    p.evalVm('STYLE_OK = true; LICENSED = true; globalThis.__prevJobs = [];');
    const settle = () => new Promise((r) => setTimeout(r, 450));
    p.evalVm('renderStyled = async (job) => { __prevJobs.push(job); require("fs").writeFileSync(' + JSON.stringify(prev) +
      ', Buffer.from("RIFFxxxxWEBP")); return { ok: true, out: ' + JSON.stringify(prev) + ' }; };');
    // Plain: no customize panel
    p.evalVm('STYLE = "plain"; renderStyleStrip();');
    assert.strictEqual(p.els('styleCustom').style.display, 'none');
    assert.strictEqual(p.els('styleCustomToggle').style.display, 'none', 'no Customize for Plain');
    // a style: the panel shows, the preview is made from these captions at the sequence size
    p.evalVm('reviewTrialCharged = true; lastCues = [{start:0.5,end:1.2,text:"ሰላም እንዴት"},{start:1.3,end:2.0,text:"ናችሁ"}];');
    p.evalVm('STYLE = "bold";');
    await p.evalVm('openReview("x.srt", "clip", 0, {})');
    await settle();
    assert.strictEqual(p.els('styleCustom').style.display, 'none', 'closed until Customize is pressed');
    assert.strictEqual(p.els('styleCustomToggle').style.display, '');
    assert.strictEqual(p.evalVm('__prevJobs.length'), 0, 'no preview work while closed');
    p.els('styleCustomToggle').fire('click');
    await settle();
    assert.strictEqual(p.els('styleCustom').style.display, '');
    assert.strictEqual((JSON.parse(storage.getItem('amh.settings') || '{}')).styleCustomOpen, undefined, 'the open state is not kept');
    const last = () => JSON.parse(p.evalVm('JSON.stringify(__prevJobs[__prevJobs.length - 1])'));
    assert.ok(p.evalVm('__prevJobs.length') >= 1, 'a preview was made when Customize opened');
    let j = last();
    assert.deepStrictEqual([j.mode, j.style, j.width, j.height], ['preview', 'bold', 1080, 1920]);
    assert.deepStrictEqual(j.cues, [['ሰላም እንዴት', 0.5, 1.2], ['ናችሁ', 1.3, 2.0]]);
    assert.ok(/^data:image\/webp;base64,/.test(p.els('stylePreview').src), 'the preview is shown as an image');
    assert.ok(!fs.existsSync(prev), 'the preview file is cleaned up');
    assert.strictEqual(j.video, undefined, 'no footage known: the plain background');
    // 1.16.14: the clip's own footage plays behind the preview, at the right second
    p.evalVm('setPreviewMedia([{ path: "C:/v/other.mp4", offset: 0, from: 30, to: 40 }, { path: "C:/v/talk.mp4", offset: 2.5, from: 0, to: 10 }])');
    await p.evalVm('renderPreview()');
    j = last();
    assert.deepStrictEqual([j.video, j.videoOffset], ['C:/v/talk.mp4', 2.5], 'the footage that covers these captions');
    // 1.32 order (TikTok / Reels): Font, Size, Position, Colour, Text, Pop words, Box, Animation, Words
    const rows = p.els('styleOpts').children;
    const pick = (row, value) => Array.from(rows[row].children[1].children).find((b) => b.dataset.value === value).fire('click');
    assert.deepStrictEqual(Array.from(rows[0].children[1].children).map((b) => b.dataset.value),
      ['sans', 'sanslight', 'sansmedium', 'sansblack', 'menbere', 'menberemedium', 'serif', 'serifmedium', 'serifblack',
       'washra', 'abyssinica'], '1.95.78: five clean font families (with the weights the Pro looks use), not 30 fonts');
    assert.strictEqual(p.evalVm('fontChoices("tint").filter(([id]) => id === "tint").length'), 1, 'a hidden font still shows while in use');
    assert.strictEqual(p.evalVm('STYLE_FONTS.length'), 31, 'all 31 fonts still work');
    assert.ok(/^sc-seg pills/.test(rows[0].children[1].className), 'the fonts wrap as pills');
    assert.ok(Array.from(rows[0].children).some((b) => /sc-addfont/.test(b.className || '')), '1.94.81: an Add a font file button next to the fonts');
    // 1.58: four tabs; only the open tab's rows show; Font first
    const tabs = Array.from(p.els('styleTabs').children);
    assert.deepStrictEqual(tabs.map((b) => b.dataset.tab), ['font', 'color', 'place', 'motion']);
    const shown = () => Array.from(rows).map((r, i) => (r.style.display === 'none' ? '' : String(i))).filter(Boolean).join(',');
    assert.strictEqual(shown(), '0,1,10', 'Font tab: font, size (and the save row)');
    tabs[1].fire('click');
    assert.strictEqual(shown(), '3,4,5,6,10', 'Colour tab: highlight, text colour, pop words, box');
    Array.from(p.els('styleTabs').children)[2].fire('click');
    assert.strictEqual(shown(), '2,8,9,10', 'Place & lines: position, lines, words per caption');
    Array.from(p.els('styleTabs').children)[3].fire('click');
    assert.strictEqual(shown(), '7,10', 'Motion: animations');
    Array.from(p.els('styleTabs').children)[0].fire('click');
    assert.deepStrictEqual(Array.from(rows[7].children[1].children).map((b) => b.dataset.value),
      ['auto', 'none', 'fade', 'slide', 'pop', 'fadeup'], '1.95.81: six clean entrances');
    assert.ok(rows[7].children[1].className === 'sc-seg pills', 'animations wrap as pills');
    assert.deepStrictEqual(Array.from(rows[5].children[1].children).map((b) => b.dataset.value), ['auto', 'off'], 'emphasis: numbers & ★ / ★ only');
    // ⬇ Install these fonts on this PC (1.28.0)
    p.evalVm('globalThis.__inst = 0; installFonts = async () => { __inst++; return { ok: true, installed: ["a", "b"], already: ["c"], failed: [], dir: "C:/Users/x/Fonts" }; };');
    const inst = Array.from(rows[0].children).find((c) => c.className === 'sc-install');
    assert.ok(inst && /Install these fonts/.test(inst.textContent), 'the button sits under the fonts');
    await inst.fire('click');
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(p.evalVm('__inst'), 1);
    has(inst.textContent, 'Fonts installed (3)');
    has(p.els('logBox').textContent, 'restart Premiere, CapCut or DaVinci');
    // Size is a slider (1.32): live while it moves, saved when let go
    const sizeIn = rows[1].children[1].children[0];
    assert.strictEqual([sizeIn.type, sizeIn.min, sizeIn.max, sizeIn.value].join(' '), 'range 60 180 100', 'size slider 60-180 %, at 100');
    p.evalVm('globalThis.__live = []; window.__amhCapLive = (x) => __live.push(x);');
    sizeIn.value = '145';
    sizeIn.fire('input');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(__live)')), [{ size: 1.45 }], 'the Studio sees it while it moves');
    assert.strictEqual(rows[1].children[1].children[1].textContent, '145%');
    sizeIn.fire('change');
    pick(3, '#FF5A5F');
    pick(7, 'slide');
    pick(5, 'off');
    pick(0, 'serif');
    pick(2, 'safe');
    pick(8, '2');                                           // Lines: 2 (1.50)
    pick(9, '2');                                           // Words: 2
    rows[6].children[1].fire('click');                       // Box switch on
    await settle();
    const saved = JSON.parse(storage.getItem('amh.settings')).styleOpts.bold;
    assert.deepStrictEqual(saved, { color: '#FF5A5F', text: '', size: 1.45, pos: 'safe', y: null, words: 2, box: true, font: 'serif', anim: 'slide', emph: 'off', lines: 2, outline: null, outline_col: '', shadow: null, box_col: '', box_a: null, box_r: null }, 'remembered for this style');
    j = last();
    assert.deepStrictEqual(j.opts, saved, 'the preview follows every change');
    assert.ok(Array.from(p.els('styleOpts').children[2].children[1].children).find((b) => b.dataset.value === 'safe').classList.contains('active'));
    // ↕ an exact height (1.32): no Position button is lit; a Position button clears it again
    const yIn = p.els('styleOpts').children[2].children[2].children[1];
    assert.strictEqual(yIn.type, 'range');
    yIn.value = '55';
    yIn.fire('change');
    assert.strictEqual(JSON.parse(storage.getItem('amh.settings')).styleOpts.bold.y, 0.55, 'the height is kept');
    assert.ok(!Array.from(p.els('styleOpts').children[2].children[1].children).some((b) => b.classList.contains('active')), 'no Position lit');
    Array.from(p.els('styleOpts').children[2].children[1].children).find((b) => b.dataset.value === 'top').fire('click');
    assert.strictEqual(JSON.parse(storage.getItem('amh.settings')).styleOpts.bold.y, null, 'a Position button forgets the height');
    p.evalVm('setStyleOpt("pos", "safe")');
    // odd values fall back
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(styleOpts(null, { size: 9, y: 2 }))')).size, 'm');
    assert.strictEqual(JSON.parse(p.evalVm('JSON.stringify(styleOpts(null, { size: 9, y: 2 }))')).y, null);
    assert.strictEqual(JSON.parse(p.evalVm('JSON.stringify(styleOpts(null, { size: "xl" }))')).size, 'xl', 'older S/M/L/XL still work');
    // any colour from the picker (brand colours)
    const picker = Array.from(p.els('styleOpts').children[3].children[1].children).find((x) => x.type === 'color');
    picker.value = '#123abc';
    picker.fire('change');
    assert.strictEqual(JSON.parse(storage.getItem('amh.settings')).styleOpts.bold.color, '#123ABC', 'any colour is kept');
    const own = Array.from(p.els('styleOpts').children[3].children[1].children).find((x) => x.dataset && x.dataset.value === '#123ABC');
    assert.ok(own && own.classList.contains('active'), 'the picked colour shows as chosen');
    p.evalVm('setStyleOpt("color", "#FF3B30")');
    // another style keeps its own look
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(styleOpts("neon"))')).size, 'm');
    assert.strictEqual(JSON.parse(p.evalVm('JSON.stringify(styleOpts(null, { font: "comic" }))')).font, 'sans', 'unknown font -> default');
    assert.strictEqual(JSON.parse(p.evalVm('JSON.stringify(styleOpts(null, { anim: "spin" }))')).anim, 'auto', 'unknown animation -> the style own');
    // reset
    const reset = Array.from(p.els('styleOpts').children).find((b) => b.className === 'sc-foot').children.find((b) => b.className === 'sc-reset');
    reset.fire('click');
    assert.strictEqual(JSON.parse(storage.getItem('amh.settings')).styleOpts.bold, undefined, 'reset forgets the look');
    // the next caption starts with Customize closed again
    await p.evalVm('openReview("x.srt", "clip", 0, {})');
    await settle();
    assert.strictEqual(p.els('styleCustom').style.display, 'none', 'closed again for the next caption');
    p.els('styleCustomToggle').fire('click');
    // a broken preview never blocks placing
    p.evalVm('renderStyled = async () => { throw new Error("x"); };');
    await p.evalVm('renderPreview()');
    has(p.els('stylePreviewNote').textContent, 'No preview');
  } finally { try { fs.unlinkSync(prev); } catch (e) {} p.close(); }
});

await t('4h. My styles (1.13): save a look under a name, one click to use it again, delete', async () => {
  const storage = makeLocalStorage();
  const p = loadPanel({ storage });
  try {
    await flush(10);
    p.evalVm('STYLE_OK = true; renderPreview = async () => {}; STYLE_CUSTOM_OPEN = true;');
    p.evalVm('STYLE = "bold"; setStyleOpt("color", "#FF3B30"); setStyleOpt("size", "xl");');
    p.evalVm('renderStyleStrip();');
    const foot = Array.from(p.els('styleOpts').children).find((c) => c.className === 'sc-foot');
    const nameBox = foot.children.find((c) => c.className === 'sc-name');
    nameBox.value = '  Ethio   Channel  ';
    foot.children.find((c) => c.className === 'sc-save').fire('click');
    let saved = JSON.parse(storage.getItem('amh.settings')).myStyles;
    assert.strictEqual(saved.length, 1);
    assert.deepStrictEqual([saved[0].name, saved[0].style, saved[0].opts.color, saved[0].opts.size], ['Ethio Channel', 'bold', '#FF3B30', 'xl']);
    const chips = () => Array.from(p.els('styleChips').children);
    const mine = () => chips().filter((b) => b.dataset.my);
    assert.strictEqual(chips()[0].dataset.style, 'plain', 'Plain first');
    assert.strictEqual(chips()[1].dataset.my, saved[0].id, 'then My styles');
    const wantChips = 1 + 1 + 81 + p.evalVm("(PRO_LOOKS.indexOf(STYLE) < 0 && STYLE !== 'plain' ? 1 : 0)");   // 1.95.79 Plain + saved + the Pro looks
    assert.strictEqual(chips().length, wantChips, 'Plain + 1 saved + 18 styles + the templates: ' + chips().map((b) => b.dataset.my ? 'MY' : b.dataset.style).join(','));
    // the modern styles (1.16) come first after the saved looks; only the
    // newest pack (1.94.4) carries a NEW mark
    assert.deepStrictEqual(chips().slice(2, 5).map((b) => b.dataset.style), ['kvoice', 'ksilk', 'kgold']);
    const isNew = (b) => b.children.some((c) => c.className === 'style-new');
    assert.strictEqual(JSON.stringify(chips().filter(isNew).map((b) => b.dataset.style)), JSON.stringify(p.evalVm('STYLE_NEW.slice()')),
      'NEW: only the newest pack');
    assert.strictEqual(p.evalVm('STYLE_NEW.length'), 0, '1.94.38: no NEW tags (the 1.94.4 pack is not new any more)');
    assert.strictEqual(chips().filter(isNew).length, 0);
    assert.ok(p.evalVm('STYLE_NEW.every((id) => TEMPLATE_LIST.indexOf(id) >= 0 && TEMPLATE_NAMES[id] && TEMPLATE_FONTS[id])'), 'every new look is listed, named and has its font');
    assert.ok(mine()[0].classList.contains('active'), 'the saved look is the one in use');
    // 1.95.117: the Studio is told just BEFORE a look changes (its ↶ step)
    p.evalVm('var __was = STYLE; var __st = JSON.stringify(loadSettings().styleOpts); var __steps = []; window.__amhLookStep = (k) => { __steps.push([k, STYLE]); };');
    chips().find((b) => b.dataset.style === 'ksilk').fire('click');
    chips().find((b) => b.dataset.style === 'ksilk').fire('click');
    p.evalVm('setStyleOpt("size", 1.2); resetStyleOpts();');
    mine()[0].fire('click');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(__steps)')), [['', 'bold'], ['opt:size', 'ksilk'], ['', 'ksilk'], ['', 'ksilk']], 'one step each; the same look again is none');
    p.evalVm('delete window.__amhLookStep;');
    assert.ok(!chips().find((b) => b.dataset.style === 'bold' && !b.dataset.my).classList.contains('active'));
    // change the look: the saved one is no longer "in use"; one click brings it back
    p.evalVm('STYLE = "neon"; renderStyleStrip();');
    p.evalVm('setStyleOpt("color", "#2F80ED");');
    assert.ok(!mine()[0].classList.contains('active'));
    mine()[0].fire('click');
    assert.strictEqual(p.evalVm('STYLE'), 'bold');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(styleOpts("bold"))')).color, '#FF3B30', 'the look comes back');
    assert.ok(mine()[0].classList.contains('active'));
    // same name again replaces; an empty name saves nothing; Plain cannot be saved
    p.evalVm('setStyleOpt("size", "s"); saveMyStyle("ethio channel");');
    saved = JSON.parse(storage.getItem('amh.settings')).myStyles;
    assert.strictEqual(saved.length, 1, 'same name replaces');
    assert.strictEqual(saved[0].opts.size, 's');
    assert.strictEqual(p.evalVm('saveMyStyle("   ")'), false);
    p.evalVm('STYLE = "plain";');
    assert.strictEqual(p.evalVm('saveMyStyle("x")'), false);
    // at most 20, the oldest goes
    p.evalVm('STYLE = "pop"; for (let i = 0; i < 25; i++) saveMyStyle("Look " + i);');
    saved = JSON.parse(storage.getItem('amh.settings')).myStyles;
    assert.strictEqual(saved.length, 20);
    assert.strictEqual(saved[19].name, 'Look 24');
    assert.strictEqual(new Set(saved.map((m) => m.id)).size, 20, 'every saved look has its own id (even saved in the same millisecond)');
    // delete with the small x
    const before = mine().length;
    const x = mine()[0].children.find((c) => c.className === 'my-del');
    x.fire('click', { stopPropagation() {} });
    assert.strictEqual(mine().length, before - 1);
    // bad stored data is ignored
    storage.setItem('amh.settings', JSON.stringify({ myStyles: [{ id: 'z', name: '', style: 'bold' }, { id: 'y', name: 'X', style: 'nope' }, 7] }));
    assert.strictEqual(p.evalVm('myStyles().length'), 0);
  } finally { p.close(); }
});

await t('4i. Recent (1.16.15): placed captions can be reopened, edited and placed again; the linked .srt is never touched', async () => {
  const storage = makeLocalStorage();
  const p = loadPanel({ storage });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_hist_'));     // never the real Documents folder
  try {
    await flush(10);
    p.evalVm('ensureCaptionsDir = () => ' + JSON.stringify(dir) + '; LICENSED = true; STYLE_OK = true; STYLE = "bold";' +
      'globalThis.__placed = []; placeStyled = async (cues, label, start) => { __placed.push([cues.length, label, start]);' +
      ' return { track: 2, addedTrack: false, replaced: 0, file: "x.mov" }; }; renderPreview = async () => {};' +
      'setPreviewMedia([{ path: "C:/v/interview.mp4", offset: 3, from: 10, to: 30 }]);' +
      'lastCues = [{ start: 12, end: 13, text: "ሰላም እንዴት" }, { start: 13.2, end: 14, text: "ናችሁ" }];');
    const first = path.join(os.tmpdir(), 'amh_review_' + Date.now() + '.srt');
    fs.writeFileSync(first, '1\n00:00:12,000 --> 00:00:13,000\nሰላም እንዴት\n');
    await p.evalVm('openReview(' + JSON.stringify(first) + ', "interview.mp4", 12, {})');
    await p.evalVm('placeReview()');
    let hist = JSON.parse(p.evalVm('JSON.stringify(readHistory())'));
    assert.strictEqual(hist.length, 1, 'saved after placing');
    assert.deepStrictEqual([hist[0].label, hist[0].startSeconds, hist[0].style, hist[0].cues.length], ['interview.mp4', 12, 'bold', 2]);
    const linked = hist[0].srt;
    assert.ok(fs.existsSync(linked) && linked.startsWith(dir), 'the .srt Premiere links to');
    // reopen another day: the style comes back, the review is a TEMPORARY copy
    p.evalVm('STYLE = "plain"; lastCues = [];');
    assert.strictEqual(await p.evalVm('reopenHistory(readHistory()[0])'), true);
    assert.strictEqual(p.evalVm('reviewOpen'), true);
    assert.strictEqual(p.evalVm('STYLE'), 'bold', 'the style it was placed with');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify([REVIEW.label, REVIEW.startSeconds])')), ['interview.mp4', 12]);
    const reviewFile = p.evalVm('REVIEW.outSrt');
    assert.ok(reviewFile.startsWith(os.tmpdir()) && /amh_reopen_/.test(reviewFile) && !reviewFile.startsWith(dir), 'a temporary copy');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))')), ['ሰላም እንዴት', 'ናችሁ']);
    // discard: the linked .srt stays; place again: same name and position (replaces the old one)
    p.evalVm('discardReview()');
    assert.ok(fs.existsSync(linked), 'Discard never deletes the linked .srt');
    await p.evalVm('reopenHistory(readHistory()[0])');
    await p.evalVm('placeReview()');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(__placed)'))[1], [2, 'interview.mp4', 12], 'placed again with the same name and time');
    assert.ok(fs.existsSync(linked), 'placing again never deletes the first .srt');
    // the list: newest first, ✕ removes only the companion file
    hist = JSON.parse(p.evalVm('JSON.stringify(readHistory())'));
    assert.strictEqual(hist.length, 2);
    p.evalVm('deleteHistory(readHistory()[0].file)');
    assert.strictEqual(p.evalVm('readHistory().length'), 1);
    assert.ok(fs.existsSync(linked), 'removing from the list keeps the .srt');
    // bad files in the folder are ignored
    fs.writeFileSync(path.join(dir, 'broken.srt.amh.json'), '{nope');
    assert.strictEqual(p.evalVm('readHistory().length'), 1);
  } finally { p.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }
});

await t('4i2. styled captions you can edit (1.27.0): one clip per caption, an edit redraws only its part, one layer if Premiere cannot', async () => {
  const evalLog = [];
  const host = { range: true, selected: null };
  const answers = (jsx) => {
    if (/amharic_getFrame\(/.test(jsx)) return JSON.stringify({ ok: true, width: 1080, height: 1920, fps: 25 });
    if (/amh_overlayPrepare\(/.test(jsx)) return JSON.stringify({ ok: true, itemName: 'x.mov', track: 2, addedTrack: false, replaced: 0 });
    if (/amh_overlaySpans\(/.test(jsx)) {
      const a = JSON.parse(JSON.parse(/amh_overlaySpans\((.*)\)/.exec(jsx)[1]));
      return host.range ? JSON.stringify({ ok: true, placed: a.spans.length }) : JSON.stringify({ ok: false, range: true, placed: 0, error: 'whole file' });
    }
    if (/amh_placeOverlay\(/.test(jsx)) return JSON.stringify({ ok: true, placed: true, track: 3, addedTrack: false });
    if (/amh_selectedStyled\(/.test(jsx)) return JSON.stringify(host.selected ? Object.assign({ ok: true }, host.selected) : { ok: true, none: true });
    return '{"ok":true}';
  };
  const storage = makeLocalStorage();
  const p = loadPanel({ storage, evalLog, csiRaw: answers });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_cut_'));
  const calls = (re) => evalLog.filter((j) => re.test(j));
  const argsOf = (j, fn) => JSON.parse(JSON.parse(new RegExp(fn + '\\((.*)\\)').exec(j)[1]));
  try {
    await flush(10);
    // 45 captions in 9 parts (a long pause between parts)
    const cues = [];
    for (let k = 0; k < 45; k++) { const st = Math.floor(k / 5) * 10 + (k % 5) * 1.1; cues.push({ start: st, end: st + 1, text: 'ቃል' + k }); }
    p.evalVm('ensureCaptionsDir = () => ' + JSON.stringify(dir) + '; LICENSED = true; STYLE_OK = true; STYLE = "bold"; renderPreview = async () => {};' +
      'reviewTrialCharged = true; globalThis.__jobs = [];' +
      'renderStyled = async (job) => { __jobs.push(job); const t0 = Math.max(0, job.cues[0][1] - 0.25);' +
      ' return { ok: true, out: "C:/caps/x" + __jobs.length + ".mov", t0, duration: job.cues[job.cues.length - 1][2] - t0 + 0.6,' +
      ' spans: job.cues.map((c) => [c[1] - t0, c[2] - t0]) }; };' +
      'lastCues = ' + JSON.stringify(cues) + ';');
    const first = path.join(os.tmpdir(), 'amh_cut_review_' + Date.now() + '.srt');
    fs.writeFileSync(first, '1\n00:00:12,000 --> 00:00:13,000\nቃል\n');
    await p.evalVm('openReview(' + JSON.stringify(first) + ', "interview.mp4", 12, {})');
    await p.evalVm('placeReview()');
    // placed: one clip per caption, 40 at a time, the first one checked
    const sp = calls(/amh_overlaySpans\(/).map((j) => argsOf(j, 'amh_overlaySpans'));
    assert.deepStrictEqual(sp.map((a) => [a.spans.length, a.check]), [[40, true], [5, false]]);
    assert.strictEqual(sp[0].base, 12 - 0 + 0, 'the clip start (+ the file start, 0 here)');
    assert.strictEqual(calls(/amh_placeOverlay\(/).length, 0, 'no single layer');
    has(p.els('logBox').textContent, '45 clips, one per caption');
    let hist = JSON.parse(p.evalVm('JSON.stringify(readHistory())'));
    assert.deepStrictEqual([hist[0].placed.mode, hist[0].placed.track, hist[0].placed.cues.length], ['cut', 2, 45], 'Recent knows how it was placed');

    // edit one word another day: only its part (5 captions) is drawn and placed again, on the same track
    evalLog.length = 0;
    await p.evalVm('reopenHistory(readHistory()[0])');
    p.evalVm('reviewCues[17].text = "ተቀይሯል";');
    await p.evalVm('placeReview()');
    const job = JSON.parse(p.evalVm('JSON.stringify(__jobs[__jobs.length - 1])'));
    assert.deepStrictEqual(job.cues.map((c) => c[0]), ['ቃል15', 'ቃል16', 'ተቀይሯል', 'ቃል18', 'ቃል19'], 'only that part');
    const prep = argsOf(calls(/amh_overlayPrepare\(/)[0], 'amh_overlayPrepare');
    assert.strictEqual(prep.preferTrack, 2, 'back on its own track');
    assert.ok(prep.rangeStart >= 12 + 30 - 0.3 && prep.rangeEnd <= 12 + 40, 'only that part is replaced: ' + JSON.stringify(prep));
    assert.strictEqual(calls(/amh_overlaySpans\(/).length, 1);
    has(p.els('logBox').textContent, 'Updated only the changed captions');
    hist = JSON.parse(p.evalVm('JSON.stringify(readHistory())'));
    assert.strictEqual(hist[0].placed.cues[17][0], 'ተቀይሯል', 'the next edit starts from this one');

    // 1.95.59 the panel looks by itself (a floating panel got no mouse moves until clicked)
    assert.strictEqual(p.evalVm('SELCAP_POLL.on'), true, 'watching for a selected caption after Place');
    host.selected = { name: 'amhstyle_' + p.evalVm('safeFileName("interview.mp4")') + '__bold_2.mov', start: 12 + 30 + 2.2, end: 12 + 30 + 3.2 };
    p.els('selCapBar').style.display = 'none';
    p.evalVm('SELCAP_AT = 0; clearTimeout(SELCAP_POLL.timer); selCapPollTick()');
    await flush(20);
    assert.strictEqual(p.els('selCapBar').style.display, '', 'the bar shows with no click in the panel');
    const before = calls(/amh_selectedStyled\(/).length;
    p.evalVm('reviewOpen = true; SELCAP_AT = 0; clearTimeout(SELCAP_POLL.timer); selCapPollTick(); reviewOpen = false; clearTimeout(SELCAP_POLL.timer)');
    assert.strictEqual(calls(/amh_selectedStyled\(/).length, before, 'no asking while the review is open');
    // a caption selected in Premiere: the bar opens it
    await p.evalVm('checkSelectedCaption()');
    assert.strictEqual(p.els('selCapBar').style.display, '', 'the bar shows');
    const cardEl = (pred) => p.els('selCapBar')._all().find(pred) || null;
    assert.strictEqual(cardEl((n) => n.id === 'selCapInput').value, 'ተቀይሯል', '1.95.63 the caption card, with its text');
    assert.ok(cardEl((n) => n.dataset && n.dataset.style === 'progold'), '1.95.122 every look is on the caption page itself');

    // 1.93 🎨 style on the timeline: the look controls open on that caption, the
    // playhead goes there, a change redraws ONLY that caption in its place
    evalLog.length = 0;
    p.evalVm('{ const r = INSP.rec, t = INSP.t; inspReset(); styleSelectedCaption(r, t); }');      // captions placed as one layer still use it
    await flush(10);
    assert.strictEqual(p.evalVm('reviewOpen'), true);
    assert.strictEqual(p.evalVm('TL.on && STYLE_CUSTOM_OPEN'), true, 'the look controls are open');
    assert.strictEqual(p.evalVm('reviewCues[TL.i].text'), 'ተቀይሯል', 'on the selected caption');
    assert.strictEqual(p.evalVm('LC.i'), p.evalVm('TL.i'), '1.95.88 (live) the Customize page shows that caption, not caption 1');
    assert.ok(calls(/amharic_seekPlayhead\(/).length === 1, 'the playhead goes to it');
    const nJobs = p.evalVm('__jobs.length');
    p.evalVm('STYLE = "neon"; schedulePreview();');
    p.evalVm('setStyleOpt("color", "#2F80ED");');          // two quick changes: drawn once
    await new Promise((r) => setTimeout(r, 900));
    await flush(10);
    const tj = JSON.parse(p.evalVm('JSON.stringify(__jobs.slice(' + nJobs + '))'));
    assert.strictEqual(tj.length, 1, 'two quick changes are drawn once');
    assert.deepStrictEqual([tj[0].style, tj[0].cues.map((c) => c[0])], ['neon', ['ተቀይሯል']], 'only that caption, in the new look');
    const tp = argsOf(calls(/amh_overlayPrepare\(/).pop(), 'amh_overlayPrepare');
    assert.ok(tp.rangeStart >= 12 + 32.2 - 0.3 && tp.rangeEnd <= 12 + 33.2 + 0.7, 'only its place on the timeline: ' + JSON.stringify(tp));
    assert.strictEqual(tp.preferTrack, 2);
    has(p.els('textCutNote').textContent, 'On the timeline now');
    // Discard: that caption goes back to the look it was placed with
    p.evalVm('discardReview()');
    await flush(10);
    const back = JSON.parse(p.evalVm('JSON.stringify(__jobs[__jobs.length - 1])'));
    assert.deepStrictEqual([back.style, back.cues.map((c) => c[0])], ['bold', ['ተቀይሯል']], 'put back on Discard');
    assert.strictEqual(p.evalVm('TL.on'), false);
    p.evalVm('STYLE = "bold";');
    host.selected = null;
    await p.evalVm('checkSelectedCaption()');
    assert.strictEqual(p.els('selCapBar').style.display, 'none', 'nothing of ours selected: no bar');

    // a Premiere that ignores in / out points: one layer, as before
    evalLog.length = 0;
    host.range = false;
    p.evalVm('lastCues = ' + JSON.stringify(cues.slice(0, 3)) + ';');
    const second = path.join(os.tmpdir(), 'amh_cut_review2_' + Date.now() + '.srt');
    fs.writeFileSync(second, '1\n00:00:00,000 --> 00:00:01,000\nቃል\n');
    await p.evalVm('openReview(' + JSON.stringify(second) + ', "other.mp4", 0, {})');
    await p.evalVm('placeReview()');
    assert.strictEqual(calls(/amh_placeOverlay\(/).length, 1, 'fell back to one layer');
    assert.strictEqual(p.evalVm('reviewOpen'), false, 'placed');
    hist = JSON.parse(p.evalVm('JSON.stringify(readHistory())'));
    assert.strictEqual(hist[0].placed.mode, 'layer');

    // 1.93.3: captions placed as ONE layer — the bar and 🎨 show too; a change draws the whole layer again
    host.selected = { name: 'amhstyle_' + p.evalVm('safeFileName("other.mp4")') + '__bold_1.mov', start: 0, end: 3.2 };
    await p.evalVm('checkSelectedCaption()');
    assert.strictEqual(p.els('selCapBar').style.display, '', 'the bar shows for one layer');
    evalLog.length = 0;
    p.els('selCapBar').children[0].fire('click');
    await flush(10);
    assert.strictEqual(p.evalVm('TL.on && TL.mode'), 'layer');
    const nL = p.evalVm('__jobs.length');
    p.evalVm('STYLE = "neon"; schedulePreview();');
    await new Promise((r) => setTimeout(r, 900));
    await flush(10);
    const lj = JSON.parse(p.evalVm('JSON.stringify(__jobs.slice(' + nL + '))'));
    assert.deepStrictEqual([lj.length, lj[0].style, lj[0].cues.length], [1, 'neon', 3], 'the whole layer, in the new look');
    const lp = argsOf(calls(/amh_placeOverlay\(/).pop(), 'amh_placeOverlay');
    assert.ok(/^amhstyle_/.test(lp.replacePrefix), 'replaces the old layer');
    p.evalVm('discardReview()');
    await flush(10);
    const lb = JSON.parse(p.evalVm('JSON.stringify(__jobs[__jobs.length - 1])'));
    assert.deepStrictEqual([lb.style, lb.cues.length], ['bold', 3], 'Discard: the layer goes back');
    host.selected = null;
  } finally { p.close(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }
});

await t('4j. ★ Emphasis (1.16.16): mark / unmark a word; plain captions and exports never show the * marks', async () => {
  const p = loadPanel({});
  try {
    await flush(10);
    p.evalVm('LICENSED = true; renderPreview = async () => {}; lastCues = [{ start: 0, end: 2, text: "ዋጋው 5,000 ብር ብቻ ነው" }];');
    const tmp = path.join(os.tmpdir(), 'amh_review_' + Date.now() + '.srt');
    fs.writeFileSync(tmp, '1\n00:00:00,000 --> 00:00:02,000\nx\n');
    await p.evalVm('openReview(' + JSON.stringify(tmp) + ', "ad.mp4", 0, {})');
    const text = () => p.evalVm('reviewCues[0].text');
    // a selection: "5,000 ብር" (one that cuts a word in half grows to whole words)
    assert.strictEqual(p.evalVm('toggleEmphasis(0, 6, 11)'), true);
    assert.strictEqual(text(), 'ዋጋው *5,000 ብር* ብቻ ነው');
    // ★ again on the marked words takes the marks off
    p.evalVm('toggleEmphasis(0, 7, 12)');
    assert.strictEqual(text(), 'ዋጋው 5,000 ብር ብቻ ነው');
    // no selection: the word at the cursor
    p.evalVm('toggleEmphasis(0, 15, 15)');
    assert.strictEqual(text(), 'ዋጋው 5,000 ብር *ብቻ* ነው');
    // undo brings the text back
    p.evalVm('undoReview()');
    assert.strictEqual(text(), 'ዋጋው 5,000 ብር ብቻ ነው');
    // what viewers / files get: no asterisks
    p.evalVm('toggleEmphasis(0, 4, 12)');
    const cues = '[{ start: 0, end: 2, text: "ዋጋው *5,000 ብር* ነው" }]';
    assert.ok(!/\*/.test(p.evalVm('displaySrtTextFromCues(' + cues + ')')), 'plain captions');
    assert.ok(!/\*/.test(p.evalVm('vttTextFromCues(' + cues + ')')), '.vtt');
    assert.ok(!/\*/.test(p.evalVm('txtTextFromCues(' + cues + ')')), '.txt');
    assert.match(p.evalVm('displaySrtTextFromCues(' + cues + ')'), /ዋጋው 5,000 ብር ነው/);
    // ... but the styled captions get them (the engine draws the word bigger)
    assert.match(p.evalVm('JSON.stringify(styleCues(reviewCues))'), /\*5,000 ብር\*/);
    // 1.16.17: the ★ next to the text - click a word, press ★ (owner: "I click the word, nothing happens")
    p.evalVm('reviewCues[0].text = "ሰላም ለሁላችሁ"; renderReview();');
    const find = (node, cls) => {
      if (!node) return null;
      if (node.className === cls) return node;
      for (const ch of (node.children || [])) { const f = find(ch, cls); if (f) return f; }
      return null;
    };
    const list = p.els('reviewList');
    const star = find(list, 'pop-word');
    assert.ok(star, 'a ★ button next to the caption text');
    const box = find(list, 'text-box');
    const ta = box.children.find((c) => c.tagName === 'TEXTAREA' || c.value !== undefined);
    ta.selectionStart = 6; ta.selectionEnd = 6;          // the cursor inside "ለሁላችሁ"
    star.fire('mousedown', { preventDefault() {} });
    assert.strictEqual(text(), 'ሰላም *ለሁላችሁ*', 'the word at the cursor pops');
  } finally { p.close(); }
});

await t('4k. timing editor (1.16.19): the sound wave under the caption being edited; edges stay between the neighbours', async () => {
  const p = loadPanel({});
  try {
    await flush(10);
    p.evalVm('LICENSED = true; renderPreview = async () => {}; lastCues = [' +
      '{ start: 1, end: 2, text: "ሰላም" }, { start: 2.5, end: 4, text: "እንዴት ናችሁ" }, { start: 4.4, end: 5, text: "ዛሬ" }];');
    const tmp = path.join(os.tmpdir(), 'amh_review_' + Date.now() + '.srt');
    fs.writeFileSync(tmp, '1\n00:00:01,000 --> 00:00:02,000\nx\n');
    await p.evalVm('openReview(' + JSON.stringify(tmp) + ', "talk.mp4", 0, {})');
    // the limits: never over a neighbour, never shorter than 0.2 s
    assert.strictEqual(p.evalVm('setTimingEdge(1, "start", 1.2)'), 2, 'start stops at the previous caption end');
    assert.strictEqual(p.evalVm('setTimingEdge(1, "end", 9)'), 4.4, 'end stops at the next caption start');
    assert.strictEqual(p.evalVm('setTimingEdge(1, "start", 4.3)'), 4.2, 'at least 0.2 s long');
    assert.strictEqual(p.evalVm('setTimingEdge(1, "start", 2.734)'), 2.73, 'to the hundredth');
    // no footage known: nothing extra under the caption
    p.evalVm('setPreviewMedia([])');
    assert.strictEqual(p.evalVm('showTiming(1, { appendChild() {}, className: "" })'), null);
    // with footage: the wave opens under that caption, and only one at a time
    p.evalVm('setPreviewMedia([{ path: "C:/v/talk.mp4", offset: 0 }]); renderReview();');
    const rows = p.els('reviewList').children;
    const strips = () => rows.filter((r) => (r.children || []).some((c) => c.className && /timing-strip/.test(c.className))).length;
    p.evalVm('showTiming(1, document.getElementById("reviewList").children[1])');
    assert.strictEqual(strips(), 1, 'the wave is under caption 2');
    p.evalVm('showTiming(0, document.getElementById("reviewList").children[0])');
    assert.strictEqual(strips(), 1, 'moving to another caption closes the first one');
    p.evalVm('closeReview()');
    assert.strictEqual(p.evalVm('TIMING_I'), -1);
    // the wave follows the sound: 1 s silence, then 1 s tone
    // a real ffmpeg: the panel's own, else AMH_TEST_FFMPEG / the installed panel's / PATH
    // (the dev runtime's ffmpeg can be an empty placeholder)
    const cp = require('child_process');
    const works = (f) => { if (!f) return false; const r = cp.spawnSync(f, ['-version'], { encoding: 'utf8' }); return r.status === 0 && /ffmpeg version/.test(r.stdout || ''); };   // an empty +x placeholder 'succeeds' on Linux
    const ff = [p.evalVm('FFMPEG'), process.env.AMH_TEST_FFMPEG,
      path.join(process.env.APPDATA || '', 'Adobe', 'CEP', 'extensions', 'com.amharic.captions', 'runtime', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
      'ffmpeg'].find(works);
    if (!ff) { console.log('    (4k: no working ffmpeg here - the wave check was SKIPPED)'); return; }
    const wav = path.join(os.tmpdir(), 'amh_wave_' + Date.now() + '.wav');
    const made = cp.spawnSync(ff, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=1',
      '-f', 'lavfi', '-i', 'sine=f=440:d=1:r=16000', '-filter_complex', '[0][1]concat=n=2:v=0:a=1', wav]);
    assert.ok(made.status === 0 && fs.existsSync(wav), 'test sound made');
    {
      const peaks = JSON.parse(await p.evalVm('waveformPeaks({ path: ' + JSON.stringify(wav) + ', offset: 0 }, 0, 2, 20, ' + JSON.stringify(ff) + ').then(JSON.stringify)'));
      assert.strictEqual(peaks.length, 20);
      assert.ok(Math.max(...peaks.slice(0, 9)) < 0.05 && Math.min(...peaks.slice(11)) > 0.5, 'quiet first, loud after: ' + peaks.map((v) => v.toFixed(2)).join(' '));
      fs.unlinkSync(wav);
    }
  } finally { p.close(); }
});

await t('4l. ✂ clean up (1.16.20): pauses from the footage, repeats and እ sounds from the captions; cut on a copy; captions follow', async () => {
  // a real ffmpeg makes the test sound: 1 s voice (tone), 1.5 s quiet, 1 s voice
  const cp = require('child_process');
  const works = (f) => { if (!f) return false; const r = cp.spawnSync(f, ['-version'], { encoding: 'utf8' }); return r.status === 0 && /ffmpeg version/.test(r.stdout || ''); };
  let hostCut = null;
  let hostReply = null;
  const someCalls = [];
  let onSome = null;
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/amh_cleanupPrepare/.test(jsx)) { hostCut = jsx; return JSON.stringify(hostReply); }
    if (/amh_cleanupSome/.test(jsx)) { someCalls.push(jsx); if (onSome) onSome(); return JSON.stringify({ ok: true, removedSeconds: 2.5 }); }
    return JSON.stringify(defaultCsiReply);
  } });
  try {
    await flush(10);
    const ff = [p.evalVm('FFMPEG'), process.env.AMH_TEST_FFMPEG,
      path.join(process.env.APPDATA || '', 'Adobe', 'CEP', 'extensions', 'com.amharic.captions', 'runtime', 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'),
      'ffmpeg'].find(works);
    const wav = path.join(os.tmpdir(), 'amh_clean_' + Date.now() + '.wav');
    if (ff) {
      const made = cp.spawnSync(ff, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=f=300:d=1:r=16000', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=1.5',
        '-f', 'lavfi', '-i', 'sine=f=300:d=1:r=16000', '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1', wav]);
      assert.ok(made.status === 0 && fs.existsSync(wav), 'test sound made');
    } else console.log('    (4l: no working ffmpeg here - the pause part was SKIPPED)');
    p.evalVm('LICENSED = true; renderPreview = async () => {}; lastCues = [' +
      '{ start: 0.1, end: 0.9, text: "ዛሬ ስለ ቡና" }, { start: 2.6, end: 3.4, text: "ዛሬ ስለ ቡና እ እንግዲህ ታሪክ" }];');
    const tmp = path.join(os.tmpdir(), 'amh_review_' + Date.now() + '.srt');
    fs.writeFileSync(tmp, '1\n00:00:01,000 --> 00:00:02,000\nx\n');
    await p.evalVm('openReview(' + JSON.stringify(tmp) + ', "talk.mp4", 0, {})');
    p.evalVm('setPreviewMedia([{ path: ' + JSON.stringify(ff ? wav : 'C:/v/talk.mp4') + ', offset: 0 }])');
    // 1.93: in Premiere the ✂ on each caption cuts at once — no 'Edit with text' list; 🔇 Clean silence stays
    assert.strictEqual(p.els('revCleanup').style.display, 'none', 'no Edit-with-text step in Premiere (the scissors cut at once)');
    assert.notStrictEqual(p.els('revSilence').style.display, 'none', '🔇 Clean silence is in the review header (Premiere)');
    p.els('cleanupPanel').style.display = '';
    await p.evalVm('analyzeCleanup(' + JSON.stringify(ff || null) + ')');
    const items = JSON.parse(p.evalVm('JSON.stringify(CLEAN.items.map((x) => [x.kind, Math.round(x.start * 100) / 100, Math.round(x.end * 100) / 100, x.on]))'));
    const kinds = items.map((x) => x[0]);
    assert.ok(kinds.indexOf('repeat') >= 0 && kinds.indexOf('filler') >= 0 && kinds.indexOf('word') >= 0, JSON.stringify(items));
    assert.strictEqual(items.find((x) => x[0] === 'word')[3], false, 'a filler WORD is offered, not ticked');
    if (ff) {
      const pause = items.find((x) => x[0] === 'pause');
      assert.ok(pause && Math.abs(pause[1] - 1.15) < 0.06 && Math.abs(pause[2] - 2.35) < 0.06, 'the quiet part, breath kept: ' + JSON.stringify(items));
      fs.unlinkSync(wav);
      // 1.94.28: the whole clip is read - dead air after the last caption (3.4 s) up to the file's end (5 s) goes completely
      const wav2 = path.join(os.tmpdir(), 'amh_clean_edge_' + Date.now() + '.wav');
      const made2 = cp.spawnSync(ff, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=2', '-f', 'lavfi', '-i', 'sine=f=300:d=1:r=16000',
        '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=2', '-filter_complex', '[0][1][2]concat=n=3:v=0:a=1', wav2]);
      assert.ok(made2.status === 0, 'edge test sound made');
      p.evalVm('setPreviewMedia([{ path: ' + JSON.stringify(wav2) + ', offset: 0 }])');
      await p.evalVm('analyzeCleanup(' + JSON.stringify(ff) + ')');
      const ps = JSON.parse(p.evalVm('JSON.stringify(CLEAN.items.filter((x) => x.kind === "pause").map((x) => [Math.round(x.start * 100) / 100, Math.round(x.end * 100) / 100]))'));
      assert.ok(ps.length === 2 && ps[0][0] === 0 && Math.abs(ps[0][1] - 1.85) < 0.06 && Math.abs(ps[1][0] - 3.15) < 0.06 && Math.abs(ps[1][1] - 5) < 0.06,
        'start and end dead air, to the very edges: ' + JSON.stringify(ps));
      assert.ok(!/already tight/.test(JSON.stringify(p.els('cleanupPanel').children.map((c) => c.textContent))));
      fs.unlinkSync(wav2);
      p.evalVm('setPreviewMedia([{ path: "C:/v/talk.mp4", offset: 0 }])');   // the rest of this test: captions only
      await p.evalVm('analyzeCleanup(null)');
    }
    assert.ok(/Removes|የሚቆረጠው/.test(JSON.stringify(p.els('cleanupPanel').children.map((c) => c.textContent))), 'how much goes is shown');
    // Premiere says no (a locked track): nothing changes, the reason is shown
    hostReply = { ok: false, error: 'A track is locked. Unlock all tracks (the lock icons), then press Cut again.' };
    const before = p.evalVm('JSON.stringify(reviewCues)');
    await p.evalVm('applyCleanup()');
    assert.ok(p.evalVm('CLEAN.error'), 'the reason is shown');
    assert.strictEqual(p.evalVm('JSON.stringify(reviewCues)'), before, 'captions unchanged');
    // only the repeat + the እ sound ticked; Premiere cuts on the copy
    p.evalVm('CLEAN.items.forEach((x) => { x.on = x.kind === "repeat" || x.kind === "filler"; })');
    hostReply = { ok: true, sequence: 'talk - clean', sequenceID: 's2', fps: 25, original: 'talk',
      list: JSON.parse(p.evalVm('JSON.stringify(mergeRanges(cleanupSelected()).map((c) => [c.start, c.end]))')) };
    assert.strictEqual(hostReply.list.length, 2, 'the repeat and the እ');
    p.evalVm('pushReviewUndo("edit")');
    await p.evalVm('applyCleanup()');
    assert.ok(/C:|amh_clean_/.test(hostCut) && /\[0\.1/.test(hostCut), 'cuts + the footage sent to Premiere');
    const after = JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => [c.text, c.start, c.end]))'));
    assert.strictEqual(after.length, 1, 'the first try is gone');
    assert.strictEqual(after[0][0], 'ዛሬ ስለ ቡና እንግዲህ ታሪክ', 'the እ left the text, the unticked filler word stayed');
    assert.ok(Math.abs(after[0][1] - 0.1) < 0.001 && after[0][2] < 0.9 && after[0][2] > 0.5, 'times follow the timeline: ' + JSON.stringify(after));
    const media = JSON.parse(p.evalVm('JSON.stringify(PREVIEW_MEDIA.map((m) => [Math.round(m.from * 1000) / 1000, Math.round(m.offset * 1000) / 1000]))'));
    assert.deepStrictEqual(media.slice(0, 2), [[0, 0], [0.1, 2.5]], 'the footage preview still shows the right picture');
    assert.strictEqual(p.evalVm('REVIEW_UNDO.length'), 0, 'old undo steps would not match the timeline any more');
    assert.ok(p.evalVm('!!CLEAN.done'));
    const plain = (j) => j.split('\\').join('');
    assert.ok(/"sequenceID":"s2"/.test(plain(someCalls[0])), 'cuts go to the copy only');
    // a long clean-up: progress, and ✕ Stop between groups keeps what is cut
    someCalls.length = 0;
    const many = [];
    for (let i = 0; i < 12; i++) many.push([10 + 2 * i, 10.5 + 2 * i]);
    p.evalVm('CLEAN.done = null; CLEAN.items = ' + JSON.stringify(many.map((c) => ({ kind: 'pause', start: c[0], end: c[1], on: true }))));
    hostReply = { ok: true, sequence: 'talk - clean 2', sequenceID: 's3', fps: 25, original: 'talk', list: many };
    onSome = () => { p.evalVm('CLEAN.stop = true'); };
    await p.evalVm('applyCleanup()');
    onSome = null;
    assert.strictEqual(someCalls.length, 1, 'stopped after the first group');
    assert.ok(plain(someCalls[0]).includes('[32,32.5]') && !plain(someCalls[0]).includes('[10,10.5]'), 'the LAST cuts go first');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify([CLEAN.done.cuts, CLEAN.done.total])')), [5, 12]);
    p.evalVm('closeReview()');
    assert.strictEqual(p.evalVm('CLEAN'), null);
  } finally { p.close(); }
  // After Effects / the desktop app: no ✂ button
  const q = loadPanel({ hostApp: 'AEFT' });
  try {
    await flush(10);
    assert.strictEqual(q.els('revCleanup').style.display, 'none');
  } finally { q.close(); }
});

await t('4m. 🔍 auto zoom (1.16.23): ★ words and numbers listed with tick boxes; zooms go to Premiere with the chosen look', async () => {
  let sent = null;
  let reply = null;
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/amh_autoZoom/.test(jsx)) { sent = jsx.split('\\').join(''); return JSON.stringify(reply); }
    return JSON.stringify(defaultCsiReply);
  } });
  try {
    await flush(10);
    p.evalVm('LICENSED = true; renderPreview = async () => {}; lastCues = [' +
      '{ start: 1, end: 3, text: "ዋጋው 5,000 ብር ነው" }, { start: 8, end: 10, text: "ዛሬ *ልዩ* ቅናሽ" }, { start: 20, end: 22, text: "ሰላም" }];');
    const tmp = path.join(os.tmpdir(), 'amh_review_' + Date.now() + '.srt');
    fs.writeFileSync(tmp, '1\n00:00:01,000 --> 00:00:02,000\nx\n');
    await p.evalVm('openReview(' + JSON.stringify(tmp) + ', "talk.mp4", 0, {})');
    p.evalVm('setPreviewMedia([{ path: "C:/v/talk.mp4", offset: 0 }])');
    // 1.95.90 (owner): the button is gone from the header - the zoom itself still works
    assert.strictEqual(p.els('revZoom').style.display, 'none', 'no 🔍 button in the review header (1.95.90)');
    p.evalVm('toggleZoomPanel()');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(ZOOM.items.map((x) => x.text))')), ['5,000', 'ልዩ']);
    // ★ only
    p.evalVm('saveSettings({ zoomStars: true }); zoomFind();');
    assert.deepStrictEqual(JSON.parse(p.evalVm('JSON.stringify(ZOOM.items.map((x) => x.text))')), ['ልዩ']);
    p.evalVm('saveSettings({ zoomStars: false, zoomStyle: "punch", zoomStrength: 125 }); zoomFind(); ZOOM.items[1].on = false;');
    // Premiere says no: the reason is shown
    reply = { ok: false, error: 'The open sequence is not the one these captions were made from. Open that sequence, then try again.' };
    await p.evalVm('applyZoom()');
    assert.ok(p.evalVm('ZOOM.error'));
    reply = { ok: true, sequence: 'talk - zoom', copied: true, zoomed: 1, animated: 0, noClip: 0 };
    await p.evalVm('applyZoom()');
    assert.ok(/"style":"punch"/.test(sent) && /"strength":125/.test(sent), 'the chosen look: ' + sent);
    assert.ok(/"moments":\[\{"start":1,/.test(sent) && !/"start":8/.test(sent), 'only the ticked moment');
    assert.ok(/C:\/v\/talk\.mp4/.test(sent), 'the footage, so the right sequence is checked');
    assert.ok(p.evalVm('!!ZOOM.done'));
    p.evalVm('closeReview()');
    assert.strictEqual(p.evalVm('ZOOM'), null);
  } finally { p.close(); }
  const q = loadPanel({ hostApp: 'AEFT' });
  try {
    await flush(10);
    assert.strictEqual(q.els('revZoom').style.display, 'none', 'After Effects: no 🔍 button');
  } finally { q.close(); }
});

await t('4n. ✂ text cuts (1.16.24): strike words next to the caption; they go out with Clean up and leave the text', async () => {
  let reply = null;
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/amh_cleanupPrepare/.test(jsx)) return JSON.stringify(reply);
    if (/amh_cleanupSome/.test(jsx)) return JSON.stringify({ ok: true, removedSeconds: 1 });
    return JSON.stringify(defaultCsiReply);
  } });
  try {
    await flush(10);
    p.evalVm('LICENSED = true; renderPreview = async () => {}; lastCues = [' +
      '{ start: 0, end: 3, text: "ዛሬ ስለ ቡና እናወራለን" }, { start: 3, end: 5, text: "ይህንን ቁረጡ" }, { start: 5, end: 7, text: "ጥሩ ነው" }];');
    const tmp = path.join(os.tmpdir(), 'amh_review_' + Date.now() + '.srt');
    fs.writeFileSync(tmp, '1\n00:00:01,000 --> 00:00:02,000\nx\n');
    await p.evalVm('openReview(' + JSON.stringify(tmp) + ', "talk.mp4", 0, {})');
    p.evalVm('setPreviewMedia([{ path: "C:/v/talk.mp4", offset: 0 }])');
    // the ✂ button sits next to ★ in every caption box
    const row0 = p.els('reviewList').children[0];
    const find = (n, cls) => { if (n.className && String(n.className).split(' ').indexOf(cls) >= 0) return n; for (const c of (n.children || [])) { const f = find(c, cls); if (f) return f; } return null; };
    assert.ok(find(row0, 'cut-word') && find(row0, 'pop-word'), 'the ✂ button is right next to the caption');
    // cursor inside "ቡና" (half a word grows to the whole word), then the whole 2nd caption
    assert.ok(p.evalVm('toggleTextCut(0, 7, 8)'));
    assert.strictEqual(p.evalVm('reviewCues[0].text'), 'ዛሬ ስለ ~ቡና~ እናወራለን');
    assert.ok(p.evalVm('toggleTextCut(1, 0, 9)'));
    assert.strictEqual(p.evalVm('reviewCues[1].text'), '~ይህንን ቁረጡ~');
    // shown struck through (red) right in the caption
    const row = p.els('reviewList').children[0];
    assert.ok(find(row, 'cut'), 'the struck word is marked in the caption');
    // ✂ again: kept; undo brings the strike back
    p.evalVm('toggleTextCut(0, 8, 8)');
    assert.strictEqual(p.evalVm('reviewCues[0].text'), 'ዛሬ ስለ ቡና እናወራለን');
    p.evalVm('undoReview()');
    assert.strictEqual(p.evalVm('reviewCues[0].text'), 'ዛሬ ስለ ~ቡና~ እናወራለን');
    // styled captions never show the marks
    assert.ok(!/~/.test(p.evalVm('JSON.stringify(styleCues(reviewCues))')));
    // ✂ Edit with text (1.54: its own button) lists them, ticked; Clean
    // silence lists only pauses / repeats / sounds
    p.els('cleanupPanel').style.display = '';
    await p.evalVm('analyzeCleanup(null)');
    p.evalVm('CLEAN_MODE = "silence"');
    assert.ok(JSON.parse(p.evalVm('JSON.stringify(cleanupShown().every((x) => x.kind !== "text"))')), 'Clean silence never shows the ✂ words');
    p.evalVm('CLEAN_MODE = "text"');
    assert.ok(JSON.parse(p.evalVm('JSON.stringify(cleanupShown().every((x) => x.kind === "text"))')), 'Edit with text shows only the ✂ words');
    // 1.55: a click on the button's icon (gone by the time the click reaches
    // the page: the label is re-drawn) or on Clean silence keeps the list open
    const node = (id) => ({ matches: (sel) => sel.split(',').some((x) => x.trim() === '#' + id) });
    const pageClick = (path) => (p.document._listeners.click || []).forEach((fn) => fn({ target: { closest: () => null }, composedPath: () => path }));
    for (const [mode, id] of [['silence', 'revSilence'], ['text', 'revCleanup']]) {
      p.els('cleanupPanel').style.display = 'none';
      p.evalVm('toggleCleanupPanel(' + JSON.stringify(mode) + ')');
      pageClick([{}, node(id)]);
      assert.notStrictEqual(p.els('cleanupPanel').style.display, 'none', id + ': the list stays open after its own click');
    }
    pageClick([{}]);
    assert.strictEqual(p.els('cleanupPanel').style.display, 'none', 'a click elsewhere closes it');
    const items = JSON.parse(p.evalVm('JSON.stringify(CLEAN.items.filter((x) => x.kind === "text").map((x) => [x.text, x.on, x.start, x.end]))'));
    assert.deepStrictEqual(items.map((x) => [x[0], x[1]]), [['ቡና', true], ['ይህንን ቁረጡ', true]]);
    assert.deepStrictEqual([items[1][2], items[1][3]], [3, 5], 'a whole caption: its exact times');
    // cut: the struck words leave the text, the struck caption is gone
    reply = { ok: true, sequence: 'talk - clean', sequenceID: 's2', fps: 25, original: 'talk',
      list: JSON.parse(p.evalVm('JSON.stringify(mergeRanges(cleanupSelected()).map((c) => [c.start, c.end]))')) };
    await p.evalVm('applyCleanup()');
    const after = JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => c.text))'));
    assert.deepStrictEqual(after, ['ዛሬ ስለ እናወራለን', 'ጥሩ ነው']);
    p.evalVm('closeReview()');
  } finally { p.close(); }
});

await t('4o. panel polish (1.16.25): what will be captioned, the review step bar, keyboard shortcuts', async () => {
  let clipReply = { ok: true, name: 'interview.mp4', duration: 754, via: 'selected' };
  let seqReply = { ok: true, sequence: 'Episode 3', clips: [{ timelineStart: 10, duration: 100 }, { timelineStart: 120, duration: 50 }] };
  const p = loadPanel({ csiRaw: (jsx) => {
    if (/amharic_getSelectedClip/.test(jsx)) return JSON.stringify(clipReply);
    if (/amharic_getSequenceInfo/.test(jsx)) return JSON.stringify(seqReply);
    return JSON.stringify(defaultCsiReply);
  } });
  try {
    await flush(10);
    // ── the line under Source
    p.evalVm('SOURCE = "clip"');
    await p.evalVm('refreshSourceLine(true)');
    assert.ok(/interview\.mp4 · 12:34/.test(p.els('srcLine').textContent), p.els('srcLine').textContent);
    assert.ok(/ok/.test(p.els('srcLine').className));
    clipReply = { ok: true, name: 'interview.mp4', duration: 30, via: 'playhead (no explicit selection found)' };
    await p.evalVm('refreshSourceLine(true)');
    assert.ok(/playhead|ማጫወቻው/.test(p.els('srcLine').textContent), 'says it is the clip under the playhead');
    clipReply = { ok: false, error: 'No clip found' };
    await p.evalVm('refreshSourceLine(true)');
    assert.ok(/warn/.test(p.els('srcLine').className) && /⚠/.test(p.els('srcLine').textContent), 'nothing to use: says what to do');
    p.evalVm('SOURCE = "whole"');
    await p.evalVm('refreshSourceLine(true)');
    assert.ok(/Episode 3 · 2 .* · 2:40/.test(p.els('srcLine').textContent), p.els('srcLine').textContent);
    // 1.95.56 Work Area shows the part that gets captions (it read exactly like Whole Edit)
    p.evalVm('SOURCE = "work"');
    seqReply = Object.assign({}, seqReply, { inPoint: 30, outPoint: 140 });
    await p.evalVm('refreshSourceLine(true)');
    assert.ok(/^▶ Work Area 0:30–2:20 · 2 clips$/.test(p.els('srcLine').textContent), p.els('srcLine').textContent);
    assert.strictEqual(await p.evalVm('refreshSourceLine(false)'), null, 'not asked again within 1.5 s');
    // 1.95.56 a source picked while the last look was still out: the newer one wins
    p.evalVm('SOURCE = "whole"');
    const first = p.evalVm('refreshSourceLine(true)');
    p.evalVm('SOURCE = "clip"');
    clipReply = { ok: true, name: 'interview.mp4', duration: 754, via: 'selected' };
    assert.strictEqual(await p.evalVm('refreshSourceLine(true)'), null, 'busy: queued');
    await first;
    await flush(5);
    assert.ok(/interview\.mp4 · 12:34/.test(p.els('srcLine').textContent), 'Selected Clip shows the clip, not the sequence: ' + p.els('srcLine').textContent);
    // 1.95.56 an empty timeline: looked at again by itself, never a timeline with clips
    p.evalVm('SOURCE = "whole"');
    seqReply = { ok: false, error: 'No active sequence. Open one first.' };
    await p.evalVm('refreshSourceLine(true)');
    assert.ok(p.evalVm('SRC_RETRY !== null'), 'no sequence: it looks again soon');
    seqReply = { ok: true, sequence: 'Episode 3', clips: [{ timelineStart: 10, duration: 100 }] };
    await p.evalVm('refreshSourceLine(true)');
    assert.ok(p.evalVm('SRC_RETRY === null'), 'clips on the timeline: no polling');
    assert.ok(/Episode 3 · 1 /.test(p.els('srcLine').textContent), p.els('srcLine').textContent);
    p.evalVm('srcRetry(false)');
    // ── the review step bar
    p.evalVm('SOURCE = "clip"; LICENSED = true; renderPreview = async () => {}; lastCues = [' +
      '{ start: 0, end: 2, text: "ሰላም ናችሁ" }, { start: 2, end: 4, text: "ዛሬ ስለ ቡና", doubt: [[3, 5]] }, { start: 4, end: 6, text: "ጥሩ ነው" }];');
    const tmp = path.join(os.tmpdir(), 'amh_review_' + Date.now() + '.srt');
    fs.writeFileSync(tmp, '1\n00:00:01,000 --> 00:00:02,000\nx\n');
    await p.evalVm('openReview(' + JSON.stringify(tmp) + ', "talk.mp4", 0, {})');
    p.evalVm('instantCutOn = () => false; syncReviewSteps()');   // the marking mode (before 1.93)
    const txt = (id) => p.els(id).textContent;
    // 1.54: no numbered steps — Text and Clean up on top, Zoom an icon;
    // Style and Place only at the bottom (the style row, the Place button)
    assert.ok(!/[①②③④⑤]/u.test(txt('stepText') + txt('revCleanup')), txt('stepText'));
    const doubts = p.evalVm('reviewDoubtCount()');
    if (doubts) assert.ok(/⚠ \d/.test(txt('stepText')) && /warn/.test(p.els('stepText').className), 'doubtful words left: orange, with the count');
    assert.ok(/^✂ \S/.test(txt('revCleanup')), txt('revCleanup'));
    // 1.95.90 (owner: "remove anything unnecessary on top"): one row - no Auto zoom;
    // Follow Premiere and Files in the ⋯ menu
    assert.strictEqual(p.els('revZoom').style.display, 'none', 'no Auto zoom button');
    const more = p.evalVm('!!REV_MORE');
    assert.ok(more, 'a ⋯ menu in Premiere');
    assert.strictEqual(p.evalVm('$("revFollow").parentNode === REV_MORE.parentNode.children[1] && $("reviewExport").parentNode === REV_MORE.parentNode.children[1]'), true, 'Follow Premiere and Files are in it');
    assert.ok(/Follow Premiere/.test(txt('revFollow')) && /SRT, VTT, TXT/.test(txt('reviewExport')), txt('revFollow') + ' / ' + txt('reviewExport'));
    p.evalVm('REV_MORE.fire ? REV_MORE.fire("click") : REV_MORE.click()');
    assert.strictEqual(p.evalVm('REV_MORE.parentNode.classList.contains("open") && REV_MORE.getAttribute("aria-expanded")'), 'true', 'the ⋯ opens its menu');
    assert.strictEqual(p.els('stepStyle').style.display, 'none', 'Style is at the bottom only');
    assert.strictEqual(p.els('stepPlace').style.display, 'none', 'Place is at the bottom only');
    p.evalVm('CLEAN = { done: { sequence: "x" }, items: [] }; ZOOM = { done: { zoomed: 1 }, items: [] }; syncReviewSteps();');
    assert.ok(/✓/.test(txt('revCleanup')) && /done/.test(p.els('revCleanup').className), 'a finished step gets ✓');
    p.evalVm('CLEAN = null; ZOOM = null;');
    // ── shortcuts in a caption: Ctrl+B = ★, Ctrl+D = ✂, Ctrl+↓ = next caption
    const ta = (i) => { const row = p.els('reviewList').children[i]; const f = (n) => { if (n.tagName === 'TEXTAREA') return n; for (const c of (n.children || [])) { const x = f(c); if (x) return x; } return null; }; return f(row); };
    let a = ta(0);
    a.selectionStart = 0; a.selectionEnd = 3;
    a.fire('keydown', { key: 'b', ctrlKey: true, metaKey: false, preventDefault() {} });
    assert.strictEqual(p.evalVm('reviewCues[0].text'), '*ሰላም* ናችሁ', 'Ctrl+B = ★');
    a = ta(2);
    a.selectionStart = 0; a.selectionEnd = 2;
    a.fire('keydown', { key: 'd', ctrlKey: true, metaKey: false, preventDefault() {} });
    assert.strictEqual(p.evalVm('reviewCues[2].text'), '~ጥሩ~ ነው', 'Ctrl+D = ✂');
    p.evalVm('closeReview()');
  } finally { p.close(); }
  // the desktop app has no Premiere to ask: no line
  const q = loadPanel({ hostApp: 'AEFT' });
  try {
    await flush(10);
    q.evalVm('SOURCE = "clip"');
    await q.evalVm('refreshSourceLine(true)');
    assert.ok(/⚠|▶/.test(q.els('srcLine').textContent), 'After Effects: the line works too');
    q.evalVm('syncReviewSteps()');
    assert.strictEqual(q.els('revCleanup').style.display, 'none', 'After Effects: no Clean up / Zoom steps');
  } finally { q.close(); }
});

await t('4p. exact word times (1.16.26): <srt>.words.json from the engine reaches the review', async () => {
  const p = loadPanel({});
  try {
    await flush(10);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_wt_'));
    const srt = path.join(dir, 'x.srt');
    fs.writeFileSync(srt, '1\n00:00:02,000 --> 00:00:03,100\nዛሬ ስለ ቡና\n\n2\n00:00:04,000 --> 00:00:05,000\nጥሩ ነው\n');
    fs.writeFileSync(srt + '.words.json', JSON.stringify({ 1: [[2.0, 2.3], [2.35, 2.55], [2.6, 3.1]] }));
    const cues = JSON.parse(p.evalVm('JSON.stringify(withDoubts(normalizeCues(parseSrt(fs.readFileSync(' + JSON.stringify(srt) + ', "utf8"))), ' + JSON.stringify(srt) + '))'));
    assert.deepStrictEqual(cues[0].wt, [[2.0, 2.3], [2.35, 2.55], [2.6, 3.1]]);
    assert.strictEqual(cues[1].wt, undefined, 'no times for that caption: estimated');
    fs.unlinkSync(srt + '.words.json');
    const none = JSON.parse(p.evalVm('JSON.stringify(withDoubts(normalizeCues(parseSrt(fs.readFileSync(' + JSON.stringify(srt) + ', "utf8"))), ' + JSON.stringify(srt) + '))'));
    assert.strictEqual(none[0].wt, undefined, 'no file (older engine, cache): estimated as before');
  } finally { p.close(); }
});

await t('5. review: cache-hit transcribe -> edit -> export (speaker tags) -> nudge -> add -> discard', async () => {
  const fixture = path.join(REPO, 'tools', 'test', 'fixtures', 'twospeaker.wav');
  assert.ok(fs.existsSync(fixture), 'fixture present');
  const key = cacheKeyFor(fixture, { cap:'grouped', group:3, chars:42, speakers:false })   // 1.94.6: 3 words is the default;
  const snap = snapshotCache();
  try {
    const base = snap !== null ? JSON.parse(snap) : {};
    base[key] = { srt: CACHE_SEED_SRT, transcript: '', at: Date.now() };
    restoreCache(JSON.stringify(base));

    const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_dom_export_'));
    const p = loadPanel({ folderDialog: () => ({err:0, data:[exportDir]}) });
    try {
      await flush(10);
      p.els('fileInput').files = [{ path: fixture, name: 'twospeaker.wav' }];
      p.els('fileInput').fire('change');
      await flush(40);

      assert.ok(p.els('review').classList.contains('show'), 'review overlay open');
      assert.strictEqual(p.els('reviewList').children.length, 2, 'two captions listed');
      assert.strictEqual(p.els('reviewCount').textContent, '2 captions');

      // speaker label stripped in editor
      const row0 = p.els('reviewList').children[0];
      const ta0  = row0.children[1].children[0];   // text box: textarea + the marked copy behind it
      assert.strictEqual(ta0.value, CUE1, 'first cue text in editor');

      // edit first caption
      const EDITED = '\u12e8\u1274\u1235\u1274\u12ab\u1208 \u1325\u123d\u134d\u134d \u12a5\u1295\u12f5\u1275 \u1290\u1205';
      ta0.value = EDITED;
      ta0.fire('input');

      // export to the chosen folder (1.95.57: chosen once, remembered; the click itself asks nothing)
      p.evalVm('saveSettings({ exportDir: ' + JSON.stringify(exportDir) + ' })');
      p.els('reviewExport').fire('click');
      await flush(20);

      const srt = fs.readFileSync(path.join(exportDir, 'twospeaker.srt'), 'utf8');
      const vtt = fs.readFileSync(path.join(exportDir, 'twospeaker.vtt'), 'utf8');
      const txt = fs.readFileSync(path.join(exportDir, 'twospeaker.txt'), 'utf8');
      // Viewers see a "– " dash where the speaker changes, never "[S1]".
      has(srt, EDITED, 'SRT edited cue');
      has(srt, '– ' + CUE2, 'SRT marks the speaker change with a dash');
      assert.ok(srt.indexOf('[S1]') < 0 && srt.indexOf('[S2]') < 0, 'no [S1]/[S2] in the saved SRT');
      assert.ok(srt.indexOf('00:00:01,000 --> 00:00:03,000') >= 0, 'SRT times present');
      has(vtt, '<v S1>' + EDITED + '</v>', 'VTT voice tag');
      has(txt, 'Speaker 1: ' + EDITED, 'TXT speaker line');

      // nudge first cue back 0.1s
      // ⋯ menu → first item (−0.1s)
      const more0 = p.els('reviewList').children[0].children[2].children[2];
      more0.children[0].fire('click');
      assert.ok(more0.classList.contains('open'), '⋯ opens the menu');
      more0.children[1].children[0].fire('click');
      const rowB = p.els('reviewList').children[0];
      assert.strictEqual(rowB.children[0].children[0].value, '0:00.90', 'nudged start: ' + rowB.children[0].children[0].value);

      // add cue -> 3
      p.els('reviewAdd').fire('click');
      await flush(5);                    // 1.95.58 it asks Premiere where the playhead is first
      assert.strictEqual(p.els('reviewList').children.length, 3);
      assert.strictEqual(p.els('reviewCount').textContent, '3 captions');

      // discard closes
      p.els('reviewDiscard').fire('click');
      assert.ok(!p.els('review').classList.contains('show'), 'review closed');
      assert.ok(/Discarded/.test(p.els('logBox').textContent), 'discard logged');
    } finally {
      p.close();
      try { fs.rmSync(exportDir, { recursive:true, force:true }); } catch(e) {}
    }
  } finally { restoreCache(snap); }
});


await t('5b. review: Premiere placement=false keeps review open and reports failure', async () => {
  const fixture = path.join(REPO, 'tools', 'test', 'fixtures', 'twospeaker.wav');
  const key = cacheKeyFor(fixture, { cap:'grouped', group:3, chars:42, speakers:false })   // 1.94.6: 3 words is the default;
  const snap = snapshotCache();
  try {
    const base = snap !== null ? JSON.parse(snap) : {};
    base[key] = { srt: CACHE_SEED_SRT, transcript: '', at: Date.now() };
    restoreCache(JSON.stringify(base));
    const p = loadPanel({
      csiReply: { ok:true, captionItemName:'Caption', placed:false,
        requestedStart:0, landedStart:null, landedEnd:null,
        note:'all Premiere placement methods failed' }
    });
    try {
      await flush(10);
      p.els('fileInput').files = [{ path: fixture, name: 'twospeaker.wav' }];
      p.els('fileInput').fire('change');
      await flush(40);
      assert.ok(p.els('review').classList.contains('show'), 'review opens before placement');
      p.els('reviewPlace').fire('click');
      await flush(30);
      assert.ok(p.els('review').classList.contains('show'), 'review stays open when placement fails');
      assert.ok(/ERROR|Premiere|placement/i.test(p.els('logBox').textContent), 'failure is visible');
      assert.ok(!/Captions added/.test(p.els('logBox').textContent), 'no false success message');
    } finally { p.close(); }
  } finally { restoreCache(snap); }
});

await t('5c. trial: a charge the server denies stops the engine (no ticket, nothing made)', async () => {
  const p = loadPanel({ fetch: trialServer({ deny: true }) });
  try {
    await flush(10);
    p.evalVm('LICENSED = false; activeRunId = "run-deny"; ENGINE_AUTH = null; reviewTrialCharged = false;');
    let err = '';
    try { await p.evalVm('engineAuth(60)'); } catch (e) { err = String(e && e.message); }
    assert.strictEqual(err, 'trial used up', 'denied -> the engine never starts');
    assert.strictEqual(p.evalVm('reviewTrialCharged'), false);
    assert.strictEqual(p.evalVm('TRIAL_CHARGED_RUN'), null, 'nothing to give back');
    assert.ok(/free minutes are used up/i.test(p.evalVm('humanError("trial used up")')), 'said in plain words');
  } finally { p.close(); }
  const off = loadPanel({});
  try {
    off.evalVm('LICENSED = false; activeRunId = "run-off"; ENGINE_AUTH = null; apiPost = async () => null;');
    let err = '';
    try { await off.evalVm('engineAuth(60)'); } catch (e) { err = String(e && e.message); }
    assert.strictEqual(err, 'free caption needs internet', 'offline -> needs internet');
  } finally { off.close(); }
});

await t('5d2. 1.94.71 Make captions with no free minutes left: the buy offer opens (plans, refund, who to pay, Buy first)', async () => {
  const p = loadPanel({ fetch: trialServer() });
  try {
    await flush(10);
    p.evalVm("LICENSED = false; TRIAL_MIN = { status: 'used' }; trialRemaining = () => 0; trialMoreMinutes = () => 0;");
    assert.strictEqual(p.evalVm('assertCanRun(null)'), false, 'nothing runs');
    const card = p.els('trialCard');
    assert.ok(card.classList.contains('show') && card.classList.contains('tc-last'), 'the buy card opens at once (it was only a log line)');
    assert.strictEqual(p.els('tcLastTitle').textContent, 'Your free minutes are used up');
    assert.ok(/btn-primary/.test(p.els('tcBuy').className), 'Buy is the main button');
    const html = fs.readFileSync(path.join(REPO, 'panel', 'index.html'), 'utf8').split('id="trialCard"')[1].split('<!-- First-run')[0];
    assert.ok(/class="tc-offer"[^>]*>.*1 year.*ETB 2,500/.test(html) && /14 days/.test(html) && /KALEB TEGEGEN/.test(html), 'the card has the plans, the refund, who to pay');
    p.evalVm('hideTrialCard()');
    p.evalVm("TRIAL_MIN = { status: 'expired' };");
    p.evalVm('assertCanRun(null)');
    assert.ok(card.classList.contains('show'), 'again when the trial time ended');
    assert.strictEqual(p.els('tcLastTitle').textContent, 'Your free trial has ended');
    p.evalVm('hideTrialCard(); LICENSED = true;');
    assert.strictEqual(p.evalVm('assertCanRun(null)'), true);
    assert.ok(!card.classList.contains('show'), 'a license: no card');
  } finally { p.close(); }
});

await t('5d3. 1.94.72 the first captions (trial users, once): three tips beside the progress, the job never waits', async () => {
  const p = loadPanel({ fetch: trialServer() });
  try {
    await flush(10);
    p.evalVm("modelUi('running', 1)"); assert.ok(p.els('modelCard').classList.contains('dl-going'), 'Pause is quiet while the model downloads');
    p.evalVm("modelUi('paused')"); assert.ok(!p.els('modelCard').classList.contains('dl-going'), 'Resume is the green button again');
    // 1.95.106: the panel's first job starts at once; the tips stand under its progress
    const tips = p.els('runTips');
    tips.style.display = 'none';
    p.evalVm("LICENSED = true; saveSettings({ audioTipSeen: false }); setBusy(true); setBusy(false);");
    assert.ok(tips.style.display === 'none' && !p.evalVm('loadSettings().audioTipSeen'), 'a paying user never sees them');
    p.evalVm("LICENSED = false; runFailed = false; cancelRequested = false; setBusy(true);");
    assert.strictEqual(tips.style.display, '', 'the first job: the tips show while it works');
    p.evalVm("cancelRequested = true; setBusy(false);");
    assert.strictEqual(tips.style.display, 'none', 'and go when it stops');
    p.evalVm("cancelRequested = false; setBusy(true);");
    assert.strictEqual(tips.style.display, '', 'a cancelled job leaves them for the next one');
    p.evalVm("setBusy(false); setBusy(true);");
    assert.strictEqual(tips.style.display, 'none', 'never again after the first captions');
    p.evalVm("setBusy(false); saveSettings({ audioTipSeen: false });");
    // 1.95.105: the Studio's first job never waits; its tips stand beside the progress
    p.evalVm("LICENSED = false; globalThis.__done = false; globalThis.__due = audioTipInline(); audioTipWait().then(() => { __done = true; });");
    await flush(3);
    assert.ok(p.evalVm('__done'), 'the Studio job starts at once, no window over it');
    assert.ok(p.evalVm('__due && audioTipInline() && !audioTipDue()'), 'the tips show while it works, this once');
    const app = (f) => require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', f), 'utf8');
    assert.ok((app('studio_script.js').match(/ tipsTo\(card\);/g) || []).length === 2 && app('studio_script.js').includes('tg.click()'), 'tips and the Telegram way out where the customer waits');
    assert.ok(app('studio.js').includes("btn('st-btn', '▶ ' + tx('በናሙና") && app('studio.js').includes('dropCard.after(mc)'), 'the home has one green button');
    assert.ok(/captionsReady\(.*\n\s+firstLook\(\);/.test(app('studio_edit.js').replace(/\r/g, '')) && app('studio_edit.js').includes('if (!c || playing || time() > 0.05) return;'), 'ready: the first caption is on the picture, a moved playhead stays');
    assert.ok(app('studio_subs.js').includes('fontUrls(styleOpts(STYLE).font, s.fonts)') && app('studio_subs.js').includes('fonts: (made && made.fonts) || []'), 'the player loads the font of the look (Bold was thin before the export)');
    const html = fs.readFileSync(path.join(REPO, 'panel', 'index.html'), 'utf8');
    assert.ok(/mute the music track/.test(html) && /Enter = right/.test(html) && !/audioTipCard/.test(html), 'the tips, and no window');
  } finally { p.close(); }
});

await t('5d. after a free caption: next-step card (message us while one is left, Buy after the last); never on a denied charge', async () => {
  const fixture = path.join(REPO, 'tools', 'test', 'fixtures', 'twospeaker.wav');
  const key = cacheKeyFor(fixture, { cap:'grouped', group:3, chars:42, speakers:false })   // 1.94.6: 3 words is the default;
  const snap = snapshotCache();
  try {
    const base = snap !== null ? JSON.parse(snap) : {};
    base[key] = { srt: CACHE_SEED_SRT, transcript: '', at: Date.now() };
    restoreCache(JSON.stringify(base));
    const p = loadPanel({ fetch: trialServer() });
    try {
      await flush(10);
      p.evalVm('var __opened = null; cep.util.openURLInDefaultBrowser = (u) => { __opened = u; };');
      const card = p.els('trialCard');
      // A free job is charged when the engine starts (here: 300 s of 1200);
      // the last one is set as its charge would leave it (0 left).
      const charge = [300];
      const run = async () => {
        if (charge.length) {
          p.evalVm('ENGINE_AUTH = null; activeRunId = "run-" + Math.random();');
          await p.evalVm('engineAuth(' + charge.shift() + ')');
        } else {
          p.evalVm('TRIAL_CARD_DUE = { remaining: 0, cut: null };');
        }
        p.els('fileInput').files = [{ path: fixture, name: 'twospeaker.wav' }];
        p.els('fileInput').fire('change');
        await flush(40);
        assert.ok(p.els('review').classList.contains('show'), 'review open');
        assert.ok(!card.classList.contains('show'), 'the card never covers the review');
      };

      // 1st free caption, placed: messaging us is the main action.
      await run();
      p.els('reviewPlace').fire('click');
      await flush(30);
      assert.ok(card.classList.contains('show'), 'card after the first free caption');
      assert.ok(card.classList.contains('tc-left') && !card.classList.contains('tc-last'));
      assert.strictEqual(p.els('tcLeftText').textContent, 'You have 15:00 free minutes left.');
      assert.ok(/btn-primary/.test(p.els('tcGroup').className) && !/btn-primary/.test(p.els('tcBuy').className));
      p.els('tcGroup').fire('click');
      assert.strictEqual(p.evalVm('__opened'), 'https://t.me/AmharicCaptionPro', 'opens a chat with us, not the group (members cannot write there)');
      assert.ok(!card.classList.contains('show'), 'and closes');

      // 2nd (last) free caption, discarded: Buy is the main action and starts the normal purchase.
      await run();
      p.els('reviewDiscard').fire('click');
      await flush(10);
      assert.ok(card.classList.contains('show') && card.classList.contains('tc-last'), 'last-caption card, even after discard');
      assert.ok(/btn-primary/.test(p.els('tcBuy').className));
      p.els('tcBuy').fire('click');
      // 1.41: Buy shows the QR (buy on the phone) for the bot link with this Machine ID
      assert.ok(p.els('buyQrCard').classList.contains('show'), 'the QR card shows');
      assert.match(String(p.els('buyQr').dataset.url), /^https:\/\/t\.me\/AmharicCaptionsBot\?start=m_/, 'Buy opens the bot with this Machine ID');
      assert.ok(!card.classList.contains('show'));
    } finally { p.close(); }

    // A longer video than the minutes left: the card says what was covered.
    const c = loadPanel({ fetch: trialServer({ left: 600 }) });
    try {
      await flush(10);
      c.evalVm('ENGINE_AUTH = null; activeRunId = "run-cut";');
      await c.evalVm('engineAuth(1500)');
      assert.strictEqual(c.evalVm('TRIAL_CUT'), 600, 'the free minutes cover 10:00 of a 25-minute video');
      c.evalVm('showTrialCardIfDue()');
      const cc = c.els('trialCard');
      assert.ok(cc.classList.contains('show') && cc.classList.contains('tc-cut'), 'the "rest needs a license" card');
      assert.strictEqual(c.els('tcCutText').textContent, 'Your free minutes covered the first 10:00 of this video.');
      assert.ok(/btn-primary/.test(c.els('tcBuy').className), 'Buy first');
    } finally { c.close(); }

    // A cached run (no engine) charges nothing and shows no card.
    const q = loadPanel({ fetch: trialServer({ onUse: () => { throw new Error('charged'); } }) });
    try {
      await flush(10);
      q.els('fileInput').files = [{ path: fixture, name: 'twospeaker.wav' }];
      q.els('fileInput').fire('change');
      await flush(50);
      assert.ok(q.els('review').classList.contains('show'), 'cached result opens');
      assert.ok(!q.els('trialCard').classList.contains('show'), 'no card when no free minutes were used');
    } finally { q.close(); }
  } finally { restoreCache(snap); }
});

await t('6. batch cache: per-clip keys, unchanged clips served from cache, edit re-transcribes only the changed clip', async () => {
  const fast = path.join(REPO, 'tools', 'test', 'fixtures', 'fast.wav');
  const ts   = path.join(REPO, 'tools', 'test', 'fixtures', 'twospeaker.wav');
  assert.ok(fs.existsSync(fast) && fs.existsSync(ts), 'fixtures present');

  // Fake warm worker: records which clips were (re-)transcribed and emits
  // deterministic per-clip cues tagged with a generation counter.
  const sends = [];
  const snap = snapshotCache();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_dom_batch_'));
  const out = (n) => path.join(outDir, 'o' + n + '.srt');
  try {
    const p = loadPanel({
      hooks: {
        warmStart: () => true,
        warmSend: async (req) => {
          sends.push(req.batch.map((b) => b.name));
          const gen = sends.length;
          const cues = req.batch.map((b) => ({
            start: b.offset + 0.5, end: b.offset + 2.5,
            text: 'clip ' + path.basename(b.name || 'clip', path.extname(b.name || '')) + ' gen' + gen
          }));
          fs.writeFileSync(req.out_srt, p.evalVm('srtFromCues')(cues), 'utf8');
          return { text: cues.map((c) => c.text).join('\n') };
        }
      }
    });
    try {
      const clipCacheKey = p.evalVm('clipCacheKey');
      const cacheKeyRef  = p.evalVm('cacheKey');
      const srtFromCues  = p.evalVm('srtFromCues');
      const transcribeBatch = p.evalVm('transcribeBatch');

      const itA = (o, d) => ({ name: 'fast.wav', sourcePath: fast, sourceIn: 0, duration: d, offset: o, cached: null, wav: fast });
      const itB = (o, d) => ({ name: 'twospeaker.wav', sourcePath: ts, sourceIn: 0, duration: d, offset: o, cached: null, wav: ts });

      // Seed a SINGLE-clip cache entry for A (whole-file key). The batch path
      // must serve A from it — clipCacheKey shares the single-clip dimensions.
      // cacheLoad() is lazy, so writing before the first transcribeBatch works.
      const seeded = JSON.parse(snap || '{}');
      seeded[cacheKeyRef(fast, { sourceIn: 0, duration: 3 }, 0)] =
        { srt: srtFromCues([{ start: 0.5, end: 2.5, text: 'single-clip cueA' }]), transcript: '', at: 0 };
      restoreCache(JSON.stringify(seeded));

      // Run 1: A is cached from the single-clip path, B is new → only B transcribed.
      const r1 = await transcribeBatch([itA(0, 3), itB(3, 4)], out(1), () => {});
      assert.strictEqual(r1.cached, false, 'run1 not all-cached');
      assert.deepStrictEqual(sends, [['twospeaker.wav']], 'run1 transcribes only the new clip');
      const s1 = fs.readFileSync(out(1), 'utf8');
      has(s1, 'single-clip cueA', 'run1 SRT carries the single-clip cue from cache');
      has(s1, 'clip twospeaker gen1', 'run1 B transcribed fresh');

      // Run 2: identical items → all cached, worker untouched, byte-identical SRT.
      const r2 = await transcribeBatch([itA(0, 3), itB(3, 4)], out(2), () => {});
      assert.strictEqual(r2.cached, true, 'run2 all-cached');
      assert.strictEqual(sends.length, 1, 'run2 re-transcribes nothing');
      assert.strictEqual(fs.readFileSync(out(2), 'utf8'), s1, 'run2 output identical to run1');

      // Run 3: B edited (duration 4 -> 6) → its key changes → only B resubmits.
      const keyB1 = clipCacheKey(itB(3, 4));
      const keyB2 = clipCacheKey(itB(3, 6));
      assert.notStrictEqual(keyB2, keyB1, 'edit changes the clip key');
      const r3 = await transcribeBatch([itA(0, 3), itB(3, 6)], out(3), () => {});
      assert.strictEqual(r3.cached, false, 'run3 not all-cached');
      assert.deepStrictEqual(sends, [['twospeaker.wav'], ['twospeaker.wav']], 'run3 re-sends only B');
      const s3 = fs.readFileSync(out(3), 'utf8');
      has(s3, 'single-clip cueA', 'run3 A still served from cache');
      has(s3, 'clip twospeaker gen2', 'run3 B re-transcribed with fresh cues');
      assert.strictEqual(s3.indexOf('clip twospeaker gen1'), -1, 'run3 stale B cues gone');

      // Granularity, not a global overwrite: the old B entry survives.
      const cache = JSON.parse(snapshotCache() || '{}');
      assert.ok(cache[keyB1] && cache[keyB1].srt, 'old B entry retained');
      assert.ok(cache[keyB2] && cache[keyB2].srt, 'new B entry stored');
    } finally { p.close(); }
  } finally {
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) {}
    restoreCache(snap);
  }
});

await t('7. batch cache unit: key determinism, attribution windows, srtFromCues mirrors core', async () => {
  const p = loadPanel({ hooks: { warmStart: () => true, warmSend: async () => ({ ok: true }) } });
  try {
    const fast = path.join(REPO, 'tools', 'test', 'fixtures', 'fast.wav');
    const ts   = path.join(REPO, 'tools', 'test', 'fixtures', 'twospeaker.wav');
    const clipCacheKey  = p.evalVm('clipCacheKey');
    const attributeCues = p.evalVm('attributeCues');
    const srtFromCues   = p.evalVm('srtFromCues');
    const srtTextFromCues = p.evalVm('srtTextFromCues');

    const base = (src, d, o, si) => ({ name: src, sourcePath: src, sourceIn: si || 0, duration: d, offset: o || 0, cached: null });
    const k = (it) => clipCacheKey(it);
    assert.strictEqual(k(base(fast, 3, 0)), k(base(fast, 3, 0)), 'same path/range/offset -> same key');
    assert.notStrictEqual(k(base(fast, 3, 0)), k(base(fast, 5, 0)),   'duration change busts key');
    assert.notStrictEqual(k(base(fast, 3, 0)), k(base(fast, 3, 2)),   'offset change busts key');
    assert.notStrictEqual(k(base(fast, 3, 0)), k(base(fast, 3, 0, 1)), 'sourceIn change busts key');
    assert.notStrictEqual(k(base(fast, 3, 0)), k(base(ts, 3, 0)),     'source path change busts key');

    const items = [{ offset: 0, duration: 3 }, { offset: 3, duration: 4 }];
    const byItem = attributeCues([
      { start: 2.9, end: 3.0, text: 'a' },   // inside A window
      { start: 3.0, end: 3.2, text: 'b' },   // exact A end; A wins the overlap (first match)
      { start: 0.0, end: 1.0, text: 'c' },   // A start
      { start: 3.6, end: 3.8, text: 'd' },   // past A's 0.5s right-slack -> B window
      { start: 9.5, end: 10.0, text: 'e' }   // nearest fallback -> B
    ], items);
    // Spread into host arrays: vm-realm Arrays carry a different Array.prototype,
    // so deepStrictEqual would reject them on prototype identity alone.
    const gotA = [...byItem.get(items[0]).map((c) => c.text)];
    const gotB = [...byItem.get(items[1]).map((c) => c.text)];
    assert.deepStrictEqual(gotA, ['a', 'b', 'c'], 'clip A attribution');
    assert.deepStrictEqual(gotB, ['d', 'e'], 'clip B attribution');

    const cues = [
      { start: 1.25, end: 3.0, text: '\u1200\u120e \u12e3\u120d\u121d' },
      { start: 5.0, end: 6.5, text: '\u12a5\u1295\u12f0\u120d\u1293' }
    ];
    const formatted = srtFromCues(cues);
    assert.strictEqual(formatted, srtTextFromCues(cues), 'srtFromCues mirrors the core disk writer');
    has(formatted, '1\n00:00:01,250 --> 00:00:03,000', 'SRT block one');
    has(formatted, '2\n00:00:05,000 --> 00:00:06,500', 'SRT block two');
  } finally { p.close(); }
});


// A work area normally contains clips that play AT THE SAME TIME: dialogue
// plus a music bed, a J-cut, B-roll audio over an interview, a duplicated
// safety track. attributeCues() can only guess which clip produced a cue from
// its start time, so for overlapping clips it hands every cue to the first one.
// That used to duplicate captions on the second run: the second clip cached
// nothing, an empty entry reads back as a MISS, so it was transcribed again
// while the first clip replayed the same cues from cache — 3 captions became 6.
await t('8. work area: overlapping clips must not duplicate captions on re-run', async () => {
  const p = loadPanel({ hooks: { warmStart: () => true, warmSend: async () => ({ ok: true }) } });
  try {
    const overlappingItems = p.evalVm('overlappingItems');
    const it = (name, o, d) => ({ name, sourcePath: '/tmp/' + name, sourceIn: 0, duration: d, offset: o, cached: null });

    // adjacent clips (A ends exactly where B starts) are NOT overlapping —
    // this is the ordinary cut, and it must keep caching as before (test 6).
    const adjacent = [it('a.mov', 0, 3), it('b.mov', 3, 4)];
    assert.strictEqual(overlappingItems(adjacent).size, 0, 'a clean cut is not an overlap');

    // dialogue + music bed over the same 30s
    const stacked = [it('dialogue.mov', 0, 30), it('music.mp3', 0, 30)];
    assert.strictEqual(overlappingItems(stacked).size, 2, 'stacked tracks flagged');

    // J-cut: audio pulled 2s ahead of the video it belongs to
    const jcut = [it('iv_audio.mov', 8, 12), it('iv_video.mov', 10, 10)];
    assert.strictEqual(overlappingItems(jcut).size, 2, 'J-cut flagged');

    // a clip fully inside another (B-roll audio under a long interview)
    const nested = [it('long.mov', 0, 60), it('broll.mov', 10, 5)];
    assert.strictEqual(overlappingItems(nested).size, 2, 'nested clip flagged');

    // only the overlapping pair is penalised; an unrelated clip still caches
    const mixed = [it('d.mov', 0, 30), it('m.mp3', 0, 30), it('tail.mov', 40, 5)];
    const bad = overlappingItems(mixed);
    assert.strictEqual(bad.size, 2, 'only the overlapping pair is flagged');
    assert.ok(!bad.has(mixed[2]), 'the disjoint clip is still cacheable');
  } finally { p.close(); }
});


// End-to-end proof of the same bug through transcribeBatch: two clips that
// share timeline time, transcribed twice. The second run must produce exactly
// the same captions as the first, not double them.
await t('9. work area: second run over stacked clips returns identical captions', async () => {
  const fmtTs = (s) => {
    const ms = Math.round(s * 1000);
    const hh = String(Math.floor(ms / 3600000)).padStart(2, '0');
    const mm = String(Math.floor(ms / 60000) % 60).padStart(2, '0');
    const ss = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
    return hh + ':' + mm + ':' + ss + ',' + String(ms % 1000).padStart(3, '0');
  };
  const sends = [];
  const hooks = {
    warmStart: () => true,
    warmSend: async (req) => {
      sends.push(req.batch.map((b) => b.name));
      // Fake engine: emit one cue per submitted clip, at its own offset.
      const cues = req.batch.map((b) => ({ start: b.offset + 1, end: b.offset + 2, text: 'cue ' + b.name }));
      fs.writeFileSync(req.out_srt, cues.map((c, i) =>
        [i + 1, fmtTs(c.start) + ' --> ' + fmtTs(c.end), c.text, ''].join('\n')).join('\n'), 'utf8');
      return { ok: true, text: '' };
    },
  };
  const p = loadPanel({ hooks });
  try {
    const transcribeBatch = p.evalVm('transcribeBatch');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_overlap_'));
    const out = (n) => path.join(outDir, 'o' + n + '.srt');
    // dialogue and music both occupy 0..30s — the ordinary "music bed" edit
    const mk = () => ([
      { name: 'dialogue.mov', sourcePath: path.join(REPO, 'tools/test/fixtures/fast.wav'),
        sourceIn: 0, duration: 30, offset: 0, cached: null, wav: 'd.wav' },
      { name: 'music.mp3', sourcePath: path.join(REPO, 'tools/test/fixtures/twospeaker.wav'),
        sourceIn: 0, duration: 30, offset: 0, cached: null, wav: 'm.wav' },
    ]);

    const r1 = await transcribeBatch(mk(), out(1), () => {});
    const r2 = await transcribeBatch(mk(), out(2), () => {});

    assert.strictEqual(r1.cues.length, 2, 'run1 yields one cue per clip');
    assert.strictEqual(r2.cues.length, r1.cues.length,
      'run2 must NOT duplicate captions (was 4 instead of 2 before the overlap guard)');
    assert.strictEqual(fs.readFileSync(out(2), 'utf8'), fs.readFileSync(out(1), 'utf8'),
      'run2 SRT is byte-identical to run1');
    assert.strictEqual(r2.cached, false, 'overlapping clips are never served from cache');
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (e) {}
  } finally { p.close(); }
});


await t('8. review: empty list renders (no ReferenceError) after deleting every caption', async () => {
  // Regression guard: renderReview()'s empty-state branch referenced a local
  // `filter` variable that a later refactor removed, so under 'use strict'
  // it threw "ReferenceError: filter is not defined" any time the list
  // rendered zero rows — a filter with no matches, or every cue deleted.
  // No existing test hit the zero-row path, so it shipped unnoticed.
  const fixture = path.join(REPO, 'tools', 'test', 'fixtures', 'twospeaker.wav');
  const key = cacheKeyFor(fixture, { cap:'grouped', group:3, chars:42, speakers:false })   // 1.94.6: 3 words is the default;
  const snap = snapshotCache();
  try {
    const base = snap !== null ? JSON.parse(snap) : {};
    base[key] = { srt: CACHE_SEED_SRT, transcript: '', at: Date.now() };
    restoreCache(JSON.stringify(base));

    const p = loadPanel({});
    try {
      await flush(10);
      p.els('fileInput').files = [{ path: fixture, name: 'twospeaker.wav' }];
      p.els('fileInput').fire('change');
      await flush(40);
      assert.strictEqual(p.els('reviewList').children.length, 2, 'two captions to start');

      // Delete every cue (⋯ → Delete) -> the empty state renders, no throw.
      const del = () => p.els('reviewList').children[0].children[2].children[3];
      assert.ok(del().className.includes('act-del'), 'Delete is one click on the row');
      del().fire('click');
      del().fire('click');
      assert.strictEqual(p.els('reviewList').children.length, 1, 'empty-state row after deleting all');
      has(p.els('reviewList').children[0].textContent, 'No captions yet',
        'empty state prompts to add a cue');
    } finally { p.close(); }
  } finally { restoreCache(snap); }
});

await t('9. license survives a CEP localStorage wipe (Premiere upgrade)', async () => {
  // CEP keeps localStorage in a cache dir keyed by the HOST VERSION:
  //   ~/Library/Caches/CSXS/cep_cache/PPRO_<ver>_com.amharic.captions.panel/
  // so upgrading Premiere hands the panel an empty store. The license used to
  // live only there, which silently de-licensed paying customers with no way
  // back (the server has no mid-only lookup). It must now round-trip through
  // the home-dir file. Observed in the wild 2026-09-22.
  const machineHome = fs.mkdtempSync(path.join(os.tmpdir(),'amh_dom_lic_'));
  const licFile = path.join(machineHome, '.amharic_captions_license.json');
  try {
    const lic = { token: 'fake.lease.token', valid: true, serverValidated: true, activated: Date.now() };

    // 1) a license saved by the panel is written to the durable file
    let p = loadPanel({ machineHome });
    try {
      p.evalVm('setLicense(' + JSON.stringify(lic) + ')');
      assert.ok(fs.existsSync(licFile), 'setLicense writes the home-dir file');
      assert.strictEqual(JSON.parse(fs.readFileSync(licFile,'utf8')).token, lic.token,
        'durable file carries the lease token');
    } finally { p.close(); }

    // 2) reload with a COMPLETELY FRESH localStorage (the Premiere-upgrade
    //    case) -> the license is recovered from the file
    p = loadPanel({ machineHome, storage: makeLocalStorage() });
    try {
      const got = p.evalVm('JSON.stringify(getLicense())');
      assert.ok(got && got !== 'null', 'license recovered after a localStorage wipe');
      assert.strictEqual(JSON.parse(got).token, lic.token, 'recovered lease token matches');
      // and the cache is re-seeded so the rest of the session is normal
      assert.ok(p.storage.getItem('amh.license'), 'localStorage cache re-seeded from the file');
    } finally { p.close(); }

    // 3) no file and no localStorage -> genuinely unlicensed (fails closed)
    fs.rmSync(licFile, { force: true });
    p = loadPanel({ machineHome, storage: makeLocalStorage() });
    try {
      assert.strictEqual(p.evalVm('JSON.stringify(getLicense())'), 'null',
        'no durable copy and no cache means unlicensed');
    } finally { p.close(); }
  } finally { fs.rmSync(machineHome,{recursive:true,force:true}); }
});

await t('9b. license: failed online revalidation does not start the 24h retry interval', async () => {
  const machineHome = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_dom_recheck_'));
  try {
    const p = loadPanel({
      machineHome,
      fetch: async () => ({ ok: false, json: async () => null }),
    });
    try {
      p.storage.setItem('amh.license', JSON.stringify({ key: mkKey(p.mid, '00000000', '0123456789abcdef'), token: 'v1.fake' }));
      p.storage.removeItem('amh.license.lastCheck');
      await p.evalVm('revalidateLicenseOnline(true)');
      await flush(5);
      assert.strictEqual(p.storage.getItem('amh.license.lastCheck'), null,
        'network failure leaves revocation retry due immediately');
    } finally { p.close(); }
  } finally { fs.rmSync(machineHome, { recursive: true, force: true }); }
});

await t('10. single-clip progress: engine window lines drive the bar', async () => {
  // A single clip is the DEFAULT source, and its bar used to be parked at a
  // fixed 40% for the whole transcription — a ten-minute interview looked
  // identical to a hang. The engine now streams `[progress] done/total` per
  // ~20s window; these assert the panel actually consumes it.
  const p = loadPanel({});
  try {
    // Arrays built inside the vm have that realm's prototype, so compare
    // primitives rather than deepStrictEqual across the boundary.
    p.evalVm('__seen = []; windowProgress = (d, t) => { __seen.push(d + "/" + t); };');

    // a well-formed line is consumed (returns true) and reported
    assert.strictEqual(p.evalVm('consumeProgressLine("[progress] 3/12")'), true,
      'progress line is recognised');
    assert.strictEqual(p.evalVm('__seen[__seen.length-1]'), '3/12',
      'done/total parsed and forwarded');

    // it must be CONSUMED, not logged — one line per window would bury real
    // messages in the log on a long clip
    assert.strictEqual(p.evalVm('consumeProgressLine("[progress] 12/12")'), true,
      'final progress line consumed');

    // ordinary engine chatter must pass through untouched
    assert.strictEqual(p.evalVm('consumeProgressLine("[info] loading audio: x.wav")'), false,
      'non-progress stderr is not swallowed');
    assert.strictEqual(p.evalVm('consumeProgressLine("Traceback (most recent call last):")'), false,
      'a crash line is never swallowed');

    // malformed variants must not throw or report
    const before = p.evalVm('__seen.length');
    assert.strictEqual(p.evalVm('consumeProgressLine("[progress] notanumber")'), false,
      'malformed progress line is not treated as progress');
    assert.strictEqual(p.evalVm('__seen.length'), before,
      'malformed line reported nothing');

    // with no active reporter it is still consumed (batch runs drive their own
    // bar and must not be disturbed by stray lines)
    p.evalVm('windowProgress = null;');
    assert.strictEqual(p.evalVm('consumeProgressLine("[progress] 1/5")'), true,
      'consumed even with no reporter attached');
  } finally { p.close(); }
});

await t('10b. long videos: battery tip, honest time after a resume, watchdog, resume file', async () => {
  // "It can't handle a 10-minute video": laptops on battery are 2-3x slower,
  // a resumed job must not show a fake "seconds left", a slow-but-working
  // engine must never be cut off, and an interrupted run continues.
  const p = loadPanel({});
  try {
    p.evalVm('setWindowProgress(Date.now()); consumeProgressLine("[power] battery"); windowProgress(3, 10);');
    const label = p.evalVm('$("progLabel").textContent');
    assert.ok(label.includes('plug in the charger'), 'battery tip shown: ' + label);
    const am = p.evalVm('(() => { const keep = AMH_LANG; AMH_LANG = "am"; const r = T(PROGRESS_EN); AMH_LANG = keep; return r; })()');
    assert.ok(am.includes('ቻርጀር ይሰኩ') && am.startsWith('ወደ ጽሑፍ በመቀየር ላይ 3/10'), 'and in Amharic: ' + am);
    assert.strictEqual(p.evalVm('consumeProgressLine("[power] battery")'), true, 'power line is consumed, not logged as an error');
    p.evalVm('setWindowProgress(Date.now()); windowProgress(5, 10);');
    assert.ok(!p.evalVm('$("progLabel").textContent').includes('ቻርጀር'), 'a new run starts without the tip');

    // resumed at 20/39: the first line must not produce an estimate
    p.evalVm('setWindowProgress(Date.now() - 100000); windowProgress(20, 39);');
    const resumed = p.evalVm('$("progLabel").textContent');
    assert.ok(!/ደቂቃ|ሰከንድ/.test(resumed), 'no instant estimate on a resumed job: ' + resumed);

    // watchdog: any worker output restarts it (slow but working is fine)
    const rearmed = p.evalVm(`(() => {
      let fired = 0;
      const fake = { onTimeout: () => { fired++; }, timer: null };
      warmPending.set(9999, fake);
      warmBeat();
      const armed = !!fake.timer;
      clearTimeout(fake.timer);
      warmPending.delete(9999);
      return armed && fired === 0;
    })()`);
    assert.strictEqual(rearmed, true, 'worker output re-arms the watchdog');
    assert.strictEqual(p.evalVm('WARM_SEND_TIMEOUT_MS'), 20 * 60 * 1000, 'watchdog = 20 min of silence, not a total limit');

    // resume: same video + settings -> same work file; it is moved to the
    // run's output with its doubt marks when done
    assert.strictEqual(p.evalVm('resumeWorkPath("abc")'), p.evalVm('resumeWorkPath("abc")'));
    assert.notStrictEqual(p.evalVm('resumeWorkPath("abc")'), p.evalVm('resumeWorkPath("abd")'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_resume_'));
    try {
      const work = path.join(dir, 'w.srt');
      const out = path.join(dir, 'o.srt');
      fs.writeFileSync(work, '1\n00:00:00,000 --> 00:00:01,000\nሰላም\n');
      fs.writeFileSync(work + '.doubt.json', '{}');
      p.evalVm('finishWork(' + JSON.stringify(work) + ', ' + JSON.stringify(out) + ')');
      assert.ok(fs.readFileSync(out, 'utf8').includes('ሰላም'), 'output written');
      assert.ok(fs.existsSync(out + '.doubt.json'), 'doubt marks moved too');
      assert.ok(!fs.existsSync(work) && !fs.existsSync(work + '.doubt.json'), 'work files removed');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  } finally { p.close(); }
});

await t('10c. review while it is still working: opens early, waits while typing, locks Place, finishes', async () => {
  const p = loadPanel({});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_live_'));
  const srt = (n) => Array.from({ length: n }, (_, i) =>
    (i + 1) + '\n00:00:' + String(i * 2).padStart(2, '0') + ',000 --> 00:00:' + String(i * 2 + 1).padStart(2, '0') + ',500\nካፕሽን ' + (i + 1) + '\n').join('\n');
  try {
    const work = path.join(dir, 'work.srt');
    const out = path.join(dir, 'out.srt');
    p.evalVm('LICENSED = true; cancelRequested = false; reviewTrialCharged = false;' +
      'setInterval = (fn) => { __tick = fn; return 77; };' +
      'LIVE_WANTED = { outSrt: ' + JSON.stringify(out) + ', label: "clip" };' +
      '__poll = startLivePoll(' + JSON.stringify(work) + ');');
    assert.strictEqual(p.evalVm('__poll'), 77, 'polling starts for a licensed run');

    await p.evalVm('__tick()');
    assert.strictEqual(p.evalVm('reviewOpen'), false, 'nothing written yet -> no review');

    fs.writeFileSync(work, srt(3));
    await p.evalVm('__tick()');
    assert.strictEqual(p.evalVm('reviewOpen && !!REVIEW_LIVE'), true, 'the review opens with the first captions');
    assert.strictEqual(p.els('reviewList').children.length, 3);
    assert.strictEqual(p.evalVm('$("reviewPlace").disabled'), true, 'Place is locked while it works');
    assert.ok(p.evalVm('$("reviewPlace").textContent').startsWith('⏳'), 'and says it is still working');
    assert.strictEqual(p.evalVm('$("reviewExport").disabled'), true, 'export too');
    p.evalVm('placeReview()');
    assert.strictEqual(p.evalVm('reviewOpen'), true, 'Place does nothing while it works');

    // the editor is typing: new captions wait, nothing is redrawn under them
    p.evalVm('reviewCues[0].text = "የተስተካከለ"; editingReview = () => true;');
    fs.writeFileSync(work, srt(5));
    await p.evalVm('__tick()');
    assert.strictEqual(p.evalVm('reviewCues.length'), 5, 'new captions are kept');
    assert.strictEqual(p.els('reviewList').children.length, 3, 'but not drawn while typing');
    p.evalVm('editingReview = () => false;');
    await p.evalVm('__tick()');
    assert.strictEqual(p.els('reviewList').children.length, 5, 'drawn once the editor stops typing');
    assert.strictEqual(p.evalVm('reviewCues[0].text'), 'የተስተካከለ', 'the edit is kept');

    // the run ends: the last captions come in, Place unlocks with its own label
    const label0 = p.evalVm('$("reviewPlace").dataset.liveLabel');
    fs.writeFileSync(out, srt(6));
    await p.evalVm('showRunResult(' + JSON.stringify(out) + ', "clip", { cues: normalizeCues(parseSrt(' + JSON.stringify(srt(6)) + ')) })');
    assert.strictEqual(p.evalVm('REVIEW_LIVE'), null);
    assert.strictEqual(p.evalVm('reviewCues.length'), 6, 'the final captions are all there, once');
    assert.strictEqual(p.evalVm('$("reviewPlace").disabled'), false, 'Place unlocked');
    assert.strictEqual(p.evalVm('$("reviewPlace").textContent'), label0, 'with its normal label');
    assert.strictEqual(p.evalVm('reviewCues[0].text'), 'የተስተካከለ', 'edit still kept');

    // Discard while it works also stops the run
    p.evalVm('closeReview(true); cancelRequested = false; LIVE_WANTED = { outSrt: ' + JSON.stringify(out) + ', label: "clip" };' +
      'startLivePoll(' + JSON.stringify(work) + ');');
    await p.evalVm('__tick()');
    assert.strictEqual(p.evalVm('reviewOpen && !!REVIEW_LIVE'), true);
    p.evalVm('discardReview()');
    assert.strictEqual(p.evalVm('cancelRequested'), true, 'Discard stops the run');
    assert.strictEqual(p.evalVm('reviewOpen'), false);
    p.evalVm('finishLiveReview(null, false)');

    // free minutes too (1.10.19): they are charged when the engine starts,
    // not when the review opens
    p.evalVm('LICENSED = false; cancelRequested = false; LIVE_WANTED = { outSrt: "y", label: "y" };');
    assert.strictEqual(p.evalVm('liveReviewAllowed()'), true, 'free minutes: the review opens early too');
    p.evalVm('LICENSED = true; LIVE_WANTED = null;');
    assert.strictEqual(p.evalVm('startLivePoll("x")'), null, 'only the runs that ask for it');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); p.close(); }
});

await t('10c2. Work Area / Whole edit while it works: long runs go live into a resumable work file (1.10.9)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_blive_'));
  const sent = [];
  const cue3 = '1\n00:00:01,000 --> 00:00:02,000\nአንድ\n\n2\n00:03:21,000 --> 00:03:22,000\nሁለት\n';
  const p = loadPanel({ hooks: {
    warmStart: () => true,
    warmSend: async (req) => { sent.push(req); fs.writeFileSync(req.out_srt, cue3); return { text: '' }; },
  } });
  // 16 kHz mono 16-bit WAVs of a given length (only their size matters here)
  const wav = (name, secs) => { const f = path.join(dir, name); fs.writeFileSync(f, Buffer.alloc(44 + secs * 32000)); return f; };
  try {
    p.evalVm('LICENSED = true; cancelRequested = false; setInterval = () => 77; clearInterval = () => {};');
    const out = path.join(dir, 'seq.srt');
    p.evalVm('LIVE_WANTED = { outSrt: ' + JSON.stringify(out) + ', label: "sequence" };');
    const items = JSON.stringify([{ wav: wav('a.wav', 200), offset: 0, name: 'a' }, { wav: wav('b.wav', 200), offset: 200, name: 'b' }]);
    const r = await p.evalVm('transcribeBatch(' + items + ', ' + JSON.stringify(out) + ')');
    const req = sent[0];
    assert.strictEqual(req.live, true, '6:40 of audio, licensed -> the engine writes as it goes');
    assert.ok(/amh_work_b[0-9a-f]{23}\.srt$/.test(req.out_srt), 'into a work file named after the clips: ' + req.out_srt);
    assert.notStrictEqual(req.out_srt, out);
    assert.ok(fs.existsSync(out) && !fs.existsSync(req.out_srt), 'the work file becomes the result');
    assert.strictEqual(r.cues.length, 2);
    // same clips again -> the same work file (its journal resumes a stopped run)
    await p.evalVm('transcribeBatch(' + items + ', ' + JSON.stringify(out) + ')');
    assert.strictEqual(sent[1].out_srt, req.out_srt, 'same edit -> same work file');

    // short runs: as before; free minutes: live too (1.10.19)
    const short = JSON.stringify([{ wav: wav('c.wav', 100), offset: 0, name: 'c' }]);
    await p.evalVm('transcribeBatch(' + short + ', ' + JSON.stringify(out) + ')');
    assert.ok(!sent[2].live && sent[2].out_srt === out, 'under 5 minutes: straight to the result');
    p.evalVm('LICENSED = false;');
    await p.evalVm('transcribeBatch(' + items + ', ' + JSON.stringify(out) + ')');
    assert.ok(sent[3].live, 'free minutes: the engine writes as it goes too');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); p.close(); }
});

await t('10f2. a failed run: error types, and "Send problem report" (scrubbed, only on tap)', async () => {
  const sent = [];
  const p = loadPanel({ fetch: trialServer({ more: (u, init) => {
    if (u.includes('/api/report')) { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ ok: true }) }; }
    return null;
  } }) });
  try {
    await flush(10);
    // error types (anonymous counts) from the error and the engine's last lines
    assert.strictEqual(p.evalVm('errorStep("worker exited")'), 'err_engine');
    p.evalVm('WORKER_TAIL = ["Traceback ...", "MemoryError"];');
    assert.strictEqual(p.evalVm('errorStep("worker exited")'), 'err_memory', 'out of memory, from the engine lines');
    assert.ok(/ran out of memory/.test(p.evalVm('humanError("worker exited")')), 'said in plain words');
    p.evalVm('WORKER_TAIL = ["PermissionError: [WinError 5] Access is denied"];');
    assert.strictEqual(p.evalVm('errorStep("Python failed: x")'), 'err_av_blocked');
    p.evalVm('WORKER_TAIL = [];');
    assert.strictEqual(p.evalVm('errorStep("worker timeout")'), 'err_engine_hang');
    assert.strictEqual(p.evalVm('errorStep("Python failed: Command failed ... license required: x")'), 'err_license', 'a license refusal is not an engine crash');
    // 1.94.4: Premiere / After Effects not answering is its own type (not "other")
    assert.strictEqual(p.evalVm('errorStep("No result from After Effects (the host did not answer a test either)")'), 'err_host_empty');
    assert.strictEqual(p.evalVm('errorStep("script error in After Effects (x)")'), 'err_host_empty');
    assert.strictEqual(p.evalVm('errorStep("After Effects script timed out")'), 'err_host_timeout');
    // an Amharic message is classified by its English words
    assert.strictEqual(p.evalVm('errorStep(AM_TEXT["Select a clip on the timeline (or put the playhead on it), then try again."])'), 'err_no_clip');
    assert.strictEqual(p.evalVm('errorStep("ያልታወቀ ስህተት")'), 'err_other', 'unknown Amharic text stays other');

    // the offer appears only after a failure, sends only on tap
    assert.strictEqual(p.els('reportBox').style.display, 'none');
    const home = p.evalVm('os.homedir()');
    p.evalVm('log(' + JSON.stringify('Opening ' + home + '\\video.mp4 key AMH-1a2b-3c4d-5e6f-7a8b ticket t2.abc.run-1.999.60.' + '0'.repeat(40)) + ');' +
      'WORKER_TAIL = ["MemoryError"]; failRun("worker exited");');
    assert.strictEqual(p.els('reportBox').style.display, '', 'offer shown after the failure');
    assert.strictEqual(sent.length, 0, 'nothing sent without a tap');
    p.els('reportBtn').fire('click');
    await flush(10);
    assert.strictEqual(sent.length, 1);
    const rep = sent[0];
    assert.strictEqual(rep.mid, p.mid);
    assert.strictEqual(rep.step, 'err_memory');
    assert.ok(rep.sys && rep.sys.cpus > 0 && rep.sys.ram_gb > 0, 'system: memory, processors');
    const all = JSON.stringify(rep);
    assert.ok(!all.includes(home.replace(/\\/g, '\\\\')) && all.includes('~'), 'home folder removed');
    assert.ok(!all.includes('AMH-1a2b') && !all.includes('t2.abc'), 'keys and tickets removed');
    assert.ok(/Sent — thank you/.test(p.els('reportStatus').textContent), 'thanked');
    // a new run hides it again
    p.evalVm('setBusy(true); setBusy(false);');
    assert.strictEqual(p.els('reportBox').style.display, 'none');

    // 1.69: the Log reset after the failure (a review opened) — the report
    // still carries the failure's Log; a failure with no text says so
    p.evalVm('clearLog(); log("before"); failRun(""); clearLog(); log("Review your captions below");');
    p.els('reportBtn').fire('click');
    await flush(10);
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[1].error, '(no message)', 'never a blank error');
    assert.ok(sent[1].log.includes('before') && !sent[1].log.some((l) => /Review your captions/.test(l)), 'the Log of the failure, not the one after it');
  } finally { p.close(); }
});

await t('10f2b. 1.95.128 "Fix it for me": repairs, runs again; blocked for good → the report goes out by itself', async () => {
  const sent = [];
  const p = loadPanel({ fetch: trialServer({ more: (u, init) => {
    if (u.includes('/api/report')) { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ ok: true }) }; }
    return null;
  } }) });
  const labels = () => p.els('runFix').children.map((c) => c.textContent);
  const label = () => p.els('progLabel').textContent;
  try {
    await flush(10);
    p.evalVm('engineFixOffered = () => false; failRun("spawn UNKNOWN");');
    assert.ok(!labels().some((x) => /Fix it for me/.test(x)), 'no engine list (an older install, a Mac): as before');
    p.evalVm('engineFixOffered = () => true; engineStarts = async () => true; run = () => { globalThis.__ran = (globalThis.__ran || 0) + 1; };' +
      'reportChecks = async () => []; repairEngine = async (say) => { say("[up] 50 100"); globalThis.__mid = document.getElementById("progLabel").textContent; return __r; };');
    const press = async (r, raw) => {
      p.evalVm('globalThis.__r = ' + JSON.stringify(r) + '; failRun(' + JSON.stringify(raw || 'spawn UNKNOWN') + ');');
      p.els('runFix').children[0].fire('click');
      await flush(30);
    };
    // a file came back: the captions are made at once, nothing is sent
    await press({ ok: true, checked: 9, fixed: ['runtime/bin/ffmpeg.exe'] });
    assert.strictEqual(p.evalVm('__mid'), 'Downloading the missing part…');
    // (this test runs on a developer's runtime: the page is loaded fresh instead of running at once)
    assert.ok(/^✓ Repaired/.test(label()), label());
    assert.strictEqual(sent.length, 0);
    // the first button, in plain words, with what is sent said under it
    p.evalVm('failRun("worker exited");');
    assert.strictEqual(labels()[0], '🔧 Fix it for me', 'also when the engine stopped');
    assert.ok(/error is sent to us/.test(labels()[labels().length - 1]), 'says that a report may go out');
    assert.ok(/Fix it for me/.test(p.evalVm('humanError("spawn UNKNOWN")')));
    p.evalVm('failRun("worker timeout"); ');
    assert.ok(!labels().some((x) => /Fix it for me/.test(x)), 'not for a slow computer');
    // taken again by the antivirus: the reason goes to us, with the file's name
    await press({ ok: false, error: 'blocked', files: ['runtime/python/python.exe'], bad: ['runtime/python/python.exe'] });
    assert.strictEqual(sent.length, 1, 'the report goes out by itself');
    assert.ok(sent[0].log.some((l) => /blocked again: runtime\/python\/python\.exe/.test(l)), JSON.stringify(sent[0].log));
    assert.ok(/now know the reason/.test(label()), label());
    assert.strictEqual(p.els('runBtn').disabled, false, 'the panel is free again');
    // no internet: said, the button stays, nothing is sent
    await press({ ok: false, error: 'download failed: getaddrinfo ENOTFOUND', bad: ['x'] });
    assert.ok(/internet stopped/.test(label()) && /Fix it for me/.test(labels()[0]), label());
    assert.strictEqual(sent.length, 1);
    // healthy files but the engine does not start: Windows blocks it
    p.evalVm('engineStarts = async () => false;');
    await press({ ok: true, checked: 9, fixed: [] });
    assert.strictEqual(sent.length, 2);
    assert.ok(sent[1].log.some((l) => /replaced nothing · engine starts: no/.test(l)));
    // the Studio's own way of making captions: the same plain words, marked for its button
    const extra = p.evalVm('modelReadyForRun = () => true; assertCanRun = () => true; refreshTrialFromServer = async () => {}; starterBeforeJob = async () => {}; audioTipWait = async () => {};' +
      'RUNTIME && PYTHON && FFMPEG && fs.existsSync(PYTHON) && fs.existsSync(FFMPEG)');
    if (extra) {
      p.evalVm('transcribe = async () => { throw new Error("spawn UNKNOWN"); };');
      const e = await p.evalVm('transcribeExtra("C:/v/a.mp4").then(() => null, (x) => x)');
      assert.ok(e && e.engineFix === true && /Fix it for me/.test(e.message), e && e.message);
      p.evalVm('transcribe = async () => { throw new Error("no speech found"); };');
      assert.ok(!(await p.evalVm('transcribeExtra("C:/v/a.mp4").then(() => null, (x) => x)')).engineFix, 'only for the engine');
    }
    // Amharic
    p.evalVm('AMH_LANG = "am";');
    ['Fix it for me', 'Checking the program files…', 'Downloading the missing part…', '✓ Repaired. Making your captions…'].forEach((x) =>
      assert.ok(/[ሀ-፿]/.test(p.evalVm('L(' + JSON.stringify(x) + ')')), x));
    p.evalVm('AMH_LANG = "en";');
  } finally { p.close(); }
});

await t('10f2c. 1.74 a cached run keeps the exact word times; a cut on another clip is explained in Amharic', async () => {
  const p = loadPanel({});
  try {
    await flush(10);
    const srt = '1\n00:00:10,000 --> 00:00:12,000\nሰላም ሁሉም\n\n2\n00:00:12,500 --> 00:00:14,000\nእንዴት ናችሁ\n\n';
    const r = p.evalVm('cacheStore("k174", ' + JSON.stringify(srt) + ', "", [{ start: 10, end: 12, text: "ሰላም ሁሉም", wt: [[10, 10.6], [10.7, 11.9]] }, { start: 12.5, end: 14, text: "እንዴት ናችሁ" }]).then(() => JSON.stringify(cacheLookup("k174").cues.map((c) => c.wt || null)))');
    assert.deepStrictEqual(JSON.parse(await r), [[[10, 10.6], [10.7, 11.9]], null], 'the word times come back from the cache');
    p.evalVm('AMH_LANG = "am";');
    const msg = p.evalVm('L(' + JSON.stringify('The cut at 0:04.0-0:05.0 would remove part of "a.mp4", not the clip these captions were made from. Nothing was cut. Transcribe the clip again (select it, then Generate) and try again.') + ')');
    assert.ok(/0:04\.0-0:05\.0/.test(msg) && /a\.mp4/.test(msg) && /ምንም አልተቆረጠም/.test(msg), msg);
    p.evalVm('AMH_LANG = "en";');
  } finally { p.close(); }
});

await t('10f2d. 1.75 footage search: locked without a license; results from the index; ➕ puts the moment on the timeline', async () => {
  const evalLog = [];
  const p = loadPanel({ evalLog, csiRaw: (jsx) => JSON.stringify(/amh_insertFound/.test(jsx) ? { ok: true, track: 'V2', at: 10, len: 4 } : (/amh_projectMedia/.test(jsx) ? { ok: true, media: [] } : defaultCsiReply)) });
  try {
    await flush(10);
    assert.ok(p.els('searchCard'), 'the card is in the panel');
    p.evalVm('LICENSED = false; renderSearchStatus();');
    assert.ok(/license/i.test(p.els('searchStatus').textContent), 'locked: says it comes with a license');
    p.evalVm('LICENSED = true; IDX.loaded = true; IDX.all = ["c:/v/talk.mp4"]; IDX.files["c:/v/talk.mp4"] = { path: "C:/v/talk.mp4", name: "talk.mp4", dur: 90, done: 90, words: [["ዛሬ", 4, 4.4], ["ስለ", 4.5, 4.8], ["ኢትዮጵያ", 4.9, 5.6], ["እናወራለን", 5.7, 6.4]] };');
    p.evalVm('SEARCH_Q = "ኢትዮጵያ"; runSearch();');
    const box = p.els('searchResults');
    assert.ok(/^1 /.test(box.children[0].textContent), 'one place: ' + box.children[0].textContent);
    const hit = box.children[1];
    assert.strictEqual(hit.children[0].children[0].textContent, 'talk.mp4');
    assert.strictEqual(hit.children[0].children[1].textContent, '0:04');
    assert.strictEqual(hit.children[1].children[1].textContent, 'ኢትዮጵያ', 'the words found, marked');
    assert.strictEqual(hit.children[1].children[2].textContent, ' እናወራለን …');
    // ➕: a little before and after the words, at the playhead (Premiere does the rest)
    const put = hit.children[2].children[1];
    put.fire('click');
    await flush(10);
    const call = evalLog.find((x) => /amh_insertFound/.test(x));
    assert.ok(call, 'Premiere was asked to put it');
    const args = JSON.parse(JSON.parse(call.slice(call.indexOf('(') + 1, call.lastIndexOf(')'))));
    assert.deepStrictEqual(args, { path: 'C:/v/talk.mp4', start: 4.3, end: 8.1, video: true });
  } finally { p.close(); }
});

await t('10f2b. computer clock far ahead (wrong time zone): plain help, nothing charged', async () => {
  const uses = [];
  const base = trialServer();
  const p = loadPanel({ fetch: async (url, init) => {
    if (String(url).includes('/api/trial/use')) {
      uses.push(JSON.parse(init.body));
      return { ok: true, json: async () => minutesState(1200, { status: 'active', charged: false, reason: 'clock', skew: 10800 }) };
    }
    return base(url, init);
  } });
  try {
    await flush(10);
    const before = Math.floor(Date.now() / 1000);
    const err = await p.evalVm('LICENSED = false; activeRunId = "run-clock-0001"; ENGINE_AUTH = null; engineAuth(80).then(() => "", (e) => e.message)');
    assert.ok(uses.length === 1 && Math.abs(uses[0].now - before) < 5, 'the panel sends its clock');
    assert.ok(/clock is wrong/.test(err) && /nothing charged/.test(err), err);
    assert.strictEqual(p.evalVm('errorStep(' + JSON.stringify(err) + ')'), 'err_clock');
    assert.ok(/clock is wrong.*Set time automatically/.test(p.evalVm('humanError(' + JSON.stringify(err) + ')')), 'how to fix it');
    // an older server: the engine's own refusal gets the same help
    const old = 'Python failed: Command failed ... license required: Trial ticket expired';
    assert.strictEqual(p.evalVm('errorStep(' + JSON.stringify(old) + ')'), 'err_clock');
    assert.ok(/clock is wrong/.test(p.evalVm('humanError(' + JSON.stringify(old) + ')')));
    assert.strictEqual(p.evalVm('TRIAL_CHARGED_RUN'), null, 'nothing to give back');
  } finally { p.close(); }
});

await t('10f3. 💡 Ideas: write, send (with an optional @username), thanked; empty refused', async () => {
  const sent = [];
  const p = loadPanel({ fetch: trialServer({ more: (u, init) => {
    if (u.includes('/api/feedback')) { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ ok: true }) }; }
    return null;
  } }) });
  try {
    await flush(10);
    assert.ok(!p.els('feedbackCard').classList.contains('show'), 'closed at start');
    p.els('feedbackLink').fire('click');
    assert.ok(p.els('feedbackCard').classList.contains('show'), 'opens');
    p.els('feedbackSend').fire('click');
    await flush(5);
    assert.strictEqual(sent.length, 0, 'nothing sent without text');
    assert.ok(/Write a few words/.test(p.els('feedbackStatus').textContent));
    p.els('feedbackText').value = 'Please add DaVinci direct import';
    p.els('feedbackTg').value = 't.me/my_name';
    p.els('feedbackSend').fire('click');
    await flush(10);
    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0].text, 'Please add DaVinci direct import');
    assert.strictEqual(sent[0].tg, '@my_name', 'a t.me link becomes @username');
    assert.strictEqual(sent[0].mid, p.mid);
    assert.ok(/Thank you/.test(p.els('feedbackStatus').textContent) && p.els('feedbackText').value === '', 'thanked; the box is cleared');
    p.els('feedbackCancel').fire('click');
    assert.ok(!p.els('feedbackCard').classList.contains('show'), 'closes');
  } finally { p.close(); }
});

await t('10f4. the engine dies -> the backup engine still gets the audio (it is not deleted too early)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_fb_'));
  const p = loadPanel({ hooks: {
    warmStart: () => true,
    warmSend: async () => { throw new Error('worker exited'); },     // e.g. out of memory while loading
  } });
  try {
    await flush(5);
    const src = path.join(REPO, 'tools', 'test', 'fixtures', 'short1.wav');
    const wav = path.join(dir, 'amharic_warm_test.wav');
    p.evalVm('extractToWav = async () => { require("fs").writeFileSync(' + JSON.stringify(wav) + ', "RIFF"); return ' + JSON.stringify(wav) + '; };' +
      'globalThis.__seen = null;' +
      'transcribeOneShot = async (s, o, r, off, w) => { await new Promise((res) => setTimeout(res, 30)); globalThis.__seen = require("fs").existsSync(w);' +
      '  require("fs").writeFileSync(o, ""); return { outSrt: o, cues: [], transcript: "" }; };' +
      'LICENSED = true; cancelRequested = false;');
    await p.evalVm('transcribe(' + JSON.stringify(src) + ', ' + JSON.stringify(path.join(dir, 'out.srt')) + ', null, 0)');
    assert.strictEqual(p.evalVm('globalThis.__seen'), true, 'the backup engine found the audio file');
    assert.strictEqual(fs.existsSync(wav), false, 'and it is removed afterwards');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); p.close(); }
});

await t('10d. anonymous step counts: once a day per step, nothing personal, error types', async () => {
  const sent = [];
  const p = loadPanel({ fetch: async (url, o) => {
    if (String(url).includes('/api/event')) sent.push(JSON.parse((o && o.body) || '{}'));
    return { ok: true, json: async () => ({ ok: true }) };
  } });
  try {
    await flush(1500);                        // the 'open' step fires after load
    p.evalVm('track("run_click"); track("run_click"); track("buy_click");');
    await flush(5);
    const steps = sent.map((x) => x.e);
    assert.ok(steps.includes('open'), 'opened is reported: ' + steps);
    assert.strictEqual(steps.filter((x) => x === 'run_click').length, 1, 'each step once a day');
    const body = sent.find((x) => x.e === 'run_click');
    assert.deepStrictEqual(Object.keys(body).sort(), ['e', 'h', 'os', 'tz', 'v'], 'only step, app, OS, version, time zone — no Machine ID');
    assert.ok(Number.isInteger(body.tz) && Math.abs(body.tz) <= 840, 'time zone: minutes ahead of UTC only');
    assert.strictEqual(body.v, p.evalVm('APP_VERSION'));
    const cases = [
      ['No selected clip.', 'err_no_clip'], ['ffmpeg failed: x', 'err_media_unreadable'],
      // a stock video without sound (problem report 1.16.1, @Aymen_Beck)
      ['ffmpeg failed: Command failed: ffmpeg -i x.mp4 -vn x.wav\n[out#0/wav @ 0] Output file does not contain any stream', 'err_no_audio'],
      ['Python failed: worker exited', 'err_engine'], ['ENOSPC: no space left', 'err_disk_full'],
      ['Cancelled', ''], ['something odd', 'err_other'],
    ];
    for (const [raw, want] of cases) assert.strictEqual(p.evalVm('errorStep(' + JSON.stringify(raw) + ')'), want, raw);
    assert.match(p.evalVm('humanError(' + JSON.stringify(cases[2][0]) + ')'), /has no sound\. Select the clip with the voice/,
      'a clip without sound says so (not "could not read")');
  } finally { p.close(); }
});

await t('10e. engine permission: license lease, or a trial ticket charged when the engine starts', async () => {
  // 1.10.3: the engine refuses a job without permission, so the panel gets it
  // first — the licensed user's lease, or one free caption's signed ticket.
  let charges = 0;
  let asked = null;
  const trialFetch = (withTicket) => async (url, o) => {
    if (String(url).includes('/api/trial/use')) {
      charges++;
      asked = JSON.parse(o.body);
      return { ok: true, json: async () => minutesState(1200 - asked.seconds, Object.assign({ charged: true, seconds: asked.seconds },
        withTicket ? { ticket: 't2.x.run.1.' + asked.seconds + '.' + '0'.repeat(128) } : {})) };
    }
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const p = loadPanel({ fetch: trialFetch(true) });
  try {
    p.evalVm('LICENSED = false; activeRunId = "run-1"; reviewTrialCharged = false; ENGINE_AUTH = null;');
    const a = await p.evalVm('engineAuth(83.4)');
    assert.ok(a.ticket && a.ticket.startsWith('t2.'), 'a free job brings the free-minutes ticket');
    assert.strictEqual(asked.seconds, 84, 'charged in whole seconds of this job');
    assert.strictEqual(asked.run_id, 'run-1');
    assert.strictEqual(p.evalVm('reviewTrialCharged'), true, 'and is charged now, not again when the review opens');
    assert.strictEqual(p.evalVm('TRIAL_CHARGED_RUN'), 'run-1', 'remembered for a refund if the job fails');
    await p.evalVm('engineAuth(83.4)');
    assert.strictEqual(charges, 1, 'the same run never charges twice');
    assert.deepStrictEqual(Array.from(p.evalVm('authArgs({ ticket: "T" })')), ['--ticket', 'T']);
    assert.deepStrictEqual(Array.from(p.evalVm('authArgs({ lease: "L" })')), ['--lease', 'L']);
  } finally { p.close(); }

  const off = loadPanel({ fetch: trialFetch(false) });
  try {
    off.evalVm('LICENSED = false; activeRunId = "run-2"; ENGINE_AUTH = null;');
    let err = '';
    try { await off.evalVm('engineAuth(10)'); } catch (e) { err = String(e && e.message); }
    assert.strictEqual(err, 'free caption needs internet', 'no ticket -> no free caption');
    assert.ok(off.evalVm('humanError("free caption needs internet")').includes('internet'), 'said in plain words');
    assert.strictEqual(off.evalVm('errorStep("license required: no license")'), 'err_license');
  } finally { off.close(); }

  const lic = loadPanel({});
  try {
    lic.evalVm('LICENSED = true; getLicense = () => ({ token: "v1.lease" }); activeRunId = "run-3"; ENGINE_AUTH = null;');
    const a = await lic.evalVm('engineAuth()');
    assert.strictEqual(a.lease, 'v1.lease', 'a licensed computer sends its lease (no trial charge)');
  } finally { lic.close(); }
});

await t('11. a failed run says so on screen, not only in the log', async () => {
  // A failure used to print one ERROR line into a collapsed Log and reset the
  // bar to zero — visually identical to "nothing happened". The user clicks
  // Generate again, it fails again, and support gets "it doesn't work".
  const p = loadPanel({});
  try {
    // raw engine text is translated into something an editor can act on
    const cases = [
      ['audio too short (35 ms)', 'too short'],
      ['Python failed: worker exited', 'engine stopped'],
      ['ffmpeg failed with code 1', 'Could not read'],
      ['ENOSPC: no space left on device', 'disk is full'],
      ['runtime incomplete', 'runtime is missing'],
      ['something nobody predicted', 'Transcription failed'],
    ];
    for (const [raw, expect] of cases) {
      const got = p.evalVm('humanError(' + JSON.stringify(raw) + ')');
      has(got, expect, 'humanError(' + JSON.stringify(raw) + ') mentions "' + expect + '"');
    }

    // failRun puts the message where the user is looking AND flips the pill
    p.evalVm('failRun("Python failed: worker exited")');
    assert.strictEqual(p.els('statusText').textContent, 'failed',
      'status pill reports the failure');
    has(p.els('progLabel').textContent, 'engine stopped',
      'the human message is shown next to the Generate button');
    has(p.els('progLabel').textContent, 'Details for support',
      'and points at the support details for more');
  } finally { p.close(); }
});

await t('17. polish: Amharic errors/progress, compact idle UI, simple license states', async () => {
  const storage = makeLocalStorage();
  storage.setItem('amh.lang', 'am');
  storage.setItem('amh.trial.used', '0');
  const p = loadPanel({ storage });
  try {
    await flush(10);
    // idle: no empty progress row
    assert.strictEqual(p.els('progWrap').style.display, 'none', 'progress row hidden when idle');
    // running: row shows, text in Amharic
    p.evalVm("setBusy(true); setProgress(0.4, 'Transcribing 3/7 · about 2 min left')");
    assert.strictEqual(p.els('progWrap').style.display, '', 'progress row visible while running');
    assert.strictEqual(p.els('progLabel').textContent, 'ወደ ጽሑፍ በመቀየር ላይ 3/7 · ወደ 2 ደቂቃ ቀርቷል');
    p.evalVm('setBusy(false)');
    // failure: Amharic message, row stays visible because there is something to say
    p.evalVm('failRun("ffmpeg failed with code 1")');
    has(p.els('progLabel').textContent, 'የሚዲያ ፋይሉን ማንበብ አልተቻለም', 'failure in Amharic');
    assert.strictEqual(p.els('progWrap').style.display, '', 'failure message visible');
    // language switch re-renders the failure line
    p.evalVm("i18nSetLang('en')");
    has(p.els('progLabel').textContent, 'Could not read that media file', 'switch -> English');
    p.evalVm("i18nSetLang('am')");

    // Karaoke hides the words-per-caption field; Grouped shows it
    // 1.16.25: one row "Words per caption: 1 · 2 · 3 · 4 · 5" (the number box only for an old setting above 5)
    p.els('wpc1').fire('click');
    assert.strictEqual(p.evalVm('CAP'), 'words');
    assert.ok(p.els('wpc1').classList.contains('active') && p.els('capWords').classList.contains('active'));
    assert.strictEqual(p.els('groupSizeField').style.display, 'none', 'karaoke: no number box');
    assert.strictEqual(p.els('fmtField').style.display, 'none', 'karaoke: no video shape');
    p.els('wpc4').fire('click');
    assert.deepStrictEqual([p.evalVm('CAP'), p.evalVm('GROUP_SIZE')], ['grouped', 4]);
    assert.ok(p.els('wpc4').classList.contains('active') && !p.els('wpc1').classList.contains('active'));
    assert.strictEqual(p.els('groupSizeField').style.display, 'none', '4 is in the row: no number box');
    assert.strictEqual(p.els('fmtField').style.display, '', 'grouped: video shape shown');
    p.els('capGroup').fire('click');
    p.els('groupSize').value = '8'; p.els('groupSize').fire('input');
    p.els('capWords').fire('click'); p.els('capGroup').fire('click');
    assert.strictEqual(p.els('groupSizeField').style.display, '', 'an old setting of 8: the number box shows it');
    p.els('wpc3').fire('click');

    // trial used up: said once (banner), not twice
    p.evalVm("TRIAL_MIN = { status: 'active', seconds_left: 0, seconds_total: 1200, minutes: 20 }; updateLicenseUI()");
    assert.strictEqual(p.els('trialBanner').style.display, 'block');
    assert.strictEqual(p.els('licenseStatus').style.display, 'none', 'no duplicate status line');
    // licensed: thank-you note, no price in the footer, no redundant status line
    p.evalVm("LICENSED = true; LICENSE_NOTE = 'Licensed'; updateLicenseUI()");
    assert.strictEqual(p.els('footPrice').style.display, 'none', 'no price shown to payers');
    assert.strictEqual(p.els('footLicensed').style.display, '', '1.30: a small "✓ Licensed" in the footer instead');
    assert.strictEqual(p.els('licensedNote').style.display, 'none', '1.30: no thank-you box above the work');
    // footer "⋯": opens on tap, About closes it again
    const ev = { preventDefault() {} };
    p.els('footMoreBtn').fire('click', ev);
    assert.ok(p.els('footMore').classList.contains('open'), '⋯ opens the menu');
    assert.strictEqual(p.els('footMoreBtn').getAttribute('aria-expanded'), 'true');
    p.els('footMoreBtn').fire('click', ev);
    assert.ok(!p.els('footMore').classList.contains('open'), '⋯ again closes it');
    p.els('footMoreBtn').fire('click', ev);
    p.els('credits').fire('click', ev);
    assert.ok(!p.els('footMore').classList.contains('open'), 'About closes the menu');
    assert.strictEqual(p.els('licenseStatus').style.display, 'none');
    p.evalVm("LICENSE_NOTE = 'Licensed until ' + lastLicenseDay('20271231'); updateLicenseUI()");
    assert.strictEqual(p.els('licenseStatus').textContent, 'ፈቃድ አለው — እስከ 2027-12-30', 'a plan shows its last day (Amharic)');
    assert.strictEqual(p.els('licenseStatus').style.display, '', 'dated keys still show their date');
  } finally { p.close(); }

  // After Effects: the review button says composition, not timeline
  const ae = loadPanel({ hostApp: 'AEFT' });
  try {
    await flush(10);
    assert.strictEqual(ae.els('reviewPlace').textContent, '✓ Add to composition');
  } finally { ae.close(); }
});

await t('12. the boot ping really is once per day', async () => {
  // The comment claimed once per day; the code pinged on every panel open. At
  // one customer that is free. At ten thousand it is the difference between
  // fitting in a request budget and not — for telemetry nobody reads twice.
  const store = makeLocalStorage();
  let calls = 0;
  const fetchCounting = async (url) => {
    if (String(url).includes('/api/ping')) calls++;
    return { ok: false, json: async () => null };
  };

  let p = loadPanel({ storage: store, fetch: fetchCounting });
  try { p.evalVm('pingPanel()'); } finally { p.close(); }
  assert.strictEqual(calls, 1, 'first open pings');

  // reopening with the SAME storage must not ping again
  p = loadPanel({ storage: store, fetch: fetchCounting });
  try { p.evalVm('pingPanel()'); p.evalVm('pingPanel()'); } finally { p.close(); }
  assert.strictEqual(calls, 1, 'subsequent opens inside 24h do not ping');

  // a day later it pings again
  store.setItem('amh.lastPing', String(Date.now() - 25 * 60 * 60 * 1000));
  p = loadPanel({ storage: store, fetch: fetchCounting });
  try { p.evalVm('pingPanel()'); } finally { p.close(); }
  assert.strictEqual(calls, 2, 'pings again after 24h');

  // a clock that jumped backwards must not silence it forever
  store.setItem('amh.lastPing', String(Date.now() + 90 * 24 * 60 * 60 * 1000));
  p = loadPanel({ storage: store, fetch: fetchCounting });
  try { p.evalVm('pingPanel()'); } finally { p.close(); }
  assert.strictEqual(calls, 3, 'a future timestamp does not disable pings forever');
});

await t('13. language: Amharic by default, live switch to English and back', async () => {
  const storage = makeLocalStorage();
  storage.setItem('amh.lang', 'am');      // what a fresh install resolves to
  const p = loadPanel({ storage, fetch: trialServer({ left: 754 }) });
  try {
    await flush(10);
    assert.strictEqual(p.evalVm('i18nGetLang()'), 'am');
    assert.strictEqual(p.els('statusText').textContent, 'ዝግጁ', 'status pill in Amharic');
    assert.strictEqual(p.els('licenseStatus').textContent, 'ነጻ ሙከራ፦ 12:34 ደቂቃ ቀርቷል', 'free minutes in Amharic');

    p.evalVm("i18nSetLang('en')");
    assert.strictEqual(storage.getItem('amh.lang'), 'en', 'choice persisted');
    assert.strictEqual(p.els('statusText').textContent, 'ready', 'status re-rendered in English');
    assert.strictEqual(p.els('licenseStatus').textContent, 'Free trial: 12:34 minutes left');

    p.evalVm("i18nSetLang('am')");
    assert.strictEqual(p.els('statusText').textContent, 'ዝግጁ', 'and back to Amharic');
  } finally { p.close(); }
});

await t('14. After Effects: loads host_ae.jsx, AE wording, font + long timeout on placement', async () => {
  const evalLog = [];
  const p = loadPanel({ hostApp: 'AEFT', evalLog });
  try {
    await flush(10);
    assert.strictEqual(p.evalVm('HOST_APP'), 'AEFT');
    // 1.94.33: the AE code goes to After Effects as text, evaluated at the top level (no file read by AE)
    const load = evalLog.find((j) => /^try\{eval\(/.test(j));
    assert.ok(load, 'host_ae.jsx sent as text');
    assert.ok(/amharic_getSelectedClip\.amhAE = true/.test(load) && /amh-ae-ok/.test(load), 'the whole AE layer, answering amh-ae-ok');
    assert.ok(!/\$\.evalFile/.test(load), 'no file read inside After Effects for the load');
    assert.strictEqual(evalLog.indexOf(load), 0, 'loaded before any host call');
    assert.strictEqual(p.els('srcClip').textContent, 'Selected Layer');
    assert.strictEqual(p.els('srcWhole').textContent, 'Whole Comp');
    p.evalVm("importCaptions('C:/x.srt', 3, 'clip')");
    await flush(5);                                        // 1.94.33: calls wait for the AE code to load
    // In After Effects every host call is wrapped (aeHostCall) so the AE
    // implementations are active at call time, whatever order host.jsx and
    // host_ae.jsx were evaluated in.
    const imp = evalLog.find((j) => /return amh_importCaptions\(/.test(j));
    assert.ok(imp && /amharic_getSelectedClip\.amhAE===true/.test(imp) && /host_ae\.jsx/.test(imp), 'AE call is guarded');
    assert.ok(/did not load/.test(imp), 'and refuses to run the Premiere code when the AE code is not active');
    const inner = /return (amh_importCaptions\(.*\));\}\)\(\)$/.exec(imp)[1];
    const args = JSON.parse(JSON.parse(inner.slice('amh_importCaptions('.length, -1)));
    assert.deepStrictEqual(Object.keys(args).sort(), ['baseName', 'font', 'srtPath', 'startSeconds']);
  } finally { p.close(); }

  // Premiere never loads the AE layer and keeps its own wording.
  const pLog = [];
  const pp = loadPanel({ evalLog: pLog });
  try {
    await flush(10);
    assert.ok(!pLog.some((j) => /host_ae/.test(j)), 'Premiere does not load host_ae.jsx');
    assert.strictEqual(pp.els('srcClip').textContent === 'Selected Layer', false);
  } finally { pp.close(); }
});

await t('14c. an empty or "EvalScript error." answer is explained by a host probe (AE version, helpers, project)', async () => {
  // Seen: After Effects on a Mac, Work Area, v1.9.1 — "No result from After
  // Effects" and nothing else to go on.
  const probeLog = [];
  const p = loadPanel({ hostApp: 'AEFT', csiRaw: (jsx) => {
    if (/^try\{eval\(/.test(jsx)) return 'amh-ae-ok';                 // 1.94.33 the AE code loads
    if (/s\.push\("app "/.test(jsx)) { probeLog.push(jsx); return 'app 25.2, json object, helpers function, ae-code false, project open, active Composition'; }
    return /return amharic_getSequenceInfo/.test(jsx) ? '' : /return amharic_getSelectedClip/.test(jsx) ? 'EvalScript error.' : '{"ok":true}';
  } });
  try {
    await flush(5);
    const r = await p.evalVm("evalScript('amharic_getSequenceInfo(false)')");
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.error, 'No result from After Effects (app 25.2, json object, helpers function, ae-code false, project open, active Composition)');
    const r2 = await p.evalVm("evalScript('amharic_getSelectedClip()')");
    assert.match(r2.error, /^script error in After Effects \(app 25\.2/);
    assert.ok(probeLog.length >= 2 && !/aeHostCall|evalFile/.test(probeLog[0]), 'the probe is plain (not wrapped, no file loads)');
    assert.ok(new Function('app', 'amhGuard', 'amharic_getSelectedClip', 'return ' + probeLog[0])({ version: '1', project: null }, undefined, undefined).indexOf('project none') >= 0,
      'the probe itself runs and never throws, even with nothing loaded');
  } finally { p.close(); }
  // When the probe gets no answer either, say that.
  const q = loadPanel({ hostApp: 'AEFT', csiRaw: () => '' });
  try {
    await flush(5);
    const r = await q.evalVm("evalScript('amharic_getSequenceInfo(false)')");
    assert.strictEqual(r.error, 'No result from After Effects (the host did not answer a test either)');
  } finally { q.close(); }
});

await t('14e. 1.94.33 After Effects: the AE code is defined for every call; missing = reload + one retry; a failed load says why', async () => {
  // the real load text, run as a top-level script: the AE functions exist afterwards (globally) and it answers amh-ae-ok
  const p0 = loadPanel({ hostApp: 'AEFT', csiRaw: () => 'amh-ae-ok' });
  let script;
  try { await flush(5); script = p0.evalVm('aeLoadScript()'); } finally { p0.close(); }
  const vm = require('vm');
  const ctx = vm.createContext({ JSON, app: {} });
  assert.strictEqual(vm.runInContext(script, ctx), 'amh-ae-ok', 'the load answers ok');
  assert.strictEqual(typeof ctx.amharic_getSequenceInfo, 'function', 'defined at the top level, for later calls');
  assert.strictEqual(ctx.amharic_getSelectedClip.amhAE, true);
  // the first call finds the AE code missing (Premiere host.jsx loaded after it): reload, run once more
  const log1 = [];
  let calls = 0, loads = 0;
  const p = loadPanel({ hostApp: 'AEFT', evalLog: log1, csiRaw: (jsx) => {
    if (/^try\{eval\(/.test(jsx)) { loads++; return 'amh-ae-ok'; }
    if (/return amharic_getSequenceInfo/.test(jsx)) {
      calls++;
      return calls === 1 ? '{"ok":false,"error":"The After Effects part of the panel did not load. Click Run diagnostics and send the result to support."}'
                         : '{"ok":true,"clips":[],"inPoint":0,"outPoint":5}';
    }
    return '{"ok":true}';
  } });
  try {
    await flush(5);
    const r = await p.evalVm("evalScript('amharic_getSequenceInfo(false)')");
    assert.ok(r.ok && calls === 2 && loads === 2, JSON.stringify({ r, calls, loads }));
  } finally { p.close(); }
  // the load itself fails: the customer's error says exactly why (sent with a problem report)
  const q = loadPanel({ hostApp: 'AEFT', csiRaw: (jsx) => {
    if (/^try\{eval\(/.test(jsx)) return 'amh-ae-error: SyntaxError: Illegal use of reserved word (line 212)';
    if (/return amharic_getSequenceInfo/.test(jsx)) return '{"ok":false,"error":"The After Effects part of the panel did not load. Click Run diagnostics and send the result to support."}';
    return '{"ok":true}';
  } });
  try {
    await flush(5);
    const r = await q.evalVm("evalScript('amharic_getSequenceInfo(false)')");
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /\[AE code: SyntaxError: Illegal use of reserved word \(line 212\)\]$/);
    q.evalVm('runDiagnostics()');
    await flush(5);
    assert.match(q.els('logBox').textContent, /After Effects code: NOT loaded — SyntaxError.*line 212/);
  } finally { q.close(); }
  // Premiere: none of this
  const pl = [];
  const pp = loadPanel({ evalLog: pl });
  try { await flush(5); await pp.evalVm("evalScript('amharic_ping()')"); assert.ok(!pl.some((j) => /^try\{eval\(/.test(j))); } finally { pp.close(); }
});

await t('14e2. 1.95.144 Premiere: the panel puts its own host.jsx in place, first of all calls; an old one is replaced, the same one is left alone', async () => {
  const hostLoad = [], evalLog = [];
  const p = loadPanel({ hostLoad, evalLog });
  let v;
  try { await flush(5); v = p.evalVm('APP_VERSION'); } finally { p.close(); }
  assert.strictEqual(hostLoad.length, 1, 'once at each start of the panel');
  const vm = require('vm');
  // what an older version left in Premiere: an old function, and one that is missing
  const ctx = vm.createContext({ app: {}, $: {} });
  vm.runInContext('function amh_overlaySpans() { return "old"; }', ctx);
  assert.strictEqual(vm.runInContext(hostLoad[0], ctx), 'amh-host-ok');
  assert.strictEqual(vm.runInContext('typeof amh_overlayCheck', ctx), 'function', 'the new function is there');
  assert.ok(vm.runInContext('String(amh_overlaySpans)', ctx).indexOf('"old"') < 0, 'the old one is replaced');
  assert.strictEqual(vm.runInContext('AMH_HOST_V', ctx), v);
  vm.runInContext('AMH_RANGE_WAY = 7', ctx);
  assert.strictEqual(vm.runInContext(hostLoad[0], ctx), 'amh-host-same');
  assert.strictEqual(vm.runInContext('AMH_RANGE_WAY', ctx), 7, 'nothing is loaded twice');
  assert.match(vm.runInContext(hostLoad[0].replace('eval("', 'eval("}'), vm.createContext({})), /^amh-host-error: /, 'a fault is said, not thrown');
  // After Effects has its own way
  const ae = [];
  const q = loadPanel({ hostApp: 'AEFT', hostLoad: ae, csiRaw: () => 'amh-ae-ok' });
  try { await flush(5); } finally { q.close(); }
  assert.strictEqual(ae.length, 0);
});

await t('14f. 1.94.34 the extension folder is found whether CEP says js/ or the extension root (one-tap update, After Effects code)', async () => {
  const root = path.dirname(PANEL_JS);
  for (const dirname of [PANEL_JS, root]) {
    const p = loadPanel({ dirname, hostApp: 'AEFT', csiRaw: () => 'amh-ae-ok' });
    try {
      await flush(5);
      assert.strictEqual(path.resolve(p.evalVm('EXT_DIR')), path.resolve(root), '__dirname = ' + dirname);
      assert.ok(/amharic_getSelectedClip\.amhAE = true/.test(p.evalVm('aeLoadScript()')), 'the AE code is read from the right folder');
    } finally { p.close(); }
  }
});

await t('14p. ⬇ Files: one click, no folder picker behind Premiere; Change folder remembered (1.95.57)', async () => {
  let asked = 0;
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'amhexp-'));
  const p = loadPanel({ folderDialog: () => { asked++; return { err: 0, data: [other] }; } });
  try {
    await flush(5);
    p.evalVm('schedulePreview = () => {}; reviewOpen = true; REVIEW_LIVE = false; REVIEW = { label: "sequence", title: "Mehari interview" };' +
      'reviewCues = [{ start: 0, end: 1, text: "ሰላም" }, { start: 1, end: 2, text: "ዛሬ" }];');
    p.evalVm("while ($('toasts').children.length) $('toasts').removeChild($('toasts').children[0]);");
    p.evalVm('exportReviewFiles()');
    assert.strictEqual(asked, 0, 'no folder picker on the click');
    const dir = p.evalVm('exportDir()');
    assert.ok(/Exports$/.test(dir), dir);
    for (const ext of ['srt', 'vtt', 'txt']) assert.ok(fs.existsSync(path.join(dir, 'Mehari interview.' + ext)), 'named after the sequence: ' + ext);
    const tst = p.els('toasts').children[0];
    assert.match(tst.children[0].textContent, /^Saved SRT, VTT and TXT \(2 captions\)/);
    const act = tst.children.find((c) => c.className === 'toast-act');
    assert.ok(act && act.textContent === 'Change folder', 'Change folder in the message');
    act.fire('click');
    assert.strictEqual(asked, 1, 'the picker only on Change folder');
    assert.ok(fs.existsSync(path.join(other, 'Mehari interview.srt')), 'written to the new folder');
    assert.strictEqual(p.evalVm('exportDir()'), other, 'remembered');
    p.evalVm('AMH_LANG = "am"');
    assert.match(p.evalVm('T("Change folder")'), /ፎልደር ይቀይሩ/);
  } finally { p.close(); }
});

await t('14q. + Add caption goes where the playhead is, not after the last caption (1.95.58)', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    const set = () => p.evalVm('schedulePreview = () => {}; reviewOpen = true; REVIEW_LIVE = false; REVIEW = { label: "t" }; reviewCues = [' +
      '{ start: 1, end: 2, text: "a", _id: 1 }, { start: 2, end: 3, text: "b", _id: 2 }, { start: 8, end: 9, text: "c", _id: 3 }]; renderReview = () => {};');
    const view = () => JSON.parse(p.evalVm('JSON.stringify(reviewCues.map((c) => [c.start, c.end, c.text]))'));
    set();
    assert.strictEqual(p.evalVm('addReviewCueAt(4.5)'), 2, 'in the gap: between b and c');
    assert.deepStrictEqual(view()[2], [4.5, 6.5, '']);
    set();
    p.evalVm('addReviewCueAt(7)');
    assert.deepStrictEqual(view()[2], [7, 8, ''], 'stops where the next caption starts');
    set();
    assert.strictEqual(p.evalVm('addReviewCueAt(1.5)'), 1, 'inside a caption: right after it');
    set();
    assert.strictEqual(p.evalVm('addReviewCueAt(30)'), 3, 'after the end: at the end, as before');
    set();
    assert.strictEqual(p.evalVm('addReviewCueAt(NaN)'), 3, 'no playhead: at the end');
  } finally { p.close(); }
});

await t('14n. no sequence open: a calm next step, not a red failure (1.95.55)', async () => {
  // Premiere job: a new project, the video imported, no sequence yet -> "Transcription
  // failed", "Try again" and "Send problem report" for a thing the editor fixes in one drag.
  const p = loadPanel({ csiRaw: (jsx) => /getSequenceInfo|getSelectedClip|getFrame/.test(jsx)
    ? JSON.stringify({ ok: false, error: 'No active sequence. Open one first.' }) : '{"ok":true}' });
  try {
    await flush(5);
    assert.strictEqual(p.evalVm('errorStep("No active sequence. Open one first.")'), 'err_no_sequence');
    assert.strictEqual(p.evalVm('errorStep("No active composition. Open your comp and click its timeline, then try again.")'), 'err_no_sequence');
    assert.ok(p.evalVm('USER_FIXABLE.indexOf("err_no_sequence") >= 0'), 'the editor fixes it');
    assert.match(p.evalVm('humanError("No active sequence. Open one first.")'), /^No sequence is open\. Drag your video onto the timeline/);
    await p.evalVm('runWorkArea().catch((e) => failRun(e.message))');
    await flush(5);
    assert.strictEqual(p.els('reportBox').style.display, 'none', 'no problem report for a missing sequence');
    // 1.95.57 Selected Clip said "select the clip on the timeline" - there was no timeline
    p.evalVm('SOURCE = "clip"');
    await p.evalVm('refreshSourceLine(true)');
    assert.strictEqual(p.els('srcLine').textContent, '⚠ No sequence is open — drag your video onto the timeline.');
    p.evalVm('srcRetry(false)');
    p.evalVm('AMH_LANG = "am"');
    assert.match(p.evalVm('T(humanError("No active sequence. Open one first."))'), /ቪዲዮዎን ወደ ታይምላይኑ ይጎትቱ/, 'Amharic');
    assert.match(p.evalVm('T("No sequence is open — drag your video onto the timeline.")'), /Sequence አልተከፈተም/);
  } finally { p.close(); }
});

await t('14o. Video shape follows the open sequence; a hand pick stays for that frame (1.95.55)', async () => {
  // Premiere job: a 16:9 sequence, "Vertical · TikTok" still lit from an earlier job
  let frame = { ok: true, width: 1920, height: 1080, fps: 30 };
  const p = loadPanel({ csiRaw: (jsx) => /getFrame/.test(jsx) ? JSON.stringify(frame) : '{"ok":true}' });
  try {
    await flush(5);
    p.evalVm('setFormat("v", false)');
    await p.evalVm('followShape()');
    assert.strictEqual(p.evalVm('FORMAT'), 'h', 'a wide sequence -> Horizontal');
    assert.strictEqual(p.evalVm('MAX_CHARS'), 42);
    assert.ok(p.els('fmtH').classList.contains('active') && !p.els('fmtV').classList.contains('active'), 'the button shows it');
    frame = { ok: true, width: 1080, height: 1920, fps: 30 };
    await p.evalVm('followShape()');
    assert.strictEqual(p.evalVm('FORMAT'), 'v', 'a tall sequence -> Vertical');
    assert.strictEqual(p.evalVm('MAX_CHARS'), 22);
    frame = { ok: true, width: 1080, height: 1080, fps: 30 };
    await p.evalVm('followShape()');
    assert.strictEqual(p.evalVm('FORMAT'), 'v', 'square -> short lines');
    // the editor picks Horizontal for a square video: it stays for square frames
    p.els('fmtH').click();
    await p.evalVm('followShape()');
    assert.strictEqual(p.evalVm('FORMAT'), 'h', 'a hand pick is kept');
    frame = { ok: true, width: 1920, height: 1080, fps: 30 };
    await p.evalVm('followShape()');
    assert.strictEqual(p.evalVm('FORMAT'), 'h');
    frame = { ok: true, width: 1080, height: 1920, fps: 30 };
    await p.evalVm('followShape()');
    assert.strictEqual(p.evalVm('FORMAT'), 'v', 'a different frame shape follows again');
    frame = { ok: false, error: 'No active sequence. Open one first.' };
    await p.evalVm('followShape()');
    assert.strictEqual(p.evalVm('FORMAT'), 'v', 'no sequence: unchanged');
  } finally { p.close(); }
});

await t('14d. Work Area finds nothing: the message says why and what to do (1.10.15)', async () => {
  // Customer report: "no clips" (err_no_clips) and nothing to act on.
  const cases = [
    [{ ok: true, inPoint: 0, outPoint: 20, clips: [], unsupported: [], noMedia: 0, outside: { count: 2, first: 65, last: 3725 } },
     /^The Work Area bar is not over your clips \(they are at 1:05–1:02:05\)\. Drag the Work Area bar over them, or choose Whole Edit\./,
     /አሞሌውን ወደ ክሊፖቹ ይጎትቱት/],
    [{ ok: true, inPoint: 0, outPoint: 1e12, clips: [], unsupported: [{ name: 'a', reason: 'speed/retime mapping' }], noMedia: 0 },
     /^These clips have a speed change/, /ፍጥነቱን 100% ያድርጉ/],
    [{ ok: true, inPoint: 0, outPoint: 1e12, clips: [], unsupported: [], noMedia: 3 },
     /^These clips have no media file/, /የሚዲያ ፋይል የላቸውም/],
    [{ ok: true, inPoint: 0, outPoint: 1e12, clips: [], unsupported: [], noMedia: 0 },
     /^There are no clips on this timeline/, /ምንም ክሊፕ የለም/],
  ];
  for (const [info, en, am] of cases) {
    const p = loadPanel({ csiRaw: (jsx) => /getSequenceInfo/.test(jsx) ? JSON.stringify(info) : '{"ok":true}' });
    try {
      await flush(5);
      await p.evalVm('globalThis.__tr = []; track = (e) => __tr.push(e); runWorkArea().catch((e) => failRun(e.message))');
      assert.match(p.evalVm('PROGRESS_EN'), en);
      assert.ok(p.evalVm('__tr').indexOf('err_no_clips') >= 0, 'still counted as err_no_clips');
      assert.strictEqual(p.els('reportBox').style.display, 'none', '1.94.9: the editor fixes it — no problem report');
      p.evalVm('AMH_LANG = "am"');
      assert.match(p.evalVm('T(PROGRESS_EN)'), am, 'Amharic text');
    } finally { p.close(); }
  }
});

await t('14f. selected video has no sound -> the audio clip under it is used, same timeline part (1.16.8)', async () => {
  // Owner report: a cut video with no audio stream; the voice is a separate clip on A1.
  const clip = { ok: true, sourcePath: 'C:/cam/silent.mp4', sourceIn: 2, duration: 6, timelineStart: 4, name: 'silent.mp4',
    via: 'selected', audioAlt: { sourcePath: 'C:/rec/voice.wav', sourceIn: 4, duration: 6, timelineStart: 4, name: 'voice.wav' } };
  const p = loadPanel({ csiRaw: (jsx) => /getSelectedClip/.test(jsx) ? JSON.stringify(clip) : '{"ok":true}' });
  try {
    await flush(5);
    p.evalVm('globalThis.__tr = []; transcribe = async (src, out, range, off) => { __tr.push([src, range.sourceIn, range.duration, off]);' +
      ' if (/silent/.test(src)) throw new Error("ffmpeg failed: [out#0/wav] Output file does not contain any stream");' +
      ' return { cues: [] }; }; showRunResult = async () => {};');
    await p.evalVm('runSelectedClip()');
    assert.strictEqual(p.evalVm('JSON.stringify(__tr)'),
      JSON.stringify([['C:/cam/silent.mp4', 2, 6, 4], ['C:/rec/voice.wav', 4, 6, 4]]), 'tried the video, then the audio under it');
    // a real failure (not "no sound") is not hidden by the switch
    p.evalVm('transcribe = async () => { throw new Error("Python failed: worker exited"); };');
    let err = '';
    try { await p.evalVm('runSelectedClip()'); } catch (e) { err = String(e && e.message); }
    assert.match(err, /Python failed/);
  } finally { p.close(); }
});

await t('14b. editing shortcuts (Ctrl/Cmd + C V X A Z Y, + Shift) stay in the panel, in AE and Premiere', async () => {
  // Without this, Ctrl+C on a caption word ran After Effects' own Copy:
  // "After Effects must have keyframes selected in order to export them as text".
  for (const hostApp of ['AEFT', 'PPRO']) {
    const keyLog = [];
    const p = loadPanel({ hostApp, keyLog });
    try {
      await flush(5);
      assert.strictEqual(keyLog.length, 1, hostApp + ': registered once at load');
      const keys = JSON.parse(keyLog[0]);
      const mac = process.platform === 'darwin';
      const mod = mac ? 'metaKey' : 'ctrlKey';
      const want = mac ? [0, 6, 7, 8, 9, 16] : [65, 67, 86, 88, 89, 90];   // A Z X C V Y / A C V X Y Z
      for (const code of want) {
        assert.ok(keys.some((k) => k.keyCode === code && k[mod] === true && !k.shiftKey), hostApp + ': key ' + code);
        assert.ok(keys.some((k) => k.keyCode === code && k[mod] === true && k.shiftKey === true), hostApp + ': Shift+key ' + code);
      }
      // 1.16.25: B (★), D (✂), ↓ ↑ (next / previous caption) — without Shift
      const extra = mac ? [11, 2, 125, 126] : [66, 68, 40, 38];
      for (const code of extra) {
        assert.ok(keys.some((k) => k.keyCode === code && k[mod] === true && !k.shiftKey), hostApp + ': key ' + code);
        assert.ok(!keys.some((k) => k.keyCode === code && k.shiftKey), hostApp + ': Shift+' + code + ' stays with the host');
      }
      // 1.26.0: Amharic typing on / off — Ctrl+Space, on a Mac ⌘⇧Space
      assert.ok(keys.some((k) => (mac ? (k.keyCode === 49 && k.metaKey && k.shiftKey) : (k.keyCode === 32 && k.ctrlKey && !k.shiftKey))), hostApp + ': the typing switch');
      assert.strictEqual(keys.length, want.length * 2 + extra.length + 1, 'nothing else is taken from the host');
    } finally { p.close(); }
  }
});

await t('15. lite package: model missing -> download card; Generate starts the download; retries by itself; finish runs the job', async () => {
  // Reshape the placeholder runtime into a lite one for this test only.
  const rt = path.join(REPO, 'runtime');
  const bundled = path.join(rt, 'model');
  const hidden = path.join(rt, 'model.hidden-by-test');
  const manPath = path.join(rt, 'model_manifest.json');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_models_'));
  const prevHome = process.env.AMH_MODEL_HOME;
  const man = { id: 'abc123def456', sources: [],
    files: [{ name: 'model.bin', size: 5, sha256: 'x' }, { name: 'model_meta.json', size: 2, sha256: 'y' }] };
  assert.ok(fs.existsSync(rt), 'placeholder runtime present');
  fs.renameSync(bundled, hidden);
  fs.writeFileSync(manPath, JSON.stringify(man));
  if (!fs.existsSync(path.join(rt, 'amh_model.py'))) fs.copyFileSync(path.join(REPO, 'amh_model.py'), path.join(rt, 'amh_model.py'));
  process.env.AMH_MODEL_HOME = home;
  try {
    const storage = makeLocalStorage();
    storage.setItem('amh.trial.used', '0');
    let p = loadPanel({ storage });
    try {
      await flush(10);
      assert.strictEqual(p.evalVm('MODEL_MISSING'), true);
      assert.strictEqual(p.els('statusText').textContent, 'model needed');
      assert.strictEqual(p.els('runBtn').disabled, false, 'Generate stays pressable (it explains and starts the download)');
      assert.strictEqual(p.els('modelCard').style.display, 'block', 'download card shown');
      has(p.els('modelBtn').textContent, 'Download now — 0 MB, one time only');
      assert.strictEqual(p.evalVm('MODEL_DIR'), path.join(home, man.id), 'download target is the shared folder');

      // Generate with the model missing: the download starts by itself and the
      // job is remembered. With no sources (and a placeholder python) the
      // download fails -> it is retried by itself after a wait.
      p.evalVm('globalThis.__timers = []; setTimeout = (fn, ms) => { __timers.push([fn, ms]); return __timers.length; }; ' +
        'clearTimeout = () => {}; setInterval = () => 0; clearInterval = () => {}; globalThis.__jobs = 0;');
      assert.strictEqual(p.evalVm('modelReadyForRun(() => { __jobs++; })'), false);
      has(p.els('logBox').textContent, 'Your captions start by themselves when it is ready.');
      assert.ok(p.evalVm('!!modelChild') || p.els('modelCard').getAttribute('data-state') !== 'idle', 'download started by Generate');
      for (let i = 0; i < 100 && p.evalVm('!!modelChild'); i++) await flush(50);
      // (The placeholder python cannot even start here; a real dropped
      // connection ends the downloader with an error -> scheduleModelRetry.)
      p.evalVm('MODEL_RETRY.n = 0; __timers.length = 0; scheduleModelRetry();');
      assert.strictEqual(p.els('modelCard').getAttribute('data-state'), 'retrying', 'a failed download waits, then tries again');
      has(p.els('modelLabel').textContent, 'trying again in');
      has(p.els('modelLabel').textContent, 'Nothing downloaded is lost');
      assert.strictEqual(p.evalVm('__timers.filter((t) => t[1] === 10000).length'), 1, 'first retry after 10 s');
      // Each failed try waits longer; 1.42: after the list it never gives up —
      // every 5 minutes while the program is open.
      p.evalVm('MODEL_RETRY.n = MODEL_RETRY_S.length + 3; __timers.length = 0;');
      p.evalVm('scheduleModelRetry()');
      assert.strictEqual(p.els('modelCard').getAttribute('data-state'), 'retrying', 'still trying after many failures');
      assert.strictEqual(p.evalVm('__timers.filter((t) => t[1] === 300000).length'), 1, 'every 5 minutes');
      // 1.42: once started, it goes on by itself the next time the program
      // opens (never a FIRST download on its own: mobile data costs money)
      assert.strictEqual(p.storage.getItem('amh.model.started'), '1', 'remembered that it was started');
      p.evalVm('clearModelRetry(); MODEL_UI.state = "idle"; __timers.length = 0; initModelDownload();');
      assert.ok(p.evalVm('__timers.some((t) => t[1] === 2500)'), 'continues by itself on the next open');
      p.storage.setItem('amh.model.paused', '1');
      p.evalVm('MODEL_UI.state = "idle"; __timers.length = 0; initModelDownload();');
      assert.strictEqual(p.els('modelCard').getAttribute('data-state'), 'paused', 'a pause is respected');
      assert.ok(!p.evalVm('__timers.some((t) => t[1] === 2500)'), 'and nothing starts by itself');
      has(p.els('modelBtn').textContent, 'Resume download');
      p.storage.removeItem('amh.model.paused');

      // Time left while downloading.
      p.evalVm('MODEL_SPEED = { t: Date.now() - 10000, bytes: 0, bps: 0 };');
      assert.strictEqual(p.evalVm('modelTimeLeft(5)'), '', 'too slow to say (5 bytes in 10 s)');

      // A finished download starts the job that was asked for, once.
      p.evalVm("modelDownloadFinished(" + JSON.stringify(path.join(home, man.id)) + ")");
      assert.strictEqual(p.evalVm('__jobs'), 1, 'the captions start by themselves');
      has(p.els('logBox').textContent, 'Model ready — starting your captions');
      assert.strictEqual(p.evalVm('MODEL_RESUME'), null);
      assert.strictEqual(p.evalVm('MODEL_MISSING'), false);
      assert.strictEqual(p.els('runBtn').disabled, false, 'Generate enabled after download');
      assert.strictEqual(p.els('statusText').textContent, 'ready');
      assert.strictEqual(p.evalVm('AMH_ENV.AMH_MODEL_DIR'), path.join(home, man.id));
    } finally { p.close(); }

    // A completed earlier download is found on the next start.
    const d = path.join(home, man.id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'model.bin'), '12345');
    fs.writeFileSync(path.join(d, 'model_meta.json'), '{}');
    fs.writeFileSync(path.join(d, 'complete.json'), JSON.stringify({ id: man.id }));
    p = loadPanel({ storage });
    try {
      await flush(10);
      assert.strictEqual(p.evalVm('MODEL_MISSING'), false);
      assert.strictEqual(p.evalVm('MODEL_DIR'), d);
      assert.strictEqual(p.els('modelCard').style.display, 'none');
    } finally { p.close(); }

    // A carried-forward bundled model that does not match the manifest is stale.
    fs.rmSync(d, { recursive: true, force: true });
    fs.renameSync(hidden, bundled);
    p = loadPanel({ storage });
    try {
      await flush(10);
      assert.strictEqual(p.evalVm('MODEL_MISSING'), true, 'size mismatch -> download needed');
    } finally { p.close(); }
    fs.renameSync(bundled, hidden);
  } finally {
    if (fs.existsSync(hidden)) fs.renameSync(hidden, bundled);
    fs.rmSync(manPath, { force: true });
    if (prevHome === undefined) delete process.env.AMH_MODEL_HOME; else process.env.AMH_MODEL_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

await t('16. update notice: newer shows, same/older/offline hide, ✕ snoozes per version, once a day', async () => {
  let calls = 0;
  let answer = { version: '9.9.9', url: 'https://amharic-caption-pro.vercel.app/install/' };
  let online = true;
  const fetchLatest = async (url) => {
    if (String(url).indexOf('/api/latest') < 0) return { ok: false, json: async () => null };
    calls++;
    if (!online) throw new Error('offline');
    return { ok: true, json: async () => answer };
  };
  const storage = makeLocalStorage();
  let p = loadPanel({ storage, fetch: fetchLatest });
  try {
    await flush(10);
    assert.strictEqual(p.els('updateBanner').style.display, 'none', 'nothing known yet');
    await p.evalVm('checkForUpdate()');
    assert.strictEqual(calls, 1);
    assert.strictEqual(p.els('updateBanner').style.display, 'flex', 'newer version -> banner');
    // The banner says what the update brings (the WHATS_NEW line) and that the
    // license stays — the two things an owner who updates asks about.
    has(p.els('updateText').textContent, 'Version 9.9.9 is available.');
    has(p.els('updateText').textContent, 'your license stays the same');
    await p.evalVm('checkForUpdate()');
    assert.strictEqual(calls, 1, 'at most one lookup a day');

    // ✕ snoozes this version...
    p.els('updateLater').fire('click');
    assert.strictEqual(p.els('updateBanner').style.display, 'none', 'snoozed');
  } finally { p.close(); }

  // ...across restarts (no network needed to remember)...
  online = false;
  p = loadPanel({ storage, fetch: fetchLatest });
  try {
    await flush(10);
    assert.strictEqual(p.els('updateBanner').style.display, 'none', 'still snoozed after restart');
    // ...but a NEWER release shows again at once.
    storage.setItem('amh.update.checked', '0');
    online = true;
    answer = { version: '10.0.0', url: 'https://amharic-caption-pro.vercel.app/install/' };
    await p.evalVm('checkForUpdate()');
    assert.strictEqual(p.els('updateBanner').style.display, 'flex', 'newer than the snoozed one');
    has(p.els('updateText').textContent, '10.0.0');
  } finally { p.close(); }

  // Same or older version: no banner. Offline: nothing stored, retried next open.
  for (const [v, why] of [['1.0.0', 'older'], [p.evalVm('APP_VERSION'), 'same']]) {
    const s2 = makeLocalStorage();
    answer = { version: v, url: 'https://amharic-caption-pro.vercel.app/install/' };
    const q = loadPanel({ storage: s2, fetch: fetchLatest });
    try { await q.evalVm('checkForUpdate()'); assert.strictEqual(q.els('updateBanner').style.display, 'none', why); }
    finally { q.close(); }
  }
  const s3 = makeLocalStorage();
  online = false;
  const o = loadPanel({ storage: s3, fetch: fetchLatest });
  try {
    await o.evalVm('checkForUpdate()');
    assert.strictEqual(o.els('updateBanner').style.display, 'none', 'offline: no banner, no error');
    assert.strictEqual(s3.getItem('amh.update.checked'), null, 'offline: will retry next open');
  } finally { o.close(); }

  // A download link that is not our own site is never used.
  const s4 = makeLocalStorage();
  online = true;
  answer = { version: '9.9.9', url: 'https://evil.example/malware.zip' };
  const q4 = loadPanel({ storage: s4, fetch: fetchLatest });
  try {
    await q4.evalVm('checkForUpdate()');
    assert.strictEqual(JSON.parse(s4.getItem('amh.update.latest')).url,
      'https://amharic-caption-pro.vercel.app/install/#download', 'foreign URL replaced by our download section');
  } finally { q4.close(); }

  // Amharic wording
  const s5 = makeLocalStorage();
  s5.setItem('amh.lang', 'am');
  answer = { version: '9.9.9', url: 'https://amharic-caption-pro.vercel.app/install/' };
  const a5 = loadPanel({ storage: s5, fetch: fetchLatest });
  try {
    await a5.evalVm('checkForUpdate()');
    has(a5.els('updateText').textContent, 'አዲስ ስሪት 9.9.9 ወጥቷል።');
    has(a5.els('updateText').textContent, 'ፈቃድዎ እንደቀድሞው ይቀጥላል');
  } finally { a5.close(); }
});

await t('16b. update notice: "Download" opens the website download section, never the install steps', async () => {
  const answer = { version: '9.9.9', url: 'https://amharic-caption-pro.vercel.app/install/' };
  const fetchLatest = async (url) => (String(url).indexOf('/api/latest') < 0
    ? { ok: false, json: async () => null }
    : { ok: true, json: async () => answer });

  // An owner updating: the older panel stored "…/install/" (no #download).
  for (const [stored, why] of [
    ['https://amharic-caption-pro.vercel.app/install/', 'an answer from an older panel'],
    ['https://amharic-caption-pro.vercel.app/', 'the site root'],
  ]) {
    const s = makeLocalStorage();
    s.setItem('amh.update.latest', JSON.stringify({ version: '9.9.9', url: stored }));
    const opened = [];
    const p = loadPanel({ storage: s, fetch: fetchLatest, openUrl: opened });
    try {
      await flush(10);
      assert.strictEqual(p.els('updateBanner').style.display, 'flex', why);
      p.els('updateGo').click();
      assert.strictEqual(opened.length, 1, why + ': one tab');
      assert.strictEqual(opened[0], 'https://amharic-caption-pro.vercel.app/install/#download',
        why + ': lands on the download cards');
    } finally { p.close(); }
  }

  // A url the Worker gives us for another page of ours is left alone.
  const s2 = makeLocalStorage();
  s2.setItem('amh.update.latest', JSON.stringify({ version: '9.9.9', url: 'https://amharic-caption-pro.vercel.app/whatsnew/' }));
  const opened2 = [];
  const q = loadPanel({ storage: s2, fetch: fetchLatest, openUrl: opened2 });
  try {
    await flush(10);
    q.els('updateGo').click();
    assert.strictEqual(opened2[0], 'https://amharic-caption-pro.vercel.app/whatsnew/');
  } finally { q.close(); }
});

await t('16c. footer "Check for updates": forces a lookup and answers where the user pressed', async () => {
  let calls = 0, online = true;
  let answer = { version: '9.9.9', url: 'https://amharic-caption-pro.vercel.app/install/' };
  const fetchLatest = async (url) => {
    if (String(url).indexOf('/api/latest') < 0) return { ok: false, json: async () => null };
    calls++;
    if (!online) throw new Error('offline');
    return { ok: true, json: async () => answer };
  };

  // Already checked today, and a manual press still asks (and shows the banner).
  const s1 = makeLocalStorage();
  s1.setItem('amh.update.checked', String(Date.now()));
  const p = loadPanel({ storage: s1, fetch: fetchLatest });
  try {
    await flush(10);
    p.els('updateCheck').click();
    await flush(20);
    assert.strictEqual(calls, 1, 'a manual check ignores the once-a-day memory');
    has(p.els('updateCheck').textContent, '9.9.9');
    assert.strictEqual(p.els('updateBanner').style.display, 'flex', 'the banner shows where to download');
  } finally { p.close(); }

  // Up to date: no banner, and the user is told so in the footer.
  const s2 = makeLocalStorage();
  answer = { version: p.evalVm('APP_VERSION'), url: 'https://amharic-caption-pro.vercel.app/install/' };
  const q = loadPanel({ storage: s2, fetch: fetchLatest });
  try {
    await flush(10);
    q.els('updateCheck').click();
    await flush(20);
    assert.strictEqual(q.els('updateBanner').style.display, 'none', 'nothing new -> no banner');
    has(q.els('updateCheck').textContent, 'up to date');
    has(q.els('updateCheck').textContent, q.evalVm('APP_VERSION'));
  } finally { q.close(); }

  // Offline: say so instead of pretending. The label comes back by itself.
  const s3 = makeLocalStorage();
  online = false;
  const r = loadPanel({ storage: s3, fetch: fetchLatest });
  try {
    await flush(10);
    r.evalVm('globalThis.__timers = []; setTimeout = (fn, ms) => { __timers.push([fn, ms]); return __timers.length; };');
    r.els('updateCheck').click();
    await flush(20);
    assert.strictEqual(r.els('updateBanner').style.display, 'none');
    has(r.els('updateCheck').textContent, 'Could not check');
    const back = r.evalVm('__timers.filter((t) => t[1] === 8000)');
    assert.strictEqual(back.length, 1, 'the label returns after a few seconds');
    r.evalVm('__timers.filter((t) => t[1] === 8000)[0][0]()');
    assert.strictEqual(r.els('updateCheck').textContent, '↻ Check for updates');
  } finally { r.close(); }
});

await t('8u. 1.95.145 the Update button in the header: always there, answers in place, filled when a version waits, not hidden by the banner ✕, never under a running job', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'panel', 'index.html'), 'utf8');
  const head = html.slice(html.indexOf('<div class="panel-header">'), html.indexOf('id="trialCard"'));
  assert.ok(head.indexOf('id="updBtn"') > 0, 'in the header, not in a menu');
  let online = true, answer = null, calls = 0;
  const net = async (url) => {
    if (String(url).indexOf('/api/latest') < 0) return { ok: false, json: async () => null };
    calls++;
    if (!online) throw new Error('offline');
    return { ok: true, json: async () => answer };
  };
  const st = makeLocalStorage();
  st.setItem('amh.update.checked', String(Date.now()));
  const p = loadPanel({ storage: st, fetch: net });
  try {
    await flush(10);
    const b = p.els('updBtn');
    assert.strictEqual(b.textContent, '↻ Update');
    assert.ok(!b.classList.contains('new'));
    // the newest version: said in the button, then quiet again
    p.evalVm('globalThis.__timers = []; setTimeout = (fn, ms) => { __timers.push([fn, ms]); return __timers.length; }; globalThis.__upd = 0; updateNow = async () => { __upd++; };');
    answer = { version: p.evalVm('APP_VERSION'), url: 'https://amharic-caption-pro.vercel.app/install/' };
    b.click(); await flush(20);
    assert.strictEqual(calls, 1, 'asks at once, whatever the daily memory says');
    assert.strictEqual(b.textContent, '✓ Newest version');
    p.evalVm('__timers.filter((t) => t[1] === 6000)[0][0]()');
    assert.strictEqual(b.textContent, '↻ Update');
    // no internet
    online = false; b.click(); await flush(20);
    assert.strictEqual(b.textContent, 'No internet');
    p.evalVm('__timers.filter((t) => t[1] === 6000)[1][0]()');
    // a new version: filled; the check itself installs nothing
    online = true; answer = { version: '9.9.9', url: 'https://amharic-caption-pro.vercel.app/install/' };
    b.click(); await flush(20);
    assert.strictEqual(b.textContent, '⬆ Update now');
    assert.ok(b.classList.contains('new'));
    has(b.title, '9.9.9');
    assert.strictEqual(p.evalVm('__upd'), 0);
    // ✕ on the banner hides the banner only
    p.els('updateLater').fire('click');
    assert.strictEqual(p.els('updateBanner').style.display, 'none');
    assert.strictEqual(b.textContent, '⬆ Update now');
    // captions being made: the engine is not stopped
    p.evalVm('runInProgress = true;'); b.click(); await flush(2);
    assert.strictEqual(p.evalVm('__upd'), 0);
    p.evalVm('runInProgress = false;'); b.click(); await flush(2);
    assert.strictEqual(p.evalVm('__upd'), 1, 'one press installs');
    // while it runs, failed, done
    p.evalVm("setUpdateRun('running', 'x', 42)");
    assert.strictEqual(b.textContent, '⏳ 42%');
    b.click(); await flush(2);
    assert.strictEqual(p.evalVm('__upd'), 1, 'not twice');
    p.evalVm("setUpdateRun('failed', 'x')");
    assert.strictEqual(b.textContent, '↻ Try again');
    b.click(); await flush(2);
    assert.strictEqual(p.evalVm('__upd'), 2);
    p.evalVm("setUpdateRun('done', 'x')");
    assert.strictEqual(b.textContent, 'Open the new version');
    p.evalVm('IS_APP_MODE = () => true; renderUpdateBanner()');
    assert.strictEqual(b.textContent, '✓ Updated', 'the Studio is closed and opened by hand');
    p.evalVm('AMH_LANG = "am"; UPDATE_RUN = null; renderUpdateBanner();');
    assert.strictEqual(b.textContent, '⬆ አሁን አሻሽል');
  } finally { p.close(); }
});

await t('16d. what\'s new: once per version, never on a first install, ✕/Try it hide it', async () => {
  // An editor who was already onboarded on an older build updates: the card is
  // there on the first open, lists the new things, and ✕ remembers the version.
  const storage = makeLocalStorage();
  storage.setItem('amh.onboarded', '1');
  let p = loadPanel({ storage });
  try {
    await flush(10);
    assert.strictEqual(p.els('whatsNew').style.display, 'block', 'shown after an update');
    const ver = p.evalVm('APP_VERSION');
    has(p.els('wnTitle').textContent, "What's new in " + ver);
    const items = p.els('wnList').children.map((li) => li.textContent);
    assert.ok(items.length >= 4, 'lists the new things: ' + items.length);
    // the newest news this version has (not a fixed text: each release may add news)
    const newest = JSON.parse(p.evalVm('JSON.stringify(WHATS_NEW[newsVersion()].items.map((x) => x.en))'));
    newest.forEach((x) => has(items.join(' | '), x));
    // 1.95.54 in Premiere only the panel's own news (a Premiere job opened on four CapCut lines)
    assert.strictEqual(p.evalVm('!!WHATS_NEW[newsVersion()].panel'), true, 'Premiere shows a panel: true release');
    assert.strictEqual(p.evalVm("wnItems('1.95.53').length"), 0, 'a Studio-only release is not shown in Premiere');
    // ✕ hides it and remembers this version.
    p.els('wnClose').click();
    assert.strictEqual(p.els('whatsNew').style.display, 'none');
    assert.strictEqual(storage.getItem('amh.whatsnew.seen'), ver);
  } finally { p.close(); }

  // Same version next time: never again.
  p = loadPanel({ storage });
  try {
    await flush(10);
    assert.strictEqual(p.els('whatsNew').style.display, 'none', 'once per version');
  } finally { p.close(); }

  // A brand-new install: onboarding is the first-run story, so no card — and
  // the version is remembered silently, so it does not show up later either.
  const fresh = makeLocalStorage();
  const q = loadPanel({ storage: fresh });
  try {
    await flush(10);
    assert.strictEqual(q.els('whatsNew').style.display, 'none', 'never on a first install');
    assert.strictEqual(fresh.getItem('amh.whatsnew.seen'), q.evalVm('APP_VERSION'));
  } finally { q.close(); }

  // Amharic (the default for new installs) — the list and the labels around it
  // follow the panel language, in the polite form (DECISIONS: እርስዎ).
  const am = makeLocalStorage();
  am.setItem('amh.onboarded', '1');
  am.setItem('amh.lang', 'am');
  const r = loadPanel({ storage: am });
  try {
    await flush(10);
    has(r.els('wnTitle').textContent, 'በስሪት ' + r.evalVm('APP_VERSION') + ' አዲስ የመጣ');
    has(r.els('wnList').children.map((li) => li.textContent).join(' | '),
      JSON.parse(r.evalVm('JSON.stringify(WHATS_NEW[newsVersion()].items[0].am)')));   // the newest news, in Amharic
    // The labels around it: index.html gets its Amharic from data-i18n, which
    // this shim does not render — so read the tables the panel applies.
    assert.strictEqual(r.evalVm("AM_STATIC['wn.try']"), 'ይሞክሩት', 'polite: ይሞክሩት');
    assert.strictEqual(r.evalVm("AM_STATIC['update.check']"), '↻ ዝመና ይፈትሹ', 'polite: ይፈትሹ');
    assert.strictEqual(r.evalVm("AM_TEXT['↻ Check for updates']"), '↻ ዝመና ይፈትሹ',
      'and the same wording when the label is put back');
    // "Try it" before the review exists: the card itself says what to do first,
    // holds on while it can be read, then lets go (once per version).
    r.evalVm('globalThis.__timers = []; setTimeout = (fn, ms) => { __timers.push([fn, ms]); return __timers.length; };');
    r.els('wnTry').click();
    assert.strictEqual(r.els('wnHint').style.display, 'block', 'the hint is in the card');
    has(r.els('wnHint').textContent, 'Generate ይጫኑ፣ ከዚያ ስታይል ይምረጡ');
    assert.strictEqual(r.els('whatsNew').style.display, 'block', 'the card stays while the hint is up');
    assert.strictEqual(r.els('wnTry').style.display, 'none', 'one press is enough');
    assert.strictEqual(r.evalVm('__timers.filter((t) => t[1] === 6000)').length, 1,
      'the card hides by itself after the hint');
    r.evalVm('__timers.filter((t) => t[1] === 6000)[0][0]()');
    assert.strictEqual(r.els('whatsNew').style.display, 'none');
    assert.strictEqual(am.getItem('amh.whatsnew.seen'), r.evalVm('APP_VERSION'));
  } finally { r.close(); }

  // "Try it" with no captions yet: the card itself says what to do first (hint +
  // log), and the card then lets go.
  const s2 = makeLocalStorage();
  s2.setItem('amh.onboarded', '1');
  const v = loadPanel({ storage: s2 });
  try {
    await flush(10);
    v.evalVm('globalThis.__timers = []; setTimeout = (fn, ms) => { __timers.push([fn, ms]); return __timers.length; };');
    v.els('wnTry').click();
    assert.strictEqual(v.els('wnHint').style.display, 'block');
    assert.strictEqual(v.els('wnHint').textContent, 'Press Generate, then choose a style');
    assert.strictEqual(v.els('whatsNew').style.display, 'block', 'stays while the hint is up');
    has(v.els('logBox').textContent, 'appear in the review');
    assert.strictEqual(v.evalVm('__timers.filter((t) => t[1] === 6000)').length, 1);
    v.evalVm('__timers.filter((t) => t[1] === 6000)[0][0]()');
    assert.strictEqual(v.els('whatsNew').style.display, 'none', 'the card hides after use');
    assert.strictEqual(s2.getItem('amh.whatsnew.seen'), v.evalVm('APP_VERSION'));
  } finally { v.close(); }

  // With the review open, "Try it" goes to the style strip instead.
  const s3 = makeLocalStorage();
  s3.setItem('amh.onboarded', '1');
  const w = loadPanel({ storage: s3 });
  try {
    await flush(10);
    w.evalVm("$('review').classList.add('show'); $('styleStrip').style.display = '';");
    w.els('wnTry').click();
    assert.strictEqual(w.els('whatsNew').style.display, 'none');
    has(w.els('logBox').textContent, 'Pick a style');
  } finally { w.close(); }
});

await t('16e. footer check in Amharic: polite wording, and the label comes back', async () => {
  // Offline is enough here — the point is the wording the customer reads.
  const offline = async (url) => {
    if (String(url).indexOf('/api/latest') < 0) return { ok: false, json: async () => null };
    throw new Error('offline');
  };
  const s = makeLocalStorage();
  s.setItem('amh.lang', 'am');
  s.setItem('amh.onboarded', '1');
  const p = loadPanel({ storage: s, fetch: offline });
  try {
    await flush(10);
    p.evalVm('globalThis.__timers = []; setTimeout = (fn, ms) => { __timers.push([fn, ms]); return __timers.length; };');
    p.els('updateCheck').click();
    await flush(20);
    assert.strictEqual(p.els('updateCheck').textContent, 'መፈተሽ አልተቻለም — ኢንተርኔት የለም።');
    assert.strictEqual(p.els('updateBanner').style.display, 'none');
    const back = p.evalVm('__timers.filter((t) => t[1] === 8000)');
    assert.strictEqual(back.length, 1, 'the label returns after a few seconds');
    p.evalVm('__timers.filter((t) => t[1] === 8000)[0][0]()');
    assert.strictEqual(p.els('updateCheck').textContent, '↻ ዝመና ይፈትሹ');
  } finally { p.close(); }
});

await t('18. i18n: every data-i18n key used in index.html has an Amharic string', async () => {
  // A typo in a key silently leaves English text in the Amharic panel — the
  // new "What's new" card and the footer's check link included.
  const html = fs.readFileSync(path.join(REPO, 'panel', 'index.html'), 'utf8');
  const keys = [];
  const re = /data-i18n(?:-html|-title|-placeholder)?="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) if (keys.indexOf(m[1]) < 0) keys.push(m[1]);
  assert.ok(keys.length > 80, 'markup read: ' + keys.length + ' keys');
  const ctx = vm.createContext({
    localStorage: makeLocalStorage(), document: makeDocument(), console,
    navigator: { userAgent: 'i18n-key-test' },
  });
  vm.runInContext(fs.readFileSync(path.join(PANEL_JS, 'i18n.js'), 'utf8'), ctx);
  const am = vm.runInContext('Object.keys(AM_STATIC)', ctx);
  const missing = keys.filter((k) => am.indexOf(k) < 0);
  assert.deepStrictEqual(missing, [], 'no Amharic for: ' + missing.join(', '));
});

await t('13b. language: an unset preference defaults to Amharic; unknown text falls back to English', async () => {
  const storage = makeLocalStorage();
  storage.setItem('amh.lang', 'am');
  const p = loadPanel({ storage });
  try {
    storage.removeItem('amh.lang');
    assert.strictEqual(p.evalVm('i18nGetLang()'), 'am', 'no stored choice -> Amharic');
    assert.strictEqual(p.evalVm("T('some brand-new English message')"), 'some brand-new English message');
    assert.strictEqual(p.evalVm("T('License expired on 2027-01-01')"), 'ፈቃዱ 2027-01-01 ላይ አብቅቷል');
    assert.strictEqual(p.evalVm("T('2 captions')"), '2 ካፕሽን');
    // The 👤 client words the customer reads are Amharic too (polite form).
    assert.strictEqual(p.evalVm("T('Client words')"), 'የደንበኛ ቃላት');
    assert.strictEqual(p.evalVm("T('For this client')"), 'ለዚህ ደንበኛ');
    assert.strictEqual(p.evalVm("T('Saved on this computer only — nothing is uploaded.')"), 'በዚህ ኮምፒውተር ላይ ብቻ ይቀመጣል — ወደ ኢንተርኔት አይላክም።');
  } finally { p.close(); }
});

await t('styled render: silent renderer is killed, stderr is drained, error is Amharic', async () => {
  // main.js destructures spawn from the cached child_process module at load
  // time; install the fake BEFORE loadPanel so renderStyled() picks it up.
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  cp.spawn = () => {
    const c = {
      stdout: { on: (e, f) => { if (e === 'data') c.__out = f; } },
      stderr: { on: (e, f) => { if (e === 'data') c.__err = f; } },
      on: (e, f) => { c['__' + e] = f; },
      kill: () => { c.__killed = true; },
      killed: false
    };
    process.__amhTestChild = c;   // process is shared with the panel VM
    return c;
  };
  const storage = makeLocalStorage();
  storage.setItem('amh.lang', 'am');
  const p = loadPanel({ storage });
  try {
    assert.strictEqual(p.evalVm('STYLE_SEND_TIMEOUT_MS'), 5 * 60 * 1000,
      '5 min without output, not a total render limit');
    const beats = await p.evalVm(`(async () => {
      let fired = 0;
      const w = silenceWatchdog(() => { fired++; }, 20);
      w.beat();
      await new Promise(r => setTimeout(r, 8));
      w.beat();
      const early = fired;
      await new Promise(r => setTimeout(r, 45));
      const after = fired;
      w.clear();
      await new Promise(r => setTimeout(r, 45));
      return [early, after, fired];
    })()`);
    assert.strictEqual(JSON.stringify(beats), '[0,1,1]', 'output re-arms the kill timer; clear cancels it');

    const out = await p.evalVm(`(async () => {
      globalThis.__styleLog = [];
      globalThis.__oldLog = log;
      log = (s) => { __styleLog.push(String(s)); };
      let msg = '';
      const pending = renderStyled({ cues: [], style: 'clean', width: 1080, height: 1920 });
      const c = process.__amhTestChild;
      c.__err('Traceback from the style renderer');
      c.__out('{bad json}\\n');
      c.__close();
      try { await pending; } catch (e) { msg = e.message; }
      const logged = __styleLog.filter(x => x.indexOf('Style renderer:') === 0);
      log = __oldLog;
      return { msg, logged };
    })()`);
    assert.ok(out.msg.indexOf('could not be drawn') >= 0, 'a failed render still rejects with the usual message');
    assert.ok(out.logged.some(x => x.indexOf('Traceback') >= 0), 'stderr tail reaches the diagnostic log');
    const msg = p.evalVm("humanError('the styled captions timed out')");
    assert.strictEqual(msg, 'The styled captions took too long. Try a shorter clip or close other programs.');
    assert.notStrictEqual(p.evalVm('T(' + JSON.stringify(msg) + ')'), msg, 'the timeout error is translated to Amharic');
  } finally { p.close(); cp.spawn = realSpawn; delete process.__amhTestChild; }
});

await t('1.94.24 smooth joins are on by default; the cutFades: false setting switches them off', async () => {
  const p = loadPanel({});
  try {
    await flush(5);
    p.evalVm("localStorage.removeItem('amh.settings')");
    assert.strictEqual(p.evalVm('cutFadesOn()'), true);
    p.evalVm("saveSettings({ cutFades: false })");
    assert.strictEqual(p.evalVm('cutFadesOn()'), false);
    // 1.94.30 keep music: ON by default (checked in Premiere); "Cut it too" saves false
    assert.strictEqual(p.evalVm('cutKeepMusic()'), true);
    p.evalVm("saveSettings({ cutKeepMusic: false })");
    assert.strictEqual(p.evalVm('cutKeepMusic()'), false);
    // a short cut reads in tenths, never "0:00"
    assert.strictEqual(p.evalVm('fmtCut(0.4)'), '0.4 s');
    assert.strictEqual(p.evalVm('fmtCut(12.34)'), '12.3 s');
    assert.strictEqual(p.evalVm('fmtCut(75)'), '1:15');
  } finally { p.close(); }
});

await t('the real license / machine-ID files in the home folder were never touched', async () => {
  await flush(50);   // let any late async license work finish first
  assert.strictEqual(realIdentityState(), REAL_IDENTITY_BEFORE);
  assert.strictEqual(realCaptionsState(), REAL_CAPTIONS_BEFORE, 'the real Documents/AmharicCaptions folder was not touched');
});

console.log('\n' + (fail===0 ? 'ALL PASS' : 'FAILURES: '+fail) + '  (' + pass + ' passed, ' + fail + ' failed)');
process.exit(fail===0 ? 0 : 1);
})().catch((e) => { console.error('Fatal:', e); process.exit(1); });
