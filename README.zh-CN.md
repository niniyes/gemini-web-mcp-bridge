<div align="center">

<p align="center">
  <img src="assets/banner.png" alt="Gemini Web MCP Bridge" width="100%" />
</p>

# Gemini Web MCP Bridge

**把已登录的 Gemini 网页版变成「零额外 API 费用」的 MCP 生图与跨平台 AI 互通引擎**

[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20KV-F38020?logo=cloudflare&logoColor=white)](cloudflare-worker/)
[![Chrome Extension MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](chrome-extension/)
[![Protocol: MCP + OAuth 2.1](https://img.shields.io/badge/Protocol-Streamable%20HTTP%20MCP%20%2B%20OAuth%202.1-8b5cf6)](https://modelcontextprotocol.io/)

[English Documentation](README.md) · [简体中文](README.zh-CN.md)

</div>

---

## 为什么要做这个项目？

如果你已经订阅了 Gemini 网页版，同时在用 Grok Bot（或其他支持 MCP / Webhook 的 AI Agent），想把两者打通往往会遇到三个痛点：

| 常见痛点 | 传统土办法 | `gemini-web-mcp-bridge` 的解法 |
| --- | --- | --- |
| **生图 API 成本高** | 明明开了 Gemini 网页会员，还得再花钱按张买生图 API | 通过 **Chrome MV3 扩展** 直接调用本机已登录的 `gemini.google.com` 网页生图，**零额外生图 API 费** |
| **多参考图来回倒腾** | 手动下载参考图 → 切窗口上传 → 生成后再手动发回群/私聊 | 内置 **KV 临时图床 + `/upload` 上传页**，扩展自动通过 `ClipboardEvent` 粘贴最多 **10 张参考图**并自动回传成图 |
| **怕串图、怕 Cookie 泄露** | 把 Cookie 传到第三方服务器，或者复用同一个对话导致张冠李戴 | **Cookie 永不离开本机 Chrome**；每次任务独占空白新标签页 + 唯一任务编号核对 + 本地 256 位密钥配对 |

---

## 系统架构

```mermaid
flowchart LR
    subgraph AgentSide["AI Agent 端（Grok Bot / 任意 MCP 客户端）"]
        Grok["Grok Bot / AI Agent"]
    end

    subgraph Edge["自托管 Cloudflare Worker + KV"]
        MCP["Streamable HTTP MCP<br/>OAuth 2.1 (PKCE + DCR)"]
        Queue["任务队列与 KV 临时图床<br/>(/upload · /images/:id)"]
        Monitor["实时只读监控面板<br/>(/monitor)"]
    end

    subgraph Browser["本机 Chrome（已登录 Gemini）"]
        Ext["Chrome MV3 接单扩展<br/>(256 位密钥配对)"]
        Tab["独占空白工作标签页<br/>gemini.google.com/app"]
    end

    Grok -- "1. 调用 reply_from_grok /<br/>POST /hooks/gemini-image" --> MCP
    MCP --> Queue
    Ext -- "2. 轮询 /image-receiver/next<br/>(Bearer 配对令牌)" --> Queue
    Ext -- "3. 新建空白页，粘贴最多 10 张<br/>参考图并提交提示词" --> Tab
    Tab -- "4. 提取高清成图 (<=16 MiB)" --> Ext
    Ext -- "5. POST /image-jobs/:id/result" --> Queue
    Queue -- "6. Webhook 推送回原私聊" --> Grok
```

---

## 核心特性

- **单文件完整 Cloudflare Worker（无需自购服务器）**
  - 完整实现 **OAuth 2.1（PKCE `S256` + 动态客户端注册 DCR + Token 刷新）** 与 **Streamable HTTP MCP**。
  - 角色隔离：Gemini 端与 Grok Bot 端通过权限区分，各自仅可见对应方向的 MCP 工具。
  - 自带 `/upload` 参考图网页上传工具与 `/monitor` 7 天只读实时事件看板。
- **防串图、防泄露的 Chrome MV3 接单扩展**
  - 每台电脑在本地 `chrome.storage.local` 自动生成 256 位随机密钥，派生 24 位十六进制配对码；支持随时换电脑接单或一键解除绑定。
  - 内容脚本 `gemini.js` **只注入到扩展自己新建的空白工作标签页**；若页面混入其他对话或草稿会立即中止，绝不回错图片。
  - 自动校验参考图必须来自你自己的 Worker 图床，并确认 Gemini 输入框已显示全部参考图缩略图后才点击发送。

---

## 保姆级部署教程（10 分钟跑通）

### 准备工作
- 一个免费的 [Cloudflare](https://dash.cloudflare.com/) 账号（Workers 免费额度 + KV 足够个人与小团队使用）
- Node.js 18+
- 一台保持 Chrome 运行并已登录 [gemini.google.com/app](https://gemini.google.com/app) 的电脑

### 第一步：部署 Cloudflare Worker

```bash
git clone https://github.com/niniyes/gemini-web-mcp-bridge.git
cd gemini-web-mcp-bridge/cloudflare-worker
npm install

# 1. 登录 Cloudflare（首次需要）
npx wrangler login

# 2. 创建 KV 命名空间，记下输出的 id
npx wrangler kv namespace create BRIDGE_KV

# 3. 复制配置模板并填入 KV id
cp wrangler.toml.example wrangler.toml
```

编辑 `wrangler.toml`，将 `YOUR_KV_NAMESPACE_ID` 替换成上一步生成的真实 KV ID，然后写入 4 个加密环境变量并部署：

```bash
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put GROK_WEBHOOK_URL
npx wrangler secret put GROK_WEBHOOK_SECRET
npx wrangler secret put GROK_CALLBACK_SECRET

npm run deploy
```

| 环境变量 / 绑定 | 说明 |
| --- | --- |
| `BRIDGE_KV` | KV 命名空间，存储 OAuth 令牌、任务队列、对话记录与临时图片 |
| `ADMIN_PASSWORD` | Gemini 接入 OAuth 授权页 `/oauth/authorize` 时的管理员密码 |
| `GROK_WEBHOOK_URL` | 你的 Grok Bot Incoming Webhook 地址 |
| `GROK_WEBHOOK_SECRET` | 用于签名验证的 Grok Webhook 密钥 |
| `GROK_CALLBACK_SECRET` | 供 Grok Bot 访问 `/mcp` 与 `/hooks/gemini-image` 的 Bearer 密钥（建议用随机 64 位十六进制串） |

部署完成后记下你的 Worker 地址，例如：`https://gemini-web-mcp-bridge.<你的子域名>.workers.dev`。

### 第二步：在 Grok Bot / Gemini 中配置连接器

1. **Grok Bot 侧**：添加自定义远程 HTTPS MCP 连接器：
   - URL：`https://<你的Worker域名>/mcp`
   - 请求头：`Authorization: Bearer <GROK_CALLBACK_SECRET>`
2. **Gemini 侧（可选，用于双向文字互通）**：添加 MCP 连接器指向 `https://<你的Worker域名>/mcp`，按 OAuth 弹窗输入 `ADMIN_PASSWORD` 授权即可。

### 第三步：安装并配对 Chrome 扩展

1. 在 Chrome 中确认能正常打开 `https://gemini.google.com/app`。
2. 地址栏打开 `chrome://extensions/`，打开右上角 **开发者模式**，点击 **加载未打包的扩展程序**，选中本仓库里的 `chrome-extension/` 文件夹。
3. 点击浏览器工具栏的扩展图标：
   - 在 **Cloudflare Worker 地址** 中填入你的 Worker 地址并点击 **保存**。
   - 点击 **复制配对口令**，发到 Grok Bot 私聊触发 `pair_image_receiver` 完成绑定。
   - 点击 **开始接单**，状态栏变为「已连接，正在等待新的生图口令」即表示部署成功！

> **安全建议**：`chrome-extension/manifest.json` 默认申请 `https://*.workers.dev/*` 以便新手免改代码直接上手；正式自用建议收缩为你确切的 Worker 域名。

---

## 实战使用示例

### 1. 通过 HTTP Webhook 直接派发生图（可接入 n8n / 脚本 / 任意 Agent）

```bash
curl -X POST "https://<你的Worker域名>/hooks/gemini-image" \
  -H "Authorization: Bearer <GROK_CALLBACK_SECRET>" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "极简商业摄影，浅米色洞石台面上的哑光陶瓷手冲咖啡壶，柔和自然窗光，杂志画册构图",
    "images": [
      "https://<你的Worker域名>/images/0123456789abcdef0123456789abcdef.png"
    ]
  }'
```

### 2. 在 Grok Bot 私聊一句话生图
- **文生图**：直接发送 `发给 Gemini 生图：一张赛博朋克雨夜东京街头的电影感宽幅插画`
- **带参考图生图**：打开 `https://<你的Worker域名>/upload` 上传参考图，把生成的链接和提示词一起发给 Grok Bot 即可，成图会自动回传至原私聊。

---

## MCP 工具与接口速查

| MCP 工具名 | 所属端 | 功能说明 |
| --- | --- | --- |
| `send_to_grok` | Gemini | 向 Grok Bot 发送消息与参考图并唤醒 Webhook |
| `get_grok_replies` | Gemini | 读取 Grok Bot 回传的最新文本与成图 |
| `get_upload_link` | Gemini | 获取 `/upload` 本地图片上传页链接 |
| `get_bridge_activity` | Gemini | 查看近期桥接事件状态与监控入口 |
| `connect_bridge_viewer` | Gemini | 为浏览器配对 `/monitor` 7 天只读监控权限 |
| `reply_from_grok` | Grok Bot | 回传消息或将生图任务推入队列（`exchange_id: "gemini-image"`） |
| `pair_image_receiver` | Grok Bot | 绑定当前接单电脑的 24 位十六进制配对码 |

---

## 常见问题排查（FAQ）

- **扩展提示 `等待配对 (401)`？**
  - 请确认已将扩展生成的配对口令发给 Grok Bot 并成功调用了 `pair_image_receiver`。同一时间仅有一台电脑处于绑定状态，换新电脑配对后旧电脑自动失效。
- **提示「参考图需要使用当前桥接上传页的图片链接」？**
  - 出于安全白名单限制，参考图需通过你自己的 `https://<你的Worker域名>/upload` 上传，单次最多 10 张、每张不超过 16 MiB（支持 `png`/`jpg`/`webp`/`gif`）。
- **生图超时或失败怎么办？**
  - 扩展会刻意保留该任务打开的 Gemini 标签页，方便你直接切过去查看是否出现 Google 重新登录提示或触发了频率限制。
- **换一台电脑接单需要重新部署 Worker 吗？**
  - **不需要**！在旧电脑点「暂停」，在新电脑加载扩展、填入同一个 Worker 地址并发送新配对口令即可无缝切换。

---

## 开源协议与声明

本项目采用 [MIT License](LICENSE) 开源，仅供个人自托管学习与研究 MCP / 浏览器扩展自动化协作，请遵守相关平台的服务条款。

如果这个项目帮你省下了生图 API 费用或带来了灵感，欢迎点一个 **Star** 支持！
