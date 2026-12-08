import sqlite3, json
con=sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro',uri=True)
r=con.execute("SELECT id,day,task,actor,rev,purpose,state,granted_at,deadline,claimed_at,intent_at,lease,receipt,due_at FROM browser_extension_jobs WHERE id=11").fetchone()
if not r:
    print('job 11 missing')
else:
    print('id',r[0],'day',r[1],'task',r[2],'actor',r[3],'rev',r[4],'purpose',r[5],'state',r[6])
    print('granted',r[7],'deadline',r[8],'claimed',r[9],'intent_at',r[10],'lease',r[11],'due_at',r[13])
    try:
        rec=json.loads(r[12]) if r[12] else {}
        print(json.dumps(rec,ensure_ascii=False,indent=1)[:4000])
    except Exception as e:
        print('receipt parse error',e)
con.close()
