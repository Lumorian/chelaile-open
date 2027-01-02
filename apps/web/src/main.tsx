import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { registerServiceWorker } from "./push.ts";
import "./styles.css";

// PWA Service Worker：离线外壳与 Web Push 通知点击处理
void registerServiceWorker();

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
