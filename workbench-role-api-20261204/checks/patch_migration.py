import sys
path = r"target/article-transport-schema-45692e71-candidate/backend-source/src/article_transport.rs"
src = open(path, encoding="utf-8").read()
orig = src

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count} for: {old[:80]!r}"
    src = src.replace(old, new)

# 1. schema(): 恢复 task 列的 CREATE + 补迁移
swap("""    c.execute_batch("CREATE TABLE IF NOT EXISTS article_transport_runs(
      operation TEXT NOT NULL,action TEXT NOT NULL,offered_at TEXT NOT NULL,
      finished_at TEXT,result TEXT,PRIMARY KEY(operation,action));
      CREATE TABLE IF NOT EXISTS article_transport_driver(
        id INTEGER PRIMARY KEY CHECK(id=1),version TEXT NOT NULL,last_seen_at TEXT NOT NULL);")?;
    Ok(())
}

fn has_task_column(c:&Connection)->rusqlite::Result<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('article_transport_runs') WHERE name='task')",
        [],|r|r.get(0))
}
""",
"""    c.execute_batch("CREATE TABLE IF NOT EXISTS article_transport_runs(
      operation TEXT NOT NULL,action TEXT NOT NULL,task INTEGER NOT NULL,offered_at TEXT NOT NULL,
      finished_at TEXT,result TEXT,PRIMARY KEY(operation,action));
      CREATE TABLE IF NOT EXISTS article_transport_driver(
        id INTEGER PRIMARY KEY CHECK(id=1),version TEXT NOT NULL,last_seen_at TEXT NOT NULL);")?;
    // 旧版派发表的 DDL 没有 task 列：首版上线时 INSERT 按全列位置写入直接失败，
    // 22:34 的只读登记因此从未派出。启动时先迁移，之后 task 列恒定存在，
    // 全模块统一走显式列名，不再有五/六列两个形状。
    let missing:bool=c.query_row("SELECT NOT EXISTS(SELECT 1 FROM pragma_table_info('article_transport_runs') WHERE name='task')",
        [],|r|r.get(0))?;
    if missing{
        c.execute_batch("ALTER TABLE article_transport_runs ADD COLUMN task INTEGER")?;
    }
    Ok(())
}
""")

# 2. operation_belongs: 去掉 has_task_column 分支,迁移后恒定检查
swap("""    if owner!=Some(task){return Ok(false);}
    if has_task_column(c).map_err(sql)? {
        return c.query_row("SELECT NOT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND task IS NOT ?2)",params![operation,task],|r|r.get(0)).map_err(sql);
    }
    Ok(true)
}""",
"""    if owner!=Some(task){return Ok(false);}
    c.query_row("SELECT NOT EXISTS(SELECT 1 FROM article_transport_runs
        WHERE operation=?1 AND task IS NOT ?2)",params![operation,task],|r|r.get(0)).map_err(sql)
}""")

# 3. projection: 恢复 task 过滤(迁移后列恒定存在,显式列名)
swap("""        let mut q=c.prepare("SELECT action,offered_at,finished_at,result FROM article_transport_runs
            WHERE operation=?1 ORDER BY offered_at,action").map_err(sql)?;
        let rows=q.query_map([operation],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,""",
"""        let mut q=c.prepare("SELECT action,offered_at,finished_at,result FROM article_transport_runs
            WHERE task=?1 AND operation=?2 ORDER BY offered_at,action").map_err(sql)?;
        let rows=q.query_map(params![task,operation],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,""")

# 4. next INSERT: 单分支显式列名
swap("""                    if has_task_column(&tx).map_err(sql)? {
                        tx.execute("INSERT INTO article_transport_runs(operation,action,task,offered_at)
                            VALUES(?1,?2,?3,?4)",params![operation,act,task_id,at]).map_err(sql)?;
                    }else{
                        tx.execute("INSERT INTO article_transport_runs(operation,action,offered_at)
                            VALUES(?1,?2,?3)",params![operation,act,at]).map_err(sql)?;
                    }""",
"""                    tx.execute("INSERT INTO article_transport_runs(operation,action,task,offered_at)
                        VALUES(?1,?2,?3,?4)",params![operation,act,task_id,at]).map_err(sql)?;""")

# 5. require_offer: 恢复 run.task JOIN
swap("""    let offered:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs run
        JOIN role_work w ON w.id=?1
        WHERE run.operation=?2 AND run.action=?3 AND run.finished_at IS NULL
        AND w.day=?4 AND w.assignee=?5)",
        params![task,operation,action,day,actor],|r|r.get(0)).map_err(sql)?;""",
"""    let offered:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs run
        JOIN role_work w ON w.id=run.task
        WHERE run.task=?1 AND run.operation=?2 AND run.action=?3 AND run.finished_at IS NULL
        AND w.day=?4 AND w.assignee=?5)",
        params![task,operation,action,day,actor],|r|r.get(0)).map_err(sql)?;""")

# 6. media: 恢复 r.task=run.task JOIN
swap("""    let expected:Option<String>=c.query_row("SELECT r.expected FROM article_transport_runs run
        JOIN article_workbench_receipts r ON r.operation=run.operation
        JOIN role_work w ON w.id=r.task WHERE r.task=?1 AND run.operation=?2""",
"""    let expected:Option<String>=c.query_row("SELECT r.expected FROM article_transport_runs run
        JOIN article_workbench_receipts r ON r.task=run.task AND r.operation=run.operation
        JOIN role_work w ON w.id=run.task WHERE run.task=?1 AND run.operation=?2""")

assert "has_task_column" not in src, "residual has_task_column"
open(path, "w", encoding="utf-8", newline="\n").write(src)
print("article_transport.rs patched, lines:", len(src.splitlines()))

# article_creation.rs: 恢复 prior_complete 的 task 过滤
path2 = r"target/article-transport-schema-45692e71-candidate/backend-source/src/article_creation.rs"
src = open(path2, encoding="utf-8").read()
def swap2(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"creation anchor count {n} != {count}: {old[:80]!r}"
    src = src.replace(old, new)
swap2("""            let prior_complete:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
                WHERE operation=?1 AND action='create_draft' AND finished_at IS NOT NULL
                AND json_extract(result,'$.creation_pending')=1)",[operation],|r|r.get(0)).map_err(sql)?;""",
"""            let prior_complete:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
                WHERE task=?1 AND operation=?2 AND action='create_draft' AND finished_at IS NOT NULL
                AND json_extract(result,'$.creation_pending')=1)",params![id,operation],|r|r.get(0)).map_err(sql)?;""")
open(path2, "w", encoding="utf-8", newline="\n").write(src)
print("article_creation.rs patched, lines:", len(src.splitlines()))
