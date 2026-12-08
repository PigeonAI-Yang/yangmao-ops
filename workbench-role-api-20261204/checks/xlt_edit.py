import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\x-list-transport.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# create() receives ledger
rep('  function create({engine, pairingToken, stops, inspect, waiting, reloading}) {',
    '  function create({engine, pairingToken, stops, inspect, waiting, reloading, tabLedger}) {','L1')

# windowId restored + registration at open
rep('''      let tabId = null;
      let documentId = null;
      let proven = false;
      let finish;''',
'''      let tabId = null;
      let windowId = null;
      let documentId = null;
      let proven = false;
      let finish;''','L2')

rep('''        const win = await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});
        if (win.incognito || !Number.isSafeInteger(win.id)) throw new Error("normal_chrome_window_unavailable");
        const [tab,...other] = await chrome.tabs.query({windowId:win.id});
        if (other.length || !tab?.active || tab.incognito || !Number.isSafeInteger(tab.id)) {
          throw new Error("list_intake_tab_unavailable");
        }
        tabId = tab.id;
        stops.set(tabId, null);''',
'''        const win = await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});
        if (win.incognito || !Number.isSafeInteger(win.id)) throw new Error("normal_chrome_window_unavailable");
        windowId = win.id;
        const [tab,...other] = await chrome.tabs.query({windowId:win.id});
        if (other.length || !tab?.active || tab.incognito || !Number.isSafeInteger(tab.id)) {
          throw new Error("list_intake_tab_unavailable");
        }
        tabId = tab.id;
        stops.set(tabId, null);
        if (tabLedger) await tabLedger.open(tabId,{lane:"x-list",key:job.id,url:packet.list_url,
          windowId,retention:"in_progress"}).catch(()=>{});''','L3')

# settlement-conditioned finish close — validated 0.3.24.4 logic verbatim + ledger bookkeeping
rep('''      try {
        const result = await call(token,{action:"finish",id:job.id,lease,...finish});
        if (result.ok && finish.capture?.boundary?.complete && tabId !== null && documentId) {
          const current = await chrome.tabs.get(tabId).catch(() => null);
          const ownWindow = current ? await chrome.windows.get(current.windowId).catch(() => null) : null;
          if (ownWindow && !ownWindow.focused && current.url === packet.list_url && !current.pendingUrl) {
            const present = await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
              func:url=>location.href === url,args:[packet.list_url]}).catch(() => []);
            if (present[0]?.result === true) await chrome.tabs.remove(tabId).catch(() => {});
          }
        }
      } finally {
        if (tabId !== null) stops.delete(tabId);
      }''',
'''      let settledClose = false;
      try {
        const result = await call(token,{action:"finish",id:job.id,lease,...finish});
        // 结案关闭(0.3.24.4 已验证原件的判定,逐字沿用):回执被服务端真实
        // 记账(非幂等重放)、有文件与原件 SHA、停点范围不是账号级、不是
        // 访问停点——四者齐备才关闭采集标签;否则按保留路径留证。
        const settled=result.ok===true&&!result.idempotent&&result.receipt;
        if(settled&&finish.outcome==="capture"&&typeof settled.file==="string"&&
           /^[a-f0-9]{64}$/.test(settled.source_sha256)&&settled.stop_scope!=="account"&&
           !accessReasons.has(settled.stop)){
          settledClose=await closeFinishedWorkTab(tabId,windowId,documentId,packet.list_url);
          if(settledClose&&tabLedger)await tabLedger.unregister(tabId).catch(()=>{});
        }
      } finally {
        if (tabId !== null) {
          stops.delete(tabId);
          if(tabLedger){
            if(!settledClose){
              try{
                const current=await chrome.tabs.get(tabId);
                if(current&&typeof current.url==="string"&&current.url.startsWith("https://x.com/")&&!current.pendingUrl)
                  await tabLedger.annotate(tabId,{url:current.url,window_id:current.windowId}).catch(()=>{});
              }catch{}
              const outcome=finish?.outcome||"interrupted";
              await tabLedger.retain(tabId,`list_${outcome}`).catch(()=>{});
            }
            await tabLedger.release(tabId).catch(()=>{});
          }
        }
      }''','L4')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('x-list-transport edits ok:',[x[2] for x in edits])
