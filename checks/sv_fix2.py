import io
p=r'J:\PigeonYang\yangmao-ops\src\extension_jobs.rs'
t=io.open(p,encoding='utf-8').read()

old1='''// 有序证据核验:提交意图的装版证据与公开回读的逐位对照。
// 服务端只验证证据链的内部一致性与不可伪造性——逐位宽高比交叉、
// 稳定媒体 ID 链、计数与冻结数一致;不重复客户端的平台观察。'''
new1='''// 有序证据核验:提交意图的装版证据与公开回读的逐位对照。
// 服务端只验证证据链的内部一致性——装版侧每位置有源字节或连续性
// 媒体 ID 证明、计数与冻结数一致;回读侧唯一可确认的顺序证据是
// 稳定媒体 ID 逐位一致,宽高比只辅助识别裁切,不构成顺序证明。'''
assert t.count(old1)==1
t=t.replace(old1,new1)

old2='''                            // 逐位交叉一致——同一位置的媒体 ID 链或宽高比序列吻合,
                            // 计数等于冻结数。两边都是平台实读;对不上就是 unknown
                            // 待核,绝不按预期字段冒充。宽高比只辅助识别裁切,
                            // 单独不构成顺序证明:必须有提交前已证明的媒体 ID 链
                            // 或逐位等价证据(回读里 order_proof 如实分级)。'''
new2='''                            // 逐位交叉一致——同一位置的稳定媒体 ID 吻合,计数
                            // 等于冻结数。两边都是平台实读;对不上就是 unknown
                            // 待核,绝不按预期字段冒充。宽高比只辅助识别裁切,
                            // 单独不构成顺序证明(两张同比例图对调也会通过):
                            // 必须有提交前经节点连续性证明的媒体 ID 链,客户端
                            // 的 order_proof 分级如实上报,服务端只认 stable_media_ids。'''
assert t.count(old2)==1
t=t.replace(old2,new2)

io.open(p,'w',encoding='utf-8',newline='').write(t)
print('comments updated')
