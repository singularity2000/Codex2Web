import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { startGateway } from '../src/server.mjs';
import { temporary, removeTemporary } from './helpers/temporary.mjs';
import { writeAsar } from './helpers/asar-fixture.mjs';
import { connectSocket } from './helpers/socket-client.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 100; i++) { const value = fn(); if (value) return value; await wait(10); } throw new Error('Condition timed out'); }
class Bridge extends EventEmitter {
  constructor() { super(); this.state = 'ready'; this.snapshot = {}; this.diagnostics = []; this.received = []; this.ports = new Map(); }
  async connect() {}
  log() {}
  async stop() {}
  closeClient(id) { for (const [port, owner] of this.ports) if (owner === id) this.ports.delete(port); }
  async request(operation, args = []) {
    const [client, port, data] = args;
    if (operation === 'bootstrap') return { version: 'fixture', methods: [], synchronousGetters: [], shared: {} };
    if (operation === 'connect') { await wait(30); this.ports.set(port, client); return true; }
    if (operation === 'send') {
      if (this.ports.get(port) !== client) throw new Error('Port owner mismatch');
      this.received.push(data); return true;
    }
    if (operation === 'call') { await wait(200); return 'slow getter'; }
    return true;
  }
}

test('real-time transport authenticates upgrade, isolates clients and preserves pipelined port order', async t => {
  const dir = temporary(null, 'transport');
  const asarPath = path.join(dir, 'app.asar');
  writeAsar(asarPath, {
    'webview/index.html': '<html><head><base href="file:///app/"><script type="module" src="/assets/main.js"></script></head><body>fixture</body></html>',
    'webview/assets/style.css': 'body{color:red}', 'webview/assets/main.js': 'export default 1;',
  });
  const bridge = new Bridge();
  const gateway = await startGateway({ port: 0, bridge, dataRoot: dir, settingsFile: path.join(dir, 'settings.json'), metadataFile: path.join(dir, 'gateway.json'), app: { asarPath, version: 'fixture', fingerprint: 'fixture-hash' } });
  const peers = [];
  t.after(async () => {
    peers.forEach(peer => peer.close()); await gateway.stop();
    await removeTemporary(dir);
  });
  async function page() {
    const root = await fetch(gateway.address);
    const cookie = root.headers.get('set-cookie').split(';')[0];
    const html = await (await fetch(`${gateway.address}/codex/index.html`, { headers: { cookie } })).text();
    const cfg = JSON.parse(/window\.__C2W_CONFIG__=(.*?);<\/script>/.exec(html)[1]);
    return { cfg, cookie, html };
  }
  const a = await page(), b = await page();
  assert.ok(a.html.includes('/codex/_v/fixture-hash/'));
  assert.equal(a.html.match(/<base\b/g).length, 1);
  const base = new URL(/<base href="([^"]+)"/.exec(a.html)[1], gateway.address);
  const entry = new URL(/<script type="module" src="([^"]+)"/.exec(a.html)[1], base);
  assert.equal(entry.pathname, '/codex/_v/fixture-hash/_cache/1/assets/main.js');
  const script = await fetch(entry, { headers: { Cookie: a.cookie } });
  assert.match(script.headers.get('cache-control'), /immutable/);
  const absolute = new URL('/assets/main.js', base);
  assert.equal((await fetch(absolute)).status, 401);
  assert.equal(await (await fetch(absolute, { headers: { Cookie: a.cookie } })).text(), await script.text());
  assert.notEqual(a.cfg.clientId, b.cfg.clientId);
  const url = `${gateway.address}/api/socket?clientId=${a.cfg.clientId}&compression=gzip`;
  const headers = { Cookie: a.cookie, Origin: gateway.address, 'Sec-WebSocket-Protocol': `c2w-v1.${a.cfg.csrf}` };
  for (const overrides of [{ Cookie: '' }, { Origin: 'http://evil.example' }, { Origin: '' }, { 'Sec-WebSocket-Protocol': 'c2w-v1.wrong' }]) {
    assert.equal((await connectSocket(url, { ...headers, ...overrides })).status, 403);
  }
  assert.equal((await connectSocket(url, { ...headers, Cookie: b.cookie, 'Sec-WebSocket-Protocol': `c2w-v1.${b.cfg.csrf}` })).status, 403);
  const peer = await connectSocket(url, headers); peers.push(peer); assert.equal(peer.status, 101);
  await until(() => peer.messages.some(value => value.type === 'connected'));
  const port = '12345678-1234-1234-1234-123456789abc';
  peer.send({ id: 1, operation: 'call', method: 'readSlow', args: [] });
  peer.send({ id: 2, operation: 'connect', portId: port });
  for (let i = 0; i < 20; i++) peer.send({ id: i + 3, operation: 'send', portId: port, data: i });
  await until(() => bridge.received.length === 20);
  assert.deepEqual(bridge.received, Array.from({ length: 20 }, (_, i) => i));
  assert.equal(peer.messages.some(value => value.id === 1), false, 'an unrelated slow call must not block outgoing port messages');
  await until(() => peer.messages.some(value => value.id === 22));
  peer.send({ id: 23, operation: '__proto__' });
  assert.match((await until(() => peer.messages.find(value => value.id === 23))).error, /Unsupported/);
  bridge.emit('event', { type: 'event', clientId: a.cfg.clientId, text: 'compressed state'.repeat(2000) });
  assert.equal((await until(() => peer.messages.find(value => value.text))).text.length, 32000);
  const other = await connectSocket(`${gateway.address}/api/socket?clientId=${b.cfg.clientId}`, { Cookie: b.cookie, Origin: gateway.address, 'Sec-WebSocket-Protocol': `c2w-v1.${b.cfg.csrf}` }); peers.push(other);
  other.send({ id: 1, operation: 'send', portId: port, data: 'stolen' });
  assert.match((await until(() => other.messages.find(value => value.id === 1))).error, /owner/);
  assert.equal(bridge.received.includes('stolen'), false);
  const assetUrl = `${gateway.address}/codex/_v/fixture-hash/assets/style.css`;
  const resource = await fetch(assetUrl, { headers: { Cookie: a.cookie } });
  assert.match(resource.headers.get('cache-control'), /immutable/);
  assert.equal(await resource.text(), 'body{color:red}');
  assert.equal((await fetch(assetUrl, { headers: { Cookie: a.cookie, 'If-None-Match': resource.headers.get('etag') } })).status, 304);
  assert.equal((await fetch(assetUrl)).status, 401, 'private asset validators cannot bypass authentication');
  assert.equal((await fetch(assetUrl.replace('fixture-hash', 'old-hash'), { headers: { Cookie: a.cookie } })).status, 409);
  peer.close();
  await until(() => !bridge.ports.has(port));
  assert.equal((await connectSocket(url, headers)).status, 403, 'disconnected clients with writes cannot replay operations');
});
