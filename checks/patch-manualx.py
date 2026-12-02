path = "target/writeoff-20261202/src/manual_x.rs"
src = open(path, encoding="utf8").read()

old = '''            let active:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM manual_x_handoffs WHERE day=?1 AND fact=?2 AND channel='x' AND (planned_at IS NOT NULL OR post_id IS NOT NULL)
                UNION SELECT 1 FROM x_local_dispatch WHERE day=?1 AND fact=?2 AND channel='x' AND (state='queued' OR intent IS NOT NULL)
                UNION SELECT 1 FROM browser_extension_jobs WHERE day=?1 AND json_extract(package,'$.fact')=?2
                  AND purpose='publish' AND (intent_at IS NOT NULL OR state IN ('queued','preparing','unknown','confirmed')))",
                params![key.0,key.1],|r|r.get(0)).map_err(err)?;'''
assert src.count(old) == 1, f"count {src.count(old)}"

new = '''            let active:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM manual_x_handoffs WHERE day=?1 AND fact=?2 AND channel='x' AND (planned_at IS NOT NULL OR post_id IS NOT NULL)
                UNION SELECT 1 FROM x_local_dispatch WHERE day=?1 AND fact=?2 AND channel='x' AND (state='queued' OR intent IS NOT NULL)
                UNION SELECT 1 FROM browser_extension_jobs j WHERE j.day=?1 AND json_extract(j.package,'$.fact')=?2
                  AND j.purpose='publish' AND (j.intent_at IS NOT NULL OR j.state IN ('queued','preparing','unknown','confirmed'))
                  AND NOT EXISTS(SELECT 1 FROM browser_extension_preparation_events e WHERE e.job=j.id AND e.kind='writeoff'))",
                params![key.0,key.1],|r|r.get(0)).map_err(err)?;'''
out = src.replace(old, new, 1)
assert out != src
open(path, "w", encoding="utf8", newline="\n").write(out)
print("manual_x active check patched")
