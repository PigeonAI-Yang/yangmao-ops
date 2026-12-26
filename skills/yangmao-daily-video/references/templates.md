# Templates and media

Episode/template paths below live under `J:/PigeonYang/yangmao-workspace`; video scripts live under `J:/PigeonYang/yangmao-ops/tools/daily-video/`.

## Media-first composition and image rotation

Owner directive, 2026-12-02, restated as a standing rule: the audience watches videos, they do not read slides. Verified video or image material about the actual subject is the default body picture. Brand templates exist for structured beats — price comparison, eligibility branch, deadline, claim steps — not as a general-purpose picture. When raw media alone feels too plain, enhance it with brand-styled media treatment (the approved hand-torn paper mat, evidence crops with highlight regions, text-image pairing); do not retreat to plain text cards.

**Rotate images inside a beat.** When several verified images relate to the same spoken beat — different outputs of a model, steps of an interface, regions of a long document — put them in consecutive shots keyed to narration cues so each image stays roughly 2.5–3 seconds. The frame treatment (paper mat, evidence width, subtitle zone) stays constant across the rotation so only the picture content changes; the viewer experiences a continuous look at the subject while the narration explains it. In the native `hf-shots.json` path, use consecutive shots in the same segment with successive unique cues. In an OpenMotion episode copy, use consecutive media scenes from the same approved media template so the frame, mat and subtitle zone do not jump between cuts. The existing evidence-crop rule is the same mechanism applied to one tall source: split it into multiple crops at narration cues rather than shrinking it to fit. Do not loop or freeze media to fill time, and do not invent `scroll`/`crop_timeline` fields — rotation across cue boundaries is the supported movement.

A single image may hold longer only when the viewer genuinely needs the time to read it (a dense chart, a price table). For those beats prefer progressive reveal through crops or evidence focus regions at the narration cues over one static full hold.

If the edition's material pool has no suitable media for a beat and plain rotation or single-image treatment cannot carry it, report the gap to the coordinator for collection follow-up. A need for richer media presentation is a design request for a new brand media treatment requiring the owner's design approval; it is never a reason to default back to text-only layouts.

## Select an existing template

| Content | Configuration | Current behavior |
| --- | --- | --- |
| Plain text/news explanation | `screen.body`, optional `emphasis` and `focus` | Free-form paragraphs and narration-driven highlights |
| Prices, offer conditions or comparable statistics | Daily segment `screen.card` | Structured information cards with aligned cue focus, local brand assets and optional approved Miejiang |
| Opening/closing, tool explanation, summary, steps or options | `screen.adaptive`: `hero`, `list`, `choices` | Actual-font wrapping, reserved imagery, both Miejiang sets, explicit capacity report |
| Long supplied article | `mode: article`, `article.body` | Actual-font pagination on natural boundaries; fixed terminal window |
| Landscape/square/portrait image | Segment `visual`, `type: image`, `layout: media-only`, `fit: contain` | Complete image, centered and proportional |
| Video | Segment `visual`, `type: video`, optional `media_start` | Native muted clip on the scene clock; source must cover the hold |
| Very tall screenshot/document | Same contain option | Fits fully, but small text may be unreadable; automatic slicing/scrolling is absent |

Do not choose a layout based on a fixed number of bullets/cards. The user rejected fixed-count item layouts, tall branding, side summaries and extra text over media.

The information-card direction approved on 2026-11-17 is a distinct scene treatment for independently authored facts. Prices retain separate charge types, currency and billing units; eligibility cards show the actual opening date, qualifying limit and beneficiary scope; comparison cards label their denominator/window and keep non-comparable figures in a separate group. Reuse the cream paper, black hand-drawn outlines, yellow highlights and compact titlebar brand. Choose treatment by information, not a fixed quota of cards. [Brand assets and Miejiang](visual-assets.md) governs collection handoff, approved reactions, placement and text fallback. Media-only and article limitations below remain in force.

## Visual contract

### Adaptive layout requirement (human direction, 2026-11-17)

New general-purpose templates must reuse one design language: font roles, black/yellow/paper colors, stroke weight, spacing scale, titlebar brand and restrained motion. Align related labels, values, graphics and text blocks to a shared grid. Set image-to-text proportions for the content's hierarchy; do not fill an arbitrary gap with a mascot or enlarge a logo until it dominates.

Content adaptation means measuring the actual loaded font and visible image bounds, then selecting a supported layout and readable type scale. Scaling the entire 1920×1080 canvas for a browser window is only preview scaling. Test short and long copy, long mixed-language names, varying item counts, missing artwork and both approved character sets. Preserve complete factual text and natural image aspect ratios. Reclaim space when optional art is omitted; do not automatically use the same square slot for adult full-body art.

Use the implemented template's declared font floors and capacity limits. When content does not fit, adjust supported layout/spacing, remove optional decoration, or report a need to split/rewrite the screen plan. Never hide overflow, ellipsize required facts, reduce type indefinitely, invent timing or stretch the locked narration to conceal a layout failure. A scene split must preserve the authored facts and map to the existing spoken cues. Keep invalid layout evidence actionable for the producer before any encoded video is made. Future designs under review do not become supported production fields until their integration is verified.

The user approved the current image paper mat and video player treatment on 2026-11-17. Reuse it for new episodes unless the user requests a change. This is template appearance approval, not approval of episode content or publication.

Use the shared renderer [terminal.py](../../../J:/PigeonYang/yangmao-ops/tools/daily-video/terminal.py), [bulletin.css](../../../video/templates/bulletin.css) and [layout.json](../../../video/templates/terminal/layout.json). Text layout source is [terminal/content.json](../../../video/templates/terminal/content.json); media preview source is [terminal-media/content.json](../../../video/templates/terminal-media/content.json).

- Brand: right offset 28px, top 11px, 56px high. The 82px symbol slot uses the [approved VI sheep mark](../../../brand/identity-v1/logos/symbol.svg) alongside the live title 羊毛团日报. `terminal.prepare_assets` copies it as `assets/brand-sheep-v1.svg`; reuse the shared `bulletin.css` rather than copying an old header raster.
- Pure text: 640px available body height; current body 40px, 64px line height. Pagination uses the installed font's metrics, not a character-count estimate. Body, layout settings and actual screenshots must agree after a typography change.
- Media-only: centered adaptive frames within the 790px media area, capped at 1696×776px. Images use a vintage cream-paper mat with irregular torn edges, subtle fibers and a light shadow, with 24px padding on all sides. Keep the image intact; do not clip it to the torn outline or add controls, timestamps or progress. Videos retain the hand-drawn player, including its 70px paper-colored control bar and 6px padding. Video glyphs, yellow progress and elapsed/total scene time follow the registered GSAP scene timeline, including reverse seeking and scene resets; they are decorative graphics. Below 520px, optional video glyphs disappear; below 280px, the time is hidden too. The source display ratio determines the viewport and remaining space stays outside the frame. Do not add media playback calls or browser-native controls. No story heading, category, prose or reading highlights. `screen` can retain metadata, but it is not displayed. `split`/`focus` remain legacy compatibility modes.
- Subtitles stay in their own bottom-centered black box with white lettering; media must not cover that zone. Do not add a full-width banner, permanent URL, source/sample badge or torn corner.

## Add an information card to a daily segment

Use `screen.card` on `intro`, a `stories[]` item or `advert`. The executable examples are [content.json](../../../video/templates/info-cards/content.json); the full field contract is [the production template README](../../../video/templates/info-cards/README.md). Those examples are marked historical fixtures, not source-backed current episode plans. Copy the structure, then supply the current facts, source/card IDs and independently authored screen text. Keep the usual `screen.title`, narration, source, claims, offer/news metadata and subtitles; do not replace the episode with a template fixture.

| `card.type` | Main fields | Current layout boundary |
| --- | --- | --- |
| `pricing` | `model`, two separate `rates` (`input`, `output`), `deadline` | Rates carry label, decimal-string amount, currency, unit and beat; no invented sum. This first layout is for input/output rates, not arbitrary subscription tables. |
| `conditions` | `date`, `quota`, `coverage` | Explicit qualification and beneficiary limits; calendar day 1–31, 0–2 optional collaborators. No mascot on this dense card. |
| `comparison` | `basis`, `group_label`, `axis_max`, `rows`, `supplement` | 2–3 rows share population, measure, window and unit on one zero-based scale. The supplement is a separate unscaled block with its own window. |

Common fields are `brands` (label plus optional `icon` holding a stable ID from `brand/providers/manifest.json`), optional short `terms`, ordered `beats: [{id, cue}]`, optional `brand_beat` and optional `mascot: {file, beat}`. Use the approved sticker filename, not an arbitrary local path. See [visual asset rules](visual-assets.md) for the registry and reaction selection. The `terms` line remains visible independently of focus; use it for relevant short conditions rather than filling narration with disclaimers.

Each visible card block references a declared beat. Write each cue as an exact, unique phrase in that segment's narration, in spoken order. Do not author seconds, durations or timestamps in card data. After authorized recording and alignment, the ordinary build resolves cues using the segment's exact character range on the final master and writes `card_beats` into `scene-timing.json`. Missing, repeated, out-of-order and cross-segment cues fail. Template demo seconds cannot become production timing.

Card text is the visible claim surface. A hidden `screen.body` does not satisfy a displayed-claim check. Do not combine a card with segment `visual`: media-only still displays only source media and independent subtitles. Article mode retains full-text prose and does not accept `article.card`. Existing single-master, review and voice-lock rules remain unchanged.

Generate the silent layout fixture, without making an episode:

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py template --variant cards
```

Open [review.html](../../../video/previews/info-cards/review.html) to inspect the actual generated scenes with beat buttons and a forward/reverse time slider. [index.html](../../../video/templates/info-cards/index.html) is the corresponding HyperFrames root. The fixture uses explicitly synthetic timing and no audio; real production rejects fixture input and that clock. It provides layout inspection, not measured speech synchronization. Prices, dates and conditions in these examples are historical.

Before using a new card's copy, inspect text at the output size: prices and units fit, limits are legible, logos identify the right entity, Miejiang avoids facts and subtitles, and comparison figures share the stated basis. Structural validation does not verify sources or guarantee unusually long content will fit. If a story exceeds a layout's supported shape, use the existing prose/media treatment or request the needed adaptation; do not silently truncate facts.

## Registered daily image layouts

Select the layout in the daily `hf-shots.json` according to what the viewer needs to read. These built-in styles share the approved paper frame, title treatment and narration-driven marker. The existing `image` shot remains available for ordinary standalone images.

| `template` | Use it for | Shot inputs in addition to `id`, `segment` and `cue` |
| --- | --- | --- |
| `illustration` | A brand image or supporting illustration alongside independently readable copy. | `title`, optional `category`, `label`, `headline`, `description`, and the image fields below. The available emphasis target is `headline`. |
| `miejiang-paper` | Use when no suitable verified visual exists and Miejiang is needed in a daily body shot. The left card carries the facts. The right side crops the full-body source above the legs to make her face and gestures readable. Check both hands at 390 px when choosing a pose. [OpenMotion reuse instructions](../../../video/templates/openmotion-projects/miejiang-paper/TEMPLATE.md). | `title`, optional `category`, `label`, `headline`, `description`, and `sticker` (an approved [conservative full-body PNG filename](../../../brand/miejiang/approved/conservative-stickers-v1/README.md)). Optional `beats` target `headline` as in `illustration`. The compiler supplies the paper and copies the sticker. |
| `evidence-image` | A ranking, plot, table or screenshot whose details substantiate the spoken point. Use the full content width. | `title`, optional `category`, `source` (include metric and version/date when relevant), image fields, `crop`, `preserve`, `findings`, optional `focus_regions`. |
| `api-pricing` | The standard API input and output rates with a common editorial treatment. Use the separate pricing card for promotions and conditions. | `title`, optional `category`, ordered `rates` with `kind: "input"` then `"output"`, each with `label`, string `amount`, `currency` and `unit`; optional `note`. |

Image fields are `file` relative to the revision, `alt`, `usage` and `license_evidence`. Use the full source file as the asset. The crop specifies a viewport, not a replacement image. Use `crop: [x, y, width, height]` in pixels on the original. Give every visible arrow, key model/row label and required context (such as units or axes) a `preserve` entry with `kind: "arrow" | "label" | "context"`, a short `label` and its `rect: [x, y, width, height]`. Keep these regions clear of the crop edges. The builder rejects a crop that cuts a declared region or pushes the image into the subtitle area. Review the source against the crop to catch undeclared arrows and labels; the builder cannot identify their pixels automatically. If the important area is too tall, use multiple crops and split at narration cues instead of shrinking the chart into a side column.

For evidence, write one or two `findings: [{id, label, value, detail?}]` above the image from the source. Optional `focus_regions` maps a finding ID (or `<id>-detail`) to one to three original-image rectangles. Use optional `beats: [{target, cue}]` in narration order: the cue must be uniquely found in the segment and fall inside the shot. Price targets are `input`, `output` and `note` if present. Keep factual labels readable at all times. In the rendered review, inspect the full arrow from tail to tip, key labels, mobile readability and subtitle clearance.

## Registered daily text and price layouts

In `hf-shots.json`, `text` retains prose; `list` and `choices` retain measured items and optional lead or sticker; `pricing` retains the approved promotional card fields. These use the same masthead, title treatment, paper, card borders, short entrance and yellow marker as the other daily body layouts. The two-item list keeps the approved 48px titles and 40px body; show Miejiang when the text leaves room, otherwise omit her.

- For `text`, optional `beats: [{target, cue}]` use a literal `target` that appears exactly once on one line of the visible prose. For `list` or `choices`, use the item ID as `target`. The marker normally emphasizes the item title; add optional `text` to emphasize an exact phrase or number that appears on one measured line of that item's title or body. Use at most one beat per item. Each `cue` must match the narration uniquely within the segment and fall inside that shot.
- For `pricing`, retain the existing `card.beats` and assign separate spoken cues to the input and output cards. Both `pricing` and `api-pricing` tint the whole active rate card pale yellow; the previous card returns to cream before the next tint begins. Keep the currency, amount, billing unit and terms visible throughout. Dates, notes and individual phrases in other layouts retain the short yellow marker.
- For new daily body shots that need Miejiang and lack a suitable verified visual, use `miejiang-paper`. Keep denser conditions in readable cards. A mascot already authored in a promotional price card appears at its cue in reserved space. The opener, transitions and covers follow their own templates. Shorten phrasing or split a shot at a narration cue if copy exceeds its measured area, preserving essential facts.

## Registered daily ranking layout

Use `template: "ranking"` in `hf-shots.json` when three source rows communicate the result. Besides `id`, `segment` and `cue`, supply `title`, optional `category`, `source`, `metric` (including relevant version), `snapshot` (the source edition or verified capture date), and exactly three `rows: [{id, rank, model, score, tier?}]`. Use a unique lowercase row ID even when two ranks tie. Preserve the original rank and order, including ties or gaps; use a decimal string for `score` so trailing zeroes are retained. Match the metric and unit through optional `score_label`, which defaults to “综合分”. Label the title “Top 3” only if those are the actual first three entries.

All rows remain readable. Optional `beats: [{target, cue}]` use a row ID and a unique phrase inside the shot. The pale yellow fill highlights one spoken row at a time. Keep the underlying evidence and timestamp in the review packet. Use the full-width `evidence-image` when the source chart or its annotations need to be seen, and split longer lists at spoken cues.

## Measured adaptive scenes

Approved daily opening (2026-11-18, 1920x1080): for the plain hero summary with the standard adult presenter, use the [approved 10-second frame](../../../video/episodes/2026-11-17/remake-v2/revisions/story-media-r7/acceptance/opening-summary/opening-at-10s-larger.png) as the visual reference. The reference has four lines of 64px summary copy and uses 1.5 times the base adult character scale. Keep the existing measured fit for other text lengths and preserve clear space between the text, portrait and subtitles. This choice applies to the opening, not other scene types.

Use the integrated [template contract and full field reference](../../../video/templates/adaptive-preview-v1/README.md). Open the [silent gallery](../../../video/previews/adaptive/review.html) for twelve examples, or regenerate with `python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py template --variant adaptive`. Gallery fixtures and clocks are illustrative, rejected by real production, and must not be relabeled as a real edition.

Choose a structure from the actual information:

| Need | Structure | Supported composition |
| --- | --- | --- |
| Opening, closing, tool or image explanation | `hero` | Lead, optional items, optional still image, optional character |
| Summary, points or steps | `list` | Measured one/two columns; `numbered: true` for steps |
| Parallel options | `choices` | Two/three columns with aligned title tops; each body follows its own title |

Keep `screen.title` and optional short `screen.category`. Put independently authored copy in `adaptive.lead` and/or `items: [{id, title, body?, beat?}]`. Optional `lead_beat` and character `beat` refer to declared `beats: [{id, cue}]`; cues must uniquely match this scene's real narration and follow its order. Empty beats produce a static scene. Production obtains timing from the final aligned master; no authored prototype seconds. Maximum schema item count is twelve, not a promise that twelve items fit. Lists accept `columns: "auto" | 1 | 2`. Prices/eligibility/statistics retain the specialized `screen.card` structures. Do not combine `adaptive`, `card` and segment `visual`.

Use `brands: [{label, icon?}]` with stable registry IDs (maximum two). Select an approved character with `{set: "standard" | "chibi", file: "04-thinking.png", beat?, on_overflow: "error" | "omit"}`. Full-body and chibi have different reserved geometry and set-prefixed asset paths; filenames alone are ambiguous. Default overflow behavior preserves the request and fails. Explicit `omit` allows retry without the character and records that choice. Character omission must never silently remove facts. Follow [visual assets](visual-assets.md) for the eight reactions and brand provenance.

Hero's optional `media` uses `{file: "assets/evidence/example.png", alt: "Actual image description", type: "image", on_missing: "error" | "text"}`. Supported still formats are PNG/JPEG/WebP/SVG. The whole image is contained in a paper frame with proportional geometry; photo rotation is considered. Missing assets fail by default; explicit `text` releases the image area and records the fallback. Moving footage stays in media-only. No fetching, generated replacement, scrolling or automatic cropping occurs.

The builder measures the bundled font at actual weights and records exact line strings, rectangles, chosen font level, source dimensions/alpha bounds, hashes, provenance, omissions and attempts in `adaptive-layout.json`. Body sizes are finite and never below 36px on the native 1920×1080 canvas; headings also have fixed floors. Short and dense content must preserve the same visual hierarchy, with related text and imagery aligned. Preview viewport scaling is not production adaptation.

For the registered daily `hf-shots.json` two-item `list`, use the approved text-first layout. Keep item titles at 48px and body copy at 40px; size the equal-width cards from the measured content before considering Miejiang. The right side needs at least 624px, including a 64px gap. Use the approved presenting pose by default or the existing `sticker` choice if it fits. Omit the mascot if the right side is too narrow. If the copy itself cannot fit at these sizes, split at the narration cues.

Apply the V01–V10 visual correction rules to every adaptive scene:

- Give each item one emphasis owner: a short yellow underline on its title. Do not add panel-edge rails, body rails or full-container marks. Keep number badges secondary and separated from the text.
- Size card type for its measured column: narrow cards use 42px titles/36px body with at least 32px insets; wider cards use 44–48px titles/38–40px body. These are native 1920×1080 sizes. Keep 16px between each title and its own body. Never inherit another card's title height. Horizontal choice titles exceeding two lines require a wider/stacked layout or a capacity error.
- Keep hero lead text subordinate to the heading, at most 44px. Place short copy near its heading; do not enlarge it to fill empty space. Treat Miejiang as a visible presenter alongside the source image. The human correction of 2026-11-18 supersedes the small-secondary-character rule: use a large waist-up adult portrait, keeping face/gesture readable, and group image and character on a shared paper treatment. Sparse opening/closing copy forms a compact group with the presenter; step reactions align with the final step. Inspect actual optical proportions, not just bounding-box fit.
- Preserve complete words, numeric/model tokens and authored paragraphs. Rebalance short automatic line tails; do not leave a generated one-character final line such as the last character of 判断. Preserve explicitly authored one-character paragraphs. `source_lines` retains reconstruction evidence; visible lines remove only stranded automatic-break whitespace, without deleting words or numbers.
- Align category and divider to the first heading line's actual glyph center. Matching their top coordinates is insufficient.
- Before a delayed character appears, use the available width in a separately measured character-free layout. At the true narration cue switch to the measured character-present layout; the still image remains one shared node. Inspect both states and the reflow. Dense capacity fixtures may change font size at this cue and are not recommended editorial examples.
- Keep every price, unit, deadline, condition and comparison figure fully opaque in all specialized-card cue states. Change only the emphasis. Initial focus/reveal must match after reverse seeking to zero; check the fresh page as well as later cue states.

The report's `lead_font`, `composition`, `heading_alignment`, optical bounds and `pre_character` fields explain selected geometry. Geometric fitting does not replace checking the actual composed scene at viewing size. The [correction receipt](../../../video/templates/adaptive-preview-v1/VISUAL-REVISION.md) records the rejected rules and the implemented replacements.

An over-capacity scene fails before composition generation; normal check/render reject missing or failed layout reports. Read the reported scene, required/available space and suggested groups. Reduce optional decoration or split the screen plan at authored narration/item cues, retaining facts and the locked voice. Rebuild and inspect again. Never hide overflow, add ellipses to essential facts, arbitrarily shrink the canvas/font, or reuse a stale passed report. Fitting a 300-character test case proves geometric capacity only; actual scene duration must allow viewers to read the selected copy.

For ordinary supplied narration with independent screen copy, use `mode: explainer` and the [production instructions](production.md#supplied-script-with-independent-screen-copy). Daily source/value review and article exact-text behavior remain separate. Review actual HTML at important cue states and in reverse, checking image/text proportions, alignment, intentional character framing, clear prices/units, subtitle clearance and actual loaded assets. HTML tests do not approve content or establish encoded-video/audio quality.

## Add image/video media to a daily segment

Add `visual` beside `screen` on `intro`, one `stories[]` entry or `advert`:

```json
{
  "screen": {"title": "Metadata for this segment"},
  "visual": {
    "type": "image",
    "file": "assets/evidence/official.png",
    "caption": "Accessible description of the actual image",
    "layout": "media-only",
    "fit": "contain"
  }
}
```

For a video, change `type` to `video`, use a local `.mp4`/`.webm`/`.mov`, and optionally add `media_start` in seconds. Images support `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.svg`. If omitted, type is inferred from the suffix. `caption` is alt/ARIA metadata, not a visible label. The snippet is a segment fragment, not a complete edition.

Copy source media into the episode's own `assets/evidence/` before building; render never fetches remote media. Record source URL/origin, rights/permission, verification time, purpose and any crop/trim. A real product screenshot must come from that product, not an invented UI. Illustrations must be described as illustrations, not evidence or product recordings.

### Landscape, square and portrait sizing

Default `contain` preserves the full source. The normal build and template preview automatically measure local raster/video dimensions with the existing ffprobe runtime; SVG uses its explicit dimensions or viewBox. Video sample aspect ratio and rotation are included in the display ratio. The image paper mat or video player shrinks to fit that ratio inside the safe area, keeping any spare space outside the frame. No new JSON width/height configuration is required. This is proportional fitting, not a native-pixel-size cap: small assets may be enlarged and should be reviewed for sharpness. Never stretch a portrait to 16:9. Do not automatically add blurred duplicate backgrounds, collages or extra prose. Use `cover` only when cropping is explicitly appropriate for that material; never crop away a price, eligibility condition or essential document text.

For long screenshots, judge the actual text at delivery size. The current renderer does not auto-slice, pan or scroll. If a complete screenshot is unreadable, identify the issue and, within an authorized adaptation, prepare readable excerpts or implement movement at natural points on the same final audio clock. Do not claim a `scroll`/`crop_timeline` field already exists. Do not distort the fixed voice to make a screenshot fit.

### Video timing and sound

The renderer emits a native `<video>` with `id`, `class=clip`, scene-relative `data-start=0`, measured scene duration, `data-media-start`, `muted` and `playsinline`. Let HyperFrames control playback/seek. Do not call media `play()`/`pause()`/seek manually or add another timed wrapper.

The source must cover `media_start + scene duration`; build checks this with ffprobe. Choose a longer source or split/change visuals along the existing master clock when it is too short. Automatic looping, automatic last-frame extension and original-video audio mixing are not implemented. Native muted footage sits beneath the locked narration and page-turn effects.

### Subtitle wording and visible claims

User-approved subtitle rule (2026-11-17): displayed dialogue and SRT caption text contain no sentence punctuation, including Chinese/ASCII commas and full stops, enumeration marks, question/exclamation marks, colons, semicolons, quotes, brackets, ellipses and decorative dashes. Remove punctuation, not the words inside quotes or brackets; trim whitespace and use a space where removal would join separate words. Preserve semantic syntax within prices/units, percentages, URLs and exact model/version identifiers: `9.99美元/月`, `60%`, `ymtuan.live` and `Qwen4-Max` must not be corrupted by a blanket punctuation deletion. SRT timecodes and cue numbers remain valid SRT syntax.

Keep the original punctuated `narration` and alignment `captions` so speech pauses, caption segmentation and timing stay intact. Always author `caption_display` with the cleaned display wording; do not fall back to the punctuated narration. Preserve one display line per aligned caption and its existing time interval. For example, spoken `今天优惠来了，` displays as `今天优惠来了`; spoken `每月九点九九美元。` may display as `9.99美元/月`.

Media-only scenes do not display `screen.body` or headings. A hidden body, filename, alt text or metadata does not satisfy visible price/region/eligibility/advert-URL checks. Put the relevant wording in the real displayed subtitles with `caption_display`, preserving the narration's meaning. Use Arabic digits where appropriate, such as spoken “九美元” and displayed “9美元”.

`caption_display` has one nonempty line per authored caption, at most 32 characters per line. Use [caption_texts](../../../J:/PigeonYang/yangmao-ops/tools/daily-video/common.py) to inspect segmentation; decimals and domains must stay intact. Validate the complete plan and review actual subtitles. Do not fabricate a condition merely to pass a field check.

## Text and article content

For daily prose segments, author `narration`, subtitles/`caption_display`, and `screen.body` separately under the editorial contract. `screen.body` contains the condensed visual reading plan; it is not a transcript fallback. Subtitles still follow speech. If a highlight's visible text differs from speech, map its exact visible `text` to a real spoken `cue`; never invent timestamps while reviewing text. For structured information cards use `screen.card` above instead of a prose price-table approximation. Media-only scenes still hide headings/body and may not acquire overlays from this authoring rule.

`screen.body` accepts paragraphs as a list or blank-line-separated text; there is no fixed item count. `emphasis` lists exact words to bold. A `focus` entry uses exact visible `text` plus a spoken `cue` when the display differs from TTS wording; build derives timing from final alignment. `start`/`end` are scene-relative only when intentionally authored for an authorized preview.

For article mode, concatenate `article.body` exactly into `narration`. The paginator splits at natural paragraph/sentence boundaries and maps page starts to the first spoken character. It neither rewrites nor removes text. The window stays fixed; content alone transitions. Media fields are not currently consumed by article pagination. Do not describe daily media support as an automatic mixed-media article editor.

## Generate and inspect a layout-only preview

```powershell
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py template
python J:/PigeonYang/yangmao-ops/tools/daily-video/produce.py template --variant media
$hf = 'J:/Users/yangda01/AppData/Local/npm-cache/_npx/702923228c2ce1e6/node_modules/hyperframes/bin/hyperframes.mjs'
$env:DO_NOT_TRACK = '1'
$env:XDG_STATE_HOME = 'J:/PigeonYang/yangmao-workspace/video/.runtime'
$env:HYPERFRAMES_BROWSER_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node $hf preview video/templates/terminal-media --background --port 4372
```

Media preview URL: `http://localhost:4372/#project/terminal-media`. Text preview uses the same CLI with `video/templates/terminal` and a free port (previously 4367). Reuse a running project preview when available; do not start competing instances. These localhost links require the preview server to be running.

The bundled media preview is 40 seconds: an existing landscape illustration (0–12s), portrait cover demo (12–20s), square sheep logo (20–28s), and locally made slow-zoom MP4 (28–40s). Assets are copied unchanged and documented in the local media manifest. It is silent and its captions are layout examples, not a new narrated edition. Inspect images/videos at multiple times, subtitle boundaries and the actual top-right brand against the titlebar. A PNG being RGBA does not alone prove its visible background is clean; check the composed UI.

For changes to a narrated episode, use [Production workflow](production.md) and preserve the locked voice. For new assets/rendering with HyperFrames, use its applicable installed skill and existing local runtime. No new image/video generation, model installation or external service is implied by selecting this template.
