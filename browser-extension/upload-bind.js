// 有序多图上传会话绑定（纯函数模块,扩展 worker 与离线验证共用同一份）。
//
// 取代旧链「positional_node_continuity」:12-05 实测 X 发帖预览瓷砖的
// 渲染源始终是 blob: 本地对象 URL,从不升级成 pbs 稳定媒体 ID,旧链的
// 升级前提在现行 X 界面下不可能成立,等不到即整单 not_submitted。
// 新链不再依赖任何 pbs 绑定——上传协议本身携带密码学证据:
//
//   客户端每张图按 INIT/APPEND/FINALIZE 三段上传,FINALIZE 请求 URL 上
//   的 original_md5 是【源文件字节】的 MD5(重编码也不影响:JPEG 实测
//   total_bytes 即原始文件字节数,original_md5 即原始文件 MD5)。
//   服务端存有审定原图字节,可独立重算 MD5/字节数交叉复核;
//   扩展侧提交前已在装版阶段逐位核过文件 SHA-256。
//   一条 FINALIZE 会话 (media_id, original_md5, total_bytes, media_type)
//   与某一位置的审定图唯一吻合,即该位置绑定了媒体 ID——上传顺序无关,
//   绑定按内容归位,不猜测客户端的内部排序。
//
// 失据即烧、正面事实唯一、一图一会话:
//   - 同一 media_id 出现两个不同 original_md5,或同一 md5 对应多个
//     media_id 却凑不成互不相同的配对:整批不可信,绝不拣一个放行。
//   - 有多张【字节完全相同】的审定图(同 sha)时,它们的媒体 ID 只需要
//     一一配齐且互不相同——相同字节对调没有可观察差异,不构成破绽。
//   - 存在不能被任何位置消费的额外上传会话,或任一位置没有会话:
//     不可提交,如实未证明。
//
// 公开回读的顺序核验用帖子 JSON 的 extended_entities(X 客户端导航到
// 原帖时必定拉取 TweetDetail,媒体顺序即显示顺序):逐位 id_str(数值
// 媒体 ID)必须等于提交前绑定 ID,media_url_https 的媒体键必须等于
// 逐位 DOM 观察到的媒体键。两边都吻合才是 stable_media_ids。

// MD5(RFC 1321)——WebCrypto 没有 MD5,此处为标准参考实现的逐位直译,
// 输入 Uint8Array,输出小写十六进制。离线测试用 Node 的 crypto 对照。
function md5hex(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  function rotl(x, c) { return (x << c) | (x >>> (32 - c)); }
  const s = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  const K = [];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const bitLen = bytes.length * 8;
  const withPad = ((bytes.length + 8) >> 6 << 6) + 64;
  const buf = new Uint8Array(withPad);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(withPad - 8, bitLen >>> 0, true);
  view.setUint32(withPad - 4, Math.floor(bitLen / 4294967296) >>> 0, true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let off = 0; off < withPad; off += 64) {
    const M = [];
    for (let j = 0; j < 16; j++) M[j] = view.getUint32(off + j * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D;
      D = C;
      C = B;
      B = (B + rotl((A + F + K[i] + M[g]) >>> 0, s[i])) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true); ov.setUint32(4, b0, true); ov.setUint32(8, c0, true); ov.setUint32(12, d0, true);
  return [...out].map(b => b.toString(16).padStart(2, "0")).join("");
}

// 把网络层观察到的原始请求列表归并成上传会话。
// requests: [{url}] ——只需 INIT 与 FINALIZE 两类,重复观察(XHR/Other
// 双通道、重试)按内容去重;APPEND 不携带证据价值,忽略。
// 返回 {sessions:[{media_id, original_md5, total_bytes, media_type}],
//        contradictions:[...]}。任何同一 media_id 不同 md5、同一 md5
// 多个 media_id 的脏数据先记录,裁决在绑定环节失败关闭。
function collectUploadSessions(requests) {
  const inits = [];
  const finals = [];
  const contradictions = [];
  const initSeen = new Set();
  const finalSeen = new Set();
  for (const req of requests || []) {
    const url = typeof req === "string" ? req : req?.url;
    if (typeof url !== "string") continue;
    let parsed;
    try { parsed = new URL(url); } catch { continue; }
    if (!/(^|\.)upload\.x\.com$/.test(parsed.hostname) && parsed.hostname !== "upload.twitter.com") continue;
    const command = parsed.searchParams.get("command");
    if (command === "INIT") {
      const totalBytes = Number(parsed.searchParams.get("total_bytes"));
      const mediaType = parsed.searchParams.get("media_type") || "";
      const key = totalBytes + "|" + mediaType;
      if (!initSeen.has(key) && Number.isSafeInteger(totalBytes) && totalBytes > 0) {
        initSeen.add(key);
        inits.push({ total_bytes: totalBytes, media_type: mediaType });
      }
    } else if (command === "FINALIZE") {
      const mediaId = parsed.searchParams.get("media_id") || "";
      const md5 = (parsed.searchParams.get("original_md5") || "").toLowerCase();
      const key = mediaId + "|" + md5;
      if (!/^\d{4,32}$/.test(mediaId) || !/^[0-9a-f]{32}$/.test(md5)) continue;
      if (!finalSeen.has(key)) {
        finalSeen.add(key);
        finals.push({ media_id: mediaId, original_md5: md5 });
      }
    }
  }
  // 同一 media_id 映射多个 md5,或同一 md5 映射多个 media_id:都先收着,
  // 绑定环节裁决。会话以 (media_id, md5) 对为原子单位,INIT 信息只按
  // (total_bytes, media_type) 备查,不并入会话——md5 才是绑定键。
  const sessions = finals.map(f => ({ media_id: f.media_id, original_md5: f.original_md5 }));
  const idsByMd5 = new Map();
  const md5ById = new Map();
  for (const s of sessions) {
    if (!idsByMd5.has(s.original_md5)) idsByMd5.set(s.original_md5, new Set());
    idsByMd5.get(s.original_md5).add(s.media_id);
    if (!md5ById.has(s.media_id)) md5ById.set(s.media_id, new Set());
    md5ById.get(s.media_id).add(s.original_md5);
  }
  for (const [md5, ids] of idsByMd5) if (ids.size > 1) contradictions.push({ kind: "md5_shared_by_ids", original_md5: md5, ids: [...ids] });
  for (const [id, md5s] of md5ById) if (md5s.size > 1) contradictions.push({ kind: "id_shared_by_md5s", media_id: id, md5s: [...md5s] });
  return { sessions, inits, contradictions };
}

// 逐位绑定:approved 是冻结包的有序审定图 [{id(sha256), mime, bytes(len), md5}],
// sessions 来自 collectUploadSessions。输出逐位 {position, media_id, bound, reason},
// 以及 overall: 每位都绑定、会话全部消费、互不相同的 media_id 数等于位置数时才
// all_bound。字节完全相同的图(同 md5)按组配对:组内数量与会话数一致即配齐。
function bindPositions(approved, sessions) {
  const count = approved.length;
  const out = [];
  const used = new Set();
  // 先按 md5 分组:md5 是内容与媒体 ID 的唯一桥。
  const wantByMd5 = new Map();
  for (let i = 0; i < count; i++) {
    const md5 = approved[i].md5;
    if (!wantByMd5.has(md5)) wantByMd5.set(md5, []);
    wantByMd5.get(md5).push(i);
  }
  const sessionsByMd5 = new Map();
  for (const s of sessions || []) {
    if (!sessionsByMd5.has(s.original_md5)) sessionsByMd5.set(s.original_md5, []);
    sessionsByMd5.get(s.original_md5).push(s);
  }
  const assigned = new Array(count).fill(null);
  let complete = true;
  for (const [md5, positions] of wantByMd5) {
    const group = (sessionsByMd5.get(md5) || []).filter(s => !used.has(s.media_id));
    const distinctIds = new Set(group.map(s => s.media_id));
    if (positions.length !== group.length || distinctIds.size !== group.length) {
      complete = false;
      for (const i of positions) assigned[i] = { position: i + 1, media_id: null, bound: false,
        reason: group.length === 0 ? "no_upload_session" : "session_count_or_distinctness_mismatch" };
      continue;
    }
    // 同组同内容:位置与媒体 ID 一一配齐,组内哪个 ID 给哪一位没有可观察差异,
    // 但记录必须确定——按位置序取会话序,互不相同的约束已由 distinctness 保证。
    positions.forEach((pos, k) => {
      const s = group[k];
      used.add(s.media_id);
      assigned[pos] = { position: pos + 1, media_id: s.media_id, bound: true, chain: "upload_session_md5" };
    });
  }
  // 额外会话:不在任何组里的会话说明帖子里出现了审定外的上传——失败关闭。
  const consumedMd5s = new Set([...wantByMd5.keys()]);
  const extras = (sessions || []).filter(s => !consumedMd5s.has(s.original_md5));
  if (extras.length) complete = false;
  for (const a of assigned) if (!a || !a.bound) complete = false;
  return { positions: assigned, all_bound: complete, extra_sessions: extras.map(s => s.media_id) };
}

// 公开回读核验:readbackDom 是逐位 DOM 观察 [{position, loaded, media_key}],
// tweetMedia 是帖子 JSON extended_entities 顺序 [{id_str, media_key(from media_url_https)}],
// provenIds 是提交前绑定的逐位数值媒体 ID。
// 三重逐位吻合才算 stable_media_ids:数值 ID == 绑定 ID;JSON 媒体键 == DOM 媒体键。
function decidePublicOrderV2(readbackDom, tweetMedia, provenIds, count) {
  if (!Array.isArray(readbackDom) || readbackDom.length !== count ||
      !Array.isArray(tweetMedia) || tweetMedia.length !== count ||
      !Array.isArray(provenIds) || provenIds.length !== count) {
    return { order_proof: "unproven", reason: "count_mismatch" };
  }
  if (!readbackDom.every(it => it && it.loaded === true)) return { order_proof: "unproven", reason: "not_all_loaded" };
  for (let i = 0; i < count; i++) {
    const dom = readbackDom[i], tw = tweetMedia[i], want = provenIds[i];
    if (dom.position !== i + 1 || typeof dom.media_key !== "string" || !dom.media_key ||
        typeof tw.id_str !== "string" || typeof tw.media_key !== "string" ||
        typeof want !== "string" || tw.id_str !== want || tw.media_key !== dom.media_key) {
      return { order_proof: "unproven", reason: "position_media_mismatch", position: i + 1 };
    }
  }
  return { order_proof: "stable_media_ids" };
}

// 发后核验裁决(2026-12-05 CTO 裁定两段式):发前不设任何媒体门禁,
// 发出后只用公开回读判真伪。输入四份独立证据:
//   readbackDom  帖子正文区逐位 DOM 观察 [{position, loaded, media_key}]
//   tweetMedia   TweetDetail JSON extended_entities [{id_str, media_key}]
//   provenIds    提交前上传会话绑定的逐位数值媒体 ID(可含 null)
//   count        原稿已审媒体数
// 裁决只有三种去向:
//   pass         数量+逐位全部吻合;ID 多重集完整时为 strong,缺会话
//                无法强核验时,按 weakPolicy 决定是否接受弱核验
//   delete       数量不符、数值 ID 对不上、JSON 与 DOM 互相矛盾,或
//                强保证下无法强核验——按裁定进入删除流程
//   inconclusive 读取本身不完整(瓷砖未加载、JSON 还没索引到),交给
//                有界重试,绝不在读不到时下刀
function evaluateMediaProof(readbackDom, tweetMedia, provenIds, count, weakPolicy) {
  if (!Number.isSafeInteger(count) || count < 1) return { verdict: "delete", reason: "expected_count_invalid" };
  if (!Array.isArray(readbackDom) || readbackDom.length !== count) {
    return { verdict: "delete", reason: "count_mismatch", dom_count: Array.isArray(readbackDom) ? readbackDom.length : null };
  }
  if (!readbackDom.every(it => it && it.loaded === true && typeof it.media_key === "string" && it.media_key)) {
    return { verdict: "inconclusive", reason: "dom_media_incomplete" };
  }
  if (!Array.isArray(tweetMedia) || tweetMedia.length === 0) {
    // 显式弱核验授权(历史单一次性处置,CEO 2026-12-06 批准):TweetDetail
    // JSON 的取证依赖 capture 完整看见响应体,而 DOM 瓷砖的 pbs 公开媒体键
    // 本来就是 CTO 裁定语义里弱核验的全部证据(数量+公开媒体键)。授权
    // 声明先于回读留痕在服务端,这里按授权放行弱核验,不构成默认可达。
    if (weakPolicy === "weak_pass") return { verdict: "pass", proof: "weak_media_keys", strength: "weak", tweet_json: false };
    return { verdict: "inconclusive", reason: "tweet_json_unavailable" };
  }
  if (tweetMedia.length !== count) return { verdict: "delete", reason: "count_mismatch", tweet_count: tweetMedia.length };
  // JSON 与 DOM 逐位媒体键矛盾是「页面渲染与 JSON 声明不是同一组媒体」
  // 的实证:错图或错序,按删除处理。键顺序一致本身就是顺序证明。
  for (let i = 0; i < count; i++) {
    const dom = readbackDom[i], tw = tweetMedia[i];
    if (!tw || typeof tw.id_str !== "string" || typeof tw.media_key !== "string" ||
        dom.position !== i + 1 || tw.media_key !== dom.media_key) {
      return { verdict: "delete", reason: "media_key_mismatch", position: i + 1 };
    }
  }
  const ids = tweetMedia.map(m => m.id_str);
  if (new Set(ids).size !== ids.length) return { verdict: "delete", reason: "duplicate_media_ids" };
  const have = Array.isArray(provenIds) && provenIds.length === count && provenIds.every(id => typeof id === "string" && id);
  if (have) {
    const sorted = list => [...list].sort().join("");
    if (sorted(ids) === sorted(provenIds)) return { verdict: "pass", proof: "stable_media_ids", strength: "strong" };
    return { verdict: "delete", reason: "media_id_mismatch" };
  }
  // 媒体复用或会话缺失时拿不到完整 ID:弱核验只剩数量+公开媒体键,
  // 强保证下不静默通过,按删除处理;显式弱核验策略才标记 verification_weak。
  if (weakPolicy === "weak_pass") return { verdict: "pass", proof: "weak_media_keys", strength: "weak" };
  return { verdict: "delete", reason: "strong_ids_unavailable" };
}

// 从 X 帖子 JSON(TweetDetail / CreateTweet 响应)里按显示顺序提取媒体列表。
// 只认目标推文本体的 extended_entities.media:详情响应里还带着回复链
// 的其他推文,「第一条含媒体的」可能是别人的回复——必须按永久链接
// 数值状态 ID 锁定(rest_id/id_str 皆可),锁不到或解析不到结构返回
// null,没有证据比半个证据安全。每项给出 id_str 与 media_url_https
// 的文件名媒体键。
function extractTweetMedia(json, statusId) {
  try {
    const items = (legacy) => {
      if (!legacy || !legacy.length) return null;
      if (!legacy.every(m => typeof m.id_str === "string" && typeof m.media_url_https === "string")) return null;
      const mapped = legacy.map(m => {
        const match = m.media_url_https.match(/\/media\/([A-Za-z0-9_-]{4,64})(?:[/.?]|$)/);
        return match ? { id_str: m.id_str, media_key: match[1] } : null;
      });
      return mapped.every(Boolean) ? mapped : null;
    };
    const seen = new Set();
    const candidates = [];
    const walk = (node) => {
      if (!node || typeof node !== "object" || seen.has(node) || candidates.length > 8) return;
      seen.add(node);
      const legacy = node.extended_entities && Array.isArray(node.extended_entities.media)
        ? node.extended_entities.media : null;
      if (legacy) {
        const restId = typeof node.rest_id === "string" ? node.rest_id
          : (node.legacy && typeof node.legacy.id_str === "string" ? node.legacy.id_str : null);
        candidates.push({ restId, legacy });
      }
      if (Array.isArray(node)) { for (const child of node) walk(child); }
      else { for (const key of Object.keys(node)) { if (key !== "extended_entities") walk(node[key]); } }
    };
    walk(json);
    if (!candidates.length) return null;
    // 有状态 ID 时必须精确锁定本体;候选不唯一又锁不到就是歧义,不给半个证据。
    if (typeof statusId === "string" && statusId) {
      const hit = candidates.filter(cd => cd.restId === statusId);
      if (hit.length !== 1) return null;
      return items(hit[0].legacy);
    }
    if (candidates.length !== 1) return null;
    return items(candidates[0].legacy);
  } catch { return null; }
}


// ---- 上传链路证据（Issue #256 第二迭代,2026-12-30）----
// 动机:段2实机取证——FINALIZE 双发、全 2xx、media_id 下发,但 X 客户端
// 对 2.3MB PNG 的 FINALIZE URL 根本不带 original_md5(md5_sessions=0),
// 纯 md5 会话绑定对该类上传永远不可能成立。链路证据把取证面拓宽:
//   - 参数双通道解析:URL query 与 POST 表单体同权(X 客户端两种都用过);
//   - INIT 响应体携带 media_id_string,把 INIT(total_bytes+media_type)
//     与后续 FINALIZE 的 media_id 缝成一条链;
//   - md5 优先、字节对位兜底:FINALIZE 带 md5 按 md5 绑,不带则按
//     INIT 的精确字节数+MIME 与审定图对位;
//   - 异步处理裁决:FINALIZE 响应 processing_info 与 STATUS 轮询终态
//     逐链归并,「上传完成」以服务端处理终局为准而非 FINALIZE 到达。
//
// entries: [{url, postData?, responseStatus?, responseBody?, at?}]
//   postData/responseBody 由 capture 截断供给,APPEND 二进制永不进入。
// 输出 {chains, contradictions}。chain 形态:
//   {media_id, total_bytes, media_type, init_at,
//    finalize: {at, status, original_md5, processing_state, body_seen}|null,
//    status_checks: [{state, at}], processing, last_activity_at}
// processing 五态:
//   complete  FINALIZE 响应无 processing_info——同步终局
//   succeeded 任一响应(FINALIZE/STATUS)显式 succeeded
//   pending   见过 pending/in_progress 且无终局
//   failed    任一响应显式 failed——硬失败
//   unknown   FINALIZE 响应体缺位,证据不完整
function collectUploadChains(entries) {
  const chains = new Map();
  const orphanInits = [];
  const contradictions = [];
  const parseParams = (url, postData) => {
    const out = {};
    try { for (const [k, v] of new URL(url).searchParams) out[k] = v; } catch {}
    if (typeof postData === "string" && postData && postData.length <= 8192) {
      try { for (const [k, v] of new URLSearchParams(postData)) if (!(k in out)) out[k] = v; } catch {}
    }
    return out;
  };
  const parseBody = (responseBody) => {
    if (typeof responseBody !== "string" || !responseBody) return null;
    try { return JSON.parse(responseBody); } catch { return null; }
  };
  const chainFor = (mediaId) => {
    if (!chains.has(mediaId)) chains.set(mediaId, {
      media_id: mediaId, total_bytes: null, media_type: null, init_at: null,
      finalize: null, status_checks: [], processing: "unknown", last_activity_at: 0,
    });
    return chains.get(mediaId);
  };
  const touch = (chain, at) => { if (typeof at === "number" && at > chain.last_activity_at) chain.last_activity_at = at; };
  for (const entry of entries || []) {
    const url = typeof entry === "string" ? entry : entry?.url;
    if (typeof url !== "string") continue;
    let host;
    try { host = new URL(url).hostname; } catch { continue; }
    if (!/(^|\.)upload\.x\.com$/.test(host) && host !== "upload.twitter.com") continue;
    const params = parseParams(url, entry?.postData);
    const command = params.command || "";
    const at = typeof entry?.at === "number" ? entry.at : 0;
    const body = parseBody(entry?.responseBody);
    if (command === "INIT") {
      const mediaId = body && (body.media_id_string || (body.media_id != null ? String(body.media_id) : null));
      if (!mediaId) {
        // INIT 响应体缺位:字节证据先收孤儿位,循环后按唯一性缝合——
        // 恰恰一个孤儿 INIT 且恰恰一条链缺字节证据时归属无歧义。
        const totalBytes = Number(params.total_bytes);
        if (Number.isSafeInteger(totalBytes) && totalBytes > 0)
          orphanInits.push({ total_bytes: totalBytes, media_type: params.media_type || "", at });
        continue;
      }
      const chain = chainFor(mediaId);
      const totalBytes = Number(params.total_bytes);
      if (Number.isSafeInteger(totalBytes) && totalBytes > 0) {
        if (chain.total_bytes !== null && chain.total_bytes !== totalBytes)
          contradictions.push({ kind: "init_bytes_conflict", media_id: mediaId });
        chain.total_bytes = totalBytes;
      }
      if (params.media_type) {
        if (chain.media_type !== null && chain.media_type !== params.media_type)
          contradictions.push({ kind: "init_media_type_conflict", media_id: mediaId });
        chain.media_type = params.media_type;
      }
      if (at && (!chain.init_at || at < chain.init_at)) chain.init_at = at;
      touch(chain, at);
    } else if (command === "FINALIZE") {
      const mediaId = params.media_id || "";
      if (!/^\d{4,32}$/.test(mediaId)) continue;
      const chain = chainFor(mediaId);
      const md5 = (params.original_md5 || "").toLowerCase();
      const validMd5 = /^[0-9a-f]{32}$/.test(md5) ? md5 : null;
      const processingState = body && body.processing_info && typeof body.processing_info.state === "string"
        ? body.processing_info.state : null;
      const status = typeof entry?.responseStatus === "number" ? entry.responseStatus : null;
      const seen = { at, status, original_md5: validMd5, processing_state: processingState, body_seen: body !== null };
      // 双发/重试按内容归并:冲突的 md5 是脏数据,矛盾记录后整条链不可信。
      if (!chain.finalize) chain.finalize = seen;
      else {
        if (chain.finalize.original_md5 && validMd5 && chain.finalize.original_md5 !== validMd5)
          contradictions.push({ kind: "finalize_md5_conflict", media_id: mediaId });
        if (!chain.finalize.original_md5 && validMd5) chain.finalize.original_md5 = validMd5;
        if (processingState) chain.finalize.processing_state = processingState;
        if (body !== null) chain.finalize.body_seen = true;
        if (typeof status === "number" && status >= 200 && status < 300) chain.finalize.status = status;
        if (at && at > (chain.finalize.at || 0)) chain.finalize.at = at;
      }
      touch(chain, at);
    } else if (command === "STATUS") {
      const mediaId = params.media_id || "";
      if (!/^\d{4,32}$/.test(mediaId)) continue;
      const chain = chainFor(mediaId);
      const state = body && body.processing_info && typeof body.processing_info.state === "string"
        ? body.processing_info.state : null;
      chain.status_checks.push({ state, at });
      touch(chain, at);
    }
  }
  // 孤儿 INIT 缝合:恰恰一个孤儿且恰恰一条链缺字节证据时归属无歧义;
  // 多孤儿或多链保持证据缺口,字节链绑不上即失败关闭,绝不猜测。
  if (orphanInits.length === 1) {
    const incomplete = [...chains.values()].filter(c => c.total_bytes === null);
    if (incomplete.length === 1) {
      incomplete[0].total_bytes = orphanInits[0].total_bytes;
      if (!incomplete[0].media_type && orphanInits[0].media_type) incomplete[0].media_type = orphanInits[0].media_type;
      if (orphanInits[0].at && (!incomplete[0].init_at || orphanInits[0].at < incomplete[0].init_at))
        incomplete[0].init_at = orphanInits[0].at;
    }
  }
  for (const chain of chains.values()) {
    const states = [];
    if (chain.finalize && chain.finalize.processing_state) states.push(chain.finalize.processing_state);
    for (const check of chain.status_checks) if (check.state) states.push(check.state);
    if (states.includes("failed")) chain.processing = "failed";
    else if (states.includes("succeeded")) chain.processing = "succeeded";
    else if (chain.finalize && chain.finalize.body_seen && !chain.finalize.processing_state) chain.processing = "complete";
    else if (states.includes("pending") || states.includes("in_progress")) chain.processing = "pending";
    else chain.processing = "unknown";
  }
  return { chains: [...chains.values()], contradictions };
}

// 逐位绑定(链路版):approved 是冻结包有序审定图 [{md5, bytes_len, mime}],
// chains 来自 collectUploadChains。匹配规则:
//   链 finalize 带 md5 → 按 md5 对位(强链,与初代会话绑定同权);
//   链无 md5 → 按 INIT 精确字节数+MIME 对位(字节链)。
// 一图一链、链全部被消费、media_id 互不相同才 all_bound。
// 字节完全相同(同 md5)的图组内对调无可观察差异,按组配齐;
// 不同 md5 的图若字节数+MIME 撞车,无 md5 链对两者都是候选——
// 归属歧义失败关闭,绝不拣一个放行。
function bindChains(approved, chains) {
  const count = approved.length;
  const list = chains || [];
  // 组:同 md5 的审定图互为可换位。组签名冲突(字节+mime 相同但 md5 不同)
  // 使字节链归属歧义——这些组只允许 md5 强链。
  const groups = new Map();
  approved.forEach((img, i) => {
    if (!groups.has(img.md5)) groups.set(img.md5, { positions: [], bytes_len: img.bytes_len, mime: img.mime });
    groups.get(img.md5).positions.push(i);
  });
  const signatureCount = new Map();
  for (const g of groups.values()) {
    const sig = g.bytes_len + "|" + g.mime;
    signatureCount.set(sig, (signatureCount.get(sig) || 0) + 1);
  }
  const chainCandidates = list.map((chain) => {
    const cands = new Set();
    groups.forEach((g, md5) => {
      const strong = chain.finalize && chain.finalize.original_md5 && chain.finalize.original_md5 === md5;
      const byteMatch = !(chain.finalize && chain.finalize.original_md5) &&
        chain.total_bytes === g.bytes_len && chain.media_type === g.mime &&
        signatureCount.get(g.bytes_len + "|" + g.mime) === 1;
      if (strong || byteMatch) for (const pos of g.positions) cands.add(pos);
    });
    return { chain, cands };
  });
  // 传播指派:唯一候选的链/位先行,配不了就按组对称性整组配齐。
  const assigned = new Array(count).fill(null);
  const usedChains = new Set();
  let progress = true;
  while (progress) {
    progress = false;
    for (const { chain, cands } of chainCandidates) {
      if (usedChains.has(chain.media_id)) continue;
      const free = [...cands].filter(p => !assigned[p]);
      if (free.length === 1) {
        assigned[free[0]] = chain;
        usedChains.add(chain.media_id);
        progress = true;
      }
    }
    if (progress) continue;
    // 对称整组:组内位置数与候选链数相等且候选链同集,字节相同对调无差异。
    groups.forEach((g) => {
      if (progress) return;
      const freePositions = g.positions.filter(p => !assigned[p]);
      if (!freePositions.length) return;
      const avail = chainCandidates.filter(({ chain, cands }) =>
        !usedChains.has(chain.media_id) && [...cands].some(p => freePositions.includes(p)));
      if (avail.length === freePositions.length && avail.length > 0 &&
          avail.every(({ cands }) => freePositions.every(p => cands.has(p)))) {
        avail.forEach(({ chain }, k) => {
          assigned[freePositions[k]] = chain;
          usedChains.add(chain.media_id);
        });
        progress = true;
      }
    });
  }
  const positions = assigned.map((chain, i) => chain
    ? { position: i + 1, media_id: chain.media_id, bound: true,
        chain: chain.finalize && chain.finalize.original_md5 ? "upload_chain_md5" : "upload_chain_bytes",
        processing: chain.processing }
    : { position: i + 1, media_id: null, bound: false, reason: "no_upload_chain" });
  const extras = list.filter(c => !usedChains.has(c.media_id)).map(c => c.media_id);
  const allBound = positions.every(p => p.bound) && extras.length === 0 &&
    new Set(positions.map(p => p.media_id)).size === count;
  return { positions, all_bound: allBound, extra_sessions: extras };
}


// 上传链路证据的有界副本：逐请求命令/参数/状态/响应体截断——回执
// 需要能复盘 INIT→FINALIZE 协议全谱，但 APPEND 与二进制永不进表。
// 短帖与长文/线程车道共用同一形状，避免各分支证据字段漂移。
function compactUploadEvidence(entries) {
  if (!Array.isArray(entries)) return null;
  const compactUrl = (url) => {
    try {
      const u = new URL(url);
      return u.pathname + "?" + [...u.searchParams.entries()]
        .filter(([k]) => ["command", "media_id", "total_bytes", "media_type", "original_md5", "segment_index"].includes(k))
        .map(([k, v]) => k + "=" + v).join("&");
    } catch { return String(url || "").slice(0, 160); }
  };
  // APPEND 是分片二进制通道,请求体绝不进回执;INIT/FINALIZE 是服务端
  // 复核链路的必需证据,优先于 STATUS/其他补充条目。再按 JSON 字节预算
  // 截尾——这层证据是诊断,不允许把 finish receipt 顶破服务端存档帽。
  const critical = [];
  const supplemental = [];
  for (const e of entries) {
    if ((e.command || "") === "APPEND") continue;
    (["INIT", "FINALIZE"].includes(e.command) ? critical : supplemental).push(e);
  }
  const out = [];
  let budget = 12000;
  for (const e of critical.concat(supplemental)) {
    const item = {
      command: e.command || null,
      at: e.at || 0,
      url: compactUrl(e.url).slice(0, 240),
      postData: typeof e.postData === "string" ? e.postData.slice(0, 240) : null,
      status: e.responseStatus ?? null,
      body: typeof e.responseBody === "string" ? e.responseBody.slice(0, 320) : null,
      body_error: e.bodyError || null,
    };
    const cost = JSON.stringify(item).length + 1;
    if (cost > budget) break;
    out.push(item);
    budget -= cost;
    if (out.length >= 24) break;
  }
  return out;
}

const uploadBindApi = { md5hex, collectUploadSessions, bindPositions, decidePublicOrderV2, extractTweetMedia, evaluateMediaProof, collectUploadChains, bindChains, compactUploadEvidence };
if (typeof module !== "undefined" && module.exports) module.exports = uploadBindApi;
if (typeof globalThis !== "undefined") globalThis.YangmaoUploadBind = uploadBindApi;
