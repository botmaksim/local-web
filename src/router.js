'use strict';

/**
 * src/router.js
 *
 * Express Routers for the /__smartproxy_api/ management REST API.
 * This API is intentionally NOT exposed with CORS — it must remain same-origin.
 *
 * Endpoints:
 *   GET    /__smartproxy_api/devices                  – list all devices
 *   POST   /__smartproxy_api/devices                  – add a device
 *   POST   /__smartproxy_api/devices/reorder          – reorder devices by ID list
 *   PUT    /__smartproxy_api/devices/:id              – update a device (partial)
 *   DELETE /__smartproxy_api/devices/:id              – remove a device
 *   POST   /__smartproxy_api/devices/:id/clear-cookies – clear cookies for a device
 *   GET    /__smartproxy_api/auth                     – inspect Cloudflare auth details
 *   POST   /__smartproxy_api/logout                   – clear auth & session cookies
 */

const crypto  = require('crypto');
const express = require('express');
const { getDevices, saveDevices, isValidIp, isValidHostname, isBlockedIp } = require('./devices');
const { getTrackedCookies, clearTrackedCookies } = require('./cookie-tracker');
const { clearAuthCookies, getAuthDetails } = require('./auth');

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isHttpsRequest(req) {
    if (req.secure) return true;
    const rawProto = req.headers['x-forwarded-proto'];
    return typeof rawProto === 'string' &&
        rawProto.split(',')[0].trim().toLowerCase() === 'https';
}

function clearDeviceCookie(res, name, isHttps) {
    res.clearCookie(name, { path: '/' });
    if (isHttps) {
        res.clearCookie(name, { path: '/', secure: true, sameSite: 'lax' });
        res.clearCookie(name, { path: '/', secure: true, sameSite: 'none' });
    }
}

function validateDeviceFields({ name, ip, protocol, host }, isUpdate = false) {
    if (!isUpdate || name !== undefined) {
        if (!name || typeof name !== 'string' || name.trim().length === 0)
            return 'Invalid name';
    }
    if (!isUpdate || ip !== undefined) {
        const cleanIp = typeof ip === 'string' ? ip.trim() : ip;
        if (!isValidIp(cleanIp))  return 'Invalid IP address';
        if (isBlockedIp(cleanIp)) return 'Blocked IP address';
    }
    if (!isUpdate || protocol !== undefined) {
        if (!['http', 'https'].includes(protocol))
            return 'Protocol must be http or https';
    }
    if (host !== undefined && host !== null && host !== '') {
        if (typeof host !== 'string' || !isValidHostname(host.trim()))
            return 'Invalid host';
    }
    return null;
}

// ---------------------------------------------------------------------------
// Devices router
// ---------------------------------------------------------------------------

const devicesRouter = express.Router();

devicesRouter.get('/', (_req, res) => res.json(getDevices()));

devicesRouter.post('/', (req, res) => {
    if (!isPlainObject(req.body)) {
        return res.status(400).json({ error: 'Invalid request body' });
    }
    const { name, ip, protocol = 'http', host } = req.body;

    const err = validateDeviceFields({ name, ip, protocol, host });
    if (err) return res.status(400).json({ error: err });

    const cleanIp = ip.trim();
    const devices = getDevices();
    const newDevice = {
        id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
        name: name.trim(),
        ip: cleanIp,
        protocol,
        ...(typeof host === 'string' && host.trim() ? { host: host.trim().toLowerCase() } : {}),
    };
    const nextDevices = [...devices, newDevice];
    try {
        saveDevices(nextDevices);
    } catch {
        return res.status(500).json({ error: 'Failed to save device' });
    }

    res.status(201).json(newDevice);
});

devicesRouter.post('/reorder', (req, res) => {
    const ids = req.body;
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'Expected array of IDs' });

    const devices = getDevices();
    const devicesById = Object.fromEntries(devices.map(d => [d.id, d]));

    const newDevices = [];
    for (const id of ids) {
        if (typeof id === 'string' && devicesById[id]) {
            newDevices.push(devicesById[id]);
            delete devicesById[id];
        }
    }
    // Append any existing devices that were missing in the request array
    for (const d of Object.values(devicesById)) {
        newDevices.push(d);
    }

    try {
        saveDevices(newDevices);
    } catch {
        return res.status(500).json({ error: 'Failed to save order' });
    }
    res.json({ success: true });
});

devicesRouter.put('/:id', (req, res) => {
    if (!isPlainObject(req.body)) {
        return res.status(400).json({ error: 'Invalid request body' });
    }
    const { name, ip, protocol, host } = req.body;

    const err = validateDeviceFields({ name, ip, protocol, host }, true);
    if (err) return res.status(400).json({ error: err });

    const devices = getDevices();
    const idx = devices.findIndex(d => d.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Device not found' });

    const previousIp = devices[idx].ip;
    const cleanIp = ip !== undefined ? ip.trim() : undefined;

    const updated = {
        ...devices[idx],
        ...(name     !== undefined && { name: name.trim() }),
        ...(cleanIp  !== undefined && { ip: cleanIp }),
        ...(protocol !== undefined && { protocol }),
    };

    if (host === null || host === '') {
        delete updated.host;
    } else if (typeof host === 'string' && host.trim()) {
        updated.host = host.trim().toLowerCase();
    }

    const nextDevices = [...devices];
    nextDevices[idx] = updated;
    try {
        saveDevices(nextDevices);
    } catch {
        return res.status(500).json({ error: 'Failed to save device' });
    }

    if (cleanIp !== undefined && cleanIp !== previousIp && !nextDevices.some(d => d.ip === previousIp)) {
        clearTrackedCookies(previousIp);
    }

    res.json(updated);
});

devicesRouter.delete('/:id', (req, res) => {
    const devices = getDevices();
    const removed = devices.filter(d => d.id === req.params.id);
    const nextDevices = devices.filter(d => d.id !== req.params.id);
    try {
        saveDevices(nextDevices);
    } catch {
        return res.status(500).json({ error: 'Failed to save' });
    }
    for (const dev of removed) {
        if (!nextDevices.some(d => d.ip === dev.ip)) {
            clearTrackedCookies(dev.ip);
        }
    }
    res.json({ success: true });
});

devicesRouter.post('/:id/clear-cookies', (req, res) => {
    const devices = getDevices();
    const device = devices.find(d => d.id === req.params.id);
    if (!device) return res.status(404).json({ error: 'Device not found' });

    const isHttps = isHttpsRequest(req);
    const otherTracked = new Set();
    devices.forEach(d => {
        if (d.id !== device.id) {
            getTrackedCookies(d.ip).forEach(k => otherTracked.add(k));
        }
    });

    let clearedCount = 0;

    // Clear tracked cookies for THIS device
    const thisTracked = getTrackedCookies(device.ip);
    thisTracked.forEach(k => {
        clearDeviceCookie(res, k, isHttps);
        clearedCount++;
    });

    // Also clear any unknown cookies sent by the browser (e.g. set via document.cookie)
    if (req.cookies) {
        Object.keys(req.cookies).forEach(k => {
            if (!otherTracked.has(k) && k !== 'sp_active_device' && !thisTracked.includes(k)) {
                const kLower = k.toLowerCase();
                if (kLower.startsWith('cf_') || kLower.startsWith('__cf')) {
                    return; // Protect Cloudflare Access / Zero Trust cookies
                }
                clearDeviceCookie(res, k, isHttps);
                clearedCount++;
            }
        });
    }

    clearDeviceCookie(res, 'sp_active_device', isHttps);
    clearedCount++;

    res.json({ success: true, cleared: clearedCount });
});

// ---------------------------------------------------------------------------
// Unified /__smartproxy_api router
// ---------------------------------------------------------------------------

const apiRouter = express.Router();
apiRouter.use(express.json());
apiRouter.use('/devices', devicesRouter);

apiRouter.get('/auth', (req, res) => {
    res.json(getAuthDetails(req));
});

apiRouter.post('/logout', (req, res) => {
    const authDetails = getAuthDetails(req);
    clearAuthCookies(req, res);
    res.json({ success: true, ...authDetails });
});

apiRouter.use((_req, res) => {
    res.status(404).json({ error: 'Not Found' });
});

apiRouter.use((err, _req, res, _next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
        return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    if (err && err.type === 'entity.too.large') {
        return res.status(413).json({ error: 'Payload Too Large' });
    }
    return res.status(err?.statusCode || 500).json({ error: 'Internal Server Error' });
});

module.exports = apiRouter;
module.exports.devicesRouter = devicesRouter;
