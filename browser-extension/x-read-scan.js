// 读页面扫描执行机（站长 12-12 亲裁，item 275）：
// 个人主页回采 + 发帖核验 + 搜索扫描，与 X 列表扫描同构——打开页面、读内容、
// 回传服务端。纯读取路径：不点、不写、不发任何东西。
// 提取选择器与 x-lists.js captureBatchInPage 同族（生产实证件）：
// 12-20 testid 灭绝重建——article 即推文卡，canonical /status/ 链接枚举 +
// time[datetime] 优先 + snowflake posted_at 推导，引用卡=div[role="link"]
// 排除，正文=剥除 header 前缀的最长叶子块，媒体=img[src*="pbs.twimg.com/media/"]。
(() => {
  // 在页面主世界执行的视口批量提取：每条 article 出 status_id/author/文本/时间。
  // 函数体必须完全自包含（executeScript func 序列化注入,闭包不可达）。
  function readScanBatchInPage() {
    if (document.visibilityState !== "visible") return {read_scan_visibility_wait: true};
    const CARD_SEL = 'article[data-testid="tweet"],article';
    const QUOTEISH = 'div[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]';
    const quoteRoots = card => [...card.querySelectorAll(QUOTEISH)]
      .filter(el => el.querySelector('a[href*="/status/"]') || el.querySelector('time[datetime]') ||
        el.querySelector('[data-testid="tweetText"],[data-testid="quoteTweet"]'));
    const inQuote = (card, node, quotes) => {
      const q = node.closest(QUOTEISH);
      return Boolean(q && card.contains(q) && quotes.includes(q));
    };
    // canonical/own 多级降级（与 x-lists 同族）：link_time → article_time → snowflake。
    const snowflakePostedAt = sid => {
      if (!/^\d{15,20}$/.test(String(sid || ""))) return "";
      try {
        const ms = Number((BigInt(sid) >> 22n) + 1288834974657n);
        return Number.isFinite(ms) && ms >= 1288834974657 && ms <= Date.now() + 172800000 ?
          new Date(ms).toISOString() : "";
      } catch { return ""; }
    };
    // 正文叶子块（与 x-lists stripHeaderPrefix 同族正则,紧凑版）。
    const TRANSLATE_RE = /(翻译自|译自|显示原文|查看原文|translated from|show original|view original|show translation)/i;
    const CONTEXT_RE = /(转帖|转发|回复了|回复|推荐|推广|广告|retweet|repost|repl(?:y|ied)|recommend|promot|sponsor)/i;
    const DATE_LINE_RE = /^\s*(?:\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月\d{1,2}日|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?|\d{1,2}:\d{2}(?:\s*[APap]\.?[Mm]\.?)?|\d+\s*(?:秒|分钟|小时|天|周|个?月|年)前?|\d+\s*(?:secs?|mins?|hrs?|h|s|m|d|w|mo|y|days?)\s*(?:ago)?)(?=[\s\n]|$)/i;
    const HEAD_TAIL_RE = "(?:\\d{1,2}月|\\d{4}年|\\d+[:：]|\\d+\\s*(?:秒|分钟|小时|天|周)|翻译|译自|显示原文|查看原文|translat|show original|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
    const NAME_HANDLE_RE = new RegExp("^\\s*[^@\\n]{1,60}?[ \\t\\n]+@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+" + HEAD_TAIL_RE + ")", "i");
    const LONE_HANDLE_RE = new RegExp("^\\s*@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+" + HEAD_TAIL_RE + ")", "i");
    const stripHeaderPrefix = s => {
      const src = String(s || "");
      if (!NAME_HANDLE_RE.test(src) && !LONE_HANDLE_RE.test(src)) return src.replace(/\s+/g, " ").trim();
      let out = src;
      for (let i = 0; i < 6; i++) {
        const before = out;
        out = out.replace(NAME_HANDLE_RE, "").replace(LONE_HANDLE_RE, "").replace(DATE_LINE_RE, "")
          .replace(/^\s*(?:翻译自[^\n]{0,30}?显示原文|译自[^\n]{0,30}?显示原文|翻译自[^\n]{0,30}|译自[^\n]{0,30}|显示原文|查看原文|translated from[^\n]{0,40}?show original|show original|view original|show translation)(?=[\s\n]|$)/i, "");
        if (out === before) break;
      }
      return out.replace(/\s+/g, " ").trim();
    };
    const bodyTextOf = card => {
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
      const leaf = raw.filter(c => { for (const o of raw) { if (o.el !== c.el && c.el.contains(o.el)) return false; } return true; });
      const pool = (leaf.length ? leaf : raw).slice().sort((a, b) => b.text.length - a.text.length);
      const langPick = raw.filter(c => c.el.tagName === "DIV" && c.el.hasAttribute("lang"))
        .sort((a, b) => b.text.length - a.text.length)[0] ||
        pool.find(c => c.el.tagName === "DIV" && c.el.hasAttribute("lang"));
      const topLen = pool.length ? pool[0].text.length : 0;
      const picked = (langPick && langPick.text.length >= topLen * 0.5) ? langPick : (pool[0] || null);
      if (picked) return picked.text;
      const legacy = card.querySelector('[data-testid="tweetText"]');
      return legacy ? (legacy.innerText || legacy.textContent || "").replace(/\s+/g, " ").trim() : "";
    };
    const nodes = [...document.querySelectorAll(CARD_SEL)];
    const posts = [];
    const probes = [];
    for (const node of nodes) {
      const quotes = quoteRoots(node);
      const links = Array.from(node.querySelectorAll('a[href*="/status/"]')).filter(link => !inQuote(node, link, quotes)).map(link => {
        const href = link.getAttribute("href") || "";
        const time = link.querySelector("time");
        const canonical = href.match(/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i);
        return {href, time: Boolean(time), datetime: time?.getAttribute("datetime") || "", canonical};
      });
      const timed = links.filter(link => link.time);
      const canonicalLinks = links.filter(link => link.canonical);
      const articleTime = node.querySelector("time[datetime]");
      // own 选择：timed canonical 优先 → canonical 首个 → article time → snowflake。
      const ownLink = timed.find(l => l.canonical) || canonicalLinks[0] || null;
      const [, author, status_id] = ownLink?.canonical || [];
      if (!status_id) {
        probes.push({status_link_count: links.length, timed_link_count: timed.length,
          has_text: Boolean(bodyTextOf(node))});
        continue;
      }
      let postedAt = "";
      if (ownLink.time && ownLink.datetime) postedAt = ownLink.datetime;
      else if (articleTime) postedAt = articleTime.getAttribute("datetime") || "";
      if (!postedAt) postedAt = snowflakePostedAt(status_id);
      const photos = [...new Set([...node.querySelectorAll('img[src*="pbs.twimg.com/media/"],[data-testid="tweetPhoto"] img')]
        .filter(img => !inQuote(node, img, quotes)))];
      posts.push({
        status_id, author, url: "https://x.com/" + author + "/status/" + status_id,
        posted_at: postedAt,
        text: bodyTextOf(node),
        image_count: photos.length,
        image_loaded: photos.length > 0 && photos.every(img => img.complete && img.naturalWidth > 0),
      });
    }
    return {posts, probes, visibility: document.visibilityState,
      scroll_y: Math.round(document.scrollingElement?.scrollTop ?? -1)};
  }

  // 单帖 status 页的主帖提取：author 取 canonical /handle/status/id 中的 handle。
  // 页面不存在（404 形态）与帖子存在都要区分——existence 是定罪证据，不许含糊。
  function readScanStatusInPage(expectedUrl) {
    if (document.visibilityState !== "visible") return {read_scan_visibility_wait: true};
    if (location.href.split(/[?#]/)[0].replace(/\/$/, "") !== expectedUrl.split(/[?#]/)[0].replace(/\/$/, ""))
      return {location_mismatch: location.href};
    const expected = expectedUrl.match(/\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i);
    const articles = [...document.querySelectorAll('article[data-testid="tweet"],article')];
    const body = (document.body?.innerText || "").slice(0, 2000);
    const absence = articles.length === 0 &&
      /该页面不存在|this page doesn.?t exist|doesn.?t exist|try searching/i.test(body);
    // 与批量提取同族的自包含正文/引用判定（executeScript func 序列化注入）。
    const QUOTEISH = 'div[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]';
    const TRANSLATE_RE = /(翻译自|译自|显示原文|查看原文|translated from|show original|view original|show translation)/i;
    const CONTEXT_RE = /(转帖|转发|回复了|回复|推荐|推广|广告|retweet|repost|repl(?:y|ied)|recommend|promot|sponsor)/i;
    const DATE_LINE_RE = /^\s*(?:\d{1,2}月\d{1,2}日|\d{4}年\d{1,2}月\d{1,2}日|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?|\d{1,2}:\d{2}(?:\s*[APap]\.?[Mm]\.?)?|\d+\s*(?:秒|分钟|小时|天|周|个?月|年)前?|\d+\s*(?:secs?|mins?|hrs?|h|s|m|d|w|mo|y|days?)\s*(?:ago)?)(?=[\s\n]|$)/i;
    const HEAD_TAIL_RE = "(?:\\d{1,2}月|\\d{4}年|\\d+[:：]|\\d+\\s*(?:秒|分钟|小时|天|周)|翻译|译自|显示原文|查看原文|translat|show original|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
    const NAME_HANDLE_RE = new RegExp("^\\s*[^@\\n]{1,60}?[ \\t\\n]+@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+" + HEAD_TAIL_RE + ")", "i");
    const LONE_HANDLE_RE = new RegExp("^\\s*@[A-Za-z0-9_]{1,15}(?=[\\s\\n]+" + HEAD_TAIL_RE + ")", "i");
    const stripHeaderPrefix = s => {
      const src = String(s || "");
      if (!NAME_HANDLE_RE.test(src) && !LONE_HANDLE_RE.test(src)) return src.replace(/\s+/g, " ").trim();
      let out = src;
      for (let i = 0; i < 6; i++) {
        const before = out;
        out = out.replace(NAME_HANDLE_RE, "").replace(LONE_HANDLE_RE, "").replace(DATE_LINE_RE, "")
          .replace(/^\s*(?:翻译自[^\n]{0,30}?显示原文|译自[^\n]{0,30}?显示原文|翻译自[^\n]{0,30}|译自[^\n]{0,30}|显示原文|查看原文|translated from[^\n]{0,40}?show original|show original|view original|show translation)(?=[\s\n]|$)/i, "");
        if (out === before) break;
      }
      return out.replace(/\s+/g, " ").trim();
    };
    const bodyTextOf = card => {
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
      const leaf = raw.filter(c => { for (const o of raw) { if (o.el !== c.el && c.el.contains(o.el)) return false; } return true; });
      const pool = (leaf.length ? leaf : raw).slice().sort((a, b) => b.text.length - a.text.length);
      const langPick = raw.filter(c => c.el.tagName === "DIV" && c.el.hasAttribute("lang"))
        .sort((a, b) => b.text.length - a.text.length)[0] ||
        pool.find(c => c.el.tagName === "DIV" && c.el.hasAttribute("lang"));
      const topLen = pool.length ? pool[0].text.length : 0;
      const picked = (langPick && langPick.text.length >= topLen * 0.5) ? langPick : (pool[0] || null);
      if (picked) return picked.text;
      const legacy = card.querySelector('[data-testid="tweetText"]');
      return legacy ? (legacy.innerText || legacy.textContent || "").replace(/\s+/g, " ").trim() : "";
    };
    const snowflakePostedAt = sid => {
      if (!/^\d{15,20}$/.test(String(sid || ""))) return "";
      try {
        const ms = Number((BigInt(sid) >> 22n) + 1288834974657n);
        return Number.isFinite(ms) && ms >= 1288834974657 && ms <= Date.now() + 172800000 ?
          new Date(ms).toISOString() : "";
      } catch { return ""; }
    };
    let found = null;
    for (const node of articles) {
      const quotes = [...node.querySelectorAll(QUOTEISH)]
        .filter(el => el.querySelector('a[href*="/status/"]') || el.querySelector('time[datetime]') ||
          el.querySelector('[data-testid="tweetText"],[data-testid="quoteTweet"]'));
      const inQuote = n => {
        const q = n.closest(QUOTEISH);
        return Boolean(q && node.contains(q) && quotes.includes(q));
      };
      const links = Array.from(node.querySelectorAll('a[href*="/status/"]')).filter(l => !inQuote(l)).map(link => {
        const href = link.getAttribute("href") || "";
        const time = link.querySelector("time");
        const canonical = href.match(/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i);
        return {time: Boolean(time), datetime: time?.getAttribute("datetime") || "", canonical};
      });
      const timed = links.filter(l => l.time);
      const hit = (timed.find(l => l.canonical && expected && l.canonical[2] === expected[2])) ||
        links.find(l => l.canonical && expected && l.canonical[2] === expected[2] &&
          l.datetime);
      // 无 time 形态兜底：canonical id 命中即采，posted_at 走 snowflake。
      const hitAny = hit || links.find(l => l.canonical && expected && l.canonical[2] === expected[2]);
      if (!hitAny) continue;
      const sid = hitAny.canonical[2];
      let postedAt = hitAny.datetime || "";
      if (!postedAt) {
        const articleTime = node.querySelector("time[datetime]");
        if (articleTime && !inQuote(articleTime)) postedAt = articleTime.getAttribute("datetime") || "";
      }
      if (!postedAt) postedAt = snowflakePostedAt(sid);
      const photos = [...new Set([...node.querySelectorAll('img[src*="pbs.twimg.com/media/"],[data-testid="tweetPhoto"] img')]
        .filter(img => !inQuote(img)))];
      found = {
        status_id: sid, author: hitAny.canonical[1],
        url: "https://x.com/" + hitAny.canonical[1] + "/status/" + sid,
        posted_at: postedAt,
        text: bodyTextOf(node),
        image_count: photos.length,
        image_loaded: photos.length > 0 && photos.every(img => img.complete && img.naturalWidth > 0),
      };
      break;
    }
    return {found, absent: absence && !found, article_count: articles.length,
      body_probe: absence ? body.slice(0, 240) : null};
  }

  // 命中候选后的懒加载唤醒：只滚动/等待，不点击不写。时间线虚拟化
  // 常在正文已渲染时还没插入媒体节点；status 页同样可能先出正文骨架。
  function wakeScanMediaInPage(statusId) {
    if (document.visibilityState !== "visible") return {read_scan_visibility_wait: true};
    const wanted = String(statusId || "");
    for (const node of document.querySelectorAll('article[data-testid="tweet"],article')) {
      const hit = [...node.querySelectorAll('a[href*="/status/"]')].some(link =>
        (link.getAttribute("href") || "").includes("/status/" + wanted));
      if (!hit) continue;
      node.scrollIntoView({block: "center", behavior: "instant"});
      const media = node.querySelector('[data-testid="tweetPhoto"],img[src*="pbs.twimg.com/media/"]');
      if (media) media.scrollIntoView({block: "center", behavior: "instant"});
      return {awakened: true, media_node_seen: Boolean(media)};
    }
    return {awakened: false};
  }

  function scrollDownInPage(pixels) {
    if (document.visibilityState !== "visible") return {read_scan_visibility_wait: true};
    const top = window.scrollY;
    window.scrollBy({top: pixels, behavior: "instant"});
    return {from: Math.round(top), to: Math.round(window.scrollY)};
  }

  // 提取阶段入口。adapter 提供 evalIn(func,args)/waiting(ms)。
  // kind: timeline_scan（搜索/主页时间线滚动批量）或 status_verify（单帖核验）。
  async function run(grant, adapter) {
    const spec = grant.packet || {};
    const kind = spec.kind;
    const deadline = Date.parse(grant.deadline);
    const out = {kind, url: spec.url, viewports: [], posts: [], probes: [], stop_reason: null};
    const seen = new Set();
    const viewportCap = Math.max(1, Math.min(6, spec.max_viewports || 3));

    const expectsMedia = spec.target?.expects_media === true;
    const mediaPending = post => expectsMedia && post &&
      ((post.image_count || 0) === 0 || post.image_loaded !== true);

    if (kind === "status_verify") {
      // X 慢网下 article 晚到是常态，轮询到 deadline 或首个 article/absence。
      // publish_verify 的有图目标不能在正文骨架刚出现时收割：媒体节点懒加载
      // 未插入/未解码只是 pending，必须唤醒并读满这段窗口后才算完整直读。
      const waitUntil = Math.min(deadline, Date.now() + 20000);
      let last = null;
      let mediaWaits = 0;
      for (;;) {
        last = await adapter.evalIn(readScanStatusInPage, [spec.url]);
        if (last?.read_scan_visibility_wait) {await adapter.waiting(1200); continue;}
        if (last?.found && mediaPending(last.found) && Date.now() < waitUntil) {
          mediaWaits++;
          await adapter.evalIn(wakeScanMediaInPage, [last.found.status_id]);
          await adapter.waiting(900);
          continue;
        }
        if (last?.found || last?.absent || (last?.article_count ?? 0) > 0 || Date.now() >= waitUntil) break;
        await adapter.waiting(800);
        if (Date.now() >= deadline) break;
      }
      out.status_result = last || null;
      if (mediaWaits) out.media_wait_rounds = mediaWaits;
      out.stop_reason = last?.found ? "post_found" :
        last?.absent ? "post_absent" :
        (last?.article_count ?? 0) > 0 ? "post_not_in_articles" :
        last?.location_mismatch ? "location_mismatch" : "hydration_timeout";
      return out;
    }

    // timeline_scan：滚动批量提取 + 去重 + 早退（指纹命中）。
    const fingerprint = typeof spec.fingerprint === "string" && spec.fingerprint.length >= 8 ?
      spec.fingerprint.replace(/\s+/g, " ").trim() : null;
    let stagnation = 0;
    for (let round = 0; round < viewportCap; round++) {
      if (Date.now() >= deadline) {out.stop_reason = "window_closed"; break;}
      const batch = await adapter.evalIn(readScanBatchInPage, []);
      if (batch?.read_scan_visibility_wait) {await adapter.waiting(1500); round--; continue;}
      out.viewports.push({round, post_count: batch?.posts?.length || 0,
        probe_count: batch?.probes?.length || 0, scroll_y: batch?.scroll_y ?? null});
      let added = 0;
      for (const post of batch?.posts || []) {
        const key = post.author + "/" + post.status_id;
        if (seen.has(key)) continue;
        seen.add(key);
        out.posts.push(post);
        added++;
      }
      if (batch?.probes?.length) out.probes.push(...batch.probes.slice(0, 4));
      const fingerprintHit = fingerprint && out.posts.find(p => p.text && p.text.replace(/\s+/g, " ").includes(fingerprint));
      if (fingerprintHit) {
        // 先唤醒并重读命中帖，再收割。首轮正文命中时媒体节点尚未插入是
        // X 时间线虚拟化常态；这轮空快照绝不能进入媒体匹配裁决。
        if (mediaPending(fingerprintHit)) {
          let mediaWaits = out.media_wait_rounds || 0;
          for (let waitRound = 0; waitRound < 6 && mediaPending(fingerprintHit); waitRound++) {
            if (Date.now() >= deadline) break;
            await adapter.evalIn(wakeScanMediaInPage, [fingerprintHit.status_id]);
            await adapter.waiting(1000);
            mediaWaits++;
            const refreshed = await adapter.evalIn(readScanBatchInPage, []);
            const updated = (refreshed?.posts || []).find(p =>
              p.author === fingerprintHit.author && p.status_id === fingerprintHit.status_id);
            if (updated) Object.assign(fingerprintHit, updated);
          }
          if (mediaWaits) out.media_wait_rounds = mediaWaits;
        }
        out.stop_reason = "fingerprint_matched";
        break;
      }
      if (added === 0 && round > 0) {
        stagnation++;
        if (stagnation >= 2) {out.stop_reason = "no_new_posts"; break;}
      } else stagnation = 0;
      if (round + 1 < viewportCap) {
        await adapter.evalIn(scrollDownInPage, [1500]);
        await adapter.waiting(1600);
      }
    }
    out.stop_reason = out.stop_reason ||
      (out.viewports.length >= viewportCap ? "viewport_cap" : "read_complete");
    return out;
  }

  globalThis.YangmaoReadScan = {run, readScanBatchInPage, readScanStatusInPage, wakeScanMediaInPage};
})();
