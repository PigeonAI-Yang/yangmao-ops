import difflib
arch=open(r"J:\PigeonYang\yangmao-ops\target\legacy-diff-ui-20261201\ui\role-work.tsx",encoding="utf-8").read()
union=open(r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx",encoding="utf-8").read()
marker="/* 长文本二级折叠"
a_end=arch.index(marker) if marker in arch else len(arch)
b_end=union.index(marker)
a_head=arch[:a_end]; b_head=union[:b_end]
print("heads identical:",a_head==b_head)
if a_head!=b_head:
    la=a_head.splitlines(); lb=b_head.splitlines()
    diff=list(difflib.unified_diff(la,lb,lineterm="",n=1))
    print("head diff lines:",len(diff))
    print("\n".join(diff[:80]))
print("arch len",len(arch),"union len",len(union))
