import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const chrome = process.env.CHROME_BIN || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = await mkdtemp(join(tmpdir(), 'mod2-cdp-'));
const server = spawn(process.execPath, ['scripts/serve.mjs'], { stdio: ['ignore', 'pipe', 'pipe'] });
const browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=9229', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
let socket;
let nextId = 1;
const pending = new Map();
try {
  for (let i = 0; i < 80; i += 1) {
    try { await fetch('http://127.0.0.1:4173/mod2/'); break; } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  for (let i = 0; i < 80; i += 1) {
    try {
      const tabs = await (await fetch('http://127.0.0.1:9229/json')).json();
      const tab = tabs.find(item => item.type === 'page');
      if (tab) { socket = new WebSocket(tab.webSocketDebuggerUrl); break; }
    } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  assert.ok(socket, 'Chrome CDP page was not available');
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject); });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
    }
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  await call('Page.enable');
  await call('Runtime.enable');
  await call('Emulation.setDeviceMetricsOverride', { width: 1280, height: 375, deviceScaleFactor: 1, mobile: false });
  const errors = [];
  await call('Runtime.evaluate', { expression: `window.__mod2Errors = []; window.addEventListener('error', e => window.__mod2Errors.push(String(e.error || e.message))); window.addEventListener('unhandledrejection', e => window.__mod2Errors.push(String(e.reason)));` });
  await call('Page.navigate', { url: 'http://127.0.0.1:4173/mod2/' });
  await new Promise(resolve => setTimeout(resolve, 1200));
  const state = await call('Runtime.evaluate', { returnByValue: true, expression: `({ url: location.pathname, width: innerWidth, height: innerHeight, title: document.title, body: document.body.innerText.slice(0, 500), errors: window.__mod2Errors || [] })` });
  const value = state.result.value;
  errors.push(...value.errors);
  assert.equal(value.width, 1280, 'CDP viewport width mismatch');
  assert.equal(value.height, 375, 'CDP viewport height mismatch');
  assert.ok(['/mod2/', '/login/'].includes(value.url), `unexpected browser route: ${value.url}`);
  if (value.url === '/mod2/') assert.match(value.title, /MOD 2/, 'MOD2 page title missing');
  assert.equal(errors.length, 0, `browser runtime errors: ${errors.join('; ')}`);
  console.log(JSON.stringify({ route: value.url, authGate: value.url === '/login/', viewport: `${value.width}x${value.height}`, title: value.title, consoleErrors: errors.length, bodyPreview: value.body }));
} finally {
  try { socket?.close(); } catch {}
  browser.kill(); server.kill();
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
