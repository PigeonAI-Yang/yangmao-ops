p=r'target/article-readonly-resume-20261201/src/article_transport.rs'
s=open(p,encoding='utf-8').read()
s=s.replace('if matches!(act.as_str(),"private_preview"|"reopen_draft")','if matches!(act,"private_preview"|"reopen_draft")',1)
open(p,'w',encoding='utf-8').write(s)
print('fixed')
