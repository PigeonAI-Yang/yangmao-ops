import difflib, hashlib, os
def sha(p): return hashlib.sha256(open(p,'rb').read()).hexdigest().upper()
outdir=r'target/article-cover-resume-20261201'
# extension diffs vs live
for fname in ['articles.js','article-transport.js']:
    la=open(os.path.join(r'browser-extension',fname),encoding='utf-8').read().splitlines()
    lb=open(os.path.join(outdir,'extension',fname),encoding='utf-8').read().splitlines()
    d=list(difflib.unified_diff(la,lb,fromfile='a/browser-extension/'+fname,tofile='b/browser-extension/'+fname,lineterm='',n=3))
    open(os.path.join(outdir,fname+'.diff'),'w',encoding='utf-8',newline='\n').write('\n'.join(d)+'\n')
    print(fname+'.diff hunks:',sum(1 for l in d if l.startswith('@@')),'plus:',sum(1 for l in d if l.startswith('+') and not l.startswith('+++')),'minus:',sum(1 for l in d if l.startswith('-') and not l.startswith('---')))
# backend diff vs 058 base
la=open(r'target/cto-article-resume-058/backend-source/src/article_transport.rs',encoding='utf-8').read().splitlines()
lb=open(os.path.join(outdir,'backend-source','src','article_transport.rs'),encoding='utf-8').read().splitlines()
d=list(difflib.unified_diff(la,lb,fromfile='a/src/article_transport.rs',tofile='b/src/article_transport.rs',lineterm='',n=3))
open(os.path.join(outdir,'article_transport.rs.diff'),'w',encoding='utf-8',newline='\n').write('\n'.join(d)+'\n')
print('article_transport.rs.diff hunks:',sum(1 for l in d if l.startswith('@@')),'plus:',sum(1 for l in d if l.startswith('+') and not l.startswith('+++')),'minus:',sum(1 for l in d if l.startswith('-') and not l.startswith('---')))
print('---full hashes---')
print('articles.js:',sha(os.path.join(outdir,'extension','articles.js')))
print('article-transport.js:',sha(os.path.join(outdir,'extension','article-transport.js')))
print('article_transport.rs:',sha(os.path.join(outdir,'backend-source','src','article_transport.rs')))
print('exe:',sha(os.path.join(outdir,'backend-source','target','release','yangmao-ops.exe')))
