p=r'target/article-pending-reconcile-20261201/backend-source/src/article_transport.rs'
src=open(p,encoding='utf-8').read()

old='''    // 唯一例外是已绑定原稿补封面（legacy_cover_only）：装版每步都先实读原稿
    // 实际状态——封面确为空才传,已有封面按账对账,绝不二次上传——所以一次
    // 预备阶段失败的尝试可以续派一次（总计至多两次）。其他装版与发布相位
    // 保持原有一次性语义,不因这次 controls_missing 打开重复写。'''
new='''    // 唯一例外是已绑定原稿补封面（legacy_cover_only）：装版每步都先实读原稿
    // 实际状态——封面槽明示为空且稳定才清零续办,裁切待决或可见图缺上传
    // 身份链记 distinct 失败保留现场,绝不二次上传——所以预备阶段失败的
    // 尝试可以有界续派（总计至多四次,且客户端必须回传 attempt 指认归属）。
    // 其他装版与发布相位保持原有一次性语义,不因 controls_missing 打开重复写。'''
assert src.count(old)==1, 'comment anchor missing'
src=src.replace(old,new)

old='if inflight>0||total>=2||retryable_finished!=total||!attempt_echo{continue}'
new='if inflight>0||total>=4||retryable_finished!=total||!attempt_echo{continue}'
assert src.count(old)==1, 'bound anchor missing'
src=src.replace(old,new)

open(p,'w',encoding='utf-8',newline='').write(src)
print('patched ok')
