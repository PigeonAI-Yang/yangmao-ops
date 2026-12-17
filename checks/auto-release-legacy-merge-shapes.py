"""Isolated checks for the single pinned first-release merge exception."""
import importlib.util
import json
import sys
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'desktop-packaging'))
import release_flow as flow
spec=importlib.util.spec_from_file_location('stage_auto_release', ROOT/'packaging-runner'/'auto-release.py')
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

BASE='d211b9f58361d4331c049151a163781ec1840e7b'
E=mod.LEGACY_FIRST_RELEASE
REAL={
 20:{'head':E['head'],'merge':E['merge'],'parents':E['parents'],'head_tree':E['head_tree'],'merge_tree':E['merge_tree']},
 22:{'head':'2ec012847ef666955c96bdb9c81a65e9cbcc0630','merge':'d4163e068a5dbf5c598baaa0a8a82dee3686bf07','parents':['6489b0fd38326de4e9e04f70ce34e51003b4319c','2ec012847ef666955c96bdb9c81a65e9cbcc0630'],'head_tree':'c7b4c8445333ac4f3e4895f92223a9c10dfb0c5a','merge_tree':'172f1ed97e9cb408d94cc164b66808fb4ab73f9a'},
 23:{'head':'f6805b1d4c8cf4faf1d2a318e911fc18c582a20f','merge':'df388d29a74b2f19f6ad47a88efc15b7be479a83','parents':['d4163e068a5dbf5c598baaa0a8a82dee3686bf07','f6805b1d4c8cf4faf1d2a318e911fc18c582a20f'],'head_tree':'355e7faa20793cc2cdb107c6f75f02218dce2fb3','merge_tree':'c85fadc3df2f9926aa9395405a57035ba99e28a5'},
 24:{'head':'4'*40,'merge':'5'*40,'parents':['df388d29a74b2f19f6ad47a88efc15b7be479a83','4'*40],'head_tree':'6'*40,'merge_tree':'7'*40},
}
SNAP='df388d29a74b2f19f6ad47a88efc15b7be479a83'
CHAIN=[REAL[23]['merge'],REAL[22]['merge'],REAL[20]['merge']]
results=[]
def check(name, ok, detail=''):
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f': {detail}' if detail else ''))
    results.append(ok)

def info(pr):
    r=REAL[pr]
    return {'base':'main','head':r['head'],'merged':r['merge']}

# Narrow exception: only PR20 and only exact identity.
check('PR20 exact exception accepted', mod.legacy_first_release(E['repo'],20,info(20),REAL[20]['parents'],REAL[20]['head_tree'],REAL[20]['merge_tree']) is E)
check('PR20 wrong repo refused', mod.legacy_first_release('other/repo',20,info(20),REAL[20]['parents'],REAL[20]['head_tree'],REAL[20]['merge_tree']) is None)
check('PR20 wrong base refused', mod.legacy_first_release(E['repo'],20,{**info(20),'base':'dev'},REAL[20]['parents'],REAL[20]['head_tree'],REAL[20]['merge_tree']) is None)
check('PR20 wrong head refused', mod.legacy_first_release(E['repo'],20,{**info(20),'head':'0'*40},REAL[20]['parents'],REAL[20]['head_tree'],REAL[20]['merge_tree']) is None)
check('PR20 wrong merge refused', mod.legacy_first_release(E['repo'],20,{**info(20),'merged':'0'*40},REAL[20]['parents'],REAL[20]['head_tree'],REAL[20]['merge_tree']) is None)
check('PR20 wrong parents refused', mod.legacy_first_release(E['repo'],20,info(20),['0'*40],REAL[20]['head_tree'],REAL[20]['merge_tree']) is None)
check('PR20 wrong head tree refused', mod.legacy_first_release(E['repo'],20,info(20),REAL[20]['parents'],'0'*40,REAL[20]['merge_tree']) is None)
check('PR20 wrong merge tree refused', mod.legacy_first_release(E['repo'],20,info(20),REAL[20]['parents'],REAL[20]['head_tree'],'0'*40) is None)
for pr in (22,23,24):
    check(f'PR{pr} has no legacy exception', mod.legacy_first_release(E['repo'],pr,info(pr),REAL[pr]['parents'],REAL[pr]['head_tree'],REAL[pr]['merge_tree']) is None)

# Actual entry replay with a forge independent of the constants under test.
class Forge:
    def __init__(self, prs): self.prs=prs
    def main(self): return SNAP
    def pull(self, pr): return info(pr)
    def api(self, path):
        sha=path.rsplit('/',1)[-1]
        for r in REAL.values():
            if r['merge']==sha: return {'parents':[{'sha':p} for p in r['parents']]}
        return {'parents':[]}
    def tree(self, sha):
        for r in REAL.values():
            if r['head']==sha: return r['head_tree']
            if r['merge']==sha: return r['merge_tree']
        raise AssertionError(f'unexpected commit {sha}')
    def merge(self,*a,**k): raise AssertionError('already merged PR must not be merged again')
    def first_parents(self, snapshot, baseline):
        out=[]; x=snapshot
        while x and x!=baseline:
            out.append(x)
            if x==REAL[23]['merge']: x=REAL[22]['merge']
            elif x==REAL[22]['merge']: x=REAL[20]['merge']
            elif x==REAL[20]['merge']: x=BASE
            else: raise AssertionError('unexpected chain')
        return out
    def contains(self, sha): return True
    def commits(self,*a,**k): return []
    def tree_of(self, sha): return self.tree(sha)

def spec_for(prs):
    return {'schema':'workbench.release-demand.v1','repo':E['repo'],'batch':'WB-test','expires_at':'2099-01-01T00:00:00Z','snapshot':SNAP,'snapshot_acceptance_ref':'fixture','requests':[{'id':f'OWNER-{p}','source':'owner','request_ref':'fixture request','pr':p,'accepted_head':REAL[p]['head'],'accepted':True,'acceptance_ref':'fixture','kind':'fix' if p!=20 else 'feature','note':'测试请求','authorization':{a:'fixture' for a in mod.AUTH_ACTIONS}} for p in prs]}

class Checkpoint:
    def __init__(self): self.data={'phases':{},'context':{}}
    def done(self,n): return n in self.data['phases']
    def mark(self,n,r): self.data['phases'][n]={'result':r}
    def set_ctx(self,k,v): self.data['context'][k]=v

mod.RUNNER_CONFIG=ROOT/'runner-config-test.json'
mod.RUNNER_CONFIG.write_text(json.dumps({'repo':E['repo']}), encoding='utf-8')
mod.RUNNER=ROOT/'isolated-state'
mod.RUNNER.mkdir(parents=True,exist_ok=True)
(mod.RUNNER/'registry').mkdir(exist_ok=True)
(mod.RUNNER/'inbox').mkdir(exist_ok=True)
(mod.RUNNER/'state').mkdir(exist_ok=True)
out=mod.phase_register(spec_for([20,22,23]), Checkpoint())
check('phase_register accepts real 20/22/23 with PR20 exception', out.get('ok') is True, str(out.get('error','')))

# Simulated ordinary PR24 with the full real chain: accepted through normal two-parent gate.
REAL[24]={'head':'8'*40,'merge':'9'*40,'parents':[SNAP,'8'*40],'head_tree':'a'*40,'merge_tree':'b'*40}
SNAP24='9'*40
class Forge24(Forge):
    def main(self): return SNAP24
    def first_parents(self, snapshot, baseline):
        return [SNAP24] + Forge.first_parents(self, SNAP, baseline)
    def tree(self, sha):
        if sha==REAL[24]['head']: return REAL[24]['head_tree']
        if sha==REAL[24]['merge']: return REAL[24]['merge_tree']
        return Forge.tree(self, sha)
    def api(self, path):
        sha=path.rsplit('/',1)[-1]
        if sha==REAL[24]['merge']: return {'parents':[{'sha':p} for p in REAL[24]['parents']]}
        return Forge.api(self, path)
b24=spec_for([20,22,23,24]); b24['snapshot']=SNAP24
out24=flow.coverage(b24, Forge24([20,22,23,24]), BASE)
check('simulated PR24 ordinary two-parent accepted', len(out24)==4, str([r['pr'] for r in out24]))
check('simulated PR24 has no legacy exception', mod.legacy_first_release(E['repo'],24,info(24),REAL[24]['parents'],REAL[24]['head_tree'],REAL[24]['merge_tree']) is None)

# Missing PR22 in request list must be caught by release_flow.coverage.
try:
    flow.coverage(spec_for([20,23]), Forge([20,23]), BASE)
except flow.Blocked:
    check('missing PR22 refused by coverage', True)
else:
    check('missing PR22 refused by coverage', False)

# Wrong tree/parent identity must fail the narrow helper, not phase_register's normal gate.
wrong=dict(REAL[20]); wrong['merge_tree']='0'*40
check('wrong tree fails exact helper', mod.legacy_first_release(E['repo'],20,{**info(20)},wrong['parents'],wrong['head_tree'],wrong['merge_tree']) is None)
wrong=dict(REAL[20]); wrong['parents']=['0'*40]
check('wrong parent fails exact helper', mod.legacy_first_release(E['repo'],20,{**info(20)},wrong['parents'],wrong['head_tree'],wrong['merge_tree']) is None)

print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)