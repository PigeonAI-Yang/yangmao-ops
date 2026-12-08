import shutil, os
# extension candidate: the crop-attribution tree IS the full new client
src_ext=r'target/article-crop-attribution-20261201/extension'
dst=r'target/article-cover-resume-20261201'
if os.path.exists(dst): shutil.rmtree(dst)
os.makedirs(dst)
shutil.copytree(src_ext, os.path.join(dst,'extension'))
# backend: pending-reconcile tree (058 base + bound/terminal gates)
shutil.copytree(r'target/article-pending-reconcile-20261201/backend-source', os.path.join(dst,'backend-source'))
print('tree ready')
