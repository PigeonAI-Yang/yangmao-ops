importScripts("x-lists.js", "x-list-transport.js", "relationship-follow.js", "night-review.js", "growth-visible.js", "growth-chrome.js", "tab-ledger.js");
importScripts("ordered-proof.js");
importScripts("x-post-metrics-transport.js");
importScripts("articles.js", "article-transport.js");
importScripts("bilibili-chrome-view.js", "bilibili-chrome.js", "bilibili-transport.js");
const tabLedger = globalThis.YangmaoTabLedger;
// 启动清扫:只清掉标签本身已消失的登记,仍在的标签保持原保留理由,
// worker 重启不是关闭它们的理由。
if(tabLedger)tabLedger.sweep().catch(()=>{});

const jobs = new Set();
const stops = new Map();
const ORIGIN = "http://127.0.0.1:8774";
const WORKBENCH = "http://127.0.0.1:8774/browser-extension";
const PROTOCOL = "account-home-v6";
const VERSION = chrome.runtime.getManifest().version;
let reloading = false;
const engine = () => /\bEdg\//.test(navigator.userAgent)?"edge":/\bChrome\//.test(navigator.userAgent)?"chrome":null;
// 本机配对令牌:工作台页面(同源,受 same_host 保护)经桥发放一次,
// 服务工作者持久持有。之后自动接单的直发调用凭令牌通过服务端校验;
// 任意网页跨域写入没有令牌,照旧被拒。
async function pairingToken(){
  const {ym_pairing}=await chrome.storage.local.get("ym_pairing");
  return typeof ym_pairing==="string"&&ym_pairing?ym_pairing:null;
}
async function workbenchCall(tabId,body){
  const result=await chrome.tabs.sendMessage(tabId,{type:"bridge",body},{frameId:0});
  if(result?.error)throw Error(result.error);
  if(!result?.ok)throw Error("正式工作台没有回执");
  return result.ok;
}
async function directCall(body){
  if(body?.action==="media"){
    const p=body.path;
    if(typeof p!=="string"||!/^\/api\/days\/\d{4}-\d{2}-\d{2}\/media\/[A-Za-z0-9-]+\/[a-f0-9]{64}$/.test(p))
      throw Error("不是已登记稿图");
    const response=await fetch(ORIGIN+p,{cache:"no-store",signal:AbortSignal.timeout(8000)});
    if(!response.ok)throw Error("审定原图读取失败");
    const blob=await response.blob();
    if(!["image/png","image/jpeg","image/webp"].includes(blob.type)||blob.size>4*1024*1024)
      throw Error("审定图格式或大小不符");
    const bytes=new Uint8Array(await blob.arrayBuffer());
    let raw="";
    for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return {base64:btoa(raw),mime:blob.type};
  }
  const headers={"Content-Type":"application/json"};
  const token=await pairingToken();
  if(token)headers["X-YM-Extension-Pairing"]=token;
  const r=await fetch(ORIGIN+"/api/browser-extension/jobs",{method:"POST",signal:AbortSignal.timeout(8000),
    headers,body:JSON.stringify(body)});
  const result=await r.json();
  if(!r.ok)throw Error("refused: "+(result.error||"工作台请求未完成"));
  return result;
}
const waiting = ms => new Promise(resolve=>setTimeout(resolve,ms));
// Shared X pacing state for sampling and relationship actions. This gates the
// navigation/action that causes page API traffic; it does not intercept or
// rewrite X's own internal XHRs. State is persisted so a worker restart cannot
// reset the hourly budget or create a burst.
const YangmaoXRequestPacer = globalThis.YangmaoXRequestPacer || (()=>{
  const key="ym_x_request_pacing";
  const defaults={minimum_interval_seconds:8,jitter_max_seconds:7,profile_min_gap_seconds:6,hourly_x_request_budget:300};
  let tail=Promise.resolve();
  const normalise=(raw={})=>({
    minimum_interval_seconds:Number.isFinite(Number(raw.minimum_interval_seconds))?Math.max(1,Math.min(60,Number(raw.minimum_interval_seconds))):defaults.minimum_interval_seconds,
    jitter_max_seconds:Number.isFinite(Number(raw.jitter_max_seconds))?Math.max(0,Math.min(60,Number(raw.jitter_max_seconds))):defaults.jitter_max_seconds,
    profile_min_gap_seconds:Number.isFinite(Number(raw.profile_min_gap_seconds))?Math.max(1,Math.min(120,Number(raw.profile_min_gap_seconds))):defaults.profile_min_gap_seconds,
    hourly_x_request_budget:Number.isFinite(Number(raw.hourly_x_request_budget))?Math.max(1,Math.min(300,Number(raw.hourly_x_request_budget))):defaults.hourly_x_request_budget
  });
  async function config(raw){
    if(raw&&typeof raw==="object"){const value=normalise(raw);await chrome.storage.local.set({[key+":config"]:value});return value;}
    return normalise((await chrome.storage.local.get(key+":config"))[key+":config"]);
  }
  async function consume(kind,raw,extra={},deadline=Date.now()+20000){
    const boundedProfile=kind==="growth_profile_navigation";
    const run=async()=>{
      if(boundedProfile&&Date.now()>=deadline)return null;
      const cfg=await config(raw);
      const stored=(await chrome.storage.local.get(key))[key]||{};
      const now=Date.now();
      let events=Array.isArray(stored.events)?stored.events.filter(t=>Number.isFinite(t)&&t>now-3600000):[];
      let waitMs=0;
      if(events.length>=cfg.hourly_x_request_budget){
        waitMs=Math.max(0,events[events.length-cfg.hourly_x_request_budget]+3600000-now);
        
        
      }
      const current=Date.now();
      const last=Number.isFinite(stored.last_request_at)?stored.last_request_at:0;
      const base=Math.max(waitMs,last+cfg.minimum_interval_seconds*1000-current,0);
      const jitter=Math.floor(Math.random()*(cfg.jitter_max_seconds*1000+1));
      if(boundedProfile&&current+base+jitter>=deadline)return null;
      waitMs+=base+jitter;
      if(base+jitter)await waiting(base+jitter);
      const at=Date.now();
      if(boundedProfile&&at>=deadline)return null;
      events.push(at);
      await chrome.storage.local.set({[key]:{last_request_at:at,events:events.slice(-cfg.hourly_x_request_budget),last_kind:kind}});
      return {kind,scheduled_at:new Date(at).toISOString(),wait_ms:waitMs,config:cfg,...extra};
    };
    const next=tail.then(run,run);
    tail=next.catch(()=>{});
    if(!boundedProfile)return next;
    let timer;
    try {
      return await Promise.race([next,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),Math.max(0,deadline-Date.now()));})]);
    } finally { clearTimeout(timer); }
  }
  return {defaults,config,consume};
})();
globalThis.YangmaoXRequestPacer=YangmaoXRequestPacer;
const originalLink = (value,account) => {
  if(typeof value!=="string")return false;
  const match=/^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\/[1-9]\d{14,19}$/.exec(value);
  return Boolean(match&&(!account||"@"+match[1].toLowerCase()===account));
};

chrome.webRequest.onHeadersReceived.addListener(info=>{
  const prior=stops.get(info.tabId);
  // 只在本单业务标签注册后记录;已有主文档级停点时不再追加(全停点已经
  // 冻结本单),但「只有窄停点」的条目不能挡住后续的主文档停点登记。
  if(!stops.has(info.tabId)||prior?.reason)return;
  const status=info.statusCode;
  if(![401,403,429].includes(status))return;
  const headers=info.responseHeaders||[];
  const read=name=>headers.find(h=>h.name.toLowerCase()===name)?.value;
  const epoch=Date.parse(info.timeStamp?new Date(info.timeStamp).toISOString():new Date().toISOString());
  const timing=(raw,relative)=>{
    if(!raw)return {state:"not_seen"};
    const number=/^\d{1,12}$/.test(raw)?Number(raw):null;
    const ms=number===null?Date.parse(raw):relative?epoch+number*1000:number*1000;
    return Number.isFinite(ms)&&ms>=epoch&&ms<=epoch+30*86400000?
      {state:"observed",time:new Date(ms).toISOString()}:{state:"unconfirmed"};
  };
  const stop={reason:status===429?"rate_limit":status===401?"login":"forbidden",http_status:status,
    endpoint:(()=>{try{return new URL(info.url).pathname.slice(0,120)}catch{return null}})(),
    network:{observed_at:new Date(epoch).toISOString(),request_type:info.type==="main_frame"?"document":"page_api",
      retry_after:timing(read("retry-after"),true),reset:timing(read("x-rate-limit-reset"),false)}};
  // 停点分级:主文档的登录/挑战/拒绝/限流、以及登录态类的 401/403,
  // 是全停点,立即冻结本单。单次子请求 429 只是受影响的那一步的证据,
  // 记进 narrow 侧账、随回执上交,不冻结无关输入、编辑或本地操作,
  // 也不自动重试——平台给的 retry-after/reset 是最早可人工核验的时刻。
  const document_stop=info.type==="main_frame"||status!==429;
  if(document_stop){
    stops.set(info.tabId,{...stop,narrow:prior?.narrow||[]});
  }else{
    const narrow=[...(prior?.narrow||[]),stop].slice(-12);
    stops.set(info.tabId,prior?{...prior,narrow}:{narrow});
  }
},{urls:["https://x.com/*"],types:["main_frame","xmlhttprequest"]},["responseHeaders"]);

async function inspect(phase, expected) {
  try{
  if(location.origin!==expected.origin)return {reason:"unexpected_origin"};
  const rendered=el=>el.getClientRects().length&&!el.closest('[hidden]')&&getComputedStyle(el).visibility==="visible";
  const visible=el=>rendered(el)&&!el.closest('[aria-hidden="true"]');
  const all=(root,s)=>[...root.querySelectorAll(s)].filter(visible);
  const one=(root,s)=>{const list=all(root,s);return list.length===1?list[0]:null;};
  const text=el=>(el?.innerText||"").trim();
  const normalized=s=>s.replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"").replace(/\n+$/,"");
  const path=location.pathname.replace(/\/$/,"");
  const notices=all(document,'[role="alert"],[role="dialog"] h1,[role="dialog"] h2,[role="alertdialog"] h1,[role="alertdialog"] h2,[role="heading"],main h1,main h2').map(text);
  const pageStop=(reason)=>({stop:{reason}});
  if(/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path)||all(document,'input[autocomplete="current-password"]').length||
     notices.some(s=>/^(sign in to x|log in to x|登录 x)[.!。]?$/i.test(s)))return pageStop("login");
  if(/^\/account\/access(?:\/|$)/.test(path)||all(document,'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]').length||
     notices.some(s=>/^(verify your identity|prove you are human|complete the security check|完成安全验证|验证你的身份)[.!。]?$/i.test(s)))return pageStop("challenge");
  if(notices.some(s=>/^(too many requests|rate limit exceeded|请求过于频繁)[.!。]?$/i.test(s)))return pageStop("rate_limit");
  if(notices.some(s=>/^(access denied|forbidden|访问被拒绝)[.!。]?$/i.test(s)))return pageStop("forbidden");
  const profilePath="/"+expected.account.slice(1);
  const profileURL=expected.origin+profilePath;
  const handles=el=>[...new Set((text(el).match(/@[A-Za-z0-9_]{1,15}\b/g)||[]).map(x=>x.toLowerCase()))];
  const resolutions='[data-testid="SideNav_AccountSwitcher_Button"]';
  const dialogSelector='[role="dialog"],[role="alertdialog"]';
  const dialogs=()=>all(document,dialogSelector);
  // 稳定媒体 ID 提取:pbs.twimg.com/media/<id>/ 的 path 段。cdn 变体、
  // 尺寸名与格式参数不影响;提取不到即无 ID,绝不从其他字段猜。
  const mediaIdOf=img=>{
    try{
      const url=new URL(img.currentSrc||img.src);
      if(url.origin!=="https://pbs.twimg.com")return null;
      const m=url.pathname.match(/^\/media\/([A-Za-z0-9_-]{4,64})(?:[/.?]|$)/);
      return m?m[1]:null;
    }catch{return null;}
  };
  const portrait=img=>{
    try{
      const url=new URL(img.currentSrc||img.src);
      if(url.origin!=="https://pbs.twimg.com"||!/^\/profile_images\/\d+\//.test(url.pathname))return null;
      return url.pathname.replace(/_(?:normal|bigger|mini|400x400)(?=\.[a-z]+$)/i,"");
    }catch{return null;}
  };
  if(phase==="identity"||phase==="open_native"){
    if(location.href!==expected.startURL||dialogs().length)return {reason:"unexpected_home_or_modal"};
    const switcher=one(document,resolutions);
    const profile=one(document,'a[data-testid="AppTabBar_Profile_Link"][href]');
    const account=handles(switcher);
    if(account.some(a=>a!==expected.account)||profile&&profile.href.toLowerCase()!==profileURL)
      return {reason:"wrong_account"};
    const lines=switcher?text(switcher).split("\n").map(line=>line.trim()).filter(line=>line&&!line.startsWith("@")):[];
    const names=[...new Set(lines)];
    // 显示名是可选锚点,不是身份要件:窄侧栏布局下账号切换器只渲染
    // 头像与 @handle,显示名永不出现——若把它当必需,这种布局会永远
    // 停在 home_account_unconfirmed,延长等待也修不好。退役系统
    // (x_executor_firefox.py login/ensure)的身份证明从来只是 ACCOUNT
    // 元素存在加 PROFILE_LINK href 精确匹配,不读显示名;撰写层作者
    // 证明是四选一 OR(href/testid/显示名/头像指纹),显示名缺席只少
    // 一条退路,身份不丢。故此处两件套判身份,显示名有则采集、无则
    // null 随 __ymOwnComposer 传递。
    const displayName=names.length===1?names[0]:null;
    // 身份观测:#11 回执只有 home_account_unconfirmed 一个词,三项里
    // 哪项缺席无从分辨。只记布尔实读——不含正文内容、不含凭据;
    // handle 或 href 错位走前面的 wrong_account,不会以这个诊断返回。
    if(!switcher||!profile)return {reason:"home_account_unconfirmed",identity_observation:{
      switcher:Boolean(switcher),profile_link:Boolean(profile),display_name:Boolean(displayName)}};
    if(phase==="identity")return {proofReady:true};
    const candidates=all(document,'[data-testid="SideNav_NewTweet_Button"],nav a[href]')
      .filter(node=>(node instanceof HTMLAnchorElement?node.href===expected.origin+expected.composePath:
        node instanceof HTMLButtonElement&&node.dataset.testid==="SideNav_NewTweet_Button"&&!node.disabled)&&
        node.getAttribute("aria-disabled")!=="true"&&!node.closest('[role="dialog"]'));
    if(candidates.length!==1)return {reason:"native_compose_unconfirmed"};
    const portraits=[...new Set(all(switcher,"img").map(portrait).filter(Boolean))];
    globalThis.__ymOwnComposer={nonce:expected.nonce,account:expected.account,displayName,
      portrait:portraits.length===1?portraits[0]:null};
    candidates[0].click();
    return {opened:true};
  }
  if(phase==="hint"){
    const controls=all(document,'[data-testid="toast"] a[href]');
    const urls=[...new Set([location.href,...controls.map(a=>a.href)]
      .filter(u=>u.startsWith(profileURL+"/status/")&&/^[1-9]\d{14,19}$/.test(u.slice(profileURL.length+8))))];
    return {permalink:urls.length===1?urls[0]:null};
  }
  if(phase==="public"||phase==="published_profile"){
    const direct=phase==="public";
    if(location.href!==(direct?expected.permalink:profileURL))return {reason:"public_target_changed"};
    const intentSecond=Math.floor(Date.parse(expected.intentAt)/1000)*1000;
    if(!Number.isFinite(intentSecond))return {reason:"public_intent_time_unconfirmed"};
    const tweet='article[data-testid="tweet"]';
    const cardSelector='[data-testid="card.wrapper"],[data-testid="cardWrapper"]';
    const moreSelector='[data-testid="tweet-text-show-more-link"]';
    let readbackReason="original_post_not_verified";
    const approvedLinks=[...new Set(expected.body.match(/https?:\/\/[^\s<>"'“”‘’，。；！？、）]+|(?<![\w@./-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}(?::\d+)?(?:\/[^\s<>"'“”‘’，。；！？、）]*)?(?![\w-])/gi)||[])];
    const webUrl=raw=>{
      try{
        if(typeof raw!=="string"||!/^https?:\/\//i.test(raw))return null;
        const url=new URL(raw);
        return !url.username&&!url.password?url:null;
      }catch{return null;}
    };
    function matchingLink(target){
      const found=approvedLinks.filter(literal=>{
        const explicit=/^https?:\/\//i.test(literal);
        const want=webUrl(explicit?literal:target.protocol+"//"+literal);
        return want?.href===target.href;
      });
      return found.length===1?found[0]:null;
    }
    function linkTarget(anchor,allowVisible=false){
      const url=webUrl(anchor.href);
      if(!url||url.hostname!=="t.co")return url;
      const expanded=[...new Set(["data-expanded-url","data-full-url","title"]
        .map(key=>webUrl(anchor.getAttribute(key))?.href).filter(href=>href&&webUrl(href).hostname!=="t.co"))];
      if(expanded.length)return expanded.length===1?webUrl(expanded[0]):null;
      // X can render the full destination as the text of its t.co anchor,
      // with an extra visual line break. Read that single node, never the
      // redirect, and accept it only as an exact approved destination.
      if(!allowVisible||url.protocol!=="https:"||!/^\/[A-Za-z0-9]+$/.test(url.pathname)||url.search||url.hash)
        return null;
      // 同一已验证读取:textContent 含隐藏 span 的完整 URL;末尾
      // aria-hidden 的装饰性省略号不算链接文字。裸域名没有 scheme,
      // 补 https 再进原精确核验——标签必须逐字等于某个放行原文链接,
      // 否则不予承认,绝不靠截断或相似度放行。
      let label=anchor.textContent||"";
      const tail=anchor.lastChild;
      if(tail?.nodeType===Node.ELEMENT_NODE&&tail.getAttribute("aria-hidden")==="true"&&tail.textContent==="\u2026")label=label.slice(0,-1);
      if(label!==label.trim()||/\s/.test(label))return null;
      const target=webUrl(/^https?:\/\//i.test(label)?label:"https://"+label);
      return target&&target.hostname!=="t.co"&&matchingLink(target)?target:null;
    }
    function textFromNodes(copy,anchors){
      const parts=[];
      const used=new Set();
      function walk(node){
        if(node.nodeType===Node.TEXT_NODE){parts.push(node.data);return true;}
        if(node.nodeType===Node.COMMENT_NODE)return true;
        if(node.nodeType!==Node.ELEMENT_NODE)return false;
        if(anchors.has(node)){
          used.add(node);
          parts.push(anchors.get(node));
          return true;
        }
        if(node!==copy){
          if(node.matches('[hidden],[inert]')||getComputedStyle(node).display==="none")return false;
          // BR is an explicit break; WBR is only an optional wrapping point.
          if(node.tagName==="BR"){parts.push("\n");return true;}
          if(node.tagName==="WBR")return true;
          if(!/^(?:SPAN|A|B|STRONG|EM|I|U|S|CODE)$/.test(node.tagName)){
            // Only a wrapper that surrounds one proven link and no other
            // text is transparent; other block boundaries need evidence.
            const children=[...node.childNodes];
            if(node.tagName!=="DIV"||children.filter(child=>child.nodeType===Node.ELEMENT_NODE).length!==1||
              !children.some(child=>anchors.has(child))||
              children.some(child=>child.nodeType===Node.TEXT_NODE&&child.data!==""))return false;
          }
        }
        return [...node.childNodes].every(walk);
      }
      return walk(copy)&&used.size===anchors.size?parts.join(""):null;
    }
    // 语义正文重建与比对:逐字移植已验证旧系统
    // pyaireader/scripts/x_executor_firefox.py 的 permalink_snapshot +
    // rendered_text_matches 和 x_executor_publish.py 的 normalize。
    // X 把截断链接的完整 URL 放进隐藏 span(textContent 取全文),末尾追加
    // aria-hidden 的装饰性省略号(不算正文);schemed 链接展示时被剥掉
    // https?:// 前缀,scheme 是唯一允许缺失的部分;裸域名没有 scheme 可剥,
    // 去省略号后的标签全文必须逐字出现在原文里,否则保守判不符。
    const collapsedText=value=>String(value).split(/\s+/).join("");
    function semanticBodyParts(copy){
      const sections=[];
      const range=document.createRange();
      range.setStart(copy,0);
      let previousLabel="",failed=false;
      for(const link of copy.querySelectorAll("a[href]")){
        let destination=null;
        try{destination=new URL(link.href);}catch{continue;}
        const shortLink=destination.origin==="https://t.co";
        const statusLink=destination.origin==="https://x.com"&&/^\/[a-z0-9_]{1,15}\/status\/[1-9]\d*\/?$/i.test(destination.pathname);
        if(!shortLink&&!statusLink)continue;
        let label=link.textContent;
        const tail=link.lastChild;
        if(tail?.nodeType===Node.ELEMENT_NODE&&tail.getAttribute("aria-hidden")==="true"&&tail.textContent==="\u2026")label=label.slice(0,-1);
        const scheme=/^https?:\/\/(?=\S)/i.exec(label)?.[0];
        if(statusLink&&label!==destination.href){failed=true;break;}
        try{
          range.setEndBefore(link);
          // scheme 边界哨兵:标签自带 scheme(含隐藏全文里的)用精确 scheme
          // 做可选组;裸标签(X 展示剥 scheme 或本就裸域名)用 "bare" 哨兵,
          // 比对时展开为通用可选 scheme 组——typed schemed 链接被 X 剥 scheme
          // 展示与 typed 裸域名,两种渲染都收敛到同一语义,互不冒充。
          sections.push([previousLabel+range.toString(),scheme||(label?"bare":null)]);
          previousLabel=scheme?label.slice(scheme.length):label;
          range.setStartAfter(link);
        }catch{failed=true;break;}
      }
      if(failed)return null;
      range.setEnd(copy,copy.childNodes.length);
      sections.push([previousLabel+range.toString(),null]);
      return sections;
    }
    function semanticBodyMatches(parts,expectedBody){
      if(!parts||!parts.length)return false;
      const escapeRegExp=value=>value.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
      const pattern=parts.map(([part,scheme])=>escapeRegExp(collapsedText(part))+(scheme==="bare"?"(?:https?://)?":scheme?"(?:"+escapeRegExp(scheme)+")?":"")).join("");
      return new RegExp("^"+pattern+"$","s").test(collapsedText(expectedBody));
    }
    function bodyWithLinks(copy,inRow,pick){
      const anchors=new Map();
      const evidence=[];
      const note=(literal,target,source)=>{
        if(!evidence.some(link=>link.approved_text===literal&&link.target===target.href))
          evidence.push({approved_text:literal,target:target.href,source});
      };
      for(const a of pick(copy,'a[href]')){
        if(a.closest(moreSelector))continue;
        const resolved=linkTarget(a,true);
        const approved=resolved&&matchingLink(resolved);
        if(!approved){
          const raw=webUrl(a.href);
          if(raw&&raw.origin!==expected.origin)return null;
          continue;
        }
        if(!a.textContent)return null;
        anchors.set(a,approved);
        note(approved,resolved,"inline_link");
      }
      let body=copy.innerText||"";
      let bodyReadback="rendered_exact";
      if(anchors.size&&body!==expected.body){
        const structured=textFromNodes(copy,anchors);
        if(structured===null)return {unconfirmed:"original_body_layout_unconfirmed"};
        body=structured;
        bodyReadback="semantic_text_nodes";
      }
      const cards=inRow(cardSelector);
      if(cards.length>1)return null;
      let cardTargetVerified=null;
      if(cards.length===1){
        const targets=pick(cards[0],'a[href]').map(anchor=>linkTarget(anchor));
        if(cards[0].matches('a[href]'))targets.push(linkTarget(cards[0]));
        const matched=targets.filter(Boolean).map(target=>({target,approved:matchingLink(target)}));
        if(matched.some(({target,approved})=>!approved&&target.origin!==expected.origin))return null;
        cardTargetVerified=matched.some(item=>item.approved);
        if(!cardTargetVerified&&!evidence.some(link=>link.source==="inline_link"))return null;
        for(const {target,approved} of matched)if(approved)note(approved,target,"link_card");
      }
      // A dot in ordinary copy can be a term rather than a clickable URL.
      // Explicit links and links the page actually renders still need evidence.
      if(approvedLinks.some(literal=>/^https?:\/\//i.test(literal)&&
        !evidence.some(link=>link.approved_text===literal)))return null;
      return {body,evidence,cardCount:cards.length,cardTargetVerified,bodyReadback};
    }
    function matchesPost(pick,scanMarks){
      const columns=pick(document,'[data-testid="primaryColumn"]');
      if(columns.length!==1)return [];
      return pick(columns[0],tweet).flatMap(row=>{
        const inRow=(selector)=>pick(row,selector).filter(node=>node.closest(tweet)===row);
        const mark=(cat)=>{if(scanMarks&&scanMarks.length<12)scanMarks.push({via:cat});};
        const authors=inRow('[data-testid="User-Name"]');
        const author=authors.length===1?authors[0]:null;
        if(!author||!pick(author,'a[href]').some(a=>a.href.toLowerCase()===profileURL)||
           !handles(author).includes(expected.account)){mark("author");return [];}
        const copies=inRow('[data-testid="tweetText"]');
        if(copies.length!==1){mark("text_missing");return [];}
        const clocks=inRow('time[datetime]').flatMap(clock=>{
          const permalink=clock.closest('a[href]')?.href;
          if(!permalink?.startsWith(profileURL+'/status/')||!/^[1-9]\d{14,19}$/.test(permalink.slice(profileURL.length+8))||
             direct&&permalink!==expected.permalink)return [];
          const published=Date.parse(clock.dateTime);
          if(!Number.isFinite(published)||published<intentSecond-(direct?5000:0)||published>Date.now()+5000)return [];
          return [{permalink,published_at:clock.dateTime}];
        });
        if(clocks.length!==1){mark("time");return [];}
        const more=inRow(moreSelector);
        if(!direct){
          const visibleBody=normalized(copies[0].innerText||"");
          // 正文核对同一已验证语义:innerText 精确命中照旧立即采用;
          // 否则按隐藏 span 全文重建(装饰省略号不算正文),全空白剥离比对——
          // 时间线 innerText 里的截断省略号从来不是缺陷,旧系统逐字同法。
          const parts=semanticBodyParts(copies[0]);
          const semanticMatch=semanticBodyMatches(parts,expected.body);
          if(!more.length&&(visibleBody===expected.body||semanticMatch)){
            mark(visibleBody===expected.body?"match_exact":"match_semantic");
            return [{candidate_url:clocks[0].permalink}];
          }
          // A labelled truncation control and a substantial exact prefix
          // identify only a candidate; no media or body receipt is made here.
          const label=more.length===1?text(more[0]):"";
          if(!/^(?:show more|显示更多|顯示更多)$/i.test(label))return [];
          const clipped=copies[0].contains(more[0])&&visibleBody.endsWith(label)?
            visibleBody.slice(0,-label.length):visibleBody;
          const prefix=clipped.trimEnd().replace(/(?:…|\.\.\.)$/,"").trimEnd();
          const hit=[...prefix].length>=40&&prefix.length<expected.body.length&&expected.body.startsWith(prefix);
          mark(hit?"match_clipped":"body");
          return hit?[{candidate_url:clocks[0].permalink}]:[];
        }
        if(more.length){readbackReason="original_body_truncated";return [];}
        const checked=bodyWithLinks(copies[0],inRow,pick);
        if(!checked){readbackReason="original_link_unconfirmed";return [];}
        if(checked.unconfirmed){readbackReason=checked.unconfirmed;return [];}
        if(checked.body!==expected.body){readbackReason="original_body_mismatch";return [];}
        const imgs=inRow('[data-testid="tweetPhoto"] img').filter(img=>!img.closest(cardSelector));
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;
        // 有序多图:按 DOM 顺序逐位采集实读事实(位置/加载/宽高比/媒体 ID)。
        // 这里只采集不裁决;顺序证明由 worker 用提交前已证明的 ID 链对照。
        const orderedCount=Number.isSafeInteger(expected.orderedCount)?expected.orderedCount:null;
        const mediaItems=orderedCount?imgs.map((node,i)=>({position:i+1,
          loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
          width:node.naturalWidth||null,height:node.naturalHeight||null,
          aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
          media_id:mediaIdOf(node)})):null;
      // 配图核验按原稿已审媒体数(由办理时包里的 media 决定,reconcile 也照旧),
      // 有图稿必须一图且完整加载,纯文字稿必须零图。
      const expectsImage=expected.expectsImage===true;
        return [{account:expected.account,body:checked.body,...clocks[0],link_evidence:checked.evidence,
        body_readback:checked.bodyReadback,
        link_card_count:checked.cardCount,link_card_target_verified:checked.cardTargetVerified,
        image_count:imgs.length,image_loaded:Boolean(image),
        image_width:image?.naturalWidth||null,image_height:image?.naturalHeight||null,
        // 配图核验按原稿已审媒体数:有图稿必须一图且完整加载,纯文字稿必须零图;
        // 不把平台公开图的 SHA/像素设为条件。
        media_verified:orderedCount!=null?
          (imgs.length===orderedCount&&mediaItems.every(item=>item.loaded)):
          expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0,
        ...(mediaItems?{media_items:mediaItems}:{})}];
      });
    }
    if(!direct){
      if(dialogs().length)return {reason:"profile_read_unconfirmed"};
      // 行级诊断:逐行标记作者/时间/折叠/正文核对的失败点随回执上交,
      // 「主页候选何处失败」可分辨,不再只有一个 not_verified。
      const scan=[];
      const urls=[...new Set(matchesPost(all,scan).map(post=>post.candidate_url))];
      if(urls.length>1)return {reason:"profile_post_ambiguous",scan};
      return urls.length===1?{candidate_url:urls[0],scan}:{reason:"profile_post_not_verified",scan};
    }
    const normal=matchesPost(all);
    if(normal.length===1&&normal[0].media_verified)return normal[0];
    const shown=dialogs();
    const leaves=shown.filter(root=>!shown.some(other=>other!==root&&root.contains(other)));
    const prompt=leaves.length===1?leaves[0]:null;
    if(!prompt||!shown.every(root=>root===prompt||root.contains(prompt)))return {reason:readbackReason};
    const hasLine=(value,pattern)=>value.split(/\n+/).some(line=>pattern.test(line.trim()));
    const heading=/^(?:尝试推广这个帖子|Try promoting this post)[!！.]?$/i;
    const later=/^(?:以后再说|Not now|Maybe later)$/i;
    const promote=/^(?:立即推广知名度|Promote(?: this post| now)?|Boost (?:visibility|awareness)(?: now)?)$/i;
    const labels=all(prompt,'button,[role="button"],a[href]').map(node=>node.getAttribute('aria-label')?.trim()||text(node));
    if(!hasLine(text(prompt),heading)||labels.filter(label=>later.test(label)).length!==1||
       labels.filter(label=>promote.test(label)).length!==1)return {reason:"public_dialog_unconfirmed"};
    // This notice hides the laid-out permalink article from accessibility, not from the document.
    const behindNotice=(root,selector)=>[...root.querySelectorAll(selector)].filter(el=>rendered(el)&&!shown.some(dialog=>dialog.contains(el)));
    const behind=matchesPost(behindNotice);
    return behind.length===1&&behind[0].media_verified?{...behind[0],readback_context:"promotion_notice"}:{reason:readbackReason};
  }
  if(path!==expected.composePath)return {reason:"wrong_composer"};
  const proof=globalThis.__ymOwnComposer;
  const readPrepared=(phase==="observe_prepared"||phase==="rebind_prepared")&&expected.reuse===true;
  const adopting=phase==="bind_composer_document";
  if(adopting&&(location.href!==expected.origin+expected.composePath||proof))return {reason:"composer_handoff_unconfirmed"};
  if(phase!=="diagnose"&&!readPrepared&&!adopting&&(proof?.nonce!==expected.nonce||proof.account!==expected.account))return {reason:"composer_document_changed",
    diagnostics:{phase,location_href:location.href,expected_compose_path:expected.composePath,
      proof_present:Boolean(proof),nonce_matches:proof?.nonce===expected.nonce,
      account_matches:proof?.account===expected.account,editor_bound:Boolean(proof?.editor),
      dialog_count:dialogs().length,body_ready:document.readyState}};
  const accounts=handles(one(document,resolutions));
  if(accounts.some(a=>a!==expected.account))return {reason:"wrong_account"};
  const candidates=[...document.querySelectorAll('[data-testid="tweetTextarea_0"]')];
  const dialogList=dialogs();
  const interactive='[hidden],[aria-hidden="true"],[inert],[aria-disabled="true"]';
  // On the exact dedicated route, bind the unique writable field and the
  // author/submit controls in its own main region. Back and drafts are optional
  // navigation controls, not ownership of this composer.
  const pageRegion='main,[role="main"]';
  const pageSubmit='button[data-testid="tweetButton"],button[data-testid="tweetButtonInline"]';
  const writable=node=>visible(node)&&node.getAttribute("role")==="textbox"&&node.isContentEditable&&
    !node.closest(interactive+', [aria-readonly="true"]');
  const reachable=node=>{
    if(!node)return false;
    const r=node.getBoundingClientRect(), l=Math.max(0,r.left), t=Math.max(0,r.top),
      rr=Math.min(innerWidth,r.right), bb=Math.min(innerHeight,r.bottom);
    if(rr<=l||bb<=t)return false;
    const hit=document.elementFromPoint((l+rr)/2,(t+bb)/2);
    return Boolean(hit&&(hit===node||node.contains(hit)));
  };
  let pageRoot=null,pageEvidence=null;
  if(!dialogList.length&&location.href===expected.origin+expected.composePath&&
     (adopting||proof?.account===expected.account&&(proof.nonce===expected.nonce||readPrepared))){
    const fields=candidates.filter(node=>writable(node)&&!node.closest(dialogSelector));
    const field=fields.length===1?fields[0]:null;
    const main=field?.closest(pageRegion);
    const activeScope=selector=>main?all(main,selector).filter(el=>
      el.closest(pageRegion)===main&&!el.closest(dialogSelector)&&!el.closest(interactive)):[];
    const authors=activeScope('[data-testid^="UserAvatar-Container-"]');
    const author=authors.length===1&&authors[0].getAttribute("data-testid")==="UserAvatar-Container-"+expected.account.slice(1);
    const controls=activeScope(pageSubmit);
    const bound=proof?.pageRoot===main&&field&&proof.editor===field;
    const accessible=Boolean(bound||reachable(field));
    pageEvidence={writable_fields:fields.length,own_region:Boolean(main&&visible(main)),
      author_count:authors.length,author_matched:author,submit_count:controls.length,
      back_count:activeScope('button[data-testid="app-bar-back"]').length,
      drafts_count:activeScope('button[data-testid="unsentButton"]').length,editor_reachable:accessible};
    if(pageEvidence.own_region&&author&&controls.length===1&&accessible&&(!readPrepared||bound))
      pageRoot=main;
  }
  const checks=candidates.map(node=>{
    const dialog=node.closest(dialogSelector);
    const root=dialog||(node.closest(pageRegion)===pageRoot?pageRoot:null);
    const blocked=node.closest(interactive+', [aria-readonly="true"]');
    const reason=blocked?"hidden_inert_disabled_or_readonly":!node.isContentEditable?"not_writable":
      !visible(node)?"not_visible":!root?"no_owning_composer":!visible(root)?"owning_composer_not_visible":null;
    return {node,root,reason,role:node.getAttribute("role")==="textbox"?"textbox":null};
  });
  const editors=checks.filter(item=>!item.reason);
  const topology=dialogList.slice(0,8).map(d=>{
    const areas=[...d.querySelectorAll('[data-testid="tweetTextarea_0"]')];
    return {role:d.getAttribute("role"),nested_child:Boolean(d.querySelector('[role="dialog"],[role="alertdialog"]')),
      inside_ancestor_dialog:Boolean(d.parentElement?.closest('[role="dialog"],[role="alertdialog"]')),
      contains_textarea:areas.length,aria_hidden_ancestor:Boolean(d.closest('[aria-hidden="true"]')),
      child_count:d.children.length,descendant_count:d.querySelectorAll("*").length};
  });
  // 挂载签名:只含结构性事实(个数/包含/隐藏/后代规模),不含像素和动画
  // 态——相邻两次读取签名不变而编辑器仍缺位,就是「挂载已稳定但没有
  // 编辑器」的可定论证据,不必傻等满窗。
  const mountSignature=JSON.stringify([candidates.length,dialogList.length,
    topology.map(t=>[t.role,t.nested_child,t.contains_textarea,t.aria_hidden_ancestor,t.descendant_count])]);
  // 资源加载旁证:最近完成的脚本条目(名称尾段+耗时)。挂载所需懒块从未
  // 完成时这里看不到它——不能区分「还在加载」与「加载失败」,但结合拓扑
  // 停滞本身就是证据。
  let recentScripts=null;
  try{
    recentScripts=performance.getEntriesByType("resource")
      .filter(e=>typeof e.name==="string"&&e.name.includes(".js"))
      .slice(-6).map(e=>({name:e.name.split("/").pop().slice(0,64),ms:Math.round(e.duration)}));
  }catch{}
  const diagnostics={candidate_count:candidates.length,writable_count:editors.length,
    candidates:checks.slice(0,12).map(({node,reason,role})=>({reason,role,
      aria_hidden_ancestor:Boolean(node.closest('[aria-hidden="true"]')),
      in_dialog:Boolean(node.closest(dialogSelector))})),
    dialog_count:dialogList.length,dialog_topology:topology,mount_signature:mountSignature,
    location_href:location.href,composer_surface:pageRoot?"full_page":editors.length?"dialog":null,
    recent_scripts:recentScripts,
    ...(pageEvidence?{full_page_evidence:pageEvidence}:{}),
    same_document_binding:proof?.account===expected.account};
  if(phase==="diagnose"&&!editors.length)return {reason:"composer_unconfirmed",diagnostics};
  if(editors.length>1)return {reason:"composer_ambiguous",diagnostics};
  const owned=editors[0];
  if(!owned)return {reason:"composer_unconfirmed",diagnostics};
  const {node:editor,root}=owned;
  const fullPage=root===pageRoot;
  if(proof?.pageRoot&&proof.pageRoot!==root||
     proof?.handoffEditor&&(proof.handoffEditor!==editor||proof.handoffRoot!==root))
    return {reason:"editor_changed_after_text_input",diagnostics};
  // Use controls in the editor's own surface, ignoring nested dialog controls.
  const owns=node=>fullPage?
    node.closest(pageRegion)===root&&!node.closest(dialogSelector):
    node.closest(dialogSelector)===root;
  const controls=selector=>all(root,selector).filter(owns);
  const singleControl=selector=>{const matches=controls(selector);return matches.length===1?matches[0]:null;};
  const submitSelector=fullPage?pageSubmit:'button[data-testid="tweetButton"]';
  const draftContaminated=()=>controls('[data-testid="attachments"],[data-testid="tweetPhoto"],img[src^="blob:"]').length>0||
    [...root.querySelectorAll('input[type="file"]')].some(node=>owns(node)&&node.files?.length);
  const avatars=controls('[data-testid="Tweet-User-Avatar"],[data-testid="tweetAvatar"],[data-testid^="UserAvatar-Container-"],[role="img"][aria-label],a[href],img[alt]');
  const authorProven=avatars.some(node=>
    node instanceof HTMLAnchorElement&&node.href.toLowerCase()===profileURL||
    node.getAttribute("data-testid")==="UserAvatar-Container-"+expected.account.slice(1)||
    proof?.displayName&&[node.getAttribute("alt"),node.getAttribute("aria-label")].some(value=>value?.trim()===proof.displayName)||
    node instanceof HTMLImageElement&&proof?.portrait&&portrait(node)===proof.portrait);
  const draft=one(editor,'[data-contents="true"]');
  const readDraftText=()=>{
    if(!draft)return null;
    const blocks=all(draft,'[data-block="true"]');
    if(!blocks.length||blocks.some(block=>block.parentElement.closest('[data-block="true"]')))return null;
    const blockSet=new Set(blocks);
    const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      const parent=node.parentElement;
      if(parent&&visible(parent)&&normalized(node.data).trim()&&!blockSet.has(parent.closest('[data-block="true"]')))return null;
    }
    // Enter in Draft.js creates a block; its placeholder BR or zero-width
    // leaf is not text. Joining all blocks keeps trailing and consecutive
    // empty paragraphs instead of losing them to rendered innerText.
    const parts=blocks.map(block=>(block.textContent||"").replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,""));
    if(blocks.some((block,i)=>block.querySelector('br')&&(parts[i]!==""||block.querySelectorAll('br').length!==1)))return null;
    return parts.join("\n");
  };
  const value=readDraftText();
  if(phase==="diagnose")return {reason:authorProven?"composer_observed":"composer_author_unconfirmed",diagnostics:{
    ...diagnostics,author_matched:Boolean(authorProven),empty:value===null?null:value==="",
    owning_dialog_visible:!fullPage&&Boolean(visible(root)),draft_markup:Boolean(draft)
  }};
  if(adopting){
    const nativeAvatars=controls('[data-testid^="UserAvatar-Container-"]');
    const matchingAvatar='UserAvatar-Container-'+expected.account.slice(1);
    const linkedAuthor=avatars.some(node=>node instanceof HTMLAnchorElement&&node.href.toLowerCase()===profileURL&&
      (node.closest('[data-testid="Tweet-User-Avatar"],[data-testid="tweetAvatar"]')||
       node.querySelector('[data-testid="Tweet-User-Avatar"],[data-testid="tweetAvatar"]')));
    if(nativeAvatars.some(node=>node.dataset.testid!==matchingAvatar))return {reason:"wrong_account",diagnostics};
    if(nativeAvatars.length>1||(!nativeAvatars.length&&!linkedAuthor))
      return {reason:"composer_author_unconfirmed",diagnostics};
    if(dialogList.some(dialog=>dialog!==root&&!dialog.contains(root))||
       !singleControl(submitSelector))return {reason:"composer_unconfirmed",diagnostics};
    if(value===null)return {reason:"draft_blocks_unconfirmed",diagnostics};
    if(value!==""||draftContaminated())
      return {reason:"draft_already_populated",diagnostics};
    globalThis.__ymOwnComposer={nonce:expected.nonce,account:expected.account,handoffEditor:editor,handoffRoot:root};
    return {editor:true,rebound:true,diagnostics};
  }
  if(!authorProven)return {reason:"composer_author_unconfirmed",diagnostics};
  if(value===null)return {reason:"draft_blocks_unconfirmed",diagnostics};
  if(phase==="read_text"||phase==="restore_empty_focus"){
    if(proof.editor!==editor)return {reason:"editor_changed_after_text_input"};
    const focused=()=>{
      const selection=document.getSelection();
      return document.activeElement===editor&&Boolean(selection?.isCollapsed&&editor.contains(selection.anchorNode));
    };
    if(phase==="restore_empty_focus"&&!focused()){
      if(value!==""||proof.restoredInitialFocus||controls('[data-testid="attachments"]').length)
        return {editor:true,focused:false,text:value};
      const leaf=draft.querySelector('[data-text="true"]')||draft.querySelector('[data-block="true"]');
      const selected=document.getSelection();
      if(!leaf||!selected)return {editor:true,focused:false,text:value};
      proof.restoredInitialFocus=true;
      editor.focus({preventScroll:true});
      const range=document.createRange();range.selectNodeContents(leaf);range.collapse(true);
      selected.removeAllRanges();selected.addRange(range);
    }
    return {editor:true,focused:focused(),text:value};
  }
  const account=expected.account;
  const attachments=controls('[data-testid="attachments"]');
  const leaves=draft&&all(draft,'[data-text="true"]').filter(node=>node.closest('[contenteditable="true"]')===editor);
  let strayText=false;
  if(value!==""&&draft){
    const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      const parent=node.parentElement;
      if(parent&&visible(parent)&&normalized(node.data).trim()&&!parent.closest('[data-text="true"]')){
        strayText=true;
        break;
      }
    }
  }
  const textMatches=value===expected.body&&Boolean(leaves?.length)&&!strayText;
  const uploadError=all(document,'[role="alert"],[data-testid="toast"],[data-testid="error-detail"]').some(node=>
    /(?:failed to upload|upload failed|could not upload|media failed|上传.{0,10}失败|无法上传)/i.test(text(node)));
  const images=attachments.length===1?all(attachments[0],'[data-testid="tweetPhoto"] img,img[src^="blob:"]').filter(owns): [];
  const image=images.length===1&&images[0].complete&&images[0].naturalWidth>0&&images[0].naturalHeight>0?images[0]:null;
  // 有序多图预览事实采集:只有本单是 v2 形状(expected.orderedSha)才发生。
  // 节点身份用 DOM expando 键——同一节点跨注入保留,React 换节点即换键,
  // 链断由决策模块裁决,这里不猜测修复。blob 内容按 SHA-256 读字节,
  // 是源字节证据;散列缓存键控在节点+当前 blob 源上——同一节点换源必然
  // 重新取证,旧源的字节证据绝不贴到新内容(同节点互换 blob 的反例)。
  const collectOrderedTiles=async()=>{
    if(!expected.orderedSha)return null;
    // 逐位置采集是异步的:blob 字节读取期间平台可能换源甚至换节点。
    // 参照必须在循环开始前逐位冻结——键、来源、加载态与节点对象本身。
    // 边遍历边读会让「采集起点」随漂移滑动:等读到第二个位置时看到的
    // 已经是替换后的新源,复核对比的基线就不复存在(异步换图反例一)。
    const refs=images.map(node=>{
      if(typeof node.__ymKey!=="string")node.__ymKey=crypto.randomUUID();
      return {node,key:node.__ymKey,src:node.currentSrc||node.src||""};
    });
    const out=[];
    for(const ref of refs){
      const node=ref.node;
      const key=ref.key;
      const src=ref.src;
      const tile={key,src,loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
        aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
        src_kind:null,media_id:null,sha:null};
      if(src.startsWith("blob:")){
        tile.src_kind="blob";
        try{
          // 取证键控在当前 blob 源上,不是节点上:同一节点换源(平台重排
          // 预览、异步管线替换)必须重新读取,旧源的字节证据绝不能贴到
          // 新内容上。blob 凭据内容不可变,同源缓存才是安全的;读取失败
          // 如实空证,不沿用任何旧散列。
          if(node.__ymShaSrc!==src){
            node.__ymSha=null;node.__ymShaSrc=src;
            const bytes=new Uint8Array(await(await fetch(src)).arrayBuffer());
            node.__ymSha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
              .map(b=>b.toString(16).padStart(2,"0")).join("");
          }
          tile.sha=node.__ymSha;
        }catch{tile.sha=null;}
      }else{
        const mid=mediaIdOf(node);
        if(mid){tile.src_kind="pbs";tile.media_id=mid;}
      }
      out.push(tile);
    }
    // 批次一致性复核:返回前重新读每个节点的键与当前来源,并确认节点
    // 仍是页面上渲染中的那一批。任何一处漂移都说明这批观察跨越了平台
    // 的异步替换,不是同一瞬间的快照——整批作废返回 null,半个字节也不
    // 交给证据链:把混着新旧来源的局部事实喂给决策模块,会让不存在的
    // 「升级前最后一刻」凭空成立(异步换图反例一)。重试轮会拿到稳定后的
    // 真实状态,正常上传的连续批次不受影响。
    const currentSet=images.length===refs.length&&images.every((n,i)=>n===refs[i].node);
    const coherent=currentSet&&out.every((tile,i)=>{
      const ref=refs[i];
      const node=ref.node;
      return node.__ymKey===tile.key&&(node.currentSrc||node.src||"")===tile.src;
    });
    if(!coherent)return null;
    return out;
  };
  const imageShape=Boolean(image&&expected.media?.width>0&&expected.media?.height>0&&
    Math.abs((image.naturalWidth/image.naturalHeight)/(expected.media.width/expected.media.height)-1)<=0.02);
  const previewSrc=image?.currentSrc||image?.src||null;
  const button=singleControl(submitSelector);
  if(readPrepared){
    const removers=controls('button[data-testid="removeMedia"],[role="button"][data-testid="removeMedia"],button[aria-label]')
      .filter(node=>node.dataset.testid==="removeMedia"||
        (attachments[0]?.contains(node)&&/^(remove( (media|image|photo))?|移除(图片|媒体|照片)?|删除(图片|媒体|照片)|移除(圖片|媒體)|刪除(圖片|媒體))$/i.test(node.getAttribute("aria-label")||"")));
    const remove=removers.length===1&&!removers[0].disabled&&removers[0].getAttribute("aria-disabled")!=="true"?removers[0]:null;
    const diag={...diagnostics,author_matched:Boolean(authorProven),text_matches:textMatches,
      attachment_count:attachments.length,image_count:images.length,displayed_width:image?.naturalWidth||null,
      displayed_height:image?.naturalHeight||null,image_loaded:Boolean(image),image_shape:imageShape,upload_error:uploadError,
      remove_control_count:removers.length,remove_control_available:Boolean(remove)};
    if(!textMatches||!imageShape||uploadError||!previewSrc)return {reason:"prepared_tab_changed",diagnostics:diag};
    if(!remove)return {reason:"attachment_remove_control_unconfirmed",diagnostics:diag};
    if(phase==="observe_prepared")return {reason:"prepared_image_observed",diagnostics:diag,previewSrc};
    if(previewSrc!==expected.previewSrc||proof?.rebindStarted)return {reason:"prepared_tab_changed",diagnostics:diag};
    globalThis.__ymOwnComposer={...proof,account,nonce:expected.nonce,editor,imageSent:false,reused:true,rebindStarted:true,
      ...(fullPage?{pageRoot:root}:{})};
    remove.click();
    return {removedRequested:true};
  }
  if(phase==="prepare_text"){
    if(value!==""||(fullPage?draftContaminated():attachments.length))return {reason:"draft_already_populated"};
    const leaf=draft?.querySelector('[data-text="true"]')||draft?.querySelector('[data-block="true"]');
    if(!leaf||proof.editor)return {reason:"draft_input_handler_unconfirmed"};
    editor.focus({preventScroll:true});
    const range=document.createRange();range.selectNodeContents(leaf);range.collapse(true);
    const selected=document.getSelection();selected.removeAllRanges();selected.addRange(range);
    if(document.activeElement!==editor||!selected.isCollapsed||!editor.contains(selected.anchorNode))
      return {reason:"text_focus_unconfirmed"};
    proof.editor=editor;
    if(fullPage)proof.pageRoot=root;
    // 输入本身由服务工作者逐字进行:每一字是真实键盘事件
    // (Input.dispatchKeyEvent / Input.insertText,与旧系统 Playwright
    // keyboard.type 同一管线),每字之间由页外校验净增长。
    return {focused:true,composerSurface:fullPage?"full_page":"dialog"};
  }
  if(proof.editor&&proof.editor!==editor)return {reason:"editor_changed_after_text_input"};
  if(phase==="upload"){
    if(proof.editor!==editor||!textMatches)return {reason:"text_changed_before_upload"};
    // 有序多图:一次有序绑定动作。全部审定原图按位置顺序装进同一个
    // DataTransfer,一次赋给 file input——这与旧系统 file input 一次多选
    // 是同一个平台动作;逐位复读 input.files 核对 SHA/尺寸/位置,任何
    // 一位不符即未绑定,绝不派发 change。
    if(Array.isArray(expected.orderedMedia)){
      if(proof.orderedSent||attachments.length||uploadError)return {reason:"image_target_already_used"};
      const fields2=[...root.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')].filter(owns);
      if(fields2.length!==1||fields2[0].disabled||fields2[0].files.length)return {reason:"image_field_unconfirmed"};
      const field=fields2[0];
      const transfer=new DataTransfer();
      const extOf=mime=>({"image/png":"png","image/jpeg":"jpg","image/webp":"webp"})[mime];
      for(const item of expected.orderedMedia){
        if(typeof item.base64!=="string"||!extOf(item.mime))return {reason:"ordered_media_payload_unconfirmed"};
        transfer.items.add(new File([Uint8Array.from(atob(item.base64),c=>c.charCodeAt(0))],
          item.sha+"."+extOf(item.mime),{type:item.mime}));
      }
      field.files=transfer.files;
      const assigned=field.files;
      if(assigned.length!==expected.orderedMedia.length)return {reason:"original_files_not_bound"};
      const boundFiles=[];
      for(let i=0;i<expected.orderedMedia.length;i++){
        const file=assigned[i],want=expected.orderedMedia[i];
        if(!file||file.size!==want.bytes_len||file.type!==want.mime)return {reason:"original_files_not_bound"};
        const hex=[...new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()))]
          .map(b=>b.toString(16).padStart(2,"0")).join("");
        if(hex!==want.sha)return {reason:"original_files_not_bound"};
        boundFiles.push({position:i+1,sha256:hex});
      }
      if(!field.isConnected||field.files!==assigned||!editor.isConnected||
        readDraftText()!==expected.body||controls('[data-testid="attachments"]').length)
        return {reason:"original_file_or_editor_changed"};
      proof.orderedSent=true;
      proof.orderedBoundSha=boundFiles.map(f=>f.sha256);
      field.dispatchEvent(new Event("change",{bubbles:true}));
      return {imageSent:true,bound_files:boundFiles};
    }
    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};
    const fields=[...root.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')].filter(owns);
    if(fields.length!==1||fields[0].disabled||fields[0].files.length)return {reason:"image_field_unconfirmed"};
    const bytes=Uint8Array.from(atob(expected.media.base64),c=>c.charCodeAt(0));
    const ext={ "image/png":"png","image/jpeg":"jpg","image/webp":"webp" }[expected.media.mime];
    const transfer=new DataTransfer();
    const field=fields[0];
    transfer.items.add(new File([bytes],expected.media.sha+"."+ext,{type:expected.media.mime}));
    field.files=transfer.files;
    const assigned=field.files;
    const file=assigned.length===1?assigned[0]:null;
    if(!file||file.size!==bytes.length||file.type!==expected.media.mime)return {reason:"original_file_not_bound"};
    const fingerprint=[...new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()))]
      .map(b=>b.toString(16).padStart(2,"0")).join("");
    if(fingerprint!==expected.media.sha||!field.isConnected||field.files!==assigned||!editor.isConnected||
      readDraftText()!==expected.body||controls('[data-testid="attachments"]').length)
      return {reason:"original_file_or_editor_changed"};
    proof.imageSent=true;
    proof.uploadedSha=fingerprint;
    field.dispatchEvent(new Event("change",{bubbles:true}));
    return {imageSent:true};
  }
  const orderedTiles=expected.orderedSha?await collectOrderedTiles():null;
  const orderedOk=expected.orderedSha?Boolean(proof?.orderedSent&&
     orderedTiles&&orderedTiles.length===expected.orderedSha.length&&
     orderedTiles.every(tile=>tile.loaded&&(tile.src_kind==="blob"||tile.src_kind==="pbs"))):null;
  const ready=proof?.editor===editor&&textMatches&&!uploadError&&
     Boolean(expected.orderedSha?orderedOk:
       expected.media?proof.imageSent&&proof.uploadedSha===expected.media.sha&&imageShape:attachments.length===0&&(!fullPage||!draftContaminated()))&&button&&
     !button.disabled&&button.getAttribute("aria-disabled")!=="true"&&(!fullPage||reachable(button));
  if(phase==="act"){
    // 有图稿核对预览未在提交意图后改变;纯文字稿没有预览可核,以 ready 的
    // 零附件与正文一致为准。有序多图按位置对比提交意图那一刻的快照——
    // 节点键与渲染源逐位一致(blob 内容不可变,键不变即字节不变;pbs 源
    // 携带稳定媒体 ID),任何位置换节点、重排或换源都视为已变,不点击。
    if(Array.isArray(expected.orderedSnapshot)){
      const nowTiles=orderedTiles||[];
      const same=nowTiles.length===expected.orderedSnapshot.length&&
        expected.orderedSnapshot.every((snap,i)=>nowTiles[i]&&nowTiles[i].key===snap.key&&nowTiles[i].src===snap.src);
      if(!ready||!same)return {reason:"composer_changed_after_intent"};
      button.click();
      return {clicked:true};
    }
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))
      return {reason:"composer_changed_after_intent"};
    button.click();
    return {clicked:true};
  }
  return {account,accountBinding:proof?.reused?"retained_owned_prepared_tab":"same_document_home_to_composer",
    body:value,ready:Boolean(ready),editor:true,
    textMatches:proof.editor===editor&&textMatches,unexpectedTextNodes:strayText,
    imageReady:imageShape,attachmentCount:attachments.length,uploadError,
    uploadedSha:proof?.uploadedSha||null,imageWidth:image?.naturalWidth||null,imageHeight:image?.naturalHeight||null,
    previewSrc:image?.currentSrc||image?.src||null,
    ...(orderedTiles?{orderedTiles,orderedReady:orderedOk}:{})};
  }catch(error){
    return {reason:"page_script_exception",exception:{
      phase,name:String(error?.name||"Error").slice(0,80),message:String(error?.message||error).slice(0,220)
    }};
  }
}

const bytesOf=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
const sha256=async bytes=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
  .map(b=>b.toString(16).padStart(2,"0")).join("");
// 有序多图取件:按冻结包 images[] 的顺序逐张取原件、核 SHA 与类型、
// 读固有尺寸。任何一张不符即整单拒绝,绝不只取第一张或跳过。
async function sourceMediaList(send,pack){
  if(!Array.isArray(pack.images)||pack.images.length<2)return null;
  const list=[];
  for(const img of pack.images){
    if(!Number.isSafeInteger(img.position)||img.position!==list.length+1||typeof img.href!=="string")
      throw Error("有序审定图位置或取件路径不符");
    const original=await send({action:"media",path:img.href});
    const bytes=bytesOf(original.base64);
    const sha=await sha256(bytes);
    if(sha!==img.id||original.mime!==img.mime)throw Error("有序审定原图指纹或类型不符");
    const bmp=await createImageBitmap(new Blob([bytes],{type:original.mime}),{imageOrientation:"from-image"});
    try{list.push({position:img.position,sha,mime:original.mime,base64:original.base64,
      bytes_len:bytes.length,width:bmp.width,height:bmp.height});}
    finally{bmp.close();}
  }
  return list;
}
async function sourceMedia(send,pack){
  if(!pack.media?.id)return null;
  const original=await send({action:"media",path:pack.media.href});
  const bytes=bytesOf(original.base64);
  const sha=await sha256(bytes);
  if(sha!==pack.media.id||original.mime!==pack.media.mime)throw Error("审定原图指纹或类型不符");
  const image=await createImageBitmap(new Blob([bytes],{type:original.mime}),{imageOrientation:"from-image"});
  try{return {sha,base64:original.base64,mime:original.mime,width:image.width,height:image.height};}
  finally{image.close();}
}

// pickWindow locates the execution context. The workbench window is preferred
// so the operator sees business tabs beside it; an autonomous (page-closed) run
// falls back to the last focused normal window. Only create a window when a fresh tab is actually needed.
async function pickWindow(workbench){
  if(workbench){
    try{
      const own=await chrome.tabs.get(workbench.id);
      if(!own.incognito)return own.windowId;
    }catch{}
  }
  try{
    const last=await chrome.windows.getLastFocused({windowTypes:["normal"]});
    if(last&&!last.incognito)return last.id;
  }catch{}
  return null;
}

// ─── 真实键盘输入(移植自 pyaireader x_interaction.py::_human_type 的行为,
// 管线改用 Playwright 在 Chrome 上的同一条:CDP Input.dispatchKeyEvent
// 送 ASCII 键,Input.insertText 送非 ASCII 字符)────────────────────────
// 旧系统从未用过 DOM execCommand;0.2.0 的 insertText 捷径在 Draft.js 里
// 造成前缀反复重插(实测 18 字正文叠写成数千字),已废弃。
const ASCII_KEYS=(()=>{
  const keys={};
  const put=(ch,key,code,keyCode,shift)=>keys[ch]={key,code,windowsVirtualKeyCode:keyCode,nativeVirtualKeyCode:keyCode,shift:shift?8:0};
  for(const ch of "abcdefghijklmnopqrstuvwxyz")put(ch,ch,"Key"+ch.toUpperCase(),ch.toUpperCase().charCodeAt(0),false);
  for(const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZ")put(ch,ch,"Key"+ch,ch.charCodeAt(0),true);
  const digits="0123456789";
  const shifted=")!@#$%^&*(";
  for(let i=0;i<10;i++){
    put(digits[i],digits[i],"Digit"+digits[i],48+i,false);
    put(shifted[i],shifted[i],"Digit"+digits[i],48+i,true);
  }
  put(" "," ","Space",32,false);
  const basePunct={"-":["Minus",189],"=":["Equal",187],",":["Comma",188],".":["Period",190],"/":["Slash",191],
    ";":["Semicolon",186],"'":["Quote",222],"\\":["Backslash",220],"[":["BracketLeft",219],"]":["BracketRight",221],"`":["Backquote",192]};
  const shiftPunct={"_":"-", "+":"=", "<":",", ">":".", "?":"/", ":":";", '"':"'", "|":"\\", "{":"[", "}":"]", "~":"`"};
  for(const [ch,[code,vk]] of Object.entries(basePunct))put(ch,ch,code,vk,false);
  for(const [ch,base] of Object.entries(shiftPunct)){const [code,vk]=basePunct[base];put(ch,ch,code,vk,true);}
  return keys;
})();
const SPECIAL_KEYS={
  "Backspace":{key:"Backspace",code:"Backspace",windowsVirtualKeyCode:8,nativeVirtualKeyCode:8},
  "Enter":{key:"Enter",code:"Enter",windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,text:"\r"},
};

async function debuggerCommand(tabId,method,params){
  return await chrome.debugger.sendCommand({tabId},method,params);
}
// One character or key as a real input event, mirroring Playwright's
// keyboard.type semantics: ASCII goes down as keydown+keyup with text,
// everything else uses Input.insertText (Playwright's own CJK path).
async function dispatchCharacter(tabId,char){
  if(char==="\n"||char==="\r"){
    const k=SPECIAL_KEYS.Enter;
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyDown",key:k.key,code:k.code,
      windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,text:k.text,modifiers:0});
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:k.key,code:k.code,
      windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
    return;
  }
  const spec=ASCII_KEYS[char];
  if(spec){
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyDown",key:spec.key,code:spec.code,
      windowsVirtualKeyCode:spec.windowsVirtualKeyCode,nativeVirtualKeyCode:spec.nativeVirtualKeyCode,
      text:char,modifiers:spec.shift});
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:spec.key,code:spec.code,
      windowsVirtualKeyCode:spec.windowsVirtualKeyCode,nativeVirtualKeyCode:spec.nativeVirtualKeyCode,
      modifiers:spec.shift});
    return;
  }
  await debuggerCommand(tabId,"Input.insertText",{text:char});
}
async function dispatchBackspace(tabId){
  const k=SPECIAL_KEYS.Backspace;
  await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"rawKeyDown",key:k.key,code:k.code,
    windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
  await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:k.key,code:k.code,
    windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
}

// Read the composer editor state in-page. This is the sole source of truth
// for the per-character net-growth verification.
async function composerRead(tabId,documentId,identity,phase="read_text"){
  const target=documentId?{tabId,documentIds:[documentId]}:{tabId};
  const [entry]=await chrome.scripting.executeScript({target,func:inspect,args:[phase,identity]});
  return entry?.result||{editor:false};
}

const typePause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Wait for the editor to reach exactly `want` (up to ~900ms). Corruption —
// text that is neither a prefix of want nor a superstring — is reported
// immediately instead of being waited out.
async function expectComposerText(tabId,want,documentId,identity){
  for(let i=0;i<12;i++){
    const s=await composerRead(tabId,documentId,identity);
    if(s.stop)return {stop:s.stop};
    if(!s.editor)return {ok:false,reason:s.reason||"editor_lost",got:s.text??null};
    if(s.text===want)return s.focused?{ok:true}:{ok:false,reason:"editor_focus_lost",got:s.text};
    if(!(s.text.startsWith(want)||want.startsWith(s.text)))return {ok:false,reason:"composer_text_corrupted",got:s.text.slice(0,400),length:s.text.length};
    await typePause(75);
  }
  const s=await composerRead(tabId,documentId,identity);
  if(s.stop)return {stop:s.stop};
  return {ok:false,reason:"text_not_landing",got:s.text,want};
}

// Plain accurate typing: each character is a real key event (ASCII keys via
// CDP keydown/keyup with proper key codes, non-ASCII via CDP insertText —
// the same transport split Selenium and Playwright use). No cadence
// imitation: the loop advances strictly on the editor's actual state —
// every write is verified by reading the editor back, and the next character
// is sent only after the editor has confirmed the exact net growth of the
// previous one. Any mismatch stops the loop before the draft can grow
// wrong — there is no path that continues typing into a corrupted draft.
// No simulated mistakes, delays or other disguised behavior: the input is
// the approved text, typed accurately, nothing else.
// stopCheck() returns a recorded access stop, if any; input halts on it.
async function typeComposerBody(tabId,body,{stopCheck=()=>null,documentId,identity}){
  await chrome.debugger.attach({tabId},"1.3");
  try{
    const chars=[...body];
    let typed="";
    const verify=async want=>{
      const result=await expectComposerText(tabId,want,documentId,identity);
      if(!result.ok)return result;
      return null;
    };
    let initial=await verify("");
    if(initial?.reason==="editor_focus_lost"){
      const stopped=stopCheck();
      if(stopped)return {stop:stopped,typed};
      const restored=await composerRead(tabId,documentId,identity,"restore_empty_focus");
      if(restored.stop)return {stop:restored.stop,typed};
      if(restored.editor&&restored.focused&&restored.text==="")initial=await verify("");
    }
    if(initial)return {...initial,typed,stage:"before_character_insert"};
    for(const char of chars){
      const stopped=stopCheck();
      if(stopped)return {stop:stopped,typed};
      await dispatchCharacter(tabId,char);
      typed+=char;
      const bad=await verify(typed);
      if(bad)return {...bad,typed,stage:"character_insert"};
    }
    const stopped=stopCheck();
    if(stopped)return {stop:stopped,typed};
    return {textSent:true,chars:chars.length};
  }finally{
    try{await chrome.debugger.detach({tabId});}catch{}
  }
}

// 已结业务标签的关闭(0.3.24.4 已验证原件,逐字沿用):ID、窗口、
// 隐身状态、URL、在途导航、文档级位置六重一致才关闭;任何一项不符
// 返回 false,由调用方按保留路径处理,绝不碰漂移或他人引用中的标签。
async function closeFinishedWorkTab(tabId,windowId,documentId,url){
  if(!Number.isSafeInteger(tabId)||!Number.isSafeInteger(windowId)||typeof documentId!=="string"||!documentId||
     typeof url!=="string"||!url.startsWith("https://x.com/"))return false;
  try{
    const matches=tab=>tab?.id===tabId&&tab.windowId===windowId&&!tab.incognito&&tab.url===url&&!tab.pendingUrl;
    if(!matches(await chrome.tabs.get(tabId)))return false;
    const [entry]=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},
      func:expected=>location.href===expected,args:[url]});
    if(entry?.documentId!==documentId||entry.result!==true||!matches(await chrome.tabs.get(tabId)))return false;
    await chrome.tabs.remove(tabId);
    return true;
  }catch{return false;}
}

function watchShortCompose(tabId,windowId,home,compose){
  let invalid=false, reached=false;
  const update=(id,change,tab)=>{
    if(id!==tabId)return;
    if(tab.incognito||tab.windowId!==windowId||
       [change.url,tab.url,tab.pendingUrl].some(url=>url&&url!==home&&url!==compose)||
       reached&&(change.url===home||tab.pendingUrl===home))invalid=true;
    if(change.url===compose||tab.url===compose)reached=true;
  };
  const detach=id=>{if(id===tabId)invalid=true;};
  chrome.tabs.onUpdated.addListener(update);
  chrome.tabs.onDetached.addListener(detach);
  return {
    async accepts(){
      const tab=await chrome.tabs.get(tabId).catch(()=>null);
      return !invalid&&tab?.id===tabId&&!tab.incognito&&tab.windowId===windowId&&tab.active&&
        tab.url===compose&&!tab.pendingUrl;
    },
    dispose(){chrome.tabs.onUpdated.removeListener(update);chrome.tabs.onDetached.removeListener(detach);}
  };
}

async function execute(message,workbench,pairedReadback=false){
  const browser=engine();
  if(!browser)throw Error("这是 Chrome / Edge 扩展");
  const send=workbench&&!pairedReadback?(body=>workbenchCall(workbench.id,body)):directCall;
  const {job}=await send({action:message.permalink?"reconcile":"claim",id:message.id,permalink:message.permalink,engine:browser,
    protocol:PROTOCOL,prepared_image_resume:true,ordered_media:true});
  if(!job)return {error:"本单未领取。请刷新工作台查看状态。"};
  let intent=job.purpose==="reconcile", tab=null, known=null, filedIntentAt=job.intent_at;
  const core={id:job.id,lease:job.lease};
  // 窄停点(单次子请求 429)随回执上交:只取最近四条,保留类别与平台恢复
  // 提示,供人工核验;它们不构成访问停点,服务端不会据此冻结任何通道。
  const narrowEvidence=()=>{
    const entries=tab==null?null:stops.get(tab.id)?.narrow;
    if(!entries?.length)return null;
    return entries.slice(-4).map(e=>({reason:e.reason,http_status:e.http_status,network:e.network}));
  };
  let outcomeState=null, composeOpening=null, composeDocument=null, composeNavigation=null, composerInput=null;
  const finish=(state,receipt)=>{
    outcomeState=state;
    const narrow=narrowEvidence();
    return send({action:"finish",...core,state,receipt:{...receipt,
      ...(narrow?{narrow_stops:narrow}:{}),...(composeNavigation?{compose_navigation:composeNavigation}:{}),
      ...(composerInput?{composer_input:composerInput}:{})}});
  };
  try{
    const params=job.browser;
    if(params?.origin!=="https://x.com"||params.start_url!==params.origin+"/home"||
      params.compose_path!=="/compose/post"||!/^@[a-z0-9_]{1,15}$/.test(params.account)||
      params.mode!==(job.purpose==="reconcile"?"reconcile":"compose"))throw Error("缺本单业务与账号参数");
    const p=job.package;
    const isOrdered=Array.isArray(p.images)&&p.images.length>=2&&p.schema==="x_short_media_v2";
    const media=job.purpose==="reconcile"||isOrdered?null:await sourceMedia(send,p);
    // 有序多图的审定原图逐张下载核验;对账单只需要形状与逐位 ID 对照,
    // 不需要原件字节。
    const orderedList=isOrdered&&job.purpose!=="reconcile"?await sourceMediaList(send,p):null;
    const orderedApproved=isOrdered?p.images.map((img,i)=>({id:img.id,
      width:orderedList?orderedList[i].width:null,height:orderedList?orderedList[i].height:null})):null;
    const imageMeta=media?{sha:media.sha,width:media.width,height:media.height}:null;
    const expected={account:params.account,origin:params.origin,startURL:params.start_url,composePath:params.compose_path,
      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id),
      ...(isOrdered?{orderedSha:orderedApproved.map(o=>o.id),orderedCount:p.images.length}:{})};
    let windowId=await pickWindow(workbench);
    const reuse=job.reuse_tab;
    // 有序多图不支持预填重绑:v2 从未产生过 prepare_only 预填单,重绑
    // 语义(移除再装)会破坏节点连续性证据。如实停在未提交,不猜。
    if(reuse&&isOrdered)return finish("not_submitted",{reason:"ordered_media_rebind_unsupported"});
    let publicDocument=null;
    if(reuse){
      if(reuse.media_mode!=="replace_once"||!Number.isSafeInteger(reuse.tab_id)||typeof reuse.document_id!=="string")
        return finish("not_submitted",{reason:"prepared_tab_changed"});
      tab=await chrome.tabs.get(reuse.tab_id);
      if(tab.incognito||tab.windowId!==windowId||tab.url!==expected.origin+expected.composePath||
         tab.pendingUrl&&tab.pendingUrl!==tab.url)return finish("not_submitted",{reason:"prepared_tab_changed"});
      await chrome.tabs.update(tab.id,{active:true});
    }else{
      // 同单复用:同一单(对账按单号+原帖链)已有台账登记且归属核验
      // 通过的标签,直接复用而不是再开一页——首轮网络中断留下的原帖
      // 页就是下一次对账的入口。登记漂移(用户导航走)的已被解除,
      // 这里正常新开,绝不抢用户的页面。
      let found=null;
      if(job.purpose==="reconcile"&&originalLink(message.permalink,params.account)&&tabLedger){
        found=await tabLedger.reusable("short",job.id,message.permalink).catch(()=>null);
      }
      if(found){
        tab=await chrome.tabs.get(found.tabId);
        windowId=tab.windowId;
      }else{
        // Reserve an empty tab first so the initial response can be observed.
        if(windowId===null){
          // Use the created window's first tab as the job tab. A second tab would leave the first window open after cleanup.
          const win=await chrome.windows.create({type:"normal",url:"about:blank",focused:true,incognito:false});
          const first=win.tabs?.[0];
          if(win.incognito||!Number.isSafeInteger(win.id)||!Number.isSafeInteger(first?.id)||first.windowId!==win.id||win.tabs.length!==1)throw Error("short_new_window_unconfirmed");
          tab=first; windowId=win.id;
        }else{
          tab=await chrome.tabs.create({windowId,url:"about:blank",active:true});
        }
      }
      if(tabLedger){
        // 归属从第一刻就是精确的:新开标签登记 about:blank,之后每一步
        // 只按业务已证明的导航更新,绝不用任意现状覆盖。复用标签已有
        // 台账登记,这里幂等刷新在场时刻,不改它的业务地址。
        await tabLedger.open(tab.id,{lane:"short",key:job.id,url:found?undefined:"about:blank",
          windowId:tab.windowId,retention:"in_progress"}).catch(()=>{});
        await tabLedger.use(tab.id).catch(()=>{});
      }
    }
    stops.set(tab.id,null);
    if(job.purpose!=="reconcile")await send({action:"bind_tab",...core,tab_id:tab.id,version:VERSION});
    // 只有主文档级停点(带 reason 的顶层条目)冻结本单;narrow-only 条目
    // 是受影响步骤的证据,不停止输入、编辑或本地操作。
    const checked=()=>{
      const entry=stops.get(tab.id);
      return entry?.reason?entry:null;
    };
    async function view(phase,input=expected,document=null){
      try{
        if(checked())return {stop:checked()};
        if(["open_native","prepare_text","upload","act","rebind_prepared"].includes(phase)){
          let own;
          try{own=await chrome.tabs.get(tab.id)}catch(error){
            return {reason:"business_tab_no_longer_active",stage:phase,tab_observation:{tab_id:tab.id,
              expected_window_id:windowId,lookup_error:String(error?.message||error).slice(0,180)}};
          }
          const observation=()=>({tab_id:own.id,window_id:own.windowId,expected_window_id:windowId,
            active:own.active,status:own.status||null,url:own.url||null,pending_url:own.pendingUrl||null,
            incognito:own.incognito===true,reacquired:false});
          if(!own.active||own.windowId!==windowId){
            if(phase==="open_native"&&own.windowId===windowId){
              try{
                await chrome.tabs.update(tab.id,{active:true});
                own=await chrome.tabs.get(tab.id);
                const after=observation(); after.reacquired=true;
                if(!own.active||own.windowId!==windowId)
                  return {reason:"business_tab_no_longer_active",stage:phase,tab_observation:after};
              }catch(error){
                return {reason:"business_tab_no_longer_active",stage:phase,tab_observation:{...observation(),
                  activation_error:String(error?.message||error).slice(0,180)}};
              }
            }else return {reason:"business_tab_no_longer_active",stage:phase,tab_observation:observation()};
          }
        }
        const fixed=document||(!["hint","public","published_profile"].includes(phase)?reuse?.document_id||composeDocument:null);
        const target=fixed?{tabId:tab.id,documentIds:[fixed]}:{tabId:tab.id,frameIds:[0]};
        const [entry]=await chrome.scripting.executeScript({target,func:inspect,args:[phase,input]});
        if(fixed&&(entry?.frameId!==0||entry.documentId!==fixed))return {reason:"composer_document_changed"};
        if(["open_native","composer","bind_composer_document"].includes(phase)&&entry?.frameId===0&&entry.result)
          return {...entry.result,documentId:entry.documentId};
        // 原帖文档绑定:进入 public 相位的注入只要结果不是
        // public_target_changed,就证明它已越过 inspect 里的
        // location.href===permalink 守卫——注入所在的文档就是原帖文档。
        // 正文/链接核实失败(original_post_not_verified 等)同样是这个
        // 文档;正文核实是否通过是独立问题,不影响归属重绑。导航到原帖后
        // 撰写页文档已灭失,这里立即把台账重绑到真实原帖文档,否则下次
        // 对账会拿撰写页文档核验失败,误判 document_unreachable 再开新页。
        if(phase==="public"&&entry?.result&&entry.documentId&&
           !["public_target_changed","page_script_exception"].includes(entry.result.reason)){
          publicDocument=entry.documentId;
          if(tabLedger&&typeof known==="string")
            void tabLedger.annotate(tab.id,{url:known,document_id:entry.documentId}).catch(()=>{});
        }
        if(phase==="prepare_text"&&entry?.result?.focused)return {...entry.result,documentId:entry.documentId};
        return entry?.result||{reason:"script_result_missing",phase};
      }catch(error){
        return {reason:"script_dispatch_exception",exception:{
          phase,name:String(error?.name||"Error").slice(0,80),message:String(error?.message||error).slice(0,220)
        }};
      }
    }
    async function until(phase,predicate,input=expected,limit=24){
      let value={},lastException;
      for(let i=0;i<limit;i++){
        await waiting(500);
        value=await view(phase,input);
        if(value.exception)lastException=value.exception;
        if(value.reason==="page_script_exception")return value;
        if(value.stop||predicate(value))return value;
      }
      return {...value,exception:value.exception||lastException};
    }
    async function stableComposer(key){
      let previous=null, streak=0, value={};
      for(let i=0;i<24;i++){
        await waiting(500);
        value=await view("composer");
        if(value.reason==="page_script_exception")return value;
        if(value.stop)return value;
        if(["wrong_account","composer_ambiguous","editor_changed_after_text_input"].includes(value.reason))return value;
        const signature=key(value);
        streak=signature===null?0:signature===previous?streak+1:1;
        previous=signature;
        if(streak>=3)return {...value,stable:true};
      }
      return value;
    }
    if(job.purpose!=="reconcile"){
      if(reuse){
        const observed=await view("observe_prepared",{...expected,reuse:true});
        if(observed.stop)return finish("access_stop",observed.stop);
        if(observed.reason!=="prepared_image_observed")
          return finish("not_submitted",{...observed,reason:observed.reason||"prepared_tab_changed",stage:"existing_attachment"});
        await send({action:"begin_rebind",...core,tab_id:tab.id,document_id:reuse.document_id});
        const removed=await view("rebind_prepared",{...expected,reuse:true,previewSrc:observed.previewSrc});
        if(removed.stop)return finish("access_stop",removed.stop);
        if(!removed.removedRequested)return finish("not_submitted",{reason:removed.reason||"attachment_not_removed",stage:"rebind"});
        const cleared=await stableComposer(x=>x.textMatches&&x.attachmentCount===0&&!x.uploadError?"attachment_cleared":null);
        if(cleared.stop)return finish("access_stop",cleared.stop);
        if(!cleared.stable)return finish("not_submitted",{reason:"attachment_not_removed",stage:"rebind"});
      }else{
      await chrome.tabs.update(tab.id,{url:expected.startURL});
      if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.startURL}).catch(()=>{});
      // 身份相位的等待与初始撰写挂载同一先例(#11:首页应用壳在伴随性
      // 子请求受限下可能迟渲染,固定 24 轮约 12 秒不足以容纳;但慢渲染
      // 是假设不是实锤,故等待只是给它空间,不作根因断言)。边界与撰写
      // 挂载相同:本单剩余执行窗(deadline,服务端结算的同一时间)与有
      // 界本地等待;到位即返回,不按轮数判死,不重开不刷新。账号错位
      // 立即中止——那不是慢,继续等无意义。无关的 page_api 429 记窄账
      // 随回执上交,从未冻结任何一步,也不触发重试。
      const identityWait=(deadlineMs=>{
        const LOCAL_WAIT_ROUNDS=120;
        const startedAt=Date.now();
        return async()=>{
          let iterations=0,lastException,value={};
          for(;;){
            iterations++;
            await waiting(500);
            value=await view("identity");
            if(value.exception)lastException=value.exception;
            if(value.reason==="page_script_exception"||value.stop)return value;
            if(value.proofReady||value.reason==="wrong_account")return value;
            const windowLeft=Number.isFinite(deadlineMs)?deadlineMs-Date.now():Infinity;
            if(iterations>=LOCAL_WAIT_ROUNDS||windowLeft<=500)return {...value,
              exception:value.exception||lastException,
              mount_observation:{iterations,elapsed_ms:Date.now()-startedAt,
                bound:iterations>=LOCAL_WAIT_ROUNDS?"local_wait":"execution_window"}};
          }
        };
      })(Date.parse(job.deadline));
      const here=await identityWait();
      if(here.stop)return finish("access_stop",here.stop);
      if(!here.proofReady)return finish("not_submitted",{...here,stage:"identity",reason:here.reason||"home_account_unconfirmed",
        mount_observation:here.mount_observation,exception:here.exception});
      composeOpening=watchShortCompose(tab.id,windowId,expected.startURL,expected.origin+expected.composePath);
      const open=await view("open_native");
      if(open.stop)return finish("access_stop",open.stop);
      if(!open.opened||typeof open.documentId!=="string")
        return finish("not_submitted",{...open,stage:"open_native",reason:open.reason||"native_compose_unconfirmed"});
      // 初始撰写打开的等待:#11 证明编辑器挂载可能迟到(懒块加载),
      // 但静止的页面结构不能证明懒块不会再到——慢块在静止数秒后到达
      // 正是必须容纳的情形,故不按结构不变提前判死。等待只受两个客观
      // 边界约束:本单剩余执行窗(deadline,服务端结算的同一时间)和
      // 有界本地等待。就位即返回,不重开不刷新;耗尽时记未就位,
      // 实际耗时与稳定轮数只作观测随回执,不编造根因。
      const mountWait=(deadlineMs=>{
        // 本地等待上限:旧固定 24 轮(约 17 秒)被 #11 证明不足以容纳慢
        // 挂载;此值是实现选择而非平台文献,明显覆盖慢网络又不至于让
        // 死标签占用执行窗。执行窗约束优先于它。
        const LOCAL_WAIT_ROUNDS=120;
        let lastSignature=null,stable=0,iterations=0,targetDocument=null;
        const startedAt=Date.now();
        return async()=>{
          let lastException;
          for(;;){
            iterations++;
            await waiting(500);
            let value=await view("composer");
            if(value.exception)lastException=value.exception;
            if(value.reason==="page_script_exception"||value.stop)return value;
            const doc=value.documentId;
            if(doc&&targetDocument&&doc!==targetDocument)
              return {reason:"composer_document_changed",diagnostics:{...value.diagnostics,replaced_again:true}};
            if(doc&&value.diagnostics?.location_href===expected.origin+expected.composePath){
              composeNavigation={type:doc===open.documentId?"same_document":"top_level",
                home_document_id:open.documentId,composer_document_id:doc,rebound:false};
              if(doc!==open.documentId&&value.reason==="composer_document_changed"&&value.diagnostics.proof_present===false){
                targetDocument=doc;
                if(await composeOpening.accepts()){
                  value=await view("bind_composer_document",expected,doc);
                  if(value.rebound)composeNavigation.rebound=true;
                }
              }
            }
            if(value.stop)return value;
            if(value.editor){
              if(typeof doc!=="string"||!await composeOpening.accepts())return {reason:"composer_document_changed",diagnostics:value.diagnostics};
              if(!composeNavigation)composeNavigation={type:doc===open.documentId?"same_document":"top_level",
                home_document_id:open.documentId,composer_document_id:doc,rebound:false};
              composeDocument=doc;
              return value;
            }
            if(["wrong_account","composer_ambiguous","draft_already_populated"].includes(value.reason))return value;
            // 稳定轮数只是观测:签名不变说明页面结构此刻没在变,慢块
            // 仍可能随后到达——记录它供判读,绝不按它判死。
            const signature=value.diagnostics?.mount_signature||null;
            stable=signature&&signature===lastSignature?stable+1:signature?1:0;
            lastSignature=signature||lastSignature;
            const windowLeft=Number.isFinite(deadlineMs)?deadlineMs-Date.now():Infinity;
            const exhausted=iterations>=LOCAL_WAIT_ROUNDS||windowLeft<=500;
            if(exhausted)return {...value,
              exception:value.exception||lastException,
              mount_observation:{iterations,elapsed_ms:Date.now()-startedAt,stable_rounds:stable,
                bound:iterations>=LOCAL_WAIT_ROUNDS?"local_wait":"execution_window"}};
          }
        };
      })(Date.parse(job.deadline));
      const visible=await mountWait();
      composeOpening.dispose();composeOpening=null;
      if(visible.stop)return finish("access_stop",visible.stop);
      if(!visible.editor)return finish("not_submitted",{reason:visible.reason||"composer_unconfirmed",stage:"composer",
        diagnostics:visible.diagnostics,mount_observation:visible.mount_observation,exception:visible.exception});
      const fill=await view("prepare_text");
      if(fill.stop)return finish("access_stop",fill.stop);
      if(!fill.focused||typeof fill.documentId!=="string")
        return finish("not_submitted",{reason:fill.reason||"text_input_unconfirmed",stage:"text",exception:fill.exception});
      composerInput={surface:fill.composerSurface,focus_bound:true,text_verified:false};
      // 编辑器就位即业务证明的地址:撰写覆盖层 URL 由 prepare_text 的
      // 成功本身就是证据(wrong_composer 检查在同一注入里),文档绑定
      // 此刻记下,后续关闭核验按它进行。
      if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.origin+expected.composePath,document_id:fill.documentId}).catch(()=>{});
      // 逐字真实键盘输入,每字之后校验编辑器净增长;任何一字不符立即
      // 停住,绝不在已损坏的草稿上继续打字。
      let typing;
      try{
        typing=await typeComposerBody(tab.id,expected.body,{stopCheck:checked,
          documentId:fill.documentId,identity:{origin:expected.origin,composePath:expected.composePath,
            account:expected.account,nonce:expected.nonce}});
      }catch(error){
        return finish("not_submitted",{reason:"input_debugger_unavailable",stage:"text",
          detail:String(error?.message||error).slice(0,180)});
      }
      if(typing.stop)return finish("access_stop",typing.stop);
      if(!typing.textSent)return finish("not_submitted",{reason:typing.reason||"typed_body_mismatch",
        stage:typing.stage||"text",detail:{got:typeof typing.got==="string"?typing.got.slice(0,200):typing.got,
          typed_chars:typing.typed?.length??null,editor_length:typing.length??null}});
      const written=await stableComposer(x=>x.textMatches?"exact_body":null);
      if(written.stop)return finish("access_stop",written.stop);
      if(!written.stable)return finish("not_submitted",{reason:written.reason||
        (written.unexpectedTextNodes?"unexpected_raw_text":"body_not_stable_or_mismatched"),stage:"text",exception:written.exception});
      composerInput.text_verified=true;
      }
      let orderedState=null,orderedVerdict=null,orderedUpload=null;
      // 有序多图装版与逐位证明:上传后反复观察预览,每次把位置事实喂给
      // 决策模块——源字节证据(blob SHA)是中间态,节点连续性证据(blob
      // 已证明的同一节点绑定稳定媒体 ID)才是可提交形态。只有尺寸或宽高比
      // 的位置停在未提交;节点序变化或替换使链作废重来(不猜修复),媒体
      // ID 翻转与第一眼即 pbs 没有可证明的字节历史,等不到即如实结算。
      let orderedFacts=null,orderedChainResets=0;
      const orderedEvaluate=(obs)=>{
        orderedFacts=obs.orderedTiles;
        orderedVerdict=YangmaoOrderedProof.decideOrderedProofs(orderedState,{
          positions:obs.orderedTiles,count_matches:obs.orderedTiles.length===orderedApproved.length},orderedApproved);
        if(orderedVerdict.chain_broken)orderedChainResets+=1;
        orderedState=orderedVerdict.state;
        return orderedVerdict;
      };
      // 链作废不是单子死亡:节点序变化或节点替换使既有连续性证明失效,
      // 但 blob 阶段的源字节证据自包含,可以在新链上立即重新证明。真正
      // 不可恢复的只有媒体 ID 翻转与第一眼即 pbs——它们没有可证明的字节
      // 历史,会在证明超时里如实停在未提交。
      const orderedObserve=async()=>{
        for(let round=0;round<16;round++){
          if(checked())return {stop:checked()};
          const obs=await view("composer");
          if(obs.stop)return obs;
          if(obs.reason==="page_script_exception")return obs;
          if(obs.orderedTiles){
            orderedEvaluate(obs);
            // 提交意图要求逐位连续性证据,不是仅仅 blob 字节证明:blob_sha
            // 证明上传内容,但从不绑定稳定媒体 ID,以它提交的单在公开回读
            // 里没有任何可对照的 ID,必然落待核。每位置升级到 continuity
            // (同一已证明节点绑定稳定媒体 ID)才有可确认的端到端链;升级
            // 不来的位置如实等到执行窗结算,不提前点击浪费确认机会。
            if(YangmaoOrderedProof.canSubmitOrdered(orderedVerdict,orderedApproved.length)&&obs.ready)
              return {...obs,ready:true,orderedAllProven:true};
          }else{
            // 本单是 v2 却没有逐位事实:页面侧 collectOrderedTiles 只在
            // 批次漂移(异步替换跨越采集)或取证失败时返回 null。这份
            // 「见过矛盾」的观察不能丢——既有链的节点序绑定当场作废,
            // 下一轮稳定后的真实观察重新建立证明。正常上传的连贯批次
            // 不受影响:它们每轮都带逐位事实,走不到这个分支。
            orderedState=YangmaoOrderedProof.invalidateOrderedChain(orderedState);
          }
          if(["wrong_account","composer_ambiguous","editor_changed_after_text_input"].includes(obs.reason))return obs;
          await waiting(500);
        }
        return {reason:"ordered_preview_not_proven"};
      };
      if(isOrdered&&!reuse){
        const upload=await view("upload",{...expected,orderedMedia:orderedList});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
        orderedUpload=upload;
      }else if(media){
        const upload=await view("upload",{...expected,media});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
      }
      const ready=isOrdered?await orderedObserve():await stableComposer(x=>x.ready?(x.previewSrc||"text_only"):null);
      if(ready.stop)return finish("access_stop",ready.stop);
      if(isOrdered?!ready.orderedAllProven:!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (isOrdered?"ordered_media_continuity_not_established":
        !ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":isOrdered?"ordered_preview":media&&!ready.imageReady?"image_preview":"submit_control",
        ...(orderedVerdict?{ordered_tiles:orderedVerdict.tiles}:{})});
      if(job.purpose==="prepare_only")return finish("prepared",{reason:"prefilled_only",media_sha256:media?.sha});
      // Set local uncertainty before asking the server to persist the intent:
      // a lost response can never authorize a click.
      intent=true;
      // 附件证据按原稿已审媒体数分流:有图稿必须是一次成功的原图上传,
      // 纯文字稿声明零附件——服务端按包内媒体数核对,纯文永远不能因为
      // image_count==1 的硬编码而无法落 confirmed。
      const buildOrderedEvidence=()=>({kind:"ordered_original_upload",
        empty_before_upload:true,upload_count:1,upload_error:false,
        chain_resets:orderedChainResets,
        bound_files:orderedUpload.bound_files,
        tiles:orderedVerdict.tiles.map(tl=>({position:tl.position,proof:tl.proof,
          media_id:tl.media_id,chain:tl.chain,loaded:tl.loaded,source_sha256:tl.source_sha256}))});
      let evidence=isOrdered?buildOrderedEvidence():media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,
        empty_before_upload:true,upload_count:1,loaded_count:ready.attachmentCount,upload_error:ready.uploadError,
        source_width:media.width,source_height:media.height,image_width:ready.imageWidth,image_height:ready.imageHeight}
        :{kind:"text_only",attachment_count:ready.attachmentCount,upload_error:ready.uploadError};
      // 预算节奏完全在服务端:装版证据随 intent 上报,服务端预算未到时
      // 回 budget_wait 并留存装版记录;扩展不持计时,只按固定节拍轮询同一
      // 请求。预算到点、过窗、授权变化与否全由本机服务裁定——扩展不封顶
      // 轮询次数,不在浏览器侧裁决「预算永远不来」;唯一的本机界限是服务端
      // 在领取时交付的执行窗截止(deadline),超过它服务端必定拒绝,继续
      // 轮询无意义。断线或浏览器关闭时本单按服务端原意图状态由工作台处理:
      // 有装版记录无意图,过窗由业务时钟结算,不在浏览器重建定时队列。
      // 409 拒绝是服务端已读请求后的决定,事务在写入前被拦,意图确定未落盘,
      // 如实按 not_submitted 交回;网络层异常无法排除响应丢失,沿用 unknown。
      let sent=null;
      const windowEnd=Number.isFinite(Date.parse(job.deadline))?Date.parse(job.deadline):null;
      for(let attempt=0;;attempt++){
        if(checked())return finish("access_stop",checked());
        if(windowEnd!==null&&Date.now()>=windowEnd)
          return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
        if(isOrdered&&attempt>0){
          // 装版证据保鲜:每次重发 intent 之前重跑逐位决策。证明退化时
          // 本轮不发送——退化可能是节点重挂的短暂过程,blob 字节证据会在
          // 新链上自行恢复;真正不可恢复的(媒体 ID 翻转、第一眼即 pbs)
          // 由执行窗到期如实结算。证据只携带当下仍然成立的逐位证明,
          // 绝不让过时证据碰到服务端——它的重跑校验会误读成拒绝。
          const fresh=await view("composer");
          if(fresh.stop)return finish("access_stop",fresh.stop);
          if(!fresh.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
          if(!Array.isArray(fresh.orderedTiles)){
            // 与装版观察同一规则:漂移批次不喂半个快照给证据链,但已见
            // 的节点序矛盾必须作废旧链——否则平台已在提交的边上换过内容,
            // 旧凭证会把换后的错误排序当成已证事实放行。
            orderedState=YangmaoOrderedProof.invalidateOrderedChain(orderedState);
            await waiting(4000);continue;
          }
          orderedEvaluate(fresh);
          if(!YangmaoOrderedProof.canSubmitOrdered(orderedVerdict,orderedApproved.length)){
            await waiting(4000);continue;
          }
          evidence=buildOrderedEvidence();
        }
        let response;
        try{
          response=await send({action:"intent",...core,account:ready.account,account_binding:ready.accountBinding,
          body:ready.body,media_sha256:media?media.sha:null,tab_id:tab.id,document_id:reuse?.document_id,
          attachment_evidence:evidence});
        }catch(error){
          const text=String(error?.message||error);
          // 服务端的明确拒绝只在没有不确定先例时证明意图未落盘:能走到
          // 这里的每一次重发,此前的响应都是服务端明示的 budget_wait
          // (无意图的正面证明),传输失败早已在下面中止循环——所以此时
          // 409/403 的校验在写入之前,意图确定未落盘,如实按 not_submitted
          // 交回,授权由服务端退回。
          if(text.startsWith("refused: ")){
            intent=false;
            return finish("not_submitted",{reason:"intent_refused",stage:"submit_intent",
              detail:text.slice(9).slice(0,180)});
          }
          // 传输层失败(含桥断开)不是「没送到」的证明:服务端可能已写入
          // 意图而只有回执丢失。此刻起绝不能重发申请——重复申请会与已落盘
          // 的意图交错,即使服务端守卫挡住第二次,回执也无法归属。立即
          // 停止出手:不点击、不重发、不推断,以服务端已存状态为准只读
          // 对账。服务端若确实无意图,本单随执行窗由业务时钟结算;若有
          // 意图,本单落 unknown,人工核后退或核销,永远不会自动补投。
          return finish("unknown",{reason:"intent_response_uncertain",stage:"submit_intent",
            detail:text.slice(0,120)});
        }
        if(!response?.budget_wait){sent=response;break;}
        // 装版后等准发:期间页面被改动,装版证据就不再有效——每次轮询前
        // 复核编辑器状态,而不是只在第一次。服务端在真正落账时同样重跑
        // 全部校验,这道页内复核是给本地证据保鲜。
        if(!isOrdered){
          const still=await view("composer");
          if(still.stop)return finish("access_stop",still.stop);
          if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
        }
        await waiting(4000);
      }
      if(!sent)return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
      filedIntentAt=sent.intent_at;
      const orderedSnapshot=isOrdered&&orderedFacts?orderedFacts.map(fact=>({key:fact.key,src:fact.src})):null;
      const click=await view("act",{...expected,previewSrc:ready.previewSrc,orderedSnapshot});
      if(click.stop)return finish("access_stop",click.stop);
      if(!click.clicked)return finish("unknown",{reason:click.reason||"click_unconfirmed",stage:"act",exception:click.exception});
      const hinted=await until("hint",x=>originalLink(x.permalink,expected.account),expected,16);
      if(hinted.stop)return finish("access_stop",hinted.stop);
      known=hinted.permalink;
      if(!known&&(hinted.reason||hinted.exception))return finish("unknown",{reason:hinted.reason||"permalink_unconfirmed",
        stage:"hint",exception:hinted.exception});
      if(!known&&Number.isFinite(Date.parse(sent.intent_at))){
        if(checked())return finish("access_stop",checked());
        // 回读重导航(#24 实证根因):个人主页是 SPA,发帖后主页立即可见,
        // 但扫描若持续读同一文档,SPA 不会主动重渲染首屏——逐轮读到的全是
        // intent 之前的旧帖,reads 永远为 0。修复:扫描全程受控重导航,
        // 每次重新进入个人主页强制重新渲染,绝不读后台挂了几十分钟的陈旧
        // 标签。每次重导航等全新文档就位(documentId 变化且行已渲染)再扫,
        // 看不到新帖不是平台没传,是文档没换。
        const profileURL=expected.origin+"/"+expected.account.slice(1);
        await chrome.tabs.update(tab.id,{url:profileURL});
        let prior=null,reads=0;
        // 唯一候选跨轮观察:有一致候选但轮次不足或末轮页面未证实时,
        // 候选照样随回执落账供人工只读核对;绝不会被当成 permalink 使用。
        let lastCandidate=null,consistentReads=0,lastScan=null,reloads=0,reload_rounds=[];
        // 受控重渲染(#24 实证根因):个人主页是 SPA,发帖后主页立即可见,
        // 但扫描若持续读同一文档,SPA 不会主动重渲染首屏——逐轮读到的全是
        // intent 之前的旧帖,reads 永远为 0。修复:扫描中周期性用
        // chrome.tabs.reload 强制整页重载(X 服务端重渲染时间线,不是 SPA
        // 局部刷新),重载后等标签载完再扫;候选一致性计数从每次重载后
        // 第一份文档起重新累计——重载前的候选与重载后的候选不混算,
        // 三次一致必须在同一轮新文档渲染链内完成。
        const RESCAN_RELOAD_EVERY=6;
        const SCAN_ROUNDS=48;
        const reloadAndSettle=async()=>{
          await chrome.tabs.reload(tab.id);
          const settleUntil=Date.now()+10000;
          for(;;){
            await waiting(400);
            const live=await chrome.tabs.get(tab.id).catch(()=>null);
            if(live&&live.status==="complete"&&!live.pendingUrl)return true;
            if(Date.now()>settleUntil)return false;
          }
        };
        const scanRound=async()=>{
          const value=await view("published_profile",{...expected,intentAt:sent.intent_at});
          if(value.scan)lastScan=value.scan;
          if(value.reason==="page_script_exception"||value.stop)return {halt:value};
          if(value.reason==="profile_post_ambiguous")return {halt:{...value,ambiguous:true}};
          const link=originalLink(value.candidate_url,expected.account)?value.candidate_url:null;
          reads=link&&link===prior?reads+1:link?1:0;
          if(link){consistentReads=link===lastCandidate?consistentReads+1:1;lastCandidate=link;}
          prior=link;
          return {halt:null,matched:reads>=3};
        };
        let found=null,halted=null;
        for(let round=1;round<=SCAN_ROUNDS&&!found&&!halted;round++){
          if(checked()){halted={stop:checked()};break;}
          await waiting(500);
          const r=await scanRound();
          if(r.halt){halted=r.halt;break;}
          if(r.matched){found={candidate_url:prior};break;}
          if(round%RESCAN_RELOAD_EVERY===0&&round<SCAN_ROUNDS){
            reloads++;reload_rounds.push(round);
            // 重载即新一轮渲染:计数清零,候选若在重载前后同一地址,
            // 也必须在新文档里重新连续读到三次,旧文档的读数不继承。
            prior=null;reads=0;
            const settled=await reloadAndSettle();
            if(!settled){halted={reason:"profile_reload_incomplete",stage:"published_profile"};break;}
          }
        }
        if(halted&&halted.stop)return finish("access_stop",halted.stop);
        if(halted)return finish("unknown",{reason:halted.reason||"profile_post_not_verified",
          stage:"published_profile",exception:halted.exception,
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||halted.scan||null,hint_observed:false,
          profile_rescan:{reloads,rounds:reload_rounds}});
        if(!found)return finish("unknown",{
          reason:"profile_post_not_verified",stage:"published_profile",
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||null,hint_observed:false,
          profile_rescan:{reloads,rounds:reload_rounds}});
        known=found.candidate_url;
      }
    }else known=job.permalink;
    if(!originalLink(known,expected.account))return finish("unknown",{reason:"permalink_unconfirmed"});
    if(checked())return finish("access_stop",{...checked(),permalink:known});
    if((await chrome.tabs.get(tab.id)).url!==known){
      await chrome.tabs.update(tab.id,{url:known});
      // 原帖地址的业务证明只来自我们这次导航;用户自己逛到同一地址的
      // 页面不会经过这里,也就不会被认作扩展的工作页。
      if(tabLedger)await tabLedger.annotate(tab.id,{url:known}).catch(()=>{});
    }
    const publicPost=await until("public",x=>x.media_verified===true,{...expected,permalink:known,intentAt:filedIntentAt});
    if(publicPost.stop)return finish("access_stop",{...publicPost.stop,permalink:known});
    if(!publicPost.media_verified)return finish("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
      stage:"public",exception:publicPost.exception});
    if(isOrdered){
      // 公开回读顺序核验:唯一可确认证据是稳定媒体 ID 与提交前经节点
      // 连续性证明绑定的 ID 逐位一致。任何位置没有 ID 证明(仍是
      // blob_sha)或对不上,保留意图与可见原帖落待核,绝不重发;宽高比
      // 交叉只作为裁切观察记录,不构成顺序证明(两张同比例图对调也会
      // 通过,已列入离线反例)。
      // 提交凭证只在提交意图落账那一刻存在:正常路径用本端连续性链的
      // 逐位 ID;对账路径没有也不可能有新链——服务端从该单 attachment
      // 事件里取出同一份历史记录发来对照,缺证的位置是 null,回读必然
      // unproven。两者都不接受调用方自报的 ID 当证明。
      const provenIds=job.purpose==="reconcile"?
        (Array.isArray(job.ordered_proven_ids)?job.ordered_proven_ids.map(x=>typeof x==="string"?x:null):[]):
        (orderedVerdict?.tiles||[]).map(tl=>tl.proof==="continuity_media_id"?tl.media_id:null);
      const orderDecision=YangmaoOrderedProof.decidePublicOrder(publicPost.media_items||[],provenIds,orderedApproved);
      if(orderDecision.order_proof!=="stable_media_ids")return finish("unknown",{
        reason:"ordered_media_order_unproven",permalink:known,stage:"public",
        media_items:publicPost.media_items,media_order_proof:orderDecision.order_proof,
        order_reason:orderDecision.reason,aspect_cross:orderDecision.aspect_cross});
      return finish("confirmed",{...publicPost,media_order_proof:"stable_media_ids"});
    }
    const booked=await finish("confirmed",publicPost);
    // 结案关闭:回执被服务端真实记账(非幂等重放)才关闭;关不上或核验
    // 不符就走保留路径,台账里看得到原因,可以追踪。
    if(tabLedger&&publicDocument)await tabLedger.annotate(tab.id,{url:known,document_id:publicDocument}).catch(()=>{});
    // reuse(预填续用)路径的正原帖页沿用已验证语义保持打开——它出自
    // 用户可见的预填草稿,不是本扩展独占的工作页;台账也不登记它。
    if(!reuse&&booked?.id===job.id&&booked.recorded===true&&booked.state==="confirmed"){
      const closed=await closeFinishedWorkTab(tab.id,windowId,publicDocument,known);
      if(closed&&tabLedger)await tabLedger.unregister(tab.id).catch(()=>{});
    }
    return booked;
  }catch(error){
    try{return await finish(intent?"unknown":"not_submitted",{reason:"extension_interrupted",permalink:known,
      detail:String(error.message).slice(0,180)});}catch{}
    return {state:intent?"unknown":null,error:error.message};
  }finally{
    composeOpening?.dispose();
    if(tab){
      stops.delete(tab.id);
      // 标签归属收尾:成功结案的已在上面按已验证原件关闭;其余结局——
      // 未提交、未知、停点、中断——保留原标签供核对,理由落台账,可由
      // 工作台台账审计逐条处置。归属核验不过(用户已导航走)的登记
      // 自动解除,那是用户的页面,不是我们留下的。
      if(tabLedger){
        // 收尾三分:已确认的按已验证原件事先关闭;有实际后续用途的保留——
        // 落了提交意图的(对账凭证,含 access_stop 有意图落 unknown)和
        // 预填续用(continuation);其余一概关闭:无意图的未提交、有意图
        // 前的停点与中断都没有继续办理或取证用途,留下只会重新堆积。
        // 归属地址只来自业务导航的逐步登记,绝不拿标签当前任意位置
        // 当证据——操作者中途导航走的页面核验不过,自动解除登记交还。
        const keepAsEvidence=intent===true;
        const keepAsContinuation=outcomeState==="prepared";
        await tabLedger.release(tab.id).catch(()=>{});
        if(outcomeState!=="confirmed"&&!keepAsEvidence&&!keepAsContinuation){
          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          const closed=await tabLedger.closeOwned(tab.id).catch(()=>null);
          if(!closed?.closed)await tabLedger.retain(tab.id,`${reason}_close_failed`).catch(()=>{});
        }else if(outcomeState!=="confirmed"&&(keepAsEvidence||keepAsContinuation)){
          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          const cls=keepAsContinuation?"continuation":"evidence";
          await tabLedger.retain(tab.id,reason,cls).catch(()=>{});
        }
      }
    }
  }
}

chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(message?.type==="list-source-document"){
    respond({owned:listTransport.claimSourcePage(sender)});
    return;
  }
  // 业务标签台账的工作台入口:只读审计返回逐条归属核验结果与保留理由;
  // 人工处置 close 走归属核验关闭(自动带上空窗),release 解除登记
  // 交还用户。两者都不重载扩展、不碰在办任务。
  if(message?.type==="tab-ledger"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)&&tabLedger){
    if(message.op==="audit"){
      tabLedger.audit().then(respond,error=>respond({error:error.message}));
      return true;
    }
    if(message.op==="sweep"){
      tabLedger.sweep().then(respond,error=>respond({error:error.message}));
      return true;
    }
    if(message.op==="dispose"&&Number.isSafeInteger(message.tab_id)&&["close","release"].includes(message.action)){
      tabLedger.dispose(message.tab_id,message.action).then(respond,error=>respond({error:error.message}));
      return true;
    }
    respond({error:"未知的台账操作"});
    return;
  }
  if(message?.type==="growth-chrome"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)){
    const key=message.day+":"+message.id;
    if(reloading||chromeGrowthJobs.has(key)){respond({error:"该采样正在读回，请稍候"});return;}
    chromeGrowthJobs.add(key);
    chromeGrowthCommand(message,sender).then(respond,error=>respond({error:error.message}))
      .finally(()=>chromeGrowthJobs.delete(key));
    return true;
  }
  if(message?.type==="night-review"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)){
    const key=message.day+":"+message.id;
    if(reloading||nightReviewJobs.has(key)){respond({error:"原取关单正在读回或办理"});return;}
    nightReviewJobs.add(key);
    nightReviewCommand(message,sender).then(respond,error=>respond({error:error.message}))
      .finally(()=>nightReviewJobs.delete(key));
    return true;
  }
  if(message?.type==="relation-follow"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)){
    const key=message.day+":"+message.id;
    if(reloading||followJobs.has(key)){respond({error:"此关注单正在核对，请等当前读回"});return;}
    followJobs.add(key);
    relationFollowCommand(message,sender).then(respond,error=>respond({error:error.message})).finally(()=>followJobs.delete(key));
    return true;
  }
  if(message?.type==="short-reconcile"&&sender.frameId===0&&!sender.tab?.incognito&&
     typeof sender.url==="string"&&/^http:\/\/127\.0\.0\.1:8774\/(?:[?#][\s\S]*)?$/.test(sender.url)){
    if(!Number.isSafeInteger(message.id)||message.id<1||!originalLink(message.permalink,"@ymtuanlive")){
      respond({error:"请填写原账号的精确原帖永久链接"});return;
    }
    if(reloading||jobs.has(message.id)){respond({error:"原单正在办理，请等待回执"});return;}
    jobs.add(message.id);
    (async()=>{
      if(!await pairingToken())throw Error("请先在原工作台配对当前浏览器");
      // A business-page message can only enter the existing reconcile path.
      return execute({id:message.id,permalink:message.permalink},sender.tab,true);
    })().then(respond,error=>respond({error:error.message})).finally(()=>jobs.delete(message.id));
    return true;
  }
  let maintenance;
  try{maintenance=new URL(sender.url);}catch{return;}
  if(sender.frameId!==0||sender.tab?.incognito||maintenance.origin!==ORIGIN||
     maintenance.pathname!=="/browser-extension"||maintenance.username||maintenance.password)return;
  if(message?.type==="hello"){
    pairingToken().then(token=>{
      respond({version:VERSION,protocol:PROTOCOL,busy:jobs.size>0||listTransport.busy()||postMetrics.busy()||biliTransport.busy()||articleTransport.busy()||chromeGrowthJobs.size>0||followJobs.size>0||nightReviewJobs.size>0||unfollowDispatchBusy||followDispatchBusy||followReadbackBusy||reloading,paired:Boolean(token),
        poll:lastPollNote});
    });
    return true;
  }
  if(message?.type==="paired"){
    respond({paired:true});
    void pollDue();
    void pollGrowthObservation().catch(()=>{});
    return;
  }
  if(message?.type==="reload"){
    if(reloading||jobs.size||listTransport.busy()||postMetrics.busy()||biliTransport.busy()||articleTransport.busy()||chromeGrowthJobs.size>0||followJobs.size>0||nightReviewJobs.size>0||unfollowDispatchBusy||followDispatchBusy||followReadbackBusy){respond({error:"扩展正在办理任务，未重载"});return;}
    reloading=true;
    workbenchCall(sender.tab.id,{action:"maintenance_status"}).then(status=>{
      if(!status.may_reload){reloading=false;respond({error:"工作台仍有在办投递，未重载"});return;}
      respond({reloadRequested:true,version:VERSION});
      setTimeout(()=>chrome.runtime.reload(),250);
    },error=>{reloading=false;respond({error:error.message});});
    return true;
  }
  if(message?.type!=="work"||!Number.isSafeInteger(message.id))return;
  if(reloading){respond({error:"扩展正在重载"});return;}
  if(message.permalink&&!originalLink(message.permalink)){respond({error:"请输入本单账号的原帖永久链接。"});return;}
  if(jobs.has(message.id)){respond({error:"这一张单正在办理。"});return;}
  jobs.add(message.id);
  const action=execute(message,sender.tab);
  action.then(respond,error=>respond({error:error.message})).finally(()=>jobs.delete(message.id));
  return true;
});

// Autonomous due-time execution: the service worker answers for due business
// even when the workbench page is closed. It polls the local workbench API,
// claims at most one job per wake, and opens the business tab itself.
// A browser that is fully closed cannot wake; such jobs expire honestly
// (expired_before_claim) instead of being silently posted late.
// 业务时钟在服务端:心跳只问「现在给我哪一张」,不下载队列表、不排序、
// 不挑稿、不挑重试——服务端答 null 就收工。
const POLL="ym-due-poll";
let lastPollNote=null;
async function pollDue(){
  if(jobs.size)return;
  let answer;
  try{
    answer=await directCall({action:"next",ordered_media:true});
  }catch(error){
    // 失败要能在工作台看到,不吞异常:心跳状态随握手回执暴露给页面。
    lastPollNote={at:new Date().toISOString(),error:String(error?.message||error).slice(0,160)};
    return;
  }
  lastPollNote={at:new Date().toISOString(),error:null};
  const target=answer?.job||null;
  if(!target||!Number.isSafeInteger(target.id))return;
  jobs.add(target.id);
  execute({id:target.id,permalink:null},null)
    .catch(()=>{}).finally(()=>jobs.delete(target.id));
}
const listTransport = YangmaoListTransport.create({engine,pairingToken,stops,inspect,waiting,reloading:()=>reloading,tabLedger});
const articleTransport = YangmaoArticleTransport.create({engine,version:VERSION,pairingToken,stops,waiting,reloading:()=>reloading});
const postMetrics = YangmaoPostMetricsTransport.create({engine,pairingToken,tabLedger,stops,reloading:()=>reloading});
const biliTransport = YangmaoBiliTransport.create({engine,pairingToken,reloading:()=>reloading});
chrome.alarms.create(POLL,{periodInMinutes:0.5});
chrome.alarms.onAlarm.addListener(alarm=>{
  if(alarm.name!==POLL)return;
  void pollDue();
  void listTransport.poll().catch(()=>{});
  void articleTransport.poll().catch(()=>{});
  void biliTransport.poll().catch(()=>{});
  void postMetrics.poll().catch(()=>{});
  void pollScheduledFollow().catch(()=>{}).then(()=>pollPendingFollowReadback()).catch(()=>{});
  void pollScheduledUnfollow().catch(()=>{});
  void pollGrowthObservation().catch(()=>{});
});
