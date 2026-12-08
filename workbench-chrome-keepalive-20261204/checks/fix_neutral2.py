for p in [r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx",
          r"J:\PigeonYang\yangmao-ops\target\legacy-diff-ui-20261201\ui\role-work.tsx"]:
    src=open(p,encoding="utf-8").read()
    old="文本逐字相同，差异仅在标记明细"
    new="文本逐字相同"
    assert src.count(old)==1, (p,src.count(old))
    src=src.replace(old,new,1)
    open(p,"w",encoding="utf-8",newline="\n").write(src)
    print("fixed",p.split("\\")[-3])
# confirm both files identical
a=open(r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx",encoding="utf-8").read()
b=open(r"J:\PigeonYang\yangmao-ops\target\legacy-diff-ui-20261201\ui\role-work.tsx",encoding="utf-8").read()
print("two copies identical:",a==b)
