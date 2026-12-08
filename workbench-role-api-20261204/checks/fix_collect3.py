import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\background.js'
s=io.open(p,encoding='utf-8').read()

# 1) collectOrderedTiles: incoherent batch —— return null instead of partial facts.
#    a batch that spans the platform's async replacement is not a snapshot of any single
#    moment; partial facts from it must never feed the chain. (async-swap反例一)
old="""    // 批次一致性复核:返回前重新读每个节点的键与当前来源,并确认节点
    // 仍是页面上渲染中的那一批。任何一处漂移都说明这批观察跨越了平台
    // 的异步替换,不是同一瞬间——整批的 SHA 证据作废,pbs 事实仍然如实
    // 上报(它们是对当前源的只读描述,是否采信由决策模块按链裁决)。
    const currentSet=images.length===refs.length&&images.every((n,i)=>n===refs[i]);
    const coherent=currentSet&&out.every((tile,i)=>{
      const node=refs[i];
      return node.__ymKey===tile.key&&(node.currentSrc||node.src||"")===tile.src;
    });
    if(!coherent){
      for(const tile of out)tile.sha=null;
      out.consistent=false;
    }
    return out;"""
new="""    // 批次一致性复核:返回前重新读每个节点的键与当前来源,并确认节点
    // 仍是页面上渲染中的那一批。任何一处漂移都说明这批观察跨越了平台
    // 的异步替换,不是同一瞬间的快照——整批作废返回 null,半个字节也不
    // 交给证据链:把混着新旧来源的局部事实喂给决策模块,会让不存在的
    // 「升级前最后一刻」凭空成立(异步换图反例一)。重试轮会拿到稳定后的
    // 真实状态,正常上传的连续批次不受影响。
    const currentSet=images.length===refs.length&&images.every((n,i)=>n===refs[i]);
    const coherent=currentSet&&out.every((tile,i)=>{
      const node=refs[i];
      return node.__ymKey===tile.key&&(node.currentSrc||node.src||"")===tile.src;
    });
    if(!coherent)return null;
    return out;"""
assert old in s,'coherence anchor missing'
s=s.replace(old,new)
io.open(p,'w',encoding='utf-8').write(s)
print('incoherent batches now voided wholesale')
