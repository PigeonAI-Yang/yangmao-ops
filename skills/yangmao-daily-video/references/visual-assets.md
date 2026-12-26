# Brand assets and Miejiang in video scenes

Revision **YM-VIDEO-ASSETS-1.0**, approved direction 2026-11-17. Apply with [templates](templates.md), the [shared intake plan](../../../docs/operations/2026-11-17-x-source-plan.md), and the [character index](../../../brand/miejiang/README.md). This guide adds asset handling to the existing collection and script-review workflow; it starts no collection job, artwork generation or episode production.

## Ownership and handoff

For story-specific images, demonstrations and audio, apply [YM-STORY-MEDIA-1.0](../../../docs/operations/2026-11-18-story-media-handoff.md). Brands and Miejiang do not replace collected story media. Select actual `story_media`/`content_images` files by their evidential role and usable excerpts; source gaps remain with the collector through the coordinator. Include file/excerpt/template/expression/audio choices in the existing narration/screen review packet.

- The assigned collector obtains or reuses brand assets while verifying relevant companies/products. It records identity, origin, retrieval status and usage information alongside the relevant candidate/card. The writer does not run a second collection round.
- The daily writer selects the card treatment, short screen copy, brand asset and optional character reaction. Include these choices next to narration in the existing review packet, with the source/card IDs. Subtitles continue to follow speech.
- The producer copies the selected local files into the episode assets and binds visual focus to the locked narration clock. Missing art uses a text brand name; it must not silently remove a supported news item.
- The coordinator checks source correspondence, factual labels, actual composition and asset status. The human's script review remains the existing approval step. An approved design does not approve new facts or recording.

## Collect brand assets with relevant facts

Use [the shared brand registry](../../../brand/providers/README.md) and its manifest. Reuse an existing matching asset before fetching again. For a new relevant brand, prefer an official brand/media kit, then the product's official site logo or favicon. Confirm company versus product identity: a distributor's icon does not become the model manufacturer's logo. Never reconstruct an official logo with image generation, borrow a reseller's lookalike, or label a third-party download as official.

Keep original files under `brand/providers/<brand-id>/`. Record an asset ID, brand/product identity, source page and download URL, retrieval date/time at its actual precision, local relative path, SHA-256, format/dimensions, alpha where applicable, usage/brand-guideline source or `unknown`, and any transformation. A copy is not a fresh fetch. Do not invent permission, retrieval times or resolution. Official provenance does not itself establish unrestricted licensing.

On the pool card, include `brand_assets` entries referencing the registry asset ID/path, intended role (`platform`, `provider`, or `product`), and status (`available`, `text_fallback`, or `blocked`). Preserve the relevant `P-`/candidate ID in the handoff. A text fallback states the exact brand name and reason. If a requested missing asset needs follow-up, use the existing pending table with its named collector, next action and return time or actual blocker/resumption trigger; do not create an unowned "later" task.

Stop affected requests on denial, login challenge or rate limit, without bypass/retry. Record that failure and use text. A missing logo is not a missing price source and does not block an otherwise supported story. Collect only assets relevant to the current material; do not crawl entire brand libraries. Record source/rights notes in research or the registry, not as boilerplate in narration. Honor any actual attribution requirement for a selected asset or choose a usable alternative.

For production, copy the chosen asset locally with its provenance in the existing research/media record; rendering must not fetch remote URLs. Keep aspect ratio, clear space and original colors unless official guidelines allow a variant. Do not tint a logo yellow merely to fit the template. The inherited 48px favicons are suitable for small chips, not large logos. Use a text label or obtain a suitable official asset before enlarging. Reject unreadable, broken or materially cropped marks during visual inspection.

## Miejiang selection

Use the owner's conservative wardrobe for new video templates. Select the matching adult or chibi pose from the [conservative character asset index](../../../brand/miejiang/approved/conservative-stickers-v1/README.md). The two sets reuse filenames, so retain the set identity as well as the reaction. For a template with a custom movement, use its corresponding conservative frame or clip and verify the contact points with props. Preserve source art, alpha, proportions and identity when placing it in the composition. The small sheep-head titlebar logo remains a separate brand mark.

When requesting new Miejiang poses for motion, default to full-body artwork on a transparent canvas. Allow clear space around the headdress, horns, hands, skirt and both shoes. Keep the complete source even for a close shot, and compose the crop or desk occlusion in the editable project. For related poses, match character scale and placement, then inspect the prop contact and visible silhouette throughout the movement.

| Reaction file | Appropriate use | Avoid |
| --- | --- | --- |
| `01-good-deal.png` | A supported offer's useful saving or benefit | Treating a merely low price as a proven bargain |
| `02-received.png` | A clear action/step confirmation | Decoration on every scene |
| `03-thumbs-up.png` | An explicit, evidence-supported recommendation | Implying an endorsement that narration does not make |
| `04-thinking.png` | A comparison or choice being explained | Adding vague caution text to fill space |
| `05-caution.png` | A concrete material restriction or pitfall | Generic defensive disclaimers |
| `06-shocked.png` | A substantiated major or unexpected change | Exaggerating routine news |
| `07-thank-you.png` | Thanks or audience acknowledgment | Inserting an unrelated speech segment |
| `08-goodbye.png` | The existing closing | Extending the closing solely for the character |

Character presence is optional, at most one per information-card scene. Default to none on dense eligibility cards; the approved examples use good-deal on the price-card conclusion and thinking on the separately scoped statistic. Place her in reserved peripheral space, below the factual hierarchy. Do not cover prices, units, eligibility, deadlines, labels, brand marks or the separate subtitle zone. If space is insufficient, omit her instead of shrinking essential text. A reaction does not justify adding spoken filler, inventing a price comparison or prolonging a scene.

Choose framing by the character's role. Human correction on 2026-11-18 explicitly allows enlarging adult Miejiang and cropping the lower body. Adult adaptive scenes now use a prominent waist-up portrait: keep the face, horns and relevant hand gesture readable, crop below the gesture, and preserve the unmodified original file. Do not shrink the face merely to fit boots into the scene. Chibi reactions retain their original sticker silhouette. Align sparse opening/closing text with the presenter as a compact group; compose source imagery and presenter as one paper arrangement; align step reactions with the relevant card. Use modest shared paper/tape/baseline marks to connect the composition, not a disconnected miniature in the corner. Select expressions for the scene (greeting/acknowledgment, thinking, deal, farewell), rather than defaulting every scene to thinking. Never cover factual text or the subtitle zone. Character-free mode must reclaim useful text space.

Bind an appearance or emphasis to an actual spoken cue after audio alignment. Static presence is also valid when it does not distract. Do not transfer the prototype's estimated seconds into a production episode. Keep reactions restrained; no continuous bouncing, speaking-mouth animation, GIF generation or sound effects are implied by use of a PNG. Covers retain their own [composition rules](covers.md); their large character treatment does not apply to information cards or media-only scenes.

Integrated adaptive `hero`/`list`/`choices` scenes support both sets explicitly through `character.set` and `character.file`; see [the supported fields](templates.md#measured-adaptive-scenes). Use at most one character per scene. Keep full-body and chibi assets in distinct set-prefixed output paths. The measured report separates full-source/nonzero-alpha integrity bounds from optical bounds at alpha>=16 and records sensitivity at 8/16/32/64. The threshold is a placement policy. Preserve the full original PNG; `full_optical_box` records the scaled silhouette, `clip_box` records the authorized adult display crop and `visible_box` records the displayed silhouette. Inspect the face, horns and hands, the lower crop edge and clearance from text. The adult source is scaled toward 1080px optical height and capped at 480px width, then framed within the measured body area; chibi targets 410px height. These are renderer sizes, not a promise that arbitrary text plus art fits. Before a delayed appearance, a separate measured layout releases its space; inspect the reflow at the cue. For requested characters the default is a capacity error; choose `on_overflow: "omit"` explicitly when omission is acceptable. This lets the producer reclaim space without silently overriding the approved screen plan. Existing specialized information cards retain their own character contract; do not copy adaptive fields into them.

## Review in the existing packet

For each selected scene, record card type, independently authored screen text, source/card IDs, brand asset IDs or text fallback, Miejiang file or `none` with a brief reason, and intended spoken focus cues. Check actual rendered numbers and units, comparison denominator/window, condition visibility, original aspect ratios and subtitle clearance. Inspect representative cue states and backward seeking after integration. Report machine checks, HTML inspection and encoded-video review separately; a silent preview proves no narration synchronization or finished video.
