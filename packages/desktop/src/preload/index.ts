import { createPiClient } from "@drone/shared";
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("pi", createPiClient(ipcRenderer, process.platform));
