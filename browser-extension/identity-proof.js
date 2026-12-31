/* 身份证明单一事实源（2026-12-20 站长批准，CEO 证据模型裁决）。

   背景：X 平台 12-20 凌晨前端改版把 data-testid 体系整体灭绝（job44 普查
   全文档零 testid），九模块共用的身份闸全绑死 SideNav_AccountSwitcher_Button
   / AppTabBar_Profile_Link 两个 testid 锚，intake+publish 同死法。
   救命实据：testid-free 锚健在——nav 内 a[href="/<account>"]（个人资料页锚）、
   nav 之外账号行 a[href="/<account>"]（innerText 含显示名+@handle）、
   aria-label 完整。

   本模块提供两个页内函数，全部消费者共用同一实现：
   - identityProofInPage(account, expectedUrl)：四独立证据项并联判定。
   - domForensicsInPage(opts)：判死路径临终 DOM 取证包（含结构普查遥测）。

   注入通道两种，禁止复制粘贴出第二份实现：
   1. executeScript func 直引（SW 侧）：
      func:globalThis.YangmaoIdentityProof.inPage / .domForensics
      ——chrome.scripting 序列化函数本体，函数必须完全自包含。
   2. 源码字符串传参+页内 eval（嵌在大 page 函数里的消费点）：
      调用方把 YangmaoIdentityProof.source 放进 executeScript args
      （expected.identity_src），页内 (0,eval)("("+src+")") 取回函数。
*/
(() => {
  // —— identityProofInPage ——
  // 在页面上下文执行，返回结构化证据对象。
  //   account: "@handle"（小写不敏感比较）；expectedUrl: 期望 location.href，
  //   传 null 表示不做 URL 精确要求（用于撰写期纯矛盾检测）。
  //
  // 证据模型（CEO 裁决约束）：
  //   独立证据项（并联，非串联）：
  //     (a) nav_profile_href      nav 内 a[href] 路径精确匹配 account
  //                               （大小写不敏感，容忍绝对/相对/尾斜杠变体，
  //                                按 pathname 比较）
  //     (b) account_row_href      全文档枚举 a[href]、排除区外路径匹配
  //                               （排除 main/article/[role=main]/nav 内部）
  //     (c) account_row_text      排除区外小型账号行 innerText 或 aria-label
  //                               含 @handle（无 href 依赖）；布局容器、
  //                               推荐列表和内容聚合块只作缺失，不作矛盾
  //     (d) legacy_testid         switcher/Profile_Link/avatar names 旧锚组
  //                               （X 放量期可能仍有旧 markup 会话）
  //   判 confirmed：exact_url 成立 + 无矛盾证据 + (a)(b)(c)(d) 至少两条独立命中。
  //   判 wrong（矛盾优先于一切）：任何证据锚点明确命中不同 account
  //   （href 指向他人、账号 chrome 文本只含他人 handle）。
  //   中间态：只有一条独立证据命中、其余缺失（非矛盾）→ uncertain，
  //   探测循环不判 confirmed；零命中零矛盾 → unconfirmed。
  //   每条命中/矛盾/缺失逐项记账（信号名、命中值、来源选择器形态）。
  function identityProofInPage(account, expectedUrl, opts) {
    const behindDialog = Boolean(opts && opts.behindDialog);
    const handle = String(account || "").trim().toLowerCase();
    const name = handle.replace(/^@/, "");
    const ownPath = "/" + name;
    const cut = (s, n) => typeof s === "string" ? s.slice(0, n) : null;
    const actualVisible = el => el instanceof Element && el.getClientRects().length > 0 &&
      !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
      getComputedStyle(el).visibility === "visible";
    const visible = el => actualVisible(el) || (behindDialog && el instanceof Element &&
      el.getClientRects().length > 0 && !el.closest('[hidden]') &&
      getComputedStyle(el).visibility === "visible");
    const all = (root, q) => [...(root?.querySelectorAll(q) || [])].filter(visible);
    const textOf = el => el?.innerText || el?.textContent || "";
    const handleRe = /@[A-Za-z0-9_]{1,15}\b/g;
    const handlesIn = s => [...new Set((String(s).match(handleRe) || []).map(h => h.toLowerCase()))];
    const handlesOf = el => handlesIn(textOf(el) + "\n" + (el?.getAttribute?.("aria-label") || ""));
    // href 按 URL 规范化后比较 pathname：大小写不敏感、容忍绝对/相对/
    // 尾斜杠变体；跨域锚点不参与判定。
    const pathOf = a => {
      try {
        const u = new URL(a.href);
        if (u.origin !== location.origin) return null;
        return (u.pathname.replace(/\/+$/, "") || "/").toLowerCase();
      } catch { return null; }
    };
    // nav 内已知静态路由首段——排除后剩下的单段裸路径才是账号资料锚点。
    const NAV_STATIC = new Set(["home", "explore", "notifications", "messages",
      "settings", "more", "bookmarks", "jobs", "communities", "premium",
      "verified", "history", "money", "lists", "search", "help", "display",
      "logout", "i", "compose", "account", "hashtag", "download",
      "monetization", "creator", "organizations", "tos", "privacy", "about",
      "grok", "chat", "articles", "spaces", "live", "studio"]);
    const profileName = p => {
      const m = /^\/([a-z0-9_]{1,15})$/.exec(p || "");
      return m && !NAV_STATIC.has(m[1]) ? m[1] : null;
    };
    const evidence = [];
    const rec = (signal, state, detail) => { evidence.push({ signal, state, ...(detail || {}) }); };

    const dialogs = [...(document.querySelectorAll('[role="dialog"],[role="alertdialog"]') || [])].filter(actualVisible);
    // nav_profile_href 只承证账号主导航。X 个人资料页自己的 Posts/Replies/Media
    // 页签也是 nav，且天然含 /target 单段链接；若把任意 nav 都当账号导航，
    // 采样对象本人会被误判成登录错号（实盘 stop #39）。账号主导航的判别
    // 保持保守：不在 main/article/[role=main] 内容区内，且至少含一个运营
    // 静态路由（home/explore/notifications/messages）。
    const ACCOUNT_NAV_STATIC_PATHS = new Set(["/home", "/explore", "/notifications", "/messages"]);
    const accountChromeNav = nav => {
      if (nav.closest('main,article,[role="main"]')) return false;
      return all(nav, "a[href]").some(a => ACCOUNT_NAV_STATIC_PATHS.has(pathOf(a)));
    };
    const navs = all(document, "nav").filter(accountChromeNav);
    // 账号行候选：全文档枚举 + 区域排除。census 形态 X 新 DOM 里 nav 无
    // header/banner 祖先（job46 解剖 scoped=false 死因），改用排除区保安全：
    // main/article/[role=main] 内部防撞自己帖子与名单头部的 handle 碰撞；
    // nav 内部命中已归 nav_profile_href 信号，不重复计。own-list 头部恰好
    // 显示本号 handle 落在排除区内，既不命中也不矛盾。behindDialog 模式下
    // 额外排除 dialog 内部，防止取关确认弹层中的 @target 文本/链接污染账号行。
    const EXCLUDED = behindDialog
      ? 'main,article,[role="main"],nav,aside,[role="complementary"],footer,[role="contentinfo"],[role="dialog"],[role="alertdialog"],dialog,[data-testid="DMDrawer"],[data-testid="HoverCard"],#layers'
      : 'main,article,[role="main"],nav,aside,[role="complementary"],footer,[role="contentinfo"],[role="dialog"],[role="alertdialog"],dialog,[data-testid="DMDrawer"],[data-testid="HoverCard"],#layers';
    const inExcluded = el => !!el?.closest?.(EXCLUDED);
    const inAccountChrome = el => !!el?.closest?.('header,[role="banner"],[role="dialog"],[role="alertdialog"],dialog');
    const RECOMMENDATION_RE = /who to follow|you might like|suggested|recommended|推荐关注|为你推荐|可能感兴趣|关注谁/i;
    const FOLLOW_CONTROL_RE = /^(?:follow|following|unfollow|关注|正在关注|正在關注|取消关注|取消關注)(?:\s+@?[A-Za-z0-9_]{1,15})?[.!。]?$/i;
    // 推荐位不是账号行：Who to follow/为你推荐标题、同容器多个资料锚、
    // 或资料锚旁有 Follow 控件，都说明这是内容推荐/用户列表。账号身份
    // 只许由账号 chrome（header/banner/dialog）或自证 handle 的独立账号行承证。
    const recommendationLike = el => {
      for (let p = el, depth = 0; p && depth < 8; p = p.parentElement, depth++) {
        if (p === document.body || p === document.documentElement) break;
        const label = (p.getAttribute?.("aria-label") || "").trim();
        if (RECOMMENDATION_RE.test(label)) return true;
        const heading = [...(p.children || [])].find(child =>
          /^H[1-6]$/.test(child.tagName || "") || child.getAttribute?.("role") === "heading");
        if (heading && RECOMMENDATION_RE.test(textOf(heading).slice(0, 120))) return true;
        const profileLinks = new Set();
        let followControl = false;
        for (const node of p.querySelectorAll?.('a[href],button,[role="button"]') || []) {
          if (node.matches?.("a[href]")) {
            const named = profileName(pathOf(node));
            if (named) profileLinks.add(named);
          } else {
            const labelText = `${textOf(node).trim()}\n${node.getAttribute?.("aria-label") || ""}`;
            if (labelText.split(/\n+/).some(line => FOLLOW_CONTROL_RE.test(line.trim()))) followControl = true;
          }
          if (profileLinks.size >= 2 || (followControl && profileLinks.size >= 1)) return true;
        }
      }
      return false;
    };
    // 文本证据必须来自一个小型账号行，不能来自包裹 main/nav/aside 的布局
    // 容器或聚合多个 handle 的推荐/列表容器。实盘 X DOM 会把 Who to follow
    // 作为 body 直接子级兄弟根挂载；这种根自身既不是排除区后代，也不是
    // 账号 chrome，但它的 innerText 会汇聚全部推荐 handle。
    const containsExcludedRegion = el => Boolean(el?.querySelector?.(EXCLUDED));
    const accountTextCandidate = el => {
      if (inExcluded(el)) return false;
      const chrome = inAccountChrome(el);
      if (!chrome && recommendationLike(el)) return false;
      if (containsExcludedRegion(el)) return false;
      if (handlesOf(el).length > 1) return false;
      if (textOf(el).trim().length > 240) return false;
      return true;
    };
    const accountRowLink = a => {
      if (inExcluded(a)) return false;
      if (inAccountChrome(a)) return true;
      if (recommendationLike(a)) return false;
      const named = profileName(pathOf(a));
      return Boolean(named && handlesOf(a).includes("@" + named));
    };
    // 祖先标签链三层（近→远），再失败时 trace 直接指认 chip 住所。
    const ancestorsOf = el => {
      const chain = [];
      for (let p = el?.parentElement; p && chain.length < 3; p = p.parentElement)
        chain.push(p.tagName ? p.tagName.toLowerCase() : "?");
      return cut(chain.join(">"), 64);
    };
    let accountRow = null;
    let exclusionStats = { enumerated: 0, excluded_region: 0, filtered_invisible: 0 };

    // (a) 账号主导航内 a[href] 路径精确匹配
    {
      const anchors = navs.flatMap(n => all(n, "a[href]"));
      const hits = [], wrongs = [];
      for (const a of anchors) {
        const p = pathOf(a);
        if (p === ownPath) hits.push(a);
        else if (profileName(p)) wrongs.push({ a, p });
      }
      if (hits.length) rec("nav_profile_href", "hit",
        { count: hits.length, href: cut(hits[0].getAttribute("href"), 100),
          text: cut(textOf(hits[0]).trim(), 40),
          ancestors: ancestorsOf(hits[0]), selector: "nav a[href]" });
      for (const w of wrongs) rec("nav_profile_href", "contradiction",
        { href: w.p, handle: "@" + profileName(w.p), ancestors: ancestorsOf(w.a),
          selector: "nav a[href]" });
      if (!hits.length && !wrongs.length) rec("nav_profile_href", "miss",
        { anchors: anchors.length, selector: "nav a[href]" });
    }

    // (b) 账号行锚：排除区外 a[href] 中 href 为裸 handle 路径的锚点
    // （全文档枚举，区域排除代替原 banner 作用域假设）。
    {
      const enumerated = [...(document.querySelectorAll("a[href]") || [])];
      const anchors = [];
      let excluded = 0, filtered = 0, nonAccount = 0;
      for (const a of enumerated) {
        if (inExcluded(a)) { excluded++; continue; }
        if (!visible(a)) { filtered++; continue; }
        if (!accountRowLink(a)) { nonAccount++; continue; }
        anchors.push(a);
      }
      exclusionStats = { enumerated: enumerated.length,
        excluded_region: excluded, filtered_invisible: filtered, non_account_row: nonAccount };
      const hits = [], wrongs = [];
      for (const a of anchors) {
        const p = pathOf(a);
        if (p === ownPath) hits.push(a);
        else if (profileName(p)) wrongs.push(a);
      }
      if (hits.length) {
        accountRow = hits[0];
        rec("account_row_href", "hit", { count: hits.length,
          href: cut(hits[0].getAttribute("href"), 100),
          text: cut(textOf(hits[0]).trim(), 60),
          ancestors: ancestorsOf(hits[0]),
          selector: "a[href] outside main/article/[role=main]/nav" });
      }
      for (const w of wrongs) rec("account_row_href", "contradiction",
        { href: cut(w.getAttribute("href"), 100), handles: handlesOf(w).slice(0, 3),
          ancestors: ancestorsOf(w),
          selector: "a[href] outside main/article/[role=main]/nav" });
      if (!hits.length && !wrongs.length) rec("account_row_href", "miss",
        { candidates: anchors.length, exclusion_stats: exclusionStats });
    }

    // (c) 账号行/块 innerText 或 aria-label 含 @handle（无 href 依赖）。
    // 只有账号 chrome 里的异账号文本可作矛盾；推荐/列表/布局容器最多算缺失，
    // 否则 body 兄弟根里的 Who to follow 会压过 nav/legacy 两条本号正信号。
    {
      const blocks = all(document, 'a[href],button,[role="button"],[role="link"],[aria-label],div,span')
        .filter(el => handlesOf(el).length > 0).filter(accountTextCandidate);
      const contradictionBlocks = blocks.filter(inAccountChrome);
      const withOwn = blocks.filter(el => handlesOf(el).includes(handle));
      if (withOwn.length) {
        accountRow = accountRow || withOwn[0];
        rec("account_row_text", "hit", { count: withOwn.length,
          handles: handlesOf(withOwn[0]).slice(0, 4),
          ancestors: ancestorsOf(withOwn[0]),
          selector: "row innerText/aria-label outside main/article/[role=main]/nav" });
      } else if (contradictionBlocks.length) {
        rec("account_row_text", "contradiction", {
          handles: [...new Set(contradictionBlocks.flatMap(handlesOf))].slice(0, 6),
          ancestors: ancestorsOf(contradictionBlocks[0]),
          selector: "account chrome innerText/aria-label outside main/article/[role=main]/nav" });
      } else {
        rec("account_row_text", "miss",
          { candidates: blocks.length, exclusion_stats: exclusionStats });
      }
    }

    // (d) legacy testid 组（X 放量期可能仍有旧 markup 会话）。
    let legacy;
    {
      const switchers = all(document, '[data-testid="SideNav_AccountSwitcher_Button"]');
      const profiles = all(document, 'a[data-testid="AppTabBar_Profile_Link"][href]');
      const avatarNodes = switchers.flatMap(sw => all(sw, '[data-testid^="UserAvatar-Container-"]'));
      const avatarNames = avatarNodes
        .map(n => /^UserAvatar-Container-([A-Za-z0-9_]{1,15})$/.exec(n.getAttribute("data-testid") || "")?.[1]?.toLowerCase())
        .filter(Boolean);
      const switcherHandles = [...new Set(switchers.flatMap(handlesOf))];
      const wrongs = [];
      if (switchers.length > 1) wrongs.push("switcher_ambiguous:" + switchers.length);
      if (profiles.length > 1) wrongs.push("profile_link_ambiguous:" + profiles.length);
      wrongs.push(...avatarNames.filter(n => n !== name).map(n => "avatar:@" + n));
      wrongs.push(...switcherHandles.filter(h => h !== handle).map(h => "switcher:" + h));
      if (profiles.length === 1 && pathOf(profiles[0]) !== ownPath)
        wrongs.push("profile_link:" + cut(profiles[0].getAttribute("href"), 80));
      const positive = avatarNames.includes(name) || switcherHandles.includes(handle) ||
        (profiles.length === 1 && pathOf(profiles[0]) === ownPath);
      const legacyAnchor = switchers[0] || profiles[0] || avatarNodes[0] || null;
      if (wrongs.length) rec("legacy_testid", "contradiction",
        { details: wrongs.slice(0, 6), ancestors: ancestorsOf(legacyAnchor) });
      else if (positive) {
        accountRow = accountRow || switchers[0] || null;
        rec("legacy_testid", "hit",
          { switchers: switchers.length, profiles: profiles.length, avatars: avatarNodes.length,
            ancestors: ancestorsOf(legacyAnchor) });
      } else rec("legacy_testid", "miss",
        { switchers: switchers.length, profiles: profiles.length, avatars: avatarNodes.length });
      // 旧 controls 镜像（服务端 environment_failed 契约要求 avatars/profiles
      // 为数字——名单采集死亡分类靠这形状自证探测确实跑过）。
      legacy = { switchers: switchers.length, profiles: profiles.length,
        avatars: avatarNodes.length,
        switcher_text: !!(switchers[0] && textOf(switchers[0]).trim()),
        own_link: profiles.length === 1 && pathOf(profiles[0]) === ownPath,
        avatar_names: avatarNames.slice(0, 4) };
    }

    const hitSignals = new Set(evidence.filter(e => e.state === "hit").map(e => e.signal)).size;
    const contradictions = evidence.filter(e => e.state === "contradiction");
    const exact_url = typeof expectedUrl === "string" && location.href === expectedUrl;
    // 矛盾优先于一切；confirmed/uncertain 都要求 exact_url 且无弹层。
    let verdict = "unconfirmed";
    if (contradictions.length) verdict = "wrong";
    else if (exact_url && !dialogs.length && hitSignals >= 2) verdict = "confirmed";
    else if (exact_url && !dialogs.length && hitSignals === 1) verdict = "uncertain";
    const wrong_handle = (() => {
      for (const e of contradictions) {
        if (e.handle) return e.handle;
        if (e.handles?.length) return e.handles[0];
        if (e.details) for (const d of e.details) {
          const m = /@([A-Za-z0-9_]{1,15})/.exec(d);
          if (m) return "@" + m[1].toLowerCase();
        }
      }
      return null;
    })();
    // 显示名是可选锚点不是身份要件（沿用现行裁决）：从账号行取唯一非 @ 行。
    const display_name = (() => {
      if (!accountRow) return null;
      const names = [...new Set(textOf(accountRow).split("\n")
        .map(l => l.trim()).filter(l => l && !l.startsWith("@")))];
      return names.length === 1 ? names[0] : null;
    })();
    const portrait = (() => {
      if (!accountRow) return null;
      const ps = [...new Set(all(accountRow, "img").map(img => {
        try {
          const u = new URL(img.currentSrc || img.src);
          return u.origin === "https://pbs.twimg.com" && /^\/profile_images\/\d+\//.test(u.pathname)
            ? u.pathname.replace(/_(?:normal|bigger|mini|400x400)(?=\.[a-z]+$)/i, "") : null;
        } catch { return null; }
      }).filter(Boolean))];
      return ps.length === 1 ? ps[0] : null;
    })();
    return {
      verdict, exact_url, dialogs: dialogs.length,
      hits: hitSignals, contradictions: contradictions.length,
      identity_uncertain: verdict === "uncertain",
      evidence, wrong_handle, display_name, portrait,
      legacy: { ...legacy, wrong: verdict === "wrong", match: verdict === "confirmed" },
      account: handle, url: location.href,
    };
  }

  // —— domForensicsInPage ——
  // 判死路径临终 DOM 取证 + 结构普查遥测（纯只读，不点击不导航）。
  // opts 各段开关默认全开：
  //   basics   可见态/就绪态/渲染期基线字段
  //   census   testid 人口普查（死亡遥测主证据）
  //   links    /ymtuanlive 与 nav 锚点枚举
  //   aria     nav/header 内 aria-label 普查
  //   skeleton 前 2 个 article 递归结构普查（深度 4/每层 12/总量预算）
  //   compose  a[href*="/compose"] 可达性普查
  function domForensicsInPage(opts) {
    const o = Object.assign({ basics: true, census: true, links: true, aria: true,
      skeleton: true, compose: true }, opts || {});
    const all = (root, q) => [...root.querySelectorAll(q)];
    const cut = (s, n) => typeof s === "string" ? s.slice(0, n) : null;
    const tid = e => cut(e.getAttribute("data-testid"), 64);
    const out = {};
    if (o.basics) Object.assign(out, {
      visibilityState: document.visibilityState || null,
      readyState: document.readyState || null,
      href: location.href || null,
      title: document.title || null,
      body_text: (document.body ? document.body.innerText :
        document.documentElement ? document.documentElement.innerText : null)?.slice(0, 600) || null,
      script_count: all(document, "script").length,
      renderer_age_ms: performance.timeOrigin ? Math.round(performance.now()) : null,
      react_root: !!document.querySelector("#react-root"),
    });
    if (o.census) {
      const testids = [...new Set(all(document, "[data-testid]").map(tid).filter(Boolean))];
      const navTestids = [...new Set(all(document, "nav [data-testid]").map(tid).filter(Boolean))];
      out.testid_census = { total: testids.length, truncated: testids.length > 120,
        values: testids.slice(0, 120), nav_testids: navTestids };
    }
    if (o.links) {
      const linkOf = a => ({ href: cut(a.getAttribute("href"), 100), testid: tid(a),
        text: cut((a.innerText || a.textContent || "").trim(), 40) });
      const ownLinks = all(document, 'a[href*="/ymtuanlive"]').map(linkOf);
      const navLinks = all(document, "nav a[href]").map(linkOf);
      out.profile_links = {
        ymtuanlive: { total: ownLinks.length, truncated: ownLinks.length > 20, items: ownLinks.slice(0, 20) },
        nav_anchors: { total: navLinks.length, truncated: navLinks.length > 20, items: navLinks.slice(0, 20) } };
    }
    if (o.aria) {
      const ariaHosts = all(document, "nav [aria-label]").concat(all(document, "header [aria-label]"))
        .map(e => ({ tag: e.tagName ? e.tagName.toLowerCase() : null,
          label: cut(e.getAttribute("aria-label"), 60), testid: tid(e) }));
      out.aria_labels = { total: ariaHosts.length, truncated: ariaHosts.length > 30, items: ariaHosts.slice(0, 30) };
    }
    if (o.skeleton) {
      // article 递归结构普查：tag/role/aria-label/href/img 的 host+path 模式/
      // time datetime/innerText 长度与首尾 80 字摘要/后代 div[lang] 有无。
      // 深度限 4 层、每层子节点限 12、总量预算 240 节点，超限如实标 truncated。
      let budget = 240, truncated = false;
      const skel = (el, depth) => {
        if (budget <= 0) { truncated = true; return null; }
        if (depth > 4) return null;
        budget--;
        const node = { tag: el.tagName ? el.tagName.toLowerCase() : null };
        const role = el.getAttribute("role"); if (role) node.role = role.slice(0, 40);
        const aria = el.getAttribute("aria-label"); if (aria) node.aria = aria.slice(0, 80);
        if (el.tagName === "A") { const h = el.getAttribute("href"); if (h) node.href = h.slice(0, 120); }
        if (el.tagName === "IMG") {
          const s = el.currentSrc || el.src || "";
          try { node.img = (new URL(s).host + new URL(s).pathname).slice(0, 120); }
          catch { node.img = s.slice(0, 120); }
        }
        if (el.tagName === "TIME") { const d = el.getAttribute("datetime"); if (d) node.time = d.slice(0, 40); }
        const it = (el.innerText || "").trim();
        node.text_len = it.length;
        if (it.length) {
          node.text_head = it.slice(0, 80);
          if (it.length > 160) node.text_tail = it.slice(-80);
        }
        if (el.querySelector("div[lang]")) node.has_lang_div = true;
        const kids = [...el.children].slice(0, 12).map(c => skel(c, depth + 1)).filter(Boolean);
        if (el.children.length > 12) truncated = true;
        if (kids.length) node.children = kids;
        return node;
      };
      const arts = all(document, "article");
      const items = arts.slice(0, 2).map(a => skel(a, 0)).filter(Boolean);
      out.article_skeleton = { total_articles: arts.length, truncated: truncated || arts.length > 2, items };
    }
    if (o.compose) {
      // compose 可达性普查:枚举不点击不导航——发布车道修复输入。
      const links = all(document, 'a[href*="/compose"]').map(a => ({
        href: cut(a.getAttribute("href"), 120),
        text: cut((a.innerText || a.textContent || "").trim(), 40), testid: tid(a) }));
      out.compose_reachability = { total: links.length, truncated: links.length > 20, items: links.slice(0, 20) };
    }
    return out;
  }

  globalThis.YangmaoIdentityProof = {
    inPage: identityProofInPage,
    domForensics: domForensicsInPage,
    source: identityProofInPage.toString(),
    forensicsSource: domForensicsInPage.toString(),
  };
})();
