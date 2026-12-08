# 冒烟后清理:删除冒烟窗口内产生的测试原件(保留冒烟开始前已存在的真实原件)
import glob, os, json
RAW = r"J:\PigeonYang\yangmao-web\docs\operations\sources\x\raw"
KEEP = {"2026-11-30-list-2082851520417255750-morning-003746-5b463d29.json",
        "2026-11-30-list-2082167563086151821-morning-015118-2647c167.json"}
removed = []
for p in glob.glob(RAW + r"\2026-11-30-list-*.json"):
    name = os.path.basename(p)
    if name in KEEP:
        continue
    # 只删内容确证为测试件的(posts 为空且 stop 为 empty_timeline),真实班件绝不误删
    try:
        with open(p, encoding="utf-8") as f:
            v = json.load(f)
        if not v.get("posts") and v.get("boundary", {}).get("stop_reason") in ("empty_timeline", "scroll_limit"):
            os.remove(p)
            removed.append(name)
    except Exception as e:
        print("skip", name, e)
print("removed test artifacts:", removed or "none")
