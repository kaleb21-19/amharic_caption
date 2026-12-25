#!/usr/bin/env node
/*
 * test_host_cleanup.js — ✂ Clean-up cut (1.16.20): the ticked pauses /
 * repeats / hesitations leave the timeline on EVERY track (picture, voice,
 * music, titles stay in sync), always on a COPY of the sequence (the
 * original is never touched), frame-exact, and never on the wrong sequence
 * or a locked track.
 *
 * Run:  node tools/test/test_host_cleanup.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const JSX = path.resolve(__dirname, '..', '..', 'panel', 'jsx');
// READS counts every clip/track Premiere is asked for: each one crosses the
// panel-Premiere bridge, which is what makes a long clean-up slow.
let READS = 0;
const coll = (arr, n) => new Proxy(arr, { get: (t, p) => { if (typeof p === 'string' && /^\d+$/.test(p)) READS++; return p === n ? t.length : t[p]; } });
const r3 = (x) => Math.round(x * 1000) / 1000;

// A fake Premiere: clips on tracks, QE razor, ripple delete (closes the gap on
// THAT track only, like Premiere), move, sequence clone/open.
function makePremiere(spec, opts) {
  opts = opts || {};
  let nextId = 1;
  function mkTrack(clips, locked) {
    const list = [];
    const frozen = list;   // opts.domBlind: the script view never sees new pieces (an old handle)
    const track = { list, get clips() { return coll(opts.domBlind ? frozen.slice(0, frozen._n == null ? frozen.length : frozen._n) : list, 'numItems'); }, isLocked: () => !!locked };
    const add = (s, e, name, media, inS, keys) => {
      const c = {
        name, start: { seconds: s }, end: { seconds: e },
        inPoint: { seconds: inS || 0 },
        get outPoint() { return { seconds: this.inPoint.seconds + this.end.seconds - this.start.seconds }; },
        projectItem: { name, getMediaPath: () => media || '' },
        remove(ripple, align, viaQe) {
          if (opts.domRemoveNoop && !viaQe) return;          // a Premiere that ignores remove()
          const i = list.indexOf(c);
          if (i < 0) return;
          list.splice(i, 1);
          if (ripple && !opts.liftOnly) {
            const len = c.end.seconds - c.start.seconds;
            list.forEach((o) => { if (o.start.seconds >= c.end.seconds - 1e-6) { o.start.seconds -= len; o.end.seconds -= len; } });
          }
        },
        move(t) { c.start.seconds += t.seconds; c.end.seconds += t.seconds; },
      };
      if (opts.noTrim) {          // a Premiere that ignores a new end time
        const endObj = c.end;
        Object.defineProperty(c, 'end', { get: () => endObj, set: () => {}, enumerable: true });
      }
      if (opts.volume) {
        // Volume > Level (1.94.23 smooth joins): keys at source times, like Premiere
        const lv = { displayName: 'Level', tv: !!keys, keys: keys ? keys.map((k) => k.slice()) : [], v: opts.volume,
          isTimeVarying() { return this.tv; }, getValue() { return this.v; },
          setTimeVarying(b) { this.tv = b; if (!b) this.keys = []; },
          addKey(t) { if (!this.keys.some((k) => Math.abs(k[0] - t) < 1e-9)) this.keys.push([t, this.v]); this.keys.sort((x, y) => x[0] - y[0]); },
          setValueAtKey(t, v) { this.keys.find((k) => Math.abs(k[0] - t) < 1e-9)[1] = v; },
          getValueAtTime(t) {
            const k = this.keys; if (!k.length) return this.v;
            if (t <= k[0][0]) return k[0][1];
            for (let i = 1; i < k.length; i++) if (t <= k[i][0]) return k[i - 1][1] + (k[i][1] - k[i - 1][1]) * (t - k[i - 1][0]) / (k[i][0] - k[i - 1][0]);
            return k[k.length - 1][1];
          } };
        c.level = lv;
        c.components = coll([{ displayName: 'Opacity', properties: coll([{ displayName: 'Opacity' }], 'numItems') },
          { displayName: 'Channel Volume', properties: coll([{ displayName: 'Left' }], 'numItems') },
          { displayName: 'Volume', properties: coll([{ displayName: 'Bypass' }, lv], 'numItems') }], 'numItems');
      }
      list.push(c);
      return c;
    };
    clips.forEach((c) => add(c[0], c[1], c[2], c[3]));
    list._n = list.length;
    track.razor = (t) => {
      const c = list.find((o) => o.start.seconds < t - 1e-6 && o.end.seconds > t + 1e-6);
      if (!c) return;
      const end = c.end.seconds;
      c.end.seconds = t;
      // the second piece starts later in the source, and gets a copy of the keys (Premiere does that)
      add(t, end, c.name, c.projectItem.getMediaPath(), c.inPoint.seconds + t - c.start.seconds, c.level && c.level.tv ? c.level.keys : null);
      list.sort((x, y) => x.start.seconds - y.start.seconds);
    };
    track.snap = () => list.map((c) => [r3(c.start.seconds), r3(c.end.seconds), c.name]).sort((x, y) => x[0] - y[0]);
    return track;
  }
  function mkSeq(name, v, a, locked) {
    const vt = v.map((c, i) => mkTrack(c, locked && i === 0));
    const at = a.map((c) => mkTrack(c));
    return {
      name, sequenceID: String(nextId++), spec: { v, a }, pos: 0,
      getPlayerPosition() { return { ticks: String(this.pos) }; },
      setPlayerPosition(t) { this.pos = Number(t); },
      videoTracks: coll(vt, 'numTracks'), audioTracks: coll(at, 'numTracks'), vt, at,
      frameSizeHorizontal: 1920, frameSizeVertical: 1080,
      getSettings: () => ({ videoFrameRate: { seconds: 1 / (opts.fps || 25) }, videoDisplayFormat: 101 }),
      clone() {
        const cp = (tr) => tr.list.map((c) => [c.start.seconds, c.end.seconds, c.name, c.projectItem.getMediaPath()]);
        if (opts.noClone) return false;
        seqs.push(mkSeq(name + ' Copy', vt.map(cp), at.map(cp)));
        return true;
      },
    };
  }
  const seqs = [mkSeq('Interview', spec.v, spec.a, spec.locked)];
  const project = {
    activeSequence: seqs[0],
    sequences: coll(seqs, 'numSequences'),
    openSequence(id) { project.activeSequence = seqs.find((s) => s.sequenceID === String(id)) || project.activeSequence; return true; },
  };
  class Time {
    constructor() { this.seconds = 0; }
    // opts.mixedTimecode: a sequence shown in another rate's timecode (the
    // owner's 24 fps in 30 fps timecode) - Time.getFormatted gives the wrong place
    getFormatted() { return String(opts.mixedTimecode ? this.seconds * 0.8 : this.seconds); }
  }
  const ctx = {
    JSON, Time,
    app: { project, enableQE() {} },
    qe: { project: { getActiveSequence: () => {
      const s = project.activeSequence;
      // QE: razor, and the pieces as Premiere's own timeline sees them (ripple delete)
      const qt = (tr) => ({ razor: (tc) => tr.razor(Number(tc)),
        get numItems() { return tr.list.length; },
        getItemAt: (j) => { const c = tr.list.slice().sort((x, y) => x.start.seconds - y.start.seconds)[j];
          return c && { type: 'Clip', start: { secs: c.start.seconds }, end: { secs: c.end.seconds }, rippleDelete: () => c.remove(true, true, true) }; } });
      const ctiOff = opts.noCti ? undefined : { get timecode() { return String(s.pos / 254016000000); } };
      return { getVideoTrackAt: (i) => qt(s.vt[i]), getAudioTrackAt: (i) => qt(s.at[i]), CTI: ctiOff };
    } } },
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(JSX, 'host.jsx'), 'utf8').replace(/^#include.*$/m, ''), ctx);
  const cut = (cuts, media) => JSON.parse(vm.runInContext('amh_cleanupCut(' + JSON.stringify(JSON.stringify({ cuts, media: media || ['C:/v/interview.mp4'] })) + ')', ctx));
  return { project, seqs, cut, ctx };
}
const VIDEO = 'C:/v/interview.mp4';
const base = () => ({
  v: [[[0, 60, 'interview.mp4', VIDEO]], [[40, 45, 'title']]],      // V2: a title at 40-45 s
  a: [[[0, 60, 'interview.mp4', VIDEO]], [[0, 60, 'music.mp3', 'C:/v/music.mp3']]],
});


// A long podcast: 20 minutes, cuts every few seconds, 4 tracks.
function longEdit(nCuts) {
  const L = 1200;
  const sp = { v: [[[0, L, 'interview.mp4', VIDEO]], [[600, 610, 'title']]],
               a: [[[0, L, 'interview.mp4', VIDEO]], [[0, L, 'music.mp3', 'C:/v/music.mp3']]] };
  const pp = makePremiere(sp);
  const step = (L - 20) / nCuts;
  const cuts = [];
  for (let i = 0; i < nCuts; i++) cuts.push([10 + i * step, 10 + i * step + 0.6]);
  return { pp, cuts };
}
let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  PASS  ' + name); }

test('cuts on a COPY: the original sequence is untouched, the copy is opened and named "- clean"', () => {
  const pp = makePremiere(base());
  const before = JSON.stringify(pp.seqs[0].vt.map((t) => t.snap()).concat(pp.seqs[0].at.map((t) => t.snap())));
  const r = pp.cut([[10, 12], [30, 31]]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(pp.seqs.length, 2);
  assert.strictEqual(pp.project.activeSequence, pp.seqs[1]);
  assert.strictEqual(r.sequence, 'Interview - clean');
  assert.strictEqual(r.original, 'Interview');
  assert.strictEqual(JSON.stringify(pp.seqs[0].vt.map((t) => t.snap()).concat(pp.seqs[0].at.map((t) => t.snap()))), before, 'original unchanged');
  assert.strictEqual(r.removedSeconds, 3);
});

test('every track loses the same time: picture, voice and music stay in sync, no gaps', () => {
  const pp = makePremiere(base());
  pp.cut([[10, 12], [30, 31]]);
  const s = pp.project.activeSequence;
  const cover = (t) => t.snap().filter((c) => c[2] !== 'title');
  for (const t of [s.vt[0], s.at[0], s.at[1]]) {
    const c = cover(t);
    assert.strictEqual(c[0][0], 0);
    for (let i = 1; i < c.length; i++) assert.strictEqual(c[i][0], c[i - 1][1], 'no gap: ' + JSON.stringify(c));
    assert.strictEqual(c[c.length - 1][1], 57, 'ends 3 s earlier');
  }
});

test('a title further on (nothing of its track inside the cut) moves with the cut', () => {
  const pp = makePremiere(base());
  pp.cut([[10, 12], [30, 31]]);
  assert.deepStrictEqual(pp.project.activeSequence.vt[1].snap(), [[37, 42, 'title']]);
});

test('Premiere versions where a delete leaves the gap: everything after is still moved into place', () => {
  const pp = makePremiere(base(), { liftOnly: true });
  pp.cut([[10, 12]]);
  const s = pp.project.activeSequence;
  assert.deepStrictEqual(s.vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
  assert.deepStrictEqual(s.at[1].snap(), [[0, 10, 'music.mp3'], [10, 58, 'music.mp3']]);
  assert.deepStrictEqual(s.vt[1].snap(), [[38, 43, 'title']]);
});

test('frame-exact: cut edges land on frames (25 fps), a cut under 2 frames is skipped', () => {
  const pp = makePremiere(base());
  const r = pp.cut([[1.01, 2.02], [5, 5.05]]);
  assert.strictEqual(r.cuts, 1);
  assert.strictEqual(r.removedSeconds, 0.96);    // 1.04 .. 2.00
  assert.deepStrictEqual(pp.project.activeSequence.vt[0].snap()[0], [0, 1.04, 'interview.mp4']);
});

test('the wrong sequence is open: nothing copied, nothing cut, a clear message', () => {
  const pp = makePremiere(base());
  const r = pp.cut([[10, 12]], ['C:/v/other.mp4']);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /not the one these captions were made from/);
  assert.strictEqual(pp.seqs.length, 1);
});

test('a locked track: nothing copied, says to unlock', () => {
  const sp = base(); sp.locked = true;
  const pp = makePremiere(sp);
  const r = pp.cut([[10, 12]]);
  assert.match(r.error, /locked/);
  assert.strictEqual(pp.seqs.length, 1);
});

test('the copy cannot be made: nothing is cut on the original', () => {
  const pp = makePremiere(base(), { noClone: true });
  const r = pp.cut([[10, 12]]);
  assert.match(r.error, /could not copy/);
  assert.deepStrictEqual(pp.seqs[0].vt[0].snap(), [[0, 60, 'interview.mp4']]);
});

test('captions made from a NESTED sequence: its video counts, the cut works (owner report 1.16.20)', () => {
  const pp = makePremiere({ v: [[[0, 60, 'Nested', '']]], a: [[[0, 60, 'Nested', '']]] });
  const inner = { name: 'Inner', sequenceID: 'in1', videoTracks: [], audioTracks: [] };
  const vclip = { start: { seconds: 0 }, end: { seconds: 60 }, projectItem: { getMediaPath: () => VIDEO } };
  inner.videoTracks = coll([{ clips: coll([vclip], 'numItems') }], 'numTracks');
  inner.audioTracks = coll([], 'numTracks');
  const item = pp.seqs[0].vt[0].list[0].projectItem;
  item.isSequence = () => true;
  inner.projectItem = item;
  pp.seqs.push(inner);
  const r = pp.cut([[10, 12]]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.removedSeconds, 2);
});

test('the same file with other letter case / slashes is the same file', () => {
  const pp = makePremiere(base());
  const r = pp.cut([[10, 12]], ['c:\\V\\Interview.MP4']);
  assert.ok(r.ok, JSON.stringify(r));
});

test('fast on long videos: 200 cuts ask Premiere for few clips (1.16.22: was ~8 million reads)', () => {
  const { pp, cuts } = longEdit(200);
  READS = 0;
  const r = pp.cut(cuts);
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(READS < 30000, 'clip reads: ' + READS);
  // and still right: every track ends at the same, shorter length
  const s = pp.project.activeSequence;
  const ends = [s.vt[0], s.at[0], s.at[1]].map((t) => t.snap().slice(-1)[0][1]);
  assert.ok(ends.every((e) => Math.abs(e - (1200 - r.removedSeconds)) < 0.001), JSON.stringify(ends));
});

test('step by step (progress + Stop in the panel): prepare, then cuts in groups, last group first', () => {
  const { pp, cuts } = longEdit(12);
  const call = (fn, a) => JSON.parse(vm.runInContext(fn + '(' + JSON.stringify(JSON.stringify(a)) + ')', pp.ctx));
  const p = call('amh_cleanupPrepare', { cuts, media: [VIDEO] });
  assert.ok(p.ok && p.list.length === 12 && p.sequenceID, JSON.stringify(p));
  assert.strictEqual(pp.project.activeSequence.vt[0].snap().length, 1, 'prepare copies, cuts nothing');
  const a = call('amh_cleanupSome', { sequenceID: p.sequenceID, fps: p.fps, cuts: p.list.slice(8) });
  const b = call('amh_cleanupSome', { sequenceID: p.sequenceID, fps: p.fps, cuts: p.list.slice(4, 8) });
  assert.ok(a.ok && b.ok);
  // stopped here: the first 4 stay, the copy is still in sync
  const s = pp.project.activeSequence;
  const ends = [s.vt[0], s.at[0], s.at[1]].map((t) => r3(t.snap().slice(-1)[0][1]));
  assert.strictEqual(new Set(ends).size, 1, JSON.stringify(ends));
  assert.strictEqual(ends[0], r3(1200 - a.removedSeconds - b.removedSeconds));
  // the editor opened another sequence meanwhile: nothing is cut there
  pp.project.activeSequence = pp.seqs[0];
  const c = call('amh_cleanupSome', { sequenceID: p.sequenceID, fps: p.fps, cuts: p.list.slice(0, 4) });
  assert.match(c.error, /no longer the open sequence/);
  assert.deepStrictEqual(pp.seqs[0].vt[0].snap(), [[0, 1200, 'interview.mp4']]);
});

test('1.74 several clips: a cut on the transcribed clip cuts there; a cut on another clip is refused, nothing is cut', () => {
  const A = 'C:/v/a.mp4', B = 'C:/v/b.mp4', C = 'C:/v/c.mp4';
  const spec = () => ({ v: [[[0, 10, 'a.mp4', A], [10, 25, 'b.mp4', B], [25, 40, 'c.mp4', C]]],
                        a: [[[0, 10, 'a.mp4', A], [10, 25, 'b.mp4', B], [25, 40, 'c.mp4', C]]] });
  let pp = makePremiere(spec());
  let r = pp.cut([[14, 15]], [B]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(pp.project.activeSequence.vt[0].snap(), [[0, 10, 'a.mp4'], [10, 14, 'b.mp4'], [14, 24, 'b.mp4'], [24, 39, 'c.mp4']]);
  // the captions were made from b.mp4, but the cut would land on a.mp4
  pp = makePremiere(spec());
  r = pp.cut([[4, 5]], [B]);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /0:04\.0-0:05\.0 would remove part of "a\.mp4", not the clip these captions were made from\. Nothing was cut/);
  assert.strictEqual(pp.seqs.length, 1, 'no copy made');
  assert.deepStrictEqual(pp.seqs[0].vt[0].snap(), [[0, 10, 'a.mp4'], [10, 25, 'b.mp4'], [25, 40, 'c.mp4']], 'nothing touched');
  // one of several cuts on the wrong clip: none is made
  pp = makePremiere(spec());
  r = pp.cut([[12, 13], [30, 31]], [B]);
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /"c\.mp4"/);
  // captions from all three (Whole edit): every clip is theirs
  pp = makePremiere(spec());
  r = pp.cut([[4, 5], [30, 31]], [A, B, C]);
  assert.ok(r.ok, JSON.stringify(r));
});

// ── 1.93 ✂ one click = cut, on the open sequence
const nowCut = (pp, a) => JSON.parse(vm.runInContext('amh_textCutNow(' + JSON.stringify(JSON.stringify(a)) + ')', pp.ctx));
test('one-click cut: the OPEN sequence loses the part on every track at once; an untouched copy is kept once', () => {
  const pp = makePremiere(base());
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok, JSON.stringify(r));
  const s = pp.project.activeSequence;
  assert.strictEqual(s, pp.seqs[0], 'the editor stays in their own sequence');
  assert.deepStrictEqual(s.vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
  assert.deepStrictEqual(s.at[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']], 'the sound is cut too');
  assert.deepStrictEqual(s.at[1].snap().slice(-1)[0][1], 58, 'music moves with it');
  assert.deepStrictEqual(s.vt[1].snap(), [[38, 43, 'title']], 'a title later on moves with the cut');
  assert.strictEqual(r.kept, 'Interview - before text edit');
  const keep = pp.seqs.find((q) => q.name === 'Interview - before text edit');
  assert.ok(keep && keep.vt[0].snap().length === 1 && keep.vt[0].snap()[0][1] === 60, 'the copy is untouched');
  assert.strictEqual(r.removedSeconds, 2);
  const r2 = nowCut(pp, { cuts: [[20, 21]], media: [VIDEO] });
  assert.ok(r2.ok && !r2.kept, 'the copy is made once');
  assert.strictEqual(pp.seqs.length, 2);
  assert.strictEqual(s.vt[0].snap().slice(-1)[0][1], 57);
});
test('one-click cut: wrong sequence, a locked track, or under 2 frames: nothing cut, no copy', () => {
  let pp = makePremiere(base());
  let r = nowCut(pp, { cuts: [[10, 12]], media: ['C:/v/other.mp4'] });
  assert.match(r.error, /not the one these captions were made from/);
  assert.strictEqual(pp.seqs.length, 1);
  assert.strictEqual(pp.seqs[0].vt[0].snap().length, 1);
  pp = makePremiere(Object.assign(base(), { locked: true }));
  r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.match(r.error, /locked/);
  assert.strictEqual(pp.seqs.length, 1);
  pp = makePremiere(base());
  r = nowCut(pp, { cuts: [[10, 10.03]], media: [VIDEO] });
  assert.match(r.error, /Too short/);
});

test('1.93.1 Premiere ignores remove(): the piece still goes (its own ripple delete), the cut is real', () => {
  const pp = makePremiere(base(), { domRemoveNoop: true });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok, JSON.stringify(r));
  const s = pp.seqs[0];
  assert.deepStrictEqual(s.vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
  assert.deepStrictEqual(s.at[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
});
test('1.93.1 the script view does not see the razor pieces: Premiere own view finds and removes them', () => {
  const pp = makePremiere(base(), { domBlind: true });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(pp.seqs[0].at[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
});
test('1.93.1 a piece that cannot be removed at all: says so (never "cut"), and nothing slides over it', () => {
  const pp = makePremiere(base(), { domRemoveNoop: true });
  pp.ctx.qe.project.getActiveSequence = () => ({ getVideoTrackAt: (i) => ({ razor: (tc) => pp.seqs[0].vt[i].razor(Number(tc)) }),
    getAudioTrackAt: (i) => ({ razor: (tc) => pp.seqs[0].at[i].razor(Number(tc)) }) });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.match(r.error, /kept the piece between them/);
  assert.deepStrictEqual(pp.seqs[0].vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 12, 'interview.mp4'], [12, 60, 'interview.mp4']]);
});

test('1.93.2 timecode shown in another rate (24 fps as 30 fps timecode): Premiere own timecode is used, the cut lands right', () => {
  const pp = makePremiere(base(), { mixedTimecode: true });
  pp.seqs[0].pos = 5 * 254016000000;
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(pp.seqs[0].vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
  assert.strictEqual(pp.seqs[0].pos, 5 * 254016000000, 'the playhead is put back');
});
test('1.93.2 a Premiere without the QE playhead: the old timecode way still works', () => {
  const pp = makePremiere(base(), { noCti: true });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok, JSON.stringify(r));
});
test('1.93.1 the razor lands somewhere else (nothing between the lines): says so with the times, never "cut"', () => {
  const pp = makePremiere(base());
  const off = (tr) => ({ razor: (tc) => tr.razor(Number(tc) + 30), get numItems() { return tr.list.length; }, getItemAt: () => null });
  pp.ctx.qe.project.getActiveSequence = () => ({ getVideoTrackAt: (i) => off(pp.seqs[0].vt[i]), getAudioTrackAt: (i) => off(pp.seqs[0].at[i]) });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.match(r.error, /did not cut at 10\.00-12\.00 s = 10-12/);
});
test('a clip that STARTS inside the cut (whoosh 11-14, cut 10-12): what is left lands at the cut, the track stays in sync', () => {
  const pp = makePremiere({ v: [[[0, 60, 'interview.mp4', VIDEO]]],
    a: [[[0, 60, 'interview.mp4', VIDEO]], [[11, 14, 'whoosh.wav', 'C:/v/whoosh.wav'], [20, 25, 'whoosh.wav', 'C:/v/whoosh.wav']]] });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok, JSON.stringify(r));
  const s = pp.project.activeSequence;
  assert.deepStrictEqual(s.vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
  assert.deepStrictEqual(s.at[1].snap(), [[10, 12, 'whoosh.wav'], [18, 23, 'whoosh.wav']], 'moved by the cut (2 s), not by the piece (1 s)');
});
test('a clip that ENDS inside the cut, then a gap (clip 5-11, next 20-25, cut 10-12): later clips move by the whole cut', () => {
  const pp = makePremiere({ v: [[[0, 60, 'interview.mp4', VIDEO]]],
    a: [[[0, 60, 'interview.mp4', VIDEO]], [[5, 11, 'sfx.wav', 'C:/v/sfx.wav'], [20, 25, 'sfx2.wav', 'C:/v/sfx2.wav']]] });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(pp.project.activeSequence.at[1].snap(), [[5, 10, 'sfx.wav'], [18, 23, 'sfx2.wav']]);
});

// ── 1.94.23 smooth joins: a 30 ms fade out / in at each cut (Volume > Level keys)
const lvKeys = (c) => c.level.keys.map((k) => [r3(k[0]), r3(k[1])]);
test('smooth joins OFF (the default): no keys anywhere', () => {
  const pp = makePremiere(base(), { volume: 1 });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok && !r.faded, JSON.stringify(r));
  pp.project.activeSequence.at.forEach((t) => t.list.forEach((c) => assert.strictEqual(c.level.tv, false)));
});
test('smooth joins ON: the piece before fades out over its last 30 ms, the piece after fades in, on every audio track', () => {
  const pp = makePremiere(base(), { volume: 1 });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], fade: true });
  assert.ok(r.ok, JSON.stringify(r));
  const s = pp.project.activeSequence;
  const voice = s.at[0].list.slice().sort((x, y) => x.start.seconds - y.start.seconds);
  assert.deepStrictEqual(lvKeys(voice[0]), [[9.97, 1], [10, 0]], 'source 9.97-10.00 fades out');
  assert.deepStrictEqual(lvKeys(voice[1]), [[12, 0], [12.03, 1]], 'source 12.00-12.03 fades in (the piece starts at source 12)');
  assert.ok(r.faded >= 4, 'voice + music both sides: ' + r.faded);
  assert.strictEqual(r.fadeError, '');
});
test('smooth joins: two cuts in one clip both fade (razor copied the first fade keys), and the editor own level is kept', () => {
  const pp = makePremiere(base(), { volume: 0.5 });
  const r = nowCut(pp, { cuts: [[10, 12], [20, 22]], media: [VIDEO], fade: true });
  assert.ok(r.ok, JSON.stringify(r));
  const voice = pp.project.activeSequence.at[0].list.slice().sort((x, y) => x.start.seconds - y.start.seconds);
  assert.strictEqual(voice.length, 3);
  assert.deepStrictEqual(lvKeys(voice[0]).filter((k) => k[0] <= 10), [[9.97, 0.5], [10, 0]], 'keys past a piece end (copied by the razor) are outside it: unheard');
  assert.deepStrictEqual(lvKeys(voice[1]).filter((k) => k[0] >= 12 && k[0] <= 12.03), [[12, 0], [12.03, 0.5]]);
  assert.deepStrictEqual(lvKeys(voice[1]).filter((k) => k[0] >= 19.97 && k[0] <= 20), [[19.97, 0.5], [20, 0]], 'the middle piece fades out too');
  assert.deepStrictEqual(lvKeys(voice[2]).filter((k) => k[0] >= 22), [[22, 0], [22.03, 0.5]]);
});
test('smooth joins: a Premiere without Volume > Level still cuts, and says why there is no fade', () => {
  const pp = makePremiere(base());
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], fade: true });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.faded, 0);
  assert.match(r.fadeError, /no Volume > Level/);
  assert.deepStrictEqual(pp.project.activeSequence.vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
});
test('smooth joins in the step-by-step clean-up too', () => {
  const pp = makePremiere(base(), { volume: 1 });
  const call = (fn, a) => JSON.parse(vm.runInContext(fn + '(' + JSON.stringify(JSON.stringify(a)) + ')', pp.ctx));
  const p = call('amh_cleanupPrepare', { cuts: [[10, 12]], media: [VIDEO] });
  const r = call('amh_cleanupSome', { sequenceID: p.sequenceID, fps: p.fps, cuts: p.list, fade: true });
  assert.ok(r.ok && r.faded >= 2, JSON.stringify(r));
});
test('fade probe (Run diagnostics) reads only: it reports Level and the functions, and adds no key', () => {
  const pp = makePremiere(base(), { volume: 1 });
  const r = JSON.parse(vm.runInContext('amh_fadeProbe()', pp.ctx));
  assert.ok(r.ok && r.fade === 'ready', JSON.stringify(r));
  assert.match(r.api, /setTimeVarying\+ addKey\+ setValueAtKey\+ getValueAtTime\+/);
  assert.match(r.components, /Volume\(Bypass,Level\)/);
  pp.project.activeSequence.at.forEach((t) => t.list.forEach((c) => assert.strictEqual(c.level.tv, false)));
  const none = makePremiere(base());
  assert.strictEqual(JSON.parse(vm.runInContext('amh_fadeProbe()', none.ctx)).fade, 'no Volume > Level');
});


// -- 1.94.27 keep music: a clip that runs across the cut and is not the transcribed sound plays on
const MUSIC = 'C:/v/music.mp3';
const musicSpec = () => ({
  v: [[[0, 60, 'interview.mp4', VIDEO]]],
  a: [[[0, 60, 'interview.mp4', VIDEO]], [[0, 50, 'music.mp3', MUSIC], [52, 53, 'whoosh.wav', 'C:/v/whoosh.wav']]],
});
test('keep music OFF (the default): every track is cut, music too', () => {
  const pp = makePremiere(musicSpec());
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(r.ok && !r.musicKept, JSON.stringify(r));
  assert.deepStrictEqual(pp.project.activeSequence.at[1].snap(), [[0, 10, 'music.mp3'], [10, 48, 'music.mp3'], [50, 51, 'whoosh.wav']]);
});
test('keep music ON: picture and voice are cut; the music is one piece that ends 2 s earlier; the sound after it stays in sync', () => {
  const pp = makePremiere(musicSpec());
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], keepMusic: true });
  assert.ok(r.ok, JSON.stringify(r));
  const s = pp.project.activeSequence;
  assert.deepStrictEqual(s.vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
  assert.deepStrictEqual(s.at[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']], 'the voice is cut');
  assert.deepStrictEqual(s.at[1].snap(), [[0, 48, 'music.mp3'], [50, 51, 'whoosh.wav']], 'music uncut, whoosh moved with the picture');
  assert.strictEqual(r.musicKept, 1);
  assert.strictEqual(r.musicError, '');
});
test('keep music: several cuts, step-by-step clean-up too; music stays one piece', () => {
  const pp = makePremiere(musicSpec());
  const call = (fn, a) => JSON.parse(vm.runInContext(fn + '(' + JSON.stringify(JSON.stringify(a)) + ')', pp.ctx));
  const p = call('amh_cleanupPrepare', { cuts: [[10, 12], [20, 21], [30, 33]], media: [VIDEO] });
  const r = call('amh_cleanupSome', { sequenceID: p.sequenceID, fps: p.fps, cuts: p.list, media: [VIDEO], keepMusic: true });
  assert.ok(r.ok && r.musicKept === 3, JSON.stringify(r));
  const s = pp.project.activeSequence;
  assert.deepStrictEqual(s.at[1].snap(), [[0, 44, 'music.mp3'], [46, 47, 'whoosh.wav']]);
  assert.strictEqual(s.vt[0].snap().slice(-1)[0][1], 54);
});
test('keep music: a sound effect that only partly covers the cut is cut as before (only whole-cut clips play on)', () => {
  const spec = musicSpec();
  spec.a[1] = [[11, 14, 'whoosh.wav', 'C:/v/whoosh.wav']];
  const pp = makePremiere(spec);
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], keepMusic: true });
  assert.ok(r.ok && r.musicKept === 0, JSON.stringify(r));
  assert.deepStrictEqual(pp.project.activeSequence.at[1].snap(), [[10, 12, 'whoosh.wav']], 'cut as before, and in sync (1.94.26)');
});
test('keep music: a Premiere that refuses the shorter end cuts that track the old way, and says so', () => {
  const pp = makePremiere(musicSpec(), { noTrim: true });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], keepMusic: true });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.musicKept, 0);
  assert.match(r.musicError, /did not shorten the music/);
  assert.deepStrictEqual(pp.project.activeSequence.at[1].snap(), [[0, 10, 'music.mp3'], [10, 48, 'music.mp3'], [50, 51, 'whoosh.wav']]);
});
test('keep music + smooth joins: the voice fades at the join, the music gets a fade at its new end only', () => {
  const pp = makePremiere(musicSpec(), { volume: 1 });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], keepMusic: true, fade: true });
  assert.ok(r.ok && r.faded === 2, JSON.stringify(r));
  const m = pp.project.activeSequence.at[1].list.find((c) => c.name === 'music.mp3');
  assert.deepStrictEqual(lvKeys(m), [[47.97, 1], [48, 0]]);
});


// -- 1.94.29 undo a text cut: rebuilt from the untouched copy, the replaced one kept
const uncut = (pp, a) => JSON.parse(vm.runInContext('amh_textUncut(' + JSON.stringify(JSON.stringify(a)) + ')', pp.ctx));
test('undo: two cuts, undo the last - the open sequence (same name) has only the first cut; the replaced one is kept', () => {
  const pp = makePremiere(base());
  const r1 = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  const r2 = nowCut(pp, { cuts: [[18, 20]], media: [VIDEO] });          // 20-22 s of the original
  assert.ok(r1.ok && r2.ok && r1.sequenceID === r2.sequenceID && r1.kept, JSON.stringify([r1, r2]));
  const u = uncut(pp, { sequenceID: r2.sequenceID, keepName: r1.kept, cuts: [[10, 12]], media: [VIDEO] });
  assert.ok(u.ok, JSON.stringify(u));
  const s = pp.project.activeSequence;
  assert.strictEqual(s.name, 'Interview');
  assert.strictEqual(String(s.sequenceID), u.sequenceID);
  assert.notStrictEqual(u.sequenceID, r2.sequenceID, 'a new sequence');
  assert.deepStrictEqual(s.vt[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']], 'only the first cut');
  assert.deepStrictEqual(s.at[0].snap(), [[0, 10, 'interview.mp4'], [10, 58, 'interview.mp4']]);
  assert.strictEqual(u.old, 'Interview - undone 1');
  const old = pp.seqs.find((q) => q.name === 'Interview - undone 1');
  assert.ok(old && old.vt[0].snap().length === 3, 'the replaced sequence is kept as it was');
  const keep = pp.seqs.find((q) => q.name === 'Interview - before text edit');
  assert.deepStrictEqual(keep.vt[0].snap(), [[0, 60, 'interview.mp4']], 'the untouched copy stays untouched');
  // undo again (no cuts left): the open sequence is the original again; names do not clash
  const u2 = uncut(pp, { sequenceID: u.sequenceID, keepName: r1.kept, cuts: [], media: [VIDEO] });
  assert.ok(u2.ok && u2.old === 'Interview - undone 2', JSON.stringify(u2));
  assert.deepStrictEqual(pp.project.activeSequence.vt[0].snap(), [[0, 60, 'interview.mp4']]);
});
test('undo: refused (nothing changed) when another sequence is open or the untouched copy is gone', () => {
  const pp = makePremiere(base());
  const r1 = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO] });
  let u = uncut(pp, { sequenceID: 'nope', keepName: r1.kept, cuts: [] });
  assert.match(u.error, /no longer the open one/);
  pp.seqs.find((q) => q.name === r1.kept).name = 'renamed by the editor';
  const n = pp.seqs.length;
  u = uncut(pp, { sequenceID: r1.sequenceID, keepName: r1.kept, cuts: [] });
  assert.match(u.error, /is gone.*Ctrl\+Z/);
  assert.strictEqual(pp.seqs.length, n, 'nothing copied');
  assert.strictEqual(pp.project.activeSequence.name, 'Interview');
});

test('undo ANY cut (1.94.46): undoing cut 3 of 10 gives exactly the clips of a fresh build without it', () => {
  // ten 1-second cuts in the ORIGINAL times, made one after another (each in the timeline of its moment)
  const orig = [[2, 3], [5, 6], [8, 9], [11, 12], [14, 15], [17, 18], [20, 21], [23, 24], [26, 27], [29, 30]];
  const pp = makePremiere(base());
  let kept = '', sid = '';
  orig.forEach((c, i) => {
    const r = nowCut(pp, { cuts: [[c[0] - i, c[1] - i]], media: [VIDEO] });
    assert.ok(r.ok, JSON.stringify(r));
    if (r.kept) kept = r.kept;
    sid = r.sequenceID;
  });
  const rest = orig.filter((c, i) => i !== 2);
  const u = uncut(pp, { sequenceID: sid, keepName: kept, cuts: rest, media: [VIDEO] });
  assert.ok(u.ok && u.cuts === 9, JSON.stringify(u));
  const fresh = makePremiere(base());
  const f = nowCut(fresh, { cuts: rest, media: [VIDEO] });
  assert.ok(f.ok, JSON.stringify(f));
  const a = pp.project.activeSequence, b = fresh.project.activeSequence;
  assert.deepStrictEqual(a.vt[0].snap(), b.vt[0].snap(), 'the picture clips are those of a fresh build');
  assert.deepStrictEqual(a.at[0].snap(), b.at[0].snap(), 'and the sound');
  assert.strictEqual(a.vt[0].snap().length, 10, '9 cuts = 10 pieces');
  assert.deepStrictEqual(pp.seqs.find((q) => q.name === kept).vt[0].snap(), [[0, 60, 'interview.mp4']], 'the untouched copy stays untouched');
});


// -- 1.94.31 follow Premiere: the playhead, read only
test('follow: amh_playerPos reads the playhead in seconds and changes nothing', () => {
  const pp = makePremiere(base());
  pp.project.activeSequence.pos = 254016000000 * 12.5;
  const before = pp.project.activeSequence.vt[0].snap();
  const r = JSON.parse(vm.runInContext('amh_playerPos()', pp.ctx));
  assert.ok(r.ok && Math.abs(r.t - 12.5) < 1e-6, JSON.stringify(r));
  assert.deepStrictEqual(pp.project.activeSequence.vt[0].snap(), before);
  pp.project.activeSequence = null;
  assert.strictEqual(JSON.parse(vm.runInContext('amh_playerPos()', pp.ctx)).t, null, 'no sequence open: no time, no error');
});

// -- 1.95.110 what is not music is cut together with its picture
const MIC = 'C:/v/lav.wav', BROLL = 'C:/v/broll.mp4';
const srcAt = (track, t) => { const c = track.list.find((o) => o.start.seconds <= t + 1e-6 && o.end.seconds > t + 1e-6); return c ? r3(c.inPoint.seconds + t - c.start.seconds) : null; };
const micSpec = () => ({ v: [[[0, 60, 'interview.mp4', VIDEO]]],
  a: [[[0, 60, 'interview.mp4', VIDEO]], [[0, 60, 'lav.wav', MIC]], [[0, 60, 'music.mp3', MUSIC]]] });
test('a second microphone is cut with the picture (it was left 2 s behind, as if it were music); the music still plays on', () => {
  const pp = makePremiere(micSpec());
  const r = nowCut(pp, { cuts: [[10, 12], [30, 31]], media: [VIDEO], voices: [MIC], keepMusic: true });
  assert.ok(r.ok, JSON.stringify(r));
  const s = pp.project.activeSequence;
  for (const t of [5, 10.5, 20, 28.5, 40, 56]) assert.strictEqual(srcAt(s.at[1], t), srcAt(s.vt[0], t), 'mic and picture show the same moment at ' + t);
  assert.deepStrictEqual(s.at[1].snap(), s.vt[0].snap().map((c) => [c[0], c[1], 'lav.wav']));
  assert.deepStrictEqual(s.at[2].snap(), [[0, 57, 'music.mp3']], 'the music is one piece');
});
test('B-roll with its own sound over a cut: its sound is cut with its picture, nobody has to name it', () => {
  const pp = makePremiere({ v: [[[0, 60, 'interview.mp4', VIDEO]], [[9, 20, 'broll.mp4', BROLL]]],
    a: [[[0, 60, 'interview.mp4', VIDEO]], [[9, 20, 'broll.mp4', BROLL]], [[0, 60, 'music.mp3', MUSIC]]] });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], keepMusic: true });
  assert.ok(r.ok && r.musicKept === 1, JSON.stringify(r));
  const s = pp.project.activeSequence;
  assert.deepStrictEqual(s.at[1].snap(), s.vt[1].snap());
  for (const t of [9.5, 11, 17]) assert.strictEqual(srcAt(s.at[1], t), srcAt(s.vt[1], t));
});
test('a video file used only for its music (no picture on the timeline) still plays on', () => {
  const pp = makePremiere({ v: [[[0, 60, 'interview.mp4', VIDEO]]], a: [[[0, 60, 'interview.mp4', VIDEO]], [[0, 60, 'song.mp4', 'C:/v/song.mp4']]] });
  const r = nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], keepMusic: true });
  assert.ok(r.ok && r.musicKept === 1, JSON.stringify(r));
});
test('amh_cutSounds: the other sounds, with their place in the file; the captions\' own is left out; nothing changes', () => {
  const pp = makePremiere(micSpec());
  nowCut(pp, { cuts: [[10, 12]], media: [VIDEO], voices: [MIC], keepMusic: true });
  const before = JSON.stringify(pp.project.activeSequence.at.map((t) => t.snap()));
  const r = JSON.parse(vm.runInContext('amh_cutSounds(' + JSON.stringify(JSON.stringify({ media: [VIDEO] })) + ')', pp.ctx));
  assert.deepStrictEqual(r.sounds, [{ path: MIC, start: 0, end: 10, ss: 0 }, { path: MIC, start: 10, end: 58, ss: 12 }, { path: MUSIC, start: 0, end: 58, ss: 0 }]);
  assert.strictEqual(JSON.stringify(pp.project.activeSequence.at.map((t) => t.snap())), before);
});
test('clean-up says which cuts Premiere really made: one that it refuses is not counted, and stops there', () => {
  const pp = makePremiere(base());
  const call = (fn, a) => JSON.parse(vm.runInContext(fn + '(' + JSON.stringify(JSON.stringify(a)) + ')', pp.ctx));
  const p = call('amh_cleanupPrepare', { cuts: [[10, 12], [20, 21], [30, 31]], media: [VIDEO] });
  const s = pp.project.activeSequence;
  s.vt.concat(s.at).forEach((t) => { const old = t.razor; t.razor = (x) => { if (x > 25) old(x); }; });   // the razor misses before 25 s
  const r = call('amh_cleanupSome', { sequenceID: p.sequenceID, fps: p.fps, cuts: p.list, media: [VIDEO] });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(r.made, [[30, 31]]);
  assert.strictEqual(r.cuts, 1);
  assert.strictEqual(r.removedSeconds, 1);
  assert.match(r.stopped, /did not cut at 20\.00-21\.00/);
});

console.log('ALL PASS  (' + passed + ' tests)');
