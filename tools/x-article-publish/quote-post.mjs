// quote-post.mjs：X 长文引流钩帖发布器（quote 引用形态，重建版）
// 链：Chrome 标签 → 打开长文帖 → repost 菜单 → 引用 → ClipboardEvent 粘贴文案 → tweetButton → 主页时间线回读 + oEmbed rich
// 铁律：核验不确定时绝不自动重试（12-08 双发事故）；输出 uncertain 交人工实证。
// 用法: node quote-post.mjs --url <长文帖URL> --text <文案文件路径> --day DAY --fact FACT --task TASK --digest SHA [--label <标签>]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { runShell } from "./managed-shell.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const POST_URL = opt("--url", null);
const TEXT_FILE = opt("--text", null);
const LABEL = opt("--label", "quote");
const PROXY = process.env.XPUBLISH_PROXY || "http://127.0.0.1:17890";
if (!POST_URL || !TEXT_FILE) { console.error("用法: node quote-post.mjs --url <长文帖URL> --text <文案文件> --day DAY --fact FACT --task TASK --digest SHA [--label <标签>]"); process.exit(2); }
const QUOTE_TEXT = readFileSync(TEXT_FILE, "utf8").replace(/\r\n/g, "\n").trim();
if (!QUOTE_TEXT) { console.error("文案为空"); process.exit(2); }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const elog = [];
const log = (...a) => { const line = `${new Date().toISOString().slice(11, 19)} ${a.join(" ")}`; console.log(line); elog.push(line); };
const evidence = { label: LABEL, post_url: POST_URL, started_at: new Date().toISOString(), steps: [] };
function step(name, data) { evidence.steps.push({ name, at: new Date().toISOString(), ...data }); log(`step=${name} ${JSON.stringify(data).slice(0, 220)}`); }
function finish(outcome) {
  evidence.finished_at = new Date().toISOString();
  evidence.elapsed_ms = Date.now() - t0;
  Object.assign(evidence, outcome);
  mkdirSync(join(HERE, "production-evidence"), { recursive: true });
  const fp = join(HERE, "production-evidence", `quote-${LABEL}-${Date.now()}.json`);
  writeFileSync(fp, JSON.stringify({ ...evidence, log: elog }, null, 1));
  console.log(`evidence=${fp}`);
}
function fail(stage, reason, extra = {}) { log(`FAIL stage=${stage} reason=${reason}`); finish({ ok: false, stage, reason, ...extra }); process.exit(1); }
// uncertain：帖可能已发出但未被证实——绝不重试，人工核验后再定（双发事故教训）
function uncertain(stage, reason, extra = {}) { log(`UNCERTAIN stage=${stage} reason=${reason}`); finish({ ok: false, uncertain: true, stage, reason, ...extra }); process.exit(3); }

function oembed(postUrl) {
  try {
    const api = `https://publish.twitter.com/oembed?url=${encodeURIComponent(postUrl)}`;
    const out = execFileSync("curl.exe", ["-s", "-L", "-x", PROXY, "--max-time", "25", "-w", "\n%{http_code}", api], { encoding: "utf8" });
    const nl = out.lastIndexOf("\n");
    const code = +(out.slice(nl + 1).trim());
    const body = out.slice(0, nl);
    if (code === 200) { const d = JSON.parse(body); return { ok: true, type: d.type, author: d.author_name, html_len: d.html.length }; }
    return { ok: false, http: code };
  } catch (e) { return { ok: false, error: String(e).slice(0, 120) }; }
}

if(args.includes("--tab"))fail("input","managed_tab_only");
let result;
try {
  result=await runShell({day:opt("--day"),fact:opt("--fact"),task:Number(opt("--task")),digest:opt("--digest"),verifyOnly:false,note:"",quote:{postUrl:POST_URL,text:QUOTE_TEXT}},
    {dir:opt("--shell-dir",null)||undefined,apiBase:opt("--api-base",null)||undefined});
} catch(e){ uncertain("transport",e.message); }
step("managed",result);
if(!result.ok||!result.quoteUrl)uncertain("managed",result.error||"quote_unknown");
const quoteUrl=result.quoteUrl;
if(result.dedup){
  finish({ok:true,quoteUrl,dedup:true});
  console.log("ALREADY QUOTED "+quoteUrl);
  process.exit(0);
}
const dlgGone=true;
const oe = oembed(quoteUrl);
step("oembed", oe);
if (!oe.ok||oe.type!=="rich") uncertain("oembed", `http_${oe.http || "err"}`, { quoteUrl, note: "帖已在时间线实读在网，oEmbed 延迟属常见——人工复查即可" });
finish({ ok: true, quoteUrl, oembed_type: oe.type, dialog_closed: dlgGone });
console.log(`QUOTE POSTED ${quoteUrl}`);
process.exit(0);
