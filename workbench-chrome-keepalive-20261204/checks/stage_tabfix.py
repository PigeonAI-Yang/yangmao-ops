import shutil, os
dst = "target/legacy-readback-tabfix-20261130"
os.makedirs(dst, exist_ok=True)
shutil.copy2("browser-extension/article-transport.js", os.path.join(dst, "article-transport.js"))
shutil.copy2("browser-extension/manifest.json", os.path.join(dst, "manifest.json"))
print("isolated candidate staged")
