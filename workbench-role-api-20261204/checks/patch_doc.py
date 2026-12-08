import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\TAB-LIFECYCLE.md"
s = io.open(p, encoding="utf-8").read()

# 1) 更新验证段为 15/15 并补两条新用例
a = """## 离线决策验证(tab-ledger-readback.json,13/13 通过)
桩 Chrome API 隔离验证:结案关闭、漂移不关且解除、在途导航不关、
活跃引用阻止关闭、同单复用命中、异单/漂移不复用、关闭失败可追踪、
清扫只清消失登记、处置 close 带空窗/release 交还、同 URL 不同文档不关、
无继续用途终态归属关闭、关闭路径漂移解除不冒领、幂等重登记保归属。"""
b = """## 离线决策验证(tab-ledger-readback.json,15/15 通过)
桩 Chrome API 隔离验证:结案关闭、漂移不关且解除、在途导航不关、
活跃引用阻止关闭、同单复用命中、异单/漂移不复用、关闭失败可追踪、
清扫只清消失登记、处置 close 带空窗/release 交还、同 URL 不同文档不关、
无继续用途终态归属关闭、关闭路径漂移解除不冒领、幂等重登记保归属。
第二轮定向核对(从编辑页到失败原帖再对账):
- 正例:撰写页登记文档→跳原帖后旧文档灭失,按 public 相位注入成功的
  真实原帖文档重绑(annotate 合并语义,先 url 后 document_id),落
  unknown 保留后对账探查 reusable 命中复用,登记 URL 是精确原帖地址——
  不开新页。
- 反例:缺了重绑时登记仍指撰写页旧文档,文档已灭失(documentIds
  注入即抛错,复刻 Chrome 语义),reusable 因 document_unreachable
  解除登记返回 null——锁死 #6 之后再开新页的回归。

### 第二轮验收修订内容
1. 原帖文档重绑(background.js view()):public 相位注入结果只要不是
   public_target_changed / page_script_exception,即证明已越过 inspect 的
   location.href===permalink 守卫,注入所在文档就是真实原帖文档;立即
   把台账重绑到它(publicDocument=entry.documentId,annotate url+document_id)。
   正文/链接核实失败(original_post_not_verified 等)落 unknown 的同样
   重绑——正文能否核实是独立问题,不影响归属。修前登记仍指撰写页文档,
   下次对账 reusable 误判 document_unreachable 再开新页(重现 #6 缺陷)。
2. 采集停点降级关闭修复(x-list-transport.js):停点判定以服务端记账
   票据为准,不只看本端 finish.outcome——outcome 是 capture 但票据记了
   访问停点(accessReasons)或账户范围停点(stop_scope==="account")的,
   视同停点取证现场保留(理由 list_<outcome>_access_stop),不被降级关闭。"""
assert s.count(a) == 1, "verify section anchor"
s = s.replace(a, b)

# 2) 更新散列段
a2 = """## 文件散列
- background.js 4EB673C8F0355502FB1DDF2BA467345DD9C8C319885D7B34FF847A47F10B4C9D
- x-list-transport.js 343FA596252162D6E8D1A1CC9403AD61D462FEDBDC6582BA55EEC853DD032D1B"""
b2 = """## 文件散列(第二轮修订后)
- background.js 1BA5E79C24AE9173876DDBD6B17AAFC450B110518654BC65DA7159D05CE8CBD7
- x-list-transport.js B4F5E3CBD103FF4760B825CF19CC0CA53B9D5F7BFD3442138EAA43BECA842E75"""
assert s.count(a2) == 1, "hash anchor"
s = s.replace(a2, b2)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("doc updated")
