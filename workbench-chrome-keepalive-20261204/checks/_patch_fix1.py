path=r'target/x-thread-transport-20261201/src/x_thread_transport.rs'
src=open(path,encoding='utf-8').read()
# 修 media included 闭包的类型混乱(多余的第二个 any 不可编译)
old='''    let included = content["segments"]
        .as_array()
        .and_then(|v| v.get(segment - 1))
        .and_then(|s| s["media_ids"].as_array())
        .is_some_and(|ids| ids.iter().any(|x| x.as_str() == Some(id.as_str())) || {
            // serde_json Value 数组元素是 Value,直接比字符串
            ids.iter().any(|x| x == &json!(id))
        });'''
new='''    let included = content["segments"]
        .as_array()
        .and_then(|v| v.get(segment - 1))
        .and_then(|s| s["media_ids"].as_array())
        .is_some_and(|ids| ids.iter().any(|x| x.as_str() == Some(id.as_str())));'''
assert old in src
src=src.replace(old,new,1)
open(path,'w',encoding='utf-8').write(src)
print('fixed included closure')

path2=r'target/x-thread-transport-20261201/src/x_thread.rs'
src2=open(path2,encoding='utf-8').read()
# read_view 公开包装,供传输代理拼响应
anchor='''pub(crate) async fn read('''
addition='''// 传输层拼 command 代理响应时复用同一只读视图。
pub(crate) fn read_view_public(c: &Connection, day: &str, task: i64) -> ApiResult<Value> {
    read_view(c, day, task)
}

'''
assert anchor in src2
src2=src2.replace(anchor,addition+anchor,1)
open(path2,'w',encoding='utf-8').write(src2)
print('read_view_public added')
