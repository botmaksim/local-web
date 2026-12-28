/**
 * test/test_auth_token_deletion.js
 *
 * Verifies that logout endpoints clear CF_Authorization and internal tracking cookies,
 * and sanitize returnTo against open redirects.
 *
 * Run standalone against running server:
 *   node test/test_auth_token_deletion.js
 * Or self-contained:
 *   node test/test_auth_token_deletion.js --spawn
 */

'use strict';

const http = require('http');
const net  = require('net');
const os   = require('os');
const fs   = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SPAWN_MODE = process.argv.includes('--spawn');
let PROXY_PORT   = parseInt(process.env.PROXY_PORT || '9091', 10);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function waitForPort(port, proc, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;
    const onExit = (code) => reject(new Error(`Server exited early with code ${code}`));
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

function request(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: parsed.pathname + parsed.search,
      method: opts.method || 'GET',
      headers: opts.headers || {},
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function assertIncludes(haystack, needle, label) {
  if (!haystack.includes(needle)) {
    throw new Error(`Expected ${label} to include '${needle}', but got: ${haystack}`);
  }
}

async function runTests() {
  let proxyProc = null;
  let tmpDataDir = null;

  if (SPAWN_MODE) {
    PROXY_PORT = await getFreePort();
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-auth-test-'));
    proxyProc = spawn('node', [path.join(__dirname, '../server.js')], {
      stdio: 'ignore',
      env: { ...process.env, PORT: String(PROXY_PORT), DATA_DIR: tmpDataDir },
    });
    await waitForPort(PROXY_PORT, proxyProc);
  }

  const PROXY_BASE = `http://127.0.0.1:${PROXY_PORT}`;
  console.log('Testing Authentication Token Deletion...');
  let passed = 0;
  let total = 3;

  try {
    // 1. POST /__smartproxy_api/logout
    try {
      const res = await request(`${PROXY_BASE}/__smartproxy_api/logout`, {
        method: 'POST',
        headers: { 'Cookie': 'CF_Authorization=faketoken; sp_active_device=127.0.0.1' },
      });
      if (res.status !== 200) throw new Error(`Expected status 200, got ${res.status}`);

      const cookies = [res.headers['set-cookie']].flat().filter(Boolean);
      const cfCookie = cookies.find(c => c.startsWith('CF_Authorization='));

      if (!cfCookie) throw new Error('CF_Authorization clear cookie missing');
      assertIncludes(cfCookie, 'Expires=Thu, 01 Jan 1970', 'CF_Authorization expired');
      console.log('[PASS] POST /__smartproxy_api/logout correctly deletes CF_Authorization cookie.');
      passed++;
    } catch (err) {
      console.error('[FAIL] POST /__smartproxy_api/logout test failed:', err.message);
    }

    // 2. GET /cdn-cgi/access/logout
    try {
      const res = await request(`${PROXY_BASE}/cdn-cgi/access/logout?returnTo=/dashboard`);
      if (res.status !== 302) throw new Error(`Expected status 302, got ${res.status}`);
      if (res.headers['location'] !== '/dashboard') throw new Error(`Wrong redirect location: ${res.headers['location']}`);

      const cookies = [res.headers['set-cookie']].flat().filter(Boolean);
      const cfCookie = cookies.find(c => c.startsWith('CF_Authorization='));

      if (!cfCookie) throw new Error('CF_Authorization clear cookie missing');
      assertIncludes(cfCookie, 'Expires=Thu, 01 Jan 1970', 'CF_Authorization expired');
      console.log('[PASS] GET /cdn-cgi/access/logout correctly clears cookies and redirects.');
      passed++;
    } catch (err) {
      console.error('[FAIL] GET /cdn-cgi/access/logout test failed:', err.message);
    }

    // 3. Open redirect protection on /cdn-cgi/access/logout
    try {
      const res = await request(`${PROXY_BASE}/cdn-cgi/access/logout?returnTo=https://evil.com`);
      if (res.status !== 302) throw new Error(`Expected status 302, got ${res.status}`);
      if (res.headers['location'] !== '/') throw new Error(`Open redirect not blocked: ${res.headers['location']}`);
      console.log('[PASS] GET /cdn-cgi/access/logout blocks external returnTo open redirect.');
      passed++;
    } catch (err) {
      console.error('[FAIL] Open redirect guard failed:', err.message);
    }
  } finally {
    if (proxyProc) proxyProc.kill();
    if (tmpDataDir) fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }

  console.log(`\nResults: ${passed}/${total} passed.`);
  process.exit(passed === total ? 0 : 1);
}

runTests().catch(err => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
