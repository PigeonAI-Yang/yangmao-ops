# Episode covers: MrBeast-style composition, four aspect ratios

> **Owner direction (2026-12-16, updated 2026-12-26, supersedes all earlier directions in this file):** Daily-report covers follow the MrBeast cover paradigm defined in the canonical skill `C:/Users/yangda01/.agents/skills/pigeonyang-cover-style-mrbeast/SKILL.md` (source repo `J:/PigeonYang/cover-style-distiller/product/child-skills/pigeonyang-cover-style-mrbeast/`). That skill is the style authority for layout, stakes, numbers, composition families, and audit gates. Everything below about collage texture, oversized bold Chinese headlines, torn paper and black/yellow dominance is the HISTORICAL 2026-12-11..15 direction: keep it only as a record, do not compose new covers with it. The pieces that remain in force from this file: the four-ratio deliverable table, the YouTube thumbnail true-JPEG <=2MB rule, the no-publisher-logo/no-羊毛团-text red line, Miejiang integration through the brand asset state machine (conservative adult version by default), and the review/delivery checklist discipline. MrBeast-paradigm specifics for daily covers: the frame carries no headline copy — the ONLY text is the small yellow date badge in the top right corner (digits like `12.16`) plus optional giant physical stake numerals (e.g. `100%`, `×2`, `$0`); scenes and props must be 100% commercial photorealistic; Miejiang preserves her approved reference's polished semi-painted illustration look (never turn her into a real human, and NEVER prompt `flat 2D cel` / `bold clean outlines` / `sticker` that flatten her into Japanese TV cel-shading and bleed anime style into the scene); NEVER write blanket `no logos / no brand marks` — every episode must anchor on the 1–2 hottest, most recognizable household brands from the news, passing their official reference logo PNGs as image input (never invent obscure abstract metaphors); composition families must rotate across episodes and the same family may never be used twice in a row.

> **Owner direction (2026-12-11, historical):** Use the released December 1–3 daily covers as references for oversized bold type, torn-paper layers, and sticker contours. Choose one episode-specific hook before composing. Give its recognizable product or decisive action the close-up, most space, and highest contrast. If Claude is the hook, make Claude immediately recognizable and prominent; if the hook is a credit offer, show the actual provider and what the credit unlocks. Keep Miejiang small and supporting (a character in the story, not the visual hero). Which Miejiang version to use and which reference image to pass is decided by the designer-skill state machine, not by this document. Omit the publisher logo and name.

Use this reference for 羊毛团封面设计 and for the cover stage of an episode delivery. The user chose the black/yellow collage palette on 2026-11-16 and updated the visual hierarchy on 2026-12-03 so the episode's familiar topic elements lead the frame while preserving the brand's black/yellow identity and conservative Miejiang accent.

## Canonical reference and scope

- Palette & collage texture source: [approved-miejiang-reference.png](../../../video/templates/cover/assets/approved-miejiang-reference.png) (for black/yellow/warm-paper collage craft and sheep-head VI mark; **do NOT copy its half-screen mascot dominance** — per 2026-12-03 owner direction, the episode's familiar topic elements are the primary visual hero).
- Character identity, version choice (adult by default, Q-version only when explicitly specified) and the exact reference image to pass follow the designer skill brand asset state machine `J:/OrcaData/BotHome/bots/bot-3/skills/zh-editorial-image/references/brand-asset-state-machine.md`, whose authority is [the Miejiang master document](../../../brand/miejiang/README.md). The cover reference supplies only the composition, palette and typography; it does not fix the mascot version.
- Machine-readable choices and output sizes: [style.json](../../../video/templates/cover/style.json).
- This is the **cover** style. It does not add torn paper, giant headlines, footer advertising or extra prose to the clean terminal content template. The terminal's compact transparent titlebar brand and media-only rules remain unchanged.

The reference fixes visual treatment and character integration. Its old date, “黑五先看续费”, prices, Firefly offer and news label are episode-specific examples, not reusable facts or permanent copy. Replace them from the current authorized brief. The reference is a 1672×941 visual raster, not an exact 1920×1080 final export or a completed four-ratio set. Production covers must omit draft labels, blank condition fields and unverified claims.

## Topic-hero hierarchy & Miejiang supporting accent

Pass the Miejiang reference image selected by the brand asset state machine as the character identity input, and generate the scene, character and type together. Use yellow as an accent, without a full black-and-yellow dotted background or decorative rays. Preserve her canonical head identity in every output: ivory curls, amber golden eyes, dark horns that extend outward from the sides of the head then curve downward with fine gold base bands, yellow star hair clip. Her head must match the approved identity reference exactly; clothing may change with the scene.

Connect the anime character to the paper collage through a white cutout edge, charcoal contour, subtle paper texture and a short hard offset shadow. Place foreground coupons or product layers over her lower waist while keeping her face, horns and neckline readable. Expressions, gestures and props may follow the story; a coupon or magnifier is optional. Keep the character clear of headlines, date, verified prices, offer duration, eligibility. Allow comfortable head and horn clearance in each final artboard; do not repeat the reference's near-edge head placement as a fixed rule. Recompose the same character relationship for portrait formats instead of cropping the wide cover.

## Keep versus vary

| Keep across episodes | Vary with this episode |
| --- | --- |
| Charcoal black, bright yellow and warm paper palette; small orange-red strokes | One factual headline/hook and a short secondary label |
| Oversized heavy, slightly slanted Chinese headline; clear two-level hierarchy | Hero object, verified product imagery, offer or news symbol |
| Torn-paper strips, coupon/sticker collage, visible grain and hard layered shadows | Miejiang expression, gesture, clothing and story-appropriate prop while preserving her canonical head identity |
| Small Miejiang with white cutout edge, charcoal contour and warm facial accents | Verified price/discount/expiry if genuinely relevant |
| Halftone dots, subtle grids and a few hand-marked accent strokes | A short benefit line and optional edition/date |
| Optional edition date | Placement, line breaks, visual scale and collage arrangement for each ratio |

Use the image as the authority for visual texture and character. [style.json](../../../video/templates/cover/style.json) stores a working palette, not a new demand for exact pixel colors or percentage coverage. Keep the main message dominant at thumbnail size; reduce minor decoration/copy before shrinking the headline. The “AI优惠 / 重大新闻” capsule can change to an accurate category for an explanatory article.

## Four separate deliverables

The standard edition defaults to these four outputs. The ratios are required; pixel sizes are the working export defaults. The YouTube edition uses the separate thumbnail below.

| Ratio | Export pixels | File | Recomposition |
| --- | --- | --- | --- |
| 3:4 | 1536×2048 | `covers/cover-3x4.png` | Brand at top, headline in upper half, hero/coupon collage below, short footer |
| 4:3 | 2048×1536 | `covers/cover-4x3.png` | Compact landscape; headline and hero side by side, reduced secondary copy |
| 16:9 | 1920×1080 | `covers/cover-16x9.png` | Closest to reference: headline left, main collage right, brand upper-left |
| 9:16 | 1080×1920 | `covers/cover-9x16.png` | Compact brand, stacked headline, hero below, brief footer with bottom clearance |

Store all four in the episode directory. They share the same facts, headline meaning, palette and mascot, but each gets a deliberate layout. Do not stretch the wide cover, blindly center-crop its text, or count a four-panel contact sheet as four deliverables. Keep an approximately 5% comfortable outer margin for critical copy; allow more bottom clearance on tall covers. These are design defaults, not claims about a platform's current official dimensions.

## Traditional Chinese YouTube thumbnail

Deliver one independently typeset 16:9 thumbnail for the Traditional Chinese YouTube edition. Use the same approved black/yellow collage, Miejiang without a publisher logo or name. Generate the actual Traditional Chinese headline and supporting copy with the built-in image tool. Keep the no-URL and lowercase `off` rules. Compare the image lettering against the reviewed Traditional Chinese title and script; do not reuse the Simplified Chinese cover with different metadata.

Export `封面-YouTube.jpg` at the largest clean 16:9 size available from the generated result. Use 1920×1080 as the working fallback when a larger native rendition is unavailable. Prefer a clean JPEG below 2 MB so it can also be uploaded from mobile; check ratio, size, phone-scale legibility and the actual lettering. [YouTube's official thumbnail guide](https://support.google.com/youtube/answer/72431) recommends 16:9 for regular videos and lists the device-specific upload limits. Save the thumbnail brief and receipt alongside the YouTube revision.

## Prepare one content brief

After the episode's content/script is settled, record a small `covers/cover-brief.json` with:

- episode title/edition and the primary hook;
- exact main headline, optional secondary label and short benefit line;
- relevant story/claim IDs and source evidence for every factual number, “免费”, “降价”, “涨价”, date or comparison;
- hero imagery/mascot direction and any actual product/logo assets;
- the approved style reference and the required four ratios.

Use the actual episode, not a generic recycling of “先别急着续费”. A news-only story does not need a discount coupon or invented percentage. Do not create urgency without a real deadline. Do not present an illustrated AI panel as a genuine screenshot. Use official product/logo assets when depicting a specific entity, or clearly conceptual imagery without fake UI claims.

Human correction, 2026-11-18: omit all website addresses and URLs from every cover, including the old `ymtuan.live` signature in the style reference. Miejiang's yellow hand-held card must display the exact lowercase text `off`, conveying a discount without adding an unsupported percentage. This cover-only rule does not remove the approved website invitation from the video narration. A short footer may change with the episode. Do not repeat “每天两分钟” on an unrelated long article or imply a timer/publishing frequency has been enabled. The cover and the actual narration must describe the same subject and benefit.

## Produce the set

For a copy change, carry forward the approved series composition. Give the designer the approved reference image and a recent accepted episode cover as actual image inputs. Before handing the new cover to the editor, the coordinator opens the delivered PNGs and compares them with those references at thumbnail size. Check the headline hierarchy, the balance of bright yellow and charcoal, the torn-paper layers, Miejiang's relationship to the story, and the programme mark. Check the owner's exact text on each ratio. If the result looks like a different series, return the artwork with the visible differences. Record which original images were compared in the existing cover receipt.

The [fixed image designer chat](../../yangmao-team/references/codex-bindings.md) owns cover generation and cover visual checks. The video editor sends the approved cover brief, exact text, episode path and required aspect ratios. The designer returns the actual files, dimensions and verification for the editor to place in the local deliverables.

1. Use the installed imagegen skill and built-in image tool first. Use local Qwen only if the built-in channel is unavailable and the task permits that fallback. Supply the saved approved cover as the style reference, the current character reference, and the exact authorized copy. Generate illustration and typography together.
2. Generate/recompose one aspect at a time, sharing the same brief and reference. Preserve one image-operation slot; do not generate the four concurrently. A selected first result can also guide the remaining variants, while keeping the original approved style reference.
3. Request the target aspect explicitly and give imagegen a composition specific to that ratio. Use the same approved character reference for each ratio.
4. Inspect the actual result. If the tool returns the wrong ratio, text, or composition, correct it with ImageGen and recheck. Compare the final mark to the VI source at full and phone size and verify that the outline and all three rays are intact. Report a remaining limitation if the built-in tool cannot satisfy the requested format. Do not relabel an approximate ratio or crop out any of the approved content.
5. Copy selected assets into the project episode, not only a global generated-images directory. Keep the prompts, references, actual dimensions, ratio checks and SHA256 for each file in `covers/cover-receipt.json`. State any unresolved output limitation accurately.

A practical generation prompt scaffold (replace the variables, not the invariant style):

```text
Use case: ads-marketing / episode cover.
Style reference: the project's approved Yangmao black-yellow Miejiang collage cover.
Character reference: the Miejiang canonical reference image selected per the brand asset state machine (adult version by default).
Output aspect: {ratio}; preferred canvas: {width}×{height}.
Brand text, exactly: 羊毛团日报.
No website address or URL anywhere on the cover.
Miejiang holds a yellow card with the exact lowercase text: off.
Main headline, exactly: {headline}.
Secondary copy, exactly: {short_copy_if_needed}.
Episode subject / verified claim: {actual_episode_content}.
Hero asset / visual: {authorized_image_or_concept}, integrated with Miejiang as the main character cutout. Integrate the attached official programme mark into the upper-left composition. Preserve its outline, rays and lettering.
Keep: charcoal black + bright yellow + warm paper, oversized heavy slanted Chinese type,
Miejiang's canonical head identity per the passed reference image, white paper-cutout character edge,
torn-paper/coupon collage, subtle grain/halftone/grid, hard layered shadows,
and sparse orange-red marker accents. Reflow for this ratio; keep headline readable in a thumbnail,
and protect face, horns, neckline, price, eligibility, duration and date from overlap or cropping.
Do not add: 视觉样稿/示例, empty condition forms, invented numbers/deadlines/logos, unrelated slogans.
```

The normal route delivers all four without asking the user to reselect the established style. A requested style departure is a separate design change. A voice-only edit with unchanged cover content can reuse its checked cover set; a changed primary story/headline/claim needs corresponding cover updates.

## Review and delivery

For each separate file, verify `actual_width × ratio_height == actual_height × ratio_width`, correct orientation, the preferred size or a clearly reported size decision, and no stretch. Inspect text character by character, compare all four with the approved reference, and check thumbnail legibility, cutout edges, margins, overlapping layers and factual consistency. Check that the crop/reflow did not drop the qualifier that makes a headline true.

A style contract/reference being saved does not prove four per-episode covers were generated. Report actual files and checks for the current production. Add the four file links and their record to the episode delivery alongside the MP4/subtitles; they remain subject to the user's content review and distribution decision.

Earlier cover artifacts are historical records. Use the current instructions for new delivery. Do not assume a requested imagegen size equals the returned file's size.


