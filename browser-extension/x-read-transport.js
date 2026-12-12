// 读页面扫描传输层（item 275）：服务端 /api/x-read-scan 下单→领取→执行→交回。
// 生命周期与窗口纪律照 x-list-transport 同族形状：lane 窗口屏内角落 800x600、
// 不抢焦点、回读几何断言熔断、用完即关（Chrome 自然收窗）。纯读取——不点不写。
(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/x-read-scan";

  function create({engine, pairingToken, waiting, reloading, stops}) {
    // lane 窗口几何: 与 x-list-transport 同一纪律（屏外物理证死、minimized 引擎死亡）。
    async function laneWindowGeometry() {
      const width = 800, height = 600;
      function cornerCandidates(d, vw, vh) {
        const { left, top } = d.bounds, w = d.bounds.width, h = d.bounds.height;
        return [
          { left: left + w - vw - 24, top: top + h - vh - 64, screen: d },
          { left: left + w - vw - 24, top: top + 24, screen: d },
          { left: left + 24, top: top + h - vh - 64, screen: d },
          { left: left + 24, top: top + 24, screen: d },
        ].filter(c => {
          const cx = c.left + vw / 2, cy = c.top + vh / 2;
          return cx >= left + 20 && cx <= left + w - 20 && cy >= top + 20 && cy <= top + h - 20;
        });
      }
      let displays = [];
      try { displays = await chrome.system.display.getInfo(); } catch {}
      if (displays.length) {
        const ordered = [...displays].sort((a, b) => (a.isPrimary ? 1 : 0) - (b.isPrimary ? 1 : 0));
        for (const d of ordered) {
          const c = cornerCandidates(d, width, height);
          if (c.length) return c[0];
        }
      }
      return { left: 1072, top: 416, width, height };
    }

    let busy = false;

    async function call(token, body) {
      const response = await fetch(endpoint, {method: "POST", signal: AbortSignal.timeout(8000), headers: {
        "Content-Type": "application/json", "X-YM-Extension-Pairing": token,
      }, body: JSON.stringify(body)});
      if (!response.ok) throw new Error("read_scan_http_" + response.status);
      return response.json();
    }

    async function run(token, job) {
      const lease = job.lease;
      const packet = job.packet;
      const deadline = Date.parse(job.deadline);
      let win = null, tabId = null;
      let finish = null;
      try {
        if (!packet || typeof packet.url !== "string" || !packet.url.startsWith("https://x.com/") ||
            !["status_verify", "timeline_scan"].includes(packet.kind)) {
          throw new Error("read_scan_packet_invalid");
        }
        const geo = await laneWindowGeometry();
        win = await chrome.windows.create({type: "normal", url: "about:blank", focused: false, incognito: false,
          state: "normal", left: geo.left, top: geo.top, width: 800, height: 600});
        if (!win || win.incognito || !Number.isSafeInteger(win.id)) throw new Error("read_scan_window_unavailable");
        const rb = await chrome.windows.get(win.id);
        if (!rb || rb.state !== "normal" || Math.abs((rb.left ?? 0) - geo.left) > 96 || Math.abs((rb.top ?? 0) - geo.top) > 96) {
          try { await chrome.windows.remove(win.id); } catch {}
          throw new Error("read_scan_window_geometry_rejected");
        }
        const [tab] = win.tabs || [];
        if (!tab || !Number.isSafeInteger(tab.id)) throw new Error("read_scan_tab_unavailable");
        tabId = tab.id;
        stops.set(tabId, null);

        // 访问停点守卫: 登录墙/验证码/cooldown 由共享 inspect 在导航后判读,
        // 判定证据（可见文本片段）随回执落账——站长 12-12 要件: 没快照的结论不算数。
        function networkStop() {
          const entry = stops.get(tabId);
          if (!entry || !entry.reason) return null;
          return {reason: entry.reason, http_status: entry.http_status, endpoint: entry.endpoint};
        }

        // 导航 + 等文档就位: article 或 404 文案任一出现即水合。
        await chrome.tabs.update(tabId, {url: packet.url});
        const navDeadline = Math.min(deadline, Date.now() + 25000);
        let hydrated = false;
        for (;;) {
          const stop = networkStop();
          if (stop) throw Object.assign(new Error("read_scan_access_stop"),
            {accessStop: true, stopEvidence: stop});
          const current = await chrome.tabs.get(tabId).catch(() => null);
          if (!current) throw new Error("read_scan_tab_lost");
          if (current.url && current.url.startsWith("https://x.com/") && !current.pendingUrl) {
            const [probe] = await chrome.scripting.executeScript({
              target: {tabId, frameIds: [0]},
              func: () => ({
                href: location.href,
                article: Boolean(document.querySelector('article[data-testid="tweet"]')),
                text_head: (document.body?.innerText || "").slice(0, 300),
                visibility: document.visibilityState,
              }),
            }).catch(() => [null]);
            if (probe?.result?.article || (probe?.result && /该页面不存在|doesn.?t exist/i.test(probe.result.text_head || ""))) {
              hydrated = true;
              break;
            }
            // 登录墙实锤判读: 路径在 /login 或首屏无 article 且出现 sign-in 文案,
            // 证据文本随回执——不许无证判死。
            if (probe?.result) {
              const head = probe.result.text_head || "";
              if (/^\/(?:login|i\/flow\/login)/.test(new URL(probe.result.href).pathname) ||
                  (/sign in to x|log in to x/i.test(head) && !probe.result.article)) {
                throw Object.assign(new Error("x_login_required"),
                  {accessStop: true, stopEvidence: {reason: "login", text_head: head.slice(0, 240), href: probe.result.href}});
              }
              if (/verify you are human|are you a robot|arkose|press and hold/i.test(head) && !probe.result.article) {
                throw Object.assign(new Error("x_captcha_required"),
                  {accessStop: true, stopEvidence: {reason: "challenge", text_head: head.slice(0, 240), href: probe.result.href}});
              }
            }
          }
          if (Date.now() >= navDeadline) break;
          await waiting(600);
        }
        if (!hydrated && Date.now() >= navDeadline) {
          throw new Error("read_scan_hydration_timeout");
        }

        // 文档绑定: 后续所有注入钉死在同一 documentId——SPA 重渲染或文档更换即中断,
        // 绝不读错文档。
        const [docProbe] = await chrome.scripting.executeScript({
          target: {tabId, frameIds: [0]}, func: () => 1,
        }).catch(() => [null]);
        if (!docProbe?.documentId) throw new Error("read_scan_document_unbound");
        const documentId = docProbe.documentId;

        const adapter = {
          waiting,
          evalIn: async (func, args = []) => {
            if (Date.now() >= deadline) throw new Error("read_scan_window_closed");
            const stop = networkStop();
            if (stop) throw Object.assign(new Error("read_scan_access_stop"),
              {accessStop: true, stopEvidence: stop});
            const [entry] = await chrome.scripting.executeScript({
              target: {tabId, documentIds: [documentId]}, func, args,
            }).catch(err => [null, err]);
            if (!entry || entry.documentId !== documentId) throw new Error("read_scan_document_changed");
            if (entry.error) throw new Error("read_scan_eval_error");
            return entry.result;
          },
        };

        const scan = await globalThis.YangmaoReadScan.run({packet, deadline: job.deadline}, adapter);
        finish = {outcome: "read", scan};
      } catch (error) {
        finish = {
          outcome: error?.accessStop ? "stop" : "failed",
          reason: String(error?.message || error).slice(0, 180),
          detail: error?.stopEvidence ? {stop_evidence: error.stopEvidence} : {},
        };
      } finally {
        if (tabId !== null) stops.delete(tabId);
        if (win && Number.isSafeInteger(win.id)) {
          try { await chrome.windows.remove(win.id); } catch {}
        }
      }
      // 交回: 窗口已关, finish 失败也要如实上报失败本身。
      try {
        await call(token, {action: "finish", id: job.id, lease, ...finish});
      } catch (reportError) {
        // 上报通道失败: 单的 lease 到期自然回收,不丢现场。
      }
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const next = await call(token, {action: "next"});
        if (!Number.isSafeInteger(next.job?.id) || reloading()) return;
        const id = next.job.id;
        const claimed = await call(token, {action: "claim", id});
        if (claimed.job?.id === id && typeof claimed.job.lease === "string" && claimed.job.lease) {
          await run(token, claimed.job);
        }
      } catch {} finally {
        busy = false;
      }
    }

    return {poll, busy: () => busy};
  }

  globalThis.YangmaoReadScanTransport = {create};
})();
