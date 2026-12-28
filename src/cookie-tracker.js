'use strict';

/**
 * src/cookie-tracker.js
 *
 * Tracks upstream Set-Cookie names per device IP so per-device cookie reset
 * can clear only the selected device's cookies without touching others.
 */

const fs   = require('fs');
const path = require('path');

function getDataDir() {
    return process.env.DATA_DIR || path.join(__dirname, '..', 'data');
}

function getDbFile() {
    return path.join(getDataDir(), 'cookies.json');
}

let deviceCookieKeys = new Map(); // ip -> Set<string>
let loadedFile = null;

function ensureLoaded() {
    const dbFile = getDbFile();
    if (loadedFile === dbFile) return;

    deviceCookieKeys = new Map();
    loadedFile = dbFile;

    try {
        if (fs.existsSync(dbFile)) {
            const data = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
            if (data && typeof data === 'object' && !Array.isArray(data)) {
                for (const [ip, keys] of Object.entries(data)) {
                    if (Array.isArray(keys)) {
                        deviceCookieKeys.set(ip, new Set(keys));
                    }
                }
            }
        }
    } catch (e) {
        console.error('Failed to load cookie tracker:', e);
    }
}

function save() {
    try {
        const dataDir = getDataDir();
        const dbFile = getDbFile();
        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }
        const data = {};
        for (const [ip, keys] of deviceCookieKeys.entries()) {
            data[ip] = Array.from(keys);
        }
        const tmpFile = `${dbFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2));
        fs.renameSync(tmpFile, dbFile);
    } catch (e) {
        console.error('Failed to save cookie tracker:', e);
    }
}

function trackCookies(ip, setCookieHeader) {
    if (!ip || !setCookieHeader) return;
    ensureLoaded();
    const cookies = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    const keys = deviceCookieKeys.get(ip) || new Set();
    let changed = false;

    for (const c of cookies) {
        const match = String(c).match(/^([^=;]+)=/);
        if (match) {
            const key = match[1].trim();
            if (key && !keys.has(key)) {
                keys.add(key);
                changed = true;
            }
        }
    }

    if (changed) {
        deviceCookieKeys.set(ip, keys);
        save();
    }
}

function getTrackedCookies(ip) {
    ensureLoaded();
    const keys = deviceCookieKeys.get(ip);
    return keys ? Array.from(keys) : [];
}

function clearTrackedCookies(ip) {
    if (!ip) return;
    ensureLoaded();
    if (deviceCookieKeys.delete(ip)) {
        save();
    }
}

function resetCookieTrackerCache() {
    loadedFile = null;
    deviceCookieKeys = new Map();
}

module.exports = {
    trackCookies,
    getTrackedCookies,
    clearTrackedCookies,
    resetCookieTrackerCache,
};
