// 全量 following 扫描车道：只读 GraphQL 分页，绝不写平台关系。
// 服务端的游标/页序台账是事实源；本模块每次只取一页并立即落库，任一页证据不齐即 fail-closed。

async function chromeFollowingScanPage(input) {
  const out = (status, fields = {}) => JSON.stringify({ status, ...fields });
  try {
    const expectedUrl = String(input.url || "");
    if (location.href !== expectedUrl) {
      return out("wrong_document", { diagnostics: { location: location.href.slice(0, 300) } });
    }
    const hook = window.__ymGqlHook;
    if (!hook || hook.version !== 1 || !Array.isArray(hook.entries)) return out("hook_uninstalled");
    const bearer = "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
    const opOf = url => {
      const match = /\/(?:i\/api\/)?graphql\/[A-Za-z0-9_-]+\/([A-Za-z][A-Za-z0-9_]{0,63})/.exec(String(url));
      return match ? match[1] : null;
    };
    const parseTemplate = rawUrl => {
      try {
        const url = new URL(rawUrl);
        return {
          url,
          variables: JSON.parse(url.searchParams.get("variables") || "{}"),
          operation: opOf(rawUrl),
        };
      } catch { return null; }
    };
    const findCaptured = (operation, validate) => {
      for (let index = hook.entries.length - 1; index >= 0; index--) {
        const entry = hook.entries[index];
        if (!entry || entry.op !== operation || entry.status !== 200 || typeof entry.url !== "string") continue;
        const template = parseTemplate(entry.url);
        if (!template || template.operation !== operation) continue;
        try {
          if (!validate || validate(template.variables, entry)) return template;
        } catch { /* try the previous capture */ }
      }
      return null;
    };
    const ct0 = () => {
      const match = /(?:^|;\s*)ct0=([^;]+)/.exec(document.cookie || "");
      return match ? decodeURIComponent(match[1]) : "";
    };
    const hookOps = () => {
      const ops = [];
      for (const entry of hook.entries.slice(-24)) {
        if (entry && typeof entry.op === "string" && !ops.includes(entry.op)) ops.push(entry.op);
      }
      return ops.slice(0, 12);
    };
    const fetchJson = async url => {
      const token = ct0();
      if (!token) return { error: "credentials_unconfirmed" };
      let last = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch(url.toString(), {
            credentials: "include",
            headers: {
              authorization: "Bearer " + decodeURIComponent(bearer),
              "x-csrf-token": token,
              "x-twitter-auth-type": "OAuth2Session",
              "x-twitter-active-user": "yes",
              "x-twitter-client-language": navigator.language || "en",
            },
          });
          const text = await response.text();
          last = { http_status: response.status, bytes: text.length };
          if (response.status === 200) {
            try { return { data: JSON.parse(text), http_status: response.status, bytes: text.length }; }
            catch { return { error: "json_parse_failed", http_status: response.status, bytes: text.length }; }
          }
          if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 1) {
            return { error: "http_error", http_status: response.status, bytes: text.length };
          }
        } catch (error) {
          last = { network_error: String(error && error.message || error).slice(0, 160) };
          if (attempt === 1) return { error: "network_error", ...last };
        }
        await new Promise(resolve => setTimeout(resolve, 900 + attempt * 700));
      }
      return { error: "network_error", ...(last || {}) };
    };
    const numericUid = value => {
      const uid = String(value || "");
      return /^[1-9]\d{0,23}$/.test(uid) ? uid : null;
    };
    const countOf = user => {
      const candidates = [
        user && user.relationship_counts && user.relationship_counts.following,
        user && user.legacy && user.legacy.friends_count,
      ].filter(value => Number.isSafeInteger(value) && value >= 0 && value <= 1000000);
      if (!candidates.length) return null;
      return candidates.every(value => value === candidates[0]) ? candidates[0] : null;
    };
    const userResultOf = data => {
      const result = data && data.data && (
        data.data.user && data.data.user.result ||
        data.data.user_result_by_screen_name && data.data.user_result_by_screen_name.result
      );
      return result && typeof result === "object" ? result : null;
    };
    const handle = String(input.handle || "").toLowerCase();
    let accountUid = numericUid(input.account_uid);
    let expectedCount = Number.isSafeInteger(input.expected_count) ? input.expected_count : null;
    let accountTemplateSource = "server";
    if (!accountUid || expectedCount == null) {
      // 12-22 起 X 主页停发 UserByScreenName XHR：先复用本页/他账号的捕获模板重写
      // screen_name，再退 night-review 同一已证静态合同；回复仍按 screen/uid/计数三证核验。
      let template = findCaptured("UserByScreenName", variables =>
        String(variables.screen_name || variables.screenName || "").toLowerCase() === handle);
      if (!template) template = findCaptured("UserByScreenName", () => true);
      let accountUrl = null;
      let accountSource = null;
      if (template) {
        const vars = template.variables;
        if ("screenName" in vars) vars.screenName = handle;
        else vars.screen_name = handle;
        template.url.searchParams.set("variables", JSON.stringify(vars));
        accountUrl = template.url.toString();
        accountSource = "captured_user_by_screen_name";
      } else {
        const contractVariables = { screen_name: handle, withGrokTranslatedBio: true };
        const contractFeatures = {
          hidden_profile_subscriptions_enabled: true,
          profile_label_improvements_pcf_label_in_post_enabled: true,
          responsive_web_profile_redirect_enabled: true,
          rweb_tipjar_consumption_enabled: false,
          verified_phone_label_enabled: false,
          subscriptions_verification_info_is_identity_verified_enabled: true,
          subscriptions_verification_info_verified_since_enabled: true,
          highlights_tweets_tab_ui_enabled: true,
          responsive_web_twitter_article_notes_tab_enabled: true,
          subscriptions_feature_can_gift_premium: false,
          creator_subscriptions_tweet_preview_api_enabled: true,
          responsive_web_graphql_timeline_navigation_enabled: true,
        };
        const contractToggles = { withPayments: false, withAuxiliaryUserLabels: true };
        accountUrl = "https://x.com/i/api/graphql/AMIBMjtxEEATh4z8V9GtRg/UserByScreenName?variables=" +
          encodeURIComponent(JSON.stringify(contractVariables)) +
          "&features=" + encodeURIComponent(JSON.stringify(contractFeatures)) +
          "&fieldToggles=" + encodeURIComponent(JSON.stringify(contractToggles));
        accountSource = "static_user_by_screen_name_contract";
      }
      const reply = await fetchJson(accountUrl);
      if (reply.error) return out("account_unconfirmed", { diagnostics: { fetch: reply, account_template_source: accountSource, hook_entries: hook.entries.length, hook_ops: hookOps(), visibility: document.visibilityState } });
      const user = userResultOf(reply.data);
      const screen = String(user && user.core && user.core.screen_name || user && user.legacy && user.legacy.screen_name || "").toLowerCase();
      const rest = numericUid(user && user.rest_id);
      const count = countOf(user || {});
      if (!user || screen !== handle || !rest || count == null) {
        return out("count_unconfirmed", { diagnostics: {
          has_user: !!user, screen_matches: screen === handle, has_uid: !!rest,
          relationship_count: ((user && user.relationship_counts && user.relationship_counts.following) ?? null),
          friends_count: ((user && user.legacy && user.legacy.friends_count) ?? null),
          account_template_source: accountSource,
          hook_entries: hook.entries.length, hook_ops: hookOps(),
          visibility: document.visibilityState,
        } });
      }
      accountUid = rest;
      expectedCount = count;
      accountTemplateSource = accountSource;
    }
    const template = findCaptured("Following", variables => {
      if (variables.userId != null) return String(variables.userId) === accountUid;
      if (variables.user_id != null) return String(variables.user_id) === accountUid;
      return true;
    });
    if (!template) return out("following_template_absent", { diagnostics: { hook_entries: hook.entries.length, hook_ops: hookOps(), visibility: document.visibilityState } });
    const variables = template.variables;
    const variableUser = String(variables.userId || variables.user_id || "");
    if (variableUser && variableUser !== accountUid) {
      return out("template_account_mismatch", { diagnostics: { variable_user_matches: false } });
    }
    if ("userId" in variables) variables.userId = accountUid;
    if ("user_id" in variables) variables.user_id = accountUid;
    if (!("count" in variables) || !Number.isSafeInteger(variables.count) || variables.count < 1 || variables.count > 100) variables.count = 20;
    if (input.cursor) variables.cursor = String(input.cursor);
    else delete variables.cursor;
    template.url.searchParams.set("variables", JSON.stringify(variables));
    const reply = await fetchJson(template.url);
    if (reply.error) {
      return out(reply.error === "http_error" && reply.http_status === 429 ? "rate_limited" : reply.error,
        { diagnostics: { fetch: reply, operation: "Following", visibility: document.visibilityState } });
    }

    const instructions = [];
    const walk = (node, depth) => {
      if (!node || depth > 10 || instructions.length > 8) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1);
        return;
      }
      if (typeof node !== "object") return;
      if (Array.isArray(node.instructions)) instructions.push(node.instructions);
      for (const key of ["data", "user", "result", "timeline", "timeline_v2", "timeline_response"]) {
        if (node[key] && typeof node[key] === "object") walk(node[key], depth + 1);
      }
    };
    walk(reply.data, 0);
    const entries = [];
    for (const set of instructions) {
      for (const instruction of set || []) {
        if (!instruction || typeof instruction !== "object") continue;
        if (Array.isArray(instruction.entries)) entries.push(...instruction.entries);
        if (Array.isArray(instruction.addEntries && instruction.addEntries.entries)) entries.push(...instruction.addEntries.entries);
        if (instruction.entry) entries.push(instruction.entry);
      }
    }
    const users = [];
    let bottomCursor = null;
    let malformed = 0;
    let cursorEntries = 0;
    let userEntries = 0;
    const itemContentsOf = content => {
      const outItems = [];
      const push = value => { if (value && typeof value === "object") outItems.push(value); };
      push(content && content.itemContent);
      push(content && content.item && content.item.itemContent);
      for (const item of (content && Array.isArray(content.items) ? content.items : [])) {
        push(item && item.itemContent);
        push(item && item.item && item.item.itemContent);
      }
      return outItems;
    };
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const entryId = String(entry.entryId || entry.entry_id || "");
      const content = entry.content || entry.entry_content || {};
      const cursorType = String(content.cursorType || content.cursor_type || "").toLowerCase();
      if (entryId.startsWith("cursor-bottom") || cursorType === "bottom") {
        cursorEntries++;
        if (typeof content.value === "string" && content.value) bottomCursor = content.value;
        continue;
      }
      if (entryId.startsWith("cursor-")) { cursorEntries++; continue; }
      const contents = itemContentsOf(content);
      const userLike = entryId.startsWith("user-") || contents.some(item =>
        item.itemType === "TimelineUser" || item.user_results || item.user_result);
      if (!userLike) continue;
      userEntries++;
      let result = null;
      for (const item of contents) {
        result = item.user_results && item.user_results.result || item.user_result && item.user_result.result || result;
        if (result) break;
      }
      if (result && !result.rest_id && (result.user || result.result)) result = result.user || result.result;
      const uid = numericUid(result && result.rest_id || result && result.legacy && result.legacy.id_str);
      if (!uid) { malformed++; continue; }
      const screenName = String(result.core && result.core.screen_name || result.legacy && result.legacy.screen_name || "").toLowerCase();
      const rp = result.relationship_perspectives && result.relationship_perspectives.followed_by;
      const legacy = result.legacy && result.legacy.followed_by;
      const rpBool = typeof rp === "boolean" ? rp : null;
      const legacyBool = typeof legacy === "boolean" ? legacy : null;
      const followback = rpBool != null && legacyBool != null && rpBool !== legacyBool ? "unknown" :
        (rpBool != null ? rpBool : legacyBool) === true ? "yes" :
        (rpBool != null ? rpBool : legacyBool) === false ? "no" : "unknown";
      users.push({
        uid,
        screen_name: /^[a-z0-9_]{1,15}$/.test(screenName) ? screenName : "",
        followback,
        evidence: {
          source: "following_graphql",
          operation: "Following",
          entry_id: entryId || "user-entry",
          typename: typeof result.__typename === "string" ? result.__typename : null,
          relationship_perspectives_followed_by: rpBool,
          legacy_followed_by: legacyBool,
          template_source: "captured_hydration",
        },
      });
    }
    return out("page", {
      account_uid: accountUid,
      expected_count: expectedCount,
      users,
      bottom_cursor: bottomCursor,
      diagnostics: {
        operation: "Following",
        template_source: "captured_hydration",
        account_template_source: accountTemplateSource,
        instructions: instructions.length,
        entries_seen: entries.length,
        user_entries: userEntries,
        cursor_entries: cursorEntries,
        malformed_user_entries: malformed,
        response_bytes: reply.bytes || 0,
        document_visibility: document.visibilityState,
      },
    });
  } catch (error) {
    return out("scan_page_exception", { diagnostics: { exception: String(error && error.message || error).slice(0, 240) } });
  }
}

if (typeof globalThis !== "undefined") {
  globalThis.chromeFollowingScanPage = chromeFollowingScanPage;
}

(() => {
  if (typeof chrome === "undefined" || !chrome.scripting) return;
  const LANE = "x-following-scan";
  const ENDPOINT = "/api/relationship-following-scan-dispatch";
  let busy = false;

  const validLease = value => /^[a-f0-9]{48}$/.test(String(value || ""));
  const validJob = job => job && Number.isSafeInteger(job.run_id) && job.run_id > 0 &&
    job.account === "@ymtuanlive" && job.handle === "ymtuanlive" &&
    job.url === "https://x.com/ymtuanlive/following" &&
    (job.cursor == null || typeof job.cursor === "string") &&
    Number.isSafeInteger(job.page_index) && job.page_index >= 1 &&
    Number.isSafeInteger(job.max_pages);

  async function scanTabOpen(job, ledger) {
    const windowId = await relationshipLaneWindow(LANE).catch(() => null);
    if (!Number.isSafeInteger(windowId)) throw Error("scan_lane_window_unconfirmed");
    const key = String(job.run_id);
    const reservation = await ledger.reserveTemporary({
      lane: LANE,
      key,
      windowId,
      sessionKey: "ym_following_scan:" + key,
    });
    let tab = null;
    let attached = null;
    let referenced = false;
    try {
      tab = await chrome.tabs.create({ windowId, active: false, url: reservation.url });
      if (!tab || tab.incognito || tab.windowId !== windowId || !Number.isSafeInteger(tab.id)) {
        throw Error("scan_tab_binding_unconfirmed");
      }
      for (let i = 0; i < 8 && !(attached && attached.ok); i++) {
        attached = await ledger.attachTemporary(reservation.token, tab, { windowId });
        if (attached && attached.ok) break;
        await new Promise(resolve => setTimeout(resolve, 100));
        tab = await chrome.tabs.get(tab.id).catch(() => null);
        if (!tab) break;
      }
      if (!attached || !attached.ok) throw Error("scan_tab_ledger_unconfirmed");
      await ledger.use(tab.id);
      referenced = true;
      for (let i = 0; i < 20; i++) {
        const live = await chrome.tabs.get(tab.id).catch(() => null);
        if (live && live.url === reservation.url && !live.pendingUrl && live.status === "complete") break;
        await new Promise(resolve => setTimeout(resolve, 100));
        if (i === 19) throw Error("scan_start_page_not_ready");
      }
      if (!await ledger.beginTemporaryNavigation(tab.id, job.url, { expectedLane: LANE, expectedKey: key })) {
        throw Error("scan_navigation_registration_failed");
      }
      const cancel = ledger.noteSelfActivation && ledger.noteSelfActivation(tab.id, windowId, 1500);
      try { await chrome.tabs.update(tab.id, { active: true }); }
      catch { if (cancel) cancel(); }
      await chrome.tabs.update(tab.id, { url: job.url });
      const deadline = Date.now() + 15000;
      let live = null;
      while (Date.now() < deadline) {
        live = await chrome.tabs.get(tab.id).catch(() => null);
        if (live && !live.pendingUrl && live.url === job.url && live.status === "complete") break;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      if (!live || live.url !== job.url || live.pendingUrl) throw Error("scan_navigation_unconfirmed");
      let probe = null;
      for (let i = 0; i < 10 && !probe; i++) {
        [probe] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: url => location.href === url,
          args: [job.url],
        }).catch(() => []);
        if (probe && probe.result === true && typeof probe.documentId === "string") break;
        probe = null;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      if (!probe) throw Error("scan_document_unconfirmed");
      if (!await ledger.settleTemporary(tab.id, { url: job.url, documentId: probe.documentId }, { expectedLane: LANE, expectedKey: key })) {
        throw Error("scan_document_settlement_failed");
      }
      return { tabId: tab.id, windowId, key, documentId: probe.documentId, referenced };
    } catch (error) {
      if (referenced && tab && Number.isSafeInteger(tab.id)) await ledger.release(tab.id).catch(() => {});
      if (tab && Number.isSafeInteger(tab.id) && attached && attached.ok) {
        await ledger.cleanupTemporary(tab.id, { expectedLane: LANE, expectedKey: key, confirmedGone: true }).catch(() => {});
      } else {
        await ledger.abandonTemporary(reservation.token, { createdTabId: tab && tab.id }).catch(() => {});
      }
      throw error;
    }
  }

  async function scanTabClose(handle, ledger) {
    if (!handle || !Number.isSafeInteger(handle.tabId)) return;
    await ledger.release(handle.tabId).catch(() => {});
    await ledger.cleanupTemporary(handle.tabId, {
      expectedLane: LANE,
      expectedKey: handle.key,
      confirmedGone: true,
      retryClose: 2,
    }).catch(() => {});
  }

  function create(deps) {
    const { pairingToken, waiting, reloading } = deps;
    const api = async body => {
      const token = await pairingToken();
      if (!token) throw Error("scan_pairing_absent");
      const response = await fetch(ORIGIN + ENDPOINT, {
        method: "POST",
        cache: "no-store",
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json", "X-YM-Extension-Pairing": token },
        body: JSON.stringify(body),
      });
      const reply = await response.json().catch(() => ({}));
      if (!response.ok) throw Error(reply.error || "scan_dispatch_rejected");
      return reply;
    };

    const finish = async (job, lease, outcome, reason, diagnostics) => {
      try {
        return await api({
          action: "finish",
          run_id: job.run_id,
          lease,
          outcome,
          reason: String(reason || "scan_incomplete").replace(/[^a-z0-9_]/g, "_").slice(0, 80) || "scan_incomplete",
          expected_count: Number.isSafeInteger(job.expected_count) ? job.expected_count : undefined,
          scanned_count: job.scanned_count,
          unique_count: job.unique_count,
          diagnostics: diagnostics || {},
        });
      } catch { return null; }
    };

    const execute = async (initial, lease) => {
      const ledger = globalThis.YangmaoTabLedger;
      if (!ledger) throw Error("scan_tab_ledger_absent");
      let job = initial;
      let handle = null;
      try {
        handle = await scanTabOpen(job, ledger);
        for (;;) {
          if (reloading()) {
            await finish(job, lease, "incomplete", "extension_reloading", { stage: "reload" });
            return;
          }
          if (job.page_index > job.max_pages) {
            await finish(job, lease, "incomplete", "scan_page_limit", { page_index: job.page_index });
            return;
          }
          const request = {
            handle: job.handle,
            url: job.url,
            cursor: job.cursor,
            account_uid: job.account_uid,
            expected_count: job.expected_count,
            page_index: job.page_index,
          };
          let result = null;
          let page = null;
          for (let attempt = 0; attempt < 10; attempt++) {
            try {
              [result] = await chrome.scripting.executeScript({
                target: { tabId: handle.tabId },
                world: "MAIN",
                func: chromeFollowingScanPage,
                args: [request],
              });
            } catch (error) {
              await finish(job, lease, "incomplete", "script_injection_failed", { exception: String(error && error.message || error).slice(0, 200) });
              return;
            }
            try { page = JSON.parse(result && result.result || "{}"); } catch { page = null; }
            if (!page || !["account_template_absent", "following_template_absent"].includes(page.status)) break;
            if (attempt === 9) break;
            await waiting(800);
          }
          if (!page || page.status !== "page") {
            await finish(job, lease, "incomplete", page && page.status || "scan_page_unconfirmed", page && page.diagnostics || {});
            return;
          }
          const accepted = await api({
            action: "page",
            run_id: job.run_id,
            lease,
            cursor_before: job.cursor,
            page_index: job.page_index,
            users: page.users,
            bottom_cursor: page.bottom_cursor,
            expected_count: page.expected_count,
            account_uid: page.account_uid,
            diagnostics: page.diagnostics || {},
          });
          const cursorBefore = job.cursor;
          job = accepted.job;
          const bottom = page.bottom_cursor;
          const repeated = typeof bottom === "string" && bottom === cursorBefore;
          const exhausted = bottom == null || bottom === "";
          const empty = Array.isArray(page.users) && page.users.length === 0;
          if (exhausted || repeated || empty) {
            const reason = exhausted ? "cursor_exhausted" : repeated ? "cursor_repeated" : "empty_page";
            await finish(job, lease, "complete", reason, {
              terminal: { bottom_cursor_present: !exhausted, repeated, empty },
              last_page: page.diagnostics || {},
            });
            return;
          }
          const gap = job.page_gap_ms && Number.isSafeInteger(job.page_gap_ms.minimum) && Number.isSafeInteger(job.page_gap_ms.maximum)
            ? job.page_gap_ms.minimum + Math.floor(Math.random() * Math.max(1, job.page_gap_ms.maximum - job.page_gap_ms.minimum + 1))
            : 2200;
          await waiting(gap);
        }
      } finally {
        await scanTabClose(handle, ledger);
      }
    };

    // busy 只覆盖真实扫页执行期。alarm 每拍顶部 void 本 poll 后,同一同步段
    // 紧随的关系车道闸门(follow/unfollow 尾巴)读取 busy():若 busy 在首个
    // await 之前同步置位,闸门每拍必见 true,尾巴车道被确定性饿死(2027-01-01
    // 实证:0.3.377 部署起 follow/unfollow 全停)。polling 单独承担重入防护。
    let polling = false;
    return {
      busy: () => busy,
      async poll() {
        if (polling || busy || reloading()) return;
        // 反向互斥:关系车道(follow/unfollow/readback)在办时本轮不领扫页单,
        // 避免与尾巴车道同时操作 x.com;扫页执行期 busy=true 反向挡住尾巴。
        if (typeof deps.laneBusy === "function" && deps.laneBusy()) return;
        polling = true;
        try {
          const next = await api({ action: "next" }).catch(() => null);
          const job = next && next.job;
          if (!job) return;
          if (!validJob(job) || !validLease(next.lease)) return;
          busy = true;
          try {
            await execute(job, next.lease);
          } finally {
            busy = false;
          }
        } finally {
          polling = false;
        }
      },
    };
  }

  globalThis.YangmaoFollowingScanTransport = { create };
})();
