p=r"J:\PigeonYang\yangmao-ops\target\collapse-only-rolework-20261201.tsx"
src=open(p,encoding="utf-8").read()
print("decl idx:",src.find("      // 默认展开"))
print("ret idx:",src.find("return <article"))
print("ret exact:",src.find("      return <article key={t.id} data-task-id={t.id}>"))
i=src.find("return <article")
print(repr(src[i-60:i+80]))
