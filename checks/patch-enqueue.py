path = "target/writeoff-20261202/src/extension_jobs.rs"
src = open(path, encoding="utf8").read()

old = '''        Some((id,state,intent)) if intent.is_none() && state=="not_submitted" =>{'''
assert src.count(old) == 1
new = '''        Some((id,state,intent)) if state=="not_submitted" && (intent.is_none() ||
            // 人工销账的单保留原提交意图作为防重证据,但平台侧已核实未发出,
            // 与无意图未投出同权重排:重排台账照记旧窗、旧回执与销账事件链,
            // 冻结包正文不变,新尝试本身仍只许提交一次。
            tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events
                WHERE job=?1 AND kind='writeoff')",[id],|r|r.get::<_,bool>(0)).optional().map_err(db)?.flatten().unwrap_or(false)) =>{'''
out = src.replace(old, new, 1)
assert out != src
open(path, "w", encoding="utf8", newline="\n").write(out)
print("enqueue reschedule arm patched")
