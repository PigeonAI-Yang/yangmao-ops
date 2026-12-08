import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-copy-check.py'
s=io.open(p,encoding='utf-8').read()
old="cur=con.execute(\"INSERT INTO browser_extension_jobs(day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,claimed_at,intent_at,due_at) VALUES('2026-11-30',?,?, 'publish','chrome',?,?,?,?,?,?,?)\",\n        (task,'统筹',rev,json.dumps(pkg,ensure_ascii=False),state,granted,deadline,claimed,intent,due))"
new="cur=con.execute(\"INSERT INTO browser_extension_jobs(day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,claimed_at,intent_at,due_at) VALUES('2026-11-30',?,?,?, 'publish','chrome',?,?,?,?,?,?,?)\",\n        (task,'统筹',rev,json.dumps(pkg,ensure_ascii=False),state,granted,deadline,claimed,intent,due))"
assert old in s, 'anchor not found'
s=s.replace(old,new)
io.open(p,'w',encoding='utf-8').write(s)
print('patched2')
