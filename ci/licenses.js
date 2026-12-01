#!/usr/bin/env node
'use strict';
// "Açık kaynak lisansları" sayfasının verisini üretir:
//   src/renderer/licenses.js                    masaüstü: Melid + Electron + package.json'daki çalışma zamanı bağımlılıkları (ağacın tamamı)
//   android/app/src/main/assets/www/licenses.js Android: Melid + xterm + JSch (+ JZlib, jBCrypt) + BouncyCastle + JetBrains Mono
// Bağımlılık değişince çalıştırın: node ci/licenses.js   (test/licenses.test.js güncel olup olmadığını denetler)
// Android jar'ları android/coretest/.lib'den okunur (bash android/coretest/run.sh indirir); yoksa önceki Android metinleri korunur.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const NM = path.join(ROOT, 'node_modules');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const LICENSE_FILES = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;
function licenseText(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return ''; }
  const files = names.filter((n) => LICENSE_FILES.test(n)).sort();
  return files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n').trim()).join('\n\n');
}
const licenseName = (j) => (typeof j.license === 'string' ? j.license : j.license?.type || (j.licenses || []).map((x) => x.type || x).join(' OR ') || 'Bilinmiyor');

// Node çözümleme kuralıyla paket klasörü: önce kendi node_modules'u, sonra üst klasörlerinki
function resolvePkg(name, fromDir) {
  for (let d = fromDir; ; d = path.dirname(d)) {
    const p = path.join(d, 'node_modules', name, 'package.json');
    if (fs.existsSync(p)) return path.dirname(p);
    if (d === ROOT || d === path.dirname(d)) return null;
  }
}

function desktopDeps() {
  const out = new Map();
  const visit = (name, fromDir, optional) => {
    const dir = resolvePkg(name, fromDir);
    if (!dir) {
      if (!optional) throw new Error(`Bağımlılık bulunamadı: ${name} (npm ci çalıştırın)`);
      return; // başka platformun hazır ikilisi (ör. @lydell/node-pty-win32-x64): ana paketin lisansıyla aynı
    }
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    // Platforma özgü hazır ikili paketler (os/cpu alanlı): her makinede farklı kurulur, lisansı ana paketinkiyle aynı
    if (optional && (j.os || j.cpu)) return;
    const key = `${j.name}@${j.version}`;
    if (out.has(key)) return;
    out.set(key, { name: j.name, version: j.version, license: licenseName(j), url: repoUrl(j), text: licenseText(dir) });
    for (const d of Object.keys(j.dependencies || {})) visit(d, dir, false);
    for (const d of Object.keys(j.optionalDependencies || {})) visit(d, dir, true);
  };
  for (const d of Object.keys(pkg.dependencies || {})) visit(d, ROOT, false);
  for (const d of Object.keys(pkg.optionalDependencies || {})) visit(d, ROOT, true);
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}
function repoUrl(j) {
  const r = typeof j.repository === 'string' ? j.repository : j.repository?.url;
  const u = (j.homepage || r || '').replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://').replace(/^github:/, 'https://github.com/');
  return /^https?:\/\//.test(u) ? u : '';
}

const self = () => ({ name: 'Melid', version: '', license: 'MIT', url: 'https://github.com/abdulsamedkayaduman/melid', text: fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8').trim() });

function electron() {
  const dir = path.join(NM, 'electron');
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return { name: 'Electron', version: j.version, license: 'MIT', url: 'https://www.electronjs.org',
    note: 'Chromium ve Node.js içerir; onların lisansları uygulama klasöründeki LICENSES.chromium.html dosyasındadır.', text: licenseText(dir) };
}

const BC_TEXT = `Copyright (c) 2000-2023 The Legion of the Bouncy Castle Inc. (https://www.bouncycastle.org)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

function gradleVersion(group) {
  const g = fs.readFileSync(path.join(ROOT, 'android/app/build.gradle'), 'utf8');
  const m = new RegExp(`implementation '${group.replace(/[.]/g, '\\.')}:([^']+)'`).exec(g);
  return m ? m[1] : '';
}
function jarText(jar, entry) {
  try { return execFileSync('unzip', ['-p', jar, entry], { encoding: 'utf8' }).replace(/\r\n/g, '\n').trim(); } catch { return ''; }
}

function androidDeps(prev) {
  const xterm = ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-web-links'].map((n) => {
    const dir = path.join(NM, n); const j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return { name: j.name, version: j.version, license: licenseName(j), url: repoUrl(j), text: licenseText(dir) };
  });
  const jv = gradleVersion('com.github.mwiede:jsch'); const bv = gradleVersion('org.bouncycastle:bcprov-jdk18on');
  const lib = path.join(ROOT, 'android/coretest/.lib');
  const jar = path.join(lib, `jsch-${jv}.jar`);
  const old = (name) => (prev || []).find((x) => x.name === name);
  let jsch = [];
  if (fs.existsSync(jar)) {
    jsch = [
      { name: 'JSch (mwiede)', version: jv, license: 'BSD-3-Clause', url: 'https://github.com/mwiede/jsch', text: jarText(jar, 'META-INF/LICENSE.txt') },
      { name: 'JZlib (JSch)', version: '', license: 'BSD-3-Clause', url: 'https://github.com/ymnk/jzlib', text: jarText(jar, 'META-INF/LICENSE.JZlib.txt') },
      { name: 'jBCrypt (JSch)', version: '', license: 'ISC', url: 'https://www.mindrot.org/projects/jBCrypt/', text: jarText(jar, 'META-INF/LICENSE.jBCrypt.txt') },
    ];
  } else {
    jsch = ['JSch (mwiede)', 'JZlib (JSch)', 'jBCrypt (JSch)'].map(old).filter(Boolean);
    if (jsch.length !== 3) throw new Error(`JSch ${jv} jar'ı yok (${jar}); önce bash android/coretest/run.sh ile indirin`);
    jsch[0] = { ...jsch[0], version: jv };
  }
  const bc = { name: 'Bouncy Castle', version: bv, license: 'MIT', url: 'https://www.bouncycastle.org', text: BC_TEXT };
  const font = { name: 'JetBrains Mono', version: '', license: 'OFL-1.1', url: 'https://www.jetbrains.com/lp/mono/',
    text: fs.readFileSync(path.join(ROOT, 'android/app/src/main/assets/www/fonts/OFL.txt'), 'utf8').replace(/\r\n/g, '\n').trim() };
  return [...xterm, ...jsch, bc, font];
}

const header = '// Bu dosya ci/licenses.js ile üretilir; elle düzenlemeyin. "Açık kaynak lisansları" sayfasının verisi.\nexport default ';
function write(file, list) {
  fs.writeFileSync(file, header + JSON.stringify(list, null, 1) + ';\n');
  console.log(`${path.relative(ROOT, file)}: ${list.length} bileşen`);
}
function readOld(file) {
  try { const s = fs.readFileSync(file, 'utf8'); return JSON.parse(s.slice(s.indexOf('['), s.lastIndexOf(']') + 1)); } catch { return null; }
}

module.exports = { desktopDeps };

if (require.main === module) {
  write(path.join(ROOT, 'src/renderer/licenses.js'), [self(), electron(), ...desktopDeps()]);
  const af = path.join(ROOT, 'android/app/src/main/assets/www/licenses.js');
  write(af, [self(), ...androidDeps(readOld(af))]);
}
