// 资料员公开网页截图通道:工作台 shot_create 冻结受管身份后把请求写进
// desktop_browser_shot_requests,本通道按心跳轮询 shot-jobs
// next→claim→chrome.debugger 截图→finish。截图只走受管工作台窗口里
// 的现有标签(或请求指定的公开网址标签),debugger 会话与发布取证共用
// 同一所有权记账(debuggerSessions),不并行占用;为请求新建的临时
// 标签无论成败都关闭,既有标签一律保留。
(() => {
  const ORIGIN = "http://127.0.0.1:8774";
  const ENDPOINT = ORIGIN + "/api/browser-routing/shot-jobs";
  const SHOT_B64_MAX = 23 * 1024 * 1024;
  const TAB_WAIT_MS = 25000;

  // 与服务端 public_web_url 同规则的公开网址校验:扩展侧先挡,服务端复核。
  // 只认 http/https、无凭据、非本机/内网主机名、非私网或保留 IP。
  function publicHttpUrl(raw) {
    if (typeof raw !== "string") return false;
    const s = raw.trim();
    if (!s || s.length > 2048 || s.includes("@")) return false;
    const m = /^https?:\/\/([^/?#]*)/i.exec(s);
    if (!m) return false;
    const authority = m[1];
    if (!authority) return false;
    let host;
    if (authority.startsWith("[")) {
      const end = authority.indexOf("]");
      if (end < 0) return false;
      host = authority.slice(1, end);
    } else {
      host = authority.split(":")[0];
    }
    if (!host) return false;
    const lower = host.toLowerCase();
    if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")
      || lower.endsWith(".internal") || lower.endsWith(".lan") || lower.endsWith(".home")
      || lower.endsWith(".corp") || lower.endsWith(".home.arpa")) return false;
    const bare = host.split("%")[0];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(bare)) {
      const o = bare.split(".").map(Number);
      if (o.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
      const [a, b, c] = o;
      const blocked = a === 0 || a === 10 || a === 127
        || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
        || (a === 192 && b === 0 && c === 2) || (a === 198 && (b === 18 || b === 19))
        || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)
        || a >= 224;
      if (blocked) return false;
    } else if (bare.includes(":")) {
      // IPv6 字面量:只挡明确非公开形状,映射 IPv4 复用 IPv4 规则。
      const h = bare.toLowerCase();
      const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
      if (mapped) return publicHttpUrl("http://" + mapped[1] + "/");
      if (h === "::" || h === "::1" || h.startsWith("fe80:") || h.startsWith("fe90:")
        || h.startsWith("fea0:") || h.startsWith("feb0:") || h.startsWith("fc")
        || h.startsWith("fd") || h.startsWith("ff") || h.startsWith("2001:db8:")) return false;
    }
    return true;
  }

  // 规范化比较:去掉 hash,URL 实例归一化后再比,容忍结尾斜杠差异。
  function samePageUrl(a, b) {
    try {
      const ua = new URL(a), ub = new URL(b);
      ua.hash = ""; ub.hash = "";
      if (ua.href === ub.href) return true;
      const strip = u => u.href.replace(/\/+$/, "");
      return strip(ua.href) === strip(ub.href);
    } catch { return false; }
  }

  function create({ engine, identity, pairingToken, runtime, reloading, debuggerSessions, workWindow }) {
    let busy = false;

    async function call(token, body, timeoutMs) {
      const rt = await runtime();
      const response = await fetch(ENDPOINT, {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs || 10000),
        headers: {
          "Content-Type": "application/json",
          "X-YM-Extension-Pairing": token,
        },
        body: JSON.stringify({ ...body, runtime: rt }),
      });
      let result = null;
      try { result = await response.json(); } catch {}
      if (!response.ok) {
        const detail = result && typeof result.error === "string" ? result.error : "";
        throw Error("shot_jobs_http_" + response.status + (detail ? ":" + detail.slice(0, 120) : ""));
      }
      return result;
    }

    function waitTabComplete(tabId) {
      return new Promise(resolve => {
        const timer = setTimeout(() => { cleanup(); resolve(false); }, TAB_WAIT_MS);
        const onUpdated = (id, info) => {
          if (id === tabId && info.status === "complete") { cleanup(); resolve(true); }
        };
        const poll = setInterval(async () => {
          try {
            const t = await chrome.tabs.get(tabId);
            if (t && t.status === "complete") { cleanup(); resolve(true); }
          } catch { cleanup(); resolve(false); }
        }, 500);
        const cleanup = () => {
          clearTimeout(timer); clearInterval(poll);
          chrome.tabs.onUpdated.removeListener(onUpdated);
        };
        chrome.tabs.onUpdated.addListener(onUpdated);
      });
    }

    async function capture(tabId) {
      await debuggerSessions.acquire(tabId, "screenshot");
      try {
        let shot;
        try {
          shot = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot",
            { format: "png", fromSurface: true, captureBeyondViewport: false });
        } catch {
          shot = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot",
            { format: "png", fromSurface: false, captureBeyondViewport: false });
        }
        const data = shot && typeof shot.data === "string" ? shot.data : "";
        if (!data || data.length < 32 || data.length > SHOT_B64_MAX) {
          throw Error("截图数据为空或超过大小上限");
        }
        return data;
      } finally {
        try { await debuggerSessions.release(tabId, "screenshot"); } catch {}
      }
    }

    async function poll() {
      if (busy || reloading()) return;
      const eng = engine && engine();
      // 截图链只接受受管 Chrome:Edge/Firefox 不进入截图轮询。
      if (eng !== "chrome") return;
      busy = true;
      let claimedId = null;
      let who = null;
      let createdTabId = null;
      try {
        const ids = await identity.fields();
        const token = await pairingToken();
        if (!token) return;
        who = { engine: eng, instance_id: ids.instance_uuid, profile_id: ids.profile_tag };
        const next = await call(token, { action: "next", ...who });
        const req = next && next.request;
        if (!req || !Number.isSafeInteger(req.id)) return;
        const claimed = await call(token, { action: "claim", id: req.id, ...who });
        const job = claimed && claimed.request;
        if (!job || job.id !== req.id) return;
        claimedId = job.id;

        const wantUrl = typeof job.requested_url === "string" && job.requested_url.trim()
          ? job.requested_url.trim() : null;
        if (wantUrl && !publicHttpUrl(wantUrl)) {
          await call(token, { action: "finish", id: job.id, ...who, ok: false,
            error: "请求的网址不是公开 http/https 页面" }, 30000);
          claimedId = null;
          return;
        }

        const win = await workWindow();
        let tab = null;
        if (wantUrl) {
          tab = (win.tabs || []).find(t => typeof t.url === "string" && samePageUrl(t.url, wantUrl))
            || (win.tabs || []).find(t => typeof t.pendingUrl === "string" && samePageUrl(t.pendingUrl, wantUrl));
          if (!tab) {
            const created = await chrome.tabs.create({ windowId: win.id, url: wantUrl, active: true });
            createdTabId = created && Number.isSafeInteger(created.id) ? created.id : null;
            if (createdTabId == null) throw Error("临时标签创建失败");
            tab = created;
            await waitTabComplete(createdTabId);
            const fresh = await chrome.tabs.get(createdTabId).catch(() => null);
            if (fresh) tab = fresh;
          }
        } else {
          tab = (win.tabs || []).find(t => t.active)
            || (win.tabs || []).find(t => typeof t.url === "string" && t.url.startsWith("http"));
        }
        if (!tab || !Number.isSafeInteger(tab.id)) throw Error("受管窗口里没有可截图的标签");
        const tabId = tab.id;

        const pageUrl = typeof tab.url === "string" ? tab.url : "";
        if (!publicHttpUrl(pageUrl)) {
          await call(token, { action: "finish", id: job.id, ...who, ok: false, tab_id: tabId,
            error: "当前标签页不是公开网页(" + pageUrl.slice(0, 120) + ")" }, 30000);
          claimedId = null;
          return;
        }

        let data;
        try {
          data = await capture(tabId);
        } catch (e) {
          await call(token, { action: "finish", id: job.id, ...who, ok: false, tab_id: tabId,
            error: String((e && e.message) || e).slice(0, 300) }, 30000);
          claimedId = null;
          return;
        }

        // 截图后复核最终地址:页面可能重定向到内网,此时如实失败不交图。
        const finalTab = await chrome.tabs.get(tabId).catch(() => null);
        const finalUrl = finalTab && typeof finalTab.url === "string" ? finalTab.url : pageUrl;
        if (!publicHttpUrl(finalUrl)) {
          await call(token, { action: "finish", id: job.id, ...who, ok: false, tab_id: tabId,
            error: "页面最终地址不是公开网页(" + finalUrl.slice(0, 120) + ")" }, 30000);
          claimedId = null;
          return;
        }

        await call(token, {
          action: "finish", id: job.id, ...who, ok: true, tab_id: tabId,
          source_url: finalUrl, captured_at: new Date().toISOString(),
          mime: "image/png", data_base64: data,
        }, 30000);
        claimedId = null;
      } catch (e) {
        if (claimedId != null && who) {
          const token = await pairingToken().catch(() => null);
          if (token) {
            await call(token, { action: "finish", id: claimedId, ...who, ok: false,
              error: String((e && e.message) || e).slice(0, 300) }, 30000).catch(() => {});
          }
        }
      } finally {
        if (createdTabId != null) {
          try { await chrome.tabs.remove(createdTabId); } catch {}
        }
        busy = false;
      }
    }

    return { poll, busy: () => busy };
  }

  globalThis.YangmaoScreenshotTransport = { create, publicHttpUrl };
})();
