// Static boot-contract regression for the unpacked MV3 service worker.
// Chrome only lazy-wakes extension events that were registered synchronously in
// the worker's top-level evaluation. Browser restart must therefore have an
// explicit runtime.onStartup listener; alarms must also opt into cross-session
// persistence explicitly so the 30-second heartbeat lane survives restarts.
const fs = require("fs");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "background.js"), "utf8").replace(/\r\n/g, "\n");
const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond, detail: detail || "" });
}

const startup = src.match(/chrome\.runtime\.onStartup\.addListener\(\(\)=>\{(?<body>[\s\S]*?)\n\}\);/);
check("onStartup listener is registered at top level", !!startup);
check("onStartup resumes queued work immediately", !!startup && /void pollDue\(\);/.test(startup.groups.body),
  startup ? startup.groups.body.replace(/\s+/g, " ").slice(0, 180) : "listener missing");
check("due-poll alarm explicitly persists across browser sessions",
  /chrome\.alarms\.create\(POLL,\{periodInMinutes:0\.5,persistAcrossSessions:true\}\)/.test(src));
check("closeout alarm explicitly persists across browser sessions",
  /chrome\.alarms\.create\(CLOSEOUT_ALARM,\{periodInMinutes:cfg\.interval_minutes,persistAcrossSessions:true\}\)/.test(src));
check("boot telemetry still runs during top-level worker evaluation",
  /chrome\.alarms\.create\(POLL,\{periodInMinutes:0\.5,persistAcrossSessions:true\}\);[\s\S]{0,500}?void reportBootTelemetryAndReleaseListLane\(\);/.test(src));
check("x-list orphan release poll waits for durable boot telemetry",
  /async function reportBootTelemetryAndReleaseListLane\(\)\{\s*(?:\/\/[^\n]*\n\s*)*await reportTelemetry\(\);\s*await listTransport\.poll\(\)\.catch\(\(\)=>\{\}\);/.test(src));

const failed = results.filter(r => !r.pass);
for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"} ${r.name}${r.detail ? " — " + r.detail : ""}`);
if (failed.length) {
  console.error(`extension-boot-contract-check: ${failed.length}/${results.length} failed`);
  process.exit(1);
}
console.log(`extension-boot-contract-check: ${results.length}/${results.length} passed`);
