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
      get: async (tabId) => ({ id: tabId, active: true, windowId: 1 }),
      create: async () => ({ id: 41, windowId: 1 }),
      remove: async () => {},
    },
    windows: {
      getAll: async () => [{ id: 1 }],
      get: async (windowId) => ({ id: windowId, focused: true, state: "normal" }),
      update: async (windowId, update) => ({ id: windowId, focused: update?.focused ?? true, state: "normal" }),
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

  // X video root composer regression fixtures (Issue #394): contenteditable editor, interfering dialogs,
  // inline composer fallback, video/* or data-testid file input, and timeout diagnostics.
  {
    function makeXRootComposerFixture({
      composerKind = "dialog",
      interferenceDialog = false,
      fileAccept = "video/*",
      fileTestid = null,
      includeEditor = true,
    } = {}) {
      const rect = { x: 10, y: 10, width: 100, height: 30, left: 10, top: 10, right: 110, bottom: 40 };
      let composerText = "";
      let activeElement = null;
      let lastFileInput = null;
      const uploadedBatches = [];
      const matches = (el, selector) => {
        const s = selector.trim();
        const attrs = el.attrs || {};
        if (s === "textarea") return el.tag === "textarea";
        if (s === "button") return el.tag === "button";
        if (s === "form") return el.tag === "form";
        if (s === "section") return el.tag === "section";
        if (s === "[role=dialog]") return attrs.role === "dialog";
        if (s === '[data-testid="sheetDialog"]') return attrs["data-testid"] === "sheetDialog";
        if (s === '[data-testid="tweetTextarea_0"]') return attrs["data-testid"] === "tweetTextarea_0";
        if (s === '[role="textbox"][contenteditable="true"]') return attrs.role === "textbox" && attrs.contenteditable === "true";
        if (s === '[data-testid="inline_reply_offscreen"]') return attrs["data-testid"] === "inline_reply_offscreen";
        if (s === '[role="region"]') return attrs.role === "region";
        if (s === "input[type=file]") return el.tag === "input" && attrs.type === "file";
        if (s === "[role=progressbar]") return attrs.role === "progressbar";
        if (s === '[data-testid="tweetButton"]') return attrs["data-testid"] === "tweetButton";
        if (s === '[data-testid="tweetButtonInline"]') return attrs["data-testid"] === "tweetButtonInline";
        return false;
      };
      const matchesAny = (el, selector) => selector.split(",").some((part) => matches(el, part));
      function makeEl(tag, attrs = {}, options = {}) {
        const el = {
          tag,
          tagName: tag.toUpperCase(),
          attrs,
          children: [],
          parentElement: null,
          disabled: Boolean(options.disabled),
          innerText: options.innerText || "",
          textContent: options.textContent || "",
          value: options.value || "",
          visible: options.visible !== false,
          getClientRects() { return this.visible ? [rect] : []; },
          getBoundingClientRect() { return rect; },
          scrollIntoView() {},
          getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
          hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
          focus() { activeElement = this; },
          click() {},
        };
        el.querySelectorAll = (selector) => {
          const out = [];
          const walk = (node) => {
            for (const child of node.children) {
              if (matchesAny(child, selector)) out.push(child);
              walk(child);
            }
          };
          walk(el);
          return out;
        };
        el.querySelector = (selector) => el.querySelectorAll(selector)[0] || null;
        el.closest = (selector) => {
          let cur = el;
          while (cur) {
            if (matchesAny(cur, selector)) return cur;
            cur = cur.parentElement;
          }
          return null;
        };
        el.contains = (other) => {
          let cur = other;
          while (cur) {
            if (cur === el) return true;
            cur = cur.parentElement;
          }
          return false;
        };
        return el;
      }
      const append = (parent, child) => {
        child.parentElement = parent;
        parent.children.push(child);
        return child;
      };
      const body = makeEl("body");
      if (interferenceDialog) append(body, makeEl("div", { role: "dialog" }));

      const editor = includeEditor
        ? makeEl("div", { "data-testid": "tweetTextarea_0", role: "textbox", contenteditable: "true" })
        : null;
      if (editor) {
        Object.defineProperty(editor, "innerText", { configurable: true, get: () => composerText });
        Object.defineProperty(editor, "textContent", { configurable: true, get: () => composerText });
      }
      const fileAttrs = { type: "file" };
      if (fileAccept) fileAttrs.accept = fileAccept;
      if (fileTestid) fileAttrs["data-testid"] = fileTestid;
      const fileInput = makeEl("input", fileAttrs, { visible: false });
      const composer = composerKind === "inline"
        ? makeEl("form")
        : makeEl("div", composerKind === "sheet" ? { "data-testid": "sheetDialog" } : { role: "dialog" });
      if (editor) append(composer, editor);
      append(composer, fileInput);
      append(body, composer);

      const document = {
        readyState: "complete",
        visibilityState: "visible",
        body,
        querySelector: (selector) => body.querySelector(selector),
        querySelectorAll: (selector) => body.querySelectorAll(selector),
        elementFromPoint: () => null,
      };
      const selection = {
        selectAllChildren(el) { activeElement = el; },
        collapseToEnd() {},
      };
      const pageSandbox = {
        document,
        location: { href: "https://x.com/compose/post", origin: "https://x.com" },
        URL,
        getSelection: () => selection,
      };
      const chrome = fakeChrome((c) => {
        c.debugger.sendCommand = async (_target, method, params) => {
          if (method === "Runtime.evaluate") {
            const val = vm.runInNewContext(params.expression, pageSandbox);
            if (val && val.tag === "input") lastFileInput = val;
            return params.returnByValue ? { result: { value: val } } : { result: { objectId: val ? "obj-file-input" : null } };
          }
          if (method === "DOM.setFileInputFiles") {
            uploadedBatches.push([...params.files]);
            return {};
          }
          if (method === "Input.insertText") {
            if (activeElement === editor) composerText += params.text;
            return {};
          }
          if (method === "Input.dispatchKeyEvent") {
            if (activeElement === editor && params.type === "char" && params.text === "\r") composerText += "\n";
            return {};
          }
          return {};
        };
      });
      return {
        chrome,
        uploadedBatches,
        composerText: () => composerText,
        lastFileInput: () => lastFileInput,
      };
    }

    async function runXRootComposerFixture(options) {
      const fixture = makeXRootComposerFixture(options);
      const m = loadModule({ chrome: fixture.chrome, fastTimers: true });
      const progressSteps = [];
      const result = await m._test.runXPublish({
        tabId: 41,
        p: { text: "第一行测试\n第二行测试", video: "J:/media/01-01-X.mp4" },
        job: { id: 39401, payload: {} },
        schedule: null,
        autoSubmit: false,
        progress: async (step) => { progressSteps.push(step); },
        reportRootPublished: async () => {},
      });
      return { fixture, progressSteps, result };
    }

    for (const scenario of [
      { name: "sheet dialog + contenteditable + accept video/*", options: { composerKind: "sheet", fileAccept: "video/*" } },
      { name: "interfering first dialog + contenteditable + video/quicktime", options: { interferenceDialog: true, fileAccept: "video/quicktime" } },
      { name: "inline composer + data-testid fileInput", options: { composerKind: "inline", fileAccept: "", fileTestid: "fileInput" } },
    ]) {
      const { fixture, progressSteps, result } = await runXRootComposerFixture(scenario.options);
      assert.strictEqual(result.state, "awaiting_manual", scenario.name);
      assert.strictEqual(result.stop_kind, "manual_review", scenario.name);
      assert.deepStrictEqual(fixture.uploadedBatches[0], ["J:/media/01-01-X.mp4"], scenario.name);
      assert(fixture.composerText().includes("第一行测试"), `${scenario.name}: focused contenteditable editor must receive typed text`);
      assert(fixture.composerText().includes("第二行测试"), `${scenario.name}: multiline typing must reach the contenteditable editor`);
      assert(progressSteps.includes("fields"), scenario.name);
      assert(progressSteps.includes("wait_upload"), scenario.name);
      assert.strictEqual(fixture.lastFileInput()?.getAttribute("accept") || "", scenario.options.fileAccept || "");
    }

    {
      const fixture = makeXRootComposerFixture({
        interferenceDialog: true,
        includeEditor: false,
        fileAccept: "image/png",
        fileTestid: "fileInput",
      });
      let tick = 0;
      const FakeDate = function (...args) { return new Date(...args); };
      FakeDate.now = () => (tick += 1000);
      const m = loadModule({ chrome: fixture.chrome, fastTimers: true, Date: FakeDate });
      await assert.rejects(
        () => m._test.runXPublish({
          tabId: 41,
          p: { text: "诊断测试", video: "J:/media/01-01-X.mp4" },
          job: { id: 39402, payload: {} },
          schedule: null,
          autoSubmit: false,
          progress: async () => {},
          reportRootPublished: async () => {},
        }),
        (err) => {
          assert.match(err.message, /X 发帖弹窗加载超时/);
          assert.match(err.message, /诊断快照=/);
          const diag = JSON.parse(err.message.split("诊断快照=")[1] || "{}");
          assert.strictEqual(diag.href, "https://x.com/compose/post");
          assert.strictEqual(diag.dialog_count, 2);
          assert.strictEqual(diag.visible_dialog_count, 2);
          assert.strictEqual(diag.role_dialog_count, 2);
          assert.strictEqual(diag.visible_role_dialog_count, 2);
          assert.strictEqual(diag.sheet_dialog_count, 0);
          assert.strictEqual(diag.visible_sheet_dialog_count, 0);
          assert.strictEqual(diag.visible_textbox_count, 0);
          assert.strictEqual(diag.visible_textarea_count, 0);
          assert.strictEqual(diag.visible_editor_count, 0);
          assert.strictEqual(diag.composer_found, false);
          assert.strictEqual(diag.file_inputs[0].accept, "image/png");
          assert.strictEqual(diag.file_inputs[0].data_testid, "fileInput");
          assert(!err.message.includes("诊断测试"), "diagnostic snapshot must not leak draft body text");
          return true;
        }
      );
    }
  }

  // X reply-chain tests: multi-segment chaining + media upload + resume idempotency + unknown-result fail-closed + platform_access vs program_defect
  {
    assert.deepStrictEqual(
      plain(mod.parseXStatusUrl("https://x.com/ymtuanlive/status/2000100000000000001?s=20")),
      { postId: "2000100000000000001", url: "https://x.com/ymtuanlive/status/2000100000000000001" }
    );
    assert.deepStrictEqual(
      plain(mod.parseXStatusUrl("2000100000000000001")),
      { postId: "2000100000000000001", url: "https://x.com/i/status/2000100000000000001" }
    );
    assert.strictEqual(mod.parseXStatusUrl("https://x.com/ymtuanlive"), null);

    function makeXReplyHarness({
      failReadbackOnSeg = null,
      platformStopOnSeg = null,
      composerInitiallyMounted = true,
      forceHitMiss = false,
      errorToastAfterSubmit = false,
      hiddenVisibility = false,
    } = {}) {
      let currentUrl = "https://x.com/ymtuanlive/status/2000100000000000001";
      let currentPid = "2000100000000000001";
      let isStopPage = false;
      let composerText = "";
      let uploadedFiles = [];
      let submitDisabled = true;
      let replyArticles = [];
      let composerMounted = composerInitiallyMounted;
      let errorToastVisible = false;
      let nextPostId = 2000100000000000002n;
      const uploadedBatches = [];
      const navigatedUrls = [];
      const submitClicks = [];
      const activation = { tabUpdates: 0, windowUpdates: 0 };
      let triggerClicks = 0;
      let currentSegIndex = 0;
      let tabActive = false;
      let windowFocused = false;
      let visibilityState = hiddenVisibility ? "hidden" : "visible";
      let hideOnIntent = false;
      const rect = { x: 10, y: 10, width: 100, height: 30, left: 10, top: 10, right: 110, bottom: 40 };
      let hitElement = null;

      function makeEl(extra = {}) {
        const el = {
          getClientRects: () => [rect],
          getBoundingClientRect: () => rect,
          scrollIntoView: function () { hitElement = this; },
          getAttribute: () => "",
          hasAttribute: () => false,
          querySelector: () => null,
          querySelectorAll: () => [],
          focus: () => {},
          closest: () => null,
          ...extra,
        };
        el.contains = (other) => other === el;
        return el;
      }

      function renderParentPage(url, stop = false) {
        currentUrl = url;
        const m = url.match(/\/status\/(\d+)/);
        currentPid = m ? m[1] : "2000100000000000001";
        isStopPage = stop;
        composerText = "";
        uploadedFiles = [];
        submitDisabled = true;
        replyArticles = [];
        composerMounted = composerInitiallyMounted;
        errorToastVisible = false;
      }
      renderParentPage(currentUrl);

      function buildSandboxPage() {
        const textarea = makeEl({
          kind: "editor",
          get value() { return composerText; },
          set value(v) { composerText = String(v); },
          closest: () => scope,
        });
        const fileInput = makeEl({ kind: "file_input", accept: "image/jpeg,image/png,image/webp" });
        const submitBtn = makeEl({
          kind: "submit",
          get disabled() { return submitDisabled; },
          get innerText() { return "Reply"; },
          getAttribute: (k) => (k === "aria-disabled" ? (submitDisabled ? "true" : "false") : "Reply"),
        });
        const scope = makeEl({
          kind: "scope",
          get innerText() { return ""; },
          querySelector: (sel) => {
            if (sel.includes("tweetTextarea_0") || sel.includes("textarea")) return (isStopPage || !composerMounted) ? null : textarea;
            if (sel.includes("progressbar")) return null;
            return null;
          },
          querySelectorAll: (sel) => {
            if (sel.includes("input[type=file]")) return (isStopPage || !composerMounted) ? [] : [fileInput];
            if (sel.includes("attachments")) return uploadedFiles.map((f) => makeEl({ src: `blob:${f}` }));
            if (sel.includes("tweetButton")) return (isStopPage || !composerMounted) ? [] : [submitBtn];
            return [];
          },
        });
        const replyTrigger = makeEl({
          kind: "reply_trigger",
          innerText: "Reply",
          getAttribute: (k) => (k === "aria-label" ? "Reply" : k === "data-testid" ? "reply" : ""),
        });
        const parentLink = makeEl({ getAttribute: (k) => (k === "href" ? `/ymtuanlive/status/${currentPid}` : "") });
        const parentArticle = makeEl({
          innerText: `parent ${currentPid}`,
          querySelector: (sel) => (sel.includes('data-testid="reply"') || sel.includes('aria-label*="Reply"') ? replyTrigger : null),
          querySelectorAll: (sel) => (sel.includes('a[href*="/status/"]') ? [parentLink] : []),
        });
        const allArticles = isStopPage
          ? []
          : [
              parentArticle,
              ...replyArticles.map((r) => {
                const lnk = makeEl({ getAttribute: (k) => (k === "href" ? `/ymtuanlive/status/${r.id}` : "") });
                return makeEl({
                  innerText: r.text,
                  querySelectorAll: (sel) => (sel.includes('a[href*="/status/"]') ? [lnk] : []),
                });
              }),
            ];
        const allStatusLinks = isStopPage
          ? []
          : [
              parentLink,
              ...replyArticles.map((r) => makeEl({ getAttribute: (k) => (k === "href" ? `/ymtuanlive/status/${r.id}` : "") })),
            ];
        const errorToast = makeEl({ kind: "toast", innerText: "Something went wrong. Try again." });
        const hitOverlay = makeEl({ kind: "overlay" });

        const document = {
          readyState: "complete",
          visibilityState,
          elementFromPoint: () => (forceHitMiss ? hitOverlay : hitElement),
          body: makeEl({ innerText: isStopPage ? "Who can reply - 无法回复此帖" : `parent ${currentPid}` }),
          querySelector: (sel) => {
            if (sel.includes("tweetTextarea_0") || sel.includes("contenteditable")) return (isStopPage || !composerMounted) ? null : textarea;
            return null;
          },
          querySelectorAll: (sel) => {
            if (sel.includes("dialog")) return [];
            if (sel.includes("toast") || sel.includes('role="alert"') || sel.includes('role="status"')) return errorToastVisible ? [errorToast] : [];
            if (sel === 'article a[href*="/status/"]' || sel === 'a[href*="/status/"]') return allStatusLinks;
            if (sel === "article") return allArticles;
            return [];
          },
        };
        const location = { href: currentUrl, origin: "https://x.com" };
        const getSelection = () => ({ selectAllChildren: () => {}, collapseToEnd: () => {} });
        return { document, location, URL, Set, getSelection };
      }

      const chrome = fakeChrome((c) => {
        c.tabs.get = async (tabId) => ({ id: tabId, active: tabActive, windowId: 1 });
        c.windows.get = async (windowId) => ({ id: windowId, focused: windowFocused, state: "normal" });
        c.windows.update = async (windowId, update) => {
          if (update?.focused === true) {
            windowFocused = true;
            activation.windowUpdates += 1;
          }
          return { id: windowId, focused: windowFocused, state: "normal" };
        };
        c.tabs.update = async (_tabId, patch = {}) => {
          if (patch.active === true) {
            tabActive = true;
            activation.tabUpdates += 1;
            return { id: 41, active: true, windowId: 1 };
          }
          const url = patch.url;
          navigatedUrls.push(url);
          const stopHit = platformStopOnSeg !== null && currentSegIndex === platformStopOnSeg;
          renderParentPage(url, stopHit);
          return { id: 41, url };
        };
        c.debugger.sendCommand = async (_target, method, params) => {
          if (method === "Runtime.evaluate") {
            const val = vm.runInNewContext(params.expression, buildSandboxPage());
            if (params.returnByValue) return { result: { value: val } };
            return { result: { objectId: "obj-file-input" } };
          }
          if (method === "DOM.setFileInputFiles") {
            uploadedBatches.push([...params.files]);
            uploadedFiles = [...params.files];
            submitDisabled = false;
            return {};
          }
          if (method === "Input.insertText") {
            composerText += params.text;
            submitDisabled = false;
            return {};
          }
          if (method === "Input.dispatchKeyEvent") return {};
          if (method === "Input.dispatchMouseEvent") {
            if (params.type === "mouseReleased") {
              if (hitElement?.kind === "reply_trigger") {
                triggerClicks += 1;
                composerMounted = true;
              }
              if (hitElement?.kind === "submit" && !submitDisabled) {
                submitClicks.push(currentUrl);
                if (errorToastAfterSubmit) {
                  errorToastVisible = true;
                } else if (failReadbackOnSeg === null || currentSegIndex !== failReadbackOnSeg) {
                  const newId = String(nextPostId++);
                  replyArticles.push({ id: newId, text: composerText });
                }
              }
            }
            return {};
          }
          return {};
        };
      });

      return {
        chrome,
        uploadedBatches,
        navigatedUrls,
        submitClicks,
        activation,
        get triggerClicks() { return triggerClicks; },
        setSeg(n) { currentSegIndex = n; },
        setVisibilityState(v) { visibilityState = v; },
        armHideOnIntent() { hideOnIntent = true; },
        shouldHideOnIntent() { return hideOnIntent; },
      };
    }


    function makeTickingDate(stepMs) {
      let tick = Date.now();
      return Object.assign(function (...a) { return new Date(...a); }, { now: () => (tick += stepMs) });
    }

    async function runSingleReplySegmentJob(harness, { jobId = 101, dateStepMs = null } = {}) {
      const calls = [];
      const segs = [
        { segment_index: 1, thread_segment: 2, intent_id: `dvp-${jobId}-seg-1`, text: "2/5", images: ["G:/cards/c1.png"], state: "pending" },
      ];
      let claims = 0;
      const sandbox = {
        chrome: harness.chrome,
        fastTimers: true,
        fetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push(body);
          if (body.action === "claim") {
            claims += 1;
            if (claims === 1) {
              return jsonResponse({
                job: {
                  id: jobId,
                  platform: "x",
                  lease: `lease-${jobId}`,
                  auto_submit: true,
                  payload: {
                    mode: "reply_chain",
                    parent_url: "https://x.com/ymtuanlive/status/2000100000000000001",
                    parent_post_id: "2000100000000000001",
                    reply_mode: "chain",
                    reply_chain: segs,
                  },
                  reply_segments: segs,
                },
              });
            }
            return jsonResponse({ job: null });
          }
          if (body.action === "x_reply_intent") {
            harness.setSeg(body.segment_index);
            if (harness.shouldHideOnIntent()) harness.setVisibilityState("hidden");
            return jsonResponse({ ok: true, action: "submit", intent_id: body.intent_id });
          }
          return jsonResponse({ ok: true });
        },
      };
      if (dateStepMs) sandbox.Date = makeTickingDate(dateStepMs);
      const m = loadModule(sandbox);
      const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
      await lane.poll();
      return { calls, segs };
    }

    // Scenario A: 4-segment reply chain (1 long image each), sequential chaining seg2->seg3->seg4->seg5
    {
      const harness = makeXReplyHarness();
      const calls = [];
      const segs = [
        { segment_index: 1, thread_segment: 2, intent_id: "dvp-90-seg-1", text: "2/5", images: ["G:/cards/c1.png"], state: "pending" },
        { segment_index: 2, thread_segment: 3, intent_id: "dvp-90-seg-2", text: "", images: ["G:/cards/c2.png"], state: "pending" },
        { segment_index: 3, thread_segment: 4, intent_id: "dvp-90-seg-3", text: "4/5", images: ["G:/cards/c3.png"], state: "pending" },
        { segment_index: 4, thread_segment: 5, intent_id: "dvp-90-seg-4", text: "5/5", images: ["G:/cards/c4.png"], state: "pending" },
      ];
      let claims = 0;
      const m = loadModule({
        chrome: harness.chrome,
        fastTimers: true,
        fetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push(body);
          if (body.action === "claim") {
            claims += 1;
            if (claims === 1) {
              return jsonResponse({
                job: {
                  id: 90,
                  platform: "x",
                  lease: "lease-90",
                  auto_submit: true,
                  payload: {
                    mode: "reply_chain",
                    parent_url: "https://x.com/ymtuanlive/status/2000100000000000001",
                    parent_post_id: "2000100000000000001",
                    reply_mode: "chain",
                    reply_chain: segs,
                  },
                  reply_segments: segs,
                },
              });
            }
            return jsonResponse({ job: null });
          }
          if (body.action === "x_reply_intent") {
            harness.setSeg(body.segment_index);
            return jsonResponse({ ok: true, action: "submit", intent_id: body.intent_id });
          }
          return jsonResponse({ ok: true });
        },
      });
      const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
      await lane.poll();

      const intents = calls.filter((c) => c.action === "x_reply_intent");
      const results = calls.filter((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(intents.length, 4, "must record intent for all 4 segments");
      assert.deepStrictEqual(
        intents.map((i) => i.parent_url),
        [
          "https://x.com/ymtuanlive/status/2000100000000000001",
          "https://x.com/ymtuanlive/status/2000100000000000002",
          "https://x.com/ymtuanlive/status/2000100000000000003",
          "https://x.com/ymtuanlive/status/2000100000000000004",
        ],
        "chain mode must reply sequentially to previous segment's permalink"
      );
      assert.strictEqual(harness.uploadedBatches.length, 4, "must upload image for each segment");
      assert.strictEqual(results.length, 4);
      assert(results.every((r) => r.state === "published"), "all 4 segments must report published");
      assert.strictEqual(finish.state, "published");
      assert(harness.activation.tabUpdates >= 1, "background publish tab must be activated before X reply interaction");
      assert(harness.activation.windowUpdates >= 1, "publish window must be focused before X reply interaction");
      assert.strictEqual(harness.submitClicks.length, 4, "exactly one verified submit click per segment");
    }

    // Scenario B: Unknown result after submit on segment 2 -> MUST hold unknown/awaiting_reconciliation and NEVER submit segment 3 or retry segment 2
    {
      const harness = makeXReplyHarness({ failReadbackOnSeg: 2 });
      const calls = [];
      const segs = [
        { segment_index: 1, thread_segment: 2, intent_id: "dvp-91-seg-1", text: "2/5", images: ["G:/cards/c1.png"], state: "published", published_url: "https://x.com/ymtuanlive/status/2000100000000000002", post_id: "2000100000000000002" },
        { segment_index: 2, thread_segment: 3, intent_id: "dvp-91-seg-2", text: "3/5", images: ["G:/cards/c2.png"], state: "pending" },
        { segment_index: 3, thread_segment: 4, intent_id: "dvp-91-seg-3", text: "4/5", images: ["G:/cards/c3.png"], state: "pending" },
      ];
      let claims = 0;
      let tick = Date.now();
      const mFast = loadModule({
        chrome: harness.chrome,
        fastTimers: true,
        Date: Object.assign(function (...a) { return new Date(...a); }, { now: () => (tick += 6000) }),
        fetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push(body);
          if (body.action === "claim") {
            claims += 1;
            if (claims === 1) {
              return jsonResponse({
                job: {
                  id: 91,
                  platform: "x",
                  lease: "lease-91",
                  auto_submit: true,
                  payload: {
                    mode: "reply_chain",
                    parent_url: "https://x.com/ymtuanlive/status/2000100000000000001",
                    parent_post_id: "2000100000000000001",
                    reply_mode: "chain",
                    reply_chain: segs,
                  },
                  reply_segments: segs,
                },
              });
            }
            return jsonResponse({ job: null });
          }
          if (body.action === "x_reply_intent") {
            harness.setSeg(body.segment_index);
            return jsonResponse({ ok: true, action: "submit", intent_id: body.intent_id });
          }
          return jsonResponse({ ok: true });
        },
      });
      const lane = mFast.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
      await lane.poll();

      const intents = calls.filter((c) => c.action === "x_reply_intent");
      const results = calls.filter((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(intents.length, 1, "already-published seg 1 skipped; only seg 2 records intent, seg 3 never attempted");
      assert.strictEqual(intents[0].segment_index, 2);
      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0].state, "unknown");
      assert.strictEqual(results[0].stop_kind, "program_defect");
      assert.strictEqual(results[0].receipt.click_outcome, "no_state_change_after_dispatch");
      assert(results[0].receipt.submit_click.target.hit === true, "unknown receipt must retain verified submit click hit evidence");
      assert.strictEqual(finish.state, "awaiting_reconciliation");
    }

    // Scenario C: Platform access stop ("Who can reply" / reply restricted) classified as stop_kind=platform_access without recording submit intent
    {
      const harness = makeXReplyHarness({ platformStopOnSeg: 1 });
      harness.setSeg(1);
      const calls = [];
      const segs = [
        { segment_index: 1, thread_segment: 2, intent_id: "dvp-92-seg-1", text: "2/5", images: ["G:/cards/c1.png"], state: "pending" },
      ];
      let claims = 0;
      const m = loadModule({
        chrome: harness.chrome,
        fastTimers: true,
        fetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push(body);
          if (body.action === "claim") {
            claims += 1;
            if (claims === 1) {
              return jsonResponse({
                job: {
                  id: 92,
                  platform: "x",
                  lease: "lease-92",
                  auto_submit: true,
                  payload: {
                    mode: "reply_chain",
                    parent_url: "https://x.com/ymtuanlive/status/2000100000000000099",
                    parent_post_id: "2000100000000000099",
                    reply_mode: "chain",
                    reply_chain: segs,
                  },
                  reply_segments: segs,
                },
              });
            }
            return jsonResponse({ job: null });
          }
          return jsonResponse({ ok: true });
        },
      });
      const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
      await lane.poll();

      assert.strictEqual(calls.filter((c) => c.action === "x_reply_intent").length, 0, "platform access stop before submit must NOT record submit intent");
      const segRes = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(segRes.state, "platform_stop");
      assert.strictEqual(segRes.stop_kind, "platform_access");
      assert.strictEqual(finish.state, "awaiting_manual");
      assert.strictEqual(finish.result.stop_kind, "platform_access");
    }

    // Scenario D: Button stays disabled / media still uploading (with unrelated pbs.twimg.com avatar in scope) -> MUST NOT submit or produce published
    {
      let draftRemoveClicks = 0;
      const calls = [];
      let tick = Date.now();
      const rect = { x: 10, y: 10, width: 100, height: 30, left: 10, top: 10, right: 110, bottom: 40 };
      let hitElement = null;
      const makeEl = (extra = {}) => {
        const el = {
          getClientRects: () => [rect],
          getBoundingClientRect: () => rect,
          scrollIntoView: function () { hitElement = this; },
          getAttribute: () => "",
          hasAttribute: () => false,
          querySelector: () => null,
          querySelectorAll: () => [],
          focus: () => {},
          closest: () => null,
          ...extra,
        };
        el.contains = (other) => other === el;
        return el;
      };
      const currentUrl = "https://x.com/ymtuanlive/status/2000100000000000001";
      const parentPid = "2000100000000000001";
      const buildPage = () => {
        const textarea = makeEl({ value: "", closest: () => scope });
        const fileInput = makeEl({ accept: "image/png" });
        const disabledBtn = makeEl({
          disabled: true,
          innerText: "Reply",
          getAttribute: (k) => (k === "aria-disabled" ? "true" : k === "data-testid" ? "tweetButtonInline" : "Reply"),
          hasAttribute: (k) => k === "disabled",
        });
        const avatarImg = makeEl({ src: "https://pbs.twimg.com/profile_images/123/avatar.jpg", complete: true, naturalWidth: 48 });
        const removeBtn = makeEl({
          getAttribute: (k) => (k === "aria-label" ? "Remove media" : ""),
          click: () => { draftRemoveClicks += 1; },
        });
        const progressBar = makeEl();
        const scope = makeEl({
          innerText: "Uploading",
          querySelector: (sel) => {
            if (sel.includes("tweetTextarea_0") || sel.includes("textarea")) return textarea;
            if (sel.includes("progressbar")) return progressBar;
            return null;
          },
          querySelectorAll: (sel) => {
            if (sel.includes("input[type=file]")) return [fileInput];
            if (sel.includes("attachments") && sel.includes("img")) return [avatarImg];
            if (sel.includes("tweetButton")) return [disabledBtn];
            return [];
          },
        });
        const parentLink = makeEl({ getAttribute: (k) => (k === "href" ? `/ymtuanlive/status/${parentPid}` : "") });
        const parentArticle = makeEl({
          innerText: "root post",
          querySelectorAll: (sel) => (sel.includes('a[href*="/status/"]') ? [parentLink] : []),
        });
        const document = {
          readyState: "complete",
          visibilityState: "visible",
          elementFromPoint: () => hitElement,
          body: makeEl({ innerText: "root post" }),
          querySelector: (sel) => {
            if (sel.includes("tweetTextarea_0") || sel.includes("contenteditable")) return textarea;
            return null;
          },
          querySelectorAll: (sel) => {
            if (sel.includes("Remove") || sel.includes("移除")) return [removeBtn];
            if (sel.includes("dialog")) return [];
            if (sel.includes("toast") || sel.includes('role="alert"') || sel.includes('role="status"')) return [];
            if (sel === 'article a[href*="/status/"]' || sel === 'a[href*="/status/"]') return [parentLink];
            if (sel === "article") return [parentArticle];
            return [];
          },
        };
        return { document, location: { href: currentUrl, origin: "https://x.com" }, URL, Set, BigInt };
      };
      const chrome = fakeChrome((c) => {
        c.tabs.update = async (_tabId, { url }) => ({ id: 41, url });
        c.debugger.sendCommand = async (_target, method, params) => {
          if (method === "Runtime.evaluate") {
            const val = vm.runInNewContext(params.expression, buildPage());
            return params.returnByValue ? { result: { value: val } } : { result: { objectId: "obj-file" } };
          }
          return {};
        };
      });
      const segs = [
        { segment_index: 1, thread_segment: 2, intent_id: "dvp-93-seg-1", text: "", images: ["G:/cards/c1.png"], state: "pending" },
      ];
      let claims = 0;
      const m = loadModule({
        chrome,
        fastTimers: true,
        Date: Object.assign(function (...a) { return new Date(...a); }, { now: () => (tick += 10000) }),
        fetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push(body);
          if (body.action === "claim") {
            claims += 1;
            if (claims === 1) {
              return jsonResponse({
                job: {
                  id: 93,
                  platform: "x",
                  lease: "lease-93",
                  auto_submit: true,
                  payload: { mode: "reply_chain", parent_url: currentUrl, parent_post_id: parentPid, reply_mode: "chain", reply_chain: segs },
                  reply_segments: segs,
                },
              });
            }
            return jsonResponse({ job: null });
          }
          return jsonResponse({ ok: true });
        },
      });
      const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
      await lane.poll();

      assert.strictEqual(calls.filter((c) => c.action === "x_reply_intent").length, 0, "disabled/uploading composer must NEVER record submit intent");
      const segRes = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(segRes.state, "failed", "disabled/uploading composer must fail, never published");
      assert.strictEqual(finish.state, "failed");
      assert(draftRemoveClicks >= 1, "draft cleanup must remove leftover media attachments on failure");
    }

    // Scenario E: Lazily loaded root/ancestor post links & third-party replies after submit MUST NEVER be accepted as new permalink
    {
      const calls = [];
      let tick = Date.now();
      let submitted = false;
      let uploadedFiles = [];
      let submitDisabled = true;
      const rect = { x: 10, y: 10, width: 100, height: 30, left: 10, top: 10, right: 110, bottom: 40 };
      let hitElement = null;
      const makeEl = (extra = {}) => {
        const el = {
          getClientRects: () => [rect],
          getBoundingClientRect: () => rect,
          scrollIntoView: function () { hitElement = this; },
          getAttribute: () => "",
          hasAttribute: () => false,
          querySelector: () => null,
          querySelectorAll: () => [],
          focus: () => {},
          closest: () => null,
          ...extra,
        };
        el.contains = (other) => other === el;
        return el;
      };
      const rootPid = "2137437491233984905";
      const seg2Pid = "2137448425448988685";
      const seg3Pid = "2137449044675056046";
      const seg4Pid = "2137452057573671317";
      const currentUrl = `https://x.com/ymtuanlive/status/${seg4Pid}`;
      const buildPage = () => {
        const textarea = makeEl({ value: "", closest: () => scope });
        const fileInput = makeEl({ accept: "image/png" });
        const submitBtn = makeEl({
          disabled: submitDisabled,
          innerText: "Reply",
          getAttribute: (k) => (k === "aria-disabled" ? (submitDisabled ? "true" : "false") : k === "data-testid" ? "tweetButtonInline" : "Reply"),
        });
        const scope = makeEl({
          innerText: "",
          querySelector: (sel) => (sel.includes("tweetTextarea_0") || sel.includes("textarea") ? textarea : null),
          querySelectorAll: (sel) => {
            if (sel.includes("input[type=file]")) return [fileInput];
            if (sel.includes("attachments")) return uploadedFiles.map((f) => makeEl({ src: `blob:${f}`, complete: true, naturalWidth: 724 }));
            if (sel.includes("tweetButton")) return [submitBtn];
            return [];
          },
        });
        const mkArticle = (handle, pid, txt) => {
          const lnk = makeEl({ getAttribute: (k) => (k === "href" ? `/${handle}/status/${pid}` : "") });
          return {
            lnk,
            art: makeEl({ innerText: txt, querySelectorAll: (sel) => (sel.includes('a[href*="/status/"]') ? [lnk] : []) }),
          };
        };
        const parent = mkArticle("ymtuanlive", seg4Pid, "seg 4");
        // After submit, X lazily renders root & ancestor tweets ABOVE parent, AND a third-party user replies below!
        const lazyRoot = mkArticle("ymtuanlive", rootPid, "root post");
        const lazyAncestor = mkArticle("ymtuanlive", seg3Pid, "seg 3");
        const otherUserReply = mkArticle("random_user", "2137452057573679999", "nice!");
        const arts = submitted ? [lazyRoot.art, lazyAncestor.art, parent.art, otherUserReply.art] : [parent.art];
        const links = submitted ? [lazyRoot.lnk, lazyAncestor.lnk, parent.lnk, otherUserReply.lnk] : [parent.lnk];
        const document = {
          readyState: "complete",
          visibilityState: "visible",
          elementFromPoint: () => hitElement,
          body: makeEl({ innerText: "seg 4" }),
          querySelector: (sel) => {
            if (sel.includes("AppTabBar_Profile_Link")) return makeEl({ getAttribute: (k) => (k === "href" ? "/ymtuanlive" : "") });
            if (sel.includes("tweetTextarea_0") || sel.includes("contenteditable")) return textarea;
            return null;
          },
          querySelectorAll: (sel) => {
            if (sel.includes("dialog")) return [];
            if (sel.includes("toast") || sel.includes('role="alert"') || sel.includes('role="status"')) return [];
            if (sel === 'article a[href*="/status/"]' || sel === 'a[href*="/status/"]') return links;
            if (sel === "article") return arts;
            return [];
          },
        };
        return { document, location: { href: currentUrl, origin: "https://x.com" }, URL, Set, BigInt };
      };
      const chrome = fakeChrome((c) => {
        c.tabs.update = async (_tabId, { url }) => ({ id: 41, url });
        c.debugger.sendCommand = async (_target, method, params) => {
          if (method === "Runtime.evaluate") {
            const val = vm.runInNewContext(params.expression, buildPage());
            return params.returnByValue ? { result: { value: val } } : { result: { objectId: "obj-file" } };
          }
          if (method === "DOM.setFileInputFiles") {
            uploadedFiles = [...params.files];
            submitDisabled = false;
            return {};
          }
          if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !submitDisabled) {
            submitted = true;
            return {};
          }
          return {};
        };
      });
      const segs = [
        { segment_index: 1, thread_segment: 2, intent_id: "dvp-94-seg-1", text: "", images: ["G:/c1.png"], state: "published", published_url: `https://x.com/ymtuanlive/status/${seg2Pid}`, post_id: seg2Pid },
        { segment_index: 2, thread_segment: 3, intent_id: "dvp-94-seg-2", text: "", images: ["G:/c2.png"], state: "published", published_url: `https://x.com/ymtuanlive/status/${seg3Pid}`, post_id: seg3Pid },
        { segment_index: 3, thread_segment: 4, intent_id: "dvp-94-seg-3", text: "", images: ["G:/c3.png"], state: "published", published_url: `https://x.com/ymtuanlive/status/${seg4Pid}`, post_id: seg4Pid },
        { segment_index: 4, thread_segment: 5, intent_id: "dvp-94-seg-4", text: "", images: ["G:/c4.png"], state: "pending" },
      ];
      let claims = 0;
      const m = loadModule({
        chrome,
        fastTimers: true,
        Date: Object.assign(function (...a) { return new Date(...a); }, { now: () => (tick += 6000) }),
        fetch: async (_url, opts) => {
          const body = JSON.parse(opts.body);
          calls.push(body);
          if (body.action === "claim") {
            claims += 1;
            if (claims === 1) {
              return jsonResponse({
                job: {
                  id: 94,
                  platform: "x",
                  lease: "lease-94",
                  auto_submit: true,
                  payload: {
                    mode: "reply_chain",
                    parent_url: `https://x.com/ymtuanlive/status/${rootPid}`,
                    parent_post_id: rootPid,
                    reply_mode: "chain",
                    reply_chain: segs,
                  },
                  reply_segments: segs,
                },
              });
            }
            return jsonResponse({ job: null });
          }
          if (body.action === "x_reply_intent") {
            return jsonResponse({ ok: true, action: "submit", intent_id: body.intent_id });
          }
          return jsonResponse({ ok: true });
        },
      });
      const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
      await lane.poll();

      const segRes = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(segRes.state, "unknown", "root/ancestor/other-user links must NEVER be accepted as published permalink");
      assert.strictEqual(segRes.published_url, null);
      assert.strictEqual(finish.state, "awaiting_reconciliation");
    }

    // Scenario F: delayed composer mount — reply trigger is retried inside the open_composer wait window and only needs one successful trigger click
    {
      const harness = makeXReplyHarness({ composerInitiallyMounted: false });
      const { calls } = await runSingleReplySegmentJob(harness, { jobId: 96 });
      const result = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert(harness.triggerClicks >= 1, "delayed composer must be opened by verified reply trigger click");
      assert.strictEqual(calls.filter((c) => c.action === "x_reply_intent").length, 1);
      assert.strictEqual(result.state, "published");
      assert.strictEqual(finish.state, "published");
    }

    // Scenario G: reply trigger hit miss — no blind click, no intent, structured open_composer diagnostics
    {
      const harness = makeXReplyHarness({ composerInitiallyMounted: false, forceHitMiss: true });
      const { calls } = await runSingleReplySegmentJob(harness, { jobId: 97, dateStepMs: 1200 });
      const result = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(calls.filter((c) => c.action === "x_reply_intent").length, 0, "composer-open hit miss must never reach submit intent");
      assert.strictEqual(harness.triggerClicks, 0, "hit-miss reply trigger must not be blind-clicked");
      assert.strictEqual(result.state, "failed");
      assert.strictEqual(result.receipt.phase, "open_composer");
      assert.strictEqual(result.receipt.open_composer.trigger_clicks, 0);
      assert(result.receipt.open_composer.trigger_attempts.length >= 1);
      assert.strictEqual(result.receipt.open_composer.trigger_attempts.at(-1).reason, "hit_miss");
      assert.strictEqual(result.receipt.diagnostics.visibility_state, "visible");
      assert.strictEqual(finish.state, "failed");
    }

    // Scenario H: submit target hit miss — intent remains unknown exactly once, click is not dispatched and never retried
    {
      const harness = makeXReplyHarness({ forceHitMiss: true });
      const { calls } = await runSingleReplySegmentJob(harness, { jobId: 98 });
      const result = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(calls.filter((c) => c.action === "x_reply_intent").length, 1, "pre-submit intent is still the point-of-no-return ledger");
      assert.strictEqual(harness.submitClicks.length, 0, "hit-miss submit target must not dispatch a blind click");
      assert.strictEqual(result.state, "unknown");
      assert.strictEqual(result.receipt.click_outcome, "not_dispatched");
      assert.strictEqual(result.receipt.submit_click.reason, "hit_miss");
      assert.strictEqual(result.receipt.submit_click.target.hit, false);
      assert.strictEqual(result.receipt.diagnostics.visibility_state, "visible");
      assert.strictEqual(finish.state, "awaiting_reconciliation");
    }

    // Scenario J: hidden document visibility — activation is unverified and no X interaction or intent occurs
    {
      const harness = makeXReplyHarness({ hiddenVisibility: true });
      const { calls } = await runSingleReplySegmentJob(harness, { jobId: 100 });
      const result = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(calls.filter((c) => c.action === "x_reply_intent").length, 0);
      assert.strictEqual(harness.triggerClicks, 0);
      assert.strictEqual(harness.submitClicks.length, 0);
      assert.strictEqual(result.state, "failed");
      assert.strictEqual(result.receipt.phase, "activate_publish_tab");
      assert.strictEqual(result.receipt.activation.visibility_state, "hidden");
      assert.strictEqual(finish.state, "failed");
    }

    // Scenario K: document becomes hidden after the pre-submit activation but before click dispatch — exactly zero clicks, unknown ledger preserved
    {
      const harness = makeXReplyHarness();
      harness.armHideOnIntent();
      const { calls } = await runSingleReplySegmentJob(harness, { jobId: 102 });
      const result = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(calls.filter((c) => c.action === "x_reply_intent").length, 1);
      assert.strictEqual(harness.submitClicks.length, 0, "hidden document must not receive a synthetic submit click");
      assert.strictEqual(result.state, "unknown");
      assert.strictEqual(result.receipt.click_outcome, "not_dispatched");
      assert.strictEqual(result.receipt.submit_click.reason, "document_not_visible");
      assert.strictEqual(result.receipt.submit_click.target.visibility_state, "hidden");
      assert.strictEqual(finish.state, "awaiting_reconciliation");
    }

    // Scenario I: generic X error toast after a verified click — classified as rejected evidence, still no duplicate submit
    {
      const harness = makeXReplyHarness({ errorToastAfterSubmit: true });
      const { calls } = await runSingleReplySegmentJob(harness, { jobId: 99 });
      const result = calls.find((c) => c.action === "x_reply_segment_result");
      const finish = calls.find((c) => c.action === "finish");
      assert.strictEqual(harness.submitClicks.length, 1, "error toast path must not retry the submit click");
      assert.strictEqual(result.state, "unknown");
      assert.strictEqual(result.receipt.click_outcome, "rejected_with_error_toast");
      assert.match(result.receipt.post_submit.first_error_toast, /wrong|try again/i);
      assert(result.receipt.diagnostics.error_toasts.length >= 1);
      assert.strictEqual(finish.state, "awaiting_reconciliation");
    }

  }

  // X own-post deletion lane: strict ownership probe, one durable intent before confirm, public oembed 404 receipt.
  {
    function makeXDeleteHarness({ authorHandle = "ymtuanlive", selfHandle = "ymtuanlive", useNavProfile = false } = {}) {
      const postId = "2137449044675056046";
      const permalink = `https://x.com/ymtuanlive/status/${postId}`;
      let deleted = false;
      let menuOpen = false;
      let confirmOpen = false;
      const rect = { x: 1, y: 1, width: 100, height: 30, left: 1, top: 1, right: 101, bottom: 31 };
      const el = (extra = {}) => ({
        getClientRects: () => [rect],
        getBoundingClientRect: () => rect,
        getAttribute: (k) => extra.attrs?.[k] || null,
        innerText: extra.innerText || "",
        textContent: extra.innerText || "",
        click: extra.click || (() => {}),
        querySelectorAll: extra.querySelectorAll || (() => []),
        querySelector: extra.querySelector || (() => null),
        ...extra,
      });
      const statusLink = el({ attrs: { href: `/ymtuanlive/status/${postId}` } });
      const authorLink = el({ attrs: { href: `/${authorHandle}` } });
      const caret = el({
        attrs: { "data-testid": "caret", "aria-label": "More" },
        click: () => { menuOpen = true; },
      });
      const article = el({
        innerText: "orphan post",
        querySelectorAll: (sel) => {
          if (sel === 'a[href]' || sel.includes('a[href]')) return [statusLink, authorLink];
          if (sel.includes('caret') || sel.includes('button')) return [caret];
          return [];
        },
      });
      const main = el({
        querySelectorAll: (sel) => {
          if (sel === 'article[data-testid="tweet"],article') return deleted ? [] : [article];
          return [];
        },
      });
      const profileLink = el({ attrs: { href: `/${selfHandle}` } });
      const profileNavLink = el({ attrs: { href: `/${selfHandle}`, "aria-label": "Profile" }, innerText: "Profile" });
      const deleteItem = el({
        innerText: "Delete",
        attrs: { "aria-label": "Delete" },
        click: () => { confirmOpen = true; menuOpen = false; },
      });
      const confirmBtn = el({
        innerText: "Delete",
        attrs: { "data-testid": "confirmationSheetConfirm", "aria-label": "Delete" },
        click: () => { deleted = true; confirmOpen = false; },
      });
      const document = {
        body: el({ innerText: "normal x page" }),
        querySelector: (sel) => {
          if (sel === '[data-testid="AppTabBar_Profile_Link"]') return useNavProfile ? null : profileLink;
          return null;
        },
        querySelectorAll: (sel) => {
          if (sel === '[data-testid="primaryColumn"]') return [main];
          if (sel.includes('nav a[href]') || sel.includes('[role="navigation"]')) return useNavProfile ? [profileNavLink] : [];
          if (sel.includes('[role="menu"]') || sel.includes('Dropdown')) return menuOpen ? [deleteItem] : [];
          if (sel.includes('confirmationSheetConfirm') || sel.includes('alertdialog') || sel.includes('[role="dialog"]')) return confirmOpen ? [confirmBtn] : [];
          return [];
        },
      };
      const location = { href: permalink, origin: "https://x.com" };
      function buildPage() { return { document, location, URL, Set }; }
      const chrome = fakeChrome((c) => {
        c.debugger.sendCommand = async (_target, method, params) => {
          if (method === "Runtime.evaluate") {
            const val = vm.runInNewContext(params.expression, buildPage());
            return params.returnByValue ? { result: { value: val } } : { result: { objectId: "obj" } };
          }
          return {};
        };
      });
      return { chrome, postId, permalink, isDeleted: () => deleted };
    }

    async function runDeleteScenario({ authorHandle = "ymtuanlive", selfHandle = "ymtuanlive", precheckStatus = 200, useNavProfile = false } = {}) {
      const harness = makeXDeleteHarness({ authorHandle, selfHandle, useNavProfile });
      const calls = [];
      let claims = 0;
      const m = loadModule({
        chrome: harness.chrome,
        fastTimers: true,
        fetch: async (url, opts = {}) => {
          if (String(url).includes("publish.twitter.com/oembed")) {
            return { status: harness.isDeleted() ? 404 : precheckStatus };
          }
          const body = JSON.parse(opts.body);
          calls.push(body);
          if (body.action === "claim") {
            claims += 1;
            if (claims === 1) {
              return jsonResponse({
                job: {
                  id: 305,
                  platform: "x",
                  lease: "lease-305",
                  auto_submit: true,
                  payload: {
                    mode: "delete_posts",
                    cleanup_posts: {
                      operation: "cleanup_orphan_thread_segments",
                      targets: [{ target_index: 1, intent_id: "dvp-305-del-1", permalink: harness.permalink, post_id: harness.postId, thread_segment: 3 }],
                    },
                  },
                  delete_targets: [{ target_index: 1, intent_id: "dvp-305-del-1", permalink: harness.permalink, post_id: harness.postId, thread_segment: 3, state: "pending" }],
                },
              });
            }
            return jsonResponse({ job: null });
          }
          if (body.action === "x_delete_intent") return jsonResponse({ ok: true, action: "confirm_delete", intent_id: body.intent_id, post_id: harness.postId, permalink: harness.permalink });
          return jsonResponse({ ok: true });
        },
      });
      const lane = m.create({ engine: () => "chrome", pairingToken: async () => "token", reloading: () => false });
      await lane.poll();
      return { calls, harness };
    }

    const ok = await runDeleteScenario();
    const intent = ok.calls.find((c) => c.action === "x_delete_intent");
    const result = ok.calls.find((c) => c.action === "x_delete_target_result");
    const finish = ok.calls.find((c) => c.action === "finish");
    assert(intent, "deletion must persist intent before confirmation click");
    assert.strictEqual(intent.intent_id, "dvp-305-del-1");
    assert.strictEqual(result.state, "deleted");
    assert.strictEqual(result.public_readback.http_status, 404);
    assert.strictEqual(result.receipt.confirmation_clicked, true);
    assert.strictEqual(finish.state, "completed");

    const foreign = await runDeleteScenario({ authorHandle: "someone_else" });
    const foreignResult = foreign.calls.find((c) => c.action === "x_delete_target_result");
    assert(!foreign.calls.some((c) => c.action === "x_delete_intent"), "non-self target must never reach destructive intent");
    assert.strictEqual(foreignResult.state, "rejected");
    assert.match(foreignResult.error, /不一致/);

    const navOnly = await runDeleteScenario({ useNavProfile: true });
    const navOnlyResult = navOnly.calls.find((c) => c.action === "x_delete_target_result");
    const navOnlyFinish = navOnly.calls.find((c) => c.action === "finish");
    assert.strictEqual(navOnly.harness.isDeleted(), true);
    assert.strictEqual(navOnlyResult.receipt.ownership.self_handle, "ymtuanlive");
    assert.strictEqual(navOnlyResult.receipt.ownership.nav_candidate_count, 1);
    assert.strictEqual(navOnlyResult.receipt.ownership.labeled_profile_count, 1);
    assert.strictEqual(navOnlyFinish.state, "completed");

    const blocked = await runDeleteScenario({ precheckStatus: 500 });
    const blockedResult = blocked.calls.find((c) => c.action === "x_delete_target_result");
    const blockedFinish = blocked.calls.find((c) => c.action === "finish");
    assert(!blocked.calls.some((c) => c.action === "x_delete_intent"), "ambiguous public precheck must never reach destructive intent");
    assert.strictEqual(blocked.harness.isDeleted(), false);
    assert.strictEqual(blockedResult.state, "failed");
    assert.strictEqual(blockedResult.stop_kind, "platform_access");
    assert.match(blockedResult.error, /公开预检未确认目标可见/);
    assert.strictEqual(blockedFinish.state, "awaiting_manual");
  }
}

runBehaviorChecks()
  .then(() => console.log("PASS: checks/daily-video-publish-check.cjs"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
