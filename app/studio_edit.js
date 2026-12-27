/*
 * studio_edit.js — Amharic Captions Studio, the real editor (1.20.0).
 * Design: docs/agent/STUDIO_DESIGN.md. The edit itself: studio_edit_core.js.
 *
 *  · Media (left, 📁): the videos of this project; ＋ import or drop more;
 *    a click puts one at the end of the timeline.
 *  · Player: plays the EDIT (clip after clip, any file), on a canvas in the
 *    chosen format (16:9 · 9:16 · 1:1 · 4:5); drag the picture to move it.
 *  · Timeline: 💬 captions and 🎬 the main track — click to select, drag an
 *    edge to trim, drag a clip to move it, ✂ S splits at the playhead,
 *    Delete removes (the rest closes up), ↶ ↷ for everything.
 *  · ⚙ Clip (right): size, position, volume of the selected clip.
 *  · Speed, colour, transitions (1.24.0): in ⚙ for the selected clip; a
 *    transition is previewed with a second <video> playing the other clip.
 *  · ♪ Music (1.23.0): a music lane under the main track, fades, ducked
 *    under the voice; 🔊 Sound: clean voice, loudness for YouTube/TikTok/TV.
 *  · Export: the whole edit as one render, captions drawn in by the style.
 * Captions belong to the source files (S); the edit's captions (reviewCues)
 * are derived and every change goes back — nothing is lost by cutting.
 */
(function () {
  'use strict';
  const APP = window.__amhApp;
  const S = window.AmhStudio;
  const E = window.AmhEdit;
  const ST = window.__amhStudio;
  const review = document.getElementById('review');
  if (!APP || !S || !E || !ST || !review) return;
  const $ = (id) => document.getElementById(id);
  const tx = (am, en) => ((typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am') ? am : en);
  // 1.94.57 (S2): a failure the editor would not otherwise hear about
  const failNote = (am, en, e, kind) => {
    const r = e ? S.fsReason(e) : null;
    const m = tx(am, en) + (r ? ' — ' + tx(r.am, r.en) : '');
    try { if (typeof log === 'function') log(m); } catch (x) {}
    try { if (typeof toast === 'function') toast(m, kind || 'error'); } catch (x) {}
    return m;
  };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (cls, text, title, fn) => { const b = el('button', cls, text); b.type = 'button'; if (title) b.title = title; if (fn) b.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); fn(e); }); return b; };
  document.documentElement.classList.add('amh-editor');

  // ── state ──────────────────────────────────────────────────────────────
  let media = {};          // id -> { id, path, name, dur, w, h, video, audio }
  let clips = [];          // the main track
  let ovl = [];            // the overlay track (1.21.0): B-roll, photos, logos
  let txt = [];            // the text track (1.22.0): titles, lower thirds, text on a box
  let trk = { tx: [], ov: [], au: [] };   // 🎚 the tracks' hide / mute / lock (1.68)
  let zm = [];             // 🔍 zooms on the main picture (1.60): { id, start, in: 0, out, style, amt, speed, fx, fy }
  let mus = [];            // the music track (1.23.0)
  // clean voice, loudness (1.23.0); 1.71: a new edit is as loud as TikTok /
  // YouTube (-14 LUFS) — a saved project keeps what it had
  const SND_NEW = () => ({ clean: false, loud: 'web' });
  let snd = SND_NEW();
  let SRC = {};            // the captions of each file, in that file's time
  let fmt = '16:9';
  let sel = null;          // the selected clip's id
  let picks = [];
  // 1.71: 🔖 markers (M) and the marked part (I / O) — edit times that follow
  // the video like every item; saved with the project
  let mk = [];             // [{ id, start, in: 0, out: 0 }]
  let io = null;           // { start, in: 0, out: length } or null
  let SHUTTLE = 1;         // L: 1× → 2× → 4×
  let cropEdit = null;     // 1.72 ✂ crop on the picture: { id, v: { l, t, r, b } as seen, ratio }          // 1.70: more selected items (Shift / Ctrl + click); sel = the last one
  let built = false;       // the edit exists for the open review
  let nid = 0;
  const newId = () => 'k' + Date.now().toString(36) + (++nid);
  const primary = () => Object.keys(media)[0] || null;
  const L = () => E.layout(clips);
  const total = () => Math.max(0.1, E.total(clips));

  // ── files: what is in them (ffmpeg -i), their sound wave ───────────────
  const IMAGE = /\.(png|jpe?g|webp)$/i;
  function probe(p) {
    return new Promise((resolve) => {
      execFile(FFMPEG, ['-hide_banner', '-i', p], { timeout: 30000 }, (err, out, errText) => {
        const t = String(errText || (err && err.message) || '');
        const d = t.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        const vm = t.match(/Stream[^\n]*Video:[^\n]*?\s(\d{2,5})x(\d{2,5})/);
        const sh = E.videoShape(t);       // 1.94.56: as shown (a phone's turn applied)
        // (alpha, 1.95.41: a see-through picture - a logo)
        if (IMAGE.test(p)) { resolve({ dur: 0, image: true, w: sh.w, h: sh.h, video: !!vm, audio: false, alpha: /Video:[^\n]*\b(rgba|rgba64\w*|ya8|ya16\w*|pal8|bgra|argb|yuva\w*)\b/.test(t) }); return; }
        const vc = t.match(/Stream[^\n]*Video:\s*(\w+)/), ac = t.match(/Stream[^\n]*Audio:\s*(\w+)/);
        resolve({ dur: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
          w: sh.w, h: sh.h, video: !!vm && !/attached pic/.test(t.slice(t.indexOf(vm[0]), t.indexOf(vm[0]) + 300)),
          audio: /Stream[^\n]*Audio:/.test(t), vc: vc ? vc[1].toLowerCase() : '', ac: ac ? ac[1].toLowerCase() : '' });
      });
    });
  }
  const PEAKS = {};           // media id -> loudness 0-100, 50 a second
  const peaking = {};
  // 🎞 1.94.60 (E1a): pictures on the main track's clips, like CapCut and
  // Premiere - editors find a shot by its picture, not its sound wave. ONE
  // ffmpeg pass per video reads only the key frames (a 30-minute file: a few
  // seconds) into a sheet of up to 600 small frames, kept in the temp folder
  // (made again only when the file changes). One at a time, in the background.
  const STRIPS = {};          // media id -> { img, step, cols, fw, fh, n } (or 'busy' / 'none')
  const stripQ = [];
  let stripBusy = false;
  const STRIP_FH = 64;
  function loadStrip(id) {
    const m = media[id];
    if (!m || !m.video || m.image || STRIPS[id] || !(m.dur > 0) || typeof FFMPEG === 'undefined') return;
    STRIPS[id] = 'busy';
    stripQ.push(id);
    nextStrip();
  }
  // 1.94.98: the Media card shows a real picture of the video (a frame a third
  // of the way in, from the timeline's strip), not a 🎬
  function paintThumb(id) {
    const sp = STRIPS[id];
    if (!sp || !sp.img) return;
    let cvs = [];
    try { cvs = Array.from(document.querySelectorAll('canvas.ed-mpic')).filter((c) => c.dataset.thumb === id); } catch (e) {}
    cvs.forEach((cv) => {
      const g = cv.getContext && cv.getContext('2d');
      if (!g) return;
      const k = Math.min(sp.n - 1, Math.floor(sp.n / 3));
      const W = cv.width, H = cv.height, s = Math.max(W / sp.fw, H / sp.fh), dw = sp.fw * s, dh = sp.fh * s;
      g.drawImage(sp.img, (k % sp.cols) * sp.fw, Math.floor(k / sp.cols) * sp.fh, sp.fw, sp.fh, (W - dw) / 2, (H - dh) / 2, dw, dh);
      if (cv.parentNode) cv.parentNode.classList.add('has-pic');
    });
  }
  function nextStrip() {
    if (stripBusy || !stripQ.length) return;
    const id = stripQ.shift();
    const m = media[id];
    if (!m) { nextStrip(); return; }
    const step = Math.max(1, m.dur / 600);
    const n = Math.max(1, Math.ceil(m.dur / step));
    const cols = Math.min(n, 60), rows = Math.ceil(n / cols);
    const fw = Math.max(16, Math.round(STRIP_FH * ((m.w || 16) / (m.h || 9)) / 2) * 2);
    let st = null;
    try { st = fs.statSync(m.path); } catch (e) {}
    const key = crypto.createHash('sha1').update(m.path + '|' + (st ? st.size + '|' + st.mtimeMs : '') + '|' + step.toFixed(3) + '|' + fw).digest('hex').slice(0, 14);
    const out = path.join(os.tmpdir(), 'amh_strip_' + key + '.jpg');
    const show = () => {
      const img = new Image();
      // the id must still be that file ("m1" is every new project's video; a
      // project without an edit makes its m1 twice) - by path, not by object
      img.onload = () => { if (media[id] && media[id].path === m.path) { STRIPS[id] = { img, step, cols, fw, fh: STRIP_FH, n, path: m.path }; drawSoon(); paintThumb(id); } else if (STRIPS[id] === 'busy') { delete STRIPS[id]; loadStrip(id); } };
      img.onerror = () => { STRIPS[id] = 'none'; };
      try { img.src = APP.call('media', [out]); } catch (e) { STRIPS[id] = 'none'; }
    };
    if (fs.existsSync(out)) { show(); nextStrip(); return; }
    stripBusy = true;
    // key frames only (-skip_frame nokey) + fps: each tile shows the key frame at or before its time
    // 1.95.15: a short clip with few key frames (one every 8+ s - many cameras)
    // gives the tile too few pictures and ffmpeg writes nothing - then every frame
    const run = (keys, done) => execFile(FFMPEG, ['-v', 'error', '-y', '-threads', '1'].concat(keys ? ['-skip_frame', 'nokey'] : [], ['-i', m.path, '-an', '-sn',
      '-vf', 'fps=1/' + step.toFixed(4) + ',scale=' + fw + ':' + STRIP_FH + ':force_original_aspect_ratio=increase,crop=' + fw + ':' + STRIP_FH + ',tile=' + cols + 'x' + rows + ',format=yuvj420p',
      '-frames:v', '1', '-q:v', '6', out]), { timeout: 10 * 60 * 1000 }, (err) => done(!err && fs.existsSync(out)));
    run(true, (ok) => {
      const fin = (ok2) => { stripBusy = false; if (ok2) show(); else STRIPS[id] = 'none'; nextStrip(); };
      if (ok) fin(true); else run(false, fin);
    });
  }
  function loadPeaks(id) {
    loadStrip(id);              // 🎞 (every place that loads a file's wave loads its pictures too)
    const m = media[id];
    if (!m || PEAKS[id] || peaking[id] || !m.audio) return;
    peaking[id] = true;
    const raw = path.join(os.tmpdir(), 'amh_peaks_' + Date.now() + '_' + id + '.raw');
    execFile(FFMPEG, ['-v', 'error', '-y', '-i', m.path, '-vn', '-ac', '1', '-ar', '2000', '-f', 's16le', raw], { timeout: 30 * 60 * 1000 }, (err) => {
      peaking[id] = false;
      // (1.94.6: another project opened meanwhile) - 1.94.60: by path; the same
      // file made again under its id (a project without an edit) keeps its wave
      if (err || !media[id] || media[id].path !== m.path) return;
      try { PEAKS[id] = APP.call('peaks', [raw, 2000, 50]); } catch (e) { PEAKS[id] = null; }
      drawSoon();
    });
  }
  // a file's wave by its path (the export: the project may be another one now)
  const WAVES = {};
  function wavePeaks(p) {
    const id = Object.keys(media).find((k) => media[k].path === p && PEAKS[k]);
    if (id) return Promise.resolve(PEAKS[id]);
    if (WAVES[p]) return WAVES[p];
    return (WAVES[p] = new Promise((resolve) => {
      const raw = path.join(os.tmpdir(), 'amh_peaks_' + Date.now() + '_w' + Object.keys(WAVES).length + '.raw');
      execFile(FFMPEG, ['-v', 'error', '-y', '-i', p, '-vn', '-ac', '1', '-ar', '2000', '-f', 's16le', raw], { timeout: 30 * 60 * 1000 }, (err) => {
        let out = null;
        if (!err) try { out = APP.call('peaks', [raw, 2000, 50]); } catch (e) {}
        if (!out) delete WAVES[p];
        resolve(out);
      });
    }));
  }
  // the loudness of the EDIT (for ✂ Clean up's pauses): the files' waves, clip by clip
  // (kept until the edit changes: an hour of video is 180,000 values)
  let PKC = null, PKK = '';
  function editPeaks() {
    const out = [], k = L().map((c) => [c.m, c.in, c.out, E.speedOf(c), PEAKS[c.m] ? 1 : 0].join()).join(';');
    if (PKC && k === PKK) return PKC;
    for (const c of L()) {
      const m = media[c.m];
      // a photo, or a video with no sound at all: no voice there (1.95.31 -
      // before, one photo on the timeline and no pause was ever found)
      const p = PEAKS[c.m] || (m && (m.image || !m.audio) ? [] : null);
      if (!p) return null;
      const k0 = E.speedOf(c), n = Math.floor(E.clipLen(c) * 50);
      for (let j = 0; j < n; j++) out.push(p[Math.floor(c.in * 50 + j * k0)] || 0);
    }
    PKK = k; PKC = out.length ? out : null;
    return PKC;
  }
  // 1.95.112 ✂ Clean up listens to the files as an editor does (main.js
  // listenPauses), once per file and session. -> { part } for pausesFrom,
  // { busy: true } while it listens, or null when it cannot (loudness then).
  const HEARD = {}, hearKey = (m) => m.path + '|' + fileStamp(m.path);
  function heardEdit(ready, start) {
    if (typeof listenPauses !== 'function') return null;
    const ids = Array.from(new Set(clips.map((c) => c.m))).filter((id) => media[id] && !media[id].image && media[id].audio);
    const need = ids.filter((id) => HEARD[hearKey(media[id])] === undefined);
    if (need.length) {
      if (!start) return null;
      need.forEach((id) => {
        const k = hearKey(media[id]);
        HEARD[k] = 'busy';
        listenPauses([{ path: media[id].path, ss: 0, t: media[id].dur || 0 }]).then((r) => { HEARD[k] = (r && r.parts && r.parts[0]) || null; ready(); });
      });
    }
    const got = {};
    ids.forEach((id) => { got[id] = HEARD[hearKey(media[id])]; });
    if (ids.some((id) => got[id] === 'busy')) return { busy: true };
    if (!ids.length || ids.some((id) => !got[id])) return null;
    return { part: E.heardOnEdit(clips, media, got) };
  }
  // the parts of the edit with no sound of their own (a photo is never a pause)
  const noSound = () => L().filter((c) => { const m = media[c.m]; return m && (m.image || !m.audio); }).map((c) => ({ start: c.s, end: c.e }));
  async function addMedia(p, opts) {
    opts = opts || {};
    const into = media;
    const info = await probe(p);
    // 1.95.40: a project opened while the file was read keeps its own media
    // (the new-edit read wrote over its m1: the faces found were lost)
    if (media !== into) return null;
    if (!info.dur && !(info.image && info.w)) { failNote('ይህ ፋይል ሊከፈት አልቻለም፦ ' + path.basename(p), 'This file could not be opened: ' + path.basename(p)); return null; }
    const id = opts.id || ('m' + (Object.keys(media).length + 1) + '_' + Date.now().toString(36));
    media[id] = Object.assign({ id, path: p, name: path.basename(p) }, info);
    loadPeaks(id);
    previewCopy(id);
    renderMedia();
    return id;
  }

  // ── preview copies (1.70) ──────────────────────────────────────────────
  // A file the window cannot play (iPhone HEVC, ProRes, WMA, AC-3…) gets a
  // small H.264 / AAC copy in the temp folder, made once in the background,
  // for the PREVIEW only: the export always reads the original file. The same
  // name as the review's own copy (app_mode.js), so it is never made twice.
  const PLAYS_V = /^(h264|vp8|vp9|av1)$/;
  const PLAYS_A = /^(aac|mp3|opus|vorbis|flac|alac|pcm_\w+)$/;
  function needsCopy(m) {
    if (!m || m.image) return false;
    if (m.video) return !!m.vc && !PLAYS_V.test(m.vc);
    return !!m.audio && !!m.ac && !PLAYS_A.test(m.ac);
  }
  const copyPath = (m) => path.join(os.tmpdir(), 'amh_preview_' + crypto.createHash('sha1').update(m.path).digest('hex').slice(0, 12) + (m.video ? '.mp4' : '.m4a'));
  const copying = {};
  function previewCopy(id) {
    const m = media[id];
    if (!m || m.image) return;
    // a project from before 1.70 does not know its codecs yet: look once
    if (m.vc === undefined && m.ac === undefined) {
      probe(m.path).then((info) => { if (media[id] === m) { m.vc = info.vc; m.ac = info.ac; previewCopy(id); } });
      return;
    }
    if (!needsCopy(m) || copying[id]) return;
    const out = copyPath(m);
    if (fs.existsSync(out)) { useCopy(id, out); return; }
    copying[id] = true;
    log('⏳ ' + tx('ለቅድመ እይታ የሚጫወት ቅጂ በማዘጋጀት ላይ፦ ', 'Making a copy the preview can play: ') + m.name);
    const args = m.video
      ? ['-v', 'error', '-y', '-i', m.path, '-vf', 'scale=-2:540', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out]
      : ['-v', 'error', '-y', '-i', m.path, '-vn', '-c:a', 'aac', '-b:a', '160k', out];
    execFile(FFMPEG, args, { timeout: 30 * 60 * 1000 }, (err) => {
      copying[id] = false;
      if (!err && fs.existsSync(out)) useCopy(id, out);
      else log(tx('ይህ ፋይል በቅድመ እይታ ላይታይ ይችላል — ኤክስፖርቱ ግን ይሰራል፦ ', 'This file may not show in the preview — the export still works: ') + m.name);
    });
  }
  // ── ⚡ light preview copies (1.95.17) ───────────────────────────────────
  // A slow PC drops frames on 4K / 60 fps / big phone files. While playing,
  // the preview counts the frames it dropped; more than 15 % over 3 s and the
  // project's big videos each get a 540p copy (key frame every half second,
  // so scrubbing is quick too), made one at a time in the background. The
  // preview switches to each copy when it is ready - the export always reads
  // the original files, in full quality. Automatic: nothing to learn.
  let lag = null, lightOn = false;
  const lightQ = [];
  let lightBusy = false;
  const hasPv = (m) => { try { return !!m.pv && fs.existsSync(m.pv); } catch (e) { return false; } };
  const bigVideo = (m) => !!m && m.video && !m.image && !m.made && Math.min(m.w || 0, m.h || 0) > 600;
  const lightPath = (m) => path.join(os.tmpdir(), 'amh_light_' + crypto.createHash('sha1').update(m.path + '|' + (m.dur || 0)).digest('hex').slice(0, 12) + '.mp4');
  function watchLag() {
    const v = V();
    if (lightOn || !playing || !v || !v.getVideoPlaybackQuality || v.paused) { lag = null; return; }
    const id = v.dataset.m, m = media[id];
    // (a light copy on show is small; a remembered one may be gone - temp clean-up)
    if (!bigVideo(m) || (v.videoWidth && Math.min(v.videoWidth, v.videoHeight) <= 600)) { lag = null; return; }
    const q = v.getVideoPlaybackQuality(), now = performance.now();
    if (!lag || lag.id !== id || lag.v !== v || q.totalVideoFrames < lag.n) { lag = { id, v, t: now, d: q.droppedVideoFrames, n: q.totalVideoFrames }; return; }
    if (now - lag.t < 3000) return;
    const d = q.droppedVideoFrames - lag.d, n = q.totalVideoFrames - lag.n;
    lag = null;
    if (n >= 30 && d / n > 0.15) lightPreview();
  }
  function lightPreview() {
    if (lightOn) return;
    lightOn = true;
    const ids = Object.keys(media).filter((id) => bigVideo(media[id]) && !hasPv(media[id]) && !OFFLINE[id]);
    // the clip on show first, then the timeline's order
    const order = L().map((c) => c.m).concat(ovl.map((o) => o.m), ids);
    order.forEach((id) => { if (ids.indexOf(id) >= 0 && lightQ.indexOf(id) < 0) lightQ.push(id); });
    if (!lightQ.length) return;
    hint.textContent = '⚡ ' + tx('ቅድመ እይታው በዚህ ኮምፒውተር ይቆራረጣል — ቀላል የቅድመ እይታ ቅጂዎችን በማዘጋጀት ላይ (ኤክስፖርቱ ሙሉ ጥራት ይቀራል)', 'The preview stutters on this PC — making light preview copies (the export keeps full quality)');
    setTimeout(() => { if (/⚡/.test(hint.textContent)) hint.textContent = ''; }, 9000);
    nextLight();
  }
  function nextLight() {
    if (lightBusy || !lightQ.length) return;
    const id = lightQ.shift(), m = media[id];
    if (!m || hasPv(m)) { nextLight(); return; }
    const out = lightPath(m);
    if (fs.existsSync(out)) { useCopy(id, out); nextLight(); return; }
    lightBusy = true;
    const tmp = out.replace(/\.mp4$/, '.part.mp4');
    execFile(FFMPEG, ['-v', 'error', '-y', '-i', m.path, '-map', '0:v:0', '-map', '0:a:0?', '-vf', (m.w || 16) >= (m.h || 9) ? 'scale=-2:540' : 'scale=540:-2', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-g', '15', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', tmp], { timeout: 60 * 60 * 1000 }, (err) => {
      lightBusy = false;
      try { if (!err && fs.existsSync(tmp)) fs.renameSync(tmp, out); else fs.unlinkSync(tmp); } catch (e) {}
      if (!err && fs.existsSync(out) && media[id] === m) useCopy(id, out);
      nextLight();
    });
  }
  // ── 📂 files that were moved or renamed (1.71) ──────────────────────────
  // Shown red on the timeline and in Media with "📂 Find"; the export names
  // them instead of failing with ffmpeg's English. Finding one also finds
  // the others that are in that same new folder.
  const OFFLINE = {};
  function checkFiles() {
    Object.keys(media).forEach((id) => {
      let ok = true;
      try { ok = fs.existsSync(media[id].path); } catch (e) {}
      if (ok) delete OFFLINE[id]; else OFFLINE[id] = true;
    });
    return Object.keys(OFFLINE).length;
  }
  const usedIn = (st) => {
    const ids = [];
    (st.clips || []).concat(st.ovl || [], st.mus || []).forEach((c) => { if (c.m && ids.indexOf(c.m) < 0) ids.push(c.m); if (c.cam && ids.indexOf(c.cam.m) < 0) ids.push(c.cam.m); });
    return ids;
  };
  // the files this edit uses that are not there
  function missingFiles(st) {
    st = st || { clips, ovl, mus, media };
    return usedIn(st).filter((id) => { const m = st.media[id]; if (!m) return false; try { return !fs.existsSync(m.path); } catch (e) { return true; } }).map((id) => st.media[id]);
  }
  function offMark(x0, x1, top, h, id) {
    if (!OFFLINE[id]) return;
    ctx.fillStyle = 'rgba(200,40,40,.55)';
    ctx.fillRect(x0 + 1, top, Math.max(2, x1 - x0 - 2), h);
    if (x1 - x0 > 40) { ctx.fillStyle = '#fff'; ctx.font = '700 11px ' + UIF; ctx.fillText('⚠ ' + tx('ፋይሉ የለም', 'File missing'), x0 + 6, top + h - 5); }
  }
  async function findFile(id) {
    const m = media[id];
    if (!m) return false;
    let p = null;
    try { p = APP.call('dialog', ['open', tx('ፋይሉን ይፈልጉ፦ ', 'Find the file: ') + m.name]); } catch (e) {}
    if (!p) return false;
    const info = await probe(p);
    if (!info.dur && !(info.image && info.w)) { log(tx('ይህ ፋይል ሊከፈት አልቻለም፦ ', 'This file could not be opened: ') + path.basename(p)); return false; }
    const back = [id];
    media[id] = Object.assign({}, m, info, { path: p, name: path.basename(p), pv: null });
    const dir = path.dirname(p);
    Object.keys(media).forEach((k) => {
      if (k === id || !OFFLINE[k]) return;
      const q = path.join(dir, path.basename(media[k].path));
      try { if (fs.existsSync(q)) { media[k] = Object.assign({}, media[k], { path: q, pv: null }); back.push(k); } } catch (e) {}
    });
    back.forEach((k) => { delete urls[k]; delete OFFLINE[k]; loadPeaks(k); previewCopy(k); });
    if (vT && back.indexOf(vT.dataset.m) >= 0) resetTwin();
    const v = V();
    if (v && back.indexOf(v.dataset.m) >= 0) { v.dataset.m = ''; v.removeAttribute('src'); }
    ovl.forEach((o) => { if (back.indexOf(o.m) >= 0 && OVEL[o.id]) { OVEL[o.id].remove(); delete OVEL[o.id]; } });
    back.forEach((k) => { if (CAMEL[k]) { untwin(CAMEL[k]); CAMEL[k].remove(); delete CAMEL[k]; } });
    checkFiles();
    log('📂 ' + tx('ተገኘ፦ ', 'Found: ') + back.map((k) => media[k].name).join(', '));
    renderMedia(); drawSoon(); ST.saveSoon();
    if (built) seek(time());
    return true;
  }
  // the window got focus again (the editor may have moved a file back)
  window.addEventListener('focus', () => { if (built) { const n = Object.keys(OFFLINE).length; if (checkFiles() !== n) { renderMedia(); drawSoon(); } } });

  // the copy is ready: every player showing that file switches to it
  function useCopy(id, out) {
    const m = media[id];
    if (!m) return;
    // 1.95.17: the time first (before the player loses its file) - it went
    // back to 0:00 and stopped when a copy arrived while playing
    const t0 = built ? time() : 0, was = playing;
    if (was) pause();
    m.pv = out;
    delete urls[id];
    if (vT && vT.dataset.m === id) resetTwin();
    const v = V();
    if (v && v.dataset.m === id) { v.dataset.m = ''; v.removeAttribute('src'); }
    document.querySelectorAll('video, audio').forEach((x) => { if (x !== v && x.dataset && x.dataset.m === id) { x.dataset.m = ''; srcOf(x, id); } });
    ovl.forEach((o) => { if (o.m === id && OVEL[o.id]) { OVEL[o.id].remove(); delete OVEL[o.id]; } });
    if (built) seek(t0).then(() => { if (was && !playing) play(); });
  }

  // ── the edit and the captions ──────────────────────────────────────────
  // reviewCues (what the editor sees and edits) are derived from the files'
  // captions; before the edit changes, what the editor changed goes back.
  function syncSrc() { if (built && typeof reviewCues !== 'undefined') SRC = E.syncBack(clips, SRC, reviewCues); }
  // 1.94.64 (E3): an edit copied the captions back twice (in the undo snapshot,
  // then for the edit) - 11-73 ms each with 1,000 captions; now once, and the
  // snapshot taken right after uses it (only within that same step)
  let srcFresh = false;
  function derive() {
    packAll();
    reviewCues = E.deriveCaptions(clips, SRC);
    if (typeof renderReview === 'function') renderReview();
    if (typeof schedulePreview === 'function') schedulePreview();
  }
  function change(what, fn) {
    syncSrc();
    srcFresh = true;
    try { pushReviewUndo(what); } finally { srcFresh = false; }
    fn();
    derive();
    // keep the selection while it still exists: a text, an overlay or music
    // too (their own settings buttons used to unselect them - 1.29.0)
    if (sel && !findItem(sel)) sel = null;
    picks = picks.filter((id) => id !== sel && findItem(id));
    after();
  }
  // 1.70: the zooms, B-roll, texts and sounds follow their moment of the video
  // when the main track changed from `old` (a cut, a delete, a move, a trim)
  function follow(old, skip) {
    ovl = E.followClips(old, clips, ovl, false, skip);
    txt = E.followClips(old, clips, txt, false, skip);
    zm = E.followClips(old, clips, zm, false, skip);
    mus = E.followClips(old, clips, mus, true, skip);
    mk = E.followClips(old, clips, mk, true, skip);
    if (io) { const r = E.followClips(old, clips, [io], false, skip); io = r.length ? r[0] : null; }
  }
  function after() { tTot.textContent = ' / ' + S.fmtClock(total()); brSoon(); cleanSoon(); speechGone(); frame(); renderInspector(); if (typeof renderSound === 'function') renderSound(); drawSoon(); ST.saveSoon(); mediaSoon(); }
  // 1.95.12: the Media cards say how often each file is used - they stayed
  // «not on the timeline yet» after a B-roll was added (redrawn only on import)
  let mediaT = 0;
  function mediaSoon() {
    clearTimeout(mediaT);
    mediaT = setTimeout(() => {
      if (typeof mediaPane === 'undefined' || !mediaPane.offsetParent) return;
      const top = mediaPane.scrollTop;
      renderMedia();
      mediaPane.scrollTop = top;
    }, 250);
  }

  // ── undo / redo for the edit too ───────────────────────────────────────
  const origPush = window.pushReviewUndo;
  const origUndo = window.undoReview;
  const REDO = [];
  let redoing = false;
  const snap = () => JSON.stringify({ clips, ovl, txt, mus, snd, zm, trk, mk, io, fmt, media, SRC: built && !srcFresh ? E.syncBack(clips, SRC, reviewCues) : SRC });
  // 1.95.117: the captions' look (style, Customize) is undone too. It was in no
  // step: Ctrl+Z after picking a look took back the edit made before it.
  const lookNow = () => (typeof STYLE === 'undefined' || typeof styleOpts !== 'function' ? null
    : { style: STYLE, opts: (loadSettings().styleOpts || {})[STYLE] || null });
  function restoreLook(l) {
    if (!l || JSON.stringify(l) === JSON.stringify(lookNow())) return;
    const all = Object.assign({}, loadSettings().styleOpts);
    if (l.opts) all[l.style] = l.opts; else delete all[l.style];
    STYLE = l.style;
    saveSettings({ style: l.style, styleOpts: all });
    renderStyleStrip();
    if (typeof schedulePreview === 'function') schedulePreview();
  }
  // main.js calls this just before a look changes; a slider or a drag that
  // keeps changing the same thing is one step
  let lookKey = '', lookAt0 = 0;
  window.__amhLookStep = (key) => {
    if (!built) return;
    const now = Date.now(), same = key && key === lookKey && now - lookAt0 < 1000;
    lookKey = key; lookAt0 = now;
    if (!same) { pushReviewUndo('style'); lookKey = key; }
  };
  function restore(json) {
    const o = JSON.parse(json);
    clips = o.clips; ovl = o.ovl || []; txt = o.txt || []; mus = o.mus || []; snd = o.snd || { clean: false, loud: 'off' }; zm = o.zm || []; trk = o.trk || { tx: [], ov: [], au: [] }; fmt = o.fmt; SRC = o.SRC;
    picks = []; mk = o.mk || []; io = o.io || null;
    Object.keys(o.media || {}).forEach((k) => { if (!media[k]) { media[k] = o.media[k]; loadPeaks(k); } });
  }
  window.pushReviewUndo = function (what) {
    origPush(what);
    lookKey = '';
    const top = REVIEW_UNDO[REVIEW_UNDO.length - 1];
    if (top && built) { top.edit = snap(); top.look = lookNow(); }
    if (!redoing) REDO.length = 0;
    syncUndo();
  };
  function entryNow() {
    return { what: 'redo', cues: JSON.stringify(reviewCues), client: JSON.stringify(REVIEW_CLIENT_WORDS), active: ACTIVE_CLIENT,
      fixes: JSON.stringify(REVIEW_AUTOFIX.rules), mem: JSON.stringify(REVIEW_MEM_FIXES), edit: built ? snap() : null, look: built ? lookNow() : null };
  }
  window.undoReview = function () {
    const top = REVIEW_UNDO[REVIEW_UNDO.length - 1];
    if (!top) return;
    REDO.push(entryNow());
    if (top.edit) restore(top.edit);
    origUndo();
    lookKey = ''; restoreLook(top.look);
    after(); renderMedia(); syncUndo();
  };
  function redo() {
    const e = REDO.pop();
    if (!e) return;
    redoing = true;
    const cur = entryNow();
    REVIEW_UNDO.push(e);
    if (e.edit) restore(e.edit);
    origUndo();                       // takes e off and puts its captions back
    lookKey = ''; restoreLook(e.look);
    REVIEW_UNDO.push(cur);            // undo goes back to before the redo
    redoing = false;
    after(); renderMedia(); syncUndo();
  }
  function syncUndo() {
    if (bUndo) bUndo.disabled = !REVIEW_UNDO.length;
    if (bRedo) bRedo.disabled = !REDO.length;
  }

  // ── the player: plays the edit ─────────────────────────────────────────
  const V = () => $('appVideo');
  let cur = 0;                 // index of the clip being shown
  let ET = 0;                  // edit time while not playing
  let playing = false;
  const urls = {};
  function urlOf(id) {
    if (!urls[id]) {
      const m = media[id];
      let pv = null;
      try { pv = m.pv && fs.existsSync(m.pv) ? m.pv : null; } catch (e) {}
      // a moved / deleted file (1.71): nothing to show, the preview goes on
      try { urls[id] = APP.call('media', [pv || m.path]); } catch (e) { OFFLINE[id] = true; return ''; }
    }
    return urls[id];
  }
  // a player gets its file — or nothing at all when the file is missing (an
  // empty address would load the page itself and raise error handlers)
  function srcOf(x, id) {
    const u = urlOf(id);
    if (u) x.src = u; else x.removeAttribute('src');
  }
  function ensureSrc(id) {
    const v = V();
    return new Promise((resolve) => {
      if (!v || !media[id] || !urlOf(id)) { resolve(false); return; }
      if (v.dataset.m === id && v.getAttribute('src')) { resolve(true); return; }
      v.dataset.m = id;
      const done = () => { v.removeEventListener('loadedmetadata', done); resolve(true); };
      v.addEventListener('loadedmetadata', done);
      srcOf(v, id);
      setTimeout(done, 4000);
    });
  }
  function time() {
    const v = V();
    const c = L()[cur];
    const k = c ? E.speedOf(c) : 1;
    if (v && c && v.dataset.m === c.m && (playing || Math.abs(v.currentTime - (c.in + (ET - c.s) * k)) < 0.25)) {
      return Math.max(c.s, Math.min(c.e, c.s + (v.currentTime - c.in) / k));
    }
    return ET;
  }
  async function seek(t) {
    t = Math.max(0, Math.min(total(), Number(t) || 0));
    ET = t;
    const loc = E.locate(clips, t);
    if (!loc) { drawSoon(); return; }
    cur = loc.i;
    await ensureSrc(loc.clip.m);
    try { V().currentTime = loc.src; V().playbackRate = E.speedOf(loc.clip) * SHUTTLE; } catch (e) {}
    frame(); tick(false);
  }
  // ── ▶ smooth cuts (1.71): a twin player ─────────────────────────────────
  // One player has to jump at every cut (~0.2 s frozen). A second player
  // waits behind it, already at the next clip's first frame; at the cut they
  // swap — the ready one takes the name appVideo, so the rest of the Studio
  // (Script, Clean up, captions) follows it. Not ready in time: the old jump.
  let vT = null;
  function twin() {
    if (vT) return vT;
    const v = V();
    if (!v || !v.parentNode) return null;
    vT = document.createElement('video');
    vT.className = v.className;
    vT.playsInline = true; vT.preload = 'auto'; vT.muted = true;
    vT.style.cssText = v.style.cssText;
    vT.style.visibility = 'hidden'; vT.style.pointerEvents = 'none';
    v.parentNode.insertBefore(vT, v);
    meterOn(vT);
    return vT;
  }
  function resetTwin() { if (vT) { vT.pause(); vT.removeAttribute('src'); vT.dataset.m = ''; vT.dataset.prep = ''; vT.dataset.ready = ''; } }
  // the twin, paused and decoded at clip n's first frame
  function prep(n) {
    const t = twin();
    if (!t || !n || t.dataset.prep === n.id) return;
    const u = urlOf(n.m);
    if (!u) return;
    t.dataset.prep = n.id; t.dataset.ready = '';
    if (t.dataset.m !== n.m) { t.dataset.m = n.m; t.src = u; }
    const go = () => {
      if (t.dataset.prep !== n.id) return;
      t.addEventListener('seeked', () => { if (t.dataset.prep === n.id) t.dataset.ready = '1'; }, { once: true });
      try { t.currentTime = n.in; } catch (e) {}
    };
    if (t.readyState >= 1) go(); else t.addEventListener('loadedmetadata', go, { once: true });
  }
  // at the cut: the ready twin plays on, the old player waits behind
  function handover(n) {
    const t = vT, v = V();
    if (!t || !v || t.dataset.prep !== n.id || t.dataset.ready !== '1' || Math.abs(t.currentTime - n.in) > 0.1) return false;
    t.playbackRate = E.speedOf(n) * SHUTTLE;
    t.volume = v.volume; t.muted = v.muted;
    t.style.cssText = v.style.cssText;
    const p = t.play();
    if (p && p.catch) p.catch(() => {});
    v.pause(); v.muted = true;
    const name = v.id;
    v.removeAttribute('id'); t.id = name;
    v.style.visibility = 'hidden'; v.style.pointerEvents = 'none'; t.style.pointerEvents = '';
    v.parentNode.insertBefore(t, v.nextSibling);                 // the playing one in front (vB stays on top)
    v.dataset.prep = ''; v.dataset.ready = '';
    vT = v;
    return true;
  }
  window.__amhEditPlaying = () => playing;
  // ── 🔊 level meter (1.71) ───────────────────────────────────────────────
  // The preview's sound (the main video and the music) through an analyser:
  // green, yellow near the top, red = too loud (it would crackle). Switched on
  // by ▶ (a click), never before; if the browser refuses, sound plays as before.
  let AC = null, AN = null;
  let meterEl = null, meterBar = null, meterHold = null;     // made with the transport bar
  const ABUF = new Float32Array(2048);
  // 🎚 1.87: every sound goes to its strip (voice, video, music, effects),
  // each strip through the export's own EQ / compressor / pan / fader, then
  // the master (fader, safety limiter) and the meter
  function meterOn(x, bus) {
    if (!AC || !x || !BUS) return;
    bus = bus || 'voice';
    if (x._amhBus === bus) return;
    try {
      // 1.95.14: a gain of its own - the clip's Volume (0-200 %) is heard in
      // the preview too (it only reached the export)
      if (!x._amhSrc) { x._amhSrc = AC.createMediaElementSource(x); x._amhGain = AC.createGain(); x._amhDry = AC.createGain(); x._amhSrc.connect(x._amhDry); x._amhDry.connect(x._amhGain); }
      else x._amhGain.disconnect();
      x._amhGain.connect(BUS[bus].in);
      x._amhBus = bus;
    } catch (e) {}
  }
  // ── 🎙 clean voice (1.95.30) ────────────────────────────────────────────
  // app/amh_clean.py writes each file's cleaned voice into a .wav in the temp
  // folder (only the parts the edit uses); the preview plays it beside the
  // silenced video, the export reads it instead of the file's own sound.
  const CLEAN = {};            // path -> { file, done: {block: 1}, share, busy, v }
  let cleanHear = true, cleanT = 0, cleanPct = null, cleanErr = '', cleanRun = null;
  const cleanFile = (m) => path.join(os.tmpdir(), 'amh_clean_' + crypto.createHash('sha1').update(m.path + '|' + (m.dur || 0) + '|' + fileStamp(m.path)).digest('hex').slice(0, 14) + '.wav');
  function fileStamp(p) { try { const st = fs.statSync(p); return (st.size || 0) + '|' + (st.mtimeMs || 0); } catch (e) { return ''; } }
  // a file whose loud sound is nearly all taken out has no voice: music - left alone
  const cleanMusic = (z) => !!z && z.share != null && z.share < 0.08;
  const cleanState = (m) => { const f2 = cleanFile(m); let z = CLEAN[m.path]; if (!z || z.file !== f2 || !fs.existsSync(f2)) z = CLEAN[m.path] = { file: f2, done: {}, share: null, v: 0 }; return z; };
  // the blocks `want` of media m made ready -> its state (or an error)
  function cleanVoice(m, want, onProgress, ctl) {
    const z = cleanState(m), need = want.filter((b) => !z.done[b]);
    if (!need.length) return Promise.resolve(z);
    const script = appDir() ? path.join(appDir(), 'amh_clean.py') : '';
    if (!script || typeof PYTHON === 'undefined' || !PYTHON || !FFMPEG) return Promise.reject(new Error('no engine'));
    return new Promise((resolve, reject) => {
      let buf = '', p;
      try { p = spawn(PYTHON, ['-E', '-s', script, FFMPEG, m.path, z.file, String(m.dur), want.join(',')], { windowsHide: true }); } catch (e) { reject(e); return; }
      if (ctl) ctl.kill = () => { ctl.stopped = true; try { p.kill(); } catch (e) {} };
      p.stdout.on('data', (d) => {
        buf += String(d);
        const q = buf.match(/\[clean\] [\d.]+/g);
        if (q && onProgress) onProgress(Number(q[q.length - 1].slice(8)));
      });
      p.on('error', reject);
      p.on('close', () => {
        if (ctl) ctl.kill = null;
        if (ctl && ctl.stopped) { reject(new Error('stopped')); return; }
        let j = null;
        try { j = JSON.parse(buf.trim().split('\n').pop()); } catch (e) {}
        if (!j || !j.ok) { reject(new Error((j && j.error) || 'clean')); return; }
        want.forEach((b) => { z.done[b] = 1; });
        z.share = j.share; z.v += 1; z.url = '';
        resolve(z);
      });
    });
  }
  // the edit's main clips, cleaned in the background whenever Clean is on
  function cleanSoon() { if (!snd.clean) return; clearTimeout(cleanT); cleanT = setTimeout(cleanNow, 250); }
  function cleanNow() {
    if (cleanRun || !snd.clean) return;
    const want = E.cleanBlocks(clips, media), ids = Object.keys(want).filter((id) => !OFFLINE[id] && media[id].dur > 0);
    if (!ids.some((id) => want[id].some((b) => !cleanState(media[id]).done[b]))) return;
    cleanErr = '';
    cleanRun = (async () => {
      let failed = false;
      for (let i = 0; i < ids.length; i++) {
        const m = media[ids[i]];
        if (!m) continue;
        try { await cleanVoice(m, want[ids[i]], (f) => { cleanPct = (i + f) / ids.length; cleanPaint(); }); } catch (e) { failed = true; cleanErr = String(e.message || e); }
      }
      cleanPct = null; cleanRun = null;
      cleanPaint();
      if (!failed) cleanSoon();          // the edit may have grown meanwhile
    })();
  }
  // copies not used for two weeks go (an hour of voice is 350 MB)
  try {
    fs.readdirSync(os.tmpdir()).filter((x) => /^amh_clean_[0-9a-f]+\.wav$/.test(x)).forEach((x) => {
      const p = path.join(os.tmpdir(), x);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 14 * 86400000) { fs.unlinkSync(p); try { fs.unlinkSync(p + '.json'); } catch (e) {} } } catch (e) {}
    });
  } catch (e) {}
  let cleanNote = null;
  function cleanPaint() {
    if (!cleanNote || !cleanNote.isConnected) return;
    const st = Array.from(new Set(clips.map((c) => c.m))).map((id) => media[id]).filter((m) => m && CLEAN[m.path]).map((m) => CLEAN[m.path]);
    const ready = st.length && st.every((z) => z.share != null);
    cleanNote.textContent = cleanPct != null ? '⏳ ' + tx('ድምፁን እያጸዳሁ ነው… ', 'Cleaning the voice… ') + Math.round(cleanPct * 100) + '%'
      : cleanErr ? tx('ድምፁ አሁን ሊጸዳ አልቻለም፤ ሲላክ ቀላሉ ማጽጃ ይሠራል።', 'The voice could not be cleaned now; the simple cleaning is used in the export.')
        : ready && st.every(cleanMusic) ? tx('♪ ይህ ንግግር ሳይሆን ሙዚቃ ይመስላል — ድምፁ እንዳለ ቀርቷል።', '♪ This sounds like music, not a voice — it was left as it is.')
          : ready ? tx('✓ ጸድቷል — ▶ ተጫኑና ይስሙ።', '✓ Cleaned — press ▶ and listen.') : '';
    cleanNote.style.display = cleanNote.textContent ? '' : 'none';
  }
  // the cleaned voice, kept in step with one player
  function syncClean1(x) {
    if (!x || !x._amhGain || !x._amhDry) return;
    const m = media[x.dataset.m], z = snd.clean && cleanHear && m && CLEAN[m.path];
    // (a part not cleaned yet plays as it is)
    const on = !!(z && z.share != null && !cleanMusic(z) && z.done[Math.floor(x.currentTime / E.CLEAN_BLOCK)]);
    let a = x._cl;
    if (!on) { if (a && !a.paused) a.pause(); if (x._wet) { x._wet = false; x._amhDry.gain.value = 1; if (x._amhWet) x._amhWet.gain.value = 0; } return; }
    if (!a) {
      a = x._cl = document.createElement('audio'); a.preload = 'auto';
      try { const s2 = AC.createMediaElementSource(a); x._amhWet = AC.createGain(); x._amhWet.gain.value = 0; s2.connect(x._amhWet); x._amhWet.connect(x._amhGain); } catch (e) { x._cl = null; return; }
    }
    if (!z.url) { try { z.url = APP.call('media', [z.file]) + '?v=' + z.v; } catch (e) { return; } }
    if (a.getAttribute('src') !== z.url) { a.src = z.url; a._at = 0; }
    const run = playing && !x.paused && !x.muted && x.playbackRate > 0;
    const d = a.currentTime - x.currentTime, now = performance.now();
    if (Math.abs(d) > (run ? 0.12 : 0.02) && !a.seeking && a.readyState >= 1 && now - (a._at || 0) > 250) { a._at = now; try { a.currentTime = x.currentTime; } catch (e) {} }
    if (run) {
      if (a.paused) a.play().catch(() => {});
      const r = x.playbackRate * (Math.abs(d) > 0.015 && Math.abs(d) < 0.12 ? 1 - Math.max(-0.06, Math.min(0.06, d)) : 1);
      if (Math.abs(a.playbackRate - r) > 0.002) a.playbackRate = r;
    } else if (!a.paused) a.pause();
    const good = a.readyState >= 3 && !a.seeking && Math.abs(d) < 0.12;
    if (good) a._ok = now;
    // a seek at a cut is silent for a moment; only a real failure brings the file's own sound back
    const dry = now - (a._ok || (a._born = a._born || now)) > 600 ? 1 : 0;
    x._wet = true;
    if (x._amhDry.gain.value !== dry) x._amhDry.gain.value = dry;
    if (x._amhWet.gain.value !== (good ? 1 : 0)) x._amhWet.gain.value = good ? 1 : 0;
  }
  function syncClean() { if (!AC) return; syncClean1(V()); syncClean1(vT); syncClean1(vB); }
  // each main player at its clip's volume (the twin at the clip it waits for)
  // 1.95.18: at a transition both clips are heard, one fading out as the
  // other fades in - as the export's acrossfade (it was a hard cut halfway)
  let TRX = null;           // { mv: V()'s share, cb: vB's clip, mb: vB's share }
  function syncClipVol() {
    const setG = (x, c, k) => {
      if (!x || !x._amhGain || !c) return;
      const g = (c.volume == null ? 1 : Math.max(0, Math.min(4, Number(c.volume) || 0))) * (k == null ? 1 : k);
      if (Math.abs(x._amhGain.gain.value - g) > 0.001) { try { x._amhGain.gain.setTargetAtTime(g, AC.currentTime, 0.01); } catch (e) { x._amhGain.gain.value = g; } }
    };
    setG(V(), L()[cur], TRX ? TRX.mv : 1);
    if (vT && vT.dataset.prep) setG(vT, clips.find((c) => c.id === vT.dataset.prep));
    // vB is heard only through its own gain (never at full, never twice)
    const hear = !!(TRX && vB._amhGain && playing);
    if (vB.muted === hear) vB.muted = !hear;
    if (hear) setG(vB, TRX.cb, TRX.mb);
  }
  let BUS = null, KAN = null;
  function busBuild() {
    const master = { in: AC.createGain(), lim: AC.createDynamicsCompressor(), dry: AC.createGain(), wet: AC.createGain(), out: AC.createGain() };
    master.lim.threshold.value = -1; master.lim.knee.value = 0; master.lim.ratio.value = 20; master.lim.attack.value = 0.001; master.lim.release.value = 0.1;
    master.in.connect(master.dry); master.in.connect(master.lim); master.lim.connect(master.wet);
    master.dry.connect(master.out); master.wet.connect(master.out);
    master.out.connect(AN);
    // the loudness reading (K-weighted, both channels)
    const ks = AC.createBiquadFilter(); ks.type = 'highshelf'; ks.frequency.value = 1681.97; ks.gain.value = 4;
    const kh = AC.createBiquadFilter(); kh.type = 'highpass'; kh.frequency.value = 38.13; kh.Q.value = 0.5;
    const sp = AC.createChannelSplitter(2);
    master.out.connect(ks); ks.connect(kh); kh.connect(sp);
    KAN = [0, 1].map((ch) => { const a = AC.createAnalyser(); a.fftSize = 32768; sp.connect(a, ch); return a; });
    BUS = { master };
    E.MIX_BUSES.forEach((b) => {
      const n = { in: AC.createGain(), lo: AC.createBiquadFilter(), mid: AC.createBiquadFilter(), hi: AC.createBiquadFilter(), comp: AC.createDynamicsCompressor(),
        dry: AC.createGain(), wet: AC.createGain(), pan: AC.createStereoPanner(), fader: AC.createGain(), an: AC.createAnalyser() };
      n.lo.type = 'lowshelf'; n.lo.frequency.value = E.MIX_EQ.lo;
      n.mid.type = 'peaking'; n.mid.frequency.value = E.MIX_EQ.mid; n.mid.Q.value = E.MIX_EQ.q;
      n.hi.type = 'highshelf'; n.hi.frequency.value = E.MIX_EQ.hi;
      n.an.fftSize = 1024;
      n.in.connect(n.lo); n.lo.connect(n.mid); n.mid.connect(n.hi);
      n.hi.connect(n.dry); n.hi.connect(n.comp); n.comp.connect(n.wet);
      n.dry.connect(n.pan); n.wet.connect(n.pan);
      n.pan.connect(n.fader); n.fader.connect(n.an); n.fader.connect(master.in);
      BUS[b] = n;
    });
    busApply();
  }
  // the mixer's settings onto the preview's chain (solo = listen to it alone)
  function busApply() {
    if (!BUS) return;
    const M = E.mixOf(snd);
    const solo = E.MIX_BUSES.some((b) => M[b].solo);
    const T = AC.currentTime;
    const set = (p, v) => { try { p.setTargetAtTime(v, T, 0.015); } catch (e) { p.value = v; } };
    E.MIX_BUSES.forEach((b) => {
      const n = BUS[b], S2 = M[b];
      set(n.lo.gain, S2.lo); set(n.mid.gain, S2.mid); set(n.hi.gain, S2.hi);
      const c = E.compParams(S2.comp);
      n.comp.threshold.value = c.thr; n.comp.ratio.value = c.ratio; n.comp.knee.value = c.knee; n.comp.attack.value = c.attack; n.comp.release.value = c.release;
      set(n.dry.gain, S2.comp > 0.001 ? 0 : 1); set(n.wet.gain, S2.comp > 0.001 ? 1 : 0);
      set(n.pan.pan, S2.pan);
      set(n.fader.gain, S2.mute || (solo && !S2.solo) ? 0 : Math.pow(10, S2.g / 20));
    });
    set(BUS.master.in.gain, Math.pow(10, M.master.g / 20));
    set(BUS.master.dry.gain, M.master.limit ? 0 : 1); set(BUS.master.wet.gain, M.master.limit ? 1 : 0);
  }
  function meterStart() {
    if (!AC) {
      try {
        AC = new (window.AudioContext || window.webkitAudioContext)();
        AN = AC.createAnalyser(); AN.fftSize = 2048; AN.connect(AC.destination);
        busBuild();
      } catch (e) { AC = null; BUS = null; return; }
    }
    if (AC.state === 'suspended') AC.resume().catch(() => {});
    meterOn(V(), 'voice'); meterOn(vT, 'voice'); meterOn(vB, 'voice');     // vB: 1.95.18 the sound cross-fades at a transition
    Object.keys(MUEL).forEach((k) => meterOn(MUEL[k], 'music'));
  }
  let peakHold = -60, peakAt = 0;
  function meterTick() {
    if (!AN || !meterBar) return;
    AN.getFloatTimeDomainData(ABUF);
    let pk = 0;
    for (let i = 0; i < ABUF.length; i++) { const a = Math.abs(ABUF[i]); if (a > pk) pk = a; }
    const db = pk > 0 ? Math.max(-60, 20 * Math.log10(pk)) : -60;
    const now = performance.now();
    if (db >= peakHold || now - peakAt > 1200) { peakHold = db; peakAt = now; }
    meterBar.style.width = Math.round((db + 60) / 60 * 100) + '%';
    meterBar.className = 'ed-meter-bar' + (db > -1 ? ' red' : db > -9 ? ' yel' : '');
    meterHold.style.left = Math.round((peakHold + 60) / 60 * 100) + '%';
    meterEl.title = tx('የድምፅ መጠን (ቅድመ እይታ)፦ ', 'Sound level (preview): ') + Math.round(db) + ' dB · ' +
      tx('ቀይ = በጣም ይጮሃል። ኤክስፖርቱ ወደ −14 LUFS ይስተካከላል።', 'red = too loud. The export is set to −14 LUFS.');
  }
  function meterIdle() { if (meterBar) { meterBar.style.width = '0%'; meterHold.style.left = '0%'; peakHold = -60; } }
  async function play() {
    if (!clips.length) return;
    let t = time();
    if (t >= total() - 0.05) t = 0;
    await seek(t);
    playing = true;
    meterStart();
    try { await V().play(); } catch (e) {}
    syncPlay();
    if (window.__amhPreviewTick) window.__amhPreviewTick();
    requestAnimationFrame(loop);
  }
  function setShuttle(k) {
    SHUTTLE = k;
    const c = L()[cur];
    try { V().playbackRate = (c ? E.speedOf(c) : 1) * k; } catch (e) {}
    hint.textContent = k > 1 ? '⏩ ' + k + '×' : '';
  }
  function pause() { if (SHUTTLE !== 1) setShuttle(1); if (playing) ET = time(); playing = false; const v = V(); if (v) v.pause(); syncClean(); syncPlay(); tick(false); syncMusic(time()); meterIdle(); }
  function toggle() { if (playing) pause(); else play(); }
  function loop() {
    if (!playing) return;
    const v = V();
    const LL = L();
    const c = LL[cur];
    if (!c || !v) { pause(); return; }
    const n0 = LL[cur + 1];
    // the next clip needs a jump: get the twin ready a second before the cut
    if (n0 && (n0.m !== c.m || Math.abs(n0.in - c.out) > 0.06) && (c.out - v.currentTime) / E.speedOf(c) < 1.2) prep(n0);
    if (v.currentTime >= c.out - 0.03 || v.ended) {
      const n = LL[cur + 1];
      if (!n) { pause(); ET = total(); tick(false); return; }
      cur += 1;
      if (handover(n)) { frame(); tick(true); requestAnimationFrame(loop); return; }
      if (v.dataset.m !== n.m) { ensureSrc(n.m).then(() => { try { v.currentTime = n.in; v.playbackRate = E.speedOf(n) * SHUTTLE; } catch (e) {} if (playing) v.play().catch(() => {}); }); }
      // (1.95.24: the same shot going on - a camera change, a plain split - just plays on, also on a slow PC)
      else if (Math.abs(n.in - c.out) < 0.06 && v.currentTime >= n.in - 0.06 && v.currentTime < n.out) { /* plays on */ }
      else if (Math.abs(v.currentTime - n.in) > 0.06) { try { v.currentTime = n.in; } catch (e) {} }
      try { v.playbackRate = E.speedOf(n) * SHUTTLE; } catch (e) {}
      frame();
    }
    tick(true);
    meterTick();
    requestAnimationFrame(loop);
  }
  // the rest of the Studio reads and moves the edit's time through these
  window.__amhEditTime = () => time();
  window.__amhSeek = (t) => seek(t);

  // ── the canvas (format) ────────────────────────────────────────────────
  const pv = $('appPreview');
  const wrapEl = pv ? pv.querySelector('.app-video-wrap') : null;
  const stage = el('div', 'ed-canvas');
  // 1.94.64 (E3): the picture's size, kept - reading stage.clientWidth in every
  // frame made the browser lay out the whole page again (4.5 ms a frame with a
  // 1,000-caption project, ~45 ms on a slow PC). Set where the stage is sized
  // (frame) and by a ResizeObserver.
  let STW = 0, STH = 0;
  const stageW = () => STW || (STW = stage.clientWidth);
  const stageH = () => STH || (STH = stage.clientHeight);
  try { new ResizeObserver(() => { STW = stage.clientWidth; STH = stage.clientHeight; }).observe(stage); } catch (e) {}
  const mainLayer = el('div', 'ed-mainlayer');
  stage.appendChild(mainLayer);
  // 1.95.12 Blurred back: the main clip's own frame, drawn small and blurred
  // behind it (no second video to keep in step - the export does the same)
  // (one for each player: during a transition the other clip has its own,
  // moving and fading with it - as the export mixes the whole frames)
  const mkBg = () => {
    const c = document.createElement('canvas');
    c.className = 'ed-mainbg'; c.width = 64; c.height = 36; c.style.display = 'none';
    mainLayer.appendChild(c);
    return c;
  };
  const mainBg = mkBg(), mainBgB = mkBg();
  function drawBg(cv, v, c) {
    const on = !!(c && c.fit === 'blur' && v && media[c.m] && media[c.m].video);
    if (!on) { if (cv.style.display !== 'none') cv.style.display = 'none'; return; }
    const { w: W, h: H } = E.canvasSize(fmt);
    const bw = 64, bh = Math.max(2, Math.round(64 * H / W));
    if (cv.height !== bh) cv.height = bh;
    if (v.readyState >= 2 && v.videoWidth) {
      const k = Math.max(bw / v.videoWidth, bh / v.videoHeight);
      const sw = bw / k, sh = bh / k;
      try { cv.getContext('2d').drawImage(v, (v.videoWidth - sw) / 2, (v.videoHeight - sh) / 2, sw, sh, 0, 0, bw, bh); } catch (e) {}
    }
    cv.style.filter = (v.style.filter ? v.style.filter + ' ' : '') + 'blur(' + Math.round(Math.max(6, (stageW() || 400) / 40)) + 'px) brightness(0.88)';
    if (cv.style.display) cv.style.display = '';
  }
  function syncBg() {
    drawBg(mainBg, mainEl(), pic(L()[cur] || L()[0]));
    drawBg(mainBgB, vB, vB.style.display !== 'none' ? vB._clip : null);
  }
  // the blurred backs follow their clip's part of a transition
  function bgFx(eA, eB, type, prog, W, way) {
    const v = mainEl();
    const bA = eA === v ? mainBg : mainBgB, bB = eB === v ? mainBg : mainBgB;
    const SC = ' scale(1.08)';
    [bA, bB].forEach((b) => { b.style.opacity = ''; b.style.transform = ''; b.style.clipPath = ''; });
    bB.style.zIndex = 2; bA.style.zIndex = 1;
    if (type === 'fade') bB.style.opacity = prog;
    else if (type === 'fadeblack' || type === 'fadewhite') { bA.style.opacity = prog < 0.5 ? 1 - 2 * prog : 0; bB.style.opacity = prog < 0.5 ? 0 : 2 * prog - 1; }
    else if (type === 'slideleft' || type === 'whip') { const q = pushAt(type, prog, way); bA.style.transform = q.a + SC; bB.style.transform = q.b + SC; }
    else if (type === 'wipeleft') bB.style.clipPath = wipeAt(prog, way);
    else if (type === 'circleopen') bB.style.clipPath = 'circle(' + (prog * 75) + '% at 50% 50%)';
    else if (type === 'leak') bB.style.opacity = prog;
    else { bA.style.opacity = prog < 0.5 ? 1 : 0; bB.style.opacity = prog < 0.5 ? 0 : 1; }
  }
  // 1.95.28 the transitions that move (E.trMove / E.trCam: the export's numbers)
  function pushAt(type, p, way) {
    const { w, h } = E.canvasSize(fmt), k = (stageW() || w) / w;
    const v = way === 'u' || way === 'd', sg = way === 'r' || way === 'd' ? 1 : -1, n = (v ? h : w) * k, e = E.trMove(type, p);
    const at = (x) => 'translate' + (v ? 'Y' : 'X') + '(' + (x * sg * n).toFixed(1) + 'px)';
    return { a: at(e), b: at(e - 1) };
  }
  const wipeAt = (p, way) => { const x = ((1 - p) * 100) + '%'; return 'inset(' + (way === 'l' ? '0 0 0 ' + x : way === 'r' ? '0 ' + x + ' 0 0' : way === 'u' ? x + ' 0 0 0' : '0 0 ' + x + ' 0') + ')'; };
  let TRM = null;                          // the whole picture's move during a transition (syncZoom adds it)
  const trGlow = el('div', 'ed-trglow');
  trGlow.style.display = 'none';
  mainLayer.appendChild(trGlow);
  // motion blur and the colour split, as SVG filters
  const trSvg = document.createElement('div');
  trSvg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  trSvg.innerHTML = '<svg width="0" height="0"><filter id="trblur" x="-5%" y="-5%" width="110%" height="110%" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="0" edgeMode="duplicate"/></filter>' +
    '<filter id="trsplit" color-interpolation-filters="sRGB"><feColorMatrix in="SourceGraphic" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="r"/><feOffset in="r" dx="3" result="r2"/>' +
    '<feColorMatrix in="SourceGraphic" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="g"/><feColorMatrix in="SourceGraphic" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="b"/><feOffset in="b" dx="-3" result="b2"/>' +
    '<feBlend in="r2" in2="g" mode="screen" result="rg"/><feBlend in="rg" in2="b2" mode="screen"/></filter></svg>';
  document.body.appendChild(trSvg);
  function trFx(type, p, d, way) {
    const { w, h } = E.canvasSize(fmt), k = (stageW() || w) / w;
    const c = E.trCam(type, p), step = 1 / Math.max(2, d * 30);
    TRM = c.z !== 1 || c.r || c.x || c.y ? c : null;
    let f = '';
    if (type === 'slideleft' || type === 'whip') {
      const v = way === 'u' || way === 'd';
      const b = Math.abs(E.trMove(type, Math.min(1, p + step / 2)) - E.trMove(type, Math.max(0, p - step / 2))) * (v ? h : w) * k * 0.29;
      if (b > 0.6) { trSvg.querySelector('feGaussianBlur').setAttribute('stdDeviation', v ? '0 ' + b.toFixed(1) : b.toFixed(1) + ' 0'); f = 'url(#trblur)'; }
    } else if (type === 'zoomin' || type === 'spin') {
      const q = E.trCam(type, Math.max(0, p - step / 2)), r = E.trCam(type, Math.min(1, p + step / 2));
      const b = (p - step / 2 < 0.5) === (p + step / 2 < 0.5) ? (Math.abs(r.z - q.z) / c.z + Math.abs(r.r - q.r) * Math.PI / 180) * Math.min(w, h) * k * 0.05 : 0;
      if (b > 0.4) f = 'blur(' + b.toFixed(1) + 'px)';
    } else if (type === 'glitch' && c.x) {
      const dx = Math.max(1, w * k * 0.007);
      const o = trSvg.querySelectorAll('feOffset'); o[0].setAttribute('dx', dx); o[1].setAttribute('dx', -dx);
      f = 'url(#trsplit)';
    }
    if (mainLayer.style.filter !== f) mainLayer.style.filter = f;
    if (c.g) {
      const a = (s) => 'rgba(255,130,40,' + (c.g * s).toFixed(3) + ')';
      trGlow.style.background = 'radial-gradient(ellipse ' + (28.3 * 2) + '% ' + (70.7 * 2) + '% at ' + (c.gx * 100).toFixed(1) + '% 40%,' + a(1) + ' 0%,' + a(0.78) + ' 25%,' + a(0.37) + ' 50%,' + a(0.1) + ' 75%,' + a(0) + ' 100%)';
      trGlow.style.display = '';
    } else if (trGlow.style.display !== 'none') trGlow.style.display = 'none';
  }
  function trFxOff() {
    TRM = null;
    if (mainLayer.style.filter) mainLayer.style.filter = '';
    if (trGlow.style.display !== 'none') trGlow.style.display = 'none';
  }
  function bgFxOff() { [mainBg, mainBgB].forEach((b) => { b.style.opacity = ''; b.style.transform = ''; b.style.clipPath = ''; b.style.zIndex = ''; }); }
  const vB = document.createElement('video');           // the other clip, during a transition
  vB.className = 'ed-vb'; vB.muted = true; vB.playsInline = true; vB.preload = 'auto'; vB.style.display = 'none';
  mainLayer.appendChild(vB);
  // 🎥 1.95.24 several cameras: the picture of another camera over the main
  // player (which keeps playing: it is the sound and the clock). One muted
  // player for each camera, kept in step with the sound's player.
  const CAMEL = {};
  const pic = (c) => (c && c.cam ? E.picClip(c, media) : c);
  function camEl(id) {
    let e = CAMEL[id];
    if (e) return e;
    e = document.createElement('video');
    e.className = 'ed-vb ed-cam'; e.muted = true; e.playsInline = true; e.preload = 'auto';
    e.style.visibility = 'hidden';
    e.dataset.m = id;
    srcOf(e, id);
    ['seeked', 'loadeddata'].forEach((ev) => e.addEventListener(ev, () => syncBg()));
    mainLayer.insertBefore(e, vB);
    CAMEL[id] = e;
    return e;
  }
  // the player whose picture is on show now
  function mainEl() {
    const c = L()[cur] || L()[0], p = pic(c);
    return p && p !== c ? camEl(p.m) : V();
  }
  // a camera's player to second `want`: playing with it, or waiting there
  function camTo(e, want, rate, run) {
    if (e.seeking) { if (run && e.paused) e.play().catch(() => {}); return; }
    const d = e.currentTime - want;
    if (!run) {
      if (!e.paused) e.pause();
      if (Math.abs(d) > 0.02) { try { e.currentTime = want; } catch (x) {} }
      return;
    }
    let k = rate;
    if (Math.abs(d) > 0.3) { try { e.currentTime = want + (e.paused ? 0 : 0.05); } catch (x) {} }
    // a touch faster or slower until it is in step: never a jump, and few changes
    else if (Math.abs(d) > 0.03 || (e._fix && d * e._fix > 0.008)) { e._fix = Math.sign(d); k = rate * (1 - e._fix * (Math.abs(d) > 0.12 ? 0.2 : 0.06)); }
    else e._fix = 0;
    try { if (Math.abs(e.playbackRate - k) > 0.004) e.playbackRate = k; } catch (x) {}
    if (e.paused) e.play().catch(() => {});
  }
  let camShown = null;
  function syncCam(t) {
    const v = V(), LL = L(), c = LL[cur] || LL[0];
    if (!v || !c) return;
    const p = pic(c), id = p !== c ? p.m : null;
    if (!id && !camShown && !Object.keys(CAMEL).length) return;
    const k = E.speedOf(c), used = {};
    const clock = playing && v.dataset.m === c.m && !v.seeking ? v.currentTime : c.in + Math.max(0, t - c.s) * k;
    if (id) { used[id] = 1; camTo(camEl(id), clock + (p.in - c.in), k * SHUTTLE, playing); }
    // the next shot's camera is already running (or waiting) a moment before
    const n = playing ? LL[cur + 1] : null;
    const pn = n ? pic(n) : null;
    if (pn && pn !== n && !used[pn.m] && (c.out - clock) / k < 2) {
      used[pn.m] = 1;
      if (n.m === c.m && Math.abs(n.in - c.out) < 0.05) camTo(camEl(pn.m), Math.max(0, clock + (pn.in - n.in)), k * SHUTTLE, true);
      else camTo(camEl(pn.m), pn.in, k, false);
    }
    const vis = id || !(media[c.m] && media[c.m].video) ? 'hidden' : '';
    if (v.style.visibility !== vis) v.style.visibility = vis;
    Object.keys(CAMEL).forEach((x) => {
      const e = CAMEL[x];
      if (!media[x]) { untwin(e); e.remove(); delete CAMEL[x]; return; }
      const show = x === id ? '' : 'hidden';
      if (e.style.visibility !== show) e.style.visibility = show;
      if (!used[x] && !e.paused) e.pause();
    });
    camShown = id;
  }
  // colour: the same matrix as the export, as an SVG filter (sRGB, like ffmpeg)
  const SVGNS = 'http://www.w3.org/2000/svg';
  const fsvg = document.createElementNS(SVGNS, 'svg');
  fsvg.setAttribute('width', '0'); fsvg.setAttribute('height', '0'); fsvg.style.position = 'absolute';
  const CFM = {};
  ['A', 'B', 'C'].forEach((n) => {
    const f = document.createElementNS(SVGNS, 'filter');
    f.setAttribute('id', 'edcol' + n); f.setAttribute('color-interpolation-filters', 'sRGB');
    const m = document.createElementNS(SVGNS, 'feColorMatrix');
    m.setAttribute('type', 'matrix');
    f.appendChild(m); fsvg.appendChild(f); CFM[n] = m;
  });
  document.body.appendChild(fsvg);
  // 🎨 1.86: a pro grade in the picture — the export's own 33³ table on the
  // graphics card (WebGL 2, trilinear like ffmpeg lut3d). A canvas twin sits
  // on the video element, takes its place, size, turn and transition styles,
  // and draws each video frame through the table.
  const TWINS = new Map();
  let BEFORE = false;                        // ◐ before / after
  let glBroken = false;
  const GVS = '#version 300 es\nin vec2 p;out vec2 uv;void main(){uv=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=vec4(p,0.,1.);}';
  const GFS = '#version 300 es\nprecision highp float;precision highp sampler3D;uniform sampler2D v;uniform sampler3D l;uniform float n;uniform float by;in vec2 uv;out vec4 o;' +
    'void main(){vec3 c=texture(v,uv).rgb;vec3 g=texture(l,(c*(n-1.)+.5)/n).rgb;o=vec4(mix(g,c,by),1.);}';
  function twinOf(e) {
    let T = TWINS.get(e);
    if (T || glBroken || !e.parentNode) return T || null;
    const cv = document.createElement('canvas');
    cv.className = 'ed-twin';
    const gl = cv.getContext('webgl2', { alpha: false, premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
    if (!gl) { glBroken = true; return null; }
    const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, GVS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, GFS)); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { glBroken = true; return null; }
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const tex = (unit, target) => {
      const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(target, t);
      [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER].forEach((p) => gl.texParameteri(target, p, gl.LINEAR));
      [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].concat(target === gl.TEXTURE_3D ? [gl.TEXTURE_WRAP_R] : []).forEach((p) => gl.texParameteri(target, p, gl.CLAMP_TO_EDGE));
      return t;
    };
    const tv = tex(0, gl.TEXTURE_2D), tl = tex(1, gl.TEXTURE_3D);
    gl.uniform1i(gl.getUniformLocation(prog, 'v'), 0); gl.uniform1i(gl.getUniformLocation(prog, 'l'), 1);
    gl.uniform1f(gl.getUniformLocation(prog, 'n'), E.GRADE_N);
    T = { cv, gl, tv, tl, uBy: gl.getUniformLocation(prog, 'by'), key: '' };
    e.parentNode.insertBefore(cv, e.nextSibling);
    TWINS.set(e, T);
    twinLoop();
    return T;
  }
  function untwin(e) {
    const T = TWINS.get(e);
    if (!T) return;
    TWINS.delete(e);
    T.cv.remove();
    try { const x = T.gl.getExtension('WEBGL_lose_context'); if (x) x.loseContext(); } catch (er) {}
    e.classList.remove('ed-graded');
  }
  function drawTwin(e, T) {
    const st = e.style;
    T.cv.style.cssText = st.cssText;
    T.cv.style.filter = '';
    T.cv.style.opacity = st.opacity;
    if (st.visibility === 'hidden') return;          // another camera is on show
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(2, Math.min(e.videoWidth || 1920, Math.round((parseFloat(st.width) || e.clientWidth || 2) * dpr)));
    const h = Math.max(2, Math.min(e.videoHeight || 1080, Math.round((parseFloat(st.height) || e.clientHeight || 2) * dpr)));
    if (T.cv.width !== w || T.cv.height !== h) { T.cv.width = w; T.cv.height = h; }
    if (e.readyState < 2) return;
    const gl = T.gl;
    try {
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, T.tv);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, e);
    } catch (er) { glBroken = true; Array.from(TWINS.keys()).forEach(untwin); frame(); return; }
    gl.uniform1f(T.uBy, BEFORE ? 1 : 0);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  let twinRaf = 0;
  function twinLoop() {
    if (twinRaf) return;
    const step = () => {
      twinRaf = 0;
      if (!TWINS.size) return;
      TWINS.forEach((T, e) => { if (!e.isConnected) untwin(e); else drawTwin(e, T); });
      twinRaf = requestAnimationFrame(step);
    };
    twinRaf = requestAnimationFrame(step);
  }
  function gradeTo(e, col) {
    if (!E.proOn(col)) { untwin(e); return false; }
    const T = twinOf(e);
    if (!T) return false;
    const key = E.gradeKey(col);
    if (T.key !== key) {
      const gl = T.gl, N = E.GRADE_N;
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_3D, T.tl);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB16F, N, N, N, 0, gl.RGB, gl.FLOAT, E.gradeLut(col, N));
      T.key = key;
    }
    e.classList.add('ed-graded');
    drawTwin(e, T);
    return true;
  }
  function colorTo(e, n, col) {
    if (gradeTo(e, col)) { e.style.filter = ''; return; }
    if (!E.colorOn(col) || BEFORE) { e.style.filter = ''; return; }
    const { m, o } = E.colorMatrix(col);
    CFM[n].setAttribute('values', [m[0], m[1], m[2], 0, o, m[3], m[4], m[5], 0, o, m[6], m[7], m[8], 0, o, 0, 0, 0, 1, 0].join(' '));
    e.style.filter = 'url(#edcol' + n + ')';
  }
  if (wrapEl) {
    const v = V();
    wrapEl.appendChild(stage);
    if (v) { mainLayer.insertBefore(v, vB); v.controls = false; v.removeAttribute('controls'); }
    // 1.95.12: a paused seek shows its frame later - the blurred back follows it
    if (v) ['seeked', 'loadeddata'].forEach((ev) => v.addEventListener(ev, () => syncBg()));
    const cap = $('appCap');
    if (cap) stage.appendChild(cap);
  }
  const fmtBar = el('div', 'ed-fmt');
  ['16:9', '9:16', '1:1', '4:5'].forEach((f) => {
    const b = btn('', f, '', () => { if (f !== fmt) { change('format', () => { fmt = f; clips = autoFit(clips, media, fmt); reframeAll(); }); showRfOffer(); } });
    b.dataset.f = f;
    fmtBar.appendChild(b);
  });
  // 📱 where TikTok / Reels / Shorts put their buttons and texts (9:16 and 4:5):
  // keep faces and titles out of the shaded parts
  let safeOn = false;
  try { safeOn = localStorage.getItem('amh_safe') === '1'; } catch (e) {}
  const safeEl = el('div', 'ed-safe');
  function syncSafe() {
    const show = safeOn && (fmt === '9:16' || fmt === '4:5');
    safeEl.style.display = show ? '' : 'none';
    if (bSafe) { bSafe.classList.toggle('on', safeOn); bSafe.style.display = fmt === '9:16' || fmt === '4:5' ? '' : 'none'; }
  }
  function buildSafe() {
    safeEl.textContent = '';
    [['top', tx('ፍለጋ · ተከታዮች', 'search · following')], ['right', tx('❤ 💬 ↗ ቁልፎች', '❤ 💬 ↗ buttons')], ['bottom', tx('ስም · መግለጫ · ሙዚቃ', 'name · caption · music')]]
      .forEach(([k, label]) => { const z = el('div', 'ed-safe-' + k); z.appendChild(el('span', '', label)); safeEl.appendChild(z); });
  }
  let bSafe = null;
  bSafe = btn('ed-safeb', '📱', '', () => { safeOn = !safeOn; try { localStorage.setItem('amh_safe', safeOn ? '1' : '0'); } catch (e) {} syncSafe(); });
  fmtBar.appendChild(bSafe);
  buildSafe();
  stage.appendChild(safeEl);
  // 1.94.98: one control bar under the picture, like a real editor's monitor:
  // the time on the left, play in the middle, the shape / safe area / level /
  // full screen on the right (the shape buttons above the picture took its room)
  const transport = el('div', 'ed-transport');
  const bStart = btn('ed-tbtn', '⏮', tx('ወደ መጀመሪያው (Home)', 'To the start (Home)'), () => seek(0));
  const bPlay = btn('ed-play', '▶', tx('አጫውት / አቁም (Space)', 'Play / pause (Space)'), () => toggle());
  const bEnd = btn('ed-tbtn', '⏭', tx('ወደ መጨረሻው (End)', 'To the end (End)'), () => seek(total()));
  // 1.94.97: the current time big and bright (like a real editor's timecode), the length quiet
  const tTime = el('span', 'ed-time');
  const tNow = el('b', 'ed-time-now', '0:00.0');
  const tTot = el('span', 'ed-time-tot', ' / 0:00');
  tTime.appendChild(tNow); tTime.appendChild(tTot);
  const bFull = btn('ed-tbtn', '⛶', tx('ሙሉ ማያ', 'Full screen'), () => { try { stage.requestFullscreen(); } catch (e) {} });
  meterEl = el('div', 'ed-meter');
  meterBar = el('div', 'ed-meter-bar');
  meterHold = el('div', 'ed-meter-hold');
  meterEl.appendChild(meterBar); meterEl.appendChild(meterHold);
  meterEl.title = tx('የድምፅ መጠን', 'Sound level');
  const tLeft = el('div', 'ed-tleft'), tMid = el('div', 'ed-tmid'), tRight = el('div', 'ed-tright');
  tLeft.appendChild(tTime);
  [bStart, bPlay, bEnd].forEach((x) => tMid.appendChild(x));
  [fmtBar, meterEl, bFull].forEach((x) => tRight.appendChild(x));
  [tLeft, tMid, tRight].forEach((x) => transport.appendChild(x));
  if (pv) pv.appendChild(transport);
  function syncPlay() { bPlay.textContent = cPlay.textContent = playing ? '⏸' : '▶'; }
  // the canvas fits the space; the picture is placed exactly as the export will place it
  // 1.94.64 (E3): the player area's size, kept (reading it in every edit forced a
  // layout of the whole page: 13-23 ms with 1,000 captions); a new size refits
  let WRW = 0, WRH = 0;
  if (wrapEl) { try { new ResizeObserver(() => { const w = wrapEl.clientWidth, h = wrapEl.clientHeight; if (w !== WRW || h !== WRH) { WRW = w; WRH = h; frame(); } }).observe(wrapEl); } catch (e) {} }
  function frame() {
    if (!wrapEl) return;
    const { w: W, h: H } = E.canvasSize(fmt);
    if (!WRW) { WRW = wrapEl.clientWidth; WRH = wrapEl.clientHeight; }
    const aw = Math.max(50, WRW - 8), ah = Math.max(50, WRH - 8);
    const k = Math.min(aw / W, ah / H);
    stage.style.width = Math.round(W * k) + 'px';
    stage.style.height = Math.round(H * k) + 'px';
    STW = Math.round(W * k); STH = Math.round(H * k);
    fmtBar.querySelectorAll('button[data-f]').forEach((b) => b.classList.toggle('on', b.dataset.f === fmt));
    syncSafe();
    const c = L()[cur] || L()[0];
    const v = V();
    if (!v) return;
    syncCam(time());
    const m = c && media[pic(c).m];
    if (!m || !m.video) { v.style.visibility = 'hidden'; return; }
    if (pic(c) === c) v.style.visibility = '';
    const me = mainEl();
    posMain(time());
    syncBg();
    syncClipVol();
    stage.classList.toggle('sel', !!sel && c.id === sel);
    colorTo(me, me === v ? 'A' : 'C', c.col);
    syncTrans(time());
    syncZoom(time());
    syncOverlays(time());
    syncTexts(time());
    syncTemplates(time());
    busApply();
  }
  // 🔍 the zoom, live: the main picture's layer, scaled and moved exactly as
  // the export's perspective filter (E.zoomRect = E.zoomExprs)
  // 🎞 the speaker, in the free half beside a half-screen B-roll
  const spkDy = (t, H) => ovl.reduce((n, o) => n + (o.spk == null || rowHidden('ov', rowOf(o)) ? 0 : E.spkMove(o, t, H)), 0);
  function syncZoom(t) {
    const { w: W, h: H } = E.canvasSize(fmt);
    const r = E.zoomRect(zm, t, W, H);
    const dy = spkDy(t, H);
    if (r.z <= 1.0001 && !TRM && !dy) { if (mainLayer.style.transform) mainLayer.style.transform = ''; return; }
    const k = (stageW() || W) / W;
    mainLayer.style.transformOrigin = '0 0';
    let f = 'translate(' + (-r.z * r.x * k) + 'px,' + ((dy - r.z * r.y) * k) + 'px) scale(' + r.z + ')';
    // ⧓ a transition's own move, inside the zoom (as the export)
    if (TRM) f += ' translate(' + (W * k * (0.5 + TRM.x)) + 'px,' + (H * k * (0.5 + TRM.y)) + 'px) rotate(' + TRM.r + 'deg) scale(' + TRM.z + ') translate(' + (-W * k / 2) + 'px,' + (-H * k / 2) + 'px)';
    mainLayer.style.transform = f;
  }
  // the main picture's place at edit time t (📱 framed clips follow their camera)
  function posMain(t) {
    const c0 = L()[cur] || L()[0];
    const v = mainEl();
    const c = pic(c0);
    const m = c && media[c.m];
    if (!v || !m || !m.video) return;
    const { w: W, h: H } = E.canvasSize(fmt);
    const k = stageW() / W || 0;
    const p = E.rfPlace(m, c, W, H, c.in + Math.max(0, t - c.s) * E.speedOf(c));
    applyPic(v, m, c, p, k);
  }
  // 🖼 1.72: the element shows the whole file; crop / flip / turn / straighten
  // are its transform and clip (E.picCss — the export's numbers). Kept on the
  // element (_pic) so a transition's own effect goes on top of it.
  function applyPic(e, m, c, p, k) {
    if (cropEdit && c && cropEdit.id === c.id) { cropPreview(e, m, c, p, k); return; }
    const css = E.picCss(m, c, p, k);
    e.style.left = css.left + 'px'; e.style.top = css.top + 'px';
    e.style.width = css.width + 'px'; e.style.height = css.height + 'px';
    e._pic = css;
    e.style.transformOrigin = css.origin;
    e.style.transform = css.transform;
    e.style.clipPath = css.clip;
  }
  window.addEventListener('resize', () => { frame(); drawSoon(); });
  // the shipped Amharic fonts, so the text on the canvas is the exported text
  const FONTFILES = { sans: ['NotoSansEthiopic-Regular.ttf', 'NotoSansEthiopic-Bold.ttf'], menbere: ['Menbere-Regular.ttf', 'Menbere-Bold.ttf'],
    serif: ['NotoSerifEthiopic-Regular.ttf', 'NotoSerifEthiopic-Bold.ttf'], abyssinica: ['AbyssinicaSIL-Regular.ttf', 'AbyssinicaSIL-Regular.ttf'],
    yebse: ['yebse.ttf', 'yebse.ttf'], washra: ['washrab.ttf', 'washrab.ttf'], agbalumo: ['Agbalumo-Regular.ttf', 'Agbalumo-Regular.ttf'],
    tint: ['tint.ttf', 'tint.ttf'], fantuwua: ['fantuwua.ttf', 'fantuwua.ttf'], jiret: ['jiret.ttf', 'jiret.ttf'],
    hibur: ['HiburMono-Regular.ttf', 'HiburMono-Regular.ttf'], gothic: ['yigezubisratgothic.ttf', 'yigezubisratgothic.ttf'],
    // 1.94.81 (one file each)
    sanslight: ['NotoSansEthiopic-Light.ttf', 'NotoSansEthiopic-Light.ttf'], sansmedium: ['NotoSansEthiopic-Medium.ttf', 'NotoSansEthiopic-Medium.ttf'], sanssemi: ['NotoSansEthiopic-SemiBold.ttf', 'NotoSansEthiopic-SemiBold.ttf'], sansblack: ['NotoSansEthiopic-Black.ttf', 'NotoSansEthiopic-Black.ttf'], sanscond: ['NotoSansEthiopic-CondensedBold.ttf', 'NotoSansEthiopic-CondensedBold.ttf'], sanscondblack: ['NotoSansEthiopic-CondensedBlack.ttf', 'NotoSansEthiopic-CondensedBlack.ttf'], seriflight: ['NotoSerifEthiopic-Light.ttf', 'NotoSerifEthiopic-Light.ttf'], serifmedium: ['NotoSerifEthiopic-Medium.ttf', 'NotoSerifEthiopic-Medium.ttf'], serifblack: ['NotoSerifEthiopic-Black.ttf', 'NotoSerifEthiopic-Black.ttf'], serifcond: ['NotoSerifEthiopic-CondensedBold.ttf', 'NotoSerifEthiopic-CondensedBold.ttf'], menberethin: ['Menbere-Thin.ttf', 'Menbere-Thin.ttf'], menberelight: ['Menbere-Light.ttf', 'Menbere-Light.ttf'], menberemedium: ['Menbere-Medium.ttf', 'Menbere-Medium.ttf'], washrasb: ['washrasb.ttf', 'washrasb.ttf'], zelan: ['zelan.ttf', 'zelan.ttf'], hiwua: ['hiwua.ttf', 'hiwua.ttf'], wookianos: ['wookianos.ttf', 'wookianos.ttf'], goffer: ['goffer.ttf', 'goffer.ttf'], gsans: ['GoogleSans.ttf', 'GoogleSans.ttf'] };
  const fontsDir = () => (typeof RUNTIME !== 'undefined' && RUNTIME ? path.join(RUNTIME, 'fonts') : '');
  let fontsReady = false;
  function loadFonts() {
    if (fontsReady || !fontsDir()) return;
    fontsReady = true;
    try { E.setFontInfo(JSON.parse(fs.readFileSync(path.join(fontsDir(), 'metrics.json'), 'utf8'))); } catch (e) {}
    const css = [];
    Object.keys(FONTFILES).forEach((id) => {
      FONTFILES[id].forEach((f, bold) => {
        const p2 = path.join(fontsDir(), f);
        let u = null;
        try { if (fs.existsSync(p2)) u = APP.call('media', [p2]); } catch (e) {}
        if (u) css.push("@font-face{font-family:'AC " + id + "';src:url('" + u + "');font-weight:" + (bold ? 700 : 400) + ';}');
      });
    });
    const st = document.createElement('style');
    st.textContent = css.join('\n');
    document.head.appendChild(st);
  }
  // ✍ 1.85: any font — the Amharic fonts already on this computer (found by
  // themselves) and font files the editor adds (kept in Documents /
  // AmharicCaptions / Fonts). Each is used by its family name; the export
  // copies the file next to the built-in fonts.
  const UFONTS = {};                                    // id -> { family, file }
  const hasFont = (id) => !!(FONTFILES[id] || UFONTS[id]);
  const allFonts = () => Object.keys(FONTFILES).concat(Object.keys(UFONTS));
  // a font's facts, read in a few blocks (the app reads font files only)
  function readFacts(file) {
    const blocks = [];
    const get = (off, len) => {
      if (off < 0 || len < 0 || len > 4e6) return null;
      const hit = blocks.find((x) => x.off <= off && x.off + x.b.length >= off + len);
      if (hit) return hit.b.subarray(off - hit.off, off - hit.off + len);
      const n = Math.max(len, 65536);
      let b;
      if (fs.readFontRange) {
        const s = atob(fs.readFontRange(file, off, n));
        b = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
      } else {
        const fd = fs.openSync(file, 'r');
        try { b = new Uint8Array(n); b = b.subarray(0, fs.readSync(fd, b, 0, n, off)); } finally { fs.closeSync(fd); }
      }
      blocks.push({ off, b });
      return b.length >= len ? b.subarray(0, len) : null;
    };
    try { return E.fontFacts(get); } catch (e) { return null; }
  }
  const BUILTIN_FAMILIES = () => Object.keys(FONTFILES).map((id) => E.TFONTS[id]);
  function useFont(file, f) {
    f = f || readFacts(file);
    if (!f || !f.ethiopic || BUILTIN_FAMILIES().indexOf(f.family) >= 0) return null;
    const id = 'u:' + f.family;
    if (!UFONTS[id]) {
      E.addFont(id, f.family, f);
      UFONTS[id] = { family: f.family, file };
      let u = null;
      try { u = APP.call('media', [file]); } catch (e) {}
      if (u) { const st = document.createElement('style'); st.textContent = "@font-face{font-family:'AC " + id + "';src:url('" + u + "');}"; document.head.appendChild(st); }
    }
    return id;
  }
  const myFontsDir = () => path.join(typeof USER_CAPTIONS_DIR !== 'undefined' ? USER_CAPTIONS_DIR : path.join(os.homedir(), 'Documents', 'AmharicCaptions'), 'Fonts');
  // the editor's own font files (copied in, so they stay)
  function loadMyFonts() {
    try { fs.readdirSync(myFontsDir()).filter((x) => /\.(ttf|otf|ttc)$/i.test(x)).forEach((x) => useFont(path.join(myFontsDir(), x))); } catch (e) {}
  }
  function addFontFile() {
    let file = '';
    try { const r = window.cep.fs.showOpenDialog(false, false, tx('የፊደል ፋይል (.ttf / .otf)', 'A font file (.ttf / .otf)'), '', ['ttf', 'otf', 'ttc']); file = (r && r.data && r.data[0]) || ''; } catch (e) {}
    if (!file) return null;
    const f = readFacts(file);
    if (!f) { log(tx('ይህ የፊደል ፋይል አይደለም።', 'That is not a font file.')); return null; }
    if (!f.ethiopic) { log(tx('ይህ ፊደል የአማርኛ ፊደላት የሉትም።', 'That font has no Amharic letters.')); return null; }
    let dest = file;
    try { fs.mkdirSync(myFontsDir(), { recursive: true }); dest = path.join(myFontsDir(), path.basename(file)); if (path.resolve(dest) !== path.resolve(file)) fs.copyFileSync(file, dest); } catch (e) { dest = file; }
    return useFont(dest, f);
  }
  // the computer's own Amharic fonts (looked for once, a few files at a time)
  let sysScan = null;
  function scanSystemFonts() {
    if (sysScan) return sysScan;
    const dirs = process.platform === 'win32'
      ? [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'), process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts') : '']
      : ['/Library/Fonts', '/System/Library/Fonts', '/System/Library/Fonts/Supplemental', path.join(os.homedir(), 'Library', 'Fonts')];
    const files = [];
    dirs.filter(Boolean).forEach((d) => { try { fs.readdirSync(d).forEach((x) => { if (/\.(ttf|otf|ttc)$/i.test(x)) files.push(path.join(d, x)); }); } catch (e) {} });
    sysScan = new Promise((resolve) => {
      const found = {};
      let i = 0;
      const step = () => {
        for (let n = 0; n < 25 && i < files.length; n++, i++) {
          const f = readFacts(files[i]);
          // one file per family: the regular one when there is a choice
          if (f && f.ethiopic && (!found[f.family] || (found[f.family].f.bold && !f.bold))) found[f.family] = { file: files[i], f };
        }
        if (i < files.length) setTimeout(step, 0);
        else { let added = 0; Object.keys(found).sort().forEach((k) => { if (!UFONTS['u:' + k] && useFont(found[k].file, found[k].f)) added++; }); resolve(added); }
      };
      step();
    });
    return sysScan;
  }
  // 🎨 1.86: .cube LUTs the editor imports (kept in Documents / AmharicCaptions / LUTs)
  const lutDir = () => path.join(typeof USER_CAPTIONS_DIR !== 'undefined' ? USER_CAPTIONS_DIR : path.join(os.homedir(), 'Documents', 'AmharicCaptions'), 'LUTs');
  const LUTLIST = [];
  function loadLuts() {
    try {
      fs.readdirSync(lutDir()).filter((x) => /\.cube$/i.test(x)).sort().forEach((x) => {
        try { const cube = E.parseCube(fs.readFileSync(path.join(lutDir(), x), 'utf8')); if (cube) { E.setLut(x, cube); if (LUTLIST.indexOf(x) < 0) LUTLIST.push(x); } } catch (e) {}
      });
    } catch (e) {}
  }
  function importLut() {
    let file = '';
    try { const r = window.cep.fs.showOpenDialog(false, false, tx('የቀለም LUT (.cube)', 'A colour LUT (.cube)'), '', ['cube']); file = (r && r.data && r.data[0]) || ''; } catch (e) {}
    if (!file) return null;
    let cube = null;
    try { cube = E.parseCube(fs.readFileSync(file, 'utf8')); } catch (e) {}
    if (!cube) { log(tx('ይህ 3D .cube LUT አይደለም።', 'That is not a 3D .cube LUT.')); return null; }
    const id = path.basename(file);
    try { fs.mkdirSync(lutDir(), { recursive: true }); const dst = path.join(lutDir(), id); if (path.resolve(dst) !== path.resolve(file)) fs.copyFileSync(file, dst); } catch (e) {
      failNote('LUTው አሁን ይሰራል፣ ግን አልተቀመጠም — በሚቀጥለው ጊዜ እንደገና ያስገቡት', 'The LUT works now but was not kept — add it again next time', e, 'warn');
    }
    E.setLut(id, cube);
    if (LUTLIST.indexOf(id) < 0) LUTLIST.push(id);
    return id;
  }
  // the text items on the canvas — the same place, size, font and look as libass draws them
  const TXEL = {};
  function syncTexts(t) {
    const { w: W, h: H } = E.canvasSize(fmt);
    const k = stageW() / W || 0;
    const on = {};
    txt.forEach((it) => {
      if (it.tpl) return;                    // 🇪🇹 templates are drawn on the canvas (syncTemplates)
      const vis = t >= it.start && t < it.start + E.ovLen(it) && t < total() && !rowHidden('tx', rowOf(it));
      let e = TXEL[it.id];
      if (!vis) { if (e) e.style.display = 'none'; return; }
      on[it.id] = 1;
      if (!e) {
        e = el('div', 'ed-tx');
        e.addEventListener('mousedown', (ev) => { ev.stopPropagation(); ev.preventDefault(); startMove(it.id, ev); });
        e.addEventListener('dblclick', () => { const ta = clipPane.querySelector('textarea'); if (ta) ta.focus(); });
        const cap = $('appCap');
        stage.insertBefore(e, cap && cap.parentNode === stage ? cap : null);
        TXEL[it.id] = e;
      }
      const preset = E.TPRESETS[it.preset] ? it.preset : 'plain';
      const fsz = E.textSize(it, H) * E.fontInfo(it.font).css * k;   // exactly the size libass draws
      const a = E.textAnchor(it, W, H);
      e.className = 'ed-tx ed-tx-' + preset + (it.id === sel ? ' sel' : '');
      e.style.display = '';
      e.style.fontFamily = "'AC " + (hasFont(it.font) ? it.font : 'sans') + "', 'Abyssinica SIL', serif";
      e.style.fontSize = fsz + 'px';
      e.style.color = it.color || '#FFFFFF';
      e.style.setProperty('--fs', fsz + 'px');
      e.style.setProperty('--accent', it.accent || '#2ECC71');
      e.textContent = '';
      if (preset === 'lower') {
        e.style.left = (a.x * k) + 'px'; e.style.top = ''; e.style.bottom = ((H - a.y) * k) + 'px';
        e.appendChild(el('div', 'ed-tx-name', it.text || ''));
        if (String(it.sub || '').trim()) { const sb = el('div', 'ed-tx-sub', it.sub); sb.style.color = it.subColor || '#C9D6CF'; e.appendChild(sb); }
      } else {
        e.style.left = (a.x * k) + 'px'; e.style.top = (a.y * k) + 'px'; e.style.bottom = '';
        e.appendChild(el('span', 'ed-tx-line', it.text || ''));
      }
    });
    Object.keys(TXEL).forEach((id) => {
      if (!txt.some((x) => x.id === id)) { TXEL[id].remove(); delete TXEL[id]; }
      else if (!on[id]) TXEL[id].style.display = 'none';
    });
  }
  // overlay pictures on the canvas, placed exactly as the export places them
  const OVEL = {};
  function ovEl(o) {
    let box = OVEL[o.id];
    const m = media[o.m];
    if (!m) return null;
    if (!box || box.dataset.m !== o.m) {
      if (box) box.remove();
      // 1.61: a box (layout, border, slides) holding the picture (fit, motion)
      // and, for "whole + blur", a blurred copy behind it
      box = document.createElement('div');
      box.className = 'ed-ov';
      box.dataset.m = o.m;
      const mk = (cls) => {
        const e = document.createElement(m.image ? 'img' : 'video');
        e.className = cls;
        if (!m.image) { e.muted = true; e.playsInline = true; e.preload = 'auto'; }
        srcOf(e, o.m);
        e.draggable = false;
        return e;
      };
      box._m = mk('ed-ov-m');
      box.appendChild(box._m);
      box._mk = mk;
      box.addEventListener('mousedown', (ev) => { ev.stopPropagation(); ev.preventDefault(); startMove(o.id, ev); });
      const cap = $('appCap');
      stage.insertBefore(box, cap && cap.parentNode === stage ? cap : null);
      OVEL[o.id] = box;
    }
    return box;
  }
  // play a video element at the overlay's second (or hold it, paused)
  function ovSeek(e, o, t, sound) {
    if (e.tagName !== 'VIDEO') return;
    if (sound) meterOn(e, 'video');
    const want = o.in + (t - o.start);
    e.muted = !sound;
    if (sound) e.volume = Math.min(1, Number(o.volume));
    if (playing) { if (e.playbackRate !== SHUTTLE) e.playbackRate = SHUTTLE; if (e.paused) { try { e.currentTime = want; } catch (x) {} e.play().catch(() => {}); } else if (Math.abs(e.currentTime - want) > 0.25 * SHUTTLE) { try { e.currentTime = want; } catch (x) {} } }
    else { if (!e.paused) e.pause(); if (Math.abs(e.currentTime - want) > 0.04) { try { e.currentTime = want; } catch (x) {} } }
  }
  function syncOverlays(t) {
    if (!ovl.length && !Object.keys(OVEL).length) return;
    const { w: W, h: H } = E.canvasSize(fmt);
    const k = stageW() / W || 0;
    const on = {};
    E.ovAt(ovl, t).forEach((o) => {
      if (t >= total() || rowHidden('ov', rowOf(o))) return;
      const box = ovEl(o);
      if (!box) return;
      box.style.zIndex = String(1 + rowOf(o));
      on[o.id] = 1;
      const m = media[o.m];
      const L = E.ovLook(o);
      const b = E.ovBox(o, m, W, H);
      const an = E.ovAnim(o, t, b, W, H);
      box.style.display = '';
      box.style.left = ((b.x + an.dx) * k) + 'px'; box.style.top = ((b.y + an.dy) * k) + 'px';
      box.style.width = (b.w * k) + 'px'; box.style.height = (b.h * k) + 'px';
      box.style.opacity = an.a;
      // 🎬 Start -> End (1.84)
      const mo = E.moAt(o, t);
      box.style.transformOrigin = '50% 50%';
      box.style.transform = mo ? 'translate(' + (mo.x * W * k) + 'px,' + (mo.y * H * k) + 'px) rotate(' + mo.r + 'deg) scale(' + mo.s + ')' : (an.s !== 1 ? 'scale(' + an.s + ')' : '');
      const card = E.ovCard(o, b), bc = L.border === 'black' ? '#000' : '#fff';
      box.style.borderRadius = card.r ? (card.r * k) + 'px' : '';
      const shade = (card.sh ? '0 ' + (card.sh * 0.3 * k) + 'px ' + (card.sh * 0.95 * k) + 'px rgba(0,0,0,.5)' : '') ;
      box.style.boxShadow = [b.b && card.on ? '0 0 0 ' + Math.max(1, b.b * k) + 'px ' + bc : '', shade].filter(Boolean).join(', ');
      box.style.outline = b.b && !card.on ? (Math.max(1, b.b * k) + 'px solid ' + (L.border === 'black' ? '#000' : '#fff')) : '';
      box.style.background = b.fit === 'contain' ? '#000' : '';
      box.classList.toggle('sel', o.id === sel);
      const pic = box._m;
      pic.style.objectFit = b.fit === 'fill' ? 'fill' : (b.fit === 'cover' ? 'cover' : 'contain');
      // the slow zoom / pan inside, as the export's perspective window
      if (an.z > 1.0001) {
        const left = Math.max(0, Math.min(b.w - b.w / an.z, an.fx * b.w - b.w / (2 * an.z)));
        const ox = left / (1 - 1 / an.z);
        pic.style.transformOrigin = (ox * k) + 'px 50%';
        pic.style.transform = 'scale(' + an.z + ')';
      } else pic.style.transform = '';
      if (b.fit === 'blur') {
        if (!box._bg) { box._bg = box._mk('ed-ov-bg'); box.insertBefore(box._bg, pic); }
        box._bg.style.display = '';
        ovSeek(box._bg, o, t, false);
      } else if (box._bg) { box._bg.style.display = 'none'; if (box._bg.tagName === 'VIDEO' && !box._bg.paused) box._bg.pause(); }
      ovSeek(pic, o, t, Number(o.volume) > 0);
    });
    Object.keys(OVEL).forEach((id) => {
      if (on[id]) return;
      const box = OVEL[id];
      if (!ovl.some((o) => o.id === id)) { box.remove(); delete OVEL[id]; return; }
      box.style.display = 'none';
      [box._m, box._bg].forEach((e) => { if (e && e.tagName === 'VIDEO' && !e.paused) e.pause(); });
    });
  }
  // ⧓ a transition in the preview: the other clip in vB, mixed like xfade
  function placeEl(e, c) {
    const { w: W, h: H } = E.canvasSize(fmt);
    const k = stageW() / W || 0;
    const m = media[c.m];
    if (!m) return;
    const p = E.rfPlace(m, c, W, H, c.in);
    applyPic(e, m, c, p, k);
  }
  const resetFx = (e) => { e.style.opacity = ''; e.style.clipPath = (e._pic && e._pic.clip) || ''; e.style.transform = (e._pic && e._pic.transform) || ''; e.style.zIndex = ''; };
  const withPic = (e, fx) => fx + (e._pic && e._pic.transform ? ' ' + e._pic.transform : '');
  function syncTrans(t) {
    const v = mainEl();
    if (!v) return;
    const LL = L();
    let hit = null;
    for (let i = 1; i < LL.length; i++) {
      const d = E.trDur(clips, i);
      if (d > 0 && Math.abs(t - LL[i].s) < d / 2) { hit = { i, d }; break; }
    }
    if (!hit) {
      if (TRX) { TRX = null; syncClipVol(); }
      if (vB.style.display !== 'none') { vB.style.display = 'none'; if (!vB.paused) vB.pause(); }
      resetFx(v); if (v !== V() && V()) resetFx(V()); mainLayer.style.background = '';
      bgFxOff(); trFxOff();
      if (mainBgB.style.display !== 'none') mainBgB.style.display = 'none';
      return;
    }
    const A = LL[hit.i - 1], B = LL[hit.i], cut = B.s, h = hit.d / 2;
    const prog = Math.max(0, Math.min(1, (t - (cut - h)) / hit.d));
    const showB = t < cut;                                 // vB shows the clip the main video is not showing
    const oc0 = showB ? B : A, oc = pic(oc0);
    const om = media[oc.m];
    if (!om) return;
    const raw = showB ? oc.in - (cut - t) * E.speedOf(B) : oc.out + (t - cut) * E.speedOf(A);
    const want = showB ? Math.max(0, raw) : Math.min(om.dur || Infinity, raw);
    // 1.95.19: no footage there (the file starts / ends at the cut): a still
    // frame and no sound, as the export (tpad clone + silence) - it played the
    // same 0.15 s again and again
    const has = showB ? raw >= 0 : raw <= (om.dur || Infinity) - 0.04;
    if (vB.dataset.m !== oc.m) { vB.dataset.m = oc.m; srcOf(vB, oc.m); }
    vB._clip = oc;
    vB.style.display = '';
    vB.style.visibility = om.video ? '' : 'hidden';
    placeEl(vB, oc);
    colorTo(vB, 'B', oc.col);
    try { vB.playbackRate = E.speedOf(oc) * SHUTTLE; } catch (x) {}
    if (playing && has) { if (vB.paused) { try { vB.currentTime = want; } catch (x) {} vB.play().catch(() => {}); } else if (Math.abs(vB.currentTime - want) > 0.15) { try { vB.currentTime = want; } catch (x) {} } }
    else { if (!vB.paused) vB.pause(); if (Math.abs(vB.currentTime - want) > 0.03) { try { vB.currentTime = want; } catch (x) {} } }
    const eA = showB ? v : vB, eB = showB ? vB : v;      // outgoing, incoming
    // the sound: a constant-power cross-fade over the whole transition (as the export's qsin)
    const gOut = Math.cos(prog * Math.PI / 2), gIn = Math.sin(prog * Math.PI / 2);
    TRX = { mv: oc !== oc0 ? 1 : showB ? gOut : gIn, cb: oc, mb: oc !== oc0 ? 0 : has ? (showB ? gIn : gOut) : 0 };
    syncClipVol();
    resetFx(eA); resetFx(eB);
    const W = stageW();
    const type = clips[hit.i].tr.type, way = E.trWay(clips[hit.i].tr);
    mainLayer.style.background = type === 'fadewhite' ? '#fff' : '';
    eB.style.zIndex = 2; eA.style.zIndex = 1;
    if (type === 'fade') eB.style.opacity = prog;
    else if (type === 'fadeblack' || type === 'fadewhite') { eA.style.opacity = prog < 0.5 ? 1 - 2 * prog : 0; eB.style.opacity = prog < 0.5 ? 0 : 2 * prog - 1; }
    else if (type === 'slideleft' || type === 'whip') { const q = pushAt(type, prog, way); eA.style.transform = withPic(eA, q.a); eB.style.transform = withPic(eB, q.b); }
    else if (type === 'wipeleft') eB.style.clipPath = wipeAt(prog, way);
    else if (type === 'circleopen') eB.style.clipPath = 'circle(' + (prog * 75) + '% at 50% 50%)';
    else if (type === 'leak') eB.style.opacity = prog;
    else { eA.style.opacity = prog < 0.5 ? 1 : 0; eB.style.opacity = prog < 0.5 ? 0 : 1; }      // zoom, spin, glitch: the cut in the middle
    trFx(type, prog, hit.d, way);
    bgFx(eA, eB, type, prog, W, way);
    drawBg(mainBgB, vB, oc);
  }
  // ♪ the music: one hidden <audio> per music item, at its time, with its
  // fades and ducked while a caption is on (the export ducks by the voice)
  const MUEL = {};
  const speech = () => ((typeof reviewCues !== 'undefined' && reviewCues) || []).filter((c) => String(c.text || '').replace(/~[^~]*~/g, '').trim());
  // 1.95.30: when someone speaks - from the sound itself (the captions until it is read)
  let SPN = null;
  function speechGone() { SPN = null; }
  function speechNow() {
    if (SPN) return SPN;
    const p = editPeaks();
    const s2 = E.duckSpans(p ? E.speechRanges(p, 50) : speech());
    if (p) SPN = s2;
    return s2;
  }
  function syncMusic(t) {
    const sp = playing ? speechNow() : [];
    mus.forEach((o) => {
      const m = media[o.m];
      if (!m) return;
      let a = MUEL[o.id];
      if (!a || a.dataset.m !== o.m) { if (a) a.remove(); a = document.createElement('audio'); a.preload = 'auto'; a.dataset.m = o.m; srcOf(a, o.m); document.body.appendChild(a); MUEL[o.id] = a; meterOn(a, 'music'); }
      const g = rowHidden('au', rowOf(o)) ? 0 : E.musicGain(o, t, total(), sp);
      const want = o.in + (t - o.start);
      if (!playing || g <= 0 && (t < o.start || t >= E.ovEnd(o))) { if (!a.paused) a.pause(); return; }
      a.volume = Math.max(0, Math.min(1, g));
      if (a.playbackRate !== SHUTTLE) a.playbackRate = SHUTTLE;
      if (a.paused) { try { a.currentTime = want; } catch (x) {} a.play().catch(() => {}); }
      else if (Math.abs(a.currentTime - want) > 0.3 * SHUTTLE) { try { a.currentTime = want; } catch (x) {} }
    });
    Object.keys(MUEL).forEach((id) => { if (!mus.some((o) => o.id === id)) { MUEL[id].pause(); MUEL[id].remove(); delete MUEL[id]; } });
  }
  // drag the picture to move the selected clip (one undo step per drag)
  let moving = null;
  const findItem = (id) => clips.find((c) => c.id === id) || ovl.find((o) => o.id === id) || txt.find((o) => o.id === id) || mus.find((o) => o.id === id) || zm.find((o) => o.id === id);
  function startMove(id, e) {
    const it = findItem(id);
    if (!it || e.button !== 0) return;
    if (sel !== id) { sel = id; renderInspector(); ST.showTab('clip'); }
    if (ovl.some((o) => o.id === id && E.ovLook(o).layout !== 'free')) return;
    const { w: W, h: H } = E.canvasSize(fmt);
    pushReviewUndo('move picture');
    moving = { id, x0: e.clientX, y0: e.clientY, cx: Number(it.x) || 0, cy: Number(it.y) || 0, k: stageW() / W, W, H,
      framed: clips.some((c) => c.id === id && E.rfOn(c)) };
  }
  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const sOv = ovl.find((o) => o.id === sel && E.ovAt([o], time()).length);
    const c = L()[cur];
    if (sOv) startMove(sOv.id, e); else if (c) startMove(c.id, e);
  });
  document.addEventListener('mousemove', (e) => {
    if (!moving) return;
    // 📱 a framed picture dragged by hand: it keeps the place it had and becomes "by hand"
    if (moving.framed && Math.abs(e.clientX - moving.x0) + Math.abs(e.clientY - moving.y0) > 3) {
      const id = moving.id, W = moving.W, H = moving.H;
      const lc = L().find((c) => c.id === id);
      const fc = clips.find((c) => c.id === id);
      if (lc && fc) {
        const fp = E.rfPlace(media[fc.m], lc, W, H, lc.in + Math.max(0, time() - (lc.s || 0)) * E.speedOf(lc));
        const nx = Math.round((fp.x - (W - fp.sw) / 2) / W * 1000) / 1000, ny = Math.round((fp.y - (H - fp.sh) / 2) / H * 1000) / 1000;
        clips = clips.map((c) => (c.id === id ? Object.assign({}, c, { rf: null, rfk: null, x: nx, y: ny }) : c));
        moving.cx = nx; moving.cy = ny;
      }
      moving.framed = false;
    }
    if (moving.framed) return;
    const dx = (e.clientX - moving.x0) / moving.k / moving.W, dy = (e.clientY - moving.y0) / moving.k / moving.H;
    const upd = (x) => (x.id === moving.id ? Object.assign({}, x, { x: Math.round((moving.cx + dx) * 1000) / 1000, y: Math.round((moving.cy + dy) * 1000) / 1000 }) : x);
    clips = clips.map(upd); ovl = ovl.map(upd); txt = txt.map(upd);
    frame(); renderInspector();
  });
  document.addEventListener('mouseup', () => { if (moving) { moving = null; ST.saveSoon(); } });

  // ── the timeline ───────────────────────────────────────────────────────
  const tl = el('div', 'studio-tl ed-tl');
  const tbar = el('div', 'ed-tbar');
  // 1.95.35: a menu opens upwards from here; never taller than the room above
  // (on a small laptop the top of Make it pro was cut off)
  function popRoom() { tbar.style.setProperty('--room', Math.max(160, Math.round(tbar.getBoundingClientRect().top) - 10) + 'px'); }
  tbar.addEventListener('click', popRoom, true);
  const bSplit = btn('ed-tool', '', '', () => splitHere());
  const bDel = btn('ed-tool', '', '', () => deleteSel());
  const bDup = btn('ed-tool', '', '', () => duplicate());
  const bUndo = btn('ed-tool ed-undo', '↶', '', () => undoReview());
  const bRedo = btn('ed-tool ed-undo', '↷', '', () => redo());
  const zOut = btn('tl-btn', '−', tx('ጊዜ መስመሩን አርቅ (−)', 'Zoom the timeline out (−)'), () => { view = S.zoomAt(view, 0.625, S.timeToX(time(), view), total(), width()); drawSoon(); });
  const zIn = btn('tl-btn', '+', tx('ጊዜ መስመሩን አቅርብ (+)', 'Zoom the timeline in (+)'), () => { view = S.zoomAt(view, 1.6, S.timeToX(time(), view), total(), width()); drawSoon(); });
  const zFit = btn('tl-btn', '⤢', tx('ሁሉንም አሳይ (Shift+Z)', 'Show it all (Shift+Z)'), () => { fitted = false; view = S.fitView(total(), width()); drawSoon(); });
  const hint = el('span', 'ed-hint', '');
  // 🧩 Simple / Pro (1.64): Simple hides the exact sliders (position X/Y,
  // colour grading, speed, exact zoom, music fades) — every choice made of
  // buttons stays. New users start in Simple; nothing is lost either way.
  const modeSw = el('span', 'st-seg ed-mode');
  // 1.95.118 the calm view: Simple opens with one quiet bar - play, the time,
  // a strip of the whole video, undo, Make it pro, Photo / music. The timeline
  // and every tool come with «More tools» (remembered); Pro is as it was.
  let calm = false;
  const cPlay = btn('ed-play ed-calm', '▶', '', () => toggle());
  const cTime = el('span', 'ed-time ed-calm');
  const cNow = el('b', 'ed-time-now', '0:00');
  const cTot = el('span', 'ed-time-tot', '/ 0:00');
  cTime.appendChild(cNow); cTime.appendChild(cTot);
  const strip = el('div', 'ed-cstrip ed-calm');
  strip.setAttribute('role', 'slider'); strip.tabIndex = 0;
  const stripCv = el('canvas'), stripHead = el('i', 'ed-cstrip-head');
  strip.appendChild(stripCv); strip.appendChild(stripHead);
  const cMedia = btn('ed-tool ed-calm ed-calm-media', '', '', () => setLeft(!review.classList.contains('ed-mediamode')));
  const cTools = btn('ed-tool ed-tool-tools', '', '', () => setTools(calm));
  // the same button leads back to the text
  function nameMedia() {
    const on = review.classList.contains('ed-mediamode');
    cMedia.classList.toggle('on', on);
    cMedia.textContent = on ? '← ' + tx('ወደ ጽሑፉ', 'Back to the text') : '📁 ' + tx('ፎቶ / ሙዚቃ', 'Photo / music');
    cMedia.title = on ? '' : tx('ፎቶ፣ ሙዚቃ ወይም ሌላ ቪዲዮ ያስገቡ', 'Add a photo, music or another video');
  }
  let SW = 0;
  try { new ResizeObserver(() => { SW = strip.clientWidth; drawSoon(); }).observe(strip); } catch (e) {}
  // the strip: a block where somebody speaks, a thin gap where the video is cut
  function drawStrip() {
    const w = SW || strip.clientWidth, h = 32, T = total(), dpr = window.devicePixelRatio || 1;
    const g = stripCv.getContext && stripCv.getContext('2d');
    if (g && w > 0) {
      if (stripCv.width !== Math.round(w * dpr)) stripCv.width = Math.round(w * dpr);
      if (stripCv.height !== Math.round(h * dpr)) stripCv.height = Math.round(h * dpr);
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      E.stripBlocks(reviewCues, T, w).forEach((b) => { g.fillStyle = b.cut ? '#5a2f2a' : '#2b6a4b'; g.fillRect(b.x, 7, b.w, h - 14); });
      g.fillStyle = '#0d1311';
      if (T > 0) L().forEach((c, i) => { if (i) g.fillRect(Math.round(c.s / T * w) - 1, 3, 2, h - 6); });
    }
    stripNow(time());
  }
  function stripNow(t) {
    const w = SW || strip.clientWidth, T = total();
    stripHead.style.transform = 'translateX(' + (T > 0 ? Math.min(1, t / T) * w : 0).toFixed(1) + 'px)';
    const now = S.fmtClock(t), tot = '/ ' + S.fmtClock(T);
    if (cNow.textContent !== now) { cNow.textContent = now; strip.setAttribute('aria-valuenow', String(Math.round(t))); strip.setAttribute('aria-valuetext', now); }
    if (cTot.textContent !== tot) { cTot.textContent = tot; strip.setAttribute('aria-valuemax', String(Math.round(T))); }
  }
  strip.setAttribute('aria-valuemin', '0');
  strip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const go = (ev) => { const r = strip.getBoundingClientRect(); if (r.width) seek(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * total()); };
    let next = null, raf = 0;
    const mv = (ev) => { next = ev; if (!raf) raf = requestAnimationFrame(() => { raf = 0; if (next) go(next); next = null; }); };
    const up = () => { ['pointerup', 'pointercancel'].forEach((k) => strip.removeEventListener(k, up)); strip.removeEventListener('pointermove', mv); };
    try { strip.setPointerCapture(e.pointerId); } catch (x) {}
    strip.addEventListener('pointermove', mv);
    ['pointerup', 'pointercancel'].forEach((k) => strip.addEventListener(k, up));
    go(e);
  });
  function setTools(open) {
    try { saveSettings({ studioTools: !!open }); } catch (e) {}
    renderModeSw();
    drawSoon();
  }
  function syncCalm(simple) {
    let open = false;
    try { open = loadSettings().studioTools === true; } catch (e) {}
    const was = calm;
    calm = simple && !open;
    document.documentElement.classList.toggle('amh-calm', calm);
    cTools.textContent = calm ? '⋯ ' + tx('ተጨማሪ መሣሪያዎች', 'More tools') : '▾ ' + tx('ያነሱ መሣሪያዎች', 'Fewer tools');
    cTools.title = calm ? tx('ጊዜ መስመሩን እና ሁሉንም መሣሪያዎች ክፈት', 'Open the timeline and all the tools') : tx('ጊዜ መስመሩን ዝጋ', 'Close the timeline');
    if (was !== calm) {
      [pmenu, tmenu, moreMenu].forEach((m) => { m.style.display = 'none'; });
      if (window.__amhTextView) window.__amhTextView(calm);
    }
  }
  function studioMode() {
    let v = null;
    try { v = loadSettings().studioMode; } catch (e) {}
    if (v === 'simple' || v === 'pro') return v;
    let n = 0;
    try { n = (ST.listProjects && ST.listProjects().length) || 0; } catch (e) { return 'simple'; }
    if (n > 1) return 'pro';
    // 1.95.74: a new customer stays in Simple until they press Pro (it turned
    // itself into Pro at their second project)
    try { if (ST.listProjects) saveSettings({ studioMode: 'simple' }); } catch (e) {}
    return 'simple';
  }
  function setStudioMode(v) {
    try { saveSettings({ studioMode: v, studioTools: false }); } catch (e) {}
    renderModeSw();
    drawSoon();          // the rows Simple hides
  }
  function renderModeSw() {
    const v = studioMode();
    document.documentElement.classList.toggle('amh-simple', v === 'simple');
    syncCalm(v === 'simple');
    modeSw.textContent = '';
    [['simple', tx('ቀላል', 'Simple')], ['pro', tx('ፕሮ', 'Pro')]].forEach(([k, t]) => {
      const b = btn(v === k ? 'on' : '', t, k === 'simple' ? tx('ዋና ዋና አዝራሮች ብቻ', 'Only the main buttons') : tx('ሁሉም ትክክለኛ ማስተካከያዎች', 'Every exact setting too'), () => setStudioMode(k));
      modeSw.appendChild(b);
    });
  }
  const bTrans = btn('ed-tool', '', '', () => addTransition());
  const bZoom = btn('ed-tool ed-tool-zoom', '', '', () => addZoom(time()));
  const bText = btn('ed-tool ed-tool-text', '', '', () => { const open = tmenu.style.display === 'none'; tmenu.style.display = open ? '' : 'none'; if (open) renderTextMenu(); });
  const tmenu = el('div', 'ed-tmenu');
  tmenu.style.display = 'none';
  const tdrop = el('span', 'ed-tdrop');
  tdrop.appendChild(bText); tdrop.appendChild(tmenu);
  // ✨ Make it pro (1.59): one button for what a junior editor does by hand
  const bPro = btn('ed-tool ed-tool-pro', '', '', () => { if (pmenu.style.display === 'none') openPro(); else pmenu.style.display = 'none'; });
  const pmenu = el('div', 'ed-pmenu');
  pmenu.style.display = 'none';
  const pdrop = el('span', 'ed-tdrop ed-prodrop');
  pdrop.appendChild(bPro); pdrop.appendChild(pmenu);
  // 1.94.4 (owner: "the UI is not interesting" — 7 tools in a row): the
  // everyday ones stay; Duplicate, Transition and Zoom go under ⋯ More
  const bMore = btn('ed-tool ed-tool-more', '', '', () => { moreMenu.style.display = moreMenu.style.display === 'none' ? '' : 'none'; });
  const moreMenu = el('div', 'ed-moremenu');
  moreMenu.style.display = 'none';
  [bDup, bTrans, bZoom].forEach((b) => { moreMenu.appendChild(b); b.addEventListener('click', () => { moreMenu.style.display = 'none'; }); });
  const moreDrop = el('span', 'ed-tdrop');
  moreDrop.appendChild(bMore); moreDrop.appendChild(moreMenu);
  document.addEventListener('mousedown', (e) => { if (moreMenu.style.display !== 'none' && !moreDrop.contains(e.target)) moreMenu.style.display = 'none'; });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || moreMenu.style.display === 'none') return;
    e.preventDefault(); moreMenu.style.display = 'none';
    try { bMore.focus(); } catch (err) {}
  });
  [cPlay, cTime, strip, pdrop, bSplit, bDel, tdrop, moreDrop, bUndo, bRedo, hint, el('span', 'st-flex'), modeSw, zOut, zIn, zFit, cMedia, cTools].forEach((x) => tbar.appendChild(x));
  document.addEventListener('mousedown', (e) => { if (pmenu.style.display !== 'none' && !pdrop.contains(e.target)) pmenu.style.display = 'none'; });
  document.addEventListener('mousedown', (e) => { if (tmenu.style.display !== 'none' && !tdrop.contains(e.target)) tmenu.style.display = 'none'; });
  // 1.95.95 (seen in the Studio): Esc closed More, but not Make it pro or
  // Text & templates - now every toolbar menu closes on Esc
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    [[pmenu, bPro], [tmenu, bText]].forEach(([m, b]) => {
      if (m.style.display === 'none') return;
      e.preventDefault(); m.style.display = 'none';
      try { b.focus(); } catch (err) {}
    });
  });
  // ✨ Make it pro (1.59, owner's friend: "no keyframes, a junior editor does a
  // pro edit by one move"). Ticks, all on: the ✂ Clean up finds (pauses,
  // repeated takes, እ… sounds, your ✂ words), clean voice, loudness for
  // TikTok / YouTube. One change = one ↶ brings everything back. Steps
  // already done are not offered again.
  function proPlan() {
    const C = window.__amhCuts;
    const items = C && C.items ? C.items().filter((x) => x.on) : [];
    const ranges = mergeRanges(items);
    const gone = ranges.reduce((n, r) => n + r.end - r.start, 0);
    // 1.95.42: clips from two or more files (two phones, two rooms): one level
    // for all of them first - a 6 dB drop at the join stayed after -14 LUFS
    const lv = levelable(), files = Array.from(new Set(lv.map((c) => c.m)));
    const even = files.length > 1 && lv.every((c) => c.volume == null || Number(c.volume) === 1) ? files.length : 0;
    return { ranges, quiet: items.filter((x) => x.kind === 'pause'), gone, n: items.length, clean: !snd.clean, loud: snd.loud !== 'web', even, zooms: zoomPlan(ranges).length,
      colour: clips.some((c) => { const m = media[pic(c).m]; return m && m.video && !m.image && wantsFix(c); }) };
  }
  // not put right yet, and no colour made by hand
  function wantsFix(c) { return !E.colorOn(c.col) || !!(c.col && (c.col.plook || c.col.look) && !c.col.fix); }
  let PRO = { cuts: true, clean: true, loud: true, zoom: true, colour: true };
  let proBusy = false;
  function openPro(done) {
    popRoom();
    pmenu.textContent = '';
    pmenu.style.display = '';
    // 1.95.112: the pauses are heard, not guessed from loudness
    const listening = !done && !proBusy && window.__amhCuts && window.__amhCuts.hear && window.__amhCuts.hear(() => { if (pmenu.style.display !== 'none' && !proBusy) openPro(); });
    const P = proPlan();
    pmenu.appendChild(el('div', 'ed-pm-title', '✨ ' + tx('ፕሮ አድርግ', 'Make it pro')));
    if (proBusy) { pmenu.appendChild(proSay); return; }
    if (done) {
      pmenu.appendChild(el('div', 'ed-pm-done', done));
      pmenu.appendChild(el('div', 'st-note', tx('ያልወደዱት ነገር ካለ፦ አንድ ጊዜ ↶ ሁሉንም ይመልሳል።', "Don't like it? One ↶ brings everything back.")));
      return;
    }
    pmenu.appendChild(el('div', 'st-note', tx('አንድ ጊዜ በመጫን ቪዲዮዎን ያጸዳል — ምን እንደሚደረግ ይምረጡ።', 'Cleans up your video in one click — choose what it does.')));
    const steps = [
      ['cuts', '✂ ' + tx('ዝምታ፣ የተደገመና እ… ድምፆችን አስወግድ — ዝላዩ ሳይታይ', 'Remove pauses, repeats and እ… sounds — and hide the jumps'),
        listening ? '⏳ ' + tx('ዝምታዎችን እየሰማሁ ነው…', 'Listening for pauses…') : P.n ? P.n + ' ' + tx('ቦታዎች', P.n === 1 ? 'place' : 'places') + ' · −' + P.gone.toFixed(1) + ' ' + tx('ሰከንድ', 's') : tx('የሚወገድ የለም — አስቀድሞ ጥብቅ ነው', 'Nothing to remove — already tight'), P.n > 0],
      ['clean', '🎙 ' + tx('ድምፁን አጽዳ', 'Clean the voice'), P.clean ? tx('ጫጫታና ጉምጉምታ ይቀንሳል', 'Less noise and hum') : tx('✓ አስቀድሞ በርቷል', '✓ Already on'), P.clean],
      ['loud', '🔊 ' + tx('እንደ TikTok እና YouTube ጮክ አድርግ', 'Loud like TikTok and YouTube'),
        P.even ? tx('የ' + P.even + 'ቱ ፋይሎች ድምፅ እኩል ይሆናል', 'The ' + P.even + ' files evened out to one level') + (P.loud ? ' · −14 LUFS' : '') : (P.loud ? '−14 LUFS' : tx('✓ አስቀድሞ በርቷል', '✓ Already on')), P.loud || P.even > 0],
      ['zoom', '🔍 ' + tx('ወደ ተናጋሪው ፊት ዙም', 'Zoom to the speaker’s face'),
        P.zooms ? tx('ወደ ', 'About ') + P.zooms + ' ' + tx('ቦታዎች — አስፈላጊ ቃላትና ምስሉ ረጅም ጊዜ የሚቆምበት', P.zooms === 1 ? 'place — important words, and where the picture stands still' : 'places — important words, and where the picture stands still') : tx('✓ አስቀድሞ በቂ ነው', '✓ There are enough already'), P.zooms > 0],
      ['colour', '🎨 ' + tx('ምስሉን አስተካክል', 'Fix the picture'), P.colour ? tx('ጨለማ፣ ደብዛዛ ወይም ቢጫ ከሆነ ብቻ', 'Only if it is dark, dull or yellow') : tx('✓ አስቀድሞ ተስተካክሏል', '✓ Already done'), P.colour],
      // (1.94.5: no 'Add sound effects' step — a whoosh on every zoom, a pop on
      // every title: the owner found it boring and cheap; 🔊 Sound still has them)
    ];
    let any = false;
    steps.forEach(([k, name, sub, can]) => {
      const row = el('label', 'ed-pm-row' + (can ? '' : ' off'));
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = can && PRO[k]; cb.disabled = !can;
      cb.addEventListener('change', () => { PRO[k] = cb.checked; openPro(); });
      const tx2 = el('span', 'ed-pm-text');
      tx2.appendChild(el('b', '', name));
      tx2.appendChild(el('span', '', sub));
      row.appendChild(cb); row.appendChild(tx2);
      pmenu.appendChild(row);
      if (can && PRO[k]) any = true;
    });
    const go = btn('st-btn primary st-wide', '✨ ' + tx('አድርግ', 'Do it'), '', () => { doPro(); });
    go.disabled = !any || !!listening;
    pmenu.appendChild(go);
  }
  const proSay = el('div', 'ed-pm-done');
  // 1.95.27: an editor's work, not only its list - the file is looked at (the
  // face, the light), the jumps after the cuts are hidden, the zooms go to the
  // face. Everything is one change (one ↶).
  async function doPro() {
    if (proBusy) return;
    let P = proPlan();
    const wantCut = PRO.cuts && P.n > 0, wantZoom = PRO.zoom && P.zooms > 0, wantCol = PRO.colour && P.colour;
    const clean = PRO.clean && P.clean, loud = PRO.loud && P.loud, wantEven = PRO.loud && P.even > 0;
    if (!wantCut && !wantZoom && !wantCol && !clean && !loud && !wantEven) return;
    // each file's level, measured before the one change (so one ↶ takes it back too)
    let evenG = null;
    if (wantEven) {
      proBusy = true;
      openPro();
      try { evenG = await clipGains((k, n) => { proSay.textContent = '⏳ ' + tx('ድምፁን እየለካሁ… ', 'Measuring the sound… ') + k + ' / ' + n; }); } catch (e) {} finally { proBusy = false; }
    }
    if (wantCut || wantZoom || wantCol) {
      // the moments to look at, in each file: spread over what is used, and every zoom
      const look = {};
      const put = (c, s) => { const pc = pic(c), m = media[pc.m]; if (m && m.video && !m.image) (look[pc.m] = look[pc.m] || []).push(s + (pc.in - c.in)); };
      const len = total(), LL = L();
      for (let i = 0; i < 8; i++) { const q = clipAt((i + 0.5) / 8 * len); if (q) put(q.c, q.s); }
      LL.forEach((c) => { const pc = pic(c); if (!(look[pc.m] || []).length) put(c, (c.in + c.out) / 2); });
      if (wantZoom) zoomPlan([]).slice(0, 40).forEach((z) => { const q = clipAt(z.start + 0.4); if (q) put(q.c, q.s); });
      const ids = Object.keys(look), paths = ids.map((id) => media[id].path);
      proBusy = true;
      const say = (f) => { proSay.textContent = '⏳ ' + tx('ቪዲዮውን እያየሁ ነው… ', 'Looking at the video… ') + Math.round(f * 100) + '%'; };
      say(0); openPro();
      try { for (let i = 0; i < ids.length; i++) await lookAt(ids[i], look[ids[i]], (f) => say((i + f) / ids.length)); } catch (e) {} finally { proBusy = false; }
      // another project was opened meanwhile: nothing is done to it
      if (!ids.every((id, i) => media[id] && media[id].path === paths[i])) { pmenu.style.display = 'none'; return; }
      P = proPlan();
    }
    const cut = wantCut && P.n > 0;
    let nz = 0, nj = 0, faces = 0;
    const fixed = [];
    const list = cut ? P.ranges.slice().sort((a, b) => b.start - a.start) : [];
    change('make it pro', () => {
      if (evenG) clips = clips.map((c) => (evenG.gain[c.id] != null ? Object.assign({}, c, { volume: evenG.gain[c.id] }) : c));
      // a moment is found on the edit as it is now; its place after the cuts follows
      const moments = wantZoom ? zoomMoments(cut ? P.ranges : []) : [];
      if (cut) {
        const old = clips;
        SRC = E.offPauses(clips, SRC, P.quiet);
        list.forEach((r) => { clips = E.cutRange(clips, r.start, r.end, newId); });
        follow(old);
        const h = E.hideJumps(clips, media, (c) => faceSpot(c));
        clips = h.clips; nj = h.n;
        reframeAll();
      }
      if (clean || loud) snd = Object.assign({}, snd, clean ? { clean: true } : {}, loud ? { loud: 'web' } : {});
      if (wantCol) {
        const fix = {};
        // 1.95.43: two phones, one look - the file used longest sets it; the
        // others with a face are brought to it (after its own fix)
        const used = {};
        L().forEach((c) => { const id = pic(c).m; used[id] = (used[id] || 0) + (c.e - c.s); });
        const ref = Object.keys(used).filter((id) => media[id] && media[id].video && !media[id].image && media[id].lk && media[id].lk.pic && media[id].lk.pic.sk).sort((x, y) => used[y] - used[x])[0];
        const refFix = ref ? E.fixColour(media[ref].lk.pic) : null;
        clips = clips.map((c) => {
          const id = pic(c).m, m = media[id];
          if (!m || !m.lk || !wantsFix(c)) return c;
          if (!(id in fix)) {
            fix[id] = id === ref ? refFix : E.fixColour(m.lk.pic);
            if (ref && id !== ref) { const mt = E.matchColour(media[ref].lk.pic, refFix && refFix.col, m.lk.pic); if (mt) fix[id] = mt; }
            if (fix[id]) fix[id].what.forEach((w) => { if (fixed.indexOf(w) < 0) fixed.push(w); });
          }
          return fix[id] ? Object.assign({}, c, { col: Object.assign({}, c.col, JSON.parse(JSON.stringify(fix[id].col))) }) : c;
        });
      }
      if (wantZoom) { const z = autoZooms(moments); nz = z.n; faces = z.faces; }
    });
    seek(Math.min(time(), total()));
    const C = window.__amhCuts;
    if (cut && C && C.load && C.save) C.load(Object.assign(C.save(), { overrides: {} }));
    const FIX = { face: tx('ፊቱ በርቷል', 'face brighter'), green: tx('አረንጓዴው ተስተካክሏል', 'less green'), dark: tx('ጨለማው በርቷል', 'brighter'), bright: tx('ብርሃኑ ተቀንሷል', 'less bright'), flat: tx('ድምቀት ተጨምሯል', 'clearer'), yellow: tx('ቢጫው ተስተካክሏል', 'less yellow'), match: tx('ቪዲዮዎቹ አንድ አይነት መልክ አላቸው', 'the videos look the same'), blue: tx('ሰማያዊው ተስተካክሏል', 'less blue') };
    const said = [];
    if (cut) said.push('✂ −' + P.gone.toFixed(1) + ' ' + tx('ሰከንድ', 's') + (nj ? ' · ' + nj + ' ' + tx('ዝላዮች ተደብቀዋል', nj === 1 ? 'jump hidden' : 'jumps hidden') : ''));
    if (nz) said.push('🔍 ' + nz + ' ' + tx('ዙሞች', nz === 1 ? 'zoom' : 'zooms') + (faces ? ' ' + tx('ወደ ፊት', 'to the face') : ''));
    if (wantCol) said.push('🎨 ' + (fixed.length ? fixed.map((w) => FIX[w]).join(', ') : tx('ምስሉ አስቀድሞ ጥሩ ነው', 'the picture is already good')));
    if (clean) said.push('🎙 ' + tx('ድምፁ ጸድቷል', 'voice cleaned'));
    if (evenG && Object.keys(evenG.gain).length) said.push('🎚 ' + tx(Object.keys(evenG.gain).length + ' ክሊፖች እኩል ሆኑ', Object.keys(evenG.gain).length + ' clips evened out') + (evenG.most >= 1 ? ' (' + Math.round(evenG.most) + ' dB)' : ''));
    if (loud) said.push('🔊 −14 LUFS');
    openPro('✓ ' + said.join(' · '));
    if (loud) log(tx('የድምፅ መጠኑ (loudness) ሲላክ ይስተካከላል።', 'The loudness is set when you export.'));
  }
  // 🔍 Zoom (1.60): smooth, After Effects-like zooms without keyframes. Add
  // one at the playhead (or on a word in the Script view), pick a style
  // (each card shows its motion), strength, speed and focus in ⚙.
  // 1.94.5: built when used, so the names follow the language switch
  const ZOOM_NAMES_NOW = () => ({
    push: [tx('ለስላሳ ግፊት', 'Smooth push'), tx('ቀስ ብሎ ይቀርባል፣ ይመለሳል', 'Eases in, holds, eases out')],
    punch: [tx('ፈጣን ዝላይ', 'Punch'), tx('በቅጽበት ይቀርባል — TikTok', 'Snaps in — TikTok style')],
    creep: [tx('ቀስ ያለ ጉዞ', 'Slow creep'), tx('ሙሉ ጊዜ ቀስ ብሎ ይቀርባል', 'Creeps in the whole time')],
    bounce: [tx('ዝላይ', 'Bounce'), tx('አልፎ ተመልሶ ይረጋል', 'Overshoots, then settles')],
    pulse: [tx('የልብ ምት', 'Pulse'), tx('አንድ ፈጣን ምት', 'One quick beat')],
    reveal: [tx('መግለጥ', 'Reveal'), tx('ከቅርብ ጀምሮ ይርቃል', 'Starts close, opens out')],
    impact: [tx('ኃይለኛ', 'Impact'), tx('ዝላይ ከመንቀጥቀጥ ጋር', 'Punch with a camera shake')],
  });
  const zoomName = (st) => (ZOOM_NAMES_NOW()[st] || ZOOM_NAMES_NOW().push)[0];
  const ZOOM_LEN = { push: 2, punch: 1.2, creep: 3, bounce: 1.6, pulse: 0.6, reveal: 1.5, impact: 1.2 };
  function zoomLast() {
    let z = {};
    try { z = (typeof loadSettings === 'function' && loadSettings().zoomLast) || {}; } catch (e) {}
    return {
      style: E.ZOOM_STYLES[z.style] ? z.style : E.ZOOM_DEFAULT.style,
      amt: Number(z.amt) >= 1.05 && Number(z.amt) <= 1.6 ? Number(z.amt) : E.ZOOM_DEFAULT.amt,
      speed: E.ZOOM_SPEED[z.speed] ? z.speed : E.ZOOM_DEFAULT.speed,
    };
  }
  function rememberZoom(o) {
    try { if (typeof saveSettings === 'function') saveSettings({ zoomLast: { style: o.style, amt: o.amt, speed: o.speed } }); } catch (e) {}
  }
  // a zoom that does not run into the next one; null when there is no room
  function zoomItem(at, props) {
    const d0 = total();
    const look = Object.assign(zoomLast(), props || {});
    let start = Math.max(0, Math.min(Number(at) || 0, d0 - 0.3));
    // past every zoom that is already there (one after the other, never on top)
    for (let hit = 1; hit;) {
      hit = zm.find((o) => start >= o.start - 1e-6 && start < o.start + E.ovLen(o) - 1e-6);
      if (hit) start = hit.start + E.ovLen(hit);
    }
    const next = zm.filter((o) => o.start > start + 1e-6).sort((a, b) => a.start - b.start)[0];
    let len = props && props.len ? props.len : ZOOM_LEN[look.style] || 1.6;
    len = Math.min(len, d0 - start, next ? next.start - start : Infinity);
    if (!(len >= 0.3)) return null;
    return { id: newId(), start: Math.round(start * 1000) / 1000, in: 0, out: Math.round(len * 1000) / 1000,
      style: look.style, amt: look.amt, speed: look.speed, fx: look.fx == null ? 0.5 : look.fx, fy: look.fy == null ? 0.5 : look.fy };
  }
  function addZoom(at, props) {
    if (at == null) at = time();
    // already a zoom there: open it (change its style in ⚙) instead of adding one elsewhere
    const there = zm.find((o) => at >= o.start - 0.3 && at < o.start + E.ovLen(o));
    if (there) {
      sel = there.id; after(); ST.showTab('clip');
      hint.textContent = tx('እዚህ ዙም አለ — በ⚙ ይቀይሩት', 'There is a zoom here already — change it in ⚙');
      setTimeout(() => { hint.textContent = ''; }, 2500);
      return there;
    }
    const it = zoomItem(at, props);
    if (!it) { hint.textContent = tx('እዚህ ለዙም ቦታ የለም', 'No room for a zoom here'); setTimeout(() => { hint.textContent = ''; }, 2500); return null; }
    change('add zoom', () => { zm = zm.concat([it]); });
    sel = it.id; after(); ST.showTab('clip');
    if (!props || props.fx == null) zoomToFace(it.id);       // 1.95.27: to the face, by itself
    return it;
  }
  // the moments worth a zoom (★ words, numbers, money — core.js), in edit
  // time after `cuts` (✨ Make it pro cuts first), none where a zoom is
  function zoomMoments(cuts) {
    if (typeof findZoomMoments !== 'function') return [];
    const cues = (typeof reviewCues !== 'undefined' && reviewCues) || [];
    const at = (t) => (cuts && cuts.length && typeof cutTime === 'function' ? cutTime(t, cuts) : t);
    return findZoomMoments(cues, { auto: true, minGap: 3 }).map((m) => ({ t: at(Math.max(0, m.word - 0.05)), end: at(m.end), star: m.star }))
      .filter((m) => !zm.some((o) => m.t >= o.start - 0.5 && m.t < o.start + E.ovLen(o) + 0.5));
  }
  // where zooms would go now: those words, and where the picture stands still
  // for long (a full-screen B-roll covers a zoom: none under it)
  function planNow(moments, len) {
    const busy = zm.map((o) => [o.start, E.ovEnd(o)]).concat(ovl.filter((o) => ['full', 'whole', 'blur'].indexOf(E.ovLook(o).layout) >= 0).map((o) => [o.start, E.ovEnd(o)]));
    const LL = L(), still = [];
    LL.forEach((c, i) => { const a = LL[i - 1]; if (a && (a.m !== c.m || pic(a).m !== pic(c).m || (a.scale || 1) !== (c.scale || 1))) still.push(c.s); });
    return E.planZooms(moments, len, busy, still);
  }
  function zoomPlan(cuts) {
    const len = total() - (cuts || []).reduce((n, r) => n + r.end - r.start, 0);
    return planNow(zoomMoments(cuts), len);
  }
  function autoZooms(moments) {
    let faces = 0;
    const add = planNow(moments, total()).map((z) => {
      const it = zoomItem(z.start, { style: z.style, amt: z.amt, len: z.len, speed: 'normal' });
      if (!it || Math.abs(it.start - z.start) > 0.01) return null;
      const q = clipAt(it.start + Math.min(0.4, it.out / 2)), f = q && keepMouth(q.c, q.s, faceSpot(q.c, q.s), it.amt);
      if (f) faces++;
      return Object.assign(it, f ? Object.assign({ face: 1 }, f) : {});
    }).filter(Boolean);
    zm = zm.concat(add).sort((a, b) => a.start - b.start);
    return { n: add.length, faces };
  }
  function renderZoomInspector(o) {
    const setZ = (props, label) => {
      change(label || 'zoom', () => { zm = zm.map((x) => (x.id === o.id ? Object.assign({}, x, props) : x)); });
      const cur = zm.find((x) => x.id === o.id);
      if (cur) rememberZoom(cur);
    };
    const now = zm.find((x) => x.id === o.id) || o;
    clipPane.appendChild(el('div', 'ed-cname', '🔍 ' + tx('ዙም', 'Zoom') + ' · ' + zoomName(now.style) + ' · ' + S.fmtClock(E.ovLen(now), true)));
    clipPane.appendChild(el('div', 'ed-sec', tx('ስታይል', 'Style')));
    const grid = el('div', 'zm-grid');
    Object.keys(E.ZOOM_STYLES).forEach((st) => {
      const b = btn('zm-card' + (now.style === st ? ' on' : ''), '', ZOOM_NAMES_NOW()[st][1], () => setZ({ style: st }));
      const demo = el('span', 'zm-demo');
      const pic = el('span', 'zm-pic zm-a-' + st);
      pic.appendChild(el('i', 'zm-face'));
      demo.appendChild(pic);
      b.appendChild(demo);
      b.appendChild(el('b', '', ZOOM_NAMES_NOW()[st][0]));
      b.appendChild(el('span', '', ZOOM_NAMES_NOW()[st][1]));
      grid.appendChild(b);
    });
    clipPane.appendChild(grid);
    clipPane.appendChild(el('div', 'ed-sec', tx('ጥንካሬ', 'Strength')));
    const amts = el('div', 'st-seg zm-seg');
    [[1.1, '110%'], [1.2, '120%'], [1.35, '135%'], [1.5, '150%']].forEach(([v, t]) => {
      amts.appendChild(btn(Math.abs((Number(now.amt) || 1.2) - v) < 0.001 ? 'on' : '', t, '', () => setZ({ amt: v })));
    });
    clipPane.appendChild(amts);
    const row = el('div', 'ed-row');
    row.appendChild(el('span', 'ed-lab', tx('በትክክል', 'Exact')));
    const r = el('input'); r.type = 'range'; r.min = 1.05; r.max = 1.6; r.step = 0.01; r.value = Number(now.amt) || 1.2;
    const val = el('span', 'ed-val', Math.round(r.value * 100) + '%');
    let started = false;
    r.addEventListener('input', () => {
      if (!started) { pushReviewUndo('zoom'); started = true; }
      zm = zm.map((x) => (x.id === o.id ? Object.assign({}, x, { amt: Number(r.value) }) : x));
      val.textContent = Math.round(r.value * 100) + '%';
      frame();
    });
    r.addEventListener('change', () => { started = false; rememberZoom(zm.find((x) => x.id === o.id) || o); ST.saveSoon(); drawSoon(); renderInspector(); });
    row.appendChild(r); row.appendChild(val);
    clipPane.appendChild(row);
    clipPane.appendChild(el('div', 'ed-sec', tx('ፍጥነት', 'Speed')));
    const sp = el('div', 'st-seg zm-seg');
    [['slow', tx('ቀስ', 'Slow')], ['normal', tx('መደበኛ', 'Normal')], ['fast', tx('ፈጣን', 'Fast')]].forEach(([v, t]) => {
      sp.appendChild(btn((now.speed || 'normal') === v ? 'on' : '', t, '', () => setZ({ speed: v })));
    });
    clipPane.appendChild(sp);
    clipPane.appendChild(el('div', 'ed-sec', tx('ወደ የት', 'Focus')));
    const fwrap = el('div', 'zm-focus-wrap');
    const fg = el('div', 'zm-focus');
    [0.25, 0.5, 0.75].forEach((fy) => [0.25, 0.5, 0.75].forEach((fx) => {
      const on = Math.abs((now.fx == null ? 0.5 : now.fx) - fx) < 0.01 && Math.abs((now.fy == null ? 0.5 : now.fy) - fy) < 0.01;
      fg.appendChild(btn('zm-dot' + (on ? ' on' : ''), '', '', () => setZ({ fx, fy, face: 0 })));
    }));
    fwrap.appendChild(fg);
    const bf = btn('st-btn', '🎯 ' + tx('ወደ ፊቱ', 'The face'), tx('የተናጋሪውን ፊት ፈልጎ ወደዚያ ይቀርባል', 'Finds the speaker’s face and zooms to it'), async () => {
      bf.textContent = '⏳'; bf.disabled = true;
      if (!await zoomToFace(o.id, (f) => setZ(f))) { hint.textContent = tx('እዚህ ፊት አልተገኘም', 'No face found here'); setTimeout(() => { hint.textContent = ''; }, 2500); renderInspector(); }
    });
    fwrap.appendChild(bf);
    fwrap.appendChild(el('div', 'st-note', tx('ዙሙ ወደ የትኛው የቪዲዮ ክፍል እንደሚቀርብ — ለምሳሌ ፊት።', 'Which part of the picture it zooms to — a face, for example.')));
    clipPane.appendChild(fwrap);
    const acts = el('div', 'st-row zm-acts');
    sfxRow(now.sfx, (v) => setZ({ sfx: v }));
    acts.appendChild(btn('st-btn primary', '▶ ' + tx('አሳይ', 'Preview'), '', () => {
      const z = zm.find((x) => x.id === o.id) || o;
      seek(Math.max(0, z.start - 0.5));
      play();
      const end = z.start + E.ovLen(z) + 0.6;
      const stop = () => { if (time() >= end) pause(); else if (playing) requestAnimationFrame(stop); };
      requestAnimationFrame(stop);
    }));
    acts.appendChild(btn('st-btn', tx('ለሁሉም ዙሞች', 'Apply to all zooms'), '', () => {
      const z = zm.find((x) => x.id === o.id) || o;
      change('zoom all', () => { zm = zm.map((x) => Object.assign({}, x, { style: z.style, amt: z.amt, speed: z.speed })); });
    }));
    acts.appendChild(btn('st-btn', '🗑 ' + tx('ሰርዝ', 'Delete'), '', () => deleteSel()));
    clipPane.appendChild(acts);
    clipPane.appendChild(el('div', 'st-note', tx('በጊዜ መስመሩ ላይ ዙሙን ይጎትቱ፣ ጫፎቹን ያራዝሙ።', 'Drag the zoom on the timeline; drag its ends to make it longer or shorter.')));
  }
  // ⧓ a dissolve on the cut nearest the playhead (then choose the kind in ⚙)
  function addTransition() {
    const LL = L();
    if (LL.length < 2) { hint.textContent = tx('መጀመሪያ ይቁረጡ (S) ወይም ሌላ ክሊፕ ያስገቡ', 'Split (S) or add another clip first'); setTimeout(() => { hint.textContent = ''; }, 2500); return; }
    const t = time();
    let best = 1;
    for (let i = 2; i < LL.length; i++) if (Math.abs(LL[i].s - t) < Math.abs(LL[best].s - t)) best = i;
    const id = clips[best].id;
    if (!clips[best].tr) change('transition', () => { clips = clips.map((c) => (c.id === id ? Object.assign({}, c, { tr: { type: 'fade', d: 0.5 } }) : c)); });
    sel = id; after(); ST.showTab('clip');
    seek(Math.max(0, LL[best].s - 0.6));
  }
  function addText(preset) {
    const at = Math.min(time(), Math.max(0, total() - 0.5));
    const id = newId();
    const it = { id, preset, start: Math.round(at * 1000) / 1000, in: 0, out: preset === 'lower' ? 4 : 3, font: 'sans',
      text: preset === 'lower' ? tx('ስም', 'Name') : tx('ጽሑፍዎን እዚህ ይጻፉ', 'Your text'), sub: preset === 'lower' ? tx('ማዕረግ', 'Title') : '' };
    if (preset === 'title') it.font = 'menbere';
    change('add text', () => { txt = txt.concat([it]); });
    sel = id; after(); ST.showTab('clip');
    setTimeout(() => { const ta = clipPane.querySelector('textarea'); if (ta) { ta.focus(); ta.select(); } }, 30);
    if (preset !== 'lower') offFaceText(it);
  }
  // 1.95.41: a Title / Plain / On a box text (in the middle) keeps off the
  // face too, as a template does (1.95.34) - a title sat on a selfie's eyes
  async function offFaceText(it) {
    const q = clipAt(it.start + 0.2);
    if (!q) return;
    const pc = pic(q.c), m = media[pc.m], s = q.s + (pc.in - q.c.in);
    if (!m || !m.video || m.image) return;
    try { await lookAt(pc.m, [s]); } catch (e) {}
    const list = m.faces && m.faces.list && m.faces.list.length ? m.faces.list : m.lk && m.lk.f;
    const f = E.faceNear(list, s, s), now = txt.find((x) => x.id === it.id);
    if (!f || !now || Number(now.y)) return;                // (moved by hand meanwhile)
    const { w: W, h: H } = E.canvasSize(fmt);
    const on = (k) => E.faceOn(m, pc, W, H, s, { cx: f.cx, cy: f.cy + (k + 0.08) * f.fh, fh: f.fh });
    const a = on(-0.5), b = on(0.5);
    if (!a || !b) return;
    const hh = (E.textSize(now, H) * 1.25 * Math.max(1, String(now.text || '').split('\n').length)) / H;
    const dy = E.titleShift({ top: 0.5 - hh / 2, bot: 0.5 + hh / 2 }, { top: a.fy, bot: b.fy });
    if (!dy) return;
    txt = txt.map((x) => (x.id === it.id ? Object.assign({}, x, { y: Math.round(dy * 1000) / 1000 }) : x));
    frame(); drawSoon(); ST.saveSoon();
    // (not while the text is being typed: the box would lose the typing)
    if (sel === it.id && !(document.activeElement && clipPane.contains(document.activeElement))) renderInspector();
  }
  const lanes = el('div', 'ed-lanes');
  const labels = el('div', 'ed-labels');
  const cwrap = el('div', 'tl-canvas-wrap ed-cwrap');
  const canvas = el('canvas');
  cwrap.appendChild(canvas);
  lanes.appendChild(labels); lanes.appendChild(cwrap);
  lanes.addEventListener('scroll', () => drawSoon(), { passive: true });     // 1.95.15: the ruler on top
  // 1.94.61 (E1b): the bar above the timeline drags it taller / shorter, like
  // CapCut's - more picture or more tracks; remembered. Tracks beyond it scroll.
  const grip = el('div', 'ed-tlgrip');
  grip.title = tx('ጊዜ መስመሩን ለማሳደግ / ለማሳነስ ይጎትቱ (ሁለቴ ጠቅ፦ ወደ ነበረበት)', 'Drag to make the timeline taller / shorter (double-click: back to normal)');
  const TLH_KEY = 'amh_tl_h';
  const applyTlH = (h) => { lanes.style.maxHeight = h ? Math.round(h) + 'px' : ''; lanes.classList.toggle('ed-lanes-cut', !!h); };
  try { const h0 = Number(localStorage.getItem(TLH_KEY)); if (h0 >= 90) applyTlH(h0); } catch (e) {}
  grip.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const y0 = e.clientY, h0 = lanes.getBoundingClientRect().height;
    const mm = (ev) => {
      const h = Math.max(90, Math.min(Math.max(90, window.innerHeight - 220), h0 - (ev.clientY - y0)));
      applyTlH(h >= LH - 2 ? 0 : h);         // as tall as all the tracks: no limit (no scroll bar)
      drawSoon();
    };
    const mu = () => {
      document.removeEventListener('mousemove', mm); document.removeEventListener('mouseup', mu);
      try { const h = parseFloat(lanes.style.maxHeight) || 0; if (h) localStorage.setItem(TLH_KEY, String(h)); else localStorage.removeItem(TLH_KEY); } catch (x) {}
    };
    document.addEventListener('mousemove', mm); document.addEventListener('mouseup', mu);
  });
  grip.addEventListener('dblclick', () => { applyTlH(0); try { localStorage.removeItem(TLH_KEY); } catch (e) {} drawSoon(); });
  tl.appendChild(grip);
  tl.appendChild(tbar); tl.appendChild(lanes);
  review.appendChild(tl);
  const ctx = canvas.getContext ? canvas.getContext('2d') : null;
  // 🎚 tracks (1.68): as many text (T1, T2…), picture (V2, V3… over V1, the
  // main track) and sound (A1, A2…) tracks as the edit needs. An item's track
  // is its `row` (0 = T1 / V2 / A1); a higher track is drawn above a lower one
  // (in the picture too). trk = { tx, ov, au: [{ hide | mute, lock }] }.
  // 1.94.97: taller tracks, like a real editor (were 20/28/26/28/18/48/28)
  const RULER = 26, CAP = 32, TXT = 30, OVL = 34, ZM = 20, MAIN = 64, MUS = 38, GAP = 6, RG = 4;
  let capTop = 0, txTop = 0, ovTop = 0, zmTop = 0, mainTop = 0, musTop = 0, LH = 240, NT = 1, NO = 1, NA = 1, ZMON = true;
  const rowOf = (it) => Math.max(0, Math.floor(Number(it && it.row) || 0));
  const KIND_LIST = { tx: () => txt, ov: () => ovl, au: () => mus };
  const tkOf = (kind, r) => ((trk[kind] || [])[r]) || {};
  const rowHidden = (kind, r) => !!(tkOf(kind, r).hide || tkOf(kind, r).mute);
  const rowLocked = (kind, r) => !!tkOf(kind, r).lock;
  function relayout() {
    const n = (kind) => Math.max(1, (trk[kind] || []).length, KIND_LIST[kind]().reduce((m, it) => Math.max(m, rowOf(it) + 1), 0));
    NT = n('tx'); NO = n('ov'); NA = n('au');
    // 1.94.5 Simple: an empty text / picture / zoom row is not shown (7 rows
    // for a beginner who uses 3); it comes back as soon as something is on it
    const simple = document.documentElement.classList.contains('amh-simple');
    if (simple && !txt.length) NT = 0;
    if (simple && !ovl.length) NO = 0;
    ZMON = !(simple && !zm.length);
    capTop = RULER + 4;
    txTop = capTop + CAP + GAP;
    ovTop = txTop + (NT ? NT * (TXT + RG) - RG + GAP : 0);
    zmTop = ovTop + (NO ? NO * (OVL + RG) - RG + GAP : 0);
    mainTop = zmTop + (ZMON ? ZM + GAP : 0);
    musTop = mainTop + MAIN + GAP;
    LH = musTop + NA * (MUS + RG) - RG + 8;
  }
  const txY = (r) => txTop + (NT - 1 - r) * (TXT + RG);
  const ovY = (r) => ovTop + (NO - 1 - r) * (OVL + RG);
  const muY = (r) => musTop + r * (MUS + RG);
  // which track a height is on: { kind, row } (or null between tracks)
  function laneAt(y) {
    for (let r = 0; r < NT; r++) if (y >= txY(r) && y <= txY(r) + TXT) return { kind: 'tx', row: r };
    for (let r = 0; r < NO; r++) if (y >= ovY(r) && y <= ovY(r) + OVL) return { kind: 'ov', row: r };
    for (let r = 0; r < NA; r++) if (y >= muY(r) && y <= muY(r) + MUS) return { kind: 'au', row: r };
    return null;
  }
  // every item on a track; one on top of another goes to the next free track
  function packRows(list, kind) {
    const placed = [];
    const free = (it, r) => !placed.some((o) => rowOf(o) === r && it.start < E.ovEnd(o) - 1e-6 && o.start < E.ovEnd(it) - 1e-6);
    list.slice().sort((a, b) => a.start - b.start).forEach((it) => {
      let r = it.row == null ? -1 : rowOf(it);
      if (r < 0 || !free(it, r) || rowLocked(kind, r) && it.row == null) {
        r = 0;
        while (!free(it, r) || (rowLocked(kind, r) && it.row !== r)) r++;
      }
      it.row = r;
      placed.push(it);
    });
  }
  function packAll() { packRows(txt, 'tx'); packRows(ovl, 'ov'); packRows(mus, 'au'); }
  relayout();
  let view = { start: 0, pps: 50 };
  let fitted = false, fitV = null, fitT = 0, fitW = 0;
  // 1.94.64 (E3): kept, not read each frame (the follow + draw read forced a layout: 3 ms a frame)
  let CWW = 0;
  try { new ResizeObserver(() => { CWW = cwrap.clientWidth; drawSoon(); }).observe(cwrap); } catch (e) {}
  const width = () => Math.max(50, CWW || (CWW = cwrap.clientWidth) || 600);
  let drag = null, hover = null;
  let pending = 0;
  function drawSoon() { if (!pending) pending = requestAnimationFrame(() => { pending = 0; draw(); }); }
  function tick(follow) {
    const t = time();
    syncSfx(t);
    syncCam(t);
    if ((L()[cur] || {}).rf) posMain(t);
    syncBg();
    syncClipVol();
    syncClean();
    watchLag();
    syncTrans(t);
    syncZoom(t);
    syncOverlays(t);
    syncTexts(t);
    syncTemplates(t);
    syncMusic(t);
    if (window.__amhSubsTick) window.__amhSubsTick(t);   // the caption style, live (studio_subs.js)
    tNow.textContent = S.fmtClock(t, true);
    const tt = ' / ' + S.fmtClock(total());
    if (tTot.textContent !== tt) tTot.textContent = tt;
    if (follow) view = S.follow(view, t, total(), width());
    if (playing && follow) drawPlay(); else draw();      // 1.94.64: a playback frame pastes the kept timeline
  }
  // the track headers: name, 👁 hide / 🔇 mute, 🔒 lock, ＋ a track, ✕ an empty one
  let labelSig = '';
  function setTrk(kind, r, props) {
    const a = (trk[kind] || []).slice();
    while (a.length <= r) a.push({});
    a[r] = Object.assign({}, a[r], props);
    change('track', () => { trk = Object.assign({}, trk, { [kind]: a }); });
  }
  function renderLabels() {
    const sig = [NT, NO, NA, JSON.stringify(trk), typeof AMH_LANG !== 'undefined' ? AMH_LANG : ''].join('|');
    if (sig === labelSig) return;
    labelSig = sig;
    labels.textContent = '';
    const lab = (h, kind, r, name, extra, k2) => {
      const d = el('div', 'ed-trk ed-trk-' + (kind || k2 || 'ruler'));   // 1.94.97: a coloured edge per kind
      d.style.height = h + 'px';
      d.appendChild(el('span', 'ed-trk-n', name));
      if (kind) {
        const hid = rowHidden(kind, r), lk = rowLocked(kind, r);
        const eye = btn('ed-trk-b' + (hid ? ' on' : ''), kind === 'au' ? (hid ? '🔇' : '🔊') : (hid ? '⊘' : '👁'), kind === 'au' ? tx('ድምፅ አጥፋ / አብራ', 'Mute / unmute') : tx('ደብቅ / አሳይ', 'Hide / show'),
          () => setTrk(kind, r, kind === 'au' ? { mute: !hid } : { hide: !hid }));
        const lock = btn('ed-trk-b' + (lk ? ' on' : ''), lk ? '🔒' : '🔓', tx('ቆልፍ / ክፈት', 'Lock / unlock'), () => setTrk(kind, r, { lock: !lk }));
        d.appendChild(eye); d.appendChild(lock);
        const empty = !KIND_LIST[kind]().some((it) => rowOf(it) === r);
        const n = kind === 'tx' ? NT : kind === 'ov' ? NO : NA;
        if (empty && r === n - 1 && r > 0) d.appendChild(btn('ed-trk-b', '✕', tx('ባዶውን ትራክ አስወግድ', 'Remove this empty track'), () => {
          change('track', () => { trk = Object.assign({}, trk, { [kind]: (trk[kind] || []).slice(0, r) }); });
        }));
      }
      if (extra) d.appendChild(extra);
      labels.appendChild(d);
    };
    const add = (kind) => btn('ed-trk-b ed-trk-add', '＋', tx('ትራክ ጨምር', 'Add a track'), () => {
      const n = kind === 'tx' ? NT : kind === 'ov' ? NO : NA;
      const a = (trk[kind] || []).slice();
      while (a.length < n + 1) a.push({});
      change('track', () => { trk = Object.assign({}, trk, { [kind]: a }); });
    });
    lab(RULER + 4, null, 0, '');
    lab(CAP + GAP, null, 0, '💬 ' + tx('ካፕሽን', 'Captions'), null, 'cap');
    for (let r = NT - 1; r >= 0; r--) lab(TXT + (r === 0 ? GAP : RG), 'tx', r, 'T' + (r + 1), r === NT - 1 ? add('tx') : null);
    for (let r = NO - 1; r >= 0; r--) lab(OVL + (r === 0 ? GAP : RG), 'ov', r, 'V' + (r + 2), r === NO - 1 ? add('ov') : null);
    if (ZMON) lab(ZM + GAP, null, 0, '🔍 ' + tx('ዙም', 'Zoom'), null, 'zm');
    lab(MAIN + GAP, null, 0, '🎬 V1 ' + tx('ዋና', 'Main'), null, 'main');
    for (let r = 0; r < NA; r++) lab(MUS + RG, 'au', r, '♪ A' + (r + 1), r === NA - 1 ? add('au') : null);
  }
  // 1.94.64 (E3): the timeline kept as a picture during playback (see drawPlay)
  const base = document.createElement('canvas');
  const bctx = base.getContext ? base.getContext('2d') : null;
  let baseKey = '';
  const drawKey = (w) => [view.start, view.pps, w, LH, canvas.width, canvas.height].join('|');
  let RFONT = '';
  // 1.95.74: the timeline's letters in the page's own Ethiopic face (it drew
  // Amharic in whatever old font the PC has); drawn again once it is loaded
  const UIF = '"AMH Ethiopic", "Segoe UI", system-ui, sans-serif';
  try { Promise.all(['400', '700'].map((w) => document.fonts.load(w + ' 12px "AMH Ethiopic"', 'ሀ'))).then(() => drawSoon(), () => {}); } catch (e) {}
  function draw() {
    if (!ctx || !review.classList.contains('show')) return;
    if (review.classList.contains('st-finish')) return;   // (behind the finish page)
    if (calm) { drawStrip(); return; }                   // (the timeline is folded away)
    relayout();
    renderLabels();
    if (cwrap.style.height !== LH + 'px') cwrap.style.height = LH + 'px';
    const w = width(), h = LH, dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    }
    // 1.95.15: while the whole edit is on show (nobody zoomed or scrolled), it
    // stays on show as clips arrive (a multi-drop, photos) or the window grows
    const T = total(), all = fitV && view.start === fitV.start && view.pps === fitV.pps;
    // (and on opening, the main track is on show - in a short window it was
    // below the empty text / picture tracks)
    if (clips.length && !fitted) {
      const bottom = Math.min(LH, musTop + MUS + 4), room = lanes.clientHeight;
      if (room && bottom > room) lanes.scrollTop = Math.max(0, Math.min(bottom - room, mainTop - RULER - 2));
    }
    if (clips.length && (!fitted || (all && !drag && (T > fitT + 0.01 || w !== fitW)))) { view = S.fitView(T, w); fitted = true; fitT = T; fitW = w; fitV = null; }
    view = S.clampView(view, T, w);
    if (fitted && !fitV) fitV = { start: view.start, pps: view.pps };
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#0d1311'; ctx.fillRect(0, 0, w, h);
    // each track's own band (1.94.97: every track, with a hairline under it)
    const band = (y, hh) => { ctx.fillStyle = '#131b18'; ctx.fillRect(0, y, w, hh); ctx.fillStyle = '#1b2521'; ctx.fillRect(0, y + hh + 1, w, 1); };
    band(capTop, CAP);
    for (let r = 0; r < NT; r++) band(txY(r), TXT);
    for (let r = 0; r < NO; r++) band(ovY(r), OVL);
    if (ZMON) band(zmTop, ZM);
    band(mainTop, MAIN);
    for (let r = 0; r < NA; r++) band(muY(r), MUS);
    // the ruler: big ticks with the time, small ticks between them (1.94.97)
    ctx.fillStyle = '#18211d'; ctx.fillRect(0, 0, w, RULER);
    ctx.fillStyle = '#26332e'; ctx.fillRect(0, RULER - 1, w, 1);
    ctx.font = '600 10px ' + UIF; ctx.textBaseline = 'middle';
    const tk = S.ticks(view, w);
    const stepX = tk.length > 1 ? tk[1].x - tk[0].x : 0;
    const subN = stepX >= 100 ? 10 : stepX >= 50 ? 5 : 2;
    if (stepX > 0) {
      ctx.fillStyle = '#34443d';
      for (let x = (tk[0].x - stepX) ; x < w + stepX; x += stepX) {
        for (let j = 1; j < subN; j++) {
          const xx = Math.round(x + stepX * j / subN);
          if (xx >= 0 && xx <= w) ctx.fillRect(xx, RULER - (j * 2 === subN ? 7 : 4), 1, j * 2 === subN ? 7 : 4);
        }
      }
    }
    tk.forEach((k) => {
      ctx.fillStyle = '#4b5d55'; ctx.fillRect(Math.round(k.x), RULER - 11, 1, 11);
      ctx.fillStyle = '#9fb2a8'; ctx.fillText(k.label, k.x + 4, RULER / 2 - 2);
    });
    // a clip's body: rounded corners (1.94.97)
    const rr = (x, y, ww, hh, r) => { ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(x, y, ww, hh, r); else ctx.rect(x, y, ww, hh); };
    // the selected clip's trim handles: a white bracket at each end (1.94.97)
    const grips = (x0, x1, y, hh) => {
      if (x1 - x0 < 22) return;
      ctx.fillStyle = '#ffffff';
      rr(x0 + 1, y, 6, hh, [4, 0, 0, 4]); ctx.fill();
      rr(x1 - 7, y, 6, hh, [0, 4, 4, 0]); ctx.fill();
      ctx.fillStyle = 'rgba(0,0,0,.6)';
      ctx.fillRect(x0 + 3.5, y + hh / 2 - 5, 1, 10); ctx.fillRect(x1 - 4.5, y + hh / 2 - 5, 1, 10);
    };
    // 🎬 the main track: one block per clip with its file's sound wave
    const LL = L();
    LL.forEach((c) => {
      const x0 = S.timeToX(c.s, view), x1 = S.timeToX(c.e, view);
      if (x1 < 0 || x0 > w) return;
      const isSel = isPicked(c.id);
      ctx.fillStyle = isSel ? '#2a5f86' : '#1f4b6b';
      rr(x0 + 1, mainTop, Math.max(2, x1 - x0 - 2), MAIN, 5); ctx.fill();
      // 🎞 the clip's pictures, one tile after another, each the frame at its own time
      const pc = pic(c);                                    // 🎥 the camera on show
      const sp0 = STRIPS[pc.m];
      const sp = sp0 && sp0.img && media[pc.m] && sp0.path === media[pc.m].path ? sp0 : null;
      if (sp) {
        ctx.save(); rr(x0 + 1, mainTop, Math.max(2, x1 - x0 - 2), MAIN, 5); ctx.clip();
        const dh = MAIN, dw = sp.fw * dh / sp.fh, k0 = E.speedOf(c);
        const first = Math.max(x0 + 1, Math.floor((0 - x0) / dw) * dw + x0);
        for (let x = first; x < Math.min(w, x1); x += dw) {
          const srcT = pc.in + (S.xToTime(x + dw / 2, view) - c.s) * k0;
          const k = E.stripTile(c.revOf ? (c.out - (srcT - c.in)) : srcT, sp.step, sp.n);
          ctx.drawImage(sp.img, (k % sp.cols) * sp.fw, Math.floor(k / sp.cols) * sp.fh, sp.fw, sp.fh, x, mainTop, dw, dh);
        }
        ctx.fillStyle = isSel ? 'rgba(42,95,134,.35)' : 'rgba(10,20,28,.30)';
        ctx.fillRect(x0 + 1, mainTop, Math.max(2, x1 - x0 - 2), MAIN);
        ctx.fillStyle = 'rgba(0,0,0,.45)';                     // the wave and the name stay readable on any picture
        ctx.fillRect(x0 + 1, mainTop + MAIN - 16, Math.max(2, x1 - x0 - 2), 16);
        ctx.fillRect(x0 + 1, mainTop, Math.max(2, x1 - x0 - 2), 16);
        ctx.restore();
      }
      const p = PEAKS[c.m];
      if (p) {
        ctx.fillStyle = sp ? 'rgba(170,225,245,.85)' : 'rgba(160,210,230,.45)';
        const bot = mainTop + MAIN - 3;
        for (let x = Math.max(0, Math.floor(x0) + 2); x < Math.min(w, x1 - 2); x++) {
          const k0 = E.speedOf(c);
          const sa = c.in + (S.xToTime(x, view) - c.s) * k0, sb = c.in + (S.xToTime(x + 1, view) - c.s) * k0;
          let mx = 0;
          for (let k = Math.floor(sa * 50); k < Math.max(Math.floor(sa * 50) + 1, Math.floor(sb * 50)) && k < p.length; k++) if (p[k] > mx) mx = p[k];
          const hh = Math.max(1, mx / 100 * (sp ? 13 : MAIN - 22));
          ctx.fillRect(x, bot - hh, 1, hh);
        }
      }
      const camN = camNo(c);
      ctx.strokeStyle = isSel ? '#ffffff' : camN > 1 ? CAMCOL[(camN - 2) % CAMCOL.length] : '#3d7fb0';
      ctx.lineWidth = isSel ? 2 : 1;
      rr(x0 + 1.5, mainTop + 0.5, Math.max(2, x1 - x0 - 3), MAIN - 1, 5); ctx.stroke();
      if (isSel) grips(x0, x1, mainTop, MAIN);
      offMark(x0, x1, mainTop, MAIN, OFFLINE[c.m] ? c.m : pc.m);
      const edgeHot = hover && hover.lane === 'main' && hover.id === c.id && hover.edge !== 'body';
      if (edgeHot) { ctx.fillStyle = '#ffffff'; ctx.fillRect(hover.edge === 'in' ? x0 + 1 : x1 - 4, mainTop, 3, MAIN); }
      if (x1 - x0 > 30) {
        ctx.save(); ctx.beginPath(); ctx.rect(x0 + 6, mainTop, x1 - x0 - 12, MAIN); ctx.clip();
        ctx.fillStyle = '#e6f2fa'; ctx.font = '600 11px ' + UIF;
        ctx.fillText((camN ? '🎥 ' + camN + '  ' : '') + (c.ramp ? '🎢 ' : '') + (c.revOf ? '⏪ ' : '') + (media[c.m] && media[c.m].made === 'freeze' ? '⏸ ' + tx('የቆመ ፍሬም', 'Frozen frame') : (media[pc.m] ? media[pc.m].name : '')) + '  ·  ' + S.fmtClock(c.e - c.s, true) + (E.speedOf(c) !== 1 ? '  ·  ' + E.speedOf(c) + '×' : '') + (E.colorOn(c.col) ? '  ·  🎨' : ''), x0 + 7, mainTop + 11);
        ctx.restore();
      }
    });
    // ⧓ transitions: a bow tie over the cut, as wide as the transition
    LL.forEach((c, i) => {
      const d = E.trDur(clips, i);
      if (!d) return;
      const xc = S.timeToX(c.s, view), hw = Math.max(5, d / 2 * view.pps);
      if (xc + hw < 0 || xc - hw > w) return;
      ctx.fillStyle = isPicked(c.id) ? 'rgba(255,214,10,.35)' : 'rgba(255,255,255,.22)';
      ctx.beginPath(); ctx.moveTo(xc - hw, mainTop + 14); ctx.lineTo(xc + hw, mainTop + MAIN); ctx.lineTo(xc + hw, mainTop + 14); ctx.lineTo(xc - hw, mainTop + MAIN); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 1;
      ctx.strokeRect(xc - hw + 0.5, mainTop + 14.5, hw * 2 - 1, MAIN - 15);
    });
    // T text
    txt.forEach((it) => {
      const x0 = S.timeToX(it.start, view), x1 = S.timeToX(it.start + E.ovLen(it), view);
      if (x1 < 0 || x0 > w) return;
      const txTop = txY(rowOf(it));
      ctx.globalAlpha = rowHidden('tx', rowOf(it)) ? 0.35 : 1;
      const isSel = isPicked(it.id);
      ctx.fillStyle = isSel ? '#8a6428' : '#6b4b1f';
      rr(x0 + 1, txTop, Math.max(2, x1 - x0 - 2), TXT, 4); ctx.fill();
      ctx.strokeStyle = isSel ? '#ffffff' : '#c08a3d';
      ctx.lineWidth = isSel ? 2 : 1;
      rr(x0 + 1.5, txTop + 0.5, Math.max(2, x1 - x0 - 3), TXT - 1, 4); ctx.stroke();
      if (isSel) grips(x0, x1, txTop, TXT);
      if (hover && hover.lane === 'tx' && hover.id === it.id && hover.edge !== 'body') { ctx.fillStyle = '#fff'; ctx.fillRect(hover.edge === 'in' ? x0 + 1 : x1 - 4, txTop, 3, TXT); }
      if (x1 - x0 > 20) {
        ctx.save(); ctx.beginPath(); ctx.rect(x0 + 5, txTop, x1 - x0 - 10, TXT); ctx.clip();
        ctx.fillStyle = '#fff3df'; ctx.font = '600 11px ' + "'AC sans', 'Abyssinica SIL', serif";
        ctx.fillText('T  ' + String(it.text || '').replace(/\n/g, ' '), x0 + 6, txTop + TXT / 2);
        ctx.restore();
      }
      ctx.globalAlpha = 1;
    });
    // 🔍 zooms
    zm.forEach((o) => {
      const x0 = S.timeToX(o.start, view), x1 = S.timeToX(o.start + E.ovLen(o), view);
      if (x1 < 0 || x0 > w) return;
      const isSel = isPicked(o.id);
      ctx.fillStyle = isSel ? '#1f7a8c' : '#155766';
      rr(x0 + 1, zmTop, Math.max(2, x1 - x0 - 2), ZM, 4); ctx.fill();
      ctx.strokeStyle = isSel ? '#ffffff' : '#3fb6cc';
      ctx.lineWidth = isSel ? 2 : 1;
      rr(x0 + 1.5, zmTop + 0.5, Math.max(2, x1 - x0 - 3), ZM - 1, 4); ctx.stroke();
      if (hover && hover.lane === 'zm' && hover.id === o.id && hover.edge !== 'body') { ctx.fillStyle = '#fff'; ctx.fillRect(hover.edge === 'in' ? x0 + 1 : x1 - 4, zmTop, 3, ZM); }
      if (x1 - x0 > 26) {
        ctx.save(); ctx.beginPath(); ctx.rect(x0 + 4, zmTop, x1 - x0 - 8, ZM); ctx.clip();
        ctx.fillStyle = '#dff8fc'; ctx.font = '600 10px ' + UIF;
        ctx.fillText('🔍 ' + zoomName(o.style) + ' · ' + Math.round((Number(o.amt) || 1.2) * 100) + '%', x0 + 5, zmTop + ZM / 2);
        ctx.restore();
      }
    });
    // 🎞 overlays
    ovl.forEach((o) => {
      const x0 = S.timeToX(o.start, view), x1 = S.timeToX(E.ovEnd(o), view);
      if (x1 < 0 || x0 > w) return;
      const isSel = isPicked(o.id), m = media[o.m];
      const y0 = ovY(rowOf(o)), hh = OVL;
      ctx.globalAlpha = rowHidden('ov', rowOf(o)) ? 0.35 : 1;
      ctx.fillStyle = isSel ? '#6a52a0' : '#4b3a6b';
      rr(x0 + 1, y0, Math.max(2, x1 - x0 - 2), hh, 4); ctx.fill();
      ctx.strokeStyle = isSel ? '#ffffff' : '#8b6fc0';
      ctx.lineWidth = isSel ? 2 : 1;
      rr(x0 + 1.5, y0 + 0.5, Math.max(2, x1 - x0 - 3), hh - 1, 4); ctx.stroke();
      if (isSel) grips(x0, x1, y0, hh);
      offMark(x0, x1, y0, hh, o.m);
      if (hover && hover.lane === 'ov' && hover.id === o.id && hover.edge !== 'body') { ctx.fillStyle = '#fff'; ctx.fillRect(hover.edge === 'in' ? x0 + 1 : x1 - 4, y0, 3, hh); }
      if (x1 - x0 > 24) {
        ctx.save(); ctx.beginPath(); ctx.rect(x0 + 5, y0, x1 - x0 - 10, hh); ctx.clip();
        ctx.fillStyle = '#f0e8ff'; ctx.font = '600 11px ' + UIF;
        ctx.fillText((m && m.image ? '🖼 ' : '🎞 ') + (m ? m.name : ''), x0 + 6, y0 + hh / 2);
        ctx.restore();
      }
      ctx.globalAlpha = 1;
    });
    // ♪ music: its wave, its fades, how far it ducks
    mus.forEach((o) => {
      const x0 = S.timeToX(o.start, view), x1 = S.timeToX(Math.min(E.ovEnd(o), total()), view);
      if (x1 < 0 || x0 > w) return;
      const isSel = isPicked(o.id), m = media[o.m];
      const musTop = muY(rowOf(o));
      ctx.globalAlpha = rowHidden('au', rowOf(o)) ? 0.35 : 1;
      ctx.fillStyle = isSel ? '#2f7a5a' : '#1f5a42';
      rr(x0 + 1, musTop, Math.max(2, x1 - x0 - 2), MUS, 4); ctx.fill();
      const p = PEAKS[o.m];
      if (p) {
        ctx.fillStyle = 'rgba(170,240,200,.4)';
        for (let x = Math.max(0, Math.floor(x0) + 2); x < Math.min(w, x1 - 2); x++) {
          const k = Math.floor((o.in + S.xToTime(x, view) - o.start) * 50);
          const hh = Math.max(1, (p[k] || 0) / 100 * (MUS - 8));
          ctx.fillRect(x, musTop + MUS / 2 - hh / 2, 1, hh);
        }
      }
      const fi = E.MUS_DEFAULT.fadeIn, fo = E.MUS_DEFAULT.fadeOut;
      const fiw = (o.fadeIn == null ? fi : o.fadeIn) * view.pps, fow = (o.fadeOut == null ? fo : o.fadeOut) * view.pps;
      ctx.strokeStyle = 'rgba(255,255,255,.7)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x0 + 1, musTop + MUS); ctx.lineTo(x0 + 1 + fiw, musTop + 2); ctx.lineTo(x1 - 1 - fow, musTop + 2); ctx.lineTo(x1 - 1, musTop + MUS); ctx.stroke();
      ctx.strokeStyle = isSel ? '#ffffff' : '#4fbf8a';
      ctx.lineWidth = isSel ? 2 : 1;
      rr(x0 + 1.5, musTop + 0.5, Math.max(2, x1 - x0 - 3), MUS - 1, 4); ctx.stroke();
      if (isSel) grips(x0, x1, musTop, MUS);
      offMark(x0, x1, musTop, MUS, o.m);
      if (hover && hover.lane === 'mu' && hover.id === o.id && hover.edge !== 'body') { ctx.fillStyle = '#fff'; ctx.fillRect(hover.edge === 'in' ? x0 + 1 : x1 - 4, musTop, 3, MUS); }
      if (x1 - x0 > 24) {
        ctx.save(); ctx.beginPath(); ctx.rect(x0 + 5, musTop, x1 - x0 - 10, MUS); ctx.clip();
        ctx.fillStyle = '#e4fff0'; ctx.font = '600 11px ' + UIF;
        ctx.fillText('♪ ' + (m ? m.name : '') + ((o.duck == null ? E.MUS_DEFAULT.duck : o.duck) > 0 ? '  ·  ⤵ ' + tx('ይቀንሳል', 'ducks') : ''), x0 + 6, musTop + MUS / 2);
        ctx.restore();
      }
      ctx.globalAlpha = 1;
    });
    // 1.94.99: how much a trim / roll changes, next to the cursor
    if (drag && (drag.kind === 'trim' || drag.kind === 'roll') && drag.label) {
      ctx.font = '600 11px ' + UIF;
      const tw = ctx.measureText(drag.label).width + 16;
      const lx = Math.max(2, Math.min(w - tw - 2, drag.lx + 12));
      const ly = Math.max(RULER + 2, mainTop - 26);
      ctx.fillStyle = 'rgba(10,14,12,.92)'; rr(lx, ly, tw, 20, 5); ctx.fill();
      ctx.strokeStyle = drag.kind === 'roll' ? '#ffd60a' : '#ffffff'; ctx.lineWidth = 1; rr(lx + 0.5, ly + 0.5, tw - 1, 19, 5); ctx.stroke();
      ctx.fillStyle = '#ffffff'; ctx.textBaseline = 'middle'; ctx.fillText(drag.label, lx + 8, ly + 10);
    }
    if (drag && drag.snapT != null) {
      const x = Math.round(S.timeToX(drag.snapT, view));
      ctx.fillStyle = '#ffd60a'; ctx.fillRect(x - 0.5, RULER, 1, h - RULER);
      ctx.beginPath(); ctx.moveTo(x - 4, RULER); ctx.lineTo(x + 4, RULER); ctx.lineTo(x, RULER + 5); ctx.closePath(); ctx.fill();
    }
    if (drag && drag.kind === 'move' && drag.moved) {
      const x = S.timeToX(drag.dropT, view);
      ctx.fillStyle = '#ffd60a'; ctx.fillRect(x - 1, mainTop - 3, 3, MAIN + 6);
    }
    // 🎬 where a dragged file will land
    if (mdrop) {
      const LL = L();
      const x = S.timeToX(mdrop.kind === 'main' ? (mdrop.idx < LL.length ? LL[mdrop.idx].s : total()) : mdrop.t, view);
      const y0 = mdrop.kind === 'main' ? mainTop - 3 : mdrop.kind === 'ov' ? ovY(mdrop.row) - 2 : muY(0) - 2;
      const hh = mdrop.kind === 'main' ? MAIN + 6 : (mdrop.kind === 'ov' ? OVL : MUS) + 4;
      ctx.fillStyle = '#ffd60a'; ctx.fillRect(x - 1, y0, 3, hh);
    }
    // 💬 captions
    const cues = (typeof reviewCues !== 'undefined' && reviewCues) || [];
    const t = time();
    // 1.94.64 (E3): the review font is read when stopped only - getComputedStyle in
    // every frame of playback made the browser restyle the whole page (7 ms a frame)
    if (!playing || !RFONT) RFONT = getComputedStyle(document.documentElement).getPropertyValue('--review-font').trim() || '"Abyssinica SIL"';
    ctx.font = '600 11px ' + RFONT + ', serif';
    cues.forEach((c, i) => {
      const x0 = S.timeToX(c.start, view), x1 = S.timeToX(c.end, view);
      if (x1 < 0 || x0 > w) return;
      const cut = /~[^~]+~/.test(c.text || '') && String(c.text).replace(/~[^~]*~/g, '').trim() === '';
      // 1.94.60: zoomed out, a thousand captions were one green bar - narrow
      // ones get no bright edges, alternate shades and a gap between them
      const cw = x1 - x0;
      ctx.fillStyle = cut ? '#4a2622' : (cw < 8 ? (i % 2 ? '#2c574b' : '#1d3a33') : '#22413a');
      ctx.fillRect(x0 + 0.5, capTop, Math.max(cw < 3 ? 1 : 2, cw - (cw < 3 ? 0 : 1)), CAP);
      if (cw >= 8) {
        ctx.fillStyle = (hover && hover.lane === 'cap' && hover.i === i && hover.edge !== 'body') ? '#ffffff' : (cut ? '#ff6b6b' : '#3ddc84');
        ctx.fillRect(x0, capTop, 2, CAP); ctx.fillRect(x1 - 2, capTop, 2, CAP);
      }
      if (/\*[^*]+\*/.test(c.text || '')) { ctx.fillStyle = '#ffd60a'; ctx.fillRect(x0 + 2, capTop + CAP - 3, Math.max(1, x1 - x0 - 4), 3); }
      if (x1 - x0 > 18) {
        ctx.save(); ctx.beginPath(); ctx.rect(x0 + 4, capTop, x1 - x0 - 8, CAP); ctx.clip();
        ctx.fillStyle = '#e8f5ee';
        ctx.fillText(String(c.text || '').replace(/[*~]/g, ''), x0 + 5, capTop + CAP / 2);
        ctx.restore();
      }
    });
    ST.overlays.forEach((f) => { try { f(ctx, view, w, h, { ruler: RULER, laneTop: capTop, lane: CAP }); } catch (e) {} });
    if (drag && drag.kind === 'box' && drag.moved) {          // 1.94.61 the box being dragged
      const bx = Math.min(drag.x0, drag.x1), by = Math.min(drag.y0, drag.y1);
      ctx.fillStyle = 'rgba(61,220,132,.12)'; ctx.fillRect(bx, by, Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0));
      ctx.strokeStyle = 'rgba(61,220,132,.9)'; ctx.lineWidth = 1; ctx.strokeRect(bx + 0.5, by + 0.5, Math.abs(drag.x1 - drag.x0), Math.abs(drag.y1 - drag.y0));
    }
    // 🔊 where each sound effect plays (on the ruler)
    if (snd.sfx) {
      E.sfxEvents({ snd, clips, ovl, txt, zm }, total()).forEach((ev) => {
        const x0 = S.timeToX(ev.t, view), x1 = S.timeToX(ev.t + (E.SFX_LEN[ev.name] || 0.3), view);
        if (x1 < 0 || x0 > w) return;
        ctx.fillStyle = 'rgba(255,196,0,.85)';
        ctx.fillRect(x0, RULER - 6, Math.max(3, x1 - x0), 4);
        ctx.beginPath(); ctx.moveTo(x0, RULER - 9); ctx.lineTo(x0 + 5, RULER - 6); ctx.lineTo(x0, RULER - 3); ctx.closePath(); ctx.fill();
      });
    }
    // the marked part (I / O): shaded on the ruler, thin lines down the lanes
    if (io) {
      const xa = S.timeToX(io.start, view), xb = S.timeToX(io.start + E.ovLen(io), view);
      ctx.fillStyle = 'rgba(80,170,255,.28)'; ctx.fillRect(xa, 0, xb - xa, RULER);
      ctx.fillStyle = 'rgba(80,170,255,.9)'; ctx.fillRect(Math.round(xa), 0, 2, h); ctx.fillRect(Math.round(xb) - 2, 0, 2, h);
    }
    // 🔖 markers
    mk.forEach((m) => {
      const x = S.timeToX(m.start, view);
      if (x < -6 || x > w + 6) return;
      ctx.fillStyle = '#4fd1c5';
      ctx.beginPath(); ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x + 5, 8); ctx.lineTo(x, 13); ctx.lineTo(x - 5, 8); ctx.closePath(); ctx.fill();
      ctx.fillStyle = 'rgba(79,209,197,.35)'; ctx.fillRect(Math.round(x), 13, 1, h - 13);
    });
    // 1.94.64 (E3): during playback only the playhead and the playing caption
    // move - the rest of the timeline is kept as a picture (base) and pasted in
    // every frame (drawPlay); a full draw cost ~3 ms a frame (~15 ms on a slow PC)
    if (playing) {
      if (base.width !== canvas.width || base.height !== canvas.height) { base.width = canvas.width; base.height = canvas.height; }
      bctx.setTransform(1, 0, 0, 1, 0, 0); bctx.clearRect(0, 0, base.width, base.height); bctx.drawImage(canvas, 0, 0);
      baseKey = drawKey(w);
    } else baseKey = '';
    drawNow(t, w, h);
  }
  // the parts of the timeline that move with the time: the playing caption, the playhead
  function drawNow(t, w, h) {
    const cues = (typeof reviewCues !== 'undefined' && reviewCues) || [];
    const c = cues.find((q) => t >= q.start && t < q.end);
    if (c) {
      const x0 = S.timeToX(c.start, view), x1 = S.timeToX(c.end, view);
      if (x1 >= 0 && x0 <= w) { ctx.fillStyle = 'rgba(46,204,113,.30)'; ctx.fillRect(x0 + 0.5, capTop, Math.max(2, x1 - x0 - 1), CAP); }
    }
    const px = Math.round(S.timeToX(t, view));
    ctx.fillStyle = 'rgba(0,0,0,.45)'; ctx.fillRect(px + 1, RULER, 1, h - RULER);
    ctx.fillStyle = '#ff4f4f'; ctx.fillRect(px - 0.5, 0, 1.5, h);
    // 1.94.97: the head - a tab on the ruler with a point, like a real editor's
    ctx.beginPath();
    ctx.moveTo(px - 6, 2); ctx.lineTo(px + 6, 2); ctx.lineTo(px + 6, RULER - 9); ctx.lineTo(px, RULER - 2); ctx.lineTo(px - 6, RULER - 9); ctx.closePath();
    ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.fillRect(px - 0.5, 6, 1, RULER - 16);
    // 1.95.15: the ruler (times, markers, the head) stays on top while the
    // tracks scroll - a copy of its band at the top of what is on show
    const st = lanes.scrollTop;
    if (st > 0) {
      const dpr = window.devicePixelRatio || 1, rh = Math.round(RULER * dpr);
      ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(canvas, 0, 0, canvas.width, rh, 0, Math.round(st * dpr), canvas.width, rh);
      ctx.restore();
    }
  }
  // a playback frame: the kept timeline + what moves; anything else changed
  // (an edit, hover, the view, the size) -> the full draw, which keeps it again
  function drawPlay() {
    if (!ctx || !bctx || !review.classList.contains('show')) return;
    if (review.classList.contains('st-finish')) return;
    if (calm) { stripNow(time()); return; }
    const w = width(), dpr = window.devicePixelRatio || 1;
    if (!baseKey || baseKey !== drawKey(w) || canvas.width !== Math.round(w * dpr)) { draw(); return; }
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(base, 0, 0); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawNow(time(), w, LH);
  }
  function xy(e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  // ⇆ 1.94.99: the two clips at the cut an edge hit is on (null at the
  // start of the first clip or the end of the last)
  function rollPair(hit) {
    if (!hit || hit.lane !== 'main' || hit.edge === 'body') return null;
    const i = clips.findIndex((c) => c.id === hit.id);
    const ia = hit.edge === 'out' ? i : i - 1;
    if (ia < 0 || ia >= clips.length - 1) return null;
    return { a: clips[ia], b: clips[ia + 1] };
  }
  function hitAt(p) {
    if (p.y - lanes.scrollTop < RULER) return null;      // the ruler on top (1.95.15)
    if (ZMON && p.y >= zmTop && p.y <= zmTop + ZM) {
      for (let k = zm.length - 1; k >= 0; k--) {
        const o = zm[k];
        const x0 = S.timeToX(o.start, view), x1 = S.timeToX(o.start + E.ovLen(o), view);
        if (Math.abs(p.x - x0) <= 6 && p.x >= x0 - 2) return { lane: 'zm', id: o.id, edge: 'in' };
        if (Math.abs(p.x - x1) <= 6 && p.x <= x1 + 2) return { lane: 'zm', id: o.id, edge: 'out' };
        if (p.x > x0 && p.x < x1) return { lane: 'zm', id: o.id, edge: 'body' };
      }
      return null;
    }
    relayout();
    const LN = laneAt(p.y);
    if (LN && LN.kind === 'tx') {
      if (rowLocked('tx', LN.row)) return null;
      for (let k = txt.length - 1; k >= 0; k--) {
        const it = txt[k];
        if (rowOf(it) !== LN.row) continue;
        const x0 = S.timeToX(it.start, view), x1 = S.timeToX(it.start + E.ovLen(it), view);
        if (Math.abs(p.x - x0) <= 6 && p.x >= x0 - 2) return { lane: 'tx', id: it.id, edge: 'in' };
        if (Math.abs(p.x - x1) <= 6 && p.x <= x1 + 2) return { lane: 'tx', id: it.id, edge: 'out' };
        if (p.x > x0 && p.x < x1) return { lane: 'tx', id: it.id, edge: 'body' };
      }
      return null;
    }
    if (LN && LN.kind === 'ov') {
      if (rowLocked('ov', LN.row)) return null;
      for (let k = ovl.length - 1; k >= 0; k--) {
        const o = ovl[k];
        if (rowOf(o) !== LN.row) continue;
        const x0 = S.timeToX(o.start, view), x1 = S.timeToX(E.ovEnd(o), view);
        if (Math.abs(p.x - x0) <= 6 && p.x >= x0 - 2) return { lane: 'ov', id: o.id, edge: 'in' };
        if (Math.abs(p.x - x1) <= 6 && p.x <= x1 + 2) return { lane: 'ov', id: o.id, edge: 'out' };
        if (p.x > x0 && p.x < x1) return { lane: 'ov', id: o.id, edge: 'body' };
      }
      return null;
    }
    if (LN && LN.kind === 'au') {
      if (rowLocked('au', LN.row)) return null;
      for (let k = mus.length - 1; k >= 0; k--) {
        const o = mus[k];
        if (rowOf(o) !== LN.row) continue;
        const x0 = S.timeToX(o.start, view), x1 = S.timeToX(Math.min(E.ovEnd(o), total()), view);
        if (Math.abs(p.x - x0) <= 6 && p.x >= x0 - 2) return { lane: 'mu', id: o.id, edge: 'in' };
        if (Math.abs(p.x - x1) <= 6 && p.x <= x1 + 2) return { lane: 'mu', id: o.id, edge: 'out' };
        if (p.x > x0 && p.x < x1) return { lane: 'mu', id: o.id, edge: 'body' };
      }
      return null;
    }
    if (p.y >= mainTop && p.y <= mainTop + MAIN) {
      const LL = L();
      for (const c of LL) {
        const x0 = S.timeToX(c.s, view), x1 = S.timeToX(c.e, view);
        if (Math.abs(p.x - x0) <= 6 && p.x >= x0 - 2) return { lane: 'main', id: c.id, edge: 'in' };
        if (Math.abs(p.x - x1) <= 6 && p.x <= x1 + 2) return { lane: 'main', id: c.id, edge: 'out' };
        if (p.x > x0 && p.x < x1) return { lane: 'main', id: c.id, edge: 'body' };
      }
      return null;
    }
    if (p.y >= capTop && p.y <= capTop + CAP) {
      const hit = S.hitCaption(typeof reviewCues !== 'undefined' ? reviewCues : [], view, p.x, 6);
      return hit ? Object.assign({ lane: 'cap' }, hit) : null;
    }
    return null;
  }
  // 🎬 1.90: a Media card or a file from the desktop dropped on the timeline
  let mdrop = null, lastOver = null;
  canvas.addEventListener('dragover', (e) => {
    e.preventDefault();
    const spot = dropSpot(xy(e));
    mdrop = spot;
    lastOver = { spot, at: performance.now() };
    try { e.dataTransfer.dropEffect = 'copy'; } catch (x) {}
    drawSoon();
  });
  canvas.addEventListener('dragleave', () => { mdrop = null; drawSoon(); });
  canvas.addEventListener('drop', (e) => {
    let id = '';
    try { id = e.dataTransfer.getData('text/amh-media'); } catch (x) {}
    const spot = dropSpot(xy(e));
    mdrop = null; drawSoon();
    if (id && media[id] && spot) { e.preventDefault(); placeAt(id, spot); renderMedia(); }
  });
  const fileSpot = () => { const s = lastOver && performance.now() - lastOver.at < 700 ? lastOver.spot : null; lastOver = null; mdrop = null; return s; };
  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const p = xy(e);
    const hit = hitAt(p);
    if (playing) pause();
    if (hit && hit.id && (hit.lane === 'ov' || hit.lane === 'tx' || hit.lane === 'mu' || hit.lane === 'zm' || hit.lane === 'main') && (e.shiftKey || e.ctrlKey || e.metaKey)) {
      togglePick(hit.id);
      return;
    }
    if (hit && hit.id && hit.lane !== 'cap' && !isPicked(hit.id)) picks = [];
    if (hit && (hit.lane === 'ov' || hit.lane === 'tx' || hit.lane === 'mu' || hit.lane === 'zm')) {
      const isTx = hit.lane === 'tx' || hit.lane === 'zm';          // no media length to keep to
      const arr = hit.lane === 'zm' ? 'zm' : (hit.lane === 'tx' ? 'txt' : (hit.lane === 'mu' ? 'mus' : 'ovl'));
      const o = ({ zm, txt, mus, ovl })[arr].find((x) => x.id === hit.id);
      if (sel !== hit.id) { sel = hit.id; renderInspector(); ST.showTab('clip'); }
      pushReviewUndo(hit.edge === 'body' ? 'move' : 'trim');
      drag = { kind: 'ov', arr, id: hit.id, edge: hit.edge, x0: p.x, start0: o.start, end0: E.ovEnd(o),
        len: !isTx && media[o.m] && !media[o.m].image ? media[o.m].dur : null,
        // the other selected items move with it (never the main track's clips)
        group: hit.edge === 'body' ? selected().filter((x) => x.id !== hit.id && x.arr !== 'clips').map((x) => ({ arr: x.arr, id: x.id, start0: findItem(x.id).start })) : [] };
      if (hit.edge === 'body') seek(S.xToTime(p.x, view));
    } else if (hit && hit.lane === 'main') {
      const c = clips.find((x) => x.id === hit.id);
      if (sel !== hit.id) { sel = hit.id; renderInspector(); ST.showTab('clip'); }
      const rc = hit.edge !== 'body' && e.altKey ? rollPair(hit) : null;
      if (rc) {
        // ⇆ 1.94.99 Alt + drag on a cut: roll it (both clips change, the length stays)
        pushReviewUndo('trim');
        syncSrc();
        drag = { kind: 'roll', id: rc.a.id, x0: p.x, clips0: clips, lx: p.x, s0: L().find((x) => x.id === rc.b.id).s,
          durA: media[rc.a.m] ? media[rc.a.m].dur : Infinity, durB: media[rc.b.m] ? media[rc.b.m].dur : Infinity };
      } else if (hit.edge !== 'body') {
        pushReviewUndo('trim');
        syncSrc();
        drag = { kind: 'trim', id: hit.id, edge: hit.edge, x0: p.x, in0: c.in, out0: c.out, len: media[c.m] ? media[c.m].dur : Infinity, clips0: clips, lx: p.x };
      } else {
        drag = { kind: 'move', id: hit.id, x0: p.x, moved: false, dropT: 0 };
        seek(S.xToTime(p.x, view));
      }
    } else if (hit && hit.lane === 'cap') {
      if (hit.edge !== 'body') { pushReviewUndo('timing'); drag = { kind: 'cap', i: hit.i, edge: hit.edge }; }
      else { seek(reviewCues[hit.i].start + 0.01); if (typeof focusReviewCue === 'function') focusReviewCue(hit.i, 0); }
    } else {
      // 1.94.61 (E1b): on the ruler a drag scrubs; on an empty track a click
      // moves the playhead and a drag draws a box that selects what it touches
      // (Shift: adds to the selection), like CapCut / Premiere
      if (!e.shiftKey) { sel = null; picks = []; renderInspector(); }
      drag = p.y - lanes.scrollTop < RULER ? { kind: 'seek' } : { kind: 'box', x0: p.x, y0: p.y, x1: p.x, y1: p.y, moved: false, base: e.shiftKey ? selected().map((x) => x.id) : [] };
      seek(S.xToTime(p.x, view));
    }
    frame(); drawSoon();
  });
  // every item on the timeline as a box (edit time, lane top / bottom) - for the box select
  function boxCands() {
    const out = [];
    L().forEach((c) => out.push({ id: c.id, s: c.s, e: c.e, y0: mainTop, y1: mainTop + MAIN }));
    const add = (list, yOf, hgt) => list.forEach((o) => out.push({ id: o.id, s: o.start, e: E.ovEnd(o), y0: yOf(o), y1: yOf(o) + hgt }));
    add(ovl, (o) => ovY(rowOf(o)), OVL);
    add(txt, (o) => txY(rowOf(o)), TXT);
    add(mus, (o) => muY(rowOf(o)), MUS);
    if (ZMON) add(zm, () => zmTop, ZM);
    return out;
  }
  document.addEventListener('mousemove', (e) => {
    if (!review.classList.contains('show')) return;
    const p = xy(e);
    if (drag) {
      if (drag.kind === 'seek') { seek(S.xToTime(p.x, view)); return; }
      if (drag.kind === 'box') {
        drag.x1 = p.x; drag.y1 = p.y;
        if (!drag.moved && Math.abs(p.x - drag.x0) + Math.abs(p.y - drag.y0) > 5) drag.moved = true;
        if (drag.moved) {
          const ids = E.boxHits(boxCands(), { t0: S.xToTime(drag.x0, view), t1: S.xToTime(drag.x1, view), y0: drag.y0, y1: drag.y1 });
          const all = drag.base.concat(ids.filter((id) => drag.base.indexOf(id) < 0));
          sel = all.length ? all[all.length - 1] : null;
          picks = all.slice(0, -1);
          drawSoon();
        }
        return;
      }
      if (drag.kind === 'cap') { setTimingEdge(drag.i, drag.edge, S.xToTime(p.x, view)); drawSoon(); return; }
      if (drag.kind === 'ov') {
        const d = (p.x - drag.x0) / view.pps;
        if (drag.edge === 'body' && drag.arr !== 'zm') {
          const kind = drag.arr === 'txt' ? 'tx' : drag.arr === 'mus' ? 'au' : 'ov';
          const LN2 = laneAt(p.y);
          const list = drag.arr === 'txt' ? txt : drag.arr === 'mus' ? mus : ovl;
          const me = list.find((x) => x.id === drag.id);
          if (LN2 && LN2.kind === kind && me && LN2.row !== rowOf(me) && !rowLocked(kind, LN2.row)
            && !list.some((o) => o !== me && rowOf(o) === LN2.row && me.start < E.ovEnd(o) - 1e-6 && o.start < E.ovEnd(me) - 1e-6)) me.row = LN2.row;
        }
        if (drag.edge === 'body') {
          // snaps to the playhead and the main clips' edges (8 px)
          let st = drag.start0 + d;
          const snaps = [0, time()].concat(L().map((c) => c.s), L().map((c) => c.e));
          const near = snaps.find((x) => Math.abs((x - st) * view.pps) < 8);
          if (near != null) st = near;
          drag.snapT = near != null ? near : null;          // 1.94.97: a yellow line shows the snap
          if (drag.group.length) st = Math.max(st, drag.start0 - Math.min.apply(null, drag.group.map((g) => g.start0)));
          if (drag.arr === 'zm') zm = E.ovMove(zm, drag.id, st);
          else if (drag.arr === 'txt') txt = E.ovMove(txt, drag.id, st); else if (drag.arr === 'mus') mus = E.ovMove(mus, drag.id, st); else ovl = E.ovMove(ovl, drag.id, st);
          drag.group.forEach((g) => setList(g.arr, E.ovMove(listOf(g.arr), g.id, g.start0 + st - drag.start0)));
        } else if (drag.arr === 'zm') {
          zm = E.ovTrim(zm, drag.id, drag.edge, (drag.edge === 'in' ? drag.start0 : drag.end0) + d, null).map((x) => (x.id === drag.id ? Object.assign({}, x, { in: 0, out: Math.max(0.3, Math.round((x.out - x.in) * 1000) / 1000) }) : x));
        } else if (drag.arr === 'txt') {
          txt = E.ovTrim(txt, drag.id, drag.edge, (drag.edge === 'in' ? drag.start0 : drag.end0) + d, null).map((x) => (x.id === drag.id ? Object.assign({}, x, { in: 0, out: Math.round((x.out - x.in) * 1000) / 1000 }) : x));
        } else if (drag.arr === 'mus') mus = E.ovTrim(mus, drag.id, drag.edge, (drag.edge === 'in' ? drag.start0 : drag.end0) + d, drag.len);
        else ovl = E.ovTrim(ovl, drag.id, drag.edge, (drag.edge === 'in' ? drag.start0 : drag.end0) + d, drag.len);
        frame(); drawSoon(); return;
      }
      if (drag.kind === 'trim') {
        let d = (p.x - drag.x0) / view.pps;
        // 1.94.99: the out edge snaps to the playhead and to other cuts (8 px)
        drag.snapT = null;
        if (drag.edge === 'out') {
          const c0 = E.layout(drag.clips0).find((x) => x.id === drag.id);
          if (c0) {
            const want = c0.e + d;
            const snaps = [time()].concat(E.layout(drag.clips0).filter((x) => x.id !== drag.id).map((x) => x.e));
            const near = snaps.find((x) => Math.abs((x - want) * view.pps) < 8);
            if (near != null) { d = near - c0.e; drag.snapT = near; }
          }
        }
        const k0 = E.speedOf(clips.find((x) => x.id === drag.id) || {});
        clips = E.trimClip(clips, drag.id, drag.edge, drag.edge === 'in' ? drag.in0 + d * k0 : drag.out0 + d * k0, drag.len);
        reviewCues = E.deriveCaptions(clips, SRC);
        const c = L().find((x) => x.id === drag.id);
        if (c) {
          ET = drag.edge === 'in' ? c.s : Math.max(c.s, c.e - 0.04); seek(ET);
          const cc = clips.find((x) => x.id === drag.id);
          const dd = drag.edge === 'in' ? (drag.in0 - cc.in) / k0 : (cc.out - drag.out0) / k0;   // + = longer
          drag.lx = p.x;
          drag.label = (dd >= 0 ? '+' : '−') + S.fmtClock(Math.abs(dd), true) + '  ·  ' + S.fmtClock(c.e - c.s, true)
            + '   ' + tx('Alt፦ መገጣጠሚያውን አንቀሳቅስ', 'Alt: roll the cut');
        }
        drawSoon(); return;
      }
      if (drag.kind === 'roll') {
        const d = (p.x - drag.x0) / view.pps;
        clips = E.rollCut(drag.clips0, drag.id, d, drag.durA, drag.durB);
        reviewCues = E.deriveCaptions(clips, SRC);
        const i = clips.findIndex((x) => x.id === drag.id);
        const nb = L()[i + 1];
        if (nb) {
          ET = nb.s; seek(ET);
          const dd = nb.s - drag.s0;
          drag.lx = p.x;
          drag.label = '⇆ ' + (dd >= 0 ? '+' : '−') + S.fmtClock(Math.abs(dd), true) + '  ·  ' + tx('ርዝመቱ አይቀየርም', 'the length stays');
        }
        drawSoon(); return;
      }
      if (drag.kind === 'move') {
        if (Math.abs(p.x - drag.x0) > 4) drag.moved = true;
        if (drag.moved) {
          const t = S.xToTime(p.x, view);
          const idx = E.dropIndex(clips, drag.id, t);
          const rest = E.layout(clips.filter((c) => c.id !== drag.id));
          drag.idx = idx;
          drag.dropT = idx < rest.length ? rest[idx].s : E.total(clips.filter((c) => c.id !== drag.id));
          drawSoon();
        }
        return;
      }
    }
    if (e.target === canvas) {
      const hit = hitAt(p);
      canvas.style.cursor = hit && hit.lane === 'main' && hit.edge !== 'body' && e.altKey && rollPair(hit) ? 'col-resize'
        : hit && hit.edge && hit.edge !== 'body' ? 'ew-resize' : (hit && (hit.lane === 'main' || hit.lane === 'ov' || hit.lane === 'tx' || hit.lane === 'mu') ? 'grab' : (hit ? 'pointer' : 'text'));
      if (JSON.stringify(hit) !== JSON.stringify(hover)) { hover = hit; drawSoon(); }
    }
  });
  document.addEventListener('mouseup', () => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.kind === 'box') { if (d.moved) { renderInspector(); if (sel) ST.showTab('clip'); } }
    else if (d.kind === 'trim' || d.kind === 'roll') { if (d.clips0) follow(d.clips0); derive(); after(); }
    else if (d.kind === 'ov') { after(); }
    else if (d.kind === 'cap') { renderReview(); ST.saveSoon(); }
    else if (d.kind === 'move' && d.moved && d.idx != null) {
      const from = clips.findIndex((c) => c.id === d.id);
      if (d.idx !== from) change('move', () => { const old = clips; clips = E.moveClip(clips, d.id, d.idx); follow(old); });
    }
    drawSoon();
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = xy(e);
    if (e.ctrlKey || e.metaKey) view = S.zoomAt(view, e.deltaY < 0 ? 1.25 : 0.8, p.x, total(), width());
    else view = S.clampView({ start: view.start + (e.deltaX || e.deltaY) / view.pps, pps: view.pps }, total(), width());
    drawSoon();
  }, { passive: false });

  // ── 🔎 a found moment into the edit (1.75) ─────────────────────────────
  // At the playhead: a video on the main track with its sound (what comes
  // after moves on, with its words); a sound only on the sound track.
  async function insertFound(p, a, b) {
    const key = String(p).replace(/\\/g, '/').toLowerCase();
    let id = Object.keys(media).find((k) => String(media[k].path || '').replace(/\\/g, '/').toLowerCase() === key);
    if (!id) id = await addMedia(p);
    if (!id) throw new Error(tx('ፋይሉ ሊከፈት አልቻለም', 'The file could not be opened'));
    const m = media[id];
    const t = time();
    const r3 = (x) => Math.round(x * 1000) / 1000;
    const out = r3(Math.min(b, m.dur || b));
    const fresh = newId();
    if (m.video) {
      change('insert found', () => {
        const old = clips;
        clips = E.insertClips(clips, t, [{ id: fresh, m: id, in: r3(a), out }], newId);
        follow(old, [fresh]);
      });
    } else {
      change('insert found', () => { mus = mus.concat([{ id: fresh, m: id, in: r3(a), out, start: r3(t), volume: 1, fadeIn: 0.1, fadeOut: 0.3, duck: 0 }]); });
    }
    sel = fresh; picks = [];
    after(); renderMedia();
    seek(t + 0.01);
    return fresh;
  }

  // ── 🔖 markers and the marked part (1.71) ──────────────────────────────
  function toggleMarker() {
    const t = time();
    const near = mk.find((m) => Math.abs(m.start - t) * view.pps < 6);
    change('marker', () => {
      mk = near ? mk.filter((m) => m !== near) : mk.concat([{ id: newId(), start: Math.round(t * 1000) / 1000, in: 0, out: 0 }]).sort((a, b) => a.start - b.start);
    });
  }
  function nextMarker(dir) {
    const t = time();
    const list = mk.map((m) => m.start).concat(io ? [io.start, io.start + E.ovLen(io)] : []).sort((a, b) => a - b);
    const to = dir > 0 ? list.find((x) => x > t + 0.02) : list.slice().reverse().find((x) => x < t - 0.02);
    if (to != null) seek(to);
  }
  // I = the part starts here, O = it ends here (the other end kept when it can be)
  function markIO(which) {
    const t = Math.round(time() * 1000) / 1000;
    const a0 = io ? io.start : 0, b0 = io ? io.start + E.ovLen(io) : total();
    let a = which === 'i' ? t : a0, b = which === 'o' ? t : b0;
    if (b - a < E.MIN) { if (which === 'i') b = total(); else a = 0; }
    if (b - a < E.MIN) return;
    change('mark', () => { io = { start: a, in: 0, out: Math.round((b - a) * 1000) / 1000 }; });
  }
  function clearIO() { if (io) change('mark', () => { io = null; }); }
  // the marked part for the export: { a, b } or null
  function markedPart() { return io && E.ovLen(io) >= E.MIN ? { a: io.start, b: Math.min(total(), io.start + E.ovLen(io)) } : null; }

  // ── several selected · copy / paste / duplicate (1.70) ──────────────────
  const listOf = (arr) => ({ clips, ovl, txt, mus, zm })[arr];
  function setList(arr, v) {
    if (arr === 'clips') clips = v; else if (arr === 'ovl') ovl = v; else if (arr === 'txt') txt = v; else if (arr === 'mus') mus = v; else if (arr === 'zm') zm = v;
  }
  const arrOf = (id) => ['clips', 'ovl', 'txt', 'mus', 'zm'].find((a) => listOf(a).some((o) => o.id === id)) || null;
  function isPicked(id) { return !!id && (id === sel || picks.indexOf(id) >= 0); }
  // what is selected, in timeline order: [{ id, arr }]
  function selected() {
    const ids = [sel].concat(picks).filter((x, i, a) => x && a.indexOf(x) === i);
    return ids.map((id) => ({ id, arr: arrOf(id) })).filter((x) => x.arr);
  }
  function togglePick(id) {
    if (isPicked(id)) {
      picks = picks.filter((x) => x !== id);
      if (sel === id) sel = picks.pop() || null;
    } else {
      if (sel) picks.push(sel);
      sel = id;
    }
    renderInspector(); drawSoon(); sayPicked();
  }
  function sayPicked() {
    const n = selected().length;
    hint.textContent = n > 1 ? '☑ ' + n + ' ' + tx('ተመርጠዋል', 'selected') : '';
    hint.title = n > 1 ? tx('አብረው ይጎትቱ · Delete · Ctrl+C · Ctrl+D', 'Drag them together · Delete · Ctrl+C · Ctrl+D') : '';
  }
  function deleteMany(list) {
    const items = list.filter((x) => x.arr !== 'clips'), cl = list.filter((x) => x.arr === 'clips').map((x) => x.id);
    const keep = clips.filter((c) => cl.indexOf(c.id) < 0);
    change('delete', () => {
      items.forEach((x) => setList(x.arr, listOf(x.arr).filter((o) => o.id !== x.id)));
      if (cl.length && keep.length) { const old = clips; clips = keep; follow(old); }
    });
    if (cl.length && !keep.length) { hint.textContent = tx('የመጨረሻው ክሊፕ ሊሰረዝ አይችልም', 'The last clip cannot be removed'); setTimeout(() => { hint.textContent = ''; }, 2500); }
    sel = null; picks = [];
    seek(Math.min(time(), total()));
  }
  let CLIP = null;     // what Ctrl+C copied: { clips: [...], items: [{ arr, o }] }
  function copySel() {
    const list = selected();
    if (!list.length) return false;
    const LL = L();
    CLIP = {
      clips: LL.filter((c) => list.some((x) => x.id === c.id)).map((c) => clips.find((x) => x.id === c.id)),
      items: list.filter((x) => x.arr !== 'clips').map((x) => ({ arr: x.arr, o: findItem(x.id) })).sort((a, b) => a.o.start - b.o.start),
    };
    hint.textContent = '⧉ ' + tx('ተቀድቷል — Ctrl+V በማጫወቻው ቦታ', 'Copied — Ctrl+V at the playhead');
    setTimeout(() => { if (/Ctrl\+V/.test(hint.textContent)) hint.textContent = ''; }, 2500);
    return true;
  }
  // put CLIP in: its clips at tClips (into the main track), its items from tItems
  function pasteAt(data, tClips, tItems, label) {
    if (!data || (!data.clips.length && !data.items.length)) return;
    const fresh = [];
    change(label || 'paste', () => {
      if (data.clips.length) {
        const add = data.clips.map((c) => { const id = newId(); fresh.push(id); return Object.assign(JSON.parse(JSON.stringify(c)), { id }); });
        const old = clips;
        clips = E.insertClips(clips, Math.max(0, Math.min(tClips, total())), add, newId);
        follow(old, fresh);
      }
      if (data.items.length) {
        const t0 = data.items[0].o.start;
        data.items.forEach((x) => {
          const id = newId();
          fresh.push(id);
          // never past the end of the video (where it would never be seen)
          const at = Math.min(tItems + x.o.start - t0, total() - Math.min(E.ovLen(x.o), total()));
          const o = Object.assign(JSON.parse(JSON.stringify(x.o)), { id, start: Math.round(Math.max(0, at) * 1000) / 1000 });
          setList(x.arr, listOf(x.arr).concat([o]));
        });
      }
    });
    sel = fresh[fresh.length - 1] || sel;
    picks = fresh.slice(0, -1);
    after(); sayPicked();
  }
  function paste() {
    if (!CLIP) { hint.textContent = tx('መጀመሪያ ይቅዱ (Ctrl+C)', 'Copy something first (Ctrl+C)'); setTimeout(() => { hint.textContent = ''; }, 2000); return; }
    pasteAt(CLIP, time(), time(), 'paste');
  }
  // ⧉ a copy right after the selection (a clip: after that clip)
  function duplicate() {
    const list = selected();
    if (!list.length) { hint.textContent = tx('መጀመሪያ ይምረጡ', 'Select something first'); setTimeout(() => { hint.textContent = ''; }, 2000); return; }
    const keep = CLIP;
    copySel();
    const data = CLIP;
    CLIP = keep;
    const LL = L();
    const clipEnd = Math.max.apply(null, [0].concat(LL.filter((c) => data.clips.some((x) => x.id === c.id)).map((c) => c.e)));
    const itemEnd = Math.max.apply(null, [0].concat(data.items.map((x) => x.o.start + E.ovLen(x.o))));
    pasteAt(data, clipEnd, itemEnd, 'duplicate');
  }
  function cutSel() { if (copySel()) deleteMany(selected()); }

  function splitHere() {
    const t = time();
    const loc = E.locate(clips, t);
    if (!loc || t <= loc.clip.s + E.MIN / 2 || t >= loc.clip.e - E.MIN / 2) return;
    change('split', () => { clips = E.splitAt(clips, t, newId()); });
    sel = clips[loc.i + 1] ? clips[loc.i + 1].id : sel;
    after();
  }
  // 1.94.60: Q / W - the part of the clip under the playhead before / after it goes, the rest closes up
  function trimToPlayhead(side) {
    const r = E.trimRange(clips, time(), side);
    if (!r) return;
    cutRanges([r]);
    seek(r.start);
  }
  // + / -: around the playhead, like CapCut (off screen: it comes to the middle)
  function zoomKey(f) {
    const w = width(), t = time();
    const x = S.timeToX(t, view);
    view = S.zoomAt(view, f, x >= 0 && x <= w ? x : w / 2, total(), w);
    const x2 = S.timeToX(t, view);
    if (x2 < 0 || x2 > w) view = S.clampView({ start: t - (w / 2) / view.pps, pps: view.pps }, total(), w);
    drawSoon();
  }
  // every cut and item edge of the edit, in time order
  function jumpCut(dir) {
    const t = time();
    const pts = [0, total()].concat(L().map((c) => c.s), ovl.map((o) => o.start), ovl.map((o) => E.ovEnd(o)), txt.map((o) => o.start), txt.map((o) => E.ovEnd(o)), mk.map((m) => m.start));
    const to = E.nextCut(pts, t, dir);
    if (to != null) seek(to);
  }
  function deleteSel() {
    if (picks.length) { deleteMany(selected()); return; }
    if (sel && zm.some((o) => o.id === sel)) {
      const zid = sel;
      change('delete zoom', () => { zm = zm.filter((o) => o.id !== zid); });
      sel = null; after(); return;
    }
    if (sel && mus.some((o) => o.id === sel)) {
      const mid = sel;
      change('delete music', () => { mus = mus.filter((o) => o.id !== mid); });
      sel = null; after(); return;
    }
    if (sel && txt.some((o) => o.id === sel)) {
      const tid = sel;
      change('delete text', () => { txt = txt.filter((o) => o.id !== tid); });
      sel = null; after(); return;
    }
    if (sel && ovl.some((o) => o.id === sel)) {
      const oid = sel;
      change('delete overlay', () => { ovl = ovl.filter((o) => o.id !== oid); });
      sel = null; after(); return;
    }
    if (!sel) { hint.textContent = tx('መጀመሪያ ክሊፕ ይምረጡ', 'Select a clip first'); setTimeout(() => { hint.textContent = ''; }, 2000); return; }
    if (clips.length <= 1) { hint.textContent = tx('የመጨረሻው ክሊፕ ሊሰረዝ አይችልም', 'The last clip cannot be removed'); setTimeout(() => { hint.textContent = ''; }, 2500); return; }
    const id = sel;
    change('delete', () => { const old = clips; clips = E.removeClip(clips, id); follow(old); });
    sel = null;
    seek(Math.min(time(), total()));
  }
  // ✂ Clean up "cut them": ranges of the edit out of the main track, one step
  // 1.34: a sentence dragged in the Script view
  function moveRange(a, b, t) {
    change('move', () => { const old = clips; clips = E.moveRange(clips, a, b, t, newId); follow(old); });
    seek(Math.min(time(), total()));
  }
  function cutRanges(ranges) {
    const list = (ranges || []).slice().sort((a, b) => b.start - a.start);   // last first: earlier times stay valid
    if (!list.length) return;
    change('clean up', () => { const old = clips; list.forEach((r) => { clips = E.cutRange(clips, r.start, r.end, newId); }); follow(old); });
    seek(Math.min(time(), total()));
  }

  // ✂ Clean up's button (1.95.31): the same, and the jumps it leaves are
  // hidden the way Make it pro hides them
  async function cleanCut(ranges, hide, quiet) {
    const list = (ranges || []).slice().sort((a, b) => b.start - a.start);
    if (!list.length) return 0;
    if (hide) {
      const look = {}, len = total();
      for (let i = 0; i < 8; i++) { const q = clipAt((i + 0.5) / 8 * len); if (!q) continue; const pc = pic(q.c), m = media[pc.m]; if (m && m.video && !m.image) (look[pc.m] = look[pc.m] || []).push(q.s + (pc.in - q.c.in)); }
      const ids = Object.keys(look), was = clips;
      try { for (const id of ids) await lookAt(id, look[id]); } catch (e) {}
      if (clips !== was) return 0;                       // the edit changed meanwhile: these places are no longer right
    }
    let n = 0;
    change('clean up', () => {
      const old = clips;
      SRC = E.offPauses(clips, SRC, quiet);               // no word stays inside a pause
      list.forEach((r) => { clips = E.cutRange(clips, r.start, r.end, newId); });
      follow(old);
      if (hide) { const h = E.hideJumps(clips, media, (c) => faceSpot(c)); clips = h.clips; n = h.n; reframeAll(); }
    });
    seek(Math.min(time(), total()));
    return n;
  }

  // ── keys ───────────────────────────────────────────────────────────────
  const typing = (x) => !!x && (/^(TEXTAREA|INPUT|SELECT)$/.test(x.tagName) || x.isContentEditable);
  document.addEventListener('keydown', (e) => {
    if (!review.classList.contains('show') || !built) return;
    // the Script view already used it (Ctrl+D there = cut the picked words)
    if (e.defaultPrevented) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = String(e.key || '');
    if (mod && !e.altKey && (k.toLowerCase() === 'y' || (k.toLowerCase() === 'z' && e.shiftKey))) {
      if (typing(document.activeElement)) return;
      e.preventDefault(); redo(); return;
    }
    if (mod && !e.altKey && !e.shiftKey && !typing(document.activeElement) && !String(window.getSelection ? window.getSelection() : '')) {
      const c = k.toLowerCase();
      if (c === 'c' && copySel()) { e.preventDefault(); return; }
      if (c === 'x' && selected().length) { e.preventDefault(); cutSel(); return; }
      if (c === 'v' && CLIP) { e.preventDefault(); paste(); return; }
      if (c === 'd') { e.preventDefault(); duplicate(); return; }
      if (c === 'b') { e.preventDefault(); splitHere(); return; }          // 1.94.60: CapCut's split (the Script's Ctrl+B ★ runs first when words are picked)
    }
    if (e.altKey && !mod && String(k).toLowerCase() === 'x' && !typing(document.activeElement)) { e.preventDefault(); clearIO(); return; }
    if (typing(document.activeElement) || mod || e.altKey) return;
    let used = true;
    if (k === ' ') toggle();
    // J / K / L like Premiere: L plays, again 2×, again 4×; K stops; J goes back
    else if (k === 'k' || k === 'K') pause();
    else if (k === 'l' || k === 'L') {
      if (e.shiftKey) seek(time() + 5);
      else if (!playing) { setShuttle(1); play(); } else setShuttle(Math.min(4, SHUTTLE * 2));
    }
    else if (k === 'm' || k === 'M') { if (e.shiftKey) nextMarker(1); else toggleMarker(); }
    else if (k === 'i' || k === 'I') markIO('i');
    else if (k === 'o' || k === 'O') markIO('o');
    else if (k === 's' || k === 'S') splitHere();
    // 1.94.60 (E1a) the keys CapCut / Premiere editors have in their fingers:
    // Q / W = cut the clip under the playhead up to it (its left / right part),
    // + / - zoom, Shift+Z or \ fit the whole edit, ↑ / ↓ the previous / next cut
    else if (k === 'q' || k === 'Q') trimToPlayhead('left');
    else if (k === 'w' || k === 'W') trimToPlayhead('right');
    else if (k === '+' || k === '=') zoomKey(1.5);
    else if (k === '-' || k === '_') zoomKey(1 / 1.5);
    else if (k === '\\' || ((k === 'z' || k === 'Z') && e.shiftKey)) { fitted = false; view = S.fitView(total(), width()); drawSoon(); }
    else if (k === 'ArrowUp') jumpCut(-1);
    else if (k === 'ArrowDown') jumpCut(1);
    else if (k === 'Delete' || k === 'Backspace') deleteSel();
    else if (k === 'j' || k === 'J') seek(time() - (e.shiftKey ? 5 : 1));
    else if (k === 'ArrowLeft') seek(time() - (e.shiftKey ? 1 : 1 / 30));
    else if (k === 'ArrowRight') seek(time() + (e.shiftKey ? 1 : 1 / 30));
    else if (k === 'Home') seek(0);
    else if (k === 'End') seek(total());
    else used = false;
    if (used) e.preventDefault();
  });

  // ── 📁 Media (left) ─────────────────────────────────────────────────────
  const mediaPane = el('div', 'ed-media');
  const list = $('reviewList');
  if (list) list.after(mediaPane);
  const sw = document.querySelector('.st-viewsw');
  const bMedia = btn('', '', '', () => setLeft(true));
  if (sw) sw.insertBefore(bMedia, sw.firstChild);
  function setLeft(m) {
    review.classList.toggle('ed-mediamode', !!m);
    bMedia.classList.toggle('on', !!m);
    nameMedia();
    // 1.95.73: leaving Media by itself lights the tab that shows now (none was lit)
    const on = m ? -1 : (review.classList.contains('st-scriptmode') ? 0 : 1);
    if (sw) [].slice.call(sw.querySelectorAll('button')).filter((b) => b !== bMedia).forEach((b, i) => b.classList.toggle('on', i === on));
    if (m) renderMedia();
    else if (typeof ensureReviewRows === 'function' && !(window.__amhListHidden && window.__amhListHidden())) ensureReviewRows();
  }
  if (sw) sw.addEventListener('click', (e) => { if (e.target !== bMedia && e.target.closest && e.target.closest('button')) setLeft(false); });
  async function importMedia() {
    let p = null;
    try { p = APP.call('dialog', ['open', tx('ቪዲዮ ወይም ድምፅ ይምረጡ', 'Choose a video or sound')]); } catch (e) {}
    if (p) await addToMedia(p);
  }
  // above the main video, from the playhead: B-roll up to 5 s (silent), a photo 5 s
  // a logo: a see-through picture, or a small one (a big photo is not, even as .png)
  const isLogo = (m) => !!(m && m.image && ((m.alpha != null ? m.alpha : /\.(png|webp|gif|svg)$/i.test(m.path || m.name || '')) || (m.w || 9999) < E.canvasSize(fmt).w * 0.4));
  // 1.95.41: a logo from its button is a mark on the whole video: small, in
  // the top corner (under the app buttons of a tall video), start to end -
  // before it filled the whole picture for 5 s
  function logoSpot(m) {
    const { w: W, h: H } = E.canvasSize(fmt);
    const mw = m.w || 200, mh = m.h || 200, k = Math.min(W / mw, H / mh), s0 = Math.min(W, H);
    const box = s0 * 0.16, sc = Math.min((box * 1.7) / (mw * k), box / (mh * k));
    const sw = mw * k * sc, sh = mh * k * sc, mg = s0 * 0.04, top = H > W ? H * 0.1 : mg;
    const r = (v) => Math.round(v * 10000) / 10000;
    return { scale: r(sc), x: r(0.5 - (mg + sw / 2) / W), y: r((top + sh / 2 - H / 2) / H) };
  }
  function addOverlay(id, atT, row) {
    const m = media[id];
    const logo = isLogo(m);
    const mark = logo && atT == null && row == null;
    const at = mark ? 0 : Math.min(atT == null ? time() : atT, Math.max(0, total() - 0.5));
    const len = mark ? total() : Math.min(m.image ? 5 : Math.min(5, m.dur), Math.max(0.5, total() - at));   // never past the end
    const oid = newId();
    // a see-through picture (a logo) stays as it is, free; a photo or a video
    // gets the B-roll look
    const look = mark ? logoSpot(m) : logo ? { ain: 'fade', aout: 'fade' } : Object.assign({ auto: 1 }, brollLast(m));
    change('add overlay', () => { ovl = ovl.concat([Object.assign({ id: oid, m: id, in: 0, out: Math.round(len * 1000) / 1000, start: Math.round(at * 1000) / 1000, volume: 0 }, look, row != null ? { row } : {})]); });
    sel = oid; after(); ST.showTab('clip');
  }
  // a song under the whole edit: from the start (or the playhead, if there is
  // music already), as long as the edit, fades and ducking on
  // a sound effect where the playhead is: its own short item on the sound
  // track — full volume, no fades, the music is not ducked under it
  async function addSfxAt(name) {
    const s2 = sfxSource(name);
    if (s2.own) playFile(s2.file, 0.8); else sfxPlay(name, 0.8);
    if (!built) return;
    const norm = (x) => String(x || '').split(String.fromCharCode(92)).join('/').toLowerCase();
    let id = Object.keys(media).find((k) => media[k].sfx && norm(media[k].path) === norm(s2.file));
    if (!id) {
      id = await addMedia(s2.file);
      if (!id) return;
      media[id].sfx = true;
    }
    const m = media[id];
    const at = Math.max(0, Math.min(time(), total() - 0.05));
    const len = Math.max(0.05, Math.min(m.dur || 0.5, total() - at));
    const sid = newId();
    change('add sound effect', () => { mus = mus.concat([{ id: sid, m: id, in: 0, out: Math.round(len * 1000) / 1000, start: Math.round(at * 1000) / 1000, volume: 0.9, fadeIn: 0, fadeOut: 0, duck: 0 }]); });
    hint.textContent = '🔊 ' + (SFXNAME()[name] || name) + ' · ' + S.fmtClock(at);
    setTimeout(() => { if (/🔊/.test(hint.textContent)) hint.textContent = ''; }, 3000);
    after(); drawSoon();
  }
  // 1.95.30: new music starts at the right level by itself - under the voice,
  // from how loud both are
  async function musicFit(id) {
    await new Promise((r) => setTimeout(r, 50));
    const o = mus.find((x) => x.id === id), v = levelable().slice().sort((a, b) => (b.out - b.in) - (a.out - a.in))[0];
    if (!o || !v) return;
    const va = await measureLufs({ m: v.m, in: v.in, out: Math.min(v.out, v.in + 120) }), mu = await measureLufs({ m: o.m, in: o.in, out: Math.min(o.out, o.in + 120) });
    const k = va && mu ? E.musicLevel(va.i + 20 * Math.log10(v.volume == null ? 1 : Number(v.volume) || 1), mu.i) : null;
    if (k == null || !mus.some((x) => x.id === id && x.volume == null)) return;
    mus = mus.map((x) => (x.id === id ? Object.assign({}, x, { volume: k }) : x));
    after();
  }
  function addMusic(id, atT) {
    const m = media[id];
    const at = atT != null ? Math.min(atT, Math.max(0, total() - 0.5)) : mus.length ? Math.min(time(), Math.max(0, total() - 0.5)) : 0;
    const len = Math.min(m.dur, Math.max(0.5, total() - at));
    const mid = newId();
    musicFit(mid);
    change('add music', () => { mus = mus.concat([{ id: mid, m: id, in: 0, out: Math.round(len * 1000) / 1000, start: Math.round(at * 1000) / 1000 }]); });
    sel = mid; after(); ST.showTab('clip');
  }
  // 1.71: an imported or dropped file goes to 📁 Media first (like CapCut and
  // Premiere) — the editor chooses where: ＋ Main, ＋ Overlay, ♪ Music, or
  // drag it onto a word. (It used to be glued to the end of the main video.)
  async function addToMedia(p) {
    const id = await addMedia(p);
    if (!id) return null;
    setLeft(true);
    hint.textContent = '📁 ' + tx('ወደ ሚዲያ ገብቷል — ＋ ዋና፣ ＋ ተደራቢ ወይም ወደ ቃል ይጎትቱ', 'Added to Media — ＋ Main, ＋ Overlay, or drag it onto a word');
    setTimeout(() => { if (/Media|ሚዲያ/.test(hint.textContent)) hint.textContent = ''; }, 4000);
    const it = mediaPane.querySelectorAll('.ed-mitem');
    const last = it[it.length - 1];
    if (last) { last.classList.add('fresh'); try { last.scrollIntoView({ block: 'nearest' }); } catch (e) {} }
    return id;
  }
  // 🎬 1.90: one video from many shots — a file goes into the main track at a
  // cut (idx = before that shot; clips.length = at the end); what comes after
  // moves along with its shot
  function insertMain(id, idx) {
    const m = media[id];
    if (!m || !m.video || m.image) return null;
    const cid = newId();
    const old = clips;
    idx = Math.max(0, Math.min(clips.length, idx == null ? clips.length : idx));
    change('add clip', () => { clips = clips.slice(0, idx).concat([Object.assign({ id: cid, m: id, in: 0, out: Math.round(m.dur * 1000) / 1000 }, fitFor(m))], clips.slice(idx)); follow(old); });
    const c = L().find((x) => x.id === cid);
    sel = cid; renderInspector();
    if (c) seek(c.s);
    fitted = false; view = S.fitView(total(), width());
    drawSoon();
    hint.textContent = '✓ ' + tx('በጊዜ መስመሩ ገብቷል', 'Added to the timeline') + ' — ' + tx('ክፍል', 'shot') + ' ' + (idx + 1) + ' / ' + clips.length;
    setTimeout(() => { if (/✓/.test(hint.textContent)) hint.textContent = ''; }, 4000);
    return cid;
  }
  // ＋ Add to timeline: after the shot under the playhead (at the end when the playhead is there)
  function addToTimeline(id) {
    const m = media[id];
    if (!m) return;
    if (!m.video) { addMusic(id); return; }
    const LL = L(), t = time();
    const i = LL.findIndex((x) => t < x.e - 1e-3);
    if (m.image) { photoMain(id, i < 0 ? clips.length : i + 1); return; }      // 1.95.12 (On top = over the video)
    insertMain(id, i < 0 ? clips.length : i + 1);
  }
  // where a drop on the timeline lands: the main track (at a cut), a picture track or a sound track
  function dropSpot(p) {
    const t = Math.max(0, S.xToTime(p.x, view));
    if (p.y >= mainTop - 4 && p.y <= mainTop + MAIN + 4) return { kind: 'main', idx: E.dropIndex(clips, null, t), t };
    const ln = laneAt(p.y);
    if (ln && ln.kind === 'ov') return { kind: 'ov', t, row: ln.row };
    if (ln && ln.kind === 'au') return { kind: 'au', t };
    return null;
  }
  function placeAt(id, spot) {
    const m = media[id];
    if (!m || !spot) return;
    if (spot.kind === 'main' && m.video && !m.image) { insertMain(id, spot.idx); spot.idx++; return; }
    if (spot.kind === 'main' && m.image) { const at = spot.idx; spot.idx++; return photoMain(id, at); }      // 1.95.12
    if (spot.kind === 'au' && m.audio && !m.image) { addMusic(id, spot.t); spot.t += m.dur; return; }
    if (m.image || m.video) { addOverlay(id, spot.t, spot.kind === 'ov' ? spot.row : null); spot.t += m.image ? 5 : Math.min(5, m.dur); return; }
    addMusic(id, spot.t); spot.t += m.dur;
  }
  async function addAndPlace(p) {
    // an .srt dropped on the home with its video: that video's captions
    if (SRT.test(p)) { if (clips.length) srtsTo([p]); return; }
    const id = await addMedia(p);
    if (!id) return;
    const m = media[id];
    if (m.image) { await photoMain(id, clips.length); renderMedia(); return; }      // 1.95.12: in order (was: all on top at 0:00)
    if (!m.video) { addMusic(id); renderMedia(); return; }
    change('add clip', () => {
      // 1.94.56: the first video on an empty timeline sets the shape
      if (!clips.length) { fmt = E.fmtForShape(m.w, m.h); reframeAll(); }
      clips = clips.concat([Object.assign({ id: newId(), m: id, in: 0, out: Math.round(m.dur * 1000) / 1000 }, fitFor(m))]);
    });
    fitted = false; view = S.fitView(total(), width());
    renderMedia();
  }
  function renderMedia() {
    mediaPane.textContent = '';
    const head = el('div', 'ed-mhead');
    head.appendChild(btn('st-btn primary', '＋ ' + tx('ሚዲያ ያስገቡ', 'Import media'), '', importMedia));
    head.appendChild(el('span', 'st-note', tx('ወይም ቪዲዮ፣ ፎቶ ወይም ሙዚቃ ወደ መስኮቱ ይጎትቱ', 'or drop videos, photos or music onto the window')));
    mediaPane.appendChild(head);
    const mc = camCard();
    if (mc) mediaPane.appendChild(mc);
    const grid = el('div', 'ed-mgrid');
    Object.keys(media).forEach((id) => {
      const m = media[id];
      if (m.sfx || m.made === 'photo') return;            // a sound effect (＋ in 🔊 Sound) / a photo's still clip is not a file the editor brought
      const it = el('div', 'ed-mitem');
      {
        it.draggable = true;
        it.title = tx('ወደ ጊዜ መስመሩ ይጎትቱ (በሁለት ክፍሎች መካከል) ወይም ወደ አንድ ቃል (B-roll)', 'Drag it onto the timeline (between two shots) or onto a word in the Script (B-roll)');
        it.addEventListener('dragstart', (e) => { try { e.dataTransfer.setData('text/amh-media', id); e.dataTransfer.effectAllowed = 'copy'; } catch (x) {} });
      }
      const th = el('div', 'ed-mthumb', m.image ? '' : (m.video ? '🎬' : '♪'));
      if (m.image) { const im = el('img'); srcOf(im, id); th.appendChild(im); }
      if (m.video && !m.image) {
        const cv = el('canvas', 'ed-mpic');
        cv.width = 320; cv.height = 180; cv.dataset.thumb = id;
        th.appendChild(cv);
      }
      th.appendChild(el('b', '', m.image ? '🖼' : S.fmtClock(m.dur)));
      it.appendChild(th);
      it.appendChild(el('div', 'ed-mname', m.name));
      if (OFFLINE[id]) {
        it.classList.add('offline');
        it.appendChild(el('div', 'ed-mcap err', '⚠ ' + tx('ፋይሉ ተንቀሳቅሷል ወይም ተሰርዟል', 'The file was moved or deleted')));
        it.appendChild(btn('st-btn primary ed-mcapbtn', '📂 ' + tx('ፋይሉን ፈልግ', 'Find the file'), m.path, () => findFile(id)));
      }
      const used = clips.filter((c) => c.m === id || (c.cam && c.cam.m === id) || (media[c.m] && media[c.m].from === id)).length + ovl.filter((o) => o.m === id).length + mus.filter((o) => o.m === id).length;
      const caps = (SRC[id] || []).length;
      // 💬 captions for this file too (1.29.0)
      // (a song used only as music needs none)
      const extra = [];                // 1.95.35: the less used buttons, behind ⋯
      const onlyMusic = !m.video && !clips.some((c) => c.m === id) && mus.some((o) => o.m === id);
      // 1.95.7: a photo or a song never gets captions - «no captions» on it was noise
      const capInfo = m.image || onlyMusic ? '' : (caps ? '✓ ' + tx('ካፕሽን አለው', 'captions') : tx('ካፕሽን የለውም', 'no captions'));
      const useInfo = used ? used + '× ' + tx('በጊዜ መስመሩ', 'on timeline') : tx('ገና አልተጨመረም', 'not on the timeline yet');
      it.appendChild(el('div', 'ed-mmeta', [capInfo, useInfo].filter(Boolean).join(' · ')));
      if (!caps && m.audio && !m.image && !onlyMusic) {
        const job = CAPJOBS[id];
        if (job && job.busy) {
          it.appendChild(el('div', 'ed-mcap busy', '⏳ ' + (job.stopping ? tx('በማቆም ላይ…', 'Stopping…') : tx('ካፕሽን እየተሰራ ነው… ', 'Making captions… ') + S.fmtClock((Date.now() - job.t0) / 1000) + capLeft(job))));
          // 1.94.2: it can be stopped (the engine stops, free minutes come back)
          const stop = btn('st-btn ed-mcapbtn', '■ ' + tx('አቁም', 'Stop'), tx('ካፕሽን መስራቱን አቁም — ነጻ ደቂቃዎች ይመለሳሉ', 'Stop making captions — free minutes are given back'), () => stopCaptions());
          stop.disabled = !!job.stopping;
          it.appendChild(stop);
        } else {
          if (job && job.note) it.appendChild(el('div', 'ed-mcap', job.note));
          if (job && job.err) {
            it.appendChild(el('div', 'ed-mcap err', job.err));
            // 1.94.3: no free minutes yet → the way to get them, right here
            if (/free minutes|ነጻ ደቂቃ|🎁/i.test(job.err) && window.__amhGetFreeMinutes) {
              it.appendChild(btn('st-btn ed-mcapbtn', /ስጦታ|gift/i.test(job.err) ? '🎁 ' + tx('ስጦታዬን ክፈት', 'Open my gift') : /🎁 (Start|ጀምር)/.test(job.err) ? '🎁 ' + tx('ነጻ ቀናቴን ጀምር', 'Start my free days') : '🎁 ' + tx('ነጻ ደቂቃ ያግኙ', 'Get free minutes'), tx('ቴሌግራም ይከፈታል — START ይጫኑ', 'Telegram opens — press START'), () => window.__amhGetFreeMinutes()));
            }
          }
          it.appendChild(btn('st-btn primary ed-mcapbtn', '💬 ' + tx('ካፕሽን ይስሩ', 'Make captions'), tx('ይህን ፋይል ወደ ጽሑፍ ቀይር', 'Turn this file\'s speech into captions'), () => captionsFor(id)));
          // 📄 1.95.20: or the captions it already has
          extra.push(btn('st-btn ed-msrt', '📄 ' + tx('.srt ይጠቀሙ', 'Use an .srt'), tx('ያለዎትን የ.srt ካፕሽን ለዚህ ፋይል ያስገቡ (ወይም .srt ፋይሉን ወደዚህ ይጣሉ)', 'Bring in captions you already have for this file (or drop the .srt here)'), () => useSrt(id)));
        }
      }
      const row = el('div', 'ed-madd');
      // 🎬 1.90: the one thing most people want, said plainly
      const capShown = !!it.querySelector('.ed-mcapbtn');
      const main = el('div', 'ed-mmain');
      // 1.95.41: a logo's one button puts it on the whole video, in the corner
      if (isLogo(m)) main.appendChild(btn('st-btn ed-maddtl' + (used ? '' : ' primary'), '＋ ' + tx('ሎጎ', 'Logo'), tx('በሙሉ ቪዲዮው ላይ፣ በላይኛው ጥግ — ትንሽ', 'On the whole video, small, in the top corner'), () => { addOverlay(id); renderMedia(); }));
      else if (m.video) main.appendChild(btn('st-btn ed-maddtl' + (capShown || used ? '' : ' primary'), '＋ ' + tx('ጨምር', 'Add'), tx('ወደ ጊዜ መስመሩ ጨምር፦ ከማጫወቻው ክፍል በኋላ (ማጫወቻው መጨረሻ ላይ ከሆነ በመጨረሻ) — ወይም ወደ ጊዜ መስመሩ ይጎትቱት', 'After the shot at the playhead (at the end when the playhead is there) — or drag it onto the timeline'), () => { addToTimeline(id); renderMedia(); }));
      if (isLogo(m)) extra.push(btn('st-btn', '＋ ' + tx('እንደ ክፍል', 'As a shot'), tx('እንደ አንድ ክፍል በጊዜ መስመሩ ላይ', 'As a shot on the timeline'), () => { addToTimeline(id); renderMedia(); }));
      else if (m.video) extra.push(btn('st-btn', '＋ ' + tx('ከላይ', 'On top'), tx('ከዋናው ቪዲዮ በላይ (ተደራቢ)፣ ማጫወቻው ባለበት', 'Above the main video (overlay), at the playhead'), () => addOverlay(id)));
      if (m.audio && !m.image) (m.video ? extra : { push: (b) => main.appendChild(b) }).push(btn('st-btn', '♪ ' + tx('ሙዚቃ', 'Music'), tx('ከዋናው መስመር በታች፣ ሰው ሲናገር ይቀንሳል', 'Under the main track; quieter while someone speaks'), () => addMusic(id)));
      if (extra.length) {
        const dots = btn('st-btn ed-mdots' + (mediaMore === id ? ' on' : ''), '⋯', tx('ተጨማሪ', 'More'), () => { mediaMore = mediaMore === id ? null : id; renderMedia(); });
        dots.setAttribute('aria-expanded', mediaMore === id ? 'true' : 'false');
        main.appendChild(dots);
      }
      it.appendChild(main);
      if (mediaMore === id) { extra.forEach((b) => row.appendChild(b)); it.appendChild(row); }
      grid.appendChild(it);
    });
    mediaPane.appendChild(grid);
    Object.keys(media).forEach((id) => { if (media[id].video && !media[id].image) { loadStrip(id); paintThumb(id); } });
  }
  // 💬 captions for another file of the project: the same engine as the first
  // one; they belong to that file, so every clip of it shows them
  const CAPJOBS = {};
  let mediaMore = null;
  let capTimer = 0;
  async function makeCaptions(id) {
    const m = media[id];
    if (!m || (CAPJOBS[id] && CAPJOBS[id].busy) || typeof transcribeExtra !== 'function') return;
    CAPJOBS[id] = { busy: true, t0: Date.now() };
    renderMedia();
    if (!capTimer) capTimer = setInterval(() => { if (Object.keys(CAPJOBS).some((k) => CAPJOBS[k].busy)) { if (review.classList.contains('ed-mediamode')) renderMedia(); } else { clearInterval(capTimer); capTimer = 0; } }, 1000);
    try {
      const cues = await transcribeExtra(m.path, {
        // 1.94.8: how far it is, and the captions as they are written
        onProgress: (frac, left) => {
          const j = CAPJOBS[id];
          if (!j || !j.busy) return;
          j.pct = frac; j.left = left;
          if (capAll && capAll.state === 'run') capAll = Object.assign({}, capAll, { pct: frac, left });
          capSoon();
        },
        onPartial: (part) => livePartial(id, part),
        parts: window.__amhDvLink ? window.__amhDvLink.parts(m.path) : null,
      });
      endLive(id);
      if (!media[id]) return;                     // the project was closed meanwhile
      const clean = cues.filter((c) => String(c.text || '').trim()).map((c) => {
        const o = { start: Number(c.start), end: Number(c.end), text: String(c.text) };
        if (Array.isArray(c.wt)) o.wt = c.wt;
        // 1.95.73: the words the engine was unsure of (they were lost here: the
        // orange marks and ⚠ never showed in the Studio)
        if (Array.isArray(c.doubt) && c.doubt.length) o.doubt = c.doubt;
        return o;
      });
      CAPJOBS[id] = { busy: false };
      if (!clean.length) {
        CAPJOBS[id].err = tx('በዚህ ፋይል ንግግር አልተገኘም።', 'No speech was found in this file.');
        // 1.94.56 (S1): said where it is seen, not only on the media card -
        // music or noise now gives no captions instead of made-up text
        try { if (typeof toast === 'function') toast(tx('በዚህ ቪዲዮ ውስጥ ንግግር አልተገኘም', 'No speech found in this video') + ' — ' + m.name, 'warn'); } catch (e) {}
        renderMedia(); return;
      }
      const first = !((typeof reviewCues !== 'undefined' && reviewCues) || []).some((q) => String(q.text || '').trim());
      change('captions', () => { SRC[id] = clean; });
      log(tx('✓ ካፕሽን ተሰራ፦ ', '✓ Captions made: ') + m.name + ' (' + clean.length + ')');
      if (first) {
        captionsReady(((typeof reviewCues !== 'undefined' && reviewCues) || []).length || clean.length);
        firstLook();
      }
    } catch (e) {
      endLive(id);
      CAPJOBS[id] = (CAPJOBS[id] && CAPJOBS[id].stopping)
        ? { busy: false, note: '■ ' + tx('ቆሟል — ምንም ደቂቃ አልተቀነሰም።', 'Stopped — no minutes were used.') }
        : { busy: false, err: (e && e.message) ? e.message : String(e), fix: !!(e && e.engineFix) };
    }
    renderMedia();
  }
  // 1.94.8: while a long video is transcribed, what is written so far shows
  // in the text and on the video (to read, not to edit yet — the finished
  // captions replace it; Stop takes it away again, the minutes come back)
  const LIVE = {};
  function livePartial(id, part) {
    const j = CAPJOBS[id];
    if (!media[id] || !j || !j.busy || j.stopping || !review.classList.contains('show')) return;
    if (!(id in LIVE)) LIVE[id] = SRC[id] || null;
    SRC[id] = part.filter((c) => String(c.text || '').trim()).map((c) => ({ start: Number(c.start), end: Number(c.end), text: String(c.text) }));
    reviewCues = E.deriveCaptions(clips, SRC);
    review.classList.add('ed-caplive');
    if (review.classList.contains('ed-mediamode')) setLeft(false);
    renderReview();
    drawSoon();
  }
  function endLive(id) {
    if (!(id in LIVE)) return;
    if (LIVE[id]) SRC[id] = LIVE[id]; else delete SRC[id];
    delete LIVE[id];
    if (!Object.keys(LIVE).length) review.classList.remove('ed-caplive');
    reviewCues = E.deriveCaptions(clips, SRC);
    renderReview();
    drawSoon();
  }
  const capLeft = (j) => {
    if (!j || j.pct == null) return '';
    const pc = Math.round(j.pct * 100) + '%';
    const s = Number(j.left) || 0;
    if (s <= 0) return ' · ' + pc;
    return ' · ' + pc + ' · ' + (s >= 60 ? tx('ወደ ' + Math.ceil(s / 60) + ' ደቂቃ ቀርቷል', 'about ' + Math.ceil(s / 60) + ' min left') : tx('ወደ ' + s + ' ሰከንድ ቀርቷል', 'about ' + s + ' s left'));
  };
  // 1.94.5: the first captions of a project are ready — say so, show the
  // text next to the video, offer ▶ (nothing said it before: the card
  // changed quietly and a new editor did not know what to do next)
  let readyEl = null, readyT = 0;
  // 1.95.105: the player stood at 0:00, before the first word: the news said
  // "captions are ready" over a picture without one. Now it shows the first
  // caption in its style (only when nobody has moved the playhead)
  function firstLook() {
    const c = ((typeof reviewCues !== 'undefined' && reviewCues) || []).find((q) => String(q.text || '').trim());
    if (!c || playing || time() > 0.05) return;
    seek(Math.max(Number(c.start), Number(c.end) - 0.2));   // near its end: word-by-word styles show the whole line
  }
  function captionsReady(n) {
    if (!review.classList.contains('show')) return;
    if (review.classList.contains('ed-mediamode')) setLeft(false);
    if (readyEl) readyEl.remove();
    readyEl = el('div', 'st-toast ed-ready');
    readyEl.amhCount = n;
    // 1.95.74: the news, what comes next, the buttons: one line each
    const acts = el('div', 'ed-ready-acts');
    readyEl.appendChild(el('span', 'ed-ready-t', '✓ ' + n + ' ' + tx('ካፕሽኖች ዝግጁ ናቸው', 'captions are ready')));
    // 1.94.15: say what comes next and put the export button right there. The
    // old "next step" bar in studio.js was never shown; a new editor only saw
    // "captions are ready" and did not know how to get them into CapCut.
    let ed = '';
    try { ed = (typeof loadSettings === 'function' && loadSettings().editor) || ''; } catch (e) {}
    const nx = S.readyNext(ed);
    readyEl.appendChild(el('span', 'ed-ready-s', tx(nx.am, nx.en)));
    // 1.94.17: Quick mode is drop -> Save SRT. That button used to be buried
    // under the Export sheet's "More ways", so put it right in the toast.
    const srtBtn = btn('', '💾 ' + tx('SRT አስቀምጥ', 'Save SRT'), '', () => {
      if (typeof REVIEW_LIVE !== 'undefined' && REVIEW_LIVE) return;   // still writing
      const X = window.__amhAppExport;
      if (!X || typeof X.srt !== 'function') return;
      try {
        const r = X.srt();
        let name = '';
        try { name = ' ' + APP.path.basename(r.file); } catch (e) {}
        srtBtn.textContent = '✓ ' + tx('SRT ተቀምጧል', 'SRT saved') + name;
        srtBtn.disabled = true;
        clearTimeout(readyT);
        readyT = setTimeout(readyOver, 8000);
      } catch (e) {
        srtBtn.textContent = '⚠ ' + (e && e.message ? e.message : String(e));
      }
    });
    acts.appendChild(srtBtn);
    acts.appendChild(btn('', (ed === 'capcut' ? '✂️ ' : '⬆ ') + tx('ይላኩ', 'Export'), '', () => {
      hideReady(); ST.openExport({ focus: ed, run: true });
    }));
    const w = btn('', '▶ ' + tx('ይመልከቱ', 'Watch'), '', () => { hideReady(); seek(0).then(() => play()); });
    acts.appendChild(w);
    readyEl.appendChild(acts);
    readyEl.appendChild(btn('ed-ready-x', '✕', tx('ዝጋ', 'Close'), readyOver));
    review.appendChild(readyEl);
    const r = stage.getBoundingClientRect();     // over the video
    readyEl.style.left = Math.round(r.left + r.width / 2) + 'px';
    readyEl.style.top = Math.round(r.top + 12) + 'px';
    clearTimeout(readyT);
    readyT = setTimeout(readyOver, 15000);
  }
  // 1.95.74: one card at a time: the welcome guide comes when this one goes
  // (it opened on top 1.6 s later)
  function readyOver() { hideReady(); setTimeout(() => maybeGuide(false), 400); }
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setTimeout(() => { if (readyEl) captionsReady(readyEl.amhCount); }, 0));
  function hideReady() { clearTimeout(readyT); if (readyEl) { readyEl.remove(); readyEl = null; } }
  // ■ Stop: the file being transcribed now, and the rest of "Transcribe all"
  function stopCaptions() {
    if (capAll) capAll.stop = true;
    Object.keys(CAPJOBS).forEach((k) => { if (CAPJOBS[k].busy) CAPJOBS[k].stopping = true; });
    if (window.__amhCancelCaptions) window.__amhCancelCaptions();
    renderMedia();
    capSoon();
  }

  // 📝 1.88: captions when the editor asks for them — each file of the main
  // track that has sound and no captions yet, one after the other (the same
  // engine, license and free minutes as before; the edit is never touched)
  let capAll = null;          // { state: 'run' | 'model' | 'err', msg, t0 }
  async function transcribeAll() {
    if (capAll && (capAll.state === 'run' || capAll.state === 'model')) return;
    const ids = [];
    clips.forEach((c) => { const m = media[c.m]; if (m && m.audio && !m.image && !(SRC[c.m] || []).length && ids.indexOf(c.m) < 0) ids.push(c.m); });
    if (!ids.length) { capAll = { state: 'err', nosound: true, msg: tx('በዚህ ኤዲት ውስጥ ድምፅ ያለው ቪዲዮ የለም።', 'There is no video with sound in this edit.') }; showCard(); return; }
    capAll = { state: 'run', t0: Date.now(), n: ids.length, done: 0 };
    showCard();
    for (const id of ids) {
      // the Amharic model downloads first (one time): wait for it, then go on
      if (!(await modelWait())) return;
      await makeCaptions(id);
      if (capAll && capAll.stop) { capAll = null; capSoon(); return; }
      const j = CAPJOBS[id] || {};
      if (j.err && !(SRC[id] || []).length && ids.length === 1) { capAll = { state: 'err', msg: j.err, fix: j.fix }; capSoon(); return; }
      capAll = Object.assign({}, capAll, { done: capAll.done + 1 });
      capSoon();
    }
    capAll = null;
    capSoon();
  }
  // 🔧 1.95.128: the engine is blocked or damaged: repaired here, then the captions are made
  async function fixEngineHere() {
    if (typeof repairAndCheck !== 'function' || (capAll && capAll.state === 'fix')) return;
    capAll = { state: 'fix', pct: 0, msg: '' };
    capSoon();
    const r = await repairAndCheck((pct, text) => { if (capAll && capAll.state === 'fix') { capAll = { state: 'fix', pct, msg: window.L(text) }; capSoon(); } });
    if (r.ok && !r.reload) { capAll = null; Object.keys(CAPJOBS).forEach((k) => { if (CAPJOBS[k].fix) CAPJOBS[k] = { busy: false }; }); transcribeAll(); return; }
    capAll = r.ok ? { state: 'fix', pct: 1, msg: window.L(r.text) } : { state: 'err', msg: window.L(r.text), fix: !!r.again };
    capSoon();
    if (r.ok) { ST.saveProject(true); reopenRepaired(); }
  }
  const capSoon = () => { if (window.__amhScriptRender) window.__amhScriptRender(); };
  // 1.95.73: what the 📝 card says (the model download, no sound) was written
  // behind the Media tab a new video opens on: the app looked like it did nothing
  const showCard = () => { if (review.classList.contains('ed-mediamode')) setLeft(false); capSoon(); };
  const modelMissing = () => typeof MODEL_MISSING !== 'undefined' && MODEL_MISSING;
  // false: the project was closed meanwhile
  async function modelWait() {
    if (!modelMissing()) return true;
    capAll = Object.assign({ t0: Date.now(), n: 1, done: 0 }, capAll, { state: 'model' });
    showCard();
    if (typeof modelReadyForRun === 'function') modelReadyForRun(null);
    while (modelMissing()) {
      await new Promise((r) => setTimeout(r, 1500));
      capSoon();
      if (!review.classList.contains('show')) { capAll = null; return false; }
    }
    capAll = Object.assign({}, capAll, { state: 'run', t0: Date.now() });
    capSoon();
    return true;
  }
  // 💬 on a file's card: the same wait for the model, then this file
  async function captionsFor(id) {
    if (modelMissing()) {
      if (capAll && capAll.state === 'model') { showCard(); return; }
      if (!(await modelWait())) return;
      capAll = null;
    }
    await makeCaptions(id);
    capSoon();
  }
  // what the 📝 card shows: null = nothing to show (there are captions)
  function capCard() {
    if (!built) return null;
    const words = ((typeof reviewCues !== 'undefined' && reviewCues) || []).some((q) => String(q.text || '').trim());
    // 1.95.37: captions came after all (an .srt, another file): an old error is over
    if (words && capAll && capAll.state === 'err') capAll = null;
    if (words && !capAll) return null;
    return capAll || { state: 'idle' };
  }

  // a video dropped while editing joins the project (never replaces it)
  const origDropped = window.__amhDropped;
  const IMG = /\.(png|jpe?g|webp|gif|bmp)$/i;
  // 📄 1.95.20: captions from an .srt (YouTube, a translator, an earlier
  // run) - a file's own captions, in its own time, as if made here: styles,
  // the Script, the export use them. UTF-8 or UTF-16; <i> / {\an8} tags go.
  const SRT = /\.srt$/i;
  function readSrt(p) {
    const b = fs.readFileSync(p);
    let t = b[0] === 0xFF && b[1] === 0xFE ? b.toString('utf16le') : b.toString('utf8');
    t = t.replace(/^﻿/, '');
    const raw = typeof parseSrt === 'function' ? parseSrt(t) : [];
    const cues = typeof normalizeCues === 'function' ? normalizeCues(raw) : raw;
    return cues.map((c) => ({ start: Number(c.start), end: Number(c.end), text: String(c.text || '').replace(/<[^>]*>/g, '').replace(/\{\\[^}]*\}/g, '').trim() }))
      .filter((c) => c.text && c.end > c.start);
  }
  function useSrt(id, p) {
    const m = media[id];
    if (!m) return false;
    if (!p) { try { p = APP.call('dialog', ['open', tx('የ.srt ፋይል ይምረጡ', 'Choose an .srt file'), ['Subtitles (*.srt)']]); } catch (e) {} }
    if (!p) return false;
    let cues = [];
    try { cues = readSrt(p); } catch (e) {}
    if (!cues.length) { failNote('በዚህ ፋይል ካፕሽን አልተገኘም፦ ' + path.basename(p), 'No captions found in ' + path.basename(p)); return false; }
    const first = !((typeof reviewCues !== 'undefined' && reviewCues) || []).some((q) => String(q.text || '').trim());
    change('captions', () => { SRC[id] = cues; });
    CAPJOBS[id] = { busy: false };
    if (capAll && capAll.state === 'err') capAll = null;
    if (window.__amhScriptRender) window.__amhScriptRender();
    log(tx('✓ ካፕሽን ከ.srt ገብቷል፦ ', '✓ Captions from the .srt: ') + m.name + ' (' + cues.length + ')');
    // timed for another (longer) video? said, not refused
    if (m.dur && cues[cues.length - 1].end > m.dur + 2) {
      failNote('እነዚህ ካፕሽኖች ከ«' + m.name + '» በላይ ይረዝማሉ — ለሌላ ቪዲዮ ሊሆኑ ይችላሉ', 'These captions run past the end of «' + m.name + '» — they may be for another video');
    }
    if (first) captionsReady(((typeof reviewCues !== 'undefined' && reviewCues) || []).length || cues.length);
    renderMedia();
    return true;
  }
  // the file a dropped .srt is for: the clip at the playhead, else the first with sound
  const srtTarget = () => { const c = L()[cur]; if (c && media[c.m] && !media[c.m].image && media[c.m].made !== 'photo') return c.m; return Object.keys(media).find((k) => media[k].audio && !media[k].image) || null; };
  // 1.95.42: several .srt files (one per video): each to the video of its own
  // name (talk.srt -> talk.mp4, talk.am.srt too); the others to the videos
  // with no captions yet, in timeline order - before, only the first was used
  function srtsTo(srts) {
    const base = (p) => path.basename(String(p || '')).replace(/\.[^.]+$/, '').toLowerCase();
    const said = (id) => (SRC[id] || []).some((q) => String(q.text || '').trim());
    const order = [];
    L().forEach((c) => { const m = media[c.m]; if (m && m.audio && !m.image && m.made !== 'photo' && order.indexOf(c.m) < 0) order.push(c.m); });
    Object.keys(media).forEach((k) => { if (media[k].audio && !media[k].image && order.indexOf(k) < 0) order.push(k); });
    const done = [], left = [];
    const fresh = !((typeof reviewCues !== 'undefined' && reviewCues) || []).some((q) => String(q.text || '').trim());
    srts.forEach((p) => {
      const b = base(p);
      const id = order.find((k) => done.indexOf(k) < 0 && (base(media[k].path) === b || b.indexOf(base(media[k].path) + '.') === 0));
      if (id) { done.push(id); useSrt(id, p); } else left.push(p);
    });
    left.forEach((p, i) => {
      const id = srts.length === 1 ? srtTarget() : order.find((k) => done.indexOf(k) < 0 && !said(k));
      if (id) { done.push(id); useSrt(id, p); }
      else if (i === 0 && !done.length) { const t = srtTarget(); if (t) useSrt(t, p); }
    });
    // the "N captions are ready" note: all of them (it said the first file's)
    if (fresh && done.length > 1) captionsReady(((typeof reviewCues !== 'undefined' && reviewCues) || []).length);
  }
  let pendingFiles = [];
  window.__amhDropped = (paths) => {
    if (typeof reviewOpen !== 'undefined' && reviewOpen && built) {
      const srts = (paths || []).filter((p) => SRT.test(p));
      paths = (paths || []).filter((p) => !SRT.test(p));
      if (srts.length) srtsTo(srts);
      if (!paths.length) return;
      const spot = fileSpot();
      if (spot) {
        (paths || []).reduce((pr, p) => pr.then(async () => { const id = await addMedia(p); if (id) await placeAt(id, spot); }), Promise.resolve()).then(() => renderMedia());
        return;
      }
      (paths || []).reduce((pr, p) => pr.then(() => addToMedia(p)), Promise.resolve());
      return;
    }
    // 1.88: several files on the home: the first video opens the edit, the
    // others join it in their order (videos on the main track, pictures on top)
    const list = (paths || []).slice();
    const first = list.find((p) => !IMG.test(p) && !SRT.test(p));
    if (!first) { log(tx('በቪዲዮ ይጀምሩ — ምስሎቹን ከዚያ ይጨምሩ።', 'Start with a video — then add the pictures.')); return; }
    pendingFiles = list.filter((p) => p !== first);
    if (origDropped) origDropped([first]);
  };

  // ── ⚙ Clip (right) ──────────────────────────────────────────────────────
  const clipPane = el('div', 'ed-clip');
  ST.addTab('clip', () => '⚙ ' + tx('ክሊፕ', 'Clip'), clipPane);
  // ── 📱 Wide -> TikTok (1.63): keep the speaker in the frame ──────────────
  // The face finder (app/amh_faces.py, a small MIT face model on the speech
  // engine's onnxruntime) answers 2 times a second; the answers are kept with
  // the file (media[id].faces), so it runs once per file.
  const appDir = () => ((window.__AMH_APP__ || {}).appdir) || '';
  const FACEJOBS = {};
  function findFaces(id, onProgress) {
    const m = media[id];
    if (!m || !m.video) return Promise.resolve(null);
    if (m.faces && m.faces.list && m.faces.v === 2) return Promise.resolve(m.faces);
    if (FACEJOBS[id]) return FACEJOBS[id];
    FACEJOBS[id] = new Promise((resolve) => {
      const script = appDir() ? path.join(appDir(), 'amh_faces.py') : '';
      if (!script || typeof PYTHON === 'undefined' || !PYTHON || !FFMPEG) { resolve(null); return; }
      let p;
      try { p = spawn(PYTHON, ['-E', '-s', script, FFMPEG, m.path, String(m.w || 1920), String(m.h || 1080), 'people', String(m.dur || 60)], { windowsHide: true }); } catch (e) { resolve(null); return; }
      let buf = '', res = null;
      p.stdout.on('data', (d) => {
        buf += String(d);
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          const mm = /^\[faces\] ([\d.]+)/.exec(line);
          if (mm) { if (onProgress) onProgress(Number(mm[1])); continue; }
          try { const j = JSON.parse(line); if (j && j.ok) res = j; } catch (e) {}
        }
      });
      p.on('close', () => {
        if (!res && buf.trim()) { try { const j = JSON.parse(buf.trim()); if (j && j.ok) res = j; } catch (e) {} }
        if (res) { m.faces = Object.assign({ fps: res.fps, list: res.faces, cuts: res.cuts || [], v: 2 }, (res.people || []).some((x) => x && x.length > 1) ? { people: res.people } : {}); ST.saveSoon(); }
        delete FACEJOBS[id];
        resolve(res ? m.faces : null);
      });
    });
    return FACEJOBS[id];
  }
  // 1.95.27: a look at single moments of a file - where the face is, and
  // whether the picture is dark or yellow (seconds' work, even in an hour of
  // video). Kept with the file, so nothing is looked at twice.
  function lookAt(id, times, onProgress) {
    const m = media[id];
    if (!m || !m.video || m.image) return Promise.resolve(null);
    const k = m.lk || { f: [], pic: null };
    const dur = Math.max(0.1, (m.dur || 1) - 0.2);
    const want = [];
    times.map((t) => Math.round(Math.max(0, Math.min(dur, t)) * 100) / 100).sort((a, b) => a - b).forEach((t) => {
      if (!k.f.some((f) => Math.abs(f[0] - t) < 1) && !want.some((x) => Math.abs(x - t) < 1)) want.push(t);
    });
    if (!want.length && k.pic && k.pic.sg) return Promise.resolve(k);
    // (before 1.95.32 the light and the skin were not measured: once more)
    if (k.pic && !k.pic.sg) times.forEach((t) => { t = Math.round(Math.max(0, Math.min(dur, t)) * 100) / 100; if (want.length < 3 && want.indexOf(t) < 0) want.push(t); });
    const script = appDir() ? path.join(appDir(), 'amh_faces.py') : '';
    if (!want.length || !script || typeof PYTHON === 'undefined' || !PYTHON || !FFMPEG) return Promise.resolve(m.lk || null);
    return new Promise((resolve) => {
      let p, buf = '';
      try { p = spawn(PYTHON, ['-E', '-s', script, FFMPEG, m.path, String(m.w || 1920), String(m.h || 1080), 'at', want.join(',')], { windowsHide: true }); } catch (e) { resolve(m.lk || null); return; }
      p.stdout.on('data', (d) => {
        buf += String(d);
        const q = buf.match(/\[faces\] [\d.]+/g);
        if (q && onProgress) onProgress(Number(q[q.length - 1].slice(8)));
      });
      p.on('error', () => resolve(m.lk || null));
      p.on('close', () => {
        let j = null;
        try { j = JSON.parse(buf.trim().split('\n').pop()); } catch (e) {}
        if (j && j.ok) {
          const was = m.lk || { f: [], pic: null };
          m.lk = { f: was.f.concat(j.faces).sort((a, b) => a[0] - b[0]), pic: was.pic && was.pic.sg ? was.pic : j.pic || was.pic };
          ST.saveSoon();
        }
        resolve(m.lk || null);
      });
    });
  }
  // the face of a clip on the canvas, at file second s (null: none was found)
  function faceSpot(c, s) {
    const pc = pic(c), m = media[pc.m];
    if (!m) return null;
    const list = m.faces && m.faces.list && m.faces.list.length ? m.faces.list : m.lk && m.lk.f;
    const { w: W, h: H } = E.canvasSize(fmt);
    const t = s == null ? null : s + (pc.in - c.in);
    return E.faceOn(m, pc, W, H, t == null ? pc.in : t, E.faceNear(list, t, t));
  }
  // 1.95.37: on tall video with captions a zoom to the face holds the mouth
  // where it is (the point a zoom aims at stays still), so the face grows
  // upwards and the caption under the mouth stays clear
  function keepMouth(c, s, f, amt) {
    const pc = pic(c), m = media[pc.m];
    const { w: W, h: H } = E.canvasSize(fmt);
    const caps = typeof STYLE !== 'undefined' && STYLE !== 'plain' && ((typeof reviewCues !== 'undefined' && reviewCues) || []).length;
    if (!m || !f || !caps || !(H > W) || !(amt > 1.01)) return f;
    const list = m.faces && m.faces.list && m.faces.list.length ? m.faces.list : m.lk && m.lk.f;
    const t = s + (pc.in - c.in), n = E.faceNear(list, t, t);
    if (!n) return f;
    const mo = E.faceOn(m, pc, W, H, t, { cx: n.cx, cy: n.cy + 0.42 * n.fh, fh: n.fh });
    if (!mo) return f;
    const top = (E.captionY(clips, media, W, H) || 0.76) - 0.075 - 0.01;
    const need = (mo.fy * amt - top) / (amt - 1);
    return need > f.fy ? Object.assign({}, f, { fy: Math.round(Math.min(mo.fy, need) * 1000) / 1000 }) : f;
  }
  // the clip at edit time t, and that moment in its file
  function clipAt(t) {
    const c = L().find((x) => t >= x.s - 1e-3 && t < x.e) || null;
    return c ? { c, s: c.in + Math.max(0, t - c.s) * E.speedOf(c) } : null;
  }
  // a zoom just made: to the face (found now if it is not known yet)
  async function zoomToFace(id, say) {
    const z = () => zm.find((x) => x.id === id);
    const at = () => (z() ? clipAt(z().start + Math.min(0.4, E.ovLen(z()) / 2)) : null);
    let q = at();
    if (!q) return false;
    const pc = pic(q.c);
    await lookAt(pc.m, [q.s + (pc.in - q.c.in)]);
    q = at();
    const f = q && keepMouth(q.c, q.s, faceSpot(q.c, q.s), z() ? z().amt : 1);
    if (!f) return false;
    const g = Object.assign({ face: 1 }, f);
    if (say) say(g); else { zm = zm.map((x) => (x.id === id ? Object.assign({}, x, g) : x)); after(); }
    return true;
  }
  // how much of a clip's picture was a face (0-1)
  const faceShare = (m) => (m && m.faces && m.faces.list && m.faces.list.length ? m.faces.list.filter((f) => f.length > 2).length / m.faces.list.length : 0);
  // a framing for these clips (face: the camera path from the faces)
  function setFit(ids, fit) {
    change('framing', () => {
      clips = clips.map((c) => (ids.indexOf(c.id) < 0 ? c : Object.assign({}, c, fit === 'cover' ? { fit: undefined, fitAuto: undefined } : { fit, fitAuto: undefined, rf: null, rfk: null, x: 0, y: 0, scale: 1 })));
    });
    after();
  }
  // 1.95.12: a phone video added to a wide edit shows whole, on its own blur
  // (filling the frame cut off two thirds of it - heads and feet); a wide
  // clip in a tall frame keeps Fill + the "follow the face" offer
  function fitFor(m) {
    if (!m || !m.video || m.image || !m.w || !m.h) return {};
    const { w: W, h: H } = E.canvasSize(fmt);
    return W / H > (m.w / m.h) * 1.2 ? { fit: 'blur' } : {};
  }
  // the faces the camera follows: with several people, whoever speaks (1.95.31)
  const rfFaces = (m, c, W, H) => (m.faces.people || (m.faces.cuts || []).length ? E.rfList(m.faces, E.rfWindow(m, c, W, H).ww) : m.faces.list);
  function frameClips(ids, mode, pace) {
    const { w: W, h: H } = E.canvasSize(fmt);
    change('framing', () => {
      clips = clips.map((c) => {
        if (ids.indexOf(c.id) < 0) return c;
        const pc = pic(c), m = media[pc.m];
        if (!m || !m.video) return c;
        if (mode === 'off') return Object.assign({}, c, { rf: null, rfk: null });
        const n = Object.assign({}, c, { rf: { mode, pace: pace || 'normal' }, x: 0, y: 0 });
        n.rfk = mode === 'face' && m.faces ? E.rfTrack(rfFaces(m, pic(n), W, H), m, pic(n), W, H, pace || 'normal') : null;
        if (mode === 'face' && !(n.rfk && n.rfk.length)) n.rf = { mode: 'center', pace: n.rf.pace, noface: true };
        return n;
      });
      refocus();
    });
  }
  // follow the faces in these clips: find them first (once per file)
  async function followFaces(ids, pace, say) {
    const need = Array.from(new Set(clips.filter((c) => ids.indexOf(c.id) >= 0 && media[pic(c).m] && media[pic(c).m].video).map((c) => pic(c).m)));
    for (let i = 0; i < need.length; i++) {
      await findFaces(need[i], (q) => { if (say) say(Math.round(((i + q) / need.length) * 100)); });
    }
    frameClips(ids, 'face', pace);
  }
  // the camera path follows the canvas: a new format or size makes it again
  function reframeAll() {
    const { w: W, h: H } = E.canvasSize(fmt);
    clips = clips.map((c) => {
      if (!E.rfOn(c) || c.rf.mode !== 'face') return c;
      const pc = pic(c), m = media[pc.m];
      return m && m.faces ? Object.assign({}, c, { rfk: E.rfTrack(rfFaces(m, pc, W, H), m, pc, W, H, c.rf.pace) }) : c;
    });
    refocus();
  }
  // 1.95.40: a phone video in a wide frame (less than half its height would
  // show) goes whole on its own blur, as a phone video added to a wide edit
  // (1.95.12); in a taller shape again it fills the frame again. fitAuto: the
  // app chose it - a framing chosen by hand stays.
  function autoFit(list, md, f) {
    const { w: W, h: H } = E.canvasSize(f);
    return list.map((c) => {
      const pc = c.cam ? E.picClip(c, md) : c, m = md[pc.m];
      if (!m || !m.video || m.image || (c.fit && !c.fitAuto) || (c.rf && c.rf.mode && !c.rf.noface) || c.x || c.y) return c;
      const wh = E.rfWindow(m, Object.assign({}, pc, { fit: 'cover' }), W, H).wh;
      if (wh < 0.5) return c.fitAuto ? c : Object.assign({}, c, { fit: 'blur', fitAuto: 1, rf: null, rfk: null, scale: 1 });
      return c.fitAuto ? Object.assign({}, c, { fit: undefined, fitAuto: undefined }) : c;
    });
  }
  // 1.95.40: an export in another shape than the edit (a phone video for
  // YouTube 16:9, a square post): the picture follows the face for THAT
  // shape - a centre cut showed only the forehead and the eyes. A phone video
  // in a wide frame (less than half its height would show) goes whole on its
  // own blur, as a phone video added to a wide edit (1.95.12). Clips framed
  // by hand (moved, Left / Right / Centre, Whole, Blurred back) stay.
  async function fitFormat(job, say) {
    if (!job.state || !job.fmt || job.fmt === job.state.fmt) return;
    // (the videos of one press share one copy of the edit: each its own)
    const st = job.state = JSON.parse(JSON.stringify(job.state));
    const { w: W, h: H } = E.canvasSize(job.fmt);
    const pk = (c) => (c && c.cam ? E.picClip(c, st.media) : c);
    const want = (c) => {
      const pc = pk(c), m = st.media[pc.m];
      if (!m || !m.video || m.image || (c.fit && c.fit !== 'cover')) return false;
      if (c.rf && c.rf.mode && c.rf.mode !== 'face' && !c.rf.noface) return false;
      if (!(c.rf && c.rf.mode === 'face') && (c.x || c.y)) return false;
      const w = E.rfWindow(m, Object.assign({}, pc, { fit: 'cover' }), W, H);
      return w.ww < 0.9 || w.wh < 0.9 || !!(c.rf && c.rf.mode === 'face');
    };
    st.clips = autoFit(st.clips, st.media, job.fmt);
    const list = st.clips.filter(want);
    const ids = Array.from(new Set(list.map((c) => pk(c).m)));
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (media[id] && media[id].video && !(media[id].faces && media[id].faces.list)) {
        try { await findFaces(id, (q) => { if (say) say(Math.round(((i + q) / ids.length) * 100)); }); } catch (e) {}
      }
      if (media[id] && media[id].faces) st.media[id] = Object.assign({}, st.media[id], { faces: media[id].faces });
    }
    st.clips = st.clips.map((c) => {
      if (list.indexOf(c) < 0) return c;
      const pc = pk(c), m = st.media[pc.m];
      if (!m.faces || !m.faces.list) return c;
      const pace = (c.rf && c.rf.pace) || 'normal';
      const n = Object.assign({}, c, { rf: { mode: 'face', pace }, x: 0, y: 0 });
      n.rfk = E.rfTrack(rfFaces(m, pk(n), W, H), m, pk(n), W, H, pace);
      return n.rfk && n.rfk.length ? n : c;
    });
    // a zoom to the face aims at it again in this shape
    const lay = E.layout(st.clips);
    st.zm = (st.zm || []).map((z) => {
      if (!z.face) return z;
      const t = z.start + Math.min(0.4, E.ovLen(z) / 2), q = lay.find((x) => t >= x.s - 1e-3 && t < x.e);
      if (!q) return z;
      const pc = pk(q), m = st.media[pc.m];
      const fl = m && (m.faces && m.faces.list && m.faces.list.length ? m.faces.list : m.lk && m.lk.f);
      const s = q.in + Math.max(0, t - q.s) * E.speedOf(q) + (pc.in - q.in);
      const f = m && E.faceOn(m, pc, W, H, s, E.faceNear(fl, s, s));
      return f ? Object.assign({}, z, f) : z;
    });
  }
  // a zoom on the face stays on it in a new format or framing
  function refocus() {
    zm = zm.map((z) => {
      const q = z.face && clipAt(z.start + Math.min(0.4, E.ovLen(z) / 2)), f = q && faceSpot(q.c, q.s);
      return f ? Object.assign({}, z, f) : z;
    });
  }
  // the offer after a tall / square format is chosen for wide clips
  const rfOffer = el('div', 'ed-rfoffer');
  rfOffer.style.display = 'none';
  if (pv) pv.insertBefore(rfOffer, pv.firstChild);   // 1.94.98: the shape buttons moved into the control bar
  function wideClips() {
    const { w: W, h: H } = E.canvasSize(fmt);
    return clips.filter((c) => { const m = media[pic(c).m];
      // (1.95.40: and a phone video in a wide or square frame - cut top and bottom)
      if (!m || !m.video || m.image || E.rfOn(c) || (c.fit && c.fit !== 'cover') || c.x || c.y) return false;
      const w = E.rfWindow(m, c, W, H);
      return w.ww < 0.9 || (w.wh < 0.9 && w.wh >= 0.5); });
  }
  function showRfOffer() {
    const list = wideClips();
    if (!list.length) { rfOffer.style.display = 'none'; return; }
    rfOffer.textContent = '';
    rfOffer.appendChild(el('span', 'ed-rf-t', '🎯 ' + tx('ተናጋሪው ከፍሬሙ እንዳይወጣ ፊቱን ልከተል?', 'Keep the speaker in the frame — follow the face?')));
    const go = btn('st-btn primary', '🎯 ' + tx('ፊቱን ተከተል', 'Follow the face'), '', async () => {
      go.disabled = true;
      const ids = wideClips().map((c) => c.id);
      await followFaces(ids, 'normal', (pc) => { go.textContent = '⏳ ' + tx('ፊት እየፈለግሁ… ', 'Finding faces… ') + pc + '%'; });
      const n = clips.filter((c) => ids.indexOf(c.id) >= 0 && c.rf && c.rf.mode === 'face').length;
      rfOffer.textContent = '';
      rfOffer.appendChild(el('span', 'ed-rf-t', n ? '✓ ' + tx('ፊቱ በ' + n + ' ክሊፖች ይከተላል — በ⚙ ክሊፕ ይቀይሩ።', 'Following the face in ' + n + ' clip(s) — change it in ⚙ Clip.')
        : tx('ፊት አልተገኘም — መሃሉ ይታያል።', 'No face found — the centre is shown.')));
      setTimeout(() => { rfOffer.style.display = 'none'; }, 4000);
    });
    rfOffer.appendChild(go);
    rfOffer.appendChild(btn('st-btn', tx('አሁን አይደለም', 'Not now'), '', () => { rfOffer.style.display = 'none'; }));
    rfOffer.style.display = '';
  }
  // ⚙ Clip: the framing of a wide picture in a tall frame (and the other way)
  function renderFraming(c) {
    const m = media[pic(c).m];
    const { w: W, h: H } = E.canvasSize(fmt);
    if (!m || !m.video) return;
    const win = E.rfWindow(m, Object.assign({}, c, { fit: 'cover' }), W, H);
    if (win.ww > 0.97 && win.wh > 0.97) return;
    clipPane.appendChild(el('div', 'ed-sec', '📱 ' + tx('ፍሬም', 'Framing')));
    // 1.95.12 (owner: "2 or 3 videos together"): a phone video in a wide edit
    // (or the other way) - fill the frame, the whole picture, or the whole
    // picture on a blurred copy of itself
    const fit = c.fit === 'blur' || c.fit === 'contain' ? c.fit : 'cover';
    const fr = el('div', 'br-chips');
    [['cover', '▣ ' + tx('ሙሉ ገጽ', 'Fill'), tx('ፍሬሙን ይሞላል — ጠርዞቹ ይቆረጣሉ', 'Fills the frame — the edges are cut off')],
      ['blur', '▦ ' + tx('ደብዛዛ ጀርባ', 'Blurred back'), tx('ሙሉ ስዕሉ፣ ጀርባው ራሱ ደብዝዞ', 'The whole picture, on a blurred copy of itself')],
      ['contain', '▭ ' + tx('ሙሉውን', 'Whole'), tx('ሙሉ ስዕሉ፣ ጥቁር ጠርዝ', 'The whole picture, black bars')]].forEach(([v, t, tip]) => {
      fr.appendChild(btn('br-chip' + (fit === v ? ' on' : ''), t, tip, () => setFit([c.id], v)));
    });
    clipPane.appendChild(fr);
    // the clips cut the same way (taller than the frame, or wider)
    const cutKey = (w) => (w.ww < 0.97 ? 'w' : '') + (w.wh < 0.97 ? 'h' : '');
    const key = cutKey(win);
    const others = clips.filter((x) => x.id !== c.id && media[pic(x).m] && media[pic(x).m].video && !media[pic(x).m].image && cutKey(E.rfWindow(media[pic(x).m], Object.assign({}, x, { fit: 'cover' }), W, H)) === key && (x.fit || 'cover') !== fit);
    if (others.length) clipPane.appendChild(btn('st-btn', tx('ለሌሎቹ ' + (others.length + 1) + ' ተመሳሳይ ክሊፖችም', 'The same for all ' + (others.length + 1) + ' clips of this shape'), '', () => setFit(others.map((x) => x.id).concat([c.id]), fit)));
    if (fit !== 'cover') return;
    const mode = E.rfOn(c) ? c.rf.mode : 'off';
    const row = el('div', 'br-chips');
    [['face', '🎯 ' + tx('ፊቱን ተከተል', 'Follow the face')], ['center', tx('መሃል', 'Centre')], ['left', '← ' + tx('ግራ', 'Left')], ['right', tx('ቀኝ', 'Right') + ' →'], ['off', tx('በእጅ', 'By hand')]].forEach(([v, t]) => {
      row.appendChild(btn('br-chip' + (mode === v ? ' on' : ''), t, '', async () => {
        if (v === 'face') {
          const b = row.firstChild;
          b.textContent = '⏳ ' + tx('ፊት እየፈለግሁ…', 'Finding faces…');
          await followFaces([c.id], (c.rf && c.rf.pace) || 'normal', (pc) => { b.textContent = '⏳ ' + pc + '%'; });
        } else frameClips([c.id], v, (c.rf && c.rf.pace) || 'normal');
      }));
    });
    clipPane.appendChild(row);
    if (mode === 'face') {
      const s2 = el('div', 'st-seg');
      [['calm', tx('ረጋ ያለ', 'Calm')], ['normal', tx('መደበኛ', 'Normal')], ['fast', tx('ፈጣን', 'Quick')]].forEach(([v, t]) => {
        s2.appendChild(btn(((c.rf && c.rf.pace) || 'normal') === v ? 'on' : '', t, tx('ካሜራው ምን ያህል በፍጥነት ይከተላል', 'How quickly the camera follows'), () => frameClips([c.id], 'face', v)));
      });
      clipPane.appendChild(s2);
      const share = Math.round(faceShare(m) * 100);
      clipPane.appendChild(el('div', 'st-note', tx('ፊት በ' + share + '% ቪዲዮው ውስጥ ተገኝቷል። ካሜራው ፊቱ ሲርቅ ብቻ በለስላሳ ይንቀሳቀሳል።', 'A face is in ' + share + '% of the video. The camera only moves, smoothly, when the face moves away.')));
    } else if (c.rf && c.rf.noface) {
      clipPane.appendChild(el('div', 'st-note', tx('በዚህ ክሊፕ ፊት አልተገኘም — መሃሉ ይታያል።', 'No face was found in this clip — the centre is shown.')));
    }
    const all = clips.filter((x) => media[pic(x).m] && media[pic(x).m].video && x.id !== c.id);
    if (all.length && mode !== 'off') {
      clipPane.appendChild(btn('st-btn', tx('ይህን ፍሬም ለሁሉም ክሊፖች', 'This framing for all clips'), '', async () => {
        const ids = clips.map((x) => x.id);
        if (mode === 'face') await followFaces(ids, (c.rf && c.rf.pace) || 'normal');
        else frameClips(ids, mode, (c.rf && c.rf.pace) || 'normal');
      }));
    }
  }
  // 1.94.64 (E3): every edit rebuilt the ⚙ Clip panel even when its tab was
  // closed (35-139 ms with a 1,000-caption project); now it is marked and drawn
  // when the tab opens
  let inspDirty = false;
  // 1.95.35: the main clip under the playhead (the Clip tab opens on it)
  function clipHere() {
    const t = time(), l = L();
    const hit = l.find((x) => t >= x.s && t < x.e) || l[l.length - 1];
    return hit ? clips.find((x) => x.id === hit.id) : null;
  }
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('.st-tab[data-tab="clip"]') : null;
    if (!b || sel != null || !clips.length) return;
    const c = clipHere();
    if (c) { sel = c.id; renderInspector(); drawSoon(); }
  });
  function renderInspector() {
    if (clipPane.style.display === 'none') { inspDirty = true; return; }
    inspDirty = false;
    renderInspectorNow();
  }
  try { new MutationObserver(() => { if (inspDirty && clipPane.style.display !== 'none') renderInspector(); }).observe(clipPane, { attributes: true, attributeFilter: ['style'] }); } catch (e) {}
  function renderInspectorNow() {
    clipPane.textContent = '';
    setTimeout(() => {
      if (clipPane.querySelector('.ed-row:not(.simple-ok), .pro-only') && !clipPane.querySelector('.ed-simplenote')) {
        const n = el('div', 'st-note ed-simplenote', calm ? tx('ተጨማሪ ትክክለኛ ማስተካከያዎች፦ «ተጨማሪ መሣሪያዎች»፣ ከዚያ «ፕሮ»።', 'More exact settings: «More tools», then «Pro».') : tx('ተጨማሪ ትክክለኛ ማስተካከያዎች በ «ፕሮ» ውስጥ ናቸው (ከጊዜ መስመሩ በላይ)።', 'More exact settings are in «Pro» (above the timeline).'));
        clipPane.appendChild(n);
      }
    }, 0);
    const zo = zm.find((x) => x.id === sel);
    if (zo) { renderZoomInspector(zo); return; }
    const ov = ovl.find((x) => x.id === sel);
    if (ov) { renderOverlayInspector(ov); return; }
    const ti = txt.find((x) => x.id === sel);
    if (ti) { if (ti.tpl) renderTemplateInspector(ti); else renderTextInspector(ti); return; }
    const mu = mus.find((x) => x.id === sel);
    if (mu) { renderMusicInspector(mu); return; }
    const c = clips.find((x) => x.id === sel);
    if (!c) {
      const at = clipHere();
      if (at) clipPane.appendChild(btn('st-btn primary st-capcard-b', '✏ ' + tx('ይህን ክሊፕ አስተካክል', 'Edit this clip'), '', () => { sel = at.id; renderInspector(); drawSoon(); }));
    }
    if (!c) { clipPane.appendChild(el('div', 'st-note', tx('በጊዜ መስመሩ ላይ ክሊፕ ይምረጡ — ከዚያ መጠኑን፣ ቦታውንና ድምፁን እዚህ ያስተካክሉ።', 'Select a clip on the timeline — then set its size, position and volume here.'))); return; }
    const lc = L().find((x) => x.id === c.id);
    clipPane.appendChild(el('div', 'ed-cname', (media[c.m] ? media[c.m].name : '') + ' · ' + S.fmtClock(lc ? lc.e - lc.s : 0, true)));
    renderCams(c);
    renderFraming(c);
    const slider = (label, key, min, max, step, dflt, show) => {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', label));
      const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step;
      r.value = c[key] == null ? dflt : c[key];
      const val = el('span', 'ed-val', show(Number(r.value)));
      let started = false;
      r.addEventListener('input', () => {
        if (!started) { pushReviewUndo('clip'); started = true; }
        const v = Number(r.value);
        clips = clips.map((x) => (x.id === c.id ? Object.assign({}, x, { [key]: v }) : x));
        val.textContent = show(v);
        frame();
      });
      r.addEventListener('change', () => { started = false; ST.saveSoon(); drawSoon(); });
      row.appendChild(r); row.appendChild(val);
      clipPane.appendChild(row);
    };
    clipPane.appendChild(el('div', 'ed-sec pro-only', tx('ቦታና መጠን', 'Size and position')));
    slider(tx('መጠን', 'Size'), 'scale', 0.5, 3, 0.01, 1, (v) => Math.round(v * 100) + '%');
    slider('X', 'x', -0.5, 0.5, 0.005, 0, (v) => Math.round(v * 100));
    slider('Y', 'y', -0.5, 0.5, 0.005, 0, (v) => Math.round(v * 100));
    clipPane.appendChild(el('div', 'ed-sec', tx('ድምፅ', 'Sound')));
    // (1.95.16: up to 400 % once Even out raised a quiet clip past 200 %)
    slider(tx('ድምፅ', 'Volume'), 'volume', 0, Number(c.volume) > 2 ? 4 : 2, 0.01, 1, (v) => Math.round(v * 100) + '%');
    clipPane.lastChild.classList.add('simple-ok');
    renderPicture(c);
    renderFx(c);
    const row = el('div', 'st-row');
    row.appendChild(btn('st-btn', tx('ወደ መጀመሪያው መልስ', 'Reset'), '', () => change('clip', () => {
      clips = clips.map((x) => (x.id === c.id ? Object.assign({}, x, { scale: 1, x: 0, y: 0, volume: 1, speed: 1, col: null }) : x));
    })));
    row.appendChild(btn('st-btn', '✂ ' + tx('ቁረጥ (S)', 'Split (S)'), '', splitHere));
    row.appendChild(btn('st-btn', '🗑 ' + tx('ሰርዝ', 'Delete'), '', deleteSel));
    clipPane.appendChild(row);
  }

  // ── 🖼 Picture (1.72): crop, turn, flip, straighten, freeze, reverse, ramps ──
  const RAMPN = () => ({
    slowmid: ['🐢', tx('መሃሉ ቀስ', 'Slow-mo middle')], speedup: ['🚀', tx('እየፈጠነ', 'Speed up')], slowdown: ['🛬', tx('እየቀዘቀዘ', 'Slow down')],
    montage: ['🎞', tx('ሞንታዥ', 'Montage')], hero: ['🦸', tx('የጀግና ቅጽበት', 'Hero moment')], bullet: ['🎯', tx('ቡሌት ታይም', 'Bullet time')],
  });
  function renderPicture(c) {
    const m = media[pic(c).m];
    if (!m || !m.video) return;
    const set = (label, props) => change(label, () => { clips = clips.map((x) => (x.id === c.id ? Object.assign({}, x, props) : x)); });
    clipPane.appendChild(el('div', 'ed-sec', '🖼 ' + tx('ምስል', 'Picture')));
    const r1 = el('div', 'ed-pic simple-ok');
    const k = E.cropOf(c);
    const cropped = k.l || k.t || k.r || k.b;
    r1.appendChild(btn('st-btn' + (cropped ? ' on' : ''), '✂ ' + tx('ቆርጠህ አውጣ', 'Crop'), tx('በምስሉ ላይ ጠርዞቹን ይጎትቱ', 'Drag the edges on the picture'), () => startCrop(c.id)));
    r1.appendChild(btn('st-btn', '⟲', tx('90° ወደ ግራ አዙር', 'Turn 90° left'), () => set('turn', { rot: (E.rotOf(c) + 270) % 360 })));
    r1.appendChild(btn('st-btn', '⟳', tx('90° ወደ ቀኝ አዙር', 'Turn 90° right'), () => set('turn', { rot: (E.rotOf(c) + 90) % 360 })));
    r1.appendChild(btn('st-btn' + (c.flipH ? ' on' : ''), '⇋', tx('በአግድም ገልብጥ (መስታወት)', 'Flip left-right (mirror)'), () => set('flip', { flipH: !c.flipH })));
    r1.appendChild(btn('st-btn' + (c.flipV ? ' on' : ''), '⇵', tx('ከላይ ወደ ታች ገልብጥ', 'Flip upside down'), () => set('flip', { flipV: !c.flipV })));
    clipPane.appendChild(r1);
    // straighten: a slider (whole degrees), zoomed in so no corner is empty
    const row = el('div', 'ed-row');
    row.appendChild(el('span', 'ed-lab', tx('አቅና', 'Straighten')));
    const r = el('input'); r.type = 'range'; r.min = -45; r.max = 45; r.step = 0.5; r.value = E.tiltOf(c);
    const val = el('span', 'ed-val', E.tiltOf(c) + '°');
    let started = false;
    r.addEventListener('input', () => {
      if (!started) { pushReviewUndo('straighten'); started = true; }
      clips = clips.map((x) => (x.id === c.id ? Object.assign({}, x, { tilt: Number(r.value) }) : x));
      val.textContent = r.value + '°';
      frame();
    });
    r.addEventListener('change', () => { started = false; ST.saveSoon(); drawSoon(); });
    r.addEventListener('dblclick', () => set('straighten', { tilt: 0 }));
    row.appendChild(r); row.appendChild(val);
    clipPane.appendChild(row);
    if (E.picOn(c)) clipPane.appendChild(btn('st-link', '↺ ' + tx('ምስሉን ወደ መጀመሪያው መልስ', 'Put the picture back'), '', () => set('picture', { crop: null, rot: 0, tilt: 0, flipH: false, flipV: false })));
    // ⏸ freeze · ⏪ reverse
    const r2 = el('div', 'ed-pic simple-ok');
    const fz = el('span', 'st-seg');
    [1, 2, 3, 5].forEach((d) => fz.appendChild(btn('', d + ' ' + tx('ሰ', 's'), tx('በማጫወቻው ቦታ ያለውን ፍሬም ለ ' + d + ' ሰከንድ አቁም', 'Hold the frame at the playhead for ' + d + ' s'), () => freezeFrame(c.id, d))));
    r2.appendChild(el('span', 'ed-lab2', '⏸ ' + tx('ፍሬም አቁም', 'Freeze')));
    r2.appendChild(fz);
    r2.appendChild(btn('st-btn' + (c.revOf ? ' on' : ''), '⏪ ' + (c.revOf ? tx('ወደ ቀጥታ', 'Play forward') : tx('ወደኋላ', 'Reverse')), tx('ክሊፑን ወደኋላ አጫውት', 'Play the clip backwards'), () => reverseClip(c.id)));
    clipPane.appendChild(r2);
    // ⏩ speed (1.95.0: before the ramps and in Simple too - a plain 2× is
    // easier than a ramp, and Simple showed the ramps but not the speed)
    clipPane.appendChild(el('div', 'ed-sec', '⏩ ' + tx('ፍጥነት', 'Speed')));
    const srow = el('div', 'st-seg ed-speeds');
    SPEEDS.forEach((k) => srow.appendChild(btn(E.speedOf(c) === k ? 'on' : '', k + '×', '', () => change('speed', () => {
      const old = clips; clips = clips.map((x) => (x.id === c.id ? Object.assign({}, x, { speed: k }) : x)); follow(old);
    }))));
    clipPane.appendChild(srow);
    if (E.speedOf(c) !== 1) clipPane.appendChild(el('div', 'st-note', tx('ድምፁ የራሱን ቅላጼ ይይዛል፤ ካፕሽኖቹ ከቃላቱ ጋር ይሄዳሉ።', 'The voice keeps its pitch; the captions stay on their words.')));
    // 🎢 speed ramps
    clipPane.appendChild(el('div', 'ed-sec', '🎢 ' + tx('የፍጥነት ኩርባ', 'Speed ramp')));
    const rg = el('div', 'ed-ramps simple-ok');
    const N = RAMPN();
    Object.keys(E.RAMPS).forEach((id) => {
      const b = btn('ed-ramp' + (c.ramp && c.ramp.name === id ? ' on' : ''), '', N[id][1], () => rampClip(c.id, id));
      b.appendChild(rampSvg(E.RAMPS[id]));
      b.appendChild(el('span', 'ed-ramp-n', N[id][1]));
      rg.appendChild(b);
    });
    clipPane.appendChild(rg);
    if (c.ramp) clipPane.appendChild(btn('st-link', '↺ ' + tx('መደበኛ ፍጥነት', 'Normal speed'), '', () => change('speed', () => { const old = clips; clips = E.unRamp(clips, c.ramp.g); follow(old); })));
  }
  // a little drawing of the curve (speed over time)
  function rampSvg(R) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 60 24'); svg.setAttribute('class', 'ed-ramp-svg');
    const y = (k) => 22 - (Math.log2(k) + 2) / 4 * 20;
    const pts = R.map((k, i) => [(i + 0.5) / R.length * 60, y(k)]);
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M0 ' + pts[0][1] + ' ' + pts.map((q) => 'L' + q[0].toFixed(1) + ' ' + q[1].toFixed(1)).join(' ') + ' L60 ' + pts[pts.length - 1][1]);
    svg.appendChild(path);
    return svg;
  }
  function rampClip(id, name) {
    pause();
    change('speed ramp', () => {
      const old = clips;
      let c = clips.find((x) => x.id === id);
      if (c && c.ramp) { clips = E.unRamp(clips, c.ramp.g); c = clips.find((x) => x.id === id); }
      if (!c) return;
      clips = [].concat.apply([], clips.map((x) => (x.id === id ? E.rampPieces(x, name, newId) : [x])));
      follow(old);
    });
    const lc = L().find((x) => x.id === id);
    if (lc) seek(lc.s);
  }
  // ── 🎥 several cameras, one talk (1.95.24) ───────────────────────────────
  // One click: the files that filmed the same talk are found by their sound
  // (app/amh_sync.py) and put in step, the best sound is kept for all of them,
  // and the picture goes to whoever speaks. One ↶ takes it back. A shot's
  // camera can be changed in ⚙ Clip.
  const CAMCOL = ['#e0a03c', '#5fb36a', '#b074d8', '#d86a6a'];
  let CAMJOB = null, CAMNOTE = '', CAMLEV = {};
  const fileish = (id) => { const m = media[id]; return m && !m.image && !m.made && !m.sfx && m.audio && !OFFLINE[id]; };
  // files that could be cameras (or a sound recorder) of one talk
  function camFiles() {
    const vids = Object.keys(media).filter((id) => fileish(id) && media[id].video && media[id].dur >= 8);
    if (!vids.length) return [];
    const longest = Math.max.apply(null, vids.map((id) => media[id].dur));
    const snds = Object.keys(media).filter((id) => fileish(id) && !media[id].video && media[id].dur >= Math.max(20, longest * 0.5));
    return vids.concat(snds).slice(0, 8);
  }
  // the cameras that go with a sound file (it is the first one when it has a picture)
  function camsOf(snd) {
    const out = media[snd] && media[snd].video ? [snd] : [];
    Object.keys(media).forEach((id) => { const q = media[id].sync; if (q && q.m === snd && id !== snd && media[id].video) out.push(id); });
    return out;
  }
  // 1, 2, 3: the camera a clip shows (0 = not a several-camera clip)
  function camNo(c) {
    if (!c || (media[c.m] || {}).made) return 0;
    const list = camsOf(c.m);
    return list.length > 1 || (list.length && list[0] !== c.m) ? list.indexOf(pic(c).m) + 1 : 0;
  }
  function runSync(ids, say) {
    return new Promise((resolve) => {
      const script = appDir() ? path.join(appDir(), 'amh_sync.py') : '';
      if (!script || typeof PYTHON === 'undefined' || !PYTHON || !FFMPEG) { resolve(null); return; }
      let p;
      try { p = spawn(PYTHON, ['-E', '-s', script, FFMPEG].concat(ids.map((id) => (media[id].video ? '' : 'audio:') + media[id].path)), { windowsHide: true }); } catch (e) { resolve(null); return; }
      let buf = '', res = null;
      const line = (x) => {
        const q = /^.sync. ([0-9.]+)/.exec(x);
        if (q) { if (say) say(Number(q[1])); return; }
        try { const j = JSON.parse(x); if (j && typeof j.ok === 'boolean') res = j; } catch (e) {}
      };
      p.stdout.on('data', (d) => {
        buf += String(d);
        let i;
        while ((i = buf.indexOf(String.fromCharCode(10))) >= 0) { line(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
      });
      p.on('error', () => resolve(null));
      p.on('close', () => { if (buf.trim()) line(buf.trim()); resolve(res && res.ok ? res : null); });
    });
  }
  // the cameras put on the track: shots by who speaks, else a calm rhythm
  function cutCameras(snd, pace) {
    const K = CAMLEV[snd];
    if (!K) return null;
    const ids = camsOf(snd), dur = media[snd].dur;
    const cams = ids.map((id) => {
      const q = id === snd ? { off: 0, ppm: 0 } : media[id].sync;
      return { id, from: -E.camOff(q, 0), to: Math.min(dur, media[id].dur - E.camOff(q, dur)) };
    });
    cams.forEach((c) => { c.from = Math.max(0, c.from); if (c.to >= dur - 0.15) c.to = dur; });
    const r = E.camShots({ dur, hz: K.hz, snd, lev: K.lev, cams, pace });
    const sync = {};
    ids.forEach((id) => { if (id !== snd) sync[id] = media[id].sync; });
    pause();
    const at = time();
    change('cameras', () => {
      // none of them on the track yet: the whole talk, at the end
      const grp = [snd].concat(ids);
      let list = clips;
      if (!list.some((c) => grp.indexOf(c.m) >= 0)) {
        const a = Math.max(0, Math.min.apply(null, cams.map((c) => c.from))), b = Math.max.apply(null, cams.map((c) => c.to));
        list = list.concat([{ id: newId(), m: snd, in: Math.round(a * 1000) / 1000, out: Math.round(b * 1000) / 1000 }]);
      }
      const done = E.applyCams(list, snd, sync, r.shots, media, newId);
      clips = done.clips.map((c) => {
        if (c.m !== snd) return c;
        // the new camera's own framing
        const n = Object.assign({}, c);
        const f = fitFor(media[pic(c).m]).fit;
        if (c.cam || c.fit === 'blur') n.fit = f;
        if (c.cam && c.crop) n.crop = null;
        if (E.rfOn(n) && n.rf.mode === 'face') { n.rf = null; n.rfk = null; n._face = c.rf.pace || 'normal'; }
        return n;
      });
      follow(done.old);
      mus = mus.filter((o) => grp.indexOf(o.m) < 0);          // the recorder's sound is the voice, not music
      // captions made on another camera's sound go with the talk
      if (!(SRC[snd] || []).length) {
        const from = ids.find((id) => (SRC[id] || []).length);
        if (from) {
          const mv = (t) => Math.round((t - E.camOff(media[from].sync, t)) * 1000) / 1000;
          SRC[snd] = SRC[from].map((q) => { const n = Object.assign({}, q, { start: mv(q.start), end: mv(q.end) }); if (q.wt) n.wt = q.wt.map((w) => [mv(w[0]), mv(w[1])]); return n; }).filter((q) => q.end > 0);
        }
      }
    });
    const face = clips.filter((c) => c._face);
    clips.forEach((c) => { delete c._face; });
    if (face.length) followFaces(face.map((c) => c.id), 'normal');
    sel = null; picks = [];
    fitted = false; view = S.fitView(total(), width());
    seek(Math.min(at, Math.max(0, total() - 0.1)));
    after(); renderMedia();
    const all = L().filter((c) => c.m === snd);
    return { by: r.by, shots: all.length, cams: ids.length };
  }
  async function syncCameras() {
    if (CAMJOB) return;
    const ids = camFiles();
    if (ids.length < 2) return;
    pause();
    const job = CAMJOB = { pc: 0 };
    CAMNOTE = '';
    renderMedia();
    const res = await runSync(ids, (q) => { job.pc = Math.round(q * 100); if (job.el && job.el.isConnected) job.el.textContent = '⏳ ' + tx('ድምፁን እያዛመድኩ… ', 'Matching the sound… ') + job.pc + '%'; });
    if (CAMJOB !== job) return;                              // another project was opened meanwhile
    CAMJOB = null;
    const vids = res ? res.files.filter((f) => media[ids[f.i]] && media[ids[f.i]].video) : [];
    if (!res || !vids.length || res.files.length < 2) {
      CAMNOTE = '⚠ ' + (res ? tx('እነዚህ ቪዲዮዎች አንድ ንግግር አይመስሉም — ድምፃቸው አልተዛመደም። ሁሉም ካሜራዎች ድምፅ መቅረጽ አለባቸው።', 'These videos do not sound like the same talk. Every camera must record sound.')
        : tx('ድምፁን ማንበብ አልተቻለም። እንደገና ይሞክሩ።', 'The sound could not be read. Please try again.'));
      renderMedia(); renderInspector();
      return;
    }
    const snd = ids[res.ref];
    Object.keys(media).forEach((id) => { if (media[id].sync && (media[id].sync.m === snd || ids.indexOf(id) >= 0)) delete media[id].sync; });
    const lev = {};
    res.files.forEach((f) => { const id = ids[f.i]; lev[id] = f.lev; if (id !== snd) media[id].sync = { m: snd, off: f.off, ppm: f.ppm }; });
    CAMLEV[snd] = { hz: res.hz, lev };
    const r = cutCameras(snd, 'normal');
    const lost = ids.filter((id, i) => !res.files.some((f) => f.i === i)).map((id) => media[id].name);
    CAMNOTE = '✓ ' + camSaid(r, snd) + (lost.length ? ' ' + tx('ያልተዛመዱ፦ ', 'Not the same talk: ') + lost.join(', ') + tx('።', '.') : '');
    renderMedia();
    if (E.canvasSize(fmt).w < E.canvasSize(fmt).h) showRfOffer();
  }
  function camSaid(r, snd) {
    return tx(r.cams + ' ካሜራዎች፣ ' + r.shots + ' ቀረጻዎች — ' + (r.by === 'voice' ? 'የሚናገረው ይታያል' : 'በንግግሩ እረፍቶች ይቀየራል') + '። ድምፁ ከ «' + media[snd].name + '» ነው።',
      r.cams + ' cameras, ' + r.shots + ' shots — ' + (r.by === 'voice' ? 'showing whoever speaks' : 'changing at the pauses') + '. The sound is from "' + media[snd].name + '".');
  }
  const CAMPACE = () => [['calm', tx('ረጋ ያለ', 'Calm')], ['normal', tx('መደበኛ', 'Normal')], ['fast', tx('ፈጣን', 'Quick')]];
  function paceRow(snd) {
    const row = el('div', 'br-chips');
    CAMPACE().forEach(([v, t]) => row.appendChild(btn('br-chip', t, tx('ካሜራው ምን ያህል ቶሎ ቶሎ ይቀየራል', 'How often the camera changes'), () => {
      const r = cutCameras(snd, v);
      if (r) CAMNOTE = '✓ ' + camSaid(r, snd);
      renderMedia(); renderInspector();
    })));
    return row;
  }
  // 📁 Media: the one-click card (with two files that could be one talk)
  function camCard() {
    const ids = camFiles();
    if (ids.length < 2) return null;
    const snd = Object.keys(media).find((id) => camsOf(id).length && clips.some((c) => c.m === id && camNo(c) > 0));
    const box = el('div', 'ed-mcams');
    box.appendChild(el('div', 'ed-mcams-t', '🎥 ' + tx('አንድ ንግግር በ2 ወይም ከዚያ በላይ ካሜራ?', 'One talk, 2 or more cameras?')));
    if (!CAMNOTE && !snd) box.appendChild(el('div', 'st-note', tx('ቪዲዮዎቹን በድምፃቸው ያዛምዳል፤ ከዚያ የሚናገረውን ሰው ካሜራ ያሳያል።', 'Lines the videos up by their sound, then shows the camera of whoever speaks.')));
    if (CAMNOTE) box.appendChild(el('div', 'st-note ed-mcams-n', CAMNOTE));
    const b = btn('st-btn' + (snd || CAMJOB ? '' : ' primary'), CAMJOB ? '⏳ ' + tx('ድምፁን እያዛመድኩ… ', 'Matching the sound… ') + CAMJOB.pc + '%' : snd ? '↻ ' + tx('እንደገና አዛምድ', 'Match again') : '🎥 ' + tx('ካሜራዎቹን አቀናብር', 'Switch the cameras for me'), '', () => syncCameras());
    b.disabled = !!CAMJOB;
    if (CAMJOB) CAMJOB.el = b;
    if (snd && CAMLEV[snd] && !CAMJOB) box.appendChild(paceRow(snd));
    box.appendChild(b);
    return box;
  }
  // ⚙ Clip: this shot's camera
  function renderCams(c) {
    if (!camNo(c)) return;
    const snd = c.m, shown = pic(c).m;
    clipPane.appendChild(el('div', 'ed-sec', '🎥 ' + tx('ካሜራ', 'Camera')));
    const row = el('div', 'br-chips');
    camsOf(snd).forEach((id, i) => {
      const cam = id === snd ? null : { m: id, off: E.camOff(media[id].sync, (c.in + c.out) / 2) };
      const can = !cam || pic(Object.assign({}, c, { cam })).m === id;      // it was filming then
      const b = btn('br-chip' + (shown === id ? ' on' : ''), (i + 1) + ' · ' + media[id].name, can ? '' : tx('ይህ ካሜራ በዚህ ጊዜ እየቀረጸ አልነበረም', 'This camera was not filming at that moment'), () => {
        change('camera', () => {
          clips = clips.map((x) => (x.id !== c.id ? x : Object.assign({}, x, { cam, rf: null, rfk: null, crop: null, fit: fitFor(media[id]).fit })));
        });
      });
      b.disabled = !can;
      row.appendChild(b);
    });
    clipPane.appendChild(row);
    clipPane.appendChild(el('div', 'st-note', tx('ካሜራውን በመሃል ለመቀየር መጀመሪያ ይቁረጡ (S)።', 'To change the camera midway, split first (S).')));
  }
  // 🎚 1.95.14 Even out the clips: the loudness of each main clip with sound
  // (ffmpeg ebur128 over its own part of the file), then one volume each so
  // they all sit at the middle clip's level (-12 dB .. +6 dB). One ↶.
  const LUFS = {};
  const levelable = () => clips.filter((c) => { const m = media[c.m]; return m && m.audio && !m.image && m.made !== 'photo' && m.made !== 'freeze' && c.volume !== 0 && !OFFLINE[c.m]; });
  function measureLufs(c) {
    const m = media[c.m];
    const key = c.m + '|' + c.in + '|' + c.out;
    if (LUFS[key] !== undefined) return Promise.resolve(LUFS[key]);
    return new Promise((resolve) => {
      execFile(FFMPEG, ['-hide_banner', '-nostats', '-ss', String(c.in), '-t', String(Math.max(0.1, c.out - c.in)), '-i', m.path, '-vn', '-af', 'ebur128=framelog=quiet:peak=true', '-f', 'null', '-'],
        { timeout: 5 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 }, (err, so, se) => {
          const last = (re) => { const all = String(se || '').match(re); return all && all.length ? parseFloat(all[all.length - 1].replace(/^[^-0-9]*/, '')) : NaN; };
          const v = last(/I:\s+(-?[0-9.]+) LUFS/g);
          // 1.95.16: the true peak too - how far a quiet clip can be raised without clipping
          const tp = last(/Peak:\s+(-?[0-9.]+|-inf) dBFS/g);
          LUFS[key] = isFinite(v) && v > -50 ? { i: v, tp: isFinite(tp) ? tp : 0 } : null;       // silence / no sound: left as it is
          resolve(LUFS[key]);
        });
    });
  }
  async function evenOut(b) {
    const g = await clipGains((k, n) => { if (b) b.textContent = '⏳ ' + tx('እየለካሁ…', 'Measuring…') + ' ' + k + ' / ' + n; });
    if (!g) { renderSound(); return; }
    const { gain, most } = g;
    change('even out', () => { clips = clips.map((c) => (gain[c.id] != null ? Object.assign({}, c, { volume: gain[c.id] }) : c)); });
    after();
    hint.textContent = '✓ ' + tx(Object.keys(gain).length + ' ክሊፖች እኩል ሆኑ (እስከ ' + Math.round(most) + ' dB)', Object.keys(gain).length + ' clips evened out (up to ' + Math.round(most) + ' dB)');
    setTimeout(() => { if (/✓/.test(hint.textContent)) hint.textContent = ''; }, 5000);
  }
  // -> { gain: { clip id: volume }, most: dB } or null (fewer than two with sound)
  async function clipGains(say) {
    const list = levelable();
    const got = [];
    for (let k = 0; k < list.length; k++) {
      if (say) say(k + 1, list.length);
      got.push(await measureLufs(list[k]));
    }
    const vals = got.filter((v) => v != null).map((v) => v.i).sort((x, y) => x - y);
    if (vals.length < 2) return null;
    // 1.95.16: up to +12 dB (was +6 - a very quiet camera stayed quiet), never
    // past -1 dB true peak (no clipping); when a quiet clip cannot reach the
    // middle level, the level is lowered to where it can (as long as the loud
    // ones can come down that far)
    const up = (v) => Math.max(0, Math.min(12, -1 - v.tp));
    let target = vals[Math.floor((vals.length - 1) / 2)];
    got.forEach((v) => { if (v != null) target = Math.min(target, v.i + up(v)); });
    target = Math.max(target, vals[vals.length - 1] - 12);
    const gain = {};
    let most = 0;
    list.forEach((c, k) => {
      if (got[k] == null) return;
      const db = Math.max(-12, Math.min(up(got[k]), target - got[k].i));
      gain[c.id] = Math.round(Math.pow(10, db / 20) * 100) / 100;
      most = Math.max(most, Math.abs(db));
    });
    return { gain, most };
  }
  // a made clip (freeze / reverse): kept with the projects, made once
  const madeDir = () => path.join(ST.projDir(), 'made');
  function runMake(args, t0) {
    return new Promise((resolve, reject) => {
      execFile(FFMPEG, args, { timeout: 30 * 60 * 1000 }, (err) => { if (err) reject(err); else resolve(); });
      void t0;
    });
  }
  // 1.95.12 (owner: "2 or 3 videos together"): a photo on the main track, in
  // order with the videos (a wedding: shots and photos). Made once into a
  // still clip (like ⏸ Freeze), so trimming, transitions, the look and the
  // export treat it as any shot. It shows 4 s and can be stretched to 20 s.
  const PHOTO_LEN = 20, PHOTO_SHOW = 4;
  async function photoMain(id, idx) {
    const m = media[id];
    if (!m || !m.image) return null;
    hint.textContent = '⏳ ' + tx('ፎቶው እየገባ ነው…', 'Adding the photo…');
    try {
      if (!fs.existsSync(madeDir())) fs.mkdirSync(madeDir(), { recursive: true });
      let mt = 0;
      try { mt = fs.statSync(m.path).mtimeMs; } catch (e) {}
      const key = crypto.createHash('sha1').update(m.path + '|' + mt).digest('hex').slice(0, 12);
      const out = path.join(madeDir(), 'photo_' + key + '.mp4');
      if (!fs.existsSync(out)) {
        const k = Math.min(1, 3840 / Math.max(m.w || 1920, m.h || 1080));
        const tw = Math.max(2, Math.round((m.w || 1920) * k / 2) * 2), th = Math.max(2, Math.round((m.h || 1080) * k / 2) * 2);
        await runMake(['-v', 'error', '-y', '-loop', '1', '-framerate', '30', '-i', m.path, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
          '-t', String(PHOTO_LEN), '-vf', 'scale=' + tw + ':' + th + ',format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-tune', 'stillimage', '-crf', '16',
          '-c:a', 'aac', '-shortest', out]);
      }
      const mid = await addMedia(out);
      if (!mid) throw new Error('no clip');
      media[mid].made = 'photo'; media[mid].from = id; media[mid].name = m.name;
      const cid = newId();
      const old = clips;
      idx = Math.max(0, Math.min(clips.length, idx == null ? clips.length : idx));
      change('add photo', () => {
        clips = clips.slice(0, idx).concat([Object.assign({ id: cid, m: mid, in: 0, out: PHOTO_SHOW, volume: 0 }, fitFor(media[mid]))], clips.slice(idx));
        follow(old);
      });
      sel = cid; picks = [];
      hint.textContent = '';
      fitted = false; view = S.fitView(total(), width());
      after();
      return cid;
    } catch (e) {
      hint.textContent = '';
      failNote('ፎቶው ሊገባ አልቻለም፦ ' + m.name, 'The photo could not be added: ' + m.name, e);
      return null;
    }
  }
  // ⏸ hold the frame under the playhead for d seconds (a short clip of that frame)
  async function freezeFrame(id, d) {
    pause();
    const c = clips.find((x) => x.id === id);
    const lc = L().find((x) => x.id === id);
    if (!c || !lc) return;
    let t = time();
    if (t < lc.s || t > lc.e) t = lc.s;
    const pc = pic(c);
    const m = media[pc.m];
    const src = Math.min(pc.out - 0.04, pc.in + (t - lc.s) * E.speedOf(c));
    if (OFFLINE[pc.m]) { hint.textContent = tx('ፋይሉ የለም', 'The file is missing'); return; }
    hint.textContent = '⏳ ' + tx('ፍሬሙ እየተሰራ ነው…', 'Making the frame…');
    try {
      if (!fs.existsSync(madeDir())) fs.mkdirSync(madeDir(), { recursive: true });
      const key = crypto.createHash('sha1').update(m.path + '|' + src.toFixed(3) + '|' + d).digest('hex').slice(0, 12);
      const png = path.join(os.tmpdir(), 'amh_fz_' + key + '.png');
      const out = path.join(madeDir(), 'freeze_' + key + '.mp4');
      if (!fs.existsSync(out)) {
        await runMake(['-v', 'error', '-y', '-ss', src.toFixed(3), '-i', m.path, '-frames:v', '1', png]);
        await runMake(['-v', 'error', '-y', '-loop', '1', '-framerate', '30', '-i', png, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
          '-t', String(d), '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out]);
        try { fs.unlinkSync(png); } catch (e) {}
      }
      const mid = await addMedia(out);
      if (!mid) throw new Error('no clip');
      media[mid].made = 'freeze';
      const fresh = newId();
      change('freeze frame', () => {
        const old = clips;
        const look = { scale: c.scale, x: c.x, y: c.y, col: c.col, crop: c.crop, rot: c.rot, tilt: c.tilt, flipH: c.flipH, flipV: c.flipV, fit: c.fit };
        clips = E.insertClips(clips, t, [Object.assign({ id: fresh, m: mid, in: 0, out: Math.round(Math.min(d, media[mid].dur || d) * 1000) / 1000, volume: 0 }, look)], newId);
        follow(old, [fresh]);
      });
      sel = fresh; picks = [];
      hint.textContent = '⏸ ' + tx('ፍሬሙ ቆሟል — ', 'Frame held — ') + d + ' ' + tx('ሰከንድ', 's');
      setTimeout(() => { if (/⏸/.test(hint.textContent)) hint.textContent = ''; }, 2500);
      renderInspector(); seek(t + 0.01);
    } catch (e) { hint.textContent = '⚠ ' + tx('ፍሬሙን ማቆም አልተቻለም', 'Could not hold the frame'); }
  }
  // ⏪ backwards: the clip's part made into a reversed copy (5 s pieces, so a
  // long clip never needs all its frames in memory); again = forward again
  async function reverseClip(id) {
    pause();
    const c = clips.find((x) => x.id === id);
    if (!c) return;
    if (c.revOf) { change('reverse', () => { clips = clips.map((x) => (x.id === id ? Object.assign({}, x, c.revOf, { revOf: null }) : x)); }); renderInspector(); return; }
    const pc = pic(c);
    const m = media[pc.m];
    const len = pc.out - pc.in;
    if (len > 120) { hint.textContent = tx('ወደኋላ እስከ 2 ደቂቃ ብቻ — መጀመሪያ ይቁረጡት (S)', 'Reverse works up to 2 minutes — split it first (S)'); return; }
    try {
      if (!fs.existsSync(madeDir())) fs.mkdirSync(madeDir(), { recursive: true });
      const key = crypto.createHash('sha1').update(m.path + '|' + pc.in.toFixed(3) + '|' + pc.out.toFixed(3)).digest('hex').slice(0, 12);
      const out = path.join(madeDir(), 'reverse_' + key + '.mp4');
      if (!fs.existsSync(out)) {
        const parts = [];
        const n = Math.ceil(len / 5);
        for (let i = 0; i < n; i++) {
          hint.textContent = '⏳ ' + tx('ወደኋላ እየተሰራ ነው… ', 'Reversing… ') + Math.round(i / n * 100) + '%';
          const a = pc.in + i * 5, dd = Math.min(5, pc.out - a);
          const pp = path.join(os.tmpdir(), 'amh_rev_' + key + '_' + i + '.mp4');
          const audio = m.audio ? ['-af', 'areverse', '-c:a', 'aac', '-b:a', '192k'] : ['-an'];
          await runMake(['-v', 'error', '-y', '-ss', a.toFixed(3), '-t', dd.toFixed(3), '-i', m.path, '-vf', 'reverse'].concat(audio, ['-c:v', 'libx264', '-preset', 'medium', '-crf', '15', '-pix_fmt', 'yuv420p', pp]));
          parts.push(pp);
        }
        const list = path.join(os.tmpdir(), 'amh_rev_' + key + '.txt');
        fs.writeFileSync(list, parts.slice().reverse().map((x) => "file '" + x.replace(/\\/g, '/').replace(/'/g, "'\\''") + "'").join('\n'), { encoding: 'utf8' });
        await runMake(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', out]);
        parts.concat([list]).forEach((x) => { try { fs.unlinkSync(x); } catch (e) {} });
      }
      const mid = await addMedia(out);
      if (!mid) throw new Error('no clip');
      media[mid].made = 'reverse';
      change('reverse', () => {
        clips = clips.map((x) => (x.id === id ? Object.assign({}, x, { m: mid, in: 0, out: Math.round(Math.min(len, media[mid].dur || len) * 1000) / 1000, revOf: { m: c.m, in: c.in, out: c.out } }) : x));
      });
      hint.textContent = '⏪ ' + tx('ወደኋላ ይጫወታል', 'Plays backwards');
      setTimeout(() => { if (/⏪/.test(hint.textContent)) hint.textContent = ''; }, 2500);
      renderInspector();
      const lc = L().find((x) => x.id === id);
      if (lc) seek(lc.s);
    } catch (e) { hint.textContent = '⚠ ' + tx('ወደኋላ ማድረግ አልተቻለም', 'Could not reverse it'); }
  }

  // ── ✂ crop on the picture ──────────────────────────────────────────────
  // The whole picture is shown (as turned / flipped); a frame with 8 handles
  // and thirds lines is dragged; a ratio chip locks its shape. ✓ keeps it.
  let cropLayer = null, cropBar = null;
  const RATIOS = () => [['free', tx('ነጻ', 'Free')], ['frame', tx('ፍሬሙ', 'Frame') + ' ' + fmt], ['orig', tx('የመጀመሪያው', 'Original')], ['16:9', '16:9'], ['9:16', '9:16'], ['1:1', '1:1'], ['4:5', '4:5']];
  function cropFull(c) { return Object.assign({}, c, { crop: null, tilt: 0, fit: 'contain', scale: 1, x: 0, y: 0 }); }
  function startCrop(id) {
    const c = clips.find((x) => x.id === id);
    const lc = L().find((x) => x.id === id);
    if (!c || !lc) return;
    pause();
    cropEdit = { id, v: E.cropToView(E.cropOf(c), E.rotOf(c), !!c.flipH, !!c.flipV), ratio: 'free' };
    if (!cropLayer) {
      cropLayer = el('div', 'ed-crop');
      const box = el('div', 'ed-crop-box');
      ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].forEach((h) => { const d = el('div', 'ed-crop-h ed-crop-' + h); d.dataset.h = h; box.appendChild(d); });
      box.appendChild(el('div', 'ed-crop-grid'));
      cropLayer.appendChild(box);
      stage.appendChild(cropLayer);
      cropLayer.addEventListener('mousedown', cropDown);
      cropBar = el('div', 'ed-cropbar');
      if (pv && wrapEl && wrapEl.parentNode === pv) pv.insertBefore(cropBar, wrapEl); else if (pv) pv.appendChild(cropBar);
    }
    paintCropBar();
    cropLayer.style.display = ''; cropBar.style.display = '';
    const t = time();
    if (t < lc.s || t >= lc.e) seek(lc.s + Math.min(0.5, (lc.e - lc.s) / 2)); else frame();
  }
  function paintCropBar() {
    cropBar.textContent = '';
    cropBar.appendChild(el('b', '', '✂ ' + tx('ቆርጠህ አውጣ', 'Crop')));
    const seg = el('span', 'st-seg');
    RATIOS().forEach(([id, name]) => seg.appendChild(btn(cropEdit.ratio === id ? 'on' : '', name, '', () => { cropEdit.ratio = id; if (id !== 'free') fitRatio(); paintCropBar(); frame(); })));
    cropBar.appendChild(seg);
    cropBar.appendChild(btn('st-btn', '↺ ' + tx('ሁሉም', 'All'), tx('መቁረጡን አጥፋ', 'No crop'), () => { cropEdit.v = { l: 0, t: 0, r: 0, b: 0 }; cropEdit.ratio = 'free'; paintCropBar(); frame(); }));
    cropBar.appendChild(btn('st-btn', tx('ተው', 'Cancel'), 'Esc', () => endCrop(false)));
    cropBar.appendChild(btn('st-btn primary', '✓ ' + tx('ጨርስ', 'Done'), 'Enter', () => endCrop(true)));
  }
  function endCrop(keep) {
    if (!cropEdit) return;
    const ce = cropEdit;
    cropEdit = null;
    if (cropLayer) { cropLayer.style.display = 'none'; cropBar.style.display = 'none'; }
    if (keep) {
      const c = clips.find((x) => x.id === ce.id);
      if (c) {
        const f = E.cropToFile(ce.v, E.rotOf(c), !!c.flipH, !!c.flipV);
        const none = !(f.l > 0.001 || f.t > 0.001 || f.r > 0.001 || f.b > 0.001);
        const r4 = (x) => Math.round(x * 10000) / 10000;
        change('crop', () => { clips = clips.map((x) => (x.id === ce.id ? Object.assign({}, x, { crop: none ? null : { l: r4(f.l), t: r4(f.t), r: r4(f.r), b: r4(f.b) } }) : x)); });
      }
    }
    frame(); renderInspector();
  }
  // the box's size in screen pixels (the whole picture, as shown while cropping)
  function cropBoxPx() {
    const c = clips.find((x) => x.id === cropEdit.id);
    const m = c && media[pic(c).m];
    const { w: W, h: H } = E.canvasSize(fmt);
    const k = stageW() / W || 0;
    const p = E.placement(m || {}, cropFull(c), W, H);
    return { p, k, c, m };
  }
  // a shape chip: the biggest box of that shape, in the middle of the current one
  function fitRatio() {
    const { p, c, m } = cropBoxPx();
    const v = cropEdit.v;
    const want = ratioOf(cropEdit.ratio, c, m);
    if (!want) return;
    const cw = p.sw * (1 - v.l - v.r), ch = p.sh * (1 - v.t - v.b);
    let w = cw, h = cw / want;
    if (h > ch) { h = ch; w = ch * want; }
    if (w < 8 || h < 8) { w = p.sw; h = p.sw / want; if (h > p.sh) { h = p.sh; w = p.sh * want; } }
    const cx = p.sw * v.l + cw / 2, cy = p.sh * v.t + ch / 2;
    let x0 = Math.max(0, Math.min(p.sw - w, cx - w / 2)), y0 = Math.max(0, Math.min(p.sh - h, cy - h / 2));
    cropEdit.v = { l: x0 / p.sw, t: y0 / p.sh, r: 1 - (x0 + w) / p.sw, b: 1 - (y0 + h) / p.sh };
  }
  function ratioOf(id, c, m) {
    if (id === 'free') return 0;
    if (id === 'frame') { const s = E.canvasSize(fmt); return s.w / s.h; }
    if (id === 'orig') { const d = E.picDims(m, Object.assign({}, c, { crop: null })); return d.w / d.h; }
    const q = id.split(':').map(Number);
    return q[0] / q[1];
  }
  function cropPreview(e, m, c, p0, k) {
    void p0;
    const { w: W, h: H } = E.canvasSize(fmt);
    const cf = cropFull(c);
    const p = E.placement(m, cf, W, H);
    const css = E.picCss(m, cf, p, k);
    e.style.left = css.left + 'px'; e.style.top = css.top + 'px';
    e.style.width = css.width + 'px'; e.style.height = css.height + 'px';
    e._pic = css;
    e.style.transformOrigin = css.origin; e.style.transform = css.transform; e.style.clipPath = css.clip;
    if (!cropLayer) return;
    cropLayer.style.left = p.x * k + 'px'; cropLayer.style.top = p.y * k + 'px';
    cropLayer.style.width = p.sw * k + 'px'; cropLayer.style.height = p.sh * k + 'px';
    const v = cropEdit.v, box = cropLayer.firstChild;
    box.style.left = v.l * 100 + '%'; box.style.top = v.t * 100 + '%';
    box.style.right = v.r * 100 + '%'; box.style.bottom = v.b * 100 + '%';
  }
  let cropDrag = null;
  function cropDown(e) {
    if (!cropEdit || e.button !== 0) return;
    e.preventDefault(); e.stopPropagation();
    const h = e.target.dataset && e.target.dataset.h ? e.target.dataset.h : (e.target.closest('.ed-crop-box') ? 'move' : null);
    if (!h) return;
    const r = cropLayer.getBoundingClientRect();
    cropDrag = { h, x0: e.clientX, y0: e.clientY, w: r.width, h0: r.height, v: Object.assign({}, cropEdit.v) };
  }
  document.addEventListener('mousemove', (e) => {
    if (!cropDrag || !cropEdit) return;
    const d = cropDrag, v0 = d.v;
    const dx = (e.clientX - d.x0) / d.w, dy = (e.clientY - d.y0) / d.h0;
    let x0 = v0.l, y0 = v0.t, x1 = 1 - v0.r, y1 = 1 - v0.b;
    const MINF = 0.06;
    if (d.h === 'move') {
      const w = x1 - x0, h = y1 - y0;
      x0 = Math.max(0, Math.min(1 - w, x0 + dx)); y0 = Math.max(0, Math.min(1 - h, y0 + dy)); x1 = x0 + w; y1 = y0 + h;
    } else {
      if (/w/.test(d.h)) x0 = Math.max(0, Math.min(x1 - MINF, x0 + dx));
      if (/e/.test(d.h)) x1 = Math.min(1, Math.max(x0 + MINF, x1 + dx));
      if (/n/.test(d.h)) y0 = Math.max(0, Math.min(y1 - MINF, y0 + dy));
      if (/s/.test(d.h)) y1 = Math.min(1, Math.max(y0 + MINF, y1 + dy));
      const { p, c, m } = cropBoxPx();
      const want = ratioOf(cropEdit.ratio, c, m);
      if (want) {
        // keep the shape: the side being dragged leads, the other follows
        const pw = p.sw, ph = p.sh;
        if (d.h === 'n' || d.h === 's') {
          const h = (y1 - y0) * ph, w = Math.min(pw, h * want) / pw, cx = (x0 + x1) / 2;
          x0 = Math.max(0, Math.min(1 - w, cx - w / 2)); x1 = x0 + w;
          if (w * pw < h * want - 0.5) { const hh = w * pw / want / ph; if (d.h === 'n') y0 = y1 - hh; else y1 = y0 + hh; }
        } else {
          const w = (x1 - x0) * pw;
          let hh = w / want / ph;
          if (/n/.test(d.h)) { y0 = Math.max(0, y1 - hh); } else if (/s/.test(d.h)) { y1 = Math.min(1, y0 + hh); } else { const cy = (y0 + y1) / 2; y0 = Math.max(0, cy - hh / 2); y1 = Math.min(1, y0 + hh); }
          hh = y1 - y0;
          const ww = hh * ph * want / pw;
          if (/w/.test(d.h)) x0 = x1 - ww; else x1 = x0 + ww;
        }
      }
    }
    cropEdit.v = { l: x0, t: y0, r: 1 - x1, b: 1 - y1 };
    frame();
  });
  document.addEventListener('mouseup', () => { cropDrag = null; });
  document.addEventListener('keydown', (e) => {
    if (!cropEdit) return;
    if (e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); endCrop(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); endCrop(false); }
  }, true);

  // speed, colour, the transition into this clip (1.24.0)
  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3];
  const TRN = () => [['none', tx('የለም', 'None')], ['fade', tx('መቀላቀል', 'Dissolve')], ['fadeblack', tx('በጥቁር', 'Dip to black')], ['fadewhite', tx('በነጭ', 'Dip to white')],
    ['zoomin', tx('ዙም', 'Zoom')], ['whip', tx('ፈጣን ውርወራ', 'Whip')], ['spin', tx('ዙሪት', 'Spin')], ['slideleft', tx('ግፊት', 'Push')],
    ['leak', tx('የብርሃን ፍንጣቂ', 'Light leak')], ['glitch', tx('ግሊች', 'Glitch')], ['wipeleft', tx('መጥረግ', 'Wipe')], ['circleopen', tx('ክብ', 'Circle')]];
  // a small still of the picture on the screen (null: none can be read)
  function lookShot(c) {
    const v = V(), pc = pic(c), m = media[pc.m];
    if (!m || !m.video || m.image) return null;
    const e = pc.m !== c.m && CAMEL[pc.m] ? CAMEL[pc.m] : v;
    if (!e || e.readyState < 2 || !e.videoWidth || (e === v && v.dataset.m && v.dataset.m !== pc.m)) return null;
    try {
      const w = 80, h = 72, k = Math.max(w / e.videoWidth, h / e.videoHeight), cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      const g = cv.getContext('2d');
      // (a tall picture: its upper part, where the face is)
      g.drawImage(e, (w - e.videoWidth * k) / 2, (h - e.videoHeight * k) * 0.35, e.videoWidth * k, e.videoHeight * k);
      return g.getImageData(0, 0, w, h);
    } catch (x) { return null; }
  }
  function renderFx(c) {
    const set = (props) => { clips = clips.map((x) => (x.id === c.id ? Object.assign({}, x, props) : x)); };
    // 🎨 colour - 1.95.0: ONE list of looks (the simple ones and the pro
    // grades were two pickers that stacked on each other); a look replaces
    // the other look, the pro grade's own settings stay
    const lookSec = el('div', 'ed-sec', '🎨 ' + tx('መልክ', 'Look'));
    clipPane.appendChild(lookSec);
    const looks = el('div', 'ed-looks');
    const plookNow = c.col && c.col.plook;
    const curLook = plookNow || ((c.col && c.col.look) || 'none');
    const fresh = () => clips.find((x) => x.id === c.id) || c;
    // a new look: the picture put right stays under it, and so do the sliders
    // moved by hand (but not the ones an old look set)
    const withLook = (id) => {
      const z = fresh().col || {}, n = {};
      if (z.fix) n.fix = z.fix;
      if (!z.look) ['bright', 'contrast', 'sat', 'temp'].forEach((k) => { if (z[k] != null) n[k] = z[k]; });
      if (id !== 'none') { n.pro = JSON.parse(JSON.stringify(E.PRO_LOOKS[id].pro)); n.plook = id; }
      else if (z.pro && !z.plook) n.pro = z.pro;
      return Object.keys(n).length ? n : null;
    };
    // 🪄 the picture put right (the same as in Make it pro)
    const cm = media[pic(c).m];
    if (cm && cm.video && !cm.image) {
      const on = !!(c.col && c.col.fix);
      const fb = btn('st-btn st-wide' + (on ? ' on' : ''), on ? '✓ ' + tx('ምስሉ ተስተካክሏል — ለማጥፋት ይጫኑ', 'Picture fixed — click to undo') : '🪄 ' + tx('ምስሉን አስተካክል', 'Fix the picture'),
        tx('ጨለማ፣ ደብዛዛ ወይም ቢጫ ምስልን ያስተካክላል', 'Puts a dark, washed-out or yellow picture right'), async () => {
          if (on) { change('colour', () => { const z = Object.assign({}, fresh().col); delete z.fix; set({ col: Object.keys(z).length ? z : null }); }); renderInspector(); return; }
          fb.disabled = true; fb.textContent = '⏳ ' + tx('ቪዲዮውን እያየሁ ነው…', 'Looking at the video…');
          const pc = pic(c), len = pc.out - pc.in, was = clips;
          let k = null;
          try { k = await lookAt(pc.m, [0.2, 0.5, 0.8].map((q) => pc.in + len * q)); } catch (e) {}
          if (clips !== was) { renderInspector(); return; }
          const x = k && E.fixColour(k.pic);
          if (!x) { fb.textContent = k ? '✓ ' + tx('ምስሉ አስቀድሞ ጥሩ ነው', 'The picture is already good') : tx('ምስሉ ሊታይ አልቻለም', 'The picture could not be read'); return; }
          change('colour', () => { set({ col: Object.assign({}, fresh().col, JSON.parse(JSON.stringify(x.col))) }); });
          renderInspector();
        });
      clipPane.appendChild(fb);
    }
    // every look on the picture itself (a still of what is on the screen now)
    const shot = lookShot(c);
    const addLook = (id, name) => {
      const b = btn('ed-look' + (curLook === id ? ' on' : ''), '', '', () => change('colour', () => set({ col: withLook(id) })));
      const col = withLook(id) || {};
      if (shot) {
        const cv = el('canvas', 'ed-lsw'); cv.width = shot.width; cv.height = shot.height;
        b.appendChild(cv);
        looksTodo.push(() => {
          const f = E.gradeFn(col), o = new ImageData(shot.width, shot.height), a = shot.data, d = o.data;
          for (let q = 0; q < a.length; q += 4) { const v = f(a[q] / 255, a[q + 1] / 255, a[q + 2] / 255); d[q] = v[0] * 255; d[q + 1] = v[1] * 255; d[q + 2] = v[2] * 255; d[q + 3] = 255; }
          cv.getContext('2d').putImageData(o, 0, 0);
        });
      } else {
        const f = E.gradeFn(col), tint = (r, g, b2) => 'rgb(' + f(r, g, b2).map((v) => Math.round(v * 255)).join(',') + ')';
        const sw = el('span', 'ed-lsw flat');
        sw.style.background = 'linear-gradient(90deg,' + tint(0.85, 0.55, 0.35) + ',' + tint(0.35, 0.6, 0.45) + ',' + tint(0.3, 0.45, 0.8) + ')';
        b.appendChild(sw);
      }
      b.appendChild(el('span', '', name));
      looks.appendChild(b);
    };
    const looksTodo = [];
    addLook('none', tx('የመጀመሪያው', 'Original'));
    Object.keys(E.PRO_LOOKS).forEach((k) => addLook(k, tx(E.PRO_LOOKS[k].name[0], E.PRO_LOOKS[k].name[1])));
    // one at a time, so the panel opens at once
    const nextLook = () => { const f = looksTodo.shift(); if (f && looks.isConnected) { f(); setTimeout(nextLook, 0); } };
    setTimeout(nextLook, 0);
    clipPane.appendChild(looks);
    const cslider = (label, key, min, max, step, show) => {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', label));
      const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step;
      r.value = c.col && c.col[key] != null ? c.col[key] : E.LOOKS.none[key];
      const val = el('span', 'ed-val', show(Number(r.value)));
      let started = false;
      r.addEventListener('input', () => {
        if (!started) { pushReviewUndo('colour'); started = true; }
        const cur2 = clips.find((x) => x.id === c.id);
        set({ col: Object.assign({}, E.LOOKS.none, (cur2 && cur2.col) || {}, { [key]: Number(r.value) }) });   // (keeps .pro)
        val.textContent = show(Number(r.value));
        frame();
      });
      r.addEventListener('change', () => { started = false; ST.saveSoon(); drawSoon(); });
      row.appendChild(r); row.appendChild(val);
      clipPane.appendChild(row);
    };
    if (plookNow && c.col.pro) {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', tx('ጥንካሬ', 'Strength')));
      const r = el('input'); r.type = 'range'; r.min = 0; r.max = 1; r.step = 0.01; r.value = c.col.pro.amt == null ? 1 : c.col.pro.amt;
      const val = el('span', 'ed-val', Math.round(r.value * 100) + '%');
      let started = false;
      r.addEventListener('input', () => {
        if (!started) { pushReviewUndo('colour'); started = true; }
        const z = fresh().col || {};
        set({ col: Object.assign({}, z, { pro: Object.assign({}, z.pro, { amt: Number(r.value) }) }) });
        val.textContent = Math.round(r.value * 100) + '%';
        frame();
      });
      r.addEventListener('change', () => { started = false; ST.saveSoon(); drawSoon(); });
      row.appendChild(r); row.appendChild(val);
      clipPane.appendChild(row);
    }
    const pct = (v) => (v > 0 ? '+' : '') + Math.round(v * 100);
    const fineFrom = clipPane.lastChild;   // 1.95.1 everything after the looks folds into one «Fine-tune colour»
    cslider(tx('ብርሃን', 'Brightness'), 'bright', -0.5, 0.5, 0.01, pct);
    cslider(tx('ንፅፅር', 'Contrast'), 'contrast', 0.5, 1.5, 0.01, (v) => pct(v - 1));
    cslider(tx('ቀለም ሙሌት', 'Saturation'), 'sat', 0, 2, 0.01, (v) => pct(v - 1));
    cslider(tx('ሙቀት', 'Temperature'), 'temp', -1, 1, 0.01, pct);
    proColourPane(c, set);
    {
      // 1.95.1 the clip panel was four screens long: a look is one click, the
      // exact colour work waits in one fold (it stays open once opened)
      const fine = el('details', 'ed-cfold ed-fine pro-only');
      fine.open = !!CFOLD.fine;
      fine.addEventListener('toggle', () => { CFOLD.fine = fine.open; });
      fine.appendChild(el('summary', '', '🎛 ' + tx('ቀለሙን በትክክል ያስተካክሉ', 'Fine-tune colour')));
      const moving = [];
      for (let n = fineFrom.nextSibling; n; n = n.nextSibling) moving.push(n);
      moving.forEach((n) => fine.appendChild(n));
      clipPane.appendChild(fine);
    }
    if (E.colorOn(c.col)) {
      const crow = el('div', 'st-row');
      crow.appendChild(btn('st-btn', '🎨 ' + tx('ለሁሉም ክሊፖች', 'Apply to all clips'), tx('ይህን ቀለም ለሁሉም ክሊፖች', 'Give every clip this colour'), () => change('colour', () => {
        // the look goes everywhere; a picture put right is right for its own file only
        const z = fresh().col || {}, me = pic(c).m;
        clips = clips.map((x) => {
          const n = JSON.parse(JSON.stringify(z));
          if (pic(x).m !== me) { delete n.fix; if (x.col && x.col.fix) n.fix = x.col.fix; }
          return Object.assign({}, x, { col: Object.keys(n).length ? n : null });
        });
      })));
      clipPane.appendChild(crow);
    }
    // ⧓ the transition into this clip
    const i = clips.findIndex((x) => x.id === c.id);
    if (i < 1) return;
    const trSec = el('div', 'ed-sec', '⧓ ' + tx('ከቀደመው ክሊፕ ሽግግር', 'Transition from the clip before'));
    clipPane.appendChild(trSec);
    const trow = el('div', 'tr-grid');
    const curT = c.tr && c.tr.type ? c.tr.type : 'none';
    // 1.95.28: pictures that show the move; one click puts it there and plays it
    const showTr = () => {
      const s = L()[i] ? L()[i].s : 0;
      pause();
      seek(Math.max(0, s - 1)).then(() => {
        play();
        const stop = () => { if (!playing) return; const t = time(); if (t >= s + 1.1 || t < s - 1.5) pause(); else requestAnimationFrame(stop); };
        requestAnimationFrame(stop);
      });
    };
    TRN().forEach(([id, name]) => {
      const b = btn('zm-card tr-card' + (curT === id ? ' on' : ''), '', name, () => {
        change('transition', () => { set({ tr: id === 'none' ? null : Object.assign({ type: id, d: E.TR_LEN[id] || 0.5 }, c.tr && c.tr.dir ? { dir: c.tr.dir } : {}) }); });
        if (id !== 'none') showTr();
      });
      const demo = el('span', 'zm-demo tr-demo tr-' + id);
      demo.appendChild(el('i', 'tr-a', 'A')); demo.appendChild(el('i', 'tr-b', 'B'));
      b.appendChild(demo); b.appendChild(el('b', '', name));
      trow.appendChild(b);
    });
    clipPane.appendChild(trow);
    if (E.TR_WAYS.indexOf(curT) >= 0) {
      const wr = el('div', 'st-seg'), now = E.trWay(c.tr);
      [['l', '←'], ['r', '→'], ['u', '↑'], ['d', '↓']].forEach(([w, t]) => wr.appendChild(btn(now === w ? 'on' : '', t, '', () => {
        change('transition', () => { set({ tr: Object.assign({}, c.tr, { dir: w }) }); });
        showTr();
      })));
      clipPane.appendChild(wr);
    }
    if (curT !== 'none') {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', tx('ርዝመት', 'Length')));
      const r = el('input'); r.type = 'range'; r.min = 0.2; r.max = 2; r.step = 0.05;
      r.value = (c.tr && c.tr.d) || 0.5;
      const val = el('span', 'ed-val', Number(r.value).toFixed(2) + ' s');
      let started = false;
      r.addEventListener('input', () => {
        if (!started) { pushReviewUndo('transition'); started = true; }
        set({ tr: Object.assign({}, c.tr, { type: curT, d: Number(r.value) }) });
        val.textContent = Number(r.value).toFixed(2) + ' s';
        drawSoon(); frame();
      });
      r.addEventListener('change', () => { started = false; ST.saveSoon(); });
      row.appendChild(r); row.appendChild(val);
      clipPane.appendChild(row);
      const ar = el('div', 'st-row');
      ar.appendChild(btn('st-btn', '⧓ ' + tx('ለሁሉም ቁርጦች', 'Apply to all cuts'), '', () => change('transition', () => {
        const tr = clips[i].tr;
        // (1.95.13: never inside a 🎢 speed ramp - its pieces are one shot)
        clips = clips.map((x, k) => (k && !(x.ramp && clips[k - 1].ramp && x.ramp.g === clips[k - 1].ramp.g) ? Object.assign({}, x, { tr: Object.assign({}, tr) }) : x));
      })));
      ar.appendChild(btn('st-btn', '▶ ' + tx('አሳይ', 'Preview'), '', showTr));
      clipPane.appendChild(ar);
      if (E.trDur(clips, i) < Number(r.value) - 0.01) clipPane.appendChild(el('div', 'st-note', tx('ክሊፑ አጭር ስለሆነ ሽግግሩ አጠረ።', 'Shortened to fit the clip.')));
    }
    // 1.95.8: the transition (one click) above the looks - it was the last
    // thing on the panel, under all the colour work
    const trNodes = [];
    for (let n = trSec; n; n = n.nextSibling) trNodes.push(n);
    trNodes.forEach((n) => clipPane.insertBefore(n, lookSec));
  }

  // ── 🎞 B-roll (1.61): a photo or a video over the main video, made to look
  // finished in a few clicks — layout, how it comes in and goes, motion inside.
  // Added from a word in the Script view (its word or its sentence), by
  // dragging media onto a word, or from Media (＋ Overlay).
  // 1.94.5: built when used, so the names follow the language switch
  const BR_LAYOUTS_NOW = () => ({
    full: [tx('ሙሉ ገጽ', 'Full screen'), tx('ሙሉውን ይሞላል', 'Fills the frame')],
    blur: [tx('ደብዛዛ ጀርባ', 'Blurred back'), tx('ሙሉ ስዕሉ፣ ጀርባው ደብዛዛ', 'Whole picture on a blur')],
    whole: [tx('ሙሉውን', 'Whole'), tx('ሙሉ ስዕሉ፣ ጥቁር ጠርዝ', 'Whole picture, black bars')],
    pip: [tx('ትንሽ መስኮት', 'Picture in picture'), tx('በጥግ ላይ ትንሽ', 'Small, in a corner')],
    top: [tx('የላይ ግማሽ', 'Top half'), tx('ለ TikTok ጥሩ', 'Great for TikTok')],
    bottom: [tx('የታች ግማሽ', 'Bottom half'), tx('ተናጋሪው ከላይ ይታያል', 'The speaker stays on top')],
    free: [tx('ነፃ', 'Free'), tx('በእጅ ይጎትቱ፣ መጠኑን ይምረጡ', 'Drag it, set its size')],
  });
  const BR_IN = { none: tx('የለም', 'None'), fade: tx('ደብዝዞ', 'Fade'), left: '← ' + tx('ከግራ', 'From left'), right: tx('ከቀኝ', 'From right') + ' →',
    up: '↑ ' + tx('ከታች', 'From below'), down: '↓ ' + tx('ከላይ', 'From above'), pop: '✦ ' + tx('ብቅ', 'Pop'), zoom: '⊙ ' + tx('ቀርቦ', 'Zoom') };
  const BR_OUT = { none: tx('የለም', 'None'), fade: tx('ደብዝዞ', 'Fade'), left: '← ' + tx('ወደ ግራ', 'To the left'), right: tx('ወደ ቀኝ', 'To the right') + ' →',
    up: '↑ ' + tx('ወደ ላይ', 'Up'), down: '↓ ' + tx('ወደ ታች', 'Down'), pop: '✦ ' + tx('ብቅ', 'Pop'), zoom: '⊙ ' + tx('ቀርቦ', 'Zoom') };
  const BR_MOT = { none: tx('የለም', 'None'), in: tx('ቀስ ብሎ ቅረብ', 'Slow zoom in'), out: tx('ቀስ ብሎ ራቅ', 'Slow zoom out'), pan: tx('ተንሸራተት', 'Pan') };
  const LOOK_KEYS = ['layout', 'corner', 'size', 'border', 'shape', 'shadow', 'ain', 'aout', 'ad', 'mot'];
  function brollLast(m) {
    let s = {};
    try { s = (typeof loadSettings === 'function' && loadSettings().brollLast) || {}; } catch (e) {}
    const look = { layout: 'full', corner: 'tr', border: 'none', shape: 'round', shadow: true, ain: 'zoom', aout: 'fade', ad: 0.35, mot: m && m.image ? 'in' : 'none' };
    // 1.95.29: a look remembered by an older version had the old plain fade
    if (!s.v) s = s.layout ? { layout: s.layout, size: s.size } : {};
    if (s.layout && !s.ain && E.OV_AUTO[s.layout]) { look.ain = E.OV_AUTO[s.layout][0]; look.aout = E.OV_AUTO[s.layout][1]; }
    LOOK_KEYS.forEach((k) => { if (s[k] != null) look[k] = s[k]; });
    if (m && !m.image && look.mot !== 'none' && !s.motVideo) look.mot = 'none';      // motion is for photos unless chosen for videos
    // 1.95.13: a phone (tall) B-roll over a wide video - Full screen cut off
    // two thirds of it; it shows whole, on its own blur (and the other way)
    if (look.layout === 'full' && m && m.w && m.h) {
      const { w: W, h: H } = E.canvasSize(fmt);
      const r = (W / H) / (m.w / m.h);
      if (r > 1.25 || r < 0.6) { look.layout = 'blur'; }
    }
    return look;
  }
  function rememberBroll(o) {
    const keep = { v: 2 };
    LOOK_KEYS.forEach((k) => { if (o[k] != null) keep[k] = o[k]; });
    try { if (typeof saveSettings === 'function') saveSettings({ brollLast: keep }); } catch (e) {}
  }
  // 1.95.29 where it goes, by itself: a small picture in the corner that covers
  // the least of the speaker's face; beside a half-screen one the speaker moves
  // into the free half. Only for B-roll the app placed (auto), and not for a
  // corner picked by hand (cm). Again when it moves or the shape changes.
  const PLACED = {};
  let placeT = 0;
  const placeKey = (o) => [fmt, E.ovLook(o).layout, o.start, o.out - o.in, o.size, o.shape, clips.map((c) => c.id + c.in + c.out + (c.fit || '')).join()].join('|');
  function brSoon() {
    if (!ovl.some((o) => o.auto)) return;
    clearTimeout(placeT); placeT = setTimeout(brPlace, 500);
  }
  async function brPlace() {
    if (drag) { brSoon(); return; }
    for (const o0 of ovl.filter((o) => o.auto)) {
      const lay = E.ovLook(o0).layout, key = placeKey(o0);
      if (PLACED[o0.id] === key || ['pip', 'top', 'bottom'].indexOf(lay) < 0 || (lay === 'pip' && o0.cm)) continue;
      PLACED[o0.id] = key;
      const q = clipAt(Math.min(o0.start + Math.min(0.6, E.ovLen(o0) / 2), total() - 0.05));
      if (!q) continue;
      const pc = pic(q.c);
      await lookAt(pc.m, [q.s + (pc.in - q.c.in)]);
      const f = faceSpot(q.c, q.s), o = ovl.find((x) => x.id === o0.id);
      if (!o || placeKey(o) !== key) continue;
      const { w: W, h: H } = E.canvasSize(fmt);
      const props = lay === 'pip' ? { corner: f ? E.pipCorner(o, media[o.m], W, H, Object.assign({ h: 0.3 }, f)) : o.corner } : { spk: f ? f.fy : null };
      if (Object.keys(props).every((k) => (o[k] == null ? null : o[k]) === (props[k] == null ? null : props[k]))) continue;
      ovl = ovl.map((x) => (x.id === o.id ? Object.assign({}, x, props) : x));
      frame(); ST.saveSoon();
      if (sel === o.id) renderInspector();
    }
  }
  // a B-roll from `a` to `b` (edit seconds)
  function addBroll(mid, a, b) {
    const m = media[mid];
    if (!m || (!m.image && !m.video)) return null;
    const start = Math.max(0, Math.min(Number(a) || 0, total() - 0.3));
    let len = Math.max(0.6, (Number(b) || start + 3) - start);
    if (!m.image) len = Math.min(len, m.dur);
    len = Math.min(len, total() - start);
    const oid = newId();
    const it = Object.assign({ id: oid, m: mid, in: 0, out: Math.round(len * 1000) / 1000, start: Math.round(start * 1000) / 1000, volume: 0, auto: 1 }, brollLast(m));
    change('add B-roll', () => { ovl = ovl.concat([it]); });
    sel = oid; after(); ST.showTab('clip');
    return it;
  }
  // the picker under a word: "this word / its sentence", then a picture
  let picker = null;
  function brollPicker(anchor, word, sentence) {
    if (picker) picker.remove();
    picker = el('div', 'br-pick');
    let mode = 'sentence';
    try { mode = (typeof loadSettings === 'function' && loadSettings().brollLen) === 'word' ? 'word' : 'sentence'; } catch (e) {}
    const draw = () => {
      picker.textContent = '';
      const head = el('div', 'br-pick-head');
      head.appendChild(el('b', '', '🎞 ' + tx('B-roll ጨምር', 'Add B-roll')));
      head.appendChild(btn('br-x', '✕', tx('ዝጋ', 'Close'), () => { picker.remove(); picker = null; }));
      picker.appendChild(head);
      const seg = el('div', 'st-seg br-len');
      [['word', tx('ለዚህ ቃል', 'This word') + ' · ' + S.fmtClock(Math.max(0.6, word.e - word.s), true)],
        ['sentence', tx('ለዓረፍተ ነገሩ', 'The sentence') + ' · ' + S.fmtClock(Math.max(0.6, sentence.e - sentence.s), true)]].forEach(([v, t]) => {
        seg.appendChild(btn(mode === v ? 'on' : '', t, '', () => { mode = v; try { saveSettings({ brollLen: v }); } catch (e) {} draw(); }));
      });
      picker.appendChild(seg);
      const grid = el('div', 'br-pick-grid');
      const ids = Object.keys(media).filter((id) => media[id].image || media[id].video);
      ids.forEach((id) => {
        const m = media[id];
        const b = btn('br-pick-it', '', m.name, () => {
          const r = mode === 'word' ? word : sentence;
          picker.remove(); picker = null;
          addBroll(id, r.s, Math.max(r.e, r.s + 0.6));
        });
        const th = el('span', 'br-pick-th');
        if (m.image) { const im = el('img'); srcOf(im, id); th.appendChild(im); } else th.textContent = '🎬';
        b.appendChild(th);
        b.appendChild(el('span', 'br-pick-n', m.name));
        grid.appendChild(b);
      });
      picker.appendChild(grid);
      if (!ids.length) picker.appendChild(el('div', 'st-note', tx('ገና ፎቶ ወይም ቪዲዮ የለም — ያስገቡ።', 'No photos or videos yet — import some.')));
      picker.appendChild(btn('st-btn br-imp', '＋ ' + tx('ፎቶ ወይም ቪዲዮ ያስገቡ', 'Import a photo or video'), '', async () => {
        await importMedia();
        if (picker) draw();
      }));
      picker.appendChild(el('div', 'st-note', tx('ወይም ፎቶ/ቪዲዮ ከ «ሚዲያ» ወደ ቃሉ ይጎትቱ።', 'Or drag a photo / video from Media onto a word.')));
    };
    draw();
    picker._t = Date.now();
    document.body.appendChild(picker);
    const r = anchor && anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : { left: 100, bottom: 100 };
    picker.style.left = Math.max(8, Math.min(window.innerWidth - 330, r.left)) + 'px';
    picker.style.top = Math.max(8, Math.min(window.innerHeight - 380, r.bottom + 6)) + 'px';
  }
  // (the press that opened it is not a press outside it)
  document.addEventListener('mousedown', (e) => { if (picker && Date.now() - picker._t > 300 && !picker.contains(e.target)) { picker.remove(); picker = null; } });

  function renderOverlayInspector(o) {
    const m = media[o.m] || {};
    const L = E.ovLook(o);
    // see it: from a little before. what: 'in' only the entrance, 'out' the exit
    const showBr = (what) => {
      const z = ovl.find((x) => x.id === o.id) || o, from = Math.max(0, (what === 'out' ? Math.max(z.start, E.ovEnd(z) - 1.2) : z.start) - 0.4);
      const end = Math.min(total() - 0.05, what === 'in' ? Math.min(z.start + 1.8, E.ovEnd(z)) : E.ovEnd(z) + 0.6);
      pause(); seek(from); play();
      const run = showBr.run = (showBr.run || 0) + 1;
      const stop = () => { if (run !== showBr.run) return; if (time() >= end) pause(); else if (playing) requestAnimationFrame(stop); };
      requestAnimationFrame(stop);
    };
    const setO = (props, label) => {
      change(label || 'B-roll', () => { ovl = ovl.map((x) => (x.id === o.id ? Object.assign({}, x, props) : x)); });
      const cur = ovl.find((x) => x.id === o.id);
      if (cur && E.ovLook(cur).layout !== 'free') rememberBroll(cur);
    };
    clipPane.appendChild(el('div', 'ed-cname', (m.image ? '🖼 ' : '🎞 ') + (m.name || '') + ' · ' + S.fmtClock(E.ovLen(o), true)));
    // layout cards, each a small drawing of the frame
    clipPane.appendChild(el('div', 'ed-sec', tx('አቀማመጥ', 'Layout')));
    const grid = el('div', 'br-grid');
    ['full', 'blur', 'whole', 'pip', 'top', 'bottom', 'free'].forEach((lay) => {
      const b = btn('br-card' + (L.layout === lay ? ' on' : '') + (lay === 'free' && L.layout !== 'free' ? ' pro-only' : ''), '', BR_LAYOUTS_NOW()[lay][1], () => { setO(Object.assign({ layout: lay, ain: E.OV_AUTO[lay][0], aout: E.OV_AUTO[lay][1], auto: 1 }, lay === 'pip' && o.shape == null ? { shape: 'round', shadow: true, border: 'none' } : {})); showBr('in'); });
      const d = el('span', 'br-d br-d-' + lay);
      d.appendChild(el('i', 'br-d-main'));
      d.appendChild(el('i', 'br-d-pic'));
      b.appendChild(d);
      b.appendChild(el('b', '', BR_LAYOUTS_NOW()[lay][0]));
      grid.appendChild(b);
    });
    clipPane.appendChild(grid);
    // round corners, a circle, a shadow
    const cardRow = () => {
      const r = el('div', 'st-seg');
      [['sharp', tx('ቀጥ', 'Square')], ['round', tx('ክብ ጥግ', 'Rounded')]].concat(L.layout === 'pip' ? [['circle', tx('ክብ', 'Circle')]] : []).forEach(([v, t]) => {
        r.appendChild(btn(L.shape === v ? 'on' : '', t, '', () => setO({ shape: v })));
      });
      r.appendChild(btn(L.shadow ? 'on' : '', tx('ጥላ', 'Shadow'), '', () => setO({ shadow: !L.shadow })));
      return r;
    };
    if (L.layout === 'pip') {
      const row = el('div', 'br-pip');
      const cg = el('div', 'br-corner');
      ['tl', 'tr', 'bl', 'br'].forEach((c) => cg.appendChild(btn('br-cdot' + (L.corner === c ? ' on' : ''), '', '', () => setO({ corner: c, cm: 1 }))));
      row.appendChild(cg);
      const right = el('div', 'br-pip-r');
      const sz = el('div', 'st-seg');
      [[0.28, tx('ትንሽ', 'Small')], [0.38, tx('መካከለኛ', 'Medium')], [0.48, tx('ትልቅ', 'Large')]].forEach(([v, t]) => {
        sz.appendChild(btn(Math.abs(L.size - v) < 0.01 ? 'on' : '', t, '', () => setO({ size: v })));
      });
      right.appendChild(sz);
      const bd = el('div', 'st-seg');
      [['none', tx('ጠርዝ የለም', 'No border')], ['white', tx('ነጭ ጠርዝ', 'White')], ['black', tx('ጥቁር ጠርዝ', 'Black')]].forEach(([v, t]) => {
        bd.appendChild(btn(L.border === v ? 'on' : '', t, '', () => setO({ border: v })));
      });
      right.appendChild(bd);
      right.appendChild(cardRow());
      row.appendChild(right);
      clipPane.appendChild(row);
    }
    const slider = (label, key, min, max, step, dflt, show) => {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', label));
      const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step;
      r.value = o[key] == null ? dflt : o[key];
      const val = el('span', 'ed-val', show(Number(r.value)));
      let started = false;
      r.addEventListener('input', () => {
        if (!started) { pushReviewUndo('overlay'); started = true; }
        const v = Number(r.value);
        ovl = ovl.map((x) => (x.id === o.id ? Object.assign({}, x, { [key]: v }) : x));
        val.textContent = show(v);
        frame();
      });
      r.addEventListener('change', () => { started = false; ST.saveSoon(); drawSoon(); });
      row.appendChild(r); row.appendChild(val);
      clipPane.appendChild(row);
    };
    if (L.layout === 'free') {
      slider(tx('መጠን', 'Size'), 'scale', 0.05, 3, 0.01, 1, (v) => Math.round(v * 100) + '%');
      slider('X', 'x', -0.6, 0.6, 0.005, 0, (v) => Math.round(v * 100));
      slider('Y', 'y', -0.6, 0.6, 0.005, 0, (v) => Math.round(v * 100));
      const fitRow = el('div', 'st-seg ed-fit');
      [['cover', tx('ሙላ', 'Fill')], ['contain', tx('ሙሉውን አሳይ', 'Whole')]].forEach(([f, t]) => {
        const cur2 = o.fit || (m.image ? 'contain' : 'cover');
        fitRow.appendChild(btn(cur2 === f ? 'on' : '', t, '', () => setO({ fit: f })));
      });
      clipPane.appendChild(fitRow);
      clipPane.appendChild(cardRow());
    }
    const segRow = (title, map, cur, key) => {
      clipPane.appendChild(el('div', 'ed-sec', title));
      const s2 = el('div', 'br-chips');
      Object.keys(map).forEach((v) => s2.appendChild(btn('br-chip' + (cur === v ? ' on' : ''), map[v], '', () => { setO({ [key]: v }); showBr(key === 'mot' ? '' : key === 'aout' ? 'out' : 'in'); })));
      clipPane.appendChild(s2);
    };
    segRow(tx('ሲገባ', 'Comes in'), BR_IN, L.ain, 'ain');
    segRow(tx('ሲወጣ', 'Goes out'), BR_OUT, L.aout, 'aout');
    clipPane.appendChild(el('div', 'ed-sec', tx('የአገባብ ፍጥነት', 'In / out speed')));
    const sp = el('div', 'st-seg');
    [[0.2, tx('ፈጣን', 'Fast')], [0.35, tx('መደበኛ', 'Normal')], [0.7, tx('ቀስ', 'Slow')]].forEach(([v, t]) => sp.appendChild(btn(Math.abs(L.ad - v) < 0.01 ? 'on' : '', t, '', () => setO({ ad: v }))));
    clipPane.appendChild(sp);
    segRow(tx('እንቅስቃሴ በውስጡ', 'Motion inside'), BR_MOT, L.mot, 'mot');
    moPanel(o);
    // 1.95.7: «Opacity and sound» stood alone in Simple (the opacity is Pro) and over a picture (no sound)
    const hasVol = !m.image && m.audio;
    clipPane.appendChild(el('div', 'ed-sec' + (hasVol ? '' : ' pro-only'), hasVol ? tx('ግልጽነትና ድምፅ', 'Opacity and sound') : tx('ግልጽነት', 'Opacity')));
    slider(tx('ግልጽነት', 'Opacity'), 'opacity', 0, 1, 0.01, 1, (v) => Math.round(v * 100) + '%');
    if (hasVol) { slider(tx('ድምፅ', 'Volume'), 'volume', 0, 2, 0.01, 0, (v) => (v ? Math.round(v * 100) + '%' : tx('ድምፅ የለም', 'muted'))); clipPane.lastChild.classList.add('simple-ok'); }
    sfxRow(o.sfx, (v) => setO({ sfx: v }));
    const row = el('div', 'st-row br-acts');
    row.appendChild(btn('st-btn primary', '▶ ' + tx('አሳይ', 'Preview'), '', () => showBr()));
    row.appendChild(btn('st-btn', tx('ይህን መልክ ለሁሉም B-roll', 'This look for all B-roll'), '', () => {
      const z = ovl.find((x) => x.id === o.id) || o;
      const look = {};
      LOOK_KEYS.forEach((k) => { if (z[k] != null) look[k] = z[k]; });
      if (z.auto && !z.cm) { delete look.corner; look.auto = 1; }
      change('B-roll all', () => { ovl = ovl.map((x) => (E.ovLook(x).layout === 'free' && x.id !== z.id ? x : Object.assign({}, x, look))); });
    }));
    row.appendChild(btn('st-btn', '⤓ ' + tx('ወደ ማጫወቻው', 'To playhead'), tx('እዚህ እንዲጀምር', 'Start it here'), () => change('move overlay', () => { ovl = E.ovMove(ovl, o.id, time()); })));
    row.appendChild(btn('st-btn', '🗑 ' + tx('ሰርዝ', 'Delete'), '', deleteSel));
    clipPane.appendChild(row);
  }

  // ── 🎬 Start → End (1.84): no keyframes — how it looks at its start and at
  // its end; the program moves it smoothly between. One tap for a ready
  // motion, or 📍 Start / 🏁 End with four sliders each (the player jumps
  // there so you see what you set).
  let MO_SIDE = 'b';
  const MO_NAMES = () => ({
    none: tx('የለም', 'None'), across: tx('→ አቋርጦ', '→ Across'), rise: tx('↑ ከታች', '↑ Rise'), grow: tx('＋ ያድጋል', '＋ Grow'),
    shrink: tx('－ ያንሳል', '－ Shrink'), spin: tx('↻ እየዞረ', '↻ Spin in'), pop: tx('✦ ብቅ', '✦ Pop'), drift: tx('⇝ ቀስ', '⇝ Drift'),
  });
  function moPanel(o) {
    const M = E.moOf(o);
    clipPane.appendChild(el('div', 'ed-sec', '🎬 ' + tx('በስክሪኑ ላይ ይንቀሳቀሳል', 'Moves on the screen')));   // («Motion inside» is the zoom / pan inside it)
    const setMo = (mo) => change('motion', () => { ovl = ovl.map((x) => (x.id === o.id ? Object.assign({}, x, { mo }) : x)); });
    const chips = el('div', 'br-chips');
    const names = MO_NAMES();
    Object.keys(names).forEach((p) => {
      const on = p === 'none' ? !M : !!(M && JSON.stringify(E.moPreset(p)) === JSON.stringify({ a: M.a, b: M.b, ease: M.ease }));
      chips.appendChild(btn('br-chip' + (on ? ' on' : ''), names[p], '', () => {
        setMo(p === 'none' ? null : E.moPreset(p));
        if (p !== 'none') { const z = ovl.find((x) => x.id === o.id) || o; seek(Math.max(0, z.start)); play(); const end = E.ovEnd(z); const stop = () => { if (time() >= end) pause(); else if (playing) requestAnimationFrame(stop); }; requestAnimationFrame(stop); }
      }));
    });
    clipPane.appendChild(chips);
    // 1.95.7: a ready motion is one click; 📍 Start / 🏁 End with its sliders
    // (the hand-made motion) waits in one Pro fold
    const fineFrom = clipPane.lastChild;
    clipPane.appendChild(el('div', 'st-note', tx('መጀመሪያና መጨረሻ ላይ እንዴት እንደሚታይ ይምረጡ — በመካከሉ በራሱ በለስላሳ ይንቀሳቀሳል። ኪፍሬም የለም።',
      'Choose how it looks at its start and at its end — it moves smoothly in between by itself. No keyframes.')));
    // 📍 Start / 🏁 End: which end the sliders set (the player goes there)
    const cur = M || { a: { x: 0, y: 0, s: 1, r: 0 }, b: { x: 0, y: 0, s: 1, r: 0 }, ease: 'smooth' };
    const sides = el('div', 'st-seg ed-mo-side');
    const goSide = (sd) => {
      MO_SIDE = sd;
      const z = ovl.find((x) => x.id === o.id) || o;
      seek(sd === 'a' ? z.start + 0.01 : Math.max(z.start, E.ovEnd(z) - 0.04));
      renderInspector();
    };
    sides.appendChild(btn(MO_SIDE === 'a' ? 'on' : '', '📍 ' + tx('መጀመሪያ', 'Start'), '', () => goSide('a')));
    sides.appendChild(btn(MO_SIDE === 'b' ? 'on' : '', '🏁 ' + tx('መጨረሻ', 'End'), '', () => goSide('b')));
    clipPane.appendChild(sides);
    const part = cur[MO_SIDE];
    const moSlider = (label, key, min, max, step, show) => {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', label));
      const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step; r.value = part[key];
      const val = el('span', 'ed-val', show(Number(r.value)));
      let started = false;
      r.addEventListener('input', () => {
        if (!started) { pushReviewUndo('motion'); started = true; }
        const v = Number(r.value);
        const z = ovl.find((x) => x.id === o.id) || o;
        const base = E.moOf(z) || cur;
        const mo = { a: Object.assign({}, base.a), b: Object.assign({}, base.b), ease: base.ease };
        mo[MO_SIDE][key] = v;
        ovl = ovl.map((x) => (x.id === o.id ? Object.assign({}, x, { mo }) : x));
        val.textContent = show(v);
        frame();
      });
      r.addEventListener('change', () => { started = false; ST.saveSoon(); drawSoon(); renderInspector(); });
      row.appendChild(r); row.appendChild(val);
      clipPane.appendChild(row);
    };
    moSlider(tx('ወደ ጎን', 'Move ↔'), 'x', -1, 1, 0.005, (v) => Math.round(v * 100));
    moSlider(tx('ወደ ላይ/ታች', 'Move ↕'), 'y', -1, 1, 0.005, (v) => Math.round(v * 100));
    moSlider(tx('መጠን', 'Size'), 's', 0.05, 3, 0.01, (v) => Math.round(v * 100) + '%');
    moSlider(tx('ማዞር', 'Turn'), 'r', -360, 360, 1, (v) => Math.round(v) + '°');
    // how it moves
    const ez = el('div', 'st-seg');
    [['smooth', tx('ለስላሳ', 'Smooth')], ['linear', tx('እኩል', 'Steady')], ['out', tx('ፈጥኖ ይቆማል', 'Fast, then settles')], ['in', tx('ቀስ ብሎ ይጀምራል', 'Slow start')]].forEach(([v, t2]) => {
      ez.appendChild(btn(cur.ease === v ? 'on' : '', t2, '', () => setMo({ a: cur.a, b: cur.b, ease: v })));
    });
    clipPane.appendChild(ez);
    const acts = el('div', 'st-row');
    acts.appendChild(btn('st-btn', '⇄ ' + tx('ቀይር', 'Swap'), tx('መጀመሪያውና መጨረሻው ቦታ ይቀያየሩ', 'Swap start and end'), () => setMo({ a: cur.b, b: cur.a, ease: cur.ease })));
    acts.appendChild(btn('st-btn', '▶ ' + tx('አሳይ', 'Play it'), '', () => {
      const z = ovl.find((x) => x.id === o.id) || o;
      seek(Math.max(0, z.start)); play();
      const end = E.ovEnd(z);
      const stop = () => { if (time() >= end) pause(); else if (playing) requestAnimationFrame(stop); };
      requestAnimationFrame(stop);
    }));
    clipPane.appendChild(acts);
    const fine = el('details', 'ed-cfold ed-fine pro-only');
    fine.open = !!CFOLD.mo;
    fine.addEventListener('toggle', () => { CFOLD.mo = fine.open; });
    fine.appendChild(el('summary', '', '🎛 ' + tx('እንቅስቃሴውን በእጅ ያስተካክሉ', 'Fine-tune the motion')));
    const moving = [];
    for (let n = fineFrom.nextSibling; n; n = n.nextSibling) moving.push(n);
    moving.forEach((n) => fine.appendChild(n));
    clipPane.appendChild(fine);
  }

  function renderMusicInspector(o) {
    const m = media[o.m] || {};
    clipPane.appendChild(el('div', 'ed-cname', '♪ ' + (m.name || '') + ' · ' + S.fmtClock(Math.min(E.ovLen(o), total() - o.start), true)));
    const slider = (label, key, min, max, step, show) => {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', label));
      const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step;
      r.value = o[key] == null ? E.MUS_DEFAULT[key] : o[key];
      const val = el('span', 'ed-val', show(Number(r.value)));
      let started = false;
      r.addEventListener('input', () => {
        if (!started) { pushReviewUndo('music'); started = true; }
        const v = Number(r.value);
        mus = mus.map((x) => (x.id === o.id ? Object.assign({}, x, { [key]: v }) : x));
        val.textContent = show(v);
        drawSoon(); syncMusic(time());
      });
      r.addEventListener('change', () => { started = false; ST.saveSoon(); drawSoon(); });
      row.appendChild(r); row.appendChild(val);
      clipPane.appendChild(row);
    };
    const sec = (v) => (Math.round(v * 10) / 10) + ' s';
    clipPane.appendChild(el('div', 'ed-sec', tx('ድምፅ', 'Sound')));
    slider(tx('ድምፅ', 'Volume'), 'volume', 0, 1.5, 0.01, (v) => Math.round(v * 100) + '%');
    clipPane.lastChild.classList.add('simple-ok');
    slider(tx('ሲናገሩ ቀንስ', 'Duck under speech'), 'duck', 0, 1, 0.05, (v) => (v ? Math.round(v * 100) + '%' : tx('አይቀንስም', 'off')));
    clipPane.lastChild.classList.add('simple-ok');
    clipPane.appendChild(el('div', 'st-note', tx('ሰው ሲናገር ሙዚቃው ራሱ ይቀንሳል፤ ዝም ሲል ይመለሳል።', 'The music gets quieter by itself while someone speaks, and comes back in the pauses.')));
    clipPane.appendChild(el('div', 'ed-sec pro-only', tx('መግቢያና መውጫ', 'Fades')));
    slider(tx('መግቢያ', 'Fade in'), 'fadeIn', 0, 8, 0.1, sec);
    slider(tx('መውጫ', 'Fade out'), 'fadeOut', 0, 8, 0.1, sec);
    const row = el('div', 'st-row');
    row.appendChild(btn('st-btn', '⤓ ' + tx('ወደ ማጫወቻው', 'To playhead'), tx('እዚህ እንዲጀምር', 'Start it here'), () => change('move music', () => { mus = E.ovMove(mus, o.id, time()); })));
    row.appendChild(btn('st-btn', '↔ ' + tx('እስከ መጨረሻ', 'To the end'), tx('እስከ ቪዲዮው መጨረሻ ይርዘም', 'Make it last to the end of the video'), () => change('music', () => {
      mus = mus.map((x) => (x.id === o.id ? Object.assign({}, x, { out: Math.round(Math.min(x.in + (total() - x.start), media[x.m] ? media[x.m].dur : Infinity) * 1000) / 1000 }) : x));
    })));
    row.appendChild(btn('st-btn', '🗑 ' + tx('ሰርዝ', 'Delete'), '', deleteSel));
    clipPane.appendChild(row);
  }

  // ── 🔊 Sound (right): for the whole video ───────────────────────────────
  const soundPane = el('div', 'ed-clip ed-sound');
  ST.addTab('sound', () => '🔊 ' + tx('ድምፅ', 'Sound'), soundPane);
  // ── 🔊 Sound effects (1.65): heard while playing, mixed into the export ──
  const sfxFile = (name) => path.join(((window.__AMH_APP__ || {}).appdir) || '', 'sfx', name + '.wav');
  const SFXURL = {};
  const sfxUrl = (name) => { if (!SFXURL[name]) { try { SFXURL[name] = APP.call('media', [sfxFile(name)]); } catch (e) { SFXURL[name] = ''; } } return SFXURL[name]; };
  const SFXNAME = () => ({ whoosh: tx('ዉሽ', 'Whoosh'), swish: tx('ስዊሽ', 'Swish'), boom: tx('ቡም', 'Boom'), pop: tx('ፖፕ', 'Pop'), click: tx('ክሊክ', 'Click'),
    ding: tx('ዲንግ', 'Ding'), riser: tx('ከፍ የሚል', 'Riser'), tick: tx('ቲክ', 'Tick') });
  function sfxPlay(name, vol) {
    const u = sfxUrl(name);
    if (!u) return;
    try { const a = new Audio(u); a.volume = Math.max(0, Math.min(1, vol)); meterOn(a, 'sfx'); a.onended = () => { try { if (a._amhSrc) a._amhSrc.disconnect(); } catch (x) {} }; a.play().catch(() => {}); } catch (e) {}
  }
  let sfxLastT = -1;
  function syncSfx(t) {
    if (!playing || !snd.sfx) { sfxLastT = t; return; }
    if (t < sfxLastT || t - sfxLastT > 0.5) { sfxLastT = t; return; }        // a seek: nothing plays
    const vol = snd.sfxVol == null ? 0.7 : Number(snd.sfxVol);
    E.sfxEvents({ snd, clips, ovl: ovl.filter((o) => !rowHidden('ov', rowOf(o))), txt: txt.filter((x) => !rowHidden('tx', rowOf(x))), zm }, total()).forEach((ev) => {
      const at = sfxAt(ev);                    // 📁 the editor's own sound, at its loudest moment
      if (at.t > sfxLastT && at.t <= t) playFile(at.file, vol * ev.vol);
    });
    sfxLastT = t;
  }
  // ⚙: an item's own sound (Auto = the Studio's choice for it)
  function sfxRow(cur, onPick) {
    clipPane.appendChild(el('div', 'ed-sec', '🔊 ' + tx('የድምፅ ውጤት', 'Sound effect') + (snd.sfx ? '' : ' · ' + tx('ጠፍቷል (🔊 ድምፅ ላይ ያብሩ)', 'off (turn on in 🔊 Sound)'))));
    const row = el('div', 'br-chips');
    const N = SFXNAME();
    [['auto', tx('ራስ-ሰር', 'Auto')], ['none', tx('የለም', 'None')]].concat(E.SFX.map((k) => [k, '▶ ' + N[k]])).forEach(([v, t]) => {
      row.appendChild(btn('br-chip' + ((cur || 'auto') === v ? ' on' : ''), t, '', () => { if (E.SFX.indexOf(v) >= 0) sfxPlay(v, 0.8); onPick(v); }));
    });
    clipPane.appendChild(row);
  }
  // ── 📁 My sounds (1.67): the editor's own sound folder ──────────────────
  // The Studio's sounds are made by tools/make_sfx.py; an editor who has
  // better ones (bought, or free for their own videos) points the Studio at
  // their folder. Each sound slot gets a file by its name (Deep Woosh ->
  // whoosh, bang / blast -> boom…), the loudest moment of each file is found
  // so it lands on the zoom / title, and any file can be dropped at the
  // playhead. Their files stay on this computer: nothing is copied or sent.
  const SFX_KEYS = {
    whoosh: /w+h?oo+sh|swoosh|air|wind/i, swish: /swish|swoosh|slice|swipe|fast|party/i, boom: /boom|bang|blast|impact|explosion|hits?/i,
    pop: /pop/i, click: /click|tap|button|\bui\b|ui\d|mouse/i, ding: /ding|ping|bell|success|bonus|glock|notification/i,
    riser: /riser|rise|build/i, tick: /typ|keyboard|tick|clock/i,
  };
  const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|flac|wma)$/i;
  function myLib() { try { return loadSettings().sfxLib || {}; } catch (e) { return {}; } }
  function saveLib(lib) { try { saveSettings({ sfxLib: lib }); } catch (e) {} }
  // every audio file under the folder (two levels down), with its length
  function scanSounds(dir) {
    const out = [];
    const walk = (d, depth) => {
      let names = [];
      try { names = fs.readdirSync(d); } catch (e) { return; }
      names.forEach((n) => {
        const p = path.join(d, n);
        let st = null;
        try { st = fs.statSync(p); } catch (e) { return; }
        if (st && st.isDirectory && st.isDirectory()) { if (depth < 2 && !/preview/i.test(n)) walk(p, depth + 1); return; }
        if (AUDIO_EXT.test(n)) out.push({ file: p, name: n.replace(/\.[^.]+$/, '') });
      });
    };
    walk(dir, 0);
    return out;
  }
  // where a sound is loudest (s) and how long it is, from ffmpeg's levels
  function soundShape(file) {
    return new Promise((resolve) => {
      let txt = '';
      let p;
      try {
        p = spawn(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-af', 'aresample=8000,asetnsamples=n=160,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-', '-f', 'null', '-']);
      } catch (e) { resolve(null); return; }
      p.stdout.on('data', (d) => { txt += String(d); });
      p.on('close', () => {
        let best = -1e9, at = 0, t = 0, end = 0;
        txt.split('\n').forEach((line) => {
          const m = /pts_time:([\d.]+)/.exec(line);
          if (m) { t = Number(m[1]); end = t; return; }
          const v = /Peak_level=(-?[\d.]+|-inf)/.exec(line);
          if (v && v[1] !== '-inf' && Number(v[1]) > best + 0.5) { best = Number(v[1]); at = t; }
        });
        resolve(end > 0 ? { peak: Math.round(at * 1000) / 1000, dur: Math.round((end + 0.02) * 1000) / 1000 } : null);
      });
    });
  }
  // the folder chosen: scan it, give each slot the best-named short file
  async function chooseSoundFolder(onStep) {
    let dir = '';
    try { const r = window.cep.fs.showOpenDialog(false, true, tx('የድምፅ ውጤቶች አቃፊ', 'Your sound effects folder')); dir = (r && r.data && r.data[0]) || ''; } catch (e) {}
    if (!dir) return null;
    return useSoundFolder(dir, onStep);
  }
  async function useSoundFolder(dir, onStep) {
    const files = scanSounds(dir);
    const lib = { dir, files: [], map: {} };
    // four at a time (a folder of 200 sounds in about half a minute)
    let next = 0, done = 0;
    const shapes = new Array(files.length);
    const worker = async () => {
      while (next < files.length) {
        const i = next++;
        shapes[i] = await soundShape(files[i].file);
        if (onStep) onStep(++done, files.length);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    files.forEach((f, i) => { const sh = shapes[i]; if (sh && sh.dur > 0.03) lib.files.push(Object.assign({}, f, sh)); });
    E.SFX.forEach((slot) => {
      const ok = lib.files.filter((f) => SFX_KEYS[slot].test(f.name) && f.dur <= (slot === 'riser' || slot === 'tick' ? 8 : 4));
      // the slot's own word first ("Boom…" before "Bang…"), then the cleanest (shortest) name
      const own = (f) => (new RegExp(slot === 'whoosh' ? 'w+h?oo+sh' : slot, 'i').test(f.name) ? 0 : 1);
      ok.sort((a, b) => own(a) - own(b) || a.name.length - b.name.length);
      if (ok.length) lib.map[slot] = { file: ok[0].file, peak: ok[0].peak };
    });
    saveLib(lib);
    return lib;
  }
  // a slot's sound now: the editor's file (when it is there) or ours
  function sfxSource(name) {
    const m = myLib().map || {};
    const own = m[name];
    if (own && own.file) { try { if (fs.existsSync(own.file)) return { file: own.file, peak: Number(own.peak) || 0, own: true }; } catch (e) {} }
    return { file: sfxFile(name), peak: 0, own: false };
  }
  const OWNURL = {};
  const fileUrlOf = (f) => { if (!OWNURL[f]) { try { OWNURL[f] = APP.call('media', [f]); } catch (e) { OWNURL[f] = ''; } } return OWNURL[f]; };
  function playFile(f, vol) {
    const u = fileUrlOf(f);
    if (!u) return;
    try { const a = new Audio(u); a.volume = Math.max(0, Math.min(1, vol)); meterOn(a, 'sfx'); a.onended = () => { try { if (a._amhSrc) a._amhSrc.disconnect(); } catch (x) {} }; a.play().catch(() => {}); } catch (e) {}
  }
  // an event's real start: our sounds lead by SFX_LEAD; the editor's by their loudest moment
  function sfxAt(ev) {
    const src = sfxSource(ev.name);
    const t = src.own ? Math.max(0, ev.t - (E.SFX_LEAD[ev.name] || 0) - src.peak) : ev.t;
    return { t, file: src.file };
  }
  // 📚 a sound from the library at the playhead: it goes on the ♪ track (drag it there)
  async function soundAtPlayhead(f) {
    const id = await addMedia(f.file);
    if (!id) return;
    const at = Math.max(0, Math.min(time() - (f.peak || 0), total() - 0.1));
    const len = Math.min(media[id].dur || f.dur || 1, total() - at);
    const mid = newId();
    change('add sound', () => { mus = mus.concat([{ id: mid, m: id, in: 0, out: Math.round(len * 1000) / 1000, start: Math.round(at * 1000) / 1000, volume: 0.8, fadeIn: 0, fadeOut: 0, duck: 0 }]); });
    drawSoon();
  }
  function renderMySounds() {
    const lib = myLib();
    const head = el('div', 'st-row');
    const pick = btn('st-btn', lib.dir ? '📁 ' + tx('ሌላ አቃፊ', 'Another folder') : '📁 ' + tx('የድምፅ አቃፊዬን ምረጥ', 'Choose my sound folder'), '', async () => {
      const r = await chooseSoundFolder((i, n) => { pick.textContent = '⏳ ' + (i + 1) + ' / ' + n; });
      if (r) log('📁 ' + tx('ድምፆች ተገኝተዋል፦ ', 'Sounds found: ') + r.files.length);
      renderSound();
    });
    head.appendChild(pick);
    if (lib.dir) {
      head.appendChild(btn('st-btn', '↻ ' + tx('እንደገና ቃኝ', 'Scan again'), '', async () => { await useSoundFolder(lib.dir); renderSound(); }));
      head.appendChild(btn('st-btn', tx('የስቱዲዮውን ድምፆች ተጠቀም', 'Use the Studio\'s sounds'), '', () => { saveLib({}); renderSound(); }));
    }
    soundPane.appendChild(head);
    if (!lib.dir) {
      soundPane.appendChild(el('div', 'st-note', tx('የራስዎ የድምፅ ውጤቶች አሉ? አቃፊውን ይምረጡ — ስቱዲዮው በስማቸው ያስተካክላቸዋል (Woosh → ዉሽ፣ Boom → ቡም…)። ፋይሎቹ በዚህ ኮምፒውተር ብቻ ይቆያሉ።',
        'Have your own sound effects? Choose their folder — the Studio matches them by name (Woosh → whoosh, Boom → boom…). The files stay on this computer.')));
      return;
    }
    soundPane.appendChild(el('div', 'st-note', lib.dir + ' · ' + (lib.files || []).length + ' ' + tx('ድምፆች', 'sounds')));
    // each slot: which file plays (▶ to hear; "Studio" = ours)
    const N = SFXNAME();
    E.SFX.forEach((slot) => {
      const row = el('div', 'ed-row ms-row simple-ok');
      row.appendChild(el('span', 'ed-lab', N[slot]));
      const sel2 = el('select', 'ms-sel');
      const cur = (lib.map || {})[slot];
      const opt = (v, t) => { const o = el('option', '', t); o.value = v; if ((cur ? cur.file : '') === v) o.selected = true; sel2.appendChild(o); };
      opt('', '★ ' + tx('የስቱዲዮው', 'Studio\'s'));
      const files = (lib.files || []).slice().sort((a, b) => (SFX_KEYS[slot].test(b.name) - SFX_KEYS[slot].test(a.name)) || a.name.localeCompare(b.name));
      files.forEach((f) => opt(f.file, (SFX_KEYS[slot].test(f.name) ? '● ' : '') + f.name + ' · ' + f.dur.toFixed(1) + 's'));
      sel2.addEventListener('change', () => {
        const L2 = myLib();
        L2.map = L2.map || {};
        const f = (L2.files || []).find((x) => x.file === sel2.value);
        if (f) L2.map[slot] = { file: f.file, peak: f.peak }; else delete L2.map[slot];
        saveLib(L2);
        const s2 = sfxSource(slot);
        if (s2.own) playFile(s2.file, 0.8); else sfxPlay(slot, 0.8);
      });
      row.appendChild(sel2);
      row.appendChild(btn('br-chip', '▶', tx('ያዳምጡ', 'Listen'), () => { const s2 = sfxSource(slot); if (s2.own) playFile(s2.file, 0.8); else sfxPlay(slot, 0.8); }));
      soundPane.appendChild(row);
    });
    // 📚 the whole library: hear it, put it at the playhead
    soundPane.appendChild(el('div', 'ed-sec', '📚 ' + tx('የድምፅ ቤተ-መጽሐፍት', 'Sound library') + ' · ' + tx('በማጫወቻው ቦታ ያስገቡ', 'add at the playhead')));
    const q = el('input', 'ed-in ms-q');
    q.placeholder = tx('ፈልግ… (cash, camera, laugh)', 'Search… (cash, camera, laugh)');
    const list = el('div', 'ms-list');
    const fill = () => {
      list.textContent = '';
      (lib.files || []).filter((f) => !q.value || f.name.toLowerCase().indexOf(q.value.toLowerCase()) >= 0).slice(0, 120).forEach((f) => {
        const r = el('div', 'ms-item');
        r.appendChild(btn('br-chip', '▶', tx('ያዳምጡ', 'Listen'), () => playFile(f.file, 0.8)));
        r.appendChild(el('span', 'ms-name', f.name));
        r.appendChild(el('span', 'ms-dur', f.dur.toFixed(1) + 's'));
        r.appendChild(btn('br-chip', '＋', tx('በማጫወቻው ቦታ ጨምር', 'Add at the playhead'), () => soundAtPlayhead(f)));
        list.appendChild(r);
      });
    };
    q.addEventListener('input', fill);
    fill();
    soundPane.appendChild(q);
    soundPane.appendChild(list);
  }
  // ── 🎚 the mixer (1.87) ──────────────────────────────────────────────
  let MIXSEL = 'voice';
  const MIXNAME = () => ({ voice: tx('ንግግር', 'Voice'), video: tx('ቪዲዮ', 'Video'), music: tx('ሙዚቃ', 'Music'), sfx: tx('ውጤቶች', 'Effects'), master: tx('ማስተር', 'Master') });
  function setMix(bus, patch) {
    const mx = Object.assign({}, snd.mix || {});
    mx[bus] = Object.assign({}, mx[bus] || {}, patch);
    snd = Object.assign({}, snd, { mix: mx });
    busApply();
  }
  function mixerEl() {
    const box = el('div', 'ed-mixer');
    const M = E.mixOf(snd);
    const N = MIXNAME();
    const strips = el('div', 'ed-strips');
    const meters = {};
    let live = false;
    const liveMix = (bus, patch) => { if (!live) { pushReviewUndo('mixer'); live = true; } setMix(bus, patch); };
    const liveEnd = () => { live = false; ST.saveSoon(); };
    const fmtDb = (v) => (v <= -40 ? '−∞' : (v > 0 ? '+' : '') + (Math.round(v * 10) / 10));
    E.MIX_BUSES.concat(['master']).forEach((b) => {
      const S2 = b === 'master' ? M.master : M[b];
      const st = el('div', 'ed-strip' + (MIXSEL === b ? ' sel' : '') + (b === 'master' ? ' master' : ''));
      st.appendChild(btn('ed-sname', N[b], '', () => { MIXSEL = b; renderSound(); }));
      const mid = el('div', 'ed-smid');
      const mt = el('div', 'ed-smeter'); const mb = el('div', 'ed-smeter-bar'); mt.appendChild(mb); meters[b] = mb;
      const fw = el('div', 'ed-vfader-wrap');
      const f = el('input', 'ed-vfader'); f.type = 'range'; f.min = -40; f.max = 12; f.step = 0.5; f.value = Math.max(-40, S2.g);
      const val = el('div', 'ed-sval', fmtDb(S2.g));
      f.addEventListener('input', () => { const v = Number(f.value); liveMix(b, { g: v <= -40 ? -60 : v }); val.textContent = fmtDb(v); });
      f.addEventListener('change', liveEnd);
      f.addEventListener('dblclick', () => { f.value = 0; liveMix(b, { g: 0 }); liveEnd(); val.textContent = fmtDb(0); });
      fw.appendChild(f);
      mid.appendChild(mt); mid.appendChild(fw);
      st.appendChild(mid);
      st.appendChild(val);
      const bt = el('div', 'ed-sbtns');
      if (b === 'master') {
        bt.appendChild(btn('ed-sbtn' + (M.master.limit ? ' on' : ''), 'L', tx('የደህንነት ሊሚተር፦ ድምፁ ከ−1 dB አያልፍም (አይሰነጠቅም)', 'Safety limiter: the sound never goes over −1 dB (no crackle)'),
          () => { change('mixer', () => setMix('master', { limit: !M.master.limit })); renderSound(); }));
      } else {
        bt.appendChild(btn('ed-sbtn mute' + (S2.mute ? ' on' : ''), 'M', tx('ድምፀ-ከል (በመላክም)', 'Mute (also in the export)'), () => { change('mixer', () => setMix(b, { mute: !S2.mute })); renderSound(); }));
        bt.appendChild(btn('ed-sbtn solo' + (S2.solo ? ' on' : ''), 'S', tx('ይህን ብቻ ያዳምጡ (ሲላክ ሁሉም ይሰማል)', 'Listen to this one alone (the export plays them all)'), () => { setMix(b, { solo: !S2.solo }); ST.saveSoon(); renderSound(); }));
      }
      st.appendChild(bt);
      if (b !== 'master') {
        const p = el('input', 'ed-span'); p.type = 'range'; p.min = -1; p.max = 1; p.step = 0.05; p.value = S2.pan;
        p.title = tx('ግራ ↔ ቀኝ', 'Left ↔ right');
        p.addEventListener('input', () => liveMix(b, { pan: Number(p.value) }));
        p.addEventListener('change', liveEnd);
        p.addEventListener('dblclick', () => { p.value = 0; liveMix(b, { pan: 0 }); liveEnd(); });
        st.appendChild(p);
      }
      strips.appendChild(st);
    });
    box.appendChild(strips);
    // the chosen strip's sound: EQ, compressor (or the master's reading)
    const det = el('div', 'ed-sdet');
    if (MIXSEL === 'master') {
      const lufs = el('div', 'ed-lufs', '— LUFS');
      det.appendChild(lufs);
      meters._lufs = lufs;
      det.appendChild(el('div', 'st-note', tx('ሲጫወት የሚሰማው ድምፅ መጠን (LUFS)። ሲላክ ከታች በመረጡት መጠን ይስተካከላል።', 'How loud the playing sound is (LUFS). The export is set to the loudness chosen below.')));
    } else {
      const S2 = M[MIXSEL];
      det.appendChild(el('div', 'ed-hint2', N[MIXSEL] + ' · EQ'));
      const pr = el('div', 'br-chips');
      const names = MIXSEL === 'music' ? ['flat', 'under', 'bass'] : MIXSEL === 'voice' ? ['flat', 'clear', 'warm', 'podcast', 'radio', 'phone'] : ['flat', 'clear', 'bass', 'phone'];
      names.forEach((k) => {
        const P = E.MIX_PRESETS[k].v;
        const on = ['lo', 'mid', 'hi', 'comp'].every((q) => Math.abs(S2[q] - P[q]) < 1e-6);
        pr.appendChild(btn('br-chip' + (on ? ' on' : ''), tx(E.MIX_PRESETS[k].name[0], E.MIX_PRESETS[k].name[1]), '', () => { change('mixer', () => setMix(MIXSEL, P)); renderSound(); }));
      });
      det.appendChild(pr);
      const sl = (label, key, min, max, step, show) => {
        const row = el('div', 'ed-row');
        row.appendChild(el('span', 'ed-lab', label));
        const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step; r.value = S2[key];
        const v2 = el('span', 'ed-val', show(S2[key]));
        r.addEventListener('input', () => { liveMix(MIXSEL, { [key]: Number(r.value) }); v2.textContent = show(Number(r.value)); });
        r.addEventListener('change', liveEnd);
        r.addEventListener('dblclick', () => { r.value = 0; liveMix(MIXSEL, { [key]: 0 }); liveEnd(); v2.textContent = show(0); });
        row.appendChild(r); row.appendChild(v2);
        det.appendChild(row);
      };
      const db = (v) => (v > 0 ? '+' : '') + Math.round(v * 10) / 10 + ' dB';
      sl(tx('ዝቅተኛ (100 Hz)', 'Low (100 Hz)'), 'lo', -15, 15, 0.5, db);
      sl(tx('ግልጽነት (2.5 kHz)', 'Presence (2.5 kHz)'), 'mid', -15, 15, 0.5, db);
      sl(tx('ከፍተኛ (10 kHz)', 'Air (10 kHz)'), 'hi', -15, 15, 0.5, db);
      sl(tx('አስተካክል (ኮምፕረሰር)', 'Even out (compressor)'), 'comp', 0, 1, 0.01, (v) => Math.round(v * 100) + '%');
    }
    box.appendChild(det);
    if (!AC) box.appendChild(el('div', 'st-note pro-only', tx('▶ ሲጫወት ሜትሮቹ ይንቀሳቀሳሉ።', 'The meters move while it plays (▶).')));
    // the meters, while the mixer is on screen
    const peak = (an) => { an.getFloatTimeDomainData(MBUF); let pk = 0; for (let i = 0; i < an.fftSize; i++) { const a = Math.abs(MBUF[i]); if (a > pk) pk = a; } return pk > 0 ? 20 * Math.log10(pk) : -60; };
    let lastL = 0;
    const tickM = (now) => {
      if (!box.isConnected) return;
      // 1.94.64 (E3): stopped, the meters look 4 times a second instead of every frame
      if (!playing) { setTimeout(() => requestAnimationFrame(tickM), 250); return; }
      requestAnimationFrame(tickM);
      if (!BUS) return;
      E.MIX_BUSES.forEach((b) => { const d = Math.max(-60, peak(BUS[b].an)); meters[b].style.height = Math.round((d + 60) / 60 * 100) + '%'; meters[b].className = 'ed-smeter-bar' + (d > -1 ? ' red' : d > -9 ? ' yel' : ''); });
      const dm = Math.max(-60, peak(AN));
      meters.master.style.height = Math.round((dm + 60) / 60 * 100) + '%';
      meters.master.className = 'ed-smeter-bar' + (dm > -1 ? ' red' : dm > -9 ? ' yel' : '');
      if (meters._lufs && KAN && now - lastL > 250) {
        lastL = now;
        // momentary loudness: the last 400 ms, K-weighted, both channels
        const n = Math.min(KAN[0].fftSize, Math.round(AC.sampleRate * 0.4));
        let s = 0;
        KAN.forEach((a) => { a.getFloatTimeDomainData(KBUF); for (let i = KBUF.length - n; i < KBUF.length; i++) s += KBUF[i] * KBUF[i]; });
        const l = s > 0 ? -0.691 + 10 * Math.log10(s / n) : -70;
        meters._lufs.textContent = (playing && l > -70 ? (Math.round(l * 10) / 10) : '—') + ' LUFS';
      }
    };
    requestAnimationFrame(tickM);
    return box;
  }
  const MBUF = new Float32Array(1024);
  const KBUF = new Float32Array(32768);
  function renderSound() {
    soundPane.textContent = '';
    // 1.95.2 (owner: "the sound customization"): the one-click jobs first -
    // clean the voice, a voice sound, loudness, effects, music; the mixer
    // (faders, EQ dials, meters) waits in one Pro fold at the end
    soundPane.appendChild(el('div', 'ed-sec', '🎙 ' + tx('የንግግር ድምፅ', 'Voice')));
    const cl = el('label', 'ed-check');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!snd.clean;
    cb.addEventListener('change', () => { change('sound', () => { snd = Object.assign({}, snd, { clean: cb.checked }); }); renderSound(); });
    cl.appendChild(cb);
    cl.appendChild(el('span', '', tx('ድምፁን አጽዳ — የጀርባ ጫጫታን ያስወግዳል', 'Clean the voice — takes out the noise behind it')));
    soundPane.appendChild(cl);
    if (snd.clean) {
      const hear = el('div', 'st-seg');
      [[false, tx('በፊት', 'Before')], [true, tx('በኋላ', 'After')]].forEach(([v, t]) => hear.appendChild(btn(cleanHear === v ? 'on' : '', '👂 ' + t, tx('ልዩነቱን ይስሙ (ኤክስፖርቱ ሁልጊዜ የጸዳው ነው)', 'Hear the difference (the export is always the cleaned one)'), () => {
        cleanHear = v; renderSound(); if (!playing) play();
      })));
      soundPane.appendChild(hear);
      cleanNote = el('div', 'st-note');
      soundPane.appendChild(cleanNote);
      cleanPaint();
      cleanSoon();
    }
    {
      // the voice's sound in one click (the voice strip's EQ presets)
      const MV = E.mixOf(snd).voice;
      const vrow = el('div', 'br-chips ed-vstyle');
      ['flat', 'clear', 'warm', 'podcast', 'radio', 'phone'].forEach((k) => {
        const P = E.MIX_PRESETS[k].v;
        const on = ['lo', 'mid', 'hi', 'comp'].every((q) => Math.abs(MV[q] - P[q]) < 1e-6);
        vrow.appendChild(btn('br-chip' + (on ? ' on' : ''), tx(E.MIX_PRESETS[k].name[0], E.MIX_PRESETS[k].name[1]), '', () => { change('mixer', () => setMix('voice', P)); renderSound(); }));
      });
      soundPane.appendChild(vrow);
    }
    soundPane.appendChild(el('div', 'ed-sec', '📢 ' + tx('የድምፅ መጠን (loudness)', 'Loudness')));
    const seg = el('div', 'st-seg ed-loud');
    [['off', tx('እንዳለ', 'As it is')], ['web', 'YouTube · TikTok'], ['tv', tx('ቲቪ', 'TV')]].forEach(([v, t]) => {
      seg.appendChild(btn((snd.loud || 'off') === v ? 'on' : '', t, '', () => { change('sound', () => { snd = Object.assign({}, snd, { loud: v }); }); renderSound(); }));
    });
    soundPane.appendChild(seg);
    // 1.95.14: clips from different cameras / phones, one level
    const lv = levelable();
    if (new Set(lv.map((c) => c.m)).size >= 2) {
      const er = el('div', 'st-row');
      const eb = btn('st-btn', '🎚 ' + tx('የክሊፖቹን ድምፅ እኩል አድርግ', 'Even out the clips'), tx('እያንዳንዱን ክሊፕ ይለካል፤ ጮክ ያለውን ዝቅ፣ ቀስ ያለውን ከፍ ያደርጋል — ሁሉም እኩል ይሰማሉ', 'Measures each clip: the loud ones down, the quiet ones up — they all sound alike'), () => evenOut(eb));
      er.appendChild(eb);
      soundPane.appendChild(er);
    }
    soundPane.appendChild(el('div', 'st-note', snd.loud === 'web' ? tx('−14 LUFS፦ YouTube፣ TikTok፣ Instagram የሚጠብቁት — ቪዲዮዎ ከሌሎቹ እኩል ይሰማል።', '−14 LUFS: what YouTube, TikTok and Instagram expect — your video sounds as loud as the others.')
      : (snd.loud === 'tv' ? tx('−23 LUFS፦ የቲቪ ስርጭት መስፈርት (EBU R128)።', '−23 LUFS: the broadcast TV standard (EBU R128).') : tx('ድምፁ እንዳለ ይላካል።', 'The sound is exported as it is.'))));
    soundPane.appendChild(el('div', 'ed-sec', '🔊 ' + tx('የድምፅ ውጤቶች', 'Sound effects')));
    const fl = el('label', 'ed-check');
    const fcb = el('input'); fcb.type = 'checkbox'; fcb.checked = !!snd.sfx;
    fcb.addEventListener('change', () => { change('sound', () => { snd = Object.assign({}, snd, { sfx: fcb.checked }); }); renderSound(); drawSoon(); });
    fl.appendChild(fcb);
    fl.appendChild(el('span', '', tx('ራስ-ሰር የድምፅ ውጤቶች — በዙም ዉሽ፣ በርዕስ ፖፕ፣ በሽግግር ስዊሽ…', 'Automatic sound effects — a whoosh on zooms, a pop on titles, a swish on transitions…')));
    soundPane.appendChild(fl);
    if (snd.sfx) {
      const vr = el('div', 'ed-row simple-ok');
      vr.appendChild(el('span', 'ed-lab', tx('መጠን', 'Volume')));
      const r = el('input'); r.type = 'range'; r.min = 0.1; r.max = 1.5; r.step = 0.05; r.value = snd.sfxVol == null ? 0.7 : snd.sfxVol;
      const val = el('span', 'ed-val', Math.round(r.value * 100) + '%');
      r.addEventListener('input', () => { val.textContent = Math.round(r.value * 100) + '%'; });
      r.addEventListener('change', () => { change('sound', () => { snd = Object.assign({}, snd, { sfxVol: Number(r.value) }); }); sfxPlay('whoosh', Number(r.value) * 0.8); });
      vr.appendChild(r); vr.appendChild(val);
      soundPane.appendChild(vr);
      const n = E.sfxEvents({ snd, clips, ovl, txt, zm }, total()).length;
      soundPane.appendChild(el('div', 'st-note', n ? n + ' ' + tx('የድምፅ ውጤቶች በዚህ ቪዲዮ ውስጥ (በጊዜ መስመሩ ላይ 🔊)።', 'sound effects in this video (🔊 on the timeline).')
        : tx('ዙም፣ B-roll፣ ቴምፕሌት ወይም ሽግግር ሲጨምሩ ድምፁ ራሱ ይገባል።', 'Add a zoom, B-roll, template or transition — its sound comes by itself.')));
    }
    // 1.94.10 (owner: "I can't add a sound effect"): a tap puts the sound at
    // the playhead on the sound track (and plays it once); ↶ takes it back
    soundPane.appendChild(el('div', 'st-note', tx('ድምፅ ይንኩ — መጫወቻው ባለበት ቦታ ይገባል (↶ ይመልሳል)።', 'Tap a sound — it is added where the playhead is (↶ takes it back).')));
    const tryRow = el('div', 'br-chips');
    const N = SFXNAME();
    E.SFX.forEach((k) => tryRow.appendChild(btn('br-chip', '＋ ' + N[k], tx('በመጫወቻው ቦታ ይገባል', 'Add at the playhead'), () => addSfxAt(k))));
    soundPane.appendChild(tryRow);
    soundFold('mysounds', '📁 ' + tx('የኔ ድምፆች', 'My sounds'), '', renderMySounds);
    soundPane.appendChild(el('div', 'ed-sec', '♪ ' + tx('ሙዚቃ', 'Music')));
    if (!mus.length) {
      soundPane.appendChild(el('div', 'st-note', tx('ሙዚቃ ፋይል (mp3፣ wav፣ m4a) ወደ መስኮቱ ይጎትቱ ወይም ከ📁 ሚዲያ ያስገቡ — ከዋናው መስመር በታች ይገባል።', 'Drop a music file (mp3, wav, m4a) onto the window or import it in 📁 Media — it goes under the main track.')));
    } else {
      mus.forEach((o) => {
        const b = btn('st-btn ed-mrow', '♪ ' + (media[o.m] ? media[o.m].name : ''), '', () => { sel = o.id; renderInspector(); ST.showTab('clip'); frame(); drawSoon(); });
        soundPane.appendChild(b);
      });
    }
    soundFold('mix', '🎚 ' + tx('ድምፁን በትክክል ያስተካክሉ (ሚክሰር)', 'Fine-tune sound (mixer)'), 'pro-only', () => soundPane.appendChild(mixerEl()));
    soundPane.appendChild(el('div', 'st-note', tx('ማጽዳትና loudness ሲላክ ይሠራሉ፤ ሚክሰሩ በሚጫወትም ሲላክም ይሠራል።', 'Cleaning and loudness are applied when you export; the mixer works both while playing and in the export.')));
  }
  // a closed fold on the Sound tab (remembered while the Studio is open);
  // what fill() adds to soundPane goes inside it
  function soundFold(id, title, cls, fill) {
    const d = el('details', 'ed-cfold ed-fine' + (cls ? ' ' + cls : ''));
    d.open = !!CFOLD[id];
    d.addEventListener('toggle', () => { CFOLD[id] = d.open; });
    d.appendChild(el('summary', '', title));
    const from = soundPane.lastChild;
    fill();
    const moving = [];
    for (let n = from ? from.nextSibling : soundPane.firstChild; n; n = n.nextSibling) moving.push(n);
    moving.forEach((n) => d.appendChild(n));
    soundPane.appendChild(d);
  }

  // ── 🇪🇹 Templates (1.62): the preview canvas, the gallery, ⚙ settings ──
  // The editor measures text with the real fonts — the export uses the same
  // numbers (E.setMeasure), so boxes fit the words in both.
  const mctx = document.createElement('canvas').getContext('2d');
  const fontCss = (font, S, bold) => (bold ? '700 ' : '400 ') + (S * E.fontInfo(font).css) + "px 'AC " + (hasFont(font) ? font : 'sans') + "', 'Abyssinica SIL', serif";
  E.setMeasure((text, font, S, bold, fsp) => {
    if (!mctx) return 0;
    mctx.font = fontCss(font, S, bold);
    try { mctx.letterSpacing = (fsp || 0) + 'px'; } catch (e) {}
    return mctx.measureText(String(text || '')).width;
  });
  let TPLCACHE = {};
  if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', () => { TPLCACHE = {}; });
  function tplLayersOf(it, W, H) {
    const key = JSON.stringify([it.tpl, it.text, it.sub, it.accent, it.color, it.font, it.size, it.fx, it.fy, it.speed, it.end, it.theme, it.in, it.out, W, H,
      it.ow, it.oc, it.sd, it.sb, it.shc, it.sha, it.bg, it.lsp, it.align, it.anim, it.gr, hasFont(it.font)]);
    if (!TPLCACHE[key]) TPLCACHE[key] = E.tplLayers(it, W, H);
    return TPLCACHE[key];
  }
  const BLUR_K = 1;
  // one template at τ seconds after its start, in canvas px (k = screen px per canvas px)
  function drawTpl(c2, it, tau, k, W, H, boxOut) {
    const T = tplLayersOf(it, W, H);
    let bb = null;
    T.layers.forEach((l) => {
      if (tau < l.on || tau >= l.off) return;
      const st = E.tplState(l, tau);
      const last = Math.abs(l.off - T.len) < 0.01;
      const fade = last ? E.tplFade(T, tau) : 1;
      const a = Math.max(0, Math.min(1, st.al)) * fade;
      if (a <= 0.001) return;
      c2.save();
      if (l.gb) {
        // a gradient band: on whole pixels, so the bands never show a seam
        c2.globalAlpha = a * (l.a == null ? 1 : l.a);
        c2.fillStyle = l.color;
        const y0 = Math.round((l.y - l.h / 2) * k), y1 = Math.round((l.y + l.h / 2) * k);
        c2.fillRect(-2, y0, W * k + 4, y1 - y0);
        c2.restore();
        return;
      }
      c2.scale(k, k);
      if (l.clipY) { c2.beginPath(); c2.rect(-W, l.clipY[0], 3 * W, l.clipY[1] - l.clipY[0]); c2.clip(); }
      else if (st.wipe < 1 || l.slit) {
        const bx = l.kind === 'text' ? { x0: l.x - l.w2 - l.S, x1: l.x + l.w2 + l.S, y0: l.y - l.S, y1: l.y + l.S }
          : { x0: l.x - (l.w || 0) / 2 - 2, x1: l.x + (l.w || 0) / 2 + 2, y0: l.y - (l.h || 0) / 2 - 2, y1: l.y + (l.h || 0) / 2 + 2 };
        const wx = E.wipeX(l, bx, st.wipe);
        c2.beginPath(); c2.rect(wx[0], bx.y0, Math.max(0, wx[1] - wx[0]), bx.y1 - bx.y0); c2.clip();
      }
      c2.translate(l.x + st.mv[0], l.y + st.mv[1]);
      if (st.rot) c2.rotate(st.rot * Math.PI / 180);
      const sc = Math.max(0, st.sc) / 100;
      c2.scale(l.sy ? 1 : sc, sc);
      if (l.kind !== 'text' && l.bl) c2.filter = 'blur(' + (l.bl * BLUR_K * k) + 'px)';
      if (l.kind === 'rect') {
        c2.globalAlpha = a * (l.a == null ? 1 : l.a);
        c2.fillStyle = l.color;
        c2.beginPath();
        const r = Math.min(l.r || 0, l.w / 2, l.h / 2);
        if (c2.roundRect) c2.roundRect(-l.w / 2, -l.h / 2, l.w, l.h, r); else c2.rect(-l.w / 2, -l.h / 2, l.w, l.h);
        c2.fill();
      } else if (l.kind === 'poly') {
        c2.globalAlpha = a * (l.a == null ? 1 : l.a);
        c2.fillStyle = l.color;
        c2.beginPath();
        l.pts.forEach((p, i) => { if (i) c2.lineTo(p[0] - l.x, p[1] - l.y); else c2.moveTo(p[0] - l.x, p[1] - l.y); });
        c2.closePath(); c2.fill();
      } else {
        c2.font = fontCss(l.font, l.S, l.bold);
        try { c2.letterSpacing = (st.sp || 0) + 'px'; } catch (e) {}
        c2.textAlign = 'center'; c2.textBaseline = 'middle';
        c2.lineJoin = 'round';
        // softness (libass \\blur: about the same spread as a canvas blur)
        const bl = (l.bl || 0) + (st.bl || 0);
        if (bl > 0.05) c2.filter = 'blur(' + (bl * BLUR_K * k) + 'px)';
        const shc = l.shc || '#000';
        if (l.sh) { c2.globalAlpha = a * (l.sha == null ? 0.55 : l.sha); c2.fillStyle = shc; if (l.ob) { c2.lineWidth = l.ob * 2; c2.strokeStyle = shc; c2.strokeText(l.text, l.sh, l.sh); } c2.fillText(l.text, l.sh, l.sh); }
        if (l.ob) { c2.globalAlpha = a * (l.oa == null ? 1 : l.oa); c2.lineWidth = l.ob * 2; c2.strokeStyle = l.oc || '#000'; c2.strokeText(l.text, 0, 0); }
        const fa = l.a == null ? 1 : l.a;
        if (fa > 0) { c2.globalAlpha = a * fa; c2.fillStyle = l.color; c2.fillText(l.text, 0, 0); }
        else if (l.ob && !l.under) {
          // an outline word (libass draws the outline outside the letters only)
          c2.globalCompositeOperation = 'destination-out'; c2.globalAlpha = 1; c2.fillText(l.text, 0, 0); c2.globalCompositeOperation = 'source-over';
        }
      }
      c2.filter = 'none';
      c2.restore();
      const hw = l.kind === 'text' ? l.w2 : (l.w || 0) / 2, hh = l.kind === 'text' ? l.S / 2 : (l.h || 0) / 2;
      if (l.kind !== 'poly' && !l.under && !(l.bl && l.kind === 'rect')) bb = bb ? { x0: Math.min(bb.x0, l.x - hw), y0: Math.min(bb.y0, l.y - hh), x1: Math.max(bb.x1, l.x + hw), y1: Math.max(bb.y1, l.y + hh) }
        : { x0: l.x - hw, y0: l.y - hh, x1: l.x + hw, y1: l.y + hh };
    });
    if (boxOut) boxOut[it.id] = bb;
  }
  // the canvas over the picture (under the captions)
  const tcv = document.createElement('canvas');
  tcv.className = 'ed-tplcv';
  const TPLBOX = {};
  function syncTemplates(t) {
    if (!tcv.parentNode && stage) { const cap = $('appCap'); stage.insertBefore(tcv, cap && cap.parentNode === stage ? cap : null); }
    const { w: W, h: H } = E.canvasSize(fmt);
    const sw = stageW() || 0, shh = stageH() || 0, dpr = window.devicePixelRatio || 1;
    if (tcv.width !== Math.round(sw * dpr) || tcv.height !== Math.round(shh * dpr)) { tcv.width = Math.round(sw * dpr); tcv.height = Math.round(shh * dpr); tcv.style.width = sw + 'px'; tcv.style.height = shh + 'px'; }
    const c2 = tcv.getContext('2d');
    c2.setTransform(1, 0, 0, 1, 0, 0);
    c2.clearRect(0, 0, tcv.width, tcv.height);
    Object.keys(TPLBOX).forEach((id) => { delete TPLBOX[id]; });
    const k = (sw / W) * dpr;
    txt.slice().sort((a, b) => rowOf(a) - rowOf(b)).forEach((it) => {
      if (!it.tpl || t < it.start || t >= it.start + E.ovLen(it) || t >= total() || rowHidden('tx', rowOf(it))) return;
      drawTpl(c2, it, t - it.start, k, W, H, TPLBOX);
      const b = TPLBOX[it.id];
      if (b && it.id === sel) {
        c2.save(); c2.scale(k, k); c2.strokeStyle = '#2ECC71'; c2.lineWidth = 2 / (k / dpr); c2.setLineDash([8 / (k / dpr), 6 / (k / dpr)]);
        c2.strokeRect(b.x0 - 10, b.y0 - 10, b.x1 - b.x0 + 20, b.y1 - b.y0 + 20); c2.restore();
      }
    });
  }
  // a press on a template in the picture: select it, drag it (its fx / fy)
  function tplAt(e) {
    const { w: W } = E.canvasSize(fmt);
    const r = stage.getBoundingClientRect(), k = (stageW() || 1) / W;
    const x = (e.clientX - r.left) / k, y = (e.clientY - r.top) / k;
    const ids = Object.keys(TPLBOX).reverse();
    return ids.find((id) => { const b = TPLBOX[id]; return b && x >= b.x0 - 14 && x <= b.x1 + 14 && y >= b.y0 - 14 && y <= b.y1 + 14; }) || null;
  }
  stage.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const id = tplAt(e);
    if (!id) return;
    e.stopImmediatePropagation(); e.preventDefault();
    const it = txt.find((x) => x.id === id);
    if (sel !== id) { sel = id; renderInspector(); ST.showTab('clip'); }
    const P = E.tplOf(it);
    const { w: W, h: H } = E.canvasSize(fmt);
    pushReviewUndo('move template');
    const k = stageW() / W, x0 = e.clientX, y0 = e.clientY;
    const mm = (ev) => {
      const fx = Math.round((P.fx + (ev.clientX - x0) / k / W) * 1000) / 1000, fy = Math.round((P.fy + (ev.clientY - y0) / k / H) * 1000) / 1000;
      txt = txt.map((x) => (x.id === id ? Object.assign({}, x, { fx: Math.max(0, Math.min(1, fx)), fy: Math.max(0, Math.min(1, fy)) }) : x));
      frame();
    };
    const mu = () => { document.removeEventListener('mousemove', mm); document.removeEventListener('mouseup', mu); renderInspector(); ST.saveSoon(); };
    document.addEventListener('mousemove', mm);
    document.addEventListener('mouseup', mu);
  }, true);

  // the gallery (＋ T Text): basics, then the template groups, with live thumbnails
  // 1.95.96 (owner: few perfect looks first): the gallery opens on the six
  // best; every other look is one click away under "More looks"
  const TPL_BEST = ['cinema', 'hook', 'stack', 'lower', 'minimal', 'k_center'];
  let TGROUP = 'best';
  let TMORE = false;
  let thumbRaf = 0;
  const TW = 176, TH = 99;
  function myTemplates() { try { const l = loadSettings().myTemplates; return Array.isArray(l) ? l.filter((x) => x && x.tpl && E.TEMPLATES[x.tpl]) : []; } catch (e) { return []; } }
  function renderTextMenu() {
    tmenu.textContent = '';
    tmenu.className = 'ed-tmenu ed-tgal';
    const mine = myTemplates();
    if (TGROUP === 'mine' && !mine.length) TGROUP = 'best';
    const best = TPL_BEST.filter((id) => E.TEMPLATES[id]);
    if (TMORE) {
      const tabs = el('div', 'tg-tabs');
      const groups = [['best', tx('ምርጥ', 'Best')], ['basic', tx('ቀላል ጽሑፍ', 'Basic text')]].concat(mine.length ? [['mine', '★ ' + tx('የኔ', 'Mine')]] : [])
        .concat(Object.keys(E.TPL_GROUPS).map((g) => [g, tx(E.TPL_GROUPS[g][0], E.TPL_GROUPS[g][1])]));
      groups.forEach(([g, name]) => tabs.appendChild(btn('tg-tab' + (TGROUP === g ? ' on' : ''), name, '', () => { TGROUP = g; renderTextMenu(); })));
      tmenu.appendChild(tabs);
    } else {
      TGROUP = 'best';
      tmenu.appendChild(el('div', 'tg-head', tx('ምርጥ ጽሑፎች', 'Best looks')));
    }
    const grid = el('div', 'tg-grid');
    const thumbs = [];
    if (TGROUP === 'basic') {
      [['title', tx('ርዕስ', 'Title'), tx('ትልቅ፣ በመሃል', 'Big, in the middle')], ['lower', tx('የስም ጽሑፍ', 'Lower third'), tx('ስምና ማዕረግ ከታች', 'Name and title, bottom left')],
        ['box', tx('በሳጥን ላይ', 'On a box'), tx('ጽሑፍ በጨለማ ሳጥን ላይ', 'Text on a dark box')], ['plain', tx('ቀላል ጽሑፍ', 'Plain text'), tx('ነጭ ከጥቁር ጠርዝ ጋር', 'White with a dark edge')]].forEach(([pr, name, sub]) => {
        const b = btn('ed-tmi', '', '', () => { tmenu.style.display = 'none'; addText(pr); });
        b.appendChild(el('b', '', name)); b.appendChild(el('span', '', sub));
        grid.appendChild(b);
      });
      grid.classList.add('tg-basic');
    } else {
      const list = TGROUP === 'mine' ? mine.map((m) => Object.assign({}, m, { _mine: true }))
        : TGROUP === 'best' ? best.map((id) => ({ tpl: id }))
        : Object.keys(E.TEMPLATES).filter((id) => E.TEMPLATES[id].g === TGROUP).map((id) => ({ tpl: id }));
      list.forEach((spec) => {
        const D = E.TEMPLATES[spec.tpl];
        const card = btn('tg-card', '', '', () => { tmenu.style.display = 'none'; addTemplate(spec); });
        const cv = el('canvas', 'tg-cv');
        cv.width = TW * 2; cv.height = TH * 2;
        card.appendChild(cv);
        card.appendChild(el('b', '', spec._mine ? spec.name : tx(D.name[0], D.name[1])));
        if (spec._mine) {
          const del = el('i', 'tg-del', '✕');
          del.title = tx('ሰርዝ', 'Delete');
          del.addEventListener('click', (e) => { e.stopPropagation(); saveSettings({ myTemplates: myTemplates().filter((x) => x.name !== spec.name) }); renderTextMenu(); });
          card.appendChild(del);
        }
        grid.appendChild(card);
        thumbs.push({ cv, it: Object.assign({ id: 'thumb', start: 0, in: 0, out: 3.2 }, spec, { _mine: undefined, name: undefined }) });
      });
      if (TGROUP === 'studio') {
        // ✍ one card per look, each with its own animation
        grid.textContent = ''; thumbs.length = 0;
        Object.keys(E.TITLE_LOOKS).forEach((lk) => {
          const spec = Object.assign({ tpl: 'studio', anim: TITLE_LOOK_ANIM[lk] || 'pop' }, E.titleLook(lk));
          const card = btn('tg-card', '', '', () => { tmenu.style.display = 'none'; addTemplate(spec); });
          const cv = el('canvas', 'tg-cv'); cv.width = TW * 2; cv.height = TH * 2;
          card.appendChild(cv);
          card.appendChild(el('b', '', tx(E.TITLE_LOOKS[lk].name[0], E.TITLE_LOOKS[lk].name[1])));
          grid.appendChild(card);
          thumbs.push({ cv, it: Object.assign({ id: 'thumb', start: 0, in: 0, out: 3.2, text: tx('የእርስዎ ርዕስ', 'የእርስዎ ርዕስ') }, spec) });
        });
      }
      if (TGROUP === 'holiday') {
        // one card per holiday
        grid.textContent = ''; thumbs.length = 0;
        Object.keys(E.HOLIDAYS).forEach((th) => {
          const card = btn('tg-card', '', '', () => { tmenu.style.display = 'none'; addTemplate({ tpl: 'holiday', theme: th }); });
          const cv = el('canvas', 'tg-cv'); cv.width = TW * 2; cv.height = TH * 2;
          card.appendChild(cv);
          card.appendChild(el('b', '', tx(E.HOLIDAYS[th].name[0], E.HOLIDAYS[th].name[1])));
          grid.appendChild(card);
          thumbs.push({ cv, it: { id: 'thumb', tpl: 'holiday', theme: th, start: 0, in: 0, out: 3.2, size: 1.25 } });
        });
      }
    }
    tmenu.appendChild(grid);
    if (!TMORE) {
      tmenu.appendChild(btn('st-link tg-more', tx('ተጨማሪ ጽሑፎች', 'More looks') + ' — ' + tx('ቀላል ጽሑፍ፣ ርዕሶች፣ ወርቅ፣ በዓላት…', 'basic text, titles, gold, holidays…') + ' ▾', '', () => { TMORE = true; TGROUP = 'basic'; renderTextMenu(); }));
    }
    tmenu.appendChild(el('div', 'st-note', TGROUP === 'basic'
      ? tx('አንዱን ይጫኑ — በማጫወቻው ቦታ ይገባል።', 'Click one to add it at the playhead.')
      : tx('ካርዱ ላይ ሲያንዣብቡ ይንቀሳቀሳል — ይጫኑት፣ በማጫወቻው ቦታ ይገባል።', 'Each card plays its animation — click one to add it at the playhead.')));
    // the thumbnails play (only while the gallery is open)
    cancelAnimationFrame(thumbRaf);
    const t0 = performance.now();
    const loop = () => {
      if (tmenu.style.display === 'none' || !thumbs.length) return;
      const tau = ((performance.now() - t0) / 1000) % 3.4;
      thumbs.forEach(({ cv, it }) => {
        const c2 = cv.getContext('2d');
        c2.setTransform(1, 0, 0, 1, 0, 0);
        c2.fillStyle = '#26323a'; c2.fillRect(0, 0, cv.width, cv.height);
        c2.fillStyle = '#31414b'; c2.fillRect(0, cv.height * 0.62, cv.width, cv.height * 0.38);
        if (!it._fit) {
          // zoom the card onto the design itself (it is small on a full frame)
          const T = tplLayersOf(it, 1920, 1080);
          let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
          // a full-width banner: fit on its words, not the whole width
          const wide = T.layers.some((l) => l.kind === 'rect' && l.w > 1500 && !l.gb);
          T.layers.filter((l) => !l.gb && !l.under && (!wide || l.kind === 'text')).forEach((l) => {
            const hw = l.kind === 'text' ? l.w2 + l.S * 0.2 : l.kind === 'poly' ? Math.max.apply(null, l.pts.map((q) => Math.abs(q[0] - l.x))) : l.w / 2;
            const hh = l.kind === 'text' ? l.S * 0.6 : l.kind === 'poly' ? Math.max.apply(null, l.pts.map((q) => Math.abs(q[1] - l.y))) : l.h / 2;
            x0 = Math.min(x0, l.x - hw); x1 = Math.max(x1, l.x + hw); y0 = Math.min(y0, l.y - hh); y1 = Math.max(y1, l.y + hh);
          });
          const kk = Math.min(cv.width * 0.84 / Math.max(1, x1 - x0), cv.height * 0.72 / Math.max(1, y1 - y0), cv.width / 1920 * 3.2);
          it._fit = { k: kk, ox: cv.width / 2 - (x0 + x1) / 2 * kk, oy: cv.height / 2 - (y0 + y1) / 2 * kk };
        }
        c2.setTransform(1, 0, 0, 1, it._fit.ox, it._fit.oy);
        drawTpl(c2, it, tau, it._fit.k, 1920, 1080, null);
      });
      thumbRaf = requestAnimationFrame(loop);
    };
    thumbRaf = requestAnimationFrame(loop);
  }
  const TITLE_LOOK_ANIM = { clean: 'rise', outline: 'pop', yellow: 'slam', neon: 'blur', gold: 'spread', box: 'wipe', pill: 'jelly', marker: 'wrise',
    luxury: 'lfade', goldbar: 'wipe', fire: 'slam', ice: 'lblur', pinkpill: 'jelly', news: 'left', sticker: 'pop', hacker: 'type',
    brush: 'wrise', minimal: 'spread', comic: 'wslam', royal: 'lzoom' };
  const TPL_LEN = { subscribe: 3.2, cta: 4, banner: 5, price: 3, holiday: 5, cinema: 4.5, k_stack: 3.5, k_side: 3.5, k_center: 3.5, k_tag: 3.5, k_ladder: 4, k_hollow: 4, g_title: 4.5, g_name: 5, g_frame: 4.5, g_offer: 4 };
  // a title just added moves off the speaker's face (never one the editor has moved)
  async function offFace(it) {
    const q = clipAt(it.start + 0.2);
    if (!q) return;
    const pc = pic(q.c), m = media[pc.m], s = q.s + (pc.in - q.c.in);
    if (!m || !m.video || m.image) return;
    try { await lookAt(pc.m, [s]); } catch (e) {}
    const list = m.faces && m.faces.list && m.faces.list.length ? m.faces.list : m.lk && m.lk.f;
    const f = E.faceNear(list, s, s), now = txt.find((x) => x.id === it.id);
    if (!f || !now || now.fy != null) return;
    const { w: W, h: H } = E.canvasSize(fmt);
    const on = (k) => E.faceOn(m, pc, W, H, s, { cx: f.cx, cy: f.cy + (k + 0.08) * f.fh, fh: f.fh });
    const a = on(-0.5), b = on(0.5);
    if (!a || !b) return;
    let top = Infinity, bot = -Infinity;
    tplLayersOf(now, W, H).layers.forEach((l) => {
      if (l.kind === 'poly' || l.under || l.gb) return;
      const hh = (l.kind === 'text' ? l.S : l.h) / 2;
      top = Math.min(top, l.y - hh); bot = Math.max(bot, l.y + hh);
    });
    const dy = E.titleShift({ top: top / H, bot: bot / H }, { top: a.fy, bot: b.fy });
    if (!dy) return;
    const fy = Math.round((E.tplOf(now).fy + dy) * 1000) / 1000;
    txt = txt.map((x) => (x.id === it.id ? Object.assign({}, x, { fy }) : x));
    frame(); drawSoon(); ST.saveSoon();
    if (sel === it.id) renderInspector();
  }
  function addTemplate(spec) {
    const D = E.TEMPLATES[spec.tpl];
    const at = Math.min(time(), Math.max(0, total() - 0.5));
    const id = newId();
    const P = E.tplOf(spec);
    const it = Object.assign({ id, start: Math.round(at * 1000) / 1000, in: 0, out: TPL_LEN[spec.tpl] || 3.5, text: P.text, sub: P.sub }, spec);
    delete it._mine; delete it.name;
    if (it.tpl === 'holiday' && !spec.text) it.text = E.HOLIDAYS[it.theme || 'meskel'].text;
    it.out = Math.min(it.out, Math.max(0.5, total() - it.start));
    change('add template', () => { txt = txt.concat([it]); });
    sel = id; after(); ST.showTab('clip');
    if (spec.fy == null && D.fx === 0.5 && D.fy < 0.75 && D.g !== 'kinetic') offFace(it);
  }
  const TPL_SUB = { studio: tx('ሁለተኛ መስመር (ካስፈለገ)', 'Second line (if you want one)'), subscribe: tx('ከተጫነ በኋላ', 'After the click'), follow: tx('የአዝራሩ ጽሑፍ', 'Button text'), number: tx('ቁጥር', 'Number'),
    price: tx('ከላይ ያለው ጽሑፍ', 'Small text on top'), quote: tx('ማን አለው', 'Who said it'), banner: tx('ሁለተኛ መስመር', 'Second line'),
    hook: tx('ከስር ያለ ትንሽ ጽሑፍ', 'Small line under it'), slam: tx('ከስር ያለ ጽሑፍ', 'Line under it'), cinema: tx('ከላይ ያለ ትንሽ ጽሑፍ', 'Small line above'),
    stack: tx('የላይኛው መስመር', 'Top line'), lower: tx('ማዕረግ', 'Title / role'), minimal: tx('ማዕረግ', 'Title / role'), holiday: tx('ከማን', 'From'),
    g_title: tx('ከስር ያለ ትንሽ ጽሑፍ', 'Small line under it'), g_name: tx('ማዕረግ', 'Title / role'), g_frame: tx('ከስር ያለ ትንሽ ጽሑፍ', 'Small line under it'), g_offer: tx('ከላይ ያለው ጽሑፍ', 'Small text on top') };
  const BRAND = ['#3DDC97', '#FFC857', '#E2B755', '#2ECC71', '#FFD60A', '#FF0033', '#FE2C55', '#1565C0', '#42A5F5', '#AB47BC', '#FF9800', '#E8C77A', '#FFFFFF', '#111111'];
  function renderTemplateInspector(it) {
    const P = E.tplOf(it);
    const D = P.D;
    const setT = (props, undo) => {
      if (undo) pushReviewUndo('template');
      txt = txt.map((x) => (x.id === it.id ? Object.assign({}, x, props) : x));
      Object.assign(it, props);
      frame(); drawSoon();
    };
    const setC = (props) => change('template', () => { txt = txt.map((x) => (x.id === it.id ? Object.assign({}, x, props) : x)); });
    clipPane.appendChild(el('div', 'ed-cname', '✦ ' + tx(D.name[0], D.name[1]) + ' · ' + S.fmtClock(E.ovLen(it), true)));
    const field = (label, key, ph) => {
      clipPane.appendChild(el('div', 'ed-sec', label));
      const inp = el('input', 'ed-in');
      inp.dataset.amhType = '1';
      inp.value = it[key] == null ? '' : it[key];
      inp.placeholder = ph || '';
      let started = false;
      inp.addEventListener('input', () => { setT({ [key]: inp.value }, !started); started = true; });
      inp.addEventListener('change', () => { started = false; ST.saveSoon(); renderInspector(); });
      clipPane.appendChild(inp);
    };
    field(tx('ጽሑፍ', 'Text'), 'text');
    if (D.g === 'kinetic') clipPane.appendChild(el('div', 'st-note', tx('ትልቅ እንዲሆን የሚፈልጉትን ቃል በ * ይጀምሩ (ለምሳሌ «በ *3 ደቂቃ»)፤ ካልጀመሩ ረጅሙ ቃል ትልቅ ይሆናል።', 'Start the word you want big with * (for example «in *3 minutes»); without it, the longest word is big.')));
    if (TPL_SUB[P.id] || P.id === 'subscribe') field(TPL_SUB[P.id] || tx('ሁለተኛ ጽሑፍ', 'Second text'), 'sub');
    if (P.id === 'holiday') {
      clipPane.appendChild(el('div', 'ed-sec', tx('በዓል', 'Holiday')));
      const hs = el('div', 'br-chips');
      Object.keys(E.HOLIDAYS).forEach((th) => hs.appendChild(btn('br-chip' + ((it.theme || 'meskel') === th ? ' on' : ''), tx(E.HOLIDAYS[th].name[0], E.HOLIDAYS[th].name[1]), '', () => {
        const old = E.HOLIDAYS[it.theme || 'meskel'];
        const props = { theme: th, accent: null, color: null };
        if (!it.text || it.text === old.text) props.text = E.HOLIDAYS[th].text;     // a text the editor did not change follows the holiday
        setC(props);
      })));
      clipPane.appendChild(hs);
    }
    const swatches = (label, key, cur, list) => {
      clipPane.appendChild(el('div', 'ed-sec', label));
      const sw = el('div', 'ed-swatches');
      list.forEach((c) => {
        const b = btn('ed-sw' + (cur.toUpperCase() === c ? ' on' : ''), '', c, () => setC({ [key]: c }));
        b.style.background = c;
        sw.appendChild(b);
      });
      const pick = el('input'); pick.type = 'color'; pick.className = 'ed-pick'; pick.value = cur;
      pick.title = tx('ማንኛውም ቀለም', 'Any colour');
      pick.addEventListener('change', () => setC({ [key]: pick.value.toUpperCase() }));
      sw.appendChild(pick);
      clipPane.appendChild(sw);
    };
    const studio = P.id === 'studio';
    const Q = studio ? E.titleOf(it) : null;
    if (studio) {
      clipPane.appendChild(el('div', 'ed-sec', tx('መልክ (በአንድ ንክኪ)', 'Look (one tap)')));
      const lk = el('div', 'br-chips');
      Object.keys(E.TITLE_LOOKS).forEach((k) => lk.appendChild(btn('br-chip', tx(E.TITLE_LOOKS[k].name[0], E.TITLE_LOOKS[k].name[1]), '', () => setC(E.titleLook(k)))));
      clipPane.appendChild(lk);
    }
    if (!studio || Q.bg !== 'none') swatches(studio ? tx('የዳራ ቀለም', 'Background colour') : tx('ዋና ቀለም', 'Accent colour'), 'accent', P.accent, BRAND);
    swatches(tx('የጽሑፍ ቀለም', 'Text colour'), 'color', P.color, ['#FFFFFF', '#111111', '#FFD60A', '#2ECC71', '#E8C77A']);
    clipPane.appendChild(el('div', 'ed-sec', tx('ፊደል', 'Font')));
    const fr = el('div', 'st-seg ed-fonts');
    allFonts().forEach((f) => { const b = btn(P.font === f ? 'on' : '', 'ሰላም', UFONTS[f] ? UFONTS[f].family : f, () => setC({ font: f })); b.style.fontFamily = "'AC " + f + "', serif"; fr.appendChild(b); });
    clipPane.appendChild(fr);
    if (studio) {
      const fa = el('div', 'st-row');
      fa.appendChild(btn('st-btn', '＋ ' + tx('የፊደል ፋይል ያክሉ', 'Add a font file'), tx('ማንኛውም የአማርኛ ፊደል (.ttf / .otf)', 'Any Amharic font (.ttf / .otf)'), () => { const id = addFontFile(); if (id) setC({ font: id }); }));
      clipPane.appendChild(fa);
      // the computer's own Amharic fonts join the list by themselves
      if (!sysScan) scanSystemFonts().then((n) => { if (n && sel === it.id) renderInspector(); });
    }
    const row = el('div', 'ed-row');
    row.appendChild(el('span', 'ed-lab', tx('መጠን', 'Size')));
    const r = el('input'); r.type = 'range'; r.min = 0.5; r.max = 2; r.step = 0.01; r.value = P.size;
    const val = el('span', 'ed-val', Math.round(P.size * 100) + '%');
    let s3 = false;
    r.addEventListener('input', () => { setT({ size: Number(r.value) }, !s3); s3 = true; val.textContent = Math.round(r.value * 100) + '%'; });
    r.addEventListener('change', () => { s3 = false; ST.saveSoon(); });
    row.appendChild(r); row.appendChild(val);
    row.classList.add('simple-ok');
    clipPane.appendChild(row);
    if (studio) titleLookPane(it, Q, setT, setC, swatches);
    clipPane.appendChild(el('div', 'ed-sec', tx('ቦታ', 'Position')));
    const pw = el('div', 'zm-focus-wrap');
    const pg = el('div', 'zm-focus');
    [0.15, 0.5, 0.85].forEach((fy) => [0.1, 0.5, 0.9].forEach((fx) => {
      const near = Math.abs(P.fx - fx) < 0.06 && Math.abs(P.fy - fy) < 0.06;
      pg.appendChild(btn('zm-dot' + (near ? ' on' : ''), '', '', () => setC({ fx: P.D.fx < 0.2 && fx === 0.1 ? P.D.fx : fx, fy })));
    }));
    pw.appendChild(pg);
    pw.appendChild(el('div', 'st-note', tx('ወይም በምስሉ ላይ ይጎትቱት።', 'Or drag it on the picture.')));
    clipPane.appendChild(pw);
    const seg = (label, opts, cur, key) => {
      clipPane.appendChild(el('div', 'ed-sec', label));
      const s2 = el('div', 'st-seg');
      opts.forEach(([v, t]) => s2.appendChild(btn(cur === v ? 'on' : '', t, '', () => setC({ [key]: v }))));
      clipPane.appendChild(s2);
    };
    if (studio) titleAnimPane(it, Q, setC);
    seg(tx('የእንቅስቃሴ ፍጥነት', 'Animation speed'), [['slow', tx('ቀስ', 'Slow')], ['normal', tx('መደበኛ', 'Normal')], ['fast', tx('ፈጣን', 'Fast')]], it.speed || 'normal', 'speed');
    seg(tx('ሲጨርስ', 'At the end'), [['fade', tx('ደብዝዞ ይጠፋል', 'Fades out')], ['none', tx('በቀጥታ ይቆማል', 'Cuts')]], it.end === 'none' ? 'none' : 'fade', 'end');
    sfxRow(it.sfx, (v) => setC({ sfx: v }));
    const acts = el('div', 'st-row br-acts');
    acts.appendChild(btn('st-btn primary', '▶ ' + tx('አሳይ', 'Preview'), '', () => {
      seek(Math.max(0, it.start - 0.3)); play();
      const end = it.start + E.ovLen(it) + 0.4;
      const stop = () => { if (time() >= end) pause(); else if (playing) requestAnimationFrame(stop); };
      requestAnimationFrame(stop);
    }));
    acts.appendChild(btn('st-btn', '★ ' + tx('እንደ የኔ አስቀምጥ', 'Save as mine'), tx('ይህን መልክ በ«የኔ» ውስጥ ያስቀምጡ', 'Keep this look under «Mine»'), () => {
      const name = (it.text || tx(D.name[0], D.name[1])).slice(0, 24);
      const keep = { name, tpl: it.tpl };
      ['text', 'sub', 'accent', 'color', 'font', 'size', 'fx', 'fy', 'speed', 'end', 'theme', 'ow', 'oc', 'sd', 'sb', 'shc', 'sha', 'bg', 'lsp', 'align', 'anim', 'gr'].forEach((k) => { if (it[k] != null) keep[k] = it[k]; });
      const list = myTemplates().filter((x) => x.name !== name).concat([keep]).slice(-24);
      saveSettings({ myTemplates: list });
      log('★ ' + tx('ተቀምጧል፦ ', 'Saved: ') + name);
    }));
    acts.appendChild(btn('st-btn', '⤓ ' + tx('ወደ ማጫወቻው', 'To playhead'), '', () => change('move text', () => { txt = E.ovMove(txt, it.id, time()); })));
    acts.appendChild(btn('st-btn', '🗑 ' + tx('ሰርዝ', 'Delete'), '', deleteSel));
    clipPane.appendChild(acts);
  }

  // ✍ the title's look: outline, shadow, background, spacing, alignment
  function titleLookPane(it, Q, setT, setC, swatches) {
    const slider = (label, key, min, max, step, cur, show) => {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', label));
      const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step; r.value = cur;
      const val = el('span', 'ed-val', show(cur));
      let started = false;
      r.addEventListener('input', () => { setT({ [key]: Number(r.value) }, !started); started = true; val.textContent = show(Number(r.value)); });
      r.addEventListener('change', () => { started = false; ST.saveSoon(); });
      row.appendChild(r); row.appendChild(val);
      clipPane.appendChild(row);
    };
    const px = (v) => String(Math.round(v * 10) / 10);
    clipPane.appendChild(el('div', 'ed-sec', tx('ጠርዝ', 'Outline')));
    slider(tx('ውፍረት', 'Width'), 'ow', 0, 16, 0.5, Q.ow, px);
    if (Q.ow > 0 || Q.sb > 0) swatches(tx('የጠርዝ ቀለም', 'Outline colour'), 'oc', Q.oc, ['#000000', '#FFFFFF', '#FFD60A', '#00E5FF', '#FF2E88', '#2ECC71', '#5C3D00']);
    clipPane.appendChild(el('div', 'ed-sec', tx('ጥላ', 'Shadow')));
    slider(tx('ርቀት', 'Distance'), 'sd', 0, 24, 0.5, Q.sd, px);
    slider(tx('ልስላሴ / ብርሃን', 'Softness / glow'), 'sb', 0, 24, 0.5, Q.sb, px);
    if (Q.sd > 0) {
      swatches(tx('የጥላ ቀለም', 'Shadow colour'), 'shc', Q.shc, ['#000000', '#FFFFFF', '#FF0033', '#1565C0', '#FFD60A']);
      slider(tx('ጥንካሬ', 'Strength'), 'sha', 0.1, 1, 0.05, Q.sha, (v) => Math.round(v * 100) + '%');
    }
    const seg2 = (label, opts, cur, key) => {
      clipPane.appendChild(el('div', 'ed-sec', label));
      const s2 = el('div', 'st-seg');
      opts.forEach(([v, t]) => s2.appendChild(btn(cur === v ? 'on' : '', t, '', () => setC({ [key]: v }))));
      clipPane.appendChild(s2);
    };
    seg2(tx('ዳራ', 'Background'), [['none', tx('የለም', 'None')], ['box', tx('ሳጥን', 'Box')], ['pill', tx('ካፕሱል', 'Pill')], ['mark', tx('ማርከር', 'Marker')], ['line', tx('ከስር መስመር', 'Underline')]], Q.bg, 'bg');
    slider(tx('የፊደል ክፍተት', 'Letter spacing'), 'lsp', -6, 40, 0.5, Q.lsp, px);
    seg2(tx('አሰላለፍ', 'Align'), [['l', '⇤ ' + tx('ግራ', 'Left')], ['c', '↔ ' + tx('መሃል', 'Centre')], ['r', tx('ቀኝ', 'Right') + ' ⇥']], Q.align, 'align');
  }
  // ✍ the 30 animations: the whole line, word by word, letter by letter (a tap plays it)
  function titleAnimPane(it, Q, setC) {
    clipPane.appendChild(el('div', 'ed-sec', '🎬 ' + tx('እንቅስቃሴ', 'Animation') + ' · ' + Object.keys(E.TITLE_ANIMS).length));
    const groups = [['all', tx('ሙሉው መስመር', 'The whole line')], ['word', tx('ቃል በቃል', 'Word by word')], ['letter', tx('ፊደል በፊደል', 'Letter by letter')]];
    const playIt = () => {
      seek(Math.max(0, it.start)); play();
      const end = Math.min(it.start + E.ovLen(it), it.start + 2.5);
      const stop = () => { if (time() >= end) pause(); else if (playing) requestAnimationFrame(stop); };
      requestAnimationFrame(stop);
    };
    groups.forEach(([g, gname]) => {
      clipPane.appendChild(el('div', 'ed-hint2', gname));
      const ch = el('div', 'br-chips');
      if (g === 'all') ch.appendChild(btn('br-chip' + (Q.anim === 'none' ? ' on' : ''), tx('የለም', 'None'), '', () => setC({ anim: 'none' })));
      Object.keys(E.TITLE_ANIMS).filter((k) => E.TITLE_ANIMS[k].unit === g).forEach((k) => {
        const A = E.TITLE_ANIMS[k];
        ch.appendChild(btn('br-chip' + (Q.anim === k ? ' on' : ''), tx(A.name[0], A.name[1]), '', () => { setC({ anim: k }); playIt(); }));
      });
      clipPane.appendChild(ch);
    });
  }

  function renderTextInspector(it) {
    const setT = (props, undo) => {
      if (undo) pushReviewUndo('text');
      txt = txt.map((x) => (x.id === it.id ? Object.assign({}, x, props) : x));
      Object.assign(it, props);
      frame(); drawSoon();
    };
    clipPane.appendChild(el('div', 'ed-sec', tx('ጽሑፍ', 'Text')));
    const ta = el('textarea', 'ed-ta');
    ta.dataset.amhType = '1';
    ta.value = it.text || '';
    ta.rows = 2;
    let started = false;
    ta.addEventListener('focus', () => { started = false; });
    ta.addEventListener('input', () => { setT({ text: ta.value }, !started); started = true; });
    ta.addEventListener('change', () => ST.saveSoon());
    clipPane.appendChild(ta);
    if (it.preset === 'lower') {
      const sb = el('input', 'ed-in');
      sb.dataset.amhType = '1';
      sb.value = it.sub || '';
      sb.placeholder = tx('ሁለተኛ መስመር (ማዕረግ)', 'Second line (title)');
      let s2 = false;
      sb.addEventListener('input', () => { setT({ sub: sb.value }, !s2); s2 = true; });
      sb.addEventListener('change', () => { s2 = false; ST.saveSoon(); });
      clipPane.appendChild(sb);
    }
    const seg = (label, opts, cur2, key) => {
      clipPane.appendChild(el('div', 'ed-sec', label));
      const row = el('div', 'st-seg');
      opts.forEach(([v, t]) => row.appendChild(btn(v === cur2 ? 'on' : '', t, '', () => { change('text', () => { txt = txt.map((x) => (x.id === it.id ? Object.assign({}, x, { [key]: v }) : x)); }); })));
      clipPane.appendChild(row);
    };
    seg(tx('አይነት', 'Kind'), [['title', tx('ርዕስ', 'Title')], ['lower', tx('ስም', 'Name')], ['box', tx('ሳጥን', 'Box')], ['plain', tx('ቀላል', 'Plain')]], it.preset || 'plain', 'preset');
    // 1.95.5: the same names as the caption styles' fonts (Modern, Rounded…)
    // and each a tile of «ሰላም» in its own letters - an English name drawn
    // in an Amharic font did not show how its Amharic looks
    clipPane.appendChild(el('div', 'ed-sec', tx('ፊደል', 'Font')));
    const fontRow = el('div', 'ed-fonts');
    const FONTN = (typeof fontChoices === 'function' ? fontChoices() : Object.keys(FONTFILES).map((k) => [k, k])).filter(([k]) => FONTFILES[k]);   // (the panel's list, in the editor's language)
    const curF = it.font || 'sans';
    FONTN.forEach(([v, name]) => {
      const b = btn('ed-ftile' + (v === curF ? ' on' : ''), '', name, () => { change('text', () => { txt = txt.map((x) => (x.id === it.id ? Object.assign({}, x, { font: v }) : x)); }); });
      const smp = el('span', 'ed-fsample', 'ሰላም');
      smp.style.fontFamily = "'AC " + v + "', 'AMH Ethiopic', sans-serif";
      b.appendChild(smp);
      b.appendChild(el('span', 'ed-fname', name));
      fontRow.appendChild(b);
    });
    clipPane.appendChild(fontRow);
    const row = el('div', 'ed-row');
    row.appendChild(el('span', 'ed-lab', tx('መጠን', 'Size')));
    const r = el('input'); r.type = 'range'; r.min = 0.02; r.max = 0.16; r.step = 0.002;
    r.value = Number(it.size) || E.TPRESETS[E.TPRESETS[it.preset] ? it.preset : 'plain'].size;
    const val = el('span', 'ed-val', Math.round(r.value * 1000) / 10 + '%');
    let s3 = false;
    r.addEventListener('input', () => { setT({ size: Number(r.value) }, !s3); s3 = true; val.textContent = Math.round(r.value * 1000) / 10 + '%'; });
    r.addEventListener('change', () => { s3 = false; ST.saveSoon(); });
    row.appendChild(r); row.appendChild(val);
    row.classList.add('simple-ok');
    clipPane.appendChild(row);
    clipPane.appendChild(el('div', 'ed-sec', tx('ቀለም', 'Colour')));
    const sw2 = el('div', 'ed-swatches');
    ['#FFFFFF', '#FFD60A', '#2ECC71', '#FF6B6B', '#7FD1FF', '#111111'].forEach((c) => {
      const b = btn('ed-sw' + ((it.color || '#FFFFFF').toUpperCase() === c ? ' on' : ''), '', c, () => change('text', () => { txt = txt.map((x) => (x.id === it.id ? Object.assign({}, x, { color: c }) : x)); }));
      b.style.background = c;
      sw2.appendChild(b);
    });
    clipPane.appendChild(sw2);
    seg(tx('እንቅስቃሴ', 'Animation'), [['auto', tx('ራስ-ሰር', 'Auto')], ['none', tx('የለም', 'None')], ['fade', 'Fade'], ['slide', 'Slide'], ['pop', 'Pop']], it.anim || 'auto', 'anim');
    const br = el('div', 'st-row');
    br.appendChild(btn('st-btn', '⤓ ' + tx('ወደ ማጫወቻው', 'To playhead'), '', () => change('move text', () => { txt = E.ovMove(txt, it.id, time()); })));
    br.appendChild(btn('st-btn', '🗑 ' + tx('ሰርዝ', 'Delete'), '', deleteSel));
    clipPane.appendChild(br);
    clipPane.appendChild(el('div', 'st-note', tx('በምስሉ ላይ ጎትተው ቦታውን ይቀይሩ።', 'Drag it on the picture to place it.')));
  }

  // ── 🎨 Pro colour (1.86): the panel ──────────────────────────────────
  const CFOLD = { looks: true };
  let HSLB = 'red', CURVE_CH = 'm', SCOPES = false;
  function proColourPane(c, set) {
    const proOf = () => { const z = clips.find((x) => x.id === c.id) || c; return JSON.parse(JSON.stringify((z.col && z.col.pro) || {})); };
    // a change by hand: no longer exactly the ready look
    const putPro = (pro) => { const z = clips.find((x) => x.id === c.id) || c; const col = Object.assign({}, z.col || {}, { pro }); delete col.plook; set({ col }); };
    // a live change (sliders, wheels, curves): one undo step per drag
    let live = false;
    const liveSet = (fn) => { if (!live) { pushReviewUndo('colour'); live = true; } const pro = proOf(); fn(pro); putPro(pro); frame(); };
    const liveEnd = () => { live = false; ST.saveSoon(); drawSoon(); };
    const fold = (id, title, cls) => {
      const d = el('details', 'ed-cfold' + (cls ? ' ' + cls : ''));
      d.open = !!CFOLD[id];
      d.addEventListener('toggle', () => { CFOLD[id] = d.open; });
      d.appendChild(el('summary', '', title));
      clipPane.appendChild(d);
      return d;
    };
    const slider = (box, label, get, put, min, max, step, show) => {
      const row = el('div', 'ed-row');
      row.appendChild(el('span', 'ed-lab', label));
      const r = el('input'); r.type = 'range'; r.min = min; r.max = max; r.step = step; r.value = get(proOf());
      const val = el('span', 'ed-val', show(Number(r.value)));
      r.addEventListener('input', () => { liveSet((p) => put(p, Number(r.value))); val.textContent = show(Number(r.value)); });
      r.addEventListener('change', liveEnd);
      r.addEventListener('dblclick', () => { r.value = 0; liveSet((p) => put(p, 0)); liveEnd(); val.textContent = show(0); });
      row.appendChild(r); row.appendChild(val);
      box.appendChild(row);
      return r;
    };
    const pct = (v) => (v > 0 ? '+' : '') + Math.round(v * 100);
    const P0 = proOf();
    // (1.95.0: the pro looks are in the one 🎨 Look list above)
    // ☀ light and colour
    const lt = fold('light', '☀ ' + tx('ብርሃንና ቀለም', 'Light & colour'), 'pro-only');
    slider(lt, tx('ኤክስፖዠር', 'Exposure'), (p) => p.exp || 0, (p, v) => { p.exp = v; }, -2, 2, 0.05, (v) => (v > 0 ? '+' : '') + v.toFixed(2));
    slider(lt, tx('ብሩህ ቦታዎች', 'Highlights'), (p) => p.hi || 0, (p, v) => { p.hi = v; }, -1, 1, 0.01, pct);
    slider(lt, tx('ጥላዎች', 'Shadows'), (p) => p.sh || 0, (p, v) => { p.sh = v; }, -1, 1, 0.01, pct);
    slider(lt, tx('ነጮች', 'Whites'), (p) => p.wh || 0, (p, v) => { p.wh = v; }, -1, 1, 0.01, pct);
    slider(lt, tx('ጥቁሮች', 'Blacks'), (p) => p.bk || 0, (p, v) => { p.bk = v; }, -1, 1, 0.01, pct);
    slider(lt, tx('ቅልም (አረንጓዴ ↔ ሐምራዊ)', 'Tint (green ↔ magenta)'), (p) => p.tint || 0, (p, v) => { p.tint = v; }, -1, 1, 0.01, pct);
    slider(lt, tx('ሕያውነት', 'Vibrance'), (p) => p.vib || 0, (p, v) => { p.vib = v; }, -1, 1, 0.01, pct);
    // 🎞 LUT
    const lu = fold('lut', '🎞 LUT (.cube)', 'pro-only');
    const curLut = P0.lut && P0.lut.id;
    const lc = el('div', 'br-chips');
    lc.appendChild(btn('br-chip' + (!curLut ? ' on' : ''), tx('የለም', 'None'), '', () => change('colour', () => { const p = proOf(); delete p.lut; putPro(p); })));
    LUTLIST.forEach((id) => lc.appendChild(btn('br-chip' + (curLut === id ? ' on' : ''), id.replace(/\.cube$/i, ''), id, () => change('colour', () => { const p = proOf(); p.lut = { id, mix: p.lut && p.lut.mix != null ? p.lut.mix : 1 }; putPro(p); }))));
    lc.appendChild(btn('br-chip', '＋ ' + tx('LUT ያስገቡ', 'Import a LUT'), tx('ማንኛውም 3D .cube LUT', 'Any 3D .cube LUT'), () => { const id = importLut(); if (id) change('colour', () => { const p = proOf(); p.lut = { id, mix: 1 }; putPro(p); }); }));
    lu.appendChild(lc);
    if (curLut) {
      if (LUTLIST.indexOf(curLut) < 0) lu.appendChild(el('div', 'st-note', '⚠ ' + tx('ይህ LUT በዚህ ኮምፒውተር ላይ የለም — እንደገና ያስገቡት።', 'This LUT is not on this computer — import it again.')));
      slider(lu, tx('ጥንካሬ', 'Strength'), (p) => (p.lut && p.lut.mix != null ? p.lut.mix : 1), (p, v) => { if (p.lut) p.lut.mix = v; }, 0, 1, 0.01, (v) => Math.round(v * 100) + '%');
    }
    // 🎡 colour wheels
    const wh = fold('wheels', '🎡 ' + tx('የቀለም ጎማዎች', 'Colour wheels'), 'pro-only');
    const wrow = el('div', 'ed-wheels');
    [['lift', tx('ጥላዎች', 'Shadows')], ['gamma', tx('መሃል', 'Midtones')], ['gain', tx('ብሩህ', 'Highlights')]].forEach(([k, name]) => {
      const col = el('div', 'ed-wheel');
      col.appendChild(el('div', 'ed-wl', name));
      col.appendChild(wheelCanvas(() => (proOf()[k] || { x: 0, y: 0, l: 0 }), (xy) => liveSet((p) => { p[k] = Object.assign({ x: 0, y: 0, l: 0 }, p[k] || {}, xy); }), liveEnd));
      const r = el('input'); r.type = 'range'; r.min = -1; r.max = 1; r.step = 0.01; r.value = (P0[k] && P0[k].l) || 0; r.className = 'ed-wlum';
      r.title = tx('ብርሃን', 'Brightness');
      r.addEventListener('input', () => liveSet((p) => { p[k] = Object.assign({ x: 0, y: 0, l: 0 }, p[k] || {}, { l: Number(r.value) }); }));
      r.addEventListener('change', liveEnd);
      r.addEventListener('dblclick', () => { r.value = 0; liveSet((p) => { if (p[k]) p[k].l = 0; }); liveEnd(); });
      col.appendChild(r);
      wrow.appendChild(col);
    });
    wh.appendChild(wrow);
    wh.appendChild(el('div', 'st-note', tx('ነጥቡን ይጎትቱ · ሁለቴ ጠቅ = መልስ', 'Drag the dot · double-click = reset')));
    // 〰 curves
    const cu = fold('curves', '〰 ' + tx('ከርቮች', 'Curves'), 'pro-only');
    const ctabs = el('div', 'st-seg');
    [['m', tx('ሁሉም', 'All')], ['r', 'R'], ['g', 'G'], ['b', 'B']].forEach(([k, n2]) => ctabs.appendChild(btn(CURVE_CH === k ? 'on' : '', n2, '', () => { CURVE_CH = k; renderInspector(); })));
    cu.appendChild(ctabs);
    cu.appendChild(curveCanvas(CURVE_CH, () => { const p = proOf(); return (p.curves && p.curves[CURVE_CH]) || [[0, 0], [1, 1]]; },
      (pts) => liveSet((p) => { p.curves = p.curves || {}; p.curves[CURVE_CH] = pts; }), liveEnd));
    cu.appendChild(el('div', 'st-note', tx('ጠቅ = ነጥብ ይጨምሩ · ይጎትቱ · ሁለቴ ጠቅ = ነጥቡን ያጥፉ', 'Click = add a point · drag · double-click = remove the point')));
    // 🌈 HSL per colour (1.95.1: the colour names in the editor's language)
    const HSL_NAME = () => ({ red: tx('ቀይ', 'Red'), orange: tx('ብርቱካናማ', 'Orange'), yellow: tx('ቢጫ', 'Yellow'), green: tx('አረንጓዴ', 'Green'),
      aqua: tx('ውሃ ሰማያዊ', 'Aqua'), blue: tx('ሰማያዊ', 'Blue'), purple: tx('ሐምራዊ', 'Purple'), magenta: tx('ደማቅ ሮዝ', 'Magenta') });
    const hs = fold('hsl', '🌈 ' + tx('ቀለም በቀለም (HSL)', 'Colour by colour (HSL)'), 'pro-only');
    const dots = el('div', 'ed-hsl-dots');
    E.HSL_BANDS.forEach(([b, h]) => {
      const d = btn('ed-hsl-dot' + (HSLB === b ? ' on' : ''), '', HSL_NAME()[b] || b, () => { HSLB = b; renderInspector(); });
      d.style.background = 'hsl(' + h + ',85%,55%)';
      if (P0.hsl && P0.hsl[b] && (P0.hsl[b].h || P0.hsl[b].s || P0.hsl[b].l)) d.classList.add('set');
      dots.appendChild(d);
    });
    hs.appendChild(dots);
    const band = (p) => { p.hsl = p.hsl || {}; p.hsl[HSLB] = p.hsl[HSLB] || {}; return p.hsl[HSLB]; };
    const bget = (k) => (p) => (p.hsl && p.hsl[HSLB] && p.hsl[HSLB][k]) || 0;
    slider(hs, tx('ቀለሙ', 'Hue'), bget('h'), (p, v) => { band(p).h = v; }, -1, 1, 0.01, (v) => (v > 0 ? '+' : '') + Math.round(v * 30) + '°');
    slider(hs, tx('ሙሌት', 'Saturation'), bget('s'), (p, v) => { band(p).s = v; }, -1, 1, 0.01, pct);
    slider(hs, tx('ብርሃን', 'Lightness'), bget('l'), (p, v) => { band(p).l = v; }, -1, 1, 0.01, pct);
    // 📈 scopes · ◐ before / after · reset
    const act = el('div', 'st-row');
    act.appendChild(btn('st-btn' + (SCOPES ? ' on' : ''), '📈 ' + tx('ስኮፖች', 'Scopes'), tx('ዌቭፎርምና ቬክተርስኮፕ', 'Waveform and vectorscope'), () => { SCOPES = !SCOPES; renderInspector(); }));
    act.appendChild(btn('st-btn' + (BEFORE ? ' on' : ''), '◐ ' + tx('በፊት / በኋላ', 'Before / after'), tx('ያለ ቀለም ማስተካከያ ያሳያል', 'Shows it without the colour work'), () => { BEFORE = !BEFORE; frame(); renderInspector(); }));
    if (E.proOn(c.col)) act.appendChild(btn('st-btn', '↺ ' + tx('ፕሮ ቀለሙን አጥፋ', 'Reset pro colour'), '', () => change('colour', () => { const z = clips.find((x) => x.id === c.id) || c; const col = Object.assign({}, z.col || {}); delete col.pro; delete col.plook; set({ col: Object.keys(col).length ? col : null }); })));
    act.classList.add('pro-only');
    clipPane.appendChild(act);
    if (SCOPES) clipPane.appendChild(scopesEl());
  }
  // a colour wheel: drag its dot (direction = the colour, distance = how much)
  function wheelCanvas(get, put, end) {
    const S2 = 84, dpr = window.devicePixelRatio || 1;
    const cv = el('canvas', 'ed-wcv');
    cv.width = S2 * dpr; cv.height = S2 * dpr; cv.style.width = S2 + 'px'; cv.style.height = S2 + 'px';
    const g = cv.getContext('2d');
    const R2 = (S2 / 2 - 4) * dpr, cx = S2 / 2 * dpr;
    const disc = g.createImageData(cv.width, cv.height);
    for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) {
      const dx = (x - cx) / R2, dy = (cy0(y) - 0), d = Math.hypot(dx, dy);
      if (d > 1) continue;
      const rgb = E.wheelRgb({ x: dx, y: dy });
      const i = (y * cv.width + x) * 4;
      for (let k = 0; k < 3; k++) disc.data[i + k] = Math.round(255 * Math.max(0, Math.min(1, 0.32 + 0.3 * rgb[k])));
      disc.data[i + 3] = 255;
    }
    function cy0(y) { return -(y - cx) / R2; }
    const paint = () => {
      g.putImageData(disc, 0, 0);
      const w = get();
      g.strokeStyle = 'rgba(255,255,255,.25)'; g.lineWidth = dpr;
      g.beginPath(); g.moveTo(cx - R2, cx); g.lineTo(cx + R2, cx); g.moveTo(cx, cx - R2); g.lineTo(cx, cx + R2); g.stroke();
      const px = cx + (w.x || 0) * R2, py = cx - (w.y || 0) * R2;
      g.fillStyle = '#fff'; g.strokeStyle = '#000'; g.lineWidth = 1.5 * dpr;
      g.beginPath(); g.arc(px, py, 5 * dpr, 0, Math.PI * 2); g.fill(); g.stroke();
    };
    paint();
    const at = (ev) => {
      const r = cv.getBoundingClientRect();
      let x = ((ev.clientX - r.left) - S2 / 2) / (S2 / 2 - 4), y = -((ev.clientY - r.top) - S2 / 2) / (S2 / 2 - 4);
      const d = Math.hypot(x, y);
      if (d > 1) { x /= d; y /= d; }
      // fine control near the middle
      const k = ev.shiftKey ? 0.25 : 1;
      return { x: Math.round(x * k * 1000) / 1000, y: Math.round(y * k * 1000) / 1000 };
    };
    cv.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      put(at(ev)); paint();
      const mm = (e2) => { put(at(e2)); paint(); };
      const mu = () => { document.removeEventListener('mousemove', mm); document.removeEventListener('mouseup', mu); end(); };
      document.addEventListener('mousemove', mm); document.addEventListener('mouseup', mu);
    });
    cv.addEventListener('dblclick', () => { put({ x: 0, y: 0 }); end(); paint(); });
    return cv;
  }
  // a curve: points on a square (0-1), the same smooth curve as the export
  function curveCanvas(ch, get, put, end) {
    const S2 = 220, dpr = window.devicePixelRatio || 1;
    const cv = el('canvas', 'ed-ccv');
    cv.width = S2 * dpr; cv.height = S2 * dpr; cv.style.width = S2 + 'px'; cv.style.height = S2 + 'px';
    const g = cv.getContext('2d');
    const colr = { m: '#e8ecea', r: '#ff5c5c', g: '#4cd964', b: '#4d9dff' }[ch];
    const X = (v) => v * (S2 - 1) * dpr, Y = (v) => (1 - v) * (S2 - 1) * dpr;
    let pts = get().map((q) => q.slice());
    const paint = () => {
      g.fillStyle = '#101614'; g.fillRect(0, 0, cv.width, cv.height);
      g.strokeStyle = 'rgba(255,255,255,.08)'; g.lineWidth = dpr;
      for (let i = 1; i < 4; i++) { g.beginPath(); g.moveTo(X(i / 4), 0); g.lineTo(X(i / 4), cv.height); g.moveTo(0, Y(i / 4)); g.lineTo(cv.width, Y(i / 4)); g.stroke(); }
      g.strokeStyle = 'rgba(255,255,255,.18)'; g.beginPath(); g.moveTo(X(0), Y(0)); g.lineTo(X(1), Y(1)); g.stroke();
      const f = E.curveFn(pts);
      g.strokeStyle = colr; g.lineWidth = 2 * dpr; g.beginPath();
      for (let i = 0; i <= 100; i++) { const x = i / 100, y = Math.max(0, Math.min(1, f(x))); if (i) g.lineTo(X(x), Y(y)); else g.moveTo(X(x), Y(y)); }
      g.stroke();
      pts.forEach((q) => { g.fillStyle = '#101614'; g.strokeStyle = colr; g.lineWidth = 1.5 * dpr; g.beginPath(); g.arc(X(q[0]), Y(q[1]), 4.5 * dpr, 0, Math.PI * 2); g.fill(); g.stroke(); });
    };
    paint();
    const at = (ev) => { const r = cv.getBoundingClientRect(); return [Math.max(0, Math.min(1, (ev.clientX - r.left) / S2)), Math.max(0, Math.min(1, 1 - (ev.clientY - r.top) / S2))]; };
    const near = (q) => pts.findIndex((p) => Math.hypot((p[0] - q[0]) * S2, (p[1] - q[1]) * S2) < 9);
    cv.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      const q = at(ev);
      let i = near(q);
      if (i < 0) { pts.push([q[0], E.curveFn(pts)(q[0])]); pts.sort((a, b) => a[0] - b[0]); i = near([q[0], E.curveFn(pts)(q[0])]); }
      const mm = (e2) => {
        const p = at(e2);
        const lo = i > 0 ? pts[i - 1][0] + 0.01 : 0, hi = i < pts.length - 1 ? pts[i + 1][0] - 0.01 : 1;
        pts[i] = [i === 0 ? Math.min(p[0], hi) : i === pts.length - 1 ? Math.max(p[0], lo) : Math.max(lo, Math.min(hi, p[0])), p[1]];
        put(pts.map((x) => x.slice())); paint();
      };
      const mu = () => { document.removeEventListener('mousemove', mm); document.removeEventListener('mouseup', mu); put(pts.map((x) => x.slice())); end(); };
      document.addEventListener('mousemove', mm); document.addEventListener('mouseup', mu);
      paint();
    });
    cv.addEventListener('dblclick', (ev) => {
      const i = near(at(ev));
      if (i > 0 && i < pts.length - 1) { pts.splice(i, 1); put(pts.map((x) => x.slice())); end(); paint(); }
    });
    return cv;
  }
  // 📈 the scopes: the picture as it looks (with the grade), a few times a second
  function scopesEl() {
    const box = el('div', 'ed-scopes');
    const W2 = 150, H2 = 110, dpr = window.devicePixelRatio || 1;
    const mk = (cls) => { const cv = el('canvas', cls); cv.width = W2 * dpr; cv.height = H2 * dpr; cv.style.width = W2 + 'px'; cv.style.height = H2 + 'px'; box.appendChild(cv); return cv; };
    const wf = mk('ed-scope'), vs = mk('ed-scope');
    const sm = document.createElement('canvas'); sm.width = 160; sm.height = 90;
    const sc = sm.getContext('2d', { willReadFrequently: true });
    const skin = (() => { const r = 0.87, g = 0.6, b = 0.47; return [-0.1146 * r - 0.3854 * g + 0.5 * b, 0.5 * r - 0.4542 * g - 0.0458 * b]; })();
    let last = 0;
    const draw = (now) => {
      if (!box.isConnected) return;
      requestAnimationFrame(draw);
      if (now - last < 160) return;
      last = now;
      const v = mainEl();
      if (!v) return;
      const T = TWINS.get(v);
      try {
        sc.filter = T ? 'none' : (v.style.filter || 'none');
        sc.drawImage(T ? T.cv : v, 0, 0, sm.width, sm.height);
      } catch (e) { return; }
      let d;
      try { d = sc.getImageData(0, 0, sm.width, sm.height).data; } catch (e) { return; }
      const gw = wf.getContext('2d'), gv = vs.getContext('2d');
      const iw = gw.createImageData(wf.width, wf.height), iv = gv.createImageData(vs.width, vs.height);
      const plot = (img, x, y, r, g2, b) => {
        if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
        const i = (y * img.width + x) * 4;
        img.data[i] = Math.min(255, img.data[i] + r); img.data[i + 1] = Math.min(255, img.data[i + 1] + g2); img.data[i + 2] = Math.min(255, img.data[i + 2] + b); img.data[i + 3] = 255;
      };
      const cx = vs.width / 2, cy = vs.height / 2, rad = Math.min(cx, cy) - 4 * dpr;
      for (let y = 0; y < sm.height; y++) for (let x = 0; x < sm.width; x++) {
        const i = (y * sm.width + x) * 4, r = d[i] / 255, g2 = d[i + 1] / 255, b = d[i + 2] / 255;
        const Y = 0.2126 * r + 0.7152 * g2 + 0.0722 * b;
        plot(iw, Math.floor(x / sm.width * wf.width), Math.round((1 - Y) * (wf.height - 1)), 70, 120, 80);
        const cb = -0.1146 * r - 0.3854 * g2 + 0.5 * b, cr = 0.5 * r - 0.4542 * g2 - 0.0458 * b;
        plot(iv, Math.round(cx + cb * 2 * rad), Math.round(cy - cr * 2 * rad), 110, 120, 110);
      }
      gw.fillStyle = '#0b100e'; gw.fillRect(0, 0, wf.width, wf.height);
      gv.fillStyle = '#0b100e'; gv.fillRect(0, 0, vs.width, vs.height);
      const put2 = (g3, img) => { const t = document.createElement('canvas'); t.width = img.width; t.height = img.height; t.getContext('2d').putImageData(img, 0, 0); g3.globalCompositeOperation = 'lighter'; g3.drawImage(t, 0, 0); g3.globalCompositeOperation = 'source-over'; };
      put2(gw, iw); put2(gv, iv);
      gw.strokeStyle = 'rgba(255,255,255,.15)'; gw.lineWidth = dpr;
      [0, 0.5, 1].forEach((q) => { const y = Math.round(q * (wf.height - 1)) + 0.5; gw.beginPath(); gw.moveTo(0, y); gw.lineTo(wf.width, y); gw.stroke(); });
      gv.strokeStyle = 'rgba(255,255,255,.15)'; gv.lineWidth = dpr;
      gv.beginPath(); gv.arc(cx, cy, rad, 0, Math.PI * 2); gv.stroke();
      // the skin-tone line
      const sl = Math.hypot(skin[0], skin[1]);
      gv.strokeStyle = 'rgba(255,190,140,.45)'; gv.beginPath(); gv.moveTo(cx, cy); gv.lineTo(cx + skin[0] / sl * rad, cy - skin[1] / sl * rad); gv.stroke();
    };
    requestAnimationFrame(draw);
    box.appendChild(el('div', 'st-note', tx('ግራ፦ ብርሃን (ዌቭፎርም) · ቀኝ፦ ቀለም (ቬክተርስኮፕ፣ ብርቱካናማው መስመር = የቆዳ ቀለም)', 'Left: light (waveform) · right: colour (vectorscope; the orange line = skin tones)')));
    return box;
  }

  // ── export (1.25.0): jobs, the graphics card, the queue ────────────────
  // A job is a snapshot of the edit + where it goes; the captions (when a
  // style is chosen) are drawn in the SAME render as the edit (one encode).
  const snapshot = () => JSON.parse(JSON.stringify({ clips, ovl, txt, mus, snd, zm, trk, media, fmt }));
  let GPU = null;                                  // promise -> encoder name or null
  function detectGpu() {
    if (GPU) return GPU;
    const list = E.GPU_ENCODERS[process.platform] || [];
    GPU = list.reduce((pr, enc) => pr.then((found) => found || new Promise((res) => {
      execFile(FFMPEG, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30:d=0.3', '-c:v', enc, '-f', 'null', '-'],
        { timeout: 20000 }, (err) => res(err ? null : enc));
    })), Promise.resolve(null));
    return GPU;
  }
  // 1.83: which kinds of file this computer's ffmpeg can make (asked once)
  let KINDS = null;
  function kinds() {
    if (KINDS) return KINDS;
    KINDS = new Promise((resolve) => {
      let out = '';
      let p;
      try { p = spawn(FFMPEG, ['-hide_banner', '-encoders']); } catch (e) { resolve(null); return; }
      p.stdout.on('data', (d) => { out += d; });
      p.on('error', () => resolve(null));
      p.on('close', () => {
        if (!out) { resolve(null); return; }
        const has = (n) => new RegExp('\\s' + n + '\\s').test(out);
        const r = {};
        Object.keys(E.KIND_NEEDS).forEach((k) => { r[k] = E.KIND_NEEDS[k].every(has); });
        // H.265 also on a graphics card's own encoder
        if (!r.hevc) r.hevc = Object.keys(E.HEVC_GPU).some((g) => has(E.HEVC_GPU[g]) && has(g));
        resolve(r);
      });
    });
    return KINDS;
  }
  // file names stay short and in Latin letters (they travel to phones, Telegram, YouTube)
  const FILE_TAGS = { youtube: 'YouTube', shorts: 'TikTok Reels Shorts', insta: 'Instagram 4x5', square: 'Square', telegram: 'Telegram 720p', master: 'Master' };
  const GPU_NAMES = { h264_nvenc: 'NVIDIA', h264_qsv: 'Intel', h264_amf: 'AMD', h264_videotoolbox: 'Apple' };
  function runFfmpeg(args, cwd, dur, onProgress, ctl) {
    return new Promise((resolve, reject) => {
      const p = spawn(FFMPEG, args, cwd ? { cwd } : undefined);
      ctl.kill = () => { ctl.stopped = true; try { p.kill(); } catch (e) {} };
      let err = '';
      p.stdout.on('data', (d) => {
        const m = String(d).match(/out_time_(?:us|ms)=(\d+)/g);
        if (m && onProgress) onProgress(Math.min(0.999, Number(m[m.length - 1].split('=')[1]) / 1e6 / Math.max(0.1, dur)));
      });
      p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
      p.on('close', (code) => {
        ctl.kill = null;
        if (ctl.stopped) reject(new Error('stopped'));
        else if (code === 0) resolve();
        else reject(new Error(err.trim().split('\n').pop() || ('ffmpeg ' + code)));
      });
    });
  }
  // job: { state, fmt, res, q, enc, caps: styled-caption args or null }
  async function renderJob(job, out, onProgress, ctl) {
    ctl = ctl || {};
    // only the marked part: the edit cut to it, its captions moved with it
    if (job.part) {
      const { a, b } = job.part;
      job = Object.assign({}, job, { state: Object.assign({}, job.state, E.rangeState(job.state, a, b)), part: null });
      if (job.caps) job.caps = Object.assign({}, job.caps, { cues: job.caps.cues.filter((q) => q[2] > a && q[1] < b).map((q) => {
        const r = [q[0], Math.max(0, q[1] - a), Math.min(b, q[2]) - a];
        if (Array.isArray(q[3])) r.push(q[3].map((w) => [w[0] - a, w[1] - a]));     // 1.94.62: the word times move too
        return r;
      }) });
    }
    const FPS = [24, 25, 30, 50, 60].indexOf(Number(job.fps)) >= 0 ? Number(job.fps) : 30;
    const lost = missingFiles(job.state);
    if (lost.length) {
      checkFiles(); renderMedia(); drawSoon();
      throw new Error(tx('እነዚህ ፋይሎች አልተገኙም፦ ', 'These files are missing: ') + lost.map((m) => m.name).join(', ') +
        tx(' — በ📁 ሚዲያ ውስጥ «📂 ፋይሉን ፈልግ» ይጫኑ።', ' — press "📂 Find the file" in 📁 Media.'));
    }
    const st = E.trackedState(job.state);
    const f = job.fmt || st.fmt;
    const tot = E.total(st.clips);
    const used = [];
    st.clips.concat(st.ovl || [], st.mus || [], st.clips.filter((c) => c.cam).map((c) => ({ m: c.cam.m }))).forEach((c) => { if (st.media[c.m] && used.indexOf(c.m) < 0) used.push(c.m); });
    const info = {};
    used.forEach((id, i) => { info[id] = Object.assign({ idx: i }, st.media[id]); });
    const { w: W, h: H } = E.canvasSize(f, job.res);
    const shown = (st.txt || []).filter((t) => t.start < tot && String(t.text || '').trim());
    let cwd = null;
    const made = [];
    const ass = [];
    const folder = () => {
      if (cwd) return;
      cwd = path.join(os.tmpdir(), 'amh_exp_' + Date.now() + '_' + (++nid));
      fs.mkdirSync(path.join(cwd, 'fonts'), { recursive: true });
      // 1.94.57: a font that does not reach the export draws the captions in
      // another font - say so instead of exporting the wrong look silently
      try { fs.readdirSync(fontsDir()).filter((x) => /\.(ttf|otf)$/i.test(x)).forEach((x) => { fs.copyFileSync(path.join(fontsDir(), x), path.join(cwd, 'fonts', x)); made.push(path.join(cwd, 'fonts', x)); }); } catch (e) {
        failNote('የካፕሽን ፊደሎቹ ወደ ኤክስፖርቱ አልደረሱም — ካፕሽኖቹ በሌላ ፊደል ሊወጡ ይችላሉ', 'The caption fonts did not reach the export — the captions may come out in another font', e, 'warn');
      }
      // ✍ 1.85: the fonts this edit uses from the computer / the editor's own
      const usedU = {};
      (st.txt || []).forEach((t) => { if (UFONTS[t.font]) usedU[t.font] = 1; });
      Object.keys(usedU).forEach((id, n) => {
        const src = UFONTS[id].file, dst = path.join(cwd, 'fonts', 'user' + n + '_' + path.basename(src));
        try { fs.copyFileSync(src, dst); made.push(dst); } catch (e) { failNote('ፊደሉ ወደ ኤክስፖርቱ አልደረሰም፦ ' + path.basename(src), 'A font did not reach the export: ' + path.basename(src), e, 'warn'); }
      });
    };
    // 1.88: the free version's small tag also when there are no styled captions
    const tagHere = typeof needsTag === 'function' && needsTag() && !(job.caps && job.caps.tag);
    try {
      // 🎨 1.86: each pro grade's table (the preview's own numbers)
      const grades = E.gradeFiles(st.clips);
      if (grades.length) { folder(); grades.forEach((gf) => { const p2 = path.join(cwd, gf.name); fs.writeFileSync(p2, gf.text, { encoding: 'utf8' }); made.push(p2); }); }
      if (shown.length || tagHere) {
        folder();
        fs.writeFileSync(path.join(cwd, 't.ass'), E.textAss(shown, W, H, tot, { tag: tagHere }), { encoding: 'utf8' });
        made.push(path.join(cwd, 't.ass')); ass.push('t.ass');
      }
      if (job.caps && typeof renderStyled === 'function') {
        folder();
        await renderStyled(Object.assign({}, job.caps, { opts: offMouth(E.capsOptsFor(job.caps.opts, st.fmt, f), st, W, H), mode: 'script', width: W, height: H, fps: FPS, duration: tot, out: path.join(cwd, 'c.ass') }));
        made.push(path.join(cwd, 'c.ass')); ass.push('c.ass');
      }
      const kind = E.EXPORT_KINDS[job.kind] ? job.kind : 'h264';
      if (kind === 'alpha') {
        if (!ass.length) throw new Error(tx('ለግልጽ ካፕሽን መጀመሪያ የካፕሽን ስታይል ይምረጡ።', 'For transparent captions, choose a caption style first.'));
        // the empty frame must be made WITH its transparency (converted
        // afterwards, it is already opaque black)
        const vf = ass.map((a2) => 'subtitles=' + a2 + ':fontsdir=fonts:alpha=1').join(',');
        const aargs = ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black@0.0:s=' + W + 'x' + H + ':r=' + FPS + ':d=' + tot.toFixed(3) + ',format=yuva444p10le',
          '-vf', vf, '-t', tot.toFixed(3)].concat(E.encoderArgs('libx264', job.q, Math.min(W, H), 'alpha', FPS), ['-progress', 'pipe:1', '-nostats', out]);
        await runFfmpeg(aargs, cwd, tot, onProgress, ctl);
        if (!fs.existsSync(out)) throw new Error('no file');
        if (onProgress) onProgress(1);
        return out;
      }
      const audioOnly = !!E.EXPORT_KINDS[kind].audio;
      const sv = st.snd && st.snd.sfxVol != null ? Number(st.snd.sfxVol) : 0.7;
      const sfx = E.sfxEvents(st, tot).map((x) => Object.assign({}, x, sfxAt(x))).filter((x) => fs.existsSync(x.file))
        .map((x, k) => ({ idx: used.length + k, t: x.t, vol: sv * x.vol, file: x.file }));
      // 1.95.30 the sound, prepared: the cleaned voices, the music's ride under
      // the speech, then the whole mix listened to once for its loudness
      const extra = [], addIn = (pre, file) => { extra.push({ pre, file }); return used.length + sfx.length + extra.length - 1; };
      const snd2 = Object.assign({}, st.snd || {});
      const hasSound = st.clips.some((c) => st.media[c.m] && st.media[c.m].audio);
      const prepTop = 0.08, prepSay = (x) => { if (onProgress) onProgress(prepTop * x); };
      let prepped = false;
      if (snd2.clean) {
        const want = E.cleanBlocks(st.clips, st.media), ids = Object.keys(want).filter((id) => st.media[id].dur > 0);
        let all = ids.length > 0;
        for (let i = 0; i < ids.length; i++) {
          if (ctl.stopped) throw new Error('stopped');
          const id = ids[i];
          try {
            if (cleanRun) await cleanRun;
            prepped = true;
            const z = await cleanVoice(st.media[id], want[id], (x) => prepSay(0.7 * (i + x) / ids.length), ctl);
            if (!cleanMusic(z)) info[id].cidx = addIn([], z.file);
          } catch (e) { if (ctl.stopped) throw e; all = false; }
        }
        if (all) snd2.cleaned = true;
      }
      const ducks = Array.from(new Set((st.mus || []).filter((o) => st.media[o.m] && st.media[o.m].audio && o.start < tot).map((o) => (o.duck == null ? E.MUS_DEFAULT.duck : Number(o.duck))).filter((x) => x > 0)));
      if (ducks.length && hasSound) {
        const pk = [];
        let ok = true;
        for (const c of E.layout(st.clips)) {
          const m = st.media[c.m], p = m && m.audio && !m.image ? await wavePeaks(m.path) : null;
          if (!p && m && m.audio && !m.image) ok = false;
          const v = c.volume == null ? 1 : Number(c.volume), k0 = E.speedOf(c), n = Math.round(c.e * 50) - Math.round(c.s * 50);
          for (let j = 0; j < n; j++) pk.push(p ? (p[Math.floor(c.in * 50 + j * k0)] || 0) * v : 0);
        }
        if (ok) {
          folder();
          const sp = E.speechRanges(pk, 50);
          snd2.duck = {};
          ducks.forEach((x, k) => {
            const df = path.join(cwd, 'duck' + k + '.u8');
            fs.writeFileSync(df, E.duckRaw(sp, x, tot), { encoding: 'utf8' }); made.push(df);
            snd2.duck[x] = addIn(['-f', 'u8', '-ar', String(E.DUCK_RATE), '-ac', '2'], df);
          });
        }
      }
      const gopts = { ass: ass.length ? ass : null, res: job.res, mus: st.mus, snd: snd2, zm: st.zm || [], sfx };
      // 1.95.26: one part of the edit (only its picture or only its sound), with only the files it needs
      const passArgs = (g) => {
        const a = ['-v', 'error', '-y'];
        g.inputs.forEach((q) => {
          const m = q.idx < used.length ? st.media[used[q.idx]] : null;
          if (m && m.image) a.push('-loop', '1', '-framerate', String(FPS));
          if (q.ss) a.push('-ss', String(q.ss));
          const x = q.idx < used.length + sfx.length ? null : extra[q.idx - used.length - sfx.length];
          if (x) a.push(...x.pre);
          a.push('-i', m ? m.path : x ? x.file : sfx[q.idx - used.length].file);
        });
        const gf = path.join(os.tmpdir(), 'amh_edit_' + Date.now() + '_' + (++nid) + '.txt');
        fs.writeFileSync(gf, g.graph, { encoding: 'utf8' }); made.push(gf);
        return a.concat(['-/filter_complex', gf, '-map', '[' + g.out + ']', '-t', String(g.duration)]);
      };
      const part = (o) => E.editGraph(st.clips, info, f, FPS, st.ovl || [], Object.assign({}, gopts, o));
      const goal = E.LOUD[snd2.loud];
      const listens = !!(goal && hasSound && kind !== 'alpha');
      // twice: what it has, then what is left after the peaks are held down.
      // 1.95.45: a step of its own (c: its own stop) - a long edit's picture
      // is made meanwhile, it does not depend on the level of the sound
      const listen = async (c, say) => {
        if (!listens) return;
        // 1.95.44: the two listens move the bar too (a 20-minute talk sat at 0%
        // for most of a minute, as if nothing was happening)
        const hear = (k) => new Promise((resolve) => {
          const a = passArgs(E.editGraph(st.clips, info, f, FPS, st.ovl || [], Object.assign({}, gopts, { only: 'a', many: true, ass: null, snd: Object.assign({}, snd2, { measure: true }) })));
          a[a.indexOf('error')] = 'info';
          const p = execFile(FFMPEG, ['-hide_banner', '-nostats'].concat(a, ['-progress', 'pipe:1', '-f', 'null', '-']), Object.assign({ timeout: 30 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 }, cwd ? { cwd } : {}), (err, so, se) => {
            c.kill = null;
            const q = String(se || '').match(/I:\s+(-?[0-9.]+) LUFS/g);
            const v = q ? parseFloat(q[q.length - 1].replace(/^[^-0-9]*/, '')) : NaN;
            resolve(!err && isFinite(v) && v > -60 ? v : null);
          });
          c.kill = () => { c.stopped = true; try { p.kill(); } catch (e) {} };
          if (p.stdout && tot > 0) p.stdout.on('data', (d) => {
            const m = String(d).match(/out_time_us=(\d+)/g);
            if (m) say(k + 0.5 * Math.min(1, parseInt(m[m.length - 1].slice(12), 10) / 1e6 / tot));
          });
        });
        const i1 = await hear(0);
        if (c.stopped) throw new Error('stopped');
        say(0.5);
        if (i1 != null) {
          snd2.gain = Math.max(-40, Math.min(30, goal - i1));
          const i2 = await hear(0.5);
          if (c.stopped) throw new Error('stopped');
          if (i2 != null) snd2.gain = Math.max(-40, Math.min(30, snd2.gain + Math.max(-3, Math.min(4, goal - i2))));
        }
      };
      const plan = audioOnly ? null : E.exportPlan(st.clips, st.ovl, FPS, st.media);
      if (!plan) {
        if (listens) prepped = true;
        await listen(ctl, prepSay);
        if (prepped && onProgress) { const say = onProgress; onProgress = (x) => say(x >= 1 ? 1 : prepTop + (1 - prepTop) * x); }
      }
      if (audioOnly) {
        await runFfmpeg(passArgs(part({ only: 'a' })).concat(E.encoderArgs(job.enc || 'libx264', job.q, Math.min(W, H), kind, FPS), ['-progress', 'pipe:1', '-nostats', out]), cwd, tot, onProgress, ctl);
        if (!fs.existsSync(out)) throw new Error('no file');
        if (onProgress) onProgress(1);
        return out;
      }
      if (plan) {
        // a heavy or long edit: in sections, the sound beside them, joined
        // without encoding again
        folder();
        const frames = plan[plan.length - 1][1];
        const snd1 = path.join(cwd, 'sound.mov'), list = path.join(cwd, 'list.txt');
        made.push(snd1, list);
        const split = (enc) => { const x = E.encoderArgs(enc, job.q, Math.min(W, H), kind, FPS), i = x.indexOf('-c:a'); return { v: x.slice(0, i), a: x.slice(i) }; };
        const base = prepped ? prepTop * 0.7 : 0;
        // 1.95.45: one Stop for everything running at once
        const actl = {}, mctl = {}, kids = [];
        ctl.kill = () => { ctl.stopped = true; [actl, mctl].concat(kids).forEach((k) => { if (k.kill) k.kill(); }); };
        let aerr = null;
        const sound = (async () => {
          await listen(mctl, () => {});
          if (ctl.stopped) return;
          await runFfmpeg(passArgs(part({ only: 'a', many: true })).concat(split('libx264').a, ['-vn', '-progress', 'pipe:1', '-nostats', snd1]), cwd, tot, null, actl);
        })().catch((e) => { aerr = e; });
        // 1.95.45: a few sections at the same time - one ffmpeg keeps only a
        // part of the processor busy (a 22-minute talk: ~9 minutes)
        const P = Math.max(1, Math.min(3, Math.floor(os.cpus().length / 4)));
        try {
          const all = async (enc) => {
            const prog = plan.map(() => 0);
            let next = 0, failed = null;
            const say = () => { if (onProgress) onProgress(base + (1 - base) * 0.98 * plan.reduce((x, w, i) => x + (w[1] - w[0]) * prog[i], 0) / frames); };
            const worker = async () => {
              while (!failed && next < plan.length) {
                if (ctl.stopped) throw new Error('stopped');
                if (aerr) throw aerr;
                const i = next++, w = plan[i], o2 = path.join(cwd, 'sec' + i + '.mov'), c = {};
                if (made.indexOf(o2) < 0) made.push(o2);
                kids.push(c);
                try {
                  await runFfmpeg(passArgs(part({ only: 'v', win: w })).concat(split(enc).v, ['-an', '-progress', 'pipe:1', '-nostats', o2]), cwd, (w[1] - w[0]) / FPS,
                    (x) => { prog[i] = x; say(); }, c);
                  prog[i] = 1; say();
                } catch (e) {
                  if (!failed) { failed = e; kids.forEach((k) => { if (k !== c && k.kill) k.kill(); }); }
                } finally { kids.splice(kids.indexOf(c), 1); }
              }
            };
            await Promise.all(Array.from({ length: Math.min(P, plan.length) }, worker));
            if (ctl.stopped) throw new Error('stopped');
            if (failed) throw failed;
            if (aerr) throw aerr;
          };
          const enc = job.enc || 'libx264';
          try { await all(enc); } catch (e) {
            if (ctl.stopped || aerr || enc === 'libx264') throw e;
            job.enc = 'libx264'; if (ctl.onEncoder) ctl.onEncoder('libx264');
            await all('libx264');
          }
          await sound;
          if (ctl.stopped) throw new Error('stopped');
          if (aerr) throw aerr;
        } finally {
          if (actl.kill) actl.kill();
          if (mctl.kill) mctl.kill();
          await sound;
        }
        fs.writeFileSync(list, plan.map((w, i) => "file 'sec" + i + ".mov'").join(String.fromCharCode(10)), { encoding: 'utf8' });
        await runFfmpeg(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-i', 'sound.mov', '-map', '0:v', '-map', '1:a', '-c', 'copy'].concat(kind === 'hevc' ? ['-tag:v', 'hvc1'] : [],
          kind === 'h264' || kind === 'hevc' ? ['-movflags', '+faststart'] : [], ['-progress', 'pipe:1', '-nostats', out]), cwd, tot, null, ctl);
        if (!fs.existsSync(out)) throw new Error('no file');
        if (onProgress) onProgress(1);
        return out;
      }
      const g = part({});
      let gfile = null;
      const args = (enc) => {
        const a = ['-v', 'error', '-y'];
        used.forEach((id) => { if (st.media[id].image) a.push('-loop', '1', '-framerate', String(FPS)); a.push('-i', st.media[id].path); });
        sfx.forEach((x) => a.push('-i', x.file));
        extra.forEach((x) => a.push(...x.pre, '-i', x.file));
        // sound only: the picture is built by the same graph, then dropped
        const graph = audioOnly ? g.graph + ';[v]nullsink' : g.graph;
        if (graph.length > 6000) {
          if (!gfile) { gfile = path.join(os.tmpdir(), 'amh_edit_' + Date.now() + '_' + nid + '.txt'); fs.writeFileSync(gfile, graph, { encoding: 'utf8' }); made.push(gfile); }
          a.push('-/filter_complex', gfile);
        } else a.push('-filter_complex', graph);
        return a.concat(audioOnly ? ['-map', '[a]'] : ['-map', '[v]', '-map', '[a]'], ['-t', String(g.duration)], E.encoderArgs(enc, job.q, Math.min(W, H), kind, FPS),
          kind === 'h264' || kind === 'hevc' ? ['-movflags', '+faststart'] : [], ['-progress', 'pipe:1', '-nostats', out]);
      };
      const enc = job.enc || 'libx264';
      try { await runFfmpeg(args(enc), cwd, g.duration, onProgress, ctl); }
      catch (e) {
        // the graphics card refused (driver, size, busy): the processor does it
        if (ctl.stopped || enc === 'libx264') throw e;
        job.enc = 'libx264'; if (ctl.onEncoder) ctl.onEncoder('libx264');
        await runFfmpeg(args('libx264'), cwd, g.duration, onProgress, ctl);
      }
      if (!fs.existsSync(out)) throw new Error('no file');
      if (onProgress) onProgress(1);
      return out;
    } finally {
      made.forEach((x) => { try { fs.unlinkSync(x); } catch (e) {} });
    }
  }
  // the old one-file calls (tests, the narrow window)
  function render(out, onProgress) { return renderJob({ state: snapshot(), res: 1080, q: 'high', enc: 'libx264' }, out, onProgress); }
  async function exportVideo(onProgress, styled) {
    const X = window.__amhAppExport;
    const c = window.__amhAppChosen && window.__amhAppChosen();
    const out = X.uniquePath(c ? path.dirname(c.path) : os.tmpdir(), X.baseName() + ' (' + fmt.replace(':', 'x') + ')', '.mp4');
    if (styled) await lookMouth();
    await renderJob({ state: snapshot(), res: 1080, q: 'high', enc: 'libx264', caps: styled ? capsNow() : null }, out, onProgress);
    return { file: out };
  }
  // 1.95.33: a caption the editor has not placed stays off the speaker's mouth
  function offMouth(opts, st, W, H) {
    if (!opts || opts.y != null || (opts.pos && opts.pos !== 'bottom')) return opts;
    const y = E.captionY(st.clips, st.media, W, H, st.zm);
    return y == null ? opts : Object.assign({}, opts, { y });
  }
  // (each file is looked at once, at a few moments, when there are captions to
  // place; again when the project was reopened meanwhile and the answer was lost)
  const mouthTry = {};
  let mouthBusy = null;
  const mouthWanted = () => {
    if (!built || typeof STYLE === 'undefined' || STYLE === 'plain' || !((typeof reviewCues !== 'undefined' && reviewCues) || []).length) return null;
    const todo = {};
    L().forEach((c) => {
      const pc = pic(c), m = media[pc.m];
      if (!m || !m.video || m.image || !m.path || (m.faces && m.faces.list) || (m.lk && (mouthTry[m.path] || m.lk.f.length >= 3)) || (mouthTry[m.path] || 0) > 2) return;
      const len = pc.out - pc.in;
      (todo[pc.m] = todo[pc.m] || []).push(...(len > 8 ? [0.15, 0.4, 0.65, 0.88] : [0.3, 0.75]).map((q) => pc.in + len * q));
    });
    const id = Object.keys(todo)[0];
    return id ? { id, ts: todo[id].filter((t, i) => todo[id].length <= 4 || i % Math.ceil(todo[id].length / 4) === 0).slice(0, 4) } : null;
  };
  function lookMouth() {
    if (mouthBusy) return mouthBusy;
    const w = mouthWanted();
    if (!w) return Promise.resolve();
    const f = media[w.id].path;
    mouthTry[f] = (mouthTry[f] || 0) + 1;
    mouthBusy = lookAt(w.id, w.ts).catch(() => {}).then(() => { mouthBusy = null; });
    return mouthBusy;
  }
  setInterval(() => { if (!playing && !proBusy && document.visibilityState !== 'hidden') lookMouth(); }, 1500);
  function capsNow() {
    if (typeof STYLE === 'undefined' || STYLE === 'plain' || !STYLE_OK) return null;
    const cues = ((typeof reviewCues !== 'undefined' && reviewCues) || []).filter((q) => String(q.text || '').trim());
    if (!cues.length) return null;
    return { cues: styleCues(cues), style: STYLE, opts: styleOpts(STYLE), tag: needsTag(), ffmpeg: FFMPEG, fonts: fontsDir() };
  }
  // 1.89: the main track's biggest picture (its short side): Auto never exports above it
  function sourceShort() {
    let s = 0;
    clips.forEach((c) => { const m = media[c.m]; if (m && m.video && !m.image && m.w && m.h) s = Math.max(s, Math.min(m.w, m.h)); });
    return s;
  }
  // the queue: one export at a time, editing goes on meanwhile
  const QUEUE = [];
  const qWatch = [];
  let qTimer = 0;
  const qChanged = () => { qTimer = 0; qWatch.forEach((f) => { try { f(QUEUE); } catch (e) {} }); };
  const qSoon = () => { if (!qTimer) qTimer = setTimeout(qChanged, 250); };
  const taken = {};
  function freePath(dir, base, ext) {
    const X = window.__amhAppExport;
    ext = ext || '.mp4';
    let p2 = X.uniquePath(dir, base, ext);
    for (let n = 2; taken[p2]; n++) p2 = X.uniquePath(dir, base + ' (' + n + ')', ext);
    taken[p2] = 1;
    return p2;
  }
  // ids: preset ids; styled: draw the captions; useGpu: the graphics card if found
  // opts (1.71): { fps: 24|25|30|50|60, k4: 4K, part: only the marked part }
  // 1.83: res ('auto' | 720 | 1080 | 1440 | 2160), q ('auto' | small | good |
  // high | master), kind (h264 | hevc | prores | alpha | wav | mp3), dir
  const KIND_TAGS = { hevc: ' H265', prores: ' ProRes', alpha: ' captions transparent', wav: ' sound', mp3: ' sound' };
  async function queueExports(ids, styled, useGpu, names, opts) {
    opts = opts || {};
    const X = window.__amhAppExport;
    const c = window.__amhAppChosen && window.__amhAppChosen();
    const dir = (opts.dir && fs.existsSync(opts.dir)) ? opts.dir : (c ? path.dirname(c.path) : os.tmpdir());
    const kind = E.EXPORT_KINDS[opts.kind] ? opts.kind : 'h264';
    const K = E.EXPORT_KINDS[kind];
    // the sound is the same for every format: one file
    if (K.audio) ids = (ids || []).slice(0, 1);
    const enc = useGpu ? ((await detectGpu()) || 'libx264') : 'libx264';
    if (styled) await lookMouth();              // (a caption off the mouth, also when Export is quick)
    const state = snapshot();
    const caps = styled ? capsNow() : null;
    const part = opts.part ? markedPart() : null;
    const tag = part ? ' (' + S.fmtClock(part.a) + '-' + S.fmtClock(part.b) + ')' : '';
    (ids || []).forEach((id) => {
      const P = E.PRESETS[id];
      if (!P) return;
      const label = (names && names[id]) || id;
      const fixed = [720, 1080, 1440, 2160].indexOf(Number(opts.res)) >= 0 ? Number(opts.res) : null;
      const res = fixed || (opts.k4 && P.q !== 'small' ? 2160 : E.autoRes(P.res, sourceShort()));
      const q = ['small', 'good', 'high', 'master'].indexOf(opts.q) >= 0 ? opts.q : P.q;
      const rtag = res === 2160 ? ' 4K' : (fixed && res !== P.res ? ' ' + res + 'p' : '');
      QUEUE.push({ id: newId(), label: (K.audio ? (kind === 'wav' ? 'WAV' : 'MP3') : label + rtag.replace(' 4K', ' · 4K')) + (KIND_TAGS[kind] && !K.audio ? ' ·' + KIND_TAGS[kind] : '') +
          (!K.audio && opts.fps && opts.fps !== 30 ? ' · ' + opts.fps + 'fps' : '') + tag, preset: id,
        out: freePath(dir, (X.baseName() + (K.audio ? '' : ' (' + FILE_TAGS[id] + ')') + (K.audio ? '' : rtag) + (KIND_TAGS[kind] || '') + tag).replace(/[\\/:*?"<>|]/g, '.'), K.ext),
        status: 'wait', p: 0, eta: null, enc, job: { state, fmt: P.fmt || state.fmt, res, q, enc, caps, fps: opts.fps || 30, part, kind } });
    });
    qChanged();
    runQueue();
  }
  let qRunning = false;
  async function runQueue() {
    if (qRunning) return;
    qRunning = true;
    for (;;) {
      const it = QUEUE.find((x) => x.status === 'wait');
      if (!it) break;
      it.status = 'run'; it.t0 = Date.now(); it.ctl = { onEncoder: (e) => { it.enc = e; qSoon(); } };
      qChanged();
      try {
        await fitFormat(it.job, (pc) => { it.faces = pc; qSoon(); });
        it.faces = null;
        await renderJob(it.job, it.out, (x) => { it.p = x; it.eta = E.eta(x, (Date.now() - it.t0) / 1000); qSoon(); }, it.ctl);
        it.status = 'done'; it.p = 1; it.secs = Math.round((Date.now() - it.t0) / 1000);
        if (window.__amhMarkDone) window.__amhMarkDone('video');
      } catch (e) {
        it.status = it.ctl.stopped ? 'stop' : 'fail';
        it.err = e && e.message ? e.message : String(e);
        try { fs.unlinkSync(it.out); } catch (x) {}
      }
      delete taken[it.out];
      qChanged();
    }
    qRunning = false;
  }
  function stopExport(id) {
    const it = QUEUE.find((x) => x.id === id);
    if (!it) return;
    if (it.status === 'wait') { it.status = 'stop'; delete taken[it.out]; qChanged(); }
    else if (it.status === 'run' && it.ctl && it.ctl.kill) it.ctl.kill();
  }
  function clearDone() { for (let k = QUEUE.length - 1; k >= 0; k--) if (/done|fail|stop/.test(QUEUE[k].status)) QUEUE.splice(k, 1); qChanged(); }

  // ── labels ─────────────────────────────────────────────────────────────
  function relabel() {
    bMedia.textContent = '📁 ' + tx('ሚዲያ', 'Media');
    bPro.textContent = '✨ ' + tx('ፕሮ አድርግ', 'Make it pro');
    bPro.title = tx('ዝምታና እ… ድምፆች፣ የድምፅ ማጽዳት፣ loudness — በአንድ ጊዜ', 'Pauses and እ… sounds, clean voice, loudness — in one click');
    bSplit.textContent = '✂ ' + tx('ቁረጥ', 'Split');
    bSplit.title = tx('በማጫወቻው ቦታ ቁረጥ (S)', 'Split at the playhead (S)');
    bDel.textContent = '🗑 ' + tx('ሰርዝ', 'Delete');
    bDel.title = tx('የተመረጠውን ሰርዝ (Delete)', 'Remove what is selected (Delete)');
    bSafe.title = tx('📱 የቲክቶክ / ሪልስ / ሾርትስ ቁልፎችና ጽሑፎች የሚሸፍኑት ቦታ — ፊትና ርዕስ ከዚያ ውጭ ያድርጉ', '📱 Where TikTok / Reels / Shorts buttons and texts cover the video — keep faces and titles outside');
    bDup.textContent = '⧉ ' + tx('ድገም', 'Duplicate');
    bDup.title = tx('ቅጂ ከተመረጠው በኋላ (Ctrl+D) · ቅዳ Ctrl+C · ለጥፍ Ctrl+V · ብዙ ለመምረጥ Shift + ጠቅ', 'A copy right after it (Ctrl+D) · Copy Ctrl+C · Paste Ctrl+V · Shift + click to select several');
    bTrans.textContent = '⧓ ' + tx('ሽግግር', 'Transition');
    bMore.textContent = '⋯ ' + tx('ተጨማሪ', 'More');
    bMore.title = tx('ድገም፣ ሽግግር፣ ዙም', 'Duplicate, Transition, Zoom');
    bZoom.textContent = '🔍 ' + tx('ዙም', 'Zoom');
    bZoom.title = tx('በማጫወቻው ቦታ ለስላሳ ዙም — ስታይሉን በ⚙ ይምረጡ', 'A smooth zoom at the playhead — choose its style in ⚙');
    bTrans.title = tx('ከማጫወቻው አጠገብ ባለው ቁርጥ ላይ ሽግግር', 'A transition on the cut nearest the playhead');
    bUndo.title = tx('መልስ (Ctrl+Z)', 'Undo (Ctrl+Z)');
    bRedo.title = tx('እንደገና (Ctrl+Shift+Z)', 'Redo (Ctrl+Shift+Z)');
    bPlay.title = cPlay.title = tx('አጫውት / አቁም (Space)', 'Play / pause (Space)');
    strip.setAttribute('aria-label', tx('በቪዲዮው ውስጥ ያለው ቦታ', 'Place in the video'));
    nameMedia();
    // 1.95.1: these were set once, in the language the editor opened in
    bStart.title = tx('ወደ መጀመሪያው (Home)', 'To the start (Home)');
    bEnd.title = tx('ወደ መጨረሻው (End)', 'To the end (End)');
    bFull.title = tx('ሙሉ ማያ', 'Full screen');
    if (!playing) meterEl.title = tx('የድምፅ መጠን', 'Sound level');
    grip.title = tx('ጊዜ መስመሩን ለማሳደግ / ለማሳነስ ይጎትቱ (ሁለቴ ጠቅ፦ ወደ ነበረበት)', 'Drag to make the timeline taller / shorter (double-click: back to normal)');
    zOut.title = tx('ጊዜ መስመሩን አርቅ (−)', 'Zoom the timeline out (−)');
    zIn.title = tx('ጊዜ መስመሩን አቅርብ (+)', 'Zoom the timeline in (+)');
    zFit.title = tx('ሁሉንም አሳይ (Shift+Z)', 'Show it all (Shift+Z)');
    labelSig = '';
    renderLabels();
    bText.textContent = '🔤 ' + tx('ጽሑፍ እና ቴምፕሌቶች', 'Text & templates');
    bText.title = tx('ርዕሶች፣ የስም ጽሑፍ፣ ሰብስክራይብ፣ በዓላት… ተንቀሳቃሽ ቴምፕሌቶች', 'Titles, lower thirds, subscribe, holidays… animated templates');
    renderModeSw();
    renderSound();
    renderInspector();
    if (review.classList.contains('ed-mediamode')) renderMedia();
  }
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setTimeout(relabel, 0));

  // ── open / save ────────────────────────────────────────────────────────
  // a fresh review: the transcribed video is the first clip, whole
  let opening = null;
  async function open() {
    if (built) { frame(); drawSoon(); return; }
    const c = window.__amhAppChosen && window.__amhAppChosen();
    if (!c) return;
    const token = {};
    opening = token;
    if (!Object.keys(media).length) await addMedia(c.path, { id: 'm1' });
    if (opening !== token || built) return;
    const id = primary();
    if (!id) return;
    SRC = { [id]: (reviewCues || []).map((q) => Object.assign({}, q)) };
    clips = [{ id: newId(), m: id, in: 0, out: Math.round(media[id].dur * 1000) / 1000 }];
    // 1.94.56 (S1): the project takes the video's shape - a phone video is a
    // 9:16 project (and exports for Shorts / TikTok), not 16:9 with bars;
    // before, a new project kept 16:9 (or the last project's format)
    fmt = media[id].video ? E.fmtForShape(media[id].w, media[id].h) : '16:9';
    built = true; fitted = false; fitV = null; cur = 0; ET = 0; sel = null;
    reviewCues = E.deriveCaptions(clips, SRC);
    renderReview();
    await seek(0);
    after(); renderMedia(); syncUndo();
    setLeft(!(reviewCues && reviewCues.length));     // 1.94.2: no captions yet → 📁 Media (Make captions)
    // the other files dropped with it
    await addPending();
    setTimeout(() => maybeGuide(false), 600);
  }
  // the other files dropped on the home with the first video, in their order
  // (1.95.15: also when that video reopens its saved edit - they were lost)
  async function addPending(skipKnown) {
    const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
    const known = new Set(Object.keys(media).map((k) => norm(media[k].path)));
    // a saved edit that already has a file keeps it once (the same files dropped again)
    const more = pendingFiles.filter((p) => !skipKnown || !known.has(norm(p))); pendingFiles = [];
    more.sort((a, b) => SRT.test(a) - SRT.test(b));      // (the videos first: an .srt finds its own by name)
    const failed = [];
    for (const p of more) { try { await addAndPlace(p); } catch (e) { failed.push(path.basename(p)); } }
    if (failed.length) failNote('እነዚህ ፋይሎች አልገቡም፦ ' + failed.join('፣ '), 'These files were not added: ' + failed.join(', '));
    if (more.length) { await seek(0); after(); }
  }
  function saveState() {
    if (!built) return null;
    syncSrc();
    return { v: 1, fmt, clips, ovl, txt, mus, snd, zm, trk, mk, io, media, S: SRC };
  }
  function loadState(ed, cues) {
    opening = null;
    if (ed && Array.isArray(ed.clips) && ed.clips.length && ed.media) {
      media = ed.media; clips = ed.clips; ovl = ed.ovl || []; txt = ed.txt || []; mus = ed.mus || []; snd = ed.snd || { clean: false, loud: 'off' }; zm = ed.zm || []; trk = ed.trk || { tx: [], ov: [], au: [] }; fmt = ed.fmt || '16:9'; SRC = ed.S || {}; mk = ed.mk || []; io = ed.io || null;
      Object.keys(media).forEach(loadPeaks);
      Object.keys(media).forEach(previewCopy);
      checkFiles();
      built = true; fitted = false; fitV = null; cur = 0; ET = 0; sel = null;
      reviewCues = E.deriveCaptions(clips, SRC);
      renderReview();
      seek(0); after(); renderMedia(); syncUndo();
      setLeft(!(reviewCues && reviewCues.length));   // 1.94.2: no captions yet → 📁 Media (Make captions)
      addPending(true);
      setTimeout(() => maybeGuide(false), 600);
    } else {
      built = false; media = {}; clips = []; ovl = []; txt = []; mus = []; snd = SND_NEW(); zm = []; trk = { tx: [], ov: [], au: [] }; SRC = {}; mk = []; io = null;
      void cues;
      open();
    }
  }
  function reset() {
    pause();
    built = false; media = {}; clips = []; ovl = []; txt = []; mus = []; snd = SND_NEW(); zm = []; trk = { tx: [], ov: [], au: [] }; SRC = {}; mk = []; io = null; sel = null; fitted = false; fitV = null; REDO.length = 0; opening = null;
    Object.keys(TXEL).forEach((id) => { TXEL[id].remove(); delete TXEL[id]; });
    Object.keys(OVEL).forEach((id) => { OVEL[id].remove(); delete OVEL[id]; });
    Object.keys(MUEL).forEach((id) => { MUEL[id].pause(); MUEL[id].remove(); delete MUEL[id]; });
    Object.keys(CAMEL).forEach((id) => { untwin(CAMEL[id]); CAMEL[id].remove(); delete CAMEL[id]; });
    camShown = null; CAMJOB = null; CAMNOTE = ''; CAMLEV = {};
    const v = V(); if (v) { delete v.dataset.m; v.removeAttribute('src'); }
    // 1.94.6: a new project's video is "m1" again — the player's file, the
    // second player and the wave were kept per id, so after Home and a new
    // video the player showed the OLD video and ✂ Clean up read the old wave
    [urls, OFFLINE, PEAKS, peaking, STRIPS].forEach((o) => Object.keys(o).forEach((k) => { delete o[k]; }));
    stripQ.length = 0;
    resetTwin();
    setLeft(false);
    if (guideEl) { guideEl.remove(); guideEl = null; }
  }
  new MutationObserver(() => { if (!review.classList.contains('show')) reset(); }).observe(review, { attributes: true, attributeFilter: ['class'] });

  // ── 👋 the first time (1.71): three steps, once ─────────────────────────
  // A new editor sees what to press: ✨ Make it pro → 🎨 a caption style →
  // ⬆ Export. Each "Show me" lights the button up; "Got it" never again.
  const GUIDE_KEY = 'amh_guide_done';
  let guideEl = null;
  function pulse(x) { if (!x) return; x.classList.remove('ed-pulse'); void x.offsetWidth; x.classList.add('ed-pulse'); setTimeout(() => x.classList.remove('ed-pulse'), 2600); }
  // 1.94.4: open while the language changes — written again in the new one
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setTimeout(() => { if (guideEl) { guideEl.remove(); guideEl = null; maybeGuide(true); } }, 0));
  function closeGuide() { if (guideEl) { guideEl.remove(); guideEl = null; } try { localStorage.setItem(GUIDE_KEY, '1'); } catch (e) {} }
  function maybeGuide(force) {
    let done = false;
    try { done = localStorage.getItem(GUIDE_KEY) === '1'; } catch (e) {}
    if ((done && !force) || guideEl || !built || (readyEl && !force)) return;
    // 1.94.5: not while the first captions are being made (it covered the
    // timeline and the styles); it comes when they are ready
    const hasWords = ((typeof reviewCues !== 'undefined' && reviewCues) || []).some((q) => String(q.text || '').trim());
    if (!force && !hasWords) return;
    guideEl = el('div', 'ed-guide');
    const head = el('div', 'ed-guide-h');
    head.appendChild(el('b', '', '👋 ' + tx('እንኳን ደህና መጡ — 3 ቀላል ደረጃዎች', 'Welcome — 3 easy steps')));
    head.appendChild(el('span', 'st-flex'));
    head.appendChild(btn('st-ico', '✕', tx('ዝጋ', 'Close'), closeGuide));
    guideEl.appendChild(head);
    const step = (n, text, sub, go) => {
      const r = el('div', 'ed-guide-s');
      r.appendChild(el('span', 'ed-guide-n', String(n)));
      const t = el('div', 'ed-guide-t');
      t.appendChild(el('b', '', text));
      t.appendChild(el('span', '', sub));
      r.appendChild(t);
      r.appendChild(btn('st-btn', tx('አሳየኝ', 'Show me'), '', go));
      guideEl.appendChild(r);
    };
    step(1, '✨ ' + tx('ፕሮ አድርግ', 'Make it pro'), tx('ዝምታዎችን ይቆርጣል፣ ድምፁን ያጸዳል፣ ዙም ይጨምራል — በአንድ ጠቅታ', 'Cuts the pauses, cleans the voice, adds zooms — one click'), () => pulse(bPro));
    step(2, '🎨 ' + tx('የካፕሽን ስታይል', 'A caption style'), tx('በቀኝ በኩል አንዱን ይምረጡ — ወዲያው በቪዲዮው ላይ ይታያል', 'Pick one on the right — it shows on the video at once'), () => { ST.showTab('style'); pulse(document.querySelector('.st-tabs, .st-tab')); });
    step(3, '⬆ ' + tx('ይላኩ', 'Export'), tx('ቲክቶክ፣ ዩቲዩብ፣ ቴሌግራም… ቪዲዮው ዝግጁ ነው', 'TikTok, YouTube, Telegram… your video is ready'), () => pulse(document.querySelector('.st-export')));
    guideEl.appendChild(el('div', 'ed-guide-f', tx('ጠቃሚ፦ በግራ በኩል ያለውን ጽሑፍ በመሰረዝ ቪዲዮውን ያርሙ · ? = አቋራጮች', 'Tip: edit the video by deleting words in the text on the left · ? = shortcuts')));
    const ok = btn('st-btn primary', tx('ገባኝ', 'Got it'), '', closeGuide);
    guideEl.appendChild(ok);
    review.appendChild(guideEl);
  }
  const shown = () => { const c = window.__amhAppChosen && window.__amhAppChosen(); if (c && !Object.keys(media).length) addMedia(c.path, { id: 'm1' }).then(() => { const v = V(); if (v) v.dataset.m = 'm1'; frame(); }); };

  relabel();
  loadFonts();
  loadMyFonts();
  loadLuts();
  ST.attachEditor({ draw, drawSoon, seek, duration: total, peaks: editPeaks, open, shown, saveState, loadState, exportVideo, markedPart, format: () => fmt, sourceShort,
    queueExports, stopExport, clearDone, detectGpu, gpuName: (e) => GPU_NAMES[e] || '', queue: () => QUEUE, onQueue: (f) => qWatch.push(f),
    setFormat: (f) => { if (f !== fmt) { change('format', () => { fmt = f; clips = autoFit(clips, media, fmt); reframeAll(); }); showRfOffer(); } } });
  window.__amhEditor = { heard: heardEdit, strips: () => STRIPS, renderJob, snapshot, open, copySel, paste, duplicate, togglePick, selected, state: () => ({ clips, ovl, txt, mus, snd, zm, media, SRC, fmt, sel, built }), addOverlay, addText, addZoom, autoZooms, addBroll, brollPicker, findFaces, followFaces, readable: async (p) => { const i = await probe(p); return !!(i.dur || (i.image && i.w)); }, frameClips, useSoundFolder, addMusic, addTransition, seek, play, pause, time, splitHere, deleteSel, cutRanges, cleanCut, offMouth, noSound, playing: () => playing, moveRange, total, redo,
    hideReady, hideGuide: () => { if (guideEl) closeGuide(); }, select: (id) => { sel = id; picks = []; renderInspector(); frame(); drawSoon(); }, addMedia: addAndPlace, transcribeAll, fixEngineHere, stopCaptions, capCard, captionsReady, capLeft, sourceShort, addToTimeline, insertMain, insertFound, startCrop, endCrop, cropState: () => cropEdit, setCropView: (v) => { if (cropEdit) { cropEdit.v = v; frame(); } }, freezeFrame, reverseClip, rampClip, guide: () => maybeGuide(true), queueExports, kinds, queue: () => QUEUE, markedPart, toggleMarker, markIO, clearIO, setShuttle, markers: () => mk, addToMedia, findFile, missingFiles, checkFiles, render, exportVideo, frame, setFormat: (f) => { if (f !== fmt) { change('format', () => { fmt = f; reframeAll(); }); showRfOffer(); } } };
})();
