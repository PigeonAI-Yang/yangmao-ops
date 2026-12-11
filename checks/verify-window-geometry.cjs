// 窗口几何纪律 harness（node）：断言 geometry.js 纯函数核的车道形状、
// 遮挡判定、挪移决策与收敛性。chrome 操作层不在此测（真机验收覆盖）。
// 用法: node checks/verify-window-geometry.cjs
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const src = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "geometry.js"), "utf8");
const sandbox = { globalThis: {}, console };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const G = sandbox.YangmaoWindowGeometry;
if (!G) { console.error("FAIL: YangmaoWindowGeometry not exported"); process.exit(1); }

let pass = 0, fail = 0;
const results = [];
function T(name, cond, extra) {
  if (cond) { pass++; results.push("PASS " + name); }
  else { fail++; results.push("FAIL " + name + (extra ? " :: " + extra : "")); }
}

const AREA = { left: 653, top: 1440, width: 1920, height: 1032 };
const lanes = G.laneRects(AREA);

// G1 车道互不重叠（任何拓扑下成立的承重不变量）
{
  const rs = [lanes.scan, ...lanes.work];
  let overlaps = [];
  for (let i = 0; i < rs.length; i++)
    for (let j = i + 1; j < rs.length; j++)
      if (G.intersectArea(rs[i], rs[j]) > 0) overlaps.push(i + "," + j);
  T("G1 lane rects pairwise disjoint", overlaps.length === 0, overlaps.join(";"));
}

// G2 车道全部落在工作区内
{
  const inside = r => r.left >= AREA.left && r.top >= AREA.top &&
    r.left + r.width <= AREA.left + AREA.width && r.top + r.height <= AREA.top + AREA.height;
  T("G2 lanes inside work area", inside(lanes.scan) && lanes.work.every(inside));
}

// G3 主屏回退拓扑下车道仍互不重叠（无副屏场景）
{
  const primaryOnly = [{ isPrimary: true, workArea: { left: 0, top: 0, width: 3440, height: 1392 } }];
  const area = G.pickTargetArea(primaryOnly);
  const l2 = G.laneRects(area);
  const rs = [l2.scan, ...l2.work];
  let bad = false;
  for (let i = 0; i < rs.length; i++)
    for (let j = i + 1; j < rs.length; j++)
      if (G.intersectArea(rs[i], rs[j]) > 0) bad = true;
  T("G3 primary-only fallback lanes disjoint", !bad);
}

// G4 副屏优先选择
{
  const displays = [
    { isPrimary: true, workArea: { left: 0, top: 0, width: 3440, height: 1392 } },
    { isPrimary: false, workArea: AREA },
  ];
  const area = G.pickTargetArea(displays);
  T("G4 non-primary preferred", area.left === AREA.left && area.width === AREA.width, JSON.stringify(area));
}

// G5 显示器消失回退 LEGACY
{
  const area = G.pickTargetArea([]);
  T("G5 empty displays falls back to legacy", area.left === G.LEGACY_WORK_AREA.left);
}

// G6 遮挡判定：逐像素重叠（今日事故形状）必判遮挡
{
  const scan = lanes.scan;
  const sameRect = { ...scan };
  const occluded = G.overlapRatio(scan, sameRect) > G.OVERLAP_RATIO;
  T("G6 identical rects occluded", occluded, "ratio=" + G.overlapRatio(scan, sameRect));
}

// G7 部分重叠（30%）不判遮挡——与「完全遮挡才门控」实证判据相容
{
  const scan = lanes.scan;
  const partial = { left: scan.left + Math.round(scan.width * 0.7), top: scan.top, width: scan.width, height: scan.height };
  const ratio = G.overlapRatio(scan, partial);
  T("G7 partial 30% overlap not occluded", ratio <= G.OVERLAP_RATIO && ratio > 0.1, "ratio=" + ratio);
}

// G8 decideNudge：扫描窗在车道内且无遮挡 → 不动
{
  const scan = lanes.scan;
  const decision = G.decideNudge({ rect: { ...scan }, laneKind: "scan", laneRect: scan, slotRect: null, others: [] });
  T("G8 settled scan window not nudged", decision === null);
}

// G9 decideNudge：扫描窗被同实例窗口逐像素压死 → 挪回车道
{
  const scan = lanes.scan;
  const drifted = { left: scan.left + 400, top: scan.top + 200, width: scan.width, height: scan.height };
  const cover = { ...drifted };
  const decision = G.decideNudge({ rect: drifted, laneKind: "scan", laneRect: scan, slotRect: null, others: [cover] });
  T("G9 occluded scan window nudged to lane", decision && decision.left === scan.left && decision.top === scan.top);
}

// G10 decideNudge：扫描窗漂移出车道（用户拖走）即使无遮挡也挪回
{
  const scan = lanes.scan;
  const drifted = { left: 0, top: 0, width: scan.width, height: scan.height };
  const decision = G.decideNudge({ rect: drifted, laneKind: "scan", laneRect: scan, slotRect: null, others: [] });
  T("G10 drifted scan window nudged back", decision !== null);
}

// G11 decideNudge：工作窗无遮挡即使不在槽内也不动（尊重现状）
{
  const slot = lanes.work[0];
  const elsewhere = { left: scan_left_safe(), top: 1500, width: 400, height: 300 };
  function scan_left_safe() { return lanes.scan.left + 50; }
  const decision = G.decideNudge({ rect: elsewhere, laneKind: "work", laneRect: null, slotRect: slot, others: [] });
  T("G11 unoccluded work window left alone", decision === null);
}

// G12 decideNudge：工作窗被压 → 逃向槽位
{
  const slot = lanes.work[1];
  const rect = { left: 1000, top: 1500, width: 800, height: 600 };
  const cover = { ...rect };
  const decision = G.decideNudge({ rect, laneKind: "work", laneRect: null, slotRect: slot, others: [cover] });
  T("G12 occluded work window flees to slot", decision && decision.left === slot.left && decision.top === slot.top);
}

// G13 层叠溢出槽位互不逐像素重合（部分重叠可接受，完全重合不可接受）
{
  const r3 = G.workSlotRect(lanes, 2), r4 = G.workSlotRect(lanes, 3), r5 = G.workSlotRect(lanes, 4);
  const ratio34 = G.overlapRatio(r4, r3);
  const distinct = !(r3.left === r4.left && r3.top === r4.top) && !(r4.left === r5.left && r4.top === r5.top);
  T("G13 cascade slots partial-overlap not identical", distinct && ratio34 < 1 && ratio34 > 0, "ratio34=" + ratio34);
}

// G14 收敛性：挪移后的扫描窗再次 decideNudge 必须不动（防抖/防循环）
{
  const scan = lanes.scan;
  const drifted = { left: 0, top: 0, width: scan.width, height: scan.height };
  const first = G.decideNudge({ rect: drifted, laneKind: "scan", laneRect: scan, slotRect: null, others: [] });
  const second = first ? G.decideNudge({ rect: first, laneKind: "scan", laneRect: scan, slotRect: null, others: [] }) : "no-first";
  T("G14 nudge converges (no oscillation)", first && second === null, JSON.stringify({ first, second }));
}

// G15 钳位容错：系统把落窗钳偏 20px 内仍判就位（不触发挪移循环）
{
  const scan = lanes.scan;
  const clamped = { left: scan.left + 12, top: scan.top + 8, width: scan.width - 12, height: scan.height - 8 };
  T("G15 small clamp offset still settled", G.rectSettled(clamped, scan));
}

// G16 rectsClose 防抖：亚像素级差异判 close
{
  const a = { left: 100, top: 100, width: 500, height: 400 };
  const b = { left: 105, top: 108, width: 498, height: 402 };
  const c = { left: 200, top: 100, width: 500, height: 400 };
  T("G16 rectsClose snap threshold", G.rectsClose(a, b) === true && G.rectsClose(a, c) === false);
}

// G17 今日事故复盘形状：扫描器与主窗同矩形（718,1448,1734,1032 区域），
// decideNudge 必须给出挪移决策——这是承重格，防回归本身
{
  const scan = lanes.scan;
  const accidentRect = { left: 718, top: 1448, width: 1734, height: 1032 }; // 今日事故实测值
  const mainWindow = { left: 718, top: 1448, width: 1734, height: 1032 };
  const decision = G.decideNudge({ rect: accidentRect, laneKind: "scan", laneRect: scan, slotRect: null, others: [mainWindow] });
  T("G17 accident-shape rect nudged back to scan lane",
    decision && Math.abs(decision.left - scan.left) <= 2 && Math.abs(decision.top - scan.top) <= 2,
    JSON.stringify(decision));
}

// G18 工作槽位全在工作区右半且与扫描车道零交集（承重不变量的槽位级复核）
{
  const allDisjoint = lanes.work.every(slot => G.intersectArea(slot, lanes.scan) === 0);
  T("G18 work slots never intersect scan lane", allDisjoint);
}

console.log(results.join("\n"));
console.log(`\n${pass}/${pass + fail} PASS` + (fail ? `, ${fail} FAIL` : ""));
process.exit(fail ? 1 : 0);
