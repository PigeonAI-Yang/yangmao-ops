path=r'target/x-thread-transport-20261201/src/x_thread_transport.rs'
src=open(path,encoding='utf-8').read()

# 1) 候选原帖表进 schema
old='''        CREATE TABLE IF NOT EXISTS x_thread_reconciles('''
new='''        CREATE TABLE IF NOT EXISTS x_thread_candidates(
          operation TEXT PRIMARY KEY, url TEXT NOT NULL, seen_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS x_thread_reconciles('''
assert old in src
src=src.replace(old,new,1)

# 2) report 写候选:awaiting_public_readback 且带合法 permalink 候选时入库,
#    覆盖更新——候选不是证据,最新目击优先;已被确认的 permalink 不再改写。
old2='''            crate::browser_work::event(
                &tx,
                task_id,
                "x-thread-transport-report",'''
new2='''            // 候选原帖入库:提交后目击但尚未核实的 permalink 只作下次只读
            // 对账的入口线索,从来不是证据;正文/作者/父子关系仍以公开读回为准。
            if v["result"]["status"].as_str() == Some("awaiting_public_readback") {
                if let Some(url) = v["result"]["permalink"].as_str().filter(|u| {
                    u.strip_prefix("https://x.com/ymtuanlive/status/")
                        .is_some_and(|id| (15..=20).contains(&id.len())
                            && !id.starts_with('0') && id.bytes().all(|b| b.is_ascii_digit()))
                }) {
                    tx.execute(
                        "INSERT INTO x_thread_candidates VALUES(?1,?2,?3)
                         ON CONFLICT(operation) DO UPDATE SET url=excluded.url,seen_at=excluded.seen_at",
                        params![operation, url, at],
                    )
                    .map_err(sql)?;
                }
            }
            crate::browser_work::event(
                &tx,
                task_id,
                "x-thread-transport-report",'''
assert old2 in src,'report anchor missing'
src=src.replace(old2,new2,1)
open(path,'w',encoding='utf-8').write(src)
print('candidates table + report hook added')
