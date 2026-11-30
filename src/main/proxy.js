'use strict';
// SSH bağlantısı için proxy istemcisi: HTTP CONNECT, SOCKS5 (kullanıcı/parola dahil), SOCKS4a.
// proxyConnect() hedefe giden hazır bir TCP soketi döner; ssh2'ye cfg.sock olarak verilir.
// Hatalar ProxyError (kullanıcıya gidecek Türkçe mesajla); friendlyError bunları olduğu gibi geçirir.
const net = require('net');

class ProxyError extends Error { constructor(msg) { super(msg); this.proxy = true; } }

const TYPES = ['http', 'socks5', 'socks4'];
const LABEL = { http: 'HTTP', socks5: 'SOCKS5', socks4: 'SOCKS4' };

/** { type, host, port, username?, password? } geçerli mi */
function validProxy(p) {
  return !!(p && TYPES.includes(p.type) && p.host && Number(p.port) > 0 && Number(p.port) < 65536);
}

/** Electron resolveProxy çıktısı ("PROXY h:p; SOCKS5 h:p; DIRECT") -> ilk proxy ya da null (doğrudan) */
function parsePac(s) {
  for (const part of String(s || '').split(';')) {
    const m = /^\s*(PROXY|HTTPS|HTTP|SOCKS5|SOCKS4|SOCKS)\s+(\[[^\]]+\]|[^\s:]+):(\d+)\s*$/i.exec(part);
    if (!m) { if (/^\s*DIRECT\s*$/i.test(part)) return null; continue; }
    const kind = m[1].toUpperCase();
    const type = kind === 'SOCKS4' ? 'socks4' : kind.startsWith('SOCKS') ? 'socks5' : 'http';
    return { type, host: m[2].replace(/^\[|\]$/g, ''), port: Number(m[3]) };
  }
  return null;
}

function describe(p) { return `${LABEL[p.type] || p.type} ${p.host}:${p.port}`; }

/**
 * Proxy üzerinden host:port'a bağlanır.
 * @returns {Promise<net.Socket>}
 */
function proxyConnect(proxy, host, port, { timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const where = describe(proxy);
    const sock = net.connect({ host: proxy.host, port: Number(proxy.port) });
    let buf = Buffer.alloc(0);
    let stage = 'tcp';
    let done = false;
    const fail = (msg) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); reject(new ProxyError(msg)); };
    const ok = () => {
      if (done) return; done = true; clearTimeout(timer);
      // Dinleyici yokken akan veri kaybolur: durdur, hedeften erken gelen veriyi (SSH sürüm satırı) geri koy, tüketici
      // (ssh2) dinleyicisini bağladıktan sonra akışı yeniden başlat
      sock.pause();
      sock.removeListener('data', onData);
      sock.setNoDelay(true);
      if (buf.length) sock.unshift(buf);
      resolve(sock);
      setImmediate(() => sock.resume());
    };
    const timer = setTimeout(() => fail(stage === 'tcp' ? `Proxy'ye ulaşılamadı (zaman aşımı): ${where}` : `Proxy yanıt vermedi (zaman aşımı): ${where}`), timeout);
    sock.on('error', (e) => {
      const c = e.code || '';
      if (stage === 'tcp') {
        if (c === 'ECONNREFUSED') return fail(`Proxy bağlantıyı reddetti: ${where} (proxy uygulaması açık mı?)`);
        if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return fail(`Proxy adı çözülemedi: ${proxy.host}`);
        return fail(`Proxy'ye ulaşılamadı: ${where} (${c || e.message})`);
      }
      fail(`Proxy bağlantısı koptu: ${where} (${c || e.message})`);
    });
    sock.on('close', () => fail(`Proxy bağlantıyı kapattı: ${where}`));

    const user = proxy.username || ''; const pass = proxy.password || '';
    const hostBuf = Buffer.from(String(host), 'utf8');

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (proxy.type === 'http') {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) { if (buf.length > 16384) fail(`Proxy geçersiz yanıt verdi: ${where}`); return; }
        const head = buf.subarray(0, end).toString('latin1');
        buf = buf.subarray(end + 4);
        const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\s*(.*)/.exec(head);
        if (!m) return fail(`Proxy geçersiz yanıt verdi: ${where}`);
        const code = Number(m[1]);
        if (code >= 200 && code < 300) return ok();
        if (code === 407) return fail(user ? `Proxy kullanıcı adı veya parolası yanlış: ${where}` : `Proxy kimlik doğrulaması istiyor: ${where} (kullanıcı adı ve parola girin)`);
        if (code === 403 || code === 405) return fail(`Proxy ${host}:${port} bağlantısına izin vermiyor (HTTP ${code}). Proxy CONNECT'i yalnız 443'e açıyor olabilir.`);
        if (code === 502 || code === 504) return fail(`Proxy sunucuya ulaşamadı: ${host}:${port} (HTTP ${code})`);
        return fail(`Proxy hata verdi: HTTP ${code} ${m[2]}`.trim());
      }
      if (proxy.type === 'socks4') {
        if (buf.length < 8) return;
        const code = buf[1]; buf = buf.subarray(8);
        if (code === 0x5a) return ok();
        return fail(code === 0x5c || code === 0x5d ? `SOCKS4 proxy kimlik doğrulamasını reddetti: ${where}` : `SOCKS4 proxy ${host}:${port} bağlantısını reddetti`);
      }
      // socks5
      if (stage === 'greet') {
        if (buf.length < 2) return;
        const method = buf[1]; buf = buf.subarray(2);
        if (method === 0x02) {
          if (!user) return fail(`SOCKS5 proxy kimlik doğrulaması istiyor: ${where} (kullanıcı adı ve parola girin)`);
          const u = Buffer.from(user, 'utf8'); const p = Buffer.from(pass, 'utf8');
          stage = 'auth';
          sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
          return;
        }
        if (method === 0xff && !user) return fail(`SOCKS5 proxy kimlik doğrulaması istiyor: ${where} (kullanıcı adı ve parola girin)`);
        if (method !== 0x00) return fail(`SOCKS5 proxy desteklenen bir kimlik doğrulama yöntemi sunmadı: ${where}`);
        return sendConnect();
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        const st = buf[1]; buf = buf.subarray(2);
        if (st !== 0) return fail(`Proxy kullanıcı adı veya parolası yanlış: ${where}`);
        return sendConnect();
      }
      if (stage === 'connect') {
        if (buf.length < 5) return;
        const rep = buf[1]; const atyp = buf[3];
        const alen = atyp === 1 ? 4 : atyp === 4 ? 16 : atyp === 3 ? 1 + buf[4] : -1;
        if (rep !== 0) {
          const why = { 1: 'genel hata', 2: 'kural izin vermiyor', 3: 'ağa ulaşılamıyor', 4: 'sunucuya ulaşılamıyor', 5: 'bağlantı reddedildi', 6: 'zaman aşımı', 7: 'komut desteklenmiyor', 8: 'adres türü desteklenmiyor' }[rep] || `kod ${rep}`;
          return fail(`SOCKS5 proxy ${host}:${port} bağlantısını kuramadı: ${why}`);
        }
        if (alen < 0) return fail(`SOCKS5 proxy geçersiz yanıt verdi: ${where}`);
        if (buf.length < 4 + alen + 2) return;
        buf = buf.subarray(4 + alen + 2);
        return ok();
      }
    };
    const sendConnect = () => {
      stage = 'connect';
      const p = Buffer.alloc(2); p.writeUInt16BE(Number(port));
      let addr;
      if (net.isIPv4(host)) addr = Buffer.from([1, ...host.split('.').map(Number)]);
      else if (net.isIPv6(host)) {
        // ::1 gibi kısaltmaları aç
        const full = (() => { const [a, b = ''] = host.split('::'); const A = a ? a.split(':') : []; const B = b ? b.split(':') : []; return [...A, ...Array(8 - A.length - B.length).fill('0'), ...B]; })();
        addr = Buffer.alloc(17); addr[0] = 4; full.forEach((x, i) => addr.writeUInt16BE(parseInt(x, 16) || 0, 1 + i * 2));
      } else addr = Buffer.concat([Buffer.from([3, hostBuf.length]), hostBuf]);
      sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, p]));
    };

    sock.once('connect', () => {
      stage = 'handshake';
      sock.on('data', onData);
      if (proxy.type === 'http') {
        const h = host.includes(':') ? `[${host}]` : host;
        const lines = [`CONNECT ${h}:${port} HTTP/1.1`, `Host: ${h}:${port}`, 'User-Agent: Melid'];
        if (user) lines.push('Proxy-Authorization: Basic ' + Buffer.from(`${user}:${pass}`, 'utf8').toString('base64'));
        sock.write(lines.join('\r\n') + '\r\n\r\n');
      } else if (proxy.type === 'socks4') {
        // SOCKS4a: ad çözümlemesini proxy yapar (0.0.0.1 + ad)
        const p = Buffer.alloc(2); p.writeUInt16BE(Number(port));
        const ip = net.isIPv4(host) ? Buffer.from(host.split('.').map(Number)) : Buffer.from([0, 0, 0, 1]);
        const parts = [Buffer.from([4, 1]), p, ip, Buffer.from(user, 'utf8'), Buffer.from([0])];
        if (!net.isIPv4(host)) parts.push(hostBuf, Buffer.from([0]));
        sock.write(Buffer.concat(parts));
      } else {
        stage = 'greet';
        sock.write(Buffer.from(user ? [5, 2, 0, 2] : [5, 1, 0]));
      }
    });
  });
}

module.exports = { proxyConnect, ProxyError, validProxy, parsePac, describe, TYPES };
