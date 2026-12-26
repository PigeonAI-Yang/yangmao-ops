#!/usr/bin/env node
/**
 * Guardrail Tamper & Ratchet Check (Cloud CI anti-bypass referee).
 *
 * Prevents an AI or rushed commit from silently weakening repository guardrails:
 *  1. Core guardrail scripts must exist and remain wired into ci.yml + package.json.
 *  2. Ratchet on workbench-next/ design-system governance:
 *     - PHASE2_LEGACY_BACKLOG in checks/ui-design-system-check.cjs may NEVER gain new entries.
 *     - governedFiles.length >= N floor may NEVER decrease.
 *  3. Any PR touching referee files (.github/workflows/, checks/, .githooks/,
 *     scripts/check-all.ps1, tsconfig.json, eslint.config.*) MUST declare an
 *     explicit `Guardrail-Change: <reason>` line in the PR description or commit
 *     message so referee changes are never smuggled in silently.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const failures = [];
let checks = 0;

function check(rule, cond, detail, fix) {
  checks++;
  if (!cond) failures.push({ rule, detail, fix });
}

function git(args, allowFail = false) {
  try {
    return execFileSync("git", args, {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    throw err;
  }
}

// 1. Required core guardrail files must exist
const CORE_FILES = [
  "checks/repo-guardrails.cjs",
  "checks/fe-be-contract-check.cjs",
  "checks/ui-design-system-check.cjs",
  "checks/ui-module-load-check.cjs",
  "checks/guardrail-tamper-check.cjs",
  ".github/workflows/ci.yml",
  ".github/CODEOWNERS",
];
for (const rel of CORE_FILES) {
  check(
    `core-file-exists:${rel}`,
    fs.existsSync(path.join(ROOT, rel)),
    `Core guardrail/referee file is missing: ${rel}`,
    `Restore ${rel}; core guardrails may not be deleted.`
  );
}

// 2. Verify ci.yml still runs every mandatory guardrail command
const ciPath = path.join(ROOT, ".github/workflows/ci.yml");
if (fs.existsSync(ciPath)) {
  const ciSrc = fs.readFileSync(ciPath, "utf8");
  const requiredCiCommands = [
    "npm run lint:repo",
    "npm run lint:contract",
    "npm run lint:ds",
    "npm run lint:ext",
    "node checks/ui-module-load-check.cjs",
    "node checks/guardrail-tamper-check.cjs",
  ];
  for (const cmd of requiredCiCommands) {
    check(
      `ci-wires:${cmd}`,
      ciSrc.includes(cmd),
      `.github/workflows/ci.yml no longer runs required guardrail: ${cmd}`,
      `Keep '${cmd}' enabled in .github/workflows/ci.yml.`
    );
  }
}

// 3. Verify package.json still exposes every mandatory script
const pkgPath = path.join(ROOT, "package.json");
if (fs.existsSync(pkgPath)) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const scripts = pkg.scripts || {};
  for (const key of ["lint:repo", "lint:contract", "lint:ds", "lint:ext", "typecheck", "build:next"]) {
    check(
      `pkg-script:${key}`,
      typeof scripts[key] === "string" && scripts[key].trim().length > 0,
      `package.json is missing required script '${key}'`,
      `Keep script '${key}' intact in package.json.`
    );
  }
}

// 4. Ratchet check against base branch (default origin/main)
function parseDsCheck(src) {
  const backlogMatch = src.match(/PHASE2_LEGACY_BACKLOG\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  const backlog = new Set();
  if (backlogMatch) {
    for (const m of backlogMatch[1].matchAll(/"([^"]+)"/g)) {
      backlog.add(m[1]);
    }
  }
  const floorMatch = src.match(/governedFiles\.length\s*>=\s*(\d+)/);
  const floor = floorMatch ? Number(floorMatch[1]) : 0;
  return { backlog, floor };
}

const baseRef = process.env.GUARDRAIL_BASE_REF || "origin/main";
const hasBase = git(["rev-parse", "--verify", baseRef], true) !== null;

if (hasBase) {
  const baseDsSrc = git(["show", `${baseRef}:checks/ui-design-system-check.cjs`], true);
  const headDsPath = path.join(ROOT, "checks/ui-design-system-check.cjs");
  if (baseDsSrc && fs.existsSync(headDsPath)) {
    const headDsSrc = fs.readFileSync(headDsPath, "utf8");
    const baseInfo = parseDsCheck(baseDsSrc);
    const headInfo = parseDsCheck(headDsSrc);

    const newlyExempted = [...headInfo.backlog].filter((f) => !baseInfo.backlog.has(f));
    check(
      "ratchet-no-new-legacy-exemptions",
      newlyExempted.length === 0,
      `ui-design-system-check.cjs added new file(s) back to PHASE2_LEGACY_BACKLOG: ${newlyExempted.join(", ")}`,
      "Never add new or migrated files into PHASE2_LEGACY_BACKLOG; fix the design-system violations instead."
    );
    check(
      "ratchet-governed-floor-nondecreasing",
      headInfo.floor >= baseInfo.floor,
      `ui-design-system-check.cjs lowered governedFiles floor from ${baseInfo.floor} to ${headInfo.floor}`,
      `Keep governedFiles.length >= ${baseInfo.floor} (ratchet may only move upward).`
    );
  }

  // 5. Referee file modification audit on PRs
  const REFEREE_PATTERNS = [
    /^\.github\/workflows\//,
    /^\.github\/CODEOWNERS$/,
    /^checks\//,
    /^\.githooks\//,
    /^scripts\/check-all\.ps1$/,
    /^eslint\.config\./,
    /^tsconfig\.json$/,
  ];
  const changedRaw = git(["diff", "--name-only", `${baseRef}...HEAD`], true) || "";
  const changedFiles = changedRaw.split(/\r?\n/).filter(Boolean);
  const touchedReferees = changedFiles.filter((f) => REFEREE_PATTERNS.some((re) => re.test(f)));

  if (touchedReferees.length > 0) {
    console.log("AUDIT: PR touches referee file(s):");
    for (const f of touchedReferees) console.log(`  - ${f}`);

    if (process.env.GITHUB_EVENT_NAME === "pull_request") {
      const prBody = process.env.PR_BODY || "";
      const commitMsgs = git(["log", "--format=%B", `${baseRef}..HEAD`], true) || "";
      const hasJustification =
        /(^|\r?\n)\s*Guardrail-Change:\s*\S+/i.test(prBody) ||
        /(^|\r?\n)\s*Guardrail-Change:\s*\S+/i.test(commitMsgs);
      check(
        "referee-change-explicitly-justified",
        hasJustification,
        `PR modifies referee file(s) [${touchedReferees.join(", ")}] without an explicit 'Guardrail-Change: <reason>' declaration`,
        "Add a 'Guardrail-Change: <why this guardrail change is necessary>' line to the PR description or commit message."
      );
    }
  }
}

if (failures.length > 0) {
  console.error(`FAIL guardrail-tamper-check: ${failures.length} violation(s):\n`);
  for (const f of failures) {
    console.error(`  [${f.rule}] ${f.detail}`);
    console.error(`    Fix: ${f.fix}\n`);
  }
  process.exit(1);
}

console.log(`PASS guardrail-tamper-check: ${checks} anti-tamper & ratchet checks passed (0 violations)`);
