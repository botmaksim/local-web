/**
 * test/http_device.js
 *
 * HTTP + WebSocket mock server simulating various real-world LAN device behaviours.
 * Covers all scenarios exercised by run_tests.js.
 *
 * Usage:
 *   node test/http_device.js
 */

'use strict';

const http   = require('http');
const crypto = require('crypto');
const zlib   = require('zlib');

const PORT = parseInt(process.env.DEVICE_PORT || '8081', 10);
const SELF = `http://127.0.0.1:${PORT}`;

let nextSocketId = 1;
const socketIds = new WeakMap();
let totalConnections = 0;

function makeRouteHandlers() {
  return {
    'GET /': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>Mock Device</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <h1>Mock LAN Device</h1>
  <p>Absolute self-link: <a href="${SELF}/dashboard">Dashboard (abs)</a></p>
  <p>Relative link: <a href="/dashboard">Dashboard (rel)</a></p>
  <img src="/logo.png" alt="logo" width="32" height="32">
  <form action="/login" method="POST">
    <input type="text"     name="user" placeholder="admin">
    <input type="password" name="pass" placeholder="password">
    <button type="submit">Login</button>
  </form>
  <script src="/app.js"></script>
</body>
</html>`,
    }),

    'GET /dashboard': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: `<html><body>
<h2>Dashboard</h2>
<script>
  fetch('${SELF}/api/data').then(r => r.json()).then(console.log);
</script>
</body></html>`,
    }),

    'GET /styles.css': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/css' },
      body: `body { font-family: sans-serif; background: #f5f5f5 url("${SELF}/logo.png"); } h1 { color: #333; }`,
    }),

    'GET /app.js': () => ({
      status: 200,
      headers: { 'Content-Type': 'application/javascript' },
      body: `
const BASE = '${SELF}';
async function fetchStatus() {
  const res = await fetch(BASE + '/api/data');
  const json = await res.json();
  console.log('[mock] api response:', json);
}
fetchStatus();
console.log('[mock] app.js loaded');
`,
    }),

    'GET /logo.png': () => ({
      status: 200,
      headers: { 'Content-Type': 'image/png' },
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64'
      ),
    }),

    'POST /login': () => ({
      status: 302,
      headers: {
        'Location': '/dashboard',
        'Set-Cookie': 'session=abc123; Path=/; HttpOnly',
      },
      body: '',
    }),

    'GET /api/data': () => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'ok',
        self: `${SELF}/api/data`,
        links: [`${SELF}/dashboard`, `${SELF}/api/status`],
      }),
    }),

    'GET /redirect/absolute-url': () => ({
      status: 302,
      headers: { 'Location': `${SELF}/dashboard` },
      body: '',
    }),

    'GET /redirect/with-query': () => ({
      status: 302,
      headers: { 'Location': `/search?q=hello+world&page=2&sort=asc` },
      body: '',
    }),

    'GET /redirect/external': () => ({
      status: 302,
      headers: { 'Location': 'https://example.com/login' },
      body: '',
    }),

    'GET /redirect/chain-start': () => ({
      status: 302,
      headers: { 'Location': `/redirect/chain-end` },
      body: '',
    }),

    'GET /redirect/chain-end': () => ({
      status: 302,
      headers: { 'Location': `/dashboard` },
      body: '',
    }),

    'GET /redirect/permanent': () => ({
      status: 301,
      headers: { 'Location': `/dashboard` },
      body: '',
    }),

    'POST /api/items': () => ({
      status: 201,
      headers: {
        'Content-Type': 'application/json',
        'Location': `${SELF}/api/items/42`,
      },
      body: JSON.stringify({ id: 42, url: `${SELF}/api/items/42` }),
    }),

    'PUT /api/items/1': () => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1, updated: true, url: `${SELF}/api/items/1` }),
    }),

    'PATCH /api/items/1': () => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1, patched: true }),
    }),

    'DELETE /api/items/42': () => ({
      status: 204,
      headers: {},
      body: '',
    }),

    'GET /api/nested': () => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device: {
          name: 'Mock Device',
          endpoints: {
            status:  `${SELF}/api/status`,
            control: `${SELF}/api/control`,
            ui:      `${SELF}/dashboard`,
          },
        },
        meta: {
          self:      `${SELF}/api/nested`,
          createdAt: '2024-01-01T10:00:00Z',
          version:   '1.0.0',
          path:      '/api/nested',
        },
      }),
    }),

    'GET /api/users': () => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { id: 1, name: 'Alice', profile: `${SELF}/users/1`, avatar: `${SELF}/avatars/1.png` },
        { id: 2, name: 'Bob',   profile: `${SELF}/users/2`, avatar: `${SELF}/avatars/2.png` },
      ]),
    }),

    'GET /search': (url) => {
      const qs = url.split('?')[1] || '';
      const params = Object.fromEntries(new URLSearchParams(qs));
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ echo: params, raw: qs }),
      };
    },

    'GET /page/with-base': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: `<!DOCTYPE html>
<html>
<head>
  <base href="/">
  <title>Has Own Base</title>
  <link rel="stylesheet" href="/styles.css">
</head>
<body>
  <a href="/about">About</a>
  <img src="/logo.png" alt="logo">
</body>
</html>`,
    }),

    'GET /page/with-srcset': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: `<!DOCTYPE html>
<html>
<head><title>Srcset Test</title></head>
<body>
  <img src="/logo.png"
       srcset="/logo-300.png 300w, /logo-600.png 600w, /logo-1200.png 1200w"
       alt="Responsive logo">
  <picture>
    <source srcset="/banner-mobile.jpg 768w, /banner-desktop.jpg 1440w" type="image/jpeg">
    <img src="/banner.jpg" alt="Banner">
  </picture>
</body>
</html>`,
    }),

    'GET /cookies/multiple': () => ({
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': [
          'session=abc123; Path=/; HttpOnly; SameSite=Lax',
          'theme=dark; Path=/settings; Max-Age=86400',
          'lang=ru; Domain=127.0.0.1; Path=/; SameSite=Strict',
        ],
      },
      body: '<html><body>Cookies set</body></html>',
    }),

    'GET /cookies/no-path': () => ({
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'csrf=tok123; HttpOnly',
      },
      body: '<html><body>CSRF cookie</body></html>',
    }),

    'GET /cookies/secure': () => ({
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'devsec=val1; Path=/; Secure; SameSite=None',
      },
      body: '<html><body>Secure cookie</body></html>',
    }),

    'GET /not-found': () => ({
      status: 404,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Not Found', path: '/not-found' }),
    }),

    'GET /page/js-redirect': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: `<html><body>
<script>
  setTimeout(() => { location.href = "/"; }, 3000);
  window.location = "/";
  location.replace("/");
  location = "/";
</script>
</body></html>`,
    }),

    'GET /page/with-canonical': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: `<!DOCTYPE html>
<html>
<head>
  <link rel="canonical" href="${SELF}/page/with-canonical">
  <link rel="alternate" href="/rss.xml" type="application/rss+xml">
  <title>Canonical</title>
</head>
<body><p>Canonical page</p></body>
</html>`,
    }),

    'GET /oauth/state': () => {
      const state = Buffer.from(JSON.stringify({
        hassUrl: SELF,
        clientId: `${SELF}/`,
      })).toString('base64');
      return {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
        body: `<a href="${SELF}/auth/authorize?state=${encodeURIComponent(state)}">Auth</a>`,
      };
    },

    'POST /auth/login_flow': (_url, req, rawBody) => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        receivedB64: rawBody.toString('base64'),
        url: req.url,
      }),
    }),

    'POST /auth/token': (_url, _req, rawBody) => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rawB64: rawBody.toString('base64'),
      }),
    }),

    'POST /upload': (_url, _req, rawBody) => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sha256: crypto.createHash('sha256').update(rawBody).digest('hex'),
        length: rawBody.length,
      }),
    }),

    'GET /gzip-html': () => ({
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Encoding': 'gzip',
      },
      body: zlib.gzipSync(`<html><body>Gzipped from ${SELF}</body></html>`),
    }),

    'GET /not-modified': () => ({
      status: 304,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'ETag': '"v1"',
      },
      body: '',
    }),

    'GET /index.html': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: '<html><body><h1>Device Index HTML</h1></body></html>',
    }),

    'GET /assets': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: '<html><body><h1>Device Assets Directory</h1></body></html>',
    }),

    'GET /echo-headers': (_url, req) => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: req.url,
        originMatchesSelf: req.headers.origin === SELF,
        headers: req.headers,
      }),
    }),

    'GET /boundary-check': () => ({
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: `<a href="${SELF}/ok">self</a><a href="http://127.0.0.1:${PORT}0/other">other</a>`,
    }),

    'GET /large.js': () => {
      const chunk = `function helper_ITEM(){return "${SELF}/api/data";}\n`;
      const body = Array.from({ length: 120 }, (_, i) => chunk.replace('ITEM', i)).join('');
      return {
        status: 200,
        headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
        body,
      };
    },

    'GET /socket-id': (_url, req) => ({
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        socketId: socketIds.get(req.socket) || 0,
        totalConnections,
      }),
    }),
  };
}

function encodeWsTextFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b1 = buffer[offset];
    const b2 = buffer[offset + 1];
    const opcode = b1 & 0x0f;
    const masked = (b2 & 0x80) !== 0;
    let len = b2 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buffer.length) break;
      len = buffer.readUInt16BE(pos);
      pos += 2;
    }
    const maskOffset = masked ? 4 : 0;
    if (pos + maskOffset + len > buffer.length) break;
    const data = Buffer.alloc(len);
    if (masked) {
      const mask = buffer.subarray(pos, pos + 4);
      pos += 4;
      for (let i = 0; i < len; i++) {
        data[i] = buffer[pos + i] ^ mask[i % 4];
      }
    } else {
      buffer.copy(data, 0, pos, pos + len);
    }
    frames.push({ opcode, data });
    offset = pos + len;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

const routes = makeRouteHandlers();

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks);
    const key = `${req.method} ${req.url.split('?')[0]}`;
    const handler = routes[key];

    if (!handler) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end(`404 Not Found: ${key}`);
      return;
    }

    const { status, headers, body } = handler(req.url, req, rawBody);
    res.writeHead(status, headers);
    res.end(body);
  });
});

server.on('connection', (socket) => {
  totalConnections++;
  socketIds.set(socket, nextSocketId++);
});

// Minimal RFC 6455 WebSocket echo endpoint
server.on('upgrade', (req, socket) => {
  const wsKey = req.headers['sec-websocket-key'];
  if (!wsKey) {
    socket.destroy();
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n'));

  socket.write(encodeWsTextFrame(JSON.stringify({
    connected: true,
    url: req.url,
    host: req.headers.host,
    cookie: req.headers.cookie || '',
    origin: req.headers.origin || '',
  })));

  let pending = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    const { frames, remaining } = decodeWsFrames(pending);
    pending = remaining;
    for (const f of frames) {
      if (f.opcode === 0x8) {
        socket.end();
      } else if (f.opcode === 0x1) {
        socket.write(encodeWsTextFrame(`echo:${f.data.toString('utf8')}`));
      }
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[mock-device] HTTP/WS server listening on http://127.0.0.1:${PORT}`);
});
