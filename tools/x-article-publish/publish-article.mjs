#!/usr/bin/env node
// Managed Chrome only. --verify-only creates a new draft without publishing.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, basename, extname, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { material,runShell } from "./managed-shell.mjs";
import { resolveQuoteCopy } from "./quote-copy-path.mjs";
const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const mdPath = args[0] ? resolve(args[0]) : null;
if (!mdPath) { console.error("用法: node publish-article.mjs <note.md> --fact <fact> --day <day> --task <id> --digest <digest> [--verify-only]"); process.exit(2); }
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const MODE = opt("--mode", "production");
const LABEL = opt("--label", basename(mdPath));
const PROXY = process.env.XPUBLISH_PROXY || "http://127.0.0.1:17890";

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const elog = [];
const log = (...a) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${a.join(" ")}`;
  console.log(line); elog.push(line);
};
const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
function loadImage(ref) {
  const p = [join(dirname(mdPath), ref), ref].find(f => { try { return readFileSync(f); } catch { return false; } });
  if (!p) return null;
  const buf = readFileSync(p);
  return { b64: buf.toString("base64"), name: basename(p), mime: MIME[extname(p).toLowerCase()] || "image/png", size: buf.length };
}

function fail(stage, reason, extra = {}) {
  log(`FAIL stage=${stage} reason=${reason}`);
  finish({ ok: false, stage, reason, ...extra });
  process.exit(1);
}
let evidence = { label: LABEL, mode: MODE, started_at: new Date().toISOString(), steps: [] };
function step(name, data) { evidence.steps.push({ name, at: new Date().toISOString(), ...data }); log(`step=${name} ${JSON.stringify(data).slice(0, 200)}`); }
function finish(outcome) {
  evidence.finished_at = new Date().toISOString();
  evidence.elapsed_ms = Date.now() - t0;
  Object.assign(evidence, outcome);
  mkdirSync(join(dirname(mdPath), "publish-evidence"), { recursive: true });
  const fp = join(dirname(mdPath), "publish-evidence", `${LABEL}-${Date.now()}.json`);
  writeFileSync(fp, JSON.stringify({ ...evidence, log: elog }, null, 1));
  console.log(`evidence=${fp}`);
}

// ── oEmbed 核验（curl 走本机代理，国内直连超时是已知事实）
function oembed(postUrl) {
  try {
    const api = `https://publish.twitter.com/oembed?url=${encodeURIComponent(postUrl)}`;
    const out = execFileSync("curl.exe", ["-s", "-L", "-x", PROXY, "--max-time", "25", "-w", "\n%{http_code}", api], { encoding: "utf8" });
    const nl = out.lastIndexOf("\n");
    const code = +(out.slice(nl + 1).trim());
    const body = out.slice(0, nl);
    if (code === 200) { const d = JSON.parse(body); return { ok: true, type: d.type, author: d.author_name, author_url:d.author_url, html_imgs: (d.html.match(/<img/g) || []).length, html_len: d.html.length }; }
    return { ok: false, http: code };
  } catch (e) { return { ok: false, error: String(e).slice(0, 120) }; }
}

// An existing dispatch cannot be retried through the fresh article route.
// --workbench-scheduled 是唯一例外：它证明该 row 是工作台已签发排期，
// 薄壳链只消费这张排期，不另起第二套发布账。
const LEDGER_DB = "J:/PigeonYang/yangmao-ops/state/ops.sqlite3";
function shellCompatibleDbPath(value) {
  if (process.platform !== "win32") return value;
  const extendedUncPrefix = String.fromCharCode(92, 92, 63, 92, 85, 78, 67, 92);
  const extendedPrefix = String.fromCharCode(92, 92, 63, 92);
  const uncRoot = String.fromCharCode(92, 92);
  if (value.startsWith(extendedUncPrefix)) return uncRoot + value.slice(extendedUncPrefix.length);
  if (value.startsWith(extendedPrefix)) return value.slice(extendedPrefix.length);
  return value;
}
const DB = shellCompatibleDbPath(resolve(opt("--db", LEDGER_DB)));
const WORKBENCH = args.includes("--workbench-scheduled");
const SHELL_DIR = opt("--shell-dir", "J:/PigeonYang/yangmao-ops/state/article-shell");
const API_BASE = opt("--api-base", "http://127.0.0.1:8774");
function ledgerRead(fact, day) {
  try {
    const py = "import sqlite3,json,sys;" +
      "sys.path.insert(0,sys.argv[4]);from sqlite_path import sqlite_readonly_uri;" +
      "c=sqlite3.connect(sqlite_readonly_uri(sys.argv[1]),uri=True);" +
      "r=c.execute('select task,post,digest,rev,state,carrier,updated,intent from x_local_dispatch where day=? and fact=? and channel=\\'x_article\\'',(sys.argv[2],sys.argv[3])).fetchone();" +
      "print(json.dumps({'task':r[0],'post':r[1],'digest':r[2],'rev':r[3],'state':r[4],'carrier':r[5],'updated':r[6],'intent':r[7]} if r else None))";
    const out = execFileSync("python", ["-X", "utf8", "-c", py, DB, day, fact, HERE], { encoding: "utf8" });
    return JSON.parse(out.trim());
  } catch (e) {
    return { error: String(e).slice(0, 160) };
  }
}

const verifyOnly=args.includes("--verify-only");
const readId=opt("--read-draft");
if(args.includes("--read-draft")&&(!verifyOnly||!/^\d{15,20}$/.test(readId)))
  fail("input","expected --verify-only --read-draft <id>");
if(MODE!=="production"||args.includes("--tab")||args.includes("--reuse")||
   !opt("--fact")||!opt("--day")||!opt("--task")||!opt("--digest"))
  fail("input","expected fresh managed article with fact/day/task/digest");
{
  const fact = opt("--fact");
  const day = opt("--day", "");
  const row = ledgerRead(fact, day);
  if (row && row.error) {
    // 台账读不出来时是继续还是停：读库失败属环境问题不是业务证据，
    // 但闸存在的意义就是防止盲发——读不到账就盲发等于闸失效。停。
    log(`PREFLIGHT BLOCKED ledger_read_error: ${row.error}`);
    finish({ ok: false, stage: "preflight", reason: "ledger_read_error", detail: row.error });
    process.exit(6);
  }
  if(row){
    if(!WORKBENCH)fail("preflight","existing_dispatch",{post:row.post,state:row.state});
    const pending=row.state==="shell_dispatching"
      &&row.carrier==="article_workbench"&&!row.post&&!row.intent
      &&row.task===Number(opt("--task"))&&row.rev===Number(opt("--rev","1"))&&row.digest===opt("--digest");
    if(!pending)fail("preflight","scheduled_dispatch_not_pending",{post:row.post,state:row.state,carrier:row.carrier});
  }else if(WORKBENCH)fail("preflight","scheduled_dispatch_missing");
  if(args.includes("--force-preflight")||(!WORKBENCH&&args.includes("--db")&&resolve(opt("--db"))!==resolve(LEDGER_DB)))
    fail("preflight","daily_ledger_only");
}
if(WORKBENCH&&args.includes("--no-quote"))fail("input","workbench_delivery_requires_quote_hook");
const identity={day:opt("--day"),fact:opt("--fact"),task:Number(opt("--task")),digest:opt("--digest"),...(WORKBENCH?{scheduledDispatch:true}:{})};
let result;
try {
  const packet=material(readFileSync(mdPath,"utf8"),loadImage,verifyOnly);
  // Older extensions reject a title-less sentinel before they can create a draft.
  if(readId)Object.assign(packet,{readDraft:"https://x.com/compose/articles/edit/"+readId,sourceNote:packet.note,note:"read-only"});
  if(WORKBENCH&&!verifyOnly){
    const copy=resolveQuoteCopy(mdPath,opt("--quote-copy",null));
    if(!copy.path||!existsSync(copy.path)||!readFileSync(copy.path,"utf8").trim())throw Error("missing_quote_copy");
  }
  result=await runShell({...packet,...identity},{dir:SHELL_DIR,apiBase:API_BASE});
} catch(e) { fail("transport",e.message,{automatic_retry:false}); }
step("managed",result);
if(!result.ok)fail(result.stage||"managed",result.error||"no_result",{draftUrl:result.draftUrl});
const {draftUrl,verify,postUrl}=result;
const draftId=draftUrl.match(/edit\/(\d+)/)[1];
if(verifyOnly){
  finish({ok:result.stage==="verified",draftUrl,verify,published:false});
  process.exit(result.stage==="verified"?0:1);
}
if(!postUrl||result.stage!=="published")fail("unknown","no_public_url",{draftUrl});
const cover=verify.cover_evidence!=="no_cover";
const postId = postUrl.match(/status\/(\d+)/)[1];
step("publish", { postId, postUrl });

// oEmbed 公开核验（CTO 裁决终态判据：type=rich+author 正确+img 计数）
let oe = null;
for (let a = 0; a < 4 && !(oe && oe.ok); a++) { oe = oembed(postUrl); if ([401,403,429].includes(oe.http)) break; if (!oe.ok) await sleep(4000); }
step("oembed", oe);
if (!oe.ok || oe.type !== "rich" || !/^https:\/\/(?:twitter|x)\.com\/ymtuanlive\/?$/i.test(oe.author_url)) fail("oembed", `oembed_not_resolvable:${JSON.stringify(oe)}`, { postUrl });

// ═══ 步骤 5.5：发布后封面在网实读核验（B-014 新规矩）═══
// 规矩：发布后封面核验必须实读在网页面首图，不采信装期前端编辑器态。
// 判据来自 2026-12-14 修复后文章的在网 DOM 实读：twitterArticleReadView 内
// pbs.twimg.com/media/ 图片出现在 twitter-article-title 之前即封面在网；
// 正文内嵌图全在标题之后，干扰不进来。三种结局分两档定罪：
//   coverBeforeTitle=false 且 readView 已渲染 → missing_live，封面确实不在网（缺陷）；
//   readView 一直读不到 → unverifiable，核验本身没完成，同样不许当成功。
// 两档都不让生产链按成功收官：台账照写（保住发前幂等闸，防重跑双发），
// 钩帖停发（不给缺陷文章引流），退出码 7 交人工走「编辑文章」补封面通道。
let liveCover = null;
let coverDefect = null;
if (cover) {
  liveCover = result.liveCover || {confirmed:false};
  step("live_cover", liveCover);
  if (!liveCover.confirmed) {
    coverDefect = liveCover.readView ? "missing_live" : "unverifiable";
    log(`封面在网实读未通过（${coverDefect}）：readView=${!!liveCover.readView} coverBeforeTitle=${!!liveCover.coverBeforeTitle} mediaCount=${liveCover.mediaCount ?? "n/a"}——文章已发出但封面核验不成立，需人工走编辑文章通道补封面`);
  } else {
    log(`封面在网实读 ✓ ${liveCover.coverUrl}`);
  }
}

// ═══ 串帖：长文发布后自动配发 quote 引流钩帖（站主 12-14 令启用）═══
// 钩帖文案默认取 note.md 同目录 quote-copy.txt；同目录只有 hook-x.txt 时兜底直读，
// --quote-copy <path> 可覆盖，--no-quote 整段关闭，但跳过不等于钩帖交付完成。钩帖成败不反向影响长文已成立的落账；但 B-014 起
// 封面在网核验未通过时钩帖整段暂停（不给缺陷文章引流）。quote-post.mjs 自带发前
// 幂等闸（主页已有同文案钩帖直接返回既有链接），重复出库不会双发。
const runQuote = async (articleUrl) => {
  if (args.includes("--no-quote")) { log("串帖：--no-quote 明示关闭，跳过"); return { ran: false, disabled: true }; }
  if (coverDefect) { log(`串帖：封面核验未通过（${coverDefect}），暂停配发钩帖——先修封面再引流`); return { ran: false, held_for_cover_defect: coverDefect }; }
  const copy = resolveQuoteCopy(mdPath, opt("--quote-copy", null));
  if (!copy.path || !existsSync(copy.path)) { log(`串帖：未找到钩帖文案 quote-copy.txt 或 hook-x.txt（目录 ${copy.noteDir}），跳过`); return { ran: false, missing_copy: join(copy.noteDir, "quote-copy.txt") }; }
  const qPath = copy.path;
  log(`串帖：配发钩帖，文案 ${qPath}（来源 ${copy.source}）`);
  const r = spawnSync(process.execPath, [join(HERE, "quote-post.mjs"), "--url", articleUrl, "--text", qPath, "--day",identity.day,"--fact",identity.fact,"--digest",identity.digest,"--task",String(identity.task),"--shell-dir",SHELL_DIR,"--api-base",API_BASE], { encoding: "utf8", timeout: 600000 });
  const out = `${r.stdout || ""}\n${r.stderr || ""}`;
  const m = out.match(/(?:QUOTE POSTED|ALREADY QUOTED) (\S+)/);
  const quoteUrl = m ? m[1] : null;
  const readbackMatch = out.match(/quote_readback=(\{.*\})/);
  let readback = null;
  if (readbackMatch) { try { readback = JSON.parse(readbackMatch[1]); } catch {} }
  const result = { ran: true, exit: r.status, error: r.error ? String(r.error).slice(0, 120) : null, quoteUrl,
    ...(readback ? { readback } : {}),
    tail: out.trim().split("\n").slice(-6).join(" | ").slice(0, 500) };
  step("quote", result);
  if (quoteUrl) log(`串帖：钩帖在网 ${quoteUrl}${r.status === 0 && /ALREADY QUOTED/.test(out) ? "（幂等闸命中既有帖）" : ""}`);
  else log(`串帖：钩帖未确认发出（exit=${r.status}${r.error ? " " + r.error : ""}）——长文不受影响，先核查原帖与回执，禁止自动重试`);
  return result;
};

// 生产模式到此收官（真稿留在网上）；harness 模式进入删除清理
if (MODE === "production") {
  const ledgerFact = opt("--fact", null);
  if (ledgerFact) {
    const { writeFileSync: wf } = await import("node:fs");
    const nowIso = new Date().toISOString();
    const payload = {
      account: "@ymtuanlive", channel: "x_article", day: opt("--day", ""),
      draft_id: draftId, due_at: nowIso, editor: draftUrl, evidence_dir: dirname(mdPath),
      editor_readback: { draft_id: draftId, cover_ok: verify.cover_ok, title_ok: verify.title_ok,
        matched_blocks: `${verify.expected - verify.missing}/${verify.expected}`,
        observed_imgs: verify.observed_imgs, expected_inline: verify.expected_inline,
        cover_evidence: verify.cover_evidence, server_readback_tries: verify.server_probe_tries },
    };
    const outcome = {
      account: "@ymtuanlive", fingerprint: opt("--digest", ""), observed_at: nowIso,
      post_id: postId, published_at: nowIso, revision: +opt("--rev", 1),
      source: "x-article-publish-shell", state: "public_oembed_rich", url: postUrl,
      public_media: { html_imgs: oe.html_imgs, expected_inline_count: verify.expected_inline,
        cover: !cover ? "none" : liveCover && liveCover.confirmed ? "live_verified" : coverDefect || "unverifiable",
        cover_url_live: liveCover && liveCover.coverUrl || null,
        cover_evidence: cover ? "live_page_dom_read" : "no_cover", oembed_type: oe.type },
      quote: {status:"separate_receipt"},
    };
    const ledgerPayloadPath=join(dirname(mdPath),"ledger-payload.json");
    const ledgerOutcomePath=join(dirname(mdPath),"ledger-outcome.json");
    wf(ledgerPayloadPath, JSON.stringify(payload, null, 1));
    wf(ledgerOutcomePath, JSON.stringify(outcome, null, 1));
    try {
      execFileSync("python", [join(HERE,"record-ledger.py"), DB,
        "--task", opt("--task", "0"), "--day", opt("--day", ""), "--fact", ledgerFact,
        "--rev", opt("--rev", "1"), "--digest", opt("--digest", ""), "--draft-id", draftId,
        "--post-url", postUrl, "--post-id", postId, "--payload", ledgerPayloadPath, "--outcome", ledgerOutcomePath],
        { encoding: "utf8", stdio: "inherit" });
      step("ledger", { fact: ledgerFact, carrier: "x-article-publish-shell" });
    } catch (e) {
      log(`LEDGER WRITE FAILED: ${String(e).slice(0, 200)} — 帖子已发布，落账失败需人工补账！`);
      finish({ ok: false, postId, postUrl, verify, ledger: "write_failed" });
      process.exit(3);
    }
  }
  const quoteResult = await runQuote(postUrl);
  const quoteResultPath=join(dirname(mdPath),"quote-result.json");
  writeFileSync(quoteResultPath,JSON.stringify(quoteResult,null,1));
  try {
    execFileSync("python",[join(HERE,"update-quote-ledger.py"),DB,
      "--task",opt("--task","0"),"--day",opt("--day",""),"--fact",opt("--fact",""),
      "--quote",quoteResultPath],{encoding:"utf8",stdio:"inherit"});
    step("quote_ledger",{quote:quoteResult.quoteUrl||null,ran:quoteResult.ran===true});
  } catch(e) {
    log(`QUOTE LEDGER CLOSEOUT FAILED: ${String(e).slice(0,200)} — 长文已在网，钩帖闭环台账未结，需人工核账！`);
    finish({ok:false,postId,postUrl,verify,quote:quoteResult,ledger:"quote_closeout_failed"});
    process.exit(4);
  }
  // B-014：封面在网核验不成立时绝不能按成功收官。台账已落（幂等闸保住，重跑不会双发），
  // 退出码 7 把「文章在网但封面缺失/未证实」这个事实显式交给人工：
  // 处置路径 = X 编辑器「编辑文章」补封面重新发布（URL 不变，12-14 实证），不是重跑本链。
  if (coverDefect) {
    log(`PUBLISHED WITH COVER DEFECT ${postUrl} defect=${coverDefect} — 人工补封面通道：编辑文章 → 换封面 → 重新发布`);
    finish({ ok: false, postId, postUrl, verify, live_cover: liveCover, cover_defect: coverDefect, quote: quoteResult, ledger: ledgerFact ? "written" : "no_fact" });
    console.log(`PUBLISHED COVER-DEFECT ${postUrl}`);
    process.exit(7);
  }
  const quoteIncomplete=!quoteResult?.quoteUrl;
  if(quoteIncomplete){
    log(`PUBLISHED WITH QUOTE-HOOK INCIDENT ${postUrl} — 长文在网但钩帖未闭环，台账已按漏发事故待裁，禁止自动重试`);
    finish({ok:false,postId,postUrl,verify,quote:quoteResult,delivery_incident:"quote_hook_missing"});
    console.log(`PUBLISHED QUOTE-MISSING ${postUrl}`);
    process.exit(8);
  }
  finish({ ok: true, postId, postUrl, verify, quote: quoteResult });
  console.log(`PUBLISHED ${postUrl}${quoteResult && quoteResult.quoteUrl ? " QUOTED " + quoteResult.quoteUrl : ""}`);
  process.exit(0);
}
