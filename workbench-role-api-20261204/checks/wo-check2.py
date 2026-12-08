import os, subprocess, sys
# quick check first, then rebuild
os.chdir("target/writeoff-20261202")
r = subprocess.run(["cargo","check","--offline","--target-dir","build"], capture_output=True, text=True)
print("check rc:", r.returncode)
if r.returncode: print((r.stdout + r.stderr)[-800:])
