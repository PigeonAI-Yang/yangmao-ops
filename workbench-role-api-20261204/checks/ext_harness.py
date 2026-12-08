import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-proof-check.cjs'
s=io.open(p,encoding='utf-8').read()

# extend approved to four same-size images for the CTO reproduction
old_approved='''const approved=[
  {id:SHA_A,width:1200,height:675},  // 16:9
  {id:SHA_B,width:1200,height:675},  // 16:9 — 同比例,宽高比对调反例素材
];'''
new_approved='''const SHA_D="d".repeat(64);
const approved=[
  {id:SHA_A,width:1200,height:675},  // 16:9
  {id:SHA_B,width:1200,height:675},  // 16:9 — 同比例,宽高比对调反例素材
];
// 四张同尺寸 A/B/C/D,复现 CTO 审查件 target/cto-shortmedia-review-da975a37 的场景
const approved4=[
  {id:SHA_A,width:1200,height:675},
  {id:SHA_B,width:1200,height:675},
  {id:SHA_C,width:1200,height:675},
  {id:SHA_D,width:1200,height:675},
];'''
assert old_approved in s
s=s.replace(old_approved,new_approved)

# helper: evaluate with an arbitrary approved list
old_eval='const evaluate=(state,tiles)=>decideOrderedProofs(state,{positions:tiles,count_matches:tiles.length===approved.length},approved);'
new_eval='const evaluate=(state,tiles)=>decideOrderedProofs(state,{positions:tiles,count_matches:tiles.length===approved.length},approved);\nconst evaluate4=(state,tiles)=>decideOrderedProofs(state,{positions:tiles,count_matches:tiles.length===approved4.length},approved4);'
assert old_eval in s
s=s.replace(old_eval,new_eval)

# append new scenarios before the summary print
anchor='console.log(`\\n${pass} pass, ${fail} fail`);'
new_cases='''// CTO 复现(target/cto-shortmedia-review-da975a37/current-four-same-node-swap.json):
// 四张同尺寸,img 节点不动,前两张 blob URL 互换后再各自升级 pbs。
// 正确的取证(键控当前 blob 源)下:换源后 SHA 按位置比对全部失证,
// 链条目烧毁,后续绑定 pbs 绝不升级——错序走不到提交。
{
  const blob4=(entries)=>entries.map(([key,sha])=>({key,src:"blob:https://x.com/"+sha.slice(0,1)+key,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha}));
  const pbs4=(entries)=>entries.map(([key,mid])=>({key,src:"https://pbs.twimg.com/media/"+mid,loaded:true,aspect:1200/675,src_kind:"pbs",media_id:mid,sha:null}));
  // 1) 原始 blob 按位置取证:A B C D 四位置源字节命中
  let v=evaluate4(null,blob4([["k1",SHA_A],["k2",SHA_B],["k3",SHA_C],["k4",SHA_D]]));
  check("复现-1 原始四位置 blob_sha",v.tiles.every(t=>t.proof==="blob_sha"),JSON.stringify(v.tiles.map(t=>t.proof)));
  // 2) 同节点互换前两张 blob:换源重读后 SHA 与本位置审定图不符——
  //    正向矛盾烧毁链条目,四位置(含未动的 C/D 逻辑上仍命中)如实分级
  v=evaluate4(v.state,blob4([["k1",SHA_B],["k2",SHA_A],["k3",SHA_C],["k4",SHA_D]]));
  check("复现-2 换源后位置1/2失证烧毁",v.tiles[0].proof==="unproven"&&v.tiles[1].proof==="unproven",JSON.stringify(v.tiles.map(t=>t.proof)));
  check("复现-2b 未动位置3/4仍是 blob_sha(源字节证据自包含)",v.tiles[2].proof==="blob_sha"&&v.tiles[3].proof==="blob_sha");
  // 3) 全部升级 pbs:位置1/2 链已烧毁不升级,位置3/4 正常升级——canSubmit 必为 false
  v=evaluate4(v.state,pbs4([["k1","pic_B"],["k2","pic_A"],["k3","pic_C"],["k4","pic_D"]]));
  const canSubmit=require("./ordered-proof.cjs").canSubmitOrdered(v,4);
  check("复现-3 错序链不升级不能提交",canSubmit===false&&v.tiles[0].proof!=="continuity_media_id"&&v.tiles[1].proof!=="continuity_media_id",JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));
  check("复现-3b 位置3/4正常升级(诚实正例不受牵连)",v.tiles[2].proof==="continuity_media_id"&&v.tiles[3].proof==="continuity_media_id");
  // 4) 公开回读:provenIds 缺失位置为 null,即便回读逐位有 ID 也永不确认
  const items4=["pic_B","pic_A","pic_C","pic_D"].map((id,i)=>({position:i+1,loaded:true,aspect:1200/675,media_id:id}));
  const proven=[null,null,"pic_C","pic_D"];
  const pub=decidePublicOrder(items4,proven,approved4);
  check("复现-4 错序公开回读 unproven",pub.order_proof==="unproven",JSON.stringify(pub));
  // 5) 对照:四张正序完整链可以提交且公开回读确认
  let vok=evaluate4(null,blob4([["k1",SHA_A],["k2",SHA_B],["k3",SHA_C],["k4",SHA_D]]));
  vok=evaluate4(vok.state,pbs4([["k1","pic_A"],["k2","pic_B"],["k3","pic_C"],["k4","pic_D"]]));
  check("复现-5 正序四位置全部升级可提交",require("./ordered-proof.cjs").canSubmitOrdered(vok,4)===true,JSON.stringify(vok.tiles.map(t=>t.proof)));
  const pubok=decidePublicOrder(items4.map((it,i)=>({...it,media_id:["pic_A","pic_B","pic_C","pic_D"][i]})),["pic_A","pic_B","pic_C","pic_D"],approved4);
  check("复现-6 正序公开回读 stable_media_ids",pubok.order_proof==="stable_media_ids");
}

// 翻转回环反例(CTO 点名):已证媒体 ID 翻转后再翻回,不能借旧链复活
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("回环-1 基线 continuity",v.tiles[0].proof==="continuity_media_id");
  v=evaluate(v.state,[pbsTile("k1","M9"),pbsTile("k2","M2")]);
  check("回环-2 翻转后位置1失证",v.tiles[0].proof==="unproven",JSON.stringify(v.tiles[0]));
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("回环-3 翻回不借旧链复活",v.tiles[0].proof!=="continuity_media_id",JSON.stringify(v.tiles[0]));
  // 对照:从未翻转的位置2全程保持连续(其媒体 ID 从未变化,无正向矛盾)
  check("回环-4 未翻转位置不受影响",v.tiles[1].proof==="continuity_media_id");
}

// 升级后回退反例:已绑定 pbs 的节点渲染源回退到 blob,绑定证据即死
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("回退-1 基线 continuity",v.tiles[0].proof==="continuity_media_id");
  v=evaluate(v.state,[blobTile("k1",SHA_A),pbsTile("k2","M2")]);
  // 回退后位置1重新变成 blob_sha(内容确实相符)——但 continuity 已烧毁,
  // 需要重新走升级路径;此时 proof 是 blob_sha 而非 continuity
  check("回退-2 回退后回到 blob_sha 而非沿用 continuity",v.tiles[0].proof==="blob_sha");
  // 再次升级 pbs:同节点当前 blob_sha 证明存在,可以重建连续性
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("回退-3 基于当前真实字节可重建连续性",v.tiles[0].proof==="continuity_media_id");
  // 但若回退的 blob 内容已变(确定的相异字节):烧毁且永不命中本位置
  v=evaluate(v.state,[blobTile("k1",SHA_B),pbsTile("k2","M2")]);
  check("回退-4 回退成相异内容失证",v.tiles[0].proof==="unproven",JSON.stringify(v.tiles[0]));
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("回退-5 相异内容后的升级不成立",v.tiles[0].proof!=="continuity_media_id");
}

// 过渡性缺失反例:加载中 aspect 读不出不构成正向矛盾,恢复后可证成
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  const loading=(key,mid)=>({key,src:"https://pbs.twimg.com/media/"+mid,loaded:false,aspect:null,src_kind:"pbs",media_id:mid,sha:null});
  v=evaluate(v.state,[loading("k1","M1"),pbsTile("k2","M2")]);
  check("过渡-1 加载中不升级也不烧毁",v.tiles[0].proof==="unproven");
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("过渡-2 加载完成后同一媒体 ID 可证成",v.tiles[0].proof==="continuity_media_id",JSON.stringify(v.tiles[0]));
}

'''
idx=s.index(anchor)
s=s[:idx]+new_cases+s[idx:]
io.open(p,'w',encoding='utf-8').write(s)
print('harness extended')
