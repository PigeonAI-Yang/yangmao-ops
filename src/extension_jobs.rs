use crate::{article_delivery,browser_work,browser_routing,connection,invalid,same_host,ApiError,ApiResult,App};
use axum::{extract::State,http::{header,HeaderMap,StatusCode},response::{Html,IntoResponse,Response},Json};
use axum::extract::Query;
use chrono::{DateTime,Utc};
use rusqlite::{params,Connection,OptionalExtension,TransactionBehavior};
use serde_json::{json,Value};
use sha2::Digest;
use std::sync::Arc;

pub(crate) const ACCOUNT:&str="@ymtuanlive";
const ACCOUNT_PROTOCOL:&str="account-home-v6";
fn no(m:&str)->ApiError { invalid(StatusCode::CONFLICT,m) }
fn db(e:rusqlite::Error)->ApiError { anyhow::Error::from(e).into() }

fn rate_limit_hold_phase(hold:&Option<Value>, now:DateTime<Utc>)->(bool,bool){
    let Some(hold)=hold else{return (false,false)};
    if hold["reason"]!="rate_limit" {return (false,false)}
    let Some(until)=hold["not_before"].as_str().and_then(|s|time(s).ok()) else{return (false,false)};
    (until>now,until<=now)
}

fn stored_finish_state(result:&str,intent:Option<&str>,daily_finish:bool,rate_defer:bool)->String{
    if result=="access_stop"&&intent.is_some(){"unknown".to_owned()}
    else if rate_defer{"queued".to_owned()}
    else if result=="rate_limit"&&daily_finish{"not_submitted".to_owned()}
    else{result.to_owned()}
}

// ===== 短帖审定图形状与有序多图能力 =====
// 冻结包的媒体形状决定哪一类扩展可以领这张单：
//   PureText —— 无图(v1 形状,media 为 null)
//   SingleV1 —— 单图 v1 形状(media 对象含 id/mime/href),纯文与单图
//               的已有路径逐字不变,现役扩展行为零扰动。
//   OrderedV2 —— 有序多图 v2 形状(schema:x_short_media_v2 + images[],
//               无 media 键)。只有声明了 ordered_media 能力的扩展可领。
// 分流规则：1 张及以下永远冻结 v1,2–4 张冻结 v2。旧扩展永远看不见
// v2 形状,这是「不能误激活」的结构性保证。
#[derive(PartialEq,Clone,Copy)]
enum MediaShape{PureText,SingleV1,OrderedV2}

// 终态幂等豁免的存执核验(item 297 实证 266-268,站长退回意见 12-14 收窄):
// 豁免只在四条同时成立时生效——原单已是 confirmed 终态、该确认确实出自
// read_scan_verify 扫描确认路径、已存回执的 permalink 是有效同链接、
// 已存回执带发布时刻。意图逐字一致性由调用点在每日意图闸内另行核验,
// 这个函数只认存执事实本身,不满足任何一条即不豁免、走原终态拒绝。
// 手工对账、重放确认、其他落账路径的 confirmed 不在豁免范围——那个
// 结局只能照常待核,不能借豁免误放重复 finish。
fn scan_preconfirmed_evidence(state:&str,daily_finish:bool,receipt_stored:Option<&str>)->bool{
    if !daily_finish||state!="confirmed"{return false;}
    let Some(stored)=receipt_stored.and_then(|s|serde_json::from_str::<Value>(s).ok())else{return false;};
    if stored["settled_by"].as_str()!=Some("read_scan_verify"){return false;}
    let url=stored["permalink"].as_str().unwrap_or("");
    if !status_url(url){return false;}
    let published=stored["published_at"].as_str().unwrap_or("");
    !published.is_empty()&&time(published).is_ok()
}

// 279 裁决(item 274):无提交意图的终态要退回授权或重排,必须先证明
// 同一发布目的的全部在卷尝试都没有进入提交。三种可证形状:取证挂接
// 前死亡、取证会话在场但零创建流量、每条创建都是明确业务拒绝(4xx
// 或错误码且无 rest_id)。200 无 ID、传输半截、提取异常一律证据不足,
// 保留 not_submitted 由人工销账,不自动重排也不释放授权。
fn non_submission_proven(receipt:&Value)->bool{
    let mev=&receipt["mutation_evidence"];
    if mev.is_null()||mev.as_object().is_none(){return true;}
    if mev["error"].is_string(){return false;}
    if mev["seen"]==false{return true;}
    let Some(mutations)=mev["mutations"].as_array()else{
        return mev["seen"]!=true;
    };
    if mutations.is_empty(){return true;}
    mutations.iter().all(|m|{
        if m["derived"]["tweet_rest_id"].is_string(){return false;}
        // 429 是平台限流、408 是传输超时,都不是「可证未提交」的业务拒绝。
        let status_rejected=m["response_status"].as_i64().is_some_and(|s|
            (400..500).contains(&s) && s!=408 && s!=429);
        let business_refused=m["derived"]["error_codes"].as_array().is_some_and(|a|!a.is_empty());
        status_rejected||business_refused
    })
}

fn media_shape(p:&Value)->MediaShape{
    if p["schema"].as_str()==Some(crate::article_delivery::SHORT_MEDIA_SCHEMA)
        && p["images"].is_array(){return MediaShape::OrderedV2}
    if p["media"]["id"].is_string(){MediaShape::SingleV1}else{MediaShape::PureText}
}

fn frozen_short_package(reader:&Connection,day:&str,task:i64,actor:&str)->ApiResult<Value>{
    let pack=article_delivery::scheduled_short_package(reader,day,task,actor)?;
    if pack.get("post_relation").is_some(){
        return Err(no("引用帖或文章回复须从原稿按关系目标办理，未放行成普通短帖"));
    }
    Ok(pack)
}

// 指纹复核的读取侧:与冻结形状无关,多图稿不能被 v1 的硬拒误中和。
fn current_short_fingerprint(tx:&Connection,day:&str,task:i64,actor:&str)->Option<Value>{
    article_delivery::short_package_v2(tx,day,task,actor).ok()
        .map(|p|p["fingerprint"].clone())
        .or_else(||article_delivery::short_package(tx,day,task,actor).ok()
            .map(|p|p["fingerprint"].clone()))
}

fn ordered_positions(p:&Value)->Vec<Value>{
    p["images"].as_array().cloned().unwrap_or_default()
}

// 上传终局证据的服务端结构复核（issue #350）：扩展已经按链路口径裁决，
// 服务端不把客户端一句 ready 当唯一事实——media_id/chain_proof 数量、
// upload_counts 的 FINALIZE 计数与非 2xx 缺席、upload_evidence 中逐媒体
// 2xx FINALIZE、composer image_count/image_loaded 必须同形同数。静默兜底
// 的时钟判定只能在执行端做；这里复核的是它必须落在共享证据字段里。
fn upload_finality_evidence(evidence:&Value,expected_count:usize)->bool {
    let finalize=&evidence["upload_finalize"];
    let Some(ids)=finalize["media_ids"].as_array() else{return false};
    let Some(chains)=finalize["chain_proof"].as_array() else{return false};
    if finalize["ready"]!=true||ids.len()!=expected_count||chains.len()!=expected_count{return false}
    if !ids.iter().all(|id|id.as_str().is_some_and(|s|(4..=32).contains(&s.len())&&s.bytes().all(|b|b.is_ascii_digit()))){
        return false
    }
    if !chains.iter().all(|c|matches!(c.as_str(),Some("upload_chain_md5"|"upload_chain_bytes"))){return false}
    let counts=&evidence["upload_counts"];
    if counts["init"].as_u64().unwrap_or(0)<expected_count as u64
        ||counts["finalize"].as_u64().unwrap_or(0)<expected_count as u64{return false}
    if let Some(responses)=counts["responses"].as_object(){
        if responses.keys().any(|status|status.parse::<u64>().ok().is_none_or(|s|!(200..300).contains(&s))){return false}
    }else{return false}
    let composer=&evidence["composer_media"];
    if composer["image_count"].as_u64()!=Some(expected_count as u64)||composer["image_loaded"]!=true{return false}
    let Some(entries)=evidence["upload_evidence"].as_array() else{return false};
    let finalize_entries:Vec<&Value>=entries.iter().filter(|entry|
        entry["command"]=="FINALIZE"&&entry["status"].as_u64().is_some_and(|s|(200..300).contains(&s))).collect();
    if finalize_entries.len()<expected_count{return false}
    ids.iter().filter_map(Value::as_str).all(|id|finalize_entries.iter().any(|entry|
        entry["url"].as_str().is_some_and(|u|u.contains(id))
            ||entry["postData"].as_str().is_some_and(|u|u.contains(id))))
}

// 单图装版证据复核：原有「同一审定原图、一次上传、瓷砖加载」硬条件之外,
// 2026-12-31 起必须有共享上传终局证据。缺证据一律 fail-closed,绝不因
// blob 预览存在而落提交意图。
fn single_upload_evidence(evidence:&Value,expected_sha:&str,rebind_ok:bool)->bool {
    evidence["kind"]=="single_original_upload"&&evidence["source_sha256"]==expected_sha&&
    evidence["empty_before_upload"]==true&&evidence["upload_count"]==1&&evidence["loaded_count"]==1&&
    evidence["upload_error"]==false&&rebind_ok&&upload_finality_evidence(evidence,1)
}

// 有序多图装版证据的服务端结构校验(2026-12-05 两段式裁定):
// 发前的媒体 ID/MD5 会话门禁整体退役——X 媒体复用与异步索引使提交前
// 不存在可依赖的稳定身份,真伪裁决全部移到发后公开回读与删除流程。
// 这里保留的是与媒体 ID 无关的结构证据:逐位原图身份(mime+字节数+
// SHA-256 与库里原图字节独立吻合)与瓷砖加载事实——「上传的是审定原图」
// 依然是提交意图落账的前置,虚传审定外内容在此落拒;但媒体复用、会话
// 缺席或 ID 缺失不再阻塞提交,上传会话原文留存仅供发后对照与诊断。
fn ordered_upload_evidence(tx:&Connection,day:&str,fact:&str,positions:&[Value],proof:&Value)->bool {
    if !(2..=4).contains(&positions.len()) || proof["kind"]!="ordered_original_upload"
        || proof["empty_before_upload"]!=true || proof["upload_count"]!=1 || proof["upload_error"]!=false
        || !upload_finality_evidence(proof,positions.len()) {
        return false;
    }
    let (Some(files),Some(tiles))=(proof["bound_files"].as_array(),proof["tiles"].as_array()) else{return false};
    if files.len()!=positions.len() || tiles.len()!=positions.len() { return false; }
    for (i,((position,file),tile)) in positions.iter().zip(files).zip(tiles).enumerate() {
        let order=Some((i+1) as u64);
        let Some(expected)=position["id"].as_str() else{return false};
        if file["position"].as_u64()!=order || file["sha256"]!=expected || tile["position"].as_u64()!=order
            || tile["loaded"]!=true {
            return false;
        }
        // 原图字节自己重算 SHA-256,证明力在库字节上,不吃客户端随附字段。
        let mime=position["mime"].as_str().unwrap_or("");
        let row:Option<(String,Vec<u8>)>=tx.query_row(
            "SELECT mime,bytes FROM local_media WHERE day=?1 AND fact=?2 AND id=?3",
            rusqlite::params![day,fact,expected],|r|Ok((r.get(0)?,r.get(1)?))).optional().ok().flatten();
        let Some((stored_mime,stored))=row else{return false};
        if stored_mime!=mime||stored.len() as u64!=position["bytes"].as_u64().unwrap_or(u64::MAX)
            ||format!("{:x}",sha2::Sha256::digest(&stored))!=expected{
            return false;
        }
    }
    true
}
// 发后对照用的逐位上传会话媒体 ID(诊断/强核验输入):从 attachment
// 事件里原样读出,缺席位置为 null;不构成提交门,只服务发后核验。
fn ordered_session_ids(positions:&[Value],proof:&Value)->Vec<Option<String>> {
    let empty=||positions.iter().map(|_|None).collect::<Vec<Option<String>>>();
    let Some(tiles)=proof["tiles"].as_array() else{return empty()};
    if tiles.len()!=positions.len() { return empty(); }
    tiles.iter().enumerate().map(|(i,tile)|{
        if tile["position"].as_u64()==Some((i+1) as u64)&&tile["chain"]=="upload_session_md5"{
            tile["media_id"].as_str().filter(|s|{
                (15..=20).contains(&s.len())&&s.bytes().all(|b|b.is_ascii_digit())&&!s.starts_with('0')
            }).map(str::to_owned)
        }else{None}
    }).collect()
}

pub(crate) fn schema(c:&Connection)->anyhow::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS browser_extension_jobs(
      id INTEGER PRIMARY KEY,day TEXT NOT NULL,task INTEGER NOT NULL,actor TEXT NOT NULL,rev INTEGER NOT NULL,
      purpose TEXT NOT NULL,engine TEXT NOT NULL,instance_id TEXT,profile_id TEXT,
      config_version INTEGER,package TEXT NOT NULL,state TEXT NOT NULL,
      granted_at TEXT NOT NULL,deadline TEXT NOT NULL,claimed_at TEXT,intent_at TEXT,lease TEXT,receipt TEXT,
      UNIQUE(day,task,rev,purpose));
      CREATE TABLE IF NOT EXISTS browser_extension_regrants(
        id INTEGER PRIMARY KEY,job INTEGER NOT NULL REFERENCES browser_extension_jobs(id),
        actor TEXT NOT NULL,granted_at TEXT NOT NULL,prior_deadline TEXT NOT NULL,deadline TEXT NOT NULL,
        prior_state TEXT NOT NULL,prior_receipt TEXT);
      CREATE TABLE IF NOT EXISTS browser_extension_identity_resumptions(
        job INTEGER PRIMARY KEY REFERENCES browser_extension_jobs(id),actor TEXT NOT NULL,at TEXT NOT NULL,
        prior_deadline TEXT NOT NULL,prior_claimed_at TEXT NOT NULL,prior_receipt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_extension_composer_resumptions(
        job INTEGER PRIMARY KEY REFERENCES browser_extension_jobs(id),actor TEXT NOT NULL,at TEXT NOT NULL,
        prior_deadline TEXT NOT NULL,prior_claimed_at TEXT NOT NULL,prior_receipt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_extension_input_resumptions(
        job INTEGER PRIMARY KEY REFERENCES browser_extension_jobs(id),actor TEXT NOT NULL,at TEXT NOT NULL,
        prior_deadline TEXT NOT NULL,prior_claimed_at TEXT NOT NULL,prior_receipt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_extension_preparation_events(
        id INTEGER PRIMARY KEY,job INTEGER NOT NULL REFERENCES browser_extension_jobs(id),kind TEXT NOT NULL,
        claimed_at TEXT NOT NULL,at TEXT NOT NULL,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS browser_extension_preparation_lookup
        ON browser_extension_preparation_events(job,claimed_at,kind);
      CREATE TABLE IF NOT EXISTS browser_extension_reconcile_retries(
        job INTEGER PRIMARY KEY REFERENCES browser_extension_jobs(id),
        scheduled_at TEXT NOT NULL,retry_at TEXT NOT NULL,fired_at TEXT,receipt TEXT NOT NULL);")?;
    // 本机配对:工作台页面(同源,受 same_host 保护)经桥发放一次令牌,
    // 扩展服务工作者持久持有,之后自动接单的直发调用凭令牌通过。
    // 任意网页跨域写入没有令牌,照旧被 same_host 拒绝。
    c.execute_batch("CREATE TABLE IF NOT EXISTS browser_extension_pairing(
        id INTEGER PRIMARY KEY CHECK(id=1),token TEXT NOT NULL,paired_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_extension_pairing_events(
        id INTEGER PRIMARY KEY,at TEXT NOT NULL,agent TEXT NOT NULL,note TEXT NOT NULL);")?;
    // 运行时健康:扩展每次直发调用自带的 worker 自报指纹(build_id 由部署
    // 换装脚本改写,worker 启动后不可变)。换装验证只认这里最新所见的
    // build_id 与候选期望值逐字符相等,且回执时刻足够新;磁盘文件 SHA
    // 与 LevelDB 只作旁证——MV3 服务工作者对 unpacked 文件变更有缓存
    // 滞后,不能据此证明运行中的代码版本。单行表,最新值覆盖旧值。
    c.execute_batch("CREATE TABLE IF NOT EXISTS browser_extension_runtime(
        build_id TEXT NOT NULL,booted_at TEXT NOT NULL,
        manifest_version TEXT NOT NULL,extension_url TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,last_seen_at TEXT NOT NULL,
        seen_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(build_id,booted_at));
      CREATE TABLE IF NOT EXISTS browser_extension_activation(
        id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,state TEXT NOT NULL,
        requested_at TEXT NOT NULL,expires_at TEXT NOT NULL,actor TEXT NOT NULL,
        prior_worker TEXT NOT NULL,prior_jobs TEXT NOT NULL,target TEXT NOT NULL,
        stop_receipt TEXT,completed_at TEXT,completed_build_id TEXT,failure TEXT,updated_at TEXT NOT NULL);")?;
    // item 377 受管实例身份:配对扩展在受管浏览器内自报稳定实例 UUID、
    // 引擎与 profile 标记,桌面路由据此把打开请求派发给活着的实例,
    // 不再接受 format! 拼出的虚构身份。旧版本扩展不上报,三列保持 NULL。
    {
        let rt_cols=c.prepare("PRAGMA table_info(browser_extension_runtime)")?
            .query_map([],|r|r.get::<_,String>(1))?.collect::<Result<Vec<_>,_>>()?;
        for (name,ddl) in [
            ("instance_uuid","ALTER TABLE browser_extension_runtime ADD COLUMN instance_uuid TEXT"),
            ("engine","ALTER TABLE browser_extension_runtime ADD COLUMN engine TEXT"),
            ("profile_tag","ALTER TABLE browser_extension_runtime ADD COLUMN profile_tag TEXT"),
            ("diagnostics","ALTER TABLE browser_extension_runtime ADD COLUMN diagnostics TEXT"),
        ] {
            if !rt_cols.iter().any(|n|n==name){c.execute_batch(ddl)?;}
        }
    }
    // 发后核验策略(2026-12-06 站长裁决 item 14 e850):单行配置表,
    // strict = 缺会话 ID 按未知并删除(CTO 原裁定强保证);
    // weak_pass = 数量+逐位公开媒体键+顺序 DOM 核验通过即落 confirmed,
    // 强核验留作增强目标。策略值只有这两种,变更逐次留审计事件——
    // 页面和扩展都拿不到伪造入口,任何弱核验落账都能指回配置行或
    // 逐单授权留痕。缺省(表内无行)按 strict,与裁定前行为一致。
    c.execute_batch("CREATE TABLE IF NOT EXISTS browser_extension_postverify_policy(
        id INTEGER PRIMARY KEY CHECK(id=1),policy TEXT NOT NULL,
        updated_at TEXT NOT NULL,updated_by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_extension_postverify_policy_events(
        id INTEGER PRIMARY KEY,at TEXT NOT NULL,actor TEXT NOT NULL,
        prior_policy TEXT NOT NULL,next_policy TEXT NOT NULL);")?;
    // due_at marks when a granted job becomes executable. SQLite predates
    // ALTER TABLE ADD COLUMN IF NOT EXISTS, so check pragma first. Jobs granted
    // before this column existed were immediate; their grant time is the due time.
    let columns=c.prepare("PRAGMA table_info(browser_extension_jobs)")?
        .query_map([],|r|r.get::<_,String>(1))?.collect::<Result<Vec<_>,_>>()?;
    let has_due=columns.iter().any(|n|n=="due_at");
    if !has_due{
        c.execute("ALTER TABLE browser_extension_jobs ADD COLUMN due_at TEXT",[])?;
        c.execute("UPDATE browser_extension_jobs SET due_at=granted_at WHERE due_at IS NULL",[])?;
    }
    // 启动兜底:服务停机期间过窗且从未有提交意图的单,授权退回 authorized、
    // 单本身落到终态。这类单从未投出,退回不影响在平台上的任何事实;
    // 有 intent 的单不在这里碰,只能走对账。
    let now=Utc::now().to_rfc3339();
    settle_expired(c,&now)?;
    // 历史行一次性修复:finish 授权退回上线前落下的无意图终态单
    // (not_submitted/access_stop),稿件同样从未投出——释放仍卡在
    // extension_dispatch 的授权,否则这些稿永远无法重排。幂等:
    // 授权已经不在 extension_dispatch 的行不受影响,之后的新终态由
    // finish 自己退回,不会再走进这里。
    {
        let mut backfill=c.prepare("SELECT package,day FROM browser_extension_jobs
            WHERE intent_at IS NULL AND purpose='publish'
            AND state IN ('not_submitted','access_stop')")?;
        let rows=backfill.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?
            .collect::<Result<Vec<_>,_>>()?;
        for (package,day) in &rows{
            if let Ok(p)=serde_json::from_str::<Value>(package){
                let fact=p["fact"].as_str().unwrap_or("");
                let revision=p["revision"].as_i64().unwrap_or(0);
                // 同版授权只有一条。若另一张单(重排后的新单)已在办理或已有
                // 提交意图,extension_dispatch 属于那张单的消费,这里绝不能放。
                let consumed_elsewhere:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_jobs
                    WHERE day=?1 AND json_extract(package,'$.fact')=?2 AND json_extract(package,'$.revision')=?3
                    AND (intent_at IS NOT NULL OR state IN ('queued','preparing','unknown')))",
                    params![day,fact,revision],|r|r.get(0))?;
                if consumed_elsewhere{continue;}
                c.execute("UPDATE short_schedule_authorizations SET state='authorized'
                    WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
                    params![day,fact,revision,p["fingerprint"].as_str().unwrap_or("")])?;
            }
        }
    }
    Ok(())
}
// 回执硬限 48000 字节的超限处置（P0-2，CTO 12-13 评审裁）：重扫诊断增强后
// 最坏载荷可能顶破帽线——拒收等于饿死链，与 r26 加帽的初衷相悖。处置改为
// 分层裁剪诊断数据，业务锚点（state/permalink/published_at/body/reason/stage/
// checks）一律不动，溢出只裁诊断并在回执里如实标注，recorded 必须仍是 true。
// 裁剪次序：mutation_evidence 长文串 → 扫描 posts/entries 大数组 → trace 中段。
// trace 头尾保留：进入/结案两端是时序判据，中段同型循环条目可弃（折叠计数
// 已在扩展侧做过一次,这里只兜底极端长度）。
const RECEIPT_CAP: usize = 48000;

pub(crate) fn cap_receipt_diagnostics(r: &mut Value) {
    if !r.is_object() || r.to_string().len() <= RECEIPT_CAP { return; }
    // 第一层:mutation 取证长文串逐条截断,条目本身永不丢——
    // derived.tweet_rest_id 可能只长在末条上(CTO 12-13 二次评审裁),
    // 删条目等于把 status_verify 快速通道的身份凭证一起裁掉。
    // 只缩诊断文本,每条的结构化 ID/判定字段(derived/request_uri/query_id/
    // endpoint/seen 家族)逐字节保留。
    if let Some(ms) = r["mutation_evidence"]["mutations"].as_array_mut() {
        let mut clipped = false;
        for m in ms.iter_mut() {
            for key in ["body", "post", "request_post_head", "response_body"] {
                if let Some(s) = m[key].as_str() {
                    if s.chars().count() > 400 {
                        let kept: String = s.chars().take(400).collect();
                        m[key] = json!(format!("{kept}\u{2026}[receipt_cap_clipped]"));
                        clipped = true;
                    }
                }
            }
        }
        if clipped { r["receipt_cap_mutation_trimmed"] = json!(true); }
    }
    if r.to_string().len() <= RECEIPT_CAP { return; }
    // 第二层:扫描 posts/entries 大数组只留前 2 条,文本逐条截断。
    for key in ["posts", "entries"] {
        if let Some(arr) = r["scan"][key].as_array_mut() {
            // 裁剪计数先落本地变量——arr 借用活着期间不能再写 r["scan"]。
            let dropped = if arr.len() > 2 { let d = arr.len() - 2; arr.truncate(2); Some(d) } else { None };
            for item in arr.iter_mut() {
                if let Some(s) = item["text"].as_str() {
                    if s.chars().count() > 240 {
                        let kept: String = s.chars().take(240).collect();
                        item["text"] = json!(format!("{kept}\u{2026}[receipt_cap_clipped]"));
                    }
                }
            }
            if let Some(d) = dropped { r["scan"]["receipt_cap_dropped"] = json!(d); }
        }
    }
    if r.to_string().len() <= RECEIPT_CAP { return; }
    // upload_evidence 是上传终局门禁的诊断副本,不是业务锚点。极端长
    // 协议体先截字符串再截条目;条数保留前 12 条——compactUploadEvidence
    // 已把 INIT/FINALIZE 关键证据排在前面,截尾不会反过来吃掉终局链。
    if let Some(arr) = r["upload_evidence"].as_array_mut() {
        let mut trimmed = false;
        for entry in arr.iter_mut() {
            for key in ["url", "postData", "body"] {
                if let Some(s) = entry[key].as_str() {
                    if s.chars().count() > 180 {
                        let kept: String = s.chars().take(180).collect();
                        entry[key] = json!(format!("{kept}\u{2026}[receipt_cap_clipped]"));
                        trimmed = true;
                    }
                }
            }
        }
        if arr.len() > 12 { arr.truncate(12); trimmed = true; }
        if trimmed { r["receipt_cap_upload_trimmed"] = json!(true); }
    }
    if r.to_string().len() <= RECEIPT_CAP { return; }
    // 第三层:mutation 长文串再降档(400→160 字符)。条目仍全保——
    // 它们是逐条独立的结构事实,诊断文本的可读性可以为体量让步。
    if let Some(ms) = r["mutation_evidence"]["mutations"].as_array_mut() {
        let mut clipped = false;
        for m in ms.iter_mut() {
            for key in ["body", "post", "request_post_head", "response_body"] {
                if let Some(s) = m[key].as_str() {
                    if s.chars().count() > 160 {
                        let kept: String = s.chars().take(160).collect();
                        m[key] = json!(format!("{kept}\u{2026}[receipt_cap_clipped_hard]"));
                        clipped = true;
                    }
                }
            }
        }
        if clipped { r["receipt_cap_mutation_trimmed"] = json!(true); }
    }
    if r.to_string().len() <= RECEIPT_CAP { return; }
    // 第四层:trace 中段丢弃,保留前 8 条与后 24 条(两端是时序判据)。
    if let Some(arr) = r["trace"].as_array_mut() {
        if arr.len() > 32 {
            let head: Vec<Value> = arr.iter().take(8).cloned().collect();
            let tail: Vec<Value> = arr.iter().skip(arr.len().saturating_sub(24)).cloned().collect();
            let dropped = arr.len() - head.len() - tail.len();
            let mut merged = head;
            merged.extend(tail);
            *arr = merged;
            r["trace_trimmed_middle"] = json!(dropped);
        }
    }
}

pub(crate) fn pairing_token(c:&Connection)->ApiResult<Option<String>>{
    c.query_row("SELECT token FROM browser_extension_pairing WHERE id=1",[],|r|r.get(0)).optional().map_err(db)
}
// 发后核验全局策略:strict(缺省)=缺会话 ID 按未知进删除流;
// weak_pass=数量+逐位公开媒体键+顺序 DOM 核验通过即 confirmed。
// 策略存在库内单行表,不在代码里写死;任何变更走 postverify_policy_set
// 并逐次留审计事件。逐单 weak_verification_grant 授权依旧有效且优先——
// 历史单的人工处置不随全局策略翻转而失效。
fn postverify_policy(c:&Connection)->ApiResult<String>{
    Ok(c.query_row("SELECT policy FROM browser_extension_postverify_policy WHERE id=1",
        [],|r|r.get::<_,String>(0)).optional().map_err(db)?.unwrap_or_else(||"strict".to_string()))
}
// 这张单当前生效的弱核验口令:逐单留痕授权优先,其次全局策略。
// 返回 Some("weak_pass") 时,执行端按弱核验裁决;None 按强核验。
fn effective_weak_policy(c:&Connection,job:i64)->ApiResult<Option<String>>{
    let granted:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events
        WHERE job=?1 AND kind='weak_verification_grant')",[job],|r|r.get(0)).map_err(db)?;
    if granted{return Ok(Some("weak_pass".to_string()))}
    if postverify_policy(c)?=="weak_pass"{return Ok(Some("weak_pass".to_string()))}
    Ok(None)
}
fn host_header_ok(app:&App,h:&HeaderMap)->bool{
    let authority = format!("127.0.0.1:{}", app.port);
    h.get(header::HOST).and_then(|v| v.to_str().ok()) == Some(authority.as_str())
}
// 本机 Host 校验不可豁免。在此之上:同源页面通行;配对扩展凭令牌也通行,
// 但令牌身份能办什么由调用方按动作另行收紧——配对只买来"扩展可以执行",
// 买不来放行、授权或维护。任意网页跨域调用拿不到令牌,行为不变。
pub(crate) fn host_or_paired(app:&App,h:&HeaderMap)->ApiResult<()>{
    if !host_header_ok(app,h){
        return Err(invalid(StatusCode::FORBIDDEN,"仅允许从本机地址访问"));
    }
    if same_host(app,h).is_ok(){return Ok(());}
    require_paired(app,h)
}
pub(crate) fn require_paired(app:&App,h:&HeaderMap)->ApiResult<()>{
    if !host_header_ok(app,h){
        return Err(invalid(StatusCode::FORBIDDEN,"仅允许从本机地址访问"));
    }
    let c=connection(&app.db)?;
    let offered=h.get("x-ym-extension-pairing").and_then(|v|v.to_str().ok());
    if let (Some(offered),Some(token))=(offered,pairing_token(&c)?){
        if !offered.is_empty()&&offered==token{return Ok(());}
    }
    Err(invalid(StatusCode::FORBIDDEN,"请使用已配对的工作台扩展"))
}
// 队列总览分两段:在途单(已入队未终态,含待核)永远全量返回,不受任何窗口
// 限制——50 篇同时排队也必须每一篇可见可办;终态单按编号倒序分页,
// 翻页游标是上一页最末编号,页大小固定 50。这样办理和待核不受最近若干条
// 窗口限制,终态历史可以完整翻看。
const TERMINAL_PAGE: i64 = 50;
fn compact_preparation(prepared_at:Option<String>,prepared_body:Option<Value>)->Option<Value>{
    prepared_body.map(|body|{
        let evidence=&body["evidence"];
        json!({"kind":"prepared","prepared_at":prepared_at,
            "next_allowed_at":body["next_allowed_at"].clone(),
            "next_allowed_at_beijing":crate::content_gates::beijing_rfc3339(body["next_allowed_at"].as_str()),
            "reasons":body["reasons"].clone(),
            "upload_finalize_ready":evidence["upload_finalize"]["ready"].clone(),
            "composer_media":evidence["composer_media"].clone()})
    })
}
fn summary(c:&Connection,terminal_after:Option<i64>)->ApiResult<Value>{
    let select="SELECT id,day,task,purpose,engine,due_at,
        CASE WHEN state IN ('queued','preparing') AND intent_at IS NULL AND julianday(deadline)<=julianday('now')
          THEN 'not_submitted' ELSE state END,
        granted_at,deadline,claimed_at,intent_at,
        CASE WHEN state IN ('queued','preparing') AND intent_at IS NULL AND julianday(deadline)<=julianday('now')
          THEN json_object('reason','expired_without_submit_intent') ELSE receipt END
        ,actor,
        (SELECT body FROM browser_extension_preparation_events WHERE job=browser_extension_jobs.id AND kind='diagnostic'
            AND claimed_at=browser_extension_jobs.claimed_at ORDER BY id DESC LIMIT 1),
        (SELECT body FROM browser_extension_preparation_events WHERE job=browser_extension_jobs.id AND kind='resume' ORDER BY id DESC LIMIT 1),
        (SELECT retry_at FROM browser_extension_reconcile_retries WHERE job=browser_extension_jobs.id),
        (SELECT fired_at FROM browser_extension_reconcile_retries WHERE job=browser_extension_jobs.id),
        package,
        (SELECT at FROM browser_extension_preparation_events WHERE job=browser_extension_jobs.id AND kind='prepared'
            AND claimed_at=browser_extension_jobs.claimed_at ORDER BY id DESC LIMIT 1),
        (SELECT body FROM browser_extension_preparation_events WHERE job=browser_extension_jobs.id AND kind='prepared'
            AND claimed_at=browser_extension_jobs.claimed_at ORDER BY id DESC LIMIT 1)
        FROM browser_extension_jobs";
    let read=|where_clause:&str,order:&str,params:&[&dyn rusqlite::ToSql]|->ApiResult<Vec<Value>>{
        let mut q=c.prepare(&format!("{select} {where_clause} {order}")).map_err(db)?;
        let rows=q.query_map(params,|r|{
            // 逐行投影冻结包的 fact 与包级 revision:老稿已排、新稿改版后,
            // 行显示的是入队时冻结的那一版,UI 不能拿当前稿的版次来猜。
            // 包内 body/media 是只读稿件内容的原始材料,一并发给页面;
            // media.data 在入队时已被剥除,没有 base64 负荷。
            let package=serde_json::from_str::<Value>(&r.get::<_,String>(17)?).unwrap_or_default();
            let due_at=r.get::<_,Option<String>>(5)?;
            let granted_at=r.get::<_,String>(7)?;
            let deadline=r.get::<_,String>(8)?;
            let claimed_at=r.get::<_,Option<String>>(9)?;
            let intent_at=r.get::<_,Option<String>>(10)?;
            let prepared_at=r.get::<_,Option<String>>(18)?;
            let prepared_body=r.get::<_,Option<String>>(19)?
                .and_then(|s|serde_json::from_str::<Value>(&s).ok());
            let preparation=compact_preparation(prepared_at,prepared_body);
            Ok(json!({"id":r.get::<_,i64>(0)?,"day":r.get::<_,String>(1)?,"task":r.get::<_,i64>(2)?,
            "purpose":r.get::<_,String>(3)?,"engine":r.get::<_,String>(4)?,
            "due_at":due_at,"due_at_beijing":crate::content_gates::beijing_rfc3339(due_at.as_deref()),
            "state":r.get::<_,String>(6)?,
            "granted_at":granted_at,"granted_at_beijing":crate::content_gates::beijing_rfc3339(Some(&granted_at)),
            "deadline":deadline,"deadline_beijing":crate::content_gates::beijing_rfc3339(Some(&deadline)),
            "claimed_at":claimed_at,"claimed_at_beijing":crate::content_gates::beijing_rfc3339(claimed_at.as_deref()),
            "intent_at":intent_at,"intent_at_beijing":crate::content_gates::beijing_rfc3339(intent_at.as_deref()),
            "receipt":r.get::<_,Option<String>>(11)?.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
            "actor":r.get::<_,String>(12)?,
            "diagnostic":r.get::<_,Option<String>>(13)?.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
            "last_preparation_resume":r.get::<_,Option<String>>(14)?.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
            "retry_at":r.get::<_,Option<String>>(15)?,"retry_fired_at":r.get::<_,Option<String>>(16)?,
            "preparation":preparation,
            "fact":package["fact"].clone(),"revision":package["revision"].clone(),"package":package}))
        }).map_err(db)?;
        Ok(rows.collect::<Result<Vec<_>,_>>().map_err(db)?)
    };
    // 在途:未到终态的全部单(queued/preparing/unknown 及过期未领取),
    // 按到点升序,最早该办的排在最前。
    let active=read("WHERE state IN ('queued','preparing','unknown')","ORDER BY COALESCE(due_at,granted_at),id", &[])?;
    // 终态:一页 50 条,游标翻页。
    let terminal_where=if terminal_after.is_some(){
        "WHERE state NOT IN ('queued','preparing','unknown') AND id<?1"
    }else{
        "WHERE state NOT IN ('queued','preparing','unknown')"
    };
    let terminal_sql=format!("ORDER BY id DESC LIMIT {}",TERMINAL_PAGE+1);
    let terminal_rows=match terminal_after{
        Some(after)=>read(terminal_where,&terminal_sql,&[&after])?,
        None=>read(terminal_where,&terminal_sql,&[])?,
    };
    // jobs 只含在途单(自动领单只吃这一段),terminal 是独立的终态分页,
    // 翻页时不会把在途单重复追加进列表。
    let mut terminal=terminal_rows;
    let next_after=(terminal.len() as i64>TERMINAL_PAGE).then(||
        terminal[TERMINAL_PAGE as usize-1]["id"].as_i64().unwrap_or(0)).filter(|id|*id>0);
    terminal.truncate(TERMINAL_PAGE as usize);
    Ok(json!({"timezone":"Asia/Shanghai","jobs":active,"terminal":terminal,"terminal_next_after":next_after,
        "extension_protocol":ACCOUNT_PROTOCOL,"grantable":grantable(c)?,
        "channel_enabled":crate::task_admin::dispatch_enabled(c,"x").unwrap_or(false)}))
}
// 只读运行时健康回读:换装验证的唯一判据。返回各 (build_id,booted_at)
// 组合的最近所见证词;调用方检查期望 build_id 存在、last_seen 足够新、
// 且没有别的组合仍在新鲜上报(旧 worker 残存会在表上显形)。
// 纯查询,不携带也不产生任何业务写操作。
/// 运行时自报落账:item 377 起扩展额外上报 instance_uuid/engine/profile_tag,
/// 桌面路由据此核对活实例身份。空值落 NULL,冲突更新不覆盖已有身份值。
pub(crate) fn runtime_seen(c:&Connection,rt:&Value)->ApiResult<()>{
    runtime_seen_diag(c,rt,None)
}
/// 诊断面与身份面同列落账:telemetry 可携带扩展侧车道观测,由 health 只读回读。
pub(crate) fn runtime_seen_diagnostics(c:&Connection,rt:&Value,diag:Option<&Value>)->ApiResult<()>{
    runtime_seen_diag(c,rt,diag)
}
fn runtime_seen_diag(c:&Connection,rt:&Value,diag:Option<&Value>)->ApiResult<()>{
    const RUNTIME_DIAGNOSTICS_CAP:usize=20000;
    let Some(build_id)=rt["build_id"].as_str().filter(|s|!s.is_empty()&&s.len()<=96)else{return Ok(())};
    let txt=|k:&str,max:usize|->Option<String>{
        rt[k].as_str().filter(|s|!s.is_empty()).map(|s|s[..s.len().min(max)].to_owned())
    };
    let stamp=chrono::Utc::now().to_rfc3339();
    let diag_text=diag.and_then(|d|serde_json::to_string(d).ok())
        .map(|s|{
            let len=s.chars().count();
            if len<=RUNTIME_DIAGNOSTICS_CAP{s}else{json!({"truncated":true,"omitted_chars":len}).to_string()}
        });
    c.execute("INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,diagnostics,first_seen_at,last_seen_at,seen_count)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9,1)
        ON CONFLICT(build_id,booted_at) DO UPDATE SET last_seen_at=excluded.last_seen_at,seen_count=seen_count+1,
        instance_uuid=COALESCE(excluded.instance_uuid,browser_extension_runtime.instance_uuid),
        engine=COALESCE(excluded.engine,browser_extension_runtime.engine),
        profile_tag=COALESCE(excluded.profile_tag,browser_extension_runtime.profile_tag),
        diagnostics=COALESCE(excluded.diagnostics,browser_extension_runtime.diagnostics)",
        params![&build_id[..build_id.len().min(96)],
            txt("booted_at",64).unwrap_or_default(),
            txt("manifest_version",32).unwrap_or_default(),
            txt("extension_url",160).unwrap_or_default(),
            txt("instance_uuid",96),txt("engine",16),txt("profile_tag",96),
            diag_text,stamp]).map_err(db)?;
    browser_routing::sync_runtime_identity(c,rt)?;
    activation_note_worker(c,rt)?;
    Ok(())
}

// ===== 受管扩展运行时换装激活（item #255）=====
// canonical API 只做三件事：先在同一个 SQLite 写事务里证明没有提交风险并
// 落下短暂领取闸，再调用受管 Chrome launcher 精确停止唯一受管实例，最后由
// 既有 watchdog 按原路径拉起。领取闸只拦新工作，不拦 intent/finish——一旦
// 已有工作在办，激活本身早已 fail-closed。
const ACTIVATION_GATE_SECONDS:i64=120;
const ACTIVATION_DEADLINE_MARGIN_SECONDS:i64=300;
const ACTIVATION_UNKNOWN_RISK_MINUTES:i64=10;
const ACTIVATION_WORKER_TELEMETRY_SECONDS:i64=120;
const ACTIVATION_READ_ONLY_TELEMETRY_LANES:&[&str]=&[
    "list_transport","x_read_transport","forum_reddit_transport","w1_render_transport",
];

fn telemetry_lane_is_read_only(key:&str)->bool{
    let normalize=|lane:&str|lane.trim().to_ascii_lowercase().replace('-',"_");
    let key=normalize(key);
    ACTIVATION_READ_ONLY_TELEMETRY_LANES.contains(&key.as_str())
}

fn activation_row(c:&Connection)->ApiResult<Option<Value>>{
    let row:Option<(String,String,String,String,String,String,String,String,Option<String>,Option<String>,Option<String>,Option<String>,String)>=c.query_row(
        "SELECT request_id,state,requested_at,expires_at,actor,prior_worker,prior_jobs,target,stop_receipt,
            completed_at,completed_build_id,failure,updated_at FROM browser_extension_activation WHERE id=1",
        [],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?,
            r.get(8)?,r.get(9)?,r.get(10)?,r.get(11)?,r.get(12)?))).optional().map_err(db)?;
    let Some((request_id,state,requested_at,expires_at,actor,prior_worker,prior_jobs,target,stop_receipt,
        completed_at,completed_build_id,failure,updated_at))=row else{return Ok(None)};
    let parse=|raw:String|serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
    let parse_opt=|raw:Option<String>|raw.and_then(|s|serde_json::from_str::<Value>(&s).ok());
    Ok(Some(json!({
        "request_id":request_id,"state":state,"requested_at":requested_at,"expires_at":expires_at,"actor":actor,
        "prior_worker":parse(prior_worker),"prior_jobs":parse(prior_jobs),"target":parse(target),
        "stop_receipt":parse_opt(stop_receipt),"completed_at":completed_at,"completed_build_id":completed_build_id,
        "failure":failure,"updated_at":updated_at,
    })))
}

pub(crate) fn activation_pending(c:&Connection,at:&str)->ApiResult<Option<Value>>{
    let Some(row)=activation_row(c)? else{return Ok(None)};
    if row["state"]!="pending"{return Ok(None)}
    let fresh:bool=c.query_row("SELECT julianday(?1)<julianday(?2)",
        params![at,row["expires_at"].as_str().unwrap_or("")],|r|r.get(0)).map_err(db)?;
    if fresh{return Ok(Some(row))}
    c.execute("UPDATE browser_extension_activation SET state='expired',updated_at=?1
        WHERE id=1 AND state='pending'",params![at]).map_err(db)?;
    Ok(None)
}

fn latest_chrome_worker(c:&Connection)->ApiResult<Option<Value>>{
    c.query_row("SELECT build_id,booted_at,manifest_version,last_seen_at,diagnostics
        FROM browser_extension_runtime WHERE engine='chrome' ORDER BY last_seen_at DESC,rowid DESC LIMIT 1",[],|r|Ok(json!({
        "build_id":r.get::<_,String>(0)?,
        "booted_at":r.get::<_,String>(1)?,
        "manifest_version":r.get::<_,String>(2)?,
        "last_seen_at":r.get::<_,String>(3)?,
        "diagnostics":r.get::<_,Option<String>>(4)?.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
        "engine":"chrome",
    }))).optional().map_err(db)
}

fn activation_job_snapshot(c:&Connection)->ApiResult<Value>{
    let mut counts=serde_json::Map::new();
    let mut q=c.prepare("SELECT state,COUNT(*) FROM browser_extension_jobs
        WHERE state IN ('queued','preparing','unknown') GROUP BY state").map_err(db)?;
    let rows=q.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).map_err(db)?
        .collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    for (state,count) in rows{counts.insert(state,json!(count));}
    let mut q=c.prepare("SELECT id,purpose,state,due_at,deadline,claimed_at,intent_at FROM browser_extension_jobs
        WHERE state IN ('queued','preparing','unknown') ORDER BY COALESCE(due_at,granted_at),id LIMIT 50").map_err(db)?;
    let jobs=q.query_map([],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"purpose":r.get::<_,String>(1)?,"state":r.get::<_,String>(2)?,
        "due_at":r.get::<_,Option<String>>(3)?,"deadline":r.get::<_,String>(4)?,
        "claimed_at":r.get::<_,Option<String>>(5)?,"intent_at":r.get::<_,Option<String>>(6)?,
    }))).map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    Ok(json!({"counts":Value::Object(counts),"active_jobs":jobs}))
}

fn activation_row_briefs<P:rusqlite::Params>(c:&Connection,where_clause:&str,sql_params:P)->ApiResult<Vec<Value>>{
    let sql=format!("SELECT id,purpose,state,due_at,deadline,claimed_at,intent_at FROM browser_extension_jobs {where_clause} ORDER BY id LIMIT 20");
    let mut q=c.prepare(&sql).map_err(db)?;
    let rows=q.query_map(sql_params,|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"purpose":r.get::<_,String>(1)?,"state":r.get::<_,String>(2)?,
        "due_at":r.get::<_,Option<String>>(3)?,"deadline":r.get::<_,String>(4)?,
        "claimed_at":r.get::<_,Option<String>>(5)?,"intent_at":r.get::<_,Option<String>>(6)?,
    }))).map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    Ok(rows)
}

fn activation_table_exists(c:&Connection,table:&str)->ApiResult<bool>{
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1)",
        [table],|r|r.get(0)).map_err(db)?)
}

fn activation_desktop_open_rows(c:&Connection)->ApiResult<Vec<Value>>{
    if !activation_table_exists(c,"desktop_browser_open_requests")?{
        return Ok(vec![json!({"reason":"desktop_browser_open_requests_schema_missing"})]);
    }
    let mut q=c.prepare("SELECT id,task,lane,state,requested_at,claimed_at FROM desktop_browser_open_requests
        WHERE state IN ('dispatching','open_requested','claimed') ORDER BY id LIMIT 20").map_err(db)?;
    let rows=q.query_map([],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"task":r.get::<_,Option<i64>>(1)?,"lane":r.get::<_,String>(2)?,
        "state":r.get::<_,String>(3)?,"requested_at":r.get::<_,String>(4)?,"claimed_at":r.get::<_,Option<String>>(5)?,
    }))).map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    Ok(rows)
}

fn activation_desktop_shot_rows(c:&Connection)->ApiResult<Vec<Value>>{
    if !activation_table_exists(c,"desktop_browser_shot_requests")?{
        return Ok(vec![json!({"reason":"desktop_browser_shot_requests_schema_missing"})]);
    }
    let mut q=c.prepare("SELECT id,day,lane,state,requested_at,claimed_at FROM desktop_browser_shot_requests
        WHERE state IN ('shot_requested','claimed') ORDER BY id LIMIT 20").map_err(db)?;
    let rows=q.query_map([],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"day":r.get::<_,String>(1)?,"lane":r.get::<_,String>(2)?,
        "state":r.get::<_,String>(3)?,"requested_at":r.get::<_,String>(4)?,"claimed_at":r.get::<_,Option<String>>(5)?,
    }))).map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    Ok(rows)
}

fn activation_x_list_rows(c:&Connection)->ApiResult<Vec<Value>>{
    if !activation_table_exists(c,"x_list_intake_jobs")?{
        return Ok(vec![json!({"reason":"x_list_intake_jobs_schema_missing"})]);
    }
    let mut q=c.prepare("SELECT id,day,list_id,state,claimed_at,deadline FROM x_list_intake_jobs
        WHERE state IN ('claimed','capturing') ORDER BY id LIMIT 20").map_err(db)?;
    let rows=q.query_map([],|r|Ok(json!({
        "id":r.get::<_,i64>(0)?,"day":r.get::<_,String>(1)?,"list_id":r.get::<_,String>(2)?,
        "state":r.get::<_,String>(3)?,"claimed_at":r.get::<_,Option<String>>(4)?,
        "deadline":r.get::<_,String>(5)?,
    }))).map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    Ok(rows)
}

fn activation_blockers(c:&Connection,now:DateTime<Utc>)->ApiResult<Value>{
    let at=now.to_rfc3339();
    settle_expired(c,&at)?;
    // X 名单有独立租约账本。激活前先把 SW 重启孤儿/15 分钟无进展单
    // 按服务端时钟结清；仍在办的 claimed/capturing 是只读采集，列入
    // interruptible_read_only 供部署审计，不作为发布/点击风险硬阻断。
    crate::morning_round::x_lists::settle_expired(c,&at)?;
    let preparing=activation_row_briefs(c,"WHERE state='preparing'",[])?;
    let unknown=activation_row_briefs(c,
        "WHERE state='unknown' AND receipt IS NULL AND intent_at IS NOT NULL
         AND julianday(intent_at)>julianday(?1,'-10 minutes')",params![at])?;
    let deadline_cutoff=(now+chrono::Duration::seconds(ACTIVATION_DEADLINE_MARGIN_SECONDS)).to_rfc3339();
    let deadline_risk=activation_row_briefs(c,
        "WHERE state='queued' AND receipt IS NULL AND intent_at IS NULL AND julianday(deadline)<=julianday(?1)",
        params![deadline_cutoff])?;
    let mut telemetry_busy=Vec::new();
    let mut read_only_telemetry_busy=Vec::new();
    if let Some(worker)=latest_chrome_worker(c)?{
        let telemetry_fresh=worker["last_seen_at"].as_str().and_then(parse_rfc3339)
            .is_some_and(|seen|(now-seen).num_seconds()<=ACTIVATION_WORKER_TELEMETRY_SECONDS);
        if telemetry_fresh{
            if let Some(diag)=worker["diagnostics"].as_object(){
                if let Some(jobs)=diag.get("short_post_jobs").and_then(Value::as_array){
                    for job in jobs.iter().filter(|j|j.is_object()).take(10){
                        telemetry_busy.push(json!({"lane":"x-short","job":job}));
                    }
                }
                for (lane,value) in diag{
                    if value.get("busy").and_then(Value::as_bool)==Some(true){
                        let row=json!({"lane":lane,"reason":"diagnostics_busy"});
                        if telemetry_lane_is_read_only(lane){
                            read_only_telemetry_busy.push(row);
                        }else{
                            telemetry_busy.push(row);
                        }
                    }
                }
            }
        }
    }
    let desktop_open=activation_desktop_open_rows(c)?;
    let desktop_shot=activation_desktop_shot_rows(c)?;
    let x_list_active=activation_x_list_rows(c)?;
    Ok(json!({
        "preparing":preparing,
        "unknown_submission_risk":unknown,
        "queued_deadline_within_activation_window":deadline_risk,
        "desktop_open_requests":desktop_open,
        "desktop_shot_requests":desktop_shot,
        "worker_telemetry_busy":telemetry_busy,
        "interruptible_read_only":{
            "x_list_active_captures":x_list_active,
            "worker_telemetry_busy":read_only_telemetry_busy,
        },
        "windows":{
            "activation_gate_seconds":ACTIVATION_GATE_SECONDS,
            "deadline_margin_seconds":ACTIVATION_DEADLINE_MARGIN_SECONDS,
            "unknown_risk_minutes":ACTIVATION_UNKNOWN_RISK_MINUTES,
        },
    }))
}

fn activation_has_blockers(blockers:&Value)->bool{
    ["preparing","unknown_submission_risk","queued_deadline_within_activation_window","desktop_open_requests","desktop_shot_requests","worker_telemetry_busy"]
        .iter().any(|key|blockers[*key].as_array().is_some_and(|rows|!rows.is_empty()))
}

fn manifest_at_least(actual:&str,target:&str)->bool{
    let parse=|value:&str|value.split('.').map(|part|part.parse::<u32>().unwrap_or(0)).collect::<Vec<_>>();
    let a=parse(actual);let t=parse(target);
    for index in 0..a.len().max(t.len()){
        let left=a.get(index).copied().unwrap_or(0);
        let right=t.get(index).copied().unwrap_or(0);
        if left<right{return false}
        if left>right{return true}
    }
    true
}

fn activation_target_match(worker:&Value,target:&Value)->bool{
    worker["build_id"].as_str()==target["build_id"].as_str()
        && worker["manifest_version"].as_str().is_some_and(|actual|
            target["manifest_version"].as_str().is_some_and(|wanted|manifest_at_least(actual,wanted)))
}

fn service_worker_build_id(text:&str)->Option<&str>{
    let marker="const BUILD_ID = \"";
    let start=text.find(marker)?+marker.len();
    let end=text[start..].find("\";")?+start;
    Some(&text[start..end])
}

fn validate_activation_target_disk(target:&Value)->ApiResult<()>{
    let dir=target["runtime_extension_dir"].as_str()
        .ok_or_else(||invalid(StatusCode::CONFLICT,"运行时换装目标快照缺少运行目录"))?;
    let dir=std::path::Path::new(dir);
    if !dir.is_dir(){return Err(invalid(StatusCode::CONFLICT,"运行时换装目标目录不存在或不可读"))}
    let manifest_path=dir.join("manifest.json");
    let raw=std::fs::read_to_string(&manifest_path)
        .map_err(|_|invalid(StatusCode::CONFLICT,"运行时换装目标 manifest 不存在或不可读"))?;
    let manifest:Value=serde_json::from_str(&raw)
        .map_err(|_|invalid(StatusCode::CONFLICT,"运行时换装目标 manifest 不是有效 JSON"))?;
    if manifest["version"]!=target["manifest_version"]{
        return Err(invalid(StatusCode::CONFLICT,"运行时换装目标 manifest 版本与磁盘运行物不一致"));
    }
    if manifest["background"]["service_worker"]!=target["service_worker"]{
        return Err(invalid(StatusCode::CONFLICT,"运行时换装目标 service worker 与磁盘 manifest 不一致"));
    }
    let sw_path=dir.join(target["service_worker"].as_str().unwrap_or(""));
    let sw=std::fs::read_to_string(&sw_path)
        .map_err(|_|invalid(StatusCode::CONFLICT,"运行时换装目标 service worker 文件不存在或不可读"))?;
    if service_worker_build_id(&sw)!=target["build_id"].as_str(){
        return Err(invalid(StatusCode::CONFLICT,"运行时换装目标 build_id 与磁盘 service worker 不一致"));
    }
    Ok(())
}

fn read_activation_target(app:&App)->ApiResult<Option<Value>>{
    let Some(host)=app.host_control.as_ref()else{
        return Err(invalid(StatusCode::CONFLICT,"此工作台实例未接入受管宿主"));
    };
    let path=host.join("chrome-watchdog").join("extension-runtime-target.json");
    if !path.is_file(){return Ok(None)}
    let raw=std::fs::read_to_string(&path)
        .map_err(|_|invalid(StatusCode::CONFLICT,"运行时换装目标快照不可读"))?;
    let target:Value=serde_json::from_str(&raw)
        .map_err(|_|invalid(StatusCode::CONFLICT,"运行时换装目标快照不是有效 JSON"))?;
    let valid_build=target["build_id"].as_str().is_some_and(|s|!s.is_empty()&&s.len()<=96);
    let valid_sw=target["service_worker"].as_str().is_some_and(|s|s.starts_with("background-sw-r")&&s.ends_with(".js")&&!s.bytes().any(|b|b==b'/'||b==92));
    let valid_version=target["manifest_version"].as_str().is_some_and(valid_extension_version);
    if !valid_build||!valid_sw||!valid_version{
        return Err(invalid(StatusCode::CONFLICT,"运行时换装目标快照缺失或格式无效"));
    }
    validate_activation_target_disk(&target)?;
    Ok(Some(target))
}

fn activation_public(c:&Connection,target:Option<&Value>)->ApiResult<Value>{
    let row=activation_row(c)?;
    let latest=latest_chrome_worker(c)?;
    let target_match=latest.as_ref().zip(target).map(|(worker,target)|activation_target_match(worker,target));
    if let Some(row)=row{
        let now=Utc::now().to_rfc3339();
        let expired_pending=row["state"]=="pending"&&!c.query_row("SELECT julianday(?1)<julianday(?2)",
            params![now,row["expires_at"].as_str().unwrap_or("")],|r|r.get::<_,bool>(0)).map_err(db)?;
        let effective_state=if expired_pending{"expired"}else{row["state"].as_str().unwrap_or("unknown")};
        let outcome=match effective_state{
            "pending"=>"pending",
            "completed"=>if target_match==Some(true){"completed_on_target"}else{"completed_off_target"},
            "failed"=>"failed",
            "expired"=>"expired",
            _=>"unknown",
        };
        let prior=row["prior_worker"].clone();
        let worker_changed=latest.as_ref().is_some_and(|worker|
            worker["build_id"]!=prior["build_id"]||worker["booted_at"]!=prior["booted_at"]);
        return Ok(json!({
            "state":effective_state,"outcome":outcome,"activation":row,
            "latest_worker":latest,"target_match":target_match,"worker_changed":worker_changed,
        }));
    }
    Ok(json!({"state":"idle","outcome":"idle","latest_worker":latest,"target_match":target_match,"worker_changed":false}))
}

fn activation_note_worker(c:&Connection,rt:&Value)->ApiResult<()>{
    if rt["engine"].as_str()!=Some("chrome"){return Ok(())}
    let Some(row)=activation_row(c)? else{return Ok(())};
    if row["state"]!="pending"{return Ok(())}
    if rt["build_id"].as_str()!=row["target"]["build_id"].as_str(){return Ok(())}
    let manifest_ok=rt["manifest_version"].as_str().is_some_and(|actual|
        row["target"]["manifest_version"].as_str().is_some_and(|wanted|manifest_at_least(actual,wanted)));
    if !manifest_ok{return Ok(())}
    let booted=rt["booted_at"].as_str().unwrap_or("");
    if booted.is_empty()||Some(booted)==row["prior_worker"]["booted_at"].as_str(){return Ok(())}
    let after_request:bool=c.query_row("SELECT julianday(?1)>=julianday(?2)",
        params![booted,row["requested_at"].as_str().unwrap_or("")],|r|r.get(0)).map_err(db)?;
    if !after_request{return Ok(())}
    let now=Utc::now().to_rfc3339();
    c.execute("UPDATE browser_extension_activation SET state='completed',completed_at=?1,completed_build_id=?2,updated_at=?1
        WHERE id=1 AND state='pending'",params![now,rt["build_id"].as_str().unwrap_or("")]).map_err(db)?;
    Ok(())
}

fn ps_single_quote(value:&str)->String{
    format!("'{}'",value.replace('\'',"''"))
}

fn run_managed_chrome_stop(app:&App)->anyhow::Result<Value>{
    let host=app.host_control.as_ref().ok_or_else(||anyhow::anyhow!("此工作台实例未接入受管宿主"))?;
    let workbench=host.parent().ok_or_else(||anyhow::anyhow!("受管宿主目录缺少父级"))?;
    let script=workbench.join("watchdog").join("workbench-chrome.ps1");
    anyhow::ensure!(script.is_file(),"受管 Chrome launcher 缺失：{}",script.display());
    let shell=if cfg!(windows){
        ["C:/Program Files/PowerShell/7/pwsh.exe","C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"]
            .iter().find(|path|std::path::Path::new(path).is_file()).map(|s|s.to_string())
            .unwrap_or_else(||"pwsh.exe".to_string())
    }else{"pwsh".to_string()};
    let command=managed_chrome_stop_command(&script,workbench);
    let output=std::process::Command::new(shell)
        .args(["-NoProfile","-NonInteractive","-Command",&command])
        .output()?;
    let stdout=String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr=String::from_utf8_lossy(&output.stderr).trim().to_string();
    anyhow::ensure!(output.status.success(),"受管 Chrome 停止命令失败：{}",if stderr.is_empty(){stdout.clone()}else{stderr});
    let receipt:Value=serde_json::from_str(&stdout)
        .map_err(|e|anyhow::anyhow!("受管 Chrome 停止回执不是 JSON：{e}; stdout={stdout}"))?;
    anyhow::ensure!(receipt["stopped"].as_bool()==Some(true)||receipt["already_absent"].as_bool()==Some(true),
        "受管 Chrome 停止未读回确认");
    Ok(receipt)
}

#[cfg(windows)]
fn powershell_local_path(path:&std::path::Path)->std::path::PathBuf{
    use std::path::{Component,Prefix};
    let mut components=path.components();
    let Some(Component::Prefix(prefix))=components.next() else{return path.to_path_buf()};
    match prefix.kind(){
        Prefix::VerbatimDisk(drive)=>{
            let mut out=std::path::PathBuf::from(format!("{}:",drive as char));
            out.push(components.as_path());
            out
        }
        Prefix::VerbatimUNC(server,share)=>{
            let mut out=std::path::PathBuf::from(r"\\");
            out.push(server);
            out.push(share);
            out.push(components.as_path());
            out
        }
        _=>path.to_path_buf(),
    }
}

#[cfg(not(windows))]
fn powershell_local_path(path:&std::path::Path)->std::path::PathBuf{path.to_path_buf()}

fn managed_chrome_stop_command(script:&std::path::Path,workbench:&std::path::Path)->String{
    // 受管宿主目录来自 canonicalize，带 \\?\ 前缀；PowerShell 用 & 调用 \\?\ 路径下的脚本
    // 会报 AuthorizationManager 加载失败。换装激活是同步 HTTP 写请求，整段受 20 秒写预算
    // 约束：传给 PowerShell 的脚本与运行时目录都换成普通本地路径，并把等待窗口关掉的
    // 上限压到 4 秒（实测受管 Chrome 不会优雅退出），把强杀与读回留在预算内。
    let script=powershell_local_path(script);
    let workbench=powershell_local_path(workbench);
    format!("& {} -Action Stop -StopTimeoutSeconds 4 -RuntimeRoot {} | ConvertTo-Json -Compress",
        ps_single_quote(&script.to_string_lossy()),ps_single_quote(&workbench.to_string_lossy()))
}

fn activation_refusal(message:&str,blockers:Value,prior_worker:Value,prior_jobs:Value,target:&Value)->(StatusCode,Value){
    (StatusCode::CONFLICT,json!({
        "accepted":false,"error":message,"blockers":blockers,
        "prior_worker":prior_worker,"prior_jobs":prior_jobs,"target":target,
    }))
}

fn request_activation_with_runner(app:&App,actor:&str,run_stop:impl FnOnce(&App)->anyhow::Result<Value>)->ApiResult<(StatusCode,Value)>{
    let target=read_activation_target(app)?.ok_or_else(||invalid(StatusCode::CONFLICT,"缺少部署侧运行时换装目标快照，不能证明磁盘新运行物"))?;
    let Some(host)=app.host_control.as_deref()else{
        return Err(invalid(StatusCode::CONFLICT,"此工作台实例未接入受管宿主"));
    };
    let watchdog=crate::workbench_host::watchdog_status(Some(host))?;
    if watchdog["available"]!=true||watchdog["enabled"]!=true||watchdog["state"]!="running"{
        return Ok((StatusCode::CONFLICT,json!({
            "accepted":false,"error":"受管 Chrome watchdog 不在 running，未激活","watchdog":watchdog,"target":target,
        })));
    }
    let now_dt=Utc::now();
    let at=now_dt.to_rfc3339();
    let expires=(now_dt+chrono::Duration::seconds(ACTIVATION_GATE_SECONDS)).to_rfc3339();
    // 写池每库只有 1 条连接，HTTP 写请求整段持有写角色。下面的即时事务必须先结束并
    // 把写连接还回池里，才能同步等待 run_stop（受管 Chrome 退出最多十几秒）：否则停止
    // 完成后回写 stop_receipt / failed 的 connection() 会排队等自己持有的那条连接，
    // 直到耗尽 HTTP 写预算（默认 20 秒），外层返回 500「本地写入超时」，激活永远停在 pending。
    let (request_id,prior_worker,prior_jobs)={
        let mut rc=connection(&app.db)?;
        let tx=rc.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
        let prior_worker=latest_chrome_worker(&tx)?.unwrap_or(Value::Null);
        let prior_jobs=activation_job_snapshot(&tx)?;
        if let Some(row)=activation_pending(&tx,&at)?{
            let public=activation_public(&tx,Some(&target))?;
            tx.commit().map_err(db)?;
            return Ok((StatusCode::ACCEPTED,json!({
                "accepted":true,"deduplicated":true,"request_id":row["request_id"],"activation":public,
                "prior_worker":prior_worker,"prior_jobs":prior_jobs,"target":target,
            })));
        }
        if prior_worker.is_object()
            && activation_target_match(&prior_worker,&target)
            && prior_worker["last_seen_at"].as_str().and_then(parse_rfc3339)
                .is_some_and(|seen|(now_dt-seen).num_seconds()<=ACTIVATION_WORKER_TELEMETRY_SECONDS){
            let public=activation_public(&tx,Some(&target))?;
            tx.commit().map_err(db)?;
            return Ok((StatusCode::OK,json!({
                "accepted":false,"already_on_target":true,"activation":public,
                "prior_worker":prior_worker,"prior_jobs":prior_jobs,"target":target,
            })));
        }
        let blockers=activation_blockers(&tx,now_dt)?;
        if activation_has_blockers(&blockers){
            tx.commit().map_err(db)?;
            return Ok(activation_refusal("存在在途或提交风险单，按 fail-closed 拒绝激活",blockers,prior_worker,prior_jobs,&target));
        }
        let request_id:String=tx.query_row("SELECT lower(hex(randomblob(16)))",[],|r|r.get(0)).map_err(db)?;
        tx.execute("INSERT OR REPLACE INTO browser_extension_activation(
            id,request_id,state,requested_at,expires_at,actor,prior_worker,prior_jobs,target,updated_at)
            VALUES(1,?1,'pending',?2,?3,?4,?5,?6,?7,?2)",
            params![request_id,at,expires,actor,prior_worker.to_string(),prior_jobs.to_string(),target.to_string()]).map_err(db)?;
        tx.commit().map_err(db)?;
        (request_id,prior_worker,prior_jobs)
    };

    match run_stop(app){
        Ok(receipt)=>{
            if let Ok(c)=connection(&app.db){
                let _=c.execute("UPDATE browser_extension_activation SET stop_receipt=?2,updated_at=?3
                    WHERE id=1 AND request_id=?1",params![request_id,receipt.to_string(),Utc::now().to_rfc3339()]);
            }
            let c=connection(&app.db)?;
            let public=activation_public(&c,Some(&target))?;
            Ok((StatusCode::ACCEPTED,json!({
                "accepted":true,"request_id":request_id,"activation":public,"stop_receipt":receipt,
                "prior_worker":prior_worker,"prior_jobs":prior_jobs,"target":target,
            })))
        },
        Err(error)=>{
            let message=format!("受管 Chrome 停止失败，未激活：{error:#}");
            if let Ok(c)=connection(&app.db){
                let _=c.execute("UPDATE browser_extension_activation SET state='failed',failure=?2,updated_at=?3
                    WHERE id=1 AND request_id=?1",params![request_id,message,Utc::now().to_rfc3339()]);
            }
            Ok((StatusCode::CONFLICT,json!({
                "accepted":false,"error":message,"failure":"managed_chrome_stop_failed",
                "request_id":request_id,"prior_worker":prior_worker,"prior_jobs":prior_jobs,"target":target,
            })))
        },
    }
}

pub(crate) async fn runtime_activation_status(State(app):State<Arc<App>>,h:HeaderMap)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    let target=read_activation_target(&app)?;
    let c=connection(&app.db)?;
    Ok(Json(json!({"readonly":true,"target":target.clone(),"status":activation_public(&c,target.as_ref())?})))
}

// 部署维护预检:与正式激活共用同一组 fail-closed blocker 与同一 canonical
// 过窗/孤儿结算,但绝不写 activation gate、绝不停受管 Chrome。auto-update /
// deploy-runtime 在暂停工作台前调用它;有 blocker 时推迟维护窗口。
pub(crate) async fn runtime_activation_preflight(State(app):State<Arc<App>>,h:HeaderMap)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    let now=Utc::now();
    let mut rc=connection(&app.db)?;
    let tx=rc.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
    let blockers=activation_blockers(&tx,now)?;
    let clear=!activation_has_blockers(&blockers);
    tx.commit().map_err(db)?;
    Ok(Json(json!({"preflight":true,"clear":clear,"now":now.to_rfc3339(),"blockers":blockers})))
}

pub(crate) async fn request_runtime_activation(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Response>{
    same_host(&app,&h)?;
    let actor=v["actor"].as_str().unwrap_or("canonical-cli").trim();
    let owned;
    let actor=if actor.is_empty(){"canonical-cli"}else{
        owned=actor.chars().take(64).collect::<String>();
        owned.as_str()
    };
    let (status,body)=request_activation_with_runner(&app,actor,run_managed_chrome_stop)?;
    Ok((status,Json(body)).into_response())
}

// telemetry 分流处理:只写运行时自报表,不碰业务对象;失败如实报错。
fn handle_telemetry(app:&App,v:&Value)->ApiResult<Json<Value>>{
    let build_id=v["runtime"]["build_id"].as_str().filter(|s|!s.is_empty()&&s.len()<=96)
        .ok_or_else(||invalid(StatusCode::BAD_REQUEST,"telemetry missing runtime.build_id"))?;
    let mut rc=connection(&app.db)?;
    let tx=rc.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
    let mut diagnostics=v.get("diagnostics").cloned().unwrap_or_else(||json!({}));
    if !diagnostics.is_object(){diagnostics=json!({"value":diagnostics});}
    if let Some(jobs)=v.get("jobs"){diagnostics["short_post_jobs"]=jobs.clone();}
    // 业务动作也会刷新 runtime.last_seen_at；孤儿判据必须知道这份 jobs
    // 快照本身是何时 attest 的,不能把后来的 claim/finish 心跳时间误当
    // 成 jobs 列表的观察时间。服务端在收件时刻盖章,不依赖客户端时钟。
    diagnostics["_recorded_at"]=json!(Utc::now().to_rfc3339());
    runtime_seen_diagnostics(&tx,&v["runtime"],Some(&diagnostics))?;
    tx.commit().map_err(db)?;
    Ok(Json(json!({"telemetry":"recorded","build_id":build_id})))
}

pub(crate) const WORKER_HEARTBEAT_FRESHNESS_SECONDS:i64=120;

fn worker_health_summary(rows:&[Value],now:&DateTime<Utc>)->Value{
    let chrome_latest=rows.iter().find(|v|v["engine"].as_str()==Some("chrome"));
    let latest=chrome_latest.or(rows.first());
    let selection_basis=if chrome_latest.is_some(){"latest_chrome_worker"}else{"latest_worker_any_engine"};
    let age=latest
        .and_then(|v|v["last_seen_at"].as_str())
        .and_then(|s|parse_rfc3339(s).map(|seen|(*now-seen).num_seconds()));
    let (state,reason)=match (latest,age){
        (None,_)=>("absent","no_worker_telemetry"),
        (Some(_),None)=>("stale","unparseable_last_seen_at"),
        (Some(_),Some(seconds)) if seconds>WORKER_HEARTBEAT_FRESHNESS_SECONDS=>
            ("stale","heartbeat_older_than_120_seconds"),
        (Some(_),Some(_))=>("healthy","heartbeat_within_120_seconds"),
    };
    json!({
        "state":state,
        "reason":reason,
        "heartbeat_fresh":state=="healthy",
        "freshness_threshold_seconds":WORKER_HEARTBEAT_FRESHNESS_SECONDS,
        "heartbeat_age_seconds":age,
        "latest_build_id":latest.and_then(|v|v["build_id"].as_str()),
        "latest_manifest_version":latest.and_then(|v|v["manifest_version"].as_str()),
        "latest_booted_at":latest.and_then(|v|v["booted_at"].as_str()),
        "last_seen_at":latest.and_then(|v|v["last_seen_at"].as_str()),
        "selection_basis":selection_basis,
    })
}

pub(crate) async fn health(State(app):State<Arc<App>>,h:HeaderMap)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    let c=connection(&app.db)?;
    let now_dt=chrono::Utc::now();
    let now=now_dt.to_rfc3339();
    let mut q=c.prepare("SELECT build_id,booted_at,manifest_version,extension_url,first_seen_at,last_seen_at,seen_count,diagnostics,instance_uuid,engine,profile_tag
        FROM browser_extension_runtime ORDER BY last_seen_at DESC LIMIT 12").map_err(db)?;
    let rows=q.query_map([],|r|Ok(json!({
        "build_id":r.get::<_,String>(0)?,
        "booted_at":r.get::<_,String>(1)?,
        "manifest_version":r.get::<_,String>(2)?,
        "extension_url":r.get::<_,String>(3)?,
        "first_seen_at":r.get::<_,String>(4)?,
        "last_seen_at":r.get::<_,String>(5)?,
        "seen_count":r.get::<_,i64>(6)?,
        "diagnostics":r.get::<_,Option<String>>(7)?.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
        "instance_uuid":r.get::<_,Option<String>>(8)?,
        "engine":r.get::<_,Option<String>>(9)?,
        "profile_tag":r.get::<_,Option<String>>(10)?,
    }))).map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    let latest_chrome:Option<Value>=c.query_row("SELECT build_id,booted_at,last_seen_at
        FROM browser_extension_runtime WHERE engine='chrome' ORDER BY last_seen_at DESC,rowid DESC LIMIT 1",[],|r|Ok(json!({
        "build_id":r.get::<_,String>(0)?,
        "booted_at":r.get::<_,String>(1)?,
        "last_seen_at":r.get::<_,String>(2)?,
        "engine":"chrome",
    }))).optional().map_err(db)?;
    let summary_rows=latest_chrome.map(|row|vec![row]).unwrap_or_else(||rows.clone());
    let worker=worker_health_summary(&summary_rows,&now_dt);
    let state=worker["state"].clone();
    Ok(Json(json!({"readonly":true,"now":now,"state":state,"worker":worker,"workers":rows})))
}

pub(crate) async fn list(State(app):State<Arc<App>>,h:HeaderMap,Query(q):Query<std::collections::HashMap<String,String>>)->ApiResult<Json<Value>>{
    host_or_paired(&app,&h)?; let c=connection(&app.db)?;
    let after=q.get("terminal_after").and_then(|s|s.parse::<i64>().ok());
    Ok(Json(summary(&c,after)?))
}
// 可放行的短帖：publish 单已由办理人领取，且能取出唯一一份已签收、已审定当前版本的稿图包。
fn grantable(c:&Connection)->ApiResult<Value>{
    // 在 SQL 层按 x 短帖包筛,不用先取前若干条再丢——50 篇全部合法时
    // 一篇也不能因为排序窗口被漏掉。
    let mut q=c.prepare("SELECT DISTINCT w.day,w.id,w.assignee,w.title FROM role_work w
        JOIN role_work_packages p ON p.day=w.day AND p.fact=w.fact AND p.channel='x' AND p.received_by=w.assignee
        WHERE w.kind='publish' AND w.state='claimed'
        ORDER BY w.day DESC,w.id DESC").map_err(db)?;
    let rows=q.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?))).map_err(db)?
        .collect::<Result<Vec<_>,_>>().map_err(db)?;
    let mut out=vec![];
    for (day,id,assignee,title) in rows{
        // 形状感知:v1 对 2–4 张拒绝不代表不可放行——多图稿与单图稿走同一
        // 业务入口;能否被某个客户端领取是能力门的事,不是可放行性的事。
        let probe=article_delivery::short_package_v2(c,&day,id,&assignee).ok()
            .or_else(||article_delivery::short_package(c,&day,id,&assignee).ok());
        if let Some(p)=probe{
            let existing:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_jobs WHERE day=?1 AND task=?2
                AND rev=?3 AND purpose='publish')",params![day,id,p["revision"].as_i64()],|r|r.get(0)).map_err(db)?;
            let gate:Option<Value>=c.query_row("SELECT target_at,state,authorized_at FROM short_schedule_authorizations
                WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4",
                params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")],
                |r|Ok(json!({"target_at":r.get::<_,String>(0)?,"state":r.get::<_,String>(1)?,
                    "authorized_at":r.get::<_,String>(2)?}))).optional().map_err(db)?;
            // 已放行未入队且目标时间已过：如实显示，绝不自动补发。
            let elapsed_unqueued=gate.as_ref().is_some_and(|g|g["state"]=="authorized"&&!existing
                && time(&g["target_at"].as_str().unwrap_or("")).map_or(false,|t|t<=chrono::Utc::now()));
            let image_count=if media_shape(&p)==MediaShape::OrderedV2{
                ordered_positions(&p).len()
            }else if p["media"]["id"].is_string(){1}else{0};
            out.push(json!({"day":day,"task":id,"actor":assignee,"title":title,"revision":p["revision"],
                "body":p["body"],"has_media":image_count>0,"image_count":image_count,"already_granted":existing,
                "schedule_authorization":gate,"target_elapsed_unqueued":elapsed_unqueued}));
        }
    }
    Ok(json!(out))
}
fn field<'a>(v:&'a Value,k:&str)->ApiResult<&'a str>{v[k].as_str().filter(|s|!s.is_empty()).ok_or_else(||no(k))}
fn time(s:&str)->ApiResult<DateTime<Utc>>{DateTime::parse_from_rfc3339(s).map(|v|v.with_timezone(&Utc)).map_err(|_|no("时间格式错误"))}
fn status_url(s:&str)->bool{s.strip_prefix("https://x.com/ymtuanlive/status/").is_some_and(|id|(15..=22).contains(&id.len())&&id.bytes().all(|b|b.is_ascii_digit()))}
fn active_role(c:&Connection,day:&str,task:i64,actor:&str)->ApiResult<bool>{
    Ok(c.query_row("SELECT EXISTS(SELECT 1 FROM role_work WHERE day=?1 AND id=?2 AND
        kind='publish' AND assignee=?3 AND state='claimed')",params![day,task,actor],|r|r.get(0)).map_err(db)?)
}
fn current_assignee(c:&Connection,day:&str,task:i64)->ApiResult<Option<String>>{
    c.query_row("SELECT assignee FROM role_work WHERE day=?1 AND id=?2 AND kind='publish' AND state='claimed'",
        params![day,task],|r|r.get(0)).optional().map_err(db)
}
pub(crate) async fn page(State(app):State<Arc<App>>,h:HeaderMap)->ApiResult<([(header::HeaderName,&'static str);2],Html<&'static str>)>{
    same_host(&app,&h)?;
    Ok(([(header::CACHE_CONTROL,"no-store"),(header::CONTENT_SECURITY_POLICY,
        "default-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'")],
        Html(include_str!("../browser-extension/workbench.html"))))
}
pub(crate) async fn page_script(State(app):State<Arc<App>>,h:HeaderMap)->ApiResult<([(header::HeaderName,&'static str);2],&'static str)>{
    same_host(&app,&h)?;
    Ok(([(header::CACHE_CONTROL,"no-store"),(header::CONTENT_TYPE,"application/javascript; charset=utf-8")],
        include_str!("../browser-extension/workbench.js")))
}
fn browser_params(mode:&str)->Value{
    json!({"origin":"https://x.com","start_url":"https://x.com/home","compose_path":"/compose/post",
        "account":ACCOUNT,"mode":mode})
}
fn valid_extension_version(value:&str)->bool{
    if value.len()>23{return false;}
    let mut nonzero=false;
    for (index,part) in value.split('.').enumerate(){
        if index>=4||part.is_empty()||(!part.eq("0")&&part.starts_with('0'))||!part.bytes().all(|b|b.is_ascii_digit()){
            return false;
        }
        let Ok(number)=part.parse::<u16>() else{return false};
        nonzero|=number!=0;
    }
    nonzero
}

// The same live caller may recover a lost claim response once, before binding a tab.
// Never mint a second lease or turn a recovery request into a fresh claim.
fn claim_ticket(v:&Value)->ApiResult<Option<String>>{
    let Some(raw)=v.get("claim_ticket") else{return Ok(None)};
    let key=raw.as_str().filter(|k|k.len()==32&&k.bytes().all(|b|b.is_ascii_hexdigit()))
        .ok_or_else(||no("领取凭据格式错误"))?;
    Ok(Some(format!("{:x}",sha2::Sha256::digest(key.as_bytes()))))
}

fn recover_claim(tx:&Connection,id:i64,engine:&str,ticket:&str,at:&str)->ApiResult<Option<String>>{
    let row:Option<(String,String)>=tx.query_row(
        "SELECT j.lease,j.claimed_at FROM browser_extension_jobs j
         WHERE j.id=?1 AND j.engine=?2 AND j.state='preparing' AND j.intent_at IS NULL
         AND j.lease IS NOT NULL AND j.receipt IS NULL AND julianday(j.deadline)>julianday(?3)
         AND julianday(j.claimed_at) BETWEEN julianday(?3,'-90 seconds') AND julianday(?3)
         AND EXISTS(SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=j.id
             AND e.kind='claim_ticket' AND e.claimed_at=j.claimed_at AND json_extract(e.body,'$.hash')=?4)
         AND NOT EXISTS(SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=j.id
             AND e.claimed_at=j.claimed_at AND e.kind IN ('tab','claim_recovered'))",
        params![id,engine,at,ticket],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(db)?;
    let Some((lease,claimed))=row else{return Ok(None)};
    tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body)
        VALUES(?1,'claim_recovered',?2,?3,'{}')",params![id,claimed,at]).map_err(db)?;
    Ok(Some(lease))
}

// A mutation id is only a navigation hint. The normal public-read and settlement
// checks still bind the author, post, intent window, body and media.
fn daily_link(receipt:&Value)->Option<String>{
    if let Some(url)=receipt["permalink"].as_str().filter(|s|status_url(s)){return Some(url.to_owned())}
    let mut ids=receipt["mutation_evidence"]["mutations"].as_array()?.iter()
        .filter(|m|m["response_status"]==200)
        .filter_map(|m|m["derived"]["tweet_rest_id"].as_str());
    let id=ids.next()?;
    if !(15..=20).contains(&id.len())||id.starts_with('0')||!id.bytes().all(|x|x.is_ascii_digit())||ids.any(|other|other!=id){return None}
    Some(format!("https://x.com/ymtuanlive/status/{id}"))
}

fn job_tab(c:&Connection,id:i64,claimed:&str)->ApiResult<Option<(i64,String)>>{
    c.query_row("SELECT json_extract(body,'$.tab_id'),json_extract(body,'$.version')
        FROM browser_extension_preparation_events WHERE job=?1 AND kind='tab' AND claimed_at=?2 ORDER BY id DESC LIMIT 1",
        params![id,claimed],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(db)
}
fn resume_target(c:&Connection,id:i64)->ApiResult<Value>{
    let target:Option<String>=c.query_row("SELECT body FROM browser_extension_preparation_events WHERE job=?1 AND kind='resume'
        ORDER BY id DESC LIMIT 1",[id],|r|r.get(0)).optional().map_err(db)?;
    Ok(target.and_then(|raw|serde_json::from_str::<Value>(&raw).ok()).unwrap_or_default()["reuse_tab"].clone())
}
// 同版同用途只允许一张单。已有行的归宿分三类:
// 1. 在途或已有提交意图——不允许重排,有意图只能对账;
// 2. 过窗未提交的终态——这是人工改期后的同单重排:更新同一行到点/截止/
//    包,回到 queued,原过窗回执原样保留在 receipt,谁都不能把它当新单;
//    access_stop 无意图单同路:领取即中和的单从未投出(授权当时已退回),
//    其回执引用的停点已消或不存在(孤儿引用)时按同一原则重排——这是
//    恢复已死单的唯一出口,否则每次假停点都会把被扣单永久变尸;
// 3. 其他终态(confirmed/access_stop/prepared)——不重复办理。
// 任何未实际安排的分支都必须报错,绝不能在消费授权后静默吞掉。
// 原业务页的原子放行与 /browser-extension 的 grant 走同一个入队核心。
pub(crate) fn enqueue_publish(tx:&Connection,day:&str,task:i64,actor:&str,p:&Value,engine:&str,
    purpose:&str,due:DateTime<Utc>,until:DateTime<Utc>,at:&str)->ApiResult<Value>{
    let snap=browser_routing::browser_snapshot(tx,"x-short").map_err(|e|no(&e.to_string()))?;
    if snap["engine"]!=engine{return Err(no("派单时浏览器配置已变化；请重新确认本版放行"));}
    let instance_id=snap["instance_id"].as_str().unwrap_or_default().to_owned();
    let profile_id=snap["profile_id"].as_str().unwrap_or_default().to_owned();
    let config_version=snap["config_version"].as_i64().unwrap_or_default();
    let existing:Option<(i64,String,Option<String>)>=tx.query_row("SELECT id,state,intent_at FROM browser_extension_jobs
        WHERE day=?1 AND task=?2 AND rev=?3 AND purpose=?4",
        params![day,task,p["revision"].as_i64(),purpose],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(db)?;
    match existing{
        None=>{
            tx.execute("INSERT INTO browser_extension_jobs(day,task,actor,rev,purpose,engine,instance_id,profile_id,config_version,package,state,granted_at,deadline,due_at)
              VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'queued',?11,?12,?13)",
              params![day,task,actor,p["revision"].as_i64(),purpose,engine,instance_id,profile_id,config_version,p.to_string(),at,until.to_rfc3339(),due.to_rfc3339()]).map_err(db)?;
            Ok(json!({"job_id":tx.last_insert_rowid(),"rescheduled":false}))
        },
        Some((id,state,intent)) if state=="not_submitted" =>{
            let written_off=tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events
                WHERE job=?1 AND kind='writeoff')",[id],|r|r.get::<_,bool>(0)).map_err(db)?;
            // 同发布目的此前尝试已有 intent 时,当前无意图结果不能把风险抹掉:
            // 重排台账保留每次尝试的前态与回执,逐条按同一可证标准核验。
            let prior_unproven=tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_regrants
                WHERE job=?1 AND (prior_state='unknown' OR json_extract(prior_receipt,'$.intent_at') IS NOT NULL)
                AND COALESCE(json_extract(prior_receipt,'$.non_submission_proven'),0)<>1)",[id],|r|r.get::<_,bool>(0)).map_err(db)?;
            if written_off{
                // 人工销账保留原提交意图作为防重证据,站长已核实平台未发出。
                regrant_reschedule(tx,id,actor,p,engine,due,until,at)
            }else if prior_unproven{
                Err(no("同一发布目的的前次尝试已有提交意图，未销账前不能重排"))
            }else if intent.is_none(){
                let proven=tx.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=?1",
                    [id],|r|r.get::<_,Option<String>>(0)).map_err(db)?
                    .and_then(|s|serde_json::from_str::<Value>(&s).ok())
                    .is_some_and(|receipt|non_submission_proven(&receipt));
                if !proven{
                    return Err(no("未提交证据不足，不能自动重排；请先人工核验平台侧是否已发出再销账"));
                }
                regrant_reschedule(tx,id,actor,p,engine,due,until,at)
            }else{
                Err(no("本单已有提交意图,只能对账,不能重排"))
            }
        },
        Some((id,state,intent)) if state=="access_stop" && intent.is_none() =>{
            // access_stop 无意图单的重排出口:领取即中和的单从未投出,
            // 消费掉的授权当时已退回 authorized,稿件合法该发。
            // 判据从严——回执引用的停点已销或基表行已不存在(孤儿引用,
            // 例如测试 fixture 污染清理后),且当前车道无存活停点;
            // 引用停点仍存活或有提交意图的单维持原拒因,只能对账。
            let receipt:Option<String>=tx.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=?1",
                [id],|r|r.get(0)).map_err(db)?;
            let hold_id=receipt.as_deref()
                .and_then(|s|serde_json::from_str::<Value>(s).ok())
                .and_then(|r|r["hold"]["id"].as_i64());
            let referenced_alive:bool=match hold_id{
                Some(n)=>tx.query_row("SELECT EXISTS(SELECT 1 FROM firefox_account_stops WHERE number=?1 AND cleared_at IS NULL)",
                    [n],|r|r.get::<_,bool>(0)).map_err(db)?,
                None=>false,
            };
            if referenced_alive || browser_work::held_for(tx,ACCOUNT,"x-short")?.is_some(){
                return Err(no("本单已有停点或预填终态,请按原回执办理"));
            }
            regrant_reschedule(tx,id,actor,p,engine,due,until,at)
        },
        Some((_,state,intent))=>{
            Err(no(if intent.is_some(){"本单已有提交意图,只能对账,不能重排"}
                else if state=="confirmed"{"本版已有原帖回执,不能重复办理"}
                else if matches!(state.as_str(),"queued"|"preparing"){"本单正在办理中,不能重复入队"}
                else{"本单已有停点或预填终态,请按原回执办理"}))
        },
    }
}
// 同单重排先把旧窗口、旧状态和旧回执原样存入重排台账,
// 再清当前尝试的 receipt 与准备状态——否则 settle_expired 只认
// receipt IS NULL,重排后的单浏览器没开时永远不会过窗结算。
fn regrant_reschedule(tx:&Connection,id:i64,actor:&str,p:&Value,engine:&str,
    due:DateTime<Utc>,until:DateTime<Utc>,at:&str)->ApiResult<Value>{
    let snap=browser_routing::browser_snapshot(tx,"x-short").map_err(|e|no(&e.to_string()))?;
    if snap["engine"]!=engine{return Err(no("重排时浏览器配置已变化；请按新配置重新放行"));}
    let prior=tx.query_row("SELECT deadline,state,receipt FROM browser_extension_jobs WHERE id=?1",
        [id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?))).map_err(db)?;
    tx.execute("INSERT INTO browser_extension_regrants(job,actor,granted_at,prior_deadline,deadline,prior_state,prior_receipt)
        VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![id,actor,at,prior.0,until.to_rfc3339(),prior.1,prior.2]).map_err(db)?;
    tx.execute("UPDATE browser_extension_jobs SET state='queued',granted_at=?2,deadline=?3,due_at=?4,
        package=?5,engine=?6,instance_id=?7,profile_id=?8,config_version=?9,actor=?10,
        claimed_at=NULL,lease=NULL,receipt=NULL,intent_at=NULL WHERE id=?1",
        params![id,at,until.to_rfc3339(),due.to_rfc3339(),p.to_string(),engine,
            snap["instance_id"].as_str().unwrap_or_default(),snap["profile_id"].as_str().unwrap_or_default(),
            snap["config_version"].as_i64().unwrap_or_default(),actor]).map_err(db)?;
    tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'reschedule','',?2,?3)",
        params![id,at,json!({"actor":actor,"due_at":due.to_rfc3339(),"deadline":until.to_rfc3339()}).to_string()]).map_err(db)?;
    Ok(json!({"job_id":id,"rescheduled":true}))
}
// 过窗结算:窗口已过且从未产生提交意图的单,稿件不可能已投出——单落到
// not_submitted 终态,消费掉的放行授权退回 authorized。有 intent 的单
// 不在这里碰,只能走对账。这是服务端业务时钟的结算,不依赖浏览器开着、
// 不依赖有人打开扩展页;claim 领取与启动兜底共用同一结算。
//
// preparing 另有更早的孤儿判据:扩展 claim 前先把单放进本 SW 的 jobs
// 遥测;足够新的 Chrome telemetry 快照群明确 attest 了各自 short_post_jobs,
// 汇总后却没有该 job,说明持有 lease 的上一代 SW 已经灭失(或至少不再持有
// 执行续体)。任一 fresh worker 的正证词都优先于其他空快照。
// 这种单永远等不到 finish;在尚未产生 intent 的前提下终结它是 canonical
// 对账,不会双发——迟到的 intent 会因 state 不再是 preparing 被服务端拒绝。
const PREPARING_ORPHAN_MIN_CLAIM_AGE_SECONDS:i64=90;

fn fresh_chrome_short_job_attestation(tx:&Connection,at:&str)->ApiResult<Option<(DateTime<Utc>,Vec<i64>)>>{
    let Ok(now)=DateTime::parse_from_rfc3339(at).map(|t|t.with_timezone(&Utc))else{return Ok(None)};
    let mut q=tx.prepare("SELECT diagnostics FROM browser_extension_runtime
        WHERE engine='chrome' ORDER BY last_seen_at DESC,rowid DESC LIMIT 50").map_err(db)?;
    let rows=q.query_map([],|r|r.get::<_,Option<String>>(0)).map_err(db)?
        .collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    let mut latest:Option<DateTime<Utc>>=None;
    let mut ids=Vec::new();
    let mut attestations=0usize;
    // 汇总所有 fresh Chrome workers 的 jobs 快照,而不是只看 last_seen 最新
    // 的一行:旁边一个空闲实例绝不能用「我没在办」覆盖真实执行 worker 的
    // 「这个 job 在我内存里」。没有 short_post_jobs 形状或没有快照时刻的行
    // 不构成证词,只能保守放弃孤儿结算。
    for raw in rows.into_iter().flatten(){
        let Ok(diagnostics)=serde_json::from_str::<Value>(&raw)else{continue};
        let Some(recorded)=diagnostics.get("_recorded_at").and_then(Value::as_str)
            .and_then(|s|DateTime::parse_from_rfc3339(s).ok()).map(|t|t.with_timezone(&Utc))else{continue};
        if (now-recorded).num_seconds()>WORKER_HEARTBEAT_FRESHNESS_SECONDS{continue}
        let Some(jobs)=diagnostics.get("short_post_jobs").and_then(Value::as_array)else{continue};
        attestations+=1;
        if latest.is_none_or(|seen|recorded>seen){latest=Some(recorded)}
        ids.extend(jobs.iter().filter_map(|job|job["id"].as_i64()));
    }
    if attestations==0{return Ok(None)}
    Ok(Some((latest.unwrap_or(now),ids)))
}

fn orphaned_preparing_rows(c:&Connection,at:&str)->ApiResult<Vec<(i64,String,String,String,DateTime<Utc>,usize)>>{
    let mut orphaned=Vec::new();
    let Some((worker_seen_at,active_ids))=fresh_chrome_short_job_attestation(c,at)? else{return Ok(orphaned)};
    let now=DateTime::parse_from_rfc3339(at).map(|t|t.with_timezone(&Utc)).map_err(anyhow::Error::from)?;
    let mut q=c.prepare("SELECT id,package,day,claimed_at FROM browser_extension_jobs
        WHERE purpose='publish' AND state='preparing' AND intent_at IS NULL AND receipt IS NULL
        AND claimed_at IS NOT NULL AND julianday(deadline)>julianday(?1)").map_err(db)?;
    let rows=q.query_map([at],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)))
        .map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
    for (id,package,day,claimed) in rows{
        let Ok(claimed_at)=DateTime::parse_from_rfc3339(&claimed).map(|t|t.with_timezone(&Utc))else{continue};
        let old_enough=(now-claimed_at).num_seconds()>=PREPARING_ORPHAN_MIN_CLAIM_AGE_SECONDS;
        if old_enough&&worker_seen_at>=claimed_at&&!active_ids.contains(&id){
            orphaned.push((id,package,day,claimed,worker_seen_at,active_ids.len()));
        }
    }
    Ok(orphaned)
}

pub(crate) fn settle_expired(tx:&Connection,at:&str)->ApiResult<()>{
    let mut sweep=tx.prepare("SELECT id,package,day FROM browser_extension_jobs
        WHERE intent_at IS NULL AND receipt IS NULL AND purpose='publish'
        AND state IN ('queued','preparing') AND julianday(deadline)<=julianday(?1)").map_err(db)?;
    let expired=sweep.query_map([at],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).map_err(db)?
        .collect::<Result<Vec<_>,_>>().map_err(db)?;
    let mut release=expired;
    let orphaned=orphaned_preparing_rows(tx,at)?;
    for (id,package,day,claimed,worker_seen_at,active_count) in &orphaned{
        let receipt=json!({"reason":"orphaned_preparing_worker_absent",
            "orphan_detection":"fresh_chrome_telemetry_short_post_jobs_omits_job",
            "settled_at":at,
            "worker_seen_at":worker_seen_at.to_rfc3339(),
            "telemetry_active_job_count":active_count,
            "min_claim_age_seconds":PREPARING_ORPHAN_MIN_CLAIM_AGE_SECONDS}).to_string();
        let settled=tx.execute("UPDATE browser_extension_jobs SET state='not_submitted',receipt=?2
            WHERE id=?1 AND state='preparing' AND intent_at IS NULL AND receipt IS NULL",
            params![id,receipt]).map_err(db)?;
        if settled==1{
            tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body)
                VALUES(?1,'orphan_settled',?2,?3,?4)",
                params![id,claimed,at,json!({"reason":"orphaned_preparing_worker_absent","worker_seen_at":worker_seen_at.to_rfc3339()}).to_string()]).map_err(db)?;
            release.push((*id,package.clone(),day.clone()));
        }
    }
    for (_,package,day) in &release{
        if let Ok(p)=serde_json::from_str::<Value>(package){
            tx.execute("UPDATE short_schedule_authorizations SET state='authorized'
                WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
                params![day,p["fact"].as_str().unwrap_or(""),
                    p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")]).map_err(db)?;
        }
    }
    tx.execute("UPDATE browser_extension_jobs SET state='not_submitted',receipt='{\"reason\":\"expired_before_claim\"}'
        WHERE state='queued' AND claimed_at IS NULL AND lease IS NULL AND intent_at IS NULL
        AND receipt IS NULL AND julianday(deadline)<=julianday(?1)",[at]).map_err(db)?;
    // 领取后过窗仍未产生提交意图的单同样终结:授权已在上方退回,
    // 单本身也必须落到终态,否则永远停在 preparing 且没有回执。
    tx.execute("UPDATE browser_extension_jobs SET state='not_submitted',receipt='{\"reason\":\"expired_after_claim\"}'
        WHERE state='preparing' AND intent_at IS NULL
        AND receipt IS NULL AND julianday(deadline)<=julianday(?1)",[at]).map_err(db)?;
    Ok(())
}
// operations-clock 周期结算入口:每秒一次,独立事务。返回本次终结的单数,
// 供日志观察;没有过窗单时是一个廉价的空查询。
pub(crate) fn tick(app:&App)->anyhow::Result<usize>{
    // 无活不写（item 273 v2 C 格）：先只读判有没有到期单，零活直接返回，
    // 不进写事务。时钟每秒一轮，健康期 99% 的轮次都落空，跳过即消灭
    // 每秒一次的空 BEGIN IMMEDIATE。有一秒内新到期的单由事务内复查兜住，
    // 最坏晚一秒结算，与 tick 节拍同精度。
    let at=Utc::now().to_rfc3339();
    let (before,expired_stops)={
        let c=crate::connection_read(&app.db)?;
        let expired:usize=c.query_row("SELECT COUNT(*) FROM browser_extension_jobs
            WHERE intent_at IS NULL AND receipt IS NULL AND state IN ('queued','preparing')
            AND julianday(deadline)<=julianday(?1)",[&at],|r|r.get(0))?;
        let orphaned=orphaned_preparing_rows(&c,&at)?.len();
        let before=expired+orphaned;
        let expired_stops:usize=c.query_row("SELECT COUNT(*) FROM firefox_account_stops
            WHERE cleared_at IS NULL AND reason='rate_limit' AND not_before IS NOT NULL
            AND julianday(not_before)<=julianday(?1)",[&at],|r|r.get(0))?;
        let unknown_reconcile=crate::x_read_scan::unknown_reconcile_needed(&c,&at).unwrap_or(false);
        let closeout_backlog=crate::publish_closeout::confirmed_short_backlog_needed(&c).unwrap_or(false);
        (before+usize::from(unknown_reconcile)+usize::from(closeout_backlog),expired_stops)
    };
    if before==0&&expired_stops==0{return Ok(0);}
    let mut c=connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate)?;
    browser_work::release_short_rate_limit_stops(&tx,chrono::DateTime::parse_from_rfc3339(&at).unwrap().with_timezone(&Utc))?;
    settle_expired(&tx,&at)?;
    crate::x_read_scan::reconcile_unknown_publish_jobs(&tx,&at)?;
    crate::publish_closeout::close_confirmed_short_backlog(&tx,&at,200)?;
    tx.commit()?;
    Ok(before)
}
pub(crate) async fn apply(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    // 动作分两层:扩展只能执行——领取、交回回执、与回执直接相关的绑定和
    // 只读对账;放行(grant)、授权、维护一律只在工作台页面办理。配对令牌
    // 只在执行层身份不够时补缺,绝不为工作台层动作放行。
    const EXTENSION_ACTIONS:[&str;8]=["next","claim","reconcile","bind_tab","begin_rebind","intent","finish","telemetry"];
    let action_field=v["action"].as_str().unwrap_or("");
    if EXTENSION_ACTIONS.contains(&action_field){
        host_or_paired(&app,&h)?;
    }else{
        same_host(&app,&h)?;
    }
    // 运行时遥测按路由单独放行（CTO 裁定）:
    // telemetry 是纯诊断动作,在业务守卫之前分流——不建不改业务对象,
    // 只 upsert 自报的 build_id/booted_at,供换装验证与故障诊断。
    if action_field=="telemetry"{
        host_or_paired(&app,&h)?;
        return handle_telemetry(&app,&v);
    }
    if !crate::daily_database(&app.db){return Err(invalid(StatusCode::FORBIDDEN,"正式短帖只能从原日常工作台办理"));}
    let grant=if action_field=="grant" {
        let purpose=field(&v,"purpose")?;
        if purpose!="publish"&&purpose!="prepare_only"{return Err(no("业务稿用途须为发布或预填"))}
        let (day,task)=(field(&v,"day")?,v["task"].as_i64().ok_or_else(||no("缺任务"))?);
        crate::valid_day(day)?;
        let reader=crate::connection_read(&app.db)?;
        let actor=current_assignee(&reader,day,task)?.ok_or_else(||no("原发布单尚无已领取的办理人"))?;
        let package=frozen_short_package(&reader,day,task,&actor)?;
        Some((purpose,day,task,actor,package))
    }else{None};
    // 运行时遥测与业务动作必须共用同一条写连接。写池容量为 1；此前
    // 先借 rc 写 runtime_seen，再借 c 开事务，会让同一请求等待自己的
    // 连接归还，30 秒后才回退直连，继而拖死所有写请求和任务时钟。
    // runtime_seen 仍只在 host_or_paired 通过后执行，但并入本次事务，
    // 保留原子性并消除重复 checkout。
    let mut c=connection(&app.db)?; let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
    runtime_seen(&tx,&v["runtime"])?;
    let action=field(&v,"action")?; let now=Utc::now(); let at=now.to_rfc3339();
    if matches!(action,"claim"|"reconcile"){ crate::browser_routing::require_selected(&tx,"x-short",&v["browser"]).map_err(|e|no(&e.to_string()))?; }
    let response=if action=="pair"{
        // 配对只发给本机同源页面,绝不接受令牌自举——令牌只为既有调用放行,
        // 不能用来获取或轮换令牌本身。每次配对轮换令牌并留审计记录。
        same_host(&app,&h).map_err(|_|invalid(StatusCode::FORBIDDEN,"配对只能在本机工作台页面办理"))?;
        let agent=v["agent"].as_str().unwrap_or("unknown");
        let agent=&agent[..agent.len().min(64)];
        let token:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?;
        tx.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,?1,?2)
            ON CONFLICT(id) DO UPDATE SET token=excluded.token,paired_at=excluded.paired_at",
            params![token,at]).map_err(db)?;
        tx.execute("INSERT INTO browser_extension_pairing_events(at,agent,note) VALUES(?1,?2,'paired')",
            params![at,agent]).map_err(db)?;
        json!({"paired":true,"token":token})
    }else if action=="maintenance_status"{
        let active:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_jobs WHERE
            (state='preparing' AND julianday(deadline)>julianday('now'))
            OR (state='unknown' AND receipt IS NULL AND julianday(intent_at)>julianday('now','-2 minutes')))",
            [],|r|r.get(0)).map_err(db)?;
        let activation=activation_pending(&tx,&at)?.is_some();
        json!({"may_reload":!active&&!activation,"activation_pending":activation})
    }else if action=="readonly_package"{
        // 已入队原版的只读稿件内容入口:标题、正文、有序媒体、revision,
        // 全部来自入队时冻结的包——老稿已排、新稿改版后,读到的仍是排队
        // 的那一版,不是当前稿。没有任何操作或 lease。
        let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
        let row=tx.query_row("SELECT day,task,rev,package FROM browser_extension_jobs WHERE id=?1",
            [id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,String>(3)?))).optional().map_err(db)?
            .ok_or_else(||no("没有这张办理单"))?;
        let (day,task,rev,package)=row;
        let p:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
        let title:String=tx.query_row("SELECT title FROM role_work WHERE day=?1 AND id=?2",
            params![day,task],|r|r.get(0)).unwrap_or_default();
        json!({"readonly":true,"id":id,"day":day,"task":task,"rev":rev,
            "title":title,"fact":p["fact"],"revision":p["revision"],"body":p["body"],
            "media":p["media"],"images":p["images"].clone(),"schema":p["schema"].clone(),
            "fingerprint":p["fingerprint"]})
    }else if action=="next"{
        // 服务端是唯一业务时钟:扩展心跳来问「现在给我哪一张」,由这里按
        // 到点/截止挑单,扩展本机不下载队列表、不排序、不挑稿、不挑重试。
        // 一次只给一张,其余单等下一次心跳。没有可办的就如实返回 null。
        // 短帖投递开关暂停时不派发任何单:排队单原样保留,既不投递也不销毁;
        // 暂停期间过窗的由业务时钟照常结算,重新开启不会补发过窗稿。
        if activation_pending(&tx,&at)?.is_some(){
            json!({"job":null,"activation_pending":true})
        }else if crate::task_admin::dispatch_enabled(&tx,"x")?{
            // 能力门:有序多图(v2)单只派给声明了 ordered_media 能力的扩展;
            // 它排第一也不能阻塞旧客户端领后面的纯文/单图单,所以按顺序
            // 逐张看形状,跳过当前客户端办不了的——跳过不是终态,单保持
            // queued 等能力足够的扩展或人工办理。
            let capable=v["ordered_media"].as_bool()==Some(true);
            let article_first=crate::article_transport::article_precedes_short(&tx,now)?;
            let mut q=tx.prepare("SELECT id,package FROM browser_extension_jobs
                WHERE state='queued' AND intent_at IS NULL AND claimed_at IS NULL AND lease IS NULL AND receipt IS NULL
                AND (due_at IS NULL OR julianday(due_at)<=julianday(?1)) AND julianday(deadline)>julianday(?1)
                AND (?2=0 OR purpose<>'publish')
                ORDER BY COALESCE(due_at,granted_at),id").map_err(db)?;
            let rows=q.query_map(params![at,article_first],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?)))
                .map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
            let picked=rows.iter().find(|(_,package)|{
                let p:Value=serde_json::from_str(package).unwrap_or_default();
                capable||media_shape(&p)!=MediaShape::OrderedV2
            });
            match picked{
                Some((id,_))=>json!({"job":{"id":id}}),
                None if article_first=>json!({"job":null,"wait_reason":"article_dispatch_precedes"}),
                None=>json!({"job":null}),
            }
        }else{
            json!({"job":null,"channel_enabled":false})
        }
    }else if let Some((purpose,day,task,actor,p))=grant{
        if current_assignee(&tx,day,task)?.as_ref()!=Some(&actor){return Err(no("原发布单办理人已变化"))}
        if browser_work::held_for(&tx,ACCOUNT,"x-short")?.is_some(){return Err(no("短帖有访问停点"))}
        article_delivery::check_short_assignment(&tx,day,task,&actor,&p)?;
        let key=(day.to_owned(),field(&p,"fact")?.to_owned(),"x".to_owned());
        let revision=p["revision"].as_i64().ok_or_else(||no("缺短帖稿版"))?;
        if p["fingerprint"]!=crate::review::approved_fingerprint(&tx,&key,revision)?{
            return Err(no("稿图包与已审定版本不一致，未放行"));
        }
        // 进队时刻与执行窗分离：可提前多天登记,到点才领单执行。发布单的到点
        // 时刻只能来自本版放行授权的目标时间,不取办理人输入,也绝不默认 now——
        // 否则一张目标时间已过的放行(如旧 19:00 单)会被登记后立即投递。
        // 未来目标没有队列侧上限:排期本身经人工授权,原放行就是有效边界。
        let due=if purpose=="publish"{
            let target:String=tx.query_row("SELECT target_at FROM short_schedule_authorizations
                WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='authorized' AND platform_evidence IS NULL",
                params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")],
                |r|r.get(0)).optional().map_err(db)?
                .ok_or_else(||no("本版没有有效放行;请先在工作台对本版授权排期"))?;
            let target_at=time(&target)?;
            if target_at<=now{
                return Err(no("本版放行的目标时间已过;请人工重新授权新的目标时间,不会自动补发"))
            }
            target_at
        }else{
            v["due_at"].as_str().and_then(|s|(!s.is_empty()).then(||time(s))).transpose()?.unwrap_or(now)
        };
        // 执行窗从到点开始计,默认 1 小时、上限 2 小时;这是领单后必须完成
        // 提交意图的短窗口,与可提前登记多久无关。
        let until=if let Some(raw)=v["deadline"].as_str().filter(|s|!s.is_empty()){
            time(raw)?
        }else{due+chrono::Duration::hours(1)};
        if until<=due || until>due+chrono::Duration::hours(2){return Err(no("执行窗须在到点后两小时内"))}
        if until<=now{return Err(no("本次执行窗已经过期"))}
        if v["confirmed"]!=true{return Err(no("本次办理需明确确认"))}
        if purpose=="publish"{
            let key=(day.to_owned(),p["fact"].as_str().unwrap_or("").to_owned(),"x".to_owned());
            let rev=p["revision"].as_i64().ok_or_else(||no("冻结包缺审定稿版"))?;
            if crate::manual_x::short_publish_conflicts(&tx,&key,rev)? {
                return Err(no("本稿已在其他通道排期或有原帖；不能重复办理"));
            }
            // Publishing consumes the schedule authorization for this exact approved
            // revision, mirroring the retired local lane: one authorization, one dispatch.
            let consumed=tx.execute("UPDATE short_schedule_authorizations SET state='extension_dispatch'
                WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='authorized' AND platform_evidence IS NULL",
                params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")]).map_err(db)?;
            if consumed!=1{return Err(no("本版没有有效放行；请先在工作台对本版授权排期"))}
        }
        let snap=browser_routing::browser_snapshot(&tx,"x-short").map_err(|e|no(&e.to_string()))?;
        let engine=snap["engine"].as_str().unwrap_or_default().to_owned();
        if engine!="chrome" && engine!="edge"{return Err(no("当前扩展仅接 Chrome / Edge；没有切换浏览器"))}
        enqueue_publish(&tx,day,task,&actor,&p,&engine,purpose,due,until,&at)?;
        summary(&tx,None)?
    }else if action=="claim"{
        let engine=field(&v,"engine")?;
        if v["protocol"]!=ACCOUNT_PROTOCOL{return Err(no("请先重新加载支持同标签账号核验的扩展"));}
        // 投递开关暂停时不发放任何单——不论自动还是人工点办。排队单原样
        // 保留,暂停结束后仍在窗内的可正常办理,过窗的由业务时钟结算,
        // 不会补发。
        if !crate::task_admin::dispatch_enabled(&tx,"x")?{return Err(no("短帖投递开关已暂停，未领取"))}
        // 窗口已过且从未产生提交意图的单:稿件不可能已投出,把消费掉的放行
        // 授权退回 authorized,否则这篇稿的授权会永远卡在 extension_dispatch
        // 而无法重新入队。授权退回只发生在确认没有任何提交意图的前提上;
        // 一旦有 intent 就只能走对账,绝不释放授权。
        settle_expired(&tx,&at)?;
        if activation_pending(&tx,&at)?.is_some(){return Err(no("扩展运行时装载中，暂停领取新单"))}
        let id=v["id"].as_i64().ok_or_else(||no("请从工作台明确选择一张单"))?;
        let article_first=crate::article_transport::article_precedes_short(&tx,now)?;
        let ticket=claim_ticket(&v)?;
        let recovering=v["recover_only"]==true;
        let prior=if recovering{
            recover_claim(&tx,id,engine,ticket.as_deref().ok_or_else(||no("缺本次领取凭据"))?,&at)?
        }else{None};
        if recovering&&prior.is_none(){return Err(no("无可恢复的本次领取"))}
        let row=tx.query_row("SELECT id,package,purpose,day,task,actor,deadline,instance_id,profile_id,config_version FROM browser_extension_jobs
            WHERE ((?5=0 AND state='queued' AND claimed_at IS NULL AND lease IS NULL)
              OR (?5=1 AND state='preparing')) AND engine=?1 AND id=?2 AND intent_at IS NULL
            AND receipt IS NULL AND julianday(deadline)>julianday(?3)
            AND (due_at IS NULL OR julianday(due_at)<=julianday(?3))
            AND (?4=0 OR purpose<>'publish')",params![engine,id,at,article_first,recovering],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,
                r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,i64>(4)?,r.get::<_,String>(5)?,r.get::<_,String>(6)?,
                r.get::<_,String>(7)?,r.get::<_,String>(8)?,r.get::<_,i64>(9)?))).optional().map_err(db)?;
        if let Some((id,package,purpose,day,task,actor,deadline,job_instance,job_profile,job_version))=row{
            let p:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
            let hold=browser_work::held_for(&tx,ACCOUNT,"x-short")?;
            // 能力门在 claim 再守一次:即使 next 已经挑过,人工点办或
            // 并发窗口也可能让能力不足的旧客户端直接撞上有序多图单。
            // 有序多图在领取前被能力拦下时单原样保持 queued——它不是
            // 「不能办理」的终态,只是这个客户端办不了。
            let shape_blocked=media_shape(&p)==MediaShape::OrderedV2&&v["ordered_media"].as_bool()!=Some(true);
            let current=browser_routing::browser_snapshot(&tx,"x-short")?;
            let blocked=hold.is_some() || !active_role(&tx,&day,task,&actor)?
                || current["engine"]!=engine
                || current["instance_id"]!=job_instance
                || current["profile_id"]!=job_profile
                || current["config_version"]!=job_version
                || current_short_fingerprint(&tx,&day,task,&actor).as_ref()!=Some(&p["fingerprint"]);
            let (deferred_hold,_expired_rate_hold)=rate_limit_hold_phase(&hold,now);
            if deferred_hold&&!recovering{return Ok(Json(json!({"job":null})))}
            let claim_blocked=blocked&&!deferred_hold;
            if recovering && (shape_blocked||claim_blocked){return Err(no("领取恢复条件已变化"))}
            if !shape_blocked&&claim_blocked{
                let state=if hold.is_some(){"access_stop"}else{"not_submitted"};
                let package_revision=p["revision"].as_i64();
                let latest_revision:Option<i64>=if purpose=="publish"{
                    tx.query_row("SELECT MAX(rev) FROM draft_versions WHERE day=?1 AND fact=?2 AND channel='x'",
                        params![day,p["fact"].as_str().unwrap_or("")],|r|r.get(0)).map_err(db)?
                }else{None};
                let superseded_by_draft=package_revision.and_then(|rev|latest_revision.filter(|latest|*latest>rev));
                let receipt=if let Some(latest)=superseded_by_draft{
                    json!({"reason":"superseded_by_draft_revision","detail":"签发后同题稿版已前进，旧版未提交；只等待最新签发版自动重排",
                        "superseded_by_draft_revision":latest,"hold":hold})
                }else{
                    json!({"reason":"当前配置、审定版本或平台停点已变","hold":hold})
                };
                tx.execute("UPDATE browser_extension_jobs SET state=?2,receipt=?3 WHERE id=?1",params![id,state,receipt.to_string()]).map_err(db)?;
                if let Some(latest)=superseded_by_draft{
                    let fact=p["fact"].as_str().unwrap_or("");
                    crate::workbench_webhooks::emit_tx_keyed(
                        &tx,"ops.incident",&day,&format!("extension-job-{id}"),&format!("X 短帖旧版未提交：{fact}"),"x",&actor,
                        json!({"kind":"x_short_superseded_unapproved","job_id":id,"fact":fact,"prior_revision":p["revision"].clone(),
                            "latest_revision":latest,"state":state,"reason":"superseded_by_draft_revision",
                            "action_required":"旧版从未提交且已安全结案；等待最新签发版由自动排期补位，若签发后仍无队列单再查 x_short_schedule_pending"}),
                        Some(&format!("ops.incident:x-short-superseded:{id}")),
                    ).map_err(ApiError::from)?;
                }
                // 领取即中和的单从未投出且永不会有提交意图:授权退回,与
                // finish 无意图终态同一原则。
                if purpose=="publish"{
                    tx.execute("UPDATE short_schedule_authorizations SET state='authorized'
                        WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
                        params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")]).map_err(db)?;
                }
                json!({"job":null})
            }else if shape_blocked{
                json!({"job":null,"upgrade_required":"ordered_media"})
            }else if deferred_hold{
                json!({"job":null})
            }else{
                let lease=match prior{Some(existing)=>existing,None=>tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?};
                let reuse=resume_target(&tx,id)?;
                if !reuse.is_null()&&v["prepared_image_resume"]!=true{return Err(no("请用支持原标签接续的扩展版本"));}
                if !recovering{
                    tx.execute("UPDATE browser_extension_jobs SET state='preparing',claimed_at=?2,lease=?3 WHERE id=?1",params![id,at,lease]).map_err(db)?;
                    if let Some(hash)=ticket{
                        tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body)
                            VALUES(?1,'claim_ticket',?2,?2,?3)",params![id,at,json!({"hash":hash}).to_string()]).map_err(db)?;
                    }
                }
                // 发后核验策略随单下发:执行端按服务端记录的策略裁决,
                // 弱核验落账可指回服务端策略行而非客户端自报。
                let mut job=json!({"id":id,"lease":lease,"purpose":purpose,"browser":browser_params("compose"),"package":p,"reuse_tab":reuse,
                    "deadline":deadline,"instance_id":job_instance,"profile_id":job_profile,"config_version":job_version});
                if let Some(policy)=effective_weak_policy(&tx,id)?{job["postverify_weak_policy"]=json!(policy);}
                json!({"job":job})
            }
        }else{json!({"job":null})}
    }else if action=="writeoff"{
        // 人工销账:只对结果未决(unknown)的已提交意图单开放。办理人在原账号
        // 平台侧核实未发出后,把单结转为未投出终态、退回授权供重排。
        // 防重不削弱:提交意图与冻结包原样保留,已发出的单永远走对账,
        // 销账只是「平台侧实证不存在」的结转,不是删除或重置。
        same_host(&app,&h).map_err(|_|invalid(StatusCode::FORBIDDEN,"销账只能在本机工作台页面办理"))?;
        let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
        let actor=field(&v,"actor")?.trim().to_string();
        let confirmation=field(&v,"confirmation")?;
        if actor.is_empty(){return Err(no("请由原办理人本人销账"))}
        if confirmation!="已在平台核实未发出"{return Err(no("销账必须明确录入已在平台核实未发出"))}
        let note=v["note"].as_str().unwrap_or("").trim();
        if note.len()>200{return Err(no("核实说明过长"))}
        let (state,purpose,package,task,job_actor,intent,day):(String,String,String,i64,String,Option<String>,String)=tx.query_row(
            "SELECT state,purpose,package,task,actor,intent_at,day FROM browser_extension_jobs WHERE id=?1",[id],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?))).optional().map_err(db)?
            .ok_or_else(||no("没有这张办理单"))?;
        if purpose!="publish"{return Err(no("销账只适用于正常发布单"))}
        if state!="unknown"{return Err(no("只有结果未决的单可以销账；排队与办理中的单不受影响"))}
        if intent.is_none(){return Err(no("没有提交意图的单按原终态结算，不属于销账"))}
        if job_actor!=actor{return Err(no("请由这张单的原办理人销账"))}
        let p:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
        if !active_role(&tx,&day,task,&actor)?{return Err(no("原办理人与这张单的岗位关系已失效，未销账"))}
        // 平台证据已落账的单说明对账已有结论,不能再用销账改写。
        let evidence_exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM short_schedule_authorizations
            WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND platform_evidence IS NOT NULL)",
            params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")],
            |r|r.get(0)).map_err(db)?;
        if evidence_exists{return Err(no("该稿已有平台证据落账，请按对账结论办理"))}
        let prior_receipt:Option<String>=tx.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=?1",[id],|r|r.get(0)).map_err(db)?;
        // 原子结转:退回授权与落终态必须在同一事务——授权退回只发生在
        // extension_dispatch 且尚无平台证据的行上,防重条件与 finish 一致。
        tx.execute("UPDATE short_schedule_authorizations SET state='authorized'
            WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
            params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")]).map_err(db)?;
        // 销账合并留底(r26 裁定 E):机器原始回执整体并入
        // prior_machine_receipt 而不是覆写——mutation_evidence/trace/诊断
        // 字段是吞帖判决的原始证物,销账只是结转,绝不销毁证据。
        let prior_machine:Option<Value>=prior_receipt.as_deref()
            .and_then(|s|serde_json::from_str::<Value>(s).ok());
        let prior_reason=prior_machine.as_ref().and_then(|r|r["reason"].as_str().map(str::to_owned));
        let receipt=json!({"reason":"writeoff_not_on_platform","prior_reason":prior_reason,
            "prior_machine_receipt":prior_machine,
            "writeoff_at":at,"actor":actor,"confirmation":confirmation,"note":note,
            "prior_intent_at":intent});
        tx.execute("UPDATE browser_extension_jobs SET state='not_submitted',receipt=?2 WHERE id=?1",
            params![id,receipt.to_string()]).map_err(db)?;
        tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'writeoff','',?2,?3)",
            params![id,at,json!({"actor":actor,"confirmation":confirmation,"note":note,"prior_receipt":prior_receipt,
                "prior_intent_at":intent}).to_string()]).map_err(db)?;
        json!({"id":id,"state":"not_submitted","writeoff":true})
    }else if action=="reconcile"{
        if activation_pending(&tx,&at)?.is_some(){return Err(no("扩展运行时装载中，暂停新的对账回读"))}
        let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
        let auto=if v["metrics_reconcile"].is_object(){
            if field(&v,"engine")?!="chrome"||browser_work::held_for(&tx,ACCOUNT,"x-metrics")?.is_some(){
                return Err(no("每日回读通道不可用"))
            }
            let expected=if v["resume_read"]==true && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM x_post_metrics_jobs WHERE id=?1 AND state='reading')",
                [v["metrics_reconcile"]["id"].as_i64()],|r|r.get::<_,bool>(0)).map_err(db)?{"reading"}else{"claimed"};
            Some(crate::x_post_metrics::automatic_short_claim(&tx,id,&v["metrics_reconcile"],&at,expected)?)
        }else{None};
        let supplied=v["permalink"].as_str();
        if auto.is_none()&&!supplied.is_some_and(status_url){return Err(no("只能回读该账号原帖永久链接"));}
        // 对账回读一律尊重访问停点:平台给的 retry-after/reset 是最早可人工
        // 核验的时刻,不是自动重试的排程。停点核销后由人工发起回读。
        if browser_work::held_for(&tx,ACCOUNT,"x-short")?.is_some(){return Err(no("仍有访问停点，未发出回读请求"));}
        let (p,intent,latest,receipt,purpose)=tx.query_row("SELECT package,intent_at,deadline,receipt,purpose FROM browser_extension_jobs WHERE id=?1 AND engine=?2
            AND state='unknown' AND intent_at IS NOT NULL AND julianday(intent_at)<=julianday('now','-60 seconds')",
            params![id,field(&v,"engine")?],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
                r.get::<_,Option<String>>(3)?,r.get::<_,String>(4)?))).optional().map_err(db)?
            .ok_or_else(||no("原单不在待对账状态，或提交回读仍在进行"))?;
        let recorded=receipt.as_deref().and_then(|s|serde_json::from_str::<Value>(s).ok());
        let recovered_url=recorded.as_ref().and_then(daily_link);
        let url=if let Some((key,wanted,_))=&auto {
            if purpose!="publish"||wanted!=&intent{return Err(no("每日回读不是当前原发布意图"))}
            if tx.execute("UPDATE x_post_metrics_jobs SET state='reading' WHERE id=?1 AND NOT EXISTS(
                SELECT 1 FROM x_daily_access_holds WHERE post_job=?2)",params![key,id]).map_err(db)?!=1{
                return Err(no("每日回读仍有访问停点"))
            }
            recovered_url.as_deref()
        }else{
            let pending:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM x_post_metrics_jobs WHERE post_job=?1
                AND json_type(packet,'$.daily_reconcile')='object' AND state IN ('claimed','reading')
                AND julianday(deadline)>julianday(?2))",params![id,at],|r|r.get(0)).map_err(db)?;
            if pending{return Err(no("每日只读对账正在办理这张原单"))}
            tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body)
                VALUES(?1,'manual_public_readback','',?2,'{}')",params![id,at]).map_err(db)?;
            supplied
        };
        let package:Value=serde_json::from_str(&p).map_err(anyhow::Error::from)?;
        // 有序多图的对账回读:唯一可用的顺序证据是该单提交意图落账时
        // 记入 attachment 事件的逐位连续性媒体 ID。服务端在这里把同一份
        // 历史记录交给回读端做对照提示——它不是客户端可伪造的输入,finish
        // 落账时服务端仍用库里的原始记录独立复核,两边对不上就不确认。
        // 整份历史链不齐就不给顺序提示，原单仍待核，不重新取得提交凭证。
        let ordered_proven_ids=if media_shape(&package)==MediaShape::OrderedV2{
            // 能力门同样守住对账:旧客户端不认识逐位证据形状,误领多图
            // 对账只会产出垃圾回执。人工对账是单次动作,明确拒绝比沉默
            // 跳过更能让人看见原因。
            if v["ordered_media"].as_bool()!=Some(true){
                return Err(no("请用声明有序多图能力的扩展回读该单"))
            }
            let stored=tx.query_row("SELECT body FROM browser_extension_preparation_events
                WHERE job=?1 AND kind='attachment' ORDER BY id DESC LIMIT 1",[id],|r|r.get::<_,String>(0))
                .optional().map_err(db)?.and_then(|s|serde_json::from_str::<Value>(&s).ok());
            // 对账提示改用会话媒体 ID 原样读出(两段式):缺席位置 null,
            // 回读端按强核验处理;不构成拒绝,历史单的装版证据原样服役。
            stored.as_ref().map(|s|ordered_session_ids(&ordered_positions(&package),s)
                .into_iter().map(|id|match id{Some(v)=>json!(v),None=>Value::Null}).collect::<Vec<_>>())
                .unwrap_or_default()
        }else{Vec::new()};
        // 一次性弱核验授权(2026-12-06 CEO 批准 msg_a2dae4580d91,仅历史单处置):
        // 发后核验的上传会话证据已随执行现场消失(媒体已发出,无法重建),
        // 数量+公开媒体键弱核验由办理人在对账请求里显式声明才生效。
        // 只接受 weak_pass 单值,声明本身记入 attachment 事件留痕;不声明
        // 则按默认强核验,回读不到完整会话 ID 照旧待核,不放宽。
        let mut weak_policy:Option<String>=match v["postverify_weak_policy"].as_str(){
            Some("weak_pass")=>{
                // 授权写入与本次回读解耦:办理人的声明先落痕,回声的弱核验
                // 标记随后统一从留痕里读出——客户端拿不到伪造入口,任何
                // 弱核验落账都能指回一条带办理时间的服务端记录。
                tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body)
                    VALUES(?1,'weak_verification_grant','',?2,?3)",params![id,at,
                    json!({"policy":"weak_pass","note":"历史单一次性弱核验处置,会话证据无法重建;不构成通用政策先例"}).to_string()]).map_err(db)?;
                Some("weak_pass".to_string())
            },
            None=>{
                // 本次请求未带声明时,查本单是否已有留痕的一次性授权:
                // 授权可以先于回读独立录入(人工处置的固有顺序——先批后读),
                // 扩展照旧只读核对,服务端按留痕回声,弱核验不构成默认可达。
                let granted:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events
                    WHERE job=?1 AND kind='weak_verification_grant')",[id],|r|r.get(0)).map_err(db)?;
                if granted{Some("weak_pass".to_string())}else{None}
            },
            Some(_)=>return Err(no("弱核验只接受 weak_pass 单值显式声明")),
        };
        // 全局策略(站长 2026-12-06 裁决):逐单留痕之外,全局 weak_pass
        // 对全部对账单生效;全局 strict 时逐单留痕授权依然有效。
        if weak_policy.is_none(){weak_policy=effective_weak_policy(&tx,id)?;}
        let lease=if auto.is_some(){
            field(&v["metrics_reconcile"],"lease")?.to_owned()
        }else{
            let lease:String=tx.query_row("SELECT lower(hex(randomblob(24)))",[],|r|r.get(0)).map_err(db)?;
            tx.execute("UPDATE browser_extension_jobs SET lease=?2 WHERE id=?1",params![id,lease]).map_err(db)?;
            lease
        };
        let mut job=json!({"id":id,"lease":lease,"purpose":"reconcile","browser":browser_params("reconcile"),"package":package,"permalink":url,"intent_at":intent,
            "ordered_proven_ids":ordered_proven_ids,"readback_deadline":auto.as_ref().map(|(_,_,deadline)|deadline),
            "latest_publication_at":if auto.is_some(){Some(latest)}else{None}});
        if let Some(policy)=weak_policy{job["postverify_weak_policy"]=json!(policy);}
        json!({"job":job})
    }else{
        let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?; let lease=field(&v,"lease")?;
        let daily_finish=if action=="finish" && v["metrics_reconcile"].is_object() {
            if field(&v["metrics_reconcile"],"lease")?!=lease{return Err(no("每日只读租约不符"))}
            Some(crate::x_post_metrics::automatic_short_claim(&tx,id,&v["metrics_reconcile"],&at,"reading")?)
        }else{None};
        let (state,purpose,package,deadline,day,task,actor,intent,receipt_stored):(String,String,String,String,String,i64,String,Option<String>,Option<String>)=tx.query_row(
            "SELECT state,purpose,package,deadline,day,task,actor,intent_at,receipt FROM browser_extension_jobs WHERE id=?1 AND (?3 OR lease=?2)",params![id,lease,daily_finish.is_some()],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,r.get(7)?,r.get(8)?))).optional().map_err(db)?.ok_or_else(||no("该扩展未领取此任务"))?;
        let p:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
        if action=="bind_tab"{
            let tab=v["tab_id"].as_i64().filter(|n|*n>0).ok_or_else(||no("缺本次业务标签"))?;
            let version=field(&v,"version")?;
            if !valid_extension_version(version){return Err(no("扩展版本格式无效，未绑定业务标签"));}
            if state!="preparing"||intent.is_some()||time(&deadline)?<=now{return Err(no("不能绑定过期或已提交的单"));}
            let claimed:String=tx.query_row("SELECT claimed_at FROM browser_extension_jobs WHERE id=?1",[id],|r|r.get(0)).map_err(db)?;
            if job_tab(&tx,id,&claimed)?.is_some(){return Err(no("本次已有业务标签"));}
            tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'tab',?2,?3,?4)",
                params![id,claimed,at,json!({"tab_id":tab,"version":version}).to_string()]).map_err(db)?;
        }else if action=="begin_rebind"{
            let reuse=resume_target(&tx,id)?;
            let claimed:String=tx.query_row("SELECT claimed_at FROM browser_extension_jobs WHERE id=?1",[id],|r|r.get(0)).map_err(db)?;
            if state!="preparing"||intent.is_some()||time(&deadline)?<=now||reuse["media_mode"]!="replace_once"||
                v["tab_id"]!=reuse["tab_id"]||v["document_id"]!=reuse["document_id"]||
                job_tab(&tx,id,&claimed)?.map(|t|t.0)!=v["tab_id"].as_i64()||
                !active_role(&tx,&day,task,&actor)?||browser_work::held_for(&tx,ACCOUNT,"x-short")?.is_some()||
                current_short_fingerprint(&tx,&day,task,&actor).as_ref()!=Some(&p["fingerprint"]){
                return Err(no("不能在其他标签或已有停点时重绑配图"));
            }
            let begun:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events
                WHERE job=?1 AND kind='rebind')",[id],|r|r.get(0)).map_err(db)?;
            if begun{return Err(no("此原单已登记重新绑定，不重复修改附件"));}
            tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'rebind',?2,?3,?4)",
                params![id,claimed,at,reuse.to_string()]).map_err(db)?;
        }else if action=="intent"{
            let reuse=resume_target(&tx,id)?;
            let binding=if reuse.is_null(){"same_document_home_to_composer"}else{"retained_owned_prepared_tab"};
            let evidence=&v["attachment_evidence"];
            let claimed:String=tx.query_row("SELECT claimed_at FROM browser_extension_jobs WHERE id=?1",[id],|r|r.get(0)).map_err(db)?;
            // 真正提交前的最后一道开关:短帖投递暂停时拒绝落提交意图。
            // 校验在写入之前,意图确定未落盘——扩展如实按 not_submitted 交回,
            // 授权退回,这篇稿从未投出。已有意图的单不经过这里,只对账。
            if purpose=="publish"&&!crate::task_admin::dispatch_enabled(&tx,"x")?{
                return Err(no("短帖投递开关已暂停；不允许点击"))
            }
            // 附件核验按原稿已审媒体数:有图稿必须是一次成功的原图上传;
            // 纯文字稿必须声明零附件且无上传错误。证据形状随媒体数分流,
            // 不允许把单图证据套用到纯文,也不允许纯文携带假上传证据。
            let uploaded=if p["media"]["id"].is_string(){
                single_upload_evidence(evidence,p["media"]["id"].as_str().unwrap_or(""),reuse.is_null()|| (reuse["media_mode"]=="replace_once"&&
                    tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events WHERE job=?1 AND claimed_at=?2 AND kind='rebind')",
                    params![id,claimed],|r|r.get::<_,bool>(0)).map_err(db)?))
            }else if media_shape(&p)==MediaShape::OrderedV2{
                ordered_upload_evidence(&tx,&day,p["fact"].as_str().unwrap_or(""),&ordered_positions(&p),evidence)
            }else{
                evidence["kind"]=="text_only"&&evidence["attachment_count"]==0&&evidence["upload_error"]==false
            };
            let target_ok=reuse.is_null()||(v["tab_id"]==reuse["tab_id"]&&v["document_id"]==reuse["document_id"]);
            let state_ok=state=="preparing";
            let no_intent=intent.is_none();
            let purpose_ok=purpose=="publish";
            let window_ok=time(&deadline)?>now;
            let role_ok=active_role(&tx,&day,task,&actor)?;
            let hold_free=browser_work::held_for(&tx,ACCOUNT,"x-short")?.is_none();
            let fingerprint_ok=current_short_fingerprint(&tx,&day,task,&actor).as_ref()==Some(&p["fingerprint"]);
            let account_ok=v["account"]==ACCOUNT;
            let binding_ok=v["account_binding"]==binding;
            let body_ok=v["body"]==p["body"];
            let media_key_ok=if media_shape(&p)==MediaShape::OrderedV2{
                v["media_sha256"]==Value::Null
            }else{
                v["media_sha256"]==p["media"]["id"]
            };
            if !(state_ok&&no_intent&&purpose_ok&&window_ok&&role_ok&&hold_free&&fingerprint_ok
                &&account_ok&&binding_ok&&body_ok&&media_key_ok&&target_ok&&uploaded){
                // 意图校验是十多项连言,拒绝必须能定位到哪一项不过——逐个落布尔,
                // 形状事实(位次/加载/计数)随 detail 落回执,证据本体不进 detail。
                let tiles_n=evidence["tiles"].as_array().map(|a|a.len());
                let tiles_positions:Vec<Value>=evidence["tiles"].as_array().map(|a|
                    a.iter().map(|t|t["position"].clone()).collect()).unwrap_or_default();
                let tiles_loaded:Vec<Value>=evidence["tiles"].as_array().map(|a|
                    a.iter().map(|t|t["loaded"].clone()).collect()).unwrap_or_default();
                let files_n=evidence["bound_files"].as_array().map(|a|a.len());
                let sessions_n=evidence["upload_sessions"].as_array().map(|a|a.len());
                return Err(no(&format!("已提交过、已过窗、稿件、页面或停点已变；不允许点击 ref={{state_ok:{state_ok},no_intent:{no_intent},purpose_ok:{purpose_ok},window_ok:{window_ok},role_ok:{role_ok},hold_free:{hold_free},fingerprint_ok:{fingerprint_ok},account_ok:{account_ok},binding_ok:{binding_ok},body_ok:{body_ok},media_key_ok:{media_key_ok},target_ok:{target_ok},uploaded:{uploaded},tiles_n:{tiles_n:?},positions:{tiles_positions:?},loaded:{tiles_loaded:?},files_n:{files_n:?},sessions_n:{sessions_n:?}}}")))
            }
            if crate::article_transport::article_precedes_short(&tx,now)?{
                tx.commit().map_err(db)?;
                return Ok(Json(json!({"id":id,"budget_wait":true,"reasons":["article_dispatch_precedes"]})));
            }
            // 短帖预算:在稿件、账号、标签、停点全部校验之后,与写 intent_at
            // 用同一个 now、同一个 IMMEDIATE 事务——两者一起落盘或一起回滚。
            // 预算节奏由服务端独占:预算未到时,装版证据先落库(这就是扩展
            // 上报的「已装版」),意图不落,扩展转去轮询 budget_go;准发后扩展
            // 重发同一 intent 请求,全部校验重跑,一次落账。绝不扣第二次。
            let budget_check=crate::task_parameters::short_post_budget::for_claim(&tx,now,Some(time(&claimed)?),time(&deadline)?)
                .map_err(|_|no("短帖预算读取失败"))?;
            if budget_check["can_fit_window"]!=true{
                return Err(no("本单执行窗口内装不下短帖预算间隔;请人工改期,不会补发"))
            }
            if budget_check["allowed"]!=true{
                // 装版证据只记一次:扩展等待期间会重发同一 intent 轮询,
                // 重复记录没有新信息。
                let reported:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events
                    WHERE job=?1 AND claimed_at=?2 AND kind='prepared')",params![id,claimed],|r|r.get(0)).map_err(db)?;
                if !reported{
                    tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'prepared',?2,?3,?4)",
                        params![id,claimed,at,json!({"evidence":evidence,"next_allowed_at":budget_check["next_allowed_at"],
                            "reasons":budget_check["reasons"]}).to_string()]).map_err(db)?;
                }
                tx.commit().map_err(db)?;
                return Ok(Json(json!({"id":id,"budget_wait":true,"reasons":budget_check["reasons"]})));
            }
            crate::task_parameters::short_post_budget::admit_intent(&tx,id,now)?;
            tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'attachment',?2,?3,?4)",
                params![id,claimed,at,evidence.to_string()]).map_err(db)?;
            tx.execute("UPDATE browser_extension_jobs SET state='unknown',intent_at=?2 WHERE id=?1",params![id,at]).map_err(db)?;
        }else if action=="finish"{
            let result=field(&v,"state")?; let r=&v["receipt"];
            // receipt cap 48000(r26 验收盘点拦路缺陷二,CTO 裁 A):mutation_evidence
            // 取证层单条 mutation 约 4KB(收敛后 post<=1000+body<=2500+字段开销),
            // 顶格 4 条约 16KB,叠加既有回执主体(实测峰值 3.5KB)与窄停/trace,
            // 12000 会被正常取证形态顶破——拒收即饿死链。receipt 仅落库存档,
            // 无校验依赖该上限的具体值。
            if !r.is_object(){return Err(no("回执格式错误"))}
            // 超限不再拒收（P0-2，CTO 12-13 评审裁）：按分层序裁剪诊断数据
            // 兜底进帽,业务锚点不动,裁剪在回执里如实标注。最坏载荷必须
            // recorded=true——拒收饿死链的教训已付过一次。
            let mut r_trimmed=r.clone();
            cap_receipt_diagnostics(&mut r_trimmed);
            let r=&r_trimmed;
            if r.to_string().len()>RECEIPT_CAP{return Err(no("回执超出存档上限"))}
            // 终态幂等豁免（item 297 实证 266-268）：每日只读对账领取后，
            // 同一原帖的独立 read_scan_verify 可以先于回读落账 confirmed。
            // 那个 confirmed 是系统合法确认路径，不是冲突——回读交回时不再
            // 拒绝,而是沿用原确认只结算自己的回采单,绝不覆写原发布回执。
            // 意图不符(异意图确认/核销/人工改判)照旧走已有终态拒绝,
            // 由每日只读租约和意图精确匹配两道闸独立守住。
            let scan_preconfirmed = scan_preconfirmed_evidence(&state,daily_finish.is_some(),receipt_stored.as_deref());
            if !scan_preconfirmed && !matches!(state.as_str(),"preparing"|"unknown"){return Err(no("已有终态"))}
            // 迁移单只结它自己:回读链接必须与原已存 receipt 里的 permalink 一致,
            // 不能用同账号的其他 URL 代替。publish 单不受此限——它的链接首次在对账
            // 时由办理人明确指定,本处核验作者与正文。
            let stored_permalink=receipt_stored.as_deref()
                .and_then(|s|serde_json::from_str::<Value>(s).ok())
                .and_then(|r0|r0["permalink"].as_str().map(str::to_owned));
            let auto=if let Some((key,ref wanted,_))=daily_finish{
                // 预确认豁免只认「同一原帖、同一意图、publish 单」三件事:
                // 异意图(意图时间不符)、非发布目的或结局形状异常照旧拒绝。
                // 每日回读交回的 confirmed 仍须过下方 permalink/时间/归属/正文
                // 与库内已确认回执逐字一致的全部核验——核验不过拒绝,绝不误判。
                if !(state=="unknown"||scan_preconfirmed)||purpose!="publish"||intent.as_deref()!=Some(wanted.as_str())
                    || !matches!(result,"confirmed"|"unknown"|"access_stop") {
                    return Err(no("每日回读不能改变原发布意图"))
                }
                if result=="confirmed"{
                    let url=field(r,"permalink")?;
                    let published=time(field(r,"published_at")?)?;
                    if url.strip_prefix("https://x.com/ymtuanlive/status/").is_none_or(|n|n.len()>20||n.starts_with('0'))
                        || stored_permalink.as_deref().filter(|u|status_url(u)).is_some_and(|u|u!=url)
                        || published>time(&deadline)?+chrono::Duration::seconds(5)
                        || tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_jobs WHERE id<>?1 AND state='confirmed'
                            AND json_extract(receipt,'$.permalink')=?2)",params![id,url],|r|r.get::<_,bool>(0)).map_err(db)? {
                        return Err(no("原帖链接、时间或归属与该发布意图不符"))
                    }
                    if scan_preconfirmed{
                        let stored=receipt_stored.as_deref().and_then(|s|serde_json::from_str::<Value>(s).ok());
                        // 回读确认必须与扫描确认逐字同一链接、同一发布时刻——
                        // 证据链闭环在扫描确认上,任何偏差按误读拒绝,绝不豁免放行。
                        let same_link=stored.as_ref().and_then(|v|v["permalink"].as_str())==Some(url);
                        let scan_published=stored.as_ref().and_then(|v|v["published_at"].as_str())
                            .and_then(|p|time(p).ok());
                        let same_moment=scan_published.is_some_and(|t|t==published);
                        if !same_link||!same_moment{
                            return Err(no("回读与扫描确认的链接或发布时刻不符"))
                        }
                    }
                }
                Some(key)
            }else{None};
            let rate_defer = if result=="access_stop" {
                browser_work::short_rate_limit_defer(&tx,id,r,ACCOUNT,daily_finish.is_some(),intent.as_deref(),now)?
            } else { None };
            match result{
                // 落账按原稿已审媒体数核验:有图稿要求回读一图且完整加载,
                // 纯文字稿要求回读零图——硬编码一图会让 49/57 的纯文字旧队列
                // 永远到不了 confirmed。目的覆盖 publish 与一次性迁移单:
                // 迁移单(intent 已存、permalink 已记)只允许走到只读对账落账,
                // 且回读链接必须是原已存的那条,不能用同账号其他 URL 代替;
                // claim/intent 对它依旧封闭,不领取、不重开。
                "confirmed" if !scan_preconfirmed && intent.is_some() && (purpose=="publish"||purpose=="migration_short") &&
                    (purpose!="migration_short" || stored_permalink.as_deref()==r["permalink"].as_str()) &&
                    r["body"]==p["body"] && r["account"]==ACCOUNT &&
                    (match media_shape(&p){
                        MediaShape::SingleV1=>r["image_count"]==1&&r["image_loaded"]==true,
                        MediaShape::PureText=>r["image_count"]==0,
                        MediaShape::OrderedV2=>{
                            // 有序多图的公开回读核验不是「读到了预期字段」:
                            // 它必须与提交意图时落库的装版证据(attachment 事件)
                            // 发后核验两段式(2026-12-05 CTO 裁定):提交门已无
                            // 媒体 ID 约束,落 confirmed 的依据是执行端发后公开
                            // 回读的裁决——数量逐位吻合、媒体键与 JSON 一致、有
                            // 完整会话 ID 时强多重集比对由执行端做完并在回执
                            // 里如实分级。服务端复核的是形状与数量这一层:
                            // 回读条数等于冻结数、逐位加载、位置连续、证明分级
                            // 是 stable_media_ids(强)或 verification_weak 下
                            // 显式标记的 weak_media_keys;内容真伪的独立核验
                            // 全在执行端两段式链里,删除流程的证据随回执留存。
                            let positions=ordered_positions(&p);
                            let readback=r["media_items"].as_array();
                            // 弱核验落账的服务端闸门:weak_media_keys 只在该单
                            // 确有弱核验授权时才被承认——逐单 weak_verification_grant
                            // 留痕或全局 weak_pass 策略,两者都存于服务端,客户端
                            // 的回执文本不构成授权。强核验 stable_media_ids 不受
                            // 策略影响,永远成立。
                            let weak_allowed=effective_weak_policy(&tx,id)?.is_some();
                            let proof_ok=r["media_order_proof"]=="stable_media_ids"
                                ||(r["media_order_proof"]=="weak_media_keys"&&r["verification_strength"]=="weak"&&weak_allowed);
                            r["image_count"].as_u64()==Some(positions.len() as u64)
                                && proof_ok
                                && readback.is_some_and(|items| items.len()==positions.len()
                                    && items.iter().enumerate().all(|(i,item)|
                                        item["position"].as_u64()==Some((i+1) as u64)
                                            && item["loaded"]==true && item["media_id"].is_string()))
                        },
                    }) &&
                    status_url(r["permalink"].as_str().unwrap_or("")) &&
                    time(field(r,"published_at")?)?>=time(intent.as_deref().unwrap())?-chrono::Duration::seconds(5) && time(field(r,"published_at")?)?<=now+chrono::Duration::seconds(5)=>{
                    // A confirmed readback closes the consumed schedule authorization with
                    // platform evidence, mirroring the manual lane's confirmed transition.
                    // Only a publish job writes back: role_task is the writer source task
                    // recorded in this job's package at grant time, so the row closed is the
                    // exact one this lane consumed. migration_short jobs share source_task
                    // with the real authorization of the same draft, so even with every
                    // other condition true they must never run this UPDATE — their
                    // settlement writes only to their own browser_extension_jobs row.
                    if purpose=="publish"{
                        tx.execute("UPDATE short_schedule_authorizations SET state='confirmed',platform_evidence=?4
                            WHERE day=?1 AND fact=?2 AND rev=?3 AND state='extension_dispatch' AND role_task=?5",
                            params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),r["permalink"].as_str().unwrap_or(""),p["source_task"].as_i64()]).map_err(db)?;
                    }
                },
                "not_submitted" if intent.is_none()=>{
                    // 未提交即终态的单从未投出,消费掉的放行授权必须退回
                    // authorized,否则这篇稿永远卡在 extension_dispatch 无法
                    // 重排。退回只发生在没有任何提交意图的前提上;一旦有
                    // intent 就只能走对账,绝不释放授权。
                    if purpose=="publish"&&non_submission_proven(r){
                        tx.execute("UPDATE short_schedule_authorizations SET state='authorized'
                            WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
                            params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")]).map_err(db)?;
                    }
                },
                // 预确认豁免下的 confirmed 落账:形状、归属、链接、时刻的核验全部
                // 已在上方每日意图闸内完成(与扫描确认逐字一致),落回执与改原单
                // 两步本身就被豁免跳过。这里只要吸收合法通路,绝不进 catch-all 拒绝。
                "confirmed" if scan_preconfirmed =>{},
                "unknown" if intent.is_some()=>{},
                "prepared" if purpose=="prepare_only" && intent.is_none()=>{},
                "access_stop"=>{
                    let reason=field(r,"reason")?;
                    if !matches!(reason,"login"|"challenge"|"forbidden"|"rate_limit"){return Err(no("不是可记录的平台停点"));}
                    if daily_finish.is_none() && rate_defer.is_none() {
                        browser_work::record_observed_stop(&tx,ACCOUNT,task,reason,"x-short","short_publish","浏览器扩展",r)?;
                    }
                    // 停点发生在提交意图之前时,稿件同样从未投出:授权退回,
                    // 与 not_submitted 同一原则。有 intent 的停点落 unknown,
                    // 只能对账,不走到这里。
                    if rate_defer.is_none() && intent.is_none()&&purpose=="publish"&&non_submission_proven(r){
                        tx.execute("UPDATE short_schedule_authorizations SET state='authorized'
                            WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
                            params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")]).map_err(db)?;
                    }
                },
                // 两段式多图的删除终态(2026-12-05 CTO 裁定第 3 条):发后核验
                // 不过的帖必须经 X 界面删除闭环。published_deleted 证明删除成立
                // ——授权退回 authorized 允许 CEO 重新排队;原失败证据随回执留存。
                // published_unverified_delete_failed 是高危终态:帖可能仍以错误
                // 内容在线,授权绝不释放、绝不自动重发,等人工处置。
                "published_deleted" if intent.is_some() && purpose=="publish" &&
                    status_url(r["permalink"].as_str().unwrap_or("")) &&
                    r["deletion"]["verified"]==true && r["deletion"]["attempts"].as_u64().is_some() &&
                    r["verification"]["decision"].is_string() => {
                    tx.execute("UPDATE short_schedule_authorizations SET state='authorized'
                        WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
                        params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")]).map_err(db)?;
                },
                "published_unverified_delete_failed" if intent.is_some() && purpose=="publish" &&
                    status_url(r["permalink"].as_str().unwrap_or("")) &&
                    r["deletion"]["verified"]==false && r["deletion"]["attempts"].as_u64().is_some() &&
                    r["verification"]["decision"].is_string() => {},
                _=>return Err(no("回执与已存意图或原稿不符"))
            }
            let stored=if rate_defer.is_some(){
                    tx.execute("UPDATE browser_extension_jobs SET state='queued',due_at=?2,claimed_at=NULL,lease=NULL,receipt=NULL
                        WHERE id=?1",params![id,rate_defer.as_deref().unwrap()]).map_err(db)?;
                    stored_finish_state(result,intent.as_deref(),daily_finish.is_some(),true)
                }else{stored_finish_state(result,intent.as_deref(),daily_finish.is_some(),false)};
            // 预确认豁免下原发布单已是合法终态:回执与状态一个字都不动,
            // 授权闭合 UPDATE 有 state='extension_dispatch' 守卫天然幂等。
            // 每日对账的结局只落在 x_post_metrics_jobs 自己的回采单上。
            if !scan_preconfirmed&&stored!="queued"&&(auto.is_none()||stored=="confirmed") {
                tx.execute("UPDATE browser_extension_jobs SET state=?2,receipt=?3 WHERE id=?1",params![id,stored,r.to_string()]).map_err(db)?;
            }
            if stored=="confirmed"&&purpose=="publish"{
                crate::publish_closeout::close_confirmed_short_job(&tx,task,r,&at).map_err(db)?;
            }
            // unknown 闭环(item 275, 站长 12-12 亲裁):有提交意图但结局未决的发布单,
            // 同事务自动下单读页面核验——捕到 mutation id 走单帖直读,
            // 否则扫账号主页找指纹。核验自身失败不拖死本单的落账,
            // 事件照留,下一轮手工/自动再排。
            if auto.is_none() && result=="unknown" && purpose=="publish" && intent.is_some() {
                if let Err(e)=crate::x_read_scan::auto_order_for_unknown(&tx,id,&p,r,&at) {
                    tx.execute("INSERT INTO x_read_scan_events(at,job_id,kind,data) VALUES(?1,NULL,'auto_order_error',?2)",
                        rusqlite::params![at,json!({"publish_job_id":id,"error":e.to_string()}).to_string()]).ok();
                }
            }
            if let Some(key)=auto {
                crate::x_post_metrics::settle_short_check(&tx,key,id,result,r,&at)?;
            }
            if result=="access_stop" && daily_finish.is_some() {
                crate::x_post_metrics::queue_daily_short_checks(&tx,now)?;
            }
            tx.commit().map_err(db)?;
            return Ok(Json(json!({"id":id,"state":stored,"recorded":true})));
        }else{return Err(no("未知动作"))}
        if action=="intent"{json!({"id":id,"recorded":true,"intent_at":at})}else{json!({"id":id,"recorded":true})}
    };
    tx.commit().map_err(db)?;Ok(Json(response))
}


// ===== 发后核验策略配置端点 =====
// 站长 2026-12-06 裁决(item 14 e850):弱核验为现行默认,强核验为
// 增强目标。策略单行存库、不写死;strict 与 weak_pass 是唯一合法值,
// 每次变更留审计事件。配置只能在本机工作台页面办理(same_host),
// 配对扩展拿不到改写入口——执行端只读服务端回声。
pub(crate) async fn postverify_policy_get(State(app):State<Arc<App>>,h:HeaderMap)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    let c=connection(&app.db)?;
    let policy=postverify_policy(&c)?;
    let row:Option<(String,String)>=c.query_row("SELECT updated_at,updated_by FROM browser_extension_postverify_policy WHERE id=1",
        [],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(db)?;
    let events:i64=c.query_row("SELECT COUNT(*) FROM browser_extension_postverify_policy_events",[],|r|r.get(0)).map_err(db)?;
    Ok(Json(json!({"policy":policy,"updated_at":row.as_ref().map(|r|&r.0),"updated_by":row.as_ref().map(|r|&r.1),
        "change_events":events,"values":["strict","weak_pass"]})))
}
pub(crate) async fn postverify_policy_set(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    let next=v["policy"].as_str().unwrap_or("");
    if next!="strict"&&next!="weak_pass"{
        return Err(invalid(StatusCode::BAD_REQUEST,"发后核验策略只接受 strict 或 weak_pass"));
    }
    let actor=v["actor"].as_str().unwrap_or("unknown").trim();
    let actor=&actor[..actor.len().min(64)];
    let actor=if actor.is_empty(){"unknown"}else{actor};
    let at=Utc::now().to_rfc3339();
    let mut c=connection(&app.db)?;
    let tx=c.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db)?;
    let prior=postverify_policy(&tx)?;
    if prior!=next{
        tx.execute("INSERT INTO browser_extension_postverify_policy_events(at,actor,prior_policy,next_policy)
            VALUES(?1,?2,?3,?4)",params![at,actor,prior,next]).map_err(db)?;
    }
    tx.execute("INSERT INTO browser_extension_postverify_policy(id,policy,updated_at,updated_by) VALUES(1,?1,?2,?3)
        ON CONFLICT(id) DO UPDATE SET policy=excluded.policy,updated_at=excluded.updated_at,updated_by=excluded.updated_by",
        params![next,at,actor]).map_err(db)?;
    tx.commit().map_err(db)?;
    Ok(Json(json!({"policy":next,"prior_policy":prior,"updated_at":at,"updated_by":actor})))
}

// ===== item 264：设置页诊断区「各窗口健康」只读聚合 =====
// 口径纪律（2026-12-11 血泪）：增长扫描批的供给真相以 growth_chrome_home_shadow
// （entries_total/candidates/inserted）为准，主批回执的 seen 空数组不等于断供。
// 本端点纯库实读，不触碰浏览器与扩展，不产生活动副作用。
fn parse_rfc3339(s:&str)->Option<DateTime<Utc>>{
    DateTime::parse_from_rfc3339(s).map(|v|v.with_timezone(&Utc)).ok()
}
fn minutes_since(now:&DateTime<Utc>,s:&str)->Option<i64>{
    parse_rfc3339(s).map(|t|(*now-t).num_minutes())
}
pub(crate) async fn window_health(State(app):State<Arc<App>>,h:HeaderMap)->ApiResult<Json<Value>>{
    same_host(&app,&h)?;
    let c=connection(&app.db)?;
    let now=Utc::now();
    let now_s=now.to_rfc3339();

    // ---- 发帖窗口：扩展心跳 + 队列形状 + 近 24h 结局分布 ----
    let rt:Option<Value>=c.query_row("SELECT build_id,booted_at,last_seen_at,seen_count,diagnostics
        FROM browser_extension_runtime WHERE COALESCE(engine,'chrome')='chrome' ORDER BY last_seen_at DESC LIMIT 1",[],|r|Ok(json!({
        "build_id":r.get::<_,String>(0)?,"booted_at":r.get::<_,String>(1)?,
        "last_seen_at":r.get::<_,String>(2)?,"seen_count":r.get::<_,i64>(3)?,
        "diagnostics":r.get::<_,Option<String>>(4)?.and_then(|s|serde_json::from_str::<Value>(&s).ok())}))).optional().map_err(db)?;
    let hb_min=rt.as_ref().and_then(|v|minutes_since(&now,v["last_seen_at"].as_str().unwrap_or("")));
    let posting_queued:i64=c.query_row("SELECT COUNT(*) FROM browser_extension_jobs WHERE state='queued'",[],|r|r.get(0)).unwrap_or(0);
    let posting_preparing:i64=c.query_row("SELECT COUNT(*) FROM browser_extension_jobs WHERE state='preparing'",[],|r|r.get(0)).unwrap_or(0);
    let posting_readback:i64=c.query_row("SELECT COUNT(*) FROM browser_extension_jobs WHERE state='unknown'",[],|r|r.get(0)).unwrap_or(0);
    let posting_inflight=posting_preparing;
    let posting_next_due:Option<String>=c.query_row("SELECT MIN(due_at) FROM browser_extension_jobs WHERE state='queued' AND due_at IS NOT NULL",[],|r|r.get(0)).optional().map_err(db)?.flatten();
    let preparing_jobs={
        let mut q=c.prepare("SELECT id,day,task,purpose,due_at,deadline,claimed_at,
            (SELECT at FROM browser_extension_preparation_events WHERE job=browser_extension_jobs.id AND kind='prepared'
                AND claimed_at=browser_extension_jobs.claimed_at ORDER BY id DESC LIMIT 1),
            (SELECT body FROM browser_extension_preparation_events WHERE job=browser_extension_jobs.id AND kind='prepared'
                AND claimed_at=browser_extension_jobs.claimed_at ORDER BY id DESC LIMIT 1)
            FROM browser_extension_jobs WHERE state='preparing'
            ORDER BY COALESCE(due_at,deadline) LIMIT 8").map_err(db)?;
        let rows=q.query_map([],|r|{
            let due_at=r.get::<_,Option<String>>(4)?;
            let deadline=r.get::<_,String>(5)?;
            let claimed_at=r.get::<_,Option<String>>(6)?;
            let prepared_at=r.get::<_,Option<String>>(7)?;
            let prepared_body=r.get::<_,Option<String>>(8)?
                .and_then(|s|serde_json::from_str::<Value>(&s).ok());
            let claim_age_seconds=claimed_at.as_deref().and_then(parse_rfc3339)
                .map(|claimed|(now-claimed).num_seconds());
            Ok(json!({"id":r.get::<_,i64>(0)?,"day":r.get::<_,String>(1)?,"task":r.get::<_,i64>(2)?,
                "purpose":r.get::<_,String>(3)?,
                "due_at":due_at,"due_at_beijing":crate::content_gates::beijing_rfc3339(due_at.as_deref()),
                "deadline":deadline,"deadline_beijing":crate::content_gates::beijing_rfc3339(Some(&deadline)),
                "claimed_at":claimed_at,"claimed_at_beijing":crate::content_gates::beijing_rfc3339(claimed_at.as_deref()),
                "claim_age_seconds":claim_age_seconds,
                "preparation":compact_preparation(prepared_at,prepared_body)}))
        }).map_err(db)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?
    };
    let mut latest_worker_jobs_recorded:Option<(DateTime<Utc>,String)>=None;
    let mut worker_short_post_jobs=Vec::new();
    {
        let mut q=c.prepare("SELECT build_id,booted_at,diagnostics FROM browser_extension_runtime
            WHERE COALESCE(engine,'chrome')='chrome' ORDER BY last_seen_at DESC,rowid DESC LIMIT 50").map_err(db)?;
        let rows=q.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?)))
            .map_err(db)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
        for (build_id,booted_at,raw) in rows{
            let Some(raw)=raw else{continue};
            let Ok(diagnostics)=serde_json::from_str::<Value>(&raw)else{continue};
            let Some(jobs)=diagnostics.get("short_post_jobs").and_then(Value::as_array)else{continue};
            let Some(recorded_s)=diagnostics.get("_recorded_at").and_then(Value::as_str).map(str::to_string)else{continue};
            let Some(recorded)=parse_rfc3339(&recorded_s)else{continue};
            if latest_worker_jobs_recorded.as_ref().is_none_or(|(seen,_)|recorded>*seen){
                latest_worker_jobs_recorded=Some((recorded,recorded_s.clone()));
            }
            if (now-recorded).num_seconds()>WORKER_HEARTBEAT_FRESHNESS_SECONDS{continue}
            for job in jobs{
                if worker_short_post_jobs.len()>=8{break}
                worker_short_post_jobs.push(json!({
                    "id":job["id"].clone(),"entered_at":job["entered_at"].clone(),
                    "last_progress_at":job["last_progress_at"].clone(),"last_mark":job["last_mark"].clone(),
                    "age_ms":job["age_ms"].clone(),"stall_ms":job["stall_ms"].clone(),
                    "worker_build_id":build_id.as_str(),"worker_booted_at":booted_at.as_str(),
                    "snapshot_recorded_at":recorded_s.as_str(),
                }));
            }
        }
    }
    let worker_jobs_recorded_at=latest_worker_jobs_recorded.as_ref()
        .map(|(_,at)|json!(at)).unwrap_or(Value::Null);
    let worker_jobs_snapshot_age_seconds=latest_worker_jobs_recorded.as_ref()
        .map(|(recorded,_)|(now-recorded.clone()).num_seconds());
    let worker_jobs_snapshot_fresh=worker_jobs_snapshot_age_seconds
        .is_some_and(|age|age<=WORKER_HEARTBEAT_FRESHNESS_SECONDS);
    // 近 24h 结局分布（按 receipt 落账时刻近似：finished 行在库内无独立时间列，用 due_at 窗口取样本）
    let day_cutoff=(now-chrono::Duration::hours(24)).to_rfc3339();
    let mut outcome_counts:serde_json::Map<String,Value>=serde_json::Map::new();
    {
        let mut q=c.prepare("SELECT state,COUNT(*) FROM browser_extension_jobs WHERE due_at>=?1 AND state IN ('confirmed','unknown','not_submitted','failed','writeoff') GROUP BY state").map_err(db)?;
        let rows=q.query_map(params![day_cutoff],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).map_err(db)?
            .collect::<rusqlite::Result<Vec<_>>>().map_err(db)?;
        for (s,n) in rows{ outcome_counts.insert(s,json!(n)); }
    }
    let posting_status=if hb_min.map_or(true,|m|m>15) { "bad" }
        else if posting_inflight>2 { "warn" } else { "ok" };
    let posting=json!({
        "status":posting_status,
        "heartbeat_age_min":hb_min,
        "build_id":rt.as_ref().and_then(|v|v["build_id"].as_str().map(str::to_string)),
        "last_seen_at":rt.as_ref().and_then(|v|v["last_seen_at"].as_str().map(str::to_string)),
        "queued":posting_queued,"inflight":posting_inflight,"preparing":posting_preparing,
        "readback":posting_readback,"preparing_jobs":preparing_jobs,
        "worker_jobs_recorded_at":worker_jobs_recorded_at,
        "worker_jobs_snapshot_age_seconds":worker_jobs_snapshot_age_seconds,
        "worker_jobs_snapshot_fresh":worker_jobs_snapshot_fresh,
        "worker_short_post_jobs":worker_short_post_jobs,
        "next_due_at":posting_next_due,
        "outcomes_24h":Value::Object(outcome_counts),
    });

    // ---- 关注取关：扫描批新鲜度 + shadow 供给 + 打开中告警 + 关注队列 ----
    let last_batch:Option<(String,String)>=c.query_row("SELECT started_at,receipt FROM growth_chrome_home
        ORDER BY started_at DESC LIMIT 1",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional().map_err(db)?;
    let (batch_at,batch_phase,batch_end_scope)=if let Some((at,receipt))=&last_batch{
        let v:Value=serde_json::from_str(receipt).unwrap_or(json!({}));
        (Some(at.clone()),Some(v["batch"].as_i64().map(|n|n.to_string()).unwrap_or_default()),
         Some(v["end_scope"].as_str().unwrap_or("").to_string()))
    }else{(None,None,None)};
    let scan_age_min=batch_at.as_deref().and_then(|s|minutes_since(&now,s));
    let last_shadow:Option<Value>=c.query_row("SELECT entries_total,candidates,inserted,collected_at,termination_reason
        FROM growth_chrome_home_shadow ORDER BY collected_at DESC LIMIT 1",[],|r|Ok(json!({
        "entries_total":r.get::<_,i64>(0)?,"candidates":r.get::<_,i64>(1)?,"inserted":r.get::<_,i64>(2)?,
        "collected_at":r.get::<_,String>(3)?,"termination_reason":r.get::<_,String>(4)?}))).optional().map_err(db)?;
    let open_alerts:i64=c.query_row("SELECT COUNT(*) FROM growth_home_alerts WHERE resolved_at IS NULL",[],|r|r.get(0)).unwrap_or(0);
    let follow_open:i64=c.query_row("SELECT COUNT(*) FROM relationship_follow_queue WHERE state IN ('queued','unknown')",[],|r|r.get(0)).unwrap_or(0);
    let follow_confirmed_24h:i64=c.query_row("SELECT COUNT(*) FROM relationship_follow_queue WHERE state='confirmed' AND finished_at>=?1",
        params![day_cutoff],|r|r.get(0)).unwrap_or(0);
    let attention_status=if scan_age_min.map_or(true,|m|m>90) { "bad" }
        else if open_alerts>0 { "warn" } else { "ok" };
    let attention=json!({
        "status":attention_status,
        "last_scan_at":batch_at,"scan_age_min":scan_age_min,
        "last_batch":batch_phase,"end_scope":batch_end_scope,
        "supply_entries":last_shadow.as_ref().and_then(|v|v["entries_total"].as_i64()),
        "supply_candidates":last_shadow.as_ref().and_then(|v|v["candidates"].as_i64()),
        "supply_inserted":last_shadow.as_ref().and_then(|v|v["inserted"].as_i64()),
        "supply_at":last_shadow.as_ref().and_then(|v|v["collected_at"].as_str().map(str::to_string)),
        "open_alerts":open_alerts,"follow_open":follow_open,"follow_confirmed_24h":follow_confirmed_24h,
    });

    // ---- 采集窗口（X 名单）：x_list_intake 队列近态 + lane 持有闸 ----
    let intake_latest:Option<Value>=c.query_row("SELECT state,granted_at,claimed_at FROM x_list_intake_jobs
        ORDER BY COALESCE(claimed_at,granted_at) DESC LIMIT 1",[],|r|Ok(json!({
        "state":r.get::<_,String>(0)?,"granted_at":r.get::<_,Option<String>>(1)?,
        "claimed_at":r.get::<_,Option<String>>(2)?}))).optional().map_err(db)?;
    let intake_counts:std::collections::HashMap<String,i64>={
        let mut m=std::collections::HashMap::new();
        if let Ok(mut q)=c.prepare("SELECT state,COUNT(*) FROM x_list_intake_jobs WHERE granted_at>=?1 GROUP BY state"){
            if let Ok(rows)=q.query_map(params![day_cutoff],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))){
                for row in rows.flatten(){ m.insert(row.0,row.1); }
            }
        }
        m
    };
    let lane_hold:Option<Value>=c.query_row("SELECT hold_until,reason FROM x_list_intake_lane
        ORDER BY rowid DESC LIMIT 1",[],|r|Ok(json!({
        "hold_until":r.get::<_,Option<String>>(0)?,"reason":r.get::<_,Option<String>>(1)?}))).optional().map_err(db)?;
    let intake_latest_at=intake_latest.as_ref()
        .and_then(|v|v["claimed_at"].as_str().or_else(||v["granted_at"].as_str()).map(str::to_string));
    let intake_age_min=intake_latest_at.as_deref().and_then(|s|minutes_since(&now,s));
    let intake_done_24h=intake_counts.get("confirmed").copied().unwrap_or(0)
        +intake_counts.get("completed").copied().unwrap_or(0)
        +intake_counts.get("done").copied().unwrap_or(0);
    let collection_status=if intake_age_min.map_or(true,|m|m>60*26) { "warn" }
        else { "ok" };
    let collection=json!({
        "status":collection_status,
        "latest_state":intake_latest.as_ref().and_then(|v|v["state"].as_str().map(str::to_string)),
        "latest_at":intake_latest_at,"latest_age_min":intake_age_min,
        "done_24h":intake_done_24h,
        "states_24h":intake_counts,
        "lane_hold_until":lane_hold.as_ref().and_then(|v|v["hold_until"].as_str().map(str::to_string)),
        "lane_hold_reason":lane_hold.as_ref().and_then(|v|v["reason"].as_str().map(str::to_string)),
    });

    Ok(Json(json!({
        "readonly":true,"now":now_s,
        "posting":posting,"attention":attention,"collection":collection,
    })))
}

#[cfg(test)]
mod tests {
    use super::{health, ordered_session_ids, ordered_upload_evidence, runtime_seen, runtime_seen_diagnostics, single_upload_evidence};
    use super::{postverify_policy, effective_weak_policy, cap_receipt_diagnostics, RECEIPT_CAP};
    use super::scan_preconfirmed_evidence;
    use super::non_submission_proven;
    use super::{rate_limit_hold_phase, stored_finish_state};
    use rusqlite::Connection;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    // access_stop 无意图单重排出口（job284/269 死锁根治）：判据三格——
    // 引用停点孤儿且车道无存活停点放行、引用停点仍存活拒、有提交意图拒。
    fn stop_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        super::schema(&db).unwrap();
        crate::browser_routing::schema(&db).unwrap();
        crate::browser_work::schema(&db).unwrap();
        // held_for 的停点查询 LEFT JOIN role_work 取来源业务日，publish 收口补扫
        // 还需要 kind/state/result/artifact 与事件表；夹具补齐这些列即可。
        db.execute_batch("CREATE TABLE role_work(id INTEGER PRIMARY KEY,day TEXT,kind TEXT,state TEXT,result TEXT,artifact TEXT);
            CREATE TABLE role_work_events(task_id INTEGER NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,
            PRIMARY KEY(task_id,action));").unwrap();
        let at = chrono::Utc::now().to_rfc3339();
        let exe = crate::browser_routing::find_engine("chrome").map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        db.execute("INSERT INTO desktop_browser_preferences VALUES('global','chrome',?1)", [&at]).unwrap();
        db.execute("INSERT INTO desktop_browser_identities VALUES('global','managed-global-chrome','managed-global-chrome-profile',?1,'yangmao-ops',?2)", rusqlite::params![exe, at]).unwrap();
        db.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('global','chrome','managed-global-chrome','managed-global-chrome-profile',?1)", [&at]).unwrap();
        for id in [1_i64,7,9,12,13] {
            db.execute("INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,due_at)
                VALUES(?1,'2026-12-19',?1,'writer',1,'publish','chrome','{}','preparing',?2,?2,?2)",
                rusqlite::params![id,&at]).unwrap();
        }
        db
    }

    async fn health_payload_with_rows(name: &str, heartbeats: &[(&str, Option<&str>, i64)]) -> Value {
        let mut fixture = (*crate::finish_entry_tests::test_app()).clone();
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        fixture.db = fixture.db.with_file_name(format!("extension-health-{name}-{}-{unique}.sqlite3", std::process::id()));
        let app = std::sync::Arc::new(fixture);
        let c = crate::connection(&app.db).unwrap();
        for (build_id, engine, age) in heartbeats {
            let now = chrono::Utc::now();
            let seen = (now - chrono::Duration::seconds(*age)).to_rfc3339();
            let booted = (now - chrono::Duration::seconds(*age + 60)).to_rfc3339();
            c.execute(
                "INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,engine,first_seen_at,last_seen_at,seen_count)
                 VALUES(?1,?2,'0.3.150',?3,?4,?2,?5,1)",
                rusqlite::params![build_id, booted, format!("chrome-extension://{build_id}"), engine, seen],
            ).unwrap();
        }
        drop(c);
        health(
            axum::extract::State(app),
            crate::finish_entry_tests::host_headers(),
        ).await.unwrap().0
    }

    #[tokio::test]
    async fn health_marks_absent_worker_explicitly() {
        let body = health_payload_with_rows("absent", &[]).await;
        assert_eq!(body["worker"]["state"], json!("absent"));
        assert_eq!(body["worker"]["heartbeat_fresh"], json!(false));
    }

    #[tokio::test]
    async fn health_marks_stale_worker_heartbeat_explicitly() {
        let body = health_payload_with_rows("stale", &[("managed-health-test", Some("chrome"), 300)]).await;
        assert_eq!(body["worker"]["state"], json!("stale"));
        assert_eq!(body["worker"]["heartbeat_fresh"], json!(false));
        assert_eq!(body["worker"]["latest_build_id"], json!("managed-health-test"));
        assert!(body["worker"]["heartbeat_age_seconds"].as_i64().unwrap() >= 120);
    }

    #[tokio::test]
    async fn health_marks_fresh_worker_heartbeat_healthy() {
        let body = health_payload_with_rows("fresh", &[("managed-health-test", Some("chrome"), 5)]).await;
        assert_eq!(body["worker"]["state"], json!("healthy"));
        assert_eq!(body["worker"]["heartbeat_fresh"], json!(true));
        assert_eq!(body["worker"]["latest_build_id"], json!("managed-health-test"));
    }

    #[tokio::test]
    async fn health_chrome_worker_is_not_masked_by_fresh_other_engine() {
        let body = health_payload_with_rows(
            "engine-mask",
            &[("stale-chrome", Some("chrome"), 300), ("fresh-firefox", Some("firefox"), 5)],
        ).await;
        assert_eq!(body["worker"]["state"], json!("stale"));
        assert_eq!(body["worker"]["latest_build_id"], json!("stale-chrome"));
    }


    fn activation_fixture(name: &str, target_build: &str) -> (std::sync::Arc<crate::App>, std::path::PathBuf) {
        let mut fixture = (*crate::finish_entry_tests::test_app()).clone();
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "extension-activation-{name}-{}-{unique}", std::process::id()
        ));
        let host = root.join("host");
        let control = host.join("chrome-watchdog");
        std::fs::create_dir_all(&control).unwrap();
        fixture.db = root.join("ops.sqlite3");
        fixture.host_control = Some(host);
        std::fs::write(control.join("settings.json"), json!({
            "enabled": true,
            "activation": 9,
            "poll_seconds": 3,
            "status_max_age_seconds": 45
        }).to_string()).unwrap();
        std::fs::write(control.join("status.json"), json!({
            "state": "running",
            "at": chrono::Utc::now().timestamp(),
            "activation": 9,
            "browser_pid": 1234,
            "next_check_seconds": 3
        }).to_string()).unwrap();
        let runtime_extension = root.join("runtime-extension");
        std::fs::create_dir_all(&runtime_extension).unwrap();
        std::fs::write(runtime_extension.join("manifest.json"), json!({
            "version": "0.3.300",
            "background": {"service_worker": "background-sw-r20990101000000.js"}
        }).to_string()).unwrap();
        std::fs::write(
            runtime_extension.join("background-sw-r20990101000000.js"),
            format!("const BUILD_ID = \"{target_build}\";
"),
        ).unwrap();
        std::fs::write(control.join("extension-runtime-target.json"), json!({
            "build_id": target_build,
            "manifest_version": "0.3.300",
            "service_worker": "background-sw-r20990101000000.js",
            "generated_at": chrono::Utc::now().to_rfc3339(),
            "runtime_extension_dir": runtime_extension.to_string_lossy()
        }).to_string()).unwrap();
        let app = std::sync::Arc::new(fixture);
        drop(crate::connection(&app.db).unwrap());
        (app, root)
    }

    fn activation_insert_worker(
        app: &crate::App,
        build_id: &str,
        booted_at: &str,
        manifest_version: &str,
        diagnostics: Option<Value>,
    ) {
        let c = crate::connection(&app.db).unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        c.execute(
            "INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,instance_uuid,engine,profile_tag,diagnostics,first_seen_at,last_seen_at,seen_count)
             VALUES(?1,?2,?3,?4,'instance-test','chrome','managed-test',?5,?6,?6,1)",
            rusqlite::params![
                build_id,
                booted_at,
                manifest_version,
                format!("chrome-extension://{build_id}"),
                diagnostics.map(|v| v.to_string()),
                now
            ],
        ).unwrap();
    }

    fn activation_insert_job(app: &crate::App, id: i64, state: &str, intent_at: Option<String>, deadline: String) {
        let c = crate::connection(&app.db).unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        c.execute(
            "INSERT INTO role_work(id,day,request_key,kind,title,brief,fact,dispatcher,assignee,recipient,state,created_at)
             VALUES(?1,'2026-12-28',?2,'publish','activation fixture','brief','f-orphan','tester','writer','writer','assigned',?3)",
            rusqlite::params![id, format!("activation-fixture-{id}"), now],
        ).unwrap();
        c.execute(
            "INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,due_at,claimed_at,intent_at)
             VALUES(?1,'2026-12-28',?1,'writer',1,'publish','chrome','{}',?2,?3,?4,?3,?5,?6)",
            rusqlite::params![id, state, &now, deadline, intent_at.as_ref().map(|_| &now), intent_at],
        ).unwrap();
    }

    fn activation_insert_x_list_job(app: &crate::App, id: i64, state: &str) {
        let c = crate::connection(&app.db).unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        let deadline = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();
        c.execute(
            "INSERT INTO x_list_intake_jobs(id,day,list_id,actor,package,state,granted_at,due_at,deadline,claimed_at)
             VALUES(?1,'2026-12-28',?1,'tester','{}',?2,?3,?3,?4,?3)",
            rusqlite::params![id, state, now, deadline],
        ).unwrap();
    }

    fn seed_orphaned_publish_job(app: &crate::App, id: i64, telemetry_has_job: bool) {
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
        activation_insert_job(app, id, "preparing", None, deadline);
        let claimed = (chrono::Utc::now() - chrono::Duration::minutes(3)).to_rfc3339();
        let package = json!({"fact":"f-orphan","revision":1,"fingerprint":"fp-orphan"}).to_string();
        let c = crate::connection(&app.db).unwrap();
        c.execute(
            "UPDATE browser_extension_jobs SET claimed_at=?2,lease='lease-test',package=?3 WHERE id=?1",
            rusqlite::params![id, claimed, package],
        ).unwrap();
        c.execute(
            "INSERT INTO short_schedule_authorizations(day,fact,rev,digest,role_task,target_at,actor,authorized_at,authorization,state,platform_evidence)
             VALUES('2026-12-28','f-orphan',1,'fp-orphan',?1,?2,'writer',?2,'test','extension_dispatch',NULL)",
            rusqlite::params![id, chrono::Utc::now().to_rfc3339()],
        ).unwrap();
        drop(c);
        let jobs = if telemetry_has_job { json!([{"id":id}]) } else { json!([]) };
        let seen = chrono::Utc::now().to_rfc3339();
        activation_insert_worker(
            app,
            "activation-orphan-witness",
            &seen,
            "0.3.299",
            Some(json!({"_recorded_at":seen,"short_post_jobs":jobs})),
        );
    }

    #[test]
    fn orphaned_preparing_settles_before_deadline_and_releases_authorization() {
        let (app, _root) = activation_fixture("orphan-settle", "activation-target-test-r162");
        seed_orphaned_publish_job(&app, 711, false);
        let c = crate::connection(&app.db).unwrap();
        let at = chrono::Utc::now().to_rfc3339();
        super::settle_expired(&c, &at).unwrap();
        let (state, receipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM browser_extension_jobs WHERE id=711", [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(state, "not_submitted");
        let receipt: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(receipt["reason"], json!("orphaned_preparing_worker_absent"));
        assert_eq!(receipt["settled_at"], json!(at));
        let authorization: String = c.query_row(
            "SELECT state FROM short_schedule_authorizations WHERE fact='f-orphan'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(authorization, "authorized");
        let events: i64 = c.query_row(
            "SELECT COUNT(*) FROM browser_extension_preparation_events WHERE job=711 AND kind='orphan_settled'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(events, 1, "orphan settlement must leave an auditable preparation event");
    }

    #[test]
    fn preparing_listed_in_fresh_worker_telemetry_is_not_orphaned() {
        let (app, _root) = activation_fixture("orphan-held", "activation-target-test-r162");
        seed_orphaned_publish_job(&app, 712, true);
        // 另一个空闲 Chrome 的最新空快照不得覆盖真实执行 worker 的正证词。
        let idle_seen = chrono::Utc::now().to_rfc3339();
        activation_insert_worker(
            &app,
            "activation-idle-witness",
            &idle_seen,
            "0.3.299",
            Some(json!({"_recorded_at":idle_seen,"short_post_jobs":[]})),
        );
        let c = crate::connection(&app.db).unwrap();
        let at = chrono::Utc::now().to_rfc3339();
        super::settle_expired(&c, &at).unwrap();
        let state: String = c.query_row(
            "SELECT state FROM browser_extension_jobs WHERE id=712", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(state, "preparing", "a live SW that still attests the job must keep exclusive ownership");
        let authorization: String = c.query_row(
            "SELECT state FROM short_schedule_authorizations WHERE fact='f-orphan'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(authorization, "extension_dispatch");
    }

    #[test]
    fn stale_jobs_snapshot_is_not_orphan_attestation_even_if_runtime_row_is_fresh() {
        let (app, _root) = activation_fixture("orphan-stale-diagnostics", "activation-target-test-r162");
        seed_orphaned_publish_job(&app, 714, false);
        let stale = (chrono::Utc::now() - chrono::Duration::minutes(10)).to_rfc3339();
        let c = crate::connection(&app.db).unwrap();
        c.execute(
            "UPDATE browser_extension_runtime SET diagnostics=?1,last_seen_at=?2 WHERE build_id='activation-orphan-witness'",
            rusqlite::params![json!({"_recorded_at":stale,"short_post_jobs":[]}).to_string(), chrono::Utc::now().to_rfc3339()],
        ).unwrap();
        let at = chrono::Utc::now().to_rfc3339();
        super::settle_expired(&c, &at).unwrap();
        let state: String = c.query_row(
            "SELECT state FROM browser_extension_jobs WHERE id=714", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(state, "preparing", "a fresh runtime row carrying a stale jobs snapshot is not proof of orphanhood");
    }

    #[test]
    fn operations_clock_tick_settles_orphaned_preparing_inside_documented_window() {
        let (app, _root) = activation_fixture("orphan-clock-tick", "activation-target-test-r162");
        seed_orphaned_publish_job(&app, 715, false);
        let settled = super::tick(&app).unwrap();
        assert_eq!(settled, 1, "the once-per-second operations clock must pick up orphan rows without waiting for a manual claim");
        let c = crate::connection(&app.db).unwrap();
        let (state, receipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM browser_extension_jobs WHERE id=715", [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(state, "not_submitted");
        let receipt: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(receipt["reason"], json!("orphaned_preparing_worker_absent"));
        assert!(receipt["settled_at"].as_str().is_some_and(|value|!value.is_empty()));
    }

    #[test]
    fn summary_exposes_prepared_budget_wait_without_upload_evidence_blob() {
        let (app, _root) = activation_fixture("summary-prepared-visibility", "activation-target-test-r162");
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
        activation_insert_job(&app, 716, "preparing", None, deadline);
        let claimed = (chrono::Utc::now() - chrono::Duration::seconds(45)).to_rfc3339();
        let prepared_at = chrono::Utc::now().to_rfc3339();
        let next_allowed = (chrono::Utc::now() + chrono::Duration::seconds(300)).to_rfc3339();
        let c = crate::connection(&app.db).unwrap();
        c.execute(
            "UPDATE browser_extension_jobs SET claimed_at=?1,lease='lease-test',package=?2 WHERE id=716",
            rusqlite::params![claimed, json!({"fact":"f-visible","revision":1,"fingerprint":"fp-visible"}).to_string()],
        ).unwrap();
        c.execute(
            "INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(716,'prepared',?1,?2,?3)",
            rusqlite::params![claimed, prepared_at, json!({
                "evidence":{
                    "upload_finalize":{"ready":true,"media_ids":["2139018006290391040"]},
                    "composer_media":{"image_count":1,"image_loaded":true},
                    "upload_evidence":[{"url":"large evidence must stay out of the queue projection"}]
                },
                "next_allowed_at":next_allowed,
                "reasons":["minimum_interval"]
            }).to_string()],
        ).unwrap();
        let body = super::summary(&c, None).unwrap();
        let row = body["jobs"].as_array().unwrap().iter()
            .find(|job| job["id"] == json!(716)).unwrap();
        let preparation = &row["preparation"];
        assert_eq!(preparation["kind"], json!("prepared"));
        assert_eq!(preparation["next_allowed_at"], json!(next_allowed));
        assert_eq!(preparation["reasons"], json!(["minimum_interval"]));
        assert_eq!(preparation["upload_finalize_ready"], json!(true));
        assert_eq!(preparation["composer_media"]["image_count"], json!(1));
        assert!(preparation.get("evidence").is_none(), "queue projection must stay compact and must not echo upload evidence blobs");
    }

    #[tokio::test]
    async fn window_health_counts_real_active_states_and_exposes_worker_progress() {
        let (app, _root) = activation_fixture("window-health-active-states", "activation-target-test-r162");
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
        activation_insert_job(&app, 717, "preparing", None, deadline.clone());
        activation_insert_job(&app, 718, "unknown", Some(chrono::Utc::now().to_rfc3339()), deadline);
        let seen = chrono::Utc::now().to_rfc3339();
        let recorded_at = seen.clone();
        activation_insert_worker(
            &app,
            "window-health-witness",
            &seen,
            "0.3.299",
            Some(json!({"_recorded_at":recorded_at,"short_post_jobs":[{"id":717,"entered_at":seen,
                "last_progress_at":seen,"last_mark":"budget_wait_tick","age_ms":45000,"stall_ms":0}]})),
        );
        {
            let firefox_seen=(chrono::Utc::now()+chrono::Duration::seconds(1)).to_rfc3339();
            let c=crate::connection(&app.db).unwrap();
            c.execute(
                "INSERT INTO browser_extension_runtime(build_id,booted_at,manifest_version,extension_url,engine,first_seen_at,last_seen_at,seen_count)
                 VALUES('window-health-firefox',?1,'0.3.299','moz-extension://window-health-firefox','firefox',?1,?1,1)",
                [&firefox_seen],
            ).unwrap();
        }
        let body = super::window_health(
            axum::extract::State(app),
            crate::finish_entry_tests::host_headers(),
        ).await.unwrap().0;
        assert_eq!(body["posting"]["build_id"], json!("window-health-witness"));
        assert_eq!(body["posting"]["inflight"], json!(1));
        assert_eq!(body["posting"]["preparing"], json!(1));
        assert_eq!(body["posting"]["readback"], json!(1));
        assert_eq!(body["posting"]["worker_jobs_recorded_at"], json!(seen));
        assert_eq!(body["posting"]["worker_short_post_jobs"][0]["id"], json!(717));
        assert_eq!(body["posting"]["worker_short_post_jobs"][0]["last_mark"], json!("budget_wait_tick"));
    }

    #[tokio::test]
    async fn window_health_exposes_server_side_prepared_budget_wait() {
        let (app, _root) = activation_fixture("window-health-prepared-wait", "activation-target-test-r162");
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
        activation_insert_job(&app, 719, "preparing", None, deadline);
        let claimed = (chrono::Utc::now() - chrono::Duration::seconds(45)).to_rfc3339();
        let prepared_at = (chrono::Utc::now() - chrono::Duration::seconds(30)).to_rfc3339();
        let next_allowed = (chrono::Utc::now() + chrono::Duration::seconds(300)).to_rfc3339();
        let c = crate::connection(&app.db).unwrap();
        c.execute(
            "UPDATE browser_extension_jobs SET claimed_at=?1,lease='lease-test',package=?2 WHERE id=719",
            rusqlite::params![claimed, json!({"fact":"f-health-wait","revision":1,"fingerprint":"fp-health-wait"}).to_string()],
        ).unwrap();
        c.execute(
            "INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(719,'prepared',?1,?2,?3)",
            rusqlite::params![claimed, prepared_at, json!({
                "evidence":{
                    "upload_finalize":{"ready":true},
                    "composer_media":{"image_count":1,"image_loaded":true}
                },
                "next_allowed_at":next_allowed,
                "reasons":["minimum_interval"]
            }).to_string()],
        ).unwrap();
        drop(c);
        let body = super::window_health(
            axum::extract::State(app),
            crate::finish_entry_tests::host_headers(),
        ).await.unwrap().0;
        let row = body["posting"]["preparing_jobs"].as_array().unwrap().iter()
            .find(|job| job["id"] == json!(719)).unwrap();
        assert_eq!(row["preparation"]["kind"], json!("prepared"));
        assert_eq!(row["preparation"]["next_allowed_at"], json!(next_allowed));
        assert_eq!(row["preparation"]["reasons"], json!(["minimum_interval"]));
        assert_eq!(row["preparation"]["upload_finalize_ready"], json!(true));
        assert!(row["claim_age_seconds"].as_i64().unwrap() >= 40);
    }

    #[tokio::test]
    async fn window_health_fresh_worker_jobs_are_not_masked_by_idle_chrome_worker() {
        let (app, _root) = activation_fixture("window-health-multiple-workers", "activation-target-test-r162");
        let busy_seen = (chrono::Utc::now() - chrono::Duration::seconds(20)).to_rfc3339();
        let idle_seen = chrono::Utc::now().to_rfc3339();
        activation_insert_worker(
            &app,
            "window-health-busy-witness",
            &busy_seen,
            "0.3.299",
            Some(json!({"_recorded_at":busy_seen,"short_post_jobs":[{"id":720,"entered_at":busy_seen,
                "last_progress_at":busy_seen,"last_mark":"budget_wait_tick","age_ms":20000,"stall_ms":0}]})),
        );
        activation_insert_worker(
            &app,
            "window-health-idle-witness",
            &idle_seen,
            "0.3.299",
            Some(json!({"_recorded_at":idle_seen,"short_post_jobs":[]})),
        );
        {
            let c = crate::connection(&app.db).unwrap();
            c.execute(
                "UPDATE browser_extension_runtime SET last_seen_at=?1 WHERE build_id='window-health-busy-witness'",
                [&busy_seen],
            ).unwrap();
            c.execute(
                "UPDATE browser_extension_runtime SET last_seen_at=?1 WHERE build_id='window-health-idle-witness'",
                [&idle_seen],
            ).unwrap();
        }
        let body = super::window_health(
            axum::extract::State(app),
            crate::finish_entry_tests::host_headers(),
        ).await.unwrap().0;
        let row = body["posting"]["worker_short_post_jobs"].as_array().unwrap().iter()
            .find(|job| job["id"] == json!(720)).unwrap_or_else(|| panic!("fresh busy-worker attestation must not be masked by an idle Chrome worker: {}", body["posting"]));
        assert_eq!(row["last_mark"], json!("budget_wait_tick"));
        assert_eq!(row["worker_build_id"], json!("window-health-busy-witness"));
        assert_eq!(body["posting"]["worker_jobs_recorded_at"], json!(idle_seen));
        assert_eq!(body["posting"]["worker_jobs_snapshot_fresh"], json!(true));
    }

    #[tokio::test]
    async fn window_health_does_not_project_stale_worker_jobs_as_current_progress() {
        let (app, _root) = activation_fixture("window-health-stale-jobs", "activation-target-test-r162");
        let stale_recorded = (chrono::Utc::now() - chrono::Duration::minutes(10)).to_rfc3339();
        let business_seen = chrono::Utc::now().to_rfc3339();
        activation_insert_worker(
            &app,
            "window-health-stale-witness",
            &business_seen,
            "0.3.299",
            Some(json!({"_recorded_at":stale_recorded,"short_post_jobs":[{"id":721,"last_mark":"budget_wait_tick"}]})),
        );
        let body = super::window_health(
            axum::extract::State(app),
            crate::finish_entry_tests::host_headers(),
        ).await.unwrap().0;
        assert_eq!(body["posting"]["worker_jobs_recorded_at"], json!(stale_recorded));
        assert_eq!(body["posting"]["worker_jobs_snapshot_fresh"], json!(false));
        assert!(body["posting"]["worker_short_post_jobs"].as_array().unwrap().is_empty(),
            "a business heartbeat may keep the runtime row fresh, but it must not make an old jobs snapshot look current");
    }

    #[tokio::test]
    async fn window_health_ignores_telemetry_without_jobs_shape_for_snapshot_freshness() {
        let (app, _root) = activation_fixture("window-health-no-jobs-shape", "activation-target-test-r162");
        let seen = chrono::Utc::now().to_rfc3339();
        activation_insert_worker(
            &app,
            "window-health-no-jobs-witness",
            &seen,
            "0.3.299",
            Some(json!({"_recorded_at":seen,"daily_video_publish":{"busy":false}})),
        );
        let body = super::window_health(
            axum::extract::State(app),
            crate::finish_entry_tests::host_headers(),
        ).await.unwrap().0;
        assert!(body["posting"]["worker_jobs_recorded_at"].is_null());
        assert_eq!(body["posting"]["worker_jobs_snapshot_fresh"], json!(false));
        assert!(body["posting"]["worker_short_post_jobs"].as_array().unwrap().is_empty());
    }

    #[test]
    fn telemetry_snapshot_time_is_not_refreshed_by_late_business_finish() {
        let (app, _root) = activation_fixture("telemetry-not-refreshed", "activation-target-test-r162");
        let runtime = json!({
            "build_id": "telemetry-business-heartbeat",
            "booted_at": chrono::Utc::now().to_rfc3339(),
            "manifest_version": "0.3.299",
            "extension_url": "chrome-extension://telemetry-business-heartbeat",
            "instance_uuid": "instance-test",
            "engine": "chrome",
            "profile_tag": "managed-test"
        });
        let _ = super::handle_telemetry(&app, &json!({
            "runtime": runtime,
            "jobs": [{"id": 722, "last_mark": "budget_wait_tick"}]
        })).unwrap();
        let read = || {
            let c = crate::connection(&app.db).unwrap();
            c.query_row(
                "SELECT last_seen_at,diagnostics FROM browser_extension_runtime WHERE build_id='telemetry-business-heartbeat'",
                [], |r| Ok((r.get::<_,String>(0)?, r.get::<_,String>(1)?)),
            ).unwrap()
        };
        let (first_seen, first_diagnostics) = read();
        let first_recorded = serde_json::from_str::<Value>(&first_diagnostics).unwrap()["_recorded_at"].clone();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let c = crate::connection(&app.db).unwrap();
        super::runtime_seen(&c, &runtime).unwrap();
        drop(c);
        let (later_seen, later_diagnostics) = read();
        let later_diagnostics = serde_json::from_str::<Value>(&later_diagnostics).unwrap();
        assert_ne!(later_seen, first_seen, "the business heartbeat must still refresh runtime liveness");
        assert_eq!(later_diagnostics["_recorded_at"], first_recorded,
            "runtime liveness and jobs-snapshot attestation time are separate facts");
    }

    #[tokio::test]
    async fn runtime_activation_preflight_reports_blockers_without_opening_gate() {
        let (app, _root) = activation_fixture("preflight-readonly", "activation-target-test-r162");
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
        activation_insert_job(&app, 713, "preparing", None, deadline);
        let body = super::runtime_activation_preflight(
            axum::extract::State(app.clone()),
            crate::finish_entry_tests::host_headers(),
        ).await.unwrap().0;
        assert_eq!(body["preflight"], json!(true));
        assert_eq!(body["clear"], json!(false));
        assert_eq!(body["blockers"]["preparing"].as_array().unwrap().len(), 1);
        let count: i64 = crate::connection(&app.db).unwrap()
            .query_row("SELECT COUNT(*) FROM browser_extension_activation", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 0, "preflight must not open an activation gate or stop Chrome");
    }

    #[test]
    fn activation_treats_active_x_list_capture_as_interruptible_read_only_work() {
        let (app, _root) = activation_fixture("allow-x-list", "activation-target-test-r162");
        activation_insert_x_list_job(&app, 803, "capturing");
        let ran = std::cell::Cell::new(false);
        let (status, body) = super::request_activation_with_runner(&app, "test", |_app| {
            ran.set(true);
            Ok(json!({"stopped": true}))
        }).unwrap();
        assert_eq!(status, axum::http::StatusCode::ACCEPTED,
            "read-only x-list captures are continuation-safe and must not freeze routine runtime repair: {body}");
        assert!(ran.get(), "read-only x-list capture must not prevent the canonical activation runner");
        let c = crate::connection(&app.db).unwrap();
        let blockers = super::activation_blockers(&c, chrono::Utc::now()).unwrap();
        assert_eq!(blockers["interruptible_read_only"]["x_list_active_captures"].as_array().unwrap().len(), 1);
        assert_eq!(blockers["x_list_active_captures"].as_array().map(|rows| rows.len()).unwrap_or(0), 0,
            "read-only x-list captures are audit evidence, not hard blockers: {blockers}");
    }

    #[test]
    fn activation_telemetry_read_only_lanes_do_not_block_but_write_or_unknown_lanes_do() {
        let (app, _root) = activation_fixture("telemetry-lane-classes", "activation-target-test-r162");
        let runtime = || json!({
            "build_id": "activation-old-test-r161",
            "booted_at": chrono::Utc::now().to_rfc3339(),
            "manifest_version": "0.3.299",
            "extension_url": "chrome-extension://activation-old-test-r161",
            "instance_uuid": "instance-test",
            "engine": "chrome",
            "profile_tag": "managed-test"
        });
        let _ = super::handle_telemetry(&app, &json!({
            "runtime": runtime(),
            "jobs": [],
            "diagnostics": {
                "list_transport": {"busy": true},
                "x_read_transport": {"busy": true},
                "x_thread_transport": {"busy": false}
            }
        })).unwrap();
        let c = crate::connection(&app.db).unwrap();
        let blockers = super::activation_blockers(&c, chrono::Utc::now()).unwrap();
        assert_eq!(blockers["worker_telemetry_busy"].as_array().unwrap().len(), 0,
            "read-only capture/scan telemetry must not hard-block activation: {blockers}");
        assert_eq!(blockers["interruptible_read_only"]["worker_telemetry_busy"].as_array().unwrap().len(), 2);

        let _ = super::handle_telemetry(&app, &json!({
            "runtime": runtime(),
            "jobs": [],
            "diagnostics": {"x_thread_transport": {"busy": true}}
        })).unwrap();
        let blockers = super::activation_blockers(&c, chrono::Utc::now()).unwrap();
        assert_eq!(blockers["worker_telemetry_busy"].as_array().unwrap().len(), 1,
            "x-thread publishing/click work must remain a hard activation blocker: {blockers}");

        let _ = super::handle_telemetry(&app, &json!({
            "runtime": runtime(),
            "jobs": [],
            "diagnostics": {"growth_surface": {"busy": true}}
        })).unwrap();
        let blockers = super::activation_blockers(&c, chrono::Utc::now()).unwrap();
        assert_eq!(blockers["worker_telemetry_busy"].as_array().unwrap().len(), 1,
            "growth collection can click navigation controls and must remain a hard activation blocker: {blockers}");

        let _ = super::handle_telemetry(&app, &json!({
            "runtime": runtime(),
            "jobs": [],
            "diagnostics": {"future_unknown_lane": {"busy": true, "lane": "x-read"}}
        })).unwrap();
        let blockers = super::activation_blockers(&c, chrono::Utc::now()).unwrap();
        assert_eq!(blockers["worker_telemetry_busy"].as_array().unwrap().len(), 1,
            "unknown busy lanes must fail closed until classified: {blockers}");
    }

    #[test]
    fn activation_settles_inactive_x_list_lease_before_lifting_gate() {
        let (app, _root) = activation_fixture("settle-x-list", "activation-target-test-r162");
        activation_insert_x_list_job(&app, 802, "claimed");
        let old = (chrono::Utc::now() - chrono::Duration::minutes(20)).to_rfc3339();
        crate::connection(&app.db).unwrap()
            .execute("UPDATE x_list_intake_jobs SET claimed_at=?1 WHERE id=802", [&old]).unwrap();
        let (status, body) = super::request_activation_with_runner(&app, "test", |_app| {
            Ok(json!({"stopped": true}))
        }).unwrap();
        assert_eq!(status, axum::http::StatusCode::ACCEPTED,
            "inactive x-list lease must be settled instead of blocking activation forever: {body}");
        let c = crate::connection(&app.db).unwrap();
        let (state, receipt): (String, String) = c.query_row(
            "SELECT state,receipt FROM x_list_intake_jobs WHERE id=802", [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(state, "undelivered");
        let receipt: Value = serde_json::from_str(&receipt).unwrap();
        assert_eq!(receipt["reason"], json!("lease_heartbeat_expired"));
        assert_eq!(receipt["detection"], json!("inactivity_timeout"));
    }

    #[test]
    fn activation_restarts_old_worker_and_completes_only_on_target_build() {
        let target_build = "activation-target-test-r162";
        let (app, _root) = activation_fixture("success", target_build);
        let old_booted = (chrono::Utc::now() - chrono::Duration::minutes(10)).to_rfc3339();
        activation_insert_worker(&app, "activation-old-test-r161", &old_booted, "0.3.299", None);
        let ran = std::cell::Cell::new(false);
        let (status, body) = super::request_activation_with_runner(&app, "test", |_app| {
            ran.set(true);
            Ok(json!({"stopped": true, "prior_pid": 1234}))
        }).unwrap();
        assert_eq!(status, axum::http::StatusCode::ACCEPTED);
        assert!(ran.get(), "safe activation must invoke the managed-Chrome stop runner");
        assert_eq!(body["activation"]["state"], json!("pending"));
        assert_eq!(body["prior_worker"]["build_id"], json!("activation-old-test-r161"));
        assert_eq!(body["target"]["build_id"], json!(target_build));

        let c = crate::connection(&app.db).unwrap();
        let wrong_boot = (chrono::Utc::now() + chrono::Duration::seconds(1)).to_rfc3339();
        super::runtime_seen(&c, &json!({
            "build_id": "activation-old-test-r161",
            "booted_at": wrong_boot,
            "manifest_version": "0.3.299",
            "extension_url": "chrome-extension://activation-old-test-r161",
            "instance_uuid": "instance-test",
            "engine": "chrome",
            "profile_tag": "managed-test"
        })).unwrap();
        let public = super::activation_public(&c, Some(&body["target"])).unwrap();
        assert_eq!(public["state"], json!("pending"), "an off-target worker restart must not lift the claim gate");

        let target_boot = (chrono::Utc::now() + chrono::Duration::seconds(2)).to_rfc3339();
        super::runtime_seen(&c, &json!({
            "build_id": target_build,
            "booted_at": target_boot,
            "manifest_version": "0.3.300",
            "extension_url": "chrome-extension://activation-target-test-r162",
            "instance_uuid": "instance-test",
            "engine": "chrome",
            "profile_tag": "managed-test"
        })).unwrap();
        let public = super::activation_public(&c, Some(&body["target"])).unwrap();
        assert_eq!(public["state"], json!("completed"));
        assert_eq!(public["outcome"], json!("completed_on_target"));
        assert_eq!(public["latest_worker"]["build_id"], json!(target_build));
        assert_eq!(public["target_match"], json!(true));
    }

    #[test]
    fn activation_releases_write_pool_connection_before_stop_runner() {
        let target_build = "activation-target-test-r162";
        let (app, _root) = activation_fixture("release-write-pool", target_build);
        let old_booted = (chrono::Utc::now() - chrono::Duration::minutes(10)).to_rfc3339();
        activation_insert_worker(&app, "activation-old-test-r161", &old_booted, "0.3.299", None);
        // Same single-writer lane as the HTTP write middleware: the handler must hand the
        // connection back before it blocks on the stop runner. The budget mirrors the
        // production write deadline (tx_watchdog::deadline, default 20s): a tighter
        // budget makes the test depend on machine load instead of the release ordering
        // it actually asserts, and a held connection still fails at any budget because
        // the stop runner's checkout then waits out the full remainder.
        let _http_role = crate::pool::enter_http_write_role("POST /api/browser-extension/runtime-activation");
        let deadline = std::time::Instant::now() + crate::tx_watchdog::deadline();
        let (status, body) = crate::pool::with_deadline(Some(deadline), || {
            super::request_activation_with_runner(&app, "test", |app| {
                let c = crate::connection(&app.db)
                    .expect("stop runner must run after the handler returns its write connection");
                let state: String = c
                    .query_row("SELECT state FROM browser_extension_activation WHERE id=1", [], |r| r.get(0))
                    .unwrap();
                assert_eq!(state, "pending");
                drop(c);
                Ok(json!({"stopped": true, "prior_pid": 1234}))
            })
        }).unwrap();
        assert_eq!(status, axum::http::StatusCode::ACCEPTED);
        assert_eq!(body["stop_receipt"]["stopped"], json!(true));
        let c = crate::connection(&app.db).unwrap();
        let receipt: Option<String> = c
            .query_row("SELECT stop_receipt FROM browser_extension_activation WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert!(receipt.unwrap_or_default().contains("\"stopped\":true"), "stop receipt must be recorded after the runner returns");
        let failed: Option<String> = c
            .query_row("SELECT failure FROM browser_extension_activation WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert!(failed.is_none(), "a successful stop must not record a failure: {failed:?}");
    }

    #[cfg(windows)]
    #[test]
    fn managed_chrome_stop_command_passes_plain_paths_to_powershell() {
        // Host control is canonicalized (`\\?\J:\...`); PowerShell refuses to invoke a `\\?\`
        // script path with "AuthorizationManager 加载失败", which made every activation fail
        // in 1s before the managed Chrome was touched.
        let command = super::managed_chrome_stop_command(
            std::path::Path::new(r"\\?\J:\PigeonYang\yangmao-ops\state\runtime\workbench\watchdog\workbench-chrome.ps1"),
            std::path::Path::new(r"\\?\J:\PigeonYang\yangmao-ops\state\runtime\workbench"),
        );
        assert!(!command.contains(r"\\?\"), "command must not carry verbatim prefixes: {command}");
        assert_eq!(
            command,
            r"& 'J:\PigeonYang\yangmao-ops\state\runtime\workbench\watchdog\workbench-chrome.ps1' -Action Stop -StopTimeoutSeconds 4 -RuntimeRoot 'J:\PigeonYang\yangmao-ops\state\runtime\workbench' | ConvertTo-Json -Compress"
        );
    }

    #[test]
    fn activation_rejects_target_snapshot_that_diverged_from_disk_runtime() {
        let (app, root) = activation_fixture("target-diverged", "activation-target-test-r162");
        std::fs::write(
            root.join("runtime-extension").join("background-sw-r20990101000000.js"),
            "const BUILD_ID = \"rolled-back-or-stale\";
",
        ).unwrap();
        let err = super::read_activation_target(&app).unwrap_err();
        assert!(err.1.contains("不一致"), "stale disk target must fail closed: {}", err.1);
    }

    #[test]
    fn activation_refuses_desktop_open_or_shot_requests_without_touching_chrome() {
        let (app, _root) = activation_fixture("refuse-desktop", "activation-target-test-r162");
        let c = crate::connection(&app.db).unwrap();
        let now = chrono::Utc::now().to_rfc3339();
        c.execute(
            "INSERT INTO desktop_browser_open_requests(id,task,lane,engine,target,requested_at,state,instance_id,profile_id,config_version)
             VALUES(901,NULL,'x-metrics','chrome','https://x.com/ymtuanlive/media',?1,'open_requested','instance-test','managed-test',1)",
            [&now],
        ).unwrap();
        c.execute(
            "INSERT INTO desktop_browser_shot_requests(id,day,lane,engine,requested_url,actor,requested_at,state,instance_id,profile_id,config_version)
             VALUES(902,'2026-12-28','x-validation','chrome','https://example.com','test',?1,'shot_requested','instance-test','managed-test',1)",
            [&now],
        ).unwrap();
        drop(c);
        let ran = std::cell::Cell::new(false);
        let (status, body) = super::request_activation_with_runner(&app, "test", |_app| {
            ran.set(true);
            Ok(json!({"stopped": true}))
        }).unwrap();
        assert_eq!(status, axum::http::StatusCode::CONFLICT);
        assert_eq!(body["blockers"]["desktop_open_requests"].as_array().unwrap().len(), 1);
        assert_eq!(body["blockers"]["desktop_shot_requests"].as_array().unwrap().len(), 1);
        assert!(!ran.get(), "desktop browser work must fail closed before Chrome is stopped");
    }

    #[test]
    fn activation_refuses_preparing_job_without_touching_chrome() {
        let (app, _root) = activation_fixture("refuse-preparing", "activation-target-test-r162");
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
        activation_insert_job(&app, 701, "preparing", None, deadline);
        let ran = std::cell::Cell::new(false);
        let (status, body) = super::request_activation_with_runner(&app, "test", |_app| {
            ran.set(true);
            Ok(json!({"stopped": true}))
        }).unwrap();
        assert_eq!(status, axum::http::StatusCode::CONFLICT);
        assert_eq!(body["accepted"], json!(false));
        assert_eq!(body["blockers"]["preparing"].as_array().unwrap().len(), 1);
        assert!(!ran.get(), "fail-closed refusal must never stop the browser");
        let count: i64 = crate::connection(&app.db).unwrap()
            .query_row("SELECT COUNT(*) FROM browser_extension_activation", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 0, "refusal must not leave an activation gate behind");
    }

    #[test]
    fn activation_refuses_recent_unknown_submission_risk() {
        let (app, _root) = activation_fixture("refuse-unknown", "activation-target-test-r162");
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
        let intent = (chrono::Utc::now() - chrono::Duration::minutes(2)).to_rfc3339();
        activation_insert_job(&app, 702, "unknown", Some(intent), deadline);
        let (status, body) = super::request_activation_with_runner(&app, "test", |_app| {
            panic!("dangerous-job refusal must not invoke the stop runner")
        }).unwrap();
        assert_eq!(status, axum::http::StatusCode::CONFLICT);
        assert_eq!(body["blockers"]["unknown_submission_risk"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn activation_refuses_queued_job_whose_deadline_is_inside_restart_window() {
        let (app, _root) = activation_fixture("refuse-deadline", "activation-target-test-r162");
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(2)).to_rfc3339();
        activation_insert_job(&app, 703, "queued", None, deadline);
        let (status, body) = super::request_activation_with_runner(&app, "test", |_app| {
            panic!("deadline-risk refusal must not invoke the stop runner")
        }).unwrap();
        assert_eq!(status, axum::http::StatusCode::CONFLICT);
        assert_eq!(body["blockers"]["queued_deadline_within_activation_window"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn activation_telemetry_jobs_are_visible_to_busy_gate() {
        let (app, _root) = activation_fixture("telemetry-jobs", "activation-target-test-r162");
        let _ = super::handle_telemetry(&app, &json!({
            "runtime": {
                "build_id": "activation-old-test-r161",
                "booted_at": chrono::Utc::now().to_rfc3339(),
                "manifest_version": "0.3.299",
                "extension_url": "chrome-extension://activation-old-test-r161",
                "instance_uuid": "instance-test",
                "engine": "chrome",
                "profile_tag": "managed-test"
            },
            "jobs": [{"id": 77, "last_mark": "composer"}],
            "diagnostics": {"daily_video_publish": {"busy": false}}
        })).unwrap();
        let c = crate::connection(&app.db).unwrap();
        let diagnostics: String = c.query_row(
            "SELECT diagnostics FROM browser_extension_runtime WHERE build_id='activation-old-test-r161'",
            [], |r| r.get(0),
        ).unwrap();
        let diagnostics: Value = serde_json::from_str(&diagnostics).unwrap();
        assert_eq!(diagnostics["short_post_jobs"][0]["id"], json!(77));
        assert!(diagnostics["_recorded_at"].as_str().and_then(|s|chrono::DateTime::parse_from_rfc3339(s).ok()).is_some(),
            "telemetry jobs snapshot must carry the server-side attestation time");
        let blockers = super::activation_blockers(&c, chrono::Utc::now()).unwrap();
        assert_eq!(blockers["worker_telemetry_busy"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn runtime_diagnostics_remain_valid_json_when_bounded() {
        let db = Connection::open_in_memory().unwrap();
        super::schema(&db).unwrap();
        let runtime = |build_id: &str| json!({
            "build_id": build_id,
            "booted_at": "2026-12-18T16:00:00Z",
            "manifest_version": "r1",
            "extension_url": "chrome-extension://test",
            "instance_uuid": "instance-test",
            "engine": "chrome",
            "profile_tag": "profile-test"
        });
        let large = json!({"x_thread_transport":{"evidence":"a".repeat(5000)}});
        runtime_seen_diagnostics(&db, &runtime("managed-large-diagnostics"), Some(&large)).unwrap();
        let raw: String = db.query_row(
            "SELECT diagnostics FROM browser_extension_runtime WHERE build_id='managed-large-diagnostics'",
            [], |r| r.get(0)).unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["x_thread_transport"]["evidence"].as_str().unwrap().len(), 5000);

        let oversized = json!({"x_thread_transport":{"evidence":"b".repeat(21000)}});
        runtime_seen_diagnostics(&db, &runtime("managed-oversized-diagnostics"), Some(&oversized)).unwrap();
        let raw: String = db.query_row(
            "SELECT diagnostics FROM browser_extension_runtime WHERE build_id='managed-oversized-diagnostics'",
            [], |r| r.get(0)).unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["truncated"], json!(true));
        assert!(parsed["omitted_chars"].as_u64().unwrap() > 20000);
    }

    #[test]
    fn runtime_seen_can_share_the_business_write_transaction() {
        let mut db = Connection::open_in_memory().unwrap();
        super::schema(&db).unwrap();
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        runtime_seen(
            &tx,
            &json!({
                "build_id": "managed-test",
                "booted_at": "2026-12-18T16:00:00Z",
                "manifest_version": "r1",
                "extension_url": "chrome-extension://test",
                "instance_uuid": "instance-test",
                "engine": "chrome",
                "profile_tag": "profile-test"
            }),
        )
        .unwrap();
        tx.commit().unwrap();
        let seen: i64 = db
            .query_row(
                "SELECT seen_count FROM browser_extension_runtime WHERE build_id='managed-test'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(seen, 1);
    }

    #[test]
    fn authenticated_runtime_identity_rotates_stale_desktop_identities() {
        let db = stop_db();
        let at = chrono::Utc::now().to_rfc3339();
        let exe = crate::browser_routing::find_engine("chrome").map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        db.execute("INSERT INTO browser_extension_pairing(id,token,paired_at) VALUES(1,'tok',?1)", [&at]).unwrap();
        db.execute("INSERT INTO desktop_browser_preferences VALUES('bilibili-metrics','chrome',?1)", [&at]).unwrap();
        db.execute("INSERT INTO desktop_browser_identities VALUES('bilibili-metrics','managed-global-chrome','managed-global-chrome-profile',?1,'yangmao-ops',?2)",
            rusqlite::params![exe, at]).unwrap();
        db.execute("INSERT INTO desktop_browser_config_versions(scope,engine,instance_id,profile_id,updated_at) VALUES('bilibili-metrics','chrome','managed-global-chrome','managed-global-chrome-profile',?1)", [&at]).unwrap();

        let caller = json!({"engine":"chrome","instance_id":"instance-test","profile_id":"profile-test"});
        assert!(crate::browser_routing::require_selected(&db, "x-short", &caller).is_err());
        runtime_seen(
            &db,
            &json!({
                "build_id": "managed-test",
                "booted_at": "2026-12-18T16:00:00Z",
                "manifest_version": "r1",
                "extension_url": "chrome-extension://test",
                "instance_uuid": "instance-test",
                "engine": "chrome",
                "profile_tag": "profile-test"
            }),
        )
        .unwrap();

        for lane in ["x-short", "x-intake", "bilibili-metrics"] {
            assert!(crate::browser_routing::require_selected(&db, lane, &caller).is_ok(), "{lane} 应接受新受管实例");
        }
        for scope in ["global", "bilibili-metrics"] {
            let row: (String, String) = db.query_row(
                "SELECT instance_id,profile_id FROM desktop_browser_identities WHERE scope=?1",
                [scope], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
            assert_eq!(row, ("instance-test".to_owned(), "profile-test".to_owned()));
        }
        let versions: i64 = db.query_row(
            "SELECT COUNT(*) FROM desktop_browser_config_versions WHERE instance_id='instance-test' AND profile_id='profile-test'",
            [], |r| r.get(0)).unwrap();
        assert_eq!(versions, 2, "全局与 scoped 覆盖都要产生新的冻结配置版本");

        let before: i64 = db.query_row("SELECT COUNT(*) FROM desktop_browser_config_versions", [], |r| r.get(0)).unwrap();
        runtime_seen(
            &db,
            &json!({
                "build_id": "managed-test",
                "booted_at": "2026-12-18T16:00:00Z",
                "manifest_version": "r1",
                "extension_url": "chrome-extension://test",
                "instance_uuid": "instance-test",
                "engine": "chrome",
                "profile_tag": "profile-test"
            }),
        )
        .unwrap();
        let after: i64 = db.query_row("SELECT COUNT(*) FROM desktop_browser_config_versions", [], |r| r.get(0)).unwrap();
        assert_eq!(after, before, "同实例重复心跳不得制造配置漂移");
    }

    #[test]
    fn short_recovery_is_single_use_and_never_reissues_a_bound_job(){
        let c=stop_db();
        access_stop_job(&c,"{}");
        let stamp="2026-12-14T02:25:00Z";
        c.execute("UPDATE browser_extension_jobs SET state='preparing',lease='original',claimed_at=?1,receipt=NULL",[stamp]).unwrap();
        c.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body)
            VALUES(1,'claim_ticket',?1,?1,?2)",rusqlite::params![stamp,json!({"hash":"k"}).to_string()]).unwrap();
        let recover=|key,at|super::recover_claim(&c,1,"chrome",key,at).unwrap();
        assert_eq!(recover("wrong",stamp),None);
        assert_eq!(recover("k","2026-12-14T02:27:00Z"),None);
        c.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(1,'tab',?1,?1,'{}')",[stamp]).unwrap();
        assert_eq!(recover("k",stamp),None);
        c.execute("DELETE FROM browser_extension_preparation_events WHERE kind='tab'",[]).unwrap();
        assert_eq!(recover("k",stamp).as_deref(),Some("original"));
        assert_eq!(recover("k",stamp),None);
    }

    #[test]
    fn daily_link_only_uses_an_unambiguous_success(){
        let mutation=|id:&str|json!({"response_status":200,"derived":{"tweet_rest_id":id}});
        let mut r=json!({"mutation_evidence":{"mutations":[mutation("2131247823077446015")]}});
        assert_eq!(super::daily_link(&r).unwrap(),"https://x.com/ymtuanlive/status/2131247823077446015");
        r["mutation_evidence"]["mutations"][0]["response_status"]=json!(500);
        assert_eq!(super::daily_link(&r),None);
        r["mutation_evidence"]["mutations"]=json!([mutation("2131247823077446015"),mutation("2131266732782481725")]);
        assert_eq!(super::daily_link(&r),None);
        r["permalink"]=json!("https://x.com/ymtuanlive/status/2131247823077446015");
        assert_eq!(super::daily_link(&r).as_deref(),r["permalink"].as_str());
    }

    #[test]
    fn non_submission_requires_proven_absence(){
        assert!(non_submission_proven(&json!({"reason":"before_mutation_evidence"})));
        assert!(non_submission_proven(&json!({"mutation_evidence":{"seen":false,"mutations":[]}})));
        assert!(non_submission_proven(&json!({"mutation_evidence":{"seen":true,"mutations":[
            {"response_status":422,"derived":{"error_codes":["validation"]}}
        ]}})));
        assert!(!non_submission_proven(&json!({"mutation_evidence":{"seen":true,"mutations":[
            {"response_status":200}
        ]}})));
        assert!(!non_submission_proven(&json!({"mutation_evidence":{"seen":null,"mutations":[],"error":"timeout"}})));
        assert!(!non_submission_proven(&json!({"mutation_evidence":{"seen":true,"mutations":[
            {"response_status":429,"derived":{}}
        ]}})));
    }

    #[test]
    fn same_purpose_prior_intent_blocks_later_unsubmitted_reschedule(){
        let db=stop_db();
        let at="2026-12-16T08:00:00+00:00";
        let due=chrono::DateTime::parse_from_rfc3339("2026-12-16T09:00:00+00:00").unwrap().with_timezone(&chrono::Utc);
        let until=chrono::DateTime::parse_from_rfc3339("2026-12-16T10:00:00+00:00").unwrap().with_timezone(&chrono::Utc);
        db.execute("INSERT INTO browser_extension_jobs(day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,due_at,intent_at,receipt)
            VALUES('2026-12-16',279,'tester',1,'publish','chrome',?1,'not_submitted',?2,?3,?4,'2026-12-16T08:20:00+00:00',?5)",
            rusqlite::params![json!({"revision":1}).to_string(),at,until.to_rfc3339(),due.to_rfc3339(),"{}"]).unwrap();
        // A prior attempt in this publication purpose left a definite outcome
        // in the regrant ledger. The current row has no intent, but the previous
        // attempt must still block an automatic reschedule.
        db.execute("INSERT INTO browser_extension_regrants(job,actor,granted_at,prior_deadline,deadline,prior_state,prior_receipt)
            VALUES((SELECT id FROM browser_extension_jobs WHERE day='2026-12-16' AND task=279),'tester',?1,?1,?2,'unknown',?3)",
            rusqlite::params![at,until.to_rfc3339(),json!({"intent_at":"2026-12-16T08:20:00+00:00"}).to_string()]).unwrap();
        db.execute("UPDATE browser_extension_jobs SET intent_at=NULL,state='not_submitted',receipt=?1 WHERE day='2026-12-16' AND task=279",
            rusqlite::params![json!({"reason":"later_attempt_not_submitted"}).to_string()]).unwrap();
        let out=super::enqueue_publish(&db,"2026-12-16",279,"tester",&json!({"revision":1}),"chrome",
            "publish",due,until,at);
        // The row itself has no intent, but proof is absent: reschedule must fail.
        assert!(out.is_err(),"证据不足的无意图未提交单不得重排");
    }

    fn access_stop_job(db: &Connection, receipt: &str) {
        db.execute("INSERT INTO browser_extension_jobs(day,task,actor,rev,purpose,engine,instance_id,profile_id,config_version,package,state,granted_at,deadline,receipt,due_at)
            VALUES('2026-12-14',4874,'tester',3,'publish','chrome','managed-global-chrome','managed-global-chrome-profile',1,'{\"revision\":3}','access_stop','2026-12-14T02:24:40+00:00','2026-12-14T06:20:00+00:00',?1,'2026-12-14T05:20:00+00:00')",
            rusqlite::params![receipt]).unwrap();
    }

    fn reenqueue(db: &Connection) -> Result<Value, crate::ApiError> {
        super::enqueue_publish(db, "2026-12-14", 4874, "tester", &json!({"revision":3}), "chrome",
            "publish", chrono::DateTime::parse_from_rfc3339("2026-12-14T08:00:00+00:00").unwrap().with_timezone(&chrono::Utc),
            chrono::DateTime::parse_from_rfc3339("2026-12-14T09:00:00+00:00").unwrap().with_timezone(&chrono::Utc),
            "2026-12-14T07:00:00+00:00")
    }

    #[test]
    fn first_schedule_stores_package_and_times() {
        let db = stop_db();
        let out = reenqueue(&db).map_err(|e| e.0).unwrap();
        assert_eq!(out["rescheduled"], false);
        let count: i64 = db.query_row(
            "SELECT count(*) FROM browser_extension_jobs WHERE task=4874 AND state='queued'
             AND json_extract(package,'$.revision')=3 AND granted_at='2026-12-14T07:00:00+00:00'
             AND deadline='2026-12-14T09:00:00+00:00' AND due_at='2026-12-14T08:00:00+00:00'",
            [], |r| r.get(0)).unwrap();
        assert_eq!(count, 1);
    }

    #[test]
    fn access_stop_orphaned_stop_reschedules() {
        let db = stop_db();
        // 引用停点 id 34 在基表中不存在（fixture 污染清理后的孤儿引用）。
        access_stop_job(&db, "{\"hold\":{\"id\":34},\"reason\":\"当前配置、审定版本或平台停点已变\"}");
        let out = reenqueue(&db).ok().expect("孤儿引用必须放行");
        assert_eq!(out["rescheduled"], json!(true));
        let (state, intent): (String, Option<String>) = db.query_row(
            "SELECT state,intent_at FROM browser_extension_jobs WHERE task=4874", [],
            |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(state, "queued");
        assert!(intent.is_none());
        // 重排留痕：原终态与原回执进入 regrants 台账，事件簿有 reschedule。
        let (prior_state, prior_receipt): (String, Option<String>) = db.query_row(
            "SELECT prior_state,prior_receipt FROM browser_extension_regrants WHERE job=(SELECT id FROM browser_extension_jobs WHERE task=4874)", [],
            |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!(prior_state, "access_stop");
        assert!(prior_receipt.unwrap().contains("\"id\":34"));
        let has_event: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events WHERE kind='reschedule')", [],
            |r| r.get(0)).unwrap();
        assert!(has_event);
    }

    #[test]
    fn access_stop_cleared_stop_reschedules() {
        let db = stop_db();
        db.execute("INSERT INTO firefox_account_stops(number,account,task,reason,evidence,at,cleared_at)
            VALUES(34,'@ymtuanlive',9501,'rate_limit','e','2026-12-14T05:16:56+00:00','2026-12-14T06:00:00+00:00')", []).unwrap();
        access_stop_job(&db, "{\"hold\":{\"id\":34}}");
        assert_eq!(reenqueue(&db).ok().expect("已销停点必须放行")["rescheduled"], json!(true));
    }

    #[test]
    fn access_stop_alive_stop_refuses() {
        let db = stop_db();
        db.execute("INSERT INTO firefox_account_stops(number,account,task,reason,evidence,at)
            VALUES(34,'@ymtuanlive',9501,'rate_limit','e','2026-12-14T05:16:56+00:00')", []).unwrap();
        access_stop_job(&db, "{\"hold\":{\"id\":34}}");
        assert!(reenqueue(&db).is_err(), "引用停点仍存活必须拒");
    }

    #[test]
    fn access_stop_active_lane_hold_refuses() {
        let db = stop_db();
        // 引用停点孤儿，但车道上有另一个存活 x-short 停点。
        db.execute("INSERT INTO firefox_account_stops(number,account,task,reason,evidence,at)
            VALUES(40,'@ymtuanlive',9501,'rate_limit','e','2026-12-14T06:30:00+00:00')", []).unwrap();
        db.execute("INSERT INTO firefox_account_stop_scopes VALUES(40,'x-short')", []).unwrap();
        access_stop_job(&db, "{\"hold\":{\"id\":34}}");
        assert!(reenqueue(&db).is_err(), "车道存活停点必须拒");
    }

    #[test]
    fn access_stop_with_intent_refuses() {
        let db = stop_db();
        access_stop_job(&db, "{\"hold\":{\"id\":34}}");
        db.execute("UPDATE browser_extension_jobs SET intent_at='2026-12-14T05:30:00+00:00' WHERE task=4874", []).unwrap();
        assert!(reenqueue(&db).is_err(), "有提交意图只能对账");
    }

    fn policy_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE browser_extension_postverify_policy(id INTEGER PRIMARY KEY CHECK(id=1),policy TEXT NOT NULL,updated_at TEXT NOT NULL,updated_by TEXT NOT NULL);
            CREATE TABLE browser_extension_preparation_events(job INTEGER NOT NULL PRIMARY KEY,at TEXT NOT NULL,actor TEXT NOT NULL,kind TEXT NOT NULL,detail TEXT);").unwrap();
        db
    }

    #[test]
    fn policy_absent_defaults_strict() {
        let db = policy_db();
        assert_eq!(postverify_policy(&db).ok().unwrap(), "strict");
        assert_eq!(effective_weak_policy(&db, 1).ok().unwrap(), None);
    }

    #[test]
    fn global_weak_pass_lifts_claim_and_reconcile() {
        let db = policy_db();
        db.execute("INSERT INTO browser_extension_postverify_policy VALUES(1,'weak_pass','t','u')", []).unwrap();
        assert_eq!(postverify_policy(&db).ok().unwrap(), "weak_pass");
        assert_eq!(effective_weak_policy(&db, 99).ok().unwrap().as_deref(), Some("weak_pass"));
    }

    #[test]
    fn per_job_grant_survives_strict_global() {
        let db = policy_db();
        // 全局 strict 下逐单留痕的 weak 授权依旧生效:今晚 job 88 的销账语义必须保留。
        db.execute("INSERT INTO browser_extension_preparation_events VALUES(88,'t','u','weak_verification_grant',NULL)", []).unwrap();
        assert_eq!(effective_weak_policy(&db, 88).ok().unwrap().as_deref(), Some("weak_pass"));
        assert_eq!(effective_weak_policy(&db, 89).ok().unwrap(), None);
    }

    fn img_a() -> Vec<u8> { let mut v = vec![0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]; v.extend(0u8..=127); v }
    fn img_b() -> Vec<u8> { let mut v = vec![0xffu8, 0xd8, 0xff, 0xe0]; v.extend(200u8..=255); v.extend(0u8..=99); v }

    fn setup() -> (Connection, String, String, String, String) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE local_media(day TEXT NOT NULL,fact TEXT NOT NULL,id TEXT NOT NULL,mime TEXT NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(day,fact,id));").unwrap();
        let (a, b) = (img_a(), img_b());
        let (ia, ib) = (format!("{:x}", Sha256::digest(&a)), format!("{:x}", Sha256::digest(&b)));
        db.execute("INSERT INTO local_media VALUES('2026-12-05','F-1',?1,'image/png',?2)", rusqlite::params![ia, a]).unwrap();
        db.execute("INSERT INTO local_media VALUES('2026-12-05','F-1',?1,'image/jpeg',?2)", rusqlite::params![ib, b]).unwrap();
        let (ma, mb) = (crate::md5hex::md5hex(&a), crate::md5hex::md5hex(&b));
        (db, ia, ib, ma, mb)
    }

    fn positions(ia: &str, ib: &str, la: usize, lb: usize) -> Vec<Value> {
        vec![
            json!({"position":1,"id":ia,"mime":"image/png","bytes":la,"href":"h1"}),
            json!({"position":2,"id":ib,"mime":"image/jpeg","bytes":lb,"href":"h2"}),
        ]
    }

    fn finality_evidence(ids: &[&str]) -> Value {
        let count = ids.len();
        json!({
            "upload_finalize":{"ready":true,"rounds":1,
                "media_ids":ids.iter().map(|id|json!(id)).collect::<Vec<_>>(),
                "chain_proof":ids.iter().map(|_|json!("upload_chain_md5")).collect::<Vec<_>>()},
            "upload_counts":{"init":count,"append":count,"finalize":count,"other":0,
                "responses":{"200":count*2},"md5_sessions":count,"finalize_count":count},
            "upload_evidence":ids.iter().flat_map(|id|[
                json!({"command":"INIT","url":"/i/media/upload.json?command=INIT&total_bytes=10&media_type=image/png","status":200,"body":"{}"}),
                json!({"command":"FINALIZE","url":format!("/i/media/upload.json?command=FINALIZE&media_id={id}"),"status":200,"body":"{}"})
            ]).collect::<Vec<_>>(),
            "composer_media":{"image_count":count,"image_loaded":true}
        })
    }

    fn merge_json(target: &mut Value, extra: Value) {
        if let (Some(t), Some(x)) = (target.as_object_mut(), extra.as_object()) {
            for (k, v) in x { t.insert(k.clone(), v.clone()); }
        }
    }

    // 两段式后的装版证据形状:媒体 ID/会话不再是提交门,tiles 只带
    // 结构事实与(可选的)会话绑定;服务端提交门只核原图身份与加载事实。
    fn proof(ma: &str, mb: &str, ia: &str, ib: &str, id_a: &str, id_b: &str) -> Value {
        let mut proof=json!({
            "kind":"ordered_original_upload","empty_before_upload":true,"upload_count":1,"upload_error":false,
            "bound_files":[
                {"position":1,"sha256":ia},
                {"position":2,"sha256":ib}
            ],
            "upload_sessions":[
                {"media_id":id_a,"original_md5":ma},
                {"media_id":id_b,"original_md5":mb}
            ],
            "tiles":[
                {"position":1,"proof":"blob_sha","chain":"upload_session_md5","media_id":id_a,"loaded":true,"source_sha256":ia},
                {"position":2,"proof":"blob_sha","chain":"upload_session_md5","media_id":id_b,"loaded":true,"source_sha256":ib}
            ]
        });
        merge_json(&mut proof, finality_evidence(&[id_a, id_b]));
        proof
    }

    const IDA: &str = "2129079278390464512";
    const IDB: &str = "2129079278407241728";

    #[test]
    fn positive_structure_accepted() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        assert!(ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
    }

    #[test]
    fn missing_upload_finality_rejected() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let mut pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr.as_object_mut().unwrap().remove("upload_finalize");
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr),
            "没有 FINALIZE 终局证据的旧形状必须 fail-closed");
    }

    #[test]
    fn composer_media_shape_mismatch_rejected() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let mut pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr["composer_media"]["image_count"] = json!(1);
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
        let mut pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr["composer_media"]["image_loaded"] = json!(false);
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
    }

    #[test]
    fn single_upload_finality_required() {
        let base=json!({"kind":"single_original_upload","source_sha256":"sha",
            "empty_before_upload":true,"upload_count":1,"loaded_count":1,"upload_error":false});
        assert!(!single_upload_evidence(&base,"sha",false),
            "单图缺 upload_finalize/upload_counts/upload_evidence/composer_media 不得落提交意图");
        let mut good=base.clone();
        merge_json(&mut good,finality_evidence(&["901234567890123456"]));
        assert!(single_upload_evidence(&good,"sha",true),"{good}");
    }

    #[test]
    fn missing_sessions_still_accepted() {
        // 媒体复用/零会话的上传也能进提交门:真伪移到发后裁决,
        // 提交门只要求原图身份结构与瓷砖加载事实。
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let mut pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr.as_object_mut().unwrap().remove("upload_sessions");
        for t in pr["tiles"].as_array_mut().unwrap() {
            t["chain"] = Value::Null;
            t["media_id"] = Value::Null;
        }
        assert!(ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
    }

    #[test]
    fn unloaded_tile_rejected() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let mut pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr["tiles"][1]["loaded"] = json!(false);
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
    }

    #[test]
    fn tampered_local_bytes_rejected() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        db.execute("UPDATE local_media SET bytes=?1 WHERE day='2026-12-05' AND fact='F-1' AND id=?2", rusqlite::params![vec![0u8; 64], ia]).unwrap();
        let pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
    }

    #[test]
    fn wrong_mime_rejected() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        let pos_bad = vec![
            json!({"position":1,"id":ia,"mime":"image/jpeg","bytes":la,"href":"h1"}),
            json!({"position":2,"id":ib,"mime":"image/jpeg","bytes":lb,"href":"h2"}),
        ];
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &pos_bad, &pr));
    }

    #[test]
    fn tile_position_mismatch_rejected() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let mut pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr["tiles"][0]["position"] = json!(2);
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
    }

    #[test]
    fn file_sha_mismatch_rejected() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let mut pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr["bound_files"][0]["sha256"] = json!(ib);
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
    }

    #[test]
    fn upload_error_rejected() {
        let (db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let mut pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr["upload_error"] = json!(true);
        assert!(!ordered_upload_evidence(&db, "2026-12-05", "F-1", &positions(&ia, &ib, la, lb), &pr));
    }

    #[test]
    fn session_ids_readback_for_postverify() {
        // 发后强核验的输入:会话绑定在位时逐位读出,缺席位置为 null,
        // 不构成拒绝;形状不合的数字 ID 不落进对照输入。
        let (_db, ia, ib, ma, mb) = setup();
        let la = img_a().len(); let lb = img_b().len();
        let pr = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        let ids = ordered_session_ids(&positions(&ia, &ib, la, lb), &pr);
        assert_eq!(ids, vec![Some(IDA.to_string()), Some(IDB.to_string())]);
        let mut pr2 = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr2["tiles"][0]["media_id"] = json!("HYtk793b0AAL1tj");
        let ids2 = ordered_session_ids(&positions(&ia, &ib, la, lb), &pr2);
        assert_eq!(ids2, vec![None, Some(IDB.to_string())]);
        let mut pr3 = proof(&ma, &mb, &ia, &ib, IDA, IDB);
        pr3["tiles"][0]["chain"] = Value::Null;
        let ids3 = ordered_session_ids(&positions(&ia, &ib, la, lb), &pr3);
        assert_eq!(ids3, vec![None, Some(IDB.to_string())]);
    }

    #[test]
    fn duplicate_image_two_positions_accepted() {
        // 同一张图在同帖占两个位置依旧合法:结构检查只看逐位原图身份。
        let (db, ia, _ib, _ma, _mb) = setup();
        let la = img_a().len();
        let mut pr = json!({
            "kind":"ordered_original_upload","empty_before_upload":true,"upload_count":1,"upload_error":false,
            "bound_files":[{"position":1,"sha256":ia},{"position":2,"sha256":ia}],
            "tiles":[
                {"position":1,"loaded":true,"source_sha256":ia},
                {"position":2,"loaded":true,"source_sha256":ia}
            ]
        });
        merge_json(&mut pr, finality_evidence(&[IDA, IDB]));
        let pos = vec![
            json!({"position":1,"id":ia,"mime":"image/png","bytes":la,"href":"h1"}),
            json!({"position":2,"id":ia,"mime":"image/png","bytes":la,"href":"h2"}),
        ];
        assert!(ordered_upload_evidence(&db, "2026-12-05", "F-1", &pos, &pr));
    }

    #[test]
    fn receipt_cap_trims_diagnostics_not_business_keys() {
        // P0-2:最坏载荷必须进帽——诊断数据分层裁剪,业务锚点与裁剪标注保留。
        let mut r = json!({
            "state":"unknown","reason":"profile_post_not_verified","stage":"published_profile",
            "body":"正文","trace":(0..800).map(|i|json!({"step":"profile_rescan_round","round":i,
                "articles_seen":25-i%20,"at":1700000000000i64})).collect::<Vec<_>>(),
            "scan":{"marks":[{"via":"time"}],"posts":(0..30).map(|i|json!({"text":"x".repeat(900),"idx":i})).collect::<Vec<_>>()},
            "mutation_evidence":{"mutations":(0..5).map(|i|json!({"body":"y".repeat(3000),"request_post_head":"h".repeat(1200),"idx":i})).collect::<Vec<_>>()}
        });
        assert!(r.to_string().len() > RECEIPT_CAP);
        cap_receipt_diagnostics(&mut r);
        assert!(r.to_string().len() <= RECEIPT_CAP, "len={}", r.to_string().len());
        // 业务锚点不动
        assert_eq!(r["reason"], json!("profile_post_not_verified"));
        assert_eq!(r["stage"], json!("published_profile"));
        // 裁剪如实标注
        assert_eq!(r["receipt_cap_mutation_trimmed"], json!(true));
        assert!(r["trace_trimmed_middle"].as_u64().unwrap_or(0) > 0);
        // trace 两端保留
        let trace = r["trace"].as_array().unwrap();
        assert_eq!(trace[0]["step"], json!("profile_rescan_round"));
        assert!(trace.len() <= 32);
    }

    #[test]
    fn receipt_cap_bounds_upload_evidence_without_losing_mutation_id() {
        // issue #350 失败回执必须能落库:upload_evidence 只是诊断,
        // 不许把 receipt 顶出存档帽;mutation 的 tweet_rest_id 仍是
        // status_verify 快速通道身份凭证,裁剪任何诊断都不得吃掉它。
        let mut r = json!({
            "state":"not_submitted","reason":"upload_finalize_unconfirmed","stage":"upload_finalize",
            "upload_counts":{"init":4,"append":80,"finalize":0,"responses":{"200":84}},
            "upload_evidence":(0..24).map(|i|json!({
                "command":if i%3==0{"INIT"}else if i%3==1{"STATUS"}else{"FINALIZE"},
                "url":format!("/i/media/upload.json?command=FINALIZE&media_id={}{}",i,"9".repeat(900)),
                "postData":"p".repeat(900),"status":200,"body":"b".repeat(900)
            })).collect::<Vec<_>>(),
            "mutation_evidence":{"mutations":[
                {"response_status":200,"response_body":"r".repeat(2000),
                 "derived":{"tweet_rest_id":"2130000000000000456"}}
            ]},
            "trace":(0..200).map(|i|json!({"step":"upload_wait","round":i})).collect::<Vec<_>>()
        });
        assert!(r.to_string().len() > RECEIPT_CAP);
        cap_receipt_diagnostics(&mut r);
        assert!(r.to_string().len() <= RECEIPT_CAP, "len={}", r.to_string().len());
        assert_eq!(r["mutation_evidence"]["mutations"][0]["derived"]["tweet_rest_id"],
            json!("2130000000000000456"));
        assert_eq!(r["receipt_cap_upload_trimmed"], json!(true));
        assert!(r["upload_evidence"].as_array().unwrap().len() <= 12);
    }

    #[test]
    fn receipt_cap_small_receipt_untouched() {
        let mut r = json!({"state":"unknown","reason":"x","trace":[{"step":"a"}]});
        let before = r.to_string();
        cap_receipt_diagnostics(&mut r);
        assert_eq!(r.to_string(), before);
        assert!(r["trace_trimmed_middle"].is_null());
    }

    fn rate429(until:&str)->Value {
        json!({"state":"access_stop","reason":"rate_limit","http_status":429,
            "network":{"retry_after":{"time":until}}})
    }

    #[test]
    fn short_rate_limit_defer_returns_queued_and_preserves_auth() {
        let c=stop_db();
        let now=chrono::Utc::now();
        let until=(now+chrono::Duration::seconds(120)).to_rfc3339();
        let receipt=rate429(&until);
        assert!(crate::browser_work::short_rate_limit_defer(&c,1,&receipt,"@ymtuanlive",false,None,now).unwrap().is_some());
        let events:i64=c.query_row("SELECT count(*) FROM browser_extension_preparation_events WHERE job=1 AND kind='rate_defer'",[],|r|r.get(0)).unwrap();
        assert_eq!(events,1);
        assert!(crate::browser_work::held_for(&c,"@ymtuanlive","x-short").unwrap().is_none());
        assert!(crate::browser_work::release_short_rate_limit_stops(&c,now).unwrap()==0);
    }

    #[test]
    fn short_rate_limit_defer_requires_short_future_window() {
        let c=stop_db();
        let now=chrono::Utc::now();
        let old=(now-chrono::Duration::seconds(1)).to_rfc3339();
        let far=(now+chrono::Duration::seconds(601)).to_rfc3339();
        assert!(crate::browser_work::short_rate_limit_defer(&c,1,&rate429(&old),"@ymtuanlive",false,None,now).unwrap().is_none());
        assert!(crate::browser_work::short_rate_limit_defer(&c,1,&rate429(&far),"@ymtuanlive",false,None,now).unwrap().is_none());
        let no_time=json!({"state":"access_stop","reason":"rate_limit","http_status":429});
        assert!(crate::browser_work::short_rate_limit_defer(&c,1,&no_time,"@ymtuanlive",false,None,now).unwrap().is_none());
        assert!(crate::browser_work::short_rate_limit_defer(&c,1,&rate429(&(now+chrono::Duration::seconds(30)).to_rfc3339()),"@ymtuanlive",true,None,now).unwrap().is_none());
    }

    #[test]
    fn short_rate_limit_defer_stops_after_three_attempts() {
        let c=stop_db();
        let now=chrono::Utc::now();
        let until=(now+chrono::Duration::seconds(60)).to_rfc3339();
        let r=rate429(&until);
        for _ in 0..3 { assert!(crate::browser_work::short_rate_limit_defer(&c,7,&r,"@ymtuanlive",false,None,now).unwrap().is_some()); }
        assert!(crate::browser_work::short_rate_limit_defer(&c,7,&r,"@ymtuanlive",false,None,now).unwrap().is_none());
    }

    #[test]
    fn expired_rate_limit_stop_is_invisible_and_swept() {
        let c=stop_db();
        let past=(chrono::Utc::now()-chrono::Duration::seconds(5)).to_rfc3339();
        let future=(chrono::Utc::now()+chrono::Duration::seconds(60)).to_rfc3339();
        c.execute("INSERT INTO firefox_account_stops(number,account,task,reason,evidence,at,not_before)
            VALUES(1,'@ymtuanlive',1,'rate_limit','e',?1,?2)",[&past,&past]).unwrap();
        c.execute("INSERT INTO firefox_account_stop_scopes VALUES(1,'x-short')",[]).unwrap();
        assert!(crate::browser_work::held_for(&c,"@ymtuanlive","x-short").unwrap().is_none());
        assert_eq!(crate::browser_work::release_short_rate_limit_stops(&c,chrono::Utc::now()).unwrap(),1);
        let review:String=c.query_row("SELECT review FROM firefox_account_stops WHERE number=1",[],|r|r.get(0)).unwrap();
        assert_eq!(review,"auto_expired_not_before");
        c.execute("INSERT INTO firefox_account_stops(number,account,task,reason,evidence,at,not_before)
            VALUES(2,'@ymtuanlive',1,'rate_limit','e',?1,?2)",[&past,&future]).unwrap();
        c.execute("INSERT INTO firefox_account_stop_scopes VALUES(2,'x-short')",[]).unwrap();
        assert!(crate::browser_work::held_for(&c,"@ymtuanlive","x-short").unwrap().is_some());
        c.execute("INSERT INTO firefox_account_stops(number,account,task,reason,evidence,at,not_before)
            VALUES(3,'@ymtuanlive',1,'login','e',?1,NULL)", [&past]).unwrap();
        c.execute("INSERT INTO firefox_account_stop_scopes VALUES(3,'x-short')",[]).unwrap();
        assert_eq!(crate::browser_work::held_for(&c,"@ymtuanlive","x-short").unwrap().unwrap()["reason"],"login");
    }

    #[test]
    fn account_rate_limit_burst_skips_defer() {
        let c=stop_db();
        let now=chrono::Utc::now();
        let at=now.to_rfc3339();
        for n in 1..=3 {
            c.execute("INSERT INTO firefox_account_stops(number,account,task,reason,evidence,at,not_before)
                VALUES(?1,'@ymtuanlive',1,'rate_limit','e',?2,NULL)",rusqlite::params![n,&at]).unwrap();
            c.execute("INSERT INTO firefox_account_stop_scopes VALUES(?1,'x-short')",[n]).unwrap();
        }
        let until=(now+chrono::Duration::seconds(30)).to_rfc3339();
        assert!(crate::browser_work::short_rate_limit_defer(&c,9,&rate429(&until),"@ymtuanlive",false,None,now).unwrap().is_none());
    }

    #[test]
    fn finish_rate_limit_defers_without_stop_or_authorization_change() {
        let c=stop_db();
        let now=chrono::Utc::now();
        let until=(now+chrono::Duration::seconds(120)).to_rfc3339();
        let receipt=rate429(&until);
        c.execute("INSERT INTO browser_extension_jobs(id,day,task,actor,rev,purpose,engine,package,state,granted_at,deadline,due_at,claimed_at,lease)
            VALUES(11,'2026-12-19',11,'writer',1,'publish','chrome','{\"body\":\"b\",\"fact\":\"f\",\"revision\":1,\"fingerprint\":\"fp\",\"source_task\":11}','preparing',?1,?1,?1,?1,'lease')",
            [&now.to_rfc3339()]).unwrap();
        let deferred=crate::browser_work::short_rate_limit_defer(&c,11,&receipt,"@ymtuanlive",false,None,now).unwrap();
        assert_eq!(deferred.as_deref(),Some(until.as_str()));
        c.execute("UPDATE browser_extension_jobs SET state='queued',due_at=?1,claimed_at=NULL,lease=NULL,receipt=NULL WHERE id=11",[&until]).unwrap();
        let (state,due,receipt):(String,String,Option<String>)=c.query_row("SELECT state,due_at,receipt FROM browser_extension_jobs WHERE id=11",[],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap();
        assert_eq!(state,"queued");
        assert_eq!(due,until);
        assert!(receipt.is_none());
        let stops:i64=c.query_row("SELECT count(*) FROM firefox_account_stops",[],|r|r.get(0)).unwrap();
        assert_eq!(stops,0);
        let events:i64=c.query_row("SELECT count(*) FROM browser_extension_preparation_events WHERE job=11 AND kind='rate_defer'",[],|r|r.get(0)).unwrap();
        assert_eq!(events,1);
    }

    #[test]
    fn finish_rate_limit_after_three_defers_uses_access_stop() {
        let c=stop_db();
        let now=chrono::Utc::now();
        let until=(now+chrono::Duration::seconds(30)).to_rfc3339();
        let r=rate429(&until);
        for _ in 0..3 {
            assert!(crate::browser_work::short_rate_limit_defer(&c,12,&r,"@ymtuanlive",false,None,now).unwrap().is_some());
        }
        assert!(crate::browser_work::short_rate_limit_defer(&c,12,&r,"@ymtuanlive",false,None,now).unwrap().is_none());
    }

    #[test]
    fn daily_finish_rate_limit_never_defers_or_records_x_short_stop() {
        let c=stop_db();
        let now=chrono::Utc::now();
        let until=(now+chrono::Duration::seconds(60)).to_rfc3339();
        let r=rate429(&until);
        assert!(crate::browser_work::short_rate_limit_defer(&c,13,&r,"@ymtuanlive",true,None,now).unwrap().is_none());
        assert!(crate::browser_work::short_rate_limit_defer(&c,13,&r,"@ymtuanlive",false,Some("intent"),now).unwrap().is_none());
        let stops:i64=c.query_row("SELECT count(*) FROM firefox_account_stops",[],|r|r.get(0)).unwrap();
        assert_eq!(stops,0);
    }

    #[test]
    fn claim_rate_limit_hold_is_time_gated_without_neutralizing_job() {
        let now=chrono::Utc::now();
        let future=Some(json!({"reason":"rate_limit","not_before":(now+chrono::Duration::seconds(60)).to_rfc3339()}));
        let past=Some(json!({"reason":"rate_limit","not_before":(now-chrono::Duration::seconds(1)).to_rfc3339()}));
        assert_eq!(rate_limit_hold_phase(&future,now),(true,false));
        assert_eq!(rate_limit_hold_phase(&past,now),(false,true));
        assert_eq!(rate_limit_hold_phase(&Some(json!({"reason":"login"})),now),(false,false));
        let c=stop_db();
        c.execute("UPDATE browser_extension_jobs SET state='queued',receipt=NULL WHERE id=1",[]).unwrap();
        assert_eq!(c.query_row("SELECT state,receipt FROM browser_extension_jobs WHERE id=1",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?))).unwrap(),("queued".to_owned(),None));
    }

    #[test]
    fn intent_access_stop_stays_unknown_and_records_stop_without_releasing_authorization() {
        let c=stop_db();
        c.execute_batch("CREATE TABLE short_schedule_authorizations(day TEXT,fact TEXT,rev INTEGER,digest TEXT,role_task INTEGER,state TEXT,platform_evidence TEXT);
            INSERT INTO short_schedule_authorizations VALUES('2026-12-19','f',1,'fp',1,'extension_dispatch',NULL);").unwrap();
        let now=chrono::Utc::now();
        let r=rate429(&(now+chrono::Duration::seconds(120)).to_rfc3339());
        crate::browser_work::record_observed_stop(&c,"@ymtuanlive",1,"rate_limit","x-short","short_publish","浏览器扩展",&r).unwrap();
        assert_eq!(stored_finish_state("access_stop",Some("intent"),false,false),"unknown");
        assert_eq!(c.query_row("SELECT state FROM short_schedule_authorizations",[],|r|r.get::<_,String>(0)).unwrap(),"extension_dispatch");
        assert!(crate::browser_work::held_for(&c,"@ymtuanlive","x-short").unwrap().is_some());
    }


    #[tokio::test]
    async fn immediate_finish_confirmed_closes_publish_role_work_once() {
        let (app, _root) = activation_fixture("publish-closeout-finish", "activation-target-test-r162");
        let id = 731_i64;
        let deadline = (chrono::Utc::now() + chrono::Duration::minutes(30)).to_rfc3339();
        let intent = chrono::Utc::now().to_rfc3339();
        activation_insert_job(&app, id, "unknown", Some(intent), deadline);
        let package = json!({
            "body":"即发即确认正文",
            "fact":"f-closeout-finish",
            "revision":1,
            "fingerprint":"fp-closeout-finish",
            "source_task":id
        });
        {
            let c = crate::connection(&app.db).unwrap();
            c.execute(
                "UPDATE browser_extension_jobs SET lease='lease-closeout',package=?2 WHERE id=?1",
                rusqlite::params![id, package.to_string()],
            ).unwrap();
            c.execute("UPDATE role_work SET state='claimed' WHERE id=?1", [id]).unwrap();
        }
        let permalink = "https://x.com/ymtuanlive/status/2197310000000000000";
        let receipt = json!({
            "permalink":permalink,
            "published_at":chrono::Utc::now().to_rfc3339(),
            "body":"即发即确认正文",
            "account":super::ACCOUNT,
            "image_count":0
        });
        let out = super::apply(
            axum::extract::State(app.clone()),
            crate::finish_entry_tests::host_headers(),
            axum::Json(json!({
                "action":"finish",
                "id":id,
                "lease":"lease-closeout",
                "state":"confirmed",
                "receipt":receipt
            })),
        ).await.unwrap().0;
        assert_eq!(out["state"], json!("confirmed"), "{out}");
        let c = crate::connection(&app.db).unwrap();
        let (state, result, artifact): (String, String, String) = c.query_row(
            "SELECT state,result,artifact FROM role_work WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        ).unwrap();
        assert_eq!((state, result, artifact), ("received".to_owned(), "已发布".to_owned(), permalink.to_owned()));
        let receives: i64 = c.query_row(
            "SELECT COUNT(*) FROM role_work_events WHERE task_id=?1 AND action='receive' AND actor='workbench'",
            [id],
            |r| r.get(0),
        ).unwrap();
        assert_eq!(receives, 1);
    }

    #[test]
    fn scan_preconfirmed_exemption_requires_scan_evidence() {
        let scan=json!({"settled_by":"read_scan_verify",
            "permalink":"https://x.com/ymtuanlive/status/2132256902713315577",
            "published_at":"2026-12-13T23:30:35.000Z"}).to_string();
        assert!(scan_preconfirmed_evidence("confirmed",true,Some(&scan)));
        // 非 confirmed 终态一律不豁免
        for state in ["preparing","unknown","not_submitted","published_deleted",
            "published_unverified_delete_failed","failed","access_stop"] {
            assert!(!scan_preconfirmed_evidence(state,true,Some(&scan)),"{state} 不得豁免");
        }
        assert!(!scan_preconfirmed_evidence("confirmed",false,Some(&scan)),"非每日单不豁免");
        // 确认来源不是扫描的不豁免:手工对账、原 finish 落账都不在豁免范围
        for by in ["manual_reconcile","first_finish","",""] {
            let other=json!({"settled_by":by,"permalink":"https://x.com/ymtuanlive/status/2132256902713315577",
                "published_at":"2026-12-13T23:30:35.000Z"}).to_string();
            assert!(!scan_preconfirmed_evidence("confirmed",true,Some(&other)),"{by} 来源不豁免");
        }
        // 无有效同链接或无发布时刻的不豁免
        let bad_url=json!({"settled_by":"read_scan_verify","permalink":"https://x.com/other/status/2132256902713315577",
            "published_at":"2026-12-13T23:30:35.000Z"}).to_string();
        assert!(!scan_preconfirmed_evidence("confirmed",true,Some(&bad_url)));
        let no_time=json!({"settled_by":"read_scan_verify","permalink":"https://x.com/ymtuanlive/status/2132256902713315577"}).to_string();
        assert!(!scan_preconfirmed_evidence("confirmed",true,Some(&no_time)));
        assert!(!scan_preconfirmed_evidence("confirmed",true,None),"无存执不豁免");
        assert!(!scan_preconfirmed_evidence("confirmed",true,Some("not json")),"坏存执不豁免");
    }
}

#[cfg(test)]
mod short_delivery_tests {
    use super::*;
    use crate::layout::{self, Layout};
    use crate::article_delivery::signed_assignment;
    use sha2::Sha256;

    fn signed() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        layout::schema(&db).unwrap();
        db.execute_batch("
            CREATE TABLE draft_versions(day,fact,channel,rev,title,body,PRIMARY KEY(day,fact,channel,rev));
            INSERT INTO draft_versions VALUES('day','D-1','x',2,'title','body');
            CREATE TABLE draft_reviews(day,fact,channel,rev,decision);
            INSERT INTO draft_reviews VALUES('day','D-1','x',2,'approved');
            CREATE TABLE role_work(id,day,fact,kind,assignee,request_key,artifact);
            INSERT INTO role_work VALUES(1,'day','D-1','short','writer','writing:WH-1:delivery',''),
                (2,'day','D-1','publish','editor','writing:WH-1:publish','WH-1');
            CREATE TABLE role_work_packages(task_id,seq,day,fact,channel,rev,received_by,received_at);
            INSERT INTO role_work_packages VALUES(1,1,'day','D-1','x',2,'editor','now');
        ").unwrap();
        db
    }

    #[test]
    fn missing_images_keep_assignment() {
        let db = signed();
        let error = frozen_short_package(&db, "day", 2, "editor").unwrap_err();
        assert!(error.1.contains("实配 0"));
        assert_eq!(signed_assignment(&db,"day",2,"editor","x","short").unwrap(),
            Some((1,1,"D-1".into(),2)));
    }

    #[test]
    fn attachment_order_and_minimum() {
        let db = signed();
        let ids: Vec<_> = [
            include_bytes!("../desktop/icons/icon-48.png").as_slice(),
            include_bytes!("../desktop/icons/icon-16.png").as_slice(),
            include_bytes!("../desktop/icons/icon-32.png").as_slice(),
        ].into_iter().map(|bytes| {
            let id = format!("{:x}", Sha256::digest(&bytes));
            db.execute("INSERT INTO local_media VALUES('day','D-1',?1,'image/png',?2)",
                rusqlite::params![id,bytes]).unwrap();
            id
        }).collect();
        let old = serde_json::from_value(json!({"cover":null,"images":[],"min_images":3})).unwrap();
        let input = Layout::from_short_attachments(&json!(ids)).unwrap();
        let layout = Layout::resolve(&db,"day","D-1","x",Some(&input),old,"body").unwrap();
        layout.save(&db,"day","D-1","x",2).unwrap();
        let pack = frozen_short_package(&db,"day",2,"editor").unwrap();
        assert_eq!(pack["source_task"],1);
        assert_eq!(pack["revision"],2);
        assert_eq!(pack["images"].as_array().unwrap().len(),3);
        for (i,id) in ids.iter().enumerate() {
            assert_eq!(pack["images"][i]["id"],id.as_str());
            assert_eq!(pack["images"][i]["position"],i+1);
        }
        assert_eq!(layout.min_images(),Some(3));
        let input = Layout::from_short_attachments(&json!([ids[0]])).unwrap();
        let short = Layout::resolve(&db,"day","D-1","x",Some(&input),layout,"body").unwrap();
        db.execute_batch("INSERT INTO draft_versions VALUES('day','D-1','x',3,'title','body');
            INSERT INTO draft_reviews VALUES('day','D-1','x',3,'approved');
            UPDATE role_work_packages SET rev=3;").unwrap();
        short.save(&db,"day","D-1","x",3).unwrap();
        let error = frozen_short_package(&db,"day",2,"editor").unwrap_err();
        assert!(error.1.contains("至少 3 张图，实配 1 张"));
    }
}
