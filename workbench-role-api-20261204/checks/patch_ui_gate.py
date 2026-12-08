src = open(r"ui/role-work.tsx", encoding="utf-8").read()
old = "  const canPrepareCoverOnly=Boolean(\n    transport && wb.approval_current===true && chromeOnline && !wb.account_stop"
new = "  const canPrepareCoverOnly=Boolean(\n    transport && wb.approval_current===true && channelEnabled && chromeOnline && !wb.account_stop"
n = src.count(old)
assert n == 1, "anchor count %d" % n
src = src.replace(old, new)
open(r"ui/role-work.tsx", "w", encoding="utf-8", newline="\n").write(src)
print("channelEnabled gate added")
