import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\background.js'
s=io.open(p,encoding='utf-8').read()

old="""  const collectOrderedTiles=async()=>{
    if(!expected.orderedSha)return null;
    const out=[];
    for(const node of images){
      if(typeof node.__ymKey!=="string")node.__ymKey=crypto.randomUUID();
      const key=node.__ymKey;
      const src=node.currentSrc||node.src||"";
      const tile={key,src,loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
        aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
        src_kind:null,media_id:null,sha:null};
      if(src.startsWith("blob:")){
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
      }else{
        const mid=mediaIdOf(node);
        if(mid){tile.src_kind="pbs";tile.media_id=mid;}
      }
      out.push(tile);
    }
    return out;
  };"""
new="""  const collectOrderedTiles=async()=>{
    if(!expected.orderedSha)return null;
    // 逐位置采集是异步的:blob 字节读取期间平台可能换源甚至换节点。
    // 先记录每个节点的身份参照,整批返回前复核——键、来源、节点本身
    // 与采集起点不一致的批次不是同一瞬间的快照,按位置的字节证据全部
    // 作废(shai 置空),不因部分读取巧合命中就把陈旧字节当成本批证据。
    const refs=images.map(node=>node);
    const out=[];
    for(const node of refs){
      if(typeof node.__ymKey!=="string")node.__ymKey=crypto.randomUUID();
      const key=node.__ymKey;
      const src=node.currentSrc||node.src||"";
      const tile={key,src,loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
        aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
        src_kind:null,media_id:null,sha:null};
      if(src.startsWith("blob:")){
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
      }else{
        const mid=mediaIdOf(node);
        if(mid){tile.src_kind="pbs";tile.media_id=mid;}
      }
      out.push(tile);
    }
    // 批次一致性复核:返回前重新读每个节点的键与当前来源,并确认节点
    // 仍是页面上渲染中的那一批。任何一处漂移都说明这批观察跨越了平台
    // 的异步替换,不是同一瞬间——整批的 SHA 证据作废,pbs 事实仍然如实
    // 上报(它们是对当前源的只读描述,是否采信由决策模块按链裁决)。
    const currentSet=images.length===refs.length&&images.every((n,i)=>n===refs[i]);
    const coherent=currentSet&&out.every((tile,i)=>{
      const node=refs[i];
      return node.__ymKey===tile.key&&(node.currentSrc||node.src||"")===tile.src;
    });
    if(!coherent){
      for(const tile of out)tile.sha=null;
      out.consistent=false;
    }
    return out;
  };"""
assert old in s,'collect anchor missing'
s=s.replace(old,new)
io.open(p,'w',encoding='utf-8').write(s)
print('batch coherence added')
