import sqlite3, os
src = sqlite3.connect("file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro", uri=True)
dst_path = "J:/PigeonYang/yangmao-ops/target/writeoff-20261202/state/ops.sqlite3"
for suffix in ("", "-wal", "-shm"):
    if os.path.exists(dst_path+suffix): os.remove(dst_path+suffix)
dst = sqlite3.connect(dst_path)
src.backup(dst)
dst.close(); src.close()
print("fresh copy ready")
