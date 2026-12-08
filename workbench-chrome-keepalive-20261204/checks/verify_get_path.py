import sqlite3
db = sqlite3.connect("target/article-transport-schema-45692e71-candidate/verify/scratch.sqlite3")
db.row_factory = sqlite3.Row
op = "e22b2f1553e0fb56be09a0c65687adfb4c4f3d258dae775d"

print("=== 1. operation_belongs 的归属聚合(原 GET 的第一道闸) ===")
r = db.execute("""SELECT CASE WHEN min(task)=max(task) THEN min(task) END FROM (
    SELECT task FROM article_workbench_receipts WHERE operation=?1
    UNION ALL SELECT task FROM article_legacy_readbacks WHERE operation=?1
    UNION ALL SELECT task FROM firefox_draft_create_journal
    WHERE json_extract(CASE WHEN json_valid(baseline) THEN baseline ELSE '{}' END,'$.carrier')='article_workbench'
    AND json_extract(CASE WHEN json_valid(baseline) THEN baseline ELSE '{}' END,'$.operation')=?1)""", (op,)).fetchone()
print("owner:", r[0], "(应为 8)")
r2 = db.execute("SELECT NOT EXISTS(SELECT 1 FROM article_transport_runs WHERE operation=?1 AND task IS NOT ?2)", (op, 8)).fetchone()
print("no conflicting run:", r2[0], "(应为 1)")

print("=== 2. view() 的原 GET 主查询(LEFT JOIN 派发表) ===")
r = db.execute("""SELECT b.operation,b.object,b.expires_at,b.result,r.offered_at,r.result FROM article_legacy_readbacks b
    LEFT JOIN article_transport_runs r ON r.operation=b.operation AND r.action='read_legacy_draft'
    WHERE b.task=?1 ORDER BY b.asked_at DESC LIMIT 1""", (8,)).fetchone()
print("view row:", dict(r) if r else None)

print("=== 3. offered() 派发扫描(22:34 时刻,用当时的 at) ===")
r = db.execute("""SELECT b.task,b.operation,b.day,b.actor,b.object,b.expires_at
    FROM article_legacy_readbacks b JOIN role_work w ON w.id=b.task AND w.day=b.day AND w.assignee=b.actor
    WHERE w.kind='publish' AND w.state='claimed' AND b.result IS NULL
    AND julianday(b.expires_at)>julianday(?1)
    AND NOT EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.operation=b.operation AND r.action='read_legacy_draft')
    ORDER BY b.asked_at""", ("2026-11-30T14:34:30+00:00",)).fetchone()
print("offerable at 22:34:", dict(r) if r else "无")
w = db.execute("SELECT id,kind,state,assignee FROM role_work WHERE id=8").fetchone()
print("role_work #8:", dict(w) if w else None)

print("=== 4. INSERT 显式六列(模拟 next 派发,随后删除) ===")
try:
    db.execute("INSERT INTO article_transport_runs(operation,action,task,offered_at) VALUES(?,?,?,?)",
               (op, "read_legacy_draft", 8, "2026-11-30T14:34:35+00:00"))
    print("INSERT 成功")
    r = db.execute("SELECT action,offered_at,finished_at,result FROM article_transport_runs WHERE task=?1 AND operation=?2 ORDER BY offered_at,action", (8, op)).fetchall()
    print("projection SELECT 读到:", [dict(x) for x in r])
    db.execute("DELETE FROM article_transport_runs WHERE operation=?", (op,))
    db.commit()
    print("已清理模拟行")
except Exception as e:
    print("INSERT ERR:", e)

print("=== 5. report 回执查询(带 task) ===")
try:
    db.execute("INSERT INTO article_transport_runs(operation,action,task,offered_at) VALUES(?,?,?,?)",
               (op, "read_legacy_draft", 8, "2026-11-30T14:34:35+00:00"))
    r = db.execute("SELECT task,result FROM article_transport_runs WHERE operation=?1 AND action=?2", (op, "read_legacy_draft")).fetchone()
    print("report SELECT:", dict(r) if r else None)
    db.execute("UPDATE article_transport_runs SET finished_at=?,result=? WHERE operation=? AND action=?",
               ("2026-11-30T14:35:00+00:00", '{"status":"stop"}', op, "read_legacy_draft"))
    print("report UPDATE 成功, rows:", db.total_changes)
    db.execute("DELETE FROM article_transport_runs WHERE operation=?", (op,))
    db.commit()
    print("已清理")
except Exception as e:
    print("ERR:", e)
db.close()
