#!/usr/bin/env node
/*
 * test_studio_ready.js - the Studio's "captions are ready" toast (1.94.15,
 * Save SRT in the toast since 1.94.17). A new editor saw the count but not
 * what to do next: the old "next step" bar in studio.js was never shown, and
 * Save SRT was buried in the Export sheet. The real captionsReady() body is
 * taken from app/studio_edit.js and driven with a tiny DOM, so the wording
 * and both buttons are tested where they are written.
 *
 * Run:  node tools/test/test_studio_ready.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const S = require('../../app/studio_core.js');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'studio_edit.js'), 'utf8');
function fnSource(name) {
  const start = SRC.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name + ' exists in studio_edit.js');
  let depth = 0;
  for (let i = start; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}' && --depth === 0) return SRC.slice(start, i + 1);
  }
  throw new Error('no closing brace for ' + name);
}
const FN = fnSource('captionsReady');
let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  [OK] ' + name); }
  catch (e) { failed++; console.log('  [FAIL] ' + name + '\n         ' + (e && e.stack || e)); }
}

function fakeEl(tag) {
  return {
    tagName: tag, className: '', textContent: '', children: [], style: {}, title: '', type: '', disabled: false,
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    addEventListener(ev, h) { if (ev === 'click') this.click = h; },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); },
    classList: { add() {}, remove() {}, contains(c) { return c === 'show'; } },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800 })
  };
}
function run(editor, lang, live, srtFail) {
  const calls = [], srtCalls = [], review = fakeEl('div');
  const sb = {
    console, AMH_LANG: lang, S, REVIEW_LIVE: !!live,
    ST: { openExport: (o) => calls.push({ focus: o.focus, run: o.run }) },
    __amhAppExport: { srt: () => {
      srtCalls.push(1);
      if (srtFail) throw new Error(srtFail);
      return { file: 'C:\\videos\\clip.srt', count: 3 };
    } },
    APP: { path: { basename: (p) => String(p).split(/[\\/]/).pop() } },
    tx: (am, en) => (lang === 'am' ? am : en),
    el: (tag, cls, text) => { const e = fakeEl(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; },
    btn: (cls, text, title, fn) => { const b = fakeEl('button'); b.className = cls; b.textContent = text; b.title = title; if (fn) b.addEventListener('click', fn); return b; },
    review, stage: fakeEl('div'), loadSettings: () => ({ editor }),
    hideReady() {}, seek: async () => {}, play() {},
    setTimeout: () => 1, clearTimeout() {}
  };
  sb.window = sb;
  // readyEl / readyT are module-level let bindings in studio_edit.js
  vm.runInNewContext('let readyEl = null, readyT = 0;\n' + FN, sb, { filename: 'studio_edit.js:captionsReady' });
  sb.captionsReady(3);
  return { review, calls, srtCalls };
}

(async () => {
  await t('CapCut: the toast says what to do next and its button opens the editor sheet', async () => {
    const { review, calls } = run('capcut', 'en');
    const toast = review.children[0];
    assert.strictEqual(toast.className, 'st-toast ed-ready');
    const texts = toast.children.map((c) => c.textContent);
    assert.ok(texts.some((x) => x.indexOf('3 captions are ready') >= 0), texts);
    assert.ok(texts.indexOf('Check the words → choose a style → send to CapCut') >= 0, texts);
    const exp = toast.children.find((c) => c.textContent.indexOf('Export') >= 0);
    assert.ok(exp, 'there is an Export button right in the toast');
    exp.click();
    assert.deepStrictEqual(calls, [{ focus: 'capcut', run: true }], 'the chosen editor is opened');
  });

  await t('Amharic comes first, and DaVinci is named when that is the editor', async () => {
    const { review, calls } = run('davinci', 'am');
    const texts = review.children[0].children.map((c) => c.textContent);
    assert.ok(texts.some((x) => x.indexOf('3 ካፕሽኖች ዝግጁ ናቸው') >= 0), texts);
    assert.ok(texts.some((x) => x.indexOf('ቃላቱን ያረጋግጡ → ስታይል ይምረጡ → ወደ DaVinci ይላኩ') >= 0), texts);
    review.children[0].children.find((c) => typeof c.click === 'function' && c.textContent.indexOf('ይላኩ') >= 0).click();
    assert.deepStrictEqual(calls, [{ focus: 'davinci', run: true }]);
  });

  await t('with no editor chosen the next step is a plain export', async () => {
    const { review, calls } = run('', 'en');
    const texts = review.children[0].children.map((c) => c.textContent);
    assert.ok(texts.indexOf('Check the words → choose a style → export') >= 0, texts);
    review.children[0].children.find((c) => c.textContent.indexOf('Export') >= 0).click();
    assert.deepStrictEqual(calls, [{ focus: '', run: true }]);
  });

  await t('Save SRT is one click in the toast, and it does not open the sheet', async () => {
    const { review, calls, srtCalls } = run('capcut', 'en');
    const toast = review.children[0];
    const s = toast.children.find((c) => typeof c.click === 'function' && c.textContent.indexOf('Save SRT') >= 0);
    assert.ok(s, 'the Save SRT button is right in the ready toast');
    s.click();
    assert.strictEqual(srtCalls.length, 1, 'the .srt was saved');
    assert.strictEqual(s.textContent, '✓ SRT saved clip.srt');
    assert.strictEqual(s.disabled, true, 'a second click cannot write another file');
    assert.strictEqual(calls.length, 0, 'the Export sheet was not opened');
  });

  await t('the Save SRT button speaks Amharic first', async () => {
    const { review, srtCalls } = run('davinci', 'am');
    const s = review.children[0].children.find((c) => typeof c.click === 'function' && c.textContent.indexOf('SRT አስቀምጥ') >= 0);
    assert.ok(s, '💾 SRT አስቀምጥ is in the toast');
    s.click();
    assert.strictEqual(srtCalls.length, 1);
    assert.ok(s.textContent.indexOf('✓ SRT ተቀምጧል') === 0, s.textContent);
  });

  await t('a live transcription cannot be saved half-written; a disk error is shown', async () => {
    const live = run('capcut', 'en', true);
    const liveBtn = live.review.children[0].children.find((c) => typeof c.click === 'function' && c.textContent.indexOf('Save SRT') >= 0);
    liveBtn.click();
    assert.strictEqual(live.srtCalls.length, 0, 'nothing is written while captions are still arriving');

    const bad = run('capcut', 'en', false, 'disk full');
    const badBtn = bad.review.children[0].children.find((c) => typeof c.click === 'function' && c.textContent.indexOf('Save SRT') >= 0);
    badBtn.click();
    assert.strictEqual(bad.srtCalls.length, 1);
    assert.strictEqual(badBtn.textContent, '⚠ disk full');
  });

  await t('1.95.40 Export in another shape: the face is framed for that shape, a phone video in 16:9 is whole on its blur', async () => {
    const E = require('../../app/studio_edit_core.js');
    const faces = { fps: 4, list: [0, 10, 20, 30].map((s) => [s, 0.5, 0.3, 0.3, 0.17]), cuts: [], v: 2 };
    const media = { m1: { id: 'm1', video: true, w: 576, h: 1024, dur: 40, faces } };
    let asked = 0;
    const sb = { E, media, findFaces: async () => { asked++; }, rfFaces: (m) => m.faces.list, Promise, JSON, Math, Object, Array, Set };
    vm.runInNewContext(fnSource('autoFit') + ';async ' + fnSource('fitFormat') + '; this.fitFormat = fitFormat;', sb);
    const state = { fmt: '9:16', clips: [{ id: 'a', m: 'm1', in: 0, out: 40 }, { id: 'b', m: 'm1', in: 0, out: 40, rf: { mode: 'left' } }], zm: [], media: { m1: Object.assign({}, media.m1, { faces: undefined }) } };
    const sq = { state, fmt: '1:1' };
    await sb.fitFormat(sq);
    assert.notStrictEqual(sq.state, state, 'each video its own copy of the edit');
    assert.strictEqual(state.clips[0].rf, undefined, 'the shared edit is not changed');
    assert.strictEqual(sq.state.clips[0].rf.mode, 'face');
    assert.ok(sq.state.clips[0].rfk.length && sq.state.clips[0].rfk[0][2] < 0.5, 'the window moves up to the face');
    assert.strictEqual(sq.state.clips[1].rf.mode, 'left', 'framed by hand: stays');
    const yt = { state, fmt: '16:9' };
    await sb.fitFormat(yt);
    assert.strictEqual(yt.state.clips[0].fit, 'blur', 'a phone video in 16:9: whole, on its own blur');
    const same = { state, fmt: '9:16' };
    await sb.fitFormat(same);
    assert.strictEqual(same.state, state, 'the same shape: nothing to do');
    assert.strictEqual(asked, 0, 'faces already known: not looked for again');
  });

  await t('1.95.40 a project opened while a file is read keeps its own media (the faces stayed)', async () => {
    let media = { m1: { id: 'm1' } };
    let done;
    const sb = { probe: () => new Promise((r) => { done = r; }), failNote() {}, path: require('path'), loadPeaks() {}, previewCopy() {}, renderMedia() {}, Object, Date, String };
    Object.defineProperty(sb, 'media', { get: () => media, set: (v) => { media = v; } });
    vm.runInNewContext(fnSource('addMedia').replace('function addMedia', 'this.addMedia = async function'), sb);
    const was = media;
    const p = sb.addMedia('C:/v.mp4', { id: 'm1' });
    const saved = { m1: { id: 'm1', path: 'C:/v.mp4', faces: { list: [1, 2] } } };
    media = saved;                              // the project opens meanwhile
    done({ dur: 10, w: 576, h: 1024, video: true });
    assert.strictEqual(await p, null);
    assert.deepStrictEqual(saved.m1.faces.list, [1, 2], 'not written over');
    assert.strictEqual(was.m1.path, undefined);
  });

  await t('1.95.41 a logo is a small mark in the top corner (under a tall video app buttons), not the whole picture', async () => {
    const E = require('../../app/studio_edit_core.js');
    for (const [fmt, W, H] of [['9:16', 1080, 1920], ['16:9', 1920, 1080]]) {
      const sb = { E, fmt, Math };
      vm.runInNewContext(fnSource('logoSpot') + '; this.logoSpot = logoSpot;', sb);
      const m = { image: true, w: 240, h: 240 };
      const o = Object.assign({ m: 'l' }, sb.logoSpot(m));
      const p = E.placement(m, o, W, H);
      const s0 = Math.min(W, H);
      assert.ok(p.sw <= s0 * 0.17 && p.sw >= s0 * 0.14, fmt + ': small (' + p.sw + ')');
      assert.ok(W - (p.x + p.sw) >= s0 * 0.03 && W - (p.x + p.sw) <= s0 * 0.05, fmt + ': at the right edge, with a margin');
      if (H > W) assert.ok(Math.abs(p.y - H * 0.1) < 3, 'tall: under the top app buttons (' + p.y + ')');
      else assert.ok(Math.abs(p.y - s0 * 0.04) < 3, 'wide: in the corner (' + p.y + ')');
    }
  });

  await t('1.95.41 a Title (Basic text) keeps off the face, as a template does', async () => {
    const E = require('../../app/studio_edit_core.js');
    const m = { video: true, w: 1080, h: 1920, dur: 60, lk: { f: [[1, 0.5, 0.55, 0.45, 0.4]] } };
    let txt = [{ id: 't1', preset: 'title', start: 0, in: 0, out: 3, font: 'menbere', text: 'የኢትዮጵያ ታሪክ' }];
    const sb = { E, fmt: '9:16', media: { m1: m }, Math, Number, String, Object, document: { activeElement: null },
      clipAt: () => ({ c: { m: 'm1', in: 0 }, s: 0.2 }), pic: (c) => c, lookAt: async () => {}, frame() {}, drawSoon() {}, ST: { saveSoon() {} }, sel: null, renderInspector() {}, clipPane: { contains: () => false } };
    Object.defineProperty(sb, 'txt', { get: () => txt, set: (v) => { txt = v; } });
    vm.runInNewContext('this.offFaceText = async ' + fnSource('offFaceText').replace('function offFaceText', 'function'), sb);
    await sb.offFaceText(txt[0]);
    const y = 0.5 + txt[0].y;
    assert.ok(txt[0].y < -0.15 && y > 0.06, 'moved over the head (' + y + ')');
    // moved by hand meanwhile: stays
    txt = [Object.assign({}, txt[0], { y: 0.1 })];
    await sb.offFaceText(txt[0]);
    assert.strictEqual(txt[0].y, 0.1);
  });

  await t('1.95.42 several .srt files: each to the video of its name, the others to videos with no captions yet', async () => {
    const run = (srts, srcBefore) => {
      const used = [];
      const media = { a: { path: 'C:/v/talk A.mp4', audio: true }, b: { path: 'C:/v/second.mp4', audio: true }, c: { path: 'C:/v/third.mp4', audio: true } };
      const sb = { media, SRC: srcBefore || {}, path: require('path'), Array, String, reviewCues: [], captionsReady() {},
        L: () => [{ m: 'b' }, { m: 'a' }, { m: 'c' }], srtTarget: () => 'b', useSrt: (id, p) => { used.push([id, require('path').basename(p)]); } };
      vm.runInNewContext(fnSource('srtsTo') + '; this.srtsTo = srtsTo;', sb);
      sb.srtsTo(srts);
      return used;
    };
    assert.deepStrictEqual(run(['C:/s/third.srt', 'C:/s/talk A.srt']), [['c', 'third.srt'], ['a', 'talk A.srt']], 'by name, in any order');
    assert.deepStrictEqual(run(['C:/s/talk a.am.srt']), [['a', 'talk a.am.srt']], 'talk.am.srt is talk.mp4 too');
    assert.deepStrictEqual(run(['C:/s/x.srt', 'C:/s/y.srt']), [['b', 'x.srt'], ['a', 'y.srt']], 'no names: the videos in timeline order');
    assert.deepStrictEqual(run(['C:/s/x.srt', 'C:/s/y.srt'], { b: [{ text: 'ሰላም' }] }), [['a', 'x.srt'], ['c', 'y.srt']], 'a video with captions is skipped');
    assert.deepStrictEqual(run(['C:/s/x.srt']), [['b', 'x.srt']], 'one .srt, no name: the clip at the playhead, as before');
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
