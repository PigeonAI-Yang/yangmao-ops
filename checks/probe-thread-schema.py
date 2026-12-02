import sqlite3
con = sqlite3.connect('checks/thread-loop.sqlite3')
print('x_thread_releases cols:', [c[1] for c in con.execute("PRAGMA table_info(x_thread_releases)")])
print('x_thread_segments cols:', [c[1] for c in con.execute("PRAGMA table_info(x_thread_segments)")])
