import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AsarReader } from '../src/asar.mjs';
import { writeAsar } from './helpers/asar-fixture.mjs';
import { derivePreloadMethods } from '../src/discovery.mjs';
import { encode, decode } from '../src/wire.mjs';
import { Auth } from '../src/auth.mjs';
import { temporary } from './helpers/temporary.mjs';

test('ASAR reader preserves official resource bytes and rejects traversal', async t => {
  const file = path.join(temporary(t), 'fixture.asar');
  const bytes = Buffer.from([0, 255, 39, 128]);
  writeAsar(file, { 'package.json': '{"version":"test"}', 'webview/assets/a.bin': bytes });
  const reader = new AsarReader(file);
  assert.deepEqual(reader.read('webview/assets/a.bin'), bytes);
  assert.deepEqual(await reader.readAsync('webview/assets/a.bin'), bytes);
  await assert.rejects(reader.readAsync('../package.json'), /Unsafe/);
  assert.equal(reader.json('package.json').version, 'test');
  assert.throws(() => reader.read('../package.json'), /Unsafe/);
  assert.throws(() => reader.read('webview/../../package.json'), /Unsafe/);
  assert.deepEqual(reader.list('webview/'), ['webview/assets/a.bin']);
  reader.close();
});
test('preload discovery keeps JavaScript names distinct from IPC channels', () => {
  const methods = derivePreloadMethods('connectGitWorker:e=>o.ipcRenderer.invoke("codex_desktop:connect-git-worker",e),acknowledgeChunkedMessage:(e,t)=>{o.ipcRenderer.send("codex_desktop:chunked-message-ack",e,t)}');
  assert.equal(methods.connectGitWorker.channel, 'codex_desktop:connect-git-worker');
  assert.equal(methods.acknowledgeChunkedMessage.mode, 'send');
});
test('wire format preserves typed arrays, large integers and undefined values', () => {
  const input = { data: new Uint8Array([0, 1, 255]), large: 9999999999999999999n, missing: undefined, nested: [undefined, new Int16Array([-8, 30])] };
  const result = decode(JSON.parse(JSON.stringify(encode(input))));
  assert.deepEqual(result, input);
});
test('passwords are hashed and sessions reject expired credentials', t => {
  const file = path.join(temporary(t), 'settings.json');
  const auth = new Auth(file);
  auth.setPassword('test-local-password');
  assert.ok(!fs.readFileSync(file, 'utf8').includes('test-local-password'));
  assert.equal(auth.verifyPassword('test-local-password', 'test'), true);
  assert.equal(auth.verifyPassword('incorrect', 'test'), false);
  const session = auth.createSession();
  assert.equal(auth.getSession({ headers: { cookie: `c2w_session=${session.id}` } }), session);
  session.expires = 0;
  assert.equal(auth.getSession({ headers: { cookie: `c2w_session=${session.id}` } }), null);
});

test('archive replacement lets pending reads finish before releasing the old file', async t => {
  const file = path.join(temporary(t), 'old.asar');
  writeAsar(file, { 'webview/a': 'old content' });
  const reader = new AsarReader(file);
  const read = reader.readAsync('webview/a');
  reader.close();
  assert.equal((await read).toString(), 'old content');
  assert.equal(reader.fd, null);
  await assert.rejects(reader.readAsync('webview/a'), /closed/);
});
