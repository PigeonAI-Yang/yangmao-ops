---
name: yangmao-daily-template-design
description: Design, redesign, and verify editable OpenMotion shot templates for Yangmao Daily. Load when developing a new layout or motion, changing a template, or checking its packaging against the official master.
---

# Yangmao Daily template design

For original editorial scenes, use [visual design](../references/visual-design.md) and [motion design](../references/motion-design.md). The legacy PPT dimensions and template approval procedure below do not apply to episode-specific editorial scenes. Keep fixed packaging unchanged; shared template changes are separate work.

## 模板设计宪章（2026-12-09 站长定案，一切设计与修改的先决约束）

**模板的本质：纯 HTML + CSS + GSAP。** 成片每一帧是无头 Chromium 对一个 1920×1080 网页的截图。模板设计就是网页排版设计，改模板就是改 HTML/CSS——不掌握或不承认这一点的人没有资格做模板。

**版式三定律：**

1. **结构表达优先于一切。** 任何版式要素（元素位置、对齐关系、环绕、间距、出处小字跟图、黄标与标题的固定关系）必须用 DOM 嵌套与 CSS 书写。判断标准：这个效果在填充任何内容之前，打开模板就能看到、就能验收。示例正确结构：出处小字是图片浮动容器内的块级元素——浮动容器天生收缩贴合图宽，小字居中、宽随容器、超宽省略号，一行测量代码都不存在。
2. **运行期补丁永久禁止。** 渲染后开浏览器量坐标、再用正则或脚本改写 HTML 的做法，连同 refit_images.py 的全部改写逻辑，永久废除。理由：链路任何一环断掉，页面以模板未修正的默认姿态示人，且「需要量完再改」本身就证明模板没设计对。发现自己在写这类代码时，停手，回去改模板。
3. **确定性计算只在输入侧。** 图片像素、字体字宽这些确定性输入在填充阶段用 Python 纯算（Pillow 量宽、data-fit-box 等比），结果直接烘焙进 HTML；验证阶段只核对不重写。

**设计变更流程（强制）：** 任何版式修改需求，先在纸面写清楚「解决什么问题、改成什么结构、为什么结构能表达」，再动模板 HTML/CSS；改完用刁难卡型出验证帧（最宽/最窄图、最长/最短文案、最多 bullet、最长标题与黄标），交站长过目点头后才许进生产。站长未验收的模板修改不许混入当日日报装配。

**PPT 三模板现行法定参数（2026-12-09 v10 验证帧站长过目认可，改模板时不得回退）：**

- 三档几何：big 宽图框 1694x620 / mid 1200x560（中方 680x600、竖 500x560）/ text 1300x600（中方 740x620、竖 500x620），数值写死在 data-fit-adaptive，间距 gap-title 18-20 / meta 12 / fig 48；
- 字号档位 38/32/26 只缩不放大，26px 底线装不下即拒装拆镜，不存在更小档；
- 标题永不省略号：装不下 Pillow 字宽确定性缩字号（下限 36px），再装不下拒装；出处小字是全模板唯一允许省略号的元素；
- 密集信息图用内置 zoom-layer 放大机制（模板已内置脚本，读 data-zoom-moves）：先全景建立构图再推近，分镜表声明 scale/region/时刻，fitter 输入侧校验烘焙，模板脚本不许发明运行期几何。

详细分镜侧规则见 [storyboard-assembly.md 四之三/四之四](../references/storyboard-assembly.md)。

Use the [official OpenMotion master](../../../video/templates/daily-openmotion-v1/index.html) as the starting point. Mount its [masthead composition](../../../video/templates/daily-openmotion-v1/compositions/masthead.html) with the matching rules and fonts from [daily.css](../../../video/templates/daily-openmotion-v1/daily.css). It owns the dotted desktop, terminal dimensions, border, shadow, titlebar, filename and sheep logo lockup. Standalone projects carry the same local assets and rules. Set only the duration and local asset paths required by the receiving project. Keep the master content mask at 114 px top, 69 px sides and 54 px bottom with 34 px lower corners on the 1920 × 1080 canvas. Preserve localized brand lettering in the approved Traditional Chinese edition.

The brand lead sets the visual brief; the template designer develops the keyframes against it. Design within the content window. Show two or three image-generated keyframes for a new direction and get the owner’s approval before building the motion. Use keyframes to decide composition, pose and action. Take the actual terminal and marks from the master. Keep approved in-scene elements such as the counterclockwise dashed arc, as well as the opener, wipes and ending where the template uses them. Use the [visual asset rules](../references/visual-assets.md) for conservative full-body character artwork and prop contacts.

Before handing over a template, compare its rendered opening and a representative content frame with the master. Check the window, desktop texture, titlebar and the actual sheep logo, then check that the content mask leaves all important text, hands and the subtitle area usable. Recheck the relevant motion cues after a shell change. Link the editable project and the reviewed artifact. If the task updates a library entry, also check the source used by the local catalog's new-project action. The [template index](../../../video/templates/openmotion-projects/INDEX.md) and [library guide](../../../video/templates/daily-openmotion-v1/APPROVED-CATALOG.md) identify those entry points.
