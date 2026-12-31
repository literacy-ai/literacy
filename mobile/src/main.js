import { registerPlugin, SystemBars, SystemBarsStyle } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { serverOrigin, begin, result } from './policy.mjs';

// The bundled view owns server selection and sign-in. The workspace runs
// in a different WebView without a Capacitor bridge or access to this storage.
const Workspace = registerPlugin('Workspace');
const form = document.querySelector('form');
const input = document.querySelector('input');
const message = document.querySelector('#message');
const error = document.querySelector('#error');
// On iOS the keyboard shrinks the visual viewport but can leave 100dvh unchanged.
const viewport = window.visualViewport;
if (viewport) {
  const fit = () => document.body.style.setProperty('--visible-height', viewport.scale === 1 ? viewport.height + 'px' : '');
  viewport.addEventListener('resize', fit);
  fit();
}
const saved = localStorage.getItem('server');
input.value = saved || SUGGESTED_SERVER;
let origin;
let pending;
let timeout;
let expiry;
const retryDelays = [1000, 3000];
let retries = 0;

function settings(reason = '') {
  retries = 0;
  clearTimeout(timeout);
  document.querySelector('main').hidden = false;
  clearTimeout(expiry);
  pending = origin = undefined;
  message.textContent = 'Connect to a Literacy server you trust.';
  error.textContent = reason;
  form.hidden = false;
}

async function open() {
  const server = serverOrigin(input.value);
  if (!server) return settings('Enter an HTTPS server address without a page path.');
  input.blur();
  origin = input.value = server;
  form.hidden = true;
  message.textContent = 'Connecting to ' + new URL(server).host + '…';
  timeout = setTimeout(() => Workspace.close(), 20000);
  try {
    await Workspace.open({ origin });
  } catch {
    settings('Couldn’t open that server. Check the address and try again.');
  }
}

// Native load failures have already discarded the failed view. Reopen only a
// previously connected server, using the same isolated cookie store.
function reconnect() {
  clearTimeout(timeout);
  clearTimeout(expiry);
  pending = undefined;
  if (!origin || origin !== localStorage.getItem('server') || retries >= retryDelays.length) {
    return settings('Couldn’t reach Literacy. Check the server address and your connection.');
  }
  document.querySelector('main').hidden = false;
  message.textContent = 'Reconnecting to ' + new URL(origin).host + '…';
  timeout = setTimeout(open, retryDelays[retries++]);
}

async function finish(detail) {
  clearTimeout(expiry);
  pending = undefined;
  await Workspace.deliver({ origin, detail }).catch(() => {}); // View closed during sign-in.
}

async function start() {
  const server = origin;
  try {
    const request = await begin(server);
    if (server !== origin) return;
    pending = request;
    expiry = setTimeout(() => {
      if (pending === request) void finish({ error: 'failed' });
    }, request.expires - Date.now());
    await Browser.open({ url: request.url });
  } catch {
    if (server === origin) await finish({ error: 'failed' });
  }
}

async function setup() {
  // Only the launcher follows the device. A connected workspace owns its bars.
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (!origin) void SystemBars.setStyle({ style: SystemBarsStyle.Default });
  });
  await Workspace.addListener('action', ({ action }) => {
    if (action === 'ready') {
      retries = 0;
      clearTimeout(timeout);
      document.querySelector('main').hidden = true;
      if (origin) localStorage.setItem('server', origin);
    }
    if (action === 'settings') settings();
    if (action === 'failure') reconnect();
    if (action === 'connect' && origin) void start();
    if (action === 'cancel') {
      clearTimeout(expiry);
      pending = undefined;
    }
  });
  await Browser.addListener('browserFinished', () => {
    // Closing the browser also fires on some successful redirects. Let the
    // app URL arrive before treating a close as a cancelled attempt.
    const request = pending;
    if (request) setTimeout(() => {
      if (request === pending) void finish({ error: 'cancelled' });
    }, 1500);
  });
  await App.addListener('appUrlOpen', async ({ url }) => {
    const detail = result(url, pending, origin);
    if (!detail) return;
    await finish(detail);
    await Browser.close().catch(() => {});
  });
  form.addEventListener('submit', e => { e.preventDefault(); void open(); });
  if (saved) await open();
  else settings();
}

setup().catch(() => { message.textContent = 'Couldn’t start Literacy. Reopen the app to retry.'; });
