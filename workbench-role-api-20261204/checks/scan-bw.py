import io, re
txt = io.open('target/cto-article-media-on-067/source/src/browser_work.rs', encoding='utf-8').read()
for probe in ['fn apply', '"article_workbench"', 'plan_readonly_recheck', 'Command::']:
    idx = 0
    hits = []
    while True:
        idx = txt.find(probe, idx)
        if idx < 0: break
        hits.append(txt[:idx].count('\n')+1)
        idx += 1
    print(probe, hits[:12])
