import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.HTMLElement = class {};
let HyperFrame;
globalThis.customElements = { get: () => null, define: (_, cls) => { HyperFrame = cls; } };
globalThis.window = { location: { href: 'https://host.example/' } };
await import('../src/hyper-frame.js');

const login = 'https://user:password@box.example/secret-path?token=secret-token#secret-fragment';
function frame() {
  const instance = Object.create(HyperFrame.prototype);
  instance.getAttribute = (name) => name === 'login-link' ? login : name === 'first-load-cleanse' ? '' : null;
  instance.iframe = { src: login, contentWindow: {} };
  instance._sync = () => {};
  return instance;
}
function storage() {
  const entries = new Map();
  return { entries, get length() { return entries.size; }, key: i => [...entries.keys()][i],
    getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key) };
}

test('recovery and debug logging do not emit URL credentials, query, or fragment', () => {
  const instance = frame();
  instance._silentRecoveryParam = 'recovery';
  const logs = [];
  const originalInfo = console.info, originalLog = console.log;
  console.info = (...args) => logs.push(args); console.log = (...args) => logs.push(args);
  globalThis.BROWSERBOX_WEBVIEW_DEBUG = true;
  try { assert.equal(instance._attemptSilentRecovery('unresponsive'), true); }
  finally { console.info = originalInfo; console.log = originalLog; delete globalThis.BROWSERBOX_WEBVIEW_DEBUG; }
  assert.match(instance.iframe.src, /secret-token/);
  const output = JSON.stringify(logs);
  for (const secret of ['secret-token', 'secret-fragment', 'secret-path', 'password', '?token=']) assert.equal(output.includes(secret), false);
  assert.match(output, /https:\/\/box.example/);
});

test('SOS event and wildcard parent message exclude arbitrary credentials and URLs', () => {
  const instance = frame(), emitted = [], sent = [];
  window.parent = { postMessage: (...args) => sent.push(args) };
  instance._validateIncomingOrigin = () => true;
  instance._emitBrowserBoxEvent = (...args) => emitted.push(args);
  instance._routingMid = 'secret-token';
  instance._handleMessage({ source: instance.iframe.contentWindow, origin: 'https://box.example', data: {
    type: 'bbx-sos', data: { loginLink: login, retryUrl: login, message: login, reasonCode: login, nested: { token: 'secret-token' } }
  }});
  assert.equal(sent.length, 1); assert.equal(sent[0][1], '*');
  for (const output of [JSON.stringify(emitted), JSON.stringify(sent)]) {
    for (const secret of [login, 'secret-token', 'password', '?token=']) assert.equal(output.includes(secret), false);
  }
  assert.equal(sent[0][0].data.reasonCode, 'browser-unusable');
});

test('cleanse migrates legacy keys, preserves once-per-login semantics and stores only a digest', async () => {
  const instance = frame(), messages = [];
  globalThis.localStorage = storage();
  instance._legacyTabsCache = [{ id: 'tab' }]; instance._postRaw = message => messages.push(message);
  localStorage.setItem(`bbx-session-init:${login}`, '1');
  localStorage.setItem('bbx-session-init:https://other.example/?token=other-secret', '1');
  await instance._resetTabsToCleanSlate();
  assert.equal(messages.length, 0);
  assert.equal(localStorage.length, 2);
  assert.match(localStorage.key(0), /^bbx-session-init:sha256:[a-f0-9]{64}$/);
  assert.equal(JSON.stringify([...localStorage.entries]).includes('secret'), false);
  instance.getAttribute = name => name === 'login-link' ? 'https://other.example/?token=other-secret' : '';
  await instance._resetTabsToCleanSlate();
  assert.equal(messages.length, 0);
  instance.getAttribute = name => name === 'login-link' ? login : '';
  localStorage.entries.clear();
  await Promise.all([instance._resetTabsToCleanSlate(), instance._resetTabsToCleanSlate()]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'closeTab');
  assert.equal(JSON.stringify([...localStorage.entries]).includes(login), false);
});

test('cleanse does not act on a session changed while hashing', async () => {
  const instance = frame(), messages = [];
  globalThis.localStorage = storage(); instance._legacyTabsCache = [{ id: 'tab' }];
  instance._postRaw = message => messages.push(message);
  const pending = instance._resetTabsToCleanSlate();
  instance.getAttribute = () => 'https://other.example/';
  await pending;
  assert.equal(messages.length, 0); assert.equal(localStorage.length, 0);
});
