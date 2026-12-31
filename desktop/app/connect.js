const address = document.querySelector("input");
const hint = document.querySelector("#hint");
const button = document.querySelector("button[type=submit]");
const defaultHint = hint.textContent;
const params = new URLSearchParams(location.search);
const server = params.get("server");
const local = document.querySelector("#local");
const status = document.querySelector("#local-status");
const choices = document.querySelector("section");
const chooseServer = document.getElementById("choose-server");
const form = document.querySelector("form");
const cancel = document.getElementById("cancel");
const device = params.get("device");
const localOnly = params.get("localOnly");
const resume = params.get("resume");
const changing = params.get("changing");
const welcome = device && !changing;
const heading = document.querySelector("h1");
const intro = document.querySelector("main > p");
let edited = false;
let discoveryStarted = false;

if (server) address.value = server;
form.hidden = !!welcome;
if (device) {
  choices.hidden = false;
  if (device === "open") local.textContent = "Open local workspaces";
  else if (welcome) local.textContent = "Work on this computer";
  local.onclick = () => submit(true);
}
if (welcome) {
  chooseServer.hidden = cancel.hidden = false;
  cancel.textContent = "Back";
  chooseServer.onclick = () => {
    choices.hidden = true;
    form.hidden = false;
    document.title = heading.textContent = "Connect to a server";
    intro.textContent = "Enter your server address to open your workspace.";
    address.focus();
    address.select();
    discover();
  };
  cancel.onclick = () => {
    showChoices();
    chooseServer.focus();
  };
  showChoices();
} else if (changing) {
  if (localOnly) {
    heading.textContent = "Work on this computer?";
    intro.textContent = "Your server workspaces stay on the server. Switching won’t copy or sync pages.";
    document.body.classList.add("local-only");
    address.disabled = true;
    local.focus();
  } else if (params.get("fromLocal")) {
    heading.textContent = "Connect to a server";
    intro.textContent = "Your local workspaces stay on this computer. Switching won’t upload your pages.";
  } else if (device) {
    heading.textContent = "Where do you want to work?";
    intro.textContent = "Local and server workspaces are separate. Switching won’t copy or sync pages.";
  } else {
    heading.textContent = "Change server";
    intro.textContent = "Your workspace stays open until the new server connects.";
  }
  cancel.hidden = false;
  cancel.onclick = () => window.close();
}
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !event.isComposing && !form.hidden && !cancel.hidden) cancel.click();
});
if (resume) {
  document.body.classList.add("resuming");
  heading.textContent = "Opening Literacy…";
  intro.textContent = "Starting your local workspace.";
  void submit(true);
} else if (welcome) local.focus();
else {
  if (!localOnly) discover();
  if (!device) address.select();
}

function showChoices() {
  choices.hidden = false;
  form.hidden = true;
  document.title = heading.textContent = "Welcome to Literacy";
  intro.textContent = "Write offline without an account. Local workspaces stay on this computer.";
}

address.addEventListener("input", () => {
  edited = true;
  if (!button.disabled) {
    hint.classList.remove("error");
    hint.textContent = defaultHint;
  }
});

function discover() {
  if (discoveryStarted || address.value) return;
  discoveryStarted = true;
  window.connection.discover().then(local => {
    // Clearing the field is also an edit. Never overwrite it with a late result.
    if (!local || edited || address.value || button.disabled) return;
    address.value = local;
    if (document.activeElement === address) address.select();
    hint.textContent = "Found a Literacy server on this computer.";
  });
}

form.addEventListener("submit", event => {
  event.preventDefault();
  if (!form.hidden && !localOnly) void submit(false);
});

async function submit(onDevice) {
  if (button.disabled) return;
  button.disabled = local.disabled = chooseServer.disabled = address.readOnly = true;
  if (welcome) cancel.disabled = true;
  const message = onDevice ? status : hint;
  message.classList.remove("error");
  message.textContent = onDevice ? "Opening local workspaces…" : "Checking your server…";
  if (!welcome) {
    const other = onDevice ? hint : status;
    other.classList.remove("error");
    other.textContent = onDevice ? defaultHint : "";
  }
  const error = await window.connection.connect(onDevice ? null : address.value)
    .catch(() => "Couldn’t open Literacy. Please try again.");
  if (error) {
    button.disabled = local.disabled = chooseServer.disabled = address.readOnly = cancel.disabled = false;
    if (document.body.classList.contains("resuming")) {
      document.body.classList.remove("resuming");
      showChoices();
    }
    message.classList.add("error");
    message.textContent = error;
    (onDevice ? local : address).focus();
  }
}
