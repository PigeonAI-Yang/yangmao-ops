# -*- coding: utf-8 -*-
# verify the RoleWork sections of collapse-only and union are byte-identical
a=open(r"J:\PigeonYang\yangmao-ops\target\collapse-only-rolework-20261201.tsx",encoding="utf-8").read()
b=open(r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx",encoding="utf-8").read()
ia=a.index("/* 长文本二级折叠")
ib=b.index("/* 长文本二级折叠")
print("RoleWork-sections-identical:", a[ia:]==b[ib:])
# and check no CTO-increment strings in collapse-only
print("no rebook in collapse-only:", "重新只读续核" not in a)
print("no link_normalized in collapse-only:", "link_normalized" not in a)
print("union has rebook:", "重新只读续核" in b, "| union has link_normalized:", "link_normalized" in b)
