'use strict';

/**
 * server.js — Entry point for smart-proxy.
 *
 * Wires together:
 *   src/router.js — /__smartproxy_api/ management REST API
 *   src/proxy.js  — reverse-proxy middleware + routing logic
 *
 * Start:  node server.js
 * Dev:    node --watch server.js
 * Test:   npm test
 */

const express      = require('express');
const cookieParser = require('cookie-parser');
const path         = require('path');
const fs           = require('fs');

const apiRouter                = require('./src/router');
const { proxyRouter, proxy, FRONTEND_DIST, isDeviceLikePath } = require('./src/proxy');
const { clearAuthCookies, sanitizeReturnTo } = require('./src/auth');

const STATIC_ASSET_EXT_RE = /\.(png|jpg|jpeg|gif|svg|ico|css|js|map|woff2?|ttf|eot|webp|wasm)$/i;

const log = (level, msg) =>
    console.log(`[${new Date().toISOString()}] [${level}] ${msg}`);

// ---------------------------------------------------------------------------
// App setup
// ---------------------------------------------------------------------------

function createApp() {
    const app = express();

    // express.json() is scoped inside apiRouter only; applying it globally would
    // drain request streams before HPM can forward POST/PUT bodies to devices.
    app.use(cookieParser());

    // Management API (same-origin only — CORS intentionally omitted)
    app.use('/__smartproxy_api', apiRouter);

    // Cloudflare Access logout endpoint fallback (for local dev / direct origin access)
    app.all('/cdn-cgi/access/logout', (req, res) => {
        clearAuthCookies(req, res);
        const safeTarget = sanitizeReturnTo(req.query.returnTo, req.headers.host);
        res.redirect(safeTarget);
    });

    // Reverse proxy
    app.use(proxyRouter);

    // Static frontend + SPA fallback
    app.use(express.static(FRONTEND_DIST));

    app.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();

        // Do NOT serve SPA fallback for non-HTML assets or backend device paths
        if (STATIC_ASSET_EXT_RE.test(req.path) || isDeviceLikePath(req.path)) {
            return res.status(404).send('Not Found');
        }

        const indexPath = path.join(FRONTEND_DIST, 'index.html');
        if (fs.existsSync(indexPath)) {
            res.sendFile(indexPath);
        } else {
            res.status(404).send('Frontend not built. Run `npm run build` inside /frontend.');
        }
    });

    // Global error handler — prevents Express default HTML stack-trace leaks
    // and silently absorbs post-response HPM errors already handled in on.error.
    app.use((err, _req, res, _next) => {
        if (res.headersSent) return;
        const statusCode = err?.statusCode || 500;
        res.status(statusCode).json({
            error: statusCode === 403 ? 'Forbidden' : statusCode === 404 ? 'Not Found' : 'Internal Server Error',
        });
    });

    return app;
}

// ---------------------------------------------------------------------------
// Server startup & graceful shutdown
// ---------------------------------------------------------------------------

function startServer(port = process.env.PORT || 9091) {
    const app = createApp();
    const server = app.listen(port, () =>
        log('INFO', `Gateway running on http://0.0.0.0:${port}`)
    );

    server.on('error', (err) => {
        log('ERROR', `Server failed to listen on port ${port}: ${err.message}`);
        process.exit(1);
    });

    // Bind WebSocket upgrades to the proxy middleware
    server.on('upgrade', proxy.upgrade);

    const shutdown = (signal) => {
        log('INFO', `${signal} received, shutting down gracefully…`);
        server.close(() => {
            log('INFO', 'Server closed.');
            process.exit(0);
        });
        setTimeout(() => process.exit(1), 10_000).unref();
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT',  () => shutdown('SIGINT'));

    return { app, server };
}

if (require.main === module) {
    startServer();
}

module.exports = { createApp, startServer };
