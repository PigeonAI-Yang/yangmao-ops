#!/usr/bin/env node
// X 长文薄壳发布器：五步直线，失败即整篇放弃（壳内无重试、无中途修复）。
// 核心引擎逐字节照抄 yangmaofabu lib/engine.js + lib/md.js（engine 含两处已授权最小修补），
// 流程形状照抄 article.mjs/runner-v2 的调用方式。
// 用法: node publish-article.mjs <note.md> [--tab <id前缀>] [--mode production|harness] [--label <标签>]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, basename, extname, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseNote } from "./md.js";
import { xEngine } from "./engine.js";
import { evaluate, listTabs, send } from "./cdp9368.mjs";
import { probeServerReadback, readLiveCover } from "./cover-verify.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const mdPath = args[0] ? resolve(args[0]) : null;
if (!mdPath) { console.error("用法: node publish-article.mjs <note.md> [--tab <id>] [--mode production|harness]"); process.exit(2); }
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const MODE = opt("--mode", "production");
const LABEL = opt("--label", basename(mdPath));
const SETTLE = (+opt("--settle", 6)) * 1000;
const PROXY = process.env.XPUBLISH_PROXY || "http://127.0.0.1:17890";

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const elog = [];
const log = (...a) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${a.join(" ")}`;
  console.log(line); elog.push(line);
};
const exec = (tabId, cmd, arg = null) => evaluate(tabId, `(${xEngine.toString()})(${JSON.stringify(cmd)}, ${JSON.stringify(arg)})`, 120000);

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
    if (code === 200) { const d = JSON.parse(body); return { ok: true, type: d.type, author: d.author_name, html_imgs: (d.html.match(/<img/g) || []).length, html_len: d.html.length }; }
    return { ok: false, http: code };
  } catch (e) { return { ok: false, error: String(e).slice(0, 120) }; }
}

// ── 发前幂等闸（CEO handoff msg_be74c8b58f93 / 更正 msg_f6fffb7a7327）：
// 2026-12-14 pub-01 双帖事故实证——重跑同一 note/fact 时链上没有任何一道闸查
// 台账，同 task 3525 连发两遍逐字重复帖。修复=生产模式在开草稿之前先读
// x_local_dispatch：同 (day,fact,channel) 已有 post 非空的行，再经 oEmbed 验活，
// 已发且在网即拒绝重发并报出已发链接（退出码 4，不发帖不开草稿）。
// 语义分层：digest 一致=纯重跑必须拒；digest/rev 不一致=改稿续发是正当路径，
// 但旧帖仍在网时必须人工明示（--force-preflight）才放行，防止误把旧稿当新稿双挂；
// oEmbed 404=帖已被删（job254/正本删除类正当场景），放行并如实记账；
// oEmbed 不可判（429/网络错）=宁停不错发，退出码 6 交人工。
const LEDGER_DB = opt("--db", "J:/PigeonYang/yangmao-ops/state/ops.sqlite3");
function ledgerRead(fact, day) {
  try {
    const py = "import sqlite3,json,sys;" +
      "c=sqlite3.connect(r'file:'+sys.argv[1].replace('\\\\','/')+'?mode=ro',uri=True);" +
      "r=c.execute('select task,post,digest,rev,state,carrier,updated from x_local_dispatch where day=? and fact=? and channel=\\'x_article\\'',(sys.argv[2],sys.argv[3])).fetchone();" +
      "print(json.dumps({'task':r[0],'post':r[1],'digest':r[2],'rev':r[3],'state':r[4],'carrier':r[5],'updated':r[6]} if r else None))";
    const out = execFileSync("python", ["-X", "utf8", "-c", py, LEDGER_DB, day, fact], { encoding: "utf8" });
    return JSON.parse(out.trim());
  } catch (e) {
    return { error: String(e).slice(0, 160) };
  }
}

// ── 找一个可用标签：优先指定，其次找 x.com 页面型标签，找不到就自己开一个
// 2026-12-14 自闭环修复（CEO handoff msg_6ae326e4fd9d）：cdp9368.mjs 懒拉起
// 只开 about:blank，冷启动后人工补开 x.com 标签才能跑（pub-01 实证）。
// 修复 = pickTab 找不到 x.com 标签时自己 Target.createTarget 开一个并等水合，
// 水合判定沿用 r42/v0.1.15 的形状：readyState 非 loading 且 SPA root 已挂载。
async function pickTab() {
  const given = opt("--tab", null);
  const tabs = await listTabs();
  if (given) { const t = tabs.find(x => x.id.startsWith(given)); if (!t) throw new Error(`指定标签 ${given} 不存在`); return t.id; }
  const t = tabs.find(x => x.type === "page" && x.url.includes("x.com"));
  if (t) return t.id;
  // 冷启动自闭环：自己开一个 x.com 标签并等水合，不再要求人工预开
  // 用 /json/new HTTP 端点而不是 Target.createTarget——后者要浏览器级 WebSocket，
  // cdp9368.mjs 只暴露标签级。/json/new 是采集车道实证的同一形状（memory 12-11）。
  let created = null;
  try {
    const r = await fetch(`http://127.0.0.1:${process.env.XPUBLISH_CDP_PORT || 9371}/json/new?${encodeURIComponent("https://x.com/compose/articles")}`, { method: "PUT" });
    if (r.ok) created = await r.json();
  } catch { /* fallthrough */ }
  if (!created || !created.id) throw new Error("xpublish(9371) 上没有 x.com 页面标签且自动开标签失败");
  const newId = created.id;
  // x.com 服务器重定向期 evaluate 会撞 Execution context was destroyed
  //（实测 2026-12-14 复现），外壳重试到导航落定再进轮询。
  let hydrated = false;
  for (let attempt = 0; attempt < 20 && !hydrated; attempt++) {
    hydrated = await evaluate(newId, `(async () => {
      const end = Date.now() + 8000;
      while (Date.now() < end) {
        if (document.readyState !== "loading" && document.querySelector("#react-root")) return true;
        await new Promise(r => setTimeout(r, 500));
      }
      return document.readyState !== "loading" && !!document.querySelector("#react-root");
    })()`).catch(() => false);
    if (!hydrated) await sleep(800);
  }
  if (!hydrated) throw new Error("xpublish(9371) 自动开 x.com 标签后水合超时");
  return newId;
}

// ── 探针标签开关助手（2026-12-15 服务端探针核对专用）──
// 开标签沿用 pickTab 实证的 /json/new PUT 形状；关标签用 /json/close/<id> GET——
// 两端点均已在 9371 实例实测可用（pub-02 sync probe 实验，2026-12-15：
// PUT /json/new 开 A/B/C 三标签成功；GET /json/close 返回 http=200 "Target is closing"，
// /json/list 复核确认标签消失。证据 J:\Users\yangda01\Temp\pub02-sync-probe\evidence.md）。
const CDP_HTTP = `http://127.0.0.1:${process.env.XPUBLISH_CDP_PORT || 9371}`;
async function openTab(url) {
  const r = await fetch(`${CDP_HTTP}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  if (!r.ok) throw new Error(`openTab /json/new PUT http=${r.status}`);
  const t = await r.json();
  if (!t || !t.id) throw new Error("openTab /json/new 返回无 id");
  return t;
}
async function closeTab(id) {
  const r = await fetch(`${CDP_HTTP}/json/close/${id}`);
  return r.ok;
}

// ═══ 步骤 1：开新空白草稿（或 --reuse 复用既有草稿）═══
const REUSE = opt("--reuse", null);
// 发前闸放在 pickTab/建稿之前：拒单不该付出打开草稿的代价（事故当天第二对帖
// 就是重跑直接走到 publish 才发现）。harness 模式跳过（harness 本来就不落账、
// 发了立刻删）；--reuse 复用既有草稿的场景通常是人工续作，同样跳过。
if (MODE === "production" && opt("--fact", null) && !REUSE) {
  const fact = opt("--fact");
  const day = opt("--day", "");
  const digest = opt("--digest", "");
  const row = ledgerRead(fact, day);
  if (row && row.error) {
    // 台账读不出来时是继续还是停：读库失败属环境问题不是业务证据，
    // 但闸存在的意义就是防止盲发——读不到账就盲发等于闸失效。停。
    log(`PREFLIGHT BLOCKED ledger_read_error: ${row.error}`);
    finish({ ok: false, stage: "preflight", reason: "ledger_read_error", detail: row.error });
    process.exit(6);
  }
  if (row && row.post) {
    const priorUrl = `https://x.com/ymtuanlive/status/${row.post}`;
    let alive = null, oeErr = null;
    for (let a = 0; a < 3 && alive === null; a++) {
      const oe = oembed(priorUrl);
      if (oe.ok && oe.type === "rich") alive = true;
      else if (oe.http === 404) alive = false;
      else { oeErr = oe; await sleep(3000); }
    }
    step("preflight", { fact, day, prior_post: row.post, prior_digest: row.digest, this_digest: digest, alive, ledger_updated: row.updated });
    if (alive === null) {
      log(`PREFLIGHT BLOCKED oembed_indeterminate: 台账记录 ${priorUrl}，oEmbed 三次都不可判（${JSON.stringify(oeErr).slice(0, 140)}）——不能证实旧帖已删，绝不盲发。人工核查后在网则无需重发，已删则加 --force-preflight 重跑。`);
      finish({ ok: false, stage: "preflight", reason: "oembed_indeterminate", existingPost: priorUrl });
      process.exit(6);
    }
    if (alive) {
      if (digest && row.digest && row.digest === digest) {
        log(`PREFLIGHT REFUSED already_published: 同一 fact+day+digest 已在网 ${priorUrl}（台账 updated=${row.updated}）——这是纯重跑，拒发。`);
        finish({ ok: false, stage: "preflight", reason: "already_published", existingPost: priorUrl, ledgerTask: row.task });
        console.log(`ALREADY PUBLISHED ${priorUrl}`);
        process.exit(4);
      }
      if (!opt("--force-preflight", null) && !args.includes("--force-preflight")) {
        log(`PREFLIGHT BLOCKED prior_revision_alive: 台账已有 ${priorUrl} 在网但 digest 不一致（台账=${(row.digest || "").slice(0, 12)} 本次=${digest.slice(0, 12)}）——若这是有意的改版续发，先人工确认旧帖处置（删除或保留双挂），再加 --force-preflight 重跑。`);
        finish({ ok: false, stage: "preflight", reason: "prior_revision_alive", existingPost: priorUrl, ledgerTask: row.task });
        process.exit(5);
      }
      log(`PREFLIGHT forced: 旧帖 ${priorUrl} 在网且 digest 不一致，--force-preflight 明示放行，照发新 revision。`);
    } else {
      log(`PREFLIGHT pass: 台账记录 ${priorUrl} 经 oEmbed 三次确认已不在网（删除/隐藏），重发属正当补发，放行。`);
    }
  } else {
    step("preflight", { fact, day, clean: true });
  }
}
const tabId = await pickTab();
step("tab", { tabId: tabId.slice(0, 8) });
if (REUSE) {
  await evaluate(tabId, `location.href=${JSON.stringify(REUSE.startsWith("http") ? REUSE : "https://x.com/compose/articles/edit/" + REUSE)}`);
  await sleep(5000);
}
let draftUrl = null;
if (REUSE) {
  for (let i = 0; i < 20 && !draftUrl; i++) {
    await sleep(1000);
    const url = await evaluate(tabId, "location.href");
    if (/articles\/edit\/\d+/.test(url)) draftUrl = url;
  }
  if (!draftUrl) fail("create", "reuse_not_editor_url");
  step("create", { draftId: draftUrl.match(/edit\/(\d+)/)[1], draftUrl, reused: true });
} else {
  await evaluate(tabId, 'location.href="https://x.com/compose/articles"');
  // 水合轮询替代固定 sleep(5000)：后台/冷启动标签渲染被节流时 5 秒不够,
  // create 按钮还没挂载就点击必然 create_button_not_found(pub-02 实证)。
  // 最多等 15 秒,元素一出现即继续;evaluate 恒 awaitPromise,async IIFE 直接可写。
  const hydratedCreate = await evaluate(tabId, `(async () => {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const b = [...document.querySelectorAll('[role=button],button')].find(x => (x.getAttribute('aria-label') || '').trim() === 'create');
      const a = document.querySelector('a[data-testid="empty_state_button_text"]');
      if (b || a) return true;
      await new Promise(r => setTimeout(r, 500));
    }
    return false;
  })()`);
  if (!hydratedCreate) fail("create", "create_button_not_found_hydration_timeout");
  const cr = await evaluate(tabId, `(() => {
    const b = [...document.querySelectorAll('[role=button],button')].find(b => (b.getAttribute('aria-label') || '').trim() === 'create');
    if (b) { b.click(); return { clicked: true, via: "aria-create" }; }
    // X 改版后空态创建入口：a[data-testid=empty_state_button_text]，href 指向自身，
    // 需要完整鼠标事件序列触发 SPA 路由（裸 click 不触发）
    const a = document.querySelector('a[data-testid="empty_state_button_text"]');
    if (!a) return { clicked: false };
    const r = a.getBoundingClientRect();
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      a.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 }));
    }
    return { clicked: true, via: "empty_state_button" };
  })()`);
  if (!cr.clicked) fail("create", "create_button_not_found");
  for (let i = 0; i < 25 && !draftUrl; i++) {
    await sleep(1000);
    const url = await evaluate(tabId, "location.href");
    if (/articles\/edit\/\d+/.test(url)) draftUrl = url;
  }
  if (!draftUrl) fail("create", "no_draft_redirect");
  step("create", { draftId: draftUrl.match(/edit\/(\d+)/)[1], draftUrl });
}
const draftId = draftUrl.match(/edit\/(\d+)/)[1];

// 壳层适配：后台标签 setTimeout 被 Chrome 节流会吞粘贴事件（实例2实证 text 粘贴丢失，
// 引擎 paste 依赖 150ms 定时器）。装稿全程把载具标签激活到前台，发布完成后不刻意切回。
// 壳层适配2：X 改版后文章编辑器路由在不可见/无焦点标签里永不挂载（实证 12-09：
// visibilityState=hidden 时 composer 零挂载、无任何 xhr/异常；focus 模拟开启后 10 秒水合）。
// Edge 窗口被遮挡时 bringToFront 无效，必须用 CDP 焦点模拟让页面自认为可见。
// 2026-12-15 探针化改造：抽成按标签激活的通用函数——服务端探针核对需要激活
// 探针标签（不是编辑标签），编辑标签自己的激活由 reactivateTab 包装。
const activateTab = async (tid) => {
  try { await send(tid, "Page.bringToFront", {}); } catch {}
  try { await send(tid, "Emulation.setFocusEmulationEnabled", { enabled: true }); } catch {}
};
const reactivateTab = async () => activateTab(tabId);
await reactivateTab();
// ═══ 步骤 2：水合（composer 缺失则 reload 一次，以一次为限）═══
await sleep(3000);
let hydrated = await evaluate(tabId, `!!document.querySelector('[data-testid="composer"]')`);
if (!hydrated) {
  await evaluate(tabId, "location.reload()");
  await sleep(10000);
  hydrated = await evaluate(tabId, `!!document.querySelector('[data-testid="composer"]')`);
}
if (!hydrated) fail("hydrate", "composer_missing_after_one_reload", { draftUrl });
step("hydrate", { reloaded: true });

// ═══ 步骤 3：装稿（runner-v2 形状逐行照抄；--reuse 跳过装稿直接核对）═══
const parsed = parseNote(readFileSync(mdPath, "utf8"));
let st = await exec(tabId, "state");
if (!st || !st.composer || !st.draftOk) fail("load", "editor_not_ready", { draftUrl });
if (!REUSE && st.textBlocks > 0) fail("load", "draft_not_empty", { draftUrl, blocks: st.textBlocks });
const startImgs = st.imgs;
const cover = parsed.coverRef && loadImage(parsed.coverRef);
// B-014 顺带堵死同源静默降级：稿件声明了封面但文件读不出来时，旧链静默按无封面发，
// verify 因 !cover 恒报 cover_ok=true——这也是误报。声明了封面就必须装得上。
if (parsed.coverRef && !cover) fail("load", `cover_file_unreadable:${parsed.coverRef}`, { draftUrl });
if (!REUSE) {
log(`标题：${parsed.title}`);
if (parsed.title) await exec(tabId, "setTitle", parsed.title);

if (cover) {
  await exec(tabId, "setCover", cover); await sleep(1500);
  const w = async (check, ms, iv = 1000) => { const end = Date.now() + ms; while (Date.now() < end) { const s = await exec(tabId, "state"); if (check(s)) return s; await sleep(iv); } return null; };
  const s0 = await w(x => x.hasCover || x.dialogs > 0, 20000);
  if (s0 && s0.dialogs > 0) { await exec(tabId, "applyDialog"); await sleep(1500); log("封面裁剪对话框已应用"); }
  const s1 = await w(x => x.hasCover && !x.busy, 30000);
  if (!s1) fail("load", "cover_not_persisted", { draftUrl });
  log(`封面 ✓ ${cover.name}`);
} else { log("无封面引用（按原文照发）"); }

const waitText = async (tabId, needle, timeoutMs) => {
  const end = Date.now() + timeoutMs, probe = (needle || "").slice(0, 12);
  while (Date.now() < end) {
    const texts = await exec(tabId, "texts");
    if (texts && texts.some(b => (b.text || "").includes(probe))) return true;
    await sleep(700);
  }
  return false;
};

for (const [i, seg] of parsed.segments.entries()) {
  const tag = `[${i + 1}/${parsed.segments.length}]`;
  const img = seg.type === "image" && loadImage(seg.ref);
  if (img) {
    let ok = false;
    for (let a = 1; a <= 2 && !ok; a++) {
      const before = (await exec(tabId, "state")).imgs;
      await exec(tabId, "pasteImage", img);
      const end = Date.now() + 60000;
      while (Date.now() < end && !ok) { const s = await exec(tabId, "state"); if (s.imgs > before && !s.busy) ok = true; else await sleep(1000); }
    }
    if (!ok) fail("load", `image_insert_failed:${seg.ref}`, { draftUrl });
    log(`${tag} 🖼 ${img.name}`);
    await sleep(SETTLE);
  } else {
    const html = seg.type === "html" ? seg.html : `<p><strong>【缺图：${seg.ref}】</strong></p>`;
    const needle = seg.texts?.[0]?.t || "";
    let ok = false;
    for (let a = 1; a <= 2 && !ok; a++) {
      await exec(tabId, "pasteHTML", html);
      ok = await waitText(tabId, needle, 25000);
    }
    if (!ok) fail("load", `text_paste_failed:${needle.slice(0, 20)}`, { draftUrl });
    await sleep(800);
    log(`${tag} 📝 ${(needle || "").slice(0, 20)}`);
  }
}
const c = await exec(tabId, "cleanup");
log(`清理：${c.stripped} 占位字符、${c.removed} 空段落`);
step("load", { draftId, segments: parsed.segments.length });
} else {
  log(`复用既有草稿 ${draftId}：跳过装稿，直接逐字核对`);
  step("load", { draftId, reused: true, skipped: true });
}

// ═══ 步骤 4：装稿核对——先客户端早筛、再服务端探针（2026-12-15 顺序倒置）═══
// 核对顺序倒置的原因（pub-02 事故根因修复）：旧链先整页 reload 编辑标签拿服务端
// 证据再做逐字核对，而 reload 本身就是事故凶手——X 编辑器 autosave 异步节流，
// 装稿刚完成时大段内容尚未存上服务端，reload 把客户端内容整段打回服务端旧态，
// 逐字核对在残缺草稿上进行（deveco 跑1 缺 28/66 块、跑2 actual=0 假读数）。
// 新顺序：
//   4a 客户端逐字核对——在编辑标签全量客户端态上跑，是装稿质量的早筛：
//      客户端都没装好就直接判死，服务端核对没有意义；
//   4b 服务端探针核对——probeServerReadback 另开一次性探针标签加载同一草稿编辑
//      URL，水合时从服务端草稿重建，读到的文本/封面/标题是纯服务端真相。
//      编辑标签全程零 reload——核对失败不再销毁草稿，这是相对旧设计的重要改善。
const expected = [];
for (const seg of parsed.segments) {
  if (seg.type !== "html") continue;
  for (const t of seg.texts) { const cl = t.t.replace(/​/g, "").trim(); if (cl) expected.push(cl); }
}

// ── 4a 客户端逐字核对（装稿质量早筛，失败即放弃整篇）──
const textsClient = await evaluate(tabId, `(${xEngine.toString()})(${JSON.stringify("texts")}, null)`);
const actualClient = textsClient.map(b => (b.text || "").replace(/​/g, "").trim()).filter(Boolean);
let missing = [], mismatched = [];
for (const exp of expected) {
  const probe = exp.slice(0, 20);
  const hit = actualClient.find(a => a.includes(probe) || probe.includes(a.slice(0, 20)));
  if (!hit) {
    const hit2 = actualClient.find(a => a.includes(exp.slice(0, 10)));
    if (!hit2) missing.push(exp.slice(0, 40));
    else if (!hit2.includes(exp.slice(0, 20))) mismatched.push({ exp: exp.slice(0, 40), got: hit2.slice(0, 40) });
  }
}
st = await exec(tabId, "state");
const clientVerify = { expected: expected.length, actual: actualClient.length, missing: missing.length, mismatched: mismatched.length, title_ok: st.title === parsed.title };
step("client_verify", clientVerify);
if (missing.length || mismatched.length || !clientVerify.title_ok) {
  fail("verify", `client_load_verify_failed: 装稿客户端早筛未过 missing=${missing.length} mismatched=${mismatched.length} title_ok=${clientVerify.title_ok}——客户端内容本身残缺，服务端核对无意义`, { draftUrl, sample_missing: missing.slice(0, 3) });
}

// ── 4b 服务端持久化探针核对（B-014 判据的服务端证据 + pub-02 非破坏性取证）──
// 探针标签水合重建=纯服务端真相的前提：2026-12-15 sync probe 实验证实 X 文章
// 编辑器无跨标签实时同步（证据 J:\Users\yangda01\Temp\pub02-sync-probe\evidence.md）。
// reactivateFn 传按标签激活的通用版：探针激活的是探针标签自己，不是编辑标签。
const serverReadback = await probeServerReadback({
  draftUrl, evaluateFn: evaluate, execFn: exec,
  reactivateFn: activateTab,
  expectCover: !!cover,
  expect: { texts: expected, title: parsed.title || null },
  openTabFn: openTab, closeTabFn: closeTab,
});
step("server_probe_readback", { ok: serverReadback.ok, tries: serverReadback.tries });
if (!serverReadback.ok) {
  const rb = serverReadback.tries[serverReadback.tries.length - 1] || {};
  fail("verify", `content_not_persisted_server_side: 服务端探针 ${serverReadback.tries.length} 轮水合回读草稿均未齐全（hydrated=${rb.hydrated} missing=${rb.missing} mismatched=${rb.mismatched} hasCover=${rb.hasCover} title_ok=${rb.title_ok}）——内容从未完整持久化到服务端。编辑标签草稿完好未动（本设计相对旧 reload 方案的核心改善：失败不再销毁草稿），可人工进编辑器续救`, { draftUrl, probe_tries: serverReadback.tries, sample_missing: serverReadback.sample_missing || [] });
}
log(`服务端持久化探针 ✓（${serverReadback.tries.length} 轮水合命中，编辑标签全程零 reload）`);
st = serverReadback.state;
// B-014：cover_ok 只认服务端探针回读证据，绝不回退到前端 st.hasCover——
// 前端「移除照片」按钮那行本地态就是事故误报本体。带封面的稿子走到这里
// serverReadback 必已成立（否则上面已 fail）。2026-12-15 机制更新：证据来源从
// 「编辑标签 reload 回读」换成「探针标签水合回读」，cover_evidence 记为
// server_probe_readback；文本/标题同样以探针服务端读数为准。
const verify = { expected: expected.length, actual: actualClient.length, missing: 0, mismatched: 0, client_verify: clientVerify, server_probe_tries: serverReadback.tries.length, title_ok: st.title === parsed.title, cover_ok: cover ? !!(serverReadback.state && serverReadback.state.hasCover) : true, cover_evidence: cover ? "server_probe_readback" : "no_cover", observed_imgs: st.imgs, expected_inline: parsed.segments.filter(s => s.type === "image").length };
step("verify", verify);

// ═══ 步骤 5：点发布 + 确认 + oEmbed 核验 ═══
// 装稿清理后编辑器仍在异步收尾，第一次点击常被吞：轮询式点（同窗口幂等），弹窗出现即停。
// 实操证据驱动：probe 实例第一次点击落空、隔秒手工再点即出弹窗。壳层时机适配，非引擎改动。
// 发布前必须重新激活编辑标签：探针核对期间探针标签抢占了前台激活，
// 编辑标签失去焦点时发布按钮点击可能被吞。
await reactivateTab();
await sleep(1500);
let dialogSeen = false, pubClicked = false;
for (let round = 0; round < 4 && !dialogSeen; round++) {
  const pub1 = await evaluate(tabId, `(() => {
    const b = [...document.querySelectorAll('[role=button],button')].find(b => (b.getAttribute('aria-label') || b.innerText || '').trim() === '发布' && b.offsetParent !== null);
    if (!b) return { clicked: false };
    b.click();
    return { clicked: true };
  })()`);
  if (pub1.clicked) pubClicked = true;
  for (let w = 0; w < 4 && !dialogSeen; w++) {
    await sleep(1000);
    dialogSeen = (await evaluate(tabId, `document.querySelectorAll('[role=dialog]').length`)) > 0;
  }
}
if (!pubClicked) fail("publish", "publish_button_not_found", { draftUrl });
if (!dialogSeen) fail("publish", "publish_dialog_never_appeared", { draftUrl });
const pub2 = await evaluate(tabId, `(() => {
  const ds = [...document.querySelectorAll('[role=dialog]')];
  const d = ds[ds.length - 1];
  if (!d) return { clicked: false, reason: "no dialog" };
  const b = [...d.querySelectorAll('button,[role=button]')].find(x => (x.getAttribute('aria-label') || x.innerText || '').trim() === '发布');
  if (!b) return { clicked: false, reason: "no publish in dialog" };
  b.click();
  return { clicked: true };
})()`);
if (!pub2.clicked) fail("publish", `confirm_${pub2.reason}`, { draftUrl });
let postUrl = null;
for (let i = 0; i < 25 && !postUrl; i++) {
  await sleep(1000);
  const s = await evaluate(tabId, "({url:location.href,snip:document.body.innerText.match(/已发布|已发送/g)||[]})");
  if (/status\/\d+/.test(s.url)) postUrl = s.url;
}
if (!postUrl) fail("publish", "no_post_url_redirect", { draftUrl });
const postId = postUrl.match(/status\/(\d+)/)[1];
step("publish", { postId, postUrl });

// oEmbed 公开核验（CTO 裁决终态判据：type=rich+author 正确+img 计数）
let oe = null;
for (let a = 0; a < 4 && !(oe && oe.ok); a++) { oe = oembed(postUrl); if (!oe.ok) await sleep(4000); }
step("oembed", oe);
if (!oe.ok || oe.type !== "rich") fail("oembed", `oembed_not_resolvable:${JSON.stringify(oe)}`, { postUrl });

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
  liveCover = await readLiveCover(evaluate, tabId);
  step("live_cover", liveCover);
  if (!liveCover.confirmed) {
    coverDefect = liveCover.readView ? "missing_live" : "unverifiable";
    log(`封面在网实读未通过（${coverDefect}）：readView=${!!liveCover.readView} coverBeforeTitle=${!!liveCover.coverBeforeTitle} mediaCount=${liveCover.mediaCount ?? "n/a"}——文章已发出但封面核验不成立，需人工走编辑文章通道补封面`);
  } else {
    log(`封面在网实读 ✓ ${liveCover.coverUrl}`);
  }
}

// ═══ 串帖：长文发布后自动配发 quote 引流钩帖（站主 12-14 令启用）═══
// 钩帖文案默认取 note.md 同目录 quote-copy.txt，--quote-copy <path> 可覆盖，
// --no-quote 整段关闭。钩帖成败不反向影响长文已成立的落账；但 B-014 起
// 封面在网核验未通过时钩帖整段暂停（不给缺陷文章引流）。quote-post.mjs 自带发前
// 幂等闸（主页已有同文案钩帖直接返回既有链接），重复出库不会双发。
const runQuote = async (articleUrl) => {
  if (args.includes("--no-quote")) { log("串帖：--no-quote 明示关闭，跳过"); return { ran: false, disabled: true }; }
  if (coverDefect) { log(`串帖：封面核验未通过（${coverDefect}），暂停配发钩帖——先修封面再引流`); return { ran: false, held_for_cover_defect: coverDefect }; }
  const qPath = opt("--quote-copy", null) ? resolve(opt("--quote-copy")) : join(dirname(mdPath), "quote-copy.txt");
  if (!existsSync(qPath)) { log(`串帖：未找到钩帖文案 ${qPath}，跳过`); return { ran: false, missing_copy: qPath }; }
  log(`串帖：配发钩帖，文案 ${qPath}`);
  const r = spawnSync(process.execPath, [join(HERE, "quote-post.mjs"), "--url", articleUrl, "--text", qPath], { encoding: "utf8", timeout: 420000 });
  const out = `${r.stdout || ""}\n${r.stderr || ""}`;
  const m = out.match(/(?:QUOTE POSTED|ALREADY QUOTED) (\S+)/);
  const quoteUrl = m ? m[1] : null;
  const result = { ran: true, exit: r.status, error: r.error ? String(r.error).slice(0, 120) : null, quoteUrl, tail: out.trim().split("\n").slice(-6).join(" | ").slice(0, 500) };
  step("quote", result);
  if (quoteUrl) log(`串帖：钩帖在网 ${quoteUrl}${r.status === 0 && /ALREADY QUOTED/.test(out) ? "（幂等闸命中既有帖）" : ""}`);
  else log(`串帖：钩帖未确认发出（exit=${r.status}${r.error ? " " + r.error : ""}）——长文不受影响，钩帖可单独补跑 quote-post.mjs`);
  return result;
};

// 生产模式到此收官（真稿留在网上）；harness 模式进入删除清理
if (MODE === "production") {
  const quoteResult = await runQuote(postUrl);
  const ledgerFact = opt("--fact", null);
  if (ledgerFact) {
    const { writeFileSync: wf } = await import("node:fs");
    const nowIso = new Date().toISOString();
    const payload = {
      account: "@ymtuanlive", channel: "x_article", day: opt("--day", ""),
      draft_id: draftId, due_at: nowIso, editor: draftUrl,
      editor_readback: { draft_id: draftId, cover_ok: verify.cover_ok, title_ok: verify.title_ok,
        matched_blocks: `${verify.expected - verify.missing}/${verify.expected}`,
        observed_imgs: verify.observed_imgs, expected_inline: verify.expected_inline,
        cover_evidence: verify.cover_evidence, server_readback_tries: serverReadback ? serverReadback.tries.length : 0 },
    };
    const outcome = {
      account: "@ymtuanlive", fingerprint: opt("--digest", ""), observed_at: nowIso,
      post_id: postId, published_at: nowIso, revision: +opt("--rev", 1),
      source: "x-article-publish-shell", state: "public_oembed_rich", url: postUrl,
      public_media: { html_imgs: oe.html_imgs, expected_inline_count: verify.expected_inline,
        cover: !cover ? "none" : liveCover && liveCover.confirmed ? "live_verified" : coverDefect || "unverifiable",
        cover_url_live: liveCover && liveCover.coverUrl || null,
        cover_evidence: cover ? "live_page_dom_read" : "no_cover", oembed_type: oe.type },
      quote: quoteResult && quoteResult.ran ? { quote_url: quoteResult.quoteUrl, exit: quoteResult.exit, dedup: !!quoteResult.preflight_dedup } : { skipped: true, reason: quoteResult && quoteResult.missing_copy ? "copy_missing" : "disabled" },
    };
    wf("ledger-payload.json", JSON.stringify(payload, null, 1));
    wf("ledger-outcome.json", JSON.stringify(outcome, null, 1));
    try {
      execFileSync("python", ["record-ledger.py", opt("--db", "J:/PigeonYang/yangmao-ops/state/ops.sqlite3"),
        "--task", opt("--task", "0"), "--day", opt("--day", ""), "--fact", ledgerFact,
        "--rev", opt("--rev", "1"), "--digest", opt("--digest", ""), "--draft-id", draftId,
        "--post-url", postUrl, "--post-id", postId, "--payload", "ledger-payload.json", "--outcome", "ledger-outcome.json"],
        { encoding: "utf8", stdio: "inherit" });
      step("ledger", { fact: ledgerFact, carrier: "x-article-publish-shell" });
    } catch (e) {
      log(`LEDGER WRITE FAILED: ${String(e).slice(0, 200)} — 帖子已发布，落账失败需人工补账！`);
      finish({ ok: true, postId, postUrl, verify, ledger: "write_failed" });
      process.exit(3);
    }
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
  finish({ ok: true, postId, postUrl, verify, quote: quoteResult });
  console.log(`PUBLISHED ${postUrl}${quoteResult && quoteResult.quoteUrl ? " QUOTED " + quoteResult.quoteUrl : ""}`);
  process.exit(0);
}

// ═══ harness 专属：先串帖再删除清理（长文+钩帖双双核验后双双删除）═══
const quoteResult = await runQuote(postUrl);
const deleteOne = async (url, label) => {
  await evaluate(tabId, `location.href=${JSON.stringify(url)}`);
  await sleep(5000);
  const menu = await evaluate(tabId, `(() => {
  const b = document.querySelector('[data-testid=caret]') || [...document.querySelectorAll('[role=button]')].find(b => /更多|more/i.test(b.getAttribute('aria-label') || ''));
  if (!b) return { clicked: false };
  b.click();
  return { clicked: true };
})()`);
  if (!menu.clicked) fail("cleanup", `${label}_caret_not_found`, { postUrl });
  await sleep(1200);
  const del = await evaluate(tabId, `(() => {
  const item = [...document.querySelectorAll('[role=menuitem],button')].find(b => /删除|delete/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
  if (!item) return { clicked: false };
  item.click();
  return { clicked: true };
})()`);
  if (!del.clicked) fail("cleanup", `${label}_delete_menuitem_not_found`, { postUrl });
  await sleep(1500);
  const fin = await evaluate(tabId, `(() => {
  const b = document.querySelector('[data-testid=confirmationSheetConfirm]');
  if (!b) return { clicked: false };
  b.click();
  return { clicked: true };
})()`);
  if (!fin.clicked) fail("cleanup", `${label}_confirm_sheet_missing`, { postUrl });
  await sleep(3000);
  const gone = oembed(url);
  return { url, gone, verified: gone.ok === false && gone.http === 404 };
};
// 先删钩帖再删长文（钩帖删了引用卡自然消失，顺序反过来长文先没时钩帖变残文更难看）
let quoteCleanup = null;
if (quoteResult && quoteResult.quoteUrl && !quoteResult.preflight_dedup) {
  quoteCleanup = await deleteOne(quoteResult.quoteUrl, "quote");
  step("quote_cleanup", quoteCleanup);
}
const articleCleanup = await deleteOne(postUrl, "article");
step("cleanup", { deleted: true, oembed_after: articleCleanup.gone, verified_gone: articleCleanup.verified });
// B-014：harness 同样执行封面在网实读规矩——封面核验不成立时整链判失败，
// 不许靠「反正删掉了」把缺陷洗绿。
const allClean = articleCleanup.verified && (!quoteCleanup || quoteCleanup.verified) && !coverDefect;
finish({ ok: allClean, postId, postUrl, verify, live_cover: liveCover, cover_defect: coverDefect, cleanup_verified: articleCleanup.verified, quote_cleanup: quoteCleanup });
console.log(allClean ? `PUBLISH+CLEANUP OK ${postUrl}` : coverDefect ? `COVER DEFECT ${coverDefect} ${postUrl}` : `CLEANUP UNVERIFIED ${postUrl}`);
process.exit(allClean ? 0 : 1);
