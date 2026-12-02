import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-copy-check.py'
s=io.open(p,encoding='utf-8').read()
old="PORT=8898"
new="""# strict-mode stubs: the daily-path serve validates site/docs/operations, the
# reader dir and assets/index.html. All three point at inert stub directories
# inside checks/, never at the real site archives.
STUB=r'J:\\PigeonYang\\yangmao-ops\\checks\\ordered-stub'
os.makedirs(os.path.join(STUB,'site','docs','operations'),exist_ok=True)
os.makedirs(os.path.join(STUB,'reader'),exist_ok=True)
os.makedirs(os.path.join(STUB,'assets'),exist_ok=True)
open(os.path.join(STUB,'assets','index.html'),'w').write('<html>stub</html>')

PORT=8898"""
assert old in s
s=s.replace(old,new)
old2="proc=subprocess.Popen([EXE,'serve','--db','state/ops.sqlite3','--port',str(PORT)],cwd=TREE,"
new2=("proc=subprocess.Popen([EXE,'serve','--db','state/ops.sqlite3','--port',str(PORT),"
    "'--site',os.path.join(STUB,'site'),'--reader',os.path.join(STUB,'reader'),'--assets',os.path.join(STUB,'assets')],cwd=TREE,")
assert old2 in s
s=s.replace(old2,new2)
io.open(p,'w',encoding='utf-8').write(s)
import py_compile; py_compile.compile(p,doraise=True)
print('patched6 syntax ok')
