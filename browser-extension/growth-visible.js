async function chromeGrowthVisible(expected, identitySrc, proof) {
  const out=(status,fields={})=>JSON.stringify({status,...fields});
  const visible=e=>e?.isConnected && e.getClientRects().length && !e.closest('[hidden],[aria-hidden="true"]') &&
    getComputedStyle(e).visibility==="visible";
  const all=(root,selector)=>[...root.querySelectorAll(selector)].filter(visible);
  const one=(root,selector)=>{const a=all(root,selector);return a.length===1?a[0]:null;};
  const text=e=>(e?.innerText||e?.textContent||"").trim();
  const name=e=>(e.getAttribute("aria-label")||text(e)).trim();
  const route=e=>{try{const u=new URL(e.href);return u.origin===location.origin?u.pathname:null;}catch{return null;}};
  const path=location.pathname.replace(/\/$/,"");
  if(/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path))return out("login");
  if(/^\/account\/access(?:\/|$)/.test(path))return out("challenge");
  if(location.origin!==expected.origin||path.toLowerCase()!==String(expected.path||"").toLowerCase())return out("wrong_page");
  const alerts=all(document,'[role="alert"],[role="dialog"] h1,[role="dialog"] h2,main h1,main h2').map(text);
  const notice=(status,pattern,structural=false)=>{
    const message=alerts.find(s=>pattern.test(s));
    return message?out(status,{stop_notice:message.slice(0,160)}):structural?out(status):null;
  };
  const denied=notice("challenge",/^(?:verify your identity|prove you are human|完成安全验证|验证你的身份)[.!。]?$/i,
      all(document,'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]').length>0)
    ||notice("login",/^(?:sign in to x|log in to x|登录 x)[.!。]?$/i,
      all(document,'input[autocomplete="current-password"]').length>0)
    ||notice("rate_limit",/^(?:rate limit exceeded|too many requests|请求过于频繁)[.!。]?$/i)
    ||notice("forbidden",/^(?:access denied|forbidden|访问被拒绝)[.!。]?$/i);
  if(denied)return denied;
  if(document.readyState==="loading")return out("loading");
  // ===== 12-20 testid 灭绝重建（job44 census：全档案 data-testid=0）=====
  // 身份闸：identity-proof.js 单一事实源。12-21 CSP 修复：x.com 禁
  // unsafe-eval，页内 eval 构建 identityFn 恒被拒——改由 SW 侧 func
  // 直引 YangmaoIdentityProof.inPage 取 proof 对象作第3参传入（与
  // relfix-r87/deathEvidence 同通道零副本）；identitySrc 字符串仅作
  // 旧调用/测试回落。legacy testid 组并联作辅助证据：X 放量不同步，
  // 新旧 markup 可能并存。判定矩阵：任一矛盾（proof wrong 或 legacy
  // 锚指向异账号）→ account_mismatch；proof confirmed（≥2 独立命中+
  // 零矛盾+无弹层）或 legacy 三锚齐 → 放行；其余（uncertain/
  // unconfirmed/proof 缺失）→ account_unconfirmed，走 settling 重试
  // 不判死。proof==null（通道缺失/执行异常）绝不凭空放行，但 legacy
  // 证据仍可独立承担闸门——双通道缺一即存疑。
  let identityFn=null;
  try{
    if(typeof identitySrc==="string"&&identitySrc.length>100&&identitySrc.length<40000)
      identityFn=(0,eval)("("+identitySrc+")");
  }catch{identityFn=null;}
  const proofResult=proof&&typeof proof==="object"&&typeof proof.verdict==="string"?proof:
    (()=>{try{return identityFn?identityFn(expected.account,location.href):null;}catch{return null;}})();
  const legacyIdentity=()=>{
    const switcher=one(document,'[data-testid="SideNav_AccountSwitcher_Button"]');
    const accountText=(switcher?.innerText||"").trim();
    const avatars=switcher?all(switcher,'[data-testid^="UserAvatar-Container-"]').flatMap(node=>{
      const named=node.dataset.testid.match(/^UserAvatar-Container-([A-Za-z0-9_]{1,15})$/);
      return named?[{node,handle:"@"+named[1].toLowerCase()}]:[];
    }):[];
    const avatarLabels=avatars.flatMap(({node})=>all(node,'img[alt],[role="img"][aria-label]').map(e=>
      (e.getAttribute("aria-label")||e.getAttribute("alt")||"").trim()).filter(Boolean));
    const handles=[...avatars.map(a=>a.handle),...[accountText,...avatarLabels].flatMap(s=>(s.match(/@[\w]{1,15}\b/g)||[]).map(h=>h.toLowerCase()))];
    const own=one(document,'a[data-testid="AppTabBar_Profile_Link"][href]');
    const ownUrl=expected.origin+"/"+expected.account.slice(1);
    if(handles.some(h=>h!==expected.account)||own&&own.href.toLowerCase()!==ownUrl)return "mismatch";
    if(!own||(!accountText&&(avatars.length!==1||!avatarLabels.length)))return "unconfirmed";
    return "ok";
  };
  const iHits=proofResult?proofResult.hits:0,iContra=proofResult?proofResult.contradictions:0,iDialogs=proofResult?proofResult.dialogs:0;
  const proofOk=!!proofResult&&iHits>=2&&iContra===0&&iDialogs===0;
  const legacy=legacyIdentity();
  if(proofResult?.verdict==="wrong"||iContra>0||legacy==="mismatch")
    return out("account_mismatch",{identity_proof:proofResult});
  if(!proofOk&&legacy!=="ok")return out("account_unconfirmed");
  // 主列容器：primaryColumn testid 优先（旧形态），其次 main/[role=main]
  // 地标（排除 nav/header 内嵌），再退到「有 article 时用 body」——宁可
  // 扫描面略宽也不把已水合页面判 page_unconfirmed。column_source 随
  // 结果上报供漂移对照。
  let column=one(document,'[data-testid="primaryColumn"]');
  let columnSource=column?"testid":null;
  if(!column){
    const mains=all(document,'main,[role="main"]').filter(e=>!e.closest('nav,[role="navigation"],header,[role="banner"]'));
    column=mains[0]||null;columnSource=column?"main_landmark":null;
  }
  if(!column&&document.querySelector('article,[role="article"]')){
    column=document.body;columnSource="body_fallback";
  }
  if(!column)return out("page_unconfirmed");
  // XHR 二期的轻量表面核验：只证明账号、页面与停点，不证明回复区水合与排序——
  // 那两件事已由 api_scan 的证据域整体接管。原帖存在与否由 API 的 focal 条目证明。
  if(expected.mode==="surface"){
    return out("surface",{href:location.href,visibility:document.visibilityState});
  }
  // ===== testid-free 文章卡解析（x-lists.js r83-r86 实证启发式同族）=====
  // canonical /status/ 链接枚举 + snowflake posted_at 推导 + 最长块级文本
  // 启发式 + role=group aria 互动数 + 中英时间形态正则。引用卡=role=link
  // 容器内含异己 /status/ 链接；社交上下文=文档序在 own 链接之前的短文本。
  const statusPathRe=/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i;
  const profilePathRe=/^\/([A-Za-z0-9_]{1,15})\/?$/;
  const snowflakeIso=sid=>{
    if(!/^\d{15,20}$/.test(String(sid||"")))return null;
    try{
      const ms=Number((BigInt(sid)>>22n)+1288834974657n);
      if(!Number.isFinite(ms)||ms<1288834974657||ms>Date.now()+172800000)return null;
      return new Date(ms).toISOString();
    }catch{return null;}
  };
  const TRANSLATE_RE=/(翻译自|译自|显示原文|查看原文|translated from|show original|view original|show translation)/i;
  const Pinned_RE=/^(?:Pinned|置顶|已置顶|已置頂)[.!。]?$/i;
  const Repost_RE=/\breposted\b|转发了|轉發了|已转发|已轉發|轉貼|转帖|retweet/i;
  const ReplyPrefix_RE=/^(?:Replying to\s+|正在回复|正在回覆|回复给|回覆給|回复\s*@|回覆\s*@)/i;
  function parseArticleCard(article) {
    // 引用卡区域：role=link 容器内含 /status/ 链接=引用推文嵌入（job46 实据：
    // div[role=link] 包「显示名 @handle 日期 正文」整卡）。legacy quoteTweet/
    // card.wrapper testid 作并联辅助。
    const quoteRegions=[...article.querySelectorAll('[role="link"],[data-testid="quoteTweet"],[data-testid="card.wrapper"]')]
      .filter(el=>el!==article&&[...el.querySelectorAll('a[href]')].some(a=>statusPathRe.test(a.getAttribute('href')||'')));
    const inQuote=e=>quoteRegions.some(q=>q!==e&&q.contains(e));
    const statusLinks=all(article,'a[href]').map(a=>({a,m:(a.getAttribute('href')||'').match(statusPathRe)}))
      .filter(x=>x.m&&!inQuote(x.a));
    if(!statusLinks.length)return null;
    const own=statusLinks[0];
    const ownPath=(route(own.a)||"").toLowerCase()||null;
    const p=ownPath&&/^\/[A-Za-z0-9_]{1,15}\/status\/\d{1,25}$/.test(ownPath)?ownPath:null;
    if(!p)return null;
    const found=p.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)$/i);
    if(!found)return null;
    const handle=found[1].toLowerCase(),id=found[2];
    // 时间：time[datetime] 可能被平台拆光（x-lists 实证 article_times=0），
    // snowflake 推导为第一证据，DOM time 唯一值兜底。
    const times=all(article,'time[datetime]').filter(t=>!inQuote(t));
    const ownTimes=[...new Set(times.filter(t=>{
      const l=t.closest('a[href]');return l&&route(l)&&route(l).toLowerCase()===p;
    }).map(t=>t.getAttribute('datetime')).filter(Boolean))];
    const timestamp=snowflakeIso(id)||(ownTimes.length===1?ownTimes[0]:null);
    // 头部作者身份：own 链接之前的资料链 + @handle 文本（排除引用卡/回复上下文）。
    const headerProfileLinks=all(article,'a[href]').filter(a=>{
      if(inQuote(a))return false;
      const r=route(a);if(!r)return false;
      if(!profilePathRe.test(r))return false;
      return !(own.a.compareDocumentPosition(a)&Node.DOCUMENT_POSITION_FOLLOWING);
    });
    const headerAuthors=new Set(headerProfileLinks.map(a=>route(a).slice(1).replace(/\/$/,"").toLowerCase()).filter(Boolean));
    const zoneText=all(article,'div,span').filter(e=>!inQuote(e)&&
      !(own.a.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING)).map(text).join("\n");
    const handleRe=new RegExp("(?<![A-Za-z0-9_])@"+handle+"(?![A-Za-z0-9_])","i");
    const authorOk=headerAuthors.has(handle)||handleRe.test(zoneText)||statusLinks.some(x=>x!==own);
    // 社交上下文行：文档序在 own 链接之前的短文本（转推/置顶/推荐）。
    const contextEls=all(article,'div,span').filter(e=>{
      if(inQuote(e))return false;
      if(own.a.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING)return false;
      if(e===own.a||e.contains(own.a))return false;
      const t=text(e).trim();
      return t&&t.length<=80&&!e.querySelector('a[href]');
    });
    const contexts=contextEls.map(text);
    const pinned=contexts.some(s=>Pinned_RE.test(s));
    const repost=contexts.some(s=>Repost_RE.test(s));
    // 回复对象：Replying to/回复给 前缀短行 + /peer 链接文本 @peer。
    const replyEls=all(article,'div,span').filter(e=>!inQuote(e)&&ReplyPrefix_RE.test(text(e).trim().slice(0,90)));
    let peer=null;
    for(const el of replyEls){
      for(const a of el.querySelectorAll('a[href]')){
        const u=route(a);const m=u&&u.match(profilePathRe);
        const peerName=m?m[1].toLowerCase():null;
        if(peerName&&peerName!==handle&&(text(a).trim().toLowerCase()==="@"+peerName)){peer=peerName;break;}
      }
      if(peer)break;
    }
    // 认证徽标：legacy icon-verified testid 并联 + svg/img aria-label 中英形态。
    const verified=[...article.querySelectorAll('[data-testid="icon-verified"],svg[aria-label],img[alt],[role="img"][aria-label]')]
      .some(e=>/verified|认证|認證/i.test((e.getAttribute("aria-label")||e.getAttribute("alt")||e.getAttribute("data-testid")||"")));
    // 正文：最长块级叶子文本启发式（x-lists stripHeaderPrefix 同族），
    // header 前缀（显示名 @handle 日期/翻译行）逐轮剥除。
    const DATE_LINE_RE=/^\s*(?:\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月\d{1,2}日|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?|\d{1,2}:\d{2}(?:\s*[APap]\.?[Mm]\.?)?|\d+\s*(?:秒|分钟|小时|天|周|个?月|年)前?|\d+\s*(?:secs?|mins?|hrs?|h|s|m|d|w|mo|y|days?)\s*(?:ago)?)(?=[\s\n]|$)/i;
    const HEAD_TAIL_RE="(?:\\d{1,2}月|\\d{4}年|\\d+[:：]|\\d+\\s*(?:秒|分钟|小时|天|周)|翻译|译自|显示原文|查看原文|translat|show original|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
    const NAME_HANDLE_RE=new RegExp("^\\s*[^@\\n]{1,60}?[ \\t\\n]+@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+"+HEAD_TAIL_RE+")","i");
    const LONE_HANDLE_RE=new RegExp("^\\s*@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+"+HEAD_TAIL_RE+")","i");
    const stripHeaderPrefix=s=>{
      const src=String(s||"");
      if(!NAME_HANDLE_RE.test(src)&&!LONE_HANDLE_RE.test(src))return src.replace(/\s+/g," ").trim();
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
    const bodyExcluded=el=>el.closest('a,button,[role="button"],[role="link"],[role="group"],[role="progressbar"],nav,[role="navigation"],header,[role="banner"]')||inQuote(el);
    const rawCands=all(article,'div[lang],div,span')
      .map(el=>({el,text:bodyExcluded(el)?"":stripHeaderPrefix(text(el))}))
      .filter(c=>c.text&&!(c.text.length<=80&&TRANSLATE_RE.test(c.text)));
    const leafCands=rawCands.filter(c=>{
      for(const o of rawCands){if(o.el!==c.el&&c.el.contains(o.el))return false;}
      return true;
    });
    const pool=(leafCands.length?leafCands:rawCands).slice().sort((a,b)=>b.text.length-a.text.length);
    const langPick=pool.length?pool.find(c=>c.el.tagName==="DIV"&&c.el.hasAttribute("lang")):null;
    const bodyPick=(langPick&&langPick.text.length>=pool[0].text.length*0.5)?langPick:pool[0];
    return {article,path:p,handle,id,timestamp,text:bodyPick?bodyPick.text.slice(0,2000):"",
      verified,pinned,repost,peer,authorOk,headerAuthors:headerAuthors.size,
      statusLinkCount:statusLinks.length,quoteRegions:quoteRegions.length,
      contextCount:contexts.length,replyCandidates:replyEls.length};
  }
  // 头像左列车道（几何非 testid）：profile_images 头像向上找仍窄于
  // article 45% 的最近祖先——细竖线 div 与头像同列。
  const avatarOf=article=>article.querySelector('img[src*="profile_images"],img[src*="pbs.twimg.com/profile_images"]');
  // ===== 资料页身份与关系读数（relfix-r87 控件锚模式的观测侧对应物）=====
  // testid 三件套（UserName/-follow/-unfollow/userFollowIndicator）全部
  // 灭绝。重建与 relationship-follow.js relfix-r87 同法：@handle 文本最小
  // 元素向上找首个同时含 /handle/following 与 /handle/followers|
  // verified_followers 双链的祖先（恰好一个）→ script JSON screen_name
  // ±3000 字符窗 rest_id 收敛（全部命中窗须收敛同一 rest_id 才采信）→
  // uid=domUid||expectedUid||null → FOLLOW_LABEL/FOLLOWING_LABEL 中英
  // 双形态+selfLink 排除恰 1 候选 → followback=徽标叶子元素文本中英
  // 正则。任一环节缺席走存疑（profile_unconfirmed/uid_unconfirmed），
  // 进 settling 重试不判死。
  async function profileRelationship(handle, expectedUid) {
    const h=String(handle||"").toLowerCase().replace(/^@/,"");
    const countsBase=("/"+h).toLowerCase();
    const countsNeed=[countsBase+"/following",countsBase+"/followers",countsBase+"/verified_followers"];
    const feedSel='article,[role="article"],[data-testid="tweet"],[data-testid="UserCell"]';
    const cellSel='a,button,[role="button"],[role="link"],span,div';
    const handleToken="@"+h;
    const escapeRe=s=>s.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
    const handleRe=new RegExp("(?<![A-Za-z0-9_])@"+escapeRe(h)+"(?![A-Za-z0-9_])","i");
    const pageScope=all(document,'main,[role="main"]')[0]||document.body;
    const pre=[...pageScope.querySelectorAll(cellSel)].filter(el=>
      !el.closest(feedSel)&&!el.closest('nav,[role="navigation"]')&&
      (((el.textContent||"").toLowerCase().includes(handleToken))||
       handleRe.test(el.getAttribute("aria-label")||"")));
    const rawSet=new Set(pre.filter(visible));
    const nonMinimal=new Set();
    for(const el of rawSet)
      for(let p=el.parentElement;p;p=p.parentElement)
        if(rawSet.has(p))nonMinimal.add(p);
    const handleCells=[...rawSet].filter(el=>!nonMinimal.has(el)&&
      (handleRe.test(text(el))||handleRe.test(el.getAttribute("aria-label")||"")));
    // 12-22 资料页新版 DOM：@handle 会同时出现在 handle 行 / 关注按钮 aria-label /
    // 简介文本等多个最小命中（实测 roy_gtt 3 个），不再硬要求恰好 1 个；改由下方
    // headerBoxes（同时含 /handle/following 与 /handle/followers 双链）收敛。
    if(!handleCells.length)return {status:"profile_unconfirmed"};
    const headerBoxes=[];
    for(const cell of handleCells){
      for(let box=cell.parentElement,i=0;box&&box.nodeType===1&&i<14;i++,box=box.parentElement){
        if(box===pageScope)break;
        if(box.querySelector(feedSel))break;
        const paths=new Set();
        for(const a of all(box,'a[href]')){
          try{const u=new URL(a.href);
            if(u.origin===location.origin){const p=u.pathname.replace(/\/+$/,"").toLowerCase();if(p)paths.add(p);}}catch{}
        }
        if(paths.has(countsNeed[0])&&countsNeed.slice(1).some(p=>paths.has(p))){
          if(!headerBoxes.includes(box))headerBoxes.push(box);
          break;
        }
      }
    }
    if(!headerBoxes.length)return {status:"uid_unconfirmed"};
    const headerBox=headerBoxes[0];
    const extractUid=()=>{
      const hits=new Set();
      const nameRe=new RegExp('"screen_name"\\s*:\\s*["\\\']'+escapeRe(h)+'["\\\']',"gi");
      for(const s of document.querySelectorAll('script[type="application/json"],script#__NEXT_DATA__,script:not([src])')){
        const t=s.textContent||"";if(!t||t.length>8000000)continue;
        let n=0;
        for(const m of t.matchAll(nameRe)){
          if(++n>8)break;
          const win=t.slice(Math.max(0,m.index-3000),m.index+3000);
          for(const x of win.matchAll(/"rest_id"\s*:\s*"(\d{1,24})"/g))hits.add(x[1]);
        }
      }
      return hits.size===1?[...hits][0]:null;
    };
    const domUid=extractUid();
    const uidDiag={h,hc:handleCells.length,hb:headerBoxes.length,dom:!!domUid};
    // 12-22 leo114119 实证：新版资料页 DOM 里已无 rest_id（整页 HTML 出现 0 次，
    // inline script 仅 3 个、无 screen_name），用户对象只在 SSR HTML 的转义 JSON 里：
    // \"user_result_by_screen_name\" → \"core\":{\"screen_name\":\"h\"} 后 3000 字内
    // \"rest_id\":\"<uid>\"（同段 \"id\":\"VXNlcjo…\" base64 解出 User:<uid> 交叉一致）。
    // domUid/expectedUid 都缺席时同源 fetch 本页 HTML 兜底；候选多值/缺失一律 null（宁缺勿猜）。
    const ssrUid=async()=>{
      try{
        const res=await fetch(location.href,{credentials:"include"});
        uidDiag.fs=res.status;
        if(res.status!==200)return null;
        const t=await res.text();
        uidDiag.tl=t.length;
        if(!t||t.length>4000000)return null;
        // 12-22 leo114119 /with_replies 实证：screen_name 在 SSR 里出现 8 次，
        // 后几次 3000 字窗口内混入别的 rest_id（推文 id/其他用户 id）→ 旧的全窗口
        // 收集恒多值返 null。改为只认用户对象自身两枚锚：紧跟 core 的 base64 id
        // （\"id\":\"VXNlcjo…\" → User:<uid>）与 relationship_perspectives 之后 300
        // 字内的 rest_id；全部命中收敛到同一 uid 才采信。
        const hits=new Set();let occ=0;
        // 12-22 jjbrainloot 实证：作者名（小写）与 SSR 规范大小写（@JJBrainLoot）不同，
        // 精确 indexOf 恒 occ=0。改用 toLowerCase 副本定位（索引与原串一致，锚点仍从原串取，保 base64 大小写）。
        const lower=t.toLowerCase(),hl=h.toLowerCase();
        for(const form of ['\\"screen_name\\":\\"'+hl,'"screen_name":"'+hl]){
          let from=0;
          for(let n=0;n<8;n++){
            const at=lower.indexOf(form,from);if(at<0)break;from=at+form.length;
            const next=t[from];if(next!=='"'&&next!=='\\')continue;
            occ++;
            const idm=/(?:\\"|")id(?:\\"|"):(?:\\"|")(VXNlcjo[A-Za-z0-9+/=]+)(?:\\"|")/.exec(t.slice(at,at+300));
            if(idm){try{const mm=/^User:(\d{1,24})$/.exec(atob(idm[1]));if(mm)hits.add(mm[1]);}catch{}}
            const w=t.slice(at,at+3000);const rp=w.toLowerCase().indexOf("relationship_perspectives");
            if(rp>=0){const m=/(?:\\"|")rest_id(?:\\"|"):(?:\\"|")(\d{1,24})(?:\\"|")/.exec(w.slice(rp,rp+300));if(m)hits.add(m[1]);}
          }
        }
        uidDiag.occ=occ;
        uidDiag.hits=[...hits].slice(0,4);
        return hits.size===1?[...hits][0]:null;
      }catch(e){uidDiag.err=String(e&&e.message||e).slice(0,120);return null;}
    };
    // 12-31 实盘漂移：/with_replies SSR 仍是 200/数百 KB shell，但目标用户对象
    // 不再内嵌（occ=0/rest_id=0）。与 nightSsrSignal 同规，用同页登录态只读
    // UserByScreenName 结构化响应兜底；响应必须精确回到同一 screen_name，rest_id
    // 形态合法且 base64 user id 交叉一致，否则仍按 uid_unconfirmed 存疑重试。
    const gqlUid=async()=>{
      try{
        const ct0=((document.cookie||"").match(/(?:^|;\s*)ct0=([^;]+)/)||[])[1];
        if(!ct0){uidDiag.api_reason="credentials_unconfirmed";return null;}
        const variables={screen_name:h,withGrokTranslatedBio:true};
        const features={hidden_profile_subscriptions_enabled:true,
          profile_label_improvements_pcf_label_in_post_enabled:true,
          responsive_web_profile_redirect_enabled:true,
          rweb_tipjar_consumption_enabled:false,
          verified_phone_label_enabled:false,
          subscriptions_verification_info_is_identity_verified_enabled:true,
          subscriptions_verification_info_verified_since_enabled:true,
          highlights_tweets_tab_ui_enabled:true,
          responsive_web_twitter_article_notes_tab_enabled:true,
          subscriptions_feature_can_gift_premium:false,
          creator_subscriptions_tweet_preview_api_enabled:true,
          responsive_web_graphql_timeline_navigation_enabled:true};
        const fieldToggles={withPayments:false,withAuxiliaryUserLabels:true};
        const query="variables="+encodeURIComponent(JSON.stringify(variables))+
          "&features="+encodeURIComponent(JSON.stringify(features))+
          "&fieldToggles="+encodeURIComponent(JSON.stringify(fieldToggles));
        const bearer="AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
        const res=await fetch("https://x.com/i/api/graphql/AMIBMjtxEEATh4z8V9GtRg/UserByScreenName?"+query,{
          credentials:"include",
          headers:{
            "authorization":"Bearer "+decodeURIComponent(bearer),
            "x-csrf-token":ct0,
            "x-twitter-active-user":"yes",
            "x-twitter-auth-type":"OAuth2Session"
          }
        });
        uidDiag.api_status=res.status;
        if(res.status!==200){uidDiag.api_reason="api_non_200";return null;}
        const raw=await res.text();
        uidDiag.api_len=typeof raw==="string"?raw.length:0;
        if(typeof raw!=="string"||raw.length>262144){uidDiag.api_reason="api_length_out_of_range";return null;}
        let data;
        try{data=JSON.parse(raw);}catch{uidDiag.api_reason="api_malformed_json";return null;}
        const user=data?.data?.user?.result;
        if(!user||typeof user!=="object"){uidDiag.api_reason="api_missing_user";return null;}
        const names=[user?.core?.screen_name,user?.legacy?.screen_name].filter(n=>typeof n==="string");
        if(!names.length||names.some(n=>n.toLowerCase()!==h)){uidDiag.api_reason="api_wrong_user";return null;}
        const rest=user.rest_id;
        if(typeof rest!=="string"||!/^[1-9]\d{0,23}$/.test(rest)){uidDiag.api_reason="api_uid_unconfirmed";return null;}
        if(typeof user.id==="string"&&user.id.startsWith("VXNlcjo")){
          try{
            const decoded=/^User:(\d{1,24})$/.exec(atob(user.id));
            if(decoded&&decoded[1]!==rest){uidDiag.api_reason="api_uid_conflict";return null;}
          }catch{uidDiag.api_reason="api_uid_conflict";return null;}
        }
        uidDiag.api_reason=null;
        return rest;
      }catch(e){
        uidDiag.api_reason="api_fetch_error";
        uidDiag.api_err=String(e&&e.message||e).slice(0,120);
        return null;
      }
    };
    const uidCache=globalThis.__ymGrowthProfileUid;
    const cached=uidCache&&uidCache.handle===h&&uidCache.href===location.href&&
      typeof uidCache.uid==="string"&&/^[1-9]\d{0,23}$/.test(uidCache.uid)?uidCache:null;
    let uid=domUid||expectedUid||cached?.uid||null;
    let uidSource=domUid?"dom_script":expectedUid?"expected":cached?cached.source||"cache":"none";
    if(!uid){const s=await ssrUid();if(s){uid=s;uidSource="ssr_html";}}
    if(!uid){const g=await gqlUid();if(g){uid=g;uidSource="graphql_user_by_screen_name";}}
    if(!uid)return {status:"uid_unconfirmed",detail:uidDiag};
    if(!cached||cached.uid!==uid)
      globalThis.__ymGrowthProfileUid={handle:h,href:location.href,uid,source:uidSource};
    const FOLLOW_LABEL=/^(?:Follow|关注|關注)(?:\s+@?([A-Za-z0-9_]{1,15}))?$/i;
    const FOLLOWING_LABEL=/^(?:Following|正在关注|正在關注|正在跟隨|Unfollow|取消关注|取消關注|取消跟隨)(?:\s+@?([A-Za-z0-9_]{1,15}))?$/i;
    const selfLinkRe=new RegExp("^"+escapeRe(countsBase)+"(?:/|$)","i");
    const actionSel='button,[role="button"],a[role="link"]';
    const ownText=el=>[text(el),el?.getAttribute?.("aria-label")||"",el?.value||""];
    const classify=e=>{
      if(e.disabled||e.getAttribute("aria-disabled")==="true")return null;
      const link=e.closest('a[href]');
      if(link){try{const u=new URL(link.href);
        if(u.origin===location.origin&&selfLinkRe.test(u.pathname.toLowerCase().replace(/\/+$/,"")||"/"))return null;}catch{}}
      for(const n of ownText(e)){
        const t=n.trim().replace(/\s+/g," ");if(!t)continue;
        let m=FOLLOWING_LABEL.exec(t);
        if(m)return{el:e,state:"following",named:!m[1]||m[1].toLowerCase()===h,label:t.slice(0,60)};
        m=FOLLOW_LABEL.exec(t);
        if(m)return{el:e,state:"not_following",named:!m[1]||m[1].toLowerCase()===h,label:t.slice(0,60)};
      }
      return null;
    };
    // 12-22 bufcapy 实证：关注按钮可能不在「计数链收敛 box」内（box 只有 bio 等 153 字）。
    // 与 relationship-follow.js 12-21 重建同口径：全 pageScope 扫关注动作 + 同标签双胞胎去重，
    // 排除 dialog，仍要求恰好 1 个 named 命中。
    const dedupeActionTwins=nodes=>{
      const kept=[],slots=new Map();
      for(const node of nodes){
        const key=node.state+":"+String(node.label||"").trim().replace(/\s+/g," ").toLowerCase();
        const at=slots.get(key);
        if(at===undefined){slots.set(key,kept.length);kept.push(node);continue;}
        if(!visible(kept[at].el)&&visible(node.el))kept[at]=node;
      }
      return kept;
    };
    const actionNodes=dedupeActionTwins(all(pageScope,actionSel).map(classify)
      .filter(c=>c&&c.named&&!c.el.closest('[role="dialog"],[role="alertdialog"],dialog')));
    if(actionNodes.length!==1)return {status:"uid_unconfirmed"};
    const action=actionNodes[0];
    const badgeRe=/^(?:Follows you|关注了你|已关注你|關注了你|已關注你|跟隨你)[.!。]?$/i;
    const badgeRaw=all(headerBox,'span,div,a').filter(e=>
      badgeRe.test(text(e))&&!e.closest(actionSel+','+feedSel));
    const badgeLeaves=badgeRaw.filter(e=>!badgeRaw.some(o=>o!==e&&e.contains(o)));
    return {status:"relationship",uid,handle:h,
      viewer_relationship:action.state==="following"?"following":"not_following",
      followback:badgeLeaves.length===1?"confirmed":"unknown",
      followback_label:badgeLeaves.length===1?text(badgeLeaves[0]).slice(0,60):null,
      follow_control:"present",uid_source:uidSource};
  }
  // 瞬时滚动：后台/遮挡标签里合成器停帧，smooth 动画根本不跑，400ms 后
  // 瞎读 from==to 会把活的滚动误判成 feed_end（2026-12-09 生产 121/146 批
  // 死于此）。instant 是同步位置写入不依赖帧，写入后立刻读回验证——
  // 移动证据是 scrollY 的真实位移，不是动画假设。
  async function scrollViewport(low,high) {
    const ceiling=Math.max(1,Math.min(high,Math.floor(window.innerHeight*.84)));
    const floor=Math.min(low,ceiling);
    const pixels=floor+Math.floor(Math.random()*(ceiling-floor+1));
    const from=window.scrollY;
    window.scrollBy({top:pixels,behavior:"instant"});
    let to=window.scrollY;
    if(Math.abs(to-from)<1){
      await new Promise(resolve=>setTimeout(resolve,120));
      to=window.scrollY;
    }
    if(Math.abs(to-from)<1){
      window.scrollTo(0,from+pixels);
      await new Promise(resolve=>setTimeout(resolve,400));
      to=window.scrollY;
    }
    const root=document.scrollingElement;
    const bottom=root?Math.max(0,root.scrollHeight-root.clientHeight):null;
    return {from,to,pixels,at_bottom:bottom!==null&&bottom-to<=2,scroll_height:root?root.scrollHeight:null};
  }
  function activityViewport() {
    const root=document.scrollingElement;
    const bottom=root?Math.max(0,root.scrollHeight-root.clientHeight):null;
    const busy=all(column,'[aria-busy="true"],[role="progressbar"]').some(e=>{
      if(e.closest('article,aside,[role="complementary"],[role="dialog"]'))return false;
      const rect=e.getBoundingClientRect();
      return rect.bottom>0&&rect.top<window.innerHeight;
    });
    // emptyState：legacy testid 并联 + heading 文本启发式（中英形态），
    // 均不中返回 false 不判死——空态漏检只会让滚动多走几步到 scroll_limit。
    const empty=(one(column,'[data-testid="emptyState"]')&&
        all(column,'[data-testid="emptyState"] h1,[data-testid="emptyState"] h2,[data-testid="emptyState"] [role="heading"],[data-testid="emptyStateHeader"]').some(h=>
          /^(?:No posts yet|还没有帖子|還沒有貼文|暂无帖子|暫無貼文)[.!。]?$/i.test(text(h))))||
      all(column,'h1,h2,h3,[role="heading"]').some(h=>
        /^(?:No posts yet|You don(?:\u2019|\x27)t have any posts|还没有帖子|還沒有貼文|还没有内容|還沒有內容|暂无帖子|暫無貼文)[.!。]?$/i.test(text(h)));
    return {offset:window.scrollY,bottom,at_bottom:bottom!==null&&bottom-window.scrollY<=2,busy,empty};
  }
  // ===== profile mode：资料活动列表逐行解析（testid-free 重建）=====
  // 产出契约与旧版逐字一致：rows=[{id,timestamp,reply,peer,repost}]，
  // timestamp 走 snowflake 推导兜底（time 元素可能被平台拆光）。
  // 头像锚从 Tweet-User-Avatar testid 换成 profile_images 头像图；
  // connector 细竖线几何检测原样保留（几何非 testid）。
  function profileActivityRows(articles, handle) {
    const connector = (article, direction) => {
        const avatar = avatarOf(article);
        if (!avatar) return null;
        const lane = avatar.parentElement;
        if (!lane) return null;
        const avatarBox = avatar.getBoundingClientRect();
        const articleBox = article.getBoundingClientRect();
        const edge = direction === 'up' ? articleBox.top : articleBox.bottom;
        for (const div of lane.querySelectorAll('div')) {
            const box = div.getBoundingClientRect();
            if (box.width < 1 || box.width > 4 || box.height < 6 ||
                Math.abs(box.x + box.width / 2 - (avatarBox.x + avatarBox.width / 2)) > 4 ||
                Math.abs((direction === 'up' ? box.top : box.bottom) - edge) > 3) continue;
            const paint = getComputedStyle(div).backgroundColor;
            if (paint !== 'rgba(0, 0, 0, 0)' && paint !== 'transparent') {
                return {x: box.x, edge, paint};
            }
        }
        return null;
    };
    // 12-22 xuanbai350 实证：新版 with_replies 不再画连接线（头像 lane 仅 1 子、无细竖线 div），
    // 回复与被回复原帖同处一个 LI 容器（article → div[role=article] → div → li，li 含 2 个 article）。
    const containerParent = article => {
      let n = article.parentElement;
      while (n && n.querySelectorAll('article').length < 2) n = n.parentElement;
      if (!n) return null;
      const list = [...n.querySelectorAll('article')];
      const i = list.indexOf(article);
      return i > 0 ? list[i - 1] : null;
    };
    const rows = articles.map(article => {
    const card = parseArticleCard(article);
    if (!card || card.pinned) return null;
    if (card.handle !== handle && !card.repost) return null;
    const bounds = card.article.getBoundingClientRect();
    if (bounds.bottom <= 0 || bounds.top >= window.innerHeight) return null;
    return {article: card.article, author: card.handle, id: card.id,
      timestamp: card.timestamp, explicitPeer: card.peer || null, repost: card.repost};
    });
    return rows.flatMap((row, index) => {
        if (!row) return [];
        const parent = rows[index - 1];
        let connected = false;
        if (!row.repost && !row.explicitPeer && parent && parent.author !== handle && !parent.repost) {
            const upper = connector(parent.article, 'down');
            const lower = connector(row.article, 'up');
            const avatar = avatarOf(row.article)?.getBoundingClientRect();
            const top = row.article.getBoundingClientRect().top;
            const continued = upper && avatar && Math.abs(upper.edge - top) <= 3 &&
                Math.abs(upper.x - (avatar.x + avatar.width / 2)) <= 4 &&
                Date.parse(parent.timestamp) <= Date.parse(row.timestamp);
            connected = Boolean(continued && (!lower || (upper.paint === lower.paint &&
                Math.abs(upper.x - lower.x) <= 2)));
        }
        let peer = row.repost ? null : row.explicitPeer || (connected ? parent.author : null);
        if (!peer && !row.repost) {
            const prev = containerParent(row.article);
            if (prev) {
                const pc = parseArticleCard(prev);
                if (pc && pc.handle && pc.handle !== handle && !pc.repost) peer = pc.handle;
            }
        }
        return [{id: row.id, timestamp: row.timestamp, reply: Boolean(peer), peer, repost: row.repost}];
    });
  }
  if(expected.mode==="relationship"){
    const {status,...observation}=await profileRelationship(expected.handle,expected.uid);
    return out(status,observation);
  }
  const mounted=[...column.querySelectorAll("article")].filter(a=>!a.parentElement.closest("article"));
  const rendered=mounted.filter(visible);
  // item 244 DOM 滚动路径退役（CTO msg_8816041706e0 捆绑批次）：home 批的供给
  // 已由 shadow 水合捕获全量接管，DOM 卡片提取与视口过滤不再承担任何生产职责。
  // 检测锚从渲染卡片切到 selected_feed 标签+article 挂载计数。12-20 testid
  // 灭绝重建：selected_feed 候选从 [role=tab][aria-selected] 扩到
  // [aria-selected]/[aria-current] 并联（ feed 标签中英正则不变，恰 1 命中
  // 才算数），article 计数保持原生 article 标签。
  if(expected.mode==="home"){
    const feedOf=label=>/^(?:For you|For You|为你推荐|為你推薦)$/i.test(label)?"for_you":
      /^(?:Following|正在关注|正在關注|关注中|關注中)$/i.test(label)?"following":null;
    const selection=[...new Set(all(column,'[role="tab"][aria-selected="true"],[aria-selected="true"],[aria-current="page"],[aria-current="true"]')
      .map(name).map(feedOf).filter(Boolean))];
    const selectedFeed=selection.length===1?selection[0]:null;
    if(!selectedFeed)return out("page_unconfirmed",{column_source:columnSource||"unknown",feed_candidates:selection.length});
    if(!mounted.length||!rendered.length)return out("loading",{column_source:columnSource||"unknown",article_count:mounted.length});
    // 2026-12-22 恢复关注线供给（站长令）：HomeTimeline XHR 自 12-20 起不再稳定
    // 发出（shadow entries_total 恒 0）。把可见时间线卡片的 status URL+正文作为
    // roots 交服务端「原班首页自动发现」入池（HomeScan roots 通道原样保留）。
    const roots=[],rootSeen=new Set();
    for(const article of rendered){
      if(roots.length>=60)break;
      let card=null;
      try{card=parseArticleCard(article);}catch{card=null;}
      if(!card||!card.path||!card.id)continue;
      const url="https://x.com"+card.path;
      if(rootSeen.has(url))continue;
      const body=String(card.text||"").trim();
      if(!body)continue;
      rootSeen.add(url);
      roots.push({url,text:body});
    }
    return out("home",{selected_feed:selectedFeed,article_count:mounted.length,column_source:columnSource||"unknown",roots});
  }
  if(expected.mode==="profile"){
    const handle=expected.handle;
    const relation=await profileRelationship(handle,expected.uid);
    if(relation.status!=="relationship")return out(relation.status,relation.detail?{detail:relation.detail}:{});
    if(relation.viewer_relationship==="following")return out("already_followed");
    if(expected.sortStep==="activity_scroll"){
      if(relation.uid!==expected.uid)return out("uid_unconfirmed");
      const moved=await scrollViewport(360,550);
      return out("activity_scroll_requested",{...moved,activity_viewport:activityViewport()});
    }
    return out("profile",{uid:relation.uid,rows:profileActivityRows(rendered,handle),activity_viewport:activityViewport()});
  }
  const isThread=expected.mode==="thread";
  const articles=isThread?rendered:rendered.slice(0,60);
  const articleByPath=new Map();
  const rejected=new Map();
  // 引用卡选择器 testid-free 化：quoteTweet testid 并联 + role=link 容器内
  // 含异己 /status/ 链接（job46 实据形态）。
  const quoteCardSel='[data-testid="quoteTweet"],div[role="link"]:has(a[href*="/status/"])';
  const quoteExcl='[data-testid="tweetText"],'+quoteCardSel;
  const cards=articles.flatMap(article=>{
    const reject=reason=>{if(isThread)rejected.set(article,reason);return [];};
    const card=parseArticleCard(article);
    if(!card)return reject("permalink");
    if(card.headerAuthors>1)return reject("author_header");
    if(!card.authorOk)return reject("author_identity");
    articleByPath.set(card.path,article);
    return [{article,path:card.path,handle:card.handle,id:card.id,timestamp:card.timestamp,
      text:card.text,verified:card.verified,pinned:card.pinned,repost:card.repost,peer:card.peer||null}];
  });
  if(expected.mode==="thread"){
    const roots=cards.filter(c=>c.path.toLowerCase()===expected.path);
    const anchor=expected.threadAnchor;
    const continuation=anchor?.href===location.href;
    if(anchor&&!continuation)return out("wrong_page");
    if(roots.length>1||(!roots.length&&!continuation)||(roots.length===1&&!roots[0].text&&!continuation))
      return out("thread_unconfirmed");
    const withinScreen=element=>{
      const rect=element?.getBoundingClientRect();
      return rect&&rect.bottom>0&&rect.top<window.innerHeight;
    };
    const inViewport=card=>withinScreen(articleByPath.get(card.path));
    const overlap=continuation?cards.findIndex(c=>anchor.previous.includes(c.id)&&inViewport(c)):-1;
    if(!roots.length&&overlap<0)return out("thread_unconfirmed");
    const latest=/^(latest(?: replies)?|most recent(?: replies)?|most recent first|newest(?: replies)?|最新(?:的)?(?:回复|回覆|回復)?|按时间排序|最近(?:的)?(?:回复|回覆|回復)?)$/i;
    const sort=/^(sort(?: replies)?|reply sort(?:ing)?|relevant|most relevant(?: replies)?|likes|回复排序|回覆排序|排序回复|相关|最相关(?:的)?(?:回复|回覆|回復)?|热门回复|喜欢)$/i;
    const generic=/^(sort(?: replies)?|reply sort(?:ing)?|回复排序|回覆排序|排序回复)$/i;
    const sortName=e=>{
      const accessible=name(e), visibleText=text(e);
      return generic.test(accessible)&&latest.test(visibleText)?visibleText:accessible;
    };
    const controls='button[aria-haspopup="menu"],[role="button"][aria-haspopup="menu"],[role="tab"]';
    const group=e=>!e.closest('[role="menu"],[role="listbox"],[role="dialog"],'+quoteExcl)&&
      (latest.test(sortName(e))||sort.test(sortName(e)));
    const state=(e,value)=>["aria-checked","aria-selected","aria-pressed"].some(k=>e.getAttribute(k)===value);
    const enabled=e=>!e.disabled&&e.getAttribute("aria-disabled")!=="true";
    const recency=new URLSearchParams(location.search).getAll("sort_replies");
    const rootArticle=roots.length?articleByPath.get(roots[0].path):null;
    const rootSort=(rootArticle?all(rootArticle,controls):[]).filter(e=>group(e)&&e.closest("article")===rootArticle);
    const localSort=rootSort.length?rootSort:all(column,controls).filter(e=>group(e)&&!e.closest("article"));
    const nativeSort=localSort.filter(e=>e.getAttribute("aria-haspopup")==="menu");
    const triggers=nativeSort.filter(enabled);
    const trigger=triggers.length===1?triggers[0]:null;
    const menus=all(document,'[role="menu"],[role="listbox"]');
    const linked=trigger?menus.filter(menu=>
      menu.id&&trigger.getAttribute("aria-controls")===menu.id||
      trigger.id&&menu.getAttribute("aria-labelledby")===trigger.id):[];
    const expanded=trigger?.getAttribute("aria-expanded")==="true";
    const menu=linked.length===1?linked[0]:!linked.length&&expanded&&menus.length===1?menus[0]:null;
    const menuClosed=!linked.length&&!expanded;
    const active=localSort.filter(e=>state(e,"true"));
    const activeLatest=menuClosed&&active.length===1&&latest.test(sortName(active[0]));
    const labeledLatest=menuClosed&&!active.length&&localSort.length===1&&nativeSort.length===1&&
      !state(nativeSort[0],"false")&&latest.test(sortName(nativeSort[0]))&&
      (sortName(nativeSort[0])!=="最近"||recency.length===1&&recency[0]==="recency");
    const continuedSort=!roots.length&&continuation&&overlap>=0&&menuClosed&&!localSort.length;
    if(!activeLatest&&!labeledLatest&&!continuedSort){
      const choices=menu?all(menu,'[role="menuitem"],[role="menuitemradio"],[role="option"],button')
        .filter(e=>enabled(e)&&latest.test(sortName(e))):[];
      const direct=menuClosed?localSort.filter(e=>e.getAttribute("role")==="tab"&&enabled(e)&&
        state(e,"false")&&latest.test(sortName(e))):[];
      const option=choices.length===1?choices[0]:direct.length===1?direct[0]:null;
      const rawControls='button,[role="button"],[role="tab"]';
      const unsupported=e=>group(e)&&!e.matches(controls);
      const sortDiagnostic={
        root_controls:rootSort.length, scoped_controls:localSort.length,
        outside_root_controls:all(column,controls).filter(e=>group(e)&&!e.closest("article")).length,
        unsupported_root_controls:(rootArticle?all(rootArticle,rawControls):[])
          .filter(e=>unsupported(e)&&e.closest("article")===rootArticle).length,
        unsupported_column_controls:all(column,rawControls).filter(e=>unsupported(e)&&!e.closest("article")).length,
        native_triggers:triggers.length, generic_triggers:triggers.filter(e=>generic.test(sortName(e))).length,
        menus:menus.length, linked_menus:linked.length, choices:choices.length, direct_choices:direct.length,
        selected_latest_choices:choices.filter(e=>state(e,"true")).length,
        active_sort_controls:active.length, trigger_expanded:expanded, recency_requested:recency.length===1&&recency[0]==="recency",
        surface_visibility:document.visibilityState
      };
      if(expected.sortStep==="open"&&trigger&&menuClosed&&menus.length===0&&!option){
        trigger.click();
        return out("sort_menu_requested",{sortDiagnostic});
      }
      if(expected.sortStep==="latest"&&option){
        option.click();
        return out("latest_requested",{sortDiagnostic});
      }
      return out("latest_sort_unconfirmed",{sortDiagnostic,
        sortReady:option?"latest":trigger&&menuClosed&&!menus.length?"open":null});
    }
    if(expected.sortStep==="thread_scroll"){
      if(!continuation)return out("thread_unconfirmed");
      return out("thread_scroll_requested",await scrollViewport(350,560));
    }
    const start=roots.length?cards.findIndex(c=>c.path.toLowerCase()===expected.path)+1:overlap;
    const scopeCards=cards.slice(start).filter(inViewport);
    const candidates=scopeCards.filter(c=>c.path.toLowerCase()!==expected.path&&!c.pinned&&!c.repost&&c.text);
    const floor=rootArticle||articleByPath.get(cards[overlap]?.path);
    const inScope=mounted.filter(a=>a===floor&&!rootArticle||
      Boolean(floor?.compareDocumentPosition(a)&Node.DOCUMENT_POSITION_FOLLOWING));
    const exclusions={author_header:0,permalink:0,author_identity:0,reply_text:0,excluded_context:0};
    for(const a of inScope.filter(a=>visible(a)&&withinScreen(a))){
      const reason=rejected.get(a);
      if(reason)exclusions[reason]++;
    }
    for(const card of scopeCards){
      if(card.pinned||card.repost)exclusions.excluded_context++;
      else if(!card.text)exclusions.reply_text++;
    }
    // root_reply_count：reply 按钮 testid 灭绝后改走 role=group aria-label
    // 中英互动数（"26 条回复、155 转帖"/"26 replies, 155 reposts"）+
    // reply 语义按钮文本兜底，多来源计数须收敛同一 n 才采信（同旧口径）。
    const replyLabels=[];
    if(rootArticle){
      for(const g of rootArticle.querySelectorAll('[role="group"][aria-label]')){
        const aria=(g.getAttribute("aria-label")||"").trim();
        if(/回复|回覆|回復|repl/i.test(aria))replyLabels.push(aria.slice(0,100));
      }
      for(const b of all(rootArticle,'button,[role="button"],a[role="link"]')){
        const t=text(b).trim();
        if(/^\d[\d,]*$/.test(t)||/回复|回覆|回復|repl/i.test(name(b)))replyLabels.push(name(b),t);
      }
    }
    const labels=[...new Set(replyLabels.filter(Boolean))];
    const counts=labels.flatMap(label=>{
      const match=/^([0-9,]+)\s*(?:repl(?:y|ies)|(?:条\s*)?(?:回复|回覆|回復))(?:[.。\s,，、]|$)/i.exec(label)
        ||/^(?:回复|回覆|回復)\s*[:：]?\s*([0-9,]+)(?:[.。\s,，、]|$)/.exec(label)
        ||/(?:^|\s)([0-9,]+)\s*(?:条\s*)?(?:回复|回覆|回復|repl(?:y|ies))/i.exec(label)
        ||/^([0-9,]+)$/.exec(label);
      if(!match)return [];
      const n=Number((match[1]||match[0]).replace(/,/g,""));
      return Number.isSafeInteger(n)&&n>=0?[{n,label}]:[];
    });
    const displayed=counts.length&&new Set(counts.map(v=>v.n)).size===1?counts[0].n:null;
    let scrollAncestor=false;
    for(let e=floor?.parentElement;e&&e!==document.body&&e!==document.documentElement;e=e.parentElement){
      if(e.clientHeight>0&&e.scrollHeight>e.clientHeight+1&&/^(?:auto|scroll)$/.test(getComputedStyle(e).overflowY)){
        scrollAncestor=true;break;
      }
    }
    const conversation=el=>/^(?:timeline:\s*conversation|(?:时间线|時間軸|時間線)[：:]\s*(?:对话|對話))$/i
      .test(el?.getAttribute("aria-label")?.trim()||"");
    let stream=null;
    for(let e=floor?.parentElement;e&&column.contains(e);e=e.parentElement){
      if(conversation(e)){stream=e;break;}
    }
    // cellInnerDiv/lane 结构锚灭绝后 replySignal 降级为「floor 之后、
    // column/stream 内、不在 article/nav/dialog/引用卡里的信号元素」——
    // 只作 reply_region_busy/error 诊断布尔，不驱动任何判死。
    const replySignal=selector=>Boolean(floor)&&all(stream||column,selector).some(e=>{
      if(e.closest('article,aside,nav,[role="complementary"],[role="dialog"],'+quoteCardSel)||
         !(floor.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING))return false;
      const section=e.closest('[role="region"],section[aria-label],section[aria-labelledby]');
      if(section&&!section.contains(floor)&&!conversation(section))return false;
      if(stream)return true;
      return !e.closest('article');
    });
    const replyDiagnostic={root_reply_count:displayed,mounted:mounted.length,rendered:rendered.length,
      scoped_mounted:inScope.length,scoped_rendered_in_view:inScope.filter(a=>visible(a)&&withinScreen(a)).length,
      parsed:candidates.length,rejected:exclusions,root_reply_label:displayed===null?null:counts[0].label.slice(0,100),
      scroll_y:window.scrollY,scrollable_ancestor:scrollAncestor,document_visibility:document.visibilityState,
      reply_region_busy:replySignal('[role="progressbar"],[aria-busy="true"]'),
      reply_region_error:replySignal('[data-testid="error-detail"],[role="alert"]')};
    return out("thread",{root:roots[0]||null,replies:candidates,href:location.href,scroll_y:window.scrollY,
      reply_diagnostic:replyDiagnostic,context_unconfirmed:0});
  }
  return out("wrong_page");
}
