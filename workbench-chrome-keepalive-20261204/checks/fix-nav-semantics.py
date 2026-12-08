p=r'target/article-readonly-resume-20261201/browser-extension/articles.js'
s=open(p,encoding='utf-8').read()
old='''          if(last.status==="wrong_account"||["wrong_origin","wrong_object"].includes(last.status))break;'''
new='''          // 与 runner.wait(afterNavigation=true) 同规则:导航中的 wrong_origin/
          // wrong_object 是中间态,继续等;账号错位立即中止,继续读无意义。
          if(last.status==="wrong_account")break;'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('navigation semantics aligned')
