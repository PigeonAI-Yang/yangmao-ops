p='checks/preview-media-harness.cjs'
s=open(p,encoding='utf-8').read()
old='const negOk=neg.posts.length===0&&neg.outcome.err==="article_media_readback_unconfirmed";'
new='const negOk=neg.posts.length===0&&neg.outcome.ok&&neg.outcome.ok.status==="not_completed"&&neg.outcome.ok.reason==="article_media_readback_unconfirmed";'
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('assertion fixed')
