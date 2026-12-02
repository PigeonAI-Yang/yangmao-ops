import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\x-list-transport.js'
t=io.open(p,encoding='utf-8').read()
old='''              const outcome=finish?.outcome||"interrupted";
              const isAccountStop=finish?.outcome==="stop"&&["x_login_required","x_captcha_required","x_account_mismatch","x_access_stop"].includes(finish?.reason);
              if(settled&&!isAccountStop){
                // 已确认且无继续用途:按归属核验关闭。归属地址只用
                // 打开时登记的业务地址(packet.list_url),采集全程的
                // 文档级检查以它为基准;绝不拿标签当前任意位置覆盖
                // 归属——操作者导航走的页面核验不过,解除登记交还。
                const closed=await tabLedger.closeOwned(tabId,{closeWindowIfSole:true}).catch(()=>null);
                if(!closed?.closed)await tabLedger.retain(tabId,`list_${outcome}_close_failed`).catch(()=>{});
              }else{
                const cls=isAccountStop?"evidence":"evidence";
                const reason=settled?`list_${outcome}`:`list_${outcome}_unrecorded`;
                await tabLedger.retain(tabId,reason,cls).catch(()=>{});
              }'''
new='''              const outcome=finish?.outcome||"interrupted";
              // 停点单(登录/挑战/账号不符/限流/拒绝,含窄停点)是取证
              // 现场,沿用已验证矩阵的保留语义;已确认的 capture/failed
              // 没有继续办理或取证用途,按归属核验关闭,不重新堆积。
              const isStop=finish?.outcome==="stop";
              if(settled&&!isStop){
                // 归属地址只用打开时登记的业务地址(packet.list_url),
                // 采集全程的文档级检查以它为基准;绝不拿标签当前任意
                // 位置覆盖归属——操作者导航走的页面核验不过,解除登记
                // 交还用户,绝不冒领。
                const closed=await tabLedger.closeOwned(tabId,{closeWindowIfSole:true}).catch(()=>null);
                if(!closed?.closed)await tabLedger.retain(tabId,`list_${outcome}_close_failed`).catch(()=>{});
              }else{
                const reason=settled?`list_${outcome}`:`list_${outcome}_unrecorded`;
                await tabLedger.retain(tabId,reason,"evidence").catch(()=>{});
              }'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('stop policy corrected')
