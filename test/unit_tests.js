/**
 * test/unit_tests.js
 *
 * Fast unit tests for Smart Proxy core modules (zero external dependencies).
 * Covers edge cases in devices, cookie-tracker, auth, url-rewriter, and resolveDevice.
 */

'use strict';

const assert = require('assert');
const fs     = require('fs');
const os     = require('os');
const path   = require('path');

const devicesMod = require('../src/devices');
const trackerMod = require('../src/cookie-tracker');
const authMod    = require('../src/auth');
const rewriter   = require('../src/url-rewriter');
const proxyMod   = require('../src/proxy');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  [PASS]  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL]  ${name}`);
    console.error(`          ${err.message}`);
    failed++;
  }
}

console.log('═══════════════════════════════════════════════');
console.log('  Smart Proxy — Unit Tests');
console.log('═══════════════════════════════════════════════\n');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-unit-'));
const prevDataDir = process.env.DATA_DIR;
const prevAllowLoopback = process.env.ALLOW_LOOPBACK;
process.env.DATA_DIR = tmpDir;

try {
  // ── devices.js ──────────────────────────────────────────────────────────
  console.log('── src/devices.js ───────────────────────────────');

  test('isValidIp accepts valid IPv4 with optional port', () => {
    assert.strictEqual(devicesMod.isValidIp('192.168.1.1'), true);
    assert.strictEqual(devicesMod.isValidIp('10.0.0.1:8080'), true);
    assert.strictEqual(devicesMod.isValidIp('0.0.0.0:1'), true);
    assert.strictEqual(devicesMod.isValidIp('255.255.255.255:65535'), true);
  });

  test('isValidIp rejects malformed IPs and ports', () => {
    assert.strictEqual(devicesMod.isValidIp(''), false);
    assert.strictEqual(devicesMod.isValidIp(null), false);
    assert.strictEqual(devicesMod.isValidIp('192.168.1'), false);
    assert.strictEqual(devicesMod.isValidIp('1.2.3.4.5'), false);
    assert.strictEqual(devicesMod.isValidIp('01.1.1.1'), false);
    assert.strictEqual(devicesMod.isValidIp('192.168.1.256'), false);
    assert.strictEqual(devicesMod.isValidIp('192.168.1.1:0'), false);
    assert.strictEqual(devicesMod.isValidIp('192.168.1.1:65536'), false);
    assert.strictEqual(devicesMod.isValidIp('192.168.1.1:80:90'), false);
    assert.strictEqual(devicesMod.isValidIp('192.168.1.1:80@evil.com'), false);
  });

  test('isValidHostname validates domain names properly', () => {
    assert.strictEqual(devicesMod.isValidHostname('huawei-web.mybox.online'), true);
    assert.strictEqual(devicesMod.isValidHostname('router.local:8443'), true);
    assert.strictEqual(devicesMod.isValidHostname('localhost'), false);
    assert.strictEqual(devicesMod.isValidHostname('http://evil.com'), false);
    assert.strictEqual(devicesMod.isValidHostname('bad host.com'), false);
    assert.strictEqual(devicesMod.isValidHostname('evil.com/path'), false);
  });

  test('isBlockedIp blocks loopback, link-local, 0.0.0.0, and IPv6 ::1 when ALLOW_LOOPBACK unset', () => {
    delete process.env.ALLOW_LOOPBACK;
    assert.strictEqual(devicesMod.isBlockedIp('127.0.0.1'), true);
    assert.strictEqual(devicesMod.isBlockedIp('127.0.1.1:8080'), true);
    assert.strictEqual(devicesMod.isBlockedIp('0.0.0.0'), true);
    assert.strictEqual(devicesMod.isBlockedIp('169.254.169.254'), true);
    assert.strictEqual(devicesMod.isBlockedIp('[::1]:9091'), true);
    assert.strictEqual(devicesMod.isBlockedIp('192.168.1.1'), false);
    assert.strictEqual(devicesMod.isBlockedIp('10.0.0.5:8123'), false);
    process.env.ALLOW_LOOPBACK = prevAllowLoopback;
  });

  test('extractTargetFromUrl handles query strings before slash and URL-encoded colons', () => {
    const devs = [{ ip: '192.168.1.1:8080', protocol: 'https' }];
    assert.deepStrictEqual(
      devicesMod.extractTargetFromUrl('/192.168.1.1:8080?foo=1', devs),
      { ip: '192.168.1.1:8080', protocol: 'https' }
    );
    assert.deepStrictEqual(
      devicesMod.extractTargetFromUrl('/192.168.1.1%3A8080/status', devs),
      { ip: '192.168.1.1:8080', protocol: 'https' }
    );
    assert.strictEqual(devicesMod.extractTargetFromUrl('/192.168.1.10/status', devs), null);
  });

  test('resolveDeviceByIpSegment enforces strict port matching', () => {
    const devs = [
      { id: '1', name: 'A', ip: '127.0.0.1:8082' },
      { id: '2', name: 'B', ip: '127.0.0.1:18080' },
    ];
    assert.strictEqual(devicesMod.resolveDeviceByIpSegment('127.0.0.1:18080', devs).id, '2');
    assert.strictEqual(devicesMod.resolveDeviceByIpSegment('127.0.0.1:9999', devs), null);
    assert.strictEqual(devicesMod.resolveDeviceByIpSegment('127.0.0.1', devs).id, '1');
  });

  test('matchDeviceByHost matches explicit host & unambiguous subdomain without locking out 1-device dashboard', () => {
    const oneDevice = [{ id: '1', name: 'Huawei', ip: '192.168.100.1', protocol: 'http' }];
    // Must NOT hijack dashboard domain even when only 1 device exists
    assert.strictEqual(devicesMod.matchDeviceByHost('voinov-web.mybsu.online', oneDevice), null);
    assert.strictEqual(devicesMod.matchDeviceByHost('home.com', [{ id: '2', name: 'Home', ip: '192.168.1.1' }]), null);

    // Subdomain token match (3+ labels)
    assert.strictEqual(devicesMod.matchDeviceByHost('huawei-web.mybox.online', oneDevice).id, '1');

    // Explicit host field
    const hostDevices = [
      { id: '1', name: 'Router 1', ip: '192.168.1.1', host: 'r1.mybox.online' },
      { id: '2', name: 'Router 2', ip: '192.168.1.2' },
    ];
    assert.strictEqual(devicesMod.matchDeviceByHost('r1.mybox.online:443', hostDevices).id, '1');
    assert.strictEqual(devicesMod.matchDeviceByHost('other.mybox.online', hostDevices), null);
  });

  test('getDevices/saveDevices handles atomic persistence, legacy migration, and corrupt JSON', () => {
    devicesMod.resetDeviceCache();
    assert.deepStrictEqual(devicesMod.getDevices(), []);

    fs.writeFileSync(path.join(tmpDir, 'devices.json'), JSON.stringify([{ id: '1', name: 'Old', ip: '192.168.1.1' }]));
    devicesMod.resetDeviceCache();
    const migrated = devicesMod.getDevices();
    assert.strictEqual(migrated[0].protocol, 'http');

    devicesMod.saveDevices([{ id: '2', name: 'New', ip: '192.168.1.2', protocol: 'https' }]);
    devicesMod.resetDeviceCache();
    assert.strictEqual(devicesMod.getDevices()[0].protocol, 'https');

    fs.writeFileSync(path.join(tmpDir, 'devices.json'), '{bad json');
    devicesMod.resetDeviceCache();
    assert.deepStrictEqual(devicesMod.getDevices(), []);
  });

  // ── cookie-tracker.js ───────────────────────────────────────────────────
  console.log('\n── src/cookie-tracker.js ────────────────────────');

  test('trackCookies persists unique cookie names per device and clearTrackedCookies removes them', () => {
    trackerMod.resetCookieTrackerCache();
    trackerMod.trackCookies('192.168.1.1', ['sid=123; Path=/', 'sid=456; HttpOnly', 'lang=en']);
    assert.deepStrictEqual(trackerMod.getTrackedCookies('192.168.1.1'), ['sid', 'lang']);

    trackerMod.resetCookieTrackerCache();
    assert.deepStrictEqual(trackerMod.getTrackedCookies('192.168.1.1'), ['sid', 'lang']);

    trackerMod.clearTrackedCookies('192.168.1.1');
    trackerMod.resetCookieTrackerCache();
    assert.deepStrictEqual(trackerMod.getTrackedCookies('192.168.1.1'), []);
  });

  // ── auth.js ─────────────────────────────────────────────────────────────
  console.log('\n── src/auth.js ──────────────────────────────────');

  test('parseJwtPayload and getAuthDetails extract Cloudflare team and email', () => {
    const jwt = 'hdr.' + Buffer.from(JSON.stringify({
      iss: 'https://myteam.cloudflareaccess.com/',
      email: 'alice@example.com',
    })).toString('base64url') + '.sig';
    const details = authMod.getAuthDetails({ cookies: { CF_Authorization: jwt }, headers: {} });
    assert.strictEqual(details.teamDomain, 'https://myteam.cloudflareaccess.com');
    assert.strictEqual(details.teamLogoutUrl, 'https://myteam.cloudflareaccess.com/cdn-cgi/access/logout');
    assert.strictEqual(details.email, 'alice@example.com');
    assert.strictEqual(authMod.parseJwtPayload('invalid'), null);
    assert.strictEqual(authMod.parseJwtPayload('h.' + Buffer.from('{bad').toString('base64url') + '.s'), null);

    // Custom issuer & CF_TEAM_NAME fallback
    const customJwt = 'hdr.' + Buffer.from(JSON.stringify({ iss: 'https://auth.custom.org/' })).toString('base64url') + '.sig';
    assert.strictEqual(
      authMod.getAuthDetails({ cookies: { CF_Authorization: customJwt }, headers: {} }).teamLogoutUrl,
      'https://auth.custom.org/cdn-cgi/access/logout'
    );

    const prevTeam = process.env.CF_TEAM_NAME;
    process.env.CF_TEAM_NAME = 'envteam';
    assert.strictEqual(
      authMod.getAuthDetails({ cookies: {}, headers: {} }).teamLogoutUrl,
      'https://envteam.cloudflareaccess.com/cdn-cgi/access/logout'
    );
    if (prevTeam === undefined) delete process.env.CF_TEAM_NAME;
    else process.env.CF_TEAM_NAME = prevTeam;
  });

  test('sanitizeReturnTo blocks open redirects and accepts relative/same-origin paths', () => {
    assert.strictEqual(authMod.sanitizeReturnTo('/dashboard', 'proxy.local'), '/dashboard');
    assert.strictEqual(authMod.sanitizeReturnTo('https://proxy.local/app?x=1', 'proxy.local'), '/app?x=1');
    assert.strictEqual(authMod.sanitizeReturnTo('https://evil.com', 'proxy.local'), '/');
    assert.strictEqual(authMod.sanitizeReturnTo('//evil.com', 'proxy.local'), '/');
    assert.strictEqual(authMod.sanitizeReturnTo('/\\evil.com', 'proxy.local'), '/');
    assert.strictEqual(authMod.sanitizeReturnTo('/ok\r\nSet-Cookie: x=1', 'proxy.local'), '/');
  });

  test('clearAuthCookies handles both IPv4 and multi-label domain hostnames', () => {
    const ipCleared = [];
    authMod.clearAuthCookies({ hostname: '192.168.1.50', cookies: {} }, { clearCookie: (name, opts) => ipCleared.push({ name, opts }) });
    assert(ipCleared.every(c => !c.opts.domain), 'IPv4 hostname must not produce domain cookie options');

    const domCleared = [];
    authMod.clearAuthCookies(
      { hostname: 'sub.mybox.online', cookies: { CF_AppSession: 'x', custom_auth: 'y' } },
      { clearCookie: (name, opts) => domCleared.push({ name, opts }) }
    );
    assert(domCleared.some(c => c.opts.domain === '.mybox.online'), 'must include parent domain');
    assert(domCleared.some(c => c.opts.domain === 'sub.mybox.online'), 'must include exact host');
  });

  // ── url-rewriter.js ─────────────────────────────────────────────────────
  console.log('\n── src/url-rewriter.js ──────────────────────────');

  test('rewriteBase64State does not double-replace when toUrl contains fromUrl', () => {
    const rawState = Buffer.from(JSON.stringify({
      hassUrl: 'http://192.168.100.10',
      clientId: 'http://192.168.100.10/',
    })).toString('base64');
    const out = rewriter.rewriteBase64State(
      `state=${encodeURIComponent(rawState)}`,
      '192.168.100.10',
      'https://proxy.example.com/192.168.100.10'
    );
    const decoded = JSON.parse(Buffer.from(decodeURIComponent(out.slice(6)), 'base64').toString('utf8'));
    assert.strictEqual(decoded.hassUrl, 'https://proxy.example.com/192.168.100.10');
    assert.strictEqual(decoded.clientId, 'https://proxy.example.com/192.168.100.10/');
  });

  test('replaceAbsoluteUrls respects IP/port boundaries, protocol-relative URLs, bare location="/", and strips CF insights', () => {
    const req = { headers: { host: 'proxy.example.com', 'x-forwarded-proto': 'https, http' }, isHostTarget: false };
    const input = [
      'http://192.168.1.1/a',
      '//192.168.1.1/proto-rel',
      'http://192.168.1.10/b',
      'http%3A%2F%2F192.168.1.1%2Fc',
      'http:\\/\\/192.168.1.1\\/d',
      'location = "/"',
      'my_location = "/"',
      '<meta http-equiv="refresh" content="0; url=/">',
      '<script defer src="https://static.cloudflareinsights.com/beacon.min.js" integrity="sha512-abc"></script>',
    ].join(' ');
    const out = rewriter.replaceAbsoluteUrls(input, '192.168.1.1', req);
    assert(out.includes('https://proxy.example.com/192.168.1.1/a'));
    assert(out.includes('https://proxy.example.com/192.168.1.1/proto-rel'), 'protocol-relative self URL must rewrite');
    assert(out.includes('http://192.168.1.10/b'), 'must not rewrite 192.168.1.10');
    assert(out.includes(encodeURIComponent('https://proxy.example.com/192.168.1.1') + '%2Fc'));
    assert(out.includes('https:\\/\\/proxy.example.com\\/192.168.1.1\\/d'));
    assert(out.includes('location = "/192.168.1.1/"'), 'bare location="/" must rewrite');
    assert(out.includes('my_location = "/"'), 'identifier ending in _location must NOT rewrite');
    assert(out.includes('url=/192.168.1.1/'));
    assert(!out.includes('cloudflareinsights'));
  });

  test('rewriteRequestPath handles &-delimited URL-encoded proxyOrigin and escapes regex dots', () => {
    const pb = 'https://proxy.example.com/192.168.1.1';
    const tb = 'http://192.168.1.1';
    const po = 'https://proxy.example.com';

    const body = `grant_type=authorization_code&client_id=${encodeURIComponent(po)}&redirect_uri=${encodeURIComponent(pb + '/cb')}`;
    const out = rewriter.rewriteRequestPath(body, pb, tb, po);
    assert.strictEqual(
      out,
      `grant_type=authorization_code&client_id=${encodeURIComponent(tb)}&redirect_uri=${encodeURIComponent(tb + '/cb')}`
    );

    // Must not match regex wildcard dot (e.g. proxyXexample.com)
    const untouched = rewriter.rewriteRequestPath('client_id=https%3A%2F%2FproxyXexample.com&x=1', pb, tb, po);
    assert(untouched.includes('proxyXexample.com'));
  });

  test('rewriteRequestBody recursively rewrites nested objects and arrays', () => {
    const out = rewriter.rewriteRequestBody(
      { client_id: 'https://proxy.local/', nested: [{ redirect: 'https://proxy.local/192.168.1.1/cb' }], count: 3 },
      'https://proxy.local/192.168.1.1',
      'http://192.168.1.1',
      'https://proxy.local'
    );
    assert.strictEqual(out.client_id, 'http://192.168.1.1/');
    assert.strictEqual(out.nested[0].redirect, 'http://192.168.1.1/cb');
    assert.strictEqual(out.count, 3);
  });

  test('rewriteLocationHeader avoids prefix collisions, protocol-relative corruption, and handles hostTarget', () => {
    assert.strictEqual(
      rewriter.rewriteLocationHeader('http://192.168.1.10/login', '192.168.1.1', 'http', 'http://proxy/192.168.1.1', false),
      'http://192.168.1.10/login'
    );
    assert.strictEqual(
      rewriter.rewriteLocationHeader('//example.com/sso', '192.168.1.1', 'http', 'http://proxy/192.168.1.1', false),
      '//example.com/sso'
    );
    assert.strictEqual(
      rewriter.rewriteLocationHeader('//192.168.1.1/dashboard', '192.168.1.1', 'http', 'http://proxy/192.168.1.1', false),
      'http://proxy/192.168.1.1/dashboard'
    );
    assert.strictEqual(
      rewriter.rewriteLocationHeader('/192.168.1.10/login', '192.168.1.1', 'http', 'http://proxy/192.168.1.1', false),
      '/192.168.1.1/192.168.1.10/login'
    );
    assert.strictEqual(
      rewriter.rewriteLocationHeader('/html/index.asp', '192.168.1.1', 'http', 'https://huawei.mybox.online', true),
      '/html/index.asp'
    );
  });

  test('rewriteCookies & stripInternalCookies sanitize cookie attributes and proxy tokens', () => {
    const httpCookies = rewriter.rewriteCookies(
      'sid=abc; Domain=192.168.1.1; Path=/admin; Secure; SameSite=None',
      '192.168.1.1',
      { isHttps: false }
    );
    assert(!httpCookies[0].includes('Domain='));
    assert(httpCookies[0].includes('Path=/'));
    assert(!httpCookies[0].includes('Secure'));
    assert(httpCookies[0].includes('SameSite=Lax'));

    const cleaned = rewriter.stripInternalCookies(
      'CF_Authorization=jwt; sp_active_device=192.168.1.1; SessionID=hw123; theme=dark'
    );
    assert.strictEqual(cleaned, 'SessionID=hw123; theme=dark');
    assert.strictEqual(rewriter.stripInternalCookies('sp_active_device=192.168.1.1'), null);
  });

  test('replaceAbsoluteUrls fast-path respects contentType and ipPrefixRegex is cached', () => {
    const req = { headers: { host: 'proxy.example.com', 'x-forwarded-proto': 'https' }, isHostTarget: false };
    const sample = [
      'http://192.168.1.1/api',
      'location = "/"',
      '<meta http-equiv="refresh" content="0; url=/">',
      '<script src="https://static.cloudflareinsights.com/beacon.min.js"></script>',
    ].join(' ');

    const jsOut = rewriter.replaceAbsoluteUrls(sample, '192.168.1.1', req, 'application/javascript');
    assert(jsOut.includes('https://proxy.example.com/192.168.1.1/api'));
    assert(jsOut.includes('location = "/192.168.1.1/"'));
    assert(jsOut.includes('url=/'), 'JS fast-path must skip HTML meta refresh');
    assert(jsOut.includes('cloudflareinsights'), 'JS fast-path must skip HTML beacon stripping');

    const cssOut = rewriter.replaceAbsoluteUrls(sample, '192.168.1.1', req, 'text/css');
    assert(cssOut.includes('https://proxy.example.com/192.168.1.1/api'));
    assert(cssOut.includes('location = "/"'), 'CSS fast-path must skip JS root redirect');
    assert(cssOut.includes('url=/'), 'CSS fast-path must skip HTML meta refresh');

    const jsonOut = rewriter.replaceAbsoluteUrls(sample, '192.168.1.1', req, 'application/json');
    assert(jsonOut.includes('https://proxy.example.com/192.168.1.1/api'));
    assert(jsonOut.includes('location = "/"'), 'JSON fast-path must skip JS root redirect');
    assert(jsonOut.includes('cloudflareinsights'), 'JSON fast-path must skip HTML beacon stripping');

    const htmlOut = rewriter.replaceAbsoluteUrls(sample, '192.168.1.1', req, 'text/html; charset=utf-8');
    assert(htmlOut.includes('https://proxy.example.com/192.168.1.1/api'));
    assert(htmlOut.includes('location = "/192.168.1.1/"'));
    assert(htmlOut.includes('url=/192.168.1.1/'));
    assert(!htmlOut.includes('cloudflareinsights'));

    // Cached RegExp reuse + bounded eviction check
    const r1 = rewriter.ipPrefixRegex('192.168.1.77:8080');
    const r2 = rewriter.ipPrefixRegex('192.168.1.77:8080');
    assert.strictEqual(r1, r2, 'ipPrefixRegex should return cached RegExp instance');
    for (let i = 0; i < 140; i++) {
      assert(rewriter.ipPrefixRegex(`10.0.0.${i}:80`).test(`/10.0.0.${i}:80/ok`));
    }

    // rewriteRequestPath fast-path leaves non-URL/non-state strings untouched
    const pb = 'https://proxy.example.com/192.168.1.1';
    const tb = 'http://192.168.1.1';
    assert.strictEqual(
      rewriter.rewriteRequestPath('/cgi-bin/luci/;stok=abc/admin/status?form=internet', pb, tb, 'https://proxy.example.com'),
      '/cgi-bin/luci/;stok=abc/admin/status?form=internet'
    );
  });

  // ── proxy.js resolveDevice ──────────────────────────────────────────────
  console.log('\n── src/proxy.js (resolveDevice) ─────────────────');

  test('resolveDevice handles raw WS IncomingMessage without req.path', () => {
    const devs = [{ id: '1', name: 'HA', ip: '192.168.100.10', protocol: 'http' }];
    const rawWsReq = {
      url: '/api/websocket',
      headers: { host: 'localhost:9091' },
    };
    assert.strictEqual(proxyMod.resolveDevice(rawWsReq, devs).ip, '192.168.100.10');
  });
} finally {
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;

  if (prevAllowLoopback === undefined) delete process.env.ALLOW_LOOPBACK;
  else process.env.ALLOW_LOOPBACK = prevAllowLoopback;

  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('\n═══════════════════════════════════════════════');
console.log(`  Unit Results: ${passed} passed, ${failed} failed`);
console.log('═══════════════════════════════════════════════\n');
process.exit(failed > 0 ? 1 : 0);
