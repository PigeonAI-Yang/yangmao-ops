s=open('target/article-readonly-resume-20261201/src/article_transport.rs',encoding='utf-8').read()
i=s.find('INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at)')
print(s[max(0,i-600):i+800])
