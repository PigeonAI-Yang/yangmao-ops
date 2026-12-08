# -*- coding: utf-8 -*-
import io, hashlib, json, re

base = r"J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia"
path = base + r"\extension_jobs.rs"
t = io.open(path, encoding="utf-8").read()
log = []

def span_replace(text, start_marker, end_marker, replacement, label, include_end=False):
    """Replace text[start_marker .. end_marker(+len if include_end)] with replacement, exactly once."""
    i = text.find(start_marker)
    if i < 0:
        raise SystemExit(f"FATAL {label}: start marker not found")
    if text.find(start_marker, i + 1) >= 0 and label != "allow-multi":
        pass  # not enforcing uniqueness of start; end anchor controls scope
    j = text.find(end_marker, i)
    if j < 0:
        raise SystemExit(f"FATAL {label}: end marker not found")
    end = j + (len(end_marker) if include_end else 0)
    removed = text[i:end]
    log.append({"segment": label, "removed_sha256": hashlib.sha256(removed.encode()).hexdigest(),
                "restored_sha256": hashlib.sha256(replacement.encode()).hexdigest(),
                "removed_len": len(removed), "restored_len": len(replacement)})
    return text[:i] + replacement + text[end:]

# 1. helpers 块:从注释头到 ordered_positions 函数结束(其后两换行接 schema)
t = span_replace(t,
    "// ===== 短帖审定图形状与有序多图能力 =====",
    "fn ordered_positions(p:&Value)->Vec<Value>{\n    p[\"images\"].as_array().cloned().unwrap_or_default()\n}\n",
    "", "1 helpers 块移除", include_end=True)
# 清理残留的多余空行:db 函数行后原来是一个空行接 schema,现在可能有三个换行
t = t.replace("fn db(e:rusqlite::Error)->ApiError { anyhow::Error::from(e).into() }\n\n\n\npub(crate) fn schema",
              "fn db(e:rusqlite::Error)->ApiError { anyhow::Error::from(e).into() }\n\npub(crate) fn schema", 1)
t = t.replace("fn db(e:rusqlite::Error)->ApiError { anyhow::Error::from(e).into() }\n\n\npub(crate) fn schema",
              "fn db(e:rusqlite::Error)->ApiError { anyhow::Error::from(e).into() }\n\npub(crate) fn schema", 1)

io.open(path, "w", encoding="utf-8", newline="").write(t)
with open(base + r"\inversion-log.json", "w", encoding="utf-8") as f:
    json.dump(log, f, ensure_ascii=False, indent=1)
print("seg1 ok, lines now:", t.count(chr(10)))
print("helpers gone:", "MediaShape" not in t)
