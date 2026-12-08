p=r'target/article-readonly-resume-20261201/src/article_workbench.rs'
s=open(p,encoding='utf-8').read()
# phase moved into record_readback; compute act before the call
old='''            require_version(&pack, &current)?;
            record_readback(&tx, id, &current, phase, observed)?;
            // 服务端已验收并落账这次回执:若本次属于原岗授权的只读续核,
            // 授权同步办结。核验被拒(409)不办结,原岗可决定重新授权。
            let act=match phase{ReadbackPhase::Layout=>"layout",
                ReadbackPhase::PrivatePreview=>"private_preview",ReadbackPhase::Reopened=>"reopen_draft"};
            tx.execute'''
new='''            require_version(&pack, &current)?;
            let act=match phase{ReadbackPhase::Layout=>"layout",
                ReadbackPhase::PrivatePreview=>"private_preview",ReadbackPhase::Reopened=>"reopen_draft"};
            record_readback(&tx, id, &current, phase, observed)?;
            // 服务端已验收并落账这次回执:若本次属于原岗授权的只读续核,
            // 授权同步办结。核验被拒(409)不办结,原岗可决定重新授权。
            tx.execute'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('moved act computation')
