import sqlite3
con = sqlite3.connect('file:checks/thread-loop.sqlite3?mode=ro', uri=True)
for r in con.execute("SELECT operation,action,asked_at,result FROM x_thread_reconciles").fetchall():
    print(' ', r)
print('runs detail:')
for r in con.execute("SELECT operation,action,attempt,offered_at,finished_at FROM x_thread_transport_runs WHERE operation LIKE 'x-thread:2%' ORDER BY offered_at").fetchall():
    print(' ', r)
