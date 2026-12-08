path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()
old='''pub(crate) fn apply_core(
    tx: &Connection,
    day: &str,
    task: i64,
    action: Action,
) -> ApiResult<(Option<Value>, Option<Value>, Option<Value>)> {'''
new='''pub(crate) fn apply_core(
    tx: &Connection,
    app: &App,
    day: &str,
    task: i64,
    action: Action,
) -> ApiResult<(Option<Value>, Option<Value>, Option<Value>)> {'''
assert old in src
src=src.replace(old,new,1)
old2='let result=apply_core(&tx,&day,task,action);'
assert old2 in src
src=src.replace(old2,'let result=apply_core(&tx,&app,&day,task,action);',1)
open(path,'w',encoding='utf-8').write(src)
print('patched app param')
