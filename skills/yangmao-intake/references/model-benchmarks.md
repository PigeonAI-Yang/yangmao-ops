# New-model benchmarks and leaderboard handoff

Revision: **YM-MODEL-BENCHMARKS-1.0**, 2026-11-18.

Human requirement: material involving a new model must include the results of relevant public benchmarks and leaderboards. This reference extends the existing intake candidate, full-card, delivery and acceptance procedure; it creates no separate collection round or publication authority.

## Collection and evidence

1. Identify the exact announced model, release/version, endpoint and reasoning setting before matching scores. Do not substitute another family member, preview, release or effort setting. Record unknown configuration rather than assuming a match.
2. Map the relevant dimensions to the product's intended tasks: coding, reasoning/knowledge, vision/multimodal, tool use/agents, and efficiency as applicable. Collect the available relevant public benchmark and leaderboard results across these dimensions, including weak or unfavorable results. Do not select only a favorable vendor chart or one leaderboard. Record why a dimension is not applicable; there is no invented fixed number of boards or tests.
3. Use the original evaluation report or leaderboard entry and retain a traceable excerpt, export or original chart. Label each result as `vendor_self_report`, `independent_evaluation` or `arena_votes`. A vendor's quotation of an independent score remains a quotation until the original is checked; identify that evidence limitation. These are published results, never Yangmao's own tests or a reader's business-task success rate.
4. Match comparators only within the same benchmark/version, task definition, metric and compatible test conditions. Preserve differences in reasoning budget, tools/harness, sampling/attempt count, context, modality and scoring where relevant. If conditions differ or are undisclosed, explain the limitation and do not calculate an apparent improvement from incompatible scores. Record rank only when the source publishes it, with the board scope, ties and snapshot date when available; do not derive a rank from a partial chart.
5. Separate evaluation/publication date, leaderboard snapshot date and actual verification time. Keep the source's date precision and retain unknowns. A current retrieval does not establish a current evaluation or prove a historic ranking. Record whether evidence was checked live or reused from an earlier retained capture.
6. Stop the affected source on authentication challenges, denial or rate limits. Do not retry or use mirrors to bypass a stop. Continue reachable work within the assigned scope and record a named owner, exact missing evidence, last attempt, next action and return time or resumption trigger. Do not run model requests, paid evaluations or a new sweep under this rule-update assignment.

## Fields in existing candidates and material cards

For a lightweight new-model candidate, add a `benchmark_scan` summary or link: exact model/configuration, relevant dimensions and sources considered, available results and gaps, owner and continuation. Keep the existing candidate ID and disposition. When expanded into a full card, add `benchmarks` with the result rows below and retain the coverage summary. Evidence may live in the existing linked facts/attachment files; do not introduce a separate service or database.

Use this coverage table for `benchmark_scan`:

| Dimension / relevant benchmark or board | Source checked / retained evidence | Exact model and configuration match | Status and exact gap | Owner / last attempt / next action / return or trigger |
| --- | --- | --- | --- | --- |
| Fill from actual work; do not prefill results | Original URL and local evidence link, if available | Matched, mismatch, or unknown with explanation | `available`, `not_listed`, `no_public_result_found`, `blocked`, `not_checked`, or `not_applicable` with reason | Required for unresolved relevant gaps |

`no_public_result_found` means no result was found in the stated checked sources, not proof that none exists. `not_listed` describes a specific board snapshot. A blocked or unchecked board is not an absent score. Keep these states distinct and preserve the original candidate's supported facts.

For each item in `benchmarks`, record:

| Field | Required meaning |
| --- | --- |
| `benchmark`, `dimension`, `metric` | Benchmark/board name and version, task dimension, scoring definition/unit and whether higher/lower is better |
| `model`, `version`, `reasoning_setting` | Exact evaluated model/configuration; unknowns and any mismatch with the announced model |
| `result`, `rank` | Published value/unit; published rank and scope if available, otherwise unknown/not published |
| `source_type`, `evaluator` | Vendor self-report, independent evaluation or arena votes; responsible publisher/evaluator |
| `evaluation_date`, `snapshot_date`, `verified_at` | Separate dates/times with actual precision; state live check or retained evidence reuse |
| `source_url`, `evidence` | Original report/board URL and traceable local excerpt/chart/capture with provenance |
| `conditions` | Relevant benchmark version, reasoning budget, harness/tools, attempts/sampling, context/modality and scoring; undisclosed fields remain unknown |
| `comparators`, `limitations` | Same-test reference models/configurations and limits on comparison, interpretation or model identity |
| `presentation` | Linked blog-ready table or source chart, caption, source credit and usage status; no assumed reuse permission |

Provide a reader-usable table of benchmark, exact model/setting, score/unit, published rank, comparable reference, source/date and material limitation. Link the full evidence fields when too long for the table. For charts, preserve original files and labels/conditions; apply the existing `content_images` handoff for provenance, clarity and usage information. Unknown usage permission stays unknown. A sourced table may be used when a source chart is unsuitable; do not invent an official chart.

## Handoff acceptance

- Every new-model candidate/full card has a linked coverage summary; full cards include the available relevant result rows and a usable table/chart handoff. Review relevant dimensions and stated sources rather than equating one attractive chart with complete coverage.
- Check each score, unit, rank, date, model version and reasoning setting against its cited evidence. Identify mismatches and missing conditions before the writer reuses a result. Distinguish vendor, independent and arena evidence in both the table and receipt.
- Check comparator compatibility, retained unfavorable results, and evidence/asset links. No mixed-board aggregate, invented scores, unsupported rank or claim of local testing may pass.
- Explicit missing results can be handed over with their scope, owner and continuation; do not imply the scores were obtained or that the model has no capability. Mark whether the benchmark handoff is complete for the checked scope or incomplete and why. Missing benchmark evidence does not erase separately supported announcement or price facts, and does not justify an unsupported capability claim.
- Explain what the results suggest for relevant reader tasks and what they do not establish. Benchmark coverage complements product capability/task analysis; it does not replace it or prove workload cost, cache hit rate, reliability or task success.

These are manual workflow and review requirements. Updating them does not retrospectively certify existing cards or articles, reopen stopped collection, authorize model tests, or publish content.
