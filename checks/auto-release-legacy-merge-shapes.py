"""Fully isolated checks for the single pinned first-release merge exception."""
import copy
import importlib.util
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/'desktop-packaging'))
import release_flow as flow

spec = importlib.util.spec_from_file_location('stage_auto_release', ROOT/'packaging-runner'/'auto-release.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

# Independent verified facts. PR24 is explicitly simulated; nothing here reads
# mod.LEGACY_FIRST_RELEASE to drive the positive path.
REPO = 'PigeonAI-Yang/yangmao-ops'
BASE = 'd211b9f58361d4331c049151a163781ec1840e7b'
FACTS = {
    20: {'head': '0cad29a1b1373343d20f295933f05f22807afd3a',
         'merge': '6489b0fd38326de4e9e04f70ce34e51003b4319c',
         'parents': ['d211b9f58361d4331c049151a163781ec1840e7b'],
         'head_tree': '1e849e91c4eec90473c6dac2b0b9fe8bee964e06',
         'merge_tree': '1e849e91c4eec90473c6dac2b0b9fe8bee964e06',
         'previous': None},
    22: {'head': '2ec012847ef666955c96bdb9c81a65e9cbcc0630',
         'merge': 'd4163e068a5dbf5c598baaa0a8a82dee3686bf07',
         'parents': ['6489b0fd38326de4e9e04f70ce34e51003b4319c',
                     '2ec012847ef666955c96bdb9c81a65e9cbcc0630'],
         'head_tree': 'c7b4c8445333ac4f3e4895f92223a9c10dfb0c5a',
         'merge_tree': '172f1ed97e9cb408d94cc164b66808fb4ab73f9a',
         'previous': 20},
    23: {'head': 'f6805b1d4c8cf4faf1d2a318e911fc18c582a20f',
         'merge': 'df388d29a74b2f19f6ad47a88efc15b7be479a83',
         'parents': ['d4163e068a5dbf5c598baaa0a8a82dee3686bf07',
                     'f6805b1d4c8cf4faf1d2a318e911fc18c582a20f'],
         'head_tree': '355e7faa20793cc2cdb107c6f75f02218dce2fb3',
         'merge_tree': 'c85fadc3df2f9926aa9395405a57035ba99e28a5',
         'previous': 22},
    24: {'head': '8'*40, 'merge': '9'*40,
         'parents': ['df388d29a74b2f19f6ad47a88efc15b7be479a83', '8'*40],
         'head_tree': 'a'*40, 'merge_tree': 'b'*40, 'previous': 23},
}
SNAP24 = FACTS[24]['merge']

results = []
def check(name, ok, detail=''):
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f': {detail}' if detail else ''))
    results.append(ok)

def pull_info(pr, facts=FACTS):
    r = facts[pr]
    return {'base': 'main', 'head': r['head'], 'merged': r['merge']}

class FakeGitHub:
    def __init__(self, repo, facts=None):
        assert repo.lower() == REPO.lower()
        self.facts = facts or FACTS
    def pull(self, pr):
        return pull_info(pr, self.facts)
    def api(self, path):
        sha = path.rsplit('/', 1)[-1]
        for r in self.facts.values():
            if r['merge'] == sha:
                return {'parents': [{'sha': p} for p in r['parents']]}
        return {'parents': []}
    def tree(self, sha):
        for r in self.facts.values():
            if sha == r['head']:
                return r['head_tree']
            if sha == r['merge']:
                return r['merge_tree']
        raise AssertionError(f'unexpected commit {sha}')
    def main(self):
        return SNAP24
    def merge(self, *a, **k):
        raise AssertionError('already merged PR must not be merged again')
    def first_parents(self, snapshot, baseline):
        out, x = [], snapshot
        by_merge = {r['merge']: r for r in self.facts.values()}
        while x and x != baseline:
            out.append(x)
            r = by_merge.get(x)
            if not r:
                raise AssertionError(f'unexpected first-parent commit {x}')
            x = FACTS[r['previous']]['merge'] if r['previous'] is not None else baseline
        return out
    def contains(self, sha):
        return True

def spec_for(prs, snapshot=SNAP24, batch='WB-test'):
    return {'schema': 'workbench.release-demand.v1', 'repo': REPO, 'batch': batch,
            'expires_at': '2099-01-01T00:00:00Z', 'snapshot': snapshot,
            'snapshot_acceptance_ref': 'fixture',
            'requests': [{'id': f'OWNER-{p}', 'source': 'owner', 'request_ref': 'fixture request',
                          'pr': p, 'accepted_head': FACTS[p]['head'], 'accepted': True,
                          'acceptance_ref': 'fixture', 'kind': 'feature' if p == 20 else 'fix',
                          'note': '测试请求',
                          'authorization': {a: 'fixture' for a in mod.AUTH_ACTIONS}} for p in prs]}

class Checkpoint:
    def __init__(self):
        self.data = {'phases': {}, 'context': {}}
    def done(self, name):
        return name in self.data['phases']
    def mark(self, name, result):
        self.data['phases'][name] = {'result': result}
    def set_ctx(self, key, value):
        self.data['context'][key] = value

def setup_runner(root):
    for name in ('registry', 'inbox', 'state'):
        (root/name).mkdir(parents=True, exist_ok=True)
    mod.RUNNER = root
    mod.RUNNER_CONFIG = root/'runner-config.json'
    mod.RUNNER_CONFIG.write_text(json.dumps({'repo': REPO}), encoding='utf-8')
    mod.GitHub = FakeGitHub

# Independent production facts must exactly match the pinned PR20 exception.
e = mod.LEGACY_FIRST_RELEASE
check('pinned PR20 record matches independent verified facts',
      all(e[k] == FACTS[20][k] for k in ('head', 'merge', 'parents', 'head_tree', 'merge_tree'))
      and e['repo'] == REPO and e['base'] == 'main' and e['pr'] == 20)
check('PR20 exact exception accepted by helper',
      mod.legacy_first_release(REPO, 20, pull_info(20), FACTS[20]['parents'],
                               FACTS[20]['head_tree'], FACTS[20]['merge_tree']) is e)
for label, args in (
    ('wrong repo', ('other/repo', 20, pull_info(20), FACTS[20]['parents'], FACTS[20]['head_tree'], FACTS[20]['merge_tree'])),
    ('wrong base', (REPO, 20, {**pull_info(20), 'base': 'dev'}, FACTS[20]['parents'], FACTS[20]['head_tree'], FACTS[20]['merge_tree'])),
    ('wrong head', (REPO, 20, {**pull_info(20), 'head': '0'*40}, FACTS[20]['parents'], FACTS[20]['head_tree'], FACTS[20]['merge_tree'])),
    ('wrong merge', (REPO, 20, {**pull_info(20), 'merged': '0'*40}, FACTS[20]['parents'], FACTS[20]['head_tree'], FACTS[20]['merge_tree'])),
    ('wrong parents', (REPO, 20, pull_info(20), ['0'*40], FACTS[20]['head_tree'], FACTS[20]['merge_tree'])),
    ('wrong head tree', (REPO, 20, pull_info(20), FACTS[20]['parents'], '0'*40, FACTS[20]['merge_tree'])),
    ('wrong merge tree', (REPO, 20, pull_info(20), FACTS[20]['parents'], FACTS[20]['head_tree'], '0'*40)),
):
    check(f'PR20 {label} refused by helper', mod.legacy_first_release(*args) is None)
for pr in (22, 23, 24):
    check(f'PR{pr} has no legacy exception',
          mod.legacy_first_release(REPO, pr, pull_info(pr), FACTS[pr]['parents'],
                                   FACTS[pr]['head_tree'], FACTS[pr]['merge_tree']) is None)

# Real phase_register with a fully fake remote: 20/22/23 plus simulated ordinary PR24.
with tempfile.TemporaryDirectory(prefix='legacy-shapes-main-') as tmp:
    root = Path(tmp)
    setup_runner(root)
    out = mod.phase_register(spec_for([20, 22, 23, 24]), Checkpoint())
    check('phase_register accepts 20/22/23 + simulated 24', out.get('ok') is True, str(out.get('error', '')))
    registry = json.loads((root/'registry'/'WB-test.json').read_text(encoding='utf-8'))
    check('phase_register output binds final snapshot', registry.get('snapshot') == SNAP24)
    acceptance = {row['pr']: row['acceptance_ref'] for row in registry['requests']}
    check('phase_register uses PR20 historical exception', '首发历史例外' in acceptance[20])
    check('PR22 normal two-parent gate', '多 PR 通道' in acceptance[22])
    check('PR23 normal two-parent gate', '多 PR 通道' in acceptance[23])
    check('simulated PR24 normal two-parent gate', '多 PR 通道' in acceptance[24])
    covered = flow.coverage(registry, FakeGitHub(REPO), BASE)
    check('coverage accepts phase_register output', [r['pr'] for r in covered] == [20, 22, 23, 24],
          str([r['pr'] for r in covered]))
    missing = copy.deepcopy(registry)
    missing['requests'] = [r for r in missing['requests'] if r['pr'] != 22]
    try:
        flow.coverage(missing, FakeGitHub(REPO), BASE)
    except flow.Blocked:
        check('missing PR22 refused by coverage', True)
    else:
        check('missing PR22 refused by coverage', False)

# Wrong merge tree and wrong parent go through the production phase_register gate.
with tempfile.TemporaryDirectory(prefix='legacy-shapes-wrong-tree-') as tmp:
    root = Path(tmp)
    setup_runner(root)
    bad = copy.deepcopy(FACTS)
    bad[20]['merge_tree'] = '0'*40
    mod.GitHub = lambda repo, facts=bad: FakeGitHub(repo, facts)
    out = mod.phase_register(spec_for([20], batch='WB-wrong-tree'), Checkpoint())
    check('wrong tree refused by phase_register', out.get('ok') is False and 'merge tree !=' in str(out.get('error')), str(out.get('error')))

with tempfile.TemporaryDirectory(prefix='legacy-shapes-wrong-parent-') as tmp:
    root = Path(tmp)
    setup_runner(root)
    bad = copy.deepcopy(FACTS)
    bad[20]['parents'] = ['0'*40]
    mod.GitHub = lambda repo, facts=bad: FakeGitHub(repo, facts)
    out = mod.phase_register(spec_for([20, 22, 23], batch='WB-wrong-parent'), Checkpoint())
    check('wrong parent refused by phase_register', out.get('ok') is False and '父形状不符' in str(out.get('error')), str(out.get('error')))

print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
