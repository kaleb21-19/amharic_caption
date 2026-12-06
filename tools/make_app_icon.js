// node tools/make_app_icon.js — app/amh.ico, the desktop icon of Amharic
// Captions Studio. 1.94.79: the AC brand mark (the same mark as the panel,
// the Studio and the website), from the brand kit's app-icon images in
// tools/brand/icon/icon-<size>.png. Every size Windows shows (16-256 px) is
// packed as a PNG image in one .ico; the small sizes are the kit's own
// drawings, so the mark stays crisp on the desktop and in the Start menu.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'tools', 'brand', 'icon');
// 1.94.80: the shortcuts use amh_ac.ico - a NEW file name, because Windows caches
// an icon by its path and kept showing the old logo for app\amh.ico. amh.ico is
// written too (same image) for anything that still points at it.
const OUT = path.join(ROOT, 'app', 'amh_ac.ico');
const OUT_OLD = path.join(ROOT, 'app', 'amh.ico');
const SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

function pngSize(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
}

const imgs = SIZES.map((n) => {
  const data = fs.readFileSync(path.join(DIR, 'icon-' + n + '.png'));
  const [w, h] = pngSize(data);
  if (w !== n || h !== n) throw new Error('icon-' + n + '.png is ' + w + 'x' + h);
  return { n, data };
});
const head = Buffer.alloc(6 + 16 * imgs.length);
head.writeUInt16LE(0, 0);           // reserved
head.writeUInt16LE(1, 2);           // 1 = icon
head.writeUInt16LE(imgs.length, 4);
let offset = head.length;
imgs.forEach((im, i) => {
  const e = 6 + 16 * i;
  head.writeUInt8(im.n >= 256 ? 0 : im.n, e);       // width (0 = 256)
  head.writeUInt8(im.n >= 256 ? 0 : im.n, e + 1);   // height
  head.writeUInt8(0, e + 2);                         // no palette
  head.writeUInt8(0, e + 3);
  head.writeUInt16LE(1, e + 4);                      // planes
  head.writeUInt16LE(32, e + 6);                     // bits per pixel
  head.writeUInt32LE(im.data.length, e + 8);
  head.writeUInt32LE(offset, e + 12);
  offset += im.data.length;
});
const ico = Buffer.concat([head].concat(imgs.map((im) => im.data)));
fs.writeFileSync(OUT, ico);
fs.writeFileSync(OUT_OLD, ico);
console.log('app/amh_ac.ico + app/amh.ico: ' + imgs.length + ' sizes, ' + Math.round(offset / 1024) + ' KB');
