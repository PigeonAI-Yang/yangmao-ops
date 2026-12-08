import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# annotate final position before retain so reconcile dedupe can match the original post URL
rep('''      if(tabLedger){
        const settled=outcomeState==="confirmed";
        if(!settled){
          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          await tabLedger.retain(tab.id,reason).catch(()=>{});
        }
        await tabLedger.release(tab.id).catch(()=>{});
      }''',
'''      if(tabLedger){
        const settled=outcomeState==="confirmed";
        if(!settled){
          // 保留前先登记最终停留位置:对账复用按原帖永久链匹配,
          // 没有这步注释,台账只有打开时的空地址,同单复用永远落空。
          try{
            const current=await chrome.tabs.get(tab.id);
            if(current&&typeof current.url==="string"&&current.url.startsWith("https://x.com/")&&!current.pendingUrl)
              await tabLedger.annotate(tab.id,{url:current.url,window_id:current.windowId}).catch(()=>{});
          }catch{}
          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          await tabLedger.retain(tab.id,reason).catch(()=>{});
        }
        await tabLedger.release(tab.id).catch(()=>{});
      }''','T9')

# workbench-facing audit/dispose entry — same sender validation pattern as other bridge messages
rep('''chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(message?.type==="growth-chrome"&&sender.frameId===0&&!sender.tab?.incognito&&''',
'''chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  // 业务标签台账的工作台入口:只读审计返回逐条归属核验结果与保留理由;
  // 人工处置 close 走归属核验关闭(自动带上空窗),release 解除登记
  // 交还用户。两者都不重载扩展、不碰在办任务。
  if(message?.type==="tab-ledger"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\\/\\/127\\.0\\.0\\.1:8774\\/(?:[?#][\\s\\S]*)?$/.test(sender.url)&&tabLedger){
    if(message.op==="audit"){
      tabLedger.audit().then(respond,error=>respond({error:error.message}));
      return true;
    }
    if(message.op==="sweep"){
      tabLedger.sweep().then(respond,error=>respond({error:error.message}));
      return true;
    }
    if(message.op==="dispose"&&Number.isSafeInteger(message.tab_id)&&["close","release"].includes(message.action)){
      tabLedger.dispose(message.tab_id,message.action).then(respond,error=>respond({error:error.message}));
      return true;
    }
    respond({error:"未知的台账操作"});
    return;
  }
  if(message?.type==="growth-chrome"&&sender.frameId===0&&!sender.tab?.incognito&&''','T10')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('ok:',[x[2] for x in edits])
