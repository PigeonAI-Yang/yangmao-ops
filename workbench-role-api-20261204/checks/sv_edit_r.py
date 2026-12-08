import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

old='''        let package:Value=serde_json::from_str(&p).map_err(anyhow::Error::from)?;
        let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?;
        tx.execute("UPDATE browser_extension_jobs SET lease=?2 WHERE id=?1",params![id,lease]).map_err(db)?;
        json!({"job":{"id":id,"lease":lease,"purpose":"reconcile","browser":browser_params("reconcile"),"package":package,"permalink":url,"intent_at":intent}})'''
new='''        let package:Value=serde_json::from_str(&p).map_err(anyhow::Error::from)?;
        // 有序多图的对账回读:唯一可用的顺序证据是该单提交意图落账时
        // 记入 attachment 事件的逐位连续性媒体 ID。服务端在这里把同一份
        // 历史记录交给回读端做对照提示——它不是客户端可伪造的输入,finish
        // 落账时服务端仍用库里的原始记录独立复核,两边对不上就不确认。
        // 证据缺失或非连续性的位置如实为 null:回读端拿到的就是「无法
        // 证明」,结果保持 unknown,不存在重新取得提交凭证的路径。
        let ordered_proven_ids=if media_shape(&package)==MediaShape::OrderedV2{
            // 能力门同样守住对账:旧客户端不认识逐位证据形状,误领多图
            // 对账只会产出垃圾回执。人工对账是单次动作,明确拒绝比沉默
            // 跳过更能让人看见原因。
            if v["ordered_media"].as_bool()!=Some(true){
                return Err(no("请用声明有序多图能力的扩展回读该单"))
            }
            let stored=tx.query_row("SELECT body FROM browser_extension_preparation_events
                WHERE job=?1 AND kind='attachment' ORDER BY id DESC LIMIT 1",[id],|r|r.get::<_,String>(0))
                .optional().map_err(db)?.and_then(|s|serde_json::from_str::<Value>(&s).ok());
            stored.as_ref().and_then(|s|s["tiles"].as_array().cloned())
                .map(|tiles|tiles.iter().map(|t|
                    if t["proof"].as_str()==Some("continuity_media_id"){t["media_id"].clone()}else{Value::Null}
                ).collect::<Vec<_>>())
                .unwrap_or_default()
        }else{Vec::new()};
        let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?;
        tx.execute("UPDATE browser_extension_jobs SET lease=?2 WHERE id=?1",params![id,lease]).map_err(db)?;
        json!({"job":{"id":id,"lease":lease,"purpose":"reconcile","browser":browser_params("reconcile"),"package":package,"permalink":url,"intent_at":intent,
            "ordered_proven_ids":ordered_proven_ids}})'''
rep(old,new,'R1')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('server reconcile edit ok:',[x[2] for x in edits])
