import io
lc=io.open(r'J:\PigeonYang\yangmao-ops\target\cto-browser-tab-lifecycle-20261130\background.js',encoding='utf-8').read().splitlines()
print('=== closeFinishedWorkTab + surroundings, lc lines 680-770 ===')
for i in range(679,770):
    print(f'{i+1}: {lc[i]}')
