path=r'target/x-thread-transport-20261201/browser-extension/x-thread-transport.js'
src=open(path,encoding='utf-8').read()

# 1) fetchMedia 修正:day/task/operation 从 job 直取,fact 从 packet 取(服务端绑进包)。
old='''    async function fetchMedia(token, job, item) {
      if (!item?.id) return null;
      const {day, packet, operation} = job.__ctx;
      // packet.media[] 里只有 id/mime(部分有 href);字节一律走传输媒体代理
      const fact = packet.__fact;
      const url = origin + "/api/x-thread-transport/media/" + day + "/" + fact + "/" + item.id +
        "?task=" + job.task + "&operation=" + encodeURIComponent(operation);'''
new='''    async function fetchMedia(token, job, item) {
      if (!item?.id) return null;
      // media 寻址全部由服务端绑定进执行包:day/fact 是放行单的真实归属,
      // operation 是本次派发的唯一凭证;客户端不转述、不猜测。
      const fact = job.packet?.fact;
      if (!fact) throw new Error("thread_media_scope_missing");
      const url = origin + "/api/x-thread-transport/media/" + job.day + "/" + fact + "/" + item.id +
        "?task=" + job.task + "&operation=" + encodeURIComponent(job.operation);'''
assert old in src,'fetchMedia anchor missing'
src=src.replace(old,new,1)

# 2) makeAdapter 调用处去掉多余的 fact 拼装(packet 已带 fact)。
old2='''        // fact 供媒体代理寻址(服务端已校验放行与单归属,此处只透传)
        const mediaFact = packet.media?.length ? job.fact || null : null;
        const adapter = makeAdapter(token, {...job, fact: mediaFact, operation}, ctx);'''
new2='''        const adapter = makeAdapter(token, {...job, operation}, ctx);'''
assert old2 in src,'adapter anchor missing'
src=src.replace(old2,new2,1)
open(path,'w',encoding='utf-8').write(src)
print('media addressing fixed')
