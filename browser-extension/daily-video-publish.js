(() => {
  const ENDPOINT = "http://127.0.0.1:8774/api/daily-video-publish/transport";
  const OTHER_EXT = /chrome-extension:\/\/ URL of different extension/i;
  const attached = new Set();

  if (typeof chrome !== "undefined" && chrome.debugger?.onDetach) {
    chrome.debugger.onDetach.addListener(({ tabId }) => attached.delete(tabId));
  }
  if (typeof chrome !== "undefined" && chrome.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => attached.delete(tabId));
  }

  let activeJobCancelError = null;
  const cancellationWaiters = new Set();
  const sleep = (ms) => new Promise((resolve, reject) => {
    if (activeJobCancelError) {
      reject(activeJobCancelError);
      return;
    }
    let settled = false;
    let timer;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cancellationWaiters.delete(cancel);
      fn(value);
    };
    const cancel = () => finish(reject, activeJobCancelError);
    timer = setTimeout(() => finish(resolve), ms);
    cancellationWaiters.add(cancel);
    if (settled) cancellationWaiters.delete(cancel);
  });

  function signalJobCancellation(err) {
    activeJobCancelError = err;
    for (const cancel of [...cancellationWaiters]) cancel();
    cancellationWaiters.clear();
  }

  function parseSchedule(raw) {
    if (!raw || typeof raw !== "string") return null;
    const m = raw.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), hh = Number(m[4]), mm = Number(m[5]);
    const p2 = (n) => String(n).padStart(2, "0");
    return {
      y, m: mo, d, hh, mm,
      hm: `${p2(hh)}:${p2(mm)}`,
      text: `${y}-${p2(mo)}-${p2(d)} ${p2(hh)}:${p2(mm)}`,
    };
  }

  function normalizePlatformPayload(platform, raw) {
    const p = raw && typeof raw === "object" ? { ...raw } : {};
    const covers = p.covers && typeof p.covers === "object" ? p.covers : {};
    const replyChain = Array.isArray(p.reply_chain)
      ? p.reply_chain
          .filter((seg) => seg && typeof seg === "object")
          .map((seg, idx) => ({
            segment_index: Number.isSafeInteger(seg.segment_index) ? seg.segment_index : idx + 1,
            thread_segment: Number.isSafeInteger(seg.thread_segment) ? seg.thread_segment : idx + 2,
            text: typeof seg.text === "string" ? seg.text : "",
            images: Array.isArray(seg.images)
              ? seg.images.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim())
              : [],
          }))
      : [];
    return {
      ...p,
      platform,
      video: typeof p.video === "string" ? p.video : "",
      covers,
      tags: Array.isArray(p.tags) ? p.tags.filter(Boolean).map((s) => String(s).trim()) : [],
      topics: Array.isArray(p.topics)
        ? p.topics.filter(Boolean).map((s) => String(s).trim().replace(/^#+/, ""))
        : [],
      mode: typeof p.mode === "string" ? p.mode : "",
      parent_url: typeof p.parent_url === "string" ? p.parent_url.trim() : "",
      parent_post_id: typeof p.parent_post_id === "string" ? p.parent_post_id.trim() : "",
      reply_mode: p.reply_mode === "parent" ? "parent" : "chain",
      reply_chain: replyChain,
      cleanup_posts: p.cleanup_posts && typeof p.cleanup_posts === "object" ? p.cleanup_posts : null,
    };
  }

  function parseXStatusUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (/^[1-9]\d{9,21}$/.test(trimmed)) {
      return { postId: trimmed, url: `https://x.com/i/status/${trimmed}` };
    }
    const clean = trimmed.split(/[?#]/)[0].replace(/\/+$/, "");
    const m = clean.match(/^https?:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,32})\/status\/([1-9]\d{9,21})(?:\/.*)?$/i);
    if (!m) return null;
    return { postId: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` };
  }

  function extractXHandle(raw) {
    if (!raw || typeof raw !== "string") return null;
    const clean = raw.trim().split(/[?#]/)[0].replace(/\/+$/, "");
    const m = clean.match(/^https?:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,32})\/status\/[1-9]\d{9,21}(?:\/.*)?$/i);
    if (!m || m[1].toLowerCase() === "i") return null;
    return m[1].toLowerCase();
  }

  async function removeForeignFrames(tabId) {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      func: (selfId) => {
        const foreign = (f) => f.src && f.src.startsWith("chrome-extension://") && !f.src.includes(selfId);
        document.querySelectorAll("iframe").forEach((f) => { if (foreign(f)) f.remove(); });
        document.querySelectorAll("*").forEach((e) => {
          if (e.shadowRoot && [...e.shadowRoot.querySelectorAll("iframe")].some(foreign)) e.remove();
        });
      },
      args: [chrome.runtime.id],
    });
  }

  async function attach(tabId) {
    if (attached.has(tabId)) return;
    try { await chrome.debugger.attach({ tabId }, "1.3"); }
    catch (e) { if (!/already attached/i.test(String(e?.message || e))) throw e; }
    attached.add(tabId);
    await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
  }

  async function detach(tabId) {
    if (!attached.has(tabId)) return;
    attached.delete(tabId);
    try { await chrome.debugger.detach({ tabId }); } catch {}
  }

  async function send(tabId, method, params = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        await attach(tabId);
        return await chrome.debugger.sendCommand({ tabId }, method, params);
      } catch (e) {
        if (attempt || !OTHER_EXT.test(String(e?.message || e))) throw e;
        await detach(tabId);
        await removeForeignFrames(tabId);
        await sleep(500);
      }
    }
  }

  async function evaluate(tabId, expression) {
    const r = await send(tabId, "Runtime.evaluate", {
      expression, returnByValue: true, awaitPromise: true, userGesture: true,
    });
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || "cdp_eval_error");
    }
    return r.result?.value;
  }

  const errorText = (err) => String(err?.message || err || "");
  const isTabGoneError = (err) => /no tab with (?:the )?(?:given )?id|tab was closed|target closed|detached while handling command|cannot access.*tab/i.test(errorText(err));
  const isIntentConflictError = (err) => /已记录提交意图|结果未知|禁止重复提交|intent_id 不匹配/.test(errorText(err));
  const isJobCanceledError = (err) => {
    if (isIntentConflictError(err)) return false;
    return err?.code === "job_canceled" || err?.status === 409 || /dvp_http_409|租约无效|任务已取消|任务已不在执行中/.test(errorText(err));
  };

  function tabClosedError(cause) {
    const err = new Error("受管 Chrome 标签页/窗口已关闭，任务中止");
    err.code = "tab_closed";
    err.cause = cause;
    return err;
  }

  function jobCanceledError(cause) {
    const err = new Error("发布任务已在工作台取消或租约失效，扩展立即停止");
    err.code = "job_canceled";
    err.cause = cause;
    return err;
  }

  function readableFailure(err) {
    if (err?.code === "tab_closed" || isTabGoneError(err)) return "受管 Chrome 标签页/窗口已关闭，任务中止";
    return errorText(err);
  }

  async function assertTabOpen(tabId) {
    if (typeof chrome === "undefined" || !chrome.tabs?.get) return;
    try {
      await chrome.tabs.get(tabId);
    } catch (err) {
      throw tabClosedError(err);
    }
  }

  async function activatePublishTab(tabId, phase) {
    const out = { phase, ok: false, errors: [] };
    if (typeof chrome === "undefined" || !chrome.tabs?.get) {
      out.errors.push("chrome_tabs_unavailable");
      return out;
    }
    const readTab = async () => chrome.tabs.get(tabId).catch((err) => {
      out.errors.push(`tabs_get:${errorText(err).slice(0, 100)}`);
      return null;
    });
    const readWindow = async (windowId) => {
      if (!chrome.windows?.get || !Number.isSafeInteger(windowId)) return null;
      return chrome.windows.get(windowId).catch((err) => {
        out.errors.push(`windows_get:${errorText(err).slice(0, 100)}`);
        return null;
      });
    };
    const beforeTab = await readTab();
    if (!beforeTab) return out;
    out.tab_active_before = beforeTab.active ?? null;
    out.window_id = beforeTab.windowId ?? null;
    const beforeWin = await readWindow(beforeTab.windowId);
    out.window_focused_before = beforeWin?.focused ?? null;
    out.window_state_before = beforeWin?.state ?? null;

    if (beforeTab.active !== true && chrome.tabs?.update) {
      const updated = await chrome.tabs.update(tabId, { active: true }).catch((err) => {
        out.errors.push(`tabs_update:${errorText(err).slice(0, 100)}`);
        return null;
      });
      out.tab_update_ok = updated != null;
    }
    if (beforeWin && beforeWin.focused !== true && chrome.windows?.update) {
      const updated = await chrome.windows.update(beforeWin.id, { focused: true }).catch((err) => {
        out.errors.push(`windows_update:${errorText(err).slice(0, 100)}`);
        return null;
      });
      out.window_update_ok = updated != null;
    }

    const afterTab = await readTab();
    const afterWin = afterTab ? await readWindow(afterTab.windowId) : null;
    out.tab_active_after = afterTab?.active ?? null;
    out.window_focused_after = afterWin?.focused ?? null;
    out.window_state_after = afterWin?.state ?? null;
    if (afterTab?.active === true) {
      out.visibility_state = await evaluate(tabId, `document.visibilityState || null`).catch(() => null);
    }
    const windowVerified = !chrome.windows?.get || afterWin?.focused === true;
    const visibilityVerified = out.visibility_state !== "hidden" && out.visibility_state !== "prerender";
    out.ok = afterTab?.active === true && windowVerified && visibilityVerified;
    if (!out.ok && out.errors.length === 0) out.errors.push("activation_unverified");
    return out;
  }

  async function waitFor(tabId, expression, timeoutMs = 20000, intervalMs = 500) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await assertTabOpen(tabId);
      try {
        const v = await evaluate(tabId, expression);
        if (v) return v;
      } catch (err) {
        if (isTabGoneError(err)) throw tabClosedError(err);
      }
      await sleep(intervalMs);
    }
    return null;
  }

  async function setFiles(tabId, expr, files) {
    const r = await send(tabId, "Runtime.evaluate", { expression: expr });
    if (!r.result || !r.result.objectId) throw new Error("找不到文件上传框");
    await send(tabId, "DOM.setFileInputFiles", { objectId: r.result.objectId, files });
  }

  const insertText = (tabId, text) => send(tabId, "Input.insertText", { text });

  const KEYS = { Enter: 13, Escape: 27 };
  async function pressKey(tabId, key = "Enter") {
    const base = { key, code: key, windowsVirtualKeyCode: KEYS[key], nativeVirtualKeyCode: KEYS[key] };
    const text = key === "Enter" ? { text: "\r" } : {};
    await send(tabId, "Input.dispatchKeyEvent", { type: "rawKeyDown", ...base, ...text });
    if (key === "Enter") await send(tabId, "Input.dispatchKeyEvent", { type: "char", ...base, text: "\r" });
    await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  async function typeLines(tabId, text) {
    const lines = String(text || "").split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]) await insertText(tabId, lines[i]);
      if (i < lines.length - 1) await pressKey(tabId, "Enter");
      await sleep(40);
    }
  }

  async function rectOf(tabId, expr) {
    return evaluate(tabId, `(()=>{const e=${expr}; if(!e) return null; e.scrollIntoView({block:'center'});
      const r=e.getBoundingClientRect(); return {x:r.x+r.width/2, y:r.y+r.height/2}})()`);
  }

  async function click(tabId, expr) {
    const r = await rectOf(tabId, expr);
    if (!r) return false;
    await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y, button: "none" });
    await send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: r.x, y: r.y, button: "left", clickCount: 1 });
    await send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x: r.x, y: r.y, button: "left", clickCount: 1 });
    return true;
  }

  async function clickTargetSnapshot(tabId, expr) {
    return evaluate(tabId, `(()=>{const e=${expr}; if(!e) return null; e.scrollIntoView({block:'center'});
      const r=e.getBoundingClientRect();
      const x=r.x+r.width/2, y=r.y+r.height/2;
      let hit=null, probeInfo=null;
      if (typeof document.elementFromPoint==='function') {
        const probe=document.elementFromPoint(x,y);
        hit=!!probe&&(probe===e||(typeof e.contains==='function'&&e.contains(probe)));
        probeInfo=probe?{
          tag:String(probe.tagName||'').toLowerCase()||null,
          testid:probe.getAttribute?.('data-testid')||null,
          label:String(probe.innerText||probe.getAttribute?.('aria-label')||'').trim().slice(0,80)||null,
        }:null;
      }
      return {
        x,y,width:r.width,height:r.height,hit,probe:probeInfo,
        visible:!!(r.width&&r.height&&e.getClientRects().length),
        visibility_state:document.visibilityState||null,
        label:String(e.innerText||e.getAttribute?.('aria-label')||'').trim().slice(0,80)||null,
      }})()`);
  }

  const clickPointStable = (a, b) => a && b
    && Number.isFinite(a.x) && Number.isFinite(a.y)
    && Number.isFinite(b.x) && Number.isFinite(b.y)
    && Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5;

  async function clickVerified(tabId, expr, { attempts = 3, intervalMs = 130, releaseDelayMs = 60 } = {}) {
    const readings = [];
    for (let i = 0; i < attempts; i++) {
      try {
        readings.push(await clickTargetSnapshot(tabId, expr));
      } catch (err) {
        readings.push({ error: errorText(err).slice(0, 160) });
      }
      if (i + 1 < attempts) await sleep(intervalMs);
    }
    const target = readings.at(-1) || null;
    const previous = readings.length > 1 ? readings.at(-2) : null;
    const base = { readings: readings.slice(-attempts) };
    if (!target || target.error) return { ...base, dispatched: false, reason: "target_missing", target };
    if (target.visible !== true) return { ...base, dispatched: false, reason: "target_not_visible", target };
    if (target.visibility_state && target.visibility_state !== "visible") {
      return { ...base, dispatched: false, reason: "document_not_visible", target };
    }
    if (target.hit !== true) return { ...base, dispatched: false, reason: "hit_miss", target };
    if (!clickPointStable(previous, target)) return { ...base, dispatched: false, reason: "target_unstable", target };
    const { x, y } = target;
    await send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await send(tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sleep(releaseDelayMs);
    await send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    return { ...base, dispatched: true, reason: "dispatched", target };
  }

  function compactClickResult(result) {
    const point = (t) => t ? {
      x: t.x ?? null,
      y: t.y ?? null,
      width: t.width ?? null,
      height: t.height ?? null,
      hit: t.hit ?? null,
      visible: t.visible ?? null,
      visibility_state: t.visibility_state ?? null,
      label: t.label ?? null,
      probe: t.probe ?? null,
      error: t.error ?? null,
    } : null;
    return {
      dispatched: Boolean(result?.dispatched),
      reason: result?.reason || null,
      target: point(result?.target),
      readings: Array.isArray(result?.readings) ? result.readings.map(point) : [],
    };
  }

  const byText = (text, root = "document.body") => `(()=>{const w=document.createTreeWalker(${root},NodeFilter.SHOW_TEXT);let n;const h=[];
    while((n=w.nextNode())) if(n.nodeValue.trim()===${JSON.stringify(text)}) h.push(n.parentElement);
    return h.filter(e=>e.getClientRects().length).at(-1)||null})()`;

  const setValue = (tabId, expr, value) => evaluate(tabId, `(()=>{const el=${expr}; if(!el) return null;
    Object.getOwnPropertyDescriptor(el.constructor.prototype,'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return el.value})()`);

  const focusEnd = (tabId, expr) => evaluate(tabId, `(()=>{const e=${expr}; if(!e) return false; e.focus();
    const s=getSelection(); s.selectAllChildren(e); s.collapseToEnd(); return true})()`);

  const focusSelectAll = (tabId, expr) => evaluate(tabId, `(()=>{const e=${expr}; if(!e) return false; e.focus();
    const s=getSelection(); s.selectAllChildren(e); return true})()`);

  const fire = (tabId, expr) => evaluate(tabId, `(()=>{const e=${expr}; if(!e) return false;
    for (const t of ['pointerdown','mousedown','pointerup','mouseup','click']) e.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window}));
    return true})()`);

  async function waitUpload(tabId, expr, progress, maxMs = 15 * 60 * 1000) {
    const start = Date.now();
    let lastPing = 0;
    while (Date.now() - start < maxMs) {
      await assertTabOpen(tabId);
      try {
        if (await evaluate(tabId, expr)) return true;
      } catch (err) {
        if (isTabGoneError(err)) throw tabClosedError(err);
      }
      if (Date.now() - lastPing > 5000) {
        lastPing = Date.now();
        try {
          await progress("uploading", `视频上传中（已耗时 ${Math.round((Date.now() - start) / 1000)}s）`);
        } catch (err) {
          if (isJobCanceledError(err)) throw jobCanceledError(err);
          throw err;
        }
      }
      await sleep(2500);
    }
    return false;
  }

  // ==================== 1. B站 (Bilibili) ====================
  const BILI_TITLE = `document.querySelector('input[placeholder="请输入稿件标题"]')`;
  const BILI_VIDEO = `document.querySelector('.bcc-upload-wrapper input[type=file]')`;
  const BILI_TAG_INPUT = `document.querySelector('input[placeholder="按回车键Enter创建标签"]')`;
  const BILI_TAGS = `[...document.querySelectorAll('.tag-pre-wrp .label-item-v2-content')].map(e=>e.innerText.trim())`;
  const BILI_PANEL = ".cover-editor-panel";

  async function biliSetCovers(T, main, wide) {
    const editorOpen = `!!document.querySelector('${BILI_PANEL}')?.getClientRects().length`;
    const imageInput = `document.querySelector('${BILI_PANEL} .cover-upload input[type=file]')`;
    const slots = `${BILI_PANEL} .cover-editor-panel-canvas`;
    const checkbox = `document.querySelector('${slots} > .active .operation .sync input[type=checkbox]')`;
    const mainReady = `!!document.querySelector('.cover-module-main') && !document.querySelector('.cover-module-main .cover-empty')?.getClientRects().length`;
    const preview = (ratio) => `(()=>{const src=document.querySelector('${slots} > .active .editor_${ratio} .lower-canvas');
      if(!src?.width) return null;const c=document.createElement('canvas');c.width=32;c.height=18;
      c.getContext('2d').drawImage(src,0,0,32,18);return c.toDataURL()})()`;

    if (!await evaluate(T, editorOpen)) {
      await click(T, `document.querySelector('.cover-module-main .cover-empty, .cover-module-main .cover-slot')`);
    }
    if (!await waitFor(T, `${editorOpen} && !!${imageInput}`, 15000)) throw new Error("B站封面编辑器未打开");

    const fillSlot = async (ratio, file, sync) => {
      const slot = `document.querySelector('.editor_${ratio}')?.parentElement`;
      const active = `!!(${slot})?.classList.contains('active')`;
      const name = ratio.replace("_", ":");
      if (!await evaluate(T, active)) {
        const label = `(()=>{const el=(${slot})?.querySelector('.cover-editor-panel-canvas-title > span.text');
          return el && el.textContent.includes(${JSON.stringify(name)}) ? el : null})()`;
        if (!await waitFor(T, `!!(${label})`, 4000) || !await click(T, label) || !await waitFor(T, active, 4000)) {
          throw new Error(`B站未能切到 ${name} 封面槽`);
        }
      }
      if (!await waitFor(T, `!!${checkbox}`, 4000)) throw new Error("B站未找到封面同步开关");
      if (await evaluate(T, `${checkbox}.checked`) !== sync) {
        await click(T, `${checkbox}.closest('label.sync-checkbox')`);
        await waitFor(T, `${checkbox}.checked === ${sync}`, 3000);
      }
      const before = await evaluate(T, preview(ratio));
      await setFiles(T, imageInput, [file]);
      if (!await waitFor(T, `(()=>{const p=${preview(ratio)};return p && p!==${JSON.stringify(before)}})()`, 20000)) {
        throw new Error(`B站 ${name} 封面预览未更新`);
      }
    };

    if (main) await fillSlot("4_3", main, !wide);
    if (wide) await fillSlot("16_9", wide, false);
    const doneBtn = `(()=>{const p=document.querySelector('${BILI_PANEL}');if(!p)return null;
      const scope=p.closest('dialog,[role=dialog],.bcc-dialog,.cover-editor')||p;
      return [...scope.querySelectorAll('button,[role=button],div.button.submit')].find(e=>e.getClientRects().length&&e.innerText.trim()==='完成')||null})()`;
    if (!await click(T, doneBtn)) throw new Error("B站封面弹窗未找到「完成」按钮");
    const syncPrompt = byText("确认同步");
    const state = await waitFor(T, `(${syncPrompt})?'sync':!(${editorOpen})&&(${mainReady})?'saved':null`, 15000);
    if (state === "sync" && !wide) {
      await click(T, syncPrompt);
      await waitFor(T, `!(${editorOpen}) && (${mainReady})`, 10000);
    } else if (state !== "saved") {
      throw new Error("B站封面保存未确认");
    }
  }

  async function runBilibili(ctx) {
    const { tabId: T, p, schedule, autoSubmit, progress } = ctx;
    const ready = await waitFor(T, `!!${BILI_VIDEO} || location.hostname.includes('passport.bilibili.com')`, 25000);
    if (!ready) throw new Error("B站投稿页加载超时");
    if (await evaluate(T, `location.hostname.includes('passport.bilibili.com') || !${BILI_VIDEO}`)) {
      return { state: "awaiting_manual", message: "B站未登录，请在受管 Chrome 标签页登录后重试" };
    }
    await progress("upload", "开始上传 B站视频");
    await setFiles(T, BILI_VIDEO, [p.video]);
    if (!await waitFor(T, `!!${BILI_TITLE}`, 30000)) throw new Error("B站上传后未出现稿件表单");
    await sleep(1500);

    await setValue(T, BILI_TITLE, p.title || "");
    await sleep(300);
    await progress("fields", "已填标题，正在填简介/分区/标签/话题/声明");

    // 简介
    await evaluate(T, `(()=>{const ed=[...document.querySelectorAll('.ql-editor')].find(e=>(e.dataset.placeholder||'').startsWith('填写更全面'));
      const q=ed && ed.closest('.ql-container')?.__quill; if(q){q.setText(${JSON.stringify(p.desc || "")}); return true;} return false;})()`);

    // 自制 / 转载
    const wantCopy = p.copyright === "repost" ? "转载" : "自制";
    await evaluate(T, `(()=>{const el=[...document.querySelectorAll('.type-check-radio-wrp .check-radio-v2-container, .copyright-wrp label, [class*=radio]')].find(e=>(e.innerText||'').trim()===${JSON.stringify(wantCopy)});
      if(el) el.click(); return !!el})()`);

    // 分区
    const cat = p.category || "人工智能";
    const curCat = `(document.querySelector('.video-human-type .select-item-cont')?.innerText||'').trim()`;
    if (await evaluate(T, curCat) !== cat) {
      await evaluate(T, `document.querySelector('.video-human-type .select-controller')?.click()`);
      await sleep(700);
      await evaluate(T, `[...document.querySelectorAll('.video-human-type .item-cont-main')].find(e=>e.innerText.trim()===${JSON.stringify(cat)})?.click()`);
      await sleep(700);
    }

    // 标签
    for (let i = 0; i < 12; i++) {
      const removed = await evaluate(T, `(()=>{const c=document.querySelector('.tag-pre-wrp .label-item-v2-container svg.close'); if(!c) return 0; c.dispatchEvent(new MouseEvent('click',{bubbles:true})); return 1})()`);
      if (!removed) break;
      await sleep(250);
    }
    for (const tag of p.tags || []) {
      const before = (await evaluate(T, BILI_TAGS) || []).length;
      await evaluate(T, `${BILI_TAG_INPUT}?.focus()`);
      await insertText(T, tag);
      await sleep(400);
      await pressKey(T, "Enter");
      await sleep(700);
      const after = (await evaluate(T, BILI_TAGS) || []).length;
      if (after <= before) await setValue(T, BILI_TAG_INPUT, "");
    }

    // 参与话题 (NEW)
    const attachedTopics = [];
    if (p.topics && p.topics.length) {
      for (const topic of p.topics) {
        const opened = await evaluate(T, `(()=>{
          const btn=[...document.querySelectorAll('button,[role=button],.topic-select-btn,.topic-more-btn,.topic-btn,span,div')]
            .find(e=>e.getClientRects().length && /搜索更多话题|参与话题|选择话题/.test((e.innerText||'').trim()) && e.childElementCount<=2);
          if(btn){btn.click();return true;}
          return !!document.querySelector('input[placeholder*="话题"]');
        })()`);
        await sleep(500);
        const topicInput = `document.querySelector('input[placeholder*="搜索话题"], input[placeholder*="参与话题"], input[placeholder*="话题"]')`;
        if (opened && await waitFor(T, `!!${topicInput}`, 4000)) {
          await setValue(T, topicInput, "");
          await evaluate(T, `${topicInput}.focus()`);
          await insertText(T, topic);
          await sleep(1200);
          const picked = await evaluate(T, `(()=>{
            const items=[...document.querySelectorAll('.topic-item,.topic-list-item,[class*=topic-search] li,[class*=topic-modal] [class*=item],[class*=topic] [class*=name]')]
              .filter(e=>e.getClientRects().length && (e.innerText||'').includes(${JSON.stringify(topic)}));
            if(items.length){items[0].click();return items[0].innerText.trim();}
            return null;
          })()`);
          if (picked) attachedTopics.push(picked);
          else await pressKey(T, "Escape");
          await sleep(400);
        }
      }
      await progress("topics", attachedTopics.length ? `B站话题已挂接：${attachedTopics.join("、")}` : `B站话题未匹配到候选项（${p.topics.join("、")}），可于页面手动微调`);
    }

    // 创作声明 (NEW)
    if (p.creation_statement && p.creation_statement !== "none") {
      const map = {
        ai: "AI创作",
        personal: "个人观点",
        reprint: "转载",
      };
      const kw = map[p.creation_statement] || p.creation_statement;
      await evaluate(T, `(()=>{
        const box=[...document.querySelectorAll('.select-controller,[class*=statement],[class*=declare],div')]
          .find(e=>e.getClientRects().length && /创作声明|作者声明|请选择声明/.test((e.innerText||'').trim()) && e.innerText.length<40);
        if(box) box.click();
      })()`);
      await sleep(600);
      const picked = await evaluate(T, `(()=>{
        const opt=[...document.querySelectorAll('li,.select-item,[role=option],[class*=dropdown] div,[class*=popover] div')]
          .find(e=>e.getClientRects().length && (e.innerText||'').includes(${JSON.stringify(kw)}) && e.innerText.length<60);
        if(opt){opt.click();return opt.innerText.trim();}
        return null;
      })()`);
      await progress("statement", picked ? `创作声明已选：${picked}` : `未定位创作声明选项「${kw}」`);
    }

    // 合集 (NEW)
    if (p.collection) {
      await evaluate(T, `(()=>{
        const el=[...document.querySelectorAll('.season-select .select-controller,[class*=season] .select-controller,[class*=collection] .select-controller,span,div')]
          .find(e=>e.getClientRects().length && /加入合集|选择合集/.test((e.innerText||'').trim()) && e.innerText.length<30);
        if(el) el.click();
      })()`);
      await sleep(600);
      const picked = await evaluate(T, `(()=>{
        const opt=[...document.querySelectorAll('li,.season-item,.select-item,[class*=season] div,[class*=collection] div')]
          .find(e=>e.getClientRects().length && (e.innerText||'').trim().includes(${JSON.stringify(p.collection)}) && e.innerText.length<80);
        if(opt){opt.click();return opt.innerText.trim();}
        return null;
      })()`);
      await progress("collection", picked ? `合集已选：${picked}` : `未找到合集「${p.collection}」`);
    }

    // 定时发布
    if (schedule) {
      const TC = ".time-container";
      await evaluate(T, `(()=>{const w=document.querySelector('${TC} .switch-container'); if(w && !w.classList.contains('switch-container-active')) w.click(); return 1})()`);
      if (await waitFor(T, `!!document.querySelector('${TC} .date-picker-date')`, 5000)) {
        await fire(T, `document.querySelector('${TC} .date-picker-date')`);
        await sleep(500);
        const want = `${schedule.y}年${schedule.m}月`;
        for (let i = 0; i < 3; i++) {
          const title = await evaluate(T, `(document.querySelector('${TC} .date-picker-nav-title')||{}).textContent||''`);
          if (title.trim() === want) break;
          await fire(T, `document.querySelector('${TC} .next-btn-day')`);
          await sleep(400);
        }
        await fire(T, `[...document.querySelectorAll('${TC} .date-wrp .date-item, ${TC} .date-wrp .date-item-selected')].find(e=>e.textContent.trim()==='${schedule.d}')`);
        await sleep(400);
        await fire(T, `document.querySelector('${TC} .date-picker-timer')`);
        await sleep(400);
        const col = (i, v) => `[...(document.querySelectorAll('${TC} .time-picker-panel-select-wrp')[${i}]||{children:[]}).children].find(e=>e.textContent.trim()==='${String(v).padStart(2, "0")}')`;
        await fire(T, col(0, schedule.hh));
        await sleep(300);
        await fire(T, col(1, schedule.mm));
        await sleep(300);
        await fire(T, `document.querySelector('${TC} .date-picker-timer')`);
      }
    }

    // 封面 4:3 + 16:9
    const c43 = p.covers["4x3"] || "";
    const c169 = p.covers["bili-16x9"] || p.covers["16x9"] || "";
    if (c43 || c169) {
      await progress("covers", "正在上传 B站 4:3 与 16:9 双封面");
      await biliSetCovers(T, c43 || null, c169 || null);
    }

    await progress("wait_upload", "等待 B站视频上传完成");
    const uploaded = await waitUpload(T, `document.body.innerText.includes('上传完成')`, progress);
    if (!uploaded) throw new Error("B站视频上传超时");

    if (!autoSubmit) {
      return { state: "awaiting_manual", message: "B站视频与全部字段（含双封面/分区/标签/话题）已填完，请在标签页核对后点「立即投稿」" };
    }

    await progress("submit", "正在点击「立即投稿」");
    const submitBtn = `([...document.querySelectorAll('span.submit-add, button, [role=button]')].find(e=>e.getClientRects().length && /^(立即投稿|立即发布)$/.test((e.innerText||'').trim()))||null)`;
    if (!await click(T, submitBtn)) {
      return { state: "awaiting_manual", message: "未找到 B站「立即投稿」按钮，请在页面手动点击" };
    }
    await sleep(2500);
    const hasCaptcha = await evaluate(T, `!!document.querySelector('.geetest_panel,.geetest_widget,[class*=captcha],[class*=verify-modal]') || /请完成安全验证|点击验证/.test(document.body.innerText||'')`);
    if (hasCaptcha) {
      return { state: "awaiting_manual", message: "B站触发人机验证码，请在此标签页完成滑块验证" };
    }

    await sleep(3500);
    const bvid = await evaluate(T, `fetch('/x/web/archives?status=is_pubing%2Cpubed%2Cnot_pubed&pn=1&ps=15&coop=1',{credentials:'include'})
      .then(r=>r.json()).then(d=>{const list=(d.data&&d.data.arc_audits||[]).map(a=>a.Archive);
      const hit=list.find(a=>a.title===${JSON.stringify(p.title || "")}); return hit?hit.bvid:null;}).catch(()=>null)`);
    if (bvid) {
      return { state: "published", published_url: `https://www.bilibili.com/video/${bvid}`, message: `B站已投稿：${bvid}` };
    }
    return { state: "awaiting_manual", message: "已点 B站投稿但暂未从列表回读到 BV 号，请切到标签页确认是否弹出必填提示" };
  }

  // ==================== 2. 微信视频号 (Channels) ====================
  const CH_R = `document.querySelector('wujie-app')?.shadowRoot`;
  const CH_SHORT = `${CH_R}?.querySelector('input[placeholder="填写短标题有机会获得更多流量"]')`;
  const CH_EDITOR = `${CH_R}?.querySelector('.input-editor')`;

  async function chFillCover(T, wrap, label, file, hasPrompt) {
    const helper = `((root, wrap, field) => {
      if (!root) return null;
      const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility === 'visible';
      const enabled = el => visible(el) && !el.disabled && !el.closest('[inert],[aria-disabled="true"]');
      const named = (scope, text) => [...scope.querySelectorAll('button,[role="button"],a,.weui-desktop-btn')].filter(el => visible(el) && el.textContent.trim() === text);
      const card = root.querySelector(wrap);
      if (field === 'edit') return enabled(card?.querySelector('.edit-btn')) ? card.querySelector('.edit-btn') : null;
      if (field === 'direct') { const b = named(root, '直接编辑'); return b.length === 1 && enabled(b[0]) ? b[0] : null; }
      const pairs = [];
      for (const input of root.querySelectorAll('input[type=file]')) {
        if (input.disabled || /video\\//i.test(input.accept || '')) continue;
        for (let scope = input.parentElement; scope; scope = scope.parentElement) {
          if (scope.matches('form,[hidden],[inert],[aria-hidden="true"]') || getComputedStyle(scope).display === 'none' || scope.querySelector('.vertical-cover-wrap,.horizon-cover-wrap,input[type=file][accept^=video]')) break;
          const confirm = named(scope, '确认');
          if (confirm.length === 1) pairs.push({ scope, input, confirm: confirm[0] });
          if (confirm.length) break;
        }
      }
      if (field === 'editorOpen') return pairs.length > 0;
      if (pairs.length !== 1) return null;
      return field === 'input' ? pairs[0].input : (enabled(pairs[0].confirm) ? pairs[0].confirm : null);
    })`;
    const expr = (field) => `${helper}(${CH_R},${JSON.stringify(wrap)},${JSON.stringify(field)})`;
    if (!await waitFor(T, `!!(${expr("edit")})`, 15000) || !await click(T, expr("edit"))) {
      throw new Error(`视频号找不到${label}的「编辑」按钮`);
    }
    if (!await waitFor(T, `!!(${expr("input")})${hasPrompt ? `||!!(${expr("direct")})` : ""}`, 15000)) {
      throw new Error(`视频号${label}封面编辑框未打开`);
    }
    if (hasPrompt && !await evaluate(T, `!!(${expr("input")})`)) {
      await click(T, expr("direct"));
    }
    if (!await waitFor(T, `!!(${expr("input")})`, 15000)) throw new Error(`视频号${label}找不到封面上传框`);
    await setFiles(T, expr("input"), [file]);
    await sleep(2500);
    if (!await waitFor(T, `!!(${expr("confirm")})`, 15000) || !await click(T, expr("confirm"))) {
      throw new Error(`视频号${label}未确认封面裁剪`);
    }
    await waitFor(T, `!(${expr("editorOpen")})`, 10000);
  }

  async function runChannels(ctx) {
    const { tabId: T, p, schedule, autoSubmit, progress } = ctx;
    const ready = await waitFor(T, `!!(${CH_R}?.querySelector('input[type=file][accept^=video]')) || /login/.test(location.href)`, 25000);
    if (!ready) throw new Error("微信视频号发表页加载超时");
    if (await evaluate(T, `/login/.test(location.href) || !(${CH_R}?.querySelector('input[type=file][accept^=video]'))`)) {
      return { state: "awaiting_manual", message: "微信视频号未登录或登录已过期，请在受管 Chrome 标签页用微信扫码登录后重试" };
    }
    await progress("upload", "开始上传视频号视频");
    await setFiles(T, `${CH_R}.querySelector('input[type=file][accept^=video]')`, [p.video]);
    if (!await waitFor(T, `!!(${CH_SHORT}) && !!(${CH_EDITOR})`, 30000)) throw new Error("视频号上传后未出现表单");
    await sleep(1500);

    await evaluate(T, `${CH_SHORT}.focus()`);
    await insertText(T, p.shortTitle || "");
    await sleep(300);

    await focusEnd(T, CH_EDITOR);
    await typeLines(T, p.body || "");
    if (p.topics && p.topics.length) {
      await pressKey(T, "Enter");
      for (const t of p.topics) {
        await insertText(T, "#" + t + " ");
        await sleep(350);
      }
    }
    await progress("fields", "已填短标题、正文描述与 #话题");

    // 原创声明 (NEW)
    if (p.original) {
      const toggled = await evaluate(T, `(()=>{
        const r=${CH_R}; if(!r) return false;
        const lbl=[...r.querySelectorAll('label,.original-proto-wrapper,span,div')]
          .find(e=>e.getClientRects().length && /声明原创/.test((e.innerText||'').trim()) && e.innerText.length<30);
        if(!lbl) return false;
        const cb=lbl.querySelector('input[type=checkbox]') || lbl.closest('label')?.querySelector('input[type=checkbox]');
        if(cb && !cb.checked){ cb.click(); return true; }
        if(!cb){ lbl.click(); return true; }
        return true;
      })()`);
      if (toggled) {
        await sleep(800);
        // 若弹出原创协议确认框，勾选协议并点「声明原创」
        await evaluate(T, `(()=>{
          const r=${CH_R}; if(!r) return;
          const modal=[...r.querySelectorAll('[role=dialog],.weui-desktop-dialog')].find(m=>m.getClientRects().length && /原创/.test(m.innerText||''));
          if(!modal) return;
          const agree=modal.querySelector('input[type=checkbox]');
          if(agree && !agree.checked) agree.click();
          const ok=[...modal.querySelectorAll('button')].find(b=>/声明原创|确认/.test((b.innerText||'').trim()));
          if(ok) ok.click();
        })()`);
        await progress("original", "已处理原创声明");
      }
    }

    // 合集 (NEW)
    if (p.collection) {
      await evaluate(T, `(()=>{
        const r=${CH_R}; if(!r) return;
        const btn=[...r.querySelectorAll('div,span,button')].find(e=>e.getClientRects().length && /添加到合集|选择合集/.test((e.innerText||'').trim()) && e.innerText.length<30);
        if(btn) btn.click();
      })()`);
      await sleep(700);
      const picked = await evaluate(T, `(()=>{
        const r=${CH_R}; if(!r) return null;
        const item=[...r.querySelectorAll('li,div,span')].find(e=>e.getClientRects().length && (e.innerText||'').trim()===${JSON.stringify(p.collection)});
        if(item){item.click(); return item.innerText.trim();}
        return null;
      })()`);
      await progress("collection", picked ? `视频号合集已选：${picked}` : `未匹配到视频号合集「${p.collection}」`);
    }

    // 定时发表
    if (schedule) {
      const W = `${CH_R}.querySelector('.post-time-wrap')`;
      await evaluate(T, `(()=>{const l=[...${W}.querySelectorAll('label')].find(l=>l.textContent.trim()==='定时'); if(l) l.click(); return 1})()`);
      if (await waitFor(T, `!!${W}.querySelector('input[placeholder="请选择发表时间"]')`, 5000)) {
        await evaluate(T, `${W}.querySelector('input[placeholder="请选择发表时间"]').focus()`);
        await fire(T, `${W}.querySelector('input[placeholder="请选择发表时间"]')`);
        await sleep(500);
        const want = `${schedule.y}年${schedule.m}月`;
        for (let i = 0; i < 3; i++) {
          const title = await evaluate(T, `[...${W}.querySelectorAll('.weui-desktop-picker__panel__label')].map(e=>e.textContent.trim()).join('')`);
          if (title === want) break;
          await fire(T, `${W}.querySelector('.weui-desktop-picker__panel__hd .weui-desktop-btn__icon__right')`);
          await sleep(400);
        }
        await fire(T, `[...${W}.querySelectorAll('.weui-desktop-picker__table a')].find(a=>a.textContent.trim()==='${schedule.d}' && !/faded|disabled/.test(a.className))`);
        await sleep(400);
        await fire(T, `${W}.querySelector('input[placeholder="请选择时间"]')`);
        await sleep(400);
        const pick = (cls, v) => fire(T, `[...${W}.querySelectorAll('.weui-desktop-picker__time__${cls} li')].find(l=>l.textContent.trim()==='${String(v).padStart(2, "0")}')`);
        await pick("hour", schedule.hh);
        await sleep(250);
        await pick("minute", schedule.mm);
        await sleep(400);
        await fire(T, `${W}.querySelector('.label')`);
      }
    }

    await progress("wait_upload", "等待视频号视频上传完成后自动上传 3:4 与 4:3 双封面");
    const uploaded = await waitUpload(T, `!${CH_R}.textContent.includes('取消上传')`, progress);
    if (!uploaded) throw new Error("视频号视频上传超时");
    await sleep(1500);

    if (p.covers["3x4"]) {
      await progress("covers", "上传视频号 3:4 个人主页封面");
      await chFillCover(T, ".vertical-cover-wrap", "3:4 竖封", p.covers["3x4"], false);
    }
    if (p.covers["4x3"]) {
      await progress("covers", "上传视频号 4:3 分享卡片封面");
      await chFillCover(T, ".horizon-cover-wrap", "4:3 横封", p.covers["4x3"], true);
    }

    if (!autoSubmit) {
      return { state: "awaiting_manual", message: "视频号短标题、正文、#话题、原创与 3:4/4:3 双封面均已填完，请在标签页核对后点「发表」" };
    }

    await progress("submit", "正在点击视频号「发表」");
    const pubBtn = `([...${CH_R}.querySelectorAll('button')].find(b=>b.getClientRects().length && /^发表$/.test((b.innerText||'').trim()) && !b.disabled)||null)`;
    if (!await click(T, pubBtn)) {
      return { state: "awaiting_manual", message: "未找到视频号可点击的「发表」按钮，请切到标签页手动点发" };
    }
    await sleep(3000);
    const blocked = await evaluate(T, `/扫码|验证|安全检测/.test((${CH_R}?.textContent||'')+(document.body.innerText||''))`);
    if (blocked) {
      return { state: "awaiting_manual", message: "视频号触发扫码或风控验证，请在此标签页完成验证" };
    }
    const leftForm = await waitFor(T, `/post\\/list/.test(location.href) || !(${CH_SHORT})`, 15000);
    return leftForm
      ? { state: "published", message: "视频号已提交发表" }
      : { state: "awaiting_manual", message: "已点视频号发表但页面未跳转，请切到标签页核对是否有校验提示" };
  }

  // ==================== 3. YouTube ====================
  async function runYoutube(ctx) {
    const { tabId: T, p, schedule, autoSubmit, progress } = ctx;
    const ready = await waitFor(T, `!!document.querySelector('input[type=file][name=Filedata]') || location.hostname.includes('accounts.google.com')`, 25000);
    if (!ready) throw new Error("YouTube 上传页加载超时");
    if (await evaluate(T, `location.hostname.includes('accounts.google.com') || !document.querySelector('input[type=file][name=Filedata]')`)) {
      return { state: "awaiting_manual", message: "YouTube 未登录，请在受管 Chrome 标签页登录 Google 账号后重试" };
    }

    await progress("upload", "开始上传 YouTube 繁中视频");
    await setFiles(T, `document.querySelector('input[type=file][name=Filedata]')`, [p.video]);
    const BOX = (i) => `[...document.querySelectorAll('#textbox[contenteditable]')][${i}]`;
    if (!await waitFor(T, `document.querySelectorAll('#textbox[contenteditable]').length>=2`, 30000)) {
      throw new Error("YouTube 上传后未出现详细信息表单");
    }
    await sleep(2000);

    await focusSelectAll(T, BOX(0));
    await insertText(T, p.title || "");
    await sleep(400);

    await focusSelectAll(T, BOX(1));
    await insertText(T, p.desc || "");
    await sleep(400);

    const thumb = p.covers.youtube || p.covers["16x9"] || "";
    if (thumb) {
      await setFiles(T, `[...document.querySelectorAll('input[type=file]')].find(i=>/image/.test(i.accept))`, [thumb]);
      await sleep(2000);
      await progress("thumb", "已上传 YouTube 16:9 缩略图");
    }

    // 播放列表 (NEW)
    if (p.playlist) {
      const opened = await evaluate(T, `(()=>{const t=document.querySelector('ytcp-video-metadata-playlists ytcp-dropdown-trigger'); if(t){t.click();return true;} return false;})()`);
      if (opened) {
        await sleep(1000);
        await evaluate(T, `(()=>{
          const item=[...document.querySelectorAll('ytcp-checkbox-group label, ytcp-playlist-dialog span.label')]
            .find(e=>e.getClientRects().length && (e.innerText||'').trim()===${JSON.stringify(p.playlist)});
          if(item) item.click();
          const done=document.querySelector('ytcp-playlist-dialog .done-button, ytcp-playlist-dialog button');
          if(done) done.click();
        })()`);
        await sleep(600);
      }
    }

    // 必选：是否面向儿童 (NEW: 无论是否定时都强制勾选)
    const kidsName = p.made_for_kids ? "VIDEO_MADE_FOR_KIDS_MFK" : "VIDEO_MADE_FOR_KIDS_NOT_MFK";
    await evaluate(T, `(()=>{const r=document.querySelector('tp-yt-paper-radio-button[name=${kidsName}]'); if(r && r.getAttribute('aria-checked')!=='true') r.click(); return !!r})()`);

    // 标签
    const TAG_INPUT = `document.querySelector('input[aria-label="标签"], input[aria-label="Tags"]')`;
    if (p.tags && p.tags.length) {
      await evaluate(T, `(()=>{const b=document.querySelector('#toggle-button'); if(b && !${TAG_INPUT}) b.click(); return 1})()`);
      if (await waitFor(T, `!!${TAG_INPUT}`, 8000)) {
        await setValue(T, TAG_INPUT, "");
        await evaluate(T, `${TAG_INPUT}.focus()`);
        for (const t of p.tags) {
          await insertText(T, t);
          await sleep(180);
          await pressKey(T, "Enter");
          await sleep(250);
        }
      }
    }

    // 自动上传繁中 .srt 字幕 (NEW)
    if (p.subtitle) {
      await progress("subtitle", "正在进入视频元素步骤上传繁中 SRT 字幕");
      await evaluate(T, `document.querySelector('button[test-id=VIDEO_ELEMENTS], #next-button')?.click()`);
      await sleep(1500);
      const subBtn = `document.querySelector('#subtitles-button') || [...document.querySelectorAll('ytcp-button,button')].find(b=>b.getClientRects().length && /^(添加|ADD)$/i.test((b.innerText||'').trim()))`;
      if (await waitFor(T, `!!(${subBtn})`, 8000) && await click(T, subBtn)) {
        await sleep(1200);
        const upTile = byText("上传文件") + " || " + byText("Upload file");
        if (await waitFor(T, `!!(${upTile})`, 8000) && await click(T, upTile)) {
          await sleep(800);
          await evaluate(T, `(()=>{const c=[...document.querySelectorAll('ytcp-button,button')].find(b=>b.getClientRects().length && /^(继续|Continue)$/i.test((b.innerText||'').trim())); if(c) c.click();})()`);
          await sleep(800);
          const srtInput = `[...document.querySelectorAll('input[type=file]')].find(i=>/srt|sbv|vtt|sub/i.test(i.accept||'')) || [...document.querySelectorAll('input[type=file]')].at(-1)`;
          if (await waitFor(T, `!!(${srtInput})`, 6000)) {
            await setFiles(T, srtInput, [p.subtitle]);
            await sleep(2500);
            await evaluate(T, `(()=>{const d=[...document.querySelectorAll('ytcp-button,button')].find(b=>b.getClientRects().length && /^(完成|Done)$/i.test((b.innerText||'').trim())); if(d) d.click();})()`);
            await sleep(1200);
            await progress("subtitle", "YouTube 繁中 SRT 字幕已上传");
          }
        }
      }
    }

    // 进入「公开范围」步骤
    await evaluate(T, `document.querySelector('button[test-id=REVIEW]')?.click()`);
    await sleep(1200);
    if (schedule) {
      if (!await evaluate(T, `!!document.querySelector('#datepicker-trigger')`)) {
        await evaluate(T, `document.querySelector('#second-container-expand-button')?.click()`);
      }
      if (await waitFor(T, `!!document.querySelector('#datepicker-trigger')`, 5000)) {
        const dateText = `${schedule.y}年${schedule.m}月${schedule.d}日`;
        if ((await evaluate(T, `document.querySelector('#datepicker-trigger').innerText.trim()`)) !== dateText) {
          await evaluate(T, `document.querySelector('#datepicker-trigger').click()`);
          await sleep(800);
          const DI = `[...document.querySelectorAll('ytcp-date-picker input, tp-yt-paper-dialog input')].find(i=>i.getClientRects().length && /年/.test(i.value))`;
          await evaluate(T, `(()=>{const i=${DI}; if(i){i.focus(); i.select();} return 1})()`);
          await insertText(T, dateText);
          await pressKey(T, "Enter");
          await sleep(500);
          await pressKey(T, "Escape");
        }
        const TI = `document.querySelector('ytcp-visibility-scheduler input, ytcp-datetime-picker input')`;
        await evaluate(T, `(()=>{const i=${TI}; if(i){i.focus(); i.select();} return 1})()`);
        await insertText(T, schedule.hm);
        await pressKey(T, "Enter");
        await sleep(500);
      }
    } else {
      const visMap = { public: "PUBLIC", unlisted: "UNLISTED", private: "PRIVATE" };
      const radioName = visMap[p.visibility] || "PUBLIC";
      await evaluate(T, `document.querySelector('tp-yt-paper-radio-button[name=${radioName}]')?.click()`);
      await sleep(500);
    }

    await progress("wait_upload", "等待 YouTube 上传与处理校验完成");
    const uploadExpr = `(()=>{const p=document.querySelector('ytcp-video-upload-progress'); const t=(p&&p.offsetParent?p.innerText:'')||((document.querySelector('ytcp-multi-progress-monitor')||{}).innerText||''); return /上传完毕|Upload complete|处理|Processing|检查完毕|Checks complete/.test(t) && !/正在上传|Uploading/.test(t)})()`;
    await waitUpload(T, uploadExpr, progress);

    const shareUrl = await evaluate(T, `document.querySelector('a.style-scope.ytcp-video-info[href*="youtu.be/"], a[href*="youtu.be/"]')?.href || null`);

    if (!autoSubmit) {
      return { state: "awaiting_manual", published_url: shareUrl, message: "YouTube 标题、简介、封面、非儿童、字幕与公开范围已全部设好，请在标签页点「发布」" };
    }

    await progress("submit", "正在点击 YouTube「发布/保存」");
    const clicked = await click(T, `document.querySelector('#done-button')`);
    if (!clicked) {
      return { state: "awaiting_manual", published_url: shareUrl, message: "未找到 YouTube 发布按钮，请在标签页手动点击" };
    }
    await sleep(4000);
    const finalUrl = shareUrl || await evaluate(T, `document.querySelector('a[href*="youtu.be/"]')?.href || null`);
    return { state: "published", published_url: finalUrl, message: finalUrl ? `YouTube 已发布：${finalUrl}` : "YouTube 已提交发布" };
  }

  // ==================== 4. X (Twitter) ====================
  async function navigateTab(tabId, url) {
    await assertTabOpen(tabId);
    if (typeof chrome !== "undefined" && chrome.tabs?.update) {
      await chrome.tabs.update(tabId, { url });
    } else {
      await evaluate(tabId, `(()=>{ location.href = ${JSON.stringify(url)}; return true; })()`);
    }
    await sleep(1500);
    await waitFor(tabId, `document.readyState === 'complete' || document.readyState === 'interactive'`, 20000, 400);
  }

  async function detectXPlatformAccessStop(tabId) {
    return evaluate(tabId, `(()=>{
      const href = String(location.href || '');
      if (/\\/i\\/flow\\/login|\\/login\\b/i.test(href)) {
        return { reason: 'x_login_required', detail: 'X 未登录，请在受管 Chrome 标签页登录 @ymtuanlive 后重试' };
      }
      if (/\\/account\\/access|\\/i\\/flow\\/consent|challenge/i.test(href)) {
        return { reason: 'x_account_challenge', detail: 'X 触发账号安全验证或访问受限停点，请人工核查受管 Chrome 标签页' };
      }
      const text = String(document.body?.innerText || '');
      if (/Your account is locked|你的账号已被锁定|Verify you are human|确认你是真人|Are you a robot|Suspicious activity/i.test(text)) {
        return { reason: 'x_human_verification', detail: 'X 触发人机验证或账号保护停点，请人工核查受管 Chrome 标签页' };
      }
      if (/Who can reply|谁可以回复|回覆限制|cannot reply|无法回复|You can.t reply/i.test(text)) {
        return { reason: 'x_reply_restricted', detail: 'X 父帖限制了回复权限（平台访问停点）' };
      }
      if (/This post was deleted|此帖已被删除|Hmm\\.\\.\\.this page doesn.t exist|此页面不存在/i.test(text)) {
        return { reason: 'x_parent_unavailable', detail: 'X 父帖不存在或已被删除（平台访问停点）' };
      }
      if (/Rate limit exceeded|超出速率限制|You are over the daily limit/i.test(text)) {
        return { reason: 'x_rate_limited', detail: 'X 触发发帖/回复速率限制（平台访问停点）' };
      }
      return null;
    })()`);
  }

  function resolveXInitialUrl(job) {
    const p = normalizePlatformPayload("x", job?.payload);
    if (p.mode === "delete_posts") {
      const first = (Array.isArray(job?.delete_targets) ? job.delete_targets : [])
        .find((t) => t && typeof t.permalink === "string" && t.permalink.trim());
      if (first) return first.permalink.trim();
    }
    const segs = Array.isArray(job?.reply_segments) ? job.reply_segments : [];
    const rootUrl = (typeof job?.published_url === "string" && job.published_url.trim())
      ? job.published_url.trim()
      : p.parent_url;
    if (rootUrl) {
      if (p.reply_mode !== "parent") {
        const lastPublished = [...segs].reverse().find((s) => s.state === "published" && s.published_url);
        if (lastPublished) return lastPublished.published_url;
      }
      return rootUrl;
    }
    return "https://x.com/compose/post";
  }

  function buildXReplySegments(job, p) {
    if (Array.isArray(job?.reply_segments) && job.reply_segments.length > 0) {
      return job.reply_segments.map((s, idx) => ({
        segment_index: Number.isSafeInteger(s.segment_index) ? s.segment_index : idx + 1,
        thread_segment: Number.isSafeInteger(s.thread_segment) ? s.thread_segment : idx + 2,
        intent_id: typeof s.intent_id === "string" ? s.intent_id : `dvp-${job?.id || 0}-seg-${idx + 1}`,
        text: typeof s.text === "string" ? s.text : "",
        images: Array.isArray(s.images) ? s.images : [],
        state: typeof s.state === "string" ? s.state : "pending",
        stop_kind: s.stop_kind || null,
        published_url: s.published_url || null,
        post_id: s.post_id || null,
      }));
    }
    return (p.reply_chain || []).map((s, idx) => ({
      segment_index: Number.isSafeInteger(s.segment_index) ? s.segment_index : idx + 1,
      thread_segment: Number.isSafeInteger(s.thread_segment) ? s.thread_segment : idx + 2,
      intent_id: `dvp-${job?.id || 0}-seg-${idx + 1}`,
      text: typeof s.text === "string" ? s.text : "",
      images: Array.isArray(s.images) ? s.images : [],
      state: "pending",
      stop_kind: null,
      published_url: null,
      post_id: null,
    }));
  }

  async function clearXReplyDraft(tabId) {
    try {
      await evaluate(tabId, `(()=>{
        const removeBtns = [...document.querySelectorAll(
          '[data-testid="attachments"] button[aria-label*="Remove"], [data-testid="attachments"] button[aria-label*="移除"], [data-testid="attachments"] button[aria-label*="删除"], [data-testid="attachments"] button[aria-label*="Delete"]'
        )];
        for (const btn of removeBtns) {
          if (btn && btn.getClientRects?.().length && typeof btn.click === 'function') btn.click();
        }
        const dialogs = [...document.querySelectorAll('[role=dialog],[data-testid="sheetDialog"]')]
          .filter(d => d.getClientRects?.().length && d.querySelector('[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"],textarea'));
        for (const d of dialogs) {
          const closeBtn = d.querySelector('[data-testid="app-bar-close"], button[aria-label*="Close"], button[aria-label*="关闭"]');
          if (closeBtn && typeof closeBtn.click === 'function') closeBtn.click();
        }
        return true;
      })()`);
      await sleep(300);
      await evaluate(tabId, `(()=>{
        const discard = document.querySelector('[data-testid="confirmationSheetConfirm"]');
        if (discard && discard.getClientRects?.().length && typeof discard.click === 'function') {
          const txt = (discard.innerText || discard.getAttribute?.('aria-label') || '').trim();
          if (/Discard|放弃|丢弃|捨棄|不保存/i.test(txt) || !txt) discard.click();
        }
        return true;
      })()`);
    } catch {}
  }

  async function runXReplySegment({
    tabId: T,
    segment,
    parentUrl,
    parentPostId,
    rootPostId,
    ancestorIds,
    expectedHandle,
    autoSubmit,
    progress,
    recordReplyIntent,
    reportReplyResult,
  }) {
    const segLabel = `第 ${segment.thread_segment} 段`;
    if (segment.state === "published" && segment.published_url) {
      return { status: "published", published_url: segment.published_url, post_id: segment.post_id, skipped: true };
    }
    if (segment.state === "intent_recorded" || segment.state === "unknown" || segment.state === "awaiting_reconciliation") {
      return {
        status: "awaiting_reconciliation",
        stop_kind: segment.stop_kind || "program_defect",
        error: `${segLabel}（${segment.intent_id}）已有未决提交意图或结果未知，禁止重复提交`,
      };
    }

    await progress("reply_navigate", `正在打开 ${segLabel} 的父帖页面：${parentUrl}`);
    const initialActivation = await activatePublishTab(T, "before_reply_interaction");
    if (!initialActivation.ok) {
      const errMsg = `${segLabel} 发布标签页未能激活/聚焦，停止在后台节流页交互`;
      await reportReplyResult({
        segmentIndex: segment.segment_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        receipt: { phase: "activate_publish_tab", parent_url: parentUrl, activation: initialActivation },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg };
    }
    const curHref = String(await evaluate(T, `location.href`) || "");
    if (!curHref.includes(`/status/${parentPostId}`)) {
      await navigateTab(T, parentUrl);
    }

    const parentLoaded = await waitFor(
      T,
      `(()=>{
        if (/\\/i\\/flow\\/login|\\/login\\b|\\/account\\/access|challenge/i.test(location.href)) return 'stop';
        const hasArticle = [...document.querySelectorAll('article a[href*="/status/"]')].some(a => (a.getAttribute('href')||'').includes(${JSON.stringify(`/status/${parentPostId}`)}));
        if (hasArticle) return 'ready';
        const txt = String(document.body?.innerText || '');
        if (/This post was deleted|此帖已被删除|doesn.t exist|此页面不存在|Rate limit exceeded|超出速率限制/i.test(txt)) return 'stop';
        return null;
      })()`,
      25000,
      500
    );

    const preStop = await detectXPlatformAccessStop(T);
    if (preStop) {
      await reportReplyResult({
        segmentIndex: segment.segment_index,
        state: "platform_stop",
        stopKind: "platform_access",
        error: preStop.detail,
        receipt: { phase: "load_parent", parent_url: parentUrl, parent_post_id: parentPostId, stop: preStop },
      });
      return { status: "platform_stop", stop_kind: "platform_access", error: preStop.detail };
    }
    if (parentLoaded !== "ready") {
      const errMsg = `${segLabel} 父帖页面加载超时（${parentUrl}）`;
      await reportReplyResult({
        segmentIndex: segment.segment_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        receipt: { phase: "load_parent", parent_url: parentUrl, parent_post_id: parentPostId },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg };
    }

    // Clear any leftover compose dialog / stale attachment draft before starting this segment.
    await clearXReplyDraft(T);

    const forbiddenIds = new Set([parentPostId]);
    if (rootPostId) forbiddenIds.add(rootPostId);
    if (Array.isArray(ancestorIds)) {
      for (const aid of ancestorIds) if (aid) forbiddenIds.add(String(aid));
    }
    const snapshotStatusIds = async () => {
      const found = await evaluate(T, `(()=>{
        const ids = [];
        for (const a of document.querySelectorAll('a[href*="/status/"]')) {
          const m = (a.getAttribute('href') || '').match(/\\/status\\/([1-9]\\d{9,21})/);
          if (m) ids.push(m[1]);
        }
        return ids;
      })()`).catch(() => []);
      if (Array.isArray(found)) {
        for (const id of found) forbiddenIds.add(String(id));
      }
    };
    await snapshotStatusIds();

    // Detect logged-in account handle from X navigation if available; fallback to expectedHandle from parent URL.
    const detectedHandle = await evaluate(T, `(()=>{
      const el = document.querySelector('[data-testid="AppTabBar_Profile_Link"]');
      const href = el?.getAttribute?.('href') || '';
      const m = href.match(/^\\/([A-Za-z0-9_]{1,32})(?:\\/|$)/);
      return m ? m[1].toLowerCase() : null;
    })()`).catch(() => null);
    const selfHandle = (detectedHandle || expectedHandle || extractXHandle(parentUrl) || "").toLowerCase() || null;

    // Locate inline reply composer or click Reply button on the exact parent article to open reply dialog.
    const REPLY_SCOPE = `(()=>{
      const dialog = [...document.querySelectorAll('[role=dialog],[data-testid="sheetDialog"]')].find(d =>
        d.getClientRects().length && (d.querySelector('[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"],textarea'))
      );
      if (dialog) return dialog;
      const inlineBox = document.querySelector('[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"]');
      if (inlineBox && inlineBox.getClientRects().length) {
        return inlineBox.closest('[data-testid="inline_reply_offscreen"], form, section, [role="region"]') || inlineBox.parentElement?.parentElement?.parentElement || document.body;
      }
      return null;
    })()`;

    const REPLY_TRIGGER = `(()=>{
      const arts = [...document.querySelectorAll('article')];
      const parentArt = arts.find(a => [...a.querySelectorAll('a[href*="/status/"]')].some(l => (l.getAttribute('href')||'').includes(${JSON.stringify(`/status/${parentPostId}`)})));
      if (!parentArt) return null;
      return parentArt.querySelector('[data-testid="reply"], button[aria-label*="Reply"], button[aria-label*="回复"], button[aria-label*="回覆"]') || null;
    })()`;

    const X_REPLY_DIAGNOSTICS = `(()=>{
      const scope = (${REPLY_SCOPE});
      const ed = scope ? (scope.querySelector('[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"],textarea') || null) : null;
      const visible = (el) => !!(el && el.getClientRects && el.getClientRects().length);
      const enabled = (b) => visible(b)
        && !b.disabled
        && b.getAttribute('aria-disabled') !== 'true'
        && !(typeof b.hasAttribute === 'function' && b.hasAttribute('disabled'));
      const submit = scope ? (
        [...scope.querySelectorAll('[data-testid="tweetButton"],[data-testid="tweetButtonInline"]')].find(visible)
        || [...scope.querySelectorAll('button,[role="button"]')].find(b => visible(b)
          && b.getAttribute('data-testid') !== 'reply'
          && /^(Reply|回复|回覆|Post|发帖|發帖)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()))
        || null
      ) : null;
      const attachments = scope ? [...scope.querySelectorAll('[data-testid="attachments"] img, [data-testid="mediaPreview"] img, img[src^="blob:"]')].filter(visible) : [];
      const toastTexts = [...document.querySelectorAll('[data-testid="toast"],[role="alert"],[role="status"]')]
        .filter(visible)
        .map(e => String(e.innerText || e.textContent || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 6);
      const editorText = ed ? String(ed.innerText || ed.value || '') : '';
      return {
        visibility_state: document.visibilityState || null,
        ready_state: document.readyState || null,
        href: location.href,
        composer_open: !!scope,
        editor_present: !!(ed && visible(ed)),
        editor_text_length: editorText.length,
        attachment_count: attachments.length,
        submit_present: !!submit,
        submit_enabled: !!(submit && enabled(submit)),
        submit_disabled: !!(submit && !enabled(submit)),
        dialog_count: [...document.querySelectorAll('[role=dialog],[data-testid="sheetDialog"]')].filter(visible).length,
        toast_texts: toastTexts,
        error_toasts: toastTexts.filter(t => /error|failed|fail|wrong|unable|could not|try again|limit|denied|错误|失败|无法|稍后再试|超出|受限/i.test(t)),
        body_text_head: String(document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      };
    })()`;
    const collectDiagnostics = async () => evaluate(T, X_REPLY_DIAGNOSTICS).catch((err) => ({
      diagnostic_error: errorText(err).slice(0, 160),
    }));
    const scopeReadyExpr = `(()=>{
      const s = (${REPLY_SCOPE});
      if (!s) return false;
      const ed = s.querySelector('[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"],textarea');
      return !!(ed && ed.getClientRects().length);
    })()`;

    const openComposerDiag = {
      activation: initialActivation,
      trigger_clicks: 0,
      trigger_attempts: [],
    };
    let scopeReady = false;
    const openDeadline = Date.now() + 15000;
    while (Date.now() < openDeadline) {
      scopeReady = Boolean(await evaluate(T, scopeReadyExpr).catch((err) => {
        if (isTabGoneError(err)) throw tabClosedError(err);
        return false;
      }));
      if (scopeReady) break;
      let attempt;
      try {
        attempt = await clickVerified(T, REPLY_TRIGGER, { attempts: 2, intervalMs: 120, releaseDelayMs: 50 });
      } catch (err) {
        if (err?.code === "job_canceled" || err?.code === "tab_closed" || isJobCanceledError(err) || isTabGoneError(err)) throw err;
        attempt = { dispatched: false, reason: "click_probe_error", target: { error: errorText(err).slice(0, 160) }, readings: [] };
      }
      openComposerDiag.trigger_attempts.push(compactClickResult(attempt));
      if (attempt.dispatched) openComposerDiag.trigger_clicks += 1;
      await sleep(700);
    }

    const composerStop = await detectXPlatformAccessStop(T);
    if (composerStop) {
      await clearXReplyDraft(T);
      await reportReplyResult({
        segmentIndex: segment.segment_index,
        state: "platform_stop",
        stopKind: "platform_access",
        error: composerStop.detail,
        receipt: { phase: "open_composer", parent_url: parentUrl, stop: composerStop, open_composer: openComposerDiag, diagnostics: await collectDiagnostics() },
      });
      return { status: "platform_stop", stop_kind: "platform_access", error: composerStop.detail };
    }
    if (!scopeReady) {
      await clearXReplyDraft(T);
      const errMsg = `${segLabel} 未找到可用的 X 回复编辑器`;
      await reportReplyResult({
        segmentIndex: segment.segment_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        receipt: { phase: "open_composer", parent_url: parentUrl, open_composer: openComposerDiag, diagnostics: await collectDiagnostics() },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg };
    }

    const EDITOR = `(()=>{
      const s = (${REPLY_SCOPE});
      return s ? (s.querySelector('[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"],textarea') || null) : null;
    })()`;

    if (segment.text) {
      await progress("reply_fields", `正在填写 ${segLabel} 正文`);
      await click(T, EDITOR);
      await focusEnd(T, EDITOR);
      await typeLines(T, segment.text);
      await sleep(300);
    } else if (segment.images.length > 0) {
      // Focus inline composer so X expands its media toolbar & file input when text is empty.
      await click(T, EDITOR).catch(() => {});
      await sleep(200);
    }

    const ATTACHMENT_READY_EXPR = (expectedImgs) => `(()=>{
      const s = (${REPLY_SCOPE});
      if (!s) return false;
      const busy = /Uploading|上传中|处理中/.test(s.innerText || '')
        || !!s.querySelector('[role="progressbar"], [aria-busy="true"]');
      if (busy) return false;
      if (${expectedImgs} <= 0) return true;
      const rawImgs = [...s.querySelectorAll('[data-testid="attachments"] img, [data-testid="mediaPreview"] img, img[src^="blob:"]')];
      const validImgs = rawImgs.filter(i => {
        if (!i.getClientRects || i.getClientRects().length === 0) return false;
        const src = String(i.src || i.getAttribute?.('src') || '');
        if (/profile_images|emoji/i.test(src)) return false;
        if (i.complete === false) return false;
        if (typeof i.naturalWidth === 'number' && i.naturalWidth === 0) return false;
        return true;
      });
      return validImgs.length >= ${expectedImgs};
    })()`;

    if (segment.images.length > 0) {
      await progress("reply_upload", `正在为 ${segLabel} 上传 ${segment.images.length} 张图片`);
      const IMG_INPUT = `(()=>{
        const s = (${REPLY_SCOPE});
        if (!s) return null;
        const inputs = [...s.querySelectorAll('input[type=file]')];
        return inputs.find(i => /image/i.test(i.accept || '')) || inputs[0] || null;
      })()`;
      const hasInput = await waitFor(T, `!!(${IMG_INPUT})`, 8000, 300);
      if (!hasInput) {
        await clearXReplyDraft(T);
        const errMsg = `${segLabel} 未找到回复框图片上传控件`;
        await reportReplyResult({
          segmentIndex: segment.segment_index,
          state: "failed",
          stopKind: "program_defect",
          error: errMsg,
          receipt: { phase: "upload_media", parent_url: parentUrl, expected_images: segment.images.length },
        });
        return { status: "failed", stop_kind: "program_defect", error: errMsg };
      }
      await setFiles(T, IMG_INPUT, segment.images);
      const expectedImgs = segment.images.length;
      const uploadReady = await waitUpload(
        T,
        ATTACHMENT_READY_EXPR(expectedImgs),
        progress,
        3 * 60 * 1000
      );
      if (!uploadReady) {
        await clearXReplyDraft(T);
        const errMsg = `${segLabel} 图片上传等待超时（期望 ${expectedImgs} 张）`;
        await reportReplyResult({
          segmentIndex: segment.segment_index,
          state: "failed",
          stopKind: "program_defect",
          error: errMsg,
          receipt: { phase: "upload_media", parent_url: parentUrl, expected_images: expectedImgs },
        });
        return { status: "failed", stop_kind: "program_defect", error: errMsg };
      }
    }

    const SUBMIT_BTN = `(()=>{
      const s = (${REPLY_SCOPE});
      if (!s) return null;
      const isEnabled = (b) => b.getClientRects().length > 0
        && !b.disabled
        && b.getAttribute('aria-disabled') !== 'true'
        && !(typeof b.hasAttribute === 'function' && b.hasAttribute('disabled'));
      const primary = [...s.querySelectorAll('[data-testid="tweetButton"],[data-testid="tweetButtonInline"]')]
        .filter(isEnabled);
      if (primary.length > 0) return primary[0];
      const fallback = [...s.querySelectorAll('button,[role="button"]')]
        .filter(b => isEnabled(b)
          && b.getAttribute('data-testid') !== 'reply'
          && /^(Reply|回复|回覆|Post|发帖|發帖)$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
      return fallback[0] || null;
    })()`;

    const SUBMIT_AND_MEDIA_READY = `(()=>{
      if (!(${ATTACHMENT_READY_EXPR(segment.images.length)})) return false;
      return !!(${SUBMIT_BTN});
    })()`;

    const submitReady = await waitFor(T, SUBMIT_AND_MEDIA_READY, 20000, 400);
    let submitStable = false;
    if (submitReady) {
      await sleep(400);
      submitStable = Boolean(await evaluate(T, SUBMIT_AND_MEDIA_READY).catch(() => false));
    }
    if (!submitReady || !submitStable) {
      await clearXReplyDraft(T);
      const stopNow = await detectXPlatformAccessStop(T);
      const stopKind = stopNow ? "platform_access" : "program_defect";
      const errMsg = stopNow ? stopNow.detail : `${segLabel} 媒体未就绪或回复提交按钮仍不可用`;
      await reportReplyResult({
        segmentIndex: segment.segment_index,
        state: stopNow ? "platform_stop" : "failed",
        stopKind,
        error: errMsg,
        receipt: { phase: "wait_submit_ready", parent_url: parentUrl, stop: stopNow },
      });
      return { status: stopNow ? "platform_stop" : "failed", stop_kind: stopKind, error: errMsg };
    }

    if (!autoSubmit) {
      return {
        status: "awaiting_manual",
        stop_kind: "manual_review",
        message: `${segLabel} 正文与图片已上传就绪，请在受管 Chrome 标签页核对后手动点击回复`,
      };
    }

    const submitActivation = await activatePublishTab(T, "before_submit");
    if (!submitActivation.ok) {
      await clearXReplyDraft(T);
      const errMsg = `${segLabel} 提交前发布标签页未能激活/聚焦，未落提交意图`;
      await reportReplyResult({
        segmentIndex: segment.segment_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        receipt: { phase: "activate_submit_tab", parent_url: parentUrl, activation: submitActivation, diagnostics: await collectDiagnostics() },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg };
    }
    const preSubmitDiagnostics = await collectDiagnostics();

    // Re-snapshot all status IDs currently in the DOM right before intent/submit (handles lazily loaded ancestors).
    await snapshotStatusIds();
    const minNewPostId = [...forbiddenIds]
      .filter((id) => /^[1-9]\d{9,21}$/.test(id))
      .reduce((max, id) => (BigInt(id) > max ? BigInt(id) : max), BigInt(parentPostId));

    // Record pre-submit intent BEFORE clicking submit (point of no return).
    let intentResp;
    try {
      intentResp = await recordReplyIntent({
        segmentIndex: segment.segment_index,
        intentId: segment.intent_id,
        parentUrl,
      });
    } catch (err) {
      if (isJobCanceledError(err)) throw err;
      return {
        status: "awaiting_reconciliation",
        stop_kind: "program_defect",
        error: readableFailure(err),
      };
    }
    if (intentResp?.action === "skip" && intentResp?.published_url) {
      await clearXReplyDraft(T);
      return { status: "published", published_url: intentResp.published_url, post_id: intentResp.post_id, skipped: true };
    }

    await progress("reply_submit", `正在提交 ${segLabel}（intent=${segment.intent_id}）`);
    const stillReady = await evaluate(T, SUBMIT_AND_MEDIA_READY).catch(() => false);
    let submitClick = { dispatched: false, reason: "submit_not_ready", target: null, readings: [] };
    if (stillReady) {
      try {
        submitClick = await clickVerified(T, SUBMIT_BTN, { attempts: 3, intervalMs: 130, releaseDelayMs: 60 });
      } catch (err) {
        if (err?.code === "job_canceled" || err?.code === "tab_closed" || isJobCanceledError(err) || isTabGoneError(err)) throw err;
        submitClick = { dispatched: false, reason: "click_probe_error", target: { error: errorText(err).slice(0, 160) }, readings: [] };
      }
    }
    if (!submitClick.dispatched) {
      await clearXReplyDraft(T);
      const errMsg = `${segLabel} 已落库 intent 但提交点击未发出（${submitClick.reason}），结果未知，需先对账原 intent`;
      await reportReplyResult({
        segmentIndex: segment.segment_index,
        state: "unknown",
        stopKind: "program_defect",
        error: errMsg,
        receipt: {
          submitted: false,
          click_outcome: "not_dispatched",
          intent_recorded: true,
          intent_id: segment.intent_id,
          parent_url: parentUrl,
          activation: submitActivation,
          submit_click: compactClickResult(submitClick),
          diagnostics: await collectDiagnostics(),
        },
      });
      return { status: "awaiting_reconciliation", stop_kind: "program_defect", error: errMsg };
    }

    // From this point on, submit was clicked. Never retry; either confirm strictly-validated new reply permalink or hold unknown/reconciliation.
    let observed = null;
    let lastPostSubmitDiagnostics = null;
    let firstErrorToast = null;
    let errorToastObservations = 0;
    let sawSubmissionStateChange = false;
    const postSubmitStartedAt = Date.now();
    const deadline = Date.now() + 25000;
    const textHint = String(segment.text || "").split("\n")[0].trim().slice(0, 24);
    const minNewPostIdStr = minNewPostId.toString();
    while (Date.now() < deadline) {
      await assertTabOpen(T);
      try {
        const probe = await evaluate(T, `(()=>{
          const forbidden = new Set(${JSON.stringify([...forbiddenIds])});
          const minId = BigInt(${JSON.stringify(minNewPostIdStr)});
          const selfHandle = ${JSON.stringify(selfHandle)};
          const parentPid = ${JSON.stringify(parentPostId)};
          const validateCandidate = (href, via, inReplyTo) => {
            const m = String(href || '').match(/\\/([A-Za-z0-9_]{1,32})\\/status\\/([1-9]\\d{9,21})(?:$|[/?#])/);
            if (!m) return null;
            const handle = m[1].toLowerCase();
            const postId = m[2];
            if (forbidden.has(postId)) return null;
            try { if (BigInt(postId) <= minId) return null; } catch { return null; }
            if (selfHandle && handle !== 'i' && handle !== selfHandle) return null;
            if (inReplyTo && String(inReplyTo) !== parentPid) return null;
            return {
              url: new URL('/' + m[1] + '/status/' + postId, location.origin).href,
              postId,
              handle: handle === 'i' ? null : handle,
              via,
              inReplyTo: inReplyTo ? String(inReplyTo) : parentPid,
            };
          };

          // 1. Check toast / alert link first ("Your post was sent" -> View)
          for (const a of document.querySelectorAll('[data-testid="toast"] a[href*="/status/"], [role="alert"] a[href*="/status/"], [role="status"] a[href*="/status/"]')) {
            const c = validateCandidate(a.getAttribute('href') || '', 'toast', a.getAttribute?.('data-in-reply-to'));
            if (c) return c;
          }

          // 2. Check newly appeared reply articles strictly AFTER the focal parent article in DOM order
          const hint = ${JSON.stringify(textHint)};
          const arts = [...document.querySelectorAll('article')];
          const parentIdx = arts.findIndex(art =>
            [...art.querySelectorAll('a[href*="/status/"]')].some(l => (l.getAttribute('href') || '').includes('/status/' + parentPid))
          );
          if (parentIdx < 0) return null;
          let fallback = null;
          for (let idx = parentIdx + 1; idx < arts.length; idx++) {
            const art = arts[idx];
            const artInReplyTo = art.getAttribute?.('data-in-reply-to') || null;
            const lnks = [...art.querySelectorAll('a[href*="/status/"]')];
            for (const a of lnks) {
              const href = a.getAttribute('href') || '';
              if (!/\\/status\\/[1-9]\\d{9,21}$/.test(href)) continue;
              const c = validateCandidate(href, 'article', artInReplyTo);
              if (c) {
                if (hint && (art.innerText || '').includes(hint)) return c;
                if (!fallback) fallback = c;
              }
            }
          }
          return fallback;
        })()`);
        if (probe && probe.url && probe.postId && !forbiddenIds.has(probe.postId) && BigInt(probe.postId) > minNewPostId) {
          observed = probe;
          break;
        }
        const diag = await collectDiagnostics();
        lastPostSubmitDiagnostics = diag;
        if (Array.isArray(diag.error_toasts) && diag.error_toasts.length > 0) {
          if (!firstErrorToast) firstErrorToast = diag.error_toasts[0];
          errorToastObservations += 1;
        } else {
          errorToastObservations = 0;
        }
        const textShrink = Number.isFinite(preSubmitDiagnostics?.editor_text_length)
          && Number.isFinite(diag.editor_text_length)
          && diag.editor_text_length < preSubmitDiagnostics.editor_text_length;
        const attachmentShrink = Number.isFinite(preSubmitDiagnostics?.attachment_count)
          && Number.isFinite(diag.attachment_count)
          && diag.attachment_count < preSubmitDiagnostics.attachment_count;
        if (diag.composer_open === false || diag.submit_disabled === true || textShrink || attachmentShrink) {
          sawSubmissionStateChange = true;
        }
        if (errorToastObservations >= 3) break;
      } catch (err) {
        if (isTabGoneError(err)) throw tabClosedError(err);
      }
      await sleep(1000);
    }

    if (observed) {
      const parsed = parseXStatusUrl(observed.url);
      if (parsed && !forbiddenIds.has(parsed.postId) && BigInt(parsed.postId) > minNewPostId) {
        await clearXReplyDraft(T);
        await reportReplyResult({
          segmentIndex: segment.segment_index,
          state: "published",
          publishedUrl: parsed.url,
          receipt: {
            intent_id: segment.intent_id,
            parent_url: parentUrl,
            parent_post_id: parentPostId,
            in_reply_to_status_id: observed.inReplyTo || parentPostId,
            author_handle: observed.handle || selfHandle,
            published_url: parsed.url,
            post_id: parsed.postId,
            observed_via: observed.via,
            image_count: segment.images.length,
            text_length: segment.text.length,
          },
        });
        return { status: "published", published_url: parsed.url, post_id: parsed.postId };
      }
    }

    await clearXReplyDraft(T);
    const postStop = await detectXPlatformAccessStop(T).catch(() => null);
    const stopKind = postStop ? "platform_access" : "program_defect";
    const clickOutcome = firstErrorToast
      ? "rejected_with_error_toast"
      : sawSubmissionStateChange
        ? "state_changed_no_readback"
        : "no_state_change_after_dispatch";
    const errMsg = postStop
      ? `${segLabel} 提交后命中平台停点且未回读链接（${postStop.detail}），保持 unknown/reconciliation`
      : `${segLabel} 已点击提交但未能回读新帖永久链接（${clickOutcome}），结果未知，保持 unknown/reconciliation（禁止重复提交）`;
    await reportReplyResult({
      segmentIndex: segment.segment_index,
      state: "unknown",
      stopKind,
      error: errMsg,
      receipt: {
        submitted: true,
        click_outcome: clickOutcome,
        intent_id: segment.intent_id,
        parent_url: parentUrl,
        parent_post_id: parentPostId,
        stop: postStop,
        activation: submitActivation,
        submit_click: compactClickResult(submitClick),
        post_submit: {
          waited_ms: Date.now() - postSubmitStartedAt,
          saw_submission_state_change: sawSubmissionStateChange,
          first_error_toast: firstErrorToast,
          error_toast_observations: errorToastObservations,
        },
        pre_submit_diagnostics: preSubmitDiagnostics,
        diagnostics: lastPostSubmitDiagnostics || await collectDiagnostics(),
      },
    });
    return { status: "awaiting_reconciliation", stop_kind: stopKind, error: errMsg };
  }

  function buildXDeleteTargets(job, p) {
    const source = Array.isArray(job?.delete_targets) && job.delete_targets.length > 0
      ? job.delete_targets
      : (p.cleanup_posts && Array.isArray(p.cleanup_posts.targets) ? p.cleanup_posts.targets : []);
    return source.map((t, idx) => {
      const parsed = parseXStatusUrl(t?.permalink || t?.post_id || "");
      return {
        target_index: Number.isSafeInteger(t?.target_index) ? t.target_index : idx + 1,
        intent_id: typeof t?.intent_id === "string" ? t.intent_id : `dvp-${job?.id || 0}-xdel-${idx + 1}`,
        permalink: typeof t?.permalink === "string" && t.permalink.trim() ? t.permalink.trim() : (parsed ? parsed.url : ""),
        post_id: typeof t?.post_id === "string" && t.post_id.trim() ? t.post_id.trim() : (parsed ? parsed.postId : ""),
        thread_segment: Number.isSafeInteger(t?.thread_segment) ? t.thread_segment : null,
        operation: typeof t?.operation === "string" ? t.operation : (p.cleanup_posts?.operation || ""),
        state: typeof t?.state === "string" ? t.state : "pending",
        stop_kind: t?.stop_kind || null,
        precheck: t?.precheck || null,
        public_readback: t?.public_readback || null,
        receipt: t?.receipt || null,
        error: t?.error || null,
      };
    }).filter((t) => t.post_id && t.permalink);
  }

  async function xOembedProbe(postUrl) {
    const api = `https://publish.twitter.com/oembed?url=${encodeURIComponent(postUrl)}`;
    try {
      const res = await fetch(api, {
        method: "GET",
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(15000),
      });
      return {
        checked_at: new Date().toISOString(),
        endpoint: "publish.twitter.com/oembed",
        http_status: res.status,
        publicly_visible: res.status === 200,
        gone: res.status === 404,
      };
    } catch (err) {
      return {
        checked_at: new Date().toISOString(),
        endpoint: "publish.twitter.com/oembed",
        http_status: 0,
        publicly_visible: false,
        gone: false,
        error: readableFailure(err).slice(0, 240),
      };
    }
  }

  function xDeleteDomProbeExpr(target) {
    return `(()=>{
      const permalink = ${JSON.stringify(target.permalink)};
      const postId = ${JSON.stringify(target.post_id)};
      const visible = (n) => !!(n && n.getClientRects && n.getClientRects().length);
      const absStatus = (href) => {
        try {
          const u = new URL(href, location.origin);
          const m = u.pathname.match(/\\/([A-Za-z0-9_]{1,32})\\/status\\/([1-9]\\d{9,21})(?:\\/|$)/);
          return m ? { handle: m[1].toLowerCase(), postId: m[2], href: u.href } : null;
        } catch { return null; }
      };
      const tweetRoot = 'article[data-testid="tweet"],article';
      const legacyColumns = [...document.querySelectorAll('[data-testid="primaryColumn"]')].filter(visible);
      const columns = legacyColumns.length ? legacyColumns : [...document.querySelectorAll('main,[role="main"]')].filter(visible);
      if (columns.length !== 1) return { reason: 'delete_layout_unconfirmed', column_count: columns.length };
      const rows = [...columns[0].querySelectorAll(tweetRoot)];
      const targetRow = rows.find(row => [...row.querySelectorAll('a[href]')].some(a => {
        const st = absStatus(a.href || a.getAttribute('href') || '');
        return st && st.postId === postId;
      }));
      if (!targetRow) return { found: false, row_count: rows.length, href: location.href };
      const statusLinks = [...targetRow.querySelectorAll('a[href]')].map(a => absStatus(a.href || a.getAttribute('href') || '')).filter(Boolean);
      const targetLink = statusLinks.find(st => st.postId === postId) || null;
      const authorLink = [...targetRow.querySelectorAll('[data-testid="User-Name"] a[href], a[href]')].find(a => {
        try {
          const u = new URL(a.href || a.getAttribute('href') || '', location.origin);
          return /^\\/[A-Za-z0-9_]{1,32}\\/?$/.test(u.pathname) && !/^\\/(i|home|explore|notifications|messages|settings)/i.test(u.pathname);
        } catch { return false; }
      });
      let authorHandle = null;
      if (authorLink) {
        try { authorHandle = new URL(authorLink.href || authorLink.getAttribute('href'), location.origin).pathname.replace(/\\//g, '').toLowerCase() || null; } catch {}
      }
      const profile = document.querySelector('[data-testid="AppTabBar_Profile_Link"]');
      let selfHandle = null;
      let navCandidateCount = 0;
      let labeledProfileCount = 0;
      let unknownNavCount = 0;
      const firstPathSegment = (rawHref) => {
        let path = String(rawHref || '').split('?')[0];
        try { path = new URL(path, location.origin).pathname; } catch {}
        const segment = path.split('/').filter(Boolean)[0] || '';
        return /^[A-Za-z0-9_]{1,32}$/.test(segment) ? segment.toLowerCase() : null;
      };
      if (profile) selfHandle = firstPathSegment(profile.getAttribute('href') || '');
      if (!selfHandle) {
        const profileLabel = /profile|个人资料|個人資料|资料|資料/i;
        const reservedNavSegments = /^(?:i|home|explore|notifications|messages|settings|bookmarks|lists|jobs|premium|spaces|communities|verified-orgs-signup)$/;
        const navCandidates = [...document.querySelectorAll('nav a[href],[role="navigation"] a[href]')]
          .filter(node => visible(node))
          .map(node => ({
            label: String(node.getAttribute('aria-label') || '') + ' ' + String(node.innerText || node.textContent || ''),
            handle: firstPathSegment(node.getAttribute('href') || node.href || ''),
          }))
          .filter(item => item.handle);
        const labeledHandles = [...new Set(navCandidates.filter(item => profileLabel.test(item.label)).map(item => item.handle))];
        const unknownHandles = [...new Set(navCandidates.filter(item => !reservedNavSegments.test(item.handle)).map(item => item.handle))];
        navCandidateCount = navCandidates.length;
        labeledProfileCount = labeledHandles.length;
        unknownNavCount = unknownHandles.length;
        if (labeledHandles.length === 1) selfHandle = labeledHandles[0];
        else if (!labeledHandles.length && unknownHandles.length === 1) selfHandle = unknownHandles[0];
      }
      const caretLabel = /more|更多|操作|管理|选项|caret|ellipsis|options?/i;
      const caretBlock = /show more|显示更多|查看更多|more replies|更多回复|展开|view more/i;
      const carets = [...targetRow.querySelectorAll('[data-testid="caret"],button,[role="button"]')]
        .filter(node => visible(node) && (node.getAttribute('data-testid') === 'caret' || (() => {
          const label = ((node.getAttribute('aria-label') || '').trim() || (node.innerText || node.textContent || '').trim());
          return caretLabel.test(label) && !caretBlock.test(label);
        })()));
      return {
        found: true,
        href: location.href,
        permalink,
        post_id: postId,
        row_count: rows.length,
        row_text_len: String(targetRow.innerText || '').length,
        target_href: targetLink ? targetLink.href : null,
        target_handle: targetLink && targetLink.handle !== 'i' ? targetLink.handle : null,
        author_handle: authorHandle,
        self_handle: selfHandle,
        nav_candidate_count: navCandidateCount,
        labeled_profile_count: labeledProfileCount,
        unknown_nav_count: unknownNavCount,
        caret_count: carets.length,
      };
    })()`;
  }

  function xDeleteDomStepExpr(phase, target) {
    return `(()=>{
      const permalink = ${JSON.stringify(target.permalink)};
      const postId = ${JSON.stringify(target.post_id)};
      const visible = (n) => !!(n && n.getClientRects && n.getClientRects().length);
      const absStatus = (href) => {
        try {
          const u = new URL(href, location.origin);
          const m = u.pathname.match(/\\/([A-Za-z0-9_]{1,32})\\/status\\/([1-9]\\d{9,21})(?:\\/|$)/);
          return m ? { postId: m[2], href: u.href } : null;
        } catch { return null; }
      };
      const tweetRoot = 'article[data-testid="tweet"],article';
      const legacyColumns = [...document.querySelectorAll('[data-testid="primaryColumn"]')].filter(visible);
      const columns = legacyColumns.length ? legacyColumns : [...document.querySelectorAll('main,[role="main"]')].filter(visible);
      if (columns.length !== 1) return { reason: 'delete_layout_unconfirmed', column_count: columns.length };
      const rows = [...columns[0].querySelectorAll(tweetRoot)];
      const targetRow = rows.find(row => [...row.querySelectorAll('a[href]')].some(a => {
        const st = absStatus(a.href || a.getAttribute('href') || '');
        return st && st.postId === postId;
      }));
      if (${JSON.stringify(phase)} === 'delete_verify') {
        return targetRow ? { deleted: false, reason: 'tweet_still_present' } : { deleted: true };
      }
      if (!targetRow) return { reason: 'delete_target_missing' };
      if (${JSON.stringify(phase)} === 'delete_open') {
        const caretLabel = /more|更多|操作|管理|选项|caret|ellipsis|options?/i;
        const caretBlock = /show more|显示更多|查看更多|more replies|更多回复|展开|view more/i;
        const carets = [...targetRow.querySelectorAll('[data-testid="caret"],button,[role="button"]')]
          .filter(node => visible(node) && (node.getAttribute('data-testid') === 'caret' || (() => {
            const label = ((node.getAttribute('aria-label') || '').trim() || (node.innerText || node.textContent || '').trim());
            return caretLabel.test(label) && !caretBlock.test(label);
          })()));
        if (carets.length !== 1) return { reason: 'delete_caret_unconfirmed', caret_count: carets.length };
        carets[0].click();
        return { delete_open_clicked: true };
      }
      if (${JSON.stringify(phase)} === 'delete_pick') {
        const items = [...document.querySelectorAll('[role="menu"] [role^="menuitem"],[role="menu"] [role="button"],[role="menu"] button,[data-testid="Dropdown"] [role^="menuitem"],[data-testid="Dropdown"] [role="button"],[data-testid="Dropdown"] button')]
          .filter(visible);
        const delLabel = /^(?:删除|刪除|delete(?:\\s+post)?|remove(?:\\s+post)?|删除推文|刪除貼文)$/i;
        const hits = items.filter(node => delLabel.test((node.innerText || '').trim()) || delLabel.test(node.getAttribute('aria-label') || ''));
        if (hits.length !== 1) return { reason: 'delete_menu_item_unconfirmed', menu_count: items.length, hit_count: hits.length };
        hits[0].click();
        return { delete_pick_clicked: true };
      }
      if (${JSON.stringify(phase)} === 'delete_confirm_probe' || ${JSON.stringify(phase)} === 'delete_confirm') {
        const delRe = /删除|刪除|delete|remove/i;
        const confirms = [...document.querySelectorAll('[data-testid="confirmationSheetConfirm"],[role="alertdialog"] button,[role="alertdialog"] [role="button"],[role="dialog"] button,[role="dialog"] [role="button"]')]
          .filter(node => visible(node) && (node.getAttribute('data-testid') === 'confirmationSheetConfirm' ||
            delRe.test((node.getAttribute('aria-label') || '').trim()) || delRe.test((node.innerText || node.textContent || '').trim())));
        if (confirms.length !== 1) return { reason: 'delete_confirm_unconfirmed', confirm_count: confirms.length };
        if (${JSON.stringify(phase)} === 'delete_confirm_probe') return { delete_confirm_ready: true };
        confirms[0].click();
        return { delete_confirm_clicked: true };
      }
      return { reason: 'delete_unknown_phase' };
    })()`;
  }

  async function runXDeleteTarget(ctx, target) {
    const { tabId: T, progress, recordDeleteIntent, reportDeleteResult } = ctx;
    const label = `X 帖 ${target.post_id}`;
    if (target.state === "deleted") {
      return { status: "deleted", skipped: true, target };
    }
    if (target.state === "rejected") {
      return { status: "rejected", stop_kind: target.stop_kind || "manual_review", error: target.error || `${label} 已被正式拒绝`, target };
    }
    if (target.state === "intent_recorded" || target.state === "unknown") {
      return {
        status: "awaiting_reconciliation",
        stop_kind: target.stop_kind || "program_defect",
        error: `${label}（${target.intent_id}）已有未决删除 intent 或结果未知，禁止重复删除`,
        target,
      };
    }

    await progress("x_delete_precheck", `正在公开预检 ${label}`);
    const precheck = await xOembedProbe(target.permalink);
    if (precheck.http_status === 404) {
      const receipt = { phase: "precheck", already_deleted_before_action: true, target, precheck };
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "deleted",
        precheck,
        publicReadback: precheck,
        receipt,
      });
      return { status: "deleted", already_deleted: true, target };
    }
    if (precheck.http_status !== 200) {
      const errMsg = `${label} 公开预检未确认目标可见（http=${precheck.http_status}），证据链不足，未执行删除`;
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "failed",
        stopKind: "platform_access",
        error: errMsg,
        precheck,
        receipt: { phase: "precheck", blocked_before_delete: true, target, precheck },
      });
      return { status: "platform_stop", stop_kind: "platform_access", error: errMsg, target };
    }

    await progress("x_delete_navigate", `正在打开 ${label}：${target.permalink}`);
    const curHref = String(await evaluate(T, `location.href`).catch(() => "") || "");
    if (!curHref.includes(`/status/${target.post_id}`)) await navigateTab(T, target.permalink);
    await sleep(1800);
    const accessStop = await detectXPlatformAccessStop(T).catch(() => null);
    if (accessStop) {
      const errMsg = `${label} 命中平台访问停点：${accessStop.detail}`;
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "failed",
        stopKind: "platform_access",
        error: errMsg,
        precheck,
        receipt: { phase: "navigate", stop: accessStop },
      });
      return { status: "platform_stop", stop_kind: "platform_access", error: errMsg, target };
    }

    const probe = await evaluate(T, xDeleteDomProbeExpr(target)).catch((err) => ({ reason: "delete_probe_error", error: readableFailure(err) }));
    if (!probe || probe.reason || probe.found !== true) {
      const errMsg = `${label} 删除前无法确认唯一目标帖（${probe?.reason || "delete_target_missing"}）`;
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        precheck,
        receipt: { phase: "target_probe", probe },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg, target };
    }
    if (probe.self_handle && probe.author_handle && probe.self_handle !== probe.author_handle) {
      const errMsg = `${label} 作者 @${probe.author_handle} 与登录账号 @${probe.self_handle} 不一致，正式拒绝删除`;
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "rejected",
        stopKind: "manual_review",
        error: errMsg,
        precheck,
        receipt: { phase: "ownership", probe },
      });
      return { status: "rejected", stop_kind: "manual_review", error: errMsg, target };
    }
    if (!probe.author_handle || !probe.self_handle || probe.author_handle !== probe.self_handle) {
      const errMsg = `${label} 删除前无法交叉确认作者与登录账号一致，停止以保护非自有帖`;
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        precheck,
        receipt: { phase: "ownership", probe },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg, target };
    }

    const openStep = await evaluate(T, xDeleteDomStepExpr("delete_open", target)).catch((err) => ({ reason: "delete_open_error", error: readableFailure(err) }));
    if (openStep?.delete_open_clicked !== true) {
      const errMsg = `${label} 未确认唯一更多操作按钮（${openStep?.reason || "unexpected"}）`;
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        precheck,
        receipt: { phase: "delete_open", probe, step: openStep },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg, target };
    }
    await sleep(700);
    const pickStep = await evaluate(T, xDeleteDomStepExpr("delete_pick", target)).catch((err) => ({ reason: "delete_pick_error", error: readableFailure(err) }));
    if (pickStep?.delete_pick_clicked !== true) {
      const errMsg = `${label} 未确认唯一删除菜单项（${pickStep?.reason || "unexpected"}）`;
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        precheck,
        receipt: { phase: "delete_pick", probe, step: pickStep },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg, target };
    }
    await sleep(700);
    const confirmProbe = await evaluate(T, xDeleteDomStepExpr("delete_confirm_probe", target)).catch((err) => ({ reason: "delete_confirm_probe_error", error: readableFailure(err) }));
    if (confirmProbe?.delete_confirm_ready !== true) {
      const errMsg = `${label} 未确认唯一删除确认按钮（${confirmProbe?.reason || "unexpected"}）`;
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "failed",
        stopKind: "program_defect",
        error: errMsg,
        precheck,
        receipt: { phase: "delete_confirm_probe", probe, step: confirmProbe },
      });
      return { status: "failed", stop_kind: "program_defect", error: errMsg, target };
    }

    let intentResp;
    try {
      intentResp = await recordDeleteIntent({ targetIndex: target.target_index, intentId: target.intent_id });
    } catch (err) {
      if (isJobCanceledError(err)) throw err;
      return { status: "awaiting_reconciliation", stop_kind: "program_defect", error: readableFailure(err), target };
    }
    if (intentResp?.action === "skip") {
      return { status: "deleted", skipped: true, target };
    }

    // Point of no return starts only now: intent is durable, then exactly-one confirmation is clicked.
    await progress("x_delete_confirm", `已落库 ${label} 删除 intent（${target.intent_id}），正在点击确认删除`);
    const confirmStep = await evaluate(T, xDeleteDomStepExpr("delete_confirm", target)).catch((err) => ({ reason: "delete_confirm_error", error: readableFailure(err) }));
    if (confirmStep?.delete_confirm_clicked !== true) {
      const errMsg = `${label} 已落库删除 intent 但确认点击未成功，结果未知，需先对账原 intent`;
      const publicReadback = await xOembedProbe(target.permalink);
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "unknown",
        stopKind: "program_defect",
        error: errMsg,
        precheck,
        publicReadback,
        receipt: { phase: "delete_confirm", intent_recorded: true, probe, step: confirmStep },
      });
      return { status: "awaiting_reconciliation", stop_kind: "program_defect", error: errMsg, target };
    }

    let domGone = false;
    let verifyStep = null;
    for (let i = 0; i < 10 && !domGone; i++) {
      await sleep(1000);
      verifyStep = await evaluate(T, xDeleteDomStepExpr("delete_verify", target)).catch(() => null);
      domGone = verifyStep?.deleted === true;
    }
    let publicReadback = await xOembedProbe(target.permalink);
    for (let i = 0; i < 8 && publicReadback.http_status !== 404; i++) {
      await sleep(1200);
      publicReadback = await xOembedProbe(target.permalink);
    }
    const receipt = {
      phase: "post_delete_verify",
      intent_id: target.intent_id,
      ownership: probe,
      dom_gone: domGone,
      verify_step: verifyStep,
      confirmation_clicked: true,
    };
    if (publicReadback.http_status === 404) {
      await reportDeleteResult({
        targetIndex: target.target_index,
        state: "deleted",
        precheck,
        publicReadback,
        receipt,
      });
      return { status: "deleted", target };
    }
    const errMsg = `${label} 已点击删除确认，但公开 oembed 未回读 404（http=${publicReadback.http_status}），结果未知，需人工核查原 intent`;
    await reportDeleteResult({
      targetIndex: target.target_index,
      state: "unknown",
      stopKind: "program_defect",
      error: errMsg,
      precheck,
      publicReadback,
      receipt,
    });
    return { status: "awaiting_reconciliation", stop_kind: "program_defect", error: errMsg, target };
  }

  async function runXDeleteCleanup(ctx) {
    const { job, p, progress } = ctx;
    const targets = buildXDeleteTargets(job, p);
    const completed = [];
    if (!targets.length) return { state: "completed", message: "无 X 删除目标", delete_summary: { total_targets: 0, completed_targets: [] } };
    for (const target of targets) {
      if (target.state === "deleted") {
        completed.push({ target_index: target.target_index, post_id: target.post_id, skipped: true });
        continue;
      }
      const res = await runXDeleteTarget(ctx, target);
      if (res.status === "deleted") {
        completed.push({ target_index: target.target_index, post_id: target.post_id, skipped: Boolean(res.skipped || res.already_deleted) });
        continue;
      }
      const summary = {
        total_targets: targets.length,
        completed_targets: completed,
        stopped_at_target: target.target_index,
        stop_kind: res.stop_kind || "program_defect",
      };
      if (res.status === "awaiting_reconciliation") {
        return { state: "awaiting_reconciliation", stop_kind: res.stop_kind || "program_defect", error: res.error, message: res.error, delete_summary: summary };
      }
      if (res.status === "platform_stop") {
        return { state: "awaiting_manual", stop_kind: "platform_access", error: res.error, message: res.error, delete_summary: summary };
      }
      return { state: "failed", stop_kind: res.stop_kind || "program_defect", error: res.error, message: res.error, delete_summary: summary };
    }
    await progress("x_delete_done", `X 删除/清理目标 ${completed.length}/${targets.length} 已完成公开 404 回读`);
    return {
      state: "completed",
      message: `X 删除/清理目标 ${completed.length}/${targets.length} 已完成公开 404 回读`,
      delete_summary: { total_targets: targets.length, completed_targets: completed },
    };
  }

  async function runXReplyChain(ctx, rootParentUrl) {
    const { tabId: T, p, job, autoSubmit, progress, recordReplyIntent, reportReplyResult } = ctx;
    const rootParsed = parseXStatusUrl(rootParentUrl);
    if (!rootParsed) {
      return {
        state: "awaiting_reconciliation",
        stop_kind: "program_defect",
        error: `无效的 X 父帖 URL：${rootParentUrl || "(空)"}`,
        message: "无法解析父帖 URL，保持待对账状态",
      };
    }

    const segments = buildXReplySegments(job, p);
    const replyMode = p.reply_mode === "parent" ? "parent" : "chain";
    const expectedHandle = extractXHandle(rootParsed.url);
    let currentParent = rootParsed;
    const ancestorIds = new Set([rootParsed.postId]);
    for (const s of segments) {
      if (s.post_id) ancestorIds.add(String(s.post_id));
      const sp = s.published_url ? parseXStatusUrl(s.published_url) : null;
      if (sp) ancestorIds.add(sp.postId);
    }
    const completed = [];

    for (const seg of segments) {
      if (seg.state === "published" && seg.published_url) {
        const segParsed = parseXStatusUrl(seg.published_url);
        completed.push({ segment_index: seg.segment_index, thread_segment: seg.thread_segment, published_url: seg.published_url, skipped: true });
        if (segParsed) ancestorIds.add(segParsed.postId);
        if (replyMode === "chain" && segParsed) currentParent = segParsed;
        continue;
      }

      const targetParent = replyMode === "parent" ? rootParsed : currentParent;
      ancestorIds.add(targetParent.postId);
      const res = await runXReplySegment({
        tabId: T,
        segment: seg,
        parentUrl: targetParent.url,
        parentPostId: targetParent.postId,
        rootPostId: rootParsed.postId,
        ancestorIds: [...ancestorIds],
        expectedHandle,
        autoSubmit,
        progress,
        recordReplyIntent,
        reportReplyResult,
      });

      if (res.status === "published") {
        const segParsed = parseXStatusUrl(res.published_url);
        completed.push({
          segment_index: seg.segment_index,
          thread_segment: seg.thread_segment,
          published_url: res.published_url,
          skipped: Boolean(res.skipped),
        });
        if (segParsed) ancestorIds.add(segParsed.postId);
        if (replyMode === "chain" && segParsed) currentParent = segParsed;
        continue;
      }

      const summary = {
        root_parent_url: rootParsed.url,
        reply_mode: replyMode,
        total_segments: segments.length,
        completed_segments: completed,
        stopped_at_segment: seg.segment_index,
        stop_kind: res.stop_kind || "program_defect",
      };
      if (res.status === "awaiting_reconciliation") {
        return {
          state: "awaiting_reconciliation",
          published_url: rootParsed.url,
          stop_kind: res.stop_kind || "program_defect",
          error: res.error,
          message: res.error,
          reply_summary: summary,
        };
      }
      if (res.status === "platform_stop") {
        return {
          state: "awaiting_manual",
          published_url: rootParsed.url,
          stop_kind: "platform_access",
          error: res.error,
          message: res.error,
          reply_summary: summary,
        };
      }
      if (res.status === "awaiting_manual") {
        return {
          state: "awaiting_manual",
          published_url: rootParsed.url,
          stop_kind: "manual_review",
          message: res.message,
          reply_summary: summary,
        };
      }
      return {
        state: "failed",
        published_url: rootParsed.url,
        stop_kind: res.stop_kind || "program_defect",
        error: res.error,
        message: res.error,
        reply_summary: summary,
      };
    }

    const lastUrl = completed.at(-1)?.published_url || rootParsed.url;
    return {
      state: "published",
      published_url: rootParsed.url,
      message: `X reply_chain ${completed.length}/${segments.length} 段已全部发布（末段：${lastUrl}）`,
      reply_summary: {
        root_parent_url: rootParsed.url,
        reply_mode: replyMode,
        total_segments: segments.length,
        completed_segments: completed,
      },
    };
  }

  async function runXPublish(ctx) {
    const { tabId: T, p, job, schedule, autoSubmit, progress, reportRootPublished } = ctx;
    const segments = buildXReplySegments(job, p);
    const hasReplyChain = segments.length > 0;
    const isReplyChainOnly = p.mode === "reply_chain" || (!p.video && Boolean(p.parent_url));

    if (isReplyChainOnly) {
      return runXReplyChain(ctx, p.parent_url);
    }

    // If this is a resumed video_with_reply_chain job whose root post was already confirmed, skip root!
    if (hasReplyChain && job?.published_url && parseXStatusUrl(job.published_url)) {
      await progress("x_root_skip", `X 视频主帖已发布（${job.published_url}），直接续接 reply_chain`);
      return runXReplyChain(ctx, job.published_url);
    }

    const X_EDITOR_SELECTOR = '[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"],textarea';
    const X_COMPOSER_SCOPE = `(()=>{
      const editorSelector = ${JSON.stringify(X_EDITOR_SELECTOR)};
      const visible = (el) => !!(el && typeof el.getClientRects === 'function' && el.getClientRects().length);
      const visibleEditor = (root) => {
        if (!root || typeof root.querySelectorAll !== 'function') return null;
        return [...root.querySelectorAll(editorSelector)].find(visible) || null;
      };
      const dialogs = [...document.querySelectorAll('[role=dialog],[data-testid="sheetDialog"]')].filter(visible);
      for (const d of dialogs) {
        if (visibleEditor(d)) return d;
      }
      const inlineBox = visibleEditor(document);
      if (inlineBox) {
        return inlineBox.closest('[data-testid="inline_reply_offscreen"], form, section, [role="region"]')
          || inlineBox.parentElement?.parentElement?.parentElement
          || document.body;
      }
      return null;
    })()`;
    const X_COMPOSER_EDITOR = `(()=>{
      const scope = (${X_COMPOSER_SCOPE});
      if (!scope) return null;
      const visible = (el) => !!(el && typeof el.getClientRects === 'function' && el.getClientRects().length);
      return [...scope.querySelectorAll(${JSON.stringify(X_EDITOR_SELECTOR)})].find(visible) || null;
    })()`;
    const X_COMPOSER_FILE_INPUT = `(()=>{
      const scope = (${X_COMPOSER_SCOPE});
      if (!scope) return null;
      const inputs = [...scope.querySelectorAll('input[type=file]')];
      const acceptOf = (input) => String(input.getAttribute?.('accept') || input.accept || '').toLowerCase();
      const testidOf = (input) => String(input.getAttribute?.('data-testid') || '').toLowerCase();
      const mediaCapable = (accept) => /(image|video|mp4|quicktime|webm|mov|m4v|mpeg|ogg)/.test(accept);
      return inputs.find((input) => acceptOf(input).includes('video'))
        || inputs.find((input) => acceptOf(input).includes('mp4'))
        || inputs.find((input) => testidOf(input) === 'fileinput')
        || inputs.find((input) => mediaCapable(acceptOf(input)))
        || null;
    })()`;
    const X_COMPOSER_READY = `(()=>{
      const editor = (${X_COMPOSER_EDITOR});
      const fileInput = (${X_COMPOSER_FILE_INPUT});
      return !!(editor && fileInput);
    })()`;
    const X_COMPOSER_DIAGNOSTICS = `(()=>{
      const visible = (el) => !!(el && typeof el.getClientRects === 'function' && el.getClientRects().length);
      const scope = (${X_COMPOSER_SCOPE});
      const editorSelector = ${JSON.stringify(X_EDITOR_SELECTOR)};
      const dialogs = [...document.querySelectorAll('[role=dialog],[data-testid="sheetDialog"]')];
      const roleDialogs = [...document.querySelectorAll('[role=dialog]')];
      const sheetDialogs = [...document.querySelectorAll('[data-testid="sheetDialog"]')];
      const editors = [...document.querySelectorAll(editorSelector)];
      const fileInputs = [...document.querySelectorAll('input[type=file]')];
      const tag = (el) => String(el?.tagName || '').toLowerCase();
      return {
        href: String(location.href || ''),
        dialog_count: dialogs.length,
        visible_dialog_count: dialogs.filter(visible).length,
        role_dialog_count: roleDialogs.length,
        visible_role_dialog_count: roleDialogs.filter(visible).length,
        sheet_dialog_count: sheetDialogs.length,
        visible_sheet_dialog_count: sheetDialogs.filter(visible).length,
        visible_textbox_count: editors.filter((el) => visible(el) && el.getAttribute?.('role') === 'textbox').length,
        visible_textarea_count: editors.filter((el) => visible(el) && tag(el) === 'textarea').length,
        visible_editor_count: editors.filter(visible).length,
        composer_found: !!scope,
        file_inputs: fileInputs.map((input, index) => ({
          index,
          accept: String(input.getAttribute?.('accept') || input.accept || '').slice(0, 160),
          data_testid: input.getAttribute?.('data-testid') || null,
          in_composer: !!(scope && typeof scope.contains === 'function' && scope.contains(input)),
        })),
      };
    })()`;
    const collectXComposerDiagnostics = async () => evaluate(T, X_COMPOSER_DIAGNOSTICS).catch((err) => ({
      diagnostic_error: errorText(err).slice(0, 160),
    }));
    const xComposerError = async (base) => {
      const diagnostics = await collectXComposerDiagnostics();
      return new Error(`${base}；诊断快照=${JSON.stringify(diagnostics)}`);
    };

    const ready = await waitFor(T, `(${X_COMPOSER_READY}) || /\\/login/.test(location.href)`, 25000);
    if (!ready) throw await xComposerError("X 发帖弹窗加载超时");
    if (await evaluate(T, `/\\/login/.test(location.href) || !(${X_COMPOSER_EDITOR})`)) {
      return { state: "awaiting_manual", stop_kind: "platform_access", message: "X 未登录，请在受管 Chrome 标签页登录 @ymtuanlive 后重试" };
    }

    await progress("fields", "正在填入 X 完整随帖正文并上传 X 版视频");
    await focusEnd(T, X_COMPOSER_EDITOR);
    await typeLines(T, p.text || "");
    await sleep(300);
    if (String(p.text || "").trim()) {
      const written = await evaluate(T, `(()=>{
        const editor = (${X_COMPOSER_EDITOR});
        if (!editor) return '';
        return String(editor.innerText || editor.textContent || editor.value || '').trim();
      })()`);
      if (!written) throw await xComposerError("X 正文写入后回读为空");
    }
    await setFiles(T, X_COMPOSER_FILE_INPUT, [p.video]);
    await sleep(2500);

    if (schedule) {
      const opened = await evaluate(T, `(()=>{const d=(${X_COMPOSER_SCOPE}); if(!d) return false;
        const b=[...d.querySelectorAll('button')].find(b=>/预排期|排期帖子|Schedule/i.test(b.getAttribute('aria-label')||''));
        if(!b) return false; b.click(); return true})()`);
      if (opened && await waitFor(T, `[...document.querySelectorAll('[role=dialog]')].some(d=>d.querySelector('input[type=time]'))`, 8000)) {
        const pad = (v) => String(v).padStart(2, "0");
        const wd = "日一二三四五六"[new Date(schedule.y, schedule.m - 1, schedule.d).getDay()];
        const wantAria = `${schedule.y}年${schedule.m}月${schedule.d}日星期${wd}`;
        await evaluate(T, `(async()=>{
          const sched=[...document.querySelectorAll('[role=dialog]')].find(d=>d.querySelector('input[type=time]'));
          if(!sched) return;
          const dayBtn=[...sched.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')===${JSON.stringify(wantAria)});
          if(dayBtn) dayBtn.click();
        })()`);
        await sleep(500);
        await evaluate(T, `(()=>{
          const sched=[...document.querySelectorAll('[role=dialog]')].find(d=>d.querySelector('input[type=time]'));
          const ti=sched && sched.querySelector('input[type=time]');
          if(!ti) return;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(ti,'${pad(schedule.hh)}:${pad(schedule.mm)}');
          ti.dispatchEvent(new Event('input',{bubbles:true})); ti.dispatchEvent(new Event('change',{bubbles:true}));
          const ok=[...sched.querySelectorAll('button')].find(b=>/^(安排表|Schedule|Confirm|确认)$/i.test((b.innerText||'').trim()));
          if(ok) ok.click();
        })()`);
        await sleep(1000);
      }
    }

    await progress("wait_upload", "等待 X 视频上传处理完成");
    await waitUpload(T, `(()=>{const d=(${X_COMPOSER_SCOPE}); if(!d) return true; return !(/Uploading|上传中|处理中/.test(d.innerText||'') || !!d.querySelector('[role=progressbar]'))})()`, progress);

    if (!autoSubmit) {
      return { state: "awaiting_manual", stop_kind: "manual_review", message: "X 随帖正文与视频已上传就绪，请在标签页核对后点「发帖」" };
    }

    await progress("submit", "正在提交 X 帖文");
    const submitBtn = `(()=>{const d=(${X_COMPOSER_SCOPE}); if(!d) return null;
      return [...d.querySelectorAll('[data-testid="tweetButton"],[data-testid="tweetButtonInline"],button')].find(b=>b.getClientRects().length && !b.disabled && /^(发帖|发布|Post|安排表|Schedule)$/i.test((b.innerText||b.getAttribute('aria-label')||'').trim()))||null})()`;
    if (!await click(T, submitBtn)) {
      return { state: "awaiting_manual", stop_kind: "program_defect", message: "未找到 X 可点击的发帖按钮，请切到标签页手动点发" };
    }
    const closed = await waitFor(T, `(()=>{
      const editor = (${X_COMPOSER_EDITOR});
      if (!editor) return true;
      const scope = (${X_COMPOSER_SCOPE});
      const busy = !!(scope && (/Uploading|上传中|处理中/.test(scope.innerText || '') || scope.querySelector('[role=progressbar]')));
      const text = String(editor.innerText || editor.textContent || editor.value || '').trim();
      return !text && !busy;
    })()`, 20000);
    if (!closed) {
      return { state: "awaiting_manual", stop_kind: "platform_access", message: "已点 X 发帖但弹窗未关闭，请切到标签页核对是否受限" };
    }
    if (schedule) {
      return { state: "published", message: `X 已完成定时排期（${schedule.text}）` };
    }
    await sleep(3000);
    const firstLine = String(p.text || "").split("\n")[0].trim().slice(0, 24);
    const postedUrl = await evaluate(T, `(()=>{
      const arts=[...document.querySelectorAll('article')];
      const hit=arts.find(a=>(a.innerText||'').includes(${JSON.stringify(firstLine)}));
      const lnk=hit && [...hit.querySelectorAll('a[href]')].map(x=>x.getAttribute('href')).find(h=>/\\/status\\/\\d+$/.test(h||''));
      return lnk ? new URL(lnk, location.origin).href : null;
    })()`);

    if (!hasReplyChain) {
      return { state: "published", published_url: postedUrl, message: postedUrl ? `X 已发布：${postedUrl}` : "X 已提交发帖" };
    }
    if (!postedUrl || !parseXStatusUrl(postedUrl)) {
      return {
        state: "awaiting_reconciliation",
        stop_kind: "program_defect",
        error: "X 视频主帖已提交但未能回读永久链接，保持待对账状态，禁止重复发主帖；请对账主帖 URL 后再续接 reply_chain",
        message: "X 视频主帖已提交但未能回读永久链接，待对账后继续",
      };
    }
    await reportRootPublished(postedUrl);
    return runXReplyChain(ctx, postedUrl);
  }

  async function runX(ctx) {
    const targets = buildXDeleteTargets(ctx.job, ctx.p);
    let publishOutcome = null;
    if (ctx.p.mode !== "delete_posts") {
      publishOutcome = await runXPublish(ctx);
      if (!targets.length) return publishOutcome;
      if (publishOutcome.state !== "published") return publishOutcome;
    }
    if (!targets.length) {
      return publishOutcome || { state: "failed", error: "X 删除任务缺少目标", message: "X 删除任务缺少目标" };
    }
    const deleteOutcome = await runXDeleteCleanup(ctx);
    if (deleteOutcome.state === "completed" && publishOutcome) {
      return {
        ...publishOutcome,
        message: `${publishOutcome.message || "发布完成"}；${deleteOutcome.message}`,
        delete_summary: deleteOutcome.delete_summary,
      };
    }
    if (deleteOutcome.state !== "completed" && publishOutcome?.published_url && !deleteOutcome.published_url) {
      return { ...deleteOutcome, published_url: publishOutcome.published_url };
    }
    return deleteOutcome;
  }

  const adapters = {
    bilibili: { url: "https://member.bilibili.com/platform/upload/video/frame", run: runBilibili },
    channels: { url: "https://channels.weixin.qq.com/platform/post/create", run: runChannels },
    youtube: { url: "https://www.youtube.com/upload", run: runYoutube },
    x: { url: "https://x.com/compose/post", resolveUrl: resolveXInitialUrl, run: runX },
  };

  async function createWindowTab(url) {
    if (!chrome.windows?.create) throw new Error("当前扩展环境不支持创建受管 Chrome 窗口");
    const win = await chrome.windows.create({ url, focused: false });
    const tab = win?.tabs?.find((t) => Number.isSafeInteger(t.id)) || win?.tabs?.[0];
    if (tab && Number.isSafeInteger(tab.id)) return tab;
    throw new Error("受管 Chrome 新窗口已创建，但未返回可用标签页");
  }

  async function createPublishTab(url) {
    let normalWindows = [];
    if (chrome.windows?.getAll) {
      normalWindows = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
    }
    if (normalWindows.length === 0) return createWindowTab(url);
    try {
      return await chrome.tabs.create({ url, active: false });
    } catch (err) {
      if (!/no current window/i.test(errorText(err))) throw err;
      return createWindowTab(url);
    }
  }

  function create({ engine, pairingToken, reloading, cancelProbeMs = 5000 }) {
    let busy = false;
    let activeJobId = null;
    let lastError = null;
    let lastErrorAt = null;
    let normalWindowCount = null;

    async function refreshWindowCount() {
      if (typeof chrome === "undefined" || !chrome.windows?.getAll) return normalWindowCount;
      try {
        normalWindowCount = (await chrome.windows.getAll({ windowTypes: ["normal"] })).length;
      } catch {}
      return normalWindowCount;
    }

    async function call(token, data) {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        signal: AbortSignal.timeout(12000),
        headers: { "Content-Type": "application/json", "X-YM-Extension-Pairing": token },
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        let detail = "";
        try {
          const body = await res.json();
          detail = body?.error || body?.message || "";
        } catch {}
        const err = new Error(detail ? `dvp_http_${res.status}: ${detail}` : `dvp_http_${res.status}`);
        err.status = res.status;
        throw err;
      }
      return res.json();
    }

    function noteError(err) {
      lastError = readableFailure(err).slice(0, 240);
      lastErrorAt = new Date().toISOString();
    }

    async function finishFailed(token, job, err, tabId) {
      const message = readableFailure(err);
      await call(token, {
        action: "finish",
        id: job.id,
        lease: job.lease,
        state: "failed",
        error: message,
        message,
        result: { tab_id: tabId, platform: job.platform, outer_error: true },
      });
    }

    function watchJobCancellation(token, job) {
      let stopped = false;
      const promise = (async () => {
        while (!stopped) {
          await new Promise((r) => setTimeout(r, cancelProbeMs));
          if (stopped || activeJobCancelError) return;
          try {
            await call(token, { action: "probe", id: job.id, lease: job.lease });
          } catch (err) {
            if (!stopped && isJobCanceledError(err)) {
              signalJobCancellation(jobCanceledError(err));
              return;
            }
          }
        }
      })();
      return {
        promise,
        stop() {
          stopped = true;
        },
      };
    }

    async function poll() {
      if (engine() !== "chrome" || busy || reloading()) return;
      busy = true;
      activeJobCancelError = null;
      let tabId = null;
      let token = null;
      let job = null;
      let cancellationWatcher = null;
      let drainQueue = false;
      try {
        await refreshWindowCount();
        token = await pairingToken();
        if (!token || reloading()) return;
        const claimed = await call(token, { action: "claim" });
        job = claimed?.job || null;
        if (!job || !Number.isSafeInteger(job.id)) return;
        activeJobId = job.id;
        drainQueue = true;

        const adapter = adapters[job.platform];
        const progress = (step, message) =>
          call(token, { action: "progress", id: job.id, lease: job.lease, step, message }).catch((err) => {
            if (isJobCanceledError(err)) throw jobCanceledError(err);
          });
        const reportRootPublished = (publishedUrl) =>
          call(token, { action: "x_root_published", id: job.id, lease: job.lease, published_url: publishedUrl }).catch((err) => {
            if (isJobCanceledError(err)) throw jobCanceledError(err);
            throw err;
          });
        const recordReplyIntent = ({ segmentIndex, intentId, parentUrl }) =>
          call(token, {
            action: "x_reply_intent",
            id: job.id,
            lease: job.lease,
            segment_index: segmentIndex,
            intent_id: intentId,
            parent_url: parentUrl,
          }).catch((err) => {
            if (isJobCanceledError(err)) throw jobCanceledError(err);
            throw err;
          });
        const reportReplyResult = ({ segmentIndex, state, stopKind, publishedUrl, error, receipt }) =>
          call(token, {
            action: "x_reply_segment_result",
            id: job.id,
            lease: job.lease,
            segment_index: segmentIndex,
            state,
            stop_kind: stopKind || null,
            published_url: publishedUrl || null,
            error: error || null,
            receipt: receipt || null,
          }).catch((err) => {
            if (isJobCanceledError(err)) throw jobCanceledError(err);
            throw err;
          });
        const recordDeleteIntent = ({ targetIndex, intentId }) =>
          call(token, {
            action: "x_delete_intent",
            id: job.id,
            lease: job.lease,
            target_index: targetIndex,
            intent_id: intentId,
          }).catch((err) => {
            if (isJobCanceledError(err)) throw jobCanceledError(err);
            throw err;
          });
        const reportDeleteResult = ({ targetIndex, state, stopKind, error, precheck, publicReadback, receipt }) =>
          call(token, {
            action: "x_delete_target_result",
            id: job.id,
            lease: job.lease,
            target_index: targetIndex,
            state,
            stop_kind: stopKind || null,
            error: error || null,
            precheck: precheck || null,
            public_readback: publicReadback || null,
            receipt: receipt || null,
          }).catch((err) => {
            if (isJobCanceledError(err)) throw jobCanceledError(err);
            throw err;
          });

        if (!adapter) {
          await call(token, { action: "finish", id: job.id, lease: job.lease, state: "failed", error: `未知平台：${job.platform}` });
          return;
        }

        const initialUrl = typeof adapter.resolveUrl === "function" ? adapter.resolveUrl(job) : adapter.url;
        cancellationWatcher = watchJobCancellation(token, job);
        const tab = await createPublishTab(initialUrl);
        tabId = tab.id;
        if (activeJobCancelError) throw activeJobCancelError;
        await refreshWindowCount();
        const ledger = globalThis.YangmaoTabLedger;
        if (ledger && ledger.open) {
          await ledger.open(tabId, {
            lane: "daily-video-publish",
            key: job.id,
            url: initialUrl,
            windowId: tab.windowId,
            retention: "in_progress",
          }).catch(() => {});
          if (ledger.use) await ledger.use(tabId).catch(() => {});
        }
        await progress("tab_opened", `已打开 ${job.platform} 发布页，等待加载`);
        await sleep(2500);

        let outcome;
        let canceled = false;
        try {
          outcome = await adapter.run({
            tabId,
            job,
            p: normalizePlatformPayload(job.platform, job.payload),
            schedule: parseSchedule(job.schedule),
            autoSubmit: Boolean(job.auto_submit),
            progress,
            reportRootPublished,
            recordReplyIntent,
            reportReplyResult,
            recordDeleteIntent,
            reportDeleteResult,
          });
        } catch (err) {
          if (isJobCanceledError(err)) {
            canceled = true;
            outcome = { state: "canceled", error: readableFailure(err), message: readableFailure(err) };
          } else {
            const message = readableFailure(err);
            outcome = { state: "failed", error: message, message: `执行异常：${message}` };
          }
        } finally {
          if (cancellationWatcher) cancellationWatcher.stop();
          await detach(tabId);
          if (ledger && ledger.annotate) {
            await ledger.annotate(tabId, {
              retention: outcome?.state === "published" || outcome?.state === "canceled" ? "terminal" : "awaiting_manual",
              status: outcome?.state || "failed",
            }).catch(() => {});
          }
        }
        if (canceled) return;
        if (!outcome) {
          outcome = { state: "failed", error: "平台适配器未返回执行结果", message: "平台适配器未返回执行结果" };
        }
        // 已全自动发布成功并拿到回执时关闭受管发布标签（随用随关）；awaiting_manual / awaiting_reconciliation / failed 保留标签页给站主接手。
        if (outcome.state === "published" && outcome.published_url) {
          await chrome.tabs.remove(tabId).catch(() => {});
        }
        await call(token, {
          action: "finish",
          id: job.id,
          lease: job.lease,
          state: outcome.state || "failed",
          published_url: outcome.published_url || null,
          error: outcome.error || null,
          message: outcome.message || "",
          result: {
            tab_id: tabId,
            platform: job.platform,
            auto_submit: Boolean(job.auto_submit),
            stop_kind: outcome.stop_kind || null,
            reply_summary: outcome.reply_summary || null,
            delete_summary: outcome.delete_summary || null,
          },
        });
      } catch (err) {
        noteError(err);
        if (tabId !== null) await detach(tabId);
        if (token && job && Number.isSafeInteger(job.id) && job.lease && !isJobCanceledError(err)) {
          await finishFailed(token, job, err, tabId).catch((finishErr) => noteError(finishErr));
        }
      } finally {
        if (cancellationWatcher) cancellationWatcher.stop();
        activeJobId = null;
        busy = false;
        if (drainQueue) {
          setTimeout(() => { void poll().catch(() => {}); }, 500);
        }
      }
    }

    return {
      poll,
      busy: () => busy,
      diagnostics: () => ({
        busy,
        active_job_id: activeJobId,
        last_error: lastError,
        last_error_at: lastErrorAt,
        normal_window_count: normalWindowCount,
      }),
    };
  }

  const api = {
    create,
    parseSchedule,
    parseXStatusUrl,
    normalizePlatformPayload,
    adapters,
    _test: {
      waitUpload,
      createPublishTab,
      isTabGoneError,
      isJobCanceledError,
      isIntentConflictError,
      resolveXInitialUrl,
      buildXReplySegments,
      buildXDeleteTargets,
      xOembedProbe,
      xDeleteDomProbeExpr,
      xDeleteDomStepExpr,
      runXDeleteCleanup,
      runXReplyChain,
      runXPublish,
      sleep,
    },
  };
  globalThis.YangmaoDailyVideoPublish = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
