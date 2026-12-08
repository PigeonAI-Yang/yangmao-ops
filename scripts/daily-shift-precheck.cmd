@echo off
rem 日报写作班 precheck 包装：当日创作清单里存在非撤题的「日报」行才放行。
rem 与写手候选闸同一退出码契约：2=确认没有该类行，跳班记 skipped_precheck；
rem 机械故障（exit 3 或其他异常）放行——日报班没有 HTTP 闸兜底，但机械问题
rem 同样不该伪装成「已确认没有片单」静默吞班；误判放行的代价是空转，比静默
rem 吞班的代价小且可查。
"J:\PigeonYang\yangmao-ops\state\runtime\workbench\yangmao-ops.exe" plan-precheck --db "J:\PigeonYang\yangmao-ops\state\ops.sqlite3" --require-row-kind daily 1>&2
if errorlevel 3 exit /b 0
if errorlevel 2 exit /b 2
if errorlevel 1 exit /b 0
exit /b 0
