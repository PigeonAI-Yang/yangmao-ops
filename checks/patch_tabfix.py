path = r"target/legacy-readback-tabfix-20261130/article-transport.js"
src = open(path, encoding="utf-8").read()

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count}: {old[:100]!r}"
    src = src.replace(old, new)

# 1. 首读归属:新建窗口的首个标签,Chrome 首读可能是空 url 或 pendingUrl
#    指向 about:blank(已被名单/短帖已验先例证实的瞬态),url 甚至可短暂
#    呈现 chrome 内部新标签页——这些都不是外来内容。归属的安全认定依据是
#    「本动作刚刚创建的无焦点窗口里的唯一非隐身标签」这一结构性事实,
#    而不是首读那一刻的 url 文本。窗口不存在多标签或已提交外来地址时,
#    归属不可认定,原样中止并回收本单自产窗口(见 finally)。
swap("""        const win=await chrome.windows.create({type:"normal",url:"about:blank",focused:false,incognito:false});
        if(win?.incognito||!Number.isSafeInteger(win?.id))throw Error("legacy_readback_window_unconfirmed");
        windowId=win.id;
        const tabs=await chrome.tabs.query({windowId});
        const tab=tabs.length===1?tabs[0]:null;
        if(!tab||!Number.isSafeInteger(tab.id)||tab.incognito||tab.url!=="about:blank"||
           (tab.pendingUrl&&tab.pendingUrl!=="about:blank"))throw Error("legacy_readback_tab_unconfirmed");
        tabId=tab.id;""",
"""        const win=await chrome.windows.create({type:"normal",url:"about:blank",focused:false,incognito:false});
        if(win?.incognito||!Number.isSafeInteger(win?.id))throw Error("legacy_readback_window_unconfirmed");
        windowId=win.id;
        // 首个标签的归属认定:Chrome 首读常有瞬态——url 为空串、pendingUrl
        // 仍指向 about:blank,或短暂呈现 chrome 内部新标签页。这些都不是
        // 外来导航(窗口刚建、无焦点,人来不及操作);真正不能接管的只有
        // 多标签共存与已提交的外来地址。归属依据是结构性事实(本动作自产
        // 窗口里的唯一非隐身标签),不是首读那一刻的 url 文本。名单与短帖
        // 已验通道同一判定。瞬态给有界等待;不能认定的形状中止,本单自产
        // 未使用窗口在 finally 里回收。
        const virgin=page=>{
          if(!page||page.incognito||!Number.isSafeInteger(page.id))return false;
          const url=page.url||"",pending=page.pendingUrl||"";
          if(url===""||url==="about:blank")return pending===""||pending==="about:blank";
          if(url.startsWith("chrome://newtab"))return !pending||pending.startsWith("chrome://newtab");
          return false;
        };
        let tab=null,lastShape=null;
        for(let round=0;round<12;round++) {
          const tabs=await chrome.tabs.query({windowId}).catch(()=>[]);
          if(tabs.length===1&&virgin(tabs[0])){tab=tabs[0];break;}
          lastShape={count:tabs.length,url:tabs[0]?.url??null,pending:tabs[0]?.pendingUrl??null};
          if(tabs.length>1)break;
          await waiting(200);
        }
        if(!tab)throw Error("legacy_readback_tab_unconfirmed:"+
          JSON.stringify(lastShape||{count:0,url:null,pending:null}).slice(0,110));
        tabId=tab.id;""")

# 2. 回收:本单自产窗口从未抵达编辑器(documentId 为空)且没有访问停点时,
#    它是未使用的自产物——关掉而不是留垃圾。归属核验只认同一 virgin 瞬态
#    或台账登记(若已开始 tracking):有人动过的窗口宁可留下,不误关。
#    已抵达编辑器的失败保持原 evidence 语义(台账 retain),不变。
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
"""        // 回收次序:先释放台账引用。抵达过编辑器的失败保留原 evidence
        // 语义(retain,供对账);从未抵达编辑器的窗口是本单自产未使用物,
        // 归属可证时直接关掉,不积存垃圾窗口。
        if(tracking){
          try{
            await ledger.release(tabId);
            if(belongs(await ledger.verifyMine(tabId))){
              if(result.bound&&!stop?.reason&&documentId){
                const closed=await ledger.closeOwned(tabId);
                if(!closed?.closed&&belongs(await ledger.verifyMine(tabId)))
                  await ledger.retain(tabId,closed?.reason||"legacy_readback_close_unconfirmed");
              }else if(!documentId&&!stop?.reason){
                const closed=await ledger.closeOwned(tabId,{closeWindowIfSole:true});
                if(!closed?.closed&&belongs(await ledger.verifyMine(tabId)))
                  await ledger.retain(tabId,closed?.reason||"legacy_readback_close_unconfirmed");
              }else await ledger.retain(tabId,result.stop||result.reason||"legacy_readback_unconfirmed");
            }
          }catch{}
        }
        // 登记前就失败的窗口(归属认定中止、台账未开):仍按同一 virgin
        // 瞬态核归属——唯一标签且仍是空白/内部新标签页才可证它没被任何
        // 人用过,此时关窗回收;有任何使用痕迹或归属不明原样留下。
        if(!tracking&&windowId!==null&&!stop?.reason){
          try{
            const current=await chrome.windows.get(windowId,{populate:true}).catch(()=>null);
            const only=current?.tabs?.length===1?current.tabs[0]:null;
            if(current&&!current.incognito&&only&&virgin(only))
              await chrome.windows.remove(windowId).catch(()=>{});
          }catch{}
        }""")

open(path, "w", encoding="utf-8", newline="\n").write(src)
print("patched")
