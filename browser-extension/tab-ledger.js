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
  const exclusiveRebinds = new Set();
  let cleanupBusy = false, recovering = false, recoverCursor=0, receiptWrite = Promise.resolve();
  const GROWTH_LANE = "x-growth-read";
  const MANAGED_VERSION = "tabfix-r49";
  const workerRunFallback = "worker-" + crypto.randomUUID();
  const selfActivation = new Map();
  const growthReservationKey = marker => "growth-reservation:" + marker;
  const creationKey = token => "create:" + token;
  // 在办引用的内存计数:同一标签被两个在办动作引用时,任一结束都不能
  // 导致关闭。service worker 终止会清内存,但那时动作上下文也不存在了,
  // 引用不再活跃,台账的 retention 记录保持原样。
  const refs = new Map();
  let loaded = null;
  let loading = null;
  let writeTail = Promise.resolve();
  let workerBoot = Date.now();
  let browserRunPromise = null;
  const recoveryFlights = new Map();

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
    const snapshot = structuredClone(loaded);
    const pending = writeTail.catch(() => {}).then(() =>
      chrome.storage.local.set({[STORE_KEY]: snapshot}));
    writeTail = pending;
    await pending;
  }
  const keyOf = tabId => String(tabId);
  // r49 inherits every proven r48 owner. The constant remains for pages
  // created by this branch; older verified pages must not lose ownership
  // merely because the worker version changed in the same browser profile.
  const managed = entry => entry?.managed === MANAGED_VERSION || entry?.managed === "tabfix-r48";

  async function browserRunId() {
    if (typeof chrome.storage.session?.get !== "function") return workerRunFallback;
    browserRunPromise ??= (async () => {
      try {
        const stored = await chrome.storage.session.get("ym_tab_browser_run");
        if (typeof stored?.ym_tab_browser_run === "string" && stored.ym_tab_browser_run)
          return stored.ym_tab_browser_run;
        const id = crypto.randomUUID();
        await chrome.storage.session.set({ym_tab_browser_run: id});
        return id;
      } catch {
        return workerRunFallback;
      }
    })();
    return browserRunPromise;
  }

  function noteSelfActivation(tabId, windowId, ms = 2000) {
    if (!Number.isSafeInteger(tabId)) return;
    const key=keyOf(tabId);
    const note={
      windowId: Number.isSafeInteger(windowId) ? windowId : null,
      until: Date.now() + Math.max(50, Math.min(10000, Number(ms) || 2000)),
    };
    selfActivation.set(key,note);
    return ()=>{if(selfActivation.get(key)===note)selfActivation.delete(key);};
  }

  function isSelfActivation(tabId, windowId) {
    const key = keyOf(tabId), note = selfActivation.get(key);
    if (!note) return false;
    if (note.windowId != null && note.windowId !== windowId || Date.now() > note.until) {
      selfActivation.delete(key);
      return false;
    }
    // One update accounts for one activation, never a subsequent human selection.
    selfActivation.delete(key);
    return true;
  }

  async function clearSessionKey(entry) {
    if (typeof entry?.session_key !== "string" || !entry.session_key ||
        typeof chrome.storage.session?.remove !== "function") return;
    await chrome.storage.session.remove(entry.session_key).catch(() => {});
  }

  const relationship = e => e?.lane==="x-follow" || e?.lane==="x-unfollow";
  function normalizePageUrl(value, entry) {
    // X canonicalizes handle casing. Only compare clean profile paths during navigation.
    if (relationship(entry) && /^https:\/\/x\.com\/[A-Za-z0-9_]{1,15}\/?$/.test(value))
      return value.replace(/\/$/,"").toLowerCase();
    try {
      const parsed = new URL(value);
      if (parsed.origin === "https://x.com" && /^\/[A-Za-z0-9_]{1,15}\/$/.test(parsed.pathname) &&
          !parsed.search && !parsed.hash)
        parsed.pathname = parsed.pathname.slice(0, -1);
      return parsed.href;
    } catch { return value; }
  }

  function managedUrlMatches(entry, tab) {
    if (!managed(entry))
      return (!entry.url || tab?.url === entry.url) && (!tab?.pendingUrl || tab.pendingUrl === entry.url);
    if (!tab || tab.incognito) return false;
    if(entry.phase==="ready"&&relationship(entry)&&!tab.pendingUrl&&entry.document_id)
      return normalizePageUrl(tab.url,entry)===normalizePageUrl(entry.url,entry);
    if (entry.phase === "ready" || !entry.phase)
      return tab.url === entry.url && (!tab.pendingUrl || tab.pendingUrl === entry.url);
    const allowed = new Set([entry.url, entry.start_url, entry.pending_url, "about:blank", ""].filter(v => typeof v === "string"));
    const comparable = new Set([...allowed].map(value=>normalizePageUrl(value,entry)));
    if (entry.phase === "navigating") allowed.add("chrome-error://chromewebdata/");
    const matches = value => allowed.has(value) || comparable.has(normalizePageUrl(value,entry));
    if (tab.pendingUrl && !matches(tab.pendingUrl)) return false;
    return matches(tab.url || "");
  }

  async function creationPageTakenOver(tab) {
    if (!tab?.active) return false;
    const win = await chrome.windows.get(tab.windowId).catch(() => null);
    return win?.focused === true;
  }

  async function reserveTemporary({lane, key, windowId = null, sessionKey = null}) {
    if (typeof lane !== "string" || !lane || key == null || key === "" ||
        windowId != null && !Number.isSafeInteger(windowId)) throw Error("temporary_reservation_invalid");
    const url = `http://127.0.0.1:8774/browser-extension/reader-blank#ym-${lane}-${crypto.randomUUID()}`;
    const token = crypto.randomUUID(), store = await read(), k = creationKey(token);
    const at = new Date().toISOString();
    store[k] = {
      lane, key: String(key), url, start_url: url, pending_url: null, phase: "starting",
      document_id: null, window_id: windowId ?? null, opened_at: at, retention: "in_progress",
      reason: "temporary_created", managed: MANAGED_VERSION, browser_run: await browserRunId(),
      session_key: typeof sessionKey === "string" && sessionKey ? sessionKey : null,
      last_seen_at: at,
    };
    try { await write(); } catch (error) { delete store[k]; throw error; }
    return {token, url, opened_at: at};
  }

  async function attachTemporary(token, tab, {windowId = null} = {}) {
    const store = await read(), k = creationKey(token), entry = store[k];
    if (!entry || !managed(entry) || !tab || tab.incognito || !Number.isSafeInteger(tab.id) ||
        !Number.isSafeInteger(tab.windowId) || entry.window_id != null && entry.window_id !== tab.windowId ||
        windowId != null && tab.windowId !== windowId || store[keyOf(tab.id)] ||
        entry.browser_run !== await browserRunId()) return {ok: false, reason: "creation_binding_unconfirmed"};
    const urls = [tab.url, tab.pendingUrl].filter(u => typeof u === "string" && u);
    const exact = urls.includes(entry.url);
    if (!exact && !urls.every(u => u === "about:blank" || u === entry.url))
      return {ok: false, reason: "creation_url_mismatch"};
    entry.window_id = tab.windowId;
    entry.tab_id = tab.id;
    entry.last_seen_at = new Date().toISOString();
    store[keyOf(tab.id)] = entry;
    delete store[k];
    await write();
    return {ok: true, entry};
  }

  async function beginTemporaryNavigation(tabId, to, {expectedLane, expectedKey} = {}) {
    const store = await read(), entry = store[keyOf(tabId)];
    if (!managed(entry) || entry.operator_seen || typeof to !== "string" || !to ||
        expectedLane && entry.lane !== expectedLane ||
        expectedKey != null && entry.key !== String(expectedKey) ||
        entry.browser_run !== await browserRunId()) return false;
    entry.previous_url = entry.phase === "starting" ? entry.start_url : entry.url;
    entry.pending_url = to;
    entry.phase = "navigating";
    entry.document_id = null;
    entry.last_seen_at = new Date().toISOString();
    await write();
    return true;
  }

  async function settleTemporary(tabId, {url, documentId} = {}, {expectedLane, expectedKey} = {}) {
    const store = await read(), entry = store[keyOf(tabId)];
    if (!managed(entry) || entry.operator_seen || typeof url !== "string" || !url ||
        typeof documentId !== "string" || !documentId ||
        expectedLane && entry.lane !== expectedLane ||
        expectedKey != null && entry.key !== String(expectedKey) ||
        entry.browser_run !== await browserRunId()) return false;
    if (entry.phase === "navigating" && normalizePageUrl(entry.pending_url,entry) !== normalizePageUrl(url,entry)) return false;
    const exclusiveRebind=exclusiveRebinds.delete(tabId);
    if (entry.phase === "ready" && entry.document_id !== documentId && !(exclusiveRebind&&!entry.document_id)) return false;
    const live = await chrome.tabs.get(tabId).catch(() => null);
    if (!live || live.incognito || live.windowId !== entry.window_id || live.pendingUrl || live.url !== url) return false;
    if(exclusiveRebind){
      const siblings=await chrome.tabs.query({windowId:entry.window_id}).catch(()=>[]);
      if(siblings.length!==1||siblings[0]?.id!==tabId)return false;
    }
    entry.url = url;
    entry.document_id = documentId;
    entry.phase = "ready";
    delete entry.pending_url;
    delete entry.previous_url;
    entry.last_seen_at = new Date().toISOString();
    await write();
    return true;
  }

  // Only the metrics lane owns a dedicated, unfocused single-tab window.
  // A redirect inside that still-exclusive window is the task's own page even
  // when the destination changed (for example to X login/challenge or an
  // error document). Keep the original window proof; never adopt a focused or
  // multi-tab window.
  async function adoptExclusiveNavigation(tabId, {url} = {}, {expectedLane, expectedKey} = {}) {
    const store = await read(), entry = store[keyOf(tabId)];
    if (!managed(entry) || entry.lane !== "x-post-metrics" || entry.operator_seen ||
        typeof url !== "string" || !url ||
        expectedLane && entry.lane !== expectedLane ||
        expectedKey != null && entry.key !== String(expectedKey) ||
        entry.browser_run !== await browserRunId()) return false;
    const win = await chrome.windows.get(entry.window_id).catch(() => null);
    const tabs = await chrome.tabs.query({windowId: entry.window_id}).catch(() => []);
    const tab = tabs.length === 1 ? tabs[0] : null;
    if (!win || win.focused || win.incognito || !tab || tab.id !== tabId || tab.windowId !== entry.window_id ||
        !tab.active || tab.pinned || tab.incognito || tab.pendingUrl || tab.url !== url) return false;
    entry.url = url;
    entry.phase = "ready";
    entry.document_id = null;
    exclusiveRebinds.add(tabId);
    delete entry.pending_url;
    delete entry.previous_url;
    entry.last_seen_at = new Date().toISOString();
    await write();
    return true;
  }

  async function markCleanupPending(tabId, reason, {expectedLane, expectedKey} = {}) {
    const store = await read(), entry = store[keyOf(tabId)];
    if (!managed(entry) || expectedLane && entry.lane !== expectedLane ||
        expectedKey != null && entry.key !== String(expectedKey)) return false;
    entry.cleanup_pending = true;
    entry.cleanup_reason = String(reason || "close_unconfirmed").slice(0, 160);
    entry.last_cleanup_at = new Date().toISOString();
    entry.last_seen_at = entry.last_cleanup_at;
    await write();
    return true;
  }

  async function abandonTemporary(token, {reason = "creation_failed", createdTabId = null} = {}) {
    const store = await read(), k = creationKey(token), entry = store[k];
    if (!entry || !managed(entry)) return {closed: true, reason: "reservation_absent"};
    let tabs;
    try { tabs = await chrome.tabs.query({}); }
    catch { return {closed: false, reason: "tabs_unavailable"}; }
    const matches = () => tabs.filter(t => !t.incognito && (t.url === entry.url || t.pendingUrl === entry.url) &&
      (entry.window_id == null || t.windowId === entry.window_id));
    const found = matches();
    if (!found.length) {
      if (Number.isSafeInteger(createdTabId) &&
          entry.browser_run === await browserRunId() &&
          Date.now() - Date.parse(entry.opened_at || "") < 10000) {
        const created = await chrome.tabs.get(createdTabId).catch(() => null);
        if (created && !created.incognito && created.windowId === entry.window_id &&
            !(await read())[keyOf(createdTabId)] &&
            ["", "about:blank", entry.url].includes(created.url || "") &&
            (!created.pendingUrl || created.pendingUrl === entry.url)) {
          try {
            await chrome.tabs.remove(createdTabId);
            delete store[k];
            await write();
            await clearSessionKey(entry);
            await noteCleanup(createdTabId, entry, "closed_and_absent", "automatic").catch(() => {});
            return {closed: true, reason: "creation_closed"};
          } catch (error) {
            entry.cleanup_pending = true;
            entry.cleanup_reason = String(error?.message || error).slice(0, 160);
            entry.last_seen_at = new Date().toISOString();
            await write();
            return {closed: false, reason: "close_failed"};
          }
        }
      }
      delete store[k];
      await write();
      await clearSessionKey(entry);
      return {closed: true, reason: "creation_absent"};
    }
    if (found.length !== 1 || (await read())[keyOf(found[0].id)]) {
      entry.recovery_blocked = found.length > 1 ? "ambiguous_creation" : "creation_owned_elsewhere";
      entry.cleanup_pending = true;
      entry.last_seen_at = new Date().toISOString();
      await write();
      return {closed: false, reason: entry.recovery_blocked};
    }
    const id = found[0].id;
    if (await creationPageTakenOver(found[0])) {
      delete store[k];
      await write();
      await clearSessionKey(entry);
      return {closed: false, released: true, reason: "operator_takeover_creation"};
    }
    try {
      try { tabs = await chrome.tabs.query({}); } catch {}
      const again = tabs.filter(t => !t.incognito && (t.url === entry.url || t.pendingUrl === entry.url) &&
        (entry.window_id == null || t.windowId === entry.window_id));
      if (again.length !== 1 || again[0].id !== id || (await read())[keyOf(id)])
        return {closed: false, reason: "creation_changed_during_close"};
      if (await creationPageTakenOver(again[0])) {
        delete store[k];
        await write();
        await clearSessionKey(entry);
        return {closed: false, released: true, reason: "operator_takeover_creation"};
      }
      await chrome.tabs.remove(id);
      delete store[k];
      await write();
      await clearSessionKey(entry);
      await noteCleanup(id, entry, "closed_and_absent", "automatic").catch(() => {});
      return {closed: true, reason: "creation_closed"};
    } catch (error) {
      entry.cleanup_pending = true;
      entry.cleanup_reason = String(error?.message || error).slice(0, 160);
      entry.last_seen_at = new Date().toISOString();
      await write();
      return {closed: false, reason: "close_failed"};
    }
  }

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
      if (managed(entry) && !entry.document_id && entry.browser_run !== await browserRunId())
        return {mine:false, reason:"browser_restarted"};
      if(entry.lane===GROWTH_LANE&&entry.growth)
        return await growthOwnership(entry,tab,store)?{mine:true,entry,tab}:{mine:false,reason:"growth_not_owned"};
      if (!managedUrlMatches(entry, tab))
        return {mine:false, reason: tab.pendingUrl ? "navigation_in_flight" : "url_drifted"};
      if (entry.document_id) {
        try {
          const [probe] = await chrome.scripting.executeScript({target:{tabId, documentIds:[entry.document_id]},
            func:url => location.href === url, args:[managed(entry)&&relationship(entry)?tab.url:entry.url]});
          if (probe?.documentId !== entry.document_id || probe.result !== true) {
            return {mine:false, reason:"document_changed"};
          }
        } catch { return {mine:false, reason:"document_unreachable"}; }
      }
      return {mine:true, entry, tab};
    } catch(error) { return {mine:false, reason:missing(error)?"tab_gone":"tab_unavailable"}; }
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
    const entry = store[keyOf(tabId)];
    if (store[keyOf(tabId)]) {
      delete store[keyOf(tabId)];
      await write();
    }
    refs.delete(keyOf(tabId));
    await clearSessionKey(entry);
  }

  // 有归属核验的关闭。只在引用归零、归属核验通过时关闭;关闭失败
  // 或中途漂移都返回结果并保留台账记录,可追踪,绝不误关用户页。
  async function closeOwned(tabId, {expectedLane, expectedKey, expectedDocumentId, confirmedGone=false, mayClose, beforeRemove, strictTab=false} = {}) {
    if (!Number.isSafeInteger(tabId)) return {closed:false, reason:"invalid_tab"};
    if ((refs.get(keyOf(tabId)) || 0) > 0) return {closed:false, reason:"active_references"};
    const sameOwner=(e,doc=expectedDocumentId)=>(!expectedLane||e?.lane===expectedLane&&e.key===expectedKey)&&
      (!doc||e?.document_id===doc);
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
    const documentId=expectedDocumentId || (managed(entry)?entry.document_id:null) || undefined;
    if(expectedLane&&(entry.lane!==expectedLane||entry.key!==expectedKey)||!sameOwner(entry,documentId))
      return {closed:false,reason:"owner_changed"};
    // 关前最后一眼:URL 在注入核验与关闭之间不能再变——再核一次。
    try {
      const again = await chrome.tabs.get(tabId);
      const store=await read();
      const growthManaged=entry.lane===GROWTH_LANE&&entry.growth;
      if(documentId&&(store[keyOf(tabId)]!==entry||!sameOwner(entry,documentId)||!again||
        again.windowId!==entry.window_id||again.incognito||again.pinned||(refs.get(keyOf(tabId))||0)>0))
        return {closed:false,reason:"changed_during_close"};
      if (!again || (growthManaged?store[keyOf(tabId)]!==entry||!await growthOwnership(entry,again,store):
          !managedUrlMatches(entry,again))) {
        return {closed:false, reason:"changed_during_close"};
      }
      if(growthManaged&&entry.growth.role==="anchor"&&(await chrome.tabs.query({windowId:tab.windowId})).length!==1)
        return {closed:false,reason:"growth_window_in_use"};
      if(documentId){
        const [last]=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
          func:url=>location.href===url,args:[managed(entry)&&relationship(entry)?again.url:entry.url]});
        if(last?.frameId!==0||last.documentId!==documentId||last.result!==true)
          return {closed:false,reason:"changed_during_close"};
        const atRemove=await chrome.tabs.get(tabId);
        if(atRemove.windowId!==entry.window_id||atRemove.incognito||atRemove.pinned||
          !managedUrlMatches(entry,atRemove)||
          store[keyOf(tabId)]!==entry||!sameOwner(entry,documentId)||(refs.get(keyOf(tabId))||0)>0)
          return {closed:false,reason:"changed_during_close"};
      }
      if(mayClose){
        if(!await mayClose(again))return {closed:false,reason:"close_precondition_changed"};
        const live=await chrome.tabs.get(tabId);
        if(!live||live.id!==tabId||live.windowId!==again.windowId||!managedUrlMatches(entry,live)||
          live.pinned||live.incognito||
          strictTab&&(live.pendingUrl||live.groupId>=0||live.status!=="complete"||live.active!==again.active)||
          !sameOwner(store[keyOf(tabId)],documentId)||store[keyOf(tabId)]!==entry||(refs.get(keyOf(tabId))||0)>0)
          return {closed:false,reason:"close_precondition_changed"};
      }
      if(beforeRemove){
        if(!await beforeRemove())return {closed:false,reason:"close_precondition_changed"};
        const current=await chrome.tabs.get(tabId);
        if(current.active!==again.active||current.pendingUrl||current.groupId>=0||current.pinned||current.incognito||
           current.windowId!==entry.window_id||current.url!==entry.url||entry.operator_seen||
           store[keyOf(tabId)]!==entry||!sameOwner(entry,documentId)||refs.get(keyOf(tabId))>0)
          return {closed:false,reason:"changed_during_close"};
      }
      if(managed(entry)&&relationship(entry)){
        const live=await chrome.tabs.get(tabId);
        if(entry.operator_seen||live.pinned||live.groupId>=0||live.incognito||live.windowId!==entry.window_id||
           store[keyOf(tabId)]!==entry||refs.get(keyOf(tabId))>0||!managedUrlMatches(entry,live))
          return {closed:false,reason:"changed_during_close"};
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
      if(documentId){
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
      if (managed(entry) && (entry.cleanup_pending || entry.operator_seen)) continue;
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

  // Close one temporary tab through the same ownership boundary on every
  // outcome. A close failure only marks the page for close retry; it never
  // sends the task back to poll or makes a browser write.
  async function cleanupTemporary(tabId, {expectedLane, expectedKey, confirmedGone=true, mayClose, retryClose=1} = {}) {
    if (!Number.isSafeInteger(tabId)) return {closed:false, reason:"invalid_tab"};
    const k=keyOf(tabId);
    if ((refs.get(k) || 0) > 0) return {closed:false, reason:"active_references"};
    const attempt=async()=>{
      const entry=(await read())[k];
      if(!entry){
        try{await chrome.tabs.get(tabId);}
        catch(error){if(missing(error))return {closed:true,reason:"already_absent"};}
        return {closed:false,reason:"ownership_unconfirmed"};
      }
      if(!managed(entry))
        return closeOwned(tabId,{expectedLane,expectedKey,confirmedGone,mayClose});
      if(expectedLane&&entry.lane!==expectedLane||expectedKey!=null&&entry.key!==String(expectedKey))
        return {closed:false,reason:"owner_changed"};
      if(entry.operator_seen){
        await unregister(tabId);
        return {closed:false,released:true,reason:"operator_takeover"};
      }
      const check=await verifyMine(tabId);
      if(!check.mine){
        if(check.reason==="browser_restarted")return {closed:false,reason:"ownership_unconfirmed"};
        if(check.reason==="tab_gone"){
          await unregister(tabId);
          return {closed:true,reason:"already_absent"};
        }
        if(relationship(entry)&&check.reason==="document_unreachable"){
          // A managed relationship tab can briefly lose its document while X
          // swaps the page.  Ownership is still proven by the ledger entry;
          // if the tab itself has not drifted, close our tab instead of
          // leaving it behind indefinitely.  Never apply this to a tab whose
          // URL/window/flags changed or which was taken over by the operator.
          const live=await chrome.tabs.get(tabId).catch(()=>null);
          if(live&&live.windowId===entry.window_id&&!live.incognito&&!live.pinned&&
             live.url===entry.url&&!entry.operator_seen){
            try{
              await chrome.tabs.remove(tabId);
              await unregister(tabId);
              return {closed:true,reason:"closed_after_document_unreachable"};
            }catch(error){
              await markCleanupPending(tabId,"close_failed",{expectedLane,expectedKey}).catch(()=>{});
              return {closed:false,reason:"close_failed",error:String(error?.message||error)};
            }
          }
          return {closed:false,reason:check.reason};
        }
        if(["url_drifted","window_changed","incognito","document_changed","document_unreachable"].includes(check.reason)){
          await unregister(tabId);
          return {closed:false,released:true,reason:check.reason};
        }
        return {closed:false,reason:check.reason};
      }
      const result=await closeOwned(tabId,{expectedLane,expectedKey,
        expectedDocumentId:check.entry.document_id||undefined,confirmedGone,mayClose});
      if(result.closed){
        await noteCleanup(tabId,check.entry,"closed_and_absent","automatic").catch(()=>{});
        return {closed:true,reason:"closed_and_absent"};
      }
      if(result.reason==="tab_gone"){
        await unregister(tabId);
        return {closed:true,reason:"already_absent"};
      }
      if(relationship(entry)&&result.reason==="document_unreachable")return result;
      if(["url_drifted","window_changed","incognito","document_changed","document_unreachable"].includes(result.reason)){
        await unregister(tabId);
        return {closed:false,released:true,reason:result.reason};
      }
      await markCleanupPending(tabId,result.reason||"close_unconfirmed",{expectedLane,expectedKey}).catch(()=>{});
      return result;
    };
    let result=await attempt();
    for(let i=0;i<Math.max(0,retryClose)&&!result.closed&&!result.released&&
        ["close_failed","changed_during_close","tab_still_present","close_unconfirmed","tab_unavailable","document_unreachable"].includes(result.reason);i++){
      await new Promise(resolve=>setTimeout(resolve,80));
      result=await attempt();
    }
    return result;
  }

  // Recover only pages created by this version. Historical pages and manual
  // continuations are deliberately outside this recovery boundary.
  async function recoverTemporaryLane(lane) {
    if(typeof lane!=="string"||!lane)return {blocked:true,reason:"invalid_lane",cleaned:0,released:0,anomalies:[]};
    const cleaned=[],released=[],anomalies=[];
    let tabs;
    try{tabs=await chrome.tabs.query({});}
    catch{return {blocked:true,reason:"tabs_unavailable",cleaned:0,released:0,anomalies:[{lane,reason:"tabs_unavailable"}]};}
    const store=await read();
    // Recover only unique local placeholders, never infer ownership from an X URL.
    if(lane==="x-follow"||lane==="x-unfollow"||lane==="x-following-scan"){
      const prefix="http://127.0.0.1:8774/browser-extension/reader-blank#ym-"+lane+"-";
      const safe=t=>t&&!t.active&&!t.pinned&&!t.incognito&&t.groupId===-1&&!t.pendingUrl&&t.status==="complete";
      const unbound=t=>!refs.get(keyOf(t.id))&&!closing.has(keyOf(t.id))&&!store[keyOf(t.id)]&&
        !Object.values(store).some(e=>e.url===t.url||e.start_url===t.url);
      for(const tab of tabs){
        if(!safe(tab)||!tab.url?.startsWith(prefix)||
           !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(tab.url.slice(prefix.length))||
           !unbound(tab)||tabs.filter(t=>t.url===tab.url||t.pendingUrl===tab.url).length!==1)continue;
        try{
          const same=(await chrome.tabs.query({})).filter(t=>t.url===tab.url||t.pendingUrl===tab.url);
          if(same.length!==1||same[0].id!==tab.id||same[0].windowId!==tab.windowId||!safe(same[0])||!unbound(tab))continue;
          await chrome.tabs.remove(tab.id);
          if((await chrome.tabs.query({})).some(t=>t.id===tab.id))throw Error("still_present");
          cleaned.push({lane,tab_id:tab.id,result:"orphan_marker_closed"});
          await noteCleanup(tab.id,{lane,key:"orphan_marker",window_id:tab.windowId},"closed_and_absent","automatic").catch(()=>{});
        }catch{anomalies.push({lane,tab_id:tab.id,reason:"marker_close_unconfirmed"});}
      }
    }
    for(const [k,entry] of Object.entries(store)){
      if(!k.startsWith("create:")||!managed(entry)||entry.lane!==lane)continue;
      const matches=tabs.filter(t=>!t.incognito&&(t.url===entry.url||t.pendingUrl===entry.url)&&
        (entry.window_id==null||t.windowId===entry.window_id));
      if(!matches.length){
        delete store[k];await write();await clearSessionKey(entry);
        cleaned.push({lane,key:entry.key,tab_id:entry.tab_id??null,result:"creation_absent"});
        continue;
      }
      if(matches.length!==1||store[keyOf(matches[0].id)]){
        entry.recovery_blocked=matches.length>1?"ambiguous_creation":"creation_owned_elsewhere";
        entry.last_seen_at=new Date().toISOString();await write();
        anomalies.push({lane,key:entry.key,tab_id:null,reason:entry.recovery_blocked});continue;
      }
      const target=matches[0];
      if(await creationPageTakenOver(target)){
        delete store[k];await write();await clearSessionKey(entry);
        released.push({lane,key:entry.key,tab_id:target.id,result:"operator_takeover_creation"});
        continue;
      }
      let again;
      try{again=await chrome.tabs.query({});}catch{again=null;}
      const same=again?.filter(t=>!t.incognito&&(t.url===entry.url||t.pendingUrl===entry.url)&&
        (entry.window_id==null||t.windowId===entry.window_id))||[];
      if(same.length!==1||same[0].id!==target.id||(await read())[keyOf(target.id)]){
        anomalies.push({lane,key:entry.key,tab_id:target.id,reason:"creation_changed_during_close"});continue;
      }
      if(await creationPageTakenOver(same[0])){
        delete store[k];await write();await clearSessionKey(entry);
        released.push({lane,key:entry.key,tab_id:target.id,result:"operator_takeover_creation"});
        continue;
      }
      try{
        await chrome.tabs.remove(target.id);
        delete store[k];await write();await clearSessionKey(entry);
        await noteCleanup(target.id,entry,"closed_and_absent","startup").catch(()=>{});
        cleaned.push({lane,key:entry.key,tab_id:target.id,result:"closed_and_absent"});
      }catch(error){
        entry.cleanup_pending=true;entry.cleanup_reason="close_failed";entry.last_seen_at=new Date().toISOString();
        await write();
        anomalies.push({lane,key:entry.key,tab_id:target.id,reason:"close_failed"});
      }
    }

    const ids=Object.keys(await read()).filter(k=>Number.isSafeInteger(Number(k)));
    for(const k of ids){
      const entry=(await read())[k],id=Number(k);
      if(!entry||!managed(entry)||entry.lane!==lane||(refs.get(k)||0)>0||closing.has(k))continue;
      if(entry.retention!=="in_progress"&&!entry.cleanup_pending)continue;
      if(entry.operator_seen){
        await unregister(id);
        released.push({lane,key:entry.key,tab_id:id,result:"operator_takeover"});continue;
      }
      let check=null;
      if(entry.browser_run!==await browserRunId()){
        if(entry.document_id){
          check=await verifyMine(id);
          if(!check.mine){
            if(check.reason==="tab_gone"){
              await unregister(id);
              cleaned.push({lane,key:entry.key,tab_id:id,result:"tab_gone"});
            }else{
              entry.recovery_blocked="browser_restarted_ownership_unconfirmed";
              entry.last_seen_at=new Date().toISOString();await write();
              anomalies.push({lane,key:entry.key,tab_id:id,reason:entry.recovery_blocked,soft:true});
            }
            continue;
          }
        }else{
          const marker=entry.start_url||entry.url;
          let current;
          try{current=await chrome.tabs.query({});}catch{current=[];}
          const matches=current.filter(t=>!t.incognito&&(t.url===marker||t.pendingUrl===marker)&&
            (entry.window_id==null||t.windowId===entry.window_id));
          const matchedOwner=matches.length===1?(await read())[keyOf(matches[0].id)]:null;
          if(matches.length===1&&(!matchedOwner||matchedOwner.lane===entry.lane&&
              matchedOwner.key===entry.key&&matchedOwner.managed===entry.managed)){
            if(await creationPageTakenOver(matches[0])){
              await unregister(id);
              released.push({lane,key:entry.key,tab_id:id,result:"operator_takeover_creation"});
              continue;
            }
            try{
              await chrome.tabs.remove(matches[0].id);
              await unregister(id);
              cleaned.push({lane,key:entry.key,tab_id:matches[0].id,result:"marker_closed_after_restart"});
              continue;
            }catch{}
          }
          entry.recovery_blocked="browser_restarted_ownership_unconfirmed";
          entry.last_seen_at=new Date().toISOString();await write();
          anomalies.push({lane,key:entry.key,tab_id:id,reason:entry.recovery_blocked,soft:true});continue;
        }
      }
      if(!check)check=await verifyMine(id);
      if(!check.mine){
        if(!(relationship(entry)&&check.reason==="document_unreachable")&&
           ["tab_gone","url_drifted","window_changed","incognito","document_changed","document_unreachable"].includes(check.reason)){
          await unregister(id);
          (check.reason==="tab_gone"?cleaned:released).push({lane,key:entry.key,tab_id:id,result:check.reason});
          continue;
        }
        entry.recovery_blocked=check.reason;entry.last_seen_at=new Date().toISOString();await write();
        anomalies.push({lane,key:entry.key,tab_id:id,reason:check.reason});continue;
      }
      if(entry.lane==="x-post-metrics"){
        const win=await chrome.windows.get(check.tab.windowId).catch(()=>null);
        if(win?.focused){
          await unregister(id);
          released.push({lane,key:entry.key,tab_id:id,result:"metrics_window_taken_over"});
          continue;
        }
      }
      closing.add(k);
      let result=null;
      try{result=await cleanupTemporary(id,{expectedLane:lane,expectedKey:entry.key,confirmedGone:true,retryClose:1});}
      catch{result=null;}
      finally{closing.delete(k);}
      if(result?.closed){
        cleaned.push({lane,key:entry.key,tab_id:id,result:result.reason||"closed_and_absent"});continue;
      }
      if(result?.released){
        released.push({lane,key:entry.key,tab_id:id,result:result.reason||"released"});continue;
      }
      const current=(await read())[k];
      if(current){
        current.recovery_blocked=result?.reason||"close_unconfirmed";
        current.last_seen_at=new Date().toISOString();await write();
      }
      anomalies.push({lane,key:entry.key,tab_id:id,reason:result?.reason||"close_unconfirmed"});
    }
    return {
      // soft 异常=browser_run 失配的死会话孤儿(browser 重启后工作标签大概率
      // 已不在,扩展临时标签不进会话恢复)。它们与新单零冲突,记 anomalies 供
      // 审计但不阻断领取——否则单个跨重启孤儿让整条车道永久饿死(2026-12-21
      // x-unfollow 恢复死锁实证:queued 351 单、poll 每 30s 早退零 claim)。
      blocked:anomalies.some(anomaly=>!anomaly.soft),
      cleaned:cleaned.length,
      released:released.length,
      completed:cleaned,
      returned:released,
      anomalies,
    };
  }

  // After a per-page close, a dedicated window may need a short bounded wait
  // for Chrome to remove the last tab and window. A query failure is not a
  // removal; a still-present tab or window is never treated as idle.
  async function waitForManagedWindowIdle(windowId, {expectedLane, expectedKey, tabId = null, expectedUrl = null, mayClose, attempts = 4, delayMs = 50} = {}) {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    if (!Number.isSafeInteger(windowId) || windowId < 0) return {idle:false, reason:"invalid_window"};
    let win = null, windowLookupFailed = false;
    try { win = await chrome.windows.get(windowId); }
    catch { windowLookupFailed = true; }
    if (!win) return {idle:false, reason:windowLookupFailed ? "window_lookup_failed" : "window_gone"};
    if (win.incognito) return {idle:false, reason:"window_in_use"};
    const expectedTabId = Number.isSafeInteger(tabId) ? tabId : null;
    for (let attempt = 0; attempt < Math.max(1, attempts); attempt++) {
      let current = null;
      try { current = await chrome.windows.get(windowId); }
      catch { return {idle:false, reason:"window_lookup_failed"}; }
      if (!current) return {idle:false, reason:"window_lookup_failed"};
      const tabs = await chrome.tabs.query({windowId}).catch(() => null);
      if (!tabs) return {idle:false, reason:"window_query_failed"};
      if (!tabs.length) return {idle:true, reason:"window_empty"};
      if (tabs.length > 1) return {idle:false, reason:"window_in_use"};
      const only = tabs[0];
      if (only.incognito || only.pinned || current.incognito || current.focused ||
          expectedTabId === null || only.id !== expectedTabId ||
          (expectedUrl && only.url !== expectedUrl && only.pendingUrl !== expectedUrl))
        return {idle:false, reason:"window_in_use"};
      const remaining = (await read())[keyOf(only.id)];
      if (remaining && managed(remaining) &&
          (expectedLane && remaining.lane !== expectedLane ||
            expectedKey != null && remaining.key !== String(expectedKey)))
        return {idle:false, reason:"window_in_use"};
      if (mayClose && !await mayClose(current, tabs)) return {idle:false, reason:"window_in_use"};
      if (attempt + 1 < Math.max(1, attempts)) await wait(delayMs);
    }
    return {idle:false, reason:"window_still_has_tab"};
  }
  function recoverTemporary(lane) {
    if (typeof lane !== "string" || !lane)
      return Promise.resolve(recoverTemporaryLane(lane));
    if (!recoveryFlights.has(lane))
      recoveryFlights.set(lane, recoverTemporaryLane(lane)
        .finally(() => recoveryFlights.delete(lane)));
    return recoveryFlights.get(lane);
  }

  // Only an owning reader with a durably accepted finish may nominate its tab.
  // Revisit only owned read-only attempts after the server confirms their exact lease ended.
  const heldReader=e=>e?.lane==="short"&&e.terminal_reader&&e.reader_attempt&&
    e.retention==="evidence"&&e.reason==="daily_readback_access_evidence";
  async function terminalRead(tabId,{lane,key,documentId,receiptId,recovered=false}) {
    const e=(await read())[keyOf(tabId)];
    if((!e?.terminal_reader&&!recovered)||!e||e.operator_seen||e.lane!==lane||e.key!==String(key)||(e.retention!=="in_progress"&&!(recovered&&heldReader(e)))||
       !documentId||e.document_id!==documentId||!Number.isSafeInteger(receiptId)||receiptId<1||
       !Number.isSafeInteger(e.window_id)||!/^https:\/\/x\.com\/[a-z0-9_]{1,15}(?:\/status\/\d{15,20}(?:\/analytics)?)?$/i.test(e.url))return null;
    if(e.terminal_cleanup)return e.terminal_cleanup.id;
    const id=crypto.randomUUID();
    const previous=e.terminal_reader, retention=e.retention;
    e.retention="in_progress";
    e.terminal_reader=true;
    e.terminal_cleanup={id,receipt_id:receiptId,document_id:documentId,window_id:e.window_id,url:e.url,
      terminal_at:new Date().toISOString()};
    try{await write();}catch(error){if(e.terminal_cleanup?.id===id){delete e.terminal_cleanup;e.terminal_reader=previous;e.retention=retention;}throw error;}
    return id;
  }

  const missing=error=>/^No tab with id\b/i.test(String(error?.message||error));
  function noteCleanup(tabId,e,result,actor) {
    const row={tab_id:tabId,window_id:e.window_id,lane:e.lane,key:e.key,actor,result,
      opened_at:e.opened_at||null,managed:e.managed||null,last_reason:e.reason||null,
      close_error:e.close_error||null,cleanup_reason:e.cleanup_reason||null,
      receipt_id:e.terminal_cleanup?.receipt_id??null,at:new Date().toISOString()};
    const writeNote=async()=>{
      const stored=await chrome.storage.local.get(CLOSED_KEY);
      const prior=Array.isArray(stored[CLOSED_KEY])?stored[CLOSED_KEY]:[];
      await chrome.storage.local.set({[CLOSED_KEY]:[row,...prior].slice(0,500)});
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
        const now=await chrome.tabs.get(tabId);
        if(now.pendingUrl||now.groupId>=0||now.status!=="complete"||
           now.active&&(await chrome.windows.get(now.windowId)).focused)return false;
        const [doc]=await chrome.scripting.executeScript({target:{tabId,documentIds:[t.document_id]},
          func:url=>{
            if(location.href!==url||document.querySelector(
              '[role="dialog"],[aria-modal="true"],[role="alertdialog"],input[type="password"],[data-testid="attachments"],[data-testid="pollingCard"]'
            ))return false;
            for(const field of document.querySelectorAll('[contenteditable="true"],textarea')){
              if(!field.matches('[data-testid^="tweetTextarea_"]')||field.matches(":focus-within")||
                 (field.value||field.textContent||"").trim()||field.querySelector("img,video,canvas"))return false;
            }
            return true;
          },args:[t.url]});
        return doc?.frameId===0&&doc.documentId===t.document_id&&doc.result===true&&terminalScope(k,e,token);
      };
      const answer=await closeOwned(tabId,{expectedLane:e.lane,expectedKey:e.key,expectedDocumentId:t.document_id,
        confirmedGone:true,mayClose:issued,strictTab:true,beforeRemove:async()=>{
          if(store[k]!==e||!terminalScope(k,e,token)||t.remove_issued_at)return false;
          t.remove_issued_at=new Date().toISOString();
          await write();
          return store[k]===e&&terminalScope(k,e,token);
        }});
      reason=answer.closed?"closed_and_absent":answer.reason;
      await noteCleanup(tabId,e,reason,actor).catch(()=>{});
      return answer;
    }finally{closing.delete(k);}
  }

  // Only finished jobs enter this queue. Retry tab removal, never the business action.
  const pendingEnds=new Map();
  async function finishAuto(tabId,{expectedLane:lane,expectedKey:key,windowId,urls=[],reason,created=false},retry=false){
    if(!Number.isSafeInteger(tabId))return {closed:false,reason:"invalid_tab"};
    const k=keyOf(tabId),store=await read(),entry=store[k];
    if((!entry&&!created)||entry&&(entry.lane!==lane||entry.key!==String(key))||
        refs.get(k)>0||closing.has(k))return {closed:false,reason:"owner_changed"};
    const win=windowId??entry?.window_id;
    const record={...entry,lane,key:String(key),window_id:win,reason:String(reason||"finished").slice(0,180)};
    let result="close_failed";
    closing.add(k);
    try{
      for(let i=0;i<2;i++){
        if(i)await new Promise(resolve=>setTimeout(resolve,180));
        try{
          const t=await chrome.tabs.get(tabId);
          if(store[k]!==entry||refs.get(k)>0||entry?.operator_seen||t.windowId!==win||
             t.incognito||t.pinned||t.groupId>=0){result="ownership_changed";break;}
          const matches=url=>Boolean(url)&&(urls.includes(url)||entry&&entry.url&&managedUrlMatches(entry,{...t,url,pendingUrl:null})||
            /^https:\/\/x\.com\/(?:account\/access|i\/flow\/login)(?:[/?#]|$)/.test(url)&&
            [entry?.url,...urls].some(u=>u?.startsWith("https://x.com/")));
          if(t.pendingUrl&&!matches(t.pendingUrl)){result="navigation_changed";break;}
          if(!matches(t.url)&&!(t.pendingUrl&&(!t.url||t.url==="about:blank"))){
            result="url_changed";break;
          }
          result="removing";
          await chrome.tabs.remove(tabId);
          await chrome.tabs.get(tabId);
          result="tab_still_present";
        }catch(err){
          if(missing(err)){result=result==="removing"?"closed_and_absent":"already_absent";break;}
          result="close_failed";
          record.close_error=String(err.message||err).slice(0,160);
        }
      }
      const closed=result==="already_absent"||result==="closed_and_absent";
      if(closed&&entry&&store[k]===entry)await unregister(tabId).catch(()=>{});
      if(!retry&&["close_failed","tab_still_present"].includes(result))
        pendingEnds.set(k,{entry,options:{expectedLane:lane,expectedKey:key,windowId:win,urls,reason,created}});
      await noteCleanup(tabId,record,result,"automatic").catch(()=>{});
      return {closed,reason:result};
    }finally{closing.delete(k);}
  }

  async function settleTerminal() {
    for(const [k,p] of pendingEnds){
      pendingEnds.delete(k);
      if((await read())[k]===p.entry)await finishAuto(Number(k),p.options,true);
    }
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
           (e.retention!=="in_progress"&&!heldReader(e))||e.operator_seen||e.terminal_cleanup||refs.get(k)>0)return [];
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
    // desktop-open 是手动开页通道:操作者激活即交还,标记后由孤儿扫描
    // 解除登记(不现场 unregister,保留 operator_seen 证据一条审计链)。
    if(!e||(e.lane!=="short"&&e.lane!=="desktop-open"&&!e.terminal_reader&&!managed(e))||e.operator_seen||e.window_id!==windowId)return;
    e.operator_seen=true;
    delete e.terminal_cleanup;
    e.last_seen_at=new Date().toISOString();
    await write();
  }
  chrome.tabs.onActivated.addListener(({tabId,windowId})=>{
    if(isSelfActivation(tabId,windowId))return;
    void markOperatorUse(tabId,windowId).catch(()=>{});
  });
  chrome.windows.onFocusChanged.addListener(windowId=>{
    if(windowId<0)return;
    void chrome.tabs.query({windowId,active:true}).then(tabs=>{
      if(tabs.length!==1)return;
      const id=tabs[0].id;
      // Window focus is not a tab selection. Explicit selections still arrive onActivated.
      return read().then(store=>{
        const e=store[keyOf(id)];
        if(managed(e)&&relationship(e)&&e.retention==="in_progress")return;
        return markOperatorUse(id,windowId);
      });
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
        managed: entry.managed || null, cleanup_pending:entry.cleanup_pending===true,
        cleanup_reason:entry.cleanup_reason || null, recovery_blocked:entry.recovery_blocked || null,
        operator_seen:entry.operator_seen===true,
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
      if(e.lane!=="x-follow"&&e.lane!=="x-unfollow"&&e.lane!=="x-following-scan")continue;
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
  // 僵尸 in_progress 收割(12-26 三修单启用版):由 background.js 的
  // 周期孤儿扫描接线并显式传入三件套——逐车道白名单+真实换装边界(bootMs)+
  // 无引用核验。安全闸逐条硬前置:
  //   - lane 必须在调用方白名单内(写单车道「short」永远排除——打字中的
  //     in-flight 单在 SW 重启丢引用后 refs 归零,按纯时间收割必误关,
  //     12-13 CTO 二次评审裁定这条危险已实证);
  //   - 锚/continuation/terminal/operator_seen 一律不动;
  //   - opened_at 新于 sinceMs(换装时刻)才收:换装前的历史尸体不自动碰。
  let zombieSweepLast=0;
  async function sweepZombieInProgress({minAgeMs=2*60*60*1000, sinceMs=0, intervalMs=30*60*1000, lanes=null}={}) {
    const now=Date.now();
    if(now-zombieSweepLast<intervalMs)return {skipped:"interval"};
    zombieSweepLast=now;
    const allowed=Array.isArray(lanes)&&lanes.length?new Set(lanes):null;
    const store=await read();
    const results=[];
    for(const [k,e] of Object.entries(store)){
      const tabId=Number(k);
      if(!Number.isSafeInteger(tabId)||e.retention!=="in_progress")continue;
      if(e.terminal_reader||e.terminal_cleanup||e.reader_attempt)continue;
      // 写单车道(short/x-article/x-quote)永不进时间收割——SW 重启丢引用后,
      // 在途写单 refs 归零、页面可能有未提交草稿,按纯时间关必误杀,
      // 12-13 CTO 二次评审裁定此危险已实证。这是台账层硬编码防线,
      // 不受调用方白名单参数影响(纵深防御:调用方误传也不开门)。
      if(e.lane==="short"||e.lane==="x-article"||e.lane==="x-quote")continue;
      if(allowed&&!allowed.has(e.lane))continue;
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

  // 独立孤儿扫描兜底(12-26 站长三件套之三):定期收「自动化开的但早该关
  // 却没关」的残渣。覆盖三类尸体,全部要求多层唯一性核验,绝不碰用户页:
  //   1. 台账登记在案但早该关的(managed cleanup_pending / managed 超龄
  //      in_progress)——收割细节委托 sweepZombieInProgress 与本函数的
  //      cleanup_pending 重试;
  //   2. 从未进台账或台账丢失的自动化占位残渣——reader-blank 本地占位页
  //      按 URL 标记识别(ym-follow/ym-unfollow/ym-list/ym-growth/bili-reader),
  //      它们是扩展自产的一次性过渡页,业务完成后零存在理由;
  //   3. 车道独占窗口的空壳——窗内只剩锚/占位、业务页全灭的空窗,整窗收掉。
  // 核验铁律(与 recoverTemporaryLane 同源):非激活、非 pinned、非隐身、
  // 未分组、无在途导航、已加载完成、URL 全浏览器唯一、无台账归属、无内存
  // 引用,任一条不符即跳过;关闭后再查一次确认真消失才算数。
  // 占位 URL 形态逐车道核对(与产出点逐一对账):
  //   reserveTemporary(台账)          → reader-blank#ym-{lane}-{uuid}    lane=x-follow/x-unfollow/x-post-metrics
  //   x-list-transport newLocalEntry  → reader-blank#ym-list-{uuid}
  //   growth-chrome growthMarker      → reader-blank#ym-growth-reader-{uuid}
  //   bilibili-transport waitingPage  → reader-blank#bili-reader-{task_run}
  //   relationship lane 锚            → reader-blank#ym-lane-{lane}-{uuid} ——是窗的永久居民,
  //     continuation 登记在案,zombie/残渣两路都不收(见 G1 断言),不列进残渣模式。
  const ORPHAN_MARKER_PATTERNS=[
    {prefix:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-x-follow-",lane:"x-follow"},
    {prefix:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-x-unfollow-",lane:"x-unfollow"},
    {prefix:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-x-following-scan-",lane:"x-following-scan"},
    {prefix:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-x-post-metrics-",lane:"x-post-metrics"},
    {prefix:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-list-",lane:"x-list"},
    {prefix:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-growth-reader-",lane:"x-growth-read"},
    {prefix:"http://127.0.0.1:8774/browser-extension/reader-blank#bili-reader-",lane:"bilibili-metrics"},
  ];
  function orphanMarkerOf(url){
    if(typeof url!=="string")return null;
    for(const p of ORPHAN_MARKER_PATTERNS){
      if(!url.startsWith(p.prefix))continue;
      const tail=url.slice(p.prefix.length);
      // UUID 尾(growth/bili 带业务号前缀时也以 UUID/数字收尾,宽松收):
      // 占位页是一次性产物,标记前缀本身已是扩展自产证据,UUID 形态只是
      // 防误伤的第二道保险——前缀匹配 + 非用户可输入的 127.0.0.1 本机地址
      // 已经排除了任何用户手开的页面。
      if(/^[a-f0-9-]{8,64}$/i.test(tail)||tail.length&&/^[a-z0-9_-]{1,80}$/i.test(tail))return p;
    }
    return null;
  }
  async function closeOrphanMarkerTab(tab,store){
    const k=keyOf(tab.id);
    try{
      const again=await chrome.tabs.get(tab.id);
      if(!again||again.incognito||again.pinned||again.active||again.groupId>=0||
         again.pendingUrl||again.status!=="complete"||again.url!==tab.url||
         again.windowId!==tab.windowId||(refs.get(k)||0)>0||closing.has(k)||store[keyOf(tab.id)])
        return {closed:false,reason:"marker_state_changed"};
      const all=await chrome.tabs.query({});
      if(all.filter(t=>t.url===tab.url||t.pendingUrl===tab.url).length!==1)
        return {closed:false,reason:"marker_url_not_unique"};
      await chrome.tabs.remove(tab.id);
      try{
        await chrome.tabs.get(tab.id);
        return {closed:false,reason:"still_present"};
      }catch(error){
        if(!missing(error))return {closed:false,reason:"close_unconfirmed"};
      }
      return {closed:true,reason:"orphan_marker_closed"};
    }catch(error){
      return {closed:false,reason:missing(error)?"already_absent":"close_failed"};
    }
  }
  async function sweepOrphanedTabs({markerMinAgeMs=30*60*1000, lanes=null, zombieMinAgeMs=2*60*60*1000, sinceMs=0, zombieIntervalMs=30*60*1000, desktopOpenHoldMs=2*60*60*1000, duplicateAnchorMinAgeMs=30*60*1000}={}) {
    const results=[];
    const store=await read();
    let tabs;
    try{tabs=await chrome.tabs.query({});}
    catch{return {blocked:true,reason:"tabs_unavailable",results,zombies:null,held:0};}
    const laneSet=Array.isArray(lanes)&&lanes.length?new Set(lanes):null;
    const laneAllowed=lane=>!laneSet||laneSet.has(lane);
    // 零:重复锚收割。车道锚本是「每车道一窗一锚」的永久居民,但会话绑定
    // 丢失+扫窗竞争可以同时存在多个锚——每个锚占住一个窗口,正是 12-25
    // 堆窗病灶之一。规则:同 lane 超过一个锚时,最老的保留(它大概率是
    // 车道正在用的),其余超龄(默认 30 分钟,防与新建竞争)的收掉。
    // 核验走 closeOwned 完整归属链;窗随最后一个标签消失自然关闭。
    {
      const anchorsByLane=new Map();
      for(const [k,e] of Object.entries(store)){
        const id=Number(k);
        if(!Number.isSafeInteger(id)||e.key!=="window-anchor"||e.reason!=="lane_window_anchor")continue;
        if(!anchorsByLane.has(e.lane))anchorsByLane.set(e.lane,[]);
        anchorsByLane.get(e.lane).push({id,e,k});
      }
      const now0=Date.now();
      for(const [lane,list] of anchorsByLane){
        if(list.length<2||!laneAllowed(lane))continue;
        list.sort((a,b)=>Date.parse(a.e.opened_at||"")-Date.parse(b.e.opened_at||""));
        for(const victim of list.slice(1)){
          if((refs.get(victim.k)||0)>0||closing.has(victim.k)||victim.e.operator_seen)continue;
          const openedMs=Date.parse(victim.e.opened_at||"");
          if(!Number.isFinite(openedMs)||now0-openedMs<duplicateAnchorMinAgeMs)continue;
          closing.add(victim.k);
          try{
            const outcome=await closeOwned(victim.id,{expectedLane:lane,expectedKey:victim.e.key,confirmedGone:true}).catch(()=>null);
            results.push({tab_id:victim.id,lane,key:victim.e.key,kind:"duplicate_anchor",
              outcome:outcome?.closed===true?"closed":outcome?.reason||"unconfirmed"});
          }finally{closing.delete(victim.k);}
        }
      }
    }
    // 一:台账内 cleanup_pending 重试(managed 登记的正常失败回收兜底)。
    // 这些条目已经被主流程判过「该关没关成」,这里是独立第二通道。
    for(const [k,e] of Object.entries(store)){
      const id=Number(k);
      if(!Number.isSafeInteger(id)||!managed(e)||!e.cleanup_pending||!laneAllowed(e.lane))continue;
      if((refs.get(k)||0)>0||closing.has(k)||e.operator_seen)continue;
      closing.add(k);
      try{
        const outcome=await cleanupTemporary(id,{expectedLane:e.lane,expectedKey:e.key,confirmedGone:true,retryClose:1}).catch(()=>null);
        if(outcome?.closed||outcome?.released)
          results.push({tab_id:id,lane:e.lane,key:e.key,kind:"cleanup_pending_retry",
            outcome:outcome.closed?"closed":"released"});
      }finally{closing.delete(k);}
    }
    // 二:无台账归属的占位残渣。超龄才收(默认 30 分钟,按 chrome 的
    // lastAccessed 粗略估计——占位页永不被激活,lastAccessed≈创建时刻)——
    // 新开几秒内的占位可能正在 attach 途中,绝不抢跑。
    const now=Date.now();
    for(const tab of tabs){
      const marker=orphanMarkerOf(tab.url||tab.pendingUrl||"");
      if(!marker||!laneAllowed(marker.lane))continue;
      if(tab.incognito||tab.pinned||tab.active||tab.groupId>=0||tab.pendingUrl||tab.status!=="complete")continue;
      if(store[keyOf(tab.id)]||(refs.get(keyOf(tab.id))||0)>0||closing.has(keyOf(tab.id)))continue;
      if(Object.values(store).some(e=>e.url===tab.url||e.start_url===tab.url))continue;
      if(Number.isFinite(tab.lastAccessed)&&now-tab.lastAccessed<markerMinAgeMs)continue;
      const outcome=await closeOrphanMarkerTab(tab,store);
      if(outcome.closed){
        results.push({tab_id:tab.id,lane:marker.lane,kind:"orphan_marker",outcome:"closed"});
        await noteCleanup(tab.id,{lane:marker.lane,key:"orphan_marker",window_id:tab.windowId},
          "closed_and_absent","orphan_sweep").catch(()=>{});
      }else if(outcome.reason!=="marker_state_changed"&&outcome.reason!=="already_absent"){
        results.push({tab_id:tab.id,lane:marker.lane,kind:"orphan_marker",outcome:outcome.reason});
      }
    }
    // 二补:desktop-open 打开请求持有 TTL。这是工作台手动开业务页给人用
    // 的通道——标签一旦被人碰过(operator_seen 置位)即已交还用户,永不自动
    // 关;从未被碰过的纯占位在 TTL(默认 2 小时)后按残渣收掉。核验走
    // closeOwned 完整归属链:URL 漂移/换窗/加 pinned/入组任一不符自然关不掉,
    // 登记按 closeOwned 语义解除或保留,绝不误关。
    for(const [k,e] of Object.entries(store)){
      const id=Number(k);
      if(!Number.isSafeInteger(id)||e.lane!=="desktop-open"||!laneAllowed("desktop-open"))continue;
      if((refs.get(k)||0)>0||closing.has(k))continue;
      if(e.operator_seen){
        // 已交还用户的标签不再有台账主张——登记解除,否则台账永远挂着
        // 一个它再不处置的对象,污染审计。
        await unregister(id);
        continue;
      }
      const openedMs=Date.parse(e.opened_at||"");
      if(!Number.isFinite(openedMs)||now-openedMs<desktopOpenHoldMs)continue;
      closing.add(k);
      try{
        const outcome=await closeOwned(id,{expectedLane:"desktop-open",expectedKey:e.key,confirmedGone:true}).catch(()=>null);
        results.push({tab_id:id,lane:e.lane,key:e.key,kind:"desktop_open_ttl",
          outcome:outcome?.closed===true?"closed":outcome?.reason||"unconfirmed"});
      }finally{closing.delete(k);}
    }
    // 三:超龄僵尸 in_progress(白名单车道,委托既有收割器)。
    const zombies=await sweepZombieInProgress({minAgeMs:zombieMinAgeMs,sinceMs,intervalMs:zombieIntervalMs,lanes}).catch(()=>null);
    if(results.length||zombies?.swept)
      await noteCleanup(0,{lane:"inventory",key:"orphan_sweep"},
        `swept:${results.length}+z${zombies?.swept||0}`,"orphan_sweep").catch(()=>{});
    return {blocked:false,results,zombies,held:0};
  }

  // The list lane uses the persistent ledger as a one-window reservation.
  const listLane="x-list";
  const listKey=marker=>"list-opening:"+marker;
  const listMarker=url=>typeof url==="string"&&url.startsWith("http://127.0.0.1:8774/browser-extension/reader-blank#ym-list-");
  async function reserveList(key,marker,target,family="authority",lease=null){
    const store=await read();
    if(!listMarker(marker)||Object.values(store).some(e=>e.lane===listLane))return false;
    const k=listKey(marker);
    const previousWindows=(await chrome.windows.getAll({populate:false})).map(w=>w.id);
    if(!["authority","shadow"].includes(family))return false;
    if(lease!==null&&(typeof lease!=="string"||!lease))return false;
    store[k]={lane:listLane,key:String(key),url:marker,window_id:null,document_id:null,
      opened_at:new Date().toISOString(),retention:"in_progress",reason:"list_window_opening",
      list:{marker,target,family,claimId:String(key),claimLease:lease,issued:false,cleanup:null,previousWindows}};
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

  async function closeReceivedList(tabId,key,terminalEntry=null){
    const ended=e=>receivedList(e)||Boolean(terminalEntry&&e===terminalEntry&&e.list.issued);
    const id=keyOf(tabId),e=(await read())[id];
    if(!Number.isSafeInteger(tabId)||!ended(e)||e.key!==String(key)||
       !Number.isSafeInteger(e.window_id)||e.url!==e.list.target||
       !/^https:\/\/x\.com\/i\/lists\/\d+$/.test(e.url))
      return {closed:false,reason:"list_capture_ownership_unconfirmed"};
    const sameOwner=store=>store[id]===e&&ended(e)&&e.key===String(key)&&!(refs.get(id)>0);
    const matches=t=>t?.id===tabId&&t.windowId===e.window_id&&!t.pinned&&!t.incognito&&
      t.url===e.url&&!t.pendingUrl&&t.status==="complete";
    try{
      const tab=await chrome.tabs.get(tabId);
      if(!matches(tab)||!sameOwner(await read()))return {closed:false,reason:"changed_during_close"};
      const [only,...siblings]=await chrome.tabs.query({windowId:e.window_id});
      if(siblings.length||!matches(only))return {closed:false,reason:"list_window_in_use"};
      const last=await chrome.tabs.get(tabId);
      if(!matches(last)||!sameOwner(await read()))return {closed:false,reason:"changed_during_close"};
      // Reading requires the original document. A settled list has
      // no remaining page work; recover only its exclusive, unchanged task tab.
      await chrome.tabs.remove(tabId);
      const cleared=await unregister(tabId).then(()=>true,()=>false);
      return {closed:true,ledger_cleared:cleared};
    }catch{return {closed:false,reason:"close_failed"};}
  }

  const authorityEndpointForLedger="http://127.0.0.1:8774/api/x-list-intake";
  const shadowEndpointForLedger="http://127.0.0.1:8774/api/x-list-intake-shadow";
  async function settleListBeforeClaim({call=null,token=null}={}){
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
        const resFamily=e.list?.family==="shadow"?"shadow":(e.list?.family==="authority"||e.list?.family==null)?"authority":null;
        const resLease=typeof e.list?.claimLease==="string"&&e.list.claimLease?e.list.claimLease:null;
        if(resFamily&&call&&token&&(resFamily==="authority"||resLease)){
          const ep=resFamily==="shadow"?shadowEndpointForLedger:authorityEndpointForLedger;
          const body={action:"reader_terminal",id:Number(e.key)};
          if(resLease)body.lease=resLease;
          let terminal;
          try{terminal=await call(token,body,ep);}
          catch{hold(k,e,resFamily+"_terminal_lookup_failed");continue;}
          if(terminal?.confirmed===true){
            if(matches.length===1&&!store[keyOf(matches[0].id)])
              await chrome.tabs.remove(matches[0].id).catch(()=>{});
            delete store[k];await write();continue;
          }
          hold(k,e,resFamily+"_terminal_unconfirmed");continue;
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
        if(result.closed){
          await waitForManagedWindowIdle(e.window_id,{expectedLane:listLane,expectedKey:e.key,tabId:id})
            .catch(()=>null);
          continue;
        }
        hold(k,e,result.reason);continue;
      }
      // A lost finish response leaves cleanup on hold. Only the server can prove
      // this read has since reached a terminal state; legacy rows may lack the
      // lease, so the authority probe falls back to the job id and accepts only
      // an already-terminal state without a lease.
      const listFamily=e.list?.family==="shadow"?"shadow":(e.list?.family==="authority"||e.list?.family==null)?"authority":null;
      const listLease=typeof e.list?.claimLease==="string"&&e.list.claimLease?e.list.claimLease:null;
      const authorityRecoverable=listFamily==="authority"&&e.list?.issued&&
        (e.retention==="in_progress"||e.reason==="list_capture_unrecorded"||e.list.cleanup==null||e.list.cleanup==="hold");
      const shadowRecoverable=listFamily==="shadow"&&e.list?.issued&&listLease&&e.reason==="list_capture_unrecorded";
      if((authorityRecoverable||shadowRecoverable)&&call&&token){
        const ep=listFamily==="shadow"?shadowEndpointForLedger:authorityEndpointForLedger;
        const body={action:"reader_terminal",id:Number(e.key)};
        if(listLease)body.lease=listLease;
        let terminal;
        try{terminal=await call(token,body,ep);}
        catch{hold(k,e,listFamily+"_terminal_lookup_failed");continue;}
        if(terminal?.confirmed!==true){hold(k,e,listFamily+"_terminal_unconfirmed");continue;}
        const result=listFamily==="shadow"
          ? await closeReceivedList(id,e.key,e)
          : await finishAuto(id,{expectedLane:listLane,expectedKey:e.key,windowId:e.window_id,
              urls:[e.list.marker,e.list.target],reason:"server_terminal_confirmed"}).catch(()=>({closed:false,reason:"close_failed"}));
        if(result.closed){
          await waitForManagedWindowIdle(e.window_id,{expectedLane:listLane,expectedKey:e.key,tabId:id}).catch(()=>null);
          continue;
        }
        hold(k,e,result.reason);continue;
      }
      const discard=e.list?.cleanup==="eligible"||exclusiveLocal;
      if(discard&&e.document_id){
        const result=await closeOwned(id,closeOptions(e));
        if(result.closed){
          if(e.list?.issued===false)
            await waitForManagedWindowIdle(e.window_id,{expectedLane:listLane,expectedKey:e.key,tabId:id})
              .catch(()=>null);
          continue;
        }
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
    finishAuto,settleListBeforeClaim,closeReceivedList,open, use, release, retain, annotate, verifyMine, verifyArticleLayout, unregister, closeOwned, reusable,
    reserveTemporary,attachTemporary,abandonTemporary,beginTemporaryNavigation,settleTemporary,adoptExclusiveNavigation,markCleanupPending,
    cleanupTemporary,recoverTemporary,noteSelfActivation,waitForManagedWindowIdle,
    audit, sweep, sweepEvidenceOrphans, sweepZombieInProgress, sweepOrphanedTabs, terminalRead,closeTerminal,settleTerminal,recoverTerminal,
    growthEntries,reserveGrowth,attachGrowth,forgetGrowthReservation,issueGrowth,observeGrowth};
})();
