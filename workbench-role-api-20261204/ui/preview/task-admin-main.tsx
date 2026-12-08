// 台任务隔离预览入口 · 仅供本地验证，不经 main.tsx 挂载
import React from "react";
import {createRoot} from "react-dom/client";
import {TaskAdmin} from "../task-admin";
import {previewTaskAdmin} from "../data/preview-task-admin";
import "../surface.css";
import "../task-admin.css";

createRoot(document.getElementById("root")!).render(<TaskAdmin initialData={previewTaskAdmin} preview />);
