p=r'target/article-readonly-resume-20261201/src/article_transport.rs'
s=open(p,encoding='utf-8').read()

# ── derive grant scan: same phase gate ──
old='''            let phase_done:bool=tx.query_row(&format!(
                "SELECT {receipt_col} IS NOT NULL FROM article_workbench_receipts WHERE task=?1"),
                [task],|r|r.get(0)).unwrap_or(false);
            if phase_done{continue}
            let layout_done:bool=tx.query_row(
                "SELECT layout IS NOT NULL FROM article_workbench_receipts WHERE task=?1",
                [task],|r|r.get(0)).unwrap_or(false);
            if !layout_done{continue}'''
new='''            let cols:(bool,bool,bool)=tx.query_row(
                "SELECT layout IS NOT NULL,preview IS NOT NULL,reopened IS NOT NULL
                 FROM article_workbench_receipts WHERE task=?1",
                [task],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap_or((false,false,false));
            let (layout_done,preview_done,reopened_done)=cols;
            // 手动包同样只在实际所处相位下发:预览未核不发预览续核,
            // 重开未到不发重开续核,避免授权与执行位置错位。
            let position=if preview_done{"reopen_draft"}else{"private_preview"};
            if !layout_done||act!=position{continue}
            let phase_done=if act=="private_preview"{preview_done}else{reopened_done};
            if phase_done{continue}'''
assert old in s
s=s.replace(old,new,1)

# ── auto-resume retryable SQL: disqualify wrong_account + detail-carrying 409 ──
old2='''                let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),
                    coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0),
                    coalesce(sum(CASE WHEN finished_at IS NOT NULL AND json_extract(result,'$.status') IN ('not_completed','transport_failed')
                      AND coalesce(json_extract(result,'$.reason'),'') NOT IN (
                        'article_text_not_equal','article_public_url_invalid',
                        'article_navigation_adapter_missing') THEN 1 ELSE 0 END),0)
                    FROM article_transport_runs WHERE operation=?1 AND action=?2",
                    params![operation,action],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;'''
new2='''                // 自动续领只接「读数未就绪」形状的失败:确定性不符的正文/公开地址/
                // 适配器缺失三个原因之外,wrong_account 与已带回服务端核验拒绝原文的
                // 409(带冒号细节的新客户端回执,例如已载完封面 ID 不符)都不是竞态,
                // 留在原单由原岗处置,不在只读相位自动循环。没有细节的旧 409 无法
                // 区分,维持可重试——那是旧客户端丢证据的形状,不是确定性结论。
                let stats:(i64,i64,i64)=tx.query_row("SELECT count(*),
                    coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0),
                    coalesce(sum(CASE WHEN finished_at IS NOT NULL AND json_extract(result,'$.status') IN ('not_completed','transport_failed')
                      AND coalesce(json_extract(result,'$.reason'),'') NOT IN (
                        'article_text_not_equal','article_public_url_invalid',
                        'article_navigation_adapter_missing','wrong_account')
                      AND coalesce(json_extract(result,'$.reason'),'') NOT LIKE 'article_workbench_refused_4%:%' THEN 1 ELSE 0 END),0)
                    FROM article_transport_runs WHERE operation=?1 AND action=?2",
                    params![operation,action],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;'''
assert old2 in s
s=s.replace(old2,new2,1)
open(p,'w',encoding='utf-8').write(s)
print('transport phase+sql patched')
