import os, subprocess, time
p = r'J:\PigeonYang\yangmao-ops\desktop\target\debug\yangmao-ops-shell.exe'
print('exists:', os.path.exists(p))
if os.path.exists(p):
    subprocess.Popen([p], creationflags=subprocess.DETACHED_PROCESS)
    time.sleep(5)
q = chr(34)
os.system('tasklist /FI ' + q + 'IMAGENAME eq yangmao-ops-shell.exe' + q)
