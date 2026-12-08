lines=open('ui/role-work.tsx',encoding='utf-8').read().splitlines()
for i in range(215,260):
    print(i+1,lines[i])
print('---render---')
for i in range(330,380):
    print(i+1,lines[i])
