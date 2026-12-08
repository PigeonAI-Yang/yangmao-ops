import io
harness='''// 有序多图决策模块离线验证:正例与 CTO 点名反例。
// 这是纯函数模块的决策逻辑验证,不模拟平台、不发请求、不造测试数据。
const {decideOrderedProofs,decidePublicOrder}=require("./ordered-proof.cjs");

const SHA_A="a".repeat(64),SHA_B="b".repeat(64),SHA_C="c".repeat(64);
const approved=[
  {id:SHA_A,width:1200,height:675},  // 16:9
  {id:SHA_B,width:1200,height:675},  // 16:9 — 同比例,宽高比对调反例素材
];
const blobTile=(key,sha)=>({key,src:"blob:https://x.com/"+key,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha});
const pbsTile=(key,mid)=>({key,src:"https://pbs.twimg.com/media/"+mid+"?format=jpg",loaded:true,aspect:1200/675,src_kind:"pbs",media_id:mid,sha:null});
const evaluate=(state,tiles)=>decideOrderedProofs(state,{positions:tiles,count_matches:tiles.length===approved.length},approved);
const continuity=(v)=>v.tiles.every(t=>t.proof==="continuity_media_id"&&t.loaded)&&v.tiles.length===approved.length;

let pass=0,fail=0;
function check(name,cond,detail){
  if(cond){pass++;console.log("PASS",name);}
  else{fail++;console.log("FAIL",name,detail||"");}
}

// 正例 1:blob 字节证明 → 同节点绑定 pbs 稳定 ID → 逐位连续性成立
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  check("正例-1a blob 阶段两位置 blob_sha",v.tiles[0].proof==="blob_sha"&&v.tiles[1].proof==="blob_sha",JSON.stringify(v.tiles));
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("正例-1b 同节点升级 continuity",continuity(v),JSON.stringify(v.tiles));
  check("正例-1c media_id 逐位记录",v.tiles[0].media_id==="M1"&&v.tiles[1].media_id==="M2");
}

// 反例 2(CTO 点名):同比例两图对调——宽高比完全一致,只有按位置 SHA 能识破
{
  // 位置1 出现的是图 B 的字节,位置2 是图 A
  let v=evaluate(null,[blobTile("k1",SHA_B),blobTile("k2",SHA_A)]);
  check("反例-2 同比例对调不按字节证明",!continuity(v)&&v.tiles.every(t=>t.proof!=="blob_sha"),JSON.stringify(v.tiles));
  // 即便之后绑定 ID,链上从没有过本位置的正确字节证明
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("反例-2b 对调后绑定 ID 也不升级",!continuity(v),JSON.stringify(v.tiles));
}

// 反例 3:节点重排——键不变但位置互换,链作废;字节按位置比对不同步
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  v=evaluate(v.state,[blobTile("k2",SHA_B),blobTile("k1",SHA_A)]);
  check("反例-3 节点重排链作废",v.chain_broken===true);
}

// 反例 4:媒体 ID 翻转——同节点 blob 已证明,绑定后 ID 变化
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("反例-4a 先建立 continuity 基线",continuity(v));
  v=evaluate(v.state,[pbsTile("k1","M9"),pbsTile("k2","M2")]);
  check("反例-4 媒体 ID 翻转不再连续",!continuity(v)||v.tiles[0].proof!=="continuity_media_id",JSON.stringify(v.tiles));
}

// 反例 5:第一眼即 pbs,无 blob 字节历史——不可信,永不升级
{
  let v=evaluate(null,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("反例-5 第一眼即 pbs 不证明",!continuity(v),JSON.stringify(v.tiles));
  v=evaluate(v.state,[pbsTile("k1","M1"),pbsTile("k2","M2")]);
  check("反例-5b 持续 pbs 也不追溯升级",!continuity(v),JSON.stringify(v.tiles));
}

// 公开回读核验
{
  // provenIds 来自提交前 continuity 证据
  const provenIds=["M1","M2"];
  const items=(ids)=>ids.map((id,i)=>({position:i+1,loaded:true,aspect:1200/675,media_id:id}));
  const ok=decidePublicOrder(items(["M1","M2"]),provenIds,approved);
  check("回读-1 ID 逐位一致 stable_media_ids",ok.order_proof==="stable_media_ids");
  const wrong=decidePublicOrder(items(["M2","M1"]),provenIds,approved);
  check("回读-2 ID 顺序不符 unproven",wrong.order_proof==="unproven",wrong.order_proof);
  const missing=decidePublicOrder(items(["M1",null]),provenIds,approved);
  check("回读-3 位置无 ID unproven",missing.order_proof==="unproven");
  // 同比例对调:宽高比交叉观察为真但绝不能构成顺序证明
  const aspectOnly=decidePublicOrder(items(["M2","M1"]),provenIds,approved);
  check("回读-4 同比例对调宽高比交叉不构成证明",aspectOnly.order_proof==="unproven"&&aspectOnly.aspect_cross===true,JSON.stringify(aspectOnly));
  // provenIds 含 null(blob_sha 位置)永不确认
  const blobLeft=decidePublicOrder(items(["M1","M2"]),["M1",null],approved);
  check("回读-5 blob_sha 位置无 ID 证明 unproven",blobLeft.order_proof==="unproven");
}

console.log(`\\n${pass} pass, ${fail} fail`);
process.exit(fail?1:0);
'''
io.open(r'J:\PigeonYang\yangmao-ops\checks\ordered-proof-check.cjs','w',encoding='utf-8').write(harness)
print('harness written')
