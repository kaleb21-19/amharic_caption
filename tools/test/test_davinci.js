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
  assert.deepStrictEqual([d.font, d.k, d.y, d.box, d.outline, d.pos], ['Amharic Captions Sans', 1.33, 0.7, true, false, 'bottom']);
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
  assert.ok(r.text.includes('lang = "am"') && r.text.includes('font = "Amharic Captions Sans", style = "Bold", k = 1'));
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

test('the installed script holds the captions itself: no other file to read', () => {
  const cues = [{ start: 0.5, end: 1, text: 'ዋጋው $& $1 ብር "ነው"' }];
  const d = V.dataLua([{ path: 'C:\\v\\a.mp4', cues }], V.lookFor('plain', {}), 'am').text;
  const s = V.withData(LUA, d);
  assert.ok(s.includes('local DATA = function()\n' + d + '\nend'), 'word for word, a $ too');
  assert.strictEqual((s.match(/^local DATA = /gm) || []).length, 1);
  assert.throws(() => V.withData('print(1)', 'x'), /DATA/);
});

test('the script uses nothing the free DaVinci 21.1.x took away', () => {
  const code = LUA.split(/\r?\n/).map((l) => l.replace(/--.*$/, '')).join('\n');
  for (const gone of ['dofile', 'loadfile', 'require', 'os%.execute', 'os%.remove', 'os%.rename', 'io%.', 'bmd%.readfile', 'bmd%.readdir', 'SavePrefs', 'LoadPrefs', 'UIManager'])
    assert.ok(!new RegExp('(^|[^\\w.])' + gone.replace(/%/g, '\\') + (/\.$/.test(gone) ? '' : '\\b')).test(code), gone);
  const ui = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'studio_davinci.js'), 'utf8');
  assert.ok(ui.includes('V.withData(src, data.text)') && !ui.includes('captions.lua'));
});

test('a camera at 23.976, 29.97 or 59.94 keeps its rate: a refused SetSetting is not passed over', () => {
  assert.ok(LUA.includes('not nt:SetSetting("timelineFrameRate", tostring(fr))'), 'a video on no timeline');
  assert.ok(LUA.includes('not nt:SetSetting(k, tostring(v)) and k == "timelineFrameRate"'), 'the Text+ way');
  const r = V.rateFiles();
  // DaVinci says 23.976, 29.97, 59.94; the script asks for floor(x * 1000 + .5)
  assert.deepStrictEqual(r.map((x) => x[0]), ['rate-23976.fcpxml', 'rate-29970.fcpxml', 'rate-59940.fcpxml']);
  assert.ok(r[1][1].includes('frameDuration="1001/30000s"'));
  assert.ok(fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'studio_davinci.js'), 'utf8').includes('V.rateFiles()'));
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
  // only the video itself (1.57: no timeline with it yet) and our subtitles (1.95.102)
  const imports = LUA.match(/ImportMedia\([^\n]*/g) || [];
  assert.ok(imports.length && imports.every((x) => /v\.path|S\.srt/.test(x)) && !/(startFrame|endFrame)\s*=/.test(LUA), 'no partial subtitles (one stopped DaVinci 21: Sm2MpObject.cpp)');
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

test('1.95.70 the captions as one ready DaVinci timeline (.drt): same frames and look as the script', () => {
  const D = require('../../app/davinci_drt.js');
  const look = V.lookFor('bold', { text: '#FFE500' });
  const cues = [{ start: 0.4, end: 1.5, text: 'ሰላም "ጓደኞቼ"' }, { start: 1.4, end: 3, text: 'a\\b <c> & ዛሬ' }, { start: 5, end: 5.03, text: 'አጭር' }, { start: 99, end: 100, text: 'ውጭ' }];
  // never two at once, 2 frames at least, inside the edit
  assert.deepStrictEqual(D.frames(cues, 30, 300).map((c) => [c.a, c.b]), [[12, 42], [42, 90]]);
  const r = D.captionsDrt({ name: 'ሙከራ & <1>', fps: 30, W: 1080, H: 1920, len: 300, cues, look });
  assert.strictEqual(r.n, 2);
  assert.ok(!/[^\x00-\xff]/.test(r.data), 'bytes only: written as latin1');
  // a real zip: every file there, with the right checksum
  const buf = Buffer.from(r.data, 'latin1'), files = {}, zlib = require('zlib');
  for (let at = 0; buf.readUInt32LE(at) === 0x04034b50;) {
    const n = buf.readUInt16LE(at + 26), size = buf.readUInt32LE(at + 22), from = at + 30 + n;
    files[buf.toString('utf8', at + 30, from)] = buf.slice(from, from + size); at = from + size;
  }
  const names = Object.keys(files);
  assert.deepStrictEqual([names[0], names[1], /^SeqContainer\/[0-9a-f-]{36}\.xml$/.test(names[2]), names.length], ['project.xml', 'MediaPool/Master/MpFolder.xml', true, 3]);
  const all = names.map((k) => files[k].toString('utf8')).join('\n');
  assert.ok(!/@x?\d+@|@[A-Z]+@|undefined|NaN/.test(all), 'every place of the template is filled');
  assert.ok(all.includes('ሙከራ &amp; &lt;1&gt;'), 'the name, escaped');
  assert.ok(!/[A-Z]:[\\/]|Users/.test(all), 'no path of the computer it was made on');
  // the Text+ itself, unpacked as DaVinci does
  const comps = (all.match(/<CompositionBA>([0-9a-f]+)/g) || []).map((x) => {
    const b = Buffer.from(x.slice(15), 'hex'), u = zlib.inflateSync(b.slice(4));
    assert.strictEqual(b.readUInt32BE(0), u.length); return u.toString('utf8');
  });
  assert.strictEqual(comps.length, 2);
  assert.ok(comps[0].includes('StyledText = Input { Value = "ሰላም \\"ጓደኞቼ\\""'), 'Amharic and quotes');
  assert.ok(comps[1].includes('a\\\\b <c> & ዛሬ'), 'a backslash');
  assert.ok(comps[0].includes('Font = Input { Value = ' + V.luaStr(look.font)) && comps[0].includes('GlobalOut = Input { Value = 29,'));
  assert.ok(D.captionsDrt({ name: 'x', fps: 30, W: 1080, H: 1920, len: 300, cues: [], look }) === null, 'nothing to put');
  // a long video: the plain zlib blocks (65,535 bytes each) still open
  const long = D.captionsDrt({ name: 'x', fps: 30, W: 1080, H: 1920, len: 9e5, look, cues: [{ start: 0, end: 5, text: 'ሰላም '.repeat(9000) }] });
  const hex = Buffer.from(long.data, 'latin1').toString('latin1').match(/<CompositionBA>([0-9a-f]+)/)[1];
  assert.ok(zlib.inflateSync(Buffer.from(hex, 'hex').slice(4)).length > 65535);
});

test('1.95.70 the look numbers compared live in DaVinci 21.1.1: size, place, box, outline', () => {
  const D = require('../../app/davinci_drt.js');
  const b = V.lookFor('bold', {}), em = b.ems[0] * 1920, i = D.inputs('ሰላም', b, 1080, 1920);
  assert.ok(Math.abs(i.Size - em * 1.25 / 1080) < 1e-5);
  assert.deepStrictEqual([i.Enabled2, i.Thickness2, i.Softness2, i.Enabled4], ['1', '0.08', '1', undefined], 'the outline as the script makes it (Softness2 1: DaVinci\'s own when switched on)');
  const p = D.inputs('ሰላም', V.lookFor('podcast', { box: true, color: '#7A2CFF' }), 1920, 1080);
  assert.deepStrictEqual([p.Enabled4, p.Alpha4, p.Enabled2], ['1', '0.6', undefined]);
  assert.deepStrictEqual(D.wrap('አንድ ሁለት ሦስት አራት', 10, true), ['አንድ ሁለት\nሦስት አራት', 2], 'two even lines');
  // the same formulas stand in the script: change one, change both
  for (const s of ['em * (L.dv or 1) / W', '(L.ems and 0.5 or 0.62) * em']) assert.ok(LUA.includes(s), s);
});

test('1.95.70 the script takes the ready file only where it is safe, else makes them one by one', () => {
  assert.ok(LUA.includes('if editTl and E.drt and W == E.w and H == E.h'), 'only onto the Studio\'s own edit, same frame');
  assert.ok(LUA.includes('>= 210101'), 'older DaVinci shows an error box: never offered there');
  assert.ok(LUA.includes('if made == E.drtN and same4 then'), 'every caption in, or not used');
  assert.ok(LUA.indexOf('if not ct then\nct = tl:DuplicateTimeline(name)'.replace(/\n/g, LUA.includes('\r\n') ? '\r\n' : '\n')) > 0, 'the old way stays');
  const edit = { file: 'C:/e.fcpxml', name: 'n', fps: 30, len: 300, sig: [0], cues: [{ start: 0, end: 1, text: 'ሀ' }] };
  const look = V.lookFor('bold', {});
  assert.ok(!V.dataLua([], look, 'am', edit).text.includes('drt'), 'no file: as before');
  assert.ok(V.dataLua([], look, 'am', Object.assign({ drt: 'C:\\a b\\x.drt', drtN: 1, w: 1080, h: 1920 }, edit)).text.includes('drt = "C:/a b/x.drt", drtN = 1, w = 1080, h = 1920'));
  const root = path.join(__dirname, '..', '..'), rd = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  assert.ok(rd('app/studio_davinci.js').includes("encoding: 'latin1'"));
  for (const f of ['app/amh_app.py', 'tools/build.sh', 'tools/build_win.ps1']) assert.ok(rd(f).includes('davinci_drt.js'), f + ' ships it');
});

test('1.95.70 digits and English in DaVinci: every caption font has them, under the style name it carries', () => {
  // a TrueType file: its names, and whether a letter is in it (cmap format 4)
  const font = (f) => {
    const b = fs.readFileSync(path.join(__dirname, '..', 'fonts', f)), tab = {}, names = {};
    for (let i = 0; i < b.readUInt16BE(4); i++) { const o = 12 + i * 16; tab[b.toString('latin1', o, o + 4)] = b.readUInt32BE(o + 8); }
    const n = tab.name, str = n + b.readUInt16BE(n + 4);
    for (let i = 0; i < b.readUInt16BE(n + 2); i++) {
      const o = n + 6 + i * 12, at = str + b.readUInt16BE(o + 10);
      if (b.readUInt16BE(o) === 3 && b.readUInt16BE(o + 4) === 0x409) names[b.readUInt16BE(o + 6)] = Buffer.from(b.slice(at, at + b.readUInt16BE(o + 8))).swap16().toString('utf16le');
    }
    const c = tab.cmap; let s = 0;
    for (let i = 0; i < b.readUInt16BE(c + 2); i++) { const t = c + b.readUInt32BE(c + 8 + i * 8); if (b.readUInt16BE(t) === 4) s = t; }
    const seg = b.readUInt16BE(s + 6), has = (u) => {
      for (let i = 0; i < seg; i += 2) {
        if (b.readUInt16BE(s + 14 + i) < u) continue;
        const st = b.readUInt16BE(s + 16 + seg + i), ro = s + 16 + 3 * seg + i, off = b.readUInt16BE(ro);
        if (st > u) return false;
        return (off ? b.readUInt16BE(ro + off + (u - st) * 2) : (u + b.readUInt16BE(s + 16 + 2 * seg + i)) & 65535) !== 0;
      }
      return false;
    };
    return { family: names[1], style: names[2], has };
  };
  const all = fs.readdirSync(path.join(__dirname, '..', 'fonts')).filter((f) => /\.ttf$/.test(f)).map(font);
  for (const [id, [fam, sty]] of Object.entries(V.FONTS)) {
    const f = all.find((x) => x.family === fam && x.style === sty);
    assert.ok(f, id + ': ' + fam + ' / ' + sty + ' is a shipped font (WashRa as "Regular" drew no captions at all)');
    for (const ch of 'ሰላም፣።09%AZaz.,!?$()-') assert.ok(f.has(ch.codePointAt(0)), id + ' has ' + ch);
  }
  assert.ok(!font('NotoSansEthiopic-Bold.ttf').has(0x32), 'why: the old font has no 2 (else this font is not needed)');
  assert.deepStrictEqual(V.dvFont('sans'), ['Noto Sans Ethiopic', 'Bold'], 'titles fill in digits by themselves: as before');
  // seen without a restart, before anything is put in; the old font if it is not there
  assert.ok(LUA.indexOf('fm:ScanDir()') > 0 && LUA.indexOf('fm:ScanDir()') < LUA.indexOf('ImportTimelineFromFile(E.file'));
  assert.ok(LUA.includes('D.look.font = OLDFONT'));
});

test('1.95.100 the Pro looks reach DaVinci: weight, colour, box; a weight listed either way is found', () => {
  const D = require('../../app/davinci_drt.js');
  const b = V.lookFor('probold', { font: 'sansblack' });
  assert.deepStrictEqual([b.font, b.style, b.alt], ['Noto Sans Ethiopic Black', 'Regular', ['Noto Sans Ethiopic', 'Black']]);
  assert.deepStrictEqual(V.lookFor('progold', { font: 'serifblack' }).color, V.rgb('#F3D38A'));
  const tv = V.lookFor('protv', { font: 'sansmedium', color: '#FF0000' });
  assert.deepStrictEqual([tv.box, tv.outline, tv.boxA, tv.boxColor], [true, false, 0.72, V.rgb('#0B0D12')], 'the accent never colours the box');
  assert.strictEqual(D.inputs('ሰላም', tv, 1080, 1920).Alpha4, '0.72');
  const t = V.dataLua([{ path: 'a.mp4', cues: [{ start: 0, end: 1, text: 'ሀ' }] }], tv, 'am').text;
  assert.ok(t.includes('boxA = 0.72') && t.includes('alt = { "Noto Sans Ethiopic", "Medium" }'));
  assert.ok(LUA.includes('L.boxA or 0.6') && LUA.includes('face(alt[1], alt[2])'));
});

test('1.95.102 plain text: the captions as a subtitle file, in order, never two at once', () => {
  const r = V.srt([{ start: 3, end: 4, text: 'ሁለት' }, { start: 0.5, end: 3.2, text: 'ሰላም *ጓደኞቼ* ~እህ~' }, { start: 5, end: 5.05, text: 'አጭር' }, { start: 6, end: 7, text: ' ' }, { start: 3661.5, end: 3662, text: 'a\nb' }]);
  assert.deepStrictEqual([r.n, r.first], [3, 0.5]);
  assert.strictEqual(r.text, '1\r\n00:00:00,500 --> 00:00:03,000\r\nሰላም ጓደኞቼ\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\nሁለት\r\n\r\n3\r\n01:01:01,500 --> 01:01:02,000\r\na b\r\n');
  assert.deepStrictEqual([V.srt([]).n, V.srt(null).text], [0, '']);
  const cues = [{ start: 0.5, end: 1, text: 'ሀ' }], f = { file: 'C:\\d\\x.srt', n: 1, first: 0.5 };
  const v = V.dataLua([{ path: 'a.mp4', cues, srt: f }], V.lookFor('plain', {}), 'am').text;
  assert.ok(v.includes('{ path = "a.mp4", srt = "C:/d/x.srt", srtN = 1, srtA = 0.5, cues = {'), v);
  const e = V.dataLua([{ path: 'a.mp4', cues }], V.lookFor('plain', {}), 'am', { file: 'e.fcpxml', name: 'E', fps: 30, len: 60, sig: [0], cues, srt: f }).text;
  assert.ok(e.includes(', srt = "C:/d/x.srt", srtN = 1, srtA = 0.5, cues = {') && e.includes('{ path = "a.mp4", cues = {'));
});

test('1.95.102 the script: subtitles first, the video under them, checked, else taken away', () => {
  const at = (x) => { const i = LUA.indexOf(x); assert.ok(i > 0, x); return i; };
  assert.ok(at('mp:AppendToTimeline({ sub })') < at('mediaPoolItem = under'), 'DaVinci puts subtitles after the last clip');
  assert.ok(at('#subs == S.srtN') < LUA.lastIndexOf('mp:DeleteTimelines({ nt })') && LUA.lastIndexOf('mp:DeleteTimelines({ nt })') < at('local function style('), 'the Text+ way stays behind it');
  const ui = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'studio_davinci.js'), 'utf8');
  assert.ok(ui.includes("'Amharic Captions ' + V.editMark(s.text) + '.srt'"), 'new words = a new file');
  assert.ok(ui.includes('if (fresh && !(edit && edit.srt)) say('), 'plain text needs no new fonts: no "restart DaVinci"');
  assert.ok(fs.readFileSync(path.join(__dirname, '..', '..', 'panel', 'js', 'main.js'), 'utf8').includes('DaVinci gets plain text.'));
});

test('1.95.136 the edit open in DaVinci: messages, cuts, names', () => {
  assert.strictEqual(V.linkRead('err\ttimeline'), null, 'half written = not there');
  assert.deepStrictEqual(V.linkRead('name\tሰላም edit\r\nfps\t29.97\r\nend\t1\r\n'), { name: 'ሰላም edit', fps: '29.97' });
  assert.deepStrictEqual(V.linkRead(V.linkText({ act: 'put', name: 'a\tb\nc' })), { act: 'put', name: 'a b c' });
  assert.deepStrictEqual(V.linkCuts({ cuts1: '0-10-1 10-20-2', cuts2: '20-30-1 5-5-3' }), [[0, 10, 1], [10, 20, 2], [20, 30, 1]]);
  assert.strictEqual(V.linkFps('29.97'), 30000 / 1001);
  assert.strictEqual(V.linkFps('25'), 25);
  assert.deepStrictEqual(V.linkCues([{ start: 0, end: 1, text: '*ሰላም*' }, { start: 2, end: 2, text: 'ሀ' }, { start: 3, end: 4, text: ' ' }]), [[0, 1, 'ሰላም']]);
  assert.strictEqual(V.linkName('My: edit / 2?'), 'My edit 2');
  assert.strictEqual(V.linkName('...'), 'DaVinci');
});

test('1.95.136 its script: nothing free DaVinci took away, the editor\'s timeline only read', () => {
  const rd = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
  const S = rd('app/amh_dvlink.lua'), code = S.replace(/\r/g, '').replace(/--.*$/gm, '');
  assert.ok(!/\bio\.|os\.execute|os\.remove|dofile|loadfile|require|SavePrefs|UIManager/.test(code));
  assert.strictEqual(code.split('DeleteTimelines').length, 2, 'only a copy that came in wrong');
  assert.ok(code.indexOf('mp:DeleteTimelines({ t })') > code.indexOf('mp:ImportTimelineFromFile'));
  assert.ok(!/DeleteClips|AppendToTimeline|SetSetting\(|DeleteAllRenderJobs|DeleteTrack/.test(code));
  assert.ok(/local DATA = nil/.test(S) && V.withData(S, 'return { dir = "C:/x/", wait = 1 }').includes('C:/x/'));
  const ui = rd('app/studio_dvlink.js'), b = [rd('tools/build.sh'), rd('tools/build_win.ps1'), rd('app/amh_app.py')];
  for (const f of ['studio_dvlink.js', 'amh_dvlink.lua']) b.forEach((x) => assert.ok(x.includes(f), f));
  b.slice(0, 2).forEach((x) => assert.ok(x.includes('amh_dvlink.py')));
  ['project', 'timeline', 'nosound', 'render', 'gone', 'check'].forEach((k) => { assert.ok(new RegExp('^    ' + k + ': \\[', 'm').test(ui), k); assert.ok(S.includes('"' + k + '"'), k); });
});

console.log('\n' + passed + ' passed');
