import sqlite3,os,json,subprocess,time,urllib.request,urllib.error

BASE=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201"
EXE=BASE+r"\backend-source\target\release\yangmao-ops.exe"
SRC=r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"
PORT=8876
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
OP8="67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b"

dbpath=BASE+r"\copy-adaptercheck.sqlite3"
if os.path.exists(dbpath): os.remove(dbpath)
conn=sqlite3.connect("file:"+SRC+"?mode=ro",uri=True)
out=sqlite3.connect(dbpath); conn.backup(out); out.close(); conn.close()
# pretend #8 is a full adapter_required layout, not cover-only
c=sqlite3.connect(dbpath)
c.execute("UPDATE article_workbench_receipts SET expected=json_replace(expected,'$.layout_mode','adapter_required') WHERE task=8")
c.commit(); c.close()

proc=subprocess.Popen([EXE,"serve","--db",dbpath,"--port",str(PORT)],
    stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
time.sleep(3)
def post(body):
    req=urllib.request.Request(f"http://127.0.0.1:{PORT}/api/article-transport",
        data=json.dumps(body).encode(),method="POST",
        headers={"Content-Type":"application/json","X-YM-Extension-Pairing":TOKEN,
                 "Origin":f"http://127.0.0.1:{PORT}","Host":f"127.0.0.1:{PORT}"})
    try:
        with urllib.request.urlopen(req,timeout=10) as r: return r.status,json.loads(r.read())
    except urllib.error.HTTPError as e: return e.code,e.read().decode()[:200]
try:
    offered=[]
    for _ in range(15):
        st,body=post({"action":"next","engine":"chrome","version":"0.3.55",
                      "capability":"article-transport-v1","legacy_readback":True,"attempt_echo":True})
        if st!=200: print("next http",st);break
        job=body.get("job")
        if not job: break
        offered.append((job.get("action"),job.get("operation","")[:8],job.get("attempt")))
        post({"action":"report","operation":job["operation"],"run_action":job["action"],
              "task":job["task"],"attempt":job.get("attempt"),
              "result":{"status":"not_completed","reason":"test_harness_skip"}})
    bad=[o for o in offered if o[1]==OP8[:8]]
    print(("PASS" if not bad else "FAIL"),"T12 adapter_required failure NOT re-offered — offered:",offered[:8])
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()
