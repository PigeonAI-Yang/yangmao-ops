import io, sys

path = "target/port-multimedia-20261201/src/manual_x.rs"
src = io.open(path, encoding="utf-8").read()

old = """            let mut package=crate::article_delivery::short_package(&tx,&key.0,publish_task,actor.trim())?;
            if let Some(m)=package["media"].as_object_mut(){m.remove("data");}
            if let Some(id)=package["media"]["id"].as_str(){
                package["media"]["href"]=json!(format!("/api/days/{}/media/{}/{id}",key.0,key.1));
            }
            if package["fingerprint"]!=hash{"""
new = """            // 冻结分流与 /browser-extension 的 grant 一致:先试 v1——纯文/单图
            // 保持 v1 形状逐字不变;v1 对 2–4 张明确拒绝时才落 v2 有序多图形状,
            // v1 的其他拒绝(未签收、未审定等)原样上抛,不能被 v2 吞掉。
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
            if package["fingerprint"]!=hash{"""
n = src.count(old)
if n != 1:
    print("anchor count", n); sys.exit(1)
src = src.replace(old, new, 1)
io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("ok: manual_x freeze split")
