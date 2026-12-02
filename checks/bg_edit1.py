import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

rep('importScripts("x-lists.js", "x-list-transport.js");',
    'importScripts("x-lists.js", "x-list-transport.js", "ordered-proof.js");','B1')

rep('''  const {job}=await send({action:message.permalink?"reconcile":"claim",id:message.id,permalink:message.permalink,engine:browser,
    protocol:PROTOCOL,prepared_image_resume:true});''',
    '''  const {job}=await send({action:message.permalink?"reconcile":"claim",id:message.id,permalink:message.permalink,engine:browser,
    protocol:PROTOCOL,prepared_image_resume:true,ordered_media:true});''','B2a')

rep('    answer=await directCall({action:"next"});',
    '    answer=await directCall({action:"next",ordered_media:true});','B2b')

# sourceMediaList before sourceMedia (2-space indent style)
old_sm='''async function sourceMedia(send,pack){
  if(!pack.media?.id)return null;
  const original=await send({action:"media",path:pack.media.href});'''
new_sm='''// 有序多图取件:按冻结包 images[] 的顺序逐张取原件、核 SHA 与类型、
// 读固有尺寸。任何一张不符即整单拒绝,绝不只取第一张或跳过。
async function sourceMediaList(send,pack){
  if(!Array.isArray(pack.images)||pack.images.length<2)return null;
  const list=[];
  for(const img of pack.images){
    if(!Number.isSafeInteger(img.position)||img.position!==list.length+1||typeof img.href!=="string")
      throw Error("有序审定图位置或取件路径不符");
    const original=await send({action:"media",path:img.href});
    const bytes=bytesOf(original.base64);
    const sha=await sha256(bytes);
    if(sha!==img.id||original.mime!==img.mime)throw Error("有序审定原图指纹或类型不符");
    const bmp=await createImageBitmap(new Blob([bytes],{type:original.mime}),{imageOrientation:"from-image"});
    try{list.push({position:img.position,sha,mime:original.mime,base64:original.base64,
      bytes_len:bytes.length,width:bmp.width,height:bmp.height});}
    finally{bmp.close();}
  }
  return list;
}
async function sourceMedia(send,pack){
  if(!pack.media?.id)return null;
  const original=await send({action:"media",path:pack.media.href});'''
rep(old_sm,new_sm,'B12')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('batch1 ok:',[x[2] for x in edits])
