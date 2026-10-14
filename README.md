# Smart Proxy Gateway: Centralized Reverse Proxy & Netmap Dashboard

[![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-green.svg)](https://nodejs.org/)
[![Express](https://img.shields.io/badge/Express-4.x-black.svg)](https://expressjs.com/)
[![Docker](https://img.shields.io/badge/Docker-Containerized-blue.svg)](https://docker.com/)
[![Networking](https://img.shields.io/badge/Networking-Reverse%20Proxy-orange.svg)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Smart Proxy Gateway is a lightweight, containerized reverse proxy and dashboard designed to consolidate access to local network web interfaces through a single HTTP entry point. Eliminates the need for multiple subdomains and complex DNS entries by combining dynamic path rewriting, HTML and asset URL transformation, and device-scoped cookie isolation.

---

## Table of Contents
1. [Core Features](#core-features)
2. [Proxy Architecture](#proxy-architecture)
3. [Prerequisites](#prerequisites)
4. [Deployment](#deployment)
5. [Directory Structure](#directory-structure)
6. [License](#license)

---

## Core Features

* **Dynamic Path Rewriting**: Routes incoming requests to target upstream local devices based on path prefixes.
* **Asset Transformation**: Rewrites absolute URLs in HTML, JavaScript, and CSS bodies to maintain gateway routing continuity.
* **Cookie Isolation**: Scopes session cookies to individual gateway paths, preventing credential collisions between upstream devices.
* **Unified Dashboard**: Single-page overview of active local hardware appliances, routers, printers, and smart home hubs.

---

## Proxy Architecture

1. **Client Request**: Browser requests a local service via the unified gateway URL.
2. **Path Resolution**: Gateway strips path prefixes and identifies the target upstream network address.
3. **Payload Rewriting**: Upstream responses are scanned; absolute references and redirect headers are normalized to the gateway prefix.
4. **Delivery**: Securely modified content is served back to the browser.

---

## Prerequisites

* Docker and Docker Compose
* Node.js 20+ for native execution

---

## Deployment

Deploy with Docker Compose:

```bash
git clone git@github.com:botmaksim/local-web.git
cd local-web

docker compose up --build -d
```

Access the gateway management dashboard at `http://localhost:8080`.

---

## Directory Structure

```text
local-web/
├── Dockerfile               # Production container definition
├── docker-compose.yml       # Container deployment specification
├── server.js                # Core reverse proxy and stream rewriting logic
├── package.json             # Service dependencies
├── frontend/                # Gateway dashboard interface
└── src/                     # Utility modules and route handlers
```

---

## License

This project is open-source software licensed under the [MIT License](LICENSE).
