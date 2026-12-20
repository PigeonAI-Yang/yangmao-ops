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
  //     (b) account_row_href      nav 之外、banner 作用域内 a[href] 路径匹配
  //     (c) account_row_text      账号行/块 innerText 或 aria-label 含 @handle
  //                               （无 href 依赖）
  //     (d) legacy_testid         switcher/Profile_Link/avatar names 旧锚组
  //                               （X 放量期可能仍有旧 markup 会话）
  //   判 confirmed：exact_url 成立 + 无矛盾证据 + (a)(b)(c)(d) 至少两条独立命中。
  //   判 wrong（矛盾优先于一切）：任何证据锚点明确命中不同 account
  //   （href 指向他人、文本只含他人 handle）。
  //   中间态：只有一条独立证据命中、其余缺失（非矛盾）→ uncertain，
  //   探测循环不判 confirmed；零命中零矛盾 → unconfirmed。
  //   每条命中/矛盾/缺失逐项记账（信号名、命中值、来源选择器形态）。
  function identityProofInPage(account, expectedUrl) {
    const handle = String(account || "").trim().toLowerCase();
    const name = handle.replace(/^@/, "");
    const ownPath = "/" + name;
    const cut = (s, n) => typeof s === "string" ? s.slice(0, n) : null;
    const visible = el => el instanceof Element && el.getClientRects().length > 0 &&
      !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
      getComputedStyle(el).visibility === "visible";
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
      "monetization", "creator", "organizations"]);
    const profileName = p => {
      const m = /^\/([a-z0-9_]{1,15})$/.exec(p || "");
      return m && !NAV_STATIC.has(m[1]) ? m[1] : null;
    };
    const evidence = [];
    const rec = (signal, state, detail) => { evidence.push({ signal, state, ...(detail || {}) }); };

    const dialogs = all(document, '[role="dialog"],[role="alertdialog"]');
    const navs = all(document, "nav");
    // 账号行作用域：X 左栏 banner（nav+账号行同槽）；缺 nav 时退 header 本体。
    const scope = navs[0]?.closest('header,[role="banner"]') ||
      all(document, 'header,[role="banner"]')[0] || null;
    const outOfNav = el => !el.closest("nav");
    let accountRow = null;

    // (a) nav 内 a[href] 路径精确匹配
    {
      const anchors = navs.flatMap(n => all(n, "a[href]"));
      const hits = [], wrongs = [];
      for (const a of anchors) {
        const p = pathOf(a);
        if (p === ownPath) hits.push({ href: cut(a.getAttribute("href"), 100), text: cut(textOf(a).trim(), 40) });
        else if (profileName(p)) wrongs.push(p);
      }
      if (hits.length) rec("nav_profile_href", "hit",
        { count: hits.length, href: hits[0].href, text: hits[0].text, selector: "nav a[href]" });
      for (const w of wrongs) rec("nav_profile_href", "contradiction",
        { href: w, handle: "@" + profileName(w), selector: "nav a[href]" });
      if (!hits.length && !wrongs.length) rec("nav_profile_href", "miss",
        { anchors: anchors.length, selector: "nav a[href]" });
    }

    // (b) 账号行锚：scope 内 nav 之外、href 为裸 handle 路径的锚点。
    {
      const anchors = scope ? all(scope, "a[href]").filter(outOfNav) : [];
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
          text: cut(textOf(hits[0]).trim(), 60), selector: "banner a[href] outside nav" });
      }
      for (const w of wrongs) rec("account_row_href", "contradiction",
        { href: cut(w.getAttribute("href"), 100), handles: handlesOf(w).slice(0, 3),
          selector: "banner a[href] outside nav" });
      if (!hits.length && !wrongs.length) rec("account_row_href", "miss",
        { candidates: anchors.length, scoped: Boolean(scope) });
    }

    // (c) 账号行/块 innerText 或 aria-label 含 @handle（无 href 依赖）。
    // 作用域内 nav 之外的候选元素；只含他人 handle 而无本号 = 矛盾。
    {
      const blocks = scope ? all(scope, 'a[href],button,[role="button"],[role="link"],[aria-label],div,span')
        .filter(outOfNav).filter(el => handlesOf(el).length > 0) : [];
      const withOwn = blocks.filter(el => handlesOf(el).includes(handle));
      if (withOwn.length) {
        accountRow = accountRow || withOwn[0];
        rec("account_row_text", "hit", { count: withOwn.length,
          handles: handlesOf(withOwn[0]).slice(0, 4),
          selector: "banner row innerText/aria-label" });
      } else if (blocks.length) {
        rec("account_row_text", "contradiction", {
          handles: [...new Set(blocks.flatMap(handlesOf))].slice(0, 6),
          selector: "banner row innerText/aria-label" });
      } else {
        rec("account_row_text", "miss", { candidates: 0, scoped: Boolean(scope) });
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
      if (wrongs.length) rec("legacy_testid", "contradiction", { details: wrongs.slice(0, 6) });
      else if (positive) {
        accountRow = accountRow || switchers[0] || null;
        rec("legacy_testid", "hit",
          { switchers: switchers.length, profiles: profiles.length, avatars: avatarNodes.length });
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
