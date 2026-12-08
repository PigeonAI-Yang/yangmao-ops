import glob
hits=[]
for f in glob.glob('target/article-readonly-resume-20261201/src/*.rs'):
    s=open(f,encoding='utf-8').read()
    i=s.find('"awaiting_private_preview"')
    if i>=0:
        print(f,'at line',s[:i].count(chr(10))+1)
        print(s[max(0,i-2200):i+900])
        break
