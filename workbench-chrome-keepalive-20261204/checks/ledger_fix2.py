import io
# Step 1: ledger — closeOwned unregisters drifted entries (no claim remains), keeps transient states
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\tab-ledger.js'
t=io.open(p,encoding='utf-8').read()
old='''    const check = await verifyMine(tabId);
    if (!check.mine) {
      if (check.reason === "tab_gone") await unregister(tabId);
      return {closed:false, reason:check.reason};
    }'''
new='''    const check = await verifyMine(tabId);
    if (!check.mine) {
      // 归属已灭失的(消失/漂移/换文档/换窗口/变隐身)解除登记——我们
      // 对它没有任何剩余主张,留着登记只会污染审计。在途导航是瞬态,
      // 保留登记等审计复核。
      if (["tab_gone","url_drifted","document_changed","document_unreachable","window_changed","incognito"].includes(check.reason)) {
        await unregister(tabId);
      }
      return {closed:false, reason:check.reason};
    }'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('ledger closeOwned drift handling fixed')
