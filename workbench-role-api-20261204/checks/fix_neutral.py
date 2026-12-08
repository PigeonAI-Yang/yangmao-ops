p=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx"
src=open(p,encoding="utf-8").read()
old="<>\u00b7 \u6587\u672c\u9010\u5b57\u76f8\u540c\uff0c\u5dee\u5f02\u4ec5\u5728\u6807\u8bb0\u660e\u7ec6</>"
new="<>\u00b7 \u6587\u672c\u9010\u5b57\u76f8\u540c</>"
assert src.count(old)==1, src.count(old)
src=src.replace(old,new,1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("fixed narrow tree")
p2=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-ui-20261201\ui\role-work.tsx"
src2=open(p2,encoding="utf-8").read()
assert src2.count(old)==1, src2.count(old)
src2=src2.replace(old,new,1)
open(p2,"w",encoding="utf-8",newline="\n").write(src2)
print("fixed legacy archival copy in sync")
