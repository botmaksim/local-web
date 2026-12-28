'use strict';

/**
 * src/proxy.js
 *
 * Reverse-proxy middleware built on http-proxy-middleware (HPM).
 *
 * Request flow:
 *   1.  proxyRouter (Express middleware) runs first.
 *       - Explicit /{registeredIp}/… URLs route straight to that device (403 if unregistered).
 *       - Bare HTML navigation GET /{registeredIp} redirects 302 → /{registeredIp}/ so relative assets resolve properly.
 *       - Otherwise Host / Referer / `sp_active_device` / single-device heuristic resolves target.
 *       - Dashboard root `/` and static assets in frontend/dist are bypassed to Express SPA.
 *   2.  HPM `router` reads `req.spTarget` or resolves target for WebSocket upgrades,
 *       throwing 403/404/508 errors instead of connecting to an unintended fallback port.
 *   3.  `pathRewrite` strips leading /{ip} (literal or URL-encoded) and restores proxy URLs inside query strings.
 *   4.  `proxyReq` / `proxyReqWs` isolate cookies on device switches and rewrite headers.
 *   5.  `proxyRes` rewrites Location, Set-Cookie, and uncompressed HTML/CSS/JS/JSON bodies.
 */

const express = require('express');
const path    = require('path');
const fs      = require('fs');
const { PassThrough }           = require('node:stream');
const { createProxyMiddleware } = require('http-proxy-middleware');
const {
    getDevices,
    extractTargetFromUrl,
    isValidIp,
    isBlockedIp,
    matchDeviceByHost,
    resolveDeviceByIpSegment,
} = require('./devices');
const { trackCookies } = require('./cookie-tracker');
const {
    ipPrefixRegex,
    proxyOriginUrl,
    proxyBaseUrl,
    replaceAbsoluteUrls,
    rewriteRequestPath,
    rewriteRequestBody,
    rewriteLocationHeader,
    rewriteCookies,
    stripInternalCookies,
} = require('./url-rewriter');

const log = (level, msg) =>
    console.log(`[${new Date().toISOString()}] [${level}] ${msg}`);

const FRONTEND_DIST = path.join(__dirname, '..', 'frontend', 'dist');

const DEVICE_FILE_EXT_RE          = /\.(asp|cgi|php|htm|xml|json)$/i;
const DEVICE_PREFIX_RE            = /^\/(html|cgi-bin|webserver|api)\//i;
const MAX_REWRITE_BYTES           = 20 * 1024 * 1024; // 20 MB cap for in-memory text rewriting
const MAX_MULTIPART_REWRITE_BYTES = 256 * 1024;
const MAX_PROXY_HOPS              = 2;

// ---------------------------------------------------------------------------
// Headers stripped before forwarding to upstream devices.
// Home Assistant and many IoT devices reject X-Forwarded-* unless the proxy IP
// is in trusted_proxies; accept-encoding is stripped so text responses arrive
// uncompressed for URL rewriting.
// ---------------------------------------------------------------------------
const STRIP_HEADERS = [
    'accept-encoding',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'cf-connecting-ip',
    'cf-visitor',
    'cf-ray',
    'cf-ipcountry',
];

// ---------------------------------------------------------------------------
// Shared routing / header helpers
// ---------------------------------------------------------------------------

function isDeviceLikePath(reqPath) {
    if (!reqPath) return false;
    const pathOnly = reqPath.split(/[?#]/)[0];
    return DEVICE_FILE_EXT_RE.test(pathOnly) || DEVICE_PREFIX_RE.test(pathOnly);
}

function hasIpPrefix(urlPath, ip) {
    if (!urlPath || !ip) return false;
    return ipPrefixRegex(ip).test(urlPath);
}

function isDashboardStaticFile(reqPath) {
    if (!reqPath || reqPath === '/') return false;
    const cleanRel = reqPath.replace(/^\/+/, '');
    const resolved = path.resolve(FRONTEND_DIST, cleanRel);
    if (!resolved.startsWith(FRONTEND_DIST + path.sep)) return false;
    try {
        return fs.statSync(resolved).isFile();
    } catch {
        return false;
    }
}

function extractSpActiveDevice(req) {
    let cookieIp = req.cookies?.sp_active_device;
    if (!cookieIp && req.headers.cookie) {
        const match = req.headers.cookie.match(/(?:^|;\s*)sp_active_device=([^;]+)/);
        if (match) cookieIp = match[1];
    }
    if (cookieIp) {
        try { cookieIp = decodeURIComponent(cookieIp); } catch {}
    }
    return cookieIp || '';
}

function isHttpsRequest(req) {
    if (req.secure) return true;
    const rawProto = req.headers['x-forwarded-proto'];
    return typeof rawProto === 'string' &&
        rawProto.split(',')[0].trim().toLowerCase() === 'https';
}

function applyCookieIsolation(proxyReq, req, targetIp) {
    const cookieIp = extractSpActiveDevice(req);
    if (!cookieIp || cookieIp !== targetIp) {
        proxyReq.removeHeader('cookie');
        log('DEBUG', `Device switch (${cookieIp || 'none'} -> ${targetIp}), stripped cookies to prevent collisions.`);
        return;
    }
    const cleaned = stripInternalCookies(req.headers.cookie || '');
    if (cleaned) {
        proxyReq.setHeader('cookie', cleaned);
    } else {
        proxyReq.removeHeader('cookie');
    }
}

function applyTargetReferer(proxyReq, targetIp, targetBase) {
    const referer = proxyReq.getHeader('referer');
    if (!referer) return;
    try {
        const u = new URL(String(referer));
        const rPath = u.pathname.replace(ipPrefixRegex(targetIp), '') || '/';
        proxyReq.setHeader('referer', `${targetBase}${rPath}${u.search}`);
    } catch {
        proxyReq.setHeader('referer', `${targetBase}/`);
    }
}

function errorLabelForStatus(statusCode) {
    if (statusCode === 403) return { label: 'Forbidden', statusText: '403 Forbidden' };
    if (statusCode === 404) return { label: 'Not Found', statusText: '404 Not Found' };
    if (statusCode === 508) return { label: 'Loop Detected', statusText: '508 Loop Detected' };
    return { label: 'Bad Gateway', statusText: '502 Bad Gateway' };
}

/**
 * Resolve target device from Host header, URL path, Referer/Origin, session cookie,
 * or single-device path heuristic. Works for both Express `req` and raw WS `IncomingMessage`.
 *
 * @param {import('http').IncomingMessage} req
 * @param {Array<{ip: string, protocol: string, host?: string}>} devices
 * @returns {{ip: string, protocol: string, host?: string} | null}
 */
function resolveDevice(req, devices) {
    if (!devices || !devices.length) return null;

    // 0. Host-based matching (e.g. explicitly configured `device.host` or unambiguous subdomain)
    const hostDevice = matchDeviceByHost(req.headers.host, devices);
    if (hostDevice) {
        req.isHostTarget = true;
        return hostDevice;
    }

    // 1. Direct URL path: /{ip}/...
    const url = req.originalUrl || req.url || '';
    const directTarget = extractTargetFromUrl(url, devices);
    if (directTarget) return directTarget;

    // 2. Referer / Origin header path: https://domain/{ip}/...
    const sourceUrl = req.headers.referer || req.headers.origin;
    if (sourceUrl) {
        try {
            const parsed = new URL(sourceUrl);
            let refSegment = parsed.pathname.split('/').filter(Boolean)[0] || '';
            try { refSegment = decodeURIComponent(refSegment); } catch {}
            const segMatch = resolveDeviceByIpSegment(refSegment, devices);
            if (segMatch) return segMatch;

            const refHostDevice = matchDeviceByHost(parsed.host, devices);
            if (refHostDevice) return refHostDevice;
        } catch { /* ignore malformed URLs */ }
    }

    // 3. Session cookie: sp_active_device={ip}
    const cookieIp = extractSpActiveDevice(req);
    const cookieMatch = resolveDeviceByIpSegment(cookieIp, devices);
    if (cookieMatch) return cookieMatch;

    // 4. Device path heuristic when exactly 1 valid device is registered
    const reqPath = req.path ?? (req.url || '').split('?')[0];
    const validDevices = devices.filter(d => isValidIp(d.ip));
    if (isDeviceLikePath(reqPath) && validDevices.length === 1) {
        return validDevices[0];
    }

    return null;
}

// ---------------------------------------------------------------------------
// Proxy middleware (HPM)
// ---------------------------------------------------------------------------

const proxy = createProxyMiddleware({
    // Overridden dynamically by `router` on every request/upgrade
    target: 'http://127.0.0.1',

    router: (req) => {
        const hopCount = parseInt(req.headers['x-smartproxy-hop'] || '0', 10) || 0;
        if (hopCount >= MAX_PROXY_HOPS) {
            const err = new Error('Proxy loop back to Smart Proxy detected');
            err.statusCode = 508;
            throw err;
        }

        if (req.spTarget) {
            if (isBlockedIp(req.spTarget.ip)) {
                const err = new Error('Forbidden: blocked IP address');
                err.statusCode = 403;
                throw err;
            }
            return `${req.spTarget.protocol}://${req.spTarget.ip}`;
        }

        const devices = getDevices();
        const rawPath = (req.url || '').split(/[?#]/)[0];
        let firstSeg = rawPath.split('/').filter(Boolean)[0] || '';
        try { firstSeg = decodeURIComponent(firstSeg); } catch {}

        if (isValidIp(firstSeg) && !devices.some(d => d.ip === firstSeg)) {
            const err = new Error('Forbidden: device not registered');
            err.statusCode = 403;
            throw err;
        }

        const target = resolveDevice(req, devices);
        if (!target) {
            const err = new Error('No target device found');
            err.statusCode = 404;
            throw err;
        }
        if (isBlockedIp(target.ip)) {
            const err = new Error('Forbidden: blocked IP address');
            err.statusCode = 403;
            throw err;
        }

        req.spTarget = target;
        if (!hasIpPrefix(req.url || '/', target.ip)) {
            req.url = `/${target.ip}${req.url || '/'}`;
        }
        return `${target.protocol}://${target.ip}`;
    },

    secure:             false,
    changeOrigin:       true,
    selfHandleResponse: true,
    ws:                 true,

    pathRewrite: (urlPath, req) => {
        if (!urlPath) return '/';
        const target = req.spTarget;
        let newPath = urlPath;

        if (target) {
            newPath = newPath.replace(ipPrefixRegex(target.ip), '') || '/';
            if (!newPath.startsWith('/')) newPath = '/' + newPath;

            const pb = proxyBaseUrl(req, target.ip);
            const tb = `${target.protocol}://${target.ip}`;
            const po = proxyOriginUrl(req);
            newPath = rewriteRequestPath(newPath, pb, tb, po);
        } else {
            let first = urlPath.split(/[?#]/)[0].split('/').filter(Boolean)[0] || '';
            try { first = decodeURIComponent(first); } catch {}
            if (isValidIp(first)) {
                newPath = urlPath.replace(ipPrefixRegex(first), '') || '/';
                if (!newPath.startsWith('/')) newPath = '/' + newPath;
            }
        }
        return newPath;
    },

    on: {
        // ── Outgoing HTTP request ────────────────────────────────────────────
        proxyReq: (proxyReq, req) => {
            STRIP_HEADERS.forEach(h => proxyReq.removeHeader(h));
            const prevHop = parseInt(req.headers['x-smartproxy-hop'] || '0', 10) || 0;
            proxyReq.setHeader('x-smartproxy-hop', String(prevHop + 1));

            const target = req.spTarget;
            if (!target) return;

            const { ip: targetIp, protocol: targetProtocol } = target;
            applyCookieIsolation(proxyReq, req, targetIp);

            const targetBase = `${targetProtocol}://${targetIp}`;
            proxyReq.setHeader('host', targetIp);

            if (proxyReq.getHeader('origin')) {
                proxyReq.setHeader('origin', targetBase);
            }
            applyTargetReferer(proxyReq, targetIp, targetBase);
        },

        // ── Outgoing WebSocket ───────────────────────────────────────────────
        proxyReqWs: (proxyReq, req, socket) => {
            STRIP_HEADERS.forEach(h => proxyReq.removeHeader(h));
            const prevHop = parseInt(req.headers['x-smartproxy-hop'] || '0', 10) || 0;
            proxyReq.setHeader('x-smartproxy-hop', String(prevHop + 1));

            const target = req.spTarget || resolveDevice(req, getDevices());
            if (!target || isBlockedIp(target.ip)) {
                log('WS', 'No valid WS target device found — aborting');
                socket.destroy();
                return;
            }
            req.spTarget = target;

            const targetHost  = target.ip;
            const targetProto = target.protocol || 'http';
            const targetBase  = `${targetProto}://${targetHost}`;

            applyCookieIsolation(proxyReq, req, targetHost);
            proxyReq.setHeader('host', targetHost);

            if (proxyReq.getHeader('origin')) {
                proxyReq.setHeader('origin', targetBase);
            }
            applyTargetReferer(proxyReq, targetHost, targetBase);

            log('WS', `Proxying WebSocket to ${targetHost}`);
        },

        // ── Incoming response ────────────────────────────────────────────────
        proxyRes: (proxyRes, req, res) => {
            const target = req.spTarget;
            if (!target) {
                res.writeHead(proxyRes.statusCode, proxyRes.headers);
                proxyRes.pipe(res);
                return;
            }

            const { ip: targetIp, protocol: targetProtocol } = target;
            const isHostTarget = req.isHostTarget || false;
            const proxyBase = proxyBaseUrl(req, targetIp, isHostTarget);

            log('PROXY', `${req.method} ${req.originalUrl} → ${proxyRes.statusCode}`);

            const headers = { ...proxyRes.headers };

            if (headers['location']) {
                headers['location'] = rewriteLocationHeader(
                    headers['location'], targetIp, targetProtocol, proxyBase, isHostTarget
                );
            }

            if (headers['set-cookie']) {
                trackCookies(targetIp, headers['set-cookie']);
            }
            const isHttps = isHttpsRequest(req);
            const deviceCookies = headers['set-cookie']
                ? rewriteCookies(headers['set-cookie'], targetIp, { isHttps })
                : [];
            const secureFlag = isHttps ? '; Secure' : '';
            const spCookie = `sp_active_device=${encodeURIComponent(targetIp)}; Path=/; Max-Age=2592000; SameSite=Lax${secureFlag}`;
            headers['set-cookie'] = [...deviceCookies, spCookie];

            // Ensure shared caches / CDNs never mix responses across different device sessions
            const existingVary = headers['vary'] ? String(headers['vary']) : '';
            if (!/\bcookie\b/i.test(existingVary) && existingVary.trim() !== '*') {
                headers['vary'] = existingVary ? `${existingVary}, Cookie` : 'Cookie';
            }

            // Node's HTTP client already de-chunks responses
            delete headers['transfer-encoding'];

            const status = proxyRes.statusCode || 200;
            const hasNoBody = status === 204 || status === 304 || status < 200 || req.method === 'HEAD';
            if (hasNoBody) {
                if (status === 204 || status === 304) {
                    delete headers['content-length'];
                }
                res.writeHead(status, headers);
                proxyRes.pipe(res);
                return;
            }

            const contentType     = (headers['content-type'] || '').toLowerCase();
            const contentEncoding = (headers['content-encoding'] || '').toLowerCase();
            const isCompressed    = contentEncoding && contentEncoding !== 'identity';
            const declaredLength  = parseInt(headers['content-length'] || '0', 10);
            const tooLarge        = Number.isFinite(declaredLength) && declaredLength > MAX_REWRITE_BYTES;

            const isRewritable = !isCompressed && !tooLarge && (
                contentType.includes('text/html') ||
                contentType.includes('text/css') ||
                contentType.includes('javascript') ||
                contentType.includes('json')
            );

            if (!isRewritable) {
                res.writeHead(status, headers);
                proxyRes.pipe(res);
                return;
            }

            const chunks = [];
            let totalBytes = 0;
            let overflowed = false;

            proxyRes.on('error', (err) => {
                log('ERROR', `Upstream response stream error for ${req.originalUrl}: ${err.message}`);
                if (!res.headersSent) {
                    res.status(502).json({ error: 'Bad Gateway', message: err.message });
                } else if (!res.destroyed) {
                    res.destroy(err);
                }
            });

            proxyRes.on('data', chunk => {
                if (overflowed) return;
                totalBytes += chunk.length;
                if (totalBytes > MAX_REWRITE_BYTES) {
                    // Safety fallback: flush buffered chunks as raw stream without rewriting
                    overflowed = true;
                    res.writeHead(status, headers);
                    for (const c of chunks) res.write(c);
                    chunks.length = 0;
                    res.write(chunk);
                    proxyRes.pipe(res);
                    return;
                }
                chunks.push(chunk);
            });

            proxyRes.on('end', () => {
                if (overflowed || res.writableEnded || res.destroyed) return;
                let body = Buffer.concat(chunks).toString('utf8');
                body = replaceAbsoluteUrls(body, targetIp, req);

                const rewritten = Buffer.from(body, 'utf8');
                delete headers['etag'];
                delete headers['content-md5'];
                if (contentType.includes('text/html')) {
                    headers['cache-control'] = 'private, no-cache';
                }
                headers['content-length'] = String(rewritten.length);
                res.writeHead(status, headers);
                res.end(rewritten);
            });
        },

        // ── Proxy error ──────────────────────────────────────────────────────
        error: (err, req, res) => {
            log('ERROR', `Proxy error for ${req.originalUrl || req.url || ''}: ${err.message}`);
            const statusCode = err.statusCode || 502;
            const { label, statusText } = errorLabelForStatus(statusCode);
            if (res.headersSent) return;
            if (typeof res.status === 'function') {
                res.status(statusCode).json({ error: label, message: err.message });
            } else if (res.writable) {
                res.end(`HTTP/1.1 ${statusText}\r\nConnection: close\r\n\r\n`);
            }
        },
    },
});

// ---------------------------------------------------------------------------
// Express routing middleware
// ---------------------------------------------------------------------------

/**
 * proxyRouter decides how each request is handled:
 *
 *  1.  /__smartproxy_api/ → skip to the API router (next())
 *  2.  /{registeredIp}/…  → body-parse if needed, then proxy (403 if unregistered/blocked IP)
 *  3.  Host / Referer / cookie identifies a device:
 *        - Path is `/` (without device referer / host target) OR dashboard static file → SPA
 *        - Otherwise → prepend /{ip} to req.url and proxy
 *  4.  No device context → next() (SPA)
 */
function proxyRouter(req, res, next) {
    if (req.path.startsWith('/__smartproxy_api/')) return next();

    const hopCount = parseInt(req.headers['x-smartproxy-hop'] || '0', 10) || 0;
    if (hopCount >= MAX_PROXY_HOPS) {
        return res.status(508).json({
            error: 'Loop Detected',
            message: 'Proxy loop back to Smart Proxy detected',
        });
    }

    const devices    = getDevices();
    const rawSegment = req.path.split('/').filter(Boolean)[0] || '';
    let firstSegment = rawSegment;
    try { firstSegment = decodeURIComponent(rawSegment); } catch {}

    let targetDevice = null;
    let urlPrefix    = '';

    // ── Case 1: explicit /{ip}/… URL ────────────────────────────────────────
    if (isValidIp(firstSegment)) {
        const device = devices.find(d => d.ip === firstSegment);
        if (!device) {
            return res.status(403).json({ error: 'Forbidden: device not registered' });
        }

        // Redirect bare browser navigation `GET /{ip}` → `/{ip}/` so relative URLs resolve under `/{ip}/`
        const rawPathOnly = (req.originalUrl || req.url || '').split(/[?#]/)[0];
        const isBareRoot = !rawPathOnly.endsWith('/') && rawPathOnly.split('/').filter(Boolean).length === 1;
        const isHtmlNav = req.headers['sec-fetch-mode'] === 'navigate' ||
            /\btext\/html\b/i.test(req.headers.accept || '');
        if ((req.method === 'GET' || req.method === 'HEAD') && isBareRoot && isHtmlNav) {
            const rawUrl = req.originalUrl || req.url || '';
            const qIdx = rawUrl.indexOf('?');
            const search = qIdx !== -1 ? rawUrl.slice(qIdx) : '';
            return res.redirect(302, `/${device.ip}/${search}`);
        }

        targetDevice = device;
    } else {
        // ── Case 2: no IP prefix — check Host / Referer / cookie via resolveDevice
        const device = resolveDevice(req, devices);
        if (device) {
            if (req.method === 'GET' || req.method === 'HEAD') {
                let hasDeviceReferer = false;
                if (req.headers.referer) {
                    try {
                        const refUrl = new URL(req.headers.referer, 'http://localhost');
                        hasDeviceReferer =
                            hasIpPrefix(refUrl.pathname, device.ip) ||
                            Boolean(matchDeviceByHost(refUrl.host, devices)) ||
                            isDeviceLikePath(refUrl.pathname);
                    } catch { /* ignore malformed Referer */ }
                }

                if (req.path === '/' && !hasDeviceReferer && !req.isHostTarget) {
                    return next();
                }

                if (!req.isHostTarget && !hasDeviceReferer && req.path !== '/' && isDashboardStaticFile(req.path)) {
                    return next();
                }
            }

            targetDevice = device;
            urlPrefix = `/${device.ip}`;
        }
    }

    if (targetDevice) {
        if (isBlockedIp(targetDevice.ip)) {
            return res.status(403).json({ error: 'Forbidden: blocked IP address' });
        }

        req.spTarget = targetDevice;
        if (urlPrefix && !hasIpPrefix(req.url, targetDevice.ip)) {
            // Silently prepend IP prefix internally; 307 redirects break XHR POSTs with CORS errors
            req.url = `${urlPrefix}${req.url}`;
        }

        const methodCanHaveBody = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
        const ct = (req.headers['content-type'] || '').toLowerCase();
        const declaredLen = parseInt(req.headers['content-length'] || '0', 10);
        const isSmallMultipart = ct.includes('multipart/form-data') &&
            (req.path.includes('/auth/') || (Number.isFinite(declaredLen) && declaredLen > 0 && declaredLen <= MAX_MULTIPART_REWRITE_BYTES));

        const needsBodyParse = methodCanHaveBody && (
            ct.includes('application/json') ||
            ct.includes('+json') ||
            ct.includes('application/x-www-form-urlencoded') ||
            isSmallMultipart ||
            req.path.includes('/auth/login_flow') ||
            req.path.includes('/auth/token')
        );

        if (needsBodyParse) {
            let parser;
            if (ct.includes('json')) {
                parser = express.json({ verify: (r, _res, buf) => { r._rawBody = buf; } });
            } else if (ct.includes('application/x-www-form-urlencoded')) {
                parser = express.urlencoded({ extended: true, verify: (r, _res, buf) => { r._rawBody = buf; } });
            } else {
                parser = express.raw({ type: () => true, limit: '10mb', verify: (r, _res, buf) => { r._rawBody = buf; } });
            }

            return parser(req, res, (err) => {
                if (err) {
                    if (err.type === 'entity.too.large') {
                        return res.status(413).json({ error: 'Payload Too Large' });
                    }
                    if (!req._rawBody) {
                        return res.status(400).json({ error: 'Invalid request body' });
                    }
                }
                const bodyBuf = rewriteBody(req, targetDevice, ct);
                patchReqStream(req, bodyBuf);
                return proxy(req, res, next);
            });
        }

        return proxy(req, res, next);
    }

    // ── Case 3: no device context — serve SPA ───────────────────────────────
    return next();
}

// ---------------------------------------------------------------------------
// Body rewriting & stream patching helpers
// ---------------------------------------------------------------------------

function rewriteBody(req, device, ct) {
    const bodyBuf = req._rawBody || Buffer.alloc(0);
    if (!bodyBuf.length) return bodyBuf;

    const pb = proxyBaseUrl(req, device.ip);
    const tb = `${device.protocol}://${device.ip}`;
    const po = proxyOriginUrl(req);

    try {
        // Avoid decoding binary multipart uploads unless the payload actually references our host
        const hostNeedle = (req.headers.host || '').split(':')[0];
        if (ct.includes('multipart/form-data') && hostNeedle && !bodyBuf.includes(hostNeedle)) {
            return bodyBuf;
        }

        const str = bodyBuf.toString('utf8');
        let rewritten;
        if (ct.includes('json')) {
            rewritten = JSON.stringify(rewriteRequestBody(JSON.parse(str), pb, tb, po));
        } else {
            rewritten = rewriteRequestPath(str, pb, tb, po);
        }
        if (rewritten === str) return bodyBuf;
        return Buffer.from(rewritten, 'utf8');
    } catch (e) {
        log('ERROR', `Body rewrite failed: ${e.message}`);
        return bodyBuf;
    }
}

/**
 * After express body middleware consumes `req`, wire a PassThrough stream with the
 * (possibly rewritten) buffer so HPM/httpxy pipes the body downstream cleanly.
 */
function patchReqStream(req, bodyBuf) {
    const stream = new PassThrough();
    stream.end(bodyBuf);

    req.pipe           = (...a) => stream.pipe(...a);
    req.unpipe         = (...a) => { stream.unpipe(...a); return req; };
    req.on             = (...a) => { stream.on(...a); return req; };
    req.once           = (...a) => { stream.once(...a); return req; };
    req.off            = (...a) => { stream.off(...a); return req; };
    req.removeListener = (...a) => { stream.removeListener(...a); return req; };
    req.resume         = ()     => { stream.resume(); return req; };
    req.pause          = ()     => { stream.pause(); return req; };
    req.read           = (...a) => stream.read(...a);

    if (bodyBuf.length > 0 || req.headers['content-length'] !== undefined || req.headers['transfer-encoding'] !== undefined) {
        req.headers['content-length'] = String(bodyBuf.length);
    }
    delete req.headers['transfer-encoding'];
}

module.exports = {
    proxyRouter,
    proxy,
    resolveDevice,
    FRONTEND_DIST,
    isDeviceLikePath,
};
