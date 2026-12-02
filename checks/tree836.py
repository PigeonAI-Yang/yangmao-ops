import hashlib
trees = {
    "media-on-067": "target/cto-article-media-on-067/source/src/extension_jobs.rs",
    "ordered-on-066": "target/cto-ordered-on-066/source/src/extension_jobs.rs",
    "ordered-on-067": "target/cto-ordered-on-067/source/src/extension_jobs.rs",
    "ordered-058": "target/ordered-media-058/backend-source/src/extension_jobs.rs",
    "port-multimedia": "target/port-multimedia-20261201/src/extension_jobs.rs",
}
for name, p in trees.items():
    try:
        print(hashlib.sha256(open(p,"rb").read()).hexdigest()[:16], name)
    except Exception as e: print("ERR", name, e)
