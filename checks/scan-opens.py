import io, re
for f in ['target/x-thread-transport-20261201/src/x_thread_transport.rs', 'target/x-thread-transport-20261201/src/x_thread.rs']:
    txt = io.open(f, encoding='utf-8').read()
    # find SQL string literals mentioning opens/closes from x_thread_releases
    for m in re.finditer(r'SELECT[^"]*opens[^"]*x_thread_releases[^"]*', txt):
        print(f, txt[:m.start()].count('\n')+1, repr(m.group(0)[:200]))
    for m in re.finditer(r'r\.opens|r\.closes', txt):
        print(f, txt[:m.start()].count('\n')+1, repr(txt[max(0,m.start()-120):m.start()+120].replace('\n','|')[:240]))
        print('---')
