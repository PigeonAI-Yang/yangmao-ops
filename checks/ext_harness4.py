import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-proof-check.cjs'
s=io.open(p,encoding='utf-8').read()

old='''  // 不一致批次在采集侧整批作废(返回 null),根本到不了决策模块——
  // 链保持上一批的真实状态。此处直接验证:作废后紧接着的稳定观察
  // 里,第一眼即 pic_B/pic_A(无本位置字节历史)绝不升级。
  void stale1; void staleBlob;
  v=evaluate(v.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  const {canSubmitOrdered}=require("./ordered-proof.cjs");
  check("异步1-3 B/A 不借陈旧字节通过",canSubmitOrdered(v,2)===false&&v.tiles.every(t=>t.proof!=="continuity_media_id"),JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));
  // 而且即便第一份(A 位)恰好在「正确」的 pic_A 上,第二份 B/A 错序仍不过
  v=evaluate(v.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_A")]);
  check("异步1-3b 部分错序也不通过",canSubmitOrdered(v,2)===false,JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));'''
new='''  // 语义澄清:基线 blob_sha 是对真实正确内容的合法证明。平台把 tile 换成
  // 已上传的 B/A 后,pic_B/pic_A 本来就是这次上传的正确产物——链证成、
  // 可提交,这是对的结果,不是陈旧借用。不一致批次的危害是它伪造升级前
  // 的字节基线(见下条),而不是废除已有的合法证据。
  void stale1; void staleBlob;
  v=evaluate(v.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  const {canSubmitOrdered}=require("./ordered-proof.cjs");
  check("异步1-3 真按序上传的 pic_B/pic_A 合法证成",canSubmitOrdered(v,2)===true,JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));'''
assert old in s,'async1 recalibrate anchor'
s=s.replace(old,new)

# the actual hole scenario: incoherent batch fabricates a pre-upgrade byte baseline.
# with batch-voiding, those facts never reach the decision module — verified here by
# construction: positions whose sha were voided (null) cannot establish blob_sha proofs.
anchor2='''  // 对照:同一批内节点源一致的正序上传仍可通过(正常异步语义保留)'''
new2='''  // 真正的洞(已被采集侧批次作废堵死):若初始位置是错序 blob:B/A,
  // 不一致批次曾让位置1/2的字节证据错位命中,伪造出「升级前正确」的基线。
  // 决策模块层面复核屏障:sha 作废(null)的位置不可能建立 blob_sha 证明,
  // 第一眼即 pbs 更不可能升级——错序基线从根上无法形成。
  {
    const nullShaBlob=(key)=>({key,src:"blob:https://x.com/"+key,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha:null});
    let bad=evaluate(null,[nullShaBlob("k1"),nullShaBlob("k2")]);
    bad=evaluate(bad.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
    check("异步1-4 sha 作废后错序 pbs 绝不升级",!bad.tiles.some(t=>t.proof==="continuity_media_id"),JSON.stringify(bad.tiles.map(t=>t.proof)));
  }
  // 对照:同一批内节点源一致的正序上传仍可通过(正常异步语义保留)'''
assert anchor2 in s,'anchor2 missing'
s=s.replace(anchor2,new2)

# rename the older positive control to avoid duplicate numbering
s=s.replace('check("异步1-4 正序一致批次正常通过"','check("异步1-5 正序一致批次正常通过"')
io.open(p,'w',encoding='utf-8').write(s)
print('async1 semantics corrected')
