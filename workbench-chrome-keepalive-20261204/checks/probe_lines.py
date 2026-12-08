lines = open(r"J:\PigeonYang\yangmao-ops\src\extension_jobs.rs", encoding="utf-8").read().splitlines()
needles = ['resume_preparation")', 'resume_identity', 'action=="grant"', 'action=="claim"', 'matches!(action']
for i, l in enumerate(lines):
    if any(n in l for n in needles):
        print(i + 1, l[:100])
