import io
txt = io.open('target/x-thread-transport-20261201/browser-extension/x-post-forms.js', encoding='utf-8').read()
for probe in ['begin_root', 'begin_reply', 'reconcile_segment']:
    idx = 0
    while True:
        idx = txt.find(probe, idx)
        if idx < 0:
            break
        print(probe, txt[:idx].count('\n')+1, txt[max(0,idx-140):idx+140].replace('\n','|')[:280])
        print('---')
        idx += 1
