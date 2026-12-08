p=r'target/article-cover-resume-20261201/backend-source/src/article_transport.rs'
src=open(p,encoding='utf-8').read()
src=src.replace('            let allowed=total<3;','            let mut allowed=total<3;')
open(p,'w',encoding='utf-8',newline='').write(src)
print('mut fixed')
