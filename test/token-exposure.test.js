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
  instance._capabilityMap = { 'tabs.write': true, 'page.navigate': true };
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
  instance.iframe.src = 'https://secret-sub-token.box.example/secret-path?token=secret-token#secret-fragment';
  instance._silentRecoveryParam = 'recovery';
  const logs = [];
  const originalInfo = console.info, originalLog = console.log;
  console.info = (...args) => logs.push(args); console.log = (...args) => logs.push(args);
  globalThis.BROWSERBOX_WEBVIEW_DEBUG = true;
  try { assert.equal(instance._attemptSilentRecovery('unresponsive'), true); }
  finally { console.info = originalInfo; console.log = originalLog; delete globalThis.BROWSERBOX_WEBVIEW_DEBUG; }
  assert.match(instance.iframe.src, /secret-token/);
  const output = JSON.stringify(logs);
  for (const secret of ['secret-token', 'secret-fragment', 'secret-path', 'password', '?token=', 'secret-sub-token', 'box.example']) assert.equal(output.includes(secret), false);
  assert.match(output, /https:\/\/\[redacted\]/);
});

test('SOS event and wildcard parent message exclude arbitrary credentials and URLs', () => {
  const instance = frame(), emitted = [], sent = [];
  window.parent = { postMessage: (...args) => sent.push(args) };
  instance._validateIncomingOrigin = () => true;
  instance._emitBrowserBoxEvent = (...args) => emitted.push(args);
  instance._routingMid = 'secret-token';
  instance._handleMessage({ source: instance.iframe.contentWindow, origin: 'https://secret-sub-token.box.example', data: {
    type: 'bbx-sos', data: { loginLink: login, retryUrl: login, message: login, reasonCode: login, nested: { token: 'secret-token' } }
  }});
  assert.equal(sent.length, 1); assert.equal(sent[0][1], '*');
  for (const output of [JSON.stringify(emitted), JSON.stringify(sent)]) {
    for (const secret of [login, 'secret-token', 'password', '?token=']) assert.equal(output.includes(secret), false);
  }
  assert.equal(sent[0][0].data.reasonCode, 'browser-unusable');
  assert.equal('iframeOrigin' in sent[0][0].data, false);
  assert.equal('iframeOrigin' in emitted[0][1], false);
  assert.equal(JSON.stringify([sent, emitted]).includes('secret-sub-token'), false);
});

test('cleanse migrates legacy keys, preserves once-per-login semantics and stores only a digest', async () => {
  const instance = frame(), messages = [];
  globalThis.localStorage = storage();
  instance._legacyTabsCache = [{ id: 'tab' }]; instance._postRaw = message => { messages.push(message); return true; };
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
  instance._postRaw = message => { messages.push(message); return true; };
  const pending = instance._resetTabsToCleanSlate();
  instance.getAttribute = () => 'https://other.example/';
  await pending;
  assert.equal(messages.length, 0); assert.equal(localStorage.length, 0);
});


test('failed cleanse is not marked and a subsequent call retries', async () => {
  const instance = frame(), messages = [];
  globalThis.localStorage = storage();
  instance._legacyTabsCache = [{ id: 'tab' }];
  instance._postRaw = () => { throw new Error('post failed'); };
  await assert.rejects(instance._resetTabsToCleanSlate(), /post failed/);
  assert.equal(localStorage.length, 0);
  instance._postRaw = message => { messages.push(message); return true; };
  await instance._resetTabsToCleanSlate();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'closeTab');
  assert.equal(localStorage.length, 1);
});

test('cleanse does not mark a login changed during posting', async () => {
  const instance = frame();
  globalThis.localStorage = storage();
  instance._legacyTabsCache = [{ id: 'tab' }];
  instance._postRaw = () => { instance.getAttribute = () => 'https://other.example/'; };
  await instance._resetTabsToCleanSlate();
  assert.equal(localStorage.length, 0);
});


test('routing MID migrates origin keys to SHA-256 without exposing the origin', async () => {
  const instance = frame();
  const origin = 'https://secret-host.box.example';
  let link = origin + '/?mid=abc123';
  instance.getAttribute = name => name === 'login-link' ? link : null;
  instance.setAttribute = () => {}; instance.removeAttribute = () => {};
  window.localStorage = storage();
  window.localStorage.setItem('bbx.embedder.mid:' + origin, 'old123');
  assert.equal(instance._refreshRoutingMid(), 'abc123');
  while (instance._midStoragePending?.size) await new Promise(resolve => setImmediate(resolve));
  const entries = [...window.localStorage.entries];
  assert.equal(entries.length, 1);
  assert.match(entries[0][0], /^bbx\.embedder\.mid:sha256:[a-f0-9]{64}$/);
  assert.equal(entries[0][1], 'abc123');
  assert.equal(JSON.stringify(entries).includes('secret-host'), false);
  const restored = frame(); restored.getAttribute = name => name === 'login-link' ? origin + '/' : null;
  restored.setAttribute = () => {}; restored.removeAttribute = () => {};
  let syncReason; restored._startMidSync = reason => { syncReason = reason; };
  restored._refreshRoutingMid();
  while (restored._midStoragePending?.size) await new Promise(resolve => setImmediate(resolve));
  assert.equal(restored._routingMid, 'abc123');
  assert.equal(syncReason, 'storage-restored');
});

test('cleanse requires a window and successful posts', async () => {
  const instance = frame(); globalThis.localStorage = storage();
  instance._legacyTabsCache = [{ id: 'tab' }];
  instance.iframe.contentWindow = null;
  await instance._resetTabsToCleanSlate();
  assert.equal(localStorage.length, 0);
  instance.iframe.contentWindow = {};
  instance._postRaw = () => false;
  await instance._resetTabsToCleanSlate();
  assert.equal(localStorage.length, 0);
  instance.iframe.contentWindow = null;
  assert.equal(HyperFrame.prototype._postRaw.call(instance, {}), false);
});

test('cleanse respects tabs.write and page.navigate before any posts', async () => {
  for (const denied of ['tabs.write', 'page.navigate']) {
    const instance = frame(), sent = [];
    globalThis.localStorage = storage(); instance._legacyTabsCache = [{ id: 'tab' }];
    instance._capabilityMap[denied] = false;
    instance._postRaw = msg => { sent.push(msg); return true; };
    await instance._resetTabsToCleanSlate(true, 'https://example.com/');
    assert.deepEqual(sent, []); assert.equal(localStorage.length, 0);
  }
});

test('routing MID preserves legacy keys without Web Crypto', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
  try {
    const instance = frame(); window.localStorage = storage();
    const origin = 'https://secret-host.example';
    instance.getAttribute = name => name === 'login-link' ? origin + '/?mid=abc123' : null;
    instance.setAttribute = () => {}; instance.removeAttribute = () => {};
    window.localStorage.setItem('bbx.embedder.mid:' + origin, 'old123');
    assert.equal(instance._refreshRoutingMid(), 'abc123');
    assert.equal(window.localStorage.getItem('bbx.embedder.mid:' + origin), 'old123');
  } finally { Object.defineProperty(globalThis, 'crypto', original); }
});


test('routing MID preserves legacy keys when migration storage write fails', async () => {
  const instance = frame(), origin = 'https://secret-host.example';
  window.localStorage = storage();
  const key = 'bbx.embedder.mid:' + origin;
  window.localStorage.setItem(key, 'old123');
  window.localStorage.setItem = () => { throw new Error('storage full'); };
  instance.getAttribute = name => name === 'login-link' ? origin + '/' : null;
  instance.setAttribute = () => {}; instance.removeAttribute = () => {};
  assert.equal(instance._refreshRoutingMid(), 'old123');
  while (instance._midStoragePending?.size) await new Promise(resolve => setImmediate(resolve));
  assert.equal(window.localStorage.getItem(key), 'old123');
});

test('delete-only cleanse waits for tabs before marking the session', async () => {
  const instance = frame(), messages = [];
  globalThis.localStorage = storage();
  instance._legacyTabsCache = [];
  instance._postRaw = message => { messages.push(message); return true; };
  await instance._resetTabsToCleanSlate();
  assert.equal(localStorage.length, 0);
  assert.equal(messages.length, 0);
  instance._legacyTabsCache = [{ id: 'tab' }];
  await instance._resetTabsToCleanSlate();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'closeTab');
  assert.equal(localStorage.length, 1);
});
