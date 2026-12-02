import sqlite3, json
db = sqlite3.connect('file:J:/PigeonYang/yangmao-ops/state/ops.sqlite3?mode=ro', uri=True)
db.row_factory = sqlite3.Row
r = db.execute("SELECT layout, expected FROM article_workbench_receipts WHERE operation=?", ('67a5838b6ea9f428d72b6d97b04e3ed821b42d5b0e62cf6b',)).fetchone()
lay = json.loads(r['layout'])
print('=== layout receipt ===')
print(json.dumps({k: (v if not isinstance(v,(list,dict)) or k in ('cover_id','inline','matched_blocks') else f"<{type(v).__name__} len={len(v)}>") for k,v in lay.items()}, ensure_ascii=False, indent=1))
exp = json.loads(r['expected'])
print('=== expected keys ===')
print({k: (v if isinstance(v,(str,int)) else f"<{type(v).__name__} len={len(v) if hasattr(v,'__len__') else '?'}>") for k,v in exp.items()})
print('revision:', exp.get('revision'), 'fingerprint:', exp.get('fingerprint'))
mat = exp['material']
print('material.title:', repr(mat['title']))
print('material.cover:', json.dumps(mat.get('cover'), ensure_ascii=False)[:200])
print('material.images:', len(mat.get('images',[])))
print('blocks:', len(mat['blocks']), 'inline_count:', exp.get('inline_count'))
db.close()
