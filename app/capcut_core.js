/*
 * capcut_core.js — Amharic Captions Studio (1.35.0): styled captions as real,
 * editable text layers in a CapCut (desktop) project. Pure: no DOM, no files —
 * studio_capcut.js reads and writes the project. Requireable from Node for
 * tools/test/test_capcut.js; window.AmhCapCut in the app.
 *
 * A CapCut project (com.lveditor.draft/<name>/draft_content.json, plain JSON
 * in CapCut 9.x) gets ONE new text track: one "subtitle" text per caption,
 * timed where the video sits on CapCut's own timeline (it may be trimmed or
 * moved there). Font, size, colours, outline, box and height come from the
 * chosen style; ★ words and numbers keep their highlight colour. Nothing
 * else in the project changes. TEMPLATE = CapCut's own fields and defaults
 * for one caption (from a CapCut 9.x project, text and paths removed).
 */
'use strict';
(function (root) {
  const TEMPLATE = {"capcut_version": "183.0.0", "text": {"recognize_task_id": "", "id": "", "name": "", "recognize_text": "", "recognize_model": "", "punc_model": "", "type": "subtitle", "content": "", "base_content": "", "words": {"start_time": [], "end_time": [], "text": []}, "current_words": {"start_time": [], "end_time": [], "text": []}, "global_alpha": 1.0, "combo_info": {"text_templates": []}, "caption_template_info": {"resource_id": "", "third_resource_id": "", "resource_name": "", "category_id": "", "category_name": "", "effect_id": "", "request_id": "", "path": "", "is_new": false, "source_platform": 0}, "layer_weight": 1, "letter_spacing": 0.0, "text_curve": null, "text_loop_on_path": false, "offset_on_path": 0.0, "enable_path_typesetting": false, "text_exceeds_path_process_type": 0, "text_typesetting_paths": null, "text_typesetting_paths_file": "", "text_typesetting_path_index": 0, "line_spacing": 0.02, "has_shadow": false, "shadow_color": "", "shadow_alpha": 0.9, "shadow_smoothing": 0.45, "shadow_distance": 5.0, "shadow_point": {"x": 0.6363961030678928, "y": -0.6363961030678928}, "shadow_angle": -45.0, "shadow_thickness_projection_enable": false, "shadow_thickness_projection_angle": 0.0, "shadow_thickness_projection_distance": 0.0, "border_alpha": 1.0, "border_color": "", "border_width": 0.08, "border_mode": 0, "style_name": "", "text_color": "#FFFFFF", "text_alpha": 1.0, "font_name": "", "font_title": "none", "font_size": 10.0, "font_path": "", "font_id": "", "font_resource_id": "", "initial_scale": 1.0, "font_url": "", "typesetting": 0, "alignment": 1, "line_feed": 1, "use_effect_default_color": true, "is_rich_text": false, "shape_clip_x": false, "shape_clip_y": false, "ktv_color": "", "text_to_audio_ids": [], "bold_width": 0.0, "italic_degree": 0, "underline": false, "underline_width": 0.05, "underline_offset": 0.22, "sub_type": 0, "check_flag": 7, "text_size": 30, "font_category_name": "", "font_source_platform": 0, "font_third_resource_id": "", "font_category_id": "", "add_type": 1, "operation_type": 0, "recognize_type": 0, "fonts": [], "background_color": "", "background_alpha": 1.0, "background_style": 0, "background_round_radius": 0.0, "background_width": 0.14, "background_height": 0.14, "background_vertical_offset": 0.0, "background_horizontal_offset": 0.0, "background_fill": "", "single_char_bg_enable": false, "single_char_bg_color": "", "single_char_bg_alpha": 1.0, "single_char_bg_round_radius": 0.3, "single_char_bg_width": 0.0, "single_char_bg_height": 0.0, "single_char_bg_vertical_offset": 0.0, "single_char_bg_horizontal_offset": 0.0, "font_team_id": "", "tts_auto_update": false, "text_preset_resource_id": "", "group_id": "", "preset_id": "", "preset_name": "", "preset_category": "", "preset_category_id": "", "preset_index": 0, "preset_has_set_alignment": false, "force_apply_line_max_width": false, "language": "en-US", "relevance_segment": [], "original_size": [], "fixed_width": -1.0, "fixed_height": -1.0, "autoAdaptCanvasEnabled": false, "line_max_width": 0.82, "oneline_cutoff": false, "cutoff_postfix": "", "subtitle_template_original_fontsize": 0.0, "subtitle_keywords": {"range": []}, "inner_padding": -1.0, "multi_language_current": "none", "source_from": "", "is_lyric_effect": false, "lyric_group_id": "", "lyrics_template": {"resource_id": "", "resource_name": "", "panel": "", "effect_id": "", "path": "", "category_id": "", "category_name": "", "request_id": ""}, "is_batch_replace": false, "is_words_linear": false, "ssml_content": "", "subtitle_keywords_config": null, "sub_template_id": -1, "translate_original_text": ""}, "segment": {"id": "", "source_timerange": null, "target_timerange": {"start": 0, "duration": 0}, "render_timerange": {"start": 0, "duration": 0}, "desc": "", "state": 0, "speed": 1.0, "is_loop": false, "is_tone_modify": false, "reverse": false, "intensifies_audio": false, "cartoon": false, "volume": 1.0, "last_nonzero_volume": 1.0, "clip": {"scale": {"x": 1.0, "y": 1.0}, "rotation": 0.0, "transform": {"x": 0.0, "y": -0.56}, "flip": {"vertical": false, "horizontal": false}, "alpha": 1.0}, "uniform_scale": {"on": true, "value": 1.0}, "material_id": "", "extra_material_refs": [], "render_index": 14000, "keyframe_refs": [], "enable_lut": false, "enable_adjust": false, "enable_hsl": false, "visible": true, "group_id": "", "enable_color_curves": true, "enable_hsl_curves": true, "track_render_index": 2, "hdr_settings": null, "enable_color_wheels": true, "track_attribute": 0, "is_placeholder": false, "template_id": "", "enable_smart_color_adjust": false, "template_scene": "default", "common_keyframes": [], "caption_info": null, "responsive_layout": {"enable": false, "target_follow": "", "size_layout": 0, "horizontal_pos_layout": 0, "vertical_pos_layout": 0}, "enable_color_match_adjust": false, "enable_color_correct_adjust": false, "enable_adjust_mask": false, "raw_segment_id": "", "lyric_keyframes": null, "enable_video_mask": true, "digital_human_template_group_id": "", "color_correct_alg_result": "", "source": "segmentsourcenormal", "enable_mask_stroke": false, "enable_mask_shadow": false, "enable_color_adjust_pro": false, "segment_color_tag": ""}, "animation": {"id": "", "type": "sticker_animation", "animations": [], "multi_language_current": "none"}, "track": {"id": "", "type": "text", "flag": 1, "attribute": 0, "name": "", "is_default_name": true}};
  const US = 1e6;                                   // CapCut times are microseconds
  const NAME = 'Amharic Captions';                  // our track's name (found again to replace it)
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
  function uuid(rand) {
    const r = rand || Math.random;
    const h = (n) => Array.from({ length: n }, () => '0123456789ABCDEF'[Math.floor(r() * 16)]).join('');
    return h(8) + '-' + h(4) + '-4' + h(3).toLowerCase() + '-' + h(4) + '-' + h(12);
  }
  // '#RRGGBB' -> [r, g, b] 0-1
  function rgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return [1, 1, 1];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => Math.round(x / 255 * 1000) / 1000);
  }

  // Where a video file is on the project's timeline: every piece of it.
  // [{ src: [a, b] seconds of the file, at: timeline second of a, speed }]
  function placements(draft, videoPath) {
    const want = normPath(videoPath);
    const mats = {};
    ((draft && draft.materials && draft.materials.videos) || []).forEach((v) => { if (normPath(v.path) === want) mats[v.id] = 1; });
    const out = [];
    ((draft && draft.tracks) || []).forEach((t) => {
      if (t.type !== 'video') return;
      (t.segments || []).forEach((s) => {
        if (!mats[s.material_id] || !s.source_timerange || !s.target_timerange) return;
        const a = s.source_timerange.start / US;
        const speed = Number(s.speed) > 0 ? Number(s.speed) : 1;
        out.push({ src: [a, a + s.source_timerange.duration / US], at: s.target_timerange.start / US, speed });
      });
    });
    return out.sort((x, y) => x.at - y.at);
  }
  // a caption (file seconds) -> where it shows on the timeline, or null when
  // that part of the video is not in the project
  function placeCue(pl, start, end) {
    const mid = (start + end) / 2;
    for (const p of pl) {
      if (mid < p.src[0] || mid >= p.src[1]) continue;
      const a = Math.max(start, p.src[0]), b = Math.min(end, p.src[1]);
      const shift = (t) => p.at + (Math.max(p.src[0], Math.min(p.src[1], t)) - p.src[0]) / p.speed;
      return { start: shift(a), end: shift(b), shift };
    }
    return null;
  }

  // the text and its coloured ranges: *word* = the highlight colour (★ and,
  // when the style pops numbers, digits and money)
  const NUM = /^[0-9][0-9.,:%]*$|ብር$|^\$/;
  function styledText(raw, look) {
    const parts = String(raw || '').replace(/~[^~]*~/g, '').replace(/\n/g, ' ').split(/\s+/).filter(Boolean);
    let text = '';
    const ranges = [];
    parts.forEach((w, i) => {
      const clean = w.replace(/\*/g, '');
      if (!clean) return;
      const star = /^\*.*\*$/.test(w) || (!!look.popNumbers && NUM.test(clean));
      if (text) text += ' ';
      const a = text.length;
      text += clean;
      if (star) ranges.push([a, text.length]);
    });
    return { text, ranges, words: parts.map((w) => w.replace(/\*/g, '')).filter(Boolean) };
  }
  // The light inside the letters: colours from the top to the bottom of the
  // letters, still CapCut's own text colour (compared inside CapCut 9.6; the
  // colours come from the drawn looks). "RRGGBB" spread evenly, or "RRGGBB@40"
  // = at 40 % of the letters' height. Looks that are plain white stay solid.
  // NEVER more than three colours: a fourth one crashes CapCut 9.6 the moment
  // the caption is drawn (seen every time; 29 looks with three: never).
  const GRAD = {
    klight: 'F1E8CB F0D9A3 DDB158', kcarve: 'EDEFF4 C3C6CF 9A9DAA', kpearl: 'EFE9FB FFF7EC E2EAFB', kember: 'FFFDF8@45 FDE3AE@75 F6A74F',
    kcrystal: 'EEF2FD BAC4E8@50 DDE3F8', krose: 'E5AE9D F6D3C6@45 C58472', kdust: 'FAEBC4 EBCB7F D5A84C',
    kmercury: 'F7FAFD A6B0BE@55 E6EBF1', kmirror: 'FFFFFF 9FABBD@52 F1F4F8', kfrost: 'EEF7FE BCD7EE 8FBBE0',
    ksatin: 'EFDDBB A97F4D@52 DDBF91', klamp: 'FFFEF8 FFEFCB@70 FFDC9C', kaurora: '8FE6F2 F6F1FF@45 D59BFF',
    ktitan: 'FAFAFC 7F8490@55 D6D8DE', ksunrise: 'C3C8E0 F7BFA0@45 FF8A4C', kmoon: 'F6F9FF CCD4E8@45 5166A0',
    kamber: 'E9A541 FFDC98@48 DB8C22', kgarden: 'D9F2C2 86C684@45 24804C', klagoon: 'CFF6F9 6AD2E0@45 1997B1',
    ksapphire: 'A9C4FC 2249DA@48 5E8CF4', kchampagne: 'FDF6E2 EED7A5@50 C99C50', kwindow: 'FFF8EE D2B8B0@50 FFF1E1',
    kvelvet: 'EC6A82 C81F41@38 9E0E2D', kduo: '57B8F8 7158DC@50 F5568F',
    kheat: 'E0327C FFB347@52 F0583A', kiris: 'A6E4F5 FFEFF4@45 7A4DFF', kink: 'FBF7FF 9A6CF5@45 5A2BD6', kpolar: '8F86E8 3CDDB0@52 1F7FC0', kgloss: 'FFF2F8 F7719F@42 D8175B',
    kbeam: '7A3BFF 2E6BFF@50 16C7FF', kjelly: '0FA85C 2FD65B@50 D9FF5A', kstand: 'FFE96B FFB21E@50 FF7A1C', kspin: 'F4F7FF 8F9BB8@62 F4F7FF', kflag: 'FFD9A8 FF3A4A@50 C20D4C',
    kdrop: '1445E8 1FA2FF@50 7CE3FF', krush: 'FFFFFF 3E8FE8@60 E4F0FF', ktwist: 'D6FFF5 23DCC0@50 078C92', kswirl: 'FFD24A FF6A3D@50 FF2D7E', kfan: 'E7A6FF A43BFF@50 5A1FE0',
    kripple: 'FFE6C9 FF7C9C@50 9A35B8', kpour: 'F1FF73 3BD46A@50 04806A', korbit: 'FFF3C6 FFB92E@50 D4620A', kbrake: 'FF8D86 8E0022@66 E8102E', kzip: 'C4D2FF 5468FF@50 2A12C4',
    kfold: 'FFF6B1 FFE21F@48 FF8A00', kslice: 'D6FBFF 12CBEF@50 0646B4', kreel: 'FFE3C8 F08A4B@50 8E2F14', kblock: 'FFB0EE FF2FC6@50 C010C8', kswing: 'F6FFB8 A8E62B@50 3F9414' };
  const GRAD_KEY = { ksilk: 'FFF3D6 FFDFA3 EDB95E', kgold: 'FFF3D6 FFDFA3 EDB95E' };      // the word that matters
  // How that light MOVES (CapCut's own keyframes on the text's colour spread
  // and its angle; seen moving in CapCut 9.6): [how far it slides, how far it
  // turns in degrees, seconds for once there and back]. Never keyframes on
  // the colours themselves: a colour the editor picks in CapCut would then
  // hold for one moment only.
  const FLOW = [0.20, 45, 3.0], METAL = [0.26, 28, 2.6], WARM = [0.13, 14, 3.4];   // colours that run / metal under a light / a lamp that breathes
  const MOVE = {};
  'kpearl ksatin kaurora kmoon kgarden klagoon kduo kheat kiris kink kpolar kbeam kjelly kflag kdrop ktwist kswirl kfan kripple kpour kzip kreel kswing'.split(' ').forEach((k) => { MOVE[k] = FLOW; });
  'klight kcarve kcrystal krose kdust kmercury kmirror kfrost ktitan ksapphire kchampagne kwindow kvelvet kgloss kstand kspin krush korbit kbrake kfold kslice kblock ksilk kgold'.split(' ').forEach((k) => { MOVE[k] = METAL; });
  'kember klamp ksunrise kamber'.split(' ').forEach((k) => { MOVE[k] = WARM; });
  function lightKeys(grad, move, dur, rand) {
    if (!grad || !move || !(dur > 0)) return [];
    const g = gradient(grad), step = move[2] / 8, at = [];
    for (let t = 0; t < dur - 0.05; t += step) at.push(t);
    at.push(dur);
    const r3 = (v) => Math.round(v * 1000) / 1000, turn = (t) => 2 * Math.PI * t / move[2];
    return [kfEntry('KFTypeTextGradientPercent', at.map((t) => [t, g.percent.map((p) => r3(Math.min(0.99, Math.max(0.01, p - move[0] * Math.cos(turn(t))))))]), rand),
      kfEntry('KFTypeTextGradientAngle', at.map((t) => [t, r3(g.angle + move[1] * Math.sin(turn(t)))]), rand)];
  }
  // CapCut spreads the colours over its text box; the letters stand from 22 %
  // to 77 % of it (measured on Noto Sans Ethiopic in 9.6)
  // Only a CapCut this was seen to work in: 9.6 and newer on Windows
  function canGradient(versions) {
    const v = (versions || []).map((x) => /^(\d+)\.(\d+)\./.exec(x)).filter(Boolean).map((m) => m[1] * 1000 + Number(m[2]));
    return !!v.length && Math.max.apply(null, v) >= 9006;
  }
  function gradient(spec) {
    const c = spec.split(' ').slice(0, 3).map((x) => x.split('@'));
    return { num: c.length, alpha: c.map(() => 1), angle: 90, mode: 0, style: 0, color: c.map((x) => rgb('#' + x[0])),
      percent: c.map((x, i) => Math.round((0.22 + 0.55 * (x[1] ? x[1] / 100 : i / (c.length - 1))) * 1000) / 1000) };
  }
  function styleEntry(look, color, a, b, font, grad) {
    const st = { fill: { alpha: 1.0, content: grad ? { render_type: 'gradient', solid: { alpha: 1.0, color: rgb(color) }, gradient: gradient(grad) }
      : { render_type: 'solid', solid: { alpha: 1.0, color: rgb(color) } } },
      font: { id: '', path: font || look.fontPath || '' }, range: [a, b], size: look.fontSize };
    if (look.stroke) st.strokes = [{ alpha: 1.0, content: { render_type: 'solid', solid: { alpha: 1.0, color: rgb(look.stroke) } }, width: look.strokeWidth }];
    if (look.shadow) st.shadows = [{ alpha: look.shadow.alpha, angle: -90, diffuse: look.shadow.diffuse, distance: look.shadow.distance,
      content: { render_type: 'solid', solid: { color: [0, 0, 0] } } }];
    if (look.bold) st.bold = true;
    return st;
  }
  function contentOf(t, look) {
    const styles = [];
    let at = 0;
    t.ranges.forEach(([a, b]) => {
      if (a > at) styles.push(styleEntry(look, look.color, at, a, '', look.grad));
      styles.push(styleEntry(look, look.highlight || look.color, a, b, look.hlFont, look.hlGrad));
      at = b;
    });
    if (at < t.text.length || !styles.length) styles.push(styleEntry(look, look.color, at, t.text.length, '', look.grad));
    return JSON.stringify({ styles, text: t.text });
  }
  // CapCut's per-word timing (ms from the caption's start; spaces are words too)
  function wordTimes(t, cue, place) {
    const o = { start_time: [], end_time: [], text: [] };
    const wt = Array.isArray(cue.wt) && cue.wt.length === t.words.length ? cue.wt : null;
    if (!wt) return o;
    const ms = (x) => Math.max(0, Math.round((place.shift(x) - place.start) * 1000));
    t.words.forEach((w, i) => {
      if (i) { o.start_time.push(ms(wt[i - 1][1])); o.end_time.push(ms(wt[i][0])); o.text.push(' '); }
      o.start_time.push(ms(wt[i][0])); o.end_time.push(ms(wt[i][1])); o.text.push(w);
    });
    return o;
  }

  // The look in CapCut terms. o = the Studio's styleOpts; style = its id;
  // bottom = where the style puts the caption's bottom edge (0 top - 1 bottom)
  // unless the editor dragged it (o.y). CapCut's transform.y is the text's
  // centre: +1 top, 0 middle, -1 bottom.
  const STYLE_HL = { karaoke: '#FFE500', fill: '#FFE500', highlight: '#FFE500', bold: '#39FF14', glide: '#8A5CFF',
    spotlight: '#FFE500', bounce: '#FFE500', word: '#FFE500', neon: '#00E5FF', retro: '#FFB000', habesha: '#FFD60A' };
  // 1.95.47: each style's letter size in the Studio's MP4 (of the frame
  // height: tall, wide - amh_styles.build) and what that is in CapCut's own
  // size, measured in CapCut 9.6: size 23 on 1080x1920 and 6.4 on 1920x1080
  // draw the Bold caption as wide as the MP4 does (it was 9 / 7: a 9:16
  // caption came in at 40% of its size)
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
    prooneword: [0.0975, 0.114], protv: [0.0583, 0.063], procinema: [0.0557, 0.0593], progold: [0.0667, 0.0806],
    kvoice: [0.0922, 0.1111], ksilk: [0.0922, 0.1111], kgold: [0.0896, 0.1083], kglide: [0.0844, 0.1019], klight: [0.0884, 0.1062], kpen: [0.0884, 0.1062],
    kcarve: [0.0884, 0.1062], kglass: [0.0884, 0.1062], kpearl: [0.0884, 0.1062], kember: [0.0884, 0.1062],
    kcrystal: [0.0884, 0.1062], krose: [0.0884, 0.1062], kmended: [0.0884, 0.1062], kdust: [0.0884, 0.1062], kmercury: [0.0884, 0.1062], kmirror: [0.0884, 0.1062], kfrost: [0.0884, 0.1062], ksmoke: [0.0884, 0.1062], ksatin: [0.0884, 0.1062], klamp: [0.0884, 0.1062], kaurora: [0.0884, 0.1062], ktitan: [0.0884, 0.1062], ksunrise: [0.0884, 0.1062], kmoon: [0.0884, 0.1062], kamber: [0.0884, 0.1062], kgarden: [0.0884, 0.1062], kprism: [0.0884, 0.1062], klagoon: [0.0884, 0.1062], ksapphire: [0.0884, 0.1062], kchampagne: [0.0884, 0.1062], kwindow: [0.0884, 0.1062], kvelvet: [0.0884, 0.1062], kduo: [0.0884, 0.1062], kheat: [0.0884, 0.1062], kiris: [0.0884, 0.1062], kink: [0.0884, 0.1062], kpolar: [0.0884, 0.1062], kgloss: [0.0884, 0.1062], kbeam: [0.0884, 0.1062], kjelly: [0.0884, 0.1062], kstand: [0.0884, 0.1062], kspin: [0.0884, 0.1062], kflag: [0.0884, 0.1062], kdrop: [0.0884, 0.1062], krush: [0.0884, 0.1062], ktwist: [0.0884, 0.1062], kswirl: [0.0884, 0.1062], kfan: [0.0884, 0.1062], kripple: [0.0884, 0.1062], kpour: [0.0884, 0.1062], korbit: [0.0884, 0.1062], kbrake: [0.0884, 0.1062], kzip: [0.0884, 0.1062], kfold: [0.0884, 0.1062], kslice: [0.0884, 0.1062], kreel: [0.0884, 0.1062], kblock: [0.0884, 0.1062], kswing: [0.0884, 0.1062], kboard: [0.0832, 0.1002], kretro: [0.0910, 0.1092], kpunch: [0.0858, 0.1032], kdots: [0.0988, 0.1188], klines: [0.1014, 0.1218], kkeys: [0.0806, 0.0966], kglitch: [0.1014, 0.1218], ksketch: [0.1001, 0.1200], kstitch: [0.0975, 0.1170], kpixel: [0.1027, 0.1230], keclipse: [0.0988, 0.1188], kstretch: [0.1014, 0.1218], kfilament: [0.1027, 0.1230], kdunes: [0.1040, 0.1248], kcollage: [0.0845, 0.1014],
    glide: [0.0729, 0.0657], spotlight: [0.0703, 0.062], bounce: [0.0729, 0.0657], karaoke: [0.0651, 0.0602],
    fill: [0.0651, 0.0602], highlight: [0.0729, 0.0657], bold: [0.0755, 0.0676], podcast: [0.0521, 0.05], reveal: [0.0651, 0.0602],
    typewriter: [0.0599, 0.0556], pop: [0.0938, 0.0852], word: [0.1104, 0.0954], impact: [0.0911, 0.0824], neon: [0.0703, 0.0639],
    retro: [0.0781, 0.0704], habesha: [0.0781, 0.0704], cinema: [0.0521, 0.0444], clean: [0.0599, 0.05] };
  const CC_PER = [23 / 0.0755, 6.4 / 0.0676];
  // 1.95.53: the MP4 sizes a caption by the frame's HEIGHT, CapCut by its
  // WIDTH, so the size follows height / width (hw). CC_PER was measured at
  // 9:16 and 16:9; a square sent the 16:9 number and came in at 0.11 of the
  // frame against the MP4's 0.19, and 4:5 would have come in 40% too big.
  // No hw: the old 9:16 / 16:9 numbers.
  function ccSize(style, portrait, k, hw) {
    const f = (STYLE_SIZE[style] || [0.07, 0.064])[portrait ? 0 : 1];
    const shape = hw > 0 ? hw / (portrait ? 16 / 9 : 9 / 16) : 1;
    return Math.round(f * CC_PER[portrait ? 0 : 1] * k * shape * 10) / 10;
  }
  function lookFor(style, o, fontPath, portrait, bottom, hw) {
    o = o || {};
    const pro = PRO[style] || {}, box = !!(o.box || pro.box);
    const k = typeof o.size === 'number' ? o.size : ({ s: 0.8, m: 1, l: 1.2, xl: 1.45 }[o.size] || 1);
    const lineH = (STYLE_SIZE[style] || [0.07, 0.064])[portrait ? 0 : 1] * 1.25 * k;     // one line, of the frame height (1.95.47: the style's own)
    const yb = typeof o.y === 'number' ? o.y : (typeof bottom === 'number' ? bottom : (portrait ? 0.76 : 0.9));
    const centre = Math.max(0.03, Math.min(0.97, yb - lineH / 2));
    return {
      fontPath: fontPath || '', fontSize: ccSize(style, portrait, k, hw),
      color: o.text || pro.text || '#FFFFFF', highlight: o.color || pro.hl || STYLE_HL[style] || '#FFE500',
      // 1.95.101 (compared inside CapCut 9.6): a Pro look has the MP4's soft shadow,
      // no hard edge - unless the editor asked for an outline in Customize
      stroke: box || (PRO[style] && !(o.outline > 0)) ? '' : o.outline_col || pro.edge || '#000000',
      strokeWidth: PRO[style] ? Math.max(0.02, Math.min(0.2, Math.round((o.outline || 0) * 270) / 100)) : 0.08, box,
      shadow: PRO[style] && !box && o.shadow !== 0 ? { alpha: 0.6, distance: 4, diffuse: 0.035 } : null,
      boxColor: o.box_col || pro.box || '#000000', boxA: o.box_a || pro.boxA || 0.6,
      bold: !PRO[style],        // a Pro look's weight is its own font file, never made bolder
      // a colour of the person's own is that colour
      move: MOVE[style], grad: !o.light || o.text ? '' : GRAD[style] || '', hlGrad: !o.light || o.color ? '' : GRAD_KEY[style] || '',
      popNumbers: o.emph !== 'off', y: Math.round((1 - 2 * centre) * 1000) / 1000, lines: Number(o.lines) === 2 ? 2 : 1,
      room: lineRoom(ccSize(style, portrait, k, hw), hw > 0 ? hw : (portrait ? 16 / 9 : 9 / 16), fitOf(fontPath)),
      em: fontEm(fontPath),
      // Key word: the word that matters is gold AND in the serif, as in the MP4
      hlFont: style === 'kgold' && /NotoSansEthiopic-SemiBold\.ttf$/i.test(fontPath || '') ? String(fontPath).replace(/NotoSansEthiopic-SemiBold\.ttf$/i, 'NotoSerifEthiopic-Black.ttf') : '',
    };
  }
  // CapCut's own settings file (Config/globalSetting, Qt ini): the folder the
  // person chose for the projects. Qt writes \\ for \ and \x1230 for a letter
  function customDrafts(ini) {
    const m = /^currentCustomDraftPath=(.*)$/m.exec(String(ini || ''));
    if (!m) return '';
    return m[1].trim().replace(/^"|"$/g, '').replace(/\\(\\|"|x([0-9a-fA-F]{1,4}))/g, (a, c, h) => (h ? String.fromCharCode(parseInt(h, 16)) : c));
  }
  // two balanced lines (1.50): the space nearest the middle becomes a line
  // break — one character for one, so every ★ range stays where it is
  function twoLines(text) {
    const t = String(text || '');
    let best = -1;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === ' ' && (best < 0 || Math.abs(t.length - 1 - 2 * i) < Math.abs(t.length - 1 - 2 * best))) best = i;
    }
    return best < 0 ? t : t.slice(0, best) + '\n' + t.slice(best + 1);
  }
  // 1.95.69: CapCut wraps Amharic LETTER by letter ("ሶስት ል / ጆች"), so the
  // Studio breaks every caption itself, at spaces, before CapCut has to.
  // How much fits on one line, in em (letter widths of the font):
  // line_max_width (0.82 of the frame) x LINE_K / size. LINE_K = CapCut's
  // size per em / frame width (ccTitleSize, measured in CapCut 9.6) - the
  // owner's live test agrees: Noto Sans Ethiopic Bold at 23 on 9:16 broke
  // its lines after 7.75 em and before 7.98 em (217 x 0.82 / 23 = 7.74).
  // fit keeps a margin: 0.97 for Noto Sans Ethiopic Bold (its own letter
  // widths, below), 0.88 for other fonts (measured through Noto's letters).
  const LINE_MAX = 0.82;
  function lineRoom(size, hw, fit) {
    if (!(size > 0)) return 0;
    const k = hw > 1.2 ? 217 : hw < 1 / 1.2 ? 228 : 215;
    return Math.round((fit || 0.88) * LINE_MAX * k / size * 100) / 100;
  }
  // Each letter's width in em: NotoSansEthiopic-Bold (the Studio's sans,
  // fontTools, from the font file), U+1200-U+137F in steps of 0.025 em.
  // A letter's width differs by up to 30 % from the average (ጣፋጭ vs ነገር).
  const B64 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
  const ETH_W = 'QUNNPUYcQTWQYTcUWccWfWWcgmgeieeeafaadeaaMPORPMRRQUVQXQQSQVVQXRQSSSSRSSSSYSdSSdSSSSSSSVRSXSdSSdSSQUUQXVQSQVVPXTPSPPPQQPPPQQQQQUSPNSSOUPWWZSXRUXSSIMMMMOSPOUTOSPTPOTUOXQOTRVVRZRRUfSbTYbSSYccYfYXSmSiafhSSWbUUUcUbNTSOVNNSOTTOWTORZZZZbaZZLMRMTUSWPbbWWVTVPbbWWUTVPbbVYTTaPUTPWVPQbSZPWaSSPUTPXWRUhllhpihklmlmunmlPVWOWTPUPVWOWSPUNTMLONNRRRUSYRUSPPPQQPQPQjUSS000WBMGGGOBSNNNNNNNQNLQPQNQPWNNUSSS';
  // each font: [its Amharic letters' average width, its space] in em (letters
  // weighted by how often Amharic uses them); a letter = its Noto width x
  // the font's average / Noto's. Fonts other than Noto Sans keep a wider
  // margin (their letters follow Noto's within about 10 %).
  const FONT_EM = { 'notosansethiopic-bold.ttf': [0.715, 0.26], 'notosansethiopic-regular.ttf': [0.662, 0.26],
    'notosansethiopic-light.ttf': [0.648, 0.26], 'notosansethiopic-medium.ttf': [0.678, 0.26], 'notosansethiopic-semibold.ttf': [0.655, 0.232], 'notosansethiopic-black.ttf': [0.752, 0.26],
    'notosansethiopic-condensedbold.ttf': [0.598, 0.179], 'notosansethiopic-condensedblack.ttf': [0.624, 0.176],
    'notoserifethiopic-bold.ttf': [0.752, 0.26], 'notoserifethiopic-regular.ttf': [0.693, 0.26], 'notoserifethiopic-light.ttf': [0.661, 0.26],
    'notoserifethiopic-medium.ttf': [0.709, 0.26], 'notoserifethiopic-black.ttf': [0.794, 0.26], 'notoserifethiopic-condensedbold.ttf': [0.633, 0.227],
    'menbere-bold.ttf': [0.861, 0.275], 'menbere-regular.ttf': [0.82, 0.275], 'menbere-thin.ttf': [0.783, 0.275], 'menbere-light.ttf': [0.808, 0.275],
    'menbere-medium.ttf': [0.834, 0.275], 'abyssinicasil-regular.ttf': [0.682, 0.45], 'yebse.ttf': [0.66, 0.399], 'washrab.ttf': [0.691, 0.272],
    'agbalumo-regular.ttf': [0.771, 0.18], 'tint.ttf': [0.756, 0.289], 'fantuwua.ttf': [0.643, 0.272], 'jiret.ttf': [0.565, 0.28],
    'hiburmono-regular.ttf': [0.6, 0.6], 'yigezubisratgothic.ttf': [0.612, 0.279] };
  const EM_OTHER = [0.8, 0.3];             // the editor's own font: a wide guess, so it breaks early rather than inside a word
  // 1.95.101: the Pro looks' fonts, measured with 700 real phrases: the guess is
  // at most 1.9 % short in Noto Sans Black / Medium, 4.8 % in the serifs (0.88
  // broke Bold and Gold on two lines where the MP4 has one). SemiBold (Voice,
  // Silk, Key word, Card) was missing: 1335 phrases, at most 2.5 % short
  const fitOf = (fontPath) => {
    const f = String(fontPath || '').split(/[\\/]/).pop().toLowerCase();
    return !f || f === 'notosansethiopic-bold.ttf' ? 0.97 : /^notosansethiopic-(black|medium|semibold)\.ttf$/.test(f) ? 0.95
      : /^notoserifethiopic-(black|medium)\.ttf$/.test(f) ? 0.92 : 0.88;
  };
  function fontEm(fontPath) {
    return FONT_EM[String(fontPath || '').split(/[\\/]/).pop().toLowerCase()] || (fontPath ? EM_OTHER : FONT_EM['notosansethiopic-bold.ttf']);
  }
  function textEm(s, em) {
    const k = em[0] / FONT_EM['notosansethiopic-bold.ttf'][0];
    let w = 0;
    for (const ch of String(s || '')) {
      const c = ch.charCodeAt(0);
      w += ch === ' ' ? em[1] : c >= 0x1200 && c < 0x1380 ? B64.indexOf(ETH_W[c - 0x1200]) * 0.025 * k : c > 32 && c < 127 ? 0.6 : 0.75 * k;
    }
    return w;
  }
  // the caption on as few balanced lines as fit look.room (look.lines = 2:
  // never fewer than two): spaces become line breaks - one character for
  // one, so every ★ range stays where it is. A single word wider than the
  // room stays whole on its own line.
  function fitLines(text, look) {
    const t = String(text || '').replace(/\n/g, ' ');
    const two = look && look.lines === 2;
    const room = look && look.room, em = (look && look.em) || FONT_EM['notosansethiopic-bold.ttf'];
    if (!(room > 0)) return two ? twoLines(t) : t;
    if (!two && textEm(t, em) <= room) return t;
    if (two) { const tl = twoLines(t); if (tl.split('\n').every((l) => textEm(l, em) <= room)) return tl; }
    const words = t.split(' ');
    const ws = words.map((w) => textEm(w, em));
    const span = (a, b) => { let x = em[1] * (b - a - 1); for (let i = a; i < b; i++) x += ws[i]; return x; };
    const W = words.length;
    let pick = null;
    for (let n = two ? 2 : 1; n <= W; n++) {
      // best[k][j]: the smallest widest line for the first j words on k lines
      const best = [], from = [];
      for (let k = 0; k <= n; k++) { best.push(new Array(W + 1).fill(Infinity)); from.push(new Array(W + 1).fill(-1)); }
      best[0][0] = 0;
      for (let k = 1; k <= n; k++) {
        for (let j = k; j <= W; j++) {
          for (let i = k - 1; i < j; i++) {
            if (best[k - 1][i] === Infinity) continue;
            const v = Math.max(best[k - 1][i], span(i, j));
            if (v < best[k][j] - 1e-9) { best[k][j] = v; from[k][j] = i; }
          }
        }
      }
      const cuts = [];
      for (let k = n, j = W; k > 0; k--) { const i = from[k][j]; if (i > 0) cuts.push(i); j = i; }
      pick = cuts;
      if (best[n][W] <= room) break;
    }
    const out = t.split('');
    let at = 0;
    const starts = words.map((w) => { const a = at; at += w.length + 1; return a; });
    (pick || []).forEach((i) => { out[starts[i] - 1] = '\n'; });
    return out.join('');
  }

  // CapCut's own text animations (1.51), put on every caption by the Studio:
  // CapCut fetches the effect by its resource id when the file is not on the
  // PC (owner-tested: a missing path animates too). id = CapCut's resource id.
  const CC_ANIMS = {
    cyan: { id: '7664535055594802453', name: 'Cyan Slide', type: 'in', us: 229800, file: '2924b19ec9232df440d5e31d627934ca', cat: 'ruchang', catName: 'In' },
    // the owner's picks in CapCut 9.6 (1.51)
    showright: { id: '7149113362096329217', name: 'Showing Right', type: 'in', us: 500000, file: '6f8e0a5cd98c44b79f9ec09b0b913059', cat: 'ruchang', catName: 'text' },
    fadein: { id: '7646371244257955092', name: 'Fade In', type: 'in', us: 500000, file: 'e6884981e7717e8d2951063ad1eadbdb', cat: 'ruchang', catName: 'In' },
    retrofocus: { id: '7595221692809497872', name: 'Retro Focus', type: 'in', us: 500000, file: 'e0b49323150bf7e8cc6a72c4cf84f709', cat: 'ruchang', catName: 'text' },
  };
  // one animation entry for a caption `segUs` long (never longer than 60 % of it)
  function ccAnimEntry(key, cacheRoot, segUs) {
    const a = CC_ANIMS[key];
    if (!a) return null;
    return { id: a.id, type: a.type, start: 0, duration: Math.max(1, Math.min(a.us, Math.round(segUs * 0.6))),
      path: String(cacheRoot || '').replace(/\\/g, '/') + '/effect/' + a.id + '/' + a.file, platform: 'all',
      resource_id: a.id, third_resource_id: '0', source_platform: 1, name: a.name, category_id: a.cat,
      category_name: a.catName, panel: '', material_type: 'sticker', anim_adjust_params: null, request_id: '' };
  }

  // ── short captions, as the look shows them ─────────────────────────────────
  // The MP4 shows 3 - 5 words at a time on one line; CapCut got the whole
  // caption, on two or three lines. Each phrase is now ONE CapCut text: its
  // words, font and colours are changed there like any caption. (One text per
  // spoken word looks closer to the MP4 but a word fix then means many clips.)
  // words: amh_styles.TEMPLATES (a test compares them).
  const PHRASE = { kvoice: 3, ksilk: 3, kgold: 3, kglide: 3, klight: 3, kpen: 3, kcarve: 3, kglass: 3, kpearl: 3, kember: 3, kcrystal: 3, krose: 3, kmended: 3, kdust: 3, kmercury: 3, kmirror: 3, kfrost: 3, ksmoke: 3, ksatin: 3, klamp: 3, kaurora: 3, ktitan: 3, ksunrise: 3, kmoon: 3, kamber: 3, kgarden: 3, kprism: 3, klagoon: 3, ksapphire: 3, kchampagne: 3, kwindow: 3, kvelvet: 3, kduo: 3, kheat: 3, kiris: 3, kink: 3, kpolar: 3, kgloss: 3, kbeam: 3, kjelly: 3, kstand: 3, kspin: 3, kflag: 3, kdrop: 3, krush: 3, ktwist: 3, kswirl: 3, kfan: 3, kripple: 3, kpour: 3, korbit: 3, kbrake: 3, kzip: 3, kfold: 3, kslice: 3, kreel: 3, kblock: 3, kswing: 3, kboard: 3, kretro: 3, kpunch: 3, kdots: 3, klines: 3, kkeys: 3, kglitch: 3, ksketch: 3, kstitch: 3, kpixel: 3, keclipse: 3, kstretch: 3, kfilament: 3, kdunes: 3, kcollage: 3, proclean: 4, probold: 3, prohighlight: 3, prokaraoke: 3,
    prooneword: 1, protv: 4, procinema: 5, progold: 3 };
  // the looks whose colour is part of the look: it goes on the phrase's key word
  const KEYED = { kgold: 1, probold: 1, prohighlight: 1, prokaraoke: 1, protv: 1, progold: 1 };
  const SENT_END = /[\u1362\u1367?!]$/;
  const set = (s) => s.split(' ').reduce((o, w) => { o[w] = 1; return o; }, {});
  const K_AFTER = set('ውስጥ ላይ ጋር በኩል በፊት በኋላ ጀምሮ ድረስ ነው ናቸው ነበር ነበረ ነኝ ነን ግን');   // they belong to the word before
  const K_NO_END = set('በ ለ የ ከ ስለ እንደ ወደ በጣም ይህ ይህን ያ ያለ እጅግ ሁሉም አንድ');                // ... and these to the word after
  const K_SMALL = set('እና ግን ነገር ወይም ስለዚህ ደግሞ እንግዲህ ማለት');
  const NUM_TOK = /^(?:እስከ|በ|ከ|የ|ለ)?\d[\d.,:\-]*$/;
  const bare = (w) => String(w).replace(/\*/g, '');
  function keyWord(words) {
    let best = -1, score = 0;
    words.forEach((x, i) => {
      const w = bare(x).replace(/[^\u1200-\u135A\w]/g, '');
      let s = w.length;
      if (K_AFTER[w] || K_NO_END[w] || K_SMALL[w]) s *= 0.3;
      if (i === words.length - 1 && words.length > 2) s *= 0.6;
      if (/\d/.test(w)) s += 50;
      if (s > score) { best = i; score = s; }
    });
    return best;
  }
  // cues -> the same words in short cues that each fit one line of the look.
  // The first starts and the last ends exactly where the caption did.
  function phraseCues(cues, style, look) {
    const max0 = PHRASE[style];
    if (!max0) return cues || [];
    const two = look && look.lines === 2 && max0 > 1;
    const max = two ? max0 * 2 : max0, room = ((look && look.room) || 0) * (two ? 2 : 1), em = (look && look.em) || FONT_EM['notosansethiopic-bold.ttf'];
    const out = [];
    (cues || []).forEach((c) => {
      const ws = String(c.text || '').replace(/~[^~]*~/g, '').split(/\s+/).filter((w) => bare(w));
      const n = ws.length;
      if (!n) return;
      const a = Number(c.start), b = Number(c.end);
      let wt = Array.isArray(c.wt) && c.wt.length === n ? c.wt : null;
      const real = !!wt;
      if (!wt) {                                  // no word times: shared out by the letters
        const len = ws.map((w) => bare(w).length + 1), all = len.reduce((x, y) => x + y, 0);
        let at = a;
        wt = len.map((l) => { const s = at; at += (b - a) * l / all; return [s, at]; });
      }
      const best = [{ c: 0, cut: [] }];
      for (let j = 1; j <= n; j++) {
        for (let i = Math.max(0, j - max - (max > 1 ? 1 : 0)); i < j; i++) {
          const m = j - i;
          if (!best[i]) continue;
          let k = best[i].c + 1 + (m > max ? 3 : 0) + (m === 1 && n > 1 && max > 1 ? 2.2 : 0) + Math.abs(m - max + 0.5) * 0.3;
          if (room > 0 && m > 1) k += 60 * Math.max(0, textEm(ws.slice(i, j).map(bare).join(' '), em) / room - 1) + (textEm(ws.slice(i, j).map(bare).join(' '), em) > room ? 20 : 0);
          for (let q = i; q < j - 1; q++) if (SENT_END.test(bare(ws[q]))) k += 30;       // never past a sentence's end
          if (j < n) {
            const x = bare(ws[j - 1]), y = bare(ws[j]);
            if (max > 1) k += (NUM_TOK.test(x) ? 8 : 0) + (K_NO_END[x] ? 2.5 : 0) + (K_AFTER[y] ? 2.5 : 0);
            k -= Math.min(0.6, Math.max(0, wt[j][0] - wt[j - 1][1]) * 3);
          }
          if (!best[j] || k < best[j].c) best[j] = { c: k, cut: best[i].cut.concat([[i, j]]) };
        }
      }
      const cut = best[n].cut;
      cut.forEach(([i, j], p) => {
        const from = p ? Math.max(a, Math.min(b, wt[i][0])) : a;
        // on screen until the next phrase, unless the speaker stops for long
        const nx = p < cut.length - 1 ? Math.max(a, Math.min(b, wt[j][0])) : b;
        const to = p < cut.length - 1 && nx - wt[j - 1][1] > 0.6 ? Math.min(nx, wt[j - 1][1] + 0.3) : nx;
        const w = ws.slice(i, j);
        if (KEYED[style] && look && look.popNumbers && w.length > 1 && !w.some((x) => /^\*.*\*$/.test(x))) { const q = keyWord(w); if (q >= 0) w[q] = '*' + bare(w[q]) + '*'; }
        const o = Object.assign({}, c, { start: from, end: to, text: w.join(' ') });
        if (real) o.wt = wt.slice(i, j); else delete o.wt;
        out.push(o);
      });
    });
    return out;
  }
  // a single word wider than the line is drawn smaller: CapCut would break it
  // inside the word
  function sized(text, look) {
    if (!(look.room > 0)) return look;
    const w = Math.max.apply(null, String(text).split('\n').map((l) => textEm(l, look.em)));
    return w > look.room ? Object.assign({}, look, { fontSize: Math.floor(look.fontSize * look.room / w * 10) / 10 }) : look;
  }

  // Build the new track (+ its texts and animations) for these captions.
  // cues: [{ start, end, text, wt }] in the video FILE's seconds.
  function buildTrack(draft, videoPath, cues, look0, opts) {
    const rand = opts && opts.rand;
    const pl = placements(draft, videoPath);
    const texts = [], animations = [], segs = [];
    let skipped = 0;
    let order = 14000 + 100 * (((draft && draft.tracks) || []).filter((t) => t.type === 'text').length);
    (cues || []).forEach((c) => {
      const t = styledText(c.text, look0);
      if (!t.text) return;
      t.text = fitLines(t.text, look0);
      const look = sized(t.text, look0);
      const place = placeCue(pl, Number(c.start), Number(c.end));
      if (!place || place.end - place.start < 0.05) { skipped++; return; }
      const mat = clone(TEMPLATE.text), seg = clone(TEMPLATE.segment), an = clone(TEMPLATE.animation);
      mat.id = uuid(rand); an.id = uuid(rand); seg.id = uuid(rand);
      mat.content = contentOf(t, look);
      mat.base_content = mat.content;
      mat.font_path = look.fontPath || '';
      mat.font_size = look.fontSize;
      mat.text_color = look.color;
      mat.words = wordTimes(t, c, place);
      mat.border_color = look.stroke || '';
      mat.border_width = look.stroke ? look.strokeWidth : 0;
      if (look.box) { mat.background_style = 1; mat.background_color = look.boxColor || '#000000'; mat.background_alpha = look.boxA || 0.6; mat.background_round_radius = 0.2; }
      // 1.95.69: CapCut draws a box only when bit 16 is on (the titles found
      // that in 1.95.50); 8 = the outline, as CapCut marks it. Checked in
      // CapCut 9.6: the outline itself comes from the styles' strokes (a
      // caption with 7 drew it too), so before this a box style lost its box.
      mat.check_flag = 7 | (look.stroke ? 8 : 0) | (look.box ? 16 : 0) | (look.shadow ? 32 : 0);
      if (look.shadow) {
        Object.assign(mat, { has_shadow: true, shadow_color: '#000000', shadow_alpha: look.shadow.alpha, shadow_angle: -90,
          shadow_distance: look.shadow.distance, shadow_smoothing: look.shadow.diffuse * 6, shadow_point: { x: 0, y: -1 } });
      }
      seg.material_id = mat.id;
      seg.extra_material_refs = [an.id];
      seg.target_timerange = { start: Math.round(place.start * US), duration: Math.round((place.end - place.start) * US) };
      const ca = look.ccAnim ? ccAnimEntry(look.ccAnim, look.ccCache, seg.target_timerange.duration) : null;
      if (ca) an.animations = [ca];
      seg.clip.transform = { x: 0, y: look.y };
      seg.common_keyframes = lightKeys(look.grad || (t.ranges.length ? look.hlGrad : ''), look.move, place.end - place.start, rand);
      seg.render_index = ++order;
      texts.push(mat); animations.push(an); segs.push(seg);
    });
    const track = Object.assign(clone(TEMPLATE.track), { id: uuid(rand), name: NAME, is_default_name: false, segments: segs });
    return { track, texts, animations, placed: segs.length, skipped, found: pl.length };
  }
  // 1.94.14: CapCut's one text track cannot hold two captions at the same
  // time. Shortening the earlier segment cut its last words off; join the two
  // into ONE caption instead - all the text, both highlight ranges and both
  // word timings stay (a later one that starts inside an earlier one).
  function joinOverlap(prev, x, look) {
    const p = prev.sg.target_timerange, q = x.sg.target_timerange;
    const pEnd = p.start + p.duration, qEnd = q.start + q.duration;
    const at = Math.max(0, q.start - p.start) / 1000;   // µs -> ms
    try {
      const a = JSON.parse(prev.text.content), b = JSON.parse(x.text.content);
      const split = a.text.length + 1;
      a.text = fitLines(a.text + ' ' + b.text, look);
      (b.styles || []).forEach((s) => { if (Array.isArray(s.range)) s.range = [s.range[0] + split, s.range[1] + split]; });
      a.styles = (a.styles || []).concat(b.styles || []);
      const content = JSON.stringify(a);
      prev.text.content = content;
      prev.text.base_content = content;
    } catch (e) {}
    const pw = prev.text.words, xw = x.text.words;
    if (pw && xw && (xw.text || []).length) {
      ['start_time', 'end_time'].forEach((k) => {
        pw[k] = (pw[k] || []).concat((xw[k] || []).map((ms) => Math.round(ms + at)));
      });
      pw.text = (pw.text || []).concat(xw.text);
    }
    p.duration = Math.round(Math.max(pEnd, qEnd) - p.start);
  }
  // A project with several videos (1.36): every video's captions, one track.
  // items: [{ video, cues }] (cues in that file's own seconds). Captions that
  // overlap on the timeline are joined, so no spoken words are lost.
  function buildTrackAll(draft, items, look, opts) {
    const parts = (items || []).map((it) => buildTrack(draft, it.video, it.cues, look, opts));
    if (!parts.length) return buildTrack(draft, '', [], look, opts);
    const all = [];
    parts.forEach((b) => b.track.segments.forEach((sg, i) => all.push({ sg, text: b.texts[i], an: b.animations[i] })));
    all.sort((x, y) => x.sg.target_timerange.start - y.sg.target_timerange.start);
    const kept = [];
    all.forEach((x) => {
      const prev = kept[kept.length - 1];
      if (prev) {
        const pEnd = prev.sg.target_timerange.start + prev.sg.target_timerange.duration;
        if (x.sg.target_timerange.start < pEnd) { joinOverlap(prev, x, look); return; }
      }
      kept.push(x);
    });
    let order = 14000 + 100 * (((draft && draft.tracks) || []).filter((t) => t.type === 'text' && t.name !== NAME).length);
    kept.forEach((x) => { x.sg.render_index = ++order; });
    const track = parts[0].track;
    track.segments = kept.map((x) => x.sg);
    return { track, texts: kept.map((x) => x.text), animations: kept.map((x) => x.an), placed: kept.length,
      skipped: parts.reduce((n, b) => n + b.skipped, 0), found: parts.reduce((n, b) => n + b.found, 0) };
  }
  // the video files a project uses, each once, in timeline order
  function videosOf(draft) {
    const byId = {};
    ((draft && draft.materials && draft.materials.videos) || []).forEach((v) => { if (v.path && v.type !== 'photo') byId[v.id] = v.path; });
    const seen = {}, out = [];
    ((draft && draft.tracks) || []).filter((t) => t.type === 'video').forEach((t) => (t.segments || [])
      .slice().sort((a, b) => ((a.target_timerange || {}).start || 0) - ((b.target_timerange || {}).start || 0))
      .forEach((sg) => { const p = byId[sg.material_id]; if (p && !seen[normPath(p)]) { seen[normPath(p)] = 1; out.push(p); } }));
    return out;
  }
  // ── CapCut's own animations on our captions (1.37) ────────────────────────
  // CapCut keeps an animation as {id = its library id, type in/out/loop,
  // start, duration (µs), path = its downloaded copy, name, …} inside the
  // caption's "sticker_animation" material. The editor gives ONE caption an
  // animation in CapCut; we copy it to all (or keep it when updating).
  function animOf(draft, seg) {
    const refs = (seg && seg.extra_material_refs) || [];
    const all = (draft && draft.materials && draft.materials.material_animations) || [];
    for (const r of refs) { const a = all.find((x) => x.id === r); if (a) return a; }
    return null;
  }
  // the animation of the earliest animated caption of ours, per type
  function chosenAnims(draft) {
    const out = {};
    ourTracks(draft).forEach((t) => (t.segments || []).slice()
      .sort((a, b) => ((a.target_timerange || {}).start || 0) - ((b.target_timerange || {}).start || 0))
      .forEach((sg) => {
        const a = animOf(draft, sg);
        ((a && a.animations) || []).forEach((x) => { if (x && x.type && !out[x.type]) out[x.type] = clone(x); });
      }));
    return out;
  }
  // one caption's animation list from the chosen ones, fitted to its length:
  // in at the start, out at the end, a loop over the whole caption
  function fitAnims(chosen, dur) {
    const list = [];
    const inA = chosen['in'], outA = chosen['out'], loop = chosen['loop'];
    const room = Math.max(0, dur);
    if (inA) list.push(Object.assign(clone(inA), { start: 0, duration: Math.round(Math.min(inA.duration || 500000, room * (outA ? 0.4 : 0.6))) }));
    if (outA) {
      const d = Math.round(Math.min(outA.duration || 500000, room * (inA ? 0.4 : 0.6)));
      list.push(Object.assign(clone(outA), { start: Math.max(0, room - d), duration: d }));
    }
    if (loop && !inA && !outA) list.push(Object.assign(clone(loop), { start: 0, duration: room }));
    return list.filter((x) => x.duration > 0);
  }
  // the project with the chosen animation(s) on every caption of ours
  // (a copy). Text edits made in CapCut stay. Returns { draft, n, names }.
  function spreadAnims(draft, chosen) {
    const d = clone(draft);
    const ch = chosen || chosenAnims(d);
    const names = Object.keys(ch).map((k) => ch[k].name).filter(Boolean);
    if (!names.length) return { draft: d, n: 0, names };
    let n = 0;
    ourTracks(d).forEach((t) => (t.segments || []).forEach((sg) => {
      const a = animOf(d, sg);
      if (!a) return;
      a.animations = fitAnims(ch, (sg.target_timerange || {}).duration || 0);
      n++;
    }));
    return { draft: d, n, names };
  }

  // ── fixes made inside CapCut are never lost (1.39) ─────────────────────────
  // What we sent is remembered (segment id -> text, kept by the Studio). On
  // Update, a caption of ours whose text is not what we sent was changed in
  // CapCut: that change goes onto the new caption at the same time (its whole
  // look too), and word-for-word fixes are learned.
  function textOf(mat) {
    try { return String(JSON.parse(mat.content).text || ''); } catch (e) { return ''; }
  }
  function sentMap(draft) {
    const out = {};
    const texts = (draft && draft.materials && draft.materials.texts) || [];
    ourTracks(draft).forEach((t) => (t.segments || []).forEach((sg) => {
      const m = texts.find((x) => x.id === sg.material_id);
      if (m) out[sg.id] = textOf(m);
    }));
    return out;
  }
  // [{ start, end (µs on the timeline), text, was, mat }] — the captions of
  // ours changed in CapCut since we sent them
  function userEdits(draft, sent) {
    const out = [];
    if (!sent) return out;
    const texts = (draft && draft.materials && draft.materials.texts) || [];
    ourTracks(draft).forEach((t) => (t.segments || []).forEach((sg) => {
      if (!Object.prototype.hasOwnProperty.call(sent, sg.id)) return;
      const m = texts.find((x) => x.id === sg.material_id);
      if (!m) return;
      const now = textOf(m);
      if (now === sent[sg.id] || now.replace(/\s+/g, ' ') === String(sent[sg.id]).replace(/\s+/g, ' ')) return;
      const r = sg.target_timerange || {};
      out.push({ start: r.start || 0, end: (r.start || 0) + (r.duration || 0), text: now, was: sent[sg.id], mat: clone(m) });
    }));
    return out;
  }
  // a project sent before 1.39 has no record of what we sent: rebuild it
  // (the same words, the same look) and match each caption of ours by time
  function expectedSent(draft, built) {
    const out = {};
    const segs = built.track.segments;
    ourTracks(draft).forEach((t) => (t.segments || []).forEach((sg) => {
      const r = sg.target_timerange || {};
      const a = r.start || 0, b = a + (r.duration || 0);
      let best = -1, bestOv = 0;
      segs.forEach((x, i) => {
        const ov = Math.min(b, x.target_timerange.start + x.target_timerange.duration) - Math.max(a, x.target_timerange.start);
        if (ov > bestOv) { best = i; bestOv = ov; }
      });
      if (best >= 0 && bestOv >= 0.5 * (b - a)) out[sg.id] = textOf(built.texts[best]);
    }));
    return out;
  }
  // put the editor's CapCut fixes onto the new captions (the one that overlaps
  // most, at least half of the shorter of the two). Returns how many were
  // kept and the fixes whose place is gone.
  function keepEdits(built, edits) {
    const used = new Set();
    let kept = 0;
    built.track.segments.forEach((sg, i) => {
      const a = sg.target_timerange.start, b = a + sg.target_timerange.duration;
      let best = -1, bestOv = 0;
      (edits || []).forEach((e, k) => {
        if (used.has(k)) return;
        const ov = Math.min(b, e.end) - Math.max(a, e.start);
        const need = 0.5 * Math.min(b - a, e.end - e.start);
        if (ov > 0 && ov >= need && ov > bestOv) { best = k; bestOv = ov; }
      });
      if (best < 0) return;
      used.add(best);
      const m = built.texts[i], e = edits[best].mat;
      ['content', 'base_content', 'font_path', 'font_size', 'text_color', 'border_color', 'border_width',
        'background_style', 'background_color', 'background_alpha', 'alignment', 'line_max_width'].forEach((k) => { if (k in e) m[k] = e[k]; });
      m.words = { start_time: [], end_time: [], text: [] };     // the words changed: CapCut times them itself
      kept++;
    });
    return { kept, lost: (edits || []).filter((e, k) => !used.has(k)) };
  }
  // word-for-word fixes between what we sent and what the editor made it
  // (same number of words; changed words only; never empty / numbers only)
  function wordPairs(was, now) {
    const a = String(was || '').split(/\s+/).filter(Boolean), b = String(now || '').split(/\s+/).filter(Boolean);
    if (!a.length || a.length !== b.length) return [];
    const strip = (w) => w.replace(/[*~።፣፤፥፦፧፨?!.,;:"'“”‘’«»()…-]/g, '');
    const out = [];
    a.forEach((w, i) => {
      const x = strip(w), y = strip(b[i]);
      if (x && y && x !== y && !/^[0-9]+$/.test(x + y)) out.push([x, y]);
    });
    return out.length <= 3 ? out : [];         // a rewritten line is not a word fix
  }

  // our earlier track(s) in a project
  function ourTracks(draft) {
    return ((draft && draft.tracks) || []).filter((t) => t.type === 'text' && t.name === NAME);
  }
  // the project without our track(s) and their texts (a copy)
  function removeOurs(draft) {
    const d = clone(draft);
    const ours = ourTracks(d);
    if (!ours.length) return d;
    const mats = new Set(), anims = new Set();
    ours.forEach((t) => (t.segments || []).forEach((s) => { mats.add(s.material_id); (s.extra_material_refs || []).forEach((r) => anims.add(r)); }));
    d.tracks = d.tracks.filter((t) => !(t.type === 'text' && t.name === NAME));
    d.materials.texts = (d.materials.texts || []).filter((x) => !mats.has(x.id));
    d.materials.material_animations = (d.materials.material_animations || []).filter((x) => !anims.has(x.id));
    return d;
  }
  // the project with our new track (an earlier one of ours is replaced, so
  // sending again never doubles the captions). A copy; the input stays.
  function addTrack(draft, built) {
    const keep = chosenAnims(draft);            // the editor's CapCut animation stays (1.37)
    const d = removeOurs(draft);
    d.materials = d.materials || {};
    d.materials.texts = (d.materials.texts || []).concat(built.texts);
    d.materials.material_animations = (d.materials.material_animations || []).concat(built.animations);
    d.tracks = (d.tracks || []).concat([built.track]);
    return Object.keys(keep).length ? spreadAnims(d, keep).draft : d;
  }
  // a project's facts for the list
  function summary(draft) {
    return { canvas: (draft && draft.canvas_config) || null, duration: ((draft && draft.duration) || 0) / US,
      videos: ((draft && draft.materials && draft.materials.videos) || []).map((v) => v.path).filter(Boolean),
      ours: ourTracks(draft).length };
  }

  // A NEW CapCut project (1.44): the video on the main track, ready for our
  // captions, so CapCut is opened once (no "make a project, close, add,
  // open"). sk = app/capcut_new.json: a clean CapCut 9.6 project skeleton
  // (no device ids, no paths). v = { path, dur (s), w, h, audio };
  // where = { root (the drafts folder), name, now (µs) }.
  // Returns { draft, files(draft) -> { relative path: text }, id, fold }.
  function newDraft(sk, v, where, rand) {
    const us = Math.max(1, Math.round(Number(v.dur) * US));
    const w = Number(v.w) || 1080, h = Number(v.h) || 1920;
    const canvas = w > h ? [1920, 1080] : (w === h ? [1080, 1080] : [1080, 1920]);
    const now = Math.round(where.now || Date.now() * 1000);
    const tid = uuid(rand), did = uuid(rand), pid = uuid(rand), localId = uuid(rand).toLowerCase();
    const root = String(where.root).replace(/\\/g, '/');
    const fold = root + '/' + where.name;
    const d = clone(sk.content);
    d.id = tid; d.duration = us;
    d.canvas_config = { ratio: 'original', width: canvas[0], height: canvas[1], background: null };
    const vpath = String(v.path).replace(/\\/g, '/');
    const mat = Object.assign(clone(sk.videoMaterial), { id: uuid(rand), path: vpath, material_name: vpath.split('/').pop(),
      duration: us, width: w, height: h, has_audio: !!v.audio, local_material_id: localId });
    const refs = [];
    Object.keys(sk.videoExtras).forEach((k) => {
      const x = Object.assign(clone(sk.videoExtras[k]), { id: uuid(rand) });
      d.materials[k] = [x];
      refs.push(x.id);
    });
    d.materials.videos = [mat];
    const seg = Object.assign(clone(sk.videoSegment), { id: uuid(rand), material_id: mat.id, extra_material_refs: refs,
      source_timerange: { start: 0, duration: us }, target_timerange: { start: 0, duration: us } });
    d.tracks = [Object.assign(clone(sk.videoTrack), { id: uuid(rand), segments: [seg] })];
    const sec = Math.floor(now / 1e6);
    const meta = Object.assign(clone(sk.meta), { draft_id: did, draft_name: where.name, draft_fold_path: fold, draft_root_path: root,
      tm_draft_create: now, tm_draft_modified: now, tm_duration: us,
      draft_materials: [0, 1, 2, 3, 6, 7, 8].map((t) => ({ type: t, value: t ? [] : [Object.assign(clone(sk.importItem), {
        id: localId, file_Path: vpath, extra_info: mat.material_name, duration: us, width: w, height: h,
        create_time: sec, import_time: sec, import_time_ms: now })] })) });
    const t0 = { create_time: now, id: tid, is_marked_delete: false, name: 'Timeline 01', update_time: now };
    const files = (draft) => {
      const content = JSON.stringify(draft);
      const out = {
        'draft_content.json': content,
        'draft_meta_info.json': JSON.stringify(meta),
        'draft_settings': '[General]\r\ndraft_create_time=' + sec + '\r\ndraft_last_edit_time=' + sec +
          '\r\nreal_edit_seconds=0\r\nreal_edit_keys=0\r\ncloud_last_modify_platform=windows\r\n',
        'draft_virtual_store.json': JSON.stringify({ draft_materials: [], draft_virtual_store: [
          { type: 0, value: [{ creation_time: 0, display_name: '', filter_type: 0, id: '', import_time: 0, import_time_us: 0, material_color_tag: '', sort_sub_type: 0, sort_type: 0, subdraft_filter_type: 0 }] },
          { type: 1, value: [{ child_id: localId, parent_id: '' }] }, { type: 2, value: [] }] }),
        'timeline_layout.json': JSON.stringify({ dockItems: [{ dockIndex: 0, ratio: 1, timelineIds: [tid], timelineNames: ['Timeline 01'] }], layoutOrientation: 1 }),
        'Timelines/project.json': JSON.stringify({ config: { color_space: -1, hdr_vivid: false, mixed_track_mode_on: false, render_index_track_mode_on: false, use_float_render: false },
          create_time: now, id: pid, main_timeline_id: tid, timelines: [t0], update_time: now, version: 0 }),
      };
      out['Timelines/' + tid + '/draft_content.json'] = content;
      return out;
    };
    return { draft: d, files, id: did, fold };
  }
  // ✂️ 1.95.47: the Studio's EDIT as a CapCut project - its frame (9:16 ...),
  // every clip of the main track where it is, at its speed and loudness, the
  // picture placed as in the Studio (keyframes where the face is followed or
  // a zoom runs). plan = AmhEdit.capcutPlan(...). The captions go in after
  // (buildTrackAll: a caption follows its file's second through the cuts).
  // A CapCut clip at scale 1 shows the whole picture inside the frame; x / y
  // move its centre in half-frames (y up).
  function kfEntry(type, list, rand, t0, k) {
    return { id: uuid(rand), keyframe_list: list.map((q) => ({ curveType: 'Line', graphID: '', id: uuid(rand),
      left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 }, string_value: '', time_offset: Math.round(((t0 || 0) + q[0] * (k || 1)) * US), values: [].concat(q[1]) })),
    material_id: '', property_type: type };
  }
  function clipPlace(s, q, W, H) {
    const fit = Math.min(W / s.w, H / s.h);
    const r4 = (v) => Math.round(v * 1e4) / 1e4;
    return { scale: r4(q[1] / (s.w * fit)), x: r4((q[3] + q[1] / 2 - W / 2) / (W / 2)), y: r4(-(q[4] + q[2] / 2 - H / 2) / (H / 2)) };
  }
  // 1.95.50: a title's size in CapCut: its em (px) of the frame WIDTH -
  // measured in CapCut 9.6 against the Studio's MP4 (a 9:16 title as wide as
  // the MP4's at 217 x em / W; the caption numbers above, 171, drew it at 78%).
  // 1.95.52: a 16:9 title measured 0.204 of the frame in CapCut against the
  // MP4's 0.218 at 213, so wide frames use 228 (213 x 0.218 / 0.204)
  function ccTitleSize(em, W, H) {
    const k = H > W * 1.2 ? 217 : W > H * 1.2 ? 228 : 215;
    return Math.round(em / W * k * 10) / 10;
  }
  const TITLES_NAME = 'Amharic titles';
  function titleTrack(titles, W, H, rand) {
    if (!titles || !titles.length) return null;
    const texts = [], animations = [], segs = [];
    let order = 15000;
    titles.forEach((ti) => {
      const text = String(ti.text || '').trim();
      if (!text) return;
      const look = { fontPath: ti.fontPath || '', fontSize: ccTitleSize(ti.em, W, H), color: ti.color || '#FFFFFF', bold: !!ti.bold,
        stroke: ti.ow > 0 ? ti.oc || '#000000' : '', strokeWidth: Math.max(0.02, Math.min(0.2, Math.round(2 * ti.ow / ti.em * 1000) / 1000)) };
      const mat = clone(TEMPLATE.text), seg = clone(TEMPLATE.segment), an = clone(TEMPLATE.animation);
      mat.id = uuid(rand); an.id = uuid(rand); seg.id = uuid(rand);
      mat.type = 'text';
      mat.content = contentOf({ text, ranges: [] }, look);
      mat.base_content = mat.content;
      mat.font_path = look.fontPath;
      mat.font_size = look.fontSize;
      mat.text_color = look.color;
      mat.border_color = look.stroke;
      mat.border_width = look.stroke ? look.strokeWidth : 0;
      mat.line_max_width = 1;
      // CapCut draws an outline / a box only when its bit is on (8 / 16)
      mat.check_flag = 7 | (look.stroke ? 8 : 0) | (ti.bg ? 16 : 0);
      if (ti.bg) { mat.background_style = 1; mat.background_color = ti.bg; mat.background_alpha = Math.round((ti.bga == null ? 1 : ti.bga) * 100) / 100; mat.background_round_radius = 0.2; }
      seg.material_id = mat.id;
      seg.extra_material_refs = [an.id];
      seg.target_timerange = { start: Math.round(ti.at * US), duration: Math.max(1, Math.round(ti.len * US)) };
      seg.clip.transform = { x: Math.round((ti.cx - W / 2) / (W / 2) * 1e4) / 1e4, y: Math.round((H / 2 - ti.cy) / (H / 2) * 1e4) / 1e4 + 0 };
      seg.render_index = ++order;
      texts.push(mat); animations.push(an); segs.push(seg);
    });
    if (!segs.length) return null;
    // lines that overlap in time each need a track of their own in CapCut: one track, sorted; overlaps go up
    const lanes = [];
    segs.sort((a, b) => a.target_timerange.start - b.target_timerange.start).forEach((s) => {
      const a = s.target_timerange.start, b = a + s.target_timerange.duration;
      let i = 0;
      while ((lanes[i] || []).some((q) => a < q.target_timerange.start + q.target_timerange.duration && b > q.target_timerange.start)) i++;
      (lanes[i] = lanes[i] || []).push(s);
    });
    const tracks = lanes.map((l) => Object.assign(clone(TEMPLATE.track), { id: uuid(rand), name: TITLES_NAME, is_default_name: false, segments: l }));
    return { track: tracks[0], more: tracks.slice(1), texts, animations, placed: segs.length };
  }
  function editDraft(sk, plan, where, rand) {
    const W = plan.W, H = plan.H;
    const total = plan.segs.reduce((n, s) => Math.max(n, Math.round((s.at + s.len) * US)), 1);
    const now = Math.round(where.now || Date.now() * 1000);
    const tid = uuid(rand), did = uuid(rand), pid = uuid(rand);
    const root = String(where.root).replace(/\\/g, '/');
    const fold = root + '/' + where.name;
    const d = clone(sk.content);
    d.id = tid; d.duration = total;
    d.canvas_config = { ratio: 'original', width: W, height: H, background: null };
    Object.keys(sk.videoExtras).forEach((k) => { d.materials[k] = []; });
    d.materials.videos = [];
    const mats = {}, imports = [];
    const segs = plan.segs.map((s) => {
      const vpath = String(s.path).replace(/\\/g, '/');
      let mat = mats[vpath];
      if (!mat) {
        const fus = Math.max(1, Math.round(Number(s.dur || s.out) * US));
        mat = mats[vpath] = Object.assign(clone(sk.videoMaterial), { id: uuid(rand), path: vpath, material_name: vpath.split('/').pop(),
          duration: fus, width: s.w, height: s.h, has_audio: !!s.audio, local_material_id: uuid(rand).toLowerCase() });
        d.materials.videos.push(mat);
        imports.push(mat);
      }
      const refs = [];
      Object.keys(sk.videoExtras).forEach((k) => {
        const x = Object.assign(clone(sk.videoExtras[k]), { id: uuid(rand) });
        if (k === 'speeds') x.speed = s.speed;
        d.materials[k].push(x);
        refs.push(x.id);
      });
      const a = Math.round(s.at * US), len = Math.max(1, Math.round(s.len * US));
      const p0 = clipPlace(s, s.kf[0], W, H);
      const seg = Object.assign(clone(sk.videoSegment), { id: uuid(rand), material_id: mat.id, extra_material_refs: refs,
        source_timerange: { start: Math.round(s.in * US), duration: Math.round((s.out - s.in) * US) },
        target_timerange: { start: a, duration: len }, speed: s.speed, volume: s.volume, last_nonzero_volume: s.volume || 1 });
      seg.clip = Object.assign(clone(seg.clip), { scale: { x: p0.scale, y: p0.scale }, transform: { x: p0.x, y: p0.y } });
      seg.uniform_scale = { on: true, value: 1 };
      if (s.kf.length > 1) {
        const ps = s.kf.map((q) => [q[0], clipPlace(s, q, W, H)]);
        const moves = (f) => ps.some((q) => Math.abs(f(q[1]) - f(ps[0][1])) > 1e-4);
        const kfs = [];
        if (moves((p) => p.x)) kfs.push(kfEntry('KFTypePositionX', ps.map((q) => [q[0], q[1].x]), rand, s.in, s.speed));
        if (moves((p) => p.y)) kfs.push(kfEntry('KFTypePositionY', ps.map((q) => [q[0], q[1].y]), rand, s.in, s.speed));
        if (moves((p) => p.scale)) {
          kfs.push(kfEntry('KFTypeScaleX', ps.map((q) => [q[0], q[1].scale]), rand, s.in, s.speed));
          kfs.push(kfEntry('KFTypeScaleY', ps.map((q) => [q[0], q[1].scale]), rand, s.in, s.speed));
        }
        seg.common_keyframes = kfs;
      }
      return seg;
    });
    d.tracks = [Object.assign(clone(sk.videoTrack), { id: uuid(rand), segments: segs })];
    // 1.95.49: B-roll, photos and logos on tracks of their own above the
    // main one, where and as big as in the MP4 (plan.ovs); the music below
    // (plan.mus) at the MP4's level, with its fades. CapCut's own fields:
    // sk.photoFields / sk.audio* come from a project CapCut 9.6 saved itself.
    const ovT = [];
    (plan.ovs || []).forEach((o) => {
      const vpath = String(o.path).replace(/\\/g, '/');
      const c = o.crop || [0, 0, 1, 1], cw = c[2] - c[0], ch = c[3] - c[1];
      const mat = Object.assign(clone(sk.videoMaterial), o.image ? clone(sk.photoFields || {}) : {}, { id: uuid(rand), path: vpath, material_name: vpath.split('/').pop(),
        width: o.w, height: o.h, local_material_id: uuid(rand).toLowerCase(),
        crop: { upper_left_x: c[0], upper_left_y: c[1], upper_right_x: c[2], upper_right_y: c[1], lower_left_x: c[0], lower_left_y: c[3], lower_right_x: c[2], lower_right_y: c[3] } });
      if (!o.image) Object.assign(mat, { duration: Math.max(1, Math.round(Number(o.dur || o.in + o.len) * US)), has_audio: true });
      d.materials.videos.push(mat);
      imports.push(Object.assign({}, mat, { kind: o.image ? 'photo' : 'video', duration: o.image ? Math.round(o.len * US) : mat.duration }));
      const refs = [];
      Object.keys(sk.videoExtras).forEach((k) => {
        const x = Object.assign(clone(sk.videoExtras[k]), { id: uuid(rand) });
        d.materials[k].push(x);
        refs.push(x.id);
      });
      // CapCut's scale 1 = the (cropped) picture fitted in the frame
      const vw = o.w * cw, vh = o.h * ch, fit = Math.min(W / vw, H / vh);
      const r4 = (v) => Math.round(v * 1e4) / 1e4;
      const len = Math.max(1, Math.round(o.len * US));
      const seg = Object.assign(clone(sk.videoSegment), { id: uuid(rand), material_id: mat.id, extra_material_refs: refs,
        source_timerange: { start: Math.round(o.in * US), duration: len }, target_timerange: { start: Math.round(o.at * US), duration: len },
        speed: 1, volume: o.volume, last_nonzero_volume: o.volume || 1, render_index: 1 + o.lane, track_render_index: 1 + o.lane });
      seg.clip = Object.assign(clone(seg.clip), { alpha: o.alpha, scale: { x: r4(o.sw / (vw * fit)), y: r4(o.sh / (vh * fit)) },
        transform: { x: r4((o.x + o.sw / 2 - W / 2) / (W / 2)), y: r4(-(o.y + o.sh / 2 - H / 2) / (H / 2)) } });
      seg.uniform_scale = { on: Math.abs(o.sw / vw - o.sh / vh) < 1e-3 * Math.max(1, o.sw / vw), value: 1 };
      seg.common_keyframes = [];
      (ovT[o.lane] = ovT[o.lane] || []).push(seg);
    });
    for (let i = 0; i < ovT.length; i++) {
      d.tracks.push(Object.assign(clone(sk.videoTrack), { id: uuid(rand), flag: 2, segments: (ovT[i] || []).sort((a, b) => a.target_timerange.start - b.target_timerange.start) }));
    }
    const aSegs = [];
    if (sk.audioMaterial) (plan.mus || []).forEach((o) => {
      const apath = String(o.path).replace(/\\/g, '/');
      const mat = Object.assign(clone(sk.audioMaterial), { id: uuid(rand), path: apath, name: apath.split('/').pop(),
        duration: Math.max(1, Math.round(Number(o.dur || o.in + o.len) * US)), music_id: uuid(rand).toLowerCase(), local_material_id: uuid(rand).toLowerCase() });
      d.materials.audios = d.materials.audios || [];
      d.materials.audios.push(mat);
      imports.push({ kind: 'music', local_material_id: mat.local_material_id, path: apath, material_name: mat.name, duration: mat.duration, width: 0, height: 0 });
      const refs = [];
      Object.keys(sk.audioExtras).forEach((k) => {
        const x = Object.assign(clone(sk.audioExtras[k]), { id: uuid(rand) });
        if (k === 'audio_fades') Object.assign(x, { fade_in_duration: Math.round(o.fadeIn * US), fade_out_duration: Math.round(o.fadeOut * US) });
        if (k === 'audio_fades' && !(o.fadeIn > 0 || o.fadeOut > 0)) return;
        d.materials[k] = d.materials[k] || [];
        d.materials[k].push(x);
        refs.push(x.id);
      });
      const len = Math.max(1, Math.round(o.len * US));
      aSegs.push(Object.assign(clone(sk.audioSegment), { id: uuid(rand), material_id: mat.id, extra_material_refs: refs,
        source_timerange: { start: Math.round(o.in * US), duration: len }, target_timerange: { start: Math.round(o.at * US), duration: len },
        volume: o.gain, last_nonzero_volume: o.gain || 1 }));
    });
    if (aSegs.length) d.tracks.push(Object.assign(clone(sk.audioTrack), { id: uuid(rand), segments: aSegs.sort((a, b) => a.target_timerange.start - b.target_timerange.start) }));
    // 1.95.50: the titles - one editable text per line, on a track of their own
    const tt = titleTrack(plan.titles, W, H, rand);
    if (tt) {
      d.materials.texts = (d.materials.texts || []).concat(tt.texts);
      d.materials.material_animations = (d.materials.material_animations || []).concat(tt.animations);
      d.tracks.push(tt.track);
      tt.more.forEach((x) => d.tracks.push(x));
    }
    const sec = Math.floor(now / 1e6);
    const meta = Object.assign(clone(sk.meta), { draft_id: did, draft_name: where.name, draft_fold_path: fold, draft_root_path: root,
      tm_draft_create: now, tm_draft_modified: now, tm_duration: total,
      draft_materials: [0, 1, 2, 3, 6, 7, 8].map((t) => ({ type: t, value: t ? [] : imports.map((m) => Object.assign(clone(sk.importItem), {
        id: m.local_material_id, file_Path: m.path, extra_info: m.material_name, duration: m.duration, width: m.width, height: m.height,
        metetype: m.kind || 'video', create_time: sec, import_time: sec, import_time_ms: now })) })) });
    const t0 = { create_time: now, id: tid, is_marked_delete: false, name: 'Timeline 01', update_time: now };
    const files = (draft) => {
      const content = JSON.stringify(draft);
      const out = {
        'draft_content.json': content,
        'draft_meta_info.json': JSON.stringify(meta),
        'draft_settings': '[General]\r\ndraft_create_time=' + sec + '\r\ndraft_last_edit_time=' + sec +
          '\r\nreal_edit_seconds=0\r\nreal_edit_keys=0\r\ncloud_last_modify_platform=windows\r\n',
        'draft_virtual_store.json': JSON.stringify({ draft_materials: [], draft_virtual_store: [
          { type: 0, value: [{ creation_time: 0, display_name: '', filter_type: 0, id: '', import_time: 0, import_time_us: 0, material_color_tag: '', sort_sub_type: 0, sort_type: 0, subdraft_filter_type: 0 }] },
          { type: 1, value: imports.map((m) => ({ child_id: m.local_material_id, parent_id: '' })) }, { type: 2, value: [] }] }),
        'timeline_layout.json': JSON.stringify({ dockItems: [{ dockIndex: 0, ratio: 1, timelineIds: [tid], timelineNames: ['Timeline 01'] }], layoutOrientation: 1 }),
        'Timelines/project.json': JSON.stringify({ config: { color_space: -1, hdr_vivid: false, mixed_track_mode_on: false, render_index_track_mode_on: false, use_float_render: false },
          create_time: now, id: pid, main_timeline_id: tid, timelines: [t0], update_time: now, version: 0 }),
      };
      out['Timelines/' + tid + '/draft_content.json'] = content;
      return out;
    };
    return { draft: d, files, id: did, fold };
  }
  // 1.95.148: the captions exactly as the Studio draws them - a see-through
  // video above everything but the titles, one clip a caption (each can be
  // moved or deleted), and the text captions under a closed eye: CapCut cannot
  // draw paper letters, boards or a light that moves over the words (customers:
  // "not the same as in the Studio"). Seen in CapCut 9.6: QuickTime Animation
  // and ProRes 4444 both keep their transparency; a track's attribute 2 = its
  // eye is closed. layer: { path, w, h, t0, dur, spans: [[from, to]] seconds
  // of the file, fps }. Returns the number of clips.
  function layerSpans(layer) {
    const fps = layer.fps || 30, end = Math.round(layer.dur * fps);
    const f = (t) => Math.max(0, Math.min(end, Math.round(t * fps)));
    const src = (layer.spans || []).map((x) => [f(x[0]), f(x[1])]).filter((x) => x[1] > x[0]).sort((a, b) => a[0] - b[0]);
    if (!src.length) return [[0, end]];
    const out = [];
    src.forEach((x) => {
      const prev = out[out.length - 1];
      // the same moment twice, or a blink: one clip. Else the one before ends where this begins
      if (prev && (x[0] - prev[0] < 3 || x[1] - prev[1] < 3)) { prev[1] = Math.max(prev[1], x[1]); return; }
      if (prev && prev[1] > x[0]) { x = [x[0], Math.max(x[1], prev[1])]; prev[1] = x[0]; }
      out.push(x.slice());
    });
    return out;
  }
  function addLayer(draft, sk, layer, total, rand) {
    const fps = layer.fps || 30, us = (n) => Math.round(n * US / fps);
    const vpath = String(layer.path).replace(/\\/g, '/');
    const mat = Object.assign(clone(sk.videoMaterial), { id: uuid(rand), path: vpath, material_name: layer.name || vpath.split('/').pop(),
      duration: Math.max(1, Math.round(layer.dur * US)), width: layer.w, height: layer.h, has_audio: false, local_material_id: uuid(rand).toLowerCase() });
    const from = Math.round((layer.t0 || 0) * fps), last = total > 0 ? total : Infinity;
    const lane = 1 + draft.tracks.reduce((n, t) => (t.type !== 'video' ? n : (t.segments || []).reduce((m, sg) => Math.max(m, sg.track_render_index || 0), n)), 0);
    const segs = [];
    layerSpans(layer).forEach((x) => {
      const start = us(from + x[0]), len = Math.min(us(from + x[1]), last) - start;
      if (!(len > 0)) return;
      const refs = [];
      Object.keys(sk.videoExtras).forEach((k) => {
        const e = Object.assign(clone(sk.videoExtras[k]), { id: uuid(rand) });
        (draft.materials[k] = draft.materials[k] || []).push(e);
        refs.push(e.id);
      });
      segs.push(Object.assign(clone(sk.videoSegment), { id: uuid(rand), material_id: mat.id, extra_material_refs: refs,
        source_timerange: { start: us(x[0]), duration: len }, target_timerange: { start, duration: len },
        volume: 0, last_nonzero_volume: 1, render_index: lane, track_render_index: lane }));
    });
    if (!segs.length) return 0;
    draft.materials.videos.push(mat);
    const at = draft.tracks.map((t) => t.type).lastIndexOf('video') + 1;
    draft.tracks.splice(at, 0, Object.assign(clone(sk.videoTrack), { id: uuid(rand), flag: 2, segments: segs }));
    ourTracks(draft).forEach((t) => { t.attribute = 2; (t.segments || []).forEach((sg) => { sg.track_attribute = 2; }); });
    return segs.length;
  }
  // ── "Update in CapCut" (1.95.150) ───────────────────────────────────────
  // The captions are changed in the Studio (words, breaks, look, colour) and
  // the SAME CapCut project gets the new drawing. What the person did in
  // CapCut stays: a caption moved, made bigger, animated or deleted, and the
  // video cut again. Two clocks: "ours" = the Studio's timeline, and CapCut's.
  // The video under the captions ties them together (file + second in it).
  const FR = 33334, FR2 = 2 * FR;                                            // one and two frames, µs
  const isLayerPath = (p) => /(^|\/)amharic\/Captions[^/]*\.mov$/i.test(String(p || '').replace(/\\/g, '/'));
  // the main track, as [file, from, to (µs in the file), at, length (µs on the timeline)]
  function mainOf(draft) {
    const byId = {};
    ((draft.materials && draft.materials.videos) || []).forEach((v) => { byId[v.id] = v; });
    const t = (draft.tracks || []).find((x) => x.type === 'video');
    return ((t && t.segments) || []).filter((s) => byId[s.material_id] && s.source_timerange && s.target_timerange && s.target_timerange.duration > 0)
      .map((s) => [normPath(byId[s.material_id].path), s.source_timerange.start, s.source_timerange.start + s.source_timerange.duration, s.target_timerange.start, s.target_timerange.duration])
      .sort((x, y) => x[3] - y[3]);
  }
  function sameMain(a, b) {
    return a.length === b.length && a.every((x, i) => x[0] === b[i][0] && [1, 2, 3, 4].every((k) => Math.abs(x[k] - b[i][k]) <= FR2));
  }
  // where each moment of timeline `a` is on timeline `b`: [from, to, from', to']
  function timeMap(a, b) {
    const used = {}, out = [];
    b.forEach((q) => {
      const free = [[q[1], q[2]]];
      a.map((p, i) => [p, i]).filter((x) => x[0][0] === q[0])
        // the same part used twice: each use has its own, the nearest first
        .sort((x, y) => (used[x[1]] || 0) - (used[y[1]] || 0) || Math.abs(x[0][3] - q[3]) - Math.abs(y[0][3] - q[3]))
        .forEach((x) => {
          const p = x[0], ka = p[4] / (p[2] - p[1]), kb = q[4] / (q[2] - q[1]);
          for (let i = 0; i < free.length; i++) {
            const s = Math.max(free[i][0], p[1]), e = Math.min(free[i][1], p[2]);
            if (e - s < FR) continue;
            used[x[1]] = (used[x[1]] || 0) + 1;
            out.push([p[3] + (s - p[1]) * ka, p[3] + (e - p[1]) * ka, q[3] + (s - q[1]) * kb, q[3] + (e - q[1]) * kb]);
            const rest = [[free[i][0], s], [e, free[i][1]]].filter((r) => r[1] - r[0] >= FR);
            free.splice(i, 1, ...rest);
            i += rest.length - 1;
          }
        });
    });
    out.sort((x, y) => x[2] - y[2]);
    // a cut with nothing taken out is no cut for a caption
    return out.reduce((l, x) => {
      const p = l[l.length - 1];
      if (p && Math.abs(p[1] - x[0]) <= 2000 && Math.abs(p[3] - x[2]) <= 2000 &&
        Math.abs((p[3] - p[2]) / (p[1] - p[0]) - (x[3] - x[2]) / (x[1] - x[0])) < 0.002) { p[1] = x[1]; p[3] = x[3]; } else l.push(x);
      return l;
    }, []);
  }
  // a stretch of time on the other timeline: [[from, to, from', to']]
  function mapSpan(map, s, e) {
    const out = [];
    map.forEach((m) => {
      const a = Math.max(s, m[0]), b = Math.min(e, m[1]);
      if (b <= a) return;
      const k = (m[3] - m[2]) / (m[1] - m[0]);
      out.push([a, b, m[2] + (a - m[0]) * k, m[2] + (b - m[0]) * k]);
    });
    return out;
  }
  const over = (a, b, c, d) => Math.max(0, Math.min(b, d) - Math.max(a, c));
  function layerClips(layer) {
    const fps = layer.fps || 30, from = Math.round((layer.t0 || 0) * fps), us = (n) => Math.round(n * US / fps);
    return layerSpans(layer).map((x) => [us(from + x[0]), us(from + x[1])]);
  }
  const layerT0 = (layer) => Math.round(Math.round((layer.t0 || 0) * (layer.fps || 30)) * US / (layer.fps || 30));
  // what we sent, kept in the Studio's folder for the next Update
  function layerRecord(draft, layer) { return { main: mainOf(draft), here: mainOf(draft), t0: layerT0(layer), clips: layerClips(layer), off: [] }; }
  function layerSegs(draft) {
    const ids = new Set(((draft.materials && draft.materials.videos) || []).filter((v) => isLayerPath(v.path)).map((v) => v.id));
    const out = [];
    (draft.tracks || []).forEach((t) => { if (t.type === 'video') (t.segments || []).forEach((sg) => { if (ids.has(sg.material_id)) out.push({ sg, t }); }); });
    return out;
  }
  // draft: CapCut's project as it is now. studio: a fresh project of the
  // Studio's timeline (not written). rec: what we sent the last time.
  // Returns { draft (a copy), clips, off (deleted in CapCut, stay out), rec }.
  function updateLayer(draft, sk, layer, rec, studio, rand) {
    const d = clone(draft), now = mainOf(studio), here = mainOf(d), t0 = layerT0(layer), end = Math.round(layer.dur * US);
    const toNew = timeMap(rec.main, now), mapped = timeMap(now, here);
    const old = layerSegs(d).map((x) => ({ sg: x.sg, t: x.t, a: x.sg.source_timerange.start + rec.t0, b: x.sg.source_timerange.start + x.sg.source_timerange.duration + rec.t0 }));
    // our video is not on CapCut's main line any more (another file after
    // "Enhance quality", a compound clip): the captions stay where they are
    const len = (m) => m.reduce((n, x) => Math.max(n, x[3] + x[4]), 0);
    const lost = !mapped.length && (old.length > 0 || Math.abs(len(now) - len(here)) < US), toCC = lost ? now.map((x) => [x[3], x[3] + x[4], x[3], x[3] + x[4]]) : mapped;
    const still = sameMain(rec.main, now) && (lost || sameMain(rec.here || rec.main, here));      // nothing cut since we sent it
    const sum = (l) => l.reduce((n, x) => n + x[1] - x[0], 0);
    // its beginning went with a cut: with "Overlay" linked CapCut throws the whole
    // caption away, but the rest is still spoken. That is not "deleted" by the person
    const before = timeMap(now, rec.here || rec.main), begins = (map, m) => mapSpan(map, m[0], Math.min(m[1], m[0] + 2 * FR2)).length > 0;
    const cutOff = (m) => begins(before, m) && !begins(toCC, m);
    // deleted in CapCut: we sent it, its part of the video is still there, it is not
    const gone = !old.length ? [] : rec.clips.filter((c) => old.reduce((n, o) => n + over(c[0], c[1], o.a, o.b), 0) < 0.25 * (c[1] - c[0]) &&
      mapSpan(toNew, c[0], c[1]).some((m) => !cutOff(m) && sum(mapSpan(toCC, m[0], m[1])) > 0.25 * (c[1] - c[0])));
    const off = gone.concat(old.length ? rec.off || [] : []).reduce((l, c) => l.concat(mapSpan(toNew, c[0], c[1]).map((m) => [m[0], m[1]])), []);
    old.forEach((o) => { o.at = mapSpan(toNew, o.a, o.b); });
    const looks = Array.from(new Set(old.map((o) => JSON.stringify(o.sg.clip)))), all = looks.length === 1 ? JSON.parse(looks[0]) : null;
    const lane = 1 + d.tracks.reduce((n, t) => (t.type !== 'video' ? n : (t.segments || []).reduce((m, sg) => Math.max(m, sg.track_render_index || 0), n)), 0);
    const have = {};                                                         // every part a clip points at, by its id
    Object.keys(d.materials).forEach((k) => { if (Array.isArray(d.materials[k])) d.materials[k].forEach((x) => { if (x && x.id) have[x.id] = [k, x]; }); });
    const mat = Object.assign(clone(sk.videoMaterial), { id: uuid(rand), path: String(layer.path).replace(/\\/g, '/'), material_name: layer.name,
      duration: Math.max(1, end), width: layer.w, height: layer.h, has_audio: false, local_material_id: uuid(rand).toLowerCase() });
    const made = [], out = { clips: layerClips(layer), off: [] };
    out.clips.forEach((c) => {
      if (off.reduce((n, x) => n + over(c[0], c[1], x[0], x[1]), 0) >= 0.6 * (c[1] - c[0])) { out.off.push(c); return; }
      let model = null, best = 0;
      old.forEach((o) => { const n = o.at.reduce((s, m) => s + over(c[0], c[1], m[0], m[1]), 0); if (n > best) { best = n; model = o; } });
      let parts;
      const was = still ? rec.clips.find((r) => Math.abs(r[0] - c[0]) <= FR2 && Math.abs(r[1] - c[1]) <= FR2) : null;
      if (was && model) {
        // the same caption, the same video: exactly as the person left it (cut shorter, moved, split)
        parts = old.filter((o) => over(was[0], was[1], o.a, o.b) > 0.5 * (o.b - o.a)).map((o) => ({ o, a: o.a, b: o.b, at: o.sg.target_timerange.start, len: o.sg.target_timerange.duration }));
      } else {
        // moved by hand a little: its new neighbours keep that distance
        const own = still && model ? mapSpan(toCC, model.a, model.b)[0] : null, by = own ? model.sg.target_timerange.start - own[2] : 0;
        const d0 = Math.abs(by) > FR2 && Math.abs(by) < 3 * US ? by : 0;
        parts = mapSpan(toCC, c[0], c[1]).map((m) => ({ o: model, a: m[0], b: m[1], at: Math.max(0, m[2] + d0), len: m[3] - m[2] }));
      }
      parts.forEach((p) => {
        const s = Math.max(0, Math.round(p.a - t0)), len = Math.min(Math.round(p.b - t0), end) - s, tl = Math.round(p.len * (len / (p.b - p.a)));
        if (len < FR2 || tl < FR2) return;
        const base = clone(p.o ? p.o.sg : sk.videoSegment), speed = Math.abs(len / tl - 1) < 0.002 ? 1 : len / tl;
        if (!p.o && all) base.clip = clone(all);
        const refs = [];
        const add = (k, x) => { const n = Object.assign(clone(x), { id: uuid(rand) }); if (k === 'speeds') { n.speed = speed; n.mode = 0; n.curve_speed = null; }
          if (k === 'material_animations') (n.animations || []).forEach((q) => { if (q.duration > tl) { q.duration = tl; q.start = 0; } });
          (d.materials[k] = d.materials[k] || []).push(n); refs.push(n.id); };
        if (p.o) (p.o.sg.extra_material_refs || []).forEach((r) => { if (have[r]) add(have[r][0], have[r][1]); });
        else Object.keys(sk.videoExtras).forEach((k) => add(k, sk.videoExtras[k]));
        (base.common_keyframes || []).forEach((k) => { k.id = uuid(rand); (k.keyframe_list || []).forEach((q) => { q.id = uuid(rand); }); });
        const sg = Object.assign(base, { id: uuid(rand), material_id: mat.id, extra_material_refs: refs, speed, volume: 0, visible: true, track_attribute: 0,
          source_timerange: { start: s, duration: len }, target_timerange: { start: Math.round(p.at), duration: tl } });
        if (!p.o) Object.assign(sg, { last_nonzero_volume: 1, render_index: lane, track_render_index: lane });
        made.push({ sg, t: p.o ? p.o.t : null });
      });
    });
    if (!made.length) return null;
    // the old clips out, with what only they used
    const drop = new Set(old.map((o) => o.sg.id)), spare = new Set();
    old.forEach((o) => (o.sg.extra_material_refs || []).forEach((r) => spare.add(r)));
    const lanes = Array.from(new Set(old.map((o) => o.t)));
    lanes.forEach((t) => { t.segments = t.segments.filter((sg) => !drop.has(sg.id)); });
    made.sort((x, y) => x.sg.target_timerange.start - y.sg.target_timerange.start).forEach((m) => {
      const a = m.sg.target_timerange.start, b = a + m.sg.target_timerange.duration;
      const fits = (t) => t.segments.every((q) => over(a, b, q.target_timerange.start, q.target_timerange.start + q.target_timerange.duration) < 1);
      const list = (m.t ? [m.t] : []).concat(lanes);
      // a frame over the next one (rounding): shorter, not on a new line
      const near = list[0] && list[0].segments.find((q) => q.target_timerange.start < a && q.target_timerange.start + q.target_timerange.duration > a && q.target_timerange.start + q.target_timerange.duration - a <= FR2 && made.some((n) => n.sg === q));
      if (near) { const cut = near.target_timerange.start + near.target_timerange.duration - a; near.target_timerange.duration -= cut; near.source_timerange.duration -= Math.round(cut * near.speed); }
      let t = list.find(fits);
      if (!t) {
        t = Object.assign(clone(sk.videoTrack), { id: uuid(rand), flag: 2, segments: [] });
        d.tracks.splice(d.tracks.map((x) => x.type).lastIndexOf('video') + 1, 0, t);
        lanes.push(t);
      }
      t.segments.push(m.sg);
      t.segments.sort((x, y) => x.target_timerange.start - y.target_timerange.start);
    });
    d.tracks = d.tracks.filter((t) => lanes.indexOf(t) < 0 || t.segments.length);
    lanes.forEach((t) => { t.attribute = (t.attribute || 0) & ~2; });         // its eye open again
    const inUse = new Set();
    d.tracks.forEach((t) => (t.segments || []).forEach((sg) => { inUse.add(sg.material_id); (sg.extra_material_refs || []).forEach((r) => inUse.add(r)); }));
    Object.keys(d.materials).forEach((k) => { if (Array.isArray(d.materials[k])) d.materials[k] = d.materials[k].filter((x) => !x || !spare.has(x.id) || inUse.has(x.id)); });
    d.materials.videos = d.materials.videos.filter((v) => !isLayerPath(v.path) || inUse.has(v.id)).concat([mat]);
    return { draft: d, clips: made.length, off: out.off.length, rec: { main: now, here, t0, clips: out.clips, off: out.off } };
  }
  // the look is Plain now: CapCut's own text can show it, the drawing goes
  function dropLayer(draft) {
    const d = clone(draft), ids = new Set(layerSegs(d).map((x) => x.sg.id));
    d.tracks.forEach((t) => { if (t.type === 'video' && (t.segments || []).some((sg) => ids.has(sg.id))) { t.segments = t.segments.filter((sg) => !ids.has(sg.id)); if (!t.segments.length) t.gone = 1; } });
    d.tracks = d.tracks.filter((t) => !t.gone);
    d.materials.videos = d.materials.videos.filter((v) => !isLayerPath(v.path));
    return d;
  }
  // a line break typed in CapCut's text line = "break the caption here".
  // Returns [{ start, end, text, at }]: after which word, and when (CapCut's clock)
  function newBreaks(draft, sent) {
    const out = [], texts = (draft.materials && draft.materials.texts) || [];
    const at = (s) => { const l = String(s || '').split(/\n/).map((x) => x.split(/\s+/).filter(Boolean).length); let n = 0; return l.slice(0, -1).map((k) => (n += k)); };
    if (sent) ourTracks(draft).forEach((t) => (t.segments || []).forEach((sg) => {
      if (!Object.prototype.hasOwnProperty.call(sent, sg.id)) return;
      const m = texts.find((x) => x.id === sg.material_id), now = m ? textOf(m) : '', was = at(sent[sg.id]), words = now.split(/\s+/).filter(Boolean).length;
      const n = at(now).filter((k) => k > 0 && k < words && was.indexOf(k) < 0), r = sg.target_timerange || {};
      if (n.length) out.push({ start: r.start || 0, end: (r.start || 0) + (r.duration || 0), text: now, at: n });
    }));
    return out;
  }
  // where in the Studio's captions that is: [caption, letter], the last first
  function breaksInCues(cues, breaks, map) {
    const out = [];
    (breaks || []).forEach((b) => {
      const words = b.text.split(/\s+/).filter(Boolean), at = mapSpan(map, b.start, b.end);
      let best = null, score = 0;
      (cues || []).forEach((c, i) => {
        const have = String(c.text).split(/\s+/).filter(Boolean).map((w) => w.replace(/\*/g, ''));
        const n = at.reduce((s, m) => s + over(c.start * US, c.end * US, m[2], m[3]), 0);
        for (let k = 0; k + words.length <= have.length; k++) if (n > score && words.every((w, j) => w === have[k + j])) { best = [i, k]; score = n; break; }
      });
      if (!best) return;
      b.at.forEach((k) => {
        const re = /\S+/g, t = String(cues[best[0]].text);
        let m = null;
        for (let j = 0; j < best[1] + k; j++) m = re.exec(t);
        if (m && /\S/.test(t.slice(m.index + m[0].length))) out.push([best[0], m.index + m[0].length]);
      });
    });
    return out.sort((x, y) => y[0] - x[0] || y[1] - x[1]);
  }
  // the text line under the drawing: its eye closed
  function hideText(draft) {
    ourTracks(draft).forEach((t) => { t.attribute = (t.attribute || 0) | 2; (t.segments || []).forEach((sg) => { sg.track_attribute = (sg.track_attribute || 0) | 2; }); });
    return draft;
  }
  // words changed in CapCut's text line, back into the Studio's captions.
  // edits: userEdits() of CapCut's project; map: CapCut's clock -> ours.
  // Changes `cues` in place; returns the edits that found their words.
  function editsToCues(cues, edits, map) {
    const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), done = [];
    (edits || []).forEach((e) => {
      const at = mapSpan(map, e.start, e.end), was = String(e.was || '').split(/\s+/).filter(Boolean);
      if (!at.length || !was.length) return;
      const re = new RegExp('(^|\\s)(\\*?)' + was.map(esc).join('\\*?\\s+\\*?') + '(\\*?)(?=\\s|$)');
      const hit = (cues || []).map((c) => [c, at.reduce((n, m) => n + over(c.start * US, c.end * US, m[2], m[3]), 0)])
        .filter((x) => x[1] > 0 && re.test(x[0].text)).sort((x, y) => y[1] - x[1])[0];
      if (!hit) return;
      const c = hit[0], n = String(c.text).split(/\s+/).filter(Boolean).length, now = String(e.text).replace(/\s+/g, ' ').trim();
      c.text = String(c.text).replace(re, (m, sp, a, b) => sp + (a && b && now ? a + now + b : now)).replace(/ {2,}/g, ' ').trim();
      if (Array.isArray(c.wt) && String(c.text).split(/\s+/).filter(Boolean).length !== n) delete c.wt;
      done.push(e);
    });
    return done;
  }
  // a project name not used yet in the drafts folder: "<name>", "<name> (2)", ...
  function freeName(base, taken) {
    const clean = String(base || '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Amharic Captions';
    const low = (taken || []).map((x) => String(x).toLowerCase());
    if (low.indexOf(clean.toLowerCase()) < 0) return clean;
    for (let i = 2; ; i++) { const n = clean + ' (' + i + ')'; if (low.indexOf(n.toLowerCase()) < 0) return n; }
  }

  const api = { mainOf, timeMap, mapSpan, layerRecord, layerSegs, updateLayer, dropLayer, newBreaks, breaksInCues, hideText, editsToCues, isLayerPath, layerSpans, addLayer, MOVE, lightKeys, phraseCues, keyWord, PHRASE, editDraft, ccTitleSize, titleTrack, TITLES_NAME, clipPlace, ccSize, STYLE_SIZE, PRO, CC_ANIMS, ccAnimEntry, twoLines, fitLines, lineRoom, fontEm, textEm, FONT_EM, newDraft, freeName, TEMPLATE, NAME, uuid, rgb, placements, placeCue, styledText, contentOf, lookFor, GRAD, canGradient, customDrafts, buildTrack, buildTrackAll, videosOf, addTrack, chosenAnims, spreadAnims, fitAnims, sentMap, userEdits, keepEdits, wordPairs, textOf, expectedSent, removeOurs, ourTracks, summary, normPath };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AmhCapCut = api;
})(typeof window !== 'undefined' ? window : this);
