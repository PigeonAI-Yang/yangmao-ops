#!/usr/bin/env node
/**
 * Poteto-style mechanical Backend <-> Frontend contract guardrail.
 *
 * Ensures configurable Rust structs, content gates, workflow alignment, and
 * role labels cannot silently drift out of sync with the React frontend.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const failures = [];
let checks = 0;

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function fail(rule, detail, fixHint) {
  failures.push({ rule, detail, fixHint });
}

function assertOk(rule, cond, detail, fixHint) {
  checks++;
  if (!cond) fail(rule, detail, fixHint);
}

/**
 * Extract field names from a Rust struct definition `struct <Name> { ... }`.
 */
function extractRustStructFields(rustSource, structName) {
  const re = new RegExp(`struct\\s+${structName}\\s*\\{([\\s\\S]*?)\\n\\}`, "m");
  const match = rustSource.match(re);
  if (!match) {
    throw new Error(`Could not locate Rust struct ${structName}`);
  }
  const body = match[1];
  const fields = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("//") || line.startsWith("#[")) continue;
    const m = line.match(/^(?:pub(?:\([^)]*\))?\s+)?([a-z][a-z0-9_]*)\s*:/);
    if (m) fields.push(m[1]);
  }
  return fields;
}

/**
 * Extract string literal keys from `match key.as_str()` inside set_browser_watchdog.
 */
function extractWatchdogPatchKeys(rustSource) {
  const start = rustSource.indexOf("fn set_browser_watchdog");
  if (start < 0) throw new Error("Could not locate set_browser_watchdog in src/workbench_host.rs");
  const slice = rustSource.slice(start, start + 3500);
  const matchIdx = slice.indexOf("match key.as_str()");
  if (matchIdx < 0) throw new Error("Could not locate match key.as_str() in set_browser_watchdog");
  const block = slice.slice(matchIdx, slice.indexOf("_ => false", matchIdx));
  const keys = [];
  for (const m of block.matchAll(/"([a-z][a-z0-9_]*)"/g)) {
    keys.push(m[1]);
  }
  return [...new Set(keys)];
}

// 1. Exhaustive Rust struct <-> Frontend parameter form parity
const structParitySpecs = [
  {
    rustFile: "src/task_parameters.rs",
    structName: "Follow",
    skip: ["action_pacing"],
    feFile: "workbench-next/follow-parameters.tsx",
  },
  {
    rustFile: "src/task_parameters.rs",
    structName: "FollowPacing",
    skip: [],
    feFile: "workbench-next/follow-parameters.tsx",
  },
  {
    rustFile: "src/task_parameters.rs",
    structName: "ForumW2",
    skip: [],
    feFile: "workbench-next/task-parameters-panel.tsx",
  },
  {
    rustFile: "src/short_post_budget.rs",
    structName: "Limits",
    skip: [],
    feFile: "ui/task-admin.tsx",
  },
  {
    rustFile: "src/writer_intake_gate.rs",
    structName: "Config",
    skip: [],
    feFile: "workbench-next/task-parameters-panel.tsx",
  },
  {
    rustFile: "src/intake_closeout.rs",
    structName: "Config",
    skip: [],
    feFile: "workbench-next/task-parameters-panel.tsx",
  },
  {
    rustFile: "src/growth_policy.rs",
    structName: "GrowthPolicy",
    skip: [],
    feFile: "ui/growth-policy.tsx",
  },
  {
    rustFile: "src/growth_policy.rs",
    structName: "Frequency",
    skip: [],
    feFile: "ui/growth-policy.tsx",
  },
  {
    rustFile: "src/daily_video_publish.rs",
    structName: "BilibiliDefaults",
    skip: [],
    feFile: "workbench-next/publisher.tsx",
  },
  {
    rustFile: "src/daily_video_publish.rs",
    structName: "ChannelsDefaults",
    skip: [],
    feFile: "workbench-next/publisher.tsx",
  },
  {
    rustFile: "src/daily_video_publish.rs",
    structName: "YoutubeDefaults",
    skip: [],
    feFile: "workbench-next/publisher.tsx",
  },
];

for (const spec of structParitySpecs) {
  const rustSrc = read(spec.rustFile);
  const feSrc = read(spec.feFile);
  const fields = extractRustStructFields(rustSrc, spec.structName).filter(
    (f) => !spec.skip.includes(f)
  );
  assertOk(
    `parse-${spec.structName}`,
    fields.length > 0,
    `${spec.rustFile} struct ${spec.structName} yielded 0 fields`,
    "Check Rust struct syntax in fe-be-contract-check.cjs"
  );
  for (const field of fields) {
    assertOk(
      `param-parity:${spec.structName}.${field}`,
      feSrc.includes(field),
      `Backend parameter '${field}' (${spec.rustFile} :: struct ${spec.structName}) is missing from frontend ${spec.feFile}`,
      `Expose '${field}' in ${spec.feFile} so backend parameters never silently drift from the UI.`
    );
  }
}

// 2. Chrome watchdog settings parity
{
  const hostRs = read("src/workbench_host.rs");
  const settingsTsx = read("workbench-next/settings.tsx");
  const keys = extractWatchdogPatchKeys(hostRs);
  assertOk(
    "chrome-watchdog-endpoint",
    settingsTsx.includes("/api/workbench-host/chrome-watchdog"),
    "workbench-next/settings.tsx does not call /api/workbench-host/chrome-watchdog directly",
    "Keep ChromeWatchdogCard wired to GET/PUT /api/workbench-host/chrome-watchdog in workbench-next/settings.tsx."
  );
  for (const key of keys) {
    assertOk(
      `watchdog-parity:${key}`,
      settingsTsx.includes(key),
      `Chrome watchdog setting '${key}' (src/workbench_host.rs) is missing from workbench-next/settings.tsx`,
      `Add '${key}' to ChromeWatchdogCard in workbench-next/settings.tsx.`
    );
  }
}

// 3. Content gates parity (src/content_gates.rs <-> ui/main.tsx)
{
  const gatesRs = read("src/content_gates.rs");
  const mainTsx = read("ui/main.tsx");
  const maxMatch = gatesRs.match(/X_ARTICLE_TITLE_MAX_CHARS\s*:\s*usize\s*=\s*(\d+)/);
  assertOk(
    "content-gate-max-title-parse",
    Boolean(maxMatch),
    "Could not parse X_ARTICLE_TITLE_MAX_CHARS from src/content_gates.rs",
    "Keep X_ARTICLE_TITLE_MAX_CHARS constant in src/content_gates.rs."
  );
  if (maxMatch) {
    const limit = maxMatch[1];
    assertOk(
      "content-gate-max-title-fe",
      mainTsx.includes(`X_ARTICLE_TITLE_MAX_CHARS=${limit}`),
      `ui/main.tsx must enforce X_ARTICLE_TITLE_MAX_CHARS=${limit} to match src/content_gates.rs`,
      `Sync X_ARTICLE_TITLE_MAX_CHARS=${limit} in ui/main.tsx DraftEditor.`
    );
  }
  const tagsBlock = gatesRs.match(/FORBIDDEN_VERIFICATION_TAGS[\s\S]*?\[([\s\S]*?)\];/);
  assertOk(
    "content-gate-tags-parse",
    Boolean(tagsBlock),
    "Could not parse FORBIDDEN_VERIFICATION_TAGS from src/content_gates.rs",
    "Keep FORBIDDEN_VERIFICATION_TAGS array in src/content_gates.rs."
  );
  if (tagsBlock) {
    const tags = [...tagsBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    for (const tag of tags) {
      assertOk(
        `content-gate-tag:${tag}`,
        mainTsx.includes(`"${tag}"`),
        `Forbidden verification tag '${tag}' in src/content_gates.rs is missing from ui/main.tsx pre-submit guard`,
        `Add "${tag}" to FORBIDDEN_VERIFICATION_TAGS in ui/main.tsx.`
      );
    }
  }
}

// 4. Anti-regression invariants for fixed workflow & parameter bugs
{
  const taskAdminTsx = read("ui/task-admin.tsx");
  assertOk(
    "no-limits-scalar-fallback",
    !taskAdminTsx.includes("latest?.rolling_24h_limit ?? data.limits?.rolling_24h_limit"),
    "ui/task-admin.tsx fell back to data.limits range tuple as a scalar number",
    "Use data.defaults for scalar fallback and data.limits strictly as [min, max] ranges."
  );

  const mainTsx = read("ui/main.tsx");
  assertOk(
    "short-direct-authorize",
    !mainTsx.includes('canAuthorize=showDelivery&&!info.media_gap&&!!deliveryActor&&receipt?.state==="prepared"'),
    "ui/main.tsx still blocks X short-post authorize on manual prepared receipt (conflicts with PR #159/#163 auto-prepare)",
    "Keep canAuthorize enabled when receipt is null so authorize_schedule auto-prepares atomically."
  );

  const roleWorkTsx = read("ui/role-work.tsx");
  assertOk(
    "no-stale-six-step-copy",
    !roleWorkTsx.includes("正式六步交接中，等待岗位领取；不自动放行"),
    "ui/role-work.tsx contains obsolete manual six-step handoff copy (conflicts with PR #159/#163)",
    "Keep WritingHandoffView aligned with post-signoff auto-handoff."
  );
}

// 5. Retired 12-role label anti-rebound check
{
  const retiredLabels = ["权益岗（Swe2-执行-中转站收录）", "工具栏目编辑"];
  const scanDirs = ["src", "ui", "workbench-next"];
  const offenders = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(rs|ts|tsx)$/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        for (const label of retiredLabels) {
          if (text.includes(label)) {
            offenders.push(`${path.relative(ROOT, full)} contains '${label}'`);
          }
        }
      }
    }
  }
  for (const d of scanDirs) walk(path.join(ROOT, d));
  assertOk(
    "no-retired-role-labels",
    offenders.length === 0,
    `Retired 12-role labels leaked back: ${offenders.join("; ")}`,
    "Use slimmed 6-role owner labels (e.g. '采集', '写手', '发布岗', '统筹')."
  );
}


// 6. Workbench AI skill anti-regression contract
{
  const skillRoot = path.join(ROOT, "skills", "yangmao-workbench");
  const skillMain = path.join(skillRoot, "SKILL.md");
  assertOk(
    "workbench-skill-main-exists",
    fs.existsSync(skillMain),
    "skills/yangmao-workbench/SKILL.md is missing",
    "Keep the canonical workbench AI skill at skills/yangmao-workbench/SKILL.md."
  );
  const requiredReferences = [
    "references/onboarding-and-webhooks.md",
    "references/api-contracts.md",
    "references/publishing-and-video.md",
  ];
  for (const rel of requiredReferences) {
    assertOk(
      `workbench-skill-reference:${rel}`,
      fs.existsSync(path.join(skillRoot, rel)),
      `Missing workbench skill reference ${rel}`,
      "Keep detailed contracts in the canonical references/ files linked from SKILL.md."
    );
  }

  const skillFiles = [];
  if (fs.existsSync(skillRoot)) {
    (function walkSkill(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkSkill(full);
        else if (/\.md$/i.test(entry.name)) skillFiles.push(full);
      }
    })(skillRoot);
  }
  const combined = skillFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const forbiddenSkillCopy = [
    "2026-12-01",
    "2026-12-03",
    "2026-12-04",
    "2026-12-07",
    "报 CEO 派程序员补后端",
    "派程序员补后端",
    "正式六步交接",
  ];
  for (const text of forbiddenSkillCopy) {
    assertOk(
      `workbench-skill-no-stale-copy:${text}`,
      !combined.includes(text),
      `skills/yangmao-workbench still contains retired/historical copy '${text}'`,
      "Keep the skill as a current canonical operations manual; remove incident diary and retired routing copy."
    );
  }

  const requiredSkillCopy = [
    ["/api/role-work/open", /\/api\/role-work\/open/],
    ["/api/writing-handoff/notification-config", /\/api\/writing-handoff\/notification-config/],
    ["subject-from=body.recipient", /subject-from=body\.recipient/],
    ['mode:"external"', /mode\s*:\s*"external"/],
    ["submit_for_review", /submit_for_review/],
    ["record_proof", /record_proof/],
    ["sign_off", /sign_off/],
    ["authorize_schedule", /authorize_schedule/],
    ["browser_extension_jobs", /browser_extension_jobs/],
    ["final-text-to-note.mjs", /final-text-to-note\.mjs/],
    ["publish-article.mjs", /publish-article\.mjs/],
    ["/api/publisher/", /\/api\/publisher\//],
    ["daily_run.py", /daily_run\.py/],
    ["scripts/report-issue.ps1", /scripts\/report-issue\.ps1/],
  ];
  for (const [label, re] of requiredSkillCopy) {
    assertOk(
      `workbench-skill-current-entry:${label}`,
      re.test(combined),
      `skills/yangmao-workbench is missing current canonical entry '${label}'`,
      "Document the current workbench API/CLI path in SKILL.md or the appropriate references file."
    );
  }

  const agents = fs.existsSync(path.join(ROOT, "AGENTS.md"))
    ? fs.readFileSync(path.join(ROOT, "AGENTS.md"), "utf8")
    : "";
  assertOk(
    "agents-requires-workbench-skill-sync",
    agents.includes("skills/yangmao-workbench") && /same PR|同一 PR/i.test(agents),
    "AGENTS.md does not require same-PR updates to skills/yangmao-workbench for AI-facing contract changes",
    "Add the AI-facing workbench contract sync rule to AGENTS.md."
  );
  assertOk(
    "no-agents-backup-litter",
    !fs.existsSync(path.join(ROOT, "AGENTS.md.bak-before-diskrule")),
    "AGENTS.md.bak-before-diskrule is present as repository litter",
    "Remove the stale backup file; keep only AGENTS.md."
  );
}

if (failures.length > 0) {
  console.error(`FAIL fe-be-contract-check: ${failures.length} contract violation(s) (${checks} checks run):\n`);
  for (const f of failures) {
    console.error(`  [${f.rule}] ${f.detail}`);
    console.error(`    Fix: ${f.fixHint}\n`);
  }
  process.exit(1);
}

console.log(`PASS fe-be-contract-check: ${checks} backend<->frontend contract assertions passed (0 drift)`);
