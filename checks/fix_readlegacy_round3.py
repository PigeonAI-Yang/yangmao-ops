import io, sys

path = "target/legacy-readback-tabfix-20261130/article-transport.js"
src = io.open(path, encoding="utf-8").read()

edits = []

# 1) hoist waitingPage to function scope (before try), drop inner const
old_inner = """        const waitingPage="http://127.0.0.1:8774/browser-extension";
        const win=await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});"""
new_inner = """        const win=await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});"""
edits.append((old_inner, new_inner, "drop inner waitingPage const"))

old_hoist = """      let tabId=null,windowId=null,documentId=null,tracking=false;
      let result={status:"not_completed",reason:"legacy_readback_not_started"};"""
new_hoist = """      // 获准过渡页提升到函数级:finally 的孤儿回收也要用它——在 try 内声明
      // 会让 finally 读它时 ReferenceError 并被 catch 吞掉,回收静默失效。
      const waitingPage="http://127.0.0.1:8774/browser-extension";
      let tabId=null,windowId=null,documentId=null,tracking=false;
      let result={status:"not_completed",reason:"legacy_readback_not_started"};"""
edits.append((old_hoist, new_hoist, "hoist waitingPage to function scope"))

# 2) bind pageDocument into ledger.open and the pre-navigation ownership check
old_open = """        await ledger.open(tabId,{lane:"x-article",key:packet.operation,url:waitingPage,windowId,
          retention:"in_progress"});"""
new_open = """        await ledger.open(tabId,{lane:"x-article",key:packet.operation,url:waitingPage,windowId,
          documentId:pageDocument,retention:"in_progress"});"""
edits.append((old_open, new_open, "ledger.open carries pageDocument"))

old_before = """        const before=await ledger.verifyMine(tabId);
        if(!belongs(before)||before.tab.pendingUrl||stops.get(tabId)?.reason)
          throw Error("legacy_readback_tab_changed");"""
new_before = """        const before=await ledger.verifyMine(tabId);
        if(!belongs(before)||before.entry.document_id!==pageDocument||before.tab.pendingUrl||
           stops.get(tabId)?.reason)
          throw Error("legacy_readback_tab_changed");"""
edits.append((old_before, new_before, "pre-navigation check binds pageDocument"))

# 3) reclaim: probe-verified same tab & same local document, remove ONLY the tab
old_reclaim = """        // 登记前失败的窗口:只有「唯一标签仍精确停在过渡页地址(或正在提交它)」
        // 才证明它还是本单未使用的自产物,此时收窗;url 不可见、已离开过渡页、
        // 多标签或任何归属不明,原样保留——不可见不是空白证据,不能凭窗口刚
        // 创建就关窗或覆盖导航。
        if(!tracking&&windowId!==null){
          try{
            const current=await chrome.windows.get(windowId,{populate:true}).catch(()=>null);
            const only=current?.tabs?.length===1?current.tabs[0]:null;
            // 过渡页在 host 权限内,url 全程可见:url 为空/undefined 说明
            // 页面从未提交成功或不可见,两者都不是「仍是本单原页」的证据,
            // 不给豁免。可证身份只有精确地址本身(committed 或 pending)。
            const stillOwn=only&&!only.incognito&&Number.isSafeInteger(only.id)&&
              (only.url===waitingPage||only.pendingUrl===waitingPage);
            if(current&&!current.incognito&&stillOwn)
              await chrome.windows.remove(windowId).catch(()=>{});
          }catch{}
        }"""
new_reclaim = """        // 登记前失败的窗口:只有「唯一标签精确停在过渡页、已加载完成、且注入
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
        }"""
edits.append((old_reclaim, new_reclaim, "reclaim: probe-verified tab-only removal"))

for old, new, label in edits:
    count = src.count(old)
    if count != 1:
        print("ANCHOR FAIL [%s]: count=%d" % (label, count))
        sys.exit(1)
    src = src.replace(old, new, 1)
    print("ok:", label)

io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("written", len(src), "chars")
