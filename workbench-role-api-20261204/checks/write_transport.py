import io
content = '''// X 帖子后台指标只读回采——传输层(classic worker 全局
// YangmaoPostMetricsTransport)。架构逐字对齐 x-list-transport:
// 服务端是唯一业务时钟(授单/到点/串行/过窗结算都在服务端),
// 扩展只按单张工作指令只读一篇已锁定的原帖并把指标交回。
// 绝不采首页/时间线,绝不写平台,绝不用公开统计冒充后台。
(() => {
  const endpoint = "http://127.0.0.1:8774/api/x-post-metrics";
  const stopReasons = { 401: "x_login_required", 403: "x_forbidden", 429: "x_safety_cooldown" };

  function create({ engine, pairingToken, reloading, tabLedger }) {
    let busy = false;

    async function call(token, body) {
      const response = await fetch(endpoint, { method: "POST", signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json", "X-YM-Extension-Pairing": token }, body: JSON.stringify(body) });
      if (!response.ok) throw Error(`x_post_metrics_http_${response.status}`);
      return response.json();
    }

    async function inject(tabId, func, args) {
      const [entry] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
      return entry?.result;
    }

    async function run(token, job) {
      const packet = job.packet;
      const lease = job.lease;
      const deadline = Date.parse(job.deadline);
      let tabId = null;
      let finish;
      const assertWindow = () => {
        if (!Number.isFinite(deadline) || Date.now() >= deadline) throw new Error("metrics_window_closed");
      };
      // 本单专属网络停点:只盯本标签的 x.com 主文档与子请求,
      // 主文档级与 401/403 立即停;子请求 429 只停受影响的一步。
      let netStop = null;
      const listener = info => {
        if (info.tabId !== tabId || netStop) return;
        const reason = stopReasons[info.statusCode];
        if (!reason) return;
        if (info.type === "main_frame" || info.statusCode !== 429) netStop = { reason, http_status: info.statusCode };
      };
      try {
        if (packet?.readonly !== true || typeof packet.permalink !== "string" ||
            !/^\\d{15,20}$/.test(packet.status_id) || packet.account !== "@ymtuanlive") {
          throw new Error("metrics_packet_unconfirmed");
        }
        assertWindow();
        const win = await chrome.windows.create({ type: "normal", url: "about:blank", focused: false });
        if (win.incognito || !Number.isSafeInteger(win.id)) throw new Error("metrics_window_unconfirmed");
        const tabs = await chrome.tabs.query({ windowId: win.id });
        const initial = tabs.length === 1 ? tabs[0] : null;
        if (!initial || initial.incognito) throw new Error("metrics_tab_unconfirmed");
        tabId = initial.id;
        chrome.webRequest.onHeadersReceived.addListener(listener,
          { urls: ["https://x.com/*"], types: ["main_frame", "xmlhttprequest"] }, ["responseHeaders"]);
        if (tabLedger) {
          await tabLedger.open(tabId, { lane: "x-post-metrics", key: job.id, url: "about:blank",
            windowId: win.id, retention: "in_progress" }).catch(() => {});
          await tabLedger.use(tabId).catch(() => {});
        }
        // 直航锁定的 permalink:不经过首页/时间线,不采关注停点所涉页面。
        await chrome.tabs.update(tabId, { url: packet.permalink });
        if (tabLedger) await tabLedger.annotate(tabId, { url: packet.permalink }).catch(() => {});
        // 有界等待目标帖呈现;每次注入都重新核验页面归属与停点。
        let reading = null;
        for (let round = 0; round < 24; round++) {
          assertWindow();
          if (netStop) throw Object.assign(new Error(netStop.reason), { accessStop: netStop.reason });
          const result = await inject(tabId, globalThis.YangmaoPostMetrics.readPermalink, [packet]);
          if (result?.stop) throw Object.assign(new Error(result.stop), { accessStop: result.stop });
          if (result?.permalink === packet.permalink && result?.status_id === packet.status_id) { reading = result; break; }
          if (result && result.reason && result.reason !== "post_not_rendered" && result.reason !== "primary_column_unconfirmed") {
            finish = { outcome: "failed", reason: result.reason, detail: result.detail || null };
            break;
          }
          await new Promise(r => setTimeout(r, 750));
        }
        if (!finish && !reading) finish = { outcome: "failed", reason: "post_not_rendered_in_window" };
        // analytics 详情页:只有 permalink 页证实存在作者可见入口才去,
        // 详情页 DOM 无现行证据,读不到如实记原因,绝不编造。
        if (!finish && reading) {
          const href = reading.metrics?.analytics_href;
          if (href && reading.metrics.impressions === null) {
            assertWindow();
            await chrome.tabs.update(tabId, { url: href });
            let detail = null;
            for (let round = 0; round < 16; round++) {
              assertWindow();
              if (netStop) throw Object.assign(new Error(netStop.reason), { accessStop: netStop.reason });
              const result = await inject(tabId, globalThis.YangmaoPostMetrics.readAnalyticsDetail, [packet]);
              if (result?.stop) throw Object.assign(new Error(result.stop), { accessStop: result.stop });
              if (result && !result.reason) { detail = result; break; }
              if (result?.reason && result.reason !== "analytics_target_changed") break;
              await new Promise(r => setTimeout(r, 750));
            }
            if (detail?.impressions != null) {
              reading.metrics.impressions = detail.impressions;
              reading.metrics.impressions_source = "analytics_detail_page";
              delete reading.metrics.impressions_unavailable;
              reading.evidence.detail_state = detail.detail_state;
            } else if (detail) {
              reading.evidence.detail_state = detail.detail_state;
              reading.evidence.detail_excerpt = detail.excerpt?.slice(0, 400) || null;
              if (!reading.metrics.impressions_unavailable) {
                reading.metrics.impressions_unavailable = "analytics_detail_" + detail.detail_state;
              }
            } else {
              if (!reading.metrics.impressions_unavailable) {
                reading.metrics.impressions_unavailable = "analytics_detail_not_rendered";
              }
            }
          }
          finish = { outcome: "capture", capture: reading };
        }
      } catch (error) {
        finish = {
          outcome: error?.accessStop ? "stop" : "failed",
          reason: String(error?.message || error).slice(0, 180),
        };
      }
      // 收尾:回执被服务端真实记账才关闭;停点单是取证现场保留,
      // 与名单采集同一矩阵;记账未确认保留待人工。
      let settled = false, settledClose = false;
      try {
        const result = await call(token, { action: "finish", id: job.id, lease, ...finish });
        settled = result && result.ok === true && !result.idempotent;
        if (settled && finish.outcome === "capture" && tabId !== null) {
          settledClose = await closeFinishedWorkTab(tabId, null, null, packet.permalink).catch(() => false);
          if (settledClose && tabLedger) await tabLedger.unregister(tabId).catch(() => {});
        }
      } finally {
        if (tabId !== null && tabLedger) {
          await tabLedger.release(tabId).catch(() => {});
          if (!settledClose) {
            const outcome = finish?.outcome || "interrupted";
            if (settled && outcome !== "stop") {
              const closed = await tabLedger.closeOwned(tabId, { closeWindowIfSole: true }).catch(() => null);
              if (!closed?.closed) await tabLedger.retain(tabId, `metrics_${outcome}_close_failed`).catch(() => {});
            } else {
              const reason = settled ? `metrics_${outcome}` : `metrics_${outcome}_unrecorded`;
              await tabLedger.retain(tabId, reason, "evidence").catch(() => {});
            }
          }
        }
      }
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const next = await call(token, { action: "next" });
        if (!Number.isSafeInteger(next.job?.id) || reloading()) return;
        const id = next.job.id;
        const claimed = await call(token, { action: "claim", id });
        if (claimed.job?.id === id && typeof claimed.job.lease === "string" && claimed.job.lease) {
          await run(token, claimed.job);
        }
      } finally {
        busy = false;
      }
    }

    return { poll, busy: () => busy };
  }

  globalThis.YangmaoPostMetricsTransport = { create };
})();
'''
io.open(r"J:\PigeonYang\yangmao-ops\browser-extension-xmetrics\x-post-metrics-transport.js", "w", encoding="utf-8", newline="\n").write(content)
print("transport written, lines:", content.count(chr(10)))
