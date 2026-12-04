// 时间线隔离预览入口 · 仅供本地验证,不经 main.tsx 挂载
import React from "react";
import {createRoot} from "react-dom/client";
import {TimelinePage} from "../timeline";
import {previewDays} from "../data/preview-days";
import "../surface.css";

createRoot(document.getElementById("root")!).render(<TimelinePage days={previewDays} />);
