p=r'target/article-readonly-resume-20261201/src/article_workbench.rs'
s=open(p,encoding='utf-8').read()
old='''    if receipts["layout"].is_null(){return Err(no("装版尚未核齐，先完成装版回执"));}
    let col=if action=="private_preview"{"preview"}else{"reopened"};
    if receipts[col].is_object(){return Err(no("该相位已有回执，无需续核"));}'''
new='''    if receipts["layout"].is_null(){return Err(no("装版尚未核齐，先完成装版回执"));}
    let col=if action=="private_preview"{"preview"}else{"reopened"};
    if receipts[col].is_object(){return Err(no("该相位已有回执，无需续核"));}
    // 续核只对本单实际所处的相位开放:预览未核时不能授权重开,
    // 重开未到也不能倒回去核预览——否则授权与执行位置错位,
    // 回执永远落不进账本,白耗一次人工处置。
    let position=if receipts["preview"].is_null(){"private_preview"}else{"reopen_draft"};
    if position!=action{return Err(no("本单当前不在该相位，请按实际进度授权"));}'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('plan phase gate patched')
