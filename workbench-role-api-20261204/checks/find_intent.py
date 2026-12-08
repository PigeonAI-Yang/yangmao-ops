src = open(r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs', encoding='utf-8').read()
lines = src.split('\n')
for n,l in enumerate(lines,1):
    if 'action=="intent"' in l:
        print('line', n)
        print('\n'.join(f'{i+1}: {lines[i]}' for i in range(n-1, n+40)))
        break
