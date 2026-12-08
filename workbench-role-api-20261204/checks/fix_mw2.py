import io
p = r"J:\PigeonYang\yangmao-ops\checks\mount-wait-check.cjs"
s = io.open(p, encoding="utf-8").read()

a = '''  const evalScope = `
    const mountWait = ${block.replace("const mountWait=(()=>{", "(()=>{")};
    return mountWait();
  `;
  const run = new Function("waiting", "view", "return (async()=>{" + evalScope + "})()");
  return { run: () => run(waiting, view), calls: () => calls };'''
b = '''  const body = block + "\\nreturn mountWait();";
  const run = new Function("waiting", "view", "return (async()=>{" + body + "})()");
  return { run: () => run(waiting, view), calls: () => calls };'''
assert s.count(a) == 1, "a"
s = s.replace(a, b)

# 修正两条断言的轮次:it1 即 stable=1,iter8 时 stable=8 定论;变体第5轮签名变 y 重计
a1 = 'return v.reason === "composer_mount_stalled" && r.calls() === 9; // stable 从第2轮起计,第9轮达8'
b1 = 'return v.reason === "composer_mount_stalled" && r.calls() === 8; // iter1 即 stable=1,iter8 双达8'
assert s.count(a1) == 1, "a1"
s = s.replace(a1, b1)
a2 = 'return v.reason === "composer_mount_stalled" && r.calls() === 13; // 第5轮签名变 y 重计,第13轮稳定达8'
b2 = 'return v.reason === "composer_mount_stalled" && r.calls() === 12; // 第5轮 y 重计 stable=1,iter12 达8'
assert s.count(a2) == 1, "a2"
s = s.replace(a2, b2)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("harness fixed")
