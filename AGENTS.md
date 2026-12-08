# Yangmao operations repository rules

Read [the worktree policy](docs/operations/WORKTREE-POLICY.md) before starting implementation work. Existing worktrees are reused by default; a new one needs a documented isolation reason and cleanup condition. Do not force-remove dirty worktrees without an archive, and keep production release authorization separate from development and acceptance.

For workbench feature requests and desktop releases, follow the [request-to-release workflow](docs/operations/2026-12-07-request-to-release.md). Resume from the existing request item: check its owner, acceptance criteria, authorized actions, latest verified result, and next action before repeating work. Keep implementation, remote merge, release, and installation verification distinct. Report an update as available only after reading back the signed release from the client's configured update source. If delivery stops, record the failed step, who owns recovery, and what resumes it.
