import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

rep('importScripts("x-lists.js", "x-list-transport.js", "relationship-follow.js", "growth-visible.js", "growth-chrome.js");',
    'importScripts("x-lists.js", "x-list-transport.js", "relationship-follow.js", "growth-visible.js", "growth-chrome.js", "tab-ledger.js");\nconst tabLedger = globalThis.YangmaoTabLedger;\n// 启动清扫:只清掉标签本身已消失的登记,仍在的标签保持原保留理由,\n// worker 重启不是关闭它们的理由。\nif(tabLedger)tabLedger.sweep().catch(()=>{});','T1')

rep('''async function execute(message,workbench,pairedReadback=false){
  const browser=engine();''',
'''// 已结业务标签的关闭(0.3.24.4 已验证原件,逐字沿用):ID、窗口、
// 隐身状态、URL、在途导航、文档级位置六重一致才关闭;任何一项不符
// 返回 false,由调用方按保留路径处理,绝不碰漂移或他人引用中的标签。
async function closeFinishedWorkTab(tabId,windowId,documentId,url){
  if(!Number.isSafeInteger(tabId)||!Number.isSafeInteger(windowId)||typeof documentId!=="string"||!documentId||
     typeof url!=="string"||!url.startsWith("https://x.com/"))return false;
  try{
    const matches=tab=>tab?.id===tabId&&tab.windowId===windowId&&!tab.incognito&&tab.url===url&&!tab.pendingUrl;
    if(!matches(await chrome.tabs.get(tabId)))return false;
    const [entry]=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
      func:expected=>location.href===expected,args:[url]});
    if(entry?.documentId!==documentId||entry.result!==true||!matches(await chrome.tabs.get(tabId)))return false;
    await chrome.tabs.remove(tabId);
    return true;
  }catch{return false;}
}

async function execute(message,workbench,pairedReadback=false){
  const browser=engine();''','T2')

rep('''        if(phase==="prepare_text"&&entry?.result?.focused)return {...entry.result,documentId:entry.documentId};
        return entry?.result||{reason:"script_result_missing",phase};''',
'''        if(phase==="public"&&entry?.result?.media_verified===true)publicDocument=entry.documentId;
        if(phase==="prepare_text"&&entry?.result?.focused)return {...entry.result,documentId:entry.documentId};
        return entry?.result||{reason:"script_result_missing",phase};''','T3')

rep('''    const windowId=await pickWindow(workbench);
    const reuse=job.reuse_tab;
    if(reuse){''',
'''    const windowId=await pickWindow(workbench);
    const reuse=job.reuse_tab;
    let publicDocument=null;
    if(reuse){''','T4')

rep('''    }else{
      // Reserve an empty tab first so the initial response can be observed.
      tab=await chrome.tabs.create({windowId,url:"about:blank",active:true});
    }''',
'''    }else{
      // 同单复用:同一单(对账按单号+原帖链)已有台账登记且归属核验
      // 通过的标签,直接复用而不是再开一页——首轮网络中断留下的原帖
      // 页就是下一次对账的入口。登记漂移(用户导航走)的已被解除,
      // 这里正常新开,绝不抢用户的页面。
      let found=null;
      if(job.purpose==="reconcile"&&originalLink(message.permalink,params.account)&&tabLedger){
        found=await tabLedger.reusable("short",job.id,message.permalink).catch(()=>null);
      }
      if(found){
        tab=await chrome.tabs.get(found.tabId);
      }else{
        // Reserve an empty tab first so the initial response can be observed.
        tab=await chrome.tabs.create({windowId,url:"about:blank",active:true});
      }
      if(tabLedger)await tabLedger.open(tab.id,{lane:"short",key:job.id,url:null,
        windowId:tab.windowId,retention:"in_progress"}).catch(()=>{});
    }''','T5')

rep('''    return finish("confirmed",publicPost);''',
'''    const booked=await finish("confirmed",publicPost);
    // 结案关闭:回执被服务端真实记账(非幂等重放)才关闭;关不上或核验
    // 不符就走保留路径,台账里看得到原因,可以追踪。
    if(tabLedger&&publicDocument)await tabLedger.annotate(tab.id,{url:known,document_id:publicDocument}).catch(()=>{});
    if(booked?.id===job.id&&booked.recorded===true&&booked.state==="confirmed"){
      const closed=await closeFinishedWorkTab(tab.id,windowId,publicDocument,known);
      if(closed&&tabLedger)await tabLedger.unregister(tab.id).catch(()=>{});
    }
    return booked;''','T6')

rep('''  }finally{
    if(tab)stops.delete(tab.id);
  }
}

chrome.runtime.onMessage.addListener((message,sender,respond)=>{''',
'''  }finally{
    if(tab){
      stops.delete(tab.id);
      // 标签归属收尾:成功结案的已在上面按已验证原件关闭;其余结局——
      // 未提交、未知、停点、中断——保留原标签供核对,理由落台账,可由
      // 工作台台账审计逐条处置。归属核验不过(用户已导航走)的登记
      // 自动解除,那是用户的页面,不是我们留下的。
      if(tabLedger){
        const settled=outcomeState==="confirmed";
        if(!settled){
          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          await tabLedger.retain(tab.id,reason).catch(()=>{});
        }
        await tabLedger.release(tab.id).catch(()=>{});
      }
    }
  }
}

chrome.runtime.onMessage.addListener((message,sender,respond)=>{''','T7')

rep('''  const finish=(state,receipt)=>{
    const narrow=narrowEvidence();
    return send({action:"finish",...core,state,receipt:narrow?{...receipt,narrow_stops:narrow}:receipt});
  };''',
'''  let outcomeState=null;
  const finish=(state,receipt)=>{
    outcomeState=state;
    const narrow=narrowEvidence();
    return send({action:"finish",...core,state,receipt:narrow?{...receipt,narrow_stops:narrow}:receipt});
  };''','T8')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('background.js edits ok:',[x[2] for x in edits])
