import io
p = r"J:\PigeonYang\yangmao-ops\src\x_post_metrics.rs"
s = io.open(p, encoding="utf-8").read()

# 4 处 rusqlite 错误转 anyhow:两处 prepare、两处 query_map
fixes = [
    ("""                let mut stmt = tx.prepare(
                    "SELECT id, state, target_at, deadline, receipt FROM x_post_metrics_jobs
                     WHERE post_job=?1 ORDER BY id DESC LIMIT 6",
                )?;""",
     """                let mut stmt = tx.prepare(
                    "SELECT id, state, target_at, deadline, receipt FROM x_post_metrics_jobs
                     WHERE post_job=?1 ORDER BY id DESC LIMIT 6",
                ).map_err(|e| anyhow::Error::from(e))?;"""),
    ("""                })?.filter_map(|x| x.ok()).collect();
                rows.push(json!({"post": post, "runs": runs}));
            }
            json!({"posts": rows, "channel_enabled": crate::task_admin::dispatch_enabled(&tx, "x-post-metrics").unwrap_or(false)})""",
     """                }).map_err(|e| anyhow::Error::from(e))?.filter_map(|x| x.ok()).collect();
                rows.push(json!({"post": post, "runs": runs}));
            }
            json!({"posts": rows, "channel_enabled": crate::task_admin::dispatch_enabled(&tx, "x-post-metrics").unwrap_or(false)})"""),
    ("""        let mut stmt = c.prepare(
            "SELECT id, state, target_at, receipt, finished_at FROM x_post_metrics_jobs WHERE post_job=?1 ORDER BY id DESC LIMIT 4",
        )?;""",
     """        let mut stmt = c.prepare(
            "SELECT id, state, target_at, receipt, finished_at FROM x_post_metrics_jobs WHERE post_job=?1 ORDER BY id DESC LIMIT 4",
        ).map_err(|e| anyhow::Error::from(e))?;"""),
    ("""        })?.filter_map(|x| x.ok()).collect();
        rows.push(json!({"post": post, "runs": runs}));""",
     """        }).map_err(|e| anyhow::Error::from(e))?.filter_map(|x| x.ok()).collect();
        rows.push(json!({"post": post, "runs": runs}));"""),
]
for a, b in fixes:
    assert s.count(a) == 1, "anchor missing: " + a[:60]
    s = s.replace(a, b)
io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("error mapping fixed")
