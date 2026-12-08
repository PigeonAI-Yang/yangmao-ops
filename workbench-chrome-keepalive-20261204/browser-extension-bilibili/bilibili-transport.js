(() => {
  const endpoint = "http://127.0.0.1:8774/api/video-metrics/bilibili/chrome";
  const creator = "https://member.bilibili.com/*";
  const stopReasons = {401:"login_required", 403:"forbidden", 429:"rate_limit"};

  function create({engine, pairingToken, reloading}) {
    let polling = false;
    let working = false;
    let ownedTab = null;
    let networkStop = null;
    chrome.webRequest.onHeadersReceived.addListener(response => {
      const status = stopReasons[response.statusCode];
      if (ownedTab !== null && response.tabId === ownedTab && status && !networkStop) {
        networkStop = {status, http_status:response.statusCode};
      }
    }, {urls:[creator], types:["main_frame", "xmlhttprequest"]});

    async function call(token, data) {
      const response = await fetch(endpoint, {method:"POST", signal:AbortSignal.timeout(8000),
        headers:{"Content-Type":"application/json", "X-YM-Extension-Pairing":token}, body:JSON.stringify(data)});
      if (!response.ok) throw Error(`bilibili_transport_http_${response.status}`);
      return response.json();
    }

    async function poll() {
      if (engine() !== "chrome" || polling || reloading()) return;
      polling = true;
      let workWindow = null;
      let scaffoldTab = null;
      try {
        const token = await pairingToken();
        if (!token || reloading()) return;
        const {job} = await call(token, {action:"claim"});
        if (!job || !Number.isSafeInteger(job.task_run) || typeof job.lease !== "string") return;
        working = true;
        const binding = {task_run:job.task_run, lease:job.lease};
        let result;
        try {
          const guard = () => call(token, {action:"guard", ...binding});
          const decision = await guard();
          if (!decision.allowed) {
            result = decision.stop ?? {status:"capture_not_authorized"};
          } else {
            workWindow = await chrome.windows.create({type:"normal", url:"about:blank", focused:false});
            if (workWindow.incognito || !Number.isSafeInteger(workWindow.id)) throw Error("bilibili_window_unconfirmed");
            const tabs = await chrome.tabs.query({windowId:workWindow.id});
            if (tabs.length !== 1 || tabs[0].url !== "about:blank") throw Error("bilibili_window_unconfirmed");
            scaffoldTab = tabs[0].id;
            const api = globalThis.YangmaoBiliChrome;
            const adapter = api.chromeAdapter({engine:"chrome", windowId:workWindow.id, workId:job.target?.work_id,
              guard, bindTab:async (id, packet) => {
                if (ownedTab !== null || packet !== job || !Number.isSafeInteger(id)) return false;
                ownedTab = id;
                return true;
              }, stopForTab:id => id === ownedTab ? networkStop : null,
              checkpoint:(_, list) => call(token, {action:"checkpoint", ...binding, result:list})});
            result = await api.capture(job, adapter);
          }
        } catch {
          result = {...(networkStop ?? {status:"observer_error"}), analysis:{status:"analysis_not_attempted"}};
        }
        await call(token, {action:"finish", ...binding, result});
      } finally {
        if (workWindow && !workWindow.incognito && Number.isSafeInteger(workWindow.id)) {
          try {
            const tabs = await chrome.tabs.query({windowId:workWindow.id});
            if (tabs.length && tabs.every(tab => tab.id === ownedTab || (tab.id === scaffoldTab && tab.url === "about:blank"))) {
              await chrome.windows.remove(workWindow.id);
            }
          } catch {}
        }
        ownedTab = null;
        networkStop = null;
        working = false;
        polling = false;
      }
    }
    return {poll, busy:() => working};
  }

  globalThis.YangmaoBiliTransport = Object.freeze({create});
})();
