path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()

# BeginReply 的 match 臂:镜像 BeginRoot 的意图换实证逻辑,index>=2、
# 意图未存在时才登记;已存在只对账;材料/原版不匹配记 not_submitted。
anchor='''        Action::BeginSegment {
            actor,
            release_id,
            index,
        } => {
            let (r, segment, packet) =
                segment_packet(&tx, &day, task, &role, &actor, release_id, index, now)?;
            attempt = Some(record_segment(&tx, &r, &segment, packet, &at)?);
        }'''
new=anchor+'''
        Action::BeginReply {
            actor,
            release_id,
            index,
            revision,
            fingerprint,
            observed,
        } => {
            if index < 2 {
                return Err(bad("回复段从第 2 段开始"));
            }
            let r = release(&tx, &day, task, release_id)?;
            if actor != role.publisher || actor != r.publisher {
                return Err(no("仅原发布岗可办理本段"));
            }
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM x_thread_segments WHERE release_id=?1 AND segment=?2)",
                    params![release_id, index],
                    |row| row.get(0),
                )
                .map_err(sql)?;
            if exists {
                submission = Some(
                    json!({"state":"reconcile_only","intent_recorded":true,"reason":"本段已有意图，只核原帖"}),
                );
            } else {
                match (|| -> ApiResult<_> {
                    if !app.task_clock {
                        return Err(no("本机工作台时钟未运行"));
                    }
                    let (r, segment, packet) =
                        segment_packet(&tx, &day, task, &role, &actor, release_id, index, now)?;
                    if revision != r.rev || fingerprint != r.approved || segment.media_ids.len() > 1 {
                        return Err(no("本段材料、原版或执行器能力已变化"));
                    }
                    let parent = packet["parent_url"]
                        .as_str()
                        .ok_or_else(|| no("上一段原帖未确认，本段不能提交"))?
                        .to_string();
                    check_native_reply(&observed, &segment, &parent, now)?;
                    Ok((r, segment, packet))
                })() {
                    Ok((r, segment, packet)) => {
                        let mut issued = record_segment(&tx, &r, &segment, packet, &at)?;
                        issued["execution"] = "submit_thread_reply_once".into();
                        issued["tab_id"] = observed.tab_id.into();
                        issued["document_id"] = observed.document_id.into();
                        attempt = Some(issued);
                        submission =
                            Some(json!({"state":"intent_recorded","intent_recorded":true}));
                    }
                    Err(e) if e.0.is_client_error() => {
                        submission = Some(
                            json!({"state":"not_submitted","intent_recorded":false,"reason":e.1}),
                        )
                    }
                    Err(e) => return Err(e),
                }
            }
        }'''
assert anchor in src,'BeginSegment arm anchor missing'
src=src.replace(anchor,new,1)
open(path,'w',encoding='utf-8').write(src)
print('BeginReply arm added')
