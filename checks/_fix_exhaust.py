path=r'target/x-thread-transport-20261201/src/x_thread_transport.rs'
src=open(path,encoding='utf-8').read()
old='''            | x_thread::Action::Release { actor, .. } => actor.clone(),'''
assert old in src
src=src.replace(old,'''            | x_thread::Action::PlanReconcile { actor, .. }
            | x_thread::Action::Release { actor, .. } => actor.clone(),''',1)
open(path,'w',encoding='utf-8').write(src)
print('fixed exhaustive match')
