path = "ui/short-queue-panel.tsx"
src = open(path, encoding="utf8").read()

old = 'import {ShortReconcile} from "./short-reconcile";'
assert src.count(old) == 1
src = src.replace(old, 'import {ShortReconcile, ShortWriteoff} from "./short-reconcile";', 1)

old2 = '''              {location.origin==="http://127.0.0.1:8774"&&row.job?.state==="unknown"&&row.job.intent_at&&row.job.purpose==="publish"&&
                <ShortReconcile id={row.job.id} knownUrl={jobReceipt?.permalink} onSettled={()=>void refreshQueue.current?.()} />}'''
assert src.count(old2) == 1, f"count {src.count(old2)}"
new2 = '''              {location.origin==="http://127.0.0.1:8774"&&row.job?.state==="unknown"&&row.job.intent_at&&row.job.purpose==="publish"&&
                <ShortReconcile id={row.job.id} knownUrl={jobReceipt?.permalink} onSettled={()=>void refreshQueue.current?.()} />}
              {location.origin==="http://127.0.0.1:8774"&&row.job?.state==="unknown"&&row.job.intent_at&&row.job.purpose==="publish"&&
                <ShortWriteoff id={row.job.id} onSettled={()=>void refreshQueue.current?.()} />}'''
out = src.replace(old2, new2, 1)
assert out != src
open(path, "w", encoding="utf8", newline="\n").write(out)
print("panel wired")
