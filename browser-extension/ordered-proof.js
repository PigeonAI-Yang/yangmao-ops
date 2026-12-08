// 有序多图证据链决策（纯函数模块,扩展 worker 与离线验证共用同一份）。
// 输入是页面侧采集的原始事实(位置/加载/宽高比/源类型/媒体 ID/blob 指纹命中/
// 节点键),输出是逐位证明等级与链状态。规则(2026-12-05 修订):
//
// 旧链「positional_node_continuity」已废弃:实测 X 发帖预览瓷砖的渲染源
// 始终是 blob: 本地对象 URL,从不升级成 pbs 稳定媒体 ID(连续观察 40 秒
// 不动,生产回执 3/3 单全部死在升级等待),等不到升级的单必然 not_submitted。
// 新链不再依赖任何 pbs 绑定,改用上传协议自带的密码学证据:客户端每张图
// 按 INIT/APPEND/FINALIZE 三段上传,FINALIZE 请求 URL 的 original_md5 是
// 【源文件字节】的 MD5——媒体 ID 与审定原图按内容逐位绑定,绑定不依赖
// 客户端内部排序,上传先后顺序无关。绑定计算在 upload-bind.js。
//
// 装版观察区分两种证据。只有每位置都证成且媒体 ID 互异时才能提交:
//   blob_sha —— 该位置预览仍是 blob: 源,内容 SHA-256 与审定原图逐位一致。
//               这是按位置的源字节证据(预览 blob 即原始文件字节,非像素比较)。
//   upload_session_md5 —— 存在一条 FINALIZE 上传会话,其 original_md5 等于
//               本位置审定原图的 MD5;会话媒体 ID 即本位置绑定的稳定媒体 ID。
// 宽高比只辅助识别裁切,单独不构成顺序证明;链在任何位置节点序变化、
// 节点替换、媒体 ID 翻转时立即作废,绝不猜测修复。
//
// 失据即烧,不沿旧凭证:同一节点上出现与既有证明相悖的正向事实——
// 媒体 ID 翻转、确定的宽高比不符、SHA-256 确定的当前 blob 内容与本位置
// 审定图不符、升级后渲染源回退——该位置的链条目当场作废。烧毁不是终态:
// 位置可以用当前真实 blob 的源字节证据重建新链;但旧凭证(旧 blob 证明、
// 旧媒体 ID)绝不被沿用到新内容或翻转后的状态上。过渡性缺失(加载中
// 读不到字节或尺寸)不构成正向矛盾,该位置只是未证明。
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
    const prior = chain[i];
    const sameKey = orderIntact && prior && prior.key === fact.key;
    // 正向矛盾烧毁:同一节点上的确定事实与既有证明相悖,该位置的链
    // 条目当场作废,旧凭证不得沿用——媒体 ID 翻转、确定的宽高比不符、
    // 已证内容被确定的相异字节替换、升级后渲染源回退到 blob(绑定证据
    // 已死,与字节能否读取无关)。烧毁只认确定事实——加载中读不到字节
    // 或尺寸不构成矛盾,该位置只是未证明(留在原状态等待)。
    const shaDefinite = typeof fact.sha === "string" && fact.sha !== null;
    const shaContradicts = shaDefinite && fact.sha !== want.id;
    if (sameKey && (
      (prior.media_id !== null && fact.media_id && fact.media_id !== prior.media_id) ||
      (prior.aspect != null && fact.aspect != null && !aspectNear(prior.aspect, fact.aspect)) ||
      (prior.proof === "blob_sha" && shaContradicts) ||
      (prior.proof === "continuity_media_id" && fact.src_kind === "blob")
    )) {
      chain[i] = null;
    }
    if (typeof fact.sha === "string" && fact.sha === want.id) {
      // 源字节证据自包含且按位置比对:该位置预览 blob 的内容就是
      // 本位置审定原图本身。hash 不属于本位置审定图时不构成证据——
      // 两张图对调在这里就会停下来,而不是互相误认。
      tiles.push({ ...base, proof: "blob_sha", source_sha256: want.id });
      chain[i] = { key: fact.key, proof: "blob_sha", media_id: null, aspect: fact.aspect ?? null, src: fact.src ?? null };
      continue;
    }
    if (fact.media_id) {
      const priorLive = chain[i];
      // 沿用的字节证明必须属于同一条渲染源线:blob_sha 是按源的取证,源换过
      // 又没有新字节命中时,旧来源的证明绝不沿用到新内容上(异步换图反例)。
      // continuity_media_id 条目记录的是 pbs 绑定本身,源即媒体 URL,同一性
      // 由 media_id 不翻转保证;blob_sha 条目则必须与当前来源一致——不过
      // 升级发生在 pbs 源上,blob 阶段的 src 本来就该不同,真正的防线在
      // 下方保留分支:任何落回「无 media_id 无命中」且来源已变的观察,
      // 旧 blob 凭证立即作废,不进下一轮。
      const continuous = sameKey && priorLive && priorLive.key === fact.key &&
        (priorLive.proof === "blob_sha" || priorLive.proof === "continuity_media_id") &&
        aspectNear(priorLive.aspect, fact.aspect) &&
        (priorLive.media_id === null || priorLive.media_id === fact.media_id) &&
        aspectNear(fact.aspect, want && want.width && want.height ? want.width / want.height : null);
      if (continuous) {
        tiles.push({ ...base, proof: "continuity_media_id", media_id: fact.media_id,
          chain: "positional_node_continuity" });
        chain[i] = { key: fact.key, proof: "continuity_media_id", media_id: fact.media_id, aspect: fact.aspect ?? null, src: fact.src ?? null };
        continue;
      }
      // 第一眼就是 pbs(无 blob 历史)、链断或证据失据:不可信,如实未证明。
      // continuity 失败的处置分两类——正向矛盾(媒体 ID 翻转、确定的宽高比
      // 不符)烧毁条目,翻转后翻回也借不到旧链;过渡性缺失(加载中尺寸未定)
      // 不烧,条目留待后续观察重新证成,但本轮证明等级仍如实未证明。
      tiles.push({ ...base, media_id: fact.media_id });
      const positiveContradiction = !sameKey || !priorLive ||
        (priorLive.media_id !== null && fact.media_id !== priorLive.media_id) ||
        (priorLive.aspect != null && fact.aspect != null && !aspectNear(priorLive.aspect, fact.aspect));
      if (positiveContradiction) chain[i] = null;
      continue;
    }
    // 无 media_id 且无 SHA 命中:未证明。保留既有 blob 凭证的唯一情形是
    // 同节点、同源、本次读取不确定(加载中/读取失败)——源字节证据按源成立,
    // 异步管线里短暂读不到不冤枉已证内容。一旦确认换了 blob 源却没有新字节
    // 命中,旧来源的证明不可沿用,条目立即作废(异步换图反例第二条)。
    tiles.push(base);
    const srcChanged = prior && prior.src != null && fact.src != null && fact.src !== prior.src;
    const keep = sameKey && prior.proof === "blob_sha" && !shaDefinite && !srcChanged;
    if (!keep) chain[i] = null;
  }

  // 链里出现破洞(null)不算链断——该位置只是未证明;整条链节点序变了才是链断。
  const nextState = { keys, tiles: chain.map(t => t || null) };
  const allProven = facts.count_matches === true && positions.length === count &&
    tiles.every(t => t.loaded && (t.proof === "blob_sha" || t.proof === "continuity_media_id"));
  return { state: nextState, tiles, all_proven: allProven, chain_broken: chainBroken };
}

function canSubmitOrdered(verdict, count) {
  const tiles = verdict?.tiles;
  // 可提交形态:每位置都已加载、源字节证明成立(blob_sha)、并经上传会话
  // 绑定稳定媒体 ID(chain=upload_session_md5,由 upload-bind.js 按 original_md5
  // 内容归位后注入);互不相同的媒体 ID 数必须等于位置数。绑定按内容归位,
  // 上传顺序与图面对调无关——不同内容的图不可能错位绑定,服务端按同一
  // 规则独立复核,任何错位在 md5 交叉核验处就会被拒绝。
  if (count < 2 || count > 4 || !Array.isArray(tiles) || tiles.length !== count ||
      !tiles.every((tile, i) => tile.position === i + 1 && tile.loaded &&
        tile.proof === "blob_sha" && tile.chain === "upload_session_md5" &&
        typeof tile.media_id === "string" && /^[0-9]{4,32}$/.test(tile.media_id))) return false;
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

// 批次级作废:页面侧整批观察被判定跨越了平台异步替换(漂移返回 null)时,
// 这份「见过矛盾」的观察绝不能丢——既有链的节点序绑定当场失效。作废只拆
// 节点序绑定:下一轮真实观察里 blob 源字节证据自包含,可以在新链上立即
// 重新证明;但升级后回退/换源的旧凭证不随这次作废自动复活——烧毁规则
// 仍在逐位观察里生效。输入是 decideOrderedProofs 返回的 state,输出是
// 可继续喂给下一轮 decideOrderedProofs 的空键状态(null 输入原样返回)。
function invalidateOrderedChain(state) {
  if (!state) return null;
  return { keys: [], tiles: Array.isArray(state.tiles) ? state.tiles.map(() => null) : [] };
}

const orderedProofApi = { decideOrderedProofs, decidePublicOrder, aspectNear, canSubmitOrdered, invalidateOrderedChain };
if (typeof module !== "undefined" && module.exports) module.exports = orderedProofApi;
if (typeof globalThis !== "undefined") globalThis.YangmaoOrderedProof = orderedProofApi;
