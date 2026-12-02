import subprocess, sqlite3, urllib.request, urllib.error, json, time, datetime, os, sys

# start server on the same copy db (jobs already in unknown state from the prior run)
TREE=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source'
EXE=os.path.join(TREE,'target','release','yangmao-ops.exe')
DB=os.path.join(TREE,'state','ops.sqlite3')
STUB=r'J:\PigeonYang\yangmao-ops\checks\ordered-stub'
PORT=8899
proc=subprocess.Popen([EXE,'serve','--db','state/ops.sqlite3','--port',str(PORT),
    '--site',os.path.join(STUB,'site'),'--reader',os.path.join(STUB,'reader'),'--assets',os.path.join(STUB,'assets')],
    cwd=TREE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
def call(payload):
    req=urllib.request.Request(f'http://127.0.0.1:{PORT}/api/browser-extension/jobs',
        data=json.dumps(payload).encode(),
        headers={'Content-Type':'application/json','Origin':f'http://127.0.0.1:{PORT}','Host':f'127.0.0.1:{PORT}'})
    try:
        with urllib.request.urlopen(req,timeout=10) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {'http_error':e.code,'body':e.read().decode()[:400]}

def iso(dt): return dt.strftime('%Y-%m-%dT%H:%M:%S+00:00')

try:
    for _ in range(40):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/health',timeout=1); break
        except Exception: time.sleep(0.25)
    con=sqlite3.connect(DB)
    pkg=json.loads(con.execute("SELECT package FROM browser_extension_jobs WHERE id=14").fetchone()[0])
    intent_at=con.execute("SELECT intent_at FROM browser_extension_jobs WHERE id=14").fetchone()[0]
    lease=con.execute("SELECT lease FROM browser_extension_jobs WHERE id=14").fetchone()[0]
    con.close()
    print('intent_at:',intent_at,'lease:',lease)
    now=datetime.datetime.now(datetime.timezone.utc)
    permalink='https://x.com/ymtuanlive/status/2127999999999999001'
    base={'body':pkg['body'],'account':'@ymtuanlive','image_count':2,
        'media_order_proof':'stable_media_ids',
        'media_items':[{'position':1,'loaded':True,'media_id':'mV1fake0001x'},
                       {'position':2,'loaded':True,'media_id':'mV2fake0002x'}],
        'permalink':permalink,'published_at':iso(now)}
    # diagnosis 1: exact body match?
    r=call({'action':'finish','engine':'chrome','version':'0.3.63','id':14,'lease':lease,'state':'confirmed','receipt':base})
    print('exact receipt:',json.dumps(r)[:200])
    # vary one at a time
    variants={
        'no_proof':{**base,'media_order_proof':'positional_aspect'},
        'no_items':{k:v for k,v in base.items() if k!='media_items'},
        'count0':{**base,'image_count':0},
    }
    for name,rec in variants.items():
        r=call({'action':'finish','engine':'chrome','version':'0.3.63','id':14,'lease':lease,'state':'confirmed','receipt':rec})
        print(name,':',json.dumps(r)[:160])
finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()
