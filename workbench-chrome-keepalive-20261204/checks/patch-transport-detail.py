p=r'target/article-readonly-resume-20261201/browser-extension/article-transport.js'
s=open(p,encoding='utf-8').read()
old='''          // 只有 HTTP 成功才返回后端 JSON;409/拒绝不推断含义,原样抛错,
          // 由模块把 unknown 保持为待核。
          if (!response.ok) throw new Error("article_workbench_refused_" + response.status);
          return response.json();'''
new='''          // 只有 HTTP 成功才返回后端 JSON;409/拒绝不推断含义、不作为重发
          // 依据,但服务端拒绝原文必须随回执保留——它是区分「正文确实不符,
          // 人工裁断」和「服务端核验被拒于竞态/格式」的唯一证据,丢掉它
          // 就没法复核一次 409 到底是哪一种。正文截断在 160 字内,
          // 不含凭据、不含正文内容,只有后端固定错误短句。
          if (!response.ok) {
            let detail="";
            try {
              const body=await response.json();
              if (typeof body?.error==="string") detail=body.error.slice(0,160);
            } catch {}
            throw new Error("article_workbench_refused_" + response.status + (detail?":"+detail:""));
          }
          return response.json();'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('article-transport.js patched')
