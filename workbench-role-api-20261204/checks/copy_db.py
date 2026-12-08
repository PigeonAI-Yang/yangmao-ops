import sqlite3
src = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
dst = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\scratch-verify.sqlite3")
src.backup(dst)
dst.close()
src.close()
print("copied")
