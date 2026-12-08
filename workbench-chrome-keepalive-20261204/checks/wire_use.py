import io
# caller wiring: use() after registration
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js'
t=io.open(p,encoding='utf-8').read()
old='''      if(tabLedger)await tabLedger.open(tab.id,{lane:"short",key:job.id,url:null,
        windowId:tab.windowId,retention:"in_progress"}).catch(()=>{});
    }'''
new='''      if(tabLedger){
        await tabLedger.open(tab.id,{lane:"short",key:job.id,url:null,
          windowId:tab.windowId,retention:"in_progress"}).catch(()=>{});
        await tabLedger.use(tab.id).catch(()=>{});
      }
    }'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)

p2=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\x-list-transport.js'
t=io.open(p2,encoding='utf-8').read()
old2='''        if (tabLedger) await tabLedger.open(tabId,{lane:"x-list",key:job.id,url:packet.list_url,
          windowId,retention:"in_progress"}).catch(()=>{});'''
new2='''        if (tabLedger) {
          await tabLedger.open(tabId,{lane:"x-list",key:job.id,url:packet.list_url,
            windowId,retention:"in_progress"}).catch(()=>{});
          await tabLedger.use(tabId).catch(()=>{});
        }'''
assert t.count(old2)==1
t=t.replace(old2,new2)
io.open(p2,'w',encoding='utf-8',newline='').write(t)

# harness: fix test 4 to explicit use()
p3=r'J:\PigeonYang\yangmao-ops\checks\tab-ledger-check.cjs'
t=io.open(p3,encoding='utf-8').read()
old3='''  await L.open(14, { lane: "short", key: 5, url: "https://x.com/a/status/1", windowId: 1 });
  await L.open(14, { lane: "short", key: 5, url: "https://x.com/a/status/1", windowId: 1 });
  await L.release(14);'''
new3='''  await L.open(14, { lane: "short", key: 5, url: "https://x.com/a/status/1", windowId: 1 });
  await L.use(14);
  await L.use(14);
  await L.release(14);'''
assert t.count(old3)==1
t=t.replace(old3,new3)
io.open(p3,'w',encoding='utf-8',newline='').write(t)
print('wiring + harness fixed')
