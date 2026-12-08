p=r'target/article-readonly-resume-20261201/src/article_transport.rs'
s=open(p,encoding='utf-8').read()
old='''            tx.execute("UPDATE article_transport_runs SET finished_at=?4,result=?5
                WHERE operation=?1 AND action=?2 AND attempt=?3",params![operation,act,attempt_no,at,result]).map_err(sql)?;'''
new='''            tx.execute("UPDATE article_transport_runs SET finished_at=?4,result=?5
                WHERE operation=?1 AND action=?2 AND attempt=?3",params![operation,act,attempt_no,at,result]).map_err(sql)?;
            // 手动只读续核是单次授权:其派发的尝试结算(不论成败)即消耗授权,
            // 绝不让一次授权变成确定性不符的自动循环。失败结果随原单回执留证,
            // 继续办理由原岗在原单重新授权。
            if matches!(act.as_str(),"private_preview"|"reopen_draft"){
                tx.execute("UPDATE article_readonly_rechecks SET result=?3
                    WHERE operation=?1 AND action=?2 AND result IS NULL",
                    params![operation,act,at]).map_err(sql)?;
            }'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('consume-at-settle patched')
