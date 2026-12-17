(() => {
  const ACCOUNT = "@ymtuanlive";

  // metric:已验证数字解析——k/m/b/千/万/萬/亿/億 倍率,逗号/句号/窄空格分隔。
  function metric(item) {
    if (!item) return { count: null, label: null };
    const label = (item.label || item.text || "").trim();
    const text = (item.text || "").trim();
    const source = label || text;
    const m = /([\d.,\u202f]+)\s*([kmb千萬万億亿]?)/i.exec(source.replace(/,/g, ""));
    if (!m) return { count: null, label: source || null };
    const base = parseFloat(m[1].replace(/\u202f/g, ""));
    if (!Number.isFinite(base)) return { count: null, label: source || null };
    const mult = { k: 1e3, m: 1e6, b: 1e9, "千": 1e3, "万": 1e4, "萬": 1e4, "亿": 1e8, "億": 1e8 }[(m[2] || "").toLowerCase()] ?? 1;
    return { count: Math.round(base * mult), label: source || null };
  }

  const BOOKMARK_COUNT = /([\d.,\u202f]+\s*[kmb千萬万億亿]?)\s*(?:Bookmarks?\b|书签|書籤|收藏)/i;
  const VIEW_COUNT = /([\d.,\u202f]+\s*[kmb千萬万億亿]?)\s*(?:Views?\b|次?查看|次?观看|次?觀看|次?浏览|次?瀏覽|曝光)/i;

  // 页面级访问停点:与现役 inspect 同族的只读识别。
  function pageStop() {
    const visible = el => el.getClientRects().length && !el.closest("[hidden]") && getComputedStyle(el).visibility === "visible";
    const notices = [...document.querySelectorAll('[role="alert"],[role="dialog"] h1,[role="dialog"] h2,main h1,main h2')]
      .filter(visible).map(el => (el.innerText || "").trim());
    const path = location.pathname.replace(/\/$/, "");
    if (/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path) || document.querySelector('input[autocomplete="current-password"]') ||
        notices.some(s => /^(sign in to x|log in to x|登录 x)[.!。]?$/i.test(s))) return "x_login_required";
    if (/^\/account\/access(?:\/|$)/.test(path) || document.querySelector('iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]') ||
        notices.some(s => /^(verify your identity|prove you are human|complete the security check|完成安全验证|验证你的身份)[.!。]?$/i.test(s))) return "x_captcha_required";
    if (notices.some(s => /^(too many requests|rate limit exceeded|请求过于频繁)[.!。]?$/i.test(s))) return "x_safety_cooldown";
    if (notices.some(s => /^(access denied|forbidden|访问被拒绝)[.!。]?$/i.test(s))) return "x_forbidden";
    return null;
  }

  const visible = el => el.getClientRects().length && !el.closest("[hidden]") && getComputedStyle(el).visibility === "visible";

  // 原帖页读取:锁定 permalink 与作者,提互动栏与 analytics 入口。
  // 返回 {reason} 表示页面尚未呈现目标帖或可分辨的失败;调用方按有界
  // 等待处理 not_rendered,其余立即如实交回。
  function matchesWork(card,lookup) {
    const own=n=>n.closest('article[data-testid="tweet"]')===card&&!n.closest('[data-testid="quoteTweet"]')&&!n.querySelector('[data-testid="quoteTweet"],article')&&visible(n);
    const text=s=>(s||"").replace(/\r\n/g,"\n").trim();
    if(lookup.body)return [...card.querySelectorAll('[data-testid="tweetText"]')].some(n=>own(n)&&text(n.innerText)===text(lookup.body));
    return !!lookup.title&&[...card.querySelectorAll('span,div,h1,h2,h3,p')].some(n=>own(n)&&text(n.innerText)===lookup.title);
  }
  function profileMatch(packet){
    const stop=pageStop();if(stop)return {stop};
    const profile="https://x.com/ymtuanlive",title=packet.lookup?.title,intent=Date.parse(packet.lookup?.intent);
    if(location.href!==profile||!(title||packet.lookup?.body)||!Number.isFinite(intent))return {reason:"profile_target_changed"};
    const main=document.querySelector('[data-testid="primaryColumn"]');
    if(!main||!visible(main))return {reason:"primary_column_unconfirmed"};
    const candidates=new Map();
    for(const card of [...main.querySelectorAll('article[data-testid="tweet"]')].filter(visible)){
      const own=n=>n.closest('article[data-testid="tweet"]')===card&&!n.closest('[data-testid="quoteTweet"]');
      if(![...card.querySelectorAll('[data-testid="User-Name"] a[href]')].some(a=>own(a)&&visible(a)&&a.href===profile))continue;
      if(!matchesWork(card,packet.lookup))continue;
      const stamps=[...card.querySelectorAll("a[href] time[datetime]")].filter(t=>own(t)&&visible(t));if(stamps.length!==1)continue;
      const url=stamps[0].closest("a").href,at=Date.parse(stamps[0].dateTime);
      if(!/^https:\/\/x\.com\/ymtuanlive\/status\/[1-9]\d{14,19}$/.test(url)||!Number.isFinite(at)||at<intent-60000||at>Date.now()||Number((BigInt(url.split("/").pop())>>22n)+1288834974657n)<intent-2000)continue;
      const postMs=Number((BigInt(url.split("/").pop())>>22n)+1288834974657n);
      const end=Date.parse(packet.lookup.expires_at);
      if(postMs>Date.now()||Number.isFinite(end)&&postMs>end||Math.abs(at-postMs)>=60000)continue;
      candidates.set(url,{url,...(title?{title}:{body:packet.lookup.body}),profile,account:ACCOUNT,published_at:stamps[0].dateTime});
    }
    return candidates.size===1?{match:[...candidates.values()][0]}:{reason:candidates.size?"profile_match_ambiguous":"post_not_rendered"};
  }
  function nextProfileScreen(packet) {
    const stop=pageStop();if(stop)return {stop};
    if(location.href!==packet.lookup?.profile||!document.querySelector('[data-testid="primaryColumn"] article[data-testid="tweet"]'))return {moved:false};
    const y=scrollY;scrollBy(0,Math.max(1,Math.floor(innerHeight*.85)));return {moved:y!==scrollY};
  }
  function readPermalink(packet) {
    const stop = pageStop();
    if (stop) return { stop };
    if (location.href !== packet.permalink) return { reason: "permalink_target_changed" };
    const own = (card, sel) => [...card.querySelectorAll(sel)].filter(n => n.closest('article[data-testid="tweet"]') === card && !n.closest('[data-testid="quoteTweet"]') && visible(n));
    const barItem = (card, sel) => {
      const item = own(card, sel)[0];
      return item ? { label: item.getAttribute("aria-label"), text: (item.innerText || "").trim() } : null;
    };
    const columns = [...document.querySelectorAll('[data-testid="primaryColumn"]')].filter(visible);
    const shell={primary_columns:columns.length,document_state:document.readyState,visibility:document.visibilityState};
    if (columns.length !== 1) return { reason: "primary_column_unconfirmed", detail:shell };
    const cards = [...columns[0].querySelectorAll('article[data-testid="tweet"]')].filter(visible);
    let timestampLinks=0;
    for (const card of cards) {
      const stamp = own(card,"time[datetime]")[0];
      const link = stamp?.closest("a[href]")?.href;
      if (!link) continue;
      timestampLinks++;
      const m = /^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{15,20})/.exec(link);
      if (!m || m[2] !== packet.status_id) continue;
      if (m[1].toLowerCase() !== ACCOUNT.slice(1)) return { reason: "author_mismatch", detail: { found: m[1] } };
      if(packet.lookup){
        if(!matchesWork(card,packet.lookup))return {reason:"work_content_mismatch"};
        const ms=Number((BigInt(m[2])>>22n)+1288834974657n),intent=Date.parse(packet.lookup.intent),end=Date.parse(packet.lookup.expires_at);
        if(!Number.isFinite(intent)||ms<intent-2000||ms>Date.now()||Number.isFinite(end)&&ms>end)return {reason:"work_time_mismatch"};
      }
      // 互动栏:公开计数照实标注 public_bar;views/analytics 入口是作者可见的
      // 后台入口,只在确实存在时入账并标明来源,缺失带原因。
      const group = own(card, '[role="group"][aria-label]').find(n =>
        n.querySelector('[data-testid="reply"]') && n.querySelector('[data-testid="like"],[data-testid="unlike"]'));
      const analyticsAnchor = own(card, "a[href]").find(a=>a.href===packet.permalink+"/analytics") || null;
      const engagementLabel = group?.getAttribute("aria-label") || null;
      // 媒体证据只从目标原帖卡片读取；引用帖不计入。缺字段时服务端保留待核，
      // 不把加载未完成或选择器未命中伪装成纯文字。
      const photos = own(card, '[data-testid="tweetPhoto"]');
      const imgs = photos.flatMap(photo => [...photo.querySelectorAll('img')]).filter(visible);
      const loaded = imgs.filter(img => img.complete && Number.isFinite(img.naturalWidth) && img.naturalWidth > 0
        && Number.isFinite(img.naturalHeight) && img.naturalHeight > 0);
      const media = {
        image_count: imgs.length,
        image_loaded: imgs.length > 0 && imgs.every(img => loaded.includes(img)),
        photo_count: photos.length,
      };
      const metrics = {
        replies: { ...metric(barItem(card, '[data-testid="reply"]')), source: "public_bar" },
        reposts: { ...metric(barItem(card, '[data-testid="retweet"],[data-testid="unretweet"]')), source: "public_bar" },
        likes: { ...metric(barItem(card, '[data-testid="like"],[data-testid="unlike"]')), source: "public_bar" },
        bookmarks: { ...metric(barItem(card, '[data-testid="bookmark"],[data-testid="removeBookmark"]')), source: "public_bar" },
        impressions: null, impressions_source: null, impressions_unavailable: null,
      };
      if (metrics.bookmarks.count === null && engagementLabel) {
        const found = BOOKMARK_COUNT.exec(engagementLabel);
        if (found) metrics.bookmarks = { ...metric({ label: found[1] }), source: "public_bar_aria" };
      }
      const profile = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
      if (!profile || profile.pathname.toLowerCase() !== "/" + ACCOUNT.slice(1))
        return {reason:"signed_account_unconfirmed"};
      metrics.views = {...metric(analyticsAnchor ? {label:analyticsAnchor.getAttribute("aria-label"),text:analyticsAnchor.innerText} :
        {label:engagementLabel?.match(VIEW_COUNT)?.[1]}),source:"public_bar"};
      metrics.analytics_href = analyticsAnchor?.href || null;
      metrics.impressions_unavailable = analyticsAnchor ? "analytics_detail_not_read" : "analytics_entry_absent";
      return {
        permalink: packet.permalink, status_id: packet.status_id, author: ACCOUNT,
        published_at: stamp.dateTime || null,
        metrics, engagement_label: engagementLabel, readback: media,
        evidence: {
          account: ACCOUNT,
          media: media,
          bar_labels: {
            replies: barItem(card, '[data-testid="reply"]')?.label || null,
            likes: barItem(card, '[data-testid="like"],[data-testid="unlike"]')?.label || null,
          },
        },
      };
    }
    return { reason: "post_not_rendered", detail:{...shell,visible_cards:cards.length,first_timestamp_links:timestampLinks} };
  }

  // The author's own analytics sheet, observed on the GLM post, not the
  // public engagement group behind it. Missing rows stay missing.
  function readAnalyticsDetail(packet) {
    const stop=pageStop(); if(stop)return {stop};
    if(location.href!==packet.permalink+"/analytics")return {reason:"analytics_target_changed"};
    const panels=[...document.querySelectorAll('[role=dialog]')].filter(visible);
    const sheet=panels.find(el=>!panels.some(other=>other!==el&&el.contains(other)) &&
      /^(帖子分析|貼文分析|postanalytics)$/i.test((el.querySelector('h1,h2,[role=heading]')?.innerText||"").replace(/\s/g,"")));
    if(!sheet){
      // 失败取证:抓不到面板时把页面实况如实带回,供诊断现网形态。
      const headings=[...document.querySelectorAll('h1,h2,[role=heading]')].filter(visible).slice(0,12).map(el=>({tag:el.tagName.toLowerCase(),text:(el.innerText||"").trim().slice(0,60),in_dialog:!!el.closest('[role=dialog]')}));
      const bodyText=(document.body?.innerText||"");
      return {reason:"analytics_loading",detail:{
        url:location.href.slice(0,160),
        dialog_count:panels.length,
        iframe_count:document.querySelectorAll("iframe").length,
        visibility:document.visibilityState,
        dialogs:panels.slice(0,5).map(el=>({heading:(el.querySelector('h1,h2,[role=heading]')?.innerText||"").trim().slice(0,60),text_len:(el.innerText||"").length})),
        headings,
        has_placeholder:/此帖子尚无分析数据|no analytics data|尚無分析/i.test(bodyText),
        has_sheet_words:/展示量|Impressions|帖子分析|貼文分析/i.test(bodyText),
        main_excerpt:((document.querySelector('main')?.innerText)||"").replace(/\s+/g," ").slice(0,300)
      }};
    }
    const labels={impressions:["展示量","曝光量","曝光次數","Impressions"], engagements:["参与","Engagements"],
      detail_expands:["详情展开","Detail expands"], profile_visits:["个人资料访问量","Profile visits"],
      quotes:["引用次数","Quotes","Quote posts"]};
    const numbers={};
    const controls='article,button,[role=button],[hidden],[aria-hidden=true]';
    const fields=[...sheet.querySelectorAll('span,div,p,dt,dd,strong,b')].filter(el=>visible(el) &&
      !el.closest(controls) && ![...el.children].some(c=>c.textContent.trim()===el.innerText.trim()));
    for(const [key,names] of Object.entries(labels)){
      const hits=fields.filter(el=>names.includes(el.innerText.trim()));
      if(hits.length!==1)continue;
      for(let box=hits[0].parentElement;box&&box!==sheet;box=box.parentElement){
        const tokens=[],nodes=document.createTreeWalker(box,NodeFilter.SHOW_TEXT);
        while(nodes.nextNode()){
          const node=nodes.currentNode,s=node.textContent.trim(),el=node.parentElement;
          if(s&&!hits[0].contains(node)&&el&&!el.closest(controls)&&visible(el))tokens.push(s);
        }
        if(!tokens.length)continue;
        if(tokens.length!==1||!/^(?:\d{1,3}(?:[,，]\d{3})+|\d+)$/.test(tokens[0]))break;
        const n=Number(tokens[0].replace(/[,，]/g,"")); if(Number.isSafeInteger(n)) numbers[key]={count:n,label:hits[0].innerText.trim(),displayed:tokens[0],source:"analytics_detail_page"};
        break;
      }
    }
    return {backend_url:location.href,numbers,detail_state:numbers.impressions?"observed":"analytics_loading"};
  }

  function openAnalytics(packet){
    const stop=pageStop();if(stop)return {stop};
    if(location.href!==packet.permalink)return {reason:"permalink_target_changed"};
    const link=[...document.querySelectorAll('a[href]')].find(a=>a.href===packet.permalink+"/analytics"&&visible(a));
    if(!link)return {reason:"analytics_entry_absent"};
    link.click(); return {opened:true};
  }
  globalThis.YangmaoPostMetrics={profileMatch,nextProfileScreen,readPermalink,readAnalyticsDetail,openAnalytics};
})();
