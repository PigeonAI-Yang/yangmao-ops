import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\tab-ledger.js'
t=io.open(p,encoding='utf-8').read()
old='  // 解除登记:漂移交还、人工处置或已关闭。不动浏览器里的任何东西。'
new='''  // 补充归属信息:标签导航到业务最终地址后更新登记的 URL/文档,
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

  // 解除登记:漂移交还、人工处置或已关闭。不动浏览器里的任何东西。'''
assert t.count(old)==1
t=t.replace(old,new)
t=t.replace('globalThis.YangmaoTabLedger = {open, release, retain, verifyMine, unregister, closeOwned, reusable, audit, dispose, sweep};',
            'globalThis.YangmaoTabLedger = {open, release, retain, annotate, verifyMine, unregister, closeOwned, reusable, audit, dispose, sweep};')
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('annotate added')
