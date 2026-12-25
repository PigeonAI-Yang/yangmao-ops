// item 377 受管打开请求通道:工作台 request_desktop_tab 把打开请求冻结进
// desktop_browser_open_requests,本通道按心跳周期 next→claim→tabs.create→
// finish 推进。每一步都带引擎/实例 UUID/profile 标记与运行时指纹,
// 服务端逐字段核对;配置漂移的请求由服务端就地收尾,这里只如实回执。
(() => {
  const ORIGIN = "http://127.0.0.1:8774";
  const ENDPOINT = ORIGIN + "/api/browser-routing/desktop-jobs";

  function create({ engine, identity, pairingToken, runtime, reloading }) {
    let busy = false;

    async function call(token, body) {
      const rt = await runtime();
      const response = await fetch(ENDPOINT, {
        method: "POST",
        signal: AbortSignal.timeout(10000),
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
        throw Error("desktop_jobs_http_" + response.status + (detail ? ":" + detail.slice(0, 120) : ""));
      }
      return result;
    }

    async function poll() {
      if (busy || reloading()) return;
      const eng = engine && engine();
      if (!eng) return;
      busy = true;
      try {
        const ids = await identity.fields();
        const token = await pairingToken();
        if (!token) return;
        const who = { engine: eng, instance_id: ids.instance_uuid, profile_id: ids.profile_tag };
        const next = await call(token, { action: "next", ...who });
        const req = next && next.request;
        if (!req || !Number.isSafeInteger(req.id)) return;
        const claimed = await call(token, { action: "claim", id: req.id, ...who });
        const job = claimed && claimed.request;
        if (!job || job.id !== req.id || typeof job.target !== "string") return;
        let tabId = null, error = null;
        const ledger = globalThis.YangmaoTabLedger;
        try {
          const win = await globalThis.YangmaoDesktopIdentity.workWindow();
          const tab = await chrome.tabs.create({ windowId:win.id, url: job.target });
          tabId = tab && Number.isSafeInteger(tab.id) ? tab.id : null;
          // 打开即激活是本条通道的服务语义(用户点了「打开」就要看到页面),
          // 但程序激活绝不能被台账误当成「用户已接管」——operator_seen 只能
          // 由真人后续的选择/聚焦触发,TTL 保护才有效。
          if (tabId != null && globalThis.YangmaoTabLedger?.noteSelfActivation)
            globalThis.YangmaoTabLedger.noteSelfActivation(tabId, win.id, 4000);
          // 开资源必配关闭机制(12-26 站长三修单):登记进台账,打开即挂上
          // 「打开请求持有」TTL。这个通道是工作台手动开业务页给人用的,
          // 标签存续期间归操作者;但操作者可能根本不碰——超龄未被激活
          // (operator_seen 永未置位)的打开请求标签按纯占位残渣由周期孤儿
          // 扫描收掉,不再无限积压。operator_seen 一旦置位即交还用户,
          // 台账解除登记,永不自动关。
          if (tabId != null && ledger && typeof ledger.open === "function") {
            await ledger.open(tabId, {
              lane: "desktop-open", key: String(req.id), url: job.target,
              windowId: win.id, retention: "continuation", reason: "desktop_open_request",
            }).catch(() => {});
          }
        } catch (e) {
          error = String((e && e.message) || e).slice(0, 180);
        }
        await call(token, {
          action: "finish", id: req.id, ...who,
          ok: !error, tab_id: tabId, error,
        });
      } finally {
        busy = false;
      }
    }

    return { poll, busy: () => busy };
  }

  globalThis.YangmaoDesktopTransport = { create };
})();
