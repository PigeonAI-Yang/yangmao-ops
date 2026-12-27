#!/usr/bin/env node
// article-shell 过期 intent 清理的本地维护入口（受管诊断/释放）。
// 只走 /api/article-shell 的 local CLI 通道（X-YM-Local-Shell），浏览器
// 扩展无法触发；服务端只释放「确认失败且过期、无活跃 SLOT、无成功回执、
// 有人工依据」的 intent；未知提交默认保留，只有维护员显式
// --allow-uncertain 并提供人工核实依据时才经审计释放。
//
// 用法：
//   node cleanup-intent.mjs --intent-key "quote:2133618836264059244" --dry-run
//   node cleanup-intent.mjs --intent-key "article:2026-12-17:<fact>" \
//        --attest "已在 X 主页核实无此帖" [--min-age-sec 86400] [--caller 名字]
//   node cleanup-intent.mjs --packet packet.json --attest "..."   # 与 submit 同构 packet
//   历史「点击结果未知」键另需 --allow-uncertain；成功回执/派发记录仍硬拒。
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const intentKey = opt("--intent-key", null);
const packetPath = opt("--packet", null);
const dryRun = args.includes("--dry-run");
const allowUncertain = args.includes("--allow-uncertain");
const attest = opt("--attest", null);
const minAgeSec = Number(opt("--min-age-sec", "86400"));
const caller = opt("--caller", "local-maintenance");
if ((intentKey ? 1 : 0) + (packetPath ? 1 : 0) !== 1 || !Number.isFinite(minAgeSec)) {
  console.error("用法: node cleanup-intent.mjs (--intent-key <quote:ID|article:DAY:FACT> | --packet <file>) [--dry-run] [--attest <依据>] [--min-age-sec N] [--caller <名>] [--allow-uncertain]");
  process.exit(2);
}
if (!dryRun && !attest) {
  console.error("真释放必须 --attest 记录人工核实依据；先用 --dry-run 诊断。");
  process.exit(2);
}
const body = {
  action: "cleanup",
  key: randomBytes(32).toString("hex"),
  dryRun,
  minAgeSec,
  caller,
};
if (attest) body.attest = attest;
if (allowUncertain) body.allowUncertain = true;
if (intentKey) body.intentKey = intentKey;
else body.packet = JSON.parse(readFileSync(packetPath, "utf8"));
try {
  const response = await fetch("http://127.0.0.1:8774/api/article-shell", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", "X-YM-Local-Shell": "1" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  console.log(JSON.stringify({ http: response.status, ...data }, null, 1));
  const settled = response.ok && ["released", "already_released", "not_found", "dry_run"].includes(data.reason);
  process.exit(settled ? 0 : 3);
} catch (e) {
  console.error("cleanup transport: " + (e && e.message ? e.message : e));
  process.exit(1);
}
