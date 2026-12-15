const GEMINI = "https://gemini.google.com/app";
const local = chrome.storage.local;
const LIMIT = 16 * 1024 * 1024;
let running = false;
let identityPromise;

function identity() {
  if (!identityPromise) {
    identityPromise = (async () => {
      const { secret } = await local.get("secret");
      if (secret) return secret;
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const key = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
      await local.set({ secret: key });
      return key;
    })();
  }
  return identityPromise;
}

function normalizeBridgeUrl(raw) {
  const value = String(raw || "").trim().replace(/\/+$/, "");
  if (!value) return "";
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw Error("Bridge URL 格式无效，请输入完整的 https:// 地址");
  }
  if (parsed.protocol !== "https:") {
    throw Error("Bridge URL 必须使用 https:// 协议");
  }
  return parsed.origin;
}

async function getBridgeUrl() {
  const { bridgeUrl } = await local.get("bridgeUrl");
  if (!bridgeUrl) throw Error("请先填写并保存 Cloudflare Worker 地址");
  return bridgeUrl;
}

async function bridge(path, body) {
  const base = await getBridgeUrl();
  return fetch(base + path, {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    headers: {
      Authorization: "Bearer " + await identity(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function report(job, state, detail = "") {
  const response = await bridge("/image-receiver/report", {
    exchange_id: job.id,
    state,
    detail,
  });
  if (!response.ok) throw Error("桥接状态写入失败（" + response.status + "）");
}

async function tick() {
  if (running) return;
  running = true;
  try {
    const { enabled, active, lastJob, bridgeUrl } = await local.get([
      "enabled",
      "active",
      "lastJob",
      "bridgeUrl",
    ]);
    if (!enabled || !bridgeUrl) return;
    if (active) {
      await advance(active, bridgeUrl);
      return;
    }
    const response = await bridge("/image-receiver/next", {});
    if (response.status === 401) {
      await local.set({ status: "等待配对。请把配对口令发至 Grok Bot。" });
      return;
    }
    if (!response.ok) throw Error("桥接响应 " + response.status);
    const { job } = await response.json();
    if (!job || lastJob === job.id) {
      const { status } = await local.get("status");
      if (
        !status ||
        status.startsWith("等待配对") ||
        status.startsWith("正在连接") ||
        status.startsWith("正在等待重连")
      ) {
        await local.set({ status: "已连接，正在等待新的生图口令。" });
      }
      return;
    }
    const tab = await chrome.tabs.create({ url: GEMINI, active: false });
    const work = { ...job, tabId: tab.id, started: Date.now(), phase: "opening" };
    await local.set({ active: work, status: "已接单 " + job.id + "，正在打开 Gemini。" });
    await report(job, "started");
  } catch (error) {
    await local.set({ status: "正在等待重连：" + String(error.message).slice(0, 130) });
  } finally {
    running = false;
  }
}

async function fail(work, reason) {
  await local.set({ active: { ...work, phase: "failed", reason }, status: reason });
  await report(work, "failed", reason);
  await local.set({
    active: null,
    lastJob: work.id,
    status: "需要检查：" + reason + "。已保留工作标签页。",
  });
}

async function advance(work, bridgeOrigin) {
  if (work.phase === "failed") {
    await fail(work, work.reason);
    return;
  }
  if (Date.now() - work.started > 12 * 60 * 1000) {
    await fail(work, "等待 Gemini 成图超时");
    return;
  }
  let tab;
  try {
    tab = await chrome.tabs.get(work.tabId);
  } catch {
    await fail(work, "接单标签页已关闭");
    return;
  }
  if (!tab.url?.startsWith("https://gemini.google.com/") || tab.status !== "complete") return;

  let frame;
  try {
    const [entry] = await chrome.scripting.executeScript({
      target: { tabId: work.tabId },
      files: ["gemini.js"],
    });
    if (!entry) return;
    [frame] = await chrome.scripting.executeScript({
      target: { tabId: work.tabId },
      func: async input => globalThis.geminiBridgePage(input),
      args: [
        {
          id: work.id,
          prompt: work.prompt,
          phase: work.phase,
          images: work.images,
          bridgeOrigin,
        },
      ],
    });
  } catch (error) {
    await local.set({ status: "等待接单页可用：" + String(error.message).slice(0, 100) });
    return;
  }

  const answer = frame?.result;
  if (!answer) return;
  if (answer.error) {
    await fail(work, answer.error);
    return;
  }
  if (answer.submitted) {
    await local.set({
      active: { ...work, phase: "submitted" },
      status: "Gemini 已收到提示，正在生成 " + work.id,
    });
    return;
  }
  if (!answer.url && !answer.base64) return;

  let blob;
  if (answer.base64) {
    const bytes = Uint8Array.from(atob(answer.base64), c => c.charCodeAt(0));
    blob = new Blob([bytes], { type: answer.type });
  } else {
    const url = new URL(answer.url);
    if (
      url.protocol !== "https:" ||
      (!url.hostname.endsWith(".googleusercontent.com") && url.origin !== "https://gemini.google.com")
    ) {
      await fail(work, "成图地址不是已授权的 Google 图片域名");
      return;
    }
    const original = await fetch(url.href, {
      credentials: "include",
      redirect: "error",
      cache: "no-store",
    });
    if (!original.ok) throw Error("读取网页成图失败（" + original.status + "）");
    blob = await original.blob();
  }

  if (blob.size > LIMIT || !["image/jpeg", "image/png", "image/webp"].includes(blob.type.split(";")[0])) {
    await fail(work, "成图超过 16 MiB 或格式不受支持");
    return;
  }

  const res = await fetch(bridgeOrigin + "/image-jobs/" + work.id + "/result", {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": blob.type.split(";")[0],
      Authorization: "Bearer " + work.result_token,
    },
    body: blob,
  });
  if (!res.ok) {
    if (res.status >= 500) throw Error("回图服务暂未接受，稍后重试");
    await fail(work, "回图接口返回 " + res.status);
    return;
  }
  const receipt = await res.json();
  if (receipt.state !== "webhook_accepted") throw Error("未收到回图回执");
  await local.set({ active: null, lastJob: work.id, status: "成图已回传至 Grok Bot：" + work.id });
  // Leave the original Gemini result tab open for inspection.
}

async function schedule() {
  const { enabled, bridgeUrl } = await local.get(["enabled", "bridgeUrl"]);
  if (enabled && bridgeUrl && !(await chrome.alarms.get("receive"))) {
    await chrome.alarms.create("receive", { periodInMinutes: 0.5 });
  }
}

chrome.alarms.onAlarm.addListener(a => {
  if (a.name === "receive") tick();
});

chrome.tabs.onUpdated.addListener((id, info) => {
  if (info.status === "complete") {
    local.get(["enabled", "active"]).then(s => {
      if (s.enabled && s.active?.tabId === id) tick();
    });
  }
});

chrome.runtime.onStartup.addListener(schedule);
chrome.runtime.onInstalled.addListener(schedule);

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.tab || sender.id !== chrome.runtime.id) return;
  (async () => {
    if (msg.action === "setBridgeUrl") {
      const normalized = normalizeBridgeUrl(msg.bridgeUrl);
      await local.set({
        bridgeUrl: normalized,
        status: normalized ? "Bridge URL 已保存：" + normalized : "请先配置 Bridge URL",
      });
    }
    if (msg.action === "start") {
      await getBridgeUrl();
      await local.set({ enabled: true, status: "正在连接桥接…" });
      await schedule();
      tick();
    }
    if (msg.action === "stop") {
      await local.set({ enabled: false, status: "已暂停接单" });
      await chrome.alarms.clear("receive");
    }
    if (msg.action === "unpair") {
      const response = await bridge("/image-receiver/unpair", {});
      if (!response.ok && response.status !== 401) throw Error("解除绑定失败，请重试");
      await chrome.alarms.clear("receive");
      await local.set({ enabled: false, status: "已解除本机绑定" });
    }
    const s = await local.get(["enabled", "status", "bridgeUrl"]);
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(await identity()));
    const code = Array.from(new Uint8Array(hash).slice(0, 12), b => b.toString(16).padStart(2, "0")).join("");
    reply({
      code,
      status: s.status || (s.bridgeUrl ? "尚未开始接单" : "请先填写 Cloudflare Worker 地址"),
      enabled: !!s.enabled,
      bridgeUrl: s.bridgeUrl || "",
    });
  })().catch(e =>
    local.get(["enabled", "bridgeUrl"]).then(s =>
      reply({ status: String(e.message), code: "", enabled: !!s.enabled, bridgeUrl: s.bridgeUrl || "" })
    )
  );
  return true;
});
