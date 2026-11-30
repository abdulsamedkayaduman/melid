'use strict';
// Proxy istemcisi (src/main/proxy.js) + SSH bağlantısı proxy üzerinden (ssh-manager, conncheck).
// Bellek içi ssh2 sunucusu ve test içinde yazılmış HTTP CONNECT / SOCKS5 / SOCKS4 proxy'leri; Docker gerektirmez.
const assert = require('assert');
const net = require('net');
const { Server, utils } = require('ssh2');
const { proxyConnect, parsePac, validProxy } = require('../src/main/proxy');
const { SshManager } = require('../src/main/ssh-manager');
const { runOne, execTask } = require('../src/main/conncheck');

const { listen, httpProxy, socksProxy } = require('./proxy-servers');

(async () => {
  // --- yardımcılar ---
  assert.deepEqual(parsePac('PROXY 10.0.0.1:3128; DIRECT'), { type: 'http', host: '10.0.0.1', port: 3128 });
  assert.deepEqual(parsePac('SOCKS5 [::1]:1080'), { type: 'socks5', host: '::1', port: 1080 });
  assert.deepEqual(parsePac('SOCKS 1.2.3.4:1080'), { type: 'socks5', host: '1.2.3.4', port: 1080 });
  assert.equal(parsePac('DIRECT'), null);
  assert.equal(parsePac(''), null);
  assert.ok(validProxy({ type: 'http', host: 'a', port: '8080' }));
  assert.ok(!validProxy({ type: 'ftp', host: 'a', port: 1 }));
  assert.ok(!validProxy({ type: 'http', host: '', port: 1 }));
  console.log('OK proxy yardımcıları');

  // --- hedef: bellek içi SSH sunucusu ---
  const hostKey = utils.generateKeyPairSync('ed25519');
  const sshd = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.username === 'deck' && ctx.password === 'dogru' ? ctx.accept() : ctx.reject(['password'])));
    client.on('ready', () => client.on('session', (accept) => {
      accept().on('exec', (acc, _r, info) => { const ch = acc(); ch.write(`çalıştı: ${info.command}\n`); ch.exit(0); ch.end(); });
    }));
    client.on('error', () => {});
  });
  const sshPort = await listen(sshd);
  const http = httpProxy(); const httpPort = await listen(http);
  const httpAuth = httpProxy({ auth: 'kul:par' }); const httpAuthPort = await listen(httpAuth);
  const http443 = httpProxy({ allowPorts: [443] }); const http443Port = await listen(http443);
  const socks = socksProxy(); const socksPort = await listen(socks);
  const socksAuth = socksProxy({ auth: { user: 'kul', pass: 'par' } }); const socksAuthPort = await listen(socksAuth);

  // --- ham proxyConnect: SSH sürüm satırı soketten okunabilmeli (erken gelen veri kaybolmamalı) ---
  const banner = async (proxy, host = '127.0.0.1') => {
    const s = await proxyConnect(proxy, host, sshPort);
    const line = await new Promise((r) => s.once('data', (d) => r(d.toString())));
    s.destroy();
    return line;
  };
  assert.match(await banner({ type: 'http', host: '127.0.0.1', port: httpPort }), /^SSH-2\.0-/);
  assert.match(await banner({ type: 'http', host: '127.0.0.1', port: httpAuthPort, username: 'kul', password: 'par' }), /^SSH-2\.0-/);
  assert.match(await banner({ type: 'socks5', host: '127.0.0.1', port: socksPort }), /^SSH-2\.0-/);
  assert.match(await banner({ type: 'socks5', host: '127.0.0.1', port: socksPort }, 'localhost'), /^SSH-2\.0-/, 'SOCKS5 ad ile (çözümlemeyi proxy yapar)');
  assert.match(await banner({ type: 'socks5', host: '127.0.0.1', port: socksAuthPort, username: 'kul', password: 'par' }), /^SSH-2\.0-/);
  assert.match(await banner({ type: 'socks4', host: '127.0.0.1', port: socksPort }), /^SSH-2\.0-/);
  assert.match(await banner({ type: 'socks4', host: '127.0.0.1', port: socksPort }, 'localhost'), /^SSH-2\.0-/, 'SOCKS4a');
  assert.ok(socks.seen.includes(`localhost:${sshPort}`));
  console.log('OK HTTP CONNECT, SOCKS5 (+ kullanıcı/parola), SOCKS4a');

  // --- anlaşılır hatalar ---
  const err = async (proxy, port = sshPort) => { try { (await proxyConnect(proxy, '127.0.0.1', port, { timeout: 3000 })).destroy(); } catch (e) { assert.ok(e.proxy, 'ProxyError'); return e.message; } throw new Error('hata bekleniyordu'); };
  const dead = net.createServer(); const deadPort = await listen(dead); dead.close();
  assert.match(await err({ type: 'http', host: '127.0.0.1', port: deadPort }), /Proxy bağlantıyı reddetti/);
  assert.match(await err({ type: 'http', host: '127.0.0.1', port: httpAuthPort }), /kimlik doğrulaması istiyor/);
  assert.match(await err({ type: 'http', host: '127.0.0.1', port: httpAuthPort, username: 'kul', password: 'yanlis' }), /parolası yanlış/);
  assert.match(await err({ type: 'http', host: '127.0.0.1', port: http443Port }), /izin vermiyor \(HTTP 403\)/);
  assert.match(await err({ type: 'socks5', host: '127.0.0.1', port: socksAuthPort }), /kimlik doğrulaması istiyor/);
  assert.match(await err({ type: 'socks5', host: '127.0.0.1', port: socksAuthPort, username: 'kul', password: 'x' }), /parolası yanlış/);
  assert.match(await err({ type: 'socks5', host: '127.0.0.1', port: socksPort }, deadPort), /bağlantısını kuramadı/);
  assert.match(await err({ type: 'http', host: '127.0.0.1', port: httpPort }, deadPort), /Proxy sunucuya ulaşamadı/);
  console.log('OK proxy hata mesajları');

  // --- SSH bağlantısı proxy üzerinden (ssh-manager) ---
  const session = { id: 's', host: '127.0.0.1', port: sshPort, username: 'deck', password: 'dogru', authType: 'password' };
  for (const proxy of [{ type: 'http', host: '127.0.0.1', port: httpPort }, { type: 'socks5', host: '127.0.0.1', port: socksAuthPort, username: 'kul', password: 'par' }]) {
    const statuses = [];
    const mgr = new SshManager({ getSession: () => null, verifyHostKey: () => true, prompt: async () => null, resolveProxy: async () => proxy });
    mgr.on('status', (_id, st, msg) => statuses.push(msg));
    const before = (proxy.type === 'http' ? http : socksAuth).seen.length;
    await mgr.connect('c', session);
    const out = await mgr.exec('c', 'uname');
    assert.match(out.stdout || String(out), /çalıştı: uname/);
    assert.ok((proxy.type === 'http' ? http : socksAuth).seen.length > before, 'bağlantı proxy üzerinden geçti');
    assert.ok(statuses.some((m) => /proxy üzerinden/.test(m)), statuses.join(' | '));
    mgr.disconnect('c');
  }
  // proxy hatası kullanıcıya olduğu gibi gider
  {
    const mgr = new SshManager({ getSession: () => null, verifyHostKey: () => true, prompt: async () => null, resolveProxy: async () => ({ type: 'http', host: '127.0.0.1', port: httpAuthPort }) });
    mgr.on('status', () => {});
    await assert.rejects(mgr.connect('c', session), /Proxy kimlik doğrulaması istiyor/);
  }
  console.log('OK SSH bağlantısı proxy üzerinden');

  // --- toplu işler (conncheck) proxy ile: doğrudan TCP teşhisi atlanır, proxy hatası "unreachable/proxy" ---
  const known = {};
  const opts = (resolveProxy) => ({ getSession: () => null, hostKey: (h, p) => known[`${h}:${p}`], trustHostKey: (h, p, t, f) => { known[`${h}:${p}`] = { type: t, fingerprint: f }; }, acceptNew: true, timeout: 8000, resolveProxy });
  let r = await runOne(session, opts(async () => ({ type: 'http', host: '127.0.0.1', port: httpPort })), execTask('echo x', 5000));
  assert.equal(r.state, 'ok', r.message);
  r = await runOne(session, opts(async () => ({ type: 'http', host: '127.0.0.1', port: httpAuthPort })), null);
  assert.equal(r.state, 'unreachable'); assert.equal(r.reach, 'proxy'); assert.match(r.message, /kimlik doğrulaması/);
  console.log('OK toplu işler proxy ile');

  for (const s of [sshd, http, httpAuth, http443, socks, socksAuth]) s.close();
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

