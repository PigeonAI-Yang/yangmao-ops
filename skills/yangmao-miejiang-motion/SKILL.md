---
name: yangmao-miejiang-motion
description: Produce a standalone Miejiang reaction by generating several consistent transparent PNG poses for one action, then sequencing them into a timed preview and transparent MOV. Use for key pose planning, reference-based image editing and animation asset review.
---

# Miejiang motion assets

Run from `J:/PigeonYang/yangmao-workspace` (character & brand assets live under `J:/PigeonYang/yangmao-workspace/brand/`). This `$yangmao` child handles standalone character clips. Select the matching adult or chibi drawing from the [character index](../../brand/miejiang/README.md) as the identity reference. The owner approved [Chair Shock v1](../../brand/miejiang/approved/motion-chair-shock-keyframes-v1/README.md) as the reference for this workflow. The previous mesh deformation and pose preset workflow is retired.

1. Plan one readable action and its beats: start, preparation if needed, main pose, and settle. Start with roughly four to six distinct poses; add an intermediate pose only where the motion visibly jumps. Decide whether it plays once or is meant to loop.
2. Use the built-in imagegen workflow for actual transparent PNG frames. Capture a clean starting pose, then edit from the same locked reference as needed. Keep the camera, scale, framing, outfit, face, horns, hair and lighting fixed. Specify the movement of torso, shoulder, elbow and hand together, and describe which fingers hold any prop. Use the nearest accepted pose as supplementary context if needed; do not chain unchecked generations. Keep a stationary object's footprint fixed. Inspect adjacent frames together for identity drift, hands and contact before assembly.
3. Use [frame assembly and review](references/keyframes.md) to sequence the selected PNGs. If generation redraws a truly stationary, exposed region such as the chair base, hold that region from the reference frame during compositing. Keep the moving character clear of the mask. Choose holds for anticipation, impact and settle. If two poses do not connect, revise the affected pose or generate an intermediate drawing. Review the decoded clip at intended speed on light and dark backgrounds, then check alpha and timing. Deliver a silent transparent ProRes 4444 MOV and preview MP4 by default. Keep the ordered PNGs, frame timing, prompts and any hold mask with the production record. Archive the accepted MOV and link both from the character index after owner approval.

Start with the action requested. A moving image does not imply a GIF export or an episode render. Daily template placement stays with the [daily video workflow](../yangmao-daily-video/SKILL.md).
