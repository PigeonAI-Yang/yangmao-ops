# -*- coding: utf-8 -*-
# structural verification of the fixed union file
src=open(r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx",encoding="utf-8").read()
ret=src.index("      return <article key={t.id} data-task-id={t.id}>")
decl=src.index("      const isOpen=openMap[t.id]??(cardAction||deepLinked);")
h3=src.index("      <h3>#{t.id} · {t.title}</h3>",ret)
tabs=src.index("      <div className=\"tabs\">",ret)
cond=src.index("      {isOpen&&<>",ret)
brief=src.index("      <p>{t.brief}</p>",ret)
small=src.index("      <small>{t.events.map(",ret)
close=src.index("      </>}",small)
endart=src.index("    </article>})}")
print("decl-before-return:",decl<ret)
print("order ret<h3<tabs<cond<brief<small<close<endart:",ret<h3<tabs<cond<brief<small<close<endart)
inside=src[ret:tabs]
print("no const inside article header zone:", "const " not in inside)
print("toggle in tabs:", "收起卡片" in src[tabs:cond])
import hashlib
print("tsx sha256:",hashlib.sha256(open(r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx","rb").read()).hexdigest().upper())
print("len:",len(src))
