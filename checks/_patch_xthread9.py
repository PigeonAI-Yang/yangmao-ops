path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()

# 1) observer_packet 补上放行时窗(客户端的窗口闸需要它)与 fact(媒体寻址绑定)。
old='''    let execution = if index == 1 { "reconcile_thread_root_only" } else { "thread_observe_segment" };
    Ok(json!({"execution":execution,"day":day,"task":task,
        "release_id":r.id,"index":index,"revision":r.rev,"fingerprint":r.approved,"account":ACCOUNT,
        "body":segment.body,"media":approved.iter().map(|id|json!({"id":id})).collect::<Vec<_>>(),
        "parent_url":(index>1).then(||recorded_parent(c,r.id,index)).flatten(),
        "intent_at":intent_at,"attempt_id":attempt,"public_url":permalink}))'''
new='''    let execution = if index == 1 { "reconcile_thread_root_only" } else { "thread_observe_segment" };
    // 候选原帖:服务端持有的 permalink 优先;只有台账没有但客户端提交后
    // 曾目击过的候选链接时,如实标注 candidate=true 下发——它不是证据,
    // 对账读数仍须独立满足全部核验;候选已被别的段或放行占用则不下发。
    let mut public_url = permalink;
    let mut candidate = false;
    if public_url.is_none() {
        if let Some(row) = c
            .query_row(
                "SELECT url FROM x_thread_candidates WHERE operation=?1",
                [format!("x-thread:{}:{}", r.id, index)],
                |z| z.get::<_, String>(0),
            )
            .optional()
            .map_err(sql)?
        {
            let taken: bool = c
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM x_thread_segments WHERE permalink=?1)",
                    [&row],
                    |z| z.get(0),
                )
                .map_err(sql)?;
            if !taken && permalink(&row) {
                public_url = Some(row);
                candidate = true;
            }
        }
    }
    Ok(json!({"execution":execution,"day":day,"task":task,
        "release_id":r.id,"index":index,"revision":r.rev,"fingerprint":r.approved,"account":ACCOUNT,
        "body":segment.body,"media":approved.iter().map(|id|json!({"id":id})).collect::<Vec<_>>(),
        "parent_url":(index>1).then(||recorded_parent(c,r.id,index)).flatten(),
        "intent_at":intent_at,"attempt_id":attempt,"public_url":public_url,
        "public_url_candidate":candidate,"opens_at":r.opens,"expires_at":r.closes}))'''
assert old in src,'observer anchor missing'
src=src.replace(old,new,1)

# 2) exec_packet 也带 fact(媒体代理寻址由服务端绑定,不经客户端转述)
old2='''    packet["execution"] = if index == 1 {
        "prepare_thread_root".into()
    } else {
        "thread_segment_reply".into()
    };
    Ok(packet)'''
new2='''    packet["execution"] = if index == 1 {
        "prepare_thread_root".into()
    } else {
        "thread_segment_reply".into()
    };
    packet["fact"] = role.fact.clone().into();
    Ok(packet)'''
assert old2 in src,'exec anchor missing'
src=src.replace(old2,new2,1)
open(path,'w',encoding='utf-8').write(src)
print('x_thread packets patched')
