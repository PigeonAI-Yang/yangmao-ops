// B-014 + pub-02 离线仿真驱动器：七个场景各跑一遍真实 publish-article.mjs
// （mock 只在模块加载层替换，发布链本体逐字节未改），断言退出码与证据形状。
// 全程零真实 X 请求、零真实浏览器——故障场景绝不拿真稿试（12-14 幂等闸双帖事故教训）。
//
// 2026-12-15 探针化重写（pub-02 修复验收）：
//   装期服务端核对从「编辑标签整页 reload 回读」换成「一次性探针标签水合回读」。
//   核心回归断言：装稿完成后编辑标签 reload 次数必须为 0（mock 进程内记账，
//   退出时落盘 evidence/mock-state-<tag>.json，本驱动器读回断言）——
//   pub-02 事故的破坏机制就是 reload 编辑标签，新设计必须一次都不发生。
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const IMPORT_HOOK = pathToFileURL(join(HERE, "mock-register.mjs")).href;
const COVER_SRC = join(ROOT, "harness-quote-test", "cover-21x9.png");

const NOTE = `---
title: B014离线仿真测试稿
cover: images/cover-21x9.png
---

第一段仿真正文内容

第二段仿真正文内容

![仿真插图](images/fig1.png)

第三段仿真正文收尾
`;

function setupFixture(name) {
  const dir = join(HERE, "fixture-" + name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "images"), { recursive: true });
  writeFileSync(join(dir, "note.md"), NOTE, "utf8");
  copyFileSync(COVER_SRC, join(dir, "images", "cover-21x9.png"));
  copyFileSync(COVER_SRC, join(dir, "images", "fig1.png"));
  return dir;
}

function readEvidence(dir) {
  const evDir = join(dir, "publish-evidence");
  if (!existsSync(evDir)) return null;
  const files = readdirSync(evDir).filter(f => f.endsWith(".json")).sort();
  if (!files.length) return null;
  return JSON.parse(readFileSync(join(evDir, files[files.length - 1]), "utf8"));
}

// mock 进程退出时落盘的内部记账（编辑标签 reload 次数/探针水合轮数等）
function readMockState(tag) {
  const fp = join(HERE, "evidence", `mock-state-${tag}.json`);
  if (!existsSync(fp)) return null;
  try { return JSON.parse(readFileSync(fp, "utf8")); } catch { return null; }
}

// 清掉上一轮跑的记账残档，防止陈旧文件冒充本轮证据
for (const f of readdirSync(join(HERE, "evidence")).filter(f => f.startsWith("mock-state-"))) {
  rmSync(join(HERE, "evidence", f), { force: true });
}

function runScenario(name, scenarioOverride) {
  const dir = setupFixture(name);
  const r = spawnSync(process.execPath, [
    "--import", IMPORT_HOOK,
    join(ROOT, "publish-article.mjs"),
    join(dir, "note.md"),
    "--mode", "harness", "--label", name, "--no-quote", "--settle", "0",
  ], {
    encoding: "utf8",
    timeout: 300000,
    env: { ...process.env, B014_SCENARIO: scenarioOverride || name, B014_TAG: name },
    cwd: ROOT,
  });
  const ev = readEvidence(dir);
  const mock = readMockState(name);
  return { name, status: r.status, error: r.error ? String(r.error) : null, stdout: r.stdout || "", stderr: (r.stderr || "").slice(-800), evidence: ev, mock };
}

function stepNames(ev) { return ev && ev.steps ? ev.steps.map(s => s.name) : []; }

const checks = [];
function check(name, cond, detail) {
  checks.push({ name, pass: !!cond, detail: detail || "" });
}

// ═══ P1 persist_ok：服务端即刻齐全 → 一轮探针通过进发布（正常路径）═══
console.log("═══ 场景 persist_ok（P1）：服务端即刻齐全，一轮探针通过 ═══");
const ok1 = runScenario("persist_ok");
console.log(`exit=${ok1.status} tail=${ok1.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const steps = stepNames(ok1.evidence);
  const probe = ok1.evidence && ok1.evidence.steps.find(s => s.name === "server_probe_readback");
  const cv = ok1.evidence && ok1.evidence.steps.find(s => s.name === "client_verify");
  const lc = ok1.evidence && ok1.evidence.steps.find(s => s.name === "live_cover");
  check("P1 persist_ok: 退出码 0", ok1.status === 0, `exit=${ok1.status}`);
  check("P1 persist_ok: 客户端早筛先跑且通过", cv && cv.missing === 0 && cv.title_ok === true, cv ? JSON.stringify(cv).slice(0, 120) : "无 client_verify 步骤");
  check("P1 persist_ok: 探针一轮命中（服务端即刻齐全不该重试）", probe && probe.ok === true && probe.tries.length === 1, probe ? `tries=${probe.tries.length}` : "无探针步骤");
  check("P1 persist_ok: verify.cover_ok=true 且证据类型 server_probe_readback", ok1.evidence && ok1.evidence.verify && ok1.evidence.verify.cover_ok === true && ok1.evidence.verify.cover_evidence === "server_probe_readback", ok1.evidence && JSON.stringify(ok1.evidence.verify).slice(0, 200));
  check("P1 persist_ok: 发布后实读在网封面确认", lc && lc.confirmed === true && lc.coverBeforeTitle === true, lc ? `coverUrl=${lc.coverUrl}` : "无 live_cover 步骤");
  check("P1 persist_ok: 全链收官（发布+清理删除验证）", steps.includes("publish") && steps.includes("cleanup") && ok1.evidence.cleanup_verified === true, `steps=${steps.join(",")}`);
  check("P1 persist_ok: 编辑标签装稿完成后零 reload（核心回归）", ok1.mock && ok1.mock.editorReloadsPostLoad === 0, ok1.mock ? `reloads=${ok1.mock.editorReloadsPostLoad}` : "无 mock 记账");
  check("P1 persist_ok: 探针标签无残留（开几个关几个）", ok1.mock && ok1.mock.probeLeaks === 0 && ok1.mock.probeOpens === 1, ok1.mock ? `opens=${ok1.mock.probeOpens} leaks=${ok1.mock.probeLeaks}` : "无 mock 记账");
}

// ═══ P2 lag：服务端持久化滞后 → 探针重试后通过，编辑标签全程零 reload ═══
console.log("═══ 场景 lag（P2）：服务端滞后，第 1-2 轮 missing、第 3 轮齐全 ═══");
const lag1 = runScenario("lag");
console.log(`exit=${lag1.status} tail=${lag1.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const steps = stepNames(lag1.evidence);
  const probe = lag1.evidence && lag1.evidence.steps.find(s => s.name === "server_probe_readback");
  check("P2 lag: 退出码 0（滞后不是失败，重试后应通过）", lag1.status === 0, `exit=${lag1.status}`);
  check("P2 lag: 探针重试后命中（tries>=2 且前几轮有 missing）",
    probe && probe.ok === true && probe.tries.length >= 2 && probe.tries.slice(0, -1).some(t => (t.missing || 0) > 0 || t.hasCover === false),
    probe ? JSON.stringify(probe.tries).slice(0, 200) : "无探针步骤");
  check("P2 lag: 编辑标签装稿完成后零 reload（pub-02 核心回归断言）",
    lag1.mock && lag1.mock.editorReloadsPostLoad === 0,
    lag1.mock ? `editorReloadsPostLoad=${lag1.mock.editorReloadsPostLoad} reload日志=${JSON.stringify(lag1.mock.editorReloadLog)}` : "无 mock 记账——无法证明零 reload");
  check("P2 lag: 探针标签无残留", lag1.mock && lag1.mock.probeLeaks === 0, lag1.mock ? `leaks=${lag1.mock.probeLeaks}` : "无 mock 记账");
  check("P2 lag: 走到了发布", steps.includes("publish"), `steps=${steps.join(",")}`);
}

// ═══ P3 persist_fail：服务端持久化彻底失败 → fail 且不发帖 ═══
console.log("═══ 场景 persist_fail（P3）：文本/封面永不上服务端，探针全轮 missing ═══");
const fail1 = runScenario("persist_fail");
console.log(`exit=${fail1.status} tail=${fail1.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const steps = stepNames(fail1.evidence);
  const probe = fail1.evidence && fail1.evidence.steps.find(s => s.name === "server_probe_readback");
  check("P3 persist_fail: 非零退出", fail1.status === 1, `exit=${fail1.status}`);
  check("P3 persist_fail: 死在 verify 阶段", fail1.evidence && fail1.evidence.stage === "verify", `stage=${fail1.evidence && fail1.evidence.stage}`);
  check("P3 persist_fail: 失败原因以 content_not_persisted_server_side 开头", fail1.evidence && (fail1.evidence.reason || "").startsWith("content_not_persisted_server_side"), fail1.evidence && (fail1.evidence.reason || "").slice(0, 80));
  check("P3 persist_fail: 探针确实打满 4 轮且轮轮 missing", probe && probe.ok === false && probe.tries.length === 4 && probe.tries.every(t => (t.missing || 0) > 0), probe ? `tries=${probe.tries.length}` : "无探针步骤");
  check("P3 persist_fail: 从未走到发布（不许带病发帖）", !steps.includes("publish"), `steps=${steps.join(",")}`);
  check("P3 persist_fail: 编辑标签零 reload（失败不再销毁草稿）", fail1.mock && fail1.mock.editorReloadsPostLoad === 0, fail1.mock ? `reloads=${fail1.mock.editorReloadsPostLoad}` : "无 mock 记账");
  check("P3 persist_fail: 探针标签无残留", fail1.mock && fail1.mock.probeLeaks === 0, fail1.mock ? `leaks=${fail1.mock.probeLeaks}` : "无 mock 记账");
}

// ═══ P4 partial_fail：客户端有封面服务端无封面（B-014 回归）═══
console.log("═══ 场景 partial_fail（P4）：文本齐全但封面永不上服务端 ═══");
const part1 = runScenario("partial_fail");
console.log(`exit=${part1.status} tail=${part1.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const steps = stepNames(part1.evidence);
  const probe = part1.evidence && part1.evidence.steps.find(s => s.name === "server_probe_readback");
  check("P4 partial_fail: 非零退出", part1.status === 1, `exit=${part1.status}`);
  check("P4 partial_fail: 死在 verify 阶段且以 content_not_persisted_server_side 开头",
    part1.evidence && part1.evidence.stage === "verify" && (part1.evidence.reason || "").startsWith("content_not_persisted_server_side"),
    part1.evidence && `${part1.evidence.stage}/${(part1.evidence.reason || "").slice(0, 60)}`);
  check("P4 partial_fail: 探针轮轮文本齐全但 hasCover=false（B-014 事故签名复刻）",
    probe && probe.tries.length === 4 && probe.tries.every(t => t.hasCover === false && t.missing === 0),
    probe ? JSON.stringify(probe.tries).slice(0, 200) : "无探针步骤");
  check("P4 partial_fail: 从未走到发布", !steps.includes("publish"), `steps=${steps.join(",")}`);
  check("P4 partial_fail: 编辑标签零 reload", part1.mock && part1.mock.editorReloadsPostLoad === 0, part1.mock ? `reloads=${part1.mock.editorReloadsPostLoad}` : "无 mock 记账");
}

// ═══ live_drop：草稿有封面但发布后在网无封面（发布后实读闸门）═══
console.log("═══ 场景 live_drop：发布后封面掉落（发布后实读闸门）═══");
const drop1 = runScenario("live_drop");
console.log(`exit=${drop1.status} tail=${drop1.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const steps = stepNames(drop1.evidence);
  const lc = drop1.evidence && drop1.evidence.steps.find(s => s.name === "live_cover");
  check("live_drop: 非零退出", drop1.status === 1, `exit=${drop1.status}`);
  check("live_drop: 走完了发布（装期探针证据齐全，装期闸不该误伤）", steps.includes("publish"), `steps=${steps.join(",")}`);
  check("live_drop: 发布后实读抓到封面缺失", lc && lc.confirmed === false && lc.coverBeforeTitle === false, lc ? `confirmed=${lc.confirmed}` : "无 live_cover 步骤");
  check("live_drop: 定罪为 missing_live", drop1.evidence && drop1.evidence.cover_defect === "missing_live", drop1.evidence && drop1.evidence.cover_defect);
  check("live_drop: 终态 ok=false（不许靠删稿洗绿）", drop1.evidence && drop1.evidence.ok === false, `ok=${drop1.evidence && drop1.evidence.ok}`);
}

// ═══ live_drop_prod：生产模式封面缺陷 → 台账照写 + 退出码 7 ═══
console.log("═══ 场景 live_drop_prod：生产模式封面缺陷 → 台账照写 + 退出码 7 ═══");
const dropProd = (() => {
  const dir = setupFixture("live_drop_prod");
  const tmpDb = join(dir, "ops-copy.sqlite3");
  copyFileSync("J:/PigeonYang/yangmao-ops/state/ops.sqlite3", tmpDb);
  // 发布链按设计把 ledger-payload/outcome 写在 cwd（tools 根），备份既有文件跑完恢复
  const bak = {};
  for (const f of ["ledger-payload.json", "ledger-outcome.json"]) {
    try { bak[f] = readFileSync(join(ROOT, f)); } catch { bak[f] = null; }
  }
  const r = spawnSync(process.execPath, [
    "--import", IMPORT_HOOK,
    join(ROOT, "publish-article.mjs"),
    join(dir, "note.md"),
    "--mode", "production", "--label", "live_drop_prod", "--no-quote", "--settle", "0",
    "--fact", "B014SIM", "--day", "2099-01-01", "--digest", "simdigest", "--rev", "1", "--task", "999999001",
    "--db", tmpDb,
  ], {
    encoding: "utf8",
    timeout: 300000,
    env: { ...process.env, B014_SCENARIO: "live_drop", B014_TAG: "live_drop_prod" },
    cwd: ROOT,
  });
  for (const [f, buf] of Object.entries(bak)) {
    try { if (buf) writeFileSync(join(ROOT, f), buf); } catch { /* 尽力恢复 */ }
  }
  return { r, ev: readEvidence(dir), tmpDb, mock: readMockState("live_drop_prod") };
})();
console.log(`exit=${dropProd.r.status} tail=${dropProd.r.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const ev = dropProd.ev;
  check("live_drop_prod: 退出码 7（封面缺陷专用）", dropProd.r.status === 7, `exit=${dropProd.r.status}`);
  check("live_drop_prod: 终态 ok=false 且定罪 missing_live", ev && ev.ok === false && ev.cover_defect === "missing_live", ev && `ok=${ev.ok} defect=${ev.cover_defect}`);
  const ledgerRow = (() => {
    try {
      const out = spawnSync("python", ["-X", "utf8", "-c",
        "import sqlite3,json,sys;c=sqlite3.connect(sys.argv[1]);r=c.execute(\"select state,post,carrier from x_local_dispatch where day='2099-01-01' and fact='B014SIM' and channel='x_article'\").fetchone();print(json.dumps({'state':r[0],'post':r[1],'carrier':r[2]} if r else None))",
        dropProd.tmpDb], { encoding: "utf8" });
      return JSON.parse((out.stdout || "").trim() || "null");
    } catch (e) { return { error: String(e).slice(0, 100) }; }
  })();
  check("live_drop_prod: 台账照写保住幂等闸（post 已落账，重跑会被发前闸拒发）",
    ledgerRow && ledgerRow.post === "2132429999999999002" && ledgerRow.carrier === "x-article-publish-shell",
    JSON.stringify(ledgerRow));
  const outcomeCover = (() => {
    try {
      const out = spawnSync("python", ["-X", "utf8", "-c",
        "import sqlite3,json,sys;c=sqlite3.connect(sys.argv[1]);r=c.execute(\"select outcome from x_local_dispatch where day='2099-01-01' and fact='B014SIM' and channel='x_article'\").fetchone();print(json.loads(r[0])['public_media']['cover'] if r else 'none')",
        dropProd.tmpDb], { encoding: "utf8" });
      return (out.stdout || "").trim();
    } catch (e) { return "error"; }
  })();
  check("live_drop_prod: 台账 outcome 如实记录封面缺陷 missing_live",
    outcomeCover === "missing_live", `outcome.public_media.cover=${outcomeCover}`);
}

// ═══ unreadable_cover：封面文件缺失（同源静默降级堵口）═══
console.log("═══ 场景 unreadable_cover：封面文件缺失 ═══");
const unread = (() => {
  const dir = join(HERE, "fixture-unreadable_cover");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "images"), { recursive: true });
  writeFileSync(join(dir, "note.md"), NOTE, "utf8");  // 故意不拷 cover-21x9.png
  const r = spawnSync(process.execPath, [
    "--import", IMPORT_HOOK,
    join(ROOT, "publish-article.mjs"),
    join(dir, "note.md"),
    "--mode", "harness", "--label", "unreadable_cover", "--no-quote", "--settle", "0",
  ], {
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, B014_SCENARIO: "persist_ok", B014_TAG: "unreadable_cover" },
    cwd: ROOT,
  });
  return { r, ev: readEvidence(dir) };
})();
console.log(`exit=${unread.r.status} tail=${unread.r.stdout.trim().split("\n").slice(-2).join(" | ")}`);
{
  check("unreadable_cover: 非零退出", unread.r.status === 1, `exit=${unread.r.status}`);
  check("unreadable_cover: 死在 load 阶段且指名封面文件 unreadable",
    unread.ev && unread.ev.stage === "load" && /cover_file_unreadable/.test(unread.ev.reason || ""),
    unread.ev && `${unread.ev.stage}/${unread.ev.reason}`);
  check("unreadable_cover: 从未发布", unread.ev && !stepNames(unread.ev).includes("publish"), "");
}

mkdirSync(join(HERE, "evidence"), { recursive: true });
const report = {
  at: new Date().toISOString(),
  checks,
  allPass: checks.every(c => c.pass),
  scenarios: ["persist_ok", "lag", "persist_fail", "partial_fail", "live_drop", "live_drop_prod", "unreadable_cover"].map(n => {
    const r = { persist_ok: ok1, lag: lag1, persist_fail: fail1, partial_fail: part1, live_drop: drop1, live_drop_prod: { status: dropProd.r.status, evidence: dropProd.ev }, unreadable_cover: { status: unread.r.status, evidence: unread.ev } }[n];
    return { name: n, exit: r.status, evidence_steps: stepNames(r.evidence), ok: r.evidence ? r.evidence.ok : null, stage: r.evidence ? r.evidence.stage : null, cover_defect: r.evidence ? r.evidence.cover_defect || null : null };
  }),
};
writeFileSync(join(HERE, "evidence", "harness-cover-report.json"), JSON.stringify(report, null, 1));
console.log("\n═══ 场景-结果矩阵 ═══");
for (const c of checks) console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name}${c.pass ? "" : "  — " + c.detail}`);
console.log(`报告落盘 harness-cover/evidence/harness-cover-report.json，总判：${report.allPass ? "ALL PASS" : "有FAIL"}`);
process.exit(report.allPass ? 0 : 1);