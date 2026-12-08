import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# D1: gate on continuity, not mere proof. Update observe loop.
rep('''          if(obs.orderedTiles){
            orderedEvaluate(obs);
            if(orderedVerdict.all_proven&&obs.ready)return {...obs,ready:true,orderedAllProven:true};
          }''',
'''          if(obs.orderedTiles){
            orderedEvaluate(obs);
            // 提交意图要求逐位连续性证据,不是仅仅 blob 字节证明:blob_sha
            // 证明上传内容,但从不绑定稳定媒体 ID,以它提交的单在公开回读
            // 里没有任何可对照的 ID,必然落待核。每位置升级到 continuity
            // (同一已证明节点绑定稳定媒体 ID)才有可确认的端到端链;升级
            // 不来的位置如实等到执行窗结算,不提前点击浪费确认机会。
            const allContinuity=orderedVerdict.tiles.length===orderedApproved.length&&
              orderedVerdict.tiles.every(tl=>tl.proof==="continuity_media_id"&&tl.loaded);
            if(allContinuity&&obs.ready)return {...obs,ready:true,orderedAllProven:true};
          }''','D1')

# D2: ready failure naming — sharpen the waiting reason (still honest timeout either way)
rep('''      if(isOrdered?!ready.orderedAllProven:!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (isOrdered?"ordered_preview_not_proven":''',
'''      if(isOrdered?!ready.orderedAllProven:!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (isOrdered?"ordered_media_continuity_not_established":''','D2')

# D3: budget freshness gate — same continuity requirement
rep('''          if(!orderedVerdict.all_proven){await waiting(4000);continue;}''',
'''          const allContinuity=orderedVerdict.tiles.length===orderedApproved.length&&
            orderedVerdict.tiles.every(tl=>tl.proof==="continuity_media_id"&&tl.loaded);
          if(!allContinuity){await waiting(4000);continue;}''','D3')

# D4: comment in upload dispatch — reflect continuity requirement
rep('''      // 有序多图装版与逐位证明:上传后反复观察预览,每次把位置事实喂给
      // 决策模块——源字节证据(blob SHA)或节点连续性证据(blob 已证明的
      // 同一节点绑定稳定媒体 ID)。只有尺寸或宽高比的位置停在未提交;
      // 链断(节点序变化/替换/媒体 ID 翻转)立即如实停住,不猜修复。''',
'''      // 有序多图装版与逐位证明:上传后反复观察预览,每次把位置事实喂给
      // 决策模块——源字节证据(blob SHA)是中间态,节点连续性证据(blob
      // 已证明的同一节点绑定稳定媒体 ID)才是可提交形态。只有尺寸或宽高比
      // 的位置停在未提交;节点序变化或替换使链作废重来(不猜修复),媒体
      // ID 翻转与第一眼即 pbs 没有可证明的字节历史,等不到即如实结算。''','D4')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('batch6 ok:',[x[2] for x in edits])
