import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { Auth } from '../src/auth.mjs';
import { startGateway } from '../src/server.mjs';
import { temporary, removeTemporary } from './helpers/temporary.mjs';
import { connectSocket } from './helpers/socket-client.mjs';
import { writeAsar } from './helpers/asar-fixture.mjs';

const request = session => ({ headers: { cookie: 'c2w_session=' + session.id } });
const password = 'local-fixture-password';

test('remember is opt-in, persists a digest for 30 days and backs up old settings once', t => {
  const file = path.join(temporary(t), 'settings.json');
  const original = '{"customSetting":1}';
  fs.writeFileSync(file, original);
  const auth = new Auth(file);
  auth.setPassword(password); auth.setLan(true);
  const transient = auth.createSession();
  const owner = auth.createSession(true, true);
  const saved = auth.createSession(false, true, 'phone');
  assert.equal(auth.listDevices().length, 1);
  assert.equal(auth.listDevices()[0].name, 'phone');
  assert.ok(!('hash' in auth.listDevices()[0]));
  assert.match(auth.cookie(saved), /HttpOnly; SameSite=Strict; Max-Age=2592000/);
  assert.equal(fs.readFileSync(file, 'utf8').includes(saved.id), false);
  const restarted = new Auth(file);
  assert.equal(restarted.settings.customSetting, 1);
  assert.equal(fs.readFileSync(file + '.pre-devices.bak', 'utf8'), original);
  for (const session of [owner, transient]) assert.equal(restarted.getSession(request(session)), null);
  const restored = restarted.getSession(request(saved));
  assert.equal(restored.local, false);
  assert.notEqual(restored.csrf, saved.csrf);
  assert.equal(restored.expires, saved.expires);
  t.mock.timers.enable({ apis: ['Date'], now: saved.expires + 1 });
  assert.equal(restarted.getSession(request(saved)), null);
  assert.equal(new Auth(file).getSession(request(saved)), null);
});

test('logout, revoke all, password change and network shutdown revoke saved access', t => {
  const file = path.join(temporary(t), 'settings.json');
  const auth = new Auth(file); auth.setPassword(password); auth.setLan(true);
  const owner = auth.createSession(true);
  for (const action of [session => auth.logout(session), () => auth.revoke(), () => auth.setPassword(password + '2'), () => auth.setLan(false)]) {
    const session = auth.createSession(false, true); action(session);
    assert.equal(auth.getSession(request(session)), null);
    assert.equal(new Auth(file).getSession(request(session)), null);
    assert.equal(auth.getSession(request(owner)), owner);
  }
});

test('owner revocation disconnects live WebSocket and SSE clients for just that device', async t => {
  const dir = temporary(null, 'devices');
  const file = path.join(dir, 'app.asar'); writeAsar(file, { 'webview/index.html': '<html><head></head></html>' });
  const bridge = Object.assign(new EventEmitter(), { state: 'ready', snapshot: {}, diagnostics: [], request: async () => ({}), log() {}, stop() {}, closeClient() {} });
  const gateway = await startGateway({ port: 0, dataRoot: dir, bridge, app: { asarPath: file, version: 'fixture', fingerprint: 'fixture' } });
  t.after(async () => { await gateway.stop(); await removeTemporary(dir); });
  const { auth, address } = gateway;
  // Exercise remembered sessions entirely on loopback, without opening a LAN socket.
  auth.setPassword(password); auth.setLan(true);
  const host = auth.createSession(true), phone = auth.createSession(false, true), other = auth.createSession(false, true);
  const headers = session => ({ ...request(session).headers, 'X-C2W-CSRF': session.csrf });
  const post = (session, body) => fetch(address + '/api/devices/revoke', { method: 'POST', headers: headers(session), body: JSON.stringify(body) });
  const status = async session => (await fetch(address + '/api/status', { headers: headers(session) })).json();
  assert.equal((await status(host)).devices.length, 2);
  assert.equal((await status(phone)).devices, undefined);
  assert.equal((await post(phone, { all: true })).status, 403);
  assert.equal((await post(host, {})).status, 400);
  async function open() {
    const html = await (await fetch(address + '/codex/', { headers: headers(phone) })).text();
    return JSON.parse(/window\.__C2W_CONFIG__=(.*?);<\/script>/.exec(html)[1]).clientId;
  }
  const peer = await connectSocket(address + '/api/socket?clientId=' + await open(), {
    ...headers(phone), Origin: address, 'Sec-WebSocket-Protocol': 'c2w-v1.' + phone.csrf });
  assert.equal(peer.status, 101);
  const closed = once(peer, 'close', { signal: AbortSignal.timeout(3000) });
  const stream = await fetch(address + '/api/events?clientId=' + await open(), { headers: headers(phone), signal: AbortSignal.timeout(3000) });
  assert.equal(stream.status, 200);
  assert.equal((await post(host, { id: phone.deviceId })).status, 200);
  await closed;
  assert.match(await stream.text(), /connected/);
  assert.equal((await status(host)).devices.length, 1);
  assert.equal((await status(other)).local, false);
  assert.equal((await fetch(address + '/api/status', { headers: headers(phone) })).status, 401);
  assert.equal((await post(host, { all: true })).status, 200);
  assert.equal((await status(host)).devices.length, 0);
  assert.equal(auth.getSession(request(other)), null);
});
