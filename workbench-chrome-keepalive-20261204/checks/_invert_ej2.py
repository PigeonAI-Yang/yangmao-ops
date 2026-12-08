# -*- coding: utf-8 -*-
import io, hashlib, json

base = r"J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia"
path = base + r"\extension_jobs.rs"
t = io.open(path, encoding="utf-8").read()
log = json.load(open(base + r"\inversion-log.json", encoding="utf-8"))

def span_replace(text, start_marker, end_marker, replacement, label, include_end=False):
    i = text.find(start_marker)
    if i < 0:
        raise SystemExit(f"FATAL {label}: start marker not found")
    j = text.find(end_marker, i)
    if j < 0:
        raise SystemExit(f"FATAL {label}: end marker not found")
    end = j + (len(end_marker) if include_end else 0)
    removed = text[i:end]
    log.append({"segment": label, "removed_sha256": hashlib.sha256(removed.encode()).hexdigest(),
                "restored_sha256": hashlib.sha256(replacement.encode()).hexdigest(),
                "removed_len": len(removed), "restored_len": len(replacement)})
    return text[:i] + replacement + text[end:]

def exact_replace(text, new, old, label, count_expected=1):
    n = text.count(new)
    if n != count_expected:
        raise SystemExit(f"FATAL {label}: expected {count_expected}, found {n}")
    log.append({"segment": label, "removed_sha256": hashlib.sha256(new.encode()).hexdigest(),
                "restored_sha256": hashlib.sha256(old.encode()).hexdigest(),
                "removed_len": len(new), "restored_len": len(old)})
    return text.replace(new, old, count_expected)

# 2. grantable probe 头
t = exact_replace(t,
"""        // 形状感知:v1 对 2–4 张拒绝不代表不可放行——多图稿与单图稿走同一
        // 业务入口;能否被某个客户端领取是能力门的事,不是可放行性的事。
        let probe=article_delivery::short_package_v2(c,&day,id,&assignee).ok()
            .or_else(||article_delivery::short_package(c,&day,id,&assignee).ok());
        if let Some(p)=probe{""",
"""        if let Ok(p)=article_delivery::short_package(c,&day,id,&assignee){""",
"2a grantable 探针头逆置")
t = exact_replace(t,
"""            let image_count=if media_shape(&p)==MediaShape::OrderedV2{
                ordered_positions(&p).len()
            }else if p["media"]["id"].is_string(){1}else{0};
            out.push(json!({"day":day,"task":id,"actor":assignee,"title":title,"revision":p["revision"],
                "body":p["body"],"has_media":image_count>0,"image_count":image_count,"already_granted":existing,""",
"""            out.push(json!({"day":day,"task":id,"actor":assignee,"title":title,"revision":p["revision"],
                "body":p["body"],"has_media":p["media"]["id"].is_string(),"already_granted":existing,""",
"2b grantable push 逆置")

# 3. next 能力门
t = span_replace(t,
"            // 能力门:有序多图(v2)单只派给声明了 ordered_media 能力的扩展;",
"            match picked{\n                Some((id,_))=>json!({\"job\":{\"id\":id}}),\n                None=>json!({\"job\":null}),\n            }",
"""            let due:Option<i64>=tx.query_row("SELECT id FROM browser_extension_jobs
                WHERE state='queued' AND intent_at IS NULL AND claimed_at IS NULL AND lease IS NULL AND receipt IS NULL
                AND (due_at IS NULL OR julianday(due_at)<=julianday(?1)) AND julianday(deadline)>julianday(?1)
                ORDER BY COALESCE(due_at,granted_at),id LIMIT 1",[&at],|r|r.get(0)).optional().map_err(db)?;
            match due{
                Some(id)=>json!({"job":{"id":id}}),
                None=>json!({"job":null}),
            }""",
"3 next 能力门逆置", include_end=True)

# 4. grant 冻结
t = exact_replace(t,
"        let p=frozen_short_package(&tx,day,task,&actor)?;",
"        let p=compact(article_delivery::short_package(&tx,day,task,&actor)?,day);",
"4 grant 冻结逆置")

# 5. claim 能力门
t = span_replace(t,
"            // 能力门在 claim 再守一次:即使 next 已经挑过,人工点办或",
"            let shape_blocked=media_shape(&p)==MediaShape::OrderedV2&&v[\"ordered_media\"].as_bool()!=Some(true);\n",
"", "5a claim 能力门注释与判定删除", include_end=True)
t = exact_replace(t,
"            if !shape_blocked&&(hold.is_some()",
"            if hold.is_some()",
"5b claim 条件头复原")
t = exact_replace(t,
"""            }else if shape_blocked{
                json!({"job":null,"upgrade_required":"ordered_media"})
            }else{""",
"            }else{",
"5c claim upgrade_required 分支删除")

# 6. 三处指纹复核统一逆置(claim/begin_rebind/intent)
t = exact_replace(t,
"current_short_fingerprint(&tx,&day,task,&actor).as_ref()!=Some(&p[\"fingerprint\"])",
"article_delivery::short_package(&tx,&day,task,&actor).map_or(true,|current|current[\"fingerprint\"]!=p[\"fingerprint\"])",
"6 指纹复核三处逆置", count_expected=3)

# 7. intent v2 证据臂删除
t = span_replace(t,
"            }else if media_shape(&p)==MediaShape::OrderedV2{",
"            }else{\n                evidence[\"kind\"]==\"text_only\"",
"", "7 intent v2 证据臂删除")

# 8. media_sha256 分流逆置(单步:从 || 换行处到 })||!target_ok 全段)
t = span_replace(t,
"||\n                (if media_shape(&p)==MediaShape::OrderedV2{",
"})||!target_ok||!uploaded{",
"||v[\"media_sha256\"]!=p[\"media\"][\"id\"]||!target_ok||!uploaded{",
"8 media_sha256 分流逆置", include_end=True)

# 9. finish confirmed 三臂逆置
t = span_replace(t,
"                    (match media_shape(&p){",
"                    }) &&\n                    status_url",
"(if p[\"media\"][\"id\"].is_string(){r[\"image_count\"]==1&&r[\"image_loaded\"]==true}else{r[\"image_count\"]==0}) &&\n                    status_url",
"9 finish confirmed 三臂逆置")

# 10. readonly_package 投影
t = exact_replace(t,
"\"media\":p[\"media\"],\"images\":p[\"images\"].clone(),\"schema\":p[\"schema\"].clone(),\n            \"fingerprint\":p[\"fingerprint\"]",
"\"media\":p[\"media\"],\"fingerprint\":p[\"fingerprint\"]",
"10 readonly 投影逆置")

io.open(path, "w", encoding="utf-8", newline="").write(t)
with open(base + r"\inversion-log.json", "w", encoding="utf-8") as f:
    json.dump(log, f, ensure_ascii=False, indent=1)
print("all segments ok, lines now:", t.count(chr(10)))
for probe in ["MediaShape","media_shape","frozen_short_package","current_short_fingerprint","ordered_positions","ordered_media","upgrade_required","short_package_v2"]:
    print(probe, "present:", probe in t)
