import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ordered-proof.js'
t=io.open(p,encoding='utf-8').read()

# sha positional comparison: collector emits raw sha, module compares against approved[i].id
old='''    if (!fact) { tiles.push(base); continue; }
    if (fact.sha_match === true) {
      // 源字节证据自包含,不依赖链:blob 内容就是审定原图本身。
      tiles.push({ ...base, proof: "blob_sha", source_sha256: want.id });'''
new='''    if (!fact) { tiles.push(base); continue; }
    if (typeof fact.sha === "string" && fact.sha === want.id) {
      // 源字节证据自包含且按位置比对:该位置预览 blob 的内容就是
      // 本位置审定原图本身。hash 不属于本位置审定图时不构成证据——
      // 两张图对调在这里就会停下来,而不是互相误认。
      tiles.push({ ...base, proof: "blob_sha", source_sha256: want.id });'''
assert t.count(old)==1,('A1',t.count(old))
t=t.replace(old,new)

old2='''    tiles.push(base);
    if (!fact.sha_match) chain[i] = null;'''
new2='''    tiles.push(base);
    chain[i] = null;'''
assert t.count(old2)==1,('A2',t.count(old2))
t=t.replace(old2,new2)

# facts comment update
old3='// facts: {positions:[{key,loaded,aspect,src_kind,media_id,sha_match}], count_matches}'
new3='// facts: {positions:[{key,loaded,aspect,src_kind,media_id,sha}], count_matches}'
assert t.count(old3)==1,('A3',t.count(old3))
t=t.replace(old3,new3)

io.open(p,'w',encoding='utf-8',newline='').write(t)
print('ordered-proof.js updated: positional sha comparison')
import hashlib
print('SHA256:',hashlib.sha256(io.open(p,'rb').read()).hexdigest().upper())
