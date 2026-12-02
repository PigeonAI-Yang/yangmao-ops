(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/x-list-intake";
  const waitingPage = "about:blank";
  const forbidden = {login:"x_login_required",challenge:"x_captcha_required",forbidden:"x_forbidden",rate_limit:"x_safety_cooldown"};
  const accessReasons = new Set([...Object.values(forbidden),"x_access_stop","x_account_mismatch","x_list_request_denied"]);

  function accessStop(reason, evidence) {
    return Object.assign(new Error(reason), {accessStop:reason, networkEvidence:evidence});
  }

  function listAccountAvatar(url,account){
    const all=(root,q)=>[...root.querySelectorAll(q)].filter(e=>e.getClientRects().length&&
      !e.closest('[hidden],[inert],[aria-hidden="true"]')&&getComputedStyle(e).visibility==="visible");
    const switches=all(document,'[data-testid="SideNav_AccountSwitcher_Button"]');
    const profiles=all(document,'a[data-testid="AppTabBar_Profile_Link"][href]');
    const sw=switches.length===1?switches[0]:null;
    const avatars=sw?all(sw,'[data-testid^="UserAvatar-Container-"]'):[];
    const names=avatars.map(n=>/^UserAvatar-Container-([A-Za-z0-9_]{1,15})$/.exec(n.dataset.testid)?.[1]?.toLowerCase());
    const labels=sw?[sw.innerText,sw.getAttribute("aria-label"),...all(sw,'img[alt],[role="img"][aria-label]')
      .map(n=>n.getAttribute("alt")||n.getAttribute("aria-label"))]:[];
    const other=names.some(n=>n&&"@"+n!==account)||labels.some(s=>(s?.match(/@[A-Za-z0-9_]{1,15}\b/g)||[]).some(h=>h.toLowerCase()!==account));
    const exact=location.href===url;
    const own=profiles.length===1&&profiles[0].href.toLowerCase()==="https://x.com/"+account.slice(1);
    return {switchers:switches.length,profiles:profiles.length,avatars:avatars.length,switcher_text:!!sw?.innerText.trim(),
      own_link:own,wrong:exact&&(other||(profiles.length===1&&!own)),
      match:exact&&!other&&own&&names.length===1&&"@"+names[0]===account&&all(document,'[role="dialog"],[role="alertdialog"]').length===0};
  }

  function create({engine, pairingToken, stops, inspect, waiting, reloading, tabLedger}) {
    let busy = false;
    let sourcePage = null;
    function claimSourcePage(sender) {
      const slot=sourcePage;
      if(!slot || sender.frameId!==0 || sender.tab?.incognito || sender.tab?.id!==slot.tab ||
         sender.tab?.windowId!==slot.window || sender.url!==slot.url || !sender.documentId) return false;
      sourcePage=null;
      return true;
    }

    async function call(token, body) {
      const response = await fetch(endpoint, {method:"POST", signal:AbortSignal.timeout(8000), headers:{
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
      let windowId = null;
      let documentId = null;
      let proven = false;
      let identity = null;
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
        windowId = win.id;
        const [tab,...other] = await chrome.tabs.query({windowId:win.id});
        if (other.length || !tab || tab.incognito || !Number.isSafeInteger(tab.id)) {
          throw new Error("list_intake_tab_unavailable");
        }
        tabId = tab.id;
        stops.set(tabId, null);
        if (tabLedger) {
          await tabLedger.open(tabId,{lane:"x-list",key:job.id,url:packet.list_url,
            windowId,retention:"in_progress"}).catch(()=>{});
          await tabLedger.use(tabId).catch(()=>{});
        }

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
            if (tab.status === "complete" && tab.url === expectedUrl) {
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
          sourcePage={tab:id,window:win.id,url};
          await chrome.tabs.update(id, {url});
          const until = Math.min(deadline, Date.now() + 22000);
          identity={samples:0,inspect_reads:0,last_reason:null};
          while (Date.now() < until) {
            guardStop();
            const current = await chrome.tabs.get(id);
            if (current.incognito || current.windowId !== win.id) throw new Error("list_intake_tab_changed");
            Object.assign(identity,{samples:identity.samples+1,tab_status:current.status||null,
              exact_url:current.url===url,pending:!!current.pendingUrl});
            if ((!current.pendingUrl || current.pendingUrl === current.url) &&
                current.url?.startsWith("https://x.com/")) {
              const [entry] = await chrome.scripting.executeScript({target:{tabId:id},func:inspect,
                args:["identity",{origin:"https://x.com",account:packet.account,startURL:url}]});
              guardStop();
              let result = entry?.result;
              identity.inspect_reads++;identity.last_reason=result?.reason||null;
              if (result?.stop?.reason) throw accessStop(forbidden[result.stop.reason] || "x_access_stop");
              if (result?.reason === "wrong_account") throw accessStop("x_account_mismatch");
              if (current.url !== url) throw new Error("list_intake_target_not_reached");
              if(result?.reason==="home_account_unconfirmed" && entry?.documentId){
                // A narrow navigation bar displays just the native account avatar.
                // Read the same document; a list read has no use for the compose display name.
                const [proof]=await chrome.scripting.executeScript({target:{tabId:id,documentIds:[entry.documentId]},
                  func:listAccountAvatar,args:[url,packet.account]});
                guardStop();
                if(proof?.documentId===entry.documentId && proof.result){
                  identity.controls=proof.result;
                  if(proof.result.wrong)throw accessStop("x_account_mismatch");
                  if(proof.result.match)result={proofReady:true};
                }
              }
              if (result?.proofReady && entry.documentId) {
                documentId = entry.documentId;
                sourcePage=null;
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
          detail:{network_evidence:error?.networkEvidence || null,...(!proven&&identity?{list_identity:identity}:{})}};
      }
      sourcePage=null;
      // 收尾判定:回执被服务端真实记账(非幂等重放)的单已确认,同单
      // 没有继续办理的必要——capture/failed 按归属核验关闭;停点单
      // (登录/挑战/账号不符/限流/拒绝)是取证现场,沿用已验证矩阵
      // 保留。capture 结案沿用 0.3.24.4 已验证原件的判定与关闭原语
      // (逐字)。回执未确认的(记账请求失败/异常)结果未知,保留等
      // 人工,不视为可丢弃。
      let settledClose = false, settled = false, captureSettled = false, receipt = null;
      try {
        const result = await call(token,{action:"finish",id:job.id,lease,...finish});
        settled = result && result.ok === true && !result.idempotent;
        receipt = settled && result.receipt;
        captureSettled = settled&&finish.outcome==="capture"&&typeof receipt?.file==="string"&&
           /^[a-f0-9]{64}$/.test(receipt.source_sha256)&&receipt.stop_scope!=="account"&&
           !accessReasons.has(receipt.stop);
        if(captureSettled){
          settledClose=await closeFinishedWorkTab(tabId,windowId,documentId,packet.list_url);
          if(settledClose&&tabLedger)await tabLedger.unregister(tabId).catch(()=>{});
        }
      } finally {
        if (tabId !== null) {
          stops.delete(tabId);
          if(tabLedger){
            await tabLedger.release(tabId).catch(()=>{});
            if(!settledClose){
              const outcome=finish?.outcome||"interrupted";
              // 停点单(登录/挑战/账号不符/限流/拒绝,含窄停点)是取证
              // 现场,沿用已验证矩阵的保留语义;已确认的 capture/failed
              // 没有继续办理或取证用途,按归属核验关闭,不重新堆积。
              // 停点判定以服务端记账票据为准:outcome 是 capture 但票据
              // 记了访问停点(如分页限流收尾)或账户范围停点的,同样是取证
              // 现场,不能被降级关闭——已验证矩阵按票据说话,不只看本端结局。
              const receiptStop=Boolean(settled&&receipt&&(receipt.stop_scope==="account"||accessReasons.has(receipt.stop)));
              const isStop=finish?.outcome==="stop"||receiptStop;
              if(settled&&!isStop){
                // 归属地址只用打开时登记的业务地址(packet.list_url),
                // 采集全程的文档级检查以它为基准;绝不拿标签当前任意
                // 位置覆盖归属——操作者导航走的页面核验不过,解除登记
                // 交还用户,绝不冒领。
                const closed=await tabLedger.closeOwned(tabId,{closeWindowIfSole:true}).catch(()=>null);
                if(!closed?.closed)await tabLedger.retain(tabId,`list_${outcome}_close_failed`).catch(()=>{});
              }else{
                const reason=!settled?`list_${outcome}_unrecorded`:
                  receiptStop&&finish?.outcome!=="stop"?`list_${outcome}_access_stop`:`list_${outcome}`;
                await tabLedger.retain(tabId,reason,"evidence").catch(()=>{});
              }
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

    return {poll,busy:()=>busy,claimSourcePage};
  }

  globalThis.YangmaoListTransport = {create};
})();
