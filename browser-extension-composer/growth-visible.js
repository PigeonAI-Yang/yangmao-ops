function chromeGrowthVisible(expected) {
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
  if(location.origin!==expected.origin||path.toLowerCase()!==expected.path)return out("wrong_page");
  const alerts=all(document,'[role="alert"],[role="dialog"] h1,[role="dialog"] h2,main h1,main h2').map(text);
  if(all(document,'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]').length ||
      alerts.some(s=>/^(?:verify your identity|prove you are human|完成安全验证|验证你的身份)[.!。]?$/i.test(s)))return out("challenge");
  if(all(document,'input[autocomplete="current-password"]').length ||
      alerts.some(s=>/^(?:sign in to x|log in to x|登录 x)[.!。]?$/i.test(s)))return out("login");
  if(alerts.some(s=>/^(?:rate limit exceeded|too many requests|请求过于频繁)[.!。]?$/i.test(s)))return out("rate_limit");
  if(alerts.some(s=>/^(?:access denied|forbidden|访问被拒绝)[.!。]?$/i.test(s)))return out("forbidden");
  if(document.readyState==="loading")return out("loading");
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
  if(handles.some(h=>h!==expected.account)||own&&own.href.toLowerCase()!==ownUrl)return out("account_mismatch");
  if(!own||(!accountText&&(avatars.length!==1||!avatarLabels.length)))return out("account_unconfirmed");
  const column=one(document,'[data-testid="primaryColumn"]');
  if(!column)return out("page_unconfirmed");
  function profileRelationship(handle) {
    const identities=all(column,'[data-testid="UserName"]').filter(e=>!e.closest('article,[data-testid="UserCell"]'));
    if(identities.length!==1||!all(identities[0],'[dir="ltr"]').some(e=>text(e).toLowerCase()==="@"+handle))
      return {status:"profile_unconfirmed"};
    for(let box=identities[0].parentElement;box&&box!==column;box=box.parentElement){
      if(box.querySelector('article,[data-testid="UserCell"]'))break;
      const anchors=all(box,'a[href]').map(route);
      if(!anchors.includes("/"+handle+"/following")||
         !anchors.some(p=>["/"+handle+"/followers","/"+handle+"/verified_followers"].includes(p)))continue;
      const buttons=all(box,'button[data-testid$="-follow"],button[data-testid$="-unfollow"]')
        .filter(e=>!e.disabled&&e.getAttribute("aria-disabled")!=="true");
      const relation=buttons.length===1?buttons[0].getAttribute("data-testid").match(/^([1-9]\d{0,23})-(follow|unfollow)$/):null;
      if(!relation)break;
      const badges=all(identities[0],'[data-testid="userFollowIndicator"]').map(text).filter(
        s=>/^(Follows you|关注了你|已关注你|關注了你|已關注你)[.!。]?$/i.test(s));
      return {status:"relationship",uid:relation[1],handle,
        viewer_relationship:relation[2]==="unfollow"?"following":"not_following",
        followback:badges.length===1?"confirmed":"unknown",
        followback_label:badges.length===1?badges[0]:null};
    }
    return {status:"uid_unconfirmed"};
  }
  if(expected.mode==="relationship"){
    const {status,...observation}=profileRelationship(expected.handle);
    return out(status,observation);
  }
  const mounted=[...column.querySelectorAll("article")].filter(a=>!a.parentElement.closest("article"));
  const rendered=mounted.filter(visible);
  const isThread=expected.mode==="thread";
  const articles=isThread?rendered:rendered.slice(0,60);
  const articleByPath=new Map();
  const rejected=new Map();
  const quoteCard='[data-testid="quoteTweet"],div[role="link"][tabindex="0"]:has([data-testid="User-Name"]):has([data-testid="tweetText"])';
  const cards=articles.flatMap(article=>{
    const reject=reason=>{if(isThread)rejected.set(article,reason);return [];};
    const inQuote=e=>{
      const card=e.closest(quoteCard);
      return card&&card!==article&&article.contains(card);
    };
    const outside=e=>!inQuote(e)&&!e.closest('[data-testid="tweetText"]');
    const authors=all(article,'[data-testid="User-Name"]').filter(outside);
    if(authors.length!==1)return reject("author_header");
    const statusLink=/^\/([A-Za-z0-9_]{1,15})\/status\/([1-9]\d{14,19})$/;
    const headerStatus=isThread?[...new Set(all(authors[0],'a[href]').filter(outside)
      .filter(a=>all(a,"time").some(outside)).map(route).filter(path=>path&&statusLink.test(path)))]:[];
    if(headerStatus.length>1)return reject("permalink");
    const times=headerStatus.length?[]:all(article,'time[datetime]').filter(outside);
    const p=headerStatus[0]||(times.length===1?route(times[0].closest('a[href]')):null);
    const found=p?.match(statusLink);
    if(!found)return reject("permalink");
    const handle=found[1].toLowerCase();
    const nativeHandle=isThread&&all(authors[0],'a[href]').filter(outside).some(a=>route(a)?.toLowerCase()==="/"+handle);
    if(!headerStatus.length&&!nativeHandle&&!(text(authors[0]).toLowerCase().match(/@[\w]{1,15}\b/g)||[]).includes("@"+handle))
      return reject("author_identity");
    const body=all(article,'[data-testid="tweetText"]').filter(e=>!inQuote(e));
    const context=all(article,'[data-testid="socialContext"]').filter(outside).map(text);
    const replies=all(article,'[data-testid="replyingTo"],div:has(>a[href]),span:has(>a[href])').filter(outside)
      .filter(e=>/^(Replying to\s+|正在回复|正在回覆|回复给|回覆給|回复\s*@|回覆\s*@)/i.test(text(e)));
    const peer=replies.flatMap(e=>all(e,'a[href]').map(a=>{
      const u=route(a)?.match(/^\/([A-Za-z0-9_]{1,15})$/)?.[1]?.toLowerCase();
      return u&&text(a).toLowerCase()==="@"+u?u:null;
    })).find(Boolean)||null;
    articleByPath.set(p,article);
    return [{path:p,handle:found[1].toLowerCase(),id:found[2],timestamp:times[0].getAttribute("datetime"),
      text:body.length===1?text(body[0]).slice(0,2000):"",
      verified:all(authors[0],'[data-testid="icon-verified"]').length===1,
      pinned:context.some(s=>/^(Pinned|置顶|已置顶|已置頂)$/i.test(s)),
      repost:context.some(s=>/\breposted$|转发了|轉發了|已转发|已轉發/i.test(s)),peer}];
  });
  if(expected.mode==="home"){
    const viewport=cards.filter(c=>{
      const bounds=articleByPath.get(c.path)?.getBoundingClientRect();
      return bounds&&bounds.bottom>0&&bounds.top<window.innerHeight;
    });
    if(expected.sortStep==="home_scroll"){
      const from=window.scrollY;
      window.scrollBy({top:Math.max(350,Math.min(760,Math.round(window.innerHeight*0.8))),behavior:"instant"});
      return out("home_scroll_requested",{from,to:window.scrollY});
    }
    return viewport.length?out("home",{cards:viewport.filter(c=>!c.repost&&!c.pinned&&!c.peer)}):out("loading");
  }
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
    const latest=/^(latest(?: replies)?|most recent(?: replies)?|most recent first|最新(?:的)?(?:回复|回覆|回復)?|按时间排序)$/i;
    const sort=/^(sort(?: replies)?|relevant|most relevant|likes|回复排序|回覆排序|相关|最相关|热门回复|最近|喜欢)$/i;
    const controls=all(column,'button,[role="button"],[role="tab"]').filter(e=>!e.closest('article'));
    const selected=e=>["aria-checked","aria-selected","aria-pressed"].some(k=>e.getAttribute(k)==="true");
    const sortControls=controls.filter(e=>latest.test(name(e))||sort.test(name(e)));
    const active=sortControls.filter(selected);
    const activeLatest=active.length===1&&latest.test(name(active[0]));
    const nativeSort=sortControls.filter(e=>e.getAttribute("aria-haspopup")==="menu");
    const menuClosed=!all(document,'[role="menu"],[role="listbox"]').length;
    const labeledLatest=active.length===0&&nativeSort.length===1&&latest.test(name(nativeSort[0]))&&
      menuClosed;
    const recency=new URLSearchParams(location.search).getAll("sort_replies");
    const rootArticle=roots.length?articleByPath.get(roots[0].path):null;
    const rootSort=(rootArticle?all(rootArticle,'button[aria-haspopup="menu"],[role="button"][aria-haspopup="menu"]'):[]).filter(e=>
      e.closest('article')===rootArticle&&!e.closest('[data-testid="tweetText"],[data-testid="quoteTweet"]')&&
      (latest.test(name(e))||sort.test(name(e))));
    const localSort=[...rootSort,...(rootSort.length?[...new Set([...nativeSort,...active])]:sortControls)];
    const localizedRecent=menuClosed&&localSort.length===1&&name(localSort[0])==="最近"&&recency.length===1&&recency[0]==="recency";
    // The root can leave the virtual list. Keep its already-proven order only
    // in the same document/URL with a visible reply overlapping the last page.
    const continuedSort=!roots.length&&continuation&&overlap>=0&&menuClosed&&!localSort.length;
    if(!activeLatest&&!labeledLatest&&!localizedRecent&&!continuedSort){
      const menus=all(document,'[role="menu"],[role="listbox"]');
      const triggers=[...new Set([...rootSort,...nativeSort])].filter(e=>
        !e.disabled&&e.getAttribute("aria-disabled")!=="true");
      const trigger=triggers.length===1?triggers[0]:null;
      const menu=menus.length===1&&trigger&&(
        (menus[0].id&&trigger.getAttribute("aria-controls")===menus[0].id)||
        (trigger.id&&menus[0].getAttribute("aria-labelledby")===trigger.id)||
        trigger.getAttribute("aria-expanded")==="true"
      )?menus[0]:null;
      const options=menu?all(menu,'[role="menuitem"],[role="menuitemradio"],[role="option"]').filter(e=>
        !e.disabled&&e.getAttribute("aria-disabled")!=="true"&&
        (latest.test(name(e))||name(e)==="最近")):[];
      if(expected.sortStep==="open"&&trigger&&menuClosed){
        trigger.click();
        return out("sort_menu_requested");
      }
      if(expected.sortStep==="latest"&&options.length===1){
        options[0].click();
        return out("latest_requested");
      }
      return out("latest_sort_unconfirmed",{sortReady:trigger&&menuClosed?"open":options.length===1?"latest":null});
    }
    if(expected.sortStep==="thread_scroll"){
      if(!continuation)return out("thread_unconfirmed");
      window.scrollBy({top:Math.max(1,Math.min(560,Math.round(window.innerHeight*0.75))),behavior:"instant"});
      return out("thread_scroll_requested");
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
    const replyButton=rootArticle?one(rootArticle,'[data-testid="reply"]'):null;
    const counts=replyButton?[name(replyButton),text(replyButton)].flatMap(label=>{
      const match=/^([0-9,]+)\s*(?:repl(?:y|ies)|(?:条\s*)?(?:回复|回覆|回復))(?:[.。\s,，]|$)/i.exec(label)
        ||/^(?:回复|回覆|回復)\s*[:：]?\s*([0-9,]+)(?:[.。\s,，]|$)/.exec(label)
        ||/^([0-9,]+)$/.exec(label);
      if(!match)return [];
      const n=Number(match[1].replace(/,/g,""));
      return Number.isSafeInteger(n)&&n>=0?[n]:[];
    }):[];
    const displayed=counts.length&&new Set(counts).size===1?counts[0]:null;
    const replyDiagnostic={root_reply_count:displayed,mounted:mounted.length,rendered:rendered.length,
      scoped_mounted:inScope.length,scoped_rendered_in_view:inScope.filter(a=>visible(a)&&withinScreen(a)).length,
      parsed:candidates.length,rejected:exclusions};
    return out("thread",{root:roots[0]||null,replies:candidates,href:location.href,scroll_y:window.scrollY,
      reply_diagnostic:replyDiagnostic,context_unconfirmed:0});
  }
  const handle=expected.handle;
  const relation=profileRelationship(handle);
  if(relation.status!=="relationship")return out(relation.status);
  if(relation.viewer_relationship==="following")return out("already_followed");
  const rows=cards.filter(c=>c.handle===handle&&!c.pinned&&!c.repost&&c.timestamp)
    .map(c=>({id:c.id,timestamp:c.timestamp,reply:!!c.peer,peer:c.peer}));
  if(expected.sortStep==="activity_scroll"){
    if(relation.uid!==expected.uid)return out("uid_unconfirmed");
    const from=window.scrollY;
    window.scrollBy({top:Math.max(350,Math.min(1050,Math.round(window.innerHeight*0.82))),behavior:"instant"});
    return out("activity_scroll_requested",{from,to:window.scrollY});
  }
  return out("profile",{uid:relation.uid,rows});
}
