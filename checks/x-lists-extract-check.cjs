// x-lists captureBatchInPage testid-free 提取 harness（12-20 三期裁决）。
// 覆盖两路：
//   A. jsdom 固件直跑页内提取函数——canonical/time 两形态、正文启发式、
//      互动数中英 aria、context 顶行、三类降级形态（正文缺/aria 不可解/零图片）。
//   B. transport 失败路径自证——模拟 timeline_gap 结束，finish detail 必须
//      同时带 capture_boundary 摘要与 dom_forensics（站长硬门：缺键即红）。
//   C. 批次级增量落盘——transport 每批 POST action=batch（失败静默降级、
//      finish 仍交全集），run() 每批解析后触发一次 onBatch。
// Chrome APIs 全 fake；YangmaoLists.run 在 B 段 stub。
const fs=require("fs");
const path=require("path");
const transportSrc=fs.readFileSync(
  path.join(__dirname,"..","browser-extension","x-list-transport.js"),"utf8");
const xlistsSrc=fs.readFileSync(
  path.join(__dirname,"..","browser-extension","x-lists.js"),"utf8");
const {JSDOM}=require(path.join(__dirname,"harness-env","node_modules","jsdom"));

let pass=0,fail=0;
const results=[];
function check(name,cond,extra){
  if(cond){pass++;results.push(`PASS ${name}`);}
  else{fail++;results.push(`FAIL ${name}${extra?" :: "+extra:""}`);}
}

// ============================ Part A: 页内提取 ============================
eval(xlistsSrc);
const ListsModule=globalThis.YangmaoLists;
const captureSource=globalThis.YangmaoLists.captureSource;
check("A.captureSource-exported",typeof captureSource==="string"&&captureSource.includes("captureBatchInPage"));

// —— 修复一回归闸：captureBatchInPage 函数体内不得出现 scrollIntoView ——
// 12-21 P0：对 pending 行逐轮 scrollIntoView 会把行拽出稳定停留态、抵消主滚动，
// retry resolved 恒 0 且 batch 数归零。源码级断言，直接查函数体文本。
{
  const fnBody=globalThis.YangmaoLists.captureSource;
  const scrollHit=fnBody?fnBody.includes("scrollIntoView"):true;
  check("A.no-scrollintoview",!scrollHit,scrollHit?"captureBatchInPage 仍含 scrollIntoView":"ok");
}

// —— 2026-12-22 站长令回归闸：水合重试预算压回 1 轮×1500-2500ms ——
// job53/56 实测 4 轮均 waited≈8.1s、resolved=0 全白等；源码级断言防回涨。
{
  const src=globalThis.YangmaoLists.captureSource;
  const roundsHit=/HYDRATION_RETRY_MAX_ROUNDS\s*=\s*1/.test(src);
  const minHit=/HYDRATION_RETRY_WAIT_MIN_MS\s*=\s*1500/.test(src);
  const maxHit=/HYDRATION_RETRY_WAIT_MAX_MS\s*=\s*2500/.test(src);
  check("A.hydration-budget.rounds1",roundsHit);
  check("A.hydration-budget.wait-range",minHit&&maxHit);
}

// 六期起 captureBatchInPage 为 async（页内水合重试含真实等待），
// runCapture 必须 await；setup(dom) 钩子供水合恢复固件在轮询窗内
// 定时改写 DOM 模拟 X 水合完成。
async function runCapture(html,setup){
  const dom=new JSDOM(`<html><body>${html}</body></html>`,
    {url:"https://x.com/i/lists/123456",runScripts:"outside-only"});
  const doc=dom.window.document;
  // jsdom 固定返回 "prerender"——页内函数以此为准，测试须显式置可见。
  Object.defineProperty(doc,"visibilityState",{get:()=>"visible",configurable:true});
  if(setup)setup(dom);
  const fn=dom.window.eval("("+captureSource+")");
  return await fn();
}

const partA=(async()=>{
// 真实 snowflake id（job44 原件）：posted_at_raw 一律取推导值,
// DOM time 仅作 anomaly 对照——固件 DOM datetime 与推导值一致以免误触。
const SID_A="2134564872880816145"; // -> 2026-12-20T08:21:38.649Z
const SID_A_ISO="2026-12-20T08:21:38.649Z";
const SID_B="2134564459683446831"; // -> 2026-12-20T08:20:00.135Z
const SID_B_ISO="2026-12-20T08:20:00.135Z";
const SID_C="2134563491839431049"; // -> 2026-12-20T08:16:09.383Z
const SID_C_ISO="2026-12-20T08:16:09.383Z";
const HEADER_LINK_TIME=`
  <div>
    <a href="/capcutapp">CapCut</a>
    <a href="/capcutapp">@capcutapp</a>
    <a href="/capcutapp/status/${SID_A}"><time datetime="2026-12-20T08:21:38.000Z">1分钟</time></a>
  </div>`;
const HEADER_SIBLING_TIME=`
  <div>
    <a href="/capcutapp">CapCut</a>
    <a href="/capcutapp">@capcutapp</a>
    <a href="/capcutapp/status/${SID_B}">详情</a>
    <time datetime="2026-12-20T08:20:00.000Z">1分钟</time>
  </div>`;
const HEADER_NO_TIME=`
  <div>
    <a href="/capcutapp">CapCut</a>
    <a href="/capcutapp">@capcutapp</a>
    <a href="/capcutapp/status/${SID_C}">详情</a>
  </div>`;
const HEADER_BAD_SID=`
  <div>
    <a href="/capcutapp">CapCut</a>
    <a href="/capcutapp/status/99999999999999999999999">详情</a>
  </div>`;
const BODY_ZH='<div lang="zh"><span>我们很高兴能参与 ChatGPT for Marketing 的发布！使用 CapCut 插件把营销创意变成视频。</span></div>';
const BODY_EN='<div lang="en"><span>Ship marketing videos faster with our plugin.</span></div>';
const TRANSLATE_ROW='<div>翻译自 英语 <button>显示原文</button></div>';
const GROUP_ZH='<div role="group" aria-label="26 条回复、155 转帖、264 次点赞、118 次收藏、30 次查看"><button><span>26</span></button><button><span>155</span></button><button><span>264</span></button></div>';
const GROUP_EN='<div role="group" aria-label="5 replies, 12 reposts, 88 likes, 3 bookmarks, 1.2K views"><button>5</button><button>12</button><button>88</button></div>';
const GROUP_BAD='<div role="group" aria-label="actions bar"><button>x</button></div>';
const IMG_TAG='<img src="https://pbs.twimg.com/media/GabcXYZ?format=jpg&name=small">';

// —— 形态 (i)：time 在 canonical 链接内（旧形态，兼容断言）——
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${TRANSLATE_ROW}${BODY_ZH}${GROUP_ZH}${IMG_TAG}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.form-link-time.record",!!rec,JSON.stringify(r.records?.[0]).slice(0,200));
  check("A.form-link-time.status_id",rec?.status_id===SID_A,rec?.status_id);
  check("A.form-link-time.author",rec?.author==="capcutapp",rec?.author);
  check("A.form-link-time.posted_at",rec?.posted_at_raw===SID_A_ISO,rec?.posted_at_raw);
  check("A.form-link-time.time_source",r.records?.[0]?.probe?.time_source==="link",JSON.stringify(r.records?.[0]?.probe));
  check("A.form-link-time.posted_source",r.records?.[0]?.probe?.posted_at_source==="snowflake",JSON.stringify(r.records?.[0]?.probe));
  check("A.form-link-time.no-anomaly",!r.records?.[0]?.probe?.posted_at_anomaly,JSON.stringify(r.records?.[0]?.probe?.posted_at_anomaly));
  check("A.form-link-time.timeline_kind",rec?.timeline_kind==="original",rec?.timeline_kind);
}
// —— 形态 (ii)：time 在链接外（同级兄弟，新形态）——
{
  const r=await runCapture(`<article>${HEADER_SIBLING_TIME}${BODY_EN}${GROUP_EN}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.form-sibling-time.record",!!rec,JSON.stringify(r.records?.[0]).slice(0,200));
  check("A.form-sibling-time.status_id",rec?.status_id===SID_B,rec?.status_id);
  check("A.form-sibling-time.posted_at",rec?.posted_at_raw===SID_B_ISO,rec?.posted_at_raw);
  check("A.form-sibling-time.time_source",r.records?.[0]?.probe?.time_source==="article",JSON.stringify(r.records?.[0]?.probe));
  check("A.form-sibling-time.posted_source",r.records?.[0]?.probe?.posted_at_source==="snowflake",JSON.stringify(r.records?.[0]?.probe));
}
// —— snowflake：DOM time 与推导冲突记 anomaly 不静默 ——
{
  const r=await runCapture(`<article><div>
    <a href="/capcutapp">Cap</a>
    <a href="/capcutapp/status/${SID_A}"><time datetime="2020-01-01T00:00:00.000Z">旧</time></a>
    </div>${BODY_EN}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.snowflake.anomaly-posted",rec?.posted_at_raw===SID_A_ISO,rec?.posted_at_raw);
  check("A.snowflake.anomaly",probe?.posted_at_anomaly?.posted_at_dom==="2020-01-01T00:00:00.000Z"&&probe.posted_at_anomaly.posted_at_derived===SID_A_ISO,JSON.stringify(probe?.posted_at_anomaly));
}
// —— snowflake：status_id 位数异常降级为空 + probe 记账 ——
{
  const r=await runCapture(`<article>${HEADER_BAD_SID}${BODY_EN}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.snowflake.bad-id.record",!!rec&&rec.status_id==="99999999999999999999999");
  check("A.snowflake.bad-id.empty",rec?.posted_at_raw==="",rec?.posted_at_raw);
  check("A.snowflake.bad-id.probe",probe?.snowflake_invalid===true&&probe?.degraded===true,JSON.stringify(probe));
}
// —— 正文启发式：正文块必中；header/翻译行/互动条不得混入 ——
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${TRANSLATE_ROW}${BODY_ZH}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.text.body-won",typeof rec?.text==="string"&&rec.text.startsWith("我们很高兴"),rec?.text?.slice(0,60));
  check("A.text.no-header",!!rec&&!rec.text.includes("@capcutapp")&&!rec.text.includes("17小时"),rec?.text?.slice(0,80));
  check("A.text.no-translate-row",!!rec&&!rec.text.includes("翻译自")&&!rec.text.includes("显示原文"),rec?.text?.slice(0,80));
  check("A.text.no-metric-chatter",!!rec&&!rec.text.includes("条回复")&&!rec.text.includes("转帖"),rec?.text?.slice(0,80));
  check("A.text.probe-candidates",Array.isArray(probe?.text_candidates)&&probe.text_candidates.length>=1&&typeof probe.text_candidates[0].text_len==="number",JSON.stringify(probe?.text_candidates));
}
// —— 互动数：中文 aria 全量解析 ——
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${BODY_ZH}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.metrics.zh.replies",rec?.replies==="26",rec?.replies);
  check("A.metrics.zh.reposts",rec?.reposts==="155",rec?.reposts);
  check("A.metrics.zh.likes",rec?.likes==="264",rec?.likes);
  check("A.metrics.raw-kept",rec?.metrics_raw?.aria?.includes("264 次点赞")&&String(rec.metrics_raw.parsed?.likes).includes("264"),JSON.stringify(rec?.metrics_raw));
}
// —— 互动数：英文 aria 全量解析（K 单位保留字符串）——
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_EN}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.metrics.en.replies",rec?.replies==="5",rec?.replies);
  check("A.metrics.en.reposts",rec?.reposts==="12",rec?.reposts);
  check("A.metrics.en.likes",rec?.likes==="88",rec?.likes);
  check("A.metrics.en.views-detail",rec?.metrics_raw?.parsed?.views?.includes("1.2K"),JSON.stringify(rec?.metrics_raw?.parsed));
}
// —— context 顶行启发式 ——
{
  const r=await runCapture(`<article><div>张三 转帖了</div>${HEADER_LINK_TIME}${BODY_ZH}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.context.heuristic",rec?.timeline_kind==="context",rec?.timeline_kind);
  check("A.context.probe-source",r.records?.[0]?.probe?.context_source==="heuristic",JSON.stringify(r.records?.[0]?.probe));
  check("A.context.not-in-text",!!rec&&!rec.text.includes("转帖了"),rec?.text?.slice(0,80));
}
// —— 降级 (a)：正文块缺失（article 只有 header+互动条）出 record、text 空、记账不 throw ——
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.degrade-no-text.record",!!rec&&rec.status_id===SID_A,JSON.stringify(r.records?.[0]).slice(0,200));
  check("A.degrade-no-text.text-empty",rec?.text==="",rec?.text);
  check("A.degrade-no-text.probe",probe?.text_source==="none"||probe?.text_source==="testid",JSON.stringify(probe));
}
// —— 降级 (b)：group aria 不可解/缺失 → metrics 空串 + probe 记账 ——
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_BAD}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.degrade-bad-aria.record",!!rec&&rec.status_id===SID_A);
  check("A.degrade-bad-aria.metrics-empty",rec?.likes===""&&rec?.reposts===""&&rec?.replies==="",JSON.stringify({l:rec?.likes,r:rec?.reposts,p:rec?.replies}));
  check("A.degrade-bad-aria.probe",r.records?.[0]?.probe?.metrics_note==="group_aria_unparsed",JSON.stringify(r.records?.[0]?.probe));
}
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.degrade-no-group.record",!!rec);
  check("A.degrade-no-group.metrics-empty",rec?.likes===""&&rec?.reposts===""&&rec?.replies==="");
  check("A.degrade-no-group.probe",r.records?.[0]?.probe?.metrics_note==="group_absent",JSON.stringify(r.records?.[0]?.probe));
}
// —— 降级 (c)：零图片命中 → images 为空数组不 throw ——
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_ZH}</article>`);
  const rec=r.records?.[0]?.record;
  check("A.degrade-no-img.record",!!rec);
  check("A.degrade-no-img.images-empty",Array.isArray(rec?.images)&&rec.images.length===0,JSON.stringify(rec?.images));
}
// —— 降级：article 无 time（L3）仍出 record，posted_at 走 snowflake 推导 ——
{
  const r=await runCapture(`<article>${HEADER_NO_TIME}${BODY_EN}</article>`);
  const rec=r.records?.[0]?.record;
  const probe=r.records?.[0]?.probe;
  check("A.degrade-no-time.record",!!rec&&rec.status_id===SID_C);
  check("A.degrade-no-time.posted-derived",rec?.posted_at_raw===SID_C_ISO,rec?.posted_at_raw);
  check("A.degrade-no-time.probe",probe?.time_source==="none"&&probe?.posted_at_source==="snowflake"&&probe?.degraded===false,JSON.stringify(probe));
}
// —— 无 canonical 链接行：仅 probe 行，dom_at_enumeration 保留 ——
{
  const r=await runCapture(`<article><div><div>无链接行</div></div></article>`);
  const row=r.records?.[0];
  check("A.no-canonical.probe-only",!row?.record&&!!row?.probe,JSON.stringify(row).slice(0,200));
  check("A.no-canonical.enumeration",row?.probe?.dom_at_enumeration?.status_link_count===0&&row?.probe?.article_times===0,JSON.stringify(row?.probe));
}
// —— 图片：pbs.twimg.com/media 命中 + has_video 旗标 ——
{
  const r=await runCapture(`<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_ZH}${IMG_TAG}<video src="x"></video></article>`);
  const rec=r.records?.[0]?.record;
  check("A.img.media-hit",rec?.images?.length===1&&rec.images[0].includes("pbs.twimg.com/media"),JSON.stringify(rec?.images));
  check("A.img.has-video",rec?.has_video===true&&r.records?.[0]?.probe?.has_video===true);
}
// —— 正文污染（job44 posts[2] 实证形态）：header/翻译行与正文并进同一
//    叶子块（无 time 元素 → headerBlock 缺失路径），剥前缀后只留正文 ——
{
  const polluted=`
    <article><div>
      <div><a href="/AYi_AInotes">AYi</a> <a href="/AYi_AInotes/status/${SID_C}">详情</a></div>
      <div>Addy Osmani @addyosmani 12月19日 翻译自 英语 显示原文 端到端（E2E）测试非常适合配合你的智能体，检查用户从开始到结束的完整操作流程。Claude Code 可以启动你的应用，并像用户一样逐步点击操作。</div>
    </div></article>`;
  const r=await runCapture(polluted);
  const rec=r.records?.[0]?.record;
  check("A.pollution-merged.record",!!rec,JSON.stringify(r.records?.[0]).slice(0,200));
  check("A.pollution-merged.body-only",!!rec&&rec.text.startsWith("端到端（E2E）测试"),rec?.text?.slice(0,60));
  check("A.pollution-merged.no-header",!!rec&&!rec.text.includes("@addyosmani")&&!rec.text.includes("Addy Osmani"),rec?.text?.slice(0,80));
  check("A.pollution-merged.no-date",!!rec&&!rec.text.includes("12月19日"),rec?.text?.slice(0,80));
  check("A.pollution-merged.no-translate",!!rec&&!rec.text.includes("翻译自")&&!rec.text.includes("显示原文"),rec?.text?.slice(0,80));
}
// —— 正文对照（job44 posts[0] 干净形态）：分离 header + lang 正文，正文不剥 ——
{
  const clean=`
    <article><div>
      <div><a href="/qihang_zeng6688">曾启航</a> <a href="/qihang_zeng6688">@qihang_zeng6688</a> <a href="/qihang_zeng6688/status/${SID_A}"><time datetime="2026-12-20T08:21:38.000Z">1分钟</time></a></div>
      <div lang="zh">马斯克买下X的后劲越来越明显 独立自媒体记者Nick Shirley在台上演讲时说得很直接</div>
    </div></article>`;
  const r=await runCapture(clean);
  const rec=r.records?.[0]?.record;
  check("A.clean.body",!!rec&&rec.text.startsWith("马斯克买下X"),rec?.text?.slice(0,60));
  check("A.clean.no-header",!!rec&&!rec.text.includes("@qihang_zeng6688"),rec?.text?.slice(0,80));
}
// —— 叶子优先反例：父块同时含 header 与正文时不得选父块 ——
{
  const r=await runCapture(`<article><div>
    <div>
      <div>Some Name @somehandle 12月19日</div>
      <div lang="zh">端到端测试非常适合配合你的智能体检查完整操作流程。</div>
    </div>
    <div><a href="/capcutapp">Cap</a> <a href="/capcutapp/status/${SID_A}">详情</a></div>
  </div></article>`);
  const rec=r.records?.[0]?.record;
  check("A.leaf.parent-not-picked",!!rec&&rec.text.startsWith("端到端测试"),rec?.text?.slice(0,80));
  check("A.leaf.parent-no-header",!!rec&&!rec.text.includes("@somehandle"),rec?.text?.slice(0,80));
}
// —— 防误剥：@提及 开头但无日期签名的正文原样保留 ——
{
  const r=await runCapture(`<article>${HEADER_NO_TIME}<div lang="zh">@friend 这个观点很有意思值得细看研究</div></article>`);
  const rec=r.records?.[0]?.record;
  check("A.mention.not-stripped",!!rec&&rec.text.startsWith("@friend")&&rec.text.includes("值得细看"),rec?.text?.slice(0,80));
}

// ============================ Part A': 未提取行结构普查（五期取证） ============================
// job44 两帧实证样本形态：row3 型（有正文无链接）与 row7 型（空壳无媒体
// 无链接）都须 census 字段齐全;嵌套引用卡（role=link+内层 group）不误判。
const CENSUS_KEYS=["child_div_count","role_distribution","aria_labels","text_head_80","inner_text_len","has_time_pattern"];
// —— row3 型：有正文无链接（div[lang] 文本在,status 链接零） ——
{
  const r=await runCapture(`<article><div>
    <div><div lang="zh">3小时前转的那条评测确实把关键取舍说到点子上了</div>
    <div role="button" aria-label="更多">···</div></div>
  </div></article>`);
  const row=r.records?.[0],probe=row?.probe?.dom_at_enumeration;
  check("A.census-row3.probe-only",!row?.record&&!!probe,JSON.stringify(row).slice(0,120));
  check("A.census-row3.fields",CENSUS_KEYS.every(k=>probe&&k in probe),Object.keys(probe||{}).join(","));
  check("A.census-row3.text",probe?.has_tweet_text===true&&probe?.inner_text_len>0&&probe?.text_head_80.startsWith("3小时前"),JSON.stringify({t:probe?.has_tweet_text,l:probe?.inner_text_len,h:probe?.text_head_80}));
  check("A.census-row3.time-pattern",probe?.has_time_pattern===true,probe?.has_time_pattern);
  check("A.census-row3.roles",probe?.role_distribution?.button===1&&probe?.aria_labels?.includes("更多"),JSON.stringify(probe?.role_distribution));
  check("A.census-row3.size",JSON.stringify(probe).length<=1024,JSON.stringify(probe).length);
}
// —— row7 型：空壳无媒体无链接无文本 ——
{
  const r=await runCapture(`<article><div role="presentation"><div><div></div></div></div></article>`);
  const row=r.records?.[0],probe=row?.probe?.dom_at_enumeration;
  check("A.census-row7.probe-only",!row?.record&&!!probe,JSON.stringify(row).slice(0,120));
  check("A.census-row7.fields",CENSUS_KEYS.every(k=>probe&&k in probe),Object.keys(probe||{}).join(","));
  check("A.census-row7.empty",probe?.inner_text_len===0&&probe?.text_head_80===""&&probe?.has_time_pattern===false,JSON.stringify({l:probe?.inner_text_len,p:probe?.has_time_pattern}));
  check("A.census-row7.flags",probe?.has_media===false&&probe?.has_tweet_text===false&&probe?.has_context===false,JSON.stringify(probe));
  check("A.census-row7.size",JSON.stringify(probe).length<=1024,JSON.stringify(probe).length);
}
// —— 嵌套引用卡行（role=link 引用块+内层 group,无 <a> status 链接）:
//    census 须如实报告 card 结构,不误判为空壳 ——
{
  const r=await runCapture(`<article>
    <div role="link" aria-label="查看帖子详情">
      <div role="group" aria-label="引用卡片">
        <div><div><span>Some Author</span></div>
        <div><div lang="zh">被引用的帖子正文内容会显示在这块区域里</div></div></div>
      </div>
    </div></article>`);
  const row=r.records?.[0],probe=row?.probe?.dom_at_enumeration;
  check("A.census-quote.probe-only",!row?.record&&!!probe,JSON.stringify(row).slice(0,120));
  check("A.census-quote.roles",probe?.role_distribution?.link===1&&probe?.role_distribution?.group===1,JSON.stringify(probe?.role_distribution));
  check("A.census-quote.aria",probe?.aria_labels?.includes("查看帖子详情")&&probe?.aria_labels?.includes("引用卡片"),JSON.stringify(probe?.aria_labels));
  check("A.census-quote.text",probe?.inner_text_len>0&&probe?.text_head_80.length>0,probe?.text_head_80);
}
// —— 引用卡不误判：真帖内嵌引用块仍正常出 record,canonical 取外层 ——
{
  const r=await runCapture(`<article><div>
    <div><a href="/capcutapp">Cap</a> <a href="/capcutapp/status/${SID_A}"><time datetime="${SID_A_ISO}">1分钟</time></a></div>
    <div lang="zh">外层真帖正文,这条引用了一张卡片别被干扰</div>
    <div role="link" aria-label="查看帖子详情"><div role="group" aria-label="引用卡片">
      <div><span>Quoted</span></div><div><div lang="zh">内层引用正文</div></div>
    </div></div>
  </div></article>`);
  const rec=r.records?.[0]?.record;
  check("A.census-quote-nested.record",!!rec&&rec.status_id===SID_A,JSON.stringify(r.records?.[0]?.record||r.records?.[0]).slice(0,160));
}
// —— 时间形态矩阵：中英常见形态命中,普通正文不命中 ——
{
  const cases=[
    ["12月20日 凌晨发的",true],["3分钟前",true],["2小时",true],
    ["posted 5 minutes ago",true],["x 2h",true],["at 09:30 sharp",true],
    ["端到端测试正文没有任何时间",false],["version 3.5 released",false],
  ];
  let ok=true,bad="";
  for(const [txt,exp] of cases){
    const r=await runCapture(`<article><div><div lang="zh">${txt}</div></div></article>`);
    const got=r.records?.[0]?.probe?.dom_at_enumeration?.has_time_pattern;
    if(got!==exp){ok=false;bad=`${txt}=>${got}(want ${exp})`;}
  }
  check("A.census.time-matrix",ok,bad||"8/8");
}

// ============================ Part A'': 六期水合重试 ============================
// job44 census 实锤形态：内容壳（innerText 有、零锚零控件）首轮枚举不判死，
// 原地静置等待+单行重读给水合一次机会；枯竭行记 hydration_retry
// 供 run() 走 anomaly 台账。jsdom 无布局，视口滚动干预不存在；
// 水合由 fixture 定时器在轮询窗内注入 canonical 链接模拟。
// —— 水合恢复：首轮壳、轮询窗内注入 canonical 链接 → 正常提取+resolved ——
{
  const SID_H="2134574544761278571"; // 有效 snowflake
  const shellRow=`<article><div>
    <div><span>Google Antigravity</span> <span>@antigravity</span> <span>13小时</span> <span>00:14</span></div>
    <div lang="zh"><span>在 Antigravity 应用中打造你自己的主题</span></div>
    <img src="https://pbs.twimg.com/media/Gx1?format=jpg&name=small">
  </div></article>`;
  const hydrated=`<div>
    <div><a href="/antigravity">Google Antigravity</a> <a href="/antigravity">@antigravity</a>
    <a href="/antigravity/status/${SID_H}"><time datetime="2026-12-20T08:21:38.000Z">13小时</time></a></div>
    <div lang="zh"><span>在 Antigravity 应用中打造你自己的主题</span></div>
    <div role="group" aria-label="10 条回复、5 次转帖、88 次点赞"><button>10</button></div>
  </div>`;
  const r=await runCapture(`${shellRow}<article>${HEADER_LINK_TIME}${BODY_EN}${GROUP_EN}</article>`,
    dom=>{setTimeout(()=>{const a=dom.window.document.querySelector("article");if(a)a.innerHTML=hydrated;},300);});
  const row0=r.records?.[0];
  check("A.hydrate-recover.record",!!row0?.record&&row0.record.status_id===SID_H,JSON.stringify(row0?.record||row0?.probe).slice(0,200));
  check("A.hydrate-recover.author",row0?.record?.author==="antigravity",row0?.record?.author);
  check("A.hydrate-recover.retry-flag",row0?.probe?.hydration_retry?.resolved===true&&row0.probe.hydration_retry.rounds===1,JSON.stringify(row0?.probe?.hydration_retry));
  check("A.hydrate-recover.sibling-stable",r.records?.[1]?.record?.status_id===SID_A,JSON.stringify(r.records?.[1]?.record?.status_id));
  check("A.hydrate-recover.no-exhausted",!r.hydration||r.hydration.exhausted===0,JSON.stringify(r.hydration));
}
// —— 水合枯竭：四轮重试仍无锚 → probe-only + hydration_retry.resolved=false ——
{
  const r=await runCapture(`<article><div>
    <div><span>Yaosis</span> <span>@yaosiscom</span> <span>46分钟</span></div>
    <div lang="zh"><span>重置的额度根本不耐蹬啊 开的Astra最低 没怎么对话现在就用完62%</span></div>
    <img src="https://pbs.twimg.com/media/Gx2?format=jpg&name=small">
  </div></article>`);
  const row=r.records?.[0];
  check("A.hydrate-exhausted.probe-only",!row?.record&&!!row?.probe,JSON.stringify(row).slice(0,160));
  const hr=row?.probe?.hydration_retry;
  check("A.hydrate-exhausted.flag",hr?.resolved===false&&hr?.rounds===1,JSON.stringify(hr));
  check("A.hydrate-exhausted.waited",hr?.waited_ms>=1500&&hr.waited_ms<=2500,hr?.waited_ms);
  check("A.hydrate-exhausted.info",r.hydration?.candidates===1&&r.hydration?.exhausted===1&&r.hydration?.resolved===0,JSON.stringify(r.hydration));
}
// —— 非候选行不进重试路径（无 hydration_retry 即未耗等待）：
//    广告卡（控件 role）/引用卡（link+group）/非 canonical status 锚
//    （/i/web/status/）/短文本 —— 直接按原逻辑 ——
{
  const adCard=`<article><div>
    <div><span>SomeBrand</span> <span>推广</span> <span>2小时</span></div>
    <div lang="zh"><span>限时优惠券即将到期快来点击了解更多活动详情还有更多惊喜</span></div>
    <div role="button" aria-label="了解更多">了解更多</div>
  </div></article>`;
  const r1=await runCapture(adCard);
  check("A.hydrate-skip.adcard",!r1.records?.[0]?.record&&!r1.records?.[0]?.probe?.hydration_retry,JSON.stringify(r1.records?.[0]?.probe?.hydration_retry));
  const quoteCard=`<article><div>
    <div role="link" aria-label="查看帖子详情"><div role="group" aria-label="引用卡片">
      <div><span>Quoted Author</span></div><div><div lang="zh">被引用的帖子正文内容会显示在这块区域里供人阅读</div></div>
    </div></div></div></article>`;
  const r2=await runCapture(quoteCard);
  check("A.hydrate-skip.quotecard",!r2.records?.[0]?.record&&!r2.records?.[0]?.probe?.hydration_retry,JSON.stringify(r2.records?.[0]?.probe?.hydration_retry));
  const webStatus=`<article><div>
    <div><span>Poster</span> <span>@poster</span> <span>3小时</span> <a href="/i/web/status/1234567890">查看</a></div>
    <div lang="zh"><span>这是一条带非 canonical 状态链接的长文本帖子内容用于测试判定</span></div>
  </div></article>`;
  const r3=await runCapture(webStatus);
  check("A.hydrate-skip.webstatus",!r3.records?.[0]?.record&&!r3.records?.[0]?.probe?.hydration_retry&&r3.records?.[0]?.probe?.dom_at_enumeration?.status_link_count===1,JSON.stringify(r3.records?.[0]?.probe).slice(0,200));
  const r4=await runCapture(`<article><div><div>无链接行</div></div></article>`);
  check("A.hydrate-skip.shorttext",!r4.records?.[0]?.record&&!r4.records?.[0]?.probe?.hydration_retry,JSON.stringify(r4.records?.[0]?.probe?.hydration_retry));
}
})();

// ============================ Part C: executeScript target 作用域静态检查 ============================
// 病害类（job44 实证）：executeScript target 对象字面量引用未声明变量——
// {tabId:id,...} 中 id 只在 navigate 形参里存在，run() 作用域无声明，
// 运行期 ReferenceError 被下游 catch 静默吞掉，取证链空转。
// 方法：词法剥离注释/字符串/正则字面量 → 函数作用域树 → 每处
// executeScript 的 target 表达式标识符须在祖先作用域链有声明。
const GLOBALS=new Set(["chrome","document","window","globalThis","location","fetch",
  "setTimeout","clearTimeout","setInterval","JSON","Math","Date","Promise","Number",
  "String","Boolean","Array","Object","RegExp","Map","Set","Intl","console","Buffer",
  "URL","URLSearchParams","navigator","history","self","undefined","null","true","false",
  "Error","TypeError","eval","BigInt","parseInt","parseFloat","isNaN","isFinite"]);

function stripSource(src){
  let out="",i=0;const n=src.length;
  while(i<n){
    const c=src[i];
    if(c==="/"&&src[i+1]==="/"){let j=src.indexOf("\n",i);if(j<0)j=n;out+=" ".repeat(j-i);i=j;continue;}
    if(c==="/"&&src[i+1]==="*"){let j=src.indexOf("*/",i+2);if(j<0)j=n-2;j+=2;out+=" ".repeat(j-i);i=j;continue;}
    if(c==="'"||c==='"'||c==="`"){
      let j=i+1;while(j<n&&src[j]!==c){if(src[j]==="\\")j++;j++;}
      j=Math.min(j+1,n);
      out+=src.slice(i,j).replace(/[^\n]/g," ");i=j;continue;
    }
    if(c==="/"){
      // 正则字面量判定：前一有效字符非表达式结尾时视为正则
      let k=out.length-1;while(k>=0&&/\s/.test(out[k]))k--;
      const p=k>=0?out[k]:"";
      if(!/[\w$)\]}]/.test(p)){
        let j=i+1,cls=false;
        while(j<n){
          if(src[j]==="\\"){j+=2;continue;}
          if(src[j]==="[")cls=true;
          else if(src[j]==="]")cls=false;
          else if(src[j]==="/"&&!cls){j++;break;}
          else if(src[j]==="\n")break;
          j++;
        }
        while(j<n&&/[a-z]/i.test(src[j]))j++;
        out+=" ".repeat(j-i);i=j;continue;
      }
    }
    out+=c;i++;
  }
  return out;
}
const splitParams=s=>String(s||"").split(",").map(p=>p.trim().replace(/^[.{[]+/,"").replace(/[}\]=].*$/,"").trim()).filter(p=>/^[A-Za-z_$][\w$]*$/.test(p));
function matchBrace(clean,pos){
  let depth=0;
  for(let i=pos;i<clean.length;i++){
    if(clean[i]==="{")depth++;
    else if(clean[i]==="}"){depth--;if(depth===0)return i;}
  }
  return clean.length-1;
}
function matchParenBack(clean,closePos){
  let depth=0;
  for(let i=closePos;i>=0;i--){
    if(clean[i]===")")depth++;
    else if(clean[i]==="("){depth--;if(depth===0)return i;}
  }
  return -1;
}
// 块级作用域树：每个 `{` 一块，函数体块带形参；let/const/catch/for 绑定
// 块内可见，var 与具名 function 提升到最近函数块。必须块级——job44 病害
// 形态正是「同名 const 声明在兄弟 try 块内」，函数级提升会把它掩盖。
function buildBlockTree(clean){
  const blocks=[{start:0,end:clean.length-1,parent:-1,params:[],isFunc:true,local:new Set(),varNames:[]}]; // 模块根视作函数
  const stack=[0];
  for(let i=0;i<clean.length;i++){
    if(clean[i]==="{"){
      let j=i-1;while(j>=0&&/\s/.test(clean[j]))j--;
      let params=[],isFunc=false;
      if(clean[j]!==")"){
        const am=clean.slice(0,j+1).match(/([A-Za-z_$][\w$]*)\s*=>$/);
        if(am){params=[am[1]];isFunc=true;}
      }else{
        const open=matchParenBack(clean,j);
        const paramsText=open>=0?clean.slice(open+1,j):"";
        let h=open-1;while(h>=0&&/\s/.test(clean[h]))h--;
        const hm=clean.slice(0,h+1).match(/([A-Za-z_$][\w$]*)\s*$/);
        const head=hm?hm[1]:"";
        const after=clean.slice(j+1,i).trim();
        if(after.startsWith("=>")||head==="function"||(head&&/function\s*$/.test(clean.slice(0,hm.index)))){params=splitParams(paramsText);isFunc=true;}
        else if(head==="for"||head==="catch"){params=splitParams(paramsText);} // 块内绑定
        else if(head&&!["if","while","switch"].includes(head)){params=splitParams(paramsText);isFunc=true;} // 方法简写
      }
      const parent=stack[stack.length-1];
      blocks.push({start:i,end:clean.length-1,parent,params,isFunc,local:new Set(),varNames:[]});
      stack.push(blocks.length-1);
    }else if(clean[i]==="}"){
      const top=stack.pop();
      if(top!==undefined)blocks[top].end=i;
    }
  }
  // 块自身文本（剔除子块区间）扫 let/const/var/具名 function/表达式箭头形参；
  // var 与具名 function 提升归属最近函数块。
  const declRe=/(?:\b(let|const|var)\s+)(\{[^}]*\}|\[[^\]]*\]|[A-Za-z_$][\w$]*)/g;
  const fnRe=/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g;
  const arrowRe=/(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*=>(?!\s*\{)/g;
  const identRe=/[A-Za-z_$][\w$]*/g;
  const addAll=(set,raw)=>{if(!raw)return;for(const mm of String(raw).matchAll(identRe))set.add(mm[0]);};
  for(let bi=0;bi<blocks.length;bi++){
    const b=blocks[bi];
    const region=clean.slice(b.start+1,b.end);
    const mask=new Array(region.length).fill(false);
    for(const k of blocks)if(k.parent===bi)for(let p=k.start-b.start-1;p<=k.end-b.start-1&&p<region.length;p++)if(p>=0)mask[p]=true;
    let m;
    while((m=declRe.exec(region))){
      if(mask[m.index])continue;
      if(m[1]==="var")b.varNames.push(m[2]);
      else addAll(b.local,m[2]);
    }
    while((m=fnRe.exec(region))){if(!mask[m.index])b.varNames.push(m[1]);}
    while((m=arrowRe.exec(region))){if(!mask[m.index])addAll(b.local,m[1]??m[2]);}
    for(const p of b.params)b.local.add(p);
  }
  for(let bi=0;bi<blocks.length;bi++){
    const b=blocks[bi];
    if(!b.varNames.length)continue;
    let f=bi;
    while(f!==-1&&!blocks[f].isFunc)f=blocks[f].parent;
    if(f===-1)f=0;
    for(const nm of b.varNames)blocks[f].local.add(nm);
  }
  return blocks;
}
function declaredAt(blocks,pos){
  const declared=new Set(GLOBALS);
  let inner=-1,best=Infinity;
  for(let i=0;i<blocks.length;i++){
    const d=blocks[i].end-blocks[i].start;
    if(blocks[i].start<=pos&&blocks[i].end>=pos&&d<best){best=d;inner=i;}
  }
  for(let i=inner;i!==-1&&i<blocks.length;i=blocks[i].parent){
    for(const d of blocks[i].local)declared.add(d);
    for(const p of blocks[i].params)declared.add(p);
    if(i===0)break;
  }
  return declared;
}
function targetIdents(expr){
  const ids=new Set();
  let m;
  const pats=[
    /tabId\s*:\s*([A-Za-z_$][\w$]*)/g,
    /documentIds\s*:\s*\[\s*([A-Za-z_$][\w$]*)\s*\]/g,
    /frameIds\s*:\s*\[\s*([A-Za-z_$][\w$]*)\s*\]/g,
    /[{,]\s*([A-Za-z_$][\w$]*)\s*(?=[,}])/g,      // 速记属性 {tabId,...}
    /(?:^|[=:(;]\s*)([A-Za-z_$][\w$]*)\s*\?\s*\{/g, // 三元条件 ident?{…}
  ];
  for(const re of pats){while((m=re.exec(expr)))ids.add(m[1]);}
  return ids;
}
function executeTargetScopeErrors(src){
  const clean=stripSource(src);
  const blocks=buildBlockTree(clean);
  const errors=[];
  const re=/chrome\.scripting\.executeScript\s*\(/g;
  let m;
  while((m=re.exec(clean))){
    const pos=m.index;
    const argStart=clean.indexOf("{",re.lastIndex-1);
    if(argStart<0)continue;
    const argEnd=matchBrace(clean,argStart);
    const arg=clean.slice(argStart,argEnd+1);
    // target 值：内联对象 / target 变量解析
    let expr="";
    const tm=/target\s*:\s*/.exec(arg);
    if(tm){
      const rest=arg.slice(tm.index+tm[0].length);
      if(rest.startsWith("{"))expr=rest.slice(0,matchBrace(rest,0)+1);
      else{
        const vm=rest.match(/^([A-Za-z_$][\w$]*)/);
        if(vm&&vm[1]==="target")expr="";
        else if(vm){
          // 变量引用：向上找 const target = <expr>
          const vd=new RegExp("(?:const|let|var)\\s+"+vm[1]+"\\s*=\\s*([^;]+)","g");
          let last=null,mm;while((mm=vd.exec(clean))){if(mm.index<pos)last=mm;}
          expr=last?last[1]:"";
        }
      }
    }else{
      // 速记 target / target 变量
      const sm=arg.match(/(?:^|\{|\s,)target\s*[,}]/);
      if(sm){
        const vd=/(?:const|let|var)\s+target\s*=\s*([^;]+)/g;
        let last=null,mm;while((mm=vd.exec(clean))){if(mm.index<pos)last=mm;}
        expr=last?last[1]:"";
      }
    }
    if(!expr)continue;
    const declared=declaredAt(blocks,pos);
    for(const name of targetIdents(expr)){
      if(!declared.has(name))
        errors.push({pos,ident:name,expr:expr.slice(0,80)});
    }
  }
  return errors;
}

{ // Part C 断言：现源必须零违规；反插病灶源必须报出 id 未声明。
  const errs=executeTargetScopeErrors(transportSrc);
  check("C.transport.scope-clean",errs.length===0,JSON.stringify(errs).slice(0,300));
  const poisoned=transportSrc.replace("target:{tabId,documentIds:[documentId]}","target:{tabId:id,documentIds:[documentId]}");
  const pErrs=executeTargetScopeErrors(poisoned);
  check("C.transport.catches-bug",pErrs.some(e=>e.ident==="id"),JSON.stringify(pErrs).slice(0,300));
}

// ============================ Part B: transport 失败取证自证 ============================
const AUTH="http://127.0.0.1:8774/api/x-list-intake";
const SHADOW="http://127.0.0.1:8774/api/x-list-intake-shadow";
globalThis.__ymHarnessJobs={};

function makeJob(id){
  const intId=Math.abs([...String(id)].reduce((h,c)=>h*31+c.charCodeAt(0)|0,7))%100000+100;
  const deadline=new Date(Date.now()+3600e3).toISOString();
  const job={id:intId,lease:"lease-"+id,deadline,packet:{readonly:true,account:"@ymtuanlive",
    list_id:"123456",list_url:"https://x.com/i/lists/123456",
    window:{date:"2026-12-12",start:"2026-12-11T23:30:00Z",end:deadline,shift:"morning",
      previous_receipt:null,history_gaps_before_read:[]},shift:"morning"}};
  globalThis.__ymHarnessJobs[intId]=JSON.parse(JSON.stringify(job));
  return job;
}
function makeLedger(){
  const events=[];
  const wrap=name=>async(...a)=>{events.push(name);return true;};
  return{events,reserveList:wrap("reserveList"),registerListWindow:wrap("registerListWindow"),
    attachList:wrap("attachList"),use:wrap("use"),annotate:wrap("annotate"),
    issueList:wrap("issueList"),release:wrap("release"),settleList:wrap("settleList"),
    closeReceivedList:async()=>{events.push("closeReceivedList");return {closed:true};},
    closeOwned:async()=>{events.push("closeOwned");return {closed:true};},
    listOpeningFailed:wrap("listOpeningFailed"),
    settleListBeforeClaim:async()=>({held:[]}),retain:wrap("retain")};
}
function makeFailWorld(nextAuth){
  const calls=[];
  const createdWindows=[];
  const tab={id:901,incognito:false,pinned:false,windowId:null,url:"",pendingUrl:undefined,status:"complete"};
  const win={id:77,incognito:false,tabs:[]};
  let navigated=false;
  const server=(url,action,body)=>{
    if(action==="next")return{ok:true,job:nextAuth.shift()||null};
    if(action==="claim")return{ok:true,job:globalThis.__ymHarnessJobs[body.id]||null};
    if(action==="finish")return{ok:true,receipt:{file:`${body.id}-capture.json`,source_sha256:"a".repeat(64),stop_scope:null,stop:null}};
    return{ok:true};
  };
  globalThis.YangmaoIdentityProof={domForensics:function harnessDomForensics(){return {marker:"harness_forensics",article_skeleton:{items:2}};}};
  const world={calls,createdWindows,
    inspect:function harnessInspect(){throw new Error("never runs in page");}};
  globalThis.chrome={
    system:{display:{getInfo:async()=>([
      {bounds:{left:0,top:0,width:1920,height:1080}},
      {bounds:{left:1920,top:0,width:1720,height:1440}}])}},
    windows:{
      create:async(args)=>{createdWindows.push(args);win.tabs.length=0;
        win.left=args.left;win.top=args.top;win.width=args.width;win.height=args.height;
        win.state=args.state||"normal";tab.windowId=win.id;tab.url=args.url;
        tab.pendingUrl=undefined;win.tabs.push({...tab});return win;},
      get:async(id)=>(id===win.id?{...win}:null),
      update:async()=>({...win}),
    },
    tabs:{
      query:async()=>win.tabs.map(t=>({...t})),
      get:async(id)=>{
        if(id!==tab.id)throw new Error("unknown tab");
        return{...tab,windowId:win.id,
          url:navigated?"https://x.com/i/lists/123456":tab.url,
          pendingUrl:undefined,status:"complete"};},
      update:async(id,{url})=>{navigated=true;tab.url=url;return{...tab};},
    },
    scripting:{
      executeScript:async({target,func,args})=>{
        const documentId=target.documentIds?target.documentIds[0]:"doc-1";
        if(func===globalThis.YangmaoIdentityProof?.domForensics)
          return[{frameId:0,documentId,result:{marker:"harness_forensics",article_skeleton:{items:2}},error:null}];
        const body=String(func);
        if(body.includes("document.visibilityState"))
          return[{frameId:0,documentId,result:"visible",error:null}];
        if(body.includes("location.href===url")||body.includes("location.href !== expectedUrl"))
          return[{frameId:0,documentId,result:true,error:null}];
        if(func===world.inspect)
          return[{frameId:0,documentId,result:{proofReady:true},error:null}];
        return[{frameId:0,documentId,result:{pass:true},error:null}];
      },
    },
  };
  globalThis.fetch=async(url,init)=>{
    const body=JSON.parse(init.body);
    calls.push({url,action:body.action,body});
    return{ok:true,status:200,json:async()=>server(url,body.action,body)};
  };
  return world;
}
function makeLane(t,ledger,world){
  return t.create({engine:()=>"chrome",pairingToken:async()=>"tok",stops:new Map(),
    inspect:world.inspect,waiting:async()=>{},reloading:()=>{},tabLedger:ledger});
}

// 硬门：timeline_gap 失败单 detail 必须同时含 capture_boundary 与 dom_forensics。
async function scenarioFailure(stopReason,label){
  const world=makeFailWorld([makeJob("auth-"+label)]);
  globalThis.YangmaoLists={run:async(args,helpers)=>{
    await helpers.navigate(args.tabId,args.packet.list_url);
    return{count:0,boundary:{
      stop_reason:stopReason,gap_reason:"harness_gap",
      network_stop_evidence:null,
      unextracted_rows:{count:5,samples:[{i:0,probe:{a:1}},{i:1,probe:{a:2}},{i:2,probe:{a:3}},{i:3,probe:{a:4}},{i:4,probe:{a:5}}]},
      batches:[[{status_id:"1"}],[{status_id:"2"},{status_id:"3"}]],
      scroll_trace:[{y:0},{y:500},{y:900},{y:1200}]},
      window:args.packet.window};
  }};
  delete globalThis.YangmaoListTransport;
  eval(transportSrc);
  const t=globalThis.YangmaoListTransport;
  const lane=makeLane(t,makeLedger(),world);
  try{await lane.poll();}catch(e){results.push("POLLERR-"+label+" "+String(e&&e.stack||e).slice(0,300));}
  return world.calls.filter(c=>c.action==="finish");
}
(async()=>{
  await partA;
  // B1: timeline_gap → failed + capture_boundary + dom_forensics
  {
    const fin=await scenarioFailure("timeline_gap","gap");
    check("B.gap.finish-emitted",fin.length===1,fin.length);
    const d=fin[0]?.body?.detail||{};
    check("B.gap.outcome-failed",fin[0]?.body?.outcome==="failed",fin[0]?.body?.outcome);
    check("B.gap.capture_boundary",!!d.capture_boundary,Object.keys(d).join(","));
    check("B.gap.dom_forensics",d.dom_forensics?.marker==="harness_forensics",JSON.stringify(d.dom_forensics).slice(0,160));
    const cb=d.capture_boundary||{};
    check("B.gap.cb.stop_reason",cb.stop_reason==="timeline_gap",cb.stop_reason);
    check("B.gap.cb.gap_reason",cb.gap_reason==="harness_gap",cb.gap_reason);
    check("B.gap.cb.count",cb.count===0,cb.count);
    check("B.gap.cb.unextracted",cb.unextracted_rows?.count===5&&cb.unextracted_rows?.samples?.length===4,JSON.stringify(cb.unextracted_rows).slice(0,160));
    check("B.gap.cb.batches_shape",cb.batches_shape?.batch_count===2&&JSON.stringify(cb.batches_shape?.rows_per_batch)==="[1,2]",JSON.stringify(cb.batches_shape));
    check("B.gap.cb.batches-no-ids",!JSON.stringify(cb.batches_shape||{}).includes("status_id"));
    check("B.gap.cb.scroll_tail",Array.isArray(cb.scroll_trace_tail)&&cb.scroll_trace_tail.length===3&&cb.scroll_trace_tail[0]?.y===500,JSON.stringify(cb.scroll_trace_tail));
  }
  // B2: empty_timeline 同族
  {
    const fin=await scenarioFailure("empty_timeline","empty");
    const d=fin[0]?.body?.detail||{};
    check("B.empty.outcome-failed",fin[0]?.body?.outcome==="failed");
    check("B.empty.dom_forensics",d.dom_forensics?.marker==="harness_forensics",JSON.stringify(d.dom_forensics).slice(0,160));
  }
  // B3: 访问族 stop（x_captcha_required）→ outcome=stop，不出 capture_boundary
  {
    const fin=await scenarioFailure("x_captcha_required","captcha");
    check("B.stop.outcome-stop",fin[0]?.body?.outcome==="stop",fin[0]?.body?.outcome);
    check("B.stop.no-capture_boundary",!fin[0]?.body?.detail?.capture_boundary,Object.keys(fin[0]?.body?.detail||{}).join(","));
  }
  // B4: 成功路径 dom_forensics 真实落 capture（job44 ReferenceError 回归：
  // executeScript target 必须解析到 run() 作用域变量,而非 navigate 参数 id）
  {
    const world=makeFailWorld([makeJob("auth-ok")]);
    globalThis.YangmaoLists={run:async(args,helpers)=>{
      await helpers.navigate(args.tabId,args.packet.list_url);
      return{count:3,boundary:{stop_reason:"coverage_window_met",network_stop_evidence:null},
        window:args.packet.window};
    }};
    delete globalThis.YangmaoListTransport;
    eval(transportSrc);
    const t=globalThis.YangmaoListTransport;
    const lane=makeLane(t,makeLedger(),world);
    try{await lane.poll();}catch(e){results.push("POLLERR-ok "+String(e&&e.stack||e).slice(0,300));}
    const fin=world.calls.filter(c=>c.action==="finish");
    check("B.ok.outcome-capture",fin[0]?.body?.outcome==="capture",fin[0]?.body?.outcome);
    check("B.ok.dom_forensics",fin[0]?.body?.capture?.dom_forensics?.article_skeleton?.items===2,
      JSON.stringify(fin[0]?.body?.capture?.dom_forensics).slice(0,160));
    check("B.ok.no-execute-error",!fin[0]?.body?.capture?.dom_forensics?.error&&!fin[0]?.body?.capture?.dom_forensics?.execute_error,
      JSON.stringify(fin[0]?.body?.capture?.dom_forensics).slice(0,160));
  }
  // B5: 批次级增量落盘——transport 把 onBatch 传给 run()，每批一次 POST
  // action=batch（body 形状/首末 id 精确），上行失败静默降级（note 记账）
  // 不杀采集，finish 仍交权威全集。
  {
    const job=makeJob("batch-stream");
    const world=makeFailWorld([job]);
    const rowsA=[{status_id:"8101",text:"a"},{status_id:"8102",text:"b"}];
    const rowsB=[{status_id:"8201",text:"c"},{status_id:"8202",text:"d"}];
    const baseFetch=globalThis.fetch;
    let batchAttempt=0;
    globalThis.fetch=async(url,init)=>{
      const body=JSON.parse(init.body);
      if(body.action==="batch"){
        world.calls.push({url,action:body.action,body});
        batchAttempt++;
        // 第二批模拟服务端 503：必须静默降级并继续 finish。
        if(batchAttempt===2)return{ok:false,status:503,json:async()=>({ok:false})};
        return{ok:true,status:200,json:async()=>({ok:true,id:body.id,batch_no:body.batch_no,row_count:body.rows.length})};
      }
      return baseFetch(url,init);
    };
    let onBatchType="missing";
    let pollError=null;
    globalThis.YangmaoLists={run:async(args,helpers,onBatch)=>{
      onBatchType=typeof onBatch;
      await helpers.navigate(args.tabId,args.packet.list_url);
      await onBatch(0,rowsA);
      await onBatch(1,rowsB);
      return{count:2,posts:[...rowsA,...rowsB],
        boundary:{stop_reason:"boundary_reached",network_stop_evidence:null},
        window:args.packet.window};
    }};
    delete globalThis.YangmaoListTransport;
    eval(transportSrc);
    const t=globalThis.YangmaoListTransport;
    const lane=makeLane(t,makeLedger(),world);
    try{await lane.poll();}catch(e){pollError=String(e&&e.stack||e).slice(0,300);}
    const bcalls=world.calls.filter(c=>c.action==="batch");
    check("B.batch.onBatch-passed",onBatchType==="function",onBatchType);
    check("B.batch.two-posts",bcalls.length===2,bcalls.length);
    const b0=bcalls[0]?.body||{},b1=bcalls[1]?.body||{};
    check("B.batch.shape-0",b0.action==="batch"&&b0.id===job.id&&b0.lease===job.lease&&b0.batch_no===0&&JSON.stringify(b0.rows)===JSON.stringify(rowsA)&&b0.first_id==="8101"&&b0.last_id==="8102",JSON.stringify(b0).slice(0,240));
    check("B.batch.shape-1",b1.action==="batch"&&b1.id===job.id&&b1.lease===job.lease&&b1.batch_no===1&&JSON.stringify(b1.rows)===JSON.stringify(rowsB)&&b1.first_id==="8201"&&b1.last_id==="8202",JSON.stringify(b1).slice(0,240));
    const fin=world.calls.filter(c=>c.action==="finish");
    check("B.batch.failure-silent",!pollError&&fin.length===1,pollError||`finish=${fin.length}`);
    check("B.batch.note-recorded",lane.diagnostics()?.last?.result==="batch_upload_failed",JSON.stringify(lane.diagnostics()?.last));
    check("B.batch.finish-full-set",fin[0]?.body?.outcome==="capture"&&fin[0]?.body?.capture?.posts?.length===4,JSON.stringify(fin[0]?.body?.capture?.posts?.length));
  }

  // B6: issue #277 租约心跳/断点批次号——run 启动即向服务端报 progress；
  // 补缺重排后服务端下发 batch_base，上行批次从断点账继续编号，绝不从 0 覆盖。
  {
    const job=makeJob("batch-base-heartbeat");
    job.batch_base=40;
    globalThis.__ymHarnessJobs[job.id].batch_base=40;
    const world=makeFailWorld([job]);
    globalThis.YangmaoLists={run:async(args,helpers,onBatch)=>{
      await helpers.navigate(args.tabId,args.packet.list_url);
      await onBatch(0,[{status_id:"8301",text:"continued"}]);
      return{count:1,posts:[{status_id:"8301",text:"continued"}],
        boundary:{stop_reason:"boundary_reached",network_stop_evidence:null},
        window:args.packet.window};
    }};
    delete globalThis.YangmaoListTransport;
    eval(transportSrc);
    const t=globalThis.YangmaoListTransport;
    const lane=makeLane(t,makeLedger(),world);
    await lane.poll();
    const hb=world.calls.find(c=>c.action==="heartbeat");
    check("B.heartbeat.sent",!!hb&&hb.body.id===job.id&&hb.body.lease===job.lease&&Number.isSafeInteger(hb.body.progress),
      JSON.stringify(hb?.body||null));
    const b=world.calls.find(c=>c.action==="batch");
    check("B.batch.base-offset",b?.body?.batch_no===40,JSON.stringify(b?.body||null));
    const fin=world.calls.filter(c=>c.action==="finish");
    check("B.batch.base-finish",fin.length===1,`finish=${fin.length}`);
  }

  // ============================ Part D: run() anomaly 台账（六期） ============================
  // scripted evalIn：captureBatchInPage 回喂预制 snapshot（probe 带
  // hydration_retry），其余页面函数序列化进 jsdom 实跑；scroll 首批后
  // 即抛错快速收尾。run() 的 5-8s 导航/刷新等待是真实定时器,三例约半分钟。
  {
    const ListsRun=ListsModule.run;
    const CAPFN=ListsModule.captureBatchInPage;
    const mkRecord=(sid,iso,text)=>({record:{status_id:sid,author:"tester",url:`https://x.com/tester/status/${sid}`,
      posted_at_raw:iso,timeline_kind:"original",text,
      text_source:{layer:"visible_page_text"},images:[],has_video:false,
      metrics_raw:{aria:null,parsed:{},note:null},likes:"5",reposts:"2",replies:"1"},probe:{}});
    const mkExhausted=head=>({record:null,probe:{
      timed_link_count:0,canonical_link_count:0,article_times:0,
      dom_at_enumeration:{status_link_count:0,status_links:[],inner_text_len:147,
        has_time_pattern:true,role_distribution:{img:3},text_head_80:head,
        child_div_count:12,test_id:"",has_tweet_text:false,has_context:false,
        has_media:false,has_progress:false,aria_labels:["认证账号"]},
      hydration_retry:{rounds:1,waited_ms:2000,resolved:false}}});
    const mkSnap=(records,hydration)=>({records,geometry:{y:100,height:9000,viewport:800},
      visibility:"visible",...(hydration?{hydration}:{})});
    const RUN_GRANT={jobId:9001,lease:"lease-harness",tabId:1,
      packet:{list_url:"https://x.com/i/lists/123456",
        window:{start:"2026-12-20T00:00:00.000Z",daily_start:"2026-12-20T00:00:00.000Z",
          end:"2026-12-20T23:59:59.000Z",date:"2026-12-20",shift:"morning"}}};
    const ISO_OLD="2026-12-19T10:00:00.000Z";
    // 窗口内时间（RUN_GRANT 窗口 2026-12-20T00:00Z~23:59:59Z）。判停修复后全旧帖会第一批
    // 即 empty_window 收尾；D3(非候选 null 行)/E(onBatch) 夹具用窗口内帖保持原滚动路径与两批语义。
    const ISO_WINDOW="2026-12-20T12:00:00.000Z";
    function makeRunAdapter(snapshots){
      const dom=new JSDOM(`<html><body><div>harness</div></body></html>`,
        {url:"https://x.com/i/lists/123456",runScripts:"outside-only"});
      Object.defineProperty(dom.window.document,"visibilityState",{get:()=>"visible",configurable:true});
      let snapIdx=0;
      return {evalIn:async(id,fn,args)=>{
          if(fn===CAPFN){const s=snapshots[Math.min(snapIdx,snapshots.length-1)];snapIdx++;return s;}
          const f=dom.window.eval("("+fn.toString()+")");
          return await f(...(args||[]));
        },
        navigate:async()=>{},
        scroll:async()=>{throw new Error("harness_scroll_stop")},
        guard:async()=>{},
        networkStops:async()=>({full:null,narrow:[]}),
      };
    }
    // D1: 2 条枯竭 + 3 正常 → anomaly_rows 记账、邻接 id 回填、不 markGap、
    //     帖数不受影响、scroll_trace 记 hydration_retry 摘要。
    {
      const hyd={candidates:2,rounds:1,waited_ms:2000,resolved:0,exhausted:2};
      const snap=mkSnap([mkRecord("2001",ISO_OLD,"first post"),
        mkExhausted("Yaosis @yaosiscom 46分钟 重置的额度根本不耐蹬啊"),
        mkRecord("2002",ISO_OLD,"second post"),
        mkExhausted("roon @tszzl 3小时 如今那些坚称制约因素是实验能力"),
        mkRecord("2003",ISO_OLD,"third post")],hyd);
      const res=await ListsRun(RUN_GRANT,makeRunAdapter([snap,snap]));
      const b=res.boundary||{};
      check("D.skip.anomaly-count",b.anomaly_rows?.length===2,JSON.stringify(b.anomaly_rows).slice(0,200));
      const a0=b.anomaly_rows?.[0]||{};
      check("D.skip.anomaly-shape",a0.skipped_reason==="hydration_exhausted"&&a0.retry_rounds===1&&a0.waited_ms>0&&a0.row===2&&a0.article_count===5&&a0.inner_text_len===147&&a0.has_time_pattern===true&&a0.role_distribution?.img===3&&typeof a0.text_head_80==="string"&&a0.text_head_80.length>0,JSON.stringify(a0).slice(0,260));
      check("D.skip.neighbor-ids",a0.previous_status_id==="2001"&&a0.next_status_id==="2002"&&(b.anomaly_rows?.[1]?.previous_status_id==="2002"&&b.anomaly_rows[1].next_status_id==="2003"),JSON.stringify((b.anomaly_rows||[]).map(x=>[x.previous_status_id,x.next_status_id])));
      check("D.skip.no-gap",b.timeline_gap===false&&!b.gap_reason,String(b.gap_reason||""));
      check("D.skip.no-unextracted",!b.unextracted_rows||b.unextracted_rows.count===0,JSON.stringify(b.unextracted_rows));
      check("D.skip.posts",res.count===3,res.count);
      check("D.skip.stop",b.stop_reason==="scroll_failed",b.stop_reason);
      check("D.skip.trace-hydration",(b.scroll_trace||[]).some(t=>t.hydration_retry?.candidates===2&&t.hydration_retry?.exhausted===2),JSON.stringify((b.scroll_trace||[]).map(t=>t.hydration_retry)).slice(0,160));
    }
    // D2: 6 条枯竭超阈值 → 提取失败只进 anomaly 台账续滚，不再 markGap 杀批
    //     （2026-12-21 CEO 裁决 b：timeline_gap 只留给时间线空洞与高度停涨，
    //     提取失败由 stalled/高度机制决定何时真到底）。首批后 scroll 即抛错，
    //     故 stop 落在 scroll_failed——关键断言是 timeline_gap 必须为 false。
    {
      const recs=[mkRecord("3001",ISO_OLD,"anchor post")];
      for(let i=0;i<6;i++)recs.push(mkExhausted(`exhausted shell row ${i+1} 有实质正文但零锚`));
      recs.push(mkRecord("3002",ISO_OLD,"tail post"));
      const snap=mkSnap(recs);
      const res=await ListsRun(RUN_GRANT,makeRunAdapter([snap,snap]));
      const b=res.boundary||{};
      check("D.over.anomaly-count",b.anomaly_rows?.length===6,b.anomaly_rows?.length);
      check("D.over.no-gap",b.timeline_gap===false&&!b.gap_reason,String(b.gap_reason||""));
      check("D.over.stop",b.stop_reason==="scroll_failed",b.stop_reason);
      check("D.over.daily-no-gap",!res.daily_boundary||res.daily_boundary.timeline_gap!==true,JSON.stringify(res.daily_boundary));
      check("D.over.no-unextracted",!b.unextracted_rows||b.unextracted_rows.count===0,JSON.stringify(b.unextracted_rows?.count));
    }
    // D3: 非候选 null 行（无 hydration_retry）→ 同样只进 unextracted 台账续滚，
    //     不 markGap——提取不出锚不是时间线空洞。
    {
      const nonCand={record:null,probe:{
        timed_link_count:0,canonical_link_count:0,article_times:0,
        dom_at_enumeration:{status_link_count:0,status_links:[],inner_text_len:12,
          has_time_pattern:false,role_distribution:{},text_head_80:"短文本残行",
          child_div_count:3,test_id:"",has_tweet_text:false,has_context:false,
          has_media:false,has_progress:false,aria_labels:[]}}};
      const snap=mkSnap([mkRecord("4001",ISO_WINDOW,"first"),nonCand,
        mkRecord("4002",ISO_WINDOW,"second"),mkRecord("4003",ISO_WINDOW,"third")]);
      const inner=makeRunAdapter([snap,snap]);
      let capReads=0;
      const capAdapter={...inner,evalIn:async(id,fn,args)=>{if(fn===CAPFN)capReads++;return inner.evalIn(id,fn,args);}};
      const res=await ListsRun(RUN_GRANT,capAdapter);
      const b=res.boundary||{};
      // 2026-12-22 站长令(二):非候选 null 行(无 hydration_retry)不再触发整屏重抓——
      // 该场景旧行为会 sleep(5-8s)+再抓一次(captures=2);整屏重抓退役后只抓 1 次。
      check("D.orig.no-regrab",capReads===1,`captures=${capReads}`);
      check("D.orig.no-gap",b.timeline_gap===false&&!b.gap_reason,String(b.gap_reason||""));
      check("D.orig.stop",b.stop_reason==="scroll_failed",b.stop_reason);
      check("D.orig.unextracted",b.unextracted_rows?.count===1,JSON.stringify(b.unextracted_rows?.count));
      check("D.orig.no-anomaly",!b.anomaly_rows||b.anomaly_rows.length===0,JSON.stringify(b.anomaly_rows));
    }
    // D4: 提取失败行 + 高度停涨 → 由 stalled/高度机制收工 scroll_stalled，
    //     timeline_gap 依旧为 false。这是裁决 b 的端到端证明：滚动有新帖但
    //     页面高度连续多批不再增长时才收工，而非提取失败触发。
    {
      const recs=[mkRecord("5001",ISO_OLD,"anchor post"),
        mkExhausted("exhausted shell row 有实质正文但零锚")];
      const mkSnapFlat=(records)=>({records,geometry:{y:100,height:5000,viewport:800},visibility:"visible"});
      // 适配器：前 2 批喂含提取失败行的快照（foundThisRound>0 建 seen），
      // 之后同批重复（foundThisRound=0,高度恒定）触发 stalled→scroll_stalled。
      // scroll 返回固定位移让 lastScrollAdvanced 在首个 scroll 批后为 false
      // （geometry.y 恒定 → 不再 advance → loadedEndY 不置 → geometry_unavailable）。
      const dom=new JSDOM(`<html><body><div>harness</div></body></html>`,
        {url:"https://x.com/i/lists/123456",runScripts:"outside-only"});
      Object.defineProperty(dom.window.document,"visibilityState",{get:()=>"visible",configurable:true});
      const snap=mkSnapFlat(recs);
      const adapter={evalIn:async(id,fn,args)=>{
          if(fn===CAPFN)return snap;
          const f=dom.window.eval("("+fn.toString()+")");
          return await f(...(args||[]));
        },
        navigate:async()=>{},
        scroll:async()=>({from:100,to:100}),
        guard:async()=>{},
        networkStops:async()=>({full:null,narrow:[]}),
      };
      const res=await ListsRun(RUN_GRANT,adapter);
      const b=res.boundary||{};
      check("D.stall.no-gap",b.timeline_gap===false&&!b.gap_reason,String(b.gap_reason||""));
      check("D.stall.stop",b.stop_reason==="scroll_stalled",b.stop_reason);
      check("D.stall.anomaly",b.anomaly_rows?.length===1,b.anomaly_rows?.length);
      check("D.stall.unextracted-or-anomaly",(b.anomaly_rows?.length||0)+(b.unextracted_rows?.count||0)>=1,JSON.stringify({a:b.anomaly_rows?.length,u:b.unextracted_rows?.count}));
    }

    // ============================ Part E: onBatch 增量落盘 ============================
    // E1: 每批解析完 rows 立刻回调一次（边沿在下一批 capture 之前），args 为该批
    // rows；onBatch 抛错静默降级不杀采集；finish/结果仍是去重全集。
    {
      // 判停修复（1 条有效旧帖即停）后，全旧帖夹具会在第一批 empty_window 即停；
      // E 段改用窗口内时间（RUN_GRANT 窗口 2026-12-20T00:00Z ~ 23:59:59Z），维持两批 onBatch 语义。
      const snapA=mkSnap([mkRecord("7001",ISO_WINDOW,"a"),mkRecord("7002",ISO_WINDOW,"b"),mkRecord("7003",ISO_WINDOW,"c")]);
      const snapB=mkSnap([mkRecord("7002",ISO_WINDOW,"b"),mkRecord("7003",ISO_WINDOW,"c"),mkRecord("7004",ISO_WINDOW,"d")]);
      const dom=new JSDOM(`<html><body><div>harness</div></body></html>`,
        {url:"https://x.com/i/lists/123456",runScripts:"outside-only"});
      Object.defineProperty(dom.window.document,"visibilityState",{get:()=>"visible",configurable:true});
      const events=[];
      let snapIdx=0,scrollCalls=0;
      const adapter={evalIn:async(id,fn,args)=>{
          if(fn===CAPFN){
            events.push("capture:"+snapIdx);
            const s=[snapA,snapB][Math.min(snapIdx,1)];
            snapIdx++;
            return s;
          }
          const f=dom.window.eval("("+fn.toString()+")");
          return await f(...(args||[]));
        },
        navigate:async()=>{},
        scroll:async()=>{
          events.push("scroll:"+scrollCalls);
          if(scrollCalls++===0)return{from:100,to:500};
          throw new Error("harness_scroll_stop");
        },
        guard:async()=>{},
        networkStops:async()=>({full:null,narrow:[]}),
      };
      const batches=[];
      const onBatch=async(batchNo,rows)=>{
        batches.push({batchNo,ids:rows.map(r=>r.status_id),snapAtCall:snapIdx});
        events.push("batch:"+batchNo);
        if(batchNo===0)throw new Error("harness_batch_upload_failed");
      };
      const res=await ListsRun(RUN_GRANT,adapter,onBatch);
      const b=res.boundary||{};
      check("E.batch.count",batches.length===2,batches.length);
      check("E.batch.args-0",batches[0]?.batchNo===0&&JSON.stringify(batches[0]?.ids)==='["7001","7002","7003"]'&&batches[0]?.snapAtCall===1,JSON.stringify(batches[0]));
      check("E.batch.args-1",batches[1]?.batchNo===1&&JSON.stringify(batches[1]?.ids)==='["7002","7003","7004"]'&&batches[1]?.snapAtCall===2,JSON.stringify(batches[1]));
      check("E.batch.timing",JSON.stringify(events)==='["capture:0","batch:0","scroll:0","capture:1","batch:1","scroll:1"]',JSON.stringify(events));
      check("E.batch.failure-silent",b.stop_reason==="scroll_failed",b.stop_reason);
      check("E.batch.finish-full-set",res.count===4&&res.posts?.length===4&&["7001","7002","7003","7004"].every(id=>res.posts.some(p=>p.status_id===id)),JSON.stringify({count:res.count,ids:(res.posts||[]).map(p=>p.status_id)}));
    }
  }

  console.log(results.join("\n"));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail?1:0);
})();
