path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()

# 1) PlanReconcile 变体:原发布岗在原单授权一次只读对账或重派写动作。
#    授权只是台账,不做在线请求;实际派发由传输层在时限内办理。
enum_anchor='''    ReconcileSegment {
        actor: String,
        release_id: i64,
        index: usize,
        attempt_id: String,
        observation: Observation,
    },
}'''
enum_new='''    ReconcileSegment {
        actor: String,
        release_id: i64,
        index: usize,
        attempt_id: String,
        observation: Observation,
    },
    PlanReconcile {
        actor: String,
        release_id: i64,
        index: usize,
    },
}'''
assert enum_anchor in src,'enum anchor missing'
src=src.replace(enum_anchor,enum_new,1)

# 2) match 臂:跟在 ReconcileSegment 臂之后。先找 ReconcileSegment 臂收尾位置——
#    它在 match 的最后一个臂,后面紧跟 "    }\n    Ok((attempt, preparation, submission))"
arm_anchor='''                tx.execute("UPDATE x_thread_segments SET permalink=?3,published_at=?4,observed_at=?5,receipt=?6
                    WHERE release_id=?1 AND segment=?2 AND permalink IS NULL",params![r.id,index,observation.permalink,published.to_rfc3339(),observed.to_rfc3339(),record.to_string()]).map_err(sql)?;
            }
        }
    }'''
arm_new='''                tx.execute("UPDATE x_thread_segments SET permalink=?3,published_at=?4,observed_at=?5,receipt=?6
                    WHERE release_id=?1 AND segment=?2 AND permalink IS NULL",params![r.id,index,observation.permalink,published.to_rfc3339(),observed.to_rfc3339(),record.to_string()]).map_err(sql)?;
            }
        }
        Action::PlanReconcile {
            actor,
            release_id,
            index,
        } => {
            // 原办理人的手动续核授权:自动续派有固定上限,超出后或确定性
            // 不符的链条不靠抬上限解决,由原岗在原单授权一次续办。授权只记
            // 台账,不做在线请求;实际派发给已配对扩展由传输层在十分钟时限内
            // 办理,随该次派发消耗,不论成败不自动重复。
            let r = release(&tx, &day, task, release_id)?;
            if actor != role.publisher || actor != r.publisher {
                return Err(no("仅原发布岗可在原单授权续办"));
            }
            let row: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT intent_at,permalink FROM x_thread_segments
                     WHERE release_id=?1 AND segment=?2",
                    params![r.id, index],
                    |z| Ok((z.get(0)?, z.get(1)?)),
                )
                .optional()
                .map_err(sql)?;
            let (_, body, _) = review::draft_version(&tx, &key(&day, &role.fact), r.rev)?;
            let total = parse_content(&body)?.segments.len();
            let action = match &row {
                // 有意图未确认:只读对账续核
                Some((_, None)) => "thread_observe",
                Some((_, Some(_))) => {
                    return Err(no("本段已有确认原帖，无需续办"));
                }
                None => {
                    // 无意图:写动作重派,只对本串真正的下一段开放,
                    // 前面有未决意图或段序不符一律拒——跳段写是撕裂。
                    let done = count_done(&tx, r.id)?;
                    let unknown: bool = tx
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM x_thread_segments
                             WHERE release_id=?1 AND permalink IS NULL)",
                            [r.id],
                            |z| z.get(0),
                        )
                        .map_err(sql)?;
                    if unknown || index != done + 1 || index > total {
                        return Err(no("只能续办本串的下一段；有未决意图的段须先对账"));
                    }
                    if index == 1 {
                        "thread_root"
                    } else {
                        "segment_reply"
                    }
                }
            };
            let operation = format!("x-thread:{}:{}", r.id, index);
            let inflight: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM x_thread_transport_runs
                     WHERE operation=?1 AND action=?2 AND finished_at IS NULL)",
                    params![operation, action],
                    |z| z.get(0),
                )
                .map_err(sql)?;
            if inflight {
                return Err(no("该相位已有在办派发，无需重复授权"));
            }
            let exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM x_thread_reconciles
                     WHERE operation=?1 AND action=?2 AND result IS NULL
                     AND julianday(expires_at)>julianday(?3))",
                    params![operation, action, at],
                    |z| z.get(0),
                )
                .map_err(sql)?;
            if !exists {
                tx.execute(
                    "INSERT INTO x_thread_reconciles VALUES(?1,?2,?3,?4,?5,?6,?7,NULL)
                     ON CONFLICT(operation,action) DO UPDATE SET actor=excluded.actor,day=excluded.day,
                     asked_at=excluded.asked_at,expires_at=excluded.expires_at,result=NULL",
                    params![
                        operation,
                        action,
                        task,
                        actor,
                        day,
                        at,
                        (now + Duration::minutes(10)).to_rfc3339()
                    ],
                )
                .map_err(sql)?;
            }
        }
    }'''
assert arm_anchor in src,'arm anchor missing'
src=src.replace(arm_anchor,arm_new,1)

# 3) count_done 小助手
helper='''
fn count_done(c: &Connection, release_id: i64) -> ApiResult<usize> {
    let n: i64 = c
        .query_row(
            "SELECT count(*) FROM x_thread_segments WHERE release_id=?1 AND permalink IS NOT NULL",
            [release_id],
            |r| r.get(0),
        )
        .map_err(sql)?;
    Ok(n as usize)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Observation {'''
old_obs='''#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Observation {'''
assert old_obs in src
src=src.replace(old_obs,helper,1)
open(path,'w',encoding='utf-8').write(src)
print('PlanReconcile added')
