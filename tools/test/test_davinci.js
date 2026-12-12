#!/usr/bin/env node
/*
 * test_davinci.js — ⬆ Export → DaVinci (1.43.0, app/davinci_core.js + the
 * script app/amh_davinci.lua it installs). The script itself runs inside
 * DaVinci Resolve only; here: the captions file it reads, the style, the
 * install places, and that the script keeps its safety steps.
 *
 * Run:  node tools/test/test_davinci.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const V = require('../../app/davinci_core.js');

let passed = 0;
function test(name, fn) { fn(); passed++; console.log('  PASS  ' + name); }
const LUA = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'amh_davinci.lua'), 'utf8');

test('Lua strings: quotes, backslashes, new lines and Amharic are safe', () => {
  assert.strictEqual(V.luaStr('ሰላም'), '"ሰላም"');
  assert.strictEqual(V.luaStr('a "b" \\ c\nd'), '"a \\"b\\" \\\\ c\\nd"');
  assert.strictEqual(V.luaStr(null), '""');
  assert.ok(!/\n/.test(V.luaStr('x\r\ny')), 'one line');
});

test('caption text: no *pop* marks, no ~cut~ words', () => {
  assert.strictEqual(V.plain('ዛሬ *100* ብር ~እህ~ ነው'), 'ዛሬ 100 ብር ነው');
  assert.strictEqual(V.plain('  a\n b '), 'a b');
});

test('the style -> font family, size, colour, place', () => {
  const l = V.lookFor('karaoke', { font: 'menbere', size: 'l', text: '#FFE500', pos: 'top', box: false });
  assert.deepStrictEqual([l.font, l.style, l.k, l.pos, l.box, l.outline], ['Menbere', 'Bold', 1.2, 'top', false, true]);
  assert.deepStrictEqual(l.color, [1, 0.898, 0]);
  assert.strictEqual(l.y, null, 'no dragged height: the position decides');
  const d = V.lookFor('plain', { font: 'nope', size: 1.33, y: 0.7, box: true });
  assert.deepStrictEqual([d.font, d.k, d.y, d.box, d.outline, d.pos], ['Noto Sans Ethiopic', 1.33, 0.7, true, false, 'bottom']);
  assert.strictEqual(V.lookFor('plain', {}, 0.81).y, 0.81, 'the Studio\'s dragged caption height');
  assert.deepStrictEqual(V.lookFor('plain', {}).color, [1, 1, 1]);
  assert.strictEqual(V.lookFor('x', { font: 'yebse' }).style, 'Regular', 'one-file fonts are Regular');
});

test('1.94.18: the Customize box colour reaches DaVinci (black when not chosen)', () => {
  const l = V.lookFor('karaoke', { color: '#FF6600', text: '#FFE500', box: true });
  assert.deepStrictEqual(l.boxColor, [1, 0.4, 0]);
  assert.strictEqual(V.lookFor('plain', {}).boxColor, null, 'no chosen colour: the old black box');
  const r = V.dataLua([{ path: 'a.mp4', cues: [{ start: 0, end: 1, text: 'x' }] }], l, 'en');
  assert.ok(r.text.includes('boxColor = { 1, 0.4, 0 }'), r.text);
  assert.ok(!V.dataLua([], V.lookFor('plain', {}), 'en').text.includes('boxColor'), 'no stale colour in the file');
  assert.ok(LUA.includes('L.boxColor or { 0, 0, 0 }'), 'the script falls back to black');
  assert.ok(LUA.includes('Red4", bc[1]') && LUA.includes('Green4", bc[2]') && LUA.includes('Blue4", bc[3]'),
    'the script paints the box with the colour from the file, not a hard-coded 0');
});

test('the captions file: every video, file seconds, bad cues left out', () => {
  const look = V.lookFor('plain', { font: 'sans' });
  const r = V.dataLua([
    { path: 'C:\\Users\\me\\Videos\\talk "1".mp4', cues: [{ start: 1, end: 2.2, text: 'ሰላም *ለሁላችሁ*' }, { start: 3, end: 3, text: 'zero' },
      { start: 4, end: 5.25, text: '~እህ~' }, { start: 5.5, end: 6.123456, text: 'line\nbreak' }] },
    { path: 'D:/b.mp4', cues: [] },
    { path: '', cues: [{ start: 0, end: 1, text: 'no path' }] },
  ], look, 'am');
  assert.strictEqual(r.cues, 2);
  assert.ok(r.text.includes('path = "C:/Users/me/Videos/talk \\"1\\".mp4"'), 'forward slashes, quotes escaped');
  assert.ok(r.text.includes('{ 1, 2.2, "ሰላም ለሁላችሁ" },'));
  assert.ok(r.text.includes('{ 5.5, 6.123, "line break" },'));
  assert.ok(!r.text.includes('D:/b.mp4') && !r.text.includes('no path'), 'videos without captions are left out');
  assert.ok(/^return \{$/m.test(r.text) && r.text.trim().endsWith('}'), 'one Lua table');
  assert.ok(r.text.includes('lang = "am"') && r.text.includes('font = "Noto Sans Ethiopic", style = "Bold", k = 1'));
  assert.ok(!/ y = /.test(r.text), 'no y without a dragged height');
  assert.ok(V.dataLua([], look, 'en').text.includes('lang = "en"'));
  // balanced braces = the table closes (the script dofile()s it)
  const open = (r.text.match(/\{/g) || []).length, close = (r.text.match(/\}/g) || []).length;
  assert.strictEqual(open, close);
});

test('two lines (1.50): the look carries it, the script breaks in two', () => {
  const l = V.lookFor('plain', { lines: 2 });
  assert.strictEqual(l.lines, 2);
  assert.ok(V.dataLua([{ path: 'a.mp4', cues: [{ start: 0, end: 1, text: 'a b' }] }], l, 'am').text.includes(', lines = 2'));
  assert.ok(!V.dataLua([{ path: 'a.mp4', cues: [{ start: 0, end: 1, text: 'a b' }] }], V.lookFor('plain', {}), 'am').text.includes('lines ='));
  assert.ok(LUA.includes('L.lines == 2'), 'the script knows two lines');
});

test('the installed script knows where the captions file is', () => {
  const s = V.withData(LUA, 'C:\\Users\\me\\Documents\\AmharicCaptions\\Studio\\davinci\\captions.lua');
  assert.ok(s.includes('local DATA = "C:/Users/me/Documents/AmharicCaptions/Studio/davinci/captions.lua"'));
  assert.strictEqual((s.match(/^local DATA = /gm) || []).length, 1);
  assert.throws(() => V.withData('print(1)', 'x'), /DATA/);
});

test('where DaVinci looks for scripts (Windows, Mac)', () => {
  const j = (...p) => p.join('/');
  assert.strictEqual(V.scriptsDir('win32', { APPDATA: 'C:/U/AppData/Roaming' }, 'C:/U', j),
    'C:/U/AppData/Roaming/Blackmagic Design/DaVinci Resolve/Support/Fusion/Scripts/Utility');
  assert.strictEqual(V.scriptsDir('darwin', {}, '/Users/me', j),
    '/Users/me/Library/Application Support/Blackmagic Design/DaVinci Resolve/Fusion/Scripts/Utility');
  assert.strictEqual(V.scriptsDir('win32', {}, 'C:/U', j), '');
  assert.strictEqual(V.resolveHome('win32', { APPDATA: 'A' }, 'H', j), 'A/Blackmagic Design/DaVinci Resolve');
  assert.strictEqual(V.SCRIPT_NAME, 'Amharic Captions.lua');
});

test('the script keeps its safety steps', () => {
  assert.ok(/^local DATA = nil\b/m.test(LUA), 'the DATA line the Studio fills in');
  assert.ok(!/\bio\.|os\.execute|os\.remove/.test(LUA), 'no file writing or programs (DaVinci has no io anyway)');
  assert.ok(LUA.includes('DuplicateTimeline(name)'), 'the captions are built in their own timeline');
  assert.ok(/SetTrackLock\(kind, t, true\)/.test(LUA) && /SetTrackLock\(l\[1\], l\[2\], l\[3\]\)/.test(LUA), 'your tracks locked, then back as they were');
  assert.ok(LUA.includes('AddTrack("video")') && LUA.includes('trackIndex = top'), 'one new track on top');
  assert.ok(LUA.includes('SetTrackEnable("video", t, false)') && !/DeleteTrack/.test(LUA), 'an older captions track is turned off, never deleted');
  // only the video itself may be imported (1.57: no timeline with it yet)
  const imports = LUA.match(/ImportMedia\([^\n]*/g) || [];
  assert.ok(!/\.srt/.test(LUA) && imports.every((x) => /v\.path/.test(x)), 'no subtitle-file import (a partial one crashed DaVinci 21)');
  assert.ok(LUA.includes('CreateEmptyTimeline(nm)') && LUA.includes('GetTimelineByIndex(i)'), 'no timeline with the video: another one of the project, else a new one');
  assert.ok(LUA.includes('snapshot()') && LUA.includes('Ctrl+Z'), 'checks nothing of yours moved');
  assert.ok(LUA.includes('item:AddMarker(0, "Green"') && LUA.includes('t:AddMarker(at + i, "Red"'), 'the result as a marker (DaVinci free shows no script windows)');
  // 1.80.2: "the video was found, but no captions fall in it" on the owner's DaVinci
  assert.ok(/if created then\s+pc\.src = 0/.test(LUA), 'a timeline the script made itself: the video starts at its first frame');
  assert.ok(LUA.includes('GetSourceStartTime') && LUA.includes('GetLeftOffset') && LUA.includes('"Start TC"') && LUA.includes('fits(pc, s)'),
    'every way DaVinci reports the start is tried; the one the captions fit wins');
  assert.ok(LUA.includes('tried %s; captions 0-%.1f s'), 'when nothing fits, the marker says what DaVinci answered');
});

test('1.95.48 Send to DaVinci takes the EDIT: frame, cuts, speed, face-follow and zooms as a timeline', () => {
  // two pieces of one file (a cut between), the second at 2x with a zoom
  const plan = { W: 1080, H: 1920, segs: [
    { path: 'C:\\Vids\\my talk ሙከራ.mp4', w: 1280, h: 720, audio: true, dur: 900, in: 30, out: 35, at: 0, len: 5, speed: 1, volume: 1,
      kf: [[0, 3413.3, 1920, -1166.65, 0]] },
    { path: 'C:\\Vids\\my talk ሙከራ.mp4', w: 1280, h: 720, audio: true, dur: 900, in: 200, out: 210, at: 5.5, len: 5, speed: 2, volume: 0.5,
      kf: [[0, 3413.3, 1920, -1166.65, 0], [2.5, 5120, 2880, -2020, -480]] }] };
  const r = V.editXml(plan, 'talk · Studio ab12', 30);
  const x = r.xml;
  assert.ok(x.startsWith('<?xml') && x.includes('<fcpxml version="1.9">'), 'FCPXML 1.9 (DaVinci 21 imports it)');
  assert.ok(x.includes('width="1080" height="1920"'), 'the 9:16 frame');
  assert.strictEqual((x.match(/<asset id=/g) || []).length, 1, 'one asset per file');
  assert.ok(x.includes('src="file:///C:/Vids/my%20talk%20%E1%88%99%E1%8A%A8%E1%88%AB.mp4"'), 'a file URL: spaces and Amharic encoded');
  assert.ok(x.includes('offset="0s" start="900/30s" duration="150/30s"'), 'the first piece: file second 30, 5 s');
  assert.ok(x.includes('<gap name="Gap" offset="150/30s" duration="15/30s"/>'), 'a hole stays a hole');
  assert.ok(x.includes('<timept time="6150/30s" value="6300/30s"'), 'the speed: 5 s on the timeline = 10 s of the file');
  // measured in DaVinci 21: "302.5s" is read as 0 - every time is a fraction
  assert.ok(!/(time|offset|start|duration)="\d+\.\d+s"/.test(x), 'no decimal times');
  assert.ok(x.includes('scale="3.1605 3.1605"'), 'scale 1 = fits: 3.16 fills the tall frame');
  assert.ok(x.includes('<keyframe time="6000/30s"') && x.includes('<keyframe time="6075/30s" value="4.7407 4.7407"'),
    'a keyframe at the clip start + timeline seconds (also on a sped-up clip)');
  assert.ok(x.includes('<adjust-volume amount="-6.0dB"/>'), 'the clip volume');
  assert.deepStrictEqual([r.sig, r.len, r.clips], [[0, 165], 315, 2], 'where the clips start (the script knows its timeline by it)');
  // position: x in % of the frame HEIGHT (Pan 384 = 20 on 1080x1920, measured)
  const p = V.dvPlace({ w: 1280, h: 720 }, [0, 3413.3, 1920, -1166.65 + 384, 0], 1080, 1920);
  assert.deepStrictEqual([p.sx, p.px, p.py], [3.1605, 20, 0]);
  // y (up = +) in % of a 16:9 frame as wide: measured, a tall picture moves only
  // W*9/16/H of its Position Y (9:16 0.32, 4:5 0.46, 1:1 0.56, 16:9 1)
  assert.strictEqual(V.dvPlace({ w: 1280, h: 720 }, [0, 3413.3, 1920, -1166.65, -192], 1080, 1920).py, 31.6049, '192 px up on 9:16');
  assert.strictEqual(V.dvPlace({ w: 1280, h: 720 }, [0, 1920, 1080, 0, -108], 1920, 1080).py, 10, '108 px up on 16:9 = 10');
  assert.ok(V.editXml(plan, 'a & <b>', 30).xml.includes('<project name="a &amp; &lt;b&gt;">'), 'names are escaped');
  assert.ok(V.editMark(x) !== V.editMark(V.editXml(Object.assign({}, plan, { segs: plan.segs.slice(1) }), 'talk · Studio ab12', 30).xml),
    'another edit = another timeline name');
});

test('1.95.48 the captions file carries the edit, the captions in the edit\'s seconds', () => {
  const look = V.lookFor('bold', {});
  const r = V.dataLua([{ path: 'a.mp4', cues: [{ start: 0, end: 1, text: 'file' }] }], look, 'am',
    { file: 'C:\\S\\davinci\\edit.fcpxml', name: 'talk · Studio ab12', fps: 30, len: 315, sig: [0, 165], cues: [{ start: 0.5, end: 1.5, text: 'ሰላም *ነው*' }, { start: 2, end: 3, text: 'two' }] });
  assert.ok(r.text.includes('edit = { file = "C:/S/davinci/edit.fcpxml", name = "talk · Studio ab12", fps = 30, len = 315, sig = { 0, 165 }, cues = {'));
  assert.ok(r.text.includes('{ 0.5, 1.5, "ሰላም ነው" },'), 'the edit\'s seconds, plain words');
  assert.strictEqual(r.cues, 2, 'what the Studio says = the captions on the edit');
  const open = (r.text.match(/\{/g) || []).length, close = (r.text.match(/\}/g) || []).length;
  assert.strictEqual(open, close);
  assert.ok(!V.dataLua([], look, 'am').text.includes('edit ='), 'no edit: as before');
  // the script: imports it once, knows it again by its clips, captions at edit seconds
  assert.ok(LUA.includes('ImportTimelineFromFile(E.file, { timelineName = E.name, importSourceClips = true })'));
  assert.ok(LUA.includes('if sigOk(has) then editTl = has end'), 'a timeline re-cut in DaVinci is captioned piece by piece');
  assert.ok(LUA.includes('v = { cues = E.cues or {} }'), 'the captions at the edit\'s seconds');
  const ui = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'studio_davinci.js'), 'utf8');
  assert.ok(ui.includes('E.capcutPlan(st.clips, st.media, st.fmt, st.zm, E.trackedState(st))') && ui.includes("'edit.fcpxml'"), 'the Studio writes the edit');
  assert.ok(!ui.includes("'st-steps'"), 'no step list repeating the one line to follow');
});

test('1.95.48 DaVinci captions as big as the MP4\'s: the style\'s own size', () => {
  const b = V.lookFor('bold', {}), p = V.lookFor('podcast', { size: 'l' });
  assert.deepStrictEqual([b.ems, b.dv], [[0.0755, 0.0676], 1.25], 'the Studio\'s em; a Text+ needs 1.25x of it (measured: same line width as the MP4)');
  assert.ok(p.ems[0] < b.ems[0] * 1.2 && p.ems[0] > b.ems[0] * 0.75, 'a smaller style, a bigger setting');
  assert.ok(V.dataLua([{ path: 'a.mp4', cues: [{ start: 0, end: 1, text: 'x' }] }], b, 'am').text.includes(', ems = { '));
  assert.ok(LUA.includes('L.ems and L.ems[tall and 1 or 2]') && LUA.includes('em * (L.dv or 1) / W'), 'the script takes tall / wide');
  assert.ok(LUA.includes('(L.ems and 0.5 or 0.62) * em'), 'one line where the MP4 has one');
  assert.ok(/if not studio then return end\s+pcall\(function\(\)\s+local ui = FU.UIManager/.test(LUA), 'no "Buy Now" advert in the free DaVinci: the window is for Studio only');
  // measured: Red2 / Thickness2 do not take until the tool lists its new inputs (a red outline)
  assert.ok(/"Enabled2", 1\); tool:GetInputList\(\)/.test(LUA) && /"Enabled4", 1\); tool:GetInputList\(\)/.test(LUA), 'black outline, chosen box colour');
});
test('1.95.49 B-roll and music go to DaVinci too: own tracks, measured places and levels', () => {
  const E = require('../../app/studio_edit_core.js');
  const media = { v: { path: 'C:/v.mp4', w: 1280, h: 720, video: true, audio: true, dur: 60 }, b: { path: 'C:/b.mp4', w: 1920, h: 1080, video: true, audio: true, dur: 8 },
    p: { path: 'C:/p.png', w: 1600, h: 1200, image: true }, mu: { path: 'C:/m.m4a', dur: 60, audio: true } };
  const st = { clips: [{ id: 'c', m: 'v', in: 0, out: 10 }, { id: 'd', m: 'v', in: 20, out: 40 }],
    ovl: [{ id: 'o1', m: 'b', in: 0, out: 4, start: 8, layout: 'blur', row: 1 }, { id: 'o2', m: 'p', in: 0, out: 5, start: 0, scale: 0.2, x: 0.3, y: -0.3 },
      { id: 'o3', m: 'b', in: 1, out: 3, start: 20, layout: 'top', row: 1 }],
    mus: [{ id: 'm', m: 'mu', in: 0, out: 60, start: 2, volume: 0.47 }] };
  const plan = E.capcutPlan(st.clips, media, '9:16', [], E.trackedState(st));
  const x = V.editXml(plan, 'n', 30).xml;
  assert.ok(!/p\.png/.test(x), 'photos stay in the MP4 (DaVinci took "photo1.png" for an image sequence: Media Offline)');
  assert.strictEqual((x.match(/ lane="/g) || []).length, 4, '3 B-roll pictures + the music');
  // tied to the piece it starts over, in that piece's own time: 20 s = clip 2 (from 10 s, file 20 s) -> 30 s
  assert.ok(/<asset-clip ref="a1" lane="1" offset="900\/30s" start="30\/30s" duration="60\/30s" name="B-roll 3"/.test(x), 'the top one in clip 2');
  assert.ok(/lane="1" offset="240\/30s"[^>]*srcEnable="video"/.test(x) && (x.match(/-96dB/g) || []).length === 3, 'silent B-roll: no sound (DaVinci keeps the sound, so -96 dB too)');
  // measured: blur = a copy filling the frame (no crop needed) under the whole picture
  assert.ok(x.includes('position="0 0" scale="3.1606 3.1605"') && x.includes('position="0 0" scale="1 1.0008"'));
  // measured: a picture cut to its box came out wrong in DaVinci 21 -> whole, fitted in the box (top half: 1080 x 608, middle at 480 px)
  const q = V.dvBox(plan.ovs.find((o) => o.at === 20), 1080, 1920);
  assert.deepStrictEqual([q.fit, Math.round(q.w), Math.round(q.h), Math.round(q.y + q.h / 2)], [true, 1080, 608, 480]);
  assert.ok(!x.includes('adjust-crop'));
  assert.ok(/<asset id="a2" name="m.m4a" start="0s" duration="1800\/30s" hasVideo="0" hasAudio="1" audioSources/.test(x), 'the music: sound only');
  assert.ok(/lane="-1" offset="60\/30s"[^>]*name="Music 1"/.test(x) && x.includes('<adjust-volume amount="-14.5dB">') && x.includes('<fadeIn type="easeIn" duration="30/30s"/>'), 'the MP4\'s level under the voice (measured: -14.5 dB in DaVinci)');
  assert.ok(/<gap [^>]*\/>|<asset-clip/.test(x) && !/<gap [^>]*>\s*<\/gap>/.test(x), 'an empty gap stays one tag');
  const n = E.sendNote(plan, {}, false, V.dvBox);
  assert.ok(/2 pictures on top/.test(n.came) && /photos and logos on top/.test(n.left) && /split-screen/.test(n.left), n.came + ' | ' + n.left);
  const ui = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'studio_davinci.js'), 'utf8');
  assert.ok(ui.includes('E.trackedState(st)') && ui.includes('V.dvBox'), 'the Studio sends the pictures and music');
});

test('1.95.51 titles go to DaVinci as editable Text titles: measured size, place, outline', () => {
  const E = require('../../app/studio_edit_core.js');
  const media = { v: { path: 'C:/v.mp4', w: 1080, h: 1920, video: true, dur: 60 } };
  const st = { clips: [{ id: 'c', m: 'v', in: 0, out: 30 }],
    txt: [{ id: 'a', preset: 'title', start: 2, in: 0, out: 3, text: 'ሰላም <ለሁላችሁ>', font: 'sans' },
      { id: 'b', preset: 'lower', start: 6, in: 0, out: 4, text: 'ካሌብ', sub: 'የቪዲዮ ፈጣሪ', font: 'sans' },
      { id: 'c', tpl: 'studio', start: 12, in: 0, out: 3, text: 'ትልቅ ዜና', bg: 'pill', accent: '#FFD60A', color: '#111111', font: 'sansblack' }] };
  const plan = E.capcutPlan(st.clips, media, '9:16', [], E.trackedState(st));
  const x = V.editXml(plan, 't', 30).xml;
  const titles = x.match(/<title [^>]*>/g) || [];
  assert.strictEqual(titles.length, plan.titles.length, 'every line a title');
  assert.ok(/<effect id="e0" name="Basic Title"/.test(x), 'the title DaVinci 21 reads (its own export writes the same)');
  assert.ok(x.includes('ሰላም &lt;ለሁላችሁ&gt;'), 'the words, escaped');
  const a = plan.titles.find((t) => t.id === 'a');
  const sz = Math.round(a.em / 1920 * 1210 * 10) / 10;
  assert.ok(x.includes('fontSize="' + sz + '" fontFace="Bold" fontColor="1 1 1 1" strokeColor="0 0 0 1" strokeWidth="' + Math.round(2 * a.ow / a.em * sz) + '"'), 'size of the frame height x 1210, an outline (measured)');
  assert.ok(x.includes('strokeWidth="6"'), '9:16 keeps the outline it had (6)');
  // 1.95.53: on a 1080-high frame the outline is capped at outline x em / 100
  // (frame px): DaVinci draws it centred on the edge, and on 1:1 the 9:16
  // number (11 there) covered the letters; 3 left them white (measured)
  for (const fmt of ['1:1', '16:9']) {
    const ps = E.capcutPlan(st.clips, media, fmt, [], E.trackedState(st)), b = ps.titles.find((t) => t.id === 'a');
    const xs = V.editXml(ps, 't', 30).xml;
    assert.ok(xs.includes('strokeWidth="' + Math.round(b.ow * b.em / 100) + '"') && Math.round(b.ow * b.em / 100) < Math.round(2 * b.ow * 1210 / 1080), fmt + ': the capped outline, thinner than the 9:16 rule gives');
  }
  assert.strictEqual(Math.round(5 * Math.min(2 * (67.6 / 1080 * 1210) / 67.6, 67.6 / 100)), 3, 'the measured 1:1 title (em 67.6 px): 3');
  assert.ok(/<title ref="e0" lane="1" offset="60\/30s" [^>]*name="Amharic title 1">[\s\S]*?position="0 0"/.test(x), 'at 2 s, in the middle');
  assert.ok(/position="-20\.[0-9]+ -14\.[0-9]+"/.test(x), 'the lower third at the left, low (% of the frame height)');
  assert.deepStrictEqual(V.dvFont('sansblack'), ['Noto Sans Ethiopic', 'Black']);
  assert.deepStrictEqual(V.dvFont('menbere'), ['Menbere', 'Bold']);
  const n = E.sendNote(plan, st, false, V.dvBox);
  assert.ok(/3 titles \(as text you can edit\)/.test(n.came) && /the box behind titles/.test(n.left), 'the note: titles came, their box stays in the MP4');
});

console.log('\n' + passed + ' passed');
