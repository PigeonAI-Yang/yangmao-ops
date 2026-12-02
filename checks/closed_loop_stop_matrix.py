import sqlite3,os,json,subprocess,time,urllib.request,urllib.error

BASE=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201"
EXE=BASE+r"\backend-source\target\release\yangmao-ops.exe"
SRC=r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"
PORT=8877
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
OP8="67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b"
results=[]
def rec(name,ok,detail=""):
    results.append((name,ok,detail))
    print(("PASS" if ok else "FAIL"),name,("- "+str(detail)[:150] if detail else ""))

def fresh_copy(path,mutate=None):
    if os.path.exists(path): os.remove(path)
    for suffix in ("-wal","-shm"):
        if os.path.exists(path+suffix): os.remove(path+suffix)
    conn=sqlite3.connect("file:"+SRC+"?mode=ro",uri=True)
    out=sqlite3.connect(path)
    conn.backup(out); out.close(); conn.close()
    if mutate:
        c=sqlite3.connect(path); mutate(c); c.commit(); c.close()

def post(body):
    req=urllib.request.Request(f"http://127.0.0.1:{PORT}/api/article-transport",
        data=json.dumps(body).encode(),method="POST",
        headers={"Content-Type":"application/json","X-YM-Extension-Pairing":TOKEN,
                 "Origin":f"http://127.0.0.1:{PORT}","Host":f"127.0.0.1:{PORT}"})
    try:
        with urllib.request.urlopen(req,timeout=10) as r: return r.status,json.loads(r.read())
    except urllib.error.HTTPError as e: return e.code,e.read().decode()[:200]

def hunt_layout(max_rounds=20):
    seen=[]
    for _ in range(max_rounds):
        st,body=post({"action":"next","engine":"chrome","version":"0.3.55",
                      "capability":"article-transport-v1","legacy_readback":True,"attempt_echo":True})
        if st!=200: return None,f"next http {st}",seen
        job=body.get("job")
        if not job: return None,"job null",seen
        seen.append((job.get("action"),job.get("operation","")[:8],job.get("attempt")))
        if job.get("action")=="layout" and job.get("operation")==OP8:
            return job,None,seen
        post({"action":"report","operation":job["operation"],"run_action":job["action"],
              "task":job["task"],"attempt":job.get("attempt"),
              "result":{"status":"not_completed","reason":"test_harness_skip"}})
    return None,"exhausted",seen

def boot_and_hunt(dbpath):
    proc=subprocess.Popen([EXE,"serve","--db",dbpath,"--port",str(PORT)],
        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    time.sleep(3)
    try:
        return hunt_layout()
    finally:
        proc.terminate()
        try: proc.wait(timeout=5)
        except Exception: proc.kill()

# T13: cross-action access_stop (private_preview) + layout not_completed -> must NOT re-offer
def m13(c):
    c.execute("INSERT INTO article_transport_runs(operation,action,task,offered_at,finished_at,result) VALUES(?,?,?,?,?,?)",
        (OP8,"private_preview",8,"2026-11-30T18:24:00Z","2026-11-30T18:24:05Z",
         json.dumps({"status":"access_stop","stop":"rate_limit"})))
p13=BASE+r"\copy-t13.sqlite3"
fresh_copy(p13,m13)
job,err,seen=boot_and_hunt(p13)
rec("T13 cross-action access_stop suppresses resume", job is None, f"err={err} seen={seen[:6]}")

# T14: cross-action access_stop + total=0 (no layout row at all) -> must NOT dispatch
def m14(c):
    c.execute("DELETE FROM article_transport_runs WHERE operation=? AND action='layout'",(OP8,))
    c.execute("INSERT INTO article_transport_runs(operation,action,task,offered_at,finished_at,result) VALUES(?,?,?,?,?,?)",
        (OP8,"private_preview",8,"2026-11-30T18:24:00Z","2026-11-30T18:24:05Z",
         json.dumps({"status":"access_stop","stop":"rate_limit"})))
p14=BASE+r"\copy-t14.sqlite3"
fresh_copy(p14,m14)
job,err,seen=boot_and_hunt(p14)
rec("T14 access_stop with zero layout rows suppressed", job is None, f"err={err} seen={seen[:6]}")

# T15: non-stopped synthesized row + layout failure -> resume still offered (positive control)
def m15(c):
    c.execute("INSERT INTO article_transport_runs(operation,action,task,offered_at,finished_at,result) VALUES(?,?,?,?,?,?)",
        (OP8,"private_preview",8,"2026-11-30T18:24:00Z","2026-11-30T18:24:05Z",
         json.dumps({"status":"not_completed","reason":"x"})))
p15=BASE+r"\copy-t15.sqlite3"
fresh_copy(p15,m15)
job,err,seen=boot_and_hunt(p15)
rec("T15 non-stopped failure still resumes at attempt 2", bool(job) and job.get("attempt")==2, f"err={err} seen={seen[:6]}")

for f in (p13,p14,p15):
    for suffix in ("","-wal","-shm",".task-clock.lock"):
        try: os.remove(f+suffix)
        except Exception: pass
fails=[n for n,ok,_ in results if not ok]
print("TOTAL",len(results),"FAIL",len(fails),fails if fails else "")
