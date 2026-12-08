import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\tab-ledger.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# refs separate from registration: use()/release() explicit, open() registers or re-registers without clobbering
rep('''  // 登记一个业务标签。lane 是业务线名,key 是业务单标识（用于同单复用
  // 判定,不要求全局唯一格式）,url 是登记时本标签应当停留的地址,
  // retention 是 in_progress / evidence / continuation 之一。
  async function open(tabId, {lane, key, url, windowId, documentId, retention, reason}) {
    if (!Number.isSafeInteger(tabId)) return;
    const store = await read();
    refs.set(keyOf(tabId), (refs.get(keyOf(tabId)) || 0) + 1);
    store[keyOf(tabId)] = {
      lane, key: String(key ?? ""), url, window_id: windowId ?? null,
      document_id: documentId || null, opened_at: new Date().toISOString(),
      retention: retention || "in_progress", reason: reason || null,
      last_seen_at: new Date().toISOString(),
    };
    await write();
  }

  // 结束一个在办引用,不改 retention。返回剩余引用数。
  async function release(tabId) {
    const k = keyOf(tabId);
    const left = Math.max(0, (refs.get(k) || 1) - 1);
    if (left === 0) refs.delete(k); else refs.set(k, left);
    return left;
  }''',
'''  // 登记一个业务标签。lane 是业务线名,key 是业务单标识（用于同单复用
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
  }''','R1')

rep('globalThis.YangmaoTabLedger = {open, release, retain, annotate, verifyMine, unregister, closeOwned, reusable, audit, dispose, sweep};',
    'globalThis.YangmaoTabLedger = {open, use, release, retain, annotate, verifyMine, unregister, closeOwned, reusable, audit, dispose, sweep};','R2')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('ledger refs model fixed')
