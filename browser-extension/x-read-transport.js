// 读页面扫描传输层（item 275）：服务端 /api/x-read-scan 下单→领取→执行→交回。
// Reuse an existing window and close only the owned tab.
(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/x-read-scan";

  function create({engine, pairingToken, waiting, reloading, stops}) {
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
        win = await globalThis.YangmaoDesktopIdentity.workWindow();
        const tab = await chrome.tabs.create({windowId:win.id,url:"about:blank",active:false});
        if (!tab || !Number.isSafeInteger(tab.id)) throw new Error("read_scan_tab_unavailable");
        tabId = tab.id;
        // 开标签即登记(12-26 三修单):finishAuto 的 created:true 路径只在标签
        // 从未进台账时才按纯创建物核验;提前登记让「中途崩溃/异常退出」也留
        // 台账痕迹,周期孤儿扫描能按 x-read 车道把超龄僵尸收掉。导航后按业务
        // 终态 annotate,归属核验全程精确。
        if(typeof globalThis.YangmaoTabLedger?.open==="function")
          await globalThis.YangmaoTabLedger.open(tabId,{lane:"x-read",key:String(job.id),url:"about:blank",
            windowId:win.id,retention:"in_progress"}).catch(()=>{});
        if(typeof globalThis.YangmaoTabLedger?.use==="function")await globalThis.YangmaoTabLedger.use(tabId).catch(()=>{});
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
                article: Boolean(document.querySelector('article')),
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

        if(typeof globalThis.YangmaoTabLedger?.annotate==="function")
          await globalThis.YangmaoTabLedger.annotate(tabId,{url:packet.url,document_id:documentId},
            {expectedLane:"x-read",expectedKey:String(job.id)}).catch(()=>{});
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
        if (win && Number.isSafeInteger(tabId)) {
          if(typeof globalThis.YangmaoTabLedger?.release==="function")await globalThis.YangmaoTabLedger.release(tabId).catch(()=>{});
          const options={created:true,windowId:win.id,expectedLane:"x-read",expectedKey:String(job.id),
            urls:["about:blank",packet.url],reason:finish?.reason||finish?.outcome};
          if(typeof globalThis.YangmaoTabLedger?.finishAuto==="function")await globalThis.YangmaoTabLedger.finishAuto(tabId,options).catch(()=>{});
          else {
            const live=await chrome.tabs.get(tabId).catch(()=>null);
            if(live&&live.windowId===win.id&&!live.pinned&&!live.incognito&&!live.pendingUrl&&
               (live.url==="about:blank"||live.url===packet.url))await chrome.tabs.remove(tabId).catch(()=>{});
          }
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
        const claimed = await call(token, {action: "claim", browser:await globalThis.YangmaoDesktopIdentity.caller(engine()), id});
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
