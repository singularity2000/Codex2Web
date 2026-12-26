import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { AppLifecycle, runningProcesses } from '../src/app-lifecycle.mjs';
import { Auth } from '../src/auth.mjs';
import { writeAsar } from './helpers/asar-fixture.mjs';
import { startGateway } from '../src/server.mjs';
import { PROJECT_ROOT } from '../src/paths.mjs';
import { temporary, removeTemporary } from './helpers/temporary.mjs';

const executable = path.resolve('fake-app', 'ChatGPT.exe');
test('Windows process query treats an exited App as an empty list and permits launch', { skip: process.platform !== 'win32' }, async () => {
  let launches = 0;
  const listRunning = () => runningProcesses({ names: ['Codex2Web_NoSuchProcess_Regression'] });
  assert.deepEqual(await listRunning(), []);
  const lifecycle = new AppLifecycle(() => ({ executable }), {
    listRunning,
    launch: async () => { launches++; return 123; },
  });
  assert.equal((await lifecycle.status(true)).running, false);
  assert.equal((await lifecycle.start()).state, 'starting');
  assert.equal(launches, 1);
});

test('Windows process query finds the current process even when another name is absent', { skip: process.platform !== 'win32' }, async () => {
  const processes = await runningProcesses({ names: [path.basename(process.execPath, '.exe'), 'Codex2Web_NoSuchProcess_Regression'] });
  const current = processes.find(item => item.Id === process.pid);
  assert.ok(current);
  assert.equal(current.Path.toLowerCase(), process.execPath.toLowerCase());
});

test('a real process query failure blocks launch and exposes a readable error', async () => {
  let launches = 0;
  const failure = new Error('PowerShell unavailable');
  const lifecycle = new AppLifecycle(() => ({ executable }), {
    listRunning: () => runningProcesses({ platform: 'win32', execute: async () => { throw failure; } }),
    launch: async () => { launches++; },
  });
  await assert.rejects(lifecycle.start(), error => /无法检查 Codex App/.test(error.message) && error.cause === failure && !error.message.includes('Command failed'));
  assert.equal(launches, 0);
});

test('invalid process output is not treated as a closed App', async () => {
  for (const stdout of ['', 'null', '{}', '[{"Id":1}]']) {
    await assert.rejects(runningProcesses({ platform: 'win32', execute: async () => ({ stdout }) }), /无法检查 Codex App/);
  }
});

test('unified launch refuses to replace a running App', async () => {
  let launched = false;
  const lifecycle = new AppLifecycle(() => ({ executable }), {
    listRunning: async () => [{ Id: 12, Path: executable }],
    launch: async () => { launched = true; },
  });
  assert.equal((await lifecycle.start()).state, 'needs-close');
  assert.equal(launched, false);
});
test('unified launch uses original executable and serializes repeated clicks', async () => {
  const calls = [];
  const lifecycle = new AppLifecycle(() => ({ executable }), {
    debugPort: 19230,
    listRunning: async () => [],
    launch: async (file, args) => { calls.push({ file, args }); await new Promise(resolve => setTimeout(resolve, 20)); return 123; },
  });
  const results = await Promise.all([lifecycle.start(), lifecycle.start()]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, executable);
  assert.ok(calls[0].args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(calls[0].args.includes('--remote-debugging-port=19230'));
  assert.equal(results[0].state, 'starting');
  assert.equal(results[1].pid, 123);
  assert.equal((await lifecycle.start()).state, 'starting');
  assert.equal(calls.length, 1, 'waiting for the process to appear must not launch it twice');
});

class MockBridge extends EventEmitter {
  state = 'needs-setup';
  port = 9222;
  diagnostics = [];
  async connect() {}
  log() {}
  closeClient() {}
  async stop() { this.state = 'stopped'; }
}
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 50; i++) { try { if (await fn()) return; } catch {} await pause(50); } throw new Error('Network change timed out'); }

test('one interface manages App launch, guarded LAN switching and persistent settings', async t => {
  const dir = temporary(null, 'launcher');
  const asarPath = path.join(dir, 'app.asar');
  writeAsar(asarPath, { 'webview/index.html': '<html><head></head><body>fixture</body></html>' });
  const settingsFile = path.join(dir, 'settings.json');
  let starts = 0;
  let interfaces = { ethernet: [{ address: '192.168.1.20', internal: false }] };
  const options = {
    port: 0, settingsFile, metadataFile: path.join(dir, 'gateway.json'), app: { asarPath, version: 'fixture', fingerprint: 'fixture' },
    networkInterfaces: () => interfaces,
    lifecycle: { status: async () => ({ available: true, running: true }), start: async () => { starts++; return { state: 'needs-close' }; } },
  };
  let gateway = await startGateway({ ...options, bridge: new MockBridge() });
  t.after(async () => {
    await gateway.stop();
    await removeTemporary(dir);
  });
  const expiredPage = await fetch(`${gateway.address}/codex/index.html`, { headers: { cookie: 'c2w_session=expired-fixture' }, redirect: 'manual' });
  assert.equal(expiredPage.status, 302);
  assert.equal(expiredPage.headers.get('location'), '/');
  assert.equal((await fetch(`${gateway.address}/api/native`, { method: 'POST', body: '{}' })).status, 401);
  const owner = async () => {
    const response = await fetch(gateway.address);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const status = await (await fetch(`${gateway.address}/api/status`, { headers: { cookie } })).json();
    return { cookie, csrf: status.csrf };
  };
  let session = await owner();
  const post = (url, body, credentials = session) => fetch(`${gateway.address}${url}`, { method: 'POST', headers: { cookie: credentials.cookie, 'X-C2W-CSRF': credentials.csrf, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const status = async () => (await fetch(`${gateway.address}/api/status`, { headers: { cookie: session.cookie } })).json();
  const withHost = (host, pathname = '/api/health', headers = {}) => new Promise((resolve, reject) => {
    const req = http.get(`${gateway.address}${pathname}`, { headers: { Host: `${host}:${gateway.server.address().port}`, ...headers } }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
  const packageVersion = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version;
  assert.equal((await status()).gatewayVersion, packageVersion);
  assert.equal((await (await fetch(`${gateway.address}/api/health`)).json()).version, packageVersion);
  assert.equal((await status()).app.running, true);
  assert.equal((await (await post('/api/app/start', {})).json()).state, 'needs-close');
  assert.equal(starts, 1);
  const remote = gateway.auth.createSession(false);
  const remoteCredentials = { cookie: `c2w_session=${remote.id}`, csrf: remote.csrf };
  assert.equal((await post('/api/app/start', {}, remoteCredentials)).status, 403);
  assert.equal((await post('/api/network', { enabled: true }, remoteCredentials)).status, 403);
  assert.equal((await post('/api/network', { enabled: true })).status, 400);
  assert.equal((await post('/api/password', { password: 'fixture-only-password' })).status, 200);
  assert.equal((await post('/api/network', { enabled: true })).status, 400);
  assert.equal((await post('/api/network', { enabled: true, authorized: 'true' })).status, 400);
  assert.equal((await status()).lan, false);
  assert.equal((await post('/api/network', { enabled: true, authorized: true }, remoteCredentials)).status, 401, 'setting a password revokes prior remote sessions');
  assert.equal((await post('/api/network', { enabled: true, authorized: true })).status, 202);
  await until(async () => (await status()).lan === true);
  assert.equal(gateway.server.address().address, '::');
  const ipv6Address = `http://[::1]:${gateway.server.address().port}`;
  assert.equal((await fetch(`${ipv6Address}/api/health`)).status, 200);
  assert.equal((await fetch(`${ipv6Address}/api/status`)).status, 401);
  assert.equal(new Auth(settingsFile).settings.network.lan, true);
  assert.equal(await withHost('100.101.102.103'), 403);
  interfaces.vpn = [{ address: '100.101.102.103', internal: false }, { address: 'fd00::7', internal: false }];
  assert.ok((await status()).addresses.includes(`http://100.101.102.103:${gateway.server.address().port}`));
  assert.ok((await status()).addresses.includes(`http://[fd00::7]:${gateway.server.address().port}`));
  assert.equal(await withHost('100.101.102.103'), 200);
  assert.equal(await withHost('[fd00::7]'), 200);
  assert.equal(await withHost('100.101.102.103', '/api/status'), 401);
  assert.equal(await withHost('malicious.example'), 403);
  assert.equal(await withHost('100.101.102.103', '/api/status', { cookie: session.cookie, Origin: 'http://malicious.example' }), 403);
  delete interfaces.vpn;
  assert.equal(await withHost('100.101.102.103'), 403);
  assert.equal((await status()).addresses.some(address => address.includes('100.101.102.103')), false);
  await gateway.stop();
  gateway = await startGateway({ ...options, bridge: new MockBridge() });
  session = await owner();
  assert.equal((await status()).lan, true);
  assert.equal((await post('/api/network', { enabled: false })).status, 202);
  await until(async () => (await status()).lan === false);
  assert.equal(new Auth(settingsFile).settings.network.lan, false);
  assert.equal(gateway.server.address().address, '127.0.0.1');
  await assert.rejects(fetch(`http://[::1]:${gateway.server.address().port}/api/health`));
  await gateway.stop();
  fs.writeFileSync(settingsFile, JSON.stringify({ network: { lan: true } }));
  gateway = await startGateway({ ...options, lan: true, bridge: new MockBridge() });
  session = await owner();
  assert.equal((await status()).lan, false, 'saved sharing or --lan cannot expose the gateway without a password');
  assert.equal(gateway.server.address().address, '127.0.0.1');
});

test('a slow or failed installation check does not block diagnostics and can be retried', async t => {
  const dir = temporary(null, 'retry');
  const asarPath = path.join(dir, 'ui.asar');
  writeAsar(asarPath, { 'webview/index.html': '<html><head></head></html>' });
  const bridge = new MockBridge();
  let rejectScan, count = 0;
  const discover = () => ++count === 1 ? new Promise((_, reject) => { rejectScan = reject; }) :
    { asarPath, fingerprint: 'recovered', version: '2', running: false };
  const gateway = await startGateway({ dataRoot: dir, port: 0, bridge, discover });
  t.after(async () => { await gateway.stop(); await removeTemporary(dir); });
  const root = await fetch(gateway.address);
  const headers = { cookie: root.headers.get('set-cookie').split(';')[0] };
  const get = async route => (await fetch(gateway.address + route, { headers, signal: AbortSignal.timeout(2000) })).json();
  assert.equal((await get('/api/health')).application, 'codex2web');
  const first = await get('/api/status');
  assert.equal(first.app.checking, true);
  assert.equal((await get('/api/storage')).source.exists, false);
  assert.equal((await fetch(gateway.address + '/favicon.svg')).status, 200);
  rejectScan(new Error('missing fixture'));
  assert.equal((await get('/api/status')).app.error, 'missing fixture');
  assert.equal((await fetch(gateway.address + '/codex/', { headers, redirect: 'manual' })).status, 302);
  const retry = () => fetch(gateway.address + '/api/connect', { method: 'POST', headers: { ...headers, 'X-C2W-CSRF': first.csrf } });
  await retry();
  assert.equal((await get('/api/status')).app.version, '2');
  assert.equal((await get('/api/storage')).source.path, asarPath);
  bridge.state = 'ready'; bridge.snapshot = { version: '1' };
  assert.match((await get('/api/status')).app.error, /版本不同/);
  assert.equal((await fetch(gateway.address + '/codex/', { headers })).status, 409);
});
