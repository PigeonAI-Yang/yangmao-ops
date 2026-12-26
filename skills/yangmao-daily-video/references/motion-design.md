# Motion design

Design the action before choosing an implementation. For each movement, identify its cause, path, arrival and consequence. Anchor the decisive change to a spoken cue. Let viewers see the result before the next event. A fade, pan or scale can support attention; it cannot explain an unrelated concept.

**Stage a continuous scene.** Establish the object, build anticipation, show the change, then settle. A playhead may travel steadily while each word appears at its timestamp; the selected range can become a clip in the next view. A batch price should change once, then remain stable as emphasis follows the line items. Keep secondary motion subordinate. Use easing for physical objects and linear movement for a uniform clock. Avoid restarting the same entrance at every subtitle.

**Keep state across shots.** Use the aligned clock and permitted shot durations. Where an assembly boundary is required, carry the outgoing positions, scale, values and camera view into the next shot. For local time t, derive scene time from the shot start minus scene start plus t. Verify the join by seeking to both sides and by playing through it. Keep each animation bound to its own composition timeline. Do not rely on wall time, uncontrolled randomness or the first timeline in a global collection.

**Choose the medium for the idea.** Use HTML/CSS for typography and layout, SVG for paths and diagrams, GSAP for timing and choreography. Use Canvas for dense waves or particles, Three.js/WebGL for spatial relationships, or generated artwork for illustration when supported by the existing renderer and authorized workflow. For optional techniques, check representative seeks in the actual capture path; if capture fails, preserve the idea with a supported technique. Never pass generated material off as footage.

Write scene-specific code when it helps. Reuse drawing primitives, measurements, easing and timing utilities. Do not build a finite scene catalogue first and assign it by keywords or shot numbers. Short screen time is a reason to simplify the action, not to lower finish quality. Keep the existing assembly, input lock and render checks.

**验收（2026-12-21 起，写镜前必读）**：每镜必须按 [镜头演出完整性](motion-completeness.md) 的连续因果动画写法与节奏硬线自检——一个主角对象连续变化、落定干净、`scene_audit.py` 全过、逐镜条与正常速度片段看过。入场动效（opacity / scale / 位移淡入）不能单独撑起一镜。
