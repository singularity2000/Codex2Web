import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { activatePackage } from './windows-app.mjs';

const run = promisify(execFile);
export async function runningProcesses({ names = ['ChatGPT', 'Codex'], execute = run, platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  if (!names.length || names.some(name => !/^[A-Za-z0-9_-]+$/.test(name))) throw new Error('无效的进程名称。');
  // Get-Process -Name reports a non-terminating error when the App is closed.
  // Filtering a successful enumeration makes "no matching process" a normal []
  // while genuine PowerShell failures still prevent launching another App.
  const filter = names.map(name => `'${name}'`).join(',');
  try {
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $matches = @(Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -in @(${filter}) -and $_.Path } | Select-Object Id,Path); ConvertTo-Json -InputObject $matches -Compress`],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    const values = JSON.parse(stdout.trim());
    if (!Array.isArray(values) || values.some(value => !value || !Number.isInteger(value.Id) || typeof value.Path !== 'string')) {
      throw new Error('进程列表格式无效');
    }
    return values;
  } catch (error) {
    throw new Error('无法检查 Codex App 是否运行，已暂停启动以避免重复打开。请稍后重试；仍失败时关闭并重新打开网关。', { cause: error });
  }
}
async function launchDetached(executable, args) {
  // This is the user's interactive App, not a hidden alternative runtime.
  const child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: false });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
  return child.pid;
}

export class AppLifecycle {
  constructor(getApp, { debugPort = 9222, listRunning = runningProcesses, launch = launchDetached, activate = activatePackage } = {}) {
    this.getApp = getApp;
    this.debugPort = debugPort;
    this.listRunning = listRunning;
    this.launch = launch;
    this.activate = activate;
  }
  async status(force = false) {
    if (!force && this.cached && Date.now() - this.checkedAt < 5000) return this.cached;
    const app = this.getApp();
    if (!app?.executable) return { running: false, available: false, starting: false };
    const directory = path.dirname(app.executable).toLowerCase();
    const running = (await this.listRunning()).some(p => p.Path && path.dirname(p.Path).toLowerCase() === directory);
    this.checkedAt = Date.now();
    this.cached = { running, available: true, starting: Boolean(this.starting) || Date.now() - (this.launchedAt || 0) < 20000 };
    return this.cached;
  }
  async start() {
    if (this.starting) return this.starting;
    this.starting = this.startSafely().finally(() => { this.starting = null; this.cached = null; });
    return this.starting;
  }
  async startSafely() {
    const app = this.getApp();
    const status = await this.status(true);
    if (Date.now() - (this.launchedAt || 0) < 20000) return { state: 'starting', message: 'Codex App 正在启动，请稍候，无需重复点击。' };
    if (status.running) return { state: 'needs-close', message: 'Codex App 仍在运行。任务结束后完全退出 App，再点“启动并连接”。' };
    if (!status.available) throw new Error('找不到已安装的 Codex App。');
    if (this.getApp()?.executable !== app.executable) throw new Error('Codex 安装已变化，请重新检测。');
    const pid = await this.launchApp(app, [
      '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${this.debugPort}`,
    ]);
    this.launchedAt = Date.now();
    return { state: 'starting', pid, message: '正在启动 Codex App…' };
  }
  async launchApp({ executable, launchTarget }, args) {
    if (!launchTarget || launchTarget.kind === 'executable') return this.launch(executable, args);
    if (!launchTarget.appId) throw new Error('无法确认 Codex 的 Windows 应用注册信息，请检查安装状态后重新检测。');
    if (launchTarget.alias) {
      try { return await this.launch(launchTarget.alias, args); }
      catch (error) {
        // Retry only if Windows rejected the alias before creating a process.
        if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error;
      }
    }
    try { return await this.activate(launchTarget.appId, args); }
    catch (cause) { throw new Error('Windows 未能激活 Codex，请检查应用执行别名或修复应用注册后重试。', { cause }); }
  }
}
