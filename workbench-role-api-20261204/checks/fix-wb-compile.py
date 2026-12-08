p=r'target/article-readonly-resume-20261201/src/article_workbench.rs'
s=open(p,encoding='utf-8').read()
old1='return Err(bad("只读续核仅适用于私有预览或重开草稿"));'
new1='return Err(no("只读续核仅适用于私有预览或重开草稿"));'
assert old1 in s
s=s.replace(old1,new1,1)
old2="params![operation,act,at]).map_err(sql)?;"
new2="params![operation,act,Utc::now().to_rfc3339()]).map_err(sql)?;"
assert old2 in s
s=s.replace(old2,new2,1)
open(p,'w',encoding='utf-8').write(s)
print('fixed both')
