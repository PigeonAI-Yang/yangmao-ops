import sqlite3, json
con=sqlite3.connect(r'J:\PigeonYang\yangmao-ops\checks\copy-cover-resume.sqlite3')
for t in ('drafts','draft_versions','draft_layouts'):
    cols=con.execute(f"PRAGMA table_info({t})").fetchall()
    names=[c[1] for c in cols]
    print(t,'cols:',names)
    rows=con.execute(f"SELECT * FROM {t} WHERE fact='C-20261130-06'").fetchall()
    for r in rows:
        d=dict(zip(names,r))
        print(' ',{k:str(v)[:70] for k,v in d.items() if not isinstance(v,(bytes,)) and k not in ('body','text','payload','data','json','layout')})
con.close()
