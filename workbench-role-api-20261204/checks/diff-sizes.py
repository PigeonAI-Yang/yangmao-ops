import io, difflib
# how much of the dormant head is shared?
a = io.open('browser-extension/x-post-forms.js', encoding='utf-8').read().splitlines()
b = io.open('target/x-thread-transport-20261201/browser-extension/x-post-forms.js', encoding='utf-8').read().splitlines()
sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
print('similarity ratio:', round(sm.ratio(), 3))
print('dormant lines:', len(a), 'candidate lines:', len(b))
d = list(difflib.unified_diff(a, b, n=3))
print('diff lines:', len(d))
# rust files
import os
for f in ['x_thread.rs', 'x_thread_transport.rs', 'task_admin.rs', 'main.rs']:
    cur = 'target/x-thread-transport-20261201/src/' + f
    live = 'src/' + f
    if os.path.exists(live):
        la = io.open(live, encoding='utf-8').read().splitlines()
        lb = io.open(cur, encoding='utf-8').read().splitlines()
        dd = list(difflib.unified_diff(la, lb, n=1))
        print(f'{f}: live {len(la)} cand {len(lb)} diff-lines {len(dd)}')
    else:
        print(f'{f}: no live src counterpart')
