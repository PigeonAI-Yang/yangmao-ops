import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# V1: rebind document whenever a public injection proves the permalink document —
# not only on media_verified. Any result other than public_target_changed has passed
# the location.href guard inside inspect, so the injected document IS the permalink
# document; page exceptions are excluded (ambiguous which stage threw).
rep('''        if(phase==="public"&&entry?.result?.media_verified===true)publicDocument=entry.documentId;''',
'''        // 原帖文档绑定:进入 public 相位的注入只要结果不是
        // public_target_changed,就证明它已越过 inspect 里的
        // location.href===permalink 守卫——注入所在的文档就是原帖文档。
        // 正文/链接核实失败(original_post_not_verified 等)同样是这个
        // 文档;正文核实是否通过是独立问题,不影响归属重绑。导航到原帖后
        // 撰写页文档已灭失,这里立即把台账重绑到真实原帖文档,否则下次
        // 对账会拿撰写页文档核验失败,误判 document_unreachable 再开新页。
        if(phase==="public"&&entry?.result&&entry.documentId&&
           !["public_target_changed","page_script_exception"].includes(entry.result.reason)){
          publicDocument=entry.documentId;
          if(tabLedger&&typeof known==="string")
            void tabLedger.annotate(tab.id,{url:known,document_id:entry.documentId}).catch(()=>{});
        }''','V1')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('V1 ok')
