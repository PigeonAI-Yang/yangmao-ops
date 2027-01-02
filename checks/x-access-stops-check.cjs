const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const ext = path.join(root, "browser-extension");
const helperPath = path.join(ext, "x-access-stops.js");
assert.ok(fs.existsSync(helperPath), "shared x-access-stops.js helper must exist");

const sandbox = {};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(helperPath, "utf8"), sandbox, {filename: helperPath});
const api = sandbox.YangmaoAccessStops;
assert.ok(api, "YangmaoAccessStops export missing");

const badge = {
  reason: "rate_limit",
  http_status: 429,
  endpoint: "/i/api/graphql/I7FbT7Bfw_If9nT5q6PUQQ/ViewerBadgeCounts",
  network: {request_type: "page_api"},
};
const core429 = {
  ...badge,
  endpoint: "/i/api/graphql/I7FbT7Bfw_If9nT5q6PUQQ/TweetDetail",
};
const login401 = {...badge, http_status: 401, reason: "login"};

assert.equal(api.isViewerBadgeCountsBypass429(badge), true, "exact badge page_api 429 must be classified as bypass");
for (const [name, event] of Object.entries({
  core_endpoint: core429,
  document_type: {...badge, network: {request_type: "document"}},
  forbidden_status: {...badge, http_status: 403},
  missing_network: {...badge, network: null},
  nested_endpoint: {...badge, endpoint: "/i/api/graphql/a/b/ViewerBadgeCounts"},
  prefixed_endpoint: {...badge, endpoint: "/x/i/api/graphql/abc/ViewerBadgeCounts"},
  encoded_endpoint: {...badge, endpoint: "/i/api/graphql/abc%2Fdef/ViewerBadgeCounts"},
})) {
  assert.equal(api.isViewerBadgeCountsBypass429(event), false, name);
}

assert.equal(api.firstActionableNarrowStop([badge]), null, "badge-only narrow evidence is not a stop");
assert.equal(api.firstActionableNarrowStop([badge, core429]), core429, "core API 429 remains actionable");
assert.equal(api.firstActionableNarrowStop([badge, login401]), login401, "401/403 remain actionable even on badge endpoint");
assert.equal(api.accessStopFromObservation({narrow: [badge]}, true), null, "daily postverify observation ignores badge-only narrow evidence");
assert.equal(api.accessStopFromObservation({narrow: [badge, core429]}, true), core429, "daily postverify observation still sees core narrow 429");
assert.equal(api.accessStopFromObservation({reason: "login", http_status: 401}, false)?.reason, "login", "full document stops always win");

const background = fs.readFileSync(path.join(ext, "background.js"), "utf8");
const metrics = fs.readFileSync(path.join(ext, "x-post-metrics-transport.js"), "utf8");
const articleShell = fs.readFileSync(path.join(ext, "article-shell.js"), "utf8");

assert.ok(background.includes('importScripts("x-access-stops.js");'), "background must import the shared helper");
assert.ok((background.match(/accessStopFromObservation\(stops\.get\(tab\.id\),\s*daily\)/g) || []).length >= 1,
  "postverify checked() must use shared access-stop filtering");
assert.ok((background.match(/accessStopFromObservation\(entry,\s*true\)/g) || []).length >= 1,
  "daily postverify finish must use shared access-stop filtering");
assert.ok(!/entry\?\.narrow\?\.find\(e=>\[401,403,429\]\.includes\(e\.http_status\)\)/.test(background),
  "postverify must not use unfiltered narrow 401/403/429 evidence");
assert.ok(background.includes("bypassed_network_events"), "postverify receipts must retain bypassed badge diagnostics separately");
assert.ok(metrics.includes("isViewerBadgeCountsBypass429"), "x-post-metrics guard must use the shared bypass classifier");
assert.ok(articleShell.includes("isViewerBadgeCountsBypass429"), "article shell must share the same classifier");

console.log("PASS x-access-stops-check");
