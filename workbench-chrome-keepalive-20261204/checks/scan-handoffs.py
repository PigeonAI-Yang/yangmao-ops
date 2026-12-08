import io, re
txt = io.open('target/x-thread-transport-20261201/src/work_handoffs.rs', encoding='utf-8').read()
for m in list(re.finditer('x_thread|"thread"|CHANNEL', txt))[:24]:
    frag = txt[max(0, m.start()-120):m.start()+160].replace('\n', '|')
    print(m.start(), repr(frag[:280]))
    print('---')
