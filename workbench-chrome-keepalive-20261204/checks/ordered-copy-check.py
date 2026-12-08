# Closed-loop copy verification of the ordered-media (v2) capability gates and
# evidence chain: run the ordered-media candidate exe against a backup copy of
# the production db, synthesize v2/pure jobs borrowing REAL draft fingerprints,
# and drive the real /api/browser-extension/jobs endpoint end to end.
import subprocess, sqlite3, urllib.request, urllib.error, json, time, os, sys, shutil, datetime

EXE=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source\target\release\yangmao-ops.exe'
DBSRC=r'J:\PigeonYang\yangmao-ops\checks\copy-cover-resume.sqlite3'
# The serve-time daily_database() gate matches on the canonicalized db path; a
# copy placed at the candidate tree\'s own state/ops.sqlite3 is recognised as
# the daily bench without --daily/strict (which would demand site/assets).
# This file is inside the candidate build tree, never the production path.
TREE=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\backend-source'
DB=os.path.join(TREE,'state','ops.sqlite3')
os.makedirs(os.path.join(TREE,'state'),exist_ok=True)
if os.path.exists(DB): os.remove(DB)
for suffix in ['-wal','-shm']:
    if os.path.exists(DB+suffix): os.remove(DB+suffix)
shutil.copy2(DBSRC,DB)

now=datetime.datetime.now(datetime.timezone.utc)
def iso(dt): return dt.strftime('%Y-%m-%dT%H:%M:%S+00:00')
def isonow(): return iso(datetime.datetime.now(datetime.timezone.utc))
SHA_A='a'*64; SHA_B='b'*64; SHA_C='c'*64; SHA_D='d'*64

con=sqlite3.connect(DB)
con.execute('PRAGMA journal_mode=WAL')

def real_pkg(task):
    row=con.execute("SELECT package FROM browser_extension_jobs WHERE task=? AND purpose='publish' ORDER BY id DESC LIMIT 1",(task,)).fetchone()
    return json.loads(row[0])

# v2 job on task 33 (Raycast): real package, media key replaced by ordered images
p33=real_pkg(33)
pkg_v2={k:v for k,v in p33.items() if k!='media'}
pkg_v2['schema']='x_short_media_v2'
pkg_v2['images']=[
    {'position':1,'id':SHA_A,'mime':'image/jpeg','bytes':111,'href':'/api/days/2026-11-30/media/C-20261130-06/'+SHA_A},
    {'position':2,'id':SHA_B,'mime':'image/jpeg','bytes':222,'href':'/api/days/2026-11-30/media/C-20261130-06/'+SHA_B}]
# pure job on task 31: real package, media stripped to pure-text shape
p31=real_pkg(31)
pkg_pure={k:v for k,v in p31.items() if k!='media'}
# v2u unknown-state job on task 30 for reconcile tests
p30=real_pkg(30)
pkg_v2u={k:v for k,v in p30.items() if k!='media'}
pkg_v2u['schema']='x_short_media_v2'
pkg_v2u['images']=[
    {'position':1,'id':SHA_C,'mime':'image/jpeg','bytes':111,'href':'/x/'+SHA_C},
    {'position':2,'id':SHA_D,'mime':'image/jpeg','bytes':222,'href':'/x/'+SHA_D}]

due_v2=iso(now-datetime.timedelta(minutes=10))
due_pure=iso(now-datetime.timedelta(minutes=5))
deadline=iso(now+datetime.timedelta(hours=2))
granted=iso(now-datetime.timedelta(minutes=11))
intent_past=iso(now-datetime.timedelta(minutes=10))
claimed_past=iso(now-datetime.timedelta(minutes=12))

def ins_job(task,rev,pkg,state,due,claimed,intent):
    cur=con.execute("INSERT INTO browser_extension_jobs(day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,claimed_at,intent_at,due_at) VALUES('2026-11-30',?,?,?, 'publish','chrome',?,?,?,?,?,?,?)",
        (task,'统筹',rev,json.dumps(pkg,ensure_ascii=False),state,granted,deadline,claimed,intent,due))
    return cur.lastrowid

v2_id=ins_job(33,99,pkg_v2,'queued',due_v2,None,None)
pure_id=ins_job(31,99,pkg_pure,'queued',due_pure,None,None)
v2u_id=ins_job(30,99,pkg_v2u,'unknown',due_v2,claimed_past,intent_past)

# stored attachment evidence for the unknown job (as if intent landed earlier)
ev_u={'kind':'ordered_original_upload','empty_before_upload':True,'upload_count':1,'upload_error':False,
 'bound_files':[{'position':1,'sha256':SHA_C},{'position':2,'sha256':SHA_D}],
 'tiles':[{'position':1,'proof':'continuity_media_id','chain':'positional_node_continuity','loaded':True,'media_id':'mU1fake0001x'},
          {'position':2,'proof':'continuity_media_id','chain':'positional_node_continuity','loaded':True,'media_id':'mU2fake0002x'}]}
con.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?,'attachment',?,?,?)",
    (v2u_id,claimed_past,intent_past,json.dumps(ev_u)))

# schedule authorization for the v2 job's coordinates, in consumed state
auth_row=con.execute("SELECT rowid,state FROM short_schedule_authorizations WHERE day='2026-11-30' AND fact=? AND rev=2",(p33['fact'],)).fetchone()
if auth_row:
    con.execute("UPDATE short_schedule_authorizations SET state='extension_dispatch',platform_evidence=NULL WHERE rowid=?",(auth_row[0],))
    auth_mode='updated existing rowid %s (was %s)'%(auth_row[0],auth_row[1])
else:
    con.execute("INSERT INTO short_schedule_authorizations(day,fact,rev,digest,role_task,target_at,actor,authorized_at,authorization,state,platform_evidence) VALUES('2026-11-30',?,2,?,?,?,'统筹',?,'copy verification synthetic','extension_dispatch',NULL)",
        (p33['fact'],p33['fingerprint'],p33.get('source_task') or 0,iso(now+datetime.timedelta(hours=1)),iso(now)))
    auth_mode='inserted new row'
con.commit(); con.close()

# strict-mode stubs: the daily-path serve validates site/docs/operations, the
# reader dir and assets/index.html. All three point at inert stub directories
# inside checks/, never at the real site archives.
STUB=r'J:\PigeonYang\yangmao-ops\checks\ordered-stub'
os.makedirs(os.path.join(STUB,'site','docs','operations'),exist_ok=True)
os.makedirs(os.path.join(STUB,'reader'),exist_ok=True)
os.makedirs(os.path.join(STUB,'assets'),exist_ok=True)
open(os.path.join(STUB,'assets','index.html'),'w').write('<html>stub</html>')

PORT=8898
proc=subprocess.Popen([EXE,'serve','--db','state/ops.sqlite3','--port',str(PORT),'--site',os.path.join(STUB,'site'),'--reader',os.path.join(STUB,'reader'),'--assets',os.path.join(STUB,'assets')],cwd=TREE,stdout=open(r'J:\PigeonYang\yangmao-ops\checks\ordered-serve-out.log','wb'),stderr=open(r'J:\PigeonYang\yangmao-ops\checks\ordered-serve-err.log','wb'))
TOKEN=os.environ['YANGMAO_TEST_PAIRING_TOKEN']
def call(payload):
    req=urllib.request.Request(f'http://127.0.0.1:{PORT}/api/browser-extension/jobs',
        data=json.dumps(payload).encode(),
        headers={'Content-Type':'application/json','Origin':f'http://127.0.0.1:{PORT}','Host':f'127.0.0.1:{PORT}','X-YM-Extension-Pairing':TOKEN})
    try:
        with urllib.request.urlopen(req,timeout=10) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {'http_error':e.code,'body':e.read().decode()[:400]}

def sql(q,args=()):
    c=sqlite3.connect(DB); r=c.execute(q,args).fetchall(); c.close(); return r

results=[]
def ck(name,cond,extra=''):
    results.append((name,bool(cond),extra))

OLD={'action':'next','engine':'chrome','version':'0.3.61'}
CAP={'action':'next','engine':'chrome','version':'0.3.63','ordered_media':True}
PROTO='account-home-v6'

try:
    for _ in range(40):
        try:
            urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/health',timeout=1); break
        except Exception: time.sleep(0.25)

    print('setup: auth',auth_mode,'| v2 job',v2_id,'pure job',pure_id,'v2u job',v2u_id)

    # --- next capability gate ---
    r=call(OLD)
    ck('N1 old client skips earlier v2, picks pure',r.get('job',{}).get('id')==pure_id,json.dumps(r)[:150])
    r=call(CAP)
    ck('N2 capable client picks earlier v2',r.get('job',{}).get('id')==v2_id,json.dumps(r)[:150])

    # --- claim v2 with old client: blocked, job NOT neutralized ---
    r=call({'action':'claim','engine':'chrome','version':'0.3.61','protocol':PROTO,'id':v2_id})
    ck('C1 old client claim v2 -> upgrade_required',r.get('upgrade_required')=='ordered_media' and r.get('job') is None,json.dumps(r)[:150])
    st=sql("SELECT state FROM browser_extension_jobs WHERE id=?",(v2_id,))[0][0]
    ck('C2 v2 job stays queued after capability block',st=='queued','state='+st)
    # old client can still claim the pure job normally (regression: gate does not block v1 shapes)
    r=call({'action':'claim','engine':'chrome','version':'0.3.61','protocol':PROTO,'id':pure_id})
    pure_lease=(r.get('job') or {}).get('lease')
    ck('C3 old client claim pure -> lease (v1 path intact)',bool(pure_lease),json.dumps(r)[:200])

    # --- claim v2 with capable client: full path needs fingerprint match ---
    r=call({'action':'claim','engine':'chrome','version':'0.3.63','protocol':PROTO,'id':v2_id,'ordered_media':True})
    v2_lease=(r.get('job') or {}).get('lease')
    ck('C4 capable client claim v2 -> lease',bool(v2_lease),json.dumps(r)[:200])

    # --- pure-text regression first: completes before any intent lands, no budget wait ---
    if pure_lease:
        r=call({'action':'intent','engine':'chrome','version':'0.3.61','id':pure_id,'lease':pure_lease,
            'account':'@ymtuanlive','account_binding':'same_document_home_to_composer',
            'body':pkg_pure['body'],'media_sha256':None,
            'attachment_evidence':{'kind':'text_only','attachment_count':0,'upload_error':False}})
        ck('P1 pure text intent accepted',r.get('intent_at') is not None or r.get('recorded')==True or r.get('budget_wait')==True,json.dumps(r)[:200])
        permalink_p='https://x.com/ymtuanlive/status/2127999999999999003'
        receipt_p={'body':pkg_pure['body'],'account':'@ymtuanlive','image_count':0,
            'permalink':permalink_p,'published_at':isonow()}
        r=call({'action':'finish','engine':'chrome','version':'0.3.61','id':pure_id,'lease':pure_lease,'state':'confirmed','receipt':receipt_p})
        ck('P2 pure text finish confirmed (image_count=0 rule)',r.get('state')=='confirmed',json.dumps(r)[:200])

    # copy-only pacing compensation: backdate the pure intent past the 180s
    # minimum interval so the v2 intent is admitted without a 3-minute sleep.
    # this emulates the ordinary production spacing of two posts; all server
    # gates still run end to end on both chains.
    backdated=(datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(minutes=4)).strftime('%Y-%m-%dT%H:%M:%S+00:00')
    ctmp=sqlite3.connect(DB)
    ctmp.execute("UPDATE browser_extension_jobs SET intent_at=? WHERE id=?",(backdated,pure_id))
    ctmp.commit(); ctmp.close()

    # --- intent with ordered evidence ---
    if v2_lease:
        ev={'kind':'ordered_original_upload','empty_before_upload':True,'upload_count':1,'upload_error':False,
            'bound_files':[{'position':1,'sha256':SHA_A},{'position':2,'sha256':SHA_B}],
            'tiles':[{'position':1,'proof':'continuity_media_id','chain':'positional_node_continuity','loaded':True,'media_id':'mV1fake0001x'},
                     {'position':2,'proof':'continuity_media_id','chain':'positional_node_continuity','loaded':True,'media_id':'mV2fake0002x'}]}
        r=call({'action':'intent','engine':'chrome','version':'0.3.63','id':v2_id,'lease':v2_lease,
            'account':'@ymtuanlive','account_binding':'same_document_home_to_composer',
            'body':pkg_v2['body'],'media_sha256':None,'attachment_evidence':ev})
        ck('I1 intent with ordered evidence accepted',r.get('intent_at') is not None or r.get('recorded')==True,json.dumps(r)[:200])
        if r.get('budget_wait'):
            ck('I1x budget wait instead (report)',False,'budget_wait: '+json.dumps(r)[:200])
        evrows=sql("SELECT body FROM browser_extension_preparation_events WHERE job=? AND kind='attachment'",(v2_id,))
        ck('I2 attachment event persisted',len(evrows)==1 and 'mV1fake0001x' in evrows[0][0])
        st=sql("SELECT state FROM browser_extension_jobs WHERE id=?",(v2_id,))[0][0]
        ck('I3 job state unknown after intent',st=='unknown','state='+st)

        # --- finish confirmed: correct order -> confirmed + auth writeback ---
        permalink='https://x.com/ymtuanlive/status/2127999999999999001'
        receipt={'body':pkg_v2['body'],'account':'@ymtuanlive','image_count':2,
            'media_order_proof':'stable_media_ids',
            'media_items':[{'position':1,'loaded':True,'media_id':'mV1fake0001x'},
                           {'position':2,'loaded':True,'media_id':'mV2fake0002x'}],
            'permalink':permalink,'published_at':isonow()}
        r=call({'action':'finish','engine':'chrome','version':'0.3.63','id':v2_id,'lease':v2_lease,'state':'confirmed','receipt':receipt})
        ck('F1 finish confirmed accepted',r.get('state')=='confirmed',json.dumps(r)[:200])
        st=sql("SELECT state FROM browser_extension_jobs WHERE id=?",(v2_id,))[0][0]
        ck('F2 job state confirmed in db',st=='confirmed','state='+st)
        au=sql("SELECT state,platform_evidence FROM short_schedule_authorizations WHERE day='2026-11-30' AND fact=? AND rev=2",(p33['fact'],))
        ck('F3 authorization closed with permalink evidence',au and au[0][0]=='confirmed' and au[0][1]==permalink,str(au)[:200])

        # --- finish confirmed: swapped ids must be rejected (same-ratio swap counterexample) ---
        # reuse the unknown job v2u for the negative test below; here also test v2 already-terminal rejection
        r=call({'action':'finish','engine':'chrome','version':'0.3.63','id':v2_id,'lease':v2_lease,'state':'confirmed','receipt':receipt})
        ck('F4 replay finish on terminal job rejected',r.get('http_error') is not None or 'error' in json.dumps(r),json.dumps(r)[:150])

    # --- reconcile capability gate on the unknown v2 job ---
    permalink_u='https://x.com/ymtuanlive/status/2127999999999999002'
    r=call({'action':'reconcile','engine':'chrome','version':'0.3.61','id':v2u_id,'permalink':permalink_u})
    ck('R1 old client reconcile v2 rejected with capability reason',r.get('http_error') is not None,json.dumps(r)[:200])
    r=call({'action':'reconcile','engine':'chrome','version':'0.3.63','id':v2u_id,'permalink':permalink_u,'ordered_media':True})
    jobu=r.get('job') or {}
    ck('R2 capable client reconcile v2 -> lease',bool(jobu.get('lease')),json.dumps(r)[:200])
    ck('R3 server provides ordered_proven_ids from stored evidence',jobu.get('ordered_proven_ids')==['mU1fake0001x','mU2fake0002x'],json.dumps(jobu.get('ordered_proven_ids')))
    if jobu.get('lease'):
        # swapped-order readback must NOT confirm
        receipt_swap={'body':pkg_v2u['body'],'account':'@ymtuanlive','image_count':2,
            'media_order_proof':'stable_media_ids',
            'media_items':[{'position':1,'loaded':True,'media_id':'mU2fake0002x'},
                           {'position':2,'loaded':True,'media_id':'mU1fake0001x'}],
            'permalink':permalink_u,'published_at':isonow()}
        r=call({'action':'finish','engine':'chrome','version':'0.3.63','id':v2u_id,'lease':jobu['lease'],'state':'confirmed','receipt':receipt_swap})
        ck('R4 swapped-order readback rejected (same-ratio swap cannot confirm)',r.get('http_error') is not None,json.dumps(r)[:150])
        st=sql("SELECT state FROM browser_extension_jobs WHERE id=?",(v2u_id,))[0][0]
        ck('R5 job stays unknown after swapped rejection',st=='unknown','state='+st)
        # correct-order readback confirms
        receipt_ok={'body':pkg_v2u['body'],'account':'@ymtuanlive','image_count':2,
            'media_order_proof':'stable_media_ids',
            'media_items':[{'position':1,'loaded':True,'media_id':'mU1fake0001x'},
                           {'position':2,'loaded':True,'media_id':'mU2fake0002x'}],
            'permalink':permalink_u,'published_at':isonow()}
        r=call({'action':'finish','engine':'chrome','version':'0.3.63','id':v2u_id,'lease':jobu['lease'],'state':'confirmed','receipt':receipt_ok})
        ck('R6 correct-order reconcile readback confirms',r.get('state')=='confirmed',json.dumps(r)[:150])

finally:
    proc.terminate()
    try: proc.wait(timeout=5)
    except Exception: proc.kill()

fails=[n for n,c,_ in results if not c]
for n,c,x in results:
    print(('PASS' if c else 'FAIL'),n,'' if c else x)
print(len(results)-len(fails),'passed,',len(fails),'failed')
sys.exit(1 if fails else 0)
