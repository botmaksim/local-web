'use strict';

/**
 * src/url-rewriter.js
 *
 * URL, header and cookie rewriting utilities for the proxy.
 *
 * Proxied devices emit their own origin (e.g. http://192.168.100.10) in:
 *   - plain:             http://192.168.100.10/path
 *   - protocol-relative: //192.168.100.10/path
 *   - URL-encoded:       http%3A%2F%2F192.168.100.10%2Fpath
 *   - JSON-escaped:      http:\/\/192.168.100.10\/path
 *   - Base64 JSON:       state=eyJoYXNzVXJsIjoiaHR0cDovLzE5Mi4xNjguMTAwLjEwIn0=
 *
 * Responses rewrite these to the external proxy base URL, while outgoing
 * requests perform the reverse transformation so upstream devices (such as
 * Home Assistant OAuth) receive the internal origin they expect.
 *
 * Note on HTML DOM rewriting: aggressive DOM mutation (<base>, rewriting all
 * relative href/src attributes, or monkey-patching history.pushState) is
 * intentionally avoided because modern SPAs rely on exact pathname matching;
 * relative paths are recovered via Referer and the `sp_active_device` cookie.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Escape a string for use inside a RegExp literal. */
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const PLAIN_END_BOUNDARY   = '(?=[/?#"\'\\\\<>\\s,;\\)\\]}&]|$)';
const ENCODED_END_BOUNDARY = '(?=%2[fF]|%3[fF]|%23|%26|[/?#"\'\\\\<>\\s,;\\)\\]}&]|$)';
const JS_ROOT_REDIRECT_RE  = /(?<![.\w$])((?:(?:window|document|top|parent|self)\.)*location(?:\.(?:href|pathname|replace|assign))?)(\s*(?:=|\()\s*)(['"])\/\3/g;
const META_REFRESH_RE      = /(<meta\s+[^>]*http-equiv\s*=\s*['"]?refresh['"]?[^>]*content\s*=\s*['"]?\d+\s*;\s*url\s*=\s*['"]?)\/([^'"]*['"]?\s*\/?>)/gi;
const CF_BEACON_RE         = /<script\b[^>]*static\.cloudflareinsights\.com[^>]*>\s*<\/script>/gi;
const URL_OR_STATE_RE      = /http|state=/i;
const MAX_REGEX_CACHE      = 128;

const _targetRegexCache = new Map();

function getTargetRegexes(targetIp) {
    const cached = _targetRegexCache.get(targetIp);
    if (cached) return cached;

    if (_targetRegexCache.size >= MAX_REGEX_CACHE) {
        const oldestKey = _targetRegexCache.keys().next().value;
        _targetRegexCache.delete(oldestKey);
    }

    const escapedTarget  = escapeRegex(targetIp);
    const portOpt        = defaultPortOptional(targetIp);
    const encodedTarget  = escapeRegex(encodeURIComponent(targetIp));
    const encodedPortOpt = targetIp.includes(':') ? '' : '(?:%3A(?:80|443))?';
    const prefixAlt      = escapedTarget === encodedTarget
        ? escapedTarget
        : `(?:${escapedTarget}|${encodedTarget})`;

    const entry = {
        baseHost: targetIp.split(':')[0],
        ipPrefixRe: new RegExp(`^/${prefixAlt}(?=[/?#]|$)`, 'i'),
        targetRe: new RegExp(`https?://${escapedTarget}${portOpt}${PLAIN_END_BOUNDARY}`, 'g'),
        protoRelRe: new RegExp(`(^|["'(\\s=])//${escapedTarget}${portOpt}${PLAIN_END_BOUNDARY}`, 'g'),
        jsonSlashedRe: new RegExp(`https?:\\\\/\\\\/${escapedTarget}${portOpt}${PLAIN_END_BOUNDARY}`, 'g'),
        encodedTargetRe: new RegExp(`https?%3A%2F%2F${encodedTarget}${encodedPortOpt}${ENCODED_END_BOUNDARY}`, 'gi'),
        absLocationRe: new RegExp(`^(?:https?:)?//${escapedTarget}${portOpt}(?=[/?#]|$)`),
    };
    _targetRegexCache.set(targetIp, entry);
    return entry;
}

/**
 * Build (or retrieve cached) RegExp matching a leading `/{ip}` path segment in both literal
 * (`:port`) and URL-encoded (`%3Aport`) forms, bounded by `/`, `?`, `#`, or end.
 * @param {string} ip
 * @returns {RegExp}
 */
function ipPrefixRegex(ip) {
    return getTargetRegexes(ip).ipPrefixRe;
}

/**
 * Extract the scheme (`http` or `https`) and host from an incoming request,
 * taking the first value of `X-Forwarded-Proto` if set by an upstream proxy.
 * @param {import('http').IncomingMessage} req
 * @returns {{ proto: string, host: string }}
 */
function getRequestOriginParts(req) {
    const rawProto = req.headers['x-forwarded-proto'];
    const proto = (typeof rawProto === 'string' && rawProto.trim())
        ? rawProto.split(',')[0].trim()
        : (req.protocol || 'http');
    const host = req.headers.host || 'localhost';
    return { proto, host };
}

/**
 * Derive the external proxy origin (without device IP prefix).
 * @param {import('http').IncomingMessage} req
 * @returns {string}
 */
function proxyOriginUrl(req) {
    const { proto, host } = getRequestOriginParts(req);
    return `${proto}://${host}`;
}

/**
 * Derive the external proxy base URL from an incoming request.
 * Honours X-Forwarded-Proto set by a reverse proxy / CDN in front of us.
 * @param {import('http').IncomingMessage} req
 * @param {string} targetIp
 * @param {boolean} [isHostTarget=false]
 * @returns {string}  e.g. "https://proxy.example.com/192.168.100.10"
 */
function proxyBaseUrl(req, targetIp, isHostTarget = false) {
    const origin = proxyOriginUrl(req);
    if (isHostTarget || req.isHostTarget || !targetIp) {
        return origin;
    }
    return `${origin}/${targetIp}`;
}

function defaultPortOptional(targetIp) {
    return targetIp.includes(':') ? '' : '(?::(?:80|443))?';
}

// ---------------------------------------------------------------------------
// Base64-state rewriter (used by Home Assistant OAuth)
// ---------------------------------------------------------------------------

/**
 * Replace occurrences of `fromUrl` inside a Base64-encoded JSON `state`
 * parameter (e.g. `state=eyJ...`) in a single pass so replacements never
 * re-match their own output.
 *
 * @param {string} text
 * @param {string} fromUrl
 * @param {string} toUrl
 * @returns {string}
 */
function rewriteBase64State(text, fromUrl, toUrl) {
    if (!text || !fromUrl || !text.includes('state=')) return text;
    return text.replace(/state=([a-zA-Z0-9+/=_%-]+)/g, (match, b64) => {
        try {
            const decoded = Buffer.from(decodeURIComponent(b64), 'base64').toString('utf8');
            if (!decoded.includes(fromUrl)) return match;

            const escaped = escapeRegex(fromUrl);
            const regexStr = fromUrl.startsWith('http')
                ? `${escaped}${PLAIN_END_BOUNDARY}`
                : `(?:https?://)?${escaped}${defaultPortOptional(fromUrl)}${PLAIN_END_BOUNDARY}`;

            const rewritten = decoded.replace(new RegExp(regexStr, 'g'), toUrl);
            if (rewritten === decoded) return match;

            return 'state=' + encodeURIComponent(Buffer.from(rewritten).toString('base64'));
        } catch {
            return match;
        }
    });
}

// ---------------------------------------------------------------------------
// replaceAbsoluteUrls
// ---------------------------------------------------------------------------

/**
 * Rewrite every occurrence of the device's own origin inside a response body
 * (text/html, text/css, JS, JSON) so that the browser sees the proxy URL instead.
 *
 * Handles plain, protocol-relative, URL-encoded, JSON-escaped, Base64-embedded
 * forms, inline JS root redirects, meta refresh tags, and strips Cloudflare
 * beacon scripts. Uses fast substring guards and cached per-device RegExps to
 * avoid scanning multi-megabyte bundles unnecessarily.
 *
 * @param {string}                         text
 * @param {string}                         targetIp       e.g. "192.168.100.10"
 * @param {import('http').IncomingMessage} req
 * @param {string}                         [contentType='']
 * @returns {string}
 */
function replaceAbsoluteUrls(text, targetIp, req, contentType = '') {
    if (!text) return text;

    const ct       = contentType ? contentType.toLowerCase() : '';
    const isHtml   = !ct || ct.includes('text/html');
    const isJsHtml = !ct || isHtml || ct.includes('javascript');

    const proxyBase = proxyBaseUrl(req, targetIp);
    const rx        = getTargetRegexes(targetIp);

    let out = text;

    // 1–3. Plain, protocol-relative, URL-encoded, and JSON-escaped self-URLs
    // Fast-path: digits/dots in baseHost are never altered by encodeURIComponent or JSON escaping.
    if (out.includes(rx.baseHost)) {
        out = out.replace(rx.targetRe, proxyBase);
        out = out.replace(rx.protoRelRe, `$1${proxyBase}`);
        out = out.replace(rx.encodedTargetRe, encodeURIComponent(proxyBase));
        out = out.replace(rx.jsonSlashedRe, proxyBase.replace(/\//g, '\\/'));
    }

    // 4. Base64-encoded JSON state parameter (Home Assistant OAuth)
    if (out.includes('state=')) {
        out = rewriteBase64State(out, targetIp, proxyBase);
    }

    if (!req.isHostTarget) {
        // 5. Inline JS root redirects: location = "/", window.location.href = "/", location.replace('/')
        if (isJsHtml && out.includes('location')) {
            out = out.replace(JS_ROOT_REDIRECT_RE, `$1$2$3/${targetIp}/$3`);
        }
        // 6. Meta refresh to root: <meta http-equiv="refresh" content="0; url=/">
        if (isHtml && out.includes('<') && /refresh/i.test(out)) {
            out = out.replace(META_REFRESH_RE, `$1/${targetIp}/$2`);
        }
    }

    // Strip Cloudflare Web Analytics beacon script to prevent SRI hash mismatch errors
    if (isHtml && out.includes('<') && /cloudflareinsights/i.test(out)) {
        out = out.replace(CF_BEACON_RE, '');
    }

    return out;
}

// ---------------------------------------------------------------------------
// rewriteRequestBody / rewriteRequestPath
// ---------------------------------------------------------------------------

/**
 * Restore the proxy's external URL back to the internal target URL inside a
 * request URL path, query string, or form-encoded payload.
 *
 * @param {string} urlPath
 * @param {string} proxyBase   e.g. "https://proxy.example.com/192.168.100.10"
 * @param {string} targetBase  e.g. "http://192.168.100.10"
 * @param {string} [proxyOrigin=''] e.g. "https://proxy.example.com"
 * @returns {string}
 */
function rewriteRequestPath(urlPath, proxyBase, targetBase, proxyOrigin = '') {
    if (!urlPath || !URL_OR_STATE_RE.test(urlPath)) return urlPath;

    let out = urlPath;
    const distinctOrigin = proxyOrigin && proxyOrigin !== proxyBase;

    // Plain
    out = out.replace(new RegExp(`${escapeRegex(proxyBase)}${PLAIN_END_BOUNDARY}`, 'g'), targetBase);
    if (distinctOrigin) {
        out = out.replace(
            new RegExp(`${escapeRegex(proxyOrigin)}${PLAIN_END_BOUNDARY}`, 'g'),
            targetBase
        );
    }

    // URL-encoded (escapeRegex is required because dots in hosts are unescaped by encodeURIComponent)
    out = out.replace(
        new RegExp(`${escapeRegex(encodeURIComponent(proxyBase))}${ENCODED_END_BOUNDARY}`, 'gi'),
        encodeURIComponent(targetBase)
    );
    if (distinctOrigin) {
        out = out.replace(
            new RegExp(`${escapeRegex(encodeURIComponent(proxyOrigin))}${ENCODED_END_BOUNDARY}`, 'gi'),
            encodeURIComponent(targetBase)
        );
    }

    // Base64 state
    if (out.includes('state=')) {
        out = rewriteBase64State(out, proxyBase, targetBase);
        if (distinctOrigin) out = rewriteBase64State(out, proxyOrigin, targetBase);
    }

    return out;
}

/**
 * Recursively restore the proxy's external URL back to the internal target URL
 * inside a parsed JSON request body value.
 *
 * @param {unknown} body
 * @param {string}  proxyBase
 * @param {string}  targetBase
 * @param {string}  [proxyOrigin='']
 * @returns {unknown}
 */
function rewriteRequestBody(body, proxyBase, targetBase, proxyOrigin = '') {
    if (typeof body === 'string') {
        return rewriteRequestPath(body, proxyBase, targetBase, proxyOrigin);
    }
    if (Array.isArray(body)) {
        return body.map(item => rewriteRequestBody(item, proxyBase, targetBase, proxyOrigin));
    }
    if (body && typeof body === 'object') {
        const out = {};
        for (const [key, value] of Object.entries(body)) {
            out[key] = rewriteRequestBody(value, proxyBase, targetBase, proxyOrigin);
        }
        return out;
    }
    return body;
}

// ---------------------------------------------------------------------------
// rewriteLocationHeader
// ---------------------------------------------------------------------------

/**
 * Rewrite the `Location` response header so the browser stays on the proxy.
 *
 * @param {string|string[]} loc
 * @param {string}          targetIp
 * @param {string}          targetProto
 * @param {string}          proxyBase
 * @param {boolean}         [isHostTarget=false]
 * @returns {string}
 */
function rewriteLocationHeader(loc, targetIp, targetProto, proxyBase, isHostTarget = false) {
    let value = Array.isArray(loc) ? loc[0] : loc;
    if (typeof value !== 'string') return '';

    const rx = getTargetRegexes(targetIp);

    // Absolute or protocol-relative self-URL → proxyBase
    value = value.replace(rx.absLocationRe, proxyBase);

    // Root-relative URL (single leading slash, NOT protocol-relative `//host`) → prepend /{targetIp}
    const hasIpSeg = rx.ipPrefixRe.test(value);
    if (!isHostTarget && value.startsWith('/') && !value.startsWith('//') && !hasIpSeg) {
        value = `/${targetIp}${value}`;
    }

    // URL-encoded query params
    if (value.includes(rx.baseHost)) {
        value = value.replace(rx.encodedTargetRe, encodeURIComponent(proxyBase));
    }

    // Base64 state
    if (value.includes('state=')) {
        value = rewriteBase64State(value, `${targetProto}://${targetIp}`, proxyBase);
    }

    return value;
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

/**
 * Rewrite Set-Cookie headers from the device:
 *   - Strip `Domain` attribute so cookies scope to the proxy host.
 *   - Normalize `Path=/` so leaked relative requests keep receiving device cookies.
 *   - Strip `Secure` (and downgrade `SameSite=None`) when the proxy itself is
 *     accessed over plain HTTP so HTTPS upstream devices work on localhost/LAN.
 *
 * @param {string|string[]} setCookie
 * @param {string}          _targetIp
 * @param {{ isHttps?: boolean }} [options]
 * @returns {string[]}
 */
function rewriteCookies(setCookie, _targetIp, { isHttps = true } = {}) {
    const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
    return cookies.map(c => {
        let rc = String(c)
            .replace(/;\s*Domain=[^;]*/gi, '')
            .replace(/^Domain=[^;]*;?\s*/gi, '');

        rc = rc.replace(/;\s*Path=[^;]*/gi, '; Path=/');
        if (!/;\s*Path=/i.test(rc)) {
            rc += '; Path=/';
        }

        if (!isHttps) {
            rc = rc
                .replace(/;\s*Secure\b/gi, '')
                .replace(/;\s*SameSite=None\b/gi, '; SameSite=Lax');
        }

        return rc.replace(/;\s*$/, '').trim();
    });
}

const INTERNAL_COOKIE_NAMES = new Set([
    'sp_active_device',
    'cf_authorization',
    'cf_appsession',
    'cf_clearance',
    'cf_ob_info',
    'cf_use_ob',
    '__cf_bm',
    '__cfwaitingroom',
    '__cflb',
]);

/**
 * Strip proxy-internal and Cloudflare cookies before forwarding Cookie header
 * to upstream LAN devices (many embedded routers reject oversized Cookie headers).
 *
 * @param {string} cookieHeader
 * @returns {string | null}
 */
function stripInternalCookies(cookieHeader) {
    if (!cookieHeader || typeof cookieHeader !== 'string') return null;
    const kept = cookieHeader
        .split(';')
        .map(part => part.trim())
        .filter(part => {
            if (!part) return false;
            const eq = part.indexOf('=');
            const name = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
            return !INTERNAL_COOKIE_NAMES.has(name);
        });
    return kept.length > 0 ? kept.join('; ') : null;
}

module.exports = {
    escapeRegex,
    ipPrefixRegex,
    proxyOriginUrl,
    proxyBaseUrl,
    rewriteBase64State,
    replaceAbsoluteUrls,
    rewriteRequestPath,
    rewriteRequestBody,
    rewriteLocationHeader,
    rewriteCookies,
    stripInternalCookies,
};
