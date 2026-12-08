import re
p=r'checks/repro-409-variants.py'
s=open(p,encoding='utf-8').read()
s=s.replace("urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/health',timeout=1); return p",
            "urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/days/2026-11-28',timeout=1); return p")
# guarantee cleanup per variant even on exception
s=s.replace("""    db=fresh_db()
    p=start(db)
    r=call(variant_cmd(obs))
    stop(p)""","""    db=fresh_db()
    p=start(db)
    try:
        r=call(variant_cmd(obs))
    finally:
        stop(p)""")
open(p,'w',encoding='utf-8').write(s)
print('fixed')
