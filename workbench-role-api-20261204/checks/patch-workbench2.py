p=r'target/article-readonly-resume-20261201/src/article_workbench.rs'
s=open(p,encoding='utf-8').read()

# 1) Command enum: add variant after PlanLegacyReadback
old_enum='''    PlanLegacyReadback { revision:i64, fingerprint:String },'''
new_enum='''    PlanLegacyReadback { revision:i64, fingerprint:String },
    PlanReadonlyRecheck { revision:i64, fingerprint:String, phase:String },'''
assert old_enum in s
s=s.replace(old_enum,new_enum,1)

# 2) held_for exemption
old_held='''        | Command::RequestPublicReadback { .. }
    ) && held_for(&tx, ACCOUNT, LANE)?.is_some()'''
new_held='''        | Command::RequestPublicReadback { .. } | Command::PlanReadonlyRecheck { .. }
    ) && held_for(&tx, ACCOUNT, LANE)?.is_some()'''
assert old_held in s
s=s.replace(old_held,new_held,1)

# 3) match arm: insert before Command::CheckLegacyReadback arm
old_arm='''        Command::CheckLegacyReadback { operation } => {'''
new_arm='''        Command::PlanReadonlyRecheck { revision,fingerprint,phase } => {
            if offered.is_some(){return Err(no("须从原发布单发起只读续核"));}
            let pack=article_delivery::package(&tx,day,id,actor)?;
            if revision!=pack.revision||fingerprint!=pack.fingerprint{return Err(no("请刷新本单审定稿版"));}
            plan_readonly_recheck(&tx,day,id,actor,&phase)?;
        }
        Command::CheckLegacyReadback { operation } => {'''
assert old_arm in s
s=s.replace(old_arm,new_arm,1)

# 4) plan_readonly_recheck helper — insert before apply fn
old_apply='''pub(crate) fn apply(
    app: &App,'''
new_apply='''// 原办理人的手动只读续核授权:链条停在私有预览或重开草稿、自动有界续接
// 已耗尽或出现确定性不符时,由原岗在原单重新授权一次只读核对。授权只记
// 台账,不做在线请求;实际派发给已配对扩展由传输层在时限内办理。
fn plan_readonly_recheck(c:&Connection,day:&str,id:i64,actor:&str,phase:&str)->ApiResult<()>{
    let action=match phase{"private_preview"=>"private_preview","reopen_draft"=>"reopen_draft",_=>{
        return Err(bad("只读续核仅适用于私有预览或重开草稿"));
    }};
    let receipts=read_receipts(c,id)?.ok_or_else(||no("本单没有装版办理记录"))?;
    let operation=receipts["operation"].as_str().ok_or_else(||no("本单办理缺少操作号"))?.to_string();
    if receipts["layout"].is_null(){return Err(no("装版尚未核齐，先完成装版回执"));}
    let col=if action=="private_preview"{"preview"}else{"reopened"};
    if receipts[col].is_object(){return Err(no("该相位已有回执，无需续核"));}
    if receipts["intent_at"].is_string()||receipts["public_url"].is_string(){
        return Err(no("已有提交意图或原帖，此相位只对账，不重新核对"));
    }
    let inflight:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_transport_runs
        WHERE operation=?1 AND action=?2 AND finished_at IS NULL)",
        params![operation,action],|r|r.get(0)).map_err(sql)?;
    if inflight{return Err(no("该相位已有在办派发，无需重复授权"));}
    let now=Utc::now();
    let at=now.to_rfc3339();
    let exists:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM article_readonly_rechecks
        WHERE operation=?1 AND action=?2 AND result IS NULL AND julianday(expires_at)>julianday(?3))",
        params![operation,action,at],|r|r.get(0)).map_err(sql)?;
    if exists{return Ok(());}
    c.execute("INSERT INTO article_readonly_rechecks VALUES(?1,?2,?3,?4,?5,?6,?7,NULL)
        ON CONFLICT(operation,action) DO UPDATE SET actor=excluded.actor,day=excluded.day,
        asked_at=excluded.asked_at,expires_at=excluded.expires_at,result=NULL",
        params![operation,action,id,actor,day,at,(now+Duration::minutes(10)).to_rfc3339()]).map_err(sql)?;
    Ok(())
}

pub(crate) fn apply(
    app: &App,'''
assert old_apply in s
s=s.replace(old_apply,new_apply,1)

# 5) grant close on accepted Readback
old_rb='''            require_version(&pack, &current)?;
            record_readback(&tx, id, &current, phase, observed)?;
        }'''
new_rb='''            require_version(&pack, &current)?;
            record_readback(&tx, id, &current, phase, observed)?;
            // 服务端已验收并落账这次回执:若本次属于原岗授权的只读续核,
            // 授权同步办结。核验被拒(409)不办结,原岗可决定重新授权。
            let act=match phase{ReadbackPhase::Layout=>"layout",
                ReadbackPhase::PrivatePreview=>"private_preview",ReadbackPhase::Reopened=>"reopen_draft"};
            tx.execute("UPDATE article_readonly_rechecks SET result=?3
                WHERE operation=?1 AND action=?2 AND result IS NULL",
                params![operation,act,at]).map_err(sql)?;
        }'''
assert old_rb in s
# count occurrences
cnt=s.count(old_rb)
print('readback arm occurrences:',cnt)
s=s.replace(old_rb,new_rb,1)
open(p,'w',encoding='utf-8').write(s)
print('article_workbench.rs patched')
