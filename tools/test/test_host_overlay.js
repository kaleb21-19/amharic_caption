#!/usr/bin/env node
/*
 * test_host_overlay.js — styled captions (1.11): the transparent caption
 * video goes on the first empty video track ABOVE everything in its time
 * range; a track is added only when none is free; the frame size and rate
 * come from the sequence.
 *
 * Run:  node tools/test/test_host_overlay.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const JSX = path.resolve(__dirname, '..', '..', 'panel', 'jsx');
const coll = (arr, n) => new Proxy(arr, { get: (t, p) => (p === n ? t.length : t[p]) });
const T = (s) => ({ seconds: s });

// 1.95.66 Effect Controls of a clip, as Premiere 2026 shows them live:
// Opacity (Opacity, Blend Mode x2) and Motion (Position, Scale, ...)
function fxComps() {
  const prop = (displayName, v) => ({ displayName, v, tv: false, sets: 0,
    getValue() { return this.v; }, setValue(x) { this.v = x; this.sets++; }, isTimeVarying() { return this.tv; } });
  const comp = (matchName, props) => ({ matchName, properties: coll(props, 'numItems') });
  return coll([
    comp('AE.ADBE Opacity', [prop('Opacity', 100), prop('Blend Mode', 18), prop('Blend Mode', 0)]),
    comp('AE.ADBE Motion', [prop('Position', [0.5, 0.5]), prop('Scale', 100), prop('Scale Width', 100), prop('Uniform Scale', true), prop('Rotation', 0), prop('Anchor Point', [0.5, 0.5])]),
    comp('AE.ADBE Lumetri', [prop('Exposure', 0)]),
  ], 'numItems');
}
const fx = (c, mn, i) => { for (let k = 0; k < c.components.numItems; k++) if (c.components[k].matchName === mn) return c.components[k].properties[i]; return null; };
function makeTrack(clips) {
  const list = [];
  const mk = (s, e, name) => {
    const c = { start: T(s), end: T(e), projectItem: { name: name || 'video.mp4' }, components: fxComps(),
                remove() { list.splice(list.indexOf(c), 1); } };
    return c;
  };
  clips.forEach(([s, e, name]) => list.push(mk(s, e, name)));
  const placed = [];
  return { list, placed, clips: coll(list, 'numItems'),
           overwriteClip(item, at) {
             placed.push([item.name, at]);
             const len = item._in != null && item._out != null ? item._out - item._in : 5;
             list.push(mk(at, at + len, item.name));
             return true;
           } };
}
// a project item; range: how the fake Premiere reads setInPoint / setOutPoint
// ('seconds', 'ticks' = a ticks string or number, 'ignore' = in / out do nothing,
// 'frames' = seconds, snapped to whole frames of 25 fps like a real Premiere)
function makeItem(name, range) {
  const TPS = 254016000000;
  // 'floor' = Premiere 2026 as seen live: DOWN to the frame (asked 1.289 s, read 1.267 s at 30 fps)
  const snap = (x) => (x == null ? x : range === 'frames' ? Math.round(x * 25) / 25 : range === 'floor' ? Math.floor(x * 25 + 1e-9) / 25 : x);
  const conv0 = (v) => (range === 'ticks' ? (typeof v === 'string' || v > 1e6 ? Number(v) / TPS : null) : (typeof v === 'number' && v < 1e6 ? v : null));
  const conv = (v) => snap(conv0(v));
  return {
    name, _in: null, _out: null,
    setInPoint(v) { if (range !== 'ignore') { const x = conv(v); if (x != null) this._in = x; } return 0; },
    setOutPoint(v) { if (range !== 'ignore') { const x = conv(v); if (x != null) this._out = x; } return 0; },
    getInPoint() { return { seconds: this._in == null ? 0 : this._in }; },
    getOutPoint() { return { seconds: this._out == null ? 5 : this._out }; },
    clearInPoint() { this._in = null; }, clearOutPoint() { this._out = null; },
  };
}
function makePremiere(trackClips, opts) {
  opts = opts || {};
  const kids = [];
  const bin = { name: 'Amharic Captions', type: 2, children: coll(kids, 'numItems'), _kids: kids };
  const rootKids = [bin];
  // 1.94.39: other bins are real (the live preview bin), and can be deleted
  const root = { children: coll(rootKids, 'numItems'), createBin(name) {
    if (!name || name === 'Amharic Captions') return bin;
    const k = [];
    const b = { name, type: 2, children: coll(k, 'numItems'), _kids: k, deleteBin() { rootKids.splice(rootKids.indexOf(b), 1); } };
    rootKids.push(b);
    return b;
  } };
  const vt = trackClips.map(makeTrack);
  const seq = {
    frameSizeHorizontal: 1080, frameSizeVertical: 1920, timebase: String(254016000000 / 25),
    getSettings() { return opts.noRate ? {} : { videoFrameRate: { seconds: 1 / 29.97 } }; },
    videoTracks: coll(vt, 'numTracks'),
    getSelection() { return opts.selection ? opts.selection(vt) : []; },
  };
  const qeLog = [];
  const ctx = {
    JSON,
    File: class { constructor(p) { this.p = p; } get exists() { return fs.existsSync(this.p); } },
    app: {
      project: {
        activeSequence: seq, rootItem: root,
        importFiles(paths, quiet, target) { if (opts.refuse) return false; for (const p of paths) ((target && target._kids) || kids).push(makeItem(path.basename(p), opts.range || 'seconds')); return true; },
        get sequences() { return coll([seq], 'numSequences'); },
      },
      enableQE() {},
    },
    qe: { project: { getActiveSequence: () => ({ addTracks(nv) { qeLog.push(nv); if (!opts.noQE) vt.push(makeTrack([])); } }) } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(JSX, 'host.jsx'), 'utf8').replace(/^#include.*$/m, ''), ctx);
  const call = (js) => JSON.parse(vm.runInContext(js, ctx));
  return { ctx, vt, qeLog, call };
}
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'amhov-')), 'captions_karaoke.mov');
fs.writeFileSync(tmp, 'x');
const place = (pp, start, dur) => pp.call('amh_placeOverlay(' + JSON.stringify(JSON.stringify({ path: tmp, startSeconds: start, duration: dur })) + ')');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  PASS  ' + name); }

test('frame size and rate come from the sequence (rate from the timebase if settings have none)', () => {
  let r = makePremiere([[[0, 10]]]).call('amharic_getFrame()');
  assert.deepStrictEqual([r.width, r.height, Math.round(r.fps * 100) / 100], [1080, 1920, 29.97]);
  r = makePremiere([[[0, 10]]], { noRate: true }).call('amharic_getFrame()');
  assert.strictEqual(Math.round(r.fps), 25);
});

test('goes on the first empty track above the video (V2 when V1 has the clip)', () => {
  const pp = makePremiere([[[0, 60]], [], []]);
  const r = place(pp, 3, 20);
  assert.ok(r.ok && r.placed, JSON.stringify(r));
  assert.strictEqual(r.track, 2);
  assert.deepStrictEqual(pp.vt[1].placed, [['captions_karaoke.mov', 3]]);
  assert.strictEqual(r.addedTrack, false);
});

test('never under a title or B-roll that is in the same time range (above the highest used track)', () => {
  const pp = makePremiere([[[0, 60]], [], [[10, 15]], []]);   // a title on V3 at 10-15 s
  const r = place(pp, 0, 30);
  assert.strictEqual(r.track, 4, 'V4, above the title on V3');
  // something on V3 outside the range does not matter
  const qq = makePremiere([[[0, 60]], [], [[40, 45]]]);
  assert.strictEqual(place(qq, 0, 30).track, 2);
});

test('every track busy: one track is added on top', () => {
  const pp = makePremiere([[[0, 60]], [[0, 60]]]);
  const r = place(pp, 0, 30);
  assert.deepStrictEqual(pp.qeLog, [1]);
  assert.strictEqual(r.track, 3);
  assert.strictEqual(r.addedTrack, true);
});

test('no track could be added: a clear message, nothing placed', () => {
  const pp = makePremiere([[[0, 60]]], { noQE: true });
  const r = place(pp, 0, 30);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /Add one video track/);
});

test('missing file / refused import: clear errors', () => {
  const pp = makePremiere([[[0, 60]], []]);
  let r = pp.call('amh_placeOverlay(' + JSON.stringify(JSON.stringify({ path: tmp + '.nope', startSeconds: 0, duration: 5 })) + ')');
  assert.match(r.error, /not found/);
  r = place(makePremiere([[[0, 60]], []], { refuse: true }), 0, 5);
  assert.match(r.error, /refused/);
});

test('cut parts of the same video: the next part does NOT remove the previous part\'s styled layer (1.16.12)', () => {
  // Owner report: 3 cut parts, part 1 placed in one style, part 2 in another
  // style removed part 1's layer (same name prefix, the layers only touch).
  const part1 = 'amhstyle_sequence__glide_1.mov';
  const pp = makePremiere([[[0, 30]], [[0, 10.4, part1]]]);
  const r = pp.call('amh_placeOverlay(' + JSON.stringify(JSON.stringify({ path: tmp, startSeconds: 9.8, duration: 10,
    replacePrefix: 'amhstyle_sequence__' })) + ')');
  assert.ok(r.ok && r.placed, JSON.stringify(r));
  assert.strictEqual(r.replaced, 0, 'part 1 only touches part 2: it stays');
  assert.ok(pp.vt[1].list.some((c) => c.projectItem.name === part1), 'part 1\'s layer is still there');
  // placing part 1 again (same time) still replaces it
  const r2 = pp.call('amh_placeOverlay(' + JSON.stringify(JSON.stringify({ path: tmp, startSeconds: 0, duration: 10.2,
    replacePrefix: 'amhstyle_sequence__' })) + ')');
  assert.strictEqual(r2.replaced, 1, 'the same captions placed again replace the old layer');
});

test('placing again replaces our earlier layer for the same captions, nothing else', () => {
  const old = 'amhstyle_interview__karaoke_111.mov';
  const pp = makePremiere([[[0, 60]], [[0, 30, old], [40, 50, 'amhstyle_interview__pop_9.mov']], [[5, 8, 'title.mov']]]);
  const r = pp.call('amh_placeOverlay(' + JSON.stringify(JSON.stringify({ path: tmp, startSeconds: 0, duration: 30,
    replacePrefix: 'amhstyle_interview__' })) + ')');
  assert.ok(r.ok && r.placed, JSON.stringify(r));
  assert.strictEqual(r.replaced, 1, 'the old layer in this range is removed');
  assert.ok(!pp.vt[1].list.some((c) => c.projectItem.name === old));
  assert.ok(pp.vt[1].list.some((c) => /pop_9/.test(c.projectItem.name)), 'a styled layer outside the range stays');
  assert.ok(pp.vt[2].list.some((c) => c.projectItem.name === 'title.mov'), 'the title stays');
  assert.strictEqual(r.track, 4, 'still above the title on V3');
  // a prefix that is not ours removes nothing
  const qq = makePremiere([[[0, 60]], [[0, 30, 'video2.mp4']]]);
  const r2 = qq.call('amh_placeOverlay(' + JSON.stringify(JSON.stringify({ path: tmp, startSeconds: 0, duration: 30, replacePrefix: 'video' })) + ')');
  assert.strictEqual(r2.replaced, 0);
  assert.strictEqual(qq.vt[1].list.length, 1);
});

// ── 1.27.0: one clip per phrase, so each caption can be edited on its own ──
const J = (o) => JSON.stringify(JSON.stringify(o));
function placeCut(pp, spans, extra) {
  const prep = pp.call('amh_overlayPrepare(' + J(Object.assign({ path: tmp, rangeStart: 10 + spans[0][0], rangeEnd: 10 + spans[spans.length - 1][1],
    replacePrefix: 'amhstyle_talk__' }, extra || {})) + ')');
  if (!prep.ok) return { prep };
  const r = pp.call('amh_overlaySpans(' + J({ itemName: prep.itemName, track: prep.track, base: 10, spans, check: true }) + ')');
  return { prep, r };
}
const SP = [[0.25, 1.4], [1.4, 2.6], [4, 5.5]];
for (const range of ['seconds', 'ticks']) {
  test('one clip per phrase, each exactly its phrase (Premiere reads in / out as ' + range + ')', () => {
    const pp = makePremiere([[[0, 60]], []], { range });
    const { prep, r } = placeCut(pp, SP);
    assert.ok(prep.ok && r.ok, JSON.stringify([prep, r]));
    assert.strictEqual(r.placed, 3);
    assert.strictEqual(prep.track, 2);
    const got = pp.vt[1].list.map((c) => [c.start.seconds, Math.round(c.end.seconds * 100) / 100]);
    assert.deepStrictEqual(got, [[10.24, 11.4], [11.4, 12.6], [14, 15.52]]);   // 1.95.56 on the 25 fps frame grid
    const item = pp.ctx.app.project.rootItem.children[0].children[0];
    assert.strictEqual(item._in, null, 'the in / out points are cleared afterwards');
  });
}
test('Premiere ignores in / out points: nothing is left on the timeline, the panel is told to place one layer', () => {
  const pp = makePremiere([[[0, 60]], []], { range: 'ignore' });
  const { r } = placeCut(pp, SP);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.range, true);
  assert.strictEqual(pp.vt[1].list.length, 0);
  // 1.94.55: the reason says what was asked and what Premiere read back
  assert.match(r.error, /caption 1 of 3: way 0: asked 0\.24-1\.4 s, Premiere read 0-5; way 1: .*; frame 0\.04 s/, r.error);
});
test('1.94.55 Premiere snaps in / out points to frames: captions between frames are still one clip each (was: one layer)', () => {
  // 25 fps: a start of 0.26 s reads back as 0.24 or 0.28 - 0.02 s away; the old check allowed < 0.02
  const pp = makePremiere([[[0, 60]], []], { range: 'frames' });
  const { prep, r } = placeCut(pp, [[0.26, 1.42], [1.42, 2.58], [4.02, 5.5]]);
  assert.ok(prep.ok && r.ok, JSON.stringify([prep, r]));
  assert.strictEqual(r.placed, 3);
});
test('1.95.56 Premiere rounds in / out points DOWN to a frame: still one clip per caption, timed to the frame', () => {
  // live: every styled job became one layer, so the one-caption fix never worked
  const pp = makePremiere([[[0, 60]], []], { range: 'floor' });
  const spans = [[0.259, 1.419], [1.419, 2.579], [4.03, 5.5], [5.5, 5.6]];
  const { prep, r } = placeCut(pp, spans);
  assert.ok(prep.ok && r.ok, JSON.stringify([prep, r]));
  assert.strictEqual(r.placed, 4);
  const got = pp.vt[1].list.map((c) => [Math.round(c.start.seconds * 1000) / 1000, Math.round(c.end.seconds * 1000) / 1000]);
  // on the 25 fps grid, back to back, nothing cut short by a frame
  assert.deepStrictEqual(got.slice(-4), [[10.24, 11.4], [11.4, 12.56], [14.04, 15.52], [15.52, 15.6]], JSON.stringify(got));
});
test('an edit: only our clips in that range are replaced, on the same track; the rest stays', () => {
  const nm = 'amhstyle_talk__bold_1.mov';
  const pp = makePremiere([[[0, 60]], [[10.25, 11.4, nm], [11.4, 12.6, nm], [14, 15.5, nm], [30, 31, nm]], [[0, 60, 'title.mov']]]);
  const prep = pp.call('amh_overlayPrepare(' + J({ path: tmp, rangeStart: 13.9, rangeEnd: 15.6, replacePrefix: 'amhstyle_talk__', preferTrack: 2 }) + ')');
  assert.ok(prep.ok, JSON.stringify(prep));
  assert.strictEqual(prep.replaced, 1, 'only the edited phrase');
  assert.strictEqual(prep.track, 2, 'back where it was, under the title on V3');
  const r = pp.call('amh_overlaySpans(' + J({ itemName: prep.itemName, track: prep.track, base: 13.75, spans: [[0.25, 1.9]] }) + ')');
  assert.ok(r.ok && r.placed === 1);
  assert.deepStrictEqual(pp.vt[1].list.map((c) => c.start.seconds).sort((a, b) => a - b), [10.25, 11.4, 14, 30]);
});
test('a caption deleted in the panel: its clip is taken off, nothing else', () => {
  const nm = 'amhstyle_talk__bold_1.mov';
  const pp = makePremiere([[[0, 60]], [[10.25, 11.4, nm], [14, 15.5, nm], [14.2, 15, 'title.mov']]]);
  const r = pp.call('amh_removeStyledRange(' + J({ replacePrefix: 'amhstyle_talk__', rangeStart: 13.9, rangeEnd: 16.1 }) + ')');
  assert.strictEqual(r.removed, 1);
  assert.deepStrictEqual(pp.vt[1].list.map((c) => c.projectItem.name), [nm, 'title.mov']);
});
test('the selected caption clip is found (ours only)', () => {
  const nm = 'amhstyle_talk__bold_1.mov';
  let pp = makePremiere([[[0, 60]], [[10.25, 11.4, nm]]], { selection: (vt) => [vt[0].list[0], vt[1].list[0]] });
  let r = pp.call('amh_selectedStyled()');
  assert.deepStrictEqual([r.name, r.start, r.end], [nm, 10.25, 11.4]);
  pp = makePremiere([[[0, 60]], [[10.25, 11.4, nm]]], { selection: (vt) => [vt[0].list[0]] });
  assert.strictEqual(pp.call('amh_selectedStyled()').none, true);
});
test('1.95.66 a caption drawn again keeps the Effect Controls the editor set (moved, scaled, faded); keyframes are counted, not copied', () => {
  const o = 'amhstyle_talk__old.mov';
  const pp = makePremiere([[[0, 60]], [[10.25, 11.4, o], [11.4, 12.6, o], [14, 15.5, o]]]);
  const [a, b] = pp.vt[1].list;
  fx(a, 'AE.ADBE Motion', 0).v = [0.5, 0.35]; fx(a, 'AE.ADBE Motion', 1).v = 80; fx(a, 'AE.ADBE Opacity', 0).v = 60; fx(a, 'AE.ADBE Motion', 4).v = -5;
  fx(a, 'AE.ADBE Lumetri', 0).v = 2;                        // other effects: not ours to copy
  fx(b, 'AE.ADBE Motion', 1).tv = true; fx(b, 'AE.ADBE Motion', 1).v = 130;   // keyframed scale
  const { prep, r } = placeCut(pp, SP);
  assert.ok(prep.ok && r.ok, JSON.stringify([prep, r]));
  assert.strictEqual(prep.replaced, 3);
  const at = (t) => pp.vt[prep.track - 1].list.find((c) => Math.abs(c.start.seconds - t) < 0.01);
  const n1 = at(10.25), n2 = at(11.4), n3 = at(14);
  assert.deepStrictEqual(Array.from(fx(n1, 'AE.ADBE Motion', 0).v), [0.5, 0.35], 'moved up');
  assert.strictEqual(fx(n1, 'AE.ADBE Motion', 1).v, 80, 'smaller');
  assert.strictEqual(fx(n1, 'AE.ADBE Opacity', 0).v, 60, 'faded');
  assert.strictEqual(fx(n1, 'AE.ADBE Motion', 4).v, -5, 'rotated');
  assert.strictEqual(fx(n1, 'AE.ADBE Lumetri', 0).v, 0, 'other effects are not touched');
  assert.strictEqual(fx(n1, 'AE.ADBE Motion', 2).sets, 0, 'an unchanged value is not written');
  assert.strictEqual(fx(n2, 'AE.ADBE Motion', 1).v, 100, 'a keyframed value is not copied');
  assert.strictEqual(fx(n3, 'AE.ADBE Motion', 1).sets + fx(n3, 'AE.ADBE Opacity', 0).sets, 0, 'an untouched caption stays default');
  assert.strictEqual(r.keptLook, 1);
  assert.strictEqual(r.keyedLook, 1);
  // a later first placement elsewhere carries nothing over
  const p2 = pp.call('amh_overlayPrepare(' + J({ path: tmp, rangeStart: 40, rangeEnd: 42, replacePrefix: 'amhstyle_talk__' }) + ')');
  const r2 = pp.call('amh_overlaySpans(' + J({ itemName: p2.itemName, track: p2.track, base: 40, spans: [[0, 1.15]] }) + ')');
  assert.ok(r2.ok && r2.keptLook === 0 && r2.keyedLook === 0, JSON.stringify(r2));
  assert.strictEqual(fx(pp.vt[p2.track - 1].list.find((c) => c.start.seconds === 40), 'AE.ADBE Motion', 1).v, 100);
});
test('1.95.66 clips without Effect Controls (an older Premiere): placing works as before', () => {
  const o = 'amhstyle_talk__old.mov';
  const pp = makePremiere([[[0, 60]], [[10.25, 11.4, o]]]);
  pp.vt[1].list[0].components = undefined;
  const { prep, r } = placeCut(pp, SP);
  assert.ok(prep.ok && r.ok && r.placed === 3 && r.keptLook === 0, JSON.stringify([prep, r]));
});
test('1.95.64 the playhead jump uses setPlayerPosition (Premiere 2026 has no setCurrentTime)', () => {
  const pp = makePremiere([[[0, 60]]]);
  const seq = pp.ctx.app.project.activeSequence;
  let got = null;
  seq.setPlayerPosition = (t) => { got = t; };
  const r = pp.call('amharic_seekPlayhead(' + J(12.5) + ')');
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(got, String(12.5 * 254016000000), 'ticks, as a string');
  delete seq.setPlayerPosition;
  const bad = pp.call('amharic_seekPlayhead(' + J(3) + ')');
  assert.ok(!bad.ok && /setPlayerPosition/.test(bad.error), 'a Premiere without it says what was tried: ' + bad.error);
});
test('1.95.64 in points: the selected caption and every clip of a job (captions moved in Premiere are followed)', () => {
  const a = 'amhstyle_talk__bold_1.mov', b = 'amhstyle_talk__bold_2.mov';
  const pp = makePremiere([[[0, 60]], [[8, 10, a], [13, 14, b], [20, 21, 'title.mov']], [[30, 31, 'amhstyle_other__bold_1.mov']]], { selection: (vt) => [vt[1].list[1]] });
  pp.vt[1].list[0].inPoint = T(1.5); pp.vt[1].list[1].inPoint = T(3);
  const r = pp.call('amh_selectedStyled()');
  assert.deepStrictEqual([r.name, r.start, r.inPoint], [b, 13, 3]);
  const l = pp.call('amh_styledClips(' + J({ prefix: 'amhstyle_talk__' }) + ')');
  assert.deepStrictEqual(l.clips.map((c) => [c.name, c.track, c.start, c.end, c.inPoint]), [[a, 2, 8, 10, 1.5], [b, 2, 13, 14, 3]], 'only that job, every track, with in points');
  assert.deepStrictEqual(pp.call('amh_styledClips(' + J({ prefix: 'title' }) + ')').clips, [], 'never other clips');
  // a Premiere without in points: null, not a guess
  delete pp.vt[1].list[1].inPoint;
  assert.strictEqual(pp.call('amh_selectedStyled()').inPoint, null);
});
test('1.95.63 a caption drawn again is selected again (its card stays open)', () => {
  const old = 'amhstyle_talk__bold_1.mov', nu = 'amhstyle_talk__bold_2.mov';
  const sel = [];
  const pp = makePremiere([[[0, 60]], [[8, 10, old], [10.25, 11.4, nu], [11.5, 13, old]], [[10.5, 11, 'title.mov']]], { selection: () => sel.slice() });
  const mark = (c) => { c.setSelected = (on) => { const i = sel.indexOf(c); if (on && i < 0) sel.push(c); if (!on && i >= 0) sel.splice(i, 1); }; return c; };
  pp.vt.forEach((t) => t.list.forEach(mark));
  sel.push(pp.vt[0].list[0]);                       // the video was selected
  const r = pp.call('amh_selectStyledAt(' + J({ prefix: 'amhstyle_talk__', track: 2, rangeStart: 10.25, rangeEnd: 11.4 }) + ')');
  assert.ok(r.ok && r.selected && r.start === 10.25, JSON.stringify(r));
  assert.deepStrictEqual(sel.map((c) => c.projectItem.name), [nu], 'only that caption clip is selected (not its neighbours, the title or the video)');
  assert.strictEqual(pp.call('amh_selectedStyled()').name, nu, 'the card finds it');
  // not ours / no clip there / no track: nothing happens
  assert.strictEqual(pp.call('amh_selectStyledAt(' + J({ prefix: 'title', track: 3, rangeStart: 10, rangeEnd: 12 }) + ')').selected, false);
  assert.strictEqual(pp.call('amh_selectStyledAt(' + J({ prefix: 'amhstyle_talk__', track: 2, rangeStart: 30, rangeEnd: 31 }) + ')').selected, false);
  assert.strictEqual(pp.call('amh_selectStyledAt(' + J({ prefix: 'amhstyle_talk__', track: 9, rangeStart: 10, rangeEnd: 11 }) + ')').selected, false);
  assert.deepStrictEqual(sel.map((c) => c.projectItem.name), [nu]);
});

// -- 1.94.39 the live caption on the Program monitor
test('live caption: its file goes to its own bin; it is placed from there', () => {
  const pp = makePremiere([[[0, 60]]]);
  const prep = pp.call('amh_overlayPrepare(' + J({ path: tmp, rangeStart: 19.9, rangeEnd: 21.6, replacePrefix: 'amhstyle_livepreview__', live: true }) + ')');
  assert.ok(prep.ok, JSON.stringify(prep));
  const root = pp.ctx.app.project.rootItem;
  const kidsOf = (b) => Array.from({ length: b.children.numItems }, (_, i) => b.children[i]);
  const live = kidsOf(root).find((b) => b.name === 'Amharic Captions - preview');
  assert.ok(live && live.children.numItems === 1, 'in "Amharic Captions - preview"');
  assert.strictEqual(root.children[0].children.numItems, 0, 'not in the captions bin');
  const r = pp.call('amh_overlaySpans(' + J({ itemName: prep.itemName, track: prep.track, base: 20, spans: [[0, 1]], live: true }) + ')');
  assert.ok(r.ok && r.placed === 1, JSON.stringify(r));
});
test('live caption cleared: its clip comes off, its bin is deleted; real captions and the video stay', () => {
  const lv = 'amhstyle_livepreview__bold_1.mov', real = 'amhstyle_talk__bold_1.mov';
  const pp = makePremiere([[[0, 60]], [[10, 11, real]], [[20, 21, lv]]]);
  const root = pp.ctx.app.project.rootItem;
  const kidsOf = (b) => Array.from({ length: b.children.numItems }, (_, i) => b.children[i]);
  const b = root.createBin('Amharic Captions - preview');
  b._kids.push(makeItem(lv, 'seconds'));
  const r = pp.call('amh_liveClear(' + J({ prefix: 'amhstyle_livepreview__' }) + ')');
  assert.ok(r.ok && r.removed === 1 && r.binDeleted === true && r.binKept === false, JSON.stringify(r));
  assert.strictEqual(pp.vt[2].list.length, 0, 'the live clip is gone');
  assert.deepStrictEqual(pp.vt[1].list.map((c) => c.projectItem.name), [real], 'the real captions stay');
  assert.strictEqual(pp.vt[0].list.length, 1, 'the video stays');
  assert.ok(!kidsOf(root).some((x) => x.name === 'Amharic Captions - preview'), 'bin deleted');
  // a bin holding anything not ours is never deleted; another name is refused
  const b2 = root.createBin('Amharic Captions - preview');
  b2._kids.push(makeItem('my_own_clip.mov', 'seconds'));
  const kept = pp.call('amh_liveClear(' + J({ prefix: 'amhstyle_livepreview__' }) + ')');
  assert.ok(kept.binDeleted === false && kept.binKept === true, 'not only ours: kept (and the panel keeps its files) ' + JSON.stringify(kept));
  assert.strictEqual(pp.call('amh_liveClear(' + J({ prefix: 'amhstyle_talk__' }) + ')').ok, false, 'only the live prefix');
  assert.deepStrictEqual(pp.vt[1].list.map((c) => c.projectItem.name), [real]);
});

// -- 1.94.74 old styled caption files
test('old caption items: only ours, only unused, the bin item goes (then its file can go)', () => {
  const used = 'amhstyle_talk__bold_2.mov', old = 'amhstyle_talk__bold_1.mov', live = 'amhstyle_livepreview__bold_1.mov';
  const pp = makePremiere([[[0, 60]], [[10, 11, used]]]);
  const root = pp.ctx.app.project.rootItem;
  const bin = root.children[0];
  const withPath = (nm) => Object.assign(makeItem(nm, 'seconds'), { getMediaPath() { return 'C:/caps/' + nm; }, moveBin(b) { bin._kids.splice(bin._kids.indexOf(this), 1); b._kids.push(this); } });
  [used, old, live, 'my_own_clip.mov'].forEach((nm) => bin._kids.push(withPath(nm)));
  let r = pp.call('amh_unusedStyledItems()');
  assert.ok(r.ok && r.complete, JSON.stringify(r));
  assert.deepStrictEqual(r.items.map((x) => x.name), [old], 'only our unused caption file (not the used one, the live one or a clip of the editor)');
  assert.strictEqual(r.items[0].path, 'C:/caps/' + old);
  // asked to drop the used one too: it is checked again and kept
  const d = pp.call('amh_dropStyledItems(' + J({ names: [old, used, 'my_own_clip.mov'] }) + ')');
  assert.ok(d.ok && d.binDeleted, JSON.stringify(d));
  assert.deepStrictEqual(d.dropped.map((x) => x.name), [old]);
  assert.deepStrictEqual(bin._kids.map((x) => x.name).sort(), [live, 'my_own_clip.mov', used].sort(), 'only the old one left the project');
  assert.ok(!Array.from({ length: root.children.numItems }, (_, i) => root.children[i].name).includes('Amharic Captions - old'), 'the temporary bin is gone');
  // a sequence that cannot be read: nothing is called unused
  const pp2 = makePremiere([[[0, 60]]]);
  pp2.ctx.app.project.rootItem.children[0]._kids.push(withPath(old));
  Object.defineProperty(pp2.ctx.app.project, 'sequences', { get() { return { numSequences: 1, 0: { get videoTracks() { throw new Error('busy'); } } }; } });
  r = pp2.call('amh_unusedStyledItems()');
  assert.ok(r.ok && r.complete === false && r.items.length === 0, 'fail closed: ' + JSON.stringify(r));
});

test('a caption that touches the next one stays on its own track; a real overlap still goes to a free one', () => {
  const me = 'amhstyle_talk__bold_1.mov', next = 'amhstyle_talk__bold_2.mov';
  const mk = () => makePremiere([[[0, 60]], [[9.84, 13.44, me], [13.44, 15.72, next]], []]);
  const go = (pp, a, z) => pp.call('amh_overlayPrepare(' + J({ path: tmp, rangeStart: a, rangeEnd: z, replacePrefix: 'amhstyle_talk__', preferTrack: 2 }) + ')');
  let pp = mk();
  let r = go(pp, 9.826, 13.4401);           // a hair past the next clip's first frame
  assert.ok(r.ok && r.track === 2 && r.replaced === 1 && !r.addedTrack, JSON.stringify(r));
  assert.deepStrictEqual(pp.vt[1].list.map((c) => c.projectItem.name), [next], 'the neighbour is not touched');
  pp = mk();
  r = go(pp, 9.826, 13.6);
  assert.ok(r.ok && r.track === 3, 'overlaps the next caption: ' + JSON.stringify(r));
});

// ── 1.95.123 all captions at once: fewer steps in Premiere ──
// a track that behaves like the real one: a new clip cuts what it lands on, an end can be set
function realTrack(pp, i, noEnd) {
  const t = pp.vt[i], F = 1 / 25, log = { place: 0, remove: 0, end: 0 };
  const mk = (s, e, name, inn) => {
    const c = { start: T(s), _e: e, inPoint: T(inn), projectItem: { name }, components: fxComps(), remove() { log.remove++; t.list.splice(t.list.indexOf(c), 1); } };
    Object.defineProperty(c, 'end', { get: () => T(c._e), set: (v) => { log.end++; if (!noEnd) c._e = Math.floor(v / F + 1e-6) * F; } });
    return c;
  };
  const old = t.list.splice(0).map((c) => mk(c.start.seconds, c.end.seconds, c.projectItem.name, 0));
  t.list.push(...old);
  t.overwriteClip = (item, at) => {
    log.place++;
    const e = at + item._out - item._in;
    for (const c of t.list.slice()) {
      const s0 = c.start.seconds;
      if (s0 >= at - 1e-6 && c._e <= e + 1e-6) t.list.splice(t.list.indexOf(c), 1);
      else if (s0 < at && c._e > at) c._e = at;
      else if (s0 < e && c._e > e) { c.start = T(e); }
    }
    t.list.push(mk(at, e, item.name, item._in)); t.list.sort((x, y) => x.start.seconds - y.start.seconds);
  };
  return log;
}
const OLD = 'amhstyle_talk__old.mov', R2 = (x) => Math.round(x * 100) / 100;
const shape = (pp, i) => pp.vt[i].list.map((c) => [c.projectItem.name === OLD ? 'old' : 'new', R2(c.start.seconds), R2(c.end.seconds), R2(c.inPoint.seconds)]);
const SPR = [[0.24, 1.4], [1.4, 2.6], [4, 5.52], [5.52, 6]];
function all(pp, noEnd, spans) {
  const log = realTrack(pp, 1, noEnd), sp = spans || SPR;
  const prep = pp.call('amh_overlayPrepare(' + J({ path: tmp, rangeStart: 10, rangeEnd: 16.6, replacePrefix: 'amhstyle_talk__', preferTrack: 2, wipeFrom: 10.24, wipeTo: 16.5 }) + ')');
  const r = pp.call('amh_overlaySpans(' + J({ itemName: prep.itemName, track: prep.track, base: 10, spans: sp, check: true, tail: 6.6 }) + ')');
  return { log, prep, r };
}
const WANT = [['new', 10.24, 11.4, 0.24], ['new', 11.4, 12.6, 1.4], ['new', 14, 15.52, 4], ['new', 15.52, 16, 5.52]];
test('1.95.123 all captions again: the same clips, nothing taken off one by one, an end set only before a pause', () => {
  const pp = makePremiere([[[0, 60]], [[10.24, 11.4, OLD], [11.4, 12.6, OLD], [14, 15.52, OLD], [15.52, 16, OLD], [30, 31, OLD]]], { range: 'floor' });
  const { log, prep, r } = all(pp);
  assert.ok(prep.ok && r.ok, JSON.stringify([prep, r]));
  assert.strictEqual(prep.replaced, 4); assert.strictEqual(prep.track, 2);
  assert.deepStrictEqual(shape(pp, 1), WANT.concat([['old', 30, 31, 0]]), 'exact, and the clip after the range stays');
  assert.deepStrictEqual(log, { place: 4, remove: 0, end: 3 });
});
test('1.95.123 Effect Controls the editor set are still kept that way', () => {
  const pp = makePremiere([[[0, 60]], [[10.24, 11.4, OLD], [11.4, 12.6, OLD], [14, 15.52, OLD], [15.52, 16, OLD]]], { range: 'floor' });
  realTrack(pp, 1); fx(pp.vt[1].list[2], 'AE.ADBE Motion', 1).v = 80;
  const prep = pp.call('amh_overlayPrepare(' + J({ path: tmp, rangeStart: 10, rangeEnd: 16.6, replacePrefix: 'amhstyle_talk__', preferTrack: 2, wipeFrom: 10.24, wipeTo: 16.5 }) + ')');
  const r = pp.call('amh_overlaySpans(' + J({ itemName: prep.itemName, track: prep.track, base: 10, spans: SPR, check: true, tail: 6.6 }) + ')');
  assert.ok(r.ok && r.keptLook === 1, JSON.stringify(r));
  assert.deepStrictEqual(pp.vt[1].list.map((c) => fx(c, 'AE.ADBE Motion', 1).v), [100, 100, 80, 100]);
});
test('1.95.123 something else on the caption track, or a caption the editor moved out: taken off one by one as before, nothing lost', () => {
  let pp = makePremiere([[[0, 60]], [[10.24, 11.4, OLD], [13, 13.5, 'title.mov'], [14, 15.52, OLD]], []], { range: 'floor' });
  let x = all(pp);
  assert.ok(x.r.ok, JSON.stringify(x));
  assert.strictEqual(x.log.remove, 2); assert.strictEqual(x.prep.track, 3, 'above the title');
  assert.deepStrictEqual(pp.vt[1].list.map((c) => c.projectItem.name), ['title.mov']);
  pp = makePremiere([[[0, 60]], [[9.6, 10.6, OLD], [14, 15.52, OLD]], []], { range: 'floor' });   // starts before the new file
  x = all(pp);
  assert.strictEqual(x.log.remove, 2, 'none is left standing in front');
});
test('1.95.123 an empty phrase between two captions does not leave the first one standing too long', () => {
  const pp = makePremiere([[[0, 60]], [[10.24, 11.4, OLD]]], { range: 'floor' });
  const { r } = all(pp, false, [[0.24, 1.4], [1.4, 1.4], [4, 5.52]]);
  assert.ok(r.ok && r.placed === 2);
  assert.deepStrictEqual(shape(pp, 1), [WANT[0], ['new', 14, 15.52, 4]]);
});
test('1.95.123 a Premiere that does not take a new end: one clip at a time, the same result', () => {
  const pp = makePremiere([[[0, 60]], [[10.24, 11.4, OLD], [14, 15.52, OLD]]], { range: 'floor' });
  const { r } = all(pp, true);
  assert.ok(r.ok && r.placed === 4, JSON.stringify(r));
  assert.deepStrictEqual(shape(pp, 1), WANT);
});
test('1.95.142 the clips are compared with the plan: right ones stay, a short, long or stray one goes and is asked for again', () => {
  const pp = makePremiere([[[0, 60]], [[10.24, 11.4, OLD]]], { range: 'floor' });
  const { prep, r } = all(pp);
  assert.ok(r.ok);
  const chk = () => pp.call('amh_overlayCheck(' + J({ itemName: prep.itemName, track: prep.track, base: 10, spans: SPR }) + ')');
  assert.deepStrictEqual(chk(), { ok: true, bad: [], removed: 0 });
  const L = pp.vt[1].list;
  L[1]._e = 11.6; L[2]._e = 17;                       // a sliver, and one that stands too long
  assert.deepStrictEqual(chk().bad, [1, 2]);
  assert.strictEqual(L.length, 2, 'the wrong ones are off');
  const again = pp.call('amh_overlaySpans(' + J({ itemName: prep.itemName, track: prep.track, base: 10, spans: [SPR[1], SPR[2]] }) + ')');
  assert.ok(again.ok && again.placed === 2);
  assert.deepStrictEqual(shape(pp, 1), WANT);
  assert.deepStrictEqual(chk().bad, []);
});

console.log('\nALL PASS  (' + passed + ' tests)');
