import difflib
pairs = [
    ("target/follow-home-recovery-45692e71-candidate/backend-source/src/article_transport.rs",
     "target/article-transport-schema-45692e71-candidate/backend-source/src/article_transport.rs", "article_transport.rs"),
    ("target/follow-home-recovery-45692e71-candidate/backend-source/src/article_creation.rs",
     "target/article-transport-schema-45692e71-candidate/backend-source/src/article_creation.rs", "article_creation.rs"),
]
for a, b, name in pairs:
    aa = open(a, encoding="utf-8").read().splitlines()
    bb = open(b, encoding="utf-8").read().splitlines()
    print(f"===== {name} ({len(aa)} -> {len(bb)} lines) =====")
    for line in difflib.unified_diff(aa, bb, "before", "after", lineterm="", n=2):
        print(line)
