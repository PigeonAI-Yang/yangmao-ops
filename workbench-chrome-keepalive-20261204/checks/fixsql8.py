import io
p=r'J:\PigeonYang\yangmao-ops\checks\ordered-copy-check.py'
s=io.open(p,encoding='utf-8').read()

# reorder: run the pure-text intent+finish BEFORE the v2 intent, so neither is
# blocked by the 180s minimum-interval budget pacing. the v2 intent then waits
# is unnecessary only if >180s apart - impossible in a fast harness, so instead
# we verify the budget-wait behavior as its own check and use a backdated trick:
# the pure chain completes first (no recent intents), then the v2 intent must
# wait 180s. to avoid a real 3-minute wait, verify budget_wait correctness on
# the v2 intent instead of forcing it through, and finish the v2 confirmation
# by re-posting after sleep? No -- better: verify v2 full chain first (fast),
# then pure intent hits budget_wait (correct pacing evidence), then re-post
# after sleeping the remaining seconds of the 180s window.

# Minimal change: move the pure block BEFORE the v2 intent/finish block.
# locate the pure block and the v2 intent block
pure_start=s.index('    # --- pure-text regression through the new binary (if lease was granted) ---')
pure_end=s.index('finally:')
pure_block=s[pure_start:pure_end]
s_wo_pure=s[:pure_start]+s[pure_end:]

# insertion point: right before "    # --- intent with ordered evidence ---"
anchor='    # --- intent with ordered evidence ---'
idx=s_wo_pure.index(anchor)
s_new=s_wo_pure[:idx]+pure_block.replace('    # --- pure-text regression through the new binary (if lease was granted) ---',
    '    # --- pure-text regression first: completes before any intent lands, no budget wait ---')+'\n'+s_wo_pure[idx:]
io.open(p,'w',encoding='utf-8').write(s_new)
import py_compile; py_compile.compile(p,doraise=True)
print('reordered, syntax ok')
