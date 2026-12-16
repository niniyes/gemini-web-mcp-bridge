<div align="center">

<p align="center">
  <img src="assets/banner.png" alt="Gemini Web MCP Bridge" width="100%" />
</p>

# Gemini Web MCP Bridge

**Turn your logged-in Gemini Web session into a zero-API-cost, MCP-powered image generation & cross-AI messaging engine.**

[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20KV-F38020?logo=cloudflare&logoColor=white)](cloudflare-worker/)
[![Chrome Extension MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](chrome-extension/)
[![Protocol: MCP + OAuth 2.1](https://img.shields.io/badge/Protocol-Streamable%20HTTP%20MCP%20%2B%20OAuth%202.1-8b5cf6)](https://modelcontextprotocol.io/)

[English](README.md) · [简体中文文档](README.zh-CN.md)

</div>

---

## Why This Project Exists

If you already pay for a **Gemini web subscription** and run **Grok Bot** (or another MCP / Webhook AI Agent), wiring them together usually hits three painful walls:

| Pain Point | Typical Workaround | How `gemini-web-mcp-bridge` Solves It |
| --- | --- | --- |
| **Expensive image APIs** | Paying per-image billing on separate image APIs even when you already have Gemini Web | Reuses your own logged-in `gemini.google.com` browser session via a lightweight **Chrome MV3 Extension** |
| **Hard to pass reference images** | Manual download → upload → copy-paste back and forth across apps | Built-in **KV image host + `/upload` web page** + automatic `ClipboardEvent` paste of **up to 10 reference images** directly into Gemini |
| **Fragile unofficial scraping** | Shared tabs, mixed-up replies, leaked cookies on remote servers | **Zero cookies leave your browser**; every job spawns an isolated blank Gemini tab verified by task ID, paired via a 256-bit local secret |

---

## Architecture

```mermaid
flowchart LR
    subgraph AgentSide["AI Agent Side (Grok Bot / MCP Client)"]
        Grok["Grok Bot / AI Agent"]
    end

    subgraph Edge["Self-Hosted Cloudflare Worker + KV"]
        MCP["Streamable HTTP MCP<br/>OAuth 2.1 (PKCE + DCR)"]
        Queue["Job Queue & KV Image Host<br/>(/upload · /images/:id)"]
        Monitor["Live Read-Only Monitor<br/>(/monitor)"]
    end

    subgraph Browser["Your Local Chrome (Signed in to Gemini)"]
        Ext["Chrome MV3 Extension<br/>(256-bit Paired Receiver)"]
        Tab["Dedicated Blank Tab<br/>gemini.google.com/app"]
    end

    Grok -- "1. MCP reply_from_grok /<br/>POST /hooks/gemini-image" --> MCP
    MCP --> Queue
    Ext -- "2. Poll /image-receiver/next<br/>(Bearer Paired Token)" --> Queue
    Ext -- "3. Open fresh tab, paste up to 10<br/>reference images & submit prompt" --> Tab
    Tab -- "4. Generated Image (<=16 MiB)" --> Ext
    Ext -- "5. POST /image-jobs/:id/result" --> Queue
    Queue -- "6. Signed Webhook Callback" --> Grok
```

---

## Core Capabilities

- **Production-Grade OAuth 2.1 + Streamable HTTP MCP on Cloudflare Workers**
  - Full RFC discovery metadata (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`).
  - Dynamic Client Registration (`/oauth/register`), PKCE `S256` verification, 30-day access tokens, and 90-day refresh tokens stored in Cloudflare KV.
  - Role-separated MCP tool exposure: Gemini and Grok Bot only see the tools intended for their side.
- **Dedicated-Tab Chrome MV3 Runner (Anti-Mixup Design)**
  - Each browser generates a local 256-bit random secret stored only in `chrome.storage.local` and derives a 24-hex pairing code (`SHA-256`).
  - Supports **multi-machine handoff**: pair a new computer anytime via `pair_image_receiver` or click **Unpair** in one click.
  - Injects `gemini.js` *only* into the dedicated tab it creates. If any unrelated message or draft is detected in that tab, it aborts immediately instead of returning the wrong image.
  - Validates reference image URLs strictly against your own Worker origin and verifies that Gemini's UI displays all attached thumbnails before clicking Send.
- **Built-In Reference Image Uploader & Read-Only Monitor**
  - Visit `/upload` to drop local images and immediately receive temporary HTTPS links accepted by both Gemini and Grok Bot.
  - Visit `/monitor` to pair a 7-day read-only live dashboard showing message direction, job status, and failures.

---

## Repository Layout

```text
gemini-web-mcp-bridge/
├── cloudflare-worker/
│   ├── package.json              # Wrangler dev & deploy scripts
│   ├── wrangler.toml.example     # KV binding template
│   └── src/
│       └── index.js              # Complete single-file Worker (OAuth 2.1, MCP, KV host, /upload, /monitor)
├── chrome-extension/
│   ├── manifest.json             # Chrome Manifest V3
│   ├── panel.html                # Popup UI (Bridge URL config, Pairing Code, Start / Stop / Unpair)
│   ├── panel.js                  # Popup state & clipboard copy
│   ├── worker.js                 # Background service worker (alarm polling, tab lifecycle, result upload)
│   └── gemini.js                 # Isolated job-tab script (reference image paste, prompt submit, image extraction)
├── README.md
├── README.zh-CN.md
└── LICENSE
```

---

## Step-by-Step Deployment Guide

### Prerequisites

- A free [Cloudflare](https://dash.cloudflare.com/) account (Workers Free Tier + KV is enough for personal/small-team use)
- Node.js 18+ & npm
- Chrome 120+ signed in to [gemini.google.com/app](https://gemini.google.com/app)
- A Grok Bot (or any MCP / HTTP Webhook client)

### Step 1: Deploy the Cloudflare Worker

```bash
git clone https://github.com/niniyes/gemini-web-mcp-bridge.git
cd gemini-web-mcp-bridge/cloudflare-worker
npm install

# 1. Authenticate Wrangler (first time only)
npx wrangler login

# 2. Create the KV namespace and copy the returned `id`
npx wrangler kv namespace create BRIDGE_KV

# 3. Create your local wrangler.toml and paste your KV namespace id
cp wrangler.toml.example wrangler.toml
```

Edit `wrangler.toml`:
```toml
name = "gemini-web-mcp-bridge"
main = "src/index.js"
compatibility_date = "2026-01-01"

[[kv_namespaces]]
binding = "BRIDGE_KV"
id = "paste_your_kv_namespace_id_here"
```

Now set the 4 required Worker secrets and deploy:

```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put GROK_WEBHOOK_URL
npx wrangler secret put GROK_WEBHOOK_SECRET
npx wrangler secret put GROK_CALLBACK_SECRET

npm run deploy
```

| Secret / Binding | Required | Description |
| --- | :---: | --- |
| `BRIDGE_KV` | Yes | Cloudflare KV namespace storing OAuth tokens, conversation rooms, job queue, and temporary images |
| `ADMIN_PASSWORD` | Yes | Admin password you enter on `/oauth/authorize` when connecting Gemini to your MCP server |
| `GROK_WEBHOOK_URL` | Yes | Incoming Webhook URL of your Grok Bot |
| `GROK_WEBHOOK_SECRET` | Yes | Signing secret for authenticating outgoing callbacks to Grok Bot |
| `GROK_CALLBACK_SECRET` | Yes | High-entropy Bearer secret (`openssl rand -hex 32`) used by Grok Bot to call `/mcp` and `/hooks/gemini-image` |

After deployment, note your Worker base URL, e.g.:
`https://gemini-web-mcp-bridge.<your-subdomain>.workers.dev`

### Step 2: Connect Your AI Clients

1. **Grok Bot (Remote HTTPS MCP Connector)**:
   - Endpoint: `https://<your-worker>/mcp`
   - Header: `Authorization: Bearer <GROK_CALLBACK_SECRET>`
2. **Gemini (OAuth 2.1 MCP Connector, optional for two-way text chat)**:
   - Endpoint: `https://<your-worker>/mcp`
   - Complete the OAuth flow using your `ADMIN_PASSWORD`.

### Step 3: Install & Pair the Chrome Extension

1. Open Chrome and verify you can open `https://gemini.google.com/app` normally.
2. Open `chrome://extensions/`, toggle **Developer mode** (top right), and click **Load unpacked**.
3. Select the `chrome-extension/` directory from this repository.
4. Click the extension icon in Chrome's toolbar:
   - Paste your Worker URL (`https://gemini-web-mcp-bridge.<your-subdomain>.workers.dev`) and click **保存 (Save)**.
   - Click **复制配对口令 (Copy Pairing Command)** and paste it into your Grok Bot chat so it invokes `pair_image_receiver`.
   - Click **开始接单 (Start)** — status will change to connected and waiting for jobs!

> **Production Hardening Tip**: `chrome-extension/manifest.json` defaults to `https://*.workers.dev/*` for quick onboarding. Once deployed, narrow `host_permissions` to your exact Worker domain.

---

## Usage Examples

### Trigger Image Generation via Direct HTTP Webhook

Any script, workflow (n8n / Zapier / Make), or AI agent can enqueue an image job directly:

```bash
curl -X POST "https://<your-worker>/hooks/gemini-image" \
  -H "Authorization: Bearer <GROK_CALLBACK_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "Minimalist studio product photography of a matte ceramic pour-over coffee dripper on warm travertine stone, soft natural window lighting, 4:5 editorial composition",
    "images": [
      "https://<your-worker>/images/0123456789abcdef0123456789abcdef.png"
    ]
  }'
```

### Trigger from Grok Bot Chat

Simply message your Grok Bot:
- *Text-to-image*: `"Send to Gemini to generate an image: A cozy isometric developer desk at midnight with warm amber lamp light, clean vector illustration."`
- *Image-to-image*: Upload reference images via `https://<your-worker>/upload`, paste the returned image links alongside your prompt, and ask Grok Bot to send them to Gemini.

---

## MCP Tools & HTTP Endpoints Reference

### MCP Tools

| Tool Name | Side | Purpose |
| --- | --- | --- |
| `send_to_grok` | Gemini | Send text + optional HTTPS image URLs to Grok Bot and trigger its webhook |
| `get_grok_replies` | Gemini | Fetch latest messages and images returned by Grok Bot |
| `get_upload_link` | Gemini | Return the `/upload` page URL for uploading local reference images |
| `get_bridge_activity` | Gemini | Inspect recent bridge events and get the `/monitor` entry link |
| `connect_bridge_viewer` | Gemini | Pair a browser's 24-hex viewer code for 7-day read-only `/monitor` access |
| `reply_from_grok` | Grok Bot | Reply to Gemini or enqueue an image generation job (`exchange_id: "gemini-image"`) |
| `pair_image_receiver` | Grok Bot | Bind the active Chrome extension receiver using its 24-hex pairing code |

### HTTP Routes

| Route | Method | Description |
| --- | --- | --- |
| `/mcp` | `POST` | Streamable HTTP MCP endpoint |
| `/hooks/gemini-image` | `POST` | Enqueue an image job directly (Bearer `GROK_CALLBACK_SECRET`) |
| `/upload` | `GET` | Browser UI to upload local reference images |
| `/monitor` | `GET` | Read-only live activity monitor (paired via 24-hex viewer code) |
| `/image-receiver/{next,report,unpair}` | `POST` | Chrome extension polling, status reporting, and unpairing endpoints |
| `/image-jobs/:id/result` | `POST` | Authenticated binary image upload from Chrome extension back to Worker |
| `/.well-known/oauth-*` & `/oauth/*` | `GET`/`POST` | OAuth 2.1 metadata discovery, DCR, authorization, token, and revocation |

---

## Troubleshooting & FAQ

- **Extension shows `等待配对 (401)`**
  - Send the copied pairing command to Grok Bot so `pair_image_receiver` stores your browser's SHA-256 fingerprint in `BRIDGE_KV`. Remember only one active receiver is paired at a time; pairing a second machine replaces the first.
- **Reference images rejected by Gemini tab**
  - Reference image URLs must be uploaded through your own Worker's `/upload` endpoint (`https://<your-worker>/images/<32-hex>.<ext>`), max 10 images, <= 16 MiB each (`png` / `jpg` / `webp` / `gif`).
- **Job timed out after 12 minutes**
  - Check the dedicated Gemini tab left open by the extension — Chrome leaves failed/completed job tabs open intentionally so you can inspect whether Google asked for re-login or hit a rate limit.
- **Switching to a new computer**
  - Pause the old extension, install the extension on the new Chrome, enter the same Worker URL, and send the new pairing code to Grok Bot. No Worker redeployment required!

---

## Security & Disclaimer

- Your Google session cookies **never leave your local Chrome browser**.
- Every job is isolated in a newly opened blank tab, validated by a unique task ID, and protected with per-job `result_token` authorization.
- This project is intended for self-hosted personal productivity and MCP protocol research. Please ensure your usage complies with the Terms of Service of the platforms you connect.

---

## License

[MIT](LICENSE) — If this project saved you API costs or inspired your own MCP bridge, consider giving it a **Star**!
