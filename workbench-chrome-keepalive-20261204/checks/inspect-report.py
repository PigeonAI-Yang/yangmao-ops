p=r'target/article-readonly-resume-20261201/src/article_transport.rs'
s=open(p,encoding='utf-8').read()
old='''                    // 手动只读续核是单次授权:派发即消耗,不论成败都不再重复下发。
                    // 失败的结果随原单回执留证,继续办理由原岗重新授权,绝不让
                    // 一次授权变成确定性不符的自动循环。
                    if job["manual_recheck"]==true{
                        tx.execute("UPDATE article_readonly_rechecks SET result=?3
                            WHERE operation=?1 AND action=?2 AND result IS NULL",
                            params![operation,act,at]).map_err(sql)?;
                    }
                    json!({"job":job,"channel_enabled":enabled})'''
new='''                    json!({"job":job,"channel_enabled":enabled})'''
assert old in s
s=s.replace(old,new,1)

# find report settle site: UPDATE article_transport_runs SET finished_at
i=s.find('"report"=>{')
seg=s[i:i+4000]
j=seg.find('UPDATE article_transport_runs')
print('--- report settle context ---')
print(seg[max(0,j-300):j+900])
