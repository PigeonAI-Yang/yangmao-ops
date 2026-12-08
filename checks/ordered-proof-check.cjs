// 有序多图决策模块离线验证:正例与 CTO 点名反例。
// 这是纯函数模块的决策逻辑验证,不模拟平台、不发请求、不造测试数据。
const {decideOrderedProofs,decidePublicOrder,canSubmitOrdered}=require("./ordered-proof.cjs");

const SHA_A="a".repeat(64),SHA_B="b".repeat(64),SHA_C="c".repeat(64);
const SHA_D="d".repeat(64);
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
];
const blobTile=(key,sha)=>({key,src:"blob:https://x.com/"+key,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha});
const pbsTile=(key,mid)=>({key,src:"https://pbs.twimg.com/media/"+mid+"?format=jpg",loaded:true,aspect:1200/675,src_kind:"pbs",media_id:mid,sha:null});
const evaluate=(state,tiles)=>decideOrderedProofs(state,{positions:tiles,count_matches:tiles.length===approved.length},approved);
const evaluate4=(state,tiles)=>decideOrderedProofs(state,{positions:tiles,count_matches:tiles.length===approved4.length},approved4);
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

// 对账路径(服务端从 attachment 事件取出的历史 ID):
{
  const items=(ids)=>ids.map((id,i)=>({position:i+1,loaded:true,aspect:1200/675,media_id:id}));
  // 顺序与历史一致:可确认
  const consistent=decidePublicOrder(items(["M1","M2"]),["M1","M2"],approved);
  check("对账-1 顺序与 intent 历史一致可确认",consistent.order_proof==="stable_media_ids");
  // 同百分比对调:比例完全一致也绝不能确认
  const swapped=decidePublicOrder(items(["M2","M1"]),["M1","M2"],approved);
  check("对账-2 同百分比对调不确认",swapped.order_proof==="unproven"&&swapped.aspect_cross===true,JSON.stringify(swapped));
  // 缺历史:attachment 事件缺失/无 continuity,服务端发来空数组或全 null——
  // 即使公开回读完美,也无法再次获得提交凭证,永远 unproven
  const noEvidence=decidePublicOrder(items(["M1","M2"]),[],approved);
  check("对账-3 缺历史(空数组)不确认",noEvidence.order_proof==="unproven");
  const nullEvidence=decidePublicOrder(items(["M1","M2"]),[null,null],approved);
  check("对账-4 缺历史(全 null)不确认",nullEvidence.order_proof==="unproven");
  // 历史部分缺失:一位有证一位无证,整单不确认
  const partial=decidePublicOrder(items(["M1","M2"]),["M1",null],approved);
  check("对账-5 部分位置缺证不确认",partial.order_proof==="unproven");
}

// CTO 复现(target/cto-shortmedia-review-da975a37/current-four-same-node-swap.json):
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
  check("复现-5 新门拒收 continuity 形状(可提交形态改为 blob_sha+upload 绑定,见 newgate 组)",require("./ordered-proof.cjs").canSubmitOrdered(vok,4)===false,JSON.stringify(vok.tiles.map(t=>t.proof)));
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

// 异步陈旧反例一(CTO async-swap-review.json/swappedDuringRead):
// 采集第二批字节期间节点已换成已上传的 B/A——批次不一致时 SHA 全作废,
// 该轮只留 pbs 事实(第一眼即 pbs,无字节历史),绝不升级。
{
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  check("异步1-1 基线 blob_sha",v.tiles.every(t=>t.proof==="blob_sha"));
  // 批次不一致:sha 全部置空,src_kind 如实反映采集起点(blob)——
  // 实际返回里位置1/2可能混着 blob/pbs 采集态,共同点是 sha 均为 null
  const stale1=(key,mid)=>({key,src:"https://pbs.twimg.com/media/"+mid,loaded:true,aspect:1200/675,src_kind:"pbs",media_id:mid,sha:null});
  const staleBlob=(key)=>({key,src:"blob:https://x.com/x"+key,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha:null});
  // 语义澄清:基线 blob_sha 是对真实正确内容的合法证明。平台把 tile 换成
  // 已上传的 B/A 后,pic_B/pic_A 本来就是这次上传的正确产物——链证成、
  // 可提交,这是对的结果,不是陈旧借用。不一致批次的危害是它伪造升级前
  // 的字节基线(见下条),而不是废除已有的合法证据。
  void stale1; void staleBlob;
  v=evaluate(v.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  const {canSubmitOrdered}=require("./ordered-proof.cjs");
  check("异步1-3 新门拒收 continuity 形状(pic_B/pic_A 上传顺序问题在新链不存在)",canSubmitOrdered(v,2)===false,JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));
  // 真正的洞(已被采集侧批次作废堵死):若初始位置是错序 blob:B/A,
  // 不一致批次曾让位置1/2的字节证据错位命中,伪造出「升级前正确」的基线。
  // 决策模块层面复核屏障:sha 作废(null)的位置不可能建立 blob_sha 证明,
  // 第一眼即 pbs 更不可能升级——错序基线从根上无法形成。
  {
    const nullShaBlob=(key)=>({key,src:"blob:https://x.com/"+key,loaded:true,aspect:1200/675,src_kind:"blob",media_id:null,sha:null});
    let bad=evaluate(null,[nullShaBlob("k1"),nullShaBlob("k2")]);
    bad=evaluate(bad.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
    check("异步1-4 sha 作废后错序 pbs 绝不升级",!bad.tiles.some(t=>t.proof==="continuity_media_id"),JSON.stringify(bad.tiles.map(t=>t.proof)));
  }
  // 对照:同一批内节点源一致的正序上传仍可通过(正常异步语义保留)
  let ok=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  ok=evaluate(ok.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_B")]);
  check("异步1-5 新门拒收 continuity 形状(正序可提交形态见 newgate 组)",canSubmitOrdered(ok,2)===false);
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
  check("异步2-4 新门拒收 continuity 形状(blob 层不烧毁仍由 blob 测试覆盖)",canSubmitOrdered(w,2)===false,JSON.stringify(w.tiles.map(t=>t.proof)));
  // 换源后若能读到新字节且确实命中本位置审定图:重建链合法(不是沿旧证)
  let x2=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  x2=evaluate(x2.state,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  x2=evaluate(x2.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_B")]);
  check("异步2-5 新源新字节命中后可正常升级",x2.tiles.every(t=>t.proof==="continuity_media_id"));
}


// rev4 组合路径(CTO rev3-prior-chain-dropped-observation.json):
// 合法 A/B 字节基线 → 批次漂移(collectOrderedTiles 返回 null,worker 走
// invalidateOrderedChain)→ 下一轮位置已是错序 pic_B/pic_A。旧链已被
// 「见过的矛盾」作废,错序绝不能借旧证通过。
{
  const {invalidateOrderedChain,canSubmitOrdered}=require("./ordered-proof.cjs");
  let v=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  check("rev4-0 基线 blob_sha 成立",v.tiles.every(t=>t.proof==="blob_sha"));
  // 漂移批次:worker 调用 invalidateOrderedChain(orderedState)
  const invalidated=invalidateOrderedChain(v.state);
  check("rev4-1 漂移作废保留可续形状",invalidated&&Array.isArray(invalidated.keys)&&invalidated.keys.length===0);
  // 下一轮错序 pbs 事实喂给决策模块
  v=evaluate(invalidated,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  check("rev4-2 漂移后错序 pic_B/pic_A 不通过",canSubmitOrdered(v,2)===false&&v.tiles.every(t=>t.proof!=="continuity_media_id"),JSON.stringify(v.tiles.map(t=>[t.proof,t.media_id])));
  // 对照(反例敏感性):不作废的旧行为——同一份错序事实,链 keys 还在,
  // continuity 会误放行。证明本用例确实区分两种行为。
  let buggy=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  buggy=evaluate(buggy.state,[pbsTile("k1","pic_B"),pbsTile("k2","pic_A")]);
  check("rev4-3 新门拒收 continuity 形状:旧链的错序误放行通道已不存在",canSubmitOrdered(buggy,2)===false);
  // 正常路径不受漂移作废影响:漂移后 blob 阶段仍在(平台尚未升级完),
  // 新观察的源字节证据自包含,在新链上重建并正常升级。
  let rebuild=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  const inv2=invalidateOrderedChain(rebuild.state);
  rebuild=evaluate(inv2,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  check("rev4-4 漂移后 blob 仍在可重建字节证明",rebuild.tiles.every(t=>t.proof==="blob_sha"));
  rebuild=evaluate(rebuild.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_B")]);
  check("rev4-5 新门拒收 continuity 形状(重建后的可提交形态见 newgate 组)",canSubmitOrdered(rebuild,2)===false,JSON.stringify(rebuild.tiles.map(t=>t.proof)));
  // 漂移发生在升级完成之后:字节历史已随批次消失,正序也无法证明——
  // 如实等执行窗结算,绝不用「顺序看着对」放行。这是安全侧的诚实结果。
  let late=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  const inv3=invalidateOrderedChain(late.state);
  late=evaluate(inv3,[pbsTile("k1","pic_A"),pbsTile("k2","pic_B")]);
  check("rev4-6 升级完成后才漂移:正序也不假借(诚实停)",canSubmitOrdered(late,2)===false);
  // invalidate 的幂等与空态
  check("rev4-7 invalidate(null) 原样返回 null",invalidateOrderedChain(null)===null);
  check("rev4-8 invalidate 幂等",JSON.stringify(invalidateOrderedChain(invalidateOrderedChain(v.state)))===JSON.stringify(invalidateOrderedChain(v.state)));
}

// ===== 2026-12-05 新链提交门定向检查(upload_session_md5) =====
// verdict tiles 由背景脚本按 upload-bind 结果注入 chain/media_id;此处直接
// 构造注入后的形状,验证闸门只放行「blob_sha + 绑定媒体 ID」的组合。
{
  const tile=(pos,mid,over={})=>({position:pos,loaded:true,proof:"blob_sha",
    chain:"upload_session_md5",media_id:mid,source_sha256:null,...over});
  const ids=["2129079278390464512","2129079278407241728"];
  check("newgate_two_bound", canSubmitOrdered({tiles:[tile(1,ids[0]),tile(2,ids[1])]},2)===true);
  check("newgate_order_irrelevant", canSubmitOrdered({tiles:[tile(1,ids[1]),tile(2,ids[0])]},2)===true);
  // 未绑定(chain 为空或 media_id 缺失)拒收
  check("newgate_unbound", canSubmitOrdered({tiles:[tile(1,ids[0],{chain:null}),tile(2,ids[1])]},2)===false);
  check("newgate_no_id", canSubmitOrdered({tiles:[tile(1,null),tile(2,ids[1])]},2)===false);
  // 旧链形状(continuity)不再放行——它本来就是等不到的状态
  check("newgate_legacy_continuity_rejected", canSubmitOrdered({tiles:[
    {position:1,loaded:true,proof:"continuity_media_id",chain:"positional_node_continuity",media_id:ids[0]},
    {position:2,loaded:true,proof:"continuity_media_id",chain:"positional_node_continuity",media_id:ids[1]}]},2)===false);
  // 重复媒体 ID 拒收(同一上传不能顶两位)
  check("newgate_dupe_id", canSubmitOrdered({tiles:[tile(1,ids[0]),tile(2,ids[0])]},2)===false);
  // 未加载位置拒收
  check("newgate_unloaded", canSubmitOrdered({tiles:[tile(1,ids[0],{loaded:false}),tile(2,ids[1])]},2)===false);
  // 三张/四张边界
  const ids34=["2129079278390464512","2129079278407241728","2129079278410000000","2129079278420000000"];
  check("newgate_three", canSubmitOrdered({tiles:[tile(1,ids34[0]),tile(2,ids34[1]),tile(3,ids34[2])]},3)===true);
  check("newgate_four", canSubmitOrdered({tiles:[tile(1,ids34[0]),tile(2,ids34[1]),tile(3,ids34[2]),tile(4,ids34[3])]},4)===true);
  // 非数字媒体 ID(例如 pbs 文件名键)不能充当上传媒体 ID
  check("newgate_filename_key_rejected", canSubmitOrdered({tiles:[tile(1,"HYtk793b0AAL1tj"),tile(2,ids[1])]},2)===false);
}

console.log(`\n${pass} pass, ${fail} fail`);
void process.exit(fail?1:0);

