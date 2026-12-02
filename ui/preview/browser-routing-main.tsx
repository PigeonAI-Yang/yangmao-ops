// 浏览器窗口分配 · 静态预览入口（fixture，不写入、不外传）
import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouting} from "../browser-routing";
import {previewBrowserRouting} from "../data/preview-browser-routing";
import "../surface.css";
import "../browser-routing.css";

createRoot(document.getElementById("root")!).render(<BrowserRouting initialData={previewBrowserRouting} preview />);
