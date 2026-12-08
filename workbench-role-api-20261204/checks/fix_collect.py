import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\background.js'
s=io.open(p,encoding='utf-8').read()
old="""      if(src.startsWith("blob:")){
        tile.src_kind="blob";
        try{
          if(typeof node.__ymSha!=="string"){
            const bytes=new Uint8Array(await(await fetch(src)).arrayBuffer());
            node.__ymSha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
              .map(b=>b.toString(16).padStart(2,"0")).join("");
          }
          tile.sha=node.__ymSha;
        }catch{tile.sha=null;}
      }else{"""
new="""      if(src.startsWith("blob:")){
        tile.src_kind="blob";
        try{
          // 取证键控在当前 blob 源上,不是节点上:同一节点换源(平台重排
          // 预览、异步管线替换)必须重新读取,旧源的字节证据绝不能贴到
          // 新内容上。blob 凭据内容不可变,同源缓存才是安全的;读取失败
          // 如实空证,不沿用任何旧散列。
          if(node.__ymShaSrc!==src){
            node.__ymSha=null;node.__ymShaSrc=src;
            const bytes=new Uint8Array(await(await fetch(src)).arrayBuffer());
            node.__ymSha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
              .map(b=>b.toString(16).padStart(2,"0")).join("");
          }
          tile.sha=node.__ymSha;
        }catch{tile.sha=null;}
      }else{"""
assert old in s,'collect anchor missing'
s=s.replace(old,new)
io.open(p,'w',encoding='utf-8').write(s)
print('collectOrderedTiles patched')
