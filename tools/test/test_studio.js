#!/usr/bin/env node
/*
 * test_studio.js — Amharic Captions Studio (1.17.0): the timeline maths,
 * what the mouse is on, and the project files (app/studio_core.js).
 *
 * Run:  node tools/test/test_studio.js
 */
'use strict';
const assert = require('assert');
const S = require('../../app/studio_core.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  PASS  ' + name); }

test('the whole video fits; zoom keeps the second under the mouse; never past the ends', () => {
  const v = S.fitView(120, 600);
  assert.deepStrictEqual(v, { start: 0, pps: 5 });
  const z = S.zoomAt(v, 4, 300, 120, 600);           // 60 s is under x=300
  assert.strictEqual(z.pps, 20);
  assert.ok(Math.abs(S.xToTime(300, z) - 60) < 1e-9, 'still 60 s under the mouse');
  assert.deepStrictEqual(S.zoomAt(v, 0.1, 300, 120, 600), v, 'not smaller than the whole video');
  assert.strictEqual(S.zoomAt(v, 1e6, 0, 120, 600).pps, S.MAX_PPS);
  assert.strictEqual(S.clampView({ start: 500, pps: 20 }, 120, 600).start, 90, 'the end stays on screen');
  assert.strictEqual(S.clampView({ start: -5, pps: 20 }, 120, 600).start, 0);
});

test('while playing the view pages forward with the playhead', () => {
  const v = { start: 0, pps: 20 };                    // 30 s visible
  assert.strictEqual(S.follow(v, 10, 120, 600), v, 'inside: no jump');
  const f = S.follow(v, 45, 120, 600);
  assert.ok(f.start > 40 && f.start < 45, JSON.stringify(f));
});

test('the mouse on a caption: its edges resize, its body selects; nearest edge wins', () => {
  const cues = [{ start: 1, end: 2 }, { start: 2.1, end: 3 }];
  const v = { start: 0, pps: 100 };                   // 1 s = 100 px
  assert.deepStrictEqual(S.hitCaption(cues, v, 101), { i: 0, edge: 'start' });
  assert.deepStrictEqual(S.hitCaption(cues, v, 150), { i: 0, edge: 'body' });
  assert.deepStrictEqual(S.hitCaption(cues, v, 199), { i: 0, edge: 'end' });
  assert.deepStrictEqual(S.hitCaption(cues, v, 208), { i: 1, edge: 'start' }, 'between two blocks: the nearer edge');
  assert.strictEqual(S.hitCaption(cues, v, 500), null);
});

test('ruler marks every ~80 px with readable clock times', () => {
  const t = S.ticks({ start: 0, pps: 10 }, 400);      // 40 s visible -> every 10 s
  assert.deepStrictEqual(t.map((k) => k.label), ['0:00', '0:10', '0:20', '0:30', '0:40']);
  assert.strictEqual(S.fmtClock(3725), '1:02:05');
  assert.strictEqual(S.fmtClock(9.34, true), '0:09.3');
});

test('projects: one file per video, only what is needed, broken files ignored, newest first', () => {
  assert.strictEqual(S.projectId('C:\\V\\Talk.mp4'), S.projectId('c:/v/talk.mp4'), 'the same video = the same project');
  assert.notStrictEqual(S.projectId('C:/v/a.mp4'), S.projectId('C:/v/b.mp4'));
  assert.ok(/^My Talk __[0-9a-z]+\.amhproj$/.test(S.projectFileName('C:/v/My:Talk?.mp4'.replace(':T', ' T').replace('?', ''))));
  const p = S.makeProject({ video: 'C:/v/a.mp4', name: 'a.mp4', duration: 30, style: 'glide', at: 5,
    cues: [{ start: 1, end: 2, text: 'ሰላም *ቃል*', wt: [[1, 1.4], [1.5, 2]], _id: 7, junk: 1 }] });
  assert.deepStrictEqual(p.cues, [{ start: 1, end: 2, text: 'ሰላም *ቃል*', wt: [[1, 1.4], [1.5, 2]] }]);
  const back = S.parseProject(JSON.stringify(p));
  assert.strictEqual(back.style, 'glide');
  assert.strictEqual(back.cues[0].text, 'ሰላም *ቃል*');
  // 1.33: the grouping is kept with the project (older projects: null)
  assert.strictEqual(back.group, null);
  const g = S.makeProject({ video: 'C:/v/a.mp4', style: 'bounce', styleOpts: { size: 1.3, y: 0.5 }, group: { n: 3, fmt: 'v' }, cues: [] });
  assert.deepStrictEqual([g.group, g.styleOpts], [{ n: 3, fmt: 'v' }, { size: 1.3, y: 0.5 }]);
  assert.strictEqual(S.makeProject({ video: 'x', group: { n: 0, fmt: 'v' }, cues: [] }).group, null, 'nonsense is not kept');
  assert.strictEqual(S.parseProject('{bad'), null);
  assert.strictEqual(S.parseProject(JSON.stringify({ kind: 'other', cues: [], video: 'x' })), null);
  const list = S.recentProjects([{ at: 1 }, null, { at: 3 }, { at: 2 }], 2);
  assert.deepStrictEqual(list.map((x) => x.at), [3, 2]);
});

test('Script view: paragraphs at pauses and sentence ends; long stretches break at a small pause', () => {
  const w = (t, s, e) => ({ w: t, s, e });
  const paras = S.scriptParagraphs([w('ሰላም', 0, 0.4), w('ናችሁ።', 0.5, 1), w('ዛሬ', 1.6, 2), w('ቡና', 2.1, 2.5), w('ነው', 4, 4.4)]);
  assert.deepStrictEqual(paras.map((p) => p.map((x) => x.w)), [['ሰላም', 'ናችሁ።'], ['ዛሬ', 'ቡና'], ['ነው']]);
  const many = [];
  for (let i = 0; i < 70; i++) many.push(w('ቃል', i * 0.5, i * 0.5 + 0.2));       // a 0.3 s gap after every word
  assert.ok(S.scriptParagraphs(many).every((p) => p.length <= 60) && S.scriptParagraphs(many).length >= 2, 'no wall of text');
});

test('Script view: the word being spoken; the selected words per caption', () => {
  const words = [{ s: 0, e: 0.4 }, { s: 0.5, e: 1 }, { s: 3, e: 3.5 }];
  assert.strictEqual(S.wordAt(words, 0.2), 0);
  assert.strictEqual(S.wordAt(words, 1.1), 1, 'just after a word: still that word');
  assert.strictEqual(S.wordAt(words, 2), -1, 'in a pause: none');
  assert.strictEqual(S.wordAt(words, -1), -1);
  assert.deepStrictEqual(S.wordRanges('ሰላም  *ቡና*\nነው'), [[0, 3], [5, 9], [10, 12]]);
  const cues = [{ text: 'ሰላም ናችሁ ዛሬ' }, { text: 'ስለ ቡና' }];
  assert.deepStrictEqual(S.selectionByCaption(cues, [{ cue: 1, k: 0 }, { cue: 0, k: 2 }, { cue: 0, k: 1 }]),
    [{ cue: 0, from: 4, to: 10, words: [1, 2] }, { cue: 1, from: 0, to: 2, words: [0] }]);
});

test('Clean up on export: what stays (overlaps merged, slivers dropped, ends kept)', () => {
  assert.deepStrictEqual(S.keepRanges([{ start: 2, end: 3 }, { start: 2.5, end: 4 }, { start: 9.98, end: 10 }], 10), [[0, 2], [4, 9.98]]);
  assert.deepStrictEqual(S.keepRanges([{ start: 0, end: 1 }], 5), [[1, 5]], 'a cut at the very start');
  assert.deepStrictEqual(S.keepRanges([{ start: 1, end: 1.03 }, { start: 1.05, end: 2 }], 3), [[0, 1], [2, 3]], 'a 20 ms sliver between two cuts goes');
  assert.deepStrictEqual(S.keepRanges([], 4), [[0, 4]]);
  assert.strictEqual(S.keptLength([[0, 2], [4, 9.98]]), 7.98);
});

test('Clean up on export: one ffmpeg graph, frame-exact joins, a soft sound edge at every join', () => {
  const g = S.cutFilter([[0, 2], [4, 9.98]], true);
  assert.ok(/\[0:v\]trim=start=0:end=2,setpts=PTS-STARTPTS\[v0\]/.test(g));
  assert.ok(/\[0:a\]atrim=start=4:end=9.98,asetpts=PTS-STARTPTS,afade=t=in:d=0.010,afade=t=out:st=5.970:d=0.010\[a1\]/.test(g));
  assert.ok(/\[v0\]\[a0\]\[v1\]\[a1\]concat=n=2:v=1:a=1\[v\]\[a\]$/.test(g));
  const a = S.cutFilter([[0, 1]], false);
  assert.ok(!/\[0:v\]/.test(a) && /concat=n=1:v=0:a=1\[a\]$/.test(a), 'sound only: no picture');
  assert.ok(/afade=t=in:d=0.010/.test(S.cutFilter([[0, 0.02]], false)) === false, 'a fade never longer than a quarter of a tiny piece');
});

// 1.48: ✔ Check words — what a doubtful word probably is
test('check words: suggestions from memory, then look-alike words of this video', () => {
  assert.strictEqual(S.editDistance('ሰላም', 'ሰላሞ'), 1, 'a wrong vowel = one letter');
  assert.strictEqual(S.editDistance('ቡና', 'ቡና'), 0);
  assert.strictEqual(S.editDistance('', 'ab'), 2);
  const cues = [
    { text: 'ሰላም ለሁላችሁ *ሰላም* ሰላሞ', doubt: ['ሰላሞ'] },
    { text: 'ሰላም ቡና ~ሰላማ~', doubt: [] },
    { text: 'ሳላም ዛሬ', doubt: ['ሳላም'] },
  ];
  assert.deepStrictEqual(S.checkSuggest('ሰላሞ', cues, {}, 3), ['ሰላም'], 'look-alike, used most; doubtful and cut words are not suggested');
  assert.deepStrictEqual(S.checkSuggest('*ሰላሞ*,', cues, { 'ሰላሞ': 'ሰላምታ' }, 3), ['ሰላምታ', 'ሰላም'], 'memory first; marks and punctuation ignored');
  assert.deepStrictEqual(S.checkSuggest('ዘላለማዊነት', cues, {}, 3), [], 'nothing alike: no guess');
  assert.deepStrictEqual(S.checkSuggest('', cues, {}, 3), []);
  assert.strictEqual(S.checkSuggest('ሰላሞ', cues, { 'ሰላሞ': 'a', }, 1).length, 1, 'at most max');
});

test('1.71 earlier versions: names by time, the newest 10 kept, a broken project falls back', () => {
  const t = new Date(2026, 9, 25, 14, 5, 9).getTime();
  assert.strictEqual(S.versionName(t), '20261025-140509.amhproj');
  assert.strictEqual(S.versionTime('20261025-140509.amhproj'), t);
  assert.strictEqual(S.versionTime('demo __x.amhproj'), null, 'only version files');
  const names = [];
  for (let i = 0; i < 13; i++) names.push(S.versionName(t + i * 60000));
  names.push('notes.txt');
  assert.strictEqual(S.versionsSorted(names)[0], S.versionName(t + 12 * 60000), 'newest first');
  assert.deepStrictEqual(S.versionsToDrop(names), [S.versionName(t + 2 * 60000), S.versionName(t + 60000), S.versionName(t)], 'the 3 oldest go');
  assert.strictEqual(S.VERSIONS_KEEP, 10);
  const good = JSON.stringify(S.makeProject({ video: 'C:/v/a.mp4', cues: [{ start: 0, end: 1, text: 'ሰላም' }] }));
  const cut = good.slice(0, good.length / 2);           // a save cut off by a power failure
  assert.deepStrictEqual(S.firstProject([cut, null, good]).i, 2, 'the first readable one');
  assert.strictEqual(S.firstProject([cut, '']), null);
});

test('1.76 project library: every project, found by name or by a word said in it, newest first in groups', () => {
  const now = new Date(2026, 9, 25, 15, 0, 0).getTime();
  const P = (name, at, text, video) => ({ name, at, video: video || 'C:/v/' + name, cues: [{ start: 1, end: 2, text: text || 'ሰላም' }] });
  const ps = [];
  for (let i = 0; i < 20; i++) ps.push(P('clip' + i + '.mp4', now - i * 3 * 86400000));
  ps.push(P('sermon.mp4', now - 2 * 3600000, 'ስለ ኢትዮጵያ ታሪክ'));
  assert.strictEqual(S.libraryList(ps, '', 'new').length, 21, 'all of them, not 8');
  assert.strictEqual(S.libraryList(ps, '', 'new')[0].name, 'clip0.mp4');
  assert.strictEqual(S.libraryList(ps, '', 'old')[0].name, 'clip19.mp4');
  let r = S.libraryList(ps, 'sermon', 'new');
  assert.deepStrictEqual(r.map((p) => [p.name, p._hit.by]), [['sermon.mp4', 'name']]);
  r = S.libraryList(ps, 'ኢትዮጵያ ታሪክ', 'new');
  assert.deepStrictEqual(r.map((p) => [p.name, p._hit.by, p._hit.text]), [['sermon.mp4', 'words', 'ስለ ኢትዮጵያ ታሪክ']], 'a word said in it, spaces or not');
  const g = S.libraryGroups(S.libraryList(ps, '', 'new'), now);
  assert.deepStrictEqual(g.map((x) => [x.key, x.items.length]), [['today', 2], ['week', 2], ['month', 8], ['older', 9]]);
  assert.strictEqual(S.makeProject({ video: 'a', done: { kind: 'capcut', at: 5 } }).done.kind, 'capcut', 'what was made is kept');
  assert.strictEqual(S.makeProject({ video: 'a' }).done, null);
});

test('1.94.57 S2: a failed save / copy says why, in plain words (Node fs error codes)', () => {
  const err = (code, message) => Object.assign(new Error(message || code), { code });
  assert.strictEqual(S.fsReason(err('ENOSPC')).en, 'the disk is full');
  assert.match(S.fsReason(err('EPERM', 'EPERM: operation not permitted, rename')).en, /Windows blocked the file \(OneDrive/);
  assert.match(S.fsReason(err('EBUSY')).en, /Windows blocked/);
  assert.match(S.fsReason(err('EACCES')).am, /OneDrive/);
  assert.strictEqual(S.fsReason(err('ENOENT')).en, 'the file or folder is not there');
  assert.strictEqual(S.fsReason(err('EROFS')).en, 'the disk is read-only');
  assert.strictEqual(S.fsReason(new Error('something odd')).en, 'something odd', 'anything else: the message itself');
  assert.strictEqual(S.fsReason(null).en, 'unknown error');
  ['ENOSPC', 'EPERM', 'ENOENT', 'EROFS'].forEach((c) => assert.ok(/[ሀ-፿]/.test(S.fsReason(err(c)).am), c + ' has Amharic'));
});

test('1.95.4: a project is never saved half-opened (the timeline was lost)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'studio.js'), 'utf8');
  const save = src.slice(src.indexOf('function saveProject('), src.indexOf('const sig = JSON.stringify([p.cues', src.indexOf('function saveProject(')));
  assert.ok(/if \(projOpening\) return false;/.test(save), 'no save while a project opens');
  assert.ok(/!p\.edit && openedWithEdit && openedWithEdit === p\.video\) return false/.test(save), 'an edit on disk is not replaced by no edit');
  const open = src.slice(src.indexOf('async function openProject('), src.indexOf('async function openProjectNow('));
  assert.ok(/projOpening = true;[\s\S]*finally \{ projOpening = false; \}/.test(open), 'the flag always comes down');
});

test('1.95.6: a project opened before the editor loaded waits for it (no timeline lost)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'studio.js'), 'utf8');
  const now = src.slice(src.indexOf('async function openProjectNow('), src.indexOf('async function openProjectNow(') + 200);
  assert.ok(/^\s*async function openProjectNow\(p\) \{\s*await editorReady\(\);/.test(now), 'the editor first');
  assert.ok(/attachEditor: \(e\) => \{[^}]*editorWaiters\.splice\(0\)\.forEach/.test(src), 'attaching the editor wakes the waiting open');
});

test('1.95.73: nothing is silent: doubtful words, the model wait, no sound, a broken or wrong file', () => {
  const read = (n) => require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', n), 'utf8').replace(/\r\n/g, '\n');
  const ed = read('studio_edit.js');
  const make = ed.slice(ed.indexOf('async function makeCaptions('), ed.indexOf('const LIVE = {}'));
  assert.ok(/o\.doubt = c\.doubt/.test(make), 'the words the engine was unsure of reach the editor');
  const wait = ed.slice(ed.indexOf('async function modelWait('), ed.indexOf('async function captionsFor('));
  assert.ok(/state: 'model' \}\);\s*showCard\(\);/.test(wait), 'the download card comes to the front');
  assert.ok(/nosound: true[^\n]*showCard\(\)/.test(ed), 'no sound: said in front');
  assert.ok(/\(\) => captionsFor\(id\)/.test(ed), 'the Media button waits for the model too');
  const open = read('studio.js'), on = open.slice(open.indexOf('async function openNew('), open.indexOf('function autoCaptions('));
  assert.ok(on.indexOf('ed.readable(c.path)') > 0 && on.indexOf('ed.readable(c.path)') < on.indexOf('openReview('), 'a broken file never opens an empty editor');
  const ch = read('app_mode.js'); const c = ch.slice(ch.indexOf('function choose('), ch.indexOf('function pick('));
  assert.ok(/toast\(m, 'error'\)/.test(c), 'a wrong file is said on the screen');
});

test('1.95.74: readable and calm: one font, a green sample button, one card at a time, Simple stays', () => {
  const read = (...n) => require('fs').readFileSync(require('path').join(__dirname, '..', '..', ...n), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/button, input, select, textarea, optgroup \{ font-family: inherit; \}/.test(read('panel', 'index.html')), 'buttons use the page font');
  const css = read('app', 'app.css');
  assert.ok(css.indexOf('.panel-body .st-btn.primary { background: var(--accent)') > css.indexOf('.panel-body .st-btn {'), 'a main button on the home stays green');
  const ed = read('app', 'studio_edit.js');
  assert.ok(!/px "Segoe UI"/.test(ed), 'the timeline draws Amharic in the shipped face');
  const mode = ed.slice(ed.indexOf('function studioMode('), ed.indexOf('function setStudioMode('));
  assert.ok(/if \(n > 1\) return 'pro';[\s\S]*saveSettings\(\{ studioMode: 'simple' \}\)/.test(mode), 'a new customer stays in Simple');
  assert.ok(/\|\| \(readyEl && !force\)\) return;/.test(ed), 'the guide waits for the ready card');
});

test('1.95.117: choosing a caption look is one undo step; undo never takes the edit before it instead', () => {
  const vm = require('vm');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'studio_edit.js'), 'utf8').replace(/\r\n/g, '\n');
  const code = src.slice(src.indexOf('  // ── undo / redo for the edit too'), src.indexOf('  // ── the player: plays the edit'));
  const sb = { window: null, console, Date: { now: () => sb.clock }, clock: 0 };
  sb.window = sb;
  vm.runInNewContext(`
    let clips = [], ovl = [], txt = [], mus = [], snd = {}, zm = [], trk = {}, mk = [], io = null, fmt = '16:9', media = {}, SRC = {}, built = true, srcFresh = false, picks = [];
    let bUndo = null, bRedo = null, reviewCues = [], STYLE = 'kvoice', SET = { styleOpts: {} }, drawn = 0;
    const REVIEW_CLIENT_WORDS = {}, ACTIVE_CLIENT = '', REVIEW_AUTOFIX = { rules: {} }, REVIEW_MEM_FIXES = {}, REVIEW_UNDO = [];
    const E = { syncBack: (c, S) => S }, after = () => {}, renderMedia = () => {}, loadPeaks = () => {}, renderStyleStrip = () => { drawn++; }, schedulePreview = () => {};
    const loadSettings = () => JSON.parse(JSON.stringify(SET)), saveSettings = (o) => { Object.assign(SET, JSON.parse(JSON.stringify(o))); };
    const styleOpts = (s) => Object.assign({ size: 1 }, SET.styleOpts[s]);
    window.pushReviewUndo = (what) => { REVIEW_UNDO.push({ what, cues: JSON.stringify(reviewCues) }); };
    window.undoReview = () => { reviewCues = JSON.parse(REVIEW_UNDO.pop().cues); };
    ${code}
    var T = { now: () => [fmt, STYLE, styleOpts(STYLE).size, SET.style].join(' '), undo: () => window.undoReview(), redo, steps: () => REVIEW_UNDO.length,
      fmt: (f) => { window.pushReviewUndo('format'); fmt = f; },
      look: (id) => { window.__amhLookStep(''); STYLE = id; saveSettings({ style: id }); },
      size: (v) => { window.__amhLookStep('opt:size'); const all = loadSettings().styleOpts; all[STYLE] = { size: v }; saveSettings({ styleOpts: all }); } };
  `, sb);
  const T = sb.T;
  T.fmt('1:1'); T.look('ksilk');
  T.undo(); assert.strictEqual(T.now(), '1:1 kvoice 1 kvoice', 'the look goes back, the shape stays');
  T.redo(); assert.strictEqual(T.now(), '1:1 ksilk 1 ksilk');
  T.undo(); T.undo(); assert.strictEqual(T.now(), '16:9 kvoice 1 kvoice');
  T.redo(); T.redo(); assert.strictEqual(T.now(), '1:1 ksilk 1 ksilk');
  // a slider that moves is one step, a second one later is another
  const n = T.steps();
  [1.1, 1.2, 1.3].forEach((v) => { sb.clock += 200; T.size(v); });
  assert.strictEqual(T.steps(), n + 1);
  sb.clock += 5000; T.size(1.5); assert.strictEqual(T.steps(), n + 2);
  T.undo(); assert.strictEqual(T.now(), '1:1 ksilk 1.3 ksilk');
  T.undo(); assert.strictEqual(T.now(), '1:1 ksilk 1 ksilk', 'the look as it was before it was customized');
  // an edit between two moves of the slider: never swallowed
  T.size(1.2); T.fmt('9:16'); T.size(1.4);
  T.undo(); assert.strictEqual(T.now(), '9:16 ksilk 1.2 ksilk'); T.undo(); assert.strictEqual(T.now(), '1:1 ksilk 1.2 ksilk');
});

test('1.95.117: every cut of pauses tells the words first (Clean up and Make it pro)', () => {
  const read = (n) => require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', n), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(/cleanCut\(cuts\(\), hide, items\.filter\(\(x\) => x\.on && x\.kind === 'pause'\)\)/.test(read('studio_cuts.js')));
  const ed = read('studio_edit.js');
  ['quiet', 'P.quiet'].forEach((q) => { const i = ed.indexOf('SRC = E.offPauses(clips, SRC, ' + q + ');'); assert.ok(i > 0 && ed.slice(i, i + 200).indexOf('E.cutRange(') > 0, q); });
});

test('1.95.118: the calm view: Simple folds the timeline, More tools opens it (remembered), Pro is untouched', () => {
  const vm = require('vm');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'studio_edit.js'), 'utf8').replace(/\r\n/g, '\n');
  const code = src.slice(src.indexOf('  function setTools(open)'), src.indexOf("  const bTrans = btn('ed-tool'"));
  const run = (set, projects) => {
    const cls = new Set(), views = [];
    const sb = { set, cls, views, projects };
    sb.window = { __amhTextView: (c) => views.push(c) };
    sb.document = { documentElement: { classList: { toggle: (k, on) => (on ? cls.add(k) : cls.delete(k)) } } };
    vm.runInNewContext(`
      let calm = false; const el = () => ({ style: {}, appendChild() {} }), btn = el, tx = (a, e) => e, drawSoon = () => {};
      const modeSw = el(), cTools = el(), pmenu = el(), tmenu = el(), moreMenu = el();
      const ST = { listProjects: () => Array(projects) };
      const loadSettings = () => set, saveSettings = (o) => Object.assign(set, o);
      ${code}
      this.T = { start: renderModeSw, tools: () => setTools(calm), mode: setStudioMode, label: () => cTools.textContent };
    `, sb);
    sb.T.start();
    return Object.assign(sb.T, { is: () => (cls.has('amh-simple') ? 'simple' : 'pro') + (cls.has('amh-calm') ? ' calm' : ''), views });
  };
  const set = {};
  let T = run(set, 0);
  assert.strictEqual(T.is(), 'simple calm', 'a new customer starts calm'); assert.ok(/More tools/.test(T.label()));
  T.tools(); assert.strictEqual(T.is(), 'simple'); assert.ok(/Fewer tools/.test(T.label()));
  T = run(set, 5); assert.strictEqual(T.is(), 'simple', 'tomorrow the tools are still open');
  T.tools(); assert.strictEqual(T.is(), 'simple calm');
  T.mode('pro'); assert.strictEqual(T.is(), 'pro'); T.mode('simple'); assert.strictEqual(T.is(), 'simple calm', 'Simple is calm again');
  assert.deepStrictEqual(T.views, [true, false, true], 'the text column follows, only when it changes');
  assert.strictEqual(run({}, 4).is(), 'pro', 'who works in Pro sees no change');
  assert.strictEqual(run({ studioMode: 'pro' }, 9).is(), 'pro');
});

test('1.95.118: the calm view only hides: every tool is still in the page, and its text view is never saved', () => {
  const read = (n) => require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', n), 'utf8').replace(/\r\n/g, '\n');
  const ed = read('studio_edit.js'), css = read('app.css');
  const bar = /\[cPlay, cTime, strip,([^\]]*)\]\.forEach\(\(x\) => tbar\.appendChild\(x\)\)/.exec(ed.replace(/\[pmenu[^\]]*\]/g, ''));
  assert.ok(bar, 'one bar'); ['pdrop', 'bSplit', 'bDel', 'tdrop', 'moreDrop', 'bUndo', 'bRedo', 'modeSw', 'cMedia', 'cTools'].forEach((k) => assert.ok(bar[1].indexOf(k) > 0, k));
  assert.ok(/html:not\(\.amh-calm\) #review \.ed-calm \{ display: none !important; \}/.test(css), 'the calm buttons never show twice');
  assert.ok(/function draw\(\) \{[^}]*if \(calm\) \{ drawStrip\(\); return; \}/.test(ed));
  const sc = read('studio_script.js');
  assert.ok(/if \(!keep\) try \{ localStorage\.setItem\(VIEW_KEY, m\)/.test(sc) && /setMode\(m, true\)/.test(sc));
});

test('1.95.119: one Finish button; the way used last comes first, a failed send never does', () => {
  const vm = require('vm');
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'studio.js'), 'utf8').replace(/\r\n/g, '\n');
  const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); assert.ok(i > 0 && j > i, a); return src.slice(i, j); };
  assert.ok(!/st-send/.test(src), 'no second green button on top');
  const code = cut('  const finishWay = () => {', '  function openExport(opts)');
  const order = cut("    const ways = [['video', v.c, true]", "    const away = ways.filter");
  const run = (set, here) => {
    const box = [], c = (n) => ({ n, classList: { add: (k) => { c.first = n; } } });
    vm.runInNewContext(`const loadSettings = () => set, editorNow = () => set.editor || ''; ${code}
      const v = { c: c('video') }, eds = { capcut: { c: c('capcut') }, davinci: { c: c('davinci') } }; const box = { appendChild: (x) => out.push(x.n) }; ${order}`, { set, here, c, out: box });
    return box.join(' ') + ' first:' + c.first;
  };
  const both = { capcut: true, davinci: true };
  assert.strictEqual(run({}, both), 'video capcut davinci first:video', 'a new customer: the finished video');
  assert.strictEqual(run({ finishWay: 'capcut' }, both), 'capcut video davinci first:capcut');
  assert.strictEqual(run({ finishWay: 'davinci' }, both), 'davinci video capcut first:davinci');
  assert.strictEqual(run({ editor: 'capcut' }, both), 'capcut video davinci first:capcut', 'who said "I use CapCut"');
  assert.strictEqual(run({ editor: 'capcut', finishWay: 'video' }, both), 'video capcut davinci first:video', 'what they did last wins');
  assert.strictEqual(run({ finishWay: 'capcut' }, {}), 'video first:video', 'CapCut is gone from this computer: folded away');
  assert.strictEqual(run({ editor: 'premiere' }, both), 'video capcut davinci first:video');
  // remembered where the work is done, not where the button is pressed
  const done = cut('  window.__amhMarkDone = (kind) => {', '  function currentProject()');
  const set = {}, sb = { window: {}, Date, saveProject() {}, saveSettings: (o) => Object.assign(set, o), projDone: null };
  vm.runInNewContext(done, sb);
  sb.window.__amhMarkDone('srt'); assert.strictEqual(set.finishWay, undefined, 'a text file is not a way to finish');
  sb.window.__amhMarkDone('capcut'); assert.strictEqual(set.finishWay, 'capcut');
  assert.strictEqual((src.match(/saveSettings\(\{ finishWay/g) || []).length, 1);
  const cc = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'studio_capcut.js'), 'utf8');
  assert.ok(/__amhMarkDone\('capcut'\)/.test(cc.slice(cc.indexOf('async function newProject('), cc.indexOf('window.__amhCapCutCard ='))), 'Open in CapCut says it is done');
});

test('1.95.119: the finish page leaves with every way out, and nothing is drawn behind it', () => {
  const read = (n) => require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', n), 'utf8').replace(/\r\n/g, '\n');
  const st = read('studio.js');
  const close = st.slice(st.indexOf('  function closeSheet() {'), st.indexOf('  const hideReadyCard'));
  assert.ok(/classList\.remove\('st-finish'\); drawSoon\(\);/.test(close));
  assert.strictEqual((st.match(/sheet\.textContent = ''/g) || []).length, 1, 'every window closes the one before it');
  const ed = read('studio_edit.js');
  ['  function draw() {', '  function drawPlay() {'].forEach((f) => { const i = ed.indexOf(f); assert.ok(/contains\('st-finish'\)\) return;/.test(ed.slice(i, i + 330)), f); });
});
console.log('ALL PASS  (' + passed + ' tests)');
