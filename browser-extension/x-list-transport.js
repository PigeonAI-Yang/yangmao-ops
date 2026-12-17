(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/x-list-intake";
  // 影子车道（item 250 双跑对照）：同一个执行机、同一 protocol，服务端按
  // 班次自动授单落 x_list_shadow_jobs 表族，权威车道的供给地位不受影响。
  // 扩展分不清也不需要分清 job 出自哪个家族——协议与 lease 语义完全一致。
  const shadowEndpoint = origin + "/api/x-list-intake-shadow";
  const newLocalEntry = () => origin + "/browser-extension/reader-blank#ym-list-" + crypto.randomUUID();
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
    // 窗口纪律（RFC v2.1 格 5.3 修订，r29 实证改写）：lane 窗口 normal 态+屏内角落小窗。
    // 屏外坐标路线物理证死：chrome.windows.create 与 update 双双硬性拒收「50% within
    // visible screen space」之外的 bounds（r29 探针逐字实证），合法位置还会被钳回完全可见——
    // 扩展 API 层不存在任何到达屏外的通道，RFC 原稿的屏外方案作废。
    // minimized 在引擎层物理死亡（io/scroll/raf 全冻结，抗冻结参数无效），同样禁止。
    // 定案=CTO 预选 (a) 改良形：屏内角落小窗+不抢焦点+用完即关。屏内渲染零节流已由
    // visibility 探针平台级实证（恒 visible/rAF 满帧/遮挡不节流），水合风险为零；
    // 受管 Chrome 整机为工作台专用、用户日常在 Edge，「用户可见」实际暴露面接近零。
    // 多 lane 窗口按槽位错开四角防互相覆盖；显示读数不可用时退 1920x1080 单屏。
    async function laneWindowGeometry(slot) {
      // 2026-12-12 修正：槽位落点必须真实落在某块显示器内，不能用包围盒
      // 并集的极值角——本机显示器是 L 形布局（主屏 0,0-3440,1440 + 副屏
      // 653,1440-2573,2520），并集右下角 (3416,2456) 在物理上不存在于
      // 任何显示器，chrome.windows.create 按「50% within visible screen
      // space」校验拒收（shadow job4/5/6 三连失败实证）。新规则：逐显示器
      // 枚举四角候选，窗口中心必须落在该显示器矩形内才可用；首槽优先用
      // 副屏（用户主屏焦点暴露面最小），全部失败退主屏右下。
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
      try {
        displays = await chrome.system.display.getInfo();
      } catch {}
      const pool = [];
      if (displays.length) {
        // 副屏优先（暴露面小），主屏兜底；显示器按是否主屏排序，副屏在前。
        const ordered = [...displays].sort((a, b) => (a.isPrimary ? 1 : 0) - (b.isPrimary ? 1 : 0));
        for (const d of ordered) for (const c of cornerCandidates(d, width, height)) pool.push(c);
      }
      if (!pool.length) {
        // 显示读数不可用时退 1920x1080 单屏四角——单屏必然矩形，极值角合法。
        const vw = 1920, vh = 1080;
        for (const c of [
          { left: vw - width - 24, top: vh - height - 64 },
          { left: vw - width - 24, top: 24 },
          { left: 24, top: vh - height - 64 },
          { left: 24, top: 24 },
        ]) pool.push(c);
      }
      const at = pool[slot % pool.length];
      return { left: Math.round(at.left), top: Math.round(at.top), width, height };
    }
    let busy = false;
    let sourcePage = null;
    function claimSourcePage(sender) {
      const slot=sourcePage;
      if(!slot || sender.frameId!==0 || sender.tab?.incognito || sender.tab?.id!==slot.tab ||
         sender.tab?.windowId!==slot.window || sender.url!==slot.url || !sender.documentId) return false;
      sourcePage=null;
      return true;
    }

    async function call(token, body, ep) {
      const response = await fetch(ep || endpoint, {method:"POST", signal:AbortSignal.timeout(8000), headers:{
        "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
      }, body:JSON.stringify(body)});
      if (!response.ok) throw new Error("list_intake_http_" + response.status);
      return response.json();
    }

    async function run(token, job) {
      const ep = job.endpointHint || endpoint;
      const packet = job.packet;
      const lease = job.lease;
      const deadline = Date.parse(job.deadline);
      let tabId = null;
      let windowId = null;
      let documentId = null;
      let localDocumentId = null;
      let targetDocumentId = null;
      let navigationDispatched = false;
      let ledgerAcquired = false;
      let reserved=false;
      const owner={expectedLane:"x-list",expectedKey:String(job.id)};
      let proven = false;
      let identity = null;
      let finish;
      const waitingPage = newLocalEntry();
      let localEntryUnavailable = false;
      const assertWindow = () => {
        if (!Number.isFinite(deadline) || Date.now() >= deadline) throw new Error("list_intake_window_closed");
      };
      try {
        if (packet?.readonly !== true || !/^@[a-z0-9_]{1,15}$/.test(packet.account) ||
            !/^\d{1,20}$/.test(packet.list_id) || packet.list_url !== `https://x.com/i/lists/${packet.list_id}`) {
          throw new Error("list_intake_packet_unconfirmed");
        }
        assertWindow();
        const family=ep===shadowEndpoint?"shadow":"authority";
        if(!await tabLedger.reserveList(job.id,waitingPage,packet.list_url,family,lease))
          throw new Error("list_intake_previous_window_pending");
        reserved=true;
        const geo=await laneWindowGeometry(0);
        const win=await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false,
          state:"normal",left:geo.left,top:geo.top,width:geo.width,height:geo.height});
        if (!win||win.incognito || !Number.isSafeInteger(win.id)) throw new Error("normal_chrome_window_unavailable");
        // 回读落点断言（钳位容忍）：合法请求也可能被系统微调，偏差超容差即熔断，
        // 窗口纪律失效属升级事项，不带着错误几何跑采集。
        const rb = await chrome.windows.get(win.id);
        if (!rb || rb.state !== "normal" || Math.abs((rb.left??0)-geo.left) > 96 || Math.abs((rb.top??0)-geo.top) > 96) {
          try {
            const id=win.tabs?.[0]?.id;
            const current=Number.isSafeInteger(id) && await chrome.tabs.get(id);
            if(current && current.windowId===win.id && current.url===waitingPage &&
               !current.pinned && !current.incognito && !current.pendingUrl) await chrome.tabs.remove(id);
          } catch {}
          throw new Error("list_intake_window_geometry_rejected");
        }
        windowId = win.id;
        if(!await tabLedger.registerListWindow(waitingPage,windowId))
          throw new Error("list_intake_window_ownership_unconfirmed");
        const created=win.tabs;
        const fromCreate=created?.length===1&&created[0].windowId===windowId&&Number.isSafeInteger(created[0].id);
        const [tab,...other] = fromCreate ? created : await chrome.tabs.query({windowId:win.id});
        if (other.length || !tab || tab.incognito || tab.windowId!==windowId || !Number.isSafeInteger(tab.id)) {
          throw new Error("list_intake_tab_unavailable");
        }
        if((tab.pendingUrl||tab.url)!==waitingPage)
          throw new Error("list_intake_marker_unconfirmed");
        tabId = tab.id;
        stops.set(tabId, null);
        if(!await tabLedger.attachList(waitingPage,tab))throw new Error("list_intake_tab_reassigned");
        await tabLedger.use(tabId);
        ledgerAcquired=true;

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
          const preflight = phase === "before_navigation";
          const localMountUntil = Date.now() + 3000;
          for (;;) {
            assertWindow();
            guardStop();
            const tab = await chrome.tabs.get(id);
            if (tab.incognito || tab.windowId !== win.id) throw new Error("list_intake_tab_changed");
            if(preflight && !tab.url && !tab.pendingUrl){
              if(Date.now() >= localMountUntil){
                localEntryUnavailable = true;
                throw new Error("list_intake_local_entry_unavailable");
              }
              await waiting(100);
              continue;
            }
            if ((tab.url !== expectedUrl && tab.pendingUrl !== expectedUrl) ||
                (tab.pendingUrl && tab.pendingUrl !== expectedUrl)) throw new Error("list_intake_document_changed");
            if (tab.status === "complete" && tab.url === expectedUrl) {
              const target = boundDocument ? {tabId:id,documentIds:[boundDocument]} : {tabId:id,frameIds:[0]};
              const [view] = await chrome.scripting.executeScript({target,
                func:url=>location.href===url ? document.visibilityState : null,args:[expectedUrl]});
              guardStop();
              if (!view?.documentId || !["visible","hidden"].includes(view.result) || view.error ||
                  (boundDocument && view.documentId!==boundDocument)) throw new Error("list_intake_document_changed");
              if (preflight) {
                if(view.frameId!==0||localDocumentId&&view.documentId!==localDocumentId)
                  throw new Error("list_intake_document_changed");
                localDocumentId=boundDocument=view.documentId;
                if(tabLedger)await tabLedger.annotate(id,{document_id:localDocumentId},owner).catch(()=>{});
              }
              if (view.result === "visible") {
                if (reported) await call(token,{action:"visibility",id:job.id,lease,phase,status:"resumed"},ep);
                guardStop();
                return view.documentId;
              }
            }
            if (!reported) {
              await call(token,{action:"visibility",id:job.id,lease,phase,status:"waiting"},ep);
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
          const localDocument = await awaitVisible(id,waitingPage,null,"before_navigation");
          const local = await chrome.tabs.get(id);
          if(local.incognito || local.windowId!==win.id || local.url!==waitingPage || local.pendingUrl)
            throw new Error("list_intake_document_changed");
          const again = await awaitVisible(id,waitingPage,localDocument,"before_navigation");
          if(again!==localDocument) throw new Error("list_intake_document_changed");
          assertWindow();
          guardStop();
          if(!await tabLedger.issueList(id,owner.expectedKey))throw new Error("list_intake_navigation_unrecorded");
          sourcePage={tab:id,window:win.id,url};
          navigationDispatched=true;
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
              const [entry] = await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:inspect,
                args:["identity",{origin:"https://x.com",account:packet.account,startURL:url}]});
              guardStop();
              let result = entry?.result;
              identity.inspect_reads++;identity.last_reason=result?.reason||null;
              if (result?.stop?.reason) throw accessStop(forbidden[result.stop.reason] || "x_access_stop");
              if (result?.reason === "wrong_account") throw accessStop("x_account_mismatch");
              if (current.url !== url) throw new Error("list_intake_target_not_reached");
              if(entry?.documentId&&entry.frameId===0){
                if(targetDocumentId&&entry.documentId!==targetDocumentId)
                  identity.preproof_document_changed=true;
                if(!targetDocumentId){
                  targetDocumentId=entry.documentId;
                  if(tabLedger)await tabLedger.annotate(id,{url,document_id:targetDocumentId},owner).catch(()=>{});
                }
              }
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
              if (result?.proofReady && entry?.frameId===0 && entry.documentId) {
                // Before the first account proof, a replacement document is a
                // new candidate for reading, never proof that we may close it.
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
      if(localEntryUnavailable && finish.outcome==="failed" &&
          /^(?:x_list_collect_failed:)?list_intake_local_entry_unavailable$/.test(finish.reason)){
        finish.detail.local_entry={phase:"before_navigation",reason:"address_unavailable",navigation_dispatched:false};
      }
      if(finish?.outcome==="failed"&&identity)
        finish.detail.list_identity={...identity,read_document_bound:!!documentId};
      sourcePage=null;
      // 本地入口是每次创建时的唯一地址；未离开该文档，即使写回
      // 失败也无站点证据可保留。已到业务文档则先看正式回执，停点或
      // 回执未知都保留。只移除自身 tab，最后一页由 Chrome 自然收窗。
      let settled=false, receipt=null, receiptFailure=null;
      try {
        const result = await call(token,{action:"finish",id:job.id,lease,...finish},ep);
        settled = result?.ok===true && !result.idempotent;
        receipt = settled ? result.receipt : null;
      } catch(error) {
        receiptFailure=error;
      } finally {
        if (tabId!==null) stops.delete(tabId);
        if(reserved&&!ledgerAcquired)await tabLedger.listOpeningFailed(waitingPage).catch(()=>{});
        if(ledgerAcquired){
          await tabLedger.release(tabId);
          const outcome=finish.outcome;
          const isStop=outcome==="stop" || Boolean(settled&&receipt&&
            (receipt.stop_scope==="account"||accessReasons.has(receipt.stop)));
          let localOnly=false;
          if(!isStop&&!targetDocumentId){
            try{
              const tab=await chrome.tabs.get(tabId);
              if(!tab.incognito&&!tab.pinned&&tab.windowId===windowId&&tab.url===waitingPage&&!tab.pendingUrl){
                const target=localDocumentId?{tabId,documentIds:[localDocumentId]}:{tabId,frameIds:[0]};
                const [probe]=await chrome.scripting.executeScript({target,
                  func:url=>location.href===url,args:[waitingPage]});
                if(probe?.frameId===0&&probe.result===true&&typeof probe.documentId==="string"&&
                  (!localDocumentId||probe.documentId===localDocumentId)){
                  localDocumentId=probe.documentId;
                  localOnly=!navigationDispatched||settled;
                  await tabLedger.annotate(tabId,{document_id:localDocumentId},owner).catch(()=>{});
                }
              }
            }catch{}
          }
          const canCloseLocal=localOnly&&localDocumentId;
          const captureReceived=settled&&outcome==="capture"&&typeof receipt?.file==="string"&&
            /^[a-f0-9]{64}$/.test(receipt.source_sha256);
          // A lost finish reply is not proof that the server received a capture.
          // Keep the page as undelivered evidence. Only a server-confirmed
          // receipt may turn this into a releasable capture on a later claim.
          const pendingCaptureRecovery=!settled&&proven&&targetDocumentId&&navigationDispatched&&
            outcome!=="stop"&&outcome!=="failed";
          const canCloseTarget=settled&&targetDocumentId&&outcome==="failed";
          const cleanup=!isStop&&!pendingCaptureRecovery&&(canCloseLocal||canCloseTarget||captureReceived||settled&&outcome==="failed");
          await tabLedger.settleList(tabId,owner.expectedKey,{cleanup:cleanup?"eligible":"hold",captureReceived,
            reason:isStop?`list_${outcome}_access_stop`:!settled?`list_${outcome}_unrecorded`:
              `list_${outcome}_ownership_unconfirmed`}).catch(()=>{});
          let close=null;
          if(!isStop&&captureReceived){
            close=await tabLedger.closeReceivedList(tabId,owner.expectedKey).catch(()=>null);
          }else if(!isStop&&(canCloseLocal||canCloseTarget)){
            close=await tabLedger.closeOwned(tabId,{...owner,
              expectedDocumentId:canCloseLocal?localDocumentId:targetDocumentId}).catch(()=>null);
          }
          if(!close?.closed){
            const reason=!settled?`list_${outcome}_unrecorded`:
              isStop?`list_${outcome}_access_stop`:
              close?`list_${outcome}_${close.reason}`:`list_${outcome}_ownership_unconfirmed`;
            // Only the current registered owner may write its retention note.
            await tabLedger.retain(tabId,reason,"evidence",owner).catch(()=>{});
          }
          // The lane's next claim calls settleListBeforeClaim(), which retries
          // only rows whose ownership is still provable. Unacknowledged
          // captures stay in evidence here; no extra window wait is needed.
        }
      }
      if(receiptFailure)throw receiptFailure;
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token || !tabLedger) return;
        let previous=await tabLedger.settleListBeforeClaim({call,token});
        if(previous.held.length||reloading())return;
        let next = await call(token,{action:"next",reader_recovery:"owned-preproof-v1"});
        // 权威车道优先；空档才轮到影子车道——对照期权威供给地位唯一，
        // 影子只是陪跑，绝不抢占权威单的执行位。
        let family = endpoint;
        if (!Number.isSafeInteger(next.job?.id)) {
          next = await call(token,{action:"next"},shadowEndpoint);
          if (Number.isSafeInteger(next.job?.id)) family = shadowEndpoint;
        }
        if (!Number.isSafeInteger(next.job?.id) || reloading()) return;
        const id = next.job.id;
        const claimed = await call(token,{action:"claim",id,browser:await globalThis.YangmaoDesktopIdentity.caller(engine()),reader_recovery:"owned-preproof-v1"},family);
        if (claimed.job?.id===id) claimed.job.endpointHint=family;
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
