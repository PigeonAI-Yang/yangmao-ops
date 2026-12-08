import io
p=r'checks/ordered-proof-check.cjs'
s=io.open(p,encoding='utf-8').read()
anchor='console.log(`\\n${pass} pass, ${fail} fail`);'
assert anchor in s
cases=r'''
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
  check("rev4-3 不作废则错序误放行(对照证明敏感)",canSubmitOrdered(buggy,2)===true);
  // 正常路径不受漂移作废影响:漂移后 blob 阶段仍在(平台尚未升级完),
  // 新观察的源字节证据自包含,在新链上重建并正常升级。
  let rebuild=evaluate(null,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  const inv2=invalidateOrderedChain(rebuild.state);
  rebuild=evaluate(inv2,[blobTile("k1",SHA_A),blobTile("k2",SHA_B)]);
  check("rev4-4 漂移后 blob 仍在可重建字节证明",rebuild.tiles.every(t=>t.proof==="blob_sha"));
  rebuild=evaluate(rebuild.state,[pbsTile("k1","pic_A"),pbsTile("k2","pic_B")]);
  check("rev4-5 重建后正序升级正常通过",canSubmitOrdered(rebuild,2)===true,JSON.stringify(rebuild.tiles.map(t=>t.proof)));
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

'''
s=s.replace(anchor,cases+anchor,1)
io.open(p,'w',encoding='utf-8',newline='\n').write(s)
print('harness extended')
