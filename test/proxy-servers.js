'use strict';
// Testler için küçük proxy sunucuları: HTTP CONNECT ve SOCKS5/SOCKS4(a). test/proxy.test.js ve android/coretest kullanır.
// Doğrudan çalıştırılırsa: node test/proxy-servers.js <httpPort> <httpAuthPort> <socksPort>  (auth: kul / par)
const net = require('net');

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const pipe = (a, b) => { a.pipe(b); b.pipe(a); a.on('error', () => b.destroy()); b.on('error', () => a.destroy()); };

// HTTP CONNECT proxy. auth: 'kul:par' ise Proxy-Authorization ister. allowPorts: izin verilen hedef portlar
function httpProxy({ auth, allowPorts } = {}) {
  const seen = [];
  const srv = net.createServer((c) => {
    let buf = '';
    c.on('error', () => {});
    const onData = (d) => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      c.removeListener('data', onData);
      const [line, ...hdrs] = buf.slice(0, end).split('\r\n');
      const m = /^CONNECT (\S+):(\d+) HTTP/.exec(line);
      seen.push(line);
      if (!m) return c.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      if (auth) {
        const a = hdrs.find((x) => /^proxy-authorization:/i.test(x));
        if (!a || a.split(' ').pop() !== Buffer.from(auth).toString('base64')) return c.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n');
      }
      if (allowPorts && !allowPorts.includes(Number(m[2]))) return c.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      const t = net.connect(Number(m[2]), m[1].replace(/^\[|\]$/g, ''), () => {
        c.write('HTTP/1.1 200 Connection established\r\nProxy-Agent: test\r\n\r\n');
        pipe(c, t);
      });
      t.on('error', () => c.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    };
    c.on('data', onData);
  });
  srv.seen = seen;
  return srv;
}

// SOCKS5 (auth: { user, pass } ise kullanıcı/parola ister) ve SOCKS4/4a
function socksProxy({ auth } = {}) {
  const seen = [];
  const srv = net.createServer((c) => {
    c.on('error', () => {});
    let buf = Buffer.alloc(0); let stage = 'greet';
    const connect = (host, port, reply) => {
      seen.push(`${host}:${port}`);
      const t = net.connect(port, host, () => { c.removeAllListeners('data'); c.write(reply(true)); if (buf.length) t.write(buf); pipe(c, t); });
      t.on('error', () => { c.end(reply(false)); });
    };
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 'greet' && buf[0] === 4) {
        // SOCKS4: VN CD PORT IP USERID 0 [HOST 0]
        const z1 = buf.indexOf(0, 8); if (z1 < 0) return;
        const port = buf.readUInt16BE(2); let host = [...buf.subarray(4, 8)].join('.');
        let rest = z1 + 1;
        if (host.startsWith('0.0.0.') && host !== '0.0.0.0') { const z2 = buf.indexOf(0, rest); if (z2 < 0) return; host = buf.subarray(rest, z2).toString(); rest = z2 + 1; }
        buf = buf.subarray(rest); stage = 'done';
        return connect(host, port, (ok) => Buffer.from([0, ok ? 0x5a : 0x5b, 0, 0, 0, 0, 0, 0]));
      }
      if (stage === 'greet') {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return;
        const methods = [...buf.subarray(2, 2 + buf[1])]; buf = buf.subarray(2 + buf[1]);
        if (auth) { if (!methods.includes(2)) return c.end(Buffer.from([5, 0xff])); stage = 'auth'; c.write(Buffer.from([5, 2])); } else { stage = 'req'; c.write(Buffer.from([5, 0])); }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return; const ul = buf[1]; if (buf.length < 3 + ul) return; const pl = buf[2 + ul]; if (buf.length < 3 + ul + pl) return;
        const u = buf.subarray(2, 2 + ul).toString(); const p = buf.subarray(3 + ul, 3 + ul + pl).toString();
        buf = buf.subarray(3 + ul + pl);
        if (u !== auth.user || p !== auth.pass) return c.end(Buffer.from([1, 1]));
        stage = 'req'; c.write(Buffer.from([1, 0]));
      }
      if (stage === 'req') {
        if (buf.length < 5) return;
        const at = buf[3]; let host; let off;
        if (at === 1) { if (buf.length < 10) return; host = [...buf.subarray(4, 8)].join('.'); off = 8; } else if (at === 3) { if (buf.length < 5 + buf[4] + 2) return; host = buf.subarray(5, 5 + buf[4]).toString(); off = 5 + buf[4]; } else return c.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
        const port = buf.readUInt16BE(off); buf = buf.subarray(off + 2); stage = 'done';
        connect(host, port, (ok) => Buffer.from([5, ok ? 0 : 5, 0, 1, 127, 0, 0, 1, 0, 0]));
      }
    });
  });
  srv.seen = seen;
  return srv;
}

module.exports = { listen, httpProxy, socksProxy };

if (require.main === module) {
  const [hp, hap, sp] = process.argv.slice(2).map(Number);
  httpProxy().listen(hp, '127.0.0.1');
  httpProxy({ auth: 'kul:par' }).listen(hap, '127.0.0.1');
  socksProxy({ auth: { user: 'kul', pass: 'par' } }).listen(sp, '127.0.0.1');
}
