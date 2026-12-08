path = r"target/article-line-3d2f0f28-candidate/backend-source/src/article_workbench.rs"
src = open(path, encoding="utf-8").read()

def swap(old, new, count=1):
    global src
    n = src.count(old)
    assert n == count, f"anchor count {n} != {count}: {old[:90]!r}"
    src = src.replace(old, new)

# 1. Command enum 增加变体(放在 ReadPublic 之后)
swap("""    ReadPublic {
        operation: String,
        observed: PublicReadback,
    },""",
"""    ReadPublic {
        operation: String,
        observed: PublicReadback,
    },
    RequestPublicReadback {
        operation: String,
        url: String,
    },""")

# 2. schema 增加登记表
swap("""        layout TEXT, preview TEXT, reopened TEXT, intent_at TEXT, public TEXT
    )",
    )?;
    legacy::schema(c)""",
"""        layout TEXT, preview TEXT, reopened TEXT, intent_at TEXT, public TEXT
    )",
    )?;
    // 原发布岗登记的已知原帖链接：只读对账的候选来源之一。
    // 登记不等于已发；每条装版办理至多一条，换链接或重复登记都被拒。
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS article_public_readback_requests(
        operation TEXT PRIMARY KEY, task INTEGER NOT NULL, url TEXT NOT NULL, requested_at TEXT NOT NULL
    )",
    )?;
    legacy::schema(c)""")

# 3. 停点豁免名单:RequestPublicReadback 是登记动作,与在线状态无关,但它是纯台账写入,
#    有停点时应保持「不继续在线办理」的语义——不豁免,沿用默认拒绝。
#    (无需改动豁免列表)

# 4. 处理臂:插到 ReadPublic 臂之前
swap("""        Command::ReadPublic {
            operation,
            observed,
        } => read_public(&tx, day, id, &active(&tx, id, &operation)?, observed)?,""",
"""        Command::RequestPublicReadback { operation, url } => {
            let r = active(&tx, id, &operation)?;
            if r["intent_at"].is_null() {
                return Err(no("本办理没有提交意图，不能登记原帖对账"));
            }
            if r["public"].is_object() || r["public_url"].is_string() {
                return Err(no("原帖已核回，不能再登记候选链接"));
            }
            let prefix = format!("https://x.com/{}/status/", ACCOUNT.trim_start_matches('@'));
            let id_part = url.strip_prefix(&prefix).unwrap_or("");
            if !url.starts_with(&prefix) || !platform_id(id_part) || id_part.len() + prefix.len() != url.len() {
                return Err(no("只接受本账号原帖的准确永久链接"));
            }
            // 已有从提交回执拿到的候选时，人在原单登记的链接不许另立第二条；
            // 同链接视为同一事实,不同链接是冲突。
            let submitted: Option<String> = tx.query_row(
                "SELECT result FROM article_transport_runs WHERE operation=?1 AND action='submit_due'",
                [&operation], |r| r.get(0)).optional().map_err(sql)?.flatten();
            if let Some(existing) = submitted
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                .and_then(|v| v["public_url_candidate"].as_str().map(str::to_owned))
            {
                if existing != url {
                    return Err(no("提交回执已带另一条候选链接，保留原记录"));
                }
            }
            // 同一办理的链接只能登记一次：相同链接幂等返回，不同链接明确拒绝。
            let prior: Option<String> = tx.query_row(
                "SELECT url FROM article_public_readback_requests WHERE operation=?1",
                [&operation], |r| r.get(0)).optional().map_err(sql)?;
            match prior.as_deref() {
                Some(existing) if existing == url => {}
                Some(_) => return Err(no("本办理已登记另一条链接，保留原记录")),
                None => {
                    // 已派出的原帖回读必须对应同一链接；已派未回或已回的派发不再接受登记。
                    let offered_read: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM article_transport_runs WHERE operation=?1 AND action='observe_public')",
                        [&operation], |r| r.get(0)).optional().map_err(sql)?.unwrap_or(false);
                    if offered_read {
                        return Err(no("原帖回读已派发，链接以派发为准，不再登记"));
                    }
                    let at = Utc::now().to_rfc3339();
                    tx.execute("INSERT INTO article_public_readback_requests VALUES(?1,?2,?3,?4)",
                        params![operation, id, url, at]).map_err(sql)?;
                    event(&tx, id, "article-public-readback-request",
                        &json!({"operation":operation,"url":url}).to_string())?;
                }
            }
        }
        Command::ReadPublic {
            operation,
            observed,
        } => read_public(&tx, day, id, &active(&tx, id, &operation)?, observed)?,""")

open(path, "w", encoding="utf-8", newline="\n").write(src)
print("article_workbench.rs patched")
