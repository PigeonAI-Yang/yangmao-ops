path = "target/writeoff-20261202/src/extension_jobs.rs"
src = open(path, encoding="utf8").read()
old = '''tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events
                WHERE job=?1 AND kind='writeoff')",[id],|r|r.get::<_,bool>(0)).optional().map_err(db)?.flatten().unwrap_or(false)) =>{'''
assert src.count(old) == 1
new = '''tx.query_row("SELECT EXISTS(SELECT 1 FROM browser_extension_preparation_events
                WHERE job=?1 AND kind='writeoff')",[id],|r|r.get::<_,bool>(0)).map_err(db)?) =>{'''
out = src.replace(old, new, 1)
assert out != src
open(path, "w", encoding="utf8", newline="\n").write(out)
print("fixed")
