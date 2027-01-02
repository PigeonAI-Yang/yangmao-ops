# Production workflow

> Governed by pipeline-constitution.md (站长 2026-12-06 定案): AI-operator-first, validation before render, reproducible structure or disposable, deliberate constraint, narration-clock timing.


Use the workspace root `J:/PigeonYang/yangmao-workspace` for episodes/templates and `J:/PigeonYang/yangmao-ops/tools/daily-video/` for scripts. The user supplies a production/adaptation request; this guide is not an instruction to start a scheduled edition. Existing output stays local and pending content review.

For current daily episodes, start with the [OpenMotion storyboard and phone review](../SKILL.md#openmotion-storyboard-and-phone-review). The HyperFrames Studio review, capture and export commands below document the legacy production path for prior editions.

## OpenMotion packaging clock

Use the [shared OpenMotion packaging clock](../../../J:/PigeonYang/yangmao-ops/tools/daily-video/openmotion_packaging.py) in each current episode builder. Read the mounted opener and selected wipes from the official master. Round each mounted clip up to the first frame outside its reserved window. Use that one clock for narration samples, subtitle intervals, and the next shot.

- At programme frame zero, play the fixed welcome 「欢迎收看羊毛团日报。」 (Traditional Chinese: 「歡迎收看羊毛團日報。」) over the approved opener animation and its sound. Record or reuse a checked standalone take of this exact line. Trim leading silence so speech begins in the first frame. Use `NarrationClock.place_welcome` to fit it without cutting speech or changing the animation: if the take is too long, record another. Mount the padded 48 kHz stereo PCM16 take as `audio#opening-welcome` at zero, at unity gain, from `assets/current/opening-welcome.wav`. Mix it with only the approved opener sounds in that window. Its subtitle is the sole caption allowed in the opener and cannot extend past it.
- On the first clear frame after the opener, start the summary picture and the fixed line 「以下是今天的主要内容。」 (Traditional Chinese: 「以下是今天的主要內容。」). Continue with the approved episode copy. The normal narration track starts with this summary line and does not repeat the welcome. Preserve the fixed span and only adjust confirmed quiet headroom when aligning the first syllable.
- Later paper wipes contain only packaging sound until the paper clears. For the registered summary-to-body wipe, read both the covered cut and the visible exit from the master motion. Replace the outgoing summary with the first body shot at the covered cut. Start the body narration and subtitle on the first clear frame. The composition's longer timeline includes an empty tail and must not keep the summary on screen or delay speech. At normal speed and in adjacent encoded frames, confirm that the wipe uncovers the next shot and the previous shot never returns. Preserve retained speech samples when using the original inter-paragraph pause as part of the wipe. The shared clock resolves each wipe re-entry from the measured voice onset: quiet breathy lead-in left by stitched synthesis is not speech, stays inside the replaced wipe span, and the onset detection must use an adaptive fraction of the local speech peak rather than a fixed noise floor. On X, the 21-frame silent cover precedes the entire programme: the welcome and its opener play together at 0.700 seconds and all programme cues share that offset.

Use [the repository's daily entry point](../../../J:/PigeonYang/yangmao-ops/tools/daily-video/openmotion_daily_gate.py) for each locale. An episode builder still owns its story, media and locale; keep its `NarrationClock` integration and generate the project directory before preview. The renderer argument is the existing pinned OpenMotion frame renderer. Use fresh output paths outside the project:

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/openmotion_daily_gate.py build $project --builder $builder --locale $locale
python J:/PigeonYang/yangmao-ops/tools/daily-video/openmotion_daily_gate.py preview $project --renderer $renderer --video $phonePreview
# Only after the actual phone preview has its recorded shot selection and pacing verdict:
python J:/PigeonYang/yangmao-ops/tools/daily-video/openmotion_daily_gate.py approve $project --preview $phonePreview --approval-reference $actualApproval
python J:/PigeonYang/yangmao-ops/tools/daily-video/openmotion_daily_gate.py export $project --renderer $renderer --video $standardVideo
# For X use the approved Simplified Chinese project, its checked standard video, and the approved original cover:
python J:/PigeonYang/yangmao-ops/tools/daily-video/openmotion_daily_gate.py x $project --standard $standardVideo --cover $approvedCover --video $xVideo
```

### Span-level fix-verify loop (added 2026-12-06)

Full-episode phone renders cost 25-35 minutes, so never re-render the whole
episode to verify a local fix. Use the span preview tool, which wraps the
pinned frame renderer with second-to-frame conversion, audio splicing and
mandated-density verification frames:

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/span_preview.py <project> <start_sec> <end_sec> <out_dir>
```

It produces `<out_dir>/preview.mp4` — the exact timeline span in phone size
with the episode mix already attached — and `<out_dir>/verify-frames/` at 3
frames per second (1/s once the clip exceeds 60 s). Frame math: phone renders
run at 15 fps, so timeline second S is frame S*15; the audio splice seeks the
same seconds into `assets/current/mix.wav`. Pass `--full` for a 1920px/30fps
render or `--no-audio` for a silent check. The underlying renderer lives in
the repo at `J:/PigeonYang/yangmao-ops/tools/daily-video/render-edition.mjs` (copied from the pinned
12-01 instance; it still uses the same npx hyperframes dist).

Workflow rule: fix builder/composition -> rebuild through the gate -> span
preview only the affected seconds -> show the owner the span before any
full-length render.

The command checks A missing or shortened window, a missing or late welcome, the wrong first summary caption, a subtitle or voice leak into a paper wipe, missing approved packaging sound, or an unsynchronized next caption and shot stops the command. It records the project and preview hashes together. If either changes, get the affected cuts rechecked and record approval for the resulting preview. After encoding it decodes the MP4 and compares the audio at the packaging joins to the checked mix. The X command also checks its 21-frame silent cover, the first programme frame and writes the shifted SRT. Keep the previews and receipts outside the project; refer to them in the existing episode review record. Dated render and export scripts are historical artifacts, not daily entry points.

Use the episode's existing [acceptance record](coordinator-acceptance.md#shot-selection-and-pacing-verdict) as the approval reference. It must identify the submitted files and record the independent decision on the picture and pacing. If the owner explicitly directs an export with a verdict still open, preserve both that instruction and the unreviewed scope. The editor records that decision; the render command does not make it. A change to the visual source, sequence, target layout or timing after approval returns the affected cut and neighboring joins to that review before another formal export.

The editor still seeks the actual cuts and watches and listens at phone width before requesting approval. After export, open the actual MP4 at the same cuts and the end. Template intent, readability, visual sync and pronunciation require review of the media; a passing gate does not establish that review. For diagnosis only, the existing `check_packaging_cues.py` can list overlapping captions without running the full gate.

## Native HyperFrames review

Put `hf-shots.json` beside the revision's `episode-plan.json`. Use the [registered sources](../../../video/templates/daily-accepted-v1/README.md) and the [18 November example](../../../video/episodes/2026-11-18/revisions/draft-v2/hf-shots.json). From the repository root:

```powershell
$shots = 'video/episodes/2026-11-18/revisions/draft-v2/hf-shots.json'
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py daily-review $shots
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py daily-review-check $shots
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py daily-studio $shots --port 4386
```

Send the Studio URL printed by the command. Play that project; the review clock estimates speech timing and contains no recorded narration. If a shot cannot use a registered template, request approval and keep that shot as a written proposal. Rebuild and resubmit changed shots. After script approval, use the same shot plan with the aligned voice in a new production revision. Media marked `review_only` must be cleared with recorded evidence or replaced and reviewed before production.

Use the registered yellow and black paper wipe on the opening and every section change. In the opening, Miejiang bows and exits downward as the paper reveals the summary. Between sections, Miejiang pushes the card left with paper visible behind her. The card covers the cut, then the card and paper sweep left to reveal the new page. Keep 1.5 seconds with only paper sound and no narration or captions at each section change. The review estimates these pauses; for production, record the measured intervals in the locked voice receipt as `section_transition_pauses` and use the matching aligned clock. Check the approach, the covered cut, and the clear page with the next line starting after the paper is gone.

For a new edition, use the current [OpenMotion opener and summary contract](#openmotion-packaging-clock). At a later section change, reserve the whole visible wipe when it lasts longer than the minimum pause. Derive the next spoken line, subtitle and body shot from the same clear-frame time. Preserve the packaging sound on its own track; a gap in the subtitle file alone does not move speech.

For a demonstration in the native daily template, put a shot like this in `hf-shots.json`. Keep the material ID, exact selection reason and attribution in the review packet.

```json
{
  "id": "official-demo",
  "segment": "news-1",
  "cue": "看这段演示",
  "template": "video",
  "file": "assets/evidence/demo.mp4",
  "usage": "cleared",
  "license_evidence": "Record the applicable source and use basis for this excerpt",
  "source_in": 4.0,
  "source_out": 10.0
}
```

Use a local MP4, MOV or WebM inside the revision. An empty cue starts the first shot of a segment; a later shot uses a unique phrase in that segment. The next cue or segment boundary ends the shot on the locked voice clock. `source_in` starts playback and `source_out` bounds how much source is available; the clip does not loop or freeze to fill time. If the interval is too short, choose a usable longer excerpt or move the cut to a matching cue. The approved frame contains the clip without stretching it and keeps source audio muted. Inspect the actual encoded interval and log the part used.

## 1. Resume or prepare the right plan

Read the requested episode's `checkpoint.json`, `episode.json` and any `render-receipt.json` first. Reuse matching completed artifacts. A new daily edition requires current facts, not an old directory renamed to today's date.

### Daily AI bulletin

Human assignment **YM-DAILY-VALUE-01** applies immediately to the **2026-11-17 remake** and subsequent daily editions. The executor handles selection, research, writing and production; the blog editor and brand/COO reviewer clear the pre-recording review packet internally before `voice` and production, and the station owner reviews only the finished video (per the 2026-12-01 ruling) before publication. This is separate from the accepted template and any passing program checks. Keep every artifact `pending_review`.

Apply [Daily selection and script review](editorial-review.md), revision **YM-DAILY-EDITORIAL-1.5**, before ranking candidates. It distinguishes new changes, still-valid background offers and dated reminders; keeps announcement/effective/verification times separate; and defines the listener-value, example, number and review rules. Keep this evidence in the existing research and pre-recording packet, without inventing new executable schema fields.

Select useful verified AI offers/savings, major AI news and the website advert. Normally use 2–3 offers and 1–2 stories as a planning guide, not a maximum that discards useful researched items; retain at least 1 offer and 1 news story for daily mode. Do not pad a shortage with stale or fabricated material. Default target is about 120 seconds, normally 105–135 measured seconds; revise the script for usefulness instead of stretching accepted audio.

For an authorized historical remake, preserve the original edition date and show its remake label. Follow the editorial contract's distinction between current claims and dated reporting from authentic retained announcements, and [Daily temporal evidence](../../../video/examples/temporal-fields.md) for the implemented representation. Do not rewrite a retained observation into today's online verification, or invent a precise hour/timezone for a date-only source. Current purchase claims and current price checks still use the real production date.

Start with `python -X utf8 scripts/material-library.py edition YYYY-MM-DD` and use `show <card ID>` for the actual source and asset paths. Use the indexed pool `docs/operations/sources/pool/YYYY-MM-DD.md` for context; it is produced once per round by [羊毛团资讯采集](../../yangmao-intake/SKILL.md) under the [material pool plan](../../../docs/operations/2026-11-17-x-source-plan.md) §§4, 8–9, **YM-INTAKE-1.2**. Inspect the complete relevant candidate table, including pending and differently routed events; prioritize daily recommendations without treating `use` as a whitelist. Apply the daily timing/value rules to actual supported claims. Record candidate/card IDs and reasons when selecting a supported card for a new use; the collector updates routing. Missing tags are not missing evidence, and adding a tag does not verify a claim. Return omitted events, incomplete evidence or false statuses to the collector through the coordinator with IDs/raw references; do not fill the gap with an old example or infer that only the tagged stories exist. Do not read X Lists or rerun the official sweep here. Official rechecks retain the existing limits (`conflict`, `stale` or verification older than 24 hours); coordinate any evidence or `taken_by` write with the single pool writer. If required Lists are missing, lead the owner-facing selection with actual X List coverage (N/M), the affected candidates or unknown scope, collector and next action. Present selections as provisional until the missing sources are reconciled. A note buried in the pool does not satisfy this handoff. If the expected pool is missing, request collector follow-up. Retained-data reorganization does not authorize another online round or a bypass of stopped access.

Verification follow-through uses the existing pending table under plan §4: the collector owns each gap, the coordinator tracks assigned priority outcomes, and the writer uses only supported claims. Return current-edition gaps with candidate IDs and intended claims; require an owner, priority, next action and return time or a specific blocker/deferral trigger. Do not silently drop an earlier story because optional evidence is missing, or treat a failed page read as a factual contradiction. An authentic official announcement can support narrowly attributed news while purchasing or comparison terms remain unverified. A pending label alone does not complete assigned verification; it grants no new collection or publication authority.

Offer selection and writing follow the [offer value standard](../../../docs/operations/2026-11-17-offer-value-standard.md):

- Rank candidate offers by value type: lower unit cost or larger allowance at the same price; allowance above like-for-like official metered price; new model access; capped free allowance; plain price discount last. A plain discount becomes a main item only after its models, allowance and deduction rules are known. Do not rank by discount size or headline.
- For each offer, research and record a `value` object on the deal story (models and tier limits, allowance unit/amount/deduction/refresh, 5-hour/weekly/monthly windows, concurrency, overage, client/region/privacy conditions, official baseline with URL and verification time, comparison basis/result/break-even, fit, unknowns). Write “未公开” for undisclosed items. The current validator ignores `value`; the writer fills it and the reviewer checks it.
- Compare API and coding plans with the same model, version, input/cached/output mix and peak/off-peak period. State that multiples hold only when the allowance is used up, and give the break-even point. Compare image/video plans by models, credits, cost per generation, generation count and rights; do not convert them to API money.
- Each offer narration answers, in order: price, models, usage obtained, like-for-like saving with its condition, and who should buy or skip. When time is short, keep usage, saving and fit plus the decisive limit in narration; put the rest on screen and in `companion.md`. Drop an offer rather than drop its conditions. Any spoken multiple or saving is also a `claims` entry.

The pre-recording packet contains all four items:

The script component now includes segment-by-segment **narration paired with independently authored screen copy**, plus a separate subtitle-text draft. Follow the editorial contract: subtitles track speech, screen text is condensed, and all factual units/conditions match. Text-only requests stop at this packet; subtitle draft chunks have no fabricated timecodes. Root production artifacts must not be treated as synchronized merely because a new paired draft exists.

For an information-card scene, include the selected card structure, source/card IDs, brand registry IDs or exact text fallback, optional approved Miejiang reaction and intended spoken focus cues in that same packet. Apply [visual asset rules](visual-assets.md). The collector owns brand acquisition and missing-source follow-up; the writer owns asset choice and screen copy. After approved recording, derive cue timing from the final aligned voice, copy selected files locally with provenance, and inspect the resulting composition. A silent template preview's estimated clock is never an episode clock.

1. Candidate list: lead origin, temporal treatment, announcement/change evidence, effective time, verification time, why it matters to this edition, value-priority class 1–5, and selection/rejection with reasons. Follow the table in the editorial contract; do not use a rechecked evergreen example to fill the main-offer slot.
2. Selected-offer value tables: one row each for price, models, allowance, comparable saving with conditions, and buy/skip fit; attach official sources and retain the detailed `value` objects in the episode plan.
3. Complete canonical narration script, including news and the website advert. Follow the Scheme B number rule: write spoken amounts, multipliers, decimals, percentages and dates in natural Mandarin words inside `script.txt` / `narration` (e.g. `四块九美元`, `零点一八倍`), while keeping **Arabic digits** in all viewer-read text (`caption_display`, screen cards, covers, titles and descriptions, e.g. `$4.90`, `0.18x`) and exact model/version identifiers everywhere.
4. Five explicit self-check results: selection reason; consistent comparison basis; complete conditions or `未公开`; conditional multiples plus break-even; and an actionable buy/usage-based/skip conclusion. Write `通过` or `未通过 + 原因` for each. Any failed item requires revision before recording. Include unresolved questions in the packet instead of weakening a requirement.

Beside the five value checks, report temporal-selection, numeric-split and [first-listen comprehension](editorial-review.md#make-the-first-listen-self-contained) results. Revise and recheck any incomplete context or reasoning before internal sign-off. Separate machine checks, executor self-review, internal editorial sign-off and unproduced artifacts using the editorial contract's report template. If qualifying material is missing, return the evidence gap rather than padding or weakening the standard.

Script review is owned internally by the blog editor and brand/COO reviewer — do **not** stop and wait for the station owner to confirm a script (per the 2026-12-01 ruling, the owner reviews only the finished video). After internal script sign-off and production, include an `优惠价值检查` section in `REVIEW.md` documenting each offer's comparison basis, calculation, break-even and undisclosed items. Deliver `research.json` with the MP4, SRT, episode plan, companion copy, four covers and cover receipt. Recheck the primary sources for the actual edition; do not reuse the November 17 OpenCode example as a fresh finding.

Use [the plan schema example](../../../video/examples/episode.json) only to understand fields. It is an explicitly fictional fixture, rejected by the daily CLI. Do not remove its marker or reuse its invented prices as research.

- Prefer official pricing, terms, help, changelogs and newsrooms. Existing site drafts/social posts/search snippets are leads until their claims are verified. The executing AI researches and writes; the CLI only processes authored data.
- Retain primary HTTPS source, source name, evidence, region, three-letter currency, price, billing period, eligibility, renewal, expiry/current status and actual verification time. Distinguish subscriptions from API charges, annual-equivalent from monthly billing and an ongoing free tier from a new promotion. Do not promise unverified lowest prices/reliability/after-sales or terms circumvention.
- Source verification is within 24 hours. News normally falls within 24 hours; up to 72 hours needs an original-date/context note. A source reused within seven days needs a real `update_reason`. Stop the affected request on denial/challenge/rate limit, without bypass or automatic retry.
- Follow the existing structure: `intro.narration` + ordered `stories[].narration` + `advert.narration` equals top-level `narration` exactly. The advert uses `https://ymtuan.live`; the URL normally appears only in the advert. When the owner asks for a URL-free closing, set `advert.show_url: false`, keep the canonical URL in `advert.url` as metadata, and omit it from the end card, narration and subtitles. Never suggest that the disabled shop accepts orders. The closing promo beat times to the last non-empty line of `advert.narration` by default; pin `advert.invite` to an exact cue phrase inside that narration when the beat should land mid-line (no fixed sign-off copy is hard-coded in the compiler, so changing the sign-off wording never requires a template edit). Each story retains decision-relevant spoken/displayed `claims`. Text scenes are checked against visible body/heading; media-only scenes are checked against displayed subtitles. Keep captions semantically faithful to the source and recording.
- Before handing off for review, run the value checklist in the offer value standard §6: consistent comparison basis, complete conditions, conditional multiples with break-even, a usable buy/skip conclusion, and a valid selection reason. Record the result in `REVIEW.md`; return the script for revision if any item fails.
- Before `init`/`build`, author `caption_display` for every daily or article episode using the [subtitle punctuation rule](templates.md#subtitle-wording-and-visible-claims): remove sentence punctuation from display dialogue while preserving numeric/URL/identifier syntax and all spoken conditions. Keep punctuated narration/alignment captions for cadence and timing. This rule applies to burned-in subtitles and SRT text, not SRT timecodes. Do not change the locked recording or its timing merely to remove display punctuation.

Use Asia/Shanghai for `edition_date`. Retain `schema_version: 1`, `timezone: Asia/Shanghai` and `status: pending_review`.

### Supplied article or long narration

Use `mode: article`, a lowercase/digit/hyphen `slug` starting with a letter, `article.title`, `article.body` paragraphs, complete matching `narration` and genuine primary `sources`. `narration` must be the exact concatenation of body paragraphs, including punctuation. The recording generator inserts semantic paragraph breaks without changing the spoken words.

[The original long-article plan](../../../video/examples/long-article.json) demonstrates this shape. Its caching explanation is not today's news. Use sources appropriate to the actual supplied article; do not invent a primary URL just to satisfy the schema. Article length may exceed two minutes. The CLI currently paginates article text only; mixed-media daily scenes are a separate supported path.

### Supplied script with independent screen copy

Use `mode: explainer` when a supplied narration needs separately authored visual summaries, steps, options or image explanations. Retain `schema_version: 1`, `timezone: Asia/Shanghai`, `status: pending_review`, actual `edition_date`, a unique lowercase `slug`, and `script_origin`. Each `scenes[]` entry has a unique `id`, exact `narration`, `screen` and any applicable `claims`. Concatenated scene narrations must equal the complete top-level `narration` exactly. Keep `captions` and punctuation-free `caption_display`; retain real factual sources/evidence. See the [field contract](../../../video/templates/adaptive-preview-v1/README.md) and [adaptive template selection](templates.md#measured-adaptive-scenes). Its example is a fixture, never real content.

Use the same `init → validate → voice → align → build → check → review → authorized render` path and a single continuous voice master. Script confirmation remains required before recording. Explainer mode does not replace daily source/offer/value checks or the article mode's exact full-text display. It adds no collection, recording or publication authority.

## 2. Check installed prerequisites when needed

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py doctor
```

Reuse the installed local environments; `doctor` checks paths, not successful model loading or a complete render. Defaults:

| Resource | Current local location |
| --- | --- |
| CosyVoice 3 daily runtime and weights | `G:/checkpoints/yangmao-tts/` |
| Serena reference, ASR, and Qwen for article or explainer narration | `J:/PigeonYang/sites/ygww/video/voice-auditions/2026-11-04-local-tts/` |
| HyperFrames CLI | `J:/Users/yangda01/AppData/Local/npm-cache/_npx/702923228c2ce1e6/node_modules/hyperframes/bin/hyperframes.mjs` |
| Chrome | `C:/Program Files/Google/Chrome/Application/chrome.exe` |
| Preview/runtime state | `video/.runtime/` |

Daily overrides are `YANGMAO_COSYVOICE_RUNTIME`, `YANGMAO_COSYVOICE_PYTHON`, `YANGMAO_COSYVOICE_MODEL`, and `YANGMAO_COSYVOICE_REFERENCE`. The existing `YANGMAO_AUDIO_RUNTIME`, `YANGMAO_QWEN_PYTHON`, `YANGMAO_ASR_PYTHON`, `YANGMAO_QWEN_MODEL`, `YANGMAO_ASR_MODEL`, `YANGMAO_VISUAL_RUNTIME`, `YANGMAO_HYPERFRAMES_CLI`, and `HYPERFRAMES_BROWSER_PATH` overrides remain available. Reuse the installed runtime and keep other GPU jobs running. Daily synthesis uses CUDA and requires at least 6 GiB of free VRAM at model launch. If a check shows insufficient VRAM, prepare the independent work and recheck at the voice stage while leaving other jobs running.

Before creating large intermediates or rendering, check the actual source and episode volume, process temp and cache locations, and the output volume. Choose a writable local work location with space for capture and encoding. If the default temp or output volume is full, set the renderer's process-scoped TEMP and TMP and its explicit output path to a suitable volume. Keep the dated episode checkpoint in the repository and link the real project, review and delivery paths there. On recovery, use the recorded script, master, alignment and project revision. Reuse each artifact whose inputs still match.

## 3. Finalize script, then generate and lock audio

Follow the [local audio rule in the daily video Skill](../SKILL.md#keep-audio-out-of-the-conversation) on every edition. Run audio steps by local path and report text checks only.

Commands below contain placeholders to replace with the requested plan/date; they are not a request to run an example edition:

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py init --input <source-backed-plan.json>
$episode = 'video/episodes/YYYY-MM-DD'
# Article and explainer init create YYYY-MM-DD-<slug>.
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py validate $episode
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py voice $episode
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py align $episode
```

Resume the existing episode directory through its status and checkpoint.

At internal script sign-off, retain a read-only snapshot of the exact approved narration and matching display and platform copy, including the description. In the episode's existing approval receipt, record the edition, language and revision, sign-off reference, snapshot paths and SHA-256. Before synthesis, compare the planned narration and metadata with that snapshot. Use the same snapshot for captions, screen copy and delivery. If a writer update lands after sign-off, use the recoverable approved snapshot while the writer routes the updated copy for review as a new revision. If there is no recoverable approved copy, resolve the exact revision with the copy desk before using it. Keep an approved change limited to titles or descriptions as a separate distribution-copy revision; replace only the corresponding delivery files. Do not modify the locked narration or re-encode video over a change to posting copy. At handoff, check each destination's actual title count and link-free description against the [video copy rules](../../yangmao-copywriter/formats/bulletin/SKILL.md#video-titles-and-descriptions-by-platform).

For daily editions, `voice` uses local CosyVoice 3 with a fixed Serena reference and a calm, friendly Mandarin instruction. It sends three consecutive sentences per request, with a shorter final group when needed. Speed **1.05x** is set in synthesis. The joined master receives loudness processing and local cadence checks. CosyVoice 3 keeps the natural pauses at commas, list separators, and semicolons. The voice profile sets colon, sentence, and paragraph pauses to 0.45, 0.36, and 0.8 seconds.

For pronunciation, keep spoken Mandarin number words in `narration` (e.g. `四块九美元`) and **Arabic digits** in `caption_display` and all on-screen copy (e.g. `$4.90`). The voice command still normalizes any residual numeric amounts for synthesis, and `voice_pronunciations` in the episode JSON adds or overrides proper-name readings such as `{"Seedance":"[S][IY1][D][AE2][N][S]"}`. Verify that every spoken number in the final local transcript matches the Arabic digit displayed in `caption_display` and screen cards. Record the exact synthesis input in `assets/voice/master.json`.

Review the master transcript against the original sentences before pictures. Check each price, date, and model name where it occurs, and mark doubtful wording or unnatural joins with timecodes for local listening. The following `align` measures the final master. `timings.json` and `assets/voice/master-alignment.json` record ASR and estimated positions. Resolve suspicious prices, names, missing wording or abrupt joins at the marked time by local listening when available. Record any unresolved pronunciation and its timecode for the owner. ASR coverage and caption alignment are evidence of matching text and timing, while listening establishes how the take sounds. Keep all audio local.

Key audio files are `assets/voice/master.json` (current source, hash, profile and duration), `master-raw.wav`, the pre-cadence recording, and normally `master-cadenced.wav`. Repeated matching `voice`/`align` reuse artifacts; do not alter `voice-profile.json` merely to refresh a note, or process a completed master a second time.

### Import an existing recording

Prepare a UTF-8 transcript file whose content matches the episode narration. Choose its actual processing state:

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py voice $episode --audio <original.wav> --audio-text <matching-narration.txt> --audio-state raw
# Or import a finalized recording unchanged:
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py voice $episode --audio <finished.wav> --audio-text <matching-narration.txt> --audio-state processed
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py align $episode
```

`raw` receives the current speed/cadence processing; `processed` receives neither. Import raw from a separate source path/episode rather than using the destination `assets/voice/master-raw.wav` as its own input. Do not relabel processed 1.32x audio as raw to reach 1.1x: reuse the original recording, preserving pitch and speaker delivery.

## 4. Derive pictures from the final clock

Choose media according to [Templates and media](templates.md). Source images/videos may be collected earlier, but scene holds, captions, page changes and highlights must use final voice timing.

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py build $episode --input $shots # daily; omit --input for article/explainer
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py check $episode
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py preview $episode --port 4373
```

`build` prepares editable root/sub-composition HTML, copies local fonts/assets, derives page/scene starts, writes SRT and companion source copy. Text article pagination uses the actual font and available area, preserving all words. Media-only daily scenes use no extra prose; video start offsets and source length must match their holds. If a visual does not fit, change/split visuals on the same locked audio clock.

For adaptive scenes, inspect `adaptive-layout.json` alongside scene timing. A failed scene blocks build/check/render and reports actionable capacity or asset details. Follow [capacity handling](templates.md#measured-adaptive-scenes): split at real authored cues or explicitly remove optional art, preserve facts, rebuild, and inspect the actual scene. Do not reduce type below the declared floor or treat a silent fixture as voice alignment.

Current page-turn sound is enabled at real scene/page changes: 0.38s duration, gain 0.16, start offset 0.033333s and 0.08s fade-out, from [audio-profile.json](../../../video/templates/terminal/audio-profile.json). Keep it short and quiet. The final mixer does not change narration tempo again. Do not add music or original-video audio merely because a preview is silent.

Inspect page/scene start, middle and transition frames; compare subtitle meaning, punctuation-free dialogue, preserved decimal points/URL syntax, Arabic-digit display, media proportions/crops, legibility, caption clearance and the **actual composed** transparent top-right brand. Check SRT caption text against the same display rule. A filename/alt label or hidden body is not visible claim evidence. Use the installed HyperFrames skill for framework-specific changes and visual inspection.

For routine productions, reuse the accepted design/voice. Show a preview for a substantive new design/voice variation before its delivery render. Template-only previews can be silent demonstrations; their sample subtitle clocks are not narration alignment.

## 5. Render, verify the encoded result and deliver

Story media follows the [viewer and evidence plan](../../../docs/operations/2026-11-18-story-media-handoff.md#daily-writing-and-production-handoff). In the existing pre-recording packet, tie each key claim to an actual asset and source excerpt or a named fallback, then confirm the needed slot is registered in the native daily entry. A standalone template preview does not confirm daily integration. After the narration is locked, place the clips against its measured timing. Keep original clip audio muted under narration unless an approved source-audio excerpt and supported mixing path are available; no BGM by default.

Before an authorized render, inspect adaptive/card scenes under the [current correction rules](templates.md#measured-adaptive-scenes). Check initial and reverse-zero states, active/inactive factual legibility, title/body grouping, actual line breaks, figure proportions and the before/after character reflow. A dense capacity fixture is not a ready-to-use editorial scene. Keep checks within the affected workflow; this does not require producing video for a template-only request.

For a current OpenMotion daily episode, use the [daily entry point](#openmotion-packaging-clock) to export the exact project revision accepted in phone review. Record the actual output path and its relationship to the accepted project in the episode review. For the legacy CLI route, run the following commands when the current request authorizes rendering:

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py render $episode
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py status $episode
```

Expected output: daily `renders/yangmao-daily.mp4`; article/explainer `renders/<slug>.mp4`. The command runs native HyperFrames capture, mixes the single narration with quiet page turns, decodes the result and records streams/hash in `render-receipt.json`. It reuses a matching completed render.

Inspect the actual encoded MP4 as well as HTML: 1920×1080 / 30 fps, audible continuous narration, no missing/duplicated lines, real media movement, correct cuts/highlights/subtitles, clean titlebar branding, appropriate levels and complete decode. State whether listening was actually performed; do not present ASR or a contact sheet as human listening. Read back the opening, corrected shots and transitions, and the outro including its brand cue, using their reviewed timecodes and adjacent frames where necessary. A short preview must be one continuous time range, not disconnected snippets that make dialogue jump.

Follow the [story media acceptance](../../../docs/operations/2026-11-18-story-media-handoff.md#acceptance-and-scope): compare the lead story to the narration with sound, watch it muted for visual clarity at phone size, and check continuous action in each moving excerpt. Record what actually appears and its encoded time in `material-render-use.md`. Repair or report any missing, unreadable or mismatched key shot before marking its visual check complete.

Complete the standard edition's default cover set using [Cover style and four ratios](covers.md): 3:4, 4:3, 16:9 and 9:16, following the saved black/yellow collage reference. The Traditional Chinese YouTube edition has its own [16:9 thumbnail](covers.md#traditional-chinese-youtube-thumbnail). The cover brief uses settled episode content and can be prepared once the script is final; it never changes the locked narration. Each ratio needs its own composition, actual dimension/ratio checks and factual review. `produce.py render` does not perform this step: the fixed image designer chat generates and reviews the covers, and the video editor integrates the returned files. Reuse a matching checked set for revisions that do not change cover content.

Write the outcome/limitations in the episode's existing `REVIEW.md`. Deliver MP4, `captions.srt`, `episode.json`, `companion.md`, all four files under `covers/` and `covers/cover-receipt.json`, plus relevant review/evidence links. Keep `pending_review`; user distribution and actual content approval remain separate. A user request limited to templates, covers or a voice-only revision does not require regenerating unrelated outputs.

### Daily X version and delivery folder

For a complete handoff, link directly to the local delivery folder and each platform's finished video. Keep captions, covers and posting copy alongside the corresponding video. Create a ZIP only when the owner explicitly requests one.

After checking the standard daily MP4 and the current 1920×1080 cover, export a separate `yangmao-daily-x.mp4` (or clearly label it `X版`). Give the cover the first 21 frames at 30 fps, with silence throughout. At 0.700 seconds start the standard MP4 from its first frame and first audio sample. Shift any separate X captions by 700 milliseconds as well. This makes the X version 0.700 seconds longer than the standard edition. The platform can still select its own static thumbnail.

Use local FFmpeg on the checked export. For the standard 1920×1080, 30 fps BT.709 MP4, set `$master`, `$cover` and a new output path `$xVersion` before running:

```powershell
$frameCount = [int](ffprobe -v error -select_streams v:0 -show_entries stream=nb_frames -of default=nw=1:nk=1 $master)
$endSample = ($frameCount + 21) * 1600
$filters = "[1:v]trim=end_frame=21,setpts=PTS-STARTPTS,scale=iw:ih:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1[lead];[0:v]setpts=PTS-STARTPTS,setsar=1[body];[lead][body]concat=n=2:v=1:a=0[v];[0:a]aresample=48000,adelay=700:all=1,atrim=end_sample=$endSample[a]"
ffmpeg -n -i $master -loop 1 -framerate 30 -i $cover -filter_complex $filters -map '[v]' -map '[a]' -c:v libx264 -preset veryfast -crf 15 -pix_fmt yuv420p -r 30 -colorspace bt709 -color_trc bt709 -color_primaries bt709 -color_range tv -c:a aac -b:a 192k -movflags +faststart $xVersion
```

Decode the full X MP4. Check that frame 21 (counting from zero) matches the first frame of the standard video, the decoded cover audio is effectively silent, and the body audio aligns with the standard video after the 700 ms shift. Use `ffprobe` to confirm the extra 21 frames and the expected duration of both streams. Record the source, cover and output hashes and check results in the existing episode evidence. Place the standard MP4, X MP4, four cover PNGs, title and description in one local delivery folder. Link the X captions, project and review evidence from their existing locations. The X variant inherits the standard video's source rights and review restrictions. It grants no publication authority.

### Publisher import

For every complete daily edition and replacement delivery, put a UTF-8 `publish.json` (schema `version: 1`) at the root of the actual delivery folder. The manifest explicitly maps the approved assets and copy; do not rely on the Publisher guessing filenames or splitting a shared description. Keep the MP4s, matching SRTs, all five covers, and the platform copy files in the delivery. Set `name`, `video` (the Simplified Chinese standard MP4), `covers`, and `platforms`. Use relative paths with forward slashes and exact filenames, including for the X and Traditional Chinese video overrides. Keep the complete approved, link-free copy for each platform in its own fields and retain its source TXT files.

| `platforms` key | Video | Copy fields | Assigned covers |
| --- | --- | --- | --- |
| `bilibili` | Simplified Chinese standard | `title`, `desc`, `pinned_comment` | `4x3` for the feed and `bili-16x9` for the profile |
| `channels` | Simplified Chinese standard | `shortTitle`, `body` | `3x4` and `4x3` |
| `youtube` | Traditional Chinese YouTube MP4, via its `video` override | `title`, `desc` | `16x9` mapped to the Traditional Chinese thumbnail |
| `x` | X MP4, via its `video` override | `text` (the full approved Simplified Chinese bulletin companion post) | Embedded silent cover; no separate upload cover |

The export assembly reads `B站置顶评论-章节导读.txt` from the same delivery folder and writes its full text to `platforms.bilibili.pinned_comment` (UTF-8 BOM tolerated; outer whitespace trimmed, internal line breaks preserved). Publisher backends may use the same TXT as a read-only fallback for legacy deliveries whose `publish.json` lacks the field, but must not mutate the old manifest. This text is manual pinned-comment copy material only; it does not authorize or trigger automatic commenting or pinning.

Copy the approved X bulletin companion TXT into `platforms.x.text` in full, preserving paragraph and list breaks. This is the detailed, link-free post specified in the [bulletin copy rules](../../yangmao-copywriter/formats/bulletin/SKILL.md#video-titles-and-descriptions-by-platform). Do not substitute an English teaser, use a three-line summary, or truncate it to the ordinary short-post limit. If a delivery tool rejects or truncates the approved text, preserve the text and report the exact failure.

Run the read-only validator from the local Publisher checkout that matches the extension version:

```powershell
node 'J:/PigeonYang/yangmaofabu/tools/validate.mjs' $deliveryFolder --json
```

Check that `readyPlatforms` includes all four destinations for a complete daily edition, and read back the selected videos and cover assignments. In the existing episode receipt, record the manifest and validator result. If a destination is blocked or the validator cannot run, report the specific gap instead of marking the whole delivery ready. Give the owner the exact directory to select in the Publisher. Import validation does not authorize upload, prefill, scheduling, or publication.

### Traditional Chinese YouTube edition — mechanical clone of the zh-CN master

Owner directive of 7 December 2026 (supersedes every earlier Traditional Chinese workflow in this file and in memory): the zh-Hant edition is never built independently again. No separate Traditional Chinese voice recording, no separate layout, timeline, template fitting, cropping or packaging pass, and no manual patching. The earlier independent pipeline is permanently retired.

The zh-Hant edition is a **mechanical clone of the finished, gate-green zh-CN project**:

1. Build and gate-check the zh-CN project first. Never start the clone before the zh-CN project passes `openmotion_daily_gate.py check`.
2. Clone the entire zh-CN project tree (`copytree`) and convert glyphs only. Everything visual and temporal is shared byte-for-byte: layouts, templates, crops, camera moves, transitions, timing, audio. The shared audio is the zh-CN master narration — there is no zh-Hant narration. zh-Hant captions therefore align word-for-word with the zh-CN audio; glyphs differ, words do not.
3. Glyph conversion uses opencc **s2tw** (character-level only, no phrase substitution — s2twp is forbidden because it changes words such as 内存→記憶體 and breaks caption/audio agreement). After conversion, revert `臺` back to `台` in every layer: the frozen signed copy writes 平台/台灣/台北 with 台 throughout.
4. The same conversion pipeline runs identically on **every** display layer — HTML text nodes, embedded underline cue JSON, timeline.json, storyboard.json, captions.srt, daily.css content strings — so the gate's three-layer caption agreement check passes. Never convert one layer conditionally.
5. Broadcast quantity style for on-screen text and captions: small Chinese numerals before measure words are Arabic-normalized with the fixed deterministic table in the builder (一條→1 條, 兩個→2 個, 一輪→1 輪, …). Apply after glyph conversion.
6. `voice-zh-Hant/episode.json` is derived from the zh-CN episode, not regenerated: `locale` becomes `"zh-Hant"` and only `caption_display` is converted (display layer). `narration`, `captions`, `paragraphs` and `fixed_opening` stay byte-identical to the zh-CN episode because they are the textual basis of the shared audio.
7. The clone is re-approved with its own storyboard hash (delete the copied storyboard-approval.json and re-run storyboard → approve-storyboard → check), then previewed, audited and exported through the same gate stages as zh-CN.
8. Delivery structure (file names, 封面-YouTube.jpg, 標題.txt, 簡介.txt, the separate `交付-YouTube-繁體中文/` folder, no X opening-cover on the YouTube video) is unchanged. The Traditional Chinese thumbnail, title and description are written from the same frozen copy facts and converted with the same glyph rules.

Reference implementation: the `build_hant_clone()` path of the r3 episode builder (12-07), which passed the full gate as `openmotion-zh-Hant-review-r3` on 2026-12-07.

## Recovery and pickup

- `checkpoint.json` carries the actual stage, timestamp and blocked command/reason. Read it before restarting. Fix the named cause and rerun only the affected stage; do not regenerate matching voice after a visual edit.
- `master.json`, `timings.json`, build/check/render receipts and hashes distinguish complete, stale and interrupted outputs. A running process, old MP4 or partial render does not prove this revision completed.
- `.production.lock` identifies the active local writer. Inspect its PID/owner; never remove another run's lock or start competing writers. A new worktree does not isolate shared services/models.
- Preview ports must be free or already owned by this task. Reuse an existing preview when appropriate. Direct CLI calls use the same `XDG_STATE_HOME=video/.runtime` and configured Chrome path; this avoids the known C/J cross-volume state issue. Do not stop another task's service.
- Update the existing checkpoint/review with completed work, the next useful action and a concrete outside dependency if any. Scheduling remains paused; interrupted production is followed in this task, not by creating an automation.

This skill update does not authorize packaging, a full repository suite, deployment, publication or a new paid service. For a documentation-only skill change, validate links/commands and the skill itself; do not generate another episode as a test.


## Parameterised template fitting (added 2026-12-06)

The 12 curated miejiang shot templates are parameterised: an AI operator never
edits template HTML by hand. Fitting a template to episode content is a
three-step deterministic loop:

1. **Choose the shot type by content.** Read the roster in
   `video/templates/slots/index.json`: each entry names the template, its
   intent (what kind of fact it tells), accepted content types, animation
   length, whether it is voiced, and its fit window (acceptable shot duration
   range, since voiced templates have the narration rhythm baked in).
   Shot type follows the content — never force content into the wrong card.
2. **Fill `content.json`.** Every text slot, its sample text, its soft/hard
   capacity in CJK-weighted width units, and which composition file it lives
   in is in `video/templates/slots/<template>.json`. Write only the keys the
   catalog lists; duplicate keys inside a template are deliberate mirrors
   and fill together.
3. **Run the fitter and preview.**

       python J:/PigeonYang/yangmao-ops/tools/daily-video/template_fitter.py <template> content.json --out <shotdir> --project
       python J:/PigeonYang/yangmao-ops/tools/daily-video/span_preview.py <shotdir> 0 <anim_seconds> <renderdir> --no-audio

   `--project` emits a renderable one-shot project (index/css/assets copied,
   composition ids untouched). The fitter patches all three layers the
   runtime reads: composition DOM text, per-composition
   `data-composition-variables` defaults, and the root schema in index.html —
   missing any one leaves sample text on screen. It validates before writing:
   unknown keys, unfilled slots and over-capacity text are reported in
   milliseconds. Hard-cap overflow aborts with exit code 2; shrink the copy
   or pass `"text_policy": "truncate"`/`"warn"` in content.json. Capacity
   numbers are proportional estimates, not layout measurements — a headline
   measured at the hard cap may still render fine, so the span preview is the
   authoritative check. Verify the frames at mandated density before the shot
   enters the episode.

Media: `content.json` may carry a `"media"` map keyed
`<compfile>:<img-id>` (or any substring of the sample src) to swap an image;
copy the replacement file into the shot project's assets and reference it by
that path. The 12 current templates are text-only by design — their images
are miejiang decoration, and episode evidence imagery enters as plain cards
or through builder segments as before. Image-carrying templates with
parameterised media slots are a separate template family still to be
designed (see docs/operations/2026-12-06-image-slot-template-brief.md);
when they exist they must declare their media slots explicitly, with
required aspect ratio per slot so the fitter can validate dimensions.

Known limits: capacities are heuristic (calibrated against sample text with
soft/hard slack), not per-glyph layout measurements; banners and narrow
numeric fields are the two ends of the accuracy spectrum. Multi-instance
namespacing (`--namespace`) exists for embedding several instances of one
template in a single page, but the runtime has no verified id-scoping for
fragment internals in this hyperframes version — treat same-template
duplication inside one timeline as unproven and prefer separate shots.
