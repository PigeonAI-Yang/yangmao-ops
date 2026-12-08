use crate::{invalid,ApiResult,App};
use axum::{extract::{Path,Query,State},http::{header,HeaderMap,StatusCode},response::{IntoResponse,Response},Json};
use rusqlite::{params,Connection,OptionalExtension,Transaction,TransactionBehavior};
use serde_json::{json,Value};
use std::sync::Arc;

// ===== X 长文 · 日常 Chrome 传输窄入口 =====
// 本模块是已配对扩展与工作台长文账本之间的唯一通道。它不推断授权：
// 能办什么动作完全由 article_workbench_receipts（装版账本）与
// x_local_dispatch（本机排期账）里已有的事实推导——装版是人办的
// prepare_layout，排期是人办的 schedule，本模块只把这些已授权动作的
// 浏览器执行面递给扩展，并把执行结果记账。配对令牌只能走到这里能
// 拿到的动作；计划建稿、排期、角色放行这些授权步骤不在这条通道上。

const ACCOUNT:&str="@ymtuanlive";
const PROFILE:&str="https://x.com/ymtuanlive";
const EDITOR:&str="https://x.com/compose/articles/edit/";
const LANE:&str="x-article";
const CAPABILITY:&str="article-transport-v1";
const READBACK_HEAD_START_SECONDS:i64=60;
const LAYOUT_RESUME_CAPABILITY:&str="article-inline-slot-v1";
const PERSISTED_CHECKPOINT_CAPABILITY:&str="article-stream-persisted-side-v3";
const STREAM_CHECKPOINT_CAPABILITY:&str="article-stream-saved-checkpoint-v1";
const STREAM_VISUAL_MEDIA_CAPABILITY:&str="article-stream-visual-media-v1";
const SAVED_EDITOR_HYDRATION_CAPABILITY:&str="article-stream-editor-hydration-v1";
const SAVED_MEDIA_VISIBILITY_CAPABILITY:&str="article-stream-visible-media-v1";
const STREAM_PERSISTENCE_CAPABILITY:&str="article-stream-persistence-v1";
const PICKER_RECHECK_CAPABILITY:&str="article-inline-picker-binding-v1";
const PICKER_RESUME_CAPABILITY:&str="article-inline-picker-resume-v1";
const STREAM_RESUME_CAPABILITY:&str="article-markdown-stream-resume-v1";
const SLOT_REPAIR_CAPABILITY:&str="article-editor-slot-once-v1";

fn no(m:&str)->crate::ApiError{invalid(StatusCode::CONFLICT,m)}
fn sql(e:rusqlite::Error)->crate::ApiError{invalid(StatusCode::INTERNAL_SERVER_ERROR,&format!("本地记录读取或写入失败:{e}"))}

fn has_column(c:&Connection,table:&str,name:&str)->rusqlite::Result<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        params![table,name],|r|r.get(0))
}

pub(crate) fn schema(c:&Connection)->anyhow::Result<()>{
    c.execute_batch("CREATE TABLE IF NOT EXISTS article_transport_runs(
      operation TEXT NOT NULL,action TEXT NOT NULL,attempt INTEGER NOT NULL DEFAULT 1,
      task INTEGER,offered_at TEXT NOT NULL,finished_at TEXT,result TEXT,PRIMARY KEY(operation,action,attempt));
      CREATE TABLE IF NOT EXISTS article_transport_driver(
        id INTEGER PRIMARY KEY CHECK(id=1),version TEXT NOT NULL,last_seen_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS article_public_readback_requests(
        operation TEXT PRIMARY KEY,task INTEGER NOT NULL,url TEXT NOT NULL,
        requested_by TEXT NOT NULL,requested_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS article_readonly_rechecks(
        operation TEXT NOT NULL,action TEXT NOT NULL,task INTEGER NOT NULL,actor TEXT NOT NULL,
        day TEXT NOT NULL,asked_at TEXT NOT NULL,expires_at TEXT NOT NULL,result TEXT,attempt INTEGER,
        PRIMARY KEY(operation,action));
      CREATE TABLE IF NOT EXISTS article_layout_resumes(
        operation TEXT PRIMARY KEY,task INTEGER NOT NULL UNIQUE,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,after_block INTEGER NOT NULL,
        asked_at TEXT NOT NULL,expires_at TEXT NOT NULL,attempt INTEGER,finished_at TEXT);
      CREATE TABLE IF NOT EXISTS article_saved_media_readbacks(
        operation TEXT PRIMARY KEY,task INTEGER NOT NULL UNIQUE,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,after_block INTEGER NOT NULL,
        asked_at TEXT NOT NULL,expires_at TEXT NOT NULL,attempt INTEGER,finished_at TEXT);
      CREATE TABLE IF NOT EXISTS article_picker_resumes(
        operation TEXT PRIMARY KEY,task INTEGER NOT NULL UNIQUE,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,anchor INTEGER NOT NULL,
        tab INTEGER NOT NULL,window INTEGER NOT NULL,document TEXT NOT NULL,
        expires_at TEXT NOT NULL,attempt INTEGER,finished_at TEXT);
      CREATE TABLE IF NOT EXISTS article_picker_binding_rechecks(
        operation TEXT PRIMARY KEY,task INTEGER NOT NULL UNIQUE,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,anchor INTEGER NOT NULL,
        tab INTEGER NOT NULL,window INTEGER NOT NULL,document TEXT NOT NULL,
        expires_at TEXT NOT NULL,attempt INTEGER,finished_at TEXT);
      CREATE TABLE IF NOT EXISTS article_stream_persisted_resumes(
        operation TEXT PRIMARY KEY,task INTEGER NOT NULL UNIQUE,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,anchor INTEGER NOT NULL,
        source_sha TEXT NOT NULL,original_document TEXT NOT NULL,
        expires_at TEXT NOT NULL,attempt INTEGER,finished_at TEXT);
      CREATE TABLE IF NOT EXISTS article_stream_visual_resumes(
        operation TEXT PRIMARY KEY,task INTEGER NOT NULL UNIQUE,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,anchor INTEGER NOT NULL,
        source_sha TEXT NOT NULL,original_document TEXT NOT NULL,
        expires_at TEXT NOT NULL,attempt INTEGER,finished_at TEXT);
      CREATE TABLE IF NOT EXISTS article_stream_checkpoint_resumes(
        operation TEXT NOT NULL,task INTEGER NOT NULL,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,anchor INTEGER NOT NULL,
        prior_attempt INTEGER NOT NULL,source_sha TEXT NOT NULL,original_document TEXT NOT NULL,
        original_tab INTEGER NOT NULL,original_window INTEGER NOT NULL,allow_missing_once INTEGER NOT NULL,
        expires_at TEXT NOT NULL,attempt INTEGER,finished_at TEXT,
        PRIMARY KEY(operation,anchor), UNIQUE(operation,prior_attempt));
      CREATE TABLE IF NOT EXISTS article_stream_persisted_side_resumes(
        operation TEXT NOT NULL,task INTEGER NOT NULL,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,anchor INTEGER NOT NULL,
        prior_attempt INTEGER NOT NULL,source_sha TEXT NOT NULL,original_document TEXT NOT NULL,
        original_tab INTEGER NOT NULL,original_window INTEGER NOT NULL,allow_missing_once INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,attempt INTEGER,finished_at TEXT,
        PRIMARY KEY(operation,anchor), UNIQUE(operation,prior_attempt));
      CREATE TABLE IF NOT EXISTS article_editor_slot_repairs(
        operation TEXT PRIMARY KEY,task INTEGER NOT NULL UNIQUE,day TEXT NOT NULL,actor TEXT NOT NULL,
        editor TEXT NOT NULL,revision INTEGER NOT NULL,fingerprint TEXT NOT NULL,cover_id TEXT NOT NULL,
        asked_at TEXT NOT NULL,expires_at TEXT NOT NULL,insert_intent_at TEXT,document_id TEXT);")?;
    let tx=Transaction::new_unchecked(c,TransactionBehavior::Immediate)?;
    if !has_column(&tx,"article_transport_runs","task")?{
        // Historical runs without a known owner remain unreadable for execution.
        tx.execute("ALTER TABLE article_transport_runs ADD COLUMN task INTEGER",[])?;
    }
    if !has_column(&tx,"article_transport_runs","attempt")?{
        tx.execute_batch("CREATE TABLE article_transport_runs_v2(
            operation TEXT NOT NULL,action TEXT NOT NULL,attempt INTEGER NOT NULL DEFAULT 1,
            task INTEGER,offered_at TEXT NOT NULL,finished_at TEXT,result TEXT,PRIMARY KEY(operation,action,attempt));
          INSERT INTO article_transport_runs_v2(operation,action,attempt,task,offered_at,finished_at,result)
            SELECT operation,action,1,task,offered_at,finished_at,result FROM article_transport_runs;
          DROP TABLE article_transport_runs;
          ALTER TABLE article_transport_runs_v2 RENAME TO article_transport_runs;")?;
    }
    if !has_column(&tx,"article_public_readback_requests","requested_by")?{
        // Older requests record the link and time, but not the person who requested it.
        tx.execute("ALTER TABLE article_public_readback_requests ADD COLUMN requested_by TEXT",[])?;
    }
    if !has_column(&tx,"article_readonly_rechecks","attempt")?{
        tx.execute("ALTER TABLE article_readonly_rechecks ADD COLUMN attempt INTEGER",[])?;
    }
    if !has_column(&tx,"article_readonly_rechecks","after_slot_repair_at")?{
        tx.execute("ALTER TABLE article_readonly_rechecks ADD COLUMN after_slot_repair_at TEXT",[])?;
    }
    for name in ["readback_attempt","readback_finished_at","hydration_attempt","hydration_finished_at"]{
        if !has_column(&tx,"article_stream_persisted_resumes",name)?{
            let ty=if name.ends_with("_attempt"){"INTEGER"}else{"TEXT"};
            tx.execute(&format!("ALTER TABLE article_stream_persisted_resumes ADD COLUMN {name} {ty}"),[])?;
        }
    }
    tx.commit()?;
    Ok(())
}

fn layout_grant_table(attempt:i64)->&'static str{
    match attempt {8=>"article_stream_visual_resumes",5..=7=>"article_stream_persisted_resumes",4=>"article_picker_binding_rechecks",3=>"article_picker_resumes",_=>"article_layout_resumes"}
}
fn layout_grant_fields(attempt:i64)->(&'static str,&'static str){
    match attempt{
      7=>("hydration_attempt","hydration_finished_at"),
      6=>("readback_attempt","readback_finished_at"),
      _=>("attempt","finished_at"),
    }
}
fn readonly_action(action:&str)->bool{
    matches!(action,"private_preview"|"reopen_draft"|"observe_public"|"editor_snapshot"|"editor_snapshot_ordered")
}

pub(crate) fn finish_recheck(c:&Connection,task:i64,operation:&str,action:&str,attempt:i64,at:&str)->ApiResult<()>{
    if action=="layout"&&attempt>1{
        for table in ["article_stream_checkpoint_resumes","article_stream_persisted_side_resumes","article_saved_media_readbacks"]{
            c.execute(&format!("UPDATE {table} SET finished_at=?4
                WHERE task=?1 AND operation=?2 AND attempt=?3 AND finished_at IS NULL"),
                params![task,operation,attempt,at]).map_err(sql)?;
        }
        let table=layout_grant_table(attempt);
        let (claim,finished)=layout_grant_fields(attempt);
        c.execute(&format!("UPDATE {table} SET {finished}=?4
            WHERE task=?1 AND operation=?2 AND {claim}=?3 AND {finished} IS NULL"),
            params![task,operation,attempt,at]).map_err(sql)?;
    }
    if readonly_action(action){
        c.execute("UPDATE article_readonly_rechecks SET result=?5
            WHERE task=?1 AND operation=?2 AND action=?3 AND attempt=?4 AND result IS NULL",
            params![task,operation,action,attempt,at]).map_err(sql)?;
    }
    Ok(())
}

pub(crate) fn reject_readback(c:&Connection,task:i64,operation:&str,action:&str,attempt:i64,reason:&str,evidence:&Value)->ApiResult<()>{
    let at=chrono::Utc::now().to_rfc3339();
    let result=json!({"status":"not_completed","reason":reason,"server_rejected":true,"evidence":evidence}).to_string();
    if c.execute("UPDATE article_transport_runs SET finished_at=?5,result=?6
        WHERE task=?1 AND operation=?2 AND action=?3 AND attempt=?4 AND finished_at IS NULL",
        params![task,operation,action,attempt,at,result]).map_err(sql)?!=1{
        return Err(no("本次尝试已交回，不能覆盖原回执"));
    }
    finish_recheck(c,task,operation,action,attempt,&at)
}

pub(crate) fn plan_recheck(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,action:&str)->ApiResult<()>{
    if !readonly_action(action){return Err(no("只读续核仅适用于原稿快照、私有预览、重开草稿或原帖身份核对"));}
    let now=chrono::Utc::now();
    let at=now.to_rfc3339();
    let any_stop:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
        WHERE operation=?1 AND task=?2 AND json_extract(result,'$.status')='access_stop')",
        params![operation,task],|r|r.get(0)).map_err(sql)?;
    if any_stop{return Err(no("这次原稿办理已有访问停点，不能续核"));}

    let grant:Option<(Option<i64>,bool,bool)>=c.query_row("SELECT attempt,result IS NULL,
        julianday(expires_at)>julianday(?5) FROM article_readonly_rechecks
        WHERE task=?1 AND operation=?2 AND action=?3 AND actor=?4",
        params![task,operation,action,actor,at],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))
        .optional().map_err(sql)?;
    if matches!(action,"editor_snapshot"|"editor_snapshot_ordered")&&grant.is_some(){
        // 装版推进后原快照证据已失效（内容、图片与装版台账都可能变化）。
        // 仅在满足全部条件时允许按同一操作重登记一次新快照：
        // 旧授权已消费（非在办、非未领取）、对应快照回执已结案，
        // 且快照结案之后确有新的装版尝试——否则证据形状未变，重复登记没有依据。
        if action=="editor_snapshot"{
            if let Some((Some(n),false,_))=grant{
                let progressed:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs s
                    JOIN article_transport_runs l ON l.task=s.task AND l.operation=s.operation AND l.action='layout'
                    WHERE s.task=?1 AND s.operation=?2 AND s.action='editor_snapshot' AND s.attempt=?3
                      AND s.finished_at IS NOT NULL AND l.finished_at IS NOT NULL
                      AND julianday(l.finished_at)>julianday(s.finished_at))",
                    params![task,operation,n],|r|r.get(0)).map_err(sql)?;
                if !progressed{
                    return Err(no("旧快照回执之后没有新的装版办理，证据形状未变，不再重派"));
                }
            }
            // 授权未消费（从未派发、或派发后未结案即过期）不按「已登记」拒绝：
            // 新鲜授权下方幂等返回，过期授权从未取得任何证据，必须允许重新签发，
            // 否则授权一旦过期未领即成永久死锁。
        }else{
            return Err(no("原稿这类只读核对已登记过，保留原记录"));
        }
    }
    if action=="editor_snapshot_ordered"{
        let original:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
           WHERE task=?1 AND operation=?2 AND action='editor_snapshot' AND attempt=1 AND finished_at IS NOT NULL
             AND json_extract(result,'$.status')='editor_snapshot_observed'
             AND json_extract(result,'$.evidence.title_matches')=1
             AND ((json_extract(result,'$.evidence.text_matches')=1
               AND json_extract(result,'$.evidence.after_3.anchor_in_model')=1
               AND json_type(result,'$.evidence.after_3.ordered_model') IS NULL)
               OR (json_extract(result,'$.evidence.text_difference.clause')='additional_redirect'
               AND json_type(result,'$.evidence.text_difference.detail') IS NULL
               AND json_extract(result,'$.evidence.expected_blocks')=json_extract(result,'$.evidence.observed_blocks')) ))",
           params![task,operation],|r|r.get(0)).map_err(sql)?;
        if !original{return Err(no("只为一次已结、原稿相符但缺模型顺序的只读回执补核")); }
    }
    if action=="observe_public"{
        if let Some((_,pending,fresh))=grant{
            return if pending&&fresh {Ok(())} else {Err(no("原帖只读续核已用或已过期，保留本次回执"))};
        }
        if !requested_public_url(c,task,operation)?.as_deref().is_some_and(valid_public_url){
            return Err(no("原单未登记可续核的原帖链接"));
        }
        let previous_identity_failure:bool=c.query_row("SELECT count(*)=1 AND coalesce(sum(
            CASE WHEN attempt=1 AND finished_at IS NOT NULL AND json_extract(result,'$.status')='not_completed'
                AND json_extract(result,'$.reason')='public_identity_unconfirmed' THEN 1 ELSE 0 END),0)=1
            FROM article_transport_runs WHERE task=?1 AND operation=?2 AND action='observe_public'",
            params![task,operation],|r|r.get(0)).map_err(sql)?;
        if !previous_identity_failure{return Err(no("只可为已登记原帖且上次明确未核实身份的原单续核一次"));}
    }
    if let Some((attempt,true,fresh))=grant{
        if fresh{return Ok(());}
        if let Some(n)=attempt{
            c.execute("UPDATE article_transport_runs SET finished_at=?5,result=?6
                WHERE task=?1 AND operation=?2 AND action=?3 AND attempt=?4 AND finished_at IS NULL",
                params![task,operation,action,n,at,json!({"status":"not_completed","reason":"readonly_grant_expired"}).to_string()])
                .map_err(sql)?;
        }
    }
    let inflight:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
        WHERE task=?1 AND operation=?2 AND action=?3 AND finished_at IS NULL)",
        params![task,operation,action],|r|r.get(0)).map_err(sql)?;
    if inflight{return Err(no("该相位已有在办派发，无需重复授权"));}
    c.execute("INSERT INTO article_readonly_rechecks(operation,action,task,actor,day,asked_at,expires_at,result,attempt)
        VALUES(?1,?2,?3,?4,?5,?6,?7,NULL,NULL)
        ON CONFLICT(operation,action) DO UPDATE SET asked_at=excluded.asked_at,
            expires_at=excluded.expires_at,result=NULL,attempt=NULL
        WHERE article_readonly_rechecks.task=excluded.task AND article_readonly_rechecks.actor=excluded.actor
            AND article_readonly_rechecks.day=excluded.day",
        params![operation,action,task,actor,day,at,(now+chrono::Duration::minutes(10)).to_rfc3339()])
        .and_then(|n|if n==1 {Ok(n)} else {Err(rusqlite::Error::QueryReturnedNoRows)}).map_err(sql)?;
    crate::browser_work::event(c,task,"article-readonly-recheck-request",
        &json!({"operation":operation,"action":action,"actor":actor,"requested_at":at}).to_string())
}

fn stream_resume_state(c:&Connection,task:i64,operation:&str,editor:&str,revision:i64,fingerprint:&str,after:usize)->ApiResult<Option<&'static str>>{
    let raw:Option<String>=c.query_row("SELECT result FROM article_transport_runs WHERE task=?1 AND operation=?2
        AND action='editor_snapshot' AND attempt=1 AND finished_at IS NOT NULL",params![task,operation],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let Some(v)=raw.and_then(|r|serde_json::from_str::<Value>(&r).ok())else{return Ok(None)};
    let e=&v["evidence"];
    if v["status"]!="editor_snapshot_observed"||e["editor"]!=editor||e["account"]!=ACCOUNT||e["revision"]!=revision||e["fingerprint"]!=fingerprint||
       e["cover_known"]!=true||e["cover_count"]!=0||e["inline_count"]!=0||e["journal_inline_count"]!=0||
       e["journal_pending"]!=format!("stream_media:{after}")||!e["document_id"].is_string()||e["reads"].as_u64().unwrap_or(0)<2{
        return Ok(None);
    }
    let difference=&e["text_difference"];
    if e["title_present"]==false&&e["observed_blocks"]==0&&difference["clause"]=="body_text"&&difference["block"]==1{
        return Ok(Some("empty"));
    }
    Ok((e["title_matches"]==true&&e["observed_blocks"]==after&&difference["clause"]=="body_text"&&
        difference["block"]==after+1).then_some("prefix"))
}

// Grant only a conditional continuation. The paired editor must verify the current
// text, link targets and every frozen image before its single cover upload.
fn saved_body_evidence(c:&Connection,task:i64,op:&str,editor:&str,pack:&crate::article_delivery::Pack)->ApiResult<bool>{
    let raw:Option<String>=c.query_row("SELECT result FROM article_transport_runs
        WHERE task=?1 AND operation=?2 AND action='editor_snapshot_ordered' AND attempt=1 AND finished_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM firefox_article_cover_attempt WHERE task=?1)",
        params![task,op],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let Some(v)=raw.and_then(|s|serde_json::from_str::<Value>(&s).ok())else{return Ok(false)};
    let e=&v["evidence"];
    let images=e["inline"].as_array();
    let detail=&e["text_difference"]["detail"];
    let domain_detail=(|| {
        let label=detail["label"].as_str()?;
        let href=detail["href"].as_str()?;
        let index=detail["block"].as_u64()?.checked_sub(1)?;
        let block=pack.blocks.get(usize::try_from(index).ok()?)?;
        let text=block.text.encode_utf16().collect::<Vec<_>>();
        let start=usize::try_from(detail["start"].as_u64()?).ok()?;
        let end=usize::try_from(detail["end"].as_u64()?).ok()?;
        Some(detail["block"]==e["text_difference"]["block"] && String::from_utf16(text.get(start..end)?).ok()?==label &&
            crate::browser_work::article_workbench::literal_domain_link(label,href))
    })()==Some(true);
    let body_seen=e["text_matches"]==true || (e["text_difference"]["clause"]=="additional_redirect" && domain_detail);
    Ok(v["status"]=="editor_snapshot_observed" && e["editor"]==editor && e["account"]==ACCOUNT &&
        e["revision"]==pack.revision && e["fingerprint"]==pack.fingerprint && e["title_matches"]==true &&
        e["expected_blocks"]==pack.blocks.len() && e["observed_blocks"]==pack.blocks.len() && body_seen &&
        e["cover_known"]==true && e["cover_count"]==0 && e["journal_cover_id"].is_null() &&
        e["journal_pending"]==format!("stream_paste:{}",pack.blocks.len()) &&
        e["inline_count"]==pack.images.len() && e["journal_inline_count"]==pack.images.len() &&
        images.is_some_and(|xs|xs.len()==pack.images.len()&&xs.iter().zip(&pack.images)
            .all(|(m,img)|m["loaded"]==true&&m["id"].as_str().is_some_and(|id|!id.is_empty())&&m["after"]==img.after)))
}

pub(crate) fn plan_layout_resume(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack,saved_body:bool)->ApiResult<()>{
    if !crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor) ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)?{
        return Err(no("只能为仍绑定原草稿、未装版且未放行的本单登记续办"));
    }
    let previous:Option<String>=c.query_row("SELECT result FROM article_transport_runs
        WHERE task=?1 AND operation=?2 AND action='layout' AND attempt=1 AND finished_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE task=?1 AND (finished_at IS NULL OR json_extract(result,'$.status')='access_stop'
              OR (operation=?2 AND action='layout' AND attempt<>1)))",
        params![task,operation],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let previous=previous.and_then(|s|serde_json::from_str::<Value>(&s).ok()).unwrap_or_default();
    let phase=previous["phase"].as_str().unwrap_or("");
    let stream=pack.markdown_stream&&previous["reason"]=="article_stream_tail_unconfirmed";
    let (after,mode)=if saved_body {
        let n=pack.blocks.len();
        if !pack.markdown_stream || !saved_body_evidence(c,task,operation,editor,pack)? ||
           phase!=format!("stream_paste:{n}") || previous["reason"]!="article_readback_unconfirmed" ||
           previous["status"]!="not_completed" || previous["intent_confirmed"]!=false {
            return Err(no("原单缺少末段已存且封面未办的核对证据"));
        }
        (n,Some("saved_body_cover"))
    } else {
        let after=phase.strip_prefix(if stream{"stream_media:"}else{"inline:"}).and_then(|s|s.parse::<usize>().ok());
        let Some(after)=after.filter(|after|previous["status"]=="not_completed"&&previous["intent_confirmed"]==false&&
            if stream{pack.images.first().is_some_and(|img|img.after==*after)}else{
                previous["reason"]=="enter_needed"&&pack.images.iter().any(|image|image.after==*after)})else{
            return Err(no("首次装版回执不能证明停在已审图位的文件选择之前"));
        };
        let mode=if stream{
            let media_attempted:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM firefox_article_cover_attempt WHERE task=?1
              UNION ALL SELECT 1 FROM firefox_article_inline_attempt WHERE task=?1)",[task],|r|r.get(0)).map_err(sql)?;
            if media_attempted{return Err(no("首图前的续办不能覆盖媒体尝试"));}
            Some(stream_resume_state(c,task,operation,editor,pack.revision,&pack.fingerprint,after)?
                .ok_or_else(||no("须先只读证实同一原稿仍为空或恰好保存了首图前的审定正文，未授权续写"))?)
        }else{None};
        (after,mode)
    };
    let now=chrono::Utc::now();
    let at=now.to_rfc3339();
    let expires=(now+chrono::Duration::minutes(10)).to_rfc3339();
    if c.execute("INSERT OR IGNORE INTO article_layout_resumes(operation,task,day,actor,editor,revision,
        fingerprint,after_block,asked_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![operation,task,day,actor,editor,pack.revision,pack.fingerprint,after as i64,at,expires]).map_err(sql)?!=1{
        return Err(no("同一原单的装版续办已登记；保留原回执，不重复派发"));
    }
    crate::browser_work::event(c,task,"article-layout-resume-request",
        &json!({"operation":operation,"actor":actor,"revision":pack.revision,"editor":editor,
            "after":after,"expected_attempt":1,"stream_state":mode,"expires_at":expires}).to_string())
}

pub(crate) fn plan_saved_media_or_cover(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack)->ApiResult<()>{
    // 形状分流只信库内回执：第二棒已结（无论成败）说明链条已越过封面，按已存媒体核对走；
    // 否则只有首次装版停在封面持久化断点这一种可受理形状。
    let second:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
        WHERE task=?1 AND operation=?2 AND action='layout' AND attempt=2 AND finished_at IS NOT NULL)",
        params![task,operation],|r|r.get(0)).map_err(sql)?;
    if second{
        plan_saved_media_readback(c,day,task,actor,operation,editor,pack)
    }else{
        plan_saved_cover_finalize(c,day,task,actor,operation,editor,pack)
    }
}

fn plan_saved_media_readback(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack)->ApiResult<()>{
    if !pack.markdown_stream || !crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
        return Err(no("须在仍绑定的原稿上核对已存封面"));
    }
    let at=chrono::Utc::now();
    let expires=(at+chrono::Duration::minutes(10)).to_rfc3339();
    let changed=c.execute("INSERT OR IGNORE INTO article_saved_media_readbacks
        (operation,task,day,actor,editor,revision,fingerprint,after_block,asked_at,expires_at)
        SELECT g.operation,g.task,g.day,g.actor,g.editor,g.revision,g.fingerprint,g.after_block,?8,?9
        FROM article_layout_resumes g JOIN article_transport_runs r ON r.task=g.task AND r.operation=g.operation
        WHERE g.task=?1 AND g.operation=?2 AND g.day=?3 AND g.actor=?4 AND g.editor=?5 AND g.revision=?6 AND g.fingerprint=?7
          AND g.attempt=2 AND g.finished_at IS NOT NULL AND g.after_block=?10
          AND r.action='layout' AND r.attempt=2 AND r.finished_at IS NOT NULL
          AND json_extract(r.result,'$.status')='not_completed' AND json_extract(r.result,'$.intent_confirmed')=0
          AND json_extract(r.result,'$.phase')='final_verify' AND json_extract(r.result,'$.reason')='article_canonical_preview_unconfirmed'
          AND json_extract(r.result,'$.evidence.preview_only')=1 AND json_extract(r.result,'$.evidence.media.cover_expected')=1
          AND json_extract(r.result,'$.evidence.media.inline_ready')=?11 AND json_extract(r.result,'$.evidence.media.inline_expected')=?11
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs x WHERE x.task=g.task AND
            (x.finished_at IS NULL OR json_extract(x.result,'$.status')='access_stop' OR (x.operation=g.operation AND x.action='layout' AND x.attempt>2)))",
        params![task,operation,day,actor,editor,pack.revision,pack.fingerprint,at.to_rfc3339(),expires,pack.blocks.len() as i64,pack.images.len() as i64]).map_err(sql)?;
    if changed!=1{return Err(no("须有原稿私有预览媒体核对断点，且只能登记一次"))}
    crate::browser_work::event(c,task,"article-saved-media-readback-request",
      &json!({"operation":operation,"actor":actor,"expected_attempt":2,"editor":editor,"expires_at":expires}).to_string())
}

pub(crate) fn renew_saved_media_readback(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack,prior:i64)->ApiResult<()>{
    if prior<3 || !crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
       return Err(no("只可在同一原稿上重新领取已存媒体的只读核对"));
    }
    let at=chrono::Utc::now();
    let now=at.to_rfc3339();
    let until=(at+chrono::Duration::minutes(10)).to_rfc3339();
    let record:Option<(String,Option<String>,Option<String>)>=c.query_row(
      "SELECT g.expires_at,r.finished_at,r.result FROM article_saved_media_readbacks g
       JOIN article_transport_runs r ON r.task=g.task AND r.operation=g.operation AND r.attempt=g.attempt AND r.action='layout'
       WHERE g.task=?1 AND g.day=?2 AND g.actor=?3 AND g.operation=?4 AND g.editor=?5 AND g.revision=?6 AND g.fingerprint=?7
         AND g.attempt=?8 AND NOT EXISTS(SELECT 1 FROM article_transport_runs x WHERE x.task=g.task AND
          (json_extract(x.result,'$.status')='access_stop' OR (x.finished_at IS NULL AND
           (x.operation<>g.operation OR x.action<>'layout' OR x.attempt<>g.attempt))
           OR (x.operation=g.operation AND x.action='layout' AND x.attempt>g.attempt)))",
       params![task,day,actor,operation,editor,pack.revision,pack.fingerprint,prior],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(sql)?;
    let Some((deadline,ended,result))=record else{return Err(no("原单没有对应次数的已存媒体只读授权"));};
    if ended.is_none(){
       if !chrono::DateTime::parse_from_rfc3339(&deadline).is_ok_and(|end|end<=at){return Err(no("原只读核对仍在有效期内"))}
       let missing=json!({"status":"not_completed","reason":"saved_media_readback_expired_without_report","reported_by":"workbench","expired_at":deadline});
       if c.execute("UPDATE article_transport_runs SET finished_at=?4,result=?5 WHERE task=?1 AND operation=?2
         AND action='layout' AND attempt=?3 AND finished_at IS NULL AND result IS NULL",params![task,operation,prior,now,missing.to_string()]).map_err(sql)?!=1{
         return Err(no("原只读回执已变化"))
       }
    }else{
       let r:Value=serde_json::from_str(result.as_deref().unwrap_or("")).unwrap_or_default();
       if r["status"]!="not_completed"||r["intent_confirmed"]!=false||r["reason"]!="article_saved_media_cover_canonical_unconfirmed"{
          return Err(no("原只读回执不属于可复核的封面呈现差异"))
       }
    }
    if c.execute("UPDATE article_saved_media_readbacks SET asked_at=?4,expires_at=?5,attempt=NULL,finished_at=NULL
      WHERE task=?1 AND operation=?2 AND attempt=?3",params![task,operation,prior,now,until]).map_err(sql)?!=1{return Err(no("只读授权已变更"))}
    crate::browser_work::event(c,task,"article-saved-media-readback-renew",
      &json!({"operation":operation,"actor":actor,"prior_attempt":prior,"previous_expiry":deadline,"expires_at":until}).to_string())
}


pub(crate) fn renew_persisted_side_resume(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack,prior:i64)->ApiResult<()>{
    if prior<2 || !pack.markdown_stream || !crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
       return Err(no("只可在同一原稿上重新领取沿已保存侧的续办"));
    }
    let at=chrono::Utc::now();
    let now=at.to_rfc3339();
    let until=(at+chrono::Duration::minutes(20)).to_rfc3339();
    let record:Option<(String,Option<String>,Option<String>)>=c.query_row(
      "SELECT g.expires_at,r.finished_at,r.result FROM article_stream_persisted_side_resumes g
       JOIN article_transport_runs r ON r.task=g.task AND r.operation=g.operation AND r.attempt=g.attempt AND r.action='layout'
       WHERE g.task=?1 AND g.day=?2 AND g.actor=?3 AND g.operation=?4 AND g.editor=?5 AND g.revision=?6 AND g.fingerprint=?7
         AND g.attempt=?8 AND NOT EXISTS(SELECT 1 FROM article_transport_runs x WHERE x.task=g.task AND
          (json_extract(x.result,'$.status')='access_stop' OR (x.finished_at IS NULL AND
           (x.operation<>g.operation OR x.action<>'layout' OR x.attempt<>g.attempt))
           OR (x.operation=g.operation AND x.action='layout' AND x.attempt>g.attempt)))",
       params![task,day,actor,operation,editor,pack.revision,pack.fingerprint,prior],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(sql)?;
    let Some((deadline,ended,result))=record else{return Err(no("原单没有对应次数的沿已保存侧授权"));};
    if ended.is_none(){
       if !chrono::DateTime::parse_from_rfc3339(&deadline).is_ok_and(|end|end<=at){return Err(no("原沿已保存侧续办仍在有效期内"))}
       let missing=json!({"status":"not_completed","reason":"persisted_side_resume_expired_without_report","reported_by":"workbench","expired_at":deadline});
       if c.execute("UPDATE article_transport_runs SET finished_at=?4,result=?5 WHERE task=?1 AND operation=?2
         AND action='layout' AND attempt=?3 AND finished_at IS NULL AND result IS NULL",params![task,operation,prior,now,missing.to_string()]).map_err(sql)?!=1{
         return Err(no("原只读回执已变化"))
       }
    }else{
       let r:Value=serde_json::from_str(result.as_deref().unwrap_or("")).unwrap_or_default();
       // 只允许回执本身是终态证据的失败形状重领：未登记意图、非成功状态。
       // 成功或有意图的单不能靠续办覆盖。
       if r["status"]!="not_completed"||r["intent_confirmed"]!=false{
          return Err(no("原沿已保存侧回执不属于可复核的失败形状"))
       }
    }
    // prior_attempt 随重领推进到刚失败的棒次：derive 的派发以「上一棒」为键,
    // 不重写旧次数,重领的授权永远不会落到下一次派发上。
    if c.execute("UPDATE article_stream_persisted_side_resumes SET expires_at=?4,attempt=NULL,finished_at=NULL,prior_attempt=?3
      WHERE task=?1 AND operation=?2 AND attempt=?3",params![task,operation,prior,until]).map_err(sql)?!=1{return Err(no("沿已保存侧授权已变更"))}
    crate::browser_work::event(c,task,"article-stream-persisted-side-renew",
      &json!({"operation":operation,"actor":actor,"prior_attempt":prior,"previous_expiry":deadline,"expires_at":until}).to_string())
}

pub(crate) fn plan_saved_cover_finalize(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack)->ApiResult<()>{
    if !pack.markdown_stream || !crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
        return Err(no("须在仍绑定的原稿上核对已存封面"));
    }
    // 装版必须已停在封面持久化断点：正文与正文图已交付、封面上 CDN、
    // 工作页归属齐全。断点可能出现在首棒，也可能出现在检查点续办棒
    // （粘贴读回断点续办走到封面才死）。取最新一次封面持久化失败形状的回执——
    // 其后若有走错路的检查点重试失败，并不改写草稿事实；草稿现状由快照核对负责，
    // 快照必须晚于全部装版结案，封面身份必须与此回执逐字一致。
    // 任何一次装版成功（登记过意图）都使续办失去意义，直接拒绝。
    let any_intent:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs r
        WHERE r.task=?1 AND r.operation=?2 AND r.action='layout' AND r.finished_at IS NOT NULL
          AND json_extract(r.result,'$.intent_confirmed')=1)",
        params![task,operation],|r|r.get(0)).map_err(sql)?;
    if any_intent{
        return Err(no("原稿装版已登记过提交意图，不能再沿已存封面续办"));
    }
    let raw:Option<String>=c.query_row("SELECT result FROM article_transport_runs r
        WHERE r.task=?1 AND r.operation=?2 AND r.action='layout' AND r.finished_at IS NOT NULL
          AND json_extract(r.result,'$.phase')='cover'
          AND json_extract(r.result,'$.reason')='article_cover_persistence_unconfirmed'
          AND r.attempt=(SELECT max(x.attempt) FROM article_transport_runs x WHERE x.task=r.task
            AND x.operation=r.operation AND x.action='layout' AND x.finished_at IS NOT NULL
            AND json_extract(x.result,'$.phase')='cover'
            AND json_extract(x.result,'$.reason')='article_cover_persistence_unconfirmed')
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=r.task AND
            (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop'))",
        params![task,operation],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let prior=raw.and_then(|s|serde_json::from_str::<Value>(&s).ok()).unwrap_or_default();
    let media=&prior["evidence"]["media"];
    let working=&prior["working_tab"];
    let cover_id=media["id"].as_str().unwrap_or_default();
    let position=(working["document_id"].as_str().filter(|id|id.len()==32&&id.bytes().all(|x|x.is_ascii_hexdigit())),
        working["tab_id"].as_i64().filter(|n|*n>=0),working["window_id"].as_i64().filter(|n|*n>=0));
    let (Some(doc),Some(tab),Some(window))=position else{
        return Err(no("封面持久化回执缺少已保留的原工作页归属证据"));
    };
    if prior["status"]!="not_completed"||prior["intent_confirmed"]!=false||prior["phase"]!="cover"||
       prior["reason"]!="article_cover_persistence_unconfirmed"||media["current"]!="cdn"||cover_id.is_empty()||
       prior["evidence"]["uploads_resolved"]!=true||working["owned"]!=true||working["retained"]!=true{
        return Err(no("原稿最新一次装版未停在可核的封面持久化断点"));
    }
    // 同一操作的只读核对必须证明：草稿正文标题逐字相符、审定正文图全部在位、
    // 装版台账恰好停在封面这一步（journal_cover_id 仍空、pending=cover），
    // 且编辑器里那张封面就是装版回执上报的同一张 CDN 图。
    // 快照必须取最新一次已结的——续办推进后的装版台账只有新快照才看得见，
    // 且快照结案时间必须晚于那次封面持久化失败，否则核对的是推进前的旧现场。
    let snap:Option<(String,String)>=c.query_row("SELECT result,r.finished_at FROM article_transport_runs r
        WHERE r.task=?1 AND r.operation=?2 AND r.action='editor_snapshot' AND r.finished_at IS NOT NULL
          AND r.attempt=(SELECT max(attempt) FROM article_transport_runs x WHERE x.task=r.task
            AND x.operation=r.operation AND x.action='editor_snapshot' AND x.finished_at IS NOT NULL)
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=r.task AND o.finished_at IS NULL)",
        params![task,operation],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
    let Some((snap,snap_at))=snap else{
        return Err(no("缺少草稿完整、图片在位且恰好停在封面的只读核对回执"));
    };
    let layout_finished:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs r
        WHERE r.task=?1 AND r.operation=?2 AND r.action='layout' AND r.finished_at IS NOT NULL
          AND r.finished_at<=?3
          AND r.attempt=(SELECT max(attempt) FROM article_transport_runs x WHERE x.task=r.task
            AND x.operation=r.operation AND x.action='layout' AND x.finished_at IS NOT NULL))",
        params![task,operation,snap_at],|r|r.get(0)).map_err(sql)?;
    if !layout_finished{
        return Err(no("只读核对先于最新装版结案，不能据旧现场核对已存封面"));
    }
    let seen:Value=serde_json::from_str(&snap).unwrap_or_default();
    let e=&seen["evidence"];
    let images=e["inline"].as_array();
    let inline_ok=images.is_some_and(|xs|xs.len()==pack.images.len()&&xs.iter().zip(&pack.images)
        .all(|(m,img)|m["loaded"]==true&&m["id"].as_str().is_some_and(|id|!id.is_empty())&&m["after"]==img.after));
    if seen["status"]!="editor_snapshot_observed"||e["editor"]!=editor||e["account"]!=ACCOUNT||
       e["revision"]!=pack.revision||e["fingerprint"]!=pack.fingerprint||e["title_matches"]!=true||
       e["text_matches"]!=true||e["expected_blocks"]!=pack.blocks.len()||e["observed_blocks"]!=pack.blocks.len()||
       e["cover_known"]!=true||e["cover_count"]!=1||e["cover"]["loaded"]!=true||e["cover"]["id"]!=cover_id||
       !e["journal_cover_id"].is_null()||e["journal_pending"]!="cover"||
       e["inline_count"]!=pack.images.len()||e["journal_inline_count"]!=pack.images.len()||!inline_ok{
        return Err(no("缺少草稿完整、图片在位且恰好停在封面的只读核对回执"));
    }
    let material=pack.metadata();
    let cover_sha=material["cover"].as_str().ok_or_else(||no("冻结封面缺失"))?;
    let now=chrono::Utc::now();
    let expires=(now+chrono::Duration::minutes(20)).to_rfc3339();
    // 检查点续办走到封面才死的形状：同一操作已有一行粘贴断点授权。
    // 该授权只有三种形态可以安全替换——已消费（尝试已结案，再发也走不通，
    // 因为正文早已超出断点形状）、已过期、或孤儿化（对应在办已不存在）。
    // 未消费的存活授权必须沿 renew 原路，不允许被 finalize 覆盖。
    let stale:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_stream_persisted_side_resumes g
        WHERE g.task=?1 AND g.operation=?2 AND g.anchor<>-1 AND (g.finished_at IS NOT NULL
          OR g.attempt IS NOT NULL
          OR julianday(g.expires_at)<=julianday('now'))
        AND NOT EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.task=g.task AND r.finished_at IS NULL))",
        params![task,operation],|r|r.get(0)).map_err(sql)?;
    if stale{
        c.execute("DELETE FROM article_stream_persisted_side_resumes WHERE task=?1 AND operation=?2 AND anchor<>-1",
            params![task,operation]).map_err(sql)?;
    }
    // prior_attempt 必须等于已结的最大 layout 尝试号：derive 以 last 续派、领取记账按
    // prior_attempt=attempt-1 原子核对。隔离验证恰好单棒装版（last=1）掩盖了硬编码 1 的偏差，
    // 实战多棒续办的单会因此永远领不到授权。
    let last_layout:i64=c.query_row("SELECT coalesce(max(attempt),0) FROM article_transport_runs
        WHERE task=?1 AND operation=?2 AND action='layout' AND finished_at IS NOT NULL",
        params![task,operation],|r|r.get(0)).map_err(sql)?;
    if last_layout<1{
        return Err(no("原稿尚无已结装版，不能核对已存封面"));
    }
    if c.execute("INSERT OR IGNORE INTO article_stream_persisted_side_resumes(operation,task,day,actor,editor,revision,fingerprint,
        anchor,prior_attempt,source_sha,original_document,original_tab,original_window,expires_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,-1,?13,?8,?9,?10,?11,?12)",
        params![operation,task,day,actor,editor,pack.revision,pack.fingerprint,cover_sha,doc,tab,window,expires,last_layout]).map_err(sql)?!=1{
        return Err(no("已存封面的只读核对续办已经登记，或断点授权仍在有效期内"));
    }
    crate::browser_work::event(c,task,"article-saved-cover-finalize-request",
      &json!({"operation":operation,"actor":actor,"after":-1,"expected_attempt":2,"editor":editor,"expires_at":expires}).to_string())
}

pub(crate) fn plan_picker_resume(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack)->ApiResult<()>{
    if !crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor) {
        return Err(no("原稿绑定、发布状态或访问停点不允许接续原文件控件"));
    }
    let raw:Option<String>=c.query_row("SELECT r.result FROM article_transport_runs r
        JOIN article_layout_resumes g ON g.task=r.task AND g.operation=r.operation AND g.attempt=r.attempt
        WHERE r.task=?1 AND r.operation=?2 AND r.action='layout' AND r.attempt=2 AND r.finished_at IS NOT NULL
          AND g.finished_at IS NOT NULL AND g.day=?3 AND g.actor=?4 AND g.editor=?5 AND g.revision=?6 AND g.fingerprint=?7
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=r.task
              AND (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop'
                   OR (o.action='layout' AND o.operation=r.operation AND o.attempt>2)))
          AND NOT EXISTS(SELECT 1 FROM firefox_article_cover_attempt WHERE task=r.task)
          AND NOT EXISTS(SELECT 1 FROM firefox_article_inline_attempt WHERE task=r.task)",
        params![task,operation,day,actor,editor,pack.revision,pack.fingerprint],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let prior=raw.and_then(|s|serde_json::from_str::<Value>(&s).ok()).unwrap_or_default();
    let tab=&prior["working_tab"];
    let anchor=pack.images.first().map(|img|img.after as i64).filter(|a|
        pack.markdown_stream && prior["phase"]==format!("stream_media:{a}") && prior["status"]=="not_completed"
        && prior["reason"]=="file_input_unconfirmed" && prior["intent_confirmed"]==false
        && tab["retained"]==true && tab["owned"]==true);
    let (Some(anchor),Some(tab_id),Some(window),Some(doc))=(anchor,
        tab["tab_id"].as_i64().filter(|id|*id>0),tab["window_id"].as_i64().filter(|id|*id>0),
        tab["document_id"].as_str().filter(|id|id.len()==32&&id.bytes().all(|x|x.is_ascii_hexdigit())))
        else{return Err(no("不能证明第二次仅在首图选择前停下并保有原文档"));};
    let expires=(chrono::Utc::now()+chrono::Duration::minutes(10)).to_rfc3339();
    if c.execute("INSERT OR IGNORE INTO article_picker_resumes(operation,task,day,actor,editor,revision,fingerprint,anchor,
        tab,window,document,expires_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
        params![operation,task,day,actor,editor,pack.revision,pack.fingerprint,anchor,tab_id,window,doc,expires]).map_err(sql)?!=1{
        return Err(no("原文件控件的续办已登记，不重复办理"));
    }
    crate::browser_work::event(c,task,"article-picker-resume-request",
        &json!({"operation":operation,"actor":actor,"revision":pack.revision,"after":anchor,
            "tab_id":tab_id,"window_id":window,"document_id":doc,"expected_attempt":2,"expires_at":expires}).to_string())
}

pub(crate) fn plan_picker_binding_recheck(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack)->ApiResult<()>{
    if !pack.markdown_stream||!crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
        return Err(no("原稿绑定、发布状态或访问停点不允许核接原标签"));
    }
    let anchor=pack.images.first().ok_or_else(||no("无审定首图"))?.after as i64;
    let expires=(chrono::Utc::now()+chrono::Duration::minutes(10)).to_rfc3339();
    // The .118 reason is thrown before the transport calls the layout worker.
    // Keep that receipt and the original identifiers; never mint a substitute tab.
    if c.execute("INSERT OR IGNORE INTO article_picker_binding_rechecks(
        operation,task,day,actor,editor,revision,fingerprint,anchor,tab,window,document,expires_at)
      SELECT g.operation,g.task,g.day,g.actor,g.editor,g.revision,g.fingerprint,g.anchor,g.tab,g.window,g.document,?9
        FROM article_picker_resumes g JOIN article_transport_runs r ON r.task=g.task AND r.operation=g.operation
        WHERE g.task=?1 AND g.operation=?2 AND g.day=?3 AND g.actor=?4 AND g.editor=?5 AND g.revision=?6
          AND g.fingerprint=?7 AND g.anchor=?8 AND g.attempt=3 AND g.finished_at IS NOT NULL
          AND r.action='layout' AND r.attempt=3 AND r.finished_at IS NOT NULL
          AND json_extract(r.result,'$.status')='transport_failed'
          AND json_extract(r.result,'$.reason')='article_picker_original_tab_required'
          AND json_type(r.result,'$.working_tab') IS NULL AND json_type(r.result,'$.phase') IS NULL
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=r.task
              AND (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop'
                   OR (o.action='layout' AND o.operation=r.operation AND o.attempt>3)))
          AND NOT EXISTS(SELECT 1 FROM firefox_article_cover_attempt WHERE task=r.task)
          AND NOT EXISTS(SELECT 1 FROM firefox_article_inline_attempt WHERE task=r.task)",
        params![task,operation,day,actor,editor,pack.revision,pack.fingerprint,anchor,expires]).map_err(sql)?!=1 {
          return Err(no("没有原标签认领前终止的可核回执，或已办理过标签绑定复核"));
    }
    crate::browser_work::event(c,task,"article-picker-binding-recheck-request",
        &json!({"operation":operation,"actor":actor,"revision":pack.revision,
            "after":anchor,"expected_attempt":3,"expires_at":expires}).to_string())
}

fn picker_resume_grant(c:&Connection,task:i64,operation:&str,at:&str,packet:&Value,prior:i64)->ApiResult<Option<(Value,String)>>{
    let table=layout_grant_table(prior+1);
    let entry=c.query_row(&format!("SELECT g.day,g.actor,g.editor,g.revision,g.fingerprint,g.anchor,g.tab,g.window,g.document,g.expires_at
        FROM {table} g JOIN role_work w ON w.id=g.task AND w.day=g.day AND w.assignee=g.actor
        WHERE g.task=?1 AND g.operation=?2 AND g.attempt IS NULL AND g.finished_at IS NULL
        AND julianday(g.expires_at)>julianday(?3) AND w.state='claimed' AND w.kind='publish'
        AND NOT EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.task=g.task AND r.finished_at IS NULL)"),
        params![task,operation,at],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,
            r.get::<_,i64>(3)?,r.get::<_,String>(4)?,r.get::<_,i64>(5)?,r.get::<_,i64>(6)?,r.get::<_,i64>(7)?,
            r.get::<_,String>(8)?,r.get::<_,String>(9)?))).optional().map_err(sql)?;
    let Some((day,actor,editor,revision,fingerprint,after,tab,window,doc,expires))=entry else{return Ok(None)};
    if packet["editor"]!=editor||packet["revision"]!=revision||packet["fingerprint"]!=fingerprint||
       packet["material"]["markdown_stream"]!=true||!layout_resume_original(c,task,operation,&editor,revision,&fingerprint)?||
       !crate::article_delivery::package(c,&day,task,&actor).is_ok_and(|p|
          p.revision==revision&&p.fingerprint==fingerprint&&p.images.first().is_some_and(|img|img.after as i64==after)){
        return Ok(None)
    }
    Ok(Some((json!({"after":after,"prior_attempt":prior,"tab_id":tab,"window_id":window,"document_id":doc}),expires)))
}

pub(crate) fn plan_stream_persisted_resume(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack)->ApiResult<()>{
    if !pack.markdown_stream||!crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
        return Err(no("原稿绑定、发布状态或访问停点不允许继续已保存图位"));
    }
    let image=pack.images.first().ok_or_else(||no("原稿没有首图"))?;
    let anchor=image.after as i64;
    let records:Option<(String,String)>=c.query_row("SELECT l.result,g.document
        FROM article_picker_binding_rechecks g JOIN article_transport_runs l ON l.task=g.task AND l.operation=g.operation
        WHERE g.task=?1 AND g.operation=?2 AND g.day=?3 AND g.actor=?4 AND g.editor=?5 AND g.revision=?6
          AND g.fingerprint=?7 AND g.anchor=?8 AND g.attempt=4 AND g.finished_at IS NOT NULL
          AND l.action='layout' AND l.attempt=4 AND l.finished_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=g.task
            AND (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop'
              OR (o.action='layout' AND o.operation=g.operation AND o.attempt>4)))
          AND NOT EXISTS(SELECT 1 FROM firefox_article_cover_attempt WHERE task=g.task)
          AND NOT EXISTS(SELECT 1 FROM firefox_article_inline_attempt WHERE task=g.task)",
        params![task,operation,day,actor,editor,pack.revision,pack.fingerprint,anchor],
        |r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
    let Some((layout,original_document))=records else{return Err(no("缺少原单已交付首图的正式回执"));};
    let r:Value=serde_json::from_str(&layout).map_err(|_|no("原装版回执不可读"))?;
    let l=&r["evidence"]["last_read"];
    if r["status"]!="not_completed"||r["phase"]!=format!("stream_media:{anchor}")||
       r["reason"]!="article_stream_media_unconfirmed"||r["intent_confirmed"]!=false||
       r["working_tab"]["document_id"]!=original_document||r["working_tab"]["owned"]!=true||
       r["evidence"]["file_dispatched"]!=true||l["actual_after"]!=anchor||l["inline_count"]!=1||l["loaded"]!=true {
        return Err(no("原交付回执未证明同原稿首图在预期图位，不重传也不继续装版"));
    }
    let expires=(chrono::Utc::now()+chrono::Duration::minutes(20)).to_rfc3339();
    if c.execute("INSERT OR IGNORE INTO article_stream_persisted_resumes(operation,task,day,actor,editor,revision,fingerprint,anchor,
         source_sha,original_document,expires_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
         params![operation,task,day,actor,editor,pack.revision,pack.fingerprint,anchor,image.id,original_document,expires]).map_err(sql)?!=1{
        return Err(no("首图保存核对和后续装版已登记；不会重复派发"));
    }
    crate::browser_work::event(c,task,"article-stream-persisted-resume-request",
        &json!({"operation":operation,"actor":actor,"after":anchor,"expected_attempt":4,"expires_at":expires}).to_string())
}

pub(crate) fn plan_stream_visual_resume(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack)->ApiResult<()>{
    if !pack.markdown_stream||!crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
        return Err(no("原稿、稿版或访问状态不允许按已保存图续办"));
    }
    let image=pack.images.first().ok_or_else(||no("原稿没有首图"))?;
    let anchor=image.after as i64;
    let expires=(chrono::Utc::now()+chrono::Duration::minutes(20)).to_rfc3339();
    if c.execute("INSERT OR IGNORE INTO article_stream_visual_resumes(operation,task,day,actor,editor,revision,fingerprint,
         anchor,source_sha,original_document,expires_at)
      SELECT g.operation,g.task,g.day,g.actor,g.editor,g.revision,g.fingerprint,g.anchor,g.source_sha,g.original_document,?10
        FROM article_stream_persisted_resumes g JOIN article_transport_runs r ON r.task=g.task AND r.operation=g.operation
        WHERE g.task=?1 AND g.operation=?2 AND g.day=?3 AND g.actor=?4 AND g.editor=?5
          AND g.revision=?6 AND g.fingerprint=?7 AND g.anchor=?8 AND g.source_sha=?9
          AND g.hydration_attempt=7 AND g.hydration_finished_at IS NOT NULL
          AND r.action='layout' AND r.attempt=7 AND r.finished_at IS NOT NULL
          AND json_extract(r.result,'$.status')='not_completed'
          AND json_extract(r.result,'$.reason')='article_stream_saved_prefix_unconfirmed'
          AND json_extract(r.result,'$.phase')='stream_saved_prefix:'||g.anchor
          AND json_extract(r.result,'$.intent_confirmed')=0
          AND json_extract(r.result,'$.evidence.title_matches')=1
          AND json_extract(r.result,'$.evidence.observed_blocks')=g.anchor
          AND json_extract(r.result,'$.evidence.inline_count')=1
          AND json_extract(r.result,'$.evidence.inline_after')=g.anchor
          AND json_extract(r.result,'$.evidence.asset.current')='local_preview'
          AND json_extract(r.result,'$.evidence.asset.declared')='local_preview'
          AND json_extract(r.result,'$.evidence.asset.complete')=1
          AND json_extract(r.result,'$.evidence.asset.in_view')=1
          AND json_extract(r.result,'$.evidence.asset.width')>0
          AND json_extract(r.result,'$.evidence.asset.height')>0
          AND json_type(r.result,'$.working_tab') IS NULL
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=r.task AND
            (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop' OR
             (o.action='layout' AND o.operation=r.operation AND o.attempt>7)))",
        params![task,operation,day,actor,editor,pack.revision,pack.fingerprint,anchor,image.id,expires]).map_err(sql)?!=1 {
        return Err(no("没有可归属的已保存预览图只读回执，或本次续办已经登记"));
    }
    crate::browser_work::event(c,task,"article-stream-visual-resume-request",
        &json!({"operation":operation,"actor":actor,"after":anchor,"expected_attempt":7,"expires_at":expires}).to_string())
}

fn stream_persisted_grant(c:&Connection,task:i64,operation:&str,at:&str,packet:&Value,previous:i64)->ApiResult<Option<(Value,String)>>{
    let required=if previous==6{
       "g.attempt=5 AND g.finished_at IS NOT NULL AND g.readback_attempt=6 AND g.readback_finished_at IS NOT NULL
        AND g.hydration_attempt IS NULL
        AND EXISTS(SELECT 1 FROM article_transport_runs r
             WHERE r.task=g.task AND r.operation=g.operation AND r.action='layout' AND r.attempt=6
             AND r.finished_at IS NOT NULL AND json_extract(r.result,'$.status')='not_completed'
             AND json_extract(r.result,'$.reason')='article_stream_saved_prefix_unconfirmed'
             AND json_extract(r.result,'$.phase')='stream_saved_prefix:'||g.anchor
             AND json_extract(r.result,'$.intent_confirmed')=0
             AND json_extract(r.result,'$.evidence.title_matches')=1
             AND json_extract(r.result,'$.evidence.reads')=1
             AND json_extract(r.result,'$.evidence.observed_blocks')=0
             AND json_extract(r.result,'$.evidence.inline_count')=0
             AND json_type(r.result,'$.evidence.revealed')='null'
             AND json_extract(r.result,'$.evidence.slot.model_rows')=1
             AND json_extract(r.result,'$.evidence.slot.empty_rows')=1
             AND json_type(r.result,'$.working_tab') IS NULL)"
    }else if previous==5{
       "g.attempt=5 AND g.finished_at IS NOT NULL AND g.readback_attempt IS NULL
        AND EXISTS(SELECT 1 FROM article_transport_runs r
             WHERE r.task=g.task AND r.operation=g.operation AND r.action='layout' AND r.attempt=5
             AND r.finished_at IS NOT NULL AND json_extract(r.result,'$.status')='not_completed'
             AND json_extract(r.result,'$.reason')='article_stream_saved_prefix_unconfirmed'
             AND json_extract(r.result,'$.phase')='stream_saved_prefix:'||g.anchor
             AND json_extract(r.result,'$.intent_confirmed')=0
             AND json_extract(r.result,'$.evidence.title_matches')=1
             AND json_extract(r.result,'$.evidence.observed_blocks')=g.anchor
             AND json_extract(r.result,'$.evidence.inline_count')=1
             AND json_extract(r.result,'$.evidence.inline_after')=g.anchor
             AND json_type(r.result,'$.evidence.inline_id')='null'
             AND json_extract(r.result,'$.evidence.slot.empty_rows')=1
             AND json_extract(r.result,'$.evidence.slot.blank_at_end')=1
             AND json_type(r.result,'$.working_tab') IS NULL)"
    }else{"g.attempt IS NULL AND g.finished_at IS NULL"};
    let table=layout_grant_table(previous+1);
    let e=c.query_row(&format!("SELECT g.day,g.actor,g.editor,g.revision,g.fingerprint,g.anchor,g.source_sha,g.original_document,g.expires_at
        FROM {table} g JOIN role_work w ON w.id=g.task AND w.day=g.day AND w.assignee=g.actor
        WHERE g.task=?1 AND g.operation=?2 AND ({required})
        AND julianday(g.expires_at)>julianday(?3) AND w.state='claimed' AND w.kind='publish'
        AND NOT EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.task=g.task AND r.finished_at IS NULL)"),
        params![task,operation,at],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,
        r.get::<_,String>(4)?,r.get::<_,i64>(5)?,r.get::<_,String>(6)?,r.get::<_,String>(7)?,r.get::<_,String>(8)?)))
        .optional().map_err(sql)?;
    let Some((day,actor,editor,revision,fingerprint,after,sha,original_doc,expires))=e else{return Ok(None)};
    if packet["editor"]!=editor||packet["revision"]!=revision||packet["fingerprint"]!=fingerprint||
       packet["material"]["markdown_stream"]!=true||!layout_resume_original(c,task,operation,&editor,revision,&fingerprint)?||
       !crate::article_delivery::package(c,&day,task,&actor).is_ok_and(|p|p.revision==revision&&p.fingerprint==fingerprint&&
         p.images.first().is_some_and(|m|m.after as i64==after&&m.id==sha)){
           return Ok(None)
    }
    Ok(Some((json!({"prior_attempt":4,"after":after,"source_sha":sha,"original_document_id":original_doc,"visibility_recheck":previous>=5,"hydration_recheck":previous==6,"visual_resume":previous==7}),expires)))
}

pub(crate) fn plan_stream_checkpoint_resume(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack,attempt:i64,allow_missing_once:bool)->ApiResult<()>{
    if attempt<1||!pack.markdown_stream||!crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
        return Err(no("原稿、稿版或访问状态不允许继续待核图位"));
    }
    let raw:Option<String>=c.query_row("SELECT result FROM article_transport_runs r
        WHERE r.task=?1 AND r.operation=?2 AND r.action='layout' AND r.attempt=?3 AND r.finished_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=r.task AND
            (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop' OR
             (o.action='layout' AND o.operation=r.operation AND o.attempt>r.attempt)))",
        params![task,operation,attempt],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let prior=raw.and_then(|s|serde_json::from_str::<Value>(&s).ok()).unwrap_or_default();
    let paste_break=prior["phase"].as_str().and_then(|p|p.strip_prefix("stream_paste:")).and_then(|p|p.parse::<usize>().ok());
    let anchor=if let Some(anchor)=paste_break{
        // 读回超时形状：粘贴已落冻结前缀、运行死在第 N 块检查点的确认读回，
        // 等价于停在第 N 块后图位选择之前的断点。只读核对必须逐图验明已交图片，
        // 粘贴状态本身不可证明,只允许恰好一个完整块边界形状（冻结前缀 N 块+恰好
        // index 张已交图,无封面）,并沿用既有 checkpoint 的粘贴前缀+图位一一对应校验。
        let Some(index)=pack.images.iter().position(|img|img.after==anchor)else{
            return Err(no("粘贴读回断点不在已审图位"));
        };
        let raw:Option<String>=c.query_row("SELECT result FROM article_transport_runs WHERE task=?1 AND operation=?2
            AND action='editor_snapshot' AND attempt=1 AND finished_at IS NOT NULL",params![task,operation],|r|r.get(0)).optional().map_err(sql)?.flatten();
        let Some(v)=raw.and_then(|r|serde_json::from_str::<Value>(&r).ok())else{
            return Err(no("粘贴读回断点续办须先只读盘点原稿实际保存形状"));
        };
        let e=&v["evidence"];
        let inline=e["inline"].as_array();
        let proven=v["status"]=="editor_snapshot_observed"&&e["editor"]==editor&&e["account"]==ACCOUNT&&
            e["revision"]==pack.revision&&e["fingerprint"]==pack.fingerprint&&e["title_matches"]==true&&
            e["observed_blocks"]==anchor&&e["text_matches"]==false&&e["text_difference"]["clause"]=="body_text"&&
            e["text_difference"]["block"]==anchor+1&&e["cover_known"]==true&&e["cover_count"]==0&&
            e["journal_pending"]==format!("stream_paste:{anchor}")&&e["journal_cover_id"].is_null()&&
            e["inline_count"]==index&&e["journal_inline_count"]==index&&e["reads"].as_u64().unwrap_or(0)>=2&&
            inline.is_some_and(|xs|xs.len()==index&&xs.iter().zip(pack.images[..index].iter())
                .all(|(m,img)|m["after"]==img.after&&m["loaded"]==true&&m["id"].as_str().is_some_and(|id|!id.is_empty())));
        if !proven{
            return Err(no("原稿保存形状不能证明恰好停在粘贴读回断点"));
        }
        anchor
    }else{
        let Some(anchor)=prior["phase"].as_str().and_then(|p|p.strip_prefix("stream_media:")).and_then(|p|p.parse::<usize>().ok())
          else{return Err(no("原回执未停在可核的一个正文图位"));};
        anchor
    };
    let Some(image)=pack.images.iter().find(|img|img.after==anchor)else{return Err(no("原回执图位不在冻结稿件"));};
    let t=&prior["working_tab"];
    let Some(doc)=t["document_id"].as_str().filter(|d|d.len()==32&&d.bytes().all(|x|x.is_ascii_hexdigit()))
      else{return Err(no("缺少原装版文档的归属证据"));};
    let (Some(tab),Some(window))=(t["tab_id"].as_i64().filter(|id|*id>0),t["window_id"].as_i64().filter(|id|*id>0))
      else{return Err(no("缺少原装版标签和窗口的归属证据"));};
    let paste_valid=paste_break.is_some()&&prior["reason"]=="article_readback_unconfirmed"&&
        !prior["evidence"]["file_dispatched"].as_bool().unwrap_or(false);
    let valid=paste_valid||prior["reason"]=="article_visual_media_scope_unconfirmed" ||
      prior["reason"]=="article_visual_media_read_unconfirmed"&&prior["evidence"]["file_dispatched"]==true;
    if !valid||prior["status"]!="not_completed"||prior["intent_confirmed"]!=false||
       t["owned"]!=true||t["retained"]!=true{
       return Err(no("当前不能确认是文件已交后的只读媒体核对技术失败"));
    }
    let expires=(chrono::Utc::now()+chrono::Duration::minutes(20)).to_rfc3339();
    if paste_break.is_some(){
        // 粘贴读回断点走已存侧单次核对：新开的原稿文档即服务端持久化事实，
        // 无需比对旧工作页内存态。冻结前缀逐块一致且恰好缺本图位资产才可授权一次插入,
        // 其他任何形状失败关闭。allow_missing_once 恒为 false——断点前从未派发文件,
        // 本次插入是首次且唯一交付,不是替代授权。
        if allow_missing_once{
            return Err(no("粘贴读回断点的续办不接受替代授权参数"));
        }
        if c.execute("INSERT OR IGNORE INTO article_stream_persisted_side_resumes(operation,task,day,actor,editor,revision,fingerprint,
            anchor,prior_attempt,source_sha,original_document,original_tab,original_window,expires_at)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
            params![operation,task,day,actor,editor,pack.revision,pack.fingerprint,anchor as i64,attempt,image.id,doc,tab,window,expires]).map_err(sql)?!=1 {
            return Err(no("这个图位已登记过同稿保存续办"));
        }
        crate::browser_work::event(c,task,"article-stream-paste-break-resume-request",
            &json!({"operation":operation,"actor":actor,"after":anchor,"expected_attempt":attempt,"expires_at":expires}).to_string())?;
        return Ok(());
    }
    if c.execute("INSERT OR IGNORE INTO article_stream_checkpoint_resumes(operation,task,day,actor,editor,revision,fingerprint,
         anchor,prior_attempt,source_sha,original_document,original_tab,original_window,allow_missing_once,expires_at)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)",
         params![operation,task,day,actor,editor,pack.revision,pack.fingerprint,anchor as i64,attempt,image.id,doc,tab,window,allow_missing_once,expires]).map_err(sql)?!=1 {
        return Err(no("这个图位已登记过同稿保存续办"));
    }
    crate::browser_work::event(c,task,"article-stream-checkpoint-resume-request",
        &json!({"operation":operation,"actor":actor,"after":anchor,"expected_attempt":attempt,"allow_missing_once":allow_missing_once,"expires_at":expires}).to_string())
}

pub(crate) fn plan_persisted_side_resume(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack,attempt:i64)->ApiResult<()>{
    if attempt<1||!pack.markdown_stream||!crate::task_admin::dispatch_enabled(c,"x_article")? ||
       crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() ||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)? ||
       crate::browser_work::article_workbench::bound_editor(c,task)?.as_deref()!=Some(editor){
        return Err(no("原稿版本或访问状态不允许沿已保存侧继续"));
    }
    let found:Option<(String,i64,String,i64,i64)>=c.query_row("SELECT r.result,g.anchor,g.original_document,g.original_tab,g.original_window
        FROM article_stream_checkpoint_resumes g JOIN article_transport_runs r ON r.task=g.task AND r.operation=g.operation
        WHERE g.task=?1 AND g.operation=?2 AND g.day=?3 AND g.actor=?4 AND g.editor=?5
          AND g.revision=?6 AND g.fingerprint=?7 AND g.attempt=?8 AND g.finished_at IS NOT NULL
          AND r.action='layout' AND r.attempt=?8 AND r.finished_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=g.task AND
            (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop' OR
             (o.action='layout' AND o.operation=r.operation AND o.attempt>r.attempt)))",
        params![task,operation,day,actor,editor,pack.revision,pack.fingerprint,attempt],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).optional().map_err(sql)?;
    let material=pack.metadata();
    let cover_sha=material["cover"].as_str();
    let (index,doc,tab,window)=if let Some((raw,anchor,doc,tab,window))=found{
        let Some(index)=pack.images.iter().position(|m|m.after as i64==anchor) else {return Err(no("原图位未审定"));};
        let prior:Value=serde_json::from_str(&raw).map_err(|_|no("原回执不可读"))?;
        let e=&prior["evidence"];let live=&e["original"];let saved=&e["independent"];
        let expected_live=json!(pack.images[..index].iter().map(|m|m.after).collect::<Vec<_>>());
        let expected_saved=json!(pack.images[..=index].iter().map(|m|m.after).collect::<Vec<_>>());
        let fresh=saved["document_id"].as_str().is_some_and(|id|id.len()==32&&id.bytes().all(|x|x.is_ascii_hexdigit())&&id!=doc);
        if prior["status"]!="not_completed"||prior["reason"]!="article_stream_checkpoint_not_proven_saved"||
           prior["phase"]!=format!("stream_checkpoint:{anchor}")||prior["intent_confirmed"]!=false||
           !prior["working_tab"].is_null()||e["expected_after"]!=anchor||
           live["document_id"]!=doc||live["shape"]!="without_asset"||saved["shape"]!="with_asset"||!fresh||
           live["blocks"]!=anchor||saved["blocks"]!=anchor||live["inline"]!=expected_live||saved["inline"]!=expected_saved||
           live["dialogs"]!=0||saved["dialogs"]!=0||live["uploading"]!=false||saved["uploading"]!=false{
            return Err(no("无前一尝试零写、独立原稿有图而旧页缺图的实读回执"));
        }
        (Some(index),doc,tab,window)
    }else{
        let last:Option<(String,i64,String)>=c.query_row("SELECT r.result,g.anchor,g.original_document
            FROM article_stream_persisted_side_resumes g JOIN article_transport_runs r ON r.task=g.task AND r.operation=g.operation
            WHERE g.task=?1 AND g.operation=?2 AND g.day=?3 AND g.actor=?4 AND g.editor=?5
              AND g.revision=?6 AND g.fingerprint=?7 AND g.attempt=?8 AND g.finished_at IS NOT NULL
              AND g.allow_missing_once=0 AND r.action='layout' AND r.attempt=?8 AND r.finished_at IS NOT NULL
              AND NOT EXISTS(SELECT 1 FROM article_transport_runs o WHERE o.task=g.task AND
                  (o.finished_at IS NULL OR json_extract(o.result,'$.status')='access_stop' OR
                   (o.action='layout' AND o.operation=r.operation AND o.attempt>r.attempt)))",
            params![task,operation,day,actor,editor,pack.revision,pack.fingerprint,attempt],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(sql)?;
        let Some((raw,previous_anchor,previous_document))=last else{return Err(no("无同稿续办终态回执"));};
        let prior:Value=serde_json::from_str(&raw).map_err(|_|no("原回执不可读"))?;
        let working=&prior["working_tab"];
        let final_cover=prior["phase"]=="cover"&&prior["reason"]=="article_visual_media_mismatch"&&
            prior["evidence"]["media_index"]== -1&&cover_sha.is_some()&&
            pack.images.last().is_some_and(|m|m.after as i64==previous_anchor);
        let anchor=prior["phase"].as_str().and_then(|s|s.strip_prefix("stream_media:")).and_then(|s|s.parse::<i64>().ok());
        let index=if final_cover{None}else{Some(pack.images.iter()
            .position(|m|Some(m.after as i64)==anchor&&m.after as i64>previous_anchor)
            .ok_or_else(||no("待核对的已交图片必须处于后续审定图位"))?)};
        let doc=working["document_id"].as_str().filter(|id|id.len()==32&&id.bytes().all(|x|x.is_ascii_hexdigit())&&*id!=previous_document);
        let position=(doc,working["tab_id"].as_i64().filter(|n|*n>=0),working["window_id"].as_i64().filter(|n|*n>=0));
        let (Some(doc),Some(tab),Some(window))=position else{return Err(no("无已保留的原工作页归属证据"));};
        if prior["status"]!="not_completed"||prior["intent_confirmed"]!=false||working["owned"]!=true||
           working["retained"]!=true||!final_cover&&!matches!(prior["reason"].as_str(),Some("article_existing_media_changed"|
                "article_visual_media_read_unconfirmed"))||
           prior["reason"]=="article_existing_media_changed"&&!prior["evidence"]["clause"].is_null(){
            return Err(no("前次停止原因不允许仅核对已交图片"));
        }
        (index,doc.to_owned(),tab,window)
    };
    let (anchor,source_sha)=match index{
        Some(i)=>(pack.images[i].after as i64,pack.images[i].id.as_str()),
        None=>(-1,cover_sha.ok_or_else(||no("冻结封面缺失"))?),
    };
    let expires=(chrono::Utc::now()+chrono::Duration::minutes(20)).to_rfc3339();
    if c.execute("INSERT OR IGNORE INTO article_stream_persisted_side_resumes(operation,task,day,actor,editor,revision,fingerprint,
        anchor,prior_attempt,source_sha,original_document,original_tab,original_window,expires_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
        params![operation,task,day,actor,editor,pack.revision,pack.fingerprint,anchor,attempt,source_sha,doc,tab,window,expires]).map_err(sql)?!=1{
        return Err(no("该保留图位的仅保存侧续办已经登记"));
    }
    crate::browser_work::event(c,task,"article-stream-persisted-side-request",
        &json!({"operation":operation,"actor":actor,"after":anchor,"expected_attempt":attempt,"allow_upload_at_anchor":false,"expires_at":expires}).to_string())
}

fn stream_checkpoint_grant(c:&Connection,task:i64,operation:&str,at:&str,packet:&Value,previous:i64,saved_only:bool)->ApiResult<Option<(Value,String)>>{
    let table=if saved_only{"article_stream_persisted_side_resumes"}else{"article_stream_checkpoint_resumes"};
    let e=c.query_row(&format!("SELECT g.day,g.actor,g.editor,g.revision,g.fingerprint,g.anchor,g.source_sha,g.original_document,g.original_tab,g.original_window,g.allow_missing_once,g.expires_at
        FROM {table} g JOIN role_work w ON w.id=g.task AND w.day=g.day AND w.assignee=g.actor
        WHERE g.task=?1 AND g.operation=?2 AND g.prior_attempt=?4 AND g.attempt IS NULL AND g.finished_at IS NULL
        AND julianday(g.expires_at)>julianday(?3) AND w.state='claimed' AND w.kind='publish'
        AND NOT EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.task=g.task AND r.finished_at IS NULL)"),
        params![task,operation,at,previous],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,
           r.get::<_,String>(4)?,r.get::<_,i64>(5)?,r.get::<_,String>(6)?,r.get::<_,String>(7)?,r.get::<_,i64>(8)?,r.get::<_,i64>(9)?,r.get::<_,bool>(10)?,r.get::<_,String>(11)?)))
           .optional().map_err(sql)?;
    let Some((day,actor,editor,revision,fingerprint,after,sha,original_doc,tab,window,allow_missing_once,expires))=e else{return Ok(None)};
    if packet["editor"]!=editor||packet["revision"]!=revision||packet["fingerprint"]!=fingerprint||
      packet["material"]["markdown_stream"]!=true||!layout_resume_original(c,task,operation,&editor,revision,&fingerprint)?||
      !crate::article_delivery::package(c,&day,task,&actor).is_ok_and(|p|p.revision==revision&&p.fingerprint==fingerprint&&
           (if after== -1{saved_only&&!allow_missing_once&&p.metadata()["cover"]==sha}
            else{p.images.iter().any(|m|m.after as i64==after&&m.id==sha)})) {
        return Ok(None)
    }
    Ok(Some((json!({"prior_attempt":previous,"after":after,"source_sha":sha,"original_document_id":original_doc,"original_tab_id":tab,"original_window_id":window,"allow_missing_once":allow_missing_once,"use_saved_only":saved_only}),expires)))
}

fn list_in_progress(c:&Connection)->ApiResult<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM x_list_intake_jobs WHERE state='claimed' AND finished_at IS NULL)",
        [],|r|r.get(0)).map_err(sql)
}

pub(crate) fn plan_slot_repair(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,editor:&str,
    pack:&crate::article_delivery::Pack)->ApiResult<()>{
    if task!=487||pack.revision!=2||pack.images.first().is_none_or(|i|i.after!=3)||
       !crate::task_admin::dispatch_enabled(c,"x_article")?||
       !layout_resume_original(c,task,operation,editor,pack.revision,&pack.fingerprint)?||
       list_in_progress(c)?{
        return Err(no("仅限 #487 的原稿 rev2 第一个图位，且不得占用在办名单班"));
    }
    let source:Option<String>=c.query_row("SELECT result FROM article_transport_runs
        WHERE task=?1 AND operation=?2 AND action='editor_snapshot_ordered' AND attempt=1 AND finished_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE task=?1 AND (finished_at IS NULL OR json_extract(result,'$.status')='access_stop'))",
        params![task,operation],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let proof=source.and_then(|s|serde_json::from_str::<Value>(&s).ok()).unwrap_or_default();
    let e=&proof["evidence"];
    let cover=e["cover"]["id"].as_str().filter(|s|!s.is_empty()&&s.len()<=100&&
        s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'-'||b==b'_'));
    let Some(cover)=cover.filter(|_|proof["status"]=="editor_snapshot_observed"&&e["editor"]==editor&&
        e["account"]==ACCOUNT&&e["revision"]==pack.revision&&e["fingerprint"]==pack.fingerprint&&
        e["title_matches"]==true&&e["text_matches"]==true&&e["observed_blocks"]==49&&
        e["cover_count"]==1&&e["cover"]["loaded"]==true&&e["cover"]["journal_matches"]==true&&
        e["inline_count"]==0&&e["journal_pending"]=="inline:3"&&e["after_3"]["ordered_model_stable"]==true&&
        e["after_3"]["ordered_model"]["state"]=="no_model_gap"&&e["after_3"]["ordered_model"]["gap_count"]==0)
        else{return Err(no("缺少已结的同稿有序零段、原封面和无正文图回执"));};
    let now=chrono::Utc::now();let at=now.to_rfc3339();
    if c.execute("INSERT OR IGNORE INTO article_editor_slot_repairs
        (operation,task,day,actor,editor,revision,fingerprint,cover_id,asked_at,expires_at)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
        params![operation,task,day,actor,editor,pack.revision,pack.fingerprint,cover,at,
            (now+chrono::Duration::minutes(10)).to_rfc3339()]).map_err(sql)?!=1{
        return Err(no("原单已登记该图位纠正，不重新派发或按键"));
    }
    Ok(())
}

pub(crate) fn claim_slot_insert(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,
    document:&str,cover:&str)->ApiResult<()>{
    if task!=487||document.len()!=32||!document.bytes().all(|b|b.is_ascii_hexdigit())||
       !crate::task_admin::dispatch_enabled(c,"x_article")?||list_in_progress(c)?{
        return Err(no("单次图位操作不在允许范围"));
    }
    let row:Option<(String,i64,String)>=c.query_row("SELECT editor,revision,fingerprint FROM article_editor_slot_repairs
        WHERE task=?1 AND operation=?2 AND day=?3 AND actor=?4 AND cover_id=?5 AND insert_intent_at IS NULL
        AND julianday(expires_at)>julianday('now')",
        params![task,operation,day,actor,cover],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))
        .optional().map_err(sql)?;
    let Some((editor,revision,fingerprint))=row else{return Err(no("图位操作已领、过期或与原封面不符"));};
    let current=crate::article_delivery::package(c,day,task,actor)?;
    if current.revision!=revision||current.fingerprint!=fingerprint||
       !layout_resume_original(c,task,operation,&editor,revision,&fingerprint)?{
        return Err(no("原稿绑定或审定版已变化"));
    }
    if c.execute("UPDATE article_editor_slot_repairs SET insert_intent_at=?3,document_id=?4
        WHERE task=?1 AND operation=?2 AND insert_intent_at IS NULL",
        params![task,operation,chrono::Utc::now().to_rfc3339(),document]).map_err(sql)?!=1{
        return Err(no("该位置的分段意图已经登记"));
    }
    Ok(())
}

fn finished_slot_repair(c:&Connection,task:i64,operation:&str,corrected_at:&str)->ApiResult<bool>{
    if task!=487||corrected_at.len()>45{return Ok(false)}
    c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs r JOIN article_editor_slot_repairs g
        ON g.task=r.task AND g.operation=r.operation
        WHERE r.task=?1 AND r.operation=?2 AND r.action='editor_slot_repair' AND r.attempt=1 AND r.finished_at=?3
        AND g.insert_intent_at IS NOT NULL AND json_extract(r.result,'$.evidence.key_dispatched')=1
        AND json_extract(r.result,'$.evidence.document_id')=g.document_id
        AND json_extract(r.result,'$.status')='not_completed'
        AND json_extract(r.result,'$.reason')='article_slot_unexpected_model_change')
        AND NOT EXISTS(SELECT 1 FROM article_transport_runs WHERE task=?1 AND operation=?2 AND json_extract(result,'$.status')='access_stop')",
        params![task,operation,corrected_at],|r|r.get(0)).map_err(sql)
}

pub(crate) fn plan_model_inventory(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,corrected_at:&str)->ApiResult<()>{
    if !finished_slot_repair(c,task,operation,corrected_at)?||list_in_progress(c)?||
       !crate::task_admin::dispatch_enabled(c,"x_article")?{
        return Err(no("须对应已办的本单图位纠正回执，且不得占用在办名单"));
    }
    let previous:Option<String>=c.query_row("SELECT json_object('asked_at',asked_at,'expires_at',expires_at,
        'result',result,'attempt',attempt) FROM article_readonly_rechecks WHERE task=?1 AND operation=?2
        AND action='editor_snapshot_ordered'",params![task,operation],|r|r.get(0)).optional().map_err(sql)?;
    let now=chrono::Utc::now();
    let at=now.to_rfc3339();
    if c.execute("UPDATE article_readonly_rechecks SET asked_at=?6,expires_at=?7,result=NULL,attempt=NULL,after_slot_repair_at=?5
        WHERE task=?1 AND operation=?2 AND day=?3 AND actor=?4 AND action='editor_snapshot_ordered'
        AND result IS NOT NULL AND attempt=1 AND after_slot_repair_at IS NULL
        AND EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.task=?1 AND r.operation=?2
            AND r.action='editor_snapshot_ordered' AND r.attempt=1 AND r.finished_at IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM article_transport_runs WHERE task=?1 AND (finished_at IS NULL
            OR (operation=?2 AND action='editor_snapshot_ordered' AND attempt<>1)))",
        params![task,operation,day,actor,corrected_at,at,(now+chrono::Duration::minutes(10)).to_rfc3339()])
        .map_err(sql)?!=1{
        return Err(no("原有序只读回执未结案，或纠正后盘点已登记；不会再派"));
    }
    crate::browser_work::event(c,task,"article-readonly-recheck-request",
        &json!({"operation":operation,"run_action":"editor_snapshot_ordered","after_slot_repair_at":corrected_at,
            "previous_grant":previous.and_then(|s|serde_json::from_str::<Value>(&s).ok()),
            "actor":actor,"at":at}).to_string())
}

pub(crate) fn layout_resume_original(c:&Connection,task:i64,operation:&str,editor:&str,revision:i64,fingerprint:&str)->ApiResult<bool>{
    c.query_row("SELECT EXISTS(SELECT 1 FROM article_workbench_receipts b JOIN firefox_article_work f USING(task)
        WHERE b.task=?1 AND b.operation=?2 AND f.object=?3 AND f.rev=?4 AND f.digest=?5
          AND b.layout IS NULL AND b.preview IS NULL AND b.reopened IS NULL AND b.intent_at IS NULL AND b.public IS NULL
          AND f.release_at IS NULL AND f.public_url IS NULL
          AND NOT EXISTS(SELECT 1 FROM x_local_dispatch WHERE task=?1))",
        params![task,operation,editor,revision,fingerprint],|r|r.get(0)).map_err(sql)
}

fn layout_resume_grant(c:&Connection,task:i64,operation:&str,at:&str,packet:&Value,stream_capable:bool,media_only:bool)->ApiResult<Option<(i64,String,Option<&'static str>)>>{
    let table=if media_only{"article_saved_media_readbacks"}else{"article_layout_resumes"};
    let entry:Option<(String,String,String,i64,String,i64,String)>=c.query_row(
        &format!("SELECT g.day,g.actor,g.editor,g.revision,g.fingerprint,g.after_block,g.expires_at
         FROM {table} g JOIN role_work w ON w.id=g.task AND w.day=g.day AND w.assignee=g.actor
         WHERE g.task=?1 AND g.operation=?2 AND g.attempt IS NULL AND g.finished_at IS NULL
          AND julianday(g.expires_at)>julianday(?3) AND w.state='claimed' AND w.kind='publish'
          AND NOT EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.task=g.task AND r.finished_at IS NULL)"),
        params![task,operation,at],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?)))
        .optional().map_err(sql)?;
    let Some((day,actor,editor,revision,fingerprint,after,expires))=entry else{return Ok(None)};
    if packet["editor"]==editor && packet["revision"]==revision && packet["fingerprint"]==fingerprint &&
       layout_resume_original(c,task,operation,&editor,revision,&fingerprint)? &&
       matches!(crate::browser_work::article_workbench::bound_editor(c,task),Ok(Some(current)) if current==editor) &&
       crate::article_delivery::package(c,&day,task,&actor).is_ok_and(|p|p.revision==revision&&p.fingerprint==fingerprint){
        if media_only{return Ok(Some((after,expires,Some("saved_media_readback"))));}
        let stream_prior:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs WHERE task=?1 AND operation=?2
            AND action='layout' AND attempt=1 AND json_extract(result,'$.reason')='article_stream_tail_unconfirmed')",
            params![task,operation],|r|r.get(0)).map_err(sql)?;
        let saved_prior:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs WHERE task=?1 AND operation=?2 AND action='layout' AND attempt=1
            AND json_extract(result,'$.reason')='article_readback_unconfirmed' AND json_extract(result,'$.phase')=?3)",
            params![task,operation,format!("stream_paste:{after}")],|r|r.get(0)).map_err(sql)?;
        let mode=if saved_prior{
            let pack=crate::article_delivery::package(c,&day,task,&actor)?;
            if !stream_capable||after!=pack.blocks.len() as i64||!saved_body_evidence(c,task,operation,&editor,&pack)?{return Ok(None)}
            Some("saved_body_cover")
        }else if stream_prior{
            if !stream_capable||packet["material"]["markdown_stream"]!=true{return Ok(None)}
            let Some(mode)=stream_resume_state(c,task,operation,&editor,revision,&fingerprint,after as usize)?else{return Ok(None)};
            Some(mode)
        } else{None};
        Ok(Some((after,expires,mode)))
    }else{Ok(None)}
}

pub(crate) fn projection(c:&Connection,task:i64,operation:Option<&str>)->ApiResult<Value>{
    let driver:Option<(String,String)>=c.query_row("SELECT version,last_seen_at FROM article_transport_driver WHERE id=1",
        [],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
    let online=driver.as_ref().and_then(|(_,seen)|chrono::DateTime::parse_from_rfc3339(seen).ok())
        .is_some_and(|seen|(0..=90).contains(&chrono::Utc::now().signed_duration_since(seen).num_seconds()));
    let mut runs=Vec::new();
    if let Some(operation)=operation{
        let mut q=c.prepare("SELECT action,attempt,offered_at,finished_at,result FROM article_transport_runs
            WHERE task=?1 AND operation=?2 ORDER BY offered_at,action,attempt").map_err(sql)?;
        let rows=q.query_map(params![task,operation],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?,r.get::<_,String>(2)?,
            r.get::<_,Option<String>>(3)?,r.get::<_,Option<String>>(4)?))).map_err(sql)?;
        for row in rows{
            let (action,attempt,offered_at,finished_at,result)=row.map_err(sql)?;
            let result=result.and_then(|s|serde_json::from_str::<Value>(&s).ok());
            runs.push(json!({"action":action,"attempt":attempt,"offered_at":offered_at,"finished_at":finished_at,
                "result":result.as_ref().map(|r|r["status"].clone()),
                "reason":result.as_ref().map(|r|r.get("stop").unwrap_or(&r["reason"]).clone()),
                "rejection":result.as_ref().filter(|r|r["server_rejected"]==true).map(|r|r["evidence"].clone()),
                "editor_snapshot":result.as_ref().filter(|_|matches!(action.as_str(),"editor_snapshot"|"editor_snapshot_ordered")),
                "editor_slot_repair":result.as_ref().filter(|_|action=="editor_slot_repair"),
                "layout_resume_evidence":result.as_ref().filter(|r|action=="layout"&&attempt==2&&
                    matches!(r["reason"].as_str(),Some("article_inline_resume_slot_missing"|"article_untracked_media"|"article_inline_position_changed")))
                    .map(|r|r["evidence"].clone())}));
        }
    }
    let requested=match operation {
        Some(op)=>c.query_row("SELECT url,requested_at FROM article_public_readback_requests
            WHERE task=?1 AND operation=?2",params![task,op],|r|
            Ok(json!({"url":r.get::<_,String>(0)?,"requested_at":r.get::<_,String>(1)?})))
            .optional().map_err(sql)?,
        None=>None,
    };
    let recheck=match operation{
        Some(op)=>c.query_row("SELECT action,asked_at,expires_at,result,attempt,after_slot_repair_at FROM article_readonly_rechecks
            WHERE task=?1 AND operation=?2 ORDER BY asked_at DESC LIMIT 1",params![task,op],|r|
            Ok(json!({"action":r.get::<_,String>(0)?,"asked_at":r.get::<_,String>(1)?,
                "expires_at":r.get::<_,String>(2)?,"result":r.get::<_,Option<String>>(3)?,
                "attempt":r.get::<_,Option<i64>>(4)?,
                "after_slot_repair_at":r.get::<_,Option<String>>(5)?}))).optional().map_err(sql)?,
        None=>None,
    };
    let layout_resume=match operation{
        Some(op)=>c.query_row("SELECT actor,editor,revision,after_block,asked_at,expires_at,attempt,finished_at
            FROM article_layout_resumes WHERE task=?1 AND operation=?2",params![task,op],|r|
            Ok(json!({"actor":r.get::<_,String>(0)?,"editor":r.get::<_,String>(1)?,"revision":r.get::<_,i64>(2)?,
                "after":r.get::<_,i64>(3)?,"asked_at":r.get::<_,String>(4)?,"expires_at":r.get::<_,String>(5)?,
                "attempt":r.get::<_,Option<i64>>(6)?,"finished_at":r.get::<_,Option<String>>(7)?})))
            .optional().map_err(sql)?,
        None=>None,
    };
    let slot_repair=match operation{
        Some(op)=>c.query_row("SELECT asked_at,expires_at,insert_intent_at FROM article_editor_slot_repairs
            WHERE task=?1 AND operation=?2",params![task,op],|r|Ok(json!({"asked_at":r.get::<_,String>(0)?,
                "expires_at":r.get::<_,String>(1)?,"insert_intent_at":r.get::<_,Option<String>>(2)?})))
             .optional().map_err(sql)?,
        None=>None,
    };
    Ok(json!({"capability":CAPABILITY,"editor_slot_repair_supported":task==487,"editor_slot_repair":slot_repair,"layout_resume_supported":true,"editor_snapshot_supported":true,"editor_snapshot_ordered_supported":true,"layout_resume":layout_resume,"online":online,"engine":"chrome",
        "version":driver.as_ref().map(|(v,_)|v),"last_seen_at":driver.as_ref().map(|(_,at)|at),
        "channel_enabled":crate::task_admin::dispatch_enabled(c,"x_article")?,
        "public_readback_request_supported":true,"public_readback_request":requested,
        "readonly_recheck_supported":true,"readonly_recheck":recheck,"runs":runs}))
}

// 执行包与 Inspect 的投影同源:editor 在 firefox_article_work.object,
// material/revision/fingerprint 在账本 expected 顶层(即 read_receipts
// 里的 "package" 本体,没有包装层)。
fn packet_from_parts(operation:&str,object:&str,expected:&Value)->Value{
    json!({"operation":operation,"account":ACCOUNT,
        "editor":object,
        "draft_id":object.strip_prefix(EDITOR),
        "material":expected["material"],
        "revision":expected["revision"],
        "fingerprint":expected["fingerprint"]})
}

// 装版是写动作:articles.js 只接受 prepare_layout 签发的 adapter_required 包。
// 派发表的收据行存在本身就是已领取装版的证明(装版由人办理 prepare_layout
// 建立账本),这里沿同一形状补签执行字段,不是重新授权。
fn layout_packet(operation:&str,object:&str,expected:&Value)->Value{
    let mut packet=packet_from_parts(operation,object,expected);
    packet["execution"]="adapter_required".into();
    packet
}

fn load_receipts(c:&Connection)->rusqlite::Result<Vec<(i64,String,String,String)>>{
    let mut q=c.prepare("SELECT b.task,b.operation,b.expected,w.object
        FROM article_workbench_receipts b JOIN firefox_article_work w USING(task)
        ORDER BY b.started_at")?;
    let rows=q.query_map([],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

fn due_submissions(c:&Connection,at:&str,include_inflight:bool)->ApiResult<Vec<(i64,String,String,String,String,String)>> {
    let mut q=c.prepare("SELECT d.task,d.day,d.due,b.operation,b.expected,f.object
        FROM x_local_dispatch d LEFT JOIN x_dispatch_windows w USING(task)
        JOIN article_workbench_receipts b USING(task) JOIN firefox_article_work f USING(task)
        JOIN role_work rw ON rw.id=d.task AND rw.day=d.day AND rw.assignee=d.actor
        WHERE d.carrier='article_workbench' AND d.state='ready_for_browser' AND d.intent IS NULL
        AND d.account=?3 AND rw.kind='publish' AND rw.state='claimed'
        AND b.intent_at IS NULL AND b.public IS NULL AND f.public_url IS NULL
        AND julianday(d.due)<=julianday(?1)
        AND julianday(coalesce(w.catchup_closes,w.closes,datetime(d.due,'+5 minutes')))>julianday(?1)
        AND NOT EXISTS(SELECT 1 FROM article_transport_runs r WHERE r.operation=b.operation
          AND ((r.action='submit_due' AND (?2=0 OR r.finished_at IS NOT NULL
            OR julianday(r.offered_at)<=julianday(?1,'-90 seconds'))) OR json_extract(r.result,'$.status')='access_stop'))
        ORDER BY d.due,d.task").map_err(sql)?;
    let rows=q.query_map(params![at,include_inflight,ACCOUNT],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,
        r.get(3)?,r.get(4)?,r.get(5)?))).map_err(sql)?;
    let mut eligible=Vec::new();
    for row in rows {
        let row:(i64,String,String,String,String,String)=row.map_err(sql)?;
        if crate::x_dispatch::live_article_gate(c,ACCOUNT,row.0)?.is_none() {
            eligible.push(row);
        }
    }
    Ok(eligible)
}

// 短帖先回收已经发出的本次回执；失联超过原短帖的 60 秒对账起点后，
// 别让一张待核单长期冻结长文。这只是等待已开始的读取，不触发新请求。
pub(crate) fn short_readback_in_progress(c:&Connection,now:chrono::DateTime<chrono::Utc>)->ApiResult<bool> {
    let since=(now-chrono::Duration::seconds(READBACK_HEAD_START_SECONDS)).to_rfc3339();
    c.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_jobs
        WHERE purpose='publish' AND state='unknown' AND receipt IS NULL
        AND julianday(intent_at)>julianday(?1) AND julianday(intent_at)<=julianday(?2))",
        params![since,now.to_rfc3339()],|r|r.get(0)).map_err(sql)
}

pub(crate) fn article_precedes_short(c:&Connection,now:chrono::DateTime<chrono::Utc>)->ApiResult<bool> {
    let at=now.to_rfc3339();
    let since=(now-chrono::Duration::seconds(READBACK_HEAD_START_SECONDS)).to_rfc3339();
    if c.query_row("SELECT EXISTS(SELECT 1 FROM x_local_dispatch d
        JOIN article_workbench_receipts b USING(task) JOIN article_transport_runs r
          ON r.task=d.task AND r.operation=b.operation AND r.action='submit_due'
        WHERE d.carrier='article_workbench' AND d.account=?3 AND d.state='intent' AND b.public IS NULL
        AND r.finished_at IS NULL AND julianday(d.intent)>julianday(?1) AND julianday(d.intent)<=julianday(?2))",
        params![since,at,ACCOUNT],|r|r.get::<_,bool>(0)).map_err(sql)? {
        return Ok(true);
    }
    if !crate::task_admin::dispatch_enabled(c,"x_article")? ||
        crate::browser_work::held_for(c,ACCOUNT,LANE)?.is_some() {
        return Ok(false);
    }
    let online:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_driver
        WHERE id=1 AND julianday(last_seen_at) BETWEEN julianday(?1,'-90 seconds') AND julianday(?1))",
        [&at],|r|r.get(0)).map_err(sql)?;
    Ok(online && due_submissions(c,&at,true)?.iter().any(|(_,_,_,_,expected,object)|
        !object.is_empty() && serde_json::from_str::<Value>(expected).is_ok_and(|v|!v.is_null())))
}

// 推导下一个可派发动作。返回 (task, day, action, packet, public_url)。
// 优先级:submit_due（时钟已放行到点,过期不候）在前,其余按账本先后。
fn derive(tx:&Connection,at:&str,attempt_echo:bool,profile_readback:bool,public_identity_recheck:bool,layout_resume:bool,stream_capable:bool,picker_capable:bool,picker_recheck:bool,stream_persistence:bool,media_visibility:bool,editor_hydration:bool,visual_media:bool,stream_checkpoint:bool,persisted_side:bool,editor_snapshot:bool,editor_snapshot_ordered:bool,slot_repair:bool,model_inventory:bool,saved_cover_capable:bool,saved_media_capable:bool)->ApiResult<Option<Value>>{
    // 长文开关或账号停点在：整条通道静默,不派任何动作。
    if !crate::task_admin::dispatch_enabled(tx,"x_article")?{
        return Ok(None);
    }
    if crate::browser_work::held_for(tx,ACCOUNT,LANE)?.is_some(){
        return Ok(None);
    }
    let mut candidates=Vec::new();
    for job in crate::browser_work::article_workbench::creation_transport_jobs(tx)?{
        candidates.push((2,job));
    }
    // —— 链式动作:装版 → 私有预览 → 重开 ——
    for (task,operation,expected_raw,object) in load_receipts(tx).map_err(sql)?{
        let expected:Value=serde_json::from_str(&expected_raw).unwrap_or_default();
        if expected.is_null(){continue}
        // 读 article_workbench_receipts 的相位列
        let cols:(Option<String>,Option<String>,Option<String>,Option<String>,Option<String>)=tx.query_row(
            "SELECT b.layout,b.preview,b.reopened,coalesce(d.intent,b.intent_at),b.public
             FROM article_workbench_receipts b LEFT JOIN x_local_dispatch d
               ON d.task=b.task AND d.carrier='article_workbench' WHERE b.task=?1",
            [task],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?)))
            .optional().map_err(sql)?.unwrap_or_default();
        if cols.4.is_some(){continue} // 原帖已核,链条终结
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM article_layout_resumes g JOIN article_transport_runs r
            ON r.operation=g.operation AND r.action='layout' AND r.attempt=g.attempt
            WHERE g.task=?1 AND g.operation=?2 AND r.finished_at IS NULL)",
            params![task,operation],|r|r.get::<_,bool>(0)).map_err(sql)?{continue}
        if let Some(intent)=cols.3.as_deref(){
            if let Some(job)=public_job(tx,task,&operation,&object,&expected)?{
                candidates.push((3_i32,job));
            } else if profile_readback && expected["material"]["title"].as_str().is_some_and(|t| !t.is_empty()) {
                let mut packet=packet_from_parts(&operation,&object,&expected);
                let window_end=profile_readback_deadline(tx,task,intent)?;
                packet["profile_lookup"]=json!({"url":PROFILE,"intent_at":intent,"window_end":window_end});
                candidates.push((3,json!({"task":task,"action":"observe_profile",
                    "operation":operation,"packet":packet})));
            }
            continue;
        }
        if cols.0.is_none(){
            if task==487&&slot_repair&&attempt_echo&&!list_in_progress(tx)? {
                let grant:Option<(String,String,String,String,i64,String)>=tx.query_row(
                    "SELECT g.editor,g.expires_at,g.cover_id,g.actor,g.revision,g.fingerprint FROM article_editor_slot_repairs g
                    JOIN role_work w ON w.id=g.task WHERE g.task=?1 AND g.operation=?2 AND julianday(g.expires_at)>julianday(?3)
                    AND g.insert_intent_at IS NULL AND w.assignee=g.actor AND w.day=g.day AND w.state='claimed'
                    AND NOT EXISTS(SELECT 1 FROM article_transport_runs WHERE task=?1 AND
                      (finished_at IS NULL OR action='editor_slot_repair'))",
                    params![task,operation,at],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?)))
                    .optional().map_err(sql)?;
                if let Some((editor,expires,cover,_actor,revision,fingerprint))=grant{
                    if editor==object&&expected["revision"]==revision&&expected["fingerprint"]==fingerprint&&
                       layout_resume_original(tx,task,&operation,&editor,revision,&fingerprint)?{
                        let mut packet=packet_from_parts(&operation,&object,&expected);
                        packet["execution"]=json!("editor_slot_once");
                        packet["expires_at"]=json!(expires);
                        packet["slot_repair"]=json!({"after":3,"cover_id":cover});
                        candidates.push((2,json!({"task":task,"action":"editor_slot_repair","operation":operation,"packet":packet})));
                        continue;
                    }
                }
            }
            let snapshot_pending:Option<(String,Option<String>)>=tx.query_row("SELECT g.action,g.after_slot_repair_at FROM article_readonly_rechecks g
                WHERE g.task=?1 AND g.operation=?2 AND g.action IN ('editor_snapshot','editor_snapshot_ordered')
                  AND g.result IS NULL
                  AND (julianday(g.expires_at)>julianday(?3) OR EXISTS(SELECT 1 FROM article_transport_runs r
                    WHERE r.task=g.task AND r.operation=g.operation AND r.action=g.action AND r.attempt=g.attempt AND r.finished_at IS NULL))
                  ORDER BY g.asked_at LIMIT 1",
                params![task,operation,at],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
            if let Some((snapshot_action,repair_at))=snapshot_pending{
                let supported=if let Some(repair_at)=repair_at.as_deref(){
                    editor_snapshot_ordered&&model_inventory&&!list_in_progress(tx)?&&
                        finished_slot_repair(tx,task,&operation,repair_at)?
                }else if snapshot_action=="editor_snapshot_ordered"{editor_snapshot_ordered}else{editor_snapshot};
                if supported&&attempt_echo&&layout_resume_original(tx,task,&operation,&object,
                     expected["revision"].as_i64().unwrap_or_default(),expected["fingerprint"].as_str().unwrap_or_default())?{
                    let mut packet=packet_from_parts(&operation,&object,&expected);
                    packet["execution"]=json!("editor_snapshot_read_only");
                    if let Some(repair_at)=repair_at{packet["after_slot_repair_at"]=json!(repair_at);}
                    candidates.push((2,json!({"task":task,"action":snapshot_action,"operation":operation,"packet":packet})));
                }
                continue;
            }
            candidates.push((2,json!({"task":task,"action":"layout","operation":operation,
                "packet":layout_packet(&operation,&object,&expected)})));
            continue;
        }
        if cols.1.is_none(){
            candidates.push((2,json!({"task":task,"action":"private_preview","operation":operation,
                "packet":packet_from_parts(&operation,&object,&expected)})));
            continue;
        }
        if cols.2.is_none(){
            candidates.push((2,json!({"task":task,"action":"reopen_draft","operation":operation,
                "packet":packet_from_parts(&operation,&object,&expected)})));
            continue;
        }
        // 相位齐全但尚未排期/提交:等待人办 schedule,无浏览器动作。
    }
    // —— 到点提交:本机时钟已把单标为 ready_for_browser ——
    if !short_readback_in_progress(tx,chrono::Utc::now())? {
        for (task,day,due,operation,expected_raw,object) in due_submissions(tx,at,false)? {
            let expected:Value=serde_json::from_str(&expected_raw).unwrap_or_default();
            if expected.is_null(){continue}
            if object.is_empty(){continue}
            let mut packet=packet_from_parts(&operation,&object,&expected);
            // 最后时限用排期账的实际截止,扩展不得在此之后使用写动作。
            if let Ok(view)=crate::x_dispatch::dispatch_view(tx,&day,task,true){
                if !view.is_null(){
                    packet["expires_at"]=view["effective_deadline_at"].clone();
                }
            }
            candidates.push((1,json!({"task":task,"action":"submit_due","operation":operation,
                "packet":packet,"due_at":due})));
        }
    }
    if candidates.is_empty(){return Ok(None)}
    // 每个相位只派一次；停点回执即使未写到账户停点，也不再自动推进本操作。
    candidates.sort_by_key(|(prio,_)|*prio);
    for (_prio,mut job) in candidates{
        let action=job["action"].as_str().unwrap_or("").to_owned();
        let operation=job["operation"].as_str().unwrap_or("").to_owned();
        let task_id=job["task"].as_i64().unwrap_or(0);
        let stopped:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
            WHERE operation=?1 AND json_extract(result,'$.status')='access_stop')",
            [&operation],|r|r.get(0)).map_err(sql)?;
        if stopped{continue}
        let (total,inflight,last):(i64,i64,i64)=tx.query_row("SELECT count(*),
            coalesce(sum(finished_at IS NULL),0),coalesce(max(attempt),0) FROM article_transport_runs
            WHERE operation=?1 AND action=?2",params![operation,action],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).map_err(sql)?;
        if inflight!=0{continue}
        if matches!(action.as_str(),"observe_profile"|"observe_public")&&tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM article_transport_runs WHERE task=?1 AND operation=?2
             AND action IN ('submit_due','observe_profile','observe_public') AND finished_at IS NULL)",
            params![task_id,operation],|r|r.get::<_,bool>(0)).map_err(sql)?{continue}
        let grant:Option<String>=if readonly_action(&action){
            tx.query_row("SELECT g.expires_at FROM article_readonly_rechecks g JOIN role_work w ON w.id=g.task
                WHERE g.task=?1 AND g.operation=?2 AND g.action=?3 AND g.result IS NULL AND g.attempt IS NULL
                AND julianday(g.expires_at)>julianday(?4) AND g.day=w.day AND g.actor=w.assignee
                AND w.state='claimed'",params![task_id,operation,action,at],|r|r.get(0)).optional().map_err(sql)?
        }else{None};
        let resume=if action=="layout"&&total==last&&(last==1||last>=2&&saved_media_capable)&&attempt_echo&&layout_resume{
            layout_resume_grant(tx,task_id,&operation,at,&job["packet"],stream_capable,last>=2)?
        }else{None};
        if let Some((after,expires,mode))=&resume{
            if *mode==Some("saved_body_cover") && !saved_cover_capable{continue}
            job["packet"]["resume_layout"]=json!({"after":after,"prior_attempt":last});
            if let Some(mode)=mode {job["packet"]["resume_layout"]["stream_state"]=json!(mode);}
            job["packet"]["expires_at"]=json!(expires);
        }
        let picker=if action=="layout"&&total==last&&attempt_echo&&(last==2&&picker_capable||last==3&&picker_recheck){
            picker_resume_grant(tx,task_id,&operation,at,&job["packet"],last)?
        }else{None};
        if let Some((scope,expires))=&picker{
            job["packet"]["resume_picker"]=scope.clone();
            job["packet"]["expires_at"]=json!(expires);
        }
        let saved=if action=="layout"&&total==last&&attempt_echo&&stream_persistence&&(last==4||last==5&&media_visibility||last==6&&editor_hydration||last==7&&visual_media){
            stream_persisted_grant(tx,task_id,&operation,at,&job["packet"],last)?
        }else{None};
        if let Some((scope,expires))=&saved{
            job["packet"]["resume_persisted"]=scope.clone();
            job["packet"]["expires_at"]=json!(expires);
        }
        let checkpoint=if action=="layout"&&last>0&&total==last&&attempt_echo&&stream_checkpoint{
            let standard=stream_checkpoint_grant(tx,task_id,&operation,at,&job["packet"],last,false)?;
            if standard.is_some()||!persisted_side{standard}
            else{stream_checkpoint_grant(tx,task_id,&operation,at,&job["packet"],last,true)?}
        }else{None};
        if let Some((scope,expires))=&checkpoint{
            job["packet"]["resume_checkpoint"]=scope.clone();
            job["packet"]["expires_at"]=json!(expires);
        }
        if matches!(action.as_str(),"editor_snapshot"|"editor_snapshot_ordered"){
            // editor_snapshot 允许重登记：授权行在领取时即写回 attempt（此后 grant.is_none()），
            // 授权行本身就是唯一派发依据；total/last 的首发形状约束会把重登记的新授权
            // 永久挡在派发之外。editor_snapshot_ordered 不可重登记，维持首发形状约束。
            if action=="editor_snapshot_ordered"{
                let prior=if job["packet"]["after_slot_repair_at"].is_string(){1}else{0};
                if total!=prior||last!=prior||grant.is_none(){continue}
            }else if grant.is_none(){continue}
        }
        if (total!=0&&grant.is_none()&&resume.is_none()&&picker.is_none()&&saved.is_none()&&checkpoint.is_none()) || (grant.is_some()&&(!attempt_echo||action=="observe_public"&&!public_identity_recheck)){continue}
        job["attempt"]=json!(last+1);
        if let Some(expires)=grant{
            job["manual_recheck"]=json!(true);
            if matches!(action.as_str(),"observe_public"|"editor_snapshot"|"editor_snapshot_ordered"){job["packet"]["expires_at"]=json!(expires);}
            job["recheck_expires_at"]=json!(expires);
        }
        // 扩展办 command 需要原业务日与办理人;两者取自原单本身,
        // article_workbench::apply 内部仍会复核 actor 是否本单办理人。
        let meta:Option<(String,String)>=tx.query_row("SELECT day,assignee FROM role_work WHERE id=?1",
            [task_id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
        let Some((day,actor))=meta else{continue};
        job["day"]=day.into();
        job["actor"]=actor.into();
        return Ok(Some(job));
    }
    Ok(None)
}

fn valid_public_url(url:&str)->bool {
    url.strip_prefix("https://x.com/ymtuanlive/status/").is_some_and(|id|
        (15..=20).contains(&id.len()) && !id.starts_with('0') && id.bytes().all(|b|b.is_ascii_digit()))
}

fn requested_public_url(c:&Connection,task:i64,operation:&str)->ApiResult<Option<String>> {
    Ok(c.query_row("SELECT url FROM article_public_readback_requests WHERE task=?1 AND operation=?2",
        params![task,operation],|r|r.get(0)).optional().map_err(sql)?)
}

pub(crate) fn request_public_readback(c:&Connection,task:i64,operation:&str,actor:&str,url:&str)->ApiResult<bool> {
    if !valid_public_url(url) {
        return Err(no("请填写 @ymtuanlive 原帖的完整永久链接，去掉查询参数"));
    }
    if let Some(prior)=requested_public_url(c,task,operation)? {
        return if prior==url { Ok(false) } else {Err(no("原单已有对账链接，不能改为另一条"))};
    }
    let offered:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
        WHERE task=?1 AND operation=?2 AND action='observe_public')",params![task,operation],
        |r|r.get(0)).map_err(sql)?;
    if offered {
        return Err(no("原单已经派出一次原帖回读，请核本次回执"));
    }
    c.execute("INSERT INTO article_public_readback_requests(operation,task,url,requested_by,requested_at)
        VALUES(?1,?2,?3,?4,?5)",params![operation,task,url,actor,chrono::Utc::now().to_rfc3339()]).map_err(sql)?;
    Ok(true)
}

pub(crate) fn public_readback_url(c:&Connection,task:i64,operation:&str)->ApiResult<Option<String>>{
    if let Some(url)=requested_public_url(c,task,operation)? {
        return Ok(valid_public_url(&url).then_some(url));
    }
    let result:Option<String>=c.query_row(
        "SELECT result FROM article_transport_runs WHERE task=?1 AND operation=?2 AND action='submit_due'",
        params![task,operation],|r|r.get(0)).optional().map_err(sql)?.flatten();
    let candidate=result.and_then(|s|serde_json::from_str::<Value>(&s).ok())
        .and_then(|v|v["public_url_candidate"].as_str().map(str::to_owned));
    Ok(candidate.filter(|url|valid_public_url(url)))
}

pub(crate) fn profile_readback_deadline(c:&Connection,task:i64,intent:&str)->ApiResult<Option<String>>{
    Ok(c.query_row("SELECT json_extract(payload,'$.expires_at') FROM x_local_dispatch
        WHERE task=?1 AND carrier='article_workbench' AND intent=?2",params![task,intent],
        |r|r.get::<_,Option<String>>(0)).optional().map_err(sql)?.flatten())
}

fn public_job(tx:&Connection,task:i64,operation:&str,object:&str,expected:&Value)->ApiResult<Option<Value>>{
    let Some(url)=public_readback_url(tx,task,operation)? else{return Ok(None)};
    Ok(Some(json!({"task":task,"action":"observe_public","operation":operation,
        "packet":packet_from_parts(operation,object,expected),"public_url":url})))
}

pub(crate) async fn apply(State(app):State<Arc<App>>,h:HeaderMap,Json(v):Json<Value>)->ApiResult<Json<Value>>{
    // 本通道只面向已配对扩展:next/report/command 三个动作都是纯执行通道,
    // 浏览器以外的调用只会白白消耗写动作的一次派发,所以不接受工作台页面
    // 身份。授权步骤不在这条通道上,配对令牌买不来放行、排期或建稿计划。
    crate::extension_jobs::require_paired(&app,&h)?;
    // command 是原单后端的窄代理:apply 自己开自己的事务,外层绝不能再
    // 持一个 IMMEDIATE 事务,否则同库自锁。所以代理动作在事务外先办。
    if v["action"].as_str()==Some("command"){
        let day=v["day"].as_str().filter(|s|s.len()==10).unwrap_or("");
        crate::valid_day(day)?;
        let task_id=v["task"].as_i64().ok_or_else(||no("缺原单编号"))?;
        let actor=v["actor"].as_str().unwrap_or("").trim().to_string();
        if actor.is_empty(){return Err(no("缺办理人"))}
        let command=v["command"].clone();
        let step=command["step"].as_str().unwrap_or("");
        let action=v["run_action"].as_str().unwrap_or("");
        let phase=command["phase"].as_str().unwrap_or("");
        let known_action=matches!(action,"create_draft"|"reconcile_create"|"layout"|
            "private_preview"|"reopen_draft"|"submit_due"|"observe_public"|"observe_profile"|"editor_snapshot"|"editor_snapshot_ordered"|"editor_slot_repair");
        let permitted=known_action && (step=="record_stop" || match (action,step,phase){
            ("create_draft","begin_create"|"bind_created",_)|("reconcile_create","bind_created",_)|
            ("layout"|"submit_due","inspect",_)|("submit_due","claim_scheduled",_)|
            ("editor_slot_repair","claim_editor_slot_insert",_)|
            ("observe_public"|"observe_profile","read_public",_)=>true,
            ("layout","readback","layout")|("private_preview","readback","private_preview")|
            ("reopen_draft","readback","reopened")=>true,
            _=>false,
        });
        if !permitted{
            return Err(invalid(StatusCode::FORBIDDEN,
                "本次派发不允许此执行步骤；授权步骤须在工作台由原角色办理"));
        }
        let operation=command["operation"].as_str().filter(|s|!s.is_empty())
            .ok_or_else(||no("缺本次派发操作号"))?;
        let typed:crate::browser_work::article_workbench::Command=serde_json::from_value(command.clone())
            .map_err(|_|no("执行步骤格式不符"))?;
        return crate::browser_work::article_workbench::apply_transport(&app,day,task_id,&actor,typed,Some((operation,action,supplied_attempt(&v)?))).map(Json);
    }
    let mut c=crate::connection(&app.db)?;
    let tx=c.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(sql)?;
    let at=chrono::Utc::now().to_rfc3339();
    let action=v["action"].as_str().unwrap_or("");
    let response=match action{
        "next"=>{
            let version=v["version"].as_str().filter(|s|!s.is_empty()&&s.len()<=24&&
                s.bytes().all(|b|b.is_ascii_digit()||b==b'.'));
            let Some(version)=version.filter(|_|v["engine"]=="chrome" && v["capability"]==CAPABILITY)else{
                return Err(invalid(StatusCode::CONFLICT,"请使用支持长文通道的 Chrome 工作台扩展"));
            };
            tx.execute("INSERT INTO article_transport_driver VALUES(1,?1,?2) ON CONFLICT(id)
                DO UPDATE SET version=excluded.version,last_seen_at=excluded.last_seen_at",
                params![version,at]).map_err(sql)?;
            let hold=crate::browser_work::held_for(&tx,ACCOUNT,LANE)?;
            let enabled=crate::task_admin::dispatch_enabled(&tx,"x_article")?;
            match derive(&tx,&at,v["attempt_echo"]==true,v["profile_readback"]==true,v["public_identity_recheck"]==true,
                 v["layout_resume"]==LAYOUT_RESUME_CAPABILITY,v["stream_layout_resume"]==STREAM_RESUME_CAPABILITY,v["picker_layout_resume"]==PICKER_RESUME_CAPABILITY,v["picker_binding_recheck"]==PICKER_RECHECK_CAPABILITY,v["stream_media_persistence"]==STREAM_PERSISTENCE_CAPABILITY,v["stream_saved_media_visibility"]==SAVED_MEDIA_VISIBILITY_CAPABILITY,v["stream_saved_editor_hydration"]==SAVED_EDITOR_HYDRATION_CAPABILITY,v["stream_visual_media"]==STREAM_VISUAL_MEDIA_CAPABILITY,v["stream_checkpoint"]==STREAM_CHECKPOINT_CAPABILITY,v["stream_persisted_side"]==PERSISTED_CHECKPOINT_CAPABILITY,v["editor_snapshot"]=="article-editor-read-only-v1",v["editor_snapshot_ordered"]=="article-editor-order-v1",
                 v["editor_slot_repair"]==SLOT_REPAIR_CAPABILITY,v["editor_model_inventory"]=="article-editor-model-inventory-v1",v["saved_body_cover"]=="saved-body-cover-v1",v["saved_media_readback"]=="saved-media-readback-v1")?{
                Some(job)=>{
                    let operation=job["operation"].as_str().unwrap_or("").to_string();
                    let act=job["action"].as_str().unwrap_or("").to_string();
                    let task_id=job["task"].as_i64().unwrap_or(0);
                    let attempt=job["attempt"].as_i64().ok_or_else(||no("派发缺尝试号"))?;
                    tx.execute("INSERT INTO article_transport_runs(operation,action,attempt,task,offered_at) VALUES(?1,?2,?3,?4,?5)",
                        params![operation,act,attempt,task_id,at]).map_err(sql)?;
                    if job["manual_recheck"]==true &&
                        tx.execute("UPDATE article_readonly_rechecks SET attempt=?4
                           WHERE task=?1 AND operation=?2 AND action=?3 AND attempt IS NULL AND result IS NULL",
                           params![task_id,operation,act,attempt]).map_err(sql)?!=1 {
                        return Err(no("这次只读授权已变化，未派发"));
                    }
                    let table=if job["packet"]["resume_layout"]["stream_state"]=="saved_media_readback"{"article_saved_media_readbacks"}else{"article_layout_resumes"};
                    if job["packet"]["resume_layout"].is_object() &&
                       tx.execute(&format!("UPDATE {table} SET attempt=?3 WHERE task=?1 AND operation=?2 AND attempt IS NULL"),
                         params![task_id,operation,attempt]).map_err(sql)?!=1{
                        return Err(no("装版续办已变化，未重复派发"));
                    }
                    if job["packet"]["resume_picker"].is_object()||job["packet"]["resume_persisted"].is_object() {
                        let table=layout_grant_table(attempt);
                        let (claim,_)=layout_grant_fields(attempt);
                        if tx.execute(&format!("UPDATE {table} SET {claim}=?3 WHERE task=?1 AND operation=?2 AND {claim} IS NULL"),
                            params![task_id,operation,attempt]).map_err(sql)?!=1{
                            return Err(no("原文件控件续办已变化，未派发"));
                        }
                    }
                    if job["packet"]["resume_checkpoint"].is_object(){
                        let table=if job["packet"]["resume_checkpoint"]["use_saved_only"]==true{"article_stream_persisted_side_resumes"}
                            else{"article_stream_checkpoint_resumes"};
                        if tx.execute(&format!("UPDATE {table} SET attempt=?3
                             WHERE task=?1 AND operation=?2 AND prior_attempt=?4 AND attempt IS NULL"),
                             params![task_id,operation,attempt,attempt-1]).map_err(sql)?!=1{
                            return Err(no("原图位续办已变化，未重复派发"));
                        }
                    }
                    json!({"job":job,"channel_enabled":enabled})
                },
                None=>json!({"job":null,"channel_enabled":enabled,
                    "lane_hold":hold.map(|h|h["reason"].clone()).unwrap_or(Value::Null)}),
            }
        },
        "report"=>{
            // 客户端回执是原单证据；候选链接只供原帖回读，不代表发布已核实。
            let operation=v["operation"].as_str().unwrap_or("");
            let act=v["run_action"].as_str().unwrap_or("");
            if operation.is_empty()||act.is_empty(){return Err(no("回执缺原操作或动作"))}
            let task_id=v["task"].as_i64().ok_or_else(||no("回执缺原单号"))?;
            let attempt=resolve_attempt(&tx,task_id,operation,act,supplied_attempt(&v)?)?;
            let prior:Option<String>=tx.query_row(
                "SELECT result FROM article_transport_runs WHERE task=?1 AND operation=?2 AND action=?3 AND attempt=?4",
                params![task_id,operation,act,attempt],|r|r.get(0)).map_err(sql)?;
            if act=="editor_snapshot_ordered"&&attempt==2&&v["result"]["status"]=="editor_snapshot_observed"{
                let recorded:Option<String>=tx.query_row("SELECT after_slot_repair_at FROM article_readonly_rechecks
                    WHERE task=?1 AND operation=?2 AND action=?3 AND attempt=2",params![task_id,operation,act],|r|r.get(0))
                    .optional().map_err(sql)?.flatten();
                let e=&v["result"]["evidence"];
                let inventory=&e["model_inventory"];
                if recorded.as_deref()!=inventory["after_slot_repair_at"].as_str()||recorded.is_none()||
                    !valid_model_inventory(inventory)||e.get("text_difference").is_some()||
                    (inventory["stable"]==true&&(e["text_matches"]!=true||e["title_matches"]!=true||e["observed_blocks"]!=49)){
                    return Err(no("纠正后盘点缺少本次修正绑定或仅结构的完整行证据"));
                }
            }
            if act=="editor_slot_repair"&&matches!(v["result"]["status"].as_str(),
                Some("slot_already_present"|"slot_inserted_verified")){
                let result=&v["result"];let evidence=&result["evidence"];
                let inserted=result["status"]=="slot_inserted_verified";
                let proof=if inserted{&evidence["readback"]}else{&evidence["original"]};
                let recorded:Option<(Option<String>,Option<String>)>=tx.query_row("SELECT insert_intent_at,document_id
                    FROM article_editor_slot_repairs WHERE task=?1 AND operation=?2",
                    params![task_id,operation],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(sql)?;
                let matches_intent=recorded.is_some_and(|(intent,document)|if inserted{
                    intent.is_some()&&document.as_deref()==evidence["document_id"].as_str()&&
                    evidence["intent_acknowledged"]==true&&evidence["key_dispatched"]==true
                }else{intent.is_none()&&evidence["intent_requested"]==false&&evidence["key_dispatched"]==false});
                if !matches_intent||evidence["after_block"]!=3||proof["blocks"]!=49||
                    proof["title_and_text_match"]!=true||proof["cover_matches"]!=true||proof["inline_count"]!=0||
                    proof["gap"]["state"]!="unique_model_blank"||proof["gap"]["gap_count"]!=1{
                    return Err(no("图位回执与原稿证据或单次意图不符"));
                }
            }
            let result=serde_json::to_string(&v["result"]).map_err(anyhow::Error::from)?;
            if let Some(prior)=prior{
                if prior==result{return Ok(Json(json!({"ok":true})))}
                if readonly_action(act) && serde_json::from_str::<Value>(&prior).is_ok_and(|r|r["server_rejected"]==true){
                    return Ok(Json(json!({"ok":true,"server_rejection_preserved":true})));
                }
                return Err(no("该派发已有回执,保留第一次记录"));
            }
            tx.execute("UPDATE article_transport_runs SET finished_at=?5,result=?6
                WHERE task=?1 AND operation=?2 AND action=?3 AND attempt=?4",
                params![task_id,operation,act,attempt,at,result]).map_err(sql)?;
            finish_recheck(&tx,task_id,operation,act,attempt,&at)?;
            crate::browser_work::event(&tx,task_id,"article-transport-report",
                &json!({"operation":operation,"run_action":act,"attempt":attempt,"result":v["result"],"at":at}).to_string())?;
            json!({"ok":true})
        },
        _=>return Err(no("未知动作")),
    };
    tx.commit().map_err(sql)?;
    Ok(Json(response))
}

fn valid_model_inventory(inventory:&Value)->bool{
    let Some(stable)=inventory["stable"].as_bool() else{return false};
    let Some(rows)=inventory["rows"].as_array() else{return false};
    if !inventory.as_object().is_some_and(|m|m.len()==3){return false}
    if !stable{return rows.is_empty()}
    if !(49..=128).contains(&rows.len()){return false}
    let mut previous=None;
    for (i,r) in rows.iter().enumerate(){
        if !r.as_object().is_some_and(|m|m.len()==6)||r["row"]!=(i+1)||
            !r["visible"].is_boolean()||r.get("approved_block").is_none()||
            r.get("previous_approved")!=Some(&json!(previous))||
            r.get("next_approved").is_none(){return false}
        let expected=previous.unwrap_or(0)+1;
        if let Some(n)=r["approved_block"].as_u64(){
            if n!=expected||!matches!(r["kind"].as_str(),Some("p"|"h2"|"h3"|"ol"|"ul"|"hr")){return false}
            previous=Some(n);
        } else if !r["approved_block"].is_null()||
            !matches!(r["kind"].as_str(),Some("empty"|"media"|"unmapped_text")){return false}
        let next=previous.unwrap_or(0)+1;
        if r["next_approved"]!=json!((next<=49).then_some(next)){return false}
    }
    previous==Some(49)
}

fn supplied_attempt(v:&Value)->ApiResult<Option<i64>>{
    if v["attempt"].is_null(){return Ok(None)}
    v["attempt"].as_i64().filter(|n|*n>0).map(Some).ok_or_else(||no("无效尝试号"))
}

fn resolve_attempt(c:&Connection,task:i64,operation:&str,action:&str,attempt:Option<i64>)->ApiResult<i64>{
    let (count,first):(i64,Option<i64>)=c.query_row(
        "SELECT count(*),min(attempt) FROM article_transport_runs WHERE task=?1 AND operation=?2 AND action=?3",
        params![task,operation,action],|r|Ok((r.get(0)?,r.get(1)?))).map_err(sql)?;
    let n=match attempt{
        Some(n)=>n,
        None if count==1&&first==Some(1)=>1,
        None=>return Err(no("请指明原单实际领取的尝试号")),
    };
    let exists:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
        WHERE task=?1 AND operation=?2 AND action=?3 AND attempt=?4)",
        params![task,operation,action,n],|r|r.get(0)).map_err(sql)?;
    if exists{Ok(n)}else{Err(no("尝试号未派给此原单"))}
}

pub(crate) fn require_offer(c:&Connection,day:&str,task:i64,actor:&str,operation:&str,action:&str,attempt:Option<i64>)->ApiResult<i64> {
    let n=resolve_attempt(c,task,operation,action,attempt)?;
    let offered:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs run
        JOIN role_work w ON w.id=run.task
        WHERE run.task=?1 AND run.operation=?2 AND run.action=?3 AND run.finished_at IS NULL
        AND w.day=?4 AND w.assignee=?5 AND run.attempt=?6
        AND NOT EXISTS(SELECT 1 FROM article_readonly_rechecks g WHERE g.task=run.task
          AND g.operation=run.operation AND g.action=run.action AND g.attempt=run.attempt
          AND (g.result IS NOT NULL OR julianday(g.expires_at)<=julianday('now'))))",
        params![task,operation,action,day,actor,n],|r|r.get(0)).map_err(sql)?;
    if !offered{return Err(invalid(StatusCode::FORBIDDEN,"本原单没有这项仍在办理的派发"));}
    if action=="layout"&&n>1{
        let table=layout_grant_table(n);
        let (claim,finished)=layout_grant_fields(n);
        let mut checkpoint=None;
        for table in ["article_stream_checkpoint_resumes","article_stream_persisted_side_resumes","article_saved_media_readbacks"]{
            checkpoint=c.query_row(&format!("SELECT editor,revision,fingerprint FROM {table}
                WHERE task=?1 AND operation=?2 AND attempt=?3 AND day=?4 AND actor=?5 AND finished_at IS NULL
                  AND julianday(expires_at)>julianday('now')"),params![task,operation,n,day,actor],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))
                .optional().map_err(sql)?;
            if checkpoint.is_some(){break}
        }
        let grant:Option<(String,i64,String)>=if checkpoint.is_some(){checkpoint}else{c.query_row(&format!("SELECT editor,revision,fingerprint FROM {table}
            WHERE task=?1 AND operation=?2 AND {claim}=?3 AND day=?4 AND actor=?5 AND {finished} IS NULL
              AND julianday(expires_at)>julianday('now')"),params![task,operation,n,day,actor],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))
            .optional().map_err(sql)?};
        let Some((editor,revision,fingerprint))=grant else{return Err(no("原单续办不是当次授权，或已过操作窗"));};
        if !layout_resume_original(c,task,operation,&editor,revision,&fingerprint)?{
            return Err(no("原稿绑定或装版状态已变化，未授权继续写入"));
        }
    }
    Ok(n)
}

#[derive(serde::Deserialize)]
pub(crate) struct MediaScope {
    task:i64,
    operation:String,
}

// 只能读取当前装版或保存后重开核对所绑定的冻结原图。
pub(crate) async fn media(State(app):State<Arc<App>>,Path((day,fact,id)):Path<(String,String,String)>,
    Query(scope):Query<MediaScope>,h:HeaderMap)->ApiResult<Response>{
    crate::extension_jobs::require_paired(&app,&h)?;
    crate::valid_day(&day)?;
    if fact.len()>200||id.len()!=64||!id.bytes().all(|b|b.is_ascii_hexdigit()){
        return Err(invalid(StatusCode::BAD_REQUEST,"材料地址不符"))
    }
    let c=crate::connection(&app.db)?;
    let expected:Option<String>=c.query_row("SELECT r.expected FROM article_transport_runs run
        JOIN article_workbench_receipts r ON r.task=run.task AND r.operation=run.operation
        JOIN role_work w ON w.id=run.task WHERE run.task=?1 AND run.operation=?2
        AND run.finished_at IS NULL AND r.intent_at IS NULL AND
        ((run.action='layout' AND r.layout IS NULL) OR
         (run.action='reopen_draft' AND r.layout IS NOT NULL AND r.preview IS NOT NULL AND r.reopened IS NULL
          AND json_extract(r.expected,'$.material.markdown_stream')=1
          AND NOT EXISTS(SELECT 1 FROM x_local_dispatch d WHERE d.task=r.task AND d.carrier='article_workbench' AND d.intent IS NOT NULL)))
        AND w.day=?3 AND w.fact=?4 AND json_extract(r.expected,'$.revision')=(SELECT max(v.rev)
            FROM draft_versions v WHERE v.day=w.day AND v.fact=w.fact AND v.channel='x_article')",
        params![scope.task,scope.operation,day,fact],|r|r.get(0)).optional().map_err(sql)?;
    let href=format!("/api/days/{day}/media/{fact}/{id}");
    let included=expected.and_then(|raw|serde_json::from_str::<Value>(&raw).ok()).is_some_and(|v|{
        let material=&v["material"];
        material["cover"]["href"]==href || material["images"].as_array()
            .is_some_and(|images|images.iter().any(|image|image["href"]==href))
    });
    if !included {return Err(invalid(StatusCode::FORBIDDEN,"图片不属于本次已派发的装版包"));}
    let row=c.query_row("SELECT mime,bytes FROM local_media WHERE day=?1 AND fact=?2 AND id=?3",
            params![day,fact,id],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Vec<u8>>(1)?)))
        .optional().map_err(anyhow::Error::from)?
        .ok_or_else(||invalid(StatusCode::NOT_FOUND,"未找到本选题的图片"))?;
    Ok(([(header::CONTENT_TYPE,row.0.as_str()),
        (header::X_CONTENT_TYPE_OPTIONS,"nosniff"),
        (header::CACHE_CONTROL,"no-store")],row.1).into_response())
}
