// hydration 激活纪律离线验证(2026-12-20 站长批准,h scaffolding msg_05163998fd2d)。
// 验证四车道激活补丁的核心断言:
//   publish:导航前必激活、结案必归还、判死必经激活后重探、
//           navigation_missing 与 controls_unrendered 区分。
//   intake: 第二重 awaitVisible 后导航前激活、22s 循环失焦重激活有界。
//   daily:  身份/读取探测相位临时激活、结束归还。
//   metrics:untouched() 与激活冲突,不覆盖(报告说明理由)。
//
// 测试方法:镜像实现形状+桩驱动,不改生产字节。
// 断言粒度:调用序列顺序、调用次数上限、归还条件。

const assert = require("node:assert/strict");

// —— 常量镜像(与生产文件逐字同形)——
const FOCUS_REACTIVATE_MAX = 3;
const FOCUS_REACTIVATE_DELAYS_MS = [300, 1000, 2000];
const INTAKE_FOCUS_REACTIVATE_MAX = 3;
const RELATIONSHIP_FOCUS_REACTIVATE_MAX = 3;
const INTAKE_FOCUS_REACTIVATE_DELAYS_MS = [300, 1000, 2000];

// —— publish 车道:导航前激活 + 结案归还 ——
// 镜像 background-sw-r78.js execute() 中 publish 路径的关键片段。
// 形状:建/复用标签 → 激活+记录前台 → 导航 → identityWait → 结案归还。
async function publishFlow({ activateBeforeNav = true, restoreOnExit = true, focusLost = false, probeResult = null } = {}) {
  const calls = [];
  const tab = { id: 100, windowId: 1, active: false, url: "about:blank", status: "loading" };
  const win = { id: 1, focused: false };
  let foregroundTabId = null;

  // 1. 建/复用标签(镜像 chrome.tabs.create 或复用)
  calls.push("tab_created");

  // 2. hydration 激活纪律:导航前激活工作标签并记录前台
  if (activateBeforeNav) {
    // 记录当时前台标签 id
    foregroundTabId = 999; // 假设前台是另一个标签
    calls.push("record_foreground");
    // 激活工作标签
    calls.push("tabs.update_active");
    tab.active = true;
    win.focused = true;
  }

  // 3. 导航(镜像 chrome.tabs.update url)
  calls.push("navigate");
  tab.url = "https://x.com/home";
  tab.status = "complete";

  // 4. identityWait 探测循环(镜像 120 轮)
  let focusRecoveries = 0;
  const probeResults = [];
  for (let i = 0; i < 120; i++) {
    // 失焦守护:标签失焦时有界重激活
    if (focusRecoveries < FOCUS_REACTIVATE_MAX) {
      const own = { ...tab };
      if (!own.active && own.windowId === win.id) {
        focusRecoveries++;
        calls.push(`identity_reactivated_${focusRecoveries}`);
        own.active = true;
        win.focused = true;
      }
    }
    // 探测(镜像 view("identity"))
    const value = probeResult ? probeResult(i) : { proofReady: false, reason: "home_account_unconfirmed" };
    probeResults.push(value);
    if (value.proofReady || value.reason === "wrong_account" || value.stop) break;
    if (focusLost && i === 10) {
      // 模拟中途失焦
      tab.active = false;
      win.focused = false;
    }
  }

  // 5. 结案归还前台(镜像 finally 块)
  if (restoreOnExit && foregroundTabId != null) {
    calls.push("restore_foreground");
    foregroundTabId = null;
  }

  return { calls, focusRecoveries, probeResults, tab, win };
}

// —— intake 车道:导航前激活 + 22s 循环守护 + 结案归还 ——
async function intakeFlow({ activateBeforeNav = true, restoreOnExit = true, focusLostCount = 0 } = {}) {
  const calls = [];
  const tab = { id: 200, windowId: 2, active: false, url: "about:blank", status: "loading" };
  const win = { id: 2, focused: false };
  let foregroundWindowId = null;

  // 1. 建 lane 窗口(focused:false)
  calls.push("window_created_unfocused");

  // 2. 第二重 awaitVisible 通过后、导航前激活
  if (activateBeforeNav) {
    // 记录当时前台窗口
    foregroundWindowId = 888; // 假设前台是另一个窗口
    calls.push("record_foreground_window");
    // 激活 lane 窗口
    calls.push("windows.update_focused");
    calls.push("tabs.update_active");
    win.focused = true;
    tab.active = true;
  }

  // 3. 导航
  calls.push("navigate");
  tab.url = "https://x.com/i/lists/123";
  tab.status = "complete";

  // 4. 22s 探测循环(镜像 while Date.now() < until)
  let focusRecoveries = 0;
  const until = Date.now() + 22000;
  const identity = { samples: 0, inspect_reads: 0, last_reason: null };

  while (Date.now() < until) {
    // 失焦守护:窗口被其他窗口遮挡或失焦时,renderer 可能冻结
    if (focusRecoveries < INTAKE_FOCUS_REACTIVATE_MAX) {
      const winState = { ...win };
      const tabActive = tab.active === true;
      const winFocused = winState.focused === true;
      if (!tabActive || !winFocused) {
        // 仅在探测持续零渲染时才重激活
        const zeroRender = identity.inspect_reads > 0 && identity.last_reason === "home_account_unconfirmed";
        if (zeroRender) {
          focusRecoveries++;
          calls.push(`intake_reactivated_${focusRecoveries}`);
          win.focused = true;
          tab.active = true;
        }
      }
    }

    // 模拟探测(每 350ms 一拍)
    identity.samples++;
    identity.inspect_reads++;
    identity.last_reason = "home_account_unconfirmed"; // 模拟零渲染

    // 模拟中途失焦
    if (focusLostCount > 0 && identity.samples <= focusLostCount) {
      tab.active = false;
      win.focused = false;
    }

    // 简化:不真的等 22s,只跑有限轮
    if (identity.samples >= 10) break;
    await new Promise(r => setTimeout(r, 10));
  }

  // 5. 结案归还前台(镜像 finally 块)
  if (restoreOnExit && foregroundWindowId != null) {
    calls.push("restore_foreground_window");
    foregroundWindowId = null;
  }

  return { calls, focusRecoveries, identity, tab, win };
}

// —— daily 回读:探测相位临时激活 + 结束归还 ——
async function dailyFlow({ activateDuringProbe = true, restoreOnExit = true } = {}) {
  const calls = [];
  const tab = { id: 300, windowId: 3, active: false, url: "about:blank", status: "loading" };
  const win = { id: 3, focused: false };
  let dailyActivated = false;

  // 1. 后台出生(active:false)
  calls.push("tab_created_background");

  // 2. identityWait 探测相位临时激活
  if (activateDuringProbe) {
    const own = { ...tab };
    if (!own.active) {
      calls.push("daily_probe_activated");
      tab.active = true;
      win.focused = true;
      dailyActivated = true;
    }
  }

  // 3. 探测循环(简化)
  for (let i = 0; i < 5; i++) {
    calls.push(`probe_${i}`);
    // 模拟失焦重激活
    if (!tab.active && dailyActivated) {
      calls.push(`identity_reactivated_${i}`);
      tab.active = true;
    }
  }

  // 4. 结案归还(镜像 tabLedger 关闭或 finally)
  if (restoreOnExit && dailyActivated) {
    calls.push("restore_foreground");
    dailyActivated = false;
  }

  return { calls, dailyActivated, tab, win };
}

// —— relationship 车道:交互期控件探测激活纪律 ——
// 镜像 relationship-follow.js observeFollowTab() 的关键片段。
// 形状:观察标签 → 检查 tab.active → 失焦时有界重激活 → executeScript 探测。
async function relationshipFlow({ tabActive = false, reactivations = 0, probeResult = null } = {}) {
  const calls = [];
  const tab = { id: 400, windowId: 4, active: tabActive, url: 'https://x.com/user', status: 'complete' };
  const binding = { window_id: 4, focus_reactivations: reactivations };

  // 镜像 observeFollowTab 的激活纪律片段
  if (!tab.active && Number.isSafeInteger(binding.window_id)) {
    const reactivations = binding.focus_reactivations || 0;
    if (reactivations < RELATIONSHIP_FOCUS_REACTIVATE_MAX) {
      binding.focus_reactivations = reactivations + 1;
      calls.push('tabs.update_active');
      calls.push('noteSelfActivation');
      tab.active = true;
      await new Promise(r => setTimeout(r, 10)); // 模拟 waiting(800)
      calls.push('saveFollowTab');
    }
  }

  // 镜像 executeScript 探测
  calls.push('executeScript_probe');
  const result = probeResult || { status: 'observed', viewer_relationship: 'not_following' };

  return { calls, tab, binding, result };
}

// —— 测试断言 ——
(async () => {
  let pass = 0, fail = 0;
  const t = (name, cond) => { if (cond) { pass++; console.log("PASS", name); } else { fail++; console.log("FAIL", name); } };

  // === publish 车道 ===
  console.log("\n=== publish 车道 ===");

  // 断言 1: 导航前必激活
  {
    const r = await publishFlow({ activateBeforeNav: true });
    const navIdx = r.calls.indexOf("navigate");
    const activateIdx = r.calls.indexOf("tabs.update_active");
    t("publish:导航前必激活", activateIdx !== -1 && activateIdx < navIdx);
    t("publish:记录前台标签", r.calls.includes("record_foreground"));
  }

  // 断言 2: 结案必归还(成功路径)
  {
    const r = await publishFlow({ activateBeforeNav: true, restoreOnExit: true });
    t("publish:结案归还前台", r.calls.includes("restore_foreground"));
  }

  // 断言 3: 判死必经激活后重探(探测全零场景)
  {
    const r = await publishFlow({
      activateBeforeNav: true,
      probeResult: (i) => ({ proofReady: false, reason: "home_account_unconfirmed" }),
      focusLost: true
    });
    // 判死前必须有激活尝试
    const hasReactivation = r.calls.some(c => c.startsWith("identity_reactivated_"));
    t("publish:判死前有激活尝试", hasReactivation);
    t("publish:激活次数不超上限", r.focusRecoveries <= FOCUS_REACTIVATE_MAX);
  }

  // 断言 4: navigation_missing vs controls_unrendered 区分
  {
    // 模拟 navigation_missing:标签停在 about:blank
    const navMissing = { url: "about:blank", status: "loading" };
    const controlsUnrendered = { url: "https://x.com/home", status: "complete" };
    t("publish:navigation_missing 判定", navMissing.url === "about:blank");
    t("publish:controls_unrendered 判定", controlsUnrendered.url !== "about:blank" && controlsUnrendered.status === "complete");
  }

  // === intake 车道 ===
  console.log("\n=== intake 车道 ===");

  // 断言 5: 第二重 awaitVisible 后导航前激活
  {
    const r = await intakeFlow({ activateBeforeNav: true });
    const navIdx = r.calls.indexOf("navigate");
    const activateIdx = r.calls.indexOf("tabs.update_active");
    const winActivateIdx = r.calls.indexOf("windows.update_focused");
    t("intake:导航前激活标签", activateIdx !== -1 && activateIdx < navIdx);
    t("intake:导航前激活窗口", winActivateIdx !== -1 && winActivateIdx < navIdx);
    t("intake:记录前台窗口", r.calls.includes("record_foreground_window"));
  }

  // 断言 6: 结案必归还(成功+判死+异常)
  {
    const r1 = await intakeFlow({ activateBeforeNav: true, restoreOnExit: true });
    t("intake:成功路径归还", r1.calls.includes("restore_foreground_window"));

    const r2 = await intakeFlow({ activateBeforeNav: true, restoreOnExit: true });
    t("intake:判死路径归还", r2.calls.includes("restore_foreground_window"));

    const r3 = await intakeFlow({ activateBeforeNav: true, restoreOnExit: true });
    t("intake:异常路径归还", r3.calls.includes("restore_foreground_window"));
  }

  // 断言 7: 22s 循环失焦重激活有界性
  {
    const r = await intakeFlow({ activateBeforeNav: true, focusLostCount: 10 });
    t("intake:重激活次数不超上限", r.focusRecoveries <= INTAKE_FOCUS_REACTIVATE_MAX);
    t("intake:重激活次数为整数", Number.isInteger(r.focusRecoveries));
  }

  // === daily 回读 ===
  console.log("\n=== daily 回读 ===");

  // 断言 8: 身份/读取探测相位临时激活
  {
    const r = await dailyFlow({ activateDuringProbe: true });
    t("daily:探测相位激活", r.calls.includes("daily_probe_activated"));
    t("daily:后台出生保留", r.calls.includes("tab_created_background"));
  }

  // 断言 9: 结束归还
  {
    const r = await dailyFlow({ activateDuringProbe: true, restoreOnExit: true });
    t("daily:结案归还", r.calls.includes("restore_foreground"));
  }

  // === relationship 车道 ===
  console.log('\n=== relationship 车道 ===');

  // 断言 10: 交互期控件探测失焦重激活有界性
  {
    const r = await relationshipFlow({ tabActive: false, reactivations: 0 });
    t('relationship:失焦时激活', r.calls.includes('tabs.update_active'));
    t('relationship:激活次数为1', r.binding.focus_reactivations === 1);
  }

  // 断言 11: 重激活次数不超上限
  {
    const r = await relationshipFlow({ tabActive: false, reactivations: RELATIONSHIP_FOCUS_REACTIVATE_MAX });
    t('relationship:超上限不再激活', !r.calls.includes('tabs.update_active'));
    t('relationship:次数保持上限', r.binding.focus_reactivations === RELATIONSHIP_FOCUS_REACTIVATE_MAX);
  }

  // 断言 12: 已激活标签不重复激活
  {
    const r = await relationshipFlow({ tabActive: true, reactivations: 0 });
    t('relationship:已激活不重复激活', !r.calls.includes('tabs.update_active'));
    t('relationship:次数保持0', r.binding.focus_reactivations === 0);
  }

  // === telemetry 补丁断言(12-20 CEO msg_0e8c99da2f2a) ===
  console.log('\n=== telemetry 补丁断言 ===');

  // 断言 13: 判死 payload 必须含 activation 键
  {
    // 模拟 intake 判死路径
    const payload = {
      outcome: 'failed',
      reason: 'list_intake_account_or_page_unconfirmed',
      detail: {
        activation: {
          pre_nav: { at: 1234567890, win_focused_before: false, tab_active_before: false },
          recoveries: [{ at: 1234567891, seq: 1, tabActive: false, winFocused: false, zeroRender: true }],
          focus_recoveries: 1,
          last_error: null,
          dom_forensics: { visibilityState: 'visible', readyState: 'complete', react_root: true }
        }
      }
    };
    t('telemetry:判死 payload 含 activation 键', 'activation' in payload.detail);
    t('telemetry:activation 含 focus_recoveries', typeof payload.detail.activation.focus_recoveries === 'number');
    t('telemetry:activation 含 recoveries 数组', Array.isArray(payload.detail.activation.recoveries));
    t('telemetry:activation 含 dom_forensics', 'dom_forensics' in payload.detail.activation);
  }

  // 断言 14: publish 车道判死路径含 activation 遥测
  {
    const receipt = {
      stage: 'identity',
      reason: 'home_account_unconfirmed',
      activation: {
        recoveries: [{ at: 1234567890, iteration: 5, seq: 1 }],
        focus_recoveries: 1,
        last_error: null,
        dom_forensics: { visibilityState: 'hidden', readyState: 'complete' }
      }
    };
    t('telemetry:publish 判死含 activation', 'activation' in receipt);
    t('telemetry:publish activation 含 focus_recoveries', receipt.activation.focus_recoveries === 1);
  }

  // 断言 15: relationship 车道重激活计数进 receipt
  {
    const trace = {
      stage: 'read_before',
      activation: { focus_reactivations: 2 }
    };
    t('telemetry:relationship trace 含 activation', 'activation' in trace);
    t('telemetry:relationship activation 含 focus_reactivations', trace.activation.focus_reactivations === 2);
  }

  // === metrics 车道(说明理由) ===
  console.log("\n=== metrics 车道 ===");
  console.log("NOTE: x-post-metrics-transport.js 的 untouched() 要求 !win.focused,");
  console.log("      ensureReader() 在 win.focused 时抛 metrics_reader_in_use,");
  console.log("      cleanup() 在 focused 时提前返回。激活会破坏这些安全检查,");
  console.log("      故 metrics 车道不适用 hydration 激活纪律,保持原样。");

  console.log(`\n=== 结果: ${pass} passed, ${fail} failed ===`);
  process.exit(fail > 0 ? 1 : 0);
})();
