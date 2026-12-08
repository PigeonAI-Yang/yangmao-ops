@echo off
rem 写手班 precheck 包装：调用 yangmao-ops plan-precheck 判定当日创作清单是否落定。
rem 退出码契约（供 Orca --precheck 使用，非零即跳过班次并记 skipped_precheck）：
rem   2 = 确认没有清单，跳班（这正是硬闸要的留痕）
rem   其他 = 放行让班次跑——机械故障（二进制不存在、数据库打不开等）不伪装成
rem          "已确认没有清单"，由服务端 HTTP 闸兜底拦取料，班次本身不至于被
rem          机械问题静默吞掉。
"J:\PigeonYang\yangmao-ops\state\runtime\workbench\yangmao-ops.exe" plan-precheck --db "J:\PigeonYang\yangmao-ops\state\ops.sqlite3" 1>&2
if errorlevel 3 exit /b 0
if errorlevel 2 exit /b 2
if errorlevel 1 exit /b 0
exit /b 0
