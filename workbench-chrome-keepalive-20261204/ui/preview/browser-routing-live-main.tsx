// 浏览器窗口分配 · 8786 隔离库 live 联调入口（真实接口，仅本机隔离库）
import React from "react";
import {createRoot} from "react-dom/client";
import {BrowserRouting} from "../browser-routing";
import "../surface.css";
import "../browser-routing.css";

createRoot(document.getElementById("root")!).render(<BrowserRouting />);
