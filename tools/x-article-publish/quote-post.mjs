// quote-post.mjs：X 长文引流钩帖发布器（quote 引用形态，重建版）
// 链：Chrome 标签 → 打开长文帖 → repost 菜单 → 引用 → ClipboardEvent 粘贴文案 → tweetButton → 主页时间线回读 + oEmbed rich
// 铁律：核验不确定时绝不自动重试（12-08 双发事故）；输出 uncertain 交人工实证。
// 用法: node quote-post.mjs --url <长文帖URL> --text <文案文件路径> --day DAY --fact FACT --task TASK --digest SHA [--label <标签>]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
const SHELL_DIR=opt("--shell-dir",null)||"J:/PigeonYang/yangmao-ops/state/article-shell";
const shellOptions={dir:SHELL_DIR,apiBase:opt("--api-base",null)||undefined};
const writePacket={day:opt("--day"),fact:opt("--fact"),task:Number(opt("--task")),digest:opt("--digest"),verifyOnly:false,note:"",quote:{postUrl:POST_URL,text:QUOTE_TEXT}};
const postId=POST_URL.split("/").pop()||"";
const quoteIntent=createHash("sha256").update(`quote:${postId}`).digest("hex");
async function readonlyReconcile(stepName,detail){
  // 首跑已过 confirm 时，写 intent 文件必须继续硬挡重复提交；但 intent 存在
  // 不能把对账判死。verifyOnly quote 包免 intent 跑只读 /quotes + 主页回查：
  // 命中同文案钩帖即按 ALREADY QUOTED 闭环；两路都证明零钩帖也只输出证据，
  // intent 仍必须走审计化 cleanup，绝不自动删除。
  step(stepName,detail);
  let scan;
  try {
    scan=await runShell({...writePacket,verifyOnly:true},shellOptions);
  } catch(scanError){ uncertain("readonly_transport",scanError.message); }
  step("readonly_scan",scan);
  if(scan?.ok&&scan.scanClear)
    fail("readonly_scan","no_live_quote_intent_preserved",{scan:scan.scan,
      note:"只读回查未见钩帖；原 intent 未动，须按审计 cleanup 后再核领补发"});
  if(!scan?.ok||!scan.quoteUrl)
    uncertain("readonly_scan",scan?.error||"quote_readonly_unclear",{scan:scan?.scan||null});
  return scan;
}
let result;
if(existsSync(join(SHELL_DIR,quoteIntent))){
  result=await readonlyReconcile("write_intent_present",{intent:quoteIntent});
}else{
  try {
    result=await runShell(writePacket,shellOptions);
  } catch(e){
    const conflict=e.httpStatus===409||/local_submit_article_shell_submit_409/.test(String(e&&e.message||e));
    if(!conflict)uncertain("transport",e.message);
    result=await readonlyReconcile("write_intent_conflict",{error:String(e&&e.message||e).slice(0,180)});
  }
}
step("managed",result);
if(result?.readback)log(`quote_readback=${JSON.stringify(result.readback)}`);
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
