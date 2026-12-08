import shutil, os
src_root = "target/follow-home-recovery-45692e71-candidate/backend-source"
dst_root = "target/article-line-3d2f0f28-candidate/backend-source"
if os.path.exists(dst_root):
    shutil.rmtree(dst_root)
os.makedirs(dst_root)
for item in os.listdir(src_root):
    s = os.path.join(src_root, item)
    d = os.path.join(dst_root, item)
    if os.path.isdir(s):
        shutil.copytree(s, d)
    else:
        shutil.copy2(s, d)
print("copied baseline tree")
# 覆盖迁移版 article_transport/article_creation(我已修迁移+显式列名的版本)
for f in ["article_transport.rs", "article_creation.rs"]:
    shutil.copy2(os.path.join("target/article-transport-schema-45692e71-candidate/backend-source/src", f),
                 os.path.join(dst_root, "src", f))
    print("ported", f)
