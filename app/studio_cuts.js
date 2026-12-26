/*
 * studio_cuts.js — Amharic Captions Studio, ✂ Clean up (1.19.0).
 * Design: docs/agent/STUDIO_DESIGN.md — non-destructive ("never lose work").
 *
 * A tab lists what can go: your own ✂ cuts (struck words), long pauses (from
 * the sound itself), repeated takes and እ… sounds (the same finders as the
 * Premiere panel, core.js). Tick what goes. Nothing is cut while you work:
 * the player skips the ticked parts (you hear the clean edit at once) and the
 * timeline shows them as red stripes. Export makes the cleaned files: the
 * video with captions, the cleaned video without captions, and the .srt that
 * matches it. The original video is never changed. The choices live in the
 * project. Pure maths: studio_core.js (keepRanges, cutFilter).
 */
(function () {
  'use strict';
  const APP = window.__amhApp;
  const S = window.AmhStudio;
  const ST = window.__amhStudio;
  const review = document.getElementById('review');
  if (!APP || !S || !ST || !review || typeof findSilences !== 'function') return;
  window.__amhStudioCuts = true;            // ✂ in the captions and the Script bar (main.js textCutAvailable)
  const $ = (id) => document.getElementById(id);
  const tx = (am, en) => ((typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am') ? am : en);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const video = () => $('appVideo');
  const chosen = () => (window.__amhAppChosen && window.__amhAppChosen()) || null;

  const PAUSES = [0.5, 0.8, 1.2];
  let pause = 0.8;
  let preview = true, hide = true, busy = false, done = '';
  let overrides = {};               // the editor's own ticks, by item key
  let items = [];
  const key = (it) => it.kind + ':' + Math.round(it.start * 20);

  // loudness 50 times a second, from the timeline's sound wave (0-100 → dB)
  let envFrom = null, envCache = null;
  function env() {
    const p = ST.peaks();
    if (!p || !p.length) return null;
    if (p !== envFrom) { envFrom = p; envCache = { t0: 0, step: 0.02, db: p.map((v) => 20 * Math.log10(Math.max(v, 0.3) / 100)) };
      const quiet = window.__amhEditor && window.__amhEditor.noSound ? window.__amhEditor.noSound() : [];
      quiet.forEach((q) => { for (let i = Math.floor(q.start * 50); i < Math.ceil(q.end * 50) && i < envCache.db.length; i++) envCache.db[i] = NaN; }); }
    return envCache;
  }

  // 1.95.112: the listening starts when this tab opens (a long video takes a few seconds)
  let hearing = false, wanted = null;                // wanted: ✨ Make it pro is waiting for the pauses
  const open = () => pane.isConnected && pane.style.display !== 'none';
  function pauses(cues, e) {
    const ed = window.__amhEditor;
    const h = ed && ed.heard ? ed.heard(() => analyze(), open() || !!wanted) : null;
    hearing = !!(h && h.busy);
    if (hearing) return [];
    if (wanted) { const w = wanted; wanted = null; setTimeout(w, 0); }
    if (h && h.part) {
      return pausesFrom(h.part, { minLen: pause, solid: h.part.solid, words: cleanupWords(cues).filter((w) => w.exact).map((w) => [w.s, w.e]) });
    }
    return e ? findSilences(e, { minLen: pause }) : [];
  }
  function analyze() {
    const cues = (typeof reviewCues !== 'undefined' && reviewCues) || [];
    const e = env();
    const out = [];
    const on = (it, dflt) => { const k = key(it); it.on = Object.prototype.hasOwnProperty.call(overrides, k) ? overrides[k] : dflt; return it; };
    findTextCuts(cues).forEach((c) => {
      const r = c.exact ? 0.06 : 0.15;
      out.push(on({ kind: 'text', text: c.text, words: c.words, start: c.whole ? c.start : snapQuiet(c.start, e, r), end: c.whole ? c.end : snapQuiet(c.end, e, r) }, true));
    });
    pauses(cues, e).forEach((s) => out.push(on({ kind: 'pause', start: s.start, end: s.end }, true)));
    findRepeats(cues).forEach((r) => out.push(on({ kind: 'repeat', start: r.start, end: r.end, text: r.text, words: r.words }, true)));
    findFillers(cues).forEach((f) => {
      const r = f.exact ? 0.06 : 0.2;
      out.push(on({ kind: f.word ? 'word' : 'filler', text: f.text, words: f.words, start: snapQuiet(f.start, e, r), end: snapQuiet(f.end, e, r) }, !f.word));
    });
    items = out.filter((x) => x.end - x.start > 0.05).sort((a, b) => a.start - b.start);
    render();
    ST.drawSoon();
  }
  const heardNot = () => { const ed = window.__amhEditor, h = ed && ed.heard ? ed.heard(null) : null; return !(h && h.part); };
  const cuts = () => mergeRanges(items.filter((x) => x.on));
  const active = () => items.some((x) => x.on);
  const fmt = (s) => S.fmtClock(Math.round(s));
  const secs = (s) => s < 60 ? s.toFixed(1) + ' s' : fmt(s);   // 1.95.1 a half-second pause is not «0:01»
  function summary() {
    const c = cuts();
    const gone = c.reduce((n, x) => n + x.end - x.start, 0);
    return c.length + ' ' + tx('ቁርጦች', c.length === 1 ? 'cut' : 'cuts') + ' · ' + tx('የሚቆረጠው ', 'removes ') + secs(gone) + ' · ' + tx('አዲስ ርዝመት ', 'new length ') + fmt(ST.dur() - gone);
  }
  // the captions of the cleaned video: times follow the cuts, cut words leave
  function cleanCues() {
    const drop = [];
    items.forEach((it) => { if (it.on && it.words) it.words.forEach((w) => drop.push(w)); });
    return remapCuesAfterCut(reviewCues, cuts(), drop).map((c) => Object.assign({}, c, { text: String(c.text).replace(/~[^~]*~/g, '').replace(/\s{2,}/g, ' ').trim() }))
      .filter((c) => c.text);
  }
  const hasPicture = () => { const v = video(); return !!(v && v.videoWidth); };
  function cleanPath() {
    const X = window.__amhAppExport;
    const src = chosen();
    const dir = src ? path.dirname(src.path) : os.tmpdir();
    return X.uniquePath(dir, X.baseName() + ' (' + tx('የጸዳ', 'clean') + ')', hasPicture() ? '.mp4' : '.m4a');
  }
  // One ffmpeg pass: keep the stretches between the cuts, join them frame-exact
  // with a 10 ms sound fade at every join. `fast`: an in-between file for the
  // captioned video (near-lossless, quick).
  function renderClean(out, onProgress, fast) {
    return new Promise((resolve, reject) => {
      const c = chosen();
      if (!c || typeof FFMPEG === 'undefined' || !FFMPEG) { reject(new Error('no video')); return; }
      const keeps = S.keepRanges(cuts(), ST.dur());
      if (!keeps.length) { reject(new Error(tx('ሁሉም ተቆርጧል', 'Everything is cut'))); return; }
      const pic = hasPicture();
      const graph = S.cutFilter(keeps, pic);
      const args = ['-v', 'error', '-y', '-i', c.path];
      if (graph.length > 6000) {
        const f = path.join(os.tmpdir(), 'amh_cut_' + Date.now() + '.txt');
        fs.writeFileSync(f, graph, { encoding: 'utf8' });
        args.push('-/filter_complex', f);
      } else args.push('-filter_complex', graph);
      if (pic) args.push('-map', '[v]');
      args.push('-map', '[a]');
      if (pic) args.push('-c:v', 'libx264', '-preset', fast ? 'veryfast' : 'medium', '-crf', fast ? '16' : '18', '-pix_fmt', 'yuv420p');
      args.push('-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', out);
      const total = S.keptLength(keeps);
      const p = spawn(FFMPEG, args);
      let err = '';
      p.stdout.on('data', (d) => {
        const m = String(d).match(/out_time_(?:us|ms)=(\d+)/g);
        if (m && onProgress) onProgress(Math.min(1, Number(m[m.length - 1].split('=')[1]) / 1e6 / Math.max(0.1, total)));
      });
      p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
      p.on('close', (code) => {
        if (code === 0 && fs.existsSync(out)) { if (onProgress) onProgress(1); resolve(out); }
        else reject(new Error(err.trim().split('\n').pop() || ('ffmpeg ' + code)));
      });
    });
  }

  // ── the tab ────────────────────────────────────────────────────────────
  const pane = el('div', 'st-cleanpane');
  ST.addTab('cleanup', () => '✂ ' + tx('ማጽዳት', 'Clean up'), pane);
  const names = () => ({ text: '✂ ' + tx('የእርስዎ ቁርጥ', 'Your cut'), pause: tx('ዝምታ', 'Pause'), repeat: tx('የተደገመ', 'Repeated take'),
    filler: tx('ድምፅ', 'Sound'), word: tx('ሙሌት ቃል?', 'Filler word?') });
  function render() {
    const wasList = pane.querySelector('.st-cutlist'), wasAt = wasList ? wasList.scrollTop : 0;
    pane.textContent = '';
    if (typeof reviewOpen === 'undefined' || !reviewOpen) return;
    // 1.95.31: one button on top (what goes, how much shorter), the pace under
    // it, and the list for who wants to pick
    const go = active();
    if (done && !go) pane.appendChild(el('div', 'st-cutsum', done));
    const ex = el('button', 'st-btn primary st-wide', busy ? '⏳ ' + tx('እየቆረጥኩ ነው…', 'Cutting…')
      : hearing ? '⏳ ' + tx('ዝምታዎችን እየሰማሁ ነው…', 'Listening for pauses…')
      : go ? '✂ ' + tx('አሁን ቁረጥ · −', 'Cut now · −') + secs(cuts().reduce((n, x) => n + x.end - x.start, 0)) : '✂ ' + tx('የሚቆረጥ የለም', 'Nothing to cut'));
    ex.type = 'button';
    ex.disabled = busy || hearing || !go || !window.__amhEditor;
    ex.addEventListener('click', async () => {
      if (busy) return;
      const said = summary();
      busy = true; render();
      let n = 0;
      try { n = await window.__amhEditor.cleanCut(cuts(), hide, items.filter((x) => x.on && x.kind === 'pause')); } finally { busy = false; }
      done = '✓ ' + said + (n ? ' · ' + n + ' ' + tx('ዝላዮች ተደብቀዋል', n === 1 ? 'jump hidden' : 'jumps hidden') : '') + ' · ' + tx('በ ↶ ይመለሳል', '↶ brings it back');
      overrides = {};
      analyze();
      ST.saveSoon();
    });
    pane.appendChild(ex);
    if (go) pane.appendChild(el('div', 'st-cutsum', summary()));
    const f = el('div', 'st-field');
    f.appendChild(el('div', 'st-lab', tx('ፍጥነቱ', 'Pace')));
    const seg = el('div', 'st-seg');
    const PN = { 0.5: tx('ፈጣን', 'Fast'), 0.8: tx('መደበኛ', 'Normal'), 1.2: tx('ዘና ያለ', 'Relaxed') };
    PAUSES.forEach((v) => {
      const b = el('button', v === pause ? 'on' : '', PN[v] + ' · ' + v + ' s');
      b.type = 'button';
      b.title = tx('ከ' + v + ' ሰከንድ የሚረዝሙ ዝምታዎች ይቆረጣሉ', 'Pauses longer than ' + v + ' s go');
      b.addEventListener('click', () => { pause = v; done = ''; analyze(); ST.saveSoon(); });
      seg.appendChild(b);
    });
    f.appendChild(seg);
    pane.appendChild(f);
    const tick1 = (val, label, title, fn) => {
      const l = el('label', 'st-check');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = val; l.title = title;
      cb.addEventListener('change', () => { fn(cb.checked); ST.saveSoon(); });
      l.appendChild(cb); l.appendChild(el('span', '', label));
      pane.appendChild(l);
    };
    tick1(hide, tx('የምስሉን ዝላይ ደብቅ', 'Hide the jumps'), tx('ከተቆረጠ በኋላ በየሁለተኛው ክፍል ምስሉ ትንሽ ይቀርባል — እንደ ሁለተኛ ካሜራ', 'Every second piece comes a little closer, like a second camera'), (v) => { hide = v; });
    tick1(preview, tx('ሳይቆረጥ አስቀድመው ይስሙ (ሲጫወት ይዘላል)', 'Hear it first (playing skips the cuts)'), tx('ይህ ክፍል ክፍት ሲሆን ብቻ', 'Only while this tab is open'), (v) => { preview = v; });
    if (!env()) pane.appendChild(el('div', 'st-note', tx('የድምፅ ሞገዱ እየተዘጋጀ ነው — ዝምታዎች በቅርቡ ይታያሉ።', 'The sound wave is being drawn — pauses appear in a moment.')));
    const list = el('div', 'st-cutlist');
    if (!items.length && !hearing) {
      const e = env();
      list.appendChild(el('div', 'st-note', e && heardNot() && silenceLevels(e).flat
        ? tx('ዝምታዎች ሊለዩ አይችሉም፦ ሙዚቃ ወይም ጫጫታ እንደ ድምፅዎ ከፍ ነው። የተደገሙ ወይም እ… ድምፆች አልተገኙም።',
             'Pauses cannot be told apart: music or noise is almost as loud as the voice. No repeated takes or እ… sounds found.')
        : tx('ከ' + pause + ' ሰከንድ የሚረዝሙ ዝምታዎች፣ የተደገሙ ወይም እ… ድምፆች የሉም።',
             'No pauses longer than ' + pause + ' s, no repeated takes or እ… sounds.')));
    }
    const nm = names();
    items.forEach((it) => {
      const row = el('label', 'st-cutrow' + (it.on ? '' : ' off'));
      const c = el('input'); c.type = 'checkbox'; c.checked = it.on;
      c.addEventListener('change', () => { it.on = c.checked; overrides[key(it)] = c.checked; render(); ST.drawSoon(); ST.saveSoon(); });
      row.appendChild(c);
      row.appendChild(el('span', 'st-cut-t', S.fmtClock(it.start, true)));
      const what = el('span', 'st-cut-w', nm[it.kind] + (it.text ? ' «' + String(it.text).replace(/[*~]/g, '') + '»' : '') + ' · −' + (it.end - it.start).toFixed(1) + ' s');
      if (it.kind === 'pause') what.title = tx('ያዳምጡ — ትንሽ ዝምታ ይቀራል፤ ይህን ያህል ብቻ ይቆረጣል', 'Listen — a little of the pause stays; this much is cut');
      if (!what.title) what.title = tx('ያዳምጡ', 'Listen');
      what.addEventListener('click', (e) => { e.preventDefault(); ST.seek(Math.max(0, it.start - 1)); const v = video(); if (v) v.play().catch(() => {}); });
      row.appendChild(what);
      list.appendChild(row);
    });
    pane.appendChild(list);
    list.scrollTop = wasAt;
  }

  // ── preview: the player skips the ticked parts ─────────────────────────
  // (only while this tab is open; the editor's own clock and seek)
  let skipAt = 0;
  function skip() {
    const ed = window.__amhEditor;
    if (!preview || busy || !ed || !ed.playing || !ed.playing() || !pane.isConnected || pane.style.display === 'none' || !active()) return;
    const now = Date.now();
    if (now - skipAt < 250) return;
    const t = ed.time();
    const c = cuts().find((x) => t >= x.start && t < x.end - 0.05);
    if (c) { skipAt = now; ed.seek(Math.min(ST.dur(), c.end + 0.001)); }
  }
  setInterval(skip, 30);

  // ── the timeline: red stripes where it will be cut ─────────────────────
  ST.overlays.push((ctx, view, w, h, g) => {
    // only while the ✂ Clean up tab is open (elsewhere they would look like cuts)
    // 1.94.64 (E3): the tab's own display, not offsetParent - reading that in
    // every frame of playback made the browser lay out the page (4.5 ms a frame)
    if (!active() || !pane.isConnected || pane.style.display === 'none') return;
    cuts().forEach((c) => {
      const x0 = S.timeToX(c.start, view), x1 = S.timeToX(c.end, view);
      if (x1 < 0 || x0 > w) return;
      ctx.fillStyle = 'rgba(231,76,60,.22)';
      ctx.fillRect(x0, g.ruler, Math.max(2, x1 - x0), h - g.ruler);
      ctx.strokeStyle = 'rgba(255,107,107,.55)';
      ctx.lineWidth = 1;
      ctx.save(); ctx.beginPath(); ctx.rect(x0, g.ruler, Math.max(2, x1 - x0), h - g.ruler); ctx.clip();
      for (let x = x0 - h; x < x1; x += 7) { ctx.beginPath(); ctx.moveTo(x, h); ctx.lineTo(x + h, g.ruler); ctx.stroke(); }
      ctx.restore();
    });
  });

  // ── project ────────────────────────────────────────────────────────────
  window.__amhCuts = {
    active, cues: cleanCues, summary, render: renderClean, cleanPath, items: () => items, analyze,
    // listen now, whatever tab is open; true = still listening (then() is called when it knows)
    hear: (then) => { wanted = then; analyze(); if (!hearing) wanted = null; return hearing; },
    save: () => ({ pause, preview, hide, overrides }),
    load: (o) => {
      o = o || {};
      pause = PAUSES.indexOf(Number(o.pause)) >= 0 ? Number(o.pause) : 0.8;
      preview = o.preview !== false;
      hide = o.hide !== false;
      done = '';
      overrides = (o.overrides && typeof o.overrides === 'object') ? Object.assign({}, o.overrides) : {};
      analyze();
    },
    reset: () => { overrides = {}; pause = 0.8; preview = true; hide = true; done = ''; items = []; },
  };

  // again when the words change, when the wave arrives, when the tab opens
  let t = 0;
  const soon = () => { clearTimeout(t); t = setTimeout(analyze, 350); };
  const list = $('reviewList');
  if (list) new MutationObserver(soon).observe(list, { childList: true });
  let shown = false;
  new MutationObserver(() => { const o = open(); if (o && !shown) analyze(); shown = o; }).observe(pane, { attributes: true, attributeFilter: ['style'] });
  let waveSeen = null;
  setInterval(() => { if (reviewOpen && ST.peaks() && ST.peaks() !== waveSeen) { waveSeen = ST.peaks(); analyze(); } }, 1000);
  new MutationObserver(() => {
    if (!review.classList.contains('show')) window.__amhCuts.reset();
  }).observe(review, { attributes: true, attributeFilter: ['class'] });
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setTimeout(render, 0));
})();
