import { contextBridge } from "electron";

contextBridge.exposeInMainWorld("somnioDesktop", { platform: process.platform });
