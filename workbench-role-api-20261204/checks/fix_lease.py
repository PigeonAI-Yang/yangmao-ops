import io
p = r"J:\PigeonYang\yangmao-ops\src\x_post_metrics.rs"
s = io.open(p, encoding="utf-8").read()
a = "let lease = uuid::Uuid::new_v4().to_string();"
b = 'let lease: String = tx.query_row("SELECT lower(hex(randomblob(24)))", [], |r| r.get(0)).map_err(|e| anyhow::Error::from(e))?;'
assert s.count(a) == 1, "lease anchor"
io.open(p, "w", encoding="utf-8", newline="\n").write(s.replace(a, b))
print("lease fixed")
