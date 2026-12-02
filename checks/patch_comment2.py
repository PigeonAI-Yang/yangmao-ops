p=r'target/article-pending-reconcile-20261201/backend-source/src/article_transport.rs'
src=open(p,encoding='utf-8').read()
old="总计至多四次,且客户端必须回传 attempt 指认归属"
new="总计至多三次、明确未决的终态回执不构成资格、\n    // 只派给声明 pending_reconcile 且会回传 attempt 指认归属的客户端"
assert src.count(old)==1, 'anchor missing: '+str(src.count(old))
src=src.replace(old,new)
open(p,'w',encoding='utf-8',newline='').write(src)
print('comment updated')
print('gate:', '!pending_reconcile{continue}' in src)
print('terminal:', 'article_layout_crop_unsettled' in src)
print('sig:', 'pending_reconcile:bool' in src)
print('caller:', 'pending_reconcile")==true' in src.replace('v[','v['))
