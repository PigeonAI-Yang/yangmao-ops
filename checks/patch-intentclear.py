path = "target/writeoff-20261202/src/extension_jobs.rs"
src = open(path, encoding="utf8").read()
old = '''            tx.execute("UPDATE browser_extension_jobs SET state='queued',granted_at=?2,deadline=?3,due_at=?4,
                package=?5,engine=?6,actor=?7,claimed_at=NULL,lease=NULL,receipt=NULL WHERE id=?1",
                params![id,at,until.to_rfc3339(),due.to_rfc3339(),p.to_string(),engine,actor]).map_err(db)?;'''
assert src.count(old) == 1
new = '''            // 无意图终态与销账单一律清当前尝试的 intent_at:无意图的本来
            // 就是 NULL;销账单的原意图时间已经完整存进 writeoff 事件与
            // 重排台账的 prior_receipt,新尝试必须能登记自己的提交意图——
            // 留着旧 intent_at 会让新尝试在 intent 守卫处永远被拒,重排
            // 形同虚设,而且 queued/preparing 投影会误显「提交进行中」。
            tx.execute("UPDATE browser_extension_jobs SET state='queued',granted_at=?2,deadline=?3,due_at=?4,
                package=?5,engine=?6,actor=?7,claimed_at=NULL,lease=NULL,receipt=NULL,intent_at=NULL WHERE id=?1",
                params![id,at,until.to_rfc3339(),due.to_rfc3339(),p.to_string(),engine,actor]).map_err(db)?;'''
out = src.replace(old, new, 1)
assert out != src
open(path, "w", encoding="utf8", newline="\n").write(out)
print("intent_at cleared on reschedule")
