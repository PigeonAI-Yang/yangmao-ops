path=r'target/x-thread-transport-20261201/browser-extension/background.js'
src=open(path,encoding='utf-8').read()

old='''      if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.startURL}).catch(()=>{});
      const here=await until("identity",x=>x.proofReady||x.reason==="wrong_account");
      if(here.stop)return finish("access_stop",here.stop);
      if(!here.proofReady)return finish("not_submitted",{...here,stage:"identity",reason:here.reason||"home_account_unconfirmed"});'''

new='''      if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.startURL}).catch(()=>{});
      // 身份相位的等待与初始撰写挂载同一先例(#11 双案:composer 懒块
      // 迟挂载、首页壳在伴随性子请求受限下迟渲染):固定 24 轮约 12 秒
      // 不足以容纳慢的首页应用壳。等待只受两个客观边界约束——本单剩余
      // 执行窗(deadline,服务端结算的同一时间)与有界本地等待;到位即
      // 返回,不按轮数判死,不重开不刷新。账号错位立即中止,那不是慢,
      // 继续等无意义;无关的 page_api 429 记窄账随回执上交,从未冻结
      // 任何一步,也不触发任何重试——平台 reset 时刻只供人工核验。
      const identityWait=(deadlineMs=>{
        const LOCAL_WAIT_ROUNDS=120;
        const startedAt=Date.now();
        return async()=>{
          let iterations=0,lastException,value={};
          for(;;){
            iterations++;
            await waiting(500);
            value=await view("identity");
            if(value.exception)lastException=value.exception;
            if(value.reason==="page_script_exception"||value.stop)return value;
            if(value.proofReady||value.reason==="wrong_account")return value;
            const windowLeft=Number.isFinite(deadlineMs)?deadlineMs-Date.now():Infinity;
            if(iterations>=LOCAL_WAIT_ROUNDS||windowLeft<=500)return {...value,
              exception:value.exception||lastException,
              mount_observation:{iterations,elapsed_ms:Date.now()-startedAt,
                bound:iterations>=LOCAL_WAIT_ROUNDS?"local_wait":"execution_window"}};
          }
        };
      })(Date.parse(job.deadline));
      const here=await identityWait();
      if(here.stop)return finish("access_stop",here.stop);
      if(!here.proofReady)return finish("not_submitted",{...here,stage:"identity",reason:here.reason||"home_account_unconfirmed",
        mount_observation:here.mount_observation,exception:here.exception});'''
assert old in src,'identity anchor missing'
src=src.replace(old,new,1)
open(path,'w',encoding='utf-8').write(src)
print('identity wait patched')
