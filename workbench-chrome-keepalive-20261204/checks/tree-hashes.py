import hashlib, os
trees = {
    "coverage": "target/cto-x-coverage-20261201/source/src",
    "067": "target/cto-article-media-on-067/source/src",
    "pacing": "target/follow-request-pacing-20261202/src",
    "worktree": "src",
}
targets = ["extension_jobs.rs","manual_x.rs","browser_work.rs","main.rs","task_admin.rs"]
print(f"{'file':24}", end="")
for t in trees: print(f"{t:>12}", end=" ")
print()
for f in targets:
    print(f"{f:24}", end="")
    for t, d in trees.items():
        p = os.path.join(d, f)
        if os.path.exists(p):
            print(f"{hashlib.sha256(open(p,'rb').read()).hexdigest()[:10]:>12}", end=" ")
        else:
            print(f"{'MISSING':>12}", end=" ")
    print()
