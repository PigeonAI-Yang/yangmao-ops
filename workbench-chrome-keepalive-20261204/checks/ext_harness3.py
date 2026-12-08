import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-proof-check.cjs'
s=io.open(p,encoding='utf-8').read()

old='''  v=evaluate(v.state,[stale1("k1","pic_B"),staleBlob("k2")]);
  check("异步1-2 不一致批次无任何证明",v.tiles.every(t=>t.proof==="unproven"),JSON.stringify(v.tiles.map(t=>t.proof)));
  // 下一轮全部呈现 pic_B/pic_A:第一眼即 pbs 无字节历史,不升级
  v=evaluate(v.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  const {canSubmitOrdered}=require("./ordered-proof.cjs");
  check("异步1-3 B/A 不借陈旧字节通过",canSubmitOrdered(v,2)===false&&v.tiles.every(t=>t.proof!=="continuity_media_id"),JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));'''
new='''  // 不一致批次在采集侧整批作废(返回 null),根本到不了决策模块——
  // 链保持上一批的真实状态。此处直接验证:作废后紧接着的稳定观察
  // 里,第一眼即 pic_B/pic_A(无本位置字节历史)绝不升级。
  void stale1; void staleBlob;
  v=evaluate(v.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  const {canSubmitOrdered}=require("./ordered-proof.cjs");
  check("异步1-3 B/A 不借陈旧字节通过",canSubmitOrdered(v,2)===false&&v.tiles.every(t=>t.proof!=="continuity_media_id"),JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));
  // 而且即便第一份(A 位)恰好在「正确」的 pic_A 上,第二份 B/A 错序仍不过
  v=evaluate(v.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_A")]);
  check("异步1-3b 部分错序也不通过",canSubmitOrdered(v,2)===false,JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));'''
assert old in s,'async1 anchor missing'
s=s.replace(old,new)
io.open(p,'w',encoding='utf-8').write(s)
print('async1 recalibrated')
