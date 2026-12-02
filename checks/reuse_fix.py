import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js'
t=io.open(p,encoding='utf-8').read()
old='''    if(booked?.id===job.id&&booked.recorded===true&&booked.state==="confirmed"){
      const closed=await closeFinishedWorkTab(tab.id,windowId,publicDocument,known);
      if(closed&&tabLedger)await tabLedger.unregister(tab.id).catch(()=>{});
    }
    return booked;'''
new='''    // reuse(预填续用)路径的正原帖页沿用已验证语义保持打开——它出自
    // 用户可见的预填草稿,不是本扩展独占的工作页;台账也不登记它。
    if(!reuse&&booked?.id===job.id&&booked.recorded===true&&booked.state==="confirmed"){
      const closed=await closeFinishedWorkTab(tab.id,windowId,publicDocument,known);
      if(closed&&tabLedger)await tabLedger.unregister(tab.id).catch(()=>{});
    }
    return booked;'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('reuse exclusion restored (validated semantics)')
