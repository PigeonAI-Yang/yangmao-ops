# Daily video production

<a id="program-clock"></a>

### Program clock and closing cuts (P2.5–P5)

1. **P2.5 — Use the assembler's clock.** Regular daily production uses `python -X utf8 tools/daily-video/daily_run.py STAGE --date YYYY-MM-DD --revision daily-vN --approved SHA_PREFIX --cut cutNN`. Use the signed script hash and a new cut. The aligned voice plan must declare `closing_sections: ["tools", "community"]`. The program generates the budget, binds it to the alignment, and preserves the fixed opening, summary, transitions, sounds and outro. Packaging is untouchable: the terminal chrome, macOS-clean paper stage, summary module, paper tapes and outro stay exactly as shipped.
2. **P3 — Read program frames.** Use `editorial_spans` for the allowed half-open intervals `[first, stop)` and `caption_frames` for internal cuts. Never use raw narration seconds, yesterday's timestamps or a guessed offset. The preceding story ends at the transition start; the next picture starts at the hidden cut. Leave the intervening frames to the packaging. Record each shot's start, end and duration from its frame boundaries at 30 fps, plus its needle, rationale and visual evidence.
3. **P3–P4 — Shot design is the editor's craft.** Inside a span, rhythm and composition belong to the editor; the assembler only checks structural facts (clock order, material membership, verbatim copy). Prefer demonstration videos first, evidence images second, and causal demonstration animations for concepts neither can carry. Small or tall screenshots belong in split layouts, not forced full-stage crops. After the main stories and before the outro, show free tools then community news. For each closing item, use the exact `closing_sentence` and its numbered screenshot from `画面素材清单.md` for the entire span; cut immediately to the next sentence. Do not reuse a still across adjacent items.
4. **P5 — Fail before replacing the project.** The assembler recomputes the schedule and checks paragraph order, continuous frame coverage within spans, closing text, image paths and screen copy. Fix the first mismatch in the input and reassemble. Never downgrade a rejection to a warning, change packaging to accommodate the board or patch the generated project. Check the actual phone preview for framing and legibility.

#### Shot kinds in pictures.json

Every shot uses exactly one `kind`; unknown keys are rejected.

- `crop` — full-stage evidence image with framing window: `{"kind":"crop","source":"<manifest path>","crop":[centerX,centerY,zoom]}`.
- `split` — text column plus evidence image card: adds `"line":n` (signed caption row), optional `"focus"/"hant"` verbatim emphasis, optional `layout` `{side,ratio,fit,pos}`.
- `text` — verbatim typography panel: `{"kind":"text","line":n,"focus":...,"hant":...}`.
- `video` — demonstration video in a centered player card: `{"kind":"video","source":"<mp4/webm>","media_start":sec,"rate":x,"layout":{"fit":"contain|cover"}}`. Video frames are injected frame-exact by the renderer; the player element itself must never be transformed. Closing items may not use video.
- `scene` — hand-authored causal animation file: `{"kind":"scene","file":"<scene html>","lines":[n,...],"scene_media":[...]}`. The file must pass structural validation (single template, matching composition id, 1920x1080, registered timeline, gsap, no external references) and every meaningful text chunk must be verbatim signed copy.

All shots may use any source bound to their captions_key in the signed manifest; the summary teaser may use the full manifest union. Every mainline entry must show real evidence at least once.

#### Regular daily commands

- `plan` creates a new folder under the episode revision at `fixed/cutNN/daily-vN/`. Read `guide.json` for the actual spoken lines, signed text pairs, allowed sources and media metadata. Edit only `pictures.json`.
- `build` generates the board and both projects. The aligned plan supplies summary entries and display captions. The program rejects extra picture fields. Fix only the affected visual choices; use a fresh cut after assembly.
- `preview --review 'actual storyboard review reference'` runs the GPU renderer after storyboard self-review. Inspect both encoded phone videos and their review sheets. Before export, place the verified 1920×1080 cover at `delivery/cover-16x9.png` inside the cut folder.
- `export --review 'actual phone review reference'` checks both previews before rendering the two masters and the X version. Check all three flash logs and continue with distribution validation and self-archive. Only notify the CEO. The owner publishes manually. Rerun the same stage to reuse complete matching outputs. Never edit a receipt; incomplete renders require a fresh cut.
- **Maintenance only:** If a protected input changes, stop and report the filename. Do not refresh the digest list during production. Obtain separate owner authorization, inspect the actual differences, run targeted tests including the failed case, and update the protected baseline only for the reviewed changes.

This tool runs on the editing workstation. Keep the signed scripts, voice receipts, fonts and media at their original paths. Run from the workbench repository root. The GPU renderer uses the installed HyperFrames browser runtime. Use Python 3.11 or newer with requirements.txt, Chromium, Node.js and FFmpeg.

#### Split-workspace environment contract

- `YANGMAO_WORKSPACE` selects the business workspace. Without it, the tools use `J:/PigeonYang/yangmao-workspace` when present and fall back to the in-repository test fixtures only on machines without that workspace.
- `video/templates`, `video/episodes` and `docs/operations/sources` resolve inside that workspace. Do not create a `yangmao-ops/video` junction as a workaround.
- `prepare-episode` creates `video/episodes/<date>/production/<revision>/voice-zh-CN` itself before writing `episode.json`.
- On Windows, the ASR alignment worker activates pip-installed NVIDIA runtime directories (`nvidia/*/bin`, with `lib` also recognized) inside its own venv before loading faster-whisper. Do not edit the machine PATH as a production workaround.
