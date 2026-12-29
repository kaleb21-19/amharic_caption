/*
 * davinci_core.js — Amharic Captions Studio, ⬆ Export → DaVinci (1.43.0):
 * the pure part (tested in tools/test/test_davinci.js).
 *
 * DaVinci Resolve (also the free one) runs Lua scripts from its Workspace →
 * Scripts menu. The Studio installs app/amh_davinci.lua there (with the place
 * of the captions file written in) and writes the captions + the style as a
 * small Lua table; the script builds them as Text+ titles over the timeline.
 * Times stay in each video FILE's seconds: the script finds every piece of
 * the video on the timeline and places the captions of that part.
 * 1.95.48: with a Studio edit, the EDIT goes too - an FCPXML timeline (frame,
 * cuts, speeds, face-follow and zooms as keyframes) the script imports, and
 * the captions at the edit's own seconds.
 */
(function (root) {
  'use strict';
  // the style's font id -> family name + style inside the font files (amh_styles.FONTS).
  // 1.95.70: sans = our own Noto Sans Ethiopic Bold + Lato's digits and Latin
  // letters (as the MP4 draws them): a Text+ has one font and no fallback, so
  // "2026" and "ABC" came out as empty boxes (tools/fonts/make_davinci_font.py)
  const FONTS = {
    sans: ['Amharic Captions Sans', 'Bold'], menbere: ['Menbere', 'Bold'], serif: ['Noto Serif Ethiopic', 'Bold'],
    abyssinica: ['Abyssinica SIL', 'Regular'], yebse: ['Ethiopic Yebse', 'Regular'], washra: ['Ethiopic WashRa Bold', 'Bold'],
    agbalumo: ['Agbalumo', 'Regular'], tint: ['Ethiopic Tint', 'Regular'], fantuwua: ['Ethiopic Fantuwua', 'Regular'],
    jiret: ['Ethiopia Jiret', 'Regular'], hibur: ['Hibur Mono', 'Regular'], gothic: ['Ethiopic Yigezu Bisrat Gothic', 'Regular'],
  };
  // 1.95.100: the Pro looks' weights for the captions (Text+), by the names in
  // the font files; the script looks for [family, face] (dvFont) when DaVinci
  // lists them so. Titles keep dvFont, measured in DaVinci 21.
  const WEIGHTS = { sanssemi: ['Noto Sans Ethiopic SemiBold', 'Regular'], sansmedium: ['Noto Sans Ethiopic Medium', 'Regular'], sansblack: ['Noto Sans Ethiopic Black', 'Regular'],
    serifmedium: ['Noto Serif Ethiopic Medium', 'Regular'], serifblack: ['Noto Serif Ethiopic Black', 'Regular'] };
  const SIZES = { s: 0.8, m: 1, l: 1.2, xl: 1.45 };
  // 1.95.48: the style's own caption size, [tall, wide] of the frame height
  // (the same numbers CapCut uses: measured from amh_styles.build), and what a
  // Text+ needs for it (measured in DaVinci 21 against the Studio's MP4)
  // 1.95.100: the eight Pro looks' own colours (amh_styles.TEMPLATES; the tests
  // compare them). Without them Gold came in white and TV box without its box.
  const PRO = { proclean: { text: '#FFFFFF', hl: '#FFFFFF' }, probold: { text: '#FFFFFF', hl: '#FFD23F' },
    prohighlight: { text: '#FFFFFF', hl: '#FFD23F' }, prokaraoke: { text: '#FFFFFF', hl: '#5CE1A0' },
    prooneword: { text: '#FFFFFF', hl: '#FFD23F' }, protv: { text: '#FFFFFF', hl: '#FFD27A', box: '#0B0D12', boxA: 0.72 },
    procinema: { text: '#F4F1EA', hl: '#FFFFFF' }, progold: { text: '#F3D38A', hl: '#FFF6DA', edge: '#1A1000' },
    kvoice: { text: '#FFFFFF', hl: '#FFFFFF' }, ksilk: { text: '#FFFFFF', hl: '#FFDFA3' }, kgold: { text: '#FFFFFF', hl: '#FFDFA3' }, kglide: { text: '#FFFFFF', hl: '#FFFFFF' },
    klight: { text: '#ECBE68', hl: '#FFFFFF' }, kpen: { text: '#FFFFFF', hl: '#FFDFA3' },
    kcarve: { text: '#FFFFFF', hl: '#FFFFFF' }, kglass: { text: '#FFFFFF', hl: '#D3E1F5' }, kpearl: { text: '#FFFFFF', hl: '#FFD9E6' }, kember: { text: '#FFFFFF', hl: '#FF7A36' },
    kcrystal: { text: '#FFFFFF', hl: '#A3B8E6' }, krose: { text: '#EDB8A4', hl: '#FFE9DF' }, kmended: { text: '#FBFAF6', hl: '#F0C264' },
    kdust: { text: '#E9B653', hl: '#FFF3D0' }, kmercury: { text: '#F4F8FC', hl: '#8FA0B3' }, kmirror: { text: '#FFFFFF', hl: '#A9BAD0' }, kfrost: { text: '#FFFFFF', hl: '#79B1E2' }, ksmoke: { text: '#FFFFFF', hl: '#E3E9F2' },
    ksatin: { text: '#E4C08C', hl: '#FFF0D2' }, klamp: { text: '#FFFFFF', hl: '#FFC873' }, kaurora: { text: '#FFFFFF', hl: '#B36BFF' }, ktitan: { text: '#C4CCD6', hl: '#FFFFFF' }, ksunrise: { text: '#FF9E66', hl: '#A9C6F2' },
    kmoon: { text: '#FFFFFF', hl: '#7E95C6' }, kamber: { text: '#F79A1E', hl: '#FFEDB8' }, kgarden: { text: '#2E9F62', hl: '#FFFCDC' }, kprism: { text: '#FFFFFF', hl: '#3C8CFF' }, klagoon: { text: '#27C4D2', hl: '#FFFFFF' },
    ksapphire: { text: '#2E62F0', hl: '#A9D2FF' }, kchampagne: { text: '#EFCF8E', hl: '#FFFBEA' }, kwindow: { text: '#FFF0D0', hl: '#A48CB4' }, kvelvet: { text: '#E0304E', hl: '#FFC2CB' }, kduo: { text: '#7B55D9', hl: '#FF4F7B' },
    kheat: { text: '#FFA51E', hl: '#3B2FD0' }, kiris: { text: '#EEF0FF', hl: '#7A4DFF' }, kink: { text: '#7C3DFF', hl: '#FF63D8' }, kpolar: { text: '#1FD6A8', hl: '#A06BFF' }, kgloss: { text: '#FF2F80', hl: '#FFFFFF' },
    kbeam: { text: '#2E6BFF', hl: '#7A3BFF' }, kjelly: { text: '#2FD65B', hl: '#D9FF5A' }, kstand: { text: '#FFB21E', hl: '#D8400C' }, kspin: { text: '#F4F7FF', hl: '#7F8CAA' }, kflag: { text: '#FF3A4A', hl: '#FFD9A8' },
    kdrop: { text: '#1FA2FF', hl: '#7CE3FF' }, krush: { text: '#F4F9FF', hl: '#3E8FE8' }, ktwist: { text: '#23DCC0', hl: '#FF5A4E' }, kswirl: { text: '#FF6A3D', hl: '#FFD24A' }, kfan: { text: '#A43BFF', hl: '#E7A6FF' },
    kripple: { text: '#FF7C9C', hl: '#FFE6C9' }, kpour: { text: '#3BD46A', hl: '#F1FF73' }, korbit: { text: '#FFB92E', hl: '#FFF3C6' }, kbrake: { text: '#E8102E', hl: '#FF8D86' }, kzip: { text: '#5468FF', hl: '#C4D2FF' },
    kfold: { text: '#FFB400', hl: '#FFE21F' }, kslice: { text: '#12CBEF', hl: '#D6FBFF' }, kreel: { text: '#F08A4B', hl: '#FFE3C8' }, kblock: { text: '#FF2FC6', hl: '#FFB0EE' }, kswing: { text: '#A8E62B', hl: '#F6FFB8' },
    kboard: { text: '#FFD3E4', hl: '#17513D', box: '#17513D', boxA: 1 }, kretro: { text: '#FFF6E0', hl: '#E4572E' }, kpunch: { text: '#12060A', hl: '#FF6B4A', box: '#FF6B4A', boxA: 1 }, kdots: { text: '#DCC8FF', hl: '#FFFFFF' }, klines: { text: '#A6FFE0', hl: '#08595C' },
    kkeys: { text: '#1D1B22', hl: '#FFB52E', box: '#FBF7EF', boxA: 1 }, kglitch: { text: '#FFFFFF', hl: '#FF1F4B' }, ksketch: { text: '#FFF9EC', hl: '#16C47F' }, kstitch: { text: '#FF4F7E', hl: '#3B1A4D' }, kpixel: { text: '#FFFFFF', hl: '#5BA8FF' },
    keclipse: { text: '#FFFFFF', hl: '#FF9FD6' }, kstretch: { text: '#FF7A2F', hl: '#FFC21F' }, kfilament: { text: '#FFF3C4', hl: '#FF9A24' }, kdunes: { text: '#FFF0CF', hl: '#E8603F' }, kcollage: { text: '#FFF4DC', hl: '#F2452F' } };
  const STYLE_SIZE = {
    proclean: [0.0599, 0.063], probold: [0.0703, 0.087], prohighlight: [0.0677, 0.0843], prokaraoke: [0.0677, 0.0843],
    // One word comes as whole captions, so it takes Bold's size (its own is for a single word)
    prooneword: [0.0703, 0.087], protv: [0.0583, 0.063], procinema: [0.0557, 0.0593], progold: [0.0667, 0.0806],
    kvoice: [0.0922, 0.1111], ksilk: [0.0922, 0.1111], kgold: [0.0896, 0.1083], kglide: [0.0844, 0.1019], klight: [0.0884, 0.1062], kpen: [0.0884, 0.1062],
    kcarve: [0.0884, 0.1062], kglass: [0.0884, 0.1062], kpearl: [0.0884, 0.1062], kember: [0.0884, 0.1062],
    kcrystal: [0.0884, 0.1062], krose: [0.0884, 0.1062], kmended: [0.0884, 0.1062], kdust: [0.0884, 0.1062], kmercury: [0.0884, 0.1062], kmirror: [0.0884, 0.1062], kfrost: [0.0884, 0.1062], ksmoke: [0.0884, 0.1062], ksatin: [0.0884, 0.1062], klamp: [0.0884, 0.1062], kaurora: [0.0884, 0.1062], ktitan: [0.0884, 0.1062], ksunrise: [0.0884, 0.1062], kmoon: [0.0884, 0.1062], kamber: [0.0884, 0.1062], kgarden: [0.0884, 0.1062], kprism: [0.0884, 0.1062], klagoon: [0.0884, 0.1062], ksapphire: [0.0884, 0.1062], kchampagne: [0.0884, 0.1062], kwindow: [0.0884, 0.1062], kvelvet: [0.0884, 0.1062], kduo: [0.0884, 0.1062], kheat: [0.0884, 0.1062], kiris: [0.0884, 0.1062], kink: [0.0884, 0.1062], kpolar: [0.0884, 0.1062], kgloss: [0.0884, 0.1062], kbeam: [0.0884, 0.1062], kjelly: [0.0884, 0.1062], kstand: [0.0884, 0.1062], kspin: [0.0884, 0.1062], kflag: [0.0884, 0.1062], kdrop: [0.0884, 0.1062], krush: [0.0884, 0.1062], ktwist: [0.0884, 0.1062], kswirl: [0.0884, 0.1062], kfan: [0.0884, 0.1062], kripple: [0.0884, 0.1062], kpour: [0.0884, 0.1062], korbit: [0.0884, 0.1062], kbrake: [0.0884, 0.1062], kzip: [0.0884, 0.1062], kfold: [0.0884, 0.1062], kslice: [0.0884, 0.1062], kreel: [0.0884, 0.1062], kblock: [0.0884, 0.1062], kswing: [0.0884, 0.1062], kboard: [0.0832, 0.1002], kretro: [0.0910, 0.1092], kpunch: [0.0858, 0.1032], kdots: [0.0988, 0.1188], klines: [0.1014, 0.1218], kkeys: [0.0806, 0.0966], kglitch: [0.1014, 0.1218], ksketch: [0.1001, 0.1200], kstitch: [0.0975, 0.1170], kpixel: [0.1027, 0.1230], keclipse: [0.0988, 0.1188], kstretch: [0.1014, 0.1218], kfilament: [0.1027, 0.1230], kdunes: [0.1040, 0.1248], kcollage: [0.0845, 0.1014],
    glide: [0.0729, 0.0657], spotlight: [0.0703, 0.062], bounce: [0.0729, 0.0657], karaoke: [0.0651, 0.0602],
    fill: [0.0651, 0.0602], highlight: [0.0729, 0.0657], bold: [0.0755, 0.0676], podcast: [0.0521, 0.05], reveal: [0.0651, 0.0602],
    typewriter: [0.0599, 0.0556], pop: [0.0938, 0.0852], word: [0.1104, 0.0954], impact: [0.0911, 0.0824], neon: [0.0703, 0.0639],
    retro: [0.0781, 0.0704], habesha: [0.0781, 0.0704], cinema: [0.0521, 0.0444], clean: [0.0599, 0.05] };
  const DV_PER = 1.25;

  // a Lua string literal (any text: quotes, backslashes, new lines, Amharic)
  function luaStr(s) {
    return '"' + String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
      .replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\0/g, '') + '"';
  }
  const num = (n) => String(Math.round(Number(n) * 1000) / 1000);
  function rgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return [1, 1, 1];
    const v = parseInt(m[1], 16);
    return [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((c) => Math.round(c / 255 * 1000) / 1000);
  }
  // the caption's words as DaVinci shows them: no *pop* marks, no ~cut~ words
  function plain(text) {
    return String(text || '').replace(/~[^~]*~/g, '').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
  }

  // the Studio style (styleOpts) -> what the script needs; y = the bottom
  // edge of the text, 0-1 from the top (the Studio's dragged height first)
  function lookFor(style, o, capY) {
    o = o || {};
    const pro = PRO[style] || {}, box = !!(o.box || pro.box);
    const f = FONTS[o.font] || WEIGHTS[o.font] || FONTS.sans;
    const k = typeof o.size === 'number' ? o.size : (SIZES[o.size] || 1);
    const y = typeof o.y === 'number' ? o.y : (typeof capY === 'number' ? capY : null);
    // 1.94.18: the Customize box colour must reach DaVinci; without one the
    // Lua script keeps its old black box.
    const boxColor = pro.box ? rgb(o.box_col || pro.box) : o.color && /^#?[0-9a-f]{6}$/i.test(String(o.color)) ? rgb(o.color) : null;
    const ss = STYLE_SIZE[style] || [0.07, 0.064];
    const ems = ss.map((v) => Math.round(v * k * 10000) / 10000);
    return { font: f[0], style: f[1], alt: WEIGHTS[o.font] ? dvFont(o.font) : null, k: Math.round(k * 100) / 100, ems, dv: DV_PER, color: rgb(o.text || pro.text || '#FFFFFF'), boxColor,
      boxA: pro.box ? o.box_a || pro.boxA : null,
      pos: ['bottom', 'middle', 'top', 'safe'].indexOf(o.pos) >= 0 ? o.pos : 'bottom', y, box, outline: !box,
      lines: Number(o.lines) === 2 ? 2 : 1 };
  }

  // 📝 1.95.102: the captions as DaVinci's own subtitles (owner: "only send the
  // transcribed text" - DaVinci users style it there): plain words, in order,
  // never two at once, nothing shorter than a tenth of a second
  function srt(cues) {
    const ts = (ms) => { const p = (n, k) => String(n).padStart(k, '0'); return p(Math.floor(ms / 3600000), 2) + ':' + p(Math.floor(ms / 60000) % 60, 2) + ':' + p(Math.floor(ms / 1000) % 60, 2) + ',' + p(ms % 1000, 3); };
    const l = (cues || []).map((c) => ({ a: Math.max(0, Math.round(Number(c.start) * 1000)), b: Math.round(Number(c.end) * 1000), t: plain(c.text) }))
      .filter((c) => isFinite(c.a) && isFinite(c.b) && c.t).sort((x, y) => x.a - y.a);
    l.forEach((c, i) => { if (l[i + 1] && c.b > l[i + 1].a) c.b = l[i + 1].a; });
    const ok = l.filter((c) => c.b - c.a >= 100);
    return { n: ok.length, first: ok.length ? ok[0].a / 1000 : 0, text: ok.map((c, i) => (i + 1) + '\r\n' + ts(c.a) + ' --> ' + ts(c.b) + '\r\n' + c.t + '\r\n').join('\r\n') };
  }
  // { file, n, first } -> the script's own words for it
  const srtLua = (s) => (s && s.file && s.n ? ', srt = ' + luaStr(String(s.file).replace(/\\/g, '/')) + ', srtN = ' + s.n + ', srtA = ' + num(s.first) : '');

  // the captions file: items = [{ path, cues: [{ start, end, text }] }] (file seconds)
  function dataLua(items, look, lang, edit) {
    const L = look || {};
    const out = ['-- Amharic Captions Studio: captions for DaVinci Resolve (made ' + new Date().toISOString().slice(0, 10) + ')', 'return {',
      '  version = 1, lang = ' + luaStr(lang === 'en' ? 'en' : 'am') + ',',
      '  look = { font = ' + luaStr(L.font || FONTS.sans[0]) + ', style = ' + luaStr(L.style || 'Bold') + ', k = ' + num(L.k || 1) +
        ', color = { ' + (L.color || [1, 1, 1]).map(num).join(', ') + ' }, pos = ' + luaStr(L.pos || 'bottom') +
        (L.lines === 2 ? ', lines = 2' : '') +
        (L.ems ? ', ems = { ' + L.ems.map(String).join(', ') + ' }, dv = ' + num(L.dv || 1) : '') +
        (typeof L.y === 'number' ? ', y = ' + num(L.y) : '') +
        (L.boxColor ? ', boxColor = { ' + L.boxColor.map(num).join(', ') + ' }' : '') +
        (L.alt ? ', alt = { ' + L.alt.map(luaStr).join(', ') + ' }' : '') +
        (L.boxA ? ', boxA = ' + num(L.boxA) : '') +
        ', box = ' + (L.box ? 'true' : 'false') + ', outline = ' + (L.outline === false ? 'false' : 'true') + ' },',
      '  videos = {'];
    let n = 0;
    (items || []).forEach((it) => {
      const cues = (it.cues || []).map((c) => ({ a: Number(c.start), b: Number(c.end), t: plain(c.text) }))
        .filter((c) => isFinite(c.a) && isFinite(c.b) && c.b > c.a && c.t);
      if (!it.path || !cues.length) return;
      out.push('    { path = ' + luaStr(String(it.path).replace(/\\/g, '/')) + srtLua(it.srt) + ', cues = {');
      cues.forEach((c) => out.push('      { ' + num(c.a) + ', ' + num(c.b) + ', ' + luaStr(c.t) + ' },'));
      out.push('    } },');
      n += cues.length;
    });
    out.push('  },');
    // 1.95.48: the Studio edit - the timeline file, its name, where its clips
    // start (frames: the script knows its own timeline by them) and the
    // captions in the edit's seconds
    let en = 0;
    if (edit && edit.file && edit.cues && edit.cues.length) {
      out.push('  edit = { file = ' + luaStr(String(edit.file).replace(/\\/g, '/')) + ', name = ' + luaStr(edit.name) +
        ', fps = ' + num(edit.fps) + ', len = ' + Math.round(edit.len) + ', sig = { ' + edit.sig.join(', ') + ' }' +
        (edit.drt ? ', drt = ' + luaStr(String(edit.drt).replace(/\\/g, '/')) + ', drtN = ' + edit.drtN + ', w = ' + edit.w + ', h = ' + edit.h : '') + srtLua(edit.srt) + ', cues = {');
      edit.cues.forEach((c) => { const t = plain(c.text); if (t && c.end > c.start) { out.push('    { ' + num(c.start) + ', ' + num(c.end) + ', ' + luaStr(t) + ' },'); en++; } });
      out.push('  } },');
    }
    out.push('}', '');
    return { text: out.join('\n'), cues: edit && en ? en : n };
  }

  // ── 1.95.48: the Studio edit as a DaVinci timeline (FCPXML 1.9) ─────────
  // Measured in DaVinci 21: a time must be a fraction ("605/2s"; "302.5s" is
  // read as 0 and a keyframe lands at the clip's start), x is in % of the
  // frame HEIGHT, y (up) in % of a 16:9 frame as wide as ours (DaVinci moves a
  // tall picture only W*9/16/H of its "Position Y": 0.32 on 9:16, 0.45 on
  // 4:5, 0.56 on 1:1, 1 on 16:9), scale 1 = the picture fits the frame, a
  // keyframe's time = the clip's start + seconds on the timeline (also on a
  // sped-up clip), and a speed is a timeMap (DaVinci makes it a compound clip).
  const xmlEsc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const fr = (s, fps) => Math.round(Number(s) * fps);
  const rt = (f, fps) => (f ? f + '/' + fps + 's' : '0s');
  function fileUrl(p) {
    let s = String(p || '').replace(/\\/g, '/');
    if (!s.startsWith('/')) s = '/' + s;
    return 'file://' + s.split('/').map((x) => encodeURIComponent(x)).join('/').replace(/^\/([A-Za-z])%3A/, '/$1:');
  }
  const r4 = (n) => Math.round(n * 10000) / 10000 || 0;
  // where a clip's picture is: kf entry [t, sw, sh, x, y] (canvas pixels) -> DaVinci
  function dvPlace(s, q, W, H) {
    const fit = Math.min(W / s.w, H / s.h);
    return { sx: r4(q[1] / (s.w * fit)), sy: r4(q[2] / (s.h * fit)),
      px: r4((q[3] + q[1] / 2 - W / 2) / H * 100), py: r4(-(q[4] + q[2] / 2 - H / 2) / (W * 9 / 16) * 100) };
  }
  // 1.95.49: a picture on top, in px of the frame, as DaVinci gets it: the
  // whole picture (a crop that only cuts what is off the frame is not
  // needed); one cut to its box (top / bottom half, a corner) comes whole,
  // fitted in that box - DaVinci 21 scales and moves a trimmed picture in
  // ways that did not add up (measured) - .fit = true then
  function dvBox(o, W, H) {
    const c = o.crop || [0, 0, 1, 1];
    const cut = c[0] > 1e-3 || c[1] > 1e-3 || c[2] < 1 - 1e-3 || c[3] < 1 - 1e-3;
    const inFrame = o.x <= 0 && o.y <= 0 && o.x + o.sw >= W && o.y + o.sh >= H;
    if (cut && !inFrame) {
      const k = Math.min(o.sw / o.w, o.sh / o.h), w = o.w * k, h = o.h * k;
      return { x: o.x + (o.sw - w) / 2, y: o.y + (o.sh - h) / 2, w, h, fit: true };
    }
    const fullW = o.sw / (c[2] - c[0]), fullH = o.sh / (c[3] - c[1]);
    return { x: o.x + o.sw / 2 - fullW / 2, y: o.y + o.sh / 2 - fullH / 2, w: fullW, h: fullH, fit: false };
  }
  // 1.95.50: a Studio font id -> [family, face] as DaVinci lists it
  // (1.95.70: a title is not a Text+: it fills in digits from another font by
  // itself, and sees a new font only after a restart -> it keeps Noto)
  function dvFont(id) {
    const k = String(id || 'sans'), SANS = ['Noto Sans Ethiopic', 'Bold'];
    if (FONTS[k] && k !== 'sans') return FONTS[k];
    const m = /^(sans|serif|menbere)(cond)?(black|medium|light|thin)?$/.exec(k);
    if (!m) return SANS;
    const fam = { sans: SANS[0], serif: 'Noto Serif Ethiopic', menbere: 'Menbere' }[m[1]];          // a condensed face: the family's own (DaVinci names it by file)
    return [fam, m[3] ? m[3][0].toUpperCase() + m[3].slice(1) : 'Bold'];
  }
  // plan = AmhEdit.capcutPlan(...) -> { xml, sig: clip starts (frames), len (frames), clips }
  function editXml(plan, name, fps) {
    fps = fps || 30;
    const W = plan.W, H = plan.H, files = [], idx = {};
    (plan.segs || []).forEach((s) => { if (!(s.path in idx)) { idx[s.path] = files.length; files.push(s); } });
    // 1.95.49: the pictures on top and the music - files of their own
    // (photos stay in the MP4: DaVinci takes "photo1.png" for a numbered image sequence)
    const ovs = (plan.ovs || []).filter((o) => !o.image);
    ovs.forEach((o) => { if (!(o.path in idx)) { idx[o.path] = files.length; files.push({ path: o.path, w: o.w, h: o.h, dur: o.dur, audio: o.audio !== false }); } });
    (plan.mus || []).forEach((o) => { if (!(o.path in idx)) { idx[o.path] = files.length; files.push({ path: o.path, dur: o.dur, audio: true, sound: true }); } });
    const res = ['    <format id="r0" name="FFVideoFormatRateUndefined" frameDuration="1/' + fps + 's" width="' + W + '" height="' + H + '"/>'];
    const titles = (plan.titles || []).filter((x) => String(x.text || '').trim() && x.len > 0);
    if (titles.length) res.push('    <effect id="e0" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>');
    files.forEach((s, i) => {
      const nm = String(s.path).replace(/\\/g, '/').split('/').pop();
      if (!s.sound) res.push('    <format id="f' + i + '" frameDuration="1/' + fps + 's" width="' + s.w + '" height="' + s.h + '"/>');
      res.push('    <asset id="a' + i + '" name="' + xmlEsc(nm) + '" start="0s" duration="' + rt(Math.max(1, fr(s.dur || 0, fps)), fps) +
        '" hasVideo="' + (s.sound ? 0 : 1) + '" hasAudio="' + (s.audio ? 1 : 0) + '"' + (s.sound ? '' : ' format="f' + i + '"') + (s.audio ? ' audioSources="1" audioChannels="2"' : '') + '>');
      res.push('      <media-rep kind="original-media" src="' + xmlEsc(fileUrl(s.path)) + '"/>');
      res.push('    </asset>');
    });
    const spine = [], sig = [], hosts = [];          // hosts: [at, len, local start, index in spine]
    let t = 0;
    (plan.segs || []).forEach((s, n) => {
      let at = fr(s.at, fps);
      const len = Math.max(1, fr(s.len, fps));
      if (at > t) { hosts.push([t, at - t, 0, spine.length]); spine.push('        <gap name="Gap" offset="' + rt(t, fps) + '" duration="' + rt(at - t, fps) + '">\n        </gap>'); }
      if (at < t) at = t;
      const st = fr(s.in, fps), k = Number(s.speed) || 1;
      const p = ['        <asset-clip ref="a' + idx[s.path] + '" offset="' + rt(at, fps) + '" start="' + rt(st, fps) + '" duration="' + rt(len, fps) +
        '" name="' + xmlEsc('Clip ' + (n + 1)) + '" format="f' + idx[s.path] + '" tcFormat="NDF">'];
      if (Math.abs(k - 1) > 0.001) {
        p.push('          <timeMap>', '            <timept time="' + rt(st, fps) + '" value="' + rt(st, fps) + '" interp="linear"/>',
          '            <timept time="' + rt(st + len, fps) + '" value="' + rt(st + Math.round(len * k), fps) + '" interp="linear"/>', '          </timeMap>');
      }
      p.push('          <adjust-conform type="fit"/>');
      const kf = (s.kf && s.kf.length ? s.kf : [[0, s.w, s.h, 0, 0]]).map((q) => [q, dvPlace(s, q, W, H)]);
      const a0 = kf[0][1];
      if (kf.length < 2) {
        p.push('          <adjust-transform position="' + a0.px + ' ' + a0.py + '" scale="' + a0.sx + ' ' + a0.sy + '" anchor="0 0"/>');
      } else {
        const keys = [], seen = {};
        kf.forEach(([q, a]) => { const f = st + Math.max(0, Math.min(len, fr(q[0], fps))); if (!seen[f]) { seen[f] = 1; keys.push([f, a]); } });
        p.push('          <adjust-transform position="' + a0.px + ' ' + a0.py + '" scale="' + a0.sx + ' ' + a0.sy + '" anchor="0 0">');
        [['position', (a) => a.px + ' ' + a.py], ['scale', (a) => a.sx + ' ' + a.sy]].forEach(([nm, v]) => {
          p.push('            <param name="' + nm + '">', '              <keyframeAnimation>');
          keys.forEach(([f, a]) => p.push('                <keyframe time="' + rt(f, fps) + '" value="' + v(a) + '" curve="linear"/>'));
          p.push('              </keyframeAnimation>', '            </param>');
        });
        p.push('          </adjust-transform>');
      }
      const vol = Number(s.volume);
      if (s.audio && isFinite(vol) && Math.abs(vol - 1) > 0.01) p.push('          <adjust-volume amount="' + (vol > 0.0001 ? (20 * Math.log10(vol)).toFixed(1) : '-96') + 'dB"/>');
      p.push('        </asset-clip>');
      hosts.push([at, len, st, spine.length]);
      spine.push(p.join('\n'));
      sig.push(at);
      t = at + len;
    });
    // the pictures on top (lane 1 up) and the music (lane -1 down), each
    // tied to the main-track piece it starts over, at that piece's own time
    const kids = spine.map(() => []);
    const host = (f) => hosts.find((h) => f >= h[0] && f < h[0] + h[1]) || hosts[hosts.length - 1];
    const tie = (f, line) => { const h = host(f); if (!h) return null; kids[h[3]].push(line.replace('@OFF@', rt(h[2] + f - h[0], fps))); return h; };
    ovs.forEach((o, n) => {
      const at = fr(o.at, fps), len = Math.max(1, fr(o.len, fps));
      const q = dvBox(o, W, H), a = dvPlace({ w: o.w, h: o.h }, [0, q.w, q.h, q.x, q.y], W, H);
      const sound = o.audio !== false && o.volume > 0.0001;
      const p = ['          <asset-clip ref="a' + idx[o.path] + '" lane="' + (1 + o.lane) + '" offset="@OFF@" start="' + rt(fr(o.in, fps), fps) + '" duration="' + rt(len, fps) +
        '" name="' + xmlEsc('B-roll ' + (n + 1)) + '" format="f' + idx[o.path] + '"' + (sound ? '' : ' srcEnable="video"') + ' tcFormat="NDF">', '            <adjust-conform type="fit"/>'];
      p.push('            <adjust-transform position="' + a.px + ' ' + a.py + '" scale="' + a.sx + ' ' + a.sy + '" anchor="0 0"/>');
      if (o.alpha < 0.999) p.push('            <adjust-blend amount="' + r4(o.alpha) + '"/>');
      // DaVinci 21 brings the sound in all the same (srcEnable is not kept): silent = -96 dB
      if (o.audio !== false && (!sound || Math.abs(o.volume - 1) > 0.01)) p.push('            <adjust-volume amount="' + (sound ? (20 * Math.log10(o.volume)).toFixed(1) : '-96') + 'dB"/>');
      p.push('          </asset-clip>');
      tie(at, p.join('\n'));
    });
    const mLanes = [];
    (plan.mus || []).forEach((o, n) => {
      const at = fr(o.at, fps), len = Math.max(1, fr(o.len, fps));
      let ln = 0;
      while ((mLanes[ln] || []).some((q) => at < q[1] && at + len > q[0])) ln++;
      (mLanes[ln] = mLanes[ln] || []).push([at, at + len]);
      const db = o.gain > 0.0001 ? (20 * Math.log10(o.gain)).toFixed(1) : '-96';
      const fade = (o.fadeIn > 0 || o.fadeOut > 0) ? ['              <param name="amount">',
        o.fadeIn > 0 ? '                <fadeIn type="easeIn" duration="' + rt(Math.max(1, fr(o.fadeIn, fps)), fps) + '"/>' : '',
        o.fadeOut > 0 ? '                <fadeOut type="easeOut" duration="' + rt(Math.max(1, fr(o.fadeOut, fps)), fps) + '"/>' : '',
        '              </param>'].filter(Boolean) : [];
      tie(at, ['          <asset-clip ref="a' + idx[o.path] + '" lane="' + (-1 - ln) + '" offset="@OFF@" start="' + rt(fr(o.in, fps), fps) + '" duration="' + rt(len, fps) +
        '" name="' + xmlEsc('Music ' + (n + 1)) + '" tcFormat="NDF">',
        fade.length ? '            <adjust-volume amount="' + db + 'dB">\n' + fade.join('\n') + '\n            </adjust-volume>' : '            <adjust-volume amount="' + db + 'dB"/>',
        '          </asset-clip>'].join('\n'));
    });
    // 1.95.50: the titles - each line a DaVinci Text title (editable there),
    // above the pictures. Measured in DaVinci 21: Size = the Studio's em of
    // the frame HEIGHT x 1210 (9:16 and 16:9 alike), position in % of the
    // frame height, an outline of w = 2 x outline/em x Size looks like the MP4's
    // on 9:16. 1.95.53: DaVinci draws the outline in frame pixels, centred on
    // the letter's edge, so on a 1080-high frame (1:1, 16:9; letters ~68 px
    // against ~120 px on 9:16) that width covered the letters: a 1:1 title
    // came in black at 11 and at 6, white with a thin edge at 3 (= what 9:16
    // gets at 6). So the outline keeps the 9:16 number (2 x outline/em x Size =
    // outline x 2420 / H) but never more than outline x em / 100 (em in frame
    // px), the share that left the 1:1 letters white; 9:16 is unchanged
    const top = ovs.reduce((m, o) => Math.max(m, 1 + o.lane), 0);
    const tLanes = [];
    titles.forEach((ti, n) => {
      const at = fr(ti.at, fps), len = Math.max(1, fr(ti.len, fps));
      let ln = 0;
      while ((tLanes[ln] || []).some((q) => at < q[1] && at + len > q[0])) ln++;
      (tLanes[ln] = tLanes[ln] || []).push([at, at + len]);
      const f = dvFont(ti.font), size = Math.round(ti.em / H * 1210 * 10) / 10;
      const col = (hex) => rgb(hex).map((v) => r4(v)).join(' ') + ' 1';
      const stroke = ti.ow > 0 ? ' strokeColor="' + col(ti.oc || '#000000') + '" strokeWidth="' + Math.max(1, Math.min(20, Math.round(ti.ow * Math.min(2 * size / ti.em, ti.em / 100)))) + '"' : '';
      tie(at, ['          <title ref="e0" lane="' + (top + 1 + ln) + '" offset="@OFF@" start="0s" duration="' + rt(len, fps) + '" name="' + xmlEsc('Amharic title ' + (n + 1)) + '">',
        '            <text><text-style ref="ts' + n + '">' + xmlEsc(String(ti.text).trim()) + '</text-style></text>',
        '            <text-style-def id="ts' + n + '"><text-style font="' + xmlEsc(f[0]) + '" fontSize="' + size + '" fontFace="' + f[1] + '" fontColor="' + col(ti.color || '#FFFFFF') + '"' + stroke + ' alignment="center"/></text-style-def>',
        '            <adjust-transform position="' + r4((ti.cx - W / 2) / H * 100) + ' ' + r4((H / 2 - ti.cy) / H * 100) + '" scale="1 1" anchor="0 0"/>',
        '          </title>'].join('\n'));
    });
    kids.forEach((k, i) => {
      if (!k.length) return;
      const s = spine[i], end = s.lastIndexOf('\n        </');
      spine[i] = s.slice(0, end) + '\n' + k.join('\n') + s.slice(end);
    });
    for (let i = 0; i < spine.length; i++) spine[i] = spine[i].replace(/(<gap [^>]*)>\n        <\/gap>/, '$1/>');
    const xml = ['<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE fcpxml>', '<fcpxml version="1.9">', '  <resources>', res.join('\n'), '  </resources>',
      '  <library>', '    <event name="Amharic Captions">', '      <project name="' + xmlEsc(name) + '">',
      '        <sequence format="r0" duration="' + rt(t, fps) + '" tcStart="0s" tcFormat="NDF">', '          <spine>',
      spine.join('\n'), '          </spine>', '        </sequence>', '      </project>', '    </event>', '  </library>', '</fcpxml>', ''].join('\n');
    return { xml, sig, len: t, clips: sig.length };
  }
  // a short mark of one edit (its timeline's name changes when the edit does)
  function editMark(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return ((h >>> 0) % 1679616).toString(36).padStart(4, '0');
  }

  // an empty timeline file for each camera rate DaVinci refuses from a script
  // (amh_davinci.lua exactTimeline): [file name, text]
  function rateFiles() {
    return [24, 30, 60].map((n) => {
      const one = '1001/' + n * 1000 + 's';
      return ['rate-' + Math.round(n * 1e6 / 1001) + '.fcpxml', '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.9"><resources><format id="r0" frameDuration="' + one +
        '" width="1920" height="1080"/></resources><library><event name="Amharic Captions"><project name="rate"><sequence format="r0" duration="' + one +
        '" tcStart="0s" tcFormat="NDF"><spine><gap name="Gap" offset="0s" start="0s" duration="' + one + '"/></spine></sequence></project></event></library></fcpxml>\n'];
    });
  }

  // ── the edit that is open in DaVinci (studio_dvlink.js, amh_dvlink.lua) ──
  // a message: lines of key<TAB>value, whole only when it has its "end"
  function linkRead(text) {
    const o = {};
    String(text || '').split(/\r?\n/).forEach((l) => { const i = l.indexOf('\t'); if (i > 0) o[l.slice(0, i)] = l.slice(i + 1); });
    if (!o.end) return null;
    delete o.end;
    return o;
  }
  const linkText = (o) => Object.keys(o).map((k) => k + '\t' + String(o[k]).replace(/[\r\n\t]/g, ' ')).join('\n') + '\nend\t1\n';
  // the sound pieces of the edit: [first frame, last frame, which file]
  function linkCuts(m) {
    const out = [];
    for (let i = 1; m['cuts' + i]; i++) m['cuts' + i].split(' ').forEach((p) => { const q = p.split('-').map(Number); if (q.length === 3 && q[1] > q[0]) out.push(q); });
    return out;
  }
  // DaVinci says 29.97 and means 30000 / 1001
  function linkFps(v) { const f = parseFloat(v) || 24, n = Math.round(f); return Math.abs(f - n) > 0.005 ? n * 1000 / 1001 : n; }
  const linkCues = (cues) => (cues || []).filter((c) => c.end > c.start && plain(c.text)).map((c) => [c.start, c.end, plain(c.text)]);
  const linkName = (s) => String(s || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).replace(/[. ]+$/, '') || 'DaVinci';

  // the installed script = ours with the captions written into it (no dofile in the free 21.1.2)
  function withData(src, data) {
    const line = 'local DATA = function()\n' + data + '\nend';
    const re = /^local DATA = nil\b.*$/m;
    if (!re.test(src)) throw new Error('amh_davinci.lua: no DATA line');
    return src.replace(re, () => line);   // a function: a $ in a caption stays a $
  }

  // where DaVinci Resolve looks for Workspace → Scripts → (Utility) scripts
  function scriptsDir(platform, env, home, join) {
    env = env || {};
    if (platform === 'win32') {
      return env.APPDATA ? join(env.APPDATA, 'Blackmagic Design', 'DaVinci Resolve', 'Support', 'Fusion', 'Scripts', 'Utility') : '';
    }
    if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Blackmagic Design', 'DaVinci Resolve', 'Fusion', 'Scripts', 'Utility');
    return join(home, '.local', 'share', 'DaVinciResolve', 'Fusion', 'Scripts', 'Utility');
  }
  // DaVinci's own settings folder: there = DaVinci is (or was) installed
  function resolveHome(platform, env, home, join) {
    env = env || {};
    if (platform === 'win32') return env.APPDATA ? join(env.APPDATA, 'Blackmagic Design', 'DaVinci Resolve') : '';
    if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Blackmagic Design', 'DaVinci Resolve');
    return join(home, '.local', 'share', 'DaVinciResolve');
  }

  const SCRIPT_NAME = 'Amharic Captions.lua';
  const api = { PRO, FONTS, STYLE_SIZE, DV_PER, luaStr, rgb, plain, srt, lookFor, dataLua, editXml, rateFiles, linkRead, linkText, linkCuts, linkFps, linkCues, linkName, dvFont, editMark, dvPlace, dvBox, fileUrl, withData, scriptsDir, resolveHome, SCRIPT_NAME };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AmhDaVinci = api;
})(typeof window !== 'undefined' ? window : this);
