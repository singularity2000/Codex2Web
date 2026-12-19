import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverChannels } from '../src/discovery.mjs';

test('recognizes called IPC aliases only, including mixed preload versions', () => {
  const source = 'const a="codex_desktop:unused",b="codex_desktop:message-from-view",c="codex_desktop:connect-app-host";r.ipcRenderer.invoke(b,e);r.ipcRenderer.postMessage(c,void 0,[t]);r.ipcRenderer.send("legacy",e);';
  assert.deepEqual(discoverChannels(source), ['codex_desktop:message-from-view','codex_desktop:connect-app-host','legacy']);
  assert.deepEqual(discoverChannels('const a="codex_desktop:unused";r.ipcRenderer.invoke(a.x,e)'), []);
});
