# 重做修复:现役文件 + 过渡页方案(CTO 第二轮口径)
import shutil, os
path = r"target/legacy-readback-tabfix-20261130/article-transport.js"
# 从现役重新取(撤销我上一轮的 virgin 方案)
shutil.copy2("browser-extension/article-transport.js", path)
src = open(path, encoding="utf-8").read()

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count}: {old[:100]!r}"
    src = src.replace(old, new)

# 1. 创建窗口直接用获准过渡页(与名单已验通道同一页面,在扩展 host 权限内,
#    url/pendingUrl 全程可见——不可见即非本页,不存在空白臆断)
swap("""        const win=await chrome.windows.create({type:"normal",url:"about:blank",focused:false,incognito:false});
        if(win?.incognito||!Number.isSafeInteger(win?.id))throw Error("legacy_readback_window_unconfirmed");
        windowId=win.id;
        const tabs=await chrome.tabs.query({windowId});
        const tab=tabs.length===1?tabs[0]:null;
        if(!tab||!Number.isSafeInteger(tab.id)||tab.incognito||tab.url!=="about:blank"||
           (tab.pendingUrl&&tab.pendingUrl!=="about:blank"))throw Error("legacy_readback_tab_unconfirmed");
        tabId=tab.id;
        await ledger.open(tabId,{lane:"x-article",key:packet.operation,url:"about:blank",windowId,
          retention:"in_progress"});
        await ledger.use(tabId);
        tracking=true;
        stops.set(tabId,null);
        await check();""",
"""        // 获准过渡页:与名单已验通道同一本机页面,在扩展 host 权限内,
        // url 全程可见——不可见即非本页,绝不用 url undefined 当空白证据。
        const waitingPage="http://127.0.0.1:8774/browser-extension";
        const win=await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});
        if(win?.incognito||!Number.isSafeInteger(win?.id))throw Error("legacy_readback_window_unconfirmed");
        windowId=win.id;
        // 原页身份认定:等唯一原标签在精确地址 complete,并注入同一文档核到
        // 该地址与 documentId。在此之前本标签什么都不是——不导航、不登记、
        // 不关窗。多标签共存或超时不能证明归属时,中止并保持窗口原状。
        let tab=null,pageDocument=null,lastShape=null;
        for(let round=0;round<24;round++) {
          const tabs=await chrome.tabs.query({windowId}).catch(()=>[]);
          if(tabs.length>1){lastShape={count:tabs.length,url:tabs[0]?.url??null};break;}
          const only=tabs[0];
          if(only&&!only.incognito&&Number.isSafeInteger(only.id)&&
             only.url===waitingPage&&only.status==="complete"&&!only.pendingUrl){
            const [probe]=await chrome.scripting.executeScript({target:{tabId:only.id,frameIds:[0]},
              func:()=>location.href}).catch(()=>[null]);
            if(probe?.frameId===0&&typeof probe.documentId==="string"&&probe.result===waitingPage){
              tab=only;pageDocument=probe.documentId;break;
            }
          }
          lastShape={count:tabs.length,url:only?.url??null,status:only?.status??null};
          await waiting(250);
        }
        if(!tab)throw Error("legacy_readback_tab_unconfirmed:"+
          JSON.stringify(lastShape||{count:0,url:null,status:null}).slice(0,110));
        tabId=tab.id;
        await ledger.open(tabId,{lane:"x-article",key:packet.operation,url:waitingPage,windowId,
          retention:"in_progress"});
        await ledger.use(tabId);
        tracking=true;
        stops.set(tabId,null);
        await check();""")

# 2. 导航前的归属核验:原校验用 entry.url==="about:blank" 起步,现在登记的是
#    过渡页地址;verifyMine 语义不变(台账记什么就核什么),无需改 belongs。
#    但检查 before.tab.pendingUrl 保留。

# 3. 回收语义修正:只在可证明原页身份时才收本标签——即「唯一标签的 url 仍是
#    精确过渡页地址(或正在提交它)」。url 不可见/已离开过渡页/多标签时,
#    归属不可证,原样保留,绝不因窗口刚创建或 url undefined 就关窗。
swap("""        if(tracking){
          try{
            await ledger.release(tabId);
            if(belongs(await ledger.verifyMine(tabId))){
              if(result.bound&&!stop?.reason&&documentId){
                const closed=await ledger.closeOwned(tabId);
                if(!closed?.closed&&belongs(await ledger.verifyMine(tabId)))
                  await ledger.retain(tabId,closed?.reason||"legacy_readback_close_unconfirmed");
              }else await ledger.retain(tabId,result.stop||result.reason||"legacy_readback_unconfirmed");
            }
          }catch{}
        }""",
"""        if(tracking){
          try{
            await ledger.release(tabId);
            if(belongs(await ledger.verifyMine(tabId))){
              if(result.bound&&!stop?.reason&&documentId){
                const closed=await ledger.closeOwned(tabId);
                if(!closed?.closed&&belongs(await ledger.verifyMine(tabId)))
                  await ledger.retain(tabId,closed?.reason||"legacy_readback_close_unconfirmed");
              }else await ledger.retain(tabId,result.stop||result.reason||"legacy_readback_unconfirmed");
            }
          }catch{}
        }
        // 登记前失败的窗口:只有「唯一标签仍精确停在过渡页地址(或正在提交它)」
        // 才证明它还是本单未使用的自产物,此时收窗;url 不可见、已离开过渡页、
        // 多标签或任何归属不明,原样保留——不可见不是空白证据,不能凭窗口刚
        // 创建就关窗或覆盖导航。
        if(!tracking&&windowId!==null){
          try{
            const current=await chrome.windows.get(windowId,{populate:true}).catch(()=>null);
            const only=current?.tabs?.length===1?current.tabs[0]:null;
            const stillOwn=only&&!only.incognito&&Number.isSafeInteger(only.id)&&
              (only.url===waitingPage||only.pendingUrl===waitingPage||
               (only.url===""&&(!only.pendingUrl||only.pendingUrl===waitingPage)));
            if(current&&!current.incognito&&stillOwn)
              await chrome.windows.remove(windowId).catch(()=>{});
          }catch{}
        }""")

open(path, "w", encoding="utf-8", newline="\n").write(src)
print("re-patched with waiting-page design")
