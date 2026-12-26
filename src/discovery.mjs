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

// Read the desktop metadata once. A split installation needs a second reader
// only for the web entry and its resource fingerprint.
function inspectInstallation(root, packages) {
  const resources = path.join(root, 'resources');
  const desktopFile = path.join(resources, 'app.asar');
  if (!fs.existsSync(desktopFile)) return;
  const executable = ['ChatGPT.exe', 'Codex.exe'].map(name => path.join(root, name)).find(file => fs.existsSync(file));
  if (!executable) return;
  const desktop = new AsarReader(desktopFile);
  try {
    const { version, main } = desktop.json('package.json');
    if (typeof version !== 'string' || !version) return;
    const preloadFile = '.vite/build/preload.js';
    const source = desktop.entry(preloadFile) ? desktop.read(preloadFile).toString() : '';
    const channels = discoverChannels(source);
    const missing = ['codex_desktop:message-from-view', 'codex_desktop:connect-app-host']
      .filter(required => !channels.includes(required));
    const web = inspectWebResources(desktop, resources);
    if (!web) return;
    const actualExe = fs.realpathSync(executable);
    return {
      root: fs.realpathSync(root), resources, executable: actualExe, ...web,
      launchTarget: windowsLaunchTarget(actualExe, packages),
      version, main: String(main || '').replaceAll('\\', '/'), preloadFile,
      methods: derivePreloadMethods(source), channels, missing, compatibleStructure: !missing.length,
    };
  } finally { desktop.close(); }
}

function inspectWebResources(desktop, resources) {
  const entry = 'webview/index.html';
  const reader = desktop.entry(entry) ? desktop : new AsarReader(path.join(resources, 'webview.asar'));
  try {
    if (!reader.entry(entry) || !/<head\b[^>]*>/i.test(reader.read(entry).toString())) return;
    const sourceHeaderHash = reader.headerHash();
    const asarBytes = fs.statSync(reader.file).size;
    const fingerprint = crypto.createHash('sha256');
    if (reader !== desktop) fingerprint.update(desktop.headerHash() + ':');
    fingerprint.update('web-adapter-3:');
    fingerprint.update(sourceHeaderHash + ':' + asarBytes);
    return { asarPath: reader.file, sourceHeaderHash, asarBytes, fingerprint: fingerprint.digest('hex').slice(0, 20) };
  } finally { if (reader !== desktop) reader.close(); }
}

// Tokenize the subset of preload syntax we can recognize without executing it.
// Ignore comments, string contents and computed arguments. An alias must point
// to a single channel across the bundle, even if minification reuses names.
const ipcMethods = new Set(['send', 'sendSync', 'invoke', 'postMessage']);
const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|\S/g;
function literal(token) {
  if (!token || !['"', "'", '`'].includes(token[0])) return;
  const value = token.slice(1, -1);
  if (/^[\w:.-]+$/.test(value)) return value;
}

export function discoverChannels(source) {
  const words = (source.match(tokens) || []).filter(word => !word.startsWith('//') && !word.startsWith('/*'));
  const aliases = new Map(), argumentsSeen = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === '=' && ['var', 'const', 'let', ','].includes(words[i - 2])) {
      const value = literal(words[i + 1]);
      if (!value?.startsWith('codex_desktop:')) continue;
      const key = words[i - 1];
      if (!aliases.has(key)) aliases.set(key, new Set());
      aliases.get(key).add(value);
    }
    if (word !== 'ipcRenderer' || words[i + 1] !== '.' || !ipcMethods.has(words[i + 2])) continue;
    if (words[i + 3] === '(' && [',', ')'].includes(words[i + 5])) argumentsSeen.push(words[i + 4]);
  }
  const resolved = new Set();
  for (const argument of argumentsSeen) {
    const values = aliases.get(argument);
    if (values?.size === 1) resolved.add(values.values().next().value);
    else if (literal(argument)) resolved.add(literal(argument));
  }
  return Array.from(resolved);
}

export function derivePreloadMethods(source) {
  const methods = {};
  // Discover simple forwarding methods from the actual installed preload,
  // rather than assuming JavaScript method names equal native IPC channels.
  const direct = /([A-Za-z_$][\w$]*):(?:async )?(?:\([^)]{0,100}\)|[A-Za-z_$][\w$]*)=>\s*(?:\{|!0===|await )?\s*[A-Za-z_$][\w$]*\.ipcRenderer\.(invoke|send|sendSync)\("([^"\n]+)"/g;
  for (const match of source.matchAll(direct)) methods[match[1]] = { mode: match[2], channel: match[3] };
  return methods;
}
