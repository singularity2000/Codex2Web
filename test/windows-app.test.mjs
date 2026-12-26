import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { windowsLaunchTarget } from '../src/windows-app.mjs';
import { AppLifecycle } from '../src/app-lifecycle.mjs';

const pkg = { root: 'D:/WindowsApps/OpenAI.Codex_123', family: 'OpenAI.Codex_abc', id: 'App',
  executable: 'app/ChatGPT.exe', aliases: ['chatgpt-desktop.exe'] };
const executable = path.win32.join(pkg.root, pkg.executable);
const local = 'C:/Users/测试/AppData/Local';
const alias = path.win32.join(local, 'Microsoft', 'WindowsApps', pkg.family, pkg.aliases[0]);
const appId = pkg.family + '!App';
const flags = ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=19441'];
const ready = { debugPort: 19441, listRunning: async () => [], launch: assert.fail, activate: assert.fail };

test('Store launch uses the package-specific alias and still identifies the real running executable', async () => {
  const launchTarget = windowsLaunchTarget(executable, [pkg], local, file => {
    assert.equal(file, alias);
    return executable.toLowerCase();
  });
  assert.deepEqual(launchTarget, { kind: 'package-alias', alias, appId });
  const app = () => ({ executable, launchTarget });
  const lifecycle = new AppLifecycle(app, { ...ready, launch: async (file, args) => {
    assert.equal(file, alias);
    assert.deepEqual(args, flags);
    return 456;
  } });
  assert.equal((await lifecycle.start()).pid, 456);
  const running = new AppLifecycle(app, { ...ready, listRunning: async () => [{ Id: 456, Path: executable }] });
  assert.equal((await running.start()).state, 'needs-close');
});

test('missing, stale and disabled aliases use registered activation with the same arguments', async () => {
  for (const readLink of [() => { throw new Error('disabled'); }, () => 'D:/Other/ChatGPT.exe', () => executable]) {
    const launchTarget = windowsLaunchTarget(executable, [pkg], local, readLink);
    const lifecycle = new AppLifecycle(() => ({ executable, launchTarget }), {
      ...ready,
      launch: async file => {
        assert.equal(file, alias);
        throw Object.assign(new Error('unavailable'), { code: 'EACCES' });
      },
      activate: async (id, args) => {
        assert.equal(id, appId);
        assert.deepEqual(args, flags);
        return 457;
      },
    });
    assert.equal((await lifecycle.start()).pid, 457);
  }
  const old = { ...pkg, executable: 'app/Codex.exe', aliases: [] };
  const target = windowsLaunchTarget(path.win32.join(old.root, old.executable), [old], local);
  assert.deepEqual(target, { kind: 'package-id', appId });
});

test('an unmatched WindowsApps path or failed package activation never launches a bare packaged EXE', async () => {
  const unmatched = windowsLaunchTarget(executable, [{ ...pkg, root: pkg.root + '4' }], local);
  assert.equal(unmatched.kind, 'unregistered');
  await assert.rejects(new AppLifecycle(() => ({ executable, launchTarget: unmatched }), ready).start(), /注册信息/);
  const launchTarget = { kind: 'package-id', appId };
  const failed = new AppLifecycle(() => ({ executable, launchTarget }), {
    ...ready, activate: async () => { throw new Error('activation failed'); },
  });
  await assert.rejects(failed.start(), /未能激活/);
  assert.deepEqual(windowsLaunchTarget('C:/Programs/Codex/Codex.exe', []), { kind: 'executable' });
});
