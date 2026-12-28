/**
 * test/run_tests.js
 *
 * End-to-end integration tests for Smart Proxy (server.js).
 *
 * Run self-contained (spawns mocks + proxy on free ports with isolated DATA_DIR):
 *   ALLOW_LOOPBACK=true node test/run_tests.js --spawn
 *
 * Or against already-running servers on default ports:
 *   ALLOW_LOOPBACK=true node test/run_tests.js
 */

'use strict';

const http   = require('http');
const https  = require('https');
const net    = require('net');
const os     = require('os');
const fs     = require('fs');
const crypto = require('crypto');
const zlib   = require('zlib');
const path   = require('path');
const { spawn } = require('child_process');

const SPAWN_MODE = process.argv.includes('--spawn');

// ── Dynamic or default ports ─────────────────────────────────────────────────
let PROXY_PORT   = parseInt(process.env.PROXY_PORT   || '9091', 10);
let DEVICE_PORT  = parseInt(process.env.DEVICE_PORT  || '8081', 10);
let DUMMY_PORT   = parseInt(process.env.DUMMY_PORT   || '8080', 10);
let HUAWEI_PORT  = parseInt(process.env.HUAWEI_PORT  || '8082', 10);
let OPENWRT_PORT = parseInt(process.env.OPENWRT_PORT || '8083', 10);
let TPLINK1_PORT = parseInt(process.env.TPLINK1_PORT || '8084', 10);
let TPLINK2_PORT = parseInt(process.env.TPLINK2_PORT || '8085', 10);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

// ── Tiny HTTP client ─────────────────────────────────────────────────────────
function request(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;
    const options = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: opts.method || 'GET',
      headers: opts.headers || {},
      rejectUnauthorized: false,
    };
    const req = lib.request(options, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const rawBody = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          rawBody,
          body: rawBody.toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

// ── Tiny RFC 6455 WebSocket test client ──────────────────────────────────────
function encodeMaskedWsText(str) {
  const payload = Buffer.from(str, 'utf8');
  const mask = crypto.randomBytes(4);
  const header = Buffer.alloc(6);
  header[0] = 0x81;
  header[1] = 0x80 | payload.length;
  mask.copy(header, 2);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  return Buffer.concat([header, masked]);
}

function readWsTextFrames(buf) {
  const msgs = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    let payloadLen = len;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += 2;
    }
    if (pos + payloadLen > buf.length) break;
    msgs.push(buf.subarray(pos, pos + payloadLen).toString('utf8'));
    offset = pos + payloadLen;
  }
  return { msgs, remaining: buf.subarray(offset) };
}

function testWebSocket(proxyPort, wsPath, headers = {}, messageToSend = 'hello-ws') {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      hostname: '127.0.0.1',
      port: proxyPort,
      path: wsPath,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    });

    const timeout = setTimeout(() => {
      req.destroy();
      reject(new Error('WebSocket test timed out'));
    }, 5000);

    req.on('response', (res) => {
      clearTimeout(timeout);
      req.destroy();
      resolve({ upgraded: false, status: res.statusCode });
    });

    req.on('upgrade', (_res, socket, head) => {
      let buf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      const received = [];
      let sentEcho = false;

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const { msgs, remaining } = readWsTextFrames(buf);
        buf = remaining;
        for (const m of msgs) {
          received.push(m);
        }
        if (!sentEcho && received.length >= 1) {
          sentEcho = true;
          socket.write(encodeMaskedWsText(messageToSend));
        }
        if (received.length >= 2) {
          clearTimeout(timeout);
          socket.destroy();
          resolve({ upgraded: true, messages: received });
        }
      });

      socket.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    req.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    req.end();
  });
}

// ── Test runner ──────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS]  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL]  ${name}`);
    console.error(`          ${err.message}`);
    failed++;
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message || 'Assertion failed');
}

function assertIncludes(haystack, needle, label = '') {
  if (!haystack.includes(needle)) {
    throw new Error(`Expected ${label || 'string'} to include: ${JSON.stringify(needle)}\nGot: ${haystack.slice(0, 300)}`);
  }
}

function assertNotIncludes(haystack, needle, label = '') {
  if (haystack.includes(needle)) {
    throw new Error(`Expected ${label || 'string'} NOT to include: ${JSON.stringify(needle)}`);
  }
}

// ── Wait for server ───────────────────────────────────────────────────────────
function waitForPort(port, proc = null, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;
    const onExit = (code) => reject(new Error(`Spawned process for port ${port} exited early (${code})`));
    if (proc) proc.once('exit', onExit);
    const tryConnect = () => {
      const sock = net.createConnection(port, '127.0.0.1');
      sock.on('connect', () => {
        sock.destroy();
        if (proc) proc.removeListener('exit', onExit);
        resolve();
      });
      sock.on('error', () => {
        if (Date.now() > deadline) {
          if (proc) proc.removeListener('exit', onExit);
          return reject(new Error(`Port ${port} not ready`));
        }
        setTimeout(tryConnect, 150);
      });
    };
    tryConnect();
  });
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const spawned = [];
  let tmpDataDir = null;

  if (SPAWN_MODE) {
    const ports = new Set();
    const alloc = async () => {
      let p;
      do { p = await getFreePort(); } while (ports.has(p));
      ports.add(p);
      return p;
    };

    PROXY_PORT   = await alloc();
    DEVICE_PORT  = await alloc();
    DUMMY_PORT   = await alloc();
    HUAWEI_PORT  = await alloc();
    OPENWRT_PORT = await alloc();
    TPLINK1_PORT = await alloc();
    TPLINK2_PORT = await alloc();

    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-int-'));

    console.log(`\n[setup] Spawning mock devices and proxy (proxy=${PROXY_PORT})…`);
    const spawnSrv = (file, extraEnv = {}) => {
      const p = spawn('node', [path.join(__dirname, file)], {
        stdio: 'inherit',
        env: { ...process.env, ...extraEnv },
      });
      spawned.push(p);
      return p;
    };

    const devProc     = spawnSrv('http_device.js',   { DEVICE_PORT: String(DEVICE_PORT) });
    const dummyProc   = spawnSrv('dummy_router.js',  { DUMMY_PORT: String(DUMMY_PORT) });
    const hwProc      = spawnSrv('huawei_router.js', { HUAWEI_PORT: String(HUAWEI_PORT) });
    const owProc      = spawnSrv('openwrt_router.js',{ OPENWRT_PORT: String(OPENWRT_PORT) });
    const tp1Proc     = spawnSrv('tplink_router.js', { TPLINK_PORT: String(TPLINK1_PORT), TPLINK_TOKEN: `TPLINK_SESSION_${TPLINK1_PORT}` });
    const tp2Proc     = spawnSrv('tplink_router.js', { TPLINK_PORT: String(TPLINK2_PORT), TPLINK_TOKEN: `TPLINK_SESSION_${TPLINK2_PORT}` });
    const proxyProc   = spawnSrv('../server.js', {
      PORT: String(PROXY_PORT),
      DATA_DIR: tmpDataDir,
      ALLOW_LOOPBACK: 'true',
    });

    await Promise.all([
      waitForPort(DEVICE_PORT, devProc),
      waitForPort(DUMMY_PORT, dummyProc),
      waitForPort(HUAWEI_PORT, hwProc),
      waitForPort(OPENWRT_PORT, owProc),
      waitForPort(TPLINK1_PORT, tp1Proc),
      waitForPort(TPLINK2_PORT, tp2Proc),
      waitForPort(PROXY_PORT, proxyProc),
    ]);
    console.log('[setup] Servers ready.\n');
  } else {
    console.log('[info] Assuming servers are already running on ports', PROXY_PORT, 'and', DEVICE_PORT);
    console.log('[info] Use --spawn flag to start them automatically.\n');
    await waitForPort(PROXY_PORT).catch(() => {
      console.error(`ERROR: Proxy not reachable on port ${PROXY_PORT}. Start it first or use --spawn.`);
      process.exit(1);
    });
    await waitForPort(DEVICE_PORT).catch(() => {
      console.error(`ERROR: Mock device not reachable on port ${DEVICE_PORT}. Run: node test/http_device.js`);
      process.exit(1);
    });
  }

  const DEVICE_IP     = `127.0.0.1:${DEVICE_PORT}`;
  const DUMMY_IP      = `127.0.0.1:${DUMMY_PORT}`;
  const HUAWEI_IP     = `127.0.0.1:${HUAWEI_PORT}`;
  const OPENWRT_IP    = `127.0.0.1:${OPENWRT_PORT}`;
  const TPLINK1_IP    = `127.0.0.1:${TPLINK1_PORT}`;
  const TPLINK1_TOKEN = `TPLINK_SESSION_${TPLINK1_PORT}`;
  const TPLINK2_IP    = `127.0.0.1:${TPLINK2_PORT}`;
  const TPLINK2_TOKEN = `TPLINK_SESSION_${TPLINK2_PORT}`;
  const PROXY_BASE    = `http://127.0.0.1:${PROXY_PORT}`;

  async function addDevice(name, ip, protocol = 'http', extra = {}) {
    const res = await request(`${PROXY_BASE}/__smartproxy_api/devices`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ip, protocol, ...extra }),
    });
    assert(res.status === 201, `addDevice failed: ${res.status} ${res.body}`);
    return JSON.parse(res.body);
  }

  async function deleteDevice(id) {
    await request(`${PROXY_BASE}/__smartproxy_api/devices/${id}`, { method: 'DELETE' });
  }

  try {
    // Clean up leftover test devices if running against persistent server
    const existing = await request(`${PROXY_BASE}/__smartproxy_api/devices`);
    for (const d of JSON.parse(existing.body)) {
      if ([DEVICE_IP, DUMMY_IP, HUAWEI_IP, OPENWRT_IP, TPLINK1_IP, TPLINK2_IP].includes(d.ip)) {
        await deleteDevice(d.id);
      }
    }

    console.log('═══════════════════════════════════════════════');
    console.log('  Smart Proxy — Integration Tests');
    console.log('═══════════════════════════════════════════════\n');

    // ── API tests ───────────────────────────────────────────────────────────
    console.log('── API ──────────────────────────────────────────');

    let createdDevice;

    await test('GET /__smartproxy_api/devices returns array', async () => {
      const res = await request(`${PROXY_BASE}/__smartproxy_api/devices`);
      assert(res.status === 200, `status ${res.status}`);
      assert(Array.isArray(JSON.parse(res.body)), 'not an array');
    });

    await test('POST /__smartproxy_api/devices creates device', async () => {
      createdDevice = await addDevice('Test Device', DEVICE_IP, 'http');
      assert(createdDevice.id, 'missing id');
      assert(createdDevice.name === 'Test Device', 'wrong name');
      assert(createdDevice.ip === DEVICE_IP, 'wrong ip');
      assert(createdDevice.protocol === 'http', 'wrong protocol');
    });

    await test('POST /__smartproxy_api/devices rejects invalid IP', async () => {
      const res = await request(`${PROXY_BASE}/__smartproxy_api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Bad', ip: 'not-an-ip', protocol: 'http' }),
      });
      assert(res.status === 400, `expected 400, got ${res.status}`);
    });

    await test('POST /__smartproxy_api/devices rejects empty name', async () => {
      const res = await request(`${PROXY_BASE}/__smartproxy_api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '   ', ip: DEVICE_IP, protocol: 'http' }),
      });
      assert(res.status === 400, `expected 400, got ${res.status}`);
    });

    await test('POST /__smartproxy_api/devices rejects invalid protocol', async () => {
      const res = await request(`${PROXY_BASE}/__smartproxy_api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'X', ip: DEVICE_IP, protocol: 'ftp' }),
      });
      assert(res.status === 400, `expected 400, got ${res.status}`);
    });

    await test('POST /__smartproxy_api/devices rejects array/null body and invalid host', async () => {
      const r1 = await request(`${PROXY_BASE}/__smartproxy_api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '[]',
      });
      assert(r1.status === 400, `expected 400 for array, got ${r1.status}`);
      const r2 = await request(`${PROXY_BASE}/__smartproxy_api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'BadHost', ip: DEVICE_IP, protocol: 'http', host: 'http://bad' }),
      });
      assert(r2.status === 400, `expected 400 for bad host, got ${r2.status}`);
    });

    await test('PUT /__smartproxy_api/devices/:id updates device and 404s on missing ID', async () => {
      const res = await request(`${PROXY_BASE}/__smartproxy_api/devices/${createdDevice.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated Name', host: 'dev.mybox.online' }),
      });
      assert(res.status === 200, `status ${res.status}`);
      const body = JSON.parse(res.body);
      assert(body.name === 'Updated Name', 'name not updated');
      assert(body.host === 'dev.mybox.online', 'host not updated');

      const clearedHost = await request(`${PROXY_BASE}/__smartproxy_api/devices/${createdDevice.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: '' }),
      });
      assert(clearedHost.status === 200 && JSON.parse(clearedHost.body).host === undefined, 'host not cleared');

      const notFound = await request(`${PROXY_BASE}/__smartproxy_api/devices/missing-id`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'X' }),
      });
      assert(notFound.status === 404, `expected 404, got ${notFound.status}`);

      const badClear = await request(`${PROXY_BASE}/__smartproxy_api/devices/missing-id/clear-cookies`, { method: 'POST' });
      assert(badClear.status === 404, `expected 404, got ${badClear.status}`);
    });

    await test('POST /__smartproxy_api/devices/reorder reorders devices and rejects non-array', async () => {
      const badReorder = await request(`${PROXY_BASE}/__smartproxy_api/devices/reorder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [] }),
      });
      assert(badReorder.status === 400, `expected 400, got ${badReorder.status}`);
      const d2 = await addDevice('Temp2', '192.168.1.100', 'http');
      const d1_id = createdDevice.id;
      const d2_id = d2.id;

      const reorderRes = await request(`${PROXY_BASE}/__smartproxy_api/devices/reorder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([d2_id, d1_id]),
      });
      assert(reorderRes.status === 200, `reorder status ${reorderRes.status}`);

      const list = JSON.parse((await request(`${PROXY_BASE}/__smartproxy_api/devices`)).body);
      assert(list.findIndex(x => x.id === d2_id) < list.findIndex(x => x.id === d1_id), 'reorder failed');

      await deleteDevice(d2_id);
    });

    await test('DELETE /__smartproxy_api/devices/:id removes device', async () => {
      const d = await addDevice('TempDel', DEVICE_IP, 'http');
      const res = await request(`${PROXY_BASE}/__smartproxy_api/devices/${d.id}`, { method: 'DELETE' });
      assert(res.status === 200, `status ${res.status}`);
      const list = JSON.parse((await request(`${PROXY_BASE}/__smartproxy_api/devices`)).body);
      assert(!list.some(x => x.id === d.id), 'device still present');
    });

    await test('Unknown /__smartproxy_api/* route returns 404 JSON and malformed JSON returns 400 JSON', async () => {
      const res = await request(`${PROXY_BASE}/__smartproxy_api/nonexistent`);
      assert(res.status === 404, `expected 404, got ${res.status}`);
      assert(JSON.parse(res.body).error === 'Not Found', 'expected JSON Not Found');

      const badJson = await request(`${PROXY_BASE}/__smartproxy_api/devices`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{broken-json',
      });
      assert(badJson.status === 400, `expected 400, got ${badJson.status}`);
      assert(JSON.parse(badJson.body).error === 'Invalid JSON payload', `expected JSON error, got ${badJson.body}`);
    });

    await test('POST /__smartproxy_api/logout clears Cloudflare and auth cookies and returns teamLogoutUrl', async () => {
      const fakeJwt = 'head.' + Buffer.from(JSON.stringify({
        iss: 'https://thremburg.star.idp6.cloudflareaccess.com',
        email: 'user@example.com',
      })).toString('base64url') + '.sig';

      const res = await request(`${PROXY_BASE}/__smartproxy_api/logout`, {
        method: 'POST',
        headers: { Cookie: `CF_Authorization=${fakeJwt}; sp_active_device=127.0.0.1` },
      });
      assert(res.status === 200, `status ${res.status}`);
      const body = JSON.parse(res.body);
      assert(body.success === true, 'body.success should be true');
      assert(body.teamDomain === 'https://thremburg.cloudflareaccess.com', `wrong teamDomain: ${body.teamDomain}`);
      assert(body.teamLogoutUrl === 'https://thremburg.cloudflareaccess.com/cdn-cgi/access/logout', `wrong teamLogoutUrl: ${body.teamLogoutUrl}`);

      const cookies = [res.headers['set-cookie']].flat().filter(Boolean);
      const cfCookie = cookies.find(c => c.startsWith('CF_Authorization='));
      assert(cfCookie, 'CF_Authorization clear cookie missing');
      assertIncludes(cfCookie, 'Expires=Thu, 01 Jan 1970', 'CF_Authorization expired');
      const spCookie = cookies.find(c => c.startsWith('sp_active_device='));
      assert(spCookie, 'sp_active_device clear cookie missing');
    });

    await test('GET /__smartproxy_api/auth returns team auth details from JWT', async () => {
      const fakeJwt = 'head.' + Buffer.from(JSON.stringify({
        iss: 'https://thremburg.cloudflareaccess.com',
        email: 'user@example.com',
      })).toString('base64url') + '.sig';

      const res = await request(`${PROXY_BASE}/__smartproxy_api/auth`, {
        headers: { Cookie: `CF_Authorization=${fakeJwt}` },
      });
      assert(res.status === 200, `status ${res.status}`);
      const body = JSON.parse(res.body);
      assert(body.teamDomain === 'https://thremburg.cloudflareaccess.com', 'wrong team domain');
      assert(body.teamLogoutUrl === 'https://thremburg.cloudflareaccess.com/cdn-cgi/access/logout', 'wrong logout url');
      assert(body.email === 'user@example.com', 'wrong email');
    });

    await test('GET /cdn-cgi/access/logout redirects safely and blocks Open Redirect', async () => {
      const res = await request(`${PROXY_BASE}/cdn-cgi/access/logout?returnTo=/dashboard`);
      assert(res.status === 302, `expected 302, got ${res.status}`);
      assert(res.headers['location'] === '/dashboard', `wrong location: ${res.headers['location']}`);
      const cookies = [res.headers['set-cookie']].flat().filter(Boolean);
      const cfCookie = cookies.find(c => c.startsWith('CF_Authorization='));
      assert(cfCookie, 'CF_Authorization clear cookie missing');
      assertIncludes(cfCookie, 'Expires=Thu, 01 Jan 1970', 'CF_Authorization expired');

      const evil1 = await request(`${PROXY_BASE}/cdn-cgi/access/logout?returnTo=https://evil.com`);
      assert(evil1.status === 302 && evil1.headers['location'] === '/', `open redirect not blocked: ${evil1.headers['location']}`);
      const evil2 = await request(`${PROXY_BASE}/cdn-cgi/access/logout?returnTo=//evil.com`);
      assert(evil2.status === 302 && evil2.headers['location'] === '/', `protocol-relative open redirect not blocked: ${evil2.headers['location']}`);
    });

    await test('Unregistered IP returns 403 (both literal and URL-encoded %3A port)', async () => {
      const res = await request(`${PROXY_BASE}/10.0.0.99/`);
      assert(res.status === 403, `expected 403, got ${res.status}`);

      const encRes = await request(`${PROXY_BASE}/10.0.0.99%3A8080/`);
      assert(encRes.status === 403, `expected 403 for URL-encoded IP:port, got ${encRes.status}`);
    });

    // ── Proxy / URL Rewriting tests ─────────────────────────────────────────
    console.log('\n── Proxy & URL Rewriting ───────────────────────');

    await deleteDevice(createdDevice.id).catch(() => {});
    createdDevice = await addDevice('Test Device', DEVICE_IP, 'http');

    await test('Dashboard stays accessible on custom domain even when only 1 device exists', async () => {
      const res = await request(`${PROXY_BASE}/`, {
        headers: { Host: 'voinov-web.mybsu.online' },
      });
      assert(res.status === 200 || res.status === 404, `unexpected status ${res.status}`);
      assertNotIncludes(res.body, 'Mock LAN Device', 'dashboard must not be hijacked by single registered device');
    });

    await test('Proxy returns 200 for registered device root, redirects bare HTML nav /{ip} → /{ip}/, and supports %3A port paths', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/`);
      assert(res.status === 200, `status ${res.status}`);
      assertIncludes(res.headers['content-type'], 'text/html');
      assertIncludes(res.headers['cache-control'] || '', 'private', 'HTML should set private Cache-Control');
      assertIncludes(res.headers['vary'] || '', 'Cookie', 'Proxied responses should vary on Cookie');

      const bareNav = await request(`${PROXY_BASE}/${DEVICE_IP}?tab=1`, {
        headers: { Accept: 'text/html' },
      });
      assert(bareNav.status === 302 && bareNav.headers['location'] === `/${DEVICE_IP}/?tab=1`, `expected 302 to /${DEVICE_IP}/?tab=1, got ${bareNav.status} ${bareNav.headers['location']}`);

      const encodedPath = await request(`${PROXY_BASE}/${encodeURIComponent(DEVICE_IP)}/dashboard`);
      assert(encodedPath.status === 200 && encodedPath.body.includes('Dashboard'), `encoded %3A port path failed: ${encodedPath.status}`);
    });

    await test('Absolute self-URL in href is rewritten', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/`);
      assertNotIncludes(res.body, `http://127.0.0.1:${DEVICE_PORT}`, 'HTML body');
      assertIncludes(res.body, `/${DEVICE_IP}`, 'HTML body');
    });

    await test('Absolute URL boundary check: port suffix 80810 not treated as 8081', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/boundary-check`);
      assert(res.status === 200, `status ${res.status}`);
      assertIncludes(res.body, `/${DEVICE_IP}/ok`, 'self link rewritten');
      assertIncludes(res.body, `http://127.0.0.1:${DEVICE_PORT}0/other`, 'different port link untouched');
    });

    await test('Base64 OAuth state is rewritten without double replacement', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/oauth/state`);
      assert(res.status === 200, `status ${res.status}`);
      const m = res.body.match(/state=([a-zA-Z0-9+/=%_-]+)/);
      assert(m, 'state param missing');
      const decoded = JSON.parse(Buffer.from(decodeURIComponent(m[1]), 'base64').toString('utf8'));
      assert(decoded.hassUrl === `${PROXY_BASE}/${DEVICE_IP}`, `unexpected hassUrl: ${decoded.hassUrl}`);
      assert(decoded.clientId === `${PROXY_BASE}/${DEVICE_IP}/`, `unexpected clientId: ${decoded.clientId}`);
    });

    await test('Absolute URL in JS file is rewritten', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/app.js`);
      assertNotIncludes(res.body, `http://127.0.0.1:${DEVICE_PORT}`, 'JS body');
      assertIncludes(res.body, `/${DEVICE_IP}`, 'JS body');
    });

    await test('Redirect Location header is rewritten', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'user=admin&pass=password',
      });
      assert(res.status === 302, `expected 302, got ${res.status}`);
      const loc = res.headers['location'] || '';
      assertIncludes(loc, `/${DEVICE_IP}/dashboard`, 'Location header');
      assertNotIncludes(loc, `http://127.0.0.1:${DEVICE_PORT}`, 'Location header');
    });

    await test('JSON API response with absolute URLs is rewritten', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/api/data`);
      assert(res.status === 200, `status ${res.status}`);
      assertNotIncludes(res.body, `http://127.0.0.1:${DEVICE_PORT}`, 'JSON body');
      assertIncludes(res.body, `/${DEVICE_IP}`, 'JSON body');
    });

    await test('Static CSS asset (with rewritten URLs) and binary PNG are served by proxy', async () => {
      const css = await request(`${PROXY_BASE}/${DEVICE_IP}/styles.css`);
      assert(css.status === 200, `css status ${css.status}`);
      assertIncludes(css.headers['content-type'], 'text/css');
      assertNotIncludes(css.body, `http://127.0.0.1:${DEVICE_PORT}`, 'CSS absolute URL must be rewritten');
      assertIncludes(css.body, `/${DEVICE_IP}/logo.png`, 'CSS must contain rewritten proxy asset URL');

      const png = await request(`${PROXY_BASE}/${DEVICE_IP}/logo.png`);
      assert(png.status === 200, `png status ${png.status}`);
      assertIncludes(png.headers['content-type'], 'image/png');
    });

    await test('Compressed gzip HTML passes through without corruption', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/gzip-html`);
      assert(res.status === 200, `status ${res.status}`);
      assert(res.headers['content-encoding'] === 'gzip', 'must preserve gzip encoding');
      const gunzipped = zlib.gunzipSync(res.rawBody).toString('utf8');
      assertIncludes(gunzipped, 'Gzipped from', 'decompressed body must be intact');
    });

    await test('304 Not Modified response has no Content-Length header', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/not-modified`);
      assert(res.status === 304, `expected 304, got ${res.status}`);
      assert(res.headers['content-length'] === undefined, `unexpected content-length: ${res.headers['content-length']}`);
    });

    await test('Downstream gzip compression, Vary, synthetic ETag, 304 Not Modified, and Set-Cookie omission on static assets', async () => {
      const gz = await request(`${PROXY_BASE}/${DEVICE_IP}/large.js`, {
        headers: {
          'Accept-Encoding': 'gzip, deflate, br',
          'Cookie': `sp_active_device=${encodeURIComponent(DEVICE_IP)}`,
        },
      });
      assert(gz.status === 200, `status ${gz.status}`);
      assert(gz.headers['content-encoding'] === 'gzip', `expected gzip, got ${gz.headers['content-encoding']}`);
      assertIncludes(gz.headers['vary'] || '', 'Accept-Encoding', 'Vary must include Accept-Encoding');
      assertIncludes(gz.headers['vary'] || '', 'Cookie', 'Vary must include Cookie');
      assert(!gz.headers['set-cookie'], 'static subrequest with matching sp_active_device must not resend Set-Cookie');
      assert(parseInt(gz.headers['content-length'], 10) === gz.rawBody.length, 'Content-Length must match compressed body');
      const etag = gz.headers['etag'] || '';
      assert(etag.startsWith('W/"sp-'), `expected synthetic weak ETag, got ${etag}`);
      const inflated = zlib.gunzipSync(gz.rawBody).toString('utf8');
      assert(gz.rawBody.length < Buffer.byteLength(inflated, 'utf8'), 'gzip body must be smaller than raw');
      assertNotIncludes(inflated, `http://127.0.0.1:${DEVICE_PORT}`, 'gunzipped JS must have rewritten self-URLs');
      assertIncludes(inflated, `/${DEVICE_IP}/api/data`, 'gunzipped JS must point to proxy path');

      // Plain request without Accept-Encoding stays uncompressed with identical ETag
      const plain = await request(`${PROXY_BASE}/${DEVICE_IP}/large.js`);
      assert(plain.status === 200, `plain status ${plain.status}`);
      assert(plain.headers['content-encoding'] === undefined, 'must not gzip without Accept-Encoding');
      assert(plain.headers['etag'] === etag, 'ETag must match between gzip and plain variants');
      assert(Boolean(plain.headers['set-cookie']), 'missing sp_active_device cookie must be set');

      // Respect gzip;q=0
      const q0 = await request(`${PROXY_BASE}/${DEVICE_IP}/large.js`, {
        headers: { 'Accept-Encoding': 'gzip;q=0, identity' },
      });
      assert(q0.status === 200 && q0.headers['content-encoding'] === undefined, 'gzip;q=0 must disable gzip');

      // Conditional If-None-Match returns 304 without body or Content-Length
      const cached = await request(`${PROXY_BASE}/${DEVICE_IP}/large.js`, {
        headers: {
          'Accept-Encoding': 'gzip',
          'If-None-Match': etag,
          'Cookie': `sp_active_device=${encodeURIComponent(DEVICE_IP)}`,
        },
      });
      assert(cached.status === 304, `expected 304, got ${cached.status}`);
      assert(cached.headers['content-length'] === undefined, `304 must omit Content-Length, got ${cached.headers['content-length']}`);
      assert(cached.headers['content-encoding'] === undefined, '304 must omit Content-Encoding');
      assert(cached.rawBody.length === 0, '304 must have empty body');

      // Wrong ETag returns 200
      const stale = await request(`${PROXY_BASE}/${DEVICE_IP}/large.js`, {
        headers: { 'If-None-Match': 'W/"sp-0-deadbeefdeadbeef"' },
      });
      assert(stale.status === 200, `expected 200 for non-matching ETag, got ${stale.status}`);
    });

    await test('Upstream keep-alive reuses TCP socket even when client sends Connection: close', async () => {
      const socketIds = new Set();
      for (let i = 0; i < 10; i++) {
        const res = await request(`${PROXY_BASE}/${DEVICE_IP}/socket-id`, {
          headers: { Connection: 'close' },
        });
        assert(res.status === 200, `req ${i} status ${res.status}`);
        const data = JSON.parse(res.body);
        socketIds.add(data.socketId);
      }
      assert(socketIds.size <= 2, `expected upstream socket reuse (<=2 sockets), got ${socketIds.size}`);
    });

    await test('Encrypted-style TP-Link form POST passes through rawBodyParser unchanged', async () => {
      const encryptedForm = 'data=A1B2C3D4E5F60718293A4B5C&sign=99887766554433221100';
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: encryptedForm,
      });
      assert(res.status === 200, `status ${res.status}`);
      const raw = Buffer.from(JSON.parse(res.body).rawB64, 'base64').toString('utf8');
      assert(raw === encryptedForm, `expected untouched encrypted form, got ${raw}`);
    });

    // ── Request Body Rewriting & Header Sanitization ────────────────────────
    console.log('\n── Request Body Rewrite & Headers ───────────────');

    await test('JSON POST /auth/login_flow restores proxy client_id to device origin', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/auth/login_flow`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', client_id: `${PROXY_BASE}/` }),
      });
      assert(res.status === 200, `status ${res.status}`);
      const received = JSON.parse(Buffer.from(JSON.parse(res.body).receivedB64, 'base64').toString('utf8'));
      assert(received.client_id === `http://${DEVICE_IP}/`, `got ${received.client_id}`);
    });

    await test('URL-encoded POST /auth/token restores &-delimited proxyOrigin', async () => {
      const payload = `grant_type=authorization_code&client_id=${encodeURIComponent(PROXY_BASE)}&code=abc`;
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: payload,
      });
      assert(res.status === 200, `status ${res.status}`);
      const raw = Buffer.from(JSON.parse(res.body).rawB64, 'base64').toString('utf8');
      assertIncludes(raw, encodeURIComponent(`http://${DEVICE_IP}`), 'client_id restored');
      assertNotIncludes(raw, String(PROXY_PORT), 'proxy port must be replaced');
    });

    await test('Multipart POST /auth/token restores proxy client_id', async () => {
      const boundary = '----spBoundary123';
      const mpBody = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="client_id"',
        '',
        `${PROXY_BASE}/`,
        `--${boundary}--`,
        '',
      ].join('\r\n');
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: mpBody,
      });
      assert(res.status === 200, `status ${res.status}`);
      const raw = Buffer.from(JSON.parse(res.body).rawB64, 'base64').toString('utf8');
      assertIncludes(raw, `http://${DEVICE_IP}/`, 'multipart client_id restored');
    });

    await test('Multipart binary upload preserves exact bytes without UTF-8 corruption', async () => {
      const boundary = '----binBoundary';
      const binPayload = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="fw.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const expectedSha = crypto.createHash('sha256').update(binPayload).digest('hex');
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/upload`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        body: binPayload,
      });
      assert(res.status === 200, `status ${res.status}`);
      const parsed = JSON.parse(res.body);
      assert(parsed.sha256 === expectedSha, `binary corrupted: ${parsed.sha256} !== ${expectedSha}`);
    });

    await test('Upstream receives stripped X-Forwarded/CF headers, rewritten Origin, clean Cookie, and no injected Content-Length on GET', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/echo-headers`, {
        headers: {
          'Origin': PROXY_BASE,
          'Content-Type': 'application/json',
          'X-Forwarded-For': '1.2.3.4',
          'CF-Connecting-IP': '1.2.3.4',
          'Cookie': `CF_Authorization=bigjwt; sp_active_device=${encodeURIComponent(DEVICE_IP)}; dev_tok=xyz`,
        },
      });
      assert(res.status === 200, `status ${res.status}`);
      const data = JSON.parse(res.body);
      assert(data.originMatchesSelf === true, `expected Origin=${DEVICE_IP}, got ${data.headers.origin}`);
      assert(data.headers['content-length'] === undefined, 'GET must not have injected Content-Length');
      assert(!data.headers['x-forwarded-for'], 'x-forwarded-for leaked');
      assert(!data.headers['cf-connecting-ip'], 'cf-connecting-ip leaked');
      assertIncludes(data.headers.cookie || '', 'dev_tok=xyz', 'device cookie must remain');
      assertNotIncludes(data.headers.cookie || '', 'CF_Authorization', 'CF_Authorization must be stripped');
      assertNotIncludes(data.headers.cookie || '', 'sp_active_device', 'sp_active_device must be stripped');
    });

    await test('Self-proxy loop protection returns 508 Loop Detected', async () => {
      const selfDev = await addDevice('SelfLoop', `127.0.0.1:${PROXY_PORT}`, 'http');
      const res = await request(`${PROXY_BASE}/127.0.0.1:${PROXY_PORT}/127.0.0.1:${PROXY_PORT}/`);
      assert(res.status === 508, `expected 508 Loop Detected, got ${res.status}`);
      await deleteDevice(selfDev.id);
    });

    await test('Malformed JSON body and small multipart without host pass through gracefully', async () => {
      const badJson = await request(`${PROXY_BASE}/${DEVICE_IP}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      });
      assert(badJson.status === 200, `expected 200 passthrough, got ${badJson.status}`);
      assert(Buffer.from(JSON.parse(badJson.body).rawB64, 'base64').toString('utf8') === '{invalid-json');

      const mpSmall = await request(`${PROXY_BASE}/${DEVICE_IP}/auth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/form-data; boundary=b1' },
        body: '--b1\r\nContent-Disposition: form-data; name="k"\r\n\r\nval\r\n--b1--\r\n',
      });
      assert(mpSmall.status === 200);
      assertIncludes(Buffer.from(JSON.parse(mpSmall.body).rawB64, 'base64').toString('utf8'), 'val');
    });

    // ── SPA & Edge Cases ────────────────────────────────────────────────────
    console.log('\n── SPA & Edge Cases ─────────────────────────────');

    await test('Unknown non-IP path returns 200 (SPA fallback or 404 without build)', async () => {
      const res = await request(`${PROXY_BASE}/some-spa-route`);
      assert(res.status === 200 || res.status === 404, `unexpected status ${res.status}`);
    });

    await test('Malformed Referer header does not crash proxy', async () => {
      const res = await request(`${PROXY_BASE}/some-route`, {
        headers: {
          Cookie: `sp_active_device=${encodeURIComponent(DEVICE_IP)}`,
          Referer: 'http://[::invalid',
        },
      });
      assert(res.status !== 500, `must not 500 on malformed referer, got ${res.status}`);
    });

    await test('Device /index.html and /assets are not hijacked when Referer is from device', async () => {
      const headers = {
        Cookie: `sp_active_device=${encodeURIComponent(DEVICE_IP)}`,
        Referer: `${PROXY_BASE}/${DEVICE_IP}/`,
      };
      const idxRes = await request(`${PROXY_BASE}/index.html`, { headers });
      assert(idxRes.status === 200, `status ${idxRes.status}`);
      assertIncludes(idxRes.body, 'Device Index HTML', 'device /index.html hijacked by dashboard');

      const assetsRes = await request(`${PROXY_BASE}/assets`, { headers });
      assert(assetsRes.status === 200, `status ${assetsRes.status}`);
      assertIncludes(assetsRes.body, 'Device Assets Directory', 'device /assets hijacked by frontend/dist directory');

      // Dashboard static file without device Referer is served by Express static, not device
      const favRes = await request(`${PROXY_BASE}/favicon.svg`, {
        headers: { Cookie: `sp_active_device=${encodeURIComponent(DEVICE_IP)}`, Referer: `${PROXY_BASE}/` },
      });
      assert(favRes.status === 200 && favRes.body.includes('<svg'), 'dashboard favicon must be served on dashboard referer');
    });

    // ── Validation & Security ──────────────────────────────────────────────
    console.log('\n── Validation & Security ────────────────────────');

    for (const [label, badIp] of [
      ['octet > 255', '192.168.1.256'],
      ['3 octets', '192.168.1'],
      ['5 octets', '1.2.3.4.5'],
      ['non-numeric octets', 'abc.def.ghi.jkl'],
      ['leading-zero octet', '01.168.1.1'],
      ['SSRF @ bypass', '192.168.1.1:80@malicious.com'],
      ['SSRF path bypass', '192.168.1.1:80/evil'],
      ['invalid port 65536', '192.168.1.1:65536'],
    ]) {
      await test(`POST rejects ${label}`, async () => {
        const res = await request(`${PROXY_BASE}/__smartproxy_api/devices`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Bad', ip: badIp, protocol: 'http' }),
        });
        assert(res.status === 400, `expected 400, got ${res.status}`);
      });
    }

    await test('POST accepts valid IP with port (192.168.1.100:8080)', async () => {
      const d = await addDevice('PortDevice', '192.168.1.100:8080', 'http');
      assert(d.id && d.ip === '192.168.1.100:8080', 'wrong device');
      await deleteDevice(d.id);
    });

    await test('Management API response has no CORS header', async () => {
      const res = await request(`${PROXY_BASE}/__smartproxy_api/devices`);
      assert(!res.headers['access-control-allow-origin'], `unexpected CORS header`);
    });

    await test('Offline device returns 502 Bad Gateway JSON', async () => {
      const deadPort = await getFreePort();
      const deadDev = await addDevice('DeadDevice', `127.0.0.1:${deadPort}`, 'http');
      const res = await request(`${PROXY_BASE}/127.0.0.1:${deadPort}/`);
      assert(res.status === 502, `expected 502, got ${res.status}`);
      assert(JSON.parse(res.body).error === 'Bad Gateway', 'expected Bad Gateway JSON');
      await deleteDevice(deadDev.id);
    });

    // ── Complex Redirects & API Methods ────────────────────────────────────
    console.log('\n── Complex Redirects & API Methods ──────────────');

    await test('302 to absolute self-URL is rewritten', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/redirect/absolute-url`);
      assert(res.status === 302, `expected 302, got ${res.status}`);
      const loc = res.headers['location'] || '';
      assertIncludes(loc, `/${DEVICE_IP}/dashboard`, 'Location');
      assertNotIncludes(loc, `http://127.0.0.1:${DEVICE_PORT}`, 'Location must not expose device origin');
    });

    await test('302 with query params: Location rewritten + query preserved', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/redirect/with-query`);
      assert(res.status === 302, `expected 302, got ${res.status}`);
      const loc = res.headers['location'] || '';
      assertIncludes(loc, `/${DEVICE_IP}/search`, 'Location path');
      assertIncludes(loc, 'q=hello', 'Location query q');
      assertIncludes(loc, 'page=2', 'Location query page');
      assertIncludes(loc, 'sort=asc', 'Location query sort');
    });

    await test('301 permanent redirect Location is rewritten', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/redirect/permanent`);
      assert(res.status === 301, `expected 301, got ${res.status}`);
      assertIncludes(res.headers['location'] || '', `/${DEVICE_IP}/dashboard`, 'Location');
    });

    await test('302 to external URL is NOT rewritten', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/redirect/external`);
      assert(res.status === 302, `expected 302, got ${res.status}`);
      const loc = res.headers['location'] || '';
      assertIncludes(loc, 'https://example.com/login', 'Location');
      assertNotIncludes(loc, DEVICE_IP, 'Location must not contain device IP');
    });

    await test('Redirect chain step 1 & 2 rewrite cleanly', async () => {
      const r1 = await request(`${PROXY_BASE}/${DEVICE_IP}/redirect/chain-start`);
      assert(r1.status === 302 && (r1.headers['location'] || '').includes(`/${DEVICE_IP}/redirect/chain-end`));
      const r2 = await request(`${PROXY_BASE}/${DEVICE_IP}/redirect/chain-end`);
      assert(r2.status === 302 && (r2.headers['location'] || '').includes(`/${DEVICE_IP}/dashboard`));
    });

    await test('POST /api/items → 201, Location & body rewritten', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/api/items`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'widget' }),
      });
      assert(res.status === 201, `expected 201, got ${res.status}`);
      assertIncludes(res.headers['location'] || '', `/${DEVICE_IP}/api/items/42`, 'Location');
      assertNotIncludes(res.headers['location'] || '', `http://127.0.0.1:${DEVICE_PORT}`, 'Location');
      assert(JSON.parse(res.body).url.includes(`/${DEVICE_IP}/`), 'url not rewritten');
    });

    await test('PUT /api/items/1 → 200 & DELETE /api/items/42 → 204', async () => {
      const put = await request(`${PROXY_BASE}/${DEVICE_IP}/api/items/1`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'updated' }),
      });
      assert(put.status === 200 && JSON.parse(put.body).updated === true);
      const del = await request(`${PROXY_BASE}/${DEVICE_IP}/api/items/42`, { method: 'DELETE' });
      assert(del.status === 204 && del.body === '');
    });

    await test('404, nested JSON, array of objects, and query strings pass through cleanly', async () => {
      const nf = await request(`${PROXY_BASE}/${DEVICE_IP}/not-found`);
      assert(nf.status === 404 && JSON.parse(nf.body).error === 'Not Found');

      const nested = await request(`${PROXY_BASE}/${DEVICE_IP}/api/nested`);
      const nb = JSON.parse(nested.body);
      assert(nb.device.endpoints.status.includes(`/${DEVICE_IP}/`));
      assert(nb.meta.createdAt === '2024-01-01T10:00:00Z');
      assert(nb.meta.version === '1.0.0');

      const users = JSON.parse((await request(`${PROXY_BASE}/${DEVICE_IP}/api/users`)).body);
      assert(Array.isArray(users) && users.every(u => u.profile.includes(`/${DEVICE_IP}/`)));

      const search = JSON.parse((await request(`${PROXY_BASE}/${DEVICE_IP}/search?q=caf%C3%A9&lang=ru`)).body);
      assert(search.echo.q === 'café' && search.echo.lang === 'ru');
    });

    // ── Cookie Scenarios & Per-device clear-cookies ────────────────────────
    console.log('\n── Cookie Scenarios ─────────────────────────────');

    await test('Multiple Set-Cookie: Domain stripped and Secure stripped over HTTP', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/cookies/multiple`);
      const cookies = [res.headers['set-cookie']].flat().filter(Boolean);
      for (const c of cookies) assertNotIncludes(c, 'Domain=', `Domain not stripped: ${c}`);

      const secRes = await request(`${PROXY_BASE}/${DEVICE_IP}/cookies/secure`);
      const secCookies = [secRes.headers['set-cookie']].flat().filter(Boolean);
      const devsec = secCookies.find(c => c.startsWith('devsec='));
      assert(devsec && !/;\s*Secure\b/i.test(devsec), `Secure must be stripped over plain HTTP: ${devsec}`);
    });

    await test('sp_active_device tracking cookie is set on every proxied response', async () => {
      const res = await request(`${PROXY_BASE}/${DEVICE_IP}/`);
      const cookies = [res.headers['set-cookie']].flat().filter(Boolean);
      const sp = cookies.find(c => c.startsWith('sp_active_device='));
      assert(sp && decodeURIComponent(sp).includes(DEVICE_IP), 'sp_active_device must contain device IP');
    });

    await test('POST /__smartproxy_api/devices/:id/clear-cookies clears device cookies while keeping CF & other device cookies', async () => {
      // Trigger Set-Cookie tracking for createdDevice
      await request(`${PROXY_BASE}/${DEVICE_IP}/cookies/multiple`);
      const res = await request(`${PROXY_BASE}/__smartproxy_api/devices/${createdDevice.id}/clear-cookies`, {
        method: 'POST',
        headers: {
          Cookie: `CF_Authorization=keepme; session=abc123; custom_js_cookie=1; sp_active_device=${encodeURIComponent(DEVICE_IP)}`,
        },
      });
      assert(res.status === 200, `status ${res.status}`);
      const cookies = [res.headers['set-cookie']].flat().filter(Boolean);
      assert(cookies.some(c => c.startsWith('session=')), 'tracked device cookie must be cleared');
      assert(cookies.some(c => c.startsWith('custom_js_cookie=')), 'unknown non-CF cookie must be cleared');
      assert(!cookies.some(c => c.startsWith('CF_Authorization=')), 'CF_Authorization must NOT be cleared');

      // Over HTTPS (X-Forwarded-Proto: https), clear-cookies must also emit Secure clear headers
      const httpsClear = await request(`${PROXY_BASE}/__smartproxy_api/devices/${createdDevice.id}/clear-cookies`, {
        method: 'POST',
        headers: {
          'X-Forwarded-Proto': 'https',
          Cookie: `session=abc123; sp_active_device=${encodeURIComponent(DEVICE_IP)}`,
        },
      });
      const httpsCookies = [httpsClear.headers['set-cookie']].flat().filter(Boolean);
      assert(httpsCookies.some(c => c.startsWith('sp_active_device=') && /;\s*Secure\b/i.test(c)), 'HTTPS clear-cookies must emit Secure variant');
    });

    // ── HTML Edge Cases ──────────────────────────────────────────────────────
    console.log('\n── HTML Edge Cases ──────────────────────────────');

    await test('<link rel="canonical"> href and inline JS redirects are rewritten', async () => {
      const canon = await request(`${PROXY_BASE}/${DEVICE_IP}/page/with-canonical`);
      assertNotIncludes(canon.body, `http://127.0.0.1:${DEVICE_PORT}`, 'canonical');
      assertIncludes(canon.body, `/${DEVICE_IP}/page/with-canonical`, 'canonical href');

      const jsRedir = await request(`${PROXY_BASE}/${DEVICE_IP}/page/js-redirect`);
      assertIncludes(jsRedir.body, `"/${DEVICE_IP}/"`, 'JS redirect target');
      assertNotIncludes(jsRedir.body, 'href = "/"', 'unrewritten JS href');
      assertNotIncludes(jsRedir.body, 'location = "/"', 'unrewritten bare location');
    });

    // ── WebSocket Proxying ──────────────────────────────────────────────────
    console.log('\n── WebSocket Proxying ───────────────────────────');

    await test('WebSocket upgrade via /{ip}/api/websocket echoes frames cleanly', async () => {
      const ws = await testWebSocket(PROXY_PORT, `/${DEVICE_IP}/api/websocket`, {
        Origin: PROXY_BASE,
        Cookie: `sp_active_device=${encodeURIComponent(DEVICE_IP)}; ws_tok=ok; CF_Authorization=secret`,
      }, 'ping-direct');
      assert(ws.upgraded === true, 'WS should upgrade');
      const meta = JSON.parse(ws.messages[0]);
      assert(meta.url === '/api/websocket', `wrong WS upstream path: ${meta.url}`);
      assert(meta.origin === `http://${DEVICE_IP}`, `wrong WS origin: ${meta.origin}`);
      assertIncludes(meta.cookie, 'ws_tok=ok', 'WS cookie preserved');
      assertNotIncludes(meta.cookie, 'CF_Authorization', 'CF cookie stripped on WS');
      assert(ws.messages[1] === 'echo:ping-direct', `unexpected WS echo: ${ws.messages[1]}`);
    });

    await test('WebSocket upgrade via sp_active_device cookie (without IP prefix) works', async () => {
      const ws = await testWebSocket(PROXY_PORT, '/api/websocket', {
        Cookie: `sp_active_device=${encodeURIComponent(DEVICE_IP)}`,
      }, 'ping-cookie');
      assert(ws.upgraded === true, 'WS via cookie should upgrade');
      assert(ws.messages[1] === 'echo:ping-cookie', `unexpected WS echo: ${ws.messages[1]}`);
    });

    await test('WebSocket upgrade to unregistered IP returns 403 without connecting to localhost:80', async () => {
      const ws = await testWebSocket(PROXY_PORT, '/10.0.0.99/api/websocket');
      assert(ws.upgraded === false && ws.status === 403, `expected 403 rejection, got ${JSON.stringify(ws)}`);
    });

    await test('WebSocket upgrade without target device returns 404 without connecting to localhost:80', async () => {
      const ws = await testWebSocket(PROXY_PORT, '/unknown/ws');
      assert(ws.upgraded === false && ws.status === 404, `expected 404 rejection, got ${JSON.stringify(ws)}`);
    });

    await test('WebSocket upgrade on device switch strips foreign cookies', async () => {
      const ws = await testWebSocket(PROXY_PORT, `/${DEVICE_IP}/api/websocket`, {
        Cookie: 'sp_active_device=192.168.99.99; foreign_secret=leak',
      }, 'ping-switch');
      assert(ws.upgraded === true, 'WS should upgrade');
      const meta = JSON.parse(ws.messages[0]);
      assert(!meta.cookie.includes('foreign_secret'), `foreign cookie leaked on WS: ${meta.cookie}`);
      assert(ws.messages[1] === 'echo:ping-switch');
    });

    // ── HTTPS Dummy Router Tests ────────────────────────────────────────────
    console.log('\n── HTTPS Dummy Router ───────────────────────────');

    let dummyDevice;
    await test('HTTPS dummy router proxies GET, assets, and POST cleanly', async () => {
      dummyDevice = await addDevice('Dummy Router', DUMMY_IP, 'https');
      const root = await request(`${PROXY_BASE}/${DUMMY_IP}/`);
      assert(root.status === 200 && root.body.includes('Welcome to the Dummy Router (HTTPS)'));
      const css = await request(`${PROXY_BASE}/${DUMMY_IP}/styles.css`);
      assert(css.status === 200 && css.headers['content-type'].includes('text/css'));
      const img = await request(`${PROXY_BASE}/${DUMMY_IP}/logo.png`);
      assert(img.status === 200 && img.headers['content-type'].includes('image/png'));
      const post = await request(`${PROXY_BASE}/${DUMMY_IP}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'username=admin&password=password',
      });
      assert(post.status === 200 && post.body.includes('Login Attempt Received'));
    });
    await deleteDevice(dummyDevice.id);

    // ── Huawei Router Login Flow & Host Routing ─────────────────────────────
    console.log('\n── Huawei Router – Login Flow & Host Routing ────');

    let huaweiDevice;
    await test('Register Huawei device', async () => {
      huaweiDevice = await addDevice('Huawei', HUAWEI_IP, 'http');
      assert(huaweiDevice.id, 'missing id');
    });

    await test('Huawei: GET /{ip}/ without session → 302 to /html/index.asp', async () => {
      const res = await request(`${PROXY_BASE}/${HUAWEI_IP}/`);
      assert(res.status === 302, `expected 302, got ${res.status}`);
      const loc = res.headers['location'] || '';
      assertIncludes(loc, `/${HUAWEI_IP}/html/index.asp`, 'Location');
      assertNotIncludes(loc, `http://127.0.0.1:${HUAWEI_PORT}`, 'Location');
    });

    await test('Huawei: GET /{ip}/html/index.asp → login form & bad creds → 403', async () => {
      const form = await request(`${PROXY_BASE}/${HUAWEI_IP}/html/index.asp`);
      assert(form.status === 200 && form.body.includes('login.cgi'));
      const bad = await request(`${PROXY_BASE}/${HUAWEI_IP}/login.cgi`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'Username=wrong&Password=wrong',
      });
      assert(bad.status === 403, `expected 403, got ${bad.status}`);
    });

    await test('Huawei: POST /{ip}/login.cgi correct creds → 302 + cookies', async () => {
      const res = await request(`${PROXY_BASE}/${HUAWEI_IP}/login.cgi`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'Username=admin&Password=admin',
      });
      assert(res.status === 302, `expected 302, got ${res.status}`);
      const cookies = [res.headers['set-cookie']].flat().filter(Boolean);
      assert(cookies.some(c => c.includes('SessionID=HUAWEI_SESSION_TOKEN')), 'SessionID missing');
      assert(cookies.some(c => c.includes('sp_active_device')), 'sp_active_device missing');
      assertIncludes(res.headers['location'] || '', `/${HUAWEI_IP}/html/index.asp`, 'Location');
    });

    await test('Huawei: unprefixed XHR POST /asp/GetRandCount.asp succeeds without 307 CORS failure', async () => {
      const sessionCookie = `SessionID=HUAWEI_SESSION_TOKEN; sp_active_device=${encodeURIComponent(HUAWEI_IP)}`;
      const res = await request(`${PROXY_BASE}/asp/GetRandCount.asp`, {
        method: 'POST',
        headers: {
          Cookie: sessionCookie,
          Referer: `${PROXY_BASE}/${HUAWEI_IP}/html/index.asp`,
        },
      });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      const data = JSON.parse(res.body);
      assert(data.hasSession === true && data.rand === '123456', `unexpected response: ${res.body}`);
    });

    await test('Huawei: GET /{ip}/html/index.asp with session → JS redirect rewritten', async () => {
      const sessionCookie = `SessionID=HUAWEI_SESSION_TOKEN; sp_active_device=${encodeURIComponent(HUAWEI_IP)}`;
      const res = await request(`${PROXY_BASE}/${HUAWEI_IP}/html/index.asp`, {
        headers: { Cookie: sessionCookie },
      });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      assertNotIncludes(res.body, 'window.location = "/"', 'bare root redirect must be rewritten');
      assertIncludes(res.body, `/${HUAWEI_IP}/`, 'redirect must contain IP prefix');
    });

    await test('Huawei: GET /{ip}/ with session → 200 Dashboard', async () => {
      const sessionCookie = `SessionID=HUAWEI_SESSION_TOKEN; sp_active_device=${encodeURIComponent(HUAWEI_IP)}`;
      const res = await request(`${PROXY_BASE}/${HUAWEI_IP}/`, {
        headers: { Cookie: sessionCookie },
      });
      assert(res.status === 200 && res.body.includes('Huawei Dashboard'));
    });

    await test('Huawei: Host-based routing (huawei-web.mybox.online) routes root without IP prefix', async () => {
      const res = await request(`${PROXY_BASE}/`, {
        headers: { Host: 'huawei-web.mybox.online' },
      });
      assert(res.status === 302, `expected 302 from Huawei root, got ${res.status}`);
      assert(res.headers['location'] === '/html/index.asp', `expected unprefixed /html/index.asp, got ${res.headers['location']}`);
    });

    // ── OpenWrt Router Login Flow ───────────────────────────────────────────
    console.log('\n── OpenWrt Router – Login Flow ──────────────────');

    let openwrtDevice;
    await test('Register OpenWrt device', async () => {
      openwrtDevice = await addDevice('OpenWrt', OPENWRT_IP, 'http');
      assert(openwrtDevice.id, 'missing id');
    });

    await test('OpenWrt: login flow and protected LuCI dashboard', async () => {
      const form = await request(`${PROXY_BASE}/${OPENWRT_IP}/`);
      assert(form.status === 200 && form.body.includes('form=login'));

      const bad = await request(`${PROXY_BASE}/${OPENWRT_IP}/?form=login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'username=root&password=wrong',
      });
      assert(bad.status === 403);

      const good = await request(`${PROXY_BASE}/${OPENWRT_IP}/?form=login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'username=root&password=password',
      });
      assert(good.status === 200);
      const cookies = [good.headers['set-cookie']].flat().filter(Boolean);
      assert(cookies.some(c => c.includes('sysauth=OW_SYSAUTH_TOKEN')));

      const dash = await request(`${PROXY_BASE}/${OPENWRT_IP}/cgi-bin/luci/`, {
        headers: { Cookie: `sysauth=OW_SYSAUTH_TOKEN; sp_active_device=${encodeURIComponent(OPENWRT_IP)}` },
      });
      assert(dash.status === 200 && dash.body.includes('OpenWrt Dashboard'));

      const unauth = await request(`${PROXY_BASE}/${OPENWRT_IP}/cgi-bin/luci/`);
      assert(unauth.status === 403);
    });

    // ── SPA Routing ─────────────────────────────────────────────────────────
    console.log('\n── SPA Routing & Device Switching ───────────────');

    await test('SPA: GET / without device cookie or without Referer → SPA', async () => {
      const r1 = await request(`${PROXY_BASE}/`);
      assert(r1.status === 200 || r1.status === 404);
      assertNotIncludes(r1.body, 'Huawei Dashboard');

      const r2 = await request(`${PROXY_BASE}/`, {
        headers: { Cookie: `sp_active_device=${encodeURIComponent(HUAWEI_IP)}` },
      });
      assert(r2.status !== 302, 'must not redirect to device login');
    });

    await test('SPA: GET / with IP-prefix or .asp Referer → proxied to device', async () => {
      const r1 = await request(`${PROXY_BASE}/`, {
        headers: {
          Cookie: `sysauth=OW_SYSAUTH_TOKEN; sp_active_device=${encodeURIComponent(OPENWRT_IP)}`,
          Referer: `http://127.0.0.1:${PROXY_PORT}/${OPENWRT_IP}/cgi-bin/luci/`,
        },
      });
      assert(r1.status === 200 && r1.body.includes('OpenWrt'));

      const r2 = await request(`${PROXY_BASE}/`, {
        headers: {
          Cookie: `SessionID=HUAWEI_SESSION_TOKEN; sp_active_device=${encodeURIComponent(HUAWEI_IP)}`,
          Referer: `http://127.0.0.1:${PROXY_PORT}/${HUAWEI_IP}/html/index.asp`,
        },
      });
      assert(r2.status === 200 && r2.body.includes('Huawei Dashboard'));
    });

    // ── Cookie Isolation (Device Switch) ────────────────────────────────────
    console.log('\n── Cookie Isolation (Device Switch) ─────────────');

    await test('Cookie isolation: OpenWrt ↔ Huawei switch strips foreign cookies', async () => {
      const r1 = await request(`${PROXY_BASE}/${HUAWEI_IP}/`, {
        headers: { Cookie: `sysauth=OW_SYSAUTH_TOKEN; sp_active_device=${encodeURIComponent(OPENWRT_IP)}` },
      });
      assert(r1.status === 302 && (r1.headers['location'] || '').includes('html/index.asp'));

      const r2 = await request(`${PROXY_BASE}/${OPENWRT_IP}/cgi-bin/luci/`, {
        headers: { Cookie: `SessionID=HUAWEI_SESSION_TOKEN; sp_active_device=${encodeURIComponent(HUAWEI_IP)}` },
      });
      assert(r2.status === 403);
    });

    // ── TP-Link Multi-Instance Isolation ────────────────────────────────────
    console.log('\n── TP-Link Identical Cookie Isolation ───────────');

    let tp1Device, tp2Device;
    await test('TP-Link multi-instance login and Auth cookie bleed prevention', async () => {
      tp1Device = await addDevice('TP-Link 1', TPLINK1_IP, 'http');
      tp2Device = await addDevice('TP-Link 2', TPLINK2_IP, 'http');

      const l1 = await request(`${PROXY_BASE}/${TPLINK1_IP}/login.htm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'username=admin&password=admin',
      });
      assert(l1.status === 302 && [l1.headers['set-cookie']].flat().some(c => c.includes(`Authorization=${TPLINK1_TOKEN}`)));

      const l2 = await request(`${PROXY_BASE}/${TPLINK2_IP}/login.htm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'username=admin&password=admin',
      });
      assert(l2.status === 302 && [l2.headers['set-cookie']].flat().some(c => c.includes(`Authorization=${TPLINK2_TOKEN}`)));

      const bleed = await request(`${PROXY_BASE}/${TPLINK1_IP}/admin/index`, {
        headers: { Cookie: `Authorization=${TPLINK1_TOKEN}; Authorization=${TPLINK2_TOKEN}; sp_active_device=${encodeURIComponent(TPLINK2_IP)}` },
      });
      assert(bleed.status === 401, `expected 401 (cookies stripped), got ${bleed.status}`);
    });

    await deleteDevice(createdDevice.id);
    if (huaweiDevice)  await deleteDevice(huaweiDevice.id);
    if (openwrtDevice) await deleteDevice(openwrtDevice.id);
    if (tp1Device)     await deleteDevice(tp1Device.id);
    if (tp2Device)     await deleteDevice(tp2Device.id);

    console.log('\n═══════════════════════════════════════════════');
    console.log(`  Results: ${passed} passed, ${failed} failed`);
    console.log('═══════════════════════════════════════════════\n');
  } finally {
    for (const p of spawned) {
      try { p.kill(); } catch {}
    }
    if (tmpDataDir) {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  }

  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('Unexpected test error:', err);
  process.exit(1);
});
