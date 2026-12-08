p=r'target/article-readonly-resume-20261201/src/article_transport.rs'
s=open(p,encoding='utf-8').read()
old='''                    tx.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at)
                        VALUES(?1,?2,?3,?4,?5)",params![operation,act,attempt,task_id,at]).map_err(sql)?;
                    json!({"job":job,"channel_enabled":enabled})'''
new='''                    tx.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at)
                        VALUES(?1,?2,?3,?4,?5)",params![operation,act,attempt,task_id,at]).map_err(sql)?;
                    // 手动只读续核是单次授权:派发即消耗,不论成败都不再重复下发。
                    // 失败的结果随原单回执留证,继续办理由原岗重新授权,绝不让
                    // 一次授权变成确定性不符的自动循环。
                    if job["manual_recheck"]==true{
                        tx.execute("UPDATE article_readonly_rechecks SET result=?3
                            WHERE operation=?1 AND action=?2 AND result IS NULL",
                            params![operation,act,at]).map_err(sql)?;
                    }
                    json!({"job":job,"channel_enabled":enabled})'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('grant consume-on-offer patched')
