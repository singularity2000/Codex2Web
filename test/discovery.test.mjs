import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { discoverApp, discoverChannels } from '../src/discovery.mjs';
import { writeAsar } from './helpers/asar-fixture.mjs';
import { temporary } from './helpers/temporary.mjs';

const metadata = {
  'package.json': JSON.stringify({ version: '1.0', main: 'main.js' }),
  '.vite/build/preload.js': 'const a="codex_desktop:message-from-view",b="codex_desktop:connect-app-host";r.ipcRenderer.invoke(a,e);r.ipcRenderer.postMessage(b,void 0,[t]);',
};
const ui = { 'webview/index.html': '<html><head></head></html>' };

test('discovery follows single and split resources and detects updates to either archive', t => {
  const root = temporary(t, 'discovery');
  const main = path.join(root, 'app', 'resources', 'app.asar');
  const web = path.join(root, 'app', 'resources', 'webview.asar');
  const inspect = () => discoverApp(root, { running: [], packages: [] });
  writeAsar(main, { ...metadata, ...ui });
  fs.writeFileSync(path.join(root, 'app', 'ChatGPT.exe'), 'fixture');
  const single = inspect();
  assert.equal(single.asarPath, main);
  assert.equal(single.launchTarget.kind, 'executable');
  writeAsar(main, metadata);
  writeAsar(web, ui);
  const split = inspect();
  assert.equal(split.asarPath, web);
  assert.deepEqual(split.missing, []);
  assert.equal(split.version, '1.0');
  assert.notEqual(single.fingerprint, split.fingerprint);
  writeAsar(main, { ...metadata, 'package.json': JSON.stringify({ version: '2.0' }) });
  const updated = inspect();
  assert.equal(updated.version, '2.0');
  assert.notEqual(updated.fingerprint, split.fingerprint);
  writeAsar(web, { ...ui, 'webview/assets/test.js': '/* new */' });
  assert.notEqual(inspect().fingerprint, updated.fingerprint);
});

test('channel detection supports old literals and ignores unused and conflicting bindings', () => {
  const source = 'let x="codex_desktop:unused",y="codex_desktop:one";r.ipcRenderer.invoke(y,v);r.ipcRenderer.send("legacy");';
  assert.deepEqual(discoverChannels(source), ['codex_desktop:one', 'legacy']);
  assert.deepEqual(discoverChannels(source + '{const y="codex_desktop:two";r.ipcRenderer.send(y.x)}'), ['legacy']);
});

test('missing or corrupt webviews fail clearly and a missing channel is marked incompatible', t => {
  const root = temporary(t, 'invalid');
  const main = path.join(root, 'resources', 'app.asar');
  const web = path.join(root, 'resources', 'webview.asar');
  const inspect = () => discoverApp(root, { running: [], packages: [] });
  writeAsar(main, metadata); fs.writeFileSync(path.join(root, 'Codex.exe'), 'fixture');
  assert.throws(inspect, /资源不完整/);
  fs.writeFileSync(web, 'broken');
  assert.throws(inspect, /资源不完整/);
  writeAsar(web, { 'webview/other.html': '<html></html>' });
  assert.throws(inspect, /资源不完整/);
  writeAsar(web, { 'webview/index.html': 'invalid entry' });
  assert.throws(inspect, /资源不完整/);
  writeAsar(web, ui); writeAsar(main, { ...metadata, '.vite/build/preload.js': '' });
  assert.equal(inspect().compatibleStructure, false);
  assert.equal(inspect().missing.length, 2);
});

test('preload scanner ignores commented calls, quoted examples and computed channels', () => {
  const source = [
    '/* x.ipcRenderer.send("comment") */ const $ipc = "codex_desktop:real";',
    'const sample = \'x.ipcRenderer.invoke("example")\'; // x.ipcRenderer.send("ignored")',
    'x.ipcRenderer.sendSync($ipc + suffix); x.ipcRenderer.postMessage(/* tag */ $ipc, null);',
    'x.ipcRenderer.invoke(`codex_desktop:static`); x.ipcRenderer.send($ipc);',
  ].join('\n');
  assert.deepEqual(discoverChannels(source), ['codex_desktop:real', 'codex_desktop:static']);
});
