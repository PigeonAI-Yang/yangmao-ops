path=r'target/x-thread-transport-20261201/browser-extension/x-post-forms.js'
src=open(path,encoding='utf-8').read()
# runObserve 的包核验修正:两种 execution 各自走自己的契约,不先过根段门。
old='''    const {tabId,packet}=grant;
    checkPacket(packet,packet.execution);  // execution 串两种,按其自证核
    if(packet.execution==="thread_observe_segment")checkReplyPacket(packet,"thread_observe_segment");
    if(packet.execution==="reconcile_thread_root_only")checkPacket(packet,"reconcile_thread_root_only");'''
new='''    const {tabId,packet}=grant;
    if(packet?.execution==="thread_observe_segment")checkReplyPacket(packet,"thread_observe_segment");
    else if(packet?.execution==="reconcile_thread_root_only")checkPacket(packet,"reconcile_thread_root_only");
    else fail("thread_observe_packet_unconfirmed");'''
assert old in src,'observe check anchor missing'
src=src.replace(old,new,1)
open(path,'w',encoding='utf-8').write(src)
print('observe packet check fixed')
