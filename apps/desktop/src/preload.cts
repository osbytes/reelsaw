// The splash page's only way to the main process (a local file with no Node access)
import electron = require("electron");

const { contextBridge, ipcRenderer } = electron;

contextBridge.exposeInMainWorld("reelsaw", {
  onStatus: (cb: (text: string) => void) => ipcRenderer.on("status", (_e, text: string) => cb(text)),
});
