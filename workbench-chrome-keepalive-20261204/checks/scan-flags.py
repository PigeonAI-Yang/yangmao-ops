import io, re
txt = io.open('target/x-thread-transport-20261201/src/main.rs', encoding='utf-8').read()
for m in re.finditer('"serve"|--daily|task-clock|task_clock:', txt):
    frag = txt[max(0, m.start()-100):m.start()+150].replace('\n', '|')[:230]
    print(txt[:m.start()].count('\n')+1, frag)
    print('---')
