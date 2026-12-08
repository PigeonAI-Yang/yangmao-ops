import sys
path = "target/writeoff-20261202/src/extension_jobs.rs"
src = open(path, encoding="utf8").read()
print("current len:", len(src), "has writeoff:", "writeoff" in src)
