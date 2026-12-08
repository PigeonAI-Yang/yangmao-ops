#!/usr/bin/env node
// 验收 harness：连续 10 篇测试草稿全自动发布+oEmbed+删除，逐篇落账。
// 硬止损：任何一篇「发布成功但 oEmbed 失败」或「删稿失败」立即中止。
// 单篇普通 FAIL（verify 未过等）不中止，记为实例失败继续。
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, "test-note.md");
const WORK = join(HERE, "harness-runs");
mkdirSync(WORK, { recursive: true });

const base = readFileSync(SRC, "utf8");
const results = [];
let aborted = false;

for (let n = 1; n <= 10 && !aborted; n++) {
  // 最小变体：标题加编号（CTO 批准），正文不动
  const variant = base.replace(/^# /, `# 【验证${String(n).padStart(2, "0")}】`);
  const notePath = join(WORK, `note-${String(n).padStart(2, "0")}.md`);
  writeFileSync(notePath, variant);
  const t0 = Date.now();
  let r;
  try {
    const out = execFileSync("node", [join(HERE, "publish-article.mjs"), notePath, "--mode", "harness", "--label", `h${n}`, "--tab", (process.env.HARNESS_TAB || "71D725A8")], { encoding: "utf8", timeout: 600000 });
    r = { n, ok: true, out: out.slice(-400) };
  } catch (e) {
    const out = (e.stdout || "") + (e.stderr || "");
    r = { n, ok: false, out: out.slice(-600) };
  }
  r.elapsed_s = Math.round((Date.now() - t0) / 1000);
  // 提取关键事实
  const pubMatch = r.out.match(/PUBLISH\+CLEANUP OK (https:\/\/\S+)/);
  const unverMatch = r.out.match(/CLEANUP UNVERIFIED/);
  const evMatch = r.out.match(/evidence=(\S+)/);
  r.post = pubMatch ? pubMatch[1] : null;
  r.evidence = evMatch ? evMatch[1] : null;
  r.cleanup_unverified = !!unverMatch;
  results.push(r);
  console.log(`=== ${n}/10 ${r.ok ? "OK" : "FAIL"} ${r.elapsed_s}s ${r.post || ""}`);
  // 硬止损判定（以证据 JSON 为准：控制台文本被截断不可靠——实例1教训）
  if (r.evidence) {
    try {
      const ev = JSON.parse(readFileSync(r.evidence, "utf8"));
      const wentPublic = !!ev.postUrl;
      if (wentPublic && !ev.ok) aborted = true;   // 发布成功但 oEmbed/清理失败=号上留垃圾
    } catch {}
  }
  // 篇间喘息，避免平台速率异样
  if (!aborted && n < 10) { console.log("  (篇间 20s 喘息)"); execFileSync("node", ["-e", "setTimeout(()=>{},20000)"], { timeout: 25000 }); }
}

writeFileSync(join(WORK, "harness-report.json"), JSON.stringify(results, null, 1));
const passed = results.filter(x => x.ok).length;
console.log(`\nHARNESS ${passed}/10 ${passed === 10 && !aborted ? "PASS" : "FAIL"}${aborted ? " (硬止损中止)" : ""}`);
process.exit(passed === 10 && !aborted ? 0 : 1);
