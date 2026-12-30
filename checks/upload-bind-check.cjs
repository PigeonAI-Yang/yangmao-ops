// upload-bind 离线检查:MD5 对表、会话收集去重、逐位内容绑定、
// 重复图组配对、矛盾拒绝、公开回读三重核验、状态 ID 作用域。任何一条不过即退出码非零。
const crypto = require("crypto");
const path = require("path");
const bind = require(path.join(__dirname, "upload-bind.cjs"));

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; } else { failed++; console.log("FAIL: " + name); }
}
function md5Node(buf) { return crypto.createHash("md5").update(buf).digest("hex"); }

// 1. MD5 正确性:空、短、长、非对齐长度、真实大小图片级字节。
const cases = [new Uint8Array(0), new Uint8Array([1]), new Uint8Array([97, 98, 99]),
  crypto.randomBytes(55), crypto.randomBytes(56), crypto.randomBytes(64),
  crypto.randomBytes(119), crypto.randomBytes(128), crypto.randomBytes(205904)];
for (let i = 0; i < cases.length; i++) {
  check("md5_case_" + i, bind.md5hex(cases[i]) === md5Node(Buffer.from(cases[i])));
}
check("md5_abc_known", bind.md5hex(new Uint8Array([97, 98, 99])) === "900150983cd24fb0d6963f7d28e17f72");

// 2. 会话归并:去重、过滤非法、双通道同事实。
const file1 = crypto.randomBytes(230778), file2 = crypto.randomBytes(360473);
const md5a = md5Node(file1), md5b = md5Node(file2);
const reqs = [
  { url: `https://upload.x.com/i/media/upload.json?command=INIT&total_bytes=230778&media_type=image%2Fpng&media_category=tweet_image` },
  { url: `https://upload.x.com/i/media/upload.json?command=APPEND&media_id=2129079278390464512&segment_index=0` },
  { url: `https://upload.x.com/i/media/upload.json?command=FINALIZE&media_id=2129079278390464512&original_md5=${md5a}` },
  { url: `https://upload.x.com/i/media/upload.json?command=FINALIZE&media_id=2129079278390464512&original_md5=${md5a}` }, // 双通道重复
  { url: `https://upload.x.com/i/media/upload.json?command=FINALIZE&media_id=2129079278407241728&original_md5=${md5b}` },
  { url: `https://x.com/i/api/graphql/xyz/TweetDetail` }, // 无关流量
];
const collected = bind.collectUploadSessions(reqs);
check("sessions_count", collected.sessions.length === 2);
check("session_a", collected.sessions.some(s => s.media_id === "2129079278390464512" && s.original_md5 === md5a));
check("session_b", collected.sessions.some(s => s.media_id === "2129079278407241728" && s.original_md5 === md5b));

// 3. 逐位绑定:正常两图。
const approved2 = [
  { id: "sha_a", mime: "image/png", bytes: file1.length, md5: md5a },
  { id: "sha_b", mime: "image/png", bytes: file2.length, md5: md5b },
];
const normal = bind.bindPositions(approved2, collected.sessions);
check("bind_all", normal.all_bound === true);
check("bind_pos1", normal.positions[0].media_id === "2129079278390464512");
check("bind_pos2", normal.positions[1].media_id === "2129079278407241728");
check("bind_chain_name", normal.positions[0].chain === "upload_session_md5");

// 4. 上传顺序颠倒不影响绑定(按内容归位)。
const reversed = bind.bindPositions(approved2, [...collected.sessions].reverse());
check("bind_order_irrelevant", reversed.all_bound && reversed.positions[0].media_id === "2129079278390464512");

// 5. 缺一张图的会话:失败关闭。
const missing = bind.bindPositions(approved2, collected.sessions.filter(s => s.media_id === "2129079278390464512"));
check("missing_not_bound", missing.all_bound === false);
check("missing_reason", missing.positions[1].reason === "no_upload_session");

// 6. 额外会话(审定外的上传):失败关闭。
const extra = bind.bindPositions(approved2, [...collected.sessions, { media_id: "2129079278410000000", original_md5: md5Node(crypto.randomBytes(1000)) }]);
check("extra_not_bound", extra.all_bound === false);
check("extra_listed", extra.extra_sessions.includes("2129079278410000000"));

// 7. md5 被换(图被替换):失败关闭。
const swapped = bind.bindPositions(approved2, [{ media_id: "2129079278390464512", original_md5: md5b }, { media_id: "2129079278407241728", original_md5: md5b }]);
check("md5_swapped_fails", swapped.all_bound === false);

// 8. 重复图组:两张字节相同的图占两位,需要两个不同媒体 ID,配齐即绑定。
const approvedDup = [
  { id: "sha_a", mime: "image/png", bytes: file1.length, md5: md5a },
  { id: "sha_a", mime: "image/png", bytes: file1.length, md5: md5a },
  { id: "sha_b", mime: "image/png", bytes: file2.length, md5: md5b },
];
const dupSessions = [{ media_id: "2129079278390464512", original_md5: md5a }, { media_id: "2129079278399999999", original_md5: md5a }, { media_id: "2129079278407241728", original_md5: md5b }];
const dupBound = bind.bindPositions(approvedDup, dupSessions);
check("dup_all_bound", dupBound.all_bound === true);
check("dup_distinct", new Set(dupBound.positions.map(p => p.media_id)).size === 3);
// 重复图只来一个会话:失败关闭。
const dupShort = bind.bindPositions(approvedDup, dupSessions.filter(s => s.media_id !== "2129079278399999999"));
check("dup_short_fails", dupShort.all_bound === false);

// 9. 公开回读三重核验。
const dom = [
  { position: 1, loaded: true, media_key: "HYtk793b0AAL1tj" },
  { position: 2, loaded: true, media_key: "HYvx83BbUAAaNhk" },
];
const tweetMedia = [
  { id_str: "2129079278390464512", media_key: "HYtk793b0AAL1tj" },
  { id_str: "2129079278407241728", media_key: "HYvx83BbUAAaNhk" },
];
check("public_ok", bind.decidePublicOrderV2(dom, tweetMedia, ["2129079278390464512", "2129079278407241728"], 2).order_proof === "stable_media_ids");
check("public_order_flip", bind.decidePublicOrderV2(dom, tweetMedia, ["2129079278407241728", "2129079278390464512"], 2).order_proof === "unproven");
check("public_key_mismatch", bind.decidePublicOrderV2([{ position: 1, loaded: true, media_key: "HYzzzzzzzzzzzzz" }, dom[1]], tweetMedia, ["2129079278390464512", "2129079278407241728"], 2).order_proof === "unproven");
check("public_count", bind.decidePublicOrderV2(dom.slice(0, 1), tweetMedia, ["2129079278390464512", "2129079278407241728"], 2).order_proof === "unproven");
check("public_unloaded", bind.decidePublicOrderV2([{ position: 1, loaded: false, media_key: "HYtk793b0AAL1tj" }, dom[1]], tweetMedia, ["2129079278390464512", "2129079278407241728"], 2).order_proof === "unproven");

// 10. 帖子 JSON 提取:嵌套结构里找 extended_entities。
const tweetJson = { data: { tweetResult: { result: { legacy: { extended_entities: { media: [
  { id_str: "2129079278390464512", media_url_https: "https://pbs.twimg.com/media/HYtk793b0AAL1tj.jpg" },
  { id_str: "2129079278407241728", media_url_https: "https://pbs.twimg.com/media/HYvx83BbUAAaNhk.jpg" },
] } } } } } };
const extracted = bind.extractTweetMedia(tweetJson);
check("extract_len", extracted && extracted.length === 2);
check("extract_ids", extracted && extracted[0].id_str === "2129079278390464512" && extracted[1].media_key === "HYvx83BbUAAaNhk");
check("extract_null", bind.extractTweetMedia({ data: {} }) === null);


// 11. 状态 ID 作用域:TweetDetail 回复链里别人的媒体绝不能当成本帖证据。
{
  const own={rest_id:"100",extended_entities:{media:[{id_str:"11",media_url_https:"https://pbs.twimg.com/media/AAAAAAA"}]}};
  const reply={rest_id:"200",extended_entities:{media:[{id_str:"22",media_url_https:"https://pbs.twimg.com/media/BBBBBBB"}]}};
  const detail={data:{threaded_conversation:{instructions:[{entries:[{content:{itemContent:{tweet_results:{result:own}}}},{content:{itemContent:{tweet_results:{result:reply}}}}]}]}}};
  const locked=bind.extractTweetMedia(detail,"100");
  check("scope_target_exact",locked&&locked.length===1&&locked[0].id_str==="11"&&locked[0].media_key==="AAAAAAA");
  check("scope_miss_null",bind.extractTweetMedia(detail,"999")===null);
  check("scope_ambiguous_null",bind.extractTweetMedia(detail,null)===null);
  const single={data:{tweet_results:{result:{rest_id:"100",extended_entities:{media:[{id_str:"11",media_url_https:"https://pbs.twimg.com/media/AAAAAAA"}]}}}}};
  const fb=bind.extractTweetMedia(single,null);
  check("scope_single_fallback",fb&&fb.length===1&&fb[0].id_str==="11");
  check("scope_wrong_id_null",bind.extractTweetMedia(single,"200")===null);
}
// 12. 上传链路证据（Issue #256 第二迭代）：INIT 响应缝链、md5/POST 表单
// 双通道、字节对位兜底、异步处理五态、孤儿 INIT 唯一缝合。
{
  const up = "https://upload.x.com/i/media/upload.json?";
  const mid = "2138092702449426432";
  const len = 2371309;
  const md5x = "a".repeat(32);
  const initBody = JSON.stringify({ media_id_string: mid, media_id: Number(mid), size: len });
  const finImgBody = JSON.stringify({ media_id_string: mid, image: { image_type: "image/png", w: 1, h: 1 } });
  const mkInit = (at) => ({ url: up + "command=INIT&total_bytes=" + len + "&media_type=image%2Fpng", command: "INIT", at, responseStatus: 200, responseBody: initBody });
  const mkFin = (at, extra) => ({ url: up + "command=FINALIZE&media_id=" + mid, command: "FINALIZE", at, responseStatus: 200, responseBody: finImgBody, ...extra });

  // 12a. 生产实测形态：FINALIZE 双发、URL 无 md5、INIT 响应缝链——字节绑定成立。
  const prod = bind.collectUploadChains([
    mkInit(1000),
    { url: up + "command=APPEND&media_id=" + mid + "&segment_index=0", command: "APPEND", at: 1500, responseStatus: 204 },
    mkFin(4837), mkFin(4841),
  ]);
  check("chain_single", prod.chains.length === 1);
  check("chain_init_stitched", prod.chains[0].total_bytes === len && prod.chains[0].media_type === "image/png");
  check("chain_finalize_merged", prod.chains[0].finalize && prod.chains[0].finalize.status === 200);
  check("chain_sync_complete", prod.chains[0].processing === "complete");
  check("chain_no_contradiction", prod.contradictions.length === 0);
  const bindByte = bind.bindChains([{ md5: md5x, bytes_len: len, mime: "image/png" }], prod.chains);
  check("bytechain_bound", bindByte.all_bound === true && bindByte.positions[0].media_id === mid);
  check("bytechain_proof_bytes", bindByte.positions[0].chain === "upload_chain_bytes");

  // 12b. POST 表单带 md5:强链路径,proof 记 md5。
  const withPost = bind.collectUploadChains([mkInit(1000), mkFin(2000, { postData: "original_md5=" + md5x })]);
  check("postform_md5_parsed", withPost.chains[0].finalize.original_md5 === md5x);
  const bindMd5 = bind.bindChains([{ md5: md5x, bytes_len: len, mime: "image/png" }], withPost.chains);
  check("md5chain_bound", bindMd5.all_bound === true && bindMd5.positions[0].chain === "upload_chain_md5");

  // 12c. md5 不匹配:链是审定外上传——extra 失败关闭。
  const mismatch = bind.bindChains([{ md5: "b".repeat(32), bytes_len: len, mime: "image/png" }], withPost.chains);
  check("md5_mismatch_unbound", mismatch.all_bound === false);
  // 注意:md5 链不匹配时字节路径也被 md5 存在所抑制——有 md5 的链只认 md5。

  // 12d. 异步处理:pending→succeeded→failed 五态裁决。
  const pending = bind.collectUploadChains([mkInit(1000),
    mkFin(2000, { responseBody: JSON.stringify({ processing_info: { state: "pending", check_after_secs: 2 } }) })]);
  check("proc_pending", pending.chains[0].processing === "pending");
  const succeeded = bind.collectUploadChains([mkInit(1000),
    mkFin(2000, { responseBody: JSON.stringify({ processing_info: { state: "pending" } }) }),
    { url: up + "command=STATUS&media_id=" + mid, command: "STATUS", at: 4000, responseStatus: 200,
      responseBody: JSON.stringify({ processing_info: { state: "succeeded" } }) }]);
  check("proc_succeeded", succeeded.chains[0].processing === "succeeded");
  check("proc_status_recorded", succeeded.chains[0].status_checks.length === 1);
  const failedState = bind.collectUploadChains([mkInit(1000), mkFin(2000),
    { url: up + "command=STATUS&media_id=" + mid, command: "STATUS", at: 4000, responseStatus: 200,
      responseBody: JSON.stringify({ processing_info: { state: "failed" } }) }]);
  check("proc_failed", failedState.chains[0].processing === "failed");

  // 12e. FINALIZE 响应体缺位:unknown(等静默兜底,不是 complete)。
  const noBody = bind.collectUploadChains([mkInit(1000), mkFin(2000, { responseBody: null })]);
  check("proc_unknown_no_body", noBody.chains[0].processing === "unknown");

  // 12f. 孤儿 INIT:恰恰一个孤儿+恰恰一条缺字节链时缝合。
  const orphan = bind.collectUploadChains([
    { url: up + "command=INIT&total_bytes=" + len + "&media_type=image%2Fpng", command: "INIT", at: 1000, responseStatus: null, responseBody: null },
    mkFin(2000),
  ]);
  check("orphan_stitched", orphan.chains.length === 1 && orphan.chains[0].total_bytes === len);
  const orphanBound = bind.bindChains([{ md5: md5x, bytes_len: len, mime: "image/png" }], orphan.chains);
  check("orphan_bytechain_bound", orphanBound.all_bound === true);

  // 12g. 字节数不符:绑不上。
  const wrongBytes = bind.bindChains([{ md5: md5x, bytes_len: len + 1, mime: "image/png" }], prod.chains);
  check("bytechain_wrong_bytes_unbound", wrongBytes.all_bound === false);

  // 12h. 额外链失败关闭:审定 1 图却有 2 条链。
  const mid2 = "2138092702449426433";
  const twoChains = bind.collectUploadChains([
    mkInit(1000), mkFin(2000),
    { url: up + "command=INIT&total_bytes=" + len + "&media_type=image%2Fpng", command: "INIT", at: 1100, responseStatus: 200,
      responseBody: JSON.stringify({ media_id_string: mid2 }) },
    { url: up + "command=FINALIZE&media_id=" + mid2, command: "FINALIZE", at: 2100, responseStatus: 200, responseBody: finImgBody },
  ]);
  check("two_chains_collected", twoChains.chains.length === 2);
  const extraBind = bind.bindChains([{ md5: md5x, bytes_len: len, mime: "image/png" }], twoChains.chains);
  check("extra_chain_fails_closed", extraBind.all_bound === false && extraBind.extra_sessions.length === 1);

  // 12i. md5 冲突:同一 media_id 两个不同 md5 是脏数据。
  const conflict = bind.collectUploadChains([
    mkFin(2000, { postData: "original_md5=" + md5x }),
    { url: up + "command=FINALIZE&media_id=" + mid + "&original_md5=" + "c".repeat(32), command: "FINALIZE", at: 2100, responseStatus: 200, responseBody: finImgBody },
  ]);
  check("md5_conflict_recorded", conflict.contradictions.some(c => c.kind === "finalize_md5_conflict"));
}
console.log(`upload-bind-check: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

