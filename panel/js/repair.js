/* Repair the engine without Python (1.95.128).
 *
 * "Fix it for me" normally runs `amh_update.py repair`. When Windows or an
 * antivirus took python.exe itself, nothing of ours can start, so inside
 * Premiere / After Effects this twin does the same work with the panel's own
 * Node.js: compare every engine file with runtime/engine_files.json, fetch only
 * the wrong ones out of the release zip (HTTP Range), check their SHA-256, put
 * them in place. It never touches a security setting. Keep in step with
 * amh_update.py (tests: tools/test/test_repair.py runs both on the same cases).
 */
(function () {
  'use strict';
  const GAP = 1 << 16, GROUP = 8 << 20, TRIES = 6;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // n: { fs, path, crypto, zlib, http, https }
  function make(n) {
    const { fs, path, crypto, zlib } = n;
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

    function engineList(ext) {
      const files = JSON.parse(fs.readFileSync(path.join(ext, 'runtime', 'engine_files.json'), 'utf8')).files;
      Object.keys(files).forEach((name) => {
        const parts = name.split('/');
        if (!/^runtime\/(python|bin)\//.test(name) || /[\\:]/.test(name) || parts.some((x) => !x || x === '.' || x === '..')) {
          throw new Error('bad path in the engine list: ' + name);
        }
      });
      return files;
    }
    async function check(ext, want, names) {
      const bad = [];
      let i = 0;
      for (const name of names) {
        try {
          const f = path.join(ext, ...name.split('/'));
          if (fs.statSync(f).size !== want[name][0] || sha(fs.readFileSync(f)) !== want[name][1]) bad.push(name);
        } catch (e) { bad.push(name); }      // missing, or Windows refuses to open it
        if (++i % 60 === 0) await wait(0);   // the panel keeps answering
      }
      return bad;
    }
    function get(url, range, sink, hops) {
      return new Promise((resolve, reject) => {
        const lib = /^https:/.test(url) ? n.https : n.http;
        const req = lib.get(url, { headers: { 'User-Agent': 'amharic-captions-update', Range: range } }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (hops || 0) < 5) {
            res.resume();
            const to = new URL(res.headers.location, url).href;
            if (/^https:/.test(url) && !/^https:/.test(to)) { reject(new Error('download failed: bad redirect')); return; }
            get(to, range, sink, (hops || 0) + 1).then(resolve, reject);
            return;
          }
          if (res.statusCode !== 206) { res.resume(); const e = new Error('download failed: HTTP ' + res.statusCode); e.stop = res.statusCode < 500; reject(e); return; }
          res.on('data', (b) => sink(b, res));
          res.on('end', () => (res.complete ? resolve() : reject(new Error('download failed: connection'))));
          res.on('error', reject);
          res.on('aborted', () => reject(new Error('download failed: connection')));
        });
        req.setTimeout(60000, () => req.destroy(new Error('download failed: timeout')));
        req.on('error', (e) => reject(/^download failed/.test(e.message) ? e : new Error('download failed: ' + e.message)));
      });
    }
    async function read(url, start, end, onBytes) {      // continues after a dropped connection
      const parts = [];
      let have = 0, last = null;
      for (let t = 0; t < TRIES; t++) {
        try {
          await get(url, 'bytes=' + (start + have) + '-' + (end - 1), (b, res) => {
            parts.push(b); have += b.length; if (onBytes) onBytes(b.length, res);
          });
          if (have >= end - start) return Buffer.concat(parts);
        } catch (e) { last = e; if (e.stop) break; }
        await wait(Math.min(15000, 2000 * (t + 1)));
      }
      throw last || new Error('download failed');
    }
    async function openZip(url) {
      // GitHub's storage refuses "the last N bytes": ask for the size first
      let total = 0;
      await read(url, 0, 1, (len, res) => { total = Number(String(res.headers['content-range']).split('/')[1]) || 0; });
      const tail = await read(url, Math.max(0, total - (1 << 16)), total);
      const i = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
      if (i < 0) throw new Error('not a zip');
      const count = tail.readUInt16LE(i + 10), size = tail.readUInt32LE(i + 12), off = tail.readUInt32LE(i + 16);
      const cd = await read(url, off, off + size);
      const items = {}, ends = [off];
      for (let k = 0, p = 0; k < count; k++) {
        if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip directory');
        const ln = cd.readUInt16LE(p + 28);
        const at = cd.readUInt32LE(p + 42);
        items[cd.toString('utf8', p + 46, p + 46 + ln).replace(/\\/g, '/')] = { at, method: cd.readUInt16LE(p + 10), packed: cd.readUInt32LE(p + 20) };
        ends.push(at);
        p += 46 + ln + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
      }
      ends.sort((a, b) => a - b);
      const next = new Map(ends.slice(0, -1).map((a, k) => [a, ends[k + 1]]));
      Object.keys(items).forEach((k) => { items[k].end = next.get(items[k].at); });
      return items;
    }
    async function writeFile(ext, name, data) {
      const dst = path.join(ext, ...name.split('/')), tmp = dst + '.amhnew';
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      try {
        fs.writeFileSync(tmp, data);
        for (const ms of [200, 500, 1000, 2000, 0]) {      // an antivirus may hold it for a moment
          try { fs.renameSync(tmp, dst); return; } catch (e) {
            if (ms) { await wait(ms); continue; }
            const old = dst + '.amhold' + Date.now();       // in use: Windows lets a running file be renamed
            fs.renameSync(dst, old);
            fs.renameSync(tmp, dst);
            try { fs.unlinkSync(old); } catch (e2) {}
          }
        }
      } finally { try { fs.unlinkSync(tmp); } catch (e) {} }
    }
    // Same answer as `amh_update.py repair`.
    async function repair(o) {
      const say = o.onLine || (() => {});
      const root = o.root || 'com.amharic.captions/';
      let bad = [], last = null;
      try {
        const want = engineList(o.ext), all = Object.keys(want);
        say('[check] ' + all.length);
        bad = await check(o.ext, want, all);
        if (!bad.length) return { ok: true, checked: all.length, fixed: [] };
        let left = bad;
        for (const url of o.urls) {
          try {
            const items = await openZip(url);
            const jobs = left.map((name) => {
              const it = items[root + name] || items[name];
              if (!it) throw new Error('not in the download: ' + name);
              return Object.assign({ name }, it);
            }).sort((a, b) => a.at - b.at);
            const groups = [];
            jobs.forEach((j) => {
              const g = groups[groups.length - 1];
              if (g && j.at - g.end <= GAP && j.end - g.at <= GROUP) { g.end = j.end; g.jobs.push(j); } else groups.push({ at: j.at, end: j.end, jobs: [j] });
            });
            const total = groups.reduce((s, g) => s + g.end - g.at, 0);
            let got = 0;
            for (const g of groups) {
              const blob = await read(url, g.at, g.end, (b) => { got += b; say('[up] ' + Math.min(got, total) + ' ' + total); });
              for (const j of g.jobs) {
                const p = j.at - g.at, from = p + 30 + blob.readUInt16LE(p + 26) + blob.readUInt16LE(p + 28);
                let data = blob.slice(from, from + j.packed);
                if (j.method === 8) data = zlib.inflateRawSync(data);
                if (data.length !== want[j.name][0] || sha(data) !== want[j.name][1]) throw new Error('checksum');
                try { await writeFile(o.ext, j.name, data); } catch (e) {
                  return { ok: false, error: e.code === 'UNKNOWN' ? 'blocked' : 'replace: ' + e.message, files: [j.name], bad };
                }
              }
            }
            last = null;
            break;
          } catch (e) {
            last = e;
            left = await check(o.ext, want, left);           // keep what already arrived
            if (!left.length) { last = null; break; }
          }
        }
        if (last) return { ok: false, error: String(last.message || last).slice(0, 300), bad };
        await wait(o.recheckMs === undefined ? 2000 : o.recheckMs);
        const gone = await check(o.ext, want, bad);
        if (gone.length) return { ok: false, error: 'blocked', files: gone.slice(0, 20), bad };
        return { ok: true, checked: all.length, fixed: bad };
      } catch (e) { return { ok: false, error: String((e && e.message) || e).slice(0, 300), bad }; }
    }
    return { repair };
  }
  const api = { make };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.AmhRepair = api;
})();
