import io,sys
p=r'J:\PigeonYang\yangmao-ops\target\article-resume-20261201\backend-source\src\article_transport.rs'
src=open(p,encoding='utf-8').read()
orig=src
def rep(old,new,tag):
    global src
    n=src.count(old)
    assert n==1,f'{tag}: expected 1 occurrence, got {n}'
    src=src.replace(old,new)
    print('ok:',tag)

# ---- 1. schema: attempt migration ----
rep('''    // 旧版派发表的 DDL 没有 task 列：首版上线时 INSERT 按全列位置写入直接失败，
    // 22:34 的只读登记因此从未派出。启动时先迁移，之后 task 列恒定存在，
    // 全模块统一走显式列名，不再有五/六列两个形状。
    let missing:bool=c.query_row("SELECT NOT EXISTS(SELECT 1 FROM pragma_table_info('article_transport_runs') WHERE name='task')",
        [],|r|r.get(0))?;
    if missing{
        c.execute_batch("ALTER TABLE article_transport_runs ADD COLUMN task INTEGER")?;
    }
    Ok(())
}''','''    // 旧版派发表的 DDL 没有 task 列：首版上线时 INSERT 按全列位置写入直接失败，
    // 22:34 的只读登记因此从未派出。启动时先迁移，之后 task 列恒定存在，
    // 全模块统一走显式列名，不再有五/六列两个形状。
    let missing:bool=c.query_row("SELECT NOT EXISTS(SELECT 1 FROM pragma_table_info('article_transport_runs') WHERE name='task')",
        [],|r|r.get(0))?;
    if missing{
        c.execute_batch("ALTER TABLE article_transport_runs ADD COLUMN task INTEGER")?;
    }
    // (operation,action) 主键放不下同一相位的第二次尝试：已绑定原稿补封面
    // （legacy_cover_only）允许有界续派，每次尝试独立成行。attempt 从 1 起，
    // 迁移把既有行记作第 1 次尝试，原回执原样保留,不回写不改签。
    let has_attempt:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('article_transport_runs') WHERE name='attempt')",
        [],|r|r.get(0))?;
    if !has_attempt{
        c.execute_batch("BEGIN IMMEDIATE;
            CREATE TABLE article_transport_runs_v2(
              operation TEXT NOT NULL,action TEXT NOT NULL,attempt INTEGER NOT NULL DEFAULT 1,
              task INTEGER,offered_at TEXT NOT NULL,finished_at TEXT,result TEXT,
              PRIMARY KEY(operation,action,attempt));
            INSERT INTO article_transport_runs_v2(operation,action,attempt,task,offered_at,finished_at,result)
              SELECT operation,action,1,task,offered_at,finished_at,result FROM article_transport_runs;
            DROP TABLE article_transport_runs;
            ALTER TABLE article_transport_runs_v2 RENAME TO article_transport_runs;
            COMMIT;")?;
    }
    Ok(())
}''','schema-attempt')

# ---- 2. derive signature: attempt_echo ----
rep('fn derive(tx:&Connection,at:&str,legacy_reader:bool)->ApiResult<Option<Value>>{',
    'fn derive(tx:&Connection,at:&str,legacy_reader:bool,attempt_echo:bool)->ApiResult<Option<Value>>{',
    'derive-sig')

# ---- 3. re-offer + attempt assignment in dedup loop ----
rep('''    if candidates.is_empty(){return Ok(None)}
    // 每个相位只派一次；停点回执即使未写到账户停点，也不再自动推进本操作。
    candidates.sort_by_key(|(prio,_)|*prio);
    for (_prio,mut job) in candidates{
        let action=job["action"].as_str().unwrap_or("");
        let operation=job["operation"].as_str().unwrap_or("");
        let already_attempted:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND (action=?2 OR json_extract(result,'$.status')='access_stop'))",
            params![operation,action],|r|r.get(0)).map_err(sql)?;
        if already_attempted{continue}''','''    if candidates.is_empty(){return Ok(None)}
    // 每个相位只派一次；停点回执即使未写到账户停点，也不再自动推进本操作。
    // 唯一例外是已绑定原稿补封面（legacy_cover_only）：装版每步都先实读原稿
    // 实际状态——封面确为空才传,已有封面按账对账,绝不二次上传——所以一次
    // 预备阶段失败的尝试可以续派一次（总计至多两次）。其他装版与发布相位
    // 保持原有一次性语义,不因这次 controls_missing 打开重复写。
    candidates.sort_by_key(|(prio,_)|*prio);
    for (_prio,mut job) in candidates{
        let action=job["action"].as_str().unwrap_or("");
        let operation=job["operation"].as_str().unwrap_or("");
        let already_attempted:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND (action=?2 OR json_extract(result,'$.status')='access_stop'))",
            params![operation,action],|r|r.get(0)).map_err(sql)?;
        let mut attempt:i64=1;
        if already_attempted{
            let cover_only_resume=action=="layout"&&job["packet"]["execution"].as_str()==Some("legacy_cover_only");
            if !cover_only_resume{continue}
            let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),
                coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0),
                coalesce(sum(CASE WHEN finished_at IS NOT NULL AND json_extract(result,'$.status') IN ('not_completed','transport_failed') THEN 1 ELSE 0 END),0)
                FROM article_transport_runs WHERE operation=?1 AND action='layout'",
                params![operation],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))).map_err(sql)?;
            let (total,inflight,retryable_finished)=stats;
            // 有在办尝试不并发;只有已完成的尝试全是预备失败、且总数不到两次
            // 才续派。重派只交给声明会回传 attempt 的客户端:旧客户端领了
            // 第二次尝试却无法指认回执归属,等于让执行面失联。
            if inflight>0||total>=2||retryable_finished!=total||!attempt_echo{continue}
            attempt=total+1;
        }else{
            attempt=1+tx.query_row("SELECT coalesce(max(attempt),0) FROM article_transport_runs
                WHERE operation=?1 AND action=?2",params![operation,action],|r|r.get::<_,i64>(0)).map_err(sql)?;
        }
        job["attempt"]=json!(attempt);''','reoffer')

# ---- 4. next handler: pass attempt_echo, insert attempt ----
rep('''            match derive(&tx,&at,v["legacy_readback"]==true)?{
                Some(job)=>{
                    let operation=job["operation"].as_str().unwrap_or("").to_string();
                    let act=job["action"].as_str().unwrap_or("").to_string();
                    let task_id=job["task"].as_i64().unwrap_or(0);
                    if !operation_belongs(&tx,&operation,task_id)?{
                        return Err(no("操作号未唯一归属此原单，未派发"));
                    }
                    tx.execute("INSERT INTO article_transport_runs(operation,action,task,offered_at)
                        VALUES(?1,?2,?3,?4)",params![operation,act,task_id,at]).map_err(sql)?;
                    json!({"job":job,"channel_enabled":enabled})
                },''','''            match derive(&tx,&at,v["legacy_readback"]==true,v["attempt_echo"]==true)?{
                Some(job)=>{
                    let operation=job["operation"].as_str().unwrap_or("").to_string();
                    let act=job["action"].as_str().unwrap_or("").to_string();
                    let task_id=job["task"].as_i64().unwrap_or(0);
                    let attempt=job["attempt"].as_i64().unwrap_or(1);
                    if !operation_belongs(&tx,&operation,task_id)?{
                        return Err(no("操作号未唯一归属此原单，未派发"));
                    }
                    tx.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at)
                        VALUES(?1,?2,?3,?4,?5)",params![operation,act,attempt,task_id,at]).map_err(sql)?;
                    json!({"job":job,"channel_enabled":enabled})
                },''','next-insert')

# ---- 5. report handler: attempt-scoped settlement ----
rep('''            let run:Option<(Option<i64>,Option<String>)>=tx.query_row(
                "SELECT task,result FROM article_transport_runs WHERE operation=?1 AND action=?2",
                params![operation,act],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
            let Some((run_task,prior))=run else{return Err(no("该动作未曾派发,回执拒收"))};
            if run_task!=Some(task_id){return Err(no("回执的原单编号与派发不符"))}
            if prior.is_some(){
                // 同一派发的重复回执:只允许完全相同的结果原样再来一次
                // (网络重试),不许用新结果覆盖已记账的第一次。
                let incoming=serde_json::to_string(&v["result"]).map_err(anyhow::Error::from)?;
                if prior.as_deref()==Some(incoming.as_str()){return Ok(Json(json!({"ok":true})))}
                return Err(no("该派发已有回执,保留第一次记录"))
            }
            let result=serde_json::to_string(&v["result"]).map_err(anyhow::Error::from)?;
            tx.execute("UPDATE article_transport_runs SET finished_at=?3,result=?4
                WHERE operation=?1 AND action=?2",params![operation,act,at,result]).map_err(sql)?;''','''            // 回执必须结算到实际领取的那一次尝试。同一相位重派后,
            // 缺 attempt 的回执无法指认归属——旧回执迟到或重放绝不能
            // 把新尝试结账,一律拒收并保留原状。
            let attempt=v["attempt"].as_i64();
            let row:Option<(Option<i64>,Option<String>,i64)>=if let Some(at_no)=attempt{
                tx.query_row("SELECT task,result,attempt FROM article_transport_runs
                    WHERE operation=?1 AND action=?2 AND attempt=?3",
                    params![operation,act,at_no],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))).optional().map_err(sql)?
            }else{
                let rows:Vec<(Option<i64>,Option<String>,i64)>=tx.prepare("SELECT task,result,attempt FROM article_transport_runs
                    WHERE operation=?1 AND action=?2").map_err(sql)?
                    .query_map(params![operation,act],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))).map_err(sql)?
                    .collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
                if rows.len()>1{return Err(no("本动作存在多次派发,回执必须指明实际领取的尝试号"))}
                rows.into_iter().next()
            };
            let Some((run_task,prior,attempt_no))=row else{return Err(no("该动作未曾派发,回执拒收"))};
            if run_task!=Some(task_id){return Err(no("回执的原单编号与派发不符"))}
            if prior.is_some(){
                // 同一派发的重复回执:只允许完全相同的结果原样再来一次
                // (网络重试),不许用新结果覆盖已记账的第一次。
                let incoming=serde_json::to_string(&v["result"]).map_err(anyhow::Error::from)?;
                if prior.as_deref()==Some(incoming.as_str()){return Ok(Json(json!({"ok":true})))}
                return Err(no("该派发已有回执,保留第一次记录"))
            }
            let result=serde_json::to_string(&v["result"]).map_err(anyhow::Error::from)?;
            tx.execute("UPDATE article_transport_runs SET finished_at=?4,result=?5
                WHERE operation=?1 AND action=?2 AND attempt=?3",params![operation,act,attempt_no,at,result]).map_err(sql)?;''','report-attempt')

# ---- 6. projection: include attempt ----
rep('''        let mut q=c.prepare("SELECT action,offered_at,finished_at,result FROM article_transport_runs
            WHERE task=?1 AND operation=?2 ORDER BY offered_at,action").map_err(sql)?;
        let rows=q.query_map(params![task,operation],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,
            r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?))).map_err(sql)?;
        for row in rows{
            let (action,offered_at,finished_at,result)=row.map_err(sql)?;
            let result=result.and_then(|s|serde_json::from_str::<Value>(&s).ok());
            runs.push(json!({"action":action,"offered_at":offered_at,"finished_at":finished_at,
                "result":result.as_ref().map(|r|r["status"].clone()),
                "reason":result.as_ref().map(|r|r.get("stop").unwrap_or(&r["reason"]).clone())}));
        }''','''        let mut q=c.prepare("SELECT action,attempt,offered_at,finished_at,result FROM article_transport_runs
            WHERE task=?1 AND operation=?2 ORDER BY action,attempt").map_err(sql)?;
        let rows=q.query_map(params![task,operation],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,
            r.get::<_,String>(2)?,r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?))).map_err(sql)?;
        for row in rows{
            let (action,attempt,offered_at,finished_at,result)=row.map_err(sql)?;
            let result=result.and_then(|s|serde_json::from_str::<Value>(&s).ok());
            runs.push(json!({"action":action,"attempt":attempt,"offered_at":offered_at,"finished_at":finished_at,
                "result":result.as_ref().map(|r|r["status"].clone()),
                "reason":result.as_ref().map(|r|r.get("stop").unwrap_or(&r["reason"]).clone())}));
        }''','projection-attempt')

if src==orig:
    print('NO CHANGE',file=sys.stderr);sys.exit(1)
open(p,'w',encoding='utf-8',newline='\n').write(src)
print('written, len',len(src))
