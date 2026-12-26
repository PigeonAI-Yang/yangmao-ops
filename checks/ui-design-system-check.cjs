#!/usr/bin/env node
/**
 * Poteto-style UI Design System mechanical guardrail.
 *
 * Enforces single-source-of-truth tokens (workbench-next/tokens.css),
 * unified primitives (workbench-next/primitives.tsx), and zero-slop CSS
 * across all governed files AND automatically across every newly created
 * file in workbench-next/ so style fragmentation can never creep back.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const WB_DIR = path.join(ROOT, "workbench-next");

// Remaining low-level legacy plumbing/CSS files not yet token-rewritten.
// ALL 14 workbench view pages + primitives are now STRICTLY governed!
const PHASE2_LEGACY_BACKLOG = new Set([
  "cell-editors.tsx",
  "controls.tsx",
  "data-table.css",
  "data-table.tsx",
  "entry.tsx",
  "glyphs.ts",
  "icons.tsx",
  "install-contract.ts",
  "install-shared.tsx",
  "install-wizard.tsx",
  "plugin-manager.tsx",
  "plugins-install.css",
  "process-events.ts",
  "reference.css",
  "relationships.css",
  "social.css",
  "system-diagnostics.css",
  "trend.tsx",
  "update-center.css",
  "update-center.tsx",
  "update-client.ts",
  "workbench.css",
]);

const failures = [];
let checks = 0;

function check(rule, cond, detail, fix) {
  checks++;
  if (!cond) failures.push({ rule, detail, fix });
}

// 1. Verify tokens.css exists with both light & dark themes and is imported in entry.tsx
const tokensPath = path.join(WB_DIR, "tokens.css");
const entryPath = path.join(WB_DIR, "entry.tsx");
check(
  "tokens-file-exists",
  fs.existsSync(tokensPath),
  "workbench-next/tokens.css is missing",
  "Keep workbench-next/tokens.css as the single source of truth for all design tokens."
);
const definedTokens = new Set();
if (fs.existsSync(tokensPath)) {
  const tokensCss = fs.readFileSync(tokensPath, "utf8");
  for (const m of tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
    definedTokens.add(m[1]);
  }
  check(
    "tokens-light-root",
    /:root\s*\{/.test(tokensCss) && tokensCss.includes("--ds-bg-surface:"),
    "workbench-next/tokens.css must define light :root --ds-* tokens",
    "Define :root semantic tokens in workbench-next/tokens.css."
  );
  check(
    "tokens-dark-theme",
    tokensCss.includes('html[data-theme="dark"]') && tokensCss.includes("--ds-ink:"),
    "workbench-next/tokens.css must define html[data-theme=\"dark\"] --ds-* tokens",
    "Define dark theme overrides in workbench-next/tokens.css."
  );
}
if (fs.existsSync(entryPath)) {
  const entrySrc = fs.readFileSync(entryPath, "utf8");
  check(
    "entry-imports-tokens",
    entrySrc.includes('import "./tokens.css"') && entrySrc.includes('import "./primitives.css"'),
    "workbench-next/entry.tsx must import ./tokens.css and ./primitives.css",
    "Import ./tokens.css and ./primitives.css in workbench-next/entry.tsx."
  );
}

// 2. Scan every governed file (Phase 1 migrated + all new files) in workbench-next/
const RAW_COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/;
const ROGUE_BTN_RE = /\bclassName="[^"]*\b(vr-btn|ta-backbtn|back-button|pl-danger|seg-btn)\b/;
const INLINE_STYLE_RE = /\bstyle=\{\{/;
const SIDE_STRIPE_RE = /border-(?:left|right)\s*:\s*(?:[2-9]|\d{2,})px\b/i;
const GRADIENT_TEXT_RE = /background-clip\s*:\s*text/i;
const OVER_ROUND_RE = /border-radius\s*:\s*(?:2[4-9]|[3-9]\d)\s*px\b/i;
const ARBITRARY_Z_RE = /z-index\s*:\s*(?:[1-9]\d{2,})\b/i;
const IMPORTANT_RE = /!important\b/i;
const VAR_REF_RE = /var\(\s*(--[a-z0-9-]+)\s*(?:,|\))/gi;

const governedFiles = [];
for (const entry of fs.readdirSync(WB_DIR, { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const name = entry.name;
  if (!/\.(css|tsx|ts)$/.test(name)) continue;
  if (name === "tokens.css") continue;
  if (PHASE2_LEGACY_BACKLOG.has(name)) continue;
  governedFiles.push(name);
}

check(
  "governed-files-nonempty",
  governedFiles.length >= 24,
  `Expected at least 24 governed UI files in workbench-next/, found ${governedFiles.length}`,
  "Ensure all Phase 1 & Phase 2 workbench pages and primitives are governed by ui-design-system-check.cjs."
);

for (const name of governedFiles) {
  const full = path.join(WB_DIR, name);
  const src = fs.readFileSync(full, "utf8");
  const localTokens = new Set(definedTokens);
  if (name.endsWith(".css")) {
    for (const m of src.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
      localTokens.add(m[1]);
    }
  }
  const lines = src.split(/\r?\n/);

  lines.forEach((rawLine, idx) => {
    const line = rawLine.replace(/\/\*.*?\*\//g, "");
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
    const loc = `workbench-next/${name}:${idx + 1}`;

    if (name.endsWith(".css")) {
      check(
        `no-raw-color:${loc}`,
        !RAW_COLOR_RE.test(line),
        `${loc} uses a raw color outside tokens.css: ${trimmed}`,
        "Use semantic var(--ds-*) tokens from workbench-next/tokens.css."
      );
      check(
        `no-side-stripe:${loc}`,
        !SIDE_STRIPE_RE.test(line),
        `${loc} uses a decorative side-stripe border: ${trimmed}`,
        "Avoid colored border-left/right > 1px accent stripes; use full subtle border or Badge."
      );
      check(
        `no-gradient-text:${loc}`,
        !GRADIENT_TEXT_RE.test(line),
        `${loc} uses decorative gradient text: ${trimmed}`,
        "Use solid semantic text color var(--ds-ink)."
      );
      check(
        `no-over-round:${loc}`,
        !OVER_ROUND_RE.test(line),
        `${loc} uses excessive border-radius (>=24px): ${trimmed}`,
        "Use var(--ds-radius-sm|md|lg|pill) from tokens.css."
      );
      check(
        `no-arbitrary-z:${loc}`,
        !ARBITRARY_Z_RE.test(line),
        `${loc} uses arbitrary z-index (>=100): ${trimmed}`,
        "Use semantic var(--ds-z-*) from tokens.css."
      );
      check(
        `no-important:${loc}`,
        !IMPORTANT_RE.test(line),
        `${loc} uses !important override: ${trimmed}`,
        "Fix selector specificity cleanly instead of using !important."
      );
      for (const m of line.matchAll(VAR_REF_RE)) {
        const token = m[1];
        check(
          `defined-css-token:${loc}:${token}`,
          localTokens.has(token),
          `${loc} references undefined CSS token ${token}: ${trimmed}`,
          "Use an existing --ds-* token defined in workbench-next/tokens.css."
        );
      }
    } else {
      check(
        `no-inline-style:${loc}`,
        !INLINE_STYLE_RE.test(line),
        `${loc} uses inline style={{...}}: ${trimmed}`,
        "Use unified primitives (workbench-next/primitives.tsx) or token-backed classes in primitives.css."
      );
      check(
        `no-rogue-button:${loc}`,
        !ROGUE_BTN_RE.test(line),
        `${loc} uses a legacy/rogue button class: ${trimmed}`,
        "Use <Button>, <LinkAction>, or <Segmented> from workbench-next/primitives.tsx."
      );
      if (RAW_COLOR_RE.test(line) && !trimmed.includes("http")) {
        check(
          `no-raw-color-tsx:${loc}`,
          false,
          `${loc} embeds a raw color in TSX: ${trimmed}`,
          "Move color semantics into workbench-next/tokens.css and reference via class/primitive."
        );
      }
    }
  });
}

if (failures.length > 0) {
  console.error(
    `FAIL ui-design-system-check: ${failures.length} design-system violation(s) across ${governedFiles.length} governed files:\n`
  );
  for (const f of failures.slice(0, 30)) {
    console.error(`  [${f.rule}] ${f.detail}`);
    console.error(`    Fix: ${f.fix}\n`);
  }
  if (failures.length > 30) {
    console.error(`  ...and ${failures.length - 30} more violation(s).`);
  }
  process.exit(1);
}

console.log(
  `PASS ui-design-system-check: ${governedFiles.length} governed UI files (${governedFiles.join(", ")}) passed (${checks} checks, 0 violations)`
);
