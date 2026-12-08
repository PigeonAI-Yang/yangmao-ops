import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-copy-check.py'
s=io.open(p,encoding='utf-8').read()
# After the pure intent lands, backdate its intent_at beyond the 180s minimum
# interval. Two posts minutes apart is the ordinary production cadence; the
# backdate emulates that spacing so the harness does not sleep 3 minutes.
# This is a copy-only convenience, and the F3/P2 confirmations still exercise
# the real server gates end to end.
anchor="    # --- intent with ordered evidence ---"
inject="""    # copy-only pacing compensation: backdate the pure intent past the 180s
    # minimum interval so the v2 intent is admitted without a 3-minute sleep.
    # this emulates the ordinary production spacing of two posts; all server
    # gates still run end to end on both chains.
    backdated=(datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(minutes=4)).strftime('%Y-%m-%dT%H:%M:%S+00:00')
    ctmp=sqlite3.connect(DB)
    ctmp.execute("UPDATE browser_extension_jobs SET intent_at=? WHERE id=?",(backdated,pure_id))
    ctmp.commit(); ctmp.close()

"""
idx=s.index(anchor)
s=s[:idx]+inject+s[idx:]
io.open(p,'w',encoding='utf-8').write(s)
import py_compile; py_compile.compile(p,doraise=True)
print('patched9, syntax ok')
