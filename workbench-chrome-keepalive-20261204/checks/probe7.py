lines=open(r'target/ordered-media-058/extension/background.js',encoding='utf-8').read().splitlines()
for i in range(995, 1062):
    print(i+1, lines[i][:150])
