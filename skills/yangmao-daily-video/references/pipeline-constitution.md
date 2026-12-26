# AI-automated editing pipeline constitution (站长 2026-12-06 定案)

These principles govern every tool, template and workflow in this pipeline.
When a process conflicts with them, the process is wrong, not the principles.

1. **The operator is an AI, not a human.** Inputs are JSON and file paths,
   behaviour is deterministic, invalid input is rejected at the input stage,
   output carries machine-checkable receipts. Flexibility is a cost, not a
   feature: every discretionary choice is manual research time the AI pays
   on every single episode, with different results each time.

2. **Speed comes from eliminated rework, not hurry.** Validation is
   millisecond-scale and pre-render (slot keys, capacity, move geometry,
   pixel budgets). Coordinate correctness is verified zero-render. Iteration
   happens on 3-8 second spans, never full renders. Frozen shots do not
   change. There is no "render it and see" step anywhere in the chain.

3. **Everything is a reproducible structure or it is disposable.** Any new
   visual device — template, transition, camera language — must land as
   slots + validation + catalog entry. Only then does it inherit the
   foundation and become a permanent pipeline asset. Work that never becomes
   data-driven structure rots after one use and does not get built twice.

4. **Deliberate constraint is engineering discipline.** 12 shot templates,
   4 camera primitives, at most 2 moves per shot, fixed aspect-ratio windows.
   These limits are what turns "roughly the same each time" into "strictly
   identical given the same input". Do not loosen them without an owner's
   ruling.

5. **Content drives timing; structure stays fixed.** Narration clock (the
   alignment artifact) is the single time authority. Camera moves reference
   sentence positions, never absolute seconds. Template visuals do not
   change per episode — only the data poured into them does.
