(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/x-list-intake";
  const waitingPage = origin + "/browser-extension";
  const forbidden = {login:"x_login_required",challenge:"x_captcha_required",forbidden:"x_forbidden",rate_limit:"x_safety_cooldown"};
  const accessReasons = new Set([...Object.values(forbidden),"x_access_stop","x_account_mismatch","x_list_request_denied"]);

  function accessStop(reason, evidence) {
    return Object.assign(new Error(reason), {accessStop:reason, networkEvidence:evidence});
  }

  function create({engine, pairingToken, stops, inspect, waiting, reloading}) {
    let busy = false;

    async function call(token, body) {
      const response = await fetch(endpoint, {method:"POST", headers:{
        "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
      }, body:JSON.stringify(body)});
      if (!response.ok) throw new Error("list_intake_http_" + response.status);
      return response.json();
    }

    async function run(token, job) {
      const packet = job.packet;
      const lease = job.lease;
      const deadline = Date.parse(job.deadline);
      let tabId = null;
      let documentId = null;
      let proven = false;
      let finish;
      const assertWindow = () => {
        if (!Number.isFinite(deadline) || Date.now() >= deadline) throw new Error("list_intake_window_closed");
      };
      try {
        if (packet?.readonly !== true || !/^@[a-z0-9_]{1,15}$/.test(packet.account) ||
            !/^\d{1,20}$/.test(packet.list_id) || packet.list_url !== `https://x.com/i/lists/${packet.list_id}`) {
          throw new Error("list_intake_packet_unconfirmed");
        }
        assertWindow();
        const win = await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});
        if (win.incognito || !Number.isSafeInteger(win.id)) throw new Error("normal_chrome_window_unavailable");
        const [tab,...other] = await chrome.tabs.query({windowId:win.id});
        if (other.length || !tab?.active || tab.incognito || !Number.isSafeInteger(tab.id)) {
          throw new Error("list_intake_tab_unavailable");
        }
        tabId = tab.id;
        stops.set(tabId, null);

        const networkStops = id => {
          if (id !== tabId) throw new Error("list_intake_tab_changed");
          const entry = stops.get(id);
          return {full:entry?.reason ? entry : null, narrow:(entry?.narrow || [])
            .filter(e => /\/List(?:LatestTweets|Tweets)Timeline\/?$/.test(e.endpoint || ""))};
        };
        function guardStop() {
          const {full,narrow} = networkStops(tabId);
          const stop = full || narrow[0];
          if (!stop) return;
          const requestType = stop.network?.request_type;
          const reason = requestType !== "document" && [401,403].includes(stop.http_status) ?
            "x_list_request_denied" : (forbidden[stop.reason] || "x_access_stop");
          throw accessStop(reason, {http_status:stop.http_status,endpoint:stop.endpoint,request_type:requestType,
            retry_after:stop.network?.retry_after,reset:stop.network?.reset});
        }
        async function awaitVisible(id, expectedUrl, boundDocument, phase) {
          let reported = false;
          for (;;) {
            assertWindow();
            guardStop();
            const tab = await chrome.tabs.get(id);
            if (tab.incognito || tab.windowId !== win.id ||
                (tab.url !== expectedUrl && tab.pendingUrl !== expectedUrl) ||
                (tab.pendingUrl && tab.pendingUrl !== expectedUrl)) throw new Error("list_intake_document_changed");
            if (tab.active && tab.status === "complete" && tab.url === expectedUrl) {
              const target = boundDocument ? {tabId:id,documentIds:[boundDocument]} : {tabId:id};
              const [view] = await chrome.scripting.executeScript({target,
                func:url=>location.href===url ? document.visibilityState : null,args:[expectedUrl]});
              guardStop();
              if (!view?.documentId || view.result===null || view.error || (boundDocument && view.documentId!==boundDocument))
                throw new Error("list_intake_document_changed");
              if (view.result === "visible") {
                if (reported) await call(token,{action:"visibility",id:job.id,lease,phase,status:"resumed"});
                guardStop();
                return view.documentId;
              }
            }
            if (!reported) {
              await call(token,{action:"visibility",id:job.id,lease,phase,status:"waiting"});
              reported = true;
            }
            await waiting(5000);
          }
        }
        function guard(id) {
          assertWindow();
          if (id !== tabId || !documentId) throw new Error("list_intake_document_unbound");
          guardStop();
        }
        async function evalIn(id, func, args = []) {
          for (;;) {
            guard(id);
            await awaitVisible(id,packet.list_url,documentId,"during_capture");
            guardStop();
            const [entry] = await chrome.scripting.executeScript({target:{tabId:id,documentIds:[documentId]},func,args});
            guardStop();
            if (!entry || entry.documentId !== documentId || entry.error) throw new Error("list_intake_document_changed");
            if (!entry.result?.list_intake_visibility_wait) return entry.result;
          }
        }
        async function navigate(id, url) {
          assertWindow();
          if (id !== tabId || url !== packet.list_url || documentId) throw new Error("list_intake_navigation_refused");
          // Visibility is checked first on a local page. A covered or locked
          // window must not even navigate to X while waiting.
          await awaitVisible(id,waitingPage,null,"before_navigation");
          assertWindow();
          guardStop();
          await chrome.tabs.update(id, {url});
          const until = Math.min(deadline, Date.now() + 22000);
          while (Date.now() < until) {
            guardStop();
            const current = await chrome.tabs.get(id);
            if (!current.active || current.incognito || current.windowId !== win.id) throw new Error("list_intake_tab_changed");
            if (current.status === "complete" && (!current.pendingUrl || current.pendingUrl === current.url) &&
                current.url?.startsWith("https://x.com/")) {
              const [entry] = await chrome.scripting.executeScript({target:{tabId:id},func:inspect,
                args:["identity",{origin:"https://x.com",account:packet.account,startURL:url}]});
              guardStop();
              const result = entry?.result;
              if (result?.stop?.reason) throw accessStop(forbidden[result.stop.reason] || "x_access_stop");
              if (result?.reason === "wrong_account") throw accessStop("x_account_mismatch");
              if (current.url !== url) throw new Error("list_intake_target_not_reached");
              if (result?.proofReady && entry.documentId) {
                documentId = entry.documentId;
                proven = true;
                await awaitVisible(id,url,documentId,"during_capture");
                return;
              }
            }
            await waiting(350);
          }
          throw new Error("list_intake_account_or_page_unconfirmed");
        }
        async function scroll(id, distance) {
          return evalIn(id, (pixels, expectedUrl) => {
            if (location.href !== expectedUrl) throw new Error("list_intake_document_changed");
            if (document.visibilityState!=="visible") return {list_intake_visibility_wait:true};
            const top = window.scrollY;
            window.scrollBy({top:pixels,behavior:"instant"});
            return {from:Math.round(top),to:Math.round(window.scrollY)};
          }, [distance,packet.list_url]);
        }

        const capture = await globalThis.YangmaoLists.run({jobId:job.id,lease,packet,tabId},
          {evalIn,navigate,scroll,guard,networkStops});
        const reason = capture.boundary?.stop_reason || "list_intake_readback_missing";
        if (proven && capture.count > 0) finish = {outcome:"capture",capture};
        else finish = {outcome:accessReasons.has(reason) ? "stop" : "failed",
          reason,detail:{network_evidence:capture.boundary?.network_stop_evidence || null}};
      } catch (error) {
        finish = {outcome:error?.accessStop ? "stop" : "failed",reason:String(error?.message || error).slice(0,180),
          detail:{network_evidence:error?.networkEvidence || null}};
      }
      try {
        const result = await call(token,{action:"finish",id:job.id,lease,...finish});
        if (result.ok && finish.capture?.boundary?.complete && tabId !== null && documentId) {
          const current = await chrome.tabs.get(tabId).catch(() => null);
          const ownWindow = current ? await chrome.windows.get(current.windowId).catch(() => null) : null;
          if (ownWindow && !ownWindow.focused && current.url === packet.list_url && !current.pendingUrl) {
            const present = await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
              func:url=>location.href === url,args:[packet.list_url]}).catch(() => []);
            if (present[0]?.result === true) await chrome.tabs.remove(tabId).catch(() => {});
          }
        }
      } finally {
        if (tabId !== null) stops.delete(tabId);
      }
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const next = await call(token,{action:"next"});
        if (!Number.isSafeInteger(next.job?.id) || reloading()) return;
        const id = next.job.id;
        const claimed = await call(token,{action:"claim",id});
        if (claimed.job?.id === id && typeof claimed.job.lease === "string" && claimed.job.lease) {
          await run(token,claimed.job);
        }
      } finally {
        busy = false;
      }
    }

    return {poll,busy:()=>busy};
  }

  globalThis.YangmaoListTransport = {create};
})();
