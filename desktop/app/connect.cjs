// This preload runs only on the bundled connection screen.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("connection", {
  discover: () => ipcRenderer.invoke("discover").catch(() => null),
  connect: address => ipcRenderer.invoke("connect", address),
});
