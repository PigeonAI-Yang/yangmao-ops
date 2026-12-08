path=r'target/x-thread-transport-20261201/browser-extension/background.js'
src=open(path,encoding='utf-8').read()

# 1) importScripts:串帖执行模块与传输层接入
old='importScripts("articles.js", "article-transport.js");'
assert old in src
src=src.replace(old,old+'\nimportScripts("x-post-forms.js", "x-thread-transport.js");',1)

# 2) 实例化(与长文同形,同一组共享依赖)
old2='const biliTransport = YangmaoBiliTransport.create({engine,pairingToken,reloading:()=>reloading});'
assert old2 in src
src=src.replace(old2,old2+'\nconst threadTransport = YangmaoThreadTransport.create({engine,version:VERSION,pairingToken,stops,waiting,reloading:()=>reloading});',1)

# 3) poll 循环挂载
old3='  void postMetrics.poll().catch(()=>{});'
assert old3 in src
src=src.replace(old3,old3+'\n  void threadTransport.poll().catch(()=>{});',1)

# 4) 心跳 busy 汇报纳入串帖(两处 busy 检查)
old4='respond({version:VERSION,protocol:PROTOCOL,busy:jobs.size>0||listTransport.busy()||postMetrics.busy('
if old4 in src:
    # 读该行全文再改
    pass
# 精细处理:给两处 busy 链加 threadTransport.busy()
import re
def add_busy(m):
    return m.group(0)
# line 1258 area
src=src.replace('listTransport.busy()||postMetrics.busy()','listTransport.busy()||postMetrics.busy()||threadTransport.busy()',1)
# line 1270 area(重载守卫)
src=src.replace('if(reloading||jobs.size||listTransport.busy()||postMetrics.busy()||biliTransport.busy()||articleTran',
    'if(reloading||jobs.size||listTransport.busy()||postMetrics.busy()||biliTransport.busy()||threadTransport.busy()||articleTran',1)
open(path,'w',encoding='utf-8').write(src)
print('background wired')
