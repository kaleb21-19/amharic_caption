#!/usr/bin/env node
/*
 * test_edit.js — Amharic Captions Studio editor (1.20.0): the edit itself
 * (app/studio_edit_core.js): the magnetic main track (split, trim, delete,
 * move, cut a range), captions that follow the edit and whose fixes go back
 * to the source, and the one-pass export graph.
 *
 * Run:  node tools/test/test_edit.js
 */
'use strict';
const assert = require('assert');
const E = require('../../app/studio_edit_core.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  PASS  ' + name); }
let n = 0;
const id = () => 'c' + (++n);

test('the main track: clips one after another, the second of the file under any edit time', () => {
  const clips = [{ id: 'a', m: 'v', in: 10, out: 14 }, { id: 'b', m: 'v', in: 2, out: 5 }];
  assert.deepStrictEqual(E.layout(clips).map((c) => [c.s, c.e]), [[0, 4], [4, 7]]);
  assert.strictEqual(E.total(clips), 7);
  assert.deepStrictEqual(E.locate(clips, 5).src, 3);
  assert.strictEqual(E.locate(clips, 99).i, 1, 'past the end: the last clip');
  assert.deepStrictEqual(E.sourceToEdit(clips, 'v', 12), [2]);
});

test('split, trim, delete, move — and cut a range out', () => {
  let c = [{ id: 'a', m: 'v', in: 0, out: 10 }];
  c = E.splitAt(c, 4, id());
  assert.deepStrictEqual(c.map((x) => [x.in, x.out]), [[0, 4], [4, 10]]);
  assert.strictEqual(E.splitAt(c, 4, id()), c, 'at a clip edge: nothing');
  c = E.trimClip(c, c[1].id, 'in', 6, 10);
  assert.deepStrictEqual(c.map((x) => [x.in, x.out]), [[0, 4], [6, 10]]);
  assert.strictEqual(E.trimClip(c, c[0].id, 'out', 99, 10)[0].out, 10, 'never past the end of the file');
  assert.strictEqual(E.trimClip(c, c[0].id, 'out', -5, 10)[0].out, 0.1, 'never shorter than 0.1 s');
  // 1.94.99 roll: the cut moves, both clips change, the edit keeps its length
  {
    const r0 = [{ id: 'p', m: 'v', in: 0, out: 4 }, { id: 'q', m: 'w', in: 2, out: 6 }];
    const r1 = E.rollCut(r0, 'p', 1, 10, 10);
    assert.deepStrictEqual(r1.map((x) => [x.in, x.out]), [[0, 5], [3, 6]], 'roll right: a ends later, b starts later');
    assert.strictEqual(E.total(r1), E.total(r0), 'the length stays');
    assert.deepStrictEqual(E.rollCut(r0, 'p', -9, 10, 10).map((x) => [x.in, x.out]), [[0, 2], [0, 6]], 'held by b\'s file start');
    assert.deepStrictEqual(E.rollCut(r0, 'p', 9, 4.5, 10).map((x) => [x.in, x.out]), [[0, 4.5], [2.5, 6]], 'held by a\'s file end');
    assert.strictEqual(E.rollCut(r0, 'q', 1, 10, 10), r0, 'the last clip has no cut after it');
    const r2 = E.rollCut([{ id: 'p', m: 'v', in: 0, out: 4, speed: 2 }, { id: 'q', m: 'w', in: 2, out: 6 }], 'p', 1, 10, 10);
    assert.deepStrictEqual(r2.map((x) => [x.in, x.out]), [[0, 6], [3, 6]], 'a 2x clip uses 2 s of its file per second');
  }
  c = E.moveClip(c, c[1].id, 0);
  assert.deepStrictEqual(c.map((x) => x.in), [6, 0]);
  assert.strictEqual(E.dropIndex(c, c[0].id, 0.5), 0);
  c = E.removeClip(c, c[0].id);
  assert.deepStrictEqual(c.map((x) => [x.in, x.out]), [[0, 4]]);
  const r = E.cutRange([{ id: 'a', m: 'v', in: 0, out: 10 }], 3, 5, id);
  assert.deepStrictEqual(r.map((x) => [x.in, x.out]), [[0, 3], [5, 10]]);
  assert.strictEqual(E.total(r), 8);
  // 1.34: move a range (a sentence dragged in the Script view)
  const one = [{ id: 'a', m: 'v', in: 0, out: 10 }];
  let mv = E.moveRange(one, 6, 8, 2, id);
  assert.deepStrictEqual(mv.map((x) => [x.in, x.out]), [[0, 2], [6, 8], [2, 6], [8, 10]], 'later sentence moved earlier');
  assert.strictEqual(E.total(mv), 10, 'nothing lost');
  mv = E.moveRange(one, 1, 3, 10, id);
  assert.deepStrictEqual(mv.map((x) => [x.in, x.out]), [[0, 1], [3, 10], [1, 3]], 'to the very end');
  mv = E.moveRange(one, 1, 3, 0, id);
  assert.deepStrictEqual(mv.map((x) => [x.in, x.out]), [[1, 3], [0, 1], [3, 10]], 'to the very start');
  assert.strictEqual(E.moveRange(one, 2, 6, 4, id), one, 'into itself: nothing');
  const two = [{ id: 'a', m: 'v', in: 0, out: 4 }, { id: 'b', m: 'w', in: 10, out: 14, speed: 2 }];
  mv = E.moveRange(two, 3, 5, 0, id);           // across two clips, one at 2x
  assert.deepStrictEqual(mv.map((x) => [x.m, x.in, x.out]), [['v', 3, 4], ['w', 10, 12], ['v', 0, 3], ['w', 12, 14]]);
  assert.strictEqual(E.total(mv), E.total(two));
  assert.ok(new Set(mv.map((x) => x.id)).size === mv.length, 'every piece has its own id');
});

const S0 = { v: [
  { text: 'ሰላም ናችሁ', start: 1, end: 2, wt: [[1, 1.4], [1.5, 2]] },
  { text: 'ዛሬ ስለ *ቡና*', start: 3, end: 4.5, doubt: ['ቡና'] },
  { text: 'ታሪክ እናወራለን', start: 6, end: 7 },
] };

test('captions follow the edit: times of the edit, a split caption keeps only its own words', () => {
  const clips = [{ id: 'x', m: 'v', in: 2.9, out: 6.5 }, { id: 'y', m: 'v', in: 0.5, out: 1.45 }];
  const D = E.deriveCaptions(clips, S0);
  assert.deepStrictEqual(D.map((d) => [d.text, d.start, d.end]),
    [['ዛሬ ስለ *ቡና*', 0.1, 1.6], ['ታሪክ', 3.1, 3.464], ['ሰላም', 4.1, 4.5]]);   // a cut caption: its own words' times
  assert.deepStrictEqual(D[0].doubt, ['ቡና'], 'the doubtful mark travels');
  assert.deepStrictEqual(D[2].wt, [[4.1, 4.5]], 'exact word times follow');
  assert.ok(D[1]._part && D[1]._m === 'v');
});

test('nothing changed: the source stays the same (derive -> sync back)', () => {
  const clips = [{ id: 'a', m: 'v', in: 0, out: 10 }];
  const back = E.syncBack(clips, S0, E.deriveCaptions(clips, S0));
  assert.deepStrictEqual(back.v.map((q) => [q.text, q.start, q.end]), S0.v.map((q) => [q.text, q.start, q.end]));
  assert.deepStrictEqual(back.v[0].wt, S0.v[0].wt);
  assert.ok(!('_m' in back.v[0]) && !('_id' in back.v[0]), 'no edit bookkeeping in the source');
});

test('a word fixed in the edit is fixed in the source — and survives deleting / bringing back the clip', () => {
  let clips = [{ id: 'a', m: 'v', in: 0, out: 10 }];
  const D = E.deriveCaptions(clips, S0);
  D[1].text = 'ዛሬ ስለ *ቡና* ታሪክ';           // the editor fixed it
  const S1 = E.syncBack(clips, S0, D);
  assert.strictEqual(S1.v[1].text, 'ዛሬ ስለ *ቡና* ታሪክ');
  clips = E.splitAt(clips, 2.5, id());
  clips = E.removeClip(clips, clips[1].id);    // the part with the fix is gone from the edit…
  const S2 = E.syncBack(clips, S1, E.deriveCaptions(clips, S1));
  assert.strictEqual(S2.v.find((q) => q.start === 3).text, 'ዛሬ ስለ *ቡና* ታሪክ', '…but not from the source');
  clips = E.trimClip(clips, clips[0].id, 'out', 10, 10);   // brought back by trimming
  assert.ok(E.deriveCaptions(clips, S2).some((d) => d.text === 'ዛሬ ስለ *ቡና* ታሪክ'));
});

test('captions deleted, added or regrouped in the edit land in the source; what the edit does not show stays', () => {
  const clips = [{ id: 'a', m: 'v', in: 2.5, out: 5 }];
  const D = E.deriveCaptions(clips, S0);           // only 'ዛሬ ስለ ቡና'
  const S1 = E.syncBack(clips, S0, D.concat([{ text: 'አዲስ', start: 2, end: 2.4 }]));
  assert.deepStrictEqual(S1.v.map((q) => q.text), ['ሰላም ናችሁ', 'ዛሬ ስለ *ቡና*', 'አዲስ', 'ታሪክ እናወራለን']);
  assert.deepStrictEqual([S1.v[2].start, S1.v[2].end], [4.5, 4.9], 'added at the file second it was shown');
  const S2 = E.syncBack(clips, S0, []);            // the shown caption deleted
  assert.deepStrictEqual(S2.v.map((q) => q.text), ['ሰላም ናችሁ', 'ታሪክ እናወራለን']);
});

test('export: the whole edit is one ffmpeg graph (fill the canvas, the clip\'s own size/position, sound joined softly)', () => {
  const media = { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true }, p: { idx: 1, w: 1000, h: 1000, video: true, audio: false } };
  const g = E.editGraph([{ id: 'a', m: 'v', in: 1, out: 3 }, { id: 'b', m: 'p', in: 0, out: 2, scale: 1.2, x: 0.1 }], media, '9:16', 30);
  assert.deepStrictEqual([g.w, g.h, g.duration], [1080, 1920, 4]);
  assert.ok(g.graph.includes('[0:v]trim=start=1:end=3,setpts=PTS-STARTPTS,fps=30,scale=3414:1920'), g.graph.slice(0, 200));
  assert.ok(g.graph.includes('[b0][s0]overlay=-1167:0'), 'centred');
  assert.ok(g.graph.includes('scale=2304:2304') && g.graph.includes('overlay=-504:-192'), 'scale 120 %, moved right 10 %');
  assert.ok(g.graph.includes('anullsrc=r=48000:cl=stereo,atrim=duration=2[a1]'), 'a picture without sound: silence');
  assert.ok(/\[v0\]\[a0\]\[v1\]\[a1\]concat=n=2:v=1:a=1\[v\]\[a\]$/.test(g.graph));
  assert.deepStrictEqual(E.canvasSize('4:5'), { w: 1080, h: 1350 });
});

test('overlay track: free in time; move, trim (start edge moves where the file starts), what is on screen at t', () => {
  let o = [{ id: 'o', m: 'b', in: 2, out: 6, start: 3 }];
  assert.strictEqual(E.ovEnd(o[0]), 7);
  assert.deepStrictEqual(E.ovAt(o, 5).map((x) => x.id), ['o']);
  assert.deepStrictEqual(E.ovAt(o, 7), []);
  o = E.ovMove(o, 'o', -4);
  assert.strictEqual(o[0].start, 0, 'never before the start');
  o = E.ovTrim([{ id: 'o', m: 'b', in: 2, out: 6, start: 3 }], 'o', 'in', 4, 30);
  assert.deepStrictEqual([o[0].start, o[0].in, o[0].out], [4, 3, 6], 'the start edge: later start, later in the file');
  o = E.ovTrim([{ id: 'o', m: 'b', in: 2, out: 6, start: 3 }], 'o', 'in', 0, 30);
  assert.deepStrictEqual([o[0].start, o[0].in], [1, 0], 'not before the file starts');
  o = E.ovTrim([{ id: 'o', m: 'b', in: 2, out: 6, start: 3 }], 'o', 'out', 99, 10);
  assert.strictEqual(o[0].out, 10, 'not past the file');
  o = E.ovTrim([{ id: 'p', m: 'l', in: 0, out: 5, start: 0 }], 'p', 'out', 20);
  assert.strictEqual(o[0].out, 20, 'a photo can show as long as you like');
});

test('export with overlays: drawn above the edit at their time, photos whole, B-roll silent unless raised', () => {
  const media = { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true }, b: { idx: 1, w: 1080, h: 1920, video: true, audio: true },
    l: { idx: 2, w: 400, h: 400, video: true, image: true } };
  const ovl = [{ id: 'o1', m: 'b', in: 2, out: 6, start: 3 }, { id: 'o2', m: 'l', in: 0, out: 12, start: 0, scale: 0.2, opacity: 0.85 }];
  const g = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 12 }], media, '16:9', 30, ovl);
  assert.ok(g.graph.includes('concat=n=1:v=1:a=1[vm][am]'));
  assert.ok(g.graph.includes("[1:v]trim=start=2:end=6,setpts=PTS-STARTPTS+3/TB"), 'B-roll from its own second, at its time');
  assert.ok(g.graph.includes("overlay=0:-1167:enable='between(t,3,7)':eof_action=pass[vo0]"), g.graph);
  assert.ok(g.graph.includes('[2:v]trim=duration=12,setpts=PTS-STARTPTS+0/TB') && g.graph.includes('colorchannelmixer=aa=0.85'), 'the logo: whole length, see-through');
  assert.ok(g.graph.includes('scale=216:216'), 'a photo fits whole (contain) × its size');
  assert.ok(g.graph.includes('[am]anull[a]'), 'B-roll silent');
  const loud = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 12 }], media, '16:9', 30, [Object.assign({}, ovl[0], { volume: 0.5 })]);
  assert.ok(loud.graph.includes('adelay=3000|3000') && loud.graph.includes('amix=inputs=2:duration=first:normalize=0[a]'), 'raised: mixed in at its time');
  assert.ok(!E.editGraph([{ id: 'a', m: 'v', in: 0, out: 12 }], media, '16:9', 30, [{ id: 'z', m: 'b', in: 0, out: 2, start: 30 }]).graph.includes('[vm]'), 'past the end: ignored');
});

test('text track: titles, lower thirds, boxes as libass lines — our fonts, colours, times, animations', () => {
  const items = [
    { text: 'ቡና፦ የኢትዮጵያ ስጦታ', preset: 'title', start: 0.3, in: 0, out: 3, font: 'menbere' },
    { text: 'ዶ/ር መሰረት', sub: 'የቡና ተመራማሪ', preset: 'lower', start: 3.5, in: 0, out: 4 },
    { text: 'ዋጋው {5,000} ብር\nብቻ', preset: 'box', start: 9, in: 0, out: 9, color: '#FFD60A', y: -0.3, anim: 'none' },
    { text: '   ', preset: 'plain', start: 1, in: 0, out: 2 },
  ];
  const a = E.textAss(items, 1920, 1080, 12);
  assert.ok(a.includes('PlayResX: 1920') && a.includes('PlayResY: 1080'));
  assert.ok(a.includes('Dialogue: 0,0:00:00.30,0:00:03.30,T,,0,0,0,,{\\an5\\fnMenbere\\fs92\\c&H00FFFFFF&\\bord5\\shad2\\fad(120,180)\\pos(960,540)'), 'the title: Menbere, big, pops in, centred');
  assert.ok(a.includes('\\fnNoto Sans Ethiopic\\fs54') && a.includes('\\move('), 'the lower third slides in');
  assert.ok(/\\an7\\bord0\\shad0\\c&H0071CC2E&.*\\p1\}m 0 0 l 6 0 6 \d+ 0 \d+\{\\p0\}/.test(a), 'its accent bar is drawn from the top-left');
  assert.ok(a.includes(',B,,0,0,0,,{\\an1\\fnNoto Sans Ethiopic\\fs33\\c&H00CFD6C9&\\b0'), 'its second line: smaller, softer');
  assert.ok(a.includes('0:00:09.00,0:00:12.00,B,'), 'a text past the end stops with the video');
  assert.ok(a.includes('\\c&H000AD6FF&\\pos(960,216)}ዋጋው 5,000 ብር\\Nብቻ'), 'yellow, moved up, braces removed, two lines');
  assert.ok(!a.includes('0:00:01.00,0:00:03.00'), 'an empty text is not drawn');
  assert.deepStrictEqual(E.textAnchor({ preset: 'lower' }, 1080, 1920), { an: 1, x: 65, y: 1382 }, 'a lower third sits higher on a vertical video');
  const g = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 12 }], { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true } }, '16:9', 30, [], { ass: 't.ass' });
  assert.ok(g.graph.endsWith('concat=n=1:v=1:a=1[vx][a];[vx]subtitles=t.ass:fontsdir=fonts,format=yuv420p[v]'), 'drawn over everything in the same pass');
});

test('sound: music with fades, ducked under the voice by a sidechain, clean voice, loudness', () => {
  const media = { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true }, s: { idx: 1, audio: true } };
  const clips = [{ id: 'a', m: 'v', in: 0, out: 12 }];
  const mus = [{ id: 'u', m: 's', in: 5, out: 65, start: 2, volume: 0.4, fadeIn: 1, fadeOut: 3, duck: 0.5 }];
  const g = E.editGraph(clips, media, '16:9', 30, [], { mus, snd: { clean: true, loud: 'web' } }).graph;
  assert.ok(g.includes('concat=n=1:v=1:a=1[v][av]'), 'the voice goes on to the sound chain');
  assert.ok(g.includes('[av]highpass=f=80,afftdn=nr=12:nf=-40[vcl]'), 'clean voice');
  assert.ok(g.includes('[vcl]asplit=2[vmain][vk0]'), 'the voice also drives the ducking');
  assert.ok(g.includes('[1:a]atrim=start=5:end=15,asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=0.4,afade=t=in:d=1,afade=t=out:st=7:d=3,adelay=2000|2000,apad[mu0]'), 'music: cut to the edit, fades, at its time');
  assert.ok(g.includes('[mu0][vk0]sidechaincompress=threshold=0.01:ratio=20:attack=20:release=800:mix=0.5[md0]'), 'ducked by the voice');
  assert.ok(g.endsWith('[vmain][md0]amix=inputs=2:duration=first:normalize=0,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]'), 'mixed, as long as the edit, YouTube loudness');
  const nod = E.editGraph(clips, media, '16:9', 30, [], { mus: [Object.assign({}, mus[0], { duck: 0 })] }).graph;
  assert.ok(!nod.includes('sidechaincompress') && nod.endsWith('[av][md0]amix=inputs=2:duration=first:normalize=0[a]'), 'no ducking: just mixed');
  assert.ok(E.editGraph(clips, media, '16:9', 30, [], { snd: { loud: 'tv' } }).graph.endsWith('[av]loudnorm=I=-23:TP=-1.5:LRA=11,aresample=48000[a]'), 'TV loudness alone');
  assert.ok(E.editGraph(clips, media, '16:9', 30, [], { mus: [Object.assign({}, mus[0], { start: 20 })] }).graph.endsWith('[av]anull[a]'), 'music past the end: ignored');
  // the preview hears the same: fades and ducking while a caption is on
  const sp = [{ start: 6, end: 8 }];
  assert.strictEqual(E.musicGain(mus[0], 2.5, 12, sp), 0.2, 'half way into the fade in');
  assert.strictEqual(E.musicGain(mus[0], 5, 12, sp), 0.4);
  assert.ok(Math.abs(E.musicGain(mus[0], 7, 12, sp) - 0.4 * (1 - 0.375)) < 1e-9, 'ducked while speaking');
  assert.ok(Math.abs(E.musicGain(mus[0], 10.5, 12, sp) - 0.2) < 1e-9, 'fading out at the end of the edit');
  assert.strictEqual(E.musicGain(mus[0], 1, 12, sp), 0, 'before it starts');
});

test('speed: a clip lasts (out-in)/speed, captions keep their words, every change goes back to the file', () => {
  const S = { v: [{ start: 2, end: 4, text: 'ሰላም ለሁሉም', wt: [[2, 3], [3, 4]] }, { start: 6, end: 8, text: 'እንኳን ደህና' }] };
  const clips = [{ id: 'a', m: 'v', in: 0, out: 10, speed: 2 }];
  assert.strictEqual(E.total(clips), 5);
  assert.deepStrictEqual(E.locate(clips, 1.5).src, 3, 'edit 1.5 s = file 3 s at 2x');
  assert.deepStrictEqual(E.sourceToEdit(clips, 'v', 6), [3]);
  const D = E.deriveCaptions(clips, S);
  assert.deepStrictEqual([D[0].start, D[0].end, D[0].wt], [1, 2, [[1, 1.5], [1.5, 2]]], 'times halve, word times too');
  D[1] = Object.assign({}, D[1], { text: 'እንኳን ደህና መጡ' });
  const back = E.syncBack(clips, S, D);
  assert.deepStrictEqual([back.v[1].start, back.v[1].end, back.v[1].text], [6, 8, 'እንኳን ደህና መጡ'], 'a fix lands at the file time');
  assert.deepStrictEqual(E.syncBack(clips, S, E.deriveCaptions(clips, S)), S, 'nothing changed: the same source');
  const sp = E.splitAt(clips, 2.5, 'b');
  assert.deepStrictEqual(sp.map((c) => [c.in, c.out, c.speed]), [[0, 5, 2], [5, 10, 2]], 'split at edit 2.5 = file 5');
  assert.deepStrictEqual(E.atempo(4), ['atempo=2', 'atempo=2']);
  assert.deepStrictEqual(E.atempo(0.25), ['atempo=0.5', 'atempo=0.5']);
  assert.deepStrictEqual(E.atempo(1), []);
  const g = E.editGraph(clips, { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true, dur: 10 } }, '16:9', 30, []).graph;
  assert.ok(g.includes('setpts=(PTS-STARTPTS)/2,fps=30') && g.includes(',atempo=2,') && g.includes(':d=5[b0]'), 'picture and voice at 2x, pitch kept');
});

test('transitions: centred on the cut, from the media past it (or the edge frame held) — the video keeps its length', () => {
  const media = { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true, dur: 30 } };
  const clips = [{ id: 'a', m: 'v', in: 0, out: 6 }, { id: 'b', m: 'v', in: 10, out: 16, tr: { type: 'fade', d: 1 } },
    { id: 'c', m: 'v', in: 0, out: 5, tr: { type: 'fadeblack', d: 0.8 } }, { id: 'd', m: 'v', in: 20, out: 21, tr: { type: 'wipeleft', d: 5 } }];
  assert.deepStrictEqual(clips.map((c, i) => E.trDur(clips, i)), [0, 1, 0.8, 1], 'never longer than the clips around it');
  const g = E.editGraph(clips, media, '16:9', 30, []).graph;
  assert.ok(g.includes('[0:v]trim=start=0:end=6.5,'), 'A plays half the transition past its end');
  assert.ok(g.includes('[0:v]trim=start=9.5:end=16.4,'), 'B starts half before its start');
  assert.ok(g.includes('[0:v]trim=start=0:end=5.5,setpts=PTS-STARTPTS,fps=30,tpad=start_mode=clone:start_duration=0.4,'), 'a file start: the first frame is held');
  assert.ok(g.includes('adelay=400:all=1'), 'and silence under it');
  assert.ok(g.includes('[v0][v1]xfade=transition=fade:duration=1:offset=5.5[jv1]') && g.includes('[a0][a1]acrossfade=d=1:c1=qsin:c2=qsin[ja1]'));
  assert.ok(g.includes('xfade=transition=fadeblack:duration=0.8:offset=11.6[jv2]'), 'offsets add up (cut at 12 s)');
  assert.ok(g.includes('xfade=transition=wipeleft:duration=1:offset=16.5[v]'), 'the last one ends the video (cut at 17 s)');
  const mixed = E.editGraph([clips[0], Object.assign({}, clips[1], { tr: null }), clips[2]], media, '16:9', 30, []).graph;
  assert.ok(mixed.includes('[v0][a0][v1][a1]concat=n=2:v=1:a=1[jc1][ja1];[jc1]settb=1/30[jv1]') && mixed.includes('[jv1][v2]xfade='), 'a plain cut then a transition: same time base for xfade');
  const plain = E.editGraph([clips[0], Object.assign({}, clips[1], { tr: null })], media, '16:9', 30, []).graph;
  assert.ok(plain.includes('concat=n=2:v=1:a=1[v][a]') && !plain.includes('xfade'), 'no transitions: the same graph as before');
});

test('colour: one matrix for the export and the preview; looks; nothing added when neutral', () => {
  assert.strictEqual(E.colorFilter(null), '');
  assert.strictEqual(E.colorFilter(E.LOOKS.none), '');
  const bw = E.colorMatrix(E.LOOKS.bw);
  assert.ok(bw.m.slice(0, 3).every((v, i) => v === bw.m[3 + i] && v === bw.m[6 + i]), 'black and white: every channel the same');
  const warm = E.colorMatrix({ temp: 1 });
  assert.ok(warm.m[0] > 1 && warm.m[8] < 1 && warm.o === 0, 'warm: more red, less blue');
  assert.strictEqual(E.colorMatrix({ contrast: 1.2 }).o, -0.1, 'contrast around the middle');
  assert.strictEqual(E.colorMatrix({ bright: 0.4 }).o, 0.1);
  const f = E.colorFilter({ sat: 0, bright: 0.2 });
  assert.ok(f.startsWith(',colorchannelmixer=rr=0.213:rg=0.715:rb=0.072:') && f.includes("lutrgb=r='clip(val+13,0,255)'"), f);
});

test('export choices: presets, 720p, encoders (graphics card or x264), captions drawn in the same pass, time left', () => {
  assert.deepStrictEqual(E.canvasSize('9:16', 720), { w: 720, h: 1280 });
  assert.deepStrictEqual(E.canvasSize('4:5', 720), { w: 720, h: 900 });
  assert.deepStrictEqual(E.canvasSize('16:9'), { w: 1920, h: 1080 });
  assert.strictEqual(E.presetFor('9:16'), 'shorts');
  assert.strictEqual(E.presetFor('3:2'), 'youtube');
  const x = E.encoderArgs('libx264', 'high', 1080).join(' ');
  assert.ok(x.startsWith('-c:v libx264 -preset veryfast -crf 21 -maxrate 8M -bufsize 16M -pix_fmt yuv420p -c:a aac -b:a 192k'), x);
  assert.ok(/-cq 30 -b:v 0 .*-maxrate 2500k/.test(E.encoderArgs('h264_nvenc', 'small', 720).join(' ')), 'a light file for Telegram');
  assert.ok(E.encoderArgs('h264_videotoolbox', 'high', 1080).join(' ').includes('-b:v 6M'));
  assert.ok(E.encoderArgs('h264_amf', 'master', 1080).join(' ').includes('-qp_i 16 -qp_p 18') && E.encoderArgs('h264_amf', 'master', 1080).includes('320k'));
  const g = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 12 }], { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true } }, '9:16', 30, [], { ass: ['t.ass', 'c.ass'], res: 720 }).graph;
  assert.ok(g.includes('s=720x1280') && g.endsWith('[vx]subtitles=t.ass:fontsdir=fonts,subtitles=c.ass:fontsdir=fonts,format=yuv420p[v]'), 'text, then captions on top, one pass');
  // 1.83 Pro export: a fourth quality, other kinds of file, the size before exporting
  assert.ok(E.encoderArgs('libx264', 'good', 1080).join(' ').includes('-crf 23'), 'good = between high and small');
  const hv = E.encoderArgs('libx264', 'high', 1080, 'hevc').join(' ');
  assert.ok(hv.startsWith('-c:v libx265 -preset fast -crf 23 -maxrate 4.8M -bufsize 9.6M -tag:v hvc1') && hv.includes('-c:a aac'), 'H.265 on the processor, plays on iPhones (hvc1): ' + hv);
  assert.ok(E.encoderArgs('h264_nvenc', 'high', 1080, 'hevc').join(' ').startsWith('-c:v hevc_nvenc'), 'H.265 on the NVIDIA card');
  assert.strictEqual(E.encoderArgs('libx264', 'high', 1080, 'prores').join(' '), '-c:v prores_ks -profile:v 2 -pix_fmt yuv422p10le -c:a pcm_s16le', 'ProRes 422 for editing');
  assert.ok(E.encoderArgs('libx264', 'master', 1080, 'prores').includes('3'), 'best quality = ProRes HQ');
  assert.strictEqual(E.encoderArgs('h264_nvenc', 'high', 1080, 'alpha').join(' '), '-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -an', 'transparent captions: ProRes 4444 with alpha');
  assert.deepStrictEqual(E.encoderArgs('libx264', 'high', 1080, 'wav'), ['-vn', '-c:a', 'pcm_s16le']);
  assert.ok(E.encoderArgs('libx264', 'master', 1080, 'mp3').join(' ') === '-vn -c:a libmp3lame -b:a 320k');
  assert.strictEqual(E.EXPORT_KINDS.prores.ext, '.mov');
  assert.strictEqual(E.EXPORT_KINDS.mp3.ext, '.mp3');
  assert.strictEqual(E.encoderArgs('libx264', 'high', 1080, 'nonsense').join(' '), x, 'an unknown kind = the usual MP4');
  const one = E.sizeEstimate(60, 1080, 'high', 'h264');
  assert.ok(one > 25 && one < 40, 'a minute at 1080p high ≈ 31 MB: ' + one);
  assert.ok(E.sizeEstimate(60, 1080, 'high', 'hevc') < one * 0.7, 'H.265 smaller');
  assert.ok(E.sizeEstimate(60, 2160, 'high', 'h264') > one * 3.5, '4K about four times');
  assert.ok(E.sizeEstimate(60, 1080, 'high', 'prores') > one * 10, 'ProRes is big');
  assert.ok(Math.abs(E.sizeEstimate(60, 1080, 'high', 'wav') - 10.6) < 0.2, 'WAV 10.6 MB a minute');
  // 1.89: never bigger than it was filmed; a ceiling for every quality but Master
  assert.deepStrictEqual([E.autoRes(1080, 720), E.autoRes(1080, 1080), E.autoRes(1080, 2160), E.autoRes(1080, 576), E.autoRes(1080, 0), E.autoRes(720, 1080)], [720, 1080, 1080, 720, 1080, 720]);
  assert.deepStrictEqual([E.rateCap(720), E.rateCap(1080), E.rateCap(1440), E.rateCap(2160), E.rateCap(1080, 60)], [5, 8, 16, 35, 12]);
  assert.ok(E.encoderArgs('libx264', 'high', 720, 'h264', 30).join(' ').includes('-maxrate 5M -bufsize 10M'), 'a vertical 720x1280 is capped by its short side');
  assert.ok(!E.encoderArgs('libx264', 'master', 1080).includes('-maxrate'), 'Master has no ceiling');
  assert.ok(E.encoderArgs('h264_nvenc', 'high', 1080).join(' ').includes('-cq 27 -b:v 0 -spatial_aq 1 -bf 3 -rc-lookahead 20 -maxrate 8M'), 'the graphics card: better settings and the ceiling');
  assert.strictEqual(E.eta(0.01, 5), null, 'no guess at the very start');
  assert.strictEqual(E.eta(0.25, 30), 90);
});

test('fonts (1.28.0, 1.94.81): 31 Amharic fonts, each the same size on screen, and the preview sized exactly like the export', () => {
  assert.strictEqual(Object.keys(E.TFONTS).length, 31);
  const metrics = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'fonts', 'metrics.json'), 'utf8'));
  E.setFontInfo(metrics);
  assert.deepStrictEqual(E.fontInfo('sans'), { scale: 1, css: 1000 / 1362 }, 'Noto Sans: unchanged, a browser px is 0.734 libass sizes');
  assert.strictEqual(E.fontInfo('menbere').scale, 1, 'the first four fonts keep their size');
  assert.ok(E.fontInfo('yebse').scale < 0.8 && E.fontInfo('agbalumo').scale > 1.2, 'big letters drawn smaller, small letters bigger');
  const t = { preset: 'title', font: 'yebse' };
  assert.strictEqual(E.textSize(t, 1920), Math.round(1920 * 0.085 * E.fontInfo('yebse').scale));
  assert.ok(E.textAss([Object.assign({ text: 'ሰላም', start: 0, in: 0, out: 2 }, t)], 1080, 1920, 5).includes('\\fs' + E.textSize(t, 1920) + '\\'), 'the export uses that size');
  assert.deepStrictEqual(E.fontInfo('nope'), E.fontInfo('sans'), 'an unknown font: the default');
  E.setFontInfo(null);
  assert.deepStrictEqual(E.fontInfo('yebse'), { scale: 1, css: 1 }, 'no measurements: plain sizes');
});

// 🔍 Zoom (1.60): the export's ffmpeg expressions = the preview's curves
test('zoom: seven styles, the export expressions draw exactly what the preview shows', () => {
  // ffmpeg's expression language (the part zoomExprs uses) as JavaScript
  const run = (expr, W, H, frame) => {
    const js = expr.replace(/;/g, ',').replace(/\bPI\b/g, 'Math.PI').replace(/\bin\b/g, 'IN').replace(/\bif\(/g, 'IF(');
    const f = new Function('W', 'H', 'IN', 'IF', 'lt', 'gte', 'clip', 'pow', 'sin', 'cos', 'max', 'st', 'ld',
      'const R = []; return (' + js.replace(/\bst\(/g, 'st(R,').replace(/\bld\(/g, 'ld(R,') + ');');
    return f(W, H, frame, (a, b, c) => (a ? b : c), (a, b) => (a < b ? 1 : 0), (a, b) => (a >= b ? 1 : 0),
      (x, a, b) => Math.max(a, Math.min(b, x)), Math.pow, Math.sin, Math.cos, Math.max,
      (R, i, v) => { R[i] = v; return v; }, (R, i) => R[i]);
  };
  assert.deepStrictEqual(Object.keys(E.ZOOM_STYLES), ['push', 'punch', 'creep', 'bounce', 'pulse', 'reveal', 'impact']);
  const W = 1280, H = 720, fps = 30;
  Object.keys(E.ZOOM_STYLES).forEach((style, i) => {
    ['slow', 'normal', 'fast'].forEach((speed) => {
      const zm = [{ id: 'z', start: 0.5, in: 0, out: 1.8, style, amt: 1.35, speed, fx: 0.3 + i * 0.05, fy: 0.6 }];
      const ex = E.zoomExprs(zm, fps);
      for (let n = 0; n < 90; n++) {
        const r = E.zoomRect(zm, n / fps, W, H);
        const x0 = run(ex.x0, W, H, n), y0 = run(ex.y0, W, H, n), x3 = run(ex.x3, W, H, n), y3 = run(ex.y3, W, H, n);
        assert.ok(Math.abs(x0 - r.x) < 0.01 && Math.abs(y0 - r.y) < 0.01 && Math.abs(x3 - (r.x + r.w)) < 0.01 && Math.abs(y3 - (r.y + r.h)) < 0.01,
          style + '/' + speed + ' frame ' + n + ': ' + [x0, y0, x3, y3].join(',') + ' vs ' + JSON.stringify(r));
      }
    });
  });
  // before and after: the whole picture; at the top: the full amount
  const zm = [{ id: 'z', start: 1, in: 0, out: 2, style: 'push', amt: 1.25 }];
  assert.strictEqual(E.zoomRect(zm, 0.5, W, H).z, 1);
  assert.ok(Math.abs(E.zoomRect(zm, 2, W, H).z - 1.25) < 1e-9);
  assert.strictEqual(E.zoomRect(zm, 3.01, W, H).z, 1);
  assert.ok(E.zoomEnv({ start: 0, in: 0, out: 2, style: 'bounce', amt: 1.2 }, 0.4) > 1, 'a bounce overshoots');
  assert.strictEqual(E.zoomEnv({ start: 0, in: 0, out: 2, style: 'reveal', amt: 1.2 }, 0), 1, 'a reveal starts close');
  // the window never leaves the picture, even with the focus at the very edge
  const edge = E.zoomRect([{ start: 0, in: 0, out: 2, style: 'push', amt: 1.5, fx: 0, fy: 1 }], 1, W, H);
  assert.deepStrictEqual([edge.x, Math.round(edge.y + edge.h)], [0, H]);
  // the export: one perspective filter on the main track, before overlays and text
  const g = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 5 }], { v: { idx: 0, video: true, audio: true, w: 1920, h: 1080, dur: 5 } }, '16:9', 30, [],
    { zm: [{ id: 'z', start: 1, in: 0, out: 2, style: 'punch', amt: 1.3 }] }).graph;
  assert.ok(/concat=n=1:v=1:a=1\[vzm\]\[a\];\[vzm\]perspective=x0='st\(0,max\(1,1\+/.test(g) && /interpolation=cubic:eval=frame:enable='between\(t,0\.95,3\.05\)'\[v\]/.test(g), g.slice(0, 300));
  assert.ok(!/perspective/.test(E.editGraph([{ id: 'a', m: 'v', in: 0, out: 5 }], { v: { idx: 0, video: true, audio: true, w: 1920, h: 1080, dur: 5 } }, '16:9', 30, [], {}).graph), 'no zoom: no filter');
});

// 🎞 B-roll (1.61): layouts, slides and motion — the export = the preview
test('B-roll looks: layouts, slides in / out, motion; old overlays unchanged', () => {
  const W = 1920, H = 1080, m = { w: 800, h: 1000, image: true };
  const evalX = (expr, t) => Function('t', 'clip', 'pow', 'return (' + expr + ');')(t, (x, a, b) => Math.max(a, Math.min(b, x)), Math.pow);
  ['full', 'whole', 'blur', 'pip', 'top', 'bottom'].forEach((layout) => {
    E.OV_ANIMS.forEach((ain) => E.OV_ANIMS.forEach((aout) => {
      const o = { id: 'x', m: 'p', start: 2, in: 0, out: 3, layout, ain, aout, ad: 0.4, corner: 'bl' };
      const box = E.ovBox(o, m, W, H);
      const pos = E.ovPos(o, box, W, H);
      for (let t = 2; t < 5; t += 0.05) {
        const a = E.ovAnim(o, t, box, W, H);
        const x = evalX(pos.x, t), y = evalX(pos.y, t);
        assert.ok(Math.abs(x - (box.x - box.b + a.dx)) < 0.01 && Math.abs(y - (box.y - box.b + a.dy)) < 0.01, layout + ' ' + ain + '/' + aout + ' t=' + t);
      }
    }));
  });
  // where things sit
  assert.deepStrictEqual(E.ovBox({ layout: 'full' }, m, W, H), { x: 0, y: 0, w: W, h: H, fit: 'cover', b: 0 });
  assert.deepStrictEqual(E.ovBox({ layout: 'bottom' }, m, W, H), { x: 0, y: 540, w: W, h: 540, fit: 'cover', b: 0 });
  const pip = E.ovBox({ layout: 'pip', corner: 'tr', size: 0.38 }, m, W, H);
  assert.ok(pip.x + pip.w + pip.b <= W && pip.y - pip.b >= 0 && pip.b > 0 && pip.w % 2 === 0 && pip.h % 2 === 0, JSON.stringify(pip));
  // fade: 0 at the start, full in the middle, 0 at the very end
  const f = { start: 1, in: 0, out: 2, layout: 'full', ain: 'fade', aout: 'fade', ad: 0.4 };
  const bx = E.ovBox(f, m, W, H);
  assert.strictEqual(E.ovAnim(f, 1, bx, W, H).a, 0);
  assert.strictEqual(E.ovAnim(f, 2, bx, W, H).a, 1);
  assert.ok(E.ovAnim(f, 2.999, bx, W, H).a < 0.01);
  // motion: never under 1 (ffmpeg refuses 0.9999999), zooms in / out / pans
  ['in', 'out', 'pan'].forEach((mot) => { for (let t = 1; t <= 3; t += 0.01) assert.ok(E.ovAnim(Object.assign({}, f, { mot }), t, bx, W, H).z >= 1); });
  assert.ok(/max\(1,1\.15-0\.15\*/.test(E.ovChain(Object.assign({}, f, { mot: 'out' }), m, W, H, 30, 0).steps.join(',')));
  // an old overlay (no look) exports exactly as before
  const media = { v: { idx: 0, video: true, audio: true, w: 1920, h: 1080, dur: 5 }, p: { idx: 1, image: true, w: 800, h: 1000 } };
  const g = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 5 }], media, '16:9', 30, [{ id: 'o', m: 'p', start: 1, in: 0, out: 2, volume: 0 }], {}).graph;
  assert.ok(/\[1:v\]trim=duration=2,setpts=PTS-STARTPTS\+1\/TB,fps=30,scale=\d+:\d+,setsar=1,format=yuva420p\[o0\]/.test(g), g);
  const g2 = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 5 }], media, '16:9', 30, [Object.assign({ id: 'o', m: 'p', volume: 0 }, f, { layout: 'blur', mot: 'in' })], {}).graph;
  assert.ok(/split=2\[ob0\]\[of0\]/.test(g2) && /boxblur/.test(g2) && /fade=t=in:st=1:d=0\.4:alpha=1/.test(g2) && /perspective=/.test(g2), g2);
});

// 🇪🇹 Templates (1.62): every template draws; the libass maths = the preview's
test('templates: all draw, animate like libass, follow their settings', () => {
  const ids = Object.keys(E.TEMPLATES);
  assert.ok(ids.length >= 25 && Object.keys(E.HOLIDAYS).length >= 7);
  ids.forEach((id) => {
    ['16:9', '9:16'].forEach((fmt) => {
      const { w: W, h: H } = E.canvasSize(fmt);
      const T = E.tplLayers({ tpl: id, start: 0, in: 0, out: 4 }, W, H);
      assert.ok(T.layers.length >= 1, id);
      T.layers.forEach((l) => assert.ok(isFinite(l.x) && isFinite(l.y) && l.off > l.on, id + ' ' + JSON.stringify(l).slice(0, 80)));
      const ass = E.textAss([{ id: 't', tpl: id, start: 1, in: 0, out: 4 }], W, H, 10);
      const lines = ass.split('\n').filter((x) => x.startsWith('Dialogue'));
      assert.strictEqual(lines.length, T.layers.length, id + ': one libass line per layer');
      assert.ok(lines.every((x) => !/NaN|undefined/.test(x)), id);
    });
  });
  // \t progress = ((τ - t0) / (t1 - t0)) ^ accel, like libass; the first value holds before
  const l = { an: [{ p: 'sc', t0: 1, t1: 2, from: 0, to: 100, accel: 0.5 }, { p: 'mv', t0: 0, t1: 1, from: [0, 50], to: [0, 0] }] };
  assert.strictEqual(E.tplState(l, 0.5).sc, 0);
  assert.ok(Math.abs(E.tplState(l, 1.25).sc - 50) < 1e-9, 'accel 0.5 at a quarter = half way');
  assert.deepStrictEqual(E.tplState(l, 0.5).mv, [0, 25], 'a move is linear');
  assert.strictEqual(E.tplState(l, 3).sc, 100);
  // settings: text, colours, size, position, speed, the end
  const a = E.tplLayers({ tpl: 'hook', start: 0, in: 0, out: 3, text: 'ሰላም', accent: '#123456', size: 1.5, fx: 0.2, fy: 0.7, speed: 'slow' }, 1920, 1080);
  const box = a.layers.find((x) => x.kind === 'rect' && x.color === '#123456'), word = a.layers.find((x) => x.text === 'ሰላም');
  assert.ok(box && word, 'the accent box and the words');
  assert.ok(Math.abs(box.x - 384) < 1e-6 && Math.abs(box.y - 756) < 1e-6);
  assert.ok(Math.abs(word.S - 92 * 1.5) < 1e-6, 'size');
  assert.ok(box.an.some((x) => x.p === 'sc' && Math.abs(x.t1 - 0.24 * 1.4) < 1e-9), 'slow = 1.4x the time');
  assert.ok(/\\fad\(0,350\)/.test(E.textAss([{ id: 't', tpl: 'hook', start: 0, in: 0, out: 3 }], 1920, 1080, 10)), 'fades out at the end');
  assert.ok(!/\\fad\(/.test(E.textAss([{ id: 't', tpl: 'hook', start: 0, in: 0, out: 3, end: 'none' }], 1920, 1080, 10)), 'or cuts');
  // holidays: each its own greeting and colours; subscribe: pressed after 1.2 s
  assert.strictEqual(E.tplOf({ tpl: 'holiday', theme: 'timket' }).text, E.HOLIDAYS.timket.text);
  assert.strictEqual(E.tplOf({ tpl: 'holiday', theme: 'genna' }).accent, E.HOLIDAYS.genna.a);
  const sub = E.tplLayers({ tpl: 'subscribe', start: 0, in: 0, out: 3 }, 1920, 1080).layers;
  assert.ok(sub.some((x) => x.color === '#3A3A3A' && Math.abs(x.on - 1.3) < 1e-9) && sub.some((x) => x.color === '#FF0033' && Math.abs(x.off - 1.3) < 1e-9));
  // the editor's text measuring is used by the export too
  E.setMeasure(() => 500);
  assert.strictEqual(E.tplLayers({ tpl: 'hook', start: 0, in: 0, out: 3 }, 1920, 1080).layers.find((x) => x.color === '#FFC857').w, 500 + 72);
  E.setMeasure(null);
});

// 1.94.82 premium templates: kinetic key word, gold gradient, scrims without seams, light sweep
test('templates 1.94.82: kinetic, gold, gradients, sweep', () => {
  ['kinetic', 'gold'].forEach((g) => assert.ok(E.TPL_GROUPS[g] && Object.keys(E.TEMPLATES).filter((id) => E.TEMPLATES[id].g === g).length >= 4, g));
  // "*" marks the key word and never shows; else the longest word
  const P = E.tplOf({ tpl: 'k_stack', text: 'ሀ *ለመ ሐመሠረ' });
  assert.strictEqual(P.text, 'ሀ ለመ ሐመሠረ'); assert.strictEqual(P.key, 1);
  assert.strictEqual(E.tplOf({ tpl: 'k_stack', text: 'ሀ ለመ ሐመሠረ' }).key, 2);
  assert.ok(!/\*/.test(E.tplAss({ tpl: 'k_side', start: 0, in: 0, out: 3, text: 'በ *3 ደቂቃ' }, 1080, 1920, 30).join('')));
  const K = E.tplLayers({ tpl: 'k_stack', start: 0, in: 0, out: 3, text: 'ሀ *ለመ ሐመ', accent: '#FF0000' }, 1080, 1920).layers;
  const key = K.filter((l) => l.text === 'ለመ' && !l.under).pop(), small = K.find((l) => l.text === 'ሀ' && !l.under);
  assert.ok(key.S > small.S * 3 && key.color === '#FF0000', 'the key word is huge, in the accent');
  assert.ok(K.some((l) => l.text === 'ለመ' && l.under && l.oc === '#FF0000'), 'and glows');
  assert.ok(key.an[0].t0 > small.an[0].t0, 'words come in in reading order');
  // gold: the same text in bands, each its own colour, each a fixed clip
  const G = E.tplLayers({ tpl: 'g_title', start: 0, in: 0, out: 3 }, 1080, 1920).layers.filter((l) => l.clipY);
  assert.ok(G.length >= 16 && new Set(G.map((l) => l.color)).size >= 10);
  G.slice(1).forEach((l, i) => assert.strictEqual(l.clipY[0], G[i].clipY[1], 'bands meet exactly'));
  const ga = E.tplAss({ tpl: 'g_title', start: 0, in: 0, out: 3 }, 1080, 1920, 30).filter((x) => x.includes('\\clip(-1080,'));
  assert.strictEqual(ga.length, G.length);
  // the light sweep: a narrow window that crosses the text and is gone at both ends
  const bx = { x0: 0, x1: 100 };
  assert.ok(E.wipeX({ slit: 0.2 }, bx, 0)[1] <= 0 && E.wipeX({ slit: 0.2 }, bx, 1)[0] >= 100);
  assert.deepStrictEqual(E.wipeX({}, bx, 0.5), [0, 50]);
  // scrims: overlapping layers that all run to the dark end (no two edges meet: no seams)
  const sc = E.tplLayers({ tpl: 'minimal', start: 0, in: 0, out: 3 }, 1080, 1920).layers.filter((l) => l.gb);
  assert.ok(sc.length >= 20 && sc.every((l) => l.a > 0 && l.a < 0.5 && l.y + l.h / 2 <= 1920));
  const tops = sc.map((l) => l.y - l.h / 2), bots = sc.map((l) => l.y + l.h / 2);
  assert.ok(bots.every((v) => v === bots[0]) && new Set(tops).size === tops.length, 'each runs to the end');
  // long greetings: two lines inside the frame
  const hol = E.tplLayers({ tpl: 'holiday', start: 0, in: 0, out: 3 }, 1080, 1920).layers.filter((l) => l.kind === 'text' && !l.under && l.S > 40);
  assert.ok(hol.length >= 2 && hol.every((l) => l.x - l.w2 >= 0 && l.x + l.w2 <= 1080));
});

// 📱 Reframe (1.63): a calm camera that follows the face; export = preview
test('reframe: the camera holds, then glides to the face; the export places it the same', () => {
  const m = { w: 1920, h: 1080, video: true, audio: true, dur: 20 };
  const faces = [];
  for (let t = 0; t < 20; t += 0.5) faces.push(t === 3 ? [t] : [t, t < 8 ? 0.25 + (t % 1 ? 0.01 : 0) : 0.75, 0.4, 0.1, 0.15, 0.9]);
  const c = { id: 'a', m: 'v', in: 0, out: 20, rf: { mode: 'face', pace: 'normal' } };
  c.rfk = E.rfTrack(faces, m, c, 1080, 1920, 'normal');
  // small wobbles and a missing frame do not move it; the jump at 8 s glides in 0.6 s
  assert.deepStrictEqual(c.rfk.map((k) => k[0]), [0, 8, 8.6], JSON.stringify(c.rfk));
  const at = (s) => E.rfPlace(m, c, 1080, 1920, s);
  assert.strictEqual(at(2).x, at(7.9).x, 'still while the face stays');
  assert.ok(at(8.3).x < at(2).x && at(8.3).x > at(9).x, 'gliding');
  // the window never shows outside the picture
  [0, 5, 8.3, 15].forEach((s) => { const p = at(s); assert.ok(p.x <= 0 && p.x + p.sw >= 1080 && p.y <= 0 && p.y + p.sh >= 1920, JSON.stringify(p)); });
  // the export's overlay x = the preview's, at every frame (smoothstep glides)
  const ex = E.rfExpr(m, c, 1080, 1920, 0, 0, 1);
  const ev = (e, t) => Function('t', 'clip', 'pow', 'return (' + e + ');')(t, (x, a, b) => Math.max(a, Math.min(b, x)), Math.pow);
  for (let t = 0; t < 20; t += 1 / 30) assert.ok(Math.abs(ev(ex.x, t) - at(t).x) <= 1, 't=' + t + ' ' + ev(ex.x, t) + ' vs ' + at(t).x);
  // fixed framings, no face, off
  assert.strictEqual(E.rfPlace(m, Object.assign({}, c, { rf: { mode: 'left' } }), 1080, 1920, 5).x, 0);
  const right = E.rfPlace(m, Object.assign({}, c, { rf: { mode: 'right' } }), 1080, 1920, 5);
  assert.strictEqual(right.x + right.sw, 1080);
  assert.deepStrictEqual(E.rfTrack([[0], [0.5]], m, c, 1080, 1920), [], 'no face: no path');
  assert.deepStrictEqual(E.rfPlace(m, { id: 'b', in: 0, out: 5 }, 1080, 1920, 1), E.placement(m, { id: 'b', in: 0, out: 5 }, 1080, 1920), 'off: as before');
  // in the export graph
  const g = E.editGraph([Object.assign({}, c, { m: 'v' })], { v: Object.assign({ idx: 0 }, m) }, '9:16', 30, [], {}).graph;
  assert.ok(/overlay='-?[\d.]+\+-?[\d.]+\*\(3\*pow\(clip\(\(t-8\)\/0\.6,0,1\),2\)/.test(g), g.slice(0, 400));
});

// 🔊 Sound effects (1.65): from the edit, overridable, mixed into the export
test('sound effects: come from zooms, B-roll, templates, transitions; mixed at their times', () => {
  const st = { snd: { sfx: true }, clips: [{ id: 'a', m: 'v', in: 0, out: 10 }, { id: 'b', m: 'v', in: 10, out: 20, tr: { type: 'fade', d: 0.5 } }],      // (1.95.28: a dissolve is silent)
    zm: [{ start: 2, in: 0, out: 2, style: 'punch' }, { start: 5, in: 0, out: 2, style: 'push' }, { start: 13, in: 0, out: 1, style: 'impact', sfx: 'none' }],
    ovl: [{ start: 6, in: 0, out: 2, m: 'p', layout: 'full', ain: 'left', aout: 'fade' }, { start: 15, in: 0, out: 2, m: 'p' }],
    txt: [{ start: 1, in: 0, out: 3, tpl: 'subscribe' }, { start: 12, in: 0, out: 3, tpl: 'cinema' }, { start: 17, in: 0, out: 2, tpl: 'hook', sfx: 'ding' }] };
  const ev = E.sfxEvents(st).map((x) => x.name + '@' + x.t);
  assert.deepStrictEqual(ev, ['pop@1', 'swish@1.94', 'click@2.2', 'whoosh@4.82', 'whoosh@5.82', 'riser@10.8', 'ding@17'], JSON.stringify(ev));
  assert.deepStrictEqual(E.sfxEvents(Object.assign({}, st, { snd: {} })), [], 'off: none');
  // 1.67: the editor needs each sound's lead to place the editor's own files (it crashed the export when missing)
  E.SFX.forEach((n) => assert.ok(typeof E.SFX_LEAD[n] === 'number' && E.SFX_LEN[n] > 0, n));
  assert.ok(!ev.some((x) => /^boom/.test(x)), "an item's 'none' wins");
  // the export: the sounds are inputs, delayed to their times, in the final mix
  const media = { v: { idx: 0, video: true, audio: true, w: 1920, h: 1080, dur: 20 } };
  const g = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 10 }], media, '16:9', 30, [], { snd: { sfx: true }, sfx: [{ idx: 1, t: 2.5, vol: 0.56 }, { idx: 2, t: 7, vol: 0.7 }] }).graph;
  assert.ok(/\[1:a\]aresample=48000,aformat=channel_layouts=stereo,volume=0\.56,adelay=2500\|2500,apad\[sx0\]/.test(g), g);
  assert.ok(/\[sx0\]\[sx1\]amix=inputs=3:duration=first/.test(g), 'mixed with the voice, as long as the video');
  // the sound files exist and are short
  const dir = require('path').join(__dirname, '..', '..', 'app', 'sfx');
  E.SFX.forEach((n) => { const st2 = require('fs').statSync(require('path').join(dir, n + '.wav')); assert.ok(st2.size > 1000 && st2.size < 200000, n); });
});

// 🎚 tracks (1.68): hidden / muted tracks leave the export; higher tracks on top
test('tracks: hide / mute leave the export, picture tracks in order, text tracks as layers', () => {
  const st = {
    trk: { ov: [{ hide: true }], tx: [{}, { hide: true }], au: [{ mute: true }] },
    ovl: [{ id: 'a', row: 2, start: 0 }, { id: 'b', row: 0, start: 0 }, { id: 'c', row: 1, start: 0 }, { id: 'd', start: 0 }],
    txt: [{ id: 't1', row: 0 }, { id: 't2', row: 1 }], mus: [{ id: 'm1', row: 0 }, { id: 'm2', row: 1 }],
  };
  const T = E.trackedState(st);
  assert.deepStrictEqual(T.ovl.map((o) => o.id), ['c', 'a'], 'V2 hidden (b and d, row 0); V3 then V4');
  assert.deepStrictEqual(T.txt.map((o) => o.id), ['t1']);
  assert.deepStrictEqual(T.mus.map((o) => o.id), ['m2'], 'A1 muted');
  const ass = E.textAss([{ text: 'ሀ', start: 0, in: 0, out: 2, preset: 'plain', row: 3 }, { tpl: 'hook', start: 0, in: 0, out: 2, row: 2 }], 1920, 1080, 5);
  assert.ok(/Dialogue: 6,/.test(ass) && /Dialogue: 5,/.test(ass) && !/Dialogue: 0,/.test(ass), 'T4 above T3: libass layers by track');
  assert.deepStrictEqual(E.trackedState({}).ovl, [], 'an old project: nothing changes');
});

test('1.70 items follow the video: cuts, a deleted clip, a moved sentence, a trim, a speed', () => {
  const base = [{ id: 'a', m: 'v', in: 0, out: 20 }];
  const item = (iid, start, len, extra) => Object.assign({ id: iid, start, in: 0, out: len }, extra || {});
  const zm = [item('z1', 2, 1), item('z2', 10, 1.2), item('z3', 15, 2), item('z4', 5.5, 1)];
  // ✂ cut 4–8 s: what was after moves 4 s earlier; what was inside is gone
  let c = E.cutRange(base, 4, 8, id);
  let r = E.followClips(base, c, zm);
  assert.deepStrictEqual(r.map((o) => [o.id, o.start, o.out]), [['z1', 2, 1], ['z2', 6, 1.2], ['z3', 11, 2]], 'z4 sat on the cut words');
  assert.strictEqual(r[0], zm[0], 'an item before the cut is not even copied');
  // a cut through the middle of an item: it gets shorter, keeps its start
  const tx = [item('t', 3, 3)];          // 3–6, cut 4–8 removes 4–6
  r = E.followClips(base, c, tx);
  assert.deepStrictEqual(r.map((o) => [o.start, o.out]), [[3, 1]]);
  // an item that starts inside the cut but goes on after: starts at the cut
  r = E.followClips(base, c, [item('b', 7, 3)]);
  assert.deepStrictEqual(r.map((o) => [o.start, o.out]), [[4, 2]]);
  // music: only moved, never removed or shortened
  r = E.followClips(base, c, [item('m', 5, 30, { m: 'song', in: 10, out: 40 })], true);
  assert.deepStrictEqual(r.map((o) => [o.start, o.in, o.out]), [[4, 10, 40]]);
  // many cuts at once (Clean up), last first — the same as one by one
  c = E.cutRange(E.cutRange(base, 12, 13, id), 1, 2, id);
  r = E.followClips(base, c, [item('z', 14, 1)]);
  assert.deepStrictEqual(r.map((o) => o.start), [12]);
  // delete a whole clip: the next clip's items move up
  const two = [{ id: 'p', m: 'v', in: 0, out: 5 }, { id: 'q', m: 'w', in: 0, out: 5 }];
  r = E.followClips(two, E.removeClip(two, 'p'), [item('o1', 6, 2, { m: 'pic' }), item('o2', 1, 2, { m: 'pic' })]);
  assert.deepStrictEqual(r.map((o) => [o.id, o.start]), [['o1', 1]]);
  // a sentence dragged to the start: its zoom goes with it, the rest moves after
  c = E.moveRange(base, 10, 12, 0, id);
  r = E.followClips(base, c, [item('z', 10.5, 1), item('y', 1, 1)]);
  assert.deepStrictEqual(r.map((o) => [o.id, o.start, o.out]), [['z', 0.5, 1], ['y', 3, 1]]);
  // clips swapped on the timeline
  r = E.followClips(two, E.moveClip(two, 'q', 0), [item('z', 6, 1)]);
  assert.deepStrictEqual(r.map((o) => o.start), [1]);
  // a trim at the start of the first clip: the words come earlier
  c = E.trimClip(base, 'a', 'in', 3, 20);
  r = E.followClips(base, c, [item('z', 5, 1)]);
  assert.deepStrictEqual(r.map((o) => o.start), [2]);
  // 2× speed on the first of two clips: items on it squeeze, the next ones move up
  c = two.map((x) => (x.id === 'p' ? Object.assign({}, x, { speed: 2 }) : x));
  r = E.followClips(two, c, [item('a1', 2, 2), item('a2', 7, 1)]);
  assert.deepStrictEqual(r.map((o) => [o.start, o.out]), [[1, 1], [4.5, 1]]);
  // the same file twice (a copied clip): an item stays on ITS copy
  const dup = [{ id: 'x1', m: 'v', in: 0, out: 5 }, { id: 'x2', m: 'v', in: 0, out: 5 }, { id: 'x3', m: 'w', in: 0, out: 4 }];
  r = E.followClips(dup, E.removeClip(dup, 'x3').concat([]), [item('k', 6, 1)]);
  assert.deepStrictEqual(r.map((o) => o.start), [6], 'nothing before it changed');
  r = E.followClips(dup, dup.filter((x) => x.id !== 'x1'), [item('k', 6, 1)]);
  assert.deepStrictEqual(r.map((o) => o.start), [1], 'the first copy deleted: the item moves with the second');
  // nothing changed: the same array back
  assert.strictEqual(E.followClips(base, base.slice(), zm), zm);
});

test('1.71 export only the marked part: main track, items clipped, music goes on', () => {
  const st = {
    clips: [{ id: 'a', m: 'v', in: 0, out: 10 }, { id: 'b', m: 'w', in: 5, out: 15 }],
    ovl: [{ id: 'o1', m: 'pic', start: 3, in: 0, out: 4 }, { id: 'o2', m: 'pic', start: 16, in: 0, out: 2 }],
    txt: [{ id: 't', start: 8, in: 0, out: 3 }],
    mus: [{ id: 'm', m: 'song', start: 0, in: 2, out: 40 }],
    zm: [{ id: 'z', start: 1, in: 0, out: 1 }],
  };
  const r = E.rangeState(st, 5, 12);
  assert.strictEqual(E.total(r.clips), 7);
  assert.deepStrictEqual(r.clips.map((c) => [c.m, c.in, c.out]), [['v', 5, 10], ['w', 5, 7]]);
  assert.deepStrictEqual(r.ovl.map((o) => [o.id, o.start, o.in, o.out]), [['o1', 0, 2, 4]], 'the B-roll goes on from its 2nd second; the one after the part is gone');
  assert.deepStrictEqual(r.txt.map((o) => [o.start, o.in, o.out]), [[3, 0, 3]]);
  assert.deepStrictEqual(r.mus.map((o) => [o.start, o.in, o.out]), [[0, 7, 14]], 'the song is where it was at 5 s');
  assert.deepStrictEqual(r.zm, [], 'a zoom before the part');
  assert.strictEqual(E.rangeState(st, 3, 3.05), st, 'too short: the whole edit');
  assert.strictEqual(E.total(E.rangeState(st, 0, 99).clips), 20, 'the whole edit');
});

test('1.72 picture: crop / flip / rotate / straighten — the preview puts every point where the export does', () => {
  const m = { w: 1920, h: 1080, video: true };
  // the export, step by step (crop -> flip -> transpose -> straighten -> scale -> overlay)
  function exportPoint(c, W, H, u, v) {
    const k = E.cropOf(c);
    let w = m.w * (1 - k.l - k.r), h = m.h * (1 - k.t - k.b);
    let x = u - m.w * k.l, y = v - m.h * k.t;
    if (c.flipH) x = w - x;
    if (c.flipV) y = h - y;
    const rot = E.rotOf(c);
    if (rot === 90) { [x, y] = [h - y, x]; [w, h] = [h, w]; }
    else if (rot === 270) { [x, y] = [y, w - x]; [w, h] = [h, w]; }
    else if (rot === 180) { x = w - x; y = h - y; }
    const tl = E.tiltOf(c);
    if (tl) {
      const a = tl * Math.PI / 180, s = E.tiltScale(tl, w, h);
      const X = x - w / 2, Y = y - h / 2;
      x = w / 2 + s * (X * Math.cos(a) - Y * Math.sin(a));
      y = h / 2 + s * (X * Math.sin(a) + Y * Math.cos(a));
    }
    const p = E.placement(m, c, W, H);
    return [p.x + x * p.sw / w, p.y + y * p.sh / h];
  }
  // the preview: the CSS transform of the whole file
  function previewPoint(c, W, H, u, v, k) {
    const p = E.placement(m, c, W, H);
    const css = E.picCss(m, c, p, k);
    let x = u * css.width / m.w, y = v * css.height / m.h;
    if (css.transform) {
      const [ox, oy] = css.origin.split(' ').map(parseFloat);
      const mt = /rotate\(([-\d.]+)deg\) scale\(([-\d.]+),([-\d.]+)\)/.exec(css.transform);
      const a = Number(mt[1]) * Math.PI / 180, sx = Number(mt[2]), sy = Number(mt[3]);
      const X = (x - ox) * sx, Y = (y - oy) * sy;
      x = ox + X * Math.cos(a) - Y * Math.sin(a); y = oy + X * Math.sin(a) + Y * Math.cos(a);
    }
    return [(css.left + x) / k, (css.top + y) / k];
  }
  const cases = [
    {}, { crop: { l: 0.1, t: 0.2, r: 0.3, b: 0.05 } }, { flipH: true }, { flipV: true, flipH: true }, { rot: 90 }, { rot: 270, flipH: true },
    { rot: 180, crop: { l: 0.2, r: 0.1 } }, { tilt: 7 }, { tilt: -12, crop: { t: 0.1, b: 0.2 } }, { rot: 90, tilt: 5, flipV: true, crop: { l: 0.05, t: 0.1, r: 0.2, b: 0 } },
    { rot: 90, scale: 0.6, x: 0.1, y: -0.05, fit: 'contain' },
  ];
  // a point well inside the crop (the straightened edges are zoomed past)
  cases.forEach((c, i) => {
    [[1080, 1920], [1920, 1080]].forEach(([W, H]) => {
      const kk = E.cropOf(c);
      const u = m.w * (kk.l + (1 - kk.l - kk.r) * 0.42), v = m.h * (kk.t + (1 - kk.t - kk.b) * 0.57);
      const a = exportPoint(c, W, H, u, v), b = previewPoint(c, W, H, u, v, 0.37);
      assert.ok(Math.abs(a[0] - b[0]) < 1.5 && Math.abs(a[1] - b[1]) < 1.5, 'case ' + i + ' ' + W + 'x' + H + ': export ' + a.map(Math.round) + ' preview ' + b.map(Math.round));
    });
  });
  // the filters ffmpeg gets
  assert.strictEqual(E.picFilter(m, {}), '');
  assert.strictEqual(E.picFilter(m, { crop: { l: 0.1, t: 0.2, r: 0.3, b: 0.05 }, flipH: true, rot: 90 }), ',crop=1152:810:192:216,hflip,transpose=1');
  assert.ok(/rotate=0\.122:ow=iw:oh=ih:c=black,scale=/.test(E.picFilter(m, { tilt: 7 })));
  // a turned clip fills a tall frame by its new shape
  assert.deepStrictEqual(E.picDims(m, { rot: 90 }), { w: 1080, h: 1920 });
  assert.strictEqual(E.placement(m, { rot: 90 }, 1080, 1920).sw, 1080, 'a phone video recorded sideways, turned: fits 9:16 exactly');
  assert.strictEqual(E.rfOn({ rf: { mode: 'face' }, crop: { l: 0.1 } }), false, 'no face-follow on a cropped clip');
});

test('1.72 speed ramps: one clip -> pieces at their speeds, back to one in a click', () => {
  let n = 0; const id = () => 'p' + (++n);
  const c = { id: 'a', m: 'v', in: 2, out: 10, tr: { type: 'fade', d: 0.5 } };
  const ps = E.rampPieces(c, 'slowmid', id);
  assert.strictEqual(ps.length, E.RAMPS.slowmid.length);
  assert.strictEqual(ps[0].id, 'a', 'the first piece keeps the clip (and its transition)');
  assert.ok(ps[0].tr && !ps[1].tr);
  assert.strictEqual(ps[ps.length - 1].out, 10);
  assert.deepStrictEqual(ps.map((p) => p.speed), E.RAMPS.slowmid);
  ps.forEach((p, i) => { if (i) assert.strictEqual(p.in, ps[i - 1].out, 'no gap, no overlap'); });
  assert.ok(E.total(ps) > 8, 'slow in the middle: longer than before');
  const back = E.unRamp([{ id: 'z', m: 'v', in: 0, out: 1 }].concat(ps), ps[0].ramp.g);
  assert.deepStrictEqual(back.map((x) => [x.id, x.in, x.out, x.speed]), [['z', 0, 1, undefined], ['a', 2, 10, 1]]);
  assert.deepStrictEqual(E.rampPieces({ id: 'b', m: 'v', in: 0, out: 0.1 }, 'slowmid', id).length, 1, 'too short to ramp');
});

test('1.72 crop as seen (turned, flipped) <-> as the file has it', () => {
  const m = { w: 1920, h: 1080 };
  const seen = { l: 0.1, t: 0.2, r: 0.3, b: 0.05 };
  [[0, false, false], [90, false, false], [180, true, false], [270, false, true], [90, true, true]].forEach(([rot, fh, fv]) => {
    const f = E.cropToFile(seen, rot, fh, fv);
    assert.deepStrictEqual(E.cropToView(f, rot, fh, fv), seen, 'back and forth ' + rot + fh + fv);
    // the part kept, as seen, is where the export puts it: same width/height share
    const c = { crop: f, rot, flipH: fh, flipV: fv };
    const d = E.picDims(m, c), full = E.picDims(m, { rot });
    assert.ok(Math.abs(d.w / full.w - (1 - seen.l - seen.r)) < 1e-9 && Math.abs(d.h / full.h - (1 - seen.t - seen.b)) < 1e-9);
  });
  // turned 90° clockwise: what is seen on the left was the file's bottom
  assert.deepStrictEqual(E.cropToFile({ l: 0.25, t: 0, r: 0, b: 0 }, 90, false, false), { l: 0, t: 0, r: 0, b: 0.25 });
});

test('1.84 Start → End: the same curve in the preview and the export; ready motions; no motion = nothing changes', () => {
  assert.strictEqual(E.moOf({}), null, 'no motion');
  assert.strictEqual(E.moOf({ mo: { a: {}, b: {} } }), null, 'both ends as placed = no motion');
  const o = { id: 'o', m: 'p', start: 10, in: 0, out: 4, mo: { a: { x: -0.3, s: 0.5, r: -90 }, b: { x: 0.3, s: 1.5, r: 0 }, ease: 'linear' } };
  assert.deepStrictEqual(E.moAt(o, 10), { x: -0.3, y: 0, s: 0.5, r: -90 }, 'its start');
  const mid = E.moAt(o, 12);
  assert.ok(Math.abs(mid.x) < 1e-9 && Math.abs(mid.s - 1) < 1e-9 && Math.abs(mid.r + 45) < 1e-9, 'half way');
  assert.deepStrictEqual(E.moAt(o, 14), { x: 0.3, y: 0, s: 1.5, r: 0 }, 'its end');
  assert.deepStrictEqual(E.moAt(o, 20), E.moAt(o, 14), 'holds after');
  assert.ok(E.moEase('smooth', 0.25) < 0.25 && E.moEase('out', 0.25) > 0.25 && E.moEase('in', 0.25) < E.moEase('smooth', 0.25), 'the easings');
  const pre = E.moPreset('grow');
  assert.deepStrictEqual(pre.b, { x: 0, y: 0, s: 1, r: 0 }, 'a ready motion ends where it was placed');
  assert.strictEqual(pre.a.s, 0.6);
  Object.keys(E.MO_PRESETS).forEach((k) => assert.ok(E.moOf({ mo: E.moPreset(k) }), k + ' moves'));
  // the export: four corners per frame, the same numbers
  const pf = E.moPerspective(o, 1280, 720, 30, 4, 640, 360);
  assert.ok(pf.startsWith('perspective=sense=destination:eval=frame:x0=') && pf.endsWith(':interpolation=linear'));
  assert.ok(pf.includes('st(0,clip((in/30)/4,0,1));st(1,ld(0))') && pf.includes('st(2,0.5+1*ld(1))') && pf.includes('st(3,(-90+90*ld(1))*PI/180)'), pf.slice(0, 260));
  assert.strictEqual(E.moPerspective({}, 1280, 720, 30, 4, 640, 360), null);
  // while it moves, slides are left out (the export places it once); fades stay
  const W = 1280, H = 720, box = { x: 100, y: 100, w: 320, h: 180, b: 0 };
  const sl = Object.assign({}, o, { ain: 'left', aout: 'fade', ad: 0.5 });
  assert.strictEqual(E.ovAnim(sl, 10.1, box, W, H).dx, 0, 'no slide while it moves');
  assert.ok(E.ovAnim(Object.assign({}, sl, { mo: null }), 10.1, box, W, H).dx < 0, 'the slide is back without motion');
  // in the edit: its own canvas, moved, then placed at its start
  const g = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 20 }], { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true }, p: { idx: 1, w: 800, h: 600, image: true } },
    '16:9', 30, [Object.assign({}, o, { x: 0, y: 0, scale: 0.4 })], { res: 720 }).graph;
  assert.ok(/color=c=black@0\.0:s=1280x720:r=30:d=4,format=yuva444p\[oc0\]/.test(g), 'a transparent canvas the size of the frame');
  assert.ok(g.includes('perspective=sense=destination') && g.includes(',setpts=PTS+10/TB[o0]') && g.includes('[o0]overlay=0:0:'), 'moved, then placed at 10 s');
});

test('1.85 Title studio: 30 animations, outline / shadow / glow, backgrounds, any font — one set of layers for the preview and the export', () => {
  const A = E.TITLE_ANIMS;
  assert.strictEqual(Object.keys(A).length, 30, 'thirty animations');
  const units = { all: 0, word: 0, letter: 0 };
  Object.keys(A).forEach((k) => { units[A[k].unit]++; });
  assert.ok(units.all >= 10 && units.word >= 5 && units.letter >= 10, JSON.stringify(units));
  const base = { tpl: 'studio', start: 2, in: 0, out: 4, text: 'ሰላም ለሁላችሁ', ow: 5, sd: 3, sb: 4 };
  Object.keys(A).concat(['none']).forEach((k) => {
    const it = Object.assign({}, base, { anim: k, sub: 'ሁለተኛ', bg: 'box' });
    const L = E.tplLayers(it, 1920, 1080).layers;
    const ass = E.tplAss(it, 1920, 1080, 30).join('\n');
    assert.ok(L.length >= 3 && !/NaN|undefined|Infinity/.test(ass), k);
  });
  // letter by letter: each letter its own layer (spaces skipped); every
  // outline / shadow first, the letters on top; one step between letters
  const n = Array.from('ሰላምለሁላችሁ').length;
  const L = E.tplLayers(Object.assign({}, base, { anim: 'lpop' }), 1920, 1080).layers;
  assert.strictEqual(L.length, n * 2);
  assert.ok(L.slice(0, n).every((l) => l.under) && L.slice(n).every((l) => !l.under), 'outlines under all the letters');
  assert.ok(L[n + 1].an[0].t0 > L[n].an[0].t0, 'one after the other');
  assert.ok(L[n + 1].x > L[n].x && Math.abs((L[n].x + L[2 * n - 1].x) / 2 - 960) < 60, 'left to right, the line centred');
  // word by word, no outline: one layer per word
  assert.strictEqual(E.tplLayers(Object.assign({}, base, { anim: 'wpop', ow: 0, sd: 0, sb: 0 }), 1920, 1080).layers.length, 2);
  // the export: outline + shadow (its colour, its strength) + softness under, crisp letters over
  const a = E.tplAss(Object.assign({}, base, { anim: 'none', oc: '#00E5FF', shc: '#FF0033', sha: 0.5 }), 1920, 1080, 30);
  assert.strictEqual(a.length, 2);
  assert.ok(a[0].includes('\\3c&H00FFE500&') && a[0].includes('\\4c&H003300FF&') && a[0].includes('\\4a&H80&') && a[0].includes('\\blur4') && a[0].includes('\\bord5') && a[0].includes('\\shad3'), a[0]);
  assert.ok(a[1].includes('\\bord0') && a[1].includes('\\shad0') && !a[1].includes('\\blur'), a[1]);
  // a blur-in animates both
  const b = E.tplAss(Object.assign({}, base, { anim: 'blur' }), 1920, 1080, 30);
  assert.ok(/\\blur26\\t\(0,500,0\.6,\\blur4\)/.test(b[0]) && /\\blur22\\t\(0,500,0\.6,\\blur0\)/.test(b[1]), b.join('\n'));
  const bl = E.tplLayers(Object.assign({}, base, { anim: 'blur' }), 1920, 1080).layers[1];
  assert.strictEqual(E.tplState(bl, 0).bl, 22);
  assert.strictEqual(E.tplState(bl, 1).bl, 0);
  // letter spacing is the line's own (preview and export)
  const sp = E.tplLayers(Object.assign({}, base, { anim: 'none', lsp: 10 }), 1920, 1080).layers[0];
  assert.strictEqual(E.tplState(sp, 1).sp, 10);
  // backgrounds, under the words
  ['box', 'pill', 'mark', 'line'].forEach((bg) => assert.strictEqual(E.tplLayers(Object.assign({}, base, { bg, anim: 'fade' }), 1920, 1080).layers[0].kind, 'rect', bg));
  // a look in one tap; nonsense is kept in range
  assert.strictEqual(E.titleLook('neon').sb, 14);
  assert.strictEqual(E.titleLook('nope'), null);
  const q = E.titleOf({ ow: 99, sd: -3, bg: 'x', anim: 'nope', align: 'z', oc: 'red' });
  assert.deepStrictEqual([q.ow, q.sd, q.bg, q.anim, q.align, q.oc], [16, 0, 'none', 'pop', 'c', '#000000']);
  // any font: a font file's name, sizes and Amharic letters; used by its name
  const fs = require('fs'), path = require('path');
  const buf = fs.readFileSync(path.join(__dirname, '..', 'fonts', 'NotoSansEthiopic-Bold.ttf'));
  assert.deepStrictEqual(E.fontFacts((o, l) => buf.subarray(o, o + l)), { family: 'Noto Sans Ethiopic', style: 'Bold', upm: 1000, em: 1362, ethiopic: true, bold: true });
  assert.strictEqual(E.fontFacts(() => null), null, 'not a font');
  assert.strictEqual(E.fontFacts((o, l) => Buffer.alloc(l)), null, 'zeros');
  E.addFont('u:Test Font', 'Test Font', { upm: 1000, em: 1250 });
  assert.strictEqual(E.fontInfo('u:Test Font').css, 0.8);
  assert.ok(E.tplAss(Object.assign({}, base, { font: 'u:Test Font' }), 1920, 1080, 30)[0].includes('\\fnTest Font'));
  E.addFont('menbere', 'Something else');
  assert.strictEqual(E.TFONTS.menbere, 'Menbere', 'a built-in font cannot be replaced');
  // 1.94.82: the templates people already made get the new look (a soft shadow, the Black weight)
  const hook = E.tplAss({ tpl: 'hook', start: 0, in: 0, out: 3, text: 'ሰላም' }, 1920, 1080, 30).join('\n');
  assert.ok(hook.includes('\\blur') && hook.includes('\\fnNoto Sans Ethiopic Black'));
});

test('1.86 Pro colour: one table for the preview and the export; light, LUT, wheels, curves, HSL; old colours unchanged', () => {
  // nothing set / only the old sliders: the old way, unchanged
  assert.strictEqual(E.gradeOf({}), null);
  assert.strictEqual(E.proOn(Object.assign({ look: 'warm' }, E.LOOKS.warm)), false);
  assert.ok(E.colorFilter(E.LOOKS.warm).startsWith(',colorchannelmixer='), 'old looks keep their filter');
  assert.strictEqual(E.gradeOf({ pro: { exp: 0, curves: { m: [[0, 0], [1, 1]] }, hsl: { red: { h: 0 } } } }), null, 'neutral = off');
  const id = E.gradeFn({});
  assert.deepStrictEqual(id(0.2, 0.5, 0.8), [0.2, 0.5, 0.8]);
  // a pro grade: one table, named by its contents
  const col = { pro: { exp: 0.5, sh: 0.3 } };
  assert.ok(E.proOn(col) && E.colorOn(col));
  assert.strictEqual(E.colorFilter(col), ',lut3d=file=' + E.gradeKey(col) + '.cube:interp=trilinear');
  assert.strictEqual(E.gradeKey({ pro: { exp: 0.5, sh: 0.3 } }), E.gradeKey(col), 'the same grade = the same file');
  assert.notStrictEqual(E.gradeKey({ pro: { exp: 0.6, sh: 0.3 } }), E.gradeKey(col));
  // exposure works in light: +1 stop on middle grey
  const ex = E.gradeFn({ pro: { exp: 1 } })(0.5, 0.5, 0.5)[0];
  assert.ok(Math.abs(ex - 0.686) < 0.003, String(ex));
  // shadows lift the darks more than the brights
  const sh = E.gradeFn({ pro: { sh: 1 } });
  assert.ok(sh(0.3, 0.3, 0.3)[0] - 0.3 > sh(0.85, 0.85, 0.85)[0] - 0.85);
  // the table = the maths at every grid point, and the .cube reads back the same
  const N = 9, L = E.gradeLut(col, N), f = E.gradeFn(col);
  const at = (r, g, b) => L[((b * N + g) * N + r) * 3];
  assert.ok(Math.abs(at(4, 2, 7) - f(4 / 8, 2 / 8, 7 / 8)[0]) < 1e-6);
  const cube = E.parseCube(E.cubeText(col));
  assert.strictEqual(cube.n, E.GRADE_N);
  assert.ok(Math.abs(E.sampleCube(cube, 0.5, 0.5, 0.5)[0] - f(0.5, 0.5, 0.5)[0]) < 1e-5);
  assert.ok(Math.abs(E.sampleCube(cube, 0.37, 0.61, 0.2)[1] - f(0.37, 0.61, 0.2)[1]) < 0.01, 'between grid points: close');
  // .cube files: 3D only, complete
  assert.strictEqual(E.parseCube('LUT_1D_SIZE 2\n0 0 0\n1 1 1'), null);
  assert.strictEqual(E.parseCube('LUT_3D_SIZE 2\n0 0 0\n1 1 1'), null);
  // a LUT at half strength (an inverting LUT: 0.2 -> 0.8, half way = 0.5)
  const inv = ['LUT_3D_SIZE 2'];
  for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) inv.push([1 - r, 1 - g, 1 - b].join(' '));
  E.setLut('inv.cube', E.parseCube(inv.join('\n')));
  assert.ok(Math.abs(E.gradeFn({ pro: { lut: { id: 'inv.cube', mix: 0.5 } } })(0.2, 0.2, 0.2)[0] - 0.5) < 1e-9);
  assert.ok(Math.abs(E.gradeFn({ pro: { lut: { id: 'inv.cube' } } })(0.2, 0.4, 0.9)[2] - 0.1) < 1e-9, 'full strength by default');
  assert.notStrictEqual(E.gradeKey({ pro: { lut: { id: 'missing.cube' } } }), E.gradeKey({ pro: { lut: { id: 'inv.cube' } } }));
  // curves: smooth, through their points, never turning back
  const cf = E.curveFn([[0, 0], [0.25, 0.15], [0.75, 0.85], [1, 1]]);
  assert.ok(Math.abs(cf(0.25) - 0.15) < 1e-9 && cf(0.1) < 0.1 && cf(0.9) > 0.9);
  for (let x = 0; x < 1; x += 0.01) assert.ok(cf(x + 0.01) >= cf(x) - 1e-9, 'monotone');
  const bc = E.gradeFn({ pro: { curves: { b: [[0, 0.2], [1, 1]] } } })(0, 0, 0);
  assert.deepStrictEqual(bc.map((v) => Math.round(v * 100) / 100), [0, 0, 0.2], 'a channel curve moves only its channel');
  // the wheels: shadows to blue push the darks' blue more than the brights'
  const wl = E.gradeFn({ pro: { lift: { x: Math.cos(4 * Math.PI / 3), y: Math.sin(4 * Math.PI / 3), l: 0 } } });
  const d1 = wl(0.1, 0.1, 0.1), d2 = wl(0.9, 0.9, 0.9);
  assert.ok(d1[2] > d1[0] && d1[2] - 0.1 > d2[2] - 0.9, JSON.stringify([d1, d2]));
  assert.deepStrictEqual(E.wheelRgb({ x: 1, y: 0 }).map((v) => Math.round(v * 100) / 100), [1, -0.5, -0.5]);
  // HSL: one colour changes, greys do not
  const hs = E.gradeFn({ pro: { hsl: { red: { s: -1 } } } });
  assert.deepStrictEqual(hs(0.5, 0.5, 0.5), [0.5, 0.5, 0.5]);
  const red = hs(0.9, 0.1, 0.1);
  assert.ok(Math.abs(red[0] - red[1]) < 0.01, 'red without colour');
  const blue = hs(0.1, 0.2, 0.9);
  assert.ok(Math.abs(blue[2] - 0.9) < 0.01 && blue[0] < 0.15, 'blue untouched');
  // the ready looks are all pro grades; the export writes one table per grade
  Object.keys(E.PRO_LOOKS).forEach((k) => { const g = E.gradeFn({ pro: E.PRO_LOOKS[k].pro })(0.4, 0.5, 0.6); assert.ok(E.proOn({ pro: E.PRO_LOOKS[k].pro }) && g.every(Number.isFinite), k); });
  const files = E.gradeFiles([{ col }, { col: { pro: { exp: 0.5, sh: 0.3 } } }, { col: E.LOOKS.warm }, {}]);
  assert.strictEqual(files.length, 1);
  assert.ok(files[0].name === E.gradeKey(col) + '.cube' && /^TITLE .*\nLUT_3D_SIZE 33\n/.test(files[0].text));
  // the edit uses it for the clip
  const g2 = E.editGraph([{ id: 'a', m: 'v', in: 0, out: 5, col }], { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true } }, '16:9', 30, [], { res: 720 }).graph;
  assert.ok(g2.includes(',lut3d=file=' + E.gradeKey(col) + '.cube:interp=trilinear'));
  E.setLut('inv.cube', null);
});

test('1.87 Audio mixer: voice / video / music / effects strips and the master — the same EQ, pan and compressor in the preview and the export', () => {
  // nothing set: the sound graph is exactly as before
  assert.strictEqual(E.mixerOn({}), false);
  assert.strictEqual(E.mixerOn({ mix: { voice: { g: 0, pan: 0 } } }), false, 'all at zero = off');
  const media = { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true }, b: { idx: 1, w: 1280, h: 720, video: true, audio: true }, mu: { idx: 2, audio: true } };
  const clips = [{ id: 'a', m: 'v', in: 0, out: 10 }], ovl = [{ id: 'o', m: 'b', in: 0, out: 3, start: 2, volume: 1 }];
  const opts = (snd) => ({ res: 720, mus: [{ id: 'x', m: 'mu', in: 0, out: 8, start: 0 }], snd, sfx: [{ idx: 3, t: 1, vol: 0.7 }] });
  const old = E.editGraph(clips, media, '16:9', 30, ovl, opts({ loud: 'web' })).graph;
  assert.ok(!/bus_|ovb|vst|alimiter/.test(old), 'no mixer = the old graph');
  // a strip: EQ (shelf / presence / shelf), compressor, pan, fader — in that order
  const S = E.stripOf({ g: -3, lo: 4, mid: -5, hi: 6, comp: 0.5, pan: 0.35 });
  const ch = E.stripChain(S);
  assert.ok(/^lowshelf=f=100:t=s:w=1:g=4,equalizer=f=2500:t=q:w=1:g=-5,highshelf=f=10000:t=s:w=1:g=6,acompressor=.*,pan=stereo\|c0=0\.853\*c0\+0\*c1\|c1=0\.522\*c0\+1\*c1,volume=-3dB$/.test(ch), ch);
  assert.strictEqual(E.stripChain(E.stripOf({ mute: true, g: 5 })), 'volume=0', 'muted = silent');
  assert.strictEqual(E.stripChain(E.stripOf({})), '');
  // the browser's pan law: centre = untouched, hard right = everything right
  assert.deepStrictEqual(E.panGains(0).map((v) => Math.round(v * 1000) / 1000), [1, 0, 0, 1]);
  assert.deepStrictEqual(E.panGains(1).map((v) => Math.round(v * 1000) / 1000), [0, 0, 1, 1]);
  // the compressor: the export adds the browser's own make-up gain
  const c = E.compParams(1);
  assert.ok(Math.abs(c.makeup - (-0.6 * c.thr * (1 - 1 / c.ratio))) < 1e-9 && c.thr === -24 && c.ratio === 4);
  // the whole mix: each kind its own strip, then the master
  const snd = { loud: 'web', mix: { voice: { g: 2, lo: -3 }, video: { g: -6 }, music: { mid: -5 }, sfx: { mute: true }, master: { g: -1, limit: true } } };
  const g = E.editGraph(clips, media, '16:9', 30, ovl, opts(snd)).graph;
  assert.ok(g.includes('[oa0]anull[ovb]') && g.includes('[am]anull[av]'), 'the picture sound is its own strip, not mixed into the voice');
  assert.ok(g.includes('[av]lowshelf=f=100:t=s:w=1:g=-3,volume=2dB[vst]') && g.includes('[vst]asplit=2[vmain][vk0]'), 'the voice strip, then it ducks the music');
  assert.ok(g.includes('[ovb]volume=-6dB[bus_video]') && g.includes('[md0]equalizer=f=2500:t=q:w=1:g=-5[bus_music]') && g.includes('[sx0]volume=0[bus_sfx]'));
  assert.ok(g.includes('[vmain][bus_video][bus_music][bus_sfx]amix=inputs=4:duration=first:normalize=0,volume=-1dB,loudnorm=I=-14') && /alimiter=limit=0\.891:attack=1:release=100:level=false\[a\]$/.test(g.split(';').find((x) => x.endsWith('[a]'))));
  // only the mixer on (no music, no effects, no loudness): still built
  const g2 = E.editGraph(clips, media, '16:9', 30, [], { res: 720, snd: { mix: { voice: { g: -6 } } } }).graph;
  assert.ok(g2.includes('[av]volume=-6dB[vst]') && g2.includes('[vst]anull[a]'), g2);
  // solo is for listening: the export plays every strip that is not muted
  const g3 = E.editGraph(clips, media, '16:9', 30, ovl, opts({ mix: { music: { solo: true, g: 1 } } })).graph;
  assert.ok(g3.includes('[vmain]') || g3.includes('[av]'), 'the voice is still there');
  assert.ok(!/volume=0(?![.\d])/.test(g3), 'nothing silenced by a solo');
  // presets are EQ + compressor settings within range
  Object.keys(E.MIX_PRESETS).forEach((k) => { const v = E.MIX_PRESETS[k].v; assert.deepStrictEqual(E.stripOf(v).lo, v.lo, k); });
});

test('1.88 editor first: the free version\'s small tag on an export without captions (the same place and size as the caption styles\' tag)', () => {
  const a = E.textAss([], 1920, 1080, 12, { tag: true });
  const line = a.split('\n').find((x) => x.includes('Amharic Captions Pro'));
  assert.ok(line && line.startsWith('Dialogue: 99,0:00:00.00,0:00:12.00,T,') && line.includes('\\an9\\pos(1862,32)\\fs30'), line);
  assert.ok(!E.textAss([], 1920, 1080, 12).includes('Amharic Captions Pro'), 'licensed: none');
  assert.ok(!E.textAss([], 1920, 1080, 12, { tag: false }).includes('Amharic Captions Pro'));
});

// ffmpeg 8.1 -i, as it prints them (the bundled ffmpeg; S1 test clips)
const FF_PHONE = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'phone_rot.mp4':
  Duration: 00:00:20.00, start: 0.000000, bitrate: 2335 kb/s
  Stream #0:0[0x1](eng): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 1024x576 [SAR 1:1 DAR 16:9], 2200 kb/s, 24 fps, 24 tbr, 12288 tbn (default)
      Metadata:
        handler_name    : VideoHandler
    Side data:
      Display Matrix: rotation of 90.00 degrees
  Stream #0:1[0x2](eng): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 129 kb/s (default)`;
const FF_WIDE = `  Duration: 00:00:20.00, start: 0.000000, bitrate: 2335 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1280x720 [SAR 1:1 DAR 16:9], 30 fps (default)
  Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo, fltp (default)`;

test('1.94.56 S1: a phone video is shown turned - its size as seen, not as stored', () => {
  assert.deepStrictEqual(E.videoShape(FF_PHONE), { w: 576, h: 1024, rot: 90 });
  assert.deepStrictEqual(E.videoShape(FF_PHONE.replace('rotation of 90.00', 'rotation of -90.00')), { w: 576, h: 1024, rot: 270 });
  // older ffmpeg wording, and the old "rotate" tag
  assert.deepStrictEqual(E.videoShape(FF_PHONE.replace('Display Matrix: rotation of 90.00 degrees', 'displaymatrix: rotation of -90.00 degrees')).w, 576);
  assert.deepStrictEqual(E.videoShape(FF_PHONE.replace('Display Matrix: rotation of 90.00 degrees', 'rotate          : 90')).h, 1024);
  // upside down stays the same shape; no rotation is the stored size
  assert.deepStrictEqual(E.videoShape(FF_PHONE.replace('rotation of 90.00', 'rotation of 180.00')), { w: 1024, h: 576, rot: 180 });
  assert.deepStrictEqual(E.videoShape(FF_WIDE), { w: 1280, h: 720, rot: 0 });
  // another stream's rotation (a cover picture after the audio) is not this one's
  assert.strictEqual(E.videoShape(FF_WIDE + '\n  Stream #0:2: Video: mjpeg, 600x600\n    Side data:\n      Display Matrix: rotation of 90.00 degrees').w, 1280);
  assert.deepStrictEqual(E.videoShape('no video here'), { w: 0, h: 0, rot: 0 });
});

test('1.94.56 S1: the project takes the nearest shape - a 9:16 phone video is a 9:16 project and a 1080x1920 Shorts export', () => {
  assert.strictEqual(E.fmtForShape(576, 1024), '9:16');
  assert.strictEqual(E.fmtForShape(1080, 1920), '9:16');
  assert.strictEqual(E.fmtForShape(1920, 1080), '16:9');
  assert.strictEqual(E.fmtForShape(1280, 720), '16:9');
  assert.strictEqual(E.fmtForShape(1440, 1080), '16:9', '4:3 is nearer 16:9 than 1:1');
  assert.strictEqual(E.fmtForShape(1080, 1080), '1:1');
  assert.strictEqual(E.fmtForShape(1080, 1350), '4:5');
  assert.strictEqual(E.fmtForShape(720, 960), '4:5', '3:4 portrait');
  assert.strictEqual(E.fmtForShape(0, 0), '16:9', 'unknown: as before');
  const s = E.videoShape(FF_PHONE);
  const f = E.fmtForShape(s.w, s.h);
  assert.strictEqual(E.presetFor(f), 'shorts');
  assert.deepStrictEqual(E.canvasSize(f, E.PRESETS[E.presetFor(f)].res), { w: 1080, h: 1920 });
});

test('1.94.60 E1a: Q / W cut the clip under the playhead before / after it; on a cut or past the end, nothing', () => {
  const clips = [{ id: 'a', m: 'v', in: 0, out: 100 }, { id: 'b', m: 'v', in: 200, out: 400 }];
  assert.deepStrictEqual(E.trimRange(clips, 150, 'left'), { start: 100, end: 150 }, 'Q: from the clip start (edit time) to the playhead');
  assert.deepStrictEqual(E.trimRange(clips, 150, 'right'), { start: 150, end: 300 }, 'W: from the playhead to the clip end');
  assert.strictEqual(E.trimRange(clips, 100, 'left'), null, 'on the cut itself');
  assert.strictEqual(E.trimRange(clips, 500, 'right'), null, 'past the end');
  const after = E.cutRange(clips, 100, 150, ((n) => () => 'x' + (++n))(0));
  assert.deepStrictEqual(after.map((c) => [c.in, c.out]), [[0, 100], [250, 400]], 'what is left closes up');
});

test('1.94.60 E1a: ↑ / ↓ go to the previous / next cut, item edge or marker', () => {
  const pts = [0, 300, 100, 250.5, NaN, 42];
  assert.strictEqual(E.nextCut(pts, 50, 1), 100);
  assert.strictEqual(E.nextCut(pts, 100, 1), 250.5, 'standing on one: the next');
  assert.strictEqual(E.nextCut(pts, 100, -1), 42);
  assert.strictEqual(E.nextCut(pts, 0, -1), null, 'nothing before the start');
  assert.strictEqual(E.nextCut(pts, 300, 1), null);
});

test('1.94.60 E1a: picture strip tiles - the tile at or before the time, never outside the sheet', () => {
  assert.strictEqual(E.stripTile(0, 3, 600), 0);
  assert.strictEqual(E.stripTile(8.9, 3, 600), 2);
  assert.strictEqual(E.stripTile(1799.9, 3, 600), 599);
  assert.strictEqual(E.stripTile(5000, 3, 600), 599);
  assert.strictEqual(E.stripTile(-4, 3, 600), 0);
});

test('1.94.61 E1b: box select - what the dragged box touches, in time and in its lane, dragged either way', () => {
  const cands = [{ id: 'clip1', s: 0, e: 3, y0: 200, y1: 248 }, { id: 'clip2', s: 3, e: 6, y0: 200, y1: 248 },
    { id: 'text', s: 2, e: 4, y0: 60, y1: 86 }, { id: 'music', s: 0, e: 20, y0: 260, y1: 288 }];
  assert.deepStrictEqual(E.boxHits(cands, { t0: 1, t1: 2.5, y0: 50, y1: 250 }), ['clip1', 'text'], 'the box over T1 and V1, 1-2.5 s');
  assert.deepStrictEqual(E.boxHits(cands, { t0: 5, t1: 1, y0: 250, y1: 190 }), ['clip1', 'clip2'], 'dragged up and left: the same');
  assert.deepStrictEqual(E.boxHits(cands, { t0: 0, t1: 30, y0: 0, y1: 400 }), ['clip1', 'clip2', 'text', 'music'], 'everything');
  assert.deepStrictEqual(E.boxHits(cands, { t0: 6, t1: 7, y0: 190, y1: 250 }), [], 'touching an end is not inside');
  assert.deepStrictEqual(E.boxHits(cands, { t0: 0, t1: 30, y0: 90, y1: 190 }), [], 'between the lanes: nothing');
});

test('1.94.63 E2b: a caption height dragged in the shape of the project is not carried into the other shape', () => {
  assert.deepStrictEqual(E.capsOptsFor({ y: 0.9, size: 'l' }, '16:9', '9:16'), { size: 'l' }, 'wide project -> Shorts: the safe place');
  assert.deepStrictEqual(E.capsOptsFor({ y: 0.9 }, '16:9', '16:9'), { y: 0.9 }, 'same shape: as dragged');
  assert.deepStrictEqual(E.capsOptsFor({ y: 0.8 }, '9:16', '4:5'), { y: 0.8 }, 'tall to tall: as dragged');
  assert.deepStrictEqual(E.capsOptsFor({ y: 0.8 }, '9:16', '16:9'), {});
  assert.deepStrictEqual(E.capsOptsFor(null, '9:16', '16:9'), {});
  const o = { y: 0.5 }; E.capsOptsFor(o, '16:9', '9:16'); assert.strictEqual(o.y, 0.5, 'the options of the project are not changed');
});

test('1.95.12: a phone clip in a wide edit - Fill / Whole / Blurred back, same in preview maths and export', () => {
  const m = { idx: 0, video: true, audio: true, w: 1080, h: 1920, dur: 10 };
  const fill = E.placement(m, {}, 1920, 1080);
  assert.strictEqual(fill.sw, 1920, 'Fill: as wide as the frame (cut top and bottom)');
  const blur = E.placement(m, { fit: 'blur' }, 1920, 1080);
  assert.deepStrictEqual([blur.sw, blur.sh, blur.x], [608, 1080, 656], 'Blurred back: the whole picture, in the middle');
  assert.deepStrictEqual(E.placement(m, { fit: 'contain' }, 1920, 1080), blur, 'Whole: the same place');
  assert.strictEqual(E.rfOn({ rf: { mode: 'center' }, fit: 'blur' }), false, 'no face framing on a whole picture');
  assert.strictEqual(E.rfOn({ rf: { mode: 'center' } }), true);
  const g = E.editGraph([{ id: 'a', m: 'p', in: 0, out: 10, fit: 'blur' }], { p: m }, '16:9', 30, [], {}).graph;
  assert.ok(/split=2\[sa0\]\[sb0\]/.test(g) && /boxblur/.test(g) && /\[b0\]\[s0\]overlay=656:0/.test(g), 'export: the blurred copy behind the whole picture');
  assert.ok(!/color=c=black:s=1920x1080:r=30:d=10\[b0\]/.test(g), 'no black frame under it');
  const g2 = E.editGraph([{ id: 'a', m: 'p', in: 0, out: 10 }], { p: m }, '16:9', 30, [], {}).graph;
  assert.ok(!/boxblur/.test(g2) && /color=c=black/.test(g2), 'Fill: as before');
});

test('1.95.24 cameras: who speaks picks the camera, no flash shots, and only a camera that was filming', () => {
  const hz = 10, dur = 120, A = [], B = [];
  // turns: 0-20 A, 20-40 B, ... each with a half second of silence every 5 s
  for (let k = 0; k < dur * hz; k++) {
    const t = k / hz, quiet = t % 5 > 4.5, a = Math.floor(t / 20) % 2 === 0;
    A.push(quiet ? -60 : a ? -20 : -30); B.push(quiet ? -55 : a ? -32 : -22);
  }
  const cams = [{ id: 'a', from: 0, to: 120 }, { id: 'b', from: 0, to: 120 }];
  const r = E.camShots({ dur, hz, snd: 'a', lev: { a: A, b: B }, cams });
  assert.strictEqual(r.by, 'voice');
  const at = (x, t) => x.shots.find((q) => t >= q.a && t < q.b).id;
  assert.strictEqual(at(r, 3), 'a'); assert.strictEqual(at(r, 23), 'b'); assert.strictEqual(at(r, 43), 'a');
  const whole = (x) => { assert.strictEqual(x.shots[0].a, 0); assert.strictEqual(x.shots[x.shots.length - 1].b, dur); x.shots.forEach((q, i) => { if (i) { assert.strictEqual(q.a, x.shots[i - 1].b); assert.notStrictEqual(q.id, x.shots[i - 1].id); } assert.ok(q.b - q.a >= 1.2, 'no flash: ' + JSON.stringify(q)); }); };
  whole(r);
  assert.ok(r.shots.every((q) => q.b - q.a <= 14), 'a long answer also shows the other one');
  // the same sound in both files: a calm rhythm, at the breaths
  const r2 = E.camShots({ dur, hz, snd: 'a', lev: { a: A, b: A.map((x) => x - 8) }, cams });
  assert.strictEqual(r2.by, 'rhythm'); whole(r2);
  assert.ok(r2.shots.length > 8 && r2.shots.length < 40, String(r2.shots.length));
  r2.shots.slice(1).forEach((q) => assert.ok(Math.abs((q.a % 5) - 4.9) < 0.25 || q.a % 5 < 0.1, 'at a breath: ' + q.a));
  const n = (pace) => E.camShots({ dur, hz, snd: 'a', lev: { a: A, b: A }, cams, pace }).shots.length;
  assert.ok(n('calm') < n('normal') && n('normal') < n('fast'));
  // b filmed only 30 - 80: never shown outside that
  const r3 = E.camShots({ dur, hz, snd: 'a', lev: { a: A, b: B }, cams: [cams[0], { id: 'b', from: 30, to: 80 }] });
  whole(r3); r3.shots.forEach((q) => { if (q.id === 'b') assert.ok(q.a >= 29.9 && q.b <= 80.1); });
  assert.ok(r3.shots.some((q) => q.id === 'b'));
  // silence, one camera: nothing breaks
  assert.strictEqual(E.camShots({ dur: 5, hz, snd: 'a', lev: {}, cams: [cams[0]] }).shots.length, 1);
});

test('1.95.24 cameras: the sound and captions stay, the picture follows every cut; done again and taken out', () => {
  const media = { a: { idx: 0, w: 1920, h: 1080, video: true, audio: true, dur: 30 }, b: { idx: 1, w: 1280, h: 720, video: true, audio: true, dur: 26 } };
  const sync = { b: { m: 'a', off: -2 } };
  const shots = [{ a: 0, b: 10, id: 'a' }, { a: 10, b: 20, id: 'b' }, { a: 20, b: 30, id: 'a' }];
  // both files lay on the track one after the other, the first already cut at 4-5
  const was = [{ id: 'p', m: 'a', in: 0, out: 4 }, { id: 'q', m: 'a', in: 5, out: 30 }, { id: 'z', m: 'b', in: 0, out: 26 }];
  const r = E.applyCams(was, 'a', sync, shots, media, id);
  assert.deepStrictEqual(r.clips.map((c) => [c.m, c.in, c.out, c.cam ? c.cam.m : '']), [['a', 0, 4, ''], ['a', 5, 10, ''], ['a', 10, 20, 'b'], ['a', 20, 30, '']]);
  assert.deepStrictEqual(r.clips[2].cam, { m: 'b', off: -2 });
  // the picture: b's own seconds, also after a trim, a split and a new speed
  let c = E.splitAt(r.clips, 12, 'nn');
  const half = c.find((x) => x.id === 'nn');
  assert.deepStrictEqual([E.picClip(half, media).m, E.picClip(half, media).in, E.picClip(half, media).out], ['b', 11, 18]);
  assert.strictEqual(E.picClip(Object.assign({}, half, { in: 1 }), media).m, 'a', 'b was not filming yet: its own picture');
  assert.strictEqual(E.picClip(Object.assign({}, half, { out: 29.5 }), media).m, 'a');
  // a caption over a camera change stays one caption, and one fix stays one
  const S = { a: [{ start: 9, end: 11, text: 'ሰላም ለእናንተ ይሁን' }] };
  const D = E.deriveCaptions(r.clips, S);
  assert.deepStrictEqual(D.map((q) => [q.start, q.end, q.text]), [[8, 10, 'ሰላም ለእናንተ ይሁን']]);
  D[0].text = 'ሰላም ለሁላችን ይሁን';
  assert.deepStrictEqual(E.syncBack(r.clips, S, D).a, [{ start: 9, end: 11, text: 'ሰላም ለሁላችን ይሁን' }]);
  // again (another pace), and out again
  const r2 = E.applyCams(r.clips, 'a', sync, [{ a: 0, b: 15, id: 'b' }, { a: 15, b: 30, id: 'a' }], media, id);
  assert.deepStrictEqual(r2.clips.map((x) => [x.in, x.out, x.cam ? 'b' : '']), [[0, 4, 'b'], [5, 15, 'b'], [15, 30, '']]);
  assert.deepStrictEqual(E.joinCams(r2.clips, 'a').map((x) => [x.in, x.out, x.cam]), [[0, 4, null], [5, 30, null]]);
  // only the other camera on the track: its moments stay, with the good sound
  const r3 = E.applyCams([{ id: 'z', m: 'b', in: 3, out: 20 }], 'a', sync, shots, media, id);
  assert.deepStrictEqual(r3.clips.map((x) => [x.m, x.in, x.out, x.cam ? 'b' : '']), [['a', 5, 10, ''], ['a', 10, 20, 'b'], ['a', 20, 22, '']]);
  assert.strictEqual(E.followClips(r3.old, r3.clips, [{ id: 'o', start: 2, in: 0, out: 3 }]).length, 1, 'what lay on top stays');
  // the export: the sound in one unbroken piece, the pictures to the frame
  const g = E.editGraph(r.clips, media, '16:9', 30, [], {}).graph;
  assert.ok(/\[1:v\]trim=start=8:end=18,/.test(g), g);
  assert.ok(/trim=end_frame=300/.test(g));
  assert.ok(g.includes('[0:a]atrim=start=5:end=30,'), 'one sound for three shots');
  assert.ok(!/\[1:a\]/.test(g), 'the other camera is not heard');
  assert.ok(g.includes('[v0][v1][v2][v3]concat=n=4:v=1:a=0[v]') && g.includes('[a0][a1]concat=n=2:v=0:a=1[a]'), g);
});

test('1.95.25 many cuts: the export reads each file once, however many cuts there are', () => {
  const media = { a: { idx: 0, w: 1920, h: 1080, video: true, audio: true, dur: 4000 }, b: { idx: 1, w: 1920, h: 1080, video: true, audio: true, dur: 4000 } };
  const cut = (n, x) => Array.from({ length: n }, (_, i) => Object.assign({ id: 'k' + i, m: 'a', in: i * 3, out: i * 3 + 2 }, x && x(i)));
  const G = (c) => E.editGraph(c, media, '16:9', 30, [], {}).graph;
  const count = (g, w) => g.split(w).length - 1;
  const steps = (g) => g.split(';').length;
  const g = G(cut(600));
  assert.strictEqual(count(g, '[0:v]'), 1); assert.strictEqual(count(g, '[0:a]'), 1);
  assert.strictEqual(steps(g), steps(G(cut(60))), 'no bigger with ten times the cuts');
  assert.ok(g.endsWith('[v0]null[v]') && g.includes('atrim=duration=1200.00000[a]'), g.slice(-200));
  // which frames, and where: 3 s - 5 s of the file is 2 s - 4 s of the edit
  const s = G(cut(20));
  assert.ok(s.includes("select='between(n,0,59)+between(n,90,149)+"), s.slice(0, 600));
  assert.ok(s.includes("setpts='(N+0)/30/TB'"), 'picked frames play one after the other');
  assert.ok(s.includes('d=40.00000'), 'exactly as long as the edit');
  // two cameras: two lanes, each shown only in its own shots; one sound
  const two = G(cut(40, (i) => (i % 2 ? { cam: { m: 'b', off: 1 } } : null)));
  assert.strictEqual(count(two, '[1:v]'), 1); assert.strictEqual(count(two, '[1:a]'), 0);
  assert.ok(/overlay=0:0:enable='.*between[(]n,60,119[)]/.test(two) && two.includes('gte(N,60)*60'), 'the second lane starts at frame 60');
  // a sentence moved to the front, a look, a transition: their own lanes and runs
  const mixed = cut(40); mixed.unshift({ id: 'm', m: 'a', in: 300, out: 302 }); mixed[9] = Object.assign({}, mixed[9], { col: { look: 'warm' } }); mixed[20].tr = { type: 'fade', d: 0.5 };
  const g3 = G(mixed);
  assert.strictEqual(count(g3, 'xfade='), 1); assert.strictEqual(count(g3, 'acrossfade='), 0); assert.ok(/sin[(]PI.2[*]clip/.test(g3), 'the sounds cross at equal power');
  assert.ok(count(g3, '[0:v]') >= 3 && count(g3, '[0:v]') <= 8, String(count(g3, '[0:v]')));
  assert.ok(!/trim=start/.test(g3));
});

test('1.95.26 heavy edits: exported in sections that fit together, each opening only what it shows', () => {
  const media = { a: { idx: 0, w: 1920, h: 1080, video: true, audio: true, dur: 4000 }, b: { idx: 1, w: 1920, h: 1080, video: true, audio: true, dur: 4000 }, p: { idx: 2, w: 1600, h: 1200, video: true, image: true } };
  const one = [{ id: 'x', m: 'a', in: 0, out: 600 }];
  assert.strictEqual(E.exportPlan([{ id: 'x', m: 'a', in: 0, out: 120 }], [], 30, media), null, 'a short light edit stays one pass');
  assert.strictEqual(E.exportPlan(Array.from({ length: 60 }, (_, i) => ({ id: 'c' + i, m: 'a', in: i * 3, out: i * 3 + 2 })), [], 30, media), null);
  // 1.95.45: a long light edit in ~100 s sections (made a few at a time), cut at clip starts
  const talk = Array.from({ length: 300 }, (_, i) => ({ id: 'c' + i, m: 'a', in: i * 5, out: i * 5 + 4.5 }));
  [[one, 6], [talk, 13]].forEach(([c, n]) => {
    const pl = E.exportPlan(c, [], 30, media), FT = Math.round(E.total(c) * 30);
    assert.ok(pl && Math.abs(pl.length - n) <= 1, String(pl && pl.length));
    assert.strictEqual(pl[0][0], 0); assert.strictEqual(pl[pl.length - 1][1], FT);
    pl.forEach((w, i) => { if (i) assert.strictEqual(w[0], pl[i - 1][1]); assert.ok(w[1] - w[0] > 60 * 30 && w[1] - w[0] < 150 * 30, 'about 100 s'); });
    if (c === talk) pl.slice(1).forEach((w) => assert.ok(E.layout(c).some((x) => Math.round(x.s * 30) === w[0]), 'at a clip start'));
  });
  const ovl = Array.from({ length: 60 }, (_, i) => ({ id: 'o' + i, m: i % 2 ? 'p' : 'b', in: 0, out: 4, start: i * 10 + 3, volume: 0 }));
  const trs = Array.from({ length: 60 }, (_, i) => ({ id: 't' + i, m: i % 2 ? 'a' : 'b', in: i * 10 + 1, out: i * 10 + 11, tr: i ? { type: 'fade', d: 0.5 } : null }));
  [[one, ovl], [trs, []], [trs, ovl]].forEach(([c, o]) => {
    const plan = E.exportPlan(c, o, 30, media);
    assert.ok(plan.length > 4, 'in sections');
    assert.strictEqual(plan[0][0], 0); assert.strictEqual(plan[plan.length - 1][1], Math.round(E.total(c) * 30));
    plan.forEach((w, i) => {
      assert.ok(w[1] > w[0]); if (i) assert.strictEqual(w[0], plan[i - 1][1], 'no frame twice, none left out');
      const g = E.editGraph(c, media, '16:9', 30, o, { only: 'v', win: w });
      assert.ok(Math.abs(g.duration - (w[1] - w[0]) / 30) < 1e-9);
      assert.ok(!/:a[\]]/.test(g.graph), 'only the picture');
      assert.ok(g.graph.split('overlay=').length - 1 <= 20, 'few overlays in one section');
      if (c === trs) E.layout(c).slice(1).forEach((x) => assert.ok(!(w[0] > x.s * 30 - 7 && w[0] < x.s * 30 + 7), 'never cut inside a transition'));
    });
    const late = E.editGraph(c, media, '16:9', 30, o, { only: 'v', win: plan[plan.length - 1] });
    assert.ok(late.inputs.some((q) => q.ss > 400), 'a file is opened just before it is needed');
  });
  // only the sound (audio files too): works for a short edit, no picture filters
  const s = E.editGraph([{ id: '1', m: 'a', in: 0, out: 5 }, { id: '2', m: 'b', in: 0, out: 5 }], media, '16:9', 30, ovl.slice(0, 1), { only: 'a' });
  assert.ok(!/overlay=|xfade=|nullsink/.test(s.graph.replace(/anullsink/g, '')), s.graph);
  assert.deepStrictEqual(s.inputs.map((q) => q.idx), [0, 1]);
});

test('1.95.27 Make it pro: jumps hidden, zooms to the face, the picture put right', () => {
  const media = { a: { w: 1920, h: 1080, video: true }, b: { w: 1920, h: 1080, video: true }, i: { w: 800, h: 600, video: true, image: true } };
  const c = (id, m, a, b, x) => Object.assign({ id, m, in: a, out: b }, x);
  // every second piece is closer; a too short one keeps the size before it
  const h = E.hideJumps([c(1, 'a', 0, 5), c(2, 'a', 6, 9), c(3, 'a', 10, 10.3), c(4, 'a', 11, 15), c(5, 'a', 15, 18), c(6, 'b', 0, 4), c(7, 'b', 5, 9)], media, () => ({ fx: 0.7, fy: 0.4 }));
  assert.deepStrictEqual(h.clips.map((x) => x.scale || 1), [1, E.HIDE_BY, E.HIDE_BY, 1, 1, 1, E.HIDE_BY]);
  assert.strictEqual(h.n, 3);
  const p = E.placement(media.a, h.clips[1], 1920, 1080);
  assert.ok(p.x <= 0 && p.y <= 0 && p.x + p.sw >= 1920 && p.y + p.sh >= 1080, 'never an empty edge');
  assert.ok(Math.abs((p.x + 0.7 * p.sw) / 1920 - 0.7) < 0.003, 'the face stays where it was');
  // what the editor chose is left alone; no repeat on a repeat
  const own = [c(1, 'a', 0, 5), c(2, 'a', 6, 9, { scale: 1.5 }), c(3, 'a', 10, 14, { tr: { type: 'fade', d: 0.5 } }), c(4, 'i', 0, 5), c(5, 'a', 2, 5), c(6, 'a', 60, 65), c(7, 'a', 66, 70, { cam: { m: 'b', off: 0 } })];
  assert.deepStrictEqual(E.hideJumps(own, media).clips, own);
  // the face on the canvas: a crop, a flip, a tall frame that follows it
  const f = { cx: 0.75, cy: 0.5, fh: 0 };
  assert.deepStrictEqual(E.faceOn(media.a, c(1, 'a', 0, 5), 1920, 1080, 0, f), { fx: 0.75, fy: 0.5 });
  assert.strictEqual(E.faceOn(media.a, c(1, 'a', 0, 5, { flipH: true }), 1920, 1080, 0, f).fx, 0.25);
  assert.ok(Math.abs(E.faceOn(media.a, c(1, 'a', 0, 5, { crop: { l: 0.5 } }), 960, 1080, 0, f).fx - 0.5) < 0.01);
  assert.strictEqual(E.faceOn(media.a, c(1, 'a', 0, 5), 1080, 1920, 0, f), null, 'outside the frame: not there');
  assert.strictEqual(E.faceNear([[1], [2]], 0, 5), null);
  assert.strictEqual(E.faceNear([[1, 0.2, 0.5, 0.1, 0.1, 1], [30, 0.8, 0.5, 0.1, 0.1, 1]], 30, 30).cx, 0.8);
  // zooms: on the words, then where it stands still; never on another, never past the end
  const z = E.planZooms([{ t: 4, end: 6, star: true }, { t: 5, end: 7 }, { t: 58.8, end: 70 }], 60, [[20, 24]], [40]);
  assert.strictEqual(z[0].style, 'punch'); assert.strictEqual(z[0].start, 4);
  assert.ok(z.length >= 4 && z.every((q, i) => q.start + q.len <= 60.001 && (!i || q.start >= z[i - 1].start + z[i - 1].len)));
  assert.ok(!z.some((q) => q.start < 24.4 && q.start + q.len > 19.6), 'not on a zoom that is there');
  assert.deepStrictEqual(E.planZooms([], 6, [], []), [], 'a short video stays calm');
  // the picture: a good one, a warm room, a black design and a blue wall are left alone
  [{ p1: 0.05, p50: 0.53, p99: 0.79, neu: 0.29, rg: 1.06, bg: 0.87 }, { p1: 0.06, p50: 0.57, p99: 0.97, neu: 0.12, rg: 0.93, bg: 1.14 }, { p1: 0.02, p50: 0.04, p99: 0.75, neu: 0.08, rg: 1, bg: 1 }, { p1: 0.23, p50: 0.24, p99: 0.98, neu: 0.01, rg: 0.6, bg: 1.6 }, null]
    .forEach((q) => assert.strictEqual(E.fixColour(q), null, JSON.stringify(q)));
  const dark = E.fixColour({ p1: 0.02, p50: 0.2, p99: 0.31, neu: 0.25, sg: [1.2, 0.57], sk: [0.2, 1.6, 0.5] });
  assert.deepStrictEqual(dark.what, ['dark', 'yellow']);
  assert.ok(E.colorOn(dark.col));
});

test('1.95.28 transitions: they rush over the cut and settle, with motion blur; nothing lost, nothing longer', () => {
  ['slideleft', 'whip'].forEach((t) => {
    assert.strictEqual(E.trMove(t, 0), 0); assert.strictEqual(E.trMove(t, 1), 1); assert.strictEqual(E.trMove(t, 0.5), 0.5);
    assert.ok(E.trMove(t, 0.1) < 0.02 && E.trMove(t, 0.9) > 0.98, 'slow at both ends');
    for (let p = 0, was = -1; p <= 1; p += 0.05) { const e = E.trMove(t, p); assert.ok(e >= was); was = e; }
  });
  ['zoomin', 'spin', 'glitch'].forEach((t) => [0, 1].forEach((p) => { if (t === 'glitch' && p) return; const c = E.trCam(t, p); assert.ok(c.z === 1 && Math.abs(c.r) < 1e-9 && !c.x, t + ' starts and ends at rest'); }));
  // turned or shaken, the picture always covers the frame (16:9 and 9:16)
  [[16, 9], [9, 16]].forEach(([W, H]) => ['spin', 'glitch'].forEach((t) => {
    for (let p = 0; p <= 1; p += 0.01) {
      const c = E.trCam(t, p), a = c.r * Math.PI / 180;
      [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([X, Y]) => {
        const x = (X * W / 2 - c.x * W), y = (Y * H / 2 - c.y * H);
        assert.ok(Math.abs(x * Math.cos(a) + y * Math.sin(a)) / c.z <= W / 2 + 0.01 && Math.abs(-x * Math.sin(a) + y * Math.cos(a)) / c.z <= H / 2 + 0.01, t + ' ' + p);
      });
    }
  }));
  const media = { a: { idx: 0, w: 1920, h: 1080, video: true, audio: true, dur: 60 } };
  const G = (tr, many) => E.editGraph([{ id: '1', m: 'a', in: 0, out: 4 }, { id: '2', m: 'a', in: 10, out: 14, tr }], media, '16:9', 30, [], { many });
  E.TRANSITIONS.forEach((type) => {
    assert.ok(E.TR_LEN[type] > 0, type);
    const g = G({ type, d: 0.5 });
    assert.strictEqual(g.duration, 8, type + ': the video keeps its length');
    // every label that is made is used once
    [g, G({ type, d: 0.5 }, true)].forEach(({ graph }) => {
      const made = {}, used = {};
      graph.split(';').forEach((x) => {
        let q = x;
        while (q[0] === '[') { const l = q.slice(1, q.indexOf(']')); used[l] = (used[l] || 0) + 1; q = q.slice(l.length + 2); }
        while (q[q.length - 1] === ']') { const l = q.slice(q.lastIndexOf('[') + 1, -1); made[l] = (made[l] || 0) + 1; q = q.slice(0, q.lastIndexOf('[')); }
      });
      Object.keys(made).forEach((l) => assert.ok(made[l] === 1 && (l === 'v' || l === 'a' || used[l] === 1), type + ' ' + l));
    });
  });
  assert.ok(G({ type: 'whip', d: 0.4 }).graph.includes('tmix=frames=24'));
  assert.ok(G({ type: 'wipeleft', d: 0.5, dir: 'u' }).graph.includes('xfade=transition=wipeup'));
  assert.ok(G({ type: 'slideleft', d: 0.5, dir: 'd' }).graph.includes('vstack'));
  assert.strictEqual(E.trWay({ type: 'whip', dir: 'x' }), 'l');
});

test('1.95.29 B-roll: round corners, shadow, pop and zoom; the corner off the face; the speaker in the free half', () => {
  const media = { a: { idx: 0, w: 1080, h: 1920, video: true, audio: true, dur: 60 }, p: { idx: 1, w: 800, h: 600, image: true, video: true } };
  const o = (x) => Object.assign({ id: 'o', m: 'p', in: 0, out: 3, start: 1, volume: 0, ad: 0.35 }, x);
  const G = (x) => E.editGraph([{ id: '1', m: 'a', in: 0, out: 8 }], media, '9:16', 30, [o(x)], {}).graph;
  // an old project looks as it did
  const old = G({ layout: 'pip', ain: 'fade' });
  assert.ok(!/alphamerge|geq|eval=frame/.test(old));
  assert.deepStrictEqual([E.ovLook(o({ layout: 'pip' })).shape, E.ovLook(o({ layout: 'pip' })).shadow], ['sharp', false]);
  assert.strictEqual(E.ovAnim(o({ ain: 'fade' }), 1.1, { w: 100, h: 100, x: 0, y: 0, b: 0 }, 1080, 1920).s, 1);
  // the card: its corners once, not per frame
  const card = G({ layout: 'pip', shape: 'round', shadow: true, ain: 'pop', aout: 'pop' });
  assert.ok(card.includes('alphamerge') && card.includes('loop=loop=-1:size=1') && card.includes('eval=frame'));
  const ci = E.ovBox(o({ layout: 'pip', shape: 'circle' }), media.p, 1080, 1920);
  assert.strictEqual(ci.w, ci.h); assert.strictEqual(E.ovCard(o({ layout: 'pip', shape: 'circle' }), ci).r, ci.w / 2);
  assert.strictEqual(E.ovCard(o({ layout: 'full', shape: 'round', shadow: true }), { w: 10, h: 10 }).on, false);
  // it starts small or big, goes a little over, rests at 1
  const at = (x, t) => E.ovAnim(o(x), t, { w: 100, h: 100, x: 0, y: 0, b: 0 }, 1080, 1920);
  const pop = { layout: 'pip', ain: 'pop', aout: 'pop' }, zoom = { ain: 'zoom', aout: 'zoom' };
  assert.ok(at(pop, 1).s < 0.7 && at(pop, 1).a === 0 && at(pop, 1.25).s > 1.01 && Math.abs(at(pop, 2).s - 1) < 1e-9 && at(pop, 4).a < 1e-9);
  assert.ok(at(zoom, 1).s > 1.2 && at(zoom, 2).s === 1 && at(zoom, 2).a === 1);
  // off the face
  const pip = o({ layout: 'pip' });
  assert.strictEqual(E.pipCorner(pip, media.p, 1080, 1920, { fx: 0.5, fy: 0.6, h: 0.3 }), 'tr');
  assert.strictEqual(E.pipCorner(pip, media.p, 1920, 1080, { fx: 0.8, fy: 0.25, h: 0.4 }), 'tl');
  assert.strictEqual(E.pipCorner(pip, media.p, 1920, 1080, null), null);
  // the speaker glides into the free half, never past the B-roll's edge
  [['top', 'down', 1], ['bottom', 'up', -1]].forEach(([layout, go, sign]) => [0.15, 0.4, 0.6, 0.85].forEach((spk) => {
    const x = o({ layout, ain: go, aout: go, spk }), m = E.spkMove(x, 2, 1920);
    assert.ok(m * sign >= 0 && Math.abs(m) <= 960, layout + ' ' + spk + ' ' + m);
    assert.ok(Math.abs(E.spkMove(x, 1, 1920)) < 1e-9 && Math.abs(E.spkMove(x, 4, 1920)) < 1e-9 && E.spkMove(x, 6, 1920) === 0);
  }));
  assert.strictEqual(E.spkMove(o({ layout: 'top', ain: 'fade', aout: 'fade', spk: 0.3 }), 2, 1920), 0);
  assert.ok(G({ layout: 'top', ain: 'down', aout: 'down', spk: 0.3 }).includes('[yd0]'));
});

test('1.95.30 sound: the cleaned voice, the ride of the music, one measured loudness', () => {
  const media = { v: { idx: 0, w: 1920, h: 1080, video: true, audio: true, dur: 100 }, s: { idx: 1, audio: true, dur: 100 }, p: { idx: 2, image: true, w: 9, h: 9 } };
  // only the 20-second blocks the edit uses, with a second around
  assert.deepStrictEqual(E.cleanBlocks([{ m: 'v', in: 5, out: 12 }, { m: 'v', in: 39.5, out: 41 }, { m: 'p', in: 0, out: 3 }], media), { v: [0, 1, 2] });
  assert.deepStrictEqual(E.cleanBlocks([{ m: 'v', in: 95, out: 100 }, { m: 'v', in: 20, out: 30, volume: 0 }], media), { v: [4] });
  // when someone speaks: over a noisy room, not the room
  const pk = [];
  for (let i = 0; i < 50 * 20; i++) { const t = i / 50; pk.push((t > 2 && t < 5) || (t > 5.8 && t < 8) || (t > 12 && t < 15) ? 0.5 + 0.2 * Math.sin(i) : 0.08 + 0.02 * Math.sin(i * 3)); }
  const sp = E.speechRanges(pk, 50);
  assert.strictEqual(sp.length, 3);
  assert.ok(Math.abs(sp[0].start - 2) < 0.1 && Math.abs(sp[2].end - 15) < 0.1);
  assert.deepStrictEqual(E.speechRanges(new Array(500).fill(0.001), 50), []);
  // down before the first word, held through a breath, up slowly
  const D = E.duckSpans(sp);
  assert.strictEqual(D.length, 2, 'the short breath does not bring the music up');
  assert.ok(E.duckAt(D, 1) === 0 && E.duckAt(D, 1.9) > 0.5 && E.duckAt(D, 5.4) === 1 && E.duckAt(D, 10) === 0);
  let was = 0;
  for (let t = 0; t < 20; t += 0.02) { const x = E.duckAt(D, t); assert.ok(Math.abs(x - was) < 0.1, 'no jump at ' + t); was = x; }
  const raw = E.duckRaw(sp, 0.8, 20);
  assert.ok(raw.length === 2 * (20 * E.DUCK_RATE + E.DUCK_RATE) && !/[^\x00-\x7f]/.test(raw));
  assert.strictEqual(raw.charCodeAt(3 * 2 * E.DUCK_RATE), 77); assert.strictEqual(raw.charCodeAt(0), 0);
  // the export
  const clips = [{ id: 'a', m: 'v', in: 0, out: 12 }], mus = [{ id: 'x', m: 's', in: 0, out: 10, start: 0 }];
  const M2 = Object.assign({}, media, { v: Object.assign({}, media.v, { cidx: 3 }) });
  [false, true].forEach((many) => {
    const g = E.editGraph(clips, M2, '16:9', 30, [], { only: 'a', many, mus, snd: { clean: true, cleaned: true, loud: 'web', gain: 6.2, duck: { 0.8: 4 } } });
    assert.ok(!/afftdn|sidechain|loudnorm/.test(g.graph), g.graph);
    assert.ok(g.graph.includes('highpass=f=80') && g.graph.includes('amultiply') && g.graph.includes('volume=6.2dB,aresample=192000,alimiter='));
    assert.deepStrictEqual(g.inputs.map((x) => x.idx).sort(), [1, 3, 4], 'the cleaned voice, the music, the ride');
  });
  const meas = E.editGraph(clips, media, '16:9', 30, [], { only: 'a', snd: { loud: 'web', measure: true } }).graph;
  assert.ok(meas.includes('ebur128') && !meas.includes('loudnorm'));
  assert.strictEqual(E.musicLevel(-20, -14), 0.16); assert.strictEqual(E.musicLevel(-40, -8), 0.05); assert.strictEqual(E.musicLevel(NaN, -8), null);
});

test('1.95.31 two people: the frame cuts to the one who speaks, at a new shot too; both stay when they fit', () => {
  // left speaks 0-6 s, right 6-12 s, then a new shot with one alone at x 0.4
  const list = [], people = [];
  for (let i = 0; i < 64; i++) {
    const s = i / 4, l = [0.25, 0.4, 0.15, 0.3, s < 6 ? 0.8 : 0.05], r = [0.75, 0.4, 0.14, 0.3, s < 6 ? 0.04 : 0.7];
    if (s < 12) { list.push([s, 0.25, 0.4, 0.15, 0.3, 1]); people.push([l, r]); } else { list.push([s, 0.4, 0.4, 0.15, 0.3, 1]); people.push(0); }
  }
  const F = { fps: 4, list, people, cuts: [12] }, m = { w: 1920, h: 1080, video: true };
  const at = (W, H) => { const w = E.rfWindow(m, {}, W, H); const k = E.rfTrack(E.rfList(F, w.ww), m, {}, W, H, 'normal'); return [k, (x) => E.rfAt(k, x).cx]; };
  const [k, x] = at(1080, 1920);
  assert.ok(Math.abs(x(3) - 0.25) < 0.05, 'left'); assert.ok(Math.abs(x(9) - 0.75) < 0.05, 'right'); assert.ok(Math.abs(x(14) - 0.4) < 0.06, 'the new shot');
  // straight cuts: never half-way between the two
  for (let q = 0; q < 12; q += 0.05) assert.ok(Math.abs(x(q) - 0.25) < 0.06 || Math.abs(x(q) - 0.75) < 0.06, 'swings at ' + q);
  for (let i = 1; i < k.length; i++) assert.ok(k[i][0] > k[i - 1][0], 'in order');
  const sw = k.find((q) => q[1] > 0.6)[0];
  assert.ok(Math.abs(sw - 6) <= 1, 'close to the change of speaker: ' + sw);
  assert.ok(Math.abs(k.find((q) => q[0] >= 11.9 && Math.abs(q[1] - 0.4) < 0.06)[0] - 12) < 0.02, 'on the cut of the shot');
  // a wide frame holds both
  const both = E.rfList(F, 0.9);
  assert.ok(both.filter((f) => f[0] < 12).every((f) => Math.abs(f[1] - 0.5) < 0.02), 'between the two');
  // one person: nothing new
  const one = E.rfList({ fps: 4, list: list.slice(0, 20), cuts: [] }, 0.32);
  assert.ok(one.length === 20 && one.every((f) => f[1] === 0.25 && !f[6]));
  // a long path: a clip asks only for its part
  const rfk = [[0, 0.2, 0.5]]; for (let i = 1; i < 2000; i++) rfk.push([i, i % 2 ? 0.3 : 0.6, 0.5]);
  const ex = E.rfExpr(m, { rf: { mode: 'face' }, rfk, fit: 'cover', in: 1000, out: 1005 }, 1080, 1920, 1000, 0, 1);
  assert.ok(JSON.stringify(ex).length < 3000, 'short: ' + JSON.stringify(ex).length);
});

test('1.95.32 colour: skin and black hair survive every look; the fix stays under the look; its strength; a red wall is not a red light', () => {
  const hue = (c) => { const mx = Math.max(...c), mn = Math.min(...c); return c[0] === mx ? 60 * (c[1] - c[2]) / Math.max(1e-6, mx - mn) : 180; };
  const skins = [[0.85, 0.62, 0.5], [0.62, 0.42, 0.32], [0.42, 0.27, 0.2], [0.27, 0.17, 0.13]];
  Object.keys(E.PRO_LOOKS).forEach((k) => {
    const f = E.gradeFn({ pro: E.PRO_LOOKS[k].pro });
    if (k !== 'bw') skins.forEach((s) => { const c = f(...s); assert.ok(Math.abs(hue(c) - hue(s)) < 13, k + ' ' + s + ' -> ' + c); });
    const d = f(0.12, 0.11, 0.11), d2 = f(0.06, 0.055, 0.055);
    assert.ok(Math.max(...d) > Math.max(...d2) + 0.012, k + ': black hair keeps its detail');
    assert.ok(f(1, 1, 1).every((v) => v > 0.75), k + ': white stays light');
    for (let v = 0, was = -1; v <= 1.0001; v += 0.02) { const c = f(v, v, v), Y = c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722; assert.ok(Y >= was - 1e-6, k + ' never turns back at ' + v); was = Y; }
  });
  // the strength
  const p = E.PRO_LOOKS.teal.pro, w = (amt) => E.gradeFn({ pro: Object.assign({}, p, { amt }) })(0.3, 0.4, 0.6);
  const a = w(0), m = w(0.5), z = w(1);
  a.forEach((v, i) => { assert.ok(Math.abs(v - [0.3, 0.4, 0.6][i]) < 1e-9); assert.ok(Math.abs(m[i] - (v + z[i]) / 2) < 1e-9); });
  // the fix first, then the look; the export gets it too
  const fix = E.fixColour({ p1: 0.01, p50: 0.15, p99: 0.45, neu: 0.2, sg: [1.1, 0.92], sk: [0.15, 1.6, 0.8] });
  assert.deepStrictEqual(fix.what, ['dark']);
  const both = Object.assign({ pro: p, plook: 'teal' }, fix.col), f1 = E.gradeFn(fix.col), f2 = E.gradeFn({ pro: p });
  const q = f1(0.2, 0.15, 0.1); assert.ok(q[0] > 0.3, 'brighter'); assert.deepStrictEqual(E.gradeFn(both)(0.2, 0.15, 0.1), f2(...q));
  assert.ok(E.colorOn(fix.col) && E.proOn(fix.col) && E.colorFilter(fix.col).includes('lut3d'));
  assert.ok(E.gradeKey(both) !== E.gradeKey({ pro: p }) && E.gradeFiles([{ col: both }, { col: fix.col }]).length === 2);
  // measured on real videos: good ones are left alone, bad ones named
  [[{ p1: 0.015, p50: 0.289, p99: 0.641, neu: 0.28, sg: [1.62, 0.96], sk: [0.37, 1.64, 0.84] }, null],
    [{ p1: 0.078, p50: 0.715, p99: 0.971, neu: 0.13, sg: [0.977, 1.046], sk: [0.554, 1.4, 1] }, null],
    [{ p1: 0.047, p50: 0.525, p99: 0.784, neu: 0.02, sg: [1.29, 0.567], sk: [0.667, 1.58, 0.53] }, ['yellow']],
    [{ p1: 0.069, p50: 0.658, p99: 0.883, neu: 0.04, sg: [0.77, 1.17], sk: [0.5, 1.12, 1.29] }, ['blue']],
    [{ p1: 0.076, p50: 0.734, p99: 0.957, neu: 0.13, sg: [0.8, 0.827], sk: [0.57, 1.13, 0.79] }, ['green']],
    [{ p1: 0.221, p50: 0.458, p99: 0.593, neu: 0.2, sg: [1.1, 0.94], sk: [0.53, 1.25, 0.91] }, ['flat']],
    [{ p1: 0, p50: 0.315, p99: 0.75, neu: 0.2, sg: [0.97, 1.05], sk: [0.138, 3, 1] }, ['face']]].forEach(([x, y]) => { const r = E.fixColour(x); assert.deepStrictEqual(r && r.what, y); });
});

test('1.95.33 captions stay off the speaker’s mouth', () => {
  const media = (cy, fh) => ({ m1: { src: 'a.mp4', video: true, w: 1080, h: 1920, dur: 60, lk: { f: [0.2, 0.5, 0.8].map((k) => [k * 60, 0.5, cy, 0.4, fh]) } } });
  const clips = [{ id: 'c1', m: 'm1', in: 0, out: 60 }];
  const y = E.captionY(clips, media(0.61, 0.45), 1080, 1920);
  // (1.95.46: its lips reach 0.80 - the lowest place, 0.745-0.82, was on them: over the head)
  assert.ok(y >= 0.2 && y <= 0.3, 'a close selfie: over the head, not on the lips (' + y + ')');
  assert.strictEqual(E.captionY(clips, media(0.35, 0.25), 1080, 1920), null, 'a face high up: the own place of the style');
  assert.strictEqual(E.captionY(clips, { m1: { src: 'a.mp4', video: true, w: 1080, h: 1920, dur: 60 } }, 1080, 1920), null, 'nobody found');
});
test('1.95.34 a new title keeps off the face', () => {
  assert.strictEqual(E.titleShift({ top: 0.45, bot: 0.55 }, { top: 0.1, bot: 0.35 }), 0, 'clear already');
  const d = E.titleShift({ top: 0.45, bot: 0.55 }, { top: 0.25, bot: 0.5 });
  assert.ok(0.45 + d >= 0.52 && 0.55 + d <= 0.8, 'under the chin');
  const up = E.titleShift({ top: 0.45, bot: 0.55 }, { top: 0.38, bot: 0.82 });
  assert.ok(0.55 + up <= 0.38 && 0.45 + up >= 0.06, 'a face low in the frame: over the head');
});
test('1.95.34 titles: any length stays big and inside the frame; gold is a real gradient', () => {
  const long = 'one two three four five six seven eight nine ten';
  const len = (s) => Array.from(s).length;
  Object.keys(E.TEMPLATES).forEach((id) => [[1080, 1920], [1920, 1080], [1080, 1080]].forEach(([W, H]) => {
    const T = E.tplLayers({ tpl: id, text: long, start: 0, in: 0, out: 4 }, W, H);
    T.layers.filter((l) => l.kind === 'text').forEach((l) => assert.ok(l.x - l.w2 > -2 && l.x + l.w2 < W + 2, id + ' ' + W + 'x' + H + ': "' + l.text + '" ' + Math.round(l.x - l.w2) + '..' + Math.round(l.x + l.w2)));
  }));
  ['hook', 'slam', 'stack', 'quote', 'studio'].forEach((id) => {
    const T = E.tplLayers({ tpl: id, text: long, sub: '', anim: 'fade', start: 0, in: 0, out: 4 }, 1080, 1920);
    const said = T.layers.filter((l) => l.kind === 'text' && !l.under && !l.slit && len(l.text) > 3).map((l) => l.text);
    assert.ok(said.length >= 2 && said.join(' ') === long, id + ' wraps: ' + said.join(' | '));
  });
  const gold = E.tplLayers(Object.assign({ tpl: 'studio', text: 'gold', start: 0, in: 0, out: 4, anim: 'pop' }, E.titleLook('gold')), 1080, 1920).layers.filter((l) => l.clipY);
  assert.ok(gold.length > 10 && new Set(gold.map((l) => l.color)).size > 6);
  assert.strictEqual(E.titleLook('clean').gr, 0, 'another look ends the gradient');
});
test('1.95.37 a zoom to the face: the caption still goes under the mouth', () => {
  const media = { m1: { src: 'a.mp4', video: true, w: 1080, h: 1920, dur: 60, lk: { f: [0.2, 0.5, 0.8].map((k) => [k * 60, 0.5, 0.5, 0.4, 0.4]) } } };
  const clips = [{ id: 'c1', m: 'm1', in: 0, out: 60 }];
  const flat = E.captionY(clips, media, 1080, 1920);
  const zoomed = E.captionY(clips, media, 1080, 1920, [{ id: 'z', start: 10, in: 0, out: 3, style: 'punch', amt: 1.3, fx: 0.5, fy: 0.4 }]);
  assert.ok(zoomed != null && (flat == null || zoomed > flat), 'lower while the face is bigger (' + flat + ' -> ' + zoomed + ')');
  assert.strictEqual(E.captionY(clips, media, 1080, 1920, []), flat, 'no zoom: as before');
});
test('1.95.38 a face that fills the tall frame: the caption goes over the head', () => {
  const media = (cy, fh) => ({ m1: { src: 'a.mp4', video: true, w: 1080, h: 1920, dur: 60, lk: { f: [0.2, 0.5, 0.8].map((k) => [k * 60, 0.5, cy, 0.4, fh]) } } });
  const clips = [{ id: 'c1', m: 'm1', in: 0, out: 60 }];
  const y = E.captionY(clips, media(0.62, 0.6), 1080, 1920);
  assert.ok(y != null && y <= 0.3 && y - 0.075 >= 0.1, 'over the head, under the top buttons (' + y + ')');
  const s = E.captionY(clips, media(0.61, 0.45), 1080, 1920);
  // 1.95.46: a face 45% of the height has its lips at 0.80 - over the head too
  assert.ok(s != null && s <= 0.3, 'a very close selfie: over the head (' + s + ')');
  assert.strictEqual(E.captionY(clips, media(0.5, 0.3), 1080, 1920), null, 'a usual selfie: the style keeps its own place');
  const mid = E.captionY(clips, media(0.58, 0.36), 1080, 1920);
  assert.ok(mid > 0.76 && mid <= 0.82, 'a little closer: lower, under the mouth (' + mid + ')');
});
test('1.95.43 two phones, one look: the darker, warmer video is brought to the main one', () => {
  // measured by amh_faces.py: the main selfie, and the same room from a darker, warmer phone
  const A = { p1: 0.051, p50: 0.531, p99: 0.811, neu: 0.261, rg: 1.062, bg: 0.871, sg: [1.161, 0.915], sk: [0.659, 1.406, 0.859] };
  const B = { p1: 0, p50: 0.331, p99: 0.559, neu: 0.238, rg: 1.232, bg: 0.734, sg: [1.358, 0.768], sk: [0.429, 1.682, 0.702] };
  const m = E.matchColour(A, null, B);
  assert.ok(m && m.what[0] === 'match');
  const f = E.gradeFn(m.col), lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const px = (L, rg, bg) => { const g = L / (0.2126 * rg + 0.7152 + 0.0722 * bg); return [rg * g, g, bg * g]; };
  const face = f(...px(B.sk[0], B.sk[1], B.sk[2])), wall = f(...px(B.p50, B.rg, B.bg));
  assert.ok(Math.abs(lum(face) - A.sk[0]) < 0.04, 'the face as bright (' + lum(face).toFixed(3) + ')');
  assert.ok(Math.abs(lum(f(B.p50, B.p50, B.p50)) - A.p50) < 0.03, 'the middle as bright');
  assert.ok(Math.abs(face[0] / face[1] - A.sk[1]) < 0.1 && Math.abs(wall[0] / wall[1] - A.rg) < 0.08, 'the skin and the walls less red, as in the main one');
  assert.strictEqual(E.matchColour(A, null, A), null, 'alike: nothing');
  assert.strictEqual(E.matchColour(A, null, Object.assign({}, B, { sk: undefined })), null, 'no face (B-roll, another place): its own look');
});
test('1.95.44 a long talk: ffmpeg can read every formula (96 face zooms, a long face path, 2000 cuts)', () => {
  // ffmpeg goes one step deeper for every + or - in a row and gives up near 100
  // (a 24-minute talk with 96 zooms: "Missing ')'", the export failed at 0:10)
  const deep = (s) => {
    const st = [0]; let most = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i], p = s[i - 1];
      if (c === '(') st.push(0);
      else if (c === ')') st.pop();
      else if ((c === '+' || c === '-') && p && /[0-9A-Za-z_)]/.test(p) && !/[0-9.]e$/i.test(s.slice(Math.max(0, i - 2), i))) st[st.length - 1]++;
      most = Math.max(most, st.reduce((a, b) => a + b, 0) + st.length);
    }
    return most;
  };
  const zm = [];
  for (let i = 0; i < 300; i++) zm.push({ start: 10 + i * 4.3, in: 0, out: 3, amt: 1.12, fx: 0.47, fy: 0.42, style: i % 2 ? 'punch' : 'slow' });
  const zf = E.zoomFilter(zm, 30), worst = Math.max(...zf.split("'").filter((x, i) => i % 2).map(deep));
  assert.ok(worst < 70, '300 zooms: depth ' + worst);
  // and a few zooms per filter: ffmpeg reads the formula again on every zoomed frame
  const pf = zf.split(/,(?=perspective=)/);
  assert.ok(pf.length >= 50 && pf.every((x) => x.length < 40000), pf.length + ' filters');
  // zooms that overlap in time stay in one filter (they add up)
  const two = E.zoomFilter([{ start: 1, in: 0, out: 3, amt: 1.1 }, { start: 2, in: 0, out: 3, amt: 1.2 }, { start: 30, in: 0, out: 2, amt: 1.1 }], 30);
  assert.strictEqual(two.split(/,(?=perspective=)/).length, 1, 'six or fewer: one filter');
  const ov = []; for (let i = 0; i < 8; i++) ov.push({ start: i, in: 0, out: 1.5, amt: 1.1 });
  assert.strictEqual(E.zoomFilter(ov, 30).split(/,(?=perspective=)/).length, 1, 'overlapping: never split');
  const many = []; for (let i = 0; i < 2000; i++) many.push([i * 2, i * 2 + 1]);
  assert.ok(deep(E.inAny('t', many)) < 70, '2000 windows: depth ' + deep(E.inAny('t', many)));
  assert.strictEqual(E.sumX(['a', 'b', 'c']), 'a+b+c', 'short: as before');
  const s = E.sumX(Array.from({ length: 1000 }, () => '1'));
  assert.strictEqual(Function('return ' + s)(), 1000, 'the same sum');
  assert.ok(deep(s) < 70);
});
test('1.95.45 Clean up with hidden jumps: the one file is read once and split (no 6 GB of waiting frames)', () => {
  const media = { a: { idx: 0, w: 576, h: 1024, video: true, audio: true, dur: 4000 }, b: { idx: 1, w: 576, h: 1024, video: true, audio: true, dur: 4000 } };
  // a long talk after Clean up: every other clip pushed in (scale 1.12)
  const talk = Array.from({ length: 180 }, (_, i) => Object.assign({ id: 'c' + i, m: 'a', in: i * 8, out: i * 8 + 7.5 }, i % 2 ? { scale: 1.12, x: 0.002, y: -0.013 } : {}));
  const g = E.editGraph(talk, media, '9:16', 30, [], { only: 'v', res: 720, many: true }).graph;
  assert.strictEqual((g.match(/\[0:v\]/g) || []).length, 1, 'the file is picked once');
  assert.ok(/split=2/.test(g), 'and split into the two sizes');
  assert.strictEqual((g.match(/overlay=/g) || []).length, 2);
  // two files: each picked on its own, as before
  const two = talk.slice(0, 20).map((c, i) => ({ id: c.id, m: i < 10 ? 'a' : 'b', in: c.in, out: c.out }));
  const g2 = E.editGraph(two, media, '9:16', 30, [], { only: 'v', res: 720, many: true }).graph;
  assert.ok(!/split=/.test(g2) && /\[0:v\]/.test(g2) && /\[1:v\]/.test(g2));
  // a section of the long talk too
  const pl = E.exportPlan(talk, [], 30, media);
  assert.ok(pl && pl.length > 5);
  const gs = E.editGraph(talk, media, '9:16', 30, [], { only: 'v', res: 720, win: pl[3] }).graph;
  assert.strictEqual((gs.match(/\[0:v\]/g) || []).length, 1);
});
test('1.95.112 heardOnEdit: what was heard in the files, on the edit\'s own clock (cuts, order, speed, a photo)', () => {
  const media = { a: { audio: true, video: true, dur: 60 }, b: { audio: true, dur: 30 }, p: { image: true } };
  const clips = [{ id: '1', m: 'b', in: 10, out: 14 }, { id: '2', m: 'p', in: 0, out: 3 }, { id: '3', m: 'a', in: 20, out: 30, speed: 2 }];
  const r = E.heardOnEdit(clips, media, { a: { speech: [[0, 22], [26, 40]], breaths: [[25, 25.5]] }, b: { speech: [[11, 12]], breaths: [] } });
  assert.strictEqual(r.len, 12);
  assert.deepStrictEqual(r.speech, [[1, 2], [7, 8], [10, 12]]);
  assert.deepStrictEqual(r.breaths, [[9.5, 9.75]]);
  assert.deepStrictEqual(r.solid, [[4, 7]]);
  const core = require('../../panel/js/core.js');
  assert.deepStrictEqual(core.pausesFrom(r, { minLen: 0.8, solid: r.solid }).map((c) => [c.start, c.end]), [[0, 0.85], [2.15, 3.85], [8.15, 9.85]]);
});
// 1.95.117: words left the captions at «Cut now» while their sound stayed
const cutPauses = (clips, S, P) => {
  const N = E.offPauses(clips, S, P);
  P.slice().sort((a, b) => b.start - a.start).forEach((p) => { clips = E.cutRange(clips, p.start, p.end, id); });
  return { clips, S: N, D: E.deriveCaptions(clips, N) };
};
const said = (D) => D.map((d) => d.text).join(' ');
test('cutting a pause never takes a word: two words heard as one, with the pause between them', () => {
  // real times (test interview): the word ends after its caption does
  const S = { v: [{ text: 'እንዳይጠጡ እያስጠነቀቁ ነውየኦልፕላክ', start: 84.648, end: 89.648, wt: [[84.648, 85.328], [85.328, 86.248], [86.248, 90.97]] }, { text: 'የ15 ጨዋታ', start: 90.97, end: 92.171, wt: [[90.97, 91.611], [91.611, 92.171]] }] };
  const keep = JSON.stringify(S), clips = [{ id: 'a', m: 'v', in: 80, out: 100 }], P = [{ start: 6.8, end: 10.1 }];
  const bare = E.cutRange(clips, 6.8, 10.1, id);
  assert.ok(said(E.deriveCaptions(bare, S)).indexOf('ነውየኦልፕላክ') < 0, 'the old fault is real');
  const r = cutPauses(clips, S, P);
  assert.strictEqual(said(r.D), 'እንዳይጠጡ እያስጠነቀቁ ነውየኦልፕላክ የ15 ጨዋታ');
  assert.strictEqual(JSON.stringify(S), keep, 'the captions given are not changed (undo needs them)');
  r.D.forEach((d) => assert.ok(d.start >= 0 && d.end > d.start && d.end <= E.total(r.clips) + 1e-6));
  assert.strictEqual(said(E.syncBack(r.clips, r.S, r.D).v), 'እንዳይጠጡ እያስጠነቀቁ ነውየኦልፕላክ የ15 ጨዋታ', 'and nothing is lost or doubled on the way back');
  const back = E.trimClip(r.clips, r.clips[0].id, 'out', 10, 100);
  assert.ok(back.length, 'the clip can be pulled open again');
});
test('cutting a pause never takes a word: no word times, several pauses, another speed', () => {
  const S = { v: [{ text: 'እርግጠኛ ነኝ አላት አንድ አባት 3', start: 1, end: 9 }, { text: 'ልጆች ነበሩት', start: 9.2, end: 10 }] };
  [[[2, 5]], [[2, 4], [5, 8]], [[1.2, 8.7]], [[0, 3], [6, 9.1]]].forEach((P) => [1, 2].forEach((speed) => {
    const clips = [{ id: 'a', m: 'v', in: 0, out: 12, speed }];
    const r = cutPauses(clips, S, P.map(([s, e]) => ({ start: s / speed, end: e / speed })));
    assert.strictEqual(said(r.D), 'እርግጠኛ ነኝ አላት አንድ አባት 3 ልጆች ነበሩት', JSON.stringify(P) + ' at ' + speed);
    r.D.forEach((d, i) => assert.ok(!i || d.start >= r.D[i - 1].start, 'in order'));
  }));
});
test('cutting a pause: other captions and other files stay exactly as they are; a caption all in the pause goes with it', () => {
  const S = { v: [{ text: 'ሰላም ናችሁ', start: 1, end: 2, wt: [[1, 1.4], [1.5, 2]] }, { text: 'ኤ', start: 4, end: 4.3, wt: [[4, 4.3]] }], w: [{ text: 'ሌላ', start: 4, end: 5 }] };
  const r = cutPauses([{ id: 'a', m: 'v', in: 0, out: 10 }], S, [{ start: 3, end: 6 }]);
  assert.strictEqual(r.S.v[0], S.v[0]); assert.strictEqual(r.S.w, S.w);
  assert.strictEqual(said(r.D), 'ሰላም ናችሁ');
  assert.deepStrictEqual(E.offPauses([{ id: 'a', m: 'v', in: 0, out: 10 }], S, []), S);
});

// 1.95.118: the calm view's strip
test('the strip of the calm view: a block for each caption, close ones joined, cut ones apart, never outside', () => {
  const c = (start, end, text) => ({ start, end, text: text || 'ሰላም' });
  assert.deepStrictEqual(E.stripBlocks([c(1, 2), c(5, 6)], 10, 100), [{ x: 10, w: 10, cut: false }, { x: 50, w: 10, cut: false }]);
  assert.strictEqual(E.stripBlocks([c(1, 2), c(2.1, 3)], 10, 100).length, 1, 'a gap under a pixel and a half is no gap');
  assert.deepStrictEqual(E.stripBlocks([c(1, 2), c(2, 3, '~ሰላም~')], 10, 100).map((b) => b.cut), [false, true]);
  assert.strictEqual(E.stripBlocks([c(1, 2, 'ሰላም ~ናችሁ~')], 10, 100)[0].cut, false, 'one word cut: the caption is still said');
  const last = E.stripBlocks([c(9.99, 12)], 10, 100)[0];
  assert.ok(last.x + last.w <= 100);
  assert.deepStrictEqual([E.stripBlocks([], 10, 100), E.stripBlocks(null, 10, 100), E.stripBlocks([c(0, 1)], 0, 100), E.stripBlocks([c(0, 1)], 10, 0), E.stripBlocks([c(12, 13)], 10, 100)], [[], [], [], [], []]);
  const many = Array.from({ length: 2000 }, (x, i) => c(i, i + 0.95));
  assert.ok(E.stripBlocks(many, 2000, 600).length < 5, 'a long video is a few shapes, not two thousand');
});
console.log('ALL PASS  (' + passed + ' tests)');
