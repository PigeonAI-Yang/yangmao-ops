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
  function readPermalink(packet) {
    const stop = pageStop();
    if (stop) return { stop };
    if (location.href !== packet.permalink) return { reason: "permalink_target_changed" };
    const own = (card, sel) => [...card.querySelectorAll(sel)].filter(n => n.closest('article[data-testid="tweet"]') === card && visible(n));
    const barItem = (card, sel) => {
      const item = own(card, sel)[0];
      return item ? { label: item.getAttribute("aria-label"), text: (item.innerText || "").trim() } : null;
    };
    const columns = [...document.querySelectorAll('[data-testid="primaryColumn"]')].filter(visible);
    if (columns.length !== 1) return { reason: "primary_column_unconfirmed" };
    const cards = [...columns[0].querySelectorAll('article[data-testid="tweet"]')].filter(visible);
    for (const card of cards) {
      const stamp = card.querySelector("time[datetime]");
      const link = stamp?.closest("a[href]")?.href;
      if (!link) continue;
      const m = /^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{15,20})/.exec(link);
      if (!m || m[2] !== packet.status_id) continue;
      if (m[1].toLowerCase() !== ACCOUNT.slice(1)) return { reason: "author_mismatch", detail: { found: m[1] } };
      // 互动栏:公开计数照实标注 public_bar;views/analytics 入口是作者可见的
      // 后台入口,只在确实存在时入账并标明来源,缺失带原因。
      const group = own(card, '[role="group"][aria-label]').find(n =>
        n.querySelector('[data-testid="reply"]') && n.querySelector('[data-testid="like"],[data-testid="unlike"]'));
      const analyticsAnchor = own(card, `a[href="/${ACCOUNT.slice(1)}/status/${packet.status_id}/analytics" i]`)[0] ||
        own(card, 'a[href$="/analytics"]')[0] || null;
      const engagementLabel = group?.getAttribute("aria-label") || null;
      // 媒体证据按已冻结的期望数读取；字段缺失时返回 null 让服务端保留待核，
      // 不把加载未完成或选择器未命中伪装成“纯文字”。
      const photos = own(card, '[data-testid="tweetPhoto"]');
      const imgs = photos.flatMap(photo => [...photo.querySelectorAll('img')]).filter(visible);
      const loadedImages = imgs.filter(img => img.complete && Number.isFinite(img.naturalWidth) && img.naturalWidth > 0
        && Number.isFinite(img.naturalHeight) && img.naturalHeight > 0);
      const media = {
        image_count: imgs.length,
        image_loaded: imgs.length > 0 && imgs.every(img => loadedImages.includes(img)),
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
      // 曝光:作者可见的 analytics 入口计数是后台读数(已验证口径)。
      // 读不到必须带原因,绝不用公开数字冒充后台。
      const analyticsLabel = analyticsAnchor ? { label: analyticsAnchor.getAttribute("aria-label"), text: (analyticsAnchor.innerText || "").trim() } : null;
      if (analyticsAnchor) {
        const views = metric(analyticsLabel);
        if (views.count !== null) {
          metrics.impressions = views.count;
          metrics.impressions_source = "analytics_link_visible_count";
        } else {
          metrics.impressions_unavailable = "analytics_link_without_count";
        }
        metrics.analytics_href = analyticsAnchor.href;
      } else {
        const found = engagementLabel && VIEW_COUNT.exec(engagementLabel);
        if (found) {
          const views = metric({ label: found[1] });
          if (views.count !== null) {
            metrics.impressions = views.count;
            metrics.impressions_source = "analytics_engagement_label";
          }
        }
        if (metrics.impressions === null && !metrics.impressions_unavailable) {
          metrics.impressions_unavailable = "analytics_entry_absent";
        }
      }
      return {
        permalink: packet.permalink, status_id: packet.status_id, author: ACCOUNT,
        published_at: stamp.dateTime || null,
        metrics, engagement_label: engagementLabel, readback: media,
        evidence: {
          bar_labels: {
            replies: barItem(card, '[data-testid="reply"]')?.label || null,
            likes: barItem(card, '[data-testid="like"],[data-testid="unlike"]')?.label || null,
          },
          media: media,
        },
      };
    }
    return { reason: "post_not_rendered" };
  }

  // analytics 详情页读取:DOM 形态无现行证据,按保守通则——只收可严格
  // 解析的曝光读数,其余以原文片段存证,绝不编造字段。
  function readAnalyticsDetail(packet) {
    const stop = pageStop();
    if (stop) return { stop };
    const path = location.pathname.replace(/\/$/, "");
    if (path !== `/${ACCOUNT.slice(1)}/status/${packet.status_id}/analytics`) {
      return { reason: "analytics_target_changed" };
    }
    const text = (document.querySelector("main")?.innerText || document.body?.innerText || "").slice(0, 4000);
    const re = /([\d.,\u202f]+\s*[kmb千萬万億亿]?)\s*(?:impressions?|曝光|次?展示)/gi;
    const hits = [];
    let m;
    while ((m = re.exec(text))) hits.push({ count: metric({ label: m[1] }).count, label: m[0].trim() });
    const unique = [...new Set(hits.filter(h => h.count !== null).map(h => h.count))];
    const impressions = unique.length === 1 ? unique[0] : null;
    return {
      status_id: packet.status_id,
      impressions,
      detail_state: impressions !== null ? "parsed" : hits.length ? "ambiguous" : "no_metric_text",
      excerpt: text.slice(0, 1200),
    };
  }

  globalThis.YangmaoPostMetrics = { readPermalink, readAnalyticsDetail, metric };
})();
