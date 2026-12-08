import io
# write the insertion script properly
script = r"""
path = "target/writeoff-20261202/src/extension_jobs.rs"
src = open(path, encoding="utf8").read()

anchor = '    }else if action=="reconcile"{\n        let id=v["id"].as_i64().ok_or_else(||no("'
assert src.count(anchor) == 1, f"anchor count {src.count(anchor)}"

insert = '''    }else if action=="writeoff"{
        // 人工销账:只对结果未决(unknown)的已提交意图单开放。办理人在原账号
        // 平台侧核实未发出后,把单结转为未投出终态、退回授权供重排。
        // 防重不削弱:提交意图与冻结包原样保留,已发出的单永远走对账,
        // 销账只是「平台侧实证不存在」的结转,不是删除或重置。
        same_host(&app,&h).map_err(|_|invalid(StatusCode::FORBIDDEN,"销账只能在本机工作台页面办理"))?;
        let id=v["id"].as_i64().ok_or_else(||no("缺编号"))?;
        let actor=field(&v,"actor")?.trim().to_string();
        let confirmation=field(&v,"confirmation")?;
        if actor.is_empty(){return Err(no("请由原办理人本人销账"))}
        if confirmation!="已在平台核实未发出"{return Err(no("销账必须明确录入已在平台核实未发出"))}
        let note=v["note"].as_str().unwrap_or("").trim();
        if note.len()>200{return Err(no("核实说明过长"))}
        let (state,purpose,package,task,job_actor,intent,day):(String,String,String,i64,String,Option<String>,String)=tx.query_row(
            "SELECT state,purpose,package,task,actor,intent_at,day FROM browser_extension_jobs WHERE id=?1",[id],
            |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?))).optional().map_err(db)?
            .ok_or_else(||no("没有这张办理单"))?;
        if purpose!="publish"{return Err(no("销账只适用于正常发布单"))}
        if state!="unknown"{return Err(no("只有结果未决的单可以销账；排队与办理中的单不受影响"))}
        if intent.is_none(){return Err(no("没有提交意图的单按原终态结算，不属于销账"))}
        if job_actor!=actor{return Err(no("请由这张单的原办理人销账"))}
        let p:Value=serde_json::from_str(&package).map_err(anyhow::Error::from)?;
        if !active_role(&tx,&day,task,&actor)?{return Err(no("原办理人与这张单的岗位关系已失效，未销账"))}
        // 平台证据已落账的单说明对账已有结论,不能再用销账改写。
        let evidence_exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM short_schedule_authorizations
            WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND platform_evidence IS NOT NULL)",
            params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")],
            |r|r.get(0)).map_err(db)?;
        if evidence_exists{return Err(no("该稿已有平台证据落账，请按对账结论办理"))}
        let prior_receipt:Option<String>=tx.query_row("SELECT receipt FROM browser_extension_jobs WHERE id=?1",[id],|r|r.get(0)).map_err(db)?;
        // 原子结转:退回授权与落终态必须在同一事务——授权退回只发生在
        // extension_dispatch 且尚无平台证据的行上,防重条件与 finish 一致。
        tx.execute("UPDATE short_schedule_authorizations SET state='authorized'
            WHERE day=?1 AND fact=?2 AND rev=?3 AND digest=?4 AND state='extension_dispatch' AND platform_evidence IS NULL",
            params![day,p["fact"].as_str().unwrap_or(""),p["revision"].as_i64(),p["fingerprint"].as_str().unwrap_or("")]).map_err(db)?;
        let receipt=json!({"reason":"writeoff_not_on_platform","prior_reason":prior_receipt.as_deref()
                .and_then(|s|serde_json::from_str::<Value>(s).ok()).and_then(|r|r["reason"].as_str().map(str::to_owned)),
            "writeoff_at":at,"actor":actor,"confirmation":confirmation,"note":note,
            "prior_intent_at":intent});
        tx.execute("UPDATE browser_extension_jobs SET state='not_submitted',receipt=?2 WHERE id=?1",
            params![id,receipt.to_string()]).map_err(db)?;
        tx.execute("INSERT INTO browser_extension_preparation_events(job,kind,claimed_at,at,body) VALUES(?1,'writeoff','',?2,?3)",
            params![id,at,json!({"actor":actor,"confirmation":confirmation,"note":note,"prior_receipt":prior_receipt,
                "prior_intent_at":intent}).to_string()]).map_err(db)?;
        json!({"id":id,"state":"not_submitted","writeoff":true})
    }else if action=="reconcile"{
        let id=v["id"].as_i64().ok_or_else(||no("'''
out = src.replace(anchor, insert, 1)
assert out != src
open(path, "w", encoding="utf8", newline="\n").write(out)
print("writeoff inserted, new len:", len(out))
"""
open("checks/writeoff-apply.py", "w", encoding="utf8", newline="\n").write(script)
print("script written")
