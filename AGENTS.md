# yangmao-ops

Single source of truth for the Yangmaotuan workbench (`src/` Rust server, `ui/` + `workbench-next/` React UI, `browser-extension/` Chrome extension).

## Mandatory gate (run before any commit / PR)

```powershell
pwsh -File scripts/check-all.ps1
```

All rules below are enforced mechanically — do not duplicate them in prose:
- `checks/repo-guardrails.cjs`: blocks duplicate extension dirs, historical snapshots, stale `background-sw-r*.js`, scratch scripts in `checks/`, un-audited `chrome.tabs/windows.create`, blocking IO inside Rust `Immediate` write transactions, and un-ignored local-machine test paths.
- `npm run lint:ext`: ESLint runtime bug checks on `browser-extension/*.js`.
- `npm run typecheck` + `npm run build:next`: TypeScript check (`tsconfig.json`) and Vite build.
- `cargo clippy --locked --bin yangmao-ops`: denies `correctness`, `suspicious`, `await_holding_lock`, `await_holding_refcell_ref`, and `if_same_then_else` (see `[lints.clippy]` in `Cargo.toml`).
- `cargo test --locked --bin yangmao-ops` + 16 extension behavior suites.

## AI-facing workbench contract changes

Any pull request that changes AI-visible workbench behavior — API routes, payload shapes, role/action ordering, CLI flags or defaults, host/extension configuration, publishing or automation workflows — must update `skills/yangmao-workbench/SKILL.md` and the affected files under `skills/yangmao-workbench/references/` in the same PR. Do not merge a behavior change while the canonical AI manual still describes the old path.

## Human-judgment boundaries (cannot be linted)

- Reuse existing worktrees; archive before removing dirty ones (`docs/operations/WORKTREE-POLICY.md`).
- Keep development, remote merge, signed release, and production swap authorization separate (`docs/operations/2026-12-07-request-to-release.md`).
- Never leave temporary debug scripts or copy-pasted directory snapshots in the repository.
