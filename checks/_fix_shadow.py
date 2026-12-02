path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()
src=src.replace('if !taken && permalink(&row) {','if !taken && permalink(url_check(&row)) {',0) if False else src
# shadow 修正:局部 permalink 是 Option,调用自由函数需换名绑定
old='            if !taken && permalink(&row) {'
new='            if !taken && self::permalink(&row) {'
assert old in src
src=src.replace(old,new,1)
open(path,'w',encoding='utf-8').write(src)
print('shadow fixed')
