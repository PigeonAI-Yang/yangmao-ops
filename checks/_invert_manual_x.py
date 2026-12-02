import io, re, sys, hashlib, json

base = r"J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia"
log = []

def load(name):
    with io.open(base + "\\" + name, encoding="utf-8") as f:
        return f.read()

def save(name, text):
    with io.open(base + "\\" + name, "w", encoding="utf-8", newline="") as f:
        f.write(text)

def invert(text, new, old, label, count=1):
    n = text.count(new)
    if n != count:
        log.append({"segment": label, "error": f"expected {count} occurrence(s), found {n}"})
        raise SystemExit(f"FATAL {label}: expected {count} occurrence(s), found {n}")
    log.append({"segment": label, "removed_sha256": hashlib.sha256(new.encode()).hexdigest(),
                "restored_sha256": hashlib.sha256(old.encode()).hexdigest(), "removed_len": len(new), "restored_len": len(old)})
    return text.replace(new, old, count)

# ---------- manual_x.rs ----------
mx = load("manual_x.rs")

mx_new = """            // 冻结分流与 /browser-extension 的 grant 一致:先试 v1——纯文/单图
            // 保持 v1 形状逐字不变;v1 对 2–4 张明确拒绝时才落 v2 有序多图形状,
            // v1 的其他拒绝(未签收、未审定、关系稿)原样上抛,不能被 v2 吞掉。
            let package=match crate::article_delivery::short_package(&tx,&key.0,publish_task,actor.trim()){
                Ok(mut p)=>{
                    if let Some(m)=p["media"].as_object_mut(){m.remove("data");}
                    if let Some(id)=p["media"]["id"].as_str(){
                        p["media"]["href"]=json!(format!("/api/days/{}/media/{}/{id}",key.0,key.1));
                    }
                    p
                },
                Err(v1err)=>{
                    let v2=crate::article_delivery::short_package_v2(&tx,&key.0,publish_task,actor.trim())?;
                    if v2["images"].as_array().map(|a|a.len()<=1)==Some(true){
                        return Err(v1err);
                    }
                    v2
                },
            };
"""
mx_old = """            let mut package=crate::article_delivery::short_package(&tx,&key.0,publish_task,actor.trim())?;
            if let Some(m)=package["media"].as_object_mut(){m.remove("data");}
            if let Some(id)=package["media"]["id"].as_str(){
                package["media"]["href"]=json!(format!("/api/days/{}/media/{}/{id}",key.0,key.1));
            }
"""
mx = invert(mx, mx_new, mx_old, "manual_x: 冻结分流 match 块逆置为原 v1 五行")
save("manual_x.rs", mx)
print("manual_x.rs inverted OK")
