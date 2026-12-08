import difflib, hashlib, os
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
base_ext=r'browser-extension'
cand_ext=r'target/article-pending-reconcile-20261201/extension'
outdir=r'target/article-pending-reconcile-20261201'
for fname in ['articles.js','article-transport.js']:
    la=open(os.path.join(base_ext,fname),encoding='utf-8').read().splitlines()
    lb=open(os.path.join(cand_ext,fname),encoding='utf-8').read().splitlines()
    d=list(difflib.unified_diff(la,lb,fromfile='a/browser-extension/'+fname,tofile='b/browser-extension/'+fname,lineterm='',n=3))
    open(os.path.join(outdir,fname+'.diff'),'w',encoding='utf-8',newline='\n').write('\n'.join(d)+'\n')
    print(fname+'.diff hunks:',sum(1 for l in d if l.startswith('@@')),'plus:',sum(1 for l in d if l.startswith('+') and not l.startswith('+++')),'minus:',sum(1 for l in d if l.startswith('-') and not l.startswith('---')))
la=open(r'target/cto-article-resume-058/backend-source/src/article_transport.rs',encoding='utf-8').read().splitlines()
lb=open(r'target/article-pending-reconcile-20261201/backend-source/src/article_transport.rs',encoding='utf-8').read().splitlines()
d=list(difflib.unified_diff(la,lb,fromfile='a/src/article_transport.rs',tofile='b/src/article_transport.rs',lineterm='',n=3))
open(os.path.join(outdir,'article_transport.rs.diff'),'w',encoding='utf-8',newline='\n').write('\n'.join(d)+'\n')
print('article_transport.rs.diff hunks:',sum(1 for l in d if l.startswith('@@')),'plus:',sum(1 for l in d if l.startswith('+') and not l.startswith('+++')),'minus:',sum(1 for l in d if l.startswith('-') and not l.startswith('---')))
print('---hashes (full)---')
print('articles.js cand:',sha(os.path.join(cand_ext,'articles.js')))
print('article-transport.js cand:',sha(os.path.join(cand_ext,'article-transport.js')))
print('article_transport.rs cand:',sha(r'target/article-pending-reconcile-20261201/backend-source/src/article_transport.rs'))
print('exe:',sha(r'target/article-pending-reconcile-20261201/backend-source/target/release/yangmao-ops.exe'))
print('harness:',sha(r'checks/pending-reconcile-check.cjs'))
print('sqlcheck:',sha(r'checks/sql-resume-classify-check.py'))
