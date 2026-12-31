/*
 * studio_capcut.js — Amharic Captions Studio, ⬆ Export → CapCut (1.35.0).
 *
 * Adds the captions, styled, as real editable texts to the editor's own
 * CapCut project (the maths: capcut_core.js). Safe by design:
 *  - only projects that use THIS video are offered;
 *  - never while CapCut is running (it would overwrite the change, or the
 *    project could be damaged) — "close CapCut first";
 *  - a backup of the project file first; ↶ puts it back exactly;
 *  - sending again replaces our captions, never doubles them;
 *  - nothing else in the project is touched.
 * The fonts are installed on this PC first (Windows' own font folder) so
 * CapCut finds the Amharic font the captions use.
 *
 * 1.36: the Studio home lists your CapCut projects — "Add captions" makes the
 * captions for EVERY video in the project (kept, so "Update" after re-cutting
 * in CapCut takes seconds; a Studio project's fixed captions are used when
 * there is one) and puts them back in, one track. Mac's CapCut too.
 */
(function () {
  'use strict';
  const C = window.AmhCapCut;
  const APP = window.__amhApp;
  if (!C || !APP) return;
  const tx = (am, en) => ((typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am') ? am : en);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (cls, text, title, fn) => { const b = el('button', cls, text); b.type = 'button'; if (title) b.title = title; b.addEventListener('click', fn); return b; };
  const BACKUP = '.amharic-captions.bak';     // draft_content.json + this: the project before our last change

  // where CapCut keeps its projects: Windows AppData\Local, Mac ~/Movies (1.36)
  function draftsDir() {
    const env = (window.process && window.process.env) || {};
    if (process.platform === 'darwin') return path.join(os.homedir(), 'Movies', 'CapCut', 'User Data', 'Projects', 'com.lveditor.draft');
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const user = path.join(local, 'CapCut', 'User Data');
    // another folder chosen in CapCut's settings (a full C: drive): CapCut
    // shows only what is there
    try {
      const own = C.customDrafts(fs.readFileSync(path.join(user, 'Config', 'globalSetting'), 'utf8'));
      if (own && fs.existsSync(own)) return path.normalize(own);
    } catch (e) {}
    return path.join(user, 'Projects', 'com.lveditor.draft');
  }
  // the light inside the letters: only in a CapCut it was seen to work in
  function lightOk() {
    if (process.platform === 'darwin') return false;
    const env = (window.process && window.process.env) || {};
    const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    try { return C.canGradient(fs.readdirSync(path.join(local, 'CapCut', 'Apps'))); } catch (e) { return false; }
  }
  // CapCut's own entrance on every caption. No question about it (the owner,
  // 2026-12-26: Options is the most unnecessary thing there): a Pro look comes
  // in softly, the others with the cyan flash. A choice saved before is not
  // read: nothing on the screen could change it back.
  const ccAnimNow = () => (typeof STYLE !== 'undefined' && C.PRO[STYLE] ? 'fadein' : 'cyan');
  function withAnim(look) {
    look.ccAnim = ccAnimNow();
    look.ccCache = path.join(path.dirname(path.dirname(draftsDir())), 'Cache');
    return look;
  }
  // CapCut running? (Windows: tasklist; Mac: pgrep)
  function capcutRunning() {
    return new Promise((resolve) => {
      let out = '';
      try {
        const mac = process.platform === 'darwin';
        const p = mac ? spawn('pgrep', ['-x', 'CapCut']) : spawn('tasklist', ['/FI', 'IMAGENAME eq CapCut.exe', '/NH']);
        p.stdout.on('data', (d) => { out += d; });
        p.on('close', () => resolve(mac ? /\d/.test(out) : /capcut\.exe/i.test(out)));
        p.on('error', () => resolve(false));
      } catch (e) { resolve(false); }
    });
  }
  // CapCut open? Say "close it" once and go on BY ITSELF the moment it is
  // closed (1.44: no "close CapCut, press again"). false = the editor cancelled.
  async function untilClosed(out) {
    if (!(await capcutRunning())) return true;
    const box = el('div', 'st-warn');
    box.appendChild(el('span', '', '⏳ ' + tx('CapCutን ይዝጉ — ሲዘጋ ወዲያውኑ በራሱ ይቀጥላል።', 'Close CapCut — it goes on by itself the moment CapCut is closed.') + ' '));
    let stop = false;
    box.appendChild(btn('st-link', tx('ተው', 'cancel'), '', () => { stop = true; }));
    out.appendChild(box);
    while (!stop) {
      await new Promise((r) => setTimeout(r, 1500));
      if (stop) break;
      if (!(await capcutRunning())) {
        await new Promise((r) => setTimeout(r, 1200));     // CapCut's last save is done
        box.remove();
        return true;
      }
    }
    box.remove();
    return false;
  }
  // open CapCut (the app finds it) — the end of every change
  function openBtn(out, again) {
    let here = {};
    try { here = (window.__amhAppExport && window.__amhAppExport.editors && window.__amhAppExport.editors()) || {}; } catch (e) {}
    if (here.capcut === false) return;
    out.appendChild(btn(again ? 'st-btn' : 'st-btn primary', '✂️ ' + tx('CapCutን ክፈት', 'Open CapCut'), '', () => { try { APP.call('openEditor', ['capcut']); } catch (e) {} }));
  }
  function readDraft(dir) {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'draft_content.json'))); } catch (e) { return null; }
  }
  // the CapCut projects that use this video, newest first
  function projectsFor(videoPath) {
    const root = draftsDir();
    let names = [];
    try { names = fs.readdirSync(root); } catch (e) { return { root, list: [], none: true }; }
    const want = C.normPath(videoPath);
    const list = [];
    names.forEach((n) => {
      if (n.charAt(0) === '.') return;
      const dir = path.join(root, n);
      let st = null;
      try { st = fs.statSync(path.join(dir, 'draft_content.json')); } catch (e) { return; }
      const d = readDraft(dir);
      if (!d) return;
      const s = C.summary(d);
      if (!s.videos.some((v) => C.normPath(v) === want)) return;
      list.push({ name: n, dir, at: st.mtimeMs, ours: s.ours, backup: fs.existsSync(path.join(dir, 'draft_content.json' + BACKUP)) });
    });
    return { root, list: list.sort((a, b) => b.at - a.at) };
  }

  // every CapCut project, newest first (the Studio home, 1.36)
  function allProjects(limit) {
    const root = draftsDir();
    let names = [];
    try { names = fs.readdirSync(root); } catch (e) { return null; }
    const list = [];
    names.forEach((n) => {
      if (n.charAt(0) === '.') return;
      const dir = path.join(root, n);
      try { list.push({ name: n, dir, at: fs.statSync(path.join(dir, 'draft_content.json')).mtimeMs }); } catch (e) {}
    });
    list.sort((a, b) => b.at - a.at);
    return list.slice(0, limit || 8).map((p) => {
      const d = readDraft(p.dir);
      const vids = d ? C.videosOf(d) : [];
      const ch = d ? C.chosenAnims(d) : {};
      return Object.assign(p, { videos: vids, here: vids.filter((v) => fs.existsSync(v)), ours: d ? C.ourTracks(d).length : 0,
        anim: Object.keys(ch).map((k) => ch[k].name).filter(Boolean).join(' + '),
        backup: fs.existsSync(path.join(p.dir, 'draft_content.json' + BACKUP)) });
    }).filter((p) => p.videos.length);
  }

  // ── the words of a video, kept (1.36): "Update" after re-cutting in CapCut
  // takes seconds, no new transcription. The Studio project's own captions
  // (with the editor's fixes) win when there is one for that video.
  const cacheDir = () => path.join(window.__amhStudio.projDir(), 'capcut-words');
  const cacheFile = (v) => path.join(cacheDir(), window.AmhStudio.projectId(v) + '.json');
  function stamp(v) { try { const s = fs.statSync(v); return s.size + ':' + Math.round(s.mtimeMs); } catch (e) { return ''; } }
  function studioCues(v) {
    const p = (window.__amhStudio.listProjects() || []).find((x) => C.normPath(x.video) === C.normPath(v));
    if (!p || !p.cues || !p.cues.length) return null;
    const ed = p.edit;
    if (ed && ed.S && ed.media) {
      const id = Object.keys(ed.media).find((k) => C.normPath(ed.media[k].path) === C.normPath(v));
      if (id && ed.S[id] && ed.S[id].length) return ed.S[id];
    }
    return ed ? null : p.cues;            // no edit: the captions are in the file's time
  }
  function cachedCues(v) {
    const own = studioCues(v);
    if (own) return own;
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile(v)));
      if (c && c.stamp === stamp(v) && Array.isArray(c.cues)) return c.cues;
    } catch (e) {}
    return null;
  }
  function keepCues(v, cues) {
    try {
      if (!fs.existsSync(cacheDir())) fs.mkdirSync(cacheDir(), { recursive: true });
      fs.writeFileSync(cacheFile(v), JSON.stringify({ video: v, stamp: stamp(v), cues }), { encoding: 'utf8' });
    } catch (e) {}
  }

  // ── what we sent to each CapCut project (1.39), so fixes made in CapCut
  // are recognised on Update — kept in the Studio's own folder, not CapCut's
  const sentFile = (dir) => path.join(cacheDir(), 'sent-' + window.AmhStudio.projectId(dir) + '.json');
  function loadSent(dir) { try { return JSON.parse(fs.readFileSync(sentFile(dir))); } catch (e) { return null; } }
  // ('#layer', 1.95.150: the drawn captions we sent, for "Update in CapCut")
  function saveSent(dir, draft, layer) {
    try {
      if (!fs.existsSync(cacheDir())) fs.mkdirSync(cacheDir(), { recursive: true });
      const was = layer ? null : loadSent(dir), l = layer || (was && was['#layer']);
      fs.writeFileSync(sentFile(dir), JSON.stringify(Object.assign(C.sentMap(draft), l ? { '#layer': l } : {})), { encoding: 'utf8' });
    } catch (e) {}
  }
  // the editor's CapCut fixes -> 🧠 memory (word for word) ; returns the pairs
  function learn(edits) {
    const pairs = [];
    edits.forEach((e) => C.wordPairs(e.was, e.text).forEach((p) => pairs.push(p)));
    if (!pairs.length || typeof loadFixStore !== 'function') return [];
    const st = loadFixStore();
    pairs.forEach(([w, r]) => rememberFix(st, w, r, true));
    saveFixStore(st);
    return pairs;
  }
  // the remembered fixes on captions made before they were learned
  function withMemory(cues) {
    if (typeof loadFixStore !== 'function' || typeof applyFixes !== 'function') return cues;
    const fx = activeFixes(loadFixStore());
    if (!Object.keys(fx).length) return cues;
    return cues.map((c) => Object.assign({}, c, { text: applyFixes(c.text, fx).text }));
  }
  // build for these items, keep the editor's fixes, write (backup first);
  // returns { built, kept, lost, learned } or throws
  function writeProject(p, d, items, look) {
    // what we sent (or, for a project sent before 1.39, what we would have)
    const sent = loadSent(p.dir) || (C.ourTracks(d).length ? C.expectedSent(d, C.buildTrackAll(d, items, look)) : null);
    const edits = C.userEdits(d, sent);
    const learned = learn(edits);
    const built = C.buildTrackAll(d, items.map((it) => ({ video: it.video, cues: withMemory(it.cues) })), look);
    const k = C.keepEdits(built, edits);
    if (!built.placed) return { built, kept: 0, lost: k.lost, learned };
    const file = path.join(p.dir, 'draft_content.json');
    const out = C.addTrack(d, built);
    fs.copyFileSync(file, file + BACKUP);
    fs.writeFileSync(file, JSON.stringify(out), { encoding: 'utf8' });
    saveSent(p.dir, out);
    return { built, kept: k.kept, lost: k.lost, learned };
  }
  function fixesNote(r, out) {
    if (r.kept) out.appendChild(el('div', 'st-sub', '✍ ' + r.kept + ' ' + tx('በCapCut ያረሙት ካፕሽን(ኖች) እንዳሉ ቀርተዋል።', 'caption(s) you fixed in CapCut were kept.')));
    if (r.learned && r.learned.length) out.appendChild(el('div', 'st-sub', '🧠 ' + tx('ተማረ፦ ', 'Learned: ') +
      r.learned.slice(0, 4).map((x) => x[0] + ' → ' + x[1]).join(' · ') + tx(' — ከአሁን በኋላ በሁሉም ቪዲዮዎች ይስተካከላል።', ' — fixed in every video from now on.')));
    if (r.lost && r.lost.length) out.appendChild(el('div', 'st-warn', '⚠ ' + r.lost.length + ' ' + tx('ያረሙት ካፕሽን ቦታው ስለተቆረጠ አልተቀመጠም፦ ', 'fixed caption(s) were in a part that is cut now: ') +
      r.lost.slice(0, 2).map((e) => '«' + e.text + '»').join(', ')));
  }

  // the captions in the video FILE's time (the edit may have cut or moved them)
  function fileCues(videoPath) {
    const ed = window.__amhEditor, E = window.AmhEdit;
    const cues = (typeof reviewCues !== 'undefined' && reviewCues) || [];
    if (!ed || !E || !ed.state) return cues;
    const st = ed.state();
    if (!st.built) return cues;
    const S = E.syncBack(st.clips, st.SRC, cues);
    const id = Object.keys(st.media || {}).find((k) => C.normPath(st.media[k].path) === C.normPath(videoPath));
    return (id && S[id]) || cues;
  }
  const FONT_FILES = { sans: ['NotoSansEthiopic-Bold.ttf', 'NotoSansEthiopic-Regular.ttf'], menbere: ['Menbere-Bold.ttf', 'Menbere-Regular.ttf'],
    serif: ['NotoSerifEthiopic-Bold.ttf', 'NotoSerifEthiopic-Regular.ttf'], abyssinica: ['AbyssinicaSIL-Regular.ttf'],
    yebse: ['yebse.ttf'], washra: ['washrab.ttf'], agbalumo: ['Agbalumo-Regular.ttf'], tint: ['tint.ttf'], fantuwua: ['fantuwua.ttf'],
    jiret: ['jiret.ttf'], hibur: ['HiburMono-Regular.ttf'], gothic: ['yigezubisratgothic.ttf'],
    // 1.94.81
    sanslight: ['NotoSansEthiopic-Light.ttf'], sansmedium: ['NotoSansEthiopic-Medium.ttf'], sanssemi: ['NotoSansEthiopic-SemiBold.ttf'], sansblack: ['NotoSansEthiopic-Black.ttf'], sanscond: ['NotoSansEthiopic-CondensedBold.ttf'], sanscondblack: ['NotoSansEthiopic-CondensedBlack.ttf'],
    seriflight: ['NotoSerifEthiopic-Light.ttf'], serifmedium: ['NotoSerifEthiopic-Medium.ttf'], serifblack: ['NotoSerifEthiopic-Black.ttf'], serifcond: ['NotoSerifEthiopic-CondensedBold.ttf'], menberethin: ['Menbere-Thin.ttf'],
    menberelight: ['Menbere-Light.ttf'], menberemedium: ['Menbere-Medium.ttf'], washrasb: ['washrasb.ttf'], zelan: ['zelan.ttf'], hiwua: ['hiwua.ttf'],
    wookianos: ['wookianos.ttf'], goffer: ['goffer.ttf'], gsans: ['GoogleSans.ttf'] };
  // the font file CapCut should use: installed in Windows' font folder (so it
  // stays when the Studio updates); the Studio's own copy if that fails
  // (1.95.47: asked once - looking at the font folder took 13 s every time)
  const fontMemo = {};
  let uiFontNew = false;      // the font CapCut's own windows need came with this send
  function fontPath(id) {
    const k = String(id || 'sans');
    if (!fontMemo[k]) fontMemo[k] = fontPath0(id).then((p) => { if (!p) delete fontMemo[k]; return p; });
    return fontMemo[k];
  }
  async function fontPath0(id) {
    // 1.94.81: the editor's own font ("u:<file>", Documents / AmharicCaptions / Fonts)
    if (/^u:[^\\/]+$/.test(String(id || '')) && typeof USER_FONTS_DIR !== 'undefined') {
      const p = path.join(USER_FONTS_DIR, String(id).slice(2));
      if (fs.existsSync(p)) return p.split(path.sep).join('/');
    }
    const names = FONT_FILES[id] || FONT_FILES.sans;
    let dir = '';
    try { const r = typeof installFonts === 'function' ? await installFonts() : null; dir = (r && r.dir) || ''; if (((r && r.installed) || []).indexOf('0 Amharic') >= 0) uiFontNew = true; } catch (e) {}
    const own = typeof RUNTIME !== 'undefined' && RUNTIME ? path.join(RUNTIME, 'fonts') : '';
    for (const d of [dir, own]) {
      if (!d) continue;
      for (const n of names) { const p = path.join(d, n); if (fs.existsSync(p)) return p.replace(/\\/g, '/'); }
    }
    return '';
  }

  async function send(p, video, out) {
    out.textContent = '';
    if (!(await untilClosed(out))) return;
    const file = path.join(p.dir, 'draft_content.json');
    const d = readDraft(p.dir);
    if (!d) { out.appendChild(el('div', 'st-warn', tx('ፕሮጀክቱ ሊነበብ አልቻለም።', 'The project could not be read.'))); return; }
    const style = typeof STYLE !== 'undefined' ? STYLE : 'plain';
    const o = typeof styleOpts === 'function' ? styleOpts(style) : {};
    const cv = d.canvas_config || {};
    const portrait = (cv.height || 1920) > (cv.width || 1080);
    const look = withAnim(C.lookFor(style, Object.assign({ light: lightOk() }, o), await fontPath(o.font || 'sans'), portrait, window.__amhSubs && window.__amhSubs.state().capY, (cv.height || 1920) / (cv.width || 1080)));
    void file;
    let r;
    try { r = writeProject(p, d, [{ video, cues: fileCues(video) }], look); } catch (e) {
      out.appendChild(el('div', 'st-warn', tx('አልተሳካም፦ ', 'Failed: ') + (e && e.message ? e.message : e)));
      return;
    }
    const built = r.built;
    if (!built.placed) {
      out.appendChild(el('div', 'st-warn', tx('በዚህ ፕሮጀክት ውስጥ የዚህ ቪዲዮ ክፍል ከካፕሽኖቹ ጋር አልተገኘም።', 'No part of this video with captions was found in the project.')));
      return;
    }
    out.appendChild(el('div', 'st-ok', '✓ ' + built.placed + ' ' + tx('ካፕሽኖች ወደ «' + p.name + '» ተጨመሩ — CapCutን ይክፈቱ።', 'captions added to «' + p.name + '» — open CapCut.')));
    if (window.__amhMarkDone) window.__amhMarkDone('capcut');
    if (built.skipped) out.appendChild(el('div', 'st-sub', built.skipped + ' ' + tx('ካፕሽኖች ቪዲዮው በፕሮጀክቱ ውስጥ በሌለበት ክፍል ስለሆኑ አልተጨመሩም።', 'captions are in parts of the video that are not in the project, so they were left out.')));
    fixesNote(r, out);
    out.appendChild(el('div', 'st-sub', tx('እያንዳንዱ ካፕሽን በCapCut ውስጥ እንደሚታረም ጽሑፍ ነው።', 'Each caption is a CapCut text you can edit.')));
    openBtn(out);
    out.appendChild(btn('st-btn', '↶ ' + tx('የCapCut ለውጡን መልስ', 'Undo the CapCut change'), '', () => undo(p, out)));
  }
  // Caption a whole CapCut project (1.36): every video in it (made once,
  // kept), all into one track; the same safety as the Export card.
  let busy = false;
  async function captionProject(p, out, onDone) {
    if (busy) return;
    out.textContent = '';
    const say = (t, cls) => { const d = el('div', cls || 'st-sub', t); out.appendChild(d); return d; };
    const d = readDraft(p.dir);
    if (!d) { say(tx('ፕሮጀክቱ ሊነበብ አልቻለም።', 'The project could not be read.'), 'st-warn'); return; }
    const vids = C.videosOf(d);
    const missing = vids.filter((v) => !fs.existsSync(v));
    busy = true;
    const items = [];
    try {
      for (let i = 0; i < vids.length; i++) {
        const v = vids[i];
        if (!fs.existsSync(v)) continue;
        let cues = cachedCues(v);
        if (!cues) {
          const line = say('⏳ ' + tx('ካፕሽን እየተሰራ ነው', 'Making captions') + ' (' + (i + 1) + '/' + vids.length + ') · ' + path.basename(v));
          try { cues = await transcribeExtra(v); } catch (e) { line.textContent = '⚠ ' + path.basename(v) + ': ' + (e && e.message ? e.message : e); line.className = 'st-warn'; continue; }
          keepCues(v, cues);
          line.textContent = '✓ ' + path.basename(v);
        }
        items.push({ video: v, cues });
      }
    } finally { busy = false; }
    if (!items.length) { say(tx('ምንም ካፕሽን አልተሰራም።', 'No captions were made.'), 'st-warn'); return; }
    if (!(await untilClosed(out))) return;      // the captions are made while CapCut is still open
    // 1.94.13: CapCut saves its own changes when it closes. Writing the draft
    // we read before transcribing erased those edits and used the old clip
    // positions; re-read it now and only write videos still in the project.
    const fresh = readDraft(p.dir);
    if (!fresh) { say(tx('ፕሮጀክቱ ሊነበብ አልቻለም።', 'The project could not be read.'), 'st-warn'); return; }
    const still = C.videosOf(fresh).map((v) => C.normPath(v));
    const live = items.filter((it) => still.indexOf(C.normPath(it.video)) >= 0);
    if (!live.length) { say(tx('ቪዲዮው ከፕሮጀክቱ ውስጥ አልተገኘም።', 'The video is no longer in the project.'), 'st-warn'); return; }
    const style = typeof STYLE !== 'undefined' ? STYLE : 'plain';
    const o = typeof styleOpts === 'function' ? styleOpts(style) : {};
    const cv = fresh.canvas_config || {};
    const portrait = (cv.height || 1920) > (cv.width || 1080);
    const look = withAnim(C.lookFor(style, Object.assign({ light: lightOk() }, o), await fontPath(o.font || 'sans'), portrait, undefined, (cv.height || 1920) / (cv.width || 1080)));
    let r;
    try { r = writeProject(p, fresh, live, look); } catch (e) { say(tx('አልተሳካም፦ ', 'Failed: ') + (e && e.message ? e.message : e), 'st-warn'); return; }
    const built = r.built;
    if (!built.placed) { say(tx('በፕሮጀክቱ ውስጥ ካፕሽን የሚገባበት ቦታ አልተገኘም።', 'No place for captions was found in the project.'), 'st-warn'); return; }
    out.textContent = '';
    say('✓ ' + built.placed + ' ' + tx('ካፕሽኖች ወደ «' + p.name + '» ገብተዋል — CapCutን ይክፈቱ።', 'captions are in «' + p.name + '» — open CapCut.'), 'st-ok');
    if (window.__amhMarkDone) window.__amhMarkDone('capcut');
    if (missing.length) say(tx(missing.length + ' ቪዲዮ(ዎች) በዚህ ኮምፒውተር ላይ አልተገኙም፦ ', missing.length + ' video(s) not found on this PC: ') + missing.map((v) => path.basename(v)).join(', '));
    fixesNote(r, out);
    say(tx('በCapCut ውስጥ ቪዲዮውን ቢቆርጡ፣ እዚህ "አዘምን" ይጫኑ — በሰከንዶች ይስተካከላል።', 'Cut the video again in CapCut? Press "Update" here — it is redone in seconds.'));
    openBtn(out);
    out.appendChild(btn('st-btn', '↶ ' + tx('የCapCut ለውጡን መልስ', 'Undo the CapCut change'), '', () => undo(p, out)));
    if (onDone) onDone('✓ ' + built.placed + ' ' + tx('ካፕሽኖች ወደ «' + p.name + '» ገብተዋል — CapCutን ይክፈቱ።', 'captions are in «' + p.name + '» — open CapCut.') +
      (r.kept ? ' ✍ ' + r.kept + ' ' + tx('ያረሙት ቀርቷል', 'of your fixes kept') : '') +
      (r.learned && r.learned.length ? ' · 🧠 ' + r.learned.map((x) => x[0] + '→' + x[1]).slice(0, 3).join(', ') : ''));
  }

  // the Studio home: your CapCut projects
  let ccOpen = false;
  function homeCard(note) {
    const anchor = document.getElementById('studioRecent');
    if (!anchor || !anchor.parentNode) return;
    let card = document.getElementById('studioCapcut');
    if (!card) {
      card = el('div', 'card studio-recent st-cchome');
      card.id = 'studioCapcut';
    }
    // a CapCut user (1.38): their CapCut projects come first, above Recent
    let ed = '';
    try { ed = (typeof loadSettings === 'function' && loadSettings().editor) || ''; } catch (e) {}
    if (ed === 'capcut') { if (card.nextSibling !== anchor) anchor.before(card); }
    else if (card.previousSibling !== anchor) anchor.after(card);
    // 1.94.10 (owner: "the CapCut projects are not necessary"); 1.95.68: none
    // at all - the work starts from the Studio, CapCut gets a new project
    const list = [];
    card.textContent = '';
    card.style.display = list && list.length ? '' : 'none';
    if (!list || !list.length) return;
    // 1.95.2 (owner: "too many recent and CapCut"): one line on the home;
    // the CapCut projects open under it on a click
    if (typeof note === 'string' && note) ccOpen = true;
    const head = btn('st-cc-head', '✏️ ' + tx('በCapCut ፕሮጀክት ላይ ካፕሽን ይጨምሩ', 'Add captions to a CapCut project') + ' · ' + list.length + (ccOpen ? ' ▴' : ' ▾'), '', () => { ccOpen = !ccOpen; homeCard(); });
    head.setAttribute('aria-expanded', ccOpen ? 'true' : 'false');
    card.appendChild(head);
    card.classList.toggle('st-cc-shut', !ccOpen);
    if (typeof note === 'string' && note) card.appendChild(el('div', 'st-ok', note));
    const style = typeof STYLE !== 'undefined' ? STYLE : 'plain';
    const sname = typeof styleLabel === 'function' ? styleLabel(style) : style;
    card.appendChild(el('div', 'st-sub', tx('ስታይል፦ ', 'Style: ') + sname));
    // one tip for all (1.45), not one per project
    const res = el('div', 'st-ccres');
    const grid = el('div', 'studio-grid st-ccgrid');
    list.forEach((p) => {
      const c = el('div', 'studio-proj st-cccard');
      // CapCut's own cover picture; our new projects: a frame of the video
      const pic = el('div', 'st-thumb');
      const img = el('img');
      img.alt = '';
      pic.appendChild(img);
      const cover = path.join(p.dir, 'draft_cover.jpg');
      if (fs.existsSync(cover)) { try { img.src = APP.call('media', [cover]); pic.classList.add('has'); } catch (e) {} }
      else if (p.here[0] && window.__amhStudio && window.__amhStudio.thumbFor) window.__amhStudio.thumbFor(p.here[0], img);
      if (p.ours) pic.appendChild(el('span', 'st-thumb-tag', '✓ ' + tx('ካፕሽን አለው', 'captioned')));
      c.appendChild(pic);
      const info = el('div', 'st-pmeta');
      const name = el('b', '', p.name);
      name.title = p.dir;
      info.appendChild(name);
      info.appendChild(el('span', '', p.videos.length + ' ' + tx('ቪዲዮ', p.videos.length === 1 ? 'video' : 'videos') + ' · ' + new Date(p.at).toLocaleDateString() +
        (p.here.length < p.videos.length ? ' · ⚠ ' + tx('ቪዲዮ ጠፍቷል', 'video missing') : '')));
      const row = el('div', 'st-row st-ccbtns');
      const go = btn('st-btn primary', p.ours ? '↻ ' + tx('አዘምን', 'Update') : '＋ ' + tx('ካፕሽን ጨምር', 'Add captions'), '', async () => {
        go.disabled = true;
        try { await captionProject(p, res, (msg) => setTimeout(() => homeCard(msg), 300)); } finally { go.disabled = false; }
      });
      if (!p.here.length) go.disabled = true;
      row.appendChild(go);
      if (p.backup) row.appendChild(btn('st-btn', '↶', tx('የመጨረሻውን ለውጥ መልስ', 'Undo the last change'), () => undo(p, res)));
      info.appendChild(row);
      c.appendChild(info);
      grid.appendChild(c);
    });
    card.appendChild(grid);
    card.appendChild(res);
  }
  // the home shows: refresh the list (CapCut may have saved new projects)
  const review = document.getElementById('review');
  if (review) new MutationObserver(() => { if (!review.classList.contains('show')) setTimeout(homeCard, 50); })
    .observe(review, { attributes: true, attributeFilter: ['class'] });
  window.addEventListener('focus', () => { if (!busy && (!review || !review.classList.contains('show'))) homeCard(); });
  // 1.94.4: English / Amharic switch — this card was written once and stayed in the old language
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setTimeout(() => { if (!busy) homeCard(); }, 0));
  setTimeout(homeCard, 400);

  // copy the chosen CapCut animation to every caption of ours (1.37)
  async function spread(p, out) {
    out.textContent = '';
    if (!(await untilClosed(out))) return;
    const file = path.join(p.dir, 'draft_content.json');
    const d = readDraft(p.dir);
    if (!d) return;
    if (!loadSent(p.dir)) saveSent(p.dir, d);
    const r = C.spreadAnims(d);
    if (!r.n) { out.appendChild(el('div', 'st-warn', tx('የተሰጠ እንቅስቃሴ አልተገኘም።', 'No animation was found.'))); return; }
    try {
      fs.copyFileSync(file, file + BACKUP);
      fs.writeFileSync(file, JSON.stringify(r.draft), { encoding: 'utf8' });
    } catch (e) { out.appendChild(el('div', 'st-warn', tx('አልተሳካም፦ ', 'Failed: ') + (e && e.message ? e.message : e))); return; }
    out.appendChild(el('div', 'st-ok', '✓ «' + r.names.join(' + ') + '» ' + tx('ለ ' + r.n + ' ካፕሽኖች ተሰጥቷል — CapCutን ይክፈቱ።', 'is on all ' + r.n + ' captions — open CapCut.')));
    openBtn(out);
    out.appendChild(btn('st-btn', '↶ ' + tx('መልስ', 'Undo'), '', () => undo(p, out)));
  }
  async function undo(p, out) {
    if (!(await untilClosed(out))) return;
    const file = path.join(p.dir, 'draft_content.json');
    try {
      fs.copyFileSync(file + BACKUP, file);
      fs.unlinkSync(file + BACKUP);
      out.textContent = '';
      out.appendChild(el('div', 'st-ok', '✓ ' + tx('«' + p.name + '» እንደነበረው ተመልሷል።', '«' + p.name + '» is back as it was.')));
    } catch (e) { out.appendChild(el('div', 'st-warn', tx('መመለስ አልተቻለም፦ ', 'Could not undo: ') + (e && e.message ? e.message : e))); }
  }

  // the video's length and size (ffmpeg, like the editor's media); a phone
  // video turned by its rotation tag is tall
  function probeVideo(p) {
    return new Promise((resolve) => {
      execFile(FFMPEG, ['-hide_banner', '-i', p], { timeout: 30000 }, (err, so, se) => {
        const t = String(se || (err && err.message) || '');
        const d = t.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        const vm = t.match(/Stream[^\n]*Video:[^\n]*?\s(\d{2,5})x(\d{2,5})/);
        let w = vm ? Number(vm[1]) : 0, h = vm ? Number(vm[2]) : 0;
        if (/rotation of -?(90|270)\.00/.test(t) || /rotate\s*:\s*(90|270)\b/.test(t)) { const x = w; w = h; h = x; }
        resolve({ dur: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0, w, h, audio: /Stream[^\n]*Audio:/.test(t) });
      });
    });
  }
  // the project's picture on CapCut's home: CapCut draws its own only after the
  // project was opened once, so a new one was a black tile among the others.
  // A frame of the video's first clip; without it the project is still fine.
  // The middle square (what CapCut shows of it) with a strip of 16 green and
  // dark fields: amh_ccopen.py finds this very project by it and opens it.
  function coverBits() {
    const mid = '1111111'.split('').concat('0000000'.split(''));
    for (let i = mid.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)), x = mid[i]; mid[i] = mid[j]; mid[j] = x; }
    return '1' + mid.join('') + '1';
  }
  function coverFilter(bits) {
    const box = (x, y, w, h, c) => 'drawbox=x=' + x + ':y=' + y + ':w=' + w + ':h=' + h + ':color=' + c + ':t=fill';
    // 480 x 480: fields of 24 from x 48 (10 %), on a dark band
    return ["crop='min(iw,ih)':'min(iw,ih)'", 'scale=480:480', 'setsar=1', box(36, 24, 408, 34, '0x06110C')]
      .concat(bits.split('').map((b, i) => (b === '1' ? box(48 + i * 24, 29, 24, 24, '0x34D17F') : '')).filter(Boolean)).join(',');
  }
  function writeCover(video, at, dir, bits) {
    return new Promise((resolve) => {
      execFile(FFMPEG, ['-hide_banner', '-y', '-ss', String(Math.max(0, at || 0)), '-i', video, '-frames:v', '1', '-vf', coverFilter(bits), '-q:v', '2',
        path.join(dir, 'draft_cover.jpg')], { timeout: 15000 }, (err) => resolve(!err));
    });
  }
  // the Studio's timeline, and its captions in each file's own seconds
  function studioItems(video) {
    // ✂️ 1.95.47: the EDIT goes to CapCut - its frame, its cuts, the face
    // followed, the zooms - not the raw file (a 9:16 edit came in as the
    // uncut 16:9 video, with the captions of the parts that were cut out)
    const ed = window.__amhEditor, E = window.AmhEdit;
    const st = ed && ed.state ? ed.state() : null;
    const plan = st && st.built && E && E.capcutPlan ? E.capcutPlan(st.clips, st.media, st.fmt, st.zm, E.trackedState(st)) : null;
    const edit = !!(plan && plan.segs.length);
    const vids = edit ? plan.segs.map((s) => s.path).filter((p, i, a) => a.indexOf(p) === i) : [video];
    const items = vids.map((v) => ({ video: v, cues: withMemory(fileCues(v)) }));
    return { E, st, plan, edit, items };
  }
  // ... as a CapCut project (not written yet), with the text captions for it
  async function studioDraft(video, src, sk, root, name) {
    const { plan, edit, items } = src;
    let nd;
    // 1.95.50: each title's own font file (CapCut finds a font by its file)
    if (edit) for (const ti of plan.titles || []) ti.fontPath = await fontPath(ti.font || 'sans');
    if (edit) nd = C.editDraft(sk, plan, { root, name });
    else {
      const info = await probeVideo(video);
      if (!info.dur) throw new Error(tx('ቪዲዮው ሊነበብ አልቻለም', 'the video could not be read'));
      nd = C.newDraft(sk, Object.assign({ path: video }, info), { root, name });
    }
    const style = typeof STYLE !== 'undefined' ? STYLE : 'plain';
    const o = typeof styleOpts === 'function' ? styleOpts(style) : {};
    const cv = nd.draft.canvas_config;
    const look = withAnim(C.lookFor(style, Object.assign({ light: lightOk() }, o), await fontPath(o.font || 'sans'), cv.height > cv.width, window.__amhSubs && window.__amhSubs.state().capY, cv.height / cv.width));
    // short one-line captions as the look shows them, each a text to edit
    const built = C.buildTrackAll(nd.draft, items.map((it) => ({ video: it.video, cues: C.phraseCues(it.cues, style, look) })), look);
    return { nd, look, built };
  }
  let making = false;
  async function newProject(video, out) {
    if (making) return;
    making = true;
    try { await makeNew(video, out); } finally { making = false; }
  }
  // 1.95.148: the captions drawn by the Studio itself, as a see-through video in
  // the project's own folder. Null when it cannot be drawn: then the text
  // captions stay in sight, as before.
  const OWN_DIR = '##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##';      // CapCut's own word for "this project's folder"
  const seenCues = (src) => (src.edit ? ((typeof reviewCues !== 'undefined' && reviewCues) || []) : src.items[0].cues);
  // the disk is full: said in plain words, not as an error of the computer
  const fullDisk = (e) => /no space left|enospc|errno 28|winerror 112|disk full|not enough space/i.test(String((e && e.message) || e || ''));
  const FULL = () => tx('ኮምፒውተርዎ ላይ ቦታ አልቋል። ጥቂት ቦታ ያስለቅቁና እንደገና ይሞክሩ። የCapCut ፕሮጀክትዎ እንደነበረ ነው።', 'Your computer has no free space left. Free some space and try again. Your CapCut project is as it was.');
  let noRoom = false;
  async function drawLayer(cues, w, h, total, st, note) {
    if (typeof renderStyled !== 'function' || typeof STYLE === 'undefined' || STYLE === 'plain' || (typeof STYLE_OK !== 'undefined' && !STYLE_OK)) return null;
    const rows = styleCues(cues).filter((q) => q[1] < total);
    if (!rows.length) return null;
    const ed = window.__amhEditor, E = window.AmhEdit;
    let o = styleOpts(STYLE);
    if (st && ed.offMouth) o = ed.offMouth(E.capsOptsFor(o, st.fmt, st.fmt), st, w, h);
    const file = path.join(os.tmpdir(), 'amh_capcut_' + Date.now() + '.mov');
    noRoom = false;
    try {
      const r = await renderStyled({ cues: rows, style: STYLE, opts: o, width: w, height: h, fps: 30, out: file, mode: 'overlay', codec: 'capcut',
        tag: typeof needsTag === 'function' ? needsTag() : true }, note);
      if (!fs.existsSync(file)) throw new Error('no file');
      return { file, path: OWN_DIR + '/amharic/Captions.mov', name: 'Captions.mov', w, h, t0: r.t0 || 0, dur: r.duration, spans: r.spans || [], fps: 30 };
    } catch (e) {
      noRoom = fullDisk(e);
      try { fs.unlinkSync(file); } catch (e2) {}
      if (typeof log === 'function') log('CapCut: the caption layer could not be drawn (' + (e && e.message ? e.message : e) + '); the captions went as text.');
      return null;
    }
  }
  async function makeNew(video, out) {
    out.textContent = '';
    const say = (t, cls) => { const d = el('div', cls || 'st-sub', t); out.appendChild(d); return d; };
    const root = draftsDir();
    if (!fs.existsSync(root)) { say(tx('CapCut በዚህ ኮምፒውተር ላይ አልተገኘም። ከጫኑት በኋላ አንድ ጊዜ ይክፈቱት።', 'CapCut was not found on this PC. After installing it, open it once.'), 'st-warn'); out.appendChild(btn('st-btn', '↻ ' + tx('እንደገና ይሞክሩ', 'Try again'), '', () => newProject(video, out)));
      // 1.95.100: not stuck without it - the captions as a file
      if (window.__amhSrtInstead) out.appendChild(btn('st-link', tx('ይልቁንስ .srt ያስቀምጡ', 'Save .srt instead'), '', () => window.__amhSrtInstead(out)));
      return;
    }
    const src = studioItems(video);
    if (!src.items.some((it) => it.cues.length)) { say(tx('የሚገባ ካፕሽን የለም።', 'There are no captions to put in.'), 'st-warn'); return; }
    const wait = say('⏳ ' + tx('የCapCut ፕሮጀክት እየተሰራ ነው…', 'Making the CapCut project…'));
    let left = [];
    try {
      const sk = await (await fetch('/__app/capcut_new.json')).json();
      const chosen = window.__amhAppChosen && window.__amhAppChosen();
      const base = String((chosen && chosen.name) || path.basename(video)).replace(/\.[^.]+$/, '');
      const name = C.freeName(base + ' · Amharic', fs.readdirSync(root));
      const m = await studioDraft(video, src, sk, root, name), nd = m.nd, look = m.look, built = m.built, cv = nd.draft.canvas_config;
      const { E, st, plan, edit, items } = src;
      const draft = C.addTrack(nd.draft, built);
      const dir = path.join(root, name);
      if (fs.existsSync(dir)) throw new Error(dir);
      const drawing = tx('ካፕሽኖቹ ልክ እንደ ስቱዲዮው እየተሳሉ ነው… ', 'Drawing your captions exactly as in the Studio… ');
      const seen = seenCues(src);
      const layer = await drawLayer(seen, cv.width, cv.height, draft.duration / 1e6, edit ? st : null,
        (x) => { wait.textContent = '⏳ ' + drawing + Math.round(Math.max(0, Math.min(1, x)) * 100) + '%'; });
      if (!layer && noRoom) throw new Error('no space left');
      if (layer) left.push(layer.file);
      const exact = !!(layer && C.addLayer(draft, sk, layer, draft.duration));
      const files = nd.files(draft);
      // built beside CapCut's list, moved in when it is whole: CapCut never sees half
      // a project, not even when the disk is full
      const stage = path.join(path.dirname(root), 'amh-making ' + name);
      Object.keys(files).forEach((rel) => {
        const f = path.join(stage, rel);
        left.push(f);
        if (!fs.existsSync(path.dirname(f))) fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, files[rel], { encoding: 'utf8' });
      });
      // (the folder is made whole at once: CapCut looks at a new folder when it
      // appears, and does not look again at one that was still empty)
      if (exact) {
        const to = path.join(stage, 'amharic', 'Captions.mov');
        left.push(to);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        try { fs.renameSync(layer.file, to); } catch (e) { fs.copyFileSync(layer.file, to); try { fs.unlinkSync(layer.file); } catch (e2) {} }      // (another disk)
      }
      const s0 = edit ? plan.segs[0] : null;
      const bits = coverBits();
      const cover = (to) => writeCover(s0 ? s0.path : video, s0 ? s0.in + Math.min(0.5, (s0.out - s0.in) / 2) : 0.5, to, bits);
      const pic = await cover(stage), again = () => cover(dir);
      for (let i = 0; ; i++) {
        try { fs.renameSync(stage, dir); break; } catch (e) { if (i >= 20) throw e; }      // (an antivirus still reads it)
        await new Promise((r) => setTimeout(r, 250));
      }
      left = [];
      saveSent(dir, draft, exact ? sentLayer(dir, video, draft, C.layerRecord(draft, layer)) : null);
      wait.remove();
      await openIt(out, { dir, name, n: exact ? C.layerSegs(draft).length : built.placed, exact, look, bits, pic, again });
      if (edit) {
        const moving = plan.segs.filter((s) => s.kf.length > 1).length;
        const more = E.sendNote ? E.sendNote(plan, st, tx('am', 'en') === 'am') : null;
        const d = el('details', 'st-ccmore');
        d.appendChild(el('summary', '', tx('ኤዲቱም አብሮ ገብቷል — ዝርዝር', 'Your edit came too — details')));
        d.appendChild(el('div', 'st-sub', tx(st.fmt + '፣ ' + plan.segs.length + ' ክፍሎች', st.fmt + ', ' + plan.segs.length + ' clips')));
        if (moving) d.appendChild(el('div', 'st-sub', '🎯 ' + tx('ፊትን መከተልና ማጉላት እንደ CapCut keyframe ገብተዋል (' + moving + ' ክፍሎች)።', 'Face-follow and zooms came in as CapCut keyframes (' + moving + ' clips).')));
        if (more && more.came) d.appendChild(el('div', 'st-sub', '🖼 ' + more.came));
        if (more && more.left) d.appendChild(el('div', 'st-sub', 'ℹ ' + more.left));
        out.appendChild(d);
      }
      if (window.__amhCapCut) setTimeout(() => homeCard(), 300);
    } catch (e) {
      wait.remove();
      left.forEach((f) => { try { fs.unlinkSync(f); } catch (e2) {} });      // only the files made just now
      say(fullDisk(e) ? FULL() : tx('አልተሳካም፦ ', 'Failed: ') + (e && e.message ? e.message : e), 'st-warn');
    }
  }

  // CapCut opens, and our project in it; the card says how it goes
  async function openIt(out, o) {
    const { dir, name, n, exact, look, bits, pic } = o;
    const say = (t, cls) => { const d = el('div', cls || 'st-sub', t); out.appendChild(d); return d; };
    if (window.__amhMarkDone) window.__amhMarkDone('capcut');     // 1.95.119: (was never said here: no ✓ on the project)
    // 1.95.68: the captions first, in plain words; the edit's details folded
    // one click: CapCut opens by itself, and the project in it (Windows,
    // amh_ccopen.py). If that does not work, the picture and the name here
    // say which project to click
    const wasOpen = await capcutRunning();
    let opened = false;
    try { opened = APP.call('openEditor', ['capcut']) !== false; } catch (e) {}
    let auto = false;
    try { auto = opened && pic && APP.call('openCapcut', [dir, bits]) === true; } catch (e) {}
    const top = say('✓ ' + (opened ? tx('CapCut እየተከፈተ ነው — ' + n + ' ካፕሽኖች', 'CapCut is opening — ' + n + ' captions')
      : tx('በCapCut ዝግጁ ነው — ' + n + ' ካፕሽኖች', 'Ready in CapCut — ' + n + ' captions')), 'st-ok st-ccdone');
    const pick = el('div', 'st-ccpick');
    const cover = path.join(dir, 'draft_cover.jpg');
    if (fs.existsSync(cover)) { const im = el('img'); im.alt = ''; try { im.src = APP.call('media', [cover]); pick.appendChild(im); } catch (e) {} }
    const how = el('div');
    const byHand = tx('በCapCut ውስጥ ይህን ፕሮጀክት ይጫኑ', 'In CapCut, click this project');
    const moment = tx('ፕሮጀክትዎ በራሱ ይከፈታል — ትንሽ ይጠብቁ', 'Your project opens by itself — one moment');
    const todo = el('b', '', auto ? moment : byHand);
    how.appendChild(todo);
    how.appendChild(el('div', 'st-sub', name));
    pick.appendChild(how);
    out.appendChild(pick);
    const tip = exact
      ? say(tx('ቃል ማረም፣ መከፋፈል ወይም መልኩን መቀየር ይፈልጋሉ? እዚህ ስቱዲዮው ውስጥ ይቀይሩ፣ ከዚያ «በCapCut አዘምን» ይጫኑ። በCapCut ውስጥ ያደረጉት እንዳለ ይቆያል። ቪዲዮውን እዚያ ከቆረጡ ካፕሽኖቹን ከድምፁ ጋር እንደገና ያስተካክላል።',
        'Want to change a word, split a caption or change the look? Do it here in the Studio, then press «Update in CapCut». What you did in CapCut stays. If you cut the video there, Update puts the captions back on the voice.'))
      : say(tx('ካፕሽን ይጫኑ፦ ቃሉን፣ ፎንቱን፣ ቀለሙንና እንቅስቃሴውን በCapCut ውስጥ ይቀይራሉ።', 'Click a caption there to change its words, font, colour or animation.'));
    // CapCut's Color button does not take a colour light off (seen in 9.6): a ready style does
    if (!exact && (look.grad || look.hlGrad)) tip.textContent = tx('ካፕሽን ይጫኑ፦ ቃሉን፣ ፎንቱንና እንቅስቃሴውን ይቀይራሉ። ሌላ ቀለም ከፈለጉ መጀመሪያ «Preset style» አንዱን፣ ከዚያ «Color» ይጫኑ።',
      'Click a caption there to change its words, font or animation. For another colour: first one of Preset style, then Color.');
    if (!exact && typeof STYLE !== 'undefined' && STYLE !== 'plain') say(tx('በዚህ ጊዜ ስቱዲዮው ካፕሽኑን መሳል አልቻለም፤ እንደ CapCut ጽሑፍ ተልኳል፣ መልኩ ሊለይ ይችላል። እንደገና ይላኩት።',
      'This time the Studio could not draw the captions, so they went as CapCut text and may look different. Try sending again.'));
    if (wasOpen && uiFontNew) say(tx('CapCut ክፍት ነበር፦ አማርኛው በጽሑፍ ሳጥኑ ውስጥ እንዲታይ አንድ ጊዜ ዘግተው ይክፈቱት።', 'CapCut was already open: close it and open it once, so Amharic shows in its text box too.'), 'st-warn');
    else if (wasOpen && !auto) say(tx('CapCut ሌላ ፕሮጀክት ላይ ከሆነ መጀመሪያ ያንን ይዝጉ።', 'If CapCut shows another project, close that one first.'));
    const fol = el('div');
    out.appendChild(fol);
    const at = el('div');
    out.appendChild(at);
    if (!auto && exact) followRow(fol, out, o);
    if (!auto) openBtn(at, opened);
    if (auto) {
      tip.style.display = 'none';           // one thing at a time: the tip when it is open
      let swap = null, hold = 0, shown = '';
      const watch = () => {
        let s = 'no';
        try { s = APP.call('openCapcutState', []); } catch (e) {}
        const kind = s === 'busy' || s === 'dialog' || s === 'popup' ? s : '';
        if (swap && kind && kind !== shown) { swap.remove(); swap = null; }
        if (kind && !swap && Date.now() > hold) {
          shown = kind;
          // CapCut has another project open: it stays, until the person says so
          let was = '';
          try { was = APP.call('openCapcutOther', []) || ''; } catch (e) {}
          top.textContent = '✓ ' + tx('ዝግጁ ነው — ' + n + ' ካፕሽኖች', 'Ready — ' + n + ' captions');
          todo.textContent = kind === 'popup' ? tx('CapCut ትንሽ መስኮት እያሳየ ነው', 'CapCut is showing a small window')
            : tx('CapCut ውስጥ ሌላ ፕሮጀክት ተከፍቷል', 'CapCut has another project open');
          swap = el('div', 'st-ccswap');
          if (kind === 'busy') swap.appendChild(btn('st-btn primary', tx('ይህን ፕሮጀክት ክፈት', 'Open this project now'), '', () => {
            try { APP.call('openCapcutSwitch', [dir]); } catch (e) {}
            swap.remove(); swap = null; hold = Date.now() + 9000;
            todo.textContent = moment;
          }));
          swap.appendChild(el('div', 'st-sub', kind === 'popup'
            ? tx('በCapCut ውስጥ ይዝጉት (×)፤ ፕሮጀክትዎ ከዚያ በራሱ ይከፈታል።', 'Close it in CapCut (×). Your project then opens by itself.')
            : kind === 'dialog'
            ? tx('በCapCut የተከፈተውን መስኮት (ለምሳሌ Export) መጀመሪያ ይጨርሱ።', 'Finish the window that is open in CapCut first (an export, for example).')
            : tx('CapCut «' + was + '»ን ራሱ ያስቀምጣል።', 'CapCut saves «' + was + '» by itself.')));
          how.appendChild(swap);
        }
        if (s === 'wait' && swap) { swap.remove(); swap = null; todo.textContent = moment; }
        if (s === 'wait' || kind) { setTimeout(watch, 700); return; }
        if (swap) { swap.remove(); swap = null; }
        if (s === 'open') {
          top.textContent = '✓ ' + tx('በCapCut ተከፍቷል — ' + n + ' ካፕሽኖች', 'Open in CapCut — ' + n + ' captions');
          todo.textContent = tx('ፕሮጀክትዎ ተከፍቷል', 'Your project is open');
          tip.style.display = '';
          if (exact) followRow(fol, out, o);
          try { APP.call('openEditor', ['capcut']); } catch (e) {}      // in front
        } else { todo.textContent = byHand; tip.style.display = ''; openBtn(at, opened); }
      };
      setTimeout(watch, 700);
    }
  }
  // ── "Update in CapCut" (1.95.150) ───────────────────────────────────────
  // (customers: "how do I change a word, break it, remove it?") The Studio is
  // where captions are changed; the same CapCut project then gets them, and
  // everything done in CapCut stays (capcut_core.js updateLayer).
  const metaId = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'draft_meta_info.json'))).draft_id || ''; } catch (e) { return ''; } };
  const sentLayer = (dir, video, draft, rec) => ({ rec, video: C.normPath(video), dir, id: metaId(dir), at: Date.now() });
  // the CapCut project this video was sent to the last time, if it is still there
  function lastSent(video) {
    const want = C.normPath(video), root = draftsDir(), list = [];
    let names = [];
    try { names = fs.readdirSync(cacheDir()).filter((n) => /^sent-.*\.json$/.test(n)); } catch (e) { return null; }
    names.forEach((n) => {
      try { const l = JSON.parse(fs.readFileSync(path.join(cacheDir(), n)))['#layer']; if (l && l.video === want) list.push(l); } catch (e) {}
    });
    list.sort((a, b) => b.at - a.at);
    for (const l of list) {
      let dir = l.dir;
      if (!fs.existsSync(path.join(dir, 'draft_content.json')) && l.id) {      // another name in CapCut now
        try { dir = fs.readdirSync(root).filter((n) => n.charAt(0) !== '.').map((n) => path.join(root, n)).find((x) => metaId(x) === l.id) || ''; } catch (e) { dir = ''; }
      }
      if (dir && fs.existsSync(path.join(dir, 'draft_content.json'))) return { dir, name: path.basename(dir), l };
    }
    return null;
  }
  // CapCut has the project open: it saves it and goes to its first page
  // (Windows, amh_ccopen.py); on a Mac the person closes CapCut
  // "Captions follow my cuts": CapCut's own setting (Linkage settings > Overlay),
  // off when CapCut is new. It is for all its projects, so: said, and on a click only
  function followRow(box, out, o) {
    let now = '';
    try { now = APP.call('capcutFollow', []); } catch (e) {}
    if (now !== 'on' && now !== 'off') return;
    const on = now === 'on';
    box.textContent = '';
    box.className = 'st-ccswap';
    box.appendChild(btn('st-btn', on ? tx('አጥፋ', 'Turn off') : '✂️ ' + tx('ካፕሽኖች ከቆረጣዬ ጋር ይሂዱ', 'Captions follow my cuts'), '', () => setFollow(box, out, o, !on)));
    box.appendChild(el('div', 'st-sub', on
      ? '✓ ' + tx('በCapCut ሲቆርጡ ካፕሽኖቹ አብረው ይሄዳሉ።', 'When you cut in CapCut, the captions move along.')
      : tx('CapCut አንዴ ተዘግቶ ይከፈታል። ይህ የCapCut ቅንብር ነው፦ በሁሉም ፕሮጀክቶችዎ ከቪዲዮው በላይ ያሉ ቪዲዮና ፎቶዎችም ከቆረጣው ጋር ይሄዳሉ ወይም ይጠፋሉ።',
        'CapCut closes and opens once. This is a setting of CapCut: in all your projects, videos and photos on top of the main video also move or go away with a cut.')));
  }
  async function setFollow(box, out, o, on) {
    if (making) return;
    making = true;
    let ok = false;
    try {
      box.textContent = '';
      const line = box.appendChild(el('div', 'st-sub', '')), end = Date.now() + 5 * 60000;
      const say = {
        wait: tx('CapCut ስራዎን አስቀምጦ እየተዘጋ ነው፣ ከዚያ በራሱ ይከፈታል — ግማሽ ደቂቃ ያህል…', 'CapCut saves your work, closes and opens again — about half a minute…'),
        dialog: tx('በCapCut የተከፈተውን መስኮት (ለምሳሌ Export) ይጨርሱ — ከዚያ በራሱ ይቀጥላል።', 'Finish the window that is open in CapCut (an export, for example) — then it goes on by itself.'),
        other: tx('CapCut ውስጥ ሌላ ፕሮጀክት ተከፍቷል። እሱን ይዝጉ (×) — ከዚያ በራሱ ይቀጥላል።', 'CapCut has another project open. Close it (×) — then it goes on by itself.'),
        stay: tx('CapCut ገና አልተዘጋም። ሙሉ በሙሉ ይዝጉት — ከዚያ በራሱ ይቀጥላል።', 'CapCut has not ended yet. Close it completely — then it goes on by itself.')
      };
      for (;;) {
        const s = APP.call('capcutFollowSet', [o.dir, on]);
        if (s === 'done') { ok = true; break; }
        if (!say[s] || Date.now() > end || line.isConnected === false) break;
        line.textContent = '⏳ ' + say[s];
        await new Promise((r) => setTimeout(r, 700));
      }
      if (ok) o.pic = o.again ? await o.again() : false;      // CapCut put its own picture there
    } catch (e) {}
    making = false;
    if (ok) { out.textContent = ''; await openIt(out, o); return; }
    followRow(box, out, o);
    box.appendChild(el('div', 'st-warn', tx('በዚህ ጊዜ አልተቀየረም። እንደገና ይሞክሩ።', 'It was not changed this time. Please try again.')));
  }
  async function untilFree(dir, out, wait) {
    let s = '';
    try { s = APP.call('closeCapcut', [dir]); } catch (e) {}
    if (s !== 'closed' && s !== 'wait' && s !== 'dialog') return untilClosed(out);
    const said = wait.textContent, end = Date.now() + 10 * 60000;
    let asked = Date.now();
    while (s !== 'closed') {
      if (s === 'dialog') { wait.textContent = '⏳ ' + tx('በCapCut የተከፈተውን መስኮት (ለምሳሌ Export) ይጨርሱ — ከዚያ በራሱ ይቀጥላል።', 'Finish the window that is open in CapCut (an export, for example) — then it goes on by itself.'); asked = Date.now(); }
      else wait.textContent = '⏳ ' + (Date.now() - asked > 25000 ? tx('በCapCut ውስጥ ፕሮጀክቱን ይዝጉ (×) — ከዚያ በራሱ ይቀጥላል።', 'Close the project in CapCut (×) — then it goes on by itself.')
        : tx('CapCut ስራዎን እያስቀመጠ ነው…', 'CapCut is saving your work…'));
      if (Date.now() > end || wait.isConnected === false) return false;
      await new Promise((r) => setTimeout(r, 600));
      s = APP.call('closeCapcut', [dir]);
    }
    // its last files are written just after the project is closed
    const at = () => { try { return fs.statSync(path.join(dir, 'draft_content.json')).mtimeMs + fs.statSync(path.join(dir, 'draft_meta_info.json')).mtimeMs; } catch (e) { return 0; } };
    if (await capcutRunning()) for (let was = -1, now = at(); was !== now; now = at()) { was = now; await new Promise((r) => setTimeout(r, 900)); }
    wait.textContent = said;
    return true;
  }
  // CapCut keeps the same project text in two places (and a copy of each)
  function putDraft(dir, d) {
    const text = JSON.stringify(d), tl = path.join(dir, 'Timelines', String(d.id || '-'));
    const to = [];
    [dir, tl].forEach((x) => ['draft_content.json', 'template-2.tmp'].forEach((n) => { const f = path.join(x, n); if ((x === dir && n === 'draft_content.json') || fs.existsSync(f)) to.push(f); }));
    // all written first, then all put in place: a full disk leaves the project as it was
    try { to.forEach((f) => fs.writeFileSync(f + '.new', text, { encoding: 'utf8' })); }
    catch (e) { to.forEach((f) => { try { fs.unlinkSync(f + '.new'); } catch (e2) {} }); throw e; }
    to.forEach((f) => fs.renameSync(f + '.new', f));
  }
  // CapCut's first page keeps the picture and the facts it read when a project
  // appeared (seen in 9.6). Two seconds out of its folder, and it reads all of
  // it again; without that our own click cannot find the project's new picture.
  const AWAY = 'amh-moving ';
  // CapCut can keep a drawing open after the project is closed (seen after a cut,
  // 9.6): then the folder cannot be moved, and CapCut itself is closed and opened
  async function readAgain(dir, wait) {
    if (!(await capcutRunning()) || (await outAndIn(dir))) return;
    let s = '';
    for (const end = Date.now() + 90000; Date.now() < end; await new Promise((r) => setTimeout(r, 700))) {
      try { s = APP.call('leaveCapcut', [dir]); } catch (e) { return; }
      if (s !== 'wait') return;                 // gone; or an export, another project: they stay
      wait.textContent = '⏳ ' + tx('CapCut አንዴ ተዘግቶ በራሱ ይከፈታል — ግማሽ ደቂቃ ያህል…', 'CapCut closes once and opens again by itself — about half a minute…');
    }
  }
  async function outAndIn(dir) {
    const away = path.join(path.dirname(path.dirname(dir)), AWAY + path.basename(dir));
    if (fs.existsSync(away)) return false;
    // (just written: CapCut or an antivirus may still read one of its files)
    for (let i = 0; ; i++) {
      try { fs.renameSync(dir, away); break; } catch (e) { if (i >= 8) return false; }
      await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 2200));
    for (let i = 0; ; i++) {
      try { fs.renameSync(away, dir); return true; } catch (e) { if (i >= 40) throw e; }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  // the computer went off in those two seconds: back where it belongs
  function bringBack() {
    if (making) return;
    try {
      const root = draftsDir(), up = path.dirname(root);
      fs.readdirSync(up).filter((n) => n.indexOf(AWAY) === 0).forEach((n) => {
        const to = path.join(root, n.slice(AWAY.length));
        if (!fs.existsSync(to)) fs.renameSync(path.join(up, n), to);
      });
    } catch (e) {}
  }
  async function updateProject(p, video, out) {
    if (making) return;
    making = true;
    out.textContent = '';
    const say = (t, cls) => { const d = el('div', cls || 'st-sub', t); out.appendChild(d); return d; };
    const bad = (t) => { out.textContent = ''; say(t, 'st-warn'); out.appendChild(btn('st-btn', '✂️ ' + tx('አዲስ ፕሮጀክት ስራ', 'Make a new project'), '', () => newProject(video, out))); };
    const wait = say('⏳ ' + tx('ካፕሽኖቹ እየተዘጋጁ ነው…', 'Getting your captions ready…'));
    let layer = null, put = '';
    try {
      if (!(await untilFree(p.dir, out, wait))) { wait.remove(); return; }
      const first = readDraft(p.dir), sk = await (await fetch('/__app/capcut_new.json')).json(), root = draftsDir(), rec = p.l.rec;
      if (!first) { bad(tx('ፕሮጀክቱ ሊነበብ አልቻለም።', 'The project could not be read.')); return; }
      let src = studioItems(video), m = await studioDraft(video, src, sk, root, p.name);
      // words changed in CapCut's text line: into the Studio's captions
      const edits = C.userEdits(first, loadSent(p.l.dir)), cuesNow = (typeof reviewCues !== 'undefined' && reviewCues) || [];
      const broken = C.newBreaks(first, loadSent(p.l.dir));
      let fixed = [], split = 0;
      if (edits.length || broken.length) {
        let map = C.timeMap(C.mainOf(first), C.mainOf(m.nd.draft));
        if (!map.length) map = C.mainOf(m.nd.draft).map((x) => [x[3], x[3] + x[4], x[3], x[3] + x[4]]);      // (another file there now: the same moments)
        if (C.editsToCues(cuesNow.map((c) => Object.assign({}, c)), edits, map).length) {
          if (typeof pushReviewUndo === 'function') pushReviewUndo('capcut');
          fixed = C.editsToCues(reviewCues, edits, map);
          if (typeof renderReview === 'function') renderReview(true);
          learn(fixed);
        }
        // a line break typed there: the caption is broken in two, as with ✂ here
        if (typeof splitReview === 'function') C.breaksInCues(reviewCues, broken, map).forEach((b) => { if (splitReview(b[0], b[1]) >= 0) split++; });
        if (fixed.length || split) { src = studioItems(video); m = await studioDraft(video, src, sk, root, p.name); }
      }
      if (!src.items.some((it) => it.cues.length)) { bad(tx('የሚገባ ካፕሽን የለም።', 'There are no captions to put in.')); return; }
      const cv = m.nd.draft.canvas_config, drawing = tx('ካፕሽኖቹ ልክ እንደ ስቱዲዮው እየተሳሉ ነው… ', 'Drawing your captions exactly as in the Studio… ');
      layer = await drawLayer(seenCues(src), cv.width, cv.height, m.nd.draft.duration / 1e6, src.edit ? src.st : null,
        (x) => { wait.textContent = '⏳ ' + drawing + Math.round(Math.max(0, Math.min(1, x)) * 100) + '%'; });
      const plain = !layer && (typeof STYLE === 'undefined' || STYLE === 'plain');      // CapCut's own text shows it
      if (!layer && !plain) { bad(noRoom ? FULL() : tx('በዚህ ጊዜ ስቱዲዮው ካፕሽኑን መሳል አልቻለም። የCapCut ፕሮጀክትዎ እንደነበረ ነው።', 'This time the Studio could not draw the captions. Your CapCut project is as it was.')); return; }
      // opened again meanwhile? Its newest state is what we change
      if (!(await untilFree(p.dir, out, wait))) { wait.remove(); return; }
      const d = readDraft(p.dir), file = 'Captions-' + Date.now().toString(36) + '.mov';
      if (layer) layer.path = OWN_DIR + '/amharic/' + file;
      const up = d && (plain ? { draft: C.dropLayer(d), off: 0, rec: { main: C.mainOf(m.nd.draft), here: C.mainOf(d), t0: 0, clips: [], off: [] } } : C.updateLayer(d, sk, layer, rec, m.nd.draft));
      if (!up) { bad(tx('የዚህ ቪዲዮ ክፍል በCapCut ፕሮጀክቱ ውስጥ አልተገኘም።', 'No part of this video was found in the CapCut project.')); return; }
      const built = C.buildTrackAll(up.draft, src.items.map((it) => ({ video: it.video, cues: C.phraseCues(it.cues, typeof STYLE !== 'undefined' ? STYLE : 'plain', m.look) })), m.look);
      if (plain && !built.placed) { bad(tx('የዚህ ቪዲዮ ክፍል በCapCut ፕሮጀክቱ ውስጥ አልተገኘም።', 'No part of this video was found in the CapCut project.')); return; }
      const all = built.placed ? C.addTrack(up.draft, built) : up.draft, next = plain ? all : C.hideText(all);
      const at = path.join(p.dir, 'amharic'), old = d.materials.videos.filter((v) => C.isLayerPath(v.path)).map((v) => String(v.path).split('/').pop());
      if (layer) fs.mkdirSync(at, { recursive: true });
      if (layer) try { fs.renameSync(layer.file, path.join(at, file)); } catch (e) { fs.copyFileSync(layer.file, path.join(at, file)); }
      fs.copyFileSync(path.join(p.dir, 'draft_content.json'), path.join(p.dir, 'draft_content.json' + BACKUP));
      put = path.join(at, file);
      putDraft(p.dir, next);
      put = '';
      saveSent(p.dir, next, sentLayer(p.dir, video, next, up.rec));
      // the drawing before this one stays (the backup needs it) unless it is big; older ones go
      const big = (n) => { try { return fs.statSync(path.join(at, n)).size > 150e6; } catch (e) { return false; } };
      try { fs.readdirSync(at).filter((n) => /^Captions[^/]*\.mov$/.test(n) && n !== file && (old.indexOf(n) < 0 || big(n))).forEach((n) => { try { fs.unlinkSync(path.join(at, n)); } catch (e) {} }); } catch (e) {}
      const s0 = src.edit ? src.plan.segs[0] : null, bits = coverBits();
      const again = () => writeCover(s0 ? s0.path : video, s0 ? s0.in + Math.min(0.5, (s0.out - s0.in) / 2) : 0.5, p.dir, bits);
      const pic = await again();
      wait.textContent = '⏳ ' + tx('ወደ CapCut እየገባ ነው…', 'Putting them into CapCut…');
      await readAgain(p.dir, wait);
      wait.remove();
      if (fixed.length) say('✍ ' + tx('በCapCut የቀየሩት ቃል ተወስዷል፦ ', 'The words you changed in CapCut are in: ') + fixed.slice(0, 3).map((e) => '«' + String(e.text).replace(/\s+/g, ' ').trim() + '»').join(', '));
      if (split) say('✂ ' + tx('በCapCut አዲስ መስመር ያደረጉበት ቦታ ካፕሽኑ ለሁለት ተከፍሏል።', 'Where you made a new line in CapCut, the caption is now broken in two.'));
      if (up.off) say(tx('በCapCut ያጠፏቸው ' + up.off + ' ካፕሽኖች እንደጠፉ ቀርተዋል።', up.off + ' caption(s) you deleted in CapCut stay deleted.'));
      await openIt(out, { dir: p.dir, name: p.name, n: up.clips || built.placed, exact: true, look: m.look, bits, pic, again });
    } catch (e) {
      if (put) try { fs.unlinkSync(put); } catch (e2) {}      // the new drawing never got in
      bad(fullDisk(e) ? FULL() : tx('አልተሳካም፦ ', 'Failed: ') + (e && e.message ? e.message : e));
    } finally {
      making = false;
      if (layer) try { fs.unlinkSync(layer.file); } catch (e) {}
    }
  }

  // the card in ⬆ Export (studio.js openExport calls this)
  window.__amhCapCutCard = function (card) {
    const c = window.__amhAppChosen && window.__amhAppChosen();
    if (!c) return;
    // 1.95.68: captions first - one title, one button; the rest folded
    const style = typeof STYLE !== 'undefined' ? STYLE : 'plain';
    const sname = typeof styleLabel === 'function' ? styleLabel(style) : style;
    // 1.95.68 (owner: "the user starts from the Studio, so he does not need
    // the open / close CapCut stuff"): Send = a NEW CapCut project with the
    // video and the captions - never an existing project, never "close CapCut"
    // 1.95.150: sent before? Then the same project, with what was done in it
    bringBack();
    const was = lastSent(c.path);
    const k = card('✂️', 'CapCut', was
      ? tx('እዚህ የቀየሩት ወደ CapCut ፕሮጀክትዎ ይገባል («' + sname + '»)። በCapCut ውስጥ ያደረጉት እንዳለ ይቆያል።',
        'What you changed here goes into your CapCut project («' + sname + '»). What you did in CapCut stays.')
      : tx('እንደ አዲስ CapCut ፕሮጀክት — ካፕሽኑ ልክ እዚህ እንደሚያዩት («' + sname + '»)',
        'A new CapCut project — the captions just as you see them here («' + sname + '»)'));
    const hide = () => { go.style.display = 'none'; if (other) other.style.display = 'none'; };
    const go = btn('st-btn primary st-ccgo', '✂️ ' + (was ? tx('በCapCut አዘምን', 'Update in CapCut') : tx('በCapCut ክፈት', 'Open in CapCut')), '', () => k.run());
    k.h.appendChild(go);
    const other = was ? btn('st-link', tx('አዲስ ፕሮጀክት ስራ', 'Make a new project'), '', () => { hide(); newProject(c.path, k.out); }) : null;
    if (other) k.h.appendChild(other);
    k.run = () => { hide(); if (was) updateProject(was, c.path, k.out); else newProject(c.path, k.out); };
    return k;
  };
  window.__amhCapCut = { newProject, updateProject, lastSent, untilClosed, draftsDir, projectsFor, allProjects, fileCues, send, undo, spread, capcutRunning, captionProject, homeCard, cachedCues };
})();
