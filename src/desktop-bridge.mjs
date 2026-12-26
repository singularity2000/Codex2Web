import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PROJECT_ROOT } from './paths.mjs';
import { CdpClient, listTargets } from './cdp.mjs';
import { decode } from './wire.mjs';

export class DesktopBridge extends EventEmitter {
  constructor({ port = 9222, targetFilter } = {}) {
    super();
    this.port = port;
    this.targetFilter = targetFilter || (target => target.type === 'page' && /^app:\/\/-\/index\.html(?:\?|$)/.test(target.url));
    this.state = 'disconnected';
    this.diagnostics = [];
  }
  log(level, message) {
    const last = this.diagnostics.at(-1);
    if (last?.level === level && last.message === String(message).slice(0, 1200) && Date.now() - Date.parse(last.at) < 60000) return;
    this.diagnostics.push({ at: new Date().toISOString(), level, message: String(message).slice(0, 1200) });
    if (this.diagnostics.length > 30) this.diagnostics.shift();
    this.emit('diagnostic', this.diagnostics.at(-1));
  }
  async connect() {
    if (this.state === 'stopped') return;
    if (this.connecting) return this.connecting;
    if (this.state === 'ready') return this.snapshot;
    this.connecting = this.attach().finally(() => { this.connecting = null; });
    return this.connecting;
  }
  async attach() {
    this.state = 'connecting';
    let targets;
    try { targets = await listTargets(this.port); }
    catch {
      if (this.state === 'stopped') return;
      this.state = 'needs-setup';
      this.log('info', `尚未连接 App，请在启动中心按“你的下一步”操作（本地端口 ${this.port}）。`);
      return null;
    }
    for (const target of targets.filter(this.targetFilter)) {
      if (this.state === 'stopped') return;
      const url = new URL(target.webSocketDebuggerUrl);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) continue;
      const client = new CdpClient(url.href);
      try {
        await client.connect();
        await client.command('Runtime.enable');
        if (!await client.evaluate('Boolean(globalThis.electronBridge)')) { client.close(); continue; }
        await client.command('Runtime.addBinding', { name: '__codex2webTransport' });
        client.on('Runtime.bindingCalled', event => {
          if (event.name !== '__codex2webTransport') return;
          try { this.emit('event', JSON.parse(event.payload)); } catch { this.log('error', 'App 发送了无法识别的桥接数据'); }
        });
        // A renderer reload can replace the main world without closing CDP.
        client.on('Runtime.executionContextsCleared', () => {
          if (this.client === client) client.close();
        });
        client.on('disconnected', () => {
          if (this.client !== client) return;
          this.client = null; this.state = 'disconnected'; this.emit('reset');
        });
        if (this.state === 'stopped') { client.close(); return; }
        this.snapshot = decode(await client.evaluate(fs.readFileSync(path.join(PROJECT_ROOT, 'src', 'renderer-agent.js'), 'utf8')));
        if (this.state === 'stopped') { client.close(); return; }
        this.client = client;
        this.state = 'ready';
        this.log('info', `已直接连接正在运行的 Codex ${this.snapshot.version || ''}`);
        this.emit('ready');
        return this.snapshot;
      } catch (error) { client.close(); this.log('error', error.message); }
    }
    if (this.state === 'stopped') return;
    this.state = 'needs-setup';
    this.log('error', '本地调试端口可访问，但没有找到 Codex 主界面。');
    return null;
  }
  request(operation, args = []) {
    if (this.state !== 'ready' || !this.client) return Promise.reject(new Error('Codex 尚未连接；请先完成本地调试接口设置。'));
    const allowed = ['call', 'connect', 'send', 'sendBatch', 'closePort', 'closeClient', 'bootstrap', 'inspect'];
    if (!allowed.includes(operation)) return Promise.reject(new Error('Unsupported bridge operation'));
    return this.client.evaluate(`globalThis.__codex2webAgent[${JSON.stringify(operation)}](...${JSON.stringify(args)})`);
  }
  closeClient(id) { if (this.state === 'ready') void this.request('closeClient', [id]).catch(() => {}); }
  async stop() {
    const client = this.client;
    this.client = null; this.state = 'stopped';
    if (client) { await client.evaluate('globalThis.__codex2webAgent?.stop()').catch(() => {}); client.close(); }
  }
}
