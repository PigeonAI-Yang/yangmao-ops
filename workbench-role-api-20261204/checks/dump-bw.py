lines=open('target/article-readonly-resume-20261201/src/browser_work.rs',encoding='utf-8').read().splitlines()
for i in range(200,300):
    print(i+1,lines[i])
