import io
p=r'target/ordered-media-058/extension/ordered-proof.js'
s=io.open(p,encoding='utf-8').read()
old='''const api = { decideOrderedProofs, decidePublicOrder, aspectNear, canSubmitOrdered };'''
assert old in s
new='''// 批次级作废:页面侧整批观察被判定跨越了平台异步替换(漂移返回 null)时,
// 这份「见过矛盾」的观察绝不能丢——既有链的节点序绑定当场失效。作废只拆
// 节点序绑定:下一轮真实观察里 blob 源字节证据自包含,可以在新链上立即
// 重新证明;但升级后回退/换源的旧凭证不随这次作废自动复活——烧毁规则
// 仍在逐位观察里生效。输入是 decideOrderedProofs 返回的 state,输出是
// 可继续喂给下一轮 decideOrderedProofs 的空键状态(null 输入原样返回)。
function invalidateOrderedChain(state) {
  if (!state) return null;
  return { keys: [], tiles: Array.isArray(state.tiles) ? state.tiles.map(() => null) : [] };
}

const api = { decideOrderedProofs, decidePublicOrder, aspectNear, canSubmitOrdered, invalidateOrderedChain };'''
s=s.replace(old,new,1)
io.open(p,'w',encoding='utf-8',newline='\n').write(s)
print('proof module patched')

p2=r'target/ordered-media-058/extension/background.js'
s=io.open(p2,encoding='utf-8').read()
old='''          if(obs.orderedTiles){
            orderedEvaluate(obs);
            // 提交意图要求逐位连续性证据,不是仅仅 blob 字节证明:blob_sha
            // 证明上传内容,但从不绑定稳定媒体 ID,以它提交的单在公开回读
            // 里没有任何可对照的 ID,必然落待核。每位置升级到 continuity
            // (同一已证明节点绑定稳定媒体 ID)才有可确认的端到端链;升级
            // 不来的位置如实等到执行窗结算,不提前点击浪费确认机会。
            if(YangmaoOrderedProof.canSubmitOrdered(orderedVerdict,orderedApproved.length)&&obs.ready)
              return {...obs,ready:true,orderedAllProven:true};
          }'''
assert old in s,'observe anchor missing'
new='''          if(obs.orderedTiles){
            orderedEvaluate(obs);
            // 提交意图要求逐位连续性证据,不是仅仅 blob 字节证明:blob_sha
            // 证明上传内容,但从不绑定稳定媒体 ID,以它提交的单在公开回读
            // 里没有任何可对照的 ID,必然落待核。每位置升级到 continuity
            // (同一已证明节点绑定稳定媒体 ID)才有可确认的端到端链;升级
            // 不来的位置如实等到执行窗结算,不提前点击浪费确认机会。
            if(YangmaoOrderedProof.canSubmitOrdered(orderedVerdict,orderedApproved.length)&&obs.ready)
              return {...obs,ready:true,orderedAllProven:true};
          }else{
            // 本单是 v2 却没有逐位事实:页面侧 collectOrderedTiles 只在
            // 批次漂移(异步替换跨越采集)或取证失败时返回 null。这份
            // 「见过矛盾」的观察不能丢——既有链的节点序绑定当场作废,
            // 下一轮稳定后的真实观察重新建立证明。正常上传的连贯批次
            // 不受影响:它们每轮都带逐位事实,走不到这个分支。
            orderedState=YangmaoOrderedProof.invalidateOrderedChain(orderedState);
          }'''
s=s.replace(old,new,1)

old2='''          if(!Array.isArray(fresh.orderedTiles)){await waiting(4000);continue;}
          orderedEvaluate(fresh);'''
assert old2 in s,'budget anchor missing'
new2='''          if(!Array.isArray(fresh.orderedTiles)){
            // 与装版观察同一规则:漂移批次不喂半个快照给证据链,但已见
            // 的节点序矛盾必须作废旧链——否则平台已在提交的边上换过内容,
            // 旧凭证会把换后的错误排序当成已证事实放行。
            orderedState=YangmaoOrderedProof.invalidateOrderedChain(orderedState);
            await waiting(4000);continue;
          }
          orderedEvaluate(fresh);'''
s=s.replace(old2,new2,1)
io.open(p2,'w',encoding='utf-8',newline='\n').write(s)
print('background patched')
