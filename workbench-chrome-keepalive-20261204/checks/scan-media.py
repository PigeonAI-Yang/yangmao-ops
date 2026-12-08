import io
txt = io.open('target/x-thread-transport-20261201/src/x_thread_transport.rs', encoding='utf-8').read()
idx = txt.find('pub(crate) async fn media')
print(txt[idx:idx+1500])
