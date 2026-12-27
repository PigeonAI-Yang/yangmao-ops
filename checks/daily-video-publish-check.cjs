#!/usr/bin/env node
/**
 * Isolated behavior check for browser-extension/daily-video-publish.js (Item 629).
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const extDir = path.join(ROOT, "browser-extension");
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8"));
const bg = fs.readFileSync(path.join(extDir, "background.js"), "utf8");

// 1. Verify manifest permissions cover all 4 video platforms + debugger
for (const origin of [
  "https://member.bilibili.com/*",
  "https://channels.weixin.qq.com/*",
  "https://studio.youtube.com/*",
  "https://www.youtube.com/*",
  "https://x.com/*",
]) {
  assert(manifest.host_permissions.includes(origin), `manifest missing host permission ${origin}`);
}
assert(manifest.permissions.includes("debugger"), "manifest missing debugger permission");

// 2. Verify background.js loads and polls daily-video-publish.js
assert(bg.includes('importScripts("daily-video-publish.js")'), "background.js must import daily-video-publish.js");
assert(bg.includes("YangmaoDailyVideoPublish.create"), "background.js must create dailyVideoPublish transport");
assert(bg.includes("dailyVideoPublish.poll()"), "background.js alarm must poll dailyVideoPublish");
assert(bg.includes("daily_video_publish:dailyVideoPublish.diagnostics?.()"), "background telemetry must report daily video publish diagnostics");

// 3. Load module in VM sandbox (matching Chrome Service Worker classic script) and verify helpers & 4 platform adapters
const vm = require("vm");
const source = fs.readFileSync(path.join(extDir, "daily-video-publish.js"), "utf8");
const fastSetTimeout = (fn) => { setTimeout(fn, 0); return 0; };
function loadModule(extra = {}) {
  const sandbox = {
    globalThis: null,
    console,
    setTimeout: extra.fastTimers ? fastSetTimeout : setTimeout,
    clearTimeout,
    AbortSignal,
    URL,
    Date,
    Math,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    JSON,
    Set,
    Map,
  };
  delete extra.fastTimers;
  Object.assign(sandbox, extra);
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  return sandbox.YangmaoDailyVideoPublish;
}
const mod = loadModule();
assert(mod && mod.adapters, "YangmaoDailyVideoPublish should register on globalThis");
assert.deepStrictEqual(Object.keys(mod.adapters).sort(), ["bilibili", "channels", "x", "youtube"]);

const plain = (v) => JSON.parse(JSON.stringify(v));
const s = mod.parseSchedule("2026-12-27 08:30");
assert.deepStrictEqual(plain(s), { y: 2026, m: 12, d: 27, hh: 8, mm: 30, hm: "08:30", text: "2026-12-27 08:30" });
assert.strictEqual(mod.parseSchedule(""), null);
assert.strictEqual(mod.parseSchedule("bad-date"), null);

const norm = mod.normalizePlatformPayload("bilibili", {
  title: "测试",
  topics: ["#AI科技", " 羊毛团 "],
  tags: ["AI", ""],
  video: "G:/demo.mp4",
});
assert.deepStrictEqual(plain(norm.topics), ["AI科技", "羊毛团"]);
assert.deepStrictEqual(plain(norm.tags), ["AI"]);
assert.strictEqual(norm.video, "G:/demo.mp4");

function fakeChrome(mutate) {
  const chrome = {
    runtime: { id: "test-extension" },
    debugger: {
      onDetach: { addListener() {} },
      attach: async () => {},
      detach: async () => {},
      sendCommand: async () => ({ result: { value: false } }),
    },
    tabs: {
      onRemoved: { addListener() {} },
      get: async (tabId) => ({ id: tabId }),
      create: async () => ({ id: 41, windowId: 1 }),
      remove: async () => {},
    },
    windows: {
      getAll: async () => [{ id: 1 }],
      create: async () => ({ id: 9, tabs: [{ id: 42, windowId: 9 }] }),
    },
    scripting: { executeScript: async () => [{}] },
  };
  if (mutate) mutate(chrome);
  return chrome;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

async function runBehaviorChecks() {
  {
    const chrome = fakeChrome((c) => {
      c.tabs.get = async () => { throw new Error("No tab with given id: 77"); };
    });
    const m = loadModule({ chrome });
    const started = Date.now();
    await assert.rejects(
      () => m._test.waitUpload(77, "false", async () => {}, 10000),
      /标签页\/窗口已关闭/
    );
    assert(Date.now() - started < 1000, "closed tab should abort waitUpload immediately");
  }

  {
    const chrome = fakeChrome();
    const m = loadModule({ chrome });
    const conflict = new Error("dvp_http_409");
    conflict.status = 409;
    let pings = 0;
    const started = Date.now();
    await assert.rejects(
      () => m._test.waitUpload(41, "false", async () => { pings += 1; throw conflict; }, 10000),
      /取消或租约失效/
    );
    assert.strictEqual(pings, 1);
    assert(Date.now() - started < 1000, "409 cancellation should abort waitUpload immediately");
  }

  {
    let tabCreates = 0;
    let windowCreates = 0;
    const chrome = fakeChrome((c) => {
      c.windows.getAll = async () => [];
      c.tabs.create = async () => { tabCreates += 1; throw new Error("tabs.create must not be used with zero windows"); };
      c.windows.create = async () => { windowCreates += 1; return { id: 9, tabs: [{ id: 42, windowId: 9 }] }; };
    });
    const m = loadModule({ chrome });
    const tab = await m._test.createPublishTab("https://example.test/upload");
    assert.strictEqual(tab.id, 42);
    assert.strictEqual(tabCreates, 0);
    assert.strictEqual(windowCreates, 1);
  }

  {
    let windowCreates = 0;
    const chrome = fakeChrome((c) => {
      c.tabs.create = async () => { throw new Error("No current window"); };
      c.windows.create = async () => { windowCreates += 1; return { id: 10, tabs: [{ id: 43, windowId: 10 }] }; };
    });
    const m = loadModule({ chrome });
    const tab = await m._test.createPublishTab("https://example.test/upload");
    assert.strictEqual(tab.id, 43);
    assert.strictEqual(windowCreates, 1);
  }

  {
    const calls = [];
    let claims = 0;
    const chrome = fakeChrome((c) => {
      c.tabs.create = async () => { throw new Error("No current window"); };
      c.windows.create = async () => { throw new Error("window launcher exploded"); };
    });
    const m = loadModule({
      chrome,
      fastTimers: true,
      fetch: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        calls.push(body);
        if (body.action === "claim") {
          claims += 1;
          if (claims === 1) return jsonResponse({ job: { id: 44, platform: "youtube", lease: "lease-44", payload: {}, auto_submit: true } });
          return jsonResponse({ job: null });
        }
        return jsonResponse({ ok: true });
      },
    });
    const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
    await lane.poll();
    const finish = calls.find((c) => c.action === "finish");
    assert(finish, "outer tab-creation failure must finish the claimed job");
    assert.strictEqual(finish.state, "failed");
    assert.match(finish.error, /window launcher exploded/);
    assert.strictEqual(lane.busy(), false);
    assert.strictEqual(claims, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.strictEqual(claims, 2, "a completed claimed job should trigger one immediate drain poll for the next queued job");
  }

  {
    const calls = [];
    let claims = 0;
    const chrome = fakeChrome();
    const m = loadModule({
      chrome,
      fastTimers: true,
      fetch: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        calls.push(body);
        if (body.action === "claim") {
          claims += 1;
          if (claims === 1) return jsonResponse({ job: { id: 45, platform: "youtube", lease: "lease-45", payload: {}, auto_submit: true } });
          return jsonResponse({ job: null });
        }
        return jsonResponse({ ok: true });
      },
    });
    m.adapters.youtube = {
      url: "https://www.youtube.com/upload",
      run: async () => {
        const err = new Error("dvp_http_409");
        err.status = 409;
        throw err;
      },
    };
    const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
    await lane.poll();
    assert(calls.some((c) => c.action === "claim"));
    assert(!calls.some((c) => c.action === "finish"), "canceled jobs must not be overwritten by a failed finish");
    assert.strictEqual(lane.busy(), false);
  }

  {
    const calls = [];
    let claims = 0;
    const chrome = fakeChrome();
    let adapterStartedAt = 0;
    let adapterCompleted = false;
    const m = loadModule({
      chrome,
      fetch: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        calls.push(body);
        if (body.action === "claim") {
          claims += 1;
          if (claims === 1) return jsonResponse({ job: { id: 46, platform: "youtube", lease: "lease-46", payload: {}, auto_submit: true } });
          return jsonResponse({ job: null });
        }
        if (body.action === "probe" && adapterStartedAt) return jsonResponse({ error: "任务已取消" }, 409);
        return jsonResponse({ ok: true });
      },
    });
    m.adapters.youtube = {
      url: "https://www.youtube.com/upload",
      run: async () => {
        adapterStartedAt = Date.now();
        await m._test.sleep(30000);
        adapterCompleted = true;
        return { state: "failed", error: "adapter should have been canceled" };
      },
    };
    const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false, cancelProbeMs: 20 });
    await lane.poll();
    assert(adapterStartedAt > 0, "adapter should enter its long wait");
    assert.strictEqual(adapterCompleted, false, "cancellation must interrupt the adapter sleep");
    assert(Date.now() - adapterStartedAt < 1000, "cancellation probe should release the lane well within 10 seconds");
    assert(calls.some((c) => c.action === "probe"), "lane must probe server-side cancellation while the adapter waits");
    assert(!calls.some((c) => c.action === "finish"), "probe-detected cancellation must not overwrite the canceled terminal state");
    assert.strictEqual(lane.busy(), false);
  }

  {
    const calls = [];
    let claims = 0;
    let adapterRuns = 0;
    let secondAdapterStarted = false;
    let secondAdapterCompleted = false;
    let firstProbeStarted = false;
    let releaseFirstProbe = null;
    const scaledSetTimeout = (fn, ms) => setTimeout(fn, Math.max(1, Math.min(ms / 20, 150)));
    const chrome = fakeChrome();
    const m = loadModule({
      chrome,
      setTimeout: scaledSetTimeout,
      fetch: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        calls.push(body);
        if (body.action === "claim") {
          claims += 1;
          if (claims === 1) return jsonResponse({ job: { id: 47, platform: "youtube", lease: "lease-47", payload: {}, auto_submit: true } });
          if (claims === 2) return jsonResponse({ job: { id: 48, platform: "youtube", lease: "lease-48", payload: {}, auto_submit: true } });
          return jsonResponse({ job: null });
        }
        if (body.action === "probe" && body.id === 47) {
          firstProbeStarted = true;
          return new Promise((resolve) => {
            releaseFirstProbe = () => resolve(jsonResponse({ error: "任务已取消" }, 409));
          });
        }
        return jsonResponse({ ok: true });
      },
    });
    m.adapters.youtube = {
      url: "https://www.youtube.com/upload",
      run: async () => {
        adapterRuns += 1;
        if (adapterRuns === 1) return { state: "failed", error: "first complete" };
        secondAdapterStarted = true;
        await m._test.sleep(100);
        secondAdapterCompleted = true;
        return { state: "failed", error: "second complete" };
      },
    };
    const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false, cancelProbeMs: 50 });
    await lane.poll();
    assert(firstProbeStarted, "the first job should leave one cancellation probe in flight when its adapter finishes");
    for (let i = 0; i < 80 && claims < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.strictEqual(claims, 2, "the finished first job should drain into the next queued job");
    releaseFirstProbe();
    for (let i = 0; i < 100 && !secondAdapterCompleted; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert(secondAdapterStarted, "a stale probe from the prior job must not cancel the next job before it starts");
    assert(secondAdapterCompleted, "a stale probe from the prior job must not interrupt the next job");
    assert(calls.some((c) => c.action === "finish" && c.id === 48), "the next job should finish normally after the stale probe resolves");
    assert.strictEqual(lane.busy(), false);
  }
}

runBehaviorChecks()
  .then(() => console.log("PASS: checks/daily-video-publish-check.cjs"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
