// 部署换装戳印脚本:把 BUILD_ID 写进候选扩展目录,值=UTC 时间戳+内容短摘要。
// 时间戳保证两次换装永不重名,内容摘要让审收方能核对戳印与文件一致;
// 戳印时以占位值(dev-unstamped)参与哈希,验证方按同法重算。
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

const dir = process.argv[2];
if (!dir) { console.error("usage: node xmedia-stamp.mjs <extension-dir>"); process.exit(1); }
const fp = path.join(dir, "background.js");
let src = fs.readFileSync(fp, "utf8");
const m = src.match(/const BUILD_ID = "([^"]*)";/);
if (!m) { console.error("BUILD_ID const not found"); process.exit(1); }
// 哈希输入:参与运行的扩展文件集,各自以占位 id 归一化
const FILES = ["background.js", "ordered-proof.js", "upload-bind.js"];
const h = crypto.createHash("sha256");
for (const f of FILES) {
  let text = fs.readFileSync(path.join(dir, f), "utf8");
  text = text.replace(/const BUILD_ID = "[^"]*";/, 'const BUILD_ID = "dev-unstamped";');
  h.update(f + "\0" + text + "\0");
}
const short = h.digest("hex").slice(0, 12);
const utc = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "").replace("T", "-");
const buildId = `${utc}+${short}`;
src = src.replace(/const BUILD_ID = "[^"]*";/, `const BUILD_ID = "${buildId}";`);
fs.writeFileSync(fp, src);
console.log(buildId);
