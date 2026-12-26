import fs from 'node:fs';
import path from 'node:path';
import { AsarReader } from './asar.mjs';
import { inspectAdapters } from './mobile-assets.mjs';
import { discoverApp } from './discovery.mjs';
import { startGateway } from './server.mjs';
import { DATA_ROOT } from './paths.mjs';

const args = process.argv.slice(2);
const command = args[0] || 'start';
const value = key => { const index = args.indexOf(key); return index >= 0 ? args[index + 1] : undefined; };
try {
  if (command === 'doctor') {
    const app = discoverApp(value('--app'));
    const reader = new AsarReader(app.asarPath);
    let adapters;
    try { adapters = inspectAdapters(reader); } finally { reader.close(); }
    const blocked = !app.compatibleStructure || app.launchTarget.kind === 'unregistered';
    console.log(JSON.stringify({ status: blocked ? 'blocked' : adapters.limited.length ? 'limited' : 'ok', adapters, app: { version: app.version, path: app.root, fingerprint: app.fingerprint, compatibleStructure: app.compatibleStructure, missing: app.missing,
      webArchive: path.basename(app.asarPath), launch: app.launchTarget.kind, appId: app.launchTarget.appId },
      architecture: 'attach-to-running-app', dependencies: 'Node.js only', runtimeCopy: false, settings: path.join(DATA_ROOT, 'settings.json') }, null, 2));
    if (blocked) process.exitCode = 1;
  } else if (command === 'start') {
    const port = Number(value('--port') || 4237);
    const cdpPort = Number(value('--cdp-port') || 9222);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1–65535 之间');
    if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535 || cdpPort === port) throw new Error('调试端口必须有效且不同于网关端口');
    const lan = args.includes('--lan') ? true : args.includes('--local') ? false : undefined;
    const gateway = await startGateway({ port, cdpPort, lan, appPath: value('--app'), onStop: () => process.exit(0) });
    console.log(`Codex2Web 已启动：${gateway.address}\n直接连接 Codex App，未复制桌面运行时。\n按 Ctrl+C 停止网关，App 继续运行。`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void gateway.stop());
    gateway.bridge.on('diagnostic', item => {
      fs.mkdirSync(DATA_ROOT, { recursive: true });
      const file = path.join(DATA_ROOT, 'gateway.log');
      if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, `${file}.old`);
      fs.appendFileSync(file, `${item.at} ${item.level} ${item.message}\n`);
    });
  } else {
    console.log('使用：node src/cli.mjs start [--lan] [--port 4237] [--cdp-port 9222] [--app 路径]\n诊断：node src/cli.mjs doctor');
  }
} catch (error) {
  if (command === 'doctor') console.log(JSON.stringify({ status: 'blocked', error: error.message }));
  else console.error(`Codex2Web：${error.message}`);
  process.exitCode = 1;
}
