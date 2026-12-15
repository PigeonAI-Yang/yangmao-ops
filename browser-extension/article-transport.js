// X 长文 · 日常 Chrome 传输层（classic service worker，globalThis.YangmaoArticleTransport）。
// 与 x-list-transport.js 同构：服务端是唯一业务时钟与授权来源，本模块只把
// 派发的单张动作交给 YangmaoArticles.run 执行并回执。模块不注册消息/定时器,
// 不推断授权,不缓存执行包重放。写动作（layout/submit_due）服务端一次派发
// 即止,本模块丢了回执绝不自动重做。
(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/article-transport";
  const mediaEndpoint = origin + "/api/article-transport/media/";

  function create({engine, version, pairingToken, stops, waiting, reloading}) {
    let busy = false;
    // 获准过渡页提升到 create 级:readLegacy 的孤儿回收与 openProvenWindow
    // 共用同一精确地址——在 try 内声明会让 finally 读它时 ReferenceError
    // 并被 catch 吞掉,回收静默失效。
    const waitingPage="about:blank";

    async function call(token, body) {
      const response = await fetch(endpoint, {method:"POST", signal:AbortSignal.timeout(8000), headers:{
        "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
      }, body:JSON.stringify(body)});
      if (!response.ok) throw new Error("article_transport_http_" + response.status);
      return response.json();
    }

    /* 已验窗口引导:以获准过渡页开窗,等唯一标签在该精确地址加载完成,
     * 注入同一文档核到地址与 documentId——在此之前不导航、不登记、不关窗。
     * 多标签共存或超时不能证明归属时中止并保持窗口原状:url 不可见不是
     * 空白证据,也不关整窗。与名单/只读回读已验通道同一形状。 */
    async function openProvenWindow(tag) {
      const win=await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});
      if(win?.incognito||!Number.isSafeInteger(win?.id))throw Error(tag+"_window_unconfirmed");
      const windowId=win.id;
      let tab=null,pageDocument=null,lastShape=null;
      for(let round=0;round<24;round++) {
        const tabs=await chrome.tabs.query({windowId}).catch(()=>[]);
        if(tabs.length>1){lastShape={count:tabs.length,url:tabs[0]?.url??null};break;}
        const only=tabs[0];
        if(only&&!only.incognito&&Number.isSafeInteger(only.id)&&
           only.url===waitingPage&&only.status==="complete"&&!only.pendingUrl){
          const [probe]=await chrome.scripting.executeScript({target:{tabId:only.id,frameIds:[0]},
            func:()=>location.href}).catch(()=>[null]);
          if(probe?.frameId===0&&typeof probe.documentId==="string"&&probe.result===waitingPage){
            tab=only;pageDocument=probe.documentId;break;
          }
        }
        lastShape={count:tabs.length,url:only?.url??null,status:only?.status??null};
        await waiting(250);
      }
      if(!tab){
        // 窗口身份绝不能随抛错丢在 helper 内:先按归属证据收本单自产标签。
        // 只有「唯一标签精确停在过渡页、已加载完成、注入同一文档核到同一
        // 本机地址」才证明它还是本单未使用的自产物——只收这张标签,窗口
        // 随唯一标签消失而自然关闭,不动窗里后来进来的任何页。探测失败、
        // 已离开、多标签或归属不明一律原样保留;不可见不是空白证据。
        try{
          const current=await chrome.windows.get(windowId,{populate:true}).catch(()=>null);
          const only=current?.tabs?.length===1?current.tabs[0]:null;
          if(current&&!current.incognito&&only&&!only.incognito&&
             Number.isSafeInteger(only.id)&&only.url===waitingPage&&
             only.status==="complete"&&!only.pendingUrl){
            const [probe]=await chrome.scripting.executeScript({target:{tabId:only.id,frameIds:[0]},
              func:()=>location.href}).catch(()=>[null]);
            if(probe?.frameId===0&&typeof probe.documentId==="string"&&probe.result===waitingPage)
              await chrome.tabs.remove(only.id).catch(()=>{});
          }
        }catch{}
        throw Error(tag+"_tab_unconfirmed:"+
          JSON.stringify(lastShape||{count:0,url:null,status:null}).slice(0,110));
      }
      return {windowId,tab,documentId:pageDocument};
    }

    async function readLegacy(token, job) {
      const {task,day,actor,action,packet}=job;
      if (!Number.isSafeInteger(task)||!day||!actor||packet?.execution!=="legacy_read_only"||
          !/^[a-f0-9]{48}$/.test(packet.operation)||!/^\d{15,20}$/.test(packet.draft_id)||
          packet.account!=="@ymtuanlive"||packet.editor!=="https://x.com/compose/articles/edit/"+packet.draft_id) return;
      const ledger=globalThis.YangmaoTabLedger, deadline=Date.parse(packet.expires_at);
      const request=command=>call(token,{action:"command",run_action:action,attempt:job.attempt,day,task,actor,command:{
        ...command,operation:packet.operation}});
      const check=async()=>{
        if(!Number.isFinite(deadline)||Date.now()>=deadline)throw Error("legacy_readback_expired");
        const {packet:current}=await request({step:"check_legacy_readback"});
        if(current?.execution!=="legacy_read_only"||current.operation!==packet.operation||
           current.editor!==packet.editor||current.revision!==packet.revision||current.fingerprint!==packet.fingerprint)
          throw Error("legacy_readback_changed");
      };
      const belongs=check=>check?.mine&&check.entry.lane==="x-article"&&
        check.entry.key===packet.operation&&check.entry.window_id===windowId;
      let tabId=null,windowId=null,documentId=null,tracking=false;
      let result={status:"not_completed",reason:"legacy_readback_not_started"};
      try {
        await check();
        if(!ledger)throw Error("legacy_readback_tab_ledger_unavailable");
        const opened=await openProvenWindow("legacy_readback");
        windowId=opened.windowId;
        const pageDocument=opened.documentId;
        tabId=opened.tab.id;
        await ledger.open(tabId,{lane:"x-article",key:packet.operation,url:waitingPage,windowId,
          documentId:pageDocument,retention:"in_progress"});
        await ledger.use(tabId);
        tracking=true;
        stops.set(tabId,null);
        await check();
        const before=await ledger.verifyMine(tabId);
        if(!belongs(before)||before.entry.document_id!==pageDocument||before.tab.pendingUrl||
           stops.get(tabId)?.reason)
          throw Error("legacy_readback_tab_changed");
        await chrome.tabs.update(tabId,{url:packet.editor});
        const until=Math.min(deadline,Date.now()+25000);
        while(Date.now()<until) {
          if(stops.get(tabId)?.reason)throw Error("legacy_readback_access_stop");
          const live=await chrome.tabs.get(tabId);
          if(live.incognito||live.windowId!==windowId)throw Error("legacy_readback_tab_changed");
          if(live.url===packet.editor&&live.status==="complete"&&!live.pendingUrl){
            const [snapshot]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},
              func:()=>location.href});
            if(snapshot?.frameId!==0||typeof snapshot.documentId!=="string"||snapshot.result!==packet.editor)
              throw Error("legacy_readback_document_unconfirmed");
            documentId=snapshot.documentId;
            await ledger.annotate(tabId,{url:packet.editor,document_id:documentId});
            break;
          }
          await waiting(350);
        }
        if(!documentId)throw Error("legacy_readback_navigation_incomplete");
        await check();
        const guard=async(scope)=>{
          if(Date.now()>=deadline||scope.tabId!==tabId||scope.url!==packet.editor||scope.action!=="read"||
             stops.get(tabId)?.reason)return false;
          const current=await ledger.verifyMine(tabId);
          return Boolean(belongs(current)&&current.entry.url===packet.editor&&
            current.entry.document_id===documentId&&!current.tab.pendingUrl);
        };
        const report=await globalThis.YangmaoArticles.run(
          {action:"observe_draft",tabId,documentId,packet},{guard,post:command=>{
            if(command.step!=="record_stop")throw Error("legacy_readback_is_read_only");
            return request(command);
          }});
        if(report?.status!=="observed") {
          result=report||result;
          return;
        }
        if(!await guard({action:"read",tabId,url:packet.editor}))throw Error("legacy_readback_document_changed");
        const media=(item)=>({...item,id:typeof item.id==="string"?item.id:""});
        const observed={...report.observed,cover:report.observed.cover?media(report.observed.cover):null,
          images:report.observed.images.map(media)};
        const receipt=await request({step:"finish_legacy_readback",observed,cover_known:report.cover_known===true});
        result={status:receipt.submission?.status||"not_verified",bound:receipt.submission?.draft_id===packet.draft_id};
      } catch(error) {
        result={status:"not_completed",reason:String(error?.message||error).slice(0,160)};
      } finally {
        const stop=tabId===null?null:stops.get(tabId);
        if(stop?.reason) {
          const reason=({401:"login_required",403:"access_denied",429:"rate_limit"})[stop.http_status];
          let recorded=false;
          if(reason&&stop.network?.observed_at){
            try{await request({step:"record_stop",reason,observed_at:stop.network.observed_at,http_status:stop.http_status});
              recorded=true;}catch{}
          }
          result={status:"access_stop",stop:reason||stop.reason,stop_recorded:recorded};
        }
        if(tracking){
          try{
            await ledger.release(tabId);
            if(belongs(await ledger.verifyMine(tabId))){
              if(result.bound&&!stop?.reason&&documentId){
                const closed=await ledger.closeOwned(tabId);
                if(!closed?.closed&&belongs(await ledger.verifyMine(tabId)))
                  await ledger.retain(tabId,closed?.reason||"legacy_readback_close_unconfirmed");
              }else await ledger.retain(tabId,result.stop||result.reason||"legacy_readback_unconfirmed");
            }
          }catch{}
        }
        // 登记前失败的窗口:只有「唯一标签精确停在过渡页、已加载完成、且注入
        // 同一文档核到同一本机地址」才证明这个标签还是本单未使用的自产物,
        // 此时只收这一张标签,不动窗口——窗口里后续可能已有操作者内容。
        // pendingUrl 不作证据:仅凭 pending/url 文本尤其正导航外站时不能证明
        // 同一本机文档。url 不可见、探测失败、已离开、多标签或归属不明,
        // 一律原样保留;不可见不是空白证据,也不关整窗。
        if(!tracking&&windowId!==null){
          try{
            const current=await chrome.windows.get(windowId,{populate:true}).catch(()=>null);
            const only=current?.tabs?.length===1?current.tabs[0]:null;
            if(current&&!current.incognito&&only&&!only.incognito&&
               Number.isSafeInteger(only.id)&&only.url===waitingPage&&
               only.status==="complete"&&!only.pendingUrl){
              const [probe]=await chrome.scripting.executeScript({target:{tabId:only.id,frameIds:[0]},
                func:()=>location.href}).catch(()=>[null]);
              if(probe?.frameId===0&&typeof probe.documentId==="string"&&probe.result===waitingPage)
                await chrome.tabs.remove(only.id).catch(()=>{});
            }
          }catch{}
        }
        if(tabId!==null)stops.delete(tabId);
        try{await call(token,{action:"report",operation:packet.operation,run_action:action,task,attempt:job.attempt,result});}catch{}
      }
    }

    // 一次性受控 Enter:只在已定位的原稿图位、同一文档时插入一个普通换行。
    async function enter(tabId, documentId, editorUrl, stopped, verifyCaret=null) {
      if (!documentId || stopped()) throw new Error("article_native_input_document_unconfirmed");
      await chrome.debugger.attach({tabId}, "1.3");
      try {
        const [scope] = await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},func:(url)=>{
          const focus = document.activeElement, selection = getSelection();
          return location.href === url && focus?.isContentEditable && selection?.rangeCount === 1 &&
            selection.isCollapsed && focus.contains(selection.anchorNode);
        },args:[editorUrl]});
        if (scope?.documentId !== documentId || scope.result !== true || stopped()) {
          throw new Error("article_native_input_document_unconfirmed");
        }
        if(verifyCaret&&(!await verifyCaret()||stopped()))throw Error("article_slot_caret_unconfirmed");
        await chrome.debugger.sendCommand({tabId}, "Input.dispatchKeyEvent",
          {type:"keyDown", key:"Enter", code:"Enter", windowsVirtualKeyCode:13,
           nativeVirtualKeyCode:13, text:"\r", modifiers:0});
        await chrome.debugger.sendCommand({tabId}, "Input.dispatchKeyEvent",
          {type:"keyUp", key:"Enter", code:"Enter", windowsVirtualKeyCode:13,
           nativeVirtualKeyCode:13, modifiers:0});
        return {dispatched:true};
      } finally {
        try { await chrome.debugger.detach({tabId}); } catch {}
      }
    }

    async function placeTail(tabId,allowed,aim,position){
      if(!await allowed())throw Error("article_native_tail_scope_unconfirmed");
      await chrome.debugger.attach({tabId},"1.3");
      try{
        if(!await allowed())throw Error("article_native_tail_scope_unconfirmed");
        const target=await aim();
        if(target.status!=="stream_tail_target"||!Number.isFinite(target.point?.x)||!Number.isFinite(target.point?.y))return target;
        const {x,y}=target.point;
        const mouse=(type)=>chrome.debugger.sendCommand({tabId},"Input.dispatchMouseEvent",{type,x,y,button:"left",clickCount:1});
        await mouse("mousePressed");await mouse("mouseReleased");
        let at=await position();
        if(at.status!=="stream_tail_same_leaf"||!await allowed())return at;
        const key=type=>chrome.debugger.sendCommand({tabId},"Input.dispatchKeyEvent",{type,key:"End",code:"End",
          windowsVirtualKeyCode:35,nativeVirtualKeyCode:35,modifiers:0});
        await key("rawKeyDown");await key("keyUp");
        return position();
      }finally{try{await chrome.debugger.detach({tabId});}catch{}}
    }

    // 正文顺序手术(article-frozen-tail-order-v1):一次性受控可信输入。
    // 与 placeTail 同一 debugger 通道:aim 在页内用 Range 几何+elementFromPoint
    // 算出精确字符边界坐标;perform 收到 exec 原语(click/key/cut/wait/scope),
    // 每个动作之间由调用方页内回读真实形状核验,任何一步偏离预期即中止,
    // 绝不在偏离状态上继续。全程 attach 不断开,scope 丢失立即收场。
    async function repairOrderSurgery(tabId,allowed,aim,perform,startPhase){
      if(!await allowed())throw Error("article_repair_order_scope_unconfirmed");
      // 标签激活是点击落焦的前提:后台标签里合成点击不会更新
      // document.activeElement(X 编辑器焦点态由真实窗口焦点链决定)。
      // 激活原单所属标签与其窗口,再核验 active,失败即收场不盲点。
      try{
        const tab0=await chrome.tabs.get(tabId);
        if(!tab0.active)await chrome.tabs.update(tabId,{active:true});
        try{await chrome.windows.update(tab0.windowId,{focused:true});}catch{}
        const tab1=await chrome.tabs.get(tabId);
        if(!tab1.active)return {status:"repair_order_failed",reason:"tab_not_active"};
      }catch(e){return {status:"repair_order_failed",reason:"tab_activation_failed:"+String(e&&e.message||e)};}
      await chrome.debugger.attach({tabId},"1.3");
      try{
        if(!await allowed())throw Error("article_repair_order_scope_unconfirmed");
        const target=await aim(startPhase||"A");
        if(!target||(target.status!=="repair_order_target"&&target.status!=="repair_order_stray_target")||!Number.isFinite(target.point?.x)||!Number.isFinite(target.point?.y))
          return {status:"repair_order_failed",reason:target?.status||"repair_order_target_unconfirmed",evidence:target?.evidence||null};
        let aimPoint=target.point,currentPhase=startPhase||"A";
        const vkey=code=>code==="Backspace"?8:code==="Home"?36:code==="End"?35:code==="ArrowLeft"?37:code==="ArrowRight"?39:0;
        const press=async(code,mods)=>{
          await chrome.debugger.sendCommand({tabId},"Input.dispatchKeyEvent",
            {type:"rawKeyDown",code,key:code,windowsVirtualKeyCode:vkey(code),nativeVirtualKeyCode:vkey(code),modifiers:mods||0});
          await chrome.debugger.sendCommand({tabId},"Input.dispatchKeyEvent",
            {type:"keyUp",code,key:code,windowsVirtualKeyCode:vkey(code),nativeVirtualKeyCode:vkey(code),modifiers:mods||0});
        };
        const exec={
          click:async()=>{
            if(!await allowed())throw Error("article_repair_order_scope_unconfirmed");
            // 点击前重新瞄准:坐标在滚动/布局变化后可能过时,
            // aim 内部做隔帧几何稳定核验,命中失败即抛,绝不盲点旧坐标。
            // 两次瞄准比对:间隔一个真实帧周期,坐标一致才算布局稳定;
            // 不一致说明还在抖动,等一拍重试,绝不拿过时坐标盲点。
            let fresh=null;
            for(let attempt=0;attempt<3;attempt++){
              const a=await aim(currentPhase);
              await new Promise(r=>setTimeout(r,130));
              const b=await aim(currentPhase);
              const ok=t=>(t&&(t.status==="repair_order_target"||t.status==="repair_order_stray_target")&&Number.isFinite(t.point?.x)&&Number.isFinite(t.point?.y));
              if(ok(a)&&ok(b)&&Math.abs(a.point.x-b.point.x)<0.5&&Math.abs(a.point.y-b.point.y)<0.5){fresh=b;break;}
            }
            if(!fresh)throw Error("repair_order_aim_unstable");
            aimPoint=fresh.point;
            await chrome.debugger.sendCommand({tabId},"Input.dispatchMouseEvent",{type:"mousePressed",x:aimPoint.x,y:aimPoint.y,button:"left",clickCount:1,modifiers:0});
            await chrome.debugger.sendCommand({tabId},"Input.dispatchMouseEvent",{type:"mouseReleased",x:aimPoint.x,y:aimPoint.y,button:"left",clickCount:1,modifiers:0});
          },
          key:async(code,mods,count=1)=>{
            if(!await allowed())throw Error("article_repair_order_scope_unconfirmed");
            for(let i=0;i<count;i++)await press(code,mods);
          },
          cut:async()=>{
            if(!await allowed())throw Error("article_repair_order_scope_unconfirmed");
            await press("Backspace",0);
          },
          wait:ms=>new Promise(r=>setTimeout(r,ms)),
          repick:async(phase)=>{
            if(!await allowed())throw Error("article_repair_order_scope_unconfirmed");
            const next=await aim(phase);
            if(!next||(next.status!=="repair_order_target"&&next.status!=="repair_order_stray_target")||!Number.isFinite(next.point?.x)||!Number.isFinite(next.point?.y))
              throw Error("repair_order_repick_failed:"+(next?.status||"unknown"));
            aimPoint=next.point;currentPhase=phase;
          },
        };
        if(typeof perform!=="function")return {status:"repair_order_failed",reason:"perform_missing"};
        return await perform(exec);
      }finally{try{await chrome.debugger.detach({tabId});}catch{}}
    }

    async function runJob(token, job) {
      const {task, day, actor, action, packet, public_url} = job;
      const snapshot=action==="editor_snapshot"||action==="editor_snapshot_ordered";
      const slotRepair=action==="editor_slot_repair";
      const profile=action==="observe_profile"?"https://x.com/ymtuanlive":null;
      if(profile && packet?.profile_lookup?.url!==profile)return;
      let profilePost=null;
      if (!Number.isSafeInteger(task) || !day || !actor || !packet?.operation) return;
      const inventory=typeof packet.after_slot_repair_at==="string";
      if(inventory&&(!snapshot||task!==487||action!=="editor_snapshot_ordered"||
         globalThis.YangmaoArticles?.editorModelInventory!=="article-editor-model-inventory-v1"||
         !Number.isFinite(Date.parse(packet.expires_at))))return;
      if(snapshot&&(job.attempt!==(inventory?2:1)||job.manual_recheck!==true||packet.execution!=="editor_snapshot_read_only"||
         globalThis.YangmaoArticles?.editorSnapshot!=="article-editor-read-only-v1"||
         action==="editor_snapshot_ordered"&&globalThis.YangmaoArticles?.editorSnapshotOrdered!=="article-editor-order-v1"))return;
      if(slotRepair&&(task!==487||job.attempt!==1||!Number.isFinite(Date.parse(packet.expires_at))||
         packet.execution!=="editor_slot_once"||globalThis.YangmaoArticles?.editorSlotRepair!=="article-editor-slot-once-v1"))return;
      if(packet.resume_layout){
        // saved_media_readback renews as attempt=prior_attempt+1 with prior>=2
        // (the first readback runs at prior=2, renewals keep incrementing);
        // every other stream resume shape stays first-resume-only at attempt 2.
        const streamState=packet.resume_layout.stream_state;
        const prior=packet.resume_layout.prior_attempt;
        const expected=streamState==="saved_media_readback"&&Number.isSafeInteger(prior)&&prior>=2?prior+1:2;
        if(action!=="layout"||job.attempt!==expected||
           globalThis.YangmaoArticles?.layoutResume!=="article-inline-slot-v1")return;
      }
      if(packet.resume_layout?.stream_state==="saved_body_cover"){
       if(globalThis.YangmaoArticles?.savedBodyCover!=="saved-body-cover-v1")return;
     }else if(packet.resume_layout?.stream_state==="saved_media_readback"){
       if(globalThis.YangmaoArticles?.savedMediaReadback!=="saved-media-readback-v1")return;
     }else if(packet.resume_layout?.stream_state&&globalThis.YangmaoArticles?.streamLayoutResume!=="article-markdown-stream-resume-v1")return;
      const pickup=packet.resume_picker;
      const saved=packet.resume_persisted,checkpoint=packet.resume_checkpoint;
      if(checkpoint&&(action!=="layout"||job.attempt!==checkpoint.prior_attempt+1||
        globalThis.YangmaoArticles?.streamCheckpoint!=="article-stream-saved-checkpoint-v1"||
        checkpoint.use_saved_only===true&&globalThis.YangmaoArticles?.streamPersistedSide!=="article-stream-persisted-side-v3"))return;
      if(saved&&(action!=="layout"||![5,6,7,8].includes(job.attempt)||saved.prior_attempt!==4||
         Boolean(saved.visibility_recheck)!==(job.attempt>=6)||Boolean(saved.hydration_recheck)!==(job.attempt===7)||
         Boolean(saved.visual_resume)!==(job.attempt===8)||
         globalThis.YangmaoArticles?.streamMediaPersistence!=="article-stream-persistence-v1"))return;
      if(pickup&&(action!=="layout"||![3,4].includes(job.attempt)||pickup.prior_attempt!==job.attempt-1||
        globalThis.YangmaoArticles?.pickerLayoutResume!=="article-inline-picker-resume-v1"))return;
      if(packet.repair_frozen_tail&&(action!=="submit_due"||
         (packet.repair_frozen_tail.misordered_tail===true?(
           packet.repair_frozen_tail.saved_tail_continuation===true?(
             globalThis.YangmaoArticles?.frozenTailOrderResume!=="article-frozen-tail-order-resume-v1"||
             job.attempt!==(packet.repair_frozen_tail.previous_attempt||0)+1):
             (globalThis.YangmaoArticles?.frozenTailOrder!=="article-frozen-tail-order-v1"||
             packet.repair_frozen_tail.previous_attempt!==4||job.attempt!==5)):
           globalThis.YangmaoArticles?.frozenTailRepair!=="article-frozen-tail-repair-v1")||(
           packet.repair_frozen_tail.previous_fingerprint&&
           globalThis.YangmaoArticles?.frozenTitleRepair!=="article-frozen-title-repair-v1")))return;
      const creating = action === "create_draft";
      const reconciling = action === "reconcile_create";
      const creation = creating || reconciling;
      const home = "https://x.com/compose/articles";
      if (creation && packet.home !== home) return;
      const deadline = Date.parse(packet.expires_at || "") || (Date.now() + 30 * 60000);
      // 链式动作没有 expires_at（不是时钟件），给传输层自己的最长执行保险：
      // 单动作 30 分钟,超时即弃,结果未知如实上报。写动作服务端不重派。
      const hardDeadline = Number.isFinite(Date.parse(packet.expires_at || "")) ? deadline : Date.now() + 30 * 60000;
      let win = null, tabId = null, initialDocument=null, ownsWindow = false;
      let result = {status:"not_completed", reason:"transport_not_started"},pickerBinding=null,supplementalStop=null;
      const mediaProbes=[];
      const assertTime = () => {
        if (Date.now() >= hardDeadline) throw new Error("article_transport_window_closed");
      };
      const networkStop = () => {
        const entry = tabId == null ? null : stops.get(tabId);
        if(entry?.reason)return entry;
        if(supplementalStop?.reason)return supplementalStop;
        if(!profile)return null;
        const limited=entry?.narrow?.find(e=>e.http_status===429&&
          /\/graphql\/[^/]+\/(?:UserByScreenName|UserTweets|UserTweetsAndReplies|TweetDetail)$/.test(e.endpoint||""));
        return limited?{...limited,scoped_profile_readback:true}:null;
      };
      try {
        if(action==="observe_public"&&job.manual_recheck===true)assertTime();
        if (reconciling) {
          const original = packet.baseline?.tab_id;
          if (!Number.isSafeInteger(original)) throw new Error("article_creation_original_tab_required");
          const tab = await chrome.tabs.get(original);
          if (!tab || tab.incognito || !Number.isSafeInteger(tab.windowId) || tab.id !== original) {
            throw new Error("article_creation_original_tab_required");
          }
          tabId = original;
          win = {id:tab.windowId};
          if (stops.get(tabId)?.reason) throw new Error("article_access_stop_network");
        } else if(pickup){
          if(!Number.isSafeInteger(pickup.tab_id)||!Number.isSafeInteger(pickup.window_id)||
             !/^[0-9a-f]{32}$/i.test(pickup.document_id||"")||packet.editor!==home+"/edit/"+packet.draft_id)
            throw Error("article_picker_scope_invalid");
          const verify=globalThis.YangmaoTabLedger?.verifyArticleLayout;
          if(typeof verify!=="function")throw Error("article_picker_binding_unavailable");
          let own;
          for(let i=0;i<4;i++){
            if(stops.get(pickup.tab_id)?.reason)throw Error("article_access_stop_network");
            own=await verify(pickup.tab_id,{windowId:pickup.window_id,documentId:pickup.document_id,url:packet.editor,
                key:"stream-layout:"+packet.operation});
            if(own.mine||!["same_target_pending","same_target_loading"].includes(own.reason))break;
            if(i<3)await waiting(400);
          }
          pickerBinding={reason:own.reason??null,...own.evidence};
          if(!own.mine)throw Error("article_picker_"+own.reason);
          const tab=own.tab;
          tabId=tab.id;win={id:tab.windowId};initialDocument=pickup.document_id;ownsWindow=true;
          if(networkStop())throw Error("article_access_stop_network");
        } else {
          // The extension cannot inspect a new about:blank document. Open the bound
          // business URL and verify the tab returned by windows.create on that URL.
          if(!creating && (!/^\d{15,20}$/.test(packet.draft_id) ||
             packet.editor!==home+"/edit/"+packet.draft_id))throw Error("article_grant_identity_invalid");
          const initial=creating?home:profile|| (action==="observe_public"?public_url:
            (action==="reopen_draft"||action==="private_preview")?packet.editor+"/preview":packet.editor);
          if(action==="observe_public"&&!/^https:\/\/x\.com\/ymtuanlive\/status\/[1-9]\d{14,19}$/.test(initial))
            throw Error("article_public_url_invalid");
          win=await chrome.windows.create({type:"normal",url:initial,focused:false,incognito:false});
          const t=win?.tabs?.length===1?win.tabs[0]:null;
          if(!win||win.incognito||!t||t.incognito||t.windowId!==win.id||!Number.isSafeInteger(t.id))
            throw Error("article_transport_tab_unconfirmed");
          ownsWindow=true;tabId=t.id;
          if(!stops.has(tabId))stops.set(tabId,null);
          const until=Math.min(hardDeadline,Date.now()+25000);
          let verified=false;
          while(Date.now()<until){
            if(networkStop())throw Error("article_access_stop_network");
            const current=await chrome.tabs.get(tabId);
            if(current.incognito||current.windowId!==win.id)throw Error("article_transport_tab_changed");
            if(current.status==="complete"&&!current.pendingUrl&&current.url===initial){
              const [doc]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:()=>location.href});
              if(doc?.frameId===0&&doc.documentId&&doc.result===initial){
                initialDocument=doc.documentId;verified=true;break;
              }
            }
            if(current.url?.startsWith("https://x.com/")&&current.url!==initial&&!current.pendingUrl){
              if(/^https:\/\/x\.com\/(?:i\/flow\/|account\/access)/.test(current.url))
                throw Error("article_platform_auth_or_challenge");
              throw Error("article_transport_left_original_url");
            }
            await waiting(300);
          }
          if(!verified)throw Error("article_transport_navigation_incomplete");
        }
        if(!stops.has(tabId))stops.set(tabId,null);

        async function guard(scope) {
          assertTime();
          if (!scope || scope.tabId !== tabId) return false;
          if (networkStop()) return false;
          try {
            const current = await chrome.tabs.get(tabId);
            if (current.incognito || current.windowId !== win.id) return false;
            if(pickup&&(current.pinned||current.discarded||current.pendingUrl||current.url!==packet.editor||scope.url!==packet.editor))
              return false;
            if(snapshot)return scope.action==="read"&&scope.url===packet.editor&&
              current.url===packet.editor&&!current.pendingUrl;
            if(slotRepair)return ["slot_repair_probe","slot_repair_focus","slot_repair_caret","slot_repair_enter"].includes(scope.action)&&
              scope.url===packet.editor&&current.url===packet.editor&&!current.pendingUrl&&!current.pinned;
            if (creation) {
              const seenEditor = /^https:\/\/x\.com\/compose\/articles\/edit\/\d{8,32}$/;
              return (scope.url === home || seenEditor.test(scope.url)) &&
                (current.url === home || (creating && current.url === "about:blank") || seenEditor.test(current.url));
            }
            // 动作生命周期内允许 editor/preview/public 之间的既定导航,
            // 不许落到其它对象。URL 核对由模块自己的 wrong_object 精确判定。
            const own = profile?[profile,profilePost].filter(Boolean):
              [packet.editor, packet.editor + "/preview", public_url].filter(Boolean);
            if (current.url && current.url !== "about:blank" && !own.some(u => current.url === u || current.url.startsWith(u + "?") || current.url.startsWith(u + "#"))) {
              // observe_draft 阶段之外,read 动作允许中间加载态;导航中 pendingUrl 算本对象
              const pendingOk = current.pendingUrl && own.some(u => current.pendingUrl === u || current.pendingUrl.startsWith(u + "?"));
              if (!pendingOk) return false;
            }
          } catch { return false; }
          // 发布类动作前核稿件当前审定版与最后时限:版本翻版或过期立即停止,
          // 服务端 claim_scheduled 还会原子复核,这里是传输层的提前停手。
          // 装版写相位与发布写相位同名单:文字、封面、正文图、原生换行。
          if (["text","cover_file","crop_cover","inline_open","inline_picker","inline_file","native_enter","stream_paste","stream_media_open","stream_native_tail","stream_picker_dismiss",
               "stream_restore","repair_tail","repair_order_paste","repair_order_focus","publish","publish_ready","publish_confirm","publish_outcome"].includes(scope.action)) {
            if (scope.expires_at && Date.now() >= Date.parse(scope.expires_at)) return false;
            try {
              const reply = await post({step:"inspect", operation:packet.operation});
              const rp = reply?.packet;
              if (!rp || rp.revision !== packet.revision || rp.fingerprint !== packet.fingerprint) return false;
            } catch { return false; }
          }
          return true;
        }

        async function post(command) {
          assertTime();
          if(snapshot&&command.step!=="record_stop")throw Error("article_snapshot_is_read_only");
          if(slotRepair&&!["record_stop","claim_editor_slot_insert"].includes(command.step))throw Error("article_slot_repair_scope_unconfirmed");
          const response = await fetch(endpoint, {method:"POST", signal:AbortSignal.timeout(8000), headers:{
            "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
          }, body:JSON.stringify({action:"command", run_action:action, attempt:job.attempt, day, task, actor, command})});
          // 只有 HTTP 成功才返回后端 JSON;409/拒绝不推断含义、不作为重发
          // 依据,但服务端拒绝原文必须随回执保留——它是区分「正文确实不符,
          // 人工裁断」和「服务端核验被拒于竞态/格式」的唯一证据,丢掉它
          // 就没法复核一次 409 到底是哪一种。正文截断在 160 字内,
          // 不含凭据、不含正文内容,只有后端固定错误短句。
          if (!response.ok) {
            let detail=null;
            try {const reply=await response.json();if(typeof reply?.error==="string")detail=reply.error.slice(0,160);} catch {}
            const o=command.observed;
            throw Object.assign(new Error("article_workbench_refused_"+response.status+":"+(detail||"detail_unavailable")),{
              phase:command.phase||command.step,evidence:{http_status:response.status,server_reason:detail,
                ...(o?{observed_blocks:Array.isArray(o.blocks)?o.blocks.length:null,
                  cover_id:o.cover?.id||null,inline_seen:Array.isArray(o.images)?o.images.length:null}:{})}});
          }
          return response.json();
        }

        async function navigate(id, url, opts = {}) {
          assertTime();
          if (id !== tabId) throw new Error("article_transport_tab_changed");
          const before = await chrome.tabs.get(id);
          if(profile){
            if(!profilePost&&opts.profileCandidate===url&&/^https:\/\/x\.com\/ymtuanlive\/status\/[1-9]\d{14,19}$/.test(url)&&
               before.url===profile&&!before.pendingUrl&&!before.incognito&&before.windowId===win.id)profilePost=url;
            else throw new Error("article_transport_navigation_refused");
          } else {
            const allowed = creation ? (creating ? [home] : []) : [packet.editor, packet.editor + "/preview", public_url].filter(Boolean);
            if (!allowed.includes(url)) throw new Error("article_transport_navigation_refused");
          }
          const needReload = opts.reloadIfSame || before.url !== url;
          if (networkStop()) throw new Error("article_access_stop_network");
          if (needReload) await chrome.tabs.update(id, {url});
          const until = Math.min(hardDeadline, Date.now() + 25000);
          while (Date.now() < until) {
            if (networkStop()) throw new Error("article_access_stop_network");
            const current = await chrome.tabs.get(id);
            if (current.incognito || current.windowId !== win.id) throw new Error("article_transport_tab_changed");
            if (current.status === "complete" && current.url === url && (!current.pendingUrl || current.pendingUrl === current.url)) {
              return;
            }
            await waiting(350);
          }
          throw new Error("article_transport_navigation_incomplete");
        }

        async function media(href) {
          assertTime();
          // href 形状 /api/days/:day/media/:fact/:id,换成配对窄口。
          const match = /^\/api\/days\/(\d{4}-\d{2}-\d{2})\/media\/([^/]+)\/([a-f0-9]{64})$/.exec(href || "");
          if (!match || match[1] !== day || action !== "layout"&&
            !(action==="reopen_draft"&&packet.material?.markdown_stream===true)) throw new Error("article_media_address_invalid");
          const scope = new URLSearchParams({task:String(task),operation:packet.operation});
          const response = await fetch(mediaEndpoint + match[1] + "/" + match[2] + "/" + match[3] + "?" + scope,
            {signal:AbortSignal.timeout(8000),headers:{"X-YM-Extension-Pairing":token}});
          if (!response.ok) throw new Error("article_media_unavailable_" + response.status);
          return response.arrayBuffer();
        }

        // Mirrors the old post-upload reopen check. Keep the working page
        // intact until a separate, read-only document proves the saved image.
        // 改题复签 submit 包在单一受保护流内重开原稿:沿用 layout 同款只读重开路径,
        // 但限 submit_due+title-repair 包;像素身份跨重开实例必然换本地 id,
        // 其核认由 articles.js 的 journal 证据桥承担(见下方 identity 分支)。
        const titleRepairSubmit=action==="submit_due"&&typeof packet.repair_frozen_tail?.previous_fingerprint==="string"&&packet.material?.markdown_stream===true;
        async function reopenStreamMedia(oldDocument,readSaved,verifyOriginal,previewOnly=false){
          const url=packet.editor+(previewOnly?"/preview":"");
          if((action!=="layout"&&!titleRepairSubmit)||packet.material?.markdown_stream!==true||oldDocument!==initialDocument||
             !await guard({tabId,action:"stream_restore",url:packet.editor}))throw Error("article_stream_reopen_scope_unconfirmed");
          const clean=(t,id,w)=>t?.id===id&&t.windowId===w&&!t.incognito&&!t.pinned&&!t.discarded&&t.url===url&&!t.pendingUrl;
          const cap=()=>Math.min(hardDeadline,Date.now()+25000);
          async function boundTop(id,window,notDoc){
            const until=cap();
            while(Date.now()<until){
              if(networkStop()||stops.get(id)?.reason)throw Error("article_access_stop_network");
              const t=await chrome.tabs.get(id);
              if(t.incognito||t.pinned||t.windowId!==window)break;
              if(clean(t,id,window)&&t.status==="complete"){
                const [probe]=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},func:()=>location.href});
                if(probe?.frameId===0&&probe.result===url&&probe.documentId&&probe.documentId!==notDoc)return probe.documentId;
              }else if(t.url?.startsWith("https://x.com/")&&t.url!==url&&!t.pendingUrl)break;
              await waiting(350);
            }
            return null;
          }
          let proof=null, probeTab=null, probeWindow=null, probeDoc=null;
          try{
            const w=await chrome.windows.create({type:"normal",url,focused:false,incognito:false});
            const t=w?.tabs?.length===1?w.tabs[0]:null;
            if(t&&!w.incognito&&!t.incognito&&t.windowId===w.id&&Number.isSafeInteger(t.id)){
              probeTab=t.id;probeWindow=w.id;
              if(!stops.has(probeTab))stops.set(probeTab,null);
              probeDoc=await boundTop(probeTab,probeWindow,oldDocument);
              if(probeDoc){
                const readerGuard=async scope=>{
                  const allowed=previewOnly?["read","article_readback_reveal","article_media_visual","article_preview_cover_probe"]:
                    ["read","stream_media_reveal","article_readback_reveal","article_media_visual"];
                  if(!allowed.includes(scope?.action)||scope.tabId!==probeTab||scope.url!==url||
                     Date.now()>=hardDeadline||networkStop()||stops.get(probeTab)?.reason)return false;
                  return clean(await chrome.tabs.get(probeTab),probeTab,probeWindow);
                };
                proof=await readSaved(probeTab,probeDoc,readerGuard);
              }
            }
          }finally{
            if(probeTab!==null){
              supplementalStop=stops.get(probeTab)||supplementalStop;
              const receipt={tab_id:probeTab,window_id:probeWindow,document_id:probeDoc,
                mode:previewOnly?"private_preview":"editor_reopen",persisted:!!proof,closed:false,reason:"document_not_bound"};
              try{
                const current=await chrome.tabs.get(probeTab);
                if(clean(current,probeTab,probeWindow)&&probeDoc){
                  const [same]=await chrome.scripting.executeScript({target:{tabId:probeTab,documentIds:[probeDoc]},
                    func:target=>location.href===target,args:[url]});
                  if(same?.frameId===0&&same.documentId===probeDoc&&same.result===true&&
                     clean(await chrome.tabs.get(probeTab),probeTab,probeWindow)){
                    await chrome.tabs.remove(probeTab);
                    receipt.closed=!(await chrome.windows.getAll({populate:true}))
                      .some(w=>w.tabs?.some(t=>t.id===probeTab));
                    receipt.reason=receipt.closed?"closed_owned_tab":"still_present_after_close";
                  }else receipt.reason="ownership_changed";
                }
              }catch{receipt.reason="closure_unconfirmed";}
              mediaProbes.push(receipt);
              stops.delete(probeTab);
            }
          }
          if(networkStop())throw Error("article_access_stop_network");
          if(previewOnly)return proof;
          if(!proof||!await verifyOriginal()||!clean(await chrome.tabs.get(tabId),tabId,win.id))return null;
          const [owner]=await chrome.scripting.executeScript({target:{tabId,documentIds:[oldDocument]},
            func:target=>location.href===target,args:[url]});
          if(owner?.frameId!==0||owner.documentId!==oldDocument||owner.result!==true||
             !await guard({tabId,action:"stream_restore",url}))return null;
          await chrome.tabs.reload(tabId);
          const reopened=await boundTop(tabId,win.id,oldDocument);
          if(!reopened)return null;
          const result=await readSaved(tabId,reopened,guard);
          const identity=o=>JSON.stringify([o?.saved_cover_verified?.source_sha??o?.observed?.cover?.id??null,Array.isArray(o?.saved_media_verified)?
            o.saved_media_verified.map(i=>[i.after,i.source_sha]):o?.observed?.images.map(i=>i.id)]);
          // 改题 submit 流的读数是纯观察(无像素证据形态),跨实例本地媒体 id 必然不同;
          // 其身份核对由 articles.js 的 journal 证据桥承担,这里只要求两边都读到了观察。
          if(!result||(titleRepairSubmit?!result.observed:identity(result)!==identity(proof)))return null;
          initialDocument=reopened;
          return result;
        }

        async function readCheckpointOriginal(read){
          if(action!=="layout"||!checkpoint||checkpoint.use_saved_only===true||!Number.isSafeInteger(checkpoint.original_tab_id)||
             !Number.isSafeInteger(checkpoint.original_window_id)||checkpoint.original_tab_id===tabId||
             !/^[a-f0-9]{32}$/i.test(checkpoint.original_document_id||""))throw Error("article_checkpoint_original_scope_unconfirmed");
          const previous=checkpoint.original_tab_id, document=checkpoint.original_document_id, url=packet.editor;
          const key="stream-layout:"+packet.operation;
          const proof=await globalThis.YangmaoTabLedger?.verifyArticleLayout(previous,{key,url,documentId:document,
            windowId:checkpoint.original_window_id});
          if(!proof?.mine)throw Object.assign(Error("article_checkpoint_original_scope_unconfirmed"),{
            evidence:{previous_tab:previous,document,reason:proof?.reason??null}});
          const had=stops.has(previous);
          if(!had)stops.set(previous,null);
          try{
            const readerGuard=async scope=>{
              if(scope?.tabId!==previous||scope.url!==url||
                 !["read","article_media_visual","inline_upload_state"].includes(scope.action)||
                 Date.now()>=hardDeadline||networkStop()||stops.get(previous)?.reason)return false;
              const t=await chrome.tabs.get(previous);
              return t.id===previous&&t.windowId===checkpoint.original_window_id&&!t.pendingUrl&&t.url===url&&
                     !t.discarded&&!t.pinned&&!t.incognito;
            };
            return await read(previous,document,readerGuard);
          }finally{
            supplementalStop=stops.get(previous)||supplementalStop;
            if(!had)stops.delete(previous);
          }
        }

        async function readVisualCdn(href){
          const url=new URL(href);
          if(!["layout","reopen_draft"].includes(action)||packet.material?.markdown_stream!==true||url.origin!=="https://pbs.twimg.com"||
             url.username||url.password||url.hash||!/^\/media\/[A-Za-z0-9_-]+(?:[.:][A-Za-z0-9_-]+)*$/.test(url.pathname)||
             [...url.searchParams].some(([k,v])=>!["format","name"].includes(k)||!/^[A-Za-z0-9_:-]{1,40}$/.test(v))||
             !await guard({tabId,action:action==="layout"?"stream_restore":"article_media_visual",url:packet.editor}))
            throw Error("article_visual_cdn_scope_unconfirmed");
          const response=await fetch(url.href,{credentials:"omit",redirect:"error",signal:AbortSignal.timeout(12000)});
          const stop=({401:"login_required",403:"access_denied",429:"rate_limit"})[response.status];
          if(stop){supplementalStop={reason:stop,http_status:response.status,network:{
            observed_at:new Date().toISOString(),surface:"private_preview_media"}};throw Error("article_access_stop_network");}
          if(!response.ok||!/^image\/(?:png|jpeg|webp|avif)(?:\s*;|$)/i.test(response.headers.get("content-type")||""))
            throw Error("article_visual_cdn_unavailable_"+response.status);
          const declared=Number(response.headers.get("content-length"));
          if(declared>16*1024*1024)throw Error("article_visual_cdn_too_large");
          const bytes=await response.arrayBuffer();
          if(!bytes.byteLength||bytes.byteLength>16*1024*1024)throw Error("article_visual_cdn_size_unconfirmed");
          return bytes;
        }

        const grant = {action, task, tabId, packet, publicUrl: public_url,
          ...(snapshot||slotRepair?{documentId:initialDocument}:{})};
        result = await globalThis.YangmaoArticles.run(grant,
          {guard, post, navigate, media,reopenStreamMedia,readVisualCdn,readCheckpointOriginal,
            layoutPreview:(documentId,readSaved)=>reopenStreamMedia(documentId,readSaved,null,true),
            nativeTail:async(documentId,aim,position)=>{
              const allowed=async()=>action==="layout"&&packet.material?.markdown_stream===true&&documentId===initialDocument&&
                await guard({tabId,action:"stream_native_tail",url:packet.editor})&&
                await chrome.tabs.get(tabId).then(t=>t.windowId===win.id&&t.active&&!t.incognito&&!t.pinned&&!t.pendingUrl&&t.url===packet.editor,()=>false);
              return placeTail(tabId,allowed,aim,position);
            },
            repairOrder:async(documentId,aim,perform,startPhase)=>{
              const allowed=async()=>action==="submit_due"&&packet.material?.markdown_stream===true&&documentId===initialDocument&&
                typeof packet.repair_frozen_tail?.previous_fingerprint==="string"&&packet.repair_frozen_tail.misordered_tail===true&&
                await guard({tabId,action:"repair_tail",url:packet.editor})&&
                await chrome.tabs.get(tabId).then(t=>t.windowId===win.id&&!t.incognito&&!t.pinned&&!t.pendingUrl&&t.url===packet.editor,()=>false);
              return repairOrderSurgery(tabId,allowed,aim,perform,startPhase);
            },
            enterRepair:async(id,documentId,checkCaret)=>{
              if(!slotRepair||id!==tabId||documentId!==initialDocument||
                 !await guard({tabId,action:"slot_repair_enter",url:packet.editor}))
                throw Error("article_slot_native_scope_unconfirmed");
              return enter(id,documentId,packet.editor,()=>Boolean(networkStop())||Date.now()>=hardDeadline,checkCaret);
            },
            enter:async(id,documentId)=>{
            if (action !== "layout" || id !== tabId || !await guard({tabId,action:"native_enter"})) {
              throw new Error("article_native_input_document_unconfirmed");
            }
            return enter(tabId, documentId, packet.editor, ()=>Boolean(networkStop())||Date.now()>=hardDeadline);
          }});
      } catch (error) {
        result = {status:"transport_failed", reason:String(error?.message || error).slice(0, 200)};
      } finally {
        if(pickerBinding)result.picker_binding=pickerBinding;
        if(mediaProbes.length)result.media_probes=mediaProbes;
        const observed = networkStop();
        if (observed) {
          const reason = ({401:"login_required", 403:"access_denied", 429:"rate_limit"})[observed.http_status];
          const observed_at = observed.network?.observed_at;
          let stopRecorded = false;
          if (reason && observed_at && !observed.scoped_profile_readback) {
            try {
              // 访问停点已经发生；归档它不受同一业务执行窗口截止约束。
              const response = await fetch(endpoint, {method:"POST", signal:AbortSignal.timeout(4000), headers:{
                "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
              }, body:JSON.stringify({action:"command", run_action:action, attempt:job.attempt, day, task, actor, command:{
                step:"record_stop", operation:packet.operation, reason, observed_at, http_status:observed.http_status,
              }})});
              stopRecorded = response.ok;
            } catch {}
          }
          result = {...result, status:"access_stop", stop:reason || observed.reason,
            stop_recorded:stopRecorded, network:observed};
        }
        // 只收本单自产标签,绝不整窗关:标签必须仍在原窗、且停留在本动作
        // 自己的地址(过渡页/编辑器/预览/公开页/建稿主页之一)。操作者把
        // 它导航去了别处、挪了窗,或窗里后来进了别的页,一律原样保留——
        // 草稿在云端,留着标签不丢内容,误关才会丢操作者的现场。
        let preserveLayout=false;
        if(action==="layout"&&ownsWindow&&tabId!==null&&packet.material?.markdown_stream===true){
          const key="article-layout:"+packet.operation;
          const stored=await chrome.storage.local.get(key).catch(()=>null);
          const journal=stored?.[key], workspace=journal?.stream_workspace;
          preserveLayout=!stored||journal?.stream_layout===true&&journal.draft_id===packet.draft_id&&
             journal.fingerprint===packet.fingerprint&&workspace?.tab_id===tabId&&workspace.editor===packet.editor;
          if(preserveLayout){
            let reason="article_save_or_reopen_unverified", bound=false;
            try{
              const t=await chrome.tabs.get(tabId);
              if(workspace?.document_id&&t.windowId===win.id&&t.url===packet.editor&&!t.pendingUrl&&!t.incognito){
                const [proof]=await chrome.scripting.executeScript({target:{tabId,documentIds:[workspace.document_id]},
                  func:url=>location.href===url,args:[packet.editor]});
                if(proof?.frameId===0&&proof.documentId===workspace.document_id&&proof.result===true){
                  const ledger=globalThis.YangmaoTabLedger;
                  bound=await ledger?.open(tabId,{lane:"x-article",key:"stream-layout:"+packet.operation,url:packet.editor,
                    windowId:win.id,documentId:workspace.document_id,preserveOwner:true,retention:"evidence",reason})===true;
                }
              }
            }catch{reason="article_save_and_tab_ownership_unverified";}
            result.working_tab={tab_id:tabId,window_id:win.id,document_id:workspace?.document_id??null,
              retained:true,owned:bound,reason};
          }
        }
        let closedOwnTab=false;
        if((snapshot||slotRepair)&&tabId!==null&&win){
          const cleanup={tab_id:tabId,window_id:win.id,document_id:initialDocument,
            closed:false,window_gone:false,reason:"ownership_unconfirmed"};
          try{
            const t=await chrome.tabs.get(tabId);
            if(!t.incognito&&!t.pinned&&t.windowId===win.id&&t.url===packet.editor&&!t.pendingUrl&&initialDocument){
              const [proof]=await chrome.scripting.executeScript({target:{tabId,documentIds:[initialDocument]},
                func:url=>location.href===url,args:[packet.editor]});
              if(proof?.frameId===0&&proof.documentId===initialDocument&&proof.result===true){
                const final=await chrome.tabs.get(tabId);
                if(final.windowId===win.id&&!final.pinned&&!final.incognito&&final.url===packet.editor&&!final.pendingUrl){
                  await chrome.tabs.remove(tabId);
                  const rest=await chrome.windows.getAll({populate:true});
                  cleanup.closed=!rest.some(w=>w.tabs?.some(t=>t.id===tabId));
                  closedOwnTab=cleanup.closed;
                  cleanup.window_gone=!rest.some(w=>w.id===win.id);
                  cleanup.reason=cleanup.closed?"closed_owned_tab":"tab_still_present";
                }
              }
            }
          }catch {cleanup.reason="close_unconfirmed";}
          result.page_cleanup=cleanup;
        }else if (!preserveLayout && ownsWindow && win && Number.isSafeInteger(win.id) && tabId !== null &&
            (!creating || result.status === "draft_bound")) {
          try {
            const own=profile?[profile,profilePost].filter(Boolean):
              [waitingPage,packet.editor,packet.editor+"/preview",public_url,creation?home:null].filter(Boolean);
            const current=await chrome.tabs.get(tabId).catch(()=>null);
            if(current&&!current.incognito&&current.windowId===win.id&&own.some(u=>
               u===waitingPage?current.url===u:
               current.url===u||current.url.startsWith(u+"?")||current.url.startsWith(u+"#"))){
              closedOwnTab=await chrome.tabs.remove(tabId).then(()=>true,()=>false);
            }
          } catch {}
        }
        if(closedOwnTab && ownsWindow && win && Number.isSafeInteger(win.id)){
          const ledger=globalThis.YangmaoTabLedger;
          if(ledger?.closeManagedWindowIfIdle)
            await ledger.closeManagedWindowIfIdle(win.id,{tabId,expectedUrl:packet.editor}).catch(()=>null);
        }
        if (tabId !== null) stops.delete(tabId);
      }
      // 回执是传输义务,失败也只能下次再报——服务端写动作不重派,
      // 未回的结果就是未知,不自动重做。
      try {
        await call(token, {action:"report", operation:packet.operation, run_action:action, task, attempt:job.attempt, result});
      } catch {}
    }

    async function poll() {
      if (engine() !== "chrome" || busy || reloading()) return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const next = await call(token, {action:"next",engine:"chrome",version,capability:"article-transport-v1",legacy_readback:true,attempt_echo:true,pending_reconcile:true,crop_attribution:true,profile_readback:true,
          public_identity_recheck:globalThis.YangmaoArticles?.publicIdentityRecheck===true,
          editor_snapshot:globalThis.YangmaoArticles?.editorSnapshot,editor_snapshot_ordered:globalThis.YangmaoArticles?.editorSnapshotOrdered,editor_model_inventory:globalThis.YangmaoArticles?.editorModelInventory,editor_slot_repair:globalThis.YangmaoArticles?.editorSlotRepair,layout_resume:globalThis.YangmaoArticles?.layoutResume,
          stream_layout_resume:globalThis.YangmaoArticles?.streamLayoutResume,picker_layout_resume:globalThis.YangmaoArticles?.pickerLayoutResume,picker_binding_recheck:"article-inline-picker-binding-v1",stream_media_persistence:globalThis.YangmaoArticles?.streamMediaPersistence,stream_saved_media_visibility:globalThis.YangmaoArticles?.savedMediaVisibility,stream_saved_editor_hydration:globalThis.YangmaoArticles?.savedEditorHydration,stream_visual_media:globalThis.YangmaoArticles?.streamVisualMedia,stream_checkpoint:globalThis.YangmaoArticles?.streamCheckpoint,stream_persisted_side:globalThis.YangmaoArticles?.streamPersistedSide,saved_body_cover:globalThis.YangmaoArticles?.savedBodyCover,saved_media_readback:globalThis.YangmaoArticles?.savedMediaReadback,
          submit_hydration:globalThis.YangmaoArticles?.submitHydration,
          submit_control_ready:globalThis.YangmaoArticles?.submitControlReady,
          frozen_tail_repair:globalThis.YangmaoArticles?.frozenTailRepair,frozen_title_repair:globalThis.YangmaoArticles?.frozenTitleRepair,frozen_tail_order:globalThis.YangmaoArticles?.frozenTailOrder,frozen_tail_order_resume:globalThis.YangmaoArticles?.frozenTailOrderResume});
        const job = next?.job;
        if (!job || reloading()) return;
        if(job.action==="read_legacy_draft"){await readLegacy(token,job);return;}
        if (!["create_draft", "reconcile_create", "layout", "editor_snapshot", "editor_snapshot_ordered", "editor_slot_repair", "private_preview", "reopen_draft", "submit_due", "observe_public", "observe_profile"].includes(job.action)) return;
        await runJob(token, job);
      } finally {
        busy = false;
      }
    }

    return {poll, busy:() => busy};
  }

  globalThis.YangmaoArticleTransport = {create};
})();
