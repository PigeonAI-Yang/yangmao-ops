p=r'target/article-readonly-resume-20261201/src/article_transport.rs'
s=open(p,encoding='utf-8').read()
old='''        if action_attempted{
            // 只读预览的第一次失败不构成相位终结:private_preview 不写任何东西,
            // 「没看清」(页面未就绪/观察谓词未满足/检测缺陷)与「看清了但正文
            // 不符」(article_text_not_equal 等确定性回执)必须分开。前者给有界
            // 续领——总尝试至多两次、无在办、全部已完成回执都不带确定性不符或
            // 配置性错误——后者保留第一次回执由人工裁断,绝不靠自动再派蒙混。
            // 续领沿用原 operation/原任务/原包,不写账本、不动封面与发布资格;
            // 只交给能回传 attempt 指认归属的客户端。
            if action=="private_preview"{
                let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),
                    coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0),
                    coalesce(sum(CASE WHEN finished_at IS NOT NULL AND json_extract(result,'$.status') IN ('not_completed','transport_failed')
                      AND coalesce(json_extract(result,'$.reason'),'') NOT IN (
                        'article_text_not_equal','article_public_url_invalid',
                        'article_navigation_adapter_missing') THEN 1 ELSE 0 END),0)
                    FROM article_transport_runs WHERE operation=?1 AND action='private_preview'",
                    params![operation],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;
                let (total,inflight,retryable_finished)=stats;
                if inflight>0||total>=2||retryable_finished!=total||!attempt_echo{continue}
                attempt=total+1;
                job["attempt"]=json!(attempt);
                let task_id=job["task"].as_i64().unwrap_or(0);
                if !operation_belongs(tx,&operation,task_id)?{continue;}
                let meta:Option<(String,String)>=tx.query_row("SELECT day,assignee FROM role_work WHERE id=?1",
                    [task_id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
                let Some((day,actor))=meta else{continue};
                job["day"]=day.into();
                job["actor"]=actor.into();
                return Ok(Some(job));
            }'''
new='''        if action_attempted{
            // 只读相位(private_preview/reopen_draft)不写任何东西,一次失败的观察
            // 不构成相位终结:「没看清」(页面未就绪、媒体未载完、观察谓词未满足、
            // 服务端拒绝本次回执格式或核验)与「看清了但正文不符」
            // (article_text_not_equal 等确定性回执)必须分开。前者给有界续领——
            // 总尝试至多三次、无在办、全部已完成回执都是可重试形状——后者保留
            // 回执由人工裁断,绝不靠自动再派蒙混。续领沿用原 operation/原任务/
            // 原包,不写账本、不动封面与发布资格;只交给能回传 attempt 指认归属
            // 的客户端。媒体加载竞态类失败曾经消耗过尝试:只读相位的重新观察
            // 没有副作用,有界放宽不构成重发风险。
            if action=="private_preview"||action=="reopen_draft"{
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
                attempt=total+1;
                job["attempt"]=json!(attempt);
                let task_id=job["task"].as_i64().unwrap_or(0);
                if !operation_belongs(tx,&operation,task_id)?{continue;}
                let meta:Option<(String,String)>=tx.query_row("SELECT day,assignee FROM role_work WHERE id=?1",
                    [task_id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
                let Some((day,actor))=meta else{continue};
                job["day"]=day.into();
                job["actor"]=actor.into();
                return Ok(Some(job));
            }'''
assert old in s, 'old block not found'
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('patched derive')
