#!/usr/bin/env node
"use strict";

/**
 * Poteto-style deterministic structural guardrails for yangmao-ops.
 * Locks down real failure modes we have hit in production — zero pedantic style noise.
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");

function trackedFiles() {
  const out = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" });
  return out.split(/\r?\n/).filter(Boolean);
}

const failures = [];
function fail(rule, detail) {
  failures.push(`[${rule}] ${detail}`);
}

const files = trackedFiles();

// Rule 1: No duplicate extension folders, historical repo snapshots, backup files, or stale background-sw-r*.js copies
const LEGACY_PREFIXES = [
  /^browser-extension-[^/]+\//,
  /^workbench-chrome-keepalive-/,
  /^workbench-role-api-/,
  /^source-snapshots\//,
  /^browser-extension\/background-sw-r\d+\.js$/,
  /^checks\/_tsc_base\//,
  /\.wip-preserve$/,
  /\.bak($|\.)/i,
  /\.before-/i,
  /(?:\.|-)previous$/i,
];
for (const f of files) {
  for (const re of LEGACY_PREFIXES) {
    if (re.test(f)) {
      fail("no-legacy-copies", `Forbidden legacy/duplicate artifact tracked in repo: ${f}`);
      break;
    }
  }
}

// Rule 2: No throwaway AI patch/probe scratch scripts in checks/
const SCRATCH_CHECKS = [
  /^checks\/_[^/]+\.(py|cjs|js|mjs)$/,
  /^checks\/(bg_edit|bg_view|bg_probe|bg_scan|bg_raw|bg_review|fix_|mk_|diff_|hash_|dbg[_-])/,
  /^checks\/[^/]+\.(diff|txt)$/,
];
for (const f of files) {
  for (const re of SCRATCH_CHECKS) {
    if (re.test(f)) {
      fail("no-scratch-checks", `Throwaway scratch script must not be committed in checks/: ${f}`);
      break;
    }
  }
}

// Rule 3: Manifest single source of truth — service_worker must be background.js and all declared scripts must exist
const manifestPath = path.join(ROOT, "browser-extension", "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (manifest?.background?.service_worker !== "background.js") {
  fail(
    "manifest-single-sw",
    `browser-extension/manifest.json service_worker must be "background.js" (got ${JSON.stringify(manifest?.background?.service_worker)})`
  );
}
for (const cs of manifest.content_scripts || []) {
  for (const js of cs.js || []) {
    const abs = path.join(ROOT, "browser-extension", js);
    if (!fs.existsSync(abs)) {
      fail("manifest-single-sw", `manifest.json references missing content script: browser-extension/${js}`);
    }
  }
}

// Rule 4: Audited allowlist for chrome.tabs.create / chrome.windows.create in browser-extension/
// Any new module opening tabs/windows must be explicitly audited for tab-ledger ownership & finally closeout.
const TAB_CREATE_ALLOWLIST = new Set([
  "browser-extension/article-shell.js",
  "browser-extension/article-transport.js",
  "browser-extension/background.js",
  "browser-extension/bilibili-chrome.js",
  "browser-extension/bilibili-transport.js",
  "browser-extension/daily-video-publish.js",
  "browser-extension/desktop-identity.js",
  "browser-extension/desktop-transport.js",
  "browser-extension/forum-reddit-transport.js",
  "browser-extension/growth-chrome.js",
  "browser-extension/relationship-follow.js",
  "browser-extension/relationship-following-scan.js",
  "browser-extension/screenshot-transport.js",
  "browser-extension/w1-render-transport.js",
  "browser-extension/wechat-mp.js",
  "browser-extension/x-list-transport.js",
  "browser-extension/x-post-metrics-transport.js",
  "browser-extension/x-read-transport.js",
  "browser-extension/x-thread-transport.js",
]);
for (const f of files) {
  if (!/^browser-extension\/[^/]+\.js$/.test(f)) continue;
  const text = fs.readFileSync(path.join(ROOT, f), "utf8");
  const stripped = text.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
  if (/\bchrome\.(tabs|windows)\.create\s*\(/.test(stripped)) {
    if (!TAB_CREATE_ALLOWLIST.has(f)) {
      fail(
        "extension-tab-create-registry",
        `${f} calls chrome.tabs/windows.create outside audited lane files; wire tab-ledger ownership + finally closeout and register it explicitly.`
      );
    }
  }
}

// Rule 5: Rust Immediate write transactions must not run sleep, subprocess spawn, or WinHTTP calls inline
// (Checks non-test code lines between TransactionBehavior::Immediate and the enclosing tx.commit / block end.)
const BLOCKING_IO_PATTERNS = [
  /\bstd::thread::sleep\s*\(/,
  /\btokio::time::sleep\s*\(/,
  /\bCommand::new\s*\(/,
  /\bWinHttp(Open|Connect|OpenRequest|SendRequest|ReceiveResponse)\s*\(/,
];
for (const f of files) {
  if (!/^src\/.+\.rs$/.test(f) || /_tests\.rs$/.test(f)) continue;
  const lines = fs.readFileSync(path.join(ROOT, f), "utf8").split(/\r?\n/);
  let inTestMod = false;
  let inImmediateTx = false;
  let txStartLine = 0;
  let linesSinceTx = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\/\/.*$/, "");
    if (/^\s*#\[cfg\(test\)\]/.test(line)) {
      inTestMod = true;
      inImmediateTx = false;
    }
    if (inTestMod) continue;
    if (/TransactionBehavior::Immediate/.test(line)) {
      inImmediateTx = true;
      txStartLine = i + 1;
      linesSinceTx = 0;
      continue;
    }
    if (inImmediateTx) {
      linesSinceTx++;
      for (const pat of BLOCKING_IO_PATTERNS) {
        if (pat.test(line)) {
          fail(
            "rust-no-blocking-io-in-immediate-tx",
            `${f}:${i + 1} invokes blocking IO/sleep inside Immediate write tx started at line ${txStartLine}: ${raw.trim()}`
          );
        }
      }
      if (/\.commit\s*\(\s*\)/.test(line) || linesSinceTx > 120) {
        inImmediateTx = false;
      }
    }
  }
}

// Rule 6: Rust non-ignored #[test] must not hardcode external machine paths (G:/ or ../yangmao-web/)
for (const f of files) {
  if (!/^src\/.+\.rs$/.test(f) || /_tests\.rs$/.test(f)) continue;
  const lines = fs.readFileSync(path.join(ROOT, f), "utf8").split(/\r?\n/);
  let sawTest = false;
  let sawIgnore = false;
  let inNonIgnoredTest = false;
  let braceDepth = 0;
  let testName = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*#\[test\]/.test(line)) {
      sawTest = true;
      sawIgnore = false;
      continue;
    }
    if (sawTest && /^\s*#\[ignore/.test(line)) {
      sawIgnore = true;
      continue;
    }
    if (sawTest && /^\s*(?:async\s+)?fn\s+([a-zA-Z0-9_]+)/.test(line)) {
      testName = line.match(/fn\s+([a-zA-Z0-9_]+)/)[1];
      inNonIgnoredTest = !sawIgnore;
      sawTest = false;
      braceDepth = (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
      continue;
    }
    if (inNonIgnoredTest) {
      braceDepth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
      if (/(?:Path::new|fs::read|read_to_string|\.join)\s*\([^)]*(?:G:\/|G:\\\\|\.\.\/yangmao-web\/)/.test(line)) {
        fail(
          "rust-no-unignored-external-paths",
          `${f}:${i + 1} (${testName}) reads external machine path without #[ignore]: ${line.trim()}`
        );
      }
      if (braceDepth <= 0) {
        inNonIgnoredTest = false;
      }
    }
  }
}

// Rule 7: No untracked runtime background-sw-r*.js litter in browser-extension/ working tree
// (Runtime SW filename-stamping must happen ONLY inside decoupled runtime dir via scripts/deploy-runtime.ps1)
const extDir = path.join(ROOT, "browser-extension");
if (fs.existsSync(extDir)) {
  for (const name of fs.readdirSync(extDir)) {
    if (/^background-sw-r\d+\.js$/.test(name)) {
      fail(
        "no-untracked-runtime-sw",
        `Working tree contains runtime SW stamp browser-extension/${name}. Deploy extension via scripts/deploy-runtime.ps1 into J:\\PigeonYang\\yangmao-ops-runtime\\browser-extension instead.`
      );
    }
  }
}

// Rule 8: report-issue.ps1 contains non-ASCII operator-facing text and must retain a UTF-8 BOM.
// Windows PowerShell 5.1 decodes BOM-less .ps1 files as ANSI, which can corrupt Chinese string
// literals into parse errors before the script can even start.
const reportIssuePath = path.join(ROOT, "scripts", "report-issue.ps1");
if (fs.existsSync(reportIssuePath)) {
  const reportIssueBytes = fs.readFileSync(reportIssuePath);
  const hasUtf8Bom =
    reportIssueBytes.length >= 3 &&
    reportIssueBytes[0] === 0xef &&
    reportIssueBytes[1] === 0xbb &&
    reportIssueBytes[2] === 0xbf;
  if (!hasUtf8Bom) {
    fail(
      "powershell-utf8-bom",
      "scripts/report-issue.ps1 must be UTF-8 with BOM so Windows PowerShell 5.1 parses its non-ASCII string literals correctly."
    );
  }
}

if (failures.length > 0) {
  console.error(`FAIL repo-guardrails (${failures.length} violation(s)):`);
  for (const msg of failures) console.error("  " + msg);
  process.exit(1);
}

console.log(
  `PASS repo-guardrails: 8 structural rules passed (${files.length} tracked files scanned, 0 violations)`
);
