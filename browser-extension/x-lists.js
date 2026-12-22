// X 六名单只读采集模块（classic service worker，globalThis.YangmaoLists）。
// 移植自退役系统 pyaireader/src/pyaireader/browser_sessions/x_list_collect.py：
// 批量视口提取、状态 ID 去重、批次重叠证明、滚动停滞判定的逻辑一一对应；
// 传输层换成扩展后台的受控能力。模块本身不注册消息、定时器或标签管理，
// 只由共享后台把工作台派出的单张采集指令送入 run(grant, adapter)。
// 本模块永远只读时间线：不发帖、不写平台、不关注、不点赞、不清理草稿。
"use strict";
(function(){
// —— 与 x_list_collect._LIST_BATCH_SNAPSHOT 同构的视口批量提取 ——
// 一次 executeScript 读整个视口，避免虚拟化时间线在逐行读取时重挂载。
// 六期起为 async：对「有实质正文但零 canonical 链接」的未水合行做定点
// 水合重试（原地静置等待 + 有界等待 + 单行重读），executeScript 会
// await 返回的 Promise，调用方语义不变。
async function captureBatchInPage(){
  if(document.visibilityState!=="visible")return {list_intake_visibility_wait:true};
  const nodes=[...document.querySelectorAll('article[data-testid="tweet"],article')];
  const textOf=el=>el?(el.innerText||el.textContent||""):"";
  // 顶部上下文行模式（中英双形态）：转帖/回复/推荐/推广类提示短行。
  const CONTEXT_RE=/(转帖|转发|回复了|回复|推荐|推广|广告|retweet|repost|repl(?:y|ied)|recommend|promot|sponsor)/i;
  // 翻译行/显示原文行：不计入正文候选。
  const TRANSLATE_RE=/(翻译自|译自|显示原文|查看原文|translated from|show original|view original|show translation)/i;
  // 互动数 aria-label 解析（中英双形态）：捕获数字与本地单位，保留字符串，
  // 由 normalizeBatch 的 metricValue 统一换算；解析失败留空串不 throw。
  const METRIC_RES={
    replies:[/(\d[\d.,]*\s*(?:万|千|百|億|亿)?)\s*条?\s*(?:回复|回覆)/,/(\d[\d.,]*\s*[KMBkmb]?)\s*repl(?:y|ies)\b/i],
    reposts:[/(\d[\d.,]*\s*(?:万|千|百)?)\s*次?\s*(?:转帖|转发|分享)/,/(\d[\d.,]*[KMBkmb]?)\s*(?:reposts?|retweets?|shares?)\b/i],
    likes:[/(\d[\d.,]*\s*(?:万|千|百)?)\s*次?\s*(?:点赞|喜欢|赞)/,/(\d[\d.,]*[KMBkmb]?)\s*likes?\b/i],
    bookmarks:[/(\d[\d.,]*\s*(?:万|千|百)?)\s*次?\s*(?:收藏|书签)/,/(\d[\d.,]*[KMBkmb]?)\s*bookmarks?\b/i],
    views:[/(\d[\d.,]*\s*(?:万|千|百|億|亿)?)\s*次?\s*(?:查看|浏览|观看)/,/(\d[\d.,]*[KMBkmb]?)\s*views?\b/i],
  };
  const parseGroupMetrics=aria=>{
    const values={replies:"",reposts:"",likes:"",bookmarks:"",views:""};
    const detail={};
    const s=String(aria||"");
    for(const key of Object.keys(METRIC_RES)){
      for(const re of METRIC_RES[key]){
        const m=s.match(re);
        if(m&&m[1]){values[key]=m[1].replace(/\s+/g,"");detail[key]=m[0].trim();break}
      }
    }
    return {values,detail};
  };
  // posted_at snowflake 推导（12-20 四期裁决）：X 改版把 time 元素从
  // canonical 链接及 article 内拆光（article_times=0 实证）后，status_id
  // 的 snowflake 毫秒位是唯一稳定时间证据,直接采信为 posted_at_raw。
  // ms = (id >> 22) + 1288834974657 → RFC3339/ISO,与 postTime() 口径衔接。
  // 非纯数字、位数异常或超出合理区间（twitter epoch ~ 现在+2天）返回 null,
  // 调用方降级为空串+probe 记账,不 throw。
  const snowflakePostedAt=sid=>{
    if(!/^\d{15,20}$/.test(String(sid||"")))return null;
    try{
      const ms=Number((BigInt(sid)>>22n)+1288834974657n);
      if(!Number.isFinite(ms)||ms<1288834974657||ms>Date.now()+172800000)return null;
      return new Date(ms).toISOString();
    }catch{return null;}
  };
  const extractNode=node=>{
    const links=Array.from(node.querySelectorAll('a[href*="/status/"]')).map(link=>{
      const href=link.getAttribute("href")||"";
      const time=link.querySelector("time");
      const canonical=href.match(/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i);
      return {el:link,href,time:Boolean(time),datetime:time?.getAttribute("datetime")||"",canonical};
    });
    const timed=links.filter(link=>link.time);
    const canonicalLinks=links.filter(link=>link.canonical);
    const articleTime=node.querySelector("time");
    const articleTimes=node.querySelectorAll("time").length;
    // canonical/own 多级降级：
    //   link_time     canonical 链接内带 time（旧形态）
    //   article_time  canonical 链接无 time，取 article 内首个 time[datetime]
    //   none          无任何 time，仍出 record，posted_at_raw 为空
    const own=timed.find(l=>l.canonical)||canonicalLinks[0]||null;
    let postedAtRaw="",timeSource="none";
    if(own){
      if(own.time&&own.datetime){postedAtRaw=own.datetime;timeSource="link";}
      else if(articleTime){
        postedAtRaw=articleTime.getAttribute("datetime")||"";
        timeSource=postedAtRaw?"article":"none";
      }
    }
    const tweet=node.querySelector('[data-testid="tweetText"]');
    const context=node.querySelector('[data-testid="socialContext"],[data-testid="placementTracking"]');
    const photos=Array.from(node.querySelectorAll('[data-testid="tweetPhoto"] img'));
    const mediaImgs=Array.from(node.querySelectorAll('img[src*="pbs.twimg.com/media"]'));
    const videoEl=node.querySelector("video");
    if(!own){
      // —— 未提取行结构普查（12-20 五期裁决,只取证不改缺口规则）——
      // 目的：分清「非帖行」(广告卡/引用卡/结构卡)与「真帖漏采」,给
      // ListBoundary 缺口规则裁决提供实据。行 innerText 全文长度+头部
      // 80 字+时间形态命中,配合 role 分布/aria-label 即可分辨卡片类型。
      const rowText=textOf(node);
      // 时间形态正则列表（中英常见）:
      //   \d{1,2}月\d{1,2}日    中文日期  12月20日
      //   \d+\s*(秒|分钟|小时|天|周|个?月|年)前?  中文相对  3分钟/2小时前
      //   \d+\s*(secs?|mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|mos?|months?|yrs?|years?)\s*ago  英文相对
      //   \d+[smhdwy]           X 短形态  3m/5h/2d（边界防词内误命中）
      //   \d{1,2}:\d{2}         时刻      09:30
      const TIME_PATTERN_RE=/\d{1,2}月\d{1,2}日|\d+\s*(?:秒|分钟|小时|天|周|个?月|年)前?|\d+\s*(?:secs?|mins?|minutes?|hrs?|hours?|days?|wks?|weeks?|mos?|months?|yrs?|years?)\s*ago|(?<![A-Za-z0-9])\d+[smhdwy](?![A-Za-z0-9])|\d{1,2}:\d{2}/i;
      const roleDist={};
      for(const el of node.querySelectorAll("[role]")){
        const r=(el.getAttribute("role")||"").trim();
        if(r)roleDist[r]=(roleDist[r]||0)+1;
      }
      const ariaSeen=new Set(),ariaLabels=[];
      for(const el of node.querySelectorAll("[aria-label]")){
        const v=(el.getAttribute("aria-label")||"").replace(/\s+/g," ").trim().slice(0,60);
        if(v&&!ariaSeen.has(v)){ariaSeen.add(v);ariaLabels.push(v);}
        if(ariaLabels.length>=8)break;
      }
      const domEnum={
        test_id:(node.getAttribute("data-testid")||"").slice(0,48),
        has_tweet_text:Boolean(tweet||textOf(node.querySelector("div[lang]")).trim()),
        has_context:Boolean(context),
        has_media:Boolean(photos.length||mediaImgs.length||videoEl),
        has_progress:node.matches('[role="progressbar"]')||Boolean(node.querySelector('[role="progressbar"]')),
        status_link_count:links.length,
        status_links:links.slice(0,6).map(({href,time,canonical})=>({
          status_id:canonical?.[2]??href.match(/\/status\/(\d{1,25})(?:[/?#]|$)/)?.[1]??null,
          uses_i_web:/\/i\/web\/status\//.test(href),
          has_time:time,
          has_datetime:Boolean(canonical&&links.find(l=>l.canonical)?.datetime),
        })),
        child_div_count:node.querySelectorAll("div").length,
        role_distribution:roleDist,
        aria_labels:ariaLabels,
        text_head_80:rowText.replace(/\s+/g," ").trim().slice(0,80),
        inner_text_len:rowText.length,
        has_time_pattern:TIME_PATTERN_RE.test(rowText),
      };
      // 体积纪律：每行 probe 控制在约 1KB 内——先砍 aria_labels 条数,
      // 再砍 status_links,仍超则截 text_head_80。
      while(ariaLabels.length>2&&JSON.stringify(domEnum).length>1024)ariaLabels.pop();
      while(domEnum.status_links.length>2&&JSON.stringify(domEnum).length>1024)domEnum.status_links.pop();
      if(JSON.stringify(domEnum).length>1024)domEnum.text_head_80=domEnum.text_head_80.slice(0,40);
      return {probe:{
        timed_link_count:timed.length,
        canonical_link_count:canonicalLinks.length,
        article_times:articleTimes,
        dom_at_enumeration:domEnum,
      }};
    }
    // header 行：含 time（或其 canonical 链接）的最近块级祖先。
    const headerAnchor=own.time?own.el:articleTime;
    const headerBlock=headerAnchor?headerAnchor.closest("div"):null;
    // socialContext 顶行：testid 辅助 + 顶部首个短文本命中转帖/回复/推荐类模式。
    let contextEl=context||null,contextSource=context?"testid":null;
    if(!contextEl){
      const tops=[...node.querySelectorAll("div,span")].slice(0,8);
      const hit=tops.find(el=>{
        const t=textOf(el).trim();
        return t.length>0&&t.length<=60&&CONTEXT_RE.test(t)&&
          !el.closest('a,button,[role="button"],[role="group"]');
      });
      if(hit){contextEl=hit;contextSource="heuristic";}
    }
    const excludedForText=el=>{
      if(el.closest('a,button,[role="button"],[role="link"],[role="group"],[role="progressbar"]'))return true;
      for(const box of [headerBlock,contextEl]){
        if(box&&(el===box||box.contains(el)||el.contains(box)))return true;
      }
      return false;
    };
    // header 前缀剥除（12-20 四期/job44 实证）：time 元素拆光后 headerBlock
    // 定位不到,X 新形态把「显示名 @handle 日期 翻译行」与正文并进同一块
    // 叶子元素（posts[2] 污染案例）。候选文本若以「显示名 @handle」或
    // 「@handle+日期」签名开头,逐轮剥掉 header 前缀;剥后为空者退出候选
    // （整块就是 header/翻译行）。无签名者原样保留——日期/提及开头的
    // 正常正文不误伤。
    const DATE_LINE_RE=/^\s*(?:\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月\d{1,2}日|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?|\d{1,2}:\d{2}(?:\s*[APap]\.?[Mm]\.?)?|\d+\s*(?:秒|分钟|小时|天|周|个?月|年)前?|\d+\s*(?:secs?|mins?|hrs?|h|s|m|d|w|mo|y|days?)\s*(?:ago)?)(?=[\s\n]|$)/i;
    // header 签名：@handle 后须紧跟日期/翻译标记——防「短词 @提及 正文」
    // 被整段误剥。
    const HEAD_TAIL_RE="(?:\\d{1,2}月|\\d{4}年|\\d+[:：]|\\d+\\s*(?:秒|分钟|小时|天|周)|翻译|译自|显示原文|查看原文|translat|show original|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
    const NAME_HANDLE_RE=new RegExp("^\\s*[^@\\n]{1,60}?[ \\t\\n]+@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+"+HEAD_TAIL_RE+")","i");
    const LONE_HANDLE_RE=new RegExp("^\\s*@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+"+HEAD_TAIL_RE+")","i");
    const stripHeaderPrefix=s=>{
      const src=String(s||"");
      const hasSig=NAME_HANDLE_RE.test(src)||LONE_HANDLE_RE.test(src);
      if(!hasSig)return src.replace(/\s+/g," ").trim();
      let out=src;
      for(let i=0;i<6;i++){
        const before=out;
        out=out.replace(NAME_HANDLE_RE,"");
        out=out.replace(LONE_HANDLE_RE,"");
        out=out.replace(DATE_LINE_RE,"");
        out=out.replace(/^\s*(?:翻译自[^\n]{0,30}?显示原文|译自[^\n]{0,30}?显示原文|翻译自[^\n]{0,30}|译自[^\n]{0,30}|显示原文|查看原文|translated from[^\n]{0,40}?show original|show original|view original|show translation)(?=[\s\n]|$)/i,"");
        if(out===before)break;
      }
      return out.replace(/\s+/g," ").trim();
    };
    // 正文候选：非排除区的块级元素,按剥除 header 前缀后的净文本排名;
    // 叶子优先（不含其他候选）,lang div 优先。翻译行短文本同样排除。
    const rawCands=[...node.querySelectorAll("div[lang],div,span")]
      .map(el=>({el,text:excludedForText(el)?"":stripHeaderPrefix(textOf(el))}))
      .filter(c=>c.text&&!(c.text.length<=80&&TRANSLATE_RE.test(c.text)));
    const leafCands=rawCands.filter(c=>{
      for(const o of rawCands){if(o.el!==c.el&&c.el.contains(o.el))return false;}
      return true;
    });
    const pool=(leafCands.length?leafCands:rawCands)
      .slice().sort((a,b)=>b.text.length-a.text.length);
    const langPick=pool.find(c=>c.el.tagName==="DIV"&&c.el.hasAttribute("lang"));
    const topLen=pool.length?pool[0].text.length:0;
    const picked=(langPick&&langPick.text.length>=topLen*0.5)?langPick:(pool[0]||null);
    const pickedEl=picked?.el||null;
    let text=picked?picked.text:"";
    let textSource=picked?(pickedEl.tagName==="DIV"&&pickedEl.hasAttribute("lang")?"lang_block":"leaf_block"):"none";
    if(!text&&tweet){text=(textOf(tweet)).replace(/\s+/g," ").trim();textSource="testid";}
    const textCandidates=pool.slice(0,3).map(c=>({
      text_len:c.text.length,
      tag:c.el.tagName?c.el.tagName.toLowerCase():null,
      lang:c.el.hasAttribute("lang")||null,
      picked:c===picked,
    }));
    // 互动数：div[role=group] aria-label 全文解析（中英双形态），
    // 解析失败留空串不 throw；testid 锚作逐项辅助回退。
    const metricTestid=name=>(node.querySelector('[data-testid="'+name+'"]')
      ??node.querySelector('[data-testid="un'+name+'"]'))?.getAttribute("aria-label")??"";
    const metricValues={replies:"",reposts:"",likes:"",bookmarks:"",views:""};
    let metricsAria=null,metricsParsed={},metricsNote=null;
    for(const g of node.querySelectorAll('[role="group"]')){
      const aria=g.getAttribute("aria-label")||"";
      if(!aria)continue;
      const {values,detail}=parseGroupMetrics(aria);
      if(Object.values(values).some(v=>v)){
        metricsAria=aria;
        for(const k of Object.keys(values))if(values[k])metricValues[k]=values[k];
        metricsParsed=detail;break;
      }
    }
    if(metricsAria===null){
      metricsNote=node.querySelector('[role="group"]')?"group_aria_unparsed":"group_absent";
      if(!metricValues.replies)metricValues.replies=metricTestid("reply")||"";
      if(!metricValues.reposts)metricValues.reposts=metricTestid("retweet")||"";
      if(!metricValues.likes)metricValues.likes=metricTestid("like")||"";
      if(metricValues.replies||metricValues.reposts||metricValues.likes)metricsNote="testid_fallback";
    }
    const imageSrcs=[...new Set(photos.concat(mediaImgs)
      .map(img=>img.getAttribute("src")||"").filter(Boolean))];
    const [,author,status_id]=own.canonical;
    // posted_at 口径：snowflake 推导值直接采信；DOM time（若有）仅作
    // anomaly 对照——两者冲突记 probe.anomaly 不静默。status_id 异常时
    // 回退 DOM 值，仍无则空串 + probe 记账。
    const domPosted=postedAtRaw;
    const derived=snowflakePostedAt(status_id);
    let finalPosted="",postedAtSource="none",postedAnomaly=null;
    if(derived){
      finalPosted=derived;postedAtSource="snowflake";
      if(domPosted){
        const domMs=Date.parse(domPosted),devMs=Date.parse(derived);
        if(Number.isFinite(domMs)&&Math.abs(domMs-devMs)>60000)
          postedAnomaly={posted_at_dom:domPosted,posted_at_derived:derived,
            diff_ms:Math.round(domMs-devMs)};
      }
    }else if(domPosted){
      finalPosted=domPosted;
      postedAtSource=timeSource==="link"?"dom_link":"dom_article";
    }
    return {record:{
      status_id,author,url:"https://x.com/"+author+"/status/"+status_id,
      posted_at_raw:finalPosted,
      timeline_kind:contextEl?"context":"original",
      text,
      // The list archives rendered text. Chrome's page marker and X's own
      // "show original" control are separate observations; neither recovers missing words.
      text_source:{
        layer:"visible_page_text",
        document_translation_opt_out:document.documentElement.translate===false&&Boolean(document.head?.querySelector('meta[name="google"][content="notranslate"]')),
        element_lang:pickedEl?.getAttribute("lang")||tweet?.getAttribute("lang")||null,
        chrome_page_translated:["translated-ltr","translated-rtl"].some(c=>document.documentElement.classList.contains(c)),
        x_show_original:[...node.querySelectorAll('button,[role="button"]')].some(el=>
          el.closest("article")===node&&el.getClientRects().length>0&&
          /^(?:show original|view original|显示原文|查看原文)$/i.test((el.innerText||"").trim()))
      },
      images:imageSrcs,
      has_video:Boolean(videoEl),
      metrics_raw:{aria:metricsAria,parsed:metricsParsed,note:metricsNote},
      likes:metricValues.likes,reposts:metricValues.reposts,replies:metricValues.replies,
    },probe:{
      time_source:timeSource,
      posted_at_source:postedAtSource,
      posted_at_dom:domPosted||null,
      posted_at_anomaly:postedAnomaly,
      snowflake_invalid:derived===null,
      degraded:finalPosted==="",
      text_source:textSource,
      text_candidates:textCandidates,
      context_source:contextSource,
      has_video:Boolean(videoEl),
      metrics_note:metricsNote,
    }};
  };
  const records=nodes.map(extractNode);
  // —— 六期裁决：水合重试 ——
  // 新版 X 虚拟化水合分两档：内容壳（innerText 有、无锚无控件）与完全水合
  // （canonical 时间锚+互动条）。首轮枚举即判 post_not_extracted 会把首屏
  // 真帖误杀成 timeline_gap（job44 第五发 census 实锤：3 条未提取行全部是
  // 有实质正文的真人发帖，inner_text_len 60-147、has_time_pattern 全 true、
  // status/canonical 链接全 0、role 仅 img）。对「有实质正文但零 canonical
  // 链接」的行做定点水合重试：原地静置等水合，不移动视口——滚动视口干预
  // 会把行拽出稳定停留态，懒渲染每次刚要出链接就被打断，且拽回上方行抵消
  // 主滚动（12-21 P0 实机定案）→ 等待 → 仅重读该节点（已提取 record 不动；
  // 行位对齐天然保证 id 稳定）。重试枚举选单行重读而非整屏重枚举：节点
  // 引用在页内直持，虚拟化重挂载由 isConnected 兜底；整屏重枚举在滚动后
  // 行位漂移，无法把重试结果归因回原行号，只会引入 resolveBatch 式合并复杂度。
  // 水合重试预算：2026-12-22 站长令砍白等（job53/56 实测 4 轮×1500-2500ms
  // 每批均等 8.1s、resolved=0 全枯竭；叠加 run() 整屏重抓与滚动等待每批约
  // 29 秒 vs 干净名单 7.8 秒），压回 1 轮×1500-2500ms（上限约 2.5s）给真实
  // 竞速留一次机会，枯竭行直接记 hydration_retry.resolved=false 续滚。
  const HYDRATION_RETRY_MAX_ROUNDS=1;
  const HYDRATION_RETRY_WAIT_MIN_MS=1500;
  const HYDRATION_RETRY_WAIT_MAX_MS=2500;
  // 「有实质正文但零 canonical 链接」判据（全部取自 census 实测字段）：
  //   canonical_link_count=0 且 timed_link_count=0   零锚=未水合壳特征
  //   status_link_count=0                            有 /status/ 锚但非
  //     canonical 是另一形态（如 /i/web/status/ 引用），不归本路径
  //   inner_text_len>=40                             实质正文下限——census
  //     实测真帖壳 60-147，40 覆盖「名+柄+时+短文」最短形态仍留余量
  //   has_time_pattern=true                          发帖头时间形态：壳
  //     已渲染头部（名/柄/相对时间）才算候选
  //   role_distribution 无交互控件                   button/link/group/
  //     menu/tab 等 role=已水合控件或非帖卡（引用卡/广告卡），走原逻辑
  const CONTROL_ROLES=new Set(["button","link","group","menu","menuitem","menuitemcheckbox","menuitemradio","tab","tablist","checkbox","radio","switch","slider","spinbutton","textbox","searchbox","combobox","listbox","option","treeitem","toolbar","dialog"]);
  const waitPage=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const hydrationCandidates=[];
  for(let i=0;i<records.length;i++){
    const item=records[i];
    if(item.record)continue;
    const probe=item.probe||{};
    const dom=probe.dom_at_enumeration;
    if(!dom)continue;
    if(probe.canonical_link_count>0||probe.timed_link_count>0)continue;
    if((dom.status_link_count||0)>0)continue;
    if((dom.inner_text_len||0)<40)continue;
    if(!dom.has_time_pattern)continue;
    if(Object.keys(dom.role_distribution||{}).some(role=>CONTROL_ROLES.has(role)))continue;
    hydrationCandidates.push(i);
  }
  let hydrationInfo=null;
  if(hydrationCandidates.length){
    const pending=new Set(hydrationCandidates);
    let waitedMs=0,resolvedCount=0,roundsUsed=0;
    for(let round=0;round<HYDRATION_RETRY_MAX_ROUNDS&&pending.size;round++){
      roundsUsed=round+1;
      const waitMs=HYDRATION_RETRY_WAIT_MIN_MS+Math.floor(Math.random()*(HYDRATION_RETRY_WAIT_MAX_MS-HYDRATION_RETRY_WAIT_MIN_MS+1));
      waitedMs+=waitMs;
      await waitPage(waitMs);
      for(const i of[...pending]){
        const node=nodes[i];
        if(!node||node.isConnected===false)continue;
        const next=extractNode(node);
        records[i]=next;
        if(next.record){
          next.probe=next.probe||{};
          next.probe.hydration_retry={rounds:round+1,waited_ms:waitedMs,resolved:true};
          pending.delete(i);resolvedCount+=1;
        }
      }
    }
    for(const i of pending){
      const item=records[i];
      item.probe=item.probe||{};
      item.probe.hydration_retry={rounds:HYDRATION_RETRY_MAX_ROUNDS,waited_ms:waitedMs,resolved:false};
    }
    hydrationInfo={candidates:hydrationCandidates.length,rounds:roundsUsed,
      waited_ms:waitedMs,resolved:resolvedCount,exhausted:pending.size};
  }
  const root=document.scrollingElement;
  const y=Math.round(root?.scrollTop??-1),height=root?.scrollHeight??0,viewport=root?.clientHeight??0;
  return {records,geometry:y>=0&&y<=height&&viewport>0&&viewport<=height?{y,height,viewport}:null,
    visibility:document.visibilityState,
    ...(hydrationInfo?{hydration:hydrationInfo}:{})};
}
// 页面可见性停点检测：登录墙、验证挑战、拒绝页。与共享后台 inspect 的口径
// 一致——主文档级的问题在滚动前就停，绝不硬闯。
function visibleStopInPage(){
  const path=location.pathname.replace(/\/$/,"");
  const body=(document.body?.innerText||"").slice(0,4000);
  if(/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path))return "x_login_required";
  if(document.querySelector('input[autocomplete="current-password"]'))return "x_login_required";
  if(/sign in to x|log in to x/i.test(body.slice(0,400))&&!document.querySelector("article"))return "x_login_required";
  if(/verify you are human|are you a robot|press and hold|arkose/i.test(body))return "x_captcha_required";
  if(/something went wrong[.!]? *try reloading|rate limit/i.test(body)&&!document.querySelector("article"))return "x_safety_cooldown";
  if(/you are not allowed to view|forbidden|access denied/i.test(body.slice(0,600))&&!document.querySelector("article"))return "x_forbidden";
  return null;
}
function scrollYInPage(){return Math.round(window.scrollY)}
function scrollTopInPage(){
  if(document.visibilityState!=="visible")return {list_intake_visibility_wait:true};
  window.scrollTo(0,0);return Math.round(window.scrollY);
}

// —— 度量与图片处理,对应 _metric_value / _largest_variant ——
function metricValue(label){
  const match=String(label||"").match(/([\d,.]+)\s*(万|千|百|億|亿|K|M|B)?/i);
  if(!match)return null;
  let value=parseFloat(match[1].replace(/,/g,""));
  if(!Number.isFinite(value))return null;
  const unit=(match[2]||"").toUpperCase();
  if(unit==="K"||unit==="千")value*=1000;
  else if(unit==="百")value*=100;
  else if(unit==="M")value*=1000000;
  else if(unit==="B"||unit==="亿"||unit==="億")value*=100000000;
  else if(unit==="万")value*=10000;
  return Math.round(value);
}
function largestVariant(url){
  if(!url.includes("pbs.twimg.com"))return url;
  const base=url.split("?")[0];
  return base.includes("/media/")?`${base}?format=jpg&name=large`:base;
}
function postTime(value){
  if(!value)return null;
  const ms=Date.parse(value);
  return Number.isFinite(ms)?ms:null;
}

// —— 批次稳定化,对应 _capture_list_batch / _resolve_list_batch ——
function normalizeBatch(items){
  return items.map(item=>{
    const record=item.record;
    if(record){
      for(const field of ["likes","reposts","replies"])record[field]=metricValue(record[field]);
      record.images=[...new Set(record.images.filter(src=>src.includes("pbs.twimg.com")))].map(largestVariant);
      return {record,probe:item.probe||{}};
    }
    return {record:null,probe:item.probe||{}};
  });
}
function resolveBatch(before,after){
  const known=rows=>rows.filter(r=>r.record).map(r=>r.record.status_id);
  const anchors=known(before);
  if(new Set(anchors).size<2||after.some(r=>!r.record))return before;
  if(before.length===after.length&&before.every((row,i)=>{
    const current=after[i];
    if(row.record)return row.record.status_id===current.record?.status_id;
    const links=row.probe?.dom_at_enumeration?.status_links||[];
    const ids=new Set(links.map(l=>l.status_id).filter(Boolean));
    return ids.size===1&&ids.has(current.record?.status_id)
      &&!anchors.includes(current.record.status_id)&&postTime(current.record.posted_at_raw)!==null;
  }))return after;
  const loading=probe=>{
    const shape=probe?.dom_at_enumeration||{};
    return shape.has_progress&&shape.test_id!=="tweet"&&shape.status_link_count===0
      &&!(shape.has_tweet_text||shape.has_context||shape.has_media);
  };
  if(known(after).join()===anchors.join()&&before.every(r=>r.record||loading(r.probe)))return after;
  return before;
}

// —— 边界证明,对应 ListBoundary:重叠批次、连续时间尾部、上下文桥 ——
// 判停锚在目标窗口本身(2026-12-21 判停修复,经 job47 干净数据校准):
// 判停证据只认有效 original 原帖(text 非空且 posted_at_raw 可解析);context
// (回复上下文链/转帖头/广告)与水合失败行一律不作判停证据。
// 在 (windowStart, windowEnd] 见过 ≥1 条有效 original 记 seenInWindow;之后
// 滚动中出现第 1 条 ≤windowStart 的有效旧帖即停。干净 original 子序列里
// 进入旧区后连贯不跳回,无需凑多条/跨批;凑数正是旧版滚到 300+ 批的元凶。
const OLD_REGION_CONFIRMATIONS=1;
class ListBoundary{
  constructor(cutoff,windowStart=cutoff,windowEnd=Infinity){
    this.cutoff=cutoff;           // 旧区上限 ms epoch(服务端 tail() 的 cut)
    this.windowStart=windowStart; // 窗口起点(exclusive);旧区 = stamp<=windowStart
    this.windowEnd=windowEnd;     // 窗口终点(inclusive);防比窗口更新的帖误当窗口证据
    this.previous=[];
    this.previousNormal=new Set();
    this.shifted=new Set();
    this.pendingContext=null;
    this.seen=new Set();
    this.seenInWindow=false;
    this.tail=[];
    this.hasGap=false;
    this.gapReason=null;
    this.contextBridges=0;
  }
  markGap(reason){this.hasGap=true;this.gapReason=this.gapReason||reason;}
  checkOverlap(ordered,normal){
    if(!ordered.length)return;
    if(ordered.join()===this.previous.join()){this.previousNormal=normal;return}
    if(this.previous.length){
      const positions=new Map(this.previous.map((key,i)=>[key,i]));
      const moved=new Set(ordered.map((key,i)=>[key,i]).filter(([key,i])=>(positions.get(key)??-1)>i).map(([key])=>key));
      for(const key of moved)this.shifted.add(key);
      let overlap=[];
      for(let size=Math.min(this.previous.length,ordered.length);size>=2;size--){
        if(this.previous.slice(-size).join()===ordered.slice(0,size).join()){overlap=ordered.slice(0,size);break}
      }
      if(this.pendingContext!==null){
        const inter=(a,b)=>[...a].filter(x=>b instanceof Set?b.has(x):b.includes(x));
        if(inter(this.pendingContext,new Set([...overlap,...moved])).length>=3)this.pendingContext=null;
        else if(inter(this.pendingContext,new Set(ordered)).length<3)this.markGap("no_continuous_batch_overlap");
      }
      const shared=[...this.previousNormal].filter(x=>normal.has(x));
      if(!shared.length){
        if([...this.shifted].filter(x=>overlap.includes(x)).length>=3)this.contextBridges+=1;
        else if(overlap.length===this.previous.length&&ordered.slice(overlap.length).some(key=>!this.seen.has(key))){
          if(this.pendingContext===null)this.pendingContext=new Set(overlap);
        }else this.markGap("no_continuous_batch_overlap");
      }
    }
    this.previous=ordered;
    this.previousNormal=normal;
  }
  observe(batch,rows,{unresolvedSubstantive=false}={}){
    const timed=new Map();
    for(const row of rows){
      if((row.timeline_kind==="original"||row.timeline_kind==="context")&&postTime(row.posted_at_raw)!==null){
        timed.set(row.status_id,row.timeline_kind);
      }
    }
    const normal=new Set([...timed].filter(([,kind])=>kind==="original").map(([key])=>key));
    const ambiguous=new Set([...this.previousNormal].filter(key=>timed.has(key)&&!normal.has(key)));
    if(this.tail.some(([,key])=>ambiguous.has(key)))this.tail=[];
    this.checkOverlap([...timed.keys()],normal);
    for(const row of rows){
      const key=row.status_id;
      if(this.seen.has(key))continue;
      this.seen.add(key);
      if(!normal.has(key))continue;
      const stamp=postTime(row.posted_at_raw);
      // 判停证据须为有效 original 原帖:text 非空(否则不是成员发帖正文)且时间有效。
      if(stamp===null||typeof row.text!=="string"||row.text.trim().length===0)continue;
      if(stamp>this.windowStart){
        if(stamp<=this.windowEnd)this.seenInWindow=true;
        this.tail=[];
        continue;
      }
      if(this.tail.length&&stamp>this.tail[this.tail.length-1][2])this.tail=[];
      this.tail.push([batch,key,stamp]);
    }
    // 本批有实质正文行水合耗尽(时间与位置未知):不能据此确认边界,清空旧区尾部。
    if(unresolvedSubstantive)this.tail=[];
    if(this.hasGap||this.pendingContext!==null||unresolvedSubstantive)return null;
    const confirmed=this.tail.length>=OLD_REGION_CONFIRMATIONS;
    if(!confirmed)return null;
    return this.seenInWindow?"boundary_reached":"empty_window";
  }
  evidence(){return this.tail.map(([n,key])=>({batch:n,status_id:key}))}
}

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const rand=(min,max)=>Math.floor(min+Math.random()*(max-min+1));

// grant: {jobId, lease, packet, tabId} —— packet 是服务端 intake_packet 的原件,
// 扩展不推断窗口,只按服务端算好的 start/daily_start/end 读。
// adapter(全部由共享后台提供,不暴露给页面):
//   evalIn(tabId, fn, args)   在已绑定标签执行页面函数,返回结构化克隆结果
//   navigate(tabId, url)      仅在原绑定标签导航,等主文档载完
//   scroll(tabId, distance)   受控滚动(后台用 debugger/脚本实现),返回实际位移
//   guard(tabId)              核对停点账与绑定,主文档停点抛错
//   networkStops(tabId)       读本标签的网络停点账(只读,返回后内部保留):
//     {full:{reason,http_status,endpoint,network}|null, narrow:[同构]}
//     本通道是只读采集:名单分页 graphql 请求、主文档、页面挑战就是采集本身,
//     任何 401/403/429 都立即停本次读取(与退役 x_list_collect.py:197 的
//     http_stop 映射一致),不像发帖通道那样把子请求 429 降级为旁证。
//     共享后台未接线该方法时,本模块照样工作,但在回执里如实标注
//     network_stops:"adapter_not_wired",绝不冒充已核。
async function run(grant,adapter,onBatch){
  const packet=grant.packet||{};
  const win=packet.window||{};
  const listUrl=packet.list_url;
  const tabId=grant.tabId;
  if(!listUrl||!Number.isSafeInteger(tabId))throw new Error("采集指令缺名单地址或标签绑定");
  const until=Date.parse(win.start);            // 搜索边界(最早未达窗口起点)
  const dailyUntil=Date.parse(win.daily_start); // 收据窗起点
  const winEnd=Date.parse(win.end);            // 窗口终点(inclusive)
  if(!Number.isFinite(until)||!Number.isFinite(dailyUntil)||!Number.isFinite(winEnd)||dailyUntil<until||winEnd<=until){
    throw new Error("采集指令的窗口无效");
  }
  const evaluated=(fn)=>adapter.evalIn(tabId,fn);
  // 网络停点账户:adapter 提供就每次核对,不提供就如实记账一次,不重复标注。
  let networkWired=typeof adapter.networkStops==="function";
  const networkStopCheck=async()=>{
    if(!networkWired)return null;
    const account=await adapter.networkStops(tabId);
    if(!account)return null;
    const hit=account.full||(account.narrow||[])[0];
    if(!hit)return null;
    const status=hit.http_status;
    const reason=status===401?"x_login_required":status===403?"x_forbidden":"x_safety_cooldown";
    return {reason,evidence:{http_status:status,endpoint:hit.endpoint||null,
      request_type:hit.network?.request_type||null,
      retry_after:hit.network?.retry_after||null,reset:hit.network?.reset||null,
      layer:account.full?"full":"narrow_subrequest"}};
  };
  const checkAccess=async()=>{
    await adapter.guard(tabId);
    const net=await networkStopCheck();
    if(net){const err=new Error(net.reason);err.accessStop=net.reason;err.networkEvidence=net.evidence;throw err}
    const stop=await evaluated(visibleStopInPage);
    if(stop){const err=new Error(stop);err.accessStop=stop;throw err}
    return true;
  };
  const seen=new Map();         // status_id -> record
  const batches=[];
  const scrollTrace=[];         // 与旧版一致:deque(maxlen=8)
  const boundary=new ListBoundary(until,until,winEnd);
  const daily=new ListBoundary(dailyUntil,dailyUntil,winEnd);
  let dailyProof=null;
  let recoveredViewports=0;
  let scrollDiscontinuity=null;
  let stallDetail=null;
  const unextracted={count:0,samples:[]};
  // —— 六期：anomaly 台账 ——
  // 水合枯竭行（重试后仍无 canonical 链接的实质正文行）不 markGap 杀批,
  // 按非帖记账进 anomaly_rows 续滚——规则会反复过期,台账是发现规则过期
  // 的唯一机制。提取失败是提取层问题而非时间线空洞,不该触发 timeline_gap;
  // 滚动由 stalled/高度机制兜底,滚到高度真停涨才收工（2026-12-21 CEO 裁决 b:
  // timeline_gap 只能在「滚动推进且页面高度连续多批不再增长」时触发）。
  // anomaly 台账只作发现规则过期的证据,不设杀批阈值。
  const anomalyRows=[];
  const anomalyRowKeys=new Set();
  let finalUrl="";
  let timelineUrlVerified=false;
  let stop="scroll_limit";
  let networkEvidence=null;
  const pushTrace=entry=>{scrollTrace.push(entry);if(scrollTrace.length>8)scrollTrace.shift();};
  // 批次级增量上行（legacy CheckpointWriter 语义，设计 (a)）：每个 batch
  // 解析出 rows 后立刻交给 transport 落盘；上行只是崩溃保险，失败静默降级，
  // 不影响采集正确性，finish 仍是权威全集。
  const emitBatch=async(batchNo,batchRows)=>{
    if(typeof onBatch!=="function")return;
    try{await onBatch(batchNo,batchRows);}
    catch{/* 传输层在 onBatch 内记 note()；采集正确性不依赖批次上行 */}
  };

  try{
    // 打开名单并确认到达目标文档。
    await adapter.navigate(tabId,listUrl);
    await sleep(rand(5000,8000));
    await checkAccess();
    finalUrl=await evaluated(function(){return location.href});
    const canonical=listUrl.replace(/\/+$/,"");
    if(!finalUrl.replace(/\/+$/,"").startsWith(canonical)){
      const err=new Error("x_target_not_reached");err.accessStop=err.message;throw err;
    }
    timelineUrlVerified=true;
    // 浏览器重开同一 List 可能恢复滚动位置:先回顶部,回不到就停。
    if((await evaluated(scrollYInPage))>1){
      await evaluated(scrollTopInPage);
      await sleep(rand(5000,8000));
      await checkAccess();
      if((await evaluated(scrollYInPage))>1){
        const err=new Error("x_list_top_not_reached");err.accessStop=err.message;throw err;
      }
    }

    let stalled=0;
    let step="initial";
    let stallCheck=null;
    let loadedEndY=null;
    let lastScrollAdvanced=false;
    let lastCommand=null;
    let shortSteps=0;
    let rewindAttempts=0;
    const EMPTY_ROUNDS_BEFORE_CONTENT=8;
    const STALLED_ROUNDS_AFTER_CONTENT=3;
    const MAX_BATCHES=1500;  // 极端长窗口的保险丝;正常回补远低于此。
    // 总采集预算(2026-12-21 判停修复):从进入批次循环前起算,原 45 分钟覆盖旧班
    // 实测 5-35 分钟的合法耗时并留 10 分钟余量;超时保留已采数据收尾,不 throw。
    // 2026-12-22 站长令放宽到 120 分钟:45 分钟实测仅覆盖约 10.5 小时滚动深度
    // (job53 顶格收尾),不足以触及 24 小时窗口边界。
    const MAX_COLLECT_MINUTES=120;
    const collectDeadline=Date.now()+MAX_COLLECT_MINUTES*60_000;
    const budgetExpired=()=>Date.now()>=collectDeadline;

    for(let batch=0;batch<MAX_BATCHES;batch++){
      if(budgetExpired()){stop="time_budget";break}
      await checkAccess();
      let foundThisRound=0;
      const rows=[];
      let awaitingNeighbor=[];
      let snapshot=await evaluated(captureBatchInPage);
      let records=normalizeBatch(snapshot.records);
      // 2026-12-22 站长令：已 hydration_retry 枯竭（resolved===false）行不再触发
      // sleep(5-8s)+整屏重抓（同一壳重抓仍 resolved=0，纯白等）；非候选失败行照旧。
      if(records.some(r=>!r.record && r.probe?.hydration_retry?.resolved!==false)){
        await sleep(rand(5000,8000));
        await checkAccess();
        const refreshed=await evaluated(captureBatchInPage);
        await checkAccess();
        const resolved=resolveBatch(records,normalizeBatch(refreshed.records));
        if(resolved!==records){snapshot=refreshed;records=resolved;recoveredViewports+=1;}
      }
      const postedIds=items=>items.flatMap(({record})=>record&&postTime(record.posted_at_raw)!==null?[record.status_id]:[]);
      const geometryAfter=snapshot.geometry;
      if(lastCommand&&geometryAfter&&boundary.previous.length&&
         geometryAfter.y-lastCommand.from>lastCommand.distance+Math.ceil(geometryAfter.viewport/2)&&
         postedIds(records).length&&!postedIds(records).some(id=>boundary.previous.includes(id))){
        scrollDiscontinuity={batch,before_y:lastCommand.from,requested:lastCommand.distance,
          landed_y:geometryAfter.y,visibility:snapshot.visibility};
        // The document moved farther than the commanded step after layout changed.
        // Only feed the proof a real intermediate viewport sharing a post ID; otherwise
        // keep the original forward batch so the existing gap check can reject it.
        if(rewindAttempts<2){
          rewindAttempts+=1;
          const distance=Math.max(lastCommand.distance/2,1);
          const target=Math.round((lastCommand.from+distance+geometryAfter.y)/2);
          await checkAccess();
          await adapter.scroll(tabId,target-geometryAfter.y);
          await sleep(2000);
          await checkAccess();
          const intermediate=await evaluated(captureBatchInPage);
          const candidate=normalizeBatch(intermediate.records);
          if(intermediate.geometry&&intermediate.geometry.y<geometryAfter.y&&
             postedIds(candidate).some(id=>boundary.previous.includes(id))){
            scrollDiscontinuity.intermediate_y=intermediate.geometry.y;
            snapshot=intermediate; records=candidate; shortSteps=3;
          }
        }
      }
      lastCommand=null;
      let unresolvedSubstantive=false;
      for(let rowNumber=0;rowNumber<records.length;rowNumber++){
        const {record,probe}=records[rowNumber];
        if(!record){
          const retry=probe?.hydration_retry;
          if(retry&&!retry.resolved){
            // 水合枯竭行：提取失败记台账续滚，不杀批——
            // timeline_gap 只留给 no_continuous_batch_overlap / post_time_missing
            // 与高度停涨兜底，滚动始终由 stalled/高度机制决定何时真到底。
            // 但本批有实质正文真帖行时间未知,不能当作已滚到边界:否决本批判停。
            unresolvedSubstantive=true;
            const anomaly={batch,row:rowNumber+1,skipped_reason:"hydration_exhausted",
              article_count:records.length,
              previous_status_id:rows.length?rows[rows.length-1].status_id:null,
              next_status_id:null,
              text_head_80:probe?.dom_at_enumeration?.text_head_80||"",
              has_time_pattern:probe?.dom_at_enumeration?.has_time_pattern??null,
              inner_text_len:probe?.dom_at_enumeration?.inner_text_len??null,
              role_distribution:probe?.dom_at_enumeration?.role_distribution||{},
              retry_rounds:retry.rounds,waited_ms:retry.waited_ms};
            const anomalyKey=(anomaly.text_head_80||"")+"|"+(anomaly.inner_text_len??"")+"|"+(anomaly.has_time_pattern??"");
            if(!anomalyRowKeys.has(anomalyKey)){
              anomalyRowKeys.add(anomalyKey);
              anomalyRows.push(anomaly);
            }
            awaitingNeighbor.push(anomaly);
            continue;
          }
          // 非 retry 提取失败：同样只进 unextracted 台账续滚，不 markGap——
          // 提取不出锚不是时间线空洞，真到底由高度停涨机制收工。
          unextracted.count+=1;
          if(unextracted.samples.length<4){
            const sample={batch,row:rowNumber+1,article_count:records.length,
              previous_status_id:rows.length?rows[rows.length-1].status_id:null,
              next_status_id:null,...probe};
            unextracted.samples.push(sample);
            awaitingNeighbor.push(sample);
          }
          continue;
        }
        if(postTime(record.posted_at_raw)===null){
          boundary.markGap("post_time_missing");
          daily.markGap("post_time_missing");
        }
        const key=record.status_id;
        for(const sample of awaitingNeighbor)sample.next_status_id=key;
        awaitingNeighbor=[];
        rows.push(record);
        if(seen.has(key))continue;
        seen.set(key,record);
        foundThisRound+=1;
      }
      await emitBatch(batch,rows);
      await checkAccess();
      const ids=rows.map(r=>r.status_id);
      const geometry=snapshot.geometry;
      const previous=scrollTrace.length?scrollTrace[scrollTrace.length-1].viewport:null;
      if(step==="scroll"||step==="loaded_scroll"){
        lastScrollAdvanced=Boolean(previous&&geometry&&geometry.y-previous.y>=32);
      }
      const traceEntry={batch,step,viewport:geometry,visibility:snapshot.visibility,new_ids:foundThisRound,
        same_ids:Boolean(batches.length&&ids.join()===batches[batches.length-1].join())};
      if(snapshot?.hydration)traceEntry.hydration_retry=snapshot.hydration;
      if(loadedEndY!==null)traceEntry.loaded_end_y=loadedEndY;
      pushTrace(traceEntry);
      batches.push(ids);
      const dailyStop=daily.observe(batch,rows,{unresolvedSubstantive});
      if(!dailyProof&&(dailyStop==="boundary_reached"||dailyStop==="empty_window")){
        dailyProof={until:new Date(dailyUntil).toISOString(),complete:true,timeline_gap:false,
          through_batch:batch,older_tail:daily.evidence(),stop_reason:dailyStop};
      }
      const oldNormal=new Set(boundary.previousNormal);
      const oldIds=new Set(boundary.previous);
      const boundaryStop=boundary.observe(batch,rows,{unresolvedSubstantive});
      const switches=new Set([...oldNormal].filter(x=>!boundary.previousNormal.has(x))
        .concat([...boundary.previousNormal].filter(x=>!oldNormal.has(x))));
      const changed=[...switches].filter(key=>oldIds.has(key)&&boundary.previous.includes(key));
      if(changed.length){
        traceEntry.role_changes=changed.sort().map(key=>({status_id:key,
          to:boundary.previousNormal.has(key)?"original":"context"}));
      }
      if(boundaryStop){stop=boundaryStop;break}
      if(boundary.hasGap){stop="timeline_gap";break}
      if(budgetExpired()){stop="time_budget";break}

      if(foundThisRound===0){
        stalled+=1;
        const limit=seen.size?STALLED_ROUNDS_AFTER_CONTENT:EMPTY_ROUNDS_BEFORE_CONTENT;
        if(stalled>=limit){
          if(seen.size&&stallCheck===null){
            if(geometry&&lastScrollAdvanced){
              loadedEndY=geometry.height-geometry.viewport;
              traceEntry.loaded_end_y=loadedEndY;
            }
            stallCheck=step="passive_recheck";
            await checkAccess();
            await sleep(rand(9000,12000));
            continue;
          }
          if(seen.size){
            const reached=geometry&&loadedEndY!==null&&geometry.y>=Math.min(loadedEndY,geometry.height-geometry.viewport);
            if((stallCheck==="passive_recheck"||stallCheck==="loaded_scroll")&&
               geometry&&loadedEndY!==null&&!reached&&lastScrollAdvanced){
              stallCheck="loaded_scroll";
            }else if(stallCheck==="loaded_scroll"){
              stallCheck=step="final_recheck";
              await checkAccess();
              await sleep(rand(9000,12000));
              continue;
            }else{
              stallDetail={loaded_end_y:loadedEndY,
                reason:reached?"loaded_extent_reached":!geometry?"geometry_unavailable":"no_measurable_downward_motion"};
              stop="scroll_stalled";
              break;
            }
          }else{
            stop=seen.size?"scroll_stalled":"empty_timeline";
            break;
          }
        }
      }else{
        stalled=0;stallCheck=null;loadedEndY=null;
      }

      step=stallCheck==="loaded_scroll"?"loaded_scroll":"scroll";
      try{
        const viewport=geometry?geometry.viewport:760;
        let distance=Math.min(shortSteps>0?240:480,Math.floor(viewport*0.55));
        if(step==="loaded_scroll"&&geometry&&loadedEndY!==null){
          distance=Math.min(distance,Math.min(loadedEndY,geometry.height-geometry.viewport)-geometry.y);
        }
        if(distance>0){
          const movement=await adapter.scroll(tabId,distance);
          if(movement&&Number.isFinite(movement.from))lastCommand={from:movement.from,distance};
          if(shortSteps>0)shortSteps-=1;
        }
      }catch(error){
        if(error?.accessStop)throw error;
        stop="scroll_failed";
        break;
      }
      // 给虚拟化时间线挂载新行的时间。
      await sleep(rand(5000,8000));
    }
  }catch(error){
    if(error?.accessStop){
      stop=error.accessStop;
      if(error.networkEvidence)networkEvidence=error.networkEvidence;
    }else{
      stop=`x_list_collect_failed:${error?.message||"unknown"}`;
    }
  }

  const posts=[...seen.values()];
  const result={
    success:posts.length>0,
    collected_at:new Date().toISOString(),
    list_url:listUrl,
    final_url:finalUrl||listUrl,
    count:posts.length,
    posts,
    note:"engagement numbers are as rendered; treat as approximate",
    shift:win.shift||"morning",
    morning:{
      date:win.date,
      start:win.start,
      daily_start:win.daily_start,
      end:win.end,
      previous_receipt:win.previous_receipt||null,
      history_gaps_before_read:win.history_gaps_before_read||[],
    },
    boundary:{
      until:win.start,
      complete:stop==="boundary_reached"||stop==="empty_window",
      stop_reason:stop,
      timeline_gap:boundary.hasGap,
      gap_reason:boundary.gapReason,
      context_bridges:boundary.contextBridges,
      context_extension_pending:boundary.pendingContext!==null,
      recovered_viewports:recoveredViewports,
      scroll_trace:[...scrollTrace],
      timeline_url_verified:timelineUrlVerified,
      batches,
      older_tail:boundary.evidence(),
      network_stops:networkWired?"adapter_wired":"adapter_not_wired",
    },
  };
  if(unextracted.count)result.boundary.unextracted_rows=unextracted;
  if(anomalyRows.length)result.boundary.anomaly_rows=anomalyRows;
  if(stallDetail)result.boundary.scroll_stall=stallDetail;
  if(scrollDiscontinuity)result.boundary.scroll_discontinuity=scrollDiscontinuity;
  if(networkEvidence)result.boundary.network_stop_evidence=networkEvidence;
  result.daily_boundary=dailyProof||{until:win.daily_start,complete:false,timeline_gap:daily.hasGap};
  return result;
}

// captureBatchInPage/captureSource 供 harness 与诊断通道按源码字符串取回，
// 与 identity-proof.js 的 source 导出同构；消费方仍只调 run()。
globalThis.YangmaoLists={run,captureBatchInPage,captureSource:captureBatchInPage.toString()};
})();
