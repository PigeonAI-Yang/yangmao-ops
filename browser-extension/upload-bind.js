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


const uploadBindApi = { md5hex, collectUploadSessions, bindPositions, decidePublicOrderV2, extractTweetMedia, evaluateMediaProof };
if (typeof module !== "undefined" && module.exports) module.exports = uploadBindApi;
if (typeof globalThis !== "undefined") globalThis.YangmaoUploadBind = uploadBindApi;
