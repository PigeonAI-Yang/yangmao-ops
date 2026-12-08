path=r'checks/recheck-copy-check.py'
src=open(path,encoding='utf-8').read()
anchor="""    ck('I3 manual rescue offer attempt3',jobI2.get('action')=='private_preview' and jobI2.get('attempt')==3 and jobI2.get('manual_recheck')==True,
        json.dumps({k:(jobI2 or {}).get(k) for k in ['action','attempt','manual_recheck']}))"""
assert anchor in src,'I3 anchor missing'
add="""

    # I4) phase gate direct hit: preview receipt is cleared (chain sits at private_preview),
    # so authorizing reopen_draft must be refused as wrong-phase, not as already-done
    planI4={'action':'article_workbench','actor':'统筹','command':{'step':'plan_readonly_recheck','revision':real_rev,'fingerprint':real_fp,'phase':'reopen_draft'}}
    r=call_ep('/api/days/2026-11-28/role-work/8/browser/draft',planI4)
    ck('I4 wrong-phase reopen plan rejected at gate',r.get('status')==409 and '不在该相位' in r.get('body',''),str(r.get('status'))+' '+r.get('body','')[:140])"""
if 'I4 wrong-phase reopen plan' in src:
    print('already inserted'); raise SystemExit
src=src.replace(anchor,anchor+add,1)
open(path,'w',encoding='utf-8').write(src)
print('inserted I4')
