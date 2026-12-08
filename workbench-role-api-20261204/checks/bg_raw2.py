import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
# verify raw anchors first
probes=['const p=job.package;','    const reuse=job.reuse_tab;','      if(media){','      const ready=await stableComposer','      const evidence=media?','body:ready.body,media_sha256','if(!still.ready)return finish','const click=await view("act"','const publicPost=await until','if(!publicPost.media_verified)return finish','    return finish("confirmed",publicPost);']
for probe in probes:
    i=t.find(probe)
    print('PROBE',repr(probe),'at',i)
    if i>=0: print(repr(t[i:i+300]))
    print()
