import io
p=r'J:\PigeonYang\yangmao-ops\target\ordered-media-058\extension\background.js'
s=io.open(p,encoding='utf-8').read()

old="""    // 逐位置采集是异步的:blob 字节读取期间平台可能换源甚至换节点。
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
        src_kind:null,media_id:null,sha:null};"""
new="""    // 逐位置采集是异步的:blob 字节读取期间平台可能换源甚至换节点。
    // 参照必须在循环开始前逐位冻结——键、来源、加载态与节点对象本身。
    // 边遍历边读会让「采集起点」随漂移滑动:等读到第二个位置时看到的
    // 已经是替换后的新源,复核对比的基线就不复存在(异步换图反例一)。
    const refs=images.map(node=>{
      if(typeof node.__ymKey!=="string")node.__ymKey=crypto.randomUUID();
      return {node,key:node.__ymKey,src:node.currentSrc||node.src||""};
    });
    const out=[];
    for(const ref of refs){
      const node=ref.node;
      const key=ref.key;
      const src=ref.src;
      const tile={key,src,loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
        aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
        src_kind:null,media_id:null,sha:null};"""
assert old in s,'refs anchor missing'
s=s.replace(old,new)

old2="""    const currentSet=images.length===refs.length&&images.every((n,i)=>n===refs[i]);
    const coherent=currentSet&&out.every((tile,i)=>{
      const node=refs[i];
      return node.__ymKey===tile.key&&(node.currentSrc||node.src||"")===tile.src;
    });
    if(!coherent)return null;
    return out;"""
new2="""    const currentSet=images.length===refs.length&&images.every((n,i)=>n===refs[i].node);
    const coherent=currentSet&&out.every((tile,i)=>{
      const ref=refs[i];
      const node=ref.node;
      return node.__ymKey===tile.key&&(node.currentSrc||node.src||"")===tile.src;
    });
    if(!coherent)return null;
    return out;"""
assert old2 in s,'recheck anchor missing'
s=s.replace(old2,new2)
io.open(p,'w',encoding='utf-8').write(s)
print('reference freeze fixed')
