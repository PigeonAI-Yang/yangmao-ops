(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/x-list-intake";
  // 影子车道已停用（站长裁定）：扩展不再向 x-list-intake-shadow 发
  // next/claim，不自动启动新影子扫描；本常量仅保留给 run() 给携带
  // endpointHint 的历史在途单做 finish/visibility 路由与 family 判定。
  const shadowEndpoint = origin + "/api/x-list-intake-shadow";
  const newLocalEntry = () => origin + "/browser-extension/reader-blank#ym-list-" + crypto.randomUUID();
  const forbidden = {login:"x_login_required",challenge:"x_captcha_required",forbidden:"x_forbidden",rate_limit:"x_safety_cooldown"};
  const accessReasons = new Set([...Object.values(forbidden),"x_access_stop","x_account_mismatch","x_list_request_denied"]);

  function accessStop(reason, evidence) {
    return Object.assign(new Error(reason), {accessStop:reason, networkEvidence:evidence});
  }

  // 身份证明已迁 identity-proof.js（12-20 testid 灭绝重建）：SW 侧直接
  // 引用全局函数（executeScript 序列化函数本体，单源无副本）。
  // identityProofInPage(account,url) 返回 verdict:confirmed/wrong/uncertain/
  // unconfirmed + 逐项证据记账 + legacy 旧 controls 镜像（服务端
  // environment_failed 分类要求 controls.avatars/profiles 为数字）。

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
      const width = 800, height = 1000;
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
      } catch {} // 显示器枚举失败仅退化为默认几何池,窗口落点由创建后回读断言兜底,静默正确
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
    // hydration 激活纪律(intake 车道,2026-12-20 站长批准):
    // 导航前激活 lane 窗口标签,22s 探测循环纳入失焦重激活守护,
    // 结案归还前台。常量集中于此,每个带注释说明依据。
    // INTAKE_FOCUS_REACTIVATE_MAX: 探测循环中失焦重激活上限。
    //   依据: 与 publish 车道 FOCUS_REACTIVATE_MAX=3 同量级,
    //   intake 窗口是独立 lane 窗,激活不抢工作台前台,可稍宽松。
    const INTAKE_FOCUS_REACTIVATE_MAX=3;
    const INTAKE_FOCUS_REACTIVATE_DELAYS_MS=[300,1000,2000];
    // VISIBILITY_WAIT_CAP_MS（12-20 CEO msg_dbc08def04e5 裁决）：awaitVisible
    // 原无限轮询等 visibilityState==="visible"——lane 窗 focused:false 创建
    // 后文档恒 hidden 时 job 永久挂死。10 分钟上限：超时按技术死处理
    // （list_intake_document_changed 属 environment_failed 可重试族，
    // 服务端契约零变更），detail 带窗口几何/状态/前台+创建时取证遥测，
    // 用于区分「创建即 hidden」与「运行中转 hidden」。
    const VISIBILITY_WAIT_CAP_MS=10*60*1000;
    const pollDiag={calls:0,skipped:{},last:null,held:0,next_id:null,claim_id:null,error:null};
    const iso=()=>new Date().toISOString();
    const note=(result,extra)=>{pollDiag.last={at:iso(),result,...(extra||{})};};
    const skip=(reason)=>{pollDiag.calls++;pollDiag.skipped[reason]=(pollDiag.skipped[reason]||0)+1;note("skipped_"+reason);};
    const diagnostics=()=>({calls:pollDiag.calls,skipped:{...pollDiag.skipped},last:pollDiag.last,
      busy,lease_heartbeat:pollDiag.lease_heartbeat||null,
      held:pollDiag.held||0,next_id:pollDiag.next_id,claim_id:pollDiag.claim_id,error:pollDiag.error});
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
      // hydration 激活纪律:导航前记录当时前台窗口,结案归还。
      // intake 窗口是独立 lane 窗,激活不抢工作台前台,但仍需归还。
      let foregroundWindowId = null;
      let documentId = null;
      let localDocumentId = null;
      let targetDocumentId = null;
      let navigationDispatched = false;
      let ledgerAcquired = false;
      let reserved=false;
      const owner={expectedLane:"x-list",expectedKey:String(job.id)};
      let proven = false;
      let identity = null;
      // hydration 激活遥测(12-20 CEO msg_0e8c99da2f2a):
      // 纯遥测补丁,不改激活/判死行为语义。记录激活尝试计数、每次详情、
      // API 成败,以及判死路径的临终 DOM 取证,用于证实/证伪激活纪律是否真实触发。
      const activationTelemetry = {
        pre_nav: null,        // 导航前激活尝试
        recoveries: [],       // 探测循环失焦重激活每次详情
        focus_recoveries: 0,  // 重激活总次数
        last_error: null,     // 最后一次激活 API 错误
        dom_forensics: null,  // 判死路径临终 DOM 取证
      };
      let finish;
      // 领取租约续租心跳：序号只在页面脚本/批次处理真实前进时递增。
      // 服务端只接受序号变化的心跳；worker 进程活着但采集状态机不前进时，
      // 同序号心跳不会延长失活计时。SW 崩溃后心跳自然停止。
      let leaseProgress=0;
      let heartbeatTimer=null;
      let heartbeatInFlight=false;
      const noteProgress=()=>{leaseProgress+=1;};
      async function sendLeaseHeartbeat(){
        if(heartbeatInFlight)return;
        heartbeatInFlight=true;
        try{
          const result=await call(token,{action:"heartbeat",id:job.id,lease,
            progress:leaseProgress,phase:proven?"capture":"entry"},ep);
          pollDiag.lease_heartbeat={at:iso(),progress:leaseProgress,
            renewed:result?.renewed===true,error:null};
        }catch(error){
          pollDiag.lease_heartbeat={at:iso(),progress:leaseProgress,renewed:false,
            error:String(error?.message||error).slice(0,120)};
        }finally{
          heartbeatInFlight=false;
        }
      }
      function startLeaseHeartbeat(){
        if(heartbeatTimer!==null)return;
        heartbeatTimer=setInterval(()=>{void sendLeaseHeartbeat()},60_000);
        void sendLeaseHeartbeat();
      }
      function stopLeaseHeartbeat(){
        if(heartbeatTimer===null)return;
        clearInterval(heartbeatTimer);
        heartbeatTimer=null;
      }
      // 裸吞审计（12-20 四期裁决）：有记账价值的静默 catch 一律进 swallowLog,
      // 随 finish detail（失败单）或 capture 原文（成功单）上交；收尾阶段
      // （finish 已寄出后）的记账走 note() 进 pollDiag 心跳诊断。
      const swallowLog=[];
      const swallow=(site,e)=>{
        if(swallowLog.length<8)
          swallowLog.push({site,error:String(e?.message||e).slice(0,120)});
      };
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
        startLeaseHeartbeat();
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
          } catch {} // 判死前的 best-effort 清场,主因已由下方 throw 上交,清理成败无记账价值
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
        // hydration 激活遥测(12-20 CEO msg_dbc08def04e5):lane 窗创建后立刻
        // 取证——waitingPage 文档 visibilityState/readyState/url + window
        // bounds/state/focused + 前台窗口 id,落 activationTelemetry.
        // window_birth 随判死 detail 上交;visibility 超时退化用它区分
        // 「创建即 hidden」(窗口从未聚焦)与「运行中转 hidden」。
        try{
          const [birthView]=await chrome.scripting.executeScript({target:{tabId:tabId,frameIds:[0]},
            injectImmediately:true,func:()=>({visibility:document.visibilityState,
              readyState:document.readyState,url:location.href,title:document.title})}).catch(()=>[]);
          const [birthWin,birthFg]=await Promise.all([
            chrome.windows.get(win.id).catch(()=>null),
            chrome.windows.getAll({windowTypes:["normal"],focused:true}).catch(()=>[])]);
          activationTelemetry.window_birth={at:Date.now(),
            document:birthView?.result||null,
            window:birthWin?{id:birthWin.id,state:birthWin.state,focused:birthWin.focused,
              left:birthWin.left,top:birthWin.top,width:birthWin.width,height:birthWin.height}:null,
            foreground_window_id:Array.isArray(birthFg)?(birthFg[0]?.id??null):null};
        }catch(e){activationTelemetry.window_birth={at:Date.now(),error:String(e?.message||e).slice(0,120)};}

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
          const waitStartedAt = Date.now();
          let lastVisibility = null;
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
              lastVisibility = view.result;
              if (preflight) {
                if(view.frameId!==0||localDocumentId&&view.documentId!==localDocumentId)
                  throw new Error("list_intake_document_changed");
                localDocumentId=boundDocument=view.documentId;
                if(tabLedger)await tabLedger.annotate(id,{document_id:localDocumentId},owner).catch(e=>swallow("annotate_await_visible",e));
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
            // visibility 闸超时退化（CEO msg_dbc08def04e5）：10 分钟仍未
            // visible 判技术死——复用 list_intake_document_changed 进
            // environment_failed 可重试族（服务端零契约变更），证据挂
            // error.visibilityTimeout 由 catch 并入 finish detail。
            if (Date.now() - waitStartedAt >= VISIBILITY_WAIT_CAP_MS) {
              const snap = async p => { try { return await p; } catch (e) { return {error:String(e?.message||e).slice(0,120)}; } };
              const [winNow, tabNow, fgWins] = await Promise.all([
                snap(chrome.windows.get(win.id)),
                snap(chrome.tabs.get(id)),
                snap(chrome.windows.getAll({windowTypes:["normal"],focused:true}))]);
              const w = winNow && !winNow.error ? winNow : null;
              const t = tabNow && !tabNow.error ? tabNow : null;
              const fg = Array.isArray(fgWins) ? (fgWins[0]||null) : null;
              const err = new Error("list_intake_document_changed");
              err.visibilityTimeout = {
                phase, waited_ms: Date.now()-waitStartedAt, cap_ms: VISIBILITY_WAIT_CAP_MS,
                last_visibility_state: lastVisibility,
                window: w ? {id:w.id,state:w.state,focused:w.focused,left:w.left,top:w.top,
                  width:w.width,height:w.height,type:w.type} : winNow,
                tab: t ? {id:t.id,active:t.active,status:t.status,url:t.url,
                  pendingUrl:t.pendingUrl,windowId:t.windowId} : tabNow,
                foreground_window: fg ? {id:fg.id,focused:fg.focused,state:fg.state} : fgWins,
                window_birth: activationTelemetry.window_birth || null,
              };
              throw err;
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
            if (!entry.result?.list_intake_visibility_wait){
              noteProgress();
              return entry.result;
            }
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
          // hydration 激活纪律(intake):第二重 awaitVisible 通过后、
          // 导航前激活 lane 窗口标签。窗口是独立 lane 窗(focused:false
          // 创建),不激活则 renderer 可能冻结,导航永不 commit。
          // 记录当时前台窗口,结案归还;激活窗口本身(focused:true)
          // 才能让 renderer 真正解冻——tab.active 只管窗口内切换。
          // 导航前激活遥测:记录激活前后窗口/标签实读状态与 API 成败。
          try{
            const [fgWin]=await chrome.windows.getAll({windowTypes:["normal"],focused:true}).catch(e=>{swallow("pre_nav_get_all",e);return[]});
            if(fgWin&&fgWin.id!==win.id)foregroundWindowId=fgWin.id;
            activationTelemetry.pre_nav={at:Date.now(),foreground_window_id:fgWin?.id??null};
          }catch(e){activationTelemetry.pre_nav={at:Date.now(),error:String(e?.message||e).slice(0,120)};}
          try{
            // 实读探针失败即产生 null,null 本身落进下方 pre_nav/recoveries
            // 遥测字段构成记账——故 catch 不再另记,避免重复证据。
            const winBefore=await chrome.windows.get(win.id).catch(()=>null);
            const tabBefore=await chrome.tabs.get(id).catch(()=>null);
            activationTelemetry.pre_nav={...activationTelemetry.pre_nav||{},
              win_focused_before:winBefore?.focused??null,
              tab_active_before:tabBefore?.active??null};
            const winResult=await chrome.windows.update(win.id,{focused:true}).catch(e=>{
              activationTelemetry.last_error=String(e?.message||e).slice(0,120);return null;});
            const tabResult=await chrome.tabs.update(id,{active:true}).catch(e=>{
              activationTelemetry.last_error=String(e?.message||e).slice(0,120);return null;});
            const winAfter=await chrome.windows.get(win.id).catch(()=>null);
            const tabAfter=await chrome.tabs.get(id).catch(()=>null);
            activationTelemetry.pre_nav={...activationTelemetry.pre_nav||{},
              win_focused_after:winAfter?.focused??null,
              tab_active_after:tabAfter?.active??null,
              win_update_ok:winResult!=null,
              tab_update_ok:tabResult!=null};
          }catch(e){activationTelemetry.pre_nav={...activationTelemetry.pre_nav||{},error:String(e?.message||e).slice(0,120)};}
          await chrome.tabs.update(id, {url});
          const until = Math.min(deadline, Date.now() + 22000);
          identity={samples:0,inspect_reads:0,last_reason:null};
          // hydration 激活纪律:22s 探测循环纳入失焦重激活守护。
          // avatars/profiles 持续为零且 tab 失焦时有界重激活,
          // 判死必须是「激活后重探测仍零渲染」的结论。
          let focusRecoveries=0;
          while (Date.now() < until) {
            guardStop();
            const current = await chrome.tabs.get(id);
            if (current.incognito || current.windowId !== win.id) throw new Error("list_intake_tab_changed");
            // 失焦守护:窗口被其他窗口遮挡或失焦时,renderer 可能冻结。
            // 有界重激活(约 INTAKE_FOCUS_REACTIVATE_MAX 次),超限后不再抢。
            if(focusRecoveries<INTAKE_FOCUS_REACTIVATE_MAX){
              try{
                const winState=await chrome.windows.get(win.id).catch(()=>null);
                const tabActive=current.active===true;
                const winFocused=winState&&winState.focused===true;
                if(!tabActive||!winFocused){
                  // 仅在探测持续零渲染时才重激活,避免健康路径抢焦点。
                  const zeroRender=identity.inspect_reads>0&&
                    identity.last_reason==="home_account_unconfirmed";
                  if(zeroRender){
                    focusRecoveries++;
                    activationTelemetry.focus_recoveries=focusRecoveries;
                    activationTelemetry.recoveries.push({
                      at:Date.now(),seq:focusRecoveries,
                      tabActive,winFocused,zeroRender,
                      inspect_reads:identity.inspect_reads,
                      last_reason:identity.last_reason});
                    const winResult=await chrome.windows.update(win.id,{focused:true}).catch(e=>{
                      activationTelemetry.last_error=String(e?.message||e).slice(0,120);return null;});
                    const tabResult=await chrome.tabs.update(id,{active:true}).catch(e=>{
                      activationTelemetry.last_error=String(e?.message||e).slice(0,120);return null;});
                    activationTelemetry.recoveries[activationTelemetry.recoveries.length-1].api={
                      win_update_ok:winResult!=null,tab_update_ok:tabResult!=null};
                  }
                }
              }catch(e){activationTelemetry.last_error=String(e?.message||e).slice(0,120);}
            }
            Object.assign(identity,{samples:identity.samples+1,tab_status:current.status||null,
              exact_url:current.url===url,pending:!!current.pendingUrl});
            if ((!current.pendingUrl || current.pendingUrl === current.url) &&
                current.url?.startsWith("https://x.com/")) {
              const [entry] = await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:inspect,
                args:["identity",{origin:"https://x.com",account:packet.account,startURL:url,
                  identity_src:globalThis.YangmaoIdentityProof?.source||""}]});
              guardStop();
              let result = entry?.result;
              identity.inspect_reads++;identity.last_reason=result?.reason||null;
              if(result?.identity_proof)identity.proof=result.identity_proof;
              if(result?.identity_uncertain===true)identity.identity_uncertain=true;
              if (result?.stop?.reason) throw accessStop(forbidden[result.stop.reason] || "x_access_stop");
              if (result?.reason === "wrong_account") throw accessStop("x_account_mismatch");
              if (current.url !== url) throw new Error("list_intake_target_not_reached");
              if(entry?.documentId&&entry.frameId===0){
                if(targetDocumentId&&entry.documentId!==targetDocumentId)
                  identity.preproof_document_changed=true;
                if(!targetDocumentId){
                  targetDocumentId=entry.documentId;
                  if(tabLedger)await tabLedger.annotate(id,{url,document_id:targetDocumentId},owner).catch(e=>swallow("annotate_document",e));
                }
              }
              if(result?.reason==="home_account_unconfirmed" && entry?.documentId){
                // A narrow navigation bar displays just the native account avatar.
                // Read the same document; a list read has no use for the compose display name.
                const [proof]=await chrome.scripting.executeScript({target:{tabId:id,documentIds:[entry.documentId]},
                  func:globalThis.YangmaoIdentityProof?.inPage,args:[packet.account,url]});
                guardStop();
                if(proof?.documentId===entry.documentId && proof.result){
                  identity.controls=proof.result.legacy||proof.result;
                  identity.proof=proof.result;
                  if(proof.result.verdict==="uncertain")identity.identity_uncertain=true;
                  if(proof.result.verdict==="wrong")throw accessStop("x_account_mismatch");
                  if(proof.result.verdict==="confirmed")result={proofReady:true};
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
          // 判死路径:临终 DOM 取证(一次性 executeScript)。
          // 分辨「X 端内容没渲染」vs「渲染了但控件缺」的决定性证据。
          // executeScript 失败也要记账——这是「脚本被掐」的证据。
          try{
            const [forensic]=await chrome.scripting.executeScript({
              target:{tabId:id,frameIds:[0]},
              func:globalThis.YangmaoIdentityProof?.domForensics,args:[{skeleton:true}]})
              .catch(e=>({error:String(e?.message||e).slice(0,200)}));
            activationTelemetry.dom_forensics=forensic?.result||forensic||{error:"no_result"};
            // 本次身份判定逐项证据记账随判死路径上交（identity_proof_trace）。
            if(activationTelemetry.dom_forensics&&typeof activationTelemetry.dom_forensics==="object")
              activationTelemetry.dom_forensics.identity_proof_trace=identity?.proof||identity?.controls||null;
          }catch(e){activationTelemetry.dom_forensics={error:String(e?.message||e).slice(0,200)};}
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

        // 批次级增量落盘（设计 a）：每批一次上行，失败只记 note() 静默降级，
        // 不 throw、不重试到阻塞采集；finish 仍是权威全集。服务端在补缺重排后
        // 下发 batch_base；批次号在原 job 的断点账上继续递增，绝不从 0 覆盖。
        const batchBase=Number.isSafeInteger(job.batch_base)&&job.batch_base>=0?Math.floor(job.batch_base):0;
        async function onBatch(batchNo, batchRows) {
          noteProgress();
          const rows = Array.isArray(batchRows) ? batchRows : [];
          const uploadBatchNo=batchBase+batchNo;
          const idOf = row => {
            const id = row?.status_id ?? row?.id;
            return typeof id === "string" || typeof id === "number" ? String(id) : null;
          };
          try {
            const result = await call(token, {
              action: "batch", id: job.id, lease, batch_no: uploadBatchNo, rows,
              first_id: idOf(rows[0]), last_id: idOf(rows[rows.length - 1]),
            }, ep);
            if (result?.ok !== true) {
              note("batch_rejected", {id:job.id, batch_no:uploadBatchNo, rows:rows.length});
            } else {
              note(result.idempotent ? "batch_idempotent" : "batch_stored",
                {id:job.id, batch_no:uploadBatchNo, rows:rows.length});
            }
          } catch (error) {
            note("batch_upload_failed", {id:job.id, batch_no:uploadBatchNo,
              error:String(error?.message || error).slice(0,120)});
          }
        }

        const capture = await globalThis.YangmaoLists.run({jobId:job.id,lease,packet,tabId},
          {evalIn,navigate,scroll,guard,networkStops}, onBatch);
        const reason = capture.boundary?.stop_reason || "list_intake_readback_missing";
        if (proven && capture.count > 0) {
          // 成功路径遥测（规格增补）：身份修复后探针单跑通不再死,死亡路径
          // 取证永远等不到——article_skeleton 与 identity_proof_trace 随
          // 原件落库（capture 对象由服务端逐字写 raw 文件，见
          // x_list_handoff.rs finish capture 分支）,每次一张量小。
          try{
            const [snap]=await chrome.scripting.executeScript({
              target:{tabId,documentIds:[documentId]},
              func:globalThis.YangmaoIdentityProof?.domForensics,
              args:[{basics:false,census:false,links:false,aria:false,skeleton:true,compose:false}]})
              .catch(e=>[{error:String(e?.message||e).slice(0,120)}]);
            capture.dom_forensics={article_skeleton:snap?.result?.article_skeleton||null,
              identity_proof_trace:identity?.proof||identity?.controls||null,
              ...(snap?.error?{execute_error:snap.error}:{})};
          }catch(e){
            capture.dom_forensics={article_skeleton:null,
              identity_proof_trace:identity?.proof||identity?.controls||null,
              error:String(e?.message||e).slice(0,120)};
          }
          finish = {outcome:"capture",capture};
        }
        else {
          const outcome=accessReasons.has(reason) ? "stop" : "failed";
          const detail={network_evidence:capture.boundary?.network_stop_evidence || null};
          // 失败路径取证补齐（12-20 三期裁决）：capture 已返回时上交
          // boundary 摘要，死亡三族补跑临终 dom_forensics——此前 detail
          // 只有 network_evidence，unextracted_rows/batches/scroll_trace
          // 全部丢失。
          if(outcome==="failed"&&capture&&typeof capture==="object"){
            const b=capture.boundary||{};
            const uex=b.unextracted_rows||{};
            const batchesArr=Array.isArray(b.batches)?b.batches:[];
            detail.capture_boundary={
              stop_reason:b.stop_reason??null,
              gap_reason:b.gap_reason??null,
              count:capture.count??0,
              unextracted_rows:{count:uex.count||0,
                samples:(Array.isArray(uex.samples)?uex.samples:[]).slice(0,4)},
              anomaly_rows:{count:Array.isArray(b.anomaly_rows)?b.anomaly_rows.length:0,
                samples:(Array.isArray(b.anomaly_rows)?b.anomaly_rows:[]).slice(-2)},
              batches_shape:{batch_count:batchesArr.length,
                rows_per_batch:batchesArr.slice(0,64).map(r=>Array.isArray(r)?r.length:0)},
              scroll_trace_tail:Array.isArray(b.scroll_trace)?b.scroll_trace.slice(-3):[],
            };
            if(["timeline_gap","empty_timeline","scroll_stalled"].includes(reason)){
              try{
                const target=documentId?{tabId,documentIds:[documentId]}:{tabId,frameIds:[0]};
                const [snap]=await chrome.scripting.executeScript({
                  target,
                  func:globalThis.YangmaoIdentityProof?.domForensics,
                  args:[{basics:false,census:false,links:false,aria:false,skeleton:true,compose:false}]})
                  .catch(e=>[{error:String(e?.message||e).slice(0,200)}]);
                detail.dom_forensics=(snap&&snap.result!==undefined)?snap.result:(snap||{error:"no_result"});
              }catch(e){
                detail.dom_forensics={error:String(e?.message||e).slice(0,200)};
              }
            }
          }
          finish = {outcome,reason,detail};
        }
      } catch (error) {
        finish = {outcome:error?.accessStop ? "stop" : "failed",reason:String(error?.message || error).slice(0,180),
          detail:{network_evidence:error?.networkEvidence || null,
            ...(error?.visibilityTimeout?{visibility_timeout:error.visibilityTimeout}:{}),
            ...(!proven&&identity?{list_identity:identity}:{})}};
      }
      stopLeaseHeartbeat();
      if(localEntryUnavailable && finish.outcome==="failed" &&
          /^(?:x_list_collect_failed:)?list_intake_local_entry_unavailable$/.test(finish.reason)){
        finish.detail.local_entry={phase:"before_navigation",reason:"address_unavailable",navigation_dispatched:false};
      }
      if(finish?.outcome==="failed"&&identity)
        finish.detail.list_identity={...identity,read_document_bound:!!documentId};
      // hydration 激活遥测:判死/失败路径上行 activation 遥测与临终 DOM 取证。
      if(finish?.outcome==="failed"||finish?.reason==="list_intake_account_or_page_unconfirmed"){
        finish.detail.activation=activationTelemetry;
      }
      // 裸吞审计上交：成功单挂 capture 原文,其余挂 finish detail。
      if(swallowLog.length){
        if(finish.outcome==="capture")finish.capture.transport_swallow_log=swallowLog;
        else {finish.detail=finish.detail||{};finish.detail.swallow_log=swallowLog;}
      }
      sourcePage=null;
      // A lost receipt affects delivery status, not the lifetime of the reader.
      let settled=false, receipt=null, receiptFailure=null;
      try {
        const result = await call(token,{action:"finish",id:job.id,lease,...finish},ep);
        settled = result?.ok===true && !result.idempotent;
        receipt = settled ? result.receipt : null;
      } catch(error) {
        receiptFailure=error;
      } finally {
        if (tabId!==null) stops.delete(tabId);
        // hydration 激活纪律:结案归还前台窗口(所有路径:成功/判死/异常)。
        // 仅在我们激活过窗口时才归还;用户自己切走的不抢回。
        if(foregroundWindowId!=null){
          try{
            const fg=await chrome.windows.get(foregroundWindowId).catch(()=>null);
            if(fg&&fg.focused!==true){
              await chrome.windows.update(foregroundWindowId,{focused:true})
                .catch(e=>note("swallow_foreground_restore",{error:String(e?.message||e).slice(0,120)}));
            }
          }catch(e){note("swallow_foreground_restore",{error:String(e?.message||e).slice(0,120)});}
          foregroundWindowId=null;
        }
        if(reserved&&!ledgerAcquired)
          await tabLedger.listOpeningFailed(waitingPage)
            .catch(e=>note("swallow_ledger_open_failed",{error:String(e?.message||e).slice(0,120)}));
        if(ledgerAcquired){
          await tabLedger.release(tabId);
          const closeOptions={...owner,windowId,urls:[waitingPage,packet.list_url],
            reason:[finish.outcome,finish.reason,!settled?"unrecorded":receipt?.stop].filter(Boolean).join(":")};
          if(typeof tabLedger.finishAuto==="function")
            await tabLedger.finishAuto(tabId,closeOptions)
              .catch(e=>note("swallow_ledger_release",{error:String(e?.message||e).slice(0,120)}));
          else
            await tabLedger.closeOwned(tabId,owner)
              .catch(e=>note("swallow_ledger_release",{error:String(e?.message||e).slice(0,120)}));
        }
      }
      if(receiptFailure)throw receiptFailure;
    }

    async function poll() {
      if (busy) { skip("busy"); return; }
      if (reloading()) { skip("reloading"); return; }
      if (engine() !== "chrome") { skip("engine"); return; }
      busy = true;
      pollDiag.calls++;
      try {
        const token = await pairingToken();
        if (!token) { note("no_pairing_token"); return; }
        if (!tabLedger) { note("no_tab_ledger"); return; }
        let previous;
        try { previous=await tabLedger.settleListBeforeClaim({call,token}); }
        catch(error){ pollDiag.error=String(error?.message||error).slice(0,160); note("settle_error",{error:pollDiag.error}); throw error; }
        if(previous?.held?.length){
          pollDiag.held+=previous.held.length;
          note("settle_held",{held:previous.held.length,
            held_details:previous.held.slice(0,8).map(h=>({tab_id:h.tab_id??null,key:h.key??null,
              reason:h.reason??null,why:h.why??null}))});
          return;
        }
        if(reloading()){note("reloading_after_settle");return;}
        const next = await call(token,{action:"next",reader_recovery:"owned-preproof-v1"});
        // 影子车道已停用：authority 空档即本轮收工，绝不 fallback 到
        // x-list-intake-shadow；历史在途影子单只自然走完自己的 run()。
        if (!Number.isSafeInteger(next.job?.id)) { note("next_empty"); return; }
        if (reloading()) { note("reloading_before_claim"); return; }
        const id = next.job.id;
        pollDiag.next_id=id;
        const claimed = await call(token,{action:"claim",id,browser:await globalThis.YangmaoDesktopIdentity?.caller?.(engine()),reader_recovery:"owned-preproof-v1"});
        if (claimed.job?.id===id) claimed.job.endpointHint=endpoint;
        if (claimed.job?.id === id && typeof claimed.job.lease === "string" && claimed.job.lease) {
          pollDiag.claim_id=id;
          note("claimed",{id});
          await run(token,claimed.job);
        } else {
          note("claim_not_accepted",{id});
        }
      } catch(error) {
        pollDiag.error=String(error?.message||error).slice(0,160);
        note("error",{error:pollDiag.error});
        throw error;
      } finally {
        busy = false;
      }
    }

    return {poll,busy:()=>busy,claimSourcePage,diagnostics};
  }

  globalThis.YangmaoListTransport = {create};
})();
