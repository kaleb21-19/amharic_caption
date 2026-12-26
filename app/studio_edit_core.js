/*
 * studio_edit_core.js — Amharic Captions Studio editor (1.20.0): the edit
 * itself, pure (no DOM, no bridge). Loaded before studio_edit.js
 * (window.AmhEdit) and requireable from Node (tools/test/test_edit.js).
 *
 * The main track is "magnetic" (like CapCut): its clips play one after the
 * other with no gaps; a clip = a piece of a media file { id, m, in, out,
 * scale, x, y, volume, speed, tr (transition INTO it), col (colour) }.
 * Edit time = position in the finished video; a clip lasts (out-in)/speed.
 *
 * Captions belong to the SOURCE: S = { mediaId: [cues in that file's time] }.
 * What the editor sees and edits is derived for the edit (deriveCaptions);
 * every change made there goes back to the source (syncBack) — so a trim,
 * an undo or moving a clip never loses a fixed word.
 */
'use strict';
(function (root) {
  const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
  const MIN = 0.1;                                   // shortest clip, seconds
  // a clip's speed (1.24.0): 0.25x - 4x; its edit length is (out - in) / speed
  const sp = (c) => { const v = Number(c && c.speed); return v > 0 ? Math.max(0.25, Math.min(4, v)) : 1; };
  const clipLen = (c) => Math.max(0, c.out - c.in) / sp(c);

  // ── the main track ───────────────────────────────────────────────────────
  function layout(clips) {
    let t = 0;
    return (clips || []).map((c) => { const d = clipLen(c); const o = Object.assign({}, c, { s: r3(t), e: r3(t + d) }); t += d; return o; });
  }
  const total = (clips) => r3((clips || []).reduce((n, c) => n + clipLen(c), 0));
  // the clip at edit time t (the last one at the very end) and the file's second there
  function locate(clips, t) {
    const L = layout(clips);
    if (!L.length) return null;
    let i = L.findIndex((c) => t >= c.s && t < c.e);
    if (i < 0) i = t < 0 ? 0 : L.length - 1;
    const c = L[i];
    const src = Math.max(c.in, Math.min(c.out, c.in + (t - c.s) * sp(c)));
    return { i, clip: c, src };
  }
  // every edit time that shows second `src` of media m
  function sourceToEdit(clips, m, src) {
    return layout(clips).filter((c) => c.m === m && src >= c.in && src < c.out).map((c) => r3(c.s + (src - c.in) / sp(c)));
  }
  // split the clip under t in two; nothing at a clip edge
  function splitAt(clips, t, newId) {
    const L = layout(clips);
    const i = L.findIndex((c) => t > c.s + MIN / 2 && t < c.e - MIN / 2);
    if (i < 0) return clips;
    const c = clips[i];
    const cut = r3(c.in + (t - L[i].s) * sp(c));
    const a = Object.assign({}, c, { out: cut });
    const b = Object.assign({}, c, { id: newId, in: cut });
    return clips.slice(0, i).concat([a, b], clips.slice(i + 1));
  }
  const removeClip = (clips, id) => clips.filter((c) => c.id !== id);
  // drag a clip's start / end edge to the file's second `src` (inside the file)
  function trimClip(clips, id, edge, src, mediaDur) {
    return clips.map((c) => {
      if (c.id !== id) return c;
      if (edge === 'in') return Object.assign({}, c, { in: r3(Math.max(0, Math.min(c.out - MIN, src))) });
      return Object.assign({}, c, { out: r3(Math.min(mediaDur == null ? Infinity : mediaDur, Math.max(c.in + MIN, src))) });
    });
  }
  // ⇆ 1.94.99 roll: the cut between clip a and the next one moves by d
  // seconds of the edit - a ends later, the next starts later in its file;
  // the edit keeps its length. d is held so both stay real (no clip under
  // MIN, never past either file's ends).
  function rollCut(clips, idA, d, durA, durB) {
    const i = clips.findIndex((c) => c.id === idA);
    if (i < 0 || i >= clips.length - 1) return clips;
    const a = clips[i], b = clips[i + 1];
    const ka = sp(a), kb = sp(b);
    const DA = durA == null ? Infinity : durA;
    const hi = Math.min((DA - a.out) / ka, (b.out - MIN - b.in) / kb);
    const lo = Math.max(-(a.out - a.in - MIN) / ka, -b.in / kb);
    const dd = Math.max(Math.min(lo, 0), Math.min(Math.max(hi, 0), Number(d) || 0));
    if (!dd) return clips;
    const out = clips.slice();
    out[i] = Object.assign({}, a, { out: r3(a.out + dd * ka) });
    out[i + 1] = Object.assign({}, b, { in: r3(b.in + dd * kb) });
    return out;
  }
  function moveClip(clips, id, toIndex) {
    const from = clips.findIndex((c) => c.id === id);
    if (from < 0) return clips;
    const out = clips.slice();
    const [c] = out.splice(from, 1);
    out.splice(Math.max(0, Math.min(out.length, toIndex)), 0, c);
    return out;
  }
  // where to drop a dragged clip: the gap nearest to edit time t
  function dropIndex(clips, id, t) {
    const L = layout(clips.filter((c) => c.id !== id));
    for (let i = 0; i < L.length; i++) if (t < (L[i].s + L[i].e) / 2) return i;
    return L.length;
  }
  // cut a range of the edit out of the main track (✂ Clean up "cut them")
  function cutRange(clips, a, b, idGen) {
    let out = splitAt(clips, a, idGen());
    out = splitAt(out, b, idGen());
    const L = layout(out);
    return out.filter((c, i) => !(L[i].s >= a - 1e-3 && L[i].e <= b + 1e-3));
  }
  // 1.95.112: what was heard in the files (runtime/amh_pauses.py: speech and
  // breaths, file seconds) on the edit's own clock -> { len, speech, breaths,
  // solid } for pausesFrom. solid: a photo or a silent video is never a pause.
  function heardOnEdit(clips, media, heard) {
    const out = { len: total(clips), speech: [], breaths: [], solid: [] };
    layout(clips).forEach((c) => {
      const m = media[c.m], h = heard[c.m];
      if (!m || m.image || !m.audio || !h) { out.solid.push([c.s, c.e]); return; }
      const k = sp(c);
      const put = (list, to) => list.forEach(([a, b]) => {
        const s = Math.max(a, c.in), e = Math.min(b, c.out);
        if (e > s) to.push([c.s + (s - c.in) / k, c.s + (e - c.in) / k]);
      });
      put(h.speech || [], out.speech);
      put(h.breaths || [], out.breaths);
    });
    return out;
  }
  // move a range of the edit [a, b] so it starts at edit time t (1.34: drag a
  // sentence in the Script view). t inside the range: nothing changes.
  function moveRange(clips, a, b, t, idGen) {
    if (!(b - a > MIN / 2) || (t > a + 1e-3 && t < b - 1e-3)) return clips;
    let out = splitAt(clips, a, idGen());
    out = splitAt(out, b, idGen());
    out = splitAt(out, t, idGen());
    const L = layout(out);
    const inside = (i) => L[i].s >= a - 1e-3 && L[i].e <= b + 1e-3;
    const moving = out.filter((c, i) => inside(i));
    if (!moving.length) return clips;
    const rest = [], startOf = [];
    out.forEach((c, i) => { if (!inside(i)) { rest.push(c); startOf.push(L[i].s); } });
    let at = startOf.findIndex((s) => s >= t - 1e-3);
    if (at < 0) at = rest.length;
    return rest.slice(0, at).concat(moving, rest.slice(at));
  }

  // only the part [a, b] of an edit (1.71: export the marked part): the main
  // track cut to it, every item clipped to it and moved to start at 0 — a
  // song or B-roll that began before `a` goes on from where it was at `a`
  function rangeState(st, a, b) {
    const T = total(st.clips);
    a = Math.max(0, Math.min(T, Number(a) || 0));
    b = Math.max(a, Math.min(T, b == null ? T : Number(b)));
    if (b - a < MIN) return st;
    let c = st.clips;
    let n = 0;
    const id = () => 'rg' + (++n);
    if (b < T - 1e-3) c = cutRange(c, b, T, id);
    if (a > 1e-3) c = cutRange(c, 0, a, id);
    const clip = (list) => (list || []).map((o) => {
      const s = Number(o.start) || 0, e = s + ovLen(o);
      if (e <= a + 1e-3 || s >= b - 1e-3) return null;
      const ns = Math.max(s, a), ne = Math.min(e, b);
      const i0 = (Number(o.in) || 0) + (ns - s);
      return Object.assign({}, o, { start: r3(ns - a), in: r3(i0), out: r3(i0 + ne - ns) });
    }).filter(Boolean);
    return Object.assign({}, st, { clips: c, ovl: clip(st.ovl), txt: clip(st.txt), mus: clip(st.mus), zm: clip(st.zm) });
  }

  // put clips into the main track at edit time t (paste / duplicate, 1.70)
  function insertClips(clips, t, add, idGen) {
    const out = splitAt(clips, t, idGen());
    const L = layout(out);
    let at = L.findIndex((c) => c.s >= t - 1e-3);
    if (at < 0) at = out.length;
    return out.slice(0, at).concat(add, out.slice(at));
  }

  // ── items follow the video (1.70) ────────────────────────────────────────
  // A zoom, B-roll, text or sound sits on a moment of the VIDEO (a word), not
  // on a clock time. When the main track changes (a cut, a deleted clip, a
  // sentence moved, a trim, a speed), each item goes where its moment went.
  // keptSegs: the old edit's pieces that still exist, and where they are now.
  // skip: ids of clips that were just pasted in (never where old words went)
  function keptSegs(oldC, newC, skip) {
    const Lo = layout(oldC), Ln = layout(newC), segs = [];
    Lo.forEach((p) => {
      Ln.forEach((q) => {
        if (q.m !== p.m || (skip && skip.indexOf(q.id) >= 0)) return;
        const a = Math.max(p.in, q.in), b = Math.min(p.out, q.out);
        if (b - a < 1e-3) return;
        segs.push({ a: p.s + (a - p.in) / sp(p), b: p.s + (b - p.in) / sp(p), src: a, p, q, same: p.id === q.id });
      });
    });
    return segs.sort((x, y) => x.a - y.a);
  }
  // old edit time t -> { t: new edit time, kept: still in the edit }; a cut
  // moment lands where the cut is now (the next moment that is still there)
  function mapRaw(segs, t, newTotal) {
    const here = segs.filter((s) => t >= s.a - 1e-4 && t <= s.b + 1e-4);
    if (here.length) {
      const at = (s) => s.q.s + (s.src + (Math.min(s.b, Math.max(s.a, t)) - s.a) * sp(s.p) - s.q.in) / sp(s.q);
      // the same file twice (a copied clip): its own piece, else the nearest
      here.sort((x, y) => (y.same - x.same) || (Math.abs(at(x) - t) - Math.abs(at(y) - t)));
      // k: new seconds per old second there (a clip made faster or slower)
      return { t: at(here[0]), kept: true, k: sp(here[0].p) / sp(here[0].q) };
    }
    const next = segs.find((s) => s.a > t);
    return { t: next ? next.q.s + (next.src - next.q.in) / sp(next.q) : newTotal, kept: false };
  }
  const mapTime = (segs, t, newTotal) => { const r = mapRaw(segs, t, newTotal); return Object.assign(r, { t: r3(r.t) }); };
  // the items of one track after the main track changed from oldC to newC.
  // keepAll (music): never removed or shortened, only moved.
  function followClips(oldC, newC, items, keepAll, skip) {
    if (!items || !items.length || JSON.stringify(oldC) === JSON.stringify(newC)) return items;
    const segs = keptSegs(oldC, newC, skip), T = total(newC);
    const out = [];
    items.forEach((o) => {
      const s = Number(o.start) || 0, len = ovLen(o), e = s + len;
      const ms = mapRaw(segs, s, T);
      const alive = segs.some((g) => g.b > s + 1e-3 && g.a < e - 1e-3);
      if (!alive && !keepAll && s < total(oldC)) return;      // its words were cut: it goes too
      const me = mapRaw(segs, Math.max(s, e - 1e-3), T);
      const ne = me.kept ? me.t + 1e-3 * me.k : me.t;        // a cut end is exact already
      let nl = len;
      // a cut inside it makes it shorter; a move or a slower clip never longer
      if (!keepAll && ne > ms.t + 0.05 && ne - ms.t < len - 1e-3) nl = r3(ne - ms.t);
      const ns = r3(Math.max(0, Math.min(ms.t, Math.max(0, T - Math.min(nl, MIN)))));
      if (Math.abs(ns - s) < 1e-4 && Math.abs(nl - len) < 1e-4) { out.push(o); return; }
      out.push(Object.assign({}, o, { start: ns, out: r3((Number(o.in) || 0) + nl) }));
    });
    return out;
  }

  // ── 🎥 several cameras, one talk (1.95.24) ────────────────────────────────
  // A clip plays the file with the best sound (c.m) and can SHOW another
  // camera: cam { m, off } - second t of c.m is second t + off of cam.m. A cut,
  // a move, a trim or a new speed keeps the lips in step by itself, and the
  // captions stay on the sound's file.
  // The clip as its picture is: the other camera's file and seconds (the clip
  // itself when that camera was not filming then).
  function picClip(c, media) {
    const k = c && c.cam;
    const m = k && media && media[k.m];
    if (!m || !m.video || c.revOf) return c;
    const off = Number(k.off) || 0;
    const a = c.in + off, b = c.out + off;
    if (a < -0.02 || (m.dur != null && b > m.dur + 0.1)) return c;
    return Object.assign({}, c, { m: k.m, in: r3(Math.max(0, a)), out: r3(b) });
  }
  // neighbours that are one unbroken stretch of the same file (a shot change or
  // a plain split between them): one piece for the captions, so a caption is
  // never torn in two by a camera change
  function stretches(clips) {
    const out = [];
    layout(clips).forEach((c) => {
      const p = out[out.length - 1];
      if (p && p.m === c.m && Math.abs(p.out - c.in) < 1e-3 && sp(p) === sp(c)) { p.out = c.out; p.e = c.e; return; }
      out.push(Object.assign({}, c));
    });
    return out;
  }
  const camKey = (c) => { const o = Object.assign({}, c); ['id', 'in', 'out', 'cam', 'rf', 'rfk', '_j'].forEach((k) => delete o[k]); Object.keys(o).forEach((k) => { if (o[k] == null) delete o[k]; }); return JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]])); };
  // the camera changes taken out again (one clip where they were)
  function joinCams(clips, m) {
    const out = [];
    (clips || []).forEach((c) => {
      const p = out[out.length - 1];
      const tr0 = Object.assign({}, c, { tr: p ? p.tr : null });
      if (p && c.m === m && p.m === m && !c.tr && Math.abs(p.out - c.in) < 1e-3 && (p.cam || c.cam || p._j) && camKey(p) === camKey(tr0)) { p.out = c.out; p.cam = null; p._j = 1; return; }
      out.push(Object.assign({}, c));
    });
    return out.map((c) => { const j = c._j; delete c._j; return c.m === m && (c.cam || j) ? Object.assign(c, { cam: null, rf: null, rfk: null }) : c; });
  }
  const CAM_PACE = { calm: { min: 6, max: 20, avg: 11 }, normal: { min: 3.2, max: 12, avg: 6.5 }, fast: { min: 2, max: 7, avg: 3.6 } };
  const pct = (list, q) => { const s = list.slice().sort((x, y) => x - y); return s.length ? s[Math.max(0, Math.min(s.length - 1, Math.round(q * (s.length - 1))))] : 0; };
  // Who speaks: two cameras whose own microphones hear the two people unlike.
  // lev: { id: [dB | null, ...] } at hz a second -> null (not clear), or
  // { pair: [a, b], who: Int8Array (0 = a, 1 = b, -1 = silence) }
  function camSpeakers(lev, ids, speech) {
    let best = null;
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const A = lev[ids[i]] || [], B = lev[ids[j]] || [];
      const n = Math.min(A.length, B.length);
      const d = new Float64Array(n).fill(NaN);
      const vals = [];
      for (let k = 0; k < n; k++) {
        if (!speech[k]) continue;
        let x = 0, w = 0;
        for (let q = Math.max(0, k - 3); q <= Math.min(n - 1, k + 3); q++) if (speech[q] && A[q] != null && B[q] != null) { const g = Math.pow(10, Math.max(A[q], B[q]) / 20) + 1e-6; x += (A[q] - B[q]) * g; w += g; }
        if (w) { d[k] = x / w; vals.push(d[k]); }
      }
      if (vals.length < 100) continue;
      let lo = pct(vals, 0.1), hi = pct(vals, 0.9);
      let L1 = [], H1 = [];
      for (let t = 0; t < 12; t++) {
        const mid = (lo + hi) / 2;
        L1 = vals.filter((v) => v < mid); H1 = vals.filter((v) => v >= mid);
        if (!L1.length || !H1.length) break;
        lo = L1.reduce((x, y) => x + y, 0) / L1.length; hi = H1.reduce((x, y) => x + y, 0) / H1.length;
      }
      const share = Math.min(L1.length, H1.length) / vals.length;
      const sd = Math.sqrt((L1.reduce((x, v) => x + (v - lo) * (v - lo), 0) + H1.reduce((x, v) => x + (v - hi) * (v - hi), 0)) / vals.length) + 1e-9;
      if (share < 0.1 || hi - lo < 4 || (hi - lo) / sd < 3) continue;
      if (!best || hi - lo > best.gap) best = { gap: hi - lo, pair: [ids[i], ids[j]], d, mid: (lo + hi) / 2 };
    }
    if (!best) return null;
    const who = new Int8Array(best.d.length).fill(-1);
    for (let k = 0; k < who.length; k++) if (!isNaN(best.d[k])) who[k] = best.d[k] >= best.mid ? 0 : 1;
    return { pair: best.pair, who };
  }
  // The shots: which camera is shown when, in the sound file's seconds.
  // o: { dur, hz, snd (the sound file's id), lev: {id: [dB]}, cams: [{ id,
  // from, to }] (the pictures, and when each was filming), pace }
  // -> { by: 'voice' | 'rhythm', shots: [{ a, b, id }] }
  function camShots(o) {
    const P = CAM_PACE[o.pace] || CAM_PACE.normal;
    const hz = o.hz || 10, dur = o.dur, cams = o.cams || [];
    if (!cams.length || !(dur > 0)) return { by: 'rhythm', shots: [] };
    const base = (o.lev && o.lev[o.snd]) || [];
    const known = base.filter((v) => v != null);
    const floor = pct(known, 0.04), top = pct(known, 0.95);
    const thr = floor + (top - floor) * 0.4;
    const n = Math.ceil(dur * hz);
    const speech = [];
    for (let k = 0; k < n; k++) speech.push(base[k] != null && top - floor > 6 && base[k] > thr);
    const covers = (c, a, b) => a >= c.from - 0.02 && b <= c.to + 0.02;
    const covId = (id, a, b) => { const c = cams.find((x) => x.id === id); return !!c && covers(c, a, b); };
    // the breaths: where a shot change feels natural (just before the voice comes back)
    const gaps = [];
    for (let k = 1, q = 0; k < n; k++) {
      if (!speech[k]) { q++; continue; }
      if (q >= Math.max(2, Math.round(0.25 * hz))) gaps.push({ t: Math.max(0.1, (k - 1) / hz), w: Math.min(1, q / hz) });
      q = 0;
    }
    const spk = camSpeakers(o.lev || {}, cams.map((c) => c.id).filter((id) => o.lev && o.lev[id]), speech);
    // a camera starting or stopping is a cut too
    const edges = [];
    cams.forEach((c) => [c.from, c.to].forEach((t) => { if (t > 0.5 && t < dur - 0.5) edges.push(t); }));
    edges.sort((x, y) => x - y);
    const raw = [];
    const push = (a, b, id) => { const p = raw[raw.length - 1]; if (b - a < 0.02) return; if (p && p.id === id) p.b = b; else raw.push({ a, b, id }); };
    const best = (a, b, not, k) => {
      const ok = cams.filter((c) => c.id !== not && covers(c, a, b));
      if (ok.length) return ok[(k || 0) % ok.length].id;
      const any = cams.find((c) => covers(c, a, b));
      return any ? any.id : null;
    };
    const vary = [1, 0.72, 1.28, 0.86, 1.14, 0.64, 1.36];
    let vi = 0, rr = 0;
    // one stretch [a, b] cut at the breaths, about `avg` seconds a shot; pick(i, a, b, last) = the camera
    const rhythm = (a, b, pick) => {
      let t = a, last = null, i = 0;
      while (t < b - 0.05) {
        const want = t + P.avg * vary[vi++ % vary.length];
        let e = b;
        if (b - t > P.avg * 0.6 + P.min) {
          let g = null, gs = -1e9;
          gaps.forEach((x) => {
            if (x.t < t + P.min || x.t > Math.min(t + P.max, b - P.min)) return;
            const s = x.w * 2 - Math.abs(x.t - want) / P.avg;
            if (s > gs) { gs = s; g = x; }
          });
          e = g ? g.t : (b - t > P.max ? Math.min(b - P.min, Math.max(t + P.min, want)) : b);
        }
        const id = pick(i++, t, e, last);
        push(t, e, id); last = id; t = e;
      }
    };
    const cuts = [0].concat(edges, [dur]).filter((x, i, l) => !i || x - l[i - 1] > 0.05);
    for (let s = 0; s + 1 < cuts.length; s++) {
      const a = cuts[s], b = cuts[s + 1];
      if (spk && spk.pair.every((id) => covId(id, a, b))) {
        // the turns: who is heard over about a second
        const turns = [];
        const R = Math.round(0.8 * hz);
        let cur = null;
        for (let k = Math.floor(a * hz); k < Math.ceil(b * hz); k++) {
          let v = 0, w = 0;
          for (let q = Math.max(0, k - R); q <= Math.min(n - 1, k + R); q++) if (spk.who[q] >= 0) { v += spk.who[q] ? 1 : -1; w++; }
          const who = w < 2 || Math.abs(v) < w * 0.3 ? cur : (v > 0 ? 1 : 0);
          if (who == null) continue;
          if (who !== cur) {
            // exactly where the new voice starts
            let at = k, top2 = -1e9, sc = 0;
            const q0 = Math.max(Math.floor(a * hz), k - 2 * R), q1 = Math.min(n - 1, k + 2 * R);
            for (let q = q0; q <= q1; q++) if (spk.who[q] === who) sc++;
            for (let q = q0; q <= q1; q++) {
              if (spk.who[q] === who && sc > top2) { top2 = sc; at = q; }
              if (spk.who[q] === who) sc--; else if (spk.who[q] >= 0) sc++;
            }
            turns.push({ a: turns.length ? Math.max(a, at / hz - 0.1) : a, who }); cur = who;
          }
        }
        if (!turns.length) turns.push({ a, who: 0 });
        turns.forEach((t, i) => { t.b = i + 1 < turns.length ? turns[i + 1].a : b; });
        // an "hm" or a laugh is not a shot: the other one keeps the picture
        for (let guard = 0; guard < 5000; guard++) {
          const i = turns.findIndex((t, q) => turns.length > 1 && t.b - t.a < Math.min(P.min, 2.4) && (q > 0 || turns.length > 1));
          if (i < 0) break;
          const t = turns[i];
          if (i > 0) { turns[i - 1].b = t.b; turns.splice(i, 1); } else { turns[1].a = t.a; turns.splice(0, 1); }
          for (let q = turns.length - 1; q > 0; q--) if (turns[q].who === turns[q - 1].who) { turns[q - 1].b = turns[q].b; turns.splice(q, 1); }
        }
        turns.forEach((t) => {
          const own = spk.pair[t.who], other = spk.pair[1 - t.who];
          const wide = cams.filter((c) => spk.pair.indexOf(c.id) < 0 && covers(c, t.a, t.b)).map((c) => c.id);
          if (t.b - t.a <= P.max) { push(t.a, t.b, own); return; }
          // a long answer: the speaker, now and then everyone (or the listener) for a moment
          let x = t.a;
          while (t.b - x > P.max) {
            const pickGap = (from, to) => { const g = gaps.filter((q) => q.t >= from && q.t <= to); return g.length ? g[Math.floor(g.length / 2)].t : (from + to) / 2; };
            const e = pickGap(x + P.max * 0.6, x + P.max);
            push(x, e, own);
            const e2 = Math.min(t.b, pickGap(e + P.min * 0.8, e + P.min * 1.3));
            push(e, e2, wide.length ? wide[rr++ % wide.length] : other);
            x = e2;
          }
          push(x, t.b, own);
        });
      } else {
        const p = raw[raw.length - 1];
        let last = p ? p.id : null;
        rhythm(a, b, (i, x, y) => { last = i || last ? best(x, y, last, cams.length > 2 ? rr++ : 0) : best(x, y, null); return last; });
      }
    }
    // no flash shots: one shorter than the least joins its neighbour that was filming
    const least = Math.min(P.min, 1.2);
    for (let i = 0; i < raw.length && raw.length > 1; i++) {
      const q = raw[i];
      if (q.b - q.a >= least) continue;
      const p = raw[i - 1], x = raw[i + 1];
      if (p && covId(p.id, p.a, q.b)) { p.b = q.b; raw.splice(i, 1); i -= 1; } else if (x && covId(x.id, q.a, x.b)) { x.a = q.a; raw.splice(i, 1); i -= 1; }
    }
    const shots = [];
    raw.forEach((q) => { const p = shots[shots.length - 1]; if (p && p.id === q.id) p.b = q.b; else shots.push(q); });
    return { by: spk ? 'voice' : 'rhythm', shots: shots.map((q) => ({ a: r3(q.a), b: r3(q.b), id: q.id })) };
  }
  // the second of camera `s` (media[..].sync) at second t of its sound file
  const camOff = (s, t) => r3((Number(s && s.off) || 0) + (Number(s && s.ppm) || 0) * 1e-6 * t);
  // The main track with its cameras: every stretch of the sound file shows the
  // shots' cameras. Clips of the other cameras lying on the track give way: one
  // that shows a moment the track does not have yet stays (with the good sound).
  // sync: { id: { m, off, ppm } } -> { clips, old } (old: for followClips)
  function applyCams(clips, snd, sync, shots, media, idGen) {
    const dur = media[snd] && media[snd].dur != null ? media[snd].dur : Infinity;
    let list = joinCams(clips, snd);
    const have = list.filter((c) => c.m === snd).map((c) => [c.in, c.out]);
    const old = [];
    const kept = [];
    list.forEach((c) => {
      const s = sync[c.m];
      if (!s || c.m === snd) { kept.push(c); old.push(c); return; }
      const off = camOff(s, c.in);
      const a = r3(Math.max(0, c.in - off)), b = r3(Math.min(dur, c.out - off));
      const twice = have.reduce((x, [p, q]) => x + Math.max(0, Math.min(b, q) - Math.max(a, p)), 0);
      if (b - a < MIN || twice > (b - a) * 0.5) { old.push(c); return; }
      have.push([a, b]);
      const n = Object.assign({}, c, { m: snd, in: a, out: b, rf: null, rfk: null });
      kept.push(n); old.push(n);
    });
    const out = [];
    kept.forEach((c) => {
      if (c.m !== snd || c.revOf) { out.push(c); return; }
      const k = sp(c);
      let parts = shots.filter((q) => Math.min(q.b, c.out) - Math.max(q.a, c.in) > 1e-3).map((q) => ({ a: Math.max(q.a, c.in), b: Math.min(q.b, c.out), id: q.id }));
      // a sliver left by an earlier cut goes with its neighbour
      for (let i = 0; i < parts.length && parts.length > 1; i++) {
        if ((parts[i].b - parts[i].a) / k >= 0.6) continue;
        if (i > 0) parts[i - 1].b = parts[i].b; else parts[1].a = parts[0].a;
        parts.splice(i, 1); i -= 1;
      }
      if (!parts.length) parts = [{ a: c.in, b: c.out, id: snd }];
      parts[0].a = c.in; parts[parts.length - 1].b = c.out;
      parts.forEach((q, i) => {
        const cam = q.id === snd || !sync[q.id] ? null : { m: q.id, off: camOff(sync[q.id], (q.a + q.b) / 2) };
        const n = Object.assign({}, c, { id: i ? idGen() : c.id, in: r3(q.a), out: r3(q.b), cam });
        if (i) n.tr = null;
        out.push(n);
      });
    });
    return { clips: out, old };
  }

  // ── captions follow the edit ─────────────────────────────────────────────
  // the words of one caption with times (exact when the engine gave them,
  // else shared by letters) — same rule as the panel's core cleanupWords
  function words(c) {
    const parts = String(c.text || '').replace(/\n/g, ' ').split(/\s+/).filter(Boolean);
    if (!parts.length) return [];
    const wt = Array.isArray(c.wt) && c.wt.length === parts.length ? c.wt : null;
    if (wt) return parts.map((w, k) => ({ w, k, s: wt[k][0], e: wt[k][1], x: true }));
    const weight = parts.map((w) => Array.from(w.replace(/[~*]/g, '')).length + 1);
    const sum = weight.reduce((a, b) => a + b, 0);
    const span = Math.max(0, c.end - c.start);
    let t = c.start;
    return parts.map((w, k) => { const d = span * weight[k] / sum; const o = { w, k, s: t, e: t + d, x: false }; t += d; return o; });
  }
  // a caption made of some of its words, times from those words
  // shift: a number added to the times, or a function (time -> time)
  function fromWords(c, ws, shift) {
    if (!ws.length) return null;
    const f = typeof shift === 'function' ? shift : (x) => x + shift;
    const q = Object.assign({}, c);
    q.text = ws.map((x) => x.w).join(' ');
    q.start = r3(f(ws[0].s)); q.end = r3(f(ws[ws.length - 1].e));
    if (ws.every((x) => x.x)) q.wt = ws.map((x) => [r3(f(x.s)), r3(f(x.e))]); else delete q.wt;
    return q;
  }
  const mid = (x) => (x.s + x.e) / 2;
  const META = ['_m', '_ci', '_id', '_part'];
  const clean = (c) => { const o = Object.assign({}, c); META.forEach((k) => delete o[k]); return o; };
  // S (source captions) -> the captions of the edit, in edit time
  function deriveCaptions(clips, S) {
    const out = [];
    stretches(clips).forEach((c) => {
      const k = sp(c);
      const shift = (x) => c.s + (x - c.in) / k;           // file time -> edit time
      (S[c.m] || []).forEach((q, ci) => {
        if (q.end <= c.in || q.start >= c.out) return;
        let d;
        if (q.start >= c.in - 1e-6 && q.end <= c.out + 1e-6) {
          d = Object.assign(clean(q), { start: r3(shift(q.start)), end: r3(shift(q.end)) });
          if (Array.isArray(q.wt)) d.wt = q.wt.map((w) => [r3(shift(w[0])), r3(shift(w[1]))]);
        } else {
          d = fromWords(clean(q), words(q).filter((w) => mid(w) >= c.in && mid(w) < c.out), shift);
          if (!d) return;
          d.start = r3(Math.max(d.start, c.s)); d.end = r3(Math.min(d.end, c.e));
          d._part = 1;
        }
        d._m = c.m; d._ci = ci; d._id = c.id + ':' + ci;
        out.push(d);
      });
    });
    return out;
  }
  // 1.95.117: a word is said, so it is never inside a pause. Its time can be:
  // two words the engine heard as one, with the pause between them
  // («ነውየኦልብላክ», 4.7 s), or times shared by letters (no word times). When the
  // pause was cut, that word left the captions while its sound stayed.
  // Before the cut: such a word gets the time next to the pause where it is.
  // pauses: [{ start, end }] of the edit -> S, only those captions changed.
  function offPauses(clips, S, pauses) {
    const cut = {};
    stretches(clips).forEach((c) => (pauses || []).forEach((p) => {
      const a = Math.max(p.start, c.s), b = Math.min(p.end, c.e), k = sp(c);
      if (b - a > 0.05) (cut[c.m] = cut[c.m] || []).push([c.in + (a - c.s) * k, c.in + (b - c.s) * k]);
    }));
    const N = Object.assign({}, S);
    Object.keys(cut).forEach((m) => {
      const P = cut[m].sort((x, y) => x[0] - y[0]);
      const inP = (w) => P.find(([a, b]) => mid(w) >= a && mid(w) < b);
      if (S[m]) N[m] = S[m].map((q) => { const ws = words(q); return ws.some(inP) ? besidePauses(q, ws, P, inP) : q; });
    });
    return N;
  }
  // the calm view's strip: each caption as a block on w pixels; blocks closer
  // than a pixel and a half are one, so a long video stays a few clear shapes
  function stripBlocks(cues, T, w) {
    const out = [];
    if (!(T > 0) || !(w > 0)) return out;
    (cues || []).forEach((q) => {
      const s = Math.max(0, Number(q.start) || 0), e = Math.min(T, Number(q.end) || 0);
      if (e <= s) return;
      const text = String(q.text || ''), cut = /~[^~]+~/.test(text) && !text.replace(/~[^~]*~/g, '').trim();
      const x = s / T * w, x1 = Math.min(w, Math.max(x + 2, e / T * w)), last = out[out.length - 1];
      if (last && last.cut === cut && x - (last.x + last.w) < 1.5) last.w = Math.max(last.w, x1 - last.x);
      else out.push({ x, w: x1 - x, cut });
    });
    return out;
  }
  function besidePauses(q, ws, P, inP) {
    let out;
    if (ws[0].x) {
      out = ws.map((w) => {
        const p = inP(w);
        if (!p) return w;
        const before = p[0] - w.s, after = w.e - p[1];      // how much of it is outside the pause
        if (Math.max(before, after) > 0.1) return Object.assign({}, w, before >= after ? { e: p[0] } : { s: p[1] });
        // all of it in the pause: next to the caption's other words
        const left = w.k > 0 && ws[0].s < p[0] - 0.1, right = w.k < ws.length - 1 && ws[ws.length - 1].e > p[1] + 0.1;
        if (!left && !right) return w;                       // the whole caption is in the pause: it goes with it
        const l = left && (!right || mid(w) - p[0] <= p[1] - mid(w));
        return Object.assign({}, w, l ? { s: p[0] - 0.1, e: p[0] } : { s: p[1], e: p[1] + 0.1 });
      });
    } else {
      // no word times: the caption's time without its pauses, shared by letters
      const free = [];
      let at = q.start;
      P.forEach(([a, b]) => { if (b <= at || a >= q.end) return; if (a - at > 0.1) free.push([at, a]); at = Math.max(at, b); });
      if (q.end - at > 0.1) free.push([at, q.end]);
      const all = free.reduce((n, [a, b]) => n + b - a, 0), span = q.end - q.start;
      if (!all || !(span > 0)) return q;
      const parts = free.map(() => []);
      ws.forEach((w) => {
        let t = (mid(w) - q.start) / span * all, i = 0;
        while (i < free.length - 1 && t >= free[i][1] - free[i][0]) { t -= free[i][1] - free[i][0]; i += 1; }
        parts[i].push(w);
      });
      out = [];
      parts.forEach((g, i) => {
        const n = g.reduce((x, w) => x + w.e - w.s, 0);
        let t = free[i][0];
        g.forEach((w) => { const d = (free[i][1] - free[i][0]) * (w.e - w.s) / n; out.push(Object.assign({}, w, { s: t, e: t + d })); t += d; });
      });
    }
    const r = Object.assign({}, q, { wt: out.map((w) => [r3(w.s), r3(w.e)]) });
    r.start = Math.min(q.start, r.wt[0][0]); r.end = Math.max(q.end, r.wt[r.wt.length - 1][1]);
    return r;
  }
  // the edit's captions (changed by the editor) -> S again. What the edit
  // does not show of a file stays as it was; what it shows is replaced by
  // what the editor has now (mapped back to the file's time).
  function syncBack(clips, S, D) {
    const L = stretches(clips);
    const spans = {};
    L.forEach((c) => { (spans[c.m] = spans[c.m] || []).push([c.in, c.out]); });
    const shown = (m, t) => (spans[m] || []).some(([a, b]) => t >= a && t < b);
    const NS = {};
    Object.keys(S || {}).forEach((m) => {
      NS[m] = [];
      (S[m] || []).forEach((q) => {
        const ws = words(q);
        if (!spans[m] || !ws.some((w) => shown(m, mid(w)))) { NS[m].push(clean(q)); return; }
        const keep = ws.filter((w) => !shown(m, mid(w)));          // the part the edit does not show
        const rest = fromWords(clean(q), keep, 0);
        if (rest) NS[m].push(rest);
      });
    });
    const seen = {};
    (D || []).forEach((d) => {
      const dw = words(d);
      L.forEach((c) => {
        if (d.end <= c.s || d.start >= c.e) return;
        const inClip = dw.filter((w) => mid(w) >= c.s && mid(w) < c.e);
        const ws = inClip.length ? inClip : (d.start >= c.s && d.start < c.e ? dw : []);
        const back = (t) => c.in + (t - c.s) * sp(c);         // edit time -> file time
        const q = fromWords(clean(d), ws, back);
        if (!q) return;
        if (!inClip.length) { q.start = r3(Math.max(c.in, back(d.start))); q.end = r3(Math.min(c.out, back(d.end))); }
        const k = c.m + '|' + q.start + '|' + q.text;
        if (seen[k]) return;
        seen[k] = 1;
        (NS[c.m] = NS[c.m] || []).push(q);
      });
    });
    Object.keys(NS).forEach((m) => NS[m].sort((a, b) => a.start - b.start || a.end - b.end));
    return NS;
  }


  // ── transitions, speed, colour (1.24.0) ──────────────────────────────────
  // a transition belongs to the clip it goes INTO: tr { type, d }. It is
  // centred on the cut and uses the media just past the cut (the "handles"),
  // so the video keeps its length and the captions do not move; with no media
  // there, the edge frame is held (like Premiere).
  // 1.95.28: 'slideleft' (a push), 'whip', 'zoomin' (cross zoom), 'spin',
  // 'glitch' and 'leak' move like a pro editor's: they start slowly, rush over
  // the cut and settle, with real motion blur. slideleft, whip and wipeleft
  // have a way to go: tr.dir 'l' | 'r' | 'u' | 'd' (l: the new one from the right).
  const TRANSITIONS = ['fade', 'fadeblack', 'fadewhite', 'slideleft', 'wipeleft', 'circleopen', 'zoomin', 'whip', 'spin', 'glitch', 'leak'];
  const TR_LEN = { fade: 0.5, fadeblack: 0.6, fadewhite: 0.4, slideleft: 0.5, wipeleft: 0.5, circleopen: 0.6, zoomin: 0.5, whip: 0.4, spin: 0.5, glitch: 0.3, leak: 0.9 };
  const TR_DIRS = ['l', 'r', 'u', 'd'];
  const TR_WAYS = ['slideleft', 'whip', 'wipeleft'];
  const trWay = (tr) => (tr && TR_DIRS.indexOf(tr.dir) >= 0 ? tr.dir : 'l');
  const TR_SND = { slideleft: 'swish', whip: 'whoosh', zoomin: 'whoosh', spin: 'whoosh', wipeleft: 'swish', circleopen: 'swish', glitch: 'tick' };
  const TR_JIT = [[0, 0], [0.04, -0.02], [-0.055, 0.03], [0.06, 0.04], [-0.04, -0.03], [0.02, 0.01]];
  // how far a push / whip is at p (0-1)
  function trMove(type, p) {
    const n = type === 'whip' ? 5 : 3;
    return p < 0.5 ? Math.pow(2, n - 1) * Math.pow(p, n) : 1 - Math.pow(2 - 2 * p, n) / 2;
  }
  // the whole picture at p: bigger (z), turned (r, degrees), pushed (x, y, share
  // of the canvas); the glow of a light leak (g), its place (gx)
  const TR_CAM = { zoomin: [1.4, 0], spin: [1.4, 38] };
  function trCam(type, p) {
    const o = { z: 1, r: 0, x: 0, y: 0 };
    if (TR_CAM[type]) {
      const u = Math.pow(p < 0.5 ? 2 * p : 2 - 2 * p, 3);
      o.z = 1 + TR_CAM[type][0] * u; o.r = (p < 0.5 ? 1 : -1) * TR_CAM[type][1] * u;
    } else if (type === 'glitch') { const j = TR_JIT[Math.min(5, Math.floor(p * 6))]; o.z = j[0] ? 1.14 : 1; o.x = j[0]; o.y = j[1]; }
    else if (type === 'leak') { o.g = Math.sin(Math.PI * p); o.gx = -0.1 + 1.2 * p; }
    return o;
  }
  // the export: [a] (len seconds so far) goes into [b] over d seconds -> [out]
  function trJoin(parts, a, b, tr, d, len, out, W, H, fps, tag) {
    const type = tr.type, way = trWay(tr), off = len - d;
    if (['slideleft', 'whip', 'zoomin', 'spin', 'glitch', 'leak'].indexOf(type) < 0) {
      const x = type === 'wipeleft' ? { l: 'wipeleft', r: 'wiperight', u: 'wipeup', d: 'wipedown' }[way] : type;
      parts.push('[' + a + '][' + b + ']xfade=transition=' + x + ':duration=' + r5(d) + ':offset=' + r5(off) + '[' + out + ']');
      return;
    }
    const t = tag, n = Math.max(2, Math.round(d * fps));
    const at = (off - 0.25 / fps).toFixed(5);
    const exact = 'settb=1/' + fps + ',setpts=N,fps=' + fps + ',tpad=stop_mode=clone:stop=' + (n + 2);
    const FIX = ',settb=1/' + fps + ',setpts=N,fps=' + fps + ',format=yuv420p';
    // the parts before and after, and the two pictures of the transition itself
    parts.push('[' + a + ']split[' + t + 'a][' + t + 'ax]');
    parts.push('[' + t + 'a]trim=end=' + at + ',setpts=PTS-STARTPTS[' + t + 'h]');
    parts.push('[' + t + 'ax]trim=start=' + at + ',' + exact + ',trim=end_frame=' + n + '[' + t + 'A]');
    parts.push('[' + b + ']split[' + t + 'b][' + t + 'bx]');
    parts.push('[' + t + 'b]trim=start_frame=' + n + ',setpts=PTS-STARTPTS[' + t + 't]');
    parts.push('[' + t + 'bx]trim=end_frame=' + n + ',' + exact + ',trim=end_frame=' + n + '[' + t + 'B]');
    // real motion blur: k pictures in the time of one, then their average
    const many = (k, f) => 'settb=1/' + fps + ',setpts=N,fps=' + fps + ',tpad=stop_mode=clone:stop=1,fps=' + fps * k + ',trim=end_frame=' + n * k + ',' + f +
      (k > 1 ? ",tmix=frames=" + k + ",select='eq(mod(n," + k + ")," + (k - 1) + ")'" : '') + FIX;
    const P = (v, k) => '(' + v + '/' + (n * k) + ')';
    if (type === 'slideleft' || type === 'whip') {
      const k = type === 'whip' ? 24 : 12, q = P('n', k), m = type === 'whip' ? 5 : 3;
      const e = 'if(lt(' + q + ',0.5),' + Math.pow(2, m - 1) + '*pow(' + q + ',' + m + '),1-pow(2-2*' + q + ',' + m + ')/2)';
      const back = way === 'r' || way === 'd', v = way === 'u' || way === 'd', E1 = back ? '(1-' + e + ')' : '(' + e + ')';
      parts.push('[' + t + (back ? 'B' : 'A') + '][' + t + (back ? 'A' : 'B') + ']' + (v ? 'vstack' : 'hstack') + ',' +
        many(k, 'crop=' + W + ':' + H + ":x='" + (v ? '0' : W + '*' + E1) + "':y='" + (v ? H + '*' + E1 : '0') + "'") + '[' + t + 'm]');
    } else if (type === 'leak') {
      const q = '(N/' + n + ')', I = 'sin(PI*' + q + ")*exp(-(pow(X/W-(-0.1+1.2*" + q + '),2)/0.08+pow(Y/H-0.4,2)/0.5))';
      parts.push('color=black:s=64x36:r=' + fps + ':d=' + r5((n + 2) / fps) + ",format=gbrp,geq=r='255*" + I + "':g='130*" + I + "':b='40*" + I + "',scale=" + W + ':' + H + ',setsar=1,trim=end_frame=' + n + '[' + t + 'g]');
      parts.push('[' + t + 'A][' + t + 'B]xfade=transition=fade:duration=' + r5((n - 1) / fps) + ':offset=0,format=gbrp[' + t + 'f]');
      parts.push('[' + t + 'f][' + t + 'g]blend=all_mode=screen:shortest=1' + FIX + '[' + t + 'm]');
    } else {
      // the cut is in the middle, the whole picture moves over it
      const half = Math.floor(n / 2), k = type === 'glitch' ? 1 : 8, q = P('in', k);
      let z, ca = '1', sa = '0', dx = '0', dy = '0';
      if (type === 'glitch') {
        const sl = (i) => '(' + TR_JIT.map((j, w) => [j[i], w]).filter((j) => j[0]).map((j) => j[0] + '*eq(min(5,floor(' + q + '*6)),' + j[1] + ')').join('+') + ')';
        z = 'if(gte(' + q + '*6,1),1.14,1)'; dx = 'W*' + sl(0); dy = 'H*' + sl(1);
      } else {
        const u = 'pow(if(lt(' + q + ',0.5),2*' + q + ',2-2*' + q + '),3)', cam = TR_CAM[type];
        z = '(1+' + cam[0] + '*' + u + ')';
        if (cam[1]) { const A = 'if(lt(' + q + ',0.5),1,-1)*' + r5(cam[1] * Math.PI / 180) + '*' + u; ca = 'cos(' + A + ')'; sa = 'sin(' + A + ')'; }
      }
      const cx = (X, Y) => "'st(0," + z + ');W/2+(' + X + '*W/2*' + ca + '+' + Y + '*H/2*' + sa + '-' + dx + ")/ld(0)'";
      const cy = (X, Y) => "'st(0," + z + ');H/2+(' + Y + '*H/2*' + ca + '-' + X + '*W/2*' + sa + '-' + dy + ")/ld(0)'";
      const c = [[-1, -1], [1, -1], [-1, 1], [1, 1]].map((v, i) => 'x' + i + '=' + cx(v[0], v[1]) + ':y' + i + '=' + cy(v[0], v[1])).join(':');
      const rgb = Math.max(2, Math.round(W * 0.007));
      parts.push('[' + t + 'A]trim=end_frame=' + half + '[' + t + 'A1]');
      parts.push('[' + t + 'B]trim=start_frame=' + half + ',setpts=PTS-STARTPTS[' + t + 'B1]');
      parts.push('[' + t + 'A1][' + t + 'B1]concat=n=2:v=1:a=0,' + many(k, (type === 'glitch' ? "format=gbrp,rgbashift=rh=" + rgb + ':bh=' + -rgb + ":enable='gte(n," + Math.ceil(n / 6) + ")'," : '') + 'perspective=' + c + ':interpolation=linear:eval=frame') + '[' + t + 'm]');
    }
    parts.push('[' + t + 'h][' + t + 'm][' + t + 't]concat=n=3:v=1:a=0,settb=1/' + fps + ',fps=' + fps + '[' + out + ']');
  }
  const r5 = (x) => String(Math.round(x * 1e5) / 1e5);
  function trDur(clips, i) {
    const c = clips[i], a = clips[i - 1];
    if (!c || !a || !c.tr || TRANSITIONS.indexOf(c.tr.type) < 0) return 0;
    const d = Math.min(Number(c.tr.d) || 0.5, 2, clipLen(a), clipLen(c));
    return d >= 0.04 ? r3(d) : 0;
  }
  function atempo(k) {
    const out = [];
    while (k > 2.0001) { out.push('atempo=2'); k /= 2; }
    while (k < 0.4999) { out.push('atempo=0.5'); k /= 0.5; }
    if (Math.abs(k - 1) > 1e-6) out.push('atempo=' + r3(k));
    return out;
  }
  // colour: { look, bright -1..1, contrast 0.5..1.5, sat 0..2, temp -1..1 }
  // -> one 3x3 matrix + one offset (RGB 0-1). The export uses it
  // (colorchannelmixer + lutrgb) and the preview too (an SVG feColorMatrix),
  // so what you see is what you export.
  const LOOKS = {
    none: { bright: 0, contrast: 1, sat: 1, temp: 0 },
    warm: { bright: 0.02, contrast: 1.05, sat: 1.1, temp: 0.6 },
    cool: { bright: 0, contrast: 1.05, sat: 0.95, temp: -0.6 },
    bw: { bright: 0, contrast: 1.15, sat: 0, temp: 0 },
    vivid: { bright: 0.02, contrast: 1.12, sat: 1.45, temp: 0.1 },
    cine: { bright: -0.03, contrast: 1.15, sat: 0.8, temp: 0.25 },
    faded: { bright: 0.06, contrast: 0.8, sat: 0.75, temp: 0.1 },
  };
  const colV = (col, k) => (col && col[k] != null ? Number(col[k]) : LOOKS.none[k]);
  function colorMatrix(col) {
    const s = colV(col, 'sat'), c = colV(col, 'contrast'), b = colV(col, 'bright'), t = colV(col, 'temp');
    const lr = 0.2126, lg = 0.7152, lb = 0.0722;
    const S = [lr * (1 - s) + s, lg * (1 - s), lb * (1 - s),
      lr * (1 - s), lg * (1 - s) + s, lb * (1 - s),
      lr * (1 - s), lg * (1 - s), lb * (1 - s) + s];
    const T = [1 + 0.12 * t, 1, 1 - 0.12 * t];
    const m = S.map((v, i) => r3(v * T[Math.floor(i / 3)] * c));
    return { m, o: r3(0.5 * (1 - c) + 0.25 * b) };
  }
  const basicOn = (col) => !!col && ['bright', 'contrast', 'sat', 'temp'].some((k) => Math.abs(colV(col, k) - LOOKS.none[k]) > 1e-6);

  // ── 🎨 Pro colour (1.86) ─────────────────────────────────────────────────
  // Exposure, highlights / shadows / whites / blacks, tint, vibrance, a
  // .cube LUT (with its strength), lift / gamma / gain colour wheels, curves
  // (master + R G B) and HSL per colour — on top of the look and the four
  // basic sliders. The whole grade becomes ONE 33³ colour table (gradeLut):
  // the export applies it with ffmpeg lut3d (trilinear), the preview with the
  // same table on the graphics card (WebGL, trilinear) — the same numbers.
  // col.pro = { exp, hi, sh, wh, bk, tint, vib, lift, gamma, gain: {x, y, l},
  //   curves: { m, r, g, b: [[x, y]…] }, hsl: { band: { h, s, l } }, lut: { id, mix } }
  const HSL_BANDS = [['red', 0], ['orange', 30], ['yellow', 60], ['green', 120], ['aqua', 180], ['blue', 225], ['purple', 270], ['magenta', 315]];
  const GRADE_N = 33;
  const gnum = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : 0; };
  const wheelOf = (w) => ({ x: gnum(w && w.x, -1, 1), y: gnum(w && w.y, -1, 1), l: gnum(w && w.l, -1, 1) });
  const wheelOn = (w) => Math.abs(w.x) + Math.abs(w.y) + Math.abs(w.l) > 1e-4;
  function curveOf(pts) {
    if (!Array.isArray(pts)) return null;
    const p = pts.map((q) => [gnum(q && q[0], 0, 1), gnum(q && q[1], 0, 1)]).sort((a, b) => a[0] - b[0])
      .filter((q, i, a) => i === 0 || q[0] - a[i - 1][0] > 0.005).slice(0, 16);
    if (p.length < 2) return null;
    // the straight line = no curve
    return p.every((q) => Math.abs(q[0] - q[1]) < 1e-4) && p[0][0] < 1e-4 && p[p.length - 1][0] > 1 - 1e-4 ? null : p;
  }
  // the pro part, cleaned (null = nothing set)
  function gradeOf(col) {
    const P = col && col.pro;
    if (!P || typeof P !== 'object') return null;
    const g = {
      exp: gnum(P.exp, -3, 3), hi: gnum(P.hi, -1, 1), sh: gnum(P.sh, -1, 1), wh: gnum(P.wh, -1, 1), bk: gnum(P.bk, -1, 1),
      tint: gnum(P.tint, -1, 1), vib: gnum(P.vib, -1, 1),
      lift: wheelOf(P.lift), gamma: wheelOf(P.gamma), gain: wheelOf(P.gain), curves: {}, hsl: {}, lut: null,
      keep: gnum(P.keep, 0, 1), amt: P.amt == null ? 1 : gnum(P.amt, 0, 1),     // 1.95.32: skin kept as it is; a look's strength
    };
    ['m', 'r', 'g', 'b'].forEach((k) => { const c = curveOf(P.curves && P.curves[k]); if (c) g.curves[k] = c; });
    HSL_BANDS.forEach(([b]) => {
      const q = P.hsl && P.hsl[b];
      const v = { h: gnum(q && q.h, -1, 1), s: gnum(q && q.s, -1, 1), l: gnum(q && q.l, -1, 1) };
      if (Math.abs(v.h) + Math.abs(v.s) + Math.abs(v.l) > 1e-4) g.hsl[b] = v;
    });
    if (P.lut && P.lut.id) g.lut = { id: String(P.lut.id), mix: P.lut.mix == null ? 1 : gnum(P.lut.mix, 0, 1) };
    const on = ['exp', 'hi', 'sh', 'wh', 'bk', 'tint', 'vib'].some((k) => Math.abs(g[k]) > 1e-4) || wheelOn(g.lift) || wheelOn(g.gamma) || wheelOn(g.gain) ||
      Object.keys(g.curves).length || Object.keys(g.hsl).length || (g.lut && g.lut.mix > 1e-4);
    return on ? g : null;
  }
  // col.fix = { pro, temp }: the picture put right (1.95.32), under the look -
  // another look never takes it away
  const fixOn = (col) => !!(col && col.fix && typeof col.fix === 'object' && (gradeOf(col.fix) || basicOn(col.fix)));
  const proOn = (col) => !!gradeOf(col) || fixOn(col);
  const colorOn = (col) => basicOn(col) || proOn(col);
  // .cube LUTs the editor loaded (id = its file name)
  const LUTS = {};
  function parseCube(text) {
    const lines = String(text || '').split(/\r?\n/);
    let n = 0, min = [0, 0, 0], max = [1, 1, 1];
    const vals = [];
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].trim();
      if (!s || s[0] === '#') continue;
      const w = s.split(/\s+/);
      if (/^LUT_3D_SIZE$/i.test(w[0])) n = parseInt(w[1], 10);
      else if (/^LUT_1D_SIZE$/i.test(w[0])) return null;
      else if (/^DOMAIN_MIN$/i.test(w[0])) min = w.slice(1, 4).map(Number);
      else if (/^DOMAIN_MAX$/i.test(w[0])) max = w.slice(1, 4).map(Number);
      else if (/^[-+.\d]/.test(w[0]) && w.length >= 3) { vals.push(Number(w[0]), Number(w[1]), Number(w[2])); }
    }
    if (!(n >= 2 && n <= 129) || vals.length !== n * n * n * 3 || vals.some((v) => !Number.isFinite(v))) return null;
    return { n, d: Float32Array.from(vals), min, max };
  }
  function setLut(id, cube) { if (cube) LUTS[id] = cube; else delete LUTS[id]; }
  // a LUT at (r, g, b): trilinear, red the fastest
  function sampleCube(L, r, g, b) {
    const n = L.n, q = [r, g, b].map((v, i) => Math.max(0, Math.min(n - 1, (v - L.min[i]) / ((L.max[i] - L.min[i]) || 1) * (n - 1))));
    const i0 = q.map(Math.floor), i1 = i0.map((v) => Math.min(n - 1, v + 1)), f = q.map((v, i) => v - i0[i]);
    const at = (x, y, z, c) => L.d[((z * n + y) * n + x) * 3 + c];
    const out = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      const c00 = at(i0[0], i0[1], i0[2], c) * (1 - f[0]) + at(i1[0], i0[1], i0[2], c) * f[0];
      const c10 = at(i0[0], i1[1], i0[2], c) * (1 - f[0]) + at(i1[0], i1[1], i0[2], c) * f[0];
      const c01 = at(i0[0], i0[1], i1[2], c) * (1 - f[0]) + at(i1[0], i0[1], i1[2], c) * f[0];
      const c11 = at(i0[0], i1[1], i1[2], c) * (1 - f[0]) + at(i1[0], i1[1], i1[2], c) * f[0];
      out[c] = (c00 * (1 - f[1]) + c10 * f[1]) * (1 - f[2]) + (c01 * (1 - f[1]) + c11 * f[1]) * f[2];
    }
    return out;
  }
  // a curve through its points, smooth and never turning back (monotone cubic)
  function curveFn(p) {
    const n = p.length, d = [], m = [];
    for (let i = 0; i < n - 1; i++) d.push((p[i + 1][1] - p[i][1]) / (p[i + 1][0] - p[i][0]));
    m.push(d[0]);
    for (let i = 1; i < n - 1; i++) m.push(d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2);
    m.push(d[n - 2]);
    for (let i = 0; i < n - 1; i++) {
      if (Math.abs(d[i]) < 1e-9) { m[i] = 0; m[i + 1] = 0; continue; }
      const a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
    }
    return (x) => {
      if (x <= p[0][0]) return p[0][1];
      if (x >= p[n - 1][0]) return p[n - 1][1];
      let i = 0;
      while (i < n - 2 && x > p[i + 1][0]) i++;
      const h = p[i + 1][0] - p[i][0], t = (x - p[i][0]) / h, t2 = t * t, t3 = t2 * t;
      return (2 * t3 - 3 * t2 + 1) * p[i][1] + (t3 - 2 * t2 + t) * h * m[i] + (-2 * t3 + 3 * t2) * p[i + 1][1] + (t3 - t2) * h * m[i + 1];
    };
  }
  // a colour wheel's push on each channel: its direction (x, y) on the hue
  // circle (red at 0°, then green at 120°, blue at 240°) and its amount
  function wheelRgb(w) {
    const a = Math.min(1, Math.hypot(w.x, w.y)), th = Math.atan2(w.y, w.x);
    return [0, 1, 2].map((c) => a * Math.cos(th - c * 2 * Math.PI / 3));
  }
  const cl01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const s2l = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const l2s = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055);
  // one colour through the whole grade (0-1 in, 0-1 out)
  function gradeFn(col) {
    if (fixOn(col)) {
      const f1 = gradeFn({ pro: col.fix.pro, temp: col.fix.temp }), f2 = gradeFn(Object.assign({}, col, { fix: null }));
      return (r, g, b) => { const q = f1(r, g, b); return f2(q[0], q[1], q[2]); };
    }
    const G = gradeOf(col);
    const M = basicOn(col) ? colorMatrix(col) : null;
    const lut = G && G.lut && LUTS[G.lut.id] ? LUTS[G.lut.id] : null;
    const cv = G ? Object.keys(G.curves).reduce((o, k) => { o[k] = curveFn(G.curves[k]); return o; }, {}) : {};
    const wl = G ? [wheelRgb(G.lift), wheelRgb(G.gamma), wheelRgb(G.gain)] : null;
    const bands = G ? HSL_BANDS.map(([b, h]) => ({ h, v: G.hsl[b] || null })) : [];
    const hslOn = G && Object.keys(G.hsl).length;
    const ex = G ? Math.pow(2, G.exp) : 1;
    const bs = (v) => 6.75 * v * (1 - v) * (1 - v), bh = (v) => 6.75 * v * v * (1 - v);
    return (r, g, b) => {
      let c = [r, g, b];
      if (G) {
        // exposure (in light, not in screen values), tint
        if (Math.abs(G.exp) > 1e-4) c = c.map((v) => cl01(l2s(s2l(v) * ex)));
        if (Math.abs(G.tint) > 1e-4) c = [c[0] * (1 + 0.06 * G.tint), c[1] * (1 - 0.12 * G.tint), c[2] * (1 + 0.06 * G.tint)].map(cl01);
        // highlights / shadows / whites / blacks
        if (G.hi || G.sh || G.wh || G.bk) c = c.map((v) => cl01(v + 0.22 * (G.sh * bs(v) + G.hi * bh(v)) + 0.15 * (G.wh * v * v * v + G.bk * (1 - v) * (1 - v) * (1 - v))));
        // the LUT, at its strength
        if (lut && G.lut.mix > 0) { const s = sampleCube(lut, c[0], c[1], c[2]); c = c.map((v, i) => cl01(v + (s[i] - v) * G.lut.mix)); }
        // lift / gamma / gain
        if (wheelOn(G.lift) || wheelOn(G.gamma) || wheelOn(G.gain)) {
          c = c.map((v, i) => {
            const L = 0.25 * G.lift.l + 0.15 * wl[0][i], Gn = 1 + 0.5 * G.gain.l + 0.3 * wl[2][i], Gm = Math.max(0.2, 1 + 0.5 * G.gamma.l + 0.3 * wl[1][i]);
            return Math.pow(cl01(Gn * (v + L * (1 - v))), 1 / Gm);
          });
        }
        // curves: the master, then each channel
        if (cv.m) c = c.map((v) => cl01(cv.m(v)));
        ['r', 'g', 'b'].forEach((k, i) => { if (cv[k]) c[i] = cl01(cv[k](c[i])); });
        // HSL per colour (greys are left alone)
        if (hslOn) {
          const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]), l = (mx + mn) / 2, d = mx - mn;
          if (d > 1e-5) {
            let s = d / (1 - Math.abs(2 * l - 1) || 1e-6);
            let h = mx === c[0] ? ((c[1] - c[2]) / d + 6) % 6 : mx === c[1] ? (c[2] - c[0]) / d + 2 : (c[0] - c[1]) / d + 4;
            h *= 60;
            let dh = 0, ds = 0, dl = 0;
            for (let i = 0; i < bands.length; i++) {
              const B = bands[i];
              if (!B.v) continue;
              const prev = bands[(i + bands.length - 1) % bands.length].h, next = bands[(i + 1) % bands.length].h;
              const dd = ((h - B.h + 540) % 360) - 180;
              const span = dd >= 0 ? ((next - B.h + 360) % 360) : ((B.h - prev + 360) % 360);
              const w = Math.max(0, 1 - Math.abs(dd) / (span || 360));
              dh += w * B.v.h * 30; ds += w * B.v.s; dl += w * B.v.l;
            }
            const sw = Math.min(1, s * 2);
            h = (h + dh * sw + 360) % 360;
            s = cl01(s * (1 + ds));
            const l2 = cl01(l + dl * 0.25 * sw);
            const q = l2 < 0.5 ? l2 * (1 + s) : l2 + s - l2 * s, p2 = 2 * l2 - q;
            const hue = (t) => { t = (t + 1) % 1; return t < 1 / 6 ? p2 + (q - p2) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p2 + (q - p2) * (2 / 3 - t) * 6 : p2; };
            c = [hue(h / 360 + 1 / 3), hue(h / 360), hue(h / 360 - 1 / 3)].map(cl01);
          }
        }
        // vibrance: the quiet colours get more, the strong ones less
        if (Math.abs(G.vib) > 1e-4) {
          const Y = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2], sat = Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);
          const k = 1 + G.vib * (G.vib > 0 ? 1 - sat : 1);
          c = c.map((v) => cl01(Y + (v - Y) * k));
        }
        // skin keeps its own colour (a face is never orange, purple or grey),
        // and white stays white: only how light it is follows the look
        if (G.keep > 1e-4) {
          const Y0 = 0.2126 * r + 0.7152 * g + 0.0722 * b, Y1 = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b), st = (a, z, v) => { const t = cl01((v - a) / (z - a)); return t * t * (3 - 2 * t); };
          let w = 0;
          if (mx === r && mx - mn > 1e-4) {
            const h = 60 * (g - b) / (mx - mn), s = (mx - mn) / mx;
            w = st(-6, 12, h) * (1 - st(38, 58, h)) * st(0.08, 0.25, s) * (1 - st(0.72, 0.95, s)) * st(0.03, 0.14, mx);
          }
          w = Math.max(w, st(0.78, 0.97, mn)) * G.keep;
          if (w > 0) {
            const q = Math.min(Y1 / Math.max(0.004, Y0), 1 / Math.max(0.004, mx));   // as light as the look wants, never burnt
            c = [r, g, b].map((v, i) => cl01(c[i] + (v * q - c[i]) * w));
          }
        }
        if (G.amt < 1) c = [r, g, b].map((v, i) => v + (c[i] - v) * G.amt);
      }
      // the look and the four basic sliders, as before
      if (M) { const m = M.m, o = M.o; c = [0, 1, 2].map((i) => cl01(m[i * 3] * c[0] + m[i * 3 + 1] * c[1] + m[i * 3 + 2] * c[2] + o)); }
      return c;
    };
  }
  // the whole grade as one table: N³ × RGB, red the fastest (the .cube order)
  function gradeLut(col, N) {
    N = N || GRADE_N;
    const f = gradeFn(col), out = new Float32Array(N * N * N * 3);
    let i = 0;
    for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) { const c = f(r / (N - 1), g / (N - 1), b / (N - 1)); out[i++] = c[0]; out[i++] = c[1]; out[i++] = c[2]; }
    return out;
  }
  function cubeText(col, N) {
    N = N || GRADE_N;
    const d = gradeLut(col, N), L = ['TITLE "Amharic Captions grade"', 'LUT_3D_SIZE ' + N];
    for (let i = 0; i < d.length; i += 3) L.push(d[i].toFixed(6) + ' ' + d[i + 1].toFixed(6) + ' ' + d[i + 2].toFixed(6));
    return L.join('\n') + '\n';
  }
  // a short name for a grade (the same grade = the same file)
  function gradeKey(col) {
    const G = gradeOf(col);
    const s = JSON.stringify([fixOn(col) ? gradeKey(Object.assign({}, col.fix)) : 0, G, basicOn(col) ? ['bright', 'contrast', 'sat', 'temp'].map((k) => colV(col, k)) : null, G && G.lut ? !!LUTS[G.lut.id] : 0]);
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return 'grade_' + h.toString(36);
  }
  // the tables an export needs: [{ name, text }]
  function gradeFiles(clips) {
    const seen = {}, out = [];
    (clips || []).forEach((c) => { if (proOn(c.col)) { const n = gradeKey(c.col) + '.cube'; if (!seen[n]) { seen[n] = 1; out.push({ name: n, text: cubeText(c.col) }); } } });
    return out;
  }
  // a one-tap pro look (no files: made of the controls above)
  // 1.95.32: made again on real faces, dark and light: gentle curves that keep
  // the shadows open (black hair, a black hijab, dark skin are never lost),
  // colour in the shadows and highlights, skin left its own colour (keep)
  const PRO_LOOKS = {
    warm: { name: ['ሞቅ ያለ', 'Warm'], pro: { gain: { x: 0.2, y: 0.09, l: 0.02 }, gamma: { x: 0.12, y: 0.06, l: 0.04 }, vib: 0.08, keep: 0.55 } },
    cool: { name: ['ቀዝቃዛ', 'Cool'], pro: { gain: { x: -0.16, y: -0.12, l: 0.03 }, gamma: { x: -0.16, y: -0.12, l: 0.04 }, keep: 0.75 } },
    vivid: { name: ['ደማቅ', 'Vivid'], pro: { curves: { m: [[0, 0], [0.15, 0.14], [0.4, 0.43], [0.75, 0.82], [1, 1]] }, vib: 0.5, keep: 0.6 } },
    skin: { name: ['ንጹሕ', 'Clean'], pro: { exp: 0.12, sh: 0.22, hi: -0.14, vib: 0.14, curves: { m: [[0, 0], [0.5, 0.52], [1, 1]] }, hsl: { orange: { s: -0.06, l: 0.08 }, red: { h: 0.15, s: -0.1 } } } },
    cine: { name: ['ሲኒማ', 'Cinematic'], pro: { curves: { m: [[0, 0.02], [0.18, 0.165], [0.45, 0.46], [0.78, 0.81], [1, 0.97]] }, lift: { x: -0.36, y: -0.24, l: 0 }, gain: { x: 0.2, y: 0.09, l: 0 }, vib: -0.12, keep: 0.65 } },
    teal: { name: ['ቲል እና ብርቱካን', 'Teal & orange'], pro: { curves: { m: [[0, 0.01], [0.2, 0.185], [0.5, 0.52], [0.8, 0.84], [1, 0.985]] }, lift: { x: -0.42, y: -0.16, l: 0 }, gamma: { x: -0.12, y: -0.04, l: 0.02 }, gain: { x: 0.24, y: 0.1, l: 0.02 }, vib: 0.1, hsl: { blue: { h: -0.6 }, aqua: { h: -0.2, s: 0.1 } }, keep: 0.7 } },
    film: { name: ['ፊልም', 'Film'], pro: { curves: { m: [[0, 0.035], [0.15, 0.155], [0.45, 0.48], [0.8, 0.83], [1, 0.965]], b: [[0, 0.02], [0.5, 0.49], [1, 0.95]] }, lift: { x: -0.1, y: -0.12, l: 0 }, gain: { x: 0.1, y: 0.05, l: 0 }, vib: -0.14, keep: 0.4 } },
    golden: { name: ['ወርቃማ ሰዓት', 'Golden hour'], pro: { gain: { x: 0.3, y: 0.17, l: 0.04 }, gamma: { x: 0.2, y: 0.11, l: 0.05 }, vib: 0.12, hsl: { yellow: { h: -0.2 }, green: { h: -0.2 } }, keep: 0.55 } },
    faded: { name: ['የደበዘዘ', 'Faded'], pro: { curves: { m: [[0, 0.11], [0.25, 0.31], [0.6, 0.63], [1, 0.96]] }, vib: -0.42, lift: { x: -0.08, y: -0.1, l: 0 }, keep: 0.3 } },
    matte: { name: ['ማት', 'Matte'], pro: { curves: { m: [[0, 0.085], [0.2, 0.22], [0.5, 0.52], [0.8, 0.82], [1, 0.95]] }, vib: -0.06, keep: 0.3 } },
    moody: { name: ['ጨለምተኛ', 'Moody'], pro: { curves: { m: [[0, 0.01], [0.2, 0.175], [0.5, 0.42], [0.8, 0.7], [1, 0.92]] }, vib: -0.38, lift: { x: -0.26, y: -0.2, l: 0 }, keep: 0.5 } },
    night: { name: ['ሌሊት', 'Night'], pro: { exp: -0.4, sh: 0.1, gain: { x: -0.32, y: -0.26, l: 0 }, gamma: { x: -0.16, y: -0.12, l: 0 }, vib: -0.2, keep: 0.6 } },
    punch: { name: ['ጠንካራ', 'Punchy'], pro: { curves: { m: [[0, 0], [0.12, 0.1], [0.4, 0.42], [0.75, 0.84], [1, 1]] }, sh: 0.12, vib: 0.3, keep: 0.5 } },
    bw: { name: ['ጥቁርና ነጭ', 'B&W'], pro: { curves: { m: [[0, 0.01], [0.15, 0.145], [0.45, 0.48], [0.8, 0.87], [1, 1]] }, vib: -1 } },
  };
  function colorFilter(col) {
    if (!colorOn(col)) return '';
    if (proOn(col)) return ',lut3d=file=' + gradeKey(col) + '.cube:interp=trilinear';
    const { m, o } = colorMatrix(col);
    const n = ['rr', 'rg', 'rb', 'gr', 'gg', 'gb', 'br', 'bg', 'bb'];
    let f = ',colorchannelmixer=' + n.map((k, i) => k + '=' + m[i]).join(':');
    if (Math.abs(o) > 1e-6) { const v = Math.round(o * 255); f += ",lutrgb=r='clip(val" + (v >= 0 ? '+' : '') + v + ",0,255)':g='clip(val" + (v >= 0 ? '+' : '') + v + ",0,255)':b='clip(val" + (v >= 0 ? '+' : '') + v + ",0,255)'"; }
    return f;
  }

  // ── the export: the whole edit as one ffmpeg graph ───────────────────────
  const FORMATS = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350] };
  // res: the short side (1080 or 720); the canvas keeps its shape
  const even = (x) => Math.max(2, Math.round(x / 2) * 2);
  // ── 1.94.60 (E1a) the timeline keys CapCut / Premiere editors use ────────
  // Q / W: the part of the main-track clip under t before (left) / after
  // (right) it - the range to cut out, or null (t on a cut, or no clip)
  function trimRange(clips, t, side) {
    const c = layout(clips).find((x) => t > x.s + MIN / 2 && t < x.e - MIN / 2);
    if (!c) return null;
    return side === 'left' ? { start: c.s, end: t } : { start: t, end: c.e };
  }
  // ↑ / ↓: the previous / next point in pts (cuts, item edges, markers) from t
  function nextCut(pts, t, dir) {
    const p = (pts || []).filter((x) => isFinite(x)).sort((a, b) => a - b);
    const to = dir < 0 ? p.filter((x) => x < t - 0.02).pop() : p.find((x) => x > t + 0.02);
    return to == null ? null : to;
  }
  // 1.94.63 (E2b): a caption height dragged in the project's own shape is for
  // that shape. Exported to a TALL format from a WIDE project (or the other way)
  // it would land somewhere else - in a Shorts export, under TikTok's buttons -
  // so there the look's own safe place is used instead.
  function capsOptsFor(opts, projFmt, outFmt) {
    const o = Object.assign({}, opts || {});
    const tall = (f) => { const s = FORMATS[f] || FORMATS['16:9']; return s[1] > s[0]; };
    if (o.y != null && tall(projFmt) !== tall(outFmt)) delete o.y;
    return o;
  }
  // 1.94.61 (E1b) box select: the ids of the items a dragged box touches.
  // cands: [{ id, s, e, y0, y1 }] (edit time, lane top / bottom in px);
  // box: { t0, t1, y0, y1 } in any order
  function boxHits(cands, box) {
    const t0 = Math.min(box.t0, box.t1), t1 = Math.max(box.t0, box.t1);
    const y0 = Math.min(box.y0, box.y1), y1 = Math.max(box.y0, box.y1);
    return (cands || []).filter((c) => c.s < t1 && c.e > t0 && c.y0 < y1 && c.y1 > y0).map((c) => c.id);
  }
  // 🎞 which tile of a picture strip shows the file's time src (step seconds a tile)
  function stripTile(src, step, n) {
    return Math.max(0, Math.min(n - 1, Math.floor(Math.max(0, src) / step)));
  }
  // 1.94.56 (S1): the picture as it is SHOWN. A phone films wide and writes
  // "turn it 90 degrees" next to the picture (ffmpeg -i: "Display Matrix:
  // rotation of -90.00 degrees", older ffmpeg "displaymatrix: ..." or
  // "rotate : 90"); ffmpeg turns it when it decodes, so a 1920x1080 phone
  // video is 1080x1920 everywhere after. t = ffmpeg -i's text.
  function videoShape(t) {
    t = String(t || '');
    const vm = t.match(/Stream[^\n]*Video:[^\n]*?\s(\d{2,5})x(\d{2,5})/);
    if (!vm) return { w: 0, h: 0, rot: 0 };
    let w = Number(vm[1]), h = Number(vm[2]);
    const at = t.indexOf(vm[0]) + vm[0].length;
    const next = t.indexOf('Stream #', at);
    const own = t.slice(at, next < 0 ? t.length : next);      // this stream's lines only
    const r = own.match(/(?:display\s*matrix\s*:\s*rotation of|\brotate\s*:)\s*(-?\d+(?:\.\d+)?)/i);
    const rot = r ? ((Math.round(Number(r[1]) / 90) * 90) % 360 + 360) % 360 : 0;
    if (rot === 90 || rot === 270) { const k = w; w = h; h = k; }
    return { w, h, rot };
  }
  // the format whose shape is nearest the picture's (16:9, 9:16, 1:1, 4:5)
  function fmtForShape(w, h) {
    w = Number(w); h = Number(h);
    if (!(w > 0 && h > 0)) return '16:9';
    let best = '16:9', d0 = Infinity;
    Object.keys(FORMATS).forEach((f) => {
      const d = Math.abs(Math.log((w / h) / (FORMATS[f][0] / FORMATS[f][1])));
      if (d < d0 - 1e-9) { d0 = d; best = f; }
    });
    return best;
  }
  const canvasSize = (fmt, res) => { const s = FORMATS[fmt] || FORMATS['16:9']; const k = (Number(res) || 1080) / 1080; return { w: even(s[0] * k), h: even(s[1] * k) }; };

  // ── export choices (1.25.0): where it goes, how big, which encoder ───────
  // fmt null = the edit's own format
  const PRESETS = {
    youtube: { fmt: '16:9', res: 1080, q: 'high' },
    shorts: { fmt: '9:16', res: 1080, q: 'high' },
    insta: { fmt: '4:5', res: 1080, q: 'high' },
    square: { fmt: '1:1', res: 1080, q: 'high' },
    telegram: { fmt: null, res: 720, q: 'small' },
    master: { fmt: null, res: 1080, q: 'master' },
  };
  const presetFor = (fmt) => ({ '16:9': 'youtube', '9:16': 'shorts', '4:5': 'insta', '1:1': 'square' }[fmt] || 'youtube');
  // the graphics card's encoder when there is one (found by a tiny test
  // encode), else x264; q: high | small (a light file to send) | master
  const GPU_ENCODERS = { win32: ['h264_nvenc', 'h264_qsv', 'h264_amf'], darwin: ['h264_videotoolbox'], linux: ['h264_nvenc'] };
  // ── ⬆ Pro export (1.83): what the file is. h264 plays everywhere; hevc is
  // about half the size; prores is for editing on in Premiere / DaVinci /
  // Final Cut; alpha = the captions (and titles) alone on a transparent
  // background, to lay over any edit; wav / mp3 = the sound only.
  const EXPORT_KINDS = {
    h264: { ext: '.mp4' }, hevc: { ext: '.mp4' }, prores: { ext: '.mov' },
    alpha: { ext: '.mov', captionsOnly: true }, wav: { ext: '.wav', audio: true }, mp3: { ext: '.mp3', audio: true },
  };
  // which ffmpeg encoder each kind needs (the program hides a kind it lacks)
  const KIND_NEEDS = { h264: ['libx264'], hevc: ['libx265'], prores: ['prores_ks'], alpha: ['prores_ks'], wav: ['pcm_s16le'], mp3: ['libmp3lame'] };
  const HEVC_GPU = { h264_nvenc: 'hevc_nvenc', h264_qsv: 'hevc_qsv', h264_amf: 'hevc_amf', h264_videotoolbox: 'hevc_videotoolbox' };
  // q: high | small (a light file to send) | master | good (1.83: between)
  // 1.89 (the owner: "export is slow and the file too big"): measured on a
  // real 53 s phone video (720x1280, 12 MB) — before: 49 s and 43 MB on the
  // processor (scaled up to 1080, x264 medium CRF 18), 13 s and 73 MB on the
  // graphics card (no ceiling); now: 9 s and 15 MB at the same look (SSIM
  // 0.991). The x264 preset is veryfast, every quality but Master has a
  // ceiling (YouTube's recommended upload rates, Mb/s), the graphics cards
  // use their better settings, and Auto never makes a video bigger than it
  // was filmed.
  function rateCap(short, fps) {
    const b = short <= 720 ? 5 : short <= 1080 ? 8 : short <= 1440 ? 16 : 35;
    return b * (Number(fps) > 30 ? 1.5 : 1);
  }
  // the size Auto exports at: the preset's, never above the source's own
  function autoRes(presetRes, srcShort) {
    if (!(srcShort > 0)) return presetRes;
    const need = [720, 1080, 1440, 2160].find((s) => s >= srcShort - 8) || 2160;
    return Math.min(presetRes, need);
  }
  // h: the picture's SHORT side (720 / 1080 / 1440 / 2160)
  function encoderArgs(enc, q, h, kind, fps) {
    kind = EXPORT_KINDS[kind] ? kind : 'h264';
    const Q = { high: 0, small: 1, master: 2, good: 3 }[q] || 0;
    const pick = (a) => a[Q];
    const cap = rateCap(Number(h) || 1080, fps) * (kind === 'hevc' ? 0.6 : 1);
    const ceil = Q === 0 || Q === 3 ? ['-maxrate', r3(cap) + 'M', '-bufsize', r3(cap * 2) + 'M'] : [];
    if (kind === 'wav') return ['-vn', '-c:a', 'pcm_s16le'];
    if (kind === 'mp3') return ['-vn', '-c:a', 'libmp3lame', '-b:a', pick(['256k', '128k', '320k', '192k'])];
    if (kind === 'prores') return ['-c:v', 'prores_ks', '-profile:v', Q === 2 ? '3' : '2', '-pix_fmt', 'yuv422p10le', '-c:a', 'pcm_s16le'];
    if (kind === 'alpha') return ['-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', '-an'];
    let v;
    if (kind === 'hevc') {
      const g = HEVC_GPU[enc];
      if (g === 'hevc_nvenc') v = ['-c:v', 'hevc_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(pick([28, 31, 19, 30])), '-b:v', '0', '-spatial_aq', '1', '-rc-lookahead', '20'].concat(ceil);
      else if (g === 'hevc_qsv') v = ['-c:v', 'hevc_qsv', '-preset', 'medium', '-global_quality', String(pick([23, 30, 19, 26]))];
      else if (g === 'hevc_amf') { const k = pick([23, 30, 19, 26]); v = ['-c:v', 'hevc_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', String(k), '-qp_p', String(k + 2)]; }
      else if (g === 'hevc_videotoolbox') v = ['-c:v', 'hevc_videotoolbox', '-b:v', pick([h >= 1000 ? '7M' : '3500k', '1500k', h >= 1000 ? '15M' : '7M', h >= 1000 ? '4500k' : '2500k'])];
      else v = ['-c:v', 'libx265', '-preset', pick(['fast', 'fast', 'slow', 'fast']), '-crf', String(pick([23, 28, 18, 25]))].concat(ceil);
      v = v.concat(['-tag:v', 'hvc1']);          // plays on iPhones / Macs too
    } else if (enc === 'h264_nvenc') v = ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(pick([27, 30, 16, 29])), '-b:v', '0', '-spatial_aq', '1', '-bf', '3', '-rc-lookahead', '20'].concat(ceil);
    else if (enc === 'h264_qsv') v = ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', String(pick([25, 28, 16, 27]))];
    else if (enc === 'h264_amf') { const k = pick([25, 28, 16, 27]); v = ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', String(k), '-qp_p', String(k + 2)]; }
    else if (enc === 'h264_videotoolbox') v = ['-c:v', 'h264_videotoolbox', '-b:v', pick([r3(cap * 0.75) + 'M', '2500k', r3(cap * 2) + 'M', r3(cap * 0.55) + 'M'])];
    else v = ['-c:v', 'libx264', '-preset', pick(['veryfast', 'veryfast', 'slow', 'veryfast']), '-crf', String(pick([21, 26, 14, 23]))].concat(ceil);
    if (Q === 1 && !/videotoolbox/.test(v[1])) v = v.concat(['-maxrate', kind === 'hevc' ? '1500k' : '2500k', '-bufsize', kind === 'hevc' ? '3000k' : '5000k']);
    return v.concat(['-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', pick(['192k', '128k', '320k', '160k'])]);
  }
  // about how big the file will be, in MB (shown before exporting): typical
  // bitrates for a talking video at 1080p, scaled by the picture area
  function sizeEstimate(seconds, h, q, kind) {
    kind = EXPORT_KINDS[kind] ? kind : 'h264';
    const s = Math.max(0, Number(seconds) || 0);
    const Q = { high: 0, small: 1, master: 2, good: 3 }[q] || 0;
    const area = Math.pow((Number(h) || 1080) / 1080, 2);
    const audio = [0.192, 0.128, 0.32, 0.16][Q];
    let mbps;
    if (kind === 'wav') mbps = 1.411;
    else if (kind === 'mp3') mbps = [0.256, 0.128, 0.32, 0.192][Q];
    else if (kind === 'prores') mbps = (Q === 2 ? 180 : 120) * area + 1.5;
    else if (kind === 'alpha') mbps = 21 * area;           // mostly empty frames (measured: 9.6 Mbps at 720p)
    else {
      const base = Math.min([4, 2.5, 16, 3][Q] * (Q === 1 ? 1 : area), Q === 2 ? Infinity : rateCap(Number(h) || 1080));
      mbps = base * (kind === 'hevc' ? 0.6 : 1) + audio;
    }
    return Math.max(0.1, Math.round(s * mbps / 8 * 10) / 10);
  }
  // seconds left, from how far it is and how long it took so far (none at first)
  function eta(progress, elapsed) {
    if (!(progress > 0.03) || !(elapsed > 2)) return null;
    return Math.max(0, Math.round(elapsed * (1 - progress) / progress));
  }
  // fill the canvas (cover) — or, for a photo / logo, show it whole
  // (contain) — then the clip's own size and position
  // ── 🖼 Picture (1.72): crop, rotate 90°, flip, straighten ─────────────────
  // clip.crop = { l, t, r, b } (share of the picture cut from each side),
  // clip.rot = 0 | 90 | 180 | 270, clip.tilt = -45..45 (degrees, straighten:
  // zoomed in just enough that no corner is empty), clip.flipH / clip.flipV.
  // The export does crop -> flip -> rotate -> straighten (picFilter); the
  // preview places the same picture with CSS (picCss) — the same numbers.
  const cropOf = (c) => {
    const k = (c && c.crop) || {};
    const f = (x) => Math.max(0, Math.min(0.9, Number(x) || 0));
    let l = f(k.l), r = f(k.r), t = f(k.t), b = f(k.b);
    if (l + r > 0.9) r = 0.9 - l;
    if (t + b > 0.9) b = 0.9 - t;
    return { l, t, r, b };
  };
  const rotOf = (c) => { const v = ((Math.round((Number(c && c.rot) || 0) / 90) * 90) % 360 + 360) % 360; return v; };
  const tiltOf = (c) => Math.max(-45, Math.min(45, Number(c && c.tilt) || 0));
  const picOn = (c) => { const k = cropOf(c); return !!(k.l || k.t || k.r || k.b || rotOf(c) || tiltOf(c) || (c && (c.flipH || c.flipV))); };
  // the picture's size once cropped and turned
  function picDims(m, c, W, H) {
    const mw = (m && m.w) || W || 1920, mh = (m && m.h) || H || 1080;
    const k = cropOf(c);
    const cw = mw * (1 - k.l - k.r), ch = mh * (1 - k.t - k.b);
    return rotOf(c) % 180 ? { w: ch, h: cw } : { w: cw, h: ch };
  }
  // straighten: how much bigger the picture must be so a turned one still fills it
  function tiltScale(deg, w, h) {
    const a = Math.abs(deg) * Math.PI / 180;
    if (!a) return 1;
    return Math.cos(a) + Math.max(w / h, h / w) * Math.sin(a);
  }
  // the export's filters for one clip (between fps and scale)
  function picFilter(m, c) {
    if (!picOn(c)) return '';
    const mw = m.w || 1920, mh = m.h || 1080;
    const k = cropOf(c);
    const out = [];
    if (k.l || k.t || k.r || k.b) {
      const ev = (x) => Math.max(2, Math.round(x / 2) * 2);
      out.push('crop=' + ev(mw * (1 - k.l - k.r)) + ':' + ev(mh * (1 - k.t - k.b)) + ':' + Math.round(mw * k.l) + ':' + Math.round(mh * k.t));
    }
    if (c.flipH) out.push('hflip');
    if (c.flipV) out.push('vflip');
    const rot = rotOf(c);
    if (rot === 90) out.push('transpose=1');
    else if (rot === 270) out.push('transpose=2');
    else if (rot === 180) out.push('hflip,vflip');
    const tl = tiltOf(c);
    if (tl) {
      const d = picDims(m, c);
      const s = tiltScale(tl, d.w, d.h);
      out.push('rotate=' + r3(tl * Math.PI / 180) + ':ow=iw:oh=ih:c=black,scale=trunc(iw*' + r3(s) + '/2)*2:trunc(ih*' + r3(s) + '/2)*2,crop=trunc(iw/' + r3(s) + '/2)*2:trunc(ih/' + r3(s) + '/2)*2');
    }
    return out.length ? ',' + out.join(',') : '';
  }
  // the preview: the <video> shows the whole file; this places it so the
  // cropped, flipped, turned picture fills box p = { x, y, sw, sh } exactly.
  // Returns pixels (k = screen pixels per canvas pixel).
  function picCss(m, c, p, k) {
    const mw = (m && m.w) || 1920, mh = (m && m.h) || 1080;
    const cr = cropOf(c), rot = rotOf(c), tl = tiltOf(c);
    const turned = rot % 180 !== 0;
    const dw = (turned ? p.sh : p.sw) * k, dh = (turned ? p.sw : p.sh) * k;     // the crop, before turning
    const fw = dw / (1 - cr.l - cr.r), fh = dh / (1 - cr.t - cr.b);            // the whole file
    const ox = cr.l * fw + dw / 2, oy = cr.t * fh + dh / 2;                    // the crop's middle, in the file
    const bx = (p.x + p.sw / 2) * k, by = (p.y + p.sh / 2) * k;               // the box's middle
    const s = tl ? tiltScale(tl, p.sw, p.sh) : 1;
    const ang = rot + tl, fx = c && c.flipH ? -1 : 1, fy = c && c.flipV ? -1 : 1;
    // what to show: the box, brought back into the file's own (unturned) space
    const rad = -ang * Math.PI / 180, co = Math.cos(rad), si = Math.sin(rad);
    const back = (X, Y) => { const u = (X * co - Y * si) / s, v = (X * si + Y * co) / s; return [r3(ox + fx * u), r3(oy + fy * v)]; };
    const hw = p.sw * k / 2, hh = p.sh * k / 2;
    const poly = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([X, Y]) => back(X, Y));
    const none = !picOn(c);
    return {
      left: r3(bx - ox), top: r3(by - oy), width: r3(fw), height: r3(fh),
      origin: none ? '' : r3(ox) + 'px ' + r3(oy) + 'px',
      transform: none ? '' : 'rotate(' + r3(ang) + 'deg) scale(' + r3(fx * s) + ',' + r3(fy * s) + ')',
      clip: none ? '' : 'polygon(' + poly.map((q) => q[0] + 'px ' + q[1] + 'px').join(',') + ')',
    };
  }
  // the crop as the editor sees it (turned / flipped) <-> as the file has it
  function cropToFile(d, rot, fh, fv) {
    let q = { l: d.l, t: d.t, r: d.r, b: d.b };
    rot = ((rot % 360) + 360) % 360;
    if (rot === 90) q = { l: d.t, t: d.r, r: d.b, b: d.l };
    else if (rot === 180) q = { l: d.r, t: d.b, r: d.l, b: d.t };
    else if (rot === 270) q = { l: d.b, t: d.l, r: d.t, b: d.r };
    if (fh) q = { l: q.r, t: q.t, r: q.l, b: q.b };
    if (fv) q = { l: q.l, t: q.b, r: q.r, b: q.t };
    return q;
  }
  function cropToView(f, rot, fh, fv) {
    let q = { l: f.l, t: f.t, r: f.r, b: f.b };
    if (fv) q = { l: q.l, t: q.b, r: q.r, b: q.t };
    if (fh) q = { l: q.r, t: q.t, r: q.l, b: q.b };
    rot = ((rot % 360) + 360) % 360;
    if (rot === 90) q = { l: q.b, t: q.l, r: q.t, b: q.r };
    else if (rot === 180) q = { l: q.r, t: q.b, r: q.l, b: q.t };
    else if (rot === 270) q = { l: q.t, t: q.r, r: q.b, b: q.l };
    return q;
  }
  // 🎢 speed ramps: a clip becomes a few pieces, each at its own speed — smooth
  // enough to feel like a curve, no keyframes, and every piece is a normal clip
  const RAMPS = {
    slowmid: [1, 0.7, 0.45, 0.3, 0.3, 0.45, 0.7, 1],
    speedup: [1, 1.3, 1.7, 2.2, 3, 4],
    slowdown: [3, 2.2, 1.6, 1.2, 0.8, 0.5],
    montage: [3, 3, 1, 0.6, 1, 3, 3],
    hero: [1, 1, 0.3, 0.25, 0.3, 1, 1],
    bullet: [2, 0.25, 0.25, 0.25, 2],
  };
  function rampPieces(c, name, idGen) {
    const R = RAMPS[name];
    if (!R || !(c.out - c.in > 0.2)) return [c];
    const step = (c.out - c.in) / R.length;
    const grp = 'rp' + idGen();
    return R.map((k, i) => Object.assign({}, c, {
      id: i ? idGen() : c.id, in: r3(c.in + i * step), out: i === R.length - 1 ? c.out : r3(c.in + (i + 1) * step),
      speed: k, ramp: { g: grp, name }, tr: i ? null : c.tr,
    }));
  }
  // a ramp back to one clip at normal speed (the pieces of group g)
  function unRamp(clips, g) {
    const ps = clips.filter((c) => c.ramp && c.ramp.g === g);
    if (!ps.length) return clips;
    const first = ps[0], last = ps[ps.length - 1];
    const one = Object.assign({}, first, { out: last.out, speed: 1, ramp: null });
    const out = [];
    clips.forEach((c) => { if (c === first) out.push(one); else if (!(c.ramp && c.ramp.g === g)) out.push(c); });
    return out;
  }

  function placement(media, clip, W, H) {
    const pd = picOn(clip) ? picDims(media, clip, W, H) : null;
    const mw = pd ? pd.w : (media.w || W), mh = pd ? pd.h : (media.h || H);
    const fit = clip.fit || (media.image ? 'contain' : 'cover');
    // 1.95.12: 'blur' = the whole picture (as contain) on a blurred copy of itself
    const k = (fit === 'contain' || fit === 'blur' ? Math.min(W / mw, H / mh) : Math.max(W / mw, H / mh)) * (Number(clip.scale) || 1);
    const sw = Math.max(2, Math.round(mw * k / 2) * 2), sh = Math.max(2, Math.round(mh * k / 2) * 2);
    return { sw, sh, x: Math.round((W - sw) / 2 + (Number(clip.x) || 0) * W), y: Math.round((H - sh) / 2 + (Number(clip.y) || 0) * H) };
  }
  // ── 📱 Reframe (1.63): wide video in a tall frame that keeps the speaker ──
  // A clip can have rf: { mode: 'face' | 'center' | 'left' | 'right', pace:
  // 'calm' | 'normal' | 'fast' } and rfk: the camera's path, [[file second,
  // cx, cy], ...] (0-1 of the picture), made from the face finder's answers
  // (app/amh_faces.py) by rfTrack. The camera only moves when the face leaves
  // a calm zone, then glides there — no shaking. Preview and export place the
  // picture with the same numbers (rfPlace / rfExpr).
  const RF_PACE = { calm: { dz: 0.1, glide: 0.9 }, normal: { dz: 0.06, glide: 0.6 }, fast: { dz: 0.03, glide: 0.35 } };
  // how much of the picture the frame shows (0-1 of its width / height)
  function rfWindow(m, c, W, H) {
    const p = placement(m || {}, Object.assign({}, c, { x: 0, y: 0 }), W, H);
    return { ww: Math.min(1, W / p.sw), wh: Math.min(1, H / p.sh), p };
  }
  // ── two or more people (1.95.31) ───────────────────────────────────────
  // F = what amh_faces.py saw: { fps, list (the biggest face), people (all the
  // faces, with how much the mouth moves), cuts (the shot changes) } -> the
  // list rfTrack follows: the one who SPEAKS. A change of speaker or of shot
  // is a straight cut (f[6] = 1), as an editor would cut, never a swing
  // across the room. Two who fit in the frame together stay together.
  function rfList(F, ww) {
    const list = (F && F.list) || [], ppl = (F && F.people) || [], cuts = ((F && F.cuts) || []).slice().sort((a, b) => a - b);
    const fps = (F && F.fps) || 4, out = [];
    const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
    // each shot on its own
    const shotOf = (t) => { let k = 0; while (k < cuts.length && t >= cuts[k] - 0.02) k++; return k; };
    const shots = [];
    list.forEach((f, i) => { const k = shotOf(f[0]); (shots[k] = shots[k] || []).push(i); });
    let any = false;
    shots.forEach((ids, k) => {
      if (!ids) return;
      const s0 = k ? cuts[k - 1] : null;
      // who is who: the same place from one look to the next
      const who = [];
      ids.forEach((i) => {
        const t = list[i][0], seen = ppl[i] || (list[i].length > 2 ? [list[i].slice(1, 5).concat(0)] : []);
        const free = who.filter((w) => t - w.t < 4);
        seen.slice().sort((a, b) => b[2] * b[3] - a[2] * a[3]).forEach((p) => {
          let best = null, bd = Math.max(0.06, p[2] * 0.9);
          free.forEach((w) => { const d = Math.hypot(p[0] - w.x, (p[1] - w.y) * 0.6); if (!w.got && d < bd) { bd = d; best = w; } });
          if (!best) { best = { n: 0, at: {}, size: [] }; who.push(best); }
          best.got = true; best.x = p[0]; best.y = p[1]; best.t = t; best.n++; best.at[i] = p; best.size.push(p[3]);
        });
        who.forEach((w) => { w.got = false; });
      });
      const big = Math.max(0, ...who.map((w) => med(w.size)));
      // not a passer-by, nor somebody far behind
      const cast = who.filter((w) => w.n >= Math.max(2, ids.length * 0.12) && med(w.size) >= big * 0.5);
      const wide = cast.length > 1 ? Math.max(...cast.map((w) => med(Object.keys(w.at).map((q) => w.at[q][0] + w.at[q][2] * 0.7)))) - Math.min(...cast.map((w) => med(Object.keys(w.at).map((q) => w.at[q][0] - w.at[q][2] * 0.7)))) : 0;
      const both = cast.length > 1 && wide <= ww;
      let now = null, since = -9, lead = null, leadN = 0;
      ids.forEach((i, j) => {
        const t = list[i][0];
        let jump = j === 0 && s0 != null;
        if (cast.length < 2 && !now) now = cast[0] || null;
        if (cast.length > 1 && !both) {
          // the mouths over the second and a half around this moment
          const talk = cast.map((w) => {
            let s = 0, n = 0;
            for (let q = Math.max(0, j - Math.round(fps * 0.5)); q <= Math.min(ids.length - 1, j + Math.round(fps)); q++) { const p = w.at[ids[q]]; if (p) { s += p[4]; n++; } }
            return n ? s / n : 0;
          });
          let b = 0;
          talk.forEach((v, q) => { if (v > talk[b]) b = q; });
          const cur = cast.indexOf(now), w = cast[b];
          const gone = now && !Object.keys(now.at).some((q) => Math.abs(list[q][0] - t) < 1);
          if (!now) { now = w; since = t; }
          else if (gone && w !== now) { now = w; since = t; jump = true; lead = null; }
          else if (w !== now && talk[b] > 0.12 && talk[b] > talk[cur] * 1.6) {
            if (lead === w) leadN++; else { lead = w; leadN = 1; }
            if (leadN >= Math.max(2, Math.round(fps * 0.5)) && t - since >= 1.5) { now = w; since = t; jump = true; lead = null; }
          } else lead = null;
        }
        let f = null;
        if (both) {
          const ps = cast.map((w) => w.at[i]).filter(Boolean);
          if (ps.length === cast.length) f = [(Math.min(...ps.map((p) => p[0] - p[2] / 2)) + Math.max(...ps.map((p) => p[0] + p[2] / 2))) / 2, med(ps.map((p) => p[1])), ps[0][2], ps[0][3]];
        } else if (now && now.at[i]) f = now.at[i];
        else if (!now && list[i].length > 2) f = list[i].slice(1, 5);
        const jt = jump && j === 0 && s0 != null ? Math.min(t, s0) : t;
        const row = f ? [jt, f[0], f[1], f[2], f[3], 1, jump || any ? 1 : 0] : [jt];
        // (a cut waits for the first face after it)
        if (f) any = false; else if (jump) any = true;
        out.push(row);
      });
    });
    return out;
  }
  // faces: [[t, cx, cy, fw, fh, s] | [t]] -> the camera's path in file seconds
  // (f[6] = 1: a straight cut to this one)
  function rfTrack(faces, m, c, W, H, pace) {
    const P = RF_PACE[pace] || RF_PACE.normal;
    const win = rfWindow(m, c, W, H);
    const list = (faces || []).filter((f) => Array.isArray(f) && f.length >= 1);
    if (!list.length) return [];
    // no face in a frame: the last face seen (or the first one coming)
    const first = list.find((f) => f.length > 2);
    if (!first) return [];
    let last = first;
    let sg = 0;
    const raw = list.map((f) => { if (f.length > 2) last = f; if (f[6]) sg++; return [f[0], last[1], last[2], sg, !!f[6]]; });
    // steady: the median of 5, then a short average (one bad frame does not move the camera)
    const med = (arr) => arr.slice().sort((a, b) => a - b)[arr.length >> 1];
    const sm = raw.map((r, i) => {
      const nb = raw.slice(Math.max(0, i - 2), i + 3).filter((x) => x[3] === r[3]);
      return [r[0], med(nb.map((x) => x[1])), med(nb.map((x) => x[2])), r[4]];
    });
    const clampX = (x) => (win.ww >= 1 ? 0.5 : Math.max(win.ww / 2, Math.min(1 - win.ww / 2, x)));
    const clampY = (y) => (win.wh >= 1 ? 0.5 : Math.max(win.wh / 2, Math.min(1 - win.wh / 2, y)));
    // the camera: holds still while the face stays in the calm zone; a move
    // glides to the new place in `glide` seconds
    const dzx = P.dz * Math.max(0.2, win.ww), dzy = P.dz * Math.max(0.2, win.wh);
    let cx = clampX(sm[0][1]), cy = clampY(sm[0][2]);
    const kf = [[r3(sm[0][0]), r3(cx), r3(cy)]];
    let busyUntil = -1;
    sm.forEach(([t, fx, fy, cut]) => {
      if (cut) {
        // a straight cut; a glide still under way ends here
        const z = kf[kf.length - 1], nx = clampX(fx), ny = clampY(fy);
        if (z[0] > t - 0.001 && kf.length > 1) { const h = rfAt(kf, t); kf.pop(); while (kf.length > 1 && kf[kf.length - 1][0] > t - 0.002) kf.pop(); cx = h.cx; cy = h.cy; }
        busyUntil = -1;
        if (Math.abs(nx - cx) < dzx * 0.5 && Math.abs(ny - cy) < dzy * 0.5) { if (kf[kf.length - 1][0] < t) kf.push([r3(t), r3(cx), r3(cy)]); return; }
        if (t > 0.002 && kf[kf.length - 1][0] < t - 0.001) kf.push([r3(t - 0.001), r3(cx), r3(cy)]);
        cx = nx; cy = ny;
        kf.push([r3(t), r3(cx), r3(cy)]);
        return;
      }
      if (t < busyUntil) return;
      const tx = clampX(fx), ty = clampY(fy);
      if (Math.abs(tx - cx) > dzx || Math.abs(ty - cy) > dzy) {
        const nx = Math.abs(tx - cx) > dzx ? tx : cx, ny = Math.abs(ty - cy) > dzy ? ty : cy;
        if (kf[kf.length - 1][0] < t) kf.push([r3(t), r3(cx), r3(cy)]);
        cx = nx; cy = ny;
        kf.push([r3(t + P.glide), r3(cx), r3(cy)]);
        busyUntil = t + P.glide;
      }
    });
    return kf;
  }
  // the camera at file second s (between two points: a smoothstep glide)
  function rfAt(kf, s) {
    if (!kf || !kf.length) return null;
    if (s <= kf[0][0]) return { cx: kf[0][1], cy: kf[0][2] };
    for (let i = 1; i < kf.length; i++) {
      if (s < kf[i][0]) {
        const a = kf[i - 1], b = kf[i], u = (s - a[0]) / Math.max(1e-6, b[0] - a[0]), q = u * u * (3 - 2 * u);   // smoothstep
        return { cx: a[1] + (b[1] - a[1]) * q, cy: a[2] + (b[2] - a[2]) * q };
      }
    }
    const z = kf[kf.length - 1];
    return { cx: z[1], cy: z[2] };
  }
  // where the window's centre is at file second s, by the clip's framing mode
  function rfCenter(m, c, W, H, s) {
    const win = rfWindow(m, c, W, H);
    const mode = c.rf && c.rf.mode;
    let cx = 0.5, cy = 0.5;
    if (mode === 'left') cx = win.ww / 2;
    else if (mode === 'right') cx = 1 - win.ww / 2;
    else if (mode === 'face') { const a = rfAt(c.rfk, s); if (a) { cx = a.cx; cy = a.cy; } }
    return { cx, cy, win };
  }
  // (1.72: a cropped or turned clip is not face-framed — the faces were found in the whole picture)
  const rfOn = (c) => !!(c && c.rf && c.rf.mode && c.rf.mode !== 'off' && !picOn(c) && (!c.fit || c.fit === 'cover'));
  // the picture's place at file second s ({ sw, sh, x, y }), framed
  function rfPlace(m, c, W, H, s) {
    if (!rfOn(c)) return placement(m, c, W, H);
    const r = rfCenter(m, c, W, H, s);
    const p = r.win.p;
    return { sw: p.sw, sh: p.sh, x: Math.round(W / 2 - r.cx * p.sw), y: Math.round(H / 2 - r.cy * p.sh) };
  }
  // the export: overlay x / y as expressions of the segment's own time t
  // (file second = tin + (t - hold) * speed); the same smoothstep glides
  function rfExpr(m, c, W, H, tin, hold, k) {
    const r0 = rfPlace(m, c, W, H, tin);
    if (!(c.rf && c.rf.mode === 'face' && c.rfk && c.rfk.length > 1)) return { x: String(r0.x), y: String(r0.y) };
    const p = rfWindow(m, c, W, H).p;
    const segT = (s) => (s - tin) / k + hold;
    // only the part of the path this clip shows (a long talk cut into hundreds of clips)
    const t1 = (c.out == null ? Infinity : c.out) + 2, all = c.rfk;
    let i0 = 0;
    while (i0 + 1 < all.length && all[i0 + 1][0] <= tin - 2) i0++;
    let i1 = i0;
    while (i1 + 1 < all.length && all[i1][0] <= t1) i1++;
    const pts = all.slice(i0, i1 + 1).map((q) => [segT(q[0]), W / 2 - q[1] * p.sw, H / 2 - q[2] * p.sh]);
    const line = (j) => {
      const e = [String(r3(pts[0][j]))];
      for (let i = 1; i < pts.length; i++) {
        const d = pts[i][0] - pts[i - 1][0], dv = pts[i][j] - pts[i - 1][j];
        if (Math.abs(dv) < 1e-6 || d <= 0) continue;
        const u = 'clip((t-' + r3(pts[i - 1][0]) + ')/' + r3(d) + ',0,1)';
        e.push(r3(dv) + '*(3*pow(' + u + ',2)-2*pow(' + u + ',3))');
      }
      return sumX(e);
    };
    return { x: line(1), y: line(2) };
  }
  // ── the overlay track (1.21.0): B-roll, photos, logos ABOVE the main track ──
  // free placement in time: { id, m, in, out, start, scale, x, y, opacity,
  // volume (B-roll is silent unless raised), fit }. A photo has no length of
  // its own: in = 0, out = how long it shows.
  const ovLen = (o) => r3(Math.max(0, o.out - o.in));
  const ovEnd = (o) => r3(o.start + ovLen(o));
  function ovAt(ovl, t) { return (ovl || []).filter((o) => t >= o.start && t < ovEnd(o)); }
  function ovMove(ovl, id, start) { return ovl.map((o) => (o.id === id ? Object.assign({}, o, { start: r3(Math.max(0, start)) }) : o)); }
  // drag an edge: the start edge also moves where the file starts (a photo just
  // gets shorter / longer); never shorter than MIN, never past the file
  function ovTrim(ovl, id, edge, t, mediaDur) {
    return ovl.map((o) => {
      if (o.id !== id) return o;
      if (edge === 'in') {
        const ns = Math.max(0, Math.max(o.start - o.in, Math.min(ovEnd(o) - MIN, t)));
        return Object.assign({}, o, { start: r3(ns), in: r3(o.in + (ns - o.start)) });
      }
      const end = Math.min(o.start + ((mediaDur == null ? Infinity : mediaDur) - o.in), Math.max(o.start + MIN, t));
      return Object.assign({}, o, { out: r3(o.in + (end - o.start)) });
    });
  }


  // ── the text track (1.22.0): titles, lower thirds, text on a box ─────────
  // { id, text, sub (second line, lower third), preset: title | lower | box |
  //   plain, font: sans | menbere | serif | abyssinica, size (share of the
  //   canvas height), color, x, y (offset, share of the canvas), anim: auto |
  //   none | fade | slide | pop, start, in: 0, out (= how long it shows) }.
  // Drawn by libass (the caption styles' engine) with the shipped fonts.
  const TFONTS = { sans: 'Noto Sans Ethiopic', menbere: 'Menbere', serif: 'Noto Serif Ethiopic', abyssinica: 'Abyssinica SIL',
    yebse: 'Ethiopic Yebse', washra: 'Ethiopic WashRa Bold', agbalumo: 'Agbalumo', tint: 'Ethiopic Tint', fantuwua: 'Ethiopic Fantuwua',
    jiret: 'Ethiopia Jiret', hibur: 'Hibur Mono', gothic: 'Ethiopic Yigezu Bisrat Gothic',
    // 1.94.81: the other free Amharic fonts
    sanslight: 'Noto Sans Ethiopic Light', sansmedium: 'Noto Sans Ethiopic Medium', sanssemi: 'Noto Sans Ethiopic SemiBold', sansblack: 'Noto Sans Ethiopic Black',
    sanscond: 'Noto Sans Ethiopic Condensed', sanscondblack: 'Noto Sans Ethiopic Condensed Black',
    seriflight: 'Noto Serif Ethiopic Light', serifmedium: 'Noto Serif Ethiopic Medium', serifblack: 'Noto Serif Ethiopic Black',
    serifcond: 'Noto Serif Ethiopic Condensed', menberethin: 'Menbere Thin', menberelight: 'Menbere Light', menberemedium: 'Menbere Medium',
    washrasb: 'Ethiopic WashRa SemiBold', zelan: 'Ethiopic Zelan', hiwua: 'Ethiopic Hiwua', wookianos: 'Ethiopic Wookianos',
    goffer: 'Ethiopic Yigezu Bisrat Goffer', gsans: 'Google Sans' };
  // thin / light / medium weights: libass would thicken them for Bold, so never Bold
  const TNOBOLD = { sanslight: 1, sansmedium: 1, sanssemi: 1, seriflight: 1, serifmedium: 1, menberethin: 1, menberelight: 1, menberemedium: 1 };
  const TPRESETS = {
    title: { size: 0.085, anim: 'pop' },
    lower: { size: 0.05, anim: 'slide' },
    box: { size: 0.055, anim: 'fade' },
    plain: { size: 0.06, anim: 'fade' },
  };
  function assColor(hex, alpha) {
    const h = /^#?([0-9a-f]{6})$/i.exec(String(hex || '')) ? String(hex).replace('#', '') : 'FFFFFF';
    const a = Math.round(Math.max(0, Math.min(1, alpha == null ? 0 : alpha)) * 255).toString(16).padStart(2, '0');
    return '&H' + a.toUpperCase() + h.slice(4, 6).toUpperCase() + h.slice(2, 4).toUpperCase() + h.slice(0, 2).toUpperCase() + '&';
  }
  const assText = (t) => String(t || '').replace(/[{}]/g, '').replace(/\\/g, '/').replace(/\r?\n/g, '\\N');
  function assTime(t) {
    const cs = Math.max(0, Math.round(t * 100));
    return Math.floor(cs / 360000) + ':' + String(Math.floor(cs / 6000) % 60).padStart(2, '0') + ':' + String(Math.floor(cs / 100) % 60).padStart(2, '0') + '.' + String(cs % 100).padStart(2, '0');
  }
  // where a text item sits (pixels): its anchor point and alignment
  function textAnchor(t, W, H) {
    const preset = TPRESETS[t.preset] ? t.preset : 'plain';
    if (preset === 'lower') return { an: 1, x: Math.round(W * 0.06 + (Number(t.x) || 0) * W), y: Math.round(H * (H > W ? 0.72 : 0.82) + (Number(t.y) || 0) * H) };
    return { an: 5, x: Math.round(W / 2 + (Number(t.x) || 0) * W), y: Math.round(H / 2 + (Number(t.y) || 0) * H) };
  }
  // 1.28.0: each font's measurements (runtime/fonts/metrics.json, set by the
  // editor): scale = the size factor that makes every font look the same size;
  // css = browser px per libass size (libass sizes a font by its line box,
  // a browser by its em), so the preview shows exactly what the export draws
  let FONTINFO = {};
  function setFontInfo(metrics) {
    FONTINFO = {};
    Object.keys(TFONTS).forEach((id) => {
      const m = metrics && (metrics[TFONTS[id] + '|1'] || metrics[TFONTS[id] + '|0']);
      if (m) FONTINFO[id] = { scale: Number(m.scale) || 1, css: m.upm && m.em ? m.upm / m.em : 1 };
    });
  }
  // ✍ 1.85: any font — the computer's own Amharic fonts and font files the
  // editor adds. id 'u:' + its family name (the same on every computer);
  // libass finds it by that name in the export's fonts folder.
  const USERINFO = {};
  function addFont(id, family, f) {
    if (!/^u:/.test(String(id)) || !family) return;
    TFONTS[id] = family;
    USERINFO[id] = { scale: 1, css: f && f.upm && f.em ? f.upm / f.em : 1 };
  }
  const fontInfo = (id) => (TFONTS[id] ? FONTINFO[id] || USERINFO[id] : FONTINFO.sans) || { scale: 1, css: 1 };
  // what a font file is (rd(offset, length) -> bytes): its family name, its
  // sizes (libass: usWinAscent + usWinDescent = the font size) and whether
  // it has Amharic letters. TrueType, OpenType and collections (first face).
  function fontFacts(rd) {
    try {
      const dv = (off, len) => { const b = rd(off, len); return b && b.length >= len ? new DataView(b.buffer, b.byteOffset, len) : null; };
      let base = 0;
      let h = dv(0, 16);
      if (!h) return null;
      if (h.getUint32(0) === 0x74746366) { base = h.getUint32(12); h = dv(base, 12); if (!h) return null; }
      const n = h.getUint16(4);
      if (!n || n > 200) return null;
      const dir = dv(base + 12, 16 * n);
      if (!dir) return null;
      const T = {};
      for (let i = 0; i < n; i++) {
        const tag = String.fromCharCode(dir.getUint8(i * 16), dir.getUint8(i * 16 + 1), dir.getUint8(i * 16 + 2), dir.getUint8(i * 16 + 3));
        T[tag] = { off: dir.getUint32(i * 16 + 8), len: dir.getUint32(i * 16 + 12) };
      }
      if (!T.head || !T.name || !T.cmap) return null;
      const upm = dv(T.head.off + 18, 2).getUint16(0);
      let em = 0, bold = false;
      if (T['OS/2'] && T['OS/2'].len >= 78) {
        const o = dv(T['OS/2'].off, 78);
        em = o.getUint16(74) + o.getUint16(76);
        bold = o.getUint16(4) >= 600 || !!(o.getUint16(62) & 32);
      }
      if (!em && T.hhea) { const hh = dv(T.hhea.off, 8); em = hh.getInt16(4) - hh.getInt16(6); }
      // the names (1 = family, 2 = style)
      const nm = dv(T.name.off, 6), cnt = nm.getUint16(2), sOff = T.name.off + nm.getUint16(4);
      const recs = dv(T.name.off + 6, 12 * cnt);
      const names = {};
      for (let i = 0; i < cnt; i++) {
        const pid = recs.getUint16(i * 12), lang = recs.getUint16(i * 12 + 4), id = recs.getUint16(i * 12 + 6);
        const len = recs.getUint16(i * 12 + 8), off = recs.getUint16(i * 12 + 10);
        if ((id !== 1 && id !== 2) || (pid !== 3 && pid !== 1) || !len) continue;
        const rank = pid === 3 ? (lang === 0x409 ? 3 : 2) : 1;
        if (names[id] && names[id].rank >= rank) continue;
        const b = rd(sOff + off, len);
        if (!b) continue;
        let s = '';
        if (pid === 3) { for (let j = 0; j + 1 < b.length; j += 2) s += String.fromCharCode((b[j] << 8) | b[j + 1]); } else { for (let j = 0; j < b.length; j++) s += String.fromCharCode(b[j]); }
        names[id] = { rank, s: s.trim() };
      }
      // Amharic letters: is U+1200 (ሀ) in its character map?
      const cm = dv(T.cmap.off, 4), ns = cm.getUint16(2);
      const sub = dv(T.cmap.off + 4, 8 * ns);
      let ethiopic = false;
      for (let i = 0; i < ns && !ethiopic; i++) {
        const so = T.cmap.off + sub.getUint32(i * 8 + 4);
        const f = dv(so, 2);
        if (!f) continue;
        const fmt = f.getUint16(0);
        if (fmt === 4) {
          const hd = dv(so, 14), seg = hd.getUint16(6) / 2;
          const ends = dv(so + 14, seg * 2), starts = dv(so + 16 + seg * 2, seg * 2);
          for (let k = 0; k < seg; k++) if (starts.getUint16(k * 2) <= 0x1200 && ends.getUint16(k * 2) >= 0x1200) { ethiopic = true; break; }
        } else if (fmt === 12) {
          const g = Math.min(dv(so, 16).getUint32(12), 50000), gr = dv(so + 16, 12 * g);
          for (let k = 0; k < g; k++) if (gr.getUint32(k * 12) <= 0x1200 && gr.getUint32(k * 12 + 4) >= 0x1200) { ethiopic = true; break; }
        }
      }
      if (!names[1] || !names[1].s) return null;
      return { family: names[1].s, style: names[2] ? names[2].s : '', upm, em: em || upm, ethiopic, bold };
    } catch (e) { return null; }
  }
  function textSize(t, H) {
    const preset = TPRESETS[t.preset] ? t.preset : 'plain';
    return Math.round(H * (Number(t.size) || TPRESETS[preset].size) * fontInfo(t.font).scale);
  }
  // the free version's small tag in the top corner (amh_styles.py _tag_line)
  const TAG_TEXT = 'Amharic Captions Pro';
  function tagLine(W, H, end) {
    const size = Math.max(12, Math.round(Math.min(W, H) * 0.028));
    return 'Dialogue: 99,' + assTime(0) + ',' + assTime(end) + ',T,,0,0,0,,{\\an9\\pos(' + (W - Math.round(W * 0.03)) + ',' + Math.round(H * 0.03) + ')\\fs' + size +
      '\\bord' + (Math.round(size * 0.8) / 10) + '\\shad0\\b0\\1c&H00FFFFFF&\\3c&H00000000&\\alpha&H30&\\fnNoto Sans Ethiopic}' + TAG_TEXT;
  }
  function textAss(items, W, H, totalLen, opts) {
    const head = ['[Script Info]', 'ScriptType: v4.00+', 'PlayResX: ' + W, 'PlayResY: ' + H, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: T,Noto Sans Ethiopic,60,&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,3,2,5,0,0,0,1',
      'Style: B,Noto Sans Ethiopic,60,&H00FFFFFF,&H00FFFFFF,&H4D0E1210,&H00000000,-1,0,0,0,100,100,0,0,3,14,0,5,0,0,0,1',
      '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'];
    const ev = [];
    (items || []).forEach((t) => {
      if (t.tpl) { tplAss(t, W, H, totalLen).forEach((x) => ev.push(x)); return; }      // 🇪🇹 a template (1.62)
      const st = Number(t.start) || 0;
      const en = Math.min(totalLen == null ? Infinity : totalLen, st + Math.max(0, t.out - (t.in || 0)));
      if (en <= st || !String(t.text || '').trim()) return;
      const preset = TPRESETS[t.preset] ? t.preset : 'plain';
      const P = TPRESETS[preset];
      const fs = textSize(t, H);
      const fn = (TFONTS[t.font] || TFONTS.sans) + (TNOBOLD[t.font] ? '\\b0' : '');
      const col = assColor(t.color || '#FFFFFF');
      const a = textAnchor(t, W, H);
      const anim = t.anim && t.anim !== 'auto' ? t.anim : P.anim;
      const fx = (x, y) => {
        if (anim === 'fade') return '\\fad(300,250)\\pos(' + x + ',' + y + ')';
        if (anim === 'slide') return '\\fad(200,200)\\move(' + (x - Math.round(W * 0.05)) + ',' + y + ',' + x + ',' + y + ',0,350)';
        if (anim === 'pop') return '\\fad(120,180)\\pos(' + x + ',' + y + ')\\fscx70\\fscy70\\t(0,180,\\fscx106\\fscy106)\\t(180,300,\\fscx100\\fscy100)';
        return '\\pos(' + x + ',' + y + ')';
      };
      const lay = 2 * Math.max(0, Math.floor(Number(t.row) || 0));      // 🎚 its track (1.68)
      const line = (style, tags, text) => ev.push('Dialogue: ' + lay + ',' + assTime(st) + ',' + assTime(en) + ',' + style + ',,0,0,0,,{' + tags + '}' + assText(text));
      if (preset === 'lower') {
        // name on a dark box, title under it, an accent bar on the left
        const sub = String(t.sub || '').trim();
        const subFs = Math.round(fs * 0.62);
        const nameY = sub ? a.y - Math.round(subFs * 1.5) : a.y;
        const barH = sub ? Math.round(fs * 1.25 + subFs * 1.5) : Math.round(fs * 1.25);
        // drawn from its top-left corner (a drawing anchored at the bottom with
        // negative coordinates lands one bar-height too high in libass)
        const bw = Math.max(4, Math.round(fs * 0.12));
        ev.push('Dialogue: 1,' + assTime(st) + ',' + assTime(en) + ',T,,0,0,0,,{\\an7\\bord0\\shad0\\c' + assColor(t.accent || '#2ECC71') +
          fx(a.x - Math.round(fs * 0.45), a.y - barH + Math.round(fs * 0.08)) + '\\p1}m 0 0 l ' + bw + ' 0 ' + bw + ' ' + barH + ' 0 ' + barH + '{\\p0}');
        line('B', '\\an1\\fn' + fn + '\\fs' + fs + '\\c' + col + (TNOBOLD[t.font] ? '' : '\\b1') + fx(a.x, nameY), t.text);
        if (sub) line('B', '\\an1\\fn' + fn + '\\fs' + subFs + '\\c' + assColor(t.subColor || '#C9D6CF') + '\\b0' + fx(a.x, a.y), sub);
      } else if (preset === 'box') {
        line('B', '\\an5\\fn' + fn + '\\fs' + fs + '\\c' + col + fx(a.x, a.y), t.text);
      } else {
        line('T', '\\an5\\fn' + fn + '\\fs' + fs + '\\c' + col + '\\bord' + (preset === 'title' ? 5 : 3) + '\\shad2' + fx(a.x, a.y), t.text);
      }
    });
    if (opts && opts.tag && totalLen > 0) ev.push(tagLine(W, H, totalLen));
    return head.concat(ev).join('\n') + '\n';
  }


  // ── 🇪🇹 Templates (1.62) ─────────────────────────────────────────────────
  // Animated titles made of layers (rect / poly / text), each with its own
  // motion. The SAME layers make the export (libass lines: \t with accel,
  // \move, \clip, \frz) and the preview (studio_edit draws them on a canvas
  // with tplState) — so the preview is the export. A template is a text item
  // with `tpl`: { tpl, text, sub, accent, color, font, size, fx, fy, speed,
  // end ('fade'|'none': how it ends), theme (holidays) }.
  let MEASURE = null;                 // (text, font, S, bold, fsp) -> px width; set by the editor (the real fonts)
  function setMeasure(fn) { MEASURE = fn; }
  const measureText = (text, font, S, bold, fsp) => {
    if (MEASURE) { try { const w = MEASURE(text, font, S, bold, fsp || 0); if (w > 0) return w; } catch (e) {} }
    const n = Array.from(String(text || '')).length;
    return n * S * (bold ? 0.62 : 0.58) + Math.max(0, n - 1) * (fsp || 0);
  };
  const HOLIDAYS = {
    meskel: { name: ['መስቀል', 'Meskel'], text: 'እንኳን ለብርሃነ መስቀሉ በሰላም አደረሳችሁ', a: '#FFC300', c: '#FFFFFF', d: '#2E7D32' },
    timket: { name: ['ጥምቀት', 'Timket'], text: 'እንኳን ለብርሃነ ጥምቀቱ በሰላም አደረሳችሁ', a: '#42A5F5', c: '#FFFFFF', d: '#FFFFFF' },
    enkutatash: { name: ['እንቁጣጣሽ', 'New Year'], text: 'እንኳን ለአዲሱ ዓመት በሰላም አደረሳችሁ', a: '#FFD600', c: '#FFFFFF', d: '#43A047' },
    genna: { name: ['ገና', 'Genna'], text: 'እንኳን ለብርሃነ ልደቱ በሰላም አደረሳችሁ', a: '#E53935', c: '#FFFFFF', d: '#FFC107' },
    fasika: { name: ['ፋሲካ', 'Fasika'], text: 'እንኳን ለብርሃነ ትንሣኤው በሰላም አደረሳችሁ', a: '#AB47BC', c: '#FFFFFF', d: '#FFD54F' },
    eid: { name: ['ኢድ', 'Eid'], text: 'ኢድ ሙባረክ', a: '#26A69A', c: '#FFFFFF', d: '#FFD54F' },
    any: { name: ['በዓል', 'Holiday'], text: 'መልካም በዓል', a: '#FFC107', c: '#FFFFFF', d: '#FFFFFF' },
  };
  // the catalogue: group, names, default texts, look; build -> layers
  // 1.94.82 (owner: "the text templates look cheap - no premium look"): every
  // template redrawn with one set of rules, refined default colours, placed
  // below the face; + kinetic type and gold (our own designs in the genres
  // of the owner's reference titles)
  const TEMPLATES = {
    studio: { g: 'studio', name: ['የራስዎ ርዕስ', 'Your own title'], text: 'የእርስዎ ርዕስ', sub: '', accent: '#FFD60A', color: '#FFFFFF', fx: 0.5, fy: 0.5 },
    hook: { g: 'hook', name: ['ርዕስ በሳጥን', 'Hook on a box'], text: 'ይህን ማወቅ አለብዎት!', sub: '', accent: '#FFC857', color: '#111111', fx: 0.5, fy: 0.64 },
    slam: { g: 'hook', name: ['ኃይለኛ ርዕስ', 'Slam title'], text: 'አስደናቂ ውጤት', sub: 'በ3 ቀን ብቻ', accent: '#FFC857', color: '#FFFFFF', fx: 0.5, fy: 0.62 },
    cinema: { g: 'hook', name: ['ሲኒማ ርዕስ', 'Cinematic title'], text: 'የኢትዮጵያ ታሪክ', sub: 'ክፍል አንድ', accent: '#E8C77A', color: '#FFFFFF', font: 'serif', fx: 0.5, fy: 0.62 },
    stack: { g: 'hook', name: ['ባለ ሁለት መስመር', 'Two-line title'], text: 'ቡና በኢትዮጵያ', sub: 'ዛሬ የምናየው', accent: '#3DDC97', color: '#FFFFFF', fx: 0.08, fy: 0.64 },
    // 1.94.82 kinetic type: "*" before the word that should be big (else the longest word)
    k_stack: { g: 'kinetic', name: ['ትልቅ ቃል · ደረጃ', 'Big word · stack'], text: 'ስኬት *ስትራቴጂ ይጠይቃል', sub: '', accent: '#FF3B30', color: '#FFFFFF', fx: 0.5, fy: 0.62 },
    k_side: { g: 'kinetic', name: ['ትልቅ ቃል · ጎን', 'Big word · side'], text: 'በ *3 ደቂቃ ብቻ', sub: '', accent: '#FFB020', color: '#FFFFFF', fx: 0.5, fy: 0.62 },
    k_center: { g: 'kinetic', name: ['ትልቅ ቃል · መሃል', 'Big word · centre'], text: 'ታሪክዎን *በቪዲዮ ይንገሩ', sub: '', accent: '#2EE6A6', color: '#FFFFFF', fx: 0.5, fy: 0.62 },
    k_tag: { g: 'kinetic', name: ['ትልቅ ቃል · ምልክት', 'Big word · tag'], text: 'ገቢዎ *ይጨምራል በእጥፍ', sub: '', accent: '#4CC9F0', color: '#FFFFFF', fx: 0.5, fy: 0.62 },
    k_ladder: { g: 'kinetic', name: ['ደረጃ በደረጃ', 'Staircase'], text: 'ሁሉም ነገር የሚጀምረው *ከሀሳብ ነው', sub: '', accent: '#FF4FA3', color: '#FFFFFF', fx: 0.5, fy: 0.62 },
    k_hollow: { g: 'kinetic', name: ['ባዶ ቃል', 'Outline word'], text: 'ቪዲዮዎ *ይናገር', sub: '', accent: '#FF3B30', color: '#FFFFFF', fx: 0.5, fy: 0.62 },
    // 1.94.82 gold: the accent from light to deep (any colour: silver, rose gold ...)
    g_title: { g: 'gold', name: ['የወርቅ ርዕስ', 'Gold title'], text: 'ዕንቁ', sub: 'የቅንጦት ስብስብ', accent: '#E2B755', color: '#EFE6D2', font: 'serif', fx: 0.5, fy: 0.6 },
    g_name: { g: 'gold', name: ['የወርቅ ስም ጽሑፍ', 'Gold lower third'], text: 'ሰላም ታደሰ', sub: 'ዋና ሥራ አስኪያጅ', accent: '#E2B755', color: '#EFE6D2', font: 'serif', fx: 0.07, fy: 0.8 },
    g_frame: { g: 'gold', name: ['የወርቅ ፍሬም', 'Gold frame'], text: 'ታላቅ ምርቃት', sub: 'እንኳን ደህና መጡ', accent: '#E2B755', color: '#EFE6D2', font: 'serif', fx: 0.5, fy: 0.64 },
    g_offer: { g: 'gold', name: ['የወርቅ ቅናሽ', 'Gold offer'], text: '-30%', sub: 'ዛሬ ብቻ', accent: '#E2B755', color: '#EFE6D2', fx: 0.5, fy: 0.64 },
    lower: { g: 'name', name: ['ዘመናዊ የስም ጽሑፍ', 'Modern lower third'], text: 'አበበ በቀለ', sub: 'ሥራ ፈጣሪ', accent: '#3DDC97', color: '#FFFFFF', fx: 0.06, fy: 0.82 },
    minimal: { g: 'name', name: ['ቀላል የስም ጽሑፍ', 'Minimal lower third'], text: 'ሰላም ታደሰ', sub: 'ጋዜጠኛ', accent: '#FFFFFF', color: '#FFFFFF', fx: 0.06, fy: 0.82 },
    pill: { g: 'name', name: ['የስም ካፕሱል', 'Name pill'], text: 'ዮሐንስ ዳዊት', sub: '', accent: '#3DDC97', color: '#111111', fx: 0.5, fy: 0.8 },
    subscribe: { g: 'social', name: ['ሰብስክራይብ', 'Subscribe button'], text: 'ሰብስክራይብ', sub: 'ተመዝግበዋል', accent: '#FF0033', color: '#FFFFFF', fx: 0.5, fy: 0.78 },
    follow: { g: 'social', name: ['ተከተሉን', 'Follow us'], text: '@your.channel', sub: 'ተከተሉን', accent: '#FE2C55', color: '#FFFFFF', fx: 0.5, fy: 0.78 },
    cta: { g: 'social', name: ['ጥሪ ከቀስት ጋር', 'Call to action'], text: 'ሊንኩን ይጫኑ', sub: '', accent: '#FFC857', color: '#111111', fx: 0.5, fy: 0.62 },
    banner: { g: 'social', name: ['የታች ባነር', 'Bottom banner'], text: 'ለበለጠ መረጃ ይደውሉ', sub: '0911 00 00 00', accent: '#FFC857', color: '#FFFFFF', fx: 0.5, fy: 0.86 },
    quote: { g: 'text', name: ['ጥቅስ', 'Quote'], text: 'ትዕግስት መራራ ናት፣ ፍሬዋ ግን ጣፋጭ ነው', sub: 'ተረት', accent: '#E8C77A', color: '#FFFFFF', font: 'serif', fx: 0.5, fy: 0.6 },
    number: { g: 'text', name: ['ቁጥር ዝርዝር', 'Numbered point'], text: 'በጠዋት ውሃ ይጠጡ', sub: '1', accent: '#3DDC97', color: '#FFFFFF', fx: 0.08, fy: 0.62 },
    price: { g: 'text', name: ['ቅናሽ ማህተም', 'Sale badge'], text: '-30%', sub: 'ቅናሽ', accent: '#FF4D4F', color: '#FFFFFF', fx: 0.76, fy: 0.3 },
    holiday: { g: 'holiday', name: ['የበዓል ሰላምታ', 'Holiday greeting'], text: '', sub: 'ከ ቤተሰቦቻችን', accent: '', color: '', theme: 'meskel', fx: 0.5, fy: 0.6 },
  };
  const TPL_GROUPS = { studio: ['ርዕስ ስቱዲዮ', 'Title studio'], hook: ['ርዕስ', 'Titles'], kinetic: ['ኪነቲክ ጽሑፍ', 'Kinetic type'], gold: ['ወርቅ', 'Gold'], name: ['የስም ጽሑፍ', 'Names'], social: ['ሶሻል እና ጥሪ', 'Social & CTA'], text: ['ጥቅስ እና ዝርዝር', 'Quotes & lists'], holiday: ['በዓላት', 'Holidays'] };
  const TPL_SPEED = { slow: 1.4, normal: 1, fast: 0.7 };
  // the look of a template item, defaults filled in
  function tplOf(t) {
    const D = TEMPLATES[t.tpl] || TEMPLATES.hook;
    const th = HOLIDAYS[t.theme] || HOLIDAYS[D.theme] || HOLIDAYS.meskel;
    const hol = (TEMPLATES[t.tpl] ? t.tpl : 'hook') === 'holiday';
    const hex = (v, d) => (/^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v) : d);
    // 1.94.82: "*" before a word marks the key word (kinetic type); it never shows
    const raw = String(t.text == null ? (hol ? th.text : D.text) : t.text).replace(/\s*\n\s*/g, ' ').trim();
    const words = raw ? raw.split(/\s+/) : [];
    let key = words.findIndex((w) => /^\*\S/.test(w));
    const clean = words.map((w) => w.replace(/^\*(?=\S)/, ''));
    if (key < 0) clean.forEach((w, i) => { if (key < 0 || Array.from(w).length > Array.from(clean[key]).length) key = i; });
    return {
      id: TEMPLATES[t.tpl] ? t.tpl : 'hook', D, th,
      text: clean.join(' '), words: clean, key: Math.max(0, key),
      sub: String(t.sub == null ? D.sub : t.sub).replace(/\s*\n\s*/g, ' ').trim(),
      accent: hex(t.accent, hol ? th.a : D.accent), color: hex(t.color, hol ? th.c : D.color),
      font: TFONTS[t.font] ? t.font : (D.font || 'sans'),
      size: Math.max(0.5, Math.min(2, Number(t.size) || 1)),
      fx: t.fx == null ? D.fx : Number(t.fx), fy: t.fy == null ? D.fy : Number(t.fy),
      k: TPL_SPEED[t.speed] || 1, out: t.end === 'none' ? 'none' : 'fade',
    };
  }
  // ── ✍ Title studio (1.85) ─────────────────────────────────────────────
  // One title, every look: any font, outline (width, colour), shadow
  // (distance, softness, colour — softness on a coloured outline = a glow),
  // a background (box / pill / marker / line), letter spacing, alignment and
  // 30 animations — the whole line, word by word or letter by letter. Built
  // from the same layers as the templates, so the preview is the export.
  const TITLE_BG = ['none', 'box', 'pill', 'mark', 'line'];
  const TITLE_ALIGN = ['c', 'l', 'r'];
  const tnum = (v, lo, hi, d) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const thex = (v, d) => (/^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v).toUpperCase() : d);
  // the animations: unit (the whole line, each word, each letter), the step
  // between units (s) and what each unit does from its own start d
  const tpop = (A, d) => [A('sc', d, d + 0.18, 0, 108, 0.5), A('sc', d + 0.18, d + 0.3, 108, 100), A('al', d, d + 0.12, 0, 1)];
  const tslam = (A, d) => [A('sc', d, d + 0.22, 170, 100, 0.4), A('al', d, d + 0.12, 0, 1)];
  const tmv = (A, d, dx, dy, t1) => [A('mv', d, d + (t1 || 0.35), [dx, dy], [0, 0]), A('al', d, d + Math.min(0.3, t1 || 0.3), 0, 1)];
  const tfade = (A, d, t1) => [A('al', d, d + (t1 || 0.4), 0, 1)];
  const trand = (i, s) => { const x = Math.sin((i + 1) * 12.9898 + (s || 0) * 78.233) * 43758.5453; return x - Math.floor(x); };
  const TITLE_ANIMS = {
    // the whole line
    fade: { unit: 'all', name: ['ደብዝዞ ይገባል', 'Fade'], f: (A, d) => tfade(A, d) },
    pop: { unit: 'all', name: ['ብቅ', 'Pop'], f: tpop },
    slam: { unit: 'all', name: ['ይመታል', 'Slam'], f: tslam },
    zoom: { unit: 'all', name: ['ከቅርብ', 'Zoom in'], f: (A, d, u) => [A('sc', d, d + 0.5, 135, 100, 0.5), A('bl', d, d + 0.5, 10 * u, 0, 0.5), A('al', d, d + 0.3, 0, 1)] },
    rise: { unit: 'all', name: ['ከታች ይወጣል', 'Rise'], f: (A, d, u) => tmv(A, d, 0, 50 * u, 0.4) },
    drop: { unit: 'all', name: ['ከላይ ይወርዳል', 'Drop'], f: (A, d, u) => tmv(A, d, 0, -70 * u, 0.35) },
    left: { unit: 'all', name: ['ከግራ', 'From the left'], f: (A, d, u) => tmv(A, d, -160 * u, 0, 0.4) },
    right: { unit: 'all', name: ['ከቀኝ', 'From the right'], f: (A, d, u) => tmv(A, d, 160 * u, 0, 0.4) },
    wipe: { unit: 'all', name: ['ይገለጣል', 'Wipe'], f: (A, d) => [A('wipe', d, d + 0.6, 0, 1, 0.6)] },
    spread: { unit: 'all', name: ['ይሰፋል', 'Spread'], f: (A, d, u, i, base) => [A('sp', d, d + 1.2, base + 26 * u, base, 0.5), A('al', d, d + 0.6, 0, 1)] },
    blur: { unit: 'all', name: ['ከብዥታ', 'Blur in'], f: (A, d, u) => [A('bl', d, d + 0.5, 22 * u, 0, 0.6), A('al', d, d + 0.4, 0, 1)] },
    spin: { unit: 'all', name: ['እየዞረ', 'Spin'], f: (A, d) => [A('rot', d, d + 0.5, -120, 0, 0.5), A('sc', d, d + 0.5, 30, 100, 0.5), A('al', d, d + 0.2, 0, 1)] },
    swing: { unit: 'all', name: ['ይወዛወዛል', 'Swing'], f: (A, d) => [A('rot', d, d + 0.25, 14, -5, 0.6), A('rot', d + 0.25, d + 0.45, -5, 0), A('al', d, d + 0.15, 0, 1)] },
    flip: { unit: 'all', sy: true, name: ['ከፍ ይላል', 'Stretch up'], f: (A, d) => [A('sc', d, d + 0.2, 0, 112, 0.5), A('sc', d + 0.2, d + 0.32, 112, 100), A('al', d, d + 0.1, 0, 1)] },
    jelly: { unit: 'all', name: ['ጄሊ', 'Jelly'], f: (A, d) => [A('sc', d, d + 0.18, 0, 118, 0.5), A('sc', d + 0.18, d + 0.3, 118, 92), A('sc', d + 0.3, d + 0.4, 92, 104), A('sc', d + 0.4, d + 0.5, 104, 100), A('al', d, d + 0.1, 0, 1)] },
    // word by word
    wpop: { unit: 'word', s: 0.14, name: ['ቃል በቃል ብቅ', 'Words pop'], f: tpop },
    wrise: { unit: 'word', s: 0.14, name: ['ቃል በቃል ከታች', 'Words rise'], f: (A, d, u) => tmv(A, d, 0, 40 * u, 0.35) },
    wfade: { unit: 'word', s: 0.2, name: ['ቃል በቃል ይገባል', 'Words fade'], f: (A, d) => tfade(A, d, 0.35) },
    wslam: { unit: 'word', s: 0.18, name: ['ቃል በቃል ይመታል', 'Words slam'], f: tslam },
    wdrop: { unit: 'word', s: 0.14, name: ['ቃል በቃል ከላይ', 'Words drop'], f: (A, d, u) => tmv(A, d, 0, -50 * u, 0.3) },
    // letter by letter
    type: { unit: 'letter', s: 0.06, name: ['እንደ ታይፕ', 'Typewriter'], f: (A, d) => [A('al', d, d + 0.01, 0, 1)] },
    lfade: { unit: 'letter', s: 0.04, name: ['ፊደል በፊደል ይገባል', 'Letters fade'], f: (A, d) => tfade(A, d, 0.25) },
    lpop: { unit: 'letter', s: 0.04, name: ['ፊደል በፊደል ብቅ', 'Letters pop'], f: tpop },
    lrise: { unit: 'letter', s: 0.04, name: ['ፊደል በፊደል ከታች', 'Letters rise'], f: (A, d, u) => tmv(A, d, 0, 34 * u, 0.3) },
    ldrop: { unit: 'letter', s: 0.04, name: ['ፊደል በፊደል ከላይ', 'Letters drop'], f: (A, d, u) => tmv(A, d, 0, -44 * u, 0.3) },
    lspin: { unit: 'letter', s: 0.05, name: ['ፊደል በፊደል እየዞረ', 'Letters spin'], f: (A, d) => [A('rot', d, d + 0.35, -180, 0, 0.5), A('sc', d, d + 0.35, 0, 100, 0.5), A('al', d, d + 0.1, 0, 1)] },
    lblur: { unit: 'letter', s: 0.04, name: ['ፊደል በፊደል ከብዥታ', 'Letters blur'], f: (A, d, u) => [A('bl', d, d + 0.35, 16 * u, 0, 0.6), A('al', d, d + 0.3, 0, 1)] },
    lzoom: { unit: 'letter', s: 0.04, name: ['ፊደል በፊደል ከቅርብ', 'Letters zoom'], f: (A, d) => [A('sc', d, d + 0.3, 300, 100, 0.5), A('al', d, d + 0.2, 0, 1)] },
    lslide: { unit: 'letter', s: 0.03, name: ['ፊደል በፊደል ከቀኝ', 'Letters slide'], f: (A, d, u) => tmv(A, d, 70 * u, 0, 0.3) },
    scatter: { unit: 'letter', s: 0.03, rand: true, name: ['ተበትኖ ይሰበሰባል', 'Scatter'],
      f: (A, d, u, i) => [A('mv', d, d + 0.45, [(trand(i, 1) - 0.5) * 260 * u, (trand(i, 2) - 0.5) * 200 * u], [0, 0]), A('rot', d, d + 0.45, (trand(i, 3) - 0.5) * 160, 0, 0.5), A('al', d, d + 0.25, 0, 1)] },
  };
  function titleOf(t) {
    return {
      ow: tnum(t.ow, 0, 16, 0), oc: thex(t.oc, '#000000'),
      sd: tnum(t.sd, 0, 24, 0), sb: tnum(t.sb, 0, 24, 0), shc: thex(t.shc, '#000000'), sha: tnum(t.sha, 0, 1, 0.6),
      bg: TITLE_BG.indexOf(t.bg) >= 0 ? t.bg : 'none', lsp: tnum(t.lsp, -6, 40, 0), gr: !!t.gr,
      align: TITLE_ALIGN.indexOf(t.align) >= 0 ? t.align : 'c',
      anim: TITLE_ANIMS[t.anim] || t.anim === 'none' ? t.anim : 'pop',
    };
  }
  // one tap: a whole look (outline, shadow, background, colours)
  const TITLE_LOOKS = {
    clean: { name: ['ንጹሕ', 'Clean'], v: { ow: 0, sd: 4, sb: 10, bg: 'none', color: '#FFFFFF', font: 'sansblack' } },
    outline: { name: ['ወፍራም ጠርዝ', 'Bold outline'], v: { ow: 8, oc: '#000000', sd: 0, sb: 0, bg: 'none', color: '#FFFFFF', font: 'sansblack' } },
    yellow: { name: ['ቢጫ ኃይል', 'Yellow punch'], v: { ow: 8, oc: '#000000', sd: 6, sb: 0, sha: 0.9, bg: 'none', color: '#FFD60A', font: 'sansblack' } },
    neon: { name: ['ኒዮን', 'Neon glow'], v: { ow: 4, oc: '#00C2FF', sd: 0, sb: 14, bg: 'none', color: '#FFFFFF', font: 'sans' } },
    gold: { name: ['ወርቅ', 'Gold'], v: { ow: 0, sd: 4, sb: 12, sha: 0.8, bg: 'none', color: '#E2B755', font: 'serifblack', gr: 1 } },
    box: { name: ['በሳጥን', 'On a box'], v: { ow: 0, sd: 0, sb: 0, bg: 'box', accent: '#111111', color: '#FFFFFF', font: 'sansblack' } },
    pill: { name: ['ካፕሱል', 'Pill'], v: { ow: 0, sd: 0, sb: 0, bg: 'pill', accent: '#FFD60A', color: '#111111', font: 'sansblack' } },
    marker: { name: ['ማርከር', 'Marker'], v: { ow: 0, sd: 0, sb: 0, bg: 'mark', accent: '#3DDC84', color: '#06210F', font: 'sansblack' } },
    // 1.94.4 pack: our own looks (gold / luxury in the spirit of the owner's Luxury titles)
    luxury: { name: ['ቅንጦት', 'Luxury'], v: { ow: 1, oc: '#3A2400', sd: 0, sb: 12, bg: 'none', color: '#E9C46A', font: 'serifmedium', lsp: 6, gr: 1 } },
    goldbar: { name: ['የወርቅ መስመር', 'Gold bar'], v: { ow: 0, sd: 4, sb: 10, bg: 'line', accent: '#F5C542', color: '#FFFFFF', font: 'serifblack' } },
    fire: { name: ['እሳት', 'Fire'], v: { ow: 3, oc: '#B31900', sd: 0, sb: 14, bg: 'none', color: '#FF7A1A', font: 'yebse', gr: 1 } },
    ice: { name: ['በረዶ', 'Ice'], v: { ow: 3, oc: '#0B4F8A', sd: 0, sb: 12, bg: 'none', color: '#8FD6FF', font: 'sansblack', gr: 1 } },
    pinkpill: { name: ['ሮዝ ካፕሱል', 'Pink pill'], v: { ow: 0, sd: 0, sb: 0, bg: 'pill', accent: '#FF2E97', color: '#FFFFFF', font: 'sansblack' } },
    news: { name: ['ዜና', 'News'], v: { ow: 0, sd: 0, sb: 0, bg: 'box', accent: '#C8102E', color: '#FFFFFF', font: 'washra' } },
    sticker: { name: ['ስቲከር', 'Sticker'], v: { ow: 0, sd: 0, sb: 0, bg: 'pill', accent: '#FFFFFF', color: '#111111', font: 'agbalumo' } },
    hacker: { name: ['ሀከር', 'Hacker'], v: { ow: 3, oc: '#00751E', sd: 0, sb: 12, bg: 'none', color: '#7CFF9B', font: 'hibur' } },
    brush: { name: ['ብሩሽ', 'Brush'], v: { ow: 2, oc: '#000000', sd: 5, sb: 4, sha: 0.8, bg: 'none', color: '#FFFFFF', font: 'tint' } },
    minimal: { name: ['ቀላል', 'Minimal'], v: { ow: 0, sd: 3, sb: 8, bg: 'none', color: '#FFFFFF', lsp: 6, font: 'sansmedium' } },
    comic: { name: ['ኮሚክ', 'Comic'], v: { ow: 9, oc: '#000000', sd: 8, sb: 0, sha: 0.9, bg: 'none', color: '#FFE000', font: 'washra' } },
    royal: { name: ['ንጉሣዊ', 'Royal'], v: { ow: 1, oc: '#2A1E00', sd: 4, sb: 12, sha: 0.8, bg: 'none', color: '#E8C878', font: 'abyssinica', gr: 1 } },
  };
  function titleLook(name) { const L = TITLE_LOOKS[name]; return L ? Object.assign({ oc: '#000000', shc: '#000000', sha: 0.6, lsp: 0, gr: 0 }, L.v) : null; }
  // layers in canvas px: { kind, x, y (centre), w, h, r, color, a, text, S, font, bold, ob (outline), oc, sh,
  //   on, off (s, relative), an: [{ p, t0, t1, from, to, accel }] } — p: 'sc' (scale %), 'al' (0-1),
  //   'mv' ([dx, dy] -> [0, 0], linear like \move), 'sp' (letter spacing), 'wipe' (0-1 shown from the left), 'rot' (deg)
  function tplLayers(t, W, H) {
    const P = tplOf(t);
    // (a phone held tall: everything a little bigger)
    const u = Math.min(W, H) / 1080 * P.size * (H > W * 1.5 ? 1.22 : H > W ? 1.1 : 1), k = P.k;
    const len = Math.max(0.5, ovLen(t));
    const ax = P.fx * W, ay = P.fy * H, F = P.font;
    const L = [];
    const tw = (text, S, bold, fsp) => measureText(text, F, S, bold, fsp);
    const A = (p, t0, t1, from, to, accel) => ({ p, t0: t0 * k, t1: t1 * k, from, to, accel: accel == null ? 1 : accel });
    const rect = (o) => { L.push(Object.assign({ kind: 'rect', r: 0, a: 1, an: [] }, o)); return L[L.length - 1]; };
    const text = (o) => { L.push(Object.assign({ kind: 'text', font: F, bold: true, a: 1, ob: 0, oc: '#000000', sh: 0, an: [] }, o)); return L[L.length - 1]; };
    const poly = (o) => { L.push(Object.assign({ kind: 'poly', a: 1, an: [] }, o)); return L[L.length - 1]; };
    const pop = (d0) => [A('sc', d0, d0 + 0.18, 0, 108, 0.5), A('sc', d0 + 0.18, d0 + 0.3, 108, 100), A('al', d0, d0 + 0.12, 0, 1)];
    const rise = (d0, dy) => [A('mv', d0, d0 + 0.35, [0, dy], [0, 0]), A('al', d0, d0 + 0.3, 0, 1)];
    const wipe = (d0, d1) => [A('wipe', d0, d1, 0, 1, 0.6)];
    const id = P.id;
    // ── 1.94.82 premium kit ── one set of rules for every template: a heavy
    // title with a light kicker (the font's own Black / Medium / Light), sizes
    // that fill the frame (fitted to 86% of the width), soft shadows instead
    // of hard outlines, dark glass cards, gradients, light sweeps and eased,
    // staggered motion
    const fam = (w) => {
      if (F === 'sans') return { h: 'sansblack', m: 'sansmedium', l: 'sanslight' }[w];
      if (F === 'serif') return { h: 'serifblack', m: 'serifmedium', l: 'seriflight' }[w];
      return F;
    };
    const HV = fam('h'), MD = fam('m'), LT = fam('l');
    const wb = (f) => !/(black|light|medium|thin)$/.test(f);
    const mw = (s, S, f, fsp) => measureText(s, f, S, wb(f), fsp || 0) - (fsp || 0);
    const fitS = (s, S, f, max, fsp) => { const w = mw(s, S, f, fsp); return w > max ? S * max / w : S; };
    const MAXW = W * 0.86;
    const clampv = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    // 1.95.34: a title of any length: 1, 2 or 3 balanced lines, as few as keep
    // it big (a long one was one tiny line, or ran off the frame)
    const fitL = (s, S, f, max, o) => {
      o = o || {};
      const ws = String(s).split(/\s+/).filter(Boolean), most = Math.min(o.n || 3, Math.max(1, ws.length)), fsp = o.fsp || 0;
      const cut = (n) => {                          // the most even cut into n lines
        const memo = {};
        const go = (i, m) => {
          const key = i + ',' + m;
          if (memo[key]) return memo[key];
          if (m === 1) { const t2 = ws.slice(i).join(' '); return (memo[key] = { m: mw(t2, S, f, fsp), r: [t2] }); }
          let best = null;
          for (let j = i + 1; j <= ws.length - m + 1; j++) {
            const a = ws.slice(i, j).join(' '), rest = go(j, m - 1), v = Math.max(mw(a, S, f, fsp), rest.m);
            if (!best || v < best.m) best = { m: v, r: [a].concat(rest.r) };
          }
          return (memo[key] = best);
        };
        return go(0, n);
      };
      let win = null;
      for (let n = 1; n <= most; n++) {
        const c = ws.length ? cut(n) : { m: 0, r: [''] }, f2 = Math.min(1, max / Math.max(1, c.m));
        if (!win || f2 > win.f * 1.12) win = { f: f2, lines: c.r, w: c.m * f2 };
        if (win.f >= 0.9) break;
      }
      const SS = S * win.f;
      return { lines: win.lines, S: SS, w: win.w, n: win.lines.length, lh: SS * 1.14, half: (win.lines.length - 1) / 2 * SS * 1.14 };
    };
    const eachL = (B, y, fn) => B.lines.forEach((ln, i) => fn(ln, y - B.half + i * B.lh, i));
    const T2 = (o) => text(Object.assign({ bold: wb(o.font || F) }, o));
    // a soft shadow under a text (only the shadow: the letters come on top)
    // (with a faint dark halo, so even light, thin words read on a bright picture)
    const soft = (o, d, b, a) => T2(Object.assign({}, o, { under: true, color: '#000000', a: 0, ob: (b == null ? 8 : b) * 0.45 * u, oc: '#000000', oa: (a == null ? 0.55 : a) * 0.55,
      sh: (d == null ? 4 : d) * u, shc: '#000000', sha: a == null ? 0.55 : a, bl: (b == null ? 8 : b) * u }));
    // a coloured glow under a word
    const glow = (o, c, b, a, an) => T2(Object.assign({}, o, { under: true, color: c, a: 1, ob: b * 0.45 * u, oc: c, oa: a, sh: 0, bl: b * u, an: an || o.an }));
    const lum = (c) => { const v = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16) / 255); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    const ink = (c) => (lum(c) > 0.55 ? '#0B0F14' : '#FFFFFF');
    const mix = (c1, c2, f) => {
      const p = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
      const a = p(c1), b = p(c2);
      return '#' + a.map((v, i) => Math.round(v + (b[i] - v) * f).toString(16).padStart(2, '0')).join('').toUpperCase();
    };
    const gradAt = (stops, f) => { const n = stops.length - 1, x = clampv(f, 0, 1) * n, i = Math.min(n - 1, Math.floor(x)); return mix(stops[i], stops[i + 1], x - i); };
    // a dark glass card with its soft shadow (the shadow only fades: a wipe would cut its soft edge)
    const card = (x, y, w, h, r, an, shAn, c, a) => {
      rect({ x, y: y + 12 * u, w: w + 6 * u, h, r, color: '#000000', a: 0.38, bl: 20 * u, an: shAn || an });
      return rect({ x, y, w, h, r, color: c || '#0B0F14', a: a == null ? 0.8 : a, an });
    };
    // a soft shadow under a shape
    const shade = (x, y, w, h, r, an) => rect({ x, y: y + 12 * u, w: w + 4 * u, h, r, color: '#000000', a: 0.36, bl: 18 * u, an });
    // a gradient scrim across the frame: layers that overlap (each starts where the last one did,
    // so no two edges ever meet: no seams), their alphas chosen so the sum is a smooth curve
    const scrim = (y0, y1, a0, a1, an, n) => {
      n = n || 32;
      const Y0 = Math.round(y0), Y1 = Math.round(y1), up = a1 < a0;
      const B = (i) => Y0 + Math.round((Y1 - Y0) * i / n);
      const T = (i) => { if (i < 0 || i >= n) return 0; const f = (i + 0.5) / n, e = f * f * (3 - 2 * f); return a0 + (a1 - a0) * e; };
      const order = [];
      for (let i = 0; i < n; i++) order.push(up ? n - 1 - i : i);
      order.forEach((i) => {
        const prev = T(up ? i + 1 : i - 1), al = 1 - (1 - T(i)) / Math.max(1e-6, 1 - prev);
        const c0 = Math.max(0, up ? Y0 : B(i)), c1 = Math.min(H, up ? B(i + 1) : Y1);
        if (c1 <= c0 || al < 0.002) return;
        rect({ x: W / 2, y: (c0 + c1) / 2, w: W + 4, h: c1 - c0, color: '#000000', a: al, gb: true, an });
      });
    };
    // a text filled top to bottom with a gradient: the same text in thin bands (\clip), each its own colour
    const gtext = (o, stops, n) => {
      n = n || 28;
      const top = o.y - o.S * 0.42, bot = o.y + o.S * 0.42;
      for (let i = 0; i < n; i++) {
        const b0 = i === 0 ? 0 : Math.round(top + (bot - top) * i / n), b1 = i === n - 1 ? H : Math.round(top + (bot - top) * (i + 1) / n);
        T2(Object.assign({}, o, { color: gradAt(stops, (i + 0.5) / n), ob: 0, sh: 0, clipY: [b0, b1] }));
      }
    };
    // a soft light that sweeps across a text once
    const sweep = (o, d, dur) => T2(Object.assign({}, o, { color: '#FFFFFF', a: 0.6, ob: 0, sh: 0, bl: 4 * u, slit: 0.16, an: [A('wipe', d, d + (dur || 0.9), 0, 1, 1)] }));
    // motion (eased: progress^0.5 starts fast and lands softly)
    const blurIn = (d, s0, dur) => [A('sc', d, d + (dur || 0.5), s0 || 106, 100, 0.5), A('bl', d, d + (dur || 0.5), 10 * u, 0, 0.5), A('al', d, d + 0.3, 0, 1)];
    const rise2 = (d, dy) => [A('mv', d, d + 0.5, [0, dy], [0, 0]), A('al', d, d + 0.35, 0, 1), A('bl', d, d + 0.4, 6 * u, 0, 0.5)];
    const popIn = (d) => [A('sc', d, d + 0.24, 0, 104, 0.5), A('sc', d + 0.24, d + 0.4, 104, 100, 0.7), A('al', d, d + 0.12, 0, 1)];
    const grow = (d, dur) => [A('wipe', d, d + (dur || 0.5), 0, 1, 0.5), A('al', d, d + 0.01, 0, 1)];
    const fadeIn = (d, dur) => [A('al', d, d + (dur || 0.4), 0, 1)];
    const growY = (d, dur) => [A('sc', d, d + (dur || 0.45), 0, 100, 0.5), A('al', d, d + 0.01, 0, 1)];
    // words placed one after another on a line, each with its own entrance
    const wordsAt = (arr, S, f, x0, y, mk) => {
      let x = x0;
      const sp = mw('a a', S, f) - mw('aa', S, f);
      arr.forEach((wd, i) => { const w = mw(wd, S, f); mk(wd, x + w / 2, y, i); x += w + Math.max(S * 0.22, sp); });
      return x - x0;
    };
    const lineW = (arr, S, f) => (arr.length ? wordsAt(arr, S, f, 0, 0, () => {}) - Math.max(S * 0.22, mw('a a', S, f) - mw('aa', S, f)) : 0);
    if (id === 'studio') {
      const Q = titleOf(t), AN = Q.anim === 'none' ? null : TITLE_ANIMS[Q.anim];
      const fsp = Q.lsp * u, SB = wb(F), room = MAXW - (Q.bg === 'pill' ? 120 : Q.bg === 'box' ? 74 : Q.bg === 'mark' ? 40 : 0) * u;
      const B0 = fitL(P.text, 96 * u, F, room, { fsp }), S = B0.S, S2 = P.sub ? fitS(P.sub, 52 * u, F, room, fsp) : 0;
      const rows = B0.lines.map((ln) => ({ text: ln, S })), hT = S * 1.2 + (B0.n - 1) * B0.lh;
      const hh = hT + (P.sub ? S2 * 1.35 : 0);
      rows.forEach((r, i) => { r.y = ay - hh / 2 + S * 0.6 + i * B0.lh; });
      if (P.sub) rows.push({ text: P.sub, S: S2, y: ay - hh / 2 + hT + S2 * 0.75 });
      rows.forEach((r) => { r.w = tw(r.text, r.S, SB, fsp) - fsp; r.left = Q.align === 'l' ? ax : Q.align === 'r' ? ax - r.w : ax - r.w / 2; });
      // the background, behind everything
      const wmax = Math.max.apply(null, rows.map((r) => r.w));
      const lft = Math.min.apply(null, rows.map((r) => r.left));
      let d0 = 0;
      if (Q.bg !== 'none') {
        const bgAn = !AN ? () => [] : AN.unit === 'all' ? (d) => AN.f(A, d, u, 0, 0).filter((a) => a.p !== 'sp')
          : (Q.bg === 'mark' || Q.bg === 'line') ? (d) => [A('wipe', d, d + 0.35, 0, 1, 0.6), A('al', d, d + 0.01, 0, 1)]
            : (d) => [A('sc', d, d + 0.25, 0, 100, 0.5), A('al', d, d + 0.1, 0, 1)];
        if (Q.bg === 'box' || Q.bg === 'pill') {
          const ph = Q.bg === 'pill' ? S * 0.62 : S * 0.38, h = hh + S * 0.3;
          rect({ x: lft + wmax / 2, y: ay, w: wmax + ph * 2, h, r: Q.bg === 'pill' ? Math.min(h / 2, S * 0.8) : 14 * u, color: P.accent, an: bgAn(0) });
        } else if (Q.bg === 'mark') {
          rows.forEach((r) => rect({ x: r.left + r.w / 2, y: r.y + r.S * 0.04, w: r.w + r.S * 0.4, h: r.S * 0.94, r: 6 * u, color: P.accent, an: bgAn(0) }));
        } else {
          const RL = rows[B0.n - 1]; rect({ x: RL.left + RL.w / 2, y: RL.y + S * 0.66, w: RL.w, h: Math.max(4, 9 * u), color: P.accent, an: bgAn(0) });
        }
        if (AN && AN.unit !== 'all') d0 = 0.15;
      }
      // the units: the line, each word or each letter, where they sit in the line
      const units = [];
      rows.forEach((r) => {
        const parts = !AN || AN.unit === 'all' ? [r.text] : AN.unit === 'word' ? r.text.split(/(\s+)/) : Array.from(r.text);
        let pre = '';
        parts.forEach((p) => {
          if (p && p.trim()) {
            const x0 = r.left + (pre ? tw(pre, r.S, SB, fsp) : 0), w = tw(p, r.S, SB, fsp) - fsp;
            units.push({ text: p, S: r.S, x: x0 + w / 2, y: r.y });
          }
          pre += p;
        });
      });
      const n = units.length;
      const step = AN && AN.s ? Math.min(AN.s, Math.max(0.01, (0.6 * len / k - 0.5) / Math.max(1, n))) : 0;
      const order = units.map((_, i) => i);
      if (AN && AN.rand) order.sort((a, b) => trand(a, 7) - trand(b, 7));
      const ans = units.map((un, i) => (AN ? AN.f(A, d0 + step * order.indexOf(i), u, i, AN.unit === 'all' ? fsp : 0) : []));
      const base = (un, i) => ({ x: un.x, y: un.y, text: un.text, S: un.S, bold: SB, fsp: !AN || AN.unit === 'all' ? fsp : 0, sy: !!(AN && AN.sy), an: ans[i] });
      // outline and shadow under every unit first, then the letters on top
      // (one unit's outline never covers the letters next to it)
      // (a strong glow: a second, wider and fainter one around it)
      if (Q.ow > 0 && Q.sb >= 12 && Q.sd === 0) units.forEach((un, i) => text(Object.assign(base(un, i), { under: true, color: Q.oc, a: 0, ob: Q.ow * 2.2 * u, oc: Q.oc, oa: 0.45, sh: 0, bl: Q.sb * 2 * u })));
      if (Q.ow > 0 || Q.sd > 0) {
        units.forEach((un, i) => text(Object.assign(base(un, i), { under: true, color: Q.ow > 0 ? Q.oc : P.color, a: Q.ow > 0 ? 1 : 0,
          ob: Q.ow * u, oc: Q.oc, sh: Q.sd * u, shc: Q.shc, sha: Q.sha, bl: Q.sb * u })));
      } else if (Q.sb > 0) {
        // softness alone: a soft glow in the outline colour
        units.forEach((un, i) => text(Object.assign(base(un, i), { under: true, color: Q.oc, a: 1, ob: 2 * u, oc: Q.oc, sh: 0, bl: Q.sb * u })));
      }
      // 1.95.34: real metal / fire / ice: the colour runs from light to deep down the letters
      const still = !AN || (AN.unit !== 'letter' && !AN.f(A, 0, u, 0, 0).some((a) => a.p === 'rot' || a.p === 'wipe'));
      const GR = [mix(P.color, '#FFFFFF', 0.72), mix(P.color, '#FFFFFF', 0.3), P.color, mix(P.color, '#000000', 0.3), mix(P.color, '#FFFFFF', 0.18)];
      units.forEach((un, i) => { if (Q.gr && still) gtext(Object.assign(base(un, i), { font: F }), GR, !AN || AN.unit === 'all' ? 24 : 14); else text(Object.assign(base(un, i), { color: P.color })); });
    } else if (id === 'hook') {
      // the title on a bold box: big, fitted, a soft shadow; pops, the words come in out of a blur
      const B = fitL(P.text, 92 * u, HV, MAXW - 72 * u), S = B.S, w = B.w + 72 * u, h = S * 1.2 + (B.n - 1) * B.lh + 40 * u;
      shade(ax, ay, w, h, 18 * u, popIn(0));
      rect({ x: ax, y: ay, w, h, r: 18 * u, color: P.accent, an: popIn(0) });
      eachL(B, ay, (ln, y, i) => T2({ x: ax, y, text: ln, S, font: HV, color: P.color, an: blurIn(0.1 + i * 0.1, 112, 0.45) }));
      if (P.sub) { const o = { x: ax, y: ay + h / 2 + 46 * u, text: P.sub, S: fitS(P.sub, 40 * u, MD, MAXW), font: MD, color: '#FFFFFF', an: rise2(0.3, 18 * u) }; soft(o, 3, 8, 0.6); T2(o); }
    } else if (id === 'slam') {
      // one huge line hits and settles out of a blur; a light runs across it; the second line on a pill
      const B = fitL(P.text, 150 * u, HV, MAXW), S = B.S;
      eachL(B, ay, (ln, y, i) => {
        const d = i * 0.14, o = { x: ax, y, text: ln, S, font: HV, color: P.color, an: [A('sc', d, d + 0.32, 150, 100, 0.35), A('bl', d, d + 0.3, 16 * u, 0, 0.5), A('al', d, d + 0.12, 0, 1)] };
        soft(o, 5, 16, 0.6); T2(o); sweep(o, 0.55 + d, 0.8);
      });
      if (P.sub) {
        const S2 = fitS(P.sub, 42 * u, HV, MAXW - 52 * u), w2 = mw(P.sub, S2, HV) + 52 * u, h2 = S2 + 32 * u, y2 = ay + B.half + S * 0.5 + h2 / 2 + 22 * u;
        rect({ x: ax, y: y2, w: w2, h: h2, r: h2 / 2, color: P.accent, an: grow(0.3, 0.4) });
        T2({ x: ax, y: y2, text: P.sub, S: S2, font: HV, color: ink(P.accent), an: fadeIn(0.45, 0.3) });
      }
    } else if (id === 'cinema') {
      // a film title: a dark band of soft gradient, the title opens up (letter spacing) out of a blur,
      // a spaced kicker between two fine lines
      const TF = MD, fs1 = 6 * u, B = fitL(P.text, 96 * u, TF, MAXW, { fsp: fs1 }), S = B.S;
      scrim(ay - 300 * u, ay, 0, 0.6, fadeIn(0, 0.8)); scrim(ay, ay + 300 * u, 0.6, 0, fadeIn(0, 0.8));
      eachL(B, ay, (ln, y) => {
        const o = { x: ax, y, text: ln, S, font: TF, color: P.color, fsp: fs1, an: [A('sp', 0, 1.6, (B.n > 1 ? 14 : 28) * u, fs1, 0.4), A('al', 0, 0.7, 0, 1), A('bl', 0, 0.7, 8 * u, 0, 0.5)] };
        soft(o, 3, 10, 0.5); T2(o);
      });
      rect({ x: ax, y: ay + B.half + S * 0.62, w: 110 * u, h: 3 * u, color: P.accent, an: [A('sc', 0.7, 1.3, 0, 100, 0.5), A('al', 0.7, 0.71, 0, 1)] });
      if (P.sub) {
        const fs2 = 7 * u, S2 = fitS(P.sub, 34 * u, TF, MAXW - 260 * u, fs2), w2 = mw(P.sub, S2, TF, fs2), y2 = ay - B.half - S * 0.72;
        T2({ x: ax, y: y2, text: P.sub, S: S2, font: TF, color: P.accent, fsp: fs2, an: [A('sp', 0.3, 1.5, 20 * u, fs2, 0.4), A('al', 0.3, 0.9, 0, 1)] });
        [-1, 1].forEach((sd) => rect({ x: ax + sd * (w2 / 2 + 34 * u + 45 * u), y: y2, w: 90 * u, h: 2 * u, color: P.accent, an: [A('sc', 0.5, 1.1, 0, 100, 0.5), A('al', 0.5, 0.51, 0, 1)] }));
      }
    } else if (id === 'stack') {
      // left aligned: a spaced kicker, a heavy title, a bar that grows beside them
      const x0 = ax + 30 * u, B = fitL(P.text, 104 * u, HV, Math.max(200 * u, W * 0.94 - x0)), S = B.S, fs2 = 6 * u, S2 = fitS(P.sub || 'a', 36 * u, MD, Math.max(200 * u, W * 0.9 - x0), fs2);
      const hsub = P.sub ? S2 * 1.55 : 0, hh = hsub + S * 1.1 + (B.n - 1) * B.lh, top = ay - hh / 2;
      rect({ x: ax + 4 * u, y: top + hh / 2, w: 8 * u, h: hh, r: 4 * u, color: P.accent, sy: true, an: growY(0, 0.45) });
      if (P.sub) { const o2 = { x: x0 + mw(P.sub, S2, MD, fs2) / 2, y: top + S2 * 0.6, text: P.sub, S: S2, font: MD, color: P.accent, fsp: fs2, an: grow(0.15, 0.5) }; soft(o2, 2, 6, 0.5); T2(o2); }
      B.lines.forEach((ln, i) => { const o = { x: x0 + mw(ln, S, HV) / 2, y: top + hsub + S * 0.55 + i * B.lh, text: ln, S, font: HV, color: P.color, an: rise2(0.28 + i * 0.1, 26 * u) }; soft(o, 5, 12, 0.55); T2(o); });
    } else if (id === 'lower') {
      // a dark glass card, a thin accent bar inside, the name heavy, the role spaced in the accent
      const pad = 34 * u, rm = Math.max(W * 0.4, W * 0.96 - ax - pad * 2 - 18 * u), B = fitL(P.text, 56 * u, HV, rm, { n: 2 }), S = B.S, fs2 = 3 * u, S2 = fitS(P.sub || 'a', 32 * u, MD, rm, fs2), wn = B.w, ws = P.sub ? mw(P.sub, S2, MD, fs2) : 0;
      const h = S * 1.2 + (B.n - 1) * B.lh + (P.sub ? S2 * 1.55 : 0) + pad * 1.1, top = ay - h, w = Math.max(wn, ws) + pad * 2 + 18 * u;
      card(ax + w / 2, top + h / 2, w, h, 16 * u, grow(0.05, 0.5), fadeIn(0.1, 0.5));
      rect({ x: ax + pad * 0.62, y: top + h / 2, w: 6 * u, h: h - pad * 0.9, r: 3 * u, color: P.accent, sy: true, an: growY(0.25, 0.4) });
      const xt = ax + pad + 18 * u, yn = top + pad * 0.55 + S * 0.6;
      B.lines.forEach((ln, i) => T2({ x: xt + mw(ln, S, HV) / 2, y: yn + i * B.lh, text: ln, S, font: HV, color: P.color, an: grow(0.3 + i * 0.1, 0.5) }));
      if (P.sub) T2({ x: xt + ws / 2, y: yn + (B.n - 1) * B.lh + S * 0.6 + S2 * 0.9, text: P.sub, S: S2, font: MD, color: P.accent, fsp: fs2, an: rise2(0.5, 12 * u) });
    } else if (id === 'minimal') {
      // no box: a soft dark gradient at the bottom, the name, a fine line drawn under it, the role
      const rm = Math.max(W * 0.4, W * 0.95 - ax), B = fitL(P.text, 62 * u, HV, rm, { n: 2 }), S = B.S, fs2 = 3 * u, S2 = fitS(P.sub || 'a', 34 * u, MD, rm, fs2), wn = B.w, ws = P.sub ? mw(P.sub, S2, MD, fs2) : 0;
      const hn = S * 1.25 + (B.n - 1) * B.lh, h = hn + (P.sub ? S2 * 1.6 : 0), top = ay - h;
      scrim(top - 300 * u, Math.max(H, ay + 40 * u), 0, 0.7, fadeIn(0, 0.6));
      B.lines.forEach((ln, i) => { const o = { x: ax + mw(ln, S, HV) / 2, y: top + S * 0.6 + i * B.lh, text: ln, S, font: HV, color: P.color, an: rise2(0.05 + i * 0.1, 22 * u) }; soft(o, 3, 10, 0.5); T2(o); });
      rect({ x: ax + Math.max(wn, ws) / 2, y: top + hn - S * 0.03, w: Math.max(wn, ws), h: 3 * u, color: P.accent, an: grow(0.3, 0.55) });
      if (P.sub) { const o2 = { x: ax + ws / 2, y: top + hn + S2 * 0.95, text: P.sub, S: S2, font: MD, color: '#E9EDF0', fsp: fs2, an: rise2(0.45, 12 * u) }; soft(o2, 2, 6, 0.5); T2(o2); }
    } else if (id === 'pill') {
      // a white capsule with an accent dot; pops in, the name comes in out of a blur
      const h = 86 * u, S = fitS(P.text, 44 * u, HV, MAXW - h - 46 * u), w = mw(P.text, S, HV) + h + 46 * u;
      shade(ax, ay, w, h, h / 2, popIn(0));
      rect({ x: ax, y: ay, w, h, r: h / 2, color: '#FFFFFF', a: 0.97, an: popIn(0) });
      rect({ x: ax - w / 2 + h / 2, y: ay, w: h - 30 * u, h: h - 30 * u, r: (h - 30 * u) / 2, color: P.accent, an: popIn(0.1) });
      T2({ x: ax + h / 2 - 8 * u, y: ay, text: P.text, S, font: HV, color: P.color, an: blurIn(0.15, 108, 0.4) });
    } else if (id === 'subscribe') {
      // red, then pressed (1.2 s): grey with the second text
      const S = Math.min(fitS(P.text, 42 * u, HV, MAXW - 136 * u), fitS(P.sub || 'a', 42 * u, HV, MAXW - 136 * u)), h = 92 * u, press = 1.2 * k, r = 20 * u;
      const w1 = mw(P.text, S, HV) + 136 * u, w2 = mw(P.sub || P.text, S, HV) + 136 * u;
      const tri = (cx, cy, s) => [[cx - s * 0.45, cy - s * 0.55], [cx + s * 0.6, cy], [cx - s * 0.45, cy + s * 0.55]];
      const pr = (d) => [A('sc', press, press + 0.1, 100, 88), A('sc', press + 0.1, press + 0.25, 88, 100, 0.5)].concat(d ? popIn(0) : []);
      const back = [A('sc', press + 0.1, press + 0.28, 88, 100, 0.5)];
      shade(ax, ay, w1, h, r, pr(true)).off = press + 0.1;
      rect({ x: ax, y: ay, w: w1, h, r, color: P.accent, off: press + 0.1, an: pr(true) });
      poly({ pts: tri(ax - w1 / 2 + 52 * u, ay, 30 * u), color: '#FFFFFF', off: press + 0.1, cx: ax, cy: ay, an: pr(true) });
      T2({ x: ax + 24 * u, y: ay, text: P.text, S, font: HV, color: P.color, off: press + 0.1, an: pr(true) });
      Object.assign(shade(ax, ay, w2, h, r, back), { on: press + 0.1 });
      rect({ x: ax, y: ay, w: w2, h, r, color: '#3A3A3A', on: press + 0.1, an: back });
      T2({ x: ax + 24 * u, y: ay, text: P.sub || P.text, S, font: HV, color: '#FFFFFF', on: press + 0.1, an: back });
      poly({ pts: [[ax - w2 / 2 + 32 * u, ay], [ax - w2 / 2 + 46 * u, ay + 14 * u], [ax - w2 / 2 + 72 * u, ay - 14 * u], [ax - w2 / 2 + 66 * u, ay - 20 * u], [ax - w2 / 2 + 46 * u, ay + 2 * u], [ax - w2 / 2 + 38 * u, ay - 6 * u]],
        color: '#FFFFFF', on: press + 0.1, cx: ax, cy: ay, an: back });
    } else if (id === 'follow') {
      // a dark glass capsule: the handle, then the accent button (it beats once)
      const S2 = fitS(P.sub || 'a', 32 * u, HV, MAXW * 0.4), h = 88 * u, w2 = mw(P.sub, S2, HV) + 44 * u, S = fitS(P.text, 42 * u, HV, MAXW - w2 - 74 * u), w1 = mw(P.text, S, HV);
      const w = w1 + w2 + 74 * u;
      const up = [A('mv', 0, 0.45, [0, 50 * u], [0, 0]), A('al', 0, 0.3, 0, 1)];
      const beat = up.concat([A('sc', 0.5, 0.65, 100, 110, 0.5), A('sc', 0.65, 0.85, 110, 100, 0.7)]);
      card(ax, ay, w, h, h / 2, up, up, '#0B0F14', 0.86);
      T2({ x: ax - w / 2 + 28 * u + w1 / 2, y: ay, text: P.text, S, font: HV, color: P.color, an: up });
      rect({ x: ax + w / 2 - 14 * u - w2 / 2, y: ay, w: w2, h: h - 28 * u, r: (h - 28 * u) / 2, color: P.accent, an: beat });
      T2({ x: ax + w / 2 - 14 * u - w2 / 2, y: ay, text: P.sub, S: S2, font: HV, color: ink(P.accent), an: beat });
    } else if (id === 'cta') {
      const B = fitL(P.text, 52 * u, HV, MAXW - 70 * u), S = B.S, w = B.w + 70 * u, h = S + (B.n - 1) * B.lh + 38 * u;
      shade(ax, ay, w, h, 18 * u, popIn(0));
      rect({ x: ax, y: ay, w, h, r: 18 * u, color: P.accent, an: popIn(0) });
      eachL(B, ay, (ln, y) => T2({ x: ax, y, text: ln, S, font: HV, color: P.color, an: blurIn(0.1, 108, 0.4) }));
      // the arrow bounces, one bounce every 0.6 s
      const ay2 = ay + h / 2 + 56 * u, s = 32 * u;
      const arrow = [[ax - s, ay2 - s * 0.5], [ax, ay2 + s * 0.55], [ax + s, ay2 - s * 0.5], [ax + s * 0.6, ay2 - s * 0.85], [ax, ay2 - s * 0.2], [ax - s * 0.6, ay2 - s * 0.85]];
      for (let b = 0.3 * k, n = 0; b < len && n < 60; b += 0.6, n++) {
        const down = n % 2 === 0;
        const mvb = { p: 'mv', t0: b, t1: b + 0.6, from: [0, down ? 0 : 16 * u], to: [0, down ? 16 * u : 0], accel: 1 };
        poly({ pts: arrow, color: P.accent, on: b, off: Math.min(len, b + 0.6), an: [mvb].concat(n === 0 ? [A('al', 0.3, 0.45, 0, 1)] : []) });
      }
    } else if (id === 'banner') {
      // the bottom of the frame darkens softly; an accent mark, the line, the second line in the accent
      const B = fitL(P.text, 54 * u, HV, MAXW, { n: 2 }), S = B.S, fs2 = 2 * u, S2 = fitS(P.sub || 'a', 40 * u, MD, MAXW, fs2), h = (P.sub ? 170 : 120) * u + (B.n - 1) * B.lh, cy = Math.min(H - h / 2 - 20 * u, ay);
      scrim(cy - h / 2 - 220 * u, H, 0, 0.82, fadeIn(0, 0.5));
      rect({ x: ax, y: cy - h / 2 + 10 * u, w: 72 * u, h: 6 * u, r: 3 * u, color: P.accent, an: [A('sc', 0.15, 0.55, 0, 100, 0.5), A('al', 0.15, 0.16, 0, 1)] });
      eachL(B, cy - (P.sub ? S2 * 0.7 : 0) + 12 * u, (ln, y, i) => T2({ x: ax, y, text: ln, S, font: HV, color: P.color, an: rise2(0.1 + i * 0.1, 24 * u) }));
      if (P.sub) T2({ x: ax, y: cy + B.half + S * 0.62 + 14 * u, text: P.sub, S: S2, font: MD, color: P.accent, fsp: fs2, an: rise2(0.3, 16 * u) });
    } else if (id === 'quote') {
      // a dark glass card, a big accent quote mark, the words (two lines when long), who said it
      const QF = MD, B = fitL(P.text, 60 * u, QF, MAXW - 150 * u, { n: 4 }), lines = B.lines;
      const S = B.S, lh = S * 1.4;
      const wt = Math.max.apply(null, lines.map((ln) => mw(ln, S, QF))), bw = wt + 150 * u, bh = lines.length * lh + (P.sub ? 96 * u : 60 * u);
      const cy = ay, top = cy - bh / 2;
      card(ax, cy, bw, bh, 20 * u, [A('al', 0, 0.35, 0, 1), A('sc', 0, 0.4, 96, 100, 0.5)], fadeIn(0.05, 0.5));
      T2({ x: ax - bw / 2 + 46 * u, y: top + 4 * u, text: '“', S: 170 * u, font: HV, color: P.accent, an: popIn(0.15) });
      lines.forEach((ln, i) => T2({ x: ax, y: top + 34 * u + lh * (i + 0.5), text: ln, S, font: QF, color: P.color, an: rise2(0.25 + i * 0.12, 18 * u) }));
      if (P.sub) { const sub = '— ' + P.sub, S3 = 32 * u; T2({ x: ax + wt / 2 - mw(sub, S3, MD) / 2, y: top + 34 * u + lh * lines.length + 26 * u, text: sub, S: S3, font: MD, color: P.accent, an: rise2(0.5, 12 * u) }); }
    } else if (id === 'number') {
      const d = 116 * u, B = fitL(P.text, 58 * u, HV, Math.max(200 * u, W * 0.94 - ax - d - 30 * u)), S = B.S;
      shade(ax + d / 2, ay, d, d, d / 2, popIn(0));
      rect({ x: ax + d / 2, y: ay, w: d, h: d, r: d / 2, color: P.accent, an: popIn(0) });
      T2({ x: ax + d / 2, y: ay, text: P.sub || '1', S: 64 * u, font: HV, color: ink(P.accent), an: blurIn(0.1, 120, 0.4) });
      eachL(B, ay, (ln, y, i) => { const o = { x: ax + d + 30 * u + mw(ln, S, HV) / 2, y, text: ln, S, font: HV, color: P.color, an: grow(0.2 + i * 0.1, 0.55) }; soft(o, 4, 10, 0.55); T2(o); });
    } else if (id === 'price') {
      const R = 152 * u, pts = [], spts = [];
      for (let i = 0; i < 24; i++) { const ang = Math.PI * 2 * i / 24 - Math.PI / 2, r = i % 2 ? R * 0.86 : R; pts.push([ax + r * Math.cos(ang), ay + r * Math.sin(ang)]); spts.push([ax + r * Math.cos(ang), ay + 12 * u + r * Math.sin(ang)]); }
      const sp = [A('sc', 0, 0.24, 0, 110, 0.5), A('sc', 0.24, 0.4, 110, 100, 0.7), A('al', 0, 0.1, 0, 1), A('rot', 0, 0.55, -40, -8, 0.5)];
      poly({ pts: spts, color: '#000000', a: 0.36, bl: 18 * u, cx: ax, cy: ay + 12 * u, an: sp });
      poly({ pts, color: P.accent, cx: ax, cy: ay, an: sp });
      { const B = fitL(P.text, 88 * u, HV, R * 1.45, { n: 3 }); eachL(B, ay + (P.sub ? 20 * u : 0), (ln, y) => T2({ x: ax, y, cx: ax, cy: ay, text: ln, S: B.S, font: HV, color: P.color, an: sp })); }
      if (P.sub) T2({ x: ax, y: ay - 58 * u, cx: ax, cy: ay, text: P.sub, S: fitS(P.sub, 42 * u, MD, R * 1.15), font: MD, color: P.color, an: sp });
    } else if (id === 'holiday') {
      const th = P.th, B = fitL(P.text, 72 * u, HV, MAXW), lines = B.lines;
      const S = B.S, lh = S * 1.22, S2 = 36 * u, gap = 34 * u;
      const top = ay - lh * lines.length / 2;
      scrim(top - 220 * u, ay, 0, 0.5, fadeIn(0, 0.6)); scrim(ay, ay + lh * lines.length / 2 + 220 * u, 0.5, 0, fadeIn(0, 0.6));
      for (let i = -2; i <= 2; i++) {
        const cx = ax + i * gap, cy = top - S * 0.55, s = (i === 0 ? 14 : 9) * u, d = 0.1 * (Math.abs(i) + 1);
        poly({ pts: [[cx, cy - s], [cx + s, cy], [cx, cy + s], [cx - s, cy]], color: i === 0 ? P.accent : th.d, cx, cy, an: [A('sc', d, d + 0.3, 0, 100, 0.5), A('al', d, d + 0.15, 0, 1)] });
      }
      lines.forEach((ln, i) => { const o = { x: ax, y: top + lh * (i + 0.5), text: ln, S, font: HV, color: P.color, an: rise2(0.25 + i * 0.15, 26 * u) }; soft(o, 4, 10, 0.6); T2(o); });
      if (P.sub) { const o = { x: ax, y: top + lh * lines.length + S2 * 0.8, text: P.sub, S: S2, font: MD, color: P.accent, an: rise2(0.6, 16 * u) }; soft(o, 2, 6, 0.6); T2(o); }
    } else if (P.D.g === 'kinetic') {
      // 1.94.82 kinetic type: the key word (marked with *, else the longest) is huge and
      // glows in the accent; the other words are small and stacked tight around it.
      // Words come in one by one in reading order; the key word hits out of a blur.
      const kw = P.words.length ? P.words : ['…'], ki = Math.min(P.key, kw.length - 1);
      const KEY = kw[ki], pre = kw.slice(0, ki), post = kw.slice(ki + 1);
      const at = (i) => 0.1 + i * 0.13;
      const small = (o, i) => { const q = Object.assign({ font: MD, color: P.color, an: rise2(at(i), 22 * u) }, o); soft(q, 2, 7, 0.65); return T2(q); };
      const slamA = (d) => [A('sc', d, d + 0.34, 150, 100, 0.35), A('bl', d, d + 0.3, 14 * u, 0, 0.5), A('al', d, d + 0.14, 0, 1)];
      const keyW = (o) => {
        const d = at(ki), an = slamA(d);
        glow(o, P.accent, 22, 0.5, an.filter((a) => a.p !== 'al').concat([A('al', d + 0.1, d + 0.6, 0, 1)]));
        return T2(Object.assign({ font: HV, color: P.accent, an }, o));
      };
      if (id === 'k_stack' || id === 'k_hollow') {
        // the words before above, the words after below (k_stack: off-centre, k_hollow: centred)
        const SK = fitS(KEY, 236 * u, HV, MAXW), wk = mw(KEY, SK, HV);
        let SS = clampv(SK * 0.26, 40 * u, 66 * u);
        SS = Math.min(SS, fitS(pre.join(' '), SS, MD, MAXW), fitS(post.join(' '), SS, MD, MAXW));
        const w1 = lineW(pre, SS, MD), w2 = lineW(post, SS, MD);
        const y1 = ay - SK * 0.42 - SS * 0.62, y2 = ay + SK * 0.44 + SS * 0.62;
        const x1 = id === 'k_stack' ? clampv(ax - wk / 2, W * 0.07, W * 0.93 - w1) : ax - w1 / 2;
        const x2 = id === 'k_stack' ? clampv(ax + wk / 2 - w2, W * 0.07, W * 0.93 - w2) : ax - w2 / 2;
        wordsAt(pre, SS, MD, x1, y1, (wd, x, y, i) => small({ x, y, text: wd, S: SS }, i));
        if (id === 'k_stack') { soft({ x: ax, y: ay, text: KEY, S: SK, font: HV, an: slamA(at(ki)) }, 6, 16, 0.45); keyW({ x: ax, y: ay, text: KEY, S: SK }); }
        else {
          // an outline word that fills with the accent from the left
          const d = at(ki);
          T2({ x: ax, y: ay, text: KEY, S: SK, font: HV, color: P.color, a: 0, ob: 3.5 * u, oc: P.color, an: slamA(d) });
          glow({ x: ax, y: ay, text: KEY, S: SK, font: HV }, P.accent, 20, 0.45, [A('al', d + 0.45, d + 1.1, 0, 1)]).a = 0;
          T2({ x: ax, y: ay, text: KEY, S: SK, font: HV, color: P.accent, an: [A('wipe', d + 0.45, d + 1.05, 0, 1, 0.6)] });
        }
        wordsAt(post, SS, MD, x2, y2, (wd, x, y, i) => small({ x, y, text: wd, S: SS }, ki + 1 + i));
      } else if (id === 'k_side') {
        // the words before stacked on the left (right aligned), the words after on the right
        let SK = 260 * u, SS = clampv(SK * 0.24, 40 * u, 64 * u), gap = 26 * u;
        const colW = (arr, S) => (arr.length ? Math.max.apply(null, arr.map((wd) => mw(wd, S, MD))) : 0);
        const tot = (sk, ss) => colW(pre, ss) + (pre.length ? gap : 0) + mw(KEY, sk, HV) + (post.length ? gap : 0) + colW(post, ss);
        const f = Math.min(1, MAXW / tot(SK, SS)); SK *= f; SS = Math.max(30 * u, SS * f); gap *= f;
        const wl = colW(pre, SS), wk = mw(KEY, SK, HV), total = tot(SK, SS);
        const kx = ax - total / 2 + wl + (pre.length ? gap : 0) + wk / 2, lead = SS * 1.08;
        const col = (arr, i0, right) => {
          const y0 = ay - arr.length * lead / 2 + lead / 2;
          arr.forEach((wd, i) => { const w = mw(wd, SS, MD); small({ x: right ? kx - wk / 2 - gap - w / 2 : kx + wk / 2 + gap + w / 2, y: y0 + i * lead, text: wd, S: SS, font: MD }, i0 + i); });
        };
        col(pre, 0, true);
        soft({ x: kx, y: ay, text: KEY, S: SK, font: HV, an: slamA(at(ki)) }, 6, 16, 0.45);
        keyW({ x: kx, y: ay, text: KEY, S: SK });
        col(post, ki + 1, false);
      } else if (id === 'k_center') {
        // the key word on an accent block, slightly turned; the other words above and below
        const SK = fitS(KEY, 190 * u, HV, MAXW - 90 * u), wk = mw(KEY, SK, HV), d = at(ki);
        let SS = clampv(SK * 0.3, 40 * u, 64 * u);
        SS = Math.min(SS, fitS(pre.join(' '), SS, MD, MAXW), fitS(post.join(' '), SS, MD, MAXW));
        const bw = wk + 90 * u, bh = SK * 1.02, tilt = [A('rot', 0, 0.01, -3, -3)];
        shade(ax, ay, bw, bh, 14 * u, popIn(d - 0.05).concat(tilt));
        rect({ x: ax, y: ay, w: bw, h: bh, r: 14 * u, color: P.accent, an: popIn(d - 0.05).concat(tilt) });
        T2({ x: ax, y: ay, text: KEY, S: SK, font: HV, color: ink(P.accent), an: blurIn(d + 0.08, 125, 0.35).concat(tilt) });
        const w1 = lineW(pre, SS, MD), w2 = lineW(post, SS, MD);
        wordsAt(pre, SS, MD, ax - w1 / 2, ay - bh / 2 - SS * 0.75, (wd, x, y, i) => small({ x, y, text: wd, S: SS }, i));
        wordsAt(post, SS, MD, ax - w2 / 2, ay + bh / 2 + SS * 0.8, (wd, x, y, i) => small({ x, y, text: wd, S: SS }, ki + 1 + i));
      } else if (id === 'k_tag') {
        // the words before on a small accent tag over the key word's corner; the words after in the accent
        const SK = fitS(KEY, 230 * u, HV, MAXW), wk = mw(KEY, SK, HV);
        let SS = clampv(SK * 0.24, 38 * u, 58 * u);
        SS = Math.min(SS, fitS(pre.join(' '), SS, HV, MAXW - 40 * u), fitS(post.join(' '), SS, MD, MAXW));
        const kl = clampv(ax - wk / 2, W * 0.07, W), ty = ay - SK * 0.42 - SS * 0.95;
        if (pre.length) {
          const tw1 = lineW(pre, SS, HV), th = SS + 26 * u;
          rect({ x: kl + (tw1 + 40 * u) / 2, y: ty, w: tw1 + 40 * u, h: th, r: 10 * u, color: P.accent, an: grow(at(0) - 0.05, 0.35) });
          wordsAt(pre, SS, HV, kl + 20 * u, ty, (wd, x, y, i) => T2({ x, y, text: wd, S: SS, font: HV, color: ink(P.accent), an: fadeIn(at(i), 0.3) }));
        }
        soft({ x: kl + wk / 2, y: ay, text: KEY, S: SK, font: HV, an: slamA(at(ki)) }, 6, 16, 0.5);
        T2({ x: kl + wk / 2, y: ay, text: KEY, S: SK, font: HV, color: P.color, an: slamA(at(ki)) });
        const w2 = lineW(post, SS, MD);
        wordsAt(post, SS, MD, Math.max(W * 0.07, Math.min(kl + wk - w2, W * 0.93 - w2)), ay + SK * 0.44 + SS * 0.7, (wd, x, y, i) => small({ x, y, text: wd, S: SS, color: P.accent }, ki + 1 + i));
      } else {
        // k_ladder: one word a line, each line a step to the right; the key word big in the accent
        const rows = [];
        const cap = kw.length > 6 ? 2 : 1;
        kw.forEach((wd, i) => {
          const last = rows[rows.length - 1];
          if (i === ki) rows.push({ words: [wd], key: true, i0: i });
          else if (last && !last.key && last.words.length < cap) last.words.push(wd);
          else rows.push({ words: [wd], key: false, i0: i });
        });
        let SK = fitS(KEY, 168 * u, HV, MAXW * 0.8), SS = clampv(SK * 0.42, 44 * u, 76 * u), step = 0.055 * W;
        const widths = () => rows.map((r, j) => j * step + (r.key ? mw(KEY, SK, HV) : lineW(r.words, SS, MD)));
        const f = Math.min(1, MAXW / Math.max.apply(null, widths())); SK *= f; SS *= f; step *= f;
        const tw0 = Math.max.apply(null, widths()), left = ax - tw0 / 2;
        const hs = rows.map((r) => (r.key ? SK * 0.92 : SS * 1.1)), th = hs.reduce((a, b) => a + b, 0);
        let y = ay - th / 2;
        rows.forEach((r, j) => {
          const cy = y + hs[j] / 2, x0 = left + j * step;
          if (r.key) { const wk = mw(KEY, SK, HV); soft({ x: x0 + wk / 2, y: cy, text: KEY, S: SK, font: HV, an: slamA(at(ki)) }, 5, 14, 0.45); keyW({ x: x0 + wk / 2, y: cy, text: KEY, S: SK }); }
          else wordsAt(r.words, SS, MD, x0, cy, (wd, x, yy, i) => small({ x, y: yy, text: wd, S: SS }, r.i0 + i));
          y += hs[j];
        });
      }
    } else if (P.D.g === 'gold') {
      // 1.94.82 gold: the accent from light to deep (a gradient through the letters),
      // a fine light that sweeps across, thin lines and spaced small type
      const G = [mix(P.accent, '#FFFFFF', 0.72), mix(P.accent, '#FFFFFF', 0.32), P.accent, mix(P.accent, '#000000', 0.26), mix(P.accent, '#FFFFFF', 0.28)];
      const TF = HV, KF = MD;
      if (id === 'g_title' || id === 'g_offer') {
        const B = fitL(P.text, id === 'g_offer' ? 240 * u : 210 * u, TF, MAXW), S = B.S;
        eachL(B, ay, (ln, y) => { const o = { x: ax, y, text: ln, S, font: TF, an: [A('sc', 0, 0.9, 112, 100, 0.4), A('al', 0, 0.5, 0, 1), A('bl', 0, 0.6, 10 * u, 0, 0.5)] };
        soft(o, 6, 16, 0.6); gtext(o, G); sweep(o, 0.95, 1.0); });
        if (P.sub) {
          const fs2 = (id === 'g_offer' ? 6 : 9) * u, S2 = fitS(P.sub, id === 'g_offer' ? 40 * u : 38 * u, KF, MAXW - (id === 'g_offer' ? 70 : 0) * u, fs2), w2 = mw(P.sub, S2, KF, fs2);
          const y2 = id === 'g_offer' ? ay - B.half - S * 0.46 - 50 * u : ay + B.half + S * 0.44 + 36 * u;
          if (id === 'g_offer') card(ax, y2, w2 + 70 * u, S2 + 34 * u, (S2 + 34 * u) / 2, grow(0.45, 0.45), fadeIn(0.5, 0.4), '#0B0A08', 0.82);
          const o2 = { x: ax, y: y2, text: P.sub, S: S2, font: KF, color: id === 'g_offer' ? G[1] : P.color, fsp: fs2, an: [A('sp', 0.5, 1.5, fs2 + 14 * u, fs2, 0.4), A('al', 0.5, 1.0, 0, 1)] };
          if (id !== 'g_offer') soft(o2, 2, 8, 0.75);
          T2(o2);
          if (id === 'g_title' && w2 + 300 * u < MAXW) [-1, 1].forEach((sd) => rect({ x: ax + sd * (w2 / 2 + 30 * u + 60 * u), y: y2, w: 120 * u, h: 2 * u, color: P.accent, an: [A('sc', 0.7, 1.3, 0, 100, 0.5), A('al', 0.7, 0.71, 0, 1)] }));
        }
      } else if (id === 'g_name') {
        // a gold lower third: a fine gold line, the name in gold, the role spaced and light
        const rm = Math.max(W * 0.4, W * 0.95 - ax - 60 * u), B = fitL(P.text, 66 * u, TF, rm, { n: 2 }), S = B.S, fs2 = 4 * u, S2 = fitS(P.sub || 'a', 32 * u, KF, rm, fs2), wn = B.w, ws = P.sub ? mw(P.sub, S2, KF, fs2) : 0;
        const hn = S * 1.15 + (B.n - 1) * B.lh, h = hn + (P.sub ? S2 * 1.7 : 0), top = ay - h, xt = ax + 30 * u, wmax = Math.max(wn, ws);
        card(ax + (wmax + 84 * u) / 2 - 24 * u, top + h / 2, wmax + 84 * u, h + 56 * u, 14 * u, fadeIn(0, 0.5), fadeIn(0.05, 0.5), '#0B0A08', 0.62);
        rect({ x: ax + 2 * u, y: top + h / 2, w: 3 * u, h: h + 10 * u, color: P.accent, sy: true, an: growY(0.1, 0.5) });
        B.lines.forEach((ln, i) => { const o = { x: xt + mw(ln, S, TF) / 2, y: top + S * 0.58 + i * B.lh, text: ln, S, font: TF, an: [A('al', 0.3, 0.8, 0, 1), A('bl', 0.3, 0.8, 8 * u, 0, 0.5)] }; gtext(o, G); sweep(o, 1.1, 0.9); });
        if (P.sub) { const o2 = { x: xt + ws / 2, y: top + hn + S2 * 0.85, text: P.sub, S: S2, font: KF, color: P.color, fsp: fs2, an: [A('sp', 0.55, 1.4, fs2 + 10 * u, fs2, 0.4), A('al', 0.55, 1.0, 0, 1)] }; T2(o2); }
      } else {
        // g_frame: a fine gold frame drawn around a glass panel; the title in gold, a small line under it
        const B = fitL(P.text, 112 * u, TF, MAXW - 150 * u), S = B.S, fs2 = 7 * u, S2 = fitS(P.sub || 'a', 36 * u, KF, MAXW - 150 * u, fs2);
        const wt = B.w, ws = P.sub ? mw(P.sub, S2, KF, fs2) : 0;
        const bw = Math.min(W * 0.94, Math.max(wt, ws) + 170 * u), bh = S * 1.05 + (B.n - 1) * B.lh + (P.sub ? S2 * 1.9 : 0) + 110 * u;
        const ty = ay - (P.sub ? S2 * 0.9 : 0);
        card(ax, ay, bw, bh, 4 * u, fadeIn(0, 0.6), fadeIn(0, 0.6), '#0B0A08', 0.6);
        const ln = 2.5 * u;
        rect({ x: ax, y: ay - bh / 2, w: bw, h: ln, color: P.accent, an: [A('sc', 0.1, 0.8, 0, 100, 0.5), A('al', 0.1, 0.11, 0, 1)] });
        rect({ x: ax, y: ay + bh / 2, w: bw, h: ln, color: P.accent, an: [A('sc', 0.1, 0.8, 0, 100, 0.5), A('al', 0.1, 0.11, 0, 1)] });
        [-1, 1].forEach((sd) => rect({ x: ax + sd * bw / 2, y: ay, w: ln, h: bh, color: P.accent, sy: true, an: growY(0.4, 0.5) }));
        [-1, 1].forEach((sd) => { const cy = ay + sd * bh / 2, s = 11 * u; poly({ pts: [[ax, cy - s], [ax + s, cy], [ax, cy + s], [ax - s, cy]], color: P.accent, cx: ax, cy, an: [A('sc', 0.75, 1.05, 0, 100, 0.5), A('al', 0.75, 0.8, 0, 1)] }); });
        eachL(B, ty, (ln, y) => { const o = { x: ax, y, text: ln, S, font: TF, an: [A('sc', 0.3, 1.1, 110, 100, 0.4), A('al', 0.3, 0.8, 0, 1)] }; soft(o, 5, 12, 0.55); gtext(o, G); sweep(o, 1.2, 0.9); });
        if (P.sub) T2({ x: ax, y: ty + B.half + S * 0.55 + S2 * 0.95, text: P.sub, S: S2, font: KF, color: P.color, fsp: fs2, an: [A('sp', 0.7, 1.6, fs2 + 12 * u, fs2, 0.4), A('al', 0.7, 1.2, 0, 1)] });
      }
    }
    L.forEach((l) => {
      // a text's half width (the wipe's box); a polygon's own box (it turns / scales in place)
      if (l.kind === 'text') l.w2 = measureText(l.text, l.font, l.S, l.bold, l.fsp || 0) / 2;
      if (l.kind === 'poly') {
        const xs = l.pts.map((q) => q[0]), ys = l.pts.map((q) => q[1]);
        l.px0 = Math.min.apply(null, xs); l.py0 = Math.min.apply(null, ys);
        l.x = (l.px0 + Math.max.apply(null, xs)) / 2; l.y = (l.py0 + Math.max.apply(null, ys)) / 2;
      }
      if (l.on == null) l.on = 0;
      if (l.off == null) l.off = len;
      l.off = Math.min(l.off, len);
    });
    return { layers: L.filter((l) => l.off > l.on && (l.kind !== 'text' || String(l.text || '').trim())), len, out: P.out };
  }
  // a layer's state at τ seconds after the item starts (the libass maths:
  // \t progress = ((τ-t0)/(t1-t0))^accel; \move linear)
  function tplState(l, tau) {
    const st = { sc: 100, al: 1, mv: [0, 0], sp: l.fsp || 0, wipe: 1, rot: 0, bl: 0 };
    const firsts = {};
    l.an.forEach((a) => { if (!(a.p in firsts)) { firsts[a.p] = a; st[a.p] = a.from; } });
    l.an.forEach((a) => {
      if (tau <= a.t0) return;
      const q = tau >= a.t1 ? 1 : Math.pow((tau - a.t0) / Math.max(1e-6, a.t1 - a.t0), a.accel);
      st[a.p] = a.p === 'mv' ? [a.from[0] + (a.to[0] - a.from[0]) * (tau >= a.t1 ? 1 : (tau - a.t0) / Math.max(1e-6, a.t1 - a.t0)),
        a.from[1] + (a.to[1] - a.from[1]) * (tau >= a.t1 ? 1 : (tau - a.t0) / Math.max(1e-6, a.t1 - a.t0))] : a.from + (a.to - a.from) * q;
    });
    return st;
  }
  // the wipe's left / right edge at q (0-1): grows from the left, or (slit) a narrow light that crosses
  function wipeX(l, bx, q) {
    const w = bx.x1 - bx.x0;
    if (l.slit) return [bx.x0 + w * (q * (1 + l.slit) - l.slit), bx.x0 + w * q * (1 + l.slit)];
    return [bx.x0, bx.x0 + w * q];
  }
  const fadeOut = (tpl, tau) => (tpl.out === 'fade' ? Math.max(0, Math.min(1, (tpl.len - tau) / 0.35)) : 1);
  // the export: libass lines for a template item
  function tplAss(t, W, H, totalLen) {
    const T = tplLayers(t, W, H);
    const st0 = Number(t.start) || 0;
    const out = [];
    const a2 = (a) => '&H' + Math.round(Math.max(0, Math.min(1, 1 - a)) * 255).toString(16).padStart(2, '0').toUpperCase() + '&';
    const ms = (s, l) => Math.round((s - l.on) * 1000);
    T.layers.forEach((l) => {
      const s = st0 + l.on, e = Math.min(totalLen == null ? Infinity : totalLen, st0 + l.off);
      if (e <= s) return;
      const firsts = {};
      l.an.forEach((a) => { if (!(a.p in firsts)) firsts[a.p] = a; });
      // alpha: fill / outline / shadow each from its base, times the animation
      const baseA = l.a == null ? 1 : l.a;
      const al = (k) => '\\1a' + a2(baseA * k) + '\\3a' + a2((l.oa == null ? 1 : l.oa) * k) + '\\4a' + a2((l.sha == null ? 0.55 : l.sha) * k);
      const blur = (v) => '\\blur' + r3(Math.max(0, (l.bl || 0) + v));
      let tags = '\\an5\\q2';                     // (our own lines: libass must not break one again)
      const mv = l.an.find((a) => a.p === 'mv' && a.t1 > l.on);
      if (mv) tags += '\\move(' + r3(l.x + mv.from[0]) + ',' + r3(l.y + mv.from[1]) + ',' + r3(l.x + mv.to[0]) + ',' + r3(l.y + mv.to[1]) + ',' + Math.max(0, ms(mv.t0, l)) + ',' + Math.max(0, ms(mv.t1, l)) + ')';
      else tags += '\\pos(' + r3(l.x) + ',' + r3(l.y) + ')';
      const s0 = tplState(l, l.on);
      const scale = (v, sy) => (sy ? '\\fscx100\\fscy' + r3(v) : '\\fscx' + r3(v) + '\\fscy' + r3(v));
      tags += scale(s0.sc, l.sy) + al(s0.al);
      if (firsts.rot) tags += '\\org(' + r3(l.cx == null ? l.x : l.cx) + ',' + r3(l.cy == null ? l.y : l.cy) + ')\\frz' + r3(-s0.rot);
      // the wipe: a rectangle clip growing from the left edge
      const box = l.kind === 'text' ? { x0: l.x - l.w2 - l.S, x1: l.x + l.w2 + l.S, y0: l.y - l.S, y1: l.y + l.S } : null;
      const bx = box || (l.kind === 'rect' ? { x0: l.x - l.w / 2 - 2, x1: l.x + l.w / 2 + 2, y0: l.y - l.h / 2 - 2, y1: l.y + l.h / 2 + 2 } : null);
      const clip = (q) => { const r = wipeX(l, bx, q); return '\\clip(' + Math.round(r[0]) + ',' + Math.round(bx.y0) + ',' + Math.round(r[1]) + ',' + Math.round(bx.y1) + ')'; };
      // a gradient band: a fixed clip (one clip a line, so no wipe on it)
      if (l.clipY) tags += '\\clip(' + Math.round(-W) + ',' + l.clipY[0] + ',' + Math.round(2 * W) + ',' + l.clipY[1] + ')';
      else if (firsts.wipe && bx) tags += clip(s0.wipe);
      if (l.kind === 'text') tags += '\\fn' + (TFONTS[l.font] || TFONTS.sans) + '\\fs' + r3(l.S) + '\\b' + (l.bold && !TNOBOLD[l.font] ? 1 : 0) + '\\c' + assColor(l.color) +
        '\\bord' + r3(l.ob || 0) + '\\3c' + assColor(l.oc || '#000000') + '\\shad' + r3(l.sh || 0) + '\\4c' + (l.shc ? assColor(l.shc) : '&H000000&') + '\\fsp' + r3(s0.sp || 0) +
        (l.bl || firsts.bl ? blur(s0.bl) : '');
      else tags += '\\c' + assColor(l.color) + '\\bord0\\shad0' + (l.bl ? '\\blur' + r3(l.bl) : '') + '\\p1';
      l.an.forEach((a) => {
        if (a.p === 'mv' || a.t1 <= l.on) return;
        const t0 = Math.max(0, ms(a.t0, l)), t1 = Math.max(t0 + 1, ms(a.t1, l));
        let to = '';
        if (a.p === 'sc') to = scale(a.to, l.sy);
        else if (a.p === 'al') to = al(a.to);
        else if (a.p === 'sp' && l.kind === 'text') to = '\\fsp' + r3(a.to);
        else if (a.p === 'rot') to = '\\frz' + r3(-a.to);
        else if (a.p === 'bl' && l.kind === 'text') to = blur(a.to);
        else if (a.p === 'wipe' && bx && !l.clipY) to = clip(a.to);
        if (to) tags += '\\t(' + t0 + ',' + t1 + ',' + r3(a.accel) + ',' + to + ')';
      });
      const fo = T.out === 'fade' && st0 + T.len - e < 0.01 ? Math.round(Math.min(350, (e - s) * 1000)) : 0;
      if (fo) tags += '\\fad(0,' + fo + ')';
      let body;
      if (l.kind === 'text') body = assText(l.text);
      else if (l.kind === 'rect') body = rrPath(l.w, l.h, Math.min(l.r || 0, l.w / 2, l.h / 2)) + '{\\p0}';
      else body = 'm ' + l.pts.map((p, i) => (i === 1 ? 'l ' : '') + Math.round((p[0] - l.px0) * 10) / 10 + ' ' + Math.round((p[1] - l.py0) * 10) / 10).join(' ') + '{\\p0}';
      out.push('Dialogue: ' + (1 + 2 * Math.max(0, Math.floor(Number(t.row) || 0))) + ',' + assTime(s) + ',' + assTime(e) + ',T,,0,0,0,,{' + tags + '}' + body);
    });
    return out;
  }
  // a rounded rectangle as a libass drawing (0,0 - w,h)
  function rrPath(w, h, r) {
    const f = (v) => Math.round(v * 10) / 10;
    if (!(r > 0.5)) return 'm 0 0 l ' + f(w) + ' 0 l ' + f(w) + ' ' + f(h) + ' l 0 ' + f(h);
    const c = r * 0.4477;
    return 'm ' + f(r) + ' 0 l ' + f(w - r) + ' 0 b ' + f(w - c) + ' 0 ' + f(w) + ' ' + f(c) + ' ' + f(w) + ' ' + f(r) +
      ' l ' + f(w) + ' ' + f(h - r) + ' b ' + f(w) + ' ' + f(h - c) + ' ' + f(w - c) + ' ' + f(h) + ' ' + f(w - r) + ' ' + f(h) +
      ' l ' + f(r) + ' ' + f(h) + ' b ' + f(c) + ' ' + f(h) + ' 0 ' + f(h - c) + ' 0 ' + f(h - r) +
      ' l 0 ' + f(r) + ' b 0 ' + f(c) + ' ' + f(c) + ' 0 ' + f(r) + ' 0';
  }


  // ── 🔊 Sound effects (1.65) ──────────────────────────────────────────────
  // Our own synthesized sounds (tools/make_sfx.py -> app/sfx/*.wav). They come
  // from the edit itself: a zoom, a B-roll sliding in / out, a template, a
  // transition — so they move when those move. snd.sfx turns them on,
  // snd.sfxVol is their loudness; an item's own `sfx` ('none' or a sound)
  // overrides the automatic choice. The preview and the export use the same
  // list (sfxEvents).
  const SFX = ['whoosh', 'swish', 'boom', 'pop', 'click', 'ding', 'riser', 'tick'];
  // when a sound starts, from the moment it belongs to (so its loudest part lands on it)
  const SFX_LEAD = { whoosh: -0.18, swish: -0.06, boom: 0, pop: 0, click: 0, ding: 0, riser: -1.2, tick: 0 };
  const SFX_LEN = { whoosh: 0.6, swish: 0.28, boom: 0.9, pop: 0.14, click: 0.06, ding: 1.4, riser: 1.5, tick: 0.045 };
  function sfxPick(own, auto) {
    if (own === 'none') return null;
    if (SFX.indexOf(own) >= 0) return own;
    return auto;
  }
  function sfxEvents(st, totalLen) {
    st = st || {};
    const snd = st.snd || {};
    if (!snd.sfx) return [];
    const len = totalLen == null ? total(st.clips || []) : totalLen;
    const out = [];
    const add = (t, name, vol) => {
      if (!name) return;
      const at = r3(Math.max(0, t + SFX_LEAD[name]));
      if (at < len) out.push({ t: at, name, vol: vol == null ? 1 : vol });
    };
    (st.zm || []).forEach((o) => {
      const auto = o.style === 'punch' || o.style === 'pulse' ? 'swish' : o.style === 'impact' ? 'boom' : 'whoosh';
      add(Number(o.start) || 0, sfxPick(o.sfx, auto), 0.8);
    });
    (st.ovl || []).forEach((o) => {
      const L = ovLook(o), d = ovLen(o), ad = Math.min(L.ad, d / 2);
      const slide = (a) => ['left', 'right', 'up', 'down'].indexOf(a) >= 0;
      if (o.sfx && o.sfx !== 'auto') { add(Number(o.start) || 0, sfxPick(o.sfx, null)); return; }
      if (slide(L.ain)) add(Number(o.start) || 0, 'whoosh', 0.9); else if (L.ain === 'pop') add(Number(o.start) || 0, 'pop', 0.7);
      if (slide(L.aout)) add((Number(o.start) || 0) + d - ad, 'whoosh', 0.7);
    });
    (st.txt || []).forEach((t) => {
      const s0 = Number(t.start) || 0;
      if (!t.tpl) { add(s0, sfxPick(t.sfx, 'pop'), 0.8); return; }
      const auto = { cinema: 'riser', slam: 'boom', holiday: 'ding', price: 'pop' }[t.tpl] || 'pop';
      add(s0, sfxPick(t.sfx, auto), 0.9);
      if (t.tpl === 'subscribe' && (!t.sfx || t.sfx === 'auto')) add(s0 + 1.2 * (TPL_SPEED[t.speed] || 1), 'click', 1);
    });
    const L = layout(st.clips || []);
    (st.clips || []).forEach((c, i) => {
      if (i > 0 && c.tr && trDur(st.clips, i) > 0) add(L[i].s, sfxPick(c.sfx, TR_SND[c.tr.type] || null), 0.6);      // 1.95.28: each its own; a soft one is silent
    });
    return out.sort((a, b) => a.t - b.t);
  }


  // ── sound (1.23.0): the music track, ducking, clean voice, loudness ──────
  // music: { id, m, in, out, start, volume, fadeIn, fadeOut, duck (0-1: how
  // much quieter while someone speaks) }. snd: { clean: true|false (a gentle
  // FFT noise reduction + rumble cut on the voice), loud: 'off' | 'web' (-14
  // LUFS, YouTube/TikTok) | 'tv' (-23 LUFS) }.
  // (1.95.30: a file's cleaned voice, made by app/amh_clean.py, is an input of
  // its own: media.cidx. snd.cleaned = every clip has one, so the old filter
  // is not needed on top.)
  const voiceIdx = (m) => (m.cidx == null ? m.idx : m.cidx);
  const CLEAN_BLOCK = 20;            // seconds, as amh_clean.py
  // which 20-second blocks of each file the main clips use -> { media id: [block, ...] }
  function cleanBlocks(clips, media) {
    const out = {};
    clips.forEach((c) => {
      const m = media[c.m];
      if (!m || !m.audio || m.image || (c.volume != null && !(Number(c.volume) > 0))) return;
      const got = out[c.m] = out[c.m] || {}, last = Math.max(0, Math.ceil((m.dur || 0) / CLEAN_BLOCK) - 1);
      const z = Math.min(last, Math.floor((c.out + 1) / CLEAN_BLOCK));
      for (let b = Math.max(0, Math.floor((c.in - 1) / CLEAN_BLOCK)); b <= z; b++) got[b] = 1;
    });
    Object.keys(out).forEach((id) => { out[id] = Object.keys(out[id]).map(Number).sort((a, b) => a - b); });
    return out;
  }
  // when someone speaks: the edit's loudness (0-1, `per` values a second) ->
  // [{ start, end }]. The line between room noise and voice is found in the
  // sound itself.
  function speechRanges(peaks, per) {
    if (!peaks || !peaks.length) return [];
    const srt = Array.from(peaks).sort((a, b) => a - b), at = (q) => srt[Math.min(srt.length - 1, Math.floor(q * srt.length))];
    const lo = at(0.1), hi = at(0.95);
    if (hi < 0.02) return [];
    const thr = Math.max(0.015, Math.min(hi * 0.5, lo + (hi - lo) * 0.2));
    const out = [];
    let a = -1, last = -1;
    const end = () => { if (a >= 0 && last - a >= 0.08 * per) out.push({ start: a / per, end: (last + 1) / per }); a = -1; };
    for (let i = 0; i < peaks.length; i++) {
      if (peaks[i] >= thr) { if (a < 0) a = i; last = i; } else if (a >= 0 && i - last > 0.3 * per) end();
    }
    end();
    return out;
  }
  // the music under speech, as an editor rides it: down a little BEFORE the
  // first word, held through the breaths, up again slowly
  const DUCK = { hold: 1.6, down: 0.4, up: 1 };
  function duckSpans(ranges) {
    const out = [];
    (ranges || []).slice().sort((a, b) => a.start - b.start).forEach((r) => {
      const z = out[out.length - 1];
      if (z && r.start - z.end < DUCK.hold) z.end = Math.max(z.end, r.end); else out.push({ start: r.start, end: r.end });
    });
    return out;
  }
  // how far down (0-1) at t; spans = duckSpans(ranges)
  function duckAt(spans, t) {
    let a = 0, b = spans.length - 1, i = -1;
    while (a <= b) { const k = (a + b) >> 1; if (spans[k].start <= t) { i = k; a = k + 1; } else b = k - 1; }
    const ease = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
    let v = 0;
    if (i >= 0) v = t < spans[i].end ? 1 : ease(1 - (t - spans[i].end) / DUCK.up);
    if (spans[i + 1]) v = Math.max(v, ease(1 - (spans[i + 1].start - t) / DUCK.down));
    return v;
  }
  const duckBy = (amount) => 0.75 * Math.max(0, Math.min(1, amount));
  // the same, as a sound file the export multiplies the music with: 8-bit
  // text-safe samples (0..127), 250 a second, stereo; x -> (128 - x) / 128
  const DUCK_RATE = 250;
  function duckRaw(ranges, amount, len) {
    const spans = duckSpans(ranges), by = duckBy(amount), n = Math.ceil(len * DUCK_RATE) + DUCK_RATE, out = new Array(n);
    for (let i = 0; i < n; i++) { const ch = String.fromCharCode(Math.round(128 * by * duckAt(spans, i / DUCK_RATE))); out[i] = ch + ch; }
    return out.join('');
  }
  // how loud new music starts: 10 dB under the voice (and about 18 under it
  // while someone speaks), from both loudnesses (LUFS)
  function musicLevel(voice, music) {
    if (!isFinite(voice) || !isFinite(music)) return null;
    return Math.round(Math.max(0.05, Math.min(1, Math.pow(10, (voice - 10 - music) / 20))) * 100) / 100;
  }
  const LOUD = { web: -14, tv: -23 };
  const MUS_DEFAULT = { volume: 0.35, fadeIn: 1, fadeOut: 2, duck: 0.8 };
  const musV = (o, k) => (o[k] == null ? MUS_DEFAULT[k] : Number(o[k]));
  // the music's loudness at time t of the edit (for the preview): volume,
  // fades, and ducked while one of the speech ranges is on
  function musicGain(o, t, totalLen, speech) {
    const len = Math.min(ovLen(o), (totalLen == null ? Infinity : totalLen) - o.start);
    const x = t - o.start;
    if (x < 0 || x >= len) return 0;
    let g = musV(o, 'volume');
    const fi = musV(o, 'fadeIn'), fo = musV(o, 'fadeOut');
    if (fi > 0 && x < fi) g *= x / fi;
    if (fo > 0 && x > len - fo) g *= Math.max(0, (len - x) / fo);
    if (speech && speech.length) g *= 1 - duckBy(musV(o, 'duck')) * duckAt(speech, t);
    return g;
  }
  // ── 🎚 Audio mixer (1.87) ─────────────────────────────────────────────
  // Four strips — the voice (the main track), video sounds (pictures on top
  // that have sound), music, sound effects — and the master. Each strip: a
  // fader (dB), pan, mute, solo (listening only: the export plays every strip
  // that is not muted), a 3-band EQ (low shelf 100 Hz, presence 2.5 kHz, high
  // shelf 10 kHz) and a compressor ("even out"). The preview builds the same
  // chain in Web Audio (the same biquad filters, the same pan law, the same
  // compressor numbers) and the export in ffmpeg. snd.mix = { voice, video,
  // music, sfx: { g, pan, mute, solo, lo, mid, hi, comp }, master: { g, limit } }
  const MIX_BUSES = ['voice', 'video', 'music', 'sfx'];
  const MIX_EQ = { lo: 100, mid: 2500, hi: 10000, q: 1 };
  const MIX_PRESETS = {
    flat: { name: ['ቀጥ', 'Flat'], v: { lo: 0, mid: 0, hi: 0, comp: 0 } },
    clear: { name: ['ግልጽ ድምፅ', 'Clear voice'], v: { lo: -3, mid: 3, hi: 2, comp: 0.4 } },
    warm: { name: ['ሞቅ ያለ', 'Warm'], v: { lo: 3, mid: -1, hi: -2, comp: 0.3 } },
    radio: { name: ['ሬዲዮ', 'Radio'], v: { lo: 4, mid: 2, hi: 3, comp: 0.7 } },
    podcast: { name: ['ፖድካስት', 'Podcast'], v: { lo: 1, mid: 2, hi: 1, comp: 0.6 } },
    phone: { name: ['ስልክ', 'Phone'], v: { lo: -12, mid: 6, hi: -12, comp: 0.5 } },
    under: { name: ['ከድምፁ ስር', 'Under the voice'], v: { lo: 0, mid: -5, hi: -1, comp: 0 } },
    bass: { name: ['ባስ', 'Bass'], v: { lo: 5, mid: 0, hi: 1, comp: 0.2 } },
  };
  const mnum = (v, lo, hi, d) => { const n = Number(v); return v != null && Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  function stripOf(s) {
    s = s || {};
    return { g: mnum(s.g, -60, 12, 0), pan: mnum(s.pan, -1, 1, 0), mute: !!s.mute, solo: !!s.solo,
      lo: mnum(s.lo, -15, 15, 0), mid: mnum(s.mid, -15, 15, 0), hi: mnum(s.hi, -15, 15, 0), comp: mnum(s.comp, 0, 1, 0) };
  }
  function mixOf(snd) {
    const m = (snd && snd.mix) || {};
    const out = {};
    MIX_BUSES.forEach((b) => { out[b] = stripOf(m[b]); });
    out.master = { g: mnum(m.master && m.master.g, -60, 12, 0), limit: !!(m.master && m.master.limit) };
    return out;
  }
  const stripOn = (S) => S.mute || Math.abs(S.g) > 0.01 || Math.abs(S.pan) > 0.001 || Math.abs(S.lo) > 0.01 || Math.abs(S.mid) > 0.01 || Math.abs(S.hi) > 0.01 || S.comp > 0.001;
  function mixerOn(snd) {
    if (!snd || !snd.mix) return false;
    const M = mixOf(snd);
    return MIX_BUSES.some((b) => stripOn(M[b])) || Math.abs(M.master.g) > 0.01 || M.master.limit;
  }
  // the compressor: one amount (0-1) -> the numbers both sides use. The
  // browser's compressor adds its own make-up gain ((1 / full-range gain)^0.6);
  // the export adds exactly that.
  function compParams(a) {
    const thr = -10 - 14 * a, ratio = 1.5 + 2.5 * a;
    return { thr, ratio, knee: 6, attack: 0.005, release: 0.15, makeup: -0.6 * thr * (1 - 1 / ratio) };
  }
  // pan: the browser's stereo panner law (equal power, the other side folded in)
  function panGains(p) {
    const x = p <= 0 ? p + 1 : p, gl = Math.cos(x * Math.PI / 2), gr = Math.sin(x * Math.PI / 2);
    // [L from L, L from R, R from L, R from R]
    return p <= 0 ? [1, gl, 0, gr] : [gl, 0, gr, 1];
  }
  const dbx = (db) => Math.pow(10, db / 20);
  // one strip as ffmpeg filters ('' = nothing to do)
  function stripChain(S) {
    if (S.mute) return 'volume=0';
    const f = [];
    if (Math.abs(S.lo) > 0.01) f.push('lowshelf=f=' + MIX_EQ.lo + ':t=s:w=1:g=' + r3(S.lo));
    if (Math.abs(S.mid) > 0.01) f.push('equalizer=f=' + MIX_EQ.mid + ':t=q:w=' + MIX_EQ.q + ':g=' + r3(S.mid));
    if (Math.abs(S.hi) > 0.01) f.push('highshelf=f=' + MIX_EQ.hi + ':t=s:w=1:g=' + r3(S.hi));
    if (S.comp > 0.001) {
      const c = compParams(S.comp);
      f.push('acompressor=threshold=' + r3(dbx(c.thr)) + ':ratio=' + r3(c.ratio) + ':attack=' + r3(c.attack * 1000) + ':release=' + r3(c.release * 1000) +
        ':knee=2.5:detection=peak:link=maximum:makeup=' + r3(Math.max(1, dbx(c.makeup))));
    }
    if (Math.abs(S.pan) > 0.001) { const p = panGains(S.pan).map(r3); f.push('pan=stereo|c0=' + p[0] + '*c0+' + p[1] + '*c1|c1=' + p[2] + '*c0+' + p[3] + '*c1'); }
    if (Math.abs(S.g) > 0.01) f.push('volume=' + r3(S.g) + 'dB');
    return f.join(',');
  }
  // the audio after the voice [vin]: clean, music (ducked by the voice), loudness -> [a]
  // (1.87: with the mixer on, each kind of sound is its own strip, then the master)
  function soundChain(parts, vin, totalLen, media, mus, snd, sfx, ovb) {
    snd = snd || {};
    const MX = mixerOn(snd) ? mixOf(snd) : null;
    let v = vin;
    if (snd.clean) { parts.push('[' + v + ']highpass=f=80' + (snd.cleaned ? '' : ',afftdn=nr=12:nf=-40') + '[vcl]'); v = 'vcl'; }
    if (MX && stripChain(MX.voice)) { parts.push('[' + v + ']' + stripChain(MX.voice) + '[vst]'); v = 'vst'; }
    const list = (mus || []).filter((o) => media[o.m] && media[o.m].audio && o.start < totalLen && ovLen(o) > 0);
    const ducked = list.filter((o) => musV(o, 'duck') > 0);
    let keys = [];
    // 1.95.30: the ride of the preview (snd.duck: { amount: its input }), not a compressor
    const ride = (o) => (snd.duck ? snd.duck[musV(o, 'duck')] : null);
    if (ducked.length && !ducked.every((o) => ride(o) != null)) {
      keys = ducked.map((o, k) => 'vk' + k);
      parts.push('[' + v + ']asplit=' + (keys.length + 1) + '[vmain]' + keys.map((k) => '[' + k + ']').join(''));
      v = 'vmain';
    }
    const mix = ['[' + v + ']'];
    const busIn = { video: [], music: [], sfx: [] };
    list.forEach((o, k) => {
      const m = media[o.m];
      const d = r3(Math.min(ovLen(o), totalLen - o.start));
      const fi = Math.min(musV(o, 'fadeIn'), d / 2), fo = Math.min(musV(o, 'fadeOut'), d / 2);
      const ms = Math.round(o.start * 1000);
      let f = '[' + m.idx + ':a]atrim=start=' + o.in + ':end=' + r3(o.in + d) + ',asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=' + musV(o, 'volume');
      if (fi > 0) f += ',afade=t=in:d=' + r3(fi);
      if (fo > 0) f += ',afade=t=out:st=' + r3(d - fo) + ':d=' + r3(fo);
      f += ',adelay=' + ms + '|' + ms + ',apad';
      const di = ducked.indexOf(o);
      if (di >= 0 && !keys.length) {
        parts.push(f + ',aformat=sample_fmts=fltp:sample_rates=48000[mu' + k + ']');
        parts.push('[' + ride(o) + ':a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=-1[dk' + k + ']');
        parts.push('[mu' + k + '][dk' + k + ']amultiply[md' + k + ']');
        busIn.music.push('[md' + k + ']');
      } else if (di >= 0) {
        // a real sidechain compressor: the voice pushes the music down; a strong
        // one, mixed with the music by the duck amount (0.7 = about -7 dB under steady talk)
        parts.push(f + '[mu' + k + ']');
        parts.push('[mu' + k + '][' + keys[di] + ']sidechaincompress=threshold=0.01:ratio=20:attack=20:release=800:mix=' + r3(Math.min(1, musV(o, 'duck'))) + '[md' + k + ']');
        busIn.music.push('[md' + k + ']');
      } else {
        parts.push(f + '[md' + k + ']');
        busIn.music.push('[md' + k + ']');
      }
    });
    // 🔊 the sound effects (1.65): each its own input, at its time, not ducked
    (sfx || []).forEach((x, k) => {
      const ms = Math.round(x.t * 1000);
      parts.push('[' + x.idx + ':a]aresample=48000,aformat=channel_layouts=stereo,volume=' + r3(x.vol) + ',adelay=' + ms + '|' + ms + ',apad[sx' + k + ']');
      busIn.sfx.push('[sx' + k + ']');
    });
    if (MX) {
      // 🎚 each kind of sound: mixed together, then through its strip
      if (ovb) busIn.video.push('[' + ovb + ']');
      ['video', 'music', 'sfx'].forEach((b) => {
        const ins = busIn[b];
        if (!ins.length) return;
        const ch = stripChain(MX[b]);
        if (ins.length === 1 && !ch) { mix.push(ins[0]); return; }
        parts.push(ins.join('') + (ins.length > 1 ? 'amix=inputs=' + ins.length + ':duration=longest:normalize=0' + (ch ? ',' + ch : '') : ch) + '[bus_' + b + ']');
        mix.push('[bus_' + b + ']');
      });
    } else mix.push.apply(mix, busIn.music.concat(busIn.sfx));
    const lo = LOUD[snd.loud];
    let tail = lo ? ',loudnorm=I=' + lo + ':TP=-1.5:LRA=11,aresample=48000' : '';
    // 1.95.30: measured first (snd.gain = what it needs, dB): one steady gain
    // and a true-peak limiter - loudnorm in one pass rode the volume up and down
    if (lo && snd.gain != null) tail = ',volume=' + r3(snd.gain) + 'dB,aresample=192000,alimiter=limit=' + r3(dbx(-1.5)) + ':attack=5:release=80:level=false,aresample=48000';
    if (snd.measure) tail = (snd.gain != null ? tail : '') + ',ebur128=framelog=quiet:peak=true';
    if (MX) {
      // the master: its fader before the loudness target; the safety limiter last
      if (Math.abs(MX.master.g) > 0.01) tail = ',volume=' + r3(MX.master.g) + 'dB' + tail;
      if (MX.master.limit && !snd.measure) tail += ',alimiter=limit=' + r3(dbx(-1)) + ':attack=1:release=100:level=false';
    }
    if (mix.length > 1) parts.push(mix.join('') + 'amix=inputs=' + mix.length + ':duration=first:normalize=0' + tail + '[a]');
    else parts.push('[' + v + ']' + (tail ? tail.slice(1) : 'anull') + '[a]');
  }

  // media: { id: { idx (ffmpeg input number), w, h, video, audio, image } }
  // opts.mus / opts.snd: the music track and the sound settings (1.23.0)
  // opts.ass: a libass script (file name, in the folder ffmpeg runs in, with a
  // fonts/ folder) drawn over everything — the text track

  // ── 🎞 B-roll looks (1.61) ───────────────────────────────────────────────
  // An overlay can also have: layout ('free' = the old size/X/Y placement;
  // 'full' | 'whole' | 'blur' | 'pip' | 'top' | 'bottom'), corner + size +
  // border (picture-in-picture), ain / aout (how it comes in / goes:
  // 'none' | 'fade' | 'left' | 'right' | 'up' | 'down'), ad (that time),
  // mot (motion inside it: 'none' | 'in' | 'out' | 'pan'). The preview
  // (ovBox / ovAnim) and the export (ovChain / ovPos) use the same numbers.
  const OV_LAYOUTS = ['free', 'full', 'whole', 'blur', 'pip', 'top', 'bottom'];
  const OV_ANIMS = ['none', 'fade', 'left', 'right', 'up', 'down', 'pop', 'zoom'];      // 1.95.29: pop (springs up), zoom (settles in from a little bigger)
  // how a layout comes in and goes when the editor did not choose
  const OV_AUTO = { full: ['zoom', 'fade'], blur: ['zoom', 'fade'], whole: ['fade', 'fade'], pip: ['pop', 'pop'], top: ['down', 'down'], bottom: ['up', 'up'], free: ['fade', 'fade'] };
  const OV_SHAPES = ['sharp', 'round', 'circle'];
  const OV_MOTION = ['none', 'in', 'out', 'pan'];
  const evenN = (x) => Math.max(2, Math.round(x / 2) * 2);
  function ovLook(o) {
    const layout = OV_LAYOUTS.indexOf(o.layout) >= 0 ? o.layout : 'free';
    return {
      layout,
      corner: ['tl', 'tr', 'bl', 'br'].indexOf(o.corner) >= 0 ? o.corner : 'tr',
      size: Math.max(0.2, Math.min(0.6, Number(o.size) || 0.38)),
      border: ['none', 'white', 'black'].indexOf(o.border) >= 0 ? o.border : (layout === 'pip' ? 'white' : 'none'),
      ain: OV_ANIMS.indexOf(o.ain) >= 0 ? o.ain : 'none',
      aout: OV_ANIMS.indexOf(o.aout) >= 0 ? o.aout : 'none',
      ad: Math.max(0.1, Math.min(1.2, Number(o.ad) || 0.35)),
      mot: OV_MOTION.indexOf(o.mot) >= 0 ? o.mot : 'none',
      shape: (layout === 'pip' || layout === 'free') && OV_SHAPES.indexOf(o.shape) >= 0 ? (o.shape === 'circle' && layout !== 'pip' ? 'round' : o.shape) : 'sharp',
      shadow: (layout === 'pip' || layout === 'free') && !!o.shadow,
    };
  }
  // where it sits: { x, y, w, h, fit ('fill' | 'cover' | 'contain' | 'blur'), b (border px) }
  function ovBox(o, m, W, H) {
    const L = ovLook(o);
    if (L.layout === 'free') { const p = placement(m || {}, o, W, H); return { x: p.x, y: p.y, w: p.sw, h: p.sh, fit: 'fill', b: 0 }; }
    if (L.layout === 'full') return { x: 0, y: 0, w: W, h: H, fit: 'cover', b: 0 };
    if (L.layout === 'whole') return { x: 0, y: 0, w: W, h: H, fit: 'contain', b: 0 };
    if (L.layout === 'blur') return { x: 0, y: 0, w: W, h: H, fit: 'blur', b: 0 };
    if (L.layout === 'top') return { x: 0, y: 0, w: W, h: evenN(H / 2), fit: 'cover', b: 0 };
    if (L.layout === 'bottom') return { x: 0, y: H - evenN(H / 2), w: W, h: evenN(H / 2), fit: 'cover', b: 0 };
    const mw = (m && m.w) || 16, mh = (m && m.h) || 9;
    let w = evenN(L.size * Math.min(W, H * 1.2)), h = evenN(w * mh / mw);
    if (h > H * 0.6) { h = evenN(H * 0.6); w = evenN(h * mw / mh); }
    if (L.shape === 'circle') w = h = evenN(L.size * Math.min(W, H) * 0.95);
    const b = L.border === 'none' ? 0 : Math.max(2, Math.round(Math.min(W, H) * 0.006));
    const mg = Math.round(Math.min(W, H) * 0.04);
    const x = L.corner.charAt(1) === 'l' ? mg + b : W - mg - b - w;
    const y = L.corner.charAt(0) === 't' ? mg + b : H - mg - b - h;
    return { x, y, w, h, fit: 'cover', b };
  }
  const outC = (u) => 1 - Math.pow(1 - u, 3), inC = (u) => u * u * u;
  // how far it is pushed off screen to come in / go (px), per direction
  function ovSlide(dir, box, W, H) {
    const b = box.b || 0;
    return dir === 'left' ? [-(box.x + box.w + b), 0] : dir === 'right' ? [W - box.x + b, 0]
      : dir === 'up' ? [0, H - box.y + b] : dir === 'down' ? [0, -(box.y + box.h + b)] : [0, 0];
  }
  // the round corners (px) and the room its shadow needs around it (px)
  function ovCard(o, box) {
    const L = ovLook(o), q = Math.min(box.w, box.h);
    const r = L.shape === 'circle' ? q / 2 : L.shape === 'round' ? Math.round(q * 0.09) : 0;
    const sh = L.shadow ? Math.round(q * 0.1) + 4 : 0;
    return { r, sh, on: r > 0 || sh > 0 };
  }
  const OV_BACK = (u) => 1 + 2.2 * Math.pow(u - 1, 3) + 1.2 * Math.pow(u - 1, 2);
  // how big it is while it comes in / goes (1 = as placed)
  function ovScale(L, ui, uo) {
    let s = 1;
    if (L.ain === 'pop') s *= 0.55 + 0.45 * OV_BACK(ui); else if (L.ain === 'zoom') s *= 1.22 - 0.22 * outC(ui);
    if (L.aout === 'pop') s *= 1 - 0.35 * inC(uo); else if (L.aout === 'zoom') s *= 1 + 0.22 * inC(uo);
    return s;
  }
  function ovScaleX(L, s, d, ad) {
    const up = 'clip((t-' + s + ')/' + ad + ',0,1)', un = 'clip((t-' + r3(s + d - ad) + ')/' + ad + ',0,1)', e = [];
    if (L.ain === 'pop') e.push('(0.55+0.45*(1+2.2*pow(' + up + '-1,3)+1.2*pow(' + up + '-1,2)))'); else if (L.ain === 'zoom') e.push('(1+0.22*pow(1-' + up + ',3))');
    if (L.aout === 'pop') e.push('(1-0.35*pow(' + un + ',3))'); else if (L.aout === 'zoom') e.push('(1+0.22*pow(' + un + ',3))');
    return e.length ? e.join('*') : null;
  }
  // A half-screen B-roll hid half of the speaker. With o.spk (where the face
  // is, 0-1 of the height) the main picture glides so that the face is in the
  // middle of the other half. -> how far the picture is moved down, px
  function spkMove(o, t, H) {
    const q = spkOf(o, H);
    if (!q) return 0;
    const L = ovLook(o), s = Number(o.start) || 0, d = ovLen(o), ad = Math.min(L.ad, d / 2);
    if (t < s || t > s + d) return 0;
    const ui = L.ain === 'none' ? 1 : Math.max(0, Math.min(1, (t - s) / ad)), uo = L.aout === 'none' ? 0 : Math.max(0, Math.min(1, (t - (s + d - ad)) / ad));
    return (q.y0 - q.y1) * outC(ui) * (1 - inC(uo));
  }
  function spkOf(o, H) {
    const L = ovLook(o);
    if (o.spk == null || (L.layout !== 'top' && L.layout !== 'bottom') || moOf(o)) return null;
    // the two pictures glide as one: only with the matching slide (or a cut),
    // else the edge of the moved picture would show
    const go = ['none', L.layout === 'top' ? 'down' : 'up'];
    if (go.indexOf(L.ain) < 0 || go.indexOf(L.aout) < 0) return null;
    const hh = evenN(H / 2), y0 = L.layout === 'top' ? H - hh : 0;
    const y1 = Math.round(Math.max(0, Math.min(H - hh, Number(o.spk) * H - hh * 0.45)));
    return { hh, y0, y1 };
  }
  // the corner for a small picture: the one that covers the least of the face
  // ({ fx, fy, h: its height, 0-1 of the canvas }); the top ones first (the
  // captions are at the bottom)
  function pipCorner(o, m, W, H, f) {
    if (!f) return null;
    const fh = (f.h || 0.25) * H * 1.15, fw = fh * 0.85, x1 = f.fx * W - fw / 2, y1 = f.fy * H - fh * 0.45;
    let best = null, least = Infinity;
    ['tr', 'tl', 'br', 'bl'].forEach((c, i) => {
      const b = ovBox(Object.assign({}, o, { corner: c }), m, W, H);
      const ow = Math.min(b.x + b.w, x1 + fw) - Math.max(b.x, x1), oh = Math.min(b.y + b.h, y1 + fh) - Math.max(b.y, y1);
      const cost = (ow > 0 && oh > 0 ? ow * oh : 0) + i * W * H * (i > 1 ? 0.012 : 0.0005);
      if (cost < least) { least = cost; best = c; }
    });
    return best;
  }
  // at edit time t: { dx, dy (px), a (0-1), s (size), z, fx (motion inside, 0-1) }
  function ovAnim(o, t, box, W, H) {
    const L = ovLook(o), s = Number(o.start) || 0, d = ovLen(o);
    const ad = Math.min(L.ad, d / 2);
    const ui = Math.max(0, Math.min(1, (t - s) / ad)), uo = Math.max(0, Math.min(1, (t - (s + d - ad)) / ad));
    let dx = 0, dy = 0, a = o.opacity == null ? 1 : Number(o.opacity);
    const moving = !!moOf(o);           // 1.84: Start -> End replaces the slides
    if (L.ain === 'fade') a *= outC(ui); else if (L.ain !== 'none' && !moving) { const v = ovSlide(L.ain, box, W, H); dx += v[0] * (1 - outC(ui)); dy += v[1] * (1 - outC(ui)); }
    if (L.aout === 'fade') a *= 1 - inC(uo); else if (L.aout !== 'none' && !moving) { const v = ovSlide(L.aout, box, W, H); dx += v[0] * inC(uo); dy += v[1] * inC(uo); }
    if (!moving || L.ain === 'pop' || L.ain === 'zoom') {
      if (L.ain === 'pop') a *= Math.min(1, ui * 2.5); else if (L.ain === 'zoom') a *= ui;
    }
    if (L.aout === 'pop' || L.aout === 'zoom') a *= 1 - uo;
    const sc = moving ? 1 : ovScale(L, ui, uo);
    const p = d > 0 ? Math.max(0, Math.min(1, (t - s) / d)) : 0, e = (1 - Math.cos(Math.PI * p)) / 2;
    const z = Math.max(1, L.mot === 'in' ? 1 + 0.15 * e : L.mot === 'out' ? 1.15 - 0.15 * e : L.mot === 'pan' ? 1.15 : 1);
    const fx = L.mot === 'pan' ? 0.3 + 0.4 * e : 0.5;
    return { dx, dy, a, s: sc, z, fx };
  }
  // the export: the overlay's own filters (after trim / setpts / fps) and its place
  function ovChain(o, m, W, H, fps, k) {
    const L = ovLook(o), box = ovBox(o, m, W, H), d = ovLen(o), s = Number(o.start) || 0;
    const steps = [];
    if (box.fit === 'fill') steps.push('scale=' + box.w + ':' + box.h);
    else if (box.fit === 'cover') steps.push('scale=' + box.w + ':' + box.h + ':force_original_aspect_ratio=increase,crop=' + box.w + ':' + box.h);
    else if (box.fit === 'contain') steps.push('scale=' + box.w + ':' + box.h + ':force_original_aspect_ratio=decrease:force_divisible_by=2,pad=' + box.w + ':' + box.h + ':(ow-iw)/2:(oh-ih)/2:color=black');
    if (L.mot !== 'none') {
      // the same slow zoom / pan as ovAnim, over the overlay's own frames
      const T = '(in/' + fps + ')', e = '((1-cos(PI*clip(' + T + '/' + Math.max(0.1, d) + ',0,1)))/2)';
      // never under 1 (1.15 - 0.15 is 0.9999999999999999 in floating point: ffmpeg refuses the frame)
      const Z = 'max(1,' + (L.mot === 'in' ? '1+0.15*' + e : L.mot === 'out' ? '1.15-0.15*' + e : '1.15') + ')';
      const FX = L.mot === 'pan' ? '(0.3+0.4*' + e + ')' : '0.5';
      const left = 'st(0,' + Z + ');clip(' + FX + '*W-W/(2*ld(0)),0,W-W/ld(0))', top = 'st(0,' + Z + ');(H-H/ld(0))/2';
      const right = left + '+W/ld(0)', bottom = top + '+H/ld(0)';
      steps.push('perspective=x0=\'' + left + '\':y0=\'' + top + '\':x1=\'' + right + '\':y1=\'' + top + '\':x2=\'' + left + '\':y2=\'' + bottom +
        '\':x3=\'' + right + '\':y3=\'' + bottom + '\':interpolation=cubic:eval=frame');
    }
    const inner = steps.length;                 // the picture itself: before the border and the fades
    if (box.b) steps.push('pad=iw+' + 2 * box.b + ':ih+' + 2 * box.b + ':' + box.b + ':' + box.b + ':color=' + (L.border === 'black' ? 'black' : 'white'));
    steps.push('setsar=1', 'format=yuva420p');
    const op = o.opacity == null ? 1 : Number(o.opacity);
    if (op < 1) steps.push('colorchannelmixer=aa=' + op);
    const ad = r3(Math.min(L.ad, d / 2));
    const first = { fade: ad, pop: r3(ad * 0.4), zoom: ad }[L.ain], last = { fade: ad, pop: ad, zoom: ad }[L.aout];
    if (first) steps.push('fade=t=in:st=' + s + ':d=' + first + ':alpha=1');
    if (last) steps.push('fade=t=out:st=' + r3(s + d - last) + ':d=' + last + ':alpha=1');
    return { box, steps, inner, blur: box.fit === 'blur' };
  }
  // ── 🎬 Start → End motion (1.84) ───────────────────────────────────────
  // No keyframes: an overlay's look at its START and at its END, and the
  // program moves it smoothly between them. o.mo = { a: start, b: end,
  // ease } where each end is { x, y (move of its centre, share of the frame
  // width / height), s (size, x1 = as placed), r (turn, degrees) }. The
  // preview (moAt -> CSS) and the export (moPerspective -> ffmpeg) use the
  // same curve. While it moves, its own slide-in / slide-out is left out
  // (fades stay).
  const MO_EASES = ['smooth', 'linear', 'out', 'in'];
  const MO_EASE_EXPR = { smooth: '(1-cos(PI*U))/2', linear: 'U', out: '(1-pow(1-U,3))', in: 'pow(U,3)' };
  const moNum = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const moPart = (p) => ({ x: moNum(p && p.x, -2, 2, 0), y: moNum(p && p.y, -2, 2, 0), s: moNum(p && p.s, 0.05, 5, 1), r: moNum(p && p.r, -720, 720, 0) });
  const moIdle = (p) => Math.abs(p.x) < 1e-4 && Math.abs(p.y) < 1e-4 && Math.abs(p.s - 1) < 1e-4 && Math.abs(p.r) < 1e-3;
  function moOf(o) {
    const m = o && o.mo;
    if (!m || typeof m !== 'object') return null;
    const a = moPart(m.a), b = moPart(m.b);
    if (moIdle(a) && moIdle(b)) return null;
    return { a, b, ease: MO_EASES.indexOf(m.ease) >= 0 ? m.ease : 'smooth' };
  }
  function moEase(ease, u) {
    u = Math.max(0, Math.min(1, u));
    return ease === 'linear' ? u : ease === 'out' ? 1 - Math.pow(1 - u, 3) : ease === 'in' ? u * u * u : (1 - Math.cos(Math.PI * u)) / 2;
  }
  // at edit time t: { x, y, s, r } (null = no motion)
  function moAt(o, t) {
    const M = moOf(o);
    if (!M) return null;
    const d = ovLen(o), s = Number(o.start) || 0;
    const e = moEase(M.ease, d > 0 ? (t - s) / d : 0);
    const mix = (k) => M.a[k] + (M.b[k] - M.a[k]) * e;
    return { x: mix('x'), y: mix('y'), s: mix('s'), r: mix('r') };
  }
  // the ready motions (relative to where it is placed)
  const MO_PRESETS = {
    across: { a: { x: -0.35 }, b: { x: 0.35 }, ease: 'smooth' },
    rise: { a: { y: 0.3 }, b: {}, ease: 'out' },
    grow: { a: { s: 0.6 }, b: {}, ease: 'out' },
    shrink: { a: { s: 1.2 }, b: { s: 0.85 }, ease: 'smooth' },
    spin: { a: { s: 0.3, r: -180 }, b: {}, ease: 'out' },
    pop: { a: { s: 0.2 }, b: {}, ease: 'out' },
    drift: { a: { x: -0.04, s: 1 }, b: { x: 0.04, s: 1.08 }, ease: 'linear' },
  };
  function moPreset(name) {
    const p = MO_PRESETS[name];
    if (!p) return null;
    return { a: moPart(p.a), b: moPart(p.b), ease: p.ease };
  }
  // the export: a frame-sized transparent canvas holding the overlay at
  // (px, py), its four corners moved per frame (ffmpeg perspective,
  // sense=destination: sub-pixel, no jitter). cx / cy = the overlay's centre.
  function moPerspective(o, W, H, fps, d, cx, cy) {
    const M = moOf(o);
    if (!M) return null;
    const n = (v) => String(r3(v));
    const E2 = MO_EASE_EXPR[M.ease].replace(/U/g, 'ld(0)');
    const head = 'st(0,clip((in/' + fps + ')/' + n(Math.max(0.05, d)) + ',0,1));st(1,' + E2 + ');' +
      'st(2,' + n(M.a.s) + '+' + n(M.b.s - M.a.s) + '*ld(1));' +
      'st(3,(' + n(M.a.r) + '+' + n(M.b.r - M.a.r) + '*ld(1))*PI/180);' +
      'st(4,' + n(cx) + '+' + n(W) + '*(' + n(M.a.x) + '+' + n(M.b.x - M.a.x) + '*ld(1)));' +
      'st(5,' + n(cy) + '+' + n(H) + '*(' + n(M.a.y) + '+' + n(M.b.y - M.a.y) + '*ld(1)));';
    const corner = (X, Y) => {
      const rx = n(X - cx), ry = n(Y - cy);
      return ["'" + head + 'ld(4)+(' + rx + ')*ld(2)*cos(ld(3))-(' + ry + ")*ld(2)*sin(ld(3))'",
        "'" + head + 'ld(5)+(' + rx + ')*ld(2)*sin(ld(3))+(' + ry + ")*ld(2)*cos(ld(3))'"];
    };
    const c0 = corner(0, 0), c1 = corner(W, 0), c2 = corner(0, H), c3 = corner(W, H);
    return 'perspective=sense=destination:eval=frame:x0=' + c0[0] + ':y0=' + c0[1] + ':x1=' + c1[0] + ':y1=' + c1[1] +
      ':x2=' + c2[0] + ':y2=' + c2[1] + ':x3=' + c3[0] + ':y3=' + c3[1] + ':interpolation=linear';
  }
  // overlay x / y (of the top-left corner, border included), with the slides
  function ovPos(o, box, W, H) {
    const L = ovLook(o), s = Number(o.start) || 0, d = ovLen(o), ad = r3(Math.min(L.ad, d / 2));
    const ui = 'clip((t-' + s + ')/' + ad + ',0,1)', uo = 'clip((t-' + r3(s + d - ad) + ')/' + ad + ',0,1)';
    let x = String(box.x - box.b), y = String(box.y - box.b);
    const still = ['none', 'fade', 'pop', 'zoom'];
    if (still.indexOf(L.ain) < 0) { const v = ovSlide(L.ain, box, W, H); if (v[0]) x += '+' + v[0] + '*pow(1-' + ui + ',3)'; if (v[1]) y += '+' + v[1] + '*pow(1-' + ui + ',3)'; }
    if (still.indexOf(L.aout) < 0) { const v = ovSlide(L.aout, box, W, H); if (v[0]) x += '+' + v[0] + '*pow(' + uo + ',3)'; if (v[1]) y += '+' + v[1] + '*pow(' + uo + ',3)'; }
    return { x, y };
  }

  // ── 🔍 Zoom (1.60) ───────────────────────────────────────────────────────
  // Smooth zooms on the main picture, no keyframes to set: a zoom is
  // { id, start, in: 0, out: length, style, amt (1.05-1.6), speed
  // ('slow'|'normal'|'fast'), fx, fy (the focus, 0-1 of the picture) }.
  // A style = how it moves in and out, with After Effects-like easing. The
  // preview (CSS) and the export (ffmpeg perspective: sub-pixel, per frame,
  // no jitter) use the SAME curves (zoomRect / zoomExprs).
  const ZOOM_STYLES = {
    push: { din: 0.6, dout: 0.6, ein: 'io', eout: 'io' },          // smooth push in, hold, back out
    punch: { din: 0.12, dout: 0.16, ein: 'expo', eout: 'io' },     // snap zoom (TikTok)
    creep: { whole: true, dout: 0.35, ein: 'sine', eout: 'io' },   // slow push the whole time (Ken Burns)
    bounce: { din: 0.5, dout: 0.4, ein: 'back', eout: 'io' },      // overshoots, settles
    pulse: { din: 0.12, dout: 0.38, ein: 'quad', eout: 'quadin' }, // a heartbeat
    reveal: { reveal: true, din: 0.9, ein: 'io' },                 // starts close, opens out
    impact: { din: 0.1, dout: 0.16, ein: 'expo', eout: 'io', shake: true }, // punch + camera shake
  };
  const ZOOM_SPEED = { slow: 1.6, normal: 1, fast: 0.6 };
  const ZOOM_DEFAULT = { style: 'push', amt: 1.2, speed: 'normal', fx: 0.5, fy: 0.5 };
  const clip01 = (u) => Math.max(0, Math.min(1, u));
  const EASE = {
    io: (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(2 - 2 * u, 3) / 2),
    expo: (u) => 1 - Math.pow(2, -10 * u),
    sine: (u) => (1 - Math.cos(Math.PI * u)) / 2,
    back: (u) => 1 + 2.70158 * Math.pow(u - 1, 3) + 1.70158 * Math.pow(u - 1, 2),
    quad: (u) => 1 - (1 - u) * (1 - u),
    quadin: (u) => u * u,
  };
  // the same curves as ffmpeg expressions of u (a string)
  const EASE_X = {
    io: (u) => 'if(lt(' + u + ',0.5),4*pow(' + u + ',3),1-pow(2-2*' + u + ',3)/2)',
    expo: (u) => '(1-pow(2,-10*' + u + '))',
    sine: (u) => '((1-cos(PI*' + u + '))/2)',
    back: (u) => '(1+2.70158*pow(' + u + '-1,3)+1.70158*pow(' + u + '-1,2))',
    quad: (u) => '(1-pow(1-' + u + ',2))',
    quadin: (u) => 'pow(' + u + ',2)',
  };
  function zoomOf(o) {
    const st = ZOOM_STYLES[o.style] ? o.style : ZOOM_DEFAULT.style;
    const amt = Math.max(1.02, Math.min(2, Number(o.amt) || ZOOM_DEFAULT.amt));
    const k = ZOOM_SPEED[o.speed] || 1;
    const fx = Math.max(0, Math.min(1, o.fx == null ? 0.5 : Number(o.fx)));
    const fy = Math.max(0, Math.min(1, o.fy == null ? 0.5 : Number(o.fy)));
    const S = ZOOM_STYLES[st], d = ovLen(o), s = Number(o.start) || 0;
    let din = Math.min((S.din || 0) * k, d / 2), dout = Math.min((S.dout || 0) * k, d / 2);
    if (S.whole) din = Math.max(0.1, d - dout);
    if (S.reveal) { din = Math.min((S.din || 0.9) * k, d); dout = 0; }
    return { st, S, amt, fx, fy, s, d, din: r3(din), dout: r3(dout) };
  }
  // how far in (0 = not at all, 1 = the full amount; a bounce goes a bit past 1)
  function zoomEnv(o, t) {
    const z = zoomOf(o);
    if (t < z.s || t >= z.s + z.d || z.d <= 0) return 0;
    const x = t - z.s;
    if (z.S.reveal) return 1 - EASE[z.S.ein](clip01(x / Math.max(0.001, z.din)));
    const a = EASE[z.S.ein](clip01(x / Math.max(0.001, z.din)));
    const b = z.dout > 0 ? EASE[z.S.eout](clip01((x - (z.d - z.dout)) / z.dout)) : 0;
    return a * (1 - b);
  }
  // the part of the picture shown at edit time t: { z, x, y, w, h } (canvas px)
  function zoomRect(zm, t, W, H) {
    let z = 1, fx = 0.5, fy = 0.5;
    (zm || []).forEach((o) => {
      const q = zoomOf(o);
      if (q.d <= 0) return;
      if (t >= q.s && t < q.s + q.d) {
        fx += q.fx - 0.5; fy += q.fy - 0.5;
        if (q.S.shake) {
          const x = t - q.s, f = Math.max(0, 1 - x / 0.45);
          fx += 0.012 * Math.sin(2 * Math.PI * 13 * x) * f;
          fy += 0.009 * Math.cos(2 * Math.PI * 11 * x) * f;
        }
      }
      z += (q.amt - 1) * zoomEnv(o, t);
    });
    z = Math.max(1, z);
    const w = W / z, h = H / z;
    return { z, w, h, x: Math.max(0, Math.min(W - w, fx * W - w / 2)), y: Math.max(0, Math.min(H - h, fy * H - h / 2)) };
  }
  // ffmpeg perspective corners (sense=source, eval=frame); time = in / fps
  function zoomExprs(zm, fps, f0) {
    const T = f0 ? '((in+' + f0 + ')/' + fps + ')' : '(in/' + fps + ')';
    const zs = [], fxs = [], fys = [];
    (zm || []).forEach((o) => {
      const q = zoomOf(o);
      if (q.d <= 0) return;
      const x = '(' + T + '-' + q.s + ')';
      const inside = '(gte(' + T + ',' + q.s + ')*lt(' + T + ',' + r3(q.s + q.d) + '))';
      const uin = 'clip(' + x + '/' + Math.max(0.001, q.din) + ',0,1)';
      let env;
      if (q.S.reveal) env = '(1-' + EASE_X[q.S.ein](uin) + ')';
      else {
        env = EASE_X[q.S.ein](uin);
        if (q.dout > 0) env = '(' + env + '*(1-' + EASE_X[q.S.eout]('clip((' + x + '-' + r3(q.d - q.dout) + ')/' + q.dout + ',0,1)') + '))';
      }
      zs.push(r3(q.amt - 1) + '*' + inside + '*' + env);
      if (q.fx !== 0.5) fxs.push(r3(q.fx - 0.5) + '*' + inside);
      if (q.fy !== 0.5) fys.push(r3(q.fy - 0.5) + '*' + inside);
      if (q.S.shake) {
        const f = 'max(0,1-' + x + '/0.45)';
        fxs.push('0.012*sin(2*PI*13*' + x + ')*' + f + '*' + inside);
        fys.push('0.009*cos(2*PI*11*' + x + ')*' + f + '*' + inside);
      }
    });
    const Z = 'max(1,1+(' + (sumX(zs) || '0') + '))';
    const FX = '(0.5+(' + (sumX(fxs) || '0') + '))', FY = '(0.5+(' + (sumX(fys) || '0') + '))';
    // st(0) = the zoom, then the window's edge, kept inside the picture
    const left = 'st(0,' + Z + ');clip(' + FX + '*W-W/(2*ld(0)),0,W-W/ld(0))';
    const top = 'st(0,' + Z + ');clip(' + FY + '*H-H/(2*ld(0)),0,H-H/ld(0))';
    const right = left + '+W/ld(0)', bottom = top + '+H/ld(0)';
    return { x0: left, y0: top, x1: right, y1: top, x2: left, y2: bottom, x3: right, y3: bottom };
  }
  function zoomFilter(zm, fps, f0) {
    // 1.95.44: a few zooms per filter. ffmpeg reads the whole formula again
    // on every zoomed frame: with 96 zooms in one (a 24-minute talk after
    // Make it pro) that was 8 x 31 KB per frame. Zooms that overlap in time
    // stay together (they add up inside one formula).
    const list = (zm || []).slice().sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0));
    const groups = [];
    let end = -Infinity;
    list.forEach((o) => {
      const s = Number(o.start) || 0;
      if (groups.length && s < end + 0.1) { groups[groups.length - 1].push(o); end = Math.max(end, ovEnd(o)); } else { groups.push([o]); end = ovEnd(o); }
    });
    const chunks = [];
    groups.forEach((g) => { const c = chunks[chunks.length - 1]; if (c && c.length + g.length <= 6) c.push(...g); else chunks.push(g.slice()); });
    return chunks.map((c) => {
      const e = zoomExprs(c, fps, f0);
      return 'perspective=' + ['x0', 'y0', 'x1', 'y1', 'x2', 'y2', 'x3', 'y3'].map((k) => k + "='" + e[k] + "'").join(':') +
        ':interpolation=cubic:eval=frame' +
        // 1.95.25: only while a zoom is on (it worked on every frame of the
        // edit - one 3-second zoom made a whole export 3x slower)
        ":enable='" + inAny('t', c.map((o) => [r3(Math.max(0, o.start - 0.05)), r3(ovEnd(o) + 0.05)])) + "'";
    }).join(',');
  }

  // ── ✨ Make it pro, the thinking (1.95.27) ────────────────────────────────
  // Where the face is (from the face finder's answers, 0-1 of the file's
  // picture): around [a, b] file seconds, else all over the file. { cx, cy, fh }
  function faceNear(list, a, b) {
    const all = (list || []).filter((f) => Array.isArray(f) && f.length > 4);
    if (!all.length) return null;
    const med = (v) => { const s = v.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
    const near = a == null ? [] : all.filter((f) => f[0] >= a - 2 && f[0] <= b + 2);
    const use = near.length ? near : all;
    return { cx: med(use.map((f) => f[1])), cy: med(use.map((f) => f[2])), fh: med(use.map((f) => f[4])) };
  }
  // ... on the canvas (0-1), through the crop, turn, flip, size, place and
  // framing of the clip; a little above the middle of the face = the eyes
  function faceOn(m, c, W, H, s, f) {
    if (!f) return null;
    let x = f.cx, y = f.cy - 0.08 * f.fh;
    if (picOn(c)) {
      const rot = rotOf(c), k = cropOf(c);
      const p = cropToView({ l: x, t: y, r: 1 - x, b: 1 - y }, rot, !!c.flipH, !!c.flipV), v = cropToView(k, rot, !!c.flipH, !!c.flipV);
      x = (p.l - v.l) / Math.max(0.01, 1 - v.l - v.r); y = (p.t - v.t) / Math.max(0.01, 1 - v.t - v.b);
    }
    const q = rfPlace(m, c, W, H, s);
    const r = { fx: (q.x + x * q.sw) / W, fy: (q.y + y * q.sh) / H };
    return r.fx < 0 || r.fx > 1 || r.fy < 0 || r.fy > 1 ? null : { fx: r3(Math.max(0.15, Math.min(0.85, r.fx))), fy: r3(Math.max(0.15, Math.min(0.85, r.fy))) };
  }
  // 1.95.33: captions off the speaker's mouth. Where the bottom edge of the
  // caption goes (0-1 of the height), or null: the style's own place is fine.
  // One height for the whole video - a caption that wanders is worse. Only
  // ever lower, and never under the buttons of TikTok / Reels.
  function captionY(clips, media, W, H, zm) {
    const tall = H > W, own = tall ? 0.76 : 0.9, low = tall ? 0.82 : 0.95, band = tall ? 0.075 : 0.1;
    const top = [], bot = [], zbot = [], head = [];
    let seen = 0, all = 0;
    layout(clips || []).forEach((c0) => {
      const c = picClip(c0, media), m = media && media[c.m];
      if (!m || !m.video || m.image) return;
      all += c0.e - c0.s;
      const any = m.faces && m.faces.list && m.faces.list.length ? m.faces.list : (m.lk && m.lk.f) || [];
      const near = any.filter((f) => f.length > 4 && f[0] >= c.in - 1 && f[0] <= c.out + 1);
      const use = near.length ? near : any.some((f) => f[0] >= c.in && f[0] <= c.out) ? [] : any.filter((f) => f.length > 4);
      let hit = 0;
      use.forEach((f) => {
        const at = (k) => faceOn(m, c, W, H, f[0] >= c.in && f[0] <= c.out ? f[0] : c.in, { cx: f[1], cy: f[2] + (k + 0.08) * f[4], fh: f[4] });
        const a = at(0.17), b = at(0.34), hd = at(-0.55);
        if (!a || !b) return;
        hit++;
        // (a clip counts as much as it lasts)
        const n = Math.max(1, Math.min(20, Math.round((c0.e - c0.s) / use.length)));
        for (let i = 0; i < n; i++) { top.push(a.fy); bot.push(b.fy); if (hd) head.push(hd.fy); }
        // 1.95.37: a zoom makes the face bigger - where the mouth is then
        (zm || []).forEach((o) => {
          const q = zoomOf(o), t = q.s + Math.min(q.d - 0.01, q.din + 0.05);
          if (q.d <= 0 || t < c0.s || t >= c0.e) return;
          const r = zoomRect(zm, t, W, H);
          if (r.z > 1.01) zbot.push((b.fy * H - r.y) / r.h);
        });
      });
      if (hit) seen += c0.e - c0.s;
    });
    if (!top.length || seen < all * 0.4) return null;
    const at = (v, q) => v.sort((x, y) => x - y)[Math.min(v.length - 1, Math.floor(v.length * q))];
    const mt = at(top, 0.4), mb = Math.max(at(bot, 0.6), zbot.length ? at(zbot, 0.6) : 0);
    if (mb <= own - band + 0.01 || mt >= own) return null;           // the mouth is well above it, or under it
    // 1.95.38: a face that fills the tall frame (a wide video reframed for
    // TikTok): the mouth is below the lowest safe place - over the head then
    // 1.95.46: as soon as the lowest place would touch the lips (it was
    // 0.04 into them: a reframed 15-minute talk had its captions on the chin)
    if (tall && mb > low - band - 0.005 && head.length > top.length * 0.6) {
      const y = Math.min(0.3, at(head, 0.5) - 0.01);
      if (y - band >= 0.1) return r3(y);
    }
    const y = Math.min(low, mb + band + 0.005);
    return y > own + 0.005 && y - band * 0.6 > mt ? r3(y) : null;
  }
  // 1.95.34: a new title off the face. face: { top, bot } of the face on the
  // canvas (0-1); box: { top, bot } of the title where it stands. -> how far
  // to move it (0-1 of the height, + is down), 0 = it is fine there.
  function titleShift(box, face) {
    const gap = 0.025, hh = box.bot - box.top;
    if (!(hh > 0) || box.bot < face.top - gap || box.top > face.bot + gap) return 0;
    const below = face.bot + gap, above = face.top - gap - hh - 0.2 * (face.bot - face.top);      // (and the hair)
    // under the chin when it stays off the buttons, else over the head, else as low as it may go
    if (below + hh <= 0.8) return r3(below - box.top);
    if (above >= 0.06 || face.top - gap - hh >= 0.06) return r3(Math.max(0.06, above) - box.top);
    return r3(Math.max(0, 0.86 - hh - box.top));
  }
  // Hide the jumps: where a pause was cut out the picture jumps. As editors
  // do, every second piece is a little closer, so a jump looks like a second
  // camera. Only in one file going on (a short hop forward), never over a
  // transition, a ramp, another camera, or a size the editor chose. A piece
  // too short to be seen keeps the size before it. faceOf(clip) -> { fx, fy }
  // or null. -> { clips, n (jumps hidden), at: [edit seconds] }
  const HIDE_BY = 1.12;
  function hideJumps(clips, media, faceOf) {
    const L = layout(clips);
    const plain = (c) => media[c.m] && media[c.m].video && !media[c.m].image && !c.cam && !c.ramp && !c.tr && (c.fit == null || c.fit === 'cover') && (!c.scale || Number(c.scale) === 1) && !Number(c.x) && !Number(c.y);
    let close = false, n = 0;
    const at = [];
    const out = clips.map((c, i) => {
      const a = clips[i - 1];
      const hop = a ? c.in - a.out : 0;
      if (!a || a.m !== c.m || !plain(c) || !(i === 1 || plain(a)) || hop < -0.02 || hop > 20) { close = false; return c; }
      if (hop > 0.1 && clipLen(c) >= 0.7) { close = !close; n++; at.push(L[i].s); }
      if (!close) return c;
      const f = (!rfOn(c) && faceOf && faceOf(c)) || { fx: 0.5, fy: 0.5 };
      // bigger about the face: the face stays where it was
      return Object.assign({}, c, { scale: HIDE_BY, x: r3((0.5 - f.fx) * (HIDE_BY - 1)), y: r3((0.5 - f.fy) * (HIDE_BY - 1)) });
    });
    return { clips: out, n, at };
  }
  // The zooms of a good edit: one on every important word - strong on a ★,
  // gentle on a number - that lasts as long as the sentence, and a slow one
  // where the picture would stand still for long. Never one on another.
  // moments: [{ t, end, star }], busy: [[from, to]] (zooms there already),
  // still: [edit seconds where the picture changes anyway]
  function planZooms(moments, totalLen, busy, still) {
    const out = [], taken = (busy || []).slice();
    const free = (a, b) => a >= 0 && b <= totalLen + 1e-6 && !taken.some((q) => a < q[1] + 0.4 && b > q[0] - 0.4);
    const add = (a, len, style, amt) => { a = r3(a); len = r3(len); out.push({ start: a, len, style, amt }); taken.push([a, a + len]); };
    (moments || []).slice().sort((x, y) => x.t - y.t).forEach((q) => {
      let len = Math.max(1.1, Math.min(2.8, (Number(q.end) || 0) - q.t + 0.2));
      len = Math.min(len, totalLen - q.t);
      if (len < 0.6 || !free(q.t, q.t + len)) return;
      add(q.t, len, q.star ? 'punch' : 'push', q.star ? 1.22 : 1.15);
    });
    const pts = [0, totalLen].concat(still || []);
    taken.forEach((q) => { pts.push(q[0]); pts.push(q[1]); });
    pts.sort((x, y) => x - y);
    for (let i = 1; i < pts.length; i++) {
      for (let a = pts[i - 1] + 3; pts[i] - a > 5; a += 9) if (free(a, a + 4)) add(a, 4, 'creep', 1.1);
    }
    return out.sort((x, y) => x.start - y.start);
  }
  // Put a picture right: dark, flat, too bright, too yellow or too blue - from
  // what the face finder measured (pic). A picture that is fine: null. The
  // whole picture is measured, never the face: a dark skin is not a dark video.
  // 1.95.32: levels and gamma (not a plain exposure, that came out harsh), and
  // a colour cast only when the light AND the skin say so - a red wall is not
  // a red light. pic: { p1, p50, p99, sg: [r/g, b/g] (the light), sk: [how
  // light, r/g, b/g] (the skin; missing: no face) }
  // -> { col: { fix }, what: ['dark' | 'bright' | 'flat' | 'face' | 'yellow' | 'blue' | 'green'] }
  function fixColour(pic) {
    if (!pic || !(pic.p99 > 0.02)) return null;
    const what = [], cl = (v, a, b) => Math.max(a, Math.min(b, v)), sk = pic.sk || null;
    const pro0 = {};
    let lo = 0, hi = 1, loT = 0, hiT = 1, g = 1;
    const p1 = pic.p1, p50 = pic.p50, p99 = pic.p99;
    const mid = () => cl((p50 - lo) / (hi - lo) * (hiT - loT) + loT, 0.02, 0.98);
    // a dark design (a black background, bright letters) or a lamp in the
    // night is meant that way; a face lost in the dark is not
    if ((p50 < 0.28 && p50 > 0.05 && p99 < 0.62) || (sk && sk[0] < 0.14 && p50 < 0.2 && p99 < 0.5)) {
      hi = cl(p99 / 0.9, 0.45, 1);
      g = cl(Math.log(0.38) / Math.log(mid()), 0.52, 1);
      pro0.vib = -0.18;                     // lifted shadows look too colourful
      what.push('dark');
    } else if (p50 > 0.74 && p1 > 0.12) {
      lo = p1 * 0.85; loT = 0.03; hiT = 0.98;
      g = cl(Math.log(0.64) / Math.log(mid()), 1, 1.6);
      what.push('bright');
    } else if (p1 > 0.12 && p99 - p1 < 0.6) {
      lo = p1 * 0.85; loT = 0.03; hi = cl(p99 / 0.92, 0.5, 1);
      g = cl(Math.log(cl(mid(), 0.36, 0.6)) / Math.log(mid()), 0.75, 1.25);
      what.push('flat');
    }
    // the sun behind: the picture is light, the face is not
    if (!what.length && sk && sk[0] < 0.22 && p50 > 0.27) {
      g = cl(Math.log(Math.max(0.26, sk[0] * 1.6)) / Math.log(Math.max(0.03, sk[0])), 0.62, 0.95);
      hi = cl(p99 / 0.95, 0.8, 1);
      what.push('face');
    }
    const pro = pro0, curves = {};
    if (what.length) {
      const pts = [];
      for (let k = 0; k <= 10; k++) {
        const x = k / 10;
        // (the last fifth bends over softly, so bright parts are not burnt)
        let y = Math.pow(cl((x - lo) / (hi - lo), 0, 2), g) * (hiT - loT) + loT;
        if (y > 0.8) y = 0.8 + 0.2 * (1 - Math.exp(-(y - 0.8) / 0.2));
        pts.push([x, r3(cl(y, 0, 1))]);
      }
      const z = pts[10][1];
      if (z < 0.97) pts.forEach((q) => { q[1] = r3(q[1] + (0.97 - z) * q[0] * q[0] * q[0]); });
      curves.m = pts;
    }
    // the colour of the light
    const sg = pic.sg;
    if (sg) {
      const face = !!sk && sk[0] > 0.08;
      let gain = null;
      if (face ? sg[1] < 0.84 && sk[2] < 0.8 && sk[1] < 2.2 : sg[1] < 0.62 && pic.neu >= 0.1) {
        const green = sg[0] < 1.0 && face && sk[1] < 1.3;
        const b = Math.pow(0.95 / sg[1], face ? 0.75 : 0.45);
        gain = green ? [Math.pow(1.05 / sg[0], 0.75), 1, b] : [1, 1, b];
        what.push(green ? 'green' : 'yellow');
      } else if (face ? sg[1] > 1.08 && sk[2] > 0.92 && (sg[0] < 0.96 || sk[2] > 1.12) : sg[1] > 1.25 && sg[0] < 0.9 && pic.neu >= 0.1) {
        gain = [Math.min(1.35, Math.pow(sg[0] < 1.05 ? 1.05 / sg[0] : 1, face ? 0.75 : 0.45)), 1, Math.pow(0.98 / sg[1], face ? 0.75 : 0.45)];
        what.push('blue');
      }
      if (gain) {
        const y = 0.2126 * gain[0] + 0.7152 * gain[1] + 0.0722 * gain[2];
        ['r', 'g', 'b'].forEach((k, i) => { const q = cl(gain[i] / y, 0.6, 1.6); curves[k] = q > 1 ? [[0, 0], [r3(0.7 / q), r3(0.685)], [1, 1]] : [[0, 0], [0.7, r3(0.7 * q)], [1, r3(0.4 * q + 0.6 * Math.max(q, 0.94))]]; });
      }
    }
    if (!what.length) return null;
    if (Object.keys(curves).length) pro.curves = curves;
    return { col: { fix: { pro } }, what };
  }

  // 1.95.43: two phones, one look. R = what amh_faces.py saw in the main
  // file, Rcol = the fix it gets (or null), F = another file with the same
  // kind of shot (a face in both). -> a fix that brings F's light (its dark,
  // middle and bright parts) and the colour of its skin to R's as R will look
  // after its own fix - or null when they already look alike. Only for faces:
  // B-roll (another place) keeps its own look.
  function matchColour(R, Rcol, F) {
    if (!R || !F || !R.sk || !F.sk || !(R.p99 > 0.05) || !(F.p99 > 0.05) || R.sk[0] < 0.08 || F.sk[0] < 0.08) return null;
    const cl = (v, a, b) => Math.max(a, Math.min(b, v));
    const fR = Rcol ? gradeFn(Rcol) : (r, g, b) => [r, g, b];
    const lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    const skin = (s) => { const g = s[0] / (0.2126 * s[1] + 0.7152 + 0.0722 * s[2]); return [s[1] * g, g, s[2] * g]; };
    const grey = (v) => lum(fR(v, v, v));
    const T = { p1: grey(R.p1), p50: grey(R.p50), p99: grey(R.p99) };
    const ts = fR.apply(null, skin(R.sk)), trg = ts[0] / Math.max(1e-3, ts[1]), tbg = ts[2] / Math.max(1e-3, ts[1]);
    const far = Math.abs(T.p50 - F.p50) > 0.05 || Math.abs(T.p99 - F.p99) > 0.07 || Math.abs(Math.log(trg / F.sk[1])) > 0.06 || Math.abs(Math.log(tbg / F.sk[2])) > 0.06;
    if (!far) return null;
    // the light: F's dark / middle / bright parts land where R's are
    const a = [[0, 0]];
    // (and the face: where people look first)
    [[F.p1, T.p1], [F.p50, T.p50], [F.sk[0], lum(ts)], [F.p99, T.p99]].sort((p, q) => p[0] - q[0]).forEach(([x, y]) => {
      const L = a[a.length - 1];
      if (x > L[0] + 0.03) a.push([x, cl(y, L[1] + 0.01, L[1] + (x - L[0]) * 2.5)]);
    });
    const E2 = a[a.length - 1];
    a.push([1, cl(E2[1] + (1 - E2[0]) * 1.2, E2[1] + 0.02, 1)]);
    const at = (x) => { for (let i = 1; i < a.length; i++) if (x <= a[i][0]) return a[i - 1][1] + (a[i][1] - a[i - 1][1]) * (x - a[i - 1][0]) / (a[i][0] - a[i - 1][0]); return a[a.length - 1][1]; };
    const curves = { m: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1].map((x) => [x, r3(cl(at(x), 0, 1))]) };
    // the colour: the skin's red and blue against its green, as R's - checked
    // through the grade itself (the light's curve moves the colour too) and
    // put right in a few small steps
    const sF = skin(F.sk);
    // and what should be grey (the walls): a colourist weighs both - the skin
    // alone left the room too red, the room alone the face
    const px = (L, rg, bg) => { const g = L / (0.2126 * rg + 0.7152 + 0.0722 * bg); return [rg * g, g, bg * g]; };
    const neu = R.neu >= 0.1 && F.neu >= 0.1 && R.rg > 0 && F.rg > 0;
    const tn = neu ? fR.apply(null, px(R.p50, R.rg, R.bg)) : null, nF = neu ? px(F.p50, F.rg, F.bg) : null;
    let kr = 1, kb = 1, col = null;
    for (let i = 0; i < 4; i++) {
      const y = 0.2126 * kr + 0.7152 + 0.0722 * kb;
      ['r', 'g', 'b'].forEach((k) => { delete curves[k]; });
      [['r', kr / y], ['g', 1 / y], ['b', kb / y]].forEach(([k, q]) => {
        q = cl(q, 0.6, 1.6);
        if (Math.abs(q - 1) > 0.01) curves[k] = q > 1 ? [[0, 0], [r3(0.7 / q), 0.7], [1, 1]] : [[0, 0], [0.7, r3(0.7 * q)], [1, r3(0.4 * q + 0.6 * Math.max(q, 0.94))]];
      });
      col = { fix: { pro: { curves: JSON.parse(JSON.stringify(curves)) } } };
      const fn = gradeFn(col), o = fn.apply(null, sF), g = Math.max(1e-3, o[1]);
      let er = trg / (o[0] / g), eb = tbg / (o[2] / g);
      if (neu) {
        const n = fn.apply(null, nF), gn = Math.max(1e-3, n[1]);
        er = Math.sqrt(er * (tn[0] / tn[1]) / (n[0] / gn)); eb = Math.sqrt(eb * (tn[2] / tn[1]) / (n[2] / gn));
      }
      kr = cl(kr * er, 0.75, 1.33); kb = cl(kb * eb, 0.75, 1.33);
    }
    return { col, what: ['match'] };
  }
  // 🎚 the export's view of the tracks (1.68): hidden / muted tracks are left
  // out, picture tracks go bottom to top (a higher track covers a lower one)
  function trackedState(st) {
    const trk = (st && st.trk) || {};
    const row = (it) => Math.max(0, Math.floor(Number(it && it.row) || 0));
    const off = (kind, it) => { const t = (trk[kind] || [])[row(it)] || {}; return !!(t.hide || t.mute); };
    return Object.assign({}, st, {
      ovl: (st.ovl || []).filter((o) => !off('ov', o)).map((o, i) => [o, i]).sort((a, b) => row(a[0]) - row(b[0]) || a[1] - b[1]).map((x) => x[0]),
      txt: (st.txt || []).filter((t) => !off('tx', t)),
      mus: (st.mus || []).filter((o) => !off('au', o)),
    });
  }
  // ── many cuts (1.95.24) ──────────────────────────────────────────────────
  // One little chain of filters for every clip is fine for ten clips; with
  // hundreds (✂ Clean up on a long talk, two cameras) ffmpeg spends its time
  // going through thousands of filters: a 30-minute edit with 360 cuts
  // exported at 0.04x - half a day. Here every file is read ONCE, the wanted
  // frames are picked by their number and put at their place in the edit - the
  // graph stays as small with a thousand cuts as with two. A "lane" = the
  // clips of one file that look alike, in the file's own order. Whole frames
  // and milliseconds, counted from the start of the edit: nothing drifts.
  const MANY = 12;
  // 'is n in one of these [from, to] stretches', quick also with hundreds:
  // term(i) multiplied in (or 1); asked only inside its group's stretch
  // 1.95.44: a + b + c ... for ffmpeg. Its formula reader goes one step deeper
  // for every + and gives up near 100 ("Missing ')'" / "Cannot allocate
  // memory"): a 24-minute talk with 96 face zooms could not be exported. In
  // groups of 32 in brackets the depth stays small for any number of parts.
  function sumX(terms) {
    const t = (terms || []).filter((x) => x !== '' && x != null).map(String);
    if (t.length <= 32) return t.join('+');
    const g = [];
    for (let i = 0; i < t.length; i += 32) g.push('(' + t.slice(i, i + 32).join('+') + ')');
    return sumX(g);
  }
  function inAny(v, list, term) {
    const G = 24, out = [];
    for (let i = 0; i < list.length; i += G) {
      const part = list.slice(i, i + G);
      const sum = part.map((w, j) => 'between(' + v + ',' + w[0] + ',' + w[1] + ')' + (term ? '*(' + term(i + j) + ')' : '')).join('+');
      out.push(list.length <= G ? sum : 'if(between(' + v + ',' + Math.min.apply(null, part.map((w) => w[0])) + ',' + Math.max.apply(null, part.map((w) => w[1])) + '),' + sum + ',0)');
    }
    return sumX(out);
  }
  // picked frame number N -> its place: N + how far its piece moved
  function placeExpr(segs) {
    let cum = 0, last = null, e = '';
    const G = 24, steps = [], terms = [];
    segs.forEach((g) => { const off = g.to - cum; if (last === null) e = 'N+' + off; else if (off !== last) steps.push([cum, off - last]); last = off; cum += g.n; });
    for (let i = 0; i < steps.length; i += G) {
      const part = steps.slice(i, i + G), all = part.reduce((x, q) => x + q[1], 0), z = part[part.length - 1][0];
      const sum = part.map((q) => 'gte(N,' + q[0] + ')*' + q[1]).join('+');
      terms.push(steps.length <= G ? sum : 'if(gte(N,' + z + '),' + all + ',if(gte(N,' + part[0][0] + '),' + sum + ',0))');
    }
    return '(' + sumX([e].concat(terms)).replace(/[+]-/g, '-') + ')';
  }
  // clips -> lanes: same key, going forward in the file
  function lanesOf(list, key) {
    const out = [];
    list.forEach((g) => {
      const k = key(g);
      let q = null;
      for (let i = out.length - 1; i >= 0; i--) if (out[i].key === k && out[i].end <= g.from && out[i].till <= g.to) { q = out[i]; break; }
      if (!q) { q = { key: k, segs: [], end: -Infinity, till: 0 }; out.push(q); }
      q.segs.push(g); q.end = g.from + g.n; q.till = g.to + g.n;
    });
    return out;
  }
  // one unbroken run of clips (no transition inside), the edit's frames
  // [Rs, Re) -> [vname]. A clip's own frame 0 is at round(c.s * fps).
  function runGraph(parts, list, Rs, Re, media, W, H, fps, tag, vname) {
    const vs = [];
    const total = Re - Rs;
    list.forEach((c, i) => {
      const k = sp(c), f0 = Math.round(c.s * fps);
      const a = i ? Math.max(Rs, f0) : Rs, b = i === list.length - 1 ? Re : Math.min(Re, Math.round(c.e * fps));
      if (b <= a) return;
      const pc = picClip(c, media), vm = media[pc.m] || {};
      if (!vm.video) return;
      const skip = Math.floor((vm.ss || 0) / k * fps);               // the file is opened that far in
      const end = vm.dur == null ? Infinity : Math.max(1, Math.round(vm.dur / k * fps));
      vs.push({ c, pc, vm, k, skip, to: a - Rs, n: b - a, hold: (f0 - Rs) / fps, from: Math.max(-90, Math.min(end + 60 - (b - a), Math.round(pc.in / k * fps) + a - f0)) - skip });
    });
    const len = total / fps;
    // the picture
    const L2 = lanesOf(vs, (g) => {
      const p = placement(g.vm, g.pc, W, H), face = rfOn(g.c) && g.c.rf.mode === 'face' && g.c.rfk && g.c.rfk.length > 1;
      const x = rfOn(g.c) ? rfPlace(g.vm, g.pc, W, H, g.pc.in) : p;
      return [g.vm.idx, g.k, p.sw, p.sh, face ? 'face' : x.x + ':' + x.y, g.c.fit === 'blur', picFilter(g.vm, g.pc), colorFilter(g.c.col)].join('|');
    });
    parts.push('color=c=black:s=' + W + 'x' + H + ':r=' + fps + ':d=' + len.toFixed(5) + ',format=yuv420p[' + tag + 'b]');
    let base = tag + 'b', no = 0;
    // a file's frames, picked and put at their place in the edit
    const pick = (segs) => {
      const g0 = segs[0], k = g0.k, first = Math.min.apply(null, segs.map((g) => g.from)), pad = first < 0 ? -first : 0;
      const nums = segs.map((g) => [g.from + pad, g.from + pad + g.n - 1]);
      return '[' + g0.vm.idx + ':v]' + (g0.vm.ss ? 'setpts=(PTS+' + g0.vm.ss + '/TB)' + (k === 1 ? '' : '/' + r3(k)) + ',' : k === 1 ? '' : 'setpts=PTS/' + r3(k) + ',') + 'fps=' + fps + ':start_time=' + (g0.skip ? (g0.skip / fps).toFixed(6) : 0) + ',tpad=' + (pad ? 'start_mode=clone:start=' + pad + ':' : '') + 'stop_mode=clone:stop_duration=3,trim=end_frame=' + (nums[nums.length - 1][1] + 1) +
        ",select='" + inAny('n', nums) + "',setpts='" + placeExpr(segs) + '/' + fps + "/TB'" + picFilter(g0.vm, g0.pc);
    };
    // 1.95.45: lanes of the same file at the same speed (the "hide the jump"
    // punch-ins of Clean up) are read ONCE and split: two picks of one file
    // made ffmpeg keep up to half a minute of frames while one lane waited for
    // its next shot - 6 GB of memory for a 24-minute talk
    const feed = {}, same = {};
    L2.forEach((ln, li) => { const g = ln.segs[0], sk = [g.vm.idx, g.k, g.skip, picFilter(g.vm, g.pc)].join('|'); (same[sk] = same[sk] || []).push(li); });
    Object.keys(same).forEach((sk) => {
      const ids = same[sk];
      if (ids.length < 2) return;
      const all = [].concat.apply([], ids.map((li) => L2[li].segs)).sort((a, b) => a.to - b.to);
      if (!all.every((g, i) => !i || all[i - 1].from + all[i - 1].n <= g.from)) return;      // not forward in the file: each on its own
      const t = tag + 'u' + ids[0];
      parts.push(pick(all) + ',split=' + ids.length + ids.map((li, j) => '[' + t + 's' + j + ']').join(''));
      ids.forEach((li, j) => { feed[li] = '[' + t + 's' + j + ']null'; });
    });
    L2.forEach((ln, li) => {
      const g0 = ln.segs[0], k = g0.k;
      const on = ln.segs.reduce((x, g) => x + g.n, 0) === total ? '' : ":enable='" + inAny('n', ln.segs.map((g) => [g.to, g.to + g.n - 1])) + "'";
      const p = placement(g0.vm, g0.pc, W, H), t = tag + 'l' + li;
      const src = feed[li] || pick(ln.segs);
      const lay = (what, x, y) => { const nx = tag + 'o' + (no++); parts.push('[' + base + '][' + what + ']overlay=' + x + ':' + y + on + ':eof_action=pass[' + nx + ']'); base = nx; };
      let x = p.x, y = p.y;
      if (ln.key.split('|')[4] === 'face') {
        const ex = ln.segs.map((g) => rfExpr(g.vm, g.pc, W, H, g.pc.in, g.hold, k));
        const at = ln.segs.map((g) => [g.to, g.to + g.n - 1]);
        x = "'" + inAny('n', at, (i) => ex[i].x) + "'"; y = "'" + inAny('n', at, (i) => ex[i].y) + "'";
      } else if (rfOn(g0.c)) { const r = rfPlace(g0.vm, g0.pc, W, H, g0.pc.in); x = r.x; y = r.y; }
      if (g0.c.fit === 'blur') {
        const bw = evenN(W / 8), bh = evenN(H / 8);
        parts.push(src + colorFilter(g0.c.col) + ',split=2[' + t + 'a][' + t + 'b]');
        parts.push('[' + t + 'a]scale=' + p.sw + ':' + p.sh + ',setsar=1[' + t + ']');
        parts.push('[' + t + 'b]scale=' + bw + ':' + bh + ':force_original_aspect_ratio=increase,crop=' + bw + ':' + bh + ',boxblur=6:2,scale=' + W + ':' + H + ',setsar=1,eq=brightness=-0.06[' + t + 'c]');
        lay(t + 'c', 0, 0);
      } else parts.push(src + ',scale=' + p.sw + ':' + p.sh + ',setsar=1' + colorFilter(g0.c.col) + '[' + t + ']');
      lay(t, x, y);
    });
    parts.push('[' + base + ']format=yuv420p[' + vname + ']');
  }
  // the sound of many clips: 1 ms pieces, picked and placed the same way, with
  // the same 10 ms fades at the cuts as a short edit has; a transition = the
  // two sounds over each other, one fading out as the other fades in
  function manySound(parts, L, pf, media, fps, frames, aname) {
    const as = [], ms = (f) => Math.round(f * 1000 / fps);
    L.forEach((c, i) => {
      const m = media[c.m] || {};
      if (!m.audio) return;
      const k = sp(c), f0 = Math.round(c.s * fps), p = pf[i] || 0, q = pf[i + 1] || 0;
      const vol = c.volume == null ? 1 : Number(c.volume);
      const A = ms(f0 - p), B = ms(Math.round(c.e * fps) + q), from = Math.round(c.in / k * 1000) - (ms(f0) - A);
      const z = as[as.length - 1], o = i ? L[i - 1] : null;
      if (z && o && !p && o.m === c.m && Math.abs(o.out - c.in) < 1e-3 && z.k === k && z.vol === vol && z.to + z.n === A && !z.xo) { z.n += B - A; z.b = B; z.xo = ms(2 * q); return; }
      const cut = from < 0 ? -from : 0;                      // before the file's start (a transition there): silence
      if (vol > 0 && B - A > cut) as.push({ m, k, vol, a: A, b: B, xi: ms(2 * p), xo: ms(2 * q), to: A + cut, n: B - A - cut, from: from + cut });
    });
    const len = frames / fps;
    const L3 = lanesOf(as, (g) => g.m.idx + '|' + g.k);
    const outs = L3.map((ln, li) => {
      const g0 = ln.segs[0], tempo = atempo(g0.k), z = ln.segs[ln.segs.length - 1];
      const win = ln.segs.map((g) => [r3(g.to / 1000 - 0.0005), r3((g.to + g.n) / 1000 - 0.0005)]);
      const t = 'ms' + li;
      parts.push('[' + voiceIdx(g0.m) + ':a]aresample=48000:async=1:min_hard_comp=0.01:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo' + (tempo.length ? ',' + tempo.join(',') : '') + ',apad=pad_dur=3,asetnsamples=n=48,atrim=end_sample=' + ((z.from + z.n) * 48) +
        ",aselect='" + inAny('n', ln.segs.map((g) => [g.from, g.from + g.n - 1])) + "',asetpts='" + placeExpr(ln.segs.map((g) => ({ to: g.to * 48, n: g.n * 48 }))) + "/SR/TB',volume=eval=frame:volume='" +
        inAny('t', win, (i) => {
          const g = ln.segs[i], a = g.a / 1000, b = g.b / 1000, f = Math.min(0.01, (g.b - g.a) / 4000).toFixed(4);
          const up = g.xi ? 'sin(PI/2*clip((t-' + r3(a) + ')/' + r3(g.xi / 1000) + ',0,1))' : 'clip((t-' + r3(a) + '+0.0005)/' + f + ',0,1)';
          const dn = g.xo ? 'sin(PI/2*clip((' + r3(b) + '-t)/' + r3(g.xo / 1000) + ',0,1))' : 'clip((' + r3(b) + '-t)/' + f + ',0,1)';
          return (g.vol === 1 ? '' : g.vol + '*') + up + '*' + dn;
        }) + "',asetnsamples=n=1024:p=0,aresample=48000:async=1:first_pts=0[" + t + ']');
      return '[' + t + ']';
    });
    const fin = 'apad=whole_dur=' + len.toFixed(5) + ',atrim=duration=' + len.toFixed(5) + '[' + aname + ']';
    if (!outs.length) parts.push('anullsrc=r=48000:cl=stereo,atrim=duration=' + len.toFixed(5) + '[' + aname + ']');
    else if (outs.length === 1) parts.push(outs[0] + fin);
    else parts.push(outs.join('') + 'amix=inputs=' + outs.length + ':duration=longest:normalize=0,' + fin);
  }
  // ── heavy edits in sections (1.95.26) ────────────────────────────────────
  // Dozens of B-rolls, photos or transitions in one ffmpeg graph: 60 photos
  // took 6 GB of memory, 60 B-rolls never started. Such an edit is exported
  // section by section (each with only what it shows; every file opened just
  // before that second), the sound in one piece on its own, and all of it put
  // together without encoding again. Frames are counted on the whole edit's
  // clock, so a title, a zoom or a moving photo goes on over a section's edge.
  // -> null (light: one pass) or [[first frame, past the last], ...]
  function exportPlan(clips, ovl, fps, media) {
    const L = layout(clips), FT = Math.round(total(clips) * fps);
    const f = (t) => Math.round(t * fps);
    const trs = [];
    L.forEach((c, i) => { const d = i ? trDur(clips, i) : 0; if (d > 0) { const h = Math.max(1, f(d / 2)); trs.push([f(c.s) - h, f(c.s) + h]); } });
    const ovs = (ovl || []).filter((o) => ovLen(o) > 0 && f(o.start) < FT).map((o) => [f(o.start), Math.min(FT, f(ovEnd(o)))]);
    const look = L.map((c) => { const p = media ? picClip(c, media) : c; return p.m + JSON.stringify([c.col, c.crop, c.scale, c.x, c.y, c.fit, c.rot, c.tilt, c.flipH, c.flipV, c.speed]); });
    const load = (a, b) => {
      const n = (list) => list.reduce((x, w) => x + (w[0] < b && w[1] > a ? 1 : 0), 0);
      const seen = {};
      L.forEach((c, i) => { if (f(c.s) < b && f(c.e) > a) seen[look[i]] = 1; });
      return n(ovs) + 1.5 * n(trs) + Math.max(0, Object.keys(seen).length - 2);
    };
    // 1.95.45: a long edit in sections too, even a light one - they are made
    // a few at a time (one ffmpeg keeps only a part of the processor busy)
    const heavy = load(0, FT) > 8;
    if (!heavy && FT < 150 * fps) return null;
    const at = {};
    L.forEach((c) => { at[f(c.s)] = 1; });
    trs.concat(ovs).forEach((w) => { at[w[0]] = 1; at[w[1]] = 1; });
    for (let t = 10 * fps; t < FT; t += 10 * fps) at[t] = 1;
    const marks = Object.keys(at).map(Number).filter((x) => x > fps && x < FT - fps && !trs.some((w) => x > w[0] && x < w[1])).sort((x, y) => x - y).concat([FT]);
    if (!heavy) {
      // about 100 s each, cut at the closest clip start (or 10-second mark)
      const k = Math.max(2, Math.min(16, Math.round(FT / (100 * fps)))), cuts = [];
      const starts = {};
      L.forEach((c) => { starts[f(c.s)] = 1; });
      for (let j = 1; j < k; j++) {
        const want = FT * j / k;
        let b = null;
        const near = (list) => list.forEach((x) => { if (x < FT && (b === null || Math.abs(x - want) < Math.abs(b - want))) b = x; });
        near(marks.filter((x) => starts[x] && Math.abs(x - want) < 20 * fps));
        if (b === null) near(marks);
        if (b !== null && cuts.indexOf(b) < 0) cuts.push(b);
      }
      const secs = [];
      let a0 = 0;
      cuts.sort((x, y) => x - y).concat([FT]).forEach((b) => { if (b - a0 >= fps || b === FT) { secs.push([a0, b]); a0 = b; } });
      return secs.length > 1 ? secs : null;
    }
    const out = [];
    let a = 0;
    while (a < FT) {
      let best = null;
      for (let i = 0; i < marks.length; i++) {
        const b = marks[i];
        if (b < a + fps && b < FT) continue;
        if (b <= a) continue;
        const w = load(a, b);
        if (best !== null && (w > 3 || b - a > (w <= 2 ? 300 : 60) * fps)) break;
        best = b;
      }
      out.push([a, best]); a = best;
    }
    return out.length > 1 ? out : null;
  }
  // the parts of a graph that lead to one output; its inputs numbered anew
  function onlyFor(parts, want) {
    const io = parts.map((x) => {
      const a = [], z = [];
      let k = 0;
      while (x[k] === '[') { const e = x.indexOf(']', k); a.push(x.slice(k + 1, e)); k = e + 1; }
      let y = x;
      while (y.length > k && y[y.length - 1] === ']') { const b = y.lastIndexOf('['); z.unshift(y.slice(b + 1, -1)); y = y.slice(0, b); }
      return { x, in: a, out: z };
    });
    const by = {};
    io.forEach((q, i) => q.out.forEach((o) => { by[o] = i; }));
    const keep = {}, todo = [want];
    while (todo.length) { const i = by[todo.pop()]; if (i === undefined || keep[i]) continue; keep[i] = 1; io[i].in.forEach((q) => todo.push(q)); }
    const inputs = [];
    const list = io.filter((q, i) => keep[i]).map((q) => {
      let head = '', rest = q.x;
      q.in.forEach((l) => {
        const m = /^([0-9]+):([va])$/.exec(l);
        rest = rest.slice(l.length + 2);
        if (!m) { head += '[' + l + ']'; return; }
        const n = Number(m[1]);
        if (inputs.indexOf(n) < 0) inputs.push(n);
        head += '[' + inputs.indexOf(n) + ':' + m[2] + ']';
      });
      return head + rest;
    });
    // an output nobody in this part uses (a split's other leg) is dropped quietly
    const used = {};
    io.forEach((q, i) => { if (keep[i]) q.in.forEach((l) => { used[l] = 1; }); });
    io.forEach((q, i) => { if (keep[i]) q.out.forEach((o) => { if (o !== want && !used[o]) list.push('[' + o + ']' + (want === 'a' ? 'anullsink' : 'nullsink')); }); });
    return { parts: list, inputs };
  }

  function editGraph(clips, media, fmt, fps, ovl, opts) {
    opts = opts || {};
    fps = fps || 30;
    const { w: W, h: H } = canvasSize(fmt, opts.res);
    const L = layout(clips);
    const parts = [], ins = [];
    const D = L.map((c, i) => trDur(clips, i));            // D[i]: the transition into clip i
    const seg = [];
    // 🎥 cameras (1.95.24): the sound runs on, unbroken, under the shot changes
    // (its own join, one piece per unbroken stretch), and every picture lasts
    // an exact number of frames, so hundreds of shots never drift from the voice
    const multi = !D.some((x) => x > 0) && L.some((c) => c.cam);
    const goesOn = (p, q) => !!p && !!q && p.m === q.m && Math.abs(p.out - q.in) < 1e-3 && sp(p) === sp(q) && (p.volume == null ? 1 : Number(p.volume)) === (q.volume == null ? 1 : Number(q.volume));
    const auds = [];
    const F1all = Math.max(1, Math.round(total(clips) * fps));
    const win = opts.win || null, F0 = win ? win[0] : 0, F1 = win ? win[1] : F1all;
    const many = win || opts.only ? true : opts.many == null ? L.length >= MANY : !!opts.many;
    const pf = D.map((d) => (d > 0 ? Math.max(1, Math.round(d / 2 * fps)) : 0));      // half of each transition, in frames
    const inWin = (o) => !win || (Math.round(o.start * fps) < F1 && Math.round(ovEnd(o) * fps) > F0);
    // a section opens each file just before the first second it needs
    if (win) {
      const need = {}, want = (id, t) => { const x = Math.max(0, Math.floor(t) - 2); need[id] = need[id] == null ? x : Math.min(need[id], x); };
      L.forEach((c, i) => {
        const a = Math.max(F0, Math.round(c.s * fps) - pf[i]), b = Math.min(F1, Math.round(c.e * fps) + (pf[i + 1] || 0));
        const pc = picClip(c, media);
        if (a < b) want(pc.m, pc.in + (a / fps - c.s) * sp(c));
      });
      (ovl || []).filter(inWin).forEach((o) => { if (media[o.m] && !media[o.m].image) want(o.m, o.in); });
      const copy = {};
      Object.keys(media).forEach((id) => { copy[id] = Object.assign({}, media[id], { ss: media[id].image ? 0 : need[id] || 0 }); });
      media = copy;
    }
    if (!many) L.forEach((c, i) => {
      const m = media[c.m] || {};
      const pc = picClip(c, media), vm = media[pc.m] || {};      // 🎥 the picture may be another camera's
      const k = sp(c);
      const len = clipLen(c);
      const nf = Math.max(1, Math.round(c.e * fps) - Math.round(c.s * fps));
      // the media just past the cut, for a transition (edit seconds), and how much of it the file has
      const pre = D[i] / 2, post = (D[i + 1] || 0) / 2;
      const a0 = Math.max(0, c.in - pre * k), b0 = Math.min(m.dur == null ? Infinity : m.dur, c.out + post * k);
      const holdA = r3(pre - (c.in - a0) / k), holdB = r3(post - (b0 - c.out) / k);
      const tin = r3(a0), tout = r3(b0);
      const d = r3(len + pre + post);
      seg.push(d);
      const f = Math.min(0.01, d / 4).toFixed(3);
      if (vm.video) {
        const va0 = Math.max(0, pc.in - pre * k), vb0 = Math.min(vm.dur == null ? Infinity : vm.dur, pc.out + post * k);
        const vin = r3(va0), vout = r3(vb0), hA = r3(pre - (pc.in - va0) / k), hB = r3(post - (vb0 - pc.out) / k);
        const p = placement(vm, pc, W, H);
        const rx = rfOn(c) ? rfExpr(vm, pc, W, H, vin, hA, k) : null;      // 📱 framed (1.63)
        const hold = (hA > 0.001 || hB > 0.001) ? ',tpad=' + [hA > 0.001 ? 'start_mode=clone:start_duration=' + hA : '', hB > 0.001 ? 'stop_mode=clone:stop_duration=' + hB : ''].filter(Boolean).join(':') : '';
        const src = '[' + vm.idx + ':v]trim=start=' + vin + ':end=' + vout + ',setpts=' + (k === 1 ? 'PTS-STARTPTS' : '(PTS-STARTPTS)/' + r3(k)) + ',fps=' + fps + hold + (multi ? ',tpad=stop_mode=clone:stop_duration=0.2,trim=end_frame=' + nf : '') + picFilter(vm, pc);
        if (c.fit === 'blur') {
          // 1.95.12 Blurred back: the same frames, filling the frame, blurred
          // small (fast even from 4K) and scaled back up, behind the whole picture
          const bw = evenN(W / 8), bh = evenN(H / 8);
          parts.push(src + colorFilter(c.col) + ',split=2[sa' + i + '][sb' + i + ']');
          parts.push('[sa' + i + ']scale=' + p.sw + ':' + p.sh + ',setsar=1[s' + i + ']');
          parts.push('[sb' + i + ']scale=' + bw + ':' + bh + ':force_original_aspect_ratio=increase,crop=' + bw + ':' + bh + ',boxblur=6:2,scale=' + W + ':' + H + ',setsar=1,eq=brightness=-0.06[b' + i + ']');
        } else {
          parts.push(src + ',scale=' + p.sw + ':' + p.sh + ',setsar=1' + colorFilter(c.col) + '[s' + i + ']');
          parts.push('color=c=black:s=' + W + 'x' + H + ':r=' + fps + ':d=' + (multi ? r3((nf + 2) / fps) : d) + '[b' + i + ']');
        }
        parts.push('[b' + i + '][s' + i + ']overlay=' + (rx ? "'" + rx.x + "':'" + rx.y + "'" : p.x + ':' + p.y) + ':shortest=1,format=yuv420p[v' + i + ']');
      } else {
        parts.push('color=c=black:s=' + W + 'x' + H + ':r=' + fps + ':d=' + (multi ? (nf / fps).toFixed(5) : d) + ',format=yuv420p[v' + i + ']');
      }
      if (multi) {
        if (!goesOn(L[i - 1], c)) {
          let z = i;
          while (goesOn(L[z], L[z + 1])) z++;
          const al = r3((L[z].out - c.in) / k), af = Math.min(0.01, al / 4).toFixed(3), tempo = atempo(k), na = '[a' + auds.length + ']';
          if (m.audio) parts.push('[' + voiceIdx(m) + ':a]atrim=start=' + r3(c.in) + ':end=' + r3(L[z].out) + ',asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo' + (tempo.length ? ',' + tempo.join(',') : '') +
            ',apad=whole_dur=' + al + ',atrim=duration=' + al + ',volume=' + (c.volume == null ? 1 : Number(c.volume)) + ',afade=t=in:d=' + af + ',afade=t=out:st=' + Math.max(0, al - af).toFixed(3) + ':d=' + af + na);
          else parts.push('anullsrc=r=48000:cl=stereo,atrim=duration=' + al + na);
          auds.push(na);
        }
      } else if (m.audio) {
        const tempo = atempo(k);
        const pads = (holdA > 0.001 ? ',adelay=' + Math.round(holdA * 1000) + ':all=1' : '') + (holdB > 0.001 ? ',apad=pad_dur=' + holdB : '');
        parts.push('[' + voiceIdx(m) + ':a]atrim=start=' + tin + ':end=' + tout + ',asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo' + (tempo.length ? ',' + tempo.join(',') : '') + pads + ',volume=' +
          (c.volume == null ? 1 : Number(c.volume)) + ',afade=t=in:d=' + f + ',afade=t=out:st=' + Math.max(0, d - f).toFixed(3) + ':d=' + f + (pads || tempo.length ? ',atrim=duration=' + d : '') + '[a' + i + ']');
      } else {
        parts.push('anullsrc=r=48000:cl=stereo,atrim=duration=' + d + '[a' + i + ']');
      }
      ins.push('[v' + i + '][a' + i + ']');
    });
    const list = (ovl || []).filter((o) => media[o.m] && o.start < total(clips) && ovLen(o) > 0 && inWin(o));
    const vOut = opts.ass ? 'vx' : 'v';
    const soundOn = (opts.mus || []).some((o) => media[o.m]) || (opts.snd && (opts.snd.clean || LOUD[opts.snd.loud])) || (opts.sfx || []).length > 0 || mixerOn(opts.snd);
    let ovb = null;                       // 🎚 the pictures' own sounds, as one strip (1.87)
    const aOut = soundOn ? 'av' : 'a';
    const vFinal = list.length ? 'vm' : vOut, aEnd = list.length ? 'am' : aOut;
    // 🔍 zooms (1.60): on the main track only, before the overlays and text
    const zm = (opts.zm || []).filter((o) => ovLen(o) > 0 && o.start < total(clips) && inWin(o));
    const vEnd = zm.length ? 'vzm' : vFinal;
    // runs of clips between the transitions
    let J = L.map((c, i) => ({ d: D[i], tr: c.tr }));
    if (many) {
      J = [];
      for (let i = 0; i < L.length;) {
        let z = i + 1;
        while (z < L.length && !(D[z] > 0)) z++;
        const Rs = Math.max(F0, i ? Math.round(L[i].s * fps) - pf[i] : 0), Re = Math.min(F1, z < L.length ? Math.round(L[z].s * fps) + pf[z] : F1all);
        if (Re > Rs) {
          const n = J.length;
          runGraph(parts, L.slice(i, z).filter((c) => Math.round(c.s * fps) < Re && Math.round(c.e * fps) > Rs), Rs, Re, media, W, H, fps, 'r' + n, 'v' + n);
          seg.push((Re - Rs) / fps);
          J.push({ d: n ? 2 * pf[i] / fps : 0, tr: L[i].tr });
        }
        i = z;
      }
      manySound(parts, L, pf, media, fps, F1all, aEnd);
      let cv = 'v0', len = seg[0];
      for (let i = 1; i < J.length; i++) {
        trJoin(parts, cv, 'v' + i, J[i].tr, J[i].d, len, 'jv' + i, W, H, fps, 'x' + i);
        len += seg[i] - J[i].d; cv = 'jv' + i;
      }
      parts.push('[' + cv + ']' + (F0 ? 'setpts=PTS+' + F0 + '/' + fps + '/TB' : 'null') + '[' + vEnd + ']');
    } else if (multi) {
      parts.push(L.map((c, i) => '[v' + i + ']').join('') + (L.length > 1 ? 'concat=n=' + L.length + ':v=1:a=0' : 'null') + '[' + vEnd + ']');
      parts.push(auds.join('') + (auds.length > 1 ? 'concat=n=' + auds.length + ':v=0:a=1' : 'anull') + '[' + aEnd + ']');
    } else if (!D.some((x) => x > 0)) parts.push(ins.join('') + 'concat=n=' + L.length + ':v=1:a=1[' + vEnd + '][' + aEnd + ']');
    else {
      // one cut after the other: a transition (xfade + acrossfade) or a plain join
      let cv = 'v0', ca = 'a0', len = seg[0];
      for (let i = 1; i < J.length; i++) {
        const last = i === J.length - 1;
        const nv = last ? vEnd : 'jv' + i, na = last ? aEnd : 'ja' + i;
        if (J[i].d > 0) {
          trJoin(parts, cv, 'v' + i, J[i].tr, J[i].d, len, nv, W, H, fps, 'x' + i);
          // 1.95.19: constant power (qsin) - as a pro editor's default; the
          // straight (tri) one dipped ~5 dB in the middle of every transition
          parts.push('[' + ca + '][a' + i + ']acrossfade=d=' + J[i].d + ':c1=qsin:c2=qsin[' + na + ']');
          len = r3(len + seg[i] - J[i].d);
        } else {
          // concat gives a 1/1000000 time base; xfade needs both inputs alike -> back to 1/fps
          parts.push('[' + cv + '][' + ca + '][v' + i + '][a' + i + ']concat=n=2:v=1:a=1[jc' + i + '][' + na + ']');
          parts.push('[jc' + i + ']settb=1/' + fps + '[' + nv + ']');
          len = r3(len + seg[i]);
        }
        cv = nv; ca = na;
      }
    }
    if (zm.length) parts.push('[vzm]' + zoomFilter(zm, fps, F0) + '[' + vFinal + ']');
    if (list.length) {
      let base = 'vm';
      const mix = ['[am]'];
      list.forEach((o, k) => {
        const m = media[o.m];
        const p = placement(m, o, W, H);
        const d = Math.min(ovLen(o), total(clips) - o.start);
        const src = m.image ? '[' + m.idx + ':v]trim=duration=' + r3(d) : '[' + m.idx + ':v]trim=start=' + r3(o.in - (m.ss || 0)) + ':end=' + r3(o.in + d - (m.ss || 0));
        const op = o.opacity == null ? 1 : Number(o.opacity);
        const next = k === list.length - 1 ? vOut : 'vo' + k;
        const LK = ovLook(o);
        let px = p.x, py = p.y;
        const moving = moOf(o) && ovBox(o, m, W, H).fit !== 'blur';
        const card = ovCard(o, ovBox(o, m, W, H));
        // 1.95.29: round corners and a shadow - the picture on a card drawn
        // once (its first frame, repeated); starts at 0 s
        const onCard = (ch, o2, out) => {
          const b = ch.box, M = card.sh, bd = b.b, uw = b.w + 2 * (bd + M), uh = b.h + 2 * (bd + M), nf = Math.ceil(d * fps) + 2;
          const sdf = (w, h, r, cx, cy) => {
            const qx = '(abs(X+0.5-' + cx + ')-' + r3(w / 2 - r) + ')', qy = '(abs(Y+0.5-' + cy + ')-' + r3(h / 2 - r) + ')';
            return '(hypot(max(' + qx + ',0),max(' + qy + ',0))+min(max(' + qx + ',' + qy + '),0)-' + r3(r) + ')';
          };
          const once = ",loop=loop=-1:size=1:start=0,setpts=N/" + fps + '/TB,trim=end_frame=' + nf;
          const R = card.r ? card.r + bd : 0, edge = LK.border === 'black' ? 0 : 255;
          parts.push(src + ',setpts=PTS-STARTPTS,fps=' + fps + (ch.inner ? ',' + ch.steps.slice(0, ch.inner).join(',') : '') + ',setsar=1,format=yuva444p[oq' + k + ']');
          parts.push('color=c=black:s=' + b.w + 'x' + b.h + ':r=' + fps + ':d=' + r3(2 / fps) + ",trim=end_frame=1,format=gray,geq=lum='255*clip(0.5-" + sdf(b.w, b.h, card.r, b.w / 2, b.h / 2) + ",0,1)'" + once + '[ok' + k + ']');
          parts.push('[oq' + k + '][ok' + k + ']alphamerge[oe' + k + ']');
          const face = sdf(b.w + 2 * bd, b.h + 2 * bd, R, uw / 2, uh / 2), dark = sdf(b.w + 2 * bd, b.h + 2 * bd, R, uw / 2, uh / 2 + M * 0.3);
          const cover = bd ? 'clip(0.5-' + face + ',0,1)' : '0';
          const A = M ? 'max(' + cover + ',0.5*pow(clip(1-max(0,' + dark + ')/' + r3(M * 0.95) + ',0,1),2))' : cover;
          const col = "'" + edge + '*' + cover + "'";
          parts.push('color=c=black:s=' + uw + 'x' + uh + ':r=' + fps + ':d=' + r3(2 / fps) + ',trim=end_frame=1,format=rgba,geq=r=' + col + ':g=' + col + ':b=' + col + ":a='255*" + A + "'" + once + ',format=yuva444p[od' + k + ']');
          parts.push('[od' + k + '][oe' + k + ']overlay=' + (M + bd) + ':' + (M + bd) + ':format=auto:shortest=1,format=yuva444p' + (ch.steps.slice(ch.inner).filter((x) => !/^pad=|^setsar|^format/.test(x)).map((x) => ',' + x).join('')) + out);
        };
        // the speaker glides into the free half of the picture
        const spk = spkOf(o, H);
        if (spk) {
          const ad = r3(Math.min(LK.ad, d / 2)), y = (spk.y0 - spk.y1) +
            (LK.ain === 'none' ? '' : '*(1-pow(1-clip((t-' + o.start + ')/' + ad + ',0,1),3))') + (LK.aout === 'none' ? '' : '*(1-pow(clip((t-' + r3(o.start + d - ad) + ')/' + ad + ',0,1),3))');
          parts.push('[' + base + ']split[ya' + k + '][yb' + k + ']');
          parts.push('[ya' + k + '][yb' + k + "]overlay=0:'" + y + "':enable='between(t," + o.start + ',' + r3(o.start + d) + ")'[yd" + k + ']');
          base = 'yd' + k;
        }
        if (moving) {
          // 🎬 Start -> End (1.84): the overlay's own look (from 0 s), on a
          // frame-sized transparent canvas, moved per frame, then placed at
          // its start on the edit
          const o2 = Object.assign({}, o, { out: r3(o.in + d), start: 0 });
          const ch = ovChain(o2, m, W, H, fps, k);
          const bx = ch.box.x - ch.box.b - card.sh, by = ch.box.y - ch.box.b - card.sh;
          const cx = ch.box.x + ch.box.w / 2, cy = ch.box.y + ch.box.h / 2;
          if (card.on) onCard(ch, o2, '[om' + k + ']');
          else parts.push(src + ',setpts=PTS-STARTPTS,fps=' + fps + ',' + ch.steps.join(',') + '[om' + k + ']');
          parts.push('color=c=black@0.0:s=' + W + 'x' + H + ':r=' + fps + ':d=' + r3(d) + ',format=yuva444p[oc' + k + ']');
          // a 2 px transparent edge: the move repeats the frame's outer
          // pixels, and a picture touching the edge would smear across
          parts.push('[oc' + k + '][om' + k + ']overlay=' + bx + ':' + by + ':format=auto:shortest=1,format=yuva444p,' +
            'drawbox=x=0:y=0:w=iw:h=ih:t=2:color=black@0.0:replace=1,' +
            moPerspective(o, W, H, fps, d, cx, cy) + ',setpts=PTS+' + o.start + '/TB[o' + k + ']');
          px = 0; py = 0;
        } else if (LK.layout === 'free' && LK.ain === 'none' && LK.aout === 'none' && LK.mot === 'none' && !card.on) {
          parts.push(src + ',setpts=PTS-STARTPTS+' + o.start + '/TB,fps=' + fps + ',scale=' + p.sw + ':' + p.sh + ',setsar=1,format=yuva420p' +
            (op < 1 ? ',colorchannelmixer=aa=' + op : '') + '[o' + k + ']');
        } else {
          // 🎞 B-roll looks (1.61): layout, motion, border, fades; slides in the overlay's x / y
          const o2 = Object.assign({}, o, { out: r3(o.in + d) });
          const ch = ovChain(o2, m, W, H, fps, k);
          const head = src + ',setpts=PTS-STARTPTS+' + o.start + '/TB,fps=' + fps;
          const sx = ovScaleX(LK, o.start, d, r3(Math.min(LK.ad, d / 2)));
          const grow = sx ? ",scale=w='2*trunc(iw*if(isnan(t),1," + sx + ")/2)':h='2*trunc(ih*if(isnan(t),1," + sx + ")/2)':eval=frame" : '';
          if (card.on) onCard(ovChain(Object.assign({}, o2, { start: 0 }), m, W, H, fps, k), o2, ',setpts=PTS+' + o.start + '/TB' + grow + '[o' + k + ']');
          else if (ch.blur) {
            const bw = ch.box.w, bh = ch.box.h;
            parts.push(head + ',split=2[ob' + k + '][of' + k + ']');
            parts.push('[ob' + k + ']scale=' + bw + ':' + bh + ':force_original_aspect_ratio=increase,crop=' + bw + ':' + bh + ',boxblur=24:2[obb' + k + ']');
            parts.push('[of' + k + ']scale=' + bw + ':' + bh + ':force_original_aspect_ratio=decrease:force_divisible_by=2[off' + k + ']');
            parts.push('[obb' + k + '][off' + k + ']overlay=(W-w)/2:(H-h)/2,' + ch.steps.join(',') + grow + '[o' + k + ']');
          } else parts.push(head + ',' + ch.steps.join(',') + grow + '[o' + k + ']');
          const pos = ovPos(o2, ch.box, W, H);
          // it grows about its own middle
          const mid = (n) => (sx ? '+' + n / 2 + '-trunc(' + n + '*' + sx + '/2)' : '');
          px = "'" + pos.x + (card.sh ? '-' + card.sh : '') + mid(ch.box.w + 2 * (ch.box.b + card.sh)) + "'"; py = "'" + pos.y + (card.sh ? '-' + card.sh : '') + mid(ch.box.h + 2 * (ch.box.b + card.sh)) + "'";
        }
        parts.push('[' + base + '][o' + k + ']overlay=' + px + ':' + py + ":enable='between(t," + o.start + ',' + r3(o.start + d) + ")':eof_action=pass" +
          (k === list.length - 1 ? ',format=yuv420p' : '') + '[' + next + ']');
        base = next;
        if (m.audio && !m.image && Number(o.volume) > 0) {
          const ms = Math.round(o.start * 1000);
          parts.push('[' + m.idx + ':a]atrim=start=' + o.in + ':end=' + r3(o.in + d) + ',asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=' +
            Number(o.volume) + ',adelay=' + ms + '|' + ms + '[oa' + k + ']');
          mix.push('[oa' + k + ']');
        }
      });
      if (mix.length > 1 && mixerOn(opts.snd)) {
        ovb = 'ovb';
        parts.push(mix.slice(1).join('') + (mix.length > 2 ? 'amix=inputs=' + (mix.length - 1) + ':duration=longest:normalize=0' : 'anull') + '[ovb]');
        parts.push('[am]anull[' + aOut + ']');
      } else if (mix.length > 1) parts.push(mix.join('') + 'amix=inputs=' + mix.length + ':duration=first:normalize=0[' + aOut + ']');
      else parts.push('[am]anull[' + aOut + ']');
    }
    if (soundOn) soundChain(parts, aOut, total(clips), media, opts.mus, opts.snd || {}, opts.sfx, ovb);
    // opts.ass: one script or several (the text track, then the captions on top)
    if (opts.ass) parts.push('[vx]' + [].concat(opts.ass).map((a) => 'subtitles=' + a + ':fontsdir=fonts').join(',') + ',format=yuv420p[v]');
    if (!opts.only) return { graph: parts.join(';'), w: W, h: H, duration: total(clips) };
    // only the picture (of a section) or only the sound: which of the inputs, opened where
    let want = opts.only;
    if (want === 'v' && F0) { parts.push('[v]setpts=PTS-' + F0 + '/' + fps + '/TB[vz]'); want = 'vz'; }
    const o = onlyFor(parts, want), ss = {};
    Object.keys(media).forEach((id) => { if (media[id].ss && media[id].idx != null) ss[media[id].idx] = media[id].ss; });
    return { graph: o.parts.join(';'), out: want, inputs: o.inputs.map((n) => ({ idx: n, ss: opts.only === 'v' ? ss[n] || 0 : 0 })), w: W, h: H, duration: want === 'a' ? total(clips) : (F1 - F0) / fps };
  }

  // ── ✂️ Send to CapCut (1.95.47): the edit itself, not the raw file ──────
  // The main track's clips as CapCut would hold them: which second of which
  // file, where on the timeline, at what speed and loudness, and where the
  // picture sits in the frame - over time when the face is followed or a
  // zoom runs (CapCut keyframes). kf: [[clip second, sw, sh, x, y], ...] in
  // canvas pixels (the same numbers the preview and the MP4 use).
  function capcutPlan(clips, media, fmt, zm, more) {
    const WH = FORMATS[fmt] || FORMATS['9:16'], W = WH[0], H = WH[1];
    const out = { W, H, segs: [], photos: 0, turned: 0 };
    layout(clips || []).forEach((c0) => {
      const c = picClip(c0, media), m = media && media[c.m];
      if (!m || !m.path) return;
      if (m.image || !m.video) { out.photos++; return; }
      if (rotOf(c) || tiltOf(c) || c.flipH || c.flipV) out.turned++;
      const k = sp(c), len = c0.e - c0.s;
      const at = (t) => {                                   // t: seconds into the clip on the timeline
        const p = rfPlace(m, c, W, H, c.in + t * k);
        const r = zoomRect(zm, c0.s + t, W, H);
        return [r3(t), r3(p.sw * r.z), r3(p.sh * r.z), r3((p.x - r.x) * r.z), r3((p.y - r.y) * r.z)];
      };
      const ts = [0, len];
      if (rfOn(c) && c.rf.mode === 'face' && c.rfk) {
        c.rfk.forEach((q, i) => {
          const b = c.rfk[i + 1];
          [0, 0.25, 0.5, 0.75].forEach((u) => {
            const s = b ? q[0] + (b[0] - q[0]) * u : q[0];
            const t = (s - c.in) / k;
            if (t > 0 && t < len) ts.push(t);
          });
        });
      }
      (zm || []).forEach((o) => {
        const q = zoomOf(o);
        if (q.d <= 0 || q.s >= c0.e || q.s + q.d <= c0.s) return;
        const pts = [0, q.din * 0.25, q.din * 0.5, q.din * 0.75, q.din, q.d - q.dout, q.d - q.dout * 0.75, q.d - q.dout * 0.5, q.d - q.dout * 0.25, q.d - 0.001];
        pts.forEach((x) => { const t = q.s + x - c0.s; if (t > 0 && t < len) ts.push(t); });
        if (q.s > c0.s) ts.push(q.s - c0.s - 0.001);
      });
      const uniq = ts.sort((a, b) => a - b).filter((t, i, a) => !i || t - a[i - 1] > 0.02);
      let kf = uniq.map(at);
      // the same all through: no keyframes, one place
      const same = (a, b) => a.slice(1).every((v, i) => Math.abs(v - b[i + 1]) < 0.5);
      if (kf.every((q) => same(q, kf[0]))) kf = [kf[0]];
      else kf = kf.filter((q, i) => !i || i === kf.length - 1 || !(same(q, kf[i - 1]) && same(q, kf[i + 1])));
      out.segs.push({ m: c.m, path: m.path, w: m.w, h: m.h, audio: m.audio !== false, dur: m.dur,
        in: r3(c.in), out: r3(c.out), at: r3(c0.s), len: r3(len), speed: k,
        volume: c.volume != null ? Math.max(0, Number(c.volume) || 0) : 1, kf });
    });
    if (more) Object.assign(out, sendExtras(more, media, W, H, total(clips || [])), { titles: sendTitles(more.txt, W, H, total(clips || [])) });
    return out;
  }
  // 1.95.49: the pictures on top (B-roll, photos, logos) and the music, for
  // Send to CapCut / DaVinci - each as a clip of its own there, where and as
  // big as in the MP4. more = trackedState(st) (hidden / muted tracks out,
  // bottom to top). ovs: { path, image, w, h, in, at, len, volume, alpha,
  // lane (0 = just above the main track), x, y, sw, sh (px of the frame: the
  // part shown), crop: [l, t, r, b] (0-1 of the picture) }. mus: { path, in,
  // at, len, gain (the MP4's level under the voice), fadeIn, fadeOut }.
  // left: what only the MP4 has (round corners, shadow, movement, blur).
  function sendExtras(more, media, W, H, T) {
    const ovs = [], mus = [], left = {};
    const lanes = [];                                        // [lane] -> [[a, b], ...]
    const laneFor = (a, b, min) => {
      for (let i = min; ; i++) {
        if (!(lanes[i] || []).some((q) => a < q[1] - 1e-3 && b > q[0] + 1e-3)) { (lanes[i] = lanes[i] || []).push([a, b]); return i; }
      }
    };
    let floor = 0;
    (more.ovl || []).forEach((o) => {
      const m = media && media[o.m];
      if (!m || !m.path || !(ovLen(o) > 0) || !(o.start < T)) return;
      const a = r3(o.start), len = r3(Math.min(ovLen(o), T - o.start));
      const box = ovBox(o, m, W, H), L = ovLook(o);
      const mw = m.w || W, mh = m.h || H;
      const one = (bx, fit) => {
        if (fit === 'fill') return { x: bx.x, y: bx.y, sw: bx.w, sh: bx.h, crop: [0, 0, 1, 1] };
        if (fit === 'contain') {
          const k = Math.min(bx.w / mw, bx.h / mh), sw = Math.round(mw * k), sh = Math.round(mh * k);
          return { x: Math.round(bx.x + (bx.w - sw) / 2), y: Math.round(bx.y + (bx.h - sh) / 2), sw, sh, crop: [0, 0, 1, 1] };
        }
        const k = Math.max(bx.w / mw, bx.h / mh), fw = Math.min(1, bx.w / (mw * k)), fh = Math.min(1, bx.h / (mh * k));
        const r4 = (v) => Math.round(v * 1e4) / 1e4;
        return { x: bx.x, y: bx.y, sw: bx.w, sh: bx.h, crop: [r4((1 - fw) / 2), r4((1 - fh) / 2), r4(1 - (1 - fw) / 2), r4(1 - (1 - fh) / 2)] };
      };
      const parts = box.fit === 'blur' ? [one({ x: 0, y: 0, w: W, h: H }, 'cover'), one({ x: 0, y: 0, w: W, h: H }, 'contain')] : [one(box, box.fit)];
      if (box.fit === 'blur') left.blur = 1;
      if (L.layout === 'pip' && (L.shape !== 'square' || L.border !== 'none' || L.shadow)) left.card = 1;
      if ((L.ain && L.ain !== 'none') || (L.aout && L.aout !== 'none')) left.anim = 1;
      if (moOf(o)) left.move = 1;
      let lane = 0;
      parts.forEach((p, i) => {
        lane = laneFor(a, a + len, i ? lane + 1 : floor);
        ovs.push(Object.assign({ m: o.m, path: m.path, image: !!m.image, audio: !m.image && m.audio !== false, w: mw, h: mh, dur: m.dur, in: r3(m.image ? 0 : o.in), at: a, len,
          volume: m.image || i < parts.length - 1 ? 0 : Math.max(0, Number(o.volume) || 0), alpha: o.opacity == null ? 1 : Math.max(0, Math.min(1, Number(o.opacity))), lane }, p));
      });
      floor = 0;
    });
    (more.mus || []).forEach((o) => {
      const m = media && media[o.m];
      if (!m || !m.path || !(ovLen(o) > 0) || !(o.start < T)) return;
      const len = r3(Math.min(ovLen(o), T - o.start));
      mus.push({ m: o.m, path: m.path, dur: m.dur, in: r3(o.in), at: r3(o.start), len,
        gain: Math.round(musV(o, 'volume') * (1 - duckBy(musV(o, 'duck'))) * 1e4) / 1e4,
        fadeIn: Math.min(len / 2, Math.max(0, musV(o, 'fadeIn'))), fadeOut: Math.min(len / 2, Math.max(0, musV(o, 'fadeOut'))) });
    });
    return { ovs, mus, left: Object.keys(left) };
  }
  // 1.95.50: the titles, for Send to CapCut / DaVinci - each LINE an editable
  // text where the MP4 draws it at rest (after its entrance): { text, at, len,
  // cx, cy (px: its middle), em (px: the font's em, as the preview draws it),
  // font (id), bold, color, ow (outline px), oc, bg / bga (a box behind it),
  // moving (it has an entrance / a template's drawing: MP4 only) }. A
  // template's lines come from its own layers (tplLayers, units joined back).
  function sendTitles(txt, W, H, T) {
    const out = [];
    (txt || []).forEach((t) => {
      const at = Number(t.start) || 0, len = Math.min(ovLen(t), T - at);
      if (!(len > 0.05)) return;
      const base = { id: t.id, at: r3(at), len: r3(len) };
      if (!t.tpl) {
        if (!String(t.text || '').trim()) return;
        const preset = TPRESETS[t.preset] ? t.preset : 'plain';
        const fs = textSize(t, H), em = fs * fontInfo(t.font).css, a = textAnchor(t, W, H);
        const font = TFONTS[t.font] ? t.font : 'sans', bold = !TNOBOLD[font];
        const one = (text, size, x, y, color, an) => {
          const w = Math.max.apply(null, String(text).split('\n').map((s) => measureText(s, font, size, bold)));
          const n = String(text).split('\n').length;
          out.push(Object.assign({}, base, { text: String(text).trim(), em: r3(size), font, bold, color: thex(color, '#FFFFFF'),
            cx: Math.round(an === 1 ? x + w / 2 : x), cy: Math.round(an === 1 ? y - n * size * 0.6 : y),
            ow: preset === 'title' ? 5 : preset === 'plain' ? 3 : 0, oc: '#000000',
            bg: preset === 'box' || preset === 'lower' ? '#10120E' : '', bga: 0.7, moving: (t.anim || P0(preset)) !== 'none' }));
        };
        const P0 = (p) => TPRESETS[p].anim;
        if (preset === 'lower') {
          const sub = String(t.sub || '').trim(), subFs = Math.round(fs * 0.62);
          one(t.text, em, a.x, sub ? a.y - Math.round(subFs * 1.5) : a.y, t.color, 1);
          if (sub) one(sub, subFs * fontInfo(t.font).css, a.x, a.y, t.subColor || '#C9D6CF', 1);
        } else one(t.text, em, a.x, a.y, t.color, 5);
        return;
      }
      // a template: its own layers at rest; a "studio" title as whole lines
      // (one with no words is not in the MP4 either)
      if (!String(t.text || '').trim()) return;
      const L = tplLayers(t.tpl === 'studio' ? Object.assign({}, t, { anim: 'none' }) : t, W, H).layers;
      const txtL = L.filter((l) => l.kind === 'text' && String(l.text || '').trim() && !l.slit && (l.a == null || l.a > 0.5));
      // one entry per drawn unit (a glow / gradient band / outline copy of it = the same unit)
      const units = {};
      txtL.forEach((l) => {
        const k = l.text + '@' + Math.round(l.x) + ',' + Math.round(l.y) + ',' + Math.round(l.S);
        const u = units[k] || (units[k] = { text: l.text, x: l.x, y: l.y, S: l.S, font: l.font, bold: l.bold !== false, color: l.color, ob: 0, oc: '#000000', bands: [], on: l.on, off: l.off });
        u.on = Math.min(u.on, l.on); u.off = Math.max(u.off, l.off);
        if (l.clipY) u.bands.push(l.color); else if (!(l.bl > 0)) u.color = l.color;
        if (l.ob > u.ob) { u.ob = l.ob; u.oc = l.oc; }
      });
      const list = Object.keys(units).map((k) => units[k]);
      list.forEach((u) => { if (u.bands.length) u.color = u.bands[Math.floor(u.bands.length / 2)]; });
      // units on one line (same height, size, font, colour) join back, left to right
      const rows = [];
      list.sort((p, q) => p.y - q.y || p.x - q.x).forEach((u) => {
        const r = rows.find((q) => Math.abs(q.y - u.y) < u.S * 0.2 && Math.abs(q.S - u.S) < 1 && q.font === u.font && q.color === u.color);
        if (r) r.u.push(u); else rows.push({ y: u.y, S: u.S, font: u.font, color: u.color, u: [u] });
      });
      const rects = L.filter((l) => l.kind === 'rect' && l.w > 0 && l.h > 0);
      rows.forEach((r) => {
        r.u.sort((p, q) => p.x - q.x);
        let text = '', right = -Infinity, left = Infinity;
        r.u.forEach((u) => {
          const w = measureText(u.text, u.font, u.S, u.bold);
          const l0 = u.x - w / 2;
          if (text && l0 - right > u.S * 0.12) text += ' ';
          text += u.text; left = Math.min(left, l0); right = Math.max(right, u.x + w / 2);
        });
        const cx = (left + right) / 2, f = r.u[0];
        // a box drawn behind this line (box / pill / marker): its colour
        const bx = rects.filter((q) => (q.a == null || q.a >= 0.3) && Math.abs(q.x - cx) <= q.w / 2 && Math.abs(q.y - r.y) <= q.h / 2 && q.h < r.S * 4 && q.w >= (right - left) * 0.8).pop();
        const on = Math.min.apply(null, r.u.map((u) => u.on)), off = Math.min(len, Math.max.apply(null, r.u.map((u) => u.off)));
        if (!(off - on > 0.05)) return;
        out.push(Object.assign({}, base, { at: r3(at + on), len: r3(off - on), text, em: r3(r.S), font: TFONTS[f.font] ? f.font : 'sans', bold: f.bold, color: thex(r.color, '#FFFFFF'),
          cx: Math.round(cx), cy: Math.round(r.y), ow: Math.round(Math.max.apply(null, r.u.map((u) => u.ob || 0))), oc: thex(f.oc, '#000000'),
          bg: bx ? thex(bx.color, '') : '', bga: bx ? (bx.a == null ? 1 : bx.a) : 0, moving: true, tpl: t.tpl }));
      });
    });
    return out;
  }
  // what came along to CapCut / DaVinci and what only the MP4 has - one line each
  function sendNote(plan, st, am, dv) {
    const t = (a, e) => (am ? a : e);
    const sent = (plan.ovs || []).filter((o) => !(dv && o.image));
    const n = new Set(sent.map((o) => o.m + '@' + o.at)).size, nm = (plan.mus || []).length;
    const came = [];
    if (n) came.push(t(n + (n > 1 ? ' ተደራቢ ምስሎች' : ' ተደራቢ ምስል') + ' (B-roll፣ ፎቶ፣ ሎጎ)', n + ' picture' + (n > 1 ? 's' : '') + ' on top (B-roll, photos, logos)'));
    if (nm) came.push(t('ሙዚቃው (በMP4ው ድምፅ መጠን)', 'the music (at the MP4\'s level)'));
    const left = [];
    // 1.95.50: the titles go too (their words, place, size, font, colour); their movement stays
    const nt = new Set((plan.titles || []).map((x) => x.id)).size;
    if (nt) came.push(t(nt + (nt > 1 ? ' ርዕሶች' : ' ርዕስ') + ' (የሚታረም ጽሑፍ)', nt + ' title' + (nt > 1 ? 's' : '') + ' (as text you can edit)'));
    else if (st && st.txt && st.txt.length) left.push(t('ርዕሶች', 'titles'));
    // DaVinci's Text titles take no box behind the words (FCPXML has none)
    if (dv && (plan.titles || []).some((x) => x.bg)) left.push(t('ከርዕሶች ጀርባ ያለው ሳጥን', 'the box behind titles'));
    if (nt && (plan.titles || []).some((x) => x.moving)) left.push(t('የርዕሶቹ እንቅስቃሴና የቴምፕሌቶቹ ቅርጾች', 'the titles\' animation and the templates\' shapes'));
    const L = plan.left || [];
    if (L.indexOf('blur') >= 0) left.push(t('ከB-roll ጀርባ ያለው ብዥታ (እዚያ ያው ምስል ጥርት ብሎ ነው)', 'the blur behind B-roll (there it is the same picture, sharp)'));
    if (L.indexOf('card') >= 0) left.push(t('ክብ ጠርዝና ጥላ', 'round corners and shadow'));
    if (L.indexOf('anim') >= 0 || L.indexOf('move') >= 0) left.push(t('የምስሎቹ እንቅስቃሴ', 'the pictures\' animation'));
    if (dv && (plan.ovs || []).some((o) => o.image)) left.push(t('ከላይ ያሉ ፎቶዎችና ሎጎዎች', 'photos and logos on top'));
    if (dv && sent.some((o) => dv(o, plan.W, plan.H).fit)) left.push(t('ግማሽ ስክሪንና ጥግ ላይ ያሉ ምስሎች መቆረጥ (እዚያ ሙሉ ምስሉ በሳጥኑ ውስጥ ነው)', 'cutting split-screen and corner pictures to their box (there the whole picture sits in the box)'));
    if (plan.photos) left.push(t('በዋናው ትራክ ያሉ ፎቶዎች', 'photos on the main track'));
    return { came: came.length ? t(came.join(' እና ') + ' በራሳቸው ትራክ ገብተዋል።', (came.length > 1 ? came.slice(0, -1).join(', ') + ' and ' + came[came.length - 1] : came[0]) + ' came in on tracks of their own.') : '',
      left: left.length ? t('በMP4 ብቻ፦ ', 'In the MP4 only: ') + left.join(' · ') : '' };
  }

  const api = { capcutPlan, sendExtras, sendTitles, sendNote, MIN, layout, total, locate, sourceToEdit, splitAt, removeClip, trimClip, rollCut, moveClip, dropIndex, cutRange, heardOnEdit, moveRange, rangeState, insertClips, keptSegs, mapTime, followClips,
    sumX, inAny, matchColour, picClip, stretches, joinCams, CAM_PACE, camShots, camOff, applyCams, words, deriveCaptions, offPauses, stripBlocks, syncBack, FORMATS, videoShape, fmtForShape, trimRange, nextCut, stripTile, boxHits, capsOptsFor, canvasSize, placement, faceNear, faceOn, hideJumps, HIDE_BY, planZooms, fixColour, MANY, exportPlan, editGraph, ovLen, ovEnd, ovAt, ovMove, ovTrim,
    TFONTS, TPRESETS, assColor, textAnchor, textAss, setFontInfo, fontInfo, textSize, addFont, fontFacts,
    TITLE_ANIMS, TITLE_LOOKS, TITLE_BG, titleOf, titleLook, LOUD, MUS_DEFAULT, musicGain, CLEAN_BLOCK, cleanBlocks, speechRanges, duckSpans, duckAt, DUCK_RATE, duckRaw, musicLevel,
    MIX_BUSES, MIX_EQ, MIX_PRESETS, stripOf, mixOf, mixerOn, compParams, panGains, stripChain,
    PRESETS, presetFor, GPU_ENCODERS, encoderArgs, rateCap, autoRes, eta, EXPORT_KINDS, KIND_NEEDS, HEVC_GPU, sizeEstimate,
    MO_EASES, MO_PRESETS, moOf, moAt, moEase, moPreset, moPerspective,
    speedOf: sp, clipLen, cropOf, rotOf, tiltOf, picOn, picDims, tiltScale, picFilter, picCss, cropToFile, cropToView, RAMPS, rampPieces, unRamp, trackedState, SFX, SFX_LEN, SFX_LEAD, sfxEvents, RF_PACE, rfWindow, rfTrack, rfList, captionY, titleShift, rfAt, rfPlace, rfExpr, rfOn, TEMPLATES, TPL_GROUPS, HOLIDAYS, TPL_SPEED, tplOf, tplLayers, tplState, tplAss, wipeX, setMeasure, tplFade: fadeOut, OV_LAYOUTS, OV_ANIMS, OV_AUTO, OV_SHAPES, ovCard, spkMove, pipCorner, OV_MOTION, ovLook, ovBox, ovAnim, ovChain, ovPos, ZOOM_STYLES, ZOOM_SPEED, ZOOM_DEFAULT, zoomEnv, zoomRect, zoomExprs, zoomFilter, TRANSITIONS, TR_LEN, TR_WAYS, trWay, trMove, trCam, trDur, atempo, LOOKS, colorMatrix, colorOn, colorFilter,
    HSL_BANDS, GRADE_N, PRO_LOOKS, gradeOf, proOn, fixOn, basicOn, parseCube, setLut, sampleCube, curveFn, wheelRgb, gradeFn, gradeLut, cubeText, gradeKey, gradeFiles };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AmhEdit = api;
})(typeof window !== 'undefined' ? window : this);
