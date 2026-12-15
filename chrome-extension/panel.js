const $ = id => document.getElementById(id);

async function refresh() {
  const state = await chrome.runtime.sendMessage({ action: "state" });
  $("code").textContent = state.code || "";
  $("status").textContent = state.status || "";
  if (document.activeElement !== $("bridgeUrl") && state.bridgeUrl !== undefined) {
    $("bridgeUrl").value = state.bridgeUrl;
  }
  $("start").disabled = state.enabled || !state.bridgeUrl;
  $("stop").disabled = !state.enabled;
  $("unpair").disabled = !state.bridgeUrl;
}

$("saveUrl").onclick = async () => {
  const url = $("bridgeUrl").value.trim().replace(/\/+$/, "");
  await chrome.runtime.sendMessage({ action: "setBridgeUrl", bridgeUrl: url });
  await refresh();
};

$("copy").onclick = async () => {
  const text =
    "请用现有「Gemini 双向互通」的 pair_image_receiver 绑定我的生图接单电脑，pairing_code 填 " +
    $("code").textContent +
    "。以后将生图返回原私聊。";
  await navigator.clipboard.writeText(text);
  $("copy").textContent = "已复制";
  setTimeout(() => { $("copy").textContent = "复制配对口令"; }, 1800);
};

for (const action of ["start", "stop", "unpair"]) {
  $(action).onclick = async () => {
    await chrome.runtime.sendMessage({ action });
    await refresh();
  };
}

refresh();
setInterval(refresh, 2500);
