import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import "./workbench.css";
import "./incident.css";

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("页面缺少 root 容器");
}

createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
