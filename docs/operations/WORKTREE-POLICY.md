# Yangmao Worktree Policy

Status: active
Owner: CTO Astra
Applies to: `yangmao-ops`, `yangmao-web`, and Yangmao-specific implementation work

## Default

Reuse an existing registered worktree whenever it can support the task. Do not create a new worktree merely to give a task a new name, to avoid reading the current state, or because an idle historical branch exists.

Before creating one, inspect `orca worktree ps --since 30d`, `orca worktree list`, `git worktree list`, the relevant item, and the repository status. Orca's registry is not the complete Git inventory: target and deployment worktrees may still be registered only in Git. If an existing worktree is assigned to the same task or contains relevant uncommitted work, continue there or coordinate with its owner.

## Creation gate

A new worktree is allowed only when at least one of these conditions is documented in the task record:

1. The change would conflict with an active task's files or runtime and cannot be sequenced safely.
2. The task needs an isolated release or rollback candidate that must not touch the active source tree.
3. The current worktree is unavailable, and reusing it would risk losing unrelated user changes.

The creation note must state the repository, base revision, task owner, files or runtime that require isolation, expected lifetime, and the cleanup condition. The default limit is one primary worktree plus one active task worktree per Yangmao repository. More requires an explicit exception with an expiry or review date.

Use a descriptive name such as `<project>-<task>-<yyyymmdd>`. Do not create nested copies of the repository or parallel worktrees for the same task. Do not edit the same source file from two task worktrees without an explicit handoff.

## Completion and cleanup

When implementation and acceptance are complete, archive the evidence, confirm that deployment or merge has finished, and remove the task worktree in the same task. For `yangmao-ops`, the merge path itself is `pwsh -File scripts/pr-finish.ps1 -PrNumber <n>`; do not treat a bare `gh pr merge` as completion. The mandatory hygiene gate hard-fails a clean worktree whose branch PR is already MERGED, and hard-fails the repository when more than 8 worktrees are registered. A live Herdr terminal still marked `working` inside the worktree counts as active use; a terminal that is merely `done` or exited does not exempt the leftover, and the terminal running the check cannot lease its own worktree. An idle worktree with no agent, no open task, and no required rollback asset is a cleanup candidate. A target or deployment directory that contains acceptance evidence, rollback inputs, or dirty source is retained until it is classified and archived; age or a historical name alone is not a deletion reason.

Never use a forced removal on an uncommitted worktree without first preserving its branch, HEAD, status, staged and unstaged binary patches, and all non-ignored untracked files under `state/worktree-archives/<date>/`. Keep the branch unless its changes are proven merged and the owner explicitly asks for branch deletion.

Do not create NTFS junctions or symlinks inside a task worktree that point at shared dependency directories such as the primary checkout's `node_modules`. Recursive worktree deletion can otherwise traverse the link and empty the shared target. `scripts/pr-finish.ps1` fail-safes by unlinking reparse points before `git worktree remove`, but shared mutable dependency links remain prohibited; install dependencies locally or use the tool's supported cache.

Do not remove a repository's primary worktree, a bot home directory, or a worktree belonging to another project. A display name that looks historical does not make a primary worktree disposable; check `isMainWorktree`, the path, the agent/task owner, and `git status` first.

## Release boundary

Development, acceptance, packaging, merge, and production deployment remain separate decisions. A worktree created for an experiment is not a deployment source until the accepted revision and release inputs are recorded. Do not leave a second copy running a service or browser against the production database.

## Review checklist

Before creating a worktree:

- existing worktrees and live agents were inspected;
- the task cannot be safely sequenced in an existing tree;
- the isolation reason and cleanup condition were recorded.

Before removing one:

- no agent, terminal, service, or browser still uses it;
- its accepted outputs and rollback assets are elsewhere;
- dirty state has been archived or the tree is clean;
- the removal result and retained branch are recorded.
