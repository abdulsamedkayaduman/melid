'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, safeStorage, nativeTheme, nativeImage, powerMonitor, Notification, Menu, net: enet, session: esession } = require('electron');
const { validProxy, parsePac, proxyConnect, describe: describeProxy } = require('./proxy');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const crypto = require('crypto');
const { SshManager, expandHome, globMatcher } = require('./ssh-manager');
const { Store } = require('./store');
const { readSshConfig } = require('./sshconfig');
const importers = require('./importers');
const { TermLogger } = require('./termlog');
const keys = require('./keys');
const updater = require('./updater');
const { AccountSync, DEFAULT_SERVER, scanLan } = require('./sync');
const { Usage } = require('./usage');
const { T, setLang } = require('./i18n');
const { runSessions, runOne, execTask, statsTask } = require('./conncheck');
const { spawn, execFileSync } = require('child_process');
const { fileURLToPath } = require('url');

// İç ad eski kalır: işletim sistemi anahtarlığındaki şifreleme anahtarı ("SSHDeck Safe Storage") uygulama adına bağlı;
// değişirse kayıtlı parolalar çözülemez. Görünen ad (Melid) package.json productName ve pencere/menü metinlerinden gelir.
app.setName('SSHDeck');
migrateDataDir();

/** Veri klasörü Melid adını taşır; ilk açılışta eski SSHDeck klasörleri (ayarlar, oturum kayıtları) taşınır. */
function migrateDataDir() {
  const move = (from, to) => {
    try {
      if (fs.existsSync(to) || !fs.existsSync(from)) return;
      try { fs.renameSync(from, to); } catch { fs.cpSync(from, to, { recursive: true, preserveTimestamps: true }); fs.rmSync(from, { recursive: true, force: true }); }
      console.log(`Veri klasörü taşındı: ${from} -> ${to}`);
    } catch (e) { console.error(`Veri klasörü taşınamadı (${from}):`, e.message); }
  };
  const appData = app.getPath('appData');
  const userData = path.join(appData, 'Melid');
  move(path.join(appData, 'SSHDeck'), userData);
  app.setPath('userData', userData);
  // Oturum kayıtlarının varsayılan klasörü: yalnız kullanıcı başka bir klasör seçmediyse taşınır
  let customLogDir = '';
  try { customLogDir = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).logDir || ''; } catch {}
  if (!customLogDir) try { move(path.join(app.getPath('documents'), 'SSHDeck'), path.join(app.getPath('documents'), 'Melid')); } catch {}
}
let win = null;
let store = null;
let manager = null;
let account = null; // hesap eşitlemesi (sync.js)
let usage = null; // kullanım sayıları (usage.js)
const xferDir = new Map(); // aktarım tid -> yön (kullanım sayıları için)

// ---------- main -> renderer request/response (prompts, host keys) ----------
let reqSeq = 0;
const pending = new Map();
function uiRequest(kind, payload) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) return resolve(null);
    const id = ++reqSeq;
    pending.set(id, resolve);
    win.webContents.send('ui:request', { id, kind, payload });
  });
}
ipcMain.on('ui:response', (_e, { id, value }) => {
  const r = pending.get(id);
  if (r) { pending.delete(id); r(value); }
});

function send(ch, ...args) { if (win && !win.isDestroyed()) win.webContents.send(ch, ...args); }

// Host key prompts for the same host are serialized so parallel tabs don't ask twice.
const hostKeyLocks = new Map();
async function verifyHostKey({ host, port, type, fingerprint }) {
  const k = `${host}:${port}`;
  while (hostKeyLocks.has(k)) await hostKeyLocks.get(k);
  const known = store.hostKey(host, port);
  if (known && known.fingerprint === fingerprint) return true;
  let release;
  hostKeyLocks.set(k, new Promise((r) => { release = r; }));
  try {
    const ans = await uiRequest('hostkey', { host, port, type, fingerprint, changed: !!known, oldFingerprint: known && known.fingerprint });
    if (ans === 'trust') { store.trustHostKey(host, port, type, fingerprint); return true; }
    return ans === 'once';
  } finally { hostKeyLocks.delete(k); release(); }
}

// ---------- remote file editing ----------
const editWatchers = new Map(); // connId -> [watcher]
async function editRemote(connId, remotePath) {
  const dir = path.join(os.tmpdir(), 'melid-edit', crypto.randomBytes(4).toString('hex'));
  await fsp.mkdir(dir, { recursive: true });
  const local = path.join(dir, path.posix.basename(remotePath));
  await manager.fastGet(connId, remotePath, local);
  let timer = null; let lastMtime = (await fsp.stat(local)).mtimeMs;
  const w = fs.watch(dir, () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const st = await fsp.stat(local);
        if (st.mtimeMs === lastMtime) return;
        lastMtime = st.mtimeMs;
        await manager.fastPut(connId, local, remotePath);
        send('edit:event', connId, { path: remotePath, state: 'uploaded' });
      } catch (e) { send('edit:event', connId, { path: remotePath, state: 'error', error: e.message }); }
    }, 400);
  });
  if (!editWatchers.has(connId)) editWatchers.set(connId, []);
  editWatchers.get(connId).push(w);
  const err = await shell.openPath(local);
  if (err) throw new Error(err);
  return local;
}
function stopEdits(connId) {
  for (const w of editWatchers.get(connId) || []) { try { w.close(); } catch {} }
  editWatchers.delete(connId);
}

// ---------- local filesystem ----------
// Windows: sürücü kökünden yukarı çıkınca sanal "Bu Bilgisayar" (DRIVES) listesi gösterilir.
const DRIVES = 'Bu Bilgisayar';
async function listDrives() {
  const out = [];
  for (const c of 'CDEFGHIJKLMNOPQRSTUVWXYZAB') {
    try { await fsp.access(c + ':\\'); out.push({ name: c + ':', size: 0, mtime: 0, mode: 0, isDir: true, isLink: false }); } catch {}
  }
  return out;
}
async function localList(dir) {
  if (process.platform === 'win32' && dir === DRIVES) return listDrives();
  const names = await fsp.readdir(dir);
  const out = [];
  for (const name of names) {
    const p = path.join(dir, name);
    try {
      const l = await fsp.lstat(p);
      let st = l; const isLink = l.isSymbolicLink();
      if (isLink) { try { st = await fsp.stat(p); } catch {} }
      out.push({ name, size: st.size, mtime: st.mtimeMs, mode: st.mode, isDir: st.isDirectory(), isLink });
    } catch {}
  }
  return out;
}

// ---------- oturum kaydı ----------
const SSH_DIR = path.join(os.homedir(), '.ssh');
const allKeys = () => {
  const local = keys.listKeys(SSH_DIR);
  const have = new Set(local.map((k) => k.fingerprint));
  return [...local, ...store.publicSyncedKeys().filter((k) => !have.has(k.fingerprint))];
};

/**
 * Anahtarlı oturumun anahtarını bulur: keyPath dosyası yoksa (başka cihazdan gelen oturum) parmak iziyle
 * ~/.ssh'de, sonra hesaptan gelen anahtarlarda arar. Hesaptaki anahtar dosyaya yazılmaz, keyData olarak gider.
 */
function resolveKey(s) {
  if (!s || s.authType !== 'key' || !s.keyFp) return s;
  if (s.keyPath && fs.existsSync(expandHome(s.keyPath))) return s;
  const local = keys.listKeys(SSH_DIR).find((k) => k.fingerprint === s.keyFp && k.privatePath);
  if (local) return { ...s, keyPath: local.privatePath };
  const synced = store.syncedKey(s.keyFp);
  if (synced) return { ...s, keyPath: synced.name, keyData: synced.private, passphrase: s.passphrase || synced.passphrase };
  if (!s.keyPath) throw new Error('Bu oturumun SSH anahtarı bu bilgisayarda yok. Hesap ve eşitleme penceresinde "SSH anahtarlarını eşitle"yi bu bilgisayarda ve anahtarın olduğu cihazda açın.');
  return s;
}

const logger = new TermLogger();
// ---------- Proxy ----------
// SSH: oturumun proxyMode'u ('' genel ayar | 'none' | 'custom' + session.proxy) ya da genel ayar (settings.proxy:
// { type: 'none'|'system'|'http'|'socks5'|'socks4', host, port, username } + şifreli proxyPassword). 'system': işletim
// sisteminin proxy'si (Electron resolveProxy). Jump zincirinde ilk halkanın ayarı geçerli. Hepsi cihaza özgü.
async function resolveProxy(s) {
  if (!s) return null;
  if (s.proxyMode === 'none') return null;
  if (s.proxyMode === 'custom') return validProxy(s.proxy) ? { ...s.proxy, port: Number(s.proxy.port), password: s.proxyPassword || '' } : null;
  const g = store.settings.proxy || {};
  if (g.type === 'system') {
    try { return parsePac(await esession.defaultSession.resolveProxy(`https://${s.host}:${Number(s.port) || 22}`)); } catch { return null; }
  }
  return validProxy(g) ? { ...g, port: Number(g.port), password: store.proxyPassword() } : null;
}
const proxyActive = () => { const t = (store && store.settings.proxy || {}).type; return !!t && t !== 'none'; };
// Hesap eşitlemesi ve güncelleme: proxy ayarlıysa Chromium ağ katmanı (net.fetch, aşağıdaki setProxy), değilse Node fetch
const proxiedFetch = (url, opts) => (proxyActive() ? enet.fetch(url, opts) : fetch(url, opts));
function applyHttpProxy() {
  const g = store.settings.proxy || {};
  let cfg = { mode: 'direct' };
  if (g.type === 'system') cfg = { mode: 'system' };
  else if (validProxy(g)) cfg = { mode: 'fixed_servers', proxyRules: `${g.type}://${g.host.includes(':') ? `[${g.host}]` : g.host}:${Number(g.port)}`, proxyBypassRules: '<local>' };
  esession.defaultSession.setProxy(cfg).catch(() => {});
}
// HTTP proxy kimlik doğrulaması (eşitleme / güncelleme isteklerinde)
app.on('login', (event, _wc, _details, authInfo, callback) => {
  const g = store && store.settings.proxy;
  if (!authInfo || !authInfo.isProxy || !g || !g.username) return;
  event.preventDefault();
  callback(g.username, store.proxyPassword());
});

// SFTP yerel panelinin başlangıç dizini: oturumun kendi ayarı > grubun (en yakın üst grup) > tüm oturumlar > ev dizini.
// Hepsi cihaza özgü; bulunmayan klasör atlanır.
function startLocalDir(session) {
  const st = store.settings; const groups = st.groupLocalDirs || {};
  const cands = [session.localDir];
  for (let g = session.group || ''; g; g = g.includes('/') ? g.slice(0, g.lastIndexOf('/')) : '') cands.push(groups[g]);
  cands.push(st.localDir);
  for (const c of cands) {
    const p = c && expandHome(String(c).trim());
    try { if (p && fs.statSync(p).isDirectory()) return p; } catch { /* yok */ }
  }
  return undefined;
}
const logDir = () => expandHome(store.settings.logDir) || path.join(app.getPath('documents'), 'Melid', 'kayitlar');
function logShellData(connId, data, sid) {
  if (!store.settings.logEnabled) return;
  const c = manager.conns.get(connId);
  const s = c && c.session;
  if (!s) return; // bağlantı kapandıktan sonra gelen artık veri
  try {
    logger.write(`${connId}:${sid}`, data, { dir: logDir(), name: (s && (s.name || s.host)) || 'oturum', suffix: sid === 'main' ? '' : sid, strip: store.settings.logStrip !== false });
  } catch (e) {
    store.saveSettings({ logEnabled: false });
    send('app:toast', `Oturum kaydı durduruldu: ${e.message}`, 'err');
  }
}

// ---------- dosya önizleme ----------
const IMG_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml', avif: 'image/avif' };
async function localRead(p, max) {
  const st = await fsp.stat(p);
  if (st.isDirectory()) throw new Error('Bu bir klasör');
  const fh = await fsp.open(p, 'r');
  try {
    const len = Math.min(st.size, max);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    return { size: st.size, data: buf.subarray(0, bytesRead), truncated: st.size > bytesRead };
  } finally { await fh.close(); }
}
async function preview(read, p) {
  const ext = path.extname(p).slice(1).toLowerCase();
  const mime = IMG_MIME[ext];
  if (mime) {
    const r = await read(p, 15 * 1024 * 1024);
    if (r.truncated) return { kind: 'too-big', size: r.size };
    return { kind: 'image', size: r.size, dataUrl: `data:${mime};base64,${r.data.toString('base64')}` };
  }
  const r = await read(p, 512 * 1024);
  if (r.data.subarray(0, 8000).includes(0)) return { kind: 'binary', size: r.size };
  return { kind: 'text', size: r.size, text: r.data.toString('utf8'), truncated: r.truncated };
}

// ---------- klasör karşılaştırma (eşitleme) ----------
async function walkLocal(root, exclude) {
  const ex = globMatcher(exclude);
  const out = new Map();
  const walk = async (rel) => {
    const ents = await fsp.readdir(rel ? path.join(root, rel) : root, { withFileTypes: true });
    for (const e of ents) {
      if (ex(e.name)) continue;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { out.set(r, { isDir: true }); await walk(r); } else if (e.isFile()) {
        const st = await fsp.stat(path.join(root, r));
        out.set(r, { isDir: false, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) });
      }
    }
    if (out.size > 200000) throw new Error('Çok fazla dosya (200 000 sınırı)');
  };
  await walk('');
  return out;
}
// -> [{ rel, isDir, local: {size,mtime}|null, remote: ...|null, status: 'local-only'|'remote-only'|'local-newer'|'remote-newer'|'differs' }]
async function compareDirs(connId, localDir, remoteDir, exclude) {
  const [L, R] = await Promise.all([walkLocal(localDir, exclude), manager.walkRemote(connId, remoteDir, exclude)]);
  const out = [];
  for (const [rel, l] of L) {
    const r = R.get(rel);
    if (!r) { out.push({ rel, isDir: l.isDir, local: l, remote: null, status: 'local-only' }); continue; }
    if (l.isDir || r.isDir) {
      if (l.isDir !== r.isDir) out.push({ rel, isDir: l.isDir, local: l, remote: r, status: 'differs' });
      continue;
    }
    if (l.size === r.size && Math.abs(l.mtime - r.mtime) <= 1) continue;
    out.push({ rel, isDir: false, local: l, remote: r, status: l.mtime > r.mtime + 1 ? 'local-newer' : r.mtime > l.mtime + 1 ? 'remote-newer' : 'differs' });
  }
  for (const [rel, r] of R) if (!L.has(rel)) out.push({ rel, isDir: r.isDir, local: null, remote: r, status: 'remote-only' });
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

// ---------- native drag out to the OS (file manager, desktop, ...) ----------
const DRAG_ROOT = path.join(os.tmpdir(), 'melid-drag');
let dragIcon = null;
function getDragIcon() {
  if (!dragIcon) {
    dragIcon = nativeImage.createFromPath(path.join(__dirname, '..', '..', 'build', 'icon.png'));
    if (!dragIcon.isEmpty()) dragIcon = dragIcon.resize({ width: 32, height: 32 });
  }
  return dragIcon;
}
// Remote files must exist locally before the OS can take them: download into a temp dir first.
async function prepareDrag(connId, tid, items) {
  const dir = path.join(DRAG_ROOT, crypto.randomBytes(4).toString('hex'));
  await fsp.mkdir(dir, { recursive: true });
  const dsts = items.map((it) => path.join(dir, path.basename(it.name)));
  let result = null;
  const l = (id, info) => { if (id === connId && info.tid === tid && ['done', 'error', 'cancelled'].includes(info.state)) result = info; };
  manager.on('transfer', l);
  try { await manager.transfer(connId, { tid, direction: 'download', items: items.map((it, i) => ({ src: it.path, dst: dsts[i] })) }); } finally { manager.off('transfer', l); }
  if (result && result.state === 'done') return dsts;
  fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  if (result && result.state === 'cancelled') return null;
  throw new Error(result ? result.error : 'İndirilemedi');
}

/** Windows'ta oturum açmış kullanıcının adı ve SID'i (Xshell parolalarını çözmek için); başka sistemde null */
function windowsIdentity() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
    const m = /"([^"]*)","(S-[\d-]+)"/.exec(out);
    return m ? { user: os.userInfo().username || m[1], sid: m[2] } : null;
  } catch { return null; }
}

// Windows'ta Xshell oturumları: Belgeler\NetSarang Computer\<sürüm>\Xshell\Sessions (en yeni sürüm)
function xshellDefaultDir() {
  if (process.platform !== 'win32') return os.homedir();
  try {
    const base = path.join(app.getPath('documents'), 'NetSarang Computer');
    const vers = fs.readdirSync(base).filter((v) => /^\d+$/.test(v)).sort((a, b) => b - a);
    for (const v of vers) { const d = path.join(base, v, 'Xshell', 'Sessions'); if (fs.existsSync(d)) return d; }
  } catch {}
  return os.homedir();
}

// ---------- güncellemeler (updater.js) ----------
// Bu kurulum hangi paket türüyle güncellenir? null = kendiliğinden kurulamaz (geliştirme, deb vb.)
function installKind() {
  if (!app.isPackaged) return null;
  if (process.platform === 'win32') return process.env.PORTABLE_EXECUTABLE_FILE ? 'win-portable' : 'win-setup';
  if (process.platform === 'linux') {
    if (process.env.APPIMAGE) return 'linux-appimage';
    if (fs.existsSync('/usr/bin/pacman') && process.execPath.startsWith('/opt/')) return 'linux-pacman';
  }
  return null;
}

const upd = { info: null, newer: false, checking: null, abort: null, timer: null };
/**
 * Kurulum sayımı: güncelleme denetimine kuruluma özgü rastgele kimlik, sürüm ve platform eklenir (hesap, ad, IP yok).
 * "Kullanım istatistiklerini gönder" kapalıysa eklenmez. Sunucu: sync-server.js notePing, gizlilik: /kosullar
 */
function installHeaders() {
  if (store.settings.usageStats === false) return {};
  let id = store.settings.deviceId;
  if (!/^[\w-]{16,64}$/.test(id || '')) { id = crypto.randomUUID(); store.saveSettings({ deviceId: id }); }
  const osName = { win32: 'Windows', darwin: 'macOS' }[process.platform] || 'Linux';
  return { 'X-Melid-Device': id, 'X-Melid-Client': `Melid ${app.getVersion()} ${osName} ${process.arch}` };
}
async function checkUpdates(manual) {
  if (upd.checking) return upd.checking;
  upd.checking = (async () => {
    try {
      const r = await updater.check(app.getVersion(), { headers: installHeaders(), fetchImpl: proxiedFetch });
      upd.info = r.info; upd.newer = r.newer;
      store.saveSettings({ updateLastCheck: Date.now() });
      if (r.newer && !manual && store.settings.updateSkip !== r.info.version) announceUpdate(r.info);
      return updateState();
    } finally { upd.checking = null; }
  })();
  return upd.checking;
}
function updateState() {
  const kind = installKind();
  const info = upd.info;
  return {
    current: app.getVersion(),
    newer: upd.newer,
    version: info?.version || null,
    notes: info?.notes || '',
    date: info?.date || null,
    kind,
    kindLabel: kind ? updater.KIND_LABELS[kind] : null,
    canInstall: !!(upd.newer && kind && info.files[kind]),
    size: kind && info?.files[kind] ? info.files[kind].size : 0,
    skipped: info && store.settings.updateSkip === info.version,
  };
}
function announceUpdate(info) {
  send('update:available', updateState());
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: T(`Melid ${info.version} çıktı`), body: T('Yeni sürümü görmek ve kurmak için tıklayın.'), icon: path.join(__dirname, '..', '..', 'build', 'icon.png') });
  n.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); send('update:show'); } });
  n.show();
}
function scheduleUpdateChecks() {
  clearInterval(upd.timer);
  if (store.settings.autoUpdate === false) return;
  const due = () => Date.now() - (store.settings.updateLastCheck || 0) > 6 * 3600e3;
  setTimeout(() => { if (store.settings.autoUpdate !== false) checkUpdates(false).catch(() => {}); }, 15000);
  upd.timer = setInterval(() => { if (store.settings.autoUpdate !== false && due()) checkUpdates(false).catch(() => {}); }, 30 * 60e3);
}

function quitForUpdate() {
  try { manager.closeAll(); logger.closeAll(); } catch {}
  setTimeout(() => app.exit(0), 300);
}

async function installUpdate() {
  const st = updateState();
  if (!st.canInstall) throw new Error('Bu kurulum otomatik güncellenemiyor; yeni sürümü elle indirin');
  const file = upd.info.files[st.kind];
  const dir = path.join(app.getPath('userData'), 'guncelleme');
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const ac = new AbortController(); upd.abort = ac;
  let dest;
  try {
    dest = await updater.download(file, path.join(dir, file.name), {
      fetchImpl: proxiedFetch,
      signal: ac.signal, onProgress: (done, total) => send('update:progress', { done, total }),
    });
  } finally { upd.abort = null; }
  // Kurulum aşaması: { installing, step, percent (null = bilinmiyor) }
  const installing = (step, percent = null) => send('update:progress', { installing: true, step, percent });
  installing('Kuruluyor…');

  if (st.kind === 'win-setup') {
    // NSIS: sessiz kurulum aynı klasöre, bitince uygulamayı yeniden açar
    spawn(dest, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
    quitForUpdate();
  } else if (st.kind === 'win-portable') {
    // çalışan exe kilitli: uygulama kapandıktan sonra yerine taşıyıp yeniden başlatan geçici betik
    const target = process.env.PORTABLE_EXECUTABLE_FILE;
    const cmd = path.join(dir, 'guncelle.cmd');
    await fsp.writeFile(cmd, [
      '@echo off', 'set n=0', ':dene', 'timeout /t 1 /nobreak >nul', 'set /a n+=1',
      `move /y "${dest}" "${target}" >nul 2>&1 || (if %n% lss 60 goto dene)`,
      `start "" "${target}" ${RELAUNCH_ARG}`, '(goto) 2>nul & del "%~f0"', '',
    ].join('\r\n'));
    spawn('cmd.exe', ['/c', cmd], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    quitForUpdate();
  } else if (st.kind === 'linux-appimage') {
    const target = process.env.APPIMAGE;
    const tmp = target + '.yeni';
    try {
      await updater.copyWithProgress(dest, tmp, (pct) => installing('AppImage yerine yazılıyor', pct));
      await fsp.chmod(tmp, 0o755);
      await fsp.rename(tmp, target);
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      throw new Error(`AppImage değiştirilemedi (${path.dirname(target)} klasörüne yazma izni yok mu?): ${e.message}`);
    }
    const env = { ...process.env };
    for (const k of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD']) delete env[k];
    spawn(target, [RELAUNCH_ARG], { detached: true, stdio: 'ignore', env }).unref();
    quitForUpdate();
  } else if (st.kind === 'linux-pacman') {
    // pkexec yönetici parolasını grafik olarak sorar
    const pkexec = ['/usr/bin/pkexec', '/bin/pkexec'].find((p) => fs.existsSync(p));
    if (!pkexec) {
      shell.showItemInFolder(dest);
      throw new Error(`pkexec bulunamadı. Paketi terminalden kurun: sudo pacman -U "${dest}"`);
    }
    // pacman sanal terminalde (script) çalışır; ilerleme çubuğundaki yüzde ayrıştırılıp pencereye gönderilir
    const code = await updater.installPacman(dest, { prefix: [pkexec], onProgress: ({ step, percent }) => installing(step, percent) });
    if (code === 126 || code === 127) throw new Error('Yönetici izni verilmedi');
    if (code !== 0) throw new Error(`pacman kurulumu başarısız oldu (çıkış kodu ${code}). Elle: sudo pacman -U "${dest}"`);
    app.relaunch({ args: [...process.argv.slice(1).filter((a) => a !== RELAUNCH_ARG), RELAUNCH_ARG] });
    quitForUpdate();
  }
  return true;
}

function registerIpc() {
  const h = (ch, fn) => ipcMain.handle(ch, (_e, ...a) => fn(...a));

  // app / store
  h('app:init', () => ({
    sessions: store.publicSessions(),
    settings: store.publicSettings(),
    home: os.homedir(),
    logDefaultDir: path.join(app.getPath('documents'), 'Melid', 'kayitlar'),
    secrets: store.secretsBackend(),
    platform: process.platform,
    version: app.getVersion(),
  }));
  // When a master password is set but not yet unlocked, ask for it before writing secrets.
  async function ensureUnlocked() {
    if (!store.masterEnabled() || store.isUnlocked()) return true;
    for (let tries = 0; tries < 3; tries++) {
      const pw = await uiRequest('password', { title: 'Ana parola', label: tries ? 'Parola yanlış, tekrar deneyin' : 'Devam etmek için ana parolanızı girin' });
      if (pw == null) return false;
      if (store.unlock(pw)) return true;
    }
    return false;
  }
  h('sessions:save', async (s) => {
    const hasSecret = s && (s.password || s.passphrase);
    if (hasSecret && !(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    const id = store.saveSession(s);
    return { id, sessions: store.publicSessions() };
  });
  h('sessions:delete', (id) => { store.deleteSession(id); return store.publicSessions(); });
  h('sessions:deleteMany', (ids) => { store.deleteSessions(ids); return store.publicSessions(); });

  // Toplu işler (conncheck.js): kayıtlı oturumlara sormadan bağlanıp denetim / komut / kaynak özeti.
  // o.kind: 'check' (varsayılan) | 'exec' (o.cmd) | 'stats'. Sonuçlar check:progress ile akar.
  const checkRuns = new Map(); // runId -> { cancelled }
  const jobOpts = (o = {}) => ({
    resolve: (id) => resolveKey(store.getSession(id)),
    getSession: (id) => resolveKey(store.getSession(id)),
    hostKey: (host, port) => store.hostKey(host, port),
    trustHostKey: (host, port, type, fp) => store.trustHostKey(host, port, type, fp),
    acceptNew: !!o.acceptNew,
    resolveProxy,
    task: o.kind === 'exec' ? execTask(String(o.cmd || ''), Math.min(600000, Number(o.timeout) || 60000)) : o.kind === 'stats' ? statsTask : null,
  });
  h('check:start', async (ids, o = {}) => {
    if (!(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    if (o.kind === 'exec' && !String(o.cmd || '').trim()) throw new Error('Komut boş');
    const runId = crypto.randomUUID();
    const run = { cancelled: false };
    checkRuns.set(runId, run);
    runSessions(ids, {
      ...jobOpts(o),
      concurrency: Math.min(16, Math.max(1, Number(o.concurrency) || 6)),
      isCancelled: () => run.cancelled,
      onStart: (id) => send('check:progress', runId, id, { state: 'running' }),
      onResult: (id, r) => send('check:progress', runId, id, r),
    }).finally(() => { checkRuns.delete(runId); send('check:done', runId, run.cancelled); });
    return runId;
  });
  // Tek oturumu yeniden dene (ör. parolası düzeltildikten sonra)
  h('check:one', async (id, o = {}) => {
    if (!(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    const opts = jobOpts(o);
    try {
      const s = opts.resolve(id);
      return s ? await runOne(s, opts, opts.task) : { state: 'error', message: 'Oturum bulunamadı' };
    } catch (e) { return { state: 'error', message: e.message }; }
  });
  h('check:cancel', (runId) => { const r = checkRuns.get(runId); if (r) r.cancelled = true; });
  h('sessions:renameGroup', (a, b) => { store.renameGroup(a, b); return store.publicSessions(); });
  h('sessions:deleteGroup', (g) => ({ removed: store.deleteGroup(g), sessions: store.publicSessions() }));
  // Adds parsed sessions, skipping ones already present (same name/host/port/user).
  const addImported = (parsed) => {
    const key = (s) => `${s.name}|${s.host}|${s.port}|${s.username || ''}`;
    const existing = new Set(store.sessions.map(key));
    let added = 0; let withPassword = 0;
    const jumps = [];
    for (const s of parsed) {
      delete s._xshell;
      const jump = s._jump; delete s._jump;
      if (existing.has(key(s))) continue;
      existing.add(key(s));
      const id = store.saveSession(s); added++;
      if (s.password) withPassword++;
      if (jump && id) jumps.push([id, jump, s.group]);
    }
    // Atlama sunucusu (MobaXterm "SSH gateway"): aynı adres/port/kullanıcıyla bir oturum varsa o, yoksa yenisi açılır
    for (const [id, j, group] of jumps) {
      const same = (x) => x.host === j.host && Number(x.port || 22) === j.port && (!j.username || x.username === j.username);
      let gw = store.sessions.find((x) => same(x) && x.id !== id);
      if (!gw) {
        const gid = store.saveSession({ name: `${j.username ? j.username + '@' : ''}${j.host} (geçit)`, group, host: j.host, port: j.port, username: j.username, authType: 'auto', forwards: [] });
        gw = { id: gid };
        added++;
      }
      store.saveSession({ id, jumpHostId: gw.id });
    }
    return { added, found: parsed.length, withPassword, sessions: store.publicSessions() };
  };
  h('sessions:import', async (kind) => {
    let parsed;
    if (kind === 'windterm') {
      const found = importers.findWindTermFiles();
      const r = await dialog.showOpenDialog(win, {
        title: T('WindTerm oturum dosyası (user.sessions)'),
        defaultPath: found[0] || os.homedir(),
        properties: ['openFile', 'showHiddenFiles'],
        filters: [{ name: T('WindTerm oturumları'), extensions: ['sessions'] }, { name: T('Tüm dosyalar'), extensions: ['*'] }],
      });
      if (r.canceled) return null;
      const file = r.filePaths[0];
      let text;
      try { text = await fsp.readFile(file, 'utf8'); } catch (e) { throw new Error(`WindTerm dosyası okunamadı: ${e.message}`); }
      // WindTerm encrypts passwords with the master password. If any exist, ask for it (optional).
      let fingerprint = null; let master = null;
      if (importers.windTermHasSecrets(text)) {
        fingerprint = importers.readWindTermFingerprint(file);
        if (fingerprint) {
          for (let tries = 0; tries < 3; tries++) {
            const ans = await uiRequest('password', {
              title: 'WindTerm ana parolası',
              label: tries ? 'Parola yanlış. Tekrar deneyin veya boş bırakıp parolasız aktarın.'
                : 'Parolaları da aktarmak için WindTerm ana parolanızı girin (boş bırakabilirsiniz).',
            });
            if (ans == null || ans === '') break;
            if (importers.verifyWindTermMaster(text, fingerprint, ans)) { master = ans; break; }
          }
        }
      }
      try { parsed = importers.parseWindTerm(text, { fingerprint, master }); } catch (e) { throw new Error(`WindTerm dosyası okunamadı: ${e.message}`); }
    } else if (kind === 'xshell-dir' || kind === 'xshell-files') {
      const xsDir = xshellDefaultDir();
      const r = await dialog.showOpenDialog(win, kind === 'xshell-dir'
        ? { title: T('Xshell Sessions klasörü'), defaultPath: xsDir, properties: ['openDirectory', 'showHiddenFiles'] }
        : { title: T('Xshell oturumları (.xsh / .xts)'), defaultPath: xsDir, properties: ['openFile', 'multiSelections', 'showHiddenFiles'], filters: [{ name: 'Xshell', extensions: ['xsh', 'xts'] }] });
      if (r.canceled) return null;
      try { parsed = importers.parseXshellPaths(r.filePaths); } catch (e) { throw new Error(`Xshell oturumları okunamadı: ${e.message}`); }
      // Şifreli parolalar: Windows'ta bu kullanıcının kimliğiyle kendiliğinden; çözülemeyen kalırsa (başka bilgisayarda
      // dışa aktarılmış, Xshell ana parolası, Linux/macOS) bilgiler sorulur. İptal/X: hiçbir şey aktarılmaz.
      const total = parsed.filter((x) => x._xshell).length;
      const pending = () => parsed.filter((x) => x._xshell && x.password == null).length;
      if (pending()) {
        const me = windowsIdentity();
        if (me) importers.applyXshellPasswords(parsed, me);
        let last = null; let prev = me || {};
        for (let i = 0; pending() && i < 20; i++) {
          const ans = await uiRequest('xshellCreds', { pending: pending(), total, solved: total - pending(), last, prev, triedMe: !!me });
          if (ans == null) return null;
          if (ans.skip) break;
          const before = pending();
          importers.applyXshellPasswords(parsed, ans);
          last = { solved: before - pending() };
          prev = { user: ans.user, sid: ans.sid };
        }
      }
    } else if (kind === 'mobaxterm') {
      // Kurulu MobaXterm: %APPDATA%\MobaXterm\MobaXterm.ini; taşınabilir: exe'nin yanındaki MobaXterm.ini
      const def = process.platform === 'win32' ? path.join(process.env.APPDATA || os.homedir(), 'MobaXterm') : os.homedir();
      const r = await dialog.showOpenDialog(win, {
        title: T('MobaXterm oturumları (.mxtsessions ya da MobaXterm.ini)'), defaultPath: fs.existsSync(def) ? def : os.homedir(),
        properties: ['openFile', 'multiSelections', 'showHiddenFiles'],
        filters: [{ name: 'MobaXterm', extensions: ['mxtsessions', 'ini'] }, { name: T('Tüm dosyalar'), extensions: ['*'] }],
      });
      if (r.canceled) return null;
      parsed = []; const passwords = [];
      for (const f of r.filePaths) {
        let res;
        try { res = importers.parseMobaXterm(await fsp.readFile(f)); } catch (e) { throw new Error(`MobaXterm dosyası okunamadı: ${e.message}`); }
        parsed.push(...res.sessions); passwords.push(...res.passwords);
      }
      // Taşınabilir sürüm parolaları ana parolayla şifreler; kurulu sürümde parolalar dosyada değil kayıt defterindedir
      for (let tries = 0; passwords.length && tries < 3; tries++) {
        const ans = await uiRequest('password', {
          title: 'MobaXterm ana parolası',
          label: tries ? 'Ana parola yanlış. Tekrar deneyin ya da boş bırakıp parolasız aktarın.'
            : `Dosyada ${passwords.length} kayıtlı parola var. Aktarmak için MobaXterm ana parolasını girin (boş bırakabilirsiniz).`,
        });
        const pw = ans && typeof ans === 'object' ? ans.value : ans;
        if (pw == null || pw === '') break;
        if (!importers.applyMobaPasswords(parsed, passwords, pw).wrong) break;
      }
    } else throw new Error('Bilinmeyen içe aktarma türü');
    if (parsed.some((s) => s.password) && !(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    return addImported(parsed);
  });
  h('sessions:importSshConfig', () => {
    const parsed = readSshConfig();
    const existing = new Set(store.sessions.map((s) => `${s.name}|${s.host}|${s.port}`));
    const idByAlias = {};
    for (const s of store.sessions) idByAlias[s.name] = s.id;
    let added = 0;
    const later = [];
    for (const s of parsed) {
      if (existing.has(`${s.name}|${s.host}|${s.port}`)) continue;
      const pj = s._proxyJump; delete s._proxyJump;
      const id = store.saveSession(s);
      idByAlias[s.name] = id; added++;
      if (pj) later.push([id, pj]);
    }
    for (const [id, pj] of later) {
      const alias = pj.replace(/^.*@/, '').replace(/:\d+$/, '');
      if (idByAlias[alias]) store.saveSession({ id, jumpHostId: idByAlias[alias] });
    }
    return { added, found: parsed.length, sessions: store.publicSessions() };
  });
  h('settings:save', (patch) => {
    store.saveSettings(patch);
    if ('uiTheme' in patch) applyNativeTheme();
    if ('language' in patch) { setLang(store.settings.language, app.getLocale()); setMacMenu(); }
    if ('proxy' in patch || 'proxyPassword' in patch) applyHttpProxy();
    return store.publicSettings();
  });

  // master password
  h('master:status', () => ({ enabled: store.masterEnabled(), unlocked: store.isUnlocked() }));
  h('master:unlock', (pw) => { const ok = store.unlock(pw); if (ok) account.syncNow().catch(() => {}); return ok; });
  h('master:lock', () => { store.lock(); return true; });
  h('master:set', (oldPw, newPw) => {
    store.setMasterPassword(oldPw, newPw);
    return { settings: store.publicSettings(), secrets: store.secretsBackend() };
  });

  // hesap eşitlemesi: parola renderer'dan bir kez gelir, yalnız anahtar türetmek için kullanılır, saklanmaz
  const accountCall = async (fn) => {
    if (!(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    await fn();
    account.start();
    return account.status();
  };
  h('account:status', () => account.status());
  h('account:scan', () => scanLan());
  h('account:register', (o) => accountCall(() => account.register(o)));
  h('account:login', (o) => accountCall(() => account.login(o)));
  h('account:logout', async () => { await account.logout(); return account.status(); });
  h('account:syncNow', async () => {
    if (!(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    await account.syncNow();
    return account.status();
  });
  h('account:setUsageStats', (on) => { store.saveSettings({ usageStats: !!on }); return account.status(); });
  h('account:setSyncKeys', async (on) => {
    if (on && !(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    store.setSyncKeys(on);
    account.syncNow().catch(() => {});
    return account.status();
  });
  // kurtarma anahtarı (sync.js): kod kullanıcıya bir kez gösterilir, istenirse metin dosyasına kaydedilir
  h('account:info', () => account.info());
  h('account:setEmail', (email) => account.setEmail(email));
  h('account:delete', async (pw) => { await account.deleteAccount(pw); return account.status(); });
  h('account:defaultServer', () => DEFAULT_SERVER);
  h('account:recoveryCreate', async (pw) => {
    if (!(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    return account.createRecovery(pw);
  });
  h('account:recoveryRemove', (pw) => account.removeRecovery(pw));
  h('account:recover', (o) => accountCall(() => account.recover(o)));
  h('account:recoverySave', async (rc) => {
    const r = await dialog.showSaveDialog(win, {
      title: T('Kurtarma anahtarını kaydet'), defaultPath: path.join(app.getPath('documents'), `melid-kurtarma-${rc.user}.txt`),
      filters: [{ name: T('Metin'), extensions: ['txt'] }],
    });
    if (r.canceled || !r.filePath) return null;
    const text = [
      'Melid hesap kurtarma anahtarı',
      '',
      `Sunucu: ${rc.server}`,
      `Kullanıcı: ${rc.user}`,
      `Anahtar: ${rc.code}`,
      `Oluşturulma: ${new Date(rc.created || Date.now()).toLocaleString('tr-TR')}`,
      '',
      'Hesap parolanızı unutursanız Melid giriş penceresinde "Parolamı unuttum" ile bu anahtarla yeni parola',
      'belirleyebilirsiniz; bağlantılarınız ve parolalarınız korunur. Bu dosyayı parola yöneticisi ya da şifreli bir',
      'diskte saklayın: anahtarı ele geçiren biri hesabınıza girebilir. Yeni anahtar oluşturunca bu geçersiz olur.',
      '',
    ].join('\n');
    await fsp.writeFile(r.filePath, text, { mode: 0o600 });
    return r.filePath;
  });
  h('account:recoveryOpen', async () => {
    const r = await dialog.showOpenDialog(win, { title: T('Kurtarma anahtarı dosyası'), properties: ['openFile'], filters: [{ name: T('Metin'), extensions: ['txt'] }, { name: T('Tümü'), extensions: ['*'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const t = (await fsp.readFile(r.filePaths[0], 'utf8')).slice(0, 20000);
    const get = (k) => { const m = new RegExp('^' + k + ':\\s*(.+)$', 'mi').exec(t); return m ? m[1].trim() : ''; };
    const code = get('Anahtar') || (/([A-Z2-7]{4}-){7}[A-Z2-7]{4}/.exec(t) || [''])[0];
    if (!code) throw new Error('Dosyada kurtarma anahtarı bulunamadı');
    return { server: get('Sunucu'), user: get('Kullanıcı'), code };
  });
  h('account:changePassword', async (oldPw, newPw) => {
    if (!(await ensureUnlocked())) throw new Error('Ana parola girilmedi');
    await account.changePassword(oldPw, newPw);
    return account.status();
  });

  // backup export / import
  h('backup:export', async (withSecrets) => {
    if (withSecrets && store.masterEnabled() && !store.isUnlocked()) {
      const pw = await uiRequest('password', { title: 'Ana parola', label: 'Yedek almak için ana parolanızı girin' });
      if (!pw || !store.unlock(pw)) return { ok: false, error: 'Ana parola gerekli' };
    }
    let passphrase = null;
    if (withSecrets) {
      passphrase = await uiRequest('password', { title: 'Yedek parolası', label: 'Parolaları şifrelemek için bir yedek parolası belirleyin (geri yüklerken sorulur)' });
      if (passphrase == null) return { ok: false };
    }
    const r = await dialog.showSaveDialog(win, {
      title: T('Yedeği dışa aktar'), defaultPath: path.join(os.homedir(), `melid-yedek-${new Date().toISOString().slice(0, 10)}.json`),
      filters: [{ name: T('Melid yedeği'), extensions: ['json'] }],
    });
    if (r.canceled) return { ok: false };
    await fsp.writeFile(r.filePath, JSON.stringify(store.exportData({ passphrase: passphrase || undefined }), null, 2), { mode: 0o600 });
    return { ok: true, path: r.filePath };
  });
  h('backup:import', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: T('Yedeği içe aktar'), defaultPath: os.homedir(), properties: ['openFile'],
      filters: [{ name: T('Melid yedeği'), extensions: ['json'] }],
    });
    if (r.canceled) return null;
    let obj;
    try { obj = JSON.parse(await fsp.readFile(r.filePaths[0], 'utf8')); } catch (e) { throw new Error(`Yedek okunamadı: ${e.message}`); }
    if (!obj || !['Melid', 'SSHDeck'].includes(obj.app) || !Array.isArray(obj.sessions)) throw new Error('Bu bir Melid yedek dosyası değil');
    // local master must be unlocked to store secrets
    if (store.masterEnabled() && !store.isUnlocked()) {
      const pw = await uiRequest('password', { title: 'Ana parola', label: 'İçe aktarmak için ana parolanızı girin' });
      if (!pw || !store.unlock(pw)) throw new Error('Ana parola gerekli');
    }
    let passphrase = null;
    if (obj.encrypted) {
      for (let tries = 0; tries < 3; tries++) {
        passphrase = await uiRequest('password', { title: 'Yedek parolası', label: tries ? 'Parola yanlış, tekrar deneyin' : 'Yedekteki parolaları çözmek için yedek parolasını girin (boş: parolasız aktar)' });
        if (passphrase == null || passphrase === '') { passphrase = null; break; }
        if (store.verifyBackupPassphrase(obj, passphrase)) break;
        passphrase = null;
        if (tries === 2) return { ok: false, error: 'Yedek parolası yanlış' };
      }
    }
    const res = store.importData(obj, passphrase);
    applyNativeTheme();
    return { ok: true, ...res, sessions: store.publicSessions(), settings: store.publicSettings() };
  });

  // ssh
  h('ssh:connect', async (connId, ref) => {
    if (ref && ref.session && ref.session.local) return localShells.connect(connId, ref.session.shell);
    let session;
    if (ref.sessionId) {
      session = resolveKey(store.getSession(ref.sessionId));
      if (!session) throw new Error('Oturum bulunamadı');
    } else session = { ...ref.session };
    try { await manager.connect(connId, session); } catch (e) { if (!e.cancelled) usage.inc('connectionFailures'); throw e; }
    usage.inc('connections');
    return { host: session.host, username: session.username, remoteDir: session.remoteDir, localDir: startLocalDir(session) };
  });
  // Yerel terminal sekmeleri (local.connect) aynı kanalları kullanır: kabuk pty ile bu bilgisayarda açılır
  h('ssh:shell', (connId, cols, rows, startup, sid) => (localShells.has(connId) ? localShells.open(connId, cols, rows, sid) : manager.openShell(connId, cols, rows, startup, sid)));
  h('ssh:closeShell', (connId, sid) => (localShells.has(connId) ? localShells.close(connId, sid) : manager.closeShell(connId, sid)));
  h('ssh:cwd', (connId, sid) => (localShells.has(connId) ? localShells.cwd(connId, sid) : manager.shellCwd(connId, sid)));
  h('ssh:stats', (connId) => (localShells.has(connId) ? null : manager.stats(connId)));
  ipcMain.on('ssh:write', (_e, connId, data, sid) => (localShells.has(connId) ? localShells.write(connId, data, sid) : manager.write(connId, data, sid)));
  ipcMain.on('ssh:resize', (_e, connId, cols, rows, sid) => (localShells.has(connId) ? localShells.resize(connId, cols, rows, sid) : manager.resize(connId, cols, rows, sid)));
  // Proxy denemesi: proxy üzerinden dış bir adrese TCP açılabiliyor mu (Ayarlar / oturum düzenleyici "Dene")
  h('proxy:test', async (c = {}) => {
    const target = { host: 'melid.abdulsamed.net', port: 443 };
    let p;
    if (!c.type || c.type === 'system') {
      p = c.type === 'system'
        ? parsePac(await esession.defaultSession.resolveProxy(`https://${target.host}`).catch(() => ''))
        : await resolveProxy({ ...target, proxyMode: '' });
      if (!p) return c.type === 'system' ? 'Sistemde proxy ayarlı değil: bağlantılar doğrudan yapılır.' : 'Genel proxy ayarı yok: bağlantılar doğrudan yapılır.';
    } else {
      if (!validProxy(c)) throw new Error('Proxy adresi ya da portu geçersiz');
      let password = c.password || '';
      if (c.keepPassword) password = c.sessionId ? (store.getSession(c.sessionId)?.proxyPassword || '') : store.proxyPassword();
      p = { type: c.type, host: c.host, port: Number(c.port), username: c.username || '', password };
    }
    const t0 = Date.now();
    const sock = await proxyConnect(p, target.host, target.port);
    sock.destroy();
    return T(`Proxy çalışıyor: ${describeProxy(p)} üzerinden ${target.host}:${target.port} açıldı (${Date.now() - t0} ms)`);
  });
  h('local:shells', () => localShells.list().map(({ id, name }) => ({ id, name })));
  h('ssh:disconnect', (connId) => { if (localShells.has(connId)) return localShells.disconnect(connId); stopEdits(connId); manager.disconnect(connId); });
  // ---- SFTP ek işleri: uzakta arama, sıkıştırma, arşiv açma (kabuk komutları burada güvenle tırnaklanır)
  const shq = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
  const safeName = (n) => { if (!n || n.includes('/') || n === '.' || n === '..') throw new Error('Geçersiz ad'); return n; };
  h('sftp:search', async (connId, dir, pattern) => {
    let p = String(pattern || '').trim();
    if (!p) throw new Error('Aranacak adı yazın');
    if (!/[*?[]/.test(p)) p = `*${p}*`;
    const cmd = `find ${shq(dir)} -mindepth 1 \\( -type d -iname ${shq(p)} -exec printf 'd %s\\n' {} + \\) -o \\( -iname ${shq(p)} -exec printf 'f %s\\n' {} + \\) 2>/dev/null | head -n 1001`;
    const r = await manager.exec(connId, cmd, { timeout: 60000 });
    const lines = r.stdout.split('\n').filter((l) => /^[df] \//.test(l));
    return { truncated: lines.length > 1000, items: lines.slice(0, 1000).map((l) => ({ isDir: l[0] === 'd', path: l.slice(2) })) };
  });
  // Seçilenleri sunucuda .tar.gz yapar. tmp: true -> /tmp altına (indirilip silinmek üzere), yoksa aynı klasöre
  h('sftp:compress', async (connId, dir, names, { tmp = false, name } = {}) => {
    const list = (names || []).map(safeName);
    if (!list.length) throw new Error('Seçim yok');
    const base = safeName(name || (list.length === 1 ? list[0] : path.posix.basename(dir) || 'arsiv') + '.tar.gz');
    const out = tmp ? `/tmp/melid-${crypto.randomBytes(6).toString('hex')}-${base}` : path.posix.join(dir, base);
    const r = await manager.exec(connId, `cd ${shq(dir)} && tar czf ${shq(out)} -- ${list.map(shq).join(' ')}`, { timeout: 600000 });
    if (r.code !== 0) throw new Error(`Sıkıştırılamadı: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ') || 'çıkış kodu ' + r.code}`);
    return { path: out, name: base };
  });
  h('sftp:extract', async (connId, dir, name) => {
    const n = safeName(name);
    const f = shq(n);
    const cmd = /\.(tar\.gz|tgz)$/i.test(n) ? `tar xzf ${f}` : /\.(tar\.xz|txz)$/i.test(n) ? `tar xJf ${f}` : /\.(tar\.bz2|tbz2?)$/i.test(n) ? `tar xjf ${f}`
      : /\.(tar\.zst|tzst)$/i.test(n) ? `tar --zstd -xf ${f}` : /\.tar$/i.test(n) ? `tar xf ${f}` : /\.zip$/i.test(n) ? `unzip -o -q ${f}` : /\.gz$/i.test(n) ? `gunzip -k ${f}` : null;
    if (!cmd) throw new Error('Desteklenmeyen arşiv türü (.tar, .tar.gz/.tgz, .tar.xz, .tar.bz2, .tar.zst, .zip, .gz)');
    const r = await manager.exec(connId, `cd ${shq(dir)} && ${cmd}`, { timeout: 600000 });
    if (r.code === 127) throw new Error(`Sunucuda ${cmd.split(' ')[0]} yok`);
    if (r.code !== 0) throw new Error(`Açılamadı: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ') || 'çıkış kodu ' + r.code}`);
    return true;
  });

  // Aynı sunucuda kopya (dosya panelinde Ctrl+C / Ctrl+V). pairs: [[kaynak, hedef], ...] mutlak yollar
  h('sftp:copy', async (connId, pairs) => {
    const list = (pairs || []).filter(([s, d]) => typeof s === 'string' && typeof d === 'string' && s.startsWith('/') && d.startsWith('/'));
    if (!list.length) throw new Error('Kopyalanacak öğe yok');
    const r = await manager.exec(connId, list.map(([s, d]) => `cp -a -- ${shq(s)} ${shq(d)}`).join(' && '), { timeout: 600000 });
    if (r.code !== 0) throw new Error(`Kopyalanamadı: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ') || 'çıkış kodu ' + r.code}`);
    return true;
  });

  h('ssh:installKey', async (connId, ref) => {
    const k = allKeys().find((x) => x.pubPath === ref || x.fingerprint === ref);
    if (!k) throw new Error('Açık anahtar bulunamadı');
    return manager.installPublicKey(connId, k.publicKey);
  });

  // ssh anahtarları: ~/.ssh + hesaptan gelenler (anahtar eşitlemesi; aynı parmak izi bir kez)
  h('keys:list', () => allKeys());
  h('keys:deleteSynced', (fp) => { store.deleteSyncedKey(fp); return allKeys(); });
  h('keys:generate', (opts) => keys.generateKey(path.join(os.homedir(), '.ssh'), opts));

  // oturum kaydı
  h('logs:dir', () => logDir());
  h('logs:open', async () => { const d = logDir(); await fsp.mkdir(d, { recursive: true }); return shell.openPath(d); });
  h('dialog:openDir', async (opts) => {
    const r = await dialog.showOpenDialog(win, { title: opts && opts.title, properties: ['openDirectory', 'createDirectory', 'showHiddenFiles'], defaultPath: expandHome(opts && opts.defaultPath) || os.homedir() });
    return r.canceled ? null : r.filePaths[0];
  });
  h('ssh:forwardStart', (connId, fw) => manager.startForward(connId, fw));
  h('ssh:forwardStop', (connId, fid) => manager.stopForward(connId, fid));
  h('ssh:forwardList', (connId) => manager.listForwards(connId));

  // sftp
  h('sftp:home', (c) => manager.home(c));
  h('sftp:realpath', (c, p) => manager.realpath(c, p));
  h('sftp:list', (c, p) => manager.list(c, p));
  h('sftp:mkdir', (c, p) => manager.mkdir(c, p));
  h('sftp:rename', (c, a, b) => manager.rename(c, a, b));
  h('sftp:remove', (c, p) => manager.remove(c, p));
  h('sftp:chmod', (c, p, m) => manager.chmod(c, p, m));
  h('sftp:exists', (c, p) => manager.exists(c, p));
  h('sftp:edit', (c, p) => editRemote(c, p));
  h('sftp:preview', (c, p) => preview((x, max) => manager.readFile(c, x, max), p));
  h('sync:compare', (c, localDir, remoteDir, exclude) => compareDirs(c, localDir, remoteDir, exclude));
  h('sftp:transfer', (c, t) => { if (t && t.tid) xferDir.set(t.tid, t.direction); manager.transfer(c, t); return true; });
  h('sftp:cancel', (c, tid) => manager.cancelTransfer(c, tid));
  h('sftp:agentKeys', (c) => manager.agentKeyCount(c));
  h('drag:prepare', (c, tid, items) => prepareDrag(c, tid, items));
  ipcMain.on('drag:start', (e, files) => {
    files = (Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && path.isAbsolute(f));
    if (files.length) e.sender.startDrag({ file: files[0], files, icon: getDragIcon() });
  });

  // local fs
  h('local:list', (p) => localList(p));
  h('local:mkdir', (p) => fsp.mkdir(p));
  h('local:rename', (a, b) => fsp.rename(a, b));
  h('local:remove', (p) => shell.trashItem(p).catch(() => fsp.rm(p, { recursive: true, force: true })));
  h('local:exists', (p) => fsp.access(p).then(() => true, () => false));
  h('local:copy', async (pairs) => {
    for (const [s, d] of pairs || []) await fsp.cp(s, d, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    return true;
  });
  h('local:open', (p) => shell.openPath(p));
  h('local:reveal', (p) => shell.showItemInFolder(p));
  h('local:resolve', (p) => {
    if (process.platform === 'win32') {
      if (/^(bu bilgisayar|this pc)$/i.test(p)) return DRIVES;
      if (/^[a-z]:$/i.test(p)) p += '\\';
    }
    return path.resolve(expandHome(p));
  });
  h('local:preview', (p) => preview(localRead, p));

  // misc
  // Pano okumaları bazı biçimlerde (X11) hiç yanıt vermeyebiliyor; yapıştırma kilitlenmesin diye süre sınırı var
  const clipLimit = (p, fallback) => Promise.race([p, new Promise((r) => setTimeout(() => r(fallback), 1500))]);
  h('clipboard:read', () => clipLimit(clipboard.readText(), ''));
  h('clipboard:write', (t) => clipboard.writeText(t));
  // Dosya yöneticisinde Ctrl+C ile kopyalanan dosyalar -> yerel yollar
  const fileUrls = (raw) => String(raw).split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('file://'))
    .map((u) => { try { return fileURLToPath(u); } catch { return null; } }).filter(Boolean);
  h('clipboard:readFiles', async () => {
    const [item] = await clipLimit(clipboard.read(), []);
    const types = item?.types || [];
    const blobOf = (re) => { const t = types.find((x) => re.test(x)); return t ? clipLimit(item.getType(t).catch(() => null), null) : null; };
    // Windows Gezgini: kopyalanan ilk dosya (UTF-16)
    const win = process.platform === 'win32' ? await blobOf(/FileNameW/i) : null;
    if (win) { const p = Buffer.from(await win.arrayBuffer()).toString('ucs2').replace(/\0+$/, ''); if (p) return [p]; }
    for (const re of [/text\/uri-list/i, /x-special\/gnome-copied-files/i, /public\.file-url/i]) {
      const blob = await blobOf(re);
      const files = blob ? fileUrls(await blob.text()) : [];
      if (files.length) return files;
    }
    return fileUrls(await clipLimit(clipboard.readText(), ''));
  });
  h('dialog:openFile', async (opts) => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'showHiddenFiles'], defaultPath: expandHome(opts && opts.defaultPath) || path.join(os.homedir(), '.ssh') });
    return r.canceled ? null : r.filePaths[0];
  });
  h('update:state', () => updateState());
  h('update:check', () => checkUpdates(true));
  h('update:install', () => installUpdate());
  h('update:cancel', () => { upd.abort?.abort(); });
  h('update:skip', (version) => { store.saveSettings({ updateSkip: version || null }); return updateState(); });
  h('update:schedule', () => scheduleUpdateChecks());
  // Electron'un içindeki Chromium / Node.js lisansları: uygulama klasöründeki LICENSES.chromium.html
  h('app:chromiumLicenses', async (open) => {
    const dirs = [path.dirname(process.execPath), process.resourcesPath, path.join(process.resourcesPath || '', '..')];
    const f = dirs.map((d) => path.join(d, 'LICENSES.chromium.html')).find((x) => fs.existsSync(x));
    if (f && open) await shell.openPath(f);
    return !!f;
  });
  h('shell:openExternal', (url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });

  manager.on('status', (id, state, msg) => {
    if (state === 'closed' || state === 'error') { stopEdits(id); logger.closePrefix(id + ':'); }
    send('ssh:status', id, state, msg);
  });
  manager.on('shell-data', (id, data, sid) => { send('ssh:data', id, data, sid); logShellData(id, data, sid); });
  manager.on('shell-exit', (id, sid) => { logger.close(`${id}:${sid}`); send('ssh:exit', id, sid); });
  manager.on('banner', (id, msg) => send('ssh:banner', id, msg));
  manager.on('forward', (id, fid, state, msg) => { if (state === 'active') usage.inc('tunnels'); send('ssh:forward', id, fid, state, msg); });
  manager.on('transfer', (id, info) => {
    if (xferDir.has(info.tid) && (info.state === 'done' || info.state === 'error' || info.state === 'cancelled')) {
      const dir = xferDir.get(info.tid);
      xferDir.delete(info.tid);
      if (info.state === 'done') {
        usage.inc('transfers');
        usage.inc(dir === 'download' ? 'bytesDown' : 'bytesUp', info.total || 0);
      } else if (info.state === 'error') usage.inc('transferFailures');
    }
    send('sftp:transfer', id, info);
  });
}

// Arayüz temasının pencere arka planı (açılışta beyaz/siyah parlama olmasın) ve yerel diyalogların açık/koyu modu
const UI_BG = { dark: '#0f1115', light: '#f4f5f7', orange: '#15110d', red: '#140e10', pink: '#fdf1f6', peach: '#fdf4ee', lavender: '#f5f3fc', mint: '#f0faf5' };
const LIGHT_UI = new Set(['light', 'pink', 'peach', 'lavender', 'mint']);
function applyNativeTheme() {
  const t = store?.settings.uiTheme;
  nativeTheme.themeSource = LIGHT_UI.has(t) ? 'light' : 'dark';
  if (win) win.setBackgroundColor(UI_BG[t] || UI_BG.dark);
}

// macOS: kısayollar ve Kes/Kopyala/Yapıştır menü üzerinden çalışır; Electron'un varsayılan menüsü (yeniden yükle vb.) kalmasın.
// Cmd+W bilerek yok: pencere yerine bölme/sekme kapatan Cmd+Shift+W var, yanlışlıkla tüm oturumlar kapanmasın.
function setMacMenu() {
  if (process.platform !== 'darwin') return;
  const sep = { type: 'separator' };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Melid', submenu: [
      { role: 'about', label: T('Melid Hakkında') }, sep,
      { role: 'services', label: T('Servisler') }, sep,
      { role: 'hide', label: T('Melid\'i Gizle') }, { role: 'hideOthers', label: T('Diğerlerini Gizle') }, { role: 'unhide', label: T('Tümünü Göster') }, sep,
      { role: 'quit', label: T('Melid\'ten Çık') },
    ] },
    { label: T('Düzen'), submenu: [
      { role: 'undo', label: T('Geri Al') }, { role: 'redo', label: T('Yinele') }, sep,
      { role: 'cut', label: T('Kes') }, { role: 'copy', label: T('Kopyala') }, { role: 'paste', label: T('Yapıştır') }, { role: 'selectAll', label: T('Tümünü Seç') },
    ] },
    { label: T('Pencere'), role: 'windowMenu', submenu: [
      { role: 'minimize', label: T('Küçült') }, { role: 'zoom', label: T('Büyüt') }, { role: 'togglefullscreen', label: T('Tam Ekran') }, sep,
      { role: 'front', label: T('Tümünü Öne Getir') },
    ] },
  ]));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    backgroundColor: UI_BG[store.settings.uiTheme] || UI_BG.dark,
    title: 'Melid',
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (process.platform !== 'darwin') win.setMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12' && process.env.MELID_DEV) win.webContents.toggleDevTools();
  });
  let closingConfirmed = false, closeAsking = false;
  win.on('close', (e) => {
    if (!closingConfirmed && manager.conns.size && store.settings.confirmClose) {
      // Onay kutusu durumu için async showMessageBox; kapanışı durdurup onaydan sonra yeniden tetikle
      e.preventDefault();
      if (closeAsking) return;
      closeAsking = true;
      dialog.showMessageBox(win, {
        type: 'question', buttons: [T('Kapat'), T('Vazgeç')], defaultId: 1, cancelId: 1,
        title: 'Melid', message: T(`${manager.conns.size} açık bağlantı var. Kapatılsın mı?`),
        checkboxLabel: 'Bir daha sorma (Ayarlar\'dan tekrar açılabilir)',
      }).then(({ response, checkboxChecked }) => {
        closeAsking = false;
        if (response !== 0) quitting = false; // Cmd+Q'dan vazgeçildi
        if (response !== 0 || !win) return;
        if (checkboxChecked) store.saveSettings({ confirmClose: false });
        closingConfirmed = true;
        win.close();
      });
      return;
    }
    manager.closeAll();
  });
  win.on('closed', () => { win = null; });
}

// ---------- Yerel terminal: bu bilgisayarın kabuğu (pty). Sekme SSH bağlantısı gibi davranır (connId + sid) ----------
const localShells = {
  conns: new Map(), // connId -> Map(sid -> pty)
  shellOf: new Map(), // connId -> seçilen kabuk kimliği (boşsa ayar ya da varsayılan)
  pty: null,
  has(connId) { return this.conns.has(connId); },
  /** Bu bilgisayarda bulunan kabuklar, varsayılan ilk sırada: [{ id, name, file, args }] */
  list() {
    const out = [];
    const add = (id, name, file, args = []) => { if (file && fs.existsSync(file) && !out.some((x) => x.file.toLowerCase() === file.toLowerCase())) out.push({ id, name, file, args }); };
    if (process.platform === 'win32') {
      const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
      const pf = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter(Boolean);
      for (const p of pf) add('pwsh', 'PowerShell 7', path.join(p, 'PowerShell', '7', 'pwsh.exe'), ['-NoLogo']);
      add('powershell', 'Windows PowerShell', path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo']);
      add('cmd', 'Komut İstemi (cmd)', process.env.ComSpec || path.join(sys, 'cmd.exe'));
      const git = [...pf.map((p) => path.join(p, 'Git')), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git')].filter(Boolean);
      for (const g of git) add('gitbash', 'Git Bash', path.join(g, 'bin', 'bash.exe'), ['--login', '-i']);
      add('wsl', 'WSL', path.join(sys, 'wsl.exe'));
      return out;
    }
    // Linux / macOS: $SHELL önce, sonra /etc/shells'teki diğerleri (oturum kabuğu: ~/.profile, ~/.zprofile okunur)
    const cands = [process.env.SHELL];
    try { cands.push(...fs.readFileSync('/etc/shells', 'utf8').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/'))); } catch { /* yok */ }
    cands.push('/bin/zsh', '/bin/bash', '/bin/sh');
    const seen = new Set();
    for (const f of cands) {
      if (!f || /nologin|false|git-shell|rbash|screen|tmux/.test(f)) continue;
      let real = f; try { real = fs.realpathSync(f); } catch { continue; }
      const base = path.basename(f);
      if (seen.has(real) || seen.has(base)) continue;
      seen.add(real); seen.add(base);
      add(f, base, f, ['-l']);
    }
    return out;
  },
  shell(id) {
    const all = this.list();
    const pick = all.find((x) => x.id === id) || all.find((x) => x.id === store.settings.localShell) || all[0];
    return pick || (process.platform === 'win32' ? { file: 'powershell.exe', args: ['-NoLogo'] } : { file: '/bin/sh', args: ['-l'] });
  },
  connect(connId, shellId) {
    this.conns.set(connId, new Map());
    if (shellId) this.shellOf.set(connId, shellId);
    return { host: os.hostname(), username: os.userInfo().username, localDir: os.homedir(), local: true };
  },
  open(connId, cols, rows, sid = 'main') {
    const shells = this.conns.get(connId);
    if (!shells) throw new Error('Yerel terminal kapalı');
    if (!this.pty) {
      try { this.pty = require('@lydell/node-pty'); } catch (e) { throw new Error(`Yerel terminal başlatılamadı: ${e.message}`); }
    }
    const { file, args } = this.shell(this.shellOf.get(connId));
    const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Melid' };
    delete env.ELECTRON_RUN_AS_NODE;
    const p = this.pty.spawn(file, args, { name: 'xterm-256color', cols: Math.max(2, cols || 80), rows: Math.max(2, rows || 24), cwd: os.homedir(), env, useConpty: true });
    shells.set(sid, p);
    p.onData((d) => send('ssh:data', connId, d, sid));
    p.onExit(() => {
      if (shells.get(sid) !== p) return;
      shells.delete(sid);
      send('ssh:exit', connId, sid);
    });
    return true;
  },
  write(connId, data, sid = 'main') { const p = this.conns.get(connId)?.get(sid); if (p) p.write(data); },
  resize(connId, cols, rows, sid = 'main') { const p = this.conns.get(connId)?.get(sid); if (p && cols > 1 && rows > 1) try { p.resize(cols, rows); } catch {} },
  close(connId, sid) {
    const shells = this.conns.get(connId); const p = shells?.get(sid);
    if (!p) return;
    shells.delete(sid);
    try { p.kill(); } catch {}
  },
  cwd(connId, sid = 'main') {
    // SFTP paneli yerel sekmede yok; yine de Linux'ta kabuğun dizini /proc'tan okunabilir
    const p = this.conns.get(connId)?.get(sid);
    if (!p || process.platform !== 'linux') return null;
    try { return fs.readlinkSync(`/proc/${p.pid}/cwd`); } catch { return null; }
  },
  disconnect(connId) {
    const shells = this.conns.get(connId);
    if (!shells) return;
    this.conns.delete(connId);
    this.shellOf.delete(connId);
    for (const p of shells.values()) try { p.kill(); } catch {}
    send('ssh:status', connId, 'closed', 'Yerel terminal kapandı');
  },
  closeAll() { for (const id of [...this.conns.keys()]) this.disconnect(id); },
};

// Tek kopya: ikinci kez açılınca yeni pencere açılmaz, açık olan öne getirilir.
// Güncelleme sonrası yeniden başlatılan kopya (RELAUNCH_ARG) eski kopya kapanana kadar kilidi bekler.
const RELAUNCH_ARG = '--melid-relaunch';
async function singleInstance() {
  const relaunched = process.argv.includes(RELAUNCH_ARG);
  for (let i = 0; ; i++) {
    if (app.requestSingleInstanceLock()) return true;
    if (!relaunched || i >= 60) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}
const gotLock = singleInstance();
app.on('second-instance', () => {
  if (!win) { if (process.platform === 'darwin' && account) openMainWindow(); return; }
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
});

function openMainWindow() {
  createWindow();
  win.webContents.once('did-finish-load', () => account.start());
  // Pencereye dönünce (başka cihazda değişmiş olabilir) en fazla 30 sn'de bir eşitle
  win.on('focus', () => { const a = account.status(); if (a.loggedIn && Date.now() - a.lastSync > 30000) account.syncNow().catch(() => {}); });
}

app.whenReady().then(async () => {
  if (!(await gotLock)) { app.quit(); return; }
  fsp.rm(DRAG_ROOT, { recursive: true, force: true }).catch(() => {});
  store = new Store(path.join(app.getPath('userData')), {
    available: () => { try { return safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text'; } catch { return false; } },
    encrypt: (s) => safeStorage.encryptString(s).toString('base64'),
    decrypt: (b) => safeStorage.decryptString(Buffer.from(b, 'base64')),
  });
  store.sshDir = SSH_DIR;
  manager = new SshManager({
    getSession: (id) => resolveKey(store.getSession(id)),
    resolveProxy: (_session, first) => resolveProxy(first),
    verifyHostKey,
    prompt: (kind, payload) => uiRequest(kind, payload),
    saveCredentials: (id, creds) => {
      if (!store.getSession(id)) return;
      let err = null;
      try { store.saveSession({ id, ...creds }); } catch (e) {
        err = e.message === 'MASTER_LOCKED' ? 'Ana parola kilitli olduğu için parola kaydedilemedi' : `Bilgiler kaydedilemedi: ${e.message}`;
        if (creds.username) { try { store.saveSession({ id, username: creds.username }); } catch {} }
      }
      send('sessions:updated', store.publicSessions(), err);
    },
  });
  usage = new Usage(app.getPath('userData'));
  applyHttpProxy();
  account = new AccountSync(store, {
    fetchImpl: proxiedFetch,
    client: `Melid ${app.getVersion()} ${{ win32: 'Windows', darwin: 'macOS' }[process.platform] || 'Linux'}`,
    // Kullanım sayıları: yalnız sayılar (ayrıntı: usage.js); "Kullanım istatistiklerini gönder" kapalıysa hiç gönderilmez
    usage: () => {
      if (store.settings.usageStats === false) return null;
      let sshKeys = 0;
      try { sshKeys = keys.listKeys(SSH_DIR).length; } catch {}
      const sessions = store.sessions;
      return {
        snapshot: {
          sessions: sessions.length,
          groups: new Set(sessions.map((x) => x.group).filter(Boolean)).size,
          keys: sshKeys + (store.keys || []).length,
          snippets: (store.settings.snippets || []).length,
          savedTunnels: sessions.reduce((n, x) => n + ((x.forwards || []).length), 0),
        },
        days: usage.recent(),
      };
    },
  });
  account.on('status', (st) => send('account:status', st));
  account.on('changed', () => { applyNativeTheme(); send('account:changed', { sessions: store.publicSessions(), settings: store.publicSettings() }); });
  registerIpc();
  applyNativeTheme();
  setLang(store.settings.language, app.getLocale());
  setMacMenu();
  openMainWindow();
  scheduleUpdateChecks();
  // Uykudan uyanınca: renderer kopmuş bağlantıları hemen yeniden denesin
  powerMonitor.on('resume', () => { send('app:resume'); setTimeout(() => account.syncNow().catch(() => {}), 5000); });
});

// macOS: pencere kapanınca uygulama Dock'ta kalır (bağlantılar kapanır, eşitleme sürer); Dock'a tıklayınca yeni pencere açılır
let quitting = false;
app.on('before-quit', () => { quitting = true; if (usage) usage.save(); localShells.closeAll(); });
app.on('window-all-closed', () => {
  if (manager) manager.closeAll();
  logger.closeAll();
  if (process.platform === 'darwin' && !quitting) return;
  if (account) account.stop();
  app.quit();
});
app.on('activate', () => { if (!win && account) openMainWindow(); });
app.on('will-quit', () => { try { fs.rmSync(DRAG_ROOT, { recursive: true, force: true }); } catch {} });
