# -*- coding: utf-8 -*-
import io
path = 'target/x-thread-transport-20261201/browser-extension/x-thread-transport.js'
src = io.open(path, encoding='utf-8').read()

old = '''      const request = command => call(token, {action:"command", run_action:action, day, task, actor,
        command:{...command, operation: job.operation}});'''
new = '''      // 命令代理契约:服务端按 step 分流并要求业务动作里带办理人 actor。
      // x-post-forms 以 action 命名业务步骤、不带 actor——此处单点翻译:
      // action 改名 step、actor 取派发信封里的放行单发布岗(服务端在
      // command 再核一致,信封只是如实转告),其余键原样透传。
      const request = command => {
        const {action: step, ...rest} = command;
        return call(token, {action:"command", run_action:action, day, task, actor,
          command:{...rest, step: step || rest.step, actor, operation: job.operation}});
      };'''
assert src.count(old) == 1, 'count %d' % src.count(old)
src = src.replace(old, new)
io.open(path, 'w', encoding='utf-8', newline='\n').write(src)
print('patched')
