'use strict';

/**
 * src/devices.js
 *
 * Device registry — persistence, validation, host matching, and SSRF guards.
 * Devices are stored as JSON in data/devices.json with an in-memory cache
 * that is invalidated on writes or DATA_DIR changes.
 */

const fs   = require('fs');
const path = require('path');

function getDataDir() {
    return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}

function getDbFile() {
    return path.join(getDataDir(), 'devices.json');
}

// ---------------------------------------------------------------------------
// In-memory cache — invalidated on writes or DATA_DIR changes
// ---------------------------------------------------------------------------

let _cache = null;
let _cacheFile = null;

function resetDeviceCache() {
    _cache = null;
    _cacheFile = null;
}

/**
 * Return the current list of devices, reading from disk on first access.
 * Migrates legacy entries that are missing the `protocol` field.
 * @returns {Array<{id: string, name: string, ip: string, protocol: string, host?: string}>}
 */
function getDevices() {
    const dbFile = getDbFile();
    if (_cache !== null && _cacheFile === dbFile) return _cache;

    if (!fs.existsSync(dbFile)) {
        _cache = [];
        _cacheFile = dbFile;
        return _cache;
    }

    try {
        const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
        const list = Array.isArray(parsed) ? parsed : [];
        // Migrate legacy entries that lack `protocol` field
        _cache = list.map(d => ({ ...d, protocol: d.protocol || 'http' }));
    } catch {
        _cache = [];
    }

    _cacheFile = dbFile;
    return _cache;
}

/**
 * Atomically persist devices to disk and update the in-memory cache.
 * @param {Array} devices
 */
function saveDevices(devices) {
    const dataDir = getDataDir();
    const dbFile = getDbFile();
    if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
    }
    const tmpFile = `${dbFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(devices, null, 2));
    fs.renameSync(tmpFile, dbFile);
    _cache = devices;
    _cacheFile = dbFile;
}

// ---------------------------------------------------------------------------
// Validation & host parsing
// ---------------------------------------------------------------------------

// Each octet must be a decimal 0-255 with no leading zeros.
const OCTET_RE = /^(25[0-5]|2[0-4]\d|1\d{2}|[1-9]\d|\d)$/;

// RFC-1123 hostname label: letters, digits, hyphens; must not start/end with hyphen.
const HOST_LABEL_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

/**
 * Extract lowercase hostname without optional trailing :port.
 * Handles IPv6 bracket notation like `[::1]:9091`.
 * @param {string} hostHeader
 * @returns {string}
 */
function extractHostname(hostHeader) {
    if (!hostHeader || typeof hostHeader !== 'string') return '';
    const trimmed = hostHeader.trim().toLowerCase();
    if (trimmed.startsWith('[')) {
        const endBracket = trimmed.indexOf(']');
        return endBracket !== -1 ? trimmed.slice(0, endBracket + 1) : trimmed;
    }
    return trimmed.replace(/:\d+$/, '');
}

/**
 * Return true when `str` is a valid IPv4 address, optionally with a port.
 * Rejects leading zeros, octets > 255, invalid ports, and extra colons.
 * @param {string} str
 * @returns {boolean}
 */
function isValidIp(str) {
    if (!str || typeof str !== 'string') return false;
    const [ipPart, portPart, ...rest] = str.split(':');
    if (rest.length > 0) return false;

    const parts = ipPart.split('.');
    if (parts.length !== 4 || !parts.every(p => OCTET_RE.test(p))) return false;

    if (portPart !== undefined) {
        if (!/^\d+$/.test(portPart)) return false;
        const port = parseInt(portPart, 10);
        if (port <= 0 || port > 65535) return false;
    }

    return true;
}

/**
 * Validate an optional host/domain binding (e.g. "huawei-web.mybox.online").
 * @param {string} str
 * @returns {boolean}
 */
function isValidHostname(str) {
    if (!str || typeof str !== 'string') return false;
    if (/[\s/@\\]|:\/\//.test(str)) return false;
    const colonIdx = str.lastIndexOf(':');
    let hostPart = str;
    if (colonIdx !== -1) {
        const portPart = str.slice(colonIdx + 1);
        if (!/^\d+$/.test(portPart)) return false;
        const port = parseInt(portPart, 10);
        if (port <= 0 || port > 65535) return false;
        hostPart = str.slice(0, colonIdx);
    }
    if (!hostPart || hostPart.length > 253) return false;
    const labels = hostPart.split('.');
    return labels.length >= 2 && labels.every(label => HOST_LABEL_RE.test(label));
}

// Block loopback / link-local addresses to prevent SSRF.
// Set ALLOW_LOOPBACK=true to bypass this check in test/dev environments.
const BLOCKED_PREFIXES = ['127.', '169.254.'];
const BLOCKED_EXACT = new Set(['0.0.0.0', '::1', '[::1]', '::', '[::]']);

/**
 * Return true when the IP should be blocked to prevent SSRF.
 * @param {string} str
 * @returns {boolean}
 */
function isBlockedIp(str) {
    if (process.env.ALLOW_LOOPBACK === 'true') return false;
    if (!str || typeof str !== 'string') return false;
    const hostPart = extractHostname(str);
    return BLOCKED_EXACT.has(hostPart) || BLOCKED_PREFIXES.some(p => hostPart.startsWith(p));
}

/**
 * Match a registered device against an IP[:port] segment.
 * Exact match first; fall back to base-IP only when segment has no port,
 * so that 127.0.0.1:8082 never matches a device at 127.0.0.1:8083.
 *
 * @param {string} segment
 * @param {Array} devices
 * @returns {object | null}
 */
function resolveDeviceByIpSegment(segment, devices) {
    if (!segment || !devices || !devices.length || !isValidIp(segment)) return null;
    const segHasPort = segment.includes(':');
    return devices.find(d =>
        d.ip === segment ||
        (!segHasPort && d.ip.split(':')[0] === segment)
    ) || null;
}

/**
 * Given the full request URL, extract the target device.
 * The first URL path segment is expected to be the exact device IP[:port].
 * @param {string} url
 * @param {Array} devices
 * @returns {{ ip: string, protocol: string } | null}
 */
function extractTargetFromUrl(url, devices) {
    if (!url || !devices || !devices.length) return null;
    const pathOnly = url.split(/[?#]/)[0];
    let segment = pathOnly.split('/').filter(Boolean)[0] || '';
    if (!segment) return null;
    try { segment = decodeURIComponent(segment); } catch {}
    const device = devices.find(d => d.ip === segment);
    if (!device) return null;
    return { ip: device.ip, protocol: device.protocol || 'http' };
}

const GENERIC_SUBDOMAIN_TOKENS = new Set([
    'web', 'proxy', 'gateway', 'netmap', 'admin', 'app', 'www', 'home', 'local', 'portal',
]);

/**
 * Match a device based on the incoming Host header (explicit `device.host` or
 * unambiguous subdomain token match against device name).
 *
 * Note: intentionally does NOT auto-route single-device setups on arbitrary
 * domains, so the management dashboard remains accessible when 1 device exists.
 *
 * @param {string} hostHeader
 * @param {Array} devices
 * @returns {object | null}
 */
function matchDeviceByHost(hostHeader, devices) {
    if (!hostHeader || !devices || !devices.length) return null;
    const host = extractHostname(hostHeader);

    // Skip loopback, local, or raw IP hosts
    if (!host || host === 'localhost' || BLOCKED_EXACT.has(host) || isValidIp(host)) {
        return null;
    }

    const validDevices = devices.filter(d => isValidIp(d.ip));
    if (!validDevices.length) return null;

    // 1. Exact match on device.host if explicitly configured
    for (const d of validDevices) {
        if (!d.host) continue;
        const deviceHost = extractHostname(d.host);
        if (deviceHost && host === deviceHost) {
            return d;
        }
    }

    // 2. Subdomain match against device name (requires >=3 DNS labels, e.g. huawei-web.mybox.online)
    const subdomains = host.split('.');
    if (subdomains.length >= 3) {
        const subdomainPart = subdomains[0].toLowerCase();
        const tokens = subdomainPart
            .split(/[^a-z0-9]+/)
            .filter(t => t.length >= 3 && !GENERIC_SUBDOMAIN_TOKENS.has(t));
        const normSub = subdomainPart.replace(/[^a-z0-9]/g, '');

        for (const d of validDevices) {
            if (!d.name) continue;
            const normName = d.name.toLowerCase().replace(/[^a-z0-9]/g, '');
            if (normName.length < 3 || GENERIC_SUBDOMAIN_TOKENS.has(normName)) continue;
            if (normSub === normName || tokens.includes(normName)) {
                return d;
            }
        }
    }

    return null;
}

module.exports = {
    getDevices,
    saveDevices,
    resetDeviceCache,
    isValidIp,
    isValidHostname,
    isBlockedIp,
    extractHostname,
    resolveDeviceByIpSegment,
    extractTargetFromUrl,
    matchDeviceByHost,
};
