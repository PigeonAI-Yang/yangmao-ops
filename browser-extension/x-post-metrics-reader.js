(() => {
  const ACCOUNT = "@ymtuanlive";
  const PROFILE_PATH = "/ymtuanlive";
  const CARD_SEL = 'article[data-testid="tweet"],article';
  const STATUS_HREF_RE = /^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{15,20})(?:[?#].*)?$/;

  // 12-20 testid 灭绝重建：卡片域/正文/互动数启发式，与 x-lists.js 实证版同族。
  // article 即推文卡；引用推文是 div[role="link"] 容器（内含 /status/ 锚或
  // time），不是嵌套 article；互动数在 div[role="group"][aria-label] 中英
  // 双形态；正文取剥除 header 前缀后的最长叶子块。legacy testid 选择器全部
  // 保留为并联辅助证据，单锚失效降级不判死。

  const visible = el => el.getClientRects().length && !el.closest("[hidden]") && getComputedStyle(el).visibility === "visible";

  // 卡片内引用容器：role=link 且内含状态链接或时间元素才算引用卡——
  // 「Show more」类 role=link 不含二者,不误伤。
  function quoteRootsOf(card) {
    return [...card.querySelectorAll('div[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]')]
      .filter(el => el.querySelector('a[href*="/status/"]') || el.querySelector('time[datetime]') ||
        el.querySelector('[data-testid="tweetText"],[data-testid="quoteTweet"]'));
  }
  function inQuote(card, node) {
    const quotes = quoteRootsOf(card);
    const q = node.closest('div[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]');
    return Boolean(q && card.contains(q) && quotes.includes(q));
  }
  // own 域：属于本卡、且不在引用卡内、也不跨引用卡容器。
  function own(card, sel) {
    const quotes = quoteRootsOf(card);
    return [...card.querySelectorAll(sel)].filter(n =>
      n.closest('article') === card && !inQuote(card, n) &&
      !quotes.some(q => n !== q && n.contains(q)) && visible(n));
  }

  // snowflake 毫秒位：status_id 即发帖时刻唯一稳定证据。
  function snowflakeMs(sid) {
    if (!/^\d{15,20}$/.test(String(sid || ""))) return NaN;
    try {
      const ms = Number((BigInt(sid) >> 22n) + 1288834974657n);
      return Number.isFinite(ms) && ms >= 1288834974657 && ms <= Date.now() + 172800000 ? ms : NaN;
    } catch { return NaN; }
  }

  // 互动数 aria-label 解析（与 x-lists.js METRIC_RES 同表，中英双形态）。
  const METRIC_RES = {
    replies: [/(\d[\d.,]*\s*(?:万|千|百|億|亿)?)\s*条?\s*(?:回复|回覆)/, /(\d[\d.,]*\s*[KMBkmb]?)\s*repl(?:y|ies)\b/i],
    reposts: [/(\d[\d.,]*\s*(?:万|千|百)?)\s*次?\s*(?:转帖|转发|分享)/, /(\d[\d.,]*[KMBkmb]?)\s*(?:reposts?|retweets?|shares?)\b/i],
    likes: [/(\d[\d.,]*\s*(?:万|千|百)?)\s*次?\s*(?:点赞|喜欢|赞)/, /(\d[\d.,]*[KMBkmb]?)\s*likes?\b/i],
    bookmarks: [/(\d[\d.,]*\s*(?:万|千|百)?)\s*次?\s*(?:收藏|书签)/, /(\d[\d.,]*[KMBkmb]?)\s*bookmarks?\b/i],
    views: [/(\d[\d.,]*\s*(?:万|千|百|億|亿)?)\s*次?\s*(?:查看|浏览|观看)/, /(\d[\d.,]*[KMBkmb]?)\s*views?\b/i],
  };
  const parseGroupMetrics = aria => {
    const values = { replies: "", reposts: "", likes: "", bookmarks: "", views: "" };
    const detail = {};
    const s = String(aria || "");
    for (const key of Object.keys(METRIC_RES)) {
      for (const re of METRIC_RES[key]) {
        const m = s.match(re);
        if (m && m[1]) { values[key] = m[1].replace(/\s+/g, ""); detail[key] = m[0].trim(); break; }
      }
    }
    return { values, detail };
  };
  const METRIC_MULT = { k: 1e3, m: 1e6, b: 1e9, "千": 1e3, "百": 1e2, "万": 1e4, "萬": 1e4, "亿": 1e8, "億": 1e8 };
  function metricCount(raw) {
    const m = /([\d.,\u202f]+)\s*([kmb千百萬万億亿]?)/i.exec(String(raw || "").replace(/,/g, ""));
    if (!m) return null;
    const base = parseFloat(m[1].replace(/\u202f/g, ""));
    if (!Number.isFinite(base)) return null;
    return Math.round(base * (METRIC_MULT[(m[2] || "").toLowerCase()] ?? 1));
  }

  // 正文叶子块提取：剥除「显示名 @handle 日期 翻译行」header 前缀后取
  // 最长叶子块净文本（与 x-lists.js stripHeaderPrefix 同族正则）。
  const TEXT_NORM = s => String(s || "").replace(/\s+/g, " ").trim();
  const TRANSLATE_RE = /(翻译自|译自|显示原文|查看原文|translated from|show original|view original|show translation)/i;
  const CONTEXT_RE = /(转帖|转发|回复了|回复|推荐|推广|广告|retweet|repost|repl(?:y|ied)|recommend|promot|sponsor)/i;
  const DATE_LINE_RE = /^\s*(?:\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月\d{1,2}日|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?|\d{1,2}:\d{2}(?:\s*[APap]\.?[Mm]\.?)?|\d+\s*(?:秒|分钟|小时|天|周|个?月|年)前?|\d+\s*(?:secs?|mins?|hrs?|h|s|m|d|w|mo|y|days?)\s*(?:ago)?)(?=[\s\n]|$)/i;
  const HEAD_TAIL_RE = "(?:\\d{1,2}月|\\d{4}年|\\d+[:：]|\\d+\\s*(?:秒|分钟|小时|天|周)|翻译|译自|显示原文|查看原文|translat|show original|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
  const NAME_HANDLE_RE = new RegExp("^\\s*[^@\\n]{1,60}?[ \\t\\n]+@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+" + HEAD_TAIL_RE + ")", "i");
  const LONE_HANDLE_RE = new RegExp("^\\s*@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+" + HEAD_TAIL_RE + ")", "i");
  const stripHeaderPrefix = s => {
    const src = String(s || "");
    const hasSig = NAME_HANDLE_RE.test(src) || LONE_HANDLE_RE.test(src);
    if (!hasSig) return src.replace(/\s+/g, " ").trim();
    let out = src;
    for (let i = 0; i < 6; i++) {
      const before = out;
      out = out.replace(NAME_HANDLE_RE, "");
      out = out.replace(LONE_HANDLE_RE, "");
      out = out.replace(DATE_LINE_RE, "");
      out = out.replace(/^\s*(?:翻译自[^\n]{0,30}?显示原文|译自[^\n]{0,30}?显示原文|翻译自[^\n]{0,30}|译自[^\n]{0,30}|显示原文|查看原文|translated from[^\n]{0,40}?show original|show original|view original|show translation)(?=[\s\n]|$)/i, "");
      if (out === before) break;
    }
    return out.replace(/\s+/g, " ").trim();
  };
  function bodyTextOf(card) {
    const textOf = el => el ? (el.innerText || el.textContent || "") : "";
    const headerAnchor = card.querySelector('a[href*="/status/"] time, time[datetime]');
    const headerBlock = headerAnchor ? headerAnchor.closest("div") : null;
    const contextEl = [...card.querySelectorAll("div,span")].slice(0, 8).find(el => {
      const t = textOf(el).trim();
      return t.length > 0 && t.length <= 60 && CONTEXT_RE.test(t) &&
        !el.closest('a,button,[role="button"],[role="group"],[role="link"]');
    }) || null;
    const excluded = el => {
      if (el.closest('a,button,[role="button"],[role="link"],[role="group"],[role="progressbar"]')) return true;
      for (const box of [headerBlock, contextEl]) {
        if (box && (el === box || box.contains(el) || el.contains(box))) return true;
      }
      return false;
    };
    const raw = [...card.querySelectorAll("div,span")]
      .map(el => ({ el, text: excluded(el) ? "" : stripHeaderPrefix(textOf(el)) }))
      .filter(c => c.text && !(c.text.length <= 80 && TRANSLATE_RE.test(c.text)));
    const leaf = raw.filter(c => {
      for (const o of raw) { if (o.el !== c.el && c.el.contains(o.el)) return false; }
      return true;
    });
    const pool = (leaf.length ? leaf : raw).slice().sort((a, b) => b.text.length - a.text.length);
    const langPick = raw.filter(c => c.el.tagName === "DIV" && c.el.hasAttribute("lang"))
      .sort((a, b) => b.text.length - a.text.length)[0] ||
      pool.find(c => c.el.tagName === "DIV" && c.el.hasAttribute("lang"));
    const topLen = pool.length ? pool[0].text.length : 0;
    const picked = (langPick && langPick.text.length >= topLen * 0.5) ? langPick : (pool[0] || null);
    if (picked) return picked.text;
    // legacy tweetText 并联兜底
    const legacy = card.querySelector('[data-testid="tweetText"]');
    return legacy ? TEXT_NORM(legacy.innerText || legacy.textContent) : "";
  }

  // 主栏：legacy primaryColumn 优先，缺席时 main/[role=main] exactly-1。
  function mainColumn() {
    const legacy = [...document.querySelectorAll('[data-testid="primaryColumn"]')].filter(visible);
    if (legacy.length) return legacy.length === 1 ? legacy[0] : null;
    const mains = [...document.querySelectorAll('main,[role="main"]')].filter(visible);
    return mains.length === 1 ? mains[0] : null;
  }
  // 署名账号证明：nav/banner/header 内指向本号 profile 的可见锚。
  function signedAccountOk() {
    const scoped = [...document.querySelectorAll(
      'a[data-testid="AppTabBar_Profile_Link"],nav a[href],header a[href],[role="banner"] a[href],[role="navigation"] a[href]')].filter(visible);
    if (scoped.some(a => {
      try { return new URL(a.href).origin === "https://x.com" &&
        new URL(a.href).pathname.replace(/\/+$/, "").toLowerCase() === PROFILE_PATH; } catch { return false; }
    })) return true;
    // 弱兜底：页面任一可见 profile 锚（账号行/作者行也算）。
    return [...document.querySelectorAll("a[href]")].some(a => {
      try { return new URL(a.href).origin === "https://x.com" &&
        new URL(a.href).pathname.replace(/\/+$/, "").toLowerCase() === PROFILE_PATH && visible(a); } catch { return false; }
    });
  }

  const BOOKMARK_COUNT = /(\d[\d.,]*\s*[kmbKMB千百萬万億亿]?)\s*(?:Bookmarks?\b|书签|書籤|收藏)/i;
  const VIEW_COUNT = /(\d[\d.,]*\s*[kmbKMB千百萬万億亿]?)\s*(?:Views?\b|次?查看|次?观看|次?觀看|次?浏览|次?瀏覽|曝光)/i;

  // 页面级访问停点:与现役 inspect 同族的只读识别。
  function pageStop() {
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

  // 卡片内容核验：body 走叶子块启发式（空白归一双侧比对），
  // title 走 span/div/h1-h3/p 枚举——exactly 语义不变，找不到即不匹配。
  function matchesWork(card, lookup) {
    if (lookup.body) return TEXT_NORM(bodyTextOf(card)) === TEXT_NORM(lookup.body);
    const title = TEXT_NORM(lookup.title);
    return !!title && own(card, 'span,div,h1,h2,h3,p')
      .some(n => TEXT_NORM(n.innerText || n.textContent) === title);
  }

  function profileMatch(packet) {
    const stop = pageStop(); if (stop) return { stop };
    const profile = "https://x.com/ymtuanlive", title = packet.lookup?.title, intent = Date.parse(packet.lookup?.intent);
    if (location.href !== profile || !(title || packet.lookup?.body) || !Number.isFinite(intent)) return { reason: "profile_target_changed" };
    const main = mainColumn();
    if (!main) return { reason: "primary_column_unconfirmed" };
    const candidates = new Map();
    for (const card of [...main.querySelectorAll(CARD_SEL)].filter(visible)) {
      // 作者锚：卡内（引用域外）指向本号 profile 的可见锚。
      const authorLink = own(card, 'a[href]').some(a => {
        try { return new URL(a.href).origin === "https://x.com" &&
          new URL(a.href).pathname.replace(/\/+$/, "").toLowerCase() === PROFILE_PATH; } catch { return false; }
      });
      if (!authorLink) continue;
      if (!matchesWork(card, packet.lookup)) continue;
      // 永久链接：own 域内 /ymtuanlive/status/ 锚去重后必须唯一。
      const permalinks = [...new Set(own(card, 'a[href]').map(a => a.href)
        .filter(h => /^https:\/\/x\.com\/ymtuanlive\/status\/[1-9]\d{14,19}$/.test(h)))];
      if (permalinks.length !== 1) continue;
      const url = permalinks[0];
      const sid = url.split("/").pop();
      const postMs = snowflakeMs(sid);
      if (!Number.isFinite(postMs) || postMs < intent - 2000 || postMs > Date.now()) continue;
      const end = Date.parse(packet.lookup.expires_at);
      if (Number.isFinite(end) && postMs > end) continue;
      const stamp = own(card, 'a[href] time[datetime]')[0] || null;
      const domAt = stamp ? Date.parse(stamp.dateTime) : NaN;
      const at = Number.isFinite(domAt) ? domAt : postMs;
      if (at < intent - 60000 || at > Date.now() || Math.abs(at - postMs) >= 60000) continue;
      candidates.set(url, { url, ...(title ? { title } : { body: packet.lookup.body }), profile, account: ACCOUNT,
        published_at: stamp ? stamp.dateTime : new Date(postMs).toISOString() });
    }
    return candidates.size === 1 ? { match: [...candidates.values()][0] } : { reason: candidates.size ? "profile_match_ambiguous" : "post_not_rendered" };
  }

  function nextProfileScreen(packet) {
    const stop = pageStop(); if (stop) return { stop };
    if (location.href !== packet.lookup?.profile || !document.querySelector(CARD_SEL)) return { moved: false };
    const y = scrollY; scrollBy(0, Math.max(1, Math.floor(innerHeight * .85))); return { moved: y !== scrollY };
  }

  function readPermalink(packet) {
    const stop = pageStop();
    if (stop) return { stop };
    if (location.href !== packet.permalink) return { reason: "permalink_target_changed" };
    const columns = [...new Set([...document.querySelectorAll('[data-testid="primaryColumn"],main,[role="main"]')].filter(visible))];
    const shell = { primary_columns: columns.length, document_state: document.readyState, visibility: document.visibilityState };
    if (columns.length !== 1) return { reason: "primary_column_unconfirmed", detail: shell };
    const cards = [...columns[0].querySelectorAll(CARD_SEL)].filter(visible);
    let timestampLinks = 0;
    for (const card of cards) {
      // 卡片自身永久链接：优先 time[datetime] 后代锚（旧形态），
      // 缺席时 own 域 /status/ 锚唯一者兜底（12-20 新形态）。
      const statusHrefs = h => STATUS_HREF_RE.test(h);
      const timed = own(card, 'a[href]').filter(a => a.querySelector('time[datetime]') && statusHrefs(a.href));
      const timedHrefs = [...new Set(timed.map(a => a.href))];
      let permalink = null, stamp = null;
      if (timedHrefs.length === 1) {
        permalink = timedHrefs[0];
        stamp = timed.find(a => a.href === permalink)?.querySelector('time[datetime]') || null;
      } else {
        const allHrefs = [...new Set(own(card, 'a[href]').map(a => a.href).filter(statusHrefs))];
        if (allHrefs.length === 1) permalink = allHrefs[0];
      }
      if (!permalink) continue;
      const m = /^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{15,20})/.exec(permalink);
      if (!m || m[2] !== packet.status_id) continue;
      timestampLinks++;
      if (m[1].toLowerCase() !== ACCOUNT.slice(1)) return { reason: "author_mismatch", detail: { found: m[1] } };
      if (packet.lookup) {
        if (!matchesWork(card, packet.lookup)) return { reason: "work_content_mismatch" };
        const ms = snowflakeMs(m[2]);
        const intent = Date.parse(packet.lookup.intent), end = Date.parse(packet.lookup.expires_at);
        const domAt = stamp ? Date.parse(stamp.dateTime) : NaN;
        const at = Number.isFinite(domAt) ? domAt : ms;
        if (!Number.isFinite(intent) || !Number.isFinite(ms) || ms < intent - 2000 || ms > Date.now() ||
            (Number.isFinite(end) && ms > end) || (Number.isFinite(domAt) && Math.abs(domAt - ms) >= 60000) ||
            at < intent - 60000 || at > Date.now())
          return { reason: "work_time_mismatch" };
      }
      // 互动组：role=group aria-label 中英双形态解析（与 x-lists 同表），
      // 解析不出任何指标的组（视频组/翻译组）不算互动组。
      let engagementLabel = null, parsed = { replies: "", reposts: "", likes: "", bookmarks: "", views: "" }, parsedDetail = {};
      for (const g of own(card, '[role="group"][aria-label]')) {
        const aria = g.getAttribute("aria-label") || "";
        const p = parseGroupMetrics(aria);
        if (Object.values(p.values).some(v => v)) { engagementLabel = aria; parsed = p.values; parsedDetail = p.detail; break; }
      }
      // legacy testid 互动钮并联兜底（旧 DOM 形态）。
      const barItem = sel => {
        const item = own(card, sel)[0];
        return item ? { label: item.getAttribute("aria-label"), text: (item.innerText || "").trim() } : null;
      };
      const metricOf = (raw, legacySel, re) => {
        const direct = metricCount(raw);
        if (direct !== null) return direct;
        const item = barItem(legacySel);
        if (item) {
          const mm = re.exec(((item.label || "") + " " + (item.text || "")));
          if (mm) { const c = metricCount(mm[1]); if (c !== null) return c; }
        }
        return null;
      };
      const metrics = {
        replies: { count: metricOf(parsed.replies, '[data-testid="reply"]', /(\d[\d.,\u202f]+\s*[kmbKMB千百萬万億亿]?)\s*(?:条?|repl(?:y|ies))/i), label: parsedDetail.replies || parsed.replies || null, source: "public_bar" },
        reposts: { count: metricOf(parsed.reposts, '[data-testid="retweet"],[data-testid="unretweet"]', /(\d[\d.,\u202f]+\s*[kmbKMB千百萬万億亿]?)\s*(?:次?|reposts?|retweets?|shares?)/i), label: parsedDetail.reposts || parsed.reposts || null, source: "public_bar" },
        likes: { count: metricOf(parsed.likes, '[data-testid="like"],[data-testid="unlike"]', /(\d[\d.,\u202f]+\s*[kmbKMB千百萬万億亿]?)\s*(?:次?|likes?)/i), label: parsedDetail.likes || parsed.likes || null, source: "public_bar" },
        bookmarks: { count: metricOf(parsed.bookmarks, '[data-testid="bookmark"],[data-testid="removeBookmark"]', /(\d[\d.,\u202f]+\s*[kmbKMB千百萬万億亿]?)\s*(?:次?|bookmarks?|收藏|书签|書籤)/i), label: parsedDetail.bookmarks || parsed.bookmarks || null, source: "public_bar" },
        impressions: null, impressions_source: null, impressions_unavailable: null,
      };
      // 兜底：group aria 之外扫 own 域控件 aria-label/文本（中英）。
      if (metrics.replies.count === null || metrics.reposts.count === null ||
          metrics.likes.count === null || metrics.bookmarks.count === null) {
        const els = own(card, 'button,[role="button"],a[href],[role="link"]');
        for (const key of ["replies", "reposts", "likes", "bookmarks"]) {
          if (metrics[key].count !== null) continue;
          for (const el of els) {
            const s = ((el.getAttribute("aria-label") || "") + " " + (el.innerText || "")).trim();
            for (const re of METRIC_RES[key]) {
              const mm = s.match(re);
              if (mm && mm[1]) { const c = metricCount(mm[1]); if (c !== null) { metrics[key] = { count: c, label: mm[0].trim(), source: "public_bar" }; break; } }
            }
            if (metrics[key].count !== null) break;
          }
        }
      }
      if (metrics.bookmarks.count === null && engagementLabel) {
        const found = BOOKMARK_COUNT.exec(engagementLabel);
        if (found) metrics.bookmarks = { count: metricCount(found[1]), label: found[1], source: "public_bar_aria" };
      }
      const analyticsAnchor = own(card, "a[href]").find(a => a.href === packet.permalink + "/analytics") || null;
      if (!signedAccountOk()) return { reason: "signed_account_unconfirmed" };
      metrics.views = { count: analyticsAnchor ? metricCount(((analyticsAnchor.getAttribute("aria-label") || "") + " " + (analyticsAnchor.innerText || ""))) : metricCount(engagementLabel?.match(VIEW_COUNT)?.[1]), label: analyticsAnchor ? (analyticsAnchor.getAttribute("aria-label") || analyticsAnchor.innerText || "").trim() : (engagementLabel?.match(VIEW_COUNT)?.[0] || null), source: "public_bar" };
      metrics.analytics_href = analyticsAnchor?.href || null;
      metrics.impressions_unavailable = analyticsAnchor ? "analytics_detail_not_read" : "analytics_entry_absent";
      // 媒体证据只从目标原帖卡片读取；引用帖不计入（own 域已排除）。
      const imgs = own(card, 'img[src*="pbs.twimg.com/media/"],[data-testid="tweetPhoto"] img,video');
      const mediaImgs = imgs.filter(n => n.tagName === "IMG");
      const loaded = mediaImgs.filter(img => img.complete && Number.isFinite(img.naturalWidth) && img.naturalWidth > 0
        && Number.isFinite(img.naturalHeight) && img.naturalHeight > 0);
      const media = {
        image_count: mediaImgs.length,
        image_loaded: mediaImgs.length > 0 && mediaImgs.every(img => loaded.includes(img)),
        photo_count: mediaImgs.length,
        has_video: imgs.some(n => n.tagName === "VIDEO"),
      };
      return {
        permalink: packet.permalink, status_id: packet.status_id, author: ACCOUNT,
        published_at: stamp?.dateTime || (Number.isFinite(snowflakeMs(m[2])) ? new Date(snowflakeMs(m[2])).toISOString() : null),
        metrics, engagement_label: engagementLabel, readback: media,
        evidence: {
          account: ACCOUNT,
          media: media,
          bar_labels: {
            replies: parsedDetail.replies || null,
            likes: parsedDetail.likes || null,
          },
        },
      };
    }
    return { reason: "post_not_rendered", detail: { ...shell, visible_cards: cards.length, first_timestamp_links: timestampLinks } };
  }

  // The author's own analytics sheet, observed on the GLM post, not the
  // public engagement group behind it. Missing rows stay missing.
  function readAnalyticsDetail(packet) {
    const stop = pageStop(); if (stop) return { stop };
    if (location.href !== packet.permalink + "/analytics") return { reason: "analytics_target_changed" };
    const panels = [...document.querySelectorAll('[role=dialog]')].filter(visible);
    const sheet = panels.find(el => !panels.some(other => other !== el && el.contains(other)) &&
      /^(帖子分析|貼文分析|postanalytics)$/i.test((el.querySelector('h1,h2,[role=heading]')?.innerText || "").replace(/\s/g, "")));
    if (!sheet) {
      // 失败取证:抓不到面板时把页面实况如实带回,供诊断现网形态。
      const headings = [...document.querySelectorAll('h1,h2,[role=heading]')].filter(visible).slice(0, 12).map(el => ({ tag: el.tagName.toLowerCase(), text: (el.innerText || "").trim().slice(0, 60), in_dialog: !!el.closest('[role=dialog]') }));
      const bodyText = (document.body?.innerText || "");
      return { reason: "analytics_loading", detail: {
        url: location.href.slice(0, 160),
        dialog_count: panels.length,
        iframe_count: document.querySelectorAll("iframe").length,
        visibility: document.visibilityState,
        dialogs: panels.slice(0, 5).map(el => ({ heading: (el.querySelector('h1,h2,[role=heading]')?.innerText || "").trim().slice(0, 60), text_len: (el.innerText || "").length })),
        headings,
        has_placeholder: /此帖子尚无分析数据|no analytics data|尚無分析/i.test(bodyText),
        has_sheet_words: /展示量|Impressions|帖子分析|貼文分析/i.test(bodyText),
        main_excerpt: ((document.querySelector('main')?.innerText) || "").replace(/\s+/g, " ").slice(0, 300)
      } };
    }
    const labels = { impressions: ["展示量", "曝光量", "曝光次數", "Impressions"], engagements: ["参与", "Engagements"],
      detail_expands: ["详情展开", "Detail expands"], profile_visits: ["个人资料访问量", "Profile visits"],
      quotes: ["引用次数", "Quotes", "Quote posts"] };
    const numbers = {};
    const controls = 'article,button,[role=button],[hidden],[aria-hidden=true]';
    const fields = [...sheet.querySelectorAll('span,div,p,dt,dd,strong,b')].filter(el => visible(el) &&
      !el.closest(controls) && ![...el.children].some(c => c.textContent.trim() === el.innerText.trim()));
    for (const [key, names] of Object.entries(labels)) {
      const hits = fields.filter(el => names.includes(el.innerText.trim()));
      if (hits.length !== 1) continue;
      for (let box = hits[0].parentElement; box && box !== sheet; box = box.parentElement) {
        const tokens = [], nodes = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
        while (nodes.nextNode()) {
          const node = nodes.currentNode, s = node.textContent.trim(), el = node.parentElement;
          if (s && !hits[0].contains(node) && el && !el.closest(controls) && visible(el)) tokens.push(s);
        }
        if (!tokens.length) continue;
        if (tokens.length !== 1 || !/^(?:\d{1,3}(?:[,，]\d{3})+|\d+)$/.test(tokens[0])) break;
        const n = Number(tokens[0].replace(/[,，]/g, "")); if (Number.isSafeInteger(n)) numbers[key] = { count: n, label: hits[0].innerText.trim(), displayed: tokens[0], source: "analytics_detail_page" };
        break;
      }
    }
    return { backend_url: location.href, numbers, detail_state: numbers.impressions ? "observed" : "analytics_loading" };
  }

  function openAnalytics(packet) {
    const stop = pageStop(); if (stop) return { stop };
    if (location.href !== packet.permalink) return { reason: "permalink_target_changed" };
    const link = [...document.querySelectorAll('a[href]')].find(a => a.href === packet.permalink + "/analytics" && visible(a));
    if (!link) return { reason: "analytics_entry_absent" };
    link.click(); return { opened: true };
  }
  globalThis.YangmaoPostMetrics = { profileMatch, nextProfileScreen, readPermalink, readAnalyticsDetail, openAnalytics };
})();
