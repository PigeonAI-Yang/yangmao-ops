import sqlite3, json, sys, shutil, os
# E1 fix: compare the attempt-1 receipt in the run copy byte-for-byte against the pristine backup.
run=sqlite3.connect('file:checks/copy-preview-run.sqlite3?mode=ro',uri=True)
pristine=sqlite3.connect('file:checks/copy-preview-resume.sqlite3?mode=ro',uri=True)
op='67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b'
a=run.execute("SELECT result,finished_at,offered_at FROM article_transport_runs WHERE operation=? AND action='private_preview' AND attempt=1",(op,)).fetchone()
b=pristine.execute("SELECT result,finished_at,offered_at FROM article_transport_runs WHERE operation=? AND action='private_preview' AND attempt=1",(op,)).fetchone()
print('E1 attempt-1 receipt byte-identical to pre-run copy:',a==b)
if a!=b:
    print('run     :',a)
    print('pristine:',b)
# also confirm attempt-1 content unchanged shape
print('attempt-1 reason still article_title_unconfirmed:',json.loads(a[0])['reason']=='article_title_unconfirmed')
run.close(); pristine.close()
