import re
path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()

# 1) Split apply() into apply_core (transport-usable, works inside an existing
#    transaction) and the HTTP wrapper (opens its own tx).
old_header='''pub(crate) async fn apply(
    State(app): State<Arc<App>>,
    Path((day, task)): Path<(String, i64)>,
    h: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    if !app.daily {
        return Err(invalid(StatusCode::FORBIDDEN, "串帖办理只写入日常工作台"));
    }
    let mut c = connection(&app.db)?;
    let tx = c
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(sql)?;
    let role = role(&tx, &day, task)?;'''
new_header='''// apply_core 把业务办理从事务边界里剥出来:工作台路由自己开事务,
// 串帖传输层在同一事务里直接调用——回复段的意图登记必须与派发行
// 原子写库,绝不能让「意图已记、派发行没落」或反过来的撕裂状态存在。
// 返回值是 (attempt, preparation, submission) 三元,响应视图由调用方拼。
pub(crate) fn apply_core(
    tx: &Connection,
    day: &str,
    task: i64,
    action: Action,
) -> ApiResult<(Option<Value>, Option<Value>, Option<Value>)> {
    let role = role(tx, day, task)?;'''
assert old_header in src,'apply header anchor missing'
src=src.replace(old_header,new_header,1)

# 2) tx.commit()/response assembly replaced with tuple return.
old_tail='''    tx.commit().map_err(sql)?;
    let mut response = read_view(&c, &day, task)?;
    if let Some(packet) = attempt {
        response["dispatch"] = packet;
    }
    if let Some(packet) = preparation {
        response["preparation"] = packet;
    }
    if let Some(state) = submission {
        response["submission"] = state;
    }
    Ok(Json(response))
}'''
new_tail='''    Ok((attempt, preparation, submission))
}

pub(crate) async fn apply(
    State(app): State<Arc<App>>,
    Path((day, task)): Path<(String, i64)>,
    h: HeaderMap,
    Json(action): Json<Action>,
) -> ApiResult<Json<Value>> {
    same_host(&app, &h)?;
    valid_day(&day)?;
    if !app.daily {
        return Err(invalid(StatusCode::FORBIDDEN, "串帖办理只写入日常工作台"));
    }
    let mut c = connection(&app.db)?;
    let outcome=(||{
        let tx = c
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(sql)?;
        let result=apply_core(&tx,&day,task,action);
        match result{
            Ok(tuple)=>{tx.commit().map_err(sql)?;Ok(tuple)}
            Err(e)=>Err(e),
        }
    })();
    let (attempt, preparation, submission)=outcome?;
    let mut response = read_view(&c, &day, task)?;
    if let Some(packet) = attempt {
        response["dispatch"] = packet;
    }
    if let Some(packet) = preparation {
        response["preparation"] = packet;
    }
    if let Some(state) = submission {
        response["submission"] = state;
    }
    Ok(Json(response))
}'''
assert old_tail in src,'apply tail anchor missing'
src=src.replace(old_tail,new_tail,1)

open(path,'w',encoding='utf-8').write(src)
print('patched x_thread.rs')
