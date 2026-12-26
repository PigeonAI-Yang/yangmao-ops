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

// 3. Load module in VM sandbox (matching Chrome Service Worker classic script) and verify helpers & 4 platform adapters
const vm = require("vm");
const sandbox = { globalThis: null, console, setTimeout, clearTimeout, URL, Date, Math, Object, Array, String, Number, Boolean, RegExp, Error, Promise, JSON, Set, Map };
sandbox.globalThis = sandbox;
vm.runInNewContext(fs.readFileSync(path.join(extDir, "daily-video-publish.js"), "utf8"), sandbox);
const mod = sandbox.YangmaoDailyVideoPublish;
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

console.log("PASS: checks/daily-video-publish-check.cjs");
