#!/usr/bin/env node
/*
 * test_capcut.js — styled, editable captions in a CapCut project (1.35.0,
 * app/capcut_core.js). The project here is made up: the same shape CapCut 9.x
 * writes, no real project's content.
 *
 * Run:  node tools/test/test_capcut.js
 */
'use strict';
const assert = require('assert');
const C = require('../../app/capcut_core.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  PASS  ' + name); }

// a project: the video trimmed (file 10-40 s) and placed at 5 s, then again
// file 50-60 s at 2x after it; another clip and a text the editor made
function project() {
  return {
    id: 'P', canvas_config: { width: 1080, height: 1920 }, duration: 60e6,
    materials: {
      videos: [{ id: 'V1', path: 'C:/Users/me/Videos/talk.mp4' }, { id: 'V2', path: 'C:/other.mp4' }],
      texts: [{ id: 'T0', type: 'text', content: '{"text":"mine"}' }],
      material_animations: [{ id: 'A0', type: 'sticker_animation', animations: [] }],
    },
    tracks: [
      { id: 'tv', type: 'video', segments: [
        { material_id: 'V1', source_timerange: { start: 10e6, duration: 30e6 }, target_timerange: { start: 5e6, duration: 30e6 }, speed: 1 },
        { material_id: 'V1', source_timerange: { start: 50e6, duration: 10e6 }, target_timerange: { start: 35e6, duration: 5e6 }, speed: 2 },
        { material_id: 'V2', source_timerange: { start: 0, duration: 5e6 }, target_timerange: { start: 40e6, duration: 5e6 }, speed: 1 },
      ] },
      { id: 'tt', type: 'text', name: '', segments: [{ id: 'S0', material_id: 'T0', extra_material_refs: ['A0'] }] },
    ],
  };
}
let seed = 1;
const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const look = C.lookFor('bounce', { size: 1, color: '#FF3B30', emph: 'auto' }, 'C:/Fonts/NotoSansEthiopic-Bold.ttf', true);

test('where the video is on CapCut\'s timeline: trimmed, moved, sped up; the same file however the path is written', () => {
  const pl = C.placements(project(), 'c:\\users\\me\\videos\\TALK.mp4');
  assert.deepStrictEqual(pl.map((p) => [p.src, p.at, p.speed]), [[[10, 40], 5, 1], [[50, 60], 35, 2]]);
  const a = C.placeCue(pl, 12, 14);
  assert.deepStrictEqual([a.start, a.end], [7, 9], 'file 12 s = timeline 7 s');
  const b = C.placeCue(pl, 52, 54);
  assert.deepStrictEqual([b.start, b.end], [36, 37], 'at 2x: half as long');
  assert.strictEqual(C.placeCue(pl, 2, 4), null, 'a part not in the project');
});

test('the text: ★ words and numbers in the highlight colour, ✂ words out', () => {
  const t = C.styledText('ዛሬ *ቡና* ~እ~ 5,000 ብር', look);
  assert.strictEqual(t.text, 'ዛሬ ቡና 5,000 ብር');
  assert.deepStrictEqual(t.ranges, [[3, 5], [6, 11], [12, 14]]);
  const c = JSON.parse(C.contentOf(t, look));
  assert.strictEqual(c.text, t.text);
  assert.deepStrictEqual(c.styles.map((s) => s.range), [[0, 3], [3, 5], [5, 6], [6, 11], [11, 12], [12, 14]], 'every letter has one style');
  assert.deepStrictEqual(c.styles[1].fill.content.solid.color, [1, 0.231, 0.188], 'highlight = the chosen colour');
  assert.deepStrictEqual(c.styles[0].fill.content.solid.color, [1, 1, 1]);
  assert.strictEqual(c.styles[0].font.path, 'C:/Fonts/NotoSansEthiopic-Bold.ttf');
  assert.ok(c.styles[0].strokes && c.styles[0].strokes.length === 1, 'a black outline');
  const off = C.styledText('ዛሬ 5,000', C.lookFor('bounce', { emph: 'off' }, '', true));
  assert.deepStrictEqual(off.ranges, [], '"My ★ only": numbers stay plain');
});

test('the look: size, height (dragged or the style\'s), box', () => {
  const big = C.lookFor('karaoke', { size: 1.5 }, '', true);
  assert.ok(big.fontSize > C.lookFor('karaoke', {}, '', true).fontSize);
  assert.ok(C.lookFor('karaoke', { y: 0.5 }, '', true).y > 0 && C.lookFor('karaoke', { y: 0.5 }, '', true).y < 0.1, 'bottom edge at the middle: centre just above it');
  assert.ok(C.lookFor('karaoke', {}, '', true).y < -0.4, 'the style\'s own place: low');
  const box = C.lookFor('karaoke', { box: true }, '', true);
  assert.strictEqual(box.stroke, '', 'a box, no outline');
});

test('a new track: one text per caption, timed on CapCut\'s timeline, word times; the rest of the project untouched', () => {
  const p = project();
  const before = JSON.stringify(p);
  const cues = [
    { start: 12, end: 14, text: 'ሰላም *ናችሁ*', wt: [[12, 12.8], [13, 14]] },
    { start: 2, end: 3, text: 'not in the project' },
    { start: 52, end: 54, text: 'በፍጥነት' },
    { start: 20, end: 21, text: '~ሁሉ ተቆርጧል~' },
  ];
  const built = C.buildTrack(p, 'C:/Users/me/Videos/talk.mp4', cues, look, { rand });
  assert.deepStrictEqual([built.placed, built.skipped, built.found], [2, 1, 2]);
  const seg = built.track.segments[0];
  assert.deepStrictEqual(seg.target_timerange, { start: 7e6, duration: 2e6 });
  assert.strictEqual(seg.clip.transform.y, look.y);
  const mat = built.texts[0];
  assert.strictEqual(mat.type, 'subtitle');
  assert.strictEqual(seg.material_id, mat.id);
  assert.deepStrictEqual(mat.words, { start_time: [0, 800, 1000], end_time: [800, 1000, 2000], text: ['ሰላም', ' ', 'ናችሁ'] });
  assert.strictEqual(built.track.segments[1].target_timerange.duration, 1e6, 'the 2x part');
  const out = C.addTrack(p, built);
  assert.strictEqual(JSON.stringify(p), before, 'the input is not changed');
  assert.strictEqual(out.tracks.length, 3);
  assert.strictEqual(out.materials.texts.length, 3, 'the editor\'s own text stays');
  assert.strictEqual(out.materials.texts[0].id, 'T0');
  // every reference points at something that exists; ids are unique
  const ids = new Set();
  out.materials.texts.concat(out.materials.material_animations).forEach((m) => { assert.ok(!ids.has(m.id)); ids.add(m.id); });
  out.tracks.forEach((t) => (t.segments || []).forEach((s) => {
    if (t.type !== 'text') return;
    assert.ok(ids.has(s.material_id));
    (s.extra_material_refs || []).forEach((r) => assert.ok(ids.has(r)));
  }));
  // every field CapCut writes for a caption is there
  Object.keys(C.TEMPLATE.text).forEach((k) => assert.ok(k in mat, 'text field ' + k));
  Object.keys(C.TEMPLATE.segment).forEach((k) => assert.ok(k in seg, 'segment field ' + k));
  assert.doesNotThrow(() => JSON.parse(mat.content));
});

test('sending again replaces our track (never doubled); removing leaves the project as it was', () => {
  const p = project();
  const once = C.addTrack(p, C.buildTrack(p, 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሀ' }], look, { rand }));
  const twice = C.addTrack(once, C.buildTrack(once, 'C:/Users/me/Videos/talk.mp4', [{ start: 15, end: 16, text: 'ለ' }], look, { rand }));
  assert.strictEqual(C.ourTracks(twice).length, 1);
  assert.strictEqual(twice.materials.texts.length, 2);
  assert.deepStrictEqual(C.removeOurs(twice), p);
  assert.deepStrictEqual(C.summary(twice).ours, 1);
});

test('1.36: a project with several videos — each video once, pictures skipped; all captions in one track, never overlapping', () => {
  const p = project();
  p.materials.videos.push({ id: 'PH', path: 'C:/pics/a.jpg', type: 'photo' });
  p.tracks[0].segments.push({ material_id: 'PH', source_timerange: { start: 0, duration: 3e6 }, target_timerange: { start: 45e6, duration: 3e6 } });
  assert.deepStrictEqual(C.videosOf(p), ['C:/Users/me/Videos/talk.mp4', 'C:/other.mp4'], 'timeline order, each once, no photo');
  const built = C.buildTrackAll(p, [
    { video: 'C:/Users/me/Videos/talk.mp4', cues: [{ start: 12, end: 14, text: 'ሀ' }, { start: 38, end: 39.5, text: 'ለ' }] },
    { video: 'C:/other.mp4', cues: [{ start: 0.5, end: 2, text: 'ሐ' }] },
  ], look, { rand });
  const segs = built.track.segments;
  assert.deepStrictEqual(segs.map((s) => s.target_timerange.start), [7e6, 33e6, 40.5e6]);
  for (let i = 1; i < segs.length; i++) {
    assert.ok(segs[i - 1].target_timerange.start + segs[i - 1].target_timerange.duration <= segs[i].target_timerange.start, 'no overlap');
  }
  assert.strictEqual(built.texts.length, segs.length);
  assert.ok(segs.every((s, i) => s.material_id === built.texts[i].id && s.extra_material_refs[0] === built.animations[i].id));
  const out = C.addTrack(p, built);
  assert.strictEqual(C.ourTracks(out).length, 1, 'one track for all videos');
});

// 1.94.14: two cues that overlap used to make the earlier caption short, and
// its last words disappeared from CapCut. Keep all the words in one caption.
test('overlapping captions are joined: no words, highlights or word times are lost', () => {
  const p = project();
  const built = C.buildTrackAll(p, [{ video: 'C:/Users/me/Videos/talk.mp4', cues: [
    { start: 12, end: 14, text: 'ሰላም *ለሁላችሁ*', wt: [[12, 12.5], [12.5, 14]] },
    { start: 13.5, end: 15, text: '*እንኳን* ደህና', wt: [[13.5, 14], [14, 15]] },
  ] }], look, { rand });
  assert.strictEqual(built.placed, 1, 'the two overlapping cues became one caption');
  const sg = built.track.segments[0];
  assert.deepStrictEqual([sg.target_timerange.start, sg.target_timerange.duration], [7e6, 3e6], 'the caption covers both cues');
  const mat = built.texts[0], c = JSON.parse(mat.content);
  // 1.95.69: the joined caption is too wide for one line, so it is broken at a space
  assert.strictEqual(c.text.replace(/\n/g, ' '), 'ሰላም ለሁላችሁ እንኳን ደህና', 'every word survived');
  assert.ok(c.text.split('\n').every((l) => C.textEm(l, look.em) <= look.room), 'the joined caption is re-fitted to the line');
  assert.strictEqual(mat.base_content, mat.content, 'the saved original stays in step');
  const at = c.text.indexOf('እንኳን');
  assert.ok(c.styles.some((s) => s.range[0] === at && s.range[1] === at + 'እንኳን'.length), 'the second caption\'s highlight moved with its text');
  assert.strictEqual(c.styles[c.styles.length - 1].range[1], c.text.length, 'the styles cover the joined text');
  assert.deepStrictEqual(mat.words.text, ['ሰላም', ' ', 'ለሁላችሁ', 'እንኳን', ' ', 'ደህና']);
  assert.strictEqual(mat.words.start_time.length, mat.words.text.length);
  assert.ok(mat.words.end_time.every((ms) => ms <= 3000), 'every word fits inside the caption');
  assert.strictEqual(C.addTrack(p, built).tracks.filter((t) => t.name === 'Amharic Captions').length, 1, 'still one caption track');
});

test('1.37: the animation the editor gave ONE caption in CapCut goes on all, fitted to each; Update keeps it; text edits stay', () => {
  const p = project();
  const built = C.buildTrack(p, 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሀ' }, { start: 15, end: 15.5, text: 'ለ' }, { start: 20, end: 23, text: 'ሐ' }], look, { rand });
  let d = C.addTrack(p, built);
  assert.deepStrictEqual(C.chosenAnims(d), {}, 'nothing chosen yet');
  // the editor animates the 2nd caption in CapCut and edits the 3rd's text
  const segs = C.ourTracks(d)[0].segments;
  const am = d.materials.material_animations.find((x) => x.id === segs[1].extra_material_refs[0]);
  am.animations = [{ id: '7664535055594802453', type: 'in', start: 0, duration: 500000, path: 'C:/cache/effect/7664535055594802453/x', resource_id: '7664535055594802453', name: 'Cyan Slide', category_name: 'In' }];
  const t3 = d.materials.texts.find((x) => x.id === segs[2].material_id);
  t3.content = JSON.stringify({ styles: [], text: 'የተስተካከለ' });
  const ch = C.chosenAnims(d);
  assert.strictEqual(ch.in.name, 'Cyan Slide');
  const r = C.spreadAnims(d);
  assert.deepStrictEqual([r.n, r.names], [3, ['Cyan Slide']]);
  const animOn = (dd, i) => dd.materials.material_animations.find((x) => x.id === C.ourTracks(dd)[0].segments[i].extra_material_refs[0]).animations;
  assert.deepStrictEqual(animOn(r.draft, 0).map((x) => [x.name, x.start, x.duration]), [['Cyan Slide', 0, 500000]]);
  assert.deepStrictEqual(animOn(r.draft, 1).map((x) => x.duration), [300000], 'a 0.5 s caption: the animation fits inside');
  assert.strictEqual(JSON.parse(r.draft.materials.texts.find((x) => x.id === C.ourTracks(r.draft)[0].segments[2].material_id).content).text, 'የተስተካከለ', 'text edits made in CapCut stay');
  // in + out together: both fit, out at the end
  const both = C.fitAnims({ in: { name: 'A', type: 'in', duration: 500000 }, out: { name: 'B', type: 'out', duration: 500000 } }, 1000000);
  assert.deepStrictEqual(both.map((x) => [x.type, x.start, x.duration]), [['in', 0, 400000], ['out', 600000, 400000]]);
  // Update (send again) keeps the chosen animation on the new captions
  const again = C.addTrack(r.draft, C.buildTrack(r.draft, 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሀ' }], look, { rand }));
  assert.strictEqual(animOn(again, 0)[0].name, 'Cyan Slide');
  assert.strictEqual(C.ourTracks(again).length, 1);
});

test('1.39: a caption fixed inside CapCut stays on Update (with its look); word fixes are found; a project sent before 1.39 too', () => {
  const p = project();
  const cues = [{ start: 12, end: 14, text: 'ተዎድሮስ ጓዳ' }, { start: 15, end: 17, text: 'ቡና ታሪክ' }, { start: 20, end: 22, text: 'ሰላም' }];
  const sentDraft = C.addTrack(p, C.buildTrack(p, 'C:/Users/me/Videos/talk.mp4', cues, look, { rand }));
  const sent = C.sentMap(sentDraft);
  assert.strictEqual(Object.keys(sent).length, 3);
  // in CapCut: the editor fixes the 1st caption (and makes it blue), rewrites the 3rd
  const d = JSON.parse(JSON.stringify(sentDraft));
  const segs = C.ourTracks(d)[0].segments;
  const m1 = d.materials.texts.find((x) => x.id === segs[0].material_id);
  m1.content = JSON.stringify({ styles: [{ range: [0, 11], fill: { content: { solid: { color: [0, 0, 1] } } } }], text: 'ቴዎድሮስ ጓዳ' });
  m1.text_color = '#0000FF';
  d.materials.texts.find((x) => x.id === segs[2].material_id).content = JSON.stringify({ styles: [], text: 'እንኳን ደህና መጡ ወዳጆች' });
  const edits = C.userEdits(d, sent);
  assert.deepStrictEqual(edits.map((e) => [e.was, e.text]), [['ተዎድሮስ ጓዳ', 'ቴዎድሮስ ጓዳ'], ['ሰላም', 'እንኳን ደህና መጡ ወዳጆች']]);
  assert.deepStrictEqual(C.wordPairs(edits[0].was, edits[0].text), [['ተዎድሮስ', 'ቴዎድሮስ']], 'a word fix is learned');
  assert.deepStrictEqual(C.wordPairs(edits[1].was, edits[1].text), [], 'a rewritten line is not a word fix');
  // Update (the same captions again): both fixes come back, with their look
  const again = C.buildTrack(d, 'C:/Users/me/Videos/talk.mp4', cues, look, { rand });
  const k = C.keepEdits(again, edits);
  assert.deepStrictEqual([k.kept, k.lost.length], [2, 0]);
  assert.strictEqual(C.textOf(again.texts[0]), 'ቴዎድሮስ ጓዳ');
  assert.strictEqual(again.texts[0].text_color, '#0000FF', 'its CapCut look too');
  assert.strictEqual(C.textOf(again.texts[1]), 'ቡና ታሪክ', 'an untouched caption is ours');
  assert.strictEqual(C.textOf(again.texts[2]), 'እንኳን ደህና መጡ ወዳጆች');
  // the editor cut that part away in CapCut: the fix has no place -> reported, not forced in
  const cut = C.buildTrack(d, 'C:/Users/me/Videos/talk.mp4', cues.slice(0, 2), look, { rand });
  assert.strictEqual(C.keepEdits(cut, edits).lost.length, 1);
  // sent before 1.39 (no record): what we would have sent is rebuilt and matched by time
  const exp = C.expectedSent(d, C.buildTrack(d, 'C:/Users/me/Videos/talk.mp4', cues, look, { rand }));
  assert.deepStrictEqual(C.userEdits(d, exp).map((e) => e.text), ['ቴዎድሮስ ጓዳ', 'እንኳን ደህና መጡ ወዳጆች']);
});

test('no personal data in the template (from a real CapCut project)', () => {
  const t = JSON.stringify(C.TEMPLATE);
  assert.ok(!/Users|Desktop|\.ttf|\.mp4/i.test(t), 'no paths');
  assert.strictEqual(C.TEMPLATE.text.content, '');
  assert.strictEqual(C.TEMPLATE.text.type, 'subtitle');
});

// 1.51: CapCut's own animation on every caption, put in by the Studio
test('a CapCut animation on every caption (CapCut fetches the effect by its id)', () => {
  const look = Object.assign(C.lookFor('karaoke', {}, '', true), { ccAnim: 'cyan', ccCache: 'C:\\U\\AppData\\Local\\CapCut\\User Data\\Cache' });
  const b = C.buildTrack(project(), 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሰላም ለሁላችሁ' }, { start: 15, end: 15.2, text: 'ቡና' }], look);
  assert.strictEqual(b.placed, 2);
  const a = b.animations.map((x) => x.animations[0]);
  assert.ok(a.every((x) => x && x.resource_id === '7664535055594802453' && x.name === 'Cyan Slide' && x.type === 'in'));
  assert.strictEqual(a[0].path, 'C:/U/AppData/Local/CapCut/User Data/Cache/effect/7664535055594802453/2924b19ec9232df440d5e31d627934ca');
  assert.strictEqual(a[0].duration, 229800, 'its own length on a long caption');
  assert.strictEqual(a[1].duration, 120000, 'never more than 60 % of a short caption');
  const none = C.buildTrack(project(), 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሰላም' }], C.lookFor('karaoke', {}, '', true));
  assert.deepStrictEqual(none.animations[0].animations, [], 'no choice: no animation');
  assert.strictEqual(C.ccAnimEntry('nope', 'x', 1e6), null);
  // the owner's picks: every one a complete entry
  assert.deepStrictEqual(Object.keys(C.CC_ANIMS), ['cyan', 'showright', 'fadein', 'retrofocus']);
  Object.keys(C.CC_ANIMS).forEach((k) => {
    const e = C.ccAnimEntry(k, 'C:/c', 3e6);
    assert.ok(/^\d{15,}$/.test(e.resource_id) && e.id === e.resource_id && e.type === 'in' && e.name && e.path.indexOf('/effect/' + e.id + '/') > 0, k);
  });
});

// 1.50: two balanced lines in CapCut too
test('two lines: the caption text breaks at the middle space, ★ ranges unchanged', () => {
  assert.strictEqual(C.twoLines('ሰላም ለሁላችሁ እንኳን ደህና መጣችሁ'), 'ሰላም ለሁላችሁ\nእንኳን ደህና መጣችሁ');
  assert.strictEqual(C.twoLines('ቡና'), 'ቡና');
  const one = C.lookFor('karaoke', {}, '', true), two = C.lookFor('karaoke', { lines: 2 }, '', true);
  assert.strictEqual(one.lines, 1); assert.strictEqual(two.lines, 2);
});

// 1.95.130: the light inside the letters. FOUR colours crash CapCut 9.6 the
// moment the caption is drawn: never more than three, whatever the table says
test('light inside the letters: three colours at most, top to bottom, only where it was seen to work', () => {
  Object.keys(C.GRAD).forEach((k) => {
    assert.ok(C.PRO[k], k);
    const look = C.lookFor(k, { light: true }, 'f.ttf', true, undefined, 16 / 9);
    const g = JSON.parse(C.contentOf(C.styledText('ሰላም ለሁሉ', look), look)).styles[0].fill.content;
    assert.strictEqual(g.render_type, 'gradient', k);
    const n = g.gradient.num;
    assert.ok(n >= 2 && n <= 3 && ['alpha', 'percent', 'color'].every((x) => g.gradient[x].length === n), k + ': ' + n + ' colours');
    assert.ok(g.gradient.percent.every((x, i, a) => x >= 0 && x <= 1 && (!i || x > a[i - 1])), k);
    assert.ok(g.gradient.color.every((c) => c.length === 3 && c.every((x) => x >= 0 && x <= 1)), k);
  });
  const four = Object.assign(C.lookFor('klight', { light: true }, '', true), { grad: 'FF0000 00FF00 0000FF FFFFFF' });
  assert.strictEqual(JSON.parse(C.contentOf(C.styledText('ሰላም', four), four)).styles[0].fill.content.gradient.num, 3);
  const of = (t, look) => C.contentOf(C.styledText(t, look), look);
  const type = (k, o) => JSON.parse(of('ሰላም', C.lookFor(k, o, '', true))).styles[0].fill.content.render_type;
  assert.strictEqual(type('kmoon', {}), 'solid', 'another CapCut: one colour, as before');
  assert.strictEqual(type('kmoon', { light: true, text: '#FF0000' }), 'solid', "the person's own colour is that colour");
  assert.strictEqual(type('probold', { light: true }), 'solid');
  const key = JSON.parse(of('ሰላም *ኢትዮጵያ* ነው', C.lookFor('kgold', { light: true }, '', true))).styles.map((s) => s.fill.content.render_type);
  assert.deepStrictEqual(key, ['solid', 'gradient', 'solid'], 'Key word: only that word');
  assert.deepStrictEqual([['9.3.0.3970', '9.6.0.4097', 'CapCut.exe'], ['10.0.0.1'], ['9.5.0.4050'], ['CapCut.exe'], [], null].map(C.canGradient), [true, true, false, false, false, false]);
});
test("CapCut's projects in another folder, as its settings file says", () => {
  assert.strictEqual(C.customDrafts('[General]\nx=1\ncurrentCustomDraftPath=D:\\\\My CapCut\\\\\\x12a0\\x121b\\x122d\r\ny=2'), 'D:\\My CapCut\\አማር');
  assert.strictEqual(C.customDrafts('[General]\nx=1'), '');
  assert.strictEqual(C.customDrafts(''), '');
});

// 1.44: a NEW CapCut project with the video + the captions (CapCut opened once)
test('a new CapCut project: the video, the captions, every file CapCut reads', () => {
  const sk = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'capcut_new.json'), 'utf8'));
  const flat = JSON.stringify(sk);
  assert.ok(!/ROG|Users\/|device_id":"[0-9a-f]/.test(flat), 'the skeleton has no one\'s paths or device ids');
  let n = 0; const rand = () => ((n = (n * 9301 + 49297) % 233280) / 233280);
  const nd = C.newDraft(sk, { path: 'C:\\Users\\me\\Videos\\talk.mp4', dur: 28.1, w: 576, h: 1024, audio: true },
    { root: 'C:\\Users\\me\\AppData\\Local\\CapCut\\User Data\\Projects\\com.lveditor.draft', name: 'talk · Amharic', now: 1792433936712808 }, rand);
  const d = nd.draft;
  assert.deepStrictEqual([d.canvas_config.width, d.canvas_config.height], [1080, 1920], 'a tall video = a tall project');
  assert.strictEqual(d.duration, 28100000);
  const v = d.materials.videos[0], seg = d.tracks[0].segments[0];
  assert.strictEqual(v.path, 'C:/Users/me/Videos/talk.mp4');
  assert.strictEqual(seg.material_id, v.id);
  assert.deepStrictEqual(seg.target_timerange, { start: 0, duration: 28100000 });
  assert.strictEqual(seg.extra_material_refs.length, 6);
  seg.extra_material_refs.forEach((id) => assert.ok(Object.keys(d.materials).some((k) => (d.materials[k] || []).some((m) => m.id === id)), 'ref ' + id));
  // our captions go in like in any project
  const look = C.lookFor('karaoke', {}, '', true);
  const built = C.buildTrack(d, 'C:/Users/me/Videos/talk.mp4', [{ start: 1, end: 2, text: 'ሰላም' }, { start: 30, end: 31, text: 'after the end' }], look);
  assert.strictEqual(built.placed, 1);
  const files = nd.files(C.addTrack(d, built));
  const meta = JSON.parse(files['draft_meta_info.json']);
  assert.strictEqual(meta.draft_name, 'talk · Amharic');
  assert.strictEqual(meta.draft_fold_path, 'C:/Users/me/AppData/Local/CapCut/User Data/Projects/com.lveditor.draft/talk · Amharic');
  assert.strictEqual(meta.draft_materials[0].value[0].file_Path, 'C:/Users/me/Videos/talk.mp4');
  assert.strictEqual(meta.draft_materials[0].value[0].id, v.local_material_id);
  const proj = JSON.parse(files['Timelines/project.json']);
  assert.strictEqual(proj.main_timeline_id, d.id);
  assert.strictEqual(files['Timelines/' + d.id + '/draft_content.json'], files['draft_content.json'], 'the timeline copy = the project');
  assert.strictEqual(JSON.parse(files['timeline_layout.json']).dockItems[0].timelineIds[0], d.id);
  assert.strictEqual(JSON.parse(files['draft_virtual_store.json']).draft_virtual_store[1].value[0].child_id, v.local_material_id);
  assert.ok(/draft_create_time=1792433936/.test(files.draft_settings));
  assert.strictEqual(C.ourTracks(JSON.parse(files['draft_content.json'])).length, 1, 'Update finds our track later');
  const wide = C.newDraft(sk, { path: 'a.mp4', dur: 1, w: 1920, h: 1080 }, { root: 'R', name: 'x' }, rand).draft.canvas_config;
  assert.deepStrictEqual([wide.width, wide.height], [1920, 1080]);
});

test('a new project name never takes an existing one', () => {
  assert.strictEqual(C.freeName('talk · Amharic', ['0824', 'Talk · Amharic']), 'talk · Amharic (2)');
  assert.strictEqual(C.freeName('a/b:c?', []), 'a b c');
  assert.strictEqual(C.freeName('', []), 'Amharic Captions');
  assert.strictEqual(C.freeName('x', ['x', 'x (2)']), 'x (3)');
});

test('1.95.47 Send to CapCut takes the EDIT: frame, cuts, speed, face-follow and zoom keyframes, captions through the cuts', () => {
  const E = require('../../app/studio_edit_core.js');
  const sk = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '../../app/capcut_new.json'), 'utf8'));
  const vid = 'C:/v/talk.mp4';
  const media = { a: { path: vid, w: 1280, h: 720, video: true, audio: true, dur: 900 } };
  const clips = [{ id: '1', m: 'a', in: 30, out: 35, rf: { mode: 'face' }, rfk: [[30, 0.25, 0.5], [34, 0.75, 0.5]] },
    { id: '2', m: 'a', in: 100, out: 105 }, { id: '3', m: 'a', in: 200, out: 210, speed: 2 }];
  const zm = [{ start: 11, in: 0, out: 3, style: 'creep', amt: 1.5, fx: 0.5, fy: 0.4 }];
  const plan = E.capcutPlan(clips, media, '9:16', zm);
  const nd = C.editDraft(sk, plan, { root: 'C:/drafts', name: 't', now: 1e15 }, () => 0.5);
  const d = nd.draft;
  assert.deepStrictEqual([d.canvas_config.width, d.canvas_config.height], [1080, 1920], 'the 9:16 frame, not the file\'s 16:9');
  assert.strictEqual(d.duration, 15e6);
  const segs = d.tracks[0].segments;
  assert.deepStrictEqual(segs.map((s) => [s.source_timerange.start / 1e6, s.target_timerange.start / 1e6, s.target_timerange.duration / 1e6, s.speed]),
    [[30, 0, 5, 1], [100, 5, 5, 1], [200, 10, 5, 2]], 'every clip where the edit has it');
  assert.strictEqual(d.materials.videos.length, 1, 'one file, one material');
  assert.strictEqual(d.materials.speeds.length, 3);
  assert.strictEqual(d.materials.speeds[2].speed, 2);
  // fills the tall frame (CapCut scale 1 = the whole picture inside it)
  assert.ok(Math.abs(segs[1].clip.scale.x - 1920 / 607.5) < 0.01 && segs[1].clip.transform.x === 0 && !segs[1].common_keyframes.length);
  // face-follow: the picture glides from its left part to its right part
  // (measured in CapCut 9.6: time_offset = the FILE's microsecond)
  const px = segs[0].common_keyframes.find((k) => k.property_type === 'KFTypePositionX').keyframe_list;
  assert.ok(px[0].values[0] > 1.5 && px[px.length - 1].values[0] < -1.5);
  assert.strictEqual(px[0].time_offset, 30e6);
  // the zoom on the 2x clip: in and back out, at the file's seconds
  const sc = segs[2].common_keyframes.find((k) => k.property_type === 'KFTypeScaleX').keyframe_list;
  const top = sc.reduce((a, b) => (b.values[0] > a.values[0] ? b : a));
  assert.ok(top.values[0] > segs[2].clip.scale.x * 1.45 && sc[sc.length - 1].values[0] === sc[0].values[0]);
  assert.ok(top.time_offset > 200e6 + 2e6 && top.time_offset < 210e6, 'file time, at 2x');
  assert.ok(segs[2].common_keyframes.some((k) => k.property_type === 'KFTypePositionY'), 'towards the face (fy 0.4)');
  // the captions follow the cuts: a caption of a cut-out part is left out
  const look = C.lookFor('bold', {}, '', true, null);
  const b = C.buildTrackAll(d, [{ video: vid, cues: [{ start: 31, end: 33, text: 'a' }, { start: 60, end: 62, text: 'gone' }, { start: 202, end: 206, text: 'c' }] }], look);
  assert.strictEqual(b.placed, 2);
  assert.deepStrictEqual(b.track.segments.map((s) => [s.target_timerange.start / 1e6, s.target_timerange.duration / 1e6]), [[1, 2], [11, 2]]);
  // the files CapCut reads, all of them
  const f = nd.files(C.addTrack(d, b));
  ['draft_content.json', 'draft_meta_info.json', 'draft_settings', 'Timelines/project.json'].forEach((k) => assert.ok(f[k], k));
  assert.strictEqual(JSON.parse(f['draft_meta_info.json']).draft_materials[0].value.length, 1);
});
test('1.95.47 CapCut captions as big as the MP4\'s (measured in CapCut 9.6)', () => {
  assert.strictEqual(C.lookFor('bold', {}, '', true, null).fontSize, 23);
  assert.strictEqual(C.lookFor('bold', {}, '', false, null).fontSize, 6.4);
  assert.ok(C.lookFor('word', {}, '', true, null).fontSize > C.lookFor('cinema', {}, '', true, null).fontSize * 2, 'each style its own size');
  assert.strictEqual(C.lookFor('bold', { size: 'l' }, '', true, null).fontSize, 27.6);
  assert.ok(C.lookFor('nosuch', {}, '', true, null).fontSize > 15);
});
test('1.95.49 B-roll, photos and music go to CapCut: own tracks, the MP4\'s place, size and level', () => {
  const E = require('../../app/studio_edit_core.js');
  const sk = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '../../app/capcut_new.json'), 'utf8'));
  assert.ok(sk.audioMaterial && sk.audioSegment && sk.audioTrack && sk.audioExtras.audio_fades && sk.photoFields.type === 'photo', 'CapCut 9.6\'s own music and photo fields');
  const media = { v: { path: 'C:/v.mp4', w: 1280, h: 720, video: true, dur: 60 }, b: { path: 'C:/b.mp4', w: 1920, h: 1080, video: true, audio: true, dur: 8 },
    p: { path: 'C:/p.png', w: 1600, h: 1200, image: true }, mu: { path: 'C:/m.m4a', dur: 60, audio: true } };
  const st = { clips: [{ id: 'c', m: 'v', in: 0, out: 30 }], trk: { ov: [{}, {}, { hide: true }] },
    ovl: [{ id: 'o1', m: 'b', in: 0, out: 4, start: 8, layout: 'blur', row: 1, volume: 0.5, ain: 'zoom' }, { id: 'o2', m: 'p', in: 0, out: 30, start: 0, scale: 0.2133, x: 0.3533, y: -0.355 },
      { id: 'o3', m: 'b', in: 1, out: 3, start: 20, layout: 'top', row: 1 }, { id: 'hid', m: 'b', in: 0, out: 2, start: 2, row: 2 }],
    mus: [{ id: 'm', m: 'mu', in: 0, out: 60, start: 0, volume: 0.47 }] };
  const plan = E.capcutPlan(st.clips, media, '9:16', [], E.trackedState(st));
  assert.strictEqual(plan.ovs.length, 4, 'a hidden track stays out; blur = the picture twice');
  const ph = plan.ovs.find((o) => o.image);
  assert.deepStrictEqual([ph.x, ph.y, ph.sw, ph.sh, ph.lane], [807, 192, 230, 172, 0], 'the photo where the MP4 has it');
  const bl = plan.ovs.filter((o) => o.at === 8);
  assert.deepStrictEqual(bl.map((o) => [o.y, o.sh, o.lane, o.volume]), [[0, 1920, 1, 0], [656, 608, 2, 0.5]], 'blur: a filled copy under the whole picture; its sound once');
  assert.deepStrictEqual(bl[0].crop, [0.3418, 0, 0.6582, 1]);
  assert.deepStrictEqual(plan.mus.map((o) => [o.gain, o.fadeIn, o.fadeOut, o.len]), [[0.188, 1, 2, 30]], 'the music at its level under the voice, cut at the end');
  assert.deepStrictEqual(plan.left.sort(), ['anim', 'blur']);
  const d = C.editDraft(sk, plan, { root: 'C:/drafts', name: 't', now: 1e15 }, () => 0.5).draft;
  assert.deepStrictEqual(d.tracks.map((t) => [t.type, t.segments.length]), [['video', 1], ['video', 1], ['video', 2], ['video', 1], ['audio', 1]]);
  const pseg = d.tracks[1].segments[0], pm = d.materials.videos.find((m) => m.path === 'C:/p.png');
  assert.strictEqual(pm.type, 'photo');
  assert.strictEqual(pm.duration, 10800000000, 'a photo as CapCut keeps one');
  assert.ok(Math.abs(pseg.clip.scale.x - 0.213) < 0.002 && Math.abs(pseg.clip.transform.x - 0.7074) < 0.001 && Math.abs(pseg.clip.transform.y - 0.7104) < 0.001);
  const cov = d.tracks[2].segments[0], cm = d.materials.videos.filter((m) => m.path === 'C:/b.mp4')[0];
  assert.strictEqual(cm.crop.upper_left_x, 0.3418, 'the filled copy is cut to the frame');
  assert.ok(Math.abs(cov.clip.scale.x - 1) < 0.002 && cov.volume === 0, 'CapCut 1 = the cut picture filling the tall frame (measured)');
  const top = d.tracks[2].segments[1];
  assert.ok(Math.abs(top.clip.transform.y - 0.5) < 0.001 && Math.abs(top.target_timerange.start - 20e6) < 1, 'the top half');
  const a = d.tracks[4].segments[0], fade = d.materials.audio_fades[0];
  assert.deepStrictEqual([a.volume, fade.fade_in_duration, fade.fade_out_duration, a.target_timerange.duration], [0.188, 1e6, 2e6, 30e6]);
  assert.strictEqual(d.materials.audios[0].path, 'C:/m.m4a');
  const note = E.sendNote(plan, { txt: [{}] }, false);
  assert.ok(/3 pictures on top/.test(note.came) && /music/.test(note.came) && /titles/.test(note.left) && /blur/.test(note.left), note.came + ' | ' + note.left);
  assert.ok(/ተደራቢ ምስሎች/.test(E.sendNote(plan, {}, true).came));
});

test('1.95.53 captions follow the frame shape: square as big as the MP4 (was 0.11 of the frame against 0.19), 4:5 not 40% too big', () => {
  const at = (portrait, hw) => C.lookFor('highlight', {}, '', portrait, null, hw).fontSize;
  assert.strictEqual(at(true, 1920 / 1080), C.lookFor('highlight', {}, '', true, null).fontSize, '9:16 unchanged');
  assert.strictEqual(at(false, 1080 / 1920), C.lookFor('highlight', {}, '', false, null).fontSize, '16:9 unchanged');
  assert.strictEqual(at(false, 1), 11.1, 'square: 6.2 x 16/9 (measured: 0.20 of the frame in CapCut, 0.19 in the MP4)');
  assert.ok(Math.abs(at(true, 1350 / 1080) - 22.2 * 1.25 / (16 / 9)) < 0.11, '4:5: the 9:16 size x 1.25 / 1.78');
});

test('1.95.52 a 16:9 title is as wide in CapCut as in the MP4 (measured: 0.204 of the frame at 213, 0.218 at 228)', () => {
  assert.strictEqual(C.ccTitleSize(100, 1920, 1080), 11.9, 'wide frames use 228');
  assert.strictEqual(C.ccTitleSize(100, 1080, 1920), 20.1, 'tall frames keep 217');
  assert.strictEqual(C.ccTitleSize(100, 1080, 1080), 19.9, 'square keeps 215');
});

test('1.95.50 titles go to CapCut as editable text: the MP4\'s words, place, size, box', () => {
  const E = require('../../app/studio_edit_core.js');
  const sk = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '../../app/capcut_new.json'), 'utf8'));
  const media = { v: { path: 'C:/v.mp4', w: 1080, h: 1920, video: true, dur: 60 } };
  const st = { clips: [{ id: 'c', m: 'v', in: 0, out: 30 }],
    txt: [{ id: 'a', preset: 'title', start: 2, in: 0, out: 3, text: 'ሰላም ለሁላችሁ', font: 'sans' },
      { id: 'b', preset: 'lower', start: 6, in: 0, out: 4, text: 'ካሌብ', sub: 'የቪዲዮ ፈጣሪ', font: 'sans' },
      { id: 'c', tpl: 'studio', start: 12, in: 0, out: 3, text: 'ትልቅ ዜና', bg: 'pill', accent: '#FFD60A', color: '#111111', font: 'sansblack' },
      { id: 'e', tpl: 'hook', start: 20, in: 0, out: 3 },
      { id: 'late', preset: 'title', start: 29, in: 0, out: 5, text: 'መጨረሻ' }] };
  const plan = E.capcutPlan(st.clips, media, '9:16', [], E.trackedState(st));
  const T = plan.titles;
  assert.ok(!T.some((x) => x.id === 'e'), 'a template with no words is not in the MP4, so not sent');
  const a = T.find((x) => x.id === 'a');
  assert.deepStrictEqual([a.text, a.at, a.len, a.cx, a.cy, a.ow], ['ሰላም ለሁላችሁ', 2, 3, 540, 960, 5], 'the title in the middle, its time, its outline');
  assert.deepStrictEqual(T.filter((x) => x.id === 'b').map((x) => x.text), ['ካሌብ', 'የቪዲዮ ፈጣሪ'], 'a lower third = the name and the line under it');
  const c = T.find((x) => x.id === 'c');
  assert.strictEqual(c.bg, '#FFD60A', 'the pill\'s colour behind the words');
  assert.strictEqual(T.find((x) => x.id === 'late').len, 1, 'cut at the end of the edit');
  let n = 0;
  const d = C.editDraft(sk, plan, { root: 'C:/drafts', name: 't', now: 1e15 }, () => ((++n * 7919) % 10007) / 10007).draft;
  const tracks = d.tracks.filter((t) => t.name === C.TITLES_NAME);
  assert.ok(tracks.length >= 2, 'lines at the same time on tracks of their own');
  const segs = [].concat(...tracks.map((t) => t.segments));
  assert.strictEqual(segs.length, T.length);
  const mat = (s) => d.materials.texts.find((m) => m.id === s.material_id);
  const sa = segs.find((s) => JSON.parse(mat(s).content).text === 'ሰላም ለሁላችሁ');
  assert.deepStrictEqual([sa.target_timerange.start, sa.clip.transform.x, sa.clip.transform.y], [2e6, 0, 0]);
  assert.strictEqual(mat(sa).font_size, C.ccTitleSize(a.em, 1080, 1920));
  assert.ok(mat(sa).check_flag & 8, 'the outline is on');
  const sc = segs.find((s) => JSON.parse(mat(s).content).text === 'ትልቅ ዜና');
  assert.ok(mat(sc).check_flag & 16 && mat(sc).background_color === '#FFD60A', 'the box is on (CapCut 9.6 needs bit 16)');
  assert.ok(/(\d+) titles? \(as text you can edit\)/.test(E.sendNote(plan, st, false).came), 'the note says the titles came');
  assert.ok(/titles/.test(E.sendNote(plan, st, false, () => ({})).left), 'DaVinci: titles stay in the MP4 (said)');
});
// 1.95.69: CapCut wraps Amharic letter by letter ("ሶስት ል / ጆች" in the owner's
// live test), so every caption reaches CapCut already broken at spaces
test('1.95.69: long Amharic captions are broken at spaces, no line wider than CapCut\'s room', () => {
  const sample = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'sample', 'amharic_sample.json'), 'utf8')).cues;
  const NOTO = 'C:/Users/me/AppData/Local/Microsoft/Windows/Fonts/NotoSansEthiopic-Bold.ttf';
  // the live test: «ደማቅ» on the 720x1280 sample = size 23 on 9:16; CapCut broke after 7.75 em, before 7.98 em
  const bold = C.lookFor('bold', {}, NOTO, true, undefined, 1280 / 720);
  assert.strictEqual(bold.fontSize, 23);
  assert.ok(bold.room > 7 && bold.room < 7.75, 'the room is just inside what CapCut showed: ' + bold.room);
  assert.ok(C.textEm('አንድ አባት ሶስት ል', bold.em) > 7.2 && C.textEm('አንድ አባት ሶስት ልጆ', bold.em) > 7.9, 'letter widths match what CapCut drew');
  const long = 'አላሾፈም፣ እውነቱን ነው፤ እኔ ፈላስፋ አይደለሁም። ነገር ግን ጣፋጭ ትወድ ነበር፤ በአራተኛውም ቀን ይህንኑ አደረገ። መንገዱ ግን አልጋ በአልጋ አልነበረም።';
  const fonts = [NOTO, 'C:/f/Menbere-Bold.ttf', 'C:/f/yebse.ttf', 'C:/f/NotoSerifEthiopic-Black.ttf', 'C:/f/my-own-font.ttf', ''];
  const styles = ['bold', 'word', 'pop', 'karaoke', 'cinema'];
  const shapes = [[true, 16 / 9], [false, 9 / 16], [true, 1], [true, 5 / 4]];
  let broken = 0;
  fonts.forEach((fp) => styles.forEach((st) => shapes.forEach(([portrait, hw]) => [1, 2].forEach((lines) => {
    const lk = C.lookFor(st, { lines, size: st === 'word' ? 'xl' : 1 }, fp, portrait, undefined, hw);
    sample.map((c) => c.text).concat([long]).forEach((raw) => {
      const t = C.styledText(raw, lk).text;
      const out = C.fitLines(t, lk);
      const where = st + ' ' + (fp || 'default') + ' ' + hw.toFixed(2) + ' lines=' + lines + ': ' + JSON.stringify(out);
      assert.strictEqual(out.length, t.length, 'one character for one: ' + where);
      for (let i = 0; i < t.length; i++) if (out[i] !== t[i]) assert.ok(t[i] === ' ' && out[i] === '\n', 'a break only where a space was: ' + where);
      const ls = out.split('\n');
      ls.forEach((l) => assert.ok(C.textEm(l, lk.em) <= lk.room || !/ /.test(l), 'no line wider than the room: ' + where));
      ls.forEach((l) => assert.ok(l.length && l[0] !== ' ' && l[l.length - 1] !== ' ', 'no empty or padded line: ' + where));
      if (lines === 2 && / /.test(t)) assert.ok(ls.length >= 2, 'the 2-line option still gives two lines: ' + where);
      if (lines === 1 && C.textEm(t, lk.em) <= lk.room) assert.strictEqual(out, t, 'a caption that fits stays on one line: ' + where);
      if (ls.length > 1) broken++;
    });
  }))));
  assert.ok(broken > 100, 'long captions really were broken (' + broken + ')');
  // the owner's three captions, no longer cut inside a word
  const got = sample.map((c) => C.fitLines(C.styledText(c.text, bold).text, bold));
  assert.ok(got.every((x) => x.split('\n').every((l) => C.textEm(l, bold.em) <= 7.75)), 'every line fits CapCut\'s measured 7.75 em: ' + JSON.stringify(got));
  assert.deepStrictEqual(got[0].split('\n'), ['አንድ አባት ሶስት', 'ልጆች ነበሩት።']);
  assert.ok(!/ል\nጆ|ይ\nህ|አይ\nደ/.test(got.join('|')), 'no word cut in two');
  // balanced: the lines of one caption are close in width
  const two = got[3].split('\n').map((l) => C.textEm(l, bold.em));
  assert.ok(Math.abs(two[0] - two[1]) < 2, 'balanced lines: ' + got[3]);
  // a single word wider than the room stays whole
  assert.strictEqual(C.fitLines('ሀሀሀሀሀሀሀሀሀሀሀሀሀሀሀሀ', bold), 'ሀሀሀሀሀሀሀሀሀሀሀሀሀሀሀሀ');
});

test('1.95.69: the breaks reach CapCut, the ★ ranges stay on their words, the outline / box flags are on', () => {
  const NOTO = 'C:/Fonts/NotoSansEthiopic-Bold.ttf';
  const lk = C.lookFor('bold', {}, NOTO, true, undefined, 16 / 9);
  const p = project();
  const built = C.buildTrackAll(p, [{ video: 'C:/Users/me/Videos/talk.mp4', cues: [
    { start: 12, end: 15, text: 'አላሾፈም፣ እውነቱን ነው፤ እኔ *ፈላስፋ* አይደለሁም 5,000 ብር' },
  ] }], lk, { rand });
  const mat = built.texts[0], c = JSON.parse(mat.content);
  assert.ok(/\n/.test(c.text), 'broken into lines: ' + JSON.stringify(c.text));
  assert.ok(c.text.split('\n').every((l) => C.textEm(l, lk.em) <= lk.room));
  ['ፈላስፋ', '5,000', 'ብር'].forEach((w) => {
    const at = c.text.indexOf(w);
    assert.ok(c.styles.some((s) => s.range[0] === at && s.range[1] === at + w.length && s.fill.content.solid.color.join() === C.rgb(lk.highlight).join()), w + ' keeps its highlight');
  });
  assert.ok(c.styles.every((s) => s.bold && s.strokes && s.strokes.length), 'bold + the black outline on every range');
  assert.strictEqual(mat.check_flag & 8, 8, 'the outline bit is on');
  assert.strictEqual(mat.check_flag & 16, 0, 'no box');
  const boxed = C.buildTrack(project(), 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሰላም' }], C.lookFor('karaoke', { box: true }, NOTO, true)).texts[0];
  assert.strictEqual(boxed.check_flag & 24, 16, 'a box style: the box bit, no outline');
  // sending again: our own line breaks are not "the editor changed this caption"
  const d = C.addTrack(project(), built);
  const sent = C.sentMap(d);
  const id = Object.keys(sent)[0];
  sent[id] = sent[id].replace(/\n/g, ' ');           // sent by 1.95.68 (one line); CapCut kept it
  const m = d.materials.texts.find((x) => x.id === mat.id);
  assert.strictEqual(C.userEdits(d, sent).length, 0, 'only line breaks differ: no edit');
  m.content = m.content.replace('ፈላስፋ', 'ፈላስፋዎች');
  assert.strictEqual(C.userEdits(d, sent).length, 1, 'a real word change is still kept');
});
test('1.95.100 the eight Pro looks reach CapCut as they are: colours, box, weight, size', () => {
  const py = require('fs').readFileSync(require('path').join(__dirname, '../../amh_styles.py'), 'utf8');
  const V = require('../../app/davinci_core.js');
  assert.strictEqual(Object.keys(C.PRO).length, 81);
  assert.deepStrictEqual(V.PRO, C.PRO, 'DaVinci has the same table');
  for (const id of Object.keys(C.PRO)) {
    const line = py.match(new RegExp('^    "' + id + '": .*$', 'm'))[0], p = C.PRO[id];
    const v = (k) => (line.match(new RegExp('"' + k + '": "?([^",}]+)')) || [])[1];
    assert.deepStrictEqual([p.text, p.hl], [v('text'), v('accent')], id);
    assert.deepStrictEqual([p.box, p.box && p.boxA], [v('box'), v('box') && Number(v('box_a'))], id + ' box');
    assert.strictEqual(C.PHRASE[id], Number(v('words')), id + ' words on screen');
    if (p.edge) assert.strictEqual(p.edge, v('outline'));
    // DaVinci gets whole captions, so there One word takes Bold's size
    assert.deepStrictEqual(V.STYLE_SIZE[id], C.STYLE_SIZE[id === 'prooneword' ? 'probold' : id], id + ' size');
    assert.ok(Math.abs(C.STYLE_SIZE[id][0] - v('size') * 0.065) < 0.0012 && Math.abs(C.STYLE_SIZE[id][1] - v('size_wide') * 0.06) < 0.0012, id + ' size as in the MP4');
  }
  const mat = (id, o) => C.buildTrack(project(), 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሰላም *ቡና*' }], C.lookFor(id, o || {}, '', true)).texts[0];
  const gold = JSON.parse(mat('progold').content).styles;
  assert.deepStrictEqual([gold[0].fill.content.solid.color, gold[0].bold], [C.rgb('#F3D38A'), undefined], 'gold letters, their own weight');
  const tv = mat('protv');
  assert.deepStrictEqual([tv.background_color, tv.background_alpha, tv.check_flag & 24], ['#0B0D12', 0.72, 16], 'TV box keeps its box');
  assert.strictEqual(mat('protv', { box_col: '#112233' }).background_color, '#112233', 'and the editor\'s own box colour');
  assert.strictEqual(C.lookFor('progold', { text: '#FF0000' }, '', true).color, '#FF0000', 'Customize wins');
});

test('1.95.101 a Pro look in CapCut: soft shadow, no hard edge, and one line where the MP4 has one', () => {
  const F = 'C:/x/NotoSansEthiopic-Black.ttf';
  const mat = (id, o) => C.buildTrack(project(), 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሰላም *ቡና*' }], C.lookFor(id, o || {}, F, true)).texts[0];
  const m = mat('probold'), st = JSON.parse(m.content).styles;
  assert.deepStrictEqual([m.check_flag & 8, m.check_flag & 32, m.has_shadow, m.shadow_alpha, m.shadow_distance], [0, 32, true, 0.6, 4]);
  assert.ok(st.every((s) => s.shadows.length === 1 && s.shadows[0].diffuse === 0.035 && !(s.strokes || []).length));
  assert.strictEqual(mat('protv').check_flag & 32, 0, 'the box has no shadow');
  assert.strictEqual(mat('probold', { shadow: 0 }).check_flag & 32, 0, 'Customize: no shadow');
  assert.strictEqual(mat('probold', { outline: 0.05 }).check_flag & 8, 8, 'Customize: an outline');
  const old = mat('bold');
  assert.deepStrictEqual([old.check_flag & 40, !!old.has_shadow], [8, false], 'the older looks as before');
  const room = (f) => C.lookFor('probold', {}, f, true, undefined, 1920 / 1080).room;
  assert.ok(room(F) > room('C:/x/NotoSerifEthiopic-Black.ttf') && room('C:/x/NotoSerifEthiopic-Black.ttf') > room('C:/x/Other.ttf'));
});

test('every Pro look\'s own font is measured, and a short phrase stays on one line', () => {
  // Voice, Silk, Key word and Card use SemiBold: it had no row and broke early
  const semi = C.lookFor('kgold', {}, 'C:/x/NotoSansEthiopic-SemiBold.ttf', true, undefined, 1920 / 1080);
  assert.deepStrictEqual(semi.em, C.FONT_EM['notosansethiopic-semibold.ttf']);
  assert.ok(semi.em[0] < C.FONT_EM['notosansethiopic-medium.ttf'][0]);
  assert.strictEqual(C.fitLines('ነገር ግን ጣፋጭ', semi), 'ነገር ግን ጣፋጭ');
  ['Medium', 'Black', 'SemiBold'].forEach((w) => assert.ok(C.FONT_EM['notosansethiopic-' + w.toLowerCase() + '.ttf'], w));
});

test('captions reach CapCut as the look shows them: short, one line, one editable text each, nothing lost', () => {
  const S = 'C:/x/NotoSansEthiopic-SemiBold.ttf', cues = [
    { start: 0.66, end: 3.3, text: 'አንድ አባት ሶስት ልጆች ነበሩት። በ 2018 ብዙ ሰው', wt: [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => [0.66 + i * 0.29, 0.9 + i * 0.29]) },
    { start: 4, end: 6, text: 'ያለ ቃላት ጊዜ የመጣ ረጅም ካፕሽን' }];
  for (const [hw, id] of [[16 / 9, 'kgold'], [9 / 16, 'kgold'], [1, 'probold'], [16 / 9, 'procinema']]) {
    const lk = C.lookFor(id, {}, S, hw > 1, undefined, hw), out = C.phraseCues(cues, id, lk);
    const plain = (t) => t.replace(/\*/g, '');
    assert.strictEqual(out.map((c) => plain(c.text)).join(' '), cues.map((c) => c.text).join(' '), 'every word, in order');
    assert.ok(out.every((c) => C.fitLines(plain(c.text), lk).indexOf('\n') < 0), id + ': one line each');
    assert.ok(out.every((c, i) => c.end > c.start && (!i || c.start >= out[i - 1].end - 1e-9)), 'in time, never over each other');
    assert.deepStrictEqual([out[0].start, out[out.length - 1].end], [0.66, 6]);
    assert.ok(!out.some((c) => /።./.test(plain(c.text))), 'never past the end of a sentence');
    assert.ok(out.filter((c) => c.wt).every((c) => c.wt.length === c.text.split(' ').length), 'word times stay on their words');
  }
  const lk = C.lookFor('kgold', {}, S, true, undefined, 16 / 9);
  assert.ok(C.phraseCues(cues, 'kgold', lk)[0].text.indexOf('*') >= 0, 'Key word: one word in the look\'s colour');
  const st = JSON.parse(C.buildTrack(project(), 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'ሰላም *ቡና*' }], lk).texts[0].content).styles;
  assert.ok(/NotoSerifEthiopic-Black/.test(st[1].font.path) && /SemiBold/.test(st[0].font.path), 'and in its own font');
  assert.ok(C.phraseCues(cues, 'kgold', C.lookFor('kgold', { emph: 'off' }, S, true)).every((c) => c.text.indexOf('*') < 0), 'key words off in Customize');
  assert.strictEqual(C.phraseCues(cues, 'bold', C.lookFor('bold', {}, S, true)), cues, 'the older looks as before');
  // a single word wider than the line: smaller, never broken inside the word
  const one = C.lookFor('prooneword', {}, 'C:/x/NotoSansEthiopic-Black.ttf', true, undefined, 16 / 9);
  const big = C.buildTrack(project(), 'C:/Users/me/Videos/talk.mp4', [{ start: 12, end: 14, text: 'እንደሚያስፈልጋቸውም' }], one).texts[0];
  assert.ok(big.font_size < one.fontSize && big.font_size > 5);
});

// 1.95.131: the light moves (keyframes on the spread and the angle only: with
// keyframes on the colours, a colour picked in CapCut would hold for a moment)
test('the light inside the letters moves, and the colours themselves have no keyframes', () => {
  const S = 'C:/x/NotoSansEthiopic-SemiBold.ttf', seg = (id, o, text, end) => C.buildTrack(project(), 'C:/Users/me/Videos/talk.mp4',
    [{ start: 12, end: end || 15, text: text || 'ሰላም ቡና' }], C.lookFor(id, o, S, true, undefined, 16 / 9)).track.segments[0];
  Object.keys(C.GRAD).concat('ksilk', 'kgold').forEach((id) => {
    const s = seg(id, { light: true }, 'ሰላም *ቡና*'), kf = s.common_keyframes;
    assert.deepStrictEqual(kf.map((k) => k.property_type), ['KFTypeTextGradientPercent', 'KFTypeTextGradientAngle'], id);
    kf.forEach((k) => {
      const at = k.keyframe_list.map((x) => x.time_offset);
      assert.ok(at[0] === 0 && at[at.length - 1] === s.target_timerange.duration && at.every((t, i) => !i || t > at[i - 1]), id + ': from the first to the last moment');
      assert.ok(new Set(k.keyframe_list.map((x) => String(x.values))).size > 3, id + ': it really moves');
    });
    assert.ok(kf[0].keyframe_list.every((x) => x.values.length === 3 && x.values.every((v, i, a) => v > 0 && v < 1 && (!i || v >= a[i - 1]))), id + ': three stops, in order');
  });
  assert.deepStrictEqual(seg('kink', { light: false }).common_keyframes, [], 'an older CapCut: nothing moves');
  assert.deepStrictEqual(seg('kink', { light: true, text: '#FFFFFF' }).common_keyframes, [], 'own colour: solid, still');
  assert.deepStrictEqual(seg('kgold', { light: true }).common_keyframes, [], 'no key word, no light');
  assert.deepStrictEqual(seg('bold', { light: true }).common_keyframes, [], 'the older looks as before');
  assert.strictEqual(seg('kink', { light: true }, 'ሰላም', 12.2).common_keyframes[0].keyframe_list.length, 2, 'a very short caption');
});

// 1.95.148: the captions as the Studio draws them, a see-through video on top;
// the same captions as text under a closed eye
test('the exact caption layer: one clip a caption, above every picture, the text hidden', () => {
  const sk = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'capcut_new.json'), 'utf8'));
  const V = 'C:/v/talk.mp4', nd = C.newDraft(sk, { path: V, dur: 10, w: 1080, h: 1920, audio: true }, { root: 'C:/d', name: 'x' });
  const lk = C.lookFor('kcollage', { light: true }, 'C:/x/NotoSansEthiopic-SemiBold.ttf', true, undefined, 16 / 9);
  const d = C.addTrack(nd.draft, C.buildTrack(nd.draft, V, [{ start: 1, end: 3, text: 'ሰላም ቡና' }, { start: 3, end: 11, text: 'ሰላም' }], lk));
  const vids = d.materials.videos.length;
  const layer = { path: 'C:\\p\\Captions.mov', name: 'Captions.mov', w: 1080, h: 1920, t0: 1, dur: 10.5, fps: 30, spans: [[0, 2.1], [2, 6], [5.98, 6.02], [7, 10.5]] };
  assert.deepStrictEqual(C.layerSpans(layer), [[0, 60], [60, 181], [210, 315]], 'whole frames, never two clips at the same moment');
  assert.strictEqual(C.addLayer(d, sk, layer, 10e6), 3);
  assert.deepStrictEqual(d.tracks.map((t) => t.type), ['video', 'video', 'text'], 'over the video, under the text');
  const t = d.tracks[1], m = d.materials.videos[vids];
  assert.strictEqual(m.path, 'C:/p/Captions.mov'); assert.strictEqual(m.has_audio, false);
  t.segments.forEach((sg, i) => {
    const a = sg.target_timerange, b = sg.source_timerange;
    assert.strictEqual(sg.material_id, m.id); assert.strictEqual(a.duration, b.duration);
    assert.strictEqual(a.start - b.start, 1e6, 'each clip shows its own moment of the file');
    assert.ok(a.start + a.duration <= 10e6, 'never past the end of the video');
    assert.ok(!i || a.start >= t.segments[i - 1].target_timerange.start + t.segments[i - 1].target_timerange.duration);
    assert.strictEqual(sg.track_render_index, 1);
    sg.extra_material_refs.forEach((r) => assert.ok(Object.keys(d.materials).some((k) => (d.materials[k] || []).some((x) => x.id === r)), 'every part is there'));
  });
  assert.ok(d.tracks[2].attribute === 2 && d.tracks[2].segments.every((sg) => sg.track_attribute === 2 && sg.visible !== false), 'the text: its eye is closed, one click opens it');
  assert.deepStrictEqual(C.layerSpans({ dur: 2, spans: [] }), [[0, 60]], 'no times known: one clip');
});

// 1.95.150: "Update in CapCut" - the Studio's changes into the same project,
// and everything the person did in CapCut stays
{
  const sk = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'app', 'capcut_new.json'), 'utf8'));
  const V = 'C:/v/talk.mp4', OWN = '##_x_##/amharic/Captions.mov', J = (x) => JSON.parse(JSON.stringify(x));
  const fresh = () => C.newDraft(sk, { path: V, dur: 12, w: 1080, h: 1920, audio: true }, { root: 'C:/d', name: 'x' }).draft;
  const lay = (spans, n) => ({ path: OWN.replace('.mov', (n || '') + '.mov'), name: 'Captions.mov', w: 1080, h: 1920, t0: 1, dur: 10, fps: 30, spans });
  const S0 = [[0, 2], [2, 4], [4, 6], [6, 8]];                       // on the timeline: 1-3, 3-5, 5-7, 7-9
  const sent = () => { const d = fresh(), l = lay(S0); C.addLayer(d, sk, l, 12e6); return { d, rec: C.layerRecord(d, l) }; };
  const clips = (d) => C.layerSegs(d).map((x) => [x.sg.target_timerange.start / 1e6, (x.sg.target_timerange.start + x.sg.target_timerange.duration) / 1e6].map((v) => Math.round(v * 100) / 100))
    .sort((a, b) => a[0] - b[0]);
  const whole = (d) => {                                             // a project CapCut can read
    const ids = {}; Object.keys(d.materials).forEach((k) => Array.isArray(d.materials[k]) && d.materials[k].forEach((x) => { ids[x.id] = (ids[x.id] || 0) + 1; }));
    d.tracks.forEach((t) => { let e = -1; t.segments.forEach((s) => { assert.strictEqual(ids[s.material_id], 1); s.extra_material_refs.forEach((r) => assert.strictEqual(ids[r], 1));
      assert.ok(s.target_timerange.start >= e, 'no two clips over each other on a line'); e = s.target_timerange.start + s.target_timerange.duration; }); });
    const all = d.tracks.reduce((l, t) => l.concat(t.segments.map((s) => s.id)), []); assert.strictEqual(new Set(all).size, all.length);
    assert.strictEqual(d.materials.videos.filter((v) => C.isLayerPath(v.path)).length, 1, 'the old drawing is out');
  };
  const up = (d, rec, spans, studio) => { const r = C.updateLayer(d, sk, lay(spans, '-2'), rec, studio || fresh()); whole(r.draft); return r; };
  test('Update: nothing done in CapCut - the new captions, in their places', () => {
    const { d, rec } = sent(), before = JSON.stringify(d);
    const r = up(d, rec, [[0, 1], [1, 2], [2, 4], [4, 6], [6, 8]]);  // the first one split in the Studio
    assert.deepStrictEqual(clips(r.draft), [[1, 2], [2, 3], [3, 5], [5, 7], [7, 9]]);
    assert.strictEqual(JSON.stringify(d), before, 'the input is not touched'); assert.strictEqual(r.draft.tracks.length, 2);
    assert.deepStrictEqual(clips(up(r.draft, r.rec, S0).draft), [[1, 3], [3, 5], [5, 7], [7, 9]], 'and again');
  });
  test('Update: moved, made bigger, animated, deleted, shorter in CapCut - all of it stays', () => {
    const { d, rec } = sent(), s = d.tracks[1].segments;
    s[0].clip.scale = { x: 1.4, y: 1.4 }; s[0].clip.transform = { x: 0, y: 0.3 };
    d.materials.material_animations = (d.materials.material_animations || []).concat([{ id: 'AN', type: 'sticker_animation', animations: [{ name: 'Fade', start: 0, duration: 500000 }] }]);
    s[0].extra_material_refs.push('AN');
    s[2].target_timerange.start += 200000; s[2].target_timerange.duration -= 500000; s[2].source_timerange.duration -= 500000;
    s.splice(1, 1);
    d.tracks.push({ type: 'effect', id: 'E', segments: [] }); d.tracks[1].attribute = 2;
    const r = up(d, rec, [[0, 1], [1, 2], [2, 4], [4, 6], [6, 8]]), g = r.draft.tracks[1].segments;
    assert.deepStrictEqual(clips(r.draft), [[1, 2], [2, 3], [5.2, 6.7], [7, 9]]); assert.strictEqual(r.off, 1);
    [g[0], g[1]].forEach((x) => { assert.strictEqual(x.clip.scale.x, 1.4); assert.strictEqual(x.clip.transform.y, 0.3);
      assert.ok(x.extra_material_refs.some((q) => r.draft.materials.material_animations.some((a) => a.id === q && a.animations[0].name === 'Fade'))); });
    assert.strictEqual(g[3].clip.scale.x, 1); assert.ok(r.draft.tracks.some((t) => t.id === 'E'), 'their other work stays');
    assert.strictEqual(r.draft.tracks[1].attribute, 0, 'the drawing is in sight');
    const again = up(r.draft, r.rec, S0);
    assert.strictEqual(again.off, 1, 'a deleted caption does not come back at the next Update'); assert.strictEqual(clips(again.draft).length, 3);
    const none = J(d); none.tracks[1].segments = [];
    assert.strictEqual(up(none, rec, S0).clips, 4, 'the whole line deleted: Update puts it back');
  });
  test('Update: the video cut again in CapCut - the captions follow the video', () => {
    const { d, rec } = sent(), m = d.tracks[0].segments, b = J(m[0]);
    // 4-6 s taken out, and the rest at 2x speed
    m[0].source_timerange.duration = m[0].target_timerange.duration = 4e6;
    b.id = 'B'; b.extra_material_refs = []; b.speed = 2; b.source_timerange = { start: 6e6, duration: 6e6 }; b.target_timerange = { start: 4e6, duration: 3e6 }; m.push(b);
    const r = up(d, rec, S0);
    assert.deepStrictEqual(clips(r.draft), [[1, 3], [3, 4], [4, 4.5], [4.5, 5.5]]);
    const last = r.draft.tracks[1].segments[3]; assert.strictEqual(Math.round(last.speed * 100), 200);
    assert.ok(r.draft.materials.speeds.some((x) => last.extra_material_refs.indexOf(x.id) >= 0 && Math.abs(x.speed - 2) < 0.01));
    // only split, nothing taken out: a caption over the cut stays one clip
    const e = sent(), k = e.d.tracks[0].segments, c = J(k[0]);
    k[0].source_timerange.duration = k[0].target_timerange.duration = 4e6; c.id = 'C'; c.extra_material_refs = [];
    c.source_timerange = { start: 4e6, duration: 8e6 }; c.target_timerange = { start: 4e6, duration: 8e6 }; k.push(c);
    assert.deepStrictEqual(clips(up(e.d, e.rec, S0).draft), [[1, 3], [3, 5], [5, 7], [7, 9]]);
  });
  test('Update: another video file, a compound clip, Plain: nothing is lost', () => {
    const { d, rec } = sent(); d.materials.videos[0].path = 'C:/cache/enhanced.mp4'; d.tracks[1].segments[1].clip.scale.x = 2;
    const r = up(d, rec, [[0, 1], [1, 2], [2, 4], [4, 6], [6, 8]]);
    assert.deepStrictEqual(clips(r.draft), [[1, 2], [2, 3], [3, 5], [5, 7], [7, 9]]); assert.strictEqual(r.draft.tracks[1].segments[2].clip.scale.x, 2);
    const p = C.dropLayer(d); assert.strictEqual(p.tracks.length, 1); assert.ok(!p.materials.videos.some((v) => C.isLayerPath(v.path))); assert.strictEqual(d.tracks.length, 2);
    const back = up(p, { main: C.mainOf(fresh()), t0: 0, clips: [], off: [] }, S0); assert.strictEqual(back.clips, 4, 'and from Plain back to a look');
  });
  test('Update: a cut in the middle of a caption (Overlay linked): its rest comes back; a caption deleted by hand does not', () => {
    const cut = (hand) => {
      const { d, rec } = sent(), v = d.tracks[0].segments, L = d.tracks[1].segments, end = v[0].source_timerange.duration;
      const from = L[1].target_timerange.start - 2e5, to = L[1].target_timerange.start + 3e5, b = J(v[0]);
      b.id = 'B'; b.extra_material_refs = []; b.source_timerange = { start: v[0].source_timerange.start + to, duration: end - to }; b.target_timerange = { start: from, duration: end - to };
      v[0].source_timerange.duration = v[0].target_timerange.duration = from; v.push(b);
      L.splice(hand ? 2 : 1, 1); L.forEach((s) => { if (s.target_timerange.start > from) s.target_timerange.start -= to - from; });
      return up(d, rec, S0);
    };
    const r = cut(false); assert.strictEqual(r.off, 0); assert.strictEqual(r.clips, 4, 'all four are heard');
    assert.strictEqual(cut(true).off, 1, 'by hand: it stays away');
  });
  test('Update: a new line typed in CapCut breaks the caption there', () => {
    const mat = (t) => ({ id: 'T', content: JSON.stringify({ text: t }) }), dr = (t) => ({ materials: { texts: [mat(t)] }, tracks: [{ type: 'text', name: 'Amharic Captions', segments: [{ id: 'S', material_id: 'T', target_timerange: { start: 1e6, duration: 2e6 } }] }] });
    const cues = [{ start: 0, end: 4, text: 'ሰላም *ነው*  ምንሽ ዛሬ' }], map = [[0, 9e6, 0, 9e6]];
    const go = (t, was) => C.breaksInCues(cues, C.newBreaks(dr(t), { S: was }), map).map((b) => [cues[b[0]].text.slice(0, b[1]), cues[b[0]].text.slice(b[1]).trim()]);
    assert.deepStrictEqual(go('ነው\n ምንሽ', 'ነው ምንሽ'), [['ሰላም *ነው*', 'ምንሽ ዛሬ']]);
    assert.deepStrictEqual(go('ነው\nምንሽ', 'ነው\nምንሽ'), [], 'our own two lines are no break');
    assert.deepStrictEqual(go('ነው ምንሽ\n', 'ነው ምንሽ'), [], 'an empty line at the end is nothing');
    assert.deepStrictEqual(go('ምንሽ\nዛሬ', 'ምንሽ ዛሬ').length, 1); assert.deepStrictEqual(go('ሌላ\nቃል', 'ሌላ ቃል'), []);
  });
  test('Update: 1500 people who do anything they like in CapCut, five times each', () => {
    let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, pick = (n) => Math.floor(rnd() * n);
    for (let run = 0; run < 1500; run++) {
      let { d, rec } = sent(), spans = S0, dead = 0;
      for (let turn = 0; turn < 5; turn++) {
        for (let k = pick(5); k > 0; k--) {
          const what = pick(9), main = d.tracks[0].segments, L = C.layerSegs(d);
          const x = L.length ? L[pick(L.length)] : null, s = main[pick(main.length)];
          if (what === 0 && x && L.length > 1) x.t.segments.splice(x.t.segments.indexOf(x.sg), 1);
          else if (what === 1 && x) { x.sg.clip.scale = { x: 1 + rnd(), y: 1 }; x.sg.clip.transform = { x: 0, y: rnd() }; }
          else if (what === 2 && x && x.sg.source_timerange.duration > 6e5) { x.sg.source_timerange.duration -= 3e5; x.sg.target_timerange.duration = Math.round(x.sg.source_timerange.duration / x.sg.speed); }
          else if (what === 3 && s.source_timerange.duration > 2e6) {       // cut the video, sometimes take a part out
            const c = J(s), half = Math.round(s.source_timerange.duration / 2), sp = s.speed || 1, cut = pick(2) ? 5e5 : 0;
            c.id = 'c' + run + '_' + turn + '_' + k; c.extra_material_refs = []; c.source_timerange = { start: s.source_timerange.start + half + cut, duration: s.source_timerange.duration - half - cut };
            s.source_timerange.duration = half; main.splice(main.indexOf(s) + 1, 0, c);
          } else if (what === 4 && main.length > 1) main.splice(main.indexOf(s), 1);
          else if (what === 5) s.speed = [0.5, 1, 1.5, 2][pick(4)];
          else if (what === 6 && main.length > 1) main.push(main.shift());
          else if (what === 7 && x) x.t.attribute = 2;
          else if (what === 8 && x) { d.tracks.push({ type: 'video', id: 'N' + k + turn, attribute: 0, flag: 2, segments: [x.sg] }); x.t.segments.splice(x.t.segments.indexOf(x.sg), 1); }
          let at = 0; main.forEach((q) => { q.target_timerange = { start: at, duration: Math.round(q.source_timerange.duration / (q.speed || 1)) }; at += q.target_timerange.duration; });
        }
        if (pick(2)) { const n = 2 + pick(8), a = []; for (let i = 0; i <= n; i++) a.push(Math.round((i * 8 / n) * 30) / 30); spans = a.slice(1).map((e, i) => [a[i], e]); }
        const r = C.updateLayer(d, sk, lay(spans, '-' + turn), rec, fresh());
        if (!r) { dead++; break; }                                         // every part with words is cut out
        whole(r.draft);
        const end = d.tracks[0].segments.reduce((m, q) => Math.max(m, q.target_timerange.start + q.target_timerange.duration), 0);
        C.layerSegs(r.draft).forEach((x) => { const q = x.sg; assert.ok(q.source_timerange.start >= 0 && q.source_timerange.start + q.source_timerange.duration <= 10e6 + 1);
          assert.ok(q.target_timerange.duration > 0 && Number.isInteger(q.target_timerange.start) && Number.isInteger(q.source_timerange.duration));
          assert.ok(Math.abs(q.source_timerange.duration / q.target_timerange.duration - q.speed) < 0.02, 'speed ' + q.speed); assert.ok(q.target_timerange.start < end + 1e6);
          assert.ok(q.extra_material_refs.some((m) => r.draft.materials.speeds.some((v) => v.id === m && Math.abs(v.speed - q.speed) < 1e-9))); });
        assert.strictEqual(r.draft.tracks[0].segments.length, d.tracks[0].segments.length, 'their video is never touched');
        // every caption on its own words: the second of the video under it is the second it was made for
        const m = C.mainOf(r.draft);
        C.layerSegs(r.draft).forEach((x) => { const q = x.sg, at = q.target_timerange.start + q.target_timerange.duration / 2, u = m.find((v) => at >= v[3] && at < v[3] + v[4]);
          assert.ok(u, 'over the video'); const src = u[1] + (at - u[3]) * (u[2] - u[1]) / u[4], mine = 1e6 + q.source_timerange.start + q.source_timerange.duration / 2;
          assert.ok(Math.abs(src - mine) < 1.5e5, 'run ' + run + '.' + turn + ': the caption is ' + ((mine - src) / 1e6).toFixed(2) + ' s off'); });
        d = J(r.draft); rec = J(r.rec);
      }
    }
  });
  test('Update: words changed in CapCut\'s text line go back into the Studio', () => {
    const map = [[4e6, 9e6, 5e6, 10e6]];                             // CapCut's 4-9 s = ours 5-10 s
    const cues = [{ start: 1, end: 5, text: 'ነው ምንሽ' }, { start: 5, end: 8, text: 'ሰላም *ነው* ምንሽ ዛሬ', wt: [[5, 6], [6, 7], [7, 7.5], [7.5, 8]] }];
    const done = C.editsToCues(cues, [{ start: 4.5e6, end: 5.5e6, was: 'ነው\n ምንሽ', text: 'ነው\n ምንሼ' }, { start: 0, end: 1e6, was: 'የለም', text: 'x' }], map);
    assert.strictEqual(done.length, 1); assert.strictEqual(cues[0].text, 'ነው ምንሽ', 'only the one at that moment');
    assert.strictEqual(cues[1].text, 'ሰላም ነው ምንሼ ዛሬ'); assert.ok(cues[1].wt);
    C.editsToCues(cues, [{ start: 6e6, end: 7e6, was: 'ዛሬ', text: '' }], map);
    assert.strictEqual(cues[1].text, 'ሰላም ነው ምንሼ'); assert.ok(!cues[1].wt, 'the word times go with the words');
  });
}

console.log('ALL PASS  (' + passed + ' tests)');
