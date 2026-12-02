// 「今天」首屏业务进展隔离预览入口 · 不经 main.tsx 挂载，用 8774 真实快照数据
import React from "react";
import {createRoot} from "react-dom/client";
import {TodayProgress} from "../today-progress";
import {previewTodayDay, previewTimeline} from "../data/preview-today";
import "../surface.css";
import "../today-progress.css";

const days = Array.isArray(previewTimeline) ? previewTimeline : (previewTimeline?.days || []);
const today = days.find((item: any) => item?.date === previewTodayDay.date);

createRoot(document.getElementById("root")!).render(
  <div style={{padding: "24px", maxWidth: 1150, margin: "0 auto"}}>
    <TodayProgress date={previewTodayDay.date} day={previewTodayDay} publicationsOverride={today?.publications || []} />
  </div>,
);