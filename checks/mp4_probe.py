import os, datetime
root = r'G:\Yangmao-Media\video\2026-11-29-daily\delivery'
rows = []
for dp, dn, fn in os.walk(root):
    for f in fn:
        if f.lower().endswith('.mp4'):
            p = os.path.join(dp, f)
            st = os.stat(p)
            rows.append((st.st_mtime, p, st.st_size/1024/1024))
rows.sort(reverse=True)
for mt, p, mb in rows[:8]:
    print(datetime.datetime.fromtimestamp(mt).strftime('%m-%d %H:%M'), round(mb,1), 'MB', p)
if not rows:
    print('no mp4 found')
