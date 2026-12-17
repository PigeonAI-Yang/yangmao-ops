"""Isolated checks for pinned legacy merge-shape compatibility."""
import importlib.util
import sys
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('stage_auto_release', ROOT/'packaging-runner'/'auto-release.py')
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

def info(pr):
    e=mod.LEGACY_MERGE_SHAPES[pr]
    return {'base':'main','head':e['head'],'merged':e['merge']}

results=[]
def check(name, ok, detail=''):
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f': {detail}' if detail else ''))
    results.append(ok)

for pr in (20,22,23):
    e=mod.LEGACY_MERGE_SHAPES[pr]
    got=mod.legacy_merge_shape(pr, info(pr), e['parents'], e['same_tree'])
    check(f'PR{pr} pinned shape accepted', bool(got), str(got))

check('PR20 single-parent shape accepted', bool(mod.legacy_merge_shape(20, info(20), mod.LEGACY_MERGE_SHAPES[20]['parents'], True)))
check('PR23 different-tree shape accepted', bool(mod.legacy_merge_shape(23, info(23), mod.LEGACY_MERGE_SHAPES[23]['parents'], False)))
check('wrong PR refused', mod.legacy_merge_shape(999, {'base':'main','head':'a'*40,'merged':'b'*40}, ['c'*40], True) is None)
check('wrong base refused', mod.legacy_merge_shape(23, {**info(23),'base':'other'}, mod.LEGACY_MERGE_SHAPES[23]['parents'], False) is None)
check('wrong head refused', mod.legacy_merge_shape(23, {**info(23),'head':'0'*40}, mod.LEGACY_MERGE_SHAPES[23]['parents'], False) is None)
check('wrong merge refused', mod.legacy_merge_shape(23, {**info(23),'merged':'0'*40}, mod.LEGACY_MERGE_SHAPES[23]['parents'], False) is None)
check('wrong parents refused', mod.legacy_merge_shape(23, info(23), ['0'*40], False) is None)
check('wrong tree identity refused', mod.legacy_merge_shape(23, info(23), mod.LEGACY_MERGE_SHAPES[23]['parents'], True) is None)
check('current normal merge shape does not use legacy record', mod.legacy_merge_shape(23, info(23), ['d'*40,'f'*40], True) is None)
print(f"\n{sum(results)}/{len(results)} passed")
sys.exit(0 if all(results) else 1)
