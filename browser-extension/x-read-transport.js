// 读页面扫描传输层（item 275）：服务端 /api/x-read-scan 下单→领取→执行→交回。
// Reuse an existing window and close only the owned tab.
(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/x-read-scan";
  // x-read 受管窗口激活纪律（Issue #287，沿用站长 12-20 批准的
  // x-list hydration 激活模式）：扫描页必须保持 visible，但不得无限
  // 等 visibility。常量集中于此并保留依据，便于门禁与事故复盘核对。
  // READ_SCAN_FOCUS_REACTIVATE_MAX / DELAYS：与 x-list
  // INTAKE_FOCUS_REACTIVATE_MAX=3、[300,1000,2000] 同量级；受管
  // 工作台浏览器是业务专用窗口，短暂激活可接受，但重激活必须有界。
  const READ_SCAN_FOCUS_REACTIVATE_MAX = 3;
  const READ_SCAN_FOCUS_REACTIVATE_DELAYS_MS = [300, 1000, 2000];
  // READ_SCAN_VISIBILITY_WAIT_CAP_MS：timeline 扫描仍照 x-list 的 10 分钟
  // 裁决；status_verify 是单帖精准核验，10 分钟静默会压住后续对账（#350
  // scan#285），收紧为 2 分钟。超时不再等到 lease deadline 变 undelivered，
  // 而是明确 failed 交回并带窗口/标签/前台取证。
  const READ_SCAN_VISIBILITY_WAIT_CAP_MS = 10 * 60 * 1000;
  const READ_SCAN_STATUS_VERIFY_VISIBILITY_WAIT_CAP_MS = 2 * 60 * 1000;
  // executeScript 冻结三件套同口径：读路径注入 20 秒足够；promise 永悬时
  // 必须按失败交回，不能占住 claimed 到服务端 lease deadline。
  const READ_SCAN_INJECTION_TIMEOUT_MS = 20 * 1000;
  // deadline 前余量：上限取 min(kind cap, deadline-15s)，给关闭标签、
  // 归还前台和 finish 上报留时间，避免客户端成功了却仍被服务端判过期。
  const READ_SCAN_DEADLINE_RESERVE_MS = 15000;

  async function runInjection(init, phase, budgetMs = READ_SCAN_INJECTION_TIMEOUT_MS) {
    let timer = null;
    try {
      return await Promise.race([
        init,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("script_injection_timeout"), {
            code: "script_injection_timeout", phase: typeof phase === "string" ? phase : null,
            budget_ms: budgetMs,
          })), budgetMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  function create({engine, pairingToken, waiting, reloading, stops}) {
    let busy = false;
    const diagnosticsState = {last_result: null, read_scan: null};
    const noteResult = (result, extra) => {
      diagnosticsState.last_result = {at: new Date().toISOString(), result, ...(extra || {})};
    };
    const noteReadScan = (state, job, extra) => {
      diagnosticsState.read_scan = {at: new Date().toISOString(), state,
        job_id: job?.id ?? null, kind: job?.packet?.kind || null,
        url: typeof job?.packet?.url === "string" ? job.packet.url.slice(0, 160) : null,
        deadline: job?.deadline || null, ...(extra || {})};
    };
    const diagnosticsSnapshot = () => ({
      last_result: diagnosticsState.last_result,
      read_scan: diagnosticsState.read_scan,
    });

    async function call(token, body) {
      const response = await fetch(endpoint, {method: "POST", signal: AbortSignal.timeout(8000), headers: {
        "Content-Type": "application/json", "X-YM-Extension-Pairing": token,
      }, body: JSON.stringify(body)});
      if (!response.ok) throw new Error("read_scan_http_" + response.status);
      return response.json();
    }

    async function run(token, job) {
      const lease = job.lease;
      const packet = job.packet;
      const deadline = Date.parse(job.deadline);
      let win = null, tabId = null;
      let finish = null;
      let foregroundWindowId = null;
      let priorWorkTabId = null;
      let focusRecoveries = 0;
      const activationTelemetry = {
        window_birth: null,
        pre_nav: null,
        recoveries: [],
        focus_recoveries: 0,
        last_error: null,
      };
      // 上限从「连续不可见首次发生」起算，并同时受 lease deadline 前
      // 15 秒余量约束；扫描前半段已耗时时，后半段不能借满 10 分钟冲出 deadline。
      const configuredVisibilityWaitCapMs = () => packet.kind === "status_verify" ?
        READ_SCAN_STATUS_VERIFY_VISIBILITY_WAIT_CAP_MS : READ_SCAN_VISIBILITY_WAIT_CAP_MS;
      const visibilityWaitCapFor = startedAt => Math.max(0, Math.min(
        configuredVisibilityWaitCapMs(),
        deadline - startedAt - READ_SCAN_DEADLINE_RESERVE_MS,
      ));
      let visibilityWaitCapMs = null;
      let visibilityWaitStartedAt = null;
      let lastVisibilityState = null;
      const scanErrorDetail = error => {
        const detail = error?.stopEvidence ? {stop_evidence: error.stopEvidence} : {};
        if (error?.visibilityTimeout) detail.visibility_timeout = error.visibilityTimeout;
        if (error?.code === "script_injection_timeout") detail.injection_timeout = {
          phase: error.phase || null, budget_ms: error.budget_ms || null,
        };
        detail.activation = activationTelemetry;
        detail.diagnostics = diagnosticsSnapshot();
        return detail;
      };
      // 运行时 telemetry 只有 4KB 预算；完整窗口几何/取证留在 finish receipt，
      // 车道 diagnostics.last_result 只保留激活纪律所需的紧凑账目（次数、
      // 每次重激活/API 成败、归还结果、最后错误），既满足排查也不挤占其他车道。
      const compactActivationTelemetry = () => ({
        window_birth: activationTelemetry.window_birth ? {
          id: activationTelemetry.window_birth.id,
          state: activationTelemetry.window_birth.state,
          focused: activationTelemetry.window_birth.focused,
          type: activationTelemetry.window_birth.type,
        } : null,
        pre_nav: activationTelemetry.pre_nav ? {
          phase: activationTelemetry.pre_nav.phase,
          foreground_window_id: activationTelemetry.pre_nav.foreground_window_id,
          prior_work_tab_id: activationTelemetry.pre_nav.prior_work_tab_id,
          win_focused_before: activationTelemetry.pre_nav.win_focused_before,
          tab_active_before: activationTelemetry.pre_nav.tab_active_before,
          win_focused_after: activationTelemetry.pre_nav.win_focused_after,
          tab_active_after: activationTelemetry.pre_nav.tab_active_after,
          win_update_ok: activationTelemetry.pre_nav.win_update_ok,
          tab_update_ok: activationTelemetry.pre_nav.tab_update_ok,
        } : null,
        recoveries: activationTelemetry.recoveries.map(item => ({
          seq: item.seq, phase: item.phase, delay_ms: item.delay_ms,
          tab_active_before: item.tab_active_before,
          win_focused_before: item.win_focused_before,
          tab_active_after: item.tab_active_after,
          win_focused_after: item.win_focused_after,
          api: item.api ?? null,
        })),
        focus_recoveries: activationTelemetry.focus_recoveries,
        last_error: activationTelemetry.last_error,
        restore: activationTelemetry.restore ? {...activationTelemetry.restore} : null,
      });
      const snapshot = async promise => {
        try { return await promise; } catch (error) {
          return {error: String(error?.message || error).slice(0, 120)};
        }
      };
      async function activateNow(phase) {
        const winBefore = await chrome.windows.get(win.id).catch(() => null);
        const tabBefore = await chrome.tabs.get(tabId).catch(() => null);
        const winResult = await chrome.windows.update(win.id, {focused: true}).catch(error => {
          activationTelemetry.last_error = String(error?.message || error).slice(0, 120);
          return null;
        });
        const tabResult = await chrome.tabs.update(tabId, {active: true}).catch(error => {
          activationTelemetry.last_error = String(error?.message || error).slice(0, 120);
          return null;
        });
        const winAfter = await chrome.windows.get(win.id).catch(() => null);
        const tabAfter = await chrome.tabs.get(tabId).catch(() => null);
        return {
          phase, at: Date.now(),
          win_focused_before: winBefore?.focused ?? null,
          tab_active_before: tabBefore?.active ?? null,
          win_focused_after: winAfter?.focused ?? null,
          tab_active_after: tabAfter?.active ?? null,
          win_update_ok: winResult != null,
          tab_update_ok: tabResult != null,
        };
      }
      async function reactivateIfNeeded(phase) {
        if (focusRecoveries >= READ_SCAN_FOCUS_REACTIVATE_MAX || win == null || tabId == null) return false;
        const winState = await chrome.windows.get(win.id).catch(() => null);
        const tabState = await chrome.tabs.get(tabId).catch(() => null);
        if (!winState || !tabState) return false;
        if (winState.focused === true && tabState.active === true) return false;
        focusRecoveries++;
        activationTelemetry.focus_recoveries = focusRecoveries;
        const delay = READ_SCAN_FOCUS_REACTIVATE_DELAYS_MS[focusRecoveries - 1] ?? 2000;
        if (delay > 0) await waiting(delay);
        const attempt = {
          at: Date.now(), seq: focusRecoveries, phase,
          tab_active_before: tabState.active === true,
          win_focused_before: winState.focused === true,
          delay_ms: delay,
        };
        activationTelemetry.recoveries.push(attempt);
        const activated = await activateNow(phase);
        Object.assign(attempt, {
          api: {
            win_update_ok: activated.win_update_ok,
            tab_update_ok: activated.tab_update_ok,
          },
          tab_active_after: activated.tab_active_after,
          win_focused_after: activated.win_focused_after,
        });
        return true;
      }
      async function visibilityTimeout(phase, startedAt) {
        const [winNow, tabNow, fgWins] = await Promise.all([
          snapshot(chrome.windows.get(win.id)),
          snapshot(chrome.tabs.get(tabId)),
          snapshot(chrome.windows.getAll({windowTypes: ["normal"]})),
        ]);
        const w = winNow && !winNow.error ? winNow : null;
        const t = tabNow && !tabNow.error ? tabNow : null;
        const fg = Array.isArray(fgWins) ? fgWins.find(item => item?.focused) || null : null;
        const error = new Error("read_scan_visibility_timeout");
        error.visibilityTimeout = {
          phase,
          waited_ms: Date.now() - startedAt,
          cap_ms: visibilityWaitCapMs,
          configured_cap_ms: configuredVisibilityWaitCapMs(),
          deadline_reserve_ms: READ_SCAN_DEADLINE_RESERVE_MS,
          last_visibility_state: lastVisibilityState,
          window: w ? {id: w.id, state: w.state, focused: w.focused, left: w.left, top: w.top,
            width: w.width, height: w.height, type: w.type} : winNow,
          tab: t ? {id: t.id, active: t.active, status: t.status, url: t.url,
            pendingUrl: t.pendingUrl, windowId: t.windowId} : tabNow,
          foreground_window: fg ? {id: fg.id, focused: fg.focused, state: fg.state} : null,
          window_birth: activationTelemetry.window_birth,
          activation: {
            focus_recoveries: activationTelemetry.focus_recoveries,
            recoveries: activationTelemetry.recoveries,
            last_error: activationTelemetry.last_error,
          },
        };
        return error;
      }
      try {
        if (!packet || typeof packet.url !== "string" || !packet.url.startsWith("https://x.com/") ||
            !["status_verify", "timeline_scan"].includes(packet.kind)) {
          throw new Error("read_scan_packet_invalid");
        }
        win = await globalThis.YangmaoDesktopIdentity.workWindow();
        const winBirth = await chrome.windows.get(win.id).catch(() => null);
        activationTelemetry.window_birth = winBirth ? {
          id: winBirth.id, state: winBirth.state, focused: winBirth.focused,
          left: winBirth.left, top: winBirth.top, width: winBirth.width,
          height: winBirth.height, type: winBirth.type,
        } : null;
        const existingTabs = await chrome.tabs.query({windowId: win.id}).catch(() => []);
        priorWorkTabId = existingTabs.find(tab => tab.active)?.id ?? null;
        const tab = await chrome.tabs.create({windowId:win.id,url:"about:blank",active:false});
        if (!tab || !Number.isSafeInteger(tab.id)) throw new Error("read_scan_tab_unavailable");
        tabId = tab.id;
        // 开标签即登记(12-26 三修单):finishAuto 的 created:true 路径只在标签
        // 从未进台账时才按纯创建物核验;提前登记让「中途崩溃/异常退出」也留
        // 台账痕迹,周期孤儿扫描能按 x-read 车道把超龄僵尸收掉。导航后按业务
        // 终态 annotate,归属核验全程精确。
        if(typeof globalThis.YangmaoTabLedger?.open==="function")
          await globalThis.YangmaoTabLedger.open(tabId,{lane:"x-read",key:String(job.id),url:"about:blank",
            windowId:win.id,retention:"in_progress"}).catch(()=>{});
        if(typeof globalThis.YangmaoTabLedger?.use==="function")await globalThis.YangmaoTabLedger.use(tabId).catch(()=>{});
        stops.set(tabId, null);

        // 受管窗口激活纪律（Issue #287）：导航前把扫描标签置为 active 并
        // 聚焦 workWindow 受管窗口；只记录/归还受管 Chrome 内原前台窗口，
        // 不碰用户日常浏览器。x-read 与 article 车道一样复用工作台窗口，
        // 因此还要记住该窗口原 active 标签，结案时一并归还。
        const normalWindows = await chrome.windows.getAll({windowTypes: ["normal"]}).catch(() => []);
        const foreground = normalWindows.find(item => item?.focused);
        if (foreground && foreground.id !== win.id) foregroundWindowId = foreground.id;
        activationTelemetry.pre_nav = {
          at: Date.now(),
          foreground_window_id: foreground?.id ?? null,
          prior_work_tab_id: priorWorkTabId,
          ...(await activateNow("before_navigation")),
        };

        // 访问停点守卫: 登录墙/验证码/cooldown 由共享 inspect 在导航后判读,
        // 判定证据（可见文本片段）随回执落账——站长 12-12 要件: 没快照的结论不算数。
        function networkStop() {
          const entry = stops.get(tabId);
          if (!entry || !entry.reason) return null;
          return {reason: entry.reason, http_status: entry.http_status, endpoint: entry.endpoint};
        }

        // 导航 + 等文档就位: article 或 404 文案任一出现即水合。
        await chrome.tabs.update(tabId, {url: packet.url});
        const navDeadline = Math.min(deadline, Date.now() + 25000);
        let hydrated = false;
        for (;;) {
          const stop = networkStop();
          if (stop) throw Object.assign(new Error("read_scan_access_stop"),
            {accessStop: true, stopEvidence: stop});
          const current = await chrome.tabs.get(tabId).catch(() => null);
          if (!current) throw new Error("read_scan_tab_lost");
          await reactivateIfNeeded("navigation_probe");
          if (current.url && current.url.startsWith("https://x.com/") && !current.pendingUrl) {
            const [probe] = await runInjection(chrome.scripting.executeScript({
              target: {tabId, frameIds: [0]},
              func: () => ({
                href: location.href,
                article: Boolean(document.querySelector('article')),
                text_head: (document.body?.innerText || "").slice(0, 300),
                visibility: document.visibilityState,
              }),
            }), "navigation_probe").catch(() => [null]);
            if (probe?.result?.article || (probe?.result && /该页面不存在|doesn.?t exist/i.test(probe.result.text_head || ""))) {
              hydrated = true;
              break;
            }
            // 登录墙实锤判读: 路径在 /login 或首屏无 article 且出现 sign-in 文案,
            // 证据文本随回执——不许无证判死。
            if (probe?.result) {
              const head = probe.result.text_head || "";
              if (/^\/(?:login|i\/flow\/login)/.test(new URL(probe.result.href).pathname) ||
                  (/sign in to x|log in to x/i.test(head) && !probe.result.article)) {
                throw Object.assign(new Error("x_login_required"),
                  {accessStop: true, stopEvidence: {reason: "login", text_head: head.slice(0, 240), href: probe.result.href}});
              }
              if (/verify you are human|are you a robot|arkose|press and hold/i.test(head) && !probe.result.article) {
                throw Object.assign(new Error("x_captcha_required"),
                  {accessStop: true, stopEvidence: {reason: "challenge", text_head: head.slice(0, 240), href: probe.result.href}});
              }
            }
          }
          if (Date.now() >= navDeadline) break;
          await waiting(600);
        }
        if (!hydrated && Date.now() >= navDeadline) {
          throw new Error("read_scan_hydration_timeout");
        }

        // 文档绑定: 后续所有注入钉死在同一 documentId——SPA 重渲染或文档更换即中断,
        // 绝不读错文档。
        const [docProbe] = await runInjection(chrome.scripting.executeScript({
          target: {tabId, frameIds: [0]}, func: () => 1,
        }), "document_bind").catch(() => [null]);
        if (!docProbe?.documentId) throw new Error("read_scan_document_unbound");
        const documentId = docProbe.documentId;

        const adapter = {
          waiting,
          evalIn: async (func, args = []) => {
            if (Date.now() >= deadline) throw new Error("read_scan_window_closed");
            const stop = networkStop();
            if (stop) throw Object.assign(new Error("read_scan_access_stop"),
              {accessStop: true, stopEvidence: stop});
            await reactivateIfNeeded("extraction_probe");
            let entry = null;
            try {
              [entry] = await runInjection(chrome.scripting.executeScript({
                target: {tabId, documentIds: [documentId]}, func, args,
              }), "extraction_probe");
            } catch (error) {
              if (error?.code === "script_injection_timeout") throw error;
              throw new Error("read_scan_document_changed");
            }
            if (!entry || entry.documentId !== documentId) throw new Error("read_scan_document_changed");
            if (entry.error) throw new Error("read_scan_eval_error");
            if (entry.result?.read_scan_visibility_wait) {
              if (visibilityWaitStartedAt == null) {
                visibilityWaitStartedAt = Date.now();
                visibilityWaitCapMs = visibilityWaitCapFor(visibilityWaitStartedAt);
              }
              lastVisibilityState = "hidden";
              if (Date.now() - visibilityWaitStartedAt >= visibilityWaitCapMs) {
                throw await visibilityTimeout("extraction_probe", visibilityWaitStartedAt);
              }
            } else {
              visibilityWaitStartedAt = null;
              visibilityWaitCapMs = null;
              lastVisibilityState = null;
            }
            return entry.result;
          },
        };

        if(typeof globalThis.YangmaoTabLedger?.annotate==="function")
          await globalThis.YangmaoTabLedger.annotate(tabId,{url:packet.url,document_id:documentId},
            {expectedLane:"x-read",expectedKey:String(job.id)}).catch(()=>{});
        const scan = await globalThis.YangmaoReadScan.run({packet, deadline: job.deadline}, adapter);
        noteResult("read", {job_id: job.id, focus_recoveries: activationTelemetry.focus_recoveries});
        noteReadScan("read", job, {focus_recoveries: activationTelemetry.focus_recoveries});
        finish = {outcome: "read", scan,
          detail: {activation: activationTelemetry, diagnostics: diagnosticsSnapshot()}};
      } catch (error) {
        noteResult(error?.accessStop ? "stop" : "failed", {
          job_id: job.id,
          reason: String(error?.message || error).slice(0, 180),
          focus_recoveries: activationTelemetry.focus_recoveries,
        });
        noteReadScan(error?.accessStop ? "stop" : "failed", job, {
          reason: String(error?.message || error).slice(0, 180),
          focus_recoveries: activationTelemetry.focus_recoveries,
        });
        finish = {
          outcome: error?.accessStop ? "stop" : "failed",
          reason: String(error?.message || error).slice(0, 180),
          detail: scanErrorDetail(error),
        };
      } finally {
        if (tabId !== null) stops.delete(tabId);
        if (win && Number.isSafeInteger(tabId)) {
          if(typeof globalThis.YangmaoTabLedger?.release==="function")await globalThis.YangmaoTabLedger.release(tabId).catch(()=>{});
          const options={created:true,windowId:win.id,expectedLane:"x-read",expectedKey:String(job.id),
            urls:["about:blank",packet.url],reason:finish?.reason||finish?.outcome};
          if(typeof globalThis.YangmaoTabLedger?.finishAuto==="function")await globalThis.YangmaoTabLedger.finishAuto(tabId,options).catch(()=>{});
          else {
            const live=await chrome.tabs.get(tabId).catch(()=>null);
            if(live&&live.windowId===win.id&&!live.pinned&&!live.incognito&&!live.pendingUrl&&
               (live.url==="about:blank"||live.url===packet.url))await chrome.tabs.remove(tabId).catch(()=>{});
          }
        }
        // 结案/失败清理归还前台：先还 workWindow 原 active 标签，再还激活前
        // 的前台窗口。仅归还本车道取证时记录的目标，用户后来自己切走的不抢回。
        const restoreTelemetry = {
          at: Date.now(),
          prior_work_tab_id: priorWorkTabId,
          foreground_window_id: foregroundWindowId,
          prior_tab_update_ok: null,
          foreground_window_update_ok: null,
        };
        activationTelemetry.restore = restoreTelemetry;
        if (win && Number.isSafeInteger(priorWorkTabId) && priorWorkTabId !== tabId) {
          const prior = await chrome.tabs.get(priorWorkTabId).catch(() => null);
          if (prior && prior.windowId === win.id && !prior.active) {
            const restoredTab = await chrome.tabs.update(priorWorkTabId, {active: true}).catch(error => {
              activationTelemetry.last_error = String(error?.message || error).slice(0, 120);
              return null;
            });
            restoreTelemetry.prior_tab_update_ok = restoredTab != null;
          }
        }
        if (foregroundWindowId != null) {
          const foreground = await chrome.windows.get(foregroundWindowId).catch(() => null);
          if (foreground && foreground.focused !== true) {
            const restoredWindow = await chrome.windows.update(foregroundWindowId, {focused: true}).catch(error => {
              activationTelemetry.last_error = String(error?.message || error).slice(0, 120);
              return null;
            });
            restoreTelemetry.foreground_window_update_ok = restoredWindow != null;
          }
          foregroundWindowId = null;
        }
        if (diagnosticsState.last_result?.job_id === job.id) {
          diagnosticsState.last_result.activation = compactActivationTelemetry();
          diagnosticsState.last_result.focus_recoveries = activationTelemetry.focus_recoveries;
        }
        if (diagnosticsState.read_scan?.job_id === job.id)
          diagnosticsState.read_scan.focus_recoveries = activationTelemetry.focus_recoveries;
      }
      // 交回: 窗口已关, finish 失败也要如实上报失败本身。
      try {
        await call(token, {action: "finish", id: job.id, lease, ...finish});
      } catch (reportError) {
        // 上报通道失败: 单的 lease 到期自然回收,不丢现场。
      }
    }

    async function poll() {
      if (busy || reloading() || engine() !== "chrome") return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const next = await call(token, {action: "next"});
        if (!Number.isSafeInteger(next.job?.id) || reloading()) return;
        const id = next.job.id;
        const claimed = await call(token, {action: "claim", browser:await globalThis.YangmaoDesktopIdentity.caller(engine()), id});
        if (claimed.job?.id === id && typeof claimed.job.lease === "string" && claimed.job.lease) {
          noteResult("claimed", {job_id: id, kind: claimed.job.packet?.kind || null});
          noteReadScan("claimed", claimed.job);
          await run(token, claimed.job);
        }
      } catch {} finally {
        busy = false;
      }
    }

    return {
      poll,
      busy: () => busy,
      diagnostics: () => ({lane: "x-read", busy,
        last_result: diagnosticsState.last_result, read_scan: diagnosticsState.read_scan}),
    };
  }

  globalThis.YangmaoReadScanTransport = {create};
})();
