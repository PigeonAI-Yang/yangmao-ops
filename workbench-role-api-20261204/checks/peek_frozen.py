import json,io
blocks=json.load(io.open(r"J:\PigeonYang\yangmao-ops\checks\frozen_blocks_3133.json",encoding="utf-8"))
print("total blocks:",len(blocks))
print("block keys sample:",sorted(blocks[0].keys()))
for i in (13,33,34,43,44):
    b=blocks[i-1]
    print("block %d kind=%s len=%d marks=%s text=%r" % (i,b.get("kind"),len(b.get("text","")),json.dumps(b.get("marks"),ensure_ascii=False),b.get("text","")[:70]))
