import io
# ledger: retain accepts retention class
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\tab-ledger.js'
t=io.open(p,encoding='utf-8').read()
old='''  async function retain(tabId, reason) {
    const store = await read();
    const entry = store[keyOf(tabId)];
    if (!entry) return;
    entry.retention = "evidence";'''
new='''  async function retain(tabId, reason, retention = "evidence") {
    const store = await read();
    const entry = store[keyOf(tabId)];
    if (!entry) return;
    entry.retention = retention;'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)

# background: prepared prefills are continuations, not evidence
p2=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js'
t=io.open(p2,encoding='utf-8').read()
old2='''          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          await tabLedger.retain(tab.id,reason).catch(()=>{});'''
new2='''          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          // 预填单的标签是留给用户续用的草稿页,不是失败现场——归类
          // continuation 让审计一眼区分,处置时也知道它不该随手关掉。
          const cls=outcomeState==="prepared"?"continuation":"evidence";
          await tabLedger.retain(tab.id,reason,cls).catch(()=>{});'''
assert t.count(old2)==1
t=t.replace(old2,new2)
io.open(p2,'w',encoding='utf-8',newline='').write(t)

# manifest version bump for candidate distinguishability
p3=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\manifest.json'
t=io.open(p3,encoding='utf-8').read()
old3='"version": "0.3.29"'
new3='"version": "0.3.29.1"'
assert t.count(old3)==1
t=t.replace(old3,new3)
io.open(p3,'w',encoding='utf-8',newline='').write(t)
print('patched: retention classes + manifest 0.3.29.1')
