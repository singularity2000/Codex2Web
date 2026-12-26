import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { temporary } from './helpers/temporary.mjs';
import { AsarReader } from '../src/asar.mjs';
import { ResourceCache } from '../src/assets.mjs';
import { StorageInventory, directoryInfo } from '../src/storage.mjs';
import { startGateway } from '../src/server.mjs';
import { writeAsar } from './helpers/asar-fixture.mjs';
import { connectSocket } from './helpers/socket-client.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 100; i++) { const value = fn(); if (value) return value; await wait(10); } throw new Error('Condition timed out'); }

test('storage inventory reports physical paths and sizes without reading private file contents', async t => {
  const dir = temporary(t), runtime = path.join(dir, 'runtime'), web = path.join(dir, 'web');
  fs.mkdirSync(path.join(runtime, 'attachments', 'client'), { recursive: true }); fs.mkdirSync(web);
  const settingsFile = path.join(runtime, 'settings.json'), metadataFile = path.join(runtime, 'gateway.json'), asarPath = path.join(dir, 'app.asar');
  fs.writeFileSync(settingsFile, '{"private":"do-not-expose-file-contents"}'); fs.writeFileSync(metadataFile, '{}');
  fs.writeFileSync(path.join(runtime, 'gateway.log'), '12345'); fs.writeFileSync(path.join(runtime, 'stdout.log'), '123');
  fs.writeFileSync(path.join(runtime, 'attachments', 'client', 'upload.txt'), 'upload-data');
  fs.writeFileSync(path.join(web, 'index.html'), '<html></html>');
  writeAsar(asarPath, { 'webview/index.html': 'ABC', 'webview/assets/a.js': '12345', 'desktop.js': 'not-an-interface-file' });
  const archive = new AsarReader(asarPath); t.after(() => archive.close());
  archive.entry('webview/assets/a.js').unpacked = true;
  fs.mkdirSync(path.join(`${asarPath}.unpacked`, 'webview', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(`${asarPath}.unpacked`, 'webview', 'assets', 'a.js'), '12345');
  const cache = new ResourceCache(); await cache.get('a', async () => Buffer.from('cached'));
  const inventory = new StorageInventory({ dataRoot: runtime, webRoot: web, settingsFile, metadataFile, archive: () => archive, cache });
  const data = await inventory.snapshot();
  assert.equal(data.settings.path, settingsFile); assert.equal(data.settings.bytes, fs.statSync(settingsFile).size);
  assert.equal(data.source.bytes, fs.statSync(asarPath).size); assert.equal(data.source.interfaceBytes, 8);
  assert.equal(data.source.unpackedFiles, 1); assert.equal(data.source.unpackedBytes, 5);
  assert.equal(data.source.unpackedPath, path.join(`${asarPath}.unpacked`, 'webview'));
  assert.equal(data.runtime.logs.bytes, 8); assert.equal(data.runtime.uploads.bytes, 11); assert.equal(data.runtime.other.files, 0);
  assert.equal(data.runtime.attachmentsPath, path.join(runtime, 'attachments'));
  assert.equal(data.memory.bytes, 6); assert.ok(data.memory.processBytes > 0);
  assert.equal(data.browser.bytes, null); assert.equal(data.browser.path, null);
  assert.equal(JSON.stringify(data).includes('do-not-expose-file-contents'), false);
  fs.writeFileSync(path.join(runtime, 'extra.txt'), 'extra');
  cache.clear();
  assert.equal((await inventory.snapshot()).runtime.other.files, 0, 'directory stats are reused briefly');
  assert.equal((await inventory.snapshot()).memory.bytes, 0, 'cache bytes are live, not frozen with disk stats');
  assert.equal((await inventory.snapshot(true)).runtime.other.bytes, 5);
});

test('runtime size statistics do not follow directory links into other locations', async t => {
  const dir = temporary(t), root = path.join(dir, 'runtime'), outside = path.join(dir, 'outside');
  fs.mkdirSync(root); fs.mkdirSync(outside); fs.writeFileSync(path.join(root, 'a.txt'), 'ABC'); fs.writeFileSync(path.join(outside, 'large.bin'), Buffer.alloc(8192));
  fs.symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const data = await directoryInfo(root);
  assert.equal(data.bytes, 3); assert.equal(data.files, 1); assert.equal(data.skippedLinks, 1);
});

class Bridge extends EventEmitter {
  constructor() { super(); this.state = 'ready'; this.snapshot = {}; this.diagnostics = []; this.sent = []; }
  async connect() {}
  log() {}
  closeClient() {}
  async stop() {}
  async request(operation, args = []) {
    if (operation === 'bootstrap') return { version: 'fixture', methods: [], synchronousGetters: [], shared: {} };
    if (operation === 'send') this.sent.push(args[2]);
    return true;
  }
}

test('cache cleanup is authenticated, preserves files and active sessions, and keeps its revision across restarts', async t => {
  const dir = temporary(t), dataRoot = path.join(dir, 'runtime'), asarPath = path.join(dir, 'app.asar');
  const settingsFile = path.join(dataRoot, 'settings.json'), metadataFile = path.join(dataRoot, 'gateway.json');
  writeAsar(asarPath, { 'webview/index.html': '<html><head></head><body>fixture</body></html>', 'webview/assets/test.css': 'body{color:red}'.repeat(500) });
  const options = { port: 0, dataRoot, settingsFile, metadataFile, app: { asarPath, version: 'fixture', fingerprint: 'fixture' } };
  let bridge = new Bridge(), gateway = await startGateway({ ...options, bridge });
  const peers = []; t.after(async () => { peers.forEach(peer => peer.close()); await gateway.stop(); });
  gateway.auth.setPassword('fixture-only-password');
  fs.mkdirSync(path.join(dataRoot, 'attachments'), { recursive: true });
  const upload = path.join(dataRoot, 'attachments', 'keep.txt'), log = path.join(dataRoot, 'gateway.log');
  fs.writeFileSync(upload, 'important upload'); fs.writeFileSync(log, 'keep this log');
  const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const hashes = [asarPath, settingsFile, upload, log].map(hash);
  const root = await fetch(gateway.address), cookie = root.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
  let status = await (await fetch(`${gateway.address}/api/status`, { headers })).json();
  headers['X-C2W-CSRF'] = status.csrf;
  const html = await (await fetch(`${gateway.address}/codex/index.html`, { headers })).text();
  const cfg = JSON.parse(/window\.__C2W_CONFIG__=(.*?);<\/script>/.exec(html)[1]);
  const oldAsset = `${gateway.address}/codex/_v/fixture/_cache/1/assets/test.css`;
  await (await fetch(oldAsset, { headers })).arrayBuffer();
  assert.equal((await fetch(`${gateway.address}/api/storage`)).status, 401);
  const info = await (await fetch(`${gateway.address}/api/storage`, { headers })).json();
  assert.ok(info.memory.bytes > 0); assert.equal(info.runtime.path, dataRoot);
  assert.equal((await fetch(`${gateway.address}/api/cache/clear`, { method: 'POST', headers: { Cookie: cookie }, body: '{}' })).status, 403);
  const remote = gateway.auth.createSession(false);
  assert.equal((await fetch(`${gateway.address}/api/cache/clear`, { method: 'POST', headers: { Cookie: `c2w_session=${remote.id}`, 'X-C2W-CSRF': remote.csrf }, body: '{}' })).status, 403);
  assert.equal((await fetch(`${gateway.address}/api/cache/clear`, { method: 'POST', headers, body: '{"browser":"yes"}' })).status, 400);
  const peer = await connectSocket(`${gateway.address}/api/socket?clientId=${cfg.clientId}`, { Cookie: cookie, Origin: gateway.address, 'Sec-WebSocket-Protocol': `c2w-v1.${status.csrf}` }); peers.push(peer);
  await until(() => peer.messages.some(message => message.type === 'connected'));
  const response = await fetch(`${gateway.address}/api/cache/clear`, { method: 'POST', headers, body: '{"browser":true}' });
  assert.equal(response.status, 200); assert.equal(response.headers.get('clear-site-data'), '"cache"');
  const cleared = await response.json(); assert.ok(cleared.clearedBytes > 0); assert.equal(cleared.diskFilesDeleted, 0);
  assert.equal((await (await fetch(`${gateway.address}/api/storage`, { headers })).json()).memory.bytes, 0);
  assert.deepEqual([asarPath, settingsFile, upload, log].map(hash), hashes);
  const current = await (await fetch(`${gateway.address}/codex/index.html`, { headers })).text();
  assert.ok(current.includes(`/_cache/${cleared.cacheVersion}/`));
  assert.equal((await fetch(oldAsset, { headers })).status, 200, 'open workspaces can still load their old resource URLs');
  const portId = '12345678-1234-1234-1234-123456789abc';
  peer.send({ id: 1, operation: 'connect', portId }); peer.send({ id: 2, operation: 'send', portId, data: 'after cleanup' });
  await until(() => bridge.sent.includes('after cleanup'));
  assert.equal((await (await fetch(`${gateway.address}/api/status`, { headers })).json()).csrf, status.csrf);
  await gateway.stop(); bridge = new Bridge(); gateway = await startGateway({ ...options, bridge });
  const restarted = await fetch(gateway.address), nextCookie = restarted.headers.get('set-cookie').split(';')[0];
  const restartedHtml = await (await fetch(`${gateway.address}/codex/index.html`, { headers: { Cookie: nextCookie } })).text();
  assert.ok(restartedHtml.includes(`/_cache/${cleared.cacheVersion}/`));
  assert.deepEqual([asarPath, settingsFile, upload, log].map(hash), hashes);
});
