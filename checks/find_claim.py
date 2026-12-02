src = open(r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs', encoding='utf-8').read()
lines = src.split('\n')
for n,l in enumerate(lines,1):
    if 'SELECT id,package,purpose,day,task,actor FROM browser_extension_jobs' in l:
        print(n, lines[n-1][:120])
        print('\n'.join(f'{i+1}: {lines[i]}' for i in range(n-1, n+32)))
        break
