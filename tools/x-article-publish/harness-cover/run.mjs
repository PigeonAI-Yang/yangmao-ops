// B-014 离线仿真驱动器：三个场景各跑一遍真实 publish-article.mjs（mock 只在模块加载层替换，
// 发布链本体逐字节未改），断言退出码与证据形状，输出场景-结果矩阵。
// 全程零真实 X 请求、零真实浏览器——故障场景绝不拿真稿试（12-14 幂等闸双帖事故教训）。
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const files = readdirSync(evDir).filter(f => f.endsWith(".json")).sort();
  if (!files.length) return null;
  return JSON.parse(readFileSync(join(evDir, files[files.length - 1]), "utf8"));
}

function runScenario(name) {
  const dir = setupFixture(name);
  const r = spawnSync(process.execPath, [
    "--import", IMPORT_HOOK,
    join(ROOT, "publish-article.mjs"),
    join(dir, "note.md"),
    "--mode", "harness", "--label", name, "--no-quote", "--settle", "0",
  ], {
    encoding: "utf8",
    timeout: 300000,
    env: { ...process.env, B014_SCENARIO: name },
    cwd: ROOT,
  });
  const ev = readEvidence(dir);
  return { name, status: r.status, error: r.error ? String(r.error) : null, stdout: r.stdout || "", stderr: (r.stderr || "").slice(-800), evidence: ev };
}

function stepNames(ev) { return ev && ev.steps ? ev.steps.map(s => s.name) : []; }

const checks = [];
function check(name, cond, detail) {
  checks.push({ name, pass: !!cond, detail: detail || "" });
}

console.log("═══ 场景 persist_fail：服务端封面保存静默失败（事故复刻）═══");
const fail1 = runScenario("persist_fail");
console.log(`exit=${fail1.status} tail=${fail1.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const steps = stepNames(fail1.evidence);
  const rb = fail1.evidence && fail1.evidence.steps.find(s => s.name === "cover_server_readback");
  check("persist_fail: 非零退出", fail1.status === 1, `exit=${fail1.status}`);
  check("persist_fail: 死在 verify 阶段", fail1.evidence && fail1.evidence.stage === "verify", `stage=${fail1.evidence && fail1.evidence.stage}`);
  check("persist_fail: 失败原因指名服务端未持久化", fail1.evidence && /cover_not_persisted_server_side/.test(fail1.evidence.reason || ""), fail1.evidence && fail1.evidence.reason);
  check("persist_fail: reload 回读确曾多次尝试", rb && rb.ok === false && rb.tries.length >= 2, rb ? `tries=${rb.tries.length}` : "无回读步骤");
  check("persist_fail: 从未走到发布（事故核心：不许带病发帖）", !steps.includes("publish"), `steps=${steps.join(",")}`);
}

console.log("═══ 场景 persist_ok：封面持久化成功（正常发布路径）═══");
const ok1 = runScenario("persist_ok");
console.log(`exit=${ok1.status} tail=${ok1.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const steps = stepNames(ok1.evidence);
  const rb = ok1.evidence && ok1.evidence.steps.find(s => s.name === "cover_server_readback");
  const lc = ok1.evidence && ok1.evidence.steps.find(s => s.name === "live_cover");
  check("persist_ok: 退出码 0", ok1.status === 0, `exit=${ok1.status}`);
  check("persist_ok: 装期 reload 回读拿到服务端封面证据", rb && rb.ok === true, rb ? `tries=${rb.tries.length}` : "无回读步骤");
  check("persist_ok: verify.cover_ok=true 且证据类型为 server_reload_readback", ok1.evidence && ok1.evidence.verify && ok1.evidence.verify.cover_ok === true && ok1.evidence.verify.cover_evidence === "server_reload_readback", ok1.evidence && JSON.stringify(ok1.evidence.verify));
  check("persist_ok: 发布后实读在网封面确认", lc && lc.confirmed === true && lc.coverBeforeTitle === true, lc ? `coverUrl=${lc.coverUrl}` : "无 live_cover 步骤");
  check("persist_ok: 全链收官（发布+清理删除验证）", steps.includes("publish") && steps.includes("cleanup") && ok1.evidence.cleanup_verified === true, `steps=${steps.join(",")}`);
}

console.log("═══ 场景 live_drop：草稿有封面但发布后在网无封面（发布后实读闸门）═══");
const drop1 = runScenario("live_drop");
console.log(`exit=${drop1.status} tail=${drop1.stdout.trim().split("\n").slice(-3).join(" | ")}`);
{
  const steps = stepNames(drop1.evidence);
  const lc = drop1.evidence && drop1.evidence.steps.find(s => s.name === "live_cover");
  check("live_drop: 非零退出", drop1.status === 1, `exit=${drop1.status}`);
  check("live_drop: 走完了发布（装期证据齐全，装期闸不该误伤）", steps.includes("publish"), `steps=${steps.join(",")}`);
  check("live_drop: 发布后实读抓到封面缺失", lc && lc.confirmed === false && lc.coverBeforeTitle === false, lc ? `confirmed=${lc.confirmed}` : "无 live_cover 步骤");
  check("live_drop: 定罪为 missing_live", drop1.evidence && drop1.evidence.cover_defect === "missing_live", drop1.evidence && drop1.evidence.cover_defect);
  check("live_drop: 终态 ok=false（不许靠删稿洗绿）", drop1.evidence && drop1.evidence.ok === false, `ok=${drop1.evidence && drop1.evidence.ok}`);
}

// 生产形状场景：--mode production + 临时台账库（ops.sqlite3 文件级拷贝，零生产影响）。
// 验收的是 B-014 最关键的收官语义：封面核验失败时台账照写（保幂等闸防双发）、退出码 7。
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
    env: { ...process.env, B014_SCENARIO: "live_drop" },
    cwd: ROOT,
  });
  for (const [f, buf] of Object.entries(bak)) {
    try { if (buf) writeFileSync(join(ROOT, f), buf); } catch { /* 尽力恢复 */ }
  }
  return { r, ev: readEvidence(dir), tmpDb };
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

// 封面文件缺失场景：note 声明了封面但文件读不出——旧链静默按无封面发且 cover_ok 恒 true，
// 新链必须在装稿前就死。
console.log("═══ 场景 unreadable_cover：封面文件缺失（同源静默降级堵口）═══");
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
    env: { ...process.env, B014_SCENARIO: "persist_ok" },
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
  scenarios: ["persist_fail", "persist_ok", "live_drop", "live_drop_prod", "unreadable_cover"].map(n => {
    const r = { persist_fail: fail1, persist_ok: ok1, live_drop: drop1, live_drop_prod: { status: dropProd.r.status, evidence: dropProd.ev }, unreadable_cover: { status: unread.r.status, evidence: unread.ev } }[n];
    return { name: n, exit: r.status, evidence_steps: stepNames(r.evidence), ok: r.evidence ? r.evidence.ok : null, stage: r.evidence ? r.evidence.stage : null, cover_defect: r.evidence ? r.evidence.cover_defect || null : null };
  }),
};
writeFileSync(join(HERE, "evidence", "harness-cover-report.json"), JSON.stringify(report, null, 1));
console.log("\n═══ 场景-结果矩阵 ═══");
for (const c of checks) console.log(`${c.pass ? "PASS" : "FAIL"}  ${c.name}${c.pass ? "" : "  — " + c.detail}`);
console.log(`报告落盘 harness-cover/evidence/harness-cover-report.json，总判：${report.allPass ? "ALL PASS" : "有FAIL"}`);
process.exit(report.allPass ? 0 : 1);
