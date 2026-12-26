# Frame assembly and review

Use one numbered PNG per distinct pose. Keep the full canvas size, framing and true alpha consistent. When checking the pose sequence, line up stationary landmarks: a chair footprint, neutral wrist position, or other contact point the action calls for. If the silhouette or a fixed object drifts, correct the affected frame using the locked reference. Generating the poses is separate from encoding them.

For a rigid prop that ImageGen redraws slightly, use one accepted pose as a fixed reference for exposed stationary pixels. Build a feathered hold mask that excludes moving hair, hands, body, and any object that should move. Composite the same reference over that region in every frame, preserving alpha; if masking would cut a moving part, regenerate the frame instead. Keep the original PNGs intact and record the mask. Verify the fixed region on the decoded clip rather than inferring stability from the prompts.

Record each PNG's order and hold in integer frames at 30 fps. Give the first and last poses enough hold to read; keep fast transition poses short. For a loop, check the final-to-first step as well as the steps inside the action. A one-shot reaction may end in a different pose. Do not use crossfades, mesh warping or automatic interpolation to hide a missing transition pose.

For deterministic FFmpeg export, copy the selected PNG bytes into a temporary `timeline/` sequence, repeating each pose by its frame count (`frame-0000.png`, `frame-0001.png`, etc.). Do not alter the approved source PNGs. Use an even-size canvas agreed across the sequence. From the working clip directory:

```powershell
ffmpeg -v error -n -framerate 30 -start_number 0 -i 'timeline/frame-%04d.png' -vf 'scale=out_color_matrix=bt709' -c:v prores_ks -profile:v 4444 -alpha_bits 16 -pix_fmt yuva444p10le -colorspace bt709 -color_primaries bt709 -an 'reaction-alpha.mov'
```

Confirm the MOV decodes with alpha for the expected number of frames. Check the actual composite on light and dark backgrounds, especially horns, hair, fingers, the hand-to-prop contact and any loop seam. A technically transparent clip can still have a jump, anatomy error or bad timing. Deliver the approved clip and retain its selected poses, prompt set and timing so a single bad frame can be replaced later.

The [approved Chair Shock v1](../../../brand/miejiang/approved/motion-chair-shock-keyframes-v1/README.md) demonstrates the method: six poses held for 14, 4, 2, 4, 3 and 21 frames, with the chair base and exposed back edge held from the first pose. The linked production record preserves the prompts, mask, visual review and decoded-frame checks. Use this as a reference for decisions; choose new timings and mask boundaries for each action.

For short actions with consistent silhouettes, one ImageGen result can contain a transparent 2×2 sheet with four different poses. Leave a clear gutter around each equal cell; reading order is top-left, top-right, bottom-left, bottom-right. Split and encode with `node skills/yangmao-miejiang-motion/scripts/assemble-sheet.cjs SHEET.png DRAFT_FOLDER 12,4,7,10` from the project root. Add `--lock-feet` only when both feet should stay planted, or `--lock-hem` when a waist-up drawing should stay anchored by the lower hem. These options use whole-frame pixel translation and preserve the generated drawing. Review all four poses from the light/dark preview derived from the MOV. If a cell crops a limb, changes anatomy or costume, or still drifts after alignment, regenerate the pose or use separate keyframe images. The decoded-alpha receipt does not establish visual acceptance.
