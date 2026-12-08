import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-proof-check.cjs'
s=io.open(p,encoding='utf-8').read()

anchor='console.log(`\\n${pass} pass, ${fail} fail`);'
new_cases='''// 异步陈旧反例一(CTO async-swap-review.json/swappedDuringRead):
// 采集第二批字节期间节点已换成已上传的 B/A——批次不一致时 SHA 全作废,
// 该轮只留 pbs 事实(第一眼即 pbs,无字节历史),绝不升级。
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  check("异步1-1 基线 blob_sha",v.tiles.every(t=>t.proof==="blob_sha"));
  // 批次不一致:sha 全部置空,src_kind 如实反映采集起点(blob)——
  // 实际返回里位置1/2可能混着 blob/pbs 采集态,共同点是 sha 均为 null
  const stale1=(key,mid)=>({key,src:"https://pbs.twimg.com/media/"+mid,loaded:true,aspect:1200/675,src_kind:"pbs",media_id:mid,sha:null});
  const staleBlob=(key)=>({key,src:"blob:https://x.com/x"+key,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha:null});
  v=evaluate(v.state,[stale1("k1","pic_B"),staleBlob("k2")]);
  check("异步1-2 不一致批次无任何证明",v.tiles.every(t=>t.proof==="unproven"),JSON.stringify(v.tiles.map(t=>t.proof)));
  // 下一轮全部呈现 pic_B/pic_A:第一眼即 pbs 无字节历史,不升级
  v=evaluate(v.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  const {canSubmitOrdered}=require("./ordered-proof.cjs");
  check("异步1-3 B/A 不借陈旧字节通过",canSubmitOrdered(v,2)===false&&v.tiles.every(t=>t.proof!=="continuity_media_id"),JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));
  // 对照:同一批内节点源一致的正序上传仍可通过(正常异步语义保留)
  let ok=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  ok=evaluate(ok.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_B")]);
  check("异步1-4 正序一致批次正常通过",canSubmitOrdered(ok,2)===true);
}

// 异步陈旧反例二(CTO async-swap-review.json/changedBlobReadFailed):
// 已证明 A/B 后节点换成新的 blob:B/A,读取失败时该轮 unproven,
// 但旧 blob 凭证必须作废——下一轮 pic_B/pic_A 不能借旧证通过。
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  check("异步2-1 基线 blob_sha",v.tiles.every(t=>t.proof==="blob_sha"));
  // 同节点换了 blob 源且读取失败:src 已变、sha 为 null
  const newBlobNoRead=(key,blobId)=>({key,src:"blob:https://x.com/"+blobId,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha:null});
  v=evaluate(v.state,[newBlobNoRead("k1","newB1"),newBlobNoRead("k2","newA2")]);
  check("异步2-2 换源读取失败该轮 unproven",v.tiles.every(t=>t.proof==="unproven"));
  // 关键:旧凭证已作废——下一轮升级 pic_B/pic_A 必须失败
  v=evaluate(v.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  const {canSubmitOrdered}=require("./ordered-proof.cjs");
  check("异步2-3 换源无新字节后升级不通过",canSubmitOrdered(v,2)===false&&v.tiles.every(t=>t.proof!=="continuity_media_id"),JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));
  // 同源读取失败(未换源)不烧毁:来源不变的 blob 凭证保留,正常升级可成
  let w=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  const sameBlobNoRead=(key)=>({key,src:"blob:https://x.com/"+key,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha:null});
  // blobTile 的 src 形态: blob:https://x.com/<key> —— 与 sameBlobNoRead 一致
  w=evaluate(w.state,[sameBlobNoRead("k1"),sameBlobNoRead("k2")]);
  w=evaluate(w.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_B")]);
  check("异步2-4 同源读取失败不烧毁(正常异步保留)",canSubmitOrdered(w,2)===true,JSON.stringify(w.tiles.map(t=>t.proof)));
  // 换源后若能读到新字节且确实命中本位置审定图:重建链合法(不是沿旧证)
  let x2=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  x2=evaluate(x2.state,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  x2=evaluate(x2.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_B")]);
  check("异步2-5 新源新字节命中后可正常升级",x2.tiles.every(t=>t.proof==="continuity_media_id"));
}

'''
idx=s.index(anchor)
s=s[:idx]+new_cases+s[idx:]
io.open(p,'w',encoding='utf-8').write(s)
print('async cases added')
