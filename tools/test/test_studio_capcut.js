#!/usr/bin/env node
/*
 * test_studio_capcut.js - the Studio's "Add captions" to an existing CapCut
 * project (app/studio_capcut.js). CapCut saves its own edits when it closes,
 * so the draft we write must be the one we read AFTER the editor closed, not
 * the one we read before transcription (1.94.13).
 *
 * Run:  node tools/test/test_studio_capcut.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'studio_capcut.js'), 'utf8');
let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('  [OK] ' + name); }
  catch (e) { failed++; console.log('  [FAIL] ' + name + '\n         ' + (e && e.stack || e)); }
}

function fakeEl(tag) {
  return {
    tag, className: '', textContent: '', value: '', children: [], firstChild: null, style: {},
    appendChild(c) { this.children.push(c); return c; },
    addEventListener() {}, remove() {}, classList: { add() {}, remove() {} }
  };
}

// reads: what draft_content.json returns on the 1st, 2nd, ... read. CapCut's
// save during transcription is simulated by a different second answer.
function load(dir, reads) {
  let count = 0, built = 0;
  const draftFile = path.join(dir, 'draft_content.json');
  const fakeFs = Object.assign({}, fs, {
    readFileSync(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(draftFile)) {
        return reads[Math.min(count++, reads.length - 1)];
      }
      return fs.readFileSync(p, ...rest);
    }
  });
  const C = {
    CC_ANIMS: {},
    normPath: (p) => String(p || '').replace(/\\/g, '/'),
    videosOf: (d) => ((d && d.materials && d.materials.videos) || []).filter((v) => v.type !== 'photo').map((v) => v.path),
    summary: () => ({ videos: [], ours: false }),
    PRO: {}, CC_ANIMS: {}, ourTracks: () => [], expectedSent: () => null, userEdits: () => [],
    keepEdits: (b) => b, sentMap: () => ({}), lookFor: () => ({}),
    buildTrackAll: () => { built++; return { placed: 1 }; },
    addTrack: (d) => d
  };
  const sb = {
    console, require, setTimeout, clearTimeout, setImmediate,
    MutationObserver: class { observe() {} disconnect() {} }, addEventListener() {},
    fs: fakeFs, path, os, AmhCapCut: C,
    process: { platform: 'win32', env: { LOCALAPPDATA: path.join(dir, 'local') } },
    spawn: () => ({ stdout: { on() {} }, on(e, f) { if (e === 'close') setImmediate(() => f(0)); } }),
    document: { createElement: (tag) => fakeEl(tag), getElementById: () => fakeEl('div') },
    AMH_LANG: 'en', loadSettings: () => ({ ccAnim: 'none' }), saveSettings() {},
    reviewCues: [], transcribeExtra: async () => []
  };
  sb.window = sb;
  sb.__amhApp = { call() {} };
  sb.__amhStudio = { projDir: () => path.join(dir, 'studio'), listProjects: () => [] };
  sb.AmhStudio = { projectId: () => 'test' };
  vm.createContext(sb);
  vm.runInContext(SRC, sb, { filename: 'studio_capcut.js' });
  return { sb, built: () => built };
}

function draftWith(video) {
  return { canvas_config: { width: 1080, height: 1920 },
           materials: { videos: [{ id: 'v1', path: video }] }, tracks: [] };
}

(async () => {
  await t('captions use the draft CapCut saved while Studio was transcribing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_capcut_'));
    try {
      const video = path.join(dir, 'talk.mp4');
      fs.writeFileSync(video, 'x');
      const v1 = draftWith(video);
      const file = path.join(dir, 'draft_content.json');
      fs.writeFileSync(file, JSON.stringify(v1));
      const v2 = JSON.parse(JSON.stringify(v1));
      v2.editorFix = true;                       // the editor's change in CapCut
      const { sb, built } = load(dir, [JSON.stringify(v1), JSON.stringify(v2)]);
      await sb.__amhCapCut.captionProject({ name: 'Demo', dir }, fakeEl('div'));
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(written.editorFix, true, 'the change made in CapCut was not overwritten');
      assert.strictEqual(built(), 1, 'the captions were still written');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t('a video removed from the project while transcribing is not written back', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_capcut_'));
    try {
      const video = path.join(dir, 'talk.mp4');
      fs.writeFileSync(video, 'x');
      const v1 = draftWith(video);
      const file = path.join(dir, 'draft_content.json');
      fs.writeFileSync(file, JSON.stringify(v1));
      const v2 = JSON.parse(JSON.stringify(v1));
      v2.materials.videos = [];                  // the editor removed the clip
      const out = fakeEl('div');
      const { sb, built } = load(dir, [JSON.stringify(v1), JSON.stringify(v2)]);
      await sb.__amhCapCut.captionProject({ name: 'Demo', dir }, out);
      assert.strictEqual(built(), 0, 'no captions built for a video no longer in the project');
      assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).editorFix, undefined, 'the project file was left alone');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // 1.95.68 (owner: "the user came for the caption"): the CapCut card is ONE
  // button; the CapCut animation is folded under Options, not a step
  await t('the CapCut card: one Send button, a new project straight away, the animation folded', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh-cccard-'));
    try {
      const { sb } = load(dir, ['{}']);
      sb.__amhAppChosen = () => ({ path: path.join(dir, 'v.mp4'), name: 'v.mp4' });
      sb.STYLE = 'highlight';
      sb.styleLabel = () => 'Highlight';
      let made = null;
      const card = (icon, title, sub) => {
        const c = fakeEl('div'), h = fakeEl('div'), out = fakeEl('div');
        c.appendChild(h); c.appendChild(out);
        made = { icon, title, sub };
        return { c, h, out };
      };
      const k = sb.__amhCapCutCard(card);
      assert.strictEqual(made.title, 'CapCut');
      assert.ok(/new CapCut project/.test(made.sub) && /Highlight/.test(made.sub), 'says it makes a new CapCut project, in which style');
      const btns = k.h.children.filter((b) => b.tag === 'button');
      assert.strictEqual(btns.length, 1, 'one button, not Projects + New project');
      assert.ok(/Open in CapCut/.test(btns[0].textContent));
      const deep = (n) => [n].concat(...(n.children || []).map(deep));
      assert.ok(!deep(k.c).some((n) => n.tag === 'details' || n.tag === 'select'), 'no Options: one button and nothing to choose');
      k.run();
      assert.strictEqual(btns[0].style.display, 'none', 'pressed once: the button makes room for the result');
      // 1.95.68 (owner: the user starts from the Studio): straight to a NEW
      // project - no list of existing projects, no "close CapCut"
      const said = k.out.children.map((n) => n.textContent).join(' | ');
      assert.ok(/CapCut was not found/.test(said), 'went straight to making a new project: ' + said);
      assert.ok(!/Choose the CapCut project|Close CapCut/.test(said), 'no project list, no close-CapCut step');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // a new project was a black tile on CapCut's home until it was opened once,
  // and "first in your projects" was not always true (CapCut sorts by last edit)
  let filter = '';
  for (const coverOk of [true, false]) {
    await t('a new project ' + (coverOk ? 'has its picture on CapCut\'s home' : 'is still made when the picture fails'), async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh-ccnew-'));
      try {
        const { sb } = load(dir, ['{}']);
        const app = path.join(__dirname, '..', '..', 'app'), video = path.join(dir, 'talk.mp4');
        fs.writeFileSync(video, 'x');
        const root = sb.__amhCapCut.draftsDir();
        fs.mkdirSync(root, { recursive: true });
        Object.assign(sb.AmhCapCut, require(path.join(app, 'capcut_core.js')));
        Object.assign(sb, {
          FONT_FILES: { sans: ['none.ttf'] }, FFMPEG: 'ffmpeg', TextDecoder,
          reviewCues: [{ start: 1, end: 3, text: 'ሰላም ጓደኞቼ' }],
          fetch: async () => ({ json: async () => JSON.parse(fs.readFileSync(path.join(app, 'capcut_new.json'), 'utf8')) }),
          execFile: (exe, args, o, cb) => {
            if (args.indexOf('-frames:v') < 0) return cb(null, '', 'Duration: 00:00:05.00\nStream #0:0: Video: h264, 1080x1920\nStream #0:1: Audio: aac');
            if (!coverOk) return cb(new Error('no picture'));
            filter = args[args.indexOf('-vf') + 1];
            fs.writeFileSync(args[args.length - 1], 'jpg');
            cb(null, '', '');
          }
        });
        const done = []; sb.__amhMarkDone = (k) => done.push(k);
        const calls = []; let bits = '', polls = 0;
        sb.__amhApp.call = (op, a) => { calls.push(op + ' ' + a.join()); if (op === 'openCapcut') { bits = a[1]; return true; } if (op === 'openCapcutState') return ++polls < 2 ? 'wait' : 'open'; return op === 'openEditor' ? coverOk : 'x'; };
        const out = fakeEl('div');
        await sb.__amhCapCut.newProject(video, out);
        const texts = (n) => [n.textContent].concat((n.children || []).map(texts)).join(' | '), said = texts(out);
        const made = fs.readdirSync(root);
        assert.strictEqual(made.length, 1, said);
        assert.deepStrictEqual(done, ['capcut'], 'the project is marked done, once');
        assert.ok((coverOk ? /CapCut is opening/ : /Ready in CapCut/).test(said), said);
        assert.ok(calls.indexOf('openEditor capcut') >= 0, 'CapCut opens by itself');
        if (coverOk) {      // ... and the project in it: the strip in its picture is the one asked for
          assert.ok(/^1[01]{14}1$/.test(bits) && bits.split('1').length === 10, bits);
          const at = (filter.match(/x=(\d+):y=29/g) || []).map((x) => (Number(x.slice(2).split(':')[0]) - 48) / 24);
          assert.strictEqual(Array.from({ length: 16 }, (_, i) => (at.indexOf(i) >= 0 ? '1' : '0')).join(''), bits);
          assert.ok(/opens by itself/.test(said) && !/click this project/.test(said), said);
          await new Promise((res) => setTimeout(res, 1700));
          assert.ok(/Your project is open/.test(texts(out)) && /Open in CapCut/.test(texts(out)), texts(out));
        } else assert.ok(/click this project/.test(said) && !bits, 'no picture: the person clicks');
        assert.strictEqual(fs.existsSync(path.join(root, made[0], 'draft_cover.jpg')), coverOk);
        assert.ok(said.indexOf(made[0]) > 0 && !/is first/.test(said), 'names the project, promises no place: ' + said);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }

  // 1.95.148 (customers: "not what they made in the Studio, the font, everything")
  for (const drawn of [true, false]) {
    await t(drawn ? 'the captions go to CapCut as the Studio draws them, the text under a closed eye' : 'they cannot be drawn: the text captions stay in sight', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh-ccexact-'));
      try {
        const { sb } = load(dir, ['{}']);
        const app = path.join(__dirname, '..', '..', 'app'), video = path.join(dir, 'talk.mp4');
        fs.writeFileSync(video, 'x');
        const root = sb.__amhCapCut.draftsDir();
        fs.mkdirSync(root, { recursive: true });
        Object.assign(sb.AmhCapCut, require(path.join(app, 'capcut_core.js')));
        let job = null, empty = null, file = '';
        Object.assign(sb, {
          FONT_FILES: { sans: ['none.ttf'] }, FFMPEG: 'ffmpeg', TextDecoder, STYLE: 'kcollage', STYLE_OK: true,
          styleOpts: () => ({ font: 'menbere', size: 1.2 }), needsTag: () => false,
          styleCues: (c) => c.map((q) => [q.text, q.start, q.end]),
          renderStyled: async (j, note) => {
            job = j; empty = fs.readdirSync(root).length === 0; file = j.out; note(0.5);
            fs.writeFileSync(j.out, 'mov');
            if (!drawn) throw new Error('no');
            return { ok: true, t0: 1, duration: 2, spans: [[0, 1], [1, 2]] };
          },
          reviewCues: [{ start: 1, end: 3, text: 'ሰላም ጓደኞቼ' }],
          fetch: async () => ({ json: async () => JSON.parse(fs.readFileSync(path.join(app, 'capcut_new.json'), 'utf8')) }),
          execFile: (exe, args, o, cb) => (args.indexOf('-frames:v') < 0 ? cb(null, '', 'Duration: 00:00:05.00\nStream #0:0: Video: h264, 1080x1920\nStream #0:1: Audio: aac') : cb(new Error('no picture')))
        });
        const out = fakeEl('div');
        await sb.__amhCapCut.newProject(video, out);
        const said = JSON.stringify(out, (k, v) => (k === 'firstChild' ? undefined : v));
        const made = fs.readdirSync(root);
        assert.strictEqual(made.length, 1, said);
        const d = JSON.parse(fs.readFileSync(path.join(root, made[0], 'draft_content.json'), 'utf8')), mov = path.join(root, made[0], 'amharic', 'Captions.mov');
        assert.ok(job.style === 'kcollage' && job.mode === 'overlay' && job.opts.font === 'menbere' && job.opts.size === 1.2 && job.width === 1080 && job.height === 1920, 'the person\'s own look, font and size');
        assert.ok(empty, 'CapCut never sees a half-made project: the folder comes when all is drawn');
        assert.ok(!fs.existsSync(file), 'nothing left in the temp folder');
        assert.strictEqual(fs.existsSync(mov), drawn);
        const text = d.tracks.find((x) => x.type === 'text');
        assert.strictEqual(d.tracks.length, drawn ? 3 : 2);
        assert.strictEqual(text.attribute, drawn ? 2 : 0);
        assert.strictEqual(d.materials.videos.some((m) => /^##_draftpath_placeholder_[-0-9A-F]+_##\/amharic\/Captions\.mov$/.test(m.path)), drawn, 'inside the project: a new name does not lose it');
        assert.strictEqual(/press «Update in CapCut»/.test(said), drawn, said);
        assert.strictEqual(/could not draw/.test(said), !drawn, 'said honestly');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }

  // 1.95.150 (owner: "what if he wants to break the word, remove it, make it different")
  await t('Update in CapCut: the same project, the Studio\'s changes in, the person\'s own changes kept', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh-ccup-'));
    try {
      const { sb } = load(dir, ['{}']);
      const app = path.join(__dirname, '..', '..', 'app'), video = path.join(dir, 'talk.mp4');
      fs.writeFileSync(video, 'x');
      const root = sb.__amhCapCut.draftsDir(); fs.mkdirSync(root, { recursive: true });
      Object.assign(sb.AmhCapCut, require(path.join(app, 'capcut_core.js')));
      let spans = [[0, 1], [1, 2]], n = 0, drawn = null, fail = false, shut = ['wait', 'dialog', 'closed'], renders = 0, onDraw = null;
      Object.assign(sb, {
        FONT_FILES: { sans: ['none.ttf'] }, FFMPEG: 'ffmpeg', TextDecoder, STYLE: 'kcollage', STYLE_OK: true, styleLabel: () => 'Collage', loadStyle: 0,
        styleOpts: () => ({}), needsTag: () => false, styleCues: (c) => c.map((q) => [q.text, q.start, q.end]), renderReview: () => { renders++; },
        renderStyled: async (j) => { drawn = j; if (fail) throw new Error('no'); fs.writeFileSync(j.out, 'mov' + (++n)); if (onDraw) onDraw(); return { ok: true, t0: 1, duration: 2, spans }; },
        reviewCues: [{ start: 1, end: 2, text: 'ሰላም ጓደኞቼ' }, { start: 2, end: 3, text: 'ቡና ዛሬ' }],
        fetch: async () => ({ json: async () => JSON.parse(fs.readFileSync(path.join(app, 'capcut_new.json'), 'utf8')) }),
        execFile: (exe, args, o, cb) => (args.indexOf('-frames:v') < 0 ? cb(null, '', 'Duration: 00:00:05.00\nStream #0:0: Video: h264, 1080x1920\nStream #0:1: Audio: aac') : cb(new Error('no picture')))
      });
      sb.AmhStudio.projectId = (p) => String(p).replace(/\W+/g, '_').slice(-60);
      sb.__amhApp.call = (op) => (op === 'closeCapcut' ? (shut.length > 1 ? shut.shift() : shut[0]) : true);
      const card = () => { const h = fakeEl('div'), out = fakeEl('div'); const k = sb.__amhCapCutCard((i, title, sub) => ({ c: fakeEl('div'), h, out, sub })); return { k, h, out }; };
      sb.__amhAppChosen = () => ({ path: video, name: 'talk.mp4' });
      assert.deepStrictEqual(card().h.children.map((b) => b.textContent), ['✂️ Open in CapCut'], 'the first time');
      await sb.__amhCapCut.newProject(video, fakeEl('div'));
      const c1 = card();
      assert.deepStrictEqual(c1.h.children.map((b) => b.textContent), ['✂️ Update in CapCut', 'Make a new project'], 'and after that');
      // the person works in CapCut: a caption bigger, a word changed in the text line, an effect; the project gets another name
      const was = path.join(root, fs.readdirSync(root)[0]), now = path.join(root, 'My name'), read = (f) => JSON.parse(fs.readFileSync(path.join(now, f), 'utf8'));
      fs.renameSync(was, now);
      const d = read('draft_content.json'), tl = path.join('Timelines', d.id);
      d.tracks[1].segments[0].clip.scale = { x: 1.5, y: 1.5 }; d.tracks.push({ id: 'FX', type: 'effect', segments: [] });
      const words = d.tracks.find((x) => x.type === 'text').segments.map((g) => d.materials.texts.find((m) => m.id === g.material_id)).find((m) => /ዛሬ/.test(m.content));
      words.content = words.content.replace('ዛሬ', 'ነገ');
      [now, path.join(now, tl)].forEach((x) => { fs.writeFileSync(path.join(x, 'draft_content.json'), JSON.stringify(d)); fs.writeFileSync(path.join(x, 'template-2.tmp'), JSON.stringify(d)); });
      // ... and in the Studio: the first caption split
      sb.reviewCues.splice(0, 1, { start: 1, end: 1.5, text: 'ሰላም' }, { start: 1.5, end: 2, text: 'ጓደኞቼ' });
      spans = [[0, 0.5], [0.5, 1], [1, 2]];
      // still working in CapCut while the Studio draws: that is kept too
      onDraw = () => { const x = read('draft_content.json'); x.late = 1; fs.writeFileSync(path.join(now, 'draft_content.json'), JSON.stringify(x)); };
      const c2 = card(); assert.ok(sb.__amhCapCut.lastSent(video).name === 'My name', 'found under its new name');
      await sb.__amhCapCut.updateProject(sb.__amhCapCut.lastSent(video), video, c2.out);
      const texts = (q) => [q.textContent].concat((q.children || []).map(texts)).join(' | '), said = texts(c2.out);
      const e = read('draft_content.json');
      assert.strictEqual(fs.readdirSync(root).length, 1, 'no second project: ' + said);
      assert.strictEqual(e.late, 1); assert.ok(e.tracks.some((x) => x.id === 'FX'));
      assert.deepStrictEqual(e.tracks[1].segments.map((g) => [g.target_timerange.start / 1e6, g.clip.scale.x]), [[1, 1.5], [1.5, 1.5], [2, 1]]);
      assert.strictEqual(sb.reviewCues[2].text, 'ቡና ነገ', 'the word typed in CapCut is in the Studio'); assert.ok(renders && drawn.cues.some((q) => /ነገ/.test(q[0])), 'and drawn');
      assert.ok(/words you changed in CapCut are in/.test(said) && /3 captions/.test(said), said);
      for (const f of [path.join(tl, 'draft_content.json'), 'template-2.tmp', path.join(tl, 'template-2.tmp')]) assert.deepStrictEqual(read(f), e, f + ' says the same');
      const mov = e.materials.videos.map((v) => v.path).filter((x) => /amharic/.test(x)); assert.strictEqual(mov.length, 1);
      assert.ok(fs.existsSync(path.join(now, 'amharic', mov[0].split('/').pop())), 'its file is there');
      assert.ok(e.tracks.find((x) => x.type === 'text').attribute === 2);
      assert.ok(fs.existsSync(path.join(now, 'draft_content.json.amharic-captions.bak')));
      // again: only the drawing before stays; a drawing that fails changes nothing
      onDraw = null; await sb.__amhCapCut.updateProject(sb.__amhCapCut.lastSent(video), video, fakeEl('div'));
      assert.strictEqual(fs.readdirSync(path.join(now, 'amharic')).length, 2);
      const keep = fs.readFileSync(path.join(now, 'draft_content.json'), 'utf8'); fail = true;
      const o3 = fakeEl('div'); await sb.__amhCapCut.updateProject(sb.__amhCapCut.lastSent(video), video, o3);
      assert.ok(/as it was/.test(texts(o3)) && /Make a new project/.test(texts(o3)), texts(o3)); assert.strictEqual(fs.readFileSync(path.join(now, 'draft_content.json'), 'utf8'), keep);
      // CapCut running: the folder steps out and in again; if the computer stopped just then, it is put back
      fail = false; let seen = 0;
      sb.spawn = () => ({ stdout: { on: (e, f) => f('CapCut.exe 1') }, on(e, f) { if (e === 'close') setImmediate(() => f(0)); } });
      const look = setInterval(() => { if (!fs.existsSync(now)) seen++; }, 100);
      await sb.__amhCapCut.updateProject(sb.__amhCapCut.lastSent(video), video, fakeEl('div')); clearInterval(look);
      assert.ok(seen > 10 && fs.existsSync(now), 'out for two seconds, and back');
      fs.renameSync(now, path.join(path.dirname(root), 'amh-moving My name'));
      assert.deepStrictEqual(card().h.children.length, 2); assert.ok(fs.existsSync(now), 'put back');
      fs.rmSync(now, { recursive: true, force: true });
      assert.deepStrictEqual(card().h.children.map((b) => b.textContent), ['✂️ Open in CapCut'], 'deleted in CapCut: a new one again');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t('a full disk in the middle of Update leaves all four copies of the project as they were', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amh_full_')), tl = path.join(dir, 'Timelines', 'ID');
    try {
      fs.mkdirSync(tl, { recursive: true });
      const all = [dir, tl].map((x) => ['draft_content.json', 'template-2.tmp'].map((n) => path.join(x, n))).flat(); all.forEach((f) => fs.writeFileSync(f, 'old'));
      const src = SRC.replace(/\r/g, ''), body = src.slice(src.indexOf('  function putDraft('), src.indexOf('\n  }\n', src.indexOf('  function putDraft(')) + 4);
      const run = (room) => { let n = 0; const f2 = Object.assign({}, fs, { writeFileSync(...a) { if (++n > room) { fs.writeFileSync(a[0], 'ha'); throw new Error('ENOSPC: no space left on device'); } return fs.writeFileSync(...a); } }); return new Function('fs', 'path', body + '; return putDraft;')(f2, path); };
      for (const room of [0, 1, 2, 3]) {
        assert.throws(() => run(room)(dir, { id: 'ID' }), /ENOSPC/);
        all.forEach((f) => { assert.strictEqual(fs.readFileSync(f, 'utf8'), 'old'); assert.ok(!fs.existsSync(f + '.new')); });
      }
      run(9)(dir, { id: 'ID' }); all.forEach((f) => assert.strictEqual(fs.readFileSync(f, 'utf8'), '{"id":"ID"}'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
