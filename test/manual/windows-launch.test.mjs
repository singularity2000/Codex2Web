import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PROJECT_ROOT } from '../../src/paths.mjs';
import { temporary, removeTemporary } from '../helpers/temporary.mjs';

const run = promisify(execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function availablePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('Windows gateway survives the launcher and its kill-on-close Job without Codex CLI', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const dir = temporary(null, "independent launch 'test'");
  const port = await availablePort();
  let debugPort = await availablePort();
  while (debugPort === port) debugPort = await availablePort();
  const address = `http://127.0.0.1:${port}`;
  let cookie, csrf;
  t.after(async () => {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'gateway.json'), 'utf8'));
      const current = await (await fetch(address + '/api/health', { signal: AbortSignal.timeout(3000) })).json();
      if (current.pid !== meta.pid || current.launcher !== 'windows-independent') throw new Error('Unexpected gateway');
      const response = await fetch(address, { signal: AbortSignal.timeout(3000) });
      cookie = response.headers.get('set-cookie')?.split(';')[0] || cookie;
      const status = await (await fetch(`${address}/api/status`, { headers: { cookie }, signal: AbortSignal.timeout(15000) })).json();
      csrf = status.csrf;
      const shutdown = await fetch(`${address}/api/shutdown`, { method: 'POST', headers: { cookie, 'X-C2W-CSRF': csrf }, signal: AbortSignal.timeout(3000) });
      assert.equal(shutdown.status, 200);
      for (let i = 0; i < 40; i++) {
        try { process.kill(meta.pid, 0); } catch (error) { if (error.code === 'ESRCH') break; throw error; }
        if (i === 39) throw new Error('Independent gateway did not stop');
        await wait(100);
      }
    } catch (error) {
      if (fs.existsSync(path.join(dir, 'gateway.json'))) throw error;
    }
    await removeTemporary(dir);
  });
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(PROJECT_ROOT, 'test', 'manual', 'helpers', 'job-owner.ps1'), '-ProjectDirectory', PROJECT_ROOT, '-DataDirectory', dir, '-Port', String(port), '-DebugPort', String(debugPort)],
  { encoding: 'utf8', windowsHide: true, timeout: 40000 });
  // At this point the owner has exited and its Job handle has been closed.
  await wait(500);
  const health = await (await fetch(`${address}/api/health`, { signal: AbortSignal.timeout(3000) })).json();
  assert.equal(health.application, 'codex2web');
  assert.equal(health.launcher, 'windows-independent');
  assert.ok(health.pid > 0);
  const firstPid = health.pid;
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'gateway.json'), 'utf8')).pid, firstPid);
  t.diagnostic('Independent gateway responded after owner exit, PID ' + firstPid);
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(PROJECT_ROOT, 'scripts', 'start.ps1'), '-NoBrowser', '-DataDirectory', dir, '-Port', String(port), '-DebugPort', String(debugPort)],
  { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.equal((await (await fetch(`${address}/api/health`)).json()).pid, firstPid, 'opening the same launcher must reuse the live gateway');
});
