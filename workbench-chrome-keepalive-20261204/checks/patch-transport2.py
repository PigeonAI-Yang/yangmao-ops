p=r'target/article-readonly-resume-20261201/src/article_transport.rs'
s=open(p,encoding='utf-8').read()

# ── 1) schema: add article_readonly_rechecks ──
old_schema='''    Ok(())
}

pub(crate) fn operation_belongs'''
new_schema='''    // 原办理人的手动只读续核授权:自动只读续接有固定上限,超出后确定性结果与
    // 消耗尽的链条不靠抬上限解决,由原岗在原单重新授权一次只读核对。
    // result 写入即办结,过期未办即作废,同一相位同时至多一条在办。
    c.execute_batch("CREATE TABLE IF NOT EXISTS article_readonly_rechecks(
      operation TEXT NOT NULL,action TEXT NOT NULL,task INTEGER NOT NULL,actor TEXT NOT NULL,
      day TEXT NOT NULL,asked_at TEXT NOT NULL,expires_at TEXT NOT NULL,result TEXT,
      PRIMARY KEY(operation,action))")?;
    Ok(())
}

pub(crate) fn operation_belongs'''
assert old_schema in s
s=s.replace(old_schema,new_schema,1)

# ── 2) derive: grant jobs + manual bypass + revert cap 3->2 ──
# 2a) insert manual grant scan right after candidates built (before sort)
old_sort='''    candidates.sort_by_key(|(prio,_)|*prio);'''
new_sort='''    // —— 原办理人手动授权的只读续核:同一相位在办至多一条,未过期、未办结、
    // 链条仍缺该相位回执才下发。自动派发的一次性/有界规则不适用——这是原岗
    // 按单授权的明确动作;操作级停点静默与 attempt 归属要求仍然生效。
    {
        let mut q=tx.prepare("SELECT g.operation,g.action,g.task,g.expires_at
            FROM article_readonly_rechecks g WHERE g.result IS NULL
            AND julianday(g.expires_at)>julianday(?1)").map_err(sql)?;
        let grants=q.query_map([at],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,
            r.get::<_,i64>(2)?,r.get::<_,String>(3)?))).map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
        for (operation,act,task,expires) in grants{
            let expected_raw:Option<String>=tx.query_row(
                "SELECT expected FROM article_workbench_receipts WHERE task=?1 AND operation=?2",
                params![task,&operation],|r|r.get(0)).optional().map_err(sql)?;
            let Some(expected_raw)=expected_raw else{continue};
            let expected:Value=serde_json::from_str(&expected_raw).unwrap_or_default();
            if expected.is_null(){continue}
            let object:String=tx.query_row("SELECT object FROM firefox_article_work WHERE task=?1",
                [task],|r|r.get(0)).optional().map_err(sql)?.unwrap_or_default();
            if object.is_empty(){continue}
            let receipt_col=match act.as_str(){"private_preview"=>"preview","reopen_draft"=>"reopened",_=>continue};
            let phase_done:bool=tx.query_row(&format!(
                "SELECT {receipt_col} IS NOT NULL FROM article_workbench_receipts WHERE task=?1"),
                [task],|r|r.get(0)).unwrap_or(false);
            if phase_done{continue}
            let layout_done:bool=tx.query_row(
                "SELECT layout IS NOT NULL FROM article_workbench_receipts WHERE task=?1",
                [task],|r|r.get(0)).unwrap_or(false);
            if !layout_done{continue}
            let mut job=json!({"task":task,"action":act,"operation":operation,
                "packet":packet_from_parts(&operation,&object,&expected)});
            job["manual_recheck"]=json!(true);
            job["recheck_expires_at"]=json!(expires);
            candidates.push((0_i32,job));
        }
    }
    candidates.sort_by_key(|(prio,_)|*prio);'''
assert old_sort in s
s=s.replace(old_sort,new_sort,1)

# 2b) in the loop: manual bypass of read-only budget + cap revert
old_ro='''            if action=="private_preview"||action=="reopen_draft"{
                let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),
                    coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0),
                    coalesce(sum(CASE WHEN finished_at IS NOT NULL AND json_extract(result,'$.status') IN ('not_completed','transport_failed')
                      AND coalesce(json_extract(result,'$.reason'),'') NOT IN (
                        'article_text_not_equal','article_public_url_invalid',
                        'article_navigation_adapter_missing') THEN 1 ELSE 0 END),0)
                    FROM article_transport_runs WHERE operation=?1 AND action=?2",
                    params![operation,action],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;
                let (total,inflight,retryable_finished)=stats;
                if inflight>0||total>=3||retryable_finished!=total||!attempt_echo{continue}
                attempt=total+1;'''
new_ro='''            if action=="private_preview"||action=="reopen_draft"{
                // 手动授权的只读续核不消耗自动续接预算,也不受预算上限约束——
                // 它是原岗按单授权的处置动作,不是自动循环。同一相位并发由
                // 在办检查与派发表的尝试归属保证。
                if job["manual_recheck"]!=true{
                let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),
                    coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0),
                    coalesce(sum(CASE WHEN finished_at IS NOT NULL AND json_extract(result,'$.status') IN ('not_completed','transport_failed')
                      AND coalesce(json_extract(result,'$.reason'),'') NOT IN (
                        'article_text_not_equal','article_public_url_invalid',
                        'article_navigation_adapter_missing') THEN 1 ELSE 0 END),0)
                    FROM article_transport_runs WHERE operation=?1 AND action=?2",
                    params![operation,action],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;
                let (total,inflight,retryable_finished)=stats;
                if inflight>0||total>=2||retryable_finished!=total||!attempt_echo{continue}
                }else{
                    // 手动授权同样不与在办尝试并发。
                    let inflight:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
                        WHERE operation=?1 AND action=?2 AND finished_at IS NULL)",
                        params![operation,action],|r|r.get(0)).map_err(sql)?;
                    if inflight||!attempt_echo{continue}
                }
                attempt=1+tx.query_row("SELECT coalesce(max(attempt),0) FROM article_transport_runs
                    WHERE operation=?1 AND action=?2",params![operation,action],|r|r.get::<_,i64>(0)).map_err(sql)?;'''
assert old_ro in s
s=s.replace(old_ro,new_ro,1)

# 2c) strip the stale comment about cap-3 (since wording now off); minimal: adjust the leading comment
old_comment='''            // 只读相位(private_preview/reopen_draft)不写任何东西,一次失败的观察
            // 不构成相位终结:「没看清」(页面未就绪、媒体未载完、观察谓词未满足、
            // 服务端拒绝本次回执格式或核验)与「看清了但正文不符」
            // (article_text_not_equal 等确定性回执)必须分开。前者给有界续领——
            // 总尝试至多三次、无在办、全部已完成回执都是可重试形状——后者保留
            // 回执由人工裁断,绝不靠自动再派蒙混。续领沿用原 operation/原任务/
            // 原包,不写账本、不动封面与发布资格;只交给能回传 attempt 指认归属
            // 的客户端。媒体加载竞态类失败曾经消耗过尝试:只读相位的重新观察
            // 没有副作用,有界放宽不构成重发风险。'''
new_comment='''            // 只读相位(private_preview/reopen_draft)不写任何东西,一次失败的观察
            // 不构成相位终结:「没看清」(页面未就绪、媒体未载完、观察谓词未满足、
            // 服务端拒绝本次回执格式或核验)与「看清了但正文不符」
            // (article_text_not_equal 等确定性回执)必须分开。前者给固定有界的
            // 自动续领——总尝试至多两次、无在办、全部已完成回执都是可重试形状;
            // 后者不自动循环,确定性不符与预算耗尽的链条由原岗在原单手动授权
            // 一次只读续核(article_readonly_rechecks),不靠逐次抬上限解决。
            // 续领沿用原 operation/原任务/原包,不写账本、不动封面与发布资格;
            // 只交给能回传 attempt 指认归属的客户端。'''
assert old_comment in s
s=s.replace(old_comment,new_comment,1)

open(p,'w',encoding='utf-8').write(s)
print('article_transport.rs patched')
