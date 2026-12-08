# -*- coding: utf-8 -*-
import sys

def fix(path):
    src=open(path,encoding="utf-8").read()
    decl_start=src.index("      // 默认展开：需要当前办理人动作的卡")
    decl_end=src.index("      const isOpen=openMap[t.id]??(cardAction||deepLinked);\n")+len("      const isOpen=openMap[t.id]??(cardAction||deepLinked);\n")
    decl=src[decl_start:decl_end]
    # sanity: declaration currently sits AFTER the article return (inside JSX) — confirm bug shape
    ret=src.index("      return <article key={t.id} data-task-id={t.id}>")
    assert decl_start>ret, "unexpected: decl already before return"
    src=src[:decl_start]+src[decl_end:]
    ret=src.index("      return <article key={t.id} data-task-id={t.id}>")
    src=src[:ret]+decl+src[ret:]
    open(path,"w",encoding="utf-8",newline="\n").write(src)
    # verify: decl now before return, and nothing but JSX inside article before first element child
    ret2=src.index("      return <article key={t.id} data-task-id={t.id}>")
    d2=src.index("      const isOpen=openMap[t.id]??(cardAction||deepLinked);")
    print(path.split("\\")[-1],"decl-before-return:",d2<ret2)
    return src

a=fix(r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx")
b=fix(r"J:\PigeonYang\yangmao-ops\target\collapse-only-rolework-20261201.tsx")
