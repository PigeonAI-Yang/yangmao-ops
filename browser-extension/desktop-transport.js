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
        try {
          const win = await globalThis.YangmaoDesktopIdentity.workWindow();
          const tab = await chrome.tabs.create({ windowId:win.id, url: job.target });
          tabId = tab && Number.isSafeInteger(tab.id) ? tab.id : null;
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
