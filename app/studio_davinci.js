/*
 * studio_davinci.js — Amharic Captions Studio, ⬆ Export → DaVinci (1.43.0).
 *
 * The captions, styled, as editable Text+ titles in DaVinci Resolve (the free
 * one too). The Studio writes the captions + the style to its own folder and
 * installs one script in DaVinci's Workspace → Scripts menu; in DaVinci the
 * editor opens the timeline and picks Workspace → Scripts → Amharic Captions.
 * The script (app/amh_davinci.lua) puts them on ONE new track on top, with
 * every other track locked, and checks nothing of the editor's moved.
 * "Decompose in Place" then makes every caption its own Text+.
 * Nothing of DaVinci's own is changed: one file in its Scripts folder.
 * 1.95.48: with a Studio edit, the edit itself goes too (davinci/edit.fcpxml:
 * frame, cuts, speeds, face-follow, zooms) - the script imports it as its own
 * timeline and puts the captions at the edit's seconds.
 */
(function () {
  'use strict';
  const V = window.AmhDaVinci;
  const APP = window.__amhApp;
  if (!V || !APP) return;
  const tx = (am, en) => ((typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am') ? am : en);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (cls, text, title, fn) => { const b = el('button', cls, text); b.type = 'button'; if (title) b.title = title; b.addEventListener('click', fn); return b; };
  const env = () => (window.process && window.process.env) || {};

  const resolveHome = () => V.resolveHome(process.platform, env(), os.homedir(), path.join);
  const scriptsDir = () => V.scriptsDir(process.platform, env(), os.homedir(), path.join);
  const dataFile = () => path.join(window.__amhStudio.projDir(), 'davinci', 'captions.lua');

  // every video of the edit with its captions, in that FILE's seconds (the
  // script finds each piece of each video on the DaVinci timeline itself)
  function items(videoPath) {
    const ed = window.__amhEditor, E = window.AmhEdit;
    const cues = (typeof reviewCues !== 'undefined' && reviewCues) || [];
    const st = ed && E && ed.state ? ed.state() : null;
    if (st && st.built) {
      const S = E.syncBack(st.clips, st.SRC, cues);
      const out = Object.keys(st.media || {}).filter((id) => S[id] && S[id].length)
        .map((id) => ({ path: st.media[id].path, cues: S[id] }));
      if (out.length) return out;
    }
    return [{ path: videoPath, cues }];
  }

  let busy = false;
  async function send(videoPath, out) {
    if (busy) return;
    busy = true;
    try { await sendNow(videoPath, out); } finally { busy = false; }
  }
  async function sendNow(videoPath, out) {
    out.textContent = '';
    const say = (t, cls) => { const d = el('div', cls || 'st-sub', t); out.appendChild(d); return d; };
    const home = resolveHome();
    if (!home || !fs.existsSync(home)) {
      say(tx('DaVinci Resolve በዚህ ኮምፒውተር ላይ አልተገኘም። ከጫኑት በኋላ አንድ ጊዜ ይክፈቱትና እንደገና ይሞክሩ።',
        'DaVinci Resolve was not found on this PC. After installing it, open it once, then try again.'), 'st-warn');
      return;
    }
    const style = typeof STYLE !== 'undefined' ? STYLE : 'plain';
    const o = typeof styleOpts === 'function' ? styleOpts(style) : {};
    const look = V.lookFor(style, o, window.__amhSubs && window.__amhSubs.state().capY);
    // 🎞️ 1.95.48: the EDIT goes to DaVinci too (it came in as the raw, uncut
    // video in its own shape - the 9:16 frame, the cuts and the zooms lost)
    const ed = window.__amhEditor, E = window.AmhEdit;
    const st = ed && ed.state ? ed.state() : null;
    const plan = st && st.built && E && E.capcutPlan ? E.capcutPlan(st.clips, st.media, st.fmt, st.zm, E.trackedState(st)) : null;
    const its = items(videoPath);
    let edit = null, xml = '', drt = null;
    if (plan && plan.segs.length) {
      const chosen = window.__amhAppChosen && window.__amhAppChosen();
      const base = String((chosen && chosen.name) || path.basename(videoPath)).replace(/\.[^.]+$/, '');
      const name = base + ' · Studio ' + V.editMark(V.editXml(plan, base, 30).xml);
      const x = V.editXml(plan, name, 30);
      xml = x.xml;
      // the captions as the Studio holds them = the edit's own seconds
      const cues = ((typeof reviewCues !== 'undefined' && reviewCues) || []).filter((c) => c.end > c.start && c.start < x.len / 30);
      edit = { file: path.join(path.dirname(dataFile()), 'edit.fcpxml'), name, fps: 30, len: x.len, sig: x.sig, cues };
      // ⚡ 1.95.70: the captions as one ready DaVinci timeline (a second, not minutes);
      // without it the script makes them one by one
      try {
        const D = window.AmhDaVinciDrt;
        drt = D ? D.captionsDrt({ name: 'Amharic Captions - ' + name, fps: 30, W: plan.W, H: plan.H, len: x.len, look,
          cues: cues.map((c) => ({ start: c.start, end: c.end, text: V.plain(c.text) })) }) : null;
      } catch (e) { drt = null; }
      if (drt) Object.assign(edit, { drt: path.join(path.dirname(dataFile()), 'Amharic Captions.drt'), drtN: drt.n, w: plan.W, h: plan.H });
    }
    const data = V.dataLua(its, look, typeof AMH_LANG !== 'undefined' ? AMH_LANG : 'am', edit);
    if (!data.cues) { say(tx('የሚላክ ካፕሽን የለም።', 'There are no captions to send.'), 'st-warn'); return; }
    const wait = say('⏳ ' + tx('እየተዘጋጀ ነው…', 'Getting it ready…'));
    // the fonts on this PC first, so DaVinci can draw them
    let fresh = 0;
    try { const r = typeof installFonts === 'function' ? await installFonts() : null; fresh = ((r && r.installed) || []).length; } catch (e) {}
    try {
      const src = await (await fetch('/__app/amh_davinci.lua')).text();
      const df = dataFile();
      if (!fs.existsSync(path.dirname(df))) fs.mkdirSync(path.dirname(df), { recursive: true });
      fs.writeFileSync(df, data.text, { encoding: 'utf8' });
      if (edit) fs.writeFileSync(edit.file, xml, { encoding: 'utf8' });
      if (drt) fs.writeFileSync(edit.drt, drt.data, { encoding: 'latin1' });
      const dir = scriptsDir();
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, V.SCRIPT_NAME), V.withData(src, df), { encoding: 'utf8' });
    } catch (e) {
      wait.remove();
      say(tx('አልተሳካም፦ ', 'Failed: ') + (e && e.message ? e.message : e), 'st-warn');
      return;
    }
    wait.remove();
    if (edit) {
      say('✓ ' + tx('«' + edit.name + '» ለDaVinci ዝግጁ ነው — ' + st.fmt + '፣ ' + plan.segs.length + ' ክፍሎች፣ ' + data.cues + ' ካፕሽኖች።',
        '«' + edit.name + '» is ready for DaVinci — ' + st.fmt + ', ' + plan.segs.length + ' clips, ' + data.cues + ' captions.'), 'st-ok');
      const more = E.sendNote ? E.sendNote(plan, st, tx('am', 'en') === 'am', V.dvBox) : null;
      if (more && more.came) say('🖼 ' + more.came);
      if (more && more.left) say('ℹ ' + more.left);
    } else say('✓ ' + data.cues + ' ' + tx('ካፕሽኖች ለDaVinci ተዘጋጅተዋል።', 'captions are ready for DaVinci.'), 'st-ok');
    if (window.__amhMarkDone) window.__amhMarkDone('davinci');
    if (fresh) say(tx('DaVinci አሁን ክፍት ከሆነ አንድ ጊዜ ዘግተው ይክፈቱት — አዲሶቹን የአማርኛ ፎንቶች እንዲያይ።',
      'If DaVinci is open now, close and open it once — so it sees the new Amharic fonts.'));
    let here = {};
    try { here = (window.__amhAppExport && window.__amhAppExport.editors && window.__amhAppExport.editors()) || {}; } catch (e) {}
    // 1.80.2: the owner opened DaVinci, saw an empty project and stopped — the
    // script step was a line in a list. Now it is the big last thing said.
    const next = el('div', 'st-ok st-dv-next', '👉 ' + (edit
      ? tx('በDaVinci ውስጥ፦ Project ይክፈቱ (ወይም New Project)፣ ከዚያ ከላይ ሜኑ Workspace → Scripts → Amharic Captions ይጫኑ — ኤዲቱ እንደ አዲስ Timeline፣ ካፕሽኖቹም ከላዩ በራሳቸው ይገባሉ።',
        'In DaVinci: open a project (or New Project), then in the top menu click Workspace → Scripts → Amharic Captions — the edit comes in as a new timeline, with the captions on top.')
      : tx('በDaVinci ውስጥ፦ Project ይክፈቱ፣ ከዚያ ከላይ ሜኑ Workspace → Scripts → Amharic Captions ይጫኑ — ቪዲዮውና ካፕሽኖቹ በራሳቸው ይገባሉ።',
        'In DaVinci: open a project, then in the top menu click Workspace → Scripts → Amharic Captions — the video and the captions come in by themselves.')));
    if (here.davinci) {
      out.appendChild(btn('st-btn primary', '🎞️ ' + tx('DaVinciን ክፈት', 'Open DaVinci'), '', () => {
        try { APP.call('openEditor', ['davinci']); } catch (e) {}
        next.classList.add('st-dv-flash');
      }));
    }
    out.appendChild(next);
  }

  // the card in ⬆ Export (studio.js openExport calls this)
  window.__amhDaVinciCard = function (card) {
    const c = window.__amhAppChosen && window.__amhAppChosen();
    if (!c) return;
    const k = card('🎞️', 'DaVinci Resolve — ' + tx('ኤዲቱና ካፕሽኖቹ', 'the edit + captions'),
      tx('ኤዲትዎ እንደ DaVinci Timeline፣ ካፕሽኖቹም እንደ Text+ — እያንዳንዱ ይታረማል። ነፃው DaVinciም ይሰራል።',
        'Your edit as a DaVinci timeline, the captions as Text+ — each one editable. The free DaVinci works too.'));
    k.h.appendChild(btn('st-btn primary', tx('ወደ DaVinci ላክ', 'Send to DaVinci'), '', () => send(c.path, k.out)));
    k.run = () => send(c.path, k.out);
    return k;
  };
  window.__amhDaVinci = { send, items, dataFile, scriptsDir };
})();
