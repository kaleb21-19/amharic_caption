/*
 * studio.js — Amharic Captions Studio, the desktop app's workspace.
 * Design: docs/agent/STUDIO_DESIGN.md (one screen, no wizard; decide later,
 * never redo; act where you look; never lose work; calm by default).
 *
 *   Home      — drop a video (it starts at once) · Recent projects.
 *   Workspace — top bar (⌂ · name · ↶ · ✓ Saved · license · language · ⬆ Export)
 *               text left · video middle · tabs right (🎨 Style · Aa Captions)
 *               · timeline bottom (sound wave, caption blocks, playhead).
 *   While the words are being written the workspace is already open: the
 *   video plays, the text column shows the progress.
 * Loaded after app_mode.js (app only). Pure parts: studio_core.js.
 */
(function () {
  'use strict';
  // 1.94.79: the AC brand mark (same drawing as the panel header and the website).
  const AMH_BRAND_SVG = '<svg viewBox="0 0 512 512" aria-hidden="true" focusable="false"><rect width="512" height="512" rx="114" fill="#0E1714"/><path d="M378.5 173.3 A147.8 147.8 0 1 0 378.5 338.7" fill="none" stroke="#2FE38A" stroke-width="40.3" stroke-linecap="round"/><path d="M195.5 326.6 L245.9 160.3 L296.3 326.6" fill="none" stroke="#F5F8F6" stroke-width="40.3" stroke-linecap="round" stroke-linejoin="round"/><rect x="196.8" y="235.8" width="227.2" height="40.3" rx="20.2" fill="#9BF5C2"/></svg>';
  const APP = window.__amhApp;
  const S = window.AmhStudio;
  if (!APP || !S) return;
  const $ = (id) => document.getElementById(id);
  const tx = (am, en) => ((typeof AMH_LANG !== 'undefined' && AMH_LANG === 'am') ? am : en);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (cls, text, title, fn) => { const b = el('button', cls, text); b.type = 'button'; if (title) b.title = title; if (fn) b.addEventListener('click', (e) => { if (e && e.preventDefault) e.preventDefault(); fn(e); }); return b; };
  // 1.94.57 (S2): a thing the editor asked for that failed is said, with why -
  // it was swallowed (try {} catch (e) {}) and looked done
  const failNote = (am, en, e) => {
    const r = e ? S.fsReason(e) : null;
    const m = tx(am, en) + (r ? ' — ' + tx(r.am, r.en) : '');
    try { if (typeof log === 'function') log(m); } catch (x) {}
    try { if (typeof toast === 'function') toast(m, 'error'); } catch (x) {}
    return m;
  };
  document.documentElement.classList.add('amh-studio');
  // no first-run wizard in the Studio: the home opens at once (1.45)
  if (typeof hideOnboarding === 'function') { window.showOnboarding = function () {}; try { hideOnboarding(); } catch (e) {} }
  const review = $('review');
  if (!review) return;
  const NAME = 'Amharic Captions Studio';

  // ── top bar (workspace) ────────────────────────────────────────────────
  const top = el('div', 'st-top');
  const homeB = btn('st-ico', '⌂', '', () => goHome());
  const logo = el('div', 'st-logo', '');
  logo.innerHTML = AMH_BRAND_SVG;   // 1.94.79: the AC brand mark
  const brandEl = el('span', 'st-name', NAME);
  const projEl = el('span', 'st-proj', '');
  const undoB = btn('st-ico', '↶', '', () => { if (typeof undoReview === 'function') undoReview(); });
  const savedEl = btn('st-saved', '', '', () => openVersions());
  const chip = btn('st-chip', '', '', () => openLicense());
  const langB = btn('st-chip', 'EN', '', () => i18nSetLang(AMH_LANG === 'am' ? 'en' : 'am'));
  const exportB = btn('st-export', '', '', () => openExport());
  // 1.95.119 (owner: "Finish button"): ONE green button. A second one, Open in
  // CapCut, stood beside it since 1.45; that way is now inside, and first for
  // whoever used it last
  const keysB = btn('st-chip st-keysb', '?', '', () => openKeys());
  // 🔎 1.75: search what was said in all the footage
  const searchB = btn('st-chip st-searchb', '🔎', '', () => openSearchSheet());
  // 1.94.5: ↶ lives in the editor bar (the same Undo was here twice)
  [homeB, logo, brandEl, projEl, savedEl, el('span', 'st-flex'), searchB, keysB, chip, langB, exportB].forEach((x) => top.appendChild(x));
  review.insertBefore(top, review.firstChild);

  // ── text column head ──────────────────────────────────────────────────
  const thead = el('div', 'st-thead');
  const tTitle = el('span', 'st-ttl', '');
  const tCount = el('span', 'st-tcount', '');
  const doubtB = btn('st-pill warn', '', '', () => { if (typeof goFirstDoubtStudio === 'function') goFirstDoubtStudio(); });
  const memB = btn('st-ico', '🧠', '', () => { if (typeof toggleMemoryPanel === 'function') toggleMemoryPanel(); });
  const cliB = btn('st-ico', '👤', '', () => { if (typeof toggleClientPanel === 'function') toggleClientPanel(); });
  cliB.setAttribute('data-client', '1');   // 1.94.5: Pro only (a freelancer's word list per client)
  const addB = btn('st-ico', '＋', '', () => { if (typeof addReviewCue === 'function') { const j = addReviewCue(-1); focusReviewCue(j, 0); } });
  [tTitle, tCount, el('span', 'st-flex'), doubtB, memB, cliB, addB].forEach((x) => thead.appendChild(x));
  const list = $('reviewList');
  if (list) list.before(thead);
  // progress while the words are being written (mirrors the panel's bar)
  const busy = el('div', 'st-busy');
  busy.innerHTML = '<div class="st-busy-ttl"></div><div class="st-busy-bar"><i></i></div><div class="st-busy-lbl"></div>';
  const cancelB = btn('st-btn', '', '', () => { const c = $('cancelBtn'); if (c) c.click(); });
  busy.appendChild(cancelB);
  if (list) list.before(busy);

  // ── right side: tabs ───────────────────────────────────────────────────
  const side = el('div', 'st-side');
  const tabs = el('div', 'st-tabs');
  const panes = el('div', 'st-panes');
  side.appendChild(tabs); side.appendChild(panes);
  const TABS = [];
  function addTab(id, label, pane) {
    const b = btn('st-tab', '', '', () => showTab(id));
    b.dataset.tab = id;
    pane.classList.add('st-pane');
    pane.dataset.tab = id;
    tabs.appendChild(b); panes.appendChild(pane);
    TABS.push({ id, b, pane, label });
  }
  let tabNow = 'style';
  function showTab(id) {
    tabNow = id;
    TABS.forEach((t) => { t.b.classList.toggle('on', t.id === id); t.pane.style.display = t.id === id ? '' : 'none'; });
    if (id === 'style' && typeof renderStyleStrip === 'function') renderStyleStrip();
  }
  // 🎨 Captions (1.32): the styles as cards; Customize swaps them for the
  // settings (← Styles goes back). Every change shows in the video itself
  // (studio_subs.js) - no separate preview picture here.
  const stylePane = el('div', 'st-cappane');
  const capHead = el('div', 'st-caphead');
  const capBack = btn('st-capback', '', '', () => setCapEdit(false));
  const capName = el('span', 'st-capname', '');
  capHead.appendChild(capBack); capHead.appendChild(capName);
  stylePane.appendChild(capHead);
  // 1.45: what reaches CapCut / DaVinci — no surprises (STUDIO_DESIGN 8)
  const edNote = el('details', 'st-ednote');   // 1.95.3: one line above the styles; the facts open on a click
  edNote.style.display = 'none';
  stylePane.appendChild(edNote);
  const strip = $('styleStrip');
  if (strip) stylePane.appendChild(strip);
  const capPane = el('div', 'st-capgroup');
  stylePane.appendChild(capPane);
  addTab('style', () => '🎨 ' + tx('ካፕሽን', 'Captions'), stylePane);
  review.appendChild(side);
  // the panel's own preview picture is not needed: the player is the preview
  window.schedulePreview = function () {};
  const isStyled = () => typeof STYLE_OK !== 'undefined' && STYLE_OK && typeof STYLE !== 'undefined' && STYLE !== 'plain';
  function capEditing() { return typeof STYLE_CUSTOM_OPEN !== 'undefined' && !!STYLE_CUSTOM_OPEN; }
  function setCapEdit(on) {
    if (typeof STYLE_CUSTOM_OPEN === 'undefined') return;
    STYLE_CUSTOM_OPEN = !!on;
    if (typeof renderStyleCustom === 'function') renderStyleCustom();
  }
  // after the panel draws Customize: cards or settings, and a caption in view
  const panelCustom = window.renderStyleCustom;
  if (typeof panelCustom === 'function') {
    window.renderStyleCustom = function () {
      panelCustom.apply(this, arguments);
      syncCapEdit();
    };
  }
  let wasEditing = false;
  function syncCapEdit() {
    const ed = capEditing();
    const tog = $('styleCustomToggle');
    // Plain has settings too here: words per caption and line length
    if (tog && typeof STYLE_OK !== 'undefined' && STYLE_OK) {
      tog.style.display = '';
      tog.textContent = '⚙ ' + tx('አስተካክል', 'Customize');
    }
    stylePane.classList.toggle('st-capedit', ed);
    document.documentElement.classList.toggle('amh-capedit', ed && isStyled());
    capBack.textContent = '← ' + tx('ስታይሎች', 'Styles');
    capName.textContent = typeof STYLE_NAMES !== 'undefined' && typeof STYLE !== 'undefined'
      ? (typeof styleLabel === 'function' ? styleLabel(STYLE) : STYLE) : '';
    if (ed && !wasEditing) showACaption();
    wasEditing = ed;
  }
  // nothing on screen at the playhead: go to the nearest caption, so every
  // change can be seen at once
  function showACaption() {
    const ed = window.__amhEditor;
    const cues = (typeof reviewCues !== 'undefined' && reviewCues) || [];
    if (!ed || !ed.time || !ed.seek || !cues.length) return;
    const t = ed.time();
    if (cues.some((c) => t >= c.start && t < c.end)) return;
    let best = cues[0];
    cues.forEach((c) => { if (Math.abs(c.start - t) < Math.abs(best.start - t)) best = c; });
    try { ed.seek(Math.min(best.end - 0.01, best.start + Math.min(0.6, (best.end - best.start) / 2))); } catch (e) {}
  }

  // Captions settings, at the end: words per caption + line length of the
  // list and the subtitle files, instantly (regroupCues)
  function renderCapPane() {
    capPane.textContent = '';
    // 1.95.5: a second «Words per caption» under the style's own read as the
    // same setting twice; this one splits the captions again (the list and
    // the .srt files), so it says so and waits in a fold
    const fold = el('details', 'st-capfold');
    fold.open = CAPFOLD_OPEN;
    fold.addEventListener('toggle', () => { CAPFOLD_OPEN = fold.open; });
    fold.appendChild(el('summary', 'st-capsec', '📄 ' + tx('ካፕሽኖቹን እንደገና ይከፋፍሉ (ዝርዝሩና .srt)', 'Split the captions again (the list and .srt)')));
    capPane.appendChild(fold);
    const seg = (label, opts, cur, set) => {
      const box = el('div', 'st-field');
      box.appendChild(el('div', 'st-lab', label));
      const row = el('div', 'st-seg');
      opts.forEach(([v, t]) => {
        const b = btn(v === cur ? 'on' : '', t, '', () => { set(v); renderCapPane(); });
        row.appendChild(b);
      });
      box.appendChild(row);
      fold.appendChild(box);
    };
    const n = groupUnknown ? -1 : CAP === 'words' ? 1 : GROUP_SIZE;
    seg(tx('ቃላት በአንድ ካፕሽን', 'Words per caption'), [[1, '1 · ' + tx('ካራኦኬ', 'Karaoke')], [2, '2'], [3, '3'], [4, '4'], [5, '5']],
      n > 5 ? -1 : n, (v) => regroup(v, FORMAT));
    seg(tx('የመስመር ርዝመት', 'Line length'), [['v', '📱 ' + tx('አጭር', 'Short')], ['h', '🖥 ' + tx('መደበኛ', 'Normal')]],
      groupUnknown ? '' : FORMAT, (v) => regroup(CAP === 'words' ? 1 : GROUP_SIZE, v));
    fold.appendChild(el('div', 'st-note', tx('ወዲያውኑ ይቀየራል — እንደገና መጻፍ አያስፈልግም። ያደረጓቸው ለውጦች ይቆያሉ።',
      'Changes at once — nothing is transcribed again. Your edits stay.')));
  }
  let groupUnknown = false;          // an older project: its grouping was not saved
  let CAPFOLD_OPEN = false;
  function regroup(n, fmt) {
    if (typeof reviewCues === 'undefined' || !reviewCues.length || (typeof REVIEW_LIVE !== 'undefined' && REVIEW_LIVE)) return;
    groupUnknown = false;
    pushReviewUndo('regroup');
    CAP = n === 1 ? 'words' : 'grouped';
    if (n > 1) GROUP_SIZE = n;
    FORMAT = fmt === 'v' ? 'v' : 'h';
    MAX_CHARS = FORMAT_CHARS[FORMAT];
    saveSettings({ cap: CAP, group: GROUP_SIZE, format: FORMAT, chars: MAX_CHARS });
    reviewCues = regroupCues(reviewCues, { words: n, maxChars: MAX_CHARS });
    renderReview();
    if (typeof schedulePreview === 'function') schedulePreview();
    drawSoon();
    saveSoon();
  }

  // ── Export sheet ───────────────────────────────────────────────────────
  const sheet = el('div', 'st-sheet');
  sheet.style.display = 'none';
  review.appendChild(sheet);
  // the panel's 🔎 search card visits the sheet; it goes home before the sheet is emptied
  let searchHome = null;
  function closeSheet() {
    const card = $('searchCard');
    if (card && searchHome && sheet.contains(card)) { searchHome.parent.insertBefore(card, searchHome.next); card.classList.remove('open'); }
    sheet.style.display = 'none'; sheet.textContent = '';
    if (review.classList.contains('st-finish')) { review.classList.remove('st-finish'); drawSoon(); }
  }
  // 1.94.57: the "captions are ready" card sat on top of the sheet (same layer)
  const hideReadyCard = () => { try { if (window.__amhEditor && window.__amhEditor.hideReady) window.__amhEditor.hideReady(); } catch (e) {} };
  function openSearchSheet() {
    const card = $('searchCard');
    if (!card) return;
    closeSheet();
    hideReadyCard();
    searchHome = { parent: card.parentNode, next: card.nextSibling };
    const box = el('div', 'st-sheet-box st-search');
    const head = el('div', 'st-sheet-head');
    head.appendChild(el('b', '', '🔎 ' + tx('የተነገረውን ፈልግ', 'Search what was said')));
    head.appendChild(el('span', 'st-flex'));
    head.appendChild(btn('st-ico', '✕', tx('ዝጋ', 'Close'), closeSheet));
    box.appendChild(head);
    box.appendChild(card);
    sheet.appendChild(box);
    sheet.style.display = '';
    if (window.__amhOpenSearch) window.__amhOpenSearch();
  }
  // opts (1.45): { focus: 'capcut' | 'davinci', run } — that editor's card
  // first, marked, and its main action started (the top bar's Send button)
  // 1.95.119 the finish page: the video on the left (the player itself), on the
  // right one question - where do you want it? The way used last comes first
  const finishWay = () => {
    let w = '';
    // the sound of a DaVinci edit goes back to DaVinci (studio_dvlink.js)
    if (typeof window !== 'undefined' && window.__amhDvLink && window.__amhDvLink.linkOf((chosenVideo() || {}).path)) return 'davinci';
    try { w = loadSettings().finishWay || ''; } catch (e) {}
    if (!w) { const ed = editorNow(); if (ed === 'capcut' || ed === 'davinci') w = ed; }
    // most people finish in CapCut: with it on this computer it comes first,
    // until another way was used
    if (!w) { try { if (window.__amhAppExport.editors().capcut) w = 'capcut'; } catch (e) {} }
    return w || 'video';
  };
  let askedCheck = '';
  function openExport(opts) {
    opts = opts && opts.focus ? opts : {};
    if (typeof reviewOpen === 'undefined' || !reviewOpen) return;
    const X = window.__amhAppExport;
    hideReadyCard();
    // 1.95.95 (seen in the Studio): the first-time Welcome card stayed on top
    // of Export and covered its main button - Export was its last step anyway
    try { if (window.__amhEditor && window.__amhEditor.hideGuide) window.__amhEditor.hideGuide(); } catch (e) {}
    closeSheet();
    const page = !(opts.focus && opts.run);     // (one editor asked for by name: its card alone, as before)
    const box = el('div', page ? 'st-finbox' : 'st-sheet-box');
    const head = el('div', 'st-sheet-head');
    const ttl = el('b', '', '⬆ ' + tx('ይላኩ', 'Export'));
    if (page) head.appendChild(btn('st-btn st-finback', '← ' + tx('ወደ ኤዲቲንጉ', 'Back to editing'), '', closeSheet));
    if (!page) {
      head.appendChild(ttl);
      head.appendChild(el('span', 'st-flex'));
      head.appendChild(btn('st-ico', '✕', tx('ዝጋ', 'Close'), closeSheet));
    }
    box.appendChild(head);
    if (page) {
      box.appendChild(el('h2', 'st-finh', tx('ቪዲዮዎን የት ይፈልጋሉ?', 'Where do you want your video?')));
      const left = typeof reviewDoubtCount === 'function' ? reviewDoubtCount() : 0;
      if (left && window.__amhCheck) {
        const row = el('div', 'st-findoubt');
        row.appendChild(el('span', '', tx(left + (left === 1 ? ' ቃል ገና አልተፈተሸም' : ' ቃላት ገና አልተፈተሹም'), left + (left === 1 ? ' word is' : ' words are') + ' not checked yet')));
        row.appendChild(btn('st-link', tx('መጀመሪያ ይፈትሹ', 'Check them first'), '', () => { closeSheet(); window.__amhCheck.start(); }));
        box.appendChild(row);
      }
    }
    const card = (icon, title, sub) => {
      const c = el('div', 'st-card');
      const h = el('div', 'st-card-head');
      h.appendChild(el('span', 'st-card-ico', icon));
      const t = el('div', ''); t.appendChild(el('b', '', title)); t.appendChild(el('div', 'st-sub', sub));
      h.appendChild(t);
      c.appendChild(h);
      const out = el('div', 'st-card-out');
      c.appendChild(out);
      box.appendChild(c);
      return { c, h, out };
    };
    const done = (out, file, extra) => {
      out.textContent = '';
      out.appendChild(el('div', 'st-ok', '✓ ' + APP.path.basename(file)));
      const row = el('div', 'st-row');
      row.appendChild(btn('st-btn', '📂 ' + tx('ፎልደሩን ክፈት', 'Show in folder'), '', () => { try { APP.call('reveal', [file]); } catch (e) {} }));
      (extra || []).forEach((b) => row.appendChild(b));
      out.appendChild(row);
    };
    // 1. subtitles
    const a = card('📝', tx('ንዑስ ጽሑፍ (.srt)', 'Subtitles (.srt)'), tx('ከዚህ ኤዲት ጋር የሚሄድ — ለ CapCut፣ DaVinci፣ YouTube', 'Matches this edit — for CapCut, DaVinci, YouTube'));
    const saveSrt = (to) => {
      const at = to || a.out;
      let r = null;
      try { r = X.srt(); } catch (e) { at.textContent = e.message; return; }
      const here = X.editors ? X.editors() : {};
      const eds = (X.EDITORS || []).filter((ed) => here[ed.id]).map((ed) => btn('st-btn', ed.icon + ' ' + tx('በ ' + ed.name + ' ክፈት', 'Open in ' + ed.name), '', () => {
        try { APP.call('copyText', [r.file]); } catch (e) {}
        try { APP.call('openEditor', [ed.id]); } catch (e) {}
        at.appendChild(el('div', 'st-sub', tx(ed.name + ' እየተከፈተ ነው — የፋይሉ ቦታ ተቀድቷል፤ በማስገቢያው ላይ ይለጥፉት።',
          ed.name + ' is opening — the file location is copied; paste it in the import window.')));
      }));
      done(at, r.file, eds);
      saveProject(true);
    };
    // 1.95.100: CapCut / DaVinci not on this computer: the .srt on that same card
    window.__amhSrtInstead = (to) => saveSrt(to);
    a.h.appendChild(btn('st-btn primary', tx('አስቀምጥ', 'Save'), '', () => saveSrt()));
    // 2. the video: the whole edit (clips, format, reframes), with the
    // captions drawn in when a caption style is chosen
    const styled = typeof STYLE !== 'undefined' && STYLE !== 'plain' && STYLE_OK;
    const fmtName = editor ? editor.format() : '16:9';
    const v = card('🎬', tx('የተጠናቀቀ ቪዲዮ', 'Finished video'),
      styled ? tx('ካፕሽኑ በ«' + styleLabel(STYLE) + '» ስታይል ተጽፎበት፣ ለመለጠፍ ዝግጁ', 'With the captions in the «' + styleLabel(STYLE) + '» style, ready to post')
        : tx('ያለ ካፕሽን — ካፕሽን ለመጻፍ ስታይል ይምረጡ', 'Without captions — choose a style to draw them in'));
    if (!styled) v.c.appendChild(btn('st-link', '🎨 ' + tx('ስታይል ይምረጡ', 'Choose a style'), '', () => { closeSheet(); showTab('style'); setCapEdit(false); }));
    if (editor && editor.queueExports) videoChoices(v, styled, fmtName);
    // 3. CapCut: the captions as editable texts in the editor's CapCut project (1.35)
    const eds = {};
    if (window.__amhCapCutCard) {
      eds.capcut = window.__amhCapCutCard(card);
    }
    // 3b. DaVinci: the captions as editable Text+ on the editor's timeline (1.43)
    if (window.__amhDaVinciCard) {
      eds.davinci = window.__amhDaVinciCard(card);
    }
    // 4. more subtitle files (SRT + VTT + TXT, a folder you choose)
    const m = card('📄', tx('ሌሎች ፋይሎች (SRT · VTT · TXT)', 'More files (SRT · VTT · TXT)'), tx('እርስዎ በሚመርጡት ፎልደር', 'To a folder you choose'));
    m.h.appendChild(btn('st-btn', tx('ይምረጡ…', 'Choose…'), '', () => { if (typeof exportReviewFiles === 'function') exportReviewFiles(); }));
    // 1.95.119: the ways as cards, the one used last first; an editor that is
    // not on this computer and the text files are folded under them
    let here = {};
    try { here = (X.editors && X.editors()) || {}; } catch (e) {}
    const ways = [['video', v.c, true], ['capcut', eds.capcut && eds.capcut.c, here.capcut], ['davinci', eds.davinci && eds.davinci.c, here.davinci]].filter((w) => w[1]);
    const first = ways.find((w) => w[0] === finishWay() && w[2]) || ways[0];
    first[1].classList.add('st-first');
    [first].concat(ways.filter((w) => w !== first && w[2])).forEach((w) => box.appendChild(w[1]));
    const away = ways.filter((w) => !w[2]).map((w) => (w[0] === 'capcut' ? 'CapCut' : 'DaVinci'));
    const more = el('details', 'st-more');
    more.appendChild(el('summary', '', tx('ሌሎች መንገዶች — የጽሑፍ ፋይል (SRT)', 'Other ways — the text file (SRT)') + away.map((n) => tx('፣ ', ', ') + n).join('')));
    [a.c].concat(ways.filter((w) => !w[2]).map((w) => w[1]), [m.c]).forEach((c) => more.appendChild(c));
    box.appendChild(more);
    more.addEventListener('toggle', () => {
      if (!more.open) return;
      setTimeout(() => { try { more.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (e) {} }, 30);
    });
    sheet.appendChild(box);
    sheet.style.display = '';
    review.classList.toggle('st-finish', page);
    if (page) { box.tabIndex = -1; try { box.focus({ preventScroll: true }); } catch (e) {} }
    const f = eds[opts.focus];
    if (f) {
      if (f.c !== head.nextSibling) box.insertBefore(f.c, head.nextSibling);
      f.c.classList.add('st-card-focus');
      // 1.95.68 (owner: "the user came for the caption"): Send to CapCut /
      // DaVinci is that one thing - no video grid, no second big button
      if (opts.run && f.run) {
        Array.from(box.children).forEach((n) => { if (n !== head && n !== f.c) n.remove(); });
        const nm = opts.focus === 'capcut' ? 'CapCut' : 'DaVinci';
        ttl.textContent = opts.focus === 'capcut' ? '✂️ ' + tx('በCapCut ክፈት', 'Open in CapCut') : '🎞️ ' + tx('ወደ ' + nm + ' ላክ', 'Send to ' + nm);
        box.appendChild(btn('st-link st-other-ways', tx('ሌሎች መንገዶች — ቪዲዮ፣ .srt፣ ፋይሎች', 'Other ways — video, .srt, files'), '', () => openExport()));
        // 1.95.100: words still marked to check go into CapCut / DaVinci as they
        // are - said once per video, on the card, whose own Send button goes on
        const left = typeof reviewDoubtCount === 'function' ? reviewDoubtCount() : 0;
        const who = (window.__amhAppChosen && window.__amhAppChosen() || {}).path || '';
        if (left && window.__amhCheck && askedCheck !== who) {
          askedCheck = who;
          const row = el('div', 'st-row st-askcheck');
          row.appendChild(el('span', '', tx(left + ' የሚፈተሹ ቃላት አሉ', left + (left === 1 ? ' word to check' : ' words to check'))));
          row.appendChild(btn('st-btn', tx('መጀመሪያ ይፈትሹ', 'Check them first'), '', () => { closeSheet(); window.__amhCheck.start(); }));
          f.out.appendChild(row);
        } else f.run();
      }
    }
  }
  sheet.addEventListener('click', (e) => { if (e.target === sheet && !review.classList.contains('st-finish')) closeSheet(); });

  // ── 🎬 video exports (1.25.0): where it goes (several at once), the
  // graphics card, the queue — editing goes on while it works ──────────────
  // the three places almost everybody posts to; the rest under «Other sizes»
  const PRESETS = () => [['shorts', 'TikTok · Reels · Shorts', '9:16'], ['youtube', 'YouTube', '16:9'], ['telegram', tx('ቴሌግራም', 'Telegram'), tx('ቀላል ፋይል', 'small file')],
    ['insta', 'Instagram', '4:5'], ['square', tx('ካሬ', 'Square'), '1:1'], ['master', tx('ማስተር', 'Master'), tx('ምርጥ ጥራት', 'best quality')]];
  const COMMON = ['shorts', 'youtube', 'telegram'];
  const PFMT = { youtube: '16:9', shorts: '9:16', insta: '4:5', square: '1:1' };
  let picked = null;
  let pickedFor = '';      // 1.94.56: the format they were picked for
  // ⚙ 1.71: frame rate, 4K, only the marked part (I / O)
  // 1.83 Pro export: resolution, quality, kind of file, where it goes
  let expOpts = { fps: 30, k4: false, part: false, res: 'auto', q: 'auto', kind: 'h264', dir: '' };
  try {
    const o = JSON.parse(localStorage.getItem('amh_expopts') || '{}');
    expOpts.fps = [24, 25, 30, 50, 60].indexOf(o.fps) >= 0 ? o.fps : 30;
    expOpts.res = [720, 1080, 1440, 2160].indexOf(o.res) >= 0 ? o.res : (o.k4 ? 2160 : 'auto');   // the old 4K box
    expOpts.q = ['small', 'good', 'high', 'master'].indexOf(o.q) >= 0 ? o.q : 'auto';
    expOpts.kind = ['h264', 'hevc', 'prores', 'alpha', 'wav', 'mp3'].indexOf(o.kind) >= 0 ? o.kind : 'h264';
    expOpts.dir = typeof o.dir === 'string' ? o.dir : '';
  } catch (e) {}
  const saveExpOpts = () => { try { localStorage.setItem('amh_expopts', JSON.stringify({ fps: expOpts.fps, res: expOpts.res, q: expOpts.q, kind: expOpts.kind, dir: expOpts.dir })); } catch (e) {} };
  let useGpu = true;
  let EXP_ADV_OPEN = false;   // 1.95.3 the export's ⚙ Settings line, opened by hand
  try { useGpu = localStorage.getItem('amh_gpu') !== '0'; } catch (e) {}
  let qList = null;
  const mins = (sec) => (sec < 60 ? Math.max(1, Math.round(sec)) + ' ' + tx('ሰከንድ', 's') : Math.round(sec / 60) + ' ' + tx('ደቂቃ', 'min'));
  function videoChoices(v, styled, fmtName) {
    const want = { '16:9': 'youtube', '9:16': 'shorts', '4:5': 'insta', '1:1': 'square' }[fmtName] || 'youtube';
    // 1.94.56: another format (a new project) starts from its own size again
    if (!picked || pickedFor !== fmtName) { picked = [want]; pickedFor = fmtName; }
    const chips = el('div', 'st-presets');
    let allSizes = picked.some((id) => COMMON.indexOf(id) < 0);
    const note = el('div', 'st-sub st-pnote');
    const gpuRow = el('div', 'st-sub st-gpu');
    const make = btn('st-btn primary', '', '', async () => {
      if (!picked.length) return;
      make.disabled = true;
      const names = {};
      PRESETS().forEach(([id, name]) => { names[id] = name; });
      try { await editor.queueExports(picked.slice(), styled, useGpu, names, expOpts); } finally { make.disabled = false; }
    });
    const paint = () => {
      chips.textContent = '';
      PRESETS().forEach(([id, name, sub]) => {
        if (!allSizes && COMMON.indexOf(id) < 0) return;
        const b = btn('st-pchip' + (picked.indexOf(id) >= 0 ? ' on' : ''), '', '', () => {
          picked = picked.indexOf(id) >= 0 ? picked.filter((x) => x !== id) : picked.concat([id]);
          paint();
          if (typeof paintSetLater === 'function') paintSetLater();
        });
        const f = PFMT[id] || '';
        b.appendChild(el('i', 'st-shape' + (f ? ' s' + f.replace(':', 'x') : ' any')));
        b.setAttribute('aria-pressed', picked.indexOf(id) >= 0 ? 'true' : 'false');
        b.appendChild(el('b', '', name));
        if (sub) b.appendChild(el('span', '', sub));
        chips.appendChild(b);
      });
      if (!allSizes) chips.appendChild(btn('st-pchip st-allsizes', tx('ሌላ መጠን', 'Other sizes'), '', () => { allSizes = true; paint(); }));
      const other = picked.map((id) => PFMT[id]).filter((f) => f && f !== fmtName);
      note.textContent = '';
      if (other.length) {
        note.appendChild(el('span', '', '↻ ' + tx(other.join(' · ') + ' ከ ' + fmtName + ' ኤዲትዎ በራሱ ይሰራል — ምስሉ ፊቱን ተከትሎ ፍሬሙን ይሞላል፤ የስልክ ቪዲዮ በሰፊ ፍሬም ሙሉውን በደብዛዛ ጀርባ ይታያል። ',
          other.join(' · ') + ' is made from your ' + fmtName + ' edit automatically — the picture fills the frame and follows the face; a phone video in a wide frame shows whole, on a blurred copy of itself. ')));
        note.appendChild(btn('st-link', tx(other[0] + ' በማጫወቻው ይዩ', 'See ' + other[0] + ' in the player'), '', () => { editor.setFormat(other[0]); closeSheet(); }));
      }
      make.textContent = picked.length > 1 ? tx(picked.length + ' ቪዲዮዎች ይስሩ', 'Make ' + picked.length + ' videos') : tx('ቪዲዮ ይስሩ', 'Make video');
      make.disabled = !picked.length;
    };
    let paintSetLater = null;
    paint();
    v.c.classList.add('st-expcard');
    v.c.appendChild(chips);
    v.c.appendChild(note);
    // ⚙ 1.83 Pro export: what kind of file, how big, how good, where it goes
    const part = editor.markedPart ? editor.markedPart() : null;
    expOpts.part = !!part && expOpts.part;
    const E = window.AmhEdit;
    const set = el('div', 'st-expset');
    const pick = (cls, list, val, onChange, title) => {
      const s = el('select', 'st-sel ' + cls);
      list.forEach(([k, name]) => { const o = el('option', '', name); o.value = String(k); if (String(k) === String(val)) o.selected = true; s.appendChild(o); });
      s.addEventListener('change', () => { onChange(s.value); saveExpOpts(); paintSet(); });
      if (title) s.title = title;
      return s;
    };
    const KINDS = [
      ['h264', tx('MP4 — በሁሉም ቦታ ይጫወታል', 'MP4 — plays everywhere')],
      ['hevc', tx('MP4 H.265 — ግማሽ መጠን', 'MP4 H.265 — half the size')],
      ['prores', tx('MOV ProRes — ለኤዲቲንግ (Premiere · DaVinci · Final Cut)', 'MOV ProRes — to edit on (Premiere · DaVinci · Final Cut)')],
      ['alpha', tx('ካፕሽን ብቻ — ግልጽ ዳራ (ከማንኛውም ኤዲት ላይ)', 'Captions only — transparent (lay over any edit)')],
      ['wav', tx('ድምፅ ብቻ — WAV', 'Sound only — WAV')],
      ['mp3', tx('ድምፅ ብቻ — MP3', 'Sound only — MP3')],
    ];
    const kindSel = pick('st-exp-kind', KINDS, expOpts.kind, (x) => { expOpts.kind = x; });
    const resSel = pick('st-exp-res', [['auto', tx('መጠን፦ እንደ ቅርጹ', 'Size: as the preset')], [720, '720p'], [1080, '1080p (Full HD)'], [1440, '1440p (2K)'], [2160, '2160p (4K)']],
      expOpts.res, (x) => { expOpts.res = x === 'auto' ? 'auto' : Number(x); }, tx('የምስሉ መጠን', 'Picture size'));
    const qSel = pick('st-exp-q', [['auto', tx('ጥራት፦ እንደ ቅርጹ', 'Quality: as the preset')], ['small', tx('ትንሽ ፋይል', 'Small file')], ['good', tx('ጥሩ', 'Good')],
      ['high', tx('ከፍተኛ', 'High')], ['master', tx('ምርጥ (ማስተር)', 'Best (master)')]], expOpts.q, (x) => { expOpts.q = x; }, tx('ጥራት — ከፍ ባለ ቁጥር ፋይሉ ይተልቃል', 'Quality — higher means a bigger file'));
    const fpsSel = pick('st-exp-fps', [24, 25, 30, 50, 60].map((f) => [f, f + ' fps']), expOpts.fps, (x) => { expOpts.fps = Number(x); },
      tx('ፍሬም በሰከንድ — 30 ለቲክቶክና ዩቲዩብ፣ 25 ለኢትዮጵያ ቴሌቪዥን፣ 60 ለፈጣን እንቅስቃሴ', 'Frames per second — 30 for TikTok and YouTube, 25 for Ethiopian TV, 60 for fast motion'));
    const row1 = el('div', 'st-exp-row'); row1.appendChild(kindSel);
    const row2 = el('div', 'st-exp-row'); row2.appendChild(resSel); row2.appendChild(qSel); row2.appendChild(fpsSel);
    const sizeLine = el('div', 'st-sub st-exp-size');
    const kindNote = el('div', 'st-sub st-exp-note');
    const dirLine = el('div', 'st-sub st-exp-dir');
    // 1.95.3: a preset is one click; the exact settings wait in one line
    // that says what they are (open by itself when one was changed)
    const adv = el('details', 'st-expadv');
    const advSum = el('summary', '');
    adv.appendChild(advSum);
    adv.open = EXP_ADV_OPEN || expOpts.kind !== 'h264' || expOpts.res !== 'auto' || expOpts.q !== 'auto';
    adv.addEventListener('toggle', () => { EXP_ADV_OPEN = adv.open; });
    adv.appendChild(row1); adv.appendChild(row2); adv.appendChild(kindNote);
    set.appendChild(adv); set.appendChild(dirLine);
    const NOTES = {
      prores: tx('ትልቅ ፋይል — ለቀጣይ ኤዲቲንግ የሚሆን ምርጥ ጥራት።', 'A big file — the best quality to keep editing on.'),
      alpha: tx('ቪዲዮ የለውም፤ ካፕሽኖቹና ጽሑፎቹ ብቻ፣ ከኋላቸው ምንም የለም — በPremiere፣ DaVinci ወይም Final Cut ውስጥ ከቪዲዮዎ በላይ ያድርጉት።',
        'No video: only the captions and titles, nothing behind them — put it above your video in Premiere, DaVinci or Final Cut.'),
      hevc: tx('ጥራቱ እንደ MP4፣ ፋይሉ ግማሽ — አዳዲስ ስልኮችና ኮምፒውተሮች ይጫወቱታል።', 'The same quality as MP4 at half the size — new phones and computers play it.'),
    };
    const dirName = () => expOpts.dir && fs.existsSync(expOpts.dir) ? expOpts.dir : '';
    function paintSet() {
      const K = E.EXPORT_KINDS[expOpts.kind] || E.EXPORT_KINDS.h264;
      resSel.style.display = K.audio ? 'none' : '';
      fpsSel.style.display = K.audio ? 'none' : '';
      qSel.style.display = expOpts.kind === 'alpha' || expOpts.kind === 'wav' ? 'none' : '';
      const KSHORT = { h264: 'MP4', hevc: 'MP4 H.265', prores: 'MOV ProRes', alpha: tx('ካፕሽን ብቻ', 'Captions only'), wav: 'WAV', mp3: 'MP3' };
      advSum.textContent = '⚙ ' + tx('ቅንብሮች', 'Settings') + ' · ' + (KSHORT[expOpts.kind] || 'MP4') + (K.audio ? '' : ' · ' + (expOpts.res === 'auto' ? tx('መጠን እንደ ቅርጹ', 'size as the preset') : expOpts.res + 'p') + ' · ' + expOpts.fps + ' fps');
      kindNote.textContent = NOTES[expOpts.kind] || '';
      kindNote.style.display = NOTES[expOpts.kind] ? '' : 'none';
      // about how big, for what is picked
      let secs = editor.duration ? editor.duration() : 0;
      if (part && expOpts.part) secs = Math.max(0, part.b - part.a);
      let mb = 0;
      const ids = K.audio ? picked.slice(0, 1) : picked;
      ids.forEach((id) => {
        const P = E.PRESETS[id];
        if (!P) return;
        const res = typeof expOpts.res === 'number' ? expOpts.res : E.autoRes(P.res, editor.sourceShort ? editor.sourceShort() : 0);
        const q = expOpts.q === 'auto' ? P.q : expOpts.q;
        const cs = E.canvasSize(P.fmt || fmtName, res);
        mb += E.sizeEstimate(secs, Math.min(cs.w, cs.h), q, expOpts.kind);
      });
      sizeLine.textContent = ids.length ? '≈ ' + (mb >= 1000 ? (mb / 1000).toFixed(1) + ' GB' : Math.max(1, Math.round(mb)) + ' MB') +
        ' · ' + mins(secs) + (ids.length > 1 ? ' · ' + ids.length + ' ' + tx('ፋይሎች', 'files') : '') : '';
      dirLine.textContent = '';
      dirLine.appendChild(el('span', '', '📁 ' + (dirName() || tx('ከቪዲዮው ጎን', 'Next to the video')) + '  '));
      dirLine.appendChild(btn('st-link', tx('ቦታ ይቀይሩ', 'Change'), '', () => {
        let d = '';
        try { const r = window.cep.fs.showOpenDialog(false, true, tx('ቪዲዮዎቹ የሚቀመጡበት', 'Where the videos go')); d = (r && r.data && r.data[0]) || ''; } catch (e) {}
        if (d) { expOpts.dir = d; saveExpOpts(); paintSet(); }
      }));
      if (dirName()) dirLine.appendChild(btn('st-link', tx('ከቪዲዮው ጎን', 'Next to the video'), '', () => { expOpts.dir = ''; saveExpOpts(); paintSet(); }));
    }
    paintSet();
    paintSetLater = paintSet;
    v.c.appendChild(set);
    const repaintChips = paint;
    // a kind this computer's ffmpeg cannot make is not offered
    if (editor.kinds) editor.kinds().then((have) => {
      [...kindSel.options].forEach((o) => { if (have && !have[o.value]) o.remove(); });
      if (have && !have[expOpts.kind]) { expOpts.kind = 'h264'; kindSel.value = 'h264'; saveExpOpts(); paintSet(); }
    }).catch(() => {});
    void repaintChips;
    if (part) {
      const pl = el('label', 'st-check st-partchk');
      const pb = el('input'); pb.type = 'checkbox'; pb.checked = expOpts.part;
      pb.addEventListener('change', () => { expOpts.part = pb.checked; });
      pl.appendChild(pb);
      pl.appendChild(el('span', '', '✂ ' + tx('የተመረጠውን ክፍል ብቻ', 'Only the marked part') + ' (' + S.fmtClock(part.a) + ' → ' + S.fmtClock(part.b) + ')'));
      v.c.appendChild(pl);
    }
    adv.appendChild(gpuRow);
    gpuRow.textContent = tx('የግራፊክስ ካርድ እየተፈለገ ነው…', 'Looking for a graphics card…');
    editor.detectGpu().then((enc) => {
      gpuRow.textContent = '';
      if (!enc) { gpuRow.textContent = tx('በፕሮሰሰሩ ይሰራል (የቪዲዮ ግራፊክስ ካርድ አልተገኘም)።', 'Made by the processor (no graphics card encoder found).'); return; }
      const lab = el('label', 'st-check');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = useGpu;
      cb.addEventListener('change', () => { useGpu = cb.checked; try { localStorage.setItem('amh_gpu', useGpu ? '1' : '0'); } catch (e) {} });
      lab.appendChild(cb);
      lab.appendChild(el('span', '', '⚡ ' + tx('የግራፊክስ ካርዱን ይጠቀሙ (' + editor.gpuName(enc) + ') — በጣም ፈጣን', 'Use the graphics card (' + editor.gpuName(enc) + ') — much faster')));
      gpuRow.appendChild(lab);
    });
    qList = el('div', 'st-queue');
    // 1.95.36: the one main action, full width at the bottom, always in view
    const go = el('div', 'st-expgo');
    go.appendChild(qList); go.appendChild(sizeLine); go.appendChild(make);   // (the progress too: below the fold nobody saw it)
    v.c.appendChild(go);
    paintQueue(editor.queue());
  }
  function paintQueue(Q) {
    if (!qList || !qList.isConnected) return;
    qList.textContent = '';
    (Q || []).forEach((it) => {
      const row = el('div', 'st-qrow st-q-' + it.status);
      const top = el('div', 'st-qtop');
      top.appendChild(el('b', '', it.label));
      top.appendChild(el('span', 'st-flex'));
      if (it.status === 'run' || it.status === 'wait') top.appendChild(btn('st-ico', '✕', tx('አቁም', 'Stop'), () => editor.stopExport(it.id)));
      row.appendChild(top);
      if (it.status === 'run') {
        const bar = el('div', 'st-busy-bar'); const i = el('i'); i.style.width = Math.round(it.p * 100) + '%'; bar.appendChild(i);
        row.appendChild(bar);
        if (it.faces != null) row.appendChild(el('div', 'st-sub', '🎯 ' + tx('ፊቱን ለዚህ ቅርጽ እያገኘሁ… ', 'Finding the face for this shape… ') + it.faces + '%'));
        else row.appendChild(el('div', 'st-sub', Math.round(it.p * 100) + '%' + (it.eta != null ? ' · ' + tx('የቀረው ' + mins(it.eta) + ' ገደማ', 'about ' + mins(it.eta) + ' left') : '') +
          ' · ' + (it.enc && it.enc !== 'libx264' ? '⚡ ' + editor.gpuName(it.enc) : tx('ፕሮሰሰር', 'processor'))));
      } else if (it.status === 'wait') row.appendChild(el('div', 'st-sub', tx('በተራ ይጠብቃል…', 'Waiting its turn…')));
      else if (it.status === 'done') {
        // 1.95.98 (owner: the made video is the moment - it was one small
        // green line under a big Make video): a clear ready card with Play
        top.firstChild.textContent = '✓ ' + tx('ቪዲዮዎ ዝግጁ ነው', 'Your video is ready') + ' · ' + it.label;
        let mb = '';
        try { const st = window.require('fs').statSync(it.out); if (st && st.size) mb = ' · ' + Math.max(1, Math.round(st.size / 1e6)) + ' MB'; } catch (e) {}
        row.appendChild(el('div', 'st-sub st-qfile', APP.path.basename(it.out) + mb + ' · ' + tx('በ ' + mins(it.secs || 0) + ' ተሰራ', 'made in ' + mins(it.secs || 0))));
        const acts = el('div', 'st-qacts');
        acts.appendChild(btn('st-btn primary', '▶ ' + tx('አጫውት', 'Play'), '', () => { try { APP.call('play', [it.out]); } catch (e) {} }));
        acts.appendChild(btn('st-btn', '📂 ' + tx('ፎልደሩን ክፈት', 'Show in folder'), '', () => { try { APP.call('reveal', [it.out]); } catch (e) {} }));
        row.appendChild(acts);
      }
      else if (it.status === 'stop') row.appendChild(el('div', 'st-sub', tx('ቆሟል', 'Stopped')));
      else row.appendChild(el('div', 'st-sub st-err', tx('አልተሰራም፦ ', 'Not made: ') + (it.err || '')));
      qList.appendChild(row);
    });
    if ((Q || []).some((x) => /done|fail|stop/.test(x.status))) qList.appendChild(btn('st-link', tx('የተጠናቀቁትን አጽዳ', 'Clear finished'), '', () => editor.clearDone()));
    // while a video is made or ready, Make video steps back (the result is the main thing now)
    const go = qList.parentNode;
    if (go && go.classList) go.classList.toggle('st-qbusy', (Q || []).some((x) => x.status === 'run' || x.status === 'wait' || x.status === 'done'));
  }
  // the top bar shows the export while it works (the sheet may be closed)
  function onQueue(Q) {
    const run = Q.find((x) => x.status === 'run');
    const left = Q.filter((x) => x.status === 'wait').length;
    exportB.textContent = run ? '⬆ ' + Math.round(run.p * 100) + '%' + (left ? ' (+' + left + ')' : '') : '⬆ ' + tx('ይላኩ', 'Export');
    exportB.classList.toggle('busy', !!run);
    paintQueue(Q);
  }

  // license: the chip opens the panel's own license section (buy / key)
  function openLicense() {
    goHome();
    const s = document.querySelector('.section-license');
    if (s && s.scrollIntoView) s.scrollIntoView({ block: 'center' });
  }

  // ── labels (both languages) ────────────────────────────────────────────
  function relabel() {
    document.querySelectorAll('[data-i18n="app.title"]').forEach((x) => { x.textContent = NAME; });
    try { document.title = NAME; } catch (e) {}
    homeB.title = tx('መነሻ', 'Home');
    searchB.title = tx('🔎 በሁሉም ቪዲዮዎችዎ የተነገረውን ፈልግ', '🔎 Search what was said in all your footage');
    undoB.title = tx('መልስ (Ctrl+Z)', 'Undo (Ctrl+Z)');
    savedEl.title = tx('🕘 የቀድሞ ቅጂዎች — ስራዎ በየ5 ደቂቃው ይቀዳል', '🕘 Earlier versions — your work is copied every 5 minutes');
    if (/^✓ /.test(savedEl.textContent)) savedEl.textContent = '✓ ' + tx('ተቀምጧል', 'Saved');   // 1.94.4
    langB.textContent = AMH_LANG === 'am' ? 'EN' : 'አማ';
    exportB.textContent = '⬆ ' + tx('ይላኩ', 'Export');
    exportB.title = tx('ይላኩ (Ctrl+E)', 'Export (Ctrl+E)');
    syncSend();
    tTitle.textContent = tx('ጽሑፍ', 'Text');
    memB.title = tx('ማስታወሻ (የተማራቸው ቃላት)', 'Memory (learned words)');
    cliB.title = tx('የደንበኛ ቃላት — ለእያንዳንዱ ደንበኛ የቃላት ዝርዝር', 'Client words — a word list for each client');
    keysB.title = tx('የቁልፍ ሰሌዳ አቋራጮች (?)', 'Keyboard shortcuts (?)');
    langB.title = AMH_LANG === 'am' ? 'Switch to English' : 'ወደ አማርኛ ቀይር';
    addB.title = tx('ካፕሽን ጨምር', 'Add a caption');
    cancelB.textContent = tx('አቁም', 'Cancel');
    busy.querySelector('.st-busy-ttl').textContent = tx('ቃላቱን እያዳመጠ ነው…', 'Listening to the words…');
    TABS.forEach((t) => { t.b.textContent = t.label(); });
    const lic = $('licenseStatus');
    // short words on the chip; the full license line is its tooltip
    const licOn = typeof LICENSED !== 'undefined' && LICENSED;
    chip.textContent = licOn ? '✓ ' + tx('ፈቃድ አለው', 'Licensed') : '🔑 ' + tx('ፈቃድ', 'License');
    // 1.95.0: never the panel's "…enter your key above" (there is no "above" here)
    chip.title = licOn ? ((lic && lic.textContent.trim()) || '') : tx('ፈቃድ ይግዙ ወይም የማግበሪያ ኮድ ያስገቡ', 'Buy a license or enter your activation code');
    syncHead();
    renderCapPane();
    syncCapEdit();
  }
  // Where the main button sends: the editor chosen before, else CapCut when it
  // is on this computer. (The question that set it has been hidden since 1.76,
  // so new customers never saw the button: 4 clicks under Export > More ways.)
  function sendTo() {
    const ed = editorNow();
    if (ed) return ed;
    try { return window.__amhAppExport.editors().capcut ? 'capcut' : ''; } catch (e) { return ''; }
  }
  function syncSend() {
    const ed = sendTo();
    const on = (ed === 'capcut' && !!window.__amhCapCutCard) || (ed === 'davinci' && !!window.__amhDaVinciCard);
    edNote.style.display = on ? '' : 'none';
    if (!on) return;
    edNote.textContent = '';
    const name = ed === 'capcut' ? 'CapCut' : 'DaVinci';
    edNote.appendChild(el('summary', '', (ed === 'capcut' ? '✂️ ' : '🎞️ ') + tx('በ' + name + ' ውስጥ የሚደርሰው ምንድን ነው?', 'What reaches ' + name + '?')));
    // 1.95.48: DaVinci gets the edit too (as CapCut since 1.95.47)
    edNote.appendChild(el('div', '', '✓ ' + tx('ኤዲቱ (ቅርጹ፣ ቁርጦቹ፣ ፍጥነት፣ ፊትን መከተል፣ ማጉላት)፣ B-roll' + (ed === 'capcut' ? '፣ ፎቶዎች' : '') + '፣ ርዕሶች፣ ሙዚቃው እና ካፕሽኖቹ በስታይሉ — እያንዳንዱ ካፕሽንና ርዕስ የሚታረም ጽሑፍ ነው።',
      'Your edit (frame, cuts, speed, face-follow, zooms), B-roll' + (ed === 'capcut' ? ', photos' : '') + ', titles, the music and the captions in their style — every caption and title is a text you can edit.')));
    // 1.95.49: B-roll and music go too; what is left is said once here
    edNote.appendChild(el('div', 'st-sub', tx('በMP4 ብቻ፦ የቃላት እንቅስቃሴ (Bounce፣ Karaoke…)፣ የርዕሶች እንቅስቃሴ' + (ed === 'capcut' ? '' : 'ና ከጀርባቸው ያለው ሳጥን') + '፣ የምስሎች እንቅስቃሴና ከጀርባቸው ያለው ብዥታ' + (ed === 'capcut' ? '' : '፣ ከላይ ያሉ ፎቶዎች') + '።',
      'In the MP4 only: the word movement (Bounce, Karaoke…), the titles\' animation' + (ed === 'capcut' ? '' : ' and the box behind them') + ', the pictures\' animation and the blur behind them' + (ed === 'capcut' ? '' : ', photos on top') + '.')));
    if (typeof setStyleNote === 'function') setStyleNote($('styleNote'));
  }
  function syncHead() {
    const cues = (typeof reviewCues !== 'undefined' && reviewCues) || [];
    tCount.textContent = cues.length ? cues.length + ' ' + tx('ካፕሽኖች', 'captions') : '';
    // the head is narrow: the count is the List button's tooltip (it was cut to "2.")
    const listB = document.querySelector('.st-viewsw button:last-child');
    if (listB) listB.title = tCount.textContent;
    const d = typeof reviewDoubtCount === 'function' ? reviewDoubtCount() : 0;
    doubtB.style.display = d ? '' : 'none';
    doubtB.textContent = '⚠ ' + d;
    // 1.95.118: the calm view has the room to say it in words
    doubtB.dataset.say = tx(d === 1 ? 'የሚፈተሽ ቃል' : 'የሚፈተሹ ቃላት', d === 1 ? 'word to check' : 'words to check');
    doubtB.dataset.go = tx('ይፈትሹ', 'Check');
    doubtB.title = d + ' ' + tx('የሚፈተሹ ቃላት — አንድ በአንድ ይፈትሹ (F7)', 'words to check — check them one by one (F7)');
    const c = window.__amhAppChosen && window.__amhAppChosen();
    projEl.textContent = c ? c.name : '';
    memB.style.display = ($('revMemory') && $('revMemory').style.display !== 'none') ? '' : 'none';
  }
  window.goFirstDoubtStudio = () => { if (typeof goFirstDoubt === 'function') goFirstDoubt(); };
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setTimeout(() => {
    relabel(); renderRecent(); drawSoon();
    if (review.classList.contains('st-finish')) openExport();     // written again in the new language
  }, 0));

  // ── the player, the timeline and its keys: studio_edit.js (1.20.0) ──
  // (the real edit — several clips, split / trim / move, formats). Until it
  // is attached these do nothing.
  const overlays = [];
  let editor = null;
  // 1.95.6: a project clicked in the first second (the editor's script still
  // loading) opened its captions without its timeline - and the next save
  // wrote it without one. openProject now waits for the editor (at most 15 s).
  const editorWaiters = [];
  const editorReady = () => (editor ? Promise.resolve() : new Promise((r) => { editorWaiters.push(r); setTimeout(r, 15000); }));
  const drawSoon = () => { if (editor) editor.drawSoon(); };
  const draw = () => { if (editor) editor.draw(); };
  const seek = (t) => { if (editor) editor.seek(t); };
  const dur = () => (editor ? editor.duration() : 1);
  const peaks = () => (editor ? editor.peaks() : null);
  // the Studio's own keys (the editor adds play / split / delete / undo)
  document.addEventListener('keydown', (e) => {
    if (!review.classList.contains('show')) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === 'e') { e.preventDefault(); openExport(); return; }
    if (e.key === 'Escape' && sheet.style.display !== 'none') { e.preventDefault(); closeSheet(); }
    const a = document.activeElement;
    if (e.key === '?' && !e.ctrlKey && !e.metaKey && !(a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable))) { e.preventDefault(); openKeys(); }
  });

  // ── "?" every key on one sheet (1.47; STUDIO_DESIGN 5) ─────────────────
  function openKeys() {
    if (typeof reviewOpen === 'undefined' || !reviewOpen) return;
    const mac = process.platform === 'darwin';
    const C = mac ? '⌘' : 'Ctrl';
    closeSheet();
    const box = el('div', 'st-sheet-box st-keys');
    const head = el('div', 'st-sheet-head');
    head.appendChild(el('b', '', tx('የቁልፍ ሰሌዳ አቋራጮች', 'Keyboard shortcuts')));
    head.appendChild(el('span', 'st-flex'));
    head.appendChild(btn('st-ico', '✕', tx('ዝጋ', 'Close'), closeSheet));
    box.appendChild(head);
    const groups = [
      [tx('ማጫወት', 'Playing'), [
        [['Space'], tx('አጫውት / አቁም', 'Play / pause')], [['L'], tx('አጫውት — እንደገና፦ 2×፣ 4×', 'Play — again: 2×, 4×')], [['K'], tx('አቁም', 'Stop')],
        [['J'], tx('1 ሰከንድ ወደኋላ (Shift፦ 5)', '1 second back (Shift: 5)')],
        [['←', '→'], tx('አንድ ፍሬም (Shift፦ 1 ሰከንድ)', 'One frame (Shift: 1 second)')], [['Home', 'End'], tx('መጀመሪያ / መጨረሻ', 'Start / end')]]],
      [tx('ማረም', 'Editing'), [
        [['S'], tx('በማጫወቻው ቦታ ቁረጥ (Split · Ctrl+B)', 'Split at the playhead (also Ctrl+B)')], [['Delete'], tx('የተመረጠውን አጥፋ', 'Delete what is selected')],
        [['Q', 'W'], tx('ከማጫወቻው በፊት / በኋላ ያለውን የክሊፑን ክፍል አጥፋ', 'Cut the clip before / after the playhead')],
        [['↑', '↓'], tx('ወደ ቀዳሚው / ቀጣዩ ቁርጥ', 'To the previous / next cut')],
        [['+', '−'], tx('ጊዜ መስመሩን አቅርብ / አርቅ (Shift+Z፦ ሁሉንም አሳይ)', 'Zoom the timeline in / out (Shift+Z: fit all)')],
        [[C, 'C'], tx('ቅዳ', 'Copy')], [[C, 'V'], tx('በማጫወቻው ቦታ ለጥፍ', 'Paste at the playhead')], [[C, 'D'], tx('ድገም (ከተመረጠው በኋላ)', 'Duplicate (right after it)')],
        [['Shift', 'Click'], tx('ብዙ ምረጥ', 'Select several')],
        [['M'], tx('🔖 ምልክት አድርግ / አንሳ (Shift+M፦ ወደሚቀጥለው)', '🔖 Add / remove a marker (Shift+M: go to the next)')],
        [['I', 'O'], tx('የሚላከው ክፍል መጀመሪያ / መጨረሻ (Alt+X፦ አጥፋ)', 'Start / end of the part to export (Alt+X: clear)')],
        [[C, 'Z'], tx('መልስ', 'Undo')], [[C, 'Y'], tx('እንደገና', 'Redo')]]],
      [tx('በጽሑፉ ውስጥ (ቃል ሲመረጥ)', 'In the script (a word selected)'), [   // 1.95.5: Ctrl+B / Ctrl+D mean something else here
        [[C, 'B'], tx('★ ቃሉን አጉላ', '★ Pop the word')], [[C, 'D'], tx('✂ ቃሉን ከቪዲዮው ቁረጥ', '✂ Cut the word from the video')],
        [['Enter'], tx('የተመረጠውን አርም', 'Fix the selected words')],
        [['F7'], tx('ቃላትን ፈትሽ — አጠራጣሪዎቹን አንድ በአንድ', 'Check words — the doubtful ones, one by one')],
        [mac ? ['⌘', 'Shift', 'Space'] : ['Ctrl', 'Space'], tx('በላቲን ፊደል አማርኛ መጻፍ (selam → ሰላም)', 'Type Amharic with Latin letters (selam → ሰላም)')]]],
      [tx('ሌላ', 'Other'), [
        [[C, 'E'], tx('ይላኩ (Export)', 'Export')], [['?'], tx('ይህ ገጽ', 'This sheet')], [['Esc'], tx('ዝጋ', 'Close')]]],
    ];
    groups.forEach(([name, rows]) => {
      box.appendChild(el('div', 'st-keys-h', name));
      rows.forEach(([keys, what]) => {
        const r = el('div', 'st-keys-row');
        const k = el('span', 'st-keys-k');
        keys.forEach((x, i) => { if (i) k.appendChild(document.createTextNode(keys.length === 2 && /^[JLI←→QW↑+]$|^Home$/.test(keys[0]) ? ' / ' : ' + ')); k.appendChild(el('kbd', '', x)); });
        r.appendChild(k);
        r.appendChild(el('span', '', what));
        box.appendChild(r);
      });
    });
    sheet.appendChild(box);
    sheet.style.display = '';
  }

  // ── projects ───────────────────────────────────────────────────────────
  const projDir = () => path.join(typeof USER_CAPTIONS_DIR !== 'undefined' ? USER_CAPTIONS_DIR : path.join(os.homedir(), 'Documents', 'AmharicCaptions'), 'Studio');
  const chosenVideo = () => (window.__amhAppChosen && window.__amhAppChosen()) || null;
  let lastSaved = '';
  // 1.95.4: never save a project half-opened. openProject waits for the
  // captions before the editor loads the edit; a save in that gap wrote the
  // file with no edit (the timeline lost) - or, from project to project, with
  // the previous project's timeline. And an edit that is on disk is never
  // replaced by "no edit" (the editor not built yet).
  let projOpening = false, openedWithEdit = '';   // (the video whose project had an edit)
  // 1.76: what was last made from the open project (the library shows it) and its own name
  let projDone = null, projTitle = '';
  window.__amhMarkDone = (kind) => {
    projDone = { kind, at: Date.now() };
    try { saveProject(true); } catch (e) {}
    if (kind !== 'srt') try { saveSettings({ finishWay: kind }); } catch (e) {}     // first on the finish page next time
    // 1.77: /funnel "Placed / saved" counted only the .srt; CapCut, DaVinci
    // and the finished video are the captions going out too.
    if (kind !== 'srt' && typeof track === 'function') track('placed');
  };
  function currentProject() {
    const c = chosenVideo();
    if (!c || typeof reviewCues === 'undefined') return null;
    const ed = editor ? editor.saveState() : null;
    // 1.88: an edit without captions is a project too
    if (!reviewCues.length && !(ed && ed.clips && ed.clips.length)) return null;
    return S.makeProject({ video: c.path, name: c.name, title: projTitle, done: projDone, duration: dur(), edit: ed, style: typeof STYLE !== 'undefined' ? STYLE : 'plain',
      styleOpts: typeof styleOpts === 'function' && typeof STYLE !== 'undefined' ? styleOpts(STYLE) : null, cues: reviewCues,
      group: groupUnknown || typeof CAP === 'undefined' ? null : { n: CAP === 'words' ? 1 : GROUP_SIZE, fmt: FORMAT },
      cleanup: window.__amhCuts ? window.__amhCuts.save() : null });
  }
  let saveFailed = false;
  function saveProject(force) {
    if (!review.classList.contains('show') || !reviewOpen || (typeof REVIEW_LIVE !== 'undefined' && REVIEW_LIVE)) return false;
    if (projOpening) return false;
    const p = currentProject();
    if (!p) return false;
    if (!p.edit && openedWithEdit && openedWithEdit === p.video) return false;
    const sig = JSON.stringify([p.cues, p.style, p.styleOpts, p.cleanup, p.edit]);
    // (the file already holds exactly this: saved, whatever failed before)
    if (sig === lastSaved && !force) { saveFailed = false; return false; }
    try {
      if (!fs.existsSync(projDir())) fs.mkdirSync(projDir(), { recursive: true });
      const text = JSON.stringify(p);
      writeSafe(path.join(projDir(), S.projectFileName(p.video)), text);
      lastSaved = sig;
      keepVersion(p, text, false);
      savedEl.textContent = '✓ ' + tx('ተቀምጧል', 'Saved');
      savedEl.title = '';
      saveFailed = false;
      return true;
    } catch (e) {
      savedEl.textContent = '⚠ ' + tx('አልተቀመጠም', 'Not saved');
      // 1.94.57: said once (not on every keystroke), with why - the small
      // "Not saved" alone was easy to miss before closing the project
      const r = S.fsReason(e);
      savedEl.title = tx(r.am, r.en);
      if (!saveFailed) failNote('ፕሮጀክቱ አልተቀመጠም', 'The project was not saved', e);
      saveFailed = true;
      return false;
    }
  }
  // 1.71: never half a project. The new text goes to <file>.tmp first and
  // then takes the old file's place in one step, so a power cut while saving
  // leaves the old project or the new one — never a broken file.
  function writeSafe(file, text) {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, text, { encoding: 'utf8' });
    fs.renameSync(tmp, file);
  }
  // 🕘 earlier versions: a copy every few minutes of work, the newest 10 kept
  const versionsDir = (video) => path.join(projDir(), 'versions', S.projectFileName(video).replace(/\.amhproj$/, ''));
  const lastVersionAt = {};
  function keepVersion(p, text, now) {
    const dir = versionsDir(p.video);
    const t = Date.now();
    if (!now && lastVersionAt[dir] && t - lastVersionAt[dir] < S.VERSION_EVERY) return;
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const names = fs.readdirSync(dir);
      const newest = S.versionsSorted(names)[0];
      // a project opened again: the clock starts from its newest copy
      if (!now && !lastVersionAt[dir] && newest && t - S.versionTime(newest) < S.VERSION_EVERY) { lastVersionAt[dir] = S.versionTime(newest); return; }
      writeSafe(path.join(dir, S.versionName(t)), text);
      lastVersionAt[dir] = t;
      S.versionsToDrop(fs.readdirSync(dir)).forEach((n) => { try { fs.unlinkSync(path.join(dir, n)); } catch (e) {} });
    } catch (e) {}
  }
  function listVersions(video) {
    const dir = versionsDir(video);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return []; }
    return S.versionsSorted(names).map((n) => ({ file: path.join(dir, n), at: S.versionTime(n) }));
  }
  // a project file that cannot be read (cut off by a crash): its .tmp, else
  // its newest readable version — the editor gets their work back
  function readProject(file, video) {
    const texts = [];
    const read = (f) => { try { return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; } catch (e) { return null; } };
    texts.push(read(file), read(file + '.tmp'));
    if (video) listVersions(video).forEach((v) => texts.push(read(v.file)));
    const r = S.firstProject(texts);
    return r ? r.p : null;
  }
  const ago = (ms) => {
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (m < 1) return tx('አሁን', 'just now');
    if (m < 60) return tx(m + ' ደቂቃ በፊት', m + ' min ago');
    const h = Math.round(m / 60);
    return h < 24 ? tx(h + ' ሰዓት በፊት', h + ' h ago') : new Date(ms).toLocaleDateString();
  };
  // 🕘 the sheet: open an earlier version (what is on screen now is kept as a version first)
  function openVersions() {
    const c = chosenVideo();
    if (!c || typeof reviewOpen === 'undefined' || !reviewOpen) return;
    saveProject(true);
    const list = listVersions(c.path);
    closeSheet();
    const box = el('div', 'st-sheet-box st-vers');
    const head = el('div', 'st-sheet-head');
    head.appendChild(el('b', '', '🕘 ' + tx('የቀድሞ ቅጂዎች', 'Earlier versions')));
    head.appendChild(el('span', 'st-flex'));
    head.appendChild(btn('st-ico', '✕', tx('ዝጋ', 'Close'), closeSheet));
    box.appendChild(head);
    box.appendChild(el('div', 'st-note', tx('ስቱዲዮው በየ5 ደቂቃው ስራዎን ይቀዳል (የመጨረሻዎቹ 10)። አንዱን ቢከፍቱ አሁን ያለውም እንደ ቅጂ ይቀመጣል።',
      'The Studio copies your work every 5 minutes (the last 10). Opening one keeps what you have now as a version too.')));
    if (!list.length) box.appendChild(el('div', 'st-note', tx('ገና ቅጂ የለም — ከጥቂት ደቂቃ ስራ በኋላ ይመጣል።', 'No versions yet — they come after a few minutes of work.')));
    list.forEach((v) => {
      const r = el('div', 'st-vrow');
      r.appendChild(el('span', 'st-vtime', new Date(v.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
      r.appendChild(el('span', 'st-vago', ago(v.at)));
      r.appendChild(el('span', 'st-flex'));
      r.appendChild(btn('st-btn', '↩ ' + tx('ይህን ክፈት', 'Open this'), '', async () => {
        const p = readProject(v.file, null);
        if (!p) { r.appendChild(el('span', 'st-warn', tx('ይህ ቅጂ ሊነበብ አልቻለም', 'This version cannot be read'))); return; }
        const now = currentProject();
        if (now) keepVersion(now, JSON.stringify(now), true);
        closeSheet();
        await openProject(p);
        saveProject(true);
      }));
      box.appendChild(r);
    });
    sheet.appendChild(box);
    sheet.style.display = '';
  }
  let saveTimer = 0;
  function saveSoon() { clearTimeout(saveTimer); savedEl.textContent = tx('እየተቀመጠ ነው…', 'Saving…'); saveTimer = setTimeout(() => {
    // 1.94.57: a FAILED save also returns false - it used to be shown as "✓ Saved"
    if (!saveProject() && !saveFailed) { savedEl.textContent = '✓ ' + tx('ተቀምጧል', 'Saved'); savedEl.title = ''; }
  }, 800); }
  setInterval(() => { saveProject(); syncHead(); }, 5000);
  review.addEventListener('input', saveSoon);
  function projectFor(videoPath) {
    try {
      const f = path.join(projDir(), S.projectFileName(videoPath));
      return readProject(f, videoPath);
    } catch (e) { return null; }
  }
  function listProjects() {
    let names = [];
    try { names = fs.readdirSync(projDir()).filter((n) => /\.amhproj$/.test(n)); } catch (e) { return []; }
    return S.recentProjects(names.map((n) => {
      let p = null;
      try { p = S.parseProject(fs.readFileSync(path.join(projDir(), n), 'utf8')); } catch (e) {}
      // a broken file: its newest readable version (the video is in its name only)
      if (!p) { try { const v = fs.readdirSync(path.join(projDir(), 'versions', n.replace(/\.amhproj$/, ''))); const nv = S.versionsSorted(v)[0]; if (nv) p = S.parseProject(fs.readFileSync(path.join(projDir(), 'versions', n.replace(/\.amhproj$/, ''), nv), 'utf8')); } catch (e) {} }
      return p;
    }), 8);
  }
  function listAllProjects() {
    let names = [];
    try { names = fs.readdirSync(projDir()).filter((n) => /\.amhproj$/.test(n)); } catch (e) { return []; }
    const out = [];
    names.forEach((n) => {
      let p = null;
      try { p = S.parseProject(fs.readFileSync(path.join(projDir(), n), 'utf8')); } catch (e) {}
      if (p) { p._file = n; out.push(p); }
    });
    return out;
  }
  async function openProject(p) {
    if (!p) return false;
    if (!fs.existsSync(p.video)) {
      renderRecent(tx('የዚህ ፕሮጀክት ቪዲዮ ተንቀሳቅሷል ወይም ተሰርዟል።', 'This project\'s video was moved or deleted.'));
      return false;
    }
    projOpening = true;
    try { return await openProjectNow(p); } finally { projOpening = false; }
  }
  async function openProjectNow(p) {
    await editorReady();
    openedWithEdit = p.edit && Array.isArray(p.edit.clips) && p.edit.clips.length ? p.video : '';
    if (window.__amhAppChoose) window.__amhAppChoose(p.video, true);
    projDone = p.done || null; projTitle = p.title || '';
    // 1.94.5: a template look comes back too (only the older styles did), and
    // a Plain the editor never chose does not replace the Studio's first look
    const LOOKS = typeof LOOK_LIST !== 'undefined' ? LOOK_LIST : (typeof STYLE_LIST !== 'undefined' ? STYLE_LIST : []);
    if (p.style && LOOKS.indexOf(p.style) >= 0 && !(typeof studioUnchosenPlain === 'function' && studioUnchosenPlain(p.style))) { STYLE = p.style; saveSettings({ style: p.style }); }
    // this project's own look (size, height, colours…): another project may
    // have changed the same style since (1.33)
    if (p.style && p.styleOpts && typeof loadSettings === 'function') {
      const all = loadSettings().styleOpts || {};
      all[p.style] = p.styleOpts;
      saveSettings({ styleOpts: all });
    }
    // and how its captions were grouped (older projects: not known)
    groupUnknown = !p.group;
    if (p.group) {
      CAP = p.group.n === 1 ? 'words' : 'grouped';
      if (p.group.n > 1) GROUP_SIZE = p.group.n;
      FORMAT = p.group.fmt;
      MAX_CHARS = FORMAT_CHARS[FORMAT];
    }
    const tmp = path.join(os.tmpdir(), 'amh_review_studio_' + Date.now() + '.srt');
    fs.writeFileSync(tmp, srtTextFromCues(p.cues.map((c) => ({ start: c.start, end: c.end, text: String(c.text).replace(/[*~]/g, '') }))), { encoding: 'utf8' });
    await openReview(tmp, p.name || 'captions', 0, { projectId: p.name });
    reviewCues = p.cues.map((c, i) => Object.assign({ _id: 'p' + i }, c));
    if (editor) editor.loadState(p.edit, p.cues);
    if (window.__amhCuts) window.__amhCuts.load(p.cleanup);
    const cp = currentProject();
    lastSaved = JSON.stringify([cp && cp.cues, p.style, p.styleOpts, cp && cp.cleanup, cp && cp.edit]);
    savedEl.textContent = '✓ ' + tx('ተቀምጧል', 'Saved');
    renderReview();
    if (typeof renderStyleStrip === 'function') renderStyleStrip();
    if (typeof schedulePreview === 'function') schedulePreview();
    return true;
  }

  // ── the sample project (1.94.58, S3) ─────────────────────────────────────
  // app/sample: 6 Common Voice Amharic sentences (CC0) over a drawn background,
  // and their captions from the clips' own transcripts (tools/make_sample.py).
  // The video is copied next to the user's projects (exports go next to it).
  const sampleSrc = () => { const d = (window.__AMH_APP__ || {}).appdir; return d ? path.join(d, 'sample') : ''; };
  const sampleHere = () => { try { const d = sampleSrc(); return !!d && fs.existsSync(path.join(d, 'amharic_sample.mp4')) && fs.existsSync(path.join(d, 'amharic_sample.json')); } catch (e) { return false; } };
  async function openSample() {
    const d = sampleSrc();
    const info = JSON.parse(fs.readFileSync(path.join(d, 'amharic_sample.json'), 'utf8'));
    const home = path.join(typeof USER_CAPTIONS_DIR !== 'undefined' ? USER_CAPTIONS_DIR : path.join(os.homedir(), 'Documents', 'AmharicCaptions'), 'Sample');
    if (!fs.existsSync(home)) fs.mkdirSync(home, { recursive: true });
    const video = path.join(home, tx('የአማርኛ ናሙና', 'Amharic sample') + '.mp4');
    if (!fs.existsSync(video)) fs.copyFileSync(path.join(d, 'amharic_sample.mp4'), video);
    const p = S.makeProject({ video, name: path.basename(video), duration: info.duration, cues: info.cues, edit: null,
      style: typeof STYLE !== 'undefined' ? STYLE : 'plain', group: { n: 3, fmt: typeof FORMAT !== 'undefined' ? FORMAT : null } });
    if (!(await openProject(p))) throw new Error(tx('ፕሮጀክቱ አልተከፈተም', 'the project did not open'));
    saveProject(true);
  }

  // ── home ───────────────────────────────────────────────────────────────
  const recent = el('div', 'card studio-recent');
  recent.id = 'studioRecent';
  const drop = $('appDrop');
  const dropCard = drop && drop.closest ? drop.closest('.card') : null;
  if (dropCard) {
    dropCard.classList.add('st-dropcard'); dropCard.after(recent);
    // 1.95.105: one green button on the home. Choosing a video starts the
    // model's download by itself, so its card is a calm row under the start card
    const mc = $('modelCard');
    if (mc) dropCard.after(mc);
  }
  // "Which editor do you use?" (1.38): asked once on the home screen; the
  // Studio then shows that editor's way first (CapCut: its projects card on
  // top, CapCut first in Export). One anonymous count per answer (/api/event).
  const EDITORS_NOW = () => [['capcut', 'CapCut'], ['davinci', 'DaVinci'], ['premiere', 'Premiere'], ['other', tx('ሌላ', 'Other')]];
  const editorNow = () => { try { return (typeof loadSettings === 'function' && loadSettings().editor) || ''; } catch (e) { return ''; } };
  const pickBox = el('div', 'card st-pick');
  if (dropCard) dropCard.after(pickBox);
  function renderPick() {
    const now = editorNow();
    pickBox.textContent = '';
    if (now) {
      const n = (EDITORS_NOW().find((e) => e[0] === now) || ['', now])[1];
      const line = el('div', 'st-sub st-pick-now', tx('ኤዲተርዎ፦ ', 'Your editor: ') + n + ' · ');
      line.appendChild(btn('st-link', tx('ቀይር', 'change'), '', () => { saveSettings({ editor: '' }); renderPick(); }));
      pickBox.appendChild(line);
      if (now === 'premiere') pickBox.appendChild(el('div', 'st-sub', tx('በPremiere ውስጥ፦ Window → Extensions → Amharic Captions Pro — ካፕሽኖቹ በቀጥታ ታይምላይኑ ላይ ይገባሉ።',
        'In Premiere: Window → Extensions → Amharic Captions Pro — the captions go straight onto the timeline.')));
      if (now === 'davinci') pickBox.appendChild(el('div', 'st-sub', tx('ለDaVinci፦ ⬆ ይላኩ → DaVinci — ኤዲቱ እንደ Timeline፣ ካፕሽኖቹ እንደ ተራ Subtitle ጽሑፍ ይገባሉ።',
        'For DaVinci: ⬆ Export → DaVinci — your edit comes in as a timeline, the captions as plain subtitles.')));
      document.documentElement.classList.toggle('amh-ed-capcut', now === 'capcut');
      if (typeof syncSend === 'function') syncSend();
      if (!listProjects().length) renderRecent();
      return;
    }
    pickBox.appendChild(el('div', 'st-home-h', tx('በየትኛው ኤዲተር ይሰራሉ?', 'Which editor do you use?')));
    const row = el('div', 'st-row st-pick-row');
    EDITORS_NOW().forEach(([id, name]) => row.appendChild(btn('st-btn', name, '', () => {
      saveSettings({ editor: id });
      if (typeof track === 'function') track('editor_' + id);
      renderPick();
      if (window.__amhCapCut && window.__amhCapCut.homeCard) window.__amhCapCut.homeCard();
    })));
    pickBox.appendChild(row);
  }
  renderPick();
  if (typeof i18nOnChange === 'function') i18nOnChange(() => setTimeout(renderPick, 0));
  // ── the project library (1.76) ──────────────────────────────────────────
  // Owner: "we only see the recent - nothing else". The home showed the 8
  // newest projects; older ones could not be found. Now: every project,
  // found by its name or by a word said in it, newest first in groups,
  // with what was made from it, and rename / show in folder / delete (↶).
  // 1.95.2 (owner: "too many recent"): the home shows the newest few, one
  // tidy grid; every project (groups, sort, more) is one click away
  const LIB = { q: '', sort: 'new', shown: 48, all: false };
  const LIB_FEW = 8;
  const libAgo = (ms) => {
    const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (m < 60) return m < 2 ? tx('አሁን', 'just now') : tx('ከ' + m + ' ደቂቃ በፊት', m + ' min ago');
    const h = Math.round(m / 60);
    if (h < 24) return tx('ከ' + h + ' ሰዓት በፊት', h + ' h ago');
    const d = Math.round(h / 24);
    return d === 1 ? tx('ትናንት', 'yesterday') : d < 30 ? tx('ከ' + d + ' ቀን በፊት', d + ' days ago') : new Date(ms).toLocaleDateString();
  };
  const GROUP_NAMES = () => ({ today: tx('ዛሬ', 'Today'), week: tx('በዚህ ሳምንት', 'This week'), month: tx('በዚህ ወር', 'This month'), older: tx('የቆዩ', 'Older') });
  const DONE_NAMES = () => ({ srt: tx('SRT ተቀምጧል', 'SRT saved'), video: tx('ቪዲዮ ተሰርቷል', 'Video made'), capcut: tx('ወደ CapCut ተልኳል', 'Sent to CapCut'), davinci: tx('ወደ DaVinci ተልኳል', 'Sent to DaVinci') });
  const libFold = (t) => (typeof amhFold === 'function' ? amhFold(t) : String(t || '').toLowerCase().replace(/\s+/g, ''));
  let libBody = null, libUndo = null, sortEl = null;
  function libRead(file) { return JSON.parse(fs.readFileSync(path.join(projDir(), file), 'utf8')); }
  function libWrite(file, obj) { writeSafe(path.join(projDir(), file), JSON.stringify(obj)); }
  function libRename(p, nameEl) {
    const inp = el('input', 'st-lib-rename');
    inp.value = p.title || p.name || '';
    inp.setAttribute('data-amh-type', '1');
    nameEl.replaceWith(inp);
    inp.focus(); inp.select();
    let done = false;
    const save = (keep) => {
      if (done) return;
      done = true;
      const v = inp.value.trim();
      if (keep && v && v !== (p.title || p.name)) {
        try { const o = libRead(p._file); o.title = v; libWrite(p._file, o); } catch (e) { failNote('ስሙ አልተቀየረም', 'The name was not changed', e); }
      }
      renderRecent();
    };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(true); } else if (e.key === 'Escape') { e.preventDefault(); save(false); } });
    inp.addEventListener('blur', () => save(true));
    inp.addEventListener('click', (e) => e.stopPropagation());
  }
  // a project goes to Studio/.trash (never erased); ↶ brings it back
  function libDelete(p) {
    const trash = path.join(projDir(), '.trash');
    try {
      if (!fs.existsSync(trash)) fs.mkdirSync(trash, { recursive: true });
      fs.renameSync(path.join(projDir(), p._file), path.join(trash, p._file));
    } catch (e) { return; }
    libUndo = { file: p._file, name: p.title || p.name, t: Date.now() };
    renderRecent();
    setTimeout(() => { if (libUndo && Date.now() - libUndo.t >= 9000) { libUndo = null; renderRecent(); } }, 9200);
  }
  function libRestore() {
    if (!libUndo) return;
    try { fs.renameSync(path.join(projDir(), '.trash', libUndo.file), path.join(projDir(), libUndo.file)); } catch (e) {
      failNote('ፕሮጀክቱ አልተመለሰም — በ Studio/.trash ውስጥ ነው', 'The project did not come back — it is in Studio/.trash', e);
    }
    libUndo = null;
    renderRecent();
  }
  // the video was moved: point the project at its new place
  function libRelink(p) {
    let np = null;
    try { np = APP.call('dialog', ['open', tx('ቪዲዮውን ይፈልጉ፦ ', 'Find the video: ') + (p.name || '')]); } catch (e) {}
    if (!np) return;
    try {
      const o = libRead(p._file);
      o.video = np;
      const nf = S.projectFileName(np);
      libWrite(nf, o);
      if (nf !== p._file) fs.unlinkSync(path.join(projDir(), p._file));
    } catch (e) { failNote('ፕሮጀክቱ ከአዲሱ ቦታ ጋር አልተገናኘም', 'The project was not pointed at the new place', e); }
    renderRecent();
  }
  function libMenu(p, card, nameEl, anchor) {
    document.querySelectorAll('.st-lib-menu').forEach((m) => m.remove());
    const m = el('div', 'st-lib-menu');
    const item = (t, fn) => { const b = btn('st-lib-mi', t, '', (e) => { if (e && e.stopPropagation) e.stopPropagation(); m.remove(); fn(); }); m.appendChild(b); };
    item('✎ ' + tx('ስም ቀይር', 'Rename'), () => libRename(p, nameEl));
    if (fs.existsSync(p.video)) item('📂 ' + tx('ቪዲዮውን በአቃፊው አሳይ', 'Show the video in its folder'), () => { try { APP.call('reveal', [p.video]); } catch (e) {} });
    item('🗑 ' + tx('አጥፋ', 'Delete'), () => libDelete(p));
    card.appendChild(m);
    const off = (e) => { if (!m.contains(e.target) && e.target !== anchor) { m.remove(); document.removeEventListener('mousedown', off, true); } };
    setTimeout(() => document.addEventListener('mousedown', off, true), 0);
  }
  function libCard(p) {
    const missing = !fs.existsSync(p.video);
    const card = btn('studio-proj st-lib-card' + (missing ? ' missing' : ''), '', '', () => { if (!missing) openProject(p); else libRelink(p); });   // 1.94.4: a moved video — the click finds it (it did nothing)
    const pic = el('div', 'st-thumb');
    const img = el('img'); img.alt = '';
    pic.appendChild(img);
    if (p.duration) pic.appendChild(el('span', 'st-thumb-len', S.fmtClock(p.duration)));
    if (p.done && DONE_NAMES()[p.done.kind]) pic.appendChild(el('span', 'st-thumb-tag', '✓ ' + DONE_NAMES()[p.done.kind]));
    card.appendChild(pic);
    const info = el('div', 'st-pmeta');
    const nameEl = el('b', '', p.title || p.name || S.projectFileName(p.video));
    info.appendChild(nameEl);
    const nClips = p.edit && Array.isArray(p.edit.clips) ? p.edit.clips.length : 0;
    info.appendChild(el('span', '', (p.cues.length ? p.cues.length + ' ' + tx('ካፕሽኖች', 'captions') : '✂ ' + nClips + ' ' + tx('ክሊፕ', nClips === 1 ? 'clip' : 'clips')) + ' · ' + libAgo(p.at || 0)));
    if (p._hit && p._hit.by === 'words') {
      const q = el('span', 'st-lib-hit', '“' + p._hit.text.slice(0, 90) + '”');
      info.appendChild(q);
    }
    if (missing) {
      const w = el('span', 'st-lib-missing', '⚠ ' + tx('ቪዲዮው ተንቀሳቅሷል ወይም ተሰርዟል', 'The video was moved or deleted') + ' · ');
      w.appendChild(btn('st-link', '📂 ' + tx('ፈልግ', 'Find it'), '', (e) => { if (e && e.stopPropagation) e.stopPropagation(); libRelink(p); }));
      info.appendChild(w);
    }
    card.appendChild(info);
    const more = btn('st-lib-more', '⋯', tx('ተጨማሪ', 'More'), (e) => { if (e && e.stopPropagation) e.stopPropagation(); libMenu(p, card, nameEl, more); });
    card.appendChild(more);
    if (!missing) thumbFor(p.video, img);
    return card;
  }
  function renderLibBody(all) {
    if (!libBody) return;
    libBody.textContent = '';
    if (libUndo) {
      const u = el('div', 'st-lib-undo', '🗑 ' + tx('ተሰርዟል፦ ', 'Deleted: ') + libUndo.name + ' · ');
      u.appendChild(btn('st-link', '↶ ' + tx('መልስ', 'Undo'), '', libRestore));
      libBody.appendChild(u);
    }
    const list = S.libraryList(all, LIB.q, LIB.sort, libFold);
    if (!list.length) { libBody.appendChild(el('div', 'st-note', tx('ምንም አልተገኘም።', 'Nothing found.'))); return; }
    const few = !LIB.all && !LIB.q;
    libBody.classList.toggle('st-lib-few', few);
    if (sortEl) sortEl.style.display = few ? 'none' : '';
    if (few) {
      const grid = el('div', 'studio-grid');
      list.slice(0, LIB_FEW).forEach((p) => grid.appendChild(libCard(p)));
      libBody.appendChild(grid);
      if (list.length > LIB_FEW) libBody.appendChild(btn('st-btn st-lib-moreall', tx('ሁሉንም ፕሮጀክቶች ይዩ', 'See all projects') + ' (' + list.length + ')', '', () => { LIB.all = true; renderLibBody(all); }));
      return;
    }
    const groups = LIB.sort === 'new' && !LIB.q ? S.libraryGroups(list) : [{ key: '', items: list }];
    let left = LIB.shown;
    groups.forEach((g) => {
      if (left <= 0) return;
      if (g.key) libBody.appendChild(el('div', 'st-lib-group', GROUP_NAMES()[g.key] + ' · ' + g.items.length));
      const grid = el('div', 'studio-grid');
      g.items.slice(0, left).forEach((p) => grid.appendChild(libCard(p)));
      left -= g.items.length;
      libBody.appendChild(grid);
    });
    if (list.length > LIB.shown) {
      libBody.appendChild(btn('st-btn st-lib-moreall', tx('ተጨማሪ አሳይ', 'Show more') + ' (' + (list.length - LIB.shown) + ')', '', () => { LIB.shown += 48; renderLibBody(all); }));
    }
    if (LIB.all && !LIB.q && list.length > LIB_FEW) libBody.appendChild(btn('st-link st-lib-less', '↑ ' + tx('አዲሶቹን ብቻ አሳይ', 'Show only the newest'), '', () => { LIB.all = false; LIB.shown = 48; renderLibBody(all); recent.scrollIntoView({ block: 'nearest' }); }));
  }

  function renderRecent(note) {
    const items = listProjects();
    recent.textContent = '';
    recent.style.display = '';
    document.documentElement.classList.toggle('amh-has-proj', !!items.length);   // 1.95.2 a returning editor: a slim start card
    if (!items.length) {               // a new user: the start card says it all
      // 1.95.94 (owner: remove what is not the main purpose): the three
      // "How it works" cards only repeated the start card - gone
      // 1.94.58 (S3): a first project without a video of their own - the
      // sample's captions come with it (no minutes used, nothing to wait for)
      if (sampleHere()) {
        const row = el('div', 'st-sample');
        const go = btn('st-btn', '▶ ' + tx('በናሙና ቪዲዮ ይሞክሩ', 'Try it with a sample video'), '', async () => {
          go.disabled = true;
          try { await openSample(); } catch (e) { failNote('ናሙናው አልተከፈተም', 'The sample did not open', e); go.disabled = false; }
        });
        row.appendChild(go);
        row.appendChild(el('span', 'st-note', tx('20 ሰከንድ · ካፕሽኑ ዝግጁ ነው · በነጻ', '20 s · captions ready · free')));
        recent.appendChild(row);
      }
      return;
    }
    const all = listAllProjects();
    const head = el('div', 'st-lib-head');
    head.appendChild(el('span', 'st-home-h', tx('ፕሮጀክቶችዎ', 'Your projects') + ' · ' + all.length));
    head.appendChild(el('span', 'st-flex'));
    const q = el('input', 'st-lib-q');
    q.type = 'text'; q.value = LIB.q;
    q.setAttribute('data-amh-type', '1');
    q.placeholder = tx('በስም ወይም በተነገረ ቃል ፈልግ…', 'Search by name or by a word said…');
    let qt = 0;
    q.addEventListener('input', () => { clearTimeout(qt); qt = setTimeout(() => { LIB.q = q.value; LIB.shown = 48; renderLibBody(all); }, 160); });
    head.appendChild(q);
    const sort = el('select', 'st-lib-sort');
    [['new', tx('አዲሶቹ መጀመሪያ', 'Newest first')], ['old', tx('የቆዩት መጀመሪያ', 'Oldest first')], ['name', tx('በስም', 'By name')]].forEach(([v, t]) => {
      const o = el('option', '', t); o.value = v; if (v === LIB.sort) o.selected = true; sort.appendChild(o);
    });
    sort.addEventListener('change', () => { LIB.sort = sort.value; renderLibBody(all); });
    head.appendChild(sort);
    sortEl = sort;
    recent.appendChild(head);
    if (note) recent.appendChild(el('div', 'hint studio-note', note));
    libBody = el('div', 'st-lib');
    recent.appendChild(libBody);
    renderLibBody(all);
  }

  // a frame of each video for the home's cards (1.45): made once with ffmpeg,
  // one at a time in the background, kept in Studio/thumbs
  const thumbQ = [];
  let thumbBusy = false;
  function thumbFor(video, img) {
    const f = path.join(projDir(), 'thumbs', S.projectId(video) + '.jpg');
    const show = () => { try { img.src = APP.call('media', [f]); img.parentNode.classList.add('has'); } catch (e) {} };
    if (fs.existsSync(f)) { show(); return; }
    thumbQ.push({ video, f, show });
    nextThumb();
  }
  function nextThumb() {
    if (thumbBusy || !thumbQ.length || typeof FFMPEG === 'undefined') return;
    const t = thumbQ.shift();
    if (fs.existsSync(t.f)) { t.show(); nextThumb(); return; }
    thumbBusy = true;
    try { if (!fs.existsSync(path.dirname(t.f))) fs.mkdirSync(path.dirname(t.f), { recursive: true }); } catch (e) {}
    const grab = (at, then) => execFile(FFMPEG, ['-v', 'error', '-y', '-ss', at, '-i', t.video, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', t.f],
      { timeout: 20000 }, () => (fs.existsSync(t.f) ? then(true) : then(false)));
    grab('1', (ok) => {
      const done = () => { thumbBusy = false; if (fs.existsSync(t.f)) t.show(); nextThumb(); };
      if (ok) done(); else grab('0', done);       // a video shorter than 1 s
    });
  }

  // ── drop a video → the work starts (or its project opens) ─────────────
  let running = false;
  // 1.88: the Studio is an editor first. A chosen video opens straight in the
  // editor (nothing is transcribed); 📝 Transcribe in the text column makes
  // the captions when the editor wants them (Premiere users make theirs in
  // the panel). A project of its own is opened as it was left.
  window.__amhOnChosen = (c) => {
    if (!c || running || reviewOpen) return;
    // 1.95.128: Python or ffmpeg is gone (an antivirus): an empty black editor
    // opened. The home says it, with the 🔧 button.
    if (typeof RUNTIME !== 'undefined' && !RUNTIME && typeof engineFixOffered === 'function' && engineFixOffered()) {
      engineMissing();
      const box = $('runFix');
      if (box && box.scrollIntoView) box.scrollIntoView({ block: 'center' });
      return;
    }
    const p = projectFor(c.path);
    if (p && (p.cues.length || (p.edit && Array.isArray(p.edit.clips) && p.edit.clips.length))) { openProject(p); return; }
    projDone = null; projTitle = '';
    openNew(c);
  };
  async function openNew(c) {
    // 1.94.5: a new video is grouped the editor's way (or 3 words), not the
    // way the project opened before it was (older projects: 1 word)
    try {
      const st = loadSettings();
      CAP = st.cap || 'grouped';
      GROUP_SIZE = st.group || 3;
    } catch (e) {}
    running = true;
    // 1.95.73: a broken file is said here; it opened an empty editor with two errors
    try {
      const ed = window.__amhEditor;
      if (ed && ed.readable && !(await ed.readable(c.path))) {
        running = false;
        failNote('ይህ ፋይል ሊከፈት አልቻለም፦ ' + c.name + ' — ሌላ ቪዲዮ ይምረጡ።', 'This file could not be opened: ' + c.name + '. Please choose another video.');
        return;
      }
    } catch (e) {}
    try {
      if (typeof lastCues !== 'undefined') lastCues = [];
      const tmp = path.join(os.tmpdir(), 'amh_review_studio_' + Date.now() + '.srt');
      fs.writeFileSync(tmp, '', { encoding: 'utf8' });
      await openReview(tmp, c.name, 0, { projectId: c.name });
      reviewCues = [];
    } finally { running = false; }
    // 1.94.3: a new video from the home screen — the captions start by
    // themselves once the editor is ready (the Media card shows ⏳ and ■ Stop)
    autoCaptions(c.path);
  }
  // 1.94.8: wait until the editor shows THIS video. After another project and
  // Home, the editor still held the old project for a moment ("built", with
  // its captions), so the second video of a session never started by itself.
  function autoCaptions(want) {
    let tries = 0;
    const norm = (x) => String(x || '').split(String.fromCharCode(92)).join('/').toLowerCase();
    const t = setInterval(() => {
      const ed = window.__amhEditor;
      const st = ed && ed.state ? ed.state() : null;
      const ms = st && st.media ? Object.keys(st.media).map((k) => st.media[k]) : [];
      const here = ms.length === 1 && norm(ms[0] && ms[0].path) === norm(want);
      if (st && st.built && here) {
        clearInterval(t);
        const have = ((typeof reviewCues !== 'undefined' && reviewCues) || []).filter((q) => String(q.text || '').trim()).length;
        if (!have && ed.transcribeAll) ed.transcribeAll();
        // 1.94.8: this video's captions were made before — say they are here
        else if (have && ed.captionsReady) ed.captionsReady(have);
      } else if (++tries > 100) clearInterval(t);
    }, 200);
  }
  window.__amhOpenLicense = () => openLicense();
  // 1.94.15: the old "next step" bar (startTranscribe / watchRun / readyBar)
  // was never shown after the Studio became an editor first. The live
  // captions-ready toast in studio_edit.js carries that guidance now.
  function goHome() {
    closeSheet();
    if (running) return;
    if (reviewOpen) { saveProject(true); closeReview(); }
    groupUnknown = false;              // (after saving: an older project stays "not known")
    review.classList.remove('show', 'st-working');
    renderRecent();
    if (window.__amhAppRenderDrop) window.__amhAppRenderDrop();
  }
  function afterOpen() {
    if (editor) editor.open();
    relabel();
    showTab(tabNow);
    setTimeout(drawSoon, 50);
  }
  new MutationObserver(() => {
    if (review.classList.contains('show')) {
      if (editor) editor.shown();
      if (reviewOpen) afterOpen();
    } else { renderRecent(); }
  }).observe(review, { attributes: true, attributeFilter: ['class'] });
  const listObs = $('reviewList');
  if (listObs) new MutationObserver(() => { syncHead(); drawSoon(); }).observe(listObs, { childList: true });

  relabel();
  renderRecent();
  showTab('style');
  // the CapCut / DaVinci scripts load after this one: their Send button then
  window.addEventListener('DOMContentLoaded', () => syncSend());
  window.addEventListener('load', () => syncSend());
  if (window.__amhAppRenderDrop) window.__amhAppRenderDrop();
  // a video dropped on the desktop shortcut: start as soon as Generate can run
  const given = ((window.__AMH_APP__ || {}).files || [])[0];
  if (given) {
    let tries = 0;
    const t = setInterval(() => {
      const r = $('runBtn');
      const ready = r && !r.disabled;
      if (ready || ++tries > 60) { clearInterval(t); const c = chosenVideo(); if (ready && c) window.__amhOnChosen(c); }
    }, 250);
  }
  window.__amhStudio = { draw, drawSoon, saveProject, saveSoon, listProjects, openProject, renderRecent, openExport, closeSheet, showTab, regroup, goHome, openSample, sampleHere,
    addTab: (id, label, pane) => { addTab(id, label, pane); relabel(); showTab(tabNow); }, overlays, seek, dur, peaks,
    attachEditor: (e) => { editor = e; if (e.onQueue) e.onQueue(onQueue); editorWaiters.splice(0).forEach((r) => r()); }, relabel, savedEl, projDir, chosenVideo, tx, thumbFor, openKeys };
})();
