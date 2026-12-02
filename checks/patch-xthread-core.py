import io
p=r'src/x_thread.rs'
s=io.open(p,encoding='utf-8').read()
anchor='''    let mut c = connection(&app.db)?;
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    let role = role(&tx, &day, task)?;
    let now = Utc::now();
    let at = now.to_rfc3339();
    let mut attempt = None;
    let mut preparation = None;
    let mut submission = None;
    match action {'''
assert anchor in s, 'anchor missing'
replacement='''    let mut c = connection(&app.db)?;
    return apply_core(&mut c, &day, task, action);
}

// 账本动作核心:与 HTTP apply 完全同一套授权、校验与记账。配对扩展传输通道
// 的命令代理只复用本函数,绝不复制授权逻辑——能做什么仍由放行记录、签收
// 稿版、停点与时窗决定,通道只是执行面的搬运工。
pub(crate) fn apply_core(c: &mut Connection, day: &str, task: i64, action: Action) -> ApiResult<Json<Value>> {
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    let role = role(&tx, &day, task)?;
    let now = Utc::now();
    let at = now.to_rfc3339();
    let mut attempt = None;
    let mut preparation = None;
    let mut submission = None;
    match action {'''
s=s.replace(anchor,replacement,1)
io.open(p,'w',encoding='utf-8',newline='\n').write(s)
print('core extraction ok')
