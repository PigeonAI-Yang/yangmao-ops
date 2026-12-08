import io
live = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension\background.js", encoding="utf-8").read()
tabs = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js", encoding="utf-8").read()
def extract(src, start_marker):
    i = src.index(start_marker)
    j = len(src)
    for m in ["\nasync function", "\nconst "]:
        k = src.find(m, i + len(start_marker))
        if k != -1:
            j = min(j, k + 1)
    return src[i:j]
li = extract(live, "async function inspect(phase, expected)")
ti = extract(tabs, "async function inspect(phase, expected)")
print("live inspect len:", len(li), "tabs inspect len:", len(ti))
# live 与「未打回读补丁的 0.3.29」是否一致?把候选里的新增部分剥掉再比
# 简化:直接报告 live inspect 与 tabs inspect 的差异行数
import difflib
diff = list(difflib.unified_diff(li.splitlines(), ti.splitlines(), lineterm="", n=0))
print("diff line count:", len(diff))
# live inspect 自身是否含我的新函数(若 CTO 已合并过)?
print("live has semanticBodyParts:", "semanticBodyParts" in live)
print("live has scanMarks:", "scanMarks" in live)
print("live has tabLedger:", "tabLedger" in live)
print("live first 40 diff lines:")
print("\n".join(diff[:40]))
