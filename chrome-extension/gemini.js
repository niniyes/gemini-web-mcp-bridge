// Installed only into the dedicated tab created for one job.
globalThis.geminiBridgePage = async function(input) {
  const shown = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  const name = el => [el.getAttribute("aria-label"), el.getAttribute("title"), el.innerText].filter(Boolean).join(" ").trim();
  const questions = () => [...document.querySelectorAll("user-query,[data-message-author-role='user']")];
  const matches = el => el.innerText.includes(input.id);
  const sent = questions().filter(matches);

  if (sent.length) {
    const all = questions();
    if (all.length !== 1 || all.at(-1) !== sent.at(-1)) {
      return { error: "接单页出现其他对话，已停止以免回错图片" };
    }
    const answer = [...document.querySelectorAll("model-response,[data-message-author-role='assistant']")].find(el =>
      sent[0].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING
    );
    if (!answer) return input.phase === "opening" ? { submitted: true } : {};
    const pic = [...answer.querySelectorAll("img")].find(img => {
      if (!shown(img) || !img.complete || Math.min(img.naturalWidth, img.naturalHeight) < 256) return false;
      return (
        !!img.closest("generated-image,generated-image-block,single-image,image-generation,[data-test-id*='generated-image']") ||
        /生成的图片|生成的图像|generated image|image generated|Gemini_Generated_Image/i.test([img.alt, img.className].join(" "))
      );
    });
    if (!pic) return input.phase === "opening" ? { submitted: true } : {};
    const link = pic.closest("a[download]");
    const src = link?.href || pic.currentSrc || pic.src;
    if (/^https:\/\//i.test(src)) return { url: src };
    if (!src.startsWith("blob:" + location.origin + "/") && !/^data:image\/(png|jpeg|webp);base64,/i.test(src)) {
      return { error: "网页未提供可读取的成图文件" };
    }
    const blob = await (await fetch(src)).blob();
    if (blob.size > 16 * 1024 * 1024) return { error: "成图超过 16 MiB" };
    const encoded = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
    return { base64: encoded.split(",")[1], type: blob.type };
  }

  if (input.phase === "submitted" || sessionStorage.getItem("grokImageSent") === input.id) return {};
  if (!/^\/(?:u\/\d+\/)?app\/?$/.test(location.pathname) || questions().length) {
    return { error: "接单页不是空白的新对话" };
  }

  const box = [...document.querySelectorAll("rich-textarea [contenteditable=true],main [contenteditable=true][role=textbox],.ql-editor[contenteditable=true],textarea[aria-label]")]
    .find(shown);
  if (!box) return {};

  const raw = input.prompt
    .replace(/^\s*(?:请\s*)?(?:发给|交给|让)\s*gemini\s*(?:帮我)?(?:生图|生成图片|画图)\s*[:：，,]?\s*/i, "")
    .trim();
  const marker = "任务编号 " + input.id + "（只供核对，请勿写入图片）";
  const prompt = marker + "\n请用 Gemini 自带的图片生成功能实际生成一张图片。\n" + raw;

  if (input.images.length && sessionStorage.getItem("grokImageAttached") !== input.id) {
    const allowedPrefix = String(input.bridgeOrigin || "").replace(/\/+$/, "") + "/images/";
    const isValidBridgeImage = url => {
      if (!allowedPrefix.startsWith("https://") || !url.startsWith(allowedPrefix)) return false;
      const filename = url.slice(allowedPrefix.length);
      return /^[a-f0-9]{32}\.(png|jpg|webp|gif)$/i.test(filename);
    };
    if (input.images.some(url => !isValidBridgeImage(url))) {
      return { error: "参考图需要使用当前桥接上传页的图片链接，已停止本次生图" };
    }
    if (input.images.length > 10) return { error: "一次最多支持十张参考图" };
    const dt = new DataTransfer();
    for (const url of input.images) {
      const response = await fetch(url, { credentials: "omit", redirect: "error" });
      if (!response.ok) return { error: "参考图已过期或暂时不能读取" };
      const file = await response.blob();
      if (file.size > 16 * 1024 * 1024 || !/^image\/(jpeg|png|webp|gif)$/.test(file.type)) {
        return { error: "参考图格式或大小不受支持" };
      }
      dt.items.add(new File([file], url.split("/").pop(), { type: file.type }));
    }
    box.focus();
    box.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true, composed: true }));
    sessionStorage.setItem("grokImageAttached", input.id);
    return {};
  }

  if (input.images.length) {
    const composer = box.closest("input-area-v2,input-area,fieldset,form") || box.parentElement?.parentElement?.parentElement;
    const thumbs = composer?.querySelectorAll("file-preview,upload-attachment, [data-test-id*='attachment-preview'],button[aria-label*='移除'],button[aria-label*='Remove file']") || [];
    if (thumbs.length < input.images.length) {
      return { error: "Gemini 没有确认全部参考图已附上，已停止发送" };
    }
  }

  const current = (box.innerText || box.value || "").trim();
  if (current && !current.includes(input.id)) return { error: "接单输入框已有其他草稿" };
  if (!current) {
    box.focus();
    if (box instanceof HTMLTextAreaElement) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, prompt);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      if (!document.execCommand("insertText", false, prompt)) {
        box.textContent = prompt;
        box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: prompt }));
      }
    }
    await new Promise(resolve => setTimeout(resolve, 350));
  }

  const button = [...document.querySelectorAll("button")].find(
    el =>
      shown(el) &&
      !el.disabled &&
      el.getAttribute("aria-disabled") !== "true" &&
      /^(?:发送(?:消息|提示)?|提交|Send(?: message| prompt)?|Submit)(?:\s|$)/i.test(name(el))
  );
  if (!button) return {};
  sessionStorage.setItem("grokImageSent", input.id);
  button.click();
  return { submitted: true };
};
