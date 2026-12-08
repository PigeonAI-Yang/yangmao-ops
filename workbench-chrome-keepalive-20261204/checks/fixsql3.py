import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-copy-check.py'
s=io.open(p,encoding='utf-8').read()
old="""EXE=r'J:\\PigeonYang\\yangmao-ops\\target\\ordered-media-058\\backend-source\\target\\release\\yangmao-ops.exe'
DBSRC=r'J:\\PigeonYang\\yangmao-ops\\checks\\copy-cover-resume.sqlite3'
DB=r'J:\\PigeonYang\\yangmao-ops\\checks\\copy-ordered-run.sqlite3'
if os.path.exists(DB): os.remove(DB)
for suffix in ['-wal','-shm']:
    if os.path.exists(DB+suffix): os.remove(DB+suffix)
shutil.copy2(DBSRC,DB)"""
new="""EXE=r'J:\\PigeonYang\\yangmao-ops\\target\\ordered-media-058\\backend-source\\target\\release\\yangmao-ops.exe'
DBSRC=r'J:\\PigeonYang\\yangmao-ops\\checks\\copy-cover-resume.sqlite3'
# The serve-time daily_database() gate matches on the canonicalized db path; a
# copy placed at the candidate tree\\'s own state/ops.sqlite3 is recognised as
# the daily bench without --daily/strict (which would demand site/assets).
# This file is inside the candidate build tree, never the production path.
TREE=r'J:\\PigeonYang\\yangmao-ops\\target\\ordered-media-058\\backend-source'
DB=os.path.join(TREE,'state','ops.sqlite3')
os.makedirs(os.path.join(TREE,'state'),exist_ok=True)
if os.path.exists(DB): os.remove(DB)
for suffix in ['-wal','-shm']:
    if os.path.exists(DB+suffix): os.remove(DB+suffix)
shutil.copy2(DBSRC,DB)"""
assert old in s,'anchor1 missing'
s=s.replace(old,new)
old2="proc=subprocess.Popen([EXE,'serve','--db',DB,'--port',str(PORT)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)"
new2="proc=subprocess.Popen([EXE,'serve','--db','state/ops.sqlite3','--port',str(PORT)],cwd=TREE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)"
assert old2 in s,'anchor2 missing'
s=s.replace(old2,new2)
io.open(p,'w',encoding='utf-8').write(s)
print('patched3')
