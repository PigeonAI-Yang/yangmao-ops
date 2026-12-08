# -*- coding: utf-8 -*-
import io, difflib, hashlib
pairs = [
    ('target/x-thread-transport-20261201/browser-extension/background.js', 'browser-extension/background.js'),
    ('target/x-thread-transport-20261201/browser-extension/x-post-forms.js', 'browser-extension/x-post-forms.js'),
    ('target/x-thread-transport-20261201/browser-extension/manifest.json', 'browser-extension/manifest.json'),
]
for a, b in pairs:
    try:
        ta = io.open(a, encoding='utf-8').read()
        tb = io.open(b, encoding='utf-8').read()
    except Exception as e:
        print(a, 'ERR', e)
        continue
    diff = list(difflib.unified_diff(ta.splitlines(), tb.splitlines(), n=0))
    changes = sum(1 for l in diff if l.startswith('+') or l.startswith('-')) - 2
    print(f'{a.split("/")[-1]}: candidate lines={len(ta.splitlines())} worktree lines={len(tb.splitlines())} diff-lines={changes}')
    print('  candidate sha:', hashlib.sha256(ta.encode()).hexdigest()[:16], 'worktree sha:', hashlib.sha256(tb.encode()).hexdigest()[:16])
