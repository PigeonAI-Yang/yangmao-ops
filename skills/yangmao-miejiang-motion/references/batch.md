# Batch input and local commands

> Historical record only. The owner rejected the mesh animation pilot and retired this runner. Use [image-generated key poses](../SKILL.md) for new work.

The [runner](../scripts/batch.cjs) reads a JSON file containing `jobs`. The [pilot](pilot.json) pairs three approved source images with usable regions. Copy the recipe for a new batch; keep stable, descriptive IDs with a revision suffix. Set `source` to a PNG path relative to the repository inside `brand/miejiang/approved/`. Supply `preset`, `regions` and optional `strength` (0.25–1.5, default 1) and `duration` (0.6–3 seconds, default 1.2). Output is always 30 fps, with padding around the source silhouette.

Each region is `[cx,cy,rx,ry]` for center and radius, measured as fractions of the full PNG width and height. A tail of `px,py` sets the rotation pivot when it differs from the center. Coordinates start at the PNG's top left. Mark `body` around the upper torso and shoulders, using a region that fades before the lower waist so the pose stays anchored. Use `head` for skull, horns and hair together, and `gesture` to cover the active forearm/hand and any prop held by that hand; place its pivot near the cuff or wrist. The core of the field moves together and the outer region tapers. Optional `eyeLeft` and `eyeRight` are screen-left and screen-right; use them only where the eye is visible and the preset has a blink.

| Preset | Reaction | Regions besides `body` |
| --- | --- | --- |
| `acknowledge` | Short nod after a small upper-body dip | `head` |
| `deal` | A lift and small wrist swing for a visible coupon | `head`, `gesture` |
| `approve` | Lift an already-drawn thumbs-up | `gesture` |
| `think` | Slow head tilt, optional blink | `head` |
| `caution` | Shoulder rise and follow-through on a warning gesture | `head`, `gesture` |
| `surprise` | Upper-body recoil with a later hand motion | `head`, `gesture` |
| `thank` | Small forward bow, optional blink | `head` |
| `wave` | Wrist oscillation on an already-raised hand | `gesture` |

Use the [original linked shock recipe](../../../video/previews/miejiang-surprise-rig-v2/README.md) for revisions to that clip. The generic `surprise` preset does not replace that custom facial and bell animation. There is no chair segmentation or key-pose synthesis in this runner.

The runner needs the existing Node.js, Chrome/Playwright and FFmpeg/ffprobe. `PLAYWRIGHT_MODULE` can point to the local Playwright package if it is not on Node's normal module path. `CHROME_PATH` points to the installed Chrome when using that binary. On this workstation the verified paths are `C:/Users/yangda01/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright` and `C:/Program Files/Google/Chrome/Application/chrome.exe`. Check they still exist before setting the environment variables.

```powershell
$jobFile = 'skills/yangmao-miejiang-motion/references/pilot.json'
$runner = 'skills/yangmao-miejiang-motion/scripts/batch.cjs'
node $runner --jobs $jobFile --check
node $runner --jobs $jobFile --batch motion-pilot-v1
node $runner --jobs $jobFile --only adult-good-deal-v1 --batch motion-pilot-r2
```

`--check` validates source paths, presets and region values without rendering. `--batch` writes only to `brand/miejiang/drafts/motion/<batch>/<id>/`, with a MOV, `light-dark.mp4` and `review.json`. The runner protects existing outputs, reports failed IDs, and keeps successful jobs in the same batch. A directory without `review.json` may contain a failed or incomplete run; never treat it as ready. Use a new batch name and `--only` when rerendering one clip. Read the actual playback for visual review even when alpha checks pass.
