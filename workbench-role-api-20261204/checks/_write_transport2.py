path=r'target/x-thread-transport-20261201/src/x_thread_transport.rs'
src=open(path,encoding='utf-8').read()

# 修正 derive:候选去重(同一 operation 手动与自动不重复入列)
old='''    candidates.sort_by_key(|(prio, _)| *prio);'''
new='''    // 同一 operation 手动授权优先,自动候选去重——一次派发只出一个形状。
    let mut seen = std::collections::HashSet::new();
    candidates.retain(|(_, job)| seen.insert(job["operation"].as_str().unwrap_or("").to_string()));
    candidates.sort_by_key(|(prio, _)| *prio);'''
assert old in src
src=src.replace(old,new,1)

part2='''

// 拼一份可下发的执行/观察包。所有业务校验都在 x_thread 原单函数里,
// 这里只做相位选择;校验不过的候选不出列(返回 None)。
fn build_job(
    tx: &Connection,
    operation: &str,
    action: &str,
    task: i64,
    manual: bool,
    expires: Option<&str>,
    _now: DateTime<Utc>,
) -> ApiResult<Option<Value>> {
    let Some((release_id, segment)) = parse_operation(operation) else {
        return Ok(None);
    };
    let day: String = tx
        .query_row("SELECT day FROM role_work WHERE id=?1", [task], |r| r.get(0))
        .optional()
        .map_err(sql)?
        .unwrap_or_default();
    if day.is_empty() {
        return Ok(None);
    }
    let packet = match action {
        "thread_root" | "segment_reply" => {
            match x_thread::exec_packet(tx, &day, task, release_id, segment) {
                Ok(p) => p,
                Err(_) => return Ok(None),
            }
        }
        "thread_observe" => match x_thread::observer_packet(tx, &day, task, release_id, segment) {
            Ok(p) => p,
            Err(_) => return Ok(None),
        },
        _ => return Ok(None),
    };
    let mut job = json!({"task":task,"action":action,"operation":operation,"packet":packet});
    if manual {
        job["manual_recheck"] = json!(true);
        if let Some(e) = expires {
            job["recheck_expires_at"] = json!(e);
        }
    }
    Ok(Some(job))
}

// 自动路径的派发资格:从未派过可派;在办不重复派;已完结的每次尝试
// 全部是可自动续的形状且未达上限才续——确定性不符与账号信号留在原单,
// 固定两次封顶后由原岗在原单授权,不靠抬上限。
fn offer_or_resume(
    tx: &Connection,
    operation: &str,
    action: &str,
    task: i64,
    _observe: bool,
    _expires: Option<&str>,
    now: DateTime<Utc>,
    flags: &Flags,
) -> ApiResult<Option<Value>> {
    if !flags.attempt_echo {
        // 不能回传尝试归属的客户端会撕裂多次派发的结算,本单不派。
        return Ok(None);
    }
    let stats: (i64, i64) = tx
        .query_row(
            "SELECT count(*),coalesce(sum(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END),0)
             FROM x_thread_transport_runs WHERE operation=?1 AND action=?2",
            params![operation, action],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(sql)?;
    let (total, inflight) = stats;
    if inflight > 0 || total >= AUTO_CAP {
        return Ok(None);
    }
    if total > 0 {
        let mut q = tx
            .prepare(
                "SELECT result FROM x_thread_transport_runs
                 WHERE operation=?1 AND action=?2 AND finished_at IS NOT NULL",
            )
            .map_err(sql)?;
        let results = q
            .query_map(params![operation, action], |r| r.get::<_, String>(0))
            .map_err(sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql)?;
        let all_retryable = results.iter().all(|raw| {
            serde_json::from_str::<Value>(raw)
                .map(|v| auto_retryable(action, &v))
                .unwrap_or(false)
        });
        if !all_retryable || results.len() as i64 != total {
            return Ok(None);
        }
    }
    build_job(tx, operation, action, task, false, None, now)
}

// command 代理的派发核验:同一原单、同一动作、存在未完结派发行。
// 配对扩展只能在被派发的动作内执行命令;授权步骤不在这条通道上。
fn require_offer(c: &Connection, operation: &str, run_action: &str, task: i64) -> ApiResult<()> {
    if !operation_belongs(c, operation, task)? {
        return Err(invalid(
            StatusCode::FORBIDDEN,
            "操作号未唯一归属此原单",
        ));
    }
    let offered: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM x_thread_transport_runs
             WHERE operation=?1 AND action=?2 AND task=?3 AND finished_at IS NULL)",
            params![operation, run_action, task],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if !offered {
        return Err(invalid(
            StatusCode::FORBIDDEN,
            "本原单没有这项仍在办理的派发",
        ));
    }
    Ok(())
}

pub(crate) async fn apply(
    State(app): State<Arc<App>>,
    h: HeaderMap,
    Json(v): Json<Value>,
) -> ApiResult<Json<Value>> {
    // 与长文同一边界:本通道只面向已配对扩展,工作台页面身份不接受。
    crate::extension_jobs::require_paired(&app, &h)?;

    // command 是原单后端的窄代理:apply_core 自带事务边界,外层不再持事务。
    if v["action"].as_str() == Some("command") {
        let run_action = v["run_action"].as_str().unwrap_or("");
        let task_id = v["task"].as_i64().ok_or_else(|| no("缺原单编号"))?;
        let command = v["command"].clone();
        let step = command["step"].as_str().unwrap_or("");
        let operation = command["operation"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| no("缺本次派发操作号"))?;
        if step == "record_stop" {
            return record_stop(&app, &v, operation, run_action, task_id).map(Json);
        }
        let permitted = matches!(
            (run_action, step),
            ("thread_root", "begin_root")
                | ("segment_reply", "begin_reply")
                | ("thread_root", "reconcile_segment")
                | ("segment_reply", "reconcile_segment")
                | ("thread_observe", "reconcile_segment")
        );
        if !permitted {
            return Err(invalid(
                StatusCode::FORBIDDEN,
                "本次派发不允许此执行步骤；放行与对账授权须在工作台由原角色办理",
            ));
        }
        {
            let c = connection(&app.db)?;
            require_offer(&c, operation, run_action, task_id)?;
        }
        // step 键换名为 x_thread::Action 的 serde tag;operation 是传输层
        // 概念,剥掉不进业务动作。
        let mut mapped = command.clone();
        if let Some(obj) = mapped.as_object_mut() {
            obj.remove("step");
            obj.remove("operation");
            obj.insert("action".into(), json!(step));
        }
        let typed: x_thread::Action = serde_json::from_value(mapped)
            .map_err(|_| no("执行步骤格式不符"))?;
        let actor = v["actor"].as_str().unwrap_or("").trim().to_string();
        if actor.is_empty() {
            return Err(no("缺办理人"));
        }
        // 动作的 actor 必须与派发执行者一致——配对令牌不能借他人名义办理。
        let action_actor = match &typed {
            x_thread::Action::BeginRoot { actor, .. }
            | x_thread::Action::BeginReply { actor, .. }
            | x_thread::Action::BeginSegment { actor, .. }
            | x_thread::Action::InspectRoot { actor, .. }
            | x_thread::Action::ReconcileSegment { actor, .. }
            | x_thread::Action::PrepareRoot { actor, .. }
            | x_thread::Action::Release { actor, .. } => actor.clone(),
        };
        if action_actor != actor {
            return Err(invalid(
                StatusCode::FORBIDDEN,
                "执行者与派发身份不符",
            ));
        }
        let day = v["day"].as_str().filter(|s| s.len() == 10).unwrap_or("");
        crate::valid_day(day)?;
        let mut c = connection(&app.db)?;
        let outcome = (|| {
            let tx = c
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(sql)?;
            let result = x_thread::apply_core(&tx, &app, day, task_id, typed);
            match result {
                Ok(tuple) => {
                    tx.commit().map_err(sql)?;
                    Ok(tuple)
                }
                Err(e) => Err(e),
            }
        })();
        let (attempt, preparation, submission) = outcome?;
        let c2 = connection(&app.db)?;
        let mut response = x_thread::read_view_public(&c2, day, task_id)?;
        if let Some(packet) = attempt {
            response["dispatch"] = packet;
        }
        if let Some(packet) = preparation {
            response["preparation"] = packet;
        }
        if let Some(state) = submission {
            response["submission"] = state;
        }
        return Ok(Json(response));
    }

    let mut c = connection(&app.db)?;
    let tx = c
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(sql)?;
    let at = Utc::now().to_rfc3339();
    let action = v["action"].as_str().unwrap_or("");
    let response = match action {
        "next" => {
            let version = v["version"].as_str().filter(|s| {
                !s.is_empty()
                    && s.len() <= 24
                    && s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            });
            let Some(version) =
                version.filter(|_| v["engine"] == "chrome" && v["capability"] == CAPABILITY)
            else {
                return Err(invalid(
                    StatusCode::CONFLICT,
                    "请使用支持串帖通道的 Chrome 工作台扩展",
                ));
            };
            tx.execute(
                "INSERT INTO x_thread_transport_driver VALUES(1,?1,?2) ON CONFLICT(id)
                 DO UPDATE SET version=excluded.version,last_seen_at=excluded.last_seen_at",
                params![version, at],
            )
            .map_err(sql)?;
            let hold = browser_work::held_for(&tx, ACCOUNT, LANE)?;
            let enabled = crate::task_admin::dispatch_enabled(&tx, "x_thread")?;
            let flags = Flags {
                attempt_echo: v["attempt_echo"] == true,
            };
            match derive(&tx, &at, &flags)? {
                Some(job) => {
                    let operation = job["operation"].as_str().unwrap_or("").to_string();
                    let act = job["action"].as_str().unwrap_or("").to_string();
                    let task_id = job["task"].as_i64().unwrap_or(0);
                    if !operation_belongs(&tx, &operation, task_id)? {
                        return Err(no("操作号未唯一归属此原单，未派发"));
                    }
                    let attempt: i64 = 1 + tx
                        .query_row(
                            "SELECT coalesce(max(attempt),0) FROM x_thread_transport_runs
                             WHERE operation=?1 AND action=?2",
                            params![operation, act],
                            |r| r.get::<_, i64>(0),
                        )
                        .map_err(sql)?;
                    let mut job = job;
                    job["attempt"] = json!(attempt);
                    tx.execute(
                        "INSERT INTO x_thread_transport_runs(operation,action,attempt,task,offered_at)
                         VALUES(?1,?2,?3,?4,?5)",
                        params![operation, act, attempt, task_id, at],
                    )
                    .map_err(sql)?;
                    // 手动授权单次消耗:派发即消耗,不论成败都不再重复下发。
                    if job["manual_recheck"] == true {
                        tx.execute(
                            "UPDATE x_thread_reconciles SET result=?3
                             WHERE operation=?1 AND action=?2 AND result IS NULL",
                            params![operation, act, at],
                        )
                        .map_err(sql)?;
                    }
                    json!({"job":job,"channel_enabled":enabled})
                }
                None => json!({"job":null,"channel_enabled":enabled,
                    "lane_hold":hold.map(|h|h["reason"].clone()).unwrap_or(Value::Null)}),
            }
        }
        "report" => {
            let operation = v["operation"].as_str().unwrap_or("");
            let act = v["run_action"].as_str().unwrap_or("");
            if operation.is_empty() || act.is_empty() {
                return Err(no("回执缺原操作或动作"));
            }
            let task_id = v["task"].as_i64().ok_or_else(|| no("回执缺原单号"))?;
            if !operation_belongs(&tx, operation, task_id)? {
                return Err(no("回执操作号未唯一归属此原单"));
            }
            let attempt = v["attempt"].as_i64();
            let row: Option<(Option<i64>, Option<String>, i64)> = if let Some(at_no) = attempt {
                tx.query_row(
                    "SELECT task,result,attempt FROM x_thread_transport_runs
                     WHERE operation=?1 AND action=?2 AND attempt=?3",
                    params![operation, act, at_no],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(sql)?
            } else {
                return Err(no("回执必须指明实际领取的尝试号"));
            };
            let Some((run_task, prior, attempt_no)) = row else {
                return Err(no("该动作未曾派发，回执拒收"));
            };
            if run_task != Some(task_id) {
                return Err(no("回执的原单编号与派发不符"));
            }
            if let Some(existing) = prior.as_deref() {
                // 同一派发的重复回执只允许原样再来一次(网络重试),
                // 不许用新结果覆盖已记账的第一次。
                let incoming = serde_json::to_string(&v["result"]).map_err(anyhow::Error::from)?;
                if existing == incoming {
                    return Ok(Json(json!({"ok":true})));
                }
                return Err(no("该派发已有回执，保留第一次记录"));
            }
            let result = serde_json::to_string(&v["result"]).map_err(anyhow::Error::from)?;
            tx.execute(
                "UPDATE x_thread_transport_runs SET finished_at=?4,result=?5
                 WHERE operation=?1 AND action=?2 AND attempt=?3",
                params![operation, act, attempt_no, at, result],
            )
            .map_err(sql)?;
            crate::browser_work::event(
                &tx,
                task_id,
                "x-thread-transport-report",
                &json!({"operation":operation,"run_action":act,"result":v["result"],"at":at})
                    .to_string(),
            )?;
            json!({"ok":true})
        }
        _ => return Err(no("未知动作")),
    };
    tx.commit().map_err(sql)?;
    Ok(Json(response))
}

// 停点回执:与长文同一证据标准——只接登录/验证/拒绝/限流四类,
// 时间必须落在本次派发之后,账号级影响以 x-short 共享作用域入账,
// 串帖与短帖互为可见,不因通道不同漏停。
fn record_stop(
    app: &App,
    v: &Value,
    operation: &str,
    run_action: &str,
    task_id: i64,
) -> ApiResult<Value> {
    let command = &v["command"];
    let reason = command["reason"].as_str().unwrap_or("");
    let http_status = command["http_status"].as_u64().map(|n| n as u16);
    let observed_at = command["observed_at"].as_str().unwrap_or("");
    let c = connection(&app.db)?;
    require_offer(&c, operation, run_action, task_id)?;
    let offered_at: String = c
        .query_row(
            "SELECT offered_at FROM x_thread_transport_runs
             WHERE operation=?1 AND action=?2 AND finished_at IS NULL",
            params![operation, run_action],
            |r| r.get(0),
        )
        .optional()
        .map_err(sql)?
        .ok_or_else(|| no("本次派发已完结，停点回执不再受理"))?;
    let at = DateTime::parse_from_rfc3339(observed_at)
        .map_err(|_| no("停点时间格式不符"))?;
    let started = DateTime::parse_from_rfc3339(&offered_at).map_err(|_| no("派发时间异常"))?;
    if at < started
        || at > Utc::now() + chrono::Duration::seconds(30)
        || !matches!(
            (reason, http_status),
            ("login_required", None | Some(401))
                | ("challenge", None | Some(403))
                | ("access_denied", None | Some(403))
                | ("rate_limit", None | Some(429))
        )
    {
        return Err(no("该回执无法证明本次串帖出现了登录、验证、拒绝或限流停点"));
    }
    if browser_work::held_for(&c, ACCOUNT, LANE)?.is_none() {
        browser_work::record_observed_stop(
            &c,
            ACCOUNT,
            task_id,
            reason,
            LANE,
            "x-thread",
            "原单浏览器观察",
            &json!({"http_status":http_status,"network":{"observed_at":at.to_rfc3339()}}),
        )
        .map_err(|e| invalid(StatusCode::INTERNAL_SERVER_ERROR, &format!("{e}")))?;
    }
    Ok(json!({"ok":true}))
}

#[derive(serde::Deserialize)]
pub(crate) struct MediaScope {
    task: i64,
    operation: String,
}

// 只能读取本次已派写动作包里的分段配图:在办、归属、段内三件齐备。
pub(crate) async fn media(
    State(app): State<Arc<App>>,
    Path((day, fact, id)): Path<(String, String, String)>,
    Query(scope): Query<MediaScope>,
    h: HeaderMap,
) -> ApiResult<Response> {
    crate::extension_jobs::require_paired(&app, &h)?;
    crate::valid_day(&day)?;
    if fact.len() > 200 || id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid(StatusCode::BAD_REQUEST, "材料地址不符"));
    }
    let c = connection(&app.db)?;
    if !operation_belongs(&c, &scope.operation, scope.task)? {
        return Err(invalid(StatusCode::FORBIDDEN, "操作号未唯一归属此原单"));
    }
    let Some((release_id, segment)) = parse_operation(&scope.operation) else {
        return Err(invalid(StatusCode::FORBIDDEN, "操作号格式不符"));
    };
    let open: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM x_thread_transport_runs
             WHERE operation=?1 AND task=?2 AND action IN ('thread_root','segment_reply')
             AND finished_at IS NULL)",
            params![scope.operation, scope.task],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if !open {
        return Err(invalid(StatusCode::FORBIDDEN, "本段没有仍在办理的写动作派发"));
    }
    let belongs: bool = c
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM x_thread_releases r JOIN role_work w ON w.id=r.task
             WHERE r.id=?1 AND r.task=?2 AND w.day=?3 AND w.fact=?4)",
            params![release_id, scope.task, day, fact],
            |r| r.get(0),
        )
        .map_err(sql)?;
    if !belongs {
        return Err(invalid(StatusCode::FORBIDDEN, "材料地址与本放行不符"));
    }
    let (rev,): (i64,) = c
        .query_row(
            "SELECT rev FROM x_thread_releases WHERE id=?1",
            [release_id],
            |r| Ok((r.get(0)?,)),
        )
        .map_err(sql)?;
    let body: String = c
        .query_row(
            "SELECT body FROM draft_versions WHERE day=?1 AND fact=?2 AND channel='x_thread' AND rev=?3",
            params![day, fact, rev],
            |r| r.get(0),
        )
        .map_err(sql)?;
    let content: Value = serde_json::from_str(&body).map_err(anyhow::Error::from)?;
    let included = content["segments"]
        .as_array()
        .and_then(|v| v.get(segment - 1))
        .and_then(|s| s["media_ids"].as_array())
        .is_some_and(|ids| ids.iter().any(|x| x.as_str() == Some(id.as_str())) || {
            // serde_json Value 数组元素是 Value,直接比字符串
            ids.iter().any(|x| x == &json!(id))
        });
    if !included {
        return Err(invalid(StatusCode::FORBIDDEN, "图片不属于本次已派发的分段"));
    }
    let row = c
        .query_row(
            "SELECT mime,bytes FROM local_media WHERE day=?1 AND fact=?2 AND id=?3",
            params![day, fact, id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
        )
        .optional()
        .map_err(anyhow::Error::from)?
        .ok_or_else(|| invalid(StatusCode::NOT_FOUND, "未找到本选题的图片"))?;
    Ok((
        [
            (header::CONTENT_TYPE, row.0.as_str()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        row.1,
    )
        .into_response())
}
'''
src=src.rstrip()+'\n'+part2
open(path,'w',encoding='utf-8').write(src)
print('transport body complete:',len(src.splitlines()),'lines')
