// This is a bundled view. No code in the workspace gets access to these messages.
const { ipcRenderer } = require("electron");
window.addEventListener("DOMContentLoaded", () => {
  const retry = document.getElementById("retry");
  const change = document.getElementById("change");
  retry.onclick = () => ipcRenderer.send("reconnect", "retry");
  change.onclick = () => ipcRenderer.send("reconnect", "change");
  ipcRenderer.on("connection-state", (_event, state, origin, loopback, canWorkLocally, onDevice) => {
    const busy = state === "loading";
    const crashed = state === "crashed";
    const address = document.getElementById("address");
    address.textContent = address.title = onDevice ? "On this computer" : origin;
    change.textContent = onDevice ? "Connect to a server" : canWorkLocally ? "Local or server" : "Change server";
    document.querySelector("h1").textContent = busy ? "Opening Literacy…"
      : crashed ? "Literacy stopped responding" : onDevice ? "Can’t open local workspaces" : "Can’t reach your server";
    document.getElementById("detail").textContent = busy ? "" : crashed
      ? "Try opening your workspace again."
      : onDevice ? "Try again or quit and reopen Literacy. Your workspaces stay on this computer."
      : loopback ? "Make sure your Literacy server is running on this computer, then try again."
      : "Check your internet connection and make sure your Literacy server is running.";
    document.querySelector(".actions").hidden = busy;
    if (!busy) retry.focus();
  });
  // A refused loopback connection can fail before this view has mounted.
  ipcRenderer.send("reconnect", "ready");
});
