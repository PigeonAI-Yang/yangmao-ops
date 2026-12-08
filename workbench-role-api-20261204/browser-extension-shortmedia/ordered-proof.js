// 有序多图证据链决策（纯函数模块,扩展 worker 与离线验证共用同一份）。
// 输入是页面侧采集的原始事实(位置/加载/宽高比/源类型/媒体 ID/blob 指纹命中/
// 节点键),输出是逐位证明等级与链状态。规则:
//
// 装版观察区分两种证据。只有每位置都升级且媒体 ID 互异时才能提交:
//   blob_sha —— 该位置预览仍是 blob: 源,内容 SHA-256 与审定原图逐位一致。
//               这是按位置的源字节证据(预览 blob 即原始文件字节,非像素比较)。
//   continuity_media_id —— 同一已证明预览节点(节点键不变、位置序不变、
//               宽高比连续)在上传后绑定到稳定媒体 ID;blob 阶段的源字节
//               证据经节点连续性传递到该 ID。
// 宽高比只辅助识别裁切,单独不构成顺序证明;链在任何位置节点序变化、
// 节点替换、媒体 ID 翻转时立即作废,绝不猜测修复。
//
// 公开回读的顺序证明分级:
//   stable_media_ids —— 原帖逐位媒体 ID 与提交前连续性证据逐位一致。
//   其他情况一律 unproven:保留意图与可见原帖,落待核,不重发。
//   positional_aspect 只作为裁切观察记录,不作为可确认证据。

function aspectNear(a, b, tol = 0.02) {
  return typeof a === "number" && typeof b === "number" && a > 0 && b > 0 && Math.abs(a - b) / b <= tol;
}

// state: {keys:[...], tiles:[{key,proof,media_id,aspect}]} 或 null(无链)
// facts: {positions:[{key,loaded,aspect,src_kind,media_id,sha}], count_matches}
// approved: [{id,width,height}] 冻结包的有序审定图
// 返回 {state, tiles:[{position,proof,media_id,aspect,loaded,source_sha256,chain}], all_proven, chain_broken}
function decideOrderedProofs(state, facts, approved) {
  const positions = facts.positions || [];
  const count = approved.length;
  const tiles = [];
  let chainBroken = false;

  // 位置数不符或节点序变化:链作废重来。节点序检查是整体的——
  // 任何位置换节点、重排,整条链都不可信。
  const keys = positions.map(p => p.key);
  const priorKeys = state?.keys || null;
  const orderIntact = priorKeys && priorKeys.length === keys.length &&
    keys.every((k, i) => k === priorKeys[i]);
  if (state && !orderIntact) chainBroken = true;
  const chain = orderIntact ? state.tiles : [];

  for (let i = 0; i < count; i++) {
    const fact = positions[i];
    const want = approved[i];
    const base = { position: i + 1, loaded: !!fact?.loaded, aspect: fact?.aspect ?? null,
      proof: "unproven", media_id: null, source_sha256: null, chain: null };
    if (!fact) { tiles.push(base); continue; }
    if (typeof fact.sha === "string" && fact.sha === want.id) {
      // 源字节证据自包含且按位置比对:该位置预览 blob 的内容就是
      // 本位置审定原图本身。hash 不属于本位置审定图时不构成证据——
      // 两张图对调在这里就会停下来,而不是互相误认。
      tiles.push({ ...base, proof: "blob_sha", source_sha256: want.id });
      chain[i] = { key: fact.key, proof: "blob_sha", media_id: null, aspect: fact.aspect ?? null };
      continue;
    }
    if (fact.media_id) {
      const prior = chain[i];
      const continuous = orderIntact && prior && prior.key === fact.key &&
        (prior.proof === "blob_sha" || prior.proof === "continuity_media_id") &&
        aspectNear(prior.aspect, fact.aspect) &&
        (prior.media_id === null || prior.media_id === fact.media_id) &&
        aspectNear(fact.aspect, want && want.width && want.height ? want.width / want.height : null);
      if (continuous) {
        tiles.push({ ...base, proof: "continuity_media_id", media_id: fact.media_id,
          chain: "positional_node_continuity" });
        chain[i] = { key: fact.key, proof: "continuity_media_id", media_id: fact.media_id, aspect: fact.aspect ?? null };
        continue;
      }
      // 第一眼就是 pbs(无 blob 历史)或链断:不可信,如实未证明。
      tiles.push({ ...base, media_id: fact.media_id });
      if (!prior) chain[i] = null;
      continue;
    }
    tiles.push(base);
    chain[i] = null;
  }

  // 链里出现破洞(null)不算链断——该位置只是未证明;整条链节点序变了才是链断。
  const nextState = { keys, tiles: chain.map(t => t || null) };
  const allProven = facts.count_matches === true && positions.length === count &&
    tiles.every(t => t.loaded && (t.proof === "blob_sha" || t.proof === "continuity_media_id"));
  return { state: nextState, tiles, all_proven: allProven, chain_broken: chainBroken };
}

function canSubmitOrdered(verdict, count) {
  const tiles = verdict?.tiles;
  if (count < 2 || count > 4 || !Array.isArray(tiles) || tiles.length !== count ||
      !tiles.every((tile, i) => tile.position === i + 1 && tile.loaded &&
        tile.proof === "continuity_media_id" && tile.chain === "positional_node_continuity" &&
        typeof tile.media_id === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(tile.media_id))) return false;
  return new Set(tiles.map(tile => tile.media_id)).size === count;
}

// 公开回读顺序核验:proven_ids 是提交前 continuity 证据绑定的逐位媒体 ID
// (无 continuity 的位置为 null)。只有全部位置都有 ID 且逐位一致才是
// stable_media_ids;其他一律 unproven,宽高比交叉只记录为裁切观察。
function decidePublicOrder(readbackItems, provenIds, approved) {
  const count = approved.length;
  if (!Array.isArray(readbackItems) || readbackItems.length !== count) {
    return { order_proof: "unproven", reason: "count_mismatch" };
  }
  const allLoaded = readbackItems.every(it => it && it.loaded === true);
  if (!allLoaded) return { order_proof: "unproven", reason: "not_all_loaded" };
  const idsMatch = Array.isArray(provenIds) && provenIds.length === count && new Set(provenIds).size === count &&
    readbackItems.every((it, i) =>
    typeof it.media_id === "string" && it.media_id &&
    typeof provenIds[i] === "string" && provenIds[i] === it.media_id);
  if (idsMatch) return { order_proof: "stable_media_ids" };
  // 裁切观察:逐位宽高比交叉(辅助识别,不构成顺序证明)。
  const aspectCross = readbackItems.every((it, i) => {
    const want = approved[i];
    return aspectNear(it.aspect, want && want.width && want.height ? want.width / want.height : null);
  });
  return { order_proof: "unproven", reason: "no_stable_id_chain", aspect_cross: aspectCross };
}

const api = { decideOrderedProofs, decidePublicOrder, aspectNear, canSubmitOrdered };
if (typeof module !== "undefined" && module.exports) module.exports = api;
if (typeof globalThis !== "undefined") globalThis.YangmaoOrderedProof = api;
