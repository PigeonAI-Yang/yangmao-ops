// 业务标签台账（classic service worker,globalThis.YangmaoTabLedger）。
// 只登记扩展自己打开或登记接管的标签；用户手动开的页面永远不在台账里,
// 也就永远不会被台账路径关闭。任何关闭都必须通过台账的归属核验——
// 标签 ID、窗口、隐身状态、当前 URL、文档 ID 与登记值逐项一致,
// 且没有其他在办引用。漂移（用户导航、页面被复用到别处）即解除登记,
// 该标签交还用户,台账不再碰它。
(() => {
  const STORE_KEY = "ym_tab_ledger";
  const CLOSED_KEY = "ym_tab_cleanup_receipts";
  const closing = new Set();
  let cleanupBusy = false, recovering = false, recoverCursor=0, receiptWrite = Promise.resolve();
  const GROWTH_LANE = "x-growth-read";
  const growthReservationKey = marker => "growth-reservation:" + marker;
  // 在办引用的内存计数:同一标签被两个在办动作引用时,任一结束都不能
  // 导致关闭。service worker 终止会清内存,但那时动作上下文也不存在了,
  // 引用不再活跃,台账的 retention 记录保持原样。
  const refs = new Map();
  let loaded = null;
  let loading = null;
  let workerBoot = Date.now();

  async function read() {
    if (!loaded) {
      loading ??= chrome.storage.local.get(STORE_KEY).then(stored=>{
        loaded = stored[STORE_KEY] && typeof stored[STORE_KEY] === "object" ? stored[STORE_KEY] : {};
      }).finally(()=>{loading=null;});
      await loading;
    }
    return loaded;
  }
  async function write() {
    await chrome.storage.local.set({[STORE_KEY]: loaded});
  }
  const keyOf = tabId => String(tabId);

  async function growthEntries(){
    const store=await read();
    return Object.entries(store).flatMap(([k,e])=>e?.lane===GROWTH_LANE&&e.growth?
      [{tabId:Number.isSafeInteger(Number(k))?Number(k):null,entry:structuredClone(e)}]:[]);
  }

  async function reserveGrowth({key,marker,role,target,anchorTab,anchorUrl,windowId}){
    const store=await read(), k=growthReservationKey(marker);
    if(store[k]||role==="anchor"&&Object.entries(store).some(([id,e])=>
        id.startsWith("growth-reservation:")&&e.growth?.role==="anchor"))
      throw Error("growth_reader_already_reserved");
    store[k]={lane:GROWTH_LANE,key,url:marker,window_id:windowId??null,
      opened_at:new Date().toISOString(),retention:"in_progress",
      growth:{role,marker,target,anchorTab,anchorUrl,issued:false}};
    await write();
  }

  async function attachGrowth(marker,tab){
    const store=await read(), k=growthReservationKey(marker), e=store[k];
    if(!e||!tab||tab.incognito||!Number.isSafeInteger(tab.id)||!Number.isSafeInteger(tab.windowId)||
       e.window_id!=null&&e.window_id!==tab.windowId||store[keyOf(tab.id)]||
       (tab.pendingUrl||tab.url)!==marker)return false;
    e.window_id=tab.windowId;
    store[keyOf(tab.id)]=e;
    delete store[k];
    await write();
    return true;
  }

  async function forgetGrowthReservation(marker){
    const store=await read(), k=growthReservationKey(marker);
    if(store[k]){delete store[k];await write();}
  }

  function growthUrlMatches(e,tab){
    const g=e.growth;
    const allowed=url=>url===g.marker||g.role==="page"&&g.issued&&url===g.target;
    return !!tab&&!tab.incognito&&tab.windowId===e.window_id&&!tab.pinned&&
      (allowed(tab.url)||(!tab.url||tab.url==="about:blank")&&tab.pendingUrl===g.marker)&&
      (!tab.pendingUrl||allowed(tab.pendingUrl));
  }

  async function growthOwnership(e,tab,store){
    if(e.growth.detached||!growthUrlMatches(e,tab))return false;
    if(e.growth.role==="anchor")return true;
    const a=store[keyOf(e.growth.anchorTab)];
    if(a?.lane!==GROWTH_LANE||a.growth?.role!=="anchor"||a.growth.detached||
       a.growth.marker!==e.growth.anchorUrl||a.window_id!==e.window_id)return false;
    const anchor=await chrome.tabs.get(e.growth.anchorTab).catch(()=>null);
    return growthUrlMatches(a,anchor);
  }

  async function issueGrowth(tabId,key){
    const store=await read(), e=store[keyOf(tabId)];
    if(e?.lane!==GROWTH_LANE||e.key!==key||e.growth?.role!=="page"||e.growth.issued||
       !await growthOwnership(e,await chrome.tabs.get(tabId).catch(()=>null),store))return false;
    e.growth.issued=true;
    e.last_seen_at=new Date().toISOString();
    await write();
    return true;
  }

  async function observeGrowth(tabId,tab,detached=false){
    const store=await read(), e=store[keyOf(tabId)];
    if(e?.lane!==GROWTH_LANE||!e.growth||e.growth.detached||(!detached&&growthUrlMatches(e,tab)))return;
    // Once an owned tab was moved or navigated away, a later matching URL is
    // not a renewal of ownership.
    e.growth.detached=true;
    e.reason="growth_returned_to_user";
    e.retention="evidence";
    await write();
  }

  // 登记一个业务标签。lane 是业务线名,key 是业务单标识（用于同单复用
  // 判定,不要求全局唯一格式）,url 是登记时本标签应当停留的地址,
  // retention 是 in_progress / evidence / continuation 之一。重复登记同一
  // 标签不覆盖业务归属(lane/key 不变时保留原 opened_at 与 reason),
  // 只刷新在场时刻——复用已有标签的场景靠这个幂等,引用计数不受影响。
  async function open(tabId, {lane, key, url, windowId, documentId, retention, reason, preserveOwner = false, terminalReader=false, readerAttempt}) {
    if (!Number.isSafeInteger(tabId)) return;
    const store = await read();
    const k = keyOf(tabId);
    const prior = store[k];
    if (preserveOwner && prior && (prior.lane !== lane || prior.key !== String(key ?? "") ||
        prior.window_id !== windowId || prior.url !== url)) return false;
    if (prior && prior.lane === lane && prior.key === String(key ?? "")) {
      delete prior.terminal_cleanup;
      delete prior.reader_attempt;
      if (typeof url === "string") prior.url = url;
      if (Number.isSafeInteger(windowId)) prior.window_id = windowId;
      if (typeof documentId === "string") prior.document_id = documentId;
      prior.retention = retention || prior.retention;
      prior.last_seen_at = new Date().toISOString();
      await write();
      return true;
    }
    store[k] = {
      lane, key: String(key ?? ""), url, window_id: windowId ?? null,
      ...(terminalReader?{terminal_reader:true}:{}),
      ...(terminalReader&&Number.isSafeInteger(readerAttempt?.id)&&Number.isSafeInteger(readerAttempt.post_job)&&
        Number.isFinite(Date.parse(readerAttempt.claimed_at))?{reader_attempt:readerAttempt}:{}),
      document_id: documentId || null, opened_at: new Date().toISOString(),
      retention: retention || "in_progress", reason: reason || null,
      last_seen_at: new Date().toISOString(),
    };
    await write();
    return true;
  }

  // 在办引用的显式取用与归还:执行体开工 use(),收尾 release()。
  // 引用未归零时任何路径都不能关闭标签。登记本身不产生引用——
  // 保留在浏览器里的标签无人持有,正是它可以被审计处置的前提。
  async function use(tabId) {
    const k = keyOf(tabId);
    refs.set(k, (refs.get(k) || 0) + 1);
  }
  async function release(tabId) {
    const k = keyOf(tabId);
    const left = Math.max(0, (refs.get(k) || 1) - 1);
    if (left === 0) refs.delete(k); else refs.set(k, left);
    return left;
  }

  // 标记保留:执行失败或中断,标签留在原处供人工核对,理由落台账。
  async function retain(tabId, reason, retention = "evidence", {expectedLane, expectedKey} = {}) {
    const store = await read();
    const entry = store[keyOf(tabId)];
    if (!entry || expectedLane&&(entry.lane!==expectedLane||entry.key!==expectedKey)) return;
    entry.retention = retention;
    delete entry.terminal_cleanup;
    entry.reason = String(reason || "").slice(0, 180) || "unsettled";
    entry.last_seen_at = new Date().toISOString();
    await write();
  }

  // 归属核验:标签此刻必须仍是登记的那一个——同 ID、同窗口、非隐身、
  // URL 与登记一致、没有在途导航,若登记了文档则文档仍可到达同一地址。
  // 核验不过即解除登记（漂移视为交还用户）,返回 {mine:false}。
  async function verifyMine(tabId) {
    const store = await read();
    const entry = store[keyOf(tabId)];
    if (!entry) return {mine:false, reason:"unregistered"};
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab || tab.incognito) return {mine:false, reason:"incognito"};
      if (entry.window_id != null && tab.windowId !== entry.window_id) return {mine:false, reason:"window_changed"};
      if(entry.lane===GROWTH_LANE&&entry.growth)
        return await growthOwnership(entry,tab,store)?{mine:true,entry,tab}:{mine:false,reason:"growth_not_owned"};
      if (entry.url && tab.url !== entry.url) return {mine:false, reason:"url_drifted"};
      if (tab.pendingUrl && tab.pendingUrl !== entry.url) return {mine:false, reason:"navigation_in_flight"};
      if (entry.document_id) {
        try {
          const [probe] = await chrome.scripting.executeScript({target:{tabId, documentIds:[entry.document_id]},
            func:url => location.href === url, args:[entry.url]});
          if (probe?.documentId !== entry.document_id || probe.result !== true) {
            return {mine:false, reason:"document_changed"};
          }
        } catch { return {mine:false, reason:"document_unreachable"}; }
      }
      return {mine:true, entry, tab};
    } catch { return {mine:false, reason:"tab_gone"}; }
  }

  async function verifyArticleLayout(tabId,{windowId,documentId,url,key}){
    const e=(await read())[keyOf(tabId)];
    const matches=x=>x?.lane==="x-article"&&x.key===key&&x.window_id===windowId&&
      x.document_id===documentId&&x.url===url&&x.retention==="evidence";
    const info={ledger_exists:!!e,ledger_matches:matches(e)};
    const stopped=reason=>({mine:false,reason,evidence:info});
    if(!info.ledger_matches)return stopped("ledger_owner_changed");
    let tab;
    const checkTab=t=>t?.id===tabId&&t.windowId===windowId&&!t.incognito&&!t.pinned&&!t.discarded&&t.url===url;
    try{tab=await chrome.tabs.get(tabId);}catch{return stopped("tab_unreachable");}
    Object.assign(info,{tab_matches:tab?.id===tabId,window_matches:tab?.windowId===windowId,url_matches:tab?.url===url,
      active:typeof tab?.active==="boolean"?tab.active:null,pinned:!!tab?.pinned,incognito:!!tab?.incognito,
      discarded:!!tab?.discarded,pending:tab?.pendingUrl?(tab.pendingUrl===url?"same_target":"different_target"):"none",
      status:tab?.status==="complete"?"complete":tab?.status==="loading"?"loading":null});
    if(!checkTab(tab))return stopped("tab_owner_changed");
    if(tab.pendingUrl)return stopped(tab.pendingUrl===url?"same_target_pending":"tab_navigating");
    let top;
    try{
      [top]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},
        func:target=>({url_matches:location.href===target,ready:document.readyState}),args:[url]});
    }catch{return stopped("top_document_unreachable");}
    info.top_document_matches=top?.frameId===0&&top?.documentId===documentId;
    info.top_url_matches=top?.result?.url_matches===true;
    info.ready=top?.result?.ready||null;
    if(!info.top_document_matches||!info.top_url_matches)return stopped("top_document_changed");
    if(info.ready==="loading")return stopped("same_target_loading");
    let bound;
    try{
      [bound]=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
        func:target=>location.href===target,args:[url]});
    }catch{return stopped("bound_document_unreachable");}
    info.bound_document_matches=bound?.frameId===0&&bound?.documentId===documentId&&bound?.result===true;
    if(!info.bound_document_matches)return stopped("bound_document_changed");
    try{tab=await chrome.tabs.get(tabId);}catch{return stopped("tab_unreachable");}
    if(!checkTab(tab)||tab.pendingUrl||!matches((await read())[keyOf(tabId)]))return stopped("binding_moved");
    return {mine:true,tab,evidence:info};
  }

  // 补充归属信息:标签导航到业务最终地址后更新登记的 URL/文档,
  // 让后续归属核验按最终状态进行。
  async function annotate(tabId, fields, {expectedLane, expectedKey} = {}) {
    const store = await read();
    const entry = store[keyOf(tabId)];
    if (!entry || expectedLane && (entry.lane !== expectedLane || entry.key !== expectedKey)) return false;
    if (["url","document_id","window_id"].some(field=>fields[field]!==undefined&&fields[field]!==entry[field]))
      delete entry.terminal_cleanup;
    if (typeof fields.url === "string") entry.url = fields.url;
    if (typeof fields.document_id === "string") entry.document_id = fields.document_id;
    if (Number.isSafeInteger(fields.window_id)) entry.window_id = fields.window_id;
    entry.last_seen_at = new Date().toISOString();
    await write();
    return true;
  }

  // 解除登记:漂移交还、人工处置或已关闭。不动浏览器里的任何东西。
  async function unregister(tabId) {
    const store = await read();
    if (store[keyOf(tabId)]) {
      delete store[keyOf(tabId)];
      await write();
    }
    refs.delete(keyOf(tabId));
  }

  // 有归属核验的关闭。只在引用归零、归属核验通过时关闭;关闭失败
  // 或中途漂移都返回结果并保留台账记录,可追踪,绝不误关用户页。
  async function closeOwned(tabId, {closeWindowIfSole = false, expectedLane, expectedKey, expectedDocumentId, confirmedGone=false, mayClose, strictTab=false} = {}) {
    if (!Number.isSafeInteger(tabId)) return {closed:false, reason:"invalid_tab"};
    if ((refs.get(keyOf(tabId)) || 0) > 0) return {closed:false, reason:"active_references"};
    const sameOwner=e=>(!expectedLane||e?.lane===expectedLane&&e.key===expectedKey)&&
      (!expectedDocumentId||e?.document_id===expectedDocumentId);
    if(!sameOwner((await read())[keyOf(tabId)]))return {closed:false,reason:"owner_changed"};
    const check = await verifyMine(tabId);
    if(!sameOwner((await read())[keyOf(tabId)]))return {closed:false,reason:"owner_changed"};
    if (!check.mine) {
      // 归属已灭失的(消失/漂移/换文档/换窗口/变隐身)解除登记——我们
      // 对它没有任何剩余主张,留着登记只会污染审计。在途导航是瞬态,
      // 保留登记等审计复核。
      if (!confirmedGone&&(check.reason==="tab_gone" || !expectedDocumentId&&
        ["url_drifted","document_changed","document_unreachable","window_changed","incognito"].includes(check.reason))) {
        await unregister(tabId);
      }
      return {closed:false, reason:check.reason};
    }
    const {entry, tab} = check;
    if(expectedLane&&(entry.lane!==expectedLane||entry.key!==expectedKey))
      return {closed:false,reason:"owner_changed"};
    // 关前最后一眼:URL 在注入核验与关闭之间不能再变——再核一次。
    try {
      const again = await chrome.tabs.get(tabId);
      const store=await read();
      const managed=entry.lane===GROWTH_LANE&&entry.growth;
      if(expectedDocumentId&&(store[keyOf(tabId)]!==entry||!sameOwner(entry)||!again||
        again.windowId!==entry.window_id||again.incognito||again.pinned||(refs.get(keyOf(tabId))||0)>0))
        return {closed:false,reason:"changed_during_close"};
      if (!again || (managed?store[keyOf(tabId)]!==entry||!await growthOwnership(entry,again,store):
          again.url !== entry.url || (again.pendingUrl && again.pendingUrl !== entry.url))) {
        return {closed:false, reason:"changed_during_close"};
      }
      if(managed&&entry.growth.role==="anchor"&&(await chrome.tabs.query({windowId:tab.windowId})).length!==1)
        return {closed:false,reason:"growth_window_in_use"};
      if (closeWindowIfSole) {
        const siblings = await chrome.tabs.query({windowId: tab.windowId});
        const others = siblings.filter(t => t.id !== tabId);
        if (others.length === 0 && Number.isSafeInteger(tab.windowId)) {
          await chrome.windows.remove(tab.windowId);
          await unregister(tabId);
          return {closed:true, window_closed:true};
        }
      }
      if(expectedDocumentId){
        const [last]=await chrome.scripting.executeScript({target:{tabId,documentIds:[expectedDocumentId]},
          func:url=>location.href===url,args:[entry.url]});
        if(last?.frameId!==0||last.documentId!==expectedDocumentId||last.result!==true)
          return {closed:false,reason:"changed_during_close"};
        const atRemove=await chrome.tabs.get(tabId);
        if(atRemove.windowId!==entry.window_id||atRemove.incognito||atRemove.pinned||
          atRemove.url!==entry.url||atRemove.pendingUrl&&atRemove.pendingUrl!==entry.url||
          store[keyOf(tabId)]!==entry||!sameOwner(entry)||(refs.get(keyOf(tabId))||0)>0)
          return {closed:false,reason:"changed_during_close"};
      }
      if(mayClose){
        if(!await mayClose(again))return {closed:false,reason:"close_precondition_changed"};
        const live=await chrome.tabs.get(tabId);
        if(!live||live.id!==tabId||live.windowId!==again.windowId||live.url!==again.url||
          live.pinned||live.incognito||live.pendingUrl&&live.pendingUrl!==live.url||
          strictTab&&(live.pendingUrl||live.groupId>=0||live.status!=="complete"||live.active!==again.active)||
          !sameOwner(store[keyOf(tabId)])||store[keyOf(tabId)]!==entry||(refs.get(keyOf(tabId))||0)>0)
          return {closed:false,reason:"close_precondition_changed"};
      }
      await chrome.tabs.remove(tabId);
      if(confirmedGone){
        try{
          if(await chrome.tabs.get(tabId))return {closed:false,reason:"tab_still_present"};
          return {closed:false,reason:"close_unconfirmed"};
        }catch(error){
          if(!/No tab with id/i.test(String(error?.message||error)))
            return {closed:false,reason:"close_unconfirmed"};
        }
      }
      if(expectedDocumentId){
        // A storage failure after tabs.remove does not make the page reappear.
        const cleared=await unregister(tabId).then(()=>true,()=>false);
        return {closed:true, window_closed:false,ledger_cleared:cleared};
      }
      await unregister(tabId);
      return {closed:true, window_closed:false};
    } catch (error) {
      // 关闭失败可追踪:台账记录保留,理由落进去。
      const store = await read();
      const rec = store[keyOf(tabId)];
      if (rec) {
        rec.close_error = String(error?.message || error).slice(0, 160);
        rec.last_seen_at = new Date().toISOString();
        await write();
      }
      return {closed:false, reason:"close_failed", error:String(error?.message || error).slice(0, 160)};
    }
  }

  // 同单复用探查:同一业务线同一单已有登记标签,且归属核验通过,
  // 则复用而不是新开。漂移的登记被解除,调用方正常新开。
  async function reusable(lane, key, url) {
    const store = await read();
    for (const [k, entry] of Object.entries(store)) {
      const tabId = Number(k);
      if(!Number.isSafeInteger(tabId))continue;
      if (!Number.isSafeInteger(tabId) || entry.lane !== lane || entry.key !== String(key)) continue;
      if (url && entry.url !== url) continue;
      const check = await verifyMine(tabId);
      if (!check.mine) {
        if (["tab_gone","url_drifted","document_changed","document_unreachable","window_changed","incognito"].includes(check.reason)) {
          await unregister(tabId);
        }
        continue;
      }
      if ((refs.get(k) || 0) > 0) continue;
      return {tabId, entry, tab: check.tab};
    }
    return null;
  }

  // Only an owning reader with a durably accepted finish may nominate its tab.
  async function terminalRead(tabId,{lane,key,documentId,receiptId,recovered=false}) {
    const e=(await read())[keyOf(tabId)];
    if((!e?.terminal_reader&&!recovered)||!e||e.operator_seen||e.lane!==lane||e.key!==String(key)||e.retention!=="in_progress"||
       !documentId||e.document_id!==documentId||!Number.isSafeInteger(receiptId)||receiptId<1||
       !Number.isSafeInteger(e.window_id)||!/^https:\/\/x\.com\/[a-z0-9_]{1,15}(?:\/status\/\d{15,20}(?:\/analytics)?)?$/i.test(e.url))return null;
    if(e.terminal_cleanup)return e.terminal_cleanup.id;
    const id=crypto.randomUUID();
    const previous=e.terminal_reader;
    e.terminal_reader=true;
    e.terminal_cleanup={id,receipt_id:receiptId,document_id:documentId,window_id:e.window_id,url:e.url,
      terminal_at:new Date().toISOString()};
    try{await write();}catch(error){if(e.terminal_cleanup?.id===id){delete e.terminal_cleanup;e.terminal_reader=previous;}throw error;}
    return id;
  }

  const missing=error=>/^No tab with id\b/i.test(String(error?.message||error));
  function noteCleanup(tabId,e,result,actor) {
    const row={tab_id:tabId,window_id:e.window_id,lane:e.lane,key:e.key,actor,result,
      receipt_id:e.terminal_cleanup?.receipt_id??null,at:new Date().toISOString()};
    const writeNote=async()=>{
      const stored=await chrome.storage.local.get(CLOSED_KEY);
      const prior=Array.isArray(stored[CLOSED_KEY])?stored[CLOSED_KEY]:[];
      await chrome.storage.local.set({[CLOSED_KEY]:[row,...prior].slice(0,40)});
    };
    receiptWrite=receiptWrite.catch(()=>{}).then(writeNote);
    return receiptWrite;
  }

  function terminalScope(k,e,token){
    const t=e?.terminal_cleanup;
    return Boolean(t&&t.id===token&&e.terminal_reader&&!e.operator_seen&&e.retention==="in_progress"&&t.document_id===e.document_id&&
      t.window_id===e.window_id&&t.url===e.url&&!(refs.get(k)>0));
  }

  async function terminalState(tabId,e,token){
    const k=keyOf(tabId), t=e?.terminal_cleanup;
    if(!terminalScope(k,e,token)||!t||t.remove_issued_at)return "kept";
    const check=await verifyMine(tabId);
    if(!check.mine||check.entry!==e)return check.reason||"ownership_unconfirmed";
    const tab=check.tab;
    if(tab.id!==tabId||tab.pinned||tab.groupId>=0||tab.pendingUrl||tab.status!=="complete")return "tab_in_use";
    if(tab.active&&((await chrome.windows.get(tab.windowId)).focused))return "tab_in_use";
    return "eligible";
  }

  async function closeTerminal(tabId,token,actor) {
    const k=keyOf(tabId), store=await read(), e=store[k];
    if(!Number.isSafeInteger(tabId)||!terminalScope(k,e,token)||closing.has(k))
      return {closed:false,reason:"ownership_or_reference_changed"};
    closing.add(k);
    try {
      const t=e.terminal_cleanup;
      let reason=await terminalState(tabId,e,token).catch(()=>"ownership_unconfirmed");
      if(reason!=="eligible")return {closed:false,reason};
      // Persist the attempt before tabs.remove so a worker restart cannot repeat it.
      const issued=async ()=>{
        if(store[k]!==e||!terminalScope(k,e,token)||t.remove_issued_at)return false;
        t.remove_issued_at=new Date().toISOString();
        await write();
        const now=await chrome.tabs.get(tabId);
        if(now.pendingUrl||now.groupId>=0||now.status!=="complete"||
           now.active&&(await chrome.windows.get(now.windowId)).focused)return false;
        const [doc]=await chrome.scripting.executeScript({target:{tabId,documentIds:[t.document_id]},
          func:url=>location.href===url,args:[t.url]});
        return doc?.frameId===0&&doc.documentId===t.document_id&&doc.result===true&&terminalScope(k,e,token);
      };
      const answer=await closeOwned(tabId,{expectedLane:e.lane,expectedKey:e.key,expectedDocumentId:t.document_id,
        confirmedGone:true,mayClose:issued,strictTab:true});
      reason=answer.closed?"closed_and_absent":answer.reason;
      await noteCleanup(tabId,e,reason,actor).catch(()=>{});
      return answer;
    }finally{closing.delete(k);}
  }

  async function settleTerminal() {
    if(cleanupBusy)return;
    cleanupBusy=true;
    try{
      await sweep();
      for(const [k,e] of Object.entries(await read())){
        const id=Number(k), t=e.terminal_cleanup;
        if(Number.isSafeInteger(id)&&t&&!t.remove_issued_at&&!closing.has(k))
          await closeTerminal(id,t.id,"automatic").catch(()=>{});
      }
    }finally{cleanupBusy=false;}
  }

  // A recovered reader needs either a durable claim binding or an exact historical readback receipt.
  async function recoverTerminal(checkTerminal) {
    if(recovering)return;
    recovering=true;
    try{
      const store=await read();
      const candidates=Object.entries(store).flatMap(([k,e])=>{
        const id=Number(k), key=Number(e.key), a=e.reader_attempt;
        if(!Number.isSafeInteger(id)||!Number.isSafeInteger(key)||!(key>0)||!e.document_id||!Number.isSafeInteger(e.window_id)||
           e.retention!=="in_progress"||e.operator_seen||e.terminal_cleanup||refs.get(k)>0)return [];
        if(a&&(e.lane==="short"?a.post_job!==key:e.lane!=="x-post-metrics"||a.id!==key)||!a&&e.lane!=="short")return [];
        return [{e,query:{tab_id:id,lane:e.lane,key:a?.post_job??key,window_id:e.window_id,document_id:e.document_id,
          opened_at:e.opened_at,url:e.url,attempt:a??null}}];
      }).sort((a,b)=>a.query.tab_id-b.query.tab_id);
      const next=[...candidates.filter(x=>x.query.tab_id>recoverCursor),...candidates.filter(x=>x.query.tab_id<=recoverCursor)].slice(0,12);
      if(!next.length)return;
      recoverCursor=next.at(-1).query.tab_id;
      const answer=await checkTerminal(next.map(x=>x.query));
      for(const {e,query:q} of next){
        const matches=answer?.terminal?.filter(r=>r.tab_id===q.tab_id)||[];
        if(matches.length!==1||q.attempt&&matches[0].receipt_id!==q.attempt.id)continue;
        const k=keyOf(q.tab_id);
        if(store[k]!==e||e.document_id!==q.document_id||e.url!==q.url||e.window_id!==q.window_id||e.key!==String(q.lane==="short"?q.key:q.attempt.id)||
           e.opened_at!==q.opened_at||e.reader_attempt!==(q.attempt??undefined)||refs.get(k)>0)continue;
        await terminalRead(q.tab_id,{lane:q.lane,key:e.key,documentId:q.document_id,receiptId:matches[0].receipt_id,recovered:true});
      }
    }finally{recovering=false;}
  }

  async function markOperatorUse(tabId,windowId){
    const e=(await read())[keyOf(tabId)];
    if(!e||(e.lane!=="short"&&!e.terminal_reader)||e.operator_seen||e.window_id!==windowId)return;
    e.operator_seen=true;
    delete e.terminal_cleanup;
    await write();
  }
  chrome.tabs.onActivated.addListener(({tabId,windowId})=>void markOperatorUse(tabId,windowId).catch(()=>{}));
  chrome.windows.onFocusChanged.addListener(windowId=>{
    if(windowId<0)return;
    void chrome.tabs.query({windowId,active:true}).then(tabs=>{
      if(tabs.length===1)return markOperatorUse(tabs[0].id,windowId);
    }).catch(()=>{});
  });

  async function audit() {
    const store = await read();
    const rows = [];
    for (const [k, entry] of Object.entries(store)) {
      const tabId = Number(k);
      const reservedList=entry.lane==="x-list"&&!Number.isSafeInteger(tabId);
      let live=reservedList?"opening_ownership_unconfirmed":null;
      if(!reservedList)try{live=(await chrome.tabs.get(tabId))?"present":"unconfirmed";}catch(error){live=missing(error)?"absent":"unconfirmed";}
      const terminal=entry.terminal_cleanup;
      const eligibility=terminal&&!reservedList?await terminalState(tabId,entry,terminal.id).catch(()=>"unconfirmed"):"kept";
      rows.push({
        tab_id: reservedList?null:tabId, lane: entry.lane, key: entry.key, window_id:entry.window_id,
        retention: entry.retention, reason: entry.reason,
        opened_at: entry.opened_at, close_error: entry.close_error || null,
        live_state:live, eligibility, cleanup_id:eligibility==="eligible"?terminal.id:null,
        active_references: refs.get(k) || 0,
      });
    }
    const stored=await chrome.storage.local.get(CLOSED_KEY);
    return {audited_at: new Date().toISOString(),rows,receipts:stored[CLOSED_KEY]||[]};
  }

  // 启动清扫:worker 重启后,在办引用必然已失;只清掉标签本身已消失
  // 的登记,仍在的标签保持原 retention（重启不是关闭它们的理由）。
  async function sweep() {
    const store = await read();
    let removed = 0;
    for (const [k,e] of Object.entries(store)) {
      const tabId = Number(k);
      if(!Number.isSafeInteger(tabId)||closing.has(k)||refs.get(k)>0)continue;
      try { await chrome.tabs.get(tabId); }
      catch(error) {
        if(!missing(error)||store[k]!==e||closing.has(k)||refs.get(k)>0)continue;
        await noteCleanup(tabId,e,"already_absent","inventory").catch(()=>{});
        if(store[k]===e&&!closing.has(k)&&!(refs.get(k)>0)){delete store[k];removed+=1;}
      }
    }
    if (removed) await write();
    return {removed};
  }

  // 存量 evidence 孤儿一次清扫（站主 12-13 亲批三修单）：历史「留标签当证据」
  // 的尸体在台账审计确认无人引用后关闭并记录回执。证据早已进数据库,
  // 浏览器不留尸体。关闭走 closeOwned 完整归属核验;核验不过且标签已不在
  // 本台账主张内（漂移/消失）的按 closeOwned 自身语义解除登记。
  async function sweepEvidenceOrphans() {
    const store = await read();
    const results=[];
    for (const [k,e] of Object.entries(store)) {
      const tabId = Number(k);
      if(!Number.isSafeInteger(tabId)||e.retention!=="evidence"||closing.has(k)||refs.get(k)>0)continue;
      if(e.lane!=="x-follow"&&e.lane!=="x-unfollow")continue;
      closing.add(k);
      try{
        const outcome=await closeOwned(tabId,{expectedLane:e.lane,expectedKey:e.key});
        results.push({tab_id:tabId,lane:e.lane,key:e.key,outcome:outcome.closed===true?"closed":outcome.reason||"unconfirmed"});
      }finally{ closing.delete(k); }
    }
    if(results.length)await noteCleanup(0,{lane:"inventory",key:"evidence_orphans"},"swept:"+results.length,"startup").catch(()=>{});
    return results;
  }

  // 僵尸 in_progress 收割(P2,CTO 12-13 评审裁):挂了几个小时无人认领的
  // 「在办」登记——业务早已死亡或中断,引用计数为零,标签却永远按在办
  // 保留。12-13 事故实证:一个 x-list 开窗登记卡死 15 小时,把整个列表
  // 车道独占锁死(全 lane 单行预约制);growth-read 僵尸 24 小时+。
  // 收割边界(逐条硬前置,任一不符即跳过):
  //   - retention 仍是 in_progress:evidence/continuation 不归本收割管;
  //   - continuation/terminal 车一律排除:它们是人工处置面;
  //   - 无活动引用、无在途关闭;
  //   - opened_at 与 last_seen_at 都老于 minAgeMs(默认 2 小时);
  //   - opened_at 新于 sinceMs(换装时刻):只动本版后新产生的登记,
  //     存量历史尸体等站主清扫裁决,绝不自动碰;
  //   - 关闭走 closeOwned 完整归属核验——标签漂移、被人接管、文档
  //     灭失的,核验不过自然关不掉,登记按 closeOwned 语义解除或保留。
  // 启用状态(CTO 12-13 二次评审裁):自动接线本批禁用——全车道仅凭内存
  // refs+时间关闭的危险已证实(SW 重启丢引用后在途写单 refs 归零可被误关,
  // 写死构建时截断早于实际换装)。函数保留供显式/人工调用,重新启用需
  // 逐车道白名单+在途租约核实+真实换装边界注入三件套齐。
  let zombieSweepLast=0;
  async function sweepZombieInProgress({minAgeMs=2*60*60*1000, sinceMs=0, intervalMs=30*60*1000}={}) {
    const now=Date.now();
    if(now-zombieSweepLast<intervalMs)return {skipped:"interval"};
    zombieSweepLast=now;
    const store=await read();
    const results=[];
    for(const [k,e] of Object.entries(store)){
      const tabId=Number(k);
      if(!Number.isSafeInteger(tabId)||e.retention!=="in_progress")continue;
      if(e.terminal_reader||e.terminal_cleanup||e.reader_attempt)continue;
      if(closing.has(k)||(refs.get(k)||0)>0)continue;
      const openedMs=Date.parse(e.opened_at||"");
      const seenMs=Date.parse(e.last_seen_at||e.opened_at||"");
      if(!Number.isFinite(openedMs)||!Number.isFinite(seenMs))continue;
      if(sinceMs&&openedMs<sinceMs)continue;
      if(now-openedMs<minAgeMs||now-seenMs<minAgeMs)continue;
      closing.add(k);
      try{
        const outcome=await closeOwned(tabId,{expectedLane:e.lane,expectedKey:e.key,confirmedGone:true});
        results.push({tab_id:tabId,lane:e.lane,key:e.key,
          outcome:outcome.closed===true?"closed":outcome.reason||"unconfirmed"});
      }finally{closing.delete(k);}
    }
    if(results.length)await noteCleanup(0,{lane:"inventory",key:"zombie_in_progress"},"swept:"+results.length,"automatic").catch(()=>{});
    return {swept:results.length,results};
  }

  // The list lane uses the persistent ledger as a one-window reservation.
  const listLane="x-list";
  const listKey=marker=>"list-opening:"+marker;
  const listMarker=url=>typeof url==="string"&&url.startsWith("http://127.0.0.1:8774/browser-extension/reader-blank#ym-list-");
  async function reserveList(key,marker,target){
    const store=await read();
    if(!listMarker(marker)||Object.values(store).some(e=>e.lane===listLane))return false;
    const k=listKey(marker);
    const previousWindows=(await chrome.windows.getAll({populate:false})).map(w=>w.id);
    store[k]={lane:listLane,key:String(key),url:marker,window_id:null,document_id:null,
      opened_at:new Date().toISOString(),retention:"in_progress",reason:"list_window_opening",
      list:{marker,target,issued:false,cleanup:null,previousWindows}};
    try{await write();return true;}catch(error){delete store[k];throw error;}
  }
  async function registerListWindow(marker,windowId){
    const store=await read(),e=store[listKey(marker)];
    if(!e||!Number.isSafeInteger(windowId)||e.window_id!=null&&e.window_id!==windowId)return false;
    e.window_id=windowId;
    await write();
    return true;
  }
  async function attachList(marker,tab,requireMarker=false){
    const store=await read(),k=listKey(marker),e=store[k];
    if(!e||!tab||tab.incognito||!Number.isSafeInteger(tab.id)||!Number.isSafeInteger(tab.windowId)||
        e.window_id!=null&&e.window_id!==tab.windowId||store[keyOf(tab.id)]||
        requireMarker&&(tab.url!==marker||tab.pendingUrl&&tab.pendingUrl!==marker))return false;
    e.window_id=tab.windowId;
    store[keyOf(tab.id)]=e;
    delete store[k];
    await write();
    return true;
  }
  async function listOpeningFailed(marker){
    const store=await read(),e=store[listKey(marker)];
    if(!e)return;
    e.retention="evidence";e.reason="list_opening_ownership_unconfirmed";
    await write();
  }
  async function issueList(tabId,key){
    const store=await read(),e=store[keyOf(tabId)];
    if(e?.lane!==listLane||e.key!==key||!e.list||e.list.issued||!e.document_id)return false;
    e.list.issued=true;
    await write();
    return true;
  }
  async function settleList(tabId,key,{cleanup,reason,captureReceived=false}){
    const store=await read(),e=store[keyOf(tabId)];
    if(e?.lane!==listLane||e.key!==key||!e.list)return;
    e.list.cleanup=cleanup;
    e.list.captureReceived=captureReceived===true;
    e.reason=reason;
    e.retention="evidence";
    await write();
  }
  function receivedList(e){
    return e?.lane===listLane&&e.list?.issued===true&&e.list.cleanup==="eligible"&&
      (e.list.captureReceived===true||e.list.captureReceived==null&&
        /^list_capture_(?:ownership_unconfirmed|document_unreachable|document_changed|changed_during_close|close_failed)$/.test(e.reason));
  }

  async function closeReceivedList(tabId,key){
    const id=keyOf(tabId),e=(await read())[id];
    if(!Number.isSafeInteger(tabId)||!receivedList(e)||e.key!==String(key)||
       !Number.isSafeInteger(e.window_id)||e.url!==e.list.target||
       !/^https:\/\/x\.com\/i\/lists\/\d+$/.test(e.url))
      return {closed:false,reason:"list_capture_ownership_unconfirmed"};
    const sameOwner=store=>store[id]===e&&receivedList(e)&&e.key===String(key)&&!(refs.get(id)>0);
    const matches=t=>t?.id===tabId&&t.windowId===e.window_id&&!t.pinned&&!t.incognito&&
      t.url===e.url&&!t.pendingUrl&&t.status==="complete";
    try{
      const tab=await chrome.tabs.get(tabId);
      if(!matches(tab)||!sameOwner(await read()))return {closed:false,reason:"changed_during_close"};
      const [only,...siblings]=await chrome.tabs.query({windowId:e.window_id});
      if(siblings.length||!matches(only))return {closed:false,reason:"list_window_in_use"};
      const last=await chrome.tabs.get(tabId);
      if(!matches(last)||!sameOwner(await read()))return {closed:false,reason:"changed_during_close"};
      // Reading requires the original document. A durably received capture has
      // no remaining page work; recover only its exclusive, unchanged task tab.
      await chrome.tabs.remove(tabId);
      const cleared=await unregister(tabId).then(()=>true,()=>false);
      return {closed:true,ledger_cleared:cleared};
    }catch{return {closed:false,reason:"close_failed"};}
  }

  async function settleListBeforeClaim(){
    const store=await read();
    const held=[];
    const rows=()=>Object.entries(store).filter(([,e])=>e.lane===listLane);
    if(!rows().length)return {held};
    const windows=await chrome.windows.getAll({populate:true});
    const tabs=windows.flatMap(w=>w.tabs??[]);
    const closeOptions=e=>({expectedLane:listLane,expectedKey:e.key,expectedDocumentId:e.document_id});
    const hold=(k,e,why)=>held.push({tab_id:Number.isSafeInteger(Number(k))?Number(k):null,
      window_id:e.window_id,key:e.key,reason:e.reason||why,why});
    for(const [k,e] of rows()){
      const id=Number(k);
      if(!Number.isSafeInteger(id)){
        const matches=tabs.filter(t=>t.url===e.url&&!t.pendingUrl&&(e.window_id==null||e.window_id===t.windowId));
        if(matches.length===1){
          if(store[keyOf(matches[0].id)]){
            // The tab already has a distinct, present owner. This reservation
            // may only yield it, never overwrite the real record or close it.
            delete store[k];await write();continue;
          }
          if(await attachList(e.url,matches[0],true))return settleListBeforeClaim();
        }
        const noNewWindow=e.window_id==null&&Array.isArray(e.list?.previousWindows)&&
          !windows.some(w=>!e.list.previousWindows.includes(w.id));
        if(noNewWindow||e.window_id!=null&&!windows.some(w=>w.id===e.window_id)){
          delete store[k];await write();continue;
        }
        hold(k,e,"opening_ownership_unconfirmed");continue;
      }
      const present=tabs.find(t=>t.id===id);
      if(!present){await unregister(id);continue;}
      if((refs.get(k)||0)>0){hold(k,e,"active_references");continue;}
      const url=present.url;
      const away=typeof url==="string"&&url!=="about:blank"&&
        !/^https:\/\/x\.com\/(?:i\/flow\/|account\/access(?:\/|$))/.test(url)&&
        ![e.url,e.list?.marker,e.list?.issued?e.list.target:null].includes(url);
      if(present.windowId!==e.window_id||present.pinned||present.incognito||!present.pendingUrl&&away){
        // Its browser state was handed off; release only the ledger entry.
        await unregister(id);continue;
      }
      const exclusiveLocal=e.list?.issued===false&&isUnspentLocal(e,present);
      if(exclusiveLocal&&!e.document_id){
        try{
          const [doc]=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},
            func:url=>location.href===url,args:[e.url]});
          if(doc?.frameId===0&&doc.result===true&&typeof doc.documentId==="string")
            await annotate(id,{document_id:doc.documentId},closeOptions(e));
        }catch{}
      }
      if(receivedList(e)){
        const result=await closeReceivedList(id,e.key);
        if(result.closed)continue;
        hold(k,e,result.reason);continue;
      }
      const discard=e.list?.cleanup==="eligible"||exclusiveLocal;
      if(discard&&e.document_id){
        const result=await closeOwned(id,closeOptions(e));
        if(result.closed)continue;
        hold(k,e,result.reason);continue;
      }
      hold(k,e,"keep_for_evidence");
    }
    return {held};
  }
  function isUnspentLocal(e,tab){
    return listMarker(e.url)&&e.url===e.list.marker&&tab.url===e.url&&!tab.pendingUrl;
  }

  globalThis.YangmaoTabLedger = {reserveList,registerListWindow,attachList,listOpeningFailed,issueList,settleList,
    settleListBeforeClaim,closeReceivedList,open, use, release, retain, annotate, verifyMine, verifyArticleLayout, unregister, closeOwned, reusable,
    audit, sweep, sweepEvidenceOrphans, sweepZombieInProgress,terminalRead,closeTerminal,settleTerminal,recoverTerminal,
    growthEntries,reserveGrowth,attachGrowth,forgetGrowthReservation,issueGrowth,observeGrowth};
})();
