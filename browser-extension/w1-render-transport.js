// W1 官方源受管 Chrome 渲染传输层：服务端授单→扩展串行领取→只读打开
// 静态抓取只能得到 JS shell 的单个官方页→等待 DOM 稳定→交回标题、正文、
// 最终 URL 与渲染后 HTML。车道不做登录、点击、表单或任何平台写操作。
(() => {
  const ENDPOINT = "http://127.0.0.1:8774/api/w1-render-intake";
  const WORKBENCH = "http://127.0.0.1:8774/browser-extension";
  const LANE = "w1-render";
  const ANCHOR_URL = WORKBENCH + "/reader-blank#ym-lane-" + LANE;

  function create({engine, pairingToken, waiting, reloading}) {
    let busy = false;

    async function call(token, body) {
      const response = await fetch(ENDPOINT, {
        method: "POST", signal: AbortSignal.timeout(12000),
        headers: {"Content-Type": "application/json", "X-YM-Extension-Pairing": token},
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("w1_render_http_" + response.status);
      return response.json();
    }

    async function geometry() {
      let display = {bounds: {left: 0, top: 0, width: 1920, height: 1080}};
      try {
        const displays = await chrome.system.display.getInfo();
        display = displays.find(d => !d.isPrimary) || displays[0] || display;
      } catch {}
      const width = 800, height = 600;
      const b = display.bounds || display;
      return {
        width, height,
        left: Math.max(b.left, Math.min(b.left + b.width - width, b.left + b.width - width - 24)),
        top: Math.max(b.top, Math.min(b.top + b.height - height, b.top + b.height - height - 24)),
      };
    }

    async function laneWindow() {
      const windows = await chrome.windows.getAll({populate: true}).catch(() => []);
      for (const win of windows) {
        if (!win || win.type !== "normal" || win.incognito) continue;
        const anchor = (win.tabs || []).find(tab => typeof tab.url === "string" && tab.url.startsWith(ANCHOR_URL));
        if (anchor) return win.id;
      }
      try {
        const g = await geometry();
        const win = await chrome.windows.create({
          url: ANCHOR_URL, type: "normal", focused: false, state: "normal",
          width: g.width, height: g.height, left: g.left, top: g.top,
        });
        const anchor = win && win.tabs && win.tabs[0];
        if (win && Number.isSafeInteger(win.id) && anchor && Number.isSafeInteger(anchor.id) &&
            globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.open === "function") {
          await globalThis.YangmaoTabLedger.open(anchor.id, {
            lane: LANE, key: "window-anchor", url: ANCHOR_URL, windowId: win.id, retention: "continuation",
          }).catch(() => {});
        }
        return win && Number.isSafeInteger(win.id) ? win.id : null;
      } catch {
        return null;
      }
    }

    async function execute(tabId, documentId, func, args) {
      const target = documentId ? {tabId, documentIds: [documentId]} : {tabId, frameIds: [0]};
      const [entry] = await chrome.scripting.executeScript({target, func, args}).catch(() => [null]);
      if (!entry || entry.error) throw new Error("w1_render_eval_failed");
      if (documentId && entry.documentId !== documentId) throw new Error("w1_render_document_changed");
      return entry.result;
    }

    async function probe(tabId) {
      return execute(tabId, null, () => ({
        href: location.href,
        ready: document.readyState,
        text: (document.body && (document.body.innerText || document.body.textContent) || "").replace(/\s+/g, " ").trim().length,
      }), []);
    }

    async function navigateRender(tabId, windowId, packet, deadline, ownerKey) {
      await chrome.windows.update(windowId, {state: "normal", focused: true}).catch(() => {});
      await chrome.tabs.update(tabId, {url: packet.url, active: true});
      if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.annotate === "function")
        await globalThis.YangmaoTabLedger.annotate(tabId, {url: packet.url, windowId}, {expectedLane: LANE, expectedKey: ownerKey}).catch(() => {});
      const render = packet.render || {};
      const stableNeed = Math.max(2, Math.min(8, Number(render.stable_rounds) || 3));
      const budget = Math.max(10000, Math.min(90000, Number(render.wait_timeout_ms) || 45000));
      const navDeadline = Math.min(Date.parse(deadline), Date.now() + budget);
      let lastText = -1, stagnant = 0, documentId = null;
      for (;;) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab) throw new Error("w1_render_tab_lost");
        if (tab.url && /^https:\/\//.test(tab.url) && !tab.pendingUrl) {
          try {
            const state = await probe(tabId);
            if (state && state.href) {
              if (state.text === lastText) stagnant += 1; else {stagnant = 0; lastText = state.text;}
              const enoughStable = state.text >= 120 && stagnant >= stableNeed;
              const substantiveNow = state.text >= 1200 && stagnant >= 1;
              // 空壳也给足水合时间；稳定约 24 秒仍无正文才取证交回，
              // 让服务端按「渲染后正文仍不足」保留 partial，而不是伪造 read。
              const blankSettled = stagnant >= 32;
              if (state.ready === "complete" && (enoughStable || substantiveNow || blankSettled)) {
                const [doc] = await chrome.scripting.executeScript({
                  target: {tabId, frameIds: [0]}, func: () => 1,
                }).catch(() => [null]);
                if (!doc || !doc.documentId) throw new Error("w1_render_document_unbound");
                documentId = doc.documentId;
                break;
              }
              if (stagnant === 12) {
                await chrome.windows.update(windowId, {state: "normal", focused: true}).catch(() => {});
                await chrome.tabs.update(tabId, {active: true}).catch(() => {});
              }
            }
          } catch {}
        }
        if (Date.now() >= navDeadline) throw new Error("w1_render_hydration_timeout");
        await waiting(750);
      }
      const result = await execute(tabId, documentId, globalThis.YangmaoW1Render.extractInPage, [packet]);
      if (!result || typeof result !== "object") throw new Error("w1_render_empty_extract");
      result.document_id = documentId;
      if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.annotate === "function")
        await globalThis.YangmaoTabLedger.annotate(tabId, {url: result.final_url || packet.url, document_id: documentId, windowId},
          {expectedLane: LANE, expectedKey: ownerKey}).catch(() => {});
      return result;
    }

    async function run(token, job, browser) {
      const packet = job.packet;
      const lease = job.lease;
      let winId = null, tabId = null, finish = null, finalUrl = packet && packet.url;
      const previousFocus = await chrome.windows.getLastFocused().catch(() => null);
      try {
        if (!packet || packet.schema !== "yangmao-w1-render-request-v1" || packet.readonly !== true ||
            typeof packet.url !== "string" || !/^https:\/\//.test(packet.url) ||
            typeof packet.group_id !== "string" || !packet.group_id) throw new Error("w1_render_packet_invalid");
        winId = await laneWindow();
        if (!Number.isSafeInteger(winId)) throw new Error("w1_render_lane_window_unavailable");
        await chrome.windows.update(winId, {state: "normal"}).catch(() => {});
        const tab = await chrome.tabs.create({windowId: winId, url: "about:blank", active: true});
        if (!tab || !Number.isSafeInteger(tab.id)) throw new Error("w1_render_tab_unavailable");
        tabId = tab.id;
        if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.open === "function") {
          await globalThis.YangmaoTabLedger.open(tabId, {lane: LANE, key: String(job.id), url: "about:blank",
            windowId: winId, retention: "in_progress"}).catch(() => {});
          if (typeof globalThis.YangmaoTabLedger.use === "function") await globalThis.YangmaoTabLedger.use(tabId).catch(() => {});
        }
        const capture = await navigateRender(tabId, winId, packet, job.deadline, String(job.id));
        finalUrl = capture.final_url || finalUrl;
        finish = {outcome: "capture", capture};
      } catch (error) {
        finish = {
          outcome: "failed",
          reason: String(error && error.message || error).slice(0, 180),
          detail: {},
        };
      } finally {
        if (Number.isSafeInteger(winId) && Number.isSafeInteger(tabId)) {
          if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.release === "function")
            await globalThis.YangmaoTabLedger.release(tabId).catch(() => {});
          const options = {created: true, windowId: winId, expectedLane: LANE, expectedKey: String(job.id),
            urls: ["about:blank", packet && packet.url, finalUrl].filter(Boolean), reason: finish && (finish.reason || finish.outcome)};
          if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.finishAuto === "function")
            await globalThis.YangmaoTabLedger.finishAuto(tabId, options).catch(() => {});
          else {
            const live = await chrome.tabs.get(tabId).catch(() => null);
            if (live && live.windowId === winId && !live.pinned && !live.incognito) await chrome.tabs.remove(tabId).catch(() => {});
          }
        }
        if (previousFocus && Number.isSafeInteger(previousFocus.id) && previousFocus.id !== winId)
          await chrome.windows.update(previousFocus.id, {focused: true}).catch(() => {});
      }
      // 服务端按 received/failed 幂等吸收重复回执；本地服务瞬时重启/断连时
      // 在原单租约内做有界补交。渲染车道没有平台写操作，重发 finish 无写副作用。
      let delivered = false;
      for (let attempt = 0; attempt < 3 && !delivered; attempt++) {
        try {
          await call(token, {action: "finish", id: job.id, lease, browser, ...finish});
          delivered = true;
        } catch {
          if (attempt < 2) await waiting(1200 * (attempt + 1));
        }
      }
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const next = await call(token, {action: "next"});
        if (!Number.isSafeInteger(next.job && next.job.id) || reloading()) return;
        const id = next.job.id;
        const browser = await globalThis.YangmaoDesktopIdentity.caller(engine());
        const claimed = await call(token, {action: "claim", browser, id});
        if (claimed.job && claimed.job.id === id && typeof claimed.job.lease === "string" && claimed.job.lease)
          await run(token, claimed.job, browser);
      } catch {} finally {
        busy = false;
      }
    }

    return {poll, busy: () => busy, diagnostics: () => ({lane: LANE, busy})};
  }

  globalThis.YangmaoW1RenderTransport = {create};
})();
