// Cloudflare Workers: Gemini <-> Grok Bot 双向带图互通桥接服务
// 协议支持: OAuth 2.1 (PKCE + DCR) + Streamable HTTP MCP + 图片托管 + Grok Webhook 转发

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const origin = url.origin;
    const path = url.pathname;

    try {
      if (path === "/monitor" && request.method === "GET") {
        return new Response(renderMonitor(), { headers: {
          "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://gemini.google.com https://*.googleusercontent.com https://*.usercontent.goog https://*.google.com",
        } });
      }
      if (path.startsWith("/monitor/api/")) return monitorApi(request, env, url);
      if (["/image-receiver/next","/image-receiver/report","/image-receiver/unpair"].includes(path)) {
        if (request.method !== "POST") return new Response(null,{status:405,headers:{Allow:"POST"}});
        const bearer = (request.headers.get("Authorization") || "").replace(/^Bearer /,"");
        if (!/^[a-f0-9]{64}$/.test(bearer) || await viewerFingerprint(bearer) !== await env.BRIDGE_KV.get("receiver:active"))
          return jsonResponse({error:"此浏览器尚未配对或接单权已切换。"},401);
        if (path.endsWith("/unpair")) {
          await env.BRIDGE_KV.delete("receiver:active");
          return jsonResponse({ok:true});
        }
        if (path.endsWith("/report")) {
          const report = await request.json();
          if (!IMAGE_JOB_ID.test(report.exchange_id) || !["started","failed"].includes(report.state)) return jsonResponse({error:"Invalid report"},400);
          const tracked = await env.BRIDGE_KV.get("job:" + report.exchange_id,"json");
          if (!tracked) return jsonResponse({error:"Unknown job"},404);
          const detail = report.state === "started" ? "接单浏览器已开始处理" : "浏览器接单失败：" + String(report.detail || "").slice(0,160);
          if (report.state === "failed") {
            await env.BRIDGE_KV.put("receiver:failed:"+tracked.room,"1",{expiration:tracked.expires});
            await env.BRIDGE_KV.delete("receiver:queue:"+tracked.room);
          }
          await recordEvent(env, tracked.room, report.state === "started" ? "read" : "failed",{detail});
          return jsonResponse({ok:true});
        }
        const scan = await env.BRIDGE_KV.get("receiver:migration:v1");
        if (scan !== "done") {
          const old = await env.BRIDGE_KV.list({prefix:"job:img-",limit:6,...(scan?{cursor:scan}:{})});
          for (const key of old.keys) {
            const job = await env.BRIDGE_KV.get(key.name,"json");
            if (job && !job.delivered && job.expires > Date.now()/1000+60 && !await env.BRIDGE_KV.get("receiver:failed:"+job.room))
              await env.BRIDGE_KV.put("receiver:queue:"+job.room,job.room,{expiration:job.expires});
          }
          await env.BRIDGE_KV.put("receiver:migration:v1",old.list_complete ? "done" : old.cursor);
        }
        {
          const page = await env.BRIDGE_KV.list({prefix:"receiver:queue:img-",limit:6});
          for (const key of page.keys) {
            const job = await env.BRIDGE_KV.get("job:"+key.name.slice("receiver:queue:".length),"json");
            if (!job || job.delivered || job.expires <= Date.now()/1000+60 || await env.BRIDGE_KV.get("receiver:failed:"+job.room)) {
              await env.BRIDGE_KV.delete(key.name);
              continue;
            }
            const messages = await env.BRIDGE_KV.get("conv:"+job.room,"json");
            const entry = messages?.find(m=>m.sender==="grok");
            if (entry) return jsonResponse({job:{id:job.room,prompt:entry.message,images:job.references,
              result_token:await imageResultToken(env,job.room)}});
          }
        }
        return jsonResponse({job:null});
      }
      if (path === "/hooks/gemini-image") {
        if (request.method !== "POST") return new Response(null, {status: 405, headers: {Allow: "POST"}});
        if (!env.GROK_CALLBACK_SECRET || request.headers.get("Authorization") !== "Bearer " + env.GROK_CALLBACK_SECRET)
          return jsonResponse({error: "Unauthorized"}, 401);
        const body = await request.json().catch(() => null);
        if (typeof body?.prompt !== "string" || !body.prompt.trim() || body.prompt.length > 32000 ||
            (body.images !== undefined && (!Array.isArray(body.images) || body.images.length > 10 ||
              body.images.some(link => typeof link !== "string" || !imageLinks([link], "", origin).length))))
          return jsonResponse({error: "Provide a prompt and up to ten HTTPS image URLs."}, 400);
        return jsonResponse(await queueImageJob(env, origin, body.prompt.trim(), imageLinks(body.images, "", origin)), 202);
      }
      const resultPath = path.match(/^\/image-jobs\/(img-[a-z0-9]+-[a-f0-9-]{36})\/result$/);
      if (resultPath) return await imageJobResult(request, env, origin, resultPath[1]);
      // 1. OAuth 2.1 元数据发现
      if (
        path === "/.well-known/oauth-protected-resource" ||
        path === "/.well-known/oauth-protected-resource/mcp"
      ) {
        return jsonResponse({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["mcp:tools"],
          bearer_methods_supported: ["header"],
        });
      }

      if (path === "/.well-known/oauth-authorization-server") {
        return jsonResponse({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          revocation_endpoint: `${origin}/oauth/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
          scopes_supported: ["mcp:tools"],
        });
      }

      // 2. OAuth 动态客户端注册 (DCR)
      if (path === "/oauth/register" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (!Array.isArray(body.redirect_uris) || !body.redirect_uris.length ||
            !body.redirect_uris.every(isGeminiRedirect)) {
          return jsonResponse({ error: "invalid_redirect_uri" }, 400);
        }
        const clientId = `client_${crypto.randomUUID()}`;
        const clientSecret = crypto.randomUUID().replace(/-/g, "");
        await env.BRIDGE_KV.put(
          `oauth_client:${clientId}`,
          JSON.stringify({
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uris: body.redirect_uris || [],
            client_name: body.client_name || "MCP Client",
            token_endpoint_auth_method: body.token_endpoint_auth_method || "client_secret_post",
          }),
          { expirationTtl: 86400 * 90 }
        );
        return jsonResponse(
          {
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uris: body.redirect_uris || [],
            token_endpoint_auth_method: body.token_endpoint_auth_method || "client_secret_post",
          },
          201
        );
      }

      // 3. OAuth 授权页
      if (path === "/oauth/authorize") {
        if (request.method === "GET") {
          return htmlResponse(renderAuthorizePage(url.searchParams));
        }
        if (request.method === "POST") {
          const form = await request.formData();
          const password = form.get("password");
          if (!env.ADMIN_PASSWORD || password !== env.ADMIN_PASSWORD) {
            return htmlResponse(renderAuthorizePage(url.searchParams, "管理密码错误"), 403);
          }
          const redirectUri = form.get("redirect_uri");
          const state = form.get("state") || "";
          const clientId = form.get("client_id") || "";
          const codeChallenge = form.get("code_challenge") || "";
          const codeChallengeMethod = form.get("code_challenge_method") || "S256";
          const resource = form.get("resource") || "";
          const client = await env.BRIDGE_KV.get(`oauth_client:${clientId}`, "json");
          if (!client?.redirect_uris.includes(redirectUri) || !isGeminiRedirect(redirectUri) ||
              codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge) ||
              (resource && resource !== `${origin}/mcp`)) {
            return jsonResponse({ error: "invalid_request" }, 400);
          }

          const code = crypto.randomUUID().replace(/-/g, "");
          await env.BRIDGE_KV.put(
            `oauth_code:${code}`,
            JSON.stringify({
              client_id: clientId,
              redirect_uri: redirectUri,
              code_challenge: codeChallenge,
              code_challenge_method: codeChallengeMethod,
              resource,
            }),
            { expirationTtl: 600 }
          );

          const target = new URL(redirectUri);
          target.searchParams.set("code", code);
          if (state) target.searchParams.set("state", state);
          return Response.redirect(target.toString(), 302);
        }
      }

      // 4. OAuth Token 签发与刷新
      if (path === "/oauth/token" && request.method === "POST") {
        const params = await parseFormOrJson(request);
        const grantType = params.grant_type;
        const client = await env.BRIDGE_KV.get(`oauth_client:${params.client_id}`, "json");
        if (!client || (client.token_endpoint_auth_method !== "none" && params.client_secret !== client.client_secret)) {
          return jsonResponse({ error: "invalid_client" }, 401);
        }

        if (grantType === "authorization_code") {
          const codeDataRaw = await env.BRIDGE_KV.get(`oauth_code:${params.code}`);
          if (!codeDataRaw) {
            return jsonResponse({ error: "invalid_grant" }, 400);
          }
          const codeData = JSON.parse(codeDataRaw);
          if (codeData.client_id !== params.client_id) return jsonResponse({ error: "invalid_grant" }, 400);

          if (codeData.redirect_uri && params.redirect_uri !== codeData.redirect_uri) {
            return jsonResponse({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
          }
          if (codeData.code_challenge) {
            const validPkce = await verifyPkceS256(params.code_verifier || "", codeData.code_challenge);
            if (!validPkce) {
              return jsonResponse({ error: "invalid_grant", error_description: "PKCE verification failed" }, 400);
            }
          }

          await env.BRIDGE_KV.delete(`oauth_code:${params.code}`);
          const accessToken = `atk_${crypto.randomUUID().replace(/-/g, "")}`;
          const refreshToken = `rtk_${crypto.randomUUID().replace(/-/g, "")}`;
          await env.BRIDGE_KV.put(
            `oauth_token:${accessToken}`,
            JSON.stringify({ client_id: codeData.client_id, scope: "mcp:tools" }),
            { expirationTtl: 86400 * 30 }
          );
          await env.BRIDGE_KV.put(
            `oauth_refresh:${refreshToken}`,
            JSON.stringify({ client_id: codeData.client_id }),
            { expirationTtl: 86400 * 90 }
          );

          return jsonResponse({
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: 86400 * 30,
            refresh_token: refreshToken,
            scope: "mcp:tools",
          });
        }

        if (grantType === "refresh_token") {
          const refreshRaw = await env.BRIDGE_KV.get(`oauth_refresh:${params.refresh_token}`);
          if (!refreshRaw) {
            return jsonResponse({ error: "invalid_grant" }, 400);
          }
          const refreshData = JSON.parse(refreshRaw);
          if (refreshData.client_id !== params.client_id) return jsonResponse({ error: "invalid_grant" }, 400);
          const accessToken = `atk_${crypto.randomUUID().replace(/-/g, "")}`;
          await env.BRIDGE_KV.put(
            `oauth_token:${accessToken}`,
            JSON.stringify({ client_id: refreshData.client_id, scope: "mcp:tools" }),
            { expirationTtl: 86400 * 30 }
          );
          return jsonResponse({
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: 86400 * 30,
            refresh_token: params.refresh_token,
            scope: "mcp:tools",
          });
        }

        return jsonResponse({ error: "unsupported_grant_type" }, 400);
      }

      if (path === "/oauth/revoke" && request.method === "POST") {
        const params = await parseFormOrJson(request);
        if (params.token) {
          await env.BRIDGE_KV.delete(`oauth_token:${params.token}`);
          await env.BRIDGE_KV.delete(`oauth_refresh:${params.token}`);
        }
        return new Response(null, { status: 200, headers: CORS_HEADERS });
      }

      // 5. 图片上传页与图片直链服务
      if (path === "/upload" && request.method === "GET") {
        return htmlResponse(renderUploadPage(origin));
      }

      if (path === "/api/upload" && request.method === "POST") {
        const authHeader = request.headers.get("Authorization") || "";
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
        const okAdmin = env.ADMIN_PASSWORD && bearer === env.ADMIN_PASSWORD;
        const okGrok = env.GROK_CALLBACK_SECRET && bearer === env.GROK_CALLBACK_SECRET;
        if (!okAdmin && !okGrok) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }

        const contentType = request.headers.get("Content-Type") || "";
        let bytes, mimeType, preview;
        if (contentType.includes("multipart/form-data")) {
          const form = await request.formData();
          const file = form.get("file");
          if (!file || typeof file === "string") {
            return jsonResponse({ error: "Missing file" }, 400);
          }
          bytes = await file.arrayBuffer();
          mimeType = file.type || "image/png";
          preview = form.get("pixel_preview");
        } else {
          const body = await request.json();
          if (!body.base64) return jsonResponse({ error: "Missing base64" }, 400);
          mimeType = body.mimeType || "image/png";
          bytes = base64ToArrayBuffer(body.base64);
          preview = body.pixel_preview;
        }

        if (!isRasterImage(mimeType)) return jsonResponse({ error: "Unsupported image format" }, 415);
        const ext = mimeToExt(mimeType);
        const imageId = `${crypto.randomUUID().replace(/-/g, "")}.${ext}`;
        await env.BRIDGE_KV.put(`img:${imageId}`, bytes, {
          expirationTtl: 86400 * 7,
          metadata: { mimeType },
        });
        if (validPreview(preview)) {
          await env.BRIDGE_KV.put(`preview:${imageId}`, preview, { expirationTtl: 86400 * 7 });
        }
        return jsonResponse({
          id: imageId,
          url: `${origin}/images/${imageId}`,
          mimeType,
        });
      }

      if (path.startsWith("/images/") && request.method === "GET") {
        const imageId = path.slice("/images/".length);
        const { value, metadata } = await env.BRIDGE_KV.getWithMetadata(`img:${imageId}`, {
          type: "arrayBuffer",
        });
        if (!value) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(value, {
          status: 200,
          headers: {
            "Content-Type": metadata?.mimeType || "image/png",
            "Cache-Control": "public, max-age=604800",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "X-Content-Type-Options": "nosniff",
            ...CORS_HEADERS,
          },
        });
      }

      // 6. Grok Bot 回传接口 (HTTP Webhook 回调)
      if (path === "/grok-callback" && request.method === "POST") {
        const authHeader = request.headers.get("Authorization") || "";
        const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
        if (!env.GROK_CALLBACK_SECRET || bearer !== env.GROK_CALLBACK_SECRET) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }
        const body = await request.json();
        const exchangeId = body.exchange_id || "default";
        const savedImages = await normalizeIncomingImages(body.images || [], env, origin);
        await appendMessage(env, exchangeId, {
          sender: "grok",
          message: body.message || "",
          images: savedImages,
          timestamp: new Date().toISOString(),
        });
        return jsonResponse({ ok: true, exchange_id: exchangeId, images: savedImages });
      }

      // 7. Streamable HTTP MCP 端点
      if (path === "/mcp") {
        if (request.method === "GET") {
          return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
        }
        if (request.method === "POST") {
          const authed = await verifyMcpAuth(request, env);
          if (!authed) {
            return new Response(JSON.stringify({ error: "Unauthorized" }), {
              status: 401,
              headers: {
                "Content-Type": "application/json",
                "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
                ...CORS_HEADERS,
              },
            });
          }

          const rpc = await request.json();
          const result = await handleMcpRpc(rpc, env, origin, authed);
          if (result === null) {
            return new Response(null, { status: 202, headers: CORS_HEADERS });
          }
          return jsonResponse(result);
        }
      }

      return jsonResponse({
        service: "gemini-grok-bridge",
        mcp_endpoint: `${origin}/mcp`,
        upload_page: `${origin}/upload`,
      });
    } catch (err) {
      return jsonResponse({ error: err.message || "Internal Server Error" }, 500);
    }
  },
};

// ---------------- MCP 核心处理 ----------------

async function verifyMcpAuth(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return false;
  const token = auth.slice(7);
  if (env.GROK_CALLBACK_SECRET && token === env.GROK_CALLBACK_SECRET) return "grok";
  const record = await env.BRIDGE_KV.get(`oauth_token:${token}`);
  return record ? "gemini" : false;
}

async function handleMcpRpc(rpc, env, origin, role) {
  const { id, method, params } = rpc;

  if (method === "notifications/initialized") {
    return null;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: ["2025-03-26", "2025-06-18", "2025-11-25"].includes(params?.protocolVersion)
          ? params.protocolVersion : "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "gemini-grok-bridge", version: "1.0.0" },
        instructions:
          "用于 Gemini 与 Grok Bot 双向互通的桥接工具。发送消息和图片给 Grok Bot 请调用 send_to_grok；读取 Grok Bot 回复与图片请调用 get_grok_replies；若需要上传本地图片获取 URL，可调用 get_upload_link。",
      },
    };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: "send_to_grok",
            description:
              "向 Grok Bot发送文本消息和可选图片 URL 列表，并自动触发 Grok Webhook 唤醒它处理。",
            inputSchema: {
              type: "object",
              properties: {
                message: { type: "string", description: "要发给 Grok Bot 的文本内容" },
                exchange_id: {
                  type: "string",
                  description: "互通会话 ID，默认 default",
                  default: "default",
                },
                images: {
                  type: "array",
                  items: { type: "string" },
                  description: "可选，图片 HTTPS URL 数组",
                },
              },
              required: ["message"],
            },
          },
          {
            name: "get_grok_replies",
            description: "获取 Grok Bot 回传的最新消息和图片（以文本和图片内容返回）。",
            inputSchema: {
              type: "object",
              properties: {
                exchange_id: {
                  type: "string",
                  description: "互通会话 ID，默认 default",
                  default: "default",
                },
                limit: { type: "number", description: "返回最近几条消息，默认 5", default: 5 },
              },
            },
          },
          {
            name:"pair_image_receiver",
            description:"只在用户本人在Grok Bot原私聊明确要求绑定一台接单电脑并提供该浏览器显示的24位配对编号时调用。新电脑接替旧电脑，处理生图任务。",
            inputSchema:{type:"object",properties:{pairing_code:{type:"string",pattern:"^[0-9a-f]{24}$"}},required:["pairing_code"]}
          },
          {
            name: "reply_from_grok",
            description: "供 Grok Bot 回传结果。用户说「发给Gemini生图」时把该短语和原提示放在 message 开头，exchange_id 用 gemini-image，桥接自动编号排队；images 可带参考图。",
            inputSchema: {
              type: "object",
              properties: {
                message: { type: "string", description: "Grok Bot 的回复文本" },
                exchange_id: { type: "string", default: "default" },
                images: {
                  type: "array",
                  items: { type: "string" },
                  description: "可选，图片 URL 数组",
                },
              },
              required: ["message"],
            },
          },
          {
            name: "get_bridge_activity",
            description: "只读查看 Gemini 和 Grok 的近期桥接事件、方向及状态，可返回对话记录应用入口。",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "connect_bridge_viewer",
            description: "为用户自己打开的对话记录页配对七天只读访问。仅在用户明确提供该页配对编号时调用。",
            inputSchema: { type: "object", properties: { pairing_code: {
              type: "string", description: "用户自己记录页上的24位十六进制配对编号",
            } }, required: ["pairing_code"] },
          },
          {
            name: "get_upload_link",
            description: "获取图片上传页面地址，用户可在浏览器上传图片后把链接贴给 Gemini 传给 Grok Bot。",
            inputSchema: { type: "object", properties: {} },
          },
        ].filter(tool => ["reply_from_grok","pair_image_receiver"].includes(tool.name) === (role === "grok")),
      },
    };
  }

  if (method === "tools/call") {
    const toolName = params?.name;
    const args = params?.arguments || {};
    if (["reply_from_grok","pair_image_receiver"].includes(toolName) !== (role === "grok")) {
      return { jsonrpc: "2.0", id, error: { code: -32601, message: "Tool unavailable" } };
    }

    if (toolName === "pair_image_receiver") {
      const code = String(args.pairing_code || "").trim().toLowerCase();
      if (!/^[a-f0-9]{24}$/.test(code)) return {jsonrpc:"2.0",id,result:{isError:true,content:[{type:"text",text:"配对编号应为24位。"}]}};
      await env.BRIDGE_KV.put("receiver:active",code);
      return {jsonrpc:"2.0",id,result:{content:[{type:"text",text:"已绑定这个接单浏览器，可在扩展中解除绑定，或用另一台电脑的配对编号切换。"}]}};
    }
    if (toolName === "get_bridge_activity" || toolName === "connect_bridge_viewer") {
      let answer;
      if (toolName === "connect_bridge_viewer") {
        const code = String(args.pairing_code || "").replace(/[ -]/g, "").toLowerCase();
        if (!/^[a-f0-9]{24}$/.test(code)) {
          return { jsonrpc: "2.0", id, result: { isError: true, content: [{type: "text", text: "配对编号应为24位十六进制字符。"}] } };
        }
        await env.BRIDGE_KV.put("viewer:" + code, "paired", { expirationTtl: 604800 });
        answer = "这台浏览器的对话记录页已配对，有效期7天。请回到看板并刷新。";
      } else {
        const page = await eventPage(env, "");
        answer = JSON.stringify({ dashboard: origin + "/monitor", observed_at: new Date().toISOString(),
          events: page.events.slice(0, 15), more: page.more }, null, 2);
      }
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: answer }] } };
    }
    if (toolName === "get_upload_link") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: `请打开图片上传页面上传截图并复制生成的图片 URL：${origin}/upload`,
            },
          ],
        },
      };
    }

    if (toolName === "send_to_grok") {
      const exchangeId = args.exchange_id || "default";
      const images = imageLinks(args.images, args.message, origin);
      const jobKey = /^img-[a-z0-9]+-[a-f0-9-]{36}$/.test(exchangeId) ? "job:" + exchangeId : "";
      const job = jobKey ? await env.BRIDGE_KV.get(jobKey, "json") : null;
      const deliversArt = Boolean(job && images.some(link => !job.references.includes(link)));
      if (deliversArt && job.delivered) {
        return {jsonrpc:"2.0", id, result:{ content:[{type:"text",text:"此任务已经投递成图链接。"}] }};
      }

      if (!env.GROK_WEBHOOK_URL || !env.GROK_WEBHOOK_SECRET) {
        await recordEvent(env, exchangeId, "failed", { message: args.message, images, detail: "Webhook 未配置" });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: "Worker 未配置 GROK_WEBHOOK_URL 或 GROK_WEBHOOK_SECRET。" }],
          },
        };
      }

      let webhookResp;
      try { webhookResp = await fetch(env.GROK_WEBHOOK_URL, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.GROK_WEBHOOK_SECRET}`,
        },
        body: JSON.stringify({
          exchange_id: exchangeId,
          message: args.message,
          images,
          ...(deliversArt ? {event: "gemini.generated_image", delivery_id: exchangeId,
            delivery_mode: "attach_original_in_originating_private_chat", result_images: images.filter(url => !job.references.includes(url))} : {}),
          reply_url: `${origin}/grok-callback`,
        }),
      }); } catch (err) {
        await recordEvent(env, exchangeId, "uncertain", { message: args.message, images, detail: "未取得 Webhook 响应" });
        throw err;
      }

      const statusText = `${webhookResp.status} ${webhookResp.statusText}`;
      await recordEvent(env, exchangeId, webhookResp.ok ? "sent" : "failed", {
        message: args.message, images, detail: (deliversArt && webhookResp.ok ? "成图链接已投递 · " : "") + "HTTP " + webhookResp.status,
      });
      if (webhookResp.ok && deliversArt) {
        job.delivered = new Date().toISOString();
        await env.BRIDGE_KV.put(jobKey, JSON.stringify(job), { expiration: job.expires });
        await env.BRIDGE_KV.delete("receiver:queue:"+exchangeId);
      }
      if (!webhookResp.ok) {
        return { jsonrpc: "2.0", id, result: { isError: true, content: [
          { type: "text", text: `Grok Bot 未接受消息（HTTP ${webhookResp.status}）。` },
        ] } };
      }
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [
            {
              type: "text",
              text: `已发送给 Grok Bot（会话: ${exchangeId}，Webhook 状态: ${statusText}）。稍后可调用 get_grok_replies 查看回复。`,
            },
          ],
        },
      };
    }

    if (toolName === "reply_from_grok") {
      let exchangeId = args.exchange_id || "default";
      const images = await normalizeIncomingImages(args.images || [], env, origin);
      const command = /^\s*(?:请\s*)?(?:发给|交给|让)\s*gemini\s*(?:帮我)?(?:生图|生成图片|画图)\s*[:：，,]?\s*/i;
      const isJob = exchangeId === "gemini-image" || (exchangeId === "default" && command.test(args.message || ""));
      if (isJob) {
        if (!String(args.message || "").trim()) return {jsonrpc:"2.0", id, result:{isError:true, content:[{type:"text",text:"请附上生图要求。"}]}};
        const job = await queueImageJob(env, origin, args.message, images);
        return {jsonrpc:"2.0", id, result:{content:[{type:"text",text:"生图任务编号 " + job.exchange_id + "。" + job.detail + " 请在发起生图的原私聊保留此编号，用于把成图发回同一处。"}]}};
      }
      await appendMessage(env, exchangeId, {
        sender: "grok",
        message: args.message || "",
        images,
        timestamp: new Date().toISOString(),
      });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `已保存 Grok Bot 的回复（会话: ${exchangeId}）。` }],
        },
      };
    }

    if (toolName === "get_grok_replies") {
      let exchangeId = args.exchange_id || "default";
      const nextJob = ["gemini-image","开始生图","生图"].includes(exchangeId);
      if (nextJob) {
        let cursor;
        do {
          const p = await env.BRIDGE_KV.list({prefix:"job:img-",limit:30,...(cursor ? {cursor} : {})});
          const jobs = await Promise.all(p.keys.map(k=>env.BRIDGE_KV.get(k.name,"json")));
          const pending = jobs.find(j=>j && !j.delivered);
          if (pending) { exchangeId = pending.room; break; }
          cursor = p.list_complete ? "" : p.cursor;
        } while (cursor);
        if (exchangeId === args.exchange_id) {
          return {jsonrpc:"2.0", id, result:{content:[{type:"text",text:"当前没有待处理的生图任务。"}]}};
        }
      }
      const limit = Math.max(1, Math.min(30, Math.trunc(Number(args.limit)) || 5));
      const raw = await env.BRIDGE_KV.get(`conv:${exchangeId}`);
      const list = raw ? JSON.parse(raw) : [];
      const grokMsgs = list.filter((m) => m.sender === "grok").slice(-limit);

      if (grokMsgs.length === 0) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `会话 ${exchangeId} 暂无 Grok Bot 的新回复。` }],
          },
        };
      }

      const texts = [];
      if (IMAGE_JOB_ID.test(exchangeId)) {
        const job = await env.BRIDGE_KV.get("job:" + exchangeId, "json");
        if (job && !job.delivered) {
          const upload = origin + "/image-jobs/" + exchangeId + "/result";
          texts.push("任务 " + exchangeId + "。用 Gemini 自带的图片生成工具制作实际成图。在任务的远程电脑把生成的原始 PNG/JPEG/WebP 文件作为二进制正文 POST 到 " + upload +
            "，Content-Type 使用相应图片类型，Authorization 使用 Bearer " + await imageResultToken(env, exchangeId) +
            "。此凭据只用于本任务，不得在回复、原图、其他网站中显示。服务会把文件传给原机器人，成功后无需再调用 send_to_grok。缺少原始文件时报告未投递。");
        }
      }
      const attachments = [];
      let bytesLeft = 6 * 1024 * 1024;
      for (const msg of grokMsgs) {
        const links = imageLinks(msg.images, msg.message, origin);
        const imgLine = links.length ? `\n图片链接: ${links.join(", ")}` : "";
        texts.push(`[${msg.timestamp}] Grok Bot:\n${msg.message}${imgLine}`);
        for (const imgUrl of links) {
          if (imgUrl.startsWith(`${origin}/images/`)) {
            const imgId = imgUrl.slice(`${origin}/images/`.length);
            const { value, metadata } = await env.BRIDGE_KV.getWithMetadata(`img:${imgId}`, {
              type: "arrayBuffer",
            });
            if (!value) continue;
            let preview = await env.BRIDGE_KV.get(`preview:${imgId}`);
            if (!preview && imgId.endsWith(".png")) {
              preview = await sampleSmallPng(value).catch(() => null);
            }
            if (validPreview(preview)) {
              texts.push(`原图像素取样 ${imgId}（按行从上到下、每行从左到右；适合辨认色块与轮廓）：\n${describePreview(preview)}`);
            }
            if (value.byteLength <= Math.min(bytesLeft, 3 * 1024 * 1024)) {
              bytesLeft -= value.byteLength;
              attachments.push({
                type: "image",
                data: arrayBufferToBase64(value),
                mimeType: metadata?.mimeType || "image/png",
              });
            }
          }
        }
      }

      await recordEvent(env, exchangeId, "read", { through: grokMsgs.at(-1).timestamp, count: grokMsgs.length });
      return { jsonrpc: "2.0", id, result: {
        content: [{ type: "text", text: texts.join("\n\n") }, ...attachments],
      } };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unknown tool: ${toolName}` },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

// ---------------- 工具函数 ----------------

const IMAGE_JOB_ID = /^img-[a-z0-9]+-[a-f0-9-]{36}$/;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;

async function queueImageJob(env, origin, prompt, images) {
  const room = "img-" + Date.now().toString(36) + "-" + crypto.randomUUID();
  const expires = Math.floor(Date.now() / 1000) + 604800;
  await appendMessage(env, room, {sender:"grok", message:prompt, images, timestamp:new Date().toISOString()});
  await env.BRIDGE_KV.put("job:" + room, JSON.stringify({
    room, references:imageLinks(images, prompt, origin), expires, delivered:""
  }), {expiration:expires});
  await env.BRIDGE_KV.put("receiver:queue:"+room,room,{expiration:expires});
  return {exchange_id:room, state:"queued", detail:"已排队，等待 Gemini 接单。"};
}

async function imageResultToken(env, room) {
  if (!env.GROK_CALLBACK_SECRET) throw new Error("Image result signing is unavailable");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.GROK_CALLBACK_SECRET),
    {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode("gemini-image-result/v1/" + room));
  return Array.from(new Uint8Array(signature), n => n.toString(16).padStart(2,"0")).join("");
}

function resultImageType(b) {
  if (b.length >= 33 && [137,80,78,71,13,10,26,10].every((n,i)=>b[i] === n) &&
      String.fromCharCode(...b.slice(12,16)) === "IHDR") return "image/png";
  if (b.length >= 12 && b[0] === 255 && b[1] === 216 && b[2] === 255 &&
      b.at(-2) === 255 && b.at(-1) === 217) return "image/jpeg";
  if (b.length >= 30 && String.fromCharCode(...b.slice(0,4)) === "RIFF" &&
      String.fromCharCode(...b.slice(8,12)) === "WEBP" && ["VP8 ","VP8L","VP8X"].includes(String.fromCharCode(...b.slice(12,16)))) return "image/webp";
  return "";
}

async function imageJobResult(request, env, origin, room) {
  if (request.method !== "POST") return new Response(null, {status:405, headers:{Allow:"POST"}});
  if (!env.GROK_CALLBACK_SECRET || request.headers.get("Authorization") !== "Bearer " + await imageResultToken(env, room))
    return jsonResponse({error:"Unauthorized"},401);
  const job = await env.BRIDGE_KV.get("job:" + room, "json");
  if (!job || job.expires <= Date.now()/1000 + 60) return jsonResponse({error:"Image job expired"},410);
  if (job.delivered) return jsonResponse({exchange_id:room,state:"webhook_accepted"});
  const declared = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (!["image/png","image/jpeg","image/webp"].includes(declared)) return jsonResponse({error:"Use PNG, JPEG or WebP"},415);
  if (Number(request.headers.get("Content-Length")) > MAX_RESULT_BYTES) return jsonResponse({error:"Maximum 16 MiB"},413);
  const reader = request.body?.getReader();
  if (!reader) return jsonResponse({error:"Image file required"},400);
  const chunks = [];
  let total = 0;
  while (true) {
    const {done,value} = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_RESULT_BYTES) {
      await reader.cancel();
      return jsonResponse({error:"Maximum 16 MiB"},413);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.length; }
  if (resultImageType(bytes) !== declared) return jsonResponse({error:"Invalid image file or media type"},415);
  for (const ref of job.references) {
    if (!ref.startsWith(origin + "/images/")) continue;
    const existing = await env.BRIDGE_KV.get("img:" + ref.slice((origin + "/images/").length), "arrayBuffer");
    if (existing?.byteLength === total && new Uint8Array(existing).every((v,i)=>v === bytes[i]))
      return jsonResponse({error:"The submitted file is the original reference"},422);
  }
  const imageId = crypto.randomUUID().replace(/-/g,"") + "." + mimeToExt(declared);
  await env.BRIDGE_KV.put("img:" + imageId, bytes.buffer, {expiration:job.expires, metadata:{mimeType:declared}});
  const link = origin + "/images/" + imageId;
  const forward = await handleMcpRpc({id:1,method:"tools/call",params:{name:"send_to_grok",arguments:{
    exchange_id:room, images:[link], message:"Gemini 生图完成。请将所附原图作为图片消息发回任务 " + room + " 的发起者原私聊。"
  }}}, env, origin, "gemini");
  if (forward.error || forward.result?.isError) return jsonResponse({error:"Grok webhook did not accept the file",exchange_id:room},502);
  return jsonResponse({state:"webhook_accepted",exchange_id:room,image_url:link});
}

async function appendMessage(env, exchangeId, item) {
  const key = `conv:${exchangeId}`;
  const raw = await env.BRIDGE_KV.get(key);
  const list = raw ? JSON.parse(raw) : [];
  list.push(item);
  const trimmed = list.slice(-30);
  await env.BRIDGE_KV.put(key, JSON.stringify(trimmed), { expirationTtl: 86400 * 7 });
  await recordEvent(env, exchangeId, "received", item);
}

async function normalizeIncomingImages(images, env, origin) {
  const urls = imageLinks(images, "", origin);
  for (const img of Array.isArray(images) ? images : []) {
    if (img && typeof img === "object" && img.base64) {
      const mimeType = img.mimeType || "image/png";
      if (!isRasterImage(mimeType)) throw new Error("Unsupported image format");
      const ext = mimeToExt(mimeType);
      const imageId = `${crypto.randomUUID().replace(/-/g, "")}.${ext}`;
      await env.BRIDGE_KV.put(`img:${imageId}`, base64ToArrayBuffer(img.base64), {
        expirationTtl: 86400 * 7,
        metadata: { mimeType },
      });
      urls.push(`${origin}/images/${imageId}`);
    }
  }
  return urls;
}

function imageLinks(images, message, origin) {
  const found = new Set();
  function add(value, fromText) {
    if (typeof value !== "string") return;
    const target = value.trim().match(/^\[[^\]]*\]\((https:\/\/[^\s]+)\)$/i)?.[1] || value.trim().replace(/^<|>$/g, "");
    let url;
    try { url = new URL(target); } catch { return; }
    if (url.protocol !== "https:" || url.username || url.password) return;
    if (url.origin === origin && /^\/images\/[a-f0-9]{32}\.(png|jpg|gif|webp)$/i.test(url.pathname)) {
      found.add(origin + url.pathname);
    } else if (!fromText && url.origin !== origin) {
      found.add(url.href);
    }
  }
  for (const item of Array.isArray(images) ? images : []) add(item, false);
  for (const match of String(message || "").matchAll(/https:\/\/[a-z0-9.:-]+\/images\/[a-f0-9]{32}\.(?:png|jpg|webp|gif)\b/gi)) add(match[0], true);
  return [...found];
}

function validPreview(value) {
  if (typeof value !== "string" || value.length > 6000) return false;
  try {
    const { w, h, rgb } = JSON.parse(value);
    return [w,h].every(n => Number.isInteger(n) && n > 0 && n <= 32) &&
      typeof rgb === "string" && /^[A-Za-z0-9+/]+$/.test(rgb) && rgb.length === w * h * 4;
  } catch { return false; }
}

function describePreview(value) {
  const { w, h, rgb } = JSON.parse(value);
  const bytes = atob(rgb);
  const colors = [];
  for (let i = 0; i < bytes.length; i += 3) {
    colors.push(bytes.charCodeAt(i) * 65536 + bytes.charCodeAt(i + 1) * 256 + bytes.charCodeAt(i + 2));
  }
  const quantize = c => Math.round(c / 85) * 85;
  const reduced = new Set(colors).size > 64 ? colors.map(c =>
    quantize(c >> 16) * 65536 + quantize((c >> 8) & 255) * 256 + quantize(c & 255)) : colors;
  const palette = [...new Set(reduced)];
  const symbols = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const grid = reduced.map(c => symbols[palette.indexOf(c)]).join("");
  const rows = Array.from({ length: h }, (_, y) => grid.slice(y * w, (y + 1) * w));
  return JSON.stringify({ width: w, height: h, palette: Object.fromEntries(palette.map((c, i) =>
    [symbols[i], "#" + c.toString(16).padStart(6, "0")])), rows });
}

// Older uploads have no browser thumbnail. Decode bounded, non-interlaced 8-bit PNGs.
async function sampleSmallPng(buffer) {
  const data = new Uint8Array(buffer);
  if (data.length < 45 || data.length > 2_000_000) return null;
  const view = new DataView(buffer);
  if (view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(12) !== 0x49484452 || data[24] !== 8 || data[28] !== 0) return null;
  const width = view.getUint32(16), height = view.getUint32(20), type = data[25];
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 })[type];
  const stride = width * channels, total = (stride + 1) * height;
  if (!channels || !width || !height || total > 2_000_000) return null;
  const chunks = [];
  let palette, transparency;
  for (let pos = 8; pos + 12 <= data.length;) {
    const len = view.getUint32(pos), tag = view.getUint32(pos + 4);
    if (len > data.length - pos - 12) return null;
    const chunk = data.subarray(pos + 8, pos + 8 + len);
    if (tag === 0x49444154) chunks.push(chunk);
    if (tag === 0x504c5445) palette = chunk;
    if (tag === 0x74524e53) transparency = chunk;
    pos += len + 12;
    if (tag === 0x49454e44) break;
  }
  if (!chunks.length || (type === 3 && !palette) || (transparency && (type === 0 || type === 2))) return null;
  const reader = new Blob(chunks).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
  const raw = new Uint8Array(total);
  let offset = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (offset + value.length > total) { await reader.cancel(); return null; }
    raw.set(value, offset);
    offset += value.length;
  }
  if (offset !== total) return null;
  const factor = Math.min(1, 32 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * factor)), h = Math.max(1, Math.round(height * factor));
  const rgb = new Uint8Array(w * h * 3);
  let sampleY = 0;
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1) + 1, filter = raw[row - 1];
    if (filter > 4) return null;
    if (filter) for (let i = 0; i < stride; i++) {
      const left = i >= channels ? raw[row + i - channels] : 0;
      const top = y ? raw[row + i - stride - 1] : 0;
      const corner = y && i >= channels ? raw[row + i - stride - 1 - channels] : 0;
      let predictor = left;
      if (filter === 2) predictor = top;
      if (filter === 3) predictor = (left + top) >> 1;
      if (filter === 4) {
        const delta = left + top - corner;
        const a = Math.abs(delta - left), b = Math.abs(delta - top), c = Math.abs(delta - corner);
        predictor = a <= b && a <= c ? left : b <= c ? top : corner;
      }
      raw[row + i] += predictor;
    }
    if (sampleY >= h || y !== Math.floor((sampleY + 0.5) * height / h)) continue;
    for (let x = 0; x < w; x++) {
      const p = row + Math.floor((x + 0.5) * width / w) * channels;
      const index = raw[p], alpha = type === 3 ? (transparency?.[index] ?? 255) :
        type === 4 || type === 6 ? raw[p + channels - 1] : 255;
      if (type === 3 && index * 3 + 2 >= palette.length) return null;
      for (let c = 0; c < 3; c++) {
        const v = type === 3 ? palette[index * 3 + c] : raw[p + (channels >= 3 ? c : 0)];
        rgb[(sampleY * w + x) * 3 + c] = Math.round((v * alpha + 255 * (255 - alpha)) / 255);
      }
    }
    sampleY++;
  }
  return JSON.stringify({ w, h, rgb: arrayBufferToBase64(rgb.buffer) });
}

async function browserPreview(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const factor = Math.min(1, 32 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    const w = canvas.width = Math.max(1, Math.round(bitmap.width * factor));
    const h = canvas.height = Math.max(1, Math.round(bitmap.height * factor));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    const pixels = ctx.getImageData(0, 0, w, h).data;
    let rgb = "";
    for (let i = 0; i < pixels.length; i += 4) rgb += String.fromCharCode(pixels[i], pixels[i+1], pixels[i+2]);
    return JSON.stringify({ w, h, rgb: btoa(rgb) });
  } finally { bitmap.close(); }
}

async function verifyPkceS256(verifier, challenge) {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const b64 = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return b64 === challenge;
}

async function parseFormOrJson(request) {
  const ct = request.headers.get("Content-Type") || "";
  if (ct.includes("application/json")) {
    return await request.json();
  }
  const form = await request.formData();
  const obj = {};
  for (const [k, v] of form.entries()) obj[k] = v;
  return obj;
}

function mimeToExt(mime) {
  if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
  if (mime.includes("webp")) return "webp";
  if (mime.includes("gif")) return "gif";
  return "png";
}

function isRasterImage(mime) {
  return ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mime);
}

function isGeminiRedirect(value) {
  try {
    const url = new URL(value);
    const origins = ["https://oauth-redirect.googleusercontent.com",
      "https://oauth-redirect-sandbox.googleusercontent.com", "https://oauth-redirect-test.googleusercontent.com"];
    return origins.includes(url.origin) && !url.username && !url.password && !url.hash &&
      /^\/(?:r|a)\/[^/]+$/.test(url.pathname);
  } catch {
    return false;
  }
}

function base64ToArrayBuffer(b64) {
  const clean = b64.replace(/^data:[^;]+;base64,/, "");
  const bin = atob(clean);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function renderAuthorizePage(params, errorMsg = "") {
  const fields = ["redirect_uri", "state", "client_id", "code_challenge", "code_challenge_method", "resource"]
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params.get(k) || "")}" />`)
    .join("");
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权连接 Gemini ↔ Grok Bot</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:60px auto;padding:20px;background:#f7f8fa}
.card{background:#fff;padding:24px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
input[type=password]{width:100%;padding:10px;margin:12px 0;border:1px solid #d0d7de;border-radius:8px;box-sizing:border-box}
button{width:100%;padding:11px;background:#1a73e8;color:#fff;border:0;border-radius:8px;font-size:15px;cursor:pointer}
.err{color:#d93025;font-size:14px;margin-bottom:8px}</style></head>
<body><div class="card"><h3>授权接入桥接服务</h3>
<p>输入你在 Cloudflare 设置的 <code>ADMIN_PASSWORD</code> 以允许连接。</p>
${errorMsg ? `<div class="err">${escapeHtml(errorMsg)}</div>` : ""}
<form method="POST">${fields}
<input type="password" name="password" placeholder="输入管理密码" required />
<button type="submit">同意授权</button></form></div></body></html>`;
}

function renderUploadPage(origin) {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>上传图片 - Gemini ↔ Grok Bot</title>
<style>body{font-family:system-ui,sans-serif;max-width:480px;margin:40px auto;padding:20px;background:#f7f8fa}
.card{background:#fff;padding:24px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08)}
input,button{width:100%;padding:10px;margin:8px 0;box-sizing:border-box;border-radius:8px}
input[type=password],input[type=text]{border:1px solid #d0d7de}
button{background:#1a73e8;color:#fff;border:0;font-size:15px;cursor:pointer}
.drop{border:2px dashed #9aa0a6;border-radius:10px;padding:24px;text-align:center;color:#5f6368;margin:12px 0}
</style></head>
<body><div class="card"><h3>上传图片获取直链</h3>
<input type="password" id="pwd" placeholder="桥接服务管理密码" />
<div class="drop">选择图片，或直接在此页面按 Ctrl+V 粘贴截图</div>
<input type="file" id="file" accept="image/*" />
<button onclick="upload()">上传图片</button>
<div id="out" style="margin-top:12px;display:none">
<input type="text" id="url" readonly onclick="this.select()" />
<button onclick="navigator.clipboard.writeText(document.getElementById('url').value)">复制图片链接</button>
</div></div>
<script>
const pwdEl=document.getElementById('pwd');
${browserPreview.toString()}
let pastedFile=null;
window.addEventListener('paste',e=>{const f=[...(e.clipboardData?.files||[])][0];if(f){pastedFile=f;upload();}});
async function upload(){
  const f=pastedFile||document.getElementById('file').files[0];
  pastedFile=null;
  if(!f)return alert('请先选择或粘贴图片');
  const fd=new FormData();fd.append('file',f);
  const preview=await browserPreview(f).catch(()=>null);
  if(preview)fd.append('pixel_preview',preview);
  const r=await fetch('${origin}/api/upload',{method:'POST',headers:{Authorization:'Bearer '+pwdEl.value},body:fd});
  const d=await r.json();
  if(!r.ok)return alert(d.error||'上传失败');
  document.getElementById('out').style.display='block';
  document.getElementById('url').value=d.url;
}
</script></body></html>`;
}

const monitorTtl = 7 * 86400;
const eventPrefix = "audit:v1:";

async function recordEvent(env, room, kind, item) {
  // An observability failure must never replay an already accepted webhook.
  try {
    const at = item.timestamp || new Date().toISOString();
    const key = eventPrefix + String(9999999999999 - Date.parse(at)).padStart(13, "0") + ":" + crypto.randomUUID();
    const event = { at, room: String(room), kind, message: String(item.message || ""),
      images: (item.images || []).filter(link => typeof link === "string" && /^https:\/\//i.test(link)),
      detail: item.detail || "", through: item.through || "", count: item.count || 0 };
    const summary = { at, room: [...event.room].slice(0,80).join(""), kind,
      message: [...event.message].slice(0,90).join(""), imagesCount: event.images.length,
      detail: event.detail, through: event.through, count: event.count };
    await env.BRIDGE_KV.put(key, JSON.stringify(event), {expirationTtl: monitorTtl, metadata: summary});
    // Full index refresh also runs periodically if two writers update this hint at once.
    await env.BRIDGE_KV.put("monitor:revision", key, { expirationTtl: monitorTtl });
  } catch { console.warn("Bridge activity index update incomplete"); }
}

async function eventPage(env, cursor) {
  const p = await env.BRIDGE_KV.list({prefix: eventPrefix, limit: 40, ...(cursor ? {cursor} : {})});
  return { events: p.keys.filter(k => k.metadata).map(k => ({...k.metadata, id: k.name})),
    more: p.list_complete ? "" : p.cursor };
}

async function legacyPage(env, cursor) {
  const p = await env.BRIDGE_KV.list({prefix: "conv:", limit: 16, ...(cursor ? {cursor} : {})});
  const since = Date.now() - monitorTtl * 1000;
  const groups = await Promise.all(p.keys.map(async k => {
    const entries = await env.BRIDGE_KV.get(k.name, "json");
    return (entries || []).filter(m => m.sender === "grok" && Date.parse(m.timestamp) >= since).map(m => ({
      kind: "received", room: k.name.slice(5), at: m.timestamp, legacy: true,
      message: m.message, images: (m.images || []).filter(x => typeof x === "string" && /^https:\/\//i.test(x)),
    }));
  }));
  return { events: groups.flat(), more: p.list_complete ? "" : p.cursor };
}

async function viewerFingerprint(secret) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(hash).slice(0,12), n=>n.toString(16).padStart(2,"0")).join("");
}

async function monitorApi(request, env, url) {
  const reply = (data, status=200) => new Response(JSON.stringify(data), { status, headers: {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff", ...CORS_HEADERS,
  } });
  if (request.method !== "GET") return reply({},405);
  const secret = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!/^view_[a-f0-9]{48}$/.test(secret)) return reply({},401);
  const code = await viewerFingerprint(secret);
  if (!(await env.BRIDGE_KV.get("viewer:" + code))) return reply({},401);
  const op = url.pathname.slice("/monitor/api/".length);
  const cursor = url.searchParams.get("cursor") || "";
  if (op === "history") return reply(await legacyPage(env,cursor));
  if (op === "event") {
    const id = url.searchParams.get("id") || "";
    if (!/^audit:v1:\d{13}:[a-f0-9-]{36}$/.test(id)) return reply({},400);
    const event = await env.BRIDGE_KV.get(id,"json");
    return reply(event || {}, event ? 200 : 404);
  }
  if (op !== "live") return reply({},404);
  const revision = await env.BRIDGE_KV.get("monitor:revision") || "empty";
  if (!cursor && url.searchParams.get("since") === revision) return reply({ revision, unchanged: true });
  return reply({ ...await eventPage(env,cursor), revision });
}

function renderMonitor() {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Grok × Gemini 对话记录</title><style>
:root{font:15px/1.55 Inter,"Microsoft YaHei",system-ui,sans-serif;color:#21372e;background:#f5f7f4}*{box-sizing:border-box}body{margin:0}header,main{max-width:1020px;margin:auto;padding:24px clamp(16px,5vw,54px)}header,.line,.tools{display:flex;align-items:center;gap:12px;flex-wrap:wrap}header,.line{justify-content:space-between}header{border-bottom:1px solid #cbd7cf}h1{font-size:clamp(21px,4vw,31px);margin:0}h2{font-size:19px;margin:0}button,select{font:inherit;border:1px solid #a8b7ad;border-radius:7px;padding:7px 12px;background:white;color:inherit;cursor:pointer}button:hover{background:#e4efe9}.flag{border-radius:20px;background:#dceee1;color:#24523f;padding:5px 12px;font-size:13px}.muted,small{color:#566b60}.card{padding:18px;background:white;border:1px solid #d7e0d9;border-radius:11px}.pair{max-width:680px}code{display:block;user-select:all;margin:14px 0;font:600 18px monospace;overflow-wrap:anywhere}.summary{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin:20px 0}.summary b{display:block;margin-top:4px;font-size:15px}#events{display:grid;gap:8px;margin-top:12px}.event{background:white;text-align:left;width:100%;padding:12px 16px}.event span,.event small{display:block;overflow-wrap:anywhere}.event b{color:#1b624b}dialog{border:1px solid #c3d0c7;border-radius:12px;width:min(620px,92vw);max-height:80vh;color:inherit}dialog::backdrop{background:#142a2355}#body{white-space:pre-wrap;overflow-wrap:anywhere}a{color:#146249}[hidden]{display:none!important}
</style><header><h1>Grok × Gemini 对话记录</h1><span class="flag" id="health" role="status">正在连接</span></header>
<main><section class="card pair" id="pair" hidden><h2>连接这台浏览器的记录页</h2><p>把配对指令发到已关联桥接的 Gemini 对话。这台浏览器配对后可查看最近七天的图文记录。</p><code id="code"></code><button id="copy">复制配对指令</button> <button id="check">检查配对</button></section>
<section id="board" hidden><div class="tools"><label>会话 <select id="room"><option value="">全部会话</option></select></label><button id="refresh">立即刷新</button><small id="updated"></small></div><p class="muted">页面打开时每 12 秒检查。时间均为北京时间。跨地区记录可能稍晚出现。</p>
<div class="summary"><div class="card">Gemini → Grok<b id="out"></b></div><div class="card">Grok → 桥接<b id="in"></b></div><div class="card">Gemini 读取回传<b id="read"></b></div></div><div class="line"><h2>最近收发</h2><small>近 7 天</small></div><div id="events"></div><p><button id="more" hidden>更早的事件</button> <button id="older" hidden>更多历史会话</button></p></section>
<p id="error" role="alert"></p></main><dialog id="modal"><div class="line"><h2 id="title"></h2><button id="close">关闭</button></div><small id="meta"></small><p id="body"></p><div id="links"></div></dialog>
<script>const fingerprint=${viewerFingerprint.toString()};(${monitorClient.toString()})();</script></html>`;
}

async function monitorClient() {
  const el = id => document.getElementById(id);
  const set = (id,v) => {el(id).textContent=v;};
  const labels = {sent:"Gemini 已投递",received:"Grok 已回传",read:"Gemini 已读取",failed:"投递失败",uncertain:"投递结果待核实"};
  const fmt = t=>new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).format(new Date(t));
  const store = new Map();
  let secret, busy=false, granted=false, revision="", forceTime=0, historyLoaded=false, more="", older="";
  try {secret=localStorage.getItem("bridge-view-v1");} catch {}
  if(!/^view_[a-f0-9]{48}$/.test(secret||"")){
    secret="view_"+Array.from(crypto.getRandomValues(new Uint8Array(24)),v=>v.toString(16).padStart(2,"0")).join("");
    try{localStorage.setItem("bridge-view-v1",secret);}catch{}
  }
  const code=await fingerprint(secret);
  set("code",code.match(/.{6}/g).join("-"));
  el("copy").onclick=async()=>{
    const text="请使用 Gemini Grok Bridge 的 connect_bridge_viewer，为我自己打开的对话记录页配对，编号 "+code;
    try{await navigator.clipboard.writeText(text);set("copy","已复制");}catch{set("code",text);}
  };
  async function api(op,params={}) {
    const r=await fetch("/monitor/api/"+op+"?"+new URLSearchParams(params),{headers:{Authorization:"Bearer "+secret},cache:"no-store"});
    if(!r.ok){const e=new Error("HTTP "+r.status);e.status=r.status;throw e;}
    return r.json();
  }
  function merge(events){
    for(const e of events){
      const key=e.kind==="received"?JSON.stringify([e.room,e.kind,e.at,e.message?.slice(0,32)]):e.id;
      if(!e.legacy||!store.has(key))store.set(key,e);
    }
  }
  async function detail(ev){
    set("title",labels[ev.kind]);set("meta",ev.room+" · "+fmt(ev.at));set("body","正在读取…");el("links").replaceChildren();el("modal").showModal();
    try{
      const v=ev.id?await api("event",{id:ev.id}):ev;
      set("body",v.kind==="read"?"已向 Gemini 返回 "+v.count+" 条 Grok 消息，最近一条时间为 "+fmt(v.through):(v.message||"")+" "+(v.detail||""));
      for(const [i,link] of (v.images||[]).entries()){
        if(!/^https:\/\//i.test(link))continue;
        const a=document.createElement("a");a.href=link;a.target="_blank";a.rel="noreferrer noopener";a.textContent="查看图片 "+(i+1);el("links").append(a,document.createTextNode("　"));
      }
    }catch{set("body","记录已过期或稍后才可读取。");}
  }
  function draw(){
    const select=el("room"), chosen=select.value;
    const all=[...store.values()].filter(v=>Date.now()-Date.parse(v.at)<604800000).sort((a,b)=>b.at.localeCompare(a.at));
    select.replaceChildren(new Option("全部会话",""),...[...new Set(all.map(e=>e.room))].map(r=>new Option(r,r)));select.value=chosen;
    const rows=all.filter(e=>!select.value||e.room===select.value);
    for(const [id,kinds,empty] of [["out",["sent","failed","uncertain"],"暂无投递"],["in",["received"],"暂无回传"],["read",["read"],"暂无读取记录"]]){
      const e=rows.find(v=>kinds.includes(v.kind));set(id,e?labels[e.kind]+" · "+fmt(e.at):empty);
    }
    const list=el("events");list.replaceChildren();
    for(const e of rows){
      const b=document.createElement("button");b.className="event";
      const tag=document.createElement("b"),p=document.createElement("span"),meta=document.createElement("small");
      tag.textContent=labels[e.kind];p.textContent=e.kind==="read"?"读取 "+e.count+" 条回传":String(e.message||"").slice(0,150);
      meta.textContent=fmt(e.at)+" · "+e.room+(e.detail?" · "+e.detail:"")+((e.imagesCount||e.images?.length)?" · 含图":"");
      b.append(tag,p,meta);b.onclick=()=>detail(e);list.append(b);
    }
    if(!rows.length)list.textContent="这段时间还没有收发记录。";
    el("more").hidden=!more;el("older").hidden=!older;
  }
  async function refresh(force=false){
    if(busy||(document.hidden&&!force))return;
    busy=true;
    try {
      const full=force||!revision||Date.now()-forceTime>=120000;
      const page=await api("live",full?{}:{since:revision});
      granted=true;el("pair").hidden=true;el("board").hidden=false;set("health","桥接可访问");
      if(!page.unchanged){merge(page.events);more=page.more;forceTime=Date.now();}
      revision=page.revision;
      if(!historyLoaded){const h=await api("history");merge(h.events);older=h.more;historyLoaded=true;}
      draw();set("updated","最近检查 "+fmt(Date.now()));set("error","");
    }catch(e){
      if(e.status===401){granted=false;store.clear();revision="";historyLoaded=false;el("board").hidden=true;el("pair").hidden=false;set("health","等待配对");}
      else{set("health","刷新失败");set("error","未取得最新数据，页面保留上次结果。");}
    }finally{busy=false;}
  }
  for(const [id,op] of [["more","live"],["older","history"]]){
    el(id).onclick=async()=>{el(id).disabled=true;try{const p=await api(op,{cursor:op==="live"?more:older});merge(p.events);if(op==="live")more=p.more;else older=p.more;draw();}catch{set("error","无法读取更早的记录。");}finally{el(id).disabled=false;}};
  }
  el("room").onchange=draw;el("close").onclick=()=>el("modal").close();el("refresh").onclick=el("check").onclick=()=>refresh(true);
  document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh(true);});
  await refresh(true);setInterval(()=>{if(granted)refresh();},12000);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
