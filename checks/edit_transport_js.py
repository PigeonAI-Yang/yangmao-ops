import sys
base=r'J:\PigeonYang\yangmao-ops\target\article-resume-20261201\extension'

# ---------- article-transport.js ----------
p=base+r'\article-transport.js'
src=open(p,encoding='utf-8').read()
orig=src
def rep(old,new,tag):
    global src
    n=src.count(old)
    assert n==1,f'{tag}: expected 1, got {n}'
    src=src.replace(old,new)
    print('ok:',tag)

# 1. shared proven-window bootstrap, inserted before readLegacy
rep('''    async function readLegacy(token, job) {''','''    /* 已验窗口引导:以获准过渡页开窗,等唯一标签在该精确地址加载完成,
     * 注入同一文档核到地址与 documentId——在此之前不导航、不登记、不关窗。
     * 多标签共存或超时不能证明归属时中止并保持窗口原状:url 不可见不是
     * 空白证据,也不关整窗。与名单/只读回读已验通道同一形状。 */
    async function openProvenWindow(tag) {
      const win=await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});
      if(win?.incognito||!Number.isSafeInteger(win?.id))throw Error(tag+"_window_unconfirmed");
      const windowId=win.id;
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
      if(!tab)throw Error(tag+"_tab_unconfirmed:"+
        JSON.stringify(lastShape||{count:0,url:null,status:null}).slice(0,110));
      return {windowId,tab,documentId:pageDocument};
    }

    async function readLegacy(token, job) {''','helper-insert')

# 2. waitingPage hoisted to create() scope (it is declared inside readLegacy today)
rep('''      // 获准过渡页提升到函数级:finally 的孤儿回收也要用它——在 try 内声明
      // 会让 finally 读它时 ReferenceError 并被 catch 吞掉,回收静默失效。
      const waitingPage="http://127.0.0.1:8774/browser-extension";
      let tabId=null,windowId=null,documentId=null,tracking=false;''','''      let tabId=null,windowId=null,documentId=null,tracking=false;''','wp-remove-inner')
rep('''  function create({engine, version, pairingToken, stops, waiting, reloading}) {
    let busy = false;
''','''    function create({engine, version, pairingToken, stops, waiting, reloading}) {
      let busy = false;
      // 获准过渡页提升到 create 级:readLegacy 的孤儿回收与 openProvenWindow
      // 共用同一精确地址——在 try 内声明会让 finally 读它时 ReferenceError
      // 并被 catch 吞掉,回收静默失效。
      const waitingPage="http://127.0.0.1:8774/browser-extension";
''','wp-hoist')

# 3. readLegacy uses shared bootstrap
rep('''        // 获准过渡页:与名单已验通道同一本机页面,在扩展 host 权限内,
        // url 全程可见——不可见即非本页,绝不用 url undefined 当空白证据。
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
        tabId=tab.id;''','''        const opened=await openProvenWindow("legacy_readback");
        windowId=opened.windowId;
        const pageDocument=opened.documentId;
        tabId=opened.tab.id;''','readlegacy-bootstrap')

# 4. runJob bootstrap convergence
rep('''        } else {
          const created = await chrome.windows.create({type:"normal", url:"about:blank", focused:false, incognito:false});
          if (!created || created.incognito || !Number.isSafeInteger(created.id)) throw new Error("normal_chrome_window_unavailable");
          win = created;
          ownsWindow = true;
          const [tab, ...other] = await chrome.tabs.query({windowId:win.id});
          if (other.length || !tab?.active || tab.incognito || !Number.isSafeInteger(tab.id)) {
            throw new Error("article_transport_tab_unavailable");
          }
          tabId = tab.id;
        }''','''        } else {
          // 与只读回读同一已验引导:本机过渡页先完成、同一文档核到精确地址,
          // 再导航目标。导航竞争或空文档接管在这一步统一排除;引导失败时
          // 窗口保持原状,不用 url 不可见当空白证据,也不关整窗。
          const opened = await openProvenWindow("article_transport");
          win = {id:opened.windowId};
          ownsWindow = true;
          tabId = opened.tab.id;
        }''','runjob-bootstrap')

# 5. create_draft pre-navigation to home
rep('''        if (creation || action === "observe_public") {
          // observe_public 由模块自己 navigate,不需要预导航。
        } else {
          const startUrl = action === "reopen_draft" ? packet.editor + "/preview" : packet.editor;
          await navigate(tabId, startUrl);''','''        if (reconciling || action === "observe_public") {
          // observe_public 与 reconcile_create 由模块自己处理导航与连续性。
        } else {
          // create_draft 在此落到主页:引导改为本机过渡页后由适配层一次
          // 导航到位,模块看到主页即跳过自身导航,路径与原先一致。
          const startUrl = creating ? home : action === "reopen_draft" ? packet.editor + "/preview" : packet.editor;
          await navigate(tabId, startUrl);''','create-prenav')

# 6. reports echo attempt + next declares attempt_echo
rep('''        try{await call(token,{action:"report",operation:packet.operation,run_action:action,task,result});}catch{}''','''        try{await call(token,{action:"report",operation:packet.operation,run_action:action,task,attempt:job.attempt,result});}catch{}''','readlegacy-report')
rep('''      try {
        await call(token, {action:"report", operation:packet.operation, run_action:action, task, result});
      } catch {}''','''      try {
        await call(token, {action:"report", operation:packet.operation, run_action:action, task, attempt:job.attempt, result});
      } catch {}''','runjob-report')
rep('''        const next = await call(token, {action:"next",engine:"chrome",version,capability:"article-transport-v1",legacy_readback:true});''','''        const next = await call(token, {action:"next",engine:"chrome",version,capability:"article-transport-v1",legacy_readback:true,attempt_echo:true});''','next-attempt-echo')

assert src!=orig
open(p,'w',encoding='utf-8',newline='\n').write(src)
print('article-transport.js written, len',len(src))
