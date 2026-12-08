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
console.log(`upload-bind-check: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

