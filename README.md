# Smart Proxy Gateway: Centralized Reverse Proxy & Netmap Dashboard

[![CI](https://github.com/botmaksim/local-web/actions/workflows/ci.yml/badge.svg)](https://github.com/botmaksim/local-web/actions/workflows/ci.yml)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-green.svg)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-5.x-black.svg)](https://expressjs.com/)
[![Docker](https://img.shields.io/badge/Docker-Containerized-blue.svg)](https://docker.com/)
[![Networking](https://img.shields.io/badge/Networking-Reverse%20Proxy-orange.svg)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Smart Proxy Gateway is a lightweight, containerized reverse proxy and dashboard designed to consolidate access to local network web interfaces through a single HTTP entry point. It eliminates the need for multiple subdomains and complex DNS entries by combining dynamic path rewriting, HTML/JS/JSON payload transformation, WebSocket proxying, and device-scoped cookie isolation.

---

## Table of Contents
1. [Core Features](#core-features)
2. [Proxy Architecture](#proxy-architecture)
3. [Prerequisites](#prerequisites)
4. [Deployment](#deployment)
5. [Testing](#testing)
6. [Directory Structure](#directory-structure)
7. [License](#license)

---

## Core Features

* **Dynamic Path & Host Routing**: Routes incoming requests to registered upstream local devices via `/<ip>/` prefixes, `Referer`/`sp_active_device` fallback recovery, or explicit host/subdomain bindings.
* **Payload & OAuth Rewriting**: Rewrites absolute URLs in HTML, JavaScript, JSON, `Location` headers, URL-encoded/multipart OAuth bodies, and Base64-encoded `state` parameters while maintaining WebSocket upgrades.
* **Session & Cookie Isolation**: Prevents credential collisions across devices (including identical router models) by stripping foreign cookies on device switch, stripping proxy/Cloudflare tokens from upstream headers, and exposing per-device cookie reset.
* **Cloudflare Access Integration**: Supports team logout (`/cdn-cgi/access/logout` and `/__smartproxy_api/logout`) with open-redirect protection on `returnTo`.
* **Unified Dashboard (netmap)**: Single-page React UI for managing devices, protocols (`http`/`https`), drag-and-drop card reordering, and browser storage cleanup.

---

## Proxy Architecture

1. **Client Request**: Browser requests a local service via the unified gateway URL (`/<ip>/...`).
2. **Target Resolution**: Gateway validates the device against the whitelist in `data/devices.json` (rejecting unregistered IPs with `403`) or recovers context via `Host`, `Referer`, or `sp_active_device`.
3. **Request & Payload Rewriting**: Path prefixes are stripped, conflicting session cookies are isolated, and upstream URLs/headers are normalized.
4. **Delivery**: Rewritten HTTP responses and proxied WebSocket frames are streamed back to the client.

---

## Prerequisites

* Docker and Docker Compose
* Node.js 22+ for native execution

---

## Deployment

Deploy with Docker Compose:

```bash
git clone git@github.com:botmaksim/local-web.git
cd local-web

docker compose up --build -d
```

Access the gateway management dashboard at `http://localhost:9091`.

---

## Testing

Run the full unit and end-to-end integration test suite (spawns mock HTTP/HTTPS/WebSocket devices and an isolated proxy instance):

```bash
npm test
```

Run standalone suites or frontend checks:

```bash
npm run test:unit
node test/test_auth_token_deletion.js --spawn
cd frontend && npm run lint && npm run build
```

---

## Directory Structure

```text
local-web/
├── .github/workflows/ci.yml # GitHub Actions CI pipeline (lint, tests, Docker build)
├── Dockerfile               # Multi-stage production container definition
├── docker-compose.yml       # Container deployment specification (port 9091)
├── server.js                # Express app entrypoint and WebSocket upgrade binding
├── package.json             # Service dependencies and test scripts
├── frontend/                # Vite + React dashboard interface (netmap)
├── src/                     # Proxy, URL rewriter, device registry, auth, API router
└── test/                    # Unit tests, integration suite, and mock routers
```

---

## License

This project is open-source software licensed under the [MIT License](LICENSE).
