import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { windowsInstallations, windowsLaunchTarget } from './windows-app.mjs';
import { AsarReader } from './asar.mjs';

export function discoverApp(explicit, installations = windowsInstallations()) {
  const candidates = [explicit, process.env.CODEX2WEB_APP_PATH,
    ...installations.running.map(file => path.dirname(file)), ...installations.packages.map(pkg => pkg.root)];
  if (process.platform === 'win32') candidates.push(path.join(process.env.LOCALAPPDATA || os.homedir(), 'Programs', 'Codex'));
  const roots = new Set(candidates.filter(Boolean).flatMap(dir => [dir, path.join(dir, 'app'), path.dirname(dir)]));
  let invalid;
  for (const root of roots) {
    try {
      const app = inspectInstallation(root, installations.packages);
      if (app) {
        app.running = installations.running.some(file => path.dirname(file).toLowerCase() === app.root.toLowerCase());
        return app;
      }
      if (fs.existsSync(path.join(root, 'resources', 'app.asar'))) invalid = true;
    } catch (error) { invalid = error; }
  }
  if (invalid) throw new Error('Codex 安装资源不完整或无法读取，请等待更新完成后重新检测。', { cause: invalid });
  throw new Error('找不到可用的 Codex 桌面安装包。可用 --app 指定包含 resources/app.asar 的安装目录。');
}

// Split archive and IPC alias support adapted from Wynn Zeng (Crepusveniet), PR #1.
function inspectInstallation(root, packages) {
  const resources = path.join(root, 'resources');
  const mainPath = path.join(resources, 'app.asar');
  if (!fs.existsSync(mainPath)) return;
  const executable = ['ChatGPT.exe', 'Codex.exe'].map(name => path.join(root, name)).find(file => fs.existsSync(file));
  if (!executable) return;
  const metadata = new AsarReader(mainPath);
  let archive = metadata;
  try {
    if (!metadata.entry('webview/index.html')) {
      const webPath = path.join(resources, 'webview.asar');
      if (!fs.existsSync(webPath)) return;
      archive = new AsarReader(webPath);
      if (!archive.entry('webview/index.html')) return;
    }
    if (!/<head\b[^>]*>/i.test(archive.read('webview/index.html').toString('utf8'))) return;
    const pkg = metadata.json('package.json');
    if (typeof pkg.version !== 'string' || !pkg.version) return;
    const preloadFile = '.vite/build/preload.js';
    const preload = metadata.entry(preloadFile) ? metadata.read(preloadFile).toString('utf8') : '';
    const channels = discoverChannels(preload);
    const required = ['codex_desktop:message-from-view', 'codex_desktop:connect-app-host'];
    const sourceHeaderHash = archive.headerHash();
    const asarBytes = fs.statSync(archive.file).size;
    const fingerprint = crypto.createHash('sha256');
    if (archive !== metadata) fingerprint.update(metadata.headerHash() + ':');
    fingerprint.update('web-adapter-3:');
    fingerprint.update(sourceHeaderHash + ':' + asarBytes);
    const actualExe = fs.realpathSync(executable);
    return {
      root: fs.realpathSync(root), resources, asarPath: archive.file, executable: actualExe,
      launchTarget: windowsLaunchTarget(actualExe, packages),
      version: String(pkg.version), main: String(pkg.main || '').replaceAll('\\', '/'), preloadFile,
      methods: derivePreloadMethods(preload), channels, missing: required.filter(channel => !channels.includes(channel)),
      fingerprint: fingerprint.digest('hex').slice(0, 20), sourceHeaderHash, asarBytes, compatibleStructure: required.every(channel => channels.includes(channel)),
    };
  } finally {
    if (archive !== metadata) archive.close();
    metadata.close();
  }
}

// Track literal channels and unambiguous bindings actually used by IPC calls.
export function discoverChannels(source) {
  const bindings = new Map();
  for (const [, name, channel] of source.matchAll(/(?:\b(?:const|let|var)\s+|,\s*)([\w$]+)\s*=\s*["'](codex_desktop:[\w:-]+)["']/g)) {
    bindings.set(name, bindings.has(name) && bindings.get(name) !== channel ? null : channel);
  }
  const channels = new Set();
  const calls = /\bipcRenderer\.(?:invoke|send|sendSync|postMessage)\(\s*(?:["']([^"'\n]+)["']|([\w$]+))\s*(?=[,)])/g;
  for (const [, literal, name] of source.matchAll(calls)) {
    const channel = literal || bindings.get(name);
    if (channel) channels.add(channel);
  }
  return [...channels];
}

export function derivePreloadMethods(source) {
  const methods = {};
  // Discover simple forwarding methods from the actual installed preload,
  // rather than assuming JavaScript method names equal native IPC channels.
  const direct = /([A-Za-z_$][\w$]*):(?:async )?(?:\([^)]{0,100}\)|[A-Za-z_$][\w$]*)=>\s*(?:\{|!0===|await )?\s*[A-Za-z_$][\w$]*\.ipcRenderer\.(invoke|send|sendSync)\("([^"\n]+)"/g;
  for (const match of source.matchAll(direct)) methods[match[1]] = { mode: match[2], channel: match[3] };
  return methods;
}
