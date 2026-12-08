p=r'checks/pending-reconcile-check.cjs'
src=open(p,encoding='utf-8').read()
src=src.replace('_s:{"article-layout:"+operation:pendingJournal("cover")},','_s:{["article-layout:"+operation]:pendingJournal("cover")},')
open(p,'w',encoding='utf-8',newline='').write(src)
print('fixed')
