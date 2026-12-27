/*
 * studio_dvlink.js — captions for the edit that is OPEN IN DAVINCI (1.95.136).
 *
 * The owner chose it from the DaVinci review ("Build D"). An editor has a cut
 * in DaVinci already; sending from the Studio knew one raw file, not the cut.
 *  1. Home: «Caption my DaVinci edit» puts one script in DaVinci's menu and waits.
 *  2. DaVinci: Workspace → Scripts → Amharic Captions. The script
 *     (amh_dvlink.lua) gives the timeline's sound and its own file (.drt).
 *  3. The sound opens here as a project of its own: captions, word check, as always.
 *  4. Export → DaVinci → «Put in DaVinci»: the captions go as a subtitle track into
 *     the edit's own file (amh_dvlink.py) and come back as a copy of the timeline.
 *     Again after a fixed word: the words change, the style given in DaVinci stays.
 * The way without the script: a .srt that starts at the timeline's own hour.
 * Everything lives in Studio/davinci/edits/<time>/ (link.json = what belongs together).
 */
(function () {
  'use strict';
  const V = window.AmhDaVinci, APP = window.__amhApp, ST = window.__amhStudio;
  if (!V || !APP || !ST || typeof document === 'undefined') return;
  const path = APP.path || require('path');
  const tx = (am, en) => ((typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am') ? am : en);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (cls, text, fn) => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', fn); return b; };
  const read = (f) => { try { return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : ''; } catch (e) { return ''; } };
  const msg = (dir, n) => V.linkRead(read(path.join(dir, n)));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const here = () => { try { return !!window.__amhAppExport.editors().davinci; } catch (e) { return false; } };

  // ── what went wrong, and what to do now ──────────────────────────────────
  const SAY = {
    project: ['በDaVinci ውስጥ ፕሮጀክት አልተከፈተም። ፕሮጀክትዎን ይክፈቱና ሜኑውን እንደገና ይጫኑ።', 'No project is open in DaVinci. Open your project, then choose the menu again.'],
    timeline: ['በDaVinci ውስጥ Timeline አልተከፈተም። ኤዲትዎን ይክፈቱና ሜኑውን እንደገና ይጫኑ።', 'No timeline is open in DaVinci. Open your edit, then choose the menu again.'],
    nosound: ['ይህ Timeline ድምፅ የለውም። ንግግር ያለበትን Timeline ይክፈቱና ሜኑውን እንደገና ይጫኑ።', 'This timeline has no sound. Open the one with the speech, then choose the menu again.'],
    render: ['DaVinci ድምፁን ሊሰጥ አልቻለም። በDeliver ገጽ የሚሰራ ነገር ካለ እስኪያልቅ ይጠብቁና ሜኑውን እንደገና ይጫኑ።', 'DaVinci could not give the sound. If something is rendering on the Deliver page, let it finish, then choose the menu again.'],
    gone: ['ይህ ኤዲት በተከፈተው የDaVinci ፕሮጀክት ውስጥ የለም። ትክክለኛውን ፕሮጀክት ይክፈቱና እንደገና ይሞክሩ።', 'This edit is not in the DaVinci project that is open. Open the right project, then try again.'],
    check: ['የመጣው ቅጂ ከኤዲትዎ ጋር አልተመሳሰለም፣ ስለዚህ ተወግዷል። ኤዲትዎ አልተነካም። በፋይል ይላኩ።', 'The copy did not match your edit, so it was taken out again. Your edit is not touched. Send the captions as a file.'],
    other: ['DaVinci ይህን ሊያደርግ አልቻለም። ኤዲትዎ አልተነካም። እንደገና ይሞክሩ ወይም በፋይል ይላኩ።', 'DaVinci could not do this. Your edit is not touched. Try again, or send the captions as a file.'],
  };
  const why = (m) => tx.apply(null, SAY[m && m.err] || SAY.other);

  // ── the script in DaVinci's menu, for this edit ──────────────────────────
  async function install(dir) {
    const src = await (await fetch('/__app/amh_dvlink.lua')).text();
    const to = V.scriptsDir(process.platform, process.env, os.homedir(), path.join);
    if (!fs.existsSync(to)) fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(to, V.SCRIPT_NAME), V.withData(src, 'return { dir = ' + V.luaStr(dir.replace(/\\/g, '/') + '/') + ', wait = 1200 }'), { encoding: 'utf8' });
  }
  function helper(args, job, dir) {
    return new Promise((resolve) => {
      const script = path.join(((window.__AMH_APP__ || {}).appdir) || '', 'amh_dvlink.py');
      const f = path.join(dir, 'job.json');
      try {
        fs.writeFileSync(f, JSON.stringify(job), { encoding: 'utf8' });
        execFile(PYTHON, ['-E', '-s', script].concat(args, [f]), { windowsHide: true, timeout: 600000, maxBuffer: 1 << 20 }, (err, so) => {
          let r = null;
          try { r = JSON.parse(String(so || '').trim().split('\n').pop()); } catch (e) {}
          resolve(r || { ok: false, err: err ? String(err.message || err).slice(0, 200) : 'no answer' });
        });
      } catch (e) { resolve({ ok: false, err: e.message }); }
    });
  }
  // is the script of this edit running now? (it writes the time every second)
  function beat(dir) { const m = msg(dir, 'alive.txt'); return m ? Number(m.at) || 0 : -1; }
  async function alive(dir) {
    const a = beat(dir);
    if (a <= 0) return false;
    for (let i = 0; i < 8; i++) { await wait(500); if (beat(dir) !== a) return beat(dir) > 0; }
    return false;
  }

  const steps = (list) => { const ol = el('ol', 'st-dv-steps'); list.forEach((t) => ol.appendChild(el('li', '', t))); return ol; };
  const MENU = 'Workspace → Scripts → Amharic Captions';
  const openDv = () => btn('st-btn', '🎞️ ' + tx('DaVinciን ክፈት', 'Open DaVinci'), () => { try { APP.call('openEditor', ['davinci']); } catch (e) {} });
  const live = (t) => { const d = el('div', 'st-dvl-wait'); d.setAttribute('role', 'status'); d.appendChild(el('span', 'st-dvl-dot')); d.appendChild(el('span', '', t)); return d; };

  // ── 1. home ──────────────────────────────────────────────────────────────
  const review = document.getElementById('review');
  const card = el('div', 'card st-dvl');
  card.id = 'studioDvlink';
  let run = 0;                                     // each start has its number: a closed one stops by itself
  function shut() {
    run++;
    card.textContent = '';
    card.classList.remove('open');
    const b = btn('st-dvl-head', '', start);
    b.appendChild(el('span', 'st-dvl-ico', '🎞️'));
    const t = el('span', 'st-dvl-t');
    t.appendChild(el('b', '', tx('የDaVinci ኤዲቴን ካፕሽን አድርግ', 'Caption my DaVinci edit')));
    t.appendChild(el('span', 'st-sub', tx('በDaVinci ውስጥ የተከፈተውን ኤዲት፣ ሁሉንም ካሜራዎች', 'The edit you have open in DaVinci, with all its cameras')));
    b.appendChild(t);
    card.appendChild(b);
  }
  function home() {
    const at = document.querySelector('.st-dropcard');
    if (!at || !here()) { card.remove(); return; }
    if (card.previousSibling !== at) at.after(card);
    if (!card.firstChild) shut();
  }
  function frame(title) {
    card.textContent = '';
    card.classList.add('open');
    const h = el('div', 'st-dvl-top');
    h.appendChild(el('b', '', title));
    h.appendChild(btn('st-ico', '✕', shut));
    h.lastChild.title = tx('ዝጋ', 'Close');
    h.lastChild.setAttribute('aria-label', tx('ዝጋ', 'Close'));
    card.appendChild(h);
  }
  function failed(text, again) {
    frame(tx('አልተሳካም', 'That did not work'));
    card.appendChild(el('p', 'st-warn', text));
    const row = el('div', 'st-row');
    row.appendChild(btn('st-btn primary', '↻ ' + tx('እንደገና ሞክር', 'Try again'), again));
    row.appendChild(btn('st-link', tx('በፋይል ላክ', 'Use a file instead'), byFile));
    card.appendChild(row);
  }
  // no script at all: the sound out of DaVinci by hand, the captions back as a file
  function byFile() {
    run++;
    frame(tx('በፋይል ላክ', 'Use a file instead'));
    card.appendChild(steps([
      tx('በDaVinci ውስጥ ኤዲትዎን እንደ ቪዲዮ ያውጡ (Quick Export)', 'In DaVinci, save your edit as a video (Quick Export)'),
      tx('ያንን ቪዲዮ እዚህ ይምረጡና ቃላቱን ይፈትሹ', 'Choose that video here and check the words'),
      tx('ይላኩ → DaVinci → «ፋይል ለDaVinci»', 'Export → DaVinci → «File for DaVinci»')]));
    card.appendChild(btn('st-link', '← ' + tx('ተመለስ', 'Back'), start));
  }
  const stamp = () => { const d = new Date(), z = (n) => String(n).padStart(2, '0'); return d.getFullYear() + z(d.getMonth() + 1) + z(d.getDate()) + '-' + z(d.getHours()) + z(d.getMinutes()) + z(d.getSeconds()); };
  async function start() {
    const me = ++run;
    const dir = path.join(ST.projDir(), 'davinci', 'edits', stamp());
    try { fs.mkdirSync(dir, { recursive: true }); await install(dir); } catch (e) {
      failed(tx('ስክሪፕቱ በDaVinci ውስጥ ሊቀመጥ አልቻለም፦ ', 'The script could not be put into DaVinci: ') + (e && e.message ? e.message : e), start);
      return;
    }
    if (me !== run) return;
    frame(tx('የDaVinci ኤዲቴን ካፕሽን አድርግ', 'Caption my DaVinci edit'));
    card.appendChild(steps([tx('በDaVinci ውስጥ ኤዲትዎን ይክፈቱ', 'Open your edit in DaVinci'), tx('ከላይ ሜኑ፦ ', 'In the top menu: ') + MENU]));
    const st = live(tx('DaVinciን እየጠበቅን ነው…', 'Waiting for DaVinci…'));
    card.appendChild(st);
    const row = el('div', 'st-row');
    row.appendChild(openDv());
    row.appendChild(btn('st-link', tx('በፋይል ላክ', 'Use a file instead'), byFile));
    card.appendChild(row);
    const say = (t) => { st.lastChild.textContent = t; };
    const t0 = Date.now();
    let tip = false;
    for (;;) {
      await wait(400);
      if (me !== run) return;
      const m = msg(dir, 'sent.txt');
      if (m && m.err) {
        // the same folder and script: DaVinci's menu once more is the next try
        say(why(m)); st.classList.add('bad');
        ['progress.txt', 'sent.txt'].forEach((f) => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} });
        continue;
      }
      if (m) { st.classList.remove('bad'); say(tx('ኤዲቱ መጥቷል…', 'Your edit is here…')); await receive(dir, m, me, say); return; }
      const p = msg(dir, 'progress.txt');
      if (p) { st.classList.remove('bad'); say(tx('ድምፁ ከDaVinci እየመጣ ነው… ', 'The sound is coming from DaVinci… ') + (p.pct || 0) + '%'); }
      else if (!tip && Date.now() - t0 > 60000) {
        tip = true;
        st.after(el('p', 'st-sub', tx('«Scripts» በWorkspace ሜኑ ውስጥ የመጨረሻው ነው። «Amharic Captions» ከሌለ DaVinciን ዘግተው ይክፈቱት።', '«Scripts» is the last line of the Workspace menu. If «Amharic Captions» is not there, close DaVinci and open it again.')));
      }
    }
  }
  async function receive(dir, m, me, say2) {
    const wav = path.join(dir, V.linkName(m.name) + '.wav');
    const r = await helper(['sound', FFMPEG], { src: m.sound, dst: wav, parts: path.join(dir, 'part'), fps: m.fps, cuts: V.linkCuts(m) }, dir);
    if (me !== run) return;
    if (!r.ok || r.silent) { failed(r.silent ? why({ err: 'nosound' }) : why(null), start); return; }
    const L = { v: 1, wav: path.basename(wav), id: m.id, name: m.name, project: m.project, fps: m.fps, start: Number(m.start), stop: Number(m.stop), tc: m.tc, sig: m.sig, sent: null,
      parts: (r.parts || []).map((p) => ({ wav: path.basename(p.wav), offset: p.offset, duration: p.duration })) };
    keep(dir, L);
    try { if (path.dirname(m.sound).replace(/\\/g, '/') === dir.replace(/\\/g, '/')) fs.unlinkSync(m.sound); } catch (e) {}
    say2(tx('✓ «' + m.name + '» መጥቷል', '✓ «' + m.name + '» is here'));
    // another video was opened meanwhile: this one opens when the editor is back home
    while (review && review.classList.contains('show')) { await wait(500); if (me !== run) return; }
    shut();
    shape(m);
    window.__amhAppChoose(wav);                     // the captions start by themselves (studio.js)
  }

  // only the sound comes here: the length of a caption follows the edit's own
  // shape (as in Premiere), and goes back to the editor's choice afterwards
  let before = null;
  function shape(m) {
    const w = Number(m.w), h = Number(m.h);
    if (typeof setFormat !== 'function' || !(w > 0 && h > 0)) return;
    const want = w > h * 1.2 ? 'h' : 'v';
    if (want !== FORMAT) { before = { was: FORMAT, set: want }; setFormat(want, false); }
  }
  function unshape() {
    if (before && FORMAT === before.set) setFormat(before.was, false);
    before = null;
  }

  // ── the project that belongs to a DaVinci edit ───────────────────────────
  function keep(dir, L) { const f = path.join(dir, 'link.json'); fs.writeFileSync(f + '.tmp', JSON.stringify(L), { encoding: 'utf8' }); fs.renameSync(f + '.tmp', f); }
  function linkOf(video) {
    if (!video || !/\.wav$/i.test(video)) return null;
    const dir = path.dirname(video);
    try { const L = JSON.parse(read(path.join(dir, 'link.json'))); return L && L.v === 1 && L.wav === path.basename(video) ? { dir, L } : null; } catch (e) { return null; }
  }

  // its recordings, read one at a time (main.js, transcribeExtra)
  function parts(video) {
    const q = linkOf(video);
    const l = ((q && q.L.parts) || []).map((p) => Object.assign({}, p, { wav: path.join(q.dir, p.wav), name: p.wav }));
    return l.length > 1 && l.every((p) => fs.existsSync(p.wav)) ? l : null;
  }

  // the widest line, in letter heights: DaVinci draws Amharic in the computer's
  // own font (Windows: Ebrima, measured; the Mac's is Kefa, not tried)
  function widest(list) {
    const c = document.createElement('canvas').getContext('2d');
    if (!c) return 0;
    c.font = '100px Ebrima, Kefa, "Noto Sans Ethiopic", sans-serif';
    return Math.max(0, ...list.map((q) => Math.max(...String(q[2]).split('\n').map((t) => c.measureText(t).width / 100))));
  }

  // ── 4. back into DaVinci ─────────────────────────────────────────────────
  let busy = false;
  async function put(q, cues, out, o) {
    if (busy) return;
    busy = true;
    try { await putNow(q, cues, out, o || {}); } catch (e) {
      out.textContent = '';
      out.appendChild(el('div', 'st-warn', why(null)));
      ways(q, cues, out);
    } finally { busy = false; }
  }
  function ways(q, cues, out, primary) {
    const row = el('div', 'st-row');
    row.appendChild(btn('st-btn' + (primary === false ? '' : ' primary'), '↻ ' + tx('እንደገና ሞክር', 'Try again'), () => put(q, cues, out)));
    row.appendChild(btn('st-link', tx('በፋይል ላክ', 'Send as a file'), () => file(cues, out, q.L)));
    out.appendChild(row);
  }
  async function putNow({ dir, L }, cues, out, o) {
    const q = { dir, L };
    out.textContent = '';
    if (!cues.length) { out.appendChild(el('div', 'st-warn', tx('የሚገባ ካፕሽን የለም።', 'There are no captions to put in.'))); return; }
    const st = live(tx('ከDaVinci ጋር እየተገናኘ ነው…', 'Asking DaVinci…'));
    out.appendChild(st);
    const say = (t) => { st.lastChild.textContent = t; };
    let n = 1;
    while (fs.existsSync(path.join(dir, 'done' + n + '.txt'))) n++;
    // a job nobody answered (DaVinci was closed): written over
    const ask = async (job) => {
      const f = path.join(dir, 'job' + n + '.txt');
      fs.writeFileSync(f + '.tmp', V.linkText(job), { encoding: 'utf8' });
      try { fs.unlinkSync(f); } catch (e) {}
      fs.renameSync(f + '.tmp', f);
      if (!(await alive(dir))) {
        await install(dir);
        say(tx('በDaVinci ውስጥ አንድ ጊዜ ይጫኑ፦ ', 'Choose this once in DaVinci: ') + MENU);
        const row = el('div', 'st-row');
        row.appendChild(openDv());
        row.appendChild(btn('st-link', tx('በፋይል ላክ', 'Send as a file'), () => { stopped = true; file(cues, out, L); }));
        out.appendChild(row);
      }
      let stopped = false;
      for (;;) {
        await wait(300);
        if (stopped || !st.isConnected) return null;      // the page was closed, or the other way chosen
        const r = msg(dir, 'done' + n + '.txt');
        if (r) { n++; while (st.nextSibling) st.nextSibling.remove(); return r; }
      }
    };
    // the captions' own timeline when there is one (its style stays), else the edit itself
    const sent = L.sent && L.sent.id ? L.sent : null;
    let from = sent, e = null;
    if (sent) { e = await ask({ act: 'export', id: sent.id, file: 'now' + n + '.drt' }); if (!e) return; if (e.err === 'gone') { from = null; e = null; } }
    if (!e) { e = await ask({ act: 'export', id: L.id, file: 'now' + n + '.drt' }); if (!e) return; }
    if (e.err) { out.textContent = ''; out.appendChild(el('div', 'st-warn', why(e))); ways(q, cues, out); return; }
    if (e.sig !== (from ? sent.sig : L.sig) && !o.anyway) {
      // cut again in DaVinci after the sound came here: the times no longer fit
      out.textContent = '';
      out.appendChild(el('div', 'st-warn', tx('ኤዲቱ ድምፁ ከመጣ በኋላ በDaVinci ተቀይሯል። ካፕሽኖቹ በትክክለኛው ቦታ ላይሆኑ ይችላሉ።', 'The edit was changed in DaVinci after its sound came here. The captions may not be at the right place.')));
      const row = el('div', 'st-row');
      row.appendChild(btn('st-btn primary', tx('አዲሱን ድምፅ አምጣ', 'Get the new sound'), () => { ST.closeSheet(); ST.goHome(); setTimeout(start, 300); }));
      row.appendChild(btn('st-btn', tx('እንዲሁ አስገባ', 'Put in anyway'), () => put(q, cues, out, { anyway: true })));
      out.appendChild(row);
      return;
    }
    say(tx('ካፕሽኖቹ እየገቡ ነው…', 'Putting the captions in…'));
    const src = path.join(dir, 'now' + (n - 1) + '.drt'), name = 'back' + n + '.drt', dst = path.join(dir, name);
    const list = V.linkCues(cues);
    const base = { src, dst, cues: list, fps: e.fps, start: Number(e.start), stop: Number(e.stop), w: Number(e.w), h: Number(e.h), em: widest(list), em0: from ? widest(sent.cues) : 0 };
    const r = await (from ? helper(['fix'], Object.assign({ old: sent.cues }, base), dir) : helper(['put'], base, dir));
    if (from && r.ok && !r.changed && !r.again && !r.missed) {
      out.textContent = '';
      out.appendChild(el('div', 'st-ok', '✓ ' + tx('DaVinci ውስጥ ያሉት ቃላት አንድ ናቸው። የሚቀየር የለም።', 'DaVinci has the same words already. Nothing to change.')));
      return;
    }
    const fixed = !!from;
    if (!r.ok) {
      // the captions were deleted in DaVinci: put them in as new
      if (from) { L.sent = null; keep(dir, L); busy = false; await put(q, cues, out, o); busy = true; return; }
      out.textContent = ''; out.appendChild(el('div', 'st-warn', why(null))); ways(q, cues, out); return;
    }
    const title = fixed ? e.name.replace(/ \d+$/, '') : L.name + ' + ' + tx('ካፕሽን', 'captions');
    const d = await ask({ act: 'put', id: e.id, file: name, name: title, n: r.n, first: r.first, last: r.last, track: r.track });
    if (!d) return;
    out.textContent = '';
    if (d.err) { out.appendChild(el('div', 'st-warn', why(d))); ways(q, cues, out); return; }
    L.sent = { id: d.id, name: d.name, sig: e.sig, cues: list };
    keep(dir, L);
    for (let i = 1; i < n; i++) ['now', 'back'].forEach((k) => { try { fs.unlinkSync(path.join(dir, k + i + '.drt')); } catch (x) {} });
    out.appendChild(el('div', 'st-ok st-dvl-done', '✓ ' + (fixed && !r.again ? tx(r.changed + ' ካፕሽኖች ታርመዋል', r.changed + (r.changed === 1 ? ' caption is' : ' captions are') + ' corrected in DaVinci')
      : tx(d.n + ' ካፕሽኖች DaVinci ውስጥ ናቸው', d.n + (d.n === '1' ? ' caption is' : ' captions are') + ' in DaVinci'))));
    out.appendChild(el('div', 'st-sub', tx('Timeline፦ «' + d.name + '»። የቀድሞው አልተነካም።', 'Timeline: «' + d.name + '». The one before it is not touched.')));
    out.appendChild(el('div', 'st-sub', fixed ? tx('በDaVinci የሰጡት ስታይል እንዳለ ነው።', 'The style you gave in DaVinci stays.')
      : tx('ስታይል፦ አንድ ካፕሽን ይጫኑ → Inspector → Track። ቃል ካረሙ እዚህ እንደገና ያስገቡ፤ ስታይልዎ ይቆያል።', 'Style: click a caption → Inspector → Track. After fixing a word here, put them in again: your style stays.')));
    if (r.missed) out.appendChild(el('div', 'st-sub', 'ℹ ' + tx(r.missed + ' ካፕሽን በDaVinci ስለተቀየረ እንዳለ ተትቷል።', r.missed + ' changed in DaVinci by you: left as you wrote it.')));
    out.appendChild(openDv());
    if (window.__amhMarkDone) window.__amhMarkDone('davinci');
  }

  // ── the way without the script: a file at the timeline's own hour ────────
  function file(cues, out, L) {
    out.textContent = '';
    const X = window.__amhAppExport, c = window.__amhAppChosen && window.__amhAppChosen();
    const at = L ? L.start / V.linkFps(L.fps) : 3600;
    const s = V.srt(cues.map((q) => ({ start: q.start + at, end: q.end + at, text: q.text })));
    if (!s.n || !c) { out.appendChild(el('div', 'st-warn', tx('የሚቀመጥ ካፕሽን የለም።', 'There are no captions to save.'))); return; }
    let f = '';
    try {
      const dir = L ? ensureCaptionsDir() : path.dirname(c.path);
      f = X.uniquePath(dir, X.baseName() + ' (DaVinci)', '.srt');
      try { fs.writeFileSync(f, s.text, { encoding: 'utf8' }); } catch (e) { f = X.uniquePath(ensureCaptionsDir(), X.baseName() + ' (DaVinci)', '.srt'); fs.writeFileSync(f, s.text, { encoding: 'utf8' }); }
    } catch (e) { out.appendChild(el('div', 'st-warn', tx('አልተቀመጠም፦ ', 'Not saved: ') + e.message)); return; }
    out.appendChild(el('div', 'st-ok', '✓ ' + path.basename(f)));
    out.appendChild(steps([tx('ፋይሉን ወደ DaVinci Media Pool ይጎትቱ', 'Drag the file into DaVinci\u2019s Media Pool'),
      tx('በፋይሉ ላይ ቀኝ ክሊክ → Insert Selected Subtitles to → Timeline Using Timecode', 'Right-click it → Insert Selected Subtitles to → Timeline Using Timecode')]));
    // (seen in DaVinci 21.1: with an In/Out range set the insert does nothing, and says nothing)
    out.appendChild(el('div', 'st-sub', tx('ምንም ካልታየ በTimeline ላይ Alt+X ይጫኑ (In/Out ያጠፋል)፣ ከዚያ እንደገና ያስገቡ።', 'Nothing appears? Press Alt+X on the timeline (clears In/Out), then insert again.')));
    if (!L) out.appendChild(el('div', 'st-sub', tx('Timelineዎ በ01:00:00:00 ሲጀምር (የDaVinci የተለመደው)።', 'For a timeline that starts at 01:00:00:00 (DaVinci\u2019s usual).')));
    out.appendChild(btn('st-btn', '📂 ' + tx('ፋይሉን አሳይ', 'Show the file'), () => { try { APP.call('reveal', [f]); } catch (e) {} }));
    if (window.__amhMarkDone) window.__amhMarkDone('davinci');
  }

  window.__amhDvLink = { linkOf, parts, put, file, start, home };
  if (review) new MutationObserver(() => { if (!review.classList.contains('show')) setTimeout(() => { unshape(); home(); }, 50); }).observe(review, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('focus', () => { if (!review || !review.classList.contains('show')) home(); });
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setTimeout(() => { if (!card.classList.contains('open')) { card.textContent = ''; home(); } }, 0));
  setTimeout(home, 500);
})();
