import io
txt = io.open('target/x-thread-transport-20261201/browser-extension/x-post-forms.js', encoding='utf-8').read()
print('len:', len(txt))
for probe in ['step', 'begin_root', 'begin_reply', 'reconcile_segment', 'post(']:
    print(probe, txt.count(probe))
