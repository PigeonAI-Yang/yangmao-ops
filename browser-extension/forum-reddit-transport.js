// 论坛/Reddit 受管 Chrome 采集传输层：服务端授单→扩展串行领取→只读打开页面→
// 页面内 DOM 提取→交回原件。车道使用一个普通、可见、角落小窗；采集标签用完即关。
(() => {
  const ENDPOINT = "http://127.0.0.1:8774/api/forum-reddit-intake";
  const WORKBENCH = "http://127.0.0.1:8774/browser-extension";
  const LANE = "forum-reddit";
  const ANCHOR_URL = WORKBENCH + "/reader-blank#ym-lane-" + LANE;

  function create({engine, pairingToken, waiting, reloading, stops}) {
    let busy = false;

    async function call(token, body) {
      const response = await fetch(ENDPOINT, {
        method: "POST", signal: AbortSignal.timeout(12000),
        headers: {"Content-Type": "application/json", "X-YM-Extension-Pairing": token},
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("forum_reddit_http_" + response.status);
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

    function networkStop(tabId) {
      const entry = stops.get(tabId);
      if (!entry || !entry.reason) return null;
      return {reason: entry.reason, http_status: entry.http_status, endpoint: entry.endpoint, network: entry.network || null};
    }

    async function execute(tabId, documentId, func, args) {
      const target = documentId ? {tabId, documentIds: [documentId]} : {tabId, frameIds: [0]};
      const [entry] = await chrome.scripting.executeScript({target, func, args}).catch(error => [null, error]);
      if (!entry || entry.error) throw new Error("forum_reddit_eval_failed");
      if (documentId && entry.documentId !== documentId) throw new Error("forum_reddit_document_changed");
      return entry.result;
    }

    async function probe(tabId) {
      return execute(tabId, null, () => ({
        href: location.href,
        ready: document.readyState,
        text: (document.body && document.body.innerText || "").length,
        forum: Boolean(document.querySelector("tr.topic-list-item,.topic-list-item,div.cell.item,article,#topic")),
        reddit: Boolean(document.querySelector("shreddit-post,a[href*='/comments/']")),
      }), []);
    }

    async function navigateExtract(tabId, windowId, url, kind, mode, deadline, windowStartMs, expansionStepMs, ownerKey) {
      await chrome.windows.update(windowId, {state: "normal", focused: true}).catch(() => {});
      await chrome.tabs.update(tabId, {url, active: true});
      if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.annotate === "function")
        await globalThis.YangmaoTabLedger.annotate(tabId, {url, windowId}, {expectedLane: LANE, expectedKey: ownerKey}).catch(() => {});
      let lastText = -1, stagnant = 0, documentId = null;
      const navDeadline = Math.min(Date.parse(deadline), Date.now() + (kind === "reddit" ? 35000 : 25000));
      for (;;) {
        const stop = networkStop(tabId);
        if (stop) throw Object.assign(new Error("forum_reddit_access_stop"), {accessStop: true, stopEvidence: stop});
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (!tab) throw new Error("forum_reddit_tab_lost");
        if (tab.url && /^https:\/\//.test(tab.url) && !tab.pendingUrl) {
          try {
            const state = await probe(tabId);
            if (state && state.href) {
              if (state.text === lastText) stagnant += 1; else {stagnant = 0; lastText = state.text;}
              const targetSeen = mode === "topic" || state.forum || state.reddit;
              // 空版块/删除帖同样是有效证据：先给框架水合机会，文本稳定后也绑定文档，
              // 不把「没有目标卡片」误报成超时。访问停点仍由 networkStop/extract 裁决。
              if (state.ready === "complete" && state.text > 120 && (targetSeen || stagnant >= 6)) {
                const [doc] = await chrome.scripting.executeScript({
                  target: {tabId, frameIds: [0]}, func: () => 1,
                }).catch(() => [null]);
                if (!doc || !doc.documentId) throw new Error("forum_reddit_document_unbound");
                documentId = doc.documentId;
                break;
              }
              if (stagnant === 10) {
                // 冻结渲染实证后的恢复纪律：先激活窗/标签，再继续等；永不缩到屏外。
                await chrome.windows.update(windowId, {state: "normal", focused: true}).catch(() => {});
                await chrome.tabs.update(tabId, {active: true}).catch(() => {});
              }
            }
          } catch {}
        }
        if (Date.now() >= navDeadline) throw new Error("forum_reddit_hydration_timeout");
        await waiting(650);
      }
      let expansion = null;
      if (mode === "listing" && (kind === "reddit" || /(^|\.)linux\.do$/.test(new URL(url).hostname))) {
        expansion = await execute(tabId, documentId, globalThis.YangmaoForumReddit.expandInPage,
          [kind, windowStartMs || 0, kind === "reddit" ? 120 : 8, expansionStepMs]).catch(() => null);
      }
      const result = await execute(tabId, documentId, globalThis.YangmaoForumReddit.extractInPage, [kind, mode]);
      if (!result || typeof result !== "object") throw new Error("forum_reddit_empty_extract");
      result.document_id = documentId;
      if (expansion) result.expansion = expansion;
      if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.annotate === "function")
        await globalThis.YangmaoTabLedger.annotate(tabId, {url: result.final_url || result.url || url, document_id: documentId, windowId},
          {expectedLane: LANE, expectedKey: ownerKey}).catch(() => {});
      return result;
    }

    function timeOf(item) {
      const ms = Date.parse(item && item.active_at || "");
      return Number.isFinite(ms) ? ms : null;
    }

    function windowItems(items, startMs, endMs) {
      return items.filter(item => {
        const at = timeOf(item);
        return at === null || (at >= startMs && at <= endMs);
      });
    }

    function windowProven(items, startMs) {
      for (let i = items.length - 1; i >= 0; i--) {
        const at = timeOf(items[i]);
        if (at !== null) return at <= startMs;
      }
      return false;
    }

    function pageUrl(base, page, kind) {
      try {
        const u = new URL(base);
        u.searchParams.set(kind === "forum" && u.hostname.endsWith("v2ex.com") ? "p" : "page", String(page));
        return u.href;
      } catch { return base; }
    }

    async function collect(packet, tabId, windowId, ownerKey) {
      const kind = packet.kind;
      const startMs = Date.parse(packet.window && packet.window.start);
      const endMs = Date.parse(packet.window && packet.window.end);
      const deadlineMs = Date.parse(packet.deadline);
      const interval = Math.max(0, Number(packet.collect && packet.collect.request_interval_seconds) || 0) * 1000;
      const pages = [];
      const seenPages = new Set();
      const seenItems = new Set();
      const items = [];
      const capture = {
        schema: "yangmao-forum-reddit-intake-v1",
        source_id: packet.source_id,
        source_kind: kind,
        community: kind === "reddit" ? packet.source_id : undefined,
        initial_url: packet.url,
        final_url: packet.url,
        observed_at: new Date().toISOString(),
        readonly: true,
        window: packet.window,
        pages,
      };
      async function open(url, mode) {
        if (Date.now() >= deadlineMs) throw new Error("forum_reddit_time_budget");
        const expansionStepMs = kind === "reddit" ? Math.max(1200, interval) : 900;
        const page = await navigateExtract(tabId, windowId, url, kind, mode, packet.deadline, startMs, expansionStepMs, ownerKey);
        pages.push(page);
        capture.final_url = page.final_url || page.url || url;
        if (page.stop) throw Object.assign(new Error("forum_reddit_access_stop"), {
          accessStop: true, stopEvidence: page.stop, partialCapture: capture,
        });
        return page;
      }

      const listingLimit = kind === "reddit" ? 1 : Math.max(1, Number(packet.collect.forum_page_limit) || 1);
      const detailLimit = kind === "reddit" ?
        Math.max(0, Number(packet.collect.reddit_topic_limit) || 0) :
        Math.max(0, Number(packet.collect.forum_topic_limit) || 0);
      let url = packet.url;
      for (let pageNo = 1; pageNo <= listingLimit; pageNo++) {
        if (seenPages.has(url)) break;
        seenPages.add(url);
        if (pages.length) await waiting(interval);
        const listing = await open(url, "listing");
        const batch = (kind === "reddit" ? listing.posts : listing.items) || [];
        for (const item of batch) {
          if (!item || !item.url || seenItems.has(item.url)) continue;
          seenItems.add(item.url);
          items.push(item);
        }
        if (kind === "reddit") break;
        if (windowProven(items, startMs)) break;
        url = listing.next_url && !seenPages.has(listing.next_url) ? listing.next_url : pageUrl(packet.url, pageNo + 1, kind);
      }

      const selected = windowItems(items, startMs, endMs).slice(0, detailLimit);
      let bodies = 0;
      for (const item of selected) {
        if (Date.now() >= deadlineMs) break;
        await waiting(interval);
        try {
          const detail = await open(item.url, "topic");
          if ((detail.body || "").trim() || detail.post) bodies += 1;
        } catch (error) {
          if (error && error.accessStop) throw error;
          pages.push({page_kind: "topic", url: item.url, observed_at: new Date().toISOString(),
            error: String(error && error.message || error).slice(0, 180)});
        }
      }
      const unknown = items.filter(item => timeOf(item) === null).length;
      const proven = windowProven(items, startMs);
      capture[kind === "reddit" ? "posts" : "items"] = windowItems(items, startMs, endMs);
      capture.coverage = {
        listed: items.length,
        selected: selected.length,
        bodies,
        pages: pages.length,
        window_proven: proven,
        missing_time_or_identity: unknown,
        state: proven && bodies >= Math.min(selected.length, detailLimit) ? "sampled" : "partial",
        reason: proven ? "window_oldest_item_before_start" : "page_or_time_limit_before_window_start",
      };
      if (kind === "reddit") {
        capture.coverage.reported_replies = windowItems(items, startMs, endMs)
          .reduce((sum, item) => sum + (Number(item.reported_replies) || 0), 0);
      }
      return capture;
    }

    async function run(token, job, browser) {
      const packet = job.packet;
      const lease = job.lease;
      let winId = null, tabId = null, finish = null;
      const previousFocus = await chrome.windows.getLastFocused().catch(() => null);
      try {
        if (!packet || typeof packet.url !== "string" || !/^https:\/\//.test(packet.url) ||
            !["forum", "reddit"].includes(packet.kind)) throw new Error("forum_reddit_packet_invalid");
        winId = await laneWindow();
        if (!Number.isSafeInteger(winId)) throw new Error("forum_reddit_lane_window_unavailable");
        await chrome.windows.update(winId, {state: "normal"}).catch(() => {});
        const tab = await chrome.tabs.create({windowId: winId, url: "about:blank", active: true});
        if (!tab || !Number.isSafeInteger(tab.id)) throw new Error("forum_reddit_tab_unavailable");
        tabId = tab.id;
        if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.open === "function") {
          await globalThis.YangmaoTabLedger.open(tabId, {lane: LANE, key: String(job.id), url: "about:blank",
            windowId: winId, retention: "in_progress"}).catch(() => {});
          if (typeof globalThis.YangmaoTabLedger.use === "function") await globalThis.YangmaoTabLedger.use(tabId).catch(() => {});
        }
        stops.set(tabId, null);
        const capture = await collect(packet, tabId, winId, String(job.id));
        finish = {outcome: "capture", capture};
      } catch (error) {
        finish = {
          outcome: error && error.accessStop ? "stop" : "failed",
          reason: String(error && error.message || error).slice(0, 180),
          detail: error && error.stopEvidence ? {stop_evidence: error.stopEvidence} : {},
          ...(error && error.partialCapture ? {capture: error.partialCapture} : {}),
        };
      } finally {
        if (tabId !== null) stops.delete(tabId);
        if (Number.isSafeInteger(winId) && Number.isSafeInteger(tabId)) {
          if (globalThis.YangmaoTabLedger && typeof globalThis.YangmaoTabLedger.release === "function")
            await globalThis.YangmaoTabLedger.release(tabId).catch(() => {});
          const options = {created: true, windowId: winId, expectedLane: LANE, expectedKey: String(job.id),
            urls: ["about:blank", packet.url], reason: finish && (finish.reason || finish.outcome)};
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
      // 只读采集重发 finish 不会产生第二次平台写；本地服务瞬时重启/断连时
      // 在原单租约内做有界补交。服务端按 received/failed 幂等吸收重复回执。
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

  globalThis.YangmaoForumRedditTransport = {create};
})();
