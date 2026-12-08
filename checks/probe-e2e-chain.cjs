// 端到端离线链回归:用 2026-12-05 真实 X 发帖器探针(probe4)的网络
// 流量驱动完整证据链——会话收集去重、md5 逐位绑定(含乱序上传)、
// 提交门升级。探针数据是历史实证快照,不依赖任何在线服务。
// 任何一条不过即退出码非零。
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const bind = require(path.join(__dirname, "upload-bind.cjs"));
const proof = require(path.join(__dirname, "ordered-proof.cjs"));

let passed = 0, failed = 0;
function check(name, ok) { if (ok) passed++; else { failed++; console.log("FAIL", name); } }

const probeDir = "J:/PigeonYang/yangmao-ops/target/xmedia-probe";
const probePath = path.join(probeDir, "probe4-result.json");
if (!fs.existsSync(probePath)) {
  console.log("probe4 data absent on this machine; module-level tests cover the chain");
  process.exit(0);
}
const j = JSON.parse(fs.readFileSync(probePath, "utf8"));
const reqs = j.network.filter(r => r.kind === "request" && /upload\.x\.com\/i\/media\/upload\.json\?/.test(r.url || ""));
check("raw_requests_present", reqs.length === 12);

const collected = bind.collectUploadSessions(reqs);
const sessions = collected.sessions;
check("dedupe_two_sessions", sessions.length === 2);

const a = fs.readFileSync(path.join(probeDir, "probe-c.jpg"));
const b = fs.readFileSync(path.join(probeDir, "probe-d.jpg"));
const sha = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const md5 = bytes => crypto.createHash("md5").update(bytes).digest("hex");
const positions = [
  { position: 1, id: sha(a), mime: "image/jpeg", bytes: a.length },
  { position: 2, id: sha(b), mime: "image/jpeg", bytes: b.length },
];
const hitA = sessions.filter(s => s.original_md5 === md5(a));
const hitB = sessions.filter(s => s.original_md5 === md5(b));
check("server_side_pairing_unique", hitA.length === 1 && hitB.length === 1 && hitA[0].media_id !== hitB[0].media_id);

const approved = positions.map((p, i) => ({ position: p.position, id: p.id, mime: p.mime, bytes_len: p.bytes, md5: md5(i === 0 ? a : b) }));
const binding = bind.bindPositions(approved, sessions);
check("client_binding_complete", binding.all_bound === true);
check("order_independent_content_binding",
  binding.positions[0].media_id === hitA[0].media_id && binding.positions[1].media_id === hitB[0].media_id);

const tiles = positions.map(p => ({ position: p.position, proof: "blob_sha", media_id: null, aspect: 1.0, loaded: true, source_sha256: p.id, chain: null }));
for (const tl of tiles) {
  const hit = binding.positions[tl.position - 1];
  if (hit && hit.bound) { tl.chain = "upload_session_md5"; tl.media_id = hit.media_id; }
}
check("submit_gate_passes", proof.canSubmitOrdered({ tiles }, 2) === true);

const partial = bind.bindPositions(approved, sessions.slice(0, 1));
check("partial_upload_blocks", partial.all_bound === false);

console.log("probe-e2e-chain: " + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
