use chrono::{DateTime,Duration,Utc};
use rusqlite::{params,Connection,OptionalExtension};
use serde_json::{json,Value};

pub(super) fn schema(c:&Connection)->rusqlite::Result<()> {
    c.execute_batch("CREATE TABLE IF NOT EXISTS relationship_follow_group(
        task INTEGER PRIMARY KEY,group_id INTEGER NOT NULL,position INTEGER NOT NULL,
        group_size INTEGER NOT NULL,parameter_version INTEGER NOT NULL,
        finished_at TEXT,next_at TEXT,report TEXT,
        FOREIGN KEY(task) REFERENCES relationship_follow_auto(task));")
}

fn draw(c:&Connection,lo:i64,hi:i64)->rusqlite::Result<i64>{
    c.query_row("SELECT ?1+((random()%?2)+?2)%?2",params![lo,hi-lo+1],|r|r.get(0))
}

pub(super) fn claim(c:&Connection,task:i64,version:i64,budget:&Value)->rusqlite::Result<()>{
    let prior=c.query_row("SELECT group_id,position,group_size,parameter_version,
        json_extract(report,'$.boundary') FROM relationship_follow_group
        WHERE finished_at IS NOT NULL ORDER BY julianday(finished_at) DESC,task DESC LIMIT 1",
        [],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,i64>(3)?,
            r.get::<_,bool>(4)?))).optional()?;
    let (group,position,size)=match prior {
        Some((group,position,size,prior_version,false)) if prior_version==version && position<size=>(group,position+1,size),
        _=>{
            let setting=crate::task_parameters::follow_at_version(c,version)?.action_pacing;
            let remaining=budget["rolling_hour_limit"].as_i64().unwrap_or(1)
                -budget["rolling_hour"].as_i64().unwrap_or(0);
            (task,1,draw(c,setting.group_min,setting.group_max)?.min(remaining.max(1)))
        }
    };
    c.execute("INSERT INTO relationship_follow_group(task,group_id,position,group_size,parameter_version)
        VALUES(?1,?2,?3,?4,?5)",params![task,group,position,size,version])?;
    Ok(())
}

pub(in crate::relationship) fn view(c:&Connection,task:i64)->rusqlite::Result<Option<Value>>{
    c.query_row("SELECT group_id,position,group_size,parameter_version,report FROM relationship_follow_group WHERE task=?1",
        [task],|r| {
            let report=r.get::<_,Option<String>>(4)?.and_then(|raw|serde_json::from_str::<Value>(&raw).ok());
            Ok(json!({"group_id":r.get::<_,i64>(0)?,"position":r.get::<_,i64>(1)?,"group_size":r.get::<_,i64>(2)?,
                "parameter_version":r.get::<_,i64>(3)?,"settlement":report}))
        }).optional()
}

pub(super) fn settle(c:&Connection,task:i64,now:DateTime<Utc>)->rusqlite::Result<()>{
    let pending=c.query_row("SELECT group_id,position,group_size,parameter_version FROM relationship_follow_group
        WHERE task=?1 AND finished_at IS NULL",[task],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,
            r.get::<_,i64>(2)?,r.get::<_,i64>(3)?))).optional()?;
    let Some((group,position,size,version))=pending else{return Ok(())};
    let have_more:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM relationship_follow_queue q
        JOIN relationship_follow_auto a ON a.task=q.task WHERE q.state='queued')",[],|r|r.get(0))?;
    let setting=crate::task_parameters::follow_at_version(c,version)?.action_pacing;
    let boundary=position>=size||!have_more;
    let action=draw(c,setting.between_actions_min_seconds,setting.between_actions_max_seconds)?;
    let group_wait=if boundary{draw(c,setting.between_groups_min_seconds,setting.between_groups_max_seconds)?}else{0};
    let next=now+Duration::seconds(action+group_wait);
    let report=json!({"group_id":group,"position":position,"group_size":size,"parameter_version":version,
        "boundary":boundary,"between_actions_seconds":action,"between_groups_seconds":boundary.then_some(group_wait),
        "finished_at":now,"next_allowed_at":next});
    c.execute("UPDATE relationship_follow_group SET finished_at=?2,next_at=?3,report=?4
        WHERE task=?1 AND finished_at IS NULL",params![task,now.to_rfc3339(),next.to_rfc3339(),report.to_string()])?;
    Ok(())
}

pub(in crate::relationship) fn next_at(c:&Connection)->rusqlite::Result<Option<DateTime<Utc>>>{
    c.query_row("SELECT next_at FROM relationship_follow_group WHERE next_at IS NOT NULL
        ORDER BY julianday(next_at) DESC LIMIT 1",[],|r|{
        let at:String=r.get(0)?;
        DateTime::parse_from_rfc3339(&at).map(|at|at.with_timezone(&Utc)).map_err(|error|
            rusqlite::Error::FromSqlConversionFailure(0,rusqlite::types::Type::Text,Box::new(error)))
    }).optional()
}
