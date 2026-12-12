// 读页面扫描执行机（站长 12-12 亲裁，item 275）：
// 个人主页回采 + 发帖核验 + 搜索扫描，与 X 列表扫描同构——打开页面、读内容、
// 回传服务端。纯读取路径：不点、不写、不发任何东西。
// 提取选择器与 x-lists.js captureBatchInPage 同族（生产实证件），
// article[data-testid="tweet"] + a[href*="/status/"] 内 time 的 canonical 链接。
(() => {
  // 在页面主世界执行的视口批量提取：每条 article 出 status_id/author/文本/时间。
  function readScanBatchInPage() {
    if (document.visibilityState !== "visible") return {read_scan_visibility_wait: true};
    const nodes = [...document.querySelectorAll('article[data-testid="tweet"]')];
    const posts = [];
    const probes = [];
    for (const node of nodes) {
      const links = Array.from(node.querySelectorAll('a[href*="/status/"]')).map(link => {
        const href = link.getAttribute("href") || "";
        const time = link.querySelector("time");
        const canonical = href.match(/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i);
        return {href, time: Boolean(time), datetime: time?.getAttribute("datetime") || "", canonical};
      });
      const timed = links.filter(link => link.time);
      const own = timed.find(link => link.canonical);
      if (!own) {
        probes.push({status_link_count: links.length, timed_link_count: timed.length,
          has_text: Boolean(node.querySelector('[data-testid="tweetText"]'))});
        continue;
      }
      const tweet = node.querySelector('[data-testid="tweetText"]');
      const [, author, status_id] = own.canonical;
      const photos = Array.from(node.querySelectorAll('[data-testid="tweetPhoto"] img'));
      posts.push({
        status_id, author, url: "https://x.com/" + author + "/status/" + status_id,
        posted_at: own.datetime || "",
        text: (tweet?.innerText || "").replace(/\s+/g, " ").trim(),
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
    const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
    const body = (document.body?.innerText || "").slice(0, 2000);
    const absence = articles.length === 0 &&
      /该页面不存在|this page doesn.?t exist|doesn.?t exist|try searching/i.test(body);
    let found = null;
    for (const node of articles) {
      const links = Array.from(node.querySelectorAll('a[href*="/status/"]')).map(link => {
        const href = link.getAttribute("href") || "";
        const time = link.querySelector("time");
        const canonical = href.match(/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i);
        return {time: Boolean(time), datetime: time?.getAttribute("datetime") || "", canonical};
      });
      const hit = links.find(l => l.time && l.canonical &&
        expected && l.canonical[2] === expected[2]);
      if (!hit) continue;
      const tweet = node.querySelector('[data-testid="tweetText"]');
      const photos = Array.from(node.querySelectorAll('[data-testid="tweetPhoto"] img'));
      found = {
        status_id: hit.canonical[2], author: hit.canonical[1],
        url: "https://x.com/" + hit.canonical[1] + "/status/" + hit.canonical[2],
        posted_at: hit.datetime || "",
        text: (tweet?.innerText || "").replace(/\s+/g, " ").trim(),
        image_count: photos.length,
        image_loaded: photos.length > 0 && photos.every(img => img.complete && img.naturalWidth > 0),
      };
      break;
    }
    return {found, absent: absence && !found, article_count: articles.length,
      body_probe: absence ? body.slice(0, 240) : null};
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

    if (kind === "status_verify") {
      // X 慢网下 article 晚到是常态，轮询到 deadline 或首个 article/absence。
      const waitUntil = Math.min(deadline, Date.now() + 20000);
      let last = null;
      for (;;) {
        last = await adapter.evalIn(readScanStatusInPage, [spec.url]);
        if (last?.read_scan_visibility_wait) {await adapter.waiting(1200); continue;}
        if (last?.found || last?.absent || (last?.article_count ?? 0) > 0 || Date.now() >= waitUntil) break;
        await adapter.waiting(800);
        if (Date.now() >= deadline) break;
      }
      out.status_result = last || null;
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
      if (fingerprint && out.posts.some(p => p.text && p.text.replace(/\s+/g, " ").includes(fingerprint))) {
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

  globalThis.YangmaoReadScan = {run, readScanBatchInPage, readScanStatusInPage};
})();