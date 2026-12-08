// 业务标签台账（classic service worker,globalThis.YangmaoTabLedger）。
// 只登记扩展自己打开或登记接管的标签；用户手动开的页面永远不在台账里,
// 也就永远不会被台账路径关闭。任何关闭都必须通过台账的归属核验——
// 标签 ID、窗口、隐身状态、当前 URL、文档 ID 与登记值逐项一致,
// 且没有其他在办引用。漂移（用户导航、页面被复用到别处）即解除登记,
// 该标签交还用户,台账不再碰它。
(() => {
  const STORE_KEY = "ym_tab_ledger";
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
  async function open(tabId, {lane, key, url, windowId, documentId, retention, reason}) {
    if (!Number.isSafeInteger(tabId)) return;
    const store = await read();
    const k = keyOf(tabId);
    const prior = store[k];
    if (prior && prior.lane === lane && prior.key === String(key ?? "")) {
      if (typeof url === "string") prior.url = url;
      if (Number.isSafeInteger(windowId)) prior.window_id = windowId;
      if (typeof documentId === "string") prior.document_id = documentId;
      prior.retention = retention || prior.retention;
      prior.last_seen_at = new Date().toISOString();
      await write();
      return;
    }
    store[k] = {
      lane, key: String(key ?? ""), url, window_id: windowId ?? null,
      document_id: documentId || null, opened_at: new Date().toISOString(),
      retention: retention || "in_progress", reason: reason || null,
      last_seen_at: new Date().toISOString(),
    };
    await write();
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
  async function retain(tabId, reason, retention = "evidence") {
    const store = await read();
    const entry = store[keyOf(tabId)];
    if (!entry) return;
    entry.retention = retention;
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

  // 补充归属信息:标签导航到业务最终地址后更新登记的 URL/文档,
  // 让后续归属核验按最终状态进行。
  async function annotate(tabId, fields) {
    const store = await read();
    const entry = store[keyOf(tabId)];
    if (!entry) return;
    if (typeof fields.url === "string") entry.url = fields.url;
    if (typeof fields.document_id === "string") entry.document_id = fields.document_id;
    if (Number.isSafeInteger(fields.window_id)) entry.window_id = fields.window_id;
    entry.last_seen_at = new Date().toISOString();
    await write();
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
  async function closeOwned(tabId, {closeWindowIfSole = false, expectedLane, expectedKey} = {}) {
    if (!Number.isSafeInteger(tabId)) return {closed:false, reason:"invalid_tab"};
    if ((refs.get(keyOf(tabId)) || 0) > 0) return {closed:false, reason:"active_references"};
    const sameOwner=e=>!expectedLane||e?.lane===expectedLane&&e.key===expectedKey;
    if(!sameOwner((await read())[keyOf(tabId)]))return {closed:false,reason:"owner_changed"};
    const check = await verifyMine(tabId);
    if(!sameOwner((await read())[keyOf(tabId)]))return {closed:false,reason:"owner_changed"};
    if (!check.mine) {
      // 归属已灭失的(消失/漂移/换文档/换窗口/变隐身)解除登记——我们
      // 对它没有任何剩余主张,留着登记只会污染审计。在途导航是瞬态,
      // 保留登记等审计复核。
      if (["tab_gone","url_drifted","document_changed","document_unreachable","window_changed","incognito"].includes(check.reason)) {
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
      await chrome.tabs.remove(tabId);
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

  // 台账审计:逐条给出归属核验结果与处置建议。dry 只读,人工确认后
  // 用 dispose 逐条处置。sweep 只清理已消失的登记,不自动关任何标签。
  async function audit() {
    const store = await read();
    const rows = [];
    for (const [k, entry] of Object.entries(store)) {
      const tabId = Number(k);
      const check = await verifyMine(tabId);
      rows.push({
        tab_id: tabId, lane: entry.lane, key: entry.key, url: entry.url,
        retention: entry.retention, reason: entry.reason,
        opened_at: entry.opened_at, close_error: entry.close_error || null,
        live_state: check.mine ? "registered_present" : check.reason,
        active_references: refs.get(k) || 0,
      });
    }
    return {audited_at: new Date().toISOString(), rows};
  }

  // 人工处置入口:close 走归属核验关闭;release 只解除登记交还用户。
  async function dispose(tabId, action) {
    if (action === "release") {
      await unregister(tabId);
      return {disposed:true, action:"release"};
    }
    if (action === "close") {
      const result = await closeOwned(tabId, {closeWindowIfSole: true});
      return {disposed: result.closed === true, action:"close", ...result};
    }
    return {disposed:false, reason:"unknown_action"};
  }

  // 启动清扫:worker 重启后,在办引用必然已失;只清掉标签本身已消失
  // 的登记,仍在的标签保持原 retention（重启不是关闭它们的理由）。
  async function sweep() {
    const store = await read();
    let removed = 0;
    for (const [k] of Object.entries(store)) {
      const tabId = Number(k);
      if(!Number.isSafeInteger(tabId))continue;
      try { await chrome.tabs.get(tabId); }
      catch { delete store[k]; removed += 1; }
    }
    if (removed) await write();
    return {removed};
  }

  globalThis.YangmaoTabLedger = {open, use, release, retain, annotate, verifyMine, unregister, closeOwned, reusable, audit, dispose, sweep,
    growthEntries,reserveGrowth,attachGrowth,forgetGrowthReservation,issueGrowth,observeGrowth};
})();
