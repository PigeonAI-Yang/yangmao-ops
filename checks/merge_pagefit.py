p=r'ui/role-work.tsx'
src=open(p,encoding='utf-8').read()
old='return <article key={t.id} data-task-id={t.id}>'
new='return <article key={t.id} data-task-id={t.id} className="pagefit-item">'
assert src.count(old)==1, 'anchor count: '+str(src.count(old))
src=src.replace(old,new)
open(p,'w',encoding='utf-8',newline='').write(src)
print('merged into mainline ui/role-work.tsx')
