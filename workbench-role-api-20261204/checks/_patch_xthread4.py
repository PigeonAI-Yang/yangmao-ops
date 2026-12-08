path=r'target/x-thread-transport-20261201/src/x_thread.rs'
src=open(path,encoding='utf-8').read()
# 首段只读对账包沿用 x-post-forms 已验契约 execution 串,回复段用新串,
# 一个模块两种包各自可读。
old='    Ok(json!({"execution":"thread_observe_segment","day":day,"task":task,'
new='''    let execution = if index == 1 { "reconcile_thread_root_only" } else { "thread_observe_segment" };
    Ok(json!({"execution":execution,"day":day,"task":task,'''
assert old in src
src=src.replace(old,new,1)
open(path,'w',encoding='utf-8').write(src)
print('patched execution strings')
