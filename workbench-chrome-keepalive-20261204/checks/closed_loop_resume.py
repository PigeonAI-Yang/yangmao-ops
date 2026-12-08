import sqlite3,os,json,subprocess,time,urllib.request,urllib.error,sys,shutil

BASE=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201"
EXE=BASE+r"\backend-source\target\release\yangmao-ops.exe"
SRC=r"J:\PigeonYang\yangmao-ops\state\ops.sqlite3"
PORT=8875
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
OP8="67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b"
results=[]
def rec(name,ok,detail=""):
    results.append((name,ok,detail))
    print(("PASS" if ok else "FAIL"),name,("- "+detail[:160] if detail else ""))

def fresh_copy(path):
    if os.path.exists(path): os.remove(path)
    for suffix in ("-wal","-shm"):
        if os.path.exists(path+suffix): os.remove(path+suffix)
    conn=sqlite3.connect("file:"+SRC+"?mode=ro",uri=True)
    out=sqlite3.connect(path)
    conn.backup(out); out.close(); conn.close()

def post(body):
    req=urllib.request.Request(f"http://127.0.0.1:{PORT}/api/article-transport",
        data=json.dumps(body).encode(),method="POST",
        headers={"Content-Type":"application/json","X-YM-Extension-Pairing":TOKEN,
                 "Origin":f"http://127.0.0.1:{PORT}","Host":f"127.0.0.1:{PORT}"})
    try:
        with urllib.request.urlopen(req,timeout=10) as r:
            return r.status,json.loads(r.read())
    except urllib.error.HTTPError as e:
        try: payload=e.read().decode()[:300]
        except Exception: payload=""
        return e.code,payload

def next_job(attempt_echo=True,legacy=True):
    return post({"action":"next","engine":"chrome","version":"0.3.55",
                 "capability":"article-transport-v1","legacy_readback":legacy,
                 **({"attempt_echo":True} if attempt_echo else {})})

def hunt_layout(max_rounds=30):
    """call next repeatedly; finish non-target jobs as terminal; return layout job for OP8 if found"""
    seen=[]
    for _ in range(max_rounds):
        st,body=next_job()
        if st!=200: return None,("next http %s %s"%(st,str(body)[:120])),seen
        job=body.get("job")
        if not job: return None,"job null",seen
        seen.append((job.get("action"),job.get("operation","")[:8],job.get("attempt")))
        if job.get("action")=="layout" and job.get("operation")==OP8:
            return job,None,seen
        # finish this job terminally so derive moves on
        post({"action":"report","operation":job["operation"],"run_action":job["action"],
              "task":job["task"],"attempt":job.get("attempt"),
              "result":{"status":"not_completed","reason":"test_harness_skip"}})
    return None,"exhausted rounds",seen

# ---------- main copy ----------
dbpath=BASE+r"\copy.sqlite3"
fresh_copy(dbpath)
c=sqlite3.connect(dbpath)
has_attempt_before=any(r[1]=="attempt" for r in c.execute("PRAGMA table_info(article_transport_runs)"))
c.close()
rec("T0 copy lacks attempt pre-boot", not has_attempt_before)

proc=subprocess.Popen([EXE,"serve","--db",dbpath,"--port",str(PORT)],
    stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
time.sleep(3)
try:
    c=sqlite3.connect(dbpath)
    cols=[r[1] for r in c.execute("PRAGMA table_info(article_transport_runs)")]
    rec("T1 migration adds attempt", "attempt" in cols, str(cols))
    rows=list(c.execute("SELECT operation,action,attempt,task FROM article_transport_runs ORDER BY offered_at"))
    orig5=all(r[2]==1 for r in rows) and len(rows)==5
    rec("T2 five original rows preserved as attempt 1", orig5, f"rows={len(rows)} attempts={sorted(set(r[2] for r in rows))}")
    c.close()

    # T3: without attempt_echo the cover-only re-offer must NOT be dispatched
    st,body=next_job(attempt_echo=False)
    job=body.get("job") if st==200 else None
    bad=job and job.get("action")=="layout" and job.get("operation")==OP8
    rec("T3 no re-offer without attempt_echo", not bad, f"job={job and (job.get('action'),job.get('operation','')[:8])}")
    # if some other job got offered, finish it to keep hunting clean
    if job:
        post({"action":"report","operation":job["operation"],"run_action":job["action"],
              "task":job["task"],"attempt":job.get("attempt"),
              "result":{"status":"not_completed","reason":"test_harness_skip"}})

    # T4: with attempt_echo, layout attempt 2 for OP8 appears eventually
    job,err,seen=hunt_layout()
    rec("T4 layout re-offered as attempt 2", bool(job) and job.get("attempt")==2,
        f"err={err} seen={seen[:8]}")
    if job:
        rec("T4b packet is legacy_cover_only", job["packet"].get("execution")=="legacy_cover_only",
            job["packet"].get("execution","?"))
        rec("T4c packet editor matches original draft",
            job["packet"].get("editor")=="https://x.com/compose/articles/edit/2126728992799731712",
            job["packet"].get("editor","?")[:70])
        op=job["operation"]; task=job["task"]
        # T5: report without attempt -> rejected, nothing settled
        st,body=post({"action":"report","operation":op,"run_action":"layout","task":task,
                      "result":{"status":"not_completed","reason":"x"}})
        rec("T5 report without attempt rejected", st==409, f"http={st} {str(body)[:100]}")
        # T6: report with wrong attempt -> rejected
        st,body=post({"action":"report","operation":op,"run_action":"layout","task":task,"attempt":99,
                      "result":{"status":"not_completed","reason":"x"}})
        rec("T6 report wrong attempt rejected", st==409, f"http={st} {str(body)[:100]}")
        # T6b: report attempt 1 with new result -> first-write-wins rejection
        st,body=post({"action":"report","operation":op,"run_action":"layout","task":task,"attempt":1,
                      "result":{"status":"not_completed","reason":"different"}})
        rec("T6b old attempt cannot be overwritten", st==409, f"http={st} {str(body)[:100]}")
        # T7: correct report attempt 2 -> ok
        st,body=post({"action":"report","operation":op,"run_action":"layout","task":task,"attempt":2,
                      "result":{"status":"not_completed","reason":"controls_missing","phase":"initial_read"}})
        rec("T7 report attempt 2 accepted", st==200 and isinstance(body,dict) and body.get("ok")==True, f"http={st} {str(body)[:80]}")
        # T8: idempotent identical replay
        st,body=post({"action":"report","operation":op,"run_action":"layout","task":task,"attempt":2,
                      "result":{"status":"not_completed","reason":"controls_missing","phase":"initial_read"}})
        rec("T8 identical replay idempotent", st==200, f"http={st}")
        # T9: different result replay rejected
        st,body=post({"action":"report","operation":op,"run_action":"layout","task":task,"attempt":2,
                      "result":{"status":"layout_observed"}})
        rec("T9 divergent replay rejected", st==409, f"http={st}")
        # T10: cap — no third offer
        job2,err2,seen2=hunt_layout(max_rounds=15)
        rec("T10 no third attempt after cap", job2 is None, f"err={err2} seen={seen2[:6]}")

    c=sqlite3.connect(dbpath)
    atts=list(c.execute("SELECT attempt,finished_at IS NOT NULL,substr(coalesce(result,''),1,60) FROM article_transport_runs WHERE operation=? AND action='layout' ORDER BY attempt",(OP8,)))
    print("layout rows now:",atts)
    c.close()
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()

# ---------- access_stop suppression on a second copy ----------
db2=BASE+r"\copy-stopcheck.sqlite3"
fresh_copy(db2)
c=sqlite3.connect(db2)
c.execute("UPDATE article_transport_runs SET result=? WHERE operation=? AND action='layout'",
          (json.dumps({"status":"access_stop","stop":"rate_limit"}),OP8))
c.commit(); c.close()
proc=subprocess.Popen([EXE,"serve","--db",db2,"--port",str(PORT)],
    stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
time.sleep(3)
try:
    job,err,seen=hunt_layout(max_rounds=15)
    rec("T11 access_stop suppresses re-offer", job is None, f"err={err} seen={seen[:6]}")
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()

print()
fails=[n for n,ok,_ in results if not ok]
print("TOTAL",len(results),"FAIL",len(fails),fails if fails else "")
