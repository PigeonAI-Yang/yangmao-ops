const { execSync } = require("child_process");
const fs = require("fs");
// 从生产库读真实正文,过真实正则与标签核验逻辑
const sqlite = execSync("python -c \"import sqlite3,json;db=sqlite3.connect(r'J:\\PigeonYang\\yangmao-ops\\state\\ops.sqlite3');print(json.dumps([json.loads(r[0])['body'] for r in db.execute('SELECT package FROM browser_extension_jobs WHERE id IN (6,8,9) ORDER BY id')],ensure_ascii=True))\"", { encoding: "utf8" });
const bodies = JSON.parse(sqlite.trim());
const linkRe = /https?:\/\/[^\s<>"'“”‘’，。；！？、）]+|(?<![\w@./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?::\d+)?(?:\/[^\s<>"'“”‘’，。；！？、）]*)?(?![\w-])/gi;
const webUrl = raw => {
  try {
    if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) return null;
    const url = new URL(raw);
    return !url.username && !url.password ? url : null;
  } catch { return null; }
};
bodies.forEach((body, idx) => {
  const approved = [...new Set(body.match(linkRe) || [])];
  console.log(`job ${[6,8,9][idx]}: approved links =`, JSON.stringify(approved));
  // 模拟标签核验:X 渲染的隐藏全文标签 = 裸域名原文(剥 scheme 后)
  for (const literal of approved) {
    const bare = literal.replace(/^https?:\/\//i, "");
    const label = bare; // X 展示剥 scheme,隐藏全文 = bare
    if (label !== label.trim() || /\s/.test(label)) { console.log("  FAIL whitespace in label"); continue; }
    const target = webUrl(/^https?:\/\//i.test(label) ? label : "https://" + label);
    // matchingLink 逻辑
    const explicit = /^https?:\/\//i.test(literal);
    const want = webUrl(explicit ? literal : target.protocol + "//" + literal);
    const hit = want && want.href === target.href;
    console.log(`  ${literal} -> target=${target.href} want=${want.href} match=${hit}`);
  }
});
