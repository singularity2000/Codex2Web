import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createGzip, gunzip, constants } from 'node:zlib';
import { promisify } from 'node:util';
import { Auth, isLoopback } from './auth.mjs';
import { readWebAsset } from './mobile-assets.mjs';
import { AsarReader } from './asar.mjs';
import { DesktopBridge } from './desktop-bridge.mjs';
import { AppLifecycle } from './app-lifecycle.mjs';
import { discoverApp } from './discovery.mjs';
import { refreshInstallations } from './windows-app.mjs';
import { PROJECT_ROOT, DATA_ROOT } from './paths.mjs';
import { encode } from './wire.mjs';
import { networkAccess } from './network.mjs';
import { ResourceCache, contentEncoding, pack, sendResource, workspaceHtml } from './assets.mjs';
import { upgradeSocket } from './websocket.mjs';
import { StorageInventory } from './storage.mjs';
import { extractStartupIcon, fallbackIcon } from './icon.mjs';

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
const clientPattern = /^[a-f0-9-]{36}$/;
function connectionArgs(clientId, { portId, kind, second, hostId, generation }) {
  if (kind === undefined) return [clientId, portId];
  if (kind === 'worker' && typeof second === 'string' && clientPattern.test(second) && second !== portId) {
    return [clientId, portId, { kind, second }];
  }
  if (kind === 'manager' && typeof hostId === 'string' && hostId.length <= 512 &&
      (typeof generation === 'string' || Number.isFinite(generation))) {
    return [clientId, portId, { kind, hostId, generation }];
  }
  throw new Error('Invalid desktop connection');
}
const unzip = promisify(gunzip);
const { version } = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));

async function readBody(req, max = 8 * 1024 * 1024) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes > max) throw new Error('请求超过大小限制'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
const readJson = async req => {
  let data = await readBody(req, 32 * 1024 * 1024);
  if (req.headers['content-encoding'] === 'gzip') data = await unzip(data, { maxOutputLength: 32 * 1024 * 1024 });
  else if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') throw new Error('Unsupported request encoding');
  return JSON.parse(data.toString('utf8'));
};

export async function startGateway(options = {}) {
  // Bring up diagnostics before asking Windows for the installed package.
  let app = options.app;
  let archive = app && new AsarReader(app.asarPath);
  let discoveryError = '', checkedAt = 0;
  const scanning = new AbortController();
  const discover = options.discover || (async () => discoverApp(options.appPath, await refreshInstallations(scanning.signal)));
  const dataRoot = options.dataRoot || DATA_ROOT;
  const metadataFile = options.metadataFile || path.join(dataRoot, 'gateway.json');
  const auth = new Auth(options.settingsFile || path.join(dataRoot, 'settings.json'));
  const bridge = options.bridge || new DesktopBridge({ port: options.cdpPort || 9222 });
  const lifecycle = options.lifecycle || new AppLifecycle(() => app, { debugPort: options.cdpPort || 9222 });
  const clients = new Map();
  const port = options.port ?? 4237;
  let lan = Boolean((options.lan ?? auth.settings.network?.lan) && auth.settings.password);
  const listenHost = lan ? '::' : '127.0.0.1';
  let networkChanging = false;
  let networkError = '';
  let stopping = false;
  const assets = new ResourceCache();
  const inventory = new StorageInventory({ dataRoot, webRoot: path.join(PROJECT_ROOT, 'web'), settingsFile: auth.file, metadataFile, archive: () => archive, cache: assets });
  let cacheVersion = '1', warmGeneration = 0;
  try {
    const saved = JSON.parse(fs.readFileSync(metadataFile, 'utf8')).cacheVersion;
    if (typeof saved === 'string' && /^[a-f0-9]{1,24}$/.test(saved)) cacheVersion = saved;
  } catch { /* Metadata from a prior run is optional. */ }
  let gatewayMetadata, cacheClearing = false;

  function json(res, value, status = 200) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(value)); }
  function push(client, message) {
    if (client.socket) { client.socket.send(message); return; }
    if (!client.response || client.response.destroyed) return;
    if (client.response.writableLength + (client.stream?.writableLength || 0) > 8 * 1024 * 1024) { client.response.destroy(); return; }
    (client.stream || client.response).write(`data: ${JSON.stringify(message)}\n\n`);
  }
  function requireClient(id, session) {
    const client = clients.get(id);
    if (!clientPattern.test(id || '') || !client || client.sessionId !== session.id) throw new Error('网页连接已失效，请刷新。');
    return client;
  }
  function dispose(id) {
    const client = clients.get(id); if (!client) return;
    clearTimeout(client.timer); const response = client.response; client.response = null; response?.end();
    client.stream?.destroy();
    clients.delete(id); client.socket?.close(); bridge.closeClient(id);
  }
  function expireClients() {
    const now = Date.now();
    for (const [id, session] of auth.sessions) if (session.expires <= now) auth.sessions.delete(id);
    for (const [id, client] of clients) if (!auth.sessions.has(client.sessionId)) dispose(id);
  }
  function access(req) {
    const url = new URL(req.url, `http://${req.headers.host || ''}`);
    const { hosts, addresses } = networkAccess(server.address().port, options.networkInterfaces?.());
    if (!hosts.has(url.hostname.toLowerCase())) throw new Error('不允许的访问地址');
    if (req.headers.origin && req.headers.origin !== url.origin) throw new Error('跨站请求已拒绝');
    return { url, addresses };
  }
  async function native(body, client, bytes = Buffer.byteLength(JSON.stringify(body))) {
    const permitted = { call: ['call', [client.id, body.method, body.args]], connect: ['connect', null],
      send: ['send', [client.id, body.portId, body.data]], 'send-batch': ['sendBatch', [client.id, body.portId, body.data]], close: ['closePort', [client.id, body.portId]] };
    const entry = permitted[body.operation];
    if (!Object.hasOwn(permitted, body.operation) || client.pending >= 512 || client.pendingBytes + bytes > 16 * 1024 * 1024) throw new Error(Object.hasOwn(permitted, body.operation) ? '操作积压，请检查网络后重新连接。' : 'Unsupported operation');
    if (body.operation !== 'call' && !clientPattern.test(body.portId || '')) throw new Error('Invalid port');
    if (body.operation === 'connect') entry[1] = connectionArgs(client.id, body);
    if (body.operation === 'send-batch' && (!Array.isArray(body.data) || !body.data.length || body.data.length > 64)) throw new Error('Invalid message batch');
    client.pending++; client.pendingBytes += bytes; client.metrics.requests++;
    const received = performance.now();
    const run = async () => {
      if (!clients.has(client.id)) throw new Error('网页连接已关闭，操作未转发。');
      const started = performance.now();
      client.metrics.lastQueueMs = started - received;
      if (Number.isFinite(body.queuedMs)) client.metrics.lastBrowserQueueMs = Math.max(0, Math.min(body.queuedMs, 3600000));
      try { return await bridge.request(...entry); }
      finally { client.metrics.lastBridgeMs = performance.now() - started; }
    };
    try {
      if (body.operation === 'call') return await run();
      let queue = client.portQueues.get(body.portId);
      if (!queue) { queue = { tail: Promise.resolve(), failed: null, pending: 0 }; client.portQueues.set(body.portId, queue); }
      queue.pending++;
      const result = queue.tail.then(() => { if (queue.failed) throw queue.failed; return run(); });
      queue.tail = result.catch(error => { queue.failed = error; });
      try { return await result; }
      finally { queue.pending--; if (!queue.pending && client.portQueues.get(body.portId) === queue) client.portQueues.delete(body.portId); }
    } finally { client.pending--; client.pendingBytes -= bytes; }
  }
  bridge.on('event', message => {
    if (message.clientId) { const client = clients.get(message.clientId); if (client) push(client, message); }
    else for (const client of clients.values()) push(client, message);
  });

  let connecting;
  const mismatch = () => bridge.state === 'ready' && bridge.snapshot?.version && bridge.snapshot.version !== app?.version;
  function connect(force = false) {
    if (stopping || (!force && bridge.state === 'ready' && !mismatch() && app)) return;
    if (!connecting) connecting = refreshAndConnect(force).finally(() => { connecting = null; });
    return connecting;
  }
  function retry() { connect()?.catch(error => bridge.log('error', error.message)); }
  async function refreshAndConnect(force) {
    // A closed desktop should not cause a PowerShell launch on every HTTP poll.
    if (!options.app && (!app || force || bridge.state === 'disconnected' || mismatch() || Date.now() - checkedAt > 60000)) {
      try {
        const current = await discover();
        if (stopping) return;
        if (current.missing?.length) throw new Error('当前 Codex 缺少必要的通信接口，请检查兼容性。');
        const changed = current.fingerprint !== app?.fingerprint || current.asarPath !== app?.asarPath;
        if (changed) {
          const replacement = new AsarReader(current.asarPath);
          archive?.close(); archive = replacement;
          assets.clear(); inventory.invalidate(); warmGeneration++;
        }
        app = current; checkedAt = Date.now(); discoveryError = '';
        if (changed) void warmAssets();
      } catch (error) {
        if (stopping) return;
        discoveryError = error.message;
        bridge.log('error', discoveryError);
        return;
      }
    }
    if (bridge.state !== 'ready') await bridge.connect();
  }
  bridge.on('reset', () => {
    for (const client of clients.values()) push(client, { type: 'reset', reason: 'App connection changed' });
    if (!stopping) setTimeout(retry, 400).unref();
  });
  async function warmAssets() {
    const reader = archive, fingerprint = app.fingerprint;
    const generation = warmGeneration;
    try {
      const html = (await reader.readAsync('webview/index.html')).toString('utf8');
      const entries = new Set();
      for (const match of html.matchAll(/(?:src|href)=["']([^"']+\.(?:js|css)(?:\?[^"']*)?)["']/g)) {
        const url = new URL(match[1], 'http://assets.local/');
        if (url.origin !== 'http://assets.local') continue;
        const entry = `webview/${decodeURIComponent(url.pathname.slice(1))}`;
        if (reader.entry(entry)) entries.add(entry);
      }
      for (const entry of [...entries].slice(0, 6)) {
        if (fingerprint !== app.fingerprint || stopping || generation !== warmGeneration) break;
        for (const encoding of ['gzip', 'br']) {
          if (generation !== warmGeneration || stopping) break;
          await assets.get(`${fingerprint}:${entry}`, () => readWebAsset(reader, entry), encoding);
        }
      }
    } catch (error) { if (!stopping) bridge.log('info', `资源预热未完成，将按需加载：${error.message}`); }
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: https://cdn.plaid.com https://persistent.oaistatic.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https: wss:; frame-src 'self' blob: https:; worker-src 'self' blob:; media-src 'self' blob: data: https:; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'");
    try {
      let url, addresses;
      try { ({ url, addresses } = access(req)); }
      catch (error) { return json(res, { error: error.message }, 403); }
      const local = isLoopback(req.socket.remoteAddress);
      let session = auth.getSession(req);
      if (!session && local && req.method === 'GET' && url.pathname === '/') {
        session = auth.createSession(true); res.setHeader('Set-Cookie', auth.cookie(session));
      }
      if (url.pathname === '/api/health') return json(res, { application: 'codex2web', version, state: bridge.state, ...(local ? { pid: process.pid, launcher: process.env.CODEX2WEB_LAUNCHER || 'direct' } : {}) });
      if (url.pathname === '/api/login' && req.method === 'POST') {
        const { password, remember, deviceName } = await readJson(req);
        if (!auth.verifyPassword(password, req.socket.remoteAddress)) return json(res, { error: auth.settings.password ? '访问密码不正确' : '请先在主电脑设置访问密码' }, 401);
        if (session && !session.local) { auth.logout(session); expireClients(); }
        session = auth.createSession(local, remember, deviceName); res.setHeader('Set-Cookie', auth.cookie(session)); return json(res, { ok: true });
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': mime['.html'], 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(path.join(PROJECT_ROOT, 'web', session ? 'index.html' : 'login.html')));
      }
      if (['/dashboard.js', '/dashboard.css', '/theme.js', '/i18n.js', '/bridge.js', '/recovery.js', '/mobile.js', '/mobile.css'].includes(url.pathname)) {
        const file = path.join(PROJECT_ROOT, 'web', path.basename(url.pathname));
        const value = await assets.get(`gateway:${version}:${url.pathname}`, () => fs.promises.readFile(file), contentEncoding(req.headers['accept-encoding']));
        return sendResource(req, res, value, mime[path.extname(file)], url.searchParams.get('v') === version ? 'private, max-age=31536000, immutable' : 'private, no-cache');
      }
      if (url.pathname === '/favicon.svg' && req.method === 'GET') {
        const reader = archive;
        const key = (app?.fingerprint || 'default') + ':favicon';
        const read = async () => reader && extractStartupIcon((await reader.readAsync('webview/index.html')).toString('utf8')) || fallbackIcon;
        const value = await assets.get(key, read, contentEncoding(req.headers['accept-encoding']));
        return sendResource(req, res, value, mime['.svg'], 'private, no-cache');
      }
      if (!session && req.method === 'GET' && ['/codex/', '/codex/index.html'].includes(url.pathname)) {
        res.writeHead(302, { Location: '/' }); return res.end();
      }
      if (!session) return json(res, { error: '请先连接本设备' }, 401);
      if (req.method !== 'GET' && req.headers['x-c2w-csrf'] !== session.csrf) return json(res, { error: '访问授权已失效，请刷新页面。' }, 403);
      if (url.pathname === '/api/storage' && req.method === 'GET') {
        const data = { ...(await inventory.snapshot(url.searchParams.get('refresh') === '1')), local: local && session.local };
        const value = await pack(Buffer.from(JSON.stringify(data)), contentEncoding(req.headers['accept-encoding']));
        res.writeHead(200, { 'Content-Type': mime['.json'], 'Cache-Control': 'no-store', Vary: 'Accept-Encoding', 'Content-Length': value.data.length,
          ...(value.encoding !== 'identity' ? { 'Content-Encoding': value.encoding } : {}) });
        return res.end(value.data);
      }
      if (url.pathname === '/api/cache/clear' && req.method === 'POST') {
        if (!local || !session.local) return json(res, { error: '请在主电脑清理网关缓存。' }, 403);
        const body = await readJson(req);
        if (body.browser !== undefined && typeof body.browser !== 'boolean') return json(res, { error: '无效的清理选项。' }, 400);
        if (cacheClearing || stopping) return json(res, { error: '网关正在处理，请稍后再试。' }, 409);
        cacheClearing = true;
        try {
          const next = crypto.randomBytes(6).toString('hex');
          await fs.promises.writeFile(metadataFile, JSON.stringify({ ...gatewayMetadata, cacheVersion: next }));
          gatewayMetadata.cacheVersion = next; cacheVersion = next; warmGeneration++;
          const clearedBytes = assets.bytes, clearedEntries = assets.entries.size;
          assets.clear(); inventory.invalidate();
          if (body.browser) res.setHeader('Clear-Site-Data', '"cache"');
          return json(res, { ok: true, clearedBytes, clearedEntries, cacheVersion, browserRequested: Boolean(body.browser), diskFilesDeleted: 0 });
        } finally { cacheClearing = false; }
      }
      if (url.pathname === '/api/status') {
        const error = discoveryError || (mismatch() ? '运行中的 App 和界面版本不同，请完成更新后重新检测。' : '');
        const appStatus = !app || error ? { available: false, checking: !error, error } :
          bridge.state === 'ready' ? { running: true, available: true } :
          typeof app.running === 'boolean' ? { available: true, running: app.running, starting: Boolean(lifecycle.starting) || Date.now() - (lifecycle.launchedAt || 0) < 20000 } : await lifecycle.status();
        return json(res, { csrf: session.csrf, gatewayVersion: version, app: { version: app?.version || '—', fingerprint: app?.fingerprint || '—', ...appStatus }, bridge: { state: bridge.state, port: bridge.port, version: bridge.snapshot?.version },
          ...(local && session.local ? { devices: auth.listDevices() } : {}),
          passwordConfigured: Boolean(auth.settings.password), local: local && session.local, lan, networkChanging, networkError, port: server.address().port,
          addresses, diagnostics: bridge.diagnostics,
          performance: [...clients.values()].filter(client => local && session.local || client.sessionId === session.id).map(client => ({ transport: client.socket ? 'websocket' : 'http', pending: client.pending, ...client.metrics })) });
      }
      if (url.pathname === '/api/connect' && req.method === 'POST') { await connect(true); return json(res, { state: bridge.state }); }
      if (url.pathname === '/api/app/start' && req.method === 'POST') {
        if (!local || !session.local) return json(res, { error: '请在主电脑连接 Codex App。' }, 403);
        await connect(true);
        if (!app || discoveryError) return json(res, { error: discoveryError || '正在检测 Codex App' }, 503);
        if (mismatch()) return json(res, { error: '运行中的 App 和界面版本不同，请完成更新后重新检测。' }, 409);
        if (bridge.state === 'ready') return json(res, { state: 'ready' });
        const result = await lifecycle.start();
        json(res, result);
        if (result.state === 'starting') setTimeout(retry, 1200).unref();
        return;
      }
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        auth.logout(session); expireClients();
        res.setHeader('Set-Cookie', auth.cookie(null)); return json(res, { ok: true });
      }
      if (url.pathname === '/api/devices/revoke' && req.method === 'POST') {
        if (!local || !session.local) return json(res, { error: '请在主电脑管理设备访问。' }, 403);
        const { id, all } = await readJson(req);
        if (all === true && id === undefined) auth.revoke();
        else if (all === undefined && typeof id === 'string' && auth.devices.some(device => device.id === id)) auth.revoke(id);
        else return json(res, { error: '请重新选择设备。' }, 400);
        expireClients(); return json(res, { ok: true });
      }
      if (url.pathname === '/api/password' && req.method === 'POST') {
        if (!local || !session.local) return json(res, { error: '请在主电脑设置密码' }, 403);
        auth.setPassword((await readJson(req)).password); expireClients(); return json(res, { ok: true });
      }
      if (url.pathname === '/api/network' && req.method === 'POST') {
        if (!local || !session.local) return json(res, { error: '请在主电脑管理设备访问。' }, 403);
        const body = await readJson(req);
        if (typeof body.enabled !== 'boolean') return json(res, { error: '无效的访问设置。' }, 400);
        if (body.enabled && !auth.settings.password) return json(res, { error: '请先设置访问密码。' }, 400);
        if (body.enabled && body.authorized !== true) return json(res, { error: '请先授权通过主电脑的所有网络地址访问。' }, 400);
        if (networkChanging) return json(res, { error: '正在切换，请稍候。' }, 409);
        if (body.enabled === lan) return json(res, { ok: true, lan });
        networkChanging = true; networkError = '';
        res.once('finish', () => setTimeout(() => void changeNetwork(body.enabled), 100));
        return json(res, { accepted: true }, 202);
      }
      if (url.pathname === '/api/shutdown' && req.method === 'POST') {
        if (!local || !session.local) return json(res, { error: '请在主电脑关闭网关' }, 403);
        json(res, { ok: true }); setImmediate(() => void stop()); return;
      }
      if (url.pathname === '/api/events') {
        const client = requireClient(url.searchParams.get('clientId'), session);
        if (client.socket) return json(res, { error: '网页已使用实时连接。' }, 409);
        clearTimeout(client.timer);
        client.stream?.destroy(); client.stream = null;
        client.response?.end();
        client.response = res;
        client.connections = (client.connections || 0) + 1;
        const compressed = contentEncoding(req.headers['accept-encoding'], true, ['gzip']) === 'gzip';
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
          Vary: 'Accept-Encoding', ...(compressed ? { 'Content-Encoding': 'gzip' } : {}) });
        res.flushHeaders(); req.socket.setNoDelay(true);
        if (compressed) {
          const stream = createGzip({ level: 1, flush: constants.Z_SYNC_FLUSH }); client.stream = stream;
          stream.on('error', () => res.destroy()); stream.pipe(res);
          res.once('close', () => stream.destroy());
        }
        push(client, { type: client.connections > 1 ? 'reset' : 'connected' });
        req.on('close', () => { if (client.response === res) { client.response = null; client.stream?.destroy(); client.stream = null; client.timer = setTimeout(() => dispose(client.id), 10000); } });
        return;
      }
      if (url.pathname === '/api/native' && req.method === 'POST') {
        const body = await readJson(req); const client = requireClient(body.clientId, session);
        const started = performance.now();
        const result = await native(body, client);
        res.setHeader('Server-Timing', `bridge;dur=${(performance.now() - started).toFixed(1)}`);
        const data = Buffer.from(JSON.stringify({ result }));
        const value = await pack(data, data.length >= 1024 ? contentEncoding(req.headers['accept-encoding']) : 'identity');
        res.writeHead(200, { 'Content-Type': mime['.json'], 'Cache-Control': 'no-store', Vary: 'Accept-Encoding', 'Content-Length': value.data.length,
          ...(value.encoding !== 'identity' ? { 'Content-Encoding': value.encoding } : {}) });
        return res.end(value.data);
      }
      if (url.pathname === '/api/client-status' && req.method === 'GET') {
        const client = clients.get(url.searchParams.get('clientId'));
        const live = client?.sessionId === session.id && Boolean(client.socket || client.response) && bridge.state === 'ready';
        return json(res, { live });
      }
      if (url.pathname === '/api/client-close' && req.method === 'POST') {
        const body = await readJson(req); requireClient(body.clientId, session);
        dispose(body.clientId); return json(res, { ok: true });
      }
      if (url.pathname === '/api/upload' && req.method === 'POST') {
        const client = requireClient(url.searchParams.get('clientId'), session);
        if (bridge.state !== 'ready') throw new Error('Codex 尚未连接');
        const name = path.basename(url.searchParams.get('name') || 'attachment').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 160) || 'attachment';
        const directory = path.join(dataRoot, 'attachments', client.id);
        fs.mkdirSync(directory, { recursive: true });
        const file = path.join(directory, `${crypto.randomUUID()}-${name}`);
        const data = await readBody(req, 100 * 1024 * 1024);
        if (!auth.sessions.has(session.id)) return json(res, { error: '请先连接本设备' }, 401);
        await fs.promises.writeFile(file, data, { flag: 'wx' });
        return json(res, { path: file, name, bytes: data.length });
      }
      // Dynamic imports in split builds also request absolute URLs.
      if (req.method === 'GET' && /^\/(?:assets|images|_octane)\//.test(url.pathname)) url.pathname = '/codex' + url.pathname;
      if (url.pathname.startsWith('/codex/')) {
        if (!archive || discoveryError || bridge.state !== 'ready') { res.writeHead(302, { Location: '/' }); return res.end(); }
        if (bridge.snapshot.version && bridge.snapshot.version !== app.version) return json(res, { error: `运行中的 App (${bridge.snapshot.version}) 与界面资源 (${app.version}) 版本不同。请完成 App 更新后重连。` }, 409);
        let relative = decodeURIComponent(url.pathname.slice('/codex/'.length)) || 'index.html';
        const versioned = /^_v\/([^/]+)\/(.*)$/.exec(relative);
        if (versioned) {
          if (versioned[1] !== app.fingerprint) return json(res, { error: 'App 资源已更新，请重新打开工作区。' }, 409);
          relative = versioned[2] || 'index.html';
          const cachePath = /^_cache\/([a-f0-9]{1,24})\/(.*)$/.exec(relative);
          if (cachePath) relative = cachePath[2] || 'index.html';
        }
        if (relative.includes('\\') || relative.split('/').some(p => p === '..' || p === '.')) return json(res, { error: 'Unsafe resource path' }, 403);
        const reader = archive, current = app;
        const entry = `webview/${relative}`;
        if (!reader.entry(entry)) return json(res, { error: '资源不存在' }, 404);
        if (relative.endsWith('.html')) {
          const source = await reader.readAsync(entry);
          if (archive !== reader || !auth.sessions.has(session.id)) return json(res, { error: '网页连接已失效，请刷新。' }, 409);
          const id = crypto.randomUUID();
          const client = { id, sessionId: session.id, response: null, pending: 0, pendingBytes: 0, portQueues: new Map(), metrics: { requests: 0, lastQueueMs: 0, lastBridgeMs: 0, lastBrowserQueueMs: 0 }, timer: setTimeout(() => dispose(id), 60000) }; clients.set(id, client);
          let snapshot;
          try { snapshot = await bridge.request('bootstrap'); }
          catch (error) { dispose(id); throw error; }
          if (archive !== reader || !clients.has(id)) { dispose(id); return json(res, { error: '网页连接已失效，请刷新。' }, 409); }
          const data = workspaceHtml(source, { clientId: id, csrf: session.csrf, snapshot, app: current, version, cacheVersion });
          const value = await pack(data, contentEncoding(req.headers['accept-encoding']));
          res.writeHead(200, { 'Content-Type': mime['.html'], 'Cache-Control': 'no-store', 'Content-Length': value.data.length,
            Vary: 'Accept-Encoding', ...(value.encoding !== 'identity' ? { 'Content-Encoding': value.encoding } : {}) });
          return res.end(value.data);
        }
        const encoding = contentEncoding(req.headers['accept-encoding'], /\.(?:js|css|svg|json|wasm)$/.test(relative));
        const value = await assets.get(`${current.fingerprint}:${entry}`, () => readWebAsset(reader, entry), encoding);
        return sendResource(req, res, value, mime[path.extname(relative)] || 'application/octet-stream', versioned ? 'private, max-age=31536000, immutable' : 'private, no-cache');
      }
      return json(res, { error: 'Not found' }, 404);
    } catch (error) { if (!res.headersSent) json(res, { error: error.message }, 500); else res.destroy(); }
  });
  server.on('upgrade', (req, socket, head) => {
    try {
      const { url } = access(req);
      const session = auth.getSession(req);
      const protocol = `c2w-v1.${session?.csrf}`;
      const protocols = (req.headers['sec-websocket-protocol'] || '').split(',').map(value => value.trim());
      if (url.pathname !== '/api/socket' || !session || req.headers.origin !== url.origin || !protocols.includes(protocol)) throw new Error('Unauthorized socket');
      const client = requireClient(url.searchParams.get('clientId'), session);
      if (client.connections) throw new Error('Client already connected');
      const peer = upgradeSocket(req, socket, head, protocol, url.searchParams.get('compression') === 'gzip');
      if (!peer) return;
      clearTimeout(client.timer); client.connections = 1; client.socket = peer;
      peer.on('message', text => {
        let body;
        try {
          body = JSON.parse(text);
          if (!body || !Number.isSafeInteger(body.id) || body.id < 1 || body.id <= (client.lastRequestId || 0)) throw new Error('Invalid request');
          client.lastRequestId = body.id;
          if (auth.getSession(req) !== session) throw new Error('Session expired');
        } catch { peer.close(1008); return; }
        void native(body, client, Buffer.byteLength(text)).then(result => peer.send({ type: 'result', id: body.id, result }),
          error => peer.send({ type: 'result', id: body.id, error: error.message }));
      });
      peer.on('close', () => {
        if (!clients.has(client.id)) return;
        if (!client.lastRequestId) {
          client.socket = null; client.connections = 0;
          client.timer = setTimeout(() => dispose(client.id), 60000);
        } else dispose(client.id);
      });
      peer.send({ type: 'connected' });
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  server.requestTimeout = 120000;
  server.keepAliveTimeout = 65000;
  try {
    fs.mkdirSync(path.dirname(metadataFile), { recursive: true });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, listenHost, () => { server.removeListener('error', reject); resolve(); });
    });
    gatewayMetadata = { pid: process.pid, port: server.address().port, startedAt: new Date().toISOString(), cacheVersion };
    fs.writeFileSync(metadataFile, JSON.stringify(gatewayMetadata));
  } catch (error) {
    if (server.listening) server.close();
    archive?.close();
    throw error;
  }
  const heartbeat = setInterval(() => {
    expireClients();
    for (const client of clients.values()) {
      if (client.response && !client.response.destroyed) (client.stream || client.response).write(': heartbeat\n\n');
    }
  }, 15000);
  const reconnect = setInterval(() => { if (!discoveryError && bridge.state !== 'ready') retry(); }, 10000);
  if (archive) void warmAssets();
  retry();
  async function changeNetwork(enabled) {
    if (stopping) return;
    const boundPort = server.address().port;
    const previous = lan;
    for (const id of [...clients.keys()]) dispose(id);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    const listen = host => new Promise((resolve, reject) => {
      const fail = error => { server.removeListener('listening', success); reject(error); };
      const success = () => { server.removeListener('error', fail); resolve(); };
      server.once('error', fail); server.once('listening', success); server.listen(boundPort, host);
    });
    try {
      await listen(enabled ? '::' : '127.0.0.1');
      auth.setLan(enabled); lan = enabled; expireClients();
    } catch (error) {
      if (server.listening) await new Promise(resolve => server.close(resolve));
      networkError = `设备访问切换失败：${error.message}`;
      bridge.log('error', networkError);
      await listen(previous ? '::' : '127.0.0.1').catch(error => bridge.log('error', error.message));
    } finally { networkChanging = false; }
  }
  async function stop() {
    if (stopping) return; stopping = true;
    scanning.abort(); clearInterval(heartbeat); clearInterval(reconnect);
    for (const id of [...clients.keys()]) dispose(id);
    await bridge.stop();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); archive?.close();
    options.onStop?.();
  }
  return { server, bridge, get app() { return app; }, auth, stop, address: `http://127.0.0.1:${server.address().port}` };
}
