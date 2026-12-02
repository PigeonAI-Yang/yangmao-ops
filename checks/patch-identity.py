# 应用三块增量到候选 background.js：identity 显示名降可选 + 期限感知等待 + 回读重导航
p = 'target/posting-batch-20261202/extension/background.js'
src = open(p, encoding='utf-8').read()
errors = []

def swap(old, new, label):
    global src
    if old not in src:
        errors.append(f'{label}: anchor not found')
        return
    if src.count(old) != 1:
        errors.append(f'{label}: anchor not unique x{src.count(old)}')
        return
    src = src.replace(old, new, 1)
    print(f'{label}: applied')

# --- 1. displayName 降可选 + 分项诊断（来自 identity 补丁原文） ---
swap(
"""    const displayName=names.length===1?names[0]:null;
    if(!switcher||!profile||!displayName)return {reason:"home_account_unconfirmed"};""",
"""    // 显示名是可选锚点,不是身份要件:窄侧栏布局下账号切换器只渲染
    // 头像与 @handle,显示名永不出现——若把它当必需,这种布局会永远
    // 停在 home_account_unconfirmed,延长等待也修不好。退役系统
    // (x_executor_firefox.py login/ensure)的身份证明从来只是 ACCOUNT
    // 元素存在加 PROFILE_LINK href 精确匹配,不读显示名;撰写层作者
    // 证明是四选一 OR(href/testid/显示名/头像指纹),显示名缺席只少
    // 一条退路,身份不丢。故此处两件套判身份,显示名有则采集、无则
    // null 随 __ymOwnComposer 传递。
    const displayName=names.length===1?names[0]:null;
    // 身份观测:#11 回执只有 home_account_unconfirmed 一个词,三项里
    // 哪项缺席无从分辨。只记布尔实读——不含正文内容、不含凭据;
    // handle 或 href 错位走前面的 wrong_account,不会以这个诊断返回。
    if(!switcher||!profile)return {reason:"home_account_unconfirmed",identity_observation:{
      switcher:Boolean(switcher),profile_link:Boolean(profile),display_name:Boolean(displayName)}};""",
'identity-displayname')

# --- 2. 期限感知身份等待（来自 identity 补丁原文） ---
swap(
"""      const here=await until("identity",x=>x.proofReady||x.reason==="wrong_account");
      if(here.stop)return finish("access_stop",here.stop);
      if(!here.proofReady)return finish("not_submitted",{...here,stage:"identity",reason:here.reason||"home_account_unconfirmed"});""",
"""      // 身份相位的等待与初始撰写挂载同一先例(#11:首页应用壳在伴随性
      // 子请求受限下可能迟渲染,固定 24 轮约 12 秒不足以容纳;但慢渲染
      // 是假设不是实锤,故等待只是给它空间,不作根因断言)。边界与撰写
      // 挂载相同:本单剩余执行窗(deadline,服务端结算的同一时间)与有
      // 界本地等待;到位即返回,不按轮数判死,不重开不刷新。账号错位
      // 立即中止——那不是慢,继续等无意义。无关的 page_api 429 记窄账
      // 随回执上交,从未冻结任何一步,也不触发重试。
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
        mount_observation:here.mount_observation,exception:here.exception});""",
'identity-wait')

if errors:
    print('ERRORS:', errors)
else:
    open(p, 'w', encoding='utf-8', newline='\n').write(src)
    print('written ok')
