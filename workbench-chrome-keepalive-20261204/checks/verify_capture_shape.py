import json, urllib.request, urllib.error

# 直接验证服务端 intake 的校验口径与真实文件相容：
# 用 11/30 第一列原件模拟 finish 的 capture 校验路径(不经过网络,直接调窗口检验逻辑)。
# 由于校验在 Rust 内,这里用 python 复现 inspect_x 的关键判定做交叉核对。
import json

d=json.load(open(r"J:\PigeonYang\yangmao-web\docs\operations\sources\x\raw\2026-11-30-list-2082851520417255750-morning-003746-5b463d29.json",encoding="utf-8"))
posts=d["posts"]
print("count field:", d["count"], "posts len:", len(posts), "match:", d["count"]==len(posts))
print("list_url:", d["list_url"])
print("final_url:", d["final_url"])
print("morning date/start/daily/end:", d["morning"]["date"], d["morning"]["start"][:19], d["morning"]["daily_start"][:19], d["morning"]["end"][:19])
print("boundary until:", d["boundary"]["until"][:19], "stop:", d["boundary"]["stop_reason"], "complete:", d["boundary"]["complete"], "gap:", d["boundary"]["timeline_gap"])
print("older_tail len:", len(d["boundary"]["older_tail"]), "distinct batches:", len({x["batch"] for x in d["boundary"]["older_tail"]}))
print("daily until:", d["daily_boundary"]["until"][:19], "complete:", d["daily_boundary"]["complete"], "through_batch:", d["daily_boundary"]["through_batch"])
# post 字段齐全性抽查
sample=posts[0]
print("sample keys:", sorted(sample.keys()))
bad=[p.get("status_id") for p in posts[:50] if not p.get("posted_at_raw") or not p.get("author") or not p.get("url")]
print("first50 missing core fields:", len(bad))
kinds={}
for p in posts:
    kinds[p.get("timeline_kind")]=kinds.get(p.get("timeline_kind"),0)+1
print("timeline_kind distribution:", kinds)
