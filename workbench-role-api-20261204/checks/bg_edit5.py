import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# C5a: v2 freshness re-verification at top of each retry round, before the send.
rep('''      for(let attempt=0;;attempt++){
        if(checked())return finish("access_stop",checked());
        if(windowEnd!==null&&Date.now()>=windowEnd)
          return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
        let response;''',
'''      for(let attempt=0;;attempt++){
        if(checked())return finish("access_stop",checked());
        if(windowEnd!==null&&Date.now()>=windowEnd)
          return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
        if(isOrdered&&attempt>0){
          // 装版证据保鲜:每次重发 intent 之前重跑逐位决策。证明退化时
          // 本轮不发送——退化可能是节点重挂的短暂过程,blob 字节证据会在
          // 新链上自行恢复;真正不可恢复的(媒体 ID 翻转、第一眼即 pbs)
          // 由执行窗到期如实结算。证据只携带当下仍然成立的逐位证明,
          // 绝不让过时证据碰到服务端——它的重跑校验会误读成拒绝。
          const fresh=await view("composer");
          if(fresh.stop)return finish("access_stop",fresh.stop);
          if(!fresh.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
          if(fresh.orderedTiles){
            orderedEvaluate(fresh);
            evidence=buildOrderedEvidence();
          }
          if(!orderedVerdict.all_proven){await waiting(4000);continue;}
        }
        let response;''','C5a')

# C5b: the post-budget_wait composer re-check is v1-only; v2's freshness is the top-of-loop check.
rep('''        // 装版后等准发:期间页面被改动,装版证据就不再有效——每次轮询前
        // 复核编辑器状态,而不是只在第一次。服务端在真正落账时同样重跑
        // 全部校验,这道页内复核是给本地证据保鲜。
        const still=await view("composer");
        if(still.stop)return finish("access_stop",still.stop);
        if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});

        await waiting(4000);''',
'''        // 装版后等准发:期间页面被改动,装版证据就不再有效——每次轮询前
        // 复核编辑器状态,而不是只在第一次。服务端在真正落账时同样重跑
        // 全部校验,这道页内复核是给本地证据保鲜。有序多图的复核在下一轮
        // 循环开头做(同时刷新证据),这里只看单图与纯文。
        if(!isOrdered){
          const still=await view("composer");
          if(still.stop)return finish("access_stop",still.stop);
          if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
        }
        await waiting(4000);''','C5b')

# C5c: simplify act snapshot — keys+src straight from the latest observed facts
rep('''      const orderedSnapshot=isOrdered?(orderedVerdict&&orderedState?orderedState.keys.map((key,i)=>{
        const tile=(orderedVerdict.tiles||[])[i];
        const fact=(ready.orderedTiles||[])[i];
        return {key,src:fact?fact.src:null,proof:tile?tile.proof:null};
      }):null):null;''',
'''      const orderedSnapshot=isOrdered&&orderedFacts?orderedFacts.map(fact=>({key:fact.key,src:fact.src})):null;''','C5c')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('batch5 ok:',[x[2] for x in edits])
