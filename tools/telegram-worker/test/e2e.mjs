// End-to-end harness for the Telegram Worker sales bot + extension API.
//
// Runs the REAL src/worker.js, but with an in-memory SQLite (node:sqlite) in
// place of D1, an in-memory KV, and a fake api.telegram.org. Covers the full
// money path: pay flow, screenshot (photo/document), confirm, approve/reject
// idempotency (double-tap + Telegram retries), username changes, group->DM,
// network blips, webhook fail-closed auth, and every /api/* route.
//
// Usage:  node test/e2e.mjs
//
// Requires Node 22+ (global WebCrypto, Request/Response, node:sqlite).

import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomBytes, generateKeyPairSync, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

//                                                        Accounts
// Test-only identities. NEVER hardcode production secrets here — the repo is
// public. Defaults are random per-process (self-contained, safe to run), and
// any real admin/webhook values must come from environment variables:
//   AMH_ADMIN_ID_TEST, AMH_SECRET_TEST, AMH_WEBHOOK_SECRET_TEST
const ADMIN_ID = process.env.AMH_ADMIN_ID_TEST || String(randomBytes(4).readUInt32BE(0));
const BUYER = '900000001';
const GROUP = '-1000000000001';
const GROUP_STATUS = {};   // getChatMember answers, by user id
const SECRET = process.env.AMH_SECRET_TEST || randomBytes(32).toString('base64');
const WEBHOOK_SECRET = process.env.AMH_WEBHOOK_SECRET_TEST || randomBytes(16).toString('hex');
const SIGNING_KEY = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey
  .export({ type: 'pkcs8', format: 'pem' }).toString();
const TG = 'abcdef:TOKEN';

const WORKER_SRC = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');

const envKeys = ['AMH_TG_TOKEN', 'AMH_ADMIN_ID', 'AMH_SECRET', 'AMH_WEBHOOK_SECRET', 'DB', 'AMH_KV'];

// ── isolated D1 stand-in (mirrors migrations 0001-0006) ─────────────────────
class D1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec('PRAGMA foreign_keys = ON');
    const ddls = [
      `CREATE TABLE customers (machine_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '-',
        expiry TEXT NOT NULL DEFAULT '00000000', key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'sold',
        created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL,
        username TEXT NOT NULL DEFAULT '', machine_id TEXT NOT NULL,
        expiry TEXT NOT NULL DEFAULT '00000000', ref TEXT NOT NULL DEFAULT '',
        photo_key TEXT, chat_id TEXT, status_msg_id INTEGER,
        status TEXT NOT NULL DEFAULT 'pending',
        amount_etb INTEGER NOT NULL DEFAULT 0,
        key_issued_at TEXT, delivery_status TEXT NOT NULL DEFAULT 'pending',
        delivery_attempts INTEGER NOT NULL DEFAULT 0, delivered_at TEXT,
        delivery_lease_until TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE INDEX idx_orders_status ON orders(status)`,
      `CREATE INDEX idx_orders_uid ON orders(uid)`,
      `CREATE TABLE fsm (uid TEXT PRIMARY KEY, step TEXT NOT NULL, mid TEXT,
        photo_key TEXT, ref TEXT DEFAULT '', hint INTEGER NOT NULL DEFAULT 0,
        status_msg_id INTEGER, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `CREATE TABLE funnel (id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL DEFAULT (datetime('now')), uid TEXT NOT NULL, event TEXT NOT NULL)`,
      `CREATE INDEX idx_funnel_event ON funnel(event)`,
      `CREATE TABLE trials (machine_id TEXT PRIMARY KEY, used INTEGER NOT NULL DEFAULT 0,
        max_free INTEGER NOT NULL DEFAULT 2,
        created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
      `ALTER TABLE customers ADD COLUMN uid TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE trials ADD COLUMN last_at TEXT NOT NULL DEFAULT ''`,
      `CREATE TABLE ip_counters (ip TEXT NOT NULL, bucket TEXT NOT NULL,
        n INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (ip, bucket))`,
      `CREATE TABLE key_activations (key TEXT NOT NULL, ip TEXT NOT NULL, mid TEXT NOT NULL,
        n INTEGER NOT NULL DEFAULT 1, first_seen TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (key, ip))`,
      `CREATE UNIQUE INDEX idx_orders_pending_mid ON orders(machine_id) WHERE status='pending'`,
      `CREATE INDEX idx_orders_mid ON orders(machine_id)`,
      `CREATE INDEX idx_customers_uid ON customers(uid)`,
      `CREATE TABLE webhook_updates (update_id INTEGER PRIMARY KEY,
        received_at TEXT NOT NULL DEFAULT (datetime('now')), completed_at TEXT,
        claimed_at TEXT)`,
      `CREATE TABLE trial_uses (run_id TEXT PRIMARY KEY,
        machine_id TEXT NOT NULL, used_at TEXT NOT NULL DEFAULT (datetime('now')),
        claimed_at TEXT, completed_at TEXT, result_json TEXT)`,
    ];
    for (const ddl of ddls) this.db.exec(ddl);
    // migration 0014: permanent sales ledger + batched broadcasts (real file)
    this.db.exec(readFileSync(new URL('../migrations/0014_sales_broadcasts.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0015_referrals.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0016_partners.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0017_referral_quotes.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0018_partner_profile.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0019_activation_codes.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0020_security.sql', import.meta.url), 'utf8'));
    // 0021-0023: API rate limits, jobs-feed state, support-group membership (real files)
    this.db.exec(readFileSync(new URL('../migrations/0021_rl_d1.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0024_key_hosts.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0025_events_daily.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0026_trial_hosts.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0027_trial_minutes.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0028_plans.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0029_trial_week.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0030_genna_box.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0031_support_chat.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0032_invite_days.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0033_full_week.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0022_jobs_d1.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/0023_group_members.sql', import.meta.url), 'utf8'));
    this.db.exec("ALTER TABLE customers ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0"); // migration 0008
  }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    const w = {
      bind: (...args) => { w.args = args; return w; },
      run: () => { const r = stmt.run(...(w.args || [])); return { meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
      first: () => stmt.get(...(w.args || [])) ?? null,
      all: () => ({ results: stmt.all(...(w.args || [])) }),
    };
    return w;
  }
  batch(statements) {
    this.db.exec('BEGIN');
    try {
      const results = statements.map((s) => s.run());
      this.db.exec('COMMIT');
      return results;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

// ── in-memory KV (TTL-aware) ────────────────────────────────────────────────
function makeKV() {
  const m = new Map();
  return {
    async get(k) {
      const v = m.get(k);
      if (!v) return null;
      if (v.exp !== null && v.exp <= Date.now() / 1000) { m.delete(k); return null; }
      return v.val;
    },
    async put(k, val, opts) {
      m.set(k, { val: String(val), exp: opts && opts.expirationTtl ? Date.now() / 1000 + opts.expirationTtl : null });
    },
    async delete(k) { m.delete(k); },
    keys() { return [...m.keys()]; },
  };
}

// ── fake api.telegram.org ───────────────────────────────────────────────────
const OUTBOUND = []; // {method, body, id}
let MSG = 0;
let FAIL_NEXT = 0; // N outbound calls fail with {ok:false}
const MEDIA = new Set();   // message ids that are photos/documents (no text to edit)
const REFUSED = [];        // every call the strict fake refused, for the admin audit
const HTML_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'code', 'pre', 'a', 'tg-spoiler', 'span', 'blockquote']);
// The Bot API's HTML rules: known tags only, balanced, and every & < > escaped.
function htmlError(s) {
  s = String(s);
  const stack = [];
  const re = /<(\/?)([a-zA-Z-]+)([^>]*)>|<|&(#\d+|#x[0-9a-fA-F]+|[a-zA-Z]+);|&/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[0] === '<') return "Bad Request: can't parse entities: unexpected '<'";
    if (m[0] === '&') return "Bad Request: can't parse entities: unescaped '&'";
    if (m[0].startsWith('&')) {
      if (!/^(#|lt$|gt$|amp$|quot$)/.test(m[4] || m[0].slice(1, -1))) return `Bad Request: can't parse entities: unsupported entity ${m[0]}`;
      continue;
    }
    const tag = m[2].toLowerCase();
    if (!HTML_TAGS.has(tag)) return `Bad Request: can't parse entities: unsupported start tag "${tag}"`;
    if (m[1]) {
      if (stack.pop() !== tag) return `Bad Request: can't parse entities: can't find end tag corresponding to start tag`;
    } else stack.push(tag);
  }
  return stack.length ? "Bad Request: can't parse entities: can't find end tag" : null;
}
function tgRefusal(method, body) {
  const kb = body.reply_markup && (typeof body.reply_markup === 'string' ? JSON.parse(body.reply_markup) : body.reply_markup);
  for (const r of (kb && kb.inline_keyboard) || []) {
    for (const b of r) {
      if (!b.text) return 'Bad Request: text buttons are unallowed in the inline keyboard';
      if (b.web_app && Number(body.chat_id) < 0) return 'Bad Request: BUTTON_TYPE_INVALID';
      if (b.callback_data != null && Buffer.byteLength(String(b.callback_data)) > 64) return 'Bad Request: BUTTON_DATA_INVALID';
    }
  }
  const html = body.parse_mode === 'HTML';
  if (method === 'sendMessage' || method === 'editMessageText') {
    if (!String(body.text || '').trim()) return 'Bad Request: message text is empty';
    if (String(body.text).length > 4096) return 'Bad Request: message is too long';
    if (html) { const e = htmlError(body.text); if (e) return e; }
  }
  if (method === 'editMessageText' && MEDIA.has(`${body.chat_id}:${body.message_id}`)) return 'Bad Request: there is no text in the message to edit';
  if (method === 'sendPhoto' || method === 'sendDocument' || method === 'sendAnimation' || method === 'editMessageCaption') {
    if (String(body.caption || '').length > 1024) return 'Bad Request: message caption is too long';
    if (html && body.caption) { const e = htmlError(body.caption); if (e) return e; }
  }
  if (method === 'sendPhoto' && String(body.photo).startsWith('BQAC')) return "Bad Request: can't use file of type Document as Photo";
  if (method === 'sendDocument' && String(body.document).startsWith('AgAC')) return "Bad Request: can't use file of type Photo as Document";
  return null;
}
// Refusals the bot is BUILT to recover from (asserted where they happen): a
// file sent as a photo → re-sent as a document; a text edit on a photo card →
// redone as a caption edit.
const RECOVERED = (r) => (r.method === 'sendPhoto' && String(r.body.photo).startsWith('BQAC'))
  || (r.method === 'sendAnimation' && FILM_TEST)
  || (r.method === 'editMessageText' && /no text in the message/.test(r.description));
const realFetch = globalThis.fetch;
let FILM_REFUSED = false, FILM_TEST = false;
const JOB_PAGES = {};
const JOB_POSTS = {};
const JOB_FETCHES = [];
// fake api.github.com releases/latest (update-available notice)
const GH = { calls: 0, status: 200, body: { tag_name: 'v1.8.0' }, files: {}, dl: [], page: '' };
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.startsWith('https://github.com/kaleb21-19/amharic_caption/releases/') || url.startsWith('https://huggingface.co/kal11/')) {
    GH.dl.push({ url, range: (init.headers || {}).Range || '', method: init.method || 'GET' });
    if (url === 'https://github.com/kaleb21-19/amharic_caption/releases/latest' && GH.page) {
      return new Response(null, { status: 302, headers: { Location: GH.page } });        // the plain page's redirect
    }
    const f = GH.files[url];
    if (f === undefined) return new Response('nope', { status: 404 });
    const r = /^bytes=(\d+)-$/.exec((init.headers || {}).Range || '');
    if (r) {
      const part = f.slice(Number(r[1]));
      return new Response(part, { status: 206, headers: { 'Content-Length': String(part.length), 'Content-Range': `bytes ${r[1]}-${f.length - 1}/${f.length}` } });
    }
    return new Response(f, { status: 200, headers: { 'Content-Length': String(f.length) } });
  }
  if (url.startsWith('https://raw.githubusercontent.com/')) {   // the panel source at a release tag (What's new)
    const f = (GH.raw || {})[url];
    return new Response(f === undefined ? 'nope' : f, { status: f === undefined ? 404 : 200 });
  }
  if (url.startsWith('https://api.github.com/')) {
    GH.calls++;
    if (/\/releases\?per_page=/.test(url)) return { ok: true, status: 200, json: async () => GH.list || [] };   // the recent releases
    return { ok: GH.status === 200, status: GH.status, json: async () => GH.body };
  }
  // fake public channel pages (t.me/s/<channel>) for the jobs feed
  // single public posts (t.me/<channel>/<id>?embed=1) for the channel backfill
  if (/^https:\/\/t\.me\/[A-Za-z0-9_]+\/\d+\?embed=1/.test(url)) {
    const key = url.slice('https://t.me/'.length).split('?')[0];
    const page = JOB_POSTS[key];
    return { ok: page !== undefined, status: page !== undefined ? 200 : 404, text: async () => page || '' };
  }
  if (url.startsWith('https://t.me/s/')) {
    JOB_FETCHES.push(url);
    const page = JOB_PAGES[decodeURIComponent(url.slice('https://t.me/s/'.length))];
    return { ok: page !== undefined, status: page !== undefined ? 200 : 404, text: async () => page || '' };
  }
  if (url.startsWith('https://api.telegram.org/file/bot')) {   // a file the bot reads (guide videos)
    return new Response('MP4DATA', { status: (init.headers || {}).Range ? 206 : 200, headers: { 'Content-Length': '7' } });
  }
  if (!url.startsWith('https://api.telegram.org/bot')) return realFetch(url, init);
  const m = url.match(/\/bot[^/]+\/(\w+)$/);
  const method = m ? m[1] : '';
  let body = {};
  if (typeof init.body === 'string') {
    body = JSON.parse(init.body);
  } else if (init.body && typeof init.body.entries === 'function') {
    for (const [k, v] of init.body.entries()) body[k] = v; // FormData (photo uploads)
  }
  if (method === 'getFile') return { ok: true, json: async () => ({ ok: true, result: { file_id: body.file_id, file_path: 'videos/' + body.file_id + '.mp4' } }) };
  const entry = { method, body, id: null };
  // the welcome is a short film with the text under it: for the checks it is a message like any other
  if (method === 'sendAnimation') { entry.method = 'sendMessage'; entry.film = body.animation; body.text = body.caption; }
  OUTBOUND.push(entry);
  if (FAIL_NEXT > 0) { FAIL_NEXT--; return { ok: false, json: async () => ({ ok: false }) }; }
  // Strict like the real Bot API: these refusals used to pass unnoticed here
  // while production silently showed the admin nothing.
  const refuse = (description) => {
    entry.refused = description;
    REFUSED.push({ method, description, body });
    return { ok: false, json: async () => ({ ok: false, error_code: 400, description }) };
  };
  const bad = tgRefusal(method, body);
  if (bad) return refuse(bad);
  MSG++;
  entry.id = MSG;
  if (method === 'sendPhoto' || method === 'sendDocument') MEDIA.add(`${body.chat_id}:${MSG}`);
  if (method === 'editMessageText' || method === 'editMessageCaption') {
    return { ok: true, json: async () => ({ ok: true, result: { message_id: body.message_id, chat: { id: body.chat_id } } }) };
  }
  if (method === 'answerCallbackQuery') {
    return { ok: true, json: async () => ({ ok: true, result: true }) };
  }
  if (method === 'sendAnimation') {
    if (FILM_REFUSED) return refuse('Bad Request: failed to get HTTP URL content');
    return { ok: true, json: async () => ({ ok: true, result: { message_id: MSG, chat: { id: body.chat_id }, animation: { file_id: 'CgAC-film' } } }) };
  }
  if (method === 'getChatMember' && GROUP_STATUS[body.user_id]) {
    return { ok: true, json: async () => ({ ok: true, result: { status: GROUP_STATUS[body.user_id] } }) };
  }
  if (method === 'sendPhoto' && body.photo && typeof body.photo !== 'string') {   // an uploaded picture gets a file_id
    return { ok: true, json: async () => ({ ok: true, result: { message_id: MSG, chat: { id: body.chat_id }, photo: [{ file_id: 'AgAC-up' + MSG, file_unique_id: 'UQup' + MSG }] } }) };
  }
  return { ok: true, json: async () => ({ ok: true, result: { message_id: MSG, chat: { id: body.chat_id } } }) };
};

const worker = (await import('data:text/javascript;base64,' + Buffer.from(WORKER_SRC, 'utf8').toString('base64'))).default;

// ── helpers ─────────────────────────────────────────────────────────────────
function makeEnv(over = {}) {
  const kv = makeKV();
  const db = new D1();
  const env = {
    AMH_TG_TOKEN: TG, AMH_ADMIN_ID: ADMIN_ID, AMH_SECRET: SECRET,
    AMH_WEBHOOK_SECRET: WEBHOOK_SECRET, AMH_LICENSE_SIGNING_KEY: SIGNING_KEY,
    AMH_KV: kv, DB: db,
    ...over,
  };
  for (const k of envKeys) assert.equal(k in env, true, `missing env ${k}`);
  return { env, kv, db };
}
function msg(chat, from, extra = {}) {
  const sender = from || {};
  return {
    message: {
      message_id: MSG + 1000, date: 1755000000,
      chat: { id: chat, type: chat < 0 ? 'group' : 'private' },
      from: { id: chat, first_name: 'Buyer', username: 'buyer_user', ...sender },
      ...extra,
    },
  };
}
let UPDATE_ID = 0;
const UPDATE_IDS = new WeakMap();
function withUpdateId(update) {
  if (update && update.update_id !== undefined) return update;
  let id = UPDATE_IDS.get(update);
  if (!id) { id = ++UPDATE_ID; UPDATE_IDS.set(update, id); }
  return { ...update, update_id: id };
}
async function post(env, update, secret = WEBHOOK_SECRET, extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret, ...extraHeaders };
  const req = new Request('https://x.workers.dev/', { method: 'POST', headers, body: JSON.stringify(withUpdateId(update)) });
  return worker.fetch(req, env);
}
async function cb(env, from, data, opts = {}) {
  const chatId = opts.chatId ?? from.id;
  return post(env, {
    callback_query: {
      id: 'q' + MSG,
      from: { id: from.id, first_name: 'A', username: from.username || 'admin' },
      message: { message_id: opts.messageId ?? 500, date: 1755000000, chat: { id: chatId, type: 'private' }, text: 'x', reply_markup: opts.markup },
      data,
    },
  });
}
const api = async (env, path, { method = 'GET', body, headers = {}, cf } = {}) => {
  const req = new Request('https://x.workers.dev' + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
  });
  if (cf) Object.defineProperty(req, 'cf', { value: cf });   // Cloudflare's request.cf (country)
  return worker.fetch(req, env);
};
function keyForWith(secret, mid, expiry = '00000000') {
  const sig = createHmac('sha256', Buffer.from(secret, 'utf8')).update(`${mid}|${expiry}`).digest('hex').slice(0, 16);
  return 'AMH-' + (mid + expiry + sig).match(/.{1,4}/g).join('-');
}
// yearly (2026-11-27): a bought license ends 365 days after approval (EAT)
function yearEnd(days = 365) {
  const eat = new Date(Date.now() + 3 * 3600 * 1000);
  const d = new Date(Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate()) + days * 86400000);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}
function keyFor(mid, expiry = '00000000') {
  return keyForWith(SECRET, mid, expiry);
}
function canonicalKey(k) {
  return String(k || '').replace(/^amh/i, '').replace(/[\s-]+/g, '').toLowerCase();
}
const rows = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).all().results;
const row = (env, sql, ...a) => env.DB.prepare(sql).bind(...a).first();

// ── a fresh environment for every scenario ──────────────────────────────────
let st = 0;
function fresh(over = {}) { st++; OUTBOUND.length = 0; MSG = 0; FAIL_NEXT = 0; return makeEnv(over); }

async function startBuyFlow(env, uid = BUYER) {
  // /start in DM
  let res = await post(env, msg(Number(uid), { id: Number(uid), username: 'buyer_user' }, { text: '/start' }));
  assert.equal(res.status, 200);
  // tap 💳 Pay -> I've paid -> proof
  await cb(env, { id: Number(uid) }, 'menu:pay', { chatId: Number(uid) });
  await cb(env, { id: Number(uid) }, 'pay:proof', { chatId: Number(uid) });
}

const PASS = [];
function ok(name) { PASS.push(name); console.log('  PASS  ' + name); }

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1 — happy path, full sale, DM only');

{
  const { env, db, kv } = fresh();
  await startBuyFlow(env);

  let res = await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: 'a1b2c3d4' }));
  assert.equal(res.status, 200);
  // Assert on the state machine, not on prose: the buyer-facing copy is
  // bilingual now and will keep being reworded, but "after a valid Machine ID
  // we are waiting for a photo" is the actual contract.
  assert.equal(row(env, 'SELECT step FROM fsm WHERE uid=?', BUYER).step, 'photo',
    'a valid Machine ID advances the flow to awaiting the screenshot');
  assert.ok(JSON.stringify(OUTBOUND).includes('Now just send the payment screenshot'), 'buyer is told only the screenshot is left');

  const m = msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'FA', width: 1, height: 1 }, { file_id: 'FB', width: 2, height: 2 }] });
  res = await post(env, m);
  assert.equal(res.status, 200);

  // The screenshot IS the order: no review screen, no Confirm button.
  assert.ok(!JSON.stringify(OUTBOUND).includes('Review your order'), 'no review step');
  const received = OUTBOUND.filter((o) => o.method === 'sendMessage' && (o.body.text || '').includes('Received')).at(-1);
  assert.ok(received && received.id, '"Received" status message sent');
  ok('the screenshot books the order at once (no review / Confirm step)');

  // An old-style Confirm tap (a buyer mid-flow during the deploy) is harmless.
  res = await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  assert.equal(res.status, 200);
  let orders = rows(env, 'SELECT * FROM orders');
  assert.equal(orders.length, 1, 'one order');
  const o = orders[0];
  assert.equal(o.status, 'pending');
  assert.equal(o.machine_id, 'a1b2c3d4');
  assert.equal(o.uid, BUYER);
  assert.equal(o.photo_key, 'FB');
  assert.equal(o.status_msg_id, received.id, 'buyer status message id stored on order');
  assert.equal(rows(env, 'SELECT * FROM fsm').length, 0, 'fsm cleared once the order is booked');
  ok('order booked with proof + status_msg_id');

  const adminNotified = OUTBOUND.filter((o) => o.method === 'sendPhoto').filter((o) => o.body.caption && o.body.caption.includes('New order'));
  assert.equal(adminNotified.length, 1, 'admin notified with screenshot');
  ok('admin notified via sendPhoto');

  // double-tap confirm (Telegram retries the same callback) — must NOT create 2 orders
  res = await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  assert.equal(res.status, 200);
  orders = rows(env, 'SELECT * FROM orders');
  assert.equal(orders.length, 1, 'double confirm -> still one order');
  ok('double-tap confirm -> exactly one pending order');

  // admin approves
  res = await cb(env, { id: Number(ADMIN_ID) }, `approve:${o.id}`);
  assert.equal(res.status, 200);
  const c = row(env, 'SELECT * FROM customers WHERE machine_id=?', 'a1b2c3d4');
  assert.ok(c, 'customer row created');
  assert.equal(c.uid, BUYER, 'uid stamped on customer');
  assert.equal(c.expiry, yearEnd(), 'yearly: the key ends 365 days after approval');
  assert.equal(c.key, keyFor('a1b2c3d4', c.expiry), 'key matches keygen algorithm: ' + c.key);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', o.id).status, 'approved');
  ok('approve stamps customer.uid + key matches algorithm');

  // key delivered to buyer DM
  const dm = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === BUYER).find((x) => (x.body.text || '').includes('AMH-'));
  assert.ok(dm, 'key DM sent to buyer');
  assert.ok(dm.body.text.includes(c.key), 'DM contains the stored key');
  // buyer status message edited to approved
  const edited = OUTBOUND.filter((x) => x.method === 'editMessageText' && String(x.body.chat_id) === BUYER).find((x) => (x.body.text || '').includes('Order approved'));
  assert.ok(edited, 'buyer status edited to Approved');
  assert.ok(edited.body.text.includes('ተረጋግጧል') && edited.body.text.includes('ደረሰኙና'), 'approved status is in Amharic too, points to the receipt');
  assert.ok(dm.body.text.includes('Receipt') && dm.body.text.includes('Valid until') && dm.body.text.includes('1 year'), 'the key comes with a receipt');
  // The panel is Amharic by default: its button reads «አግብር», not "Activate".
  assert.ok(dm.body.text.includes('«አግብር»') && dm.body.text.includes('«የፈቃድ ቁልፍ»'),
    "key message uses the panel's own Amharic labels");
  assert.ok(dm.body.text.includes('Amharic Captions Studio'), 'key message covers the Studio too');
  ok('key DM + buyer status edit fired');

  // admin seen approval confirmation
  // double-tap approve (same callback retried) -> idempotent
  res = await cb(env, { id: Number(ADMIN_ID) }, `approve:${o.id}`);
  assert.equal(res.status, 200);
  assert.equal(rows(env, 'SELECT * FROM customers').length, 1, 'double approve -> one customer');
  assert.equal(OUTBOUND.filter((x) => x.method === 'sendMessage' && (x.body.text || '').includes('AMH-')).filter((x) => String(x.body.chat_id) === BUYER).length, 1, 'key DM sent exactly once');
  ok('double-tap approve -> idempotent (no dup key/DM)');

  // /api/validate — the real gate
  let r = await api(env, '/api/validate', { method: 'POST', body: { mid: 'a1b2c3d4', key: c.key } });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.deepEqual({ valid: j.valid, expiry: j.expiry }, { valid: true, expiry: c.expiry });
  assert.match(j.token || '', /^v1\.[0-9a-f]{16}\.[0-9a-f]{128}$/i, 'successful validation returns a signed lease');
  r = await api(env, '/api/validate', { method: 'POST', body: { mid: 'a1b2c3d4', key: 'AMH-' + 'f'.repeat(34) } });
  j = await r.json();
  assert.equal(j.valid, false);
  ok('/api/validate accepts real key, rejects forged');

  // New installations use a 16-hex ID. Presentation normalization (case,
  // spaces, and dashes) must resolve to the same customer row and cache key.
  const mid16 = 'a1b2c3d4e5f60718';
  const key16 = keyFor(mid16);
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'sold16', '00000000', ?, 'sold', '16')")
    .bind(mid16, key16).run();
  const pasted = 'amh ' + key16.slice(4).toLowerCase().replace(/(.{4})/g, '$1-').replace(/-$/, '');
  r = await api(env, '/api/validate', { method: 'POST', body: { mid: mid16.toUpperCase(), key: pasted }, headers: { 'CF-Connecting-IP': '198.51.100.22' } });
  j = await r.json();
  assert.equal(j.valid, true, '16-hex installation key validates after paste normalization');
  assert.match(j.token || '', /^v1\.[0-9a-f]{24}\./i, '16-hex lease payload is signed');
  ok('16-hex machine IDs and normalized key paste validate end-to-end');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1a — failed Telegram delivery is visible and retryable');

{
  const { env } = fresh();
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '1a2b3c4d' }));
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'P-DELIVERY' }] }));
  await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  const order = row(env, 'SELECT * FROM orders');
  FAIL_NEXT = 1; // the key send fails; state must not claim delivery
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${order.id}`);
  let o = row(env, 'SELECT status, delivery_status, delivery_attempts FROM orders WHERE id=?', order.id);
  assert.equal(o.status, 'approved');
  assert.equal(o.delivery_status, 'failed');
  assert.equal(o.delivery_attempts, 1);
  assert.ok(row(env, 'SELECT key FROM customers WHERE machine_id=?', '1a2b3c4d').key, 'key remains stored for retry');

  await Promise.all([
    cb(env, { id: Number(ADMIN_ID) }, `approve:${order.id}`),
    cb(env, { id: Number(ADMIN_ID) }, `approve:${order.id}`),
  ]);
  o = row(env, 'SELECT status, delivery_status, delivery_attempts FROM orders WHERE id=?', order.id);
  assert.equal(o.delivery_status, 'delivered');
  assert.equal(o.delivery_attempts, 2, 'concurrent retries share one delivery lease');
  ok('delivery failure is persisted and admin retry redelivers the key');
}

{
  const { env } = fresh();
  env.DB.prepare("INSERT INTO orders (id, uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, key_issued_at, delivery_status) VALUES (91, '91', '@pending', '91abcdef', '', '', '91', 'approved', 2500, datetime('now'), 'pending')").run();
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:detail:91');
  const card = OUTBOUND.filter((x) =>
    (x.method === 'editMessageText' || x.method === 'sendMessage') &&
    String(x.body.text || '').includes('Order #91')).at(-1);
  assert.ok(card, 'admin detail card was rendered');
  assert.ok(JSON.stringify(card.body.reply_markup || {}).includes('admin:retry-delivery:91'),
    'approved/pending delivery exposes a recovery action');
  ok('approved orders with pending delivery remain recoverable');
}

{
  const { env } = fresh({ AMH_LICENSE_SIGNING_KEY: '' });
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '2b3c4d5e' }));
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'P-NOSIGN' }] }));
  await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  const order = row(env, 'SELECT * FROM orders');
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${order.id}`);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', order.id).status, 'pending');
  assert.equal(rows(env, 'SELECT * FROM customers').length, 0, 'unready signer cannot mint/deliver a key');
  ok('approval fails closed when the lease signer is unavailable');
}

// Full purchase flow with a new 16-hex installation ID.
{
  const { env } = fresh();
  const mid = 'a1b2c3d4e5f60718';
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: mid }));
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'P16' }] }));
  await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  const order = row(env, 'SELECT * FROM orders');
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${order.id}`);
  const customer = row(env, 'SELECT machine_id, key FROM customers WHERE machine_id=?', mid);
  assert.ok(customer && customer.key, '16-hex ID completes purchase and approval');
  assert.equal(customer.machine_id, mid);
  ok('16-hex Machine IDs work through the complete Telegram sale flow');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1b — rotating AMH_SECRET must not kill existing keys');

{
  // Rotating the HMAC secret used to invalidate EVERY key ever issued: the
  // signature check runs before the database lookup, so every customer got
  // "Key not recognized" and nothing in the logs connected it to the rotation.
  // AMH_SECRET_PREV keeps old keys working through a rotation window.
  const OLD = 'old-secret-value-from-before-the-rotation';
  const NEW = 'brand-new-secret-value';
  const MID = 'a1b2c3d4';

  const oldKey = keyForWith(OLD, MID);
  const newKey = keyForWith(NEW, MID);

  // --- without the fallback: rotation breaks the old key (the bug) ---------
  {
    const { env } = fresh({ AMH_SECRET: NEW });
    env.DB.prepare('INSERT INTO customers (machine_id, key, expiry, revoked) VALUES (?,?,?,0)')
      .bind(MID, oldKey, '00000000').run();
    const r = await api(env, '/api/validate', { method: 'POST', body: { mid: MID, key: oldKey }, headers: { 'CF-Connecting-IP': '203.0.113.11' } });
    const j = await r.json();
    assert.equal(j.valid, false, 'sanity: with no PREV set, a pre-rotation key is rejected');
    assert.equal(j.reason, 'bad_signature', 'and it is rejected for the signature, not the row');
  }

  // --- with the fallback: the old key still works -------------------------
  {
    const { env } = fresh({ AMH_SECRET: NEW, AMH_SECRET_PREV: OLD });
    env.DB.prepare('INSERT INTO customers (machine_id, key, expiry, revoked) VALUES (?,?,?,0)')
      .bind(MID, oldKey, '00000000').run();
    const r = await api(env, '/api/validate', { method: 'POST', body: { mid: MID, key: oldKey }, headers: { 'CF-Connecting-IP': '203.0.113.12' } });
    const j = await r.json();
    assert.equal(j.valid, true, 'a key minted under the PREVIOUS secret still validates');
  }

  // --- new keys work too, and PREV does not weaken anything ---------------
  {
    const { env } = fresh({ AMH_SECRET: NEW, AMH_SECRET_PREV: OLD });
    env.DB.prepare('INSERT INTO customers (machine_id, key, expiry, revoked) VALUES (?,?,?,0)')
      .bind(MID, newKey, '00000000').run();
    let r = await api(env, '/api/validate', { method: 'POST', body: { mid: MID, key: newKey }, headers: { 'CF-Connecting-IP': '203.0.113.13' } });
    assert.equal((await r.json()).valid, true, 'a key minted under the CURRENT secret validates');

    // A key signed with neither secret is still refused. Uses its own machine
    // id: /api/validate rate-limits per mid as well as per IP, and reusing MID
    // here measured the throttle instead of the signature check.
    const MID2 = 'b2c3d4e5';
    const forged = keyForWith('a-third-secret-nobody-has', MID2);
    r = await api(env, '/api/validate', { method: 'POST', body: { mid: MID2, key: forged }, headers: { 'CF-Connecting-IP': '203.0.113.14' } });
    const j = await r.json();
    assert.equal(j.valid, false, 'a key signed with an unrelated secret is still forged');
    assert.equal(j.reason, 'bad_signature', 'and reported as a bad signature');
  }

  ok('AMH_SECRET rotation: old keys survive via AMH_SECRET_PREV, forgeries still fail');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1b2 — 1.94.44 a renewed computer: its old key brings back the new key');

{
  // Renewing writes a new key to the customer row. The panel still held the old
  // key and its daily /api/validate got {valid:false} -> the license was deleted
  // the day after paying. Now the old (authentic, same computer) key returns the
  // new key and a lease for the new expiry. Each call its own computer + address
  // (validate is rate-limited per Machine ID and per IP).
  const ymd = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
  const call = async (env, mid, key, ip) => (await api(env, '/api/validate', { method: 'POST', body: { mid, key }, headers: { 'CF-Connecting-IP': ip } })).json();
  const { env } = fresh();
  const put = (mid, key, expiry, revoked = 0) => env.DB.prepare('INSERT INTO customers (machine_id, key, expiry, revoked) VALUES (?,?,?,?)').bind(mid, key, expiry, revoked).run();
  // renewed before the end: a month more
  put('c3d4e5f6', keyFor('c3d4e5f6', ymd(32)), ymd(32));
  let j = await call(env, 'c3d4e5f6', keyFor('c3d4e5f6', ymd(2)), '203.0.113.31');
  assert.equal(j.valid, true, 'the old key of a renewed computer is still good');
  assert.equal(j.expiry, ymd(32), 'with the new end');
  assert.equal(canonicalKey(j.key), canonicalKey(keyFor('c3d4e5f6', ymd(32))), 'and the new key');
  assert.match(j.token || '', /^v1\.[0-9a-f]{16}\./i, 'a lease for this computer');
  // renewed after it ended, upgraded to Forever
  put('c3d4e5f7', keyFor('c3d4e5f7'), '00000000');
  j = await call(env, 'c3d4e5f7', keyFor('c3d4e5f7', ymd(-5)), '203.0.113.32');
  assert.deepEqual([j.valid, j.expiry, canonicalKey(j.key)], [true, '00000000', canonicalKey(keyFor('c3d4e5f7'))], 'an ended key upgraded to Forever');
  // the same key answered from the cache an hour before the renewal: the cache never hides it
  put('c3d4e5f8', keyFor('c3d4e5f8', ymd(3)), ymd(3));
  j = await call(env, 'c3d4e5f8', keyFor('c3d4e5f8', ymd(3)), '203.0.113.33');
  assert.equal(j.valid, true);
  assert.equal(j.key, undefined, 'the current key: no key in the answer');
  env.DB.prepare('UPDATE customers SET key=?, expiry=? WHERE machine_id=?').bind(keyFor('c3d4e5f8', ymd(33)), ymd(33), 'c3d4e5f8').run();
  env.DB.prepare("DELETE FROM rl_counters WHERE k = 'rl:val:c3d4e5f8'").run();   // the renewal comes hours later, not within the minute
  j = await call(env, 'c3d4e5f8', keyFor('c3d4e5f8', ymd(3)), '203.0.113.34');
  assert.equal(canonicalKey(j.key), canonicalKey(keyFor('c3d4e5f8', ymd(33))), 'a cached old key still finds the renewal');
  // NOT renewals - all refused as before
  put('c3d4e5f9', keyFor('c3d4e5f9', ymd(5)), ymd(5));
  j = await call(env, 'c3d4e5f9', keyFor('c3d4e5f9', ymd(40)), '203.0.113.35');
  assert.equal(j.valid, false, 'a key LATER than the row (never sold) is refused');
  assert.equal(j.key, undefined);
  put('c3d4e5fa', keyFor('c3d4e5fa', ymd(30)), ymd(30));
  j = await call(env, 'c3d4e5fa', keyFor('c3d4e5fa'), '203.0.113.36');
  assert.equal(j.valid, false, 'a Forever key replaced by a timed one is refused');
  put('c3d4e5fb', keyFor('c3d4e5fb', ymd(30)), ymd(30), 1);
  j = await call(env, 'c3d4e5fb', keyFor('c3d4e5fb', ymd(2)), '203.0.113.37');
  assert.equal(j.valid, false, 'revoked: refused');
  assert.equal(j.key, undefined);
  put('c3d4e5fc', keyFor('c3d4e5fc', ymd(-2)), ymd(-2));
  j = await call(env, 'c3d4e5fc', keyFor('c3d4e5fc', ymd(-40)), '203.0.113.38');
  assert.deepEqual([j.valid, j.reason, j.key], [false, 'expired', undefined], 'the renewal itself ended: expired, no key');
  j = await call(env, 'c3d4e5fd', keyFor('c3d4e5f6', ymd(2)), '203.0.113.39');
  assert.equal(j.valid, false, 'another computer with that old key: refused');
  assert.equal(j.key, undefined);
  ok('renewal: the old key of the same computer gets the new key + lease; never for another computer, a revoked or ended row, or a key the row never had');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1c — arriving from the panel skips the Machine ID step');

{
  // The panel's Buy button opens this chat with the id already in the message.
  // The bot used to acknowledge it and then ask for it again, making the buyer
  // hand-copy a 16-character installation id the panel had already filled in.
  const { env } = fresh();
  await post(env, msg(Number(BUYER), { id: Number(BUYER) },
    { text: 'Hello! I want to buy Amharic Captions.\nMachine ID: a1b2c3d4' }));

  const st = row(env, 'SELECT * FROM fsm WHERE uid=?', BUYER);
  assert.ok(st, 'arriving with a Machine ID starts a state');
  assert.equal(st.mid, 'a1b2c3d4', 'the Machine ID is remembered, not discarded');

  // tapping "I've paid" must go straight to the screenshot
  OUTBOUND.length = 0;
  await cb(env, { id: Number(BUYER) }, 'pay:proof', { chatId: Number(BUYER) });
  assert.equal(row(env, 'SELECT step FROM fsm WHERE uid=?', BUYER).step, 'photo',
    'skips the Machine ID step — goes straight to awaiting the screenshot');
  const said = JSON.stringify(OUTBOUND);
  assert.ok(said.includes('computer is connected') && !said.includes('Machine ID'), 'told the computer is connected — no Machine ID talk');

  // and the screenshot books the order for that computer
  await post(env, msg(Number(BUYER), { id: Number(BUYER) },
    { photo: [{ file_id: 'P1', width: 9, height: 9 }] }));
  assert.equal(row(env, "SELECT machine_id FROM orders WHERE uid=? AND status='pending'", BUYER).machine_id, 'a1b2c3d4',
    'screenshot books the order for the remembered computer');

  ok('panel hand-off: Machine ID carried through, one step removed');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1d — admin history is browsable and decisions are reversible');

{
  const { env } = fresh();
  // three decided orders + one pending
  for (let i = 1; i <= 3; i++) {
    env.DB.prepare("INSERT INTO orders (uid, chat_id, username, machine_id, photo_key, status, expiry, amount_etb, created_at) VALUES (?,?,?,?,?,?,?,?,datetime('now'))")
      .bind(String(9000 + i), String(9000 + i), 'buyer' + i, 'aaaaaaa' + i, 'PH' + i,
            ['approved', 'rejected', 'pending'][i - 1], '00000000', 2500).run();
  }

  // history must offer a button per order — it used to be plain text only
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:history');
  const hist = OUTBOUND.filter((o) => o.method === 'editMessageText').at(-1);
  const kb = JSON.stringify(hist.body.reply_markup.inline_keyboard);
  assert.ok(kb.includes('admin:detail:1'), 'history row 1 opens that order');
  assert.ok(kb.includes('admin:detail:3'), 'history row 3 opens that order');
  assert.ok(hist.body.text.includes('of <b>3</b>'), 'history states the total');

  // an APPROVED order must offer revoke — the function existed but was only
  // reachable by typing /revoke from memory
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?,?,?,?, 'sold', ?)")
    .bind('aaaaaaa1', '@buyer1', '00000000', 'AMH-TEST', '9001').run();
  OUTBOUND.length = 0;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:detail:1');
  let card = OUTBOUND.filter((o) => o.method === 'sendPhoto' || o.method === 'sendMessage').at(-1);
  assert.ok(JSON.stringify(card.body.reply_markup).includes('admin:revoke:1'),
    'an approved order can be revoked from its detail card');

  // and revoking actually kills the key
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:revoke:1');
  assert.equal(row(env, 'SELECT revoked FROM customers WHERE machine_id=?', 'aaaaaaa1').revoked, 1,
    'revoke flips the customer row');

  // Revoking must visibly change the card, not just the database — otherwise
  // the order still reads APPROVED with a Revoke button and looks like the tap
  // did nothing.
  const after = OUTBOUND.filter((o) => o.method === 'sendPhoto' || o.method === 'sendMessage').at(-1);
  assert.ok(String(after.body.caption || after.body.text || '').toUpperCase().includes('REVOKED'),
    'the card is redrawn showing the new status');
  assert.ok(JSON.stringify(after.body.reply_markup).includes('admin:unrevoke:'),
    'and now offers Restore instead of Revoke');

  // a REJECTED order must offer a way back — declining by mistake was final
  OUTBOUND.length = 0;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:detail:2');
  card = OUTBOUND.filter((o) => o.method === 'sendPhoto' || o.method === 'sendMessage').at(-1);
  assert.ok(JSON.stringify(card.body.reply_markup).includes('approve:2'),
    'a declined order can still be approved afterwards');

  // AND it must actually work. Asserting the button exists proved nothing:
  // approve() claimed WHERE status='pending', so on a rejected order it
  // changed 0 rows and answered "Already handled" while looking fine.
  await cb(env, { id: Number(ADMIN_ID) }, 'approve:2');
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', 2).status, 'approved',
    'Approve anyway actually approves a previously rejected order');
  assert.ok(row(env, 'SELECT * FROM customers WHERE machine_id=?', 'aaaaaaa2'),
    'and mints the key it owes the buyer');

  ok('history opens any order; approve/decline are reversible from the card');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1e — support lookup, and stale flows expire');

{
  const { env } = fresh();
  env.DB.prepare("INSERT INTO orders (uid, chat_id, username, machine_id, photo_key, status, expiry, amount_etb, created_at) VALUES (?,?,?,?,?, 'approved', '00000000', 2500, datetime('now'))")
    .bind('7001', '7001', 'someone', 'c0ffee11', 'PH').run();
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?,?,?,?, 'sold', ?)")
    .bind('c0ffee11', '@someone', '00000000', 'AMH-FIND-ME', '7001').run();

  // the actual support request: "my key doesn't work", here is my machine id
  OUTBOUND.length = 0;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/find c0ffee11' }));
  const found = OUTBOUND.filter((o) => o.method === 'sendMessage').at(-1);
  assert.ok(found.body.text.includes('AMH-FIND-ME'), 'lookup shows the key');
  assert.ok(found.body.text.includes('Licensed'), 'lookup shows licence state');
  const kb = JSON.stringify(found.body.reply_markup);
  assert.ok(kb.includes('admin:detail:'), 'lookup links to the order');
  assert.ok(kb.includes('admin:revoke:'), 'lookup offers revoke directly');

  // unknown machine gets a useful answer, not silence
  OUTBOUND.length = 0;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/find deadbe11' }));
  assert.ok(OUTBOUND.filter((o) => o.method === 'sendMessage').at(-1).body.text.includes('Nothing found'),
    'unknown machine id is reported clearly');

  // buyers must not be able to look each other up
  OUTBOUND.length = 0;
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '/find c0ffee11' }));
  assert.ok(!JSON.stringify(OUTBOUND).includes('AMH-FIND-ME'),
    'a non-admin cannot read someone else\'s key');

  // a purchase flow abandoned long ago must not resurface
  env.DB.prepare("INSERT INTO fsm (uid, step, mid, hint, updated_at) VALUES (?, 'photo', 'c0ffee11', 1, datetime('now','-40 days'))")
    .bind('7002').run();
  const stale = await (async () => {
    OUTBOUND.length = 0;
    await post(env, msg(7002, { id: 7002 }, { text: 'hello?' }));
    return row(env, 'SELECT * FROM fsm WHERE uid=?', '7002');
  })();
  assert.ok(!stale, 'a 40-day-old flow is dropped rather than resumed');

  ok('support lookup by Machine ID (admin only); stale purchase flows expire');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1f — buyer buttons answer, and Back always lands');

{
  // Telegram spins a button until its callback query is ANSWERED. No
  // buyer-facing branch did that, so every buyer tap sat "loading" for ~30s
  // even when it had worked — which is what "Back to menu doesn't work"
  // looked like from the buyer's side.
  const { env } = fresh();

  for (const data of ['menu:pay', 'pay:proof', 'proof:cancel', 'menu:home']) {
    OUTBOUND.length = 0;
    await cb(env, { id: Number(BUYER) }, data, { chatId: Number(BUYER) });
    assert.ok(OUTBOUND.some((o) => o.method === 'answerCallbackQuery'),
      `${data} answers the callback query (button stops spinning)`);
  }

  // Back must leave the buyer on the menu, and clear the flow
  env.DB.prepare("INSERT INTO fsm (uid, step, mid, hint, updated_at) VALUES (?, 'mid', NULL, 1, datetime('now'))")
    .bind(BUYER).run();
  OUTBOUND.length = 0;
  await cb(env, { id: Number(BUYER) }, 'proof:cancel', { chatId: Number(BUYER) });
  assert.ok(!row(env, 'SELECT * FROM fsm WHERE uid=?', BUYER), 'Back clears the purchase flow');
  const showsMenu = OUTBOUND.some((o) =>
    (o.method === 'editMessageText' || o.method === 'sendMessage')
    && JSON.stringify(o.body.reply_markup || {}).includes('workers.dev/app'));
  assert.ok(showsMenu, 'Back puts the main menu back on screen');

  // and if the edit fails (photo message, or unchanged content — safeSend
  // swallows both), the menu must still be sent rather than nothing happening
  OUTBOUND.length = 0;
  // cancel makes three outbound calls: answerCb, the reply-keyboard sweep, then
  // the edit. Fail all three so the edit is the one that falls over.
  FAIL_NEXT = 3;
  await cb(env, { id: Number(BUYER) }, 'proof:cancel', { chatId: Number(BUYER) });
  FAIL_NEXT = 0;
  const fellBack = OUTBOUND.some((o) => o.method === 'sendMessage'
    && JSON.stringify(o.body.reply_markup || {}).includes('workers.dev/app'));
  assert.ok(fellBack, 'a failed edit falls back to sending the menu');

  ok('buyer taps are acknowledged; Back always lands on the menu');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1g — every buyer message speaks Amharic; /help answers');

{
  const { env } = fresh();
  const geez = (t) => /[\u1200-\u137F]/.test(t);

  // The whole point: a buyer must never be dropped into English at a moment
  // of confusion. Walk the states a confused buyer actually reaches.
  const probes = [
    ['unknown input', { text: 'asdfghjk' }],
    ['photo sent outside the flow', { photo: [{ file_id: 'X1', width: 4, height: 4 }] }],
    ['a PDF instead of a screenshot', { document: { file_id: 'D1', mime_type: 'application/pdf' } }],
  ];
  for (const [what, payload] of probes) {
    OUTBOUND.length = 0;
    await post(env, msg(Number(BUYER), { id: Number(BUYER) }, payload));
    const said = OUTBOUND.filter((o) => o.method === 'sendMessage').map((o) => o.body.text || '').join(' ');
    assert.ok(geez(said), `${what}: the reply speaks Amharic`);
  }

  // /help must answer rather than fall through to "I didn't understand"
  OUTBOUND.length = 0;
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '/help' }));
  const help = OUTBOUND.filter((o) => o.method === 'sendMessage').at(-1);
  assert.ok(geez(help.body.text), '/help answers in Amharic');
  assert.ok(help.body.text.includes('Machine ID'), '/help covers where to find the Machine ID');
  assert.ok(JSON.stringify(help.body.reply_markup).includes('menu:pay'), '/help routes to Pay');

  // /buy goes straight to the payment details, not back to the welcome
  OUTBOUND.length = 0;
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '/buy' }));
  const buy = OUTBOUND.filter((o) => o.method === 'sendMessage').at(-1);
  assert.ok(JSON.stringify(buy.body.reply_markup).includes('plan:y1') && buy.body.text.includes('Choose a plan') && buy.body.text.includes('1 year'),
    '/buy opens the plan menu directly');

  ok('confused-buyer paths all answer in Amharic; /help and /buy work');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 1h — "I have paid" sends exactly one prompt');

{
  // Tapping "I've paid" used to edit the tapped message AND send a second one
  // saying the same thing, so two near-identical prompts arrived at once and
  // the second was English with no way back. Reported from real use.
  const { env } = fresh();
  OUTBOUND.length = 0;
  await cb(env, { id: Number(BUYER) }, 'pay:proof', { chatId: Number(BUYER) });

  const shown = OUTBOUND.filter((o) => o.method === 'sendMessage' || o.method === 'editMessageText');
  assert.equal(shown.length, 1, 'exactly one prompt, not two');
  const only = shown[0];
  assert.ok(/[\u1200-\u137F]/.test(only.body.text), 'the prompt speaks Amharic');
  assert.ok(JSON.stringify(only.body.reply_markup).includes('proof:cancel'),
    'and carries a Back button');

  // the same must hold on the panel hand-off path (mid already known)
  const env2 = fresh().env;
  env2.DB.prepare("INSERT INTO fsm (uid, step, mid, hint, updated_at) VALUES (?, 'have_mid', 'a1b2c3d4', 1, datetime('now'))")
    .bind(BUYER).run();
  OUTBOUND.length = 0;
  await cb(env2, { id: Number(BUYER) }, 'pay:proof', { chatId: Number(BUYER) });
  const shown2 = OUTBOUND.filter((o) => o.method === 'sendMessage' || o.method === 'editMessageText');
  assert.equal(shown2.length, 1, 'one prompt on the known-machine path too');
  assert.ok(JSON.stringify(shown2[0].body.reply_markup).includes('proof:cancel'),
    'which also has a Back button');

  ok('"I have paid" shows one Amharic prompt with a way back');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 2 — screenshot as document (pdf rejected, image accepted)');

{
  const { env } = fresh();
  await startBuyFlow(env);
  // a genuinely valid (non-suspicious) machine id
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '0badc0de' }));
  assert.equal(row(env, 'SELECT step FROM fsm WHERE uid=?', BUYER).step, 'photo');

  // PDF document -> rejected as "file, not photo", still waiting
  let res = await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { document: { file_id: 'PDF1', mime_type: 'application/pdf' } }));
  assert.equal(res.status, 200);
  // Assert the behaviour, not the sentence: buyer copy is bilingual and keeps
  // being reworded, but "a PDF is refused and we stay on the photo step" is
  // the contract. (The English half is checked loosely so a rewrite of the
  // Amharic does not break the suite.)
  assert.ok(JSON.stringify(OUTBOUND).toLowerCase().includes('cannot read that file'), 'pdf rejected');
  assert.equal(row(env, 'SELECT step FROM fsm WHERE uid=?', BUYER).step, 'photo', 'still awaiting photo');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM orders').n, 0, 'no order from a pdf');

  // image mimetype sent as a document -> accepted as proof, order booked
  res = await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { document: { file_id: 'IMG1', mime_type: 'image/png' } }));
  assert.equal(res.status, 200);
  const o = row(env, 'SELECT * FROM orders');
  assert.ok(o, 'order books from an image document');
  assert.equal(o.photo_key, 'IMG1');
  ok('document: pdf rejected, image accepted, order books');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 3 — username change between proof and approve');

{
  const { env } = fresh();
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER), username: 'oldname' }, { text: '1a2b3c4d' }));
  await post(env, msg(Number(BUYER), { id: Number(BUYER), username: 'oldname' }, { photo: [{ file_id: 'P1' }, { file_id: 'P2' }] }));
  // order username comes from the confirm callback's from.username
  await cb(env, { id: Number(BUYER), username: 'oldname' }, 'proof:confirm', { chatId: Number(BUYER) });
  const o = row(env, 'SELECT * FROM orders');
  assert.equal(o.username, 'oldname');
  // buyer changes username before admin approves (username is not stored in uid)
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${o.id}`);
  const dm = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === BUYER && (x.body.text || '').includes('AMH-'))[0];
  assert.ok(dm, 'key DM delivered to buyer uid regardless of username');
  assert.equal(row(env, 'SELECT name FROM customers WHERE machine_id=?', '1a2b3c4d').name, '@oldname');
  ok('username change does not break delivery; customer logs the proof-time name');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 4 — group start, DM finish');

{
  const { env } = fresh();
  // /start inside the sales group -> welcome, NO fsm
  let res = await post(env, msg(Number(GROUP), { id: Number(BUYER) }, { text: '/start' }));
  assert.equal(res.status, 200);
  assert.ok(JSON.stringify(OUTBOUND).includes('አማርኛ ካፕሽን'), 'group welcome sent');
  assert.equal(rows(env, 'SELECT * FROM fsm').length, 0, 'no fsm from group start');
  await cb(env, { id: Number(BUYER) }, 'pay:proof', { chatId: Number(GROUP) });
  assert.equal(rows(env, 'SELECT * FROM fsm').length, 0, 'group payment callback cannot create an FSM');
  ok('group /start only welcomes and payment callbacks stay private');

  // then complete the whole purchase in the DM
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: 'f00dbeef' }));
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'F1' }] }));
  await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  const o = row(env, 'SELECT * FROM orders');
  assert.ok(o, 'DM-finish order booked');
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${o.id}`);
  assert.ok(row(env, 'SELECT * FROM customers WHERE machine_id=?', 'f00dbeef'));
  ok('group-start -> DM-finish completes cleanly');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 5 — Telegram retries + network blips');

{
  const { env } = fresh();
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: 'c0ffee12' }));

  // blip: the buyer's status message fails to send (the first outbound call
  // after the screenshot books the order).
  const photoUpdate = msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'Z1' }, { file_id: 'Z2' }] });
  FAIL_NEXT = 1;
  let res = await post(env, photoUpdate);
  assert.equal(res.status, 200, 'worker still answers 200 despite blip');
  let orders = rows(env, 'SELECT * FROM orders');
  assert.equal(orders.length, 1, 'order booked despite blip');
  assert.equal(orders[0].status_msg_id, null, 'status_msg_id kept null on send failure');

  // Telegram re-delivers the exact same update (it got a 200, but a mirror/op
  // retry or double-delivery) -> must stay at one order
  res = await post(env, photoUpdate);
  assert.equal(res.status, 200);
  // …and a second screenshot only replaces the proof of the waiting order.
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'Z3' }] }));
  orders = rows(env, 'SELECT * FROM orders');
  assert.equal(orders.length, 1, 'same update replayed / second screenshot -> one order');
  assert.equal(orders[0].photo_key, 'Z3', 'the newer screenshot replaced the proof');
  ok('replayed update + blip -> still exactly one order, 200s');

  // zero coverage: a truly concurrent double-confirm — hit the DB directly to
  // simulate the second IsolRead() seeing the same pending state before the
  // first commit: run completeProof twice in parallel.
  const o = orders[0];
  res = await cb(env, { id: Number(ADMIN_ID) }, `approve:${o.id}`);
  assert.equal(res.status, 200);
  res = await cb(env, { id: Number(ADMIN_ID) }, `approve:${o.id}`);
  assert.equal(res.status, 200);
  assert.equal(rows(env, 'SELECT * FROM customers').length, 1);
  ok('approve retried/parallel -> single key');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 6 — reject path');

{
  const { env } = fresh();
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: 'a1b2c3d4' }));
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'R1' }] }));
  await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  const o = row(env, 'SELECT * FROM orders');
  // Declining is two taps now: ❌ opens a reason picker, the reason declines.
  // The buyer needs to know WHICH thing to fix, so the reason is not optional.
  let res = await cb(env, { id: Number(ADMIN_ID) }, `reject:${o.id}`);
  assert.equal(res.status, 200);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', o.id).status, 'pending',
    'tapping Decline alone does NOT decline — it asks why first');
  const picker = OUTBOUND.filter((x) => x.method === 'editMessageReplyMarkup');
  assert.ok(picker.length, 'the reason picker replaces the card buttons');
  assert.ok(JSON.stringify(picker[picker.length - 1].body).includes('rej:amount'),
    'picker offers a wrong-amount reason');

  res = await cb(env, { id: Number(ADMIN_ID) }, `rej:amount:${o.id}`);
  assert.equal(res.status, 200);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', o.id).status, 'rejected');
  assert.equal(rows(env, 'SELECT * FROM customers').length, 0, 'no key minted');
  // Assert the buyer is not left at a dead end, rather than on a phrase: they
  // must be told, AND given a way back. A decline used to send one English
  // sentence with no reason and no buttons, while the live status message they
  // were watching still said "Pending".
  const buyerMsg = OUTBOUND.filter((x) => x.method === 'sendMessage'
    && String(x.body.chat_id) === BUYER
    && (x.body.text || '').includes('could not confirm'));
  assert.ok(buyerMsg.length, 'buyer is told the proof was not verified');
  const kb = JSON.stringify(buyerMsg[buyerMsg.length - 1].body.reply_markup || {});
  assert.ok(kb.includes('pay:proof'), 'declined buyer gets a Try again button');
  assert.ok(kb.includes('t.me'), 'declined buyer gets a way to reach support');
  // the specific reason, not a generic list of everything that could be wrong
  assert.ok(buyerMsg[buyerMsg.length - 1].body.text.includes('amount did not match'),
    'buyer is told the specific reason the admin chose');
  // and the pending status they were watching is resolved, not left hanging
  const edited = OUTBOUND.filter((x) => x.method === 'editMessageText'
    && String(x.body.chat_id) === BUYER
    && (x.body.text || '').includes('Order declined'));
  assert.ok(edited.length, 'the live status message is updated to Declined');
  // re-declining an already-declined order is a no-op
  res = await cb(env, { id: Number(ADMIN_ID) }, `rej:amount:${o.id}`);
  assert.equal(res.status, 200);
  ok('decline asks why, tells the buyer that reason, offers a way back, idempotent');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 7 — existing customer cannot double-buy a machine');

{
  const { env } = fresh();
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES ('a1b2c3d4','@x','00000000',?,'sold','999')").bind(keyFor('a1b2c3d4')).run();
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: 'a1b2c3d4' }));
  assert.ok(JSON.stringify(OUTBOUND).includes('already has a key'), 'buyer told machine already has key');
  assert.equal(rows(env, 'SELECT * FROM orders').length, 0, 'no order created');
  assert.equal(rows(env, 'SELECT * FROM fsm').length, 0, 'fsm cleared');
  ok('existing key blocks a second sale on the same machine');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 8 — webhook auth: fail-closed');

{
  const { env } = fresh();
  // health + removed debug
  let r = await api(env, '/ok');
  assert.equal(await r.text(), 'ok');
  r = await api(env, '/ready');
  assert.equal(r.status, 200, 'readiness checks crypto, bindings, and webhook config');
  r = await api(env, '/debug');
  assert.equal(r.status, 405, '/debug removed');
  ok('/ok works, /debug gone');

  // wrong secret -> 401; right secret -> 200
  r = await post(env, msg(Number(BUYER), {}, { text: 'hi' }), 'wrongsecret');
  assert.equal(r.status, 401);
  r = await post(env, msg(Number(BUYER), {}, { text: 'hi' }), WEBHOOK_SECRET);
  assert.equal(r.status, 200);
  ok('webhook secret enforced (401 on wrong, 200 on right)');

  // unconfigured secret -> fail closed (500), stay silently rejected
  const { env: env2 } = fresh({ AMH_WEBHOOK_SECRET: '' });
  r = await post(env2, msg(Number(BUYER), {}, { text: 'hi' }), '');
  assert.equal(r.status, 500, 'no secret configured -> refuse update');
  const upd2 = await post(env2, msg(Number(BUYER), {}, { text: 'hi' }), 'anything');
  assert.equal(upd2.status, 500);
  ok('no webhook secret -> fail closed (500, no processing)');

  // Telegram retries the same update_id: the idempotency ledger acknowledges
  // the retry without sending a second reply.
  const { env: env3 } = fresh();
  const update = msg(Number(BUYER), { id: Number(BUYER) }, { text: '/start' });
  update.update_id = 987654;
  OUTBOUND.length = 0;
  assert.equal((await post(env3, update)).status, 200);
  const firstCount = OUTBOUND.length;
  assert.equal((await post(env3, update)).status, 200);
  assert.equal(OUTBOUND.length, firstCount, 'duplicate update is not replayed');
  // A worker crash leaves a NULL completion; an expired lease is reclaimable.
  env3.DB.prepare("INSERT INTO webhook_updates (update_id, completed_at, claimed_at) VALUES (987655, NULL, datetime('now','-11 minutes'))").run();
  const stale = msg(Number(BUYER), { id: Number(BUYER) }, { text: '/start' });
  stale.update_id = 987655;
  OUTBOUND.length = 0;
  assert.equal((await post(env3, stale)).status, 200);
  assert.ok(OUTBOUND.length > 0, 'expired webhook claim is reclaimed and processed');
  ok('webhook idempotency ledger reclaims abandoned processing leases');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 9 — extension API: trial, rate limits, API key toggle');

{
  const { env, kv } = fresh();
  // trial get
  let r = await api(env, '/api/trial?mid=a1b2c3d4');
  let j = await r.json();
  assert.equal(j.used, 0);
  r = await api(env, '/api/trial?mid=NOTHEX');
  assert.equal(r.status, 400);
  ok('/api/trial baseline');

  // two distinct IPs double-firing use -> per-machine collapse returns used=1
  r = await api(env, '/api/trial/use', { method: 'POST', body: { mid: 'a1b2c3d4' } });
  j = await r.json();
  assert.equal(j.used, 1);
  assert.equal(j.charged, true, 'first charge is explicitly accepted');
  // same machine, another IP, immediately -> 2s mid marker collapses to used=1 (200)
  r = await api(env, '/api/trial/use', { method: 'POST', body: { mid: 'a1b2c3d4' }, headers: { 'CF-Connecting-IP': '203.0.113.9' } });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.used, 1, 'double-fire collapses to one increment');
  // same mid again -> SQL 2s collapse (no KV, atomic) returns current, no extra credit
  r = await api(env, '/api/trial/use', { method: 'POST', body: { mid: 'a1b2c3d4' }, headers: { 'CF-Connecting-IP': '203.0.113.9' } });
  assert.equal(r.status, 200, 'rapid reuse returns 200 (never 429)');
  j = await r.json();
  assert.equal(j.used, 1, 'rapid reuse collapse: no blind increment');
  assert.equal(j.charged, false, 'collapsed request is not treated as a new charge');
  ok('trial/use: per-mid SQL collapse is atomic (no KV race, no 429 -> no local-increment exploit)');

  // New panels send a run ID. It is idempotent only for the MID that created it.
  const runId = 'run-idempotency-12345678';
  r = await api(env, '/api/trial/use', { method: 'POST', body: { mid: '13579bdf', run_id: runId }, headers: { 'CF-Connecting-IP': '198.51.100.30' } });
  j = await r.json();
  assert.equal(j.used, 1);
  assert.equal(j.charged, true, 'run-id charge is explicitly accepted');
  // 1.10.3: the charged free caption comes with the engine's trial ticket —
  // signed with the lease key over "trial|mid|run|until", valid ~2 hours
  const ticket = j.ticket;
  const tp = String(ticket || '').split('.');
  assert.equal(tp[0], 't1', 'a trial ticket is returned: ' + ticket);
  assert.equal(tp[1], '13579bdf');
  assert.equal(tp.slice(2, -2).join('.'), runId);
  const until = Number(tp[tp.length - 2]);
  assert.ok(until > Date.now() / 1000 + 6600 && until < Date.now() / 1000 + 7300, 'valid for 2 hours');
  assert.ok(cryptoVerify('sha256', Buffer.from('trial|13579bdf|' + runId + '|' + until),
    { key: createPublicKey(SIGNING_KEY), dsaEncoding: 'ieee-p1363' }, Buffer.from(tp[tp.length - 1], 'hex')),
    'ticket signature verifies with the lease key');
  r = await api(env, '/api/trial/use', { method: 'POST', body: { mid: '13579bdf', run_id: runId }, headers: { 'CF-Connecting-IP': '198.51.100.31' } });
  j = await r.json();
  assert.equal(j.ticket, ticket, 'a retry of the same run gets the same ticket');
  assert.equal(j.used, 1, 'same run retry is idempotent');
  assert.equal(j.duplicate, true);
  assert.equal(j.charged, true, 'duplicate run preserves the original charge result');
  r = await api(env, '/api/trial/use', { method: 'POST', body: { mid: '2468ace0', run_id: runId }, headers: { 'CF-Connecting-IP': '198.51.100.32' } });
  assert.equal(r.status, 200, 'run ID conflict fails closed with a blocking state');
  j = await r.json();
  assert.equal(j.remaining, 0);
  assert.equal(j.charged, false, 'conflicting run ID is never charged');
  assert.equal(j.ticket, undefined, 'no ticket without a charged free caption');
  assert.equal(row(env, 'SELECT used FROM trials WHERE machine_id=?', '2468ace0'), null);
  ok('trial reservations are idempotent and bound to their machine ID');

  // trial caps at max_free
  for (let i = 0; i < 6; i++) {
    const ip = '198.51.100.' + i;
    r = await api(env, '/api/trial/use', { method: 'POST', body: { mid: 'a1b2c3d4' }, headers: { 'CF-Connecting-IP': ip } });
    j = await r.json();
  }
  const used = row(env, 'SELECT used FROM trials WHERE machine_id=?', 'a1b2c3d4').used;
  assert.ok(used <= 2, `trial never exceeds cap (used=${used})`);
  r = await api(env, '/api/trial?mid=A1B2C3D4');
  assert.equal((await r.json()).used, used, 'trial GET canonicalizes Machine ID case');
  ok('trial hard-capped at max_free and case-insensitive');

  // per-IP trial GET throttle: fresh IPs — first pass 200, next mid 429
  r = await api(env, '/api/trial?mid=ffffffff', { headers: { 'CF-Connecting-IP': '203.0.113.50' } });
  assert.equal(r.status, 200);
  r = await api(env, '/api/trial?mid=dddddddd', { headers: { 'CF-Connecting-IP': '203.0.113.50' } });
  assert.equal(r.status, 429, 'trial GET per-IP throttle on cache-miss spray');
  ok('trial GET per-IP throttle');

  // validate per-IP throttle
  r = await api(env, '/api/validate', { method: 'POST', body: { mid: 'eeeeeeee', key: 'x' }, headers: { 'CF-Connecting-IP': '198.51.100.90' } });
  assert.equal(r.status, 200);
  r = await api(env, '/api/validate', { method: 'POST', body: { mid: 'eeeeeeee', key: 'y' }, headers: { 'CF-Connecting-IP': '198.51.100.90' } });
  assert.equal(r.status, 429, 'validate per-IP throttle');
  ok('validate throttling wired');

  // API-key policy: the extension API is public by default; an optional
  // deployment gate can require a header, but it is not license auth.
  const envA = fresh();
  r = await api(envA.env, '/api/trial?mid=b1b2c3d4', { headers: { 'CF-Connecting-IP': '203.0.113.60' } });
  assert.equal(r.status, 200, 'public extension API works without a client secret');
  const envMissing = fresh({ AMH_REQUIRE_API_KEY: '1' });
  r = await api(envMissing.env, '/api/trial?mid=b1b2c3d4', { headers: { 'CF-Connecting-IP': '203.0.113.60' } });
  assert.equal(r.status, 503, 'optional API gate fails closed when misconfigured');
  const envK = fresh({ AMH_REQUIRE_API_KEY: '1', AMH_API_KEY: 'sekrit' });
  r = await api(envK.env, '/api/trial?mid=c1c2c3d4', { headers: { 'CF-Connecting-IP': '203.0.113.61' } });
  assert.equal(r.status, 401, 'API_KEY set -> no header => 401');
  r = await api(envK.env, '/api/trial?mid=c1c2c3d4', { headers: { 'CF-Connecting-IP': '203.0.113.62', 'X-Api-Key': 'sekrit' } });
  assert.equal(r.status, 200, 'API_KEY set + header => allowed');
  r = await api(envK.env, '/api/trial?mid=c1c2c3d4', { headers: { 'CF-Connecting-IP': '203.0.113.63', 'X-Api-Key': 'nope' } });
  assert.equal(r.status, 401, 'wrong header => 401');
  ok('AMH_API_KEY: public by default; optional deployment gate enforced');

  // panel boot ping: version/Origin telemetry, also key-gated
  r = await api(envK.env, '/api/ping', { method: 'POST', body: { v: '1.4.1', mid: 'c2c2c2c2' }, headers: { 'CF-Connecting-IP': '203.0.113.70', 'X-Api-Key': 'sekrit' } });
  assert.equal(r.status, 200, 'ping allowed with key');
  const pingJ = await r.json();
  assert.equal(pingJ.ok, true, 'ping returns ok');
  r = await api(envK.env, '/api/ping', { method: 'POST', body: { v: '1.4.1', mid: 'c3c3c3c3' }, headers: { 'CF-Connecting-IP': '203.0.113.70', 'X-Api-Key': 'sekrit' } });
  assert.equal(r.status, 429, 'ping per-IP throttle blocks telemetry spray');
  r = await api(envK.env, '/api/ping', { method: 'POST', body: { v: '1.4.1' }, headers: { 'CF-Connecting-IP': '203.0.113.71' } });
  assert.equal(r.status, 401, 'ping without key => 401');
  ok('/api/ping telemetry wired, gated, and rate-limited');

  // update-available notice: one cached GitHub lookup for every customer
  {
    const envU = fresh();
    GH.calls = 0; GH.status = 200; GH.body = { tag_name: 'v1.8.0' };
    let u = await api(envU.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.90' } });
    assert.equal(u.status, 200, 'latest ok');
    let uj = await u.json();
    assert.deepEqual(uj, { version: '1.8.0', url: 'https://amharic-caption-pro.vercel.app/install/' });
    for (let i = 0; i < 5; i++) {
      u = await api(envU.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.9' + i } });
      assert.equal(u.status, 200, 'many callers, same shared IP or not, never throttled');
    }
    assert.equal(GH.calls, 1, 'GitHub asked once; everyone else served from cache');
    // an hour passes and GitHub is down: the last good answer is still served
    await envU.kv.delete('latest:release');
    GH.status = 500;
    u = await api(envU.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.99' } });
    uj = await u.json();
    assert.equal(uj.version, '1.8.0', 'GitHub outage -> last known version');
    const callsDuringOutage = GH.calls;
    await api(envU.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.98' } });
    assert.equal(GH.calls, callsDuringOutage, 'outage backoff: no request per customer');
    // never seen a good answer + junk tag => 503, nothing invented
    const envV = fresh();
    GH.status = 200; GH.body = { tag_name: 'nightly-<script>' };
    u = await api(envV.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.97' } });
    assert.equal(u.status, 503, 'invalid tag is never served');
    GH.body = { tag_name: 'v1.8.0' };
  }
  ok('/api/latest: cached once for everyone, survives GitHub outages, only clean versions');

  // 1.80 one-tap update: each platform's update package, its SHA-256 from the
  // release, signed so the program can trust it
  {
    const envW = fresh();
    const D = 'https://github.com/kaleb21-19/amharic_caption/releases/download/v1.80.0/';
    const SHA = 'ab'.repeat(32);
    GH.status = 200;
    GH.body = { tag_name: 'v1.80.0', assets: [
      { name: 'amharic-captions-update-win-x64.zip', size: 14000000, browser_download_url: D + 'amharic-captions-update-win-x64.zip' },
      { name: 'amharic-captions-update-win-x64.zip.sha256', size: 100, browser_download_url: D + 'amharic-captions-update-win-x64.zip.sha256' },
      { name: 'amharic-captions-update-mac-arm64.zip', size: 15000000, browser_download_url: D + 'amharic-captions-update-mac-arm64.zip' },
      // mac-arm64 has no .sha256 → left out; mac-x64 points elsewhere → left out
      { name: 'amharic-captions-update-mac-x64.zip', size: 1, browser_download_url: 'https://evil.example/x.zip' },
      { name: 'amharic-captions-update-mac-x64.zip.sha256', size: 1, browser_download_url: 'https://evil.example/x.zip.sha256' },
    ] };
    GH.files = { [D + 'amharic-captions-update-win-x64.zip.sha256']: SHA + '  amharic-captions-update-win-x64.zip\n' };
    const uj = await (await api(envW.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.96' } })).json();
    assert.equal(uj.version, '1.80.0');
    assert.deepEqual(Object.keys(uj.update), ['win-x64'], 'only complete packages from our own release');
    const w = uj.update['win-x64'];
    assert.equal(w.url, D + 'amharic-captions-update-win-x64.zip');
    assert.equal(w.fast_url, 'https://amharic-captions-bot.amhcaps.workers.dev/dl/v1.80.0/amharic-captions-update-win-x64.zip', 'the fast address too');
    assert.equal(w.sha256, SHA);
    assert.equal(w.size, 14000000);
    assert.ok(cryptoVerify('sha256', Buffer.from('update|1.80.0|win-x64|' + SHA + '|14000000'),
      { key: createPublicKey(SIGNING_KEY), dsaEncoding: 'ieee-p1363' }, Buffer.from(w.sig, 'hex')), 'signed with the license key');
    assert.ok(!cryptoVerify('sha256', Buffer.from('update|1.80.0|win-x64|' + 'cd'.repeat(32) + '|14000000'),
      { key: createPublicKey(SIGNING_KEY), dsaEncoding: 'ieee-p1363' }, Buffer.from(w.sig, 'hex')), 'another file does not pass');
    GH.body = { tag_name: 'v1.8.0' };
    GH.files = {};
  }
  ok('/api/latest 1.80: each platform\'s update package with its SHA-256, signed; incomplete or foreign packages left out');

  // 2026-11-21: GitHub's API refuses the shared Cloudflare address (rate limit) -> the plain release page still gives
  // the newest version and its packages (the owner was stuck on 1.94.29 while 1.94.32 was out)
  {
    const envX = fresh();
    const D = 'https://github.com/kaleb21-19/amharic_caption/releases/download/v1.94.32/';
    const SHA = 'cd'.repeat(32);
    await envX.kv.put('latest:last', JSON.stringify({ version: '1.94.29', url: 'https://amharic-caption-pro.vercel.app/install/' }));
    GH.status = 403; GH.body = { message: 'API rate limit exceeded' };
    GH.page = 'https://github.com/kaleb21-19/amharic_caption/releases/tag/v1.94.32';
    GH.files = { [D + 'amharic-captions-update-win-x64.zip']: 'z'.repeat(120),
                 [D + 'amharic-captions-update-win-x64.zip.sha256']: SHA + '  amharic-captions-update-win-x64.zip\n' };
    const uj = await (await api(envX.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.95' } })).json();
    assert.equal(uj.version, '1.94.32', 'the newest version, not the stale 1.94.29');
    assert.deepEqual(Object.keys(uj.update || {}), ['win-x64'], 'the one-tap update package is found by its name');
    assert.equal(uj.update['win-x64'].size, 120);
    assert.equal(uj.update['win-x64'].sha256, SHA);
    assert.ok(cryptoVerify('sha256', Buffer.from('update|1.94.32|win-x64|' + SHA + '|120'),
      { key: createPublicKey(SIGNING_KEY), dsaEncoding: 'ieee-p1363' }, Buffer.from(uj.update['win-x64'].sig, 'hex')), 'signed as before');
    // the page gives nothing usable either: the last good answer, as before
    const envY = fresh();
    await envY.kv.put('latest:last', JSON.stringify({ version: '1.94.29', url: 'https://amharic-caption-pro.vercel.app/install/' }));
    GH.page = 'https://evil.example/releases/tag/v9.9.9';
    const uy = await (await api(envY.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.94' } })).json();
    assert.equal(uy.version, '1.94.29', 'a redirect elsewhere is never trusted');
    GH.status = 200; GH.body = { tag_name: 'v1.8.0' }; GH.page = ''; GH.files = {};
  }
  ok('/api/latest: GitHub API refused (rate limit) -> the plain release page still gives the newest version + packages');

  // 1.80.1 fast downloads: our release files and the model's files only, with Range
  {
    const envD = fresh();
    const REL = 'https://github.com/kaleb21-19/amharic_caption/releases/';
    GH.files = {
      [REL + 'latest/download/amharic-captions-win-x64-lite.zip']: 'ZIPDATA-0123456789',
      [REL + 'download/v1.80.1/amharic-captions-update-win-x64.zip']: 'UPDATE-PACKAGE',
      'https://huggingface.co/kal11/amharic-captions-model/resolve/main/model.bin': 'MODELBYTES',
    };
    GH.dl = [];
    const get = (p, h = {}) => worker.fetch(new Request('https://w.example' + p, { headers: Object.assign({ 'CF-Connecting-IP': '196.188.80.1' }, h) }), envD.env);
    let r = await get('/dl/amharic-captions-win-x64-lite.zip');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'ZIPDATA-0123456789');
    assert.equal(r.headers.get('Accept-Ranges'), 'bytes');
    assert.ok(/attachment; filename="amharic-captions-win-x64-lite.zip"/.test(r.headers.get('Content-Disposition')));
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://web.telegram.org', 'the Mini App download box can fetch it');
    r = await get('/dl/amharic-captions-win-x64-lite.zip', { Range: 'bytes=8-' });
    assert.equal(r.status, 206, 'a dropped download continues');
    assert.equal(await r.text(), '0123456789');
    assert.equal(r.headers.get('Content-Range'), 'bytes 8-17/18');
    assert.equal(GH.dl[GH.dl.length - 1].range, 'bytes=8-', 'the Range goes to the source');
    r = await get('/dl/v1.80.1/amharic-captions-update-win-x64.zip');
    assert.equal(await r.text(), 'UPDATE-PACKAGE', 'a given release');
    r = await get('/dl/model/model.bin');
    assert.equal(await r.text(), 'MODELBYTES', 'the model');
    const before = GH.dl.length;
    for (const bad of ['/dl/model/secret.txt', '/dl/../worker.js', '/dl/other-file.zip', '/dl/https%3A%2F%2Fevil.example%2Fx',
                       '/dl/v1.80.1/../../x', '/dl/model/../../etc']) {
      const st = (await get(bad)).status;
      assert.ok(st === 404 || st === 405, bad + ' -> ' + st);
    }
    assert.equal(GH.dl.length, before, 'nothing else is ever fetched — not an open proxy');
    r = await get('/dl/amharic-captions-mac-x64.zip');
    assert.equal(r.status, 404, 'a missing file stays a 404');
    GH.files = {};
  }
  ok('/dl 1.80.1: our release files and the model through Cloudflare, Range resumes, nothing else ever fetched');

  // 2026-12-23 Windows first: a release published before its Mac files - a Mac
  // is told (and downloads) the newest version that HAS its files; Windows gets the newest
  {
    const REL = 'https://github.com/kaleb21-19/amharic_caption/releases/';
    const SHA = 'cd'.repeat(32);
    const rel = (v, targets) => {
      const D = REL + 'download/v' + v + '/';
      const assets = [];
      for (const t of targets) {
        const n = 'amharic-captions-update-' + t + '.zip';
        assets.push({ name: n, size: 15000000, browser_download_url: D + n }, { name: n + '.sha256', size: 90, browser_download_url: D + n + '.sha256' });
        GH.files[D + n + '.sha256'] = SHA + '  ' + n + '\n';
      }
      return { tag_name: 'v' + v, assets };
    };
    const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0 Safari/537.36 CEP/11';
    const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0 Safari/537.36 CEP/11';
    const envM = fresh();
    const latest = async (ua, ip) => (await api(envM.env, '/api/latest', { headers: Object.assign({ 'CF-Connecting-IP': ip }, ua ? { 'User-Agent': ua } : {}) })).json();
    GH.files = {}; GH.status = 200;
    GH.body = rel('1.95.74', ['win-x64', 'mac-arm64', 'mac-x64']);
    let j = await latest(MAC_UA, '203.0.113.150');
    assert.equal(j.version, '1.95.74');
    assert.deepEqual(Object.keys(j.update).sort(), ['mac-arm64', 'mac-x64', 'win-x64'], 'a complete release: every computer the same');
    // the next release is published with its Windows files only
    await envM.kv.delete('latest:release');
    GH.body = rel('1.95.85', ['win-x64']);
    j = await latest(WIN_UA, '203.0.113.151');
    assert.equal(j.version, '1.95.85', 'Windows: the newest at once');
    assert.deepEqual(Object.keys(j.update), ['win-x64']);
    assert.ok(!('mac' in j), 'nothing internal is sent');
    j = await latest(MAC_UA, '203.0.113.152');
    assert.equal(j.version, '1.95.74', 'a Mac: the newest version it can install');
    assert.deepEqual(Object.keys(j.update).sort(), ['mac-arm64', 'mac-x64']);
    assert.equal(j.update['mac-arm64'].url, REL + 'download/v1.95.74/amharic-captions-update-mac-arm64.zip');
    assert.ok(/^[0-9a-f]{128}$/.test(j.update['mac-arm64'].sig), 'still signed for its own version');
    j = await latest('', '203.0.113.153');
    assert.equal(j.version, '1.95.85', 'no User-Agent (the bot, the website): the newest');
    // the website's Mac download button: the Mac version's file, not a 404
    GH.files[REL + 'download/v1.95.74/amharic-captions-mac-arm64-lite.zip'] = 'MAC-1.95.74';
    GH.files[REL + 'latest/download/amharic-captions-win-x64-lite.zip'] = 'WIN-1.95.85';
    const get = (p) => worker.fetch(new Request('https://w.example' + p, { headers: { 'CF-Connecting-IP': '196.188.80.2' } }), envM.env);
    let r = await get('/dl/amharic-captions-mac-arm64-lite.zip');
    assert.equal(r.status, 200, 'the Mac download still works');
    assert.equal(await r.text(), 'MAC-1.95.74');
    r = await get('/dl/amharic-captions-win-x64-lite.zip');
    assert.equal(await r.text(), 'WIN-1.95.85', 'Windows downloads the newest');
    // the Mac files are added to the same release later: every computer the newest again
    await envM.kv.delete('latest:release');
    GH.body = rel('1.95.85', ['win-x64', 'mac-arm64', 'mac-x64']);
    j = await latest(MAC_UA, '203.0.113.154');
    assert.equal(j.version, '1.95.85', 'Mac files there: the Mac gets the newest');
    GH.files[REL + 'latest/download/amharic-captions-mac-arm64-lite.zip'] = 'MAC-1.95.85';
    r = await get('/dl/amharic-captions-mac-arm64-lite.zip');
    assert.equal(await r.text(), 'MAC-1.95.85');
    // a bot that never saw a complete release since this change: the last good answer has the Mac files
    const envS = fresh();
    GH.body = rel('1.95.74', ['win-x64', 'mac-arm64', 'mac-x64']);
    await api(envS.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.155' } });
    await envS.kv.delete('latest:mac');
    await envS.kv.delete('latest:release');
    GH.body = rel('1.95.85', ['win-x64']);
    j = await (await api(envS.env, '/api/latest', { headers: { 'CF-Connecting-IP': '203.0.113.156', 'User-Agent': MAC_UA } })).json();
    assert.equal(j.version, '1.95.74', 'the Mac version comes from the last good answer');
    // 1.95.86: 1.95.86 ships (Windows first) before 1.95.85's Mac files arrive;
    // then they do - a Mac is moved to 1.95.85 without waiting for 1.95.86's
    await envM.kv.delete('latest:release');
    await envM.kv.put('latest:mac', JSON.stringify({ version: '1.95.74', update: { 'mac-arm64': { url: 'x' }, 'mac-x64': { url: 'y' } } }));
    GH.body = rel('1.95.86', ['win-x64']);
    GH.list = [GH.body, rel('1.95.85', ['win-x64']), { draft: true, ...rel('1.95.90', ['win-x64', 'mac-arm64', 'mac-x64']) }];
    j = await latest(MAC_UA, '203.0.113.157');
    assert.equal(j.version, '1.95.74', 'no newer release has its Mac files yet (a draft never counts)');
    await envM.kv.delete('latest:release');
    GH.list = [GH.body, rel('1.95.85', ['win-x64', 'mac-arm64', 'mac-x64']), rel('1.95.74', ['win-x64', 'mac-arm64', 'mac-x64'])];
    j = await latest(MAC_UA, '203.0.113.158');
    assert.equal(j.version, '1.95.85', 'the Mac files added to an older release are found');
    assert.equal(j.update['mac-x64'].url, REL + 'download/v1.95.85/amharic-captions-update-mac-x64.zip');
    j = await latest(WIN_UA, '203.0.113.159');
    assert.equal(j.version, '1.95.86');
    GH.files = {}; GH.body = { tag_name: 'v1.8.0' }; GH.list = [];
  }
  ok('Windows first: a release without its Mac files - Macs get the newest version that has them (updates and downloads), Windows the newest');

  // CORS lock: whitelisted origins echoed, anything else gets no allow header
  const envL = fresh({ AMH_ALLOWED_ORIGIN: 'file://,null' });
  let rl = await api(envL.env, '/api/ping', { method: 'POST', body: { v: '1.4.1' }, headers: { 'CF-Connecting-IP': '203.0.113.72', 'X-Api-Key': 'sekrit', Origin: 'file://' } });
  assert.equal(rl.headers.get('access-control-allow-origin'), 'file://', 'file:// panel origin echoed');
  rl = await api(envL.env, '/api/ping', { method: 'POST', body: { v: '1.4.1' }, headers: { 'CF-Connecting-IP': '203.0.113.73', 'X-Api-Key': 'sekrit', Origin: 'null' } });
  assert.equal(rl.headers.get('access-control-allow-origin'), 'null', 'CEP null origin echoed');
  rl = await api(envL.env, '/api/ping', { method: 'POST', body: { v: '1.4.1' }, headers: { 'CF-Connecting-IP': '203.0.113.74', 'X-Api-Key': 'sekrit', Origin: 'https://evil.example' } });
  assert.equal(rl.headers.get('access-control-allow-origin'), null, 'unknown origin blocked');
  ok('AMH_ALLOWED_ORIGIN whitelist enforced');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 10 — admin dashboard + prune keep 30 days');

{
  const { env } = fresh();
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, created_at) VALUES ('1','@a','aaaaaaaa','','','1','approved',datetime('now','-40 days'))").run();
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, created_at) VALUES ('2','@b','bbbbbbbb','','','2','pending',datetime('now','-2 days'))").run();
  let r = await cb(env, { id: Number(ADMIN_ID) }, 'admin:panel');
  assert.equal(r.status, 200);
  assert.equal(rows(env, "SELECT * FROM orders WHERE machine_id='aaaaaaaa'").length, 0, '>30d pruned');
  assert.equal(rows(env, "SELECT * FROM orders WHERE machine_id='bbbbbbbb'").length, 1, 'recent kept');
  ok('pruneOld removes >30d, keeps recent, admin panel runs');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 11 — amount_etb, queue pagination, multi-admin');

{
  const { env } = fresh({ AMH_PRICE_ETB: '3000' });

  // order stamping uses the numeric price (AMH_PRICE_ETB)
  env.DB.prepare("INSERT INTO fsm (uid, step, mid, photo_key, hint, updated_at) VALUES (?, 'confirm', 'a1b2c3d4', 'FB', 0, datetime('now'))").bind(BUYER).run();
  let r = await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  assert.equal(r.status, 200);
  const stamped = row(env, 'SELECT amount_etb FROM orders WHERE machine_id=?', 'a1b2c3d4');
  assert.equal(stamped.amount_etb, 3000, 'order stamped with numeric AMH_PRICE_ETB');
  ok('completeProof stamps amount_etb from AMH_PRICE_ETB');

  // 12 pending → first page 10, '▶ More' → next page 2
  for (let i = 1; i <= 12; i++) {
    const mid = 'cc0000' + (i < 10 ? '0' + i : i);
    env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status) VALUES (?,?,?, '', '',?, 'pending')").bind(String(10 + i), '@u' + i, mid, String(10 + i)).run();
  }
  OUTBOUND.length = 0; MSG = 0;
  r = await cb(env, { id: Number(ADMIN_ID) }, 'admin:queue');
  assert.equal(r.status, 200);
  const cards1 = OUTBOUND.filter((o) => o.method === 'sendMessage' && (o.body.text || '').includes('#'));
  assert.equal(cards1.length, 10, 'first page shows 10 cards');
  const sum1 = OUTBOUND.find((o) => o.method === 'sendMessage' && String(o.body.chat_id) === ADMIN_ID && JSON.stringify(o.body).includes('▶ More'));
  assert.ok(sum1 && (sum1.body.text || '').includes('1–10'), 'summary indicates first 10 of 12');
  r = await cb(env, { id: Number(ADMIN_ID) }, 'admin:queuep:10');
  const cards2 = OUTBOUND.filter((o) => o.method === 'sendMessage' && (o.body.text || '').includes('#')).length - cards1.length;
  assert.equal(cards2, 2, 'load-more reveals the last 2');
  ok('admin queue paginates 10 + Load more');

  // multi-admin: second admin can approve; a buyer tapping admin:queue is rejected
  const envM = fresh({ AMH_ADMIN_ID: ADMIN_ID + ',999888777' });
  envM.env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status) VALUES ('1','@x','deadbeef','', '', '1','pending')").run();
  const oid = row(envM.env, 'SELECT id FROM orders WHERE machine_id=?', 'deadbeef').id;
  r = await cb(envM.env, { id: 999888777 }, 'admin:queue');
  assert.equal(r.status, 200, 'second admin allowed');
  r = await cb(envM.env, { id: 999888777 }, `approve:${oid}`);
  assert.equal(r.status, 200);
  assert.equal(row(envM.env, 'SELECT status FROM orders WHERE id=?', oid).status, 'approved', 'second admin approved');
  r = await cb(envM.env, { id: Number(BUYER) }, 'admin:queue');
  assert.equal(r.status, 200, 'buyer tap does not crash');
  const blockedMsg = OUTBOUND.filter((o) => o.method === 'answerCallbackQuery').at(-1);
  assert.ok((blockedMsg.body.text || '').includes('Admin only'), 'buyer blocked with "Admin only"');
  ok('multi-admin: comma-separated AMH_ADMIN_ID honored; buyers blocked');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 12 — broadcast, /setexpiry, reply-keyboard hint');

{
  const { env, kv } = fresh();

  // seed buyers so broadcast has recipients
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES ('aaaaaaaa','@a','00000000',?, 'sold', ?)").bind(keyFor('aaaaaaaa'), BUYER).run();
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status) VALUES ('900000002','@b','bbbbbbbb','', '', '900000002','pending')").run();
  const oid = row(env, 'SELECT id FROM orders WHERE machine_id=?', 'bbbbbbbb').id;

  // /setexpiry before approve → key embeds the date
  let r = await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: `/setexpiry ${oid} 20270101` }));
  assert.equal(r.status, 200);
  assert.equal(row(env, 'SELECT expiry FROM orders WHERE id=?', oid).expiry, '20270101', 'order expiry updated');
  r = await cb(env, { id: Number(ADMIN_ID) }, `approve:${oid}`);
  assert.equal(r.status, 200);
  const cust = row(env, 'SELECT * FROM customers WHERE machine_id=?', 'bbbbbbbb');
  assert.equal(cust.expiry, '20270101');
  const dm2 = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === '900000002').find((x) => (x.body.text || '').includes('Valid until: <b>2026-12-31</b>'));
  assert.ok(dm2, 'key DM shows custom expiry');
  ok('/setexpiry embeds a custom expiry in the key');

  OUTBOUND.length = 0; MSG = 0;

  // broadcast: admin taps, sends the text → PREVIEW only, nothing reaches buyers
  const btn = (m, prefix) => {
    for (const row of m.body.reply_markup.inline_keyboard) {
      for (const b of row) if (b.callback_data.startsWith(prefix)) return b.callback_data;
    }
    return null;
  };
  const toBuyers = (needle) => OUTBOUND.filter((x) => x.method === 'sendMessage'
    && [BUYER, '900000002'].includes(String(x.body.chat_id)) && (x.body.text || '').includes(needle));
  r = await cb(env, { id: Number(ADMIN_ID) }, 'admin:broadcast');
  assert.equal(r.status, 200);
  r = await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: 'Hello buyers! New promo coming.' }));
  assert.equal(r.status, 200);
  assert.equal(toBuyers('Hello buyers!').length, 0, 'typing the message sends nothing to buyers');
  const ask = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(ADMIN_ID)).at(-1);
  assert.ok(ask.body.text.includes('<b>2</b> buyer(s)'), 'admin sees who would get it: ' + ask.body.text);
  const sendData = btn(ask, 'admin:bcast-send:');
  assert.ok(sendData, 'Send button present');

  // confirm → buyers receive it once; a double tap sends nothing more
  r = await cb(env, { id: Number(ADMIN_ID) }, sendData);
  assert.equal(r.status, 200);
  await cb(env, { id: Number(ADMIN_ID) }, sendData);
  const got = toBuyers('Hello buyers!');
  assert.equal(got.filter((x) => String(x.body.chat_id) === BUYER).length, 1, 'broadcast reaches buyer DM exactly once');
  assert.equal(got.filter((x) => String(x.body.chat_id) === '900000002').length, 1, 'broadcast reaches order-only buyer');
  const confirm = OUTBOUND.find((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(ADMIN_ID) && (x.body.text || '').includes('Broadcast delivered'));
  assert.ok(confirm, 'admin sees broadcast confirmation');
  assert.equal(await kv.get('bcast:await:' + ADMIN_ID), null, 'broadcast draft cleared');
  ok('broadcast: preview first, Send delivers once to every buyer, admins skipped');

  // /start really cancels: a later "ok" is NOT treated as a broadcast
  OUTBOUND.length = 0;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:broadcast');
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/start' }));
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: 'ok' }));
  assert.equal(toBuyers('ok').length, 0, 'nothing sent to buyers');
  assert.ok(!OUTBOUND.some((x) => JSON.stringify(x.body.reply_markup || {}).includes('bcast-send')),
    'no preview offered after /start cancelled the compose');
  // Cancel on a preview sends nothing
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:broadcast');
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: 'Second draft' }));
  const ask2 = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(ADMIN_ID)).at(-1);
  await cb(env, { id: Number(ADMIN_ID) }, btn(ask2, 'admin:bcast-cancel:'));
  await cb(env, { id: Number(ADMIN_ID) }, btn(ask2, 'admin:bcast-send:'));
  assert.equal(toBuyers('Second draft').length, 0, 'a cancelled draft can never be sent');
  ok('broadcast: /start cancels composing; Cancel kills the draft for good');

  // Large list: first batch in the tap, the rest by the every-minute cron,
  // one report at the end, nobody messaged twice.
  {
    const big = fresh();
    for (let i = 0; i < 95; i++) {
      big.env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, '@x', '00000000', 'k', 'sold', ?)")
        .bind('c' + String(i).padStart(7, '0'), String(800000000 + i)).run();
    }
    await cb(big.env, { id: Number(ADMIN_ID) }, 'admin:broadcast');
    await post(big.env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: 'Big news' }));
    const a3 = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(ADMIN_ID)).at(-1);
    OUTBOUND.length = 0;
    await cb(big.env, { id: Number(ADMIN_ID) }, btn(a3, 'admin:bcast-send:'));
    const firstBatch = OUTBOUND.filter((x) => (x.body.text || '') === 'Big news').length;
    assert.ok(firstBatch > 0 && firstBatch <= 20, 'the tap sends only a first batch: ' + firstBatch);
    const tapCalls = OUTBOUND.length;
    assert.ok(tapCalls <= 45, 'the tap stays under the free-plan subrequest limit: ' + tapCalls);
    for (let i = 0; i < 5; i++) await worker.scheduled({ cron: '* * * * *' }, big.env);
    const all = OUTBOUND.filter((x) => (x.body.text || '') === 'Big news');
    assert.equal(all.length, 95, 'every customer got it: ' + all.length);
    assert.equal(new Set(all.map((x) => String(x.body.chat_id))).size, 95, 'nobody got it twice');
    const reports = OUTBOUND.filter((x) => (x.body.text || '').includes('Broadcast delivered to <b>95</b> of <b>95</b>'));
    assert.equal(reports.length, 1, 'exactly one final report');
    await worker.scheduled({ cron: '0 */6 * * *' }, big.env); // housekeeping still runs on the 6h cron
  }
  ok('broadcast: 95 buyers go out in batches (tap + cron), once each, one report');

  // Buyers only vs everyone: a lead who never bought is skipped by "Buyers only".
  {
    const aud = fresh();
    aud.env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES ('d0d0d0d0', '@buyer', '00000000', 'k', 'sold', '700000001')").run();
    aud.env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid, revoked) VALUES ('e0e0e0e0', '@refunded', '00000000', 'k', 'sold', '700000003', 1)").run();
    aud.env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status) VALUES ('700000002', '@lead', 'f0f0f0f0', '', '', '700000002', 'rejected')").run();
    await cb(aud.env, { id: Number(ADMIN_ID) }, 'admin:broadcast');
    await post(aud.env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: 'Update news' }));
    const a4 = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(ADMIN_ID)).at(-1);
    assert.ok(a4.body.text.includes('<b>1</b> buyer(s)') && a4.body.text.includes('<b>2</b> other(s)'),
      'preview splits buyers from others: ' + a4.body.text);
    OUTBOUND.length = 0;
    await cb(aud.env, { id: Number(ADMIN_ID) }, btn(a4, 'admin:bcast-send:') && a4.body.reply_markup.inline_keyboard
      .flat().find((b) => b.callback_data.endsWith(':buyers')).callback_data);
    const got4 = OUTBOUND.filter((x) => (x.body.text || '') === 'Update news').map((x) => String(x.body.chat_id));
    assert.deepEqual(got4, ['700000001'], 'only the active buyer got it (not the lead, not the revoked key): ' + got4);
  }
  ok('broadcast: "Buyers only" skips leads and revoked keys');

  // 🆕 the ready update message reaches everyone who ever used the bot, once, with a Download button that leaves the news in place
  {
    const nw = fresh();
    const A = { id: Number(ADMIN_ID) };
    nw.env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES ('d1d0d0d0', '@buyer', '00000000', 'k', 'sold', '700000011')").run();
    for (const u of ['700000011', '700000012', '700000013', 'pc:abc', String(ADMIN_ID)]) nw.env.DB.prepare("INSERT INTO funnel (uid, event) VALUES (?, 'tg_download')").bind(u).run();
    await cb(nw.env, A, 'admin:broadcast');
    OUTBOUND.length = 0;
    await cb(nw.env, A, 'admin:bcast-news');
    const a5 = OUTBOUND.filter((x) => x.method === 'sendMessage').at(-1);
    assert.ok(OUTBOUND.every((x) => !x.body.chat_id || String(x.body.chat_id) === String(ADMIN_ID)), 'a preview only');
    const go = a5.body.reply_markup.inline_keyboard.flat().find((b) => b.callback_data.endsWith(':users'));
    assert.ok(go && /\(3\)/.test(go.text), 'three people: ' + JSON.stringify(a5.body.reply_markup));
    OUTBOUND.length = 0;
    await cb(nw.env, A, go.callback_data); await cb(nw.env, A, go.callback_data);
    await worker.scheduled({ cron: '* * * * *' }, nw.env);
    const nws = OUTBOUND.filter((x) => x.method === 'sendMessage' && /ደርሷል/.test(x.body.text || ''));
    assert.deepEqual(nws.map((x) => String(x.body.chat_id)).sort(), ['700000011', '700000012', '700000013'], 'each person once, no admin, no computer');
    assert.ok(nws.every((x) => /"dl:new"/.test(JSON.stringify(x.body.reply_markup))), 'with the Download button');
    OUTBOUND.length = 0;
    await cb(nw.env, { id: 700000012 }, 'dl:new');
    assert.ok(OUTBOUND.some((x) => x.method === 'sendMessage') && !OUTBOUND.some((x) => x.method === 'editMessageText'), 'the download comes as a new message');
    // nobody typed it: a later word is not a broadcast
    OUTBOUND.length = 0;
    await post(nw.env, msg(Number(ADMIN_ID), A, { text: 'ok' }));
    assert.ok(!JSON.stringify(OUTBOUND).includes('bcast-send'), 'composing ended');
  }
  ok('broadcast: the ready update message reaches everyone who used the bot, once, with Download');

  // /start for the admin opens the full dashboard (Broadcast, Export, /find tip).
  OUTBOUND.length = 0;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/start' }));
  const home = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(ADMIN_ID)).at(-1);
  const homeKb = JSON.stringify(home.body.reply_markup);
  assert.ok(home.body.text.includes('Dashboard') && home.body.text.includes('Needs you') && home.body.text.includes('Last 30 days'), 'admin /start = dashboard');
  for (const sec of ['orders', 'people', 'reports', 'market', 'settings']) assert.ok(homeKb.includes('admin:sec:' + sec), 'section ' + sec);
  assert.ok(homeKb.includes('admin:findask'), 'Find customer on the home screen');
  // Every old screen is still one tap below a section.
  const below = [];
  for (const sec of ['orders', 'people', 'reports', 'market', 'settings']) {
    OUTBOUND.length = 0;
    await cb(env, { id: Number(ADMIN_ID) }, 'admin:sec:' + sec);
    below.push(JSON.stringify(OUTBOUND.map((x) => x.body.reply_markup)));
  }
  for (const d of ['admin:queue', 'admin:history', 'admin:trials', 'admin:group', 'admin:export', 'admin:sales', 'admin:usage:7',
    'admin:audit', 'admin:broadcast', 'admin:partners', 'admin:ref', 'admin:help']) {
    assert.ok(below.some((k) => k.includes('"' + d + '"')), 'reachable: ' + d);
  }
  // 2026-12-14: the group is about Amharic captions only - with no jobs topic
  // set, Settings shows no Jobs feed button
  assert.ok(!below.some((k) => k.includes('"admin:jobs-toggle"')), 'no Jobs feed button without a jobs topic');
  assert.ok(below.every((k) => k.includes('admin:panel')), 'every section has ◀ Admin home');
  ok('admin /start opens a short dashboard; every screen is one tap below a section');

  // The Machine ID prompt must use an INLINE keyboard, never a reply keyboard.
  // A reply keyboard pins itself to the bottom of the chat until something
  // explicitly removes it, and Back/Cancel did not — so the prompt stayed on
  // screen after the buyer had left the flow. Reported from real use.
  const envH = fresh();
  envH.env.DB.prepare("INSERT INTO fsm (uid, step, mid, hint, updated_at) VALUES (?, 'mid', NULL, 1, datetime('now'))").bind(BUYER).run();
  OUTBOUND.length = 0; MSG = 0;
  r = await post(envH.env, msg(Number(BUYER), {}, { text: 'notamachineid' }));
  assert.equal(r.status, 200);
  const hintMsg = OUTBOUND.filter((o) => o.method === 'sendMessage').at(-1);
  const rm = hintMsg.body.reply_markup || {};
  assert.ok(!rm.keyboard, 'no reply keyboard — it cannot be dismissed by Back');
  assert.ok(rm.inline_keyboard, 'help is offered as an inline keyboard instead');
  assert.ok(JSON.stringify(rm.inline_keyboard).includes('proof:cancel'),
    'the prompt offers a way back out of the flow');

  // Back shows the menu ONCE: no extra "Back to the menu" message on top.
  OUTBOUND.length = 0;
  await cb(envH.env, { id: Number(BUYER) }, 'proof:cancel', { chatId: Number(BUYER) });
  const shown = OUTBOUND.filter((o) => (o.method === 'sendMessage' || o.method === 'editMessageText'));
  assert.equal(shown.length, 1, 'Back produces exactly one visible message: ' + shown.length);
  assert.ok(JSON.stringify(shown[0].body.reply_markup || {}).includes('workers.dev/app'), 'and it is the menu');

  // The waiting prompt asks for the SCREENSHOT only — never for a Machine ID —
  // and offers the bank accounts again.
  const hintJson = JSON.stringify(hintMsg.body.reply_markup);
  assert.ok(!hintJson.includes('help:mid') && hintJson.includes('menu:pay'), 'no Machine ID help; bank accounts offered');
  assert.ok(hintMsg.body.text.includes('screenshot') && !hintMsg.body.text.includes('Machine ID'), 'asks for the screenshot, not a Machine ID');
  // An old "Where is my Machine ID?" button still answers in the chat.
  OUTBOUND.length = 0;
  await cb(envH.env, { id: Number(BUYER) }, 'help:mid', { chatId: Number(BUYER) });
  const help = OUTBOUND.filter((o) => o.method === 'sendMessage').at(-1);
  assert.ok(help && help.body.text.includes('«ፈቃድ ይግዙ»') && help.body.text.includes('👇 ይቅዱ'),
    "help names the panel's real Buy button and copy label");
  assert.ok(!/License tab|License<\/b>/.test(help.body.text), 'no reference to a non-existent License tab');
  ok('Machine ID prompt is inline-only; Back shows one menu; Machine ID help matches the panel');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 13 — key sharing (computers, not IPs) + fresh-mid flood');

{
  const alerts = () => OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === ADMIN_ID &&
    (x.body.text || '').includes('License on more than one computer'));
  const validate = async (env, body, ip) => (await api(env, '/api/validate', { method: 'POST', body, headers: { 'CF-Connecting-IP': ip } })).json();

  // ONE computer whose address changes all the time (Ethio Telecom) — even
  // with blocking ON it always works and never raises an alert.
  const { env } = fresh({ AMH_BLOCK_SHARED: '1' });
  const mid = 'aabbccdd';
  const key = keyFor(mid);
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'sold', '00000000', ?, 'sold', '1')").bind(mid, key).run();
  const before = alerts().length;
  for (let i = 0; i < 12; i++) {
    const j = await validate(env, { mid, key, hf: 'e3c6442f' }, '196.188.227.' + (10 + i));
    assert.equal(j.valid, true, 'one computer, new address #' + (i + 1) + ' -> still valid');
  }
  assert.equal(alerts().length, before, 'no alert for one computer on 12 addresses');
  assert.equal(rows(env, 'SELECT * FROM key_activations WHERE key=?', canonicalKey(key)).length, 12, 'IPs still kept for support');
  // old panels send no fingerprint: never refused, never alerted
  for (let i = 0; i < 5; i++) {
    const j = await validate(env, { mid, key }, '10.0.0.' + i);
    assert.equal(j.valid, true, 'no fingerprint -> valid');
  }
  assert.equal(alerts().length, before, 'and no alert');
  // a malformed fingerprint is ignored (never stored)
  await validate(env, { mid, key, hf: 'not-hex!' }, '10.0.1.1');
  assert.equal(rows(env, 'SELECT * FROM key_hosts WHERE key=?', canonicalKey(key)).length, 1, 'only real fingerprints are stored');
  ok('key sharing: one computer on 12 changing addresses (and old panels) always valid, no alert');

  // a 2nd computer (e.g. Windows reinstalled under a new user name): the owner
  // is told once, nothing is blocked
  let j = await validate(env, { mid, key, hf: '11111111' }, '196.188.1.1');
  assert.equal(j.valid, true, '2nd computer still valid');
  assert.equal(alerts().length, before + 1, 'one alert at the 2nd computer');
  assert.ok(alerts().at(-1).body.text.includes('/find ' + mid), 'alert names the machine and how to check');
  j = await validate(env, { mid, key, hf: '11111111' }, '196.188.1.2');
  assert.equal(alerts().length, before + 1, 'alert throttled to once a day');
  ok('key sharing: a 2nd computer -> one alert to the owner, still valid');

  // a 3rd computer with blocking ON is refused — the first two keep working
  j = await validate(env, { mid, key, hf: '22222222' }, '196.188.2.1');
  assert.equal(j.valid, false);
  assert.equal(j.reason, 'shared', '3rd computer refused as shared');
  j = await validate(env, { mid, key, hf: 'e3c6442f' }, '196.188.99.1');
  assert.equal(j.valid, true, "the buyer's own computer keeps working");
  j = await validate(env, { mid, key, hf: '11111111' }, '196.188.99.2');
  assert.equal(j.valid, true, 'the 2nd computer keeps working too');
  ok('AMH_BLOCK_SHARED: a 3rd computer is refused, the first ones keep working');

  // blocking OFF (default): a 3rd computer only alerts
  const envN = fresh();
  envN.env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'n', '00000000', ?, 'sold', '3')").bind(mid, key).run();
  for (const hf of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']) {
    j = await validate(envN.env, { mid, key, hf }, '41.0.0.1');
    assert.equal(j.valid, true, 'blocking off -> valid on ' + hf);
  }
  ok('blocking off (default): 3 computers -> still valid, owner alerted');
}

{
  // fresh-mid flood: same IP, 3 brand-new mids, limit 2 → 3rd returns trial_abuse
  const { env } = fresh({ AMH_FRESH_MID_DAY: '2' });
  const r1 = await api(env, '/api/trial/use', { method: 'POST', body: { mid: '11aaaaaa' }, headers: { 'CF-Connecting-IP': '203.0.113.77' } });
  assert.equal(r1.status, 200);
  await new Promise((r) => setTimeout(r, 3100));
  const r2 = await api(env, '/api/trial/use', { method: 'POST', body: { mid: '11bbbbbb' }, headers: { 'CF-Connecting-IP': '203.0.113.77' } });
  assert.equal(r2.status, 200);
  await new Promise((r) => setTimeout(r, 3100));
  const r3 = await api(env, '/api/trial/use', { method: 'POST', body: { mid: '11cccccc' }, headers: { 'CF-Connecting-IP': '203.0.113.77' } });
  assert.equal(r3.status, 200, 'flood -> 200, not 429 (no local-increment exploit)');
  const j3 = await r3.json();
  assert.equal(j3.remaining, 0, 'flood saturates to remaining:0');
  assert.equal(j3.used, 2, 'flood saturates to cap');
  const rowSeen = rows(env, "SELECT used FROM trials WHERE machine_id='11cccccc'");
  assert.equal(rowSeen.length, 0, 'flooded mid was not counted');
  ok('fresh-mid flood capped per IP per day (200 + remaining:0)');
}

console.log('\n:: scenario 14 — license revocation kill-switch');

{
const { env, kv } = fresh();
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '9f9e9f9e' }));
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'P1' }] }));
  await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  const o = row(env, 'SELECT * FROM orders');
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${o.id}`);
  const c = row(env, 'SELECT * FROM customers WHERE machine_id=?', '9f9e9f9e');
  assert.ok(c.key, 'sale exists with a key');

  let j = await (await api(env, '/api/validate', { method: 'POST', body: { mid: '9f9e9f9e', key: c.key }, headers: { 'CF-Connecting-IP': '198.51.100.21' } })).json();
  assert.equal(j.valid, true, 'valid before revoke');

  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: `/revoke ${o.id}` }));
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', o.id).status, 'revoked');
  assert.equal(row(env, 'SELECT revoked FROM customers WHERE machine_id=?', '9f9e9f9e').revoked, 1);

  await kv.delete('rl:val:9f9e9f9e'); env.DB.prepare('DELETE FROM rl_counters WHERE k = ?').bind('rl:val:9f9e9f9e').run();
  j = await (await api(env, '/api/validate', { method: 'POST', body: { mid: '9f9e9f9e', key: c.key }, headers: { 'CF-Connecting-IP': '198.51.100.22' } })).json();
  assert.equal(j.valid, false, 'kill-switch kills validation');
  assert.equal(j.reason, 'revoked', 'revoke reason surfaced to panel');
  const victimDm = OUTBOUND.filter((x) => x.method === 'sendMessage' && (x.body.text || '').includes('revoked'))[0];
  assert.ok(victimDm, 'buyer notified of revocation');

  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: `/unrevoke ${o.id}` }));
  assert.equal(row(env, 'SELECT revoked FROM customers WHERE machine_id=?', '9f9e9f9e').revoked, 0);
  await kv.delete('rl:val:9f9e9f9e'); env.DB.prepare('DELETE FROM rl_counters WHERE k = ?').bind('rl:val:9f9e9f9e').run();
  j = await (await api(env, '/api/validate', { method: 'POST', body: { mid: '9f9e9f9e', key: c.key }, headers: { 'CF-Connecting-IP': '198.51.100.23' } })).json();
  assert.equal(j.valid, true, 'unrevoke restores validation');
  ok('/revoke + /unrevoke kill/restore a license end-to-end');
}

// A customer can be revoked even after the order history has been pruned.
{
  const { env, kv } = fresh();
  const mid = 'abcdef0123456789';
  const key = keyFor(mid);
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'old', '00000000', ?, 'sold', '7')")
    .bind(mid, key).run();
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb) VALUES ('7', '@old', ?, '', '', '7', 'approved', 2500)")
    .bind(mid).run();
  let j = await (await api(env, '/api/validate', { method: 'POST', body: { mid, key }, headers: { 'CF-Connecting-IP': '198.51.100.40' } })).json();
  assert.equal(j.valid, true);
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: `/revoke-mid ${mid}` }));
  assert.equal(row(env, 'SELECT status FROM orders WHERE machine_id=?', mid).status, 'revoked',
    'MID revoke synchronizes order status');
  j = await (await api(env, '/api/validate', { method: 'POST', body: { mid, key }, headers: { 'CF-Connecting-IP': '198.51.100.40' } })).json();
  assert.equal(j.valid, false, 'MID revoke survives order pruning/cache hit');
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: `/unrevoke-mid ${mid}` }));
  assert.equal(row(env, 'SELECT status FROM orders WHERE machine_id=?', mid).status, 'approved',
    'MID restore synchronizes order status');
  await kv.delete('rl:val:' + mid); env.DB.prepare('DELETE FROM rl_counters WHERE k = ?').bind('rl:val:' + mid).run();
  j = await (await api(env, '/api/validate', { method: 'POST', body: { mid, key }, headers: { 'CF-Connecting-IP': '198.51.100.41' } })).json();
  assert.equal(j.valid, true, 'MID restore works without an order row');
  ok('MID-based revoke/restore works after order pruning');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 16 — permanent sales ledger survives the 30-day order prune');

{
  const { env } = fresh();
  const mid = 'feedf00d12345678';
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb) VALUES (?, 'buyer', ?, '', '', ?, 'pending', 2500)")
    .bind(BUYER, mid, BUYER).run();
  const oid = row(env, 'SELECT id FROM orders WHERE machine_id=?', mid).id;
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${oid}`);
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${oid}`); // retried tap
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM sales').n, 1, 'one sale per order, however many taps');
  const sale = row(env, 'SELECT * FROM sales WHERE order_id=?', oid);
  assert.equal(sale.amount_etb, 2500);
  assert.equal(sale.status, 'sold');

  // 40 days later the order row is pruned for privacy — the sale is not.
  env.DB.prepare("UPDATE orders SET created_at=datetime('now','-40 days') WHERE id=?").bind(oid).run();
  env.DB.prepare("UPDATE sales SET sold_at=datetime('now','-40 days') WHERE order_id=?").bind(oid).run();
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM orders').n, 0, 'order pruned after 30 days');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM sales').n, 1, 'sale kept');

  OUTBOUND.length = 0;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:sales');
  let salesMsg = OUTBOUND.filter((x) => (x.body.text || '').includes('Sales &amp; Funnel')).at(-1);
  assert.ok(salesMsg.body.text.includes('All time:</b> 1 sale(s) = <b>ETB 2,500'), 'all-time revenue includes old sales: ' + salesMsg.body.text);

  // A revoked (refunded / fraud) sale stops counting as revenue.
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: `/revoke-mid ${mid}` }));
  OUTBOUND.length = 0;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:sales');
  salesMsg = OUTBOUND.filter((x) => (x.body.text || '').includes('Sales &amp; Funnel')).at(-1);
  assert.ok(salesMsg.body.text.includes('All time:</b> 0 sale(s)') && salesMsg.body.text.includes('Revoked / refunded: 1'),
    'revoked sale excluded and counted separately');

  OUTBOUND.length = 0;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:sales-export');
  const list = OUTBOUND.find((x) => (x.body.text || '').includes('Sales (1)'));
  assert.ok(list && list.body.text.includes(mid) && list.body.text.includes('revoked'), 'sales list has every sale');

  // Buyers cannot reach any of it.
  OUTBOUND.length = 0;
  await cb(env, { id: Number(BUYER) }, 'admin:sales-export', { chatId: Number(BUYER) });
  assert.ok(!OUTBOUND.some((x) => (x.body.text || '').includes('Sales (')), 'sales list is admin-only');
  ok('sales ledger: one row per order, survives pruning, revoke excluded, admin-only list');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 17 — referral programme (owner-controlled, OFF by default)');

{
  const { env } = fresh();
  const REFERRER = '810000001';
  const FRIEND = '810000002';
  const FRIEND2 = '810000003';
  const say = (uid, text) => post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid }, { text }));
  const tap = (uid, data) => cb(env, { id: Number(uid) }, data, { chatId: Number(uid) });
  const toUid = (uid) => OUTBOUND.filter((x) => ['sendMessage', 'editMessageText'].includes(x.method)
    && String(x.body.chat_id) === String(uid));
  const lastTo = (uid) => toUid(uid).at(-1);
  const allTo = (uid) => toUid(uid).map((x) => x.body.text || '').join('\n');
  const kbOf = (m) => JSON.stringify((m && m.body.reply_markup) || {});
  // The referrer is an existing buyer.
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES ('aa11aa11aa11aa11', '@referrer', '00000000', 'k', 'sold', ?)")
    .bind(REFERRER).run();
  // these checks are the CASH rewards (partners, and referral_reward_kind = cash)
  env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('referral_reward_kind', 'cash', datetime('now'))").run();

  // 1. OFF by default: nothing changes for anyone.
  OUTBOUND.length = 0;
  await say(REFERRER, '/start');
  assert.ok(!kbOf(lastTo(REFERRER)).includes('ref:invite'), 'OFF: no invite button');
  await say(REFERRER, '/invite');
  assert.ok(lastTo(REFERRER).body.text.includes('paused'), 'OFF: /invite says paused');
  await tap(ADMIN_ID, 'admin:sec:market');
  assert.ok(kbOf(lastTo(ADMIN_ID)).includes('Referrals · ⚪ OFF'), 'dashboard (Marketing) shows OFF');
  ok('referrals: OFF by default — no button, /invite paused, dashboard shows OFF');

  // 2. The owner switches it ON; buyers get a personal link; others do not.
  await tap(ADMIN_ID, 'admin:ref-toggle');
  assert.equal(row(env, "SELECT value FROM settings WHERE key='referral_enabled'").value, '1');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('🟢 ON'), 'admin sees ON');
  OUTBOUND.length = 0;
  await say(REFERRER, '/start');
  assert.ok(kbOf(lastTo(REFERRER)).includes('ref:invite'), 'ON: buyer sees the invite button');
  await tap(REFERRER, 'ref:invite');
  const inviteText = lastTo(REFERRER).body.text;
  const code = /start=r_([A-Z2-9]{7})/.exec(inviteText)[1];
  assert.ok(inviteText.includes('200 ብር ቅናሽ') && inviteText.includes('300 ብር'), 'invite screen shows the terms');
  await tap(REFERRER, 'ref:invite');
  assert.equal(/start=r_([A-Z2-9]{7})/.exec(lastTo(REFERRER).body.text)[1], code, 'the same code every time');
  await say(FRIEND, '/invite');
  assert.ok(lastTo(FRIEND).body.text.includes('ለገዙ ደንበኞች'), 'non-buyer gets no link');
  await say(REFERRER, '/start r_' + code);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM referrals').n, 0, 'own link ignored');
  ok('referrals: owner turns ON; buyers get one stable link; non-buyers and own links get nothing');

  // 3. A friend opens the link: 2,300 everywhere; terms locked on the order.
  OUTBOUND.length = 0;
  await say(FRIEND, '/start r_' + code);
  assert.equal(row(env, 'SELECT referrer_uid FROM referrals WHERE friend_uid=?', FRIEND).referrer_uid, REFERRER);
  assert.ok(lastTo(FRIEND).body.text.includes('ETB 2,300'), 'welcome shows the friend price');
  await say(FRIEND, '/start r_ZZZZZZZ');
  assert.equal(row(env, 'SELECT referrer_uid FROM referrals WHERE friend_uid=?', FRIEND).referrer_uid, REFERRER, 'first link wins');
  await tap(FRIEND, 'menu:pay');
  const payScreen = lastTo(FRIEND).body.text;
  assert.ok(payScreen.includes('ETB 2,300') && payScreen.includes('<s>ETB 2,500</s>'), 'pay screen: 2,300 instead of 2,500');
  await tap(FRIEND, 'pay:proof');
  await say(FRIEND, '3f9a1c7e5b2d4086');
  await post(env, msg(Number(FRIEND), { id: Number(FRIEND) }, { photo: [{ file_id: 'P-REF' }] }));
  assert.ok(allTo(FRIEND).includes('Received') && allTo(FRIEND).includes('ETB 2,300'), 'received message shows the friend price');
  const o = row(env, 'SELECT * FROM orders WHERE uid=?', FRIEND);
  assert.deepEqual([o.amount_etb, o.discount_etb, o.reward_etb, o.referrer_uid], [2300, 200, 300, REFERRER], 'terms locked on the order');
  assert.ok(allTo(FRIEND).includes('ETB 2,300'), 'order-received message shows 2,300');
  const card = OUTBOUND.find((x) => x.method === 'sendPhoto' && String(x.body.chat_id) === String(ADMIN_ID));
  assert.ok(card && card.body.caption.includes('Referred') && card.body.caption.includes('ETB 2,300'), 'admin card: expect 2,300');
  ok('referrals: invited friend sees and pays 2,300; first link wins; admin card says "expect ETB 2,300"');

  // 4. Changing the amounts never changes an order already placed.
  await say(ADMIN_ID, '/refreward 500');
  assert.equal(row(env, "SELECT value FROM settings WHERE key='referral_reward_etb'").value, '500');
  await say(ADMIN_ID, '/refdiscount 99999');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('must be between'), 'an impossible discount is refused');

  // 5. Approve: 2,300 sale, one 300 reward (locked), referrer told, new buyer invited.
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, `approve:${o.id}`);
  assert.equal(row(env, 'SELECT amount_etb FROM sales WHERE order_id=?', o.id).amount_etb, 2300);
  const rw = row(env, 'SELECT * FROM referral_rewards WHERE order_id=?', o.id);
  assert.deepEqual([rw.amount_etb, rw.status, rw.referrer_uid], [300, 'earned', REFERRER], 'reward = locked 300, not the new 500');
  assert.ok(allTo(REFERRER).includes('300 ብር</b> አግኝተዋል'), 'referrer told what they earned');
  assert.ok(kbOf(lastTo(FRIEND)).includes('#invite'), 'the new buyer is offered their own link (in the app)');
  await tap(ADMIN_ID, `approve:${o.id}`);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM referral_rewards').n, 1, 'one reward however many taps');
  await say(ADMIN_ID, '/refreward 300');
  ok('referrals: approval records the 2,300 sale and exactly one locked 300 ብር reward; both people told');

  // 6. Payout account: one message; a pasted Machine ID is not an account.
  await tap(REFERRER, 'ref:payout');
  await say(REFERRER, 'bb22bb22bb22bb22');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM payout_accounts').n, 0, 'Machine ID refused');
  await say(REFERRER, 'CBE 1000123456789 Abebe Kebede');
  assert.equal(row(env, 'SELECT details FROM payout_accounts WHERE uid=?', REFERRER).details, 'CBE 1000123456789 Abebe Kebede');
  ok('referrals: payout account saved from one message; a pasted Machine ID is refused');

  // 7. Refund window, monthly reminder, paying.
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:ref-pay');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('Nothing to pay'), 'inside the refund window: nothing payable');
  env.DB.prepare("UPDATE referral_rewards SET earned_at=datetime('now','-15 days')").run();
  OUTBOUND.length = 0;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.equal(OUTBOUND.filter((x) => (x.body.text || '').includes('Referral rewards ready to pay')).length, 1, 'one reminder per month');
  await tap(ADMIN_ID, 'admin:ref-pay');
  const payList = lastTo(ADMIN_ID).body.text;
  assert.ok(payList.includes('300 ብር') && payList.includes('CBE 1000123456789'), 'pay list shows amount + account');
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, `admin:ref-paid:${REFERRER}`);
  assert.equal(row(env, 'SELECT status FROM referral_rewards WHERE order_id=?', o.id).status, 'paid');
  assert.ok(allTo(REFERRER).includes('300 ብር ተልኮልዎታል'), 'referrer told it was sent');
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, `admin:ref-paid:${REFERRER}`);
  assert.ok(!allTo(REFERRER).includes('ተልኮልዎታል'), 'a second tap pays nothing and tells nobody');
  ok('referrals: payable only after 14 days; one monthly reminder; ✅ Paid marks it once and tells the referrer');

  // 8. Revoking the friend cancels an unpaid reward; restoring brings it back.
  env.DB.prepare('INSERT INTO referrals (friend_uid, referrer_uid, code) VALUES (?, ?, ?)').bind(FRIEND2, REFERRER, code).run();
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, referrer_uid, discount_etb, reward_etb) VALUES (?, 'f2', 'cc33cc33cc33cc33', '', '', ?, 'pending', 2300, ?, 200, 300)")
    .bind(FRIEND2, FRIEND2, REFERRER).run();
  const o2 = row(env, 'SELECT id FROM orders WHERE uid=?', FRIEND2).id;
  await tap(ADMIN_ID, `approve:${o2}`);
  await say(ADMIN_ID, '/revoke-mid cc33cc33cc33cc33');
  assert.equal(row(env, 'SELECT status FROM referral_rewards WHERE order_id=?', o2).status, 'cancelled');
  await say(ADMIN_ID, '/unrevoke-mid cc33cc33cc33cc33');
  assert.equal(row(env, 'SELECT status FROM referral_rewards WHERE order_id=?', o2).status, 'earned');
  ok('referrals: revoking the friend cancels an unpaid reward; restoring brings it back');

  // 9. OFF again: no new links or discounts; earned rewards stay owed.
  await tap(ADMIN_ID, 'admin:ref-toggle');
  const F3 = '810000004';
  const F4 = '810000005';
  OUTBOUND.length = 0;
  await say(F3, '/start r_' + code);
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM referrals WHERE friend_uid=?', F3).n, 0, 'OFF: link ignored');
  assert.ok(!lastTo(F3).body.text.includes('2,300'), 'OFF: normal welcome');
  env.DB.prepare('INSERT INTO referrals (friend_uid, referrer_uid, code) VALUES (?, ?, ?)').bind(F4, REFERRER, code).run();
  await tap(F4, 'menu:pay');
  assert.ok(lastTo(F4).body.text.includes('ETB 2,500') && !lastTo(F4).body.text.includes('2,300'), 'OFF: invited friend pays full price');
  await say(REFERRER, '/invite');
  assert.ok(lastTo(REFERRER).body.text.includes('will still be paid'), 'OFF: earned rewards are still promised');
  OUTBOUND.length = 0;
  await say(REFERRER, '/start');
  assert.ok(!kbOf(lastTo(REFERRER)).includes('ref:invite'), 'OFF: button hidden again');
  await tap(ADMIN_ID, 'admin:ref');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('⚪ OFF'), 'admin sees OFF with the rewards still owed');
  ok('referrals: OFF stops links and discounts immediately; rewards already earned stay owed');
}

// Safety: without the referral tables (migration not applied) selling is untouched.
{
  const { env } = fresh();
  env.DB.db.exec('DROP TABLE settings; DROP TABLE referrals; DROP TABLE referral_codes; DROP TABLE referral_rewards; DROP TABLE payout_accounts; DROP TABLE partners;');
  await startBuyFlow(env);
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '7e2b9f4a1c6d3e58' }));
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { photo: [{ file_id: 'P-SAFE' }] }));
  await cb(env, { id: Number(BUYER) }, 'proof:confirm', { chatId: Number(BUYER) });
  const o = row(env, 'SELECT * FROM orders WHERE uid=?', BUYER);
  assert.equal(o.amount_etb, 2500, 'normal price');
  await cb(env, { id: Number(ADMIN_ID) }, `approve:${o.id}`);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', o.id).status, 'approved', 'approval works');
  OUTBOUND.length = 0;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/start' }));
  assert.ok(OUTBOUND.some((x) => (x.body.text || '').includes('Dashboard')), 'admin dashboard still opens');
  ok('referrals: with the tables missing the bot still sells and approves normally (treated as OFF)');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 18 — partner links (a group / channel, own terms and switch)');

{
  const { env } = fresh();
  const PARTNER = '820000001';
  const M1 = '820000011';
  const M2 = '820000012';
  const M3 = '820000013';
  const say = (uid, text, username) => post(env, msg(Number(uid), { id: Number(uid), username: username || 'u' + uid }, { text }));
  const tap = (uid, data) => cb(env, { id: Number(uid) }, data, { chatId: Number(uid) });
  const toUid = (uid) => OUTBOUND.filter((x) => ['sendMessage', 'editMessageText'].includes(x.method)
    && String(x.body.chat_id) === String(uid));
  const lastTo = (uid) => toUid(uid).at(-1);
  const allTo = (uid) => toUid(uid).map((x) => x.body.text || '').join('\n');
  const buy = async (uid, mid, file) => {
    await tap(uid, 'menu:pay');
    await tap(uid, 'pay:proof');
    await say(uid, mid);
    await post(env, msg(Number(uid), { id: Number(uid) }, { photo: [{ file_id: file }] }));
    await tap(uid, 'proof:confirm');
    return row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', uid);
  };

  // 1. The owner creates the partner: two links; the public one works at once.
  OUTBOUND.length = 0;
  await say(ADMIN_ID, '/partner editgroup Editors Ethiopia');
  const created = lastTo(ADMIN_ID).body.text;
  const token = /start=p_([A-Z2-9]{16})/.exec(created)[1];
  assert.ok(created.includes('start=r_EDITGROUP') && created.includes('Editors Ethiopia'), 'owner gets both links');
  await say(ADMIN_ID, '/partner EDITGROUP Again');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('already in use'), 'a code cannot be reused');
  await say(M1, '/start r_EDITGROUP');
  assert.equal(row(env, 'SELECT referrer_uid FROM referrals WHERE friend_uid=?', M1).referrer_uid, 'partner:EDITGROUP',
    'live before the partner connects (credited to the partner code)');
  ok('partners: owner creates one with /partner; private + public links; the public link works at once');

  // 2. The partner connects with the private link; nobody else can take it.
  OUTBOUND.length = 0;
  await say(PARTNER, '/start p_' + token, 'group_owner');
  assert.equal(row(env, "SELECT uid FROM partners WHERE code='EDITGROUP'").uid, PARTNER);
  assert.ok(lastTo(PARTNER).body.text.includes('Partner link') && lastTo(PARTNER).body.text.includes('start=r_EDITGROUP'), 'partner sees their page');
  assert.ok(allTo(ADMIN_ID).includes('connected') && allTo(ADMIN_ID).includes('@group_owner'), 'owner told who connected');
  await say(M3, '/start p_' + token);
  assert.ok(lastTo(M3).body.text.includes('another Telegram account'), 'a second account cannot take the link');
  ok('partners: the private link connects the partner once; the owner is told who');

  // 3. Buyer referrals are OFF (default) — partner links still work: own switch.
  OUTBOUND.length = 0;
  await say(M1, '/start r_EDITGROUP');
  assert.equal(row(env, 'SELECT referrer_uid FROM referrals WHERE friend_uid=?', M1).referrer_uid, 'partner:EDITGROUP');
  assert.ok(lastTo(M1).body.text.includes('ETB 2,300'), 'group member sees 2,300 even with buyer referrals OFF');
  await say(PARTNER, '/start r_EDITGROUP');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM referrals WHERE friend_uid=?', PARTNER).n, 0, 'partner cannot refer themself');
  const o1 = await buy(M1, '3f9a1c7e5b2d4086', 'P-G1');
  assert.deepEqual([o1.amount_etb, o1.discount_etb, o1.reward_etb, o1.referrer_uid], [2300, 200, 300, 'partner:EDITGROUP']);
  const card = OUTBOUND.find((x) => x.method === 'sendPhoto' && String(x.body.chat_id) === String(ADMIN_ID));
  assert.ok(card.body.caption.includes('via partner EDITGROUP'), 'admin card names the partner');
  ok('partners: works while buyer referrals are OFF; member pays 2,300; order card names the partner');

  // 4. Tier: 400 after the first sale (set with /partnerterms).
  await say(ADMIN_ID, '/partnerterms EDITGROUP 300 200 1 400');
  assert.deepEqual(Object.values(row(env, "SELECT reward_etb, discount_etb, tier_after, tier_reward FROM partners WHERE code='EDITGROUP'")), [300, 200, 1, 400]);
  assert.ok(allTo(PARTNER).includes('ተሻሽለዋል'), 'partner told the terms changed');
  await tap(ADMIN_ID, `approve:${o1.id}`);
  assert.equal(row(env, 'SELECT amount_etb FROM referral_rewards WHERE order_id=?', o1.id).amount_etb, 300, 'first sale: 300 (locked)');
  await say(M2, '/start r_EDITGROUP');
  const o2 = await buy(M2, '7e2b9f4a1c6d3e58', 'P-G2');
  assert.equal(o2.reward_etb, 400, 'after 1 sale the next one earns 400');
  await tap(ADMIN_ID, `approve:${o2.id}`);
  OUTBOUND.length = 0;
  await tap(PARTNER, 'ref:invite');
  const page = lastTo(PARTNER).body.text;
  assert.ok(page.includes('<b>2</b>') && page.includes('700 ብር') && page.includes('Top tier'), 'partner page: 2 sales, 700 earned, top tier');
  ok('partners: /partnerterms sets a tier (300 → 400 after N sales); the partner sees sales and earnings');

  // 5. Paid through the same monthly list, under the partner's name.
  await tap(PARTNER, 'ref:payout');
  await say(PARTNER, 'CBE 1000999888777 Group Owner');
  env.DB.prepare("UPDATE referral_rewards SET earned_at=datetime('now','-15 days')").run();
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:ref-pay');
  const pay = lastTo(ADMIN_ID).body.text;
  assert.ok(pay.includes('🤝 Editors Ethiopia') && pay.includes('700 ብር') && pay.includes('CBE 1000999888777'), 'pay list: partner name, 700, account');
  await tap(ADMIN_ID, 'admin:ref-paid:partner:EDITGROUP');
  assert.equal(row(env, "SELECT COUNT(*) AS n FROM referral_rewards WHERE status='paid'").n, 2);
  ok('partners: paid through the monthly Pay rewards list under their name');

  // 6. Pause: new members get no discount; the partner sees it paused.
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:partners');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('EDITGROUP') && lastTo(ADMIN_ID).body.text.includes('sold 2'), 'partner list with stats');
  await tap(ADMIN_ID, 'admin:partner-toggle:EDITGROUP');
  assert.equal(row(env, "SELECT active FROM partners WHERE code='EDITGROUP'").active, 0);
  await say(M3, '/start r_EDITGROUP');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM referrals WHERE friend_uid=?', M3).n, 0, 'paused: link ignored');
  await tap(PARTNER, 'ref:invite');
  assert.ok(lastTo(PARTNER).body.text.includes('paused'), 'partner sees paused');
  await tap(ADMIN_ID, 'admin:partner-toggle:EDITGROUP');
  assert.equal(row(env, "SELECT active FROM partners WHERE code='EDITGROUP'").active, 1, 'resumed');
  ok('partners: Pause / Resume per partner from the Partners list');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 19 — partner links v2 (launch-day safety, new phone, fair price, TikTok codes)');

{
  const { env } = fresh();
  const OWNER1 = '830000001';
  const OWNER2 = '830000002';
  const say = (uid, text, username) => post(env, msg(Number(uid), { id: Number(uid), username: username || 'u' + uid }, { text }));
  const tap = (uid, data) => cb(env, { id: Number(uid) }, data, { chatId: Number(uid) });
  const toUid = (uid) => OUTBOUND.filter((x) => ['sendMessage', 'editMessageText'].includes(x.method)
    && String(x.body.chat_id) === String(uid));
  const lastTo = (uid) => toUid(uid).at(-1);
  const allTo = (uid) => toUid(uid).map((x) => x.body.text || '').join('\n');
  const tokenOf = (code) => row(env, 'SELECT claim_token FROM partners WHERE code=?', code).claim_token;
  const finish = async (uid, mid, file) => {
    await tap(uid, 'pay:proof');
    await say(uid, mid);
    await post(env, msg(Number(uid), { id: Number(uid) }, { photo: [{ file_id: file }] }));
    await tap(uid, 'proof:confirm');
    return row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', uid);
  };

  // 7. New partners start at 300/200 whatever the buyer-referral amounts are;
  //    a Machine-ID-looking code is refused.
  await say(ADMIN_ID, '/refreward 100');
  await say(ADMIN_ID, '/partner GROUPA Group A');
  assert.deepEqual(Object.values(row(env, "SELECT reward_etb, discount_etb FROM partners WHERE code='GROUPA'")), [300, 200]);
  await say(ADMIN_ID, '/partner CAFEBABE Hex');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('looks like a Machine ID'), 'hex-like code refused');
  await say(ADMIN_ID, '/partnername GROUPA Editors Ethiopia');
  assert.equal(row(env, "SELECT label FROM partners WHERE code='GROUPA'").label, 'Editors Ethiopia');
  ok('partners v2: new partners start at 300/200; Machine-ID-like codes refused; /partnername renames');

  // 1. Launch day before the owner connects: the link works, the sale counts,
  //    the reward waits, and the owner of the shop is told.
  const A1 = '830000011';
  OUTBOUND.length = 0;
  await say(A1, '/start r_GROUPA');
  assert.ok(lastTo(A1).body.text.includes('ETB 2,300'), 'discount works before the partner connects');
  await tap(A1, 'menu:pay');
  const oA1 = await finish(A1, '3f9a1c7e5b2d4086', 'P-A1');
  assert.equal(oA1.referrer_uid, 'partner:GROUPA');
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, `approve:${oA1.id}`);
  assert.ok(allTo(ADMIN_ID).includes('not connected yet'), 'owner told the reward is held for the partner');
  await say(OWNER1, '/start p_' + tokenOf('GROUPA'), 'owner_one');
  assert.ok(lastTo(OWNER1).body.text.includes('<b>1</b>') && lastTo(OWNER1).body.text.includes('300 ብር'),
    'after connecting, the partner sees the sale made before they connected');
  ok('partners v2: link works before the partner connects; the sale and reward wait for them');

  // 2. New phone: /partnerreset moves the page to a new account, history kept.
  OUTBOUND.length = 0;
  const oldToken = tokenOf('GROUPA');
  await say(ADMIN_ID, '/partnerreset GROUPA');
  assert.ok(allTo(OWNER1).includes('እየተዛወረ'), 'old account told the page is moving');
  assert.notEqual(tokenOf('GROUPA'), oldToken, 'a new private link');
  await say(OWNER2, '/start p_' + oldToken);
  assert.ok(lastTo(OWNER2).body.text.includes('not valid'), 'the old private link no longer works');
  await say(OWNER2, '/start p_' + tokenOf('GROUPA'), 'owner_new');
  assert.equal(row(env, "SELECT uid FROM partners WHERE code='GROUPA'").uid, OWNER2);
  assert.ok(lastTo(OWNER2).body.text.includes('<b>1</b>') && lastTo(OWNER2).body.text.includes('300 ብር'), 'history kept on the new account');
  await say(OWNER1, '/invite');
  assert.ok(!lastTo(OWNER1).body.text.includes('Partner link'), 'the old account is no longer the partner');
  ok('partners v2: /partnerreset moves a partner to a new phone/account and keeps every sale');

  // 3. The price the buyer saw is honoured even if the owner pauses/changes terms.
  const A2 = '830000012';
  await say(A2, '/start r_GROUPA');
  await tap(A2, 'menu:pay');                       // sees 2,300 → transfers it
  await tap(ADMIN_ID, 'admin:partner-toggle:GROUPA');   // owner pauses meanwhile
  await say(ADMIN_ID, '/partnerterms GROUPA 300 50');   // and changes the discount
  const oA2 = await finish(A2, '7e2b9f4a1c6d3e58', 'P-A2');
  assert.equal(oA2.amount_etb, 2300, 'the quoted 2,300 is honoured');
  assert.equal(oA2.referrer_uid, 'partner:GROUPA');
  const A3 = '830000013';
  await tap(ADMIN_ID, 'admin:partner-toggle:GROUPA');   // resume, discount now 50
  await say(ADMIN_ID, '/partnerterms GROUPA 300 200');
  await say(A3, '/start r_GROUPA');
  await tap(A3, 'menu:pay');
  env.DB.prepare("UPDATE referrals SET quoted_at=datetime('now','-3 days') WHERE friend_uid=?").bind(A3).run();
  await tap(ADMIN_ID, 'admin:partner-toggle:GROUPA');   // paused again
  const oA3 = await finish(A3, '9c4d2e7f1a3b5c60', 'P-A3');
  assert.equal(oA3.amount_etb, 2500, 'an expired quote on a paused link: normal price');
  await tap(ADMIN_ID, 'admin:partner-toggle:GROUPA');   // resume for the rest
  ok('partners v2: the price shown on the pay screen is honoured for 48 h, then expires');

  // 4. A paused or old link cannot hold a person forever; a live fresh one can.
  await say(ADMIN_ID, '/partner GROUPB Group B');
  const B1 = '830000021';
  const B2 = '830000022';
  const B3 = '830000023';
  await say(B1, '/start r_GROUPA');                // live and fresh on A
  await say(B1, '/start r_GROUPB');
  assert.equal(row(env, 'SELECT code FROM referrals WHERE friend_uid=?', B1).code, 'GROUPA', 'a live fresh link keeps the person');
  await say(B2, '/start r_GROUPA');
  env.DB.prepare("UPDATE referrals SET created_at=datetime('now','-61 days') WHERE friend_uid=?").bind(B2).run();
  await say(B2, '/start r_GROUPB');
  assert.equal(row(env, 'SELECT code FROM referrals WHERE friend_uid=?', B2).code, 'GROUPB', 'after 60 days a new link takes over');
  await say(B3, '/start r_GROUPA');
  await tap(ADMIN_ID, 'admin:partner-toggle:GROUPA');   // A paused
  await say(B3, '/start r_GROUPB');
  assert.equal(row(env, 'SELECT code FROM referrals WHERE friend_uid=?', B3).code, 'GROUPB', 'a paused link does not hold anyone');
  await tap(ADMIN_ID, 'admin:partner-toggle:GROUPA');
  ok('partners v2: first LIVE link wins — paused or 60-day-old links cannot hold people');

  // 5. TikTok/YouTube: typing the code works like the link.
  const T1 = '830000031';
  OUTBOUND.length = 0;
  await say(T1, 'groupb');
  assert.equal(row(env, 'SELECT code FROM referrals WHERE friend_uid=?', T1).code, 'GROUPB');
  assert.ok(lastTo(T1).body.text.includes('ETB 2,300'), 'typed code shows the discount');
  ok('partners v2: typing the partner code in the bot works like opening the link');

  // 6. This month + conversion on the partner page and in the owner's list.
  await tap(OWNER2, 'ref:invite');
  assert.ok(lastTo(OWNER2).body.text.includes('ይህ ወር') && lastTo(OWNER2).body.text.includes('%'), 'partner page: this month + conversion');
  await tap(ADMIN_ID, 'admin:partners');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('this month') && lastTo(ADMIN_ID).body.text.includes('/partnerreset'), 'owner list: this month + reset hint');

  // Payout via the partner code reaches the NEW account.
  env.DB.prepare("UPDATE referral_rewards SET earned_at=datetime('now','-15 days')").run();
  await tap(OWNER2, 'ref:payout');
  await say(OWNER2, 'Awash 0132456789012 New Owner');
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:ref-pay');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('🤝 Editors Ethiopia') && lastTo(ADMIN_ID).body.text.includes('Awash 0132456789012'), 'pay list: partner name + new account');
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:ref-paid:partner:GROUPA');
  assert.ok(allTo(OWNER2).includes('ተልኮልዎታል') && !allTo(OWNER1).includes('ተልኮልዎታል'), 'paid message goes to the current account only');
  ok('partners v2: this month + conversion shown; payouts reach the partner’s current account');

  // When a link opens but gives no discount, the person is told why (the real
  // test used an account that already owned licenses and saw no explanation).
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES ('ee55ee55ee55ee55', '@old', '00000000', 'k', 'sold', '830000099')").run();
  OUTBOUND.length = 0;
  await say('830000099', '/start r_GROUPA');
  assert.ok(lastTo('830000099').body.text.includes('new customers only'), 'existing customer told the discount is for new customers');
  await say('830000099', 'groupa');
  assert.ok(lastTo('830000099').body.text.includes('new customers only'), 'same note for a typed code');
  await tap(ADMIN_ID, 'admin:partner-toggle:GROUPB');   // pause B
  await say('830000098', '/start r_GROUPB');
  assert.ok(lastTo('830000098').body.text.includes('not active right now'), 'paused link explained');
  await say('830000097', '/start r_NOSUCHCODE');
  assert.ok(lastTo('830000097').body.text.includes('not active right now'), 'unknown link explained');
  await say(OWNER2, '/start r_GROUPA');
  assert.ok(lastTo(OWNER2).body.text.includes('your own link'), 'partner opening own link explained');
  await say('830000096', '/start');
  assert.ok(!lastTo('830000096').body.text.includes('ℹ️'), 'a plain /start has no note');
  ok('links explain themselves: existing customer / paused or unknown link / own link');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 20 — partner management centre (card, messages, statements, notes)');

{
  const { env, kv } = fresh();
  const OWNER = '840000001';
  const say = (uid, text, username) => post(env, msg(Number(uid), { id: Number(uid), username: username || 'u' + uid }, { text }));
  const tap = (uid, data) => cb(env, { id: Number(uid) }, data, { chatId: Number(uid) });
  const toUid = (uid) => OUTBOUND.filter((x) => ['sendMessage', 'editMessageText'].includes(x.method)
    && String(x.body.chat_id) === String(uid));
  const lastTo = (uid) => toUid(uid).at(-1);
  const allTo = (uid) => toUid(uid).map((x) => x.body.text || '').join('\n');
  const kbOf = (m) => JSON.stringify((m && m.body.reply_markup) || {});
  const sell = async (uid, mid, file) => {
    await say(uid, '/start r_EDITGROUP');
    await tap(uid, 'menu:pay');
    await tap(uid, 'pay:proof');
    await say(uid, mid);
    await post(env, msg(Number(uid), { id: Number(uid) }, { photo: [{ file_id: file }] }));
    await tap(uid, 'proof:confirm');
    const o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', uid);
    await tap(ADMIN_ID, `approve:${o.id}`);
    return o;
  };

  await say(ADMIN_ID, '/partner EDITGROUP Editors Ethiopia');
  const token = row(env, "SELECT claim_token FROM partners WHERE code='EDITGROUP'").claim_token;
  await say(OWNER, '/start p_' + token, 'group_owner');
  const pr = row(env, "SELECT tg_username, connected_at FROM partners WHERE code='EDITGROUP'");
  assert.ok(pr.tg_username === '@group_owner' && pr.connected_at, 'who and when are recorded at connect');
  await tap(OWNER, 'ref:payout');
  await say(OWNER, 'CBE 1000123456789 Abebe Kebede');
  const o1 = await sell('840000011', '3f9a1c7e5b2d4086', 'P-C1');
  const o2 = await sell('840000012', '7e2b9f4a1c6d3e58', 'P-C2');
  env.DB.prepare("UPDATE referral_rewards SET earned_at=datetime('now','-15 days') WHERE order_id=?").bind(o1.id).run();

  // The list leads to the card; the card has identity, terms, bank, performance,
  // each sale with its reward state, payouts and every action.
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:partners');
  assert.ok(kbOf(lastTo(ADMIN_ID)).includes('admin:partner:EDITGROUP'), 'list → card button');
  await tap(ADMIN_ID, 'admin:partner:EDITGROUP');
  let card = lastTo(ADMIN_ID).body.text;
  for (const want of ['@group_owner', 'CBE 1000123456789', '300 ብር</b>/sale', 'bought 2', 'ETB 4,600',
    '💰 payable now', '⏳ payable', '#' + o1.id, '#' + o2.id, 'payable now <b>300 ብር</b>']) {
    assert.ok(card.includes(want), 'card shows ' + want + '\n' + card);
  }
  assert.ok(!kbOf(lastTo(ADMIN_ID)).includes('partner-del:'), 'no Delete button once a partner has sales');
  for (const btn of ['partner-pause:EDITGROUP', 'partner-pay:EDITGROUP', 'partner-msg:EDITGROUP',
    'partner-report:EDITGROUP', 'partner-sales:EDITGROUP', 'partner-reset:EDITGROUP']) {
    assert.ok(kbOf(lastTo(ADMIN_ID)).includes(btn), 'card button ' + btn);
  }
  ok('partner centre: the card shows who, terms, bank, performance, revenue, each sale and every action');

  // Pay from the card: only what is payable; the partner is told; history shows it.
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:partner-pay:EDITGROUP');
  assert.equal(row(env, 'SELECT status FROM referral_rewards WHERE order_id=?', o1.id).status, 'earned', 'first tap only asks');
  const ask = lastTo(ADMIN_ID).body.text;
  assert.ok(ask.includes('300 ብር') && ask.includes('CBE 1000123456789') && ask.includes('#' + o1.id), 'confirm shows amount, bank, orders');
  assert.ok(!allTo(OWNER).includes('ተልኮልዎታል'), 'partner not told before the owner confirms');
  await tap(ADMIN_ID, 'admin:partner-paid:EDITGROUP:999');
  assert.equal(row(env, 'SELECT status FROM referral_rewards WHERE order_id=?', o1.id).status, 'earned', 'a stale amount is not paid');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('amount changed'), 'owner told to check again');
  await tap(ADMIN_ID, 'admin:partner-paid:EDITGROUP:300');
  assert.equal(row(env, 'SELECT status FROM referral_rewards WHERE order_id=?', o1.id).status, 'paid');
  assert.equal(row(env, 'SELECT status FROM referral_rewards WHERE order_id=?', o2.id).status, 'earned', 'inside the window: not paid');
  assert.ok(allTo(OWNER).includes('300 ብር ተልኮልዎታል'), 'partner told');
  card = lastTo(ADMIN_ID).body.text;
  assert.ok(card.includes('✅ paid') && card.includes('💸 Payouts') && card.includes('<b>300 ብር</b> (1 sale)'), 'payout history on the card');
  ok('partner centre: 💰 Pay asks first (amount + bank), pays only what is due, tells the partner, logs the payout');

  // Messages both ways.
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:partner-msg:EDITGROUP');
  await say(ADMIN_ID, 'New promo this week: please pin the post <3');
  assert.ok(allTo(OWNER).includes('From Amharic Captions Pro') && allTo(OWNER).includes('please pin the post &lt;3'), 'partner receives it (escaped)');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('Sent to'), 'owner sees it was sent');
  await say(ADMIN_ID, '/pmsg EDITGROUP Thanks for the 2 sales!');
  assert.ok(allTo(OWNER).includes('Thanks for the 2 sales!'), '/pmsg shortcut');
  await tap(ADMIN_ID, 'admin:partner-msg:EDITGROUP');
  await say(ADMIN_ID, '/start');
  await say(ADMIN_ID, 'this should not be sent');
  assert.ok(!allTo(OWNER).includes('should not be sent'), '/start cancels a message being written');
  OUTBOUND.length = 0;
  await say(OWNER, 'Hi, can I get a new banner for the group?', 'group_owner');
  assert.ok(allTo(ADMIN_ID).includes('From partner EDITGROUP') && allTo(ADMIN_ID).includes('new banner'), 'partner → owner forwarded');
  assert.ok(lastTo(OWNER).body.text.includes('ለቡድኑ ደርሷል'), 'partner told it arrived');
  ok('partner centre: owner ↔ partner messages through the bot (✉️ button, /pmsg, forwarding)');

  // Statement on demand + automatic on the 1st (not on the first run after deploy).
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:partner-report:EDITGROUP');
  assert.ok(allTo(OWNER).includes('Monthly report') && allTo(OWNER).includes('owed 300'), 'statement sent on demand');
  OUTBOUND.length = 0;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.ok(!allTo(OWNER).includes('Monthly report'), 'first cron run after deploy only records the month');
  env.DB.prepare("UPDATE settings SET value='2000-01' WHERE key='partner_report_month'").run();
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.equal(toUid(OWNER).filter((x) => (x.body.text || '').includes('Monthly report')).length, 1, 'one automatic statement per month');
  ok('partner centre: statements on demand and automatically once a month');

  // Note, all-sales list, reset needs a confirmation.
  await say(ADMIN_ID, '/partnernote EDITGROUP agreed 400 after 20; prefers CBE');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('agreed 400 after 20'), 'note on the card');
  await say(ADMIN_ID, '/partnernote EDITGROUP -');
  assert.equal(row(env, "SELECT note FROM partners WHERE code='EDITGROUP'").note, null, '"-" clears the note');
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:partner-sales:EDITGROUP');
  assert.ok(allTo(ADMIN_ID).includes('all sales (2)'), 'all-sales list');
  await tap(ADMIN_ID, 'admin:partner-reset:EDITGROUP');
  assert.equal(row(env, "SELECT uid FROM partners WHERE code='EDITGROUP'").uid, OWNER, 'reset asks first — nothing changed yet');
  await tap(ADMIN_ID, 'admin:partner-reset-yes:EDITGROUP');
  const after = row(env, "SELECT uid, tg_username FROM partners WHERE code='EDITGROUP'");
  assert.ok(after.uid === null && after.tg_username === null, 'confirmed reset clears the connection');
  await say(ADMIN_ID, '/partnerinfo EDITGROUP');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('Not connected yet') && lastTo(ADMIN_ID).body.text.includes('bought 2'), 'history kept after reset');
  ok('partner centre: private notes, all-sales list, confirmed reset, /partnerinfo');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 21 — partner management polish (bank safety, pause, delete, my sales, scale)');

{
  const { env } = fresh();
  const P = '850000001';
  const say = (uid, text, username) => post(env, msg(Number(uid), { id: Number(uid), username: username || 'u' + uid }, { text }));
  const tap = (uid, data) => cb(env, { id: Number(uid) }, data, { chatId: Number(uid) });
  const toUid = (uid) => OUTBOUND.filter((x) => ['sendMessage', 'editMessageText'].includes(x.method)
    && String(x.body.chat_id) === String(uid));
  const lastTo = (uid) => toUid(uid).at(-1);
  const allTo = (uid) => toUid(uid).map((x) => x.body.text || '').join('\n');
  const kbOf = (m) => JSON.stringify((m && m.body.reply_markup) || {});

  // 1. Bank recorded by the owner before the partner connects; kept on reset.
  await say(ADMIN_ID, '/partner BANKG Bank Group');
  await say(ADMIN_ID, '/partnerbank BANKG CBE 1000555666777 Kebede Alemu');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('CBE 1000555666777') && lastTo(ADMIN_ID).body.text.includes('entered by you'), 'owner-entered bank on the card');
  await say(ADMIN_ID, '/partnerbank BANKG 12');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('Give bank'), 'a too-short account is refused');
  ok('partner polish: /partnerbank records a bank account for a partner who has not connected');

  // 2. The partner connects and saves their own account: the owner is alerted,
  //    and a CHANGE shows old and new.
  await say(P, '/start p_' + row(env, "SELECT claim_token FROM partners WHERE code='BANKG'").claim_token, 'bank_owner');
  OUTBOUND.length = 0;
  await tap(P, 'ref:payout');
  await say(P, 'Awash 0132456789012 Kebede Alemu');
  assert.ok(allTo(ADMIN_ID).includes('added their payout account') && allTo(ADMIN_ID).includes('Awash 0132456789012'), 'owner told of a new account');
  OUTBOUND.length = 0;
  await tap(P, 'ref:payout');
  await say(P, 'Dashen 5555444433332 Someone Else');
  const alert = allTo(ADMIN_ID);
  assert.ok(alert.includes('CHANGED') && alert.includes('old: <code>Awash') && alert.includes('new: <code>Dashen'), 'change shows old and new');
  await tap(ADMIN_ID, 'admin:partner:BANKG');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('Dashen 5555444433332') && !lastTo(ADMIN_ID).body.text.includes('entered by you'), "partner's own account wins");
  ok('partner polish: the owner is alerted when a partner adds or CHANGES their bank account');

  // 3. Terms: the partner gets the actual numbers; the owner sees before/now and a warning.
  OUTBOUND.length = 0;
  await say(ADMIN_ID, '/partnerterms BANKG 900 600');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('before:') && lastTo(ADMIN_ID).body.text.includes('⚠️ Reward + discount'), 'owner: before/now + cost warning');
  assert.ok(allTo(P).includes('900 ብር') && allTo(P).includes('600 ብር') && allTo(P).includes('ተሻሽለዋል'), 'partner told the new numbers');
  await say(ADMIN_ID, '/partnerterms BANKG 300 200 10 250');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('LOWER'), 'tier lower than base is flagged');
  await say(ADMIN_ID, '/partnerterms BANKG 300 200');
  ok('partner polish: terms changes tell the partner the numbers; risky terms are flagged');

  // 4. Pause asks first and can tell the partner; Resume tells them.
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:partner-pause:BANKG');
  assert.equal(row(env, "SELECT active FROM partners WHERE code='BANKG'").active, 1, 'pause asks first');
  await tap(ADMIN_ID, 'admin:partner-toggle:BANKG:card:tell');
  assert.equal(row(env, "SELECT active FROM partners WHERE code='BANKG'").active, 0);
  assert.ok(allTo(P).includes('paused for now'), 'partner told of the pause');
  await tap(ADMIN_ID, 'admin:partner-toggle:BANKG:card:tell');
  assert.equal(row(env, "SELECT active FROM partners WHERE code='BANKG'").active, 1);
  assert.ok(allTo(P).includes('active again'), 'partner told of the resume');
  ok('partner polish: Pause asks first (tell / quietly); Resume tells the partner');

  // 5. My sales for the partner; the page tells them they can write to us.
  const B = '850000011';
  await say(B, '/start r_BANKG');
  await tap(B, 'menu:pay');
  await tap(B, 'pay:proof');
  await say(B, '5a4b3c2d1e0f9a8b');
  await post(env, msg(Number(B), { id: Number(B) }, { photo: [{ file_id: 'P-B1' }] }));
  await tap(B, 'proof:confirm');
  const ob = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', B);
  await tap(ADMIN_ID, `approve:${ob.id}`);
  await tap(P, 'ref:invite');
  assert.ok(lastTo(P).body.text.includes('Just write here') && kbOf(lastTo(P)).includes('ref:sales'), 'page: write-to-us line + My sales button');
  await tap(P, 'ref:sales');
  assert.ok(lastTo(P).body.text.includes('#' + ob.id) && lastTo(P).body.text.includes('300 ብር') && lastTo(P).body.text.includes('⏳'), 'my sales lists the sale and when it is paid');
  assert.ok(!lastTo(P).body.text.includes('5a4b3c2d1e0f9a8b'), 'no buyer identity on the partner side');
  ok('partner polish: partners see their own sales with pay dates (no buyer identities)');

  // 6. Reset keeps the bank account with the partner code.
  await say(ADMIN_ID, '/partnerreset BANKG');
  await tap(ADMIN_ID, 'admin:partner:BANKG');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('Dashen 5555444433332'), 'bank kept after a phone change');
  ok('partner polish: a phone change keeps the bank account');

  // 7. Delete only a partner with no sales, after a confirmation.
  await say(ADMIN_ID, '/partner TYPOX Mistake');
  await tap(ADMIN_ID, 'admin:partner:TYPOX');
  assert.ok(kbOf(lastTo(ADMIN_ID)).includes('partner-del:TYPOX'), 'Delete offered without sales');
  await tap(ADMIN_ID, 'admin:partner-del:TYPOX');
  assert.ok(row(env, "SELECT code FROM partners WHERE code='TYPOX'"), 'delete asks first');
  await tap(ADMIN_ID, 'admin:partner-del-yes:TYPOX');
  assert.ok(!row(env, "SELECT code FROM partners WHERE code='TYPOX'"), 'deleted');
  await tap(ADMIN_ID, 'admin:partner-del-yes:BANKG');
  assert.ok(row(env, "SELECT code FROM partners WHERE code='BANKG'"), 'a partner with sales is never deleted');
  ok('partner polish: 🗑 Delete only for partners with no sales, after a confirmation');

  // 8. Scale: 23 partners → list pages of 10 with totals; reports 10 per run, once each.
  for (let i = 1; i <= 22; i++) {
    await say(ADMIN_ID, `/partner GRP${String(i).padStart(2, '0')} Group ${i}`);
    env.DB.prepare('UPDATE partners SET uid=? WHERE code=?').bind(String(860000000 + i), `GRP${String(i).padStart(2, '0')}`).run();
  }
  env.DB.prepare("UPDATE partners SET uid=? WHERE code='BANKG'").bind(P).run();
  OUTBOUND.length = 0;
  await tap(ADMIN_ID, 'admin:partners');
  const list = lastTo(ADMIN_ID);
  assert.ok(list.body.text.includes('Partners</b> (23)') && list.body.text.includes('23 connected') && list.body.text.includes('1 sales'), 'totals');
  assert.ok(list.body.text.length < 4096 && kbOf(list).includes('admin:partners:1') && list.body.text.indexOf('BANKG') < list.body.text.indexOf('GRP01'), 'paged, best first');
  await tap(ADMIN_ID, 'admin:partners:2');
  assert.ok(lastTo(ADMIN_ID).body.text.includes('GRP22') && kbOf(lastTo(ADMIN_ID)).includes('3/3'), 'last page');
  await worker.scheduled({ cron: '0 */6 * * *' }, env);   // first run records the month
  env.DB.prepare("UPDATE settings SET value='2000-01' WHERE key='partner_report_month'").run();
  const reports = () => OUTBOUND.filter((x) => (x.body.text || '').includes('Monthly report')).length;
  OUTBOUND.length = 0;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.equal(reports(), 10, 'first run: 10');
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.equal(reports(), 23, 'every partner exactly once');
  ok('partner polish: 23 partners — list pages of 10 with totals; monthly reports 10 per run, once each');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 22 — the whole admin page, tapped on the REAL cards (strict Telegram)');

{
  const { env } = fresh();
  const refusedBefore = REFUSED.length;
  const A = Number(ADMIN_ID);
  const say = (uid, text) => post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid }, { text }));
  const VISIBLE = ['sendMessage', 'editMessageText', 'editMessageCaption', 'editMessageReplyMarkup', 'sendPhoto', 'sendDocument'];
  // Tap a button as the admin (optionally ON a given message) → what the admin now SEES.
  const tapA = async (data, messageId) => {
    const from = OUTBOUND.length;
    await cb(env, { id: A }, data, { chatId: A, ...(messageId ? { messageId } : {}) });
    return OUTBOUND.slice(from).filter((x) => x.id && VISIBLE.includes(x.method) && String(x.body.chat_id) === String(A));
  };
  const sayA = async (text) => {
    const from = OUTBOUND.length;
    await say(A, text);
    return OUTBOUND.slice(from).filter((x) => x.id && VISIBLE.includes(x.method) && String(x.body.chat_id) === String(A));
  };
  const textOf = (xs) => xs.map((x) => x.body.text || x.body.caption || '').join('\n');
  const kbOf = (xs) => xs.map((x) => String(typeof x.body.reply_markup === 'string' ? x.body.reply_markup : JSON.stringify(x.body.reply_markup || ''))).join('\n');
  const buy = async (uid, mid, proof) => {
    await say(uid, '/start');
    await cb(env, { id: Number(uid) }, 'menu:pay');
    await cb(env, { id: Number(uid) }, 'pay:proof');
    await say(uid, mid);
    const from = OUTBOUND.length;
    await post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid }, proof));
    const card = OUTBOUND.slice(from).find((x) => x.id && ['sendPhoto', 'sendDocument', 'sendMessage'].includes(x.method)
      && String(x.body.chat_id) === String(A));
    return { o: row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', uid), card };
  };

  // 1. Screenshot sent AS A FILE (Telegram id BQAC…) — the real @panda21k case.
  const FILE_BUYER = '870000001';
  const f = await buy(FILE_BUYER, '4cba71e3', { document: { file_id: 'BQACAgQAAxkBAAIFile', mime_type: 'image/png', file_name: 'Screenshot.png' } });
  assert.ok(f.o && f.o.status === 'pending' && f.o.photo_key.startsWith('BQAC'), 'order saved with the file id');
  assert.ok(f.card && f.card.method === 'sendDocument', 'admin gets the card as a document (photo refused): ' + (f.card && f.card.method));
  assert.ok(kbOf([f.card]).includes(`approve:${f.o.id}`) && kbOf([f.card]).includes(`reject:${f.o.id}`) && kbOf([f.card]).includes(`admin:detail:${f.o.id}`), 'with Approve / Decline / Details');
  ok('admin page: a screenshot sent as a FILE still reaches the admin with Approve / Decline / Details');

  // 2. A normal photo.
  const PHOTO_BUYER = '870000002';
  const p = await buy(PHOTO_BUYER, '5d6e7f8091a2b3c4', { photo: [{ file_id: 'AgACAgQAAxkBAAIPhoto' }] });
  assert.ok(p.card && p.card.method === 'sendPhoto', 'normal photo card');
  ok('admin page: a normal photo arrives as a photo card');

  // 3. Dashboard, Requests, History, Details — every screen shows something.
  let s = await sayA('/start');
  assert.ok(textOf(s).includes('Admin · Dashboard') && kbOf(s).includes('Orders (2)') && textOf(s).includes('2</b> orders waiting'), 'dashboard: Orders (2)');
  s = await tapA('admin:sec:orders');
  assert.ok(kbOf(s).includes('Waiting (2)') && kbOf(s).includes('admin:queue') && kbOf(s).includes('admin:history'), 'Orders section');
  s = await tapA('admin:queue');
  assert.equal(s.filter((x) => kbOf([x]).includes('approve:')).length, 2, 'Requests: both cards, with buttons');
  assert.ok(s.some((x) => x.method === 'sendDocument') && s.some((x) => x.method === 'sendPhoto'), 'file card + photo card');
  s = await tapA('admin:history');
  assert.ok(textOf(s).includes('History') && kbOf(s).includes(`admin:detail:${f.o.id}`), 'history lists the orders');
  s = await tapA(`admin:detail:${f.o.id}`);
  assert.ok(s.length && kbOf(s).includes(`approve:${f.o.id}`), 'history → order detail shows the card with Approve / Decline');
  s = await tapA('admin:panel');
  assert.ok(textOf(s).includes('Dashboard'), 'back to the dashboard');
  ok('admin page: dashboard → Requests → History → order detail all show, with buttons');

  // 4. Approve ON the file card: key to the buyer, and the card itself changes.
  s = await tapA(`approve:${f.o.id}`, f.card.id);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', f.o.id).status, 'approved');
  assert.ok(row(env, 'SELECT key FROM customers WHERE machine_id=?', '4cba71e3'), 'license issued');
  assert.ok(OUTBOUND.some((x) => x.id && String(x.body.chat_id) === FILE_BUYER && String(x.body.text || '').includes('AMH-')), 'buyer got the key');
  assert.ok(s.some((x) => x.method === 'editMessageCaption' && String(x.body.caption).includes('Approved')), 'the admin card now says Approved');
  ok('admin page: ✅ Approve on the real card issues the key AND visibly updates the card');

  // 5. Decline ON the photo card: reason picker, then the card changes; buyer told.
  s = await tapA(`reject:${p.o.id}`, p.card.id);
  assert.ok(s.some((x) => x.method === 'editMessageReplyMarkup' && kbOf([x]).includes(`rej:photo:${p.o.id}`)), 'reason buttons appear on the card');
  s = await tapA(`rej:photo:${p.o.id}`, p.card.id);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', p.o.id).status, 'rejected');
  assert.ok(s.some((x) => x.method === 'editMessageCaption' && String(x.body.caption).includes('Declined')), 'the card now says Declined');
  assert.ok(OUTBOUND.some((x) => x.id && String(x.body.chat_id) === PHOTO_BUYER && String(x.body.text || '').includes('Reason')), 'buyer told why');
  s = await tapA(`admin:detail:${p.o.id}`);
  assert.ok(kbOf(s).includes(`approve:${p.o.id}`), 'declined order offers Approve anyway');
  const detailCard = s.find((x) => x.method === 'sendPhoto');
  s = await tapA(`approve:${p.o.id}`, detailCard.id);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', p.o.id).status, 'approved');
  assert.ok(s.some((x) => textOf([x]).includes('Approved')), 'approve-anyway visible');
  ok('admin page: ❌ Decline (reason → buyer told) and ✅ Approve anyway, all on the real cards');

  // 6. Revoke / restore from buttons and commands; /find.
  s = await tapA(`admin:revoke:${f.o.id}`);
  assert.equal(row(env, 'SELECT revoked FROM customers WHERE machine_id=?', '4cba71e3').revoked, 1);
  assert.ok(s.length, 'revoke visible');
  s = await tapA(`admin:unrevoke:${f.o.id}`);
  assert.equal(row(env, 'SELECT revoked FROM customers WHERE machine_id=?', '4cba71e3').revoked, 0);
  s = await sayA('/find 4cba71e3');
  assert.ok(textOf(s).includes('Licensed'), '/find shows the buyer');
  s = await sayA(`/revoke ${f.o.id}`);
  assert.ok(s.length, '/revoke answers');
  s = await sayA(`/unrevoke ${f.o.id}`);
  assert.ok(s.length, '/unrevoke answers');
  ok('admin page: revoke / restore (buttons and commands) and /find');

  // 7. Every other admin screen answers visibly.
  for (const data of ['admin:sales', 'admin:sales-export', 'admin:export', 'admin:ref', 'admin:ref-pay',
    'admin:partners', 'admin:history', 'admin:histp:0', 'admin:queue', 'admin:panel']) {
    s = await tapA(data);
    assert.ok(s.length, `${data} shows something`);
  }
  await tapA('admin:broadcast');
  // Typed with & and <, and a word made bold in Telegram (an entity).
  {
    const from = OUTBOUND.length;
    await post(env, msg(A, { id: A }, { text: 'New: Premiere & After Effects <3 — update now', entities: [{ type: 'bold', offset: 5, length: 8 }] }));
    s = OUTBOUND.slice(from).filter((x) => x.id && String(x.body.chat_id) === String(A));
  }
  assert.ok(textOf(s).includes('New: <b>Premiere</b> &amp; After Effects &lt;3 — update now'), 'preview keeps the words and the bold: ' + textOf(s));
  assert.ok(kbOf(s).includes('bcast-send'), 'broadcast preview has Send');
  const bid = (kbOf(s).match(/bcast-cancel:(\d+)/) || [])[1];
  s = await tapA(`admin:bcast-cancel:${bid}`);
  assert.ok(s.length, 'broadcast cancel visible');
  ok('admin page: Sales, exports, Referrals, Pay rewards, Partners, paging, Broadcast — every screen answers');

  // 8. Nothing refused except the expected photo→file fallback the bot recovered from.
  const refused = REFUSED.slice(refusedBefore).filter((r) => !RECOVERED(r));
  assert.deepEqual(refused.map((r) => `${r.method}: ${r.description} — ${String(r.body.text || r.body.caption || "").slice(0, 160)}`), [], 'no refused Telegram calls');
  ok('admin page: zero calls refused by Telegram in the whole walkthrough');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 23 — simple buying: no Machine ID for the customer');

{
  const { env } = fresh();
  const A = Number(ADMIN_ID);
  const say = (uid, text) => post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid, first_name: 'Abel' }, { text }));
  const tap = (uid, data, messageId) => cb(env, { id: Number(uid), username: 'u' + uid }, data, { chatId: Number(uid), ...(messageId ? { messageId } : {}) });
  const photo = (uid, id) => post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid }, { photo: [{ file_id: id }] }));
  const toUid = (uid) => OUTBOUND.filter((x) => x.id && ['sendMessage', 'editMessageText', 'editMessageCaption'].includes(x.method) && String(x.body.chat_id) === String(uid));
  const allTo = (uid) => toUid(uid).map((x) => x.body.text || x.body.caption || '').join('\n');
  const lastTo = (uid) => toUid(uid).at(-1);
  const kbOf = (m) => JSON.stringify((m && m.body.reply_markup) || {});
  const apiJ = async (path, body, ip = '198.51.100.7') => {
    const r = await api(env, path, { method: 'POST', body, headers: { 'CF-Connecting-IP': ip } });
    return { http: r.status, ...(await r.json()) };
  };
  const approveLatest = async (uid) => {
    const o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', uid);
    await cb(env, { id: A }, `approve:${o.id}`);
    return row(env, 'SELECT * FROM orders WHERE id=?', o.id);
  };

  // A0. 1.94.3: the panel's QR (phone) link ends in _q — the same purchase, counted apart
  {
    const Q = '890000077', QMID = '3f9a1c7e5b2d4099', QN = 'Q7wErTy12345zzzz';
    OUTBOUND.length = 0;
    await say(Q, `/start m_${QMID}_${QN}_q`);
    const tq = lastTo(Q);
    assert.ok(tq.body.text.includes('computer is connected') && tq.body.text.includes('ETB 2,500'), 'the QR link opens the same purchase');
    const f = env.DB.prepare("SELECT event FROM funnel WHERE uid=? ORDER BY id").bind(Q).all().results.map((r) => r.event);
    assert.deepEqual(f.filter((e) => /panel_buy/.test(e)), ['panel_buy_qr', 'panel_buy'], 'counted as the phone way too');
    const fq = row(env, 'SELECT nonce, mid FROM fsm WHERE uid=?', Q);
    assert.ok(fq && fq.nonce === QN && fq.mid === QMID, 'the secret is kept without the _q mark');
    ok('panel Buy by phone (QR, _q): the same purchase, counted apart');
  }

  // A. From the panel's Buy button: nothing to type, the panel activates itself.
  const P = '890000001';
  const PMID = '3f9a1c7e5b2d4086';
  const NONCE = 'Q7wErTy12345abcd';
  OUTBOUND.length = 0;
  await say(P, `/start m_${PMID}_${NONCE}`);
  let t = lastTo(P);
  assert.ok(t.body.text.includes('computer is connected') && t.body.text.includes('ETB 2,500') && t.body.text.includes('After paying you send the screenshot'), 'connected + price + send-the-screenshot');
  assert.ok(!t.body.text.includes('Machine ID') && !kbOf(t).includes('Try free'), 'no Machine ID talk; no trial button for someone who has the panel');
  assert.equal((await apiJ('/api/license', { mid: PMID, nonce: NONCE })).status, 'none', 'nothing before paying');
  await photo(P, 'AgAC-panel');
  let o = row(env, 'SELECT * FROM orders WHERE uid=?', P);
  assert.ok(o && o.machine_id === PMID && o.nonce === NONCE && o.status === 'pending', 'order: that computer + the panel secret');
  assert.ok(allTo(P).includes('activates by itself'), 'buyer told the panel turns on by itself');
  const pendingLic = await apiJ('/api/license', { mid: PMID, nonce: NONCE }, '198.51.100.8');
  assert.ok(pendingLic.status === 'pending' && !pendingLic.key, 'pending: no key yet');
  const wrongLic = await apiJ('/api/license', { mid: PMID, nonce: 'WRONGnonce12345' }, '198.51.100.8');
  assert.ok(wrongLic.status === 'none' && !wrongLic.key, 'wrong secret: nothing');
  o = await approveLatest(P);
  assert.equal(o.status, 'approved');
  assert.ok(allTo(P).includes('activates by itself') && allTo(P).includes('AMH-'), 'key message: activates by itself (key only as fallback)');
  const lic = await apiJ('/api/license', { mid: PMID, nonce: NONCE }, '198.51.100.9');
  assert.equal(lic.status, 'approved');
  assert.equal(lic.key, keyFor(PMID, yearEnd()), 'the panel receives its key (the 1-year key)');
  const noKey = await apiJ('/api/license', { mid: PMID, nonce: 'WRONGnonce12345' }, '198.51.100.9');
  assert.ok(!noKey.key, 'knowing the Machine ID alone never gets the key');
  const v = await apiJ('/api/validate', { mid: PMID, key: lic.key }, '198.51.100.9');
  assert.ok(v.valid === true && v.token, 'that key activates normally (signed lease)');
  ok('simple buying: panel Buy → pay → screenshot → approve → the panel activates ITSELF (secret-protected)');

  // B. From the phone: no Machine ID at all → activation code → redeemed once.
  const F = '890000002';
  OUTBOUND.length = 0;
  await say(F, '/start');
  await tap(F, 'menu:pay');
  await tap(F, 'plan:forever');   // an old button from before the yearly switch: the year
  assert.ok(lastTo(F).body.text.includes('Send the payment screenshot here') && lastTo(F).body.text.includes('1 year (365 days)'), 'pay screen says: send the screenshot here');
  await photo(F, 'AgAC-phone');
  o = row(env, 'SELECT * FROM orders WHERE uid=?', F);
  assert.ok(o && /^code-[a-z2-9]{8}$/.test(o.machine_id), 'phone order books WITHOUT a Machine ID: ' + (o && o.machine_id));
  assert.ok(allTo(F).includes('activation code') && kbOf(lastTo(F)).includes('startapp=dl'), 'told: you get a short code; get the program meanwhile (button)');
  const card = OUTBOUND.find((x) => x.method === 'sendPhoto' && String(x.body.chat_id) === String(A) && String(x.body.caption).includes('Paid from the phone'));
  assert.ok(card, 'admin card says: paid from the phone, approving sends a code');
  o = await approveLatest(F);
  const codeMsg = toUid(F).map((x) => x.body.text || '').find((s) => s.includes('activation code:'));
  const CODE = (/<code>([A-Z2-9]{4}-[A-Z2-9]{4})<\/code>/.exec(codeMsg || '') || [])[1];
  assert.ok(CODE, 'buyer receives a short activation code: ' + CODE);
  assert.ok(!row(env, 'SELECT 1 AS x FROM customers WHERE uid=?', F), 'no license exists until the code is used');
  await tap(F, 'menu:mykey');
  assert.ok(lastTo(F).body.text.includes(CODE) && lastTo(F).body.text.includes('not used yet'), 'My Key shows the unused code');
  const FMID = 'a0b1c2d3e4f50617';
  assert.equal((await apiJ('/api/redeem', { mid: FMID, code: 'ABCD-EFGH' }, '203.0.113.50')).reason, 'not_found', 'a wrong code is refused');
  const red = await apiJ('/api/redeem', { mid: FMID, code: CODE.toLowerCase().replace('-', ' ') }, '203.0.113.50');
  assert.ok(red.ok && red.key === keyFor(FMID, yearEnd()), 'code (any case / spacing) redeems for THIS computer');
  assert.ok((await apiJ('/api/validate', { mid: FMID, key: red.key }, '203.0.113.50')).valid, 'and activates normally');
  assert.equal(row(env, 'SELECT machine_id FROM orders WHERE id=?', o.id).machine_id, FMID, 'order now carries the real computer');
  assert.equal(row(env, 'SELECT machine_id FROM sales WHERE order_id=?', o.id).machine_id, FMID, 'sales ledger too');
  assert.ok(allTo(F).includes('now activated on your computer'), 'buyer told it was activated (security signal)');
  assert.equal((await apiJ('/api/redeem', { mid: 'ffff0000ffff0000', code: CODE }, '203.0.113.51')).reason, 'used', 'one code = one computer');
  assert.ok((await apiJ('/api/redeem', { mid: FMID, code: CODE }, '203.0.113.51')).ok, 'the same computer can redeem again (reinstall)');
  await tap(F, 'menu:mykey');
  assert.ok(lastTo(F).body.text.includes(FMID) && !lastTo(F).body.text.includes('not used yet'), 'My Key now shows the license');
  ok('simple buying: phone buyer pays with NO Machine ID → short code → typed once in the panel → licensed');

  // C. A picture out of the blue asks one question first.
  const R = '890000003';
  OUTBOUND.length = 0;
  await photo(R, 'AgAC-random');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM orders WHERE uid=?', R).n, 0, 'no order yet');
  assert.ok(lastTo(R).body.text.includes('Is this your payment screenshot') && kbOf(lastTo(R)).includes('proof:yes'), 'asked: is this your payment?');
  await tap(R, 'proof:yes');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM orders WHERE uid=?', R).n, 1, '"Yes" books the order');
  const R2 = '890000004';
  await photo(R2, 'AgAC-meme');
  await tap(R2, 'proof:cancel');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM orders WHERE uid=?', R2).n, 0, '"No" books nothing');
  ok('simple buying: an unexpected photo asks "is this your payment?" — Yes books, No does nothing');

  // D. Paid from the phone first, pressed Buy in the panel later: linked.
  const L = '890000005';
  const LMID = '1122334455667788';
  const LN = 'LinkNonce0000001';
  await say(L, '/start');
  await tap(L, 'menu:pay');
  await photo(L, 'AgAC-later');
  assert.ok(row(env, 'SELECT machine_id FROM orders WHERE uid=?', L).machine_id.startsWith('code-'), 'booked as a phone order');
  OUTBOUND.length = 0;
  await say(L, `/start m_${LMID}_${LN}`);
  assert.ok(lastTo(L).body.text.includes('linked') && lastTo(L).body.text.includes('activates itself'), 'told: this computer is linked');
  o = row(env, 'SELECT * FROM orders WHERE uid=?', L);
  assert.ok(o.machine_id === LMID && o.nonce === LN, 'the waiting order now points at the computer');
  await approveLatest(L);
  const lic2 = await apiJ('/api/license', { mid: LMID, nonce: LN }, '198.51.100.20');
  assert.equal(lic2.key, keyFor(LMID, yearEnd()), 'approved → that panel activates itself, no code needed');
  ok('simple buying: paid from the phone, then pressed Buy in the panel → linked → self-activates');

  // E. Revoking a phone order before the code is used; restoring it.
  const V = '890000006';
  await say(V, '/start');
  await tap(V, 'menu:pay');
  await photo(V, 'AgAC-revoke');
  o = await approveLatest(V);
  const VCODE = o.machine_id.slice(5, 9).toUpperCase() + '-' + o.machine_id.slice(9).toUpperCase();
  await say(ADMIN_ID, `/revoke ${o.id}`);
  assert.equal((await apiJ('/api/redeem', { mid: 'abcdefabcdef0123', code: VCODE }, '203.0.113.60')).reason, 'revoked', 'revoked code cannot be used');
  assert.equal(row(env, 'SELECT status FROM sales WHERE order_id=?', o.id).status, 'revoked', 'not counted as revenue');
  await say(ADMIN_ID, `/unrevoke ${o.id}`);
  assert.ok((await apiJ('/api/redeem', { mid: 'abcdefabcdef0123', code: VCODE }, '203.0.113.60')).ok, 'restored code works');
  ok('simple buying: a phone order can be revoked before its code is used, and restored');

  // F. Guessing codes is throttled.
  let throttled = false;
  for (let i = 0; i < 12; i++) {
    const r = await apiJ('/api/redeem', { mid: 'abcdefabcdef9999', code: 'ZZZZ-ZZZ' + 'ABCDEFGHJKLM'[i] }, '203.0.113.99');
    if (r.reason === 'throttled') throttled = true;
  }
  assert.ok(throttled, 'more than 10 tries in 10 minutes from one address are refused');
  ok('simple buying: activation-code guessing is throttled per address');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 24 — security: reused / forwarded screenshots, admin PIN, audit log');

{
  const PIN = '4827';
  const { env } = fresh({ AMH_ADMIN_PIN: PIN });
  const A = Number(ADMIN_ID);
  const say = (uid, text, extra = {}) => post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid }, { text, ...extra }));
  const tap = (uid, data) => cb(env, { id: Number(uid), username: 'u' + uid }, data, { chatId: Number(uid) });
  const toUid = (uid) => OUTBOUND.filter((x) => x.id && ['sendMessage', 'editMessageText', 'editMessageCaption', 'sendPhoto', 'sendDocument'].includes(x.method) && String(x.body.chat_id) === String(uid));
  const allTo = (uid) => toUid(uid).map((x) => x.body.text || x.body.caption || '').join('\n');
  const lastTo = (uid) => toUid(uid).at(-1);
  const buyWith = async (uid, fileId, fileUid, extra = {}) => {
    await say(uid, '/start');
    await tap(uid, 'menu:pay');
    await post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid }, { photo: [{ file_id: fileId, file_unique_id: fileUid }], ...extra }));
    return row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', uid);
  };
  // Unlock once so the money/export parts of the flows below are allowed.
  await say(A, '/unlock ' + PIN);

  // 1. A genuine order, approved.
  const o1 = await buyWith('910000001', 'AgAC-real', 'UNIQ-RECEIPT-1');
  assert.equal(o1.proof_flag, null, 'a fresh screenshot is not flagged');
  await tap(A, `approve:${o1.id}`);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', o1.id).status, 'approved');

  // 2. Someone else sends the SAME receipt image (a re-upload has a new file_id
  //    but the same file_unique_id): flagged, and Approve needs a second tap.
  OUTBOUND.length = 0;
  const o2 = await buyWith('910000002', 'AgAC-copy', 'UNIQ-RECEIPT-1');
  assert.ok(/SAME screenshot/.test(o2.proof_flag) && /DIFFERENT buyer/.test(o2.proof_flag), 'reused receipt flagged: ' + o2.proof_flag);
  assert.ok(allTo(A).includes('SAME screenshot was already used for order #' + o1.id), 'admin card shows the warning');
  assert.ok(!allTo('910000002').includes('SAME'), 'the buyer is not tipped off');
  await tap(A, `approve:${o2.id}`);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', o2.id).status, 'pending', 'first Approve tap on a flagged order does NOT approve');
  assert.ok(lastTo(A).body.text.includes('bank app') && JSON.stringify(lastTo(A).body.reply_markup).includes(`approvef:${o2.id}`), 'asks: is the money really in your bank?');
  await tap(A, `approvef:${o2.id}`);
  assert.equal(row(env, 'SELECT status FROM orders WHERE id=?', o2.id).status, 'approved', 'deliberate second tap approves');
  ok('security: a reused payment screenshot is flagged (even months later) and needs a deliberate second Approve');

  // 3. A forwarded screenshot is flagged; a replacement for the SAME order is not "reuse".
  const o3 = await buyWith('910000003', 'AgAC-fwd', 'UNIQ-FWD', { forward_origin: { type: 'user', date: 1 } });
  assert.ok(/Forwarded/.test(o3.proof_flag), 'forwarded screenshot flagged');
  await post(env, msg(910000003, { id: 910000003 }, { photo: [{ file_id: 'AgAC-own', file_unique_id: 'UNIQ-OWN' }] }));
  assert.equal(row(env, 'SELECT proof_flag FROM orders WHERE id=?', o3.id).proof_flag, null, 'a clean replacement clears the flag');
  await post(env, msg(910000003, { id: 910000003 }, { photo: [{ file_id: 'AgAC-own2', file_unique_id: 'UNIQ-OWN' }] }));
  assert.equal(row(env, 'SELECT proof_flag FROM orders WHERE id=?', o3.id).proof_flag, null, 'the same image again for the same order is fine');
  ok('security: forwarded screenshots are flagged; re-sending your own for the same order is not');

  // 4. Admin PIN: locked by default; money/export/broadcast/bank need /unlock.
  await say(A, '/lock');
  OUTBOUND.length = 0;
  await tap(A, 'admin:export');
  assert.ok(allTo(A).includes('needs your admin PIN') && !allTo(A).includes('Customers ('), 'export blocked while locked');
  await say(A, '/partnerbank NOPE CBE 1000123456789 X');
  assert.ok(lastTo(A).body.text.includes('needs your admin PIN'), '/partnerbank blocked while locked');
  await say(A, `/revoke ${o1.id}`);
  assert.equal(row(env, "SELECT status FROM orders WHERE id=?", o1.id).status, 'approved', '/revoke blocked while locked');
  const dash = (await say(A, '/start'), lastTo(A).body.text);
  assert.ok(dash.includes('PIN on') && dash.includes('locked'), 'dashboard shows the lock state');
  // Unlock deletes the PIN message from the chat.
  OUTBOUND.length = 0;
  const unlockMsg = msg(A, { id: A }, { text: '/unlock ' + PIN });
  await post(env, unlockMsg);
  assert.ok(OUTBOUND.some((x) => x.method === 'deleteMessage' && x.body.message_id === unlockMsg.message.message_id), 'PIN message deleted');
  await tap(A, 'admin:export');
  assert.ok(allTo(A).includes('Customers (') && allTo(A).includes('code-not-used'), 'export works once unlocked, incl. unused activation codes');
  ok('security: money, bank, revoke, broadcast and export actions need the admin PIN; the PIN never stays in the chat');

  // 5. Five wrong PINs lock it for an hour and alert the admins; then even the right PIN waits.
  await say(A, '/lock');
  for (let i = 0; i < 5; i++) await say(A, '/unlock 0000');
  assert.ok(allTo(A).includes('5 wrong admin PINs'), 'admins alerted');
  await say(A, '/unlock ' + PIN);
  assert.ok(lastTo(A).body.text.includes('locked for an hour'), 'right PIN refused during the lockout');
  ok('security: 5 wrong PINs → 1-hour lockout + alert (guessing the PIN is hopeless)');

  // 6. Audit log: who did what, when.
  await say(A, '/audit');
  const log = lastTo(A).body.text;
  for (const want of ['approve · #' + o1.id, 'approve_flagged · #' + o2.id, 'unlock_failed', 'blocked_locked', 'export', 'lock']) {
    assert.ok(log.includes(want), 'audit has ' + want + '\n' + log);
  }
  ok('security: /audit shows every approval, flagged approval, export, lock and failed PIN');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 25 — support: find, move a license to a new computer, free keys, admin help');

{
  const PIN = '5931';
  const { env } = fresh({ AMH_ADMIN_PIN: PIN });
  const A = Number(ADMIN_ID);
  const say = (uid, text) => post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid }, { text }));
  const tap = (uid, data) => cb(env, { id: Number(uid), username: 'u' + uid }, data, { chatId: Number(uid) });
  const toUid = (uid) => OUTBOUND.filter((x) => x.id && ['sendMessage', 'editMessageText', 'editMessageCaption', 'sendPhoto', 'sendDocument'].includes(x.method) && String(x.body.chat_id) === String(uid));
  const allTo = (uid) => toUid(uid).map((x) => x.body.text || x.body.caption || '').join('\n');
  const lastTo = (uid) => toUid(uid).at(-1);
  const kbOf = (m) => JSON.stringify((m && m.body.reply_markup) || {});
  const validate = async (mid, key, ip) => (await api(env, '/api/validate', {
    method: 'POST', body: { mid, key }, headers: { 'CF-Connecting-IP': ip } })).json();

  // A buyer pays from the panel on the OLD computer and is approved.
  const B = '930000001';
  const OLD = '1111aaaa2222bbbb';
  const NEW = '3333cccc4444dddd';
  await say(B, `/start m_${OLD}_Nonce1234567890`);
  await post(env, msg(Number(B), { id: Number(B), username: 'u' + B }, { photo: [{ file_id: 'AgAC-mv', file_unique_id: 'UNIQ-MV' }] }));
  const o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', B);
  await say(A, '/unlock ' + PIN);
  await tap(A, `approve:${o.id}`);
  const oldKey = row(env, 'SELECT key FROM customers WHERE machine_id=?', OLD).key;
  assert.equal((await validate(OLD, oldKey, '203.0.113.1')).valid, true, 'old computer works before the move');

  // 1. Dashboard: Find a customer is on the home screen; Partners (Marketing)
  //    and Commands (Settings) are one section down.
  OUTBOUND.length = 0;
  await say(A, '/start');
  assert.ok(kbOf(lastTo(A)).includes('admin:findask'), 'dashboard has admin:findask');
  await tap(A, 'admin:sec:market');
  assert.ok(kbOf(lastTo(A)).includes('admin:partners'), 'Marketing has admin:partners');
  await tap(A, 'admin:sec:settings');
  assert.ok(kbOf(lastTo(A)).includes('admin:help'), 'Settings has admin:help');
  await tap(A, 'admin:findask');
  assert.ok(lastTo(A).body.text.includes('Send me their Machine ID'), 'find asks for the Machine ID');
  await say(A, OLD.toUpperCase());
  assert.ok(lastTo(A).body.text.includes('Licensed') && kbOf(lastTo(A)).includes(`admin:move:${OLD}`), 'the card offers Move');
  ok('admin: dashboard → 🔍 Find a customer → type the Machine ID → the card, with 🔁 Move');

  // 2. Move from the card: the buyer's new computer works, the old one does not.
  await tap(A, `admin:move:${OLD}`);
  assert.ok(lastTo(A).body.text.includes("NEW computer's Machine ID"), 'asks for the new Machine ID');
  await say(A, 'not an id');
  assert.ok(lastTo(A).body.text.includes('not a Machine ID'), 'a wrong entry is explained, still waiting');
  await say(A, NEW);
  const moved = row(env, 'SELECT * FROM customers WHERE machine_id=?', NEW);
  assert.ok(moved && moved.revoked === 0 && moved.uid === B && moved.status === 'sold', 'new computer licensed for the same buyer');
  assert.equal(row(env, 'SELECT revoked FROM customers WHERE machine_id=?', OLD).revoked, 1, 'old computer revoked');
  assert.equal(moved.key, keyFor(NEW, moved.expiry), 'the new key is a real key for the new computer');
  assert.equal((await validate(NEW, moved.key, '203.0.113.2')).valid, true, 'new computer validates');
  assert.equal((await validate(OLD, oldKey, '203.0.113.3')).valid, false, 'old computer no longer validates');
  assert.ok(allTo(B).includes('moved to your new computer') && allTo(B).includes(moved.key), 'the buyer got the new key in the bot');
  assert.ok(allTo(A).includes('License moved') && allTo(A).includes('buyer got the new key'), 'admin sees it done');
  const sales = env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE status='sold'").first().n;
  assert.equal(sales, 1, 'still exactly one sale (revenue unchanged)');
  assert.equal(row(env, 'SELECT machine_id FROM sales LIMIT 1').machine_id, NEW, 'the sale follows the license');
  ok('admin: 🔁 Move — new computer works, old key dies, buyer gets the key, still one sale');

  // 3. Guard rails: same id, unknown id, a computer that already has a license.
  await say(A, `/move ${NEW} ${NEW}`);
  assert.ok(lastTo(A).body.text.includes('same computer'));
  await say(A, `/move 9999eeee9999eeee ${OLD}`);
  assert.ok(lastTo(A).body.text.includes('No license on'));
  await say(A, `/move ${OLD} 5555ffff5555ffff`);
  assert.ok(lastTo(A).body.text.includes('revoked'), 'cannot move a revoked (already moved) license again');
  // The old card now says where it went; moving twice more warns of sharing.
  await say(A, `/find ${OLD}`);
  assert.ok(lastTo(A).body.text.includes('Moved to') && lastTo(A).body.text.includes(NEW), 'old computer shows where it moved');
  await say(A, `/move ${NEW} 6666aaaa6666aaaa`);
  await say(A, '/move 6666aaaa6666aaaa 7777bbbb7777bbbb');
  assert.ok(lastTo(A).body.text.includes('moved <b>3</b> times'), 'moved 3 times → sharing warning: ' + lastTo(A).body.text);
  ok('admin: move guard rails (same / unknown / already moved) and a warning after 3 moves');

  // 4. The PIN protects moving: locked → nothing changes.
  await say(A, '/lock');
  OUTBOUND.length = 0;
  await say(A, '/move 7777bbbb7777bbbb 8888cccc8888cccc');
  assert.ok(lastTo(A).body.text.includes('needs your admin PIN'), 'locked → PIN asked');
  assert.equal(row(env, 'SELECT revoked FROM customers WHERE machine_id=?', '7777bbbb7777bbbb').revoked, 0, 'nothing moved while locked');
  await tap(A, 'admin:move:7777bbbb7777bbbb');
  assert.ok(lastTo(A).body.text.includes('needs your admin PIN'), 'the Move button is PIN-protected too');
  await say(A, '/unlock ' + PIN);
  ok('admin: moving a license needs the admin PIN');

  // 5. Free key: works in the panel, never counts as a sale, revocable.
  const GIFT = 'abcdef0123456789';
  await say(A, `/givekey ${GIFT} Panda`);
  const g = row(env, 'SELECT * FROM customers WHERE machine_id=?', GIFT);
  assert.ok(g && g.status === 'gift' && g.name === 'Panda' && g.expiry === yearEnd() && g.key === keyFor(GIFT, g.expiry), 'gift key issued: 1 year');
  assert.ok(lastTo(A).body.text.includes(g.key) && lastTo(A).body.text.includes('Not counted as a sale') && lastTo(A).body.text.includes('1 year'));
  assert.equal((await validate(GIFT, g.key, '203.0.113.4')).valid, true, 'gift key validates');
  assert.equal(env.DB.prepare("SELECT COUNT(*) AS n FROM sales").first().n, 1, 'no sale recorded for a gift');
  await say(A, `/givekey ${GIFT} Again`);
  assert.ok(lastTo(A).body.text.includes('already has a license'), 'no double gift');
  await say(A, `/find ${GIFT}`);
  assert.ok(lastTo(A).body.text.includes('free key'), '/find labels it a free key');
  await say(A, `/revoke-mid ${GIFT}`);
  assert.equal((await validate(GIFT, g.key, '203.0.113.5')).valid, false, 'gift key revocable');
  await say(A, '/find 0000111122223333');
  assert.ok(kbOf(lastTo(A)).includes('admin:gift:0000111122223333'), 'unknown computer → Give a free key button');
  await tap(A, 'admin:gift:0000111122223333');
  assert.equal(row(env, 'SELECT status FROM customers WHERE machine_id=?', '0000111122223333').status, 'gift');
  // an ended yearly gift can be given again; /givekey-forever has no end (testers)
  env.DB.prepare("UPDATE customers SET expiry='20200101' WHERE machine_id=?").bind('0000111122223333').run();
  await say(A, '/givekey 0000111122223333 NextYear');
  const g2 = row(env, 'SELECT * FROM customers WHERE machine_id=?', '0000111122223333');
  assert.ok(g2.name === 'NextYear' && g2.expiry === yearEnd(), 'an ended gift: a new year');
  await say(A, '/givekey-forever 1111222233334444 Tester');
  const g3 = row(env, 'SELECT * FROM customers WHERE machine_id=?', '1111222233334444');
  assert.ok(g3.status === 'gift' && g3.expiry === '00000000' && g3.key === keyFor('1111222233334444'), 'forever gift for testers');
  ok('admin: 🎁 free keys (/givekey or button) work, are labelled, never count as sales, and can be revoked');

  // 6. Admin /help is the admin cheat sheet; buyers still get the buyer help.
  await say(A, '/help');
  assert.ok(lastTo(A).body.text.includes('Admin commands') && lastTo(A).body.text.includes('/move'), 'admin /help');
  await say(B, '/help');
  assert.ok(lastTo(B).body.text.includes('How do I buy') && !lastTo(B).body.text.includes('Admin commands'), 'buyer /help unchanged');
  await tap(B, 'admin:move:' + NEW);
  assert.ok(!allTo(B).includes("NEW computer's Machine ID"), 'a buyer cannot use admin buttons');
  // Audit shows moves and gifts, in Ethiopian time.
  await say(A, '/audit');
  const log = lastTo(A).body.text;
  assert.ok(log.includes('Ethiopia time') && log.includes('move · ') && log.includes('givekey · '), 'audit: ' + log);
  ok('admin: /help = command cheat sheet (buyers unchanged); /audit lists moves and gifts in Ethiopian time');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: scenario 26 — customer bot: questions answered, home screen by customer, one reminder');

{
  const { env } = fresh();
  const U = '960000001';
  const say = (text) => post(env, msg(Number(U), { id: Number(U), username: 'c' + U, first_name: 'Sara' }, { text }));
  const tap = (data) => cb(env, { id: Number(U), username: 'c' + U }, data, { chatId: Number(U) });
  const toU = () => OUTBOUND.filter((x) => x.id && ['sendMessage', 'editMessageText'].includes(x.method) && String(x.body.chat_id) === U);
  const last = () => toU().at(-1);
  const txt = () => String(last().body.text || '');
  const kb = () => JSON.stringify(last().body.reply_markup || {});

  // 1. New customer: the offer, with a Questions button; FAQ list and answers.
  await say('/start');
  assert.ok(txt().includes('Welcome') && kb().includes('workers.dev/app') && (kb().match(/"text"/g) || []).length === 1, 'newcomer: a short welcome and one button: Open the app');
  await tap('faq:home');
  for (const k of ['price', 'trial', 'need', 'install', 'when', 'newpc', 'key']) assert.ok(kb().includes('faq:' + k), 'FAQ lists ' + k);
  await tap('faq:need');
  assert.ok(txt().includes('2022+') && txt().includes('Mac') && txt().includes('CapCut') && txt().includes('DaVinci Resolve'), 'requirements answer: Adobe 2022+, Mac, CapCut and DaVinci');
  ok('customer: ❓ Questions — seven answers one tap away');

  // 2. Questions typed in their own words (Amharic, English, Latin-typed Amharic).
  const cases = [['ዋጋው ስንት ነው?', 'ETB 2,500'], ['waga sint new', 'ETB 2,500'], ['is there a free trial?', '20 minutes free'],
    ['እንዴት ልጫን?', 'Window → Extensions'], ['does it work on mac', 'Apple silicon'], ['capcut lay yiseral', 'CapCut or DaVinci Resolve'], ['eske meche new', 'few hours'],
    ['I changed computer', 'move it for free'], ['key aysera', 'Key not working'], ['amesegnalehu', 'welcome']];
  for (const [q, want] of cases) {
    await say(q);
    assert.ok(txt().includes(want), `"${q}" → ${want}\n${txt()}`);
  }
  await say('this is great'); // "hi" inside "this" is not a greeting
  assert.ok(txt().includes('did not get that') && kb().includes('faq:home'), 'unknown → Questions + Ask a person');
  ok('customer: typed questions (Amharic / English / Latin Amharic) get real answers; unknown → Questions + a person');

  // 3. While paying: the question is answered AND the screenshot is still expected.
  await tap('menu:pay');
  await say('mac lay yiseral?');
  assert.ok(txt().includes('2022+') && txt().includes('send the screenshot'), 'answer + screenshot reminder');
  assert.equal(row(env, 'SELECT step FROM fsm WHERE uid=?', U).step, 'photo', 'still waiting for the screenshot');
  await say('selam');
  assert.ok(txt().includes('Waiting for the payment screenshot'), 'a greeting mid-payment just re-asks for the screenshot');

  // 4. Paid and waiting: status in words and on /start; no Pay button.
  await post(env, msg(Number(U), { id: Number(U), username: 'c' + U }, { photo: [{ file_id: 'AgAC-c26', file_unique_id: 'U-c26' }] }));
  const o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', U);
  await say('eske meche new?');
  assert.ok(txt().includes(`Order #${o.id} is being checked`) && txt().includes('in line'), 'status: order + place in line');
  await say('/start');
  assert.ok(txt().includes(`#${o.id}`) && !kb().includes('menu:pay'), 'pending home: status, no Pay');
  ok('customer: mid-payment questions keep the payment going; a waiting buyer sees their place in line');

  // 5. Owner: no sales pitch any more.
  await cb(env, { id: Number(ADMIN_ID) }, 'approve:' + o.id, { chatId: Number(ADMIN_ID) });
  await say('/start');
  assert.ok(txt().includes('You own Amharic Captions Pro') && !kb().includes('menu:pay') && kb().includes('workers.dev/app'), 'owner home: Open the app (key, renewal, gifts are there)');
  await tap('menu:home');
  assert.ok(txt().includes('You own Amharic Captions Pro'), 'Menu button shows the same owner home');
  await say('when do i get my key');
  assert.ok(txt().includes('confirmed') && kb().includes('menu:mykey'), 'owner asking "when" → it is under My Key');
  ok('customer: an owner sees "you own it" + My Key — never the Pay pitch again');

  // 6. One reminder for someone who opened Pay and went quiet.
  const Q = '960000002', P = '960000003';
  for (const uid of [Q, P]) {
    await post(env, msg(Number(uid), { id: Number(uid), username: 'q' + uid }, { text: '/start' }));
    await cb(env, { id: Number(uid) }, 'menu:pay', { chatId: Number(uid) });
  }
  await post(env, msg(Number(P), { id: Number(P), username: 'q' + P }, { photo: [{ file_id: 'AgAC-p', file_unique_id: 'U-p' }] }));
  env.DB.prepare("UPDATE fsm SET updated_at=datetime('now','-5 hours')").run();
  env.DB.prepare("UPDATE fsm SET step='photo'").run();
  const before = OUTBOUND.length;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  const nudges = OUTBOUND.slice(before).filter((x) => String(x.body.text || '').includes('opened the payment page earlier'));
  assert.deepEqual(nudges.map((x) => String(x.body.chat_id)), [Q], 'only the quiet one, not the one who paid');
  assert.ok(JSON.stringify(nudges[0].body.reply_markup).includes('faq:home'), 'reminder offers the answers');
  const again = OUTBOUND.length;
  env.DB.prepare("UPDATE fsm SET updated_at=datetime('now','-5 hours')").run();
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.ok(!OUTBOUND.slice(again).some((x) => String(x.body.text || '').includes('opened the payment page earlier')), 'never twice');
  ok('customer: one friendly reminder (with answers) for a buyer who opened Pay and went quiet — never twice, never after paying');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: customer: "does it work on my phone / CapCut phone" gets its own answer');
{
  const { env } = fresh();
  const U = '960000011';
  const say = (text) => post(env, msg(Number(U), { id: Number(U), username: 'c' + U, first_name: 'Mimi' }, { text }));
  const tap = (data) => cb(env, { id: Number(U), username: 'c' + U }, data, { chatId: Number(U) });
  const toU = () => OUTBOUND.filter((x) => x.id && ['sendMessage', 'editMessageText'].includes(x.method) && String(x.body.chat_id) === U);
  const last = () => toU().at(-1);
  const txt = () => String(last().body.text || '');
  const kb = () => JSON.stringify(last().body.reply_markup || {});

  // This answer's fingerprint — no other answer says it.
  const PHONE_ANS = 'The CapCut phone app cannot import .srt files';

  // 1. A phone word AND an editing word, however it is typed → this answer.
  //    "alsera" ("doesn't work") must not take capcut phone lay alsera.
  for (const q of ['capcut phone lay yiseral?', 'ስልኬ ላይ ይሰራል?', 'does it work on capcut mobile', 'capcut phone lay alsera']) {
    await say(q);
    assert.ok(txt().includes(PHONE_ANS), `"${q}" → the phone answer\n${txt()}`);
    assert.ok(txt().includes('Windows or Mac') && txt().includes('Text → Captions → Import') && txt().includes('20 minutes free'),
      `"${q}" says: runs on a computer, how to import in CapCut, 20 minutes free\n${txt()}`);
    assert.ok(txt().indexOf('መሣሪያው') > -1 && txt().indexOf('መሣሪያው') < txt().indexOf('The tool runs'),
      `"${q}" — Amharic first, English after\n${txt()}`);
    assert.ok(kb().includes('/install'), `"${q}" carries the install button`);
  }
  ok('customer: phone + editing word ("capcut phone lay yiseral" / "ስልኬ ላይ ይሰራል" / "capcut mobile" / "…lay alsera") → computer answer, .srt limit, import steps, 20 free minutes + Install — Amharic first');

  // 2. A phone word or an editing word ALONE is a different question.
  await say('I paid from my phone');
  assert.ok(!txt().includes(PHONE_ANS) && txt().includes('few hours'), `"I paid from my phone" stays the payment question\n${txt()}`);
  await say('I paid with the app on my phone');
  assert.ok(!txt().includes(PHONE_ANS) && txt().includes('few hours'), `payment words veto the phone answer: "I paid with the app on my phone"\n${txt()}`);
  await say('ስልክ ቁጥሬ 0911…');
  assert.ok(!txt().includes(PHONE_ANS) && txt().includes('did not get that'), `a phone number is not the phone question\n${txt()}`);
  await say('hi');
  assert.ok(!txt().includes(PHONE_ANS) && txt().includes('Welcome'), `a greeting is still a greeting\n${txt()}`);
  await say('how much');
  assert.ok(!txt().includes(PHONE_ANS) && txt().includes('ETB 2,500'), `price is still price\n${txt()}`);
  ok('customer: "I paid from my phone" / "I paid with the app on my phone" (payment words veto) / "ስልክ ቁጥሬ 0911…" / "hi" / "how much" never get the phone answer');

  // 3. Mid-payment: the answer comes, AND the screenshot is still the one thing left.
  await tap('menu:pay');
  await say('capcut phone lay alsera');
  assert.ok(txt().includes(PHONE_ANS) && txt().includes('send the screenshot'), 'phone answer + screenshot reminder while paying');
  assert.equal(row(env, 'SELECT step FROM fsm WHERE uid=?', U).step, 'photo', 'still waiting for the screenshot');
  ok('customer: mid-payment the phone answer comes with the usual screenshot reminder — the payment keeps going');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: support group — quiet helper');
{
  const { env } = fresh();
  const G = Number(GROUP);
  const M = { id: 970000001, first_name: 'Abel', username: 'abel_ed' };
  // A message in a forum topic (thread 91), as Telegram sends it.
  const topic = (extra) => msg(G, M, { is_topic_message: true, message_thread_id: 91,
    reply_to_message: { message_id: 91, forum_topic_created: { name: 'Questions' } }, ...extra });
  const since = (n) => OUTBOUND.slice(n);
  const sends = (n) => since(n).filter((x) => x.method === 'sendMessage');
  const dels = (n) => since(n).filter((x) => x.method === 'deleteMessage').map((x) => x.body.message_id);

  // 1. Chatter, error reports and photos get no reply — people answer people.
  let n = OUTBOUND.length;
  for (const t of ['selam all', 'my premiere crashes when I press make captions', 'nice video!']) {
    await post(env, topic({ text: t }));
  }
  await post(env, topic({ photo: [{ file_id: 'AgAC-shot' }], caption: 'this error' }));
  assert.equal(since(n).length, 0, 'the bot stays silent on normal group talk');
  ok('group: chatter, problem reports and screenshots get no bot reply (no "continue in private" spam)');

  // 2. Joins: the service line goes and NO welcome is sent (2026-12-23, owner:
  // one per join filled the read-only group). A welcome left from before goes.
  await env.AMH_KV.put('grp:welcome:' + G, '4242');
  n = OUTBOUND.length;
  const join1 = msg(G, M, { new_chat_members: [{ id: 970000002, first_name: 'Hana' }] });
  await post(env, join1);
  assert.deepEqual(dels(n).sort(), [join1.message.message_id, 4242].sort(), 'join line and the old welcome removed');
  assert.equal(sends(n).length, 0, 'no welcome message');
  assert.equal(await env.AMH_KV.get('grp:welcome:' + G), null, 'old welcome forgotten');
  n = OUTBOUND.length;
  const join2 = msg(G, M, { new_chat_members: [{ id: 970000003, first_name: '<Dawit>' }, { id: 970000004, first_name: 'Lia' }] });
  await post(env, join2);
  assert.deepEqual(dels(n), [join2.message.message_id], 'only the join line removed');
  assert.equal(sends(n).length, 0, 'still no welcome');
  n = OUTBOUND.length;
  const left = msg(G, M, { left_chat_member: { id: 970000003, first_name: 'Dawit' } });
  await post(env, left);
  assert.deepEqual(dels(n), [left.message.message_id]);
  assert.equal(sends(n).length, 0);
  ok('group: joins/leaves lines removed; no welcome message; a welcome left from before is taken down');

  // 3. Secrets: key, Machine ID, activation code (also in a photo caption) are taken down.
  for (const [t, kind] of [
    [`my key ${keyFor('1a2b3c4d5e6f7a8b')} not working`, 'license key'],
    ['machine id is 9f3c2a1b7d6e5f40 help', 'Machine ID'],
    ['id: a1b2c3d4', 'Machine ID'],
    ['my code K7QD-3MXP', 'activation code'],
  ]) {
    n = OUTBOUND.length;
    const m = topic({ text: t });
    await post(env, m);
    assert.deepEqual(dels(n), [m.message.message_id], 'removed: ' + t);
    const warn = sends(n);
    assert.equal(warn.length, 1);
    assert.ok(warn[0].body.text.includes(kind) && warn[0].body.message_thread_id === 91, 'warned in the same topic');
  }
  n = OUTBOUND.length;
  const cap = topic({ photo: [{ file_id: 'AgAC-x' }], caption: 'key AMH-1a2b-3c4d-5e6f-7a8b-0000-0000-1234-5678' });
  await post(env, cap);
  assert.deepEqual(dels(n), [cap.message.message_id], 'caption checked too');
  n = OUTBOUND.length;
  for (const t of ['export as H264-HEVC please', 'call me 0911234567', 'version 20261001', 'deadbeef', 'WELL-DONE']) {
    await post(env, topic({ text: t }));
  }
  assert.equal(since(n).length, 0, 'formats, phone numbers, dates and words are left alone');
  ok('group: a pasted key / Machine ID / activation code (text or caption) is deleted with a warning in the same topic; look-alikes are not');

  // 4. The three common questions: answered once per half hour, as a reply in the topic.
  n = OUTBOUND.length;
  await post(env, topic({ text: 'how much is it?' }));
  let a = sends(n);
  assert.equal(a.length, 1);
  assert.ok(a[0].body.text.includes('@AmharicCaptionsBot') && a[0].body.message_thread_id === 91 && a[0].body.reply_parameters);
  n = OUTBOUND.length;
  await post(env, msg(G, { id: 970000009, first_name: 'Sara' }, { text: 'ዋጋው ስንት ነው?' }));
  assert.equal(sends(n).length, 0, 'same question within 30 min: left to people');
  n = OUTBOUND.length;
  await post(env, topic({ text: 'እንዴት ነው የምጭነው? install' }));
  assert.equal(sends(n).length, 1, 'a different question is answered');
  n = OUTBOUND.length;
  await post(env, msg(G, { id: Number(ADMIN_ID), first_name: 'Owner' }, { text: 'is the free trial 2 captions?' }));
  await post(env, topic({ text: 'free trial is great' }));
  await post(env, topic({ text: 'is there a free trial?', reply_to_message: { message_id: 7, text: 'hi' } }));
  assert.equal(sends(n).length, 0, 'not for admins, not for statements, not inside a reply to someone');
  ok('group: price / free trial / install questions answered once per 30 min in the same topic; admins, statements and replies left alone');

  // 5. /start in the group: the short guide, never prices or accounts; no buy flow starts.
  n = OUTBOUND.length;
  await post(env, msg(G, M, { text: '/start@AmharicCaptionsBot' }));
  assert.equal(sends(n).length, 1);
  assert.ok(!/\d{10,}/.test(sends(n)[0].body.text));
  assert.equal(rows(env, 'SELECT * FROM fsm').length, 0);
  ok('group: /start shows the group guide (no prices, no accounts) and never starts a purchase');
}

{
  // With the group's topic ids configured, topic names are links into the topics.
  const { env } = fresh({ AMH_GROUP_TOPICS: 'discussion:164,windows:75,mac:80,payment:41' });
  const G = Number(GROUP);
  let n = OUTBOUND.length;
  await post(env, msg(G, { id: 970000101, first_name: 'Abel' }, { text: '/start@AmharicCaptionsBot' }));
  const w = OUTBOUND.slice(n).find((x) => x.method === 'sendMessage').body.text;
  for (const id of [164, 75, 80, 41]) assert.ok(w.includes(`https://t.me/c/0000000001/${id}"`), 'link to topic ' + id);
  assert.ok(w.includes('Tap a name'));
  n = OUTBOUND.length;
  await post(env, msg(G, { id: 970000103, first_name: 'Sara' }, { text: 'how do I install it?' }));
  assert.ok(OUTBOUND.slice(n).find((x) => x.method === 'sendMessage').body.text.includes('https://t.me/c/0000000001/75'), 'install answer links the guides');
  ok('group: with AMH_GROUP_TOPICS the group guide and answers link straight into each topic');
}
{
  // A public group: topic links open for anyone, before joining (t.me/<username>/<topic>).
  const { env } = fresh({ AMH_GROUP_TOPICS: 'discussion:164,jobs:131', AMH_GROUP_USERNAME: '@EthioEditingJobs' });
  const n = OUTBOUND.length;
  await post(env, msg(Number(GROUP), { id: 970000201, first_name: 'Abel' }, { text: '/start@AmharicCaptionsBot' }));
  const w = OUTBOUND.slice(n).find((x) => x.method === 'sendMessage').body.text;
  assert.ok(w.includes('https://t.me/EthioEditingJobs/164"') && w.includes('https://t.me/EthioEditingJobs/131"'), 'public topic links');
  assert.ok(!w.includes('t.me/c/'), 'no members-only links');
  ok('group: with AMH_GROUP_USERNAME topic links are public (t.me/<username>/<topic>) and open before joining');
}

{
  // 2026-12-20 (owner): members' spam links are taken down.
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_USERNAME: 'AmharicCaptionsPro' });
  const G = Number(GROUP);
  const M = { id: 970000301, first_name: 'Abel' }, A = { id: 970000302, first_name: 'Sara' }, U = { id: 970000303, first_name: 'Lia' };
  GROUP_STATUS[M.id] = 'member'; GROUP_STATUS[A.id] = 'administrator';
  // text with one link in it, marked the way Telegram marks it
  const link = (l, type = 'url', pre = 'ሰላም 🎬 ') => ({ text: pre + l + ' ok', entities: [{ type, offset: pre.length, length: l.length }] });
  const run = async (who, extra, chat = G) => {
    const n = OUTBOUND.length, m = msg(chat, who, extra);
    await post(env, m);
    const out = OUTBOUND.slice(n);
    return { gone: out.some((x) => x.method === 'deleteMessage' && x.body.message_id === m.message.message_id),
      notes: out.filter((x) => x.method === 'sendMessage' && /I removed a link/.test(x.body.text)).length };
  };
  let notes = 0;
  for (const l of ['https://t.me/othergroup', 't.me/+AbCdEf123', 'telegram.me/xx', 'https://t.me/joinchat/AAAA', 'casino.com', 'casino.com:8080/x',
    'https://bit.ly/3abc', 'https://youtube.com.evil.io/x', 'https://youtube.com@evil.io/', 'https://notyoutube.com/x', 'https://t.me/c/999/5',
    'https://github.com/other/tool', 'tg://resolve?domain=othergroup']) {
    const r = await run(M, link(l));
    assert.ok(r.gone, 'removed: ' + l);
    notes += r.notes;
  }
  assert.equal(notes, 1, 'one notice for a wave of spam, got ' + notes);
  assert.ok((await run(M, link('@FreeCryptoBot', 'mention'))).gone, "another bot's name");
  assert.ok((await run(M, { text: 'click', entities: [{ type: 'text_link', offset: 0, length: 5, url: 'https://casino.com' }] })).gone, 'hidden link');
  assert.ok((await run(M, { photo: [{ file_id: 'AgAC-ad' }], caption: 'bit.ly/x', caption_entities: [{ type: 'url', offset: 0, length: 8 }] })).gone, 'photo caption');
  assert.ok((await run(M, { text: 'win', reply_markup: { inline_keyboard: [[{ text: 'Go', url: 'https://casino.com' }]] } })).gone, 'link button');
  assert.ok((await run({ id: 136817688, first_name: 'Channel' }, { ...link('https://t.me/ads'), sender_chat: { id: -100777 } })).gone, 'posting as a channel');
  ok('group: spam links removed (groups, bots, look-alike hosts, hidden links, captions, buttons); one notice per wave');

  for (const l of ['https://www.youtube.com/watch?v=x', 'https://youtu.be/x', 'https://vm.tiktok.com/x', 'https://drive.google.com/file/d/x',
    'https://t.me/AmharicCaptionsBot?start=dl', 't.me/amhariccaptionspro/12', 'https://t.me/+L-bMfmIRyEo3MDg0', 'https://t.me/c/0000000001/7', 'https://amhariccaption.com/install',
    'https://github.com/kaleb21-19/amharic_caption/releases/latest', 'clip.mov', 'final.zip', 'Premiere.pro']) {
    assert.ok(!(await run(M, link(l))).gone, 'kept: ' + l);
  }
  for (const l of ['@AmharicCaptionsBot', '@abel_ed']) assert.ok(!(await run(M, link(l, 'mention'))).gone, 'kept: ' + l);
  const spam = link('https://t.me/othergroup');
  assert.ok(!(await run(A, spam)).gone, 'a group admin may link');
  assert.ok(!(await run({ id: 1087968824, first_name: 'Group' }, { ...spam, sender_chat: { id: G } })).gone, 'an anonymous admin may link');
  assert.ok(!(await run(U, spam)).gone, 'Telegram cannot say who it is: left alone');
  assert.ok(!(await run(M, spam, -100555)).gone, 'only the support group');
  ok('group: video links, our own links, file names, people and admins are left alone');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 🎁 7 full days and the Genna gift');
{
  const { env } = fresh();
  const A = { id: Number(ADMIN_ID), first_name: 'Owner' };
  const IP = { 'CF-Connecting-IP': '196.188.70.1' };
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).run();
  const call = async (path, body) => (await api(env, path, { method: 'POST', body, headers: IP })).json();
  const state = async (mid) => (await api(env, '/api/trial?v=2&mid=' + mid, { headers: IP })).json();
  const use = (mid, run, seconds) => call('/api/trial/use', { mid, run_id: run, seconds });
  const said = (from, uid) => OUTBOUND.slice(from).filter((x) => /sendMessage|editMessageText/.test(x.method) && String(x.body.chat_id) === String(uid)).map((x) => x.body.text || '').join('\n');
  const g = (mid) => row(env, 'SELECT * FROM trial_grants WHERE machine_id=?', mid);
  const day = (n) => new Date(Date.now() + 3 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);
  const settle = async () => { await q("INSERT INTO settings (key, value) VALUES ('genna_start', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", day(-1)); await q("INSERT INTO settings (key, value) VALUES ('genna_end', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", day(5)); };
  await settle();

  // people from before the switch
  const OLD = 'aaaa000000000001', OLDPC = 'aaaa000000000002', PAID = 'aaaa000000000003', WAIT = 'aaaa000000000004';
  const uO = 973000001, uP = 973000003, uW = 973000004, uN = 973000005;
  const ins = (mid, uid, hf) => q("INSERT INTO trial_grants (machine_id, uid, name, hf, seconds_total, seconds_used, expires_at) VALUES (?,?,?,?,1800,60,datetime('now','-9 days'))", mid, String(uid), 'x', hf);
  await ins(OLD, uO, '0000aaa1'); await ins(OLDPC, 'pc:' + OLDPC, '0000aaa2'); await ins(PAID, uP, '0000aaa3'); await ins(WAIT, uW, '0000aaa4');
  await q("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'p', '00000000', 'K', 'sold', ?)", PAID, String(uP));
  await q("INSERT INTO orders (uid, machine_id, status) VALUES (?, ?, 'pending')", String(uW), WAIT);
  await q("INSERT INTO funnel (uid, event) VALUES (?, 'tg_download')", String(uN));

  // OFF (as deployed): minutes exactly as before, no gift anywhere
  let j = await state('bbbb000000000001');
  assert.ok(j.minutes === 20 && !j.plan && j.starter_minutes === 5, 'switch off: minutes as before');
  assert.equal((await state(OLD)).gift, undefined, 'switch off: no gift');
  assert.equal((await call('/api/trial/gift', { mid: OLD })).opened, false);
  ok('7 days: with the switch off nothing changes');

  let n = OUTBOUND.length;
  await cb(env, A, 'admin:tweekq'); assert.ok(/Switch to 7 full days/.test(said(n, ADMIN_ID)), 'asks first');
  await cb(env, { id: 973999999 }, 'admin:tweek:1');
  assert.ok(!(await state('bbbb000000000001')).plan, 'only the owner can switch');
  await cb(env, A, 'admin:tweek:1');
  n = OUTBOUND.length; await cb(env, A, 'admin:trials'); assert.ok(/7 full days/.test(said(n, ADMIN_ID)));

  // a new computer: no Telegram, the week starts with the first caption
  const M = 'bbbb000000000001';
  j = await state(M);
  assert.ok(j.status === 'none' && j.plan === 'week' && j.week_days === 7 && j.starter_minutes === 0, 'the offer');
  j = await call('/api/trial/request', { mid: M, hf: '0000bbb1', starter: true });
  assert.ok(j.started && j.status === 'active' && j.plan === 'week' && !j.running && j.linked === false && !j.starter && j.link, 'given on the computer');
  assert.equal(g(M).week_start, null, 'not started');
  j = await use(M, 'run-week-000001', 900);
  assert.ok(j.charged && j.seconds === 900 && j.ticket, 'a full 15 minute video');
  assert.ok(j.running && j.days_left === 7, 'the week has started');
  const end0 = g(M).expires_at;
  assert.ok(Math.abs(Date.parse(end0.replace(' ', 'T') + 'Z') - Date.now() - 7 * 86400e3) < 60e3, 'ends 7 days after the first caption');
  // the first caption failed: the clock goes back, the minutes too
  j = await call('/api/trial/refund', { mid: M, run_id: 'run-week-000001' });
  assert.ok(j.refunded && !j.running && g(M).week_start === null && g(M).seconds_used === 0, 'a failed first caption does not start the week');
  await use(M, 'run-week-000002', 600);
  await q("UPDATE trial_grants SET week_start = datetime('now','-3 days'), expires_at = datetime('now','+4 days') WHERE machine_id=?", M);
  const end1 = g(M).expires_at;
  await use(M, 'run-week-000003', 600);
  assert.equal(g(M).expires_at, end1, 'a second video does not move the end');
  assert.equal((await state(M)).days_left, 4);
  // Telegram afterwards: only connects, the end stays
  j = await call('/api/trial/request', { mid: M, hf: '0000bbb1' });
  assert.ok(j.nonce, 'a link to connect Telegram');
  n = OUTBOUND.length;
  await post(env, msg(973000010, { id: 973000010, first_name: 'New' }, { text: '/start t_' + j.nonce }));
  assert.ok(/Telegram is connected/.test(said(n, 973000010)) && g(M).uid === '973000010' && g(M).expires_at === end1, 'connected, same end');
  // reinstall: same computer, no second week
  j = await call('/api/trial/request', { mid: 'bbbb000000000002', hf: '0000bbb1', starter: true });
  assert.ok(!j.started && j.expires === (await state('bbbb000000000002')).expires && !g(M), 'a reinstall takes the same week over');
  // the end
  const M2 = 'bbbb000000000002';
  await q("UPDATE trial_grants SET expires_at = datetime('now','-1 hour') WHERE machine_id=?", M2);
  j = await use(M2, 'run-week-000009', 60);
  assert.ok(!j.charged && j.reason === 'expired' && j.status === 'expired', 'after 7 days: closed');
  assert.equal((await call('/api/trial/gift', { mid: M2 })).opened, false, 'a full week is never followed by the gift');
  // fair limit
  const M3 = 'bbbb000000000003';
  await call('/api/trial/request', { mid: M3, hf: '0000bbb3', starter: true });
  j = await use(M3, 'run-week-000020', 40000);
  assert.ok(j.charged && j.seconds === 36000 && j.seconds_left === 0, 'stops at 10 hours');
  ok('7 days: starts with the first caption, a failed one does not start it, Telegram only connects, one per computer, 10 hour limit');

  // the gift, in the program
  j = await state(OLDPC);
  assert.ok(j.status === 'expired' && j.gift && j.gift.days === 7, 'the program is told about the gift');
  assert.equal((await state(PAID)).status, 'licensed');
  j = await call('/api/trial/gift', { mid: OLDPC });
  assert.ok(j.opened && j.status === 'active' && j.plan === 'week' && !j.gift && g(OLDPC).gift_at, 'opened without Telegram');
  assert.equal((await call('/api/trial/gift', { mid: OLDPC })).opened, false, 'once');
  // the message: preview, count, once each
  n = OUTBOUND.length;
  await cb(env, A, 'admin:genna:send');
  assert.ok(/goes to <b>2<\/b> people/.test(said(n, ADMIN_ID)), 'the old trial user and the one who never started; not the buyer, not the waiting order, not the week user: ' + said(n, ADMIN_ID));
  assert.ok(!said(n, uO), 'nothing is sent by the preview');
  const send = JSON.stringify(OUTBOUND.slice(n)).match(/admin:bcast-send:\d+:genna/)[0];
  n = OUTBOUND.length;
  await cb(env, A, send);
  assert.ok(/Merry Genna/.test(said(n, uO)) && /Merry Genna/.test(said(n, uN)) && !said(n, uP) && !said(n, uW), 'only the right people');
  assert.ok(JSON.stringify(OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === String(uO))).includes('gift:open'), 'with the button');
  n = OUTBOUND.length; await cb(env, A, 'admin:genna:send'); assert.ok(/No one left/.test(said(n, ADMIN_ID)), 'never twice');
  // opened in Telegram on an old version: update first; twice changes nothing
  n = OUTBOUND.length; await cb(env, { id: uO, first_name: 'O' }, 'gift:open');
  assert.ok(/Update first/.test(said(n, uO)) && g(OLD).plan === 'week' && !g(OLD).week_start, 'gift open, update first');
  const e = g(OLD).expires_at;
  await cb(env, { id: uO, first_name: 'O' }, 'gift:open'); assert.equal(g(OLD).expires_at, e, 'a second tap changes nothing');
  n = OUTBOUND.length; await cb(env, { id: uN, first_name: 'N' }, 'gift:open'); assert.ok(/download and install/.test(said(n, uN)), 'never installed: how to start');
  n = OUTBOUND.length; await cb(env, { id: uP, first_name: 'P' }, 'gift:open'); assert.ok(/already have a license/.test(said(n, uP)));
  assert.ok((await use(OLD, 'run-gift-000001', 300)).charged, 'the gift works');
  n = OUTBOUND.length; await cb(env, A, 'admin:genna:show'); assert.ok(/Opened the gift: <b>2<\/b>/.test(said(n, ADMIN_ID)) && /Made captions with it: <b>1<\/b>/.test(said(n, ADMIN_ID)), 'the owner sees the numbers');
  ok('Genna gift: right people only, once each, in Telegram and in the program, update first on an old version');

  // rehearsal (2026-12-26): a short problem while sending never loses a person; a blocked one is not tried again
  {
    const B = 973000050;
    for (let i = 0; i < 5; i++) await q("INSERT INTO funnel (uid, event) VALUES (?, 'start')", String(B + i));
    await q("INSERT INTO settings (key, value) VALUES ('tgfile_win_x64', ?)", JSON.stringify({ file_id: 'F', name: 'amharic-captions-win-x64.zip', size: 1, version: '1.95.71' }));
    n = OUTBOUND.length; await cb(env, A, 'admin:genna:send');
    assert.ok(/First send me the new program files.*v1\.95\.71/.test(said(n, ADMIN_ID)), 'an old Telegram file is named before sending');
    const go = JSON.stringify(OUTBOUND.slice(n)).match(/admin:bcast-send:\d+:genna/)[0];
    const id = Number(go.split(':')[2]);
    const real = globalThis.fetch;
    const mode = { [B]: 429, [B + 1]: 0, [B + 2]: 403 };
    globalThis.fetch = async (u, init) => {
      const to = /sendMessage$/.test(String(u)) ? JSON.parse(init.body).chat_id : null;
      if (to != null && String(to) in mode) { const c = mode[String(to)]; if (!c) throw new Error('network'); return { ok: false, json: async () => ({ ok: false, error_code: c, description: 'x' }) }; }
      return real(u, init);
    };
    const later = () => q("UPDATE broadcast_queue SET claimed_at = datetime('now','-11 minutes') WHERE broadcast_id = ? AND status = 'sending'", id);
    try {
      await cb(env, A, go);
      assert.equal(row(env, 'SELECT status FROM broadcasts WHERE id=?', id).status, 'sending', 'not finished while someone waits');
      delete mode[B]; delete mode[B + 1];
      n = OUTBOUND.length;
      for (let i = 0; i < 2; i++) { await later(); await worker.scheduled({ cron: '* * * * *' }, env); }
    } finally { globalThis.fetch = real; }
    for (const u of [B, B + 1, B + 3, B + 4]) assert.equal(OUTBOUND.filter((x) => String(x.body.chat_id) === String(u) && /Merry Genna/.test(x.body.text || '')).length, 1, 'exactly once: ' + (u - B));
    const b = row(env, 'SELECT status, sent, failed FROM broadcasts WHERE id=?', id);
    assert.ok(b.status === 'done' && b.failed === 1 && b.sent === 4, 'only the one who blocked the bot is missed: ' + JSON.stringify(b));
    // known in Telegram, the program installed but never connected: told to open it; a recent program is not told to update
    n = OUTBOUND.length; await cb(env, { id: B, first_name: 'B' }, 'gift:open'); assert.ok(/Already have the program/.test(said(n, B)));
    const RECENT = 'aaaa00000000000a'; await ins(RECENT, B + 3, '0000aaaa'); await env.AMH_KV.put('beacon:' + RECENT, JSON.stringify({ v: '1.95.110' }));
    n = OUTBOUND.length; await cb(env, { id: B + 3, first_name: 'B' }, 'gift:open'); assert.ok(/gift is open/.test(said(n, B + 3)) && !/Update first/.test(said(n, B + 3)), 'recent: no update step');
    ok('Genna gift rehearsal: a slow Telegram or network loses nobody, blocked is not tried again, the owner is warned about an old program file');
  }

  // switching back: running weeks stay, new computers get minutes
  await cb(env, A, 'admin:tweek:0');
  assert.equal((await state(OLD)).plan, 'week', 'their 7 days stay');
  assert.ok(!(await state('cccc000000000001')).plan && (await state('cccc000000000001')).minutes === 20);
  ok('7 days: one tap goes back to minutes, running weeks are kept');

  // reminders (08:00-21:00 Ethiopian time)
  const hours = Date.prototype.getUTCHours;
  Date.prototype.getUTCHours = () => 23;
  n = OUTBOUND.length;
  await q("UPDATE trial_grants SET week_start = datetime('now','-3 days'), expires_at = datetime('now','+4 days') WHERE machine_id=?", OLD);
  await q("UPDATE trial_runs SET created_at = datetime('now','-3 days','+1 minute') WHERE machine_id=?", OLD);
  await worker.scheduled({ cron: '0 */6 * * *' }, env, {});
  assert.ok(!said(n, uO), 'nobody is woken at night');
  Date.prototype.getUTCHours = () => 10;
  try {
    const cron = () => worker.scheduled({ cron: '0 */6 * * *' }, env, {});
    await q("UPDATE trial_grants SET week_start = datetime('now','-3 days'), expires_at = datetime('now','+4 days') WHERE machine_id=?", OLD);
    await q("UPDATE trial_runs SET created_at = datetime('now','-3 days','+1 minute') WHERE machine_id=?", OLD);
    n = OUTBOUND.length; await cron(); assert.ok(/Did something stop you/.test(said(n, uO)), 'stopped for two days: one offer to help');
    n = OUTBOUND.length; await cron(); assert.ok(!/Did something stop you/.test(said(n, uO)), 'once');
    await q("UPDATE trial_grants SET expires_at = datetime('now','+20 hours') WHERE machine_id=?", OLD);
    n = OUTBOUND.length; await cron(); assert.ok(/Your free days end on/.test(said(n, uO)) && !/free minutes/.test(said(n, uO)), 'the last day');
    await q("UPDATE trial_grants SET expires_at = datetime('now','-1 hour') WHERE machine_id=?", OLD);
    n = OUTBOUND.length; await cron(); assert.ok(/Your free days have ended/.test(said(n, uO)) && !/free trial time has ended/.test(said(n, uO)), 'the end, one message only');
    n = OUTBOUND.length; await cron(); assert.ok(!/free days/.test(said(n, uO)), 'then silence');
    ok('7 days: three messages at most, never about minutes');
  } finally { Date.prototype.getUTCHours = hours; }
}

console.log('\n:: admin — before 1.10.7: trial users who are not licensed');
{
  const { env } = fresh();
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).run();
  await q("INSERT INTO customers (machine_id, key) VALUES ('aaaa1111bbbb2222', 'AMH-x')");
  await q("INSERT INTO trials (machine_id, used) VALUES ('aaaa1111bbbb2222', 2)");          // bought: hidden
  await q("INSERT INTO trials (machine_id, used) VALUES ('cccc3333dddd4444', 2)");          // used both
  await q("INSERT INTO trials (machine_id, used) VALUES ('eeee5555ffff6666', 1)");          // opened Pay
  await q("INSERT INTO trials (machine_id, used) VALUES ('0000777788889999', 0)");          // reserved, never used: hidden
  await q("INSERT INTO trial_uses (run_id, machine_id, used_at) VALUES ('r1', 'eeee5555ffff6666', datetime('now', '+1 minute'))");
  await q("INSERT INTO fsm (uid, step, mid) VALUES ('955500001', 'photo', 'eeee5555ffff6666')");
  const screen = (from) => OUTBOUND.slice(from).filter((x) => /Before 1\.10\.7/.test(String(x.body.text || ''))).pop();
  let n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:trialsold');
  const page = screen(n);
  assert.ok(page, 'trial users screen shown');
  const t = page.body.text;
  assert.ok(t.includes('<b>2</b> computer') && t.includes('Used both free captions: 1'), 'counts exclude licensed and unused');
  assert.ok(t.includes('cccc3333dddd4444') && t.includes('eeee5555ffff6666'));
  assert.ok(!t.includes('aaaa1111bbbb2222') && !t.includes('0000777788889999'), 'licensed / unused not listed');
  assert.ok(t.indexOf('eeee5555ffff6666') < t.indexOf('cccc3333dddd4444'), 'most recent activity first');
  assert.ok(t.includes('tg://user?id=955500001') && t.includes('opened Pay'), 'linked to the Telegram account that opened Pay');
  n = OUTBOUND.length;
  await cb(env, { id: 955500001 }, 'admin:trialsold');
  assert.ok(!screen(n), 'admins only');
  for (let i = 0; i < 12; i++) await q('INSERT INTO trials (machine_id, used) VALUES (?, 1)', 'abab' + String(i).padStart(12, '0'));
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:trialsold');
  assert.ok(JSON.stringify(OUTBOUND.slice(n)).includes('admin:trialsold:10'), 'Load more after 10');
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:trialsold:10');
  assert.ok(/\n11\. /.test(screen(n).body.text), 'second page numbered from 11');
  ok('admin: 🎁 Trial users lists free-trial computers that never bought (newest first, linked to Telegram when known, paged, admins only)');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 1.10.7 free minutes via Telegram');
{
  const { env } = fresh();
  const MID = 'abcdef0123456789';
  const HF = 'a1b2c3d4';
  const IP = { 'CF-Connecting-IP': '196.188.40.1' };
  const reqLink = async (mid, hf, ip = IP) => (await api(env, '/api/trial/request', { method: 'POST', body: { mid, hf }, headers: ip })).json();
  const state = async (mid) => (await api(env, '/api/trial?v=2&mid=' + mid, { headers: IP })).json();
  const use = async (mid, run, seconds) => (await api(env, '/api/trial/use', { method: 'POST', body: { mid, run_id: run, seconds }, headers: IP })).json();
  const said = (from, uid) => OUTBOUND.slice(from).filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(uid)).map((x) => x.body.text || '').join('\n');
  const U1 = 971000001;
  const U2 = 971000002;

  // nothing yet: no free captions without Telegram
  let j = await state(MID);
  assert.equal(j.status, 'none');
  assert.equal(j.minutes, 20, 'default 20 free minutes');
  j = await use(MID, 'run-min-000001', 60);
  assert.equal(j.charged, false);
  assert.equal(j.reason, 'need_telegram');
  assert.equal(j.ticket, undefined);

  // the panel asks for a link, the person opens it in the bot
  j = await reqLink(MID, HF);
  assert.ok(/^[a-z0-9]{16}$/.test(j.nonce) && j.link === 'https://t.me/AmharicCaptionsBot?start=t_' + j.nonce, 'one-time bot link');
  let n = OUTBOUND.length;
  await post(env, msg(U1, { id: U1, username: 'tester1' }, { text: '/start t_' + j.nonce }));
  assert.ok(said(n, U1).includes('20 free minutes are ready'), 'bot confirms the free minutes');
  j = await state(MID);
  assert.equal(j.status, 'active');
  assert.equal(j.seconds_left, 1200);
  assert.equal(row(env, 'SELECT uid FROM trial_grants WHERE machine_id=?', MID).uid, String(U1));

  // charge in seconds; the ticket says how many
  j = await use(MID, 'run-min-000002', 300);
  assert.equal(j.charged, true);
  assert.equal(j.seconds, 300);
  assert.equal(j.seconds_left, 900);
  const tp = j.ticket.split('.');
  assert.equal(tp[0], 't2');
  assert.equal(tp[1], MID);
  assert.equal(tp[4], '300');
  assert.ok(cryptoVerify('sha256', Buffer.from(`trial2|${MID}|run-min-000002|${tp[3]}|300`),
    { key: createPublicKey(SIGNING_KEY), dsaEncoding: 'ieee-p1363' }, Buffer.from(tp[5], 'hex')),
    'ticket signed over trial2|mid|run|until|seconds');
  // the same run again: same answer, not charged twice
  const again = await use(MID, 'run-min-000002', 300);
  assert.equal(again.ticket, j.ticket);
  assert.equal((await state(MID)).seconds_left, 900, 'retry not charged twice');
  // a failed job gives its seconds back (twice at most)
  j = await (await api(env, '/api/trial/refund', { method: 'POST', body: { mid: MID, run_id: 'run-min-000002' }, headers: IP })).json();
  assert.equal(j.refunded, true);
  assert.equal(j.seconds_left, 1200);
  j = await (await api(env, '/api/trial/refund', { method: 'POST', body: { mid: MID, run_id: 'run-min-000002' }, headers: IP })).json();
  assert.equal(j.refunded, false, 'a run is refunded once');
  // a long video: only what is left
  j = await use(MID, 'run-min-000003', 3600);
  assert.equal(j.charged, true);
  assert.equal(j.seconds, 1200, 'a 1-hour video gets the 20 minutes left');
  assert.equal(j.seconds_left, 0);
  assert.ok(said(n, U1).includes('You have used your free minutes'), 'one follow-up message with Buy');
  j = await use(MID, 'run-min-000004', 30);
  assert.equal(j.charged, false);
  assert.equal(j.reason, 'minutes_used');
  ok('free minutes: Telegram link gives 20 min, charged in seconds, signed t2 ticket, idempotent, refund once, follow-up when used up');

  // 1.10.20: the free minutes are valid for 7 days
  const UW = 971000009;
  const MIDW = '3f9a1c7e5b20d847';
  j = await reqLink(MIDW, 'a1b2c3d9', { 'CF-Connecting-IP': '196.188.40.3' });
  n = OUTBOUND.length;
  await post(env, msg(UW, { id: UW, username: 'tester3' }, { text: '/start t_' + j.nonce }));
  const gW = row(env, 'SELECT expires_at FROM trial_grants WHERE machine_id=?', MIDW);
  const days = (Date.parse(gW.expires_at.replace(' ', 'T') + 'Z') - Date.now()) / 86400000;
  assert.ok(days > 6.9 && days < 7.1, 'valid for 7 days: ' + gW.expires_at);
  assert.ok(said(n, UW).includes('Use them by') && !said(n, UW).includes('(7 days)'), 'the bot says until when');
  j = await state(MIDW);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(j.expires), 'the panel gets the last day: ' + j.expires);
  assert.equal(await use(MIDW, 'run-week-000001', 60).then((x) => x.charged), true, 'usable during the week');
  // 1 day before the end, minutes left: one reminder
  env.DB.prepare("UPDATE trial_grants SET expires_at = datetime('now', '+1 day') WHERE machine_id = ?").bind(MIDW).run();
  n = OUTBOUND.length;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.equal(OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === String(UW) && /free minutes — use them by/.test(x.body.text || '')).length, 1, 'one "use them" reminder');
  // the week ends: nothing more is charged; one message with the plans
  env.DB.prepare("UPDATE trial_grants SET expires_at = datetime('now', '-1 hour') WHERE machine_id = ?").bind(MIDW).run();
  j = await state(MIDW);
  assert.equal(j.status, 'expired');
  assert.equal(j.seconds_left, 0);
  j = await use(MIDW, 'run-week-000002', 60);
  assert.equal(j.charged, false);
  assert.equal(j.reason, 'expired');
  n = OUTBOUND.length;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.equal(OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === String(UW) && /Your free trial time has ended/.test(x.body.text || '')).length, 1, 'one "week ended" message');
  // the owner's +minutes gives a fresh week
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgadd:' + MIDW);
  j = await state(MIDW);
  assert.equal(j.status, 'active', 'active again after +minutes');
  ok('free minutes: valid 7 days — the bot says until when, one reminder, nothing charged after, one "week ended" message, +minutes = a fresh week');

  // one per Telegram account, one per computer
  const MID2 = '1111222233334444';
  j = await reqLink(MID2, 'feedf00d');
  n = OUTBOUND.length;
  await post(env, msg(U1, { id: U1 }, { text: '/start t_' + j.nonce }));
  assert.ok(said(n, U1).includes('This Telegram account already had its free minutes'));
  assert.equal(row(env, 'SELECT 1 AS x FROM trial_grants WHERE machine_id=?', MID2), null);
  const MID3 = '5555666677778888';
  const left0 = (await state(MID)).seconds_left;
  j = await reqLink(MID3, HF);           // same computer, new Machine ID (a reinstall)
  // (2026-11) the minutes belong to the computer: the new ID keeps what was left — no link the bot would refuse
  assert.equal(j.status, 'active');
  assert.equal(j.seconds_left, left0, 'the minutes that were left');
  assert.equal(j.nonce, undefined, 'no new link');
  assert.equal(row(env, 'SELECT machine_id FROM trial_grants WHERE hf=?', HF).machine_id, MID3);
  j = await reqLink(MID, HF);
  assert.equal(j.status, 'active', 'a computer with a trial gets its state, no new link');
  assert.equal(j.nonce, undefined);
  n = OUTBOUND.length;
  await post(env, msg(U2, { id: U2 }, { text: '/start t_zzzzzzzzzzzzzzzz' }));
  assert.ok(said(n, U2).includes('This link has expired'));
  ok('free minutes: one per Telegram account and one per computer; unknown links explained');

  // many requests from one internet address in a day -> the owner approves
  let last = null;
  for (let i = 0; i < 11; i++) last = await reqLink('9999' + String(i).padStart(12, '0'), null, { 'CF-Connecting-IP': '196.188.41.9' });
  const FMID = '9999000000000010';
  n = OUTBOUND.length;
  await post(env, msg(U2, { id: U2, username: 'flood' }, { text: '/start t_' + last.nonce }));
  assert.ok(said(n, U2).includes('Request received'));
  const card = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(ADMIN_ID) && /needs your OK/.test(x.body.text || ''));
  assert.ok(card && JSON.stringify(card.body.reply_markup).includes('admin:tgok:' + FMID), 'owner gets Approve / Refuse');
  assert.equal((await state(FMID)).status, 'pending');
  assert.equal((await use(FMID, 'run-min-000010', 60)).charged, false, 'nothing until approved');
  n = OUTBOUND.length;
  await cb(env, { id: 955500001 }, 'admin:tgok:' + FMID);
  assert.equal((await state(FMID)).status, 'pending', 'admins only');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgok:' + FMID);
  assert.equal((await state(FMID)).status, 'active');
  assert.ok(said(n, U2).includes('free minutes are ready'), 'the person is told when approved');
  ok('free minutes: suspicious requests wait for the owner (Approve / Refuse card, admins only)');

  // 1.90.2: one computer asking again and again (several videos in the queue)
  // is ONE computer — not held for the owner's OK (@tujjaar_tg asked 30 times in 3 minutes)
  const QMID = '7777aaaabbbbcccc';
  for (let i = 0; i < 30; i++) await reqLink(QMID, '7a7a0001', { 'CF-Connecting-IP': '196.188.42.7' });
  assert.equal(row(env, "SELECT MAX(flagged) AS f FROM trial_requests WHERE machine_id=?", QMID).f, 0, 'one computer, 30 asks: never flagged');
  ok('free minutes: one computer asking 30 times is not "suspicious"; 11 different computers from one address still are');

  // owner screen + tools
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:trials');
  let scr = OUTBOUND.slice(n).filter((x) => /Free trial — 20 free minutes/.test(String(x.body.text || ''))).pop();
  assert.ok(scr, 'trial screen');
  assert.ok(scr.body.text.includes('@tester1') && scr.body.text.includes('20:00/20:00'), 'names and minutes');
  assert.ok(JSON.stringify(scr.body.reply_markup).includes('admin:tgcard:' + MID), 'one button per person');
  // the person's card: minutes, every free job, actions behind "Are you sure?"
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgcard:' + MID);
  const pcard = OUTBOUND.slice(n).filter((x) => /Free jobs:/.test(String(x.body.text || ''))).pop();
  assert.ok(pcard, 'person card');
  assert.ok(pcard.body.text.includes('@tester1') && pcard.body.text.includes('Free jobs: <b>2</b>'), 'name and number of jobs');
  assert.ok(pcard.body.text.includes('↩ given back (failed)') && pcard.body.text.includes('20:00'), 'each job, refunds marked');
  assert.ok(JSON.stringify(pcard.body.reply_markup).includes('admin:tgq:tgadd:' + MID), '➕ asks first');
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgq:tgadd:' + MID);
  const ask = OUTBOUND.slice(n).filter((x) => /more free minutes\?/.test(String(x.body.text || ''))).pop();
  assert.ok(ask && JSON.stringify(ask.body.reply_markup).includes('"admin:tgadd:' + MID + '"'), 'Are you sure? Yes / No');
  assert.equal((await state(MID)).seconds_left, 0, 'nothing given until Yes');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgadd:' + MID);
  assert.equal((await state(MID)).seconds_left, 1200, '+20 min given');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgblk:' + MID);
  assert.equal((await use(MID, 'run-min-000005', 30)).reason, 'blocked', 'blocked: no more free captions');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgunb:' + MID);
  assert.equal((await use(MID, 'run-min-000006', 30)).charged, true, 'unblocked');

  // 1.69: a computer clock 3 hours ahead (wrong time zone) would make the
  // engine call the ticket "expired" — refused first, nothing charged
  const useAt = async (mid, run, seconds, now) => (await api(env, '/api/trial/use', { method: 'POST', body: { mid, run_id: run, seconds, now }, headers: IP })).json();
  const leftBefore = (await state(MID)).seconds_left;
  j = await useAt(MID, 'run-clock-000001', 60, Math.floor(Date.now() / 1000) + 3 * 3600);
  assert.equal(j.charged, false);
  assert.equal(j.reason, 'clock');
  assert.ok(j.skew > 3 * 3600 - 60 && j.skew < 3 * 3600 + 60, 'how far ahead: ' + j.skew);
  assert.equal(j.ticket, undefined);
  assert.equal((await state(MID)).seconds_left, leftBefore, 'nothing charged');
  assert.equal(row(env, 'SELECT 1 AS x FROM trial_runs WHERE run_id=?', 'run-clock-000001'), null, 'the run is not used up');
  j = await useAt(MID, 'run-clock-000001', 60, Math.floor(Date.now() / 1000) + 20 * 60);
  assert.equal(j.charged, true, 'a little ahead (or the clock fixed) still works');
  j = await useAt(MID, 'run-clock-000002', 60, Math.floor(Date.now() / 1000) - 6 * 3600);
  assert.equal(j.charged, true, 'behind never breaks the ticket');
  ok('free minutes: a computer clock hours ahead is refused before charging (reason clock), a little ahead or behind is fine');

  // 1.69: ✉️ Message on the Trial card — the bot writes to them, their
  // answer comes back to the owner with ✉️ Reply
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgcard:' + MID);
  assert.ok(JSON.stringify(OUTBOUND.slice(n).map((x) => x.body.reply_markup)).includes('admin:tgmsg:' + MID), '✉️ Message on the card');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgmsg:' + MID);
  n = OUTBOUND.length;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: 'Please fix your clock <b>' }));
  assert.ok(said(n, U1).includes('From Amharic Captions Pro support') && said(n, U1).includes('Please fix your clock &lt;b&gt;'), 'they get it, escaped');
  assert.ok(said(n, ADMIN_ID).includes('✅ Sent to'), 'owner told');
  n = OUTBOUND.length;
  await post(env, msg(U1, { id: U1, username: 'tester1' }, { text: 'Thanks, it works now' }));
  const back = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(ADMIN_ID) && /Reply from @tester1/.test(x.body.text || ''));
  assert.ok(back && back.body.text.includes('Thanks, it works now') && JSON.stringify(back.body.reply_markup).includes('admin:tgmsg:' + MID), 'their answer reaches the owner, with ✉️ Reply');
  assert.ok(said(n, U1).includes('Your message was sent to the team'));
  // someone the owner never wrote to: not forwarded
  n = OUTBOUND.length;
  await post(env, msg(U2, { id: U2 }, { text: 'random words here' }));
  assert.ok(!OUTBOUND.slice(n).some((x) => String(x.body.chat_id) === String(ADMIN_ID) && /Reply from/.test(x.body.text || '')), 'only replies are forwarded');
  ok('free minutes: ✉️ Message to a free-trial user from the card; their reply comes back to the owner');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tmin:5');
  assert.equal((await state('0000111122223333')).minutes, 25, 'owner changes the free minutes');
  // 1.94.3: how long they last — 7 → 14 → 30 days, one tap each; back down too
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tdays:1');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tdays:1');
  assert.equal(row(env, "SELECT value FROM settings WHERE key='trial_days'").value, '30', 'free minutes now last 30 days');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tdays:-1');
  assert.equal(row(env, "SELECT value FROM settings WHERE key='trial_days'").value, '14', 'and back to 14');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tdays:-1');
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:ttoggle');
  assert.equal((await state('0000111122223333')).status, 'off', 'free trials OFF');
  j = await reqLink('0000111122223333', 'cafe0001');
  assert.equal(j.status, 'off', 'no link while OFF');
  ok('free minutes: owner screen (names, minutes), +minutes, block / unblock, change minutes, ON / OFF');

  // older panels: 2 free captions only while 1.10.7 is not the published release
  const legacy = async (mid, run) => (await api(env, '/api/trial/use', { method: 'POST', body: { mid, run_id: run }, headers: { 'CF-Connecting-IP': '196.188.42.1' } })).json();
  j = await legacy('7777888899990000', 'run-old-000001');
  assert.equal(j.charged, true, 'old panel works while the latest release is older');
  GH.body = { tag_name: 'v1.10.7' };
  await env.AMH_KV.delete('latest:release');
  j = await legacy('7777888899990000', 'run-old-000002');
  assert.equal(j.charged, false, 'old panels stop once 1.10.7 is published');
  assert.equal(j.reason, 'update');
  j = await (await api(env, '/api/trial?mid=7777888899990001', { headers: { 'CF-Connecting-IP': '196.188.42.2' } })).json();
  assert.equal(j.remaining, 0, 'and see none left');
  GH.body = { tag_name: 'v1.8.0' };
  await env.AMH_KV.delete('latest:release');
  ok('older panels: two free captions only until 1.10.7 is published');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: free minutes: every customer text follows the live setting, not a fixed 20');
{
  const { env } = fresh();
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('trial_free_minutes', '30')").run();
  const U = 973000001;
  const say = (text) => post(env, msg(U, { id: U, username: 'u' + U, first_name: 'Tigist' }, { text }));
  const tap = (data) => cb(env, { id: U, username: 'u' + U }, data, { chatId: U });
  const last = () => OUTBOUND.filter((x) => x.id && ['sendMessage', 'editMessageText'].includes(x.method) && String(x.body.chat_id) === String(U)).at(-1);
  const txt = () => String(last().body.text || '');

  await say('/start');
  assert.ok(txt().includes('30 ደቂቃ በነጻ') && txt().includes('Try 30 minutes free'), 'welcome: the live 30, not the 20 default\n' + txt());
  await tap('faq:trial');
  assert.ok(txt().includes('30 ደቂቃ በነጻ') && txt().includes('try 30 minutes free'), 'FAQ "free trial" answer: live 30\n' + txt());
  await say('capcut phone lay yiseral');
  assert.ok(txt().includes('30 ደቂቃ በነጻ') && txt().includes('Try 30 minutes free'), 'phone FAQ answer: live 30\n' + txt());

  // the quiet-buyer reminder
  await tap('menu:pay');
  env.DB.prepare("UPDATE fsm SET updated_at=datetime('now','-5 hours'), step='photo' WHERE uid=?").bind(String(U)).run();
  let n = OUTBOUND.length;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  const nudge = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(U) && /opened the payment page earlier/.test(x.body.text || ''));
  assert.ok(nudge && nudge.body.text.includes('30 ደቂቃ በነጻ') && nudge.body.text.includes('try 30 minutes free'), 'quiet-buyer reminder: live 30\n' + (nudge && nudge.body.text));

  // the support group's own answer
  const G = Number(GROUP);
  n = OUTBOUND.length;
  await post(env, msg(G, { id: 973000002, first_name: 'Sara' }, { text: 'is there a free trial?' }));
  const grp = OUTBOUND.slice(n).find((x) => x.method === 'sendMessage' && String(x.body.chat_id) === GROUP);
  assert.ok(grp && grp.body.text.includes('30 ደቂቃ በነጻ') && grp.body.text.includes('try 30 minutes free'), 'group FAQ: live 30, not the fixed 20\n' + (grp && grp.body.text));
  ok('free minutes: welcome, FAQ (private chat and phone), quiet-buyer reminder and the group answer all read the live setting (30), never the fixed 20');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: editing jobs feed');
{
  const { env } = fresh({
    AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_TOPICS: 'questions:91,jobs:131', AMH_JOB_CHANNELS: 'chanA, @chanB, bad name!',
  });
  const now = Date.now();
  const iso = (msAgo) => new Date(now - msAgo).toISOString().replace('.000Z', '+00:00');
  const post = (ch, id, text, msAgo = 60000) =>
    `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="${ch}/${id}">` +
    `<div class="tgme_widget_message_text js-message_text" dir="auto">${text}</div>` +
    `<a class="tgme_widget_message_date" href="#"><time datetime="${iso(msAgo)}" class="time">1:00</time></a></div></div>`;
  const VE = 'Video Editor &amp; Motion Graphics<br/><br/>Company: Dagu Digital<br/>Deadline: October 20th, 2026<br/>Salary: Monthly';
  JOB_PAGES.chanA = post('chanA', 9, 'Senior Video Editor<br/>Company: Old Co', 3 * 86400000) +   // older than a day
    post('chanA', 10, 'Accountant<br/>Company: ABC') + post('chanA', 11, VE);
  JOB_PAGES.chanB = post('chanB', 5, VE.replace('&amp;', 'and')) +                                 // same job, other channel
    post('chanB', 6, 'Copy Editor for our magazine<br/>Company: Paper') +
    post('chanB', 7, 'ቪዲዮ ኤዲተር እንፈልጋለን<br/>Company: ሸገር ሚዲያ');
  const tick = () => worker.scheduled({ cron: '* * * * *' }, env);
  const jobPosts = (from) => OUTBOUND.slice(from).filter((x) => x.method === 'sendMessage' && x.body.message_thread_id === 131);

  // Off by default: nothing is fetched or posted.
  let n = OUTBOUND.length;
  await tick();
  assert.equal(JOB_FETCHES.length, 0, 'feed is off until the owner turns it on');
  assert.equal(jobPosts(n).length, 0);

  // The owner turns it on from the dashboard.
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:sec:settings');
  assert.ok(JSON.stringify(OUTBOUND).includes('Jobs feed · ⚪ OFF'));
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:jobs-toggle');
  assert.equal(row(env, "SELECT value FROM settings WHERE key='jobs_feed'").value, '1');
  n = OUTBOUND.length;
  await cb(env, { id: 955500077 }, 'admin:jobs-toggle');
  assert.equal(row(env, "SELECT value FROM settings WHERE key='jobs_feed'").value, '1', 'buyers cannot toggle it');

  // First pass: today's editing jobs only; one job in two channels posted once.
  n = OUTBOUND.length;
  await tick();
  assert.deepEqual(JOB_FETCHES.map((u) => u.split('/').pop()), ['chanA', 'chanB'], 'valid channels only, both read');
  let posted = jobPosts(n);
  assert.equal(posted.length, 2, 'video editor (once) + the Amharic ቪዲዮ ኤዲተር job');
  const card = posted[0].body;
  const btnUrl = (m) => String(m && m.reply_markup && m.reply_markup.inline_keyboard[0][0].url || '');
  assert.equal(String(card.chat_id), GROUP);
  assert.ok(card.text.includes('<b>Video Editor &amp; Motion Graphics</b>') && card.text.includes('🏢 Dagu Digital') &&
    card.text.includes('⏰ October 20th, 2026') && card.text.includes('Source: @chanA') &&
    card.text.includes('Never pay to apply'), 'short card: labelled rows + source + safety line');
  assert.equal(btnUrl(card), 'https://t.me/chanA/11', 'the link to the original is a button under the card');
  assert.ok(posted[1].body.text.includes('ቪዲዮ ኤዲተር') && btnUrl(posted[1].body) === 'https://t.me/chanB/7');
  assert.ok(!JSON.stringify(posted).includes('Old Co') && !JSON.stringify(posted).includes('Accountant') &&
    !JSON.stringify(posted).includes('Copy Editor'), 'no old posts, no other jobs, no copy editors');

  // Next pass: nothing new → nothing posted. A new job → posted once.
  n = OUTBOUND.length;
  await tick();
  assert.equal(jobPosts(n).length, 0, 'never posted twice');
  JOB_PAGES.chanA += post('chanA', 12, 'TikTok Video Editor (Part-time)<br/>Company: Verified Startup');
  n = OUTBOUND.length;
  await tick();
  await tick();
  posted = jobPosts(n);
  assert.equal(posted.length, 1);
  assert.ok(posted[0].body.text.includes('TikTok Video Editor') && btnUrl(posted[0].body) === 'https://t.me/chanA/12');

  // A channel that disappears does not break the others.
  delete JOB_PAGES.chanB;
  JOB_PAGES.chanA += post('chanA', 13, 'Video editor<br/>Company: Next Co');
  n = OUTBOUND.length;
  await tick();
  assert.equal(jobPosts(n).length, 1);

  // Off again: nothing more.
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:jobs-toggle');
  JOB_PAGES.chanA += post('chanA', 14, 'Video editor<br/>Company: Later Co');
  const before = JOB_FETCHES.length;
  n = OUTBOUND.length;
  await tick();
  assert.equal(JOB_FETCHES.length, before);
  assert.equal(jobPosts(n).length, 0);
  ok('jobs feed: off by default; owner toggles it; only today\'s video-editing jobs (English + Amharic), short card + link + safety line, into the jobs topic; no duplicates across channels or passes');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: forum topic inventory');
{
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_TOPICS: 'questions:91,jobs:131' });
  const G = Number(GROUP);
  const member = { id: 970000201, first_name: 'Dani' };

  // A normal post in a topic is the only thing that reveals an id exists.
  await post(env, msg(G, member, { text: 'ሰላም', message_thread_id: 91, is_topic_message: true }));
  // Telegram naming a topic gives the bot the name it cannot get any other way.
  await post(env, msg(G, member, { forum_topic_created: { name: 'Buyers chat', icon_color: 6 }, message_thread_id: 77 }));
  // …and it is told when one closes.
  await post(env, msg(G, member, { forum_topic_closed: { message_thread_id: 77 }, message_thread_id: 77 }));

  let n = OUTBOUND.length;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID), first_name: 'Owner' }, { text: '/topics' }));
  const t = String(OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage').pop().body.text);

  assert.ok(t.includes('<b>1</b>') && t.includes('cannot delete'), 'General is listed and flagged undeletable');
  assert.ok(t.includes('<b>77</b>') && t.includes('Buyers chat') && t.includes('closed to new posts'),
    'a created-then-closed topic keeps its real name and state');
  assert.ok(t.includes('<b>91</b>') && t.includes('seen'), 'a topic someone posted in is marked seen');
  assert.ok(t.includes('<b>131</b>') && t.includes('configured as <code>jobs</code>') && t.includes('never heard from'),
    'a configured but silent topic is not passed off as confirmed');
  assert.ok(t.includes('no API to list'), 'the report says where the list came from');

  // A buyer is never shown the inventory.
  n = OUTBOUND.length;
  await post(env, msg(970000555, { id: 970000555, first_name: 'Buyer' }, { text: '/topics' }));
  const leaked = OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage');
  assert.equal(leaked.length, 1, 'a buyer is told plainly it is admin-only');
  assert.ok(/Admin only/.test(String(leaked[0].body.text)) && !/131/.test(String(leaked[0].body.text)));

  // Close "all chat": Telegram is asked to close thread 1 of the support group.
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:topics-close');
  const closed = OUTBOUND.slice(n).filter((x) => x.method === 'closeForumTopic');
  assert.equal(closed.length, 1, 'closeForumTopic called once');
  assert.equal(String(closed[0].body.chat_id), String(Number(GROUP)), 'on the support group');
  assert.equal(closed[0].body.message_thread_id, 1, 'thread 1 — General, never deleteForumTopic');
  // It now reads as closed, and the button flips to Reopen.
  const after = OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage').pop();
  assert.ok(/closed to new posts/.test(after.body.text), 'the report shows General as closed');
  assert.ok(JSON.stringify(after.body.reply_markup).includes('admin:topics-open'), 'button now offers Reopen');

  // And it reopens.
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:topics-open');
  const opened = OUTBOUND.slice(n).filter((x) => x.method === 'reopenForumTopic');
  assert.equal(opened.length, 1, 'reopenForumTopic called once');
  assert.equal(opened[0].body.message_thread_id, 1);

  // If Telegram refuses (the bot missing "Manage Topics"), say so — never
  // report a close that did not happen.
  FAIL_NEXT = 1;
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:topics-close');
  assert.equal(OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage').length, 0, 'no fresh report after a failed close');
  const told = OUTBOUND.slice(n).filter((x) => x.method === 'answerCallbackQuery' && /Could not close/.test(String(x.body.text)))[0];
  assert.ok(told, 'the refusal is shown to the admin');

  ok('admin: /topics reports the support group topics — General flagged undeletable, observed ids and names, configured-only ids labelled as never heard, and never leaked to buyers');
  ok('admin: close/reopen “all chat” acts on thread 1 (never delete), is reversible, audited, and reports a refusal instead of pretending it worked');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: jobs feed — one job posted in English and Amharic (Afriwork) is posted once');
{
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_TOPICS: 'jobs:131', AMH_JOB_CHANNELS: 'afEn,afAm,ejob' });
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('jobs_feed', '1')").run();
  const at = new Date(Date.now() - 60000).toISOString();
  const page = (ch, id, lines) => `<div data-post="${ch}/${id}"><div class="tgme_widget_message_text js-message_text" dir="auto">` +
    lines.join('<br/>') + `</div><time datetime="${at}"></time></div>`;
  JOB_PAGES.afEn = page('afEn', 104332, ['Job Title: Short-Form Video Editor ( English )', 'Job Type: Remote - Freelance',
    'Work Location: Addis Ababa, Ethiopia', 'Salary/Compensation: Monthly', 'Deadline: October 7th, 2026']);
  JOB_PAGES.afAm = page('afAm', 58433, ['የስራው መጠሪያ: Short-Form Video Editor ( English )', 'የስራው አይነት: ባሉበት የሚሰራ - ፍሪላንስ',
    'የስራው ቦታ: አዲስ አበባ, ኢትዮጲያ', 'ደሞዝ/ክፍያ: ወርሃዊ', 'የማመልከቻ ማብቂያ ቀን: October 7th, 2026']) +
    page('afAm', 58434, ['የስራው መጠሪያ: Video Editor', 'የማመልከቻ ማብቂያ ቀን: October 9th, 2026']);   // a different job
  JOB_PAGES.ejob = page('ejob', 14051, ['MULTIMEDIA ASSISTANT (VIDEOGRAPHER)', 'at OTECH ENGINEERING &amp; TECHNOLOGY SOLUTION',
    'Location: Addis Ababa', 'Deadline: Oct 10, 2026', 'Requirements:', 'at least 2 years of experience']);
  const n = OUTBOUND.length;
  // The feed picks its channels by the clock minute (2 per minute), so one
  // pass per simulated minute — like the real cron — reaches all three.
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    for (let i = 0; i < 3; i++) { await worker.scheduled({ cron: '* * * * *' }, env); clock += 60000; }
  } finally { Date.now = realNow; }
  const cards = OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage' && x.body.message_thread_id === 131)
    .map((x) => x.body.text + JSON.stringify(x.body.reply_markup || ''));
  assert.equal(cards.filter((t) => t.includes('Short-Form Video Editor')).length, 1, 'English + Amharic copy → one card');
  assert.ok(!cards.some((t) => t.includes('የስራው መጠሪያ')), 'the Amharic label is not part of the title');
  assert.ok(cards.some((t) => t.includes('t.me/afAm/58434')), 'a different job with no company is still posted');
  const ej = cards.find((t) => t.includes('MULTIMEDIA ASSISTANT'));
  assert.ok(ej && ej.includes('OTECH ENGINEERING') && !ej.includes('least 2 years'), 'Ethiojobs "at COMPANY" line is the company');
  assert.equal(cards.length, 3);
  ok('jobs feed: Afriwork English/Amharic copies of one job post once; Amharic labels read; Ethiojobs company found');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: jobs feed — the TITLE decides, not the requirements');
{
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_TOPICS: 'jobs:131', AMH_JOB_CHANNELS: 'chanX' });
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('jobs_feed', '1')").run();
  const at = new Date(Date.now() - 60000).toISOString();
  const post = (id, lines) => `<div data-post="chanX/${id}"><div class="tgme_widget_message_text js-message_text" dir="auto">` +
    lines.join('<br/>') + `</div><time datetime="${at}"></time></div>`;
  JOB_PAGES.chanX =
    post(1, ['Job Position: Content Creator', 'FutureX is looking for a creative Content Creator.', 'Requirements:',
      '• Basic video editing or graphic design skills.']) +                                    // posted as "Content Creator"
    post(2, ['GRAPHIC DESIGNER', 'at FG BUSINESS GROUP', 'Requirements:', '• Adobe Premiere and After Effects']) +   // skipped
    post(3, ['Marketing Officer', 'Company: ABC', 'Duties: video editing for social media']) +                   // skipped
    post(4, ['TikTok live ልብስ አስተዋዋቂ', 'Salary: 10000 ETB Monthly']) +                                         // skipped
    post(5, ['Short-Form Video Editor', 'Location: Addis Ababa, Ethiopia Position Type: Freelance']);            // posted
  const n = OUTBOUND.length;
  await worker.scheduled({ cron: '* * * * *' }, env);
  const cards = OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage' && x.body.message_thread_id === 131).map((x) => x.body.text);
  assert.equal(cards.length, 2, 'only the two editing jobs: ' + cards.map((c) => c.split('\n')[0]).join(' | '));
  assert.ok(cards[0].includes('Content Creator') && !cards[0].includes('Basic video editing') && !cards[0].includes('Job Position'),
    'the real title, without its label');
  assert.ok(cards[1].includes('Short-Form Video Editor') && cards[1].includes('Addis Ababa, Ethiopia') && !cards[1].includes('Position Type'),
    'location stops at the next label');
  ok('jobs feed: the job TITLE decides (requirements never do); "Job Position:" label dropped; TikTok sellers and designers skipped');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: the "/" command menu and /support');
{
  const { env } = fresh();
  const tick = () => worker.scheduled({ cron: '* * * * *' }, env);
  const setCmds = (from) => OUTBOUND.slice(from).filter((x) => x.method === 'setMyCommands');
  let n = OUTBOUND.length;
  await tick();
  let sc = setCmds(n);
  assert.equal(sc.length, 1, 'the bot sets its own command list');
  assert.deepEqual(sc[0].body.commands.map((c) => c.command), ['start', 'mykey', 'help'],
    'a short list: home, key, questions — no invite while referrals are off');
  const mb = OUTBOUND.slice(n).find((x) => x.method === 'setChatMenuButton');
  assert.ok(mb && mb.body.menu_button.type === 'web_app' && /workers\.dev\/app$/.test(mb.body.menu_button.web_app.url), 'the Menu button opens the app');
  // 2026-12-23: the first look before START, and the profile line
  const desc = OUTBOUND.slice(n).find((x) => x.method === 'setMyDescription');
  const short = OUTBOUND.slice(n).find((x) => x.method === 'setMyShortDescription');
  assert.ok(desc && desc.body.description.length <= 512 && /አማርኛ ካፕሽን ፕሮ/.test(desc.body.description) &&
    /DaVinci Resolve/.test(desc.body.description) && /START/.test(desc.body.description), 'description set: ' + (desc && desc.body.description));
  assert.ok(short && short.body.short_description.length <= 120 && /CapCut/.test(short.body.short_description), 'short description set');
  const freeNow = /🎁 (\d+) ደቂቃ በነጻ/.exec(desc.body.description);
  assert.ok(freeNow, 'free minutes promised while trials are on');
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('trial_free_minutes', '45') ON CONFLICT(key) DO UPDATE SET value='45'").run();
  n = OUTBOUND.length;
  await tick();
  const d2 = OUTBOUND.slice(n).find((x) => x.method === 'setMyDescription');
  assert.ok(d2 && /🎁 45 ደቂቃ በነጻ/.test(d2.body.description) && /Try 45 minutes free/.test(d2.body.description), 'follows the live free minutes');
  n = OUTBOUND.length;
  await tick();
  assert.equal(setCmds(n).length, 0, 'unchanged list is not sent again');
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('referral_enabled', '1') ON CONFLICT(key) DO UPDATE SET value='1'").run();
  n = OUTBOUND.length;
  await tick();
  sc = setCmds(n);
  assert.ok(sc.length === 1 && sc[0].body.commands.some((c) => c.command === 'invite'), 'referrals ON adds invite');

  // /support: the group and a person, one tap each.
  n = OUTBOUND.length;
  await post(env, msg(970000301, { id: 970000301 }, { text: '/support' }));
  const reply = OUTBOUND.slice(n).find((x) => x.method === 'sendMessage');
  const kb = JSON.stringify(reply.body.reply_markup);
  assert.ok(reply.body.text.includes('Support') && kb.includes('t.me/+') && kb.includes('t.me/AmharicCaptionPro'), '/support: group + person');
  ok('"/" menu: one menu — the Menu button opens the app; a short command list (start, mykey, help; invite only with referrals ON); /support offers the group and a person');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: jobs: public channel mirror + weekly digest');
{
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_TOPICS: 'jobs:131', AMH_JOB_CHANNELS: 'chanP', AMH_JOBS_CHANNEL: '@EthioEditingJobs' });
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('jobs_feed', '1')").run();
  const at = new Date(Date.now() - 60000).toISOString();
  JOB_PAGES.chanP = `<div data-post="chanP/7"><div class="tgme_widget_message_text js-message_text" dir="auto">` +
    `Video Editor<br/>Company: Dagu Digital</div><time datetime="${at}"></time></div>`;
  let n = OUTBOUND.length;
  await worker.scheduled({ cron: '* * * * *' }, env);
  const sends = OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage');
  const toGroup = sends.filter((x) => String(x.body.chat_id) === GROUP);
  const toChan = sends.filter((x) => x.body.chat_id === '@EthioEditingJobs');
  assert.equal(toGroup.length, 1, 'job in the group topic');
  assert.equal(toChan.length, 1, 'same job in the public channel');
  assert.ok(toChan[0].body.text.includes('Video Editor') && JSON.stringify(toChan[0].body.reply_markup).includes('t.me/+'),
    'channel card links into the group');

  // Weekly digest: Monday 09:00 Ethiopian time, once per week, from the jobs ledger.
  for (let i = 0; i < 4; i++) {
    await env.DB.prepare("INSERT INTO jobs_seen (k, source) VALUES (?, ?)").bind('k' + i, (i % 2 ? 'josad_digital' : 'freelance_ethio') + '/' + i).run();
  }
  const realNow = Date.now;
  const monday0600utc = Date.parse('2026-10-05T06:00:00Z');   // Monday 09:00 EAT
  try {
    Date.now = () => monday0600utc - 3 * 86400000;              // a Friday: nothing
    n = OUTBOUND.length;
    await worker.scheduled({ cron: '0 */6 * * *' }, env);
    assert.ok(!OUTBOUND.slice(n).some((x) => /This week in editing jobs/.test(String(x.body.text || ''))), 'not on other days');
    Date.now = () => monday0600utc;
    n = OUTBOUND.length;
    await worker.scheduled({ cron: '0 */6 * * *' }, env);
    const dig = OUTBOUND.slice(n).filter((x) => /This week in editing jobs/.test(String(x.body.text || '')));
    assert.equal(dig.length, 2, 'group + public channel');
    assert.ok(dig[0].body.text.includes('<b>5</b>') && dig[0].body.text.includes('<b>3</b>'), '5 jobs from 3 channels: ' + dig[0].body.text.slice(0, 120));
    assert.ok(JSON.stringify(dig[0].body.reply_markup).includes('t.me/share/url'), 'share button');
    n = OUTBOUND.length;
    Date.now = () => monday0600utc + 6 * 3600 * 1000 - 1;
    await worker.scheduled({ cron: '0 */6 * * *' }, env);
    assert.ok(!OUTBOUND.slice(n).some((x) => /This week in editing jobs/.test(String(x.body.text || ''))), 'once a week');
  } finally { Date.now = realNow; }
  ok('jobs: every card is mirrored to the public jobs channel (with a group button); a Monday-morning weekly digest goes to the group and the channel, once');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: jobs without a public channel: the Editing Jobs topic only');
{
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_TOPICS: 'jobs:131', AMH_GROUP_USERNAME: 'AmharicCaptionsPro' });
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('jobs_feed', '1')").run();
  for (let i = 0; i < 3; i++) {
    await env.DB.prepare("INSERT INTO jobs_seen (k, source) VALUES (?, ?)").bind('q' + i, 'josad_digital/' + i).run();
  }
  const realNow = Date.now;
  try {
    Date.now = () => Date.parse('2026-10-05T06:00:00Z');        // Monday 09:00 EAT
    const n = OUTBOUND.length;
    await worker.scheduled({ cron: '0 */6 * * *' }, env);
    const dig = OUTBOUND.slice(n).filter((x) => /This week in editing jobs/.test(String(x.body.text || '')));
    assert.equal(dig.length, 1, 'group only');
    assert.equal(String(dig[0].body.chat_id), GROUP);
    const kb = JSON.stringify(dig[0].body.reply_markup);
    assert.ok(kb.includes(encodeURIComponent('https://t.me/AmharicCaptionsPro/131')), 'share opens the Editing Jobs topic: ' + kb);
  } finally { Date.now = realNow; }
  ok('jobs without a public channel: the weekly digest goes to the group only and shares the Editing Jobs topic');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: /postjobs: one-time fill of the public jobs channel');
{
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_TOPICS: 'jobs:131', AMH_JOBS_CHANNEL: '@EthioEditingJobs' });
  const embed = (lines) => `<div class="tgme_widget_message_text js-message_text" dir="auto">${lines.join('<br/>')}</div>`;
  JOB_POSTS['freelance_ethio/104332'] = embed(['Job Title: Short-Form Video Editor ( English )', 'Deadline: October 7th, 2026']);
  JOB_POSTS['AfriworkAmharic/58433'] = embed(['የስራው መጠሪያ: Short-Form Video Editor ( English )', 'የማመልከቻ ማብቂያ ቀን: October 7th, 2026']);
  JOB_POSTS['effoyjobs/14160'] = embed(['Job Position: Content Creator', 'Requirements:', '• Basic video editing or graphic design skills.']);
  JOB_POSTS['ethiojobsofficial/14081'] = embed(['GRAPHIC DESIGNER', 'at FG BUSINESS GROUP', 'Requirements:', '• Adobe Premiere']);
  JOB_POSTS['josad_digital/5483'] = embed(['Video editor', 'Company: KEWAN Advertising Plc']);
  for (const src of ['freelance_ethio/104332', 'AfriworkAmharic/58433', 'effoyjobs/14160', 'ethiojobsofficial/14081', 'josad_digital/5483', 'gone_channel/9']) {
    await env.DB.prepare('INSERT INTO jobs_seen (k, source) VALUES (?, ?)').bind('k-' + src, src).run();
  }
  let n = OUTBOUND.length;
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '/postjobs' }));
  assert.ok(!OUTBOUND.slice(n).some((x) => x.body.chat_id === '@EthioEditingJobs'), 'buyers cannot run it');
  n = OUTBOUND.length;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/postjobs' }));
  const chan = OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage' && x.body.chat_id === '@EthioEditingJobs').map((x) => x.body.text);
  assert.deepEqual(chan.map((t) => t.split('\n')[0]), ['🎬 <b>Short-Form Video Editor ( English )</b>', '🎬 <b>Content Creator</b>', '🎬 <b>Video editor</b>'],
    'real jobs only, Amharic copy merged, designer skipped, unreadable skipped');
  const report = OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === ADMIN_ID).pop();
  assert.ok(report.body.text.includes('Posted <b>3</b>') && report.body.text.includes('Skipped 3'));
  n = OUTBOUND.length;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/postjobs' }));
  assert.ok(!OUTBOUND.slice(n).some((x) => x.body.chat_id === '@EthioEditingJobs'), 'runs once');
  ok('/postjobs: admin fills the public jobs channel once with the recent real jobs (re-checked, duplicates merged)');

  // No channel: the same jobs refill the group's Editing Jobs topic, once.
  const t = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_TOPICS: 'jobs:131' }).env;
  for (const src of ['freelance_ethio/104332', 'AfriworkAmharic/58433', 'effoyjobs/14160', 'ethiojobsofficial/14081', 'josad_digital/5483', 'gone_channel/9']) {
    await t.DB.prepare('INSERT INTO jobs_seen (k, source) VALUES (?, ?)').bind('k-' + src, src).run();
  }
  n = OUTBOUND.length;
  await post(t, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/postjobs' }));
  const topic = OUTBOUND.slice(n).filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === GROUP && x.body.message_thread_id === 131);
  assert.deepEqual(topic.map((x) => x.body.text.split('\n')[0]), ['🎬 <b>Short-Form Video Editor ( English )</b>', '🎬 <b>Content Creator</b>', '🎬 <b>Video editor</b>'],
    'topic gets the real jobs only');
  assert.ok(JSON.stringify(topic[2].body.reply_markup).includes('https://t.me/josad_digital/5483'), 'Details button opens the source post');
  assert.ok(OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === ADMIN_ID).pop().body.text.includes('the Editing Jobs topic'));
  n = OUTBOUND.length;
  await post(t, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/postjobs' }));
  assert.ok(!OUTBOUND.slice(n).some((x) => x.body.message_thread_id === 131), 'topic fill runs once');
  ok('/postjobs without a channel: refills the Editing Jobs topic once with the recent real jobs');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: /active: did the customer really activate?');
{
  const { env } = fresh();
  const A = 'cdc507c4db2143e4';
  const B = 'abcdef0123456789';
  await env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, '@D_agi_E', '00000000', 'AMH-k1', 'sold', '1355')").bind(A).run();
  await env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, '@other', '00000000', 'AMH-k2', 'sold', '1356')").bind(B).run();
  await env.DB.prepare("INSERT INTO key_activations (key, ip, mid, n, first_seen, last_seen) VALUES ('AMH-k1', '1.2.3.4', ?, 2, '2026-10-05 08:14:03', '2026-10-05 09:00:00')").bind(A).run();
  await env.DB.prepare("INSERT INTO orders (id, uid, chat_id, username, machine_id, status) VALUES (11, '1355', '1355', 'D_agi_E', ?, 'approved')").bind(A).run();
  await env.DB.prepare("INSERT INTO orders (id, uid, chat_id, username, machine_id, status) VALUES (10, '1357', '1357', 'Yone202', 'code-22c2yp5w', 'approved')").run();
  await env.DB.prepare("INSERT INTO activation_codes (code, order_id, uid, redeemed_mid, redeemed_at) VALUES ('TKSL-4EYX', 11, '1355', ?, '2026-10-05 07:51:06')").bind(A).run();
  await env.DB.prepare("INSERT INTO activation_codes (code, order_id, uid) VALUES ('22C2-YP5W', 10, '1357')").run();
  const ask = async (text, from = ADMIN_ID) => {
    const n = OUTBOUND.length;
    await post(env, msg(Number(from), { id: Number(from) }, { text }));
    return OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === String(from)).map((x) => String(x.body.text || '')).join('\n');
  };
  let r = await ask('/active ' + A);
  assert.ok(r.includes('Activated') && r.includes('10-05 11:14') && r.includes('2 check(s)'), r);
  r = await ask('/active ' + B.toUpperCase());
  assert.ok(r.includes('Not activated yet'), r);
  r = await ask('/active tksl 4eyx'.replace(' 4', '-4'));
  assert.ok(r.includes('TKSL-4EYX') && r.includes('@D_agi_E') && r.includes(A) && r.includes('Activated'), r);
  r = await ask('/active 22C2-YP5W');
  assert.ok(r.includes('Not used yet') && r.includes('@Yone202') && r.includes('1.8.13'), r);
  r = await ask('/active ZZZZ-2222');
  assert.ok(r.includes('No activation code'), r);
  r = await ask('/find ' + A);
  assert.ok(r.includes('Activated') && r.includes('Key:'), '/find card shows activation: ' + r);
  r = await ask('/active ' + A, BUYER);
  assert.ok(!r.includes('Activated'), 'buyers never see it');
  ok('/active MACHINE-ID | CODE: activated or not (Ethiopia time), code used or not with the buyer; /find shows it too; admins only');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 🧭 in the program: anonymous step counts (/api/event, /funnel)');
{
  const { env } = fresh();
  const ev = (e, ip, cc = 'ET', extra = {}) => api(env, '/api/event', {
    method: 'POST', body: Object.assign({ e, h: 'PPRO', os: 'win', v: '1.10.2' }, extra),
    headers: { 'CF-Connecting-IP': ip }, cf: { country: cc } });
  // 5 computers in Ethiopia open it, 3 need the model, 1 download fails, 2 press
  // Make captions, one gets "no clip selected", one makes captions
  for (let i = 1; i <= 5; i++) assert.equal((await ev('open', '196.188.0.' + i)).status, 200);
  for (let i = 1; i <= 3; i++) await ev('model_needed', '196.188.0.' + i);
  await ev('model_dl_start', '196.188.0.1'); await ev('model_dl_fail', '196.188.0.1');
  await ev('run_click', '196.188.0.4'); await ev('run_click', '196.188.0.5');
  await ev('err_no_clip', '196.188.0.4'); await ev('run_ok', '196.188.0.5');
  await ev('open', '20.1.1.1', 'US', { h: 'APP', os: 'mac' });          // a GitHub test Mac
  // 1.38: Studio users say which editor they use
  await ev('editor_capcut', '196.188.0.1', 'ET', { h: 'APP' }); await ev('editor_capcut', '196.188.0.2', 'ET', { h: 'APP' });
  await ev('editor_davinci', '196.188.0.3', 'ET', { h: 'APP' });
  // nothing identifying is stored, only daily totals
  const cols = rows(env, "SELECT name FROM pragma_table_info('events_daily')").map((r) => r.name).sort();
  assert.deepEqual(cols, ['cc', 'day', 'e', 'host', 'n', 'os', 'v'], 'no machine id / ip column');
  const open = rows(env, "SELECT SUM(n) AS n FROM events_daily WHERE e='open' AND cc='ET'")[0].n;
  assert.equal(open, 5, '5 opens counted');
  // junk is refused, a flood from one address is not counted twice
  assert.equal((await ev('drop_tables', '1.1.1.1')).status, 400, 'unknown step refused');
  assert.equal((await ev('open', '1.1.1.2', 'ET', { h: 'XX' })).status, 400, 'unknown app refused');
  assert.equal((await ev('open', '1.1.1.3', 'ET', { v: '1.10.2; DROP' })).status, 400, 'bad version refused');
  await ev('run_click', '196.188.0.4');
  assert.equal(rows(env, "SELECT SUM(n) AS n FROM events_daily WHERE e='run_click'")[0].n, 2, 'same address + step within 20 s not double counted');
  ok('/api/event: fixed steps only, daily totals with country, no machine id or IP, flood-safe');

  const ask = async (text) => {
    const n = OUTBOUND.length;
    await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text }));
    return OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === String(ADMIN_ID)).map((x) => String(x.body.text || '')).join('\n');
  };
  const r = await ask('/funnel');
  assert.ok(r.includes('In the program') && r.includes('Opened: <b>5</b>'), r);
  assert.ok(r.includes('Needed the model download: 3') && r.includes('failed: 1'), r);
  assert.ok(r.includes('Pressed “Make captions”: <b>2</b>') && r.includes('no clip selected: 1'), r);
  assert.ok(r.includes('Captions made: <b>1</b>') && r.includes('opened 1'), 'test machines abroad shown apart: ' + r);
  assert.ok(r.includes('Their editor: CapCut 2 · DaVinci 1'), 'which editors they use: ' + r);
  const r30 = await ask('/funnel 30');
  assert.ok(r30.includes('last 30 days'), r30);
  const nAdmin = OUTBOUND.length;
  await post(env, msg(Number(BUYER), { id: Number(BUYER) }, { text: '/funnel' }));
  assert.ok(!OUTBOUND.slice(nAdmin).some((x) => String(x.body.text || '').includes('In the program')), 'buyers never see it');
  ok('/funnel and 🧭 In the program: opened → model → pressed → errors → captions, Ethiopia only, admins only');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: free captions per computer: a new Machine ID on the same computer gets none');
{
  const { env } = fresh();
  const use = async (mid, hf, ip, run) => (await api(env, '/api/trial/use', {
    method: 'POST', body: Object.assign({ mid, run_id: run }, hf ? { hf } : {}), headers: { 'CF-Connecting-IP': ip } })).json();
  const HF = 'c0ffee11';
  let j = await use('1111aaaa1111aaaa', HF, '196.188.5.1', 'run-reset-000001');
  assert.equal(j.charged, true, '1st free caption');
  j = await use('1111aaaa1111aaaa', HF, '196.188.5.1', 'run-reset-000002');
  assert.equal(j.charged, true, '2nd free caption');
  // the machine file is deleted -> new Machine ID, same computer
  j = await use('2222bbbb2222bbbb', HF, '196.188.5.1', 'run-reset-000003');
  assert.equal(j.charged, false, 'a new Machine ID on the same computer gets no free caption');
  assert.equal(j.remaining, 0);
  assert.equal(j.ticket, undefined, 'and no engine ticket');
  const g = await (await api(env, '/api/trial?mid=2222bbbb2222bbbb&hf=' + HF, { headers: { 'CF-Connecting-IP': '196.188.5.9' } })).json();
  assert.equal(g.remaining, 0, 'its status says none left (the panel shows Buy, not "2 free")');
  // a computer that used ONE keeps its second under a new Machine ID
  j = await use('3333cccc3333cccc', 'beef0002', '196.188.6.1', 'run-reset-000004');
  j = await use('4444dddd4444dddd', 'beef0002', '196.188.6.1', 'run-reset-000005');
  assert.equal(j.charged, true, 'a reinstall keeps the unused free caption');
  j = await use('5555eeee5555eeee', 'beef0002', '196.188.6.1', 'run-reset-000006');
  assert.equal(j.charged, false, '...but never more than two per computer');
  // a different computer on the same internet address is not affected
  j = await use('6666ffff6666ffff', 'feed0003', '196.188.5.1', 'run-reset-000007');
  assert.equal(j.charged, true, 'another computer behind the same address still gets its free captions');
  // older panels (no fingerprint) behave as before
  j = await use('7777aaaa7777aaaa', null, '196.188.7.1', 'run-reset-000008');
  assert.equal(j.charged, true, 'no fingerprint -> old per-Machine-ID rule');
  ok('free captions: two per computer — deleting the machine file does not give new ones; other computers unaffected');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 1.10.11 problem report from the program');
{
  const { env } = fresh();
  const MID = 'feed0000beef1111';
  env.DB.prepare("INSERT INTO trial_grants (machine_id, uid, name, seconds_total, seconds_used) VALUES (?, '972000001', '@reporter', 1200, 0)").bind(MID).run();
  const send = (body, ip = '196.188.50.1') => api(env, '/api/report', { method: 'POST', body, headers: { 'CF-Connecting-IP': ip } });
  let n = OUTBOUND.length;
  let r = await send({
    mid: MID, v: '1.10.11', host: 'APP', sys: { platform: 'win32', release: '10.0.26200', arch: 'x64', ram_gb: 3.9, free_gb: 0.4, cpus: 4 },
    licensed: false, trial: 'active 20:00 left', step: 'err_memory', error: 'worker exited <b>boom</b>',
    tail: ['MemoryError: bad_alloc'], log: ['Transcribing…', 'ERROR: worker exited'],
  });
  assert.equal(r.status, 200);
  const msgOut = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(ADMIN_ID) && /Problem report/.test(x.body.text || ''));
  assert.ok(msgOut, 'the owner gets the report');
  const t = msgOut.body.text;
  assert.ok(t.includes(MID) && t.includes('v1.10.11') && t.includes('RAM 3.9 GB (free 0.4)') && t.includes('4 CPU'), 'version + system');
  assert.ok(t.includes('@reporter') && t.includes('err_memory') && t.includes('MemoryError: bad_alloc') && t.includes('ERROR: worker exited'), 'who, the error, engine lines, log');
  assert.ok(t.includes('&lt;b&gt;boom&lt;/b&gt;') && !t.includes('<b>boom'), 'everything the program sent is escaped');
  assert.ok(JSON.stringify(msgOut.body.reply_markup).includes('admin:tgcardn:' + MID), 'button to their trial card');
  // 1.94.7: the card comes as a NEW message — the report (its error text) stays
  const nc = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgcardn:' + MID, { messageId: 777 });
  assert.ok(!OUTBOUND.slice(nc).some((x) => x.method === 'editMessageText'), 'the report is not replaced');
  assert.ok(OUTBOUND.slice(nc).some((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(ADMIN_ID) && (x.body.text || '').includes(MID)), 'the card is a new message');
  r = await send({ mid: 'not-a-mid' });
  assert.equal(r.status, 400);
  for (let i = 0; i < 3; i++) await send({ mid: MID }, '196.188.50.' + (10 + i));
  r = await send({ mid: MID }, '196.188.50.20');
  assert.equal(r.status, 429, 'a few reports per computer per day');
  ok('problem report: the owner gets error + engine lines + log + system (escaped), trial-card button, limited per computer');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 1.10.12 plans: 1 month · 2 months · Forever, renewal, upgrade, reminders');
{
  const { env } = fresh();
  const A = Number(ADMIN_ID);
  const B = '973000001';
  const MID = '3f9a1c7e5b20d846';
  const say = (uid, text) => post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid, first_name: 'Abel' }, { text }));
  const tap = (uid, data) => cb(env, { id: Number(uid), username: 'u' + uid }, data, { chatId: Number(uid) });
  const photo = (uid, id) => post(env, msg(Number(uid), { id: Number(uid), username: 'u' + uid }, { photo: [{ file_id: id }] }));
  const toUid = (uid) => OUTBOUND.filter((x) => x.id && ['sendMessage', 'editMessageText', 'editMessageCaption'].includes(x.method) && String(x.body.chat_id) === String(uid));
  const lastTo = (uid) => toUid(uid).at(-1);
  const kbOf = (m) => JSON.stringify((m && m.body.reply_markup) || {});
  const approveLatest = async () => {
    const o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', B);
    await cb(env, { id: A }, `approve:${o.id}`);
    return row(env, 'SELECT * FROM orders WHERE id=?', o.id);
  };
  const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
  const eat = new Date(Date.now() + 3 * 3600 * 1000);
  const today = new Date(Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate()));
  const plusDays = (base, n) => ymd(new Date(base.getTime() + n * 86400000));
  const fromYmd = (e) => new Date(Date.UTC(+e.slice(0, 4), +e.slice(4, 6) - 1, +e.slice(6, 8)));

  // 1 month from the panel's Buy
  await say(B, `/start m_${MID}_Nonce1234567890`);
  let t = lastTo(B);
  assert.ok(t.body.text.includes('ETB 2,500') && kbOf(t).includes('plan:m1') && kbOf(t).includes('plan:m3') && !kbOf(t).includes('plan:m2'), '1 year shown first, 1 and 3 months one tap away; 2 months not offered');
  await tap(B, 'plan:m1');
  t = lastTo(B);
  assert.ok(t.body.text.includes('ETB 500') && t.body.text.includes('30 days from confirmation'), '1 month: ETB 500, 30 days');
  assert.ok(kbOf(t).includes('plan:menu') && kbOf(t).includes('pay:proof'), 'can change the plan; can pay');
  await tap(B, 'plan:menu');
  assert.ok(lastTo(B).body.text.includes('Choose a plan'), 'Change plan -> back to the plan menu');
  await tap(B, 'plan:m1');
  let n = OUTBOUND.length;
  await photo(B, 'AgAC-plan-m1');
  let o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', B);
  assert.ok(o.plan === 'm1' && o.amount_etb === 500 && o.machine_id === MID, 'order: 1 month, ETB 500');
  const card = OUTBOUND.slice(n).find((x) => x.method === 'sendPhoto' && String(x.body.chat_id) === String(A));
  assert.ok(card && card.body.caption.includes('Plan: <b>1 ወር / 1 month</b>') && card.body.caption.includes('ETB 500'), 'owner sees the plan and the amount to expect');
  o = await approveLatest();
  const exp1 = plusDays(today, 30);
  let c = row(env, 'SELECT * FROM customers WHERE machine_id=?', MID);
  assert.equal(c.expiry, exp1, 'the key ends 30 days after approval');
  assert.equal(c.key, keyFor(MID, exp1), 'and carries that end date');
  assert.equal(row(env, 'SELECT plan, amount_etb FROM sales WHERE order_id=?', o.id).plan, 'm1');
  const again = await cb(env, { id: A }, `approve:${o.id}`);
  assert.equal(row(env, 'SELECT expiry FROM customers WHERE machine_id=?', MID).expiry, exp1, 'a repeated Approve never extends twice');
  ok('plans: 1 month from the panel → ETB 500 → key that ends in 30 days (once)');

  // renewal: 3 months added to the current end
  await say(B, `/start m_${MID}_Nonce1234567891`);
  assert.ok(!lastTo(B).body.text.includes('already has a license'), 'a timed license can renew');
  await tap(B, 'plan:m2');
  assert.ok(lastTo(B).body.text.includes('Choose a plan') && !lastTo(B).body.text.includes('ETB 900'), 'a 2-months button in an old message: the plan menu');
  await tap(B, 'plan:m3');
  assert.ok(lastTo(B).body.text.includes('ETB 1,200') && lastTo(B).body.text.includes('90 days from confirmation'));
  await photo(B, 'AgAC-plan-m3');
  o = await approveLatest();
  const exp2 = plusDays(fromYmd(exp1), 90 + 7);   // + the early renewal bonus (still active)
  c = row(env, 'SELECT * FROM customers WHERE machine_id=?', MID);
  assert.ok(o.plan === 'm3' && o.amount_etb === 1200 && c.expiry === exp2 && c.key === keyFor(MID, exp2), 'renewal adds 90 days (+7 early bonus) to the current end');
  ok('plans: renewing adds to the current end date');

  // reminder 3 days before the end: once, with Renew / Forever
  env.DB.prepare('UPDATE customers SET expiry=?, key=? WHERE machine_id=?').bind(plusDays(today, 2), keyFor(MID, plusDays(today, 2)), MID).run();
  n = OUTBOUND.length;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  let rem = OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === B && /Your license ends on/.test(x.body.text || ''));
  assert.equal(rem.length, 1, 'one reminder');
  assert.ok(kbOf(rem[0]).includes('renew:m1:' + MID) && kbOf(rem[0]).includes('renew:y1:' + MID) && rem[0].body.text.includes(ymd(new Date(today.getTime() + 86400000)).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3')), 'Renew / Forever buttons, the last day');
  n = OUTBOUND.length;
  await worker.scheduled({ cron: '0 */6 * * *' }, env);
  assert.equal(OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === B && /license ends/.test(x.body.text || '')).length, 0, 'never twice');
  // only the license's own account can use Renew
  await tap('973000099', 'renew:m1:' + MID);
  assert.ok(lastTo('973000099').body.text.includes('not bought with this Telegram account'));
  ok('plans: one reminder 3 days before the end, Renew / Forever buttons, only for the owner of that license');

  // upgrade to the year: the LATEST months payment (not all of them) is deducted, for 14 days
  env.DB.prepare("UPDATE sales SET sold_at=datetime('now','-40 days') WHERE machine_id=? AND plan='m1'").bind(MID).run();
  env.DB.prepare("UPDATE sales SET sold_at=datetime('now','-13 days') WHERE machine_id=? AND plan='m3'").bind(MID).run();
  // months bought before the rule: every payment still counts, for 30 days
  env.AMH_PLAN_RULES_FROM = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  await tap(B, 'renew:y1:' + MID);
  assert.ok(lastTo(B).body.text.includes('ETB 800'), 'old customer, notice period: 500 + 1,200 deducted');
  env.AMH_PLAN_RULES_FROM = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
  env.DB.prepare("UPDATE sales SET sold_at=datetime('now','-20 days') WHERE machine_id=? AND plan='m3'").bind(MID).run();
  await tap(B, 'renew:y1:' + MID);
  assert.ok(lastTo(B).body.text.includes('ETB 800'), 'still the notice period 10 days later');
  env.AMH_PLAN_RULES_FROM = '2020-01-01';
  await tap(B, 'renew:y1:' + MID);
  t = lastTo(B);
  assert.ok(t.body.text.includes('ETB 2,500') && !t.body.text.includes('deducted'), 'the new rule, 20 days after paying: the full price');
  env.DB.prepare("UPDATE sales SET sold_at=datetime('now','-13 days') WHERE machine_id=? AND plan='m3'").bind(MID).run();
  await tap(B, 'renew:y1:' + MID);
  t = lastTo(B);
  assert.ok(t.body.text.includes('ETB 1,300') && t.body.text.includes('already paid is deducted'), '1 year, 13 days after 3 months → ETB 1,300 (the older month is not deducted)');
  ok('plans: the year deducts only the latest months payment, for 14 days; older customers keep the old rule 30 days');
  await photo(B, 'AgAC-plan-up');
  o = await approveLatest();
  c = row(env, 'SELECT * FROM customers WHERE machine_id=?', MID);
  const expY = plusDays(today, 365);
  assert.ok(o.plan === 'y1' && o.amount_etb === 1300 && c.expiry === expY && c.key === keyFor(MID, expY), 'upgrade: ETB 1,300, a key for 365 days from today');
  // renewing the year: full price (the months were before it), added to the end
  await say(B, `/start m_${MID}_Nonce1234567892`);
  assert.ok(!lastTo(B).body.text.includes('already has a license'), 'a yearly license can renew');
  await tap(B, 'plan:y1');
  t = lastTo(B);
  assert.ok(t.body.text.includes('ETB 2,500') && !t.body.text.includes('deducted'), 'renewing the year: ETB 2,500, nothing deducted');
  await photo(B, 'AgAC-plan-y2');
  o = await approveLatest();
  c = row(env, 'SELECT * FROM customers WHERE machine_id=?', MID);
  const expY2 = plusDays(fromYmd(expY), 365 + 7);   // + the early renewal bonus
  assert.ok(o.plan === 'y1' && o.amount_etb === 2500 && c.expiry === expY2 && c.key === keyFor(MID, expY2), 'the renewal adds 365 days to the current end');
  ok('plans: upgrade to the year pays only the difference; renewing the year is ETB 2,500 added to the end');

  // a Forever license sold before the switch stays forever: no more purchases
  const FM = '3f9a1c7e5b20d847';
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, '@old', '00000000', ?, 'sold', ?)").bind(FM, keyFor(FM), B).run();
  await say(B, `/start m_${FM}_Nonce1234567893`);
  assert.ok(lastTo(B).body.text.includes('already has a license'), 'an old Forever license: nothing to buy');
  ok('plans: Forever licenses sold before the yearly switch stay forever');

  // /setplan: the year approved by mistake for ETB 500 -> 1 month; the panel takes the new key
  const SM = '3f9a1c7e5b20d848';
  await say(B, `/start m_${SM}_Nonce1234567894`);
  await tap(B, 'plan:y1');
  await photo(B, 'AgAC-plan-wrong');
  o = await approveLatest();
  c = row(env, 'SELECT * FROM customers WHERE machine_id=?', SM);
  const oldKey = c.key;
  assert.ok(o.plan === 'y1' && c.expiry === plusDays(today, 365), 'approved as the year');
  n = OUTBOUND.length;
  await say(String(A), `/setplan ${o.id} m1`);
  c = row(env, 'SELECT * FROM customers WHERE machine_id=?', SM);
  const oo = row(env, 'SELECT * FROM orders WHERE id=?', o.id);
  const sale = row(env, 'SELECT plan, amount_etb FROM sales WHERE order_id=?', o.id);
  assert.ok(c.expiry === plusDays(today, 30) && c.key === keyFor(SM, c.expiry), '1 month from the approval: ' + c.expiry);
  assert.ok(oo.plan === 'm1' && oo.amount_etb === 500 && oo.expiry === c.expiry, 'the order says 1 month, ETB 500');
  assert.ok(sale.plan === 'm1' && sale.amount_etb === 500, 'the sale counts ETB 500');
  assert.ok(OUTBOUND.slice(n).some((x) => String(x.body.chat_id) === B && /1 month/.test(x.body.text || '') && (x.body.text || '').includes(c.key)), 'the buyer is told, with the key');
  const vr = await (await api(env, '/api/validate', { method: 'POST', body: { mid: SM, key: oldKey } })).json();
  assert.ok(vr.valid === true && canonicalKey(vr.key) === canonicalKey(c.key) && vr.expiry === c.expiry, 'the panel with the year key gets the 1-month key back (not "invalid")');
  await say(String(A), `/setplan 999999 m1`);
  assert.ok(lastTo(String(A)).body.text.includes('not found'));
  ok('plans: /setplan changes an approved order (year -> 1 month): new key from the approval day, ETB 500 counted, the panel takes it');

  // from the phone: 3 months → an activation code that carries the end date
  const F = '973000002';
  await say(F, '/start');
  await tap(F, 'menu:pay');
  await tap(F, 'plan:m3');
  await photo(F, 'AgAC-plan-phone');
  const of = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', F);
  await cb(env, { id: A }, `approve:${of.id}`);
  const code = row(env, 'SELECT * FROM activation_codes WHERE order_id=?', of.id);
  assert.ok(of.plan === 'm3' && of.amount_etb === 1200 && code && code.expiry === plusDays(today, 90), 'phone order: 3 months, the code ends in 90 days');
  ok('plans: a phone buyer gets an activation code for the plan they paid');

  // /setplan on a phone order (owner 2026-12-07: paid ETB 500, sent as the year, approved):
  // the unused code gets the new end date; redeeming it gives that key
  const P = '973000003';
  await say(P, '/start');
  await tap(P, 'menu:pay');
  await tap(P, 'plan:y1');
  await photo(P, 'AgAC-plan-phone-y');
  const op = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', P);
  await cb(env, { id: A }, `approve:${op.id}`);
  let pc = row(env, 'SELECT * FROM activation_codes WHERE order_id=?', op.id);
  assert.ok(pc.expiry === plusDays(today, 365), 'approved as the year: the code ends in 365 days');
  n = OUTBOUND.length;
  await say(String(A), `/setplan ${op.id} m1`);
  pc = row(env, 'SELECT * FROM activation_codes WHERE order_id=?', op.id);
  const po = row(env, 'SELECT * FROM orders WHERE id=?', op.id);
  const ps = row(env, 'SELECT plan, amount_etb FROM sales WHERE order_id=?', op.id);
  assert.ok(pc.expiry === plusDays(today, 30) && !pc.redeemed_mid, 'the unused code now ends in 30 days');
  assert.ok(po.plan === 'm1' && po.amount_etb === 500 && po.expiry === pc.expiry, 'the order says 1 month, ETB 500');
  assert.ok(ps.plan === 'm1' && ps.amount_etb === 500, 'the sale counts ETB 500');
  assert.ok(OUTBOUND.slice(n).some((x) => String(x.body.chat_id) === P && /1 month/.test(x.body.text || '') && (x.body.text || '').includes(pc.code)), 'the buyer is told: same code, 1 month');
  assert.ok(lastTo(String(A)).body.text.includes('not used yet'), 'the admin sees the code changed');
  const PMID = 'abcdef0123456789';
  const pr = await (await api(env, '/api/redeem', { method: 'POST', body: { mid: PMID, code: pc.code }, headers: { 'CF-Connecting-IP': '203.0.113.70' } })).json();
  assert.ok(pr.ok && pr.key === keyFor(PMID, plusDays(today, 30)), 'redeeming the code gives the 1-month key');
  ok('plans: /setplan on a phone order changes its unused activation code (year -> 1 month, ETB 500)');

  // a partner's link on every plan: 450 / 1,100 / 2,300, rewards 100 / 200 / 300
  await say(String(A), '/partner PLANS Plan Partner');
  const book = async (uid, mid, plan, shown) => {
    await say(uid, '/start r_PLANS');
    await say(uid, `/start m_${mid}_Nonce${uid}`);
    const menu = lastTo(uid);
    await tap(uid, 'plan:' + plan);
    assert.ok(lastTo(uid).body.text.includes('Amount: <b>ETB ' + shown + '</b>'), plan + ' through the link: ETB ' + shown);
    await photo(uid, 'AgAC-pl-' + uid);
    return { menu, o: row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', uid) };
  };
  const got = [];
  for (const [uid, mid, plan, shown] of [['973000011', 'aa11aa11aa11aa01', 'm1', '450'], ['973000012', 'aa11aa11aa11aa02', 'm3', '1,100'], ['973000013', 'aa11aa11aa11aa03', 'y1', '2,300']]) {
    const { menu, o: po2 } = await book(uid, mid, plan, shown);
    const m = JSON.stringify(menu.body);
    assert.ok(m.includes('ETB 450') && m.includes('ETB 1,100') && m.includes('ETB 2,300'), 'the plan menu shows all three link prices');
    await cb(env, { id: A }, `approve:${po2.id}`);
    const rw = row(env, 'SELECT amount_etb FROM referral_rewards WHERE order_id=?', po2.id);
    const sl = row(env, 'SELECT amount_etb FROM sales WHERE order_id=?', po2.id);
    got.push([po2.amount_etb, po2.discount_etb, rw.amount_etb, sl.amount_etb]);
  }
  assert.deepEqual(got, [[450, 50, 100, 450], [1100, 100, 200, 1100], [2300, 200, 300, 2300]]);
  ok('plans: a partner link gives 450 / 1,100 / 2,300 and the partner 100 / 200 / 300');

  // the same computer, a new Telegram account: not a new customer
  await say('973000014', '/start r_PLANS');
  await say('973000014', '/start m_aa11aa11aa11aa01_Nonce973000014');
  await tap('973000014', 'plan:m1');
  assert.ok(!lastTo('973000014').body.text.includes('ETB 450'), 'no second discount on a computer that already bought');
  // their first purchase made, the same account pays the normal price
  await tap('973000011', 'plan:m1');
  assert.ok(lastTo('973000011').body.text.includes('ETB 500'), 'a renewal: ETB 500');
  ok('plans: the link discount is for the first purchase, once per computer');

  // a partner with no discount gives none on the months; a low reward is never exceeded
  await say(String(A), '/partner NODISC No Discount');
  await say(String(A), '/partnerterms NODISC 150 0');
  await say('973000015', '/start r_NODISC');
  await say('973000015', '/start m_aa11aa11aa11aa05_Nonce973000015');
  await tap('973000015', 'plan:m3');
  assert.ok(lastTo('973000015').body.text.includes('ETB 1,200'));
  await photo('973000015', 'AgAC-nd');
  const nd = row(env, 'SELECT * FROM orders WHERE uid=?', '973000015');
  assert.deepEqual([nd.amount_etb, nd.discount_etb, nd.reward_etb], [1200, 0, 150]);
  ok('plans: the months never give more than the terms agreed with that partner');

  // /setplan on a referred order keeps the link's price and reward of the new plan
  const ry = row(env, 'SELECT * FROM orders WHERE uid=?', '973000013');
  await say(String(A), `/setplan ${ry.id} m1`);
  const rz = row(env, 'SELECT * FROM orders WHERE id=?', ry.id);
  assert.deepEqual([rz.plan, rz.amount_etb, rz.discount_etb, rz.reward_etb, row(env, 'SELECT amount_etb FROM referral_rewards WHERE order_id=?', ry.id).amount_etb], ['m1', 450, 50, 100, 100]);
  ok('plans: /setplan on a referred order corrects the price and the reward too');

  // the partner's own page names every plan
  const tok = row(env, "SELECT claim_token FROM partners WHERE code='PLANS'").claim_token;
  await say('973000020', '/start p_' + tok);
  await say('973000020', '/invite');
  const pg = lastTo('973000020').body.text;
  assert.ok(['450', '1,100', '2,300', '3 months'].every((x) => pg.includes(x)) && !pg.includes('2 months'), 'partner page: ' + pg);
  ok('plans: the partner page shows what each plan costs and pays');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 1.10.12 feedback from the program');
{
  const { env } = fresh();
  const MID = 'aa11bb22cc33dd44';
  env.DB.prepare("INSERT INTO trial_grants (machine_id, uid, name, seconds_total, seconds_used) VALUES (?, '974000001', '@idea_person', 1200, 60)").bind(MID).run();
  const send = (body, ip = '196.188.60.1') => api(env, '/api/feedback', { method: 'POST', body, headers: { 'CF-Connecting-IP': ip } });
  let n = OUTBOUND.length;
  let r = await send({ mid: MID, v: '1.10.12', host: 'APP', text: 'ለDaVinci ቀጥታ <ቢገባ> ጥሩ ነበር', tg: '@written_tg', licensed: false, trial: 'active 19:00 left' });
  assert.equal(r.status, 200);
  const m = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(ADMIN_ID) && /Feedback/.test(x.body.text || ''));
  assert.ok(m, 'the owner gets it');
  assert.ok(m.body.text.includes('ለDaVinci ቀጥታ &lt;ቢገባ&gt; ጥሩ ነበር'), 'the message, escaped');
  assert.ok(m.body.text.includes('tg://user?id=974000001') && m.body.text.includes('@written_tg') && m.body.text.includes('active 19:00 left'), 'who (tap to reply), what they typed, trial state');
  assert.ok(JSON.stringify(m.body.reply_markup).includes('admin:tgcardn:' + MID), 'the card opens as a new message (1.94.7)');
  r = await send({ mid: MID, text: 'a' });
  assert.equal(r.status, 400, 'empty / too short refused');
  for (let i = 0; i < 5; i++) await send({ mid: MID, text: 'more ideas ' + i }, '196.188.60.' + (10 + i));
  r = await send({ mid: MID, text: 'one too many' }, '196.188.60.30');
  assert.equal(r.status, 429, 'a few per computer per day');
  ok('feedback: the owner gets the message (escaped), who sent it (tap to reply), trial card button; limited');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 1.77 the first video without Telegram');
{
  const { env } = fresh();
  const IP = { 'CF-Connecting-IP': '196.188.70.1' };
  const req = async (body, ip = IP) => (await api(env, '/api/trial/request', { method: 'POST', body, headers: ip })).json();
  const state = async (mid) => (await api(env, '/api/trial?v=2&mid=' + mid, { headers: IP })).json();
  const use = async (mid, run, seconds) => (await api(env, '/api/trial/use', { method: 'POST', body: { mid, run_id: run, seconds }, headers: IP })).json();
  const said = (from, uid) => OUTBOUND.slice(from).filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(uid)).map((x) => x.body.text || '').join('\n');
  const MID = '77aa77aa77aa77aa';
  const HF = '7a7a7a7a';
  const U = 977000001;

  // a new computer is told how many minutes it gets without Telegram
  let j = await state('77ab77ab77ab77ab');
  assert.equal(j.status, 'none');
  assert.equal(j.starter_minutes, 5, 'the panel can say "the first 5 minutes start right here"');
  // an older panel (no "starter") still gets only the Telegram link
  j = await req({ mid: '77bb77bb77bb77bb', hf: '7b7b7b7b' });
  assert.equal(j.status, 'none');
  assert.ok(j.link, 'old panels: link only');
  // a 1.77 panel: the first 5 minutes right away, and a link for the rest
  j = await req({ mid: MID, hf: HF, starter: true });
  assert.equal(j.status, 'active', 'active without Telegram');
  assert.equal(j.started, true);
  assert.equal(j.starter, true);
  assert.equal(j.seconds_left, 300, 'default: the first 5 minutes');
  assert.ok(/start=t_/.test(j.link), 'a link for the rest');
  const g0 = row(env, 'SELECT uid, hf, expires_at FROM trial_grants WHERE machine_id=?', MID);
  assert.equal(g0.uid, 'pc:' + MID);
  assert.ok(g0.expires_at, 'the same free week');
  // it works like any free minutes; nothing is sent to a non-chat
  let n = OUTBOUND.length;
  j = await use(MID, 'run-start-000001', 400);
  assert.equal(j.charged, true);
  assert.equal(j.seconds, 300, 'a long video: the first 5 minutes');
  assert.equal(j.seconds_left, 0);
  assert.ok(!OUTBOUND.slice(n).some((x) => String(x.body.chat_id).startsWith('pc:')), 'no message to a computer-only trial');
  assert.equal((await use(MID, 'run-start-000002', 30)).reason, 'minutes_used');
  // asked again: the state and a fresh link, never a second start
  j = await req({ mid: MID, hf: HF, starter: true });
  assert.equal(j.seconds_left, 0);
  assert.equal(j.started, undefined, 'no second start');
  assert.ok(/start=t_/.test(j.link), 'still a link for the rest');
  // the same computer under a new Machine ID: no new start
  j = await req({ mid: '77cc77cc77cc77cc', hf: HF, starter: true });
  // (2026-11) …it takes the computer's own minutes over (none left here), still a computer-only start: a link for the rest
  assert.equal(j.status, 'active', 'one start per computer');
  assert.equal(j.seconds_left, 0);
  assert.equal(j.started, undefined, 'no second start');
  assert.equal(j.starter, true);
  assert.ok(/start=t_/.test(j.link), 'the rest in Telegram, as before');
  assert.equal(row(env, 'SELECT machine_id FROM trial_grants WHERE hf=?', HF).machine_id, '77cc77cc77cc77cc', 'the grant moved to the new ID');
  const hs = await (await api(env, '/api/trial?v=2&mid=' + MID + '&hf=' + HF, { headers: { 'CF-Connecting-IP': '196.188.70.9' } })).json();
  assert.equal(hs.status, 'active', 'and back again'); assert.equal(hs.seconds_left, 0);
  const other = await (await api(env, '/api/trial?v=2&mid=77ee77ee77ee77ee&hf=7e7e7e7e', { headers: { 'CF-Connecting-IP': '196.188.70.9' } })).json();
  assert.equal(other.status, 'none', 'a different computer: still free minutes');
  // no fingerprint: no start
  j = await req({ mid: '77dd77dd77dd77dd', starter: true });
  assert.equal(j.status, 'none', 'no fingerprint, no start');
  ok('first minutes: a new computer gets 5 min without Telegram (1.77 panels with a fingerprint), once per computer, link for the rest');

  // (2026-11, the owner's screenshots) 5 starter minutes, 30 s used, the program
  // installed again (a new ID) → the minutes left are still there, and START tops up
  {
    const HF2 = '1a1a1a1a', OLD = '1aa11aa11aa11aa1', NEW = '1bb11bb11bb11bb1', U9 = 977000009;
    await req({ mid: OLD, hf: HF2, starter: true }, { 'CF-Connecting-IP': '196.188.71.1' });
    assert.equal((await use(OLD, 'run-reinst-00001', 30)).charged, true);
    const r1 = await req({ mid: NEW, hf: HF2, starter: true }, { 'CF-Connecting-IP': '196.188.71.1' });
    assert.equal(r1.status, 'active', 'not "get your free minutes" again');
    assert.equal(r1.seconds_left, 270, 'the 4:30 that were left');
    assert.ok(/start=t_/.test(r1.link), 'and the link for the rest');
    const n9 = OUTBOUND.length;
    await post(env, msg(U9, { id: U9, username: 'reinstall9' }, { text: '/start t_' + r1.nonce }));
    assert.ok(!said(n9, U9).includes('already had its free minutes'), said(n9, U9));
    const s9 = await (await api(env, '/api/trial?v=2&mid=' + NEW + '&hf=' + HF2, { headers: { 'CF-Connecting-IP': '196.188.71.1' } })).json();
    assert.equal(s9.seconds_total - s9.seconds_left, 30, 'the 30 s used are still counted');
    assert.ok(s9.seconds_total > 300, 'topped up by Telegram');
    ok('reinstall: the computer keeps its free minutes under the new ID, and START in the bot tops them up (no "already had" loop)');
  }

  // START in the bot: the account is linked, the total becomes the full 20 minutes
  j = await req({ mid: MID, hf: HF, starter: true });
  n = OUTBOUND.length;
  await post(env, msg(U, { id: U, username: 'starter1' }, { text: '/start t_' + j.nonce }));
  assert.ok(said(n, U).includes('Your free minutes were added — 15:00 left'), said(n, U));
  j = await state(MID);
  assert.equal(j.status, 'active');
  assert.equal(j.starter, undefined, 'linked to Telegram now');
  assert.equal(j.seconds_left, 900, '20 in all: 5 used, 15 left');
  assert.equal(row(env, 'SELECT uid FROM trial_grants WHERE machine_id=?', MID).uid, String(U));
  assert.equal((await use(MID, 'run-start-000003', 60)).charged, true);
  // an account that already had free minutes cannot top up another computer
  const MID2 = '77ee77ee77ee77ee';
  await req({ mid: MID2, hf: '7e7e7e7e', starter: true }, { 'CF-Connecting-IP': '196.188.70.2' });
  j = await req({ mid: MID2, hf: '7e7e7e7e', starter: true }, { 'CF-Connecting-IP': '196.188.70.2' });
  n = OUTBOUND.length;
  await post(env, msg(U, { id: U }, { text: '/start t_' + j.nonce }));
  assert.ok(said(n, U).includes('This Telegram account already had its free minutes'));
  assert.equal((await state(MID2)).seconds_left, 300, 'keeps only its first minutes');
  ok('first minutes: START in the bot links the account and tops up to the full free minutes; one account, one top-up');

  // the owner sees computer-only trials and sets the minutes (0 = Telegram first)
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:trials');
  let scr = OUTBOUND.slice(n).filter((x) => /Free trial — /.test(String(x.body.text || ''))).pop();
  assert.ok(scr.body.text.includes('no Telegram yet') && scr.body.text.includes('first 5 of them on the computer'), scr.body.text);
  assert.ok(JSON.stringify(scr.body.reply_markup).includes('admin:tstart:1'), 'the setting');
  n = OUTBOUND.length;
  await cb(env, { id: Number(ADMIN_ID) }, 'admin:tgcard:' + MID2);
  const card = OUTBOUND.slice(n).filter((x) => /Free jobs:/.test(String(x.body.text || ''))).pop();
  assert.ok(card && card.body.text.includes('no Telegram yet') && !JSON.stringify(card.body.reply_markup).includes('tgmsg'), 'no Message button');
  for (let i = 0; i < 6; i++) await cb(env, { id: Number(ADMIN_ID) }, 'admin:tstart:-1');
  j = await req({ mid: '77ff77ff77ff77ff', hf: '7f7f7f7f', starter: true }, { 'CF-Connecting-IP': '196.188.70.3' });
  assert.equal(j.status, 'none', 'off: Telegram first, as before');
  await cb(env, { id: 955500001 }, 'admin:tstart:3');
  assert.equal(row(env, "SELECT value FROM settings WHERE key='trial_starter_minutes'").value, '0', 'admins only');
  ok('first minutes: the owner sees 🖥 computer-only trials (no Message button) and sets the minutes; 0 = Telegram first');

  // /funnel: why the free-minutes step stopped someone
  const ev = (e, ip) => api(env, '/api/event', { method: 'POST', body: { e, h: 'APP', os: 'win', v: '1.77.0' }, headers: { 'CF-Connecting-IP': ip }, cf: { country: 'ET' } });
  await ev('blocked_trial', '196.188.71.1'); await ev('gate_used', '196.188.71.1');
  await ev('trial_starter', '196.188.71.2'); await ev('trial_starter', '196.188.71.3'); await ev('trial_more', '196.188.71.2');
  n = OUTBOUND.length;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/funnel' }));
  const f = OUTBOUND.slice(n).map((x) => String(x.body.text || '')).join('\n');
  assert.ok(f.includes('free minutes, why: used up 1'), f);
  assert.ok(f.includes('Got the first minutes without Telegram: <b>2</b>') && f.includes('“more in Telegram”: 1'), f);
  ok('/funnel: the free-minutes stop split by reason; first minutes without Telegram counted');

  // 1.78: new computers, new captions (not reopened projects), VPN users counted as Ethiopia
  const ev2 = (e, ip, cc, tz) => api(env, '/api/event', { method: 'POST', body: { e, h: 'APP', os: 'win', v: '1.78.0', tz }, headers: { 'CF-Connecting-IP': ip }, cf: { country: cc } });
  await ev2('open', '196.188.72.1', 'ET', 180); await ev2('first_open', '196.188.72.1', 'ET', 180);
  await ev2('open', '45.12.0.1', 'DE', 180); await ev2('first_open', '45.12.0.1', 'DE', 180);   // VPN
  await ev2('open', '20.1.2.3', 'US', 0);                                                        // a test machine
  await ev2('cap_new', '196.188.72.1', 'ET', 180);
  await ev2('run_ok', '196.188.72.1', 'ET', 180); await ev2('run_ok', '196.188.72.2', 'ET', 180);
  assert.equal(row(env, "SELECT SUM(n) AS n FROM events_daily WHERE cc='E3'").n, 2, 'Ethiopian time abroad stored apart');
  n = OUTBOUND.length;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { text: '/funnel' }));
  const f2 = OUTBOUND.slice(n).map((x) => String(x.body.text || '')).join('\n');
  assert.ok(f2.includes('incl. 1 on a VPN'), f2);
  assert.ok(f2.includes('New computers (first time ever): <b>2</b>'), f2);
  assert.ok(f2.includes('New captions made: <b>1</b>') && f2.includes('Caption editor opened (new + old projects): 2'), f2);
  assert.ok(f2.includes('opened 1.'), 'only the UTC machine abroad: ' + f2);
  ok('/funnel 1.78: new computers, new captions apart from reopened projects, VPN users (Ethiopian time) counted with Ethiopia');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 📥 the program as a Telegram file');
{
  const { env } = fresh();
  const U = 978000001;
  const said = (from, uid) => OUTBOUND.slice(from).filter((x) => String(x.body.chat_id) === String(uid));
  // nothing yet: the website instead
  let n = OUTBOUND.length;
  await post(env, msg(U, { id: U }, { text: '/start dl' }));
  assert.ok(said(n, U).some((x) => /not in Telegram yet/.test(x.body.text || '')), 'no file yet: the website');
  // a customer sending a zip with that name is NOT saved (it goes to the payment flow)
  n = OUTBOUND.length;
  await post(env, msg(U, { id: U }, { document: { file_id: 'BQACevil', file_unique_id: 'u1', file_name: 'amharic-captions-win-x64.zip', mime_type: 'application/zip', file_size: 1000 } }));
  assert.equal(row(env, "SELECT value FROM settings WHERE key='tgfile_win_x64'"), null, 'only the owner can set the download');
  // the owner sends the Windows zip once
  n = OUTBOUND.length;
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { document: { file_id: 'BQACwin123', file_unique_id: 'w1', file_name: 'amharic-captions-win-x64.zip', mime_type: 'application/zip', file_size: 723517440 } }));
  assert.ok(said(n, ADMIN_ID).some((x) => /Saved as the 🪟 Windows download/.test(x.body.text || '') && /690 MB/.test(x.body.text || '')), 'owner told');
  // a customer: the menu button, choose Windows, the file arrives with the steps
  n = OUTBOUND.length;
  await post(env, msg(U, { id: U }, { text: '/start' }));
  assert.ok(JSON.stringify(said(n, U).map((x) => x.body.reply_markup)).includes('workers.dev/app'), 'the menu opens the app (Download is in it; /download and the old button still work)');
  n = OUTBOUND.length;
  await cb(env, { id: U }, 'dl:menu');
  const menu = said(n, U).map((x) => JSON.stringify(x.body.reply_markup || {})).join(' ');
  assert.ok(menu.includes('dl:win-x64') && menu.includes('690 MB') && !menu.includes('dl:mac-arm64'), 'only the files that exist');
  n = OUTBOUND.length;
  await cb(env, { id: U }, 'dl:win-x64');
  const doc = OUTBOUND.slice(n).find((x) => x.method === 'sendDocument' && String(x.body.chat_id) === String(U));
  assert.ok(doc && doc.body.document === 'BQACwin123', 'the saved file, no new upload');
  assert.ok(JSON.stringify(doc.body.reply_markup).includes('startapp=install_win'), 'and one button: how to install it');
  assert.ok(/Extract All/.test(doc.body.caption) && /Install\.cmd/.test(doc.body.caption), 'install steps, Amharic first');
  assert.ok(doc.body.caption.length <= 1024, 'fits a Telegram caption');
  assert.ok(/ዴስክቶፕዎ ላይ «Amharic Captions Studio»/.test(doc.body.caption) && !/Make Amharic Captions/.test(doc.body.caption), 'says where the program is after installing (1.94.79 name)');
  assert.equal(row(env, "SELECT COUNT(*) AS n FROM funnel WHERE event='tg_download'").n, 1, 'counted');
  // a Mac Lite zip: its own caption
  await post(env, msg(Number(ADMIN_ID), { id: Number(ADMIN_ID) }, { document: { file_id: 'BQACmac', file_unique_id: 'm1', file_name: 'amharic-captions-mac-arm64-lite.zip', mime_type: 'application/zip', file_size: 160000000 } }));
  n = OUTBOUND.length;
  await cb(env, { id: U }, 'dl:mac-arm64');
  const mdoc = OUTBOUND.slice(n).find((x) => x.method === 'sendDocument');
  assert.ok(mdoc && /Install\.command/.test(mdoc.body.caption) && /የአማርኛ ሞዴሉ በመጀመሪያው አጠቃቀም/.test(mdoc.body.caption), 'Mac steps + the model note');
  // /download works too; junk taps do nothing
  n = OUTBOUND.length;
  await post(env, msg(U, { id: U }, { text: '/download' }));
  assert.ok(said(n, U).some((x) => /Choose your computer/.test(x.body.text || '')));
  n = OUTBOUND.length;
  await cb(env, { id: U }, 'dl:../../x');
  assert.ok(!OUTBOUND.slice(n).some((x) => x.method === 'sendDocument'), 'unknown target: nothing sent');
  ok('📥 Telegram download: the owner sends the zip once (admin only), customers get it from the menu, /download or ?start=dl, with the install steps');
}

// ═══════════════════════════════════════════════════════════════════════════
console.log('\n:: 📣 the group as a company page (2026-12-23)');
{
  // 1. /post: the owner's banner is previewed WITH the buttons, then posted as the group.
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_USERNAME: 'AmharicCaptionsPro' });
  const A = Number(ADMIN_ID);
  const to = (from, chat) => OUTBOUND.slice(from).filter((x) => String(x.body.chat_id) === String(chat));
  const kbOf = (x) => JSON.stringify(x.body.reply_markup || {});
  let n = OUTBOUND.length;
  await post(env, msg(A, { id: A }, { text: '/post' }));
  assert.ok(to(n, A).some((x) => /Post in the group/.test(x.body.text || '')), 'asks for the post');
  n = OUTBOUND.length;
  const banner = msg(A, { id: A }, { photo: [{ file_id: 'AgACbanner' }], caption: 'ልዩነቱን ይመልከቱ 👀' });
  await post(env, banner);
  const prev = to(n, A).find((x) => x.method === 'copyMessage');
  assert.ok(prev && prev.body.message_id === banner.message.message_id && prev.body.from_chat_id === A, 'preview is the real post');
  assert.ok(kbOf(prev).includes('start=dl') && kbOf(prev).includes('t.me/AmharicCaptionPro'), 'preview has the two buttons');
  assert.equal(to(n, GROUP).length, 0, 'nothing posted yet');
  assert.equal(row(env, "SELECT COUNT(*) AS n FROM orders").n, 0, 'the photo is not a payment');
  const go = to(n, A).map((x) => kbOf(x)).join(' ').match(/admin:gp-pin:([a-z0-9]+)/);
  assert.ok(go, 'post / pin / cancel buttons');
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:gp-pin:' + go[1]);
  const posted = to(n, GROUP).find((x) => x.method === 'copyMessage');
  assert.ok(posted && kbOf(posted).includes('start=dl'), 'posted in the group with the buttons');
  assert.ok(to(n, GROUP).some((x) => x.method === 'pinChatMessage'), 'pinned');
  assert.ok(to(n, A).some((x) => kbOf(x).includes('https://t.me/AmharicCaptionsPro/' + posted.id)), 'owner gets the link to the post');
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:gp-go:' + go[1]);
  assert.equal(to(n, GROUP).length, 0, 'a second tap posts nothing');
  // a customer cannot post
  n = OUTBOUND.length;
  await cb(env, { id: 978100001 }, 'admin:gp-go:' + go[1]);
  await post(env, msg(978100001, { id: 978100001 }, { text: '/post' }));
  assert.equal(to(n, GROUP).length, 0, 'customers cannot post');
  // cancel: nothing posted; any command ends the wait
  await post(env, msg(A, { id: A }, { text: '/post' }));
  await post(env, msg(A, { id: A }, { text: 'Hello group' }));
  const c = OUTBOUND.map((x) => kbOf(x)).join(' ').match(/admin:gp-no:([a-z0-9]+)/g).pop().split(':')[2];
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:gp-no:' + c);
  await cb(env, { id: A }, 'admin:gp-go:' + c);
  assert.equal(to(n, GROUP).length, 0, 'cancelled post never goes out');
  await post(env, msg(A, { id: A }, { text: '/post' }));
  await post(env, msg(A, { id: A }, { text: '/find' }));
  n = OUTBOUND.length;
  await post(env, msg(A, { id: A }, { text: 'just a note to myself' }));
  assert.ok(!to(n, A).some((x) => x.method === 'copyMessage'), 'a command ended the wait');
  // the Marketing screen has the button
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:sec:market');
  assert.ok(to(n, A).some((x) => kbOf(x).includes('admin:gpost')), 'Marketing → Post in the group');
  ok('group posts: /post → preview with Try free / Ask us → Post (or pin) as the group, once; customers cannot; Cancel and commands stop it');
}
{
  // 2. New version: once Windows and Mac zips of the latest version are in the bot.
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_USERNAME: 'AmharicCaptionsPro' });
  const A = Number(ADMIN_ID);
  const to = (from, chat) => OUTBOUND.slice(from).filter((x) => String(x.body.chat_id) === String(chat));
  const kbOf = (x) => JSON.stringify(x.body.reply_markup || {});
  const zip = (name, id) => msg(A, { id: A }, { document: { file_id: id, file_unique_id: id, file_name: name, mime_type: 'application/zip', file_size: 700000000 } });
  let n = OUTBOUND.length;
  await post(env, zip('amharic-captions-win-x64.zip', 'BQACw'));
  assert.ok(!to(n, A).some((x) => kbOf(x).includes('admin:ann:')), 'Windows only: not yet');
  n = OUTBOUND.length;
  await post(env, zip('amharic-captions-mac-arm64.zip', 'BQACm'));
  assert.ok(to(n, A).some((x) => kbOf(x).includes('admin:ann:1.8.0')), 'both saved: Tell the group about v1.8.0');
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:ann:1.8.0');
  const p1 = to(n, A).find((x) => /v1\.8\.0/.test(x.body.text || '') && kbOf(x).includes('start=dl'));
  assert.ok(p1 && /Update/.test(p1.body.text), 'preview of the announcement');
  const note = to(n, A).map((x) => kbOf(x)).join(' ').match(/admin:ann-note:([a-z0-9]+)/);
  assert.ok(note, 'Add what is new');
  await cb(env, { id: A }, 'admin:ann-note:' + note[1]);
  n = OUTBOUND.length;
  await post(env, msg(A, { id: A }, { text: 'DaVinci ፈጣን ሆኗል\n<ቁጥሮች> በትክክል ይጻፋሉ' }));
  const p2 = to(n, A).find((x) => /✨ DaVinci ፈጣን ሆኗል/.test(x.body.text || ''));
  assert.ok(p2 && p2.body.text.includes('✨ &lt;ቁጥሮች&gt;'), 'lines added, escaped');
  const go = to(n, A).map((x) => kbOf(x)).join(' ').match(/admin:gp-go:([a-z0-9]+)/);
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:gp-go:' + go[1]);
  assert.ok(to(n, GROUP).some((x) => x.method === 'sendMessage' && /✨ DaVinci/.test(x.body.text) && kbOf(x).includes('start=dl')), 'announced in the group');
  n = OUTBOUND.length;
  await post(env, zip('amharic-captions-mac-x64.zip', 'BQACi'));
  assert.ok(!to(n, A).some((x) => kbOf(x).includes('admin:ann:')), 'announced once per version');
  ok('new version: Windows + Mac zips saved → "Tell the group" → preview, what is new added → posted once');
}
{
  // 3. Members' videos: Share → owner approves → posted with their first name; they are told.
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_USERNAME: 'AmharicCaptionsPro' });
  const A = Number(ADMIN_ID), U = 978200001;
  const to = (from, chat) => OUTBOUND.slice(from).filter((x) => String(x.body.chat_id) === String(chat));
  const kbOf = (x) => JSON.stringify(x.body.reply_markup || {});
  let n = OUTBOUND.length;
  await post(env, msg(U, { id: U, first_name: 'Hana' }, { text: '/start' }));
  assert.ok(to(n, U).some((x) => kbOf(x).includes('workers.dev/app')), 'the menu opens the app (Share your video is in it)');
  await cb(env, { id: U }, 'share:start');
  n = OUTBOUND.length;
  const v = msg(U, { id: U, first_name: '<Hana>', username: 'hana_e' }, { video: { file_id: 'BAACvid', duration: 20 } });
  await post(env, v);
  assert.ok(to(n, U).some((x) => /አመሰግናለሁ/.test(x.body.text || '')), 'thanked');
  assert.ok(to(n, A).some((x) => x.method === 'copyMessage' && x.body.from_chat_id === U), 'owner sees the video');
  const ok1 = to(n, A).map((x) => kbOf(x)).join(' ').match(/admin:sv-ok:([a-z0-9]+)/);
  assert.ok(ok1, 'Post / No buttons');
  assert.equal(to(n, GROUP).length, 0, 'not posted before the owner says so');
  n = OUTBOUND.length;
  await cb(env, { id: U }, 'admin:sv-ok:' + ok1[1]);
  assert.equal(to(n, GROUP).length, 0, 'the customer cannot approve it');
  await cb(env, { id: A }, 'admin:sv-ok:' + ok1[1]);
  const gp = to(n, GROUP).find((x) => x.method === 'copyMessage');
  assert.ok(gp && gp.body.caption.includes('&lt;Hana&gt;') && /Made by/.test(gp.body.caption) && kbOf(gp).includes('start=dl'), 'posted with the name and buttons');
  assert.ok(to(n, U).some((x) => /ተለጥፏል/.test(x.body.text || '') && kbOf(x).includes('t.me/AmharicCaptionsPro/')), 'they are told, with the link');
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:sv-ok:' + ok1[1]);
  assert.equal(to(n, GROUP).length, 0, 'posted once');
  // No: nothing posted, they are not told
  await cb(env, { id: U }, 'share:start');
  await post(env, msg(U, { id: U, first_name: 'Hana' }, { video: { file_id: 'BAACvid2' } }));
  const no = OUTBOUND.map((x) => kbOf(x)).join(' ').match(/admin:sv-no:([a-z0-9]+)/g).pop().split(':')[2];
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:sv-no:' + no);
  assert.equal(to(n, GROUP).length + to(n, U).length, 0, 'declined quietly');
  // a payment photo after Share is still a payment; a video without Share is not taken
  await cb(env, { id: U }, 'share:start');
  n = OUTBOUND.length;
  await post(env, msg(U, { id: U }, { photo: [{ file_id: 'AgACpay' }] }));
  assert.ok(!to(n, A).some((x) => /A video from/.test(x.body.text || '')), 'a photo is never a shared video');
  n = OUTBOUND.length;
  await post(env, msg(U, { id: U }, { video: { file_id: 'BAACx' } }));
  assert.ok(!to(n, A).some((x) => /A video from/.test(x.body.text || '')), 'no Share tap: not taken');
  // at most 3 a day
  for (let i = 0; i < 2; i++) { await cb(env, { id: U }, 'share:start'); await post(env, msg(U, { id: U }, { video: { file_id: 'BAACd' + i } })); }
  await cb(env, { id: U }, 'share:start');
  n = OUTBOUND.length;
  await post(env, msg(U, { id: U }, { video: { file_id: 'BAACd9' } }));
  assert.ok(to(n, U).some((x) => /enough videos for today/.test(x.body.text || '')) && !to(n, A).length, '3 a day');
  ok('members\' videos: Share your video → owner sees it → Post puts it in the group with their first name and tells them; No is quiet; payments untouched; 3 a day');
}

{
  // ⭐ reviews: asked once, 7 days after a sale, by day; good ones posted only with both yeses.
  const { env } = fresh({ AMH_SUPPORT_GROUP: GROUP, AMH_GROUP_USERNAME: 'AmharicCaptionsPro' });
  const A = Number(ADMIN_ID), G1 = 978300001, B1 = 978300002, NEW = 978300003;
  const to = (from, chat) => OUTBOUND.slice(from).filter((x) => String(x.body.chat_id) === String(chat));
  const kbOf = (x) => JSON.stringify(x.body.reply_markup || {});
  const buyer = async (uid, mid, days) => {
    await env.DB.prepare("INSERT INTO customers (machine_id, key, expiry, revoked, uid) VALUES (?, 'k', '00000000', 0, ?)").bind(mid, String(uid)).run();
    await env.DB.prepare(`INSERT INTO sales (order_id, machine_id, amount_etb, sold_at, status) VALUES (?, ?, 2500, datetime('now', '-${days} days'), 'sold')`).bind(uid, mid).run();
  };
  await buyer(G1, 'aaaa000000000001', 8);
  await buyer(B1, 'aaaa000000000002', 9);
  await buyer(NEW, 'aaaa000000000003', 2);
  const realNow = Date.now;
  const at = (eatHour) => { const d = new Date(); d.setUTCHours(eatHour - 3, 0, 0, 0); return d.getTime(); };
  const tick = () => worker.scheduled({ cron: '0 */6 * * *' }, env);
  try {
    Date.now = () => at(2);   // 02:00 in Addis: nobody is woken up
    let n = OUTBOUND.length;
    await tick();
    assert.ok(!OUTBOUND.slice(n).some((x) => /እንዴት ነው/.test(x.body.text || '')), 'never at night');
    Date.now = () => at(10);
    n = OUTBOUND.length;
    await tick();
    assert.ok(to(n, G1).some((x) => kbOf(x).includes('rv:s:5')) && to(n, B1).some((x) => kbOf(x).includes('rv:s:1')), 'buyers of 7+ days asked');
    assert.ok(!to(n, NEW).length, 'a 2-day buyer is not asked yet');
    n = OUTBOUND.length;
    await tick();
    assert.ok(!to(n, G1).length && !to(n, B1).length, 'asked once');
  } finally { Date.now = realNow; }
  // a happy buyer: 5 stars, words, yes → the owner posts it → they are told
  await cb(env, { id: G1, first_name: 'Abel' }, 'rv:s:5');
  let n = OUTBOUND.length;
  await post(env, msg(G1, { id: G1, first_name: 'Abel' }, { text: 'ለYouTube ቪዲዮዎቼ እጠቀምበታለሁ <3' }));
  assert.ok(to(n, G1).some((x) => kbOf(x).includes('rv:pub:')), 'asked if it may be posted');
  assert.ok(!to(n, A).length, 'the owner is not shown it before they choose');
  const pid = to(n, G1).map(kbOf).join(' ').match(/rv:pub:([a-z0-9]+)/)[1];
  n = OUTBOUND.length;
  await cb(env, { id: B1 }, 'rv:pub:' + pid);
  assert.ok(!to(n, A).length, 'someone else cannot answer for them');
  await cb(env, { id: G1 }, 'rv:pub:' + pid);
  const card = to(n, A).find((x) => /A review from/.test(x.body.text || ''));
  assert.ok(card && card.body.text.includes('⭐⭐⭐⭐⭐') && card.body.text.includes('&lt;3') && kbOf(card).includes('admin:rvok:'), 'owner card with Post');
  n = OUTBOUND.length;
  await cb(env, { id: G1 }, 'admin:rvok:' + pid);
  assert.equal(to(n, GROUP).length, 0, 'a customer cannot post it');
  await cb(env, { id: A }, 'admin:rvok:' + pid);
  const gp = to(n, GROUP).find((x) => x.method === 'sendMessage');
  assert.ok(gp && /⭐⭐⭐⭐⭐/.test(gp.body.text) && gp.body.text.includes('— <b>A</b>') && kbOf(gp).includes('start=dl'), 'posted with stars, name and buttons');
  assert.ok(to(n, G1).some((x) => /ተለጥፏል/.test(x.body.text || '')), 'they are told');
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:rvok:' + pid);
  assert.equal(to(n, GROUP).length, 0, 'posted once');
  // an unhappy buyer: only the owner sees it, with a tap-to-chat name; never a Post button
  await cb(env, { id: B1, first_name: 'Sara' }, 'rv:s:2');
  n = OUTBOUND.length;
  await post(env, msg(B1, { id: B1, first_name: 'Sara' }, { text: 'the install stopped' }));
  const bad = to(n, A).find((x) => /A review from/.test(x.body.text || ''));
  assert.ok(bad && bad.body.text.includes('tg://user?id=' + B1) && !kbOf(bad).includes('rvok') && /Only you see this/.test(bad.body.text), 'private, with a way to help');
  assert.ok(!to(n, GROUP).length, 'nothing in the group');
  // a second tap on old stars does not start again; a payment photo is never taken as a review
  n = OUTBOUND.length;
  await cb(env, { id: B1 }, 'rv:s:5');
  assert.ok(to(n, B1).some((x) => /already have your review/.test(x.body.text || '')), 'one review each');
  await cb(env, { id: NEW, first_name: 'Lia' }, 'rv:s:4');
  n = OUTBOUND.length;
  await post(env, msg(NEW, { id: NEW }, { photo: [{ file_id: 'AgACpay2' }] }));
  assert.ok(!to(n, A).some((x) => /A review from/.test(x.body.text || '')), 'a photo is not a review');
  // a stranger pressing a hand-made star button is ignored (never asked, never a buyer)
  n = OUTBOUND.length;
  await cb(env, { id: 978300099 }, 'rv:s:5');
  await post(env, msg(978300099, { id: 978300099 }, { text: 'best app ever' }));
  assert.ok(!to(n, A).some((x) => /A review from/.test(x.body.text || '')), 'fake reviews never reach the owner');
  // the owner's Marketing screen shows the average
  n = OUTBOUND.length;
  await cb(env, { id: A }, 'admin:sec:market');
  assert.ok(to(n, A).some((x) => /⭐ 3\.5 from 2 customers/.test(x.body.text || '')), 'average shown');
  ok('reviews: asked once 7 days after buying, never at night; 4–5 ⭐ posted only after the buyer\'s yes and the owner\'s tap; 1–3 ⭐ private with tap-to-chat; average in Marketing');
}

{
  // 🤔 stuck free users: free minutes taken 2+ days ago, not one second used → one helping message, by day.
  const { env } = fresh();
  const S = 978400001, U = 978400002, NEW = 978400003, OWN = 978400004, PC = 'pc:bbbb000000000005';
  const to = (from, chat) => OUTBOUND.slice(from).filter((x) => String(x.body.chat_id) === String(chat));
  const grant = (mid, uid, days, used) => env.DB.prepare(
    `INSERT INTO trial_grants (machine_id, uid, seconds_total, seconds_used, created_at) VALUES (?, ?, 1800, ?, datetime('now', '-${days} days'))`
  ).bind(mid, String(uid), used).run();
  await grant('bbbb000000000001', S, 3, 0);      // stuck
  await grant('bbbb000000000002', U, 3, 240);    // made captions
  await grant('bbbb000000000003', NEW, 1, 0);    // too soon
  await grant('bbbb000000000004', OWN, 3, 0);    // bought already
  await grant('bbbb000000000005', PC, 3, 0);     // no Telegram account
  await env.DB.prepare("INSERT INTO customers (machine_id, key, expiry, revoked, uid) VALUES ('bbbb000000000004', 'k', '00000000', 0, ?)").bind(String(OWN)).run();
  const realNow = Date.now;
  const at = (eatHour) => { const d = new Date(); d.setUTCHours(eatHour - 3, 0, 0, 0); return d.getTime(); };
  const tick = () => worker.scheduled({ cron: '0 */6 * * *' }, env);
  try {
    Date.now = () => at(23);
    let n = OUTBOUND.length;
    await tick();
    assert.ok(!to(n, S).some((x) => /ካፕሽን ገና አልሰሩም/.test(x.body.text || '')), 'never at night');
    Date.now = () => at(11);
    n = OUTBOUND.length;
    await tick();
    const m = to(n, S).filter((x) => /ካፕሽን ገና አልሰሩም/.test(x.body.text || ''));
    assert.equal(m.length, 1, 'the stuck user gets one message');
    assert.ok(/30 min|30 ደቂቃ|30/.test(m[0].body.text) && /ካፕሽን ፍጠር/.test(m[0].body.text), 'it says the minutes left and the button to press');
    const kb = JSON.stringify(m[0].body.reply_markup || {});
    assert.ok(/install/i.test(kb) && kb.includes('Ask a person'), 'install help and a person, one tap away');
    for (const u of [U, NEW, OWN, PC]) assert.ok(!to(n, u).some((x) => /ካፕሽን ገና አልሰሩም/.test(x.body.text || '')), 'only stuck free users: ' + u);
    n = OUTBOUND.length;
    await tick();
    assert.ok(!to(n, S).some((x) => /ካፕሽን ገና አልሰሩም/.test(x.body.text || '')), 'only once');
  } finally { Date.now = realNow; }
  ok('stuck free users: 2 days after taking free minutes with no caption made → one message by day (where to click, the model download, a person); never buyers, never twice');
}

{
  // 🎁 gift a license: pay → gift card to forward → the friend activates → their days start then.
  const { env } = fresh();
  const A = Number(ADMIN_ID), G = '890000301', FR = 'c0ffee00c0ffee01';
  const tap = (data, messageId) => cb(env, { id: Number(G), username: 'giver', first_name: 'Hanna' }, data, { chatId: Number(G), ...(messageId ? { messageId } : {}) });
  const toG = () => OUTBOUND.filter((x) => x.id && ['sendMessage', 'editMessageText'].includes(x.method) && String(x.body.chat_id) === G);
  const apiJ = async (path, body) => { const r = await api(env, path, { method: 'POST', body, headers: { 'CF-Connecting-IP': '203.0.113.90' } }); return r.json(); };
  OUTBOUND.length = 0;
  await post(env, msg(Number(G), { id: Number(G), username: 'giver', first_name: 'Hanna' }, { text: '/start' }));
  assert.ok(JSON.stringify(toG().at(-1).body.reply_markup).includes('workers.dev/app'), 'the menu opens the app (gift is in it)');
  await tap('gift:start');
  assert.ok(/Give it as a gift/.test(toG().at(-1).body.text) && JSON.stringify(toG().at(-1).body.reply_markup).includes('plan:m1'), 'gift screen with the plans');
  await tap('plan:m1');
  assert.ok(/days from the day your friend activates it/.test(toG().at(-1).body.text), 'the pay screen says the days start at activation');
  await post(env, msg(Number(G), { id: Number(G), username: 'giver' }, { photo: [{ file_id: 'AgAC-gift' }] }));
  const o = row(env, 'SELECT * FROM orders WHERE uid=?', G);
  assert.ok(o && /^code-/.test(o.machine_id) && o.plan === 'm1' && o.amount_etb === 500, 'a gift is a normal phone order (1 month, ETB 500)');
  assert.ok(toG().some((x) => /gift card with the code arrives here/.test(x.body.text || '')), 'the giver is told a gift card is coming');
  assert.ok(OUTBOUND.some((x) => x.method === 'sendPhoto' && String(x.body.chat_id) === String(A) && /GIFT<\/b> from A/.test(x.body.caption || '')), 'the owner sees GIFT on the order card');
  let n = OUTBOUND.length;
  await cb(env, { id: A }, `approve:${o.id}`);
  const out = OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === G && x.method === 'sendMessage');
  const ready = out.find((x) => /Your gift is ready/.test(x.body.text || ''));
  const card = out.find((x) => /You received a gift/.test(x.body.text || ''));
  assert.ok(ready && /Forward/.test(ready.body.text) && !/Valid until/.test(ready.body.text), 'receipt + how to forward (no end date yet)');
  assert.ok(card && /<b>A<\/b>/.test(card.body.text) && /A gave you/.test(card.body.text) && /1 month/.test(card.body.text), 'the card: from whom, which plan');
  const CODE = (/<code>([A-Z2-9]{4}-[A-Z2-9]{4})<\/code>/.exec(card.body.text) || [])[1];
  assert.ok(CODE && JSON.stringify(card.body.reply_markup).includes('start=dl'), 'the card has the code and Get the app');
  assert.ok(!/AMH-/.test(card.body.text) && !/Machine ID/.test(card.body.text), 'nothing technical on the card');
  // the friend activates 10 days later: 30 days from THEN
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 10 * 86400000;
    n = OUTBOUND.length;
    const red = await apiJ('/api/redeem', { mid: FR, code: CODE });
    assert.ok(red.ok && red.key === keyFor(FR, yearEnd(30)), 'the 30 days start the day the friend activates');
    assert.ok((await apiJ('/api/validate', { mid: FR, key: red.key })).valid, 'and it works');
  } finally { Date.now = realNow; }
  const c = row(env, 'SELECT uid, name FROM customers WHERE machine_id=?', FR);
  assert.ok(c && c.uid === '' && /gift/.test(c.name), "the friend's license is not tied to the giver's Telegram");
  assert.ok(OUTBOUND.slice(n).some((x) => String(x.body.chat_id) === G && /Your gift was activated/.test(x.body.text || '')), 'the giver is told it was activated');
  // an ordinary purchase afterwards is not a gift
  await tap('gift:start'); await tap('menu:pay'); await tap('plan:m1');
  assert.ok(!/your friend activates/.test(toG().at(-1).body.text), 'Buy after Gift is a normal purchase');
  ok('gift: Give as a gift → pay → receipt + a forwardable gift card (code, Get the app) → the friend activates → their days start then; not tied to the giver; the giver is told');
}

{
  // 📱 Mini App: the page, signed Telegram login, the person's license, buttons that hand back to the chat.
  const { env } = fresh();
  const U = '890000401', MID = 'deadbeef00000001', STRANGER = '890000499';
  const sign = (user, ageSec = 10) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - ageSec), query_id: 'AAE1', user: JSON.stringify(user) });
    const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TG).digest();
    p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
  };
  const call = async (path, body) => { const r = await api(env, path, { method: 'POST', body, headers: { 'CF-Connecting-IP': '203.0.113.120' } }); return { status: r.status, ...(await r.json()) }; };
  const toU = () => OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === U);
  // the page
  const page = await api(env, '/app');
  const html = await page.text();
  assert.ok(page.status === 200 && /telegram-web-app\.js/.test(html) && /<symbol id="lg"/.test(html) && /MainButton/.test(html) && !/<img /.test(html) && /api\/app\/me/.test(html), 'the app page is served');
  assert.ok(/frame-ancestors/.test(page.headers.get('Content-Security-Policy') || ''), 'locked down (CSP)');
  // the private menu opens it; the group never gets a web_app button (Telegram refuses it there)
  OUTBOUND.length = 0;
  await post(env, msg(Number(U), { id: Number(U), first_name: 'Selam' }, { text: '/start' }));
  assert.ok(JSON.stringify(toU().at(-1).body.reply_markup).includes('"web_app":{"url":"https://amharic-captions-bot.amhcaps.workers.dev/app"}'), 'private menu: Open the app');
  await post(env, msg(GROUP, { id: Number(STRANGER) }, { text: '/start@AmharicCaptionsBot' }));
  assert.ok(!OUTBOUND.some((x) => String(x.body.chat_id) === String(GROUP) && JSON.stringify(x.body.reply_markup || {}).includes('web_app')), 'no web_app button in the group');
  // public data without a login; nothing personal
  let j = await call('/api/app/me', { initData: '' });
  assert.ok(j.ok && j.plans.length === 3 && j.plans[0].etb === 2500 && j.me === null, 'plans for everyone, nothing personal');
  // a forged login is refused
  const forged = sign({ id: Number(U), first_name: 'Selam' }).replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64));
  j = await call('/api/app/me', { initData: forged });
  assert.equal(j.me, null, 'forged login: no personal data');
  assert.equal((await call('/api/app/act', { initData: forged, act: 'buy', plan: 'm1' })).status, 401, 'forged login: no actions');
  assert.equal((await call('/api/app/me', { initData: sign({ id: Number(U), first_name: 'Selam' }, 2 * 86400) })).me, null, 'a 2-day-old login is refused');
  // a real login sees their own license
  await env.DB.prepare("INSERT INTO customers (machine_id, key, expiry, revoked, uid) VALUES (?, 'k', ?, 0, ?)").bind(MID, yearEnd(20), U).run();
  j = await call('/api/app/me', { initData: sign({ id: Number(U), first_name: 'Selam' }) });
  assert.ok(j.me && j.me.name === 'Selam' && j.me.licenses.length === 1 && j.me.licenses[0].active && j.me.licenses[0].daysLeft === 20, 'their license: active, 20 days left');
  // 2026-12-31, speed: nothing holds the page back; the public part is written into it; looking at prices changes nothing
  {
    const p2 = await (await api(env, '/app')).text();
    assert.ok(/<script async src="https:\/\/telegram\.org/.test(p2) && !/<link [^>]*https?:/.test(p2), 'no outside file is waited for');
    const pub = JSON.parse(/pub: (\{.*?\}), init: ''/.exec(p2)[1]);
    assert.ok(pub.plans.length === 3 && pub.faq.length >= 6 && !('me' in pub) && !/Selam/.test(JSON.stringify(pub)), 'prices and questions are in the page, nothing personal');
    const sd = sign({ id: Number(U), first_name: 'Selam' });
    const before = [row(env, 'SELECT COUNT(*) AS n FROM funnel WHERE uid=?', U).n, JSON.stringify(row(env, 'SELECT * FROM fsm WHERE uid=?', U) || null)];
    const pk = await call('/api/app/quote', { initData: sd, peek: 1 });
    assert.deepEqual([row(env, 'SELECT COUNT(*) AS n FROM funnel WHERE uid=?', U).n, JSON.stringify(row(env, 'SELECT * FROM fsm WHERE uid=?', U) || null)], before, 'a look at the prices writes nothing');
    for (const pl of ['y1', 'm3', 'm1']) assert.deepEqual(pk.q[pl + '0'], (({ status, ...q }) => q)(await call('/api/app/quote', { initData: sd, plan: pl })), pl + ': the price shown early is the real one');
    // with Cloudflare's waitUntil the answer does not wait for GitHub
    let later = []; GH.calls = 0;
    const rq = new Request('https://x.workers.dev/api/app/me', { method: 'POST', body: JSON.stringify({ initData: sd }) });
    const r9 = await (await worker.fetch(rq, env, { waitUntil: (p) => later.push(p) })).json();
    assert.ok(r9.ok && r9.me.name === 'Selam' && r9.me.licenses.length === 1 && later.length, 'the same answer, the rest later'); await Promise.all(later);
  }
  j = await call('/api/app/me', { initData: sign({ id: Number(STRANGER), first_name: 'X' }) });
  assert.ok(j.me && !j.me.licenses.length, "someone else never sees it");
  // buttons hand back to the chat
  OUTBOUND.length = 0;
  assert.ok((await call('/api/app/act', { initData: sign({ id: Number(U), first_name: 'Selam' }), act: 'buy', plan: 'm3' })).ok, 'Buy works');
  assert.ok(/3 months/.test(toU().at(-1).body.text) && /Send the payment screenshot here/.test(toU().at(-1).body.text), 'the chat shows the 3-month pay screen');
  assert.ok((await call('/api/app/act', { initData: sign({ id: Number(U), first_name: 'Selam' }), act: 'gift', plan: 'y1' })).ok, 'Gift works');
  assert.ok(/your friend activates it/.test(toU().at(-1).body.text), 'the chat shows the gift pay screen');
  await post(env, msg(Number(U), { id: Number(U) }, { photo: [{ file_id: 'AgAC-app-gift' }] }));
  const o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', U);
  assert.ok(o && /^code-/.test(o.machine_id), 'a gift from the app is a gift order (no Machine ID)');
  assert.equal((await call('/api/app/act', { initData: sign({ id: Number(U), first_name: 'Selam' }), act: 'nonsense' })).status, 400, 'unknown action refused');
  // opened from a link without ever pressing START: the bot cannot write first → the app opens the chat instead
  const NEWU = '890000402';
  FAIL_NEXT = 1;   // Telegram refuses: the user never started the bot
  const nc = await call('/api/app/act', { initData: sign({ id: Number(NEWU), first_name: 'Dawit' }), act: 'buy', plan: 'm1' });
  assert.ok(!nc.ok && nc.error === 'nochat', 'the app is told to open the chat');
  assert.ok(/'\?start=app_' \+ a/.test(html), 'the page opens the bot with /start app_<act>_<plan>');
  OUTBOUND.length = 0;
  await post(env, msg(Number(NEWU), { id: Number(NEWU), first_name: 'Dawit' }, { text: '/start app_buy_m1' }));
  const last = OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === NEWU).at(-1);
  assert.ok(last && /1 month/.test(last.body.text) && /Send the payment screenshot here/.test(last.body.text), '/start app_buy_m1 lands on the same pay screen');
  await post(env, msg(Number(NEWU), { id: Number(NEWU), first_name: 'Dawit' }, { text: '/start app_gift_y1' }));
  assert.ok(/your friend activates it/.test(OUTBOUND.filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === NEWU).at(-1).body.text), '/start app_gift_y1 → the gift pay screen');
  // group posts carry the one link that opens the app anywhere
  assert.ok(/const GROUP_POST_KB = \(\) => \[\s+\[\{ text: '📱[^\n]*\?startapp'/.test(WORKER_SRC), 'group posts: Open the app (?startapp) first');
  ok('mini app: page (CSP) in the private menu only; Telegram-signed login (forged / old refused); own license only; Buy / Gift / Download / My key hand back to the chat; never started the bot → the chat opens with /start app_<act>; group posts open the app (?startapp)');
}

{
  // 🎄 The random gift box (3/5/7/30 days) is gone: no way in, on any date, switch on or off. Only the 7-day gift stays.
  const { env } = fresh();
  const A = Number(ADMIN_ID), U = 880000101;
  const set = (k, v) => env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').bind(k, v).run();
  const day = (n) => new Date(Date.now() + 3 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);
  const last = (uid) => OUTBOUND.filter((x) => /sendMessage|editMessageText/.test(x.method) && String(x.body.chat_id) === String(uid)).at(-1);
  await set('genna_start', day(-1)); await set('genna_end', day(5));
  for (const week of ['0', '1']) {
    await set('trial_week', week);
    assert.notEqual((await api(env, '/api/app/genna', { method: 'POST', body: { initData: '' } })).status, 200, 'the box address is gone');
    await post(env, msg(U, { id: U, first_name: 'Hana' }, { text: '/start genna' }));
    const m = last(U);
    assert.ok(!/ሳጥን|gift box/i.test(m.body.text) && !/#genna/.test(JSON.stringify(m.body.reply_markup || '')), 'no box in the chat');
    assert.ok(week === '1' ? /7 days free/.test(m.body.text) : /not open now/.test(m.body.text), 'the 7-day gift, or "not open"');
    await post(env, msg(A, { id: A }, { text: '/genna 2026-12-30 2027-01-08' }));
    const o = last(A);
    assert.ok(/7 full days/.test(o.body.text) && !/box|Prizes/i.test(o.body.text), 'the owner screen has no box');
    if (week === '0') assert.ok(/admin:trials/.test(JSON.stringify(o.body.reply_markup)), 'it points at the switch');
    await set('genna_start', day(-1)); await set('genna_end', day(5));
  }
  assert.ok(!/genna_boxes|GENNA_PRIZES|\/brand\/genna/.test(WORKER_SRC), 'no box code left');
  const html = await (await api(env, '/app')).text();
  assert.ok(!/gbx|renderGenna|ሳጥኑን/.test(html), 'the app has no box');
  ok('genna: the random gift box is gone everywhere; only the 7-day gift is left');
}

{
  // 2026-12-27: the welcome shows the captions moving; the app's own pictures come from the bot's address.
  const { env } = fresh();
  const hi = async (u) => { OUTBOUND.length = 0; await post(env, msg(u, { id: u, first_name: 'N' }, { text: '/start' })); return OUTBOUND.filter((x) => x.method === 'sendMessage' && !x.refused && String(x.body.chat_id) === String(u)); };
  let m = await hi(880000321);
  assert.ok(m.length === 1 && /\/app\/s\/hero\.mp4\?voice$/.test(m[0].film) && /Welcome to Amharic Captions Pro/.test(m[0].body.caption) && m[0].body.reply_markup.inline_keyboard.length === 1, 'a newcomer: one film, the text under it, one button');
  m = await hi(880000322);
  assert.equal(m[0].film, 'CgAC-film', 'sent again by its file id, not uploaded again');
  FILM_REFUSED = FILM_TEST = true;
  m = await hi(880000323);
  assert.ok(m.length === 1 && !m[0].film && /Welcome to Amharic Captions Pro/.test(m[0].body.text), 'the film refused: the text goes out by itself');
  FILM_REFUSED = false;
  assert.ok(/hero\.mp4\?voice$/.test((await hi(880000324))[0].film), 'a stale file id is forgotten');
  env.ASSETS = { fetch: async (q) => new URL(q.url).pathname === '/film/app-voice.mp4' ? new Response('0123456789') : new Response('', { status: 404 }) };
  let r = await api(env, '/app/s/hero.mp4');
  assert.ok(r.status === 200 && r.headers.get('Content-Type') === 'video/mp4' && r.headers.get('Accept-Ranges') === 'bytes' && (await r.text()) === '0123456789', 'the film');
  r = await api(env, '/app/s/hero.mp4', { headers: { Range: 'bytes=2-4' } });
  assert.ok(r.status === 206 && r.headers.get('Content-Range') === 'bytes 2-4/10' && (await r.text()) === '234', 'iPhone asks for a part');
  r = await api(env, '/app/s/hero.mp4', { headers: { Range: 'bytes=-3' } });
  assert.equal(await r.text(), '789', 'the last bytes');
  assert.equal((await api(env, '/app/s/hero.mp4', { headers: { Range: 'bytes=50-' } })).status, 416, 'past the end');
  for (const p of ['/app/s/evil.js', '/app/s/..%2Fworker.js', '/app/s/hero.mp4.txt']) assert.notEqual((await api(env, p)).status, 200, p);
  // the pictures and fonts the page asks for are really in public/ (Cloudflare sends them)
  const page = await (await api(env, '/app')).text();
  const { existsSync } = await import('node:fs');
  for (const f of ['eth400.woff2', 'eth700.woff2']) assert.ok(existsSync(new URL('../public/app/s/' + f, import.meta.url)), f);
  assert.ok(existsSync(new URL('../public/film/app-voice.mp4', import.meta.url)), 'the film');
  ok('welcome film (once uploaded, then by id; refused → text) and the app pictures (/app/s/, byte ranges, listed names only)');
}

{
  // 🎵 TikTok @amhariccaptions: the app, group posts, the bot profile; ?start=tiktok is counted.
  const { env } = fresh();
  const html = await (await api(env, '/app')).text();
  assert.ok(/id = 'bTik'/.test(html) && html.includes('tiktok.com/@amhariccaptions'), 'the app: Follow on TikTok');
  assert.ok(/const GROUP_POST_KB = \(\) => \[[\s\S]*?TikTok · @amhariccaptions', url: TIKTOK_URL/.test(WORKER_SRC), 'group posts: a TikTok button');
  await worker.scheduled({ cron: '* * * * *' }, env);
  const d = OUTBOUND.find((x) => x.method === 'setMyDescription');
  assert.ok(d && /@amhariccaptions/.test(d.body.description) && d.body.description.length <= 512, 'bot profile names the TikTok account');
  await post(env, msg(880000301, { id: 880000301, first_name: 'T' }, { text: '/start tiktok' }));
  assert.ok(row(env, "SELECT 1 AS x FROM funnel WHERE uid=? AND event='src_tiktok'", '880000301'), '?start=tiktok is counted');
  assert.ok(/Welcome to Amharic Captions Pro/.test(OUTBOUND.filter((x) => x.method === 'sendMessage').at(-1).body.text), 'and shows the usual home');
  // 2026-12-27: other places and single videos, and the owner sees them; the public profile speaks of days in the free week
  for (const [u, a] of [[880000311, 'instagram'], [880000312, 'tiktok_v2'], [880000313, 'banner_abc'], [880000314, 'unknown'], [Number(ADMIN_ID), 'tiktok']]) await post(env, msg(u, { id: u }, { text: '/start ' + a }));
  await env.DB.prepare("INSERT INTO funnel (uid, event) VALUES ('880000312', 'tg_download')").run();
  let sm = OUTBOUND.length; await cb(env, { id: Number(ADMIN_ID) }, 'admin:sales');
  const st0 = OUTBOUND.slice(sm).map((x) => x.body.text || '').join('\n');
  assert.ok(/tiktok: 1 came/.test(st0) && /tiktok_v2: 1 came · 1 got the program · 0 paid/.test(st0) && /instagram: 1 came/.test(st0) && /banner_abc: 1 came/.test(st0) && !/unknown/.test(st0), st0);
  for (const [wk, yes, no] of [['1', /7 ቀን በነጻ/, /ደቂቃ በነጻ|600/], ['0', /\d+ ደቂቃ በነጻ/, /7 ቀን/]]) {
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('trial_week', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(wk).run();
    sm = OUTBOUND.length; await worker.scheduled({ cron: '* * * * *' }, env);
    const pr = OUTBOUND.slice(sm).filter((x) => /setMy(Short)?Description/.test(x.method)).map((x) => x.body.description || x.body.short_description);
    assert.ok(pr.length === 2 && pr.every((x) => yes.test(x) && !no.test(x)), 'profile, week ' + wk + ': ' + JSON.stringify(pr));
  }
  ok('tiktok: @amhariccaptions in the app, group posts and bot profile; ?start=tiktok counted, then the usual home');
}

{
  // 📱 In the app, not the chat: checkout → screenshot upload → order status → code; keys, questions, download.
  const { env } = fresh();
  const A = Number(ADMIN_ID);
  const sign = (user) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - 10), query_id: 'AAE1', user: JSON.stringify(user) });
    const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TG).digest();
    p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
  };
  const call = async (path, body) => { const r = await api(env, path, { method: 'POST', body, headers: { 'CF-Connecting-IP': '203.0.113.140' } }); return { status: r.status, ...(await r.json()) }; };
  const U = 880000401, G = 880000402;
  const as = (id, name) => sign({ id, first_name: name, username: 'u' + id });
  const IMG = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7)]).toString('base64');
  const html = await (await api(env, '/app')).text();
  assert.ok(/id="sheet"/.test(html) && /api\/app\/pay/.test(html) && /api\/app\/keys/.test(html) && !/act\('buy', sel\)/.test(html), 'the app has its own screens (Buy no longer hands over to the chat)');
  // home data: questions and the downloads, in the app
  let j = await call('/api/app/me', { initData: as(U, 'Liya') });
  assert.ok(j.faq.length >= 6 && j.faq.every((f) => f.q && f.a), 'questions come with the app data');
  assert.deepEqual(j.downloads, [], 'no Telegram file yet: no download choices');
  assert.equal((await call('/api/app/quote', { initData: '', plan: 'm1' })).status, 401, 'checkout needs the Telegram login');
  // checkout
  const q = await call('/api/app/quote', { initData: as(U, 'Liya'), plan: 'm1' });
  assert.ok(q.ok && q.plan === 'm1' && q.amount === 500 && q.accounts.length === 3 && q.accounts[0].number && q.name, 'checkout: plan, amount, bank accounts: ' + JSON.stringify(q));
  assert.equal((await call('/api/app/pay', { initData: as(U, 'Liya'), plan: 'm1', image: 'data:image/jpeg;base64,AAAA' })).error, 'image', 'a broken picture is refused');
  OUTBOUND.length = 0;
  const pay = await call('/api/app/pay', { initData: as(U, 'Liya'), plan: 'm1', image: IMG });
  assert.ok(pay.ok && pay.order && pay.order.status === 'pending' && pay.order.pos === 1 && pay.order.label.en === '1 month', 'screenshot sent: the order is waiting: ' + JSON.stringify(pay));
  const o = row(env, 'SELECT * FROM orders WHERE uid=?', String(U));
  assert.ok(o.plan === 'm1' && o.amount_etb === 500 && /^code-/.test(o.machine_id) && /^AgAC-up/.test(o.photo_key), 'booked like a chat order (plan, price, phone order, the uploaded picture)');
  assert.ok(OUTBOUND.some((x) => x.method === 'sendPhoto' && String(x.body.chat_id) === String(A) && x.body.photo === o.photo_key), 'the admin card shows the screenshot');
  assert.ok(OUTBOUND.some((x) => x.method === 'sendPhoto' && String(x.body.chat_id) === String(U)), 'the chat keeps the screenshot too');
  j = await call('/api/app/me', { initData: as(U, 'Liya') });
  assert.ok(j.me.order && j.me.order.id === o.id && j.me.order.status === 'pending', 'home shows the order being checked');
  // a second picture replaces the proof, no second order
  assert.ok((await call('/api/app/pay', { initData: as(U, 'Liya'), plan: 'm1', image: IMG })).ok, 'a new picture');
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM orders WHERE uid=?', String(U)).n, 1, 'replaces the proof, no second order');
  // approval → the code in the app
  await cb(env, { id: A }, `approve:${o.id}`);
  const st = await call('/api/app/order', { initData: as(U, 'Liya') });
  assert.ok(st.order.status === 'approved' && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(st.order.code) && !st.order.used, 'approved: the code shows in the app: ' + JSON.stringify(st.order));
  const k = await call('/api/app/keys', { initData: as(U, 'Liya') });
  assert.ok(k.ok && k.codes.includes(st.order.code), 'My key in the app lists the code');
  // a gift from the app
  const gq = await call('/api/app/quote', { initData: as(G, 'Meron'), plan: 'y1', gift: 1 });
  assert.ok(gq.ok && gq.gift && gq.amount === 2500, 'gift checkout');
  const gp = await call('/api/app/pay', { initData: as(G, 'Meron'), plan: 'y1', gift: 1, image: IMG });
  assert.ok(gp.ok && gp.order.gift, 'the order is a gift');
  // never pressed START: the app falls back to the chat link
  FAIL_NEXT = 1;
  assert.equal((await call('/api/app/pay', { initData: as(880000403, 'N'), plan: 'm1', image: IMG })).error, 'nochat', 'bot cannot write first: nochat');
  // download: the file to the chat, the app stays open
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('tgfile_win_x64', ?)").bind(JSON.stringify({ file_id: 'BQAC-win', name: 'amharic-captions-win-x64.zip', size: 700 * 1048576 })).run();
  j = await call('/api/app/me', { initData: as(U, 'Liya') });
  assert.ok(j.downloads.length === 1 && j.downloads[0].t === 'win-x64' && j.downloads[0].mb === 700, 'download choices');
  OUTBOUND.length = 0;
  assert.ok((await call('/api/app/act', { initData: as(U, 'Liya'), act: 'dlf', t: 'win-x64' })).ok, 'download chosen in the app');
  assert.ok(OUTBOUND.some((x) => x.method === 'sendDocument' && String(x.body.chat_id) === String(U) && x.body.document === 'BQAC-win'), 'the file goes to the chat');
  assert.equal((await call('/api/app/act', { initData: as(U, 'Liya'), act: 'dlf', t: '../x' })).status, 400, 'unknown target refused');
  ok('in-app: questions and downloads in the app data; checkout with bank accounts; the screenshot uploads from the app and books the same order (admin card, chat copy); a new picture replaces the proof; status and the code after approval; My key; gifts; nochat fallback; download sends the file while the app stays open');
}

{
  // 🔗 A gift key has no Telegram account: its holder adds it in the app, and My key shows it.
  const { env } = fresh();
  const sign = (user) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - 10), query_id: 'AAE1', user: JSON.stringify(user) });
    const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TG).digest();
    p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
  };
  const call = async (path, body) => { const r = await api(env, path, { method: 'POST', body, headers: { 'CF-Connecting-IP': '203.0.113.141' } }); return { status: r.status, ...(await r.json()) }; };
  const F = 880000501, X = 880000502;
  const MID = 'c0ffee12ab34cd56', EXP = '20271231', KEY = keyFor(MID, EXP);
  await env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, '🎁 gift', ?, ?, 'gift', '')").bind(MID, EXP, KEY).run();
  let j = await call('/api/app/me', { initData: sign({ id: F, first_name: 'Dawit' }) });
  assert.equal(j.me.licenses.length, 0, 'a gift key is not linked to anyone yet');
  assert.equal((await call('/api/app/claim', { initData: sign({ id: F, first_name: 'Dawit' }), key: 'hello' })).error, 'format', 'not a key');
  assert.equal((await call('/api/app/claim', { initData: sign({ id: F, first_name: 'Dawit' }), key: KEY.slice(0, -1) + (KEY.endsWith('0') ? '1' : '0') })).error, 'unknown', 'a wrong key is not found');
  const pasted = ' ' + KEY.toLowerCase().replace(/-/g, ' ') + ' ';   // pasted any which way
  assert.ok((await call('/api/app/claim', { initData: sign({ id: F, first_name: 'Dawit' }), key: pasted })).ok, 'the key links');
  assert.equal(row(env, 'SELECT uid FROM customers WHERE machine_id=?', MID).uid, String(F), 'linked to this account');
  j = await call('/api/app/me', { initData: sign({ id: F, first_name: 'Dawit' }) });
  assert.ok(j.me.licenses.length === 1 && j.me.licenses[0].active && j.me.licenses[0].until, 'home shows the license');
  const k = await call('/api/app/keys', { initData: sign({ id: F, first_name: 'Dawit' }) });
  assert.ok(k.licenses.length === 1 && k.licenses[0].key === KEY, 'My key shows it');
  assert.equal((await call('/api/app/claim', { initData: sign({ id: X, first_name: 'X' }), key: KEY })).error, 'taken', 'someone else cannot take it over');
  assert.equal(row(env, 'SELECT uid FROM customers WHERE machine_id=?', MID).uid, String(F), 'still the first holder');
  assert.equal((await call('/api/app/claim', { initData: '', key: KEY })).status, 401, 'needs the Telegram login');
  ok('app: a gift key links to its holder with "Add my key" (any paste format; wrong / taken keys refused)');
}

{
  // 🔁 Renewing from the app: the license's own computer is extended (nothing to type);
  // a code typed on a computer with a timed license adds the days; gift codes shown apart.
  const { env } = fresh();
  const A = Number(ADMIN_ID);
  const sign = (user) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - 10), query_id: 'AAE1', user: JSON.stringify(user) });
    const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TG).digest();
    p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
  };
  let ipn = 150;
  const call = async (path, body) => { const r = await api(env, path, { method: 'POST', body, headers: { 'CF-Connecting-IP': '203.0.113.' + (ipn++) } }); return { status: r.status, ...(await r.json()) }; };
  const IMG = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7)]).toString('base64');
  const plusDays = (ymd8, d) => { const t = Date.UTC(+ymd8.slice(0, 4), +ymd8.slice(4, 6) - 1, +ymd8.slice(6, 8)) + d * 86400000; return new Date(t).toISOString().slice(0, 10).replace(/-/g, ''); };
  // 1. an ENDED license, renewed from the app
  const U = 880000601, M = 'aa11bb22cc33dd44', OLD = '20261201';
  await env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'x', ?, ?, 'sold', ?)").bind(M, OLD, keyFor(M, OLD), String(U)).run();
  const q = await call('/api/app/quote', { initData: sign({ id: U, first_name: 'Abel' }), plan: 'y1' });
  assert.ok(q.renew && q.renew.mid8 === M.slice(0, 8) && q.renew.ended, 'checkout says: renews your license on this computer: ' + JSON.stringify(q.renew));
  assert.ok((await call('/api/app/pay', { initData: sign({ id: U, first_name: 'Abel' }), plan: 'y1', image: IMG })).ok, 'paid');
  let o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', String(U));
  assert.equal(o.machine_id, M, 'the order is for the license computer (no code)');
  await cb(env, { id: A }, `approve:${o.id}`);
  let c = row(env, 'SELECT * FROM customers WHERE machine_id=?', M);
  assert.ok(c.expiry === yearEnd() && c.key === keyFor(M, c.expiry) && c.uid === String(U), 'renewed: a year from today, new key: ' + c.expiry);
  assert.ok(!(await call('/api/app/order', { initData: sign({ id: U, first_name: 'Abel' }) })).order.code, 'no code to type');
  // 2. "for another computer" → an activation code
  const q2 = await call('/api/app/quote', { initData: sign({ id: U, first_name: 'Abel' }), plan: 'm1', other: 1 });
  assert.ok(!q2.renew && q2.other, 'for another computer: no renewal');
  assert.ok((await call('/api/app/pay', { initData: sign({ id: U, first_name: 'Abel' }), plan: 'm1', other: 1, image: IMG })).ok, 'paid for a new computer');
  o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', String(U));
  assert.ok(/^code-/.test(o.machine_id), 'a code order');
  // 3. an ACTIVE license: the days are added on top
  const V = 880000602, VM = 'ee55ff66aa77bb88', VE = yearEnd(40);
  await env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'v', ?, ?, 'sold', ?)").bind(VM, VE, keyFor(VM, VE), String(V)).run();
  const q3 = await call('/api/app/quote', { initData: sign({ id: V, first_name: 'V' }), plan: 'm3' });
  assert.ok(q3.renew && !q3.renew.ended && q3.renew.bonus === 7, 'active: extends, +7 early bonus shown');
  await call('/api/app/pay', { initData: sign({ id: V, first_name: 'V' }), plan: 'm3', image: IMG });
  o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', String(V));
  const nB = OUTBOUND.length;
  await cb(env, { id: A }, `approve:${o.id}`);
  assert.ok(OUTBOUND.slice(nB).some((x) => String(x.body.chat_id) === String(V) && /\+7 free days for renewing/.test(x.body.text || '')), 'told: +7 free days for renewing early');
  assert.equal(row(env, 'SELECT expiry FROM customers WHERE machine_id=?', VM).expiry, plusDays(VE, 90 + 7), 'the 40 days left are kept, 90 added (+7 early bonus)');
  // 4. a code typed on a computer whose license ENDED: the days are added (was "already licensed")
  const W = 880000603, WM = '0123abcd4567ef89', WE = '20261101';
  await env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'w', ?, ?, 'sold', ?)").bind(WM, WE, keyFor(WM, WE), String(W)).run();
  await call('/api/app/pay', { initData: sign({ id: W, first_name: 'W' }), plan: 'm1', other: 1, image: IMG });
  o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', String(W));
  await cb(env, { id: A }, `approve:${o.id}`);
  const code = row(env, 'SELECT code FROM activation_codes WHERE order_id=?', o.id).code;
  const red = await call('/api/redeem', { mid: WM, code });
  c = row(env, 'SELECT * FROM customers WHERE machine_id=?', WM);
  assert.ok(red.ok && red.key === c.key && c.expiry === yearEnd(30) && c.uid === String(W), 'the code renews the ended computer: ' + JSON.stringify(red) + ' ' + c.expiry);
  // a forever license still refuses a code
  const FM = '99aa88bb77cc66dd';
  await env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'f', '00000000', ?, 'sold', '1')").bind(FM, keyFor(FM, '00000000')).run();
  await call('/api/app/pay', { initData: sign({ id: 880000604, first_name: 'F' }), plan: 'm1', image: IMG });
  o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', '880000604');
  await cb(env, { id: A }, `approve:${o.id}`);
  const code2 = row(env, 'SELECT code FROM activation_codes WHERE order_id=?', o.id).code;
  assert.equal((await call('/api/redeem', { mid: FM, code: code2 })).reason, 'already_licensed', 'a forever license needs no code');
  // 5. a gift code is shown as a gift, not as "your code"
  const G = 880000605;
  await call('/api/app/pay', { initData: sign({ id: G, first_name: 'G' }), plan: 'y1', gift: 1, image: IMG });
  o = row(env, 'SELECT * FROM orders WHERE uid=? ORDER BY id DESC LIMIT 1', String(G));
  await cb(env, { id: A }, `approve:${o.id}`);
  const k = await call('/api/app/keys', { initData: sign({ id: G, first_name: 'G' }) });
  assert.ok(k.gifts.length === 1 && k.codes.length === 0, 'the gift code is listed as a gift: ' + JSON.stringify(k));
  assert.equal((await call('/api/app/me', { initData: sign({ id: G, first_name: 'G' }) })).me.codes, 0, 'home does not say "your code is ready"');
  ok('app renewals: an ended or active license is extended on its own computer (days kept, nothing to type); "another computer" gets a code; a code typed on a timed license adds the days; forever still refuses; gift codes shown as gifts');
}

{
  // 🎬 Guide videos: the owner sends one with a caption; the app plays it, the bot sends it after a download.
  const { env } = fresh();
  const A = Number(ADMIN_ID);
  const sign = (user) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - 10), query_id: 'AAE1', user: JSON.stringify(user) });
    const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TG).digest();
    p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
  };
  const call = async (path, body) => { const r = await api(env, path, { method: 'POST', body, headers: { 'CF-Connecting-IP': '203.0.113.170' } }); return { status: r.status, ...(await r.json()) }; };
  const U = 880000701;
  let j = await call('/api/app/me', { initData: sign({ id: U, first_name: 'L' }) });
  assert.deepEqual(j.videos, [], 'no video yet');
  // a customer's video, or the owner's without a caption, is not a guide
  let n = OUTBOUND.length;
  await post(env, msg(A, { id: A }, { video: { file_id: 'BAAC-nocap', file_size: 5e6, duration: 79 } }));
  assert.ok(!row(env, "SELECT value FROM settings WHERE key='tgvid_install'"), 'no caption: not saved');
  await post(env, msg(U, { id: U }, { video: { file_id: 'BAAC-cust', file_size: 5e6, duration: 79 }, caption: 'install' }));
  assert.ok(!row(env, "SELECT value FROM settings WHERE key='tgvid_install'"), 'a customer cannot set it');
  // the owner sends the install video
  n = OUTBOUND.length;
  await post(env, msg(A, { id: A }, { video: { file_id: 'BAAC-inst', file_size: 12 * 1048576, duration: 79 }, caption: 'Install' }));
  assert.ok(OUTBOUND.slice(n).some((x) => String(x.body.chat_id) === String(A) && /Saved as the install video/.test(x.body.text || '') && /1:19/.test(x.body.text || '')), 'owner told');
  j = await call('/api/app/me', { initData: sign({ id: U, first_name: 'L' }) });
  assert.deepEqual(j.videos, [{ k: 'install', label: '📲 Install · አጫጫን', dur: 79, play: true }], 'the app lists it');
  // the app plays it from /v/, streamed from Telegram (the token stays on the server)
  const v = await api(env, '/v/install.mp4', { headers: { Range: 'bytes=0-' } });
  assert.ok((v.status === 200 || v.status === 206) && v.headers.get('Content-Type') === 'video/mp4' && v.headers.get('Accept-Ranges') === 'bytes', 'plays: ' + v.status);
  assert.equal((await v.text()), 'MP4DATA', 'the video bytes');
  assert.equal((await api(env, '/v/premiere.mp4')).status, 404, 'a video not sent yet');
  assert.equal((await api(env, '/v/hack.mp4')).status, 404, 'unknown name');
  // after a download the bot sends the file and nothing else
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('tgfile_win_x64', ?)").bind(JSON.stringify({ file_id: 'BQAC-win', name: 'amharic-captions-win-x64.zip', size: 700 * 1048576 })).run();
  n = OUTBOUND.length;
  await call('/api/app/act', { initData: sign({ id: U, first_name: 'L' }), act: 'dlf', t: 'win-x64' });
  const sent = OUTBOUND.slice(n).filter((x) => String(x.body.chat_id) === String(U)).map((x) => x.method);
  assert.ok(sent.includes('sendDocument') && !sent.includes('sendVideo'), 'the file only; the video is sent when they ask: ' + sent);
  // "watch in the chat"
  n = OUTBOUND.length;
  assert.ok((await call('/api/app/act', { initData: sign({ id: U, first_name: 'L' }), act: 'vid', t: 'install' })).ok, 'sent to the chat');
  assert.ok(OUTBOUND.slice(n).some((x) => x.method === 'sendVideo' && x.body.video === 'BAAC-inst'), 'the install video');
  // over 20 MB: the chat only
  await post(env, msg(A, { id: A }, { video: { file_id: 'BAAC-big', file_size: 40 * 1048576, duration: 200 }, caption: 'premiere' }));
  j = await call('/api/app/me', { initData: sign({ id: U, first_name: 'L' }) });
  assert.ok(j.videos.find((x) => x.k === 'premiere').play === false, 'too big to play in the app');
  assert.equal((await api(env, '/v/premiere.mp4')).status, 404, 'not streamed');
  assert.ok(/media-src 'self'/.test((await api(env, '/app')).headers.get('Content-Security-Policy') || ''), 'the app may play its own videos');
  ok('guide videos: the owner sends one with a caption (customers / no caption ignored); the app lists it and plays it from /v/ (streamed, Range); a download sends the file only; "watch in the chat"; over 20 MB plays in the chat only');
}

{
  // 💬 Support chat in the app: question → admin card (who, license) → admin reply → app thread + chat.
  const { env } = fresh();
  const A = Number(ADMIN_ID);
  const sign = (user) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - 10), query_id: 'AAE1', user: JSON.stringify(user) });
    const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TG).digest();
    p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
  };
  const call = async (path, body) => { const r = await api(env, path, { method: 'POST', body, headers: { 'CF-Connecting-IP': '203.0.113.180' } }); return { status: r.status, ...(await r.json()) }; };
  const U = 880000801, MID = 'ab12cd34ef56ab78';
  const me = sign({ id: U, first_name: 'Selam', username: 'selam_e' });
  await env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, 'x', '20271222', ?, 'sold', ?)").bind(MID, keyFor(MID, '20271222'), String(U)).run();
  assert.equal((await call('/api/app/support', { initData: me, text: '   ' })).error, 'empty', 'nothing to send');
  assert.equal((await call('/api/app/support', { initData: '', text: 'hi' })).status, 401, 'needs the Telegram login');
  let n = OUTBOUND.length;
  const s1 = await call('/api/app/support', { initData: me, text: 'ቁልፌ አልሰራም <b>help</b>' });
  assert.ok(s1.ok && s1.msgs.length === 1 && s1.msgs[0].dir === 'in' && s1.msgs[0].text === 'ቁልፌ አልሰራም <b>help</b>', 'saved in the thread');
  const card = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(A) && /Support · from the app/.test(x.body.text || ''));
  assert.ok(card && card.body.text.includes('Selam (@selam_e)') && card.body.text.includes(MID) && card.body.text.includes('until 2027-12-21') && card.body.text.includes('&lt;b&gt;help'), 'the admin sees who, the license, the question (escaped): ' + (card && card.body.text));
  assert.ok(JSON.stringify(card.body.reply_markup).includes('admin:sup:' + U), 'with ✍️ Reply');
  // the admin answers by replying to the card
  n = OUTBOUND.length;
  await post(env, msg(A, { id: A }, { text: 'Reinstall, then paste the key again 🙏', reply_to_message: { message_id: card.id } }));
  const toU = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(U));
  assert.ok(toU && /Support/.test(toU.body.text) && toU.body.text.includes('Reinstall') && JSON.stringify(toU.body.reply_markup).includes('#support'), 'the customer gets the answer in the chat, with Reply in the app');
  // home shows 1 unread; opening the thread reads it
  let j = await call('/api/app/me', { initData: me });
  assert.equal(j.me.unread, 1, 'one unread answer');
  const t = await call('/api/app/thread', { initData: me });
  assert.ok(t.msgs.length === 2 && t.msgs[1].dir === 'out' && t.msgs[1].text.includes('Reinstall'), 'the thread has the answer');
  j = await call('/api/app/me', { initData: me });
  assert.equal(j.me.unread, 0, 'read');
  // ✍️ Reply, then the next text goes to the customer; a command cancels it
  await cb(env, { id: A }, 'admin:sup:' + U, { chatId: A });
  await post(env, msg(A, { id: A }, { text: '/stats' }));
  n = OUTBOUND.length;
  await post(env, msg(A, { id: A }, { text: 'this is not for the customer' }));
  assert.ok(!OUTBOUND.slice(n).some((x) => String(x.body.chat_id) === String(U)), 'a command cancelled the reply');
  await cb(env, { id: A }, 'admin:sup:' + U, { chatId: A });
  n = OUTBOUND.length;
  await post(env, msg(A, { id: A }, { text: 'Second answer' }));
  assert.ok(OUTBOUND.slice(n).some((x) => String(x.body.chat_id) === String(U) && x.body.text.includes('Second answer')), '✍️ Reply sends the next text');
  // a customer cannot use the admin button
  await cb(env, { id: U }, 'admin:sup:' + A, { chatId: U });
  assert.ok(!(env.AMH_KV && (await env.AMH_KV.get('supto:' + U))), 'not for customers');
  // a screenshot reaches the admin as a photo with the card under it
  n = OUTBOUND.length;
  const IMG = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7)]).toString('base64');
  const s2 = await call('/api/app/support', { initData: me, text: '', image: IMG });
  assert.ok(s2.ok && s2.msgs[s2.msgs.length - 1].photo, 'screenshot in the thread');
  assert.ok(OUTBOUND.slice(n).some((x) => x.method === 'sendPhoto' && String(x.body.chat_id) === String(A)), 'the admin gets the picture');
  ok('support chat: a question from the app reaches the admin with who / license / order (escaped) and ✍️ Reply; a reply to the card or ✍️ Reply goes to the customer (chat + app thread); unread count; a command cancels; customers cannot reply as admin; screenshots');
}

{
  // 🆕 What's new in the app: the newest entry of the panel's own WHATS_NEW at the latest release.
  const { env } = fresh();
  GH.status = 200; GH.body = { tag_name: 'v1.95.90' }; GH.page = '';
  GH.raw = { 'https://raw.githubusercontent.com/kaleb21-19/amharic_caption/v1.95.90/panel/js/main.js':
    "const X = 1;\nconst WHATS_NEW = {\n  '1.95.72': {\n    banner: {\n      am: '💬 ጥያቄ ካለዎት ይጻፉልን። ፈቃድዎ እንደቀድሞው ይቀጥላል።',\n      en: '💬 A question? Message us. Your license stays the same.',\n    },\n    items: [\n      { am: 'አንድ', en: 'One \\'quoted\\'' },\n      { am: 'ሁለት', en: 'Two', try: 'x' },\n      { am: 'ሦስት', en: 'Three' },\n      { am: 'አራት', en: 'Four' },\n    ],\n  },\n  '1.95.71': { banner: { am: 'old', en: 'old' }, items: [] },\n};\n" };
  const r = await api(env, '/api/app/me', { method: 'POST', body: { initData: '' }, headers: { 'CF-Connecting-IP': '203.0.113.181' } });
  const j = await r.json();
  assert.ok(j.news, 'news present: ' + JSON.stringify(j.news));
  assert.equal(j.news.v, '1.95.72'); assert.equal(j.news.latest, '1.95.90');
  assert.equal(j.news.en, '💬 A question? Message us.', 'the license sentence is dropped, the full stop kept');
  assert.equal(j.news.am, '💬 ጥያቄ ካለዎት ይጻፉልን።');
  assert.deepEqual(j.news.items.map((x) => x.en), ["One 'quoted'", 'Two', 'Three'], 'three items at most, escapes undone');
  // a release without the list: no card, no error
  const { env: e2 } = fresh();
  GH.body = { tag_name: 'v1.95.91' };
  const j2 = await (await api(e2, '/api/app/me', { method: 'POST', body: { initData: '' }, headers: { 'CF-Connecting-IP': '203.0.113.182' } })).json();
  assert.ok(j2.ok && !j2.news, 'no list → no card');
  GH.raw = {}; GH.body = { tag_name: 'v1.8.0' };
  ok("what's new: the app shows the newest WHATS_NEW entry of the latest release (bilingual, license line dropped, 3 items); none when missing");
}

{
  // 🎁 Invite friends pays in free days: a year → +30 days on the inviter's license, automatic on approve.
  const { env } = fresh();
  const A = Number(ADMIN_ID);
  const sign = (user) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - 10), query_id: 'AAE1', user: JSON.stringify(user) });
    const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TG).digest();
    p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
  };
  const me = async (initData, extra = {}) => (await api(env, '/api/app/me', { method: 'POST', body: { initData, ...extra }, headers: { 'CF-Connecting-IP': '203.0.113.190' } })).json();
  const INV = 880000901, FR = 880000902, MID = 'dd44dd44dd44dd44', FMID = 'ee55ee55ee55ee55';
  const exp = yearEnd(100);
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, '@liya', ?, ?, 'sold', ?)").bind(MID, exp, keyFor(MID, exp), String(INV)).run();
  const inv = sign({ id: INV, first_name: 'Liya' });
  let j = await me(inv);
  assert.equal(j.me.invite, null, 'programme OFF: no invite card');
  await cb(env, { id: A }, 'admin:ref-toggle', { chatId: A });
  j = await me(inv);
  const v = j.me.invite;
  assert.ok(v && /startapp=r_[A-Z2-9]{7}$/.test(v.link) && v.days.y1 === 30 && v.cash === 0 && v.discount === 200 && v.friends.length === 0, 'invite card: app link, +30 days, no cash: ' + JSON.stringify(v));
  assert.ok(v.share.startsWith('https://t.me/share/url?') && v.share.includes(encodeURIComponent(v.link)), 'share link');
  const ref = v.link.split('startapp=')[1];
  // the friend opens the app from the link: who invited them + the discount
  const fr = sign({ id: FR, first_name: 'Selam' });
  j = await me(fr, { ref });
  assert.deepEqual(j.invited, { discount: 200, name: 'Liya' }, 'friend sees "Liya invited you, 200 off"');
  assert.equal(row(env, 'SELECT friend_name FROM referrals WHERE friend_uid=?', String(FR)).friend_name, 'Selam');
  j = await me(inv);
  assert.deepEqual(j.me.invite.friends.map((f) => [f.name, f.bought]), [['Selam', false]], 'inviter sees Selam opened');
  // the friend buys a year (2,300) and the owner approves
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, referrer_uid, discount_etb, reward_etb, plan) VALUES (?, 'selam', ?, '', '', ?, 'pending', 2300, ?, 200, 300, 'y1')")
    .bind(String(FR), FMID, String(FR), String(INV)).run();
  const oid = row(env, 'SELECT id FROM orders WHERE uid=?', String(FR)).id;
  const n = OUTBOUND.length;
  await cb(env, { id: A }, `approve:${oid}`, { chatId: A });
  const want = (() => { const d = new Date(Date.UTC(+exp.slice(0, 4), +exp.slice(4, 6) - 1, +exp.slice(6, 8)) + 30 * 86400000); return d.toISOString().slice(0, 10).replace(/-/g, ''); })();
  const c = row(env, 'SELECT expiry, key FROM customers WHERE machine_id=?', MID);
  assert.equal(c.expiry, want, '+30 days on the inviter license');
  assert.equal(c.key, keyFor(MID, want), 'a new key for the new date');
  const rw = row(env, 'SELECT status, days FROM referral_rewards WHERE order_id=?', oid);
  assert.deepEqual([rw.status, rw.days], ['days', 30], 'reward recorded as days, not cash');
  const note = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(INV) && /30 free days/.test(x.body.text || ''));
  assert.ok(note && note.body.text.includes('Selam') && note.body.text.includes('30 free days'), 'inviter told: Selam bought, +30 days');
  // a second approve tap adds nothing more
  await cb(env, { id: A }, `approve:${oid}`, { chatId: A });
  assert.equal(row(env, 'SELECT expiry FROM customers WHERE machine_id=?', MID).expiry, want, 'once only');
  // nothing to pay in cash
  await cb(env, { id: A }, 'admin:ref-pay', { chatId: A });
  assert.ok(!OUTBOUND.at(-1).body.text.includes('Liya') && !OUTBOUND.at(-1).body.text.includes(String(INV)), 'no cash payout for days');
  j = await me(inv);
  assert.deepEqual([j.me.invite.bought, j.me.invite.totalDays, j.me.invite.friends[0].days], [1, 30, 30], 'app shows +30 days added');
  // a 1-month friend: +7
  const FR2 = 880000903;
  env.DB.prepare('INSERT INTO referrals (friend_uid, referrer_uid, code) VALUES (?, ?, ?)').bind(String(FR2), String(INV), ref.slice(2)).run();
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, referrer_uid, discount_etb, reward_etb, plan) VALUES (?, 'b', 'ff66ff66ff66ff66', '', '', ?, 'pending', 450, ?, 50, 100, 'm1')")
    .bind(String(FR2), String(FR2), String(INV)).run();
  await cb(env, { id: A }, `approve:${row(env, 'SELECT id FROM orders WHERE uid=?', String(FR2)).id}`, { chatId: A });
  assert.equal(row(env, 'SELECT days FROM referral_rewards WHERE friend_uid=?', String(FR2)).days, 7, '1 month → +7');
  ok('invite friends: free days — app card with app link + share; the friend sees who invited them and the discount; approve adds +30 (year) / +7 (month) to the inviter license once, with a new key and a message; no cash payout; the app lists the friends');
}

{
  // ✅ Get started: Paid → Downloaded → Activated after the latest approved order; not for renewals or gifts.
  const { env } = fresh();
  const sign = (user) => {
    const p = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000) - 10), query_id: 'AAE1', user: JSON.stringify(user) });
    const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(TG).digest();
    p.set('hash', createHmac('sha256', secret).update(dcs).digest('hex'));
    return p.toString();
  };
  const st = async (u) => (await (await api(env, '/api/app/me', { method: 'POST', body: { initData: sign({ id: u, first_name: 'X' }) }, headers: { 'CF-Connecting-IP': '203.0.113.200' } })).json()).me.start;
  const U = 880001001, MID = 'ab34ab34ab34ab34';
  assert.equal(await st(U), null, 'no order: no checklist');
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, plan, created_at) VALUES (?, 'u', ?, '', '', ?, 'approved', 2500, 'y1', datetime('now', '-1 hour'))").bind(String(U), MID, String(U)).run();
  let g = await st(U);
  assert.ok(g && !g.code && !g.dl && !g.act, 'approved: paid only ' + JSON.stringify(g));
  env.DB.prepare("INSERT INTO funnel (uid, event) VALUES (?, 'tg_download')").bind(String(U)).run();
  g = await st(U); assert.ok(g.dl && !g.act, 'downloaded');
  env.DB.prepare("INSERT INTO key_activations (key, ip, mid) VALUES ('k1', '1.2.3.4', ?)").bind(MID).run();
  g = await st(U); assert.ok(g.dl && g.act, 'activated');
  // someone who tried the program has it: never told to install it again
  const T = 880001004;
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, plan) VALUES (?, 't', 'code-tttt2345', '', '', ?, 'approved', 2500, 'y1')").bind(String(T), String(T)).run();
  assert.equal((await st(T)).dl, false, 'not yet');
  env.DB.prepare("INSERT INTO trial_grants (uid, machine_id, seconds_total) VALUES (?, 'aa11aa11aa11aa11', 1200)").bind(String(T)).run();
  assert.equal((await st(T)).dl, true, 'the trial ran on their computer: the program is there');
  // a renewal of a computer already in use: no checklist
  const R = 880001002, RM = 'cd56cd56cd56cd56';
  env.DB.prepare("INSERT INTO key_activations (key, ip, mid, first_seen) VALUES ('k2', '1.2.3.5', ?, datetime('now', '-60 days'))").bind(RM).run();
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, plan) VALUES (?, 'r', ?, '', '', ?, 'approved', 2500, 'y1')").bind(String(R), RM, String(R)).run();
  assert.equal(await st(R), null, 'renewal: no checklist');
  // a phone order (code): activated when the code is redeemed
  const C = 880001003;
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, plan) VALUES (?, 'c', 'code-abcd2345', '', '', ?, 'approved', 2500, 'y1')").bind(String(C), String(C)).run();
  const oid = row(env, 'SELECT id FROM orders WHERE uid=?', String(C)).id;
  env.DB.prepare("INSERT INTO activation_codes (code, order_id, uid, expiry) VALUES ('ABCD-2345', ?, ?, '20271224')").bind(oid, String(C)).run();
  g = await st(C); assert.ok(g && g.code && !g.act, 'code order: not yet');
  env.DB.prepare("UPDATE activation_codes SET redeemed_mid = 'ef78ef78ef78ef78', redeemed_at = datetime('now') WHERE order_id = ?").bind(oid).run();
  g = await st(C); assert.ok(g.code && g.act && g.dl, 'code redeemed: activated (and so downloaded)');
  ok('get started: approved order → Paid; the bot download → Downloaded; the key used / the code redeemed → Activated; no checklist for renewals of a computer in use');
}

{
  // 🎁 A forever inviter gets a gift code (N days for someone else) instead of cash.
  const { env } = fresh();
  const A = Number(ADMIN_ID);
  const INV = 880001101, FR = 880001102, MID = 'aa77aa77aa77aa77';
  env.DB.prepare("INSERT INTO customers (machine_id, name, expiry, key, status, uid) VALUES (?, '@old', '00000000', 'k', 'sold', ?)").bind(MID, String(INV)).run();
  await cb(env, { id: A }, 'admin:ref-toggle', { chatId: A });
  env.DB.prepare("INSERT INTO referral_codes (uid, code) VALUES (?, 'GIFTME7')").bind(String(INV)).run();
  env.DB.prepare("INSERT INTO referrals (friend_uid, referrer_uid, code) VALUES (?, ?, 'GIFTME7')").bind(String(FR), String(INV)).run();
  env.DB.prepare("INSERT INTO orders (uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, referrer_uid, discount_etb, reward_etb, plan) VALUES (?, 'f', 'bb88bb88bb88bb88', '', '', ?, 'pending', 2300, ?, 200, 300, 'y1')").bind(String(FR), String(FR), String(INV)).run();
  const oid = row(env, 'SELECT id FROM orders WHERE uid=?', String(FR)).id;
  const n = OUTBOUND.length;
  await cb(env, { id: A }, `approve:${oid}`, { chatId: A });
  const rw = row(env, 'SELECT status, days FROM referral_rewards WHERE order_id=?', oid);
  assert.deepEqual([rw.status, rw.days], ['gift', 30], 'reward = a 30-day gift, not cash');
  const ac = row(env, 'SELECT * FROM activation_codes WHERE order_id=?', -oid);
  assert.ok(ac && ac.uid === String(INV), 'a gift code for the inviter');
  const note = OUTBOUND.slice(n).find((x) => String(x.body.chat_id) === String(INV) && (x.body.text || '').includes(ac.code));
  assert.ok(note && /30 free days to give/.test(note.body.text), 'the inviter gets the code');
  await cb(env, { id: A }, `approve:${oid}`, { chatId: A });
  assert.equal(row(env, 'SELECT COUNT(*) AS n FROM activation_codes WHERE order_id=?', -oid).n, 1, 'once');
  // the inviter's own (forever) computer cannot use it; a friend's new computer gets 30 days from today
  let r = await (await api(env, '/api/redeem', { method: 'POST', body: { code: ac.code, mid: MID }, headers: { 'CF-Connecting-IP': '203.0.113.210' } })).json();
  assert.equal(r.reason, 'already_licensed', 'not for a forever computer');
  const NEW = 'cc99cc99cc99cc99';
  r = await (await api(env, '/api/redeem', { method: 'POST', body: { code: ac.code, mid: NEW }, headers: { 'CF-Connecting-IP': '203.0.113.211' } })).json();
  const want = yearEnd(30);
  const c = row(env, 'SELECT expiry, uid, name FROM customers WHERE machine_id=?', NEW);
  assert.ok(r.ok && c.expiry === want && c.uid === '' && c.name === '🎁 invite gift', '30 days from activation for the friend: ' + JSON.stringify([r, c, want]));
  // nothing to pay in cash
  await cb(env, { id: A }, 'admin:ref-pay', { chatId: A });
  assert.ok(!OUTBOUND.at(-1).body.text.includes(String(INV)), 'no cash payout');
  ok('invite friends: a forever inviter gets a 30-day gift code (once) instead of cash; it gives a new computer 30 days from activation, never their own forever computer');
}

{
  // 💰 Paid but not working yet (2026-12-26): nobody who paid is deleted, forgotten or asked to buy again.
  const { env } = fresh();
  const A = Number(ADMIN_ID), PAID = 880000701, WAIT = 880000702, GIFT = 880000703, DONE = 880000704;
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a).run();
  const texts = (from, uid) => OUTBOUND.slice(from).filter((x) => x.method === 'sendMessage' && String(x.body.chat_id) === String(uid)).map((x) => x.body.text);
  const order = async (id, uid, status, days, plan, code, exp) => {
    await q("INSERT INTO orders (id, uid, username, machine_id, ref, photo_key, chat_id, status, amount_etb, plan, created_at) VALUES (?,?,?,?,'','',?,?,500,?,datetime('now',?))",
      id, String(uid), 'u' + id, 'code-' + String(code).replace('-', '').toLowerCase(), String(uid), status, plan, `-${days} days`);
    if (exp) {
      await q("INSERT INTO activation_codes (code, order_id, uid, expiry, created_at) VALUES (?,?,?,?,datetime('now',?))", code, id, String(uid), exp, `-${days} days`);
      await q("INSERT INTO sales (order_id, machine_id, amount_etb, status, plan) VALUES (?,?,500,'sold',?)", id, 'code-' + id, plan);
    }
  };
  await order(701, PAID, 'approved', 40, 'y1', 'PAYD-2222', yearEnd(325));
  await order(702, WAIT, 'pending', 40, 'm1', 'WAYT-2222');
  await order(703, GIFT, 'approved', 40, 'm1', 'GYFT-2222', yearEnd(200));
  await env.AMH_KV.put('gift:ord:703', JSON.stringify({ from: 'Hana' }));
  await order(704, DONE, 'approved', 40, 'm1', 'DUNE-2222', yearEnd(200));
  await q("UPDATE activation_codes SET redeemed_mid='dddddddddddddddd' WHERE order_id=704");
  await order(705, 880000705, 'rejected', 40, 'm1', 'REJT-2222');
  const hours = Date.prototype.getUTCHours;
  try {
    Date.prototype.getUTCHours = () => 2;
    let n = OUTBOUND.length;
    await worker.scheduled({ cron: '0 */6 * * *' }, env);
    assert.deepEqual(rows(env, 'SELECT id FROM orders ORDER BY id').map((x) => x.id), [701, 702, 703], 'waiting orders and unused codes stay; finished ones go after 30 days');
    assert.ok(!texts(n, A).some((t) => /Money is waiting/.test(t)), 'not at night');
    Date.prototype.getUTCHours = () => 10;
    n = OUTBOUND.length;
    await worker.scheduled({ cron: '0 */6 * * *' }, env);
    await worker.scheduled({ cron: '0 */6 * * *' }, env);
    const m = texts(n, A).filter((t) => /Money is waiting/.test(t));
    assert.equal(m.length, 1, 'the owner: once a day');
    assert.ok(/<b>1<\/b> order sent a payment and waits for your answer \(the oldest: 40 days\)/.test(m[0]) && /#701 @u701/.test(m[0]) && !/#703|#704/.test(m[0]), 'who waits: ' + m[0]);
    assert.equal(texts(n, PAID).length, 0, 'no message to a buyer without the owner');
    // the button: the message first, then Send; twice is once
    n = OUTBOUND.length; await cb(env, { id: A }, 'admin:coderem', { chatId: A });
    assert.ok(texts(n, A).some((t) => /XXXX-XXXX/.test(t)) && texts(n, PAID).length === 0, 'preview only');
    await cb(env, { id: A }, 'admin:coderem:go', { chatId: A });
    await cb(env, { id: A }, 'admin:coderem:go', { chatId: A });
    const got = texts(n, PAID);
    assert.ok(got.length === 1 && got[0].includes('PAYD-2222') && /not active yet/.test(got[0]), 'the buyer gets the code, once');
    assert.equal(texts(n, GIFT).length + texts(n, WAIT).length, 0, 'gift givers and waiting orders: nothing');
    await q("UPDATE settings SET value='x' WHERE key='money_digest_day'");
    n = OUTBOUND.length; await worker.scheduled({ cron: '0 */6 * * *' }, env);
    assert.ok(texts(n, A).some((t) => /Money is waiting/.test(t) && !/#701/.test(t)), 'not reminded again for 5 days; the order still waits');
    // a test order of the owner: hidden for good, the message keeps its other buttons
    await order(706, 880000706, 'approved', 3, 'm1', 'TEST-2222', yearEnd(20));
    await q("UPDATE settings SET value='x' WHERE key='money_digest_day'");
    n = OUTBOUND.length; await worker.scheduled({ cron: '0 */6 * * *' }, env);
    const mk = OUTBOUND.slice(n).find((x) => /Money is waiting/.test(x.body.text || '')).body.reply_markup;
    assert.ok(/admin:codetest:706/.test(JSON.stringify(mk)), 'a test button for each');
    n = OUTBOUND.length; await cb(env, { id: A }, 'admin:codetest:706', { chatId: A, markup: mk });
    await q("UPDATE settings SET value='x' WHERE key='money_digest_day'");
    await worker.scheduled({ cron: '0 */6 * * *' }, env);
    assert.ok(!texts(n, A).some((t) => /#706/.test(t)) && texts(n, 880000706).length === 0, 'a test order never comes back');
    const ed = OUTBOUND.slice(n).find((x) => x.method === 'editMessageReplyMarkup');
    assert.ok(ed && !/codetest:706|admin:coderem/.test(JSON.stringify(ed.body)), 'its button goes');
    // free time over: the code, never "buy"
    await q("INSERT INTO trial_grants (machine_id, uid, seconds_total, seconds_used, status, expires_at) VALUES ('eeeeeeeeeeeeeee1', ?, 1800, 100, 'active', datetime('now','-1 hour'))", String(PAID));
    n = OUTBOUND.length; await worker.scheduled({ cron: '0 */6 * * *' }, env);
    assert.ok(texts(n, PAID).some((t) => t.includes('PAYD-2222')) && !texts(n, PAID).some((t) => /ETB/.test(t)), 'paid: their code instead of the prices');
  } finally { Date.prototype.getUTCHours = hours; }
  // a 1-month gift opened after its order is gone gives a month, not a year
  await q('DELETE FROM orders WHERE id=703');
  const g = await (await api(env, '/api/redeem', { method: 'POST', body: { code: 'GYFT-2222', mid: 'abababababababab' }, headers: { 'CF-Connecting-IP': '203.0.113.240' } })).json();
  assert.ok(g.ok && row(env, "SELECT expiry FROM customers WHERE machine_id='abababababababab'").expiry === yearEnd(30), 'a month: ' + JSON.stringify(g));
  ok('paid but not working: waiting orders and unused codes are never deleted; the owner hears once a day; reminders only by the owner; the code instead of "buy"; a late gift keeps its plan');
}

// Across EVERY scenario: nothing may be silently refused by Telegram (a refused
// call is a screen the user never sees). Only the recovered photo→file case.
{
  const bad = REFUSED.filter((r) => !RECOVERED(r));
  assert.deepEqual(bad.map((r) => `${r.method}: ${r.description} — ${String(r.body.text || r.body.caption || '').slice(0, 80)}`), [],
    'Telegram refused calls somewhere in the suite');
  ok('whole suite: no message or screen anywhere is refused by Telegram');
}

if (process.env.TG_AUDIT) {
  const g = {};
  for (const r of REFUSED) {
    const k = `${r.method} | ${r.description}`;
    (g[k] = g[k] || []).push(String(r.body.text || r.body.caption || r.body.photo || '').slice(0, 300));
  }
  for (const [k, v] of Object.entries(g)) console.log(`AUDIT ${v.length}x ${k}\n      e.g. ${JSON.stringify(v[0])}`);
}
console.log('\n' + PASS.length + ' checks — all green ✅');
console.log('PASSED: ' + PASS.join(' · '));