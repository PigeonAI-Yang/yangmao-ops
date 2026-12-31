// Issue #287 x-read 扫描车道激活纪律离线行为测试。
// 只使用内存 Chrome API/loopback fetch 桩：不启动浏览器、不访问 X、不碰 profile/ops.sqlite3。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {randomUUID} = require("node:crypto");

const EXT = path.join(__dirname, "../browser-extension");
const BACKGROUND_SOURCE = fs.readFileSync(path.join(EXT, "background.js"), "utf8");

class FakeClock {
  constructor(){this.now = Date.parse("2026-12-29T12:00:00Z");}
  advance(ms){this.now += Math.max(0, Number(ms) || 0);}
}

class ReadWorld {
  constructor(clock){
    this.clock = clock;
    this.nextTabId = 100;
    this.nextDoc = 1;
    this.calls = [];
    this.tabs = new Map();
    this.windows = new Map();
    this.scriptCalls = 0;
    this.addWindow(1, true, [
      {id: 1, url: "https://x.com/home", active: true},
    ]);
    this.addWindow(3, false, [
      // 先插非前台标签，关闭扫描标签时 Chrome 假机的自动激活不会碰巧
      // 落回原工作台标签；这样测试能证明传输层显式归还了原 active 标签。
      {id: 40, url: "https://x.com/other", active: false},
      {id: 30, url: "http://127.0.0.1:8774/", active: true},
    ]);
  }
  addWindow(id, focused, tabs){
    this.windows.set(id, {id, focused, incognito: false, type: "normal", state: "normal",
      left: 0, top: 0, width: 1280, height: 900});
    for(const spec of tabs)this.tabs.set(spec.id, {status: "complete", incognito: false, pinned: false,
      groupId: -1, windowId: id, pendingUrl: undefined, documentId: `doc-${spec.id}`, ...spec});
  }
  focusWindow(id){
    if(!this.windows.has(id))return;
    for(const win of this.windows.values())win.focused = win.id === id;
  }
  activateTab(id){
    const tab = this.tabs.get(id);
    if(!tab)return;
    for(const other of this.tabs.values())if(other.windowId === tab.windowId)other.active = other.id === id;
  }
  stealFocus(){
    this.focusWindow(1);
    this.activateTab(1);
    for(const tab of this.tabs.values())if(tab.windowId === 3)tab.active = false;
  }
  visibility(tab){
    return tab?.active === true && this.windows.get(tab.windowId)?.focused === true ? "visible" : "hidden";
  }
  api(){
    const world = this;
    const clone = value => value === undefined ? undefined : structuredClone(value);
    return {
      storage: {local: {
        async get(){return {ym_instance_uuid: "12345678-1111-2222-3333-123456789012", ym_profile_tag: "managed"};},
        async set(){},
      }},
      tabs: {
        create: async opts => {
          const tab = {id: world.nextTabId++, windowId: opts.windowId, url: opts.url || "about:blank",
            pendingUrl: undefined, active: false, incognito: false, pinned: false, groupId: -1,
            status: "complete", documentId: `doc-new-${world.nextDoc++}`};
          world.tabs.set(tab.id, tab);
          world.calls.push(`tabs.create:${tab.id}:active=${opts.active === true}`);
          if(opts.active)world.activateTab(tab.id);
          return clone(tab);
        },
        get: async id => {
          const tab = world.tabs.get(id);
          if(!tab)throw new Error(`No tab with id: ${id}`);
          return clone(tab);
        },
        query: async ({windowId} = {}) => [...world.tabs.values()]
          .filter(tab => windowId == null || tab.windowId === windowId).map(clone),
        update: async (id, change) => {
          const tab = world.tabs.get(id);
          if(!tab)throw new Error(`No tab with id: ${id}`);
          if(change.active) {
            world.calls.push(`tabs.update:${id}:active`);
            world.activateTab(id);
          }
          if(change.url !== undefined) {
            world.calls.push(`tabs.update:${id}:url`);
            tab.url = change.url;
            tab.pendingUrl = undefined;
            tab.status = "complete";
            tab.documentId = `doc-new-${world.nextDoc++}`;
          }
          return clone(tab);
        },
        remove: async id => {
          const tab = world.tabs.get(id);
          if(!tab)throw new Error(`No tab with id: ${id}`);
          world.calls.push(`tabs.remove:${id}`);
          world.tabs.delete(id);
          const remaining = [...world.tabs.values()].filter(item => item.windowId === tab.windowId);
          if(tab.active && remaining.length)world.activateTab(remaining[0].id);
        },
      },
      windows: {
        get: async id => {
          const win = world.windows.get(id);
          if(!win)throw new Error("No window with id");
          return clone(win);
        },
        getAll: async ({populate, windowTypes} = {}) => [...world.windows.values()]
          .filter(win => !windowTypes || windowTypes.includes(win.type))
          .map(win => ({...clone(win), tabs: populate ?
            [...world.tabs.values()].filter(tab => tab.windowId === win.id).map(clone) : undefined})),
        update: async (id, change) => {
          const win = world.windows.get(id);
          if(!win)throw new Error("No window with id");
          if(change.focused) {
            world.calls.push(`windows.update:${id}:focused`);
            world.focusWindow(id);
          }
          return clone(win);
        },
      },
      scripting: {
        executeScript: async ({target, func}) => {
          if(world.hangDocumentScripts && target.documentIds)return new Promise(()=>{});
          const tab = world.tabs.get(target.tabId);
          if(!tab)throw new Error("No tab with id");
          if(target.documentIds && !target.documentIds.includes(tab.documentId))
            throw new Error("No frame with id in document");
          world.scriptCalls++;
          const source = String(func || "");
          let result = 1;
          if(source.includes("text_head")) {
            result = {href: tab.url, article: true, text_head: "article", visibility: world.visibility(tab)};
          } else if(target.documentIds) {
            result = world.scanResult(tab);
          }
          return [{frameId: 0, documentId: tab.documentId, result: clone(result)}];
        },
      },
    };
  }
}

function makeContext(world, clock, server, scanRunner){
  class FakeDate extends Date {
    constructor(...args){if(args.length)super(...args);else super(clock.now);}
    static now(){return clock.now;}
    static parse = Date.parse;
    static UTC = Date.UTC;
  }
  const sandbox = {
    console, URL, structuredClone, AbortSignal,
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 25)),
    clearTimeout,
    crypto: {randomUUID},
    Date: FakeDate,
    chrome: world.api(),
    fetch: server.fetch,
    YangmaoReadScan: {run: scanRunner},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for(const file of ["desktop-identity.js", "x-read-transport.js"])
    vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), sandbox, {filename: file});
  return sandbox;
}

function makeServer(clock, finishes, deadlineMs = 20 * 60 * 1000){
  const packet = {kind: "status_verify", url: "https://x.com/ymtuanlive/status/1234567890123456789"};
  const job = {id: 287, lease: "0123456789abcdef0123456789abcdef", packet,
    deadline: new Date(clock.now + deadlineMs).toISOString()};
  return {fetch: async (url, init) => {
    assert.equal(url, "http://127.0.0.1:8774/api/x-read-scan");
    const body = JSON.parse(init.body);
    if(body.action === "next")return {ok: true, json: async () => ({job: {id: job.id}})};
    if(body.action === "claim")return {ok: true, json: async () => ({job})};
    if(body.action === "finish") {
      finishes.push(body);
      return {ok: true, json: async () => ({ok: true})};
    }
    throw new Error("unexpected action " + body.action);
  }};
}

async function runScenario({stealEveryScan = false, deadlineMs}){
  const clock = new FakeClock();
  const world = new ReadWorld(clock);
  const finishes = [];
  let scanCalls = 0;
  let busyDuringScan = null;
  let diagnosticsDuringScan = null;
  let transport;
  world.scanResult = tab => {
    if(world.visibility(tab) === "visible")
      return {found: {status_id: "1234567890123456789"}, article_count: 1};
    return {read_scan_visibility_wait: true};
  };
  const scanRunner = async (_grant, adapter) => {
    for(;;) {
      if(busyDuringScan == null)busyDuringScan = transport?.busy?.() ?? null;
      if(diagnosticsDuringScan == null)diagnosticsDuringScan = transport?.diagnostics?.() ?? null;
      if(stealEveryScan)world.stealFocus();
      scanCalls++;
      const result = await adapter.evalIn(function readProbe(){}, []);
      if(!result?.read_scan_visibility_wait && !stealEveryScan)
        return {kind: "status_verify", status_result: result, stop_reason: "post_found"};
      await adapter.waiting(1500);
    }
  };
  const server = makeServer(clock, finishes, deadlineMs);
  const sandbox = makeContext(world, clock, server, scanRunner);
  transport = sandbox.YangmaoReadScanTransport.create({
    engine: () => "chrome",
    pairingToken: async () => "pairing",
    waiting: async ms => {clock.advance(ms);},
    reloading: () => false,
    stops: new Map(),
  });
  await transport.poll();
  return {clock, world, finishes, scanCalls, transport, busyDuringScan, diagnosticsDuringScan};
}

(async () => {
  assert.ok(BACKGROUND_SOURCE.includes("x_read_transport:readScanTransport.diagnostics?.()"),
    "x-read diagnostics.last_result 必须接入运行时遥测");
  // (a)+(d) 健康路径：扫描标签导航前激活、窗口聚焦；结案归还 workWindow
  // 原 active 标签与激活前前台窗口。
  {
    const {world, finishes, scanCalls, transport, busyDuringScan, diagnosticsDuringScan} = await runScenario({});
    assert.equal(scanCalls, 1);
    assert.equal(busyDuringScan, true, "扫描执行期 diagnostics busy 必须挡住扩展换装");
    assert.equal(diagnosticsDuringScan?.read_scan?.state, "claimed",
      "claim 后必须立即露出 read_scan 在途诊断");
    assert.equal(diagnosticsDuringScan?.read_scan?.job_id, 287);
    assert.equal(transport.busy(), false);
    assert.equal(transport.diagnostics().lane, "x-read");
    assert.equal(transport.diagnostics().busy, false);
    assert.equal(finishes.length, 1);
    const finish = finishes[0];
    assert.equal(finish.outcome, "read", JSON.stringify(finish));
    const navIndex = world.calls.indexOf("tabs.update:100:url");
    const tabActiveIndex = world.calls.indexOf("tabs.update:100:active");
    const winFocusIndex = world.calls.indexOf("windows.update:3:focused");
    assert.ok(tabActiveIndex !== -1 && tabActiveIndex < navIndex, world.calls.join(","));
    assert.ok(winFocusIndex !== -1 && winFocusIndex < navIndex, world.calls.join(","));
    assert.equal(finish.detail.activation.pre_nav.tab_active_after, true);
    assert.equal(finish.detail.activation.pre_nav.win_focused_after, true);
    assert.equal(finish.detail.diagnostics.last_result.activation.pre_nav.tab_active_after, true,
      "激活遥测必须进入 diagnostics.last_result");
    assert.equal(world.windows.get(1).focused, true, "结案必须归还激活前前台窗口");
    assert.equal(world.windows.get(3).focused, false);
    assert.equal(world.tabs.get(30).active, true, "结案必须归还 workWindow 原 active 标签");
    assert.equal(finish.detail.activation.restore.prior_tab_update_ok, true);
    assert.equal(finish.detail.activation.restore.foreground_window_update_ok, true);
    assert.ok(!world.tabs.has(100), "扫描标签必须关闭");
    assert.ok(world.calls.indexOf("tabs.update:30:active") > navIndex, world.calls.join(","));
    console.log("PASS x-read activation success path closes tab and restores foreground");
  }

  // (b)+(c) 每轮探测都被抢焦：重激活最多 3 次；visibility 永不可见时
  // 到上限按明确失败码交回，不再无限等。
  {
    const {clock, world, finishes, scanCalls, transport, busyDuringScan} = await runScenario({stealEveryScan: true});
    assert.equal(busyDuringScan, true);
    assert.equal(transport.busy(), false);
    assert.equal(finishes.length, 1);
    const finish = finishes[0];
    assert.equal(finish.outcome, "failed", JSON.stringify(finish));
    assert.equal(finish.reason, "read_scan_visibility_timeout");
    assert.equal(finish.detail.activation.focus_recoveries, 3);
    assert.equal(finish.detail.diagnostics.last_result.activation.focus_recoveries, 3,
      "有界重激活遥测必须进入 diagnostics.last_result");
    assert.equal(finish.detail.activation.recoveries.length, 3);
    assert.deepEqual(finish.detail.activation.recoveries.map(item => item.delay_ms), [300, 1000, 2000]);
    const activationAttempts = world.calls.filter(call => call === "tabs.update:100:active").length;
    assert.equal(activationAttempts, 4, "导航前 1 次 + 有界重激活 3 次，不得继续抢焦");
    assert.ok(scanCalls > 50, "visibility 等待应持续多轮后由上限收口");
    assert.equal(finish.detail.visibility_timeout.cap_ms, 120000,
      "status_verify 20min deadline 下 cap 应收紧为 min(2min, deadline-15s)=120s");
    assert.ok(finish.detail.visibility_timeout.waited_ms >= finish.detail.visibility_timeout.cap_ms);
    assert.equal(finish.detail.visibility_timeout.last_visibility_state, "hidden");
    assert.equal(finish.detail.visibility_timeout.window.id, 3);
    assert.equal(finish.detail.visibility_timeout.foreground_window.id, 1);
    assert.ok(clock.now < Date.parse("2026-12-29T12:20:00Z"), "必须在 deadline 前收口");
    assert.equal(world.windows.get(1).focused, true, "失败清理也必须归还前台");
    assert.equal(world.tabs.get(30).active, true, "失败清理也必须归还原 active 标签");
    assert.equal(finish.detail.activation.restore.prior_tab_update_ok, true);
    assert.equal(finish.detail.activation.restore.foreground_window_update_ok, null,
      "持续抢焦场景中结案时原前台已在位，不应多抢一次");
    assert.ok(!world.tabs.has(100), "失败路径扫描标签必须关闭");
    console.log("PASS x-read bounded reactivation and visibility timeout");
  }

  // executeScript 永悬必须有界收口：扫描提取注入被渲染面冻结时，
  // 不能占住 claimed 到服务端租约过期。
  {
    const clock = new FakeClock();
    const world = new ReadWorld(clock);
    const finishes = [];
    world.hangDocumentScripts = true;
    world.scanResult = tab => ({found: {status_id: "1234567890123456789"}, article_count: 1});
    const scanRunner = async (_grant, adapter) => {
      await adapter.evalIn(function hangingProbe(){}, []);
      return {kind: "status_verify", stop_reason: "unreachable"};
    };
    const server = makeServer(clock, finishes);
    const sandbox = makeContext(world, clock, server, scanRunner);
    const transport = sandbox.YangmaoReadScanTransport.create({
      engine: () => "chrome",
      pairingToken: async () => "pairing",
      waiting: async ms => {clock.advance(ms);},
      reloading: () => false,
      stops: new Map(),
    });
    await transport.poll();
    assert.equal(finishes.length, 1);
    assert.equal(finishes[0].outcome, "failed", JSON.stringify(finishes[0]));
    assert.equal(finishes[0].reason, "script_injection_timeout");
    assert.equal(finishes[0].detail.injection_timeout.phase, "extraction_probe");
    assert.equal(finishes[0].detail.injection_timeout.budget_ms, 20000);
    assert.equal(finishes[0].detail.diagnostics.read_scan.state, "failed");
    console.log("PASS x-read executeScript bounded timeout");
  }

  // deadline 余量约束：短租约不能借满 status_verify 2 分钟cap冲过 deadline-15s。
  {
    const {clock, finishes} = await runScenario({stealEveryScan: true, deadlineMs: 5 * 60 * 1000});
    const finish = finishes[0];
    assert.equal(finish.reason, "read_scan_visibility_timeout");
    assert.ok(finish.detail.visibility_timeout.cap_ms < 285000,
      "首次不可见发生在激活尝试后，cap 必须短于 deadline-15s 的理论上限");
    assert.ok(finish.detail.visibility_timeout.cap_ms >= 100000,
      "status_verify 配置上限应收口到 2 分钟量级");
    assert.ok(clock.now <= Date.parse("2026-12-29T12:05:00Z"), "必须在短 deadline 前收口");
    console.log("PASS x-read visibility cap respects deadline reserve");
  }
})().catch(error => {console.error(error);process.exitCode = 1;});
