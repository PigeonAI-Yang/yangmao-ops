// X 串帖受管执行车道（issue #256）：消费 x_thread 放行后的执行包。
// 服务端 /api/x-thread/transport 是唯一业务时钟：next 给哪段就办哪段，
// 已有意图的段只许对账——本车道没有任何重投路径。首段编排复用
// x-post-forms.js 的 run 协议；2-5 段回复流按同一安全语义在本地驱动：
// 备齐编辑器→begin_segment 落唯一 intent→一次点击→公开回读 reconcile。
(() => {
  const ENDPOINT = "http://127.0.0.1:8774/api/x-thread/transport";
  const COMPOSE = "https://x.com/compose/post";
  const ACCOUNT = "@ymtuanlive";
  const HANDLE = "ymtuanlive";
  const LANE = "x-thread";
  const POST_RE = /^https:\/\/x\.com\/ymtuanlive\/status\/[1-9][0-9]{14,19}$/;
  const SHA = /^[a-f0-9]{64}$/;
  const RECENT_LIMIT = 10;
  const HOME = "https://x.com/home";

  function create(deps) {
    const {engine, pairingToken, waiting, reloading, stops, inspect, typeComposerBody} = deps;
    const debuggerSessions = deps.debuggerSessions || null;
    const createUploadCapture = deps.createUploadCapture || null;
    const tabLedger = deps.tabLedger || globalThis.YangmaoTabLedger;
    // desktopIdentity.shared() 只返回 {fields}，取窗口走模块级 workWindow 访问器
    // （与 screenshotTransport 一致）；绝不能对 shared() 返回值调 workWindow。
    const workWindow = deps.workWindow || (() => globalThis.YangmaoDesktopIdentity.workWindow());
    let busy = false;
    const diag = {polls: 0, last_note: null, last_job: null, last_result: null, last_error: null, active: null, recent_results: []};
    // 在办 job 的证据上下文：阶段、期望落点、最近身份证明/停点/页内探测。
    // busy 保证同一时刻只有一次 execute，run 只活在 execute 生命周期内。
    let run = null;
    // 台账归属同步只服务当前 execute：车道自己导航后的业务落点必须登记，
    // 否则 verifyMine 按初始 about:blank 严格核验，必然误判 url_drifted。
    let activeLedgerKey = null;
    const ledgerAnnotations = new Map();

    function cleanStop(stop) {
      if (!stop) return null;
      if (typeof stop !== "object") return {reason: String(stop).slice(0, 120)};
      return {
        reason: stop.reason == null ? null : String(stop.reason).slice(0, 120),
        ...(stop.http_status !== undefined ? {http_status: stop.http_status} : {}),
        ...(stop.endpoint !== undefined ? {endpoint: String(stop.endpoint).slice(0, 200)} : {}),
      };
    }

    // identity_proof 摘要：判定 + 关键锚点计数 + 逐项信号（命中/矛盾/缺失）。
    // 完整证明对象仍原样留在 result.identity_proof（#270 兼容），这里给
    // evidence 一个有界可读版本，不让诊断心跳被整页文本撑爆。
    function summarizeIdentity(proof) {
      if (!proof || typeof proof !== "object") return null;
      const signals = Array.isArray(proof.evidence) ? proof.evidence.slice(0, 12).map(e => ({
        signal: e?.signal ?? null,
        state: e?.state ?? null,
        ...(e?.href != null ? {href: String(e.href).slice(0, 120)} : {}),
        ...(e?.handle != null ? {handle: String(e.handle).slice(0, 32)} : {}),
        ...(Array.isArray(e?.handles) ? {handles: e.handles.slice(0, 4).map(h => String(h).slice(0, 32))} : {}),
        ...(Array.isArray(e?.details) ? {details: e.details.slice(0, 6).map(d => String(d).slice(0, 80))} : {}),
        ...(e?.ancestors != null ? {ancestors: String(e.ancestors).slice(0, 64)} : {}),
        ...(typeof e?.count === "number" ? {count: e.count} : {}),
      })) : null;
      return {
        verdict: proof.verdict ?? null,
        exact_url: typeof proof.exact_url === "boolean" ? proof.exact_url : null,
        dialogs: typeof proof.dialogs === "number" ? proof.dialogs : null,
        hits: typeof proof.hits === "number" ? proof.hits : null,
        contradictions: typeof proof.contradictions === "number" ? proof.contradictions : null,
        wrong_handle: proof.wrong_handle ?? null,
        account: proof.account ?? null,
        url: typeof proof.url === "string" ? proof.url.slice(0, 200) : null,
        display_name: proof.display_name ?? null,
        signals,
      };
    }

    // 页内探测（inspect/view 结果）的紧凑摘要：保留判定用的关键键与
    // diagnostics 里的候选/作者计数，丢弃正文等大字段。
    function compactDetection(phase, value) {
      if (!value || typeof value !== "object") return null;
      const out = {phase};
      for (const key of ["reason", "editor", "ready", "focused", "clicked", "textSent", "imageSent",
        "removedRequested", "proofReady", "textMatches", "attachmentCount", "uploadError",
        "previewSrc", "uploadedSha", "rebound", "rebound_kind", "stage", "identity_uncertain"]) {
        const v = value[key];
        if (v === undefined) continue;
        out[key] = typeof v === "string" ? v.slice(0, 160) :
          v === null || typeof v === "boolean" || typeof v === "number" ? v : Boolean(v);
      }
      if (value.stop) out.stop = cleanStop(value.stop);
      const d = value.diagnostics;
      if (d && typeof d === "object") {
        const det = {};
        for (const key of ["phase", "location_href", "expected_compose_path", "composer_surface",
          "candidate_count", "writable_count", "dialog_count", "author_matched"]) {
          const v = d[key];
          if (v === undefined) continue;
          det[key] = typeof v === "string" ? v.slice(0, 160) :
            v === null || typeof v === "number" || typeof v === "boolean" ? v : Boolean(v);
        }
        if (Array.isArray(d.candidates)) {
          det.candidates = d.candidates.slice(0, 4).map(item => ({
            reason: item?.reason == null ? null : String(item.reason).slice(0, 80),
            role: item?.role == null ? null : String(item.role).slice(0, 24),
            surface: item?.surface == null ? null : String(item.surface).slice(0, 24),
            reply_binding: item?.reply_binding == null ? null : String(item.reply_binding).slice(0, 40),
            reply_foreign: Boolean(item?.reply_foreign),
            in_dialog: Boolean(item?.in_dialog),
          }));
        }
        if (Array.isArray(d.dialog_topology)) {
          det.dialog_topology = d.dialog_topology.slice(0, 4).map(item => ({
            role: item?.role == null ? null : String(item.role).slice(0, 24),
            nested_child: Boolean(item?.nested_child),
            inside_ancestor_dialog: Boolean(item?.inside_ancestor_dialog),
            contains_textarea: typeof item?.contains_textarea === "number" ? item.contains_textarea : null,
            aria_hidden_ancestor: Boolean(item?.aria_hidden_ancestor),
            child_count: typeof item?.child_count === "number" ? item.child_count : null,
            descendant_count: typeof item?.descendant_count === "number" ? item.descendant_count : null,
          }));
        }
        if (typeof d.mount_signature === "string") det.mount_signature = d.mount_signature.slice(0, 240);
        if (Array.isArray(d.recent_scripts)) {
          det.recent_scripts = d.recent_scripts.slice(-4).map(item => ({
            name: item?.name == null ? null : String(item.name).slice(0, 64),
            ms: typeof item?.ms === "number" ? item.ms : null,
          }));
        }
        if (d.author_check && typeof d.author_check === "object") {
          const a = d.author_check;
          det.author_check = {id_proof: Boolean(a.id_proof), has_display_name: Boolean(a.has_display_name),
            has_portrait: Boolean(a.has_portrait), avatar_nodes: a.avatar_nodes ?? null,
            anchor_hits: a.anchor_hits ?? null, label_hits: a.label_hits ?? null, portrait_hits: a.portrait_hits ?? null};
        }
        if (Object.keys(det).length) out.diagnostics = det;
      }
      return out;
    }

    // 「失败必须带证据」：所有非 confirmed 终局结果（not_submitted /
    // access_stop / error / awaiting_public_readback）统一附结构化 evidence：
    // expected = 本步期望的身份/落点/阶段；observed = 实际停点、页内探测
    // 摘要与身份证明逐项锚点（verdict/hits/contradictions/wrong_handle/
    // signals）。只加诊断字段，不改任何判定或副作用路径。
    function attachEvidence(result, job, tabUrl) {
      if (!result || typeof result !== "object") return result;
      if (result.status === "confirmed") return result;
      if (result.evidence) return result;
      const expected = {
        lane: LANE, day: job.day, task: job.task, release_id: job.release_id,
        index: job.index, state: job.state, account: ACCOUNT,
        home_url: HOME,
        target_url: run?.target_url ?? (job.index === 1 ? COMPOSE : job.parent_url ?? null),
        phase: run?.phase ?? null,
      };
      const observed = {
        status: result.status ?? null,
        reason: result.reason ?? result.stop?.reason ?? null,
        tab_url: typeof tabUrl === "string" ? tabUrl.slice(0, 300) : null,
        stop: cleanStop(result.stop || run?.stop || null),
        identity: summarizeIdentity(run?.proof || result.identity_proof),
        detection: run?.observed || null,
      };
      return {...result, evidence: {expected, observed, at: new Date().toISOString()}};
    }

    // 最近 N 条结果环形记录（diagnostics.recent_results）：只留关键账目
    // 字段，last_result 原样保留兼容。
    function rememberRecent(job, entry) {
      diag.recent_results.push({
        at: entry.at, day: job.day, task: job.task, release_id: job.release_id,
        index: job.index, state: job.state, status: entry.status ?? null,
        reason: entry.reason ?? entry.stop?.reason ?? null,
        intent_recorded: entry.intent_recorded ?? null,
        ...(entry.permalink ? {permalink: entry.permalink} : {}),
        ...(entry.attempt_id ? {attempt_id: entry.attempt_id} : {}),
      });
      while (diag.recent_results.length > RECENT_LIMIT) diag.recent_results.shift();
    }

    async function call(token, body) {
      const response = await fetch(ENDPOINT, {method: "POST", signal: AbortSignal.timeout(12000), headers: {
        "Content-Type": "application/json", "X-YM-Extension-Pairing": token,
      }, body: JSON.stringify(body)});
      let result = null;
      try { result = await response.json(); } catch {}
      if (!response.ok) {
        const reason = typeof result?.error === "string" && result.error ? result.error : ("http_" + response.status);
        throw Object.assign(new Error("xthread_transport_" + response.status), {refusal: reason, status: response.status});
      }
      return result;
    }

    function networkStop(tabId) {
      const entry = stops.get(tabId);
      return entry && entry.reason ? {reason: entry.reason, http_status: entry.http_status, endpoint: entry.endpoint} : null;
    }

    // 业务导航后的归属登记：以浏览器此刻真实的顶层 URL 与同文档探针为准，
    // 一并更新 URL/document_id。只在同 lane/key 下 annotate；用户接管或改址
    // 导致 owner 不符时保持台账原状，绝不把别人的标签说成本车道的。
    async function annotateOwnedCurrent(tabId, expectedUrl) {
      if (!tabLedger?.annotate || !activeLedgerKey) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.incognito || tab.pendingUrl || typeof tab.url !== "string" || !tab.url) return;
      if (typeof expectedUrl === "string" && tab.url !== expectedUrl) return;
      const [doc] = await chrome.scripting.executeScript({target: {tabId, frameIds: [0]},
        func: url => location.href === url, args: [tab.url]}).catch(() => [null]);
      if (doc?.frameId !== 0 || typeof doc.documentId !== "string" || doc.result !== true) return;
      const signature = activeLedgerKey + "\u0000" + tab.url + "\u0000" + doc.documentId;
      if (ledgerAnnotations.get(tabId) === signature) return;
      const ok = await tabLedger.annotate(tabId, {url: tab.url, document_id: doc.documentId},
        {expectedLane: LANE, expectedKey: activeLedgerKey}).catch(() => false);
      if (ok) ledgerAnnotations.set(tabId, signature);
    }

    function snowflakeIso(permalink) {
      const m = typeof permalink === "string" && permalink.match(/\/status\/([1-9][0-9]{14,19})/);
      if (!m) return null;
      try {
        const ms = Number((BigInt(m[1]) >> 22n) + 1288834974657n);
        if (!Number.isFinite(ms) || ms > Date.now() + 300000) return null;
        return new Date(ms).toISOString();
      } catch { return null; }
    }

    // 审定原图取件：按 href 读原件、逐字节核 SHA 与类型、量固有尺寸。
    // 任何一张不符即整段拒绝——配图链没有「先发了再说」。
    async function sourceThreadMedia(list) {
      const out = [];
      for (const img of list || []) {
        if (!SHA.test(img?.id || "") || typeof img.href !== "string" || typeof img.mime !== "string")
          throw new Error("thread_media_packet_unconfirmed");
        const response = await fetch("http://127.0.0.1:8774" + img.href, {cache: "no-store", signal: AbortSignal.timeout(10000)});
        if (!response.ok) throw new Error("thread_media_fetch_failed");
        const blob = await response.blob();
        if (blob.type !== img.mime || !["image/png", "image/jpeg", "image/webp"].includes(blob.type) || blob.size > 4 * 1024 * 1024)
          throw new Error("thread_media_shape_mismatch");
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let raw = "";
        for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
        const base64 = btoa(raw);
        const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(b => b.toString(16).padStart(2, "0")).join("");
        if (sha !== img.id) throw new Error("thread_media_sha_mismatch");
        // 上传会话绑定键（issue #256 点击静默吞帖根治）：FINALIZE URL 上的
        // original_md5 即源文件字节 MD5，提交前门禁按它逐位绑定媒体会话。
        const md5 = globalThis.YangmaoUploadBind?.md5hex ? globalThis.YangmaoUploadBind.md5hex(bytes) : null;
        if (!md5) throw new Error("thread_media_packet_unconfirmed");
        const bmp = await createImageBitmap(new Blob([bytes], {type: blob.type}), {imageOrientation: "from-image"});
        try {
          out.push({id: img.id, sha, md5, mime: blob.type, base64, bytes_len: bytes.length, width: bmp.width, height: bmp.height});
        } finally { bmp.close(); }
      }
      return out;
    }

    // 文档绑定注入：所有页内读取钉死在同一 documentId，文档更换即失败。
    async function evalIn(tabId, documentId, func, args = []) {
      const target = documentId ? {tabId, documentIds: [documentId]} : {tabId, frameIds: [0]};
      const [entry] = await chrome.scripting.executeScript({target, func, args}).catch(err => [null]);
      if (!entry || entry.frameId !== 0 || (documentId && entry.documentId !== documentId))
        throw new Error("thread_document_changed");
      return entry.result;
    }

    // inspect 相位读取：与短帖共享同一 in-page 核验器，expected 形状照搬短帖。
    async function view(tabId, documentId, phase, expected) {
      const stop = networkStop(tabId);
      if (stop) {
        if (run) run.stop = stop;
        return {stop};
      }
      let result;
      try {
        result = await evalIn(tabId, documentId, inspect, [phase, expected]);
        result = result || {reason: "script_result_missing"};
      } catch (error) {
        result = {reason: String(error?.message || error).slice(0, 160)};
      }
      if (run) {
        run.phase = phase;
        if (result.stop) run.stop = result.stop;
        run.observed = compactDetection(phase, result);
      }
      return result;
    }

    // mutation 取证的有界副本：三态判决字段全留（seen/status/error_code/
    // derived），响应体截到 1200 字节——X 错误回执的 errors 数组与 code
    // 在前几百字节内，后段是模板填充；tail 样本留 12 条足够分辨「端点
    // 改名 vs 整体不可见」。
    function compactMutationEvidence(ev) {
      if (!ev || typeof ev !== "object") return null;
      if (ev.error) return {seen: ev.seen ?? null, error: String(ev.error).slice(0, 120)};
      return {
        seen: ev.seen === true,
        truncated: ev.truncated || 0,
        mutations: (ev.mutations || []).map(m => ({
          seen: m.seen === true,
          request_id: m.request_id == null ? null : String(m.request_id).slice(0, 40),
          response_status: m.response_status ?? null,
          error_code: m.error_code == null ? null : String(m.error_code).slice(0, 160),
          ...(m.derived ? {derived: m.derived} : {}),
          ...(typeof m.response_body === "string" ? {response_body: m.response_body.slice(0, 1200)} :
            m.body_error ? {body_error: String(m.body_error).slice(0, 120)} : {}),
        })),
        graphql_tail_sample: ev.graphql_tail_sample ? {
          tails: (ev.graphql_tail_sample.tails || []).slice(0, 12),
          truncated: ev.graphql_tail_sample.truncated || 0,
        } : null,
      };
    }

    // 上传链路证据的有界副本：逐请求命令/参数/状态/响应体截断——回执
    // 需要能复盘 INIT→FINALIZE 协议全谱，但 APPEND 与二进制永不进表。
    function compactUploadEvidence(entries) {
      if (!Array.isArray(entries)) return null;
      const compactUrl = (url) => {
        try {
          const u = new URL(url);
          return u.pathname + "?" + [...u.searchParams.entries()]
            .filter(([k]) => ["command", "media_id", "total_bytes", "media_type", "original_md5", "segment_index"].includes(k))
            .map(([k, v]) => k + "=" + v).join("&");
        } catch { return String(url || "").slice(0, 160); }
      };
      // 与 upload-bind.js 的短帖证据同形:APPEND 分片二进制不进表,
      // INIT/FINALIZE 关键链优先,诊断副本按预算截尾,不能顶破回执存档帽。
      const critical = [];
      const supplemental = [];
      for (const e of entries) {
        if ((e.command || "") === "APPEND") continue;
        (["INIT", "FINALIZE"].includes(e.command) ? critical : supplemental).push(e);
      }
      const out = [];
      let budget = 12000;
      for (const e of critical.concat(supplemental)) {
        const item = {
          command: e.command || null,
          at: e.at || 0,
          url: compactUrl(e.url).slice(0, 240),
          postData: typeof e.postData === "string" ? e.postData.slice(0, 240) : null,
          status: e.responseStatus ?? null,
          body: typeof e.responseBody === "string" ? e.responseBody.slice(0, 320) : null,
          body_error: e.bodyError || null,
        };
        const cost = JSON.stringify(item).length + 1;
        if (cost > budget) break;
        out.push(item);
        budget -= cost;
        if (out.length >= 24) break;
      }
      return out;
    }

    function compactClickReading(reading) {
      if (!reading || typeof reading !== "object") return null;
      return {
        x: Number.isFinite(reading.x) ? reading.x : null,
        y: Number.isFinite(reading.y) ? reading.y : null,
        width: Number.isFinite(reading.width) ? reading.width : null,
        height: Number.isFinite(reading.height) ? reading.height : null,
        hit: typeof reading.hit === "boolean" ? reading.hit : null,
        visible: typeof reading.visible === "boolean" ? reading.visible : null,
        visibility_state: reading.visibility_state == null ? null : String(reading.visibility_state).slice(0, 24),
        label: reading.label == null ? null : String(reading.label).slice(0, 40),
        reason: reading.reason == null ? null : String(reading.reason).slice(0, 80),
        error: reading.error == null ? null : String(reading.error).slice(0, 120),
      };
    }

    async function activateForInteraction(tabId, phase) {
      const errors = [];
      const readTab = () => chrome.tabs.get(tabId).catch(error => {
        errors.push("tabs_get:" + String(error?.message || error).slice(0, 100));
        return null;
      });
      const readWindow = windowId => chrome.windows.get(windowId).catch(error => {
        errors.push("windows_get:" + String(error?.message || error).slice(0, 100));
        return null;
      });
      const beforeTab = await readTab();
      if (!beforeTab) return {ok: false, phase, errors};
      const beforeWin = await readWindow(beforeTab.windowId);
      let tabUpdateOk = null, windowUpdateOk = null;
      if (beforeTab.active !== true) {
        const updated = await chrome.tabs.update(tabId, {active: true}).catch(error => {
          errors.push("tabs_update:" + String(error?.message || error).slice(0, 100));
          return null;
        });
        tabUpdateOk = updated != null;
      }
      if (beforeWin && beforeWin.focused !== true) {
        const updated = await chrome.windows.update(beforeWin.id, {focused: true}).catch(error => {
          errors.push("windows_update:" + String(error?.message || error).slice(0, 100));
          return null;
        });
        windowUpdateOk = updated != null;
      }
      const afterTab = await readTab();
      const afterWin = afterTab ? await readWindow(afterTab.windowId) : null;
      let visibilityState = null;
      if (afterTab?.active === true)
        visibilityState = await evalIn(tabId, null, () => document.visibilityState || null).catch(() => null);
      const ok = afterTab?.active === true && afterWin?.focused === true &&
        visibilityState !== "hidden" && visibilityState !== "prerender";
      return {
        ok, phase, errors,
        tab_active_before: beforeTab.active ?? null,
        window_focused_before: beforeWin?.focused ?? null,
        window_state_before: beforeWin?.state ?? null,
        tab_update_ok: tabUpdateOk,
        window_update_ok: windowUpdateOk,
        tab_active_after: afterTab?.active ?? null,
        window_focused_after: afterWin?.focused ?? null,
        window_state_after: afterWin?.state ?? null,
        visibility_state: visibilityState,
      };
    }

    async function trustedClick(tabId, aim, owner) {
      if (!debuggerSessions?.acquire || !debuggerSessions?.release || !chrome.debugger?.sendCommand)
        return {dispatched: false, reason: "debugger_sessions_unavailable"};
      let acquired = false;
      try {
        await debuggerSessions.acquire(tabId, owner);
        acquired = true;
      } catch (error) {
        return {dispatched: false, reason: "debugger_attach_unconfirmed", error: String(error?.message || error).slice(0, 120)};
      }
      try {
        const readings = [];
        for (let round = 0; round < 3; round++) {
          let reading = null;
          try { reading = await aim(); }
          catch (error) { reading = {error: String(error?.message || error).slice(0, 120)}; }
          readings.push(reading);
          if (round < 2) await waiting(130);
        }
        const target = readings.at(-1) || null;
        const previous = readings.length > 1 ? readings.at(-2) : null;
        const base = {readings: readings.map(compactClickReading)};
        if (target?.stop) return {...base, dispatched: false, stop: target.stop, reason: "access_stop"};
        if (!target || target.error) return {...base, dispatched: false, reason: "target_missing", target: compactClickReading(target)};
        if (target.reason) return {...base, dispatched: false, reason: target.reason, target: compactClickReading(target)};
        const finite = target && Number.isFinite(target.x) && Number.isFinite(target.y);
        if (!finite || target.visible !== true) return {...base, dispatched: false, reason: "target_not_visible", target: compactClickReading(target)};
        if (target.visibility_state && target.visibility_state !== "visible")
          return {...base, dispatched: false, reason: "document_not_visible", target: compactClickReading(target)};
        if (target.hit !== true) return {...base, dispatched: false, reason: "hit_miss", target: compactClickReading(target)};
        const stable = previous && Number.isFinite(previous.x) && Number.isFinite(previous.y) &&
          previous.hit === true && previous.visible === true &&
          Math.abs(previous.x - target.x) < 0.5 && Math.abs(previous.y - target.y) < 0.5;
        if (!stable) return {...base, dispatched: false, reason: "target_unstable", target: compactClickReading(target)};
        const {x, y} = target;
        try {
          await chrome.debugger.sendCommand({tabId}, "Input.dispatchMouseEvent", {type: "mouseMoved", x, y, button: "none"});
          await chrome.debugger.sendCommand({tabId}, "Input.dispatchMouseEvent", {type: "mousePressed", x, y, button: "left", clickCount: 1});
        } catch (error) {
          return {...base, dispatched: false, reason: "click_dispatch_unconfirmed", click_unknown: true,
            error: String(error?.message || error).slice(0, 120), target: compactClickReading(target)};
        }
        await waiting(60);
        try {
          await chrome.debugger.sendCommand({tabId}, "Input.dispatchMouseEvent", {type: "mouseReleased", x, y, button: "left", clickCount: 1});
        } catch (error) {
          return {...base, dispatched: false, reason: "click_release_unconfirmed", click_unknown: true,
            error: String(error?.message || error).slice(0, 120), target: compactClickReading(target)};
        }
        return {...base, dispatched: true, reason: "dispatched", target: compactClickReading(target)};
      } finally {
        if (acquired) await debuggerSessions.release(tabId, owner).catch(() => {});
      }
    }

    // 身份确认（与短帖 identity 相位同语义，background.js:3909-3955）：
    // 在精确 URL 的 /home 上用同一 YangmaoIdentityProof.inPage(account,
    // startURL) 判定——exact_url 成立、无弹层、≥2 独立证据命中才
    // confirmed；任何矛盾锚点（wrong）立即拒绝：不播种、不导航撰写面、
    // 不落任何意图。
    // 旧实现在 /compose/post 上以 null expectedUrl 调 inPage：按证明契约
    // exact_url 恒 false（该页永远不可能 confirmed），且撰写页壳上任何
    // 矛盾锚点（非本号单段链接/文本）都被矛盾优先规则直接判 wrong →
    // 每次 poll 都 wrong_account。
    async function confirmHomeIdentity(tabId, expected, windowEnd) {
      const inPage = globalThis.YangmaoIdentityProof?.inPage;
      if (typeof inPage !== "function") return {reason: "identity_proof_unavailable"};
      if (run) { run.phase = "identity_home"; run.target_url = expected.startURL; }
      await chrome.tabs.update(tabId, {url: expected.startURL});
      try {
        await waitHydrated(tabId, windowEnd);
        await annotateOwnedCurrent(tabId, expected.startURL);
      } catch (error) {
        if (error?.stop) return {stop: error.stop};
        return {reason: String(error?.message || error).slice(0, 160)};
      }
      let documentId = null, last = null;
      // 与短帖 identityWait 同界：本地最多 120 轮（约 60s），且不越过本单
      // 执行窗；wrong 立即中止，其余持续探测到 confirmed 或边界耗尽。
      for (let round = 0; round < 120; round++) {
        const stop = networkStop(tabId);
        if (stop) return {stop};
        if (!documentId) {
          const [doc] = await chrome.scripting.executeScript({target: {tabId, frameIds: [0]}, func: () => 1}).catch(() => [null]);
          if (doc?.documentId) documentId = doc.documentId;
        }
        if (documentId) {
          let proof = null;
          try {
            proof = await evalIn(tabId, documentId, inPage, [expected.account, expected.startURL]);
          } catch { documentId = null; }
          if (proof && typeof proof === "object") {
            last = proof;
            if (run) run.proof = proof;
            if (proof.verdict === "wrong") return {reason: "wrong_account", identity_proof: proof};
            if (proof.verdict === "confirmed") return {identity_proof: proof};
          }
        }
        if (Date.now() >= windowEnd) break;
        await waiting(500);
      }
      return {reason: "home_account_unconfirmed", ...(last ? {identity_proof: last} : {})};
    }

    // 撰写器归属播种：首页已确认的 identity_proof（display_name/portrait）
    // 连同 nonce 写进本页全局，并挂进 expected.identity_proof——与短帖
    // open_native 播种（background.js:744）和撰写期错号证明短路
    // （background.js:1354）同语义：撰写页不再自行要求 confirmed（该页
    // 契约上不可能），也不再因页面杂锚点被判 wrong；作者归属仍由 inspect
    // 的 authorProven + nonce 闸把关。
    async function seedOwnComposer(tabId, documentId, expected, proof) {
      const seedFn = (nonce, account, displayName, portrait) => {
        globalThis.__ymOwnComposer = {nonce, account, displayName, portrait};
        return {seeded: Boolean(globalThis.__ymOwnComposer)};
      };
      if (!proof || proof.verdict !== "confirmed")
        return {reason: "home_account_unconfirmed", ...(proof ? {identity_proof: proof} : {})};
      for (let round = 0; round < 40; round++) {
        const stop = networkStop(tabId);
        if (stop) return {stop};
        const seeded = await evalIn(tabId, documentId, seedFn,
          [expected.nonce, expected.account, proof.display_name || null, proof.portrait || null]).catch(() => null);
        if (seeded?.seeded) {
          expected.identity_proof = proof;
          if (run) run.proof = proof;
          return seeded;
        }
        await waiting(500);
      }
      return {reason: "composer_seed_unconfirmed"};
    }

    // 页内扫描（首帖候选/回复候选/公开回读共用原语）。纯函数注入，无服务端状态。
    function scanPostsInPage(spec) {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
      const all = (root, sel) => [...(root?.querySelectorAll(sel) || [])].filter(visible);
      const norm = s => String(s || "").replace(/\r\n/g, "\n").replace(/[  ]/g, " ").replace(/​/g, "").replace(/\n+$/, "");
      // 长帖在本号主页/线程列表会被 X 折叠：可见正文只是全文前缀，尾部常带
      // ellipsis 或 Show more。列表扫描只负责找候选，允许「唯一且足够长的
      // 逐字前缀」出线；是否确认仍由 permalink 详情页全文精确回读把守。
      const canon = s => norm(s).replace(/\s+/g, " ").trim();
      const stripFoldTail = s => canon(s)
        .replace(/(?:\s*(?:…|\.\.\.|show more|show this thread|显示更多|查看更多|展开更多))+$/i, "")
        .trim();
      const foldedPrefixMatch = rowBody => {
        const expectedProbe = stripFoldTail(spec.body);
        const rowProbe = stripFoldTail(rowBody);
        if (!rowProbe || !expectedProbe) return false;
        if (rowProbe === expectedProbe) return true;
        return rowProbe.length >= Math.min(80, expectedProbe.length) && expectedProbe.startsWith(rowProbe);
      };
      const uniqueFoldedCandidate = candidates => {
        const matches = candidates.filter(r => foldedPrefixMatch(r.body));
        return matches.length === 1 ? matches[0] : null;
      };
      const commonPrefixLength = (a, b) => {
        const end = Math.min(String(a || "").length, String(b || "").length);
        let index = 0;
        while (index < end && a[index] === b[index]) index++;
        return index;
      };
      const articles = all(document, 'article[data-testid="tweet"],article')
        .filter(row => !row.parentElement?.closest('article[data-testid="tweet"],article'));
      // X 详情页的焦距帖时间戳是纯文本不是链接（12-28 实证风险）：此时
      // location 本身就是 X 给的 canonical 指派——只有首个顶层 article
      // 允许用 location 回填 permalink，其余卡片仍只认自己的时间链接。
      const focalStatus = (() => {
        const m = location.pathname.match(/^\/[A-Za-z0-9_]{1,15}\/status\/[1-9][0-9]{14,19}/);
        return m ? "https://x.com" + m[0] : null;
      })();
      const firstRow = articles[0] || null;
      // 12-29 生产实证：X 时间线卡片可能不再把 time[datetime] 包进 status
      // 链接。与 x-read-scan 的生产提取同族，canonical status 链接按
      // timed canonical 优先、canonical 首个兜底；引用卡/嵌套卡里的他人
      // status 链接不得冒充本帖 permalink。最终入账仍只认详情页全文精确回读。
      const quoteSel = 'div[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]';
      const quoteRoots = card => [...card.querySelectorAll(quoteSel)].filter(el =>
        el.querySelector('a[href*="/status/"]') || el.querySelector("time[datetime]") ||
        el.querySelector('[data-testid="tweetText"],[data-testid="tweetPhoto"],[data-testid="quoteTweet"]'));
      const inQuote = (card, node, quotes) => {
        const quote = node.closest(quoteSel);
        return Boolean(quote && card.contains(quote) && quotes.includes(quote));
      };
      const read = row => {
        const quotes = quoteRoots(row);
        const links = [...row.querySelectorAll('a[href*="/status/"]')].filter(link => !inQuote(row, link, quotes)).map(link => {
          const href = link.getAttribute("href") || "";
          const canonical = href.match(/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i);
          return {time: Boolean(link.querySelector("time")), canonical};
        });
        const canonicalLinks = links.filter(link => link.canonical);
        const ownLink = links.find(link => link.time && link.canonical) || canonicalLinks[0] || null;
        const permalink = ownLink ? "https://x.com/" + ownLink.canonical[1].toLowerCase() + "/status/" + ownLink.canonical[2] :
          (row === firstRow && focalStatus ? focalStatus : null);
        const textNode = row.querySelector('[data-testid="tweetText"]') || row.querySelector('[dir="auto"][lang]');
        const body = norm(textNode ? textNode.innerText : "");
        const author = (() => {
          const anchor = all(row, 'a[href^="https://x.com/"],a[href^="/"]').find(a =>
            /^\/[a-z0-9_]{1,15}$/i.test(new URL(a.href).pathname));
          const m = (row.innerText || "").match(/@([a-z0-9_]{1,15})\b/i);
          return m ? m[1].toLowerCase() : (anchor ? new URL(anchor.href).pathname.slice(1).toLowerCase() : null);
        })();
        const replyNodes = all(row, '[data-testid="replyingTo"],[data-testid="replyContext"],[dir="auto"],[aria-label]')
          .filter(node => !node.closest('[data-testid="tweetText"]'));
        const replyCtx = replyNodes
          .some(node => /(?:replying to|正在回复|正在回覆|回复给|回覆給|回覆给|回复|回覆)\s*@/i.test(node.innerText || node.getAttribute("aria-label") || ""));
        const replyTo = (() => {
          for (const node of replyNodes) {
            const m = (node.innerText || node.getAttribute("aria-label") || "").match(/(?:replying to|正在回复|正在回覆|回复给|回覆給|回覆给|回复|回覆)\s*@([a-z0-9_]{1,15})/i);
            if (m) return m[1].toLowerCase();
          }
          return null;
        })();
        const photos = all(row, '[data-testid="tweetPhoto"] img,img[src*="pbs.twimg.com/media/"]')
          .filter(img => { try { return new URL(img.currentSrc || img.src).pathname.startsWith("/media/"); } catch { return false; } });
        const loaded = photos.filter(img => img.complete && img.naturalWidth > 0 && img.naturalHeight > 0);
        return {permalink, body, author, replyContext: replyCtx, replyTo, imageCount: photos.length, loadedCount: loaded.length,
          statusLinkCount: links.length, timedStatusLinkCount: links.filter(link => link.time).length};
      };
      const rows = articles.map(read);
      const scanSummary = eligibleRows => {
        const expectedProbe = stripFoldTail(spec.body);
        const overlapRows = eligibleRows.map(r => {
          const probe = stripFoldTail(r.body);
          return {
            permalink_tail: r.permalink ? r.permalink.slice(-6) : null,
            probe_len: probe.length,
            overlap: commonPrefixLength(probe, expectedProbe),
          };
        }).sort((a, b) => b.overlap - a.overlap).slice(0, 4);
        return {
          article_count: rows.length,
          permalink_count: rows.filter(r => r.permalink).length,
          status_link_count: rows.reduce((sum, r) => sum + (r.statusLinkCount || 0), 0),
          timed_status_link_count: rows.reduce((sum, r) => sum + (r.timedStatusLinkCount || 0), 0),
          author_match_count: rows.filter(r => r.author === spec.handle).length,
          reply_context_count: rows.filter(r => r.replyContext).length,
          eligible_count: eligibleRows.length,
          exact_count: eligibleRows.filter(r => r.body === spec.body).length,
          folded_count: eligibleRows.filter(r => foldedPrefixMatch(r.body)).length,
          max_overlap: overlapRows[0]?.overlap || 0,
          overlap_rows: overlapRows,
        };
      };
      if (spec.mode === "find_root") {
        const rootRows = rows.filter(r => r.permalink && r.author === spec.handle && !r.replyContext);
        const hit = rootRows.find(r => r.body === spec.body) || uniqueFoldedCandidate(rootRows);
        return {permalink: hit?.permalink || null, scanned: rows.length, scan: scanSummary(rootRows)};
      }
      if (spec.mode === "find_reply") {
        const parentIndex = rows.findIndex(r => r.permalink === spec.parent_url);
        // issue #256 迭代3 生产实证：线程页里对父帖的直接回复从不渲染
        // 「回复 @…」上下文行（2026-12-30 线程页全部 5 行含外人回复的
        // reply_context_count 均为 0）——上下文只在嵌套更深（深度≥2）
        // 的回复与时间线卡片上出现。线程页的串帖证据是位置：X 把祖先链
        // 渲染在焦距父帖上方、后代回复渲染在其下方，因此「作者行出现在
        // 父帖行之后」本身就是串帖证据，与逐字正文/唯一折叠前缀共同构成
        // 资格；replyTo 上下文保留为并列的强证据（嵌套/时间线场景）。
        const replyRows = rows.filter((r, i) => r.permalink && r.permalink !== spec.parent_url && r.author === spec.handle &&
          (r.replyTo === spec.handle || (parentIndex >= 0 && i > parentIndex)));
        const hit = replyRows.find(r => r.body === spec.body) || uniqueFoldedCandidate(replyRows);
        return {permalink: hit?.permalink || null, parent_index: parentIndex, scanned: rows.length, scan: scanSummary(replyRows)};
      }
      if (spec.mode === "read_post") {
        const hitIndex = rows.findIndex(r => r.permalink === spec.permalink);
        if (hitIndex < 0) return {found: false, scanned: rows.length};
        const hit = rows[hitIndex];
        // 回复详情页的焦距帖同样不渲染「回复 @…」上下文行；该页的串帖
        // 证据是 X 把父帖（及祖先链）渲染在焦距帖上方的上下文区。
        const parentAbove = spec.parent_url ?
          rows.slice(0, hitIndex).some(r => r.permalink === spec.parent_url) : false;
        return {found: true, ...hit, first: rows[0]?.permalink === spec.permalink, parent_above: parentAbove};
      }
      return {reason: "unknown_scan_mode"};
    }

    // 公开原帖精确回读：导航到永久链接所在页，逐字核正文/作者/形态/媒体实载。
    async function readPublicPost(tabId, permalink, expectedBody, expectsReply, expectImages, parentUrl) {
      if (run) { run.phase = "public_readback"; run.target_url = permalink; }
      await chrome.tabs.update(tabId, {url: permalink});
      const deadline = Date.now() + 30000;
      let documentId = null;
      for (;;) {
        const stop = networkStop(tabId);
        if (stop) return {stop};
        const current = await chrome.tabs.get(tabId).catch(() => null);
        if (!current) return {reason: "business_tab_lost"};
        if (current.url && current.url.startsWith("https://x.com/") && !current.pendingUrl) {
          const probe = await evalIn(tabId, null, () => ({
            href: location.href, article: Boolean(document.querySelector("article")),
          })).catch(() => null);
          if (probe?.article) {
            const [doc] = await chrome.scripting.executeScript({target: {tabId, frameIds: [0]}, func: () => 1}).catch(() => [null]);
            documentId = doc?.documentId || null;
            break;
          }
        }
        if (Date.now() >= deadline) return {reason: "public_page_hydration_timeout"};
        await waiting(600);
      }
      if (!documentId) return {reason: "public_document_unbound"};
      await annotateOwnedCurrent(tabId, permalink);
      const spec = {mode: "read_post", permalink, parent_url: parentUrl || null};
      for (let round = 0; round < 30; round++) {
        const stop = networkStop(tabId);
        if (stop) return {stop};
        const scan = await evalIn(tabId, documentId, scanPostsInPage, [spec]).catch(() => null);
        if (scan?.found) {
          if (scan.author !== HANDLE || scan.body !== expectedBody) return {reason: "public_post_unconfirmed"};
          if (!expectsReply && scan.replyContext) return {reason: "public_post_unconfirmed"};
          // 迭代3：焦距回复自身不渲染「回复 @…」上下文；父帖在上方
          // 上下文区出现（parent_above）与 replyTo 互为并列串帖证据。
          if (expectsReply && scan.replyTo !== HANDLE && !scan.parent_above)
            return {reason: "public_post_unconfirmed"};
          const published = snowflakeIso(permalink);
          if (!published) return {reason: "public_post_unconfirmed"};
          return {
            document_id: documentId, url: permalink, permalink, account: ACCOUNT, body: scan.body,
            published_at: published, media_verified: scan.imageCount === expectImages &&
              (expectImages === 0 || scan.loadedCount === expectImages),
            image_count: scan.imageCount, image_loaded: scan.loadedCount === expectImages,
          };
        }
        await waiting(700);
      }
      return {reason: "public_post_unconfirmed"};
    }

    // 上传管线完成门禁（issue #256 点击静默吞帖根治）：预览瓷砖由 blob:
    // 本地对象 URL 即时渲染，不代表平台已完成上传；X 回复提交钮在上传
    // 未竟时不置 disabled，trusted click 机械命中却被客户端静默吞掉——
    // 无 toast、无错误、撰写器不关。12-30 实机取证（attempt c6372112）
    // 三读 hit=true/visible=true 而 final_composer_open 恒 true、零 toast
    // 即此形态。段2 配图为 2.3MB PNG，注入到点击仅 2-3 秒，上传未竟即
    // 出手是顺理根因。门禁语义与短帖 orderedObserve 同源；第二迭代起
    // 绑定键从单通道 md5 拓为链路证据（FINALIZE 带 md5 按 md5、缺位按
    // INIT 精确字节+MIME 缝链），并要求服务端处理终局——等不到即
    // 未提交（此时意图未落，车道下一拍安全重办，绝无重投风险）。
    async function awaitThreadUploads(tabId, capture, mediaList, windowEnd) {
      const bind = globalThis.YangmaoUploadBind;
      const diag = [];
      // 链路版门禁（第二迭代）：FINALIZE 不再绑 URL md5 单通道——12-30 实机
      // 取证证明 X 客户端对该类上传根本不在 URL 带 original_md5。链路证据
      // 按 INIT(字节+MIME)→响应 media_id→FINALIZE 2xx 缝合,异步处理以
      // processing_info/STATUS 终局裁决;证据不完整时以管道静默 3s 兜底
      // ——客户端对未竟处理必定持续轮询,静默即客户端自认终局。
      // 终态分辨（慢/没发/停滞三分）语义不变,失败一律在意图落账前。
      let lastSignature = null, frozenRounds = 0;
      const failClosed = async (reason, extra = {}) => ({
        reason, stage: "upload_finalize",
        upload_counts: capture.uploadCounts(),
        upload_diag: diag.slice(-8),
        upload_evidence: compactUploadEvidence(await capture.uploadEvidence()),
        ...extra});
      for (let round = 0; round < 240; round++) {
        const stop = networkStop(tabId);
        if (stop) return {stop};
        const evidence = await capture.uploadEvidence();
        const counts = capture.uploadCounts();
        const collected = bind.collectUploadChains(evidence);
        const binding = bind.bindChains(
          mediaList.map(m => ({md5: m.md5, bytes_len: m.bytes_len, mime: m.mime})),
          collected.chains);
        const badResponses = Object.entries(counts.responses || {})
          .filter(([status]) => !(Number(status) >= 200 && Number(status) < 300))
          .map(([status, n]) => ({status: Number(status), count: n}));
        const boundIds = new Set(binding.positions.filter(p => p.bound).map(p => p.media_id));
        const boundChains = collected.chains.filter(c => boundIds.has(c.media_id));
        const failedChains = boundChains.filter(c => c.processing === "failed");
        const lastActivity = Math.max(0, ...collected.chains.map(c => c.last_activity_at || 0),
          ...evidence.map(e => e.at || 0));
        const silentMs = lastActivity ? Date.now() - lastActivity : 0;
        // 处理终局:显式 complete/succeeded 即决;failed 硬失败;pending/
        // unknown 由静默兜底——客户端对未竟处理必定按 check_after_secs
        // 持续轮询 STATUS,管道静默 3s 即客户端视角的终局到达。
        const processingOk = boundChains.length > 0 && boundChains.every(c =>
          c.processing === "complete" || c.processing === "succeeded" ||
          (c.processing !== "failed" && silentMs >= 3000));
        const finalizeOk = boundChains.length > 0 && boundChains.every(c =>
          c.finalize && typeof c.finalize.status === "number" &&
          c.finalize.status >= 200 && c.finalize.status < 300);
        const ready = binding.all_bound && !collected.contradictions.length &&
          !badResponses.length && finalizeOk && processingOk;
        const uploadsTotal = counts.init + counts.append + counts.finalize + counts.other;
        diag.push({round, at: Date.now(), init: counts.init, append: counts.append,
          finalize: counts.finalize, md5_sessions: counts.md5_sessions,
          chains: collected.chains.length, bound: binding.all_bound,
          processing: boundChains.map(c => c.processing).join(","),
          silent_ms: silentMs, contradictions: collected.contradictions.length,
          bad_responses: badResponses.length});
        if (ready)
          return {ready: true, rounds: round + 1, finalize_ms_span: counts.finalize_ms_span ?? null,
            media_ids: binding.positions.map(p => p.media_id),
            chain_proof: binding.positions.map(p => p.chain || null)};
        if (failedChains.length)
          return failClosed("thread_upload_processing_failed",
            {failed_media_ids: failedChains.map(c => c.media_id)});
        if (uploadsTotal === 0 && round >= 20)
          return failClosed("thread_upload_never_started");
        const signature = uploadsTotal + "/" + counts.finalize + "/" + collected.chains.length + "/" +
          boundChains.map(c => c.processing).join(",");
        frozenRounds = signature === lastSignature ? frozenRounds + 1 : 0;
        lastSignature = signature;
        if (uploadsTotal > 0 && frozenRounds >= 30)
          return failClosed("thread_upload_finalize_unconfirmed");
        if (Date.now() + 500 >= windowEnd) break;
        await waiting(500);
      }
      return failClosed("thread_upload_finalize_unconfirmed");
    }

    // 撰写器准备共用管线：首页身份已确认→导航原生撰写面→播种归属→
    // 等挂载→逐字输入→按序装图→就绪复读。返回简报或 {stop}/{reason}。
    async function prepareComposerSurface(tabId, expected, mediaList, windowEnd, homeProof, capture) {
      if (!homeProof || homeProof.verdict !== "confirmed")
        return {reason: "home_account_unconfirmed", ...(homeProof ? {identity_proof: homeProof} : {})};
      const mounted = {documentId: null};
      const [doc] = await chrome.scripting.executeScript({target: {tabId, frameIds: [0]}, func: () => 1}).catch(() => [null]);
      if (!doc?.documentId) return {reason: "composer_document_unbound"};
      mounted.documentId = doc.documentId;
      // inspect 的 nonce 归属闸先于一切撰写器读取：先在本页播种（沿用首页
      // 已确认的身份证明），再进入挂载等待——顺序颠倒时每次读取都是
      // composer_document_changed。
      const seeded = await seedOwnComposer(tabId, mounted.documentId, expected, homeProof);
      if (seeded.stop) return seeded;
      if (!seeded.seeded) return {reason: seeded.reason || "composer_seed_unconfirmed",
        ...(seeded.identity_proof ? {identity_proof: seeded.identity_proof} : {})};
      // 播种后核验撰写器挂载（nonce 闸此刻起生效）。
      let bound = null;
      for (let round = 0; round < 60; round++) {
        const stop = networkStop(tabId);
        if (stop) return {stop};
        const value = await view(tabId, mounted.documentId, "composer", expected);
        if (value.stop) return value;
        if (["wrong_account", "wrong_composer", "composer_ambiguous", "composer_document_changed"].includes(value.reason))
          return value;
        if (value.editor) { bound = value; break; }
        if (Date.now() >= windowEnd) return {reason: "execution_window_elapsed", stage: "composer_bind"};
        await waiting(500);
      }
      if (!bound) return {reason: "composer_unconfirmed"};
      const focused = await view(tabId, mounted.documentId, "prepare_text", expected);
      if (focused.stop) return focused;
      if (!focused.focused) return {reason: focused.reason || "text_focus_unconfirmed"};
      const typed = await typeComposerBody(tabId, expected.body, {
        documentId: mounted.documentId, identity: expected,
        stopCheck: () => networkStop(tabId),
      });
      if (typed.stop) return {stop: typed.stop};
      if (!typed.textSent) return {reason: typed.reason || "text_not_landing", stage: "typing"};
      // 配图：单图走 v1 单图相位，多图走有序绑定相位（同一原生 file input 一次多选）。
      if (mediaList.length) {
        const uploadExpected = {...expected};
        if (mediaList.length === 1) {
          uploadExpected.media = {sha: mediaList[0].sha, base64: mediaList[0].base64, mime: mediaList[0].mime,
            width: mediaList[0].width, height: mediaList[0].height};
        } else {
          uploadExpected.orderedMedia = mediaList.map((m, i) => ({position: i + 1, sha: m.sha, base64: m.base64,
            mime: m.mime, bytes_len: m.bytes_len}));
          uploadExpected.orderedSha = mediaList.map(m => m.sha);
        }
        const sent = await view(tabId, mounted.documentId, "upload", uploadExpected);
        if (sent.stop) return sent;
        if (!sent.imageSent) return {reason: sent.reason || "image_not_bound", stage: "upload"};
        Object.assign(expected, uploadExpected.media ? {media: uploadExpected.media} :
          {orderedMedia: uploadExpected.orderedMedia, orderedSha: uploadExpected.orderedSha});
        // 点击前必须坐实上传管线已完成： finalize 会话逐位 md5 绑定齐。
        // 只在挂了网络取证的车道（回复流）启用；首段编排走 x-post-forms
        // 自有语义，不在此加门。
        if (capture) {
          const uploads = await awaitThreadUploads(tabId, capture, mediaList, windowEnd);
          if (uploads.stop) return uploads;
          if (uploads.ready !== true) return uploads;
          expected.upload_media_ids = uploads.media_ids;
          expected.upload_chain_proof = uploads.chain_proof || null;
        }
      }
      // 就绪复读：正文逐字一致+媒体瓷砖实载+发表控件可用，连续两轮一致才交付。
      let stable = 0, last = null;
      for (let round = 0; round < 90; round++) {
        const stop = networkStop(tabId);
        if (stop) return {stop};
        const value = await view(tabId, mounted.documentId, "composer", expected);
        if (value.stop) return value;
        if (["wrong_account", "wrong_composer", "composer_ambiguous", "composer_document_changed", "editor_changed_after_text_input"].includes(value.reason))
          return value;
        if (value.editor && value.ready && value.body === expected.body) {
          const signature = JSON.stringify([value.previewSrc, value.attachmentCount, value.uploadedSha,
            (value.orderedTiles || []).map(t => [t.key, t.src, t.loaded])]);
          stable = signature === last ? stable + 1 : 1;
          last = signature;
          if (stable >= 2) return {...value, documentId: mounted.documentId};
        } else stable = 0;
        if (Date.now() >= windowEnd) return {reason: "execution_window_elapsed", stage: "ready_wait"};
        await waiting(700);
      }
      return {reason: "composer_ready_unconfirmed"};
    }

    // ─── 首段执行：prepare_root 包 → YangmaoPostForms 编排 ───
    async function executeRoot(token, job, tab) {
      const prep = await call(token, {action: "prepare_root", day: job.day, task: job.task, release_id: job.release_id});
      const packet = prep?.preparation;
      if (!packet || packet.execution !== "prepare_thread_root" || packet.release_id !== job.release_id ||
          packet.index !== 1 || packet.body !== job.body || packet.parent_url !== null)
        throw new Error("thread_prepare_packet_unconfirmed");
      const windowEnd = Date.parse(packet.expires_at);
      const expectedBase = {
        account: ACCOUNT, origin: "https://x.com", startURL: "https://x.com/home", composePath: "/compose/post",
        identity_src: globalThis.YangmaoIdentityProof?.source || "",
        nonce: crypto.randomUUID(), body: packet.body, media: null, expectsImage: packet.media.length === 1,
      };
      let mediaList = [];
      const adapter = {
        guard: async scope => {
          if (!Number.isSafeInteger(scope?.tabId)) return false;
          const own = await chrome.tabs.get(scope.tabId).catch(() => null);
          if (!own || own.incognito) return false;
          if (networkStop(scope.tabId)) return false;
          if (scope.expires_at && Date.now() >= Date.parse(scope.expires_at)) return false;
          if (tabLedger?.verifyMine) {
            const mine = await tabLedger.verifyMine(scope.tabId).catch(() => null);
            if (mine && mine.mine === false) return false;
          }
          return true;
        },
        post: command => call(token, {...command, day: job.day, task: job.task}),
        prepareRoot: async input => {
          // 与短帖同语义：先在 /home 精确确认身份，confirmed 才进撰写面。
          const home = await confirmHomeIdentity(tab.id, expectedBase, windowEnd);
          if (home.stop) return {stop: home.stop};
          if (!home.identity_proof || home.reason)
            return {reason: home.reason || "home_account_unconfirmed",
              ...(home.identity_proof ? {identity_proof: home.identity_proof} : {})};
          if (run) { run.phase = "compose_navigate"; run.target_url = COMPOSE; }
          await chrome.tabs.update(tab.id, {url: COMPOSE});
          await waitHydrated(tab.id, windowEnd);
          await annotateOwnedCurrent(tab.id, COMPOSE);
          if (!mediaList.length && packet.media.length) mediaList = await sourceThreadMedia(packet.media);
          // 传引用不传副本：装图相位会把 media/orderedMedia 校验期望写回
          // expected——submit/act 的出手前复核共用同一份，副本会让带图稿
          // 永远停在 ready=false。
          const prepared = await prepareComposerSurface(tab.id, expectedBase, mediaList, windowEnd, home.identity_proof);
          if (prepared.stop) return {stop: prepared.stop};
          if (!prepared.editor || prepared.ready !== true) return {reason: prepared.reason || "thread_preparation_unconfirmed",
            ...(prepared.identity_proof ? {identity_proof: prepared.identity_proof} : {})};
          await annotateOwnedCurrent(tab.id, COMPOSE);
          if (run) run.phase = "begin_root";
          return {
            tab_id: tab.id, document_id: prepared.documentId, url: COMPOSE, account: ACCOUNT,
            body: packet.body, ready: true,
            media_ids: packet.media.map(x => x.id),
            image_count: packet.media.length, loaded_image_count: packet.media.length, upload_error: false,
          };
        },
        submitPreparedRoot: async input => {
          if (run) run.phase = "submit_root_check";
          const check = await view(tab.id, input.document_id || null, "composer", expectedBase);
          if (check.stop) return {stop: check.stop};
          if (!check.editor || check.ready !== true) return {stop: {reason: check.reason || "composer_changed_after_intent"}};
          const actExpected = {...expectedBase, windowEnd};
          if (check.previewSrc) actExpected.previewSrc = check.previewSrc;
          if (Array.isArray(check.orderedTiles)) actExpected.orderedSnapshot = check.orderedTiles.map(t => ({key: t.key, src: t.src}));
          const act = await view(tab.id, input.document_id || null, "act", actExpected);
          if (act.stop) return {stop: act.stop};
          if (act.clicked !== true) return {stop: {reason: act.reason || "thread_submit_not_confirmed"}};
          // 唯一可信原帖候选：提交后扫描本号主页，逐字一致的最新首帖。
          await waiting(2500);
          const candidate = await discoverCandidate(tab.id, packet.body, null, windowEnd);
          return {clicked: true, permalink: candidate || undefined};
        },
        readRoot: async input => {
          const read = await readPublicPost(tab.id, input.permalink, packet.body, false, packet.media.length);
          if (read.stop) return {stop: read.stop};
          // 核验不过不是访问停点——是「未知结果」。抛出由编排层判
          // awaiting_public_readback，账本留在原 attempt 上等待对账。
          if (read.reason) throw new Error(read.reason);
          return {tab_id: tab.id, ...read};
        },
      };
      return await globalThis.YangmaoPostForms.run({action: "thread_root", tabId: tab.id, packet}, adapter);
    }

    async function waitHydrated(tabId, deadline) {
      for (;;) {
        const stop = networkStop(tabId);
        if (stop) throw Object.assign(new Error("thread_access_stop"), {stop});
        const current = await chrome.tabs.get(tabId).catch(() => null);
        if (!current) throw new Error("business_tab_lost");
        if (current.url && current.url.startsWith("https://x.com/") && !current.pendingUrl) {
          const probe = await evalIn(tabId, null, () => ({
            hydrated: Boolean(document.querySelector("article,main,[role='main'],input[type='file'],[contenteditable]")),
          })).catch(() => null);
          if (probe?.hydrated) return;
        }
        if (Date.now() >= deadline) throw new Error("thread_window_elapsed_before_hydration");
        await waiting(600);
      }
    }

    // 提交后原地取证探针（只读）：X 对提交成败的平台回执（toast/alert）
    // 只出现在点击后几秒内的当前页上——线程扫描会重新导航把 toast 冲掉，
    // 必须先原地取证再扫描。reply_chain 已验证链（daily-video-publish.js）
    // 正是凭 toast 链接确认落地、凭 error toast 判死；本车道此前完全不看，
    // 点击瞬间成为黑盒（12-29 段 2 两次「点击链全验证通过但帖未落地」
    // 无法回放即此缺口）。
    function postSubmitProbe() {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]');
      const dialogs = [...document.querySelectorAll('[role="dialog"],[data-testid="sheetDialog"]')].filter(visible);
      const composer = dialogs.find(d => d.querySelector('[data-testid="tweetTextarea_0"],[role="textbox"][contenteditable="true"],textarea'));
      const toastNodes = [...document.querySelectorAll('[data-testid="toast"],[role="alert"],[role="status"]')].filter(visible);
      const toastTexts = toastNodes
        .map(n => String(n.innerText || n.textContent || "").replace(/\s+/g, " ").trim())
        .filter(Boolean).slice(0, 6).map(t => t.slice(0, 160));
      const links = [];
      for (const t of toastNodes) {
        for (const a of t.querySelectorAll('a[href*="/status/"]')) {
          const href = a.getAttribute("href") || "";
          if (/\/(?:[A-Za-z0-9_]{1,32}|i)\/status\/[1-9]\d{9,21}/.test(href))
            links.push(new URL(href, location.origin).href.slice(0, 140));
        }
      }
      return {
        dialog_count: dialogs.length,
        composer_open: Boolean(composer),
        toast_texts: toastTexts,
        error_toasts: toastTexts
          .filter(t => /error|failed|unable|could not|try again|limit|denied|错误|失败|无法|稍后再试|超出|受限/i.test(t))
          .slice(0, 3),
        toast_status_links: [...new Set(links)].slice(0, 4),
        visibility_state: document.visibilityState || null,
      };
    }

    // 提交后观察：相位一原地（绝不导航）有界轮询 toast/dialog——成功 toast
    // 里的查看链接是最强候选（仍须过 settleReplySegment 的逐字公开回读闸，
    // 发现路径放宽≠入账闸放宽）；error toast 是平台判死的直接证据。
    // 相位二才允许重新水合扫描线程页。轮次与时间双界：测试压缩等待时
    // 不会在 Date.now() 截止前空转。
    async function observePostSubmit(tabId, job, windowEnd) {
      const started = Date.now();
      const probeDeadline = Math.min(started + 10000, windowEnd);
      const probes = [];
      const toastTextUnion = [];
      const errorTextUnion = [];
      let toastCandidate = null;
      let lastProbe = null;
      const parentId = ((job.parent_url || "").match(/status\/([1-9]\d{9,21})/) || [])[1] || null;
      for (let round = 0; round < 6 && Date.now() < probeDeadline; round++) {
        await waiting(1500);
        const probe = await evalIn(tabId, null, postSubmitProbe).catch(() => null);
        if (!probe) continue;
        lastProbe = probe;
        probes.push({
          dialog_count: probe.dialog_count, composer_open: probe.composer_open,
          toast_count: (probe.toast_texts || []).length,
          error_count: (probe.error_toasts || []).length,
          link_count: (probe.toast_status_links || []).length,
        });
        for (const t of probe.toast_texts || [])
          if (!toastTextUnion.includes(t) && toastTextUnion.length < 6) toastTextUnion.push(t);
        for (const t of probe.error_toasts || [])
          if (!errorTextUnion.includes(t) && errorTextUnion.length < 3) errorTextUnion.push(t);
        if (!toastCandidate && Array.isArray(probe.toast_status_links)) {
          const hit = probe.toast_status_links.find(u =>
            POST_RE.test(u) && (!parentId || !u.includes("/status/" + parentId)));
          if (hit) toastCandidate = hit;
        }
        if (toastCandidate && probes.length >= 2) break;
      }
      let candidate = null;
      let scanRounds = 0;
      const scanDeadline = Math.min(started + 34000, windowEnd);
      for (let round = 0; round < 3 && !candidate && Date.now() < scanDeadline; round++) {
        scanRounds++;
        candidate = await discoverCandidate(tabId, job.body, job.parent_url, windowEnd);
        if (!candidate && round < 2) await waiting(1500);
      }
      return {
        candidate, toastCandidate,
        summary: {
          probe_rounds: probes.length,
          scan_rounds: scanRounds,
          elapsed_ms: Date.now() - started,
          final_dialog_count: lastProbe ? lastProbe.dialog_count : null,
          final_composer_open: lastProbe ? lastProbe.composer_open : null,
          toast_texts: toastTextUnion,
          error_toasts: errorTextUnion,
          toast_link_seen: Boolean(toastCandidate),
          probes: probes.slice(0, 6),
        },
      };
    }

    // 提交后候选发现：本号主页按时间线序找逐字一致的首帖/回复。
    function scrollTimelineForScan() {
      const scroller = document.scrollingElement || document.documentElement;
      const before = window.scrollY || scroller?.scrollTop || 0;
      const step = Math.max(700, Math.floor((window.innerHeight || 800) * 0.85));
      if (typeof window.scrollBy === "function") window.scrollBy(0, step);
      else if (scroller) scroller.scrollTop = (scroller.scrollTop || 0) + step;
      const afterScroller = document.scrollingElement || document.documentElement;
      const after = window.scrollY || afterScroller?.scrollTop || before;
      return {before, after, step, height: afterScroller?.scrollHeight || 0};
    }

    async function discoverCandidate(tabId, body, parentUrl, windowEnd) {
      const target = parentUrl || ("https://x.com/" + HANDLE);
      if (run) { run.phase = "discover_candidate"; run.target_url = target; }
      await chrome.tabs.update(tabId, {url: target}).catch(() => {});
      const deadline = Math.min(Date.now() + 40000, windowEnd);
      let scrollSteps = 0;
      let scrollExhausted = false;
      for (;;) {
        const current = await chrome.tabs.get(tabId).catch(() => null);
        if (!current) return null;
        if (current.url && current.url.startsWith("https://x.com/") && !current.pendingUrl) {
          await annotateOwnedCurrent(tabId, target);
          let scanError = null;
          const scan = await evalIn(tabId, null, scanPostsInPage,
            [{mode: parentUrl ? "find_reply" : "find_root", handle: HANDLE, body, parent_url: parentUrl}])
            .catch(error => { scanError = String(error?.message || error).slice(0, 160); return null; });
          const summary = scan?.scan || null;
          if (run) run.observed = {
            phase: "discover_candidate",
            mode: parentUrl ? "find_reply" : "find_root",
            scanned: scan?.scanned ?? null,
            article_count: summary?.article_count ?? null,
            permalink_count: summary?.permalink_count ?? null,
            status_link_count: summary?.status_link_count ?? null,
            timed_status_link_count: summary?.timed_status_link_count ?? null,
            author_match_count: summary?.author_match_count ?? null,
            reply_context_count: summary?.reply_context_count ?? null,
            eligible_count: summary?.eligible_count ?? null,
            exact_count: summary?.exact_count ?? null,
            folded_count: summary?.folded_count ?? null,
            max_overlap: summary?.max_overlap ?? null,
            overlap_rows: summary?.overlap_rows ?? null,
            scroll_steps: scrollSteps,
            scan_error: scanError,
          };
          if (scan?.permalink && POST_RE.test(scan.permalink)) return scan.permalink;
          const articleCount = summary?.article_count ?? scan?.scanned ?? 0;
          if (articleCount > 0 && scrollSteps < 18 && !scrollExhausted) {
            const scroll = await evalIn(tabId, null, scrollTimelineForScan).catch(() => null);
            if (scroll) {
              scrollSteps++;
              if (scroll.after <= scroll.before) scrollExhausted = true;
              await waiting(700);
              continue;
            }
          }
        }
        if (Date.now() >= deadline) return null;
        await waiting(1200);
      }
    }

    // ─── 2-5 段执行：绑定父帖的原生回复 ───
    // 包装层（issue #256 取证与门禁）：网络取证先于一切撰写动作挂上——
    // 对齐短帖 r26 裁定 A：FINALIZE 会话只活在上传后几秒到十几秒的窗口
    // 里，派发后再挂就来不及；挂不上=没有证据，绝不降级成无取证提交。
    // 此时提交意图未落，车道下一拍安全重办，绝无重投风险。detach 在
    // 核心返回或抛出后统一收，mutation 提取在核心内部、detach 之前完成。
    async function executeReplySegment(token, job, tab) {
      if (!createUploadCapture) throw new Error("upload_capture_unavailable");
      const capture = createUploadCapture();
      try {
        await capture.attach(tab.id);
      } catch {
        throw new Error("upload_capture_unavailable");
      }
      let outcome = null, thrown = null;
      try {
        outcome = await executeReplySegmentCore(token, job, tab, capture);
      } catch (error) {
        thrown = error;
      }
      // 核心未带取证（点击前失败/抛错）时补上传计数——便宜且同步；
      // mutation 提取只在核心提交后路径做，点击前的失败没有 mutation 可证。
      let counts = null;
      try { counts = capture.uploadCounts(); } catch {}
      if (thrown) {
        if (counts) thrown.capture_forensics = {...(thrown.capture_forensics || {}), upload_counts: counts};
        try { await capture.detach(); } catch {}
        throw thrown;
      }
      if (outcome && typeof outcome === "object" && counts && !outcome.upload_counts)
        outcome.upload_counts = counts;
      try { await capture.detach(); } catch {}
      return outcome;
    }

    async function executeReplySegmentCore(token, job, tab, capture) {
      if (!POST_RE.test(job.parent_url || "")) throw new Error("thread_parent_unconfirmed");
      if (!Array.isArray(job.media) || job.media.length > 4) throw new Error("thread_segment_capability_exceeded");
      const windowEnd = Date.parse(job.expires_at);
      const mediaList = await sourceThreadMedia(job.media);
      const expected = {
        account: ACCOUNT, origin: "https://x.com", startURL: HOME, composePath: "/compose/post",
        identity_src: globalThis.YangmaoIdentityProof?.source || "",
        nonce: crypto.randomUUID(), body: job.body, media: null, expectsImage: job.media.length > 0,
        reply_to: HANDLE, parent_url: job.parent_url,
      };
      // 1. 与首段/短帖同语义：先在 /home 精确确认身份（wrong 立即拒绝）。
      const home = await confirmHomeIdentity(tab.id, expected, windowEnd);
      if (home.stop) throw Object.assign(new Error("thread_access_stop"), {stop: home.stop});
      if (!home.identity_proof || home.reason)
        throw Object.assign(new Error(home.reason || "home_account_unconfirmed"),
          home.identity_proof ? {identity_proof: home.identity_proof} : {});
      // 2. 父帖页就位并播种归属（expected.identity_proof 挂首页已确认证明）。
      if (run) { run.phase = "reply_parent"; run.target_url = job.parent_url; }
      await chrome.tabs.update(tab.id, {url: job.parent_url});
      await waitHydrated(tab.id, windowEnd);
      await annotateOwnedCurrent(tab.id, job.parent_url);
      const [doc] = await chrome.scripting.executeScript({target: {tabId: tab.id, frameIds: [0]}, func: () => 1}).catch(() => [null]);
      if (!doc?.documentId) throw new Error("thread_document_unbound");
      const documentId = doc.documentId;
      const seeded = await seedOwnComposer(tab.id, documentId, expected, home.identity_proof);
      if (seeded.stop) throw Object.assign(new Error("thread_access_stop"), {stop: seeded.stop});
      if (!seeded.seeded) throw new Error(seeded.reason || "composer_seed_unconfirmed");
      // 3. 点父帖的回复控件，开原生回复撰写器。
      if (run) run.phase = "reply_open";
      const openActivation = await activateForInteraction(tab.id, "reply_open");
      if (!openActivation.ok) {
        if (run) run.observed = {phase: "reply_open", reason: "reply_tab_activation_unconfirmed", activation: openActivation};
        throw new Error("reply_tab_activation_unconfirmed");
      }
      const replyTriggerTarget = parentUrl => {
        const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
          !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
        const articles = [...document.querySelectorAll('article[data-testid="tweet"],article')].filter(visible)
          .filter(row => !row.parentElement?.closest('article[data-testid="tweet"],article'));
        // X 现在常把 canonical status 链接放在 time 之外；而回复详情页
        // 上方可能还有父级上下文。父帖必须由该行自己的 canonical 链接精确
        // 命中，绝不能把首个顶层 article 当焦距帖——否则自串帖 3–5 段会
        // 点到上一段的父级而不是上一段。找不到就 fail-closed。
        const quoteSel = 'div[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]';
        const quoteRoots = card => [...card.querySelectorAll(quoteSel)].filter(el =>
          el.querySelector('a[href*="/status/"]') || el.querySelector("time[datetime]") ||
          el.querySelector('[data-testid="tweetText"],[data-testid="tweetPhoto"],[data-testid="quoteTweet"]'));
        const inQuote = (card, node, quotes) => {
          const quote = node.closest(quoteSel);
          return Boolean(quote && card.contains(quote) && quotes.includes(quote));
        };
        const canonicalOf = link => {
          const href = link.getAttribute("href") || "";
          const m = href.match(/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,25})(?=[/?#]|$)/i);
          return m ? "https://x.com/" + m[1].toLowerCase() + "/status/" + m[2] : null;
        };
        const parent = articles.find(row => {
          const quotes = quoteRoots(row);
          return [...row.querySelectorAll('a[href*="/status/"]')]
            .filter(link => !inQuote(row, link, quotes))
            .some(link => canonicalOf(link) === parentUrl);
        }) || null;
        if (!parent) return {reason: "parent_article_not_found"};
        const trigger = parent.querySelector('[data-testid="reply"],button[aria-label*="Reply"],button[aria-label*="回复"],button[aria-label*="回覆"],[role="button"][aria-label*="Reply"],[role="button"][aria-label*="回复"]');
        if (!trigger || trigger.disabled) return {reason: "reply_trigger_unconfirmed"};
        trigger.scrollIntoView({block: "center"});
        const rect = trigger.getBoundingClientRect();
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        let hit = false;
        if (typeof document.elementFromPoint === "function") {
          const probe = document.elementFromPoint(x, y);
          hit = Boolean(probe && (probe === trigger || trigger.contains(probe)));
        }
        return {
          x, y, width: rect.width, height: rect.height, hit,
          visible: rect.width > 0 && rect.height > 0 && visible(trigger),
          visibility_state: document.visibilityState || null,
          label: String(trigger.innerText || trigger.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().slice(0, 40) || null,
        };
      };
      const aimReplyTrigger = () => evalIn(tab.id, documentId, replyTriggerTarget, [job.parent_url]);
      const retryableOpen = reason => ["parent_article_not_found", "reply_trigger_unconfirmed",
        "target_not_visible", "hit_miss", "target_unstable", "document_not_visible"].includes(reason);
      let opened = null, openRounds = 0, openClick = null, lastActivation = openActivation;
      for (;;) {
        const probe = await aimReplyTrigger().catch(error => ({error: String(error?.message || error).slice(0, 120)}));
        openRounds++;
        if (probe && Number.isFinite(probe.x) && Number.isFinite(probe.y)) {
          openClick = await trustedClick(tab.id, aimReplyTrigger, "x-thread-open");
          opened = {clicked: openClick.dispatched === true, reason: openClick.reason,
            click_unknown: openClick.click_unknown === true, stop: openClick.stop || null};
        } else opened = probe;
        if (opened?.clicked === true || opened?.click_unknown === true || opened?.stop ||
            !retryableOpen(opened?.reason) || openRounds >= 20 || Date.now() + 500 >= windowEnd) break;
        if (opened?.reason === "document_not_visible") {
          lastActivation = await activateForInteraction(tab.id, "reply_open_retry");
          if (!lastActivation.ok) break;
        }
        await waiting(500);
      }
      if (opened?.stop) throw Object.assign(new Error("thread_access_stop"), {stop: opened.stop});
      if (opened?.clicked !== true) {
        if (run) run.observed = {phase: "reply_open", reason: opened?.reason || "reply_open_unconfirmed",
          open_rounds: openRounds, activation: lastActivation, click: openClick};
        throw new Error(opened?.reason || "reply_open_unconfirmed");
      }
      if (run) run.observed = {phase: "reply_open", clicked: true, open_rounds: openRounds,
        activation: lastActivation, click: openClick};
      // 4. 回复撰写器落点：原生回复撰写器开在父帖页（保留父帖路径）；
      //    若平台把回复改址到 /compose/post，以实际落点为准。只接受这两处
      //    语义落点——inspect 的 wrong_composer 精确路径闸继续生效，不放松。
      const parentPath = new URL(job.parent_url).pathname.replace(/\/$/, "");
      let openedPath = null;
      for (let round = 0; round < 10 && !openedPath; round++) {
        const current = await chrome.tabs.get(tab.id).catch(() => null);
        let path = null;
        try {
          const u = new URL(current?.url || "");
          if (u.origin === "https://x.com" && !current?.pendingUrl) path = u.pathname.replace(/\/$/, "");
        } catch {}
        if (path === parentPath || path === "/compose/post") openedPath = path;
        else await waiting(500);
      }
      if (!openedPath) throw new Error("reply_open_unconfirmed");
      expected.composePath = openedPath;
      await annotateOwnedCurrent(tab.id, openedPath === "/compose/post" ? COMPOSE : job.parent_url);
      // 5. 回复撰写器就绪管线（对话/内联回复由 inspect reply_to 模式甄别）。
      const prepareActivation = await activateForInteraction(tab.id, "reply_prepare");
      if (!prepareActivation.ok) {
        if (run) run.observed = {phase: "reply_prepare", reason: "reply_tab_activation_unconfirmed", activation: prepareActivation};
        throw new Error("reply_tab_activation_unconfirmed");
      }
      const prepared = await prepareComposerSurface(tab.id, expected, mediaList, windowEnd, home.identity_proof, capture);
      if (prepared.stop) throw Object.assign(new Error("thread_access_stop"), {stop: prepared.stop});
      if (!prepared.editor || prepared.ready !== true)
        throw Object.assign(new Error(prepared.reason || "reply_preparation_unconfirmed"),
          prepared.upload_counts ? {capture_forensics: {
            upload_counts: prepared.upload_counts,
            upload_diag: prepared.upload_diag,
            ...(prepared.upload_evidence ? {upload_evidence: prepared.upload_evidence} : {}),
            ...(prepared.failed_media_ids ? {failed_media_ids: prepared.failed_media_ids} : {}),
          }} : {});
      // 6. 编辑器已备齐——此刻才落唯一提交意图。包体逐字段复核，不符不点击。
      if (run) run.phase = "begin_segment";
      const began = await call(token, {action: "begin_segment", day: job.day, task: job.task,
        release_id: job.release_id, index: job.index});
      const issued = began?.dispatch;
      if (!issued || issued.release_id !== job.release_id || issued.index !== job.index ||
          issued.body !== job.body || issued.parent_url !== job.parent_url ||
          JSON.stringify((issued.media || []).map(m => m.id)) !== JSON.stringify(job.media.map(m => m.id)) ||
          typeof issued.attempt_id !== "string" || !/^[a-f0-9]{48}$/.test(issued.attempt_id) ||
          issued.expires_at !== job.expires_at)
        return {status: "awaiting_public_readback", intent_recorded: true, reason: "thread_begin_packet_changed",
          attempt_id: issued?.attempt_id};
      // 7. 一次点击：出手前复核文档/正文/控件未变。文档以撰写期实际绑定的
      //    那一个为准（点回复可能换文档）。
      const composerDocumentId = prepared.documentId || documentId;
      if (run) run.phase = "submit_reply_check";
      const check = await view(tab.id, composerDocumentId, "composer", expected);
      if (check.stop) return {status: "access_stop", stop: check.stop, intent_recorded: true, attempt_id: issued.attempt_id};
      if (!check.editor || check.ready !== true)
        return {status: "awaiting_public_readback", intent_recorded: true, attempt_id: issued.attempt_id, reason: check.reason || "composer_changed_after_intent"};
      const actExpected = {...expected, windowEnd: Date.parse(issued.expires_at), trusted_click: true};
      if (check.previewSrc) actExpected.previewSrc = check.previewSrc;
      if (Array.isArray(check.orderedTiles)) actExpected.orderedSnapshot = check.orderedTiles.map(t => ({key: t.key, src: t.src}));
      const submitActivation = await activateForInteraction(tab.id, "reply_submit");
      if (!submitActivation.ok)
        return {status: "awaiting_public_readback", intent_recorded: true, attempt_id: issued.attempt_id,
          reason: "reply_submit_activation_unconfirmed", activation: submitActivation};
      const act = await trustedClick(tab.id,
        () => view(tab.id, composerDocumentId, "act", actExpected), "x-thread-submit");
      if (act.stop) return {status: "access_stop", stop: act.stop, intent_recorded: true, attempt_id: issued.attempt_id};
      if (act.dispatched !== true)
        return {status: "awaiting_public_readback", intent_recorded: true, attempt_id: issued.attempt_id,
          reason: act.reason || "thread_submit_not_confirmed", click: act};
      // 6. 提交后只回读不重投：先原地有界观察 toast/dialog 平台回执（不导航，
      //    toast 会被重新水合冲掉），再多轮扫描线程页找绑定父帖的逐字一致回复。
      //    点击 readings 与提交后证据随一切结果保留——awaiting 不再是黑盒。
      const postSubmit = await observePostSubmit(tab.id, job, windowEnd);
      // mutation 三态取证（r26 同义）：CreateTweet 服务端回执是「客户端
      // 未提交 / 服务端收下 / 服务端拒绝」的判决层。必须在 detach 前提取
      // （getResponseBody 依赖调试会话），异常安全、自带 12s 预算，拿不到
      // 如实 null。上传计数终值同录——上传耗时跨度是慢/没发的分辨字段。
      let mutationEvidence = null, uploadCountsFinal = null;
      try { uploadCountsFinal = capture.uploadCounts(); } catch {}
      try { mutationEvidence = await capture.mutationEvidence(); } catch {}
      const forensics = {click: act, post_submit: postSubmit.summary,
        mutation_evidence: compactMutationEvidence(mutationEvidence),
        upload_counts: uploadCountsFinal};
      const withForensics = result =>
        result && typeof result === "object" ? {...result, ...forensics} : result;
      const candidate = postSubmit.candidate || postSubmit.toastCandidate;
      if (!candidate)
        return {status: "awaiting_public_readback", intent_recorded: true, attempt_id: issued.attempt_id,
          reason: "permalink_unconfirmed", ...forensics};
      return withForensics(await settleReplySegment(token, job, tab, issued, candidate));
    }

    async function settleReplySegment(token, job, tab, issued, permalink) {
      const read = await readPublicPost(tab.id, permalink, job.body, true, job.media.length, job.parent_url);
      if (read.stop) return {status: "access_stop", stop: read.stop, intent_recorded: true, attempt_id: issued.attempt_id};
      if (read.reason)
        return {status: "awaiting_public_readback", intent_recorded: true, attempt_id: issued.attempt_id, permalink, reason: read.reason};
      const intentMs = Date.parse(issued.intent_at);
      if (Math.floor(Date.parse(read.published_at) / 1000) < Math.floor(intentMs / 1000))
        return {status: "awaiting_public_readback", intent_recorded: true, attempt_id: issued.attempt_id, permalink, reason: "public_post_unconfirmed"};
      const result = await call(token, {action: "reconcile_segment", day: job.day, task: job.task,
        release_id: job.release_id, index: job.index, attempt_id: issued.attempt_id,
        observation: {account: ACCOUNT, body: read.body, permalink, final_url: permalink,
          parent_url: job.parent_url, published_at: read.published_at, observed_at: new Date().toISOString(),
          image_count: read.image_count, loaded_image_count: read.image_loaded ? read.image_count : 0}});
      const segment = result?.releases?.find(r => r.id === job.release_id)?.segments?.[job.index - 1]?.progress;
      if (segment?.state !== "confirmed" || segment.permalink !== permalink)
        throw new Error("thread_backend_readback_unconfirmed");
      return {status: "confirmed", permalink, attempt_id: issued.attempt_id, index: job.index};
    }

    // ─── 对账-only 流：已有意图的段绝不重投，只凭原 attempt 读本段原帖 ───
    async function reconcileOnly(token, job, tab) {
      if (run) run.phase = "reconcile";
      if (job.index === 1) {
        const prep = await call(token, {action: "inspect_root", day: job.day, task: job.task,
          release_id: job.release_id, attempt_id: job.attempt_id});
        const packet = prep?.preparation;
        if (!packet || packet.execution !== "reconcile_thread_root_only" || packet.attempt_id !== job.attempt_id)
          throw new Error("thread_inspect_packet_unconfirmed");
        const windowEnd = Date.parse(job.expires_at);
        const expectedBase = {
          account: ACCOUNT, origin: "https://x.com", startURL: "https://x.com/home", composePath: "/compose/post",
          identity_src: globalThis.YangmaoIdentityProof?.source || "",
          nonce: crypto.randomUUID(), body: packet.body, media: null, expectsImage: (packet.media || []).length === 1,
        };
        const adapter = {
          guard: async scope => {
            if (!Number.isSafeInteger(scope?.tabId)) return false;
            const own = await chrome.tabs.get(scope.tabId).catch(() => null);
            if (!own || own.incognito || networkStop(scope.tabId)) return false;
            return true;
          },
          post: command => call(token, {...command, day: job.day, task: job.task}),
          readRoot: async input => {
            const read = await readPublicPost(tab.id, input.permalink, packet.body, false, (packet.media || []).length);
            if (read.stop) return {stop: read.stop};
            if (read.reason) throw new Error(read.reason);
            return {tab_id: tab.id, ...read};
          },
        };
        let candidate = packet.public_url || null;
        if (!candidate) candidate = await discoverCandidate(tab.id, packet.body, null, windowEnd);
        return await globalThis.YangmaoPostForms.run(
          {action: "observe_thread_root", tabId: tab.id, packet, publicUrl: candidate || undefined}, adapter);
      }
      // 回复段对账：父帖页找逐字一致的回复，回读入账；找不到保持待核。
      if (!POST_RE.test(job.parent_url || "")) throw new Error("thread_parent_unconfirmed");
      const windowEnd = Date.parse(job.expires_at);
      const candidate = await discoverCandidate(tab.id, job.body, job.parent_url, windowEnd);
      if (!candidate)
        return {status: "awaiting_public_readback", intent_recorded: true, attempt_id: job.attempt_id, reason: "permalink_unconfirmed"};
      const issued = {attempt_id: job.attempt_id, intent_at: job.intent_at, expires_at: job.expires_at};
      return await settleReplySegment(token, job, tab, issued, candidate);
    }

    async function execute(token, job) {
      const key = job.task + "/" + job.release_id;
      activeLedgerKey = key;
      diag.active = {day: job.day, task: job.task, release_id: job.release_id, index: job.index, state: job.state, at: new Date().toISOString()};
      run = {phase: "start", target_url: job.index === 1 ? COMPOSE : job.parent_url || null, proof: null, stop: null, observed: null};
      let win = null, tab = null, result = null;
      try {
        win = await workWindow();
        tab = await chrome.tabs.create({windowId: win.id, url: "about:blank", active: true});
        if (!tab || !Number.isSafeInteger(tab.id)) throw new Error("thread_tab_unavailable");
        if (tabLedger?.open)
          await tabLedger.open(tab.id, {lane: LANE, key, url: "about:blank", windowId: win.id, retention: "in_progress"}).catch(() => {});
        if (tabLedger?.use) await tabLedger.use(tab.id).catch(() => {});
        stops.set(tab.id, null);
        if (job.state === "execute" && job.index === 1) result = await executeRoot(token, job, tab);
        else if (job.state === "execute") result = await executeReplySegment(token, job, tab);
        else result = await reconcileOnly(token, job, tab);
      } catch (error) {
        diag.last_error = {reason: String(error?.refusal || error?.message || error).slice(0, 200), index: job.index, at: new Date().toISOString()};
        result = {status: "error", reason: String(error?.message || error).slice(0, 200),
          ...(error?.stop ? {stop: error.stop} : {}),
          ...(error?.capture_forensics ? {capture_forensics: error.capture_forensics} : {}),
          ...(error?.identity_proof ? {identity_proof: error.identity_proof} : {})};
      } finally {
        diag.active = null;
        const finalTab = tab && Number.isSafeInteger(tab.id) ? await chrome.tabs.get(tab.id).catch(() => null) : null;
        result = attachEvidence(result, job, finalTab?.url || null);
        diag.last_result = {...result, index: job.index, at: new Date().toISOString()};
        rememberRecent(job, diag.last_result);
        run = null;
        if (tab && Number.isSafeInteger(tab.id)) {
          stops.delete(tab.id);
          ledgerAnnotations.delete(tab.id);
          if (tabLedger?.release) await tabLedger.release(tab.id).catch(() => {});
          if (tabLedger?.finishAuto) {
            // finishAuto 只按登记的 URL 名单收 tab——车道自行导航过的落点
            // （ permalink 页/线程页/主页）先实读回来并入名单；被用户接管、
            // 改址或挪窗的 tab 台账自己拒收，绝不强关。
            const urls = ["about:blank", HOME, COMPOSE, "https://x.com/" + HANDLE, job.parent_url,
              finalTab?.url, finalTab?.pendingUrl].filter(Boolean);
            await tabLedger.finishAuto(tab.id, {created: true, windowId: win?.id, expectedLane: LANE, expectedKey: key,
              urls, reason: result?.status || result?.reason}).catch(() => {});
          }
        }
        activeLedgerKey = null;
      }
    }

    function validJob(job) {
      if (!job || typeof job !== "object") return false;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(job.day || "") || !Number.isSafeInteger(job.task) || job.task <= 0 ||
          !Number.isSafeInteger(job.release_id) || !Number.isSafeInteger(job.index) || job.index < 1 ||
          !Number.isSafeInteger(job.total) || job.index > job.total || job.account !== ACCOUNT ||
          typeof job.body !== "string" || !job.body || !Array.isArray(job.media) ||
          !Number.isFinite(Date.parse(job.opens_at)) || !Number.isFinite(Date.parse(job.expires_at)) ||
          Date.now() >= Date.parse(job.expires_at)) return false;
      if (!["execute", "reconcile"].includes(job.state)) return false;
      if (job.index > 1 && !POST_RE.test(job.parent_url || "")) return false;
      if (job.state === "reconcile" && (!/^[a-f0-9]{48}$/.test(job.attempt_id || "") || !Number.isFinite(Date.parse(job.intent_at)))) return false;
      return true;
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      diag.polls++;
      try {
        const token = await pairingToken();
        if (!token) { diag.last_note = "unpaired"; return; }
        const next = await call(token, {action: "next"});
        const job = next?.job;
        if (!job) { diag.last_note = next?.note || "idle"; return; }
        if (!validJob(job)) { diag.last_note = "job_invalid"; diag.last_job = {bad: true, at: new Date().toISOString()}; return; }
        diag.last_job = {day: job.day, task: job.task, release_id: job.release_id, index: job.index, state: job.state};
        await execute(token, job);
      } catch (error) {
        diag.last_error = {reason: String(error?.message || error).slice(0, 160), at: new Date().toISOString()};
      } finally {
        busy = false;
      }
    }

    return {
      poll,
      busy: () => busy,
      diagnostics: () => ({
        lane: LANE, busy, polls: diag.polls, note: diag.last_note, last_job: diag.last_job,
        last_result: diag.last_result, recent_results: diag.recent_results.map(entry => ({...entry})),
        last_error: diag.last_error, active: diag.active,
      }),
    };
  }

  globalThis.YangmaoXThreadTransport = {create};
})();
