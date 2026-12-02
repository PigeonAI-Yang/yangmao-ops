import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

rep('''      const provenIds=(orderedVerdict?.tiles||[]).map(tl=>tl.proof==="continuity_media_id"?tl.media_id:null);''',
'''      // 提交凭证只在提交意图落账那一刻存在:正常路径用本端连续性链的
      // 逐位 ID;对账路径没有也不可能有新链——服务端从该单 attachment
      // 事件里取出同一份历史记录发来对照,缺证的位置是 null,回读必然
      // unproven。两者都不接受调用方自报的 ID 当证明。
      const provenIds=job.purpose==="reconcile"?
        (Array.isArray(job.ordered_proven_ids)?job.ordered_proven_ids.map(x=>typeof x==="string"?x:null):[]):
        (orderedVerdict?.tiles||[]).map(tl=>tl.proof==="continuity_media_id"?tl.media_id:null);''','R2')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('client reconcile edit ok')
