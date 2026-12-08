import io, sys

path = "target/port-multimedia-20261201/src/extension_jobs.rs"
src = io.open(path, encoding="utf-8").read()
fails = []

def rep(old, new, label, count_expected=1):
    global src
    n = src.count(old)
    if n != count_expected:
        fails.append("%s: anchor count %d != %d" % (label, n, count_expected))
        return
    src = src.replace(old, new, count_expected)
    print("ok:", label)

# ---------- A) helpers after `fn db(...)` ----------
a_old = """fn db(e:rusqlite::Error)->ApiError { anyhow::Error::from(e).into() }
"""
helpers = """fn db(e:rusqlite::Error)->ApiError { anyhow::Error::from(e).into() }

// ===== 短帖审定图形状与有序多图能力 =====
// 冻结包的媒体形状决定哪一类扩展可以领这张单：
//   PureText —— 无图(v1 形状,media 为 null)
//   SingleV1 —— 单图 v1 形状(media 对象含 id/mime/href),纯文与单图
//               的已有路径逐字不变,现役扩展行为零扰动。
//   OrderedV2 —— 有序多图 v2 形状(schema:x_short_media_v2 + images[],
//               无 media 键)。只有声明了 ordered_media 能力的扩展可领。
// 分流规则：1 张及以下永远冻结 v1,2–4 张冻结 v2。旧扩展永远看不见
// v2 形状,这是「不能误激活」的结构性保证。
#[derive(PartialEq,Clone,Copy)]
enum MediaShape{PureText,SingleV1,OrderedV2}

fn media_shape(p:&Value)->MediaShape{
    if p["schema"].as_str()==Some(crate::article_delivery::SHORT_MEDIA_SCHEMA)
        && p["images"].is_array(){return MediaShape::OrderedV2}
    if p["media"]["id"].is_string(){MediaShape::SingleV1}else{MediaShape::PureText}
}

// 取包并冻结:1 张及以下走 v1(剥除内联字节、补 href,与原 compact 一致),
// 2–4 张走 v2(v2 自带 href 无内联字节,无需加工)。指纹与正文两处同源。
fn frozen_short_package(tx:&Connection,day:&str,task:i64,actor:&str)->ApiResult<Value>{
    let v1=article_delivery::short_package(tx,day,task,actor);
    if let Ok(p)=&v1{
        return Ok(compact(p.clone(),day));
    }
    // v1 对 2–4 张明确拒绝;只有这条拒绝才落到 v2,其他错误原样上抛。
    let v2=article_delivery::short_package_v2(tx,day,task,actor)?;
    if v2["images"].as_array().map(|a|a.len()<=1)==Some(true){
        // 单图/纯文必须保持 v1 形状:v1 拒绝的其他原因不能被 v2 吞掉。
        return v1.map(|p|compact(p,day));
    }
    Ok(v2)
}

// 指纹复核的读取侧:与冻结形状无关,多图稿不能被 v1 的硬拒误中和。
fn current_short_fingerprint(tx:&Connection,day:&str,task:i64,actor:&str)->Option<Value>{
    article_delivery::short_package_v2(tx,day,task,actor).ok()
        .map(|p|p["fingerprint"].clone())
        .or_else(||article_delivery::short_package(tx,day,task,actor).ok()
            .map(|p|p["fingerprint"].clone()))
}

fn ordered_positions(p:&Value)->Vec<Value>{
    p["images"].as_array().cloned().unwrap_or_default()
}

// 上传文件与审定顺序一致仍只是装版。提交与回读都必须使用同一份
// 可逐位对照的稳定媒体 ID，未升级的 blob 证据不能消费提交机会。
fn ordered_intent_ids<'a>(positions:&[Value],proof:&'a Value)->Option<Vec<&'a str>> {
    if !(2..=4).contains(&positions.len()) || proof["kind"]!="ordered_original_upload"
        || proof["empty_before_upload"]!=true || proof["upload_count"]!=1 || proof["upload_error"]!=false {
        return None;
    }
    let files=proof["bound_files"].as_array()?;
    let tiles=proof["tiles"].as_array()?;
    if files.len()!=positions.len() || tiles.len()!=positions.len() { return None; }
    let mut ids=Vec::with_capacity(positions.len());
    for (i,((position,file),tile)) in positions.iter().zip(files).zip(tiles).enumerate() {
        let order=Some((i+1) as u64);
        let expected=position["id"].as_str()?;
        let medium=tile["media_id"].as_str()?;
        if file["position"].as_u64()!=order || file["sha256"]!=expected || tile["position"].as_u64()!=order
            || tile["proof"]!="continuity_media_id" || tile["chain"]!="positional_node_continuity"
            || tile["loaded"]!=true || !(4..=64).contains(&medium.len())
            || !medium.bytes().all(|b|b.is_ascii_alphanumeric() || b==b'-' || b==b'_')
            || ids.contains(&medium) {
            return None;
        }
        ids.push(medium);
    }
    Some(ids)
}
"""
rep(a_old, helpers, "A helpers")

# ---------- B) grantable probe ----------
b_old = """    for (day,id,assignee,title) in rows{
        if let Ok(p)=article_delivery::short_package(c,&day,id,&assignee){
"""
b_new = """    for (day,id,assignee,title) in rows{
        // 形状感知:v1 对 2–4 张拒绝不代表不可放行——多图稿与单图稿走同一
        // 业务入口;能否被某个客户端领取是能力门的事,不是可放行性的事。
        let probe=article_delivery::short_package_v2(c,&day,id,&assignee).ok()
            .or_else(||article_delivery::short_package(c,&day,id,&assignee).ok());
        if let Some(p)=probe{
"""
rep(b_old, b_new, "B1 grantable probe")

b2_old = """            out.push(json!({"day":day,"task":id,"actor":assignee,"title":title,"revision":p["revision"],
                "body":p["body"],"has_media":p["media"]["id"].is_string(),"already_granted":existing,
"""
b2_new = """            let image_count=if media_shape(&p)==MediaShape::OrderedV2{
                ordered_positions(&p).len()
            }else if p["media"]["id"].is_string(){1}else{0};
            out.push(json!({"day":day,"task":id,"actor":assignee,"title":title,"revision":p["revision"],
                "body":p["body"],"has_media":image_count>0,"image_count":image_count,"already_granted":existing,
"""
rep(b2_old, b2_new, "B2 grantable image_count")

# ---------- C) readonly projection ----------
c_old = """            "media":p["media"],"fingerprint":p["fingerprint"]})
    }else if action=="next"{"""
c_new = """            "media":p["media"],"images":p["images"].clone(),"schema":p["schema"].clone(),
            "fingerprint":p["fingerprint"]})
    }else if action=="next"{"""
rep(c_old, c_new, "C readonly projection")

# ---------- D) next capability gate ----------
d_old = """            let due:Option<i64>=tx.query_row("SELECT id FROM browser_extension_jobs
                WHERE state='queued' AND intent_at IS NULL AND claimed_at IS NULL AND lease IS NULL AND receipt IS NULL
                AND (due_at IS NULL OR julianday(due_at)<=julianday(?1)) AND julianday(deadline)>julianday(?1)
                ORDER BY COALESCE(due_at,granted_at),id LIMIT 1",[&at],|r|r.get(0)).optional().map_err(db)?;
            match due{
                Some(id)=>json!({"job":{"id":id}}),
                None=>json!({"job":null}),
            }"""
d_new = """            // 能力门:有序多图(v2)单只派给声明了 ordered_media 能力的扩展;
            // 它排第一也不能阻塞旧客户端领后面的纯文/单图单,所以按顺序
            // 逐张看形状,跳过当前客户端办不了的——跳过不是终态,单保持
            // queued 等能力足够的扩展或人工办理。
            let capable=v["ordered_media"].as_bool()==Some(true);
            let mut q=tx.prepare("SELECT id,package FROM browser_extension_jobs
                WHERE state='queued' AND intent_at IS NULL AND claimed_at IS NULL AND lease IS NULL AND receipt IS NULL
                AND (due_at IS NULL OR julianday(due_at)<=julianday(?1)) AND julianday(deadline)>julianday(?1)
                ORDER BY COALESCE(due_at,granted_at),id").map_err(db)?;
            let rows=q.query_map([&at],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?)))
                .map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
            let picked=rows.iter().find(|(_,package)|{
                let p:Value=serde_json::from_str(package).unwrap_or_default();
                capable||media_shape(&p)!=MediaShape::OrderedV2
            });
            match picked{
                Some((id,_))=>json!({"job":{"id":id}}),
                None=>json!({"job":null}),
            }"""
rep(d_old, d_new, "D next capability gate")

# ---------- E) grant freeze ----------
e_old = """        let p=compact(article_delivery::short_package(&tx,day,task,&actor)?,day);"""
e_new = """        let p=frozen_short_package(&tx,day,task,&actor)?;"""
rep(e_old, e_new, "E grant freeze")

# ---------- F) claim gate ----------
f_old = """            let hold=browser_work::held_for(&tx,ACCOUNT,"x-short")?;
            if hold.is_some() || !active_role(&tx,&day,task,&actor)? || browser_routing::effective_desktop(&tx,"x-short")?.0!=engine || article_delivery::short_package(&tx,&day,task,&actor).map_or(true,|current|current["fingerprint"]!=p["fingerprint"]){
                let state=if hold.is_some(){"access_stop"}else{"not_submitted"};"""
f_new = """            let hold=browser_work::held_for(&tx,ACCOUNT,"x-short")?;
            // 能力门在 claim 再守一次:即使 next 已经挑过,人工点办或
            // 并发窗口也可能让能力不足的旧客户端直接撞上有序多图单。
            // 有序多图在领取前被能力拦下时单原样保持 queued——它不是
            // 「不能办理」的终态,只是这个客户端办不了。
            let shape_blocked=media_shape(&p)==MediaShape::OrderedV2&&v["ordered_media"].as_bool()!=Some(true);
            if !shape_blocked&&(hold.is_some() || !active_role(&tx,&day,task,&actor)? || browser_routing::effective_desktop(&tx,"x-short")?.0!=engine || current_short_fingerprint(&tx,&day,task,&actor).as_ref()!=Some(&p["fingerprint"])){
                let state=if hold.is_some(){"access_stop"}else{"not_submitted"};"""
rep(f_old, f_new, "F1 claim gate")

f2_old = """                json!({"job":null})
            }else{
                let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?;
                let reuse=resume_target(&tx,id)?;"""
f2_new = """                json!({"job":null})
            }else if shape_blocked{
                json!({"job":null,"upgrade_required":"ordered_media"})
            }else{
                let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?;
                let reuse=resume_target(&tx,id)?;"""
rep(f2_old, f2_new, "F2 claim upgrade_required")

# ---------- G) reconcile ----------
g_old = """        let package:Value=serde_json::from_str(&p).map_err(anyhow::Error::from)?;
        let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?;
        tx.execute("UPDATE browser_extension_jobs SET lease=?2 WHERE id=?1",params![id,lease]).map_err(db)?;
        json!({"job":{"id":id,"lease":lease,"purpose":"reconcile","browser":browser_params("reconcile"),"package":package,"permalink":url,"intent_at":intent}})"""
g_new = """        let package:Value=serde_json::from_str(&p).map_err(anyhow::Error::from)?;
        // 有序多图的对账回读:唯一可用的顺序证据是该单提交意图落账时
        // 记入 attachment 事件的逐位连续性媒体 ID。服务端在这里把同一份
        // 历史记录交给回读端做对照提示——它不是客户端可伪造的输入,finish
        // 落账时服务端仍用库里的原始记录独立复核,两边对不上就不确认。
        // 整份历史链不齐就不给顺序提示，原单仍待核，不重新取得提交凭证。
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
            stored.as_ref().and_then(|s|ordered_intent_ids(&ordered_positions(&package),s))
                .map(|ids|ids.into_iter().map(|id|json!(id)).collect::<Vec<_>>())
                .unwrap_or_default()
        }else{Vec::new()};
        let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?;
        tx.execute("UPDATE browser_extension_jobs SET lease=?2 WHERE id=?1",params![id,lease]).map_err(db)?;
        json!({"job":{"id":id,"lease":lease,"purpose":"reconcile","browser":browser_params("reconcile"),"package":package,"permalink":url,"intent_at":intent,
            "ordered_proven_ids":ordered_proven_ids}})"""
rep(g_old, g_new, "G reconcile proven ids")

# ---------- H) begin_rebind fingerprint ----------
h_old = """                !active_role(&tx,&day,task,&actor)?||browser_work::held_for(&tx,ACCOUNT,"x-short")?.is_some()||
                article_delivery::short_package(&tx,&day,task,&actor).map_or(true,|current|current["fingerprint"]!=p["fingerprint"]){
                return Err(no("不能在其他标签或已有停点时重绑配图"));"""
h_new = """                !active_role(&tx,&day,task,&actor)?||browser_work::held_for(&tx,ACCOUNT,"x-short")?.is_some()||
                current_short_fingerprint(&tx,&day,task,&actor).as_ref()!=Some(&p["fingerprint"]){
                return Err(no("不能在其他标签或已有停点时重绑配图"));"""
rep(h_old, h_new, "H rebind fingerprint")

# ---------- I) intent uploaded arm ----------
i_old = """            }else{
                evidence["kind"]=="text_only"&&evidence["attachment_count"]==0&&evidence["upload_error"]==false
            };"""
i_new = """            }else if media_shape(&p)==MediaShape::OrderedV2{
                ordered_intent_ids(&ordered_positions(&p),evidence).is_some()
            }else{
                evidence["kind"]=="text_only"&&evidence["attachment_count"]==0&&evidence["upload_error"]==false
            };"""
rep(i_old, i_new, "I1 intent uploaded arm")

i2_old = """                article_delivery::short_package(&tx,&day,task,&actor).map_or(true,|current|current["fingerprint"]!=p["fingerprint"])||
                v["account"]!=ACCOUNT||v["account_binding"]!=binding||
                v["body"]!=p["body"]||v["media_sha256"]!=p["media"]["id"]||!target_ok||!uploaded{"""
i2_new = """                current_short_fingerprint(&tx,&day,task,&actor).as_ref()!=Some(&p["fingerprint"])||
                v["account"]!=ACCOUNT||v["account_binding"]!=binding||
                v["body"]!=p["body"]||
                (if media_shape(&p)==MediaShape::OrderedV2{
                    // 有序多图没有单一 media_sha256;逐位指纹在证据链里核。
                    v["media_sha256"]!=Value::Null
                }else{
                    v["media_sha256"]!=p["media"]["id"]
                })||!target_ok||!uploaded{"""
rep(i2_old, i2_new, "I2 intent media_sha split")

# ---------- J) finish confirmed ----------
j_old = """                    r["body"]==p["body"] && r["account"]==ACCOUNT &&
                    (if p["media"]["id"].is_string(){r["image_count"]==1&&r["image_loaded"]==true}else{r["image_count"]==0}) &&
                    status_url(r["permalink"].as_str().unwrap_or("")) &&"""
j_new = """                    r["body"]==p["body"] && r["account"]==ACCOUNT &&
                    (match media_shape(&p){
                        MediaShape::SingleV1=>r["image_count"]==1&&r["image_loaded"]==true,
                        MediaShape::PureText=>r["image_count"]==0,
                        MediaShape::OrderedV2=>{
                            // 有序多图的公开回读核验不是「读到了预期字段」:
                            // 它必须与提交意图时落库的装版证据(attachment 事件)
                            // 逐位交叉一致——同一位置的稳定媒体 ID 吻合,计数
                            // 等于冻结数。两边都是平台实读;对不上就是 unknown
                            // 待核,绝不按预期字段冒充。宽高比只辅助识别裁切,
                            // 单独不构成顺序证明(两张同比例图对调也会通过):
                            // 必须有提交前经节点连续性证明的媒体 ID 链,客户端
                            // 的 order_proof 分级如实上报,服务端只认 stable_media_ids。
                            let positions=ordered_positions(&p);
                            let readback=r["media_items"].as_array();
                            let stored=tx.query_row("SELECT body FROM browser_extension_preparation_events
                                WHERE job=?1 AND kind='attachment' ORDER BY id DESC LIMIT 1",[id],|r|r.get::<_,String>(0))
                                .optional().map_err(db)?.and_then(|s|serde_json::from_str::<Value>(&s).ok());
                            let ids=stored.as_ref().and_then(|s|ordered_intent_ids(&positions,s));
                            r["image_count"].as_u64()==Some(positions.len() as u64)
                                && r["media_order_proof"]=="stable_media_ids"
                                && readback.zip(ids).is_some_and(|(items,ids)| items.len()==ids.len()
                                    && items.iter().zip(ids).enumerate().all(|(i,(item,id))|
                                        item["position"].as_u64()==Some((i+1) as u64)
                                            && item["loaded"]==true && item["media_id"]==id))
                        },
                    }) &&
                    status_url(r["permalink"].as_str().unwrap_or("")) &&"""
rep(j_old, j_new, "J finish confirmed")

if fails:
    print("\nANCHOR FAILURES:")
    for f in fails: print(" -", f)
    sys.exit(1)
io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("\nwritten", len(src), "chars; all anchors applied")
