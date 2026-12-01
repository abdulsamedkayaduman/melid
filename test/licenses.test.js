'use strict';
// "Açık kaynak lisansları" verisi (ci/licenses.js üretir) package.json bağımlılıklarıyla güncel mi; her bileşenin lisans metni var mı.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { desktopDeps } = require('../ci/licenses');

const read = (f) => { const s = fs.readFileSync(path.join(__dirname, '..', f), 'utf8'); return JSON.parse(s.slice(s.indexOf('['), s.lastIndexOf(']') + 1)); };
const desk = read('src/renderer/licenses.js');
const want = desktopDeps().map((x) => `${x.name}@${x.version}`).sort();
const have = desk.filter((x) => x.name !== 'Melid' && x.name !== 'Electron').map((x) => `${x.name}@${x.version}`).sort();
assert.deepEqual(have, want, 'src/renderer/licenses.js eski: node ci/licenses.js çalıştırın');
const ev = require('../node_modules/electron/package.json').version;
assert.equal(desk.find((x) => x.name === 'Electron').version, ev, 'Electron sürümü değişmiş: node ci/licenses.js çalıştırın');
const android = read('android/app/src/main/assets/www/licenses.js');
for (const x of [...desk, ...android]) assert.ok(x.text && x.text.length > 100, `${x.name}: lisans metni yok`);
for (const n of ['JSch (mwiede)', 'Bouncy Castle', 'JetBrains Mono', '@xterm/xterm']) assert.ok(android.some((x) => x.name === n), `Android listesinde ${n} yok`);
console.log(`OK lisanslar (masaüstü ${desk.length}, Android ${android.length} bileşen)`);
const gradle = fs.readFileSync(path.join(__dirname, '../android/app/build.gradle'), 'utf8');
for (const [n, g] of [['JSch (mwiede)', 'com.github.mwiede:jsch'], ['Bouncy Castle', 'org.bouncycastle:bcprov-jdk18on']]) {
  const v = new RegExp(`'${g}:([^']+)'`).exec(gradle)[1];
  assert.equal(android.find((x) => x.name === n).version, v, `${n} sürümü değişmiş: node ci/licenses.js çalıştırın`);
}
