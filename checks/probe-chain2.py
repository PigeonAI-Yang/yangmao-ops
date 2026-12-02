import sqlite3
con = sqlite3.connect('file:checks/thread-loop.sqlite3?mode=ro', uri=True)
print('reconciles:')
for r in con.execute("SELECT operation,action,task,actor,asked_at,expires_at,result IS NOT NULL FROM x_thread_reconciles").fetchall():
    print(' ', r)
print('runs for chain2:')
for r in con.execute("SELECT operation,action,attempt,finished_at IS NOT NULL,substr(result,1,80) FROM x_thread_transport_runs WHERE operation LIKE 'x-thread:2%'").fetchall():
    print(' ', r)
print('segments chain2:')
for r in con.execute("SELECT release_id,segment,permalink IS NOT NULL,intent_at FROM x_thread_segments WHERE release_id=2").fetchall():
    print(' ', r)
