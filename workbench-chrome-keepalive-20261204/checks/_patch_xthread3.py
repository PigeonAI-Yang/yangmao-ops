path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()

# exec_packet:segment_packet 的复用入口,供传输层在不写意图的前提下拼执行包。
# 校验链与原 PrepareRoot/BeginSegment 逐字同一函数,返回包与放行/签收/时窗绑定。
addition='''
// 传输层复用入口:与 PrepareRoot/BeginSegment 同一条 segment_packet 校验链
// (放行有效、时窗、签收稿版一致、逐段顺序、无既有意图),但只拼执行包不写
// 任何意图。首段在浏览器给出撰写页实证后由 BeginRoot 登记;回复段的意图
// 由传输层在派发行同一事务内调 apply_core(BeginSegment) 原子登记。
pub(crate) fn exec_packet(
    c: &Connection,
    day: &str,
    task: i64,
    release_id: i64,
    index: usize,
) -> ApiResult<Value> {
    let role = role(c, day, task)?;
    let now = Utc::now();
    let (_, segment, mut packet) = segment_packet(c, day, task, &role, &role.publisher, release_id, index, now)?;
    if segment.media_ids.len() > 1 {
        return Err(no("原生串帖执行器目前只接纯文或单图分段"));
    }
    packet["execution"] = if index == 1 {
        "prepare_thread_root".into()
    } else {
        "thread_segment_reply".into()
    };
    Ok(packet)
}

// 只读对账包:与 InspectRoot/ReconcileSegment 同一意图复核链——body_sha、
// 审定媒体、段序全部读原台账,不重新校验可写性(原帖既可能有也可能没有,
// 对账只看实见证据)。返回包里带 attempt_id 与已存 permalink(若有)。
pub(crate) fn observer_packet(
    c: &Connection,
    day: &str,
    task: i64,
    release_id: i64,
    index: usize,
) -> ApiResult<Value> {
    let role = role(c, day, task)?;
    let r = release(c, day, task, release_id)?;
    let row: Option<(String, String, String, Option<String>)> = c
        .query_row(
            "SELECT body_sha,intent_at,media,permalink FROM x_thread_segments
             WHERE release_id=?1 AND segment=?2",
            params![r.id, index],
            |z| Ok((z.get(0)?, z.get(1)?, z.get(2)?, z.get(3)?)),
        )
        .optional()
        .map_err(sql)?;
    let Some((body_sha, intent_at, raw_media, permalink)) = row else {
        return Err(no("本段没有提交意图，不存在可对账的浏览器读数"));
    };
    let (_, body, _) = review::draft_version(c, &key(day, &role.fact), r.rev)?;
    let content = parse_content(&body)?;
    let segment = content
        .segments
        .get(index - 1)
        .ok_or_else(|| no("原段材料缺失"))?;
    let approved: Vec<String> =
        serde_json::from_str(&raw_media).map_err(anyhow::Error::from)?;
    if approved != segment.media_ids
        || body_sha != format!("{:x}", Sha256::digest(segment.body.as_bytes()))
    {
        return Err(no("原段的审定内容已变化，对账包不再可信"));
    }
    let attempt: String = c
        .query_row(
            "SELECT attempt FROM x_thread_segments WHERE release_id=?1 AND segment=?2",
            params![r.id, index],
            |z| z.get(0),
        )
        .map_err(sql)?;
    Ok(json!({"execution":"thread_observe_segment","day":day,"task":task,
        "release_id":r.id,"index":index,"revision":r.rev,"fingerprint":r.approved,"account":ACCOUNT,
        "body":segment.body,"media":approved.iter().map(|id|json!({"id":id})).collect::<Vec<_>>(),
        "parent_url":(index>1).then(||parent_permalink(c,r.id,index)).flatten(),
        "intent_at":intent_at,"attempt_id":attempt,"public_url":permalink}))
}

fn parent_permalink(c: &Connection, release_id: i64, index: usize) -> Option<String> {
    c.query_row(
        "SELECT permalink FROM x_thread_segments WHERE release_id=?1 AND segment=?2",
        params![release_id, index - 1],
        |z| z.get::<_, Option<String>>(0),
    )
    .optional()
    .ok()
    .flatten()
    .flatten()
}
'''
# insert before "#[derive(Deserialize)]\n#[serde(tag = \"action\""
anchor='#[derive(Deserialize)]\n#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]'
assert anchor in src,'action enum anchor missing'
src=src.replace(anchor,addition+'\n'+anchor,1)
open(path,'w',encoding='utf-8').write(src)
print('added exec_packet/observer_packet')
