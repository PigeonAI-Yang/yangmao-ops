// 论坛/Reddit 受管 Chrome 只读采集的页面内提取器。函数必须自包含：
// chrome.scripting 会把 extractInPage 序列化进目标页面执行，不能引用后台作用域。
(() => {
  function extractInPage(kind, mode) {
    const abs = value => {
      try { return new URL(value, location.href).href; } catch { return null; }
    };
    const clean = value => String(value || "").replace(/\s+/g, " ").trim();
    const text = el => clean(el && (el.innerText || el.textContent));
    const firstText = (root, selector) => {
      if (!root || !root.querySelectorAll) return null;
      for (const el of root.querySelectorAll(selector)) {
        const value = text(el);
        if (value) return value;
      }
      return null;
    };
    const attr = (el, name) => el && el.getAttribute ? el.getAttribute(name) : null;
    const iso = value => {
      if (!value) return null;
      const ms = Date.parse(value);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    };
    const relative = value => {
      const raw = clean(value).toLowerCase();
      if (!raw) return null;
      let m = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(raw);
      if (m) {
        const now = new Date();
        const year = m[1] ? Number(m[1]) : now.getFullYear();
        const at = new Date(year, Number(m[2]) - 1, Number(m[3]));
        if (!m[1] && at.getTime() > now.getTime() + 86400000) at.setFullYear(year - 1);
        return at.toISOString();
      }
      m = /^(昨天|今天)(?:\s*(\d{1,2}):(\d{2}))?/.exec(raw);
      if (m) {
        const at = new Date();
        if (m[1] === "昨天") at.setDate(at.getDate() - 1);
        if (m[2]) at.setHours(Number(m[2]), Number(m[3]), 0, 0);
        return at.toISOString();
      }
      m = /(\d+)\s*(秒|分钟|小时|天|周|个月|月)前?/.exec(raw) ||
        /(\d+)\s*(second|minute|hour|day|week|month)s?\s+ago/.exec(raw);
      if (!m) return null;
      const n = Number(m[1]);
      const unit = m[2];
      const scale = unit === "秒" || unit.startsWith("second") ? 1000 :
        unit === "分钟" || unit.startsWith("minute") ? 60000 :
        unit === "小时" || unit.startsWith("hour") ? 3600000 :
        unit === "天" || unit.startsWith("day") ? 86400000 :
        unit === "周" || unit.startsWith("week") ? 604800000 : 2592000000;
      return new Date(Date.now() - n * scale).toISOString();
    };
    const firstTime = root => {
      const el = root.querySelector("time[datetime], time[title], span[title], .ago[title], [data-time]");
      const dataTime = attr(el, "data-time");
      const dataMs = dataTime && /^\d{10,13}$/.test(dataTime) ? Number(dataTime) : null;
      return (dataMs ? new Date(dataMs).toISOString() : null) || iso(attr(el, "datetime") || attr(el, "title")) || relative(text(el));
    };
    const visibleStop = () => {
      const body = clean(document.body && document.body.innerText).slice(0, 1600);
      const evidence = `${clean(document.title)} ${body}`.trim();
      const lower = evidence.toLowerCase();
      const href = location.href;
      let status = null;
      try {status = performance.getEntriesByType("navigation")[0]?.responseStatus || null;} catch {}
      const publicContent = document.querySelector &&
        document.querySelector("shreddit-post,tr.topic-list-item,.topic-list-item,div.cell.item,#topic,.topic_content,.markdown_body,.reply_content");
      if (!publicContent && /log in|sign in|登录|登陆/.test(lower) && /sign up|注册|continue/.test(lower) && evidence.length < 900)
        return {reason: "login", text_head: evidence.slice(0, 240), href};
      const strongChallenge = /verify you are human|prove your humanity|blocked by network security|are you a robot|unusual traffic|just a moment/.test(lower);
      const softChallenge = /captcha|请稍候|安全验证|验证码/.test(lower);
      if (strongChallenge || (softChallenge && evidence.length < 1200))
        return {reason: "challenge", text_head: evidence.slice(0, 240), href};
      if (status === 429 || /rate limit|too many requests|请求过于频繁|稍后再试/.test(lower))
        return {reason: "rate_limit", text_head: evidence.slice(0, 240), href};
      if ((status === 401 || status === 403 || /^403|forbidden|access denied|拒绝访问/.test(lower)) && evidence.length < 900)
        return {reason: "forbidden", text_head: evidence.slice(0, 240), href};
      return null;
    };
    const base = {
      page_kind: mode,
      url: location.href,
      final_url: location.href,
      title: clean(document.title),
      observed_at: new Date().toISOString(),
      visibility: document.visibilityState,
      http_status: (() => {try {const nav = performance.getEntriesByType("navigation")[0]; return nav && nav.responseStatus || null;} catch {return null;}})(),
      stop: visibleStop(),
    };
    if (base.stop) return base;

    if (kind === "reddit") {
      const postFrom = el => {
        const permalink = attr(el, "permalink") ||
          (el.querySelector("a[href*='/comments/']") && attr(el.querySelector("a[href*='/comments/']"), "href"));
        const url = abs(permalink);
        const title = attr(el, "post-title") || text(el.querySelector("h1,h2,h3,a[slot='title'],a[data-click-id='body']"));
        const created = iso(attr(el, "created-timestamp") || attr(el, "created")) || firstTime(el);
        const author = clean(attr(el, "author") || text(el.querySelector("[slot='author'],a[href^='/user/'],a[href^='/u/']"))).replace(/^u\//, "");
        const comments = Number(attr(el, "comment-count") || attr(el, "comments") || 0);
        const score = Number(attr(el, "score") || 0);
        return url && title ? {url, title, author, active_at: created, reported_replies: Number.isFinite(comments) ? comments : null,
          score: Number.isFinite(score) ? score : null, excerpt: text(el).slice(0, 500)} : null;
      };
      let posts = [...document.querySelectorAll("shreddit-post")].map(postFrom).filter(Boolean);
      if (!posts.length) {
        const seen = new Set();
        posts = [...document.querySelectorAll("a[href*='/comments/']")].map(a => {
          const url = abs(attr(a, "href"));
          if (!url || seen.has(url)) return null;
          seen.add(url);
          const root = a.closest("article,div[data-testid='post-container'],div") || a;
          return {url, title: text(a) || text(root.querySelector("h1,h2,h3")), active_at: firstTime(root),
            author: null, reported_replies: null, score: null, excerpt: text(root).slice(0, 500)};
        }).filter(p => p && p.title);
      }
      if (mode === "listing") {
        base.posts = posts;
        base.item_count = posts.length;
        return base;
      }
      const first = posts[0] || null;
      const comments = [...document.querySelectorAll("shreddit-comment")].slice(0, 30).map(el => ({
        author: clean(attr(el, "author") || text(el.querySelector("a[href^='/user/'],a[href^='/u/']"))).replace(/^u\//, ""),
        active_at: iso(attr(el, "created-timestamp")) || firstTime(el),
        body: text(el.querySelector("[slot='comment'],div[id$='comment-rtjson-content'],div.md")) || text(el).slice(0, 1600),
      })).filter(c => c.body);
      base.post = first || {
        url: location.href,
        title: text(document.querySelector("h1")) || clean(document.title),
        active_at: firstTime(document.body), author: null, reported_replies: null, score: null,
      };
      const postRoot = document.querySelector("shreddit-post") || document.body;
      base.body = text(document.querySelector("shreddit-post [slot='text-body'],div[data-testid='post-container'] div.md,div.md")) ||
        (first && first.excerpt) || "";
      base.links = [...postRoot.querySelectorAll("a[href]")].map(a => abs(attr(a, "href"))).filter(Boolean).slice(0, 80);
      base.media = [...postRoot.querySelectorAll("img[src],video[src],source[src]")].map(el => abs(attr(el, "src"))).filter(Boolean).slice(0, 40);
      base.body_truncated = base.body.length >= 1500;
      base.replies = comments;
      base.visible_replies = comments.length;
      return base;
    }

    const host = location.hostname;
    const linux = host.endsWith("linux.do");
    const v2ex = host.endsWith("v2ex.com");
    const topicLink = row => {
      const selectors = linux ?
        ["a.title", "a.raw-link", "a[href*='/t/topic/']", "a[href^='/t/']"] :
        ["a.topic-link", "span.item_title a", "a[href^='/t/']"];
      for (const sel of selectors) {
        const a = row.querySelector(sel);
        if (a && abs(attr(a, "href"))) return a;
      }
      return null;
    };
    const forumItem = row => {
      const a = topicLink(row);
      if (!a) return null;
      const url = abs(attr(a, "href"));
      const countText = text(row.querySelector(".replies,.count_livid,a.count_livid,.posts-map,.number"));
      const countMatch = /(\d+)/.exec(countText || "");
      const timeText = text(row.querySelector("span.small.fade,td.last-updated,td.activity,.activity"));
      return {
        url: url && url.split("#")[0],
        title: text(a),
        author: text(row.querySelector(".author,.topic-meta-data--user-link,a[href^='/u/'],a[href^='/member/']")) || null,
        active_at: firstTime(row) || relative(timeText),
        active_text: timeText || null,
        reported_replies: countMatch ? Number(countMatch[1]) : null,
      };
    };
    if (mode === "listing") {
      const selectors = linux ? ["tr.topic-list-item", ".topic-list-item"] :
        v2ex ? ["div.cell.item", "div.cell"] : ["tr.topic-list-item", "div.cell.item"];
      const rows = selectors.flatMap(sel => [...document.querySelectorAll(sel)]);
      const seen = new Set();
      const items = rows.map(forumItem).filter(item => {
        if (!item || !item.title || seen.has(item.url)) return false;
        seen.add(item.url);
        return true;
      });
      let nextUrl = null;
      const candidates = [...document.querySelectorAll("a[href]")];
      const labelNext = candidates.find(a => /下一页|next|›|»/i.test(text(a)) && /[?&](?:p|page)=/.test(attr(a, "href") || ""));
      if (labelNext) nextUrl = abs(attr(labelNext, "href"));
      if (!nextUrl) {
        const current = new URL(location.href);
        const key = v2ex ? "p" : "page";
        const currentPage = Number(current.searchParams.get(key) || "1");
        const numeric = candidates.map(a => {
          try {
            const u = new URL(attr(a, "href"), location.href);
            return {text: text(a), url: u.href, page: Number(u.searchParams.get(key) || "0")};
          } catch { return null; }
        }).find(x => x && x.page === currentPage + 1 && /^\d+$/.test(x.text));
        if (numeric) nextUrl = numeric.url;
      }
      base.items = items;
      base.item_count = items.length;
      base.next_url = nextUrl && nextUrl.split("#")[0];
      return base;
    }

    const contentRoot = document.querySelector(
      linux ? "#topic,.topic-post,.topic-body,article" : "#Main .topic,.box .topic_content,#Main,article") || document.body;
    const bodyEl = document.querySelector(
      linux ? "#post_1 .cooked,article[data-post-number='1'] .cooked,.topic-post:first-child .cooked,.cooked,.topic-post .post,.post" :
        ".topic_content,.cell .markdown_body,.reply_content,article") || contentRoot;
    const postScope = linux && bodyEl.closest ? (bodyEl.closest(".topic-post") || document.querySelector("#post_1,.topic-post") || document) : document;
    const authorSelector = linux ? ".names .username,a[href^='/u/']" : ".creator a,a[href^='/u/'],a[href^='/member/'],.header small.gray a";
    const replyAuthorSelector = linux ? ".names .username,a[href^='/u/']" : ".creator a,a[href^='/u/'],a[href^='/member/'],.dark";
    const replyEls = [...document.querySelectorAll(
      linux ? ".topic-post:not(:first-child)" : ".cell[id^='r_'],div[id^='r_'][data-reply-id],.doc_comments .cell")];
    const seenReplies = new Set();
    const replies = replyEls.slice(0, 40).map(el => ({
      id: attr(el, "data-reply-id") || attr(el, "id") || null,
      author: firstText(el, replyAuthorSelector),
      active_at: firstTime(el) || relative(text(el.querySelector(".fade.small,.ago"))),
      body: text(el.querySelector(".cooked,.post,.reply_content,.markdown_body")) || text(el).slice(0, 1600),
    })).filter(r => {
      const key = `${r.author || ""}|${r.active_at || ""}|${r.body}`;
      if (!r.body || seenReplies.has(key)) return false;
      seenReplies.add(key);
      return true;
    });
    base.topic = {
      url: location.href,
      title: text(document.querySelector("h1,.topic-title,.header .item_title")) || clean(document.title),
      author: firstText(postScope, authorSelector),
      active_at: firstTime(document.body),
    };
    base.body = text(bodyEl).slice(0, 12000);
    base.links = [...bodyEl.querySelectorAll("a[href]")].map(a => abs(attr(a, "href"))).filter(Boolean).slice(0, 80);
    base.media = [...bodyEl.querySelectorAll("img[src]")].map(img => abs(attr(img, "src"))).filter(Boolean).slice(0, 40);
    base.body_truncated = text(bodyEl).length > base.body.length;
    base.replies = replies;
    base.visible_replies = replies.length;
    return base;
  }

  async function expandInPage(kind, startMs, maxRounds, stepMs = 900) {
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const count = () => kind === "reddit" ?
      document.querySelectorAll("shreddit-post").length :
      document.querySelectorAll("tr.topic-list-item,.topic-list-item").length;
    const parseTime = value => {
      const raw = String(value || "").trim();
      if (!raw) return null;
      if (/^\d{10,13}$/.test(raw)) {
        const numeric = Number(raw);
        return numeric < 1000000000000 ? numeric * 1000 : numeric;
      }
      const ms = Date.parse(raw);
      return Number.isFinite(ms) ? ms : null;
    };
    const postTime = el => {
      const own = parseTime(el.getAttribute("created-timestamp") || el.getAttribute("created"));
      if (own !== null) return own;
      const child = el.querySelector && el.querySelector("faceplate-timeago[ts],time[datetime],time[title],[data-time]");
      if (!child || !child.getAttribute) return null;
      for (const name of ["ts", "datetime", "title", "data-time"]) {
        const value = parseTime(child.getAttribute(name));
        if (value !== null) return value;
      }
      return null;
    };
    const oldest = () => {
      if (kind !== "reddit") return null;
      const posts = [...document.querySelectorAll("shreddit-post")];
      const times = posts.map(postTime).filter(Number.isFinite);
      return times.length ? Math.min(...times) : null;
    };
    let before = count(), stable = 0, oldestSeen = oldest(), rounds = 0, scrolls = 0, stopReason = "round_limit";
    for (let round = 0; round < maxRounds; round++) {
      rounds = round + 1;
      const old = oldest();
      if (kind === "reddit" && old !== null && old <= startMs) {
        stopReason = "window_start_reached";
        break;
      }
      window.scrollTo(0, Math.max(document.body.scrollHeight, document.documentElement.scrollHeight));
      scrolls += 1;
      await wait(stepMs);
      const now = count();
      const currentOldest = oldest();
      const reachedOlder = currentOldest !== null && (oldestSeen === null || currentOldest < oldestSeen);
      if (now === before && !reachedOlder) stable += 1;
      else {stable = 0; before = now;}
      if (reachedOlder) oldestSeen = currentOldest;
      if (stable >= 2) {
        stopReason = "stable_without_progress";
        break;
      }
    }
    return {count: count(), oldest: oldest(), rounds, scrolls, stable, stop_reason: stopReason};
  }

  globalThis.YangmaoForumReddit = {extractInPage, expandInPage};
})();
