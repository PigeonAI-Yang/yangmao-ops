import difflib, hashlib, os
pairs=[
    (r'target/cto-article-resume-058/backend-source/src/article_transport.rs',
     r'target/article-pending-reconcile-20261201/backend-source/src/article_transport.rs',
     r'target/article-pending-reconcile-20261201/article_transport.rs.diff'),
]
for a,b,out in pairs:
    la=open(a,encoding='utf-8').read().splitlines()
    lb=open(b,encoding='utf-8').read().splitlines()
    d=list(difflib.unified_diff(la,lb,fromfile='a/src/article_transport.rs',tofile='b/src/article_transport.rs',lineterm='',n=3))
    open(out,'w',encoding='utf-8',newline='\n').write('\n'.join(d)+'\n')
    print(os.path.basename(out),'hunks:',sum(1 for l in d if l.startswith('@@')),'plus:',sum(1 for l in d if l.startswith('+') and not l.startswith('+++')),'minus:',sum(1 for l in d if l.startswith('-') and not l.startswith('---')))

# extension diff vs live 0.3.58/0.3.60 articles.js
a=r'browser-extension/articles.js'
b=r'target/article-pending-reconcile-20261201/extension/articles.js'
out=r'target/article-pending-reconcile-20261201/articles.js.diff'
la=open(a,encoding='utf-8').read().splitlines()
lb=open(b,encoding='utf-8').read().splitlines()
d=list(difflib.unified_diff(la,lb,fromfile='a/browser-extension/articles.js',tofile='b/browser-extension/articles.js',lineterm='',n=3))
open(out,'w',encoding='utf-8',newline='\n').write('\n'.join(d)+'\n')
print('articles.js.diff hunks:',sum(1 for l in d if l.startswith('@@')),'plus:',sum(1 for l in d if l.startswith('+') and not l.startswith('+++')),'minus:',sum(1 for l in d if l.startswith('-') and not l.startswith('---')))

def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()[:16]
print('---hashes---')
print('articles.js cand:',sha(b),'base live:',sha(a))
print('article_transport.rs cand:',sha(r'target/article-pending-reconcile-20261201/backend-source/src/article_transport.rs'),'base 058:',sha(r'target/cto-article-resume-058/backend-source/src/article_transport.rs'))
print('harness:',sha(r'checks/pending-reconcile-check.cjs'))
