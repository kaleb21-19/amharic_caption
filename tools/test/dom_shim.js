/*
 * dom_shim.js — a tiny no-dependency DOM for driving panel/js/main.js inside
 * Node's `vm` (exact same zero-dependency policy as test_panel.js). Implements
 * just enough of the DOM surface main.js touches; nothing more.
 *
 * Run:  const { makeDocument, makeLocalStorage } = require('./dom_shim.js');
 */
'use strict';

// 1.95.63 live bug: el.children is an HTMLCollection in a real panel, not an Array,
// so panel code that calls children.forEach() broke there while these tests passed.
// Panel code (run by vm, so its frames read "evalmachine") gets the real thing: these
// Array methods are missing. Test code keeps them, to read what the panel built.
class Kids extends Array { static get [Symbol.species]() { return Array; } }   // map/filter/slice give plain arrays
for (const m of ['forEach', 'map', 'filter', 'find', 'some', 'every', 'reduce', 'includes', 'findIndex', 'flatMap', 'join']) {
  const real = Array.prototype[m];
  Object.defineProperty(Kids.prototype, m, { configurable: true, writable: true, value: function (...args) {
    const caller = String(new Error().stack || '').split('\n')[2] || '';
    if (caller.includes('evalmachine')) throw new TypeError('children.' + m + ' is not a function (a real HTMLCollection has no ' + m + '; use Array.from)');
    return real.apply(this, args);
  } });
}
const kids = (a) => Kids.from(a || []);

class ClassList {
  constructor(el) { this.el = el; this._ = new Set(); }
  add(...cs) { cs.forEach((c) => this._.add(c)); }          // several at once, like a browser
  remove(...cs) { cs.forEach((c) => this._.delete(c)); }
  toggle(c, force) {
    const on = (force === undefined) ? !this._.has(c) : !!force;
    if (on) this._.add(c); else this._.delete(c);
    return on;
  }
  contains(c) { return this._.has(c); }
}

class El {
  constructor(tag, id) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.id = id || '';
    this.className = '';
    this.dataset = {};
    const style = { setProperty() {}, removeProperty() {} };
    this.style = new Proxy(style, {
      get: (t, k) => (k in t ? t[k] : ''),
      set: (t, k, v) => { t[k] = v; return true; },
    });
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.title = '';
    this.placeholder = '';
    this.type = '';
    this.accept = '';
    this.files = null;
    this.text = '';
    this.scrollTop = 0;
    this.scrollHeight = 0;
    this.children = kids();
    this.parentNode = null;
    this.listeners = {};
    this._cmp = null; // component/opaque tag for tests (e.g. 'textarea')
  }
  get classList() { return this._cl || (this._cl = new ClassList(this)); }
  get textContent() { return this._text === undefined ? '' : this._text; }
  set textContent(v) {
    this._text = String(v == null ? '' : v);
    this.children = kids(); // setting textContent clears child nodes
  }
  setAttribute(k, v) { this._attrs = this._attrs || {}; this._attrs[k] = String(v); }
  getAttribute(k) {
    if (this._attrs && k in this._attrs) return this._attrs[k];
    if (String(k).indexOf('data-') === 0) {
      const key = String(k).slice(5);
      return (key in this.dataset) ? this.dataset[key] : null;
    }
    return null;
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  // 1.94.59: before ref (or at the end), like the DOM
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i >= 0) this.children.splice(i, 0, child); else this.children.push(child);
    return child;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  addEventListener(type, fn, opts) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
    if (opts && opts.once) this._once = this._once || {}; // once handled in fire()
  }
  removeEventListener(type, fn) {
    const l = this.listeners[type];
    if (!l) return;
    const i = l.indexOf(fn);
    if (i >= 0) l.splice(i, 1);
  }
  fire(type, evt) {
    const handlers = (this.listeners[type] || []).slice();
    for (const fn of handlers) {
      fn(evt && evt.target ? evt : Object.assign({ target: this }, evt || {}));
    }
  }
  // Like a real click(): an event with preventDefault/stopPropagation.
  click() { this.fire('click', { target: this, preventDefault() {}, stopPropagation() {} }); }
  set setScrollTop(v) { this.scrollTop = v; }
  scrollIntoView() {}
  // keyboard focus, like a browser's document.activeElement (no focus events)
  focus() { const d = this._holder && this._holder.doc; if (d) d.activeElement = this; }
  blur() { const d = this._holder && this._holder.doc; if (d && d.activeElement === this) d.activeElement = d.body; }
  select() {}
  setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
  // ── minimal querySelector / querySelectorAll ─────────────────────────────
  _all() { // depth-first descendants
    const out = [];
    const walk = (node) => { for (const c of node.children) { out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  _match(sel) {
    const parts = sel.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!parts.length) return [];
    let pool = this._all();
    let i = 0;
    // Optional id anchor as the first token, e.g. '#healthList .row-check'.
    if (parts[0].charAt(0) === '#') {
      const anchor = pool.find((n) => (n.id || '').toLowerCase() === parts[0].slice(1));
      if (!anchor) return [];
      pool = [anchor].concat(anchor._all());
      i = 1;
    } else {
      // No anchor: qualify tokens against this element's own descendants.
      pool = [this];
    }
    for (; i < parts.length; i++) {
      const tok = parts[i];
      const next = [];
      for (const n of pool) {
        for (const c of n._all()) {
          let ok = false;
          if (tok.charAt(0) === '.') {
            ok = (c.className || '').split(/\s+/).includes(tok.slice(1));
          } else if (tok === 'span:first-child') {
            ok = c.tagName === 'SPAN' && c.parentNode &&
                 Array.from(c.parentNode.children).find((x) => x.tagName === 'SPAN') === c;
          } else {
            ok = c.tagName === tok.toUpperCase();
          }
          if (ok) next.push(c);
        }
      }
      pool = next;
      if (!pool.length) return [];
    }
    const seen = new Set(); const out = [];
    for (const n of pool) { if (!seen.has(n)) { seen.add(n); out.push(n); } }
    return out;
  }
  querySelectorAll(sel) { return this._match(sel); }
  querySelector(sel) { return this._match(sel)[0] || null; }
}

function makeLocalStorage() {
  const store = {};
  return {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    clear: () => { for (const k of Object.keys(store)) delete store[k]; },
    __keys: () => Object.keys(store),
    __raw: store,
  };
}

const KNOWN = [
  // brand + pills
  'fontPill', 'fontText', 'statusPill', 'statusText',
  // onboarding
  'onboard', 'onboardStart', 'healthList',
  // source / file
  'srcSeg', 'srcClip', 'srcWork', 'srcWhole',
  'choose', 'fileInput', 'picked',
  // style
  'capSeg', 'capWords', 'capGroup', 'groupSize', 'fmtSeg', 'fmtH', 'fmtV',
  'runBtn', 'cancelBtn', 'progBar', 'progLabel', 'progWrap', 'progTrack',
  // panel polish: collapsible option field, footer price, review labels
  'groupSizeField', 'fmtField', 'footPrice', 'footLicensed', 'footMore', 'footMoreBtn', 'reviewSub', 'healthTitle',
  // lite: one-time model download card
  'modelCard', 'modelBtn', 'modelBar', 'modelLabel',
  // update-available banner + what's-new card + footer check link
  'updateBanner', 'updateText', 'updateGo', 'updateLater', 'updateCheck', 'updBtn', 'autoUpdateToggle',
  'whatsNew', 'wnTitle', 'wnList', 'wnTry', 'wnClose', 'wnHint',
  // license
  'machineIdSection', 'machineIdDisplay', 'machineIdCopy', 'machineMismatch', 'machineUnsaved',
  'licensedNote', 'licenseInput', 'licenseActivate', 'licenseStatus', 'licenseAnswer', 'trialBanner',
  'licenseKeyField', 'licenseKeyOpen',
  'renewBox', 'renewTitle', 'renewSub', 'renewBtn', 'renewNote',
  'buyBtn', 'buyPending', 'bankDetails', 'bankBox', 'buyQrCard', 'buyQr', 'buyQrStatus', 'buyQrPc', 'buyQrClose',
  'revUndo', 'revMemory', 'memoryPanel',
  'revClient', 'clientPanel', 'revCleanup', 'revSilence', 'cleanupPanel', 'revZoom', 'zoomPanel',
  'srcLine', 'wpcSeg', 'wpc1', 'wpc2', 'wpc3', 'wpc4', 'wpc5', 'wpcField', 'capField',
  'reviewSteps', 'fontNote', 'fontNoteText', 'fontNoteBtn', 'fontNoteClose', 'zipWarn', 'customBar', 'customBack', 'edGrid', 'edUndo', 'edText', 'customPrev', 'customNext', 'customAt', 'toasts', 'textCutNote', 'textCutUndo', 'textCutMore', 'textCutList', 'revFollow', 'starTip', 'starTipText', 'starTipClose', 'runFix', 'stepText', 'stepStyle', 'stepPlace',
  // next-step card after a free caption
  'trialCard', 'tcGroup', 'tcBuy', 'tcLater', 'tcLeftText', 'tcCutText', 'tcLastTitle', 'runTips', 'tcMore', 'tcMoreTitle', 'tcMoreText', 'freeMinNote', 'updateNow', 'modelTgBox', 'modelTgWhy', 'modelTg',
  'freeMinBox', 'freeMinTitle', 'freeMinBtn', 'freeMinWait',
  'styleStrip', 'styleChips', 'styleMore', 'styleNote', 'styleCustom', 'styleCustomToggle', 'styleOpts', 'styleTabs', 'stylePreview', 'stylePreviewNote',
  'trialGate', 'trialGateClose', 'trialGateTitle', 'trialGateBody', 'trialGateBtn', 'trialGateWait', 'trialGateKey',
  'reportBox', 'reportBtn', 'reportStatus',
  'searchCard', 'searchHead', 'searchQ', 'searchStatus', 'searchVideo', 'searchResults', 'searchFolderBtn', 'searchPause',
  'feedbackLink', 'feedbackCard', 'feedbackText', 'feedbackTg', 'feedbackSend', 'feedbackCancel', 'feedbackStatus',
  'selCapBar',
  // logs
  'logDisc', 'logWrap', 'logBox',
  // footer
  'panelVersion', 'supportLink', 'diag', 'credits',
  // review overlay
  'review', 'reviewList', 'reviewCount', 'reviewAdd',
  'reviewExport', 'reviewDiscard', 'reviewBurn', 'reviewPlace',
  'burnStatus', 'burnFileInput',
  // misc
  'brandSub',
];

function makeDocument(tagFor) {
  const ids = {};
  const holder = {};
  const mk = (tag, id) => {
    const el = new El(tag, id);
    el._holder = holder;
    if (tagFor) el._cmp = tagFor(id);
    return el;
  };
  for (const id of KNOWN) ids[id] = mk('div', id);

  // stamped elements with the right tag/types so main.js behaves like the browser
  const stamp = {
    srcClip: ['button', 'clip'], srcWork: ['button', 'work'], srcWhole: ['button', 'whole'],
    capWords: ['button', 'words'], capGroup: ['button', 'grouped'],
    groupSize: ['input', null], fmtH: ['button', null], fmtV: ['button', null],
    fileInput: ['input', null], burnFileInput: ['input', null],
    licenseInput: ['input', null],
    runBtn: ['button', null], cancelBtn: ['button', null], choose: ['button', null],
    modelBtn: ['button', null],
    updateGo: ['button', null], updateLater: ['button', null],
    updBtn: ['button', null], updateCheck: ['a', null], wnTry: ['button', null], wnClose: ['button', null],
    wnHint: ['p', null],
    diag: ['a', null], credits: ['a', null], onboardStart: ['button', null],
    licenseActivate: ['button', null], machineIdCopy: ['button', null],
    buyBtn: ['button', null], bankDetails: ['a', null],
    revUndo: ['button', null], revMemory: ['button', null], revClient: ['button', null], revCleanup: ['button', null], revZoom: ['button', null], wpc1: ['button', null], wpc2: ['button', null], wpc3: ['button', null], wpc4: ['button', null], wpc5: ['button', null],
    stepText: ['button', null], stepStyle: ['button', null], stepPlace: ['button', null],
    tcGroup: ['button', null], tcBuy: ['button', null], tcLater: ['button', null], freeMinBtn: ['button', null], reportBtn: ['button', null], feedbackSend: ['button', null], feedbackCancel: ['button', null], feedbackText: ['textarea', null], feedbackTg: ['input', null],
    reviewAdd: ['button', null], reviewExport: ['button', null],
    reviewDiscard: ['button', null], reviewBurn: ['button', null],
    reviewPlace: ['button', null], reviewList: ['div', null],
    panelVersion: ['span', null], supportLink: ['a', null],
    machineIdDisplay: ['span', null], licenseStatus: ['span', null],
    fontText: ['span', null],
    wnTitle: ['span', null],
  };
  for (const id in stamp) {
    const [tag, ds] = stamp[id];
    ids[id].tagName = tag.toUpperCase();
    ids[id].type = (tag === 'input') ? 'text' : '';
    ids[id].accept = (id === 'fileInput') ? 'audio/*,video/*' : ((id === 'burnFileInput') ? 'video/*' : '');
    ids[id]._cmp = tagFor ? tagFor(id) : null;
    if (ds) ids[id].dataset.ds = ds; // positional dataset key set below
  }
  // segmented controls + health rows get their dataset keys
  ids.srcClip.dataset.src = 'clip'; ids.srcWork.dataset.src = 'work'; ids.srcWhole.dataset.src = 'whole';
  ids.capWords.dataset.cap = 'words'; ids.capGroup.dataset.cap = 'grouped';
  ids.srcSeg.appendChild(ids.srcClip); ids.srcSeg.appendChild(ids.srcWork); ids.srcSeg.appendChild(ids.srcWhole);
  ids.capSeg.appendChild(ids.capWords); ids.capSeg.appendChild(ids.capGroup);
  [1, 2, 3, 4, 5].forEach((n) => { ids['wpc' + n].dataset.wpc = String(n); ids.wpcSeg.appendChild(ids['wpc' + n]); });
  ids.reviewSteps.appendChild(ids.stepText); ids.reviewSteps.appendChild(ids.revCleanup); ids.reviewSteps.appendChild(ids.revZoom);
  ids.reviewSteps.appendChild(ids.stepStyle); ids.reviewSteps.appendChild(ids.stepPlace);
  ids.fmtH.dataset.fmt = 'h'; ids.fmtV.dataset.fmt = 'v';
  ids.fmtSeg.appendChild(ids.fmtH); ids.fmtSeg.appendChild(ids.fmtV);
  ids.fmtH.classList.add('active');
  ids.memoryPanel.style.display = 'none';
  ids.clientPanel.style.display = 'none';
  ids.cleanupPanel.style.display = 'none';
  ids.zoomPanel.style.display = 'none';
  ids.revMemory.style.display = 'none';
  ids.revUndo.style.display = 'none';
  // initial active states as in index.html
  ids.srcClip.classList.add('active');
  ids.capWords.classList.add('active');

  // health list rows (label span + state span), data-check like index.html
  for (const key of ['runtime', 'model', 'ffmpeg', 'python', 'font']) {
    const row = mk('div', '');
    row.className = 'row-check';
    row.dataset.check = key;
    const label = mk('span', '');
    const state = mk('span', '');
    state.className = 'state';
    row.appendChild(label);
    row.appendChild(state);
    ids.healthList.appendChild(row);
  }

  const registry = ids;
  const doc = {
    documentElement: mk('html', ''),
    body: mk('body', ''),
    _ids: registry,
    fonts: null,
    getElementById: (id) => registry[id] || null,
    createElement(tag) { return mk(tag, ''); },
    // 1.94.59: a text node, as an element whose textContent is the text (✔ Check words' caption line)
    createTextNode(text) { const n = mk('#text', ''); n.textContent = String(text); return n; },
    querySelectorAll(sel) { return doc.documentElement._match(sel); },
    _listeners: {},
    addEventListener(type, fn) { (doc._listeners[type] = doc._listeners[type] || []).push(fn); },
    removeEventListener() {},
    execCommand() { return true; },
  };
  holder.doc = doc;
  doc.activeElement = doc.body;
  // root the known elements under <body> so '#id button' style queries resolve
  doc.body.children = kids(KNOWN.map((id) => ids[id]));
  doc.documentElement.appendChild(doc.body);
  return doc;
}

module.exports = { makeDocument, makeLocalStorage, El };