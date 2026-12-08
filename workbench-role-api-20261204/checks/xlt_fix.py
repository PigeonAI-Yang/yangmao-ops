import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\x-list-transport.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

old='''      let settledClose = false;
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
      }'''
new='''      // 收尾判定:回执被服务端真实记账(非幂等重放)的单已确认,同单
      // 没有继续办理的必要——除账号级停点留证外一概按归属核验关闭。
      // capture 结案沿用 0.3.24.4 已验证原件的判定与关闭原语(逐字);
      // 其他已确认终态(失败、非账号级停点)走台账归属关闭,不保留。
      // 回执未确认的(记账请求失败/异常)结果未知,保留等人工,
      // 不视为可丢弃。账号级停点(登录/挑战/账号不符/主文档拒绝)是
      // 取证现场,同样保留——它们是唯一有实际后续用途的未结页。
      let settledClose = false, settled = false, captureSettled = false;
      try {
        const result = await call(token,{action:"finish",id:job.id,lease,...finish});
        settled = result && result.ok === true && !result.idempotent;
        const receipt = settled && result.receipt;
        captureSettled = settled&&finish.outcome==="capture"&&typeof receipt?.file==="string"&&
           /^[a-f0-9]{64}$/.test(receipt.source_sha256)&&receipt.stop_scope!=="account"&&
           !accessReasons.has(receipt.stop);
        if(captureSettled){
          settledClose=await closeFinishedWorkTab(tabId,windowId,documentId,packet.list_url);
          if(settledClose&&tabLedger)await tabLedger.unregister(tabId).catch(()=>{});
        }
      } finally {
        if (tabId !== null) {
          stops.delete(tabId);
          if(tabLedger){
            await tabLedger.release(tabId).catch(()=>{});
            if(!settledClose){
              const outcome=finish?.outcome||"interrupted";
              const isAccountStop=finish?.outcome==="stop"&&["x_login_required","x_captcha_required","x_account_mismatch","x_access_stop"].includes(finish?.reason);
              if(settled&&!isAccountStop){
                // 已确认且无继续用途:按归属核验关闭。归属地址只用
                // 打开时登记的业务地址(packet.list_url),采集全程的
                // 文档级检查以它为基准;绝不拿标签当前任意位置覆盖
                // 归属——操作者导航走的页面核验不过,解除登记交还。
                const closed=await tabLedger.closeOwned(tabId,{closeWindowIfSole:true}).catch(()=>null);
                if(!closed?.closed)await tabLedger.retain(tabId,`list_${outcome}_close_failed`).catch(()=>{});
              }else{
                const cls=isAccountStop?"evidence":"evidence";
                const reason=settled?`list_${outcome}`:`list_${outcome}_unrecorded`;
                await tabLedger.retain(tabId,reason,cls).catch(()=>{});
              }
            }
          }
        }
      }'''
rep(old,new,'X1')
for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('x-list-transport finally rewritten')
