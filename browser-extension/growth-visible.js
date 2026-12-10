async function chromeGrowthVisible(expected) {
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
  // XHR 二期的轻量表面核验：只证明账号、页面与停点，不证明回复区水合与排序——
  // 那两件事已由 api_scan 的证据域整体接管。原帖存在与否由 API 的 focal 条目证明。
  if(expected.mode==="surface"){
    return out("surface",{href:location.href,visibility:document.visibilityState});
  }
  function profileRelationship(handle) {
    const feed='article,[data-testid="tweet"],[data-testid="UserCell"]';
    const identities=all(column,'[data-testid="UserName"]').filter(e=>!e.closest(feed));
    if(identities.length!==1||!all(identities[0],'[dir="ltr"]').some(e=>text(e).toLowerCase()==="@"+handle))
      return {status:"profile_unconfirmed"};
    for(let box=identities[0].parentElement;box&&box!==column;box=box.parentElement){
      if(box.querySelector(feed))break;
      const anchors=all(box,'a[href]').map(e=>route(e)?.toLowerCase());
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
    // instant 写入是同步的，但布局递交有一帧以内的延迟余地；
    // 短等后二次采样。两次都没动才是真的没动（到顶/到底/冻结）。
    let to=window.scrollY;
    if(Math.abs(to-from)<1){
      await new Promise(resolve=>setTimeout(resolve,120));
      to=window.scrollY;
    }
    if(Math.abs(to-from)<1){
      // 第二次尝试：绝对定位写（个别文档 scrollBy 被平台拦时 scrollTo 仍生效）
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
    const empty=all(column,'[data-testid="emptyState"]').some(e=>
      all(e,'h1,h2,[role="heading"],[data-testid="emptyStateHeader"]').some(h=>
        /^(?:No posts yet|还没有帖子|還沒有貼文|暂无帖子|暫無貼文)[.!。]?$/i.test(text(h))));
    return {offset:window.scrollY,bottom,at_bottom:bottom!==null&&bottom-window.scrollY<=2,busy,empty};
  }
  function profileActivityRows(articles, handle) {
    const connector = (article, direction) => {
        const avatar = article.querySelector('[data-testid="Tweet-User-Avatar"]');
        const lane = avatar?.parentElement;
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
    const rows = articles.map(article => {
    const outsideContent = el => !el.closest(
        '[data-testid="tweetText"], [data-testid="quoteTweet"], [role="link"] [data-testid="card.wrapper"]');
    const author = [...article.querySelectorAll('[data-testid="User-Name"]')].find(outsideContent);
    const timestamp = author?.querySelector('time[datetime]');
    const link = timestamp?.closest('a[href]');
    const match = link?.getAttribute('href')?.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)$/);
    if (!match) return null;
    const contexts = [...article.querySelectorAll('[data-testid="socialContext"]')]
        .filter(outsideContent).map(el => (el.innerText || '').trim());
    if (contexts.some(text => /^(?:Pinned|置顶|已置顶|已置頂)$/i.test(text))) return null;
    const repost = contexts.some(text => /\breposted$|转发了|轉發了|已转发|已轉發/i.test(text));
    const replyPeer = el => {
        if (!outsideContent(el) || !el.getClientRects().length || el.closest('[data-testid="User-Name"]')) return null;
        const text = (el.innerText || '').trim();
        if (!/^(?:Replying to\s+|正在回复|正在回覆|回复给|回覆給|回复\s*@|回覆\s*@)/i.test(text)) return null;
        for (const a of el.querySelectorAll('a[href]')) {
            const peer = a.getAttribute('href')?.match(/^\/([A-Za-z0-9_]{1,15})$/)?.[1].toLowerCase();
            if (peer && peer !== handle && (a.innerText || '').trim().toLowerCase() === '@' + peer) return peer;
        }
        return null;
    };
    const labels = article.querySelectorAll('[data-testid="replyingTo"], div:has(> a[href]), span:has(> a[href])');
    return {
        article, author: match[1].toLowerCase(), id: match[2],
        timestamp: timestamp.getAttribute('datetime'),
        explicitPeer: [...labels].map(replyPeer).find(Boolean), repost,
    };
    });
    return rows.flatMap((row, index) => {
        if (!row || (row.author !== handle && !row.repost)) return [];
        const bounds=row.article.getBoundingClientRect();
        if(bounds.bottom<=0||bounds.top>=window.innerHeight)return [];
        const parent = rows[index - 1];
        let connected = false;
        if (!row.repost && !row.explicitPeer && parent && parent.author !== handle && !parent.repost) {
            const upper = connector(parent.article, 'down');
            const lower = connector(row.article, 'up');
            const avatar = row.article.querySelector('[data-testid="Tweet-User-Avatar"]')?.getBoundingClientRect();
            const top = row.article.getBoundingClientRect().top;
            // X can omit the upper segment of the reply row. The previous
            // row's line still reaches the boundary in the same avatar lane.
            const continued = upper && avatar && Math.abs(upper.edge - top) <= 3 &&
                Math.abs(upper.x - (avatar.x + avatar.width / 2)) <= 4 &&
                Date.parse(parent.timestamp) <= Date.parse(row.timestamp);
            connected = Boolean(continued && (!lower || (upper.paint === lower.paint &&
                Math.abs(upper.x - lower.x) <= 2)));
        }
        const peer = row.repost ? null : row.explicitPeer || (connected ? parent.author : null);
        return [{id: row.id, timestamp: row.timestamp, reply: Boolean(peer), peer, repost: row.repost}];
    });
  }
  if(expected.mode==="relationship"){
    const {status,...observation}=profileRelationship(expected.handle);
    return out(status,observation);
  }
  const mounted=[...column.querySelectorAll("article")].filter(a=>!a.parentElement.closest("article"));
  const rendered=mounted.filter(visible);
  // item 244 DOM 滚动路径退役（CTO msg_8816041706e0 捆绑批次）：home 批的供给
  // 已由 shadow 水合捕获全量接管（54/54 批 entries_total 恒 37 证实 hidden 滚动
  // 分页物理不可能），DOM 卡片提取与视口过滤不再承担任何生产职责。检测锚从
  // 渲染卡片切到 selected_feed 标签+article 挂载计数——前者证明身在 home 时间线，
  // 后者证明首屏水合已递交；两格都有界、冻结面无关（selected_feed 在渲染冻结时
  // 仍可靠，正是 hidden 形态下唯一诚实的在页证据）。
  if(expected.mode==="home"){
    const selection=all(column,'[role="tab"][aria-selected="true"]').map(name)
      .flatMap(label=>/^(?:For you|为你推荐|為你推薦)$/i.test(label)?["for_you"]:
        /^(?:Following|正在关注|正在關注|关注中|關注中)$/i.test(label)?["following"]:[]);
    const selectedFeed=selection.length===1?selection[0]:null;
    if(!selectedFeed)return out("page_unconfirmed");
    if(!mounted.length||!rendered.length)return out("loading");
    return out("home",{selected_feed:selectedFeed,article_count:mounted.length});
  }
  if(expected.mode==="profile"){
    const handle=expected.handle;
    const relation=profileRelationship(handle);
    if(relation.status!=="relationship")return out(relation.status);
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
    const times=all(article,'time[datetime]').filter(outside);
    const p=headerStatus[0]||(times.length===1?route(times[0].closest('a[href]')):null);
    const found=p?.match(statusLink);
    if(!found)return reject("permalink");
    const ownTimes=[...new Set(times.filter(t=>route(t.closest('a[href]'))===p)
      .map(t=>t.getAttribute("datetime")).filter(Boolean))];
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
    return [{path:p,handle:found[1].toLowerCase(),id:found[2],timestamp:ownTimes.length===1?ownTimes[0]:null,
      text:body.length===1?text(body[0]).slice(0,2000):"",
      verified:all(authors[0],'[data-testid="icon-verified"]').length===1,
      pinned:context.some(s=>/^(Pinned|置顶|已置顶|已置頂)$/i.test(s)),
      repost:context.some(s=>/\breposted$|转发了|轉發了|已转发|已轉發/i.test(s)),peer}];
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
    const group=e=>!e.closest('[role="menu"],[role="listbox"],[role="dialog"],[data-testid="tweetText"],'+quoteCard)&&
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
    // The root can leave the virtual list. Keep its already-proven order only
    // in the same document/URL with a visible reply overlapping the last page.
    const continuedSort=!roots.length&&continuation&&overlap>=0&&menuClosed&&!localSort.length;
    if(!activeLatest&&!labeledLatest&&!continuedSort){
      const choices=menu?all(menu,'[role="menuitem"],[role="menuitemradio"],[role="option"],button')
        .filter(e=>enabled(e)&&latest.test(sortName(e))):[];
      const direct=menuClosed?localSort.filter(e=>e.getAttribute("role")==="tab"&&enabled(e)&&
        state(e,"false")&&latest.test(sortName(e))):[];
      const option=choices.length===1?choices[0]:direct.length===1?direct[0]:null;
      // Bounded control evidence. The broader selector is observed only; it
      // never supplies a control to click or satisfies selected-sort checks.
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
    const replyButton=rootArticle?one(rootArticle,'[data-testid="reply"]'):null;
    const labels=replyButton?[...new Set([name(replyButton),text(replyButton)])]:[];
    const counts=labels.flatMap(label=>{
      const match=/^([0-9,]+)\s*(?:repl(?:y|ies)|(?:条\s*)?(?:回复|回覆|回復))(?:[.。\s,，]|$)/i.exec(label)
        ||/^(?:回复|回覆|回復)\s*[:：]?\s*([0-9,]+)(?:[.。\s,，]|$)/.exec(label)
        ||/^([0-9,]+)$/.exec(label);
      if(!match)return [];
      const n=Number(match[1].replace(/,/g,""));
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
    const cell=floor?.closest('[data-testid="cellInnerDiv"]');
    const lane=cell?.parentElement;
    let stream=null;
    for(let e=floor?.parentElement;e&&column.contains(e);e=e.parentElement){
      if(conversation(e)){stream=e;break;}
    }
    const replySignal=selector=>Boolean(floor)&&all(stream||lane||column,selector).some(e=>{
      if(e.closest('article,aside,nav,[role="complementary"],[role="dialog"],[data-testid="card.wrapper"]')||
         !(floor.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING))return false;
      const section=e.closest('[role="region"],section[aria-label],section[aria-labelledby]');
      if(section&&!section.contains(floor)&&!conversation(section))return false;
      if(stream)return true;
      const row=e.closest('[data-testid="cellInnerDiv"]');
      return Boolean(row&&row!==cell&&row.parentElement===lane&&!row.querySelector("article"));
    });
    const replyDiagnostic={root_reply_count:displayed,mounted:mounted.length,rendered:rendered.length,
      scoped_mounted:inScope.length,scoped_rendered_in_view:inScope.filter(a=>visible(a)&&withinScreen(a)).length,
      parsed:candidates.length,rejected:exclusions,root_reply_label:displayed===null?null:counts[0].label.slice(0,100),
      scroll_y:window.scrollY,scrollable_ancestor:scrollAncestor,document_visibility:document.visibilityState,
      reply_region_busy:replySignal('[role="progressbar"],[aria-busy="true"]'),
      reply_region_error:replySignal('[data-testid="error-detail"]')};
    return out("thread",{root:roots[0]||null,replies:candidates,href:location.href,scroll_y:window.scrollY,
      reply_diagnostic:replyDiagnostic,context_unconfirmed:0});
  }
  return out("wrong_page");
}
