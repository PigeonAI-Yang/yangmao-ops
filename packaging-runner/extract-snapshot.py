"""Snapshot extraction for the build chain: replace {stage}/src with the tar contents
while preserving the cargo target/ cache directory across rebuilds.

Why not plain tar-overwrite: files deleted between snapshots would silently survive,
contaminating the build inputs (observed design gap 2026-12-14). Wiping src outright
would destroy the incremental cargo cache (30-60min full rebuild penalty), so target/
is moved aside, src is rebuilt, and the cache is restored.
"""
import shutil
import sys
import tarfile
from pathlib import Path

def main():
    stage = Path(sys.argv[1]).resolve()
    src = stage / "src"
    tarball = stage / "src.tar"
    if not tarball.is_file():
        print(f"src.tar missing: {tarball}", file=sys.stderr)
        return 2
    target_cache = stage / ".target-cache-preserve"
    if target_cache.exists():
        shutil.rmtree(str(target_cache), ignore_errors=True)
    had_cache = (src / "target").is_dir()
    if had_cache:
        shutil.move(str(src / "target"), str(target_cache))
    if src.exists():
        shutil.rmtree(str(src), ignore_errors=True)
    src.mkdir(parents=True, exist_ok=True)
    with tarfile.open(str(tarball)) as tar:
        tar.extractall(str(src), filter="data")
    if had_cache:
        if (src / "target").exists():
            shutil.rmtree(str(src / "target"), ignore_errors=True)
        shutil.move(str(target_cache), str(src / "target"))
    elif target_cache.exists():
        shutil.rmtree(str(target_cache), ignore_errors=True)
    print("extract-snapshot: clean tree restored, cargo cache preserved" if had_cache
          else "extract-snapshot: clean tree restored")
    return 0

if __name__ == "__main__":
    sys.exit(main())
