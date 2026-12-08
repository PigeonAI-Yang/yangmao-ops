path = r"target/article-line-3d2f0f28-candidate/backend-source/src/article_transport.rs"
src = open(path, encoding="utf-8").read()

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count}: {old[:90]!r}"
    src = src.replace(old, new)

# 1. public_job: submit_due 候选优先,其次原发布岗登记的链接(契约明文顺序)
swap("""fn public_job(tx:&Connection,task:i64,operation:&str,object:&str,expected:&Value)->ApiResult<Option<Value>>{
    // 公开回读需要可信候选链接:submit_due 的结果里带回的唯一原帖 URL。
    // 没有候选保持待核,模块不在个人列表盲找。
    let result:Option<String>=tx.query_row(
        "SELECT result FROM article_transport_runs WHERE operation=?1 AND action='submit_due'",
        [operation],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let candidate=result.and_then(|s|serde_json::from_str::<Value>(&s).ok())
        .and_then(|v|v["public_url_candidate"].as_str().map(str::to_owned));
    let Some(url)=candidate else{return Ok(None)};""",
"""fn public_job(tx:&Connection,task:i64,operation:&str,object:&str,expected:&Value)->ApiResult<Option<Value>>{
    // 公开回读需要可信候选链接:submit_due 的结果里带回的唯一原帖 URL 优先;
    // 没有时,原发布岗可在原单登记已知原帖的永久链接(request_public_readback)。
    // 没有候选保持待核,模块不在个人列表盲找。
    let result:Option<String>=tx.query_row(
        "SELECT result FROM article_transport_runs WHERE operation=?1 AND action='submit_due'",
        [operation],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let candidate=result.and_then(|s|serde_json::from_str::<Value>(&s).ok())
        .and_then(|v|v["public_url_candidate"].as_str().map(str::to_owned))
        .or_else(||tx.query_row("SELECT url FROM article_public_readback_requests WHERE operation=?1",
            [operation],|r|r.get(0)).optional().ok().flatten());
    let Some(url)=candidate else{return Ok(None)};""")

# 2. projection: 在返回 json 前组装登记字段
swap("""    Ok(json!({"capability":CAPABILITY,"online":online,"engine":"chrome",
        "version":driver.as_ref().map(|(v,_)|v),"last_seen_at":driver.as_ref().map(|(_,at)|at),
        "channel_enabled":crate::task_admin::dispatch_enabled(c,"x_article")?,"runs":runs}))""",
"""    // 原发布岗登记的已知原帖链接:工作台岗位页按这两个字段显示登记状态
    // 与登记入口。登记不等于已发,只表示这条链接已由原办理人指认。
    let readback_request:Option<(String,String)>=operation.and_then(|operation|
        c.query_row("SELECT url,requested_at FROM article_public_readback_requests WHERE operation=?1",
            [operation],|r|Ok((r.get(0)?,r.get(1)?))).optional().ok().flatten());
    Ok(json!({"capability":CAPABILITY,"online":online,"engine":"chrome",
        "version":driver.as_ref().map(|(v,_)|v),"last_seen_at":driver.as_ref().map(|(_,at)|at),
        "channel_enabled":crate::task_admin::dispatch_enabled(c,"x_article")?,"runs":runs,
        "public_readback_request_supported":true,
        "public_readback_request":readback_request.as_ref()
            .map(|(url,at)|json!({"url":url,"requested_at":at})).unwrap_or(Value::Null)}))""")

open(path, "w", encoding="utf-8", newline="\n").write(src)
print("article_transport.rs patched")
