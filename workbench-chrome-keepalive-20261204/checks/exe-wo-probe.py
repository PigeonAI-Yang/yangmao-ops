exe = open("target/writeoff-20261202/build/release/yangmao-ops.exe","rb").read()
print("has writeoff action:", exe.count("writeoff_not_on_platform".encode()))
print("has intent-clear comment:", exe.count("形同虚设".encode()))
print("has confirmation phrase:", exe.count("销账必须明确录入".encode()))
