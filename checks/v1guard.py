def key_lines(p):
    src=open(p,encoding='utf-8').read()
    out=[]
    keys=['expected.media?proof.imageSent','if(!expected.media||proof.imageSent','proof.imageSent=true','single_original_upload','stableComposer(x=>x.ready','if(media){','}else if(media){','media_verified:expectsImage','media_sha256:media?media.sha']
    for l in src.splitlines():
        s=l.strip()
        if any(k in s for k in keys):
            if not s.startswith('//'):
                out.append(s)
    return out
a=key_lines(r'browser-extension/background.js')
b=key_lines(r'target/ordered-media-058/extension/background.js')
print('live v1 lines:',len(a),'cand v1 lines:',len(b))
diffs=0
for i in range(max(len(a),len(b))):
    x=a[i] if i<len(a) else '<missing>'
    y=b[i] if i<len(b) else '<missing>'
    if x!=y:
        diffs+=1
        print('DIFF at',i)
        print(' live:',x[:140])
        print(' cand:',y[:140])
print('total diffs:',diffs)
