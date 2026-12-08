path=r'target/x-thread-transport-20261201/src/task_admin.rs'
src=open(path,encoding='utf-8').read()

# 1) dispatch_channel 增加 x_thread
old='''            "x_post_metrics" => Some("x-post-metrics"),
            _ => None,'''
new='''            "x_post_metrics" => Some("x-post-metrics"),
            "x_thread_local_dispatch" => Some("x_thread"),
            _ => None,'''
assert old in src,'channel anchor missing'
src=src.replace(old,new,1)

# 2) active() 的同线路判定:串帖与短帖/长文/名单同一已配对扩展线路
old2='''                self.dispatch_channel()==Some("x_article") || self.dispatch_channel()==Some("x")
                || matches!(self.dispatch_channel(),Some("x-intake" | "x-post-metrics")))'''
new2='''                self.dispatch_channel()==Some("x_article") || self.dispatch_channel()==Some("x")
                || matches!(self.dispatch_channel(),Some("x-intake" | "x-post-metrics" | "x_thread")))'''
assert old2 in src,'active anchor missing'
src=src.replace(old2,new2,1)

# 3) 任务卡(紧跟 x_article_local_dispatch 卡之后)
anchor3='''    task!("x_post_metrics","X 已发帖数据回采","今天","采集","采集","",None,CONNECTED,"按已确认原帖自动回采，公开互动与作者后台分列"),'''
assert anchor3 in src,'card anchor missing'
card='''    task!(
        "x_thread_local_dispatch",
        "X 串帖 · 本机排期",
        "新任务",
        "发布",
        "发布岗",
        "",
        None,
        CONNECTED,
        "本机时钟按每份串帖放行时窗逐段派发；有意图的段只对账"
    ),
'''
src=src.replace(anchor3,card+anchor3,1)
open(path,'w',encoding='utf-8').write(src)
print('task_admin wired')
