// 窗口几何纪律（classic service worker,globalThis.YangmaoWindowGeometry）。
// 根因背景（2026-12-11 实证，CTO msg_f62688227781 裁定）：X 前端对完全遮挡
// 的窗口拒绝完成水合/加载——扫描器窗口曾与主窗口逐像素重叠，wrong_page 连环
// 死批、compose 提交链断裂与成功交替、捕获 responseReceived 丢失同出一源。
// 纪律形状：自动化窗口落专用车道矩形，同实例窗口互不重叠（面积比>0.5 判
// 遮挡）；断言在创建时、复用时、POLL 清扫周期与批次自救阶梯执行；遮挡或
// 漂移即 windows.update 挪回。用户主窗口与外来应用窗口永不被本模块移动。
// 坐标依赖显示器拓扑，断言一律读实际落点（钳位容错），不假定系统按请求
// 落窗。z-order 轴无法经扩展 API 观测，残余风险=外来应用整压车道——入
// backlog，本模块不修。
(() => {
  // ---- 常量单源（车道形状）----
  // 车道在目标显示器工作区内按比例定义，运行时按 system.display 实测解析；
  // 无 system.display 或取数失败时回退到 LEGACY 常量（本机副屏 (653,1440)
  // 1920x1032 工作区实测值）。
  const SCAN_FRACTION = { fx: 0.0, fy: 0.0, fw: 0.5, fh: 1.0 };   // 左半全高
  const WORK_SLOTS = [                                            // 右半三条横带
    { fx: 0.5, fy: 0.0, fw: 0.5, fh: 0.33 },
    { fx: 0.5, fy: 0.34, fw: 0.5, fh: 0.33 },
    { fx: 0.5, fy: 0.67, fw: 0.5, fh: 0.33 },
  ];
  const CASCADE_STEP = 36;      // 槽位占满时层叠步进（像素）
  const OVERLAP_RATIO = 0.5;    // 重叠面积占比超过此值判遮挡
  const IN_LANE_RATIO = 0.6;    // 实际矩形与车道交集占比低于此值判漂移
  const SNAP_PX = 10;           // 小于此像素差不动，防抖动
  const LEGACY_WORK_AREA = { left: 653, top: 1440, width: 1920, height: 1032 };

  // ---- 纯函数核（node harness 直接断言，不触 chrome API）----

  function rectOf(win) {
    return { left: win.left | 0, top: win.top | 0,
      width: Math.max(1, win.width | 0), height: Math.max(1, win.height | 0) };
  }

  function rectRight(r) { return r.left + r.width; }
  function rectBottom(r) { return r.top + r.height; }

  function intersectArea(a, b) {
    const w = Math.min(rectRight(a), rectRight(b)) - Math.max(a.left, b.left);
    const h = Math.min(rectBottom(a), rectBottom(b)) - Math.max(a.top, b.top);
    return w > 0 && h > 0 ? w * h : 0;
  }

  function overlapRatio(a, b) {
    return intersectArea(a, b) / (a.width * a.height);
  }

  function inLaneRatio(rect, lane) {
    return intersectArea(rect, lane) / (rect.width * rect.height);
  }

  function laneFromFraction(area, f) {
    return {
      left: Math.round(area.left + area.width * f.fx),
      top: Math.round(area.top + area.height * f.fy),
      width: Math.round(area.width * f.fw),
      height: Math.round(area.height * f.fh),
    };
  }

  // 目标显示器选择：优先非主屏中工作区最大者（用户主活动一般在主屏，
  // 自动化让路）；无副屏时落主屏——车道间互不重叠在任何拓扑下成立。
  function pickTargetArea(displays) {
    const areas = (displays || []).map(d => d && d.workArea)
      .filter(a => a && a.width > 400 && a.height > 300);
    if (!areas.length) return { ...LEGACY_WORK_AREA };
    const nonPrimary = (displays || []).filter(d => d && !d.isPrimary && d.workArea)
      .map(d => d.workArea).filter(a => a.width > 400 && a.height > 300);
    if (nonPrimary.length)
      return { ...nonPrimary.sort((a, b) => b.width * b.height - a.width * a.height)[0] };
    const primary = (displays || []).find(d => d && d.isPrimary);
    const pa = primary && primary.workArea || areas[0];
    return { left: pa.left, top: pa.top, width: pa.width, height: pa.height };
  }

  function laneRects(area) {
    const scan = laneFromFraction(area, SCAN_FRACTION);
    // 工作槽按整数切分而非分数圆整：扫描车道以右的剩余工作区纵向均分三条，
    // 余数归末槽。槽位 disjoint 由构造保证，不受圆整误差影响（承重不变量）。
    const bandLeft = scan.left + scan.width;
    const bandW = (area.left + area.width) - bandLeft;
    const n = WORK_SLOTS.length;
    const baseH = Math.floor(area.height / n);
    const work = WORK_SLOTS.map((_, i) => ({
      left: bandLeft,
      top: area.top + baseH * i,
      width: bandW,
      height: i === n - 1 ? area.height - baseH * (n - 1) : baseH,
    }));
    return { scan, work };
  }

  // 矩形是否按车道就位：钳位容错——只要求与车道交集占比达标，不要求逐像素相等。
  function rectSettled(rect, lane) {
    return inLaneRatio(rect, lane) >= IN_LANE_RATIO;
  }

  // 工作槽位分配：层叠步进只产生部分重叠，不产生完全遮挡，
  // 与「完全遮挡才门控」的实证判据相容。
  function workSlotRect(lanes, index) {
    const slots = lanes.work;
    if (index < slots.length) return { ...slots[index] };
    const base = slots[slots.length - 1];
    const extra = index - slots.length + 1;
    return { left: base.left + CASCADE_STEP * extra, top: base.top + CASCADE_STEP * extra,
      width: base.width, height: base.height };
  }

  // 挪移决策（纯函数）：输入窗口矩形、车道归属、同实例其他窗口矩形列表、
  // 车道矩形组与工作槽矩形，输出 null（不动）或目标矩形（应挪）。
  // 判据两条：遮挡（与任一同实例窗口重叠超阈）即逃；扫描车道漂移出位即归。
  // 工作车道仅在遮挡时逃向空槽——用户/系统挪动一个无冲突的工作窗不构成
  // 挪回理由（尊重屏幕现状），但遮挡当前执行车道不可容忍。
  function decideNudge({ rect, laneKind, laneRect, slotRect, others }) {
    const occluded = others.some(o => overlapRatio(rect, o) > OVERLAP_RATIO);
    if (laneKind === "scan") {
      if (!rectSettled(rect, laneRect) || occluded) return { ...laneRect };
      return null;
    }
    if (laneKind === "work") {
      if (!occluded) return null;
      return { ...slotRect };
    }
    return null;
  }

  function rectsClose(a, b) {
    return Math.abs(a.left - b.left) <= SNAP_PX && Math.abs(a.top - b.top) <= SNAP_PX &&
      Math.abs(a.width - b.width) <= SNAP_PX && Math.abs(a.height - b.height) <= SNAP_PX;
  }

  // ---- chrome 操作层 ----

  let cachedArea = null, cachedAreaAt = 0;

  async function displayArea() {
    const now = Date.now();
    if (cachedArea && now - cachedAreaAt < 60000) return cachedArea;
    let area = null;
    try {
      if (chrome.system?.display?.getInfo) {
        const displays = await chrome.system.display.getInfo();
        area = pickTargetArea(displays);
      }
    } catch { area = null; }
    if (!area) area = { ...LEGACY_WORK_AREA };
    cachedArea = area; cachedAreaAt = now;
    return area;
  }

  async function currentLanes() {
    return laneRects(await displayArea());
  }

  // 台账直读（只读消费 ym_tab_ledger，不写）：windowId -> Set(ledger lanes)。
  // 无任何登记标签的窗口=用户主窗口/外来窗，永不触碰。
  async function automationWindowLanes() {
    const store = (await chrome.storage.local.get("ym_tab_ledger"))?.ym_tab_ledger || {};
    const map = new Map();
    for (const entry of Object.values(store)) {
      if (!entry || !Number.isSafeInteger(entry.windowId) || !entry.lane) continue;
      if (!map.has(entry.windowId)) map.set(entry.windowId, new Set());
      map.get(entry.windowId).add(entry.lane);
    }
    return map;
  }

  function laneKindOf(laneSet) {
    if (laneSet && laneSet.has("x-growth-read")) return "scan";
    return "work";
  }

  async function normalWindows() {
    const all = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
    return all.filter(w => w && Number.isSafeInteger(w.id));
  }

  // 全量清扫：POLL 周期与 SW 启动调用。逐窗读实际落点，遮挡/漂移即挪。
  // 返回挪移记录（遥测用），无动作返回空数组。
  async function sweepGeometry() {
    const lanes = await currentLanes();
    const windows = await normalWindows();
    const laneMap = await automationWindowLanes();
    const moves = [];
    const rects = new Map(windows.map(w => [w.id, rectOf(w)]));
    // 工作槽占用：先按现状统计已就位的槽位，逃逸者避开。
    const occupied = new Set();
    for (const w of windows) {
      if (!laneMap.has(w.id) || laneKindOf(laneMap.get(w.id)) !== "work") continue;
      lanes.work.forEach((slot, i) => { if (rectSettled(rects.get(w.id), slot)) occupied.add(i); });
    }
    let slotCursor = 0;
    const nextSlot = () => {
      for (let i = 0; i < lanes.work.length; i++) {
        const idx = (slotCursor + i) % lanes.work.length;
        if (!occupied.has(idx)) { occupied.add(idx); slotCursor = idx + 1; return idx; }
      }
      return lanes.work.length + (slotCursor++); // 层叠溢出
    };
    for (const w of windows) {
      const laneSet = laneMap.get(w.id);
      if (!laneSet) continue; // 用户主窗口永不触碰
      const kind = laneKindOf(laneSet);
      const rect = rects.get(w.id);
      const others = windows.filter(o => o.id !== w.id).map(o => rects.get(o.id));
      const slotRect = kind === "work" ? workSlotRect(lanes, nextSlot()) : null;
      const target = decideNudge({ rect, laneKind: kind, laneRect: lanes.scan, slotRect, others });
      if (!target || rectsClose(rect, target)) continue;
      try {
        const updated = await chrome.windows.update(w.id, {
          left: target.left, top: target.top, width: target.width, height: target.height,
          state: "normal", focused: false,
        });
        moves.push({ windowId: w.id, lane: kind, from: rect,
          to: updated ? rectOf(updated) : target, at: new Date().toISOString() });
        rects.set(w.id, updated ? rectOf(updated) : target);
      } catch { /* 窗口可能刚被关闭，下一轮清扫自愈 */ }
    }
    return moves;
  }

  // 创建时的车道几何：调用方展开进 windows.create 参数。
  async function scanWindowGeometry() {
    const lanes = await currentLanes();
    return { left: lanes.scan.left, top: lanes.scan.top,
      width: lanes.scan.width, height: lanes.scan.height };
  }

  async function workWindowGeometry() {
    const lanes = await currentLanes();
    const laneMap = await automationWindowLanes();
    const windows = await normalWindows();
    const occupied = new Set();
    for (const w of windows) {
      if (!laneMap.has(w.id)) continue;
      const rect = rectOf(w);
      lanes.work.forEach((slot, i) => { if (rectSettled(rect, slot)) occupied.add(i); });
    }
    let idx = 0;
    while (idx < lanes.work.length && occupied.has(idx)) idx++;
    const rect = workSlotRect(lanes, idx);
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }

  // 扫描车道断言（批次内反应式恢复 + 复用时顺带断言）：只管扫描窗。
  async function assertScannerWindow(windowId) {
    if (!Number.isSafeInteger(windowId)) return null;
    const lanes = await currentLanes();
    const windows = await normalWindows();
    const self = windows.find(w => w.id === windowId);
    if (!self) return null;
    const rect = rectOf(self);
    const others = windows.filter(o => o.id !== windowId).map(o => rectOf(o));
    const target = decideNudge({ rect, laneKind: "scan", laneRect: lanes.scan, slotRect: null, others });
    if (!target || rectsClose(rect, target)) return null;
    const updated = await chrome.windows.update(windowId, {
      left: target.left, top: target.top, width: target.width, height: target.height,
      state: "normal", focused: false,
    }).catch(() => null);
    return updated ? { windowId, from: rect, to: rectOf(updated), at: new Date().toISOString() } : null;
  }

  globalThis.YangmaoWindowGeometry = {
    // 纯函数（harness 断言面）
    rectOf, intersectArea, overlapRatio, inLaneRatio, laneFromFraction,
    pickTargetArea, laneRects, rectSettled, workSlotRect, decideNudge, rectsClose,
    // 常量（harness 与调试可读）
    SCAN_FRACTION, WORK_SLOTS, CASCADE_STEP, OVERLAP_RATIO, IN_LANE_RATIO, LEGACY_WORK_AREA,
    // chrome 操作层
    sweepGeometry, scanWindowGeometry, workWindowGeometry, assertScannerWindow,
  };
})();