// quote-post.mjs：X 长文引流钩帖发布器（quote 引用形态，重建版）
// 链：xpublish(9371) 标签 → 打开长文帖 → repost 菜单 → 引用 → ClipboardEvent 粘贴文案 → tweetButton → 主页时间线回读 + oEmbed rich
// 铁律：核验不确定时绝不自动重试（12-08 双发事故）；输出 uncertain 交人工实证。
// 用法: node quote-post.mjs --url <长文帖URL> --text <文案文件路径> [--tab <id前缀>] [--label <标签>]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { evaluate, listTabs, send } from "./cdp9368.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const POST_URL = opt("--url", null);
const TEXT_FILE = opt("--text", null);
const LABEL = opt("--label", "quote");
const PROXY = process.env.XPUBLISH_PROXY || "http://127.0.0.1:17890";
if (!POST_URL || !TEXT_FILE) { console.error("用法: node quote-post.mjs --url <长文帖URL> --text <文案文件> [--tab <id>] [--label <标签>]"); process.exit(2); }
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

// ── 选标签：优先指定，否则 x.com 页面标签
async function pickTab() {
  const given = opt("--tab", null);
  const tabs = await listTabs();
  if (given) { const t = tabs.find(x => x.id.startsWith(given)); if (!t) throw new Error(`指定标签 ${given} 不存在`); return t.id; }
  const t = tabs.find(x => x.type === "page" && x.url.includes("x.com"));
  if (!t) throw new Error("xpublish(9371) 上没有 x.com 页面标签");
  return t.id;
}

const tabId = await pickTab();
step("tab", { tabId: tabId.slice(0, 8) });
// r34 实证教训：后台 tab 冷导航渲染冻结——先把标签带到前台再导航
await send(tabId, "Page.bringToFront").catch(() => {});
step("activate", { ok: true });

// ── 时间线抓取：原始数据拿回 node 侧匹配（DOM 内嵌正则转义事故多，且
// 虚拟化导致任何单屏固定 slice 都不可靠——12-14 实测双发就是这么来的：
// 4 小时前的原钩帖不在首屏，扫描漏掉，重跑直发第二遍）。
const GRAB = `(() => {
  return [...document.querySelectorAll("article")].map(a => ({
    text: (a.innerText || "").slice(0, 400),
    links: [...a.querySelectorAll("a[href*='/status/']")].map(x => x.getAttribute("href")),
  }));
})()`;

// ── 发前幂等闸（站主 12-14 令：串帖自动化启用前的双发保险）：
// 扫长文自身的 /quotes 页（X 原生引用列表），文案开头一致的钩帖已在列
// 即视为已发，返回已有链接退出——绝不重复发布。
// 为什么不用主页时间线扫描：12-14 两次实测钉死——一、引用帖 DOM 里内嵌
// 引用卡渲染成媒体/标题卡，链接数组里根本没有指向长文的 /status/ 链接，
// 「引用目标+文案」双因子判据在主页时间线物理不可达；二、主页时间线
// 虚拟化+滚动失效（窗口化实例 window.scrollBy 后视口内容不变），几小时前
// 的原帖扫不到。/quotes 页上每条引用是独立小帖、不含嵌套卡，文案匹配唯一
// 且页长很短，单屏即全覆盖。
const POST_ID = (POST_URL.match(/status\/(\d+)/) || [])[1];
async function scanTimelineForQuote() {
  await evaluate(tabId, `location.href=${JSON.stringify(POST_URL.replace(/\/$/, "") + "/quotes")}`);
  await sleep(6000);
  const arts = await evaluate(tabId, GRAB).catch(() => null);
  if (!arts) return null;
  // quotes 页的引用帖文案即外层文本，文案头 15 字即唯一判据——同一文案
  // 不可能由别人写出；拿到自身链接（第一条裸 /status/ 链接）即返回。
  const copyHead = QUOTE_TEXT.slice(0, 15);
  for (const a of arts) {
    if (!a.text.includes(copyHead)) continue;
    const urls = a.links.map(h => h.startsWith("http") ? h : "https://x.com" + h);
    const own = urls.find(h => /\/status\/\d+\/?$/.test(h) && !h.includes("/quotes"));
    if (own) return { url: own.replace(/\/$/, ""), ownId: (own.match(/status\/(\d+)/) || [])[1] };
    // 极端情况：文案命中但链接枚举失败——保守视为已发但不可定位，
    // 交给调用方按「不可判」处理，绝不放行去重发。
    return { url: null, unlocated: true };
  }
  return null;
}
const existing = await scanTimelineForQuote();
if (existing) {
  if (!existing.url) {
    log(`PREFLIGHT INDETERMINATE: /quotes 页有同文案帖但定位不到链接——按不可判拒发，人工核查`);
    finish({ ok: false, stage: "preflight", reason: "dedup_unlocated" });
    process.exit(6);
  }
  log(`PREFLIGHT already_quoted: 主页已有钩帖 ${existing.url} ——直接返回不再发`);
  finish({ ok: true, quoteUrl: existing.url, preflight_dedup: true });
  console.log(`ALREADY QUOTED ${existing.url}`);
  process.exit(0);
}
step("preflight", { clean: true });

// ── 打开长文帖页，等水合
await evaluate(tabId, `location.href=${JSON.stringify(POST_URL)}`);
let ready = false;
for (let i = 0; i < 40; i++) {
  await sleep(1500);
  const st = await evaluate(tabId, `({ rs: document.readyState, hasArticle: !!document.querySelector("article"), url: location.href })`).catch(() => null);
  if (st && st.rs === "complete" && st.hasArticle && st.url.includes("/status/")) { ready = true; break; }
}
if (!ready) fail("open", "post_page_not_hydrated");
step("open", { url: POST_URL.slice(-25) });
await sleep(4000); // 新帖传播延迟宽限（12-09 实证 retweet 按钮曾迟到 20 秒自愈）

// ── 点 repost → 引用。按钮迟到就宽限轮询，超过 90 秒放弃（不确定态交人工，绝不盲点）
let menuOpened = false;
for (let i = 0; i < 30 && !menuOpened; i++) {
  const r = await evaluate(tabId, `(() => {
    const art = document.querySelector("article");
    if (!art) return { why: "no_article" };
    const rt = art.querySelector("[data-testid=retweet]");
    if (!rt) return { why: "no_retweet_button" };
    rt.click();
    return { clicked: true };
  })()`).catch(() => null);
  if (r && r.clicked) {
    await sleep(1200);
    const menu = await evaluate(tabId, `(() => {
      const q = [...document.querySelectorAll("[role=menuitem], [data-testid=Dropdown] a, a[role=menuitem]")]
        .find(x => /引用|Quote/i.test(x.innerText || ""));
      if (q) { q.click(); return { quoted: true }; }
      // 菜单可能用其他结构：兜底按文本全局找
      const any = [...document.querySelectorAll("div[role=menu] span, [role=menu] span")]
        .find(s => /^引用|Quote$/.test((s.innerText || "").trim()));
      if (any) { any.click(); return { quoted: true, via: "span" }; }
      return { quoted: false };
    })()`).catch(() => null);
    if (menu && menu.quoted) { menuOpened = true; break; }
    // 菜单开了但找不到引用项：关掉再来（Escape），下一轮重试
    await evaluate(tabId, `document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`).catch(() => {});
  }
  await sleep(3000);
}
if (!menuOpened) uncertain("repost", "quote_menu_not_found", { note: "按钮或菜单未出现，帖未发——可安全人工核查后重跑" });
step("repost_menu", { ok: true });

// ── 引用编辑器出现：粘贴文案（ClipboardEvent 实证通道）
let composerReady = false;
for (let i = 0; i < 20 && !composerReady; i++) {
  await sleep(1000);
  const st = await evaluate(tabId, `(() => {
    const ta = document.querySelector("[data-testid=tweetTextarea_0]");
    const dlg = document.querySelector("[role=dialog]");
    return { ta: !!ta, dlg: !!dlg };
  })()`).catch(() => null);
  if (st && st.ta) { composerReady = true; break; }
}
if (!composerReady) uncertain("composer", "quote_composer_not_found", { note: "菜单已点但编辑器未现——人工核查是否有半成品草稿" });
step("composer", { ok: true });

// 粘贴（与引擎同型：focus + ClipboardEvent text/plain）
await evaluate(tabId, `(() => {
  const ed = document.querySelector("[data-testid=tweetTextarea_0]");
  ed.focus();
  const dt = new DataTransfer();
  dt.setData("text/plain", ${JSON.stringify(QUOTE_TEXT)});
  ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  return true;
})()`);
await sleep(1500);
// 粘贴核验：文本必须实核进编辑器，缺席补发一次（镜 runner-v2 形状）
let pasted = false;
const headCheck = QUOTE_TEXT.slice(0, 12);
for (let attempt = 0; attempt < 2 && !pasted; attempt++) {
  if (attempt > 0) {
    await evaluate(tabId, `(() => {
      const ed = document.querySelector("[data-testid=tweetTextarea_0]");
      ed.focus();
      const dt = new DataTransfer();
      dt.setData("text/plain", ${JSON.stringify(QUOTE_TEXT)});
      ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(1500);
  }
  const chk = await evaluate(tabId, `(() => {
    const ed = document.querySelector("[data-testid=tweetTextarea_0]");
    const t = ed ? ed.innerText : "";
    return { len: t.length, head: t.slice(0, 12), has: t.includes(${JSON.stringify(headCheck)}) };
  })()`).catch(() => null);
  if (chk && chk.has) pasted = true;
}
if (!pasted) uncertain("paste", "text_not_in_composer", { note: "文案未进编辑器，帖未发——可安全人工核查后重跑" });
step("paste", { ok: true });

// ── 点击发布（tweetButton 在引用对话里）
const clicked = await evaluate(tabId, `(() => {
  const dlg = document.querySelector("[role=dialog]");
  const root = dlg || document;
  const btn = root.querySelector("[data-testid=tweetButton]");
  if (!btn) return { clicked: false };
  btn.click();
  return { clicked: true };
})()`).catch(() => null);
if (!clicked || !clicked.clicked) uncertain("tweet_click", "button_not_found", { note: "文案已在编辑器——人工核查是否已发或补点" });
step("tweet_click", { ok: true });

// ── 等对话关闭（发布完成信号之一）
let dlgGone = false;
for (let i = 0; i < 25 && !dlgGone; i++) {
  await sleep(1000);
  const st = await evaluate(tabId, `({ dlg: !!document.querySelector("[role=dialog] [data-testid=tweetTextarea_0]"), url: location.href })`).catch(() => null);
  if (st && !st.dlg) { dlgGone = true; break; }
}
step("dialog_close", { gone: dlgGone });

// ── 主页时间线回读：找包含文案首句的帖并取其链接
await sleep(5000);
await evaluate(tabId, `location.href="https://x.com/ymtuanlive"`);
await sleep(6000);
let quoteUrl = null;
// 发布后回读与幂等闸共用同一扫描（/quotes 页）。重试不是空扫——传播延迟时
// 新帖可能几十秒后才出现在引用列表，每轮重扫前 reload 一次。
for (let i = 0; i < 6 && !quoteUrl; i++) {
  const found = await scanTimelineForQuote();
  if (found && found.url) { quoteUrl = found.url; break; }
  await sleep(6000);
  await evaluate(tabId, `location.reload()`).catch(() => {});
  await sleep(5000);
}
if (!quoteUrl) {
  uncertain("timeline", "quote_post_not_found_on_timeline", { note: "点击已完成且对话关闭=" + dlgGone + "——帖可能已发出但传播延迟；人工到主页核查后再定，绝不重跑盲点" });
}
step("timeline", { url: quoteUrl });

// ── oEmbed 终核
const oe = oembed(quoteUrl);
step("oembed", oe);
if (!oe.ok) uncertain("oembed", `http_${oe.http || "err"}`, { quoteUrl, note: "帖已在时间线实读在网，oEmbed 延迟属常见——人工复查即可" });
finish({ ok: true, quoteUrl, oembed_type: oe.type, dialog_closed: dlgGone });
console.log(`QUOTE POSTED ${quoteUrl}`);
process.exit(0);
