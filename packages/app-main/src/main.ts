// Electron 主进程骨架（S0 空壳）。
// 白名单 IPC handler 与编排层在 S1~S12 逐步接入。
import { app, BrowserWindow, ipcMain } from "electron";
import * as path from "path";
import { registerIpcHandlers } from "./handlers";

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const devUrl = process.env.MX_WEB_URL;
  if (devUrl) {
    void win.loadURL(devUrl);
  } else {
    void win.loadFile(path.join(__dirname, "../../app-ui/dist/index.html"));
  }
}

void app.whenReady().then(() => {
  registerIpcHandlers(ipcMain);
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
