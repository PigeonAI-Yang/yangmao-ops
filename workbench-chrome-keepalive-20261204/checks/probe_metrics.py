import sqlite3, json
db = sqlite3.connect(r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3")
rows = db.execute("SELECT id, task, state, intent_at, receipt FROM browser_extension_jobs WHERE state='confirmed' ORDER BY id").fetchall()
print("confirmed jobs:", len(rows))
for r in rows:
    rec = json.loads(r[4]) if r[4] else {}
    print(r[0], "task", r[1], "permalink:", rec.get("permalink"), "published_at:", rec.get("published_at"))
# 看 social_overview 的 X 部分与 video_metrics 的模式(既有回采类)
print()
print("--- social_overview X refs ---")
import io
s = io.open(r"J:\PigeonYang\yangmao-ops\src\social_overview.rs", encoding="utf-8").read()
i = s.find("X_HOME")
print(s[i:i+700])
