use super::{fingerprint, Bundle, Connection, OpenFlags, Pair, Result};
use rusqlite::TransactionBehavior;

// Only the two measured installed databases. An unknown schema never reaches DDL.
const BRIDGES: &[(&[&str], &str, &str)] = &[
    (
        &["0.1.4"],
        "7fe9a9326ef5387983a7a206d3c5322501d3e68d3ab33454d47e5e791c9d8447",
        "7e15533c2fc0b985068b8fbf491c28fb07282cc56785eb3c90b2c4c50a7d5e59",
    ),
    (
        &["0.1.4", "0.1.5"],
        "72a9ce37c955a9fb0a2d4c0316e1188dbd98cb195b684e52d9f76366d9bd5b9a",
        "1e0d6de3472a706cf58b5cafde5864b0f6010da6bb77304dd8672e9aee8be158",
    ),
];

const TABLES: &[&str] = &[
    "article_editor_slot_repairs",
    "article_layout_resumes",
    "article_markdown_imports",
    "article_picker_binding_rechecks",
    "article_picker_resumes",
    "article_readonly_rechecks",
    "article_stream_checkpoint_resumes",
    "article_stream_persisted_resumes",
    "article_stream_persisted_side_resumes",
    "article_stream_visual_resumes",
    "browser_extension_postverify_policy",
    "browser_extension_postverify_policy_events",
    "browser_extension_runtime",
    "daily_production_events",
    "daily_production_tasks",
    "desktop_browser_config_versions",
    "desktop_browser_identities",
    "desktop_browser_leases",
    "growth_chrome_home",
    "growth_chrome_home_history",
    "growth_chrome_home_shadow",
    "growth_home_alerts",
    "growth_home_dispatch",
    "intake_closeouts",
    "plan_day_quotas",
    "plan_item_links",
    "plan_item_versions",
    "plan_items",
    "relationship_follow_auto",
    "relationship_follow_execution_trace",
    "relationship_follow_group",
    "relationship_follow_network",
    "relationship_follow_rank",
    "relationship_follow_readback",
    "relationship_unfollow_queue",
    "writing_handoff_chain_steps",
    "writing_handoff_chains",
    "writing_handoff_claims",
    "writing_handoff_events",
    "writing_handoff_notifications",
    "writing_handoffs",
    "x_list_shadow_config",
    "x_list_shadow_events",
    "x_list_shadow_jobs",
    "x_list_shadow_lane",
    "x_read_scan_events",
    "x_read_scan_jobs",
];
const COLUMNS: &[(&str, &str)] = &[
    (
        "browser_extension_jobs",
        "instance_id profile_id config_version",
    ),
    (
        "desktop_browser_open_requests",
        "instance_id profile_id config_version claimed_at lease_id tab_id error",
    ),
    (
        "morning_triggers",
        "browser_engine browser_instance_id browser_profile_id browser_config_version",
    ),
    (
        "x_list_intake_jobs",
        "browser_engine browser_instance_id browser_profile_id browser_config_version",
    ),
];

pub(super) fn compatible(bundle: &Bundle, pair: &Pair, apply: bool) -> Result<bool> {
    let flags = if apply {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let mut db = Connection::open_with_flags(bundle.database_path()?, flags)?;
    let mode = if apply {
        TransactionBehavior::Immediate
    } else {
        TransactionBehavior::Deferred
    };
    let tx = db.transaction_with_behavior(mode)?;
    let current = fingerprint(&tx)?;
    if current == pair.schema_sha256 {
        return Ok(true);
    }
    if !matches!(pair.current.as_str(), "0.3.0" | "0.3.1")
        || !BRIDGES.iter().any(|&(version, old, new)| {
            version.contains(&pair.prior.as_str()) && pair.schema_sha256 == old && current == new
        })
    {
        return Ok(false);
    }
    if !representable(&tx)? {
        return Ok(false);
    }
    if apply {
        restore(&tx)?;
        if fingerprint(&tx)? != pair.schema_sha256
            || tx.prepare("PRAGMA foreign_key_check")?.exists([])?
        {
            return Ok(false);
        }
        tx.commit()?;
    }
    Ok(true)
}

fn representable(db: &Connection) -> Result<bool> {
    for &name in TABLES {
        if name != "x_list_shadow_config"
            && db
                .prepare(&format!("SELECT 1 FROM {name} LIMIT 1"))?
                .exists([])?
        {
            return Ok(false);
        }
    }
    // The new host seeds these five defaults on first boot. No edited setting may be lost.
    let defaults: bool = db.query_row(
        "SELECT count(*)=5 AND count(distinct updated_at)=1 AND
        sum((key,value) IN (('enabled','0'),('shift_morning','07:30'),('shift_midday','12:30'),
        ('shift_evening','21:30'),('light_depth_hours','4')))=5 FROM x_list_shadow_config",
        [],
        |r| r.get(0),
    )?;
    if !defaults
        || db
            .prepare("SELECT 1 FROM article_transport_runs WHERE attempt<>1 OR task IS NULL")?
            .exists([])?
    {
        return Ok(false);
    }
    for &(table, columns) in COLUMNS {
        let predicate = columns
            .split_whitespace()
            .map(|c| format!("{c} IS NOT NULL"))
            .collect::<Vec<_>>()
            .join(" OR ");
        if db
            .prepare(&format!("SELECT 1 FROM {table} WHERE {predicate}"))?
            .exists([])?
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn restore(db: &Connection) -> Result<()> {
    db.execute_batch("DROP VIEW x_daily_access_holds;")?;
    for &table in TABLES {
        db.execute_batch(&format!("DROP TABLE {table};"))?;
    }
    for &(table, columns) in COLUMNS {
        for column in columns.split_whitespace().rev() {
            db.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {column};"))?;
        }
    }
    db.execute_batch("ALTER TABLE article_transport_runs RENAME TO transport_before_rollback;
CREATE TABLE article_transport_runs(\n      operation TEXT NOT NULL,action TEXT NOT NULL,task INTEGER NOT NULL,offered_at TEXT NOT NULL,\n      finished_at TEXT,result TEXT,PRIMARY KEY(operation,action));
        INSERT INTO article_transport_runs(rowid,operation,action,task,offered_at,finished_at,result)
        SELECT rowid,operation,action,task,offered_at,finished_at,result FROM transport_before_rollback;
        DROP TABLE transport_before_rollback;")?;
    Ok(())
}
