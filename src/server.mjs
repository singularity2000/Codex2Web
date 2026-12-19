import { readWebAsset } from './mobile-assets.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createGzip, gunzip, constants } from 'node:zlib';
import { promisify } from 'node:util';
import { Auth, isLoopback } from './auth.mjs';
import { AsarReader } from './asar.mjs';
import { DesktopBridge } from './desktop-bridge.mjs';
import { AppLifecycle } from './app-lifecycle.mjs';
import { discoverApp } from './discovery.mjs';
import { PROJECT_ROOT, DATA_ROOT } from './paths.mjs';
import { encode } from './wire.mjs';
import { networkAccess } from './network.mjs';
import { ResourceCache, contentEncoding, pack, sendResource } from './assets.mjs';
import { upgradeSocket } from './websocket.mjs';
import { StorageInventory } from './storage.mjs';
import { extractStartupIcon } from './icon.mjs';

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };
const clientPattern = /^[a-f0-9-]{36}$/;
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
  let app = options.app || discoverApp(options.appPath);
  let archive = new AsarReader(app.asarPath);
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
  function closeRevokedClients() {
    for (const [id,client] of clients) if (!auth.sessions.has(client.sessionId)) dispose(id);
  }
  function access(req) {
    const url = new URL(req.url, `http://${req.headers.host || ''}`);
    const { hosts, addresses } = networkAccess(server.address().port, options.networkInterfaces?.());
    if (!hosts.has(url.hostname.toLowerCase())) throw new Error('不允许的访问地址');
    if (req.headers.origin && req.headers.origin !== url.origin) throw new Error('跨站请求已拒绝');
    return { url, addresses };
  }
  async function native(body, client, bytes = Buffer.byteLength(JSON.stringify(body))) {
    const permitted = { call: ['call', [client.id, body.method, body.args]], connect: ['connect', [client.id, body.portId, body.kind || 'host', body.second || null, body.hostId ?? null, body.generation ?? null]],
      send: ['send', [client.id, body.portId, body.data]], 'send-batch': ['sendBatch', [client.id, body.portId, body.data]], close: ['closePort', [client.id, body.portId]] };
    if (body.operation === 'connect' && body.kind) {
      if (!['worker', 'manager'].includes(body.kind)) throw new Error('Invalid connection type');
      if (body.kind === 'worker' && (typeof body.second !== 'string' || !clientPattern.test(body.second) || body.second === body.portId)) throw new Error('Invalid worker port');
      if (body.kind === 'manager' && (typeof body.hostId !== 'string' || body.hostId.length > 512 || !['string','number'].includes(typeof body.generation))) throw new Error('Invalid manager parameters');
    }
    const entry = permitted[body.operation];
    if (!Object.hasOwn(permitted, body.operation) || client.pending >= 512 || client.pendingBytes + bytes > 16 * 1024 * 1024) throw new Error(Object.hasOwn(permitted, body.operation) ? '操作积压，请检查网络后重新连接。' : 'Unsupported operation');
    if (body.operation !== 'call' && !clientPattern.test(body.portId || '')) throw new Error('Invalid port');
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
  bridge.on('reset', () => { for (const client of clients.values()) push(client, { type: 'reset', reason: 'App connection changed' }); });

  async function connect() {
    if (bridge.state === 'ready') return;
    const current = options.app || discoverApp(options.appPath);
    if (current.fingerprint !== app.fingerprint) { archive.close(); app = current; archive = new AsarReader(app.asarPath); assets.clear(); inventory.invalidate(); warmGeneration++; void warmAssets(); }
    await bridge.connect();
  }
  async function warmAssets() {
    const reader = archive, fingerprint = app.fingerprint;
    const generation = warmGeneration;
    try {
      const html = (await reader.readAsync('webview/index.html')).toString('utf8').replace(/<base\b[^>]*\bhref\s*=\s*["']file:\/\/\/[^"']*["'][^>]*>/gi, '<base href="/codex/">');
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
        const { password, remember } = await readJson(req);
        if (!auth.verifyPassword(password, req.socket.remoteAddress)) return json(res, { error: auth.settings.password ? '访问密码不正确' : '请先在主电脑设置访问密码' }, 401);
        if (session && !session.local) { auth.revokeRemote(session.id); closeRevokedClients(); }
        session = auth.createSession(local, remember === true); res.setHeader('Set-Cookie', auth.cookie(session)); return json(res, { ok: true });
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': mime['.html'], 'Cache-Control': 'no-store' });
        return res.end(fs.readFileSync(path.join(PROJECT_ROOT, 'web', session ? 'index.html' : 'login.html')));
      }
      if (['/dashboard.js', '/dashboard.css', '/theme.js', '/i18n.js', '/bridge.js', '/mobile.css'].includes(url.pathname)) {
        const file = path.join(PROJECT_ROOT, 'web', path.basename(url.pathname));
        const value = await assets.get(`gateway:${version}:${url.pathname}`, () => fs.promises.readFile(file), contentEncoding(req.headers['accept-encoding']));
        return sendResource(req, res, value, mime[path.extname(file)], url.searchParams.get('v') === version ? 'private, max-age=31536000, immutable' : 'private, no-cache');
      }
      if (url.pathname === '/favicon.svg' && req.method === 'GET') {
        const key = `${app.fingerprint}:favicon`;
        const read = async () => extractStartupIcon((await archive.readAsync('webview/index.html')).toString('utf8')) || Buffer.alloc(0);
        const raw = await assets.get(key, read);
        if (!raw.data.length) { res.writeHead(204, { 'Cache-Control': 'no-cache' }); return res.end(); }
        const value = await assets.get(key, read, contentEncoding(req.headers['accept-encoding']));
        return sendResource(req, res, value, mime['.svg'], 'private, no-cache');
      }
      if (!session && req.method === 'GET' && ['/codex/', '/codex/index.html'].includes(url.pathname)) {
        res.writeHead(302, { Location: '/' }); return res.end();
      }
      if (!session) return json(res, { error: '请先连接本设备' }, 401);
      if (req.method !== 'GET' && req.headers['x-c2w-csrf'] !== session.csrf) return json(res, { error: '访问授权已失效，请刷新页面。' }, 403);
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        if (session.local) return json(res, {error:'本机自动登录'}, 400);
        auth.revokeRemote(session.id); closeRevokedClients();
        res.setHeader('Set-Cookie','c2w_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
        return json(res, {ok:true});
      }
      if (url.pathname === '/api/revoke-devices' && req.method === 'POST') {
        if (!local || !session.local) return json(res,{error:'请在主电脑管理设备'},403);
        auth.revokeRemote(); closeRevokedClients(); return json(res,{ok:true});
      }
      if (url.pathname === '/api/startup' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 2048)).toString('utf8'));
        const client = requireClient(body.clientId, session);
        if (typeof body.code !== 'string' || !/^[a-zA-Z0-9._:-]{1,140}$/.test(body.code)) return json(res, {error:'Invalid startup code'}, 400);
        const history = client.metrics.startup ??= [];
        if (history.length < 16 && !history.includes(body.code)) history.push(body.code);
        return json(res, {ok:true});
      }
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
        const appStatus = bridge.state === 'ready' ? { running: true, available: true } : await lifecycle.status();
        return json(res, { csrf: session.csrf, gatewayVersion: version, app: { version: app.version, fingerprint: app.fingerprint, ...appStatus }, bridge: { state: bridge.state, port: bridge.port, version: bridge.snapshot?.version },
          deviceCount: local && session.local ? auth.devices().length : undefined, rememberedUntil: session.remembered ? session.expires : null,
          passwordConfigured: Boolean(auth.settings.password), local: local && session.local, lan, networkChanging, networkError, port: server.address().port,
          addresses, diagnostics: bridge.diagnostics,
          performance: [...clients.values()].filter(client => local && session.local || client.sessionId === session.id).map(client => ({ transport: client.socket ? 'websocket' : 'http', pending: client.pending, ...client.metrics })) });
      }
      if (url.pathname === '/api/connect' && req.method === 'POST') { await connect(); return json(res, { state: bridge.state }); }
      if (url.pathname === '/api/app/start' && req.method === 'POST') {
        if (!local || !session.local) return json(res, { error: '请在主电脑连接 Codex App。' }, 403);
        await connect();
        if (bridge.state === 'ready') return json(res, { state: 'ready' });
        const result = await lifecycle.start();
        json(res, result);
        if (result.state === 'starting') setTimeout(() => void connect().catch(error => bridge.log('error', error.message)), 1200);
        return;
      }
      if (url.pathname === '/api/password' && req.method === 'POST') {
        if (!local || !session.local) return json(res, { error: '请在主电脑设置密码' }, 403);
        auth.setPassword((await readJson(req)).password); closeRevokedClients(); return json(res, { ok: true });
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
        const data = await readBody(req, 100 * 1024 * 1024); fs.writeFileSync(file, data);
        return json(res, { path: file, name, bytes: data.length });
      }
      // Root URLs emitted by the split webview build use the same protected asset handler.
      if ((req.method === 'GET' || req.method === 'HEAD') && /^\/(?:assets|images|_octane)\//.test(url.pathname)) {
        url.pathname = '/codex' + url.pathname;
      }
      if (url.pathname.startsWith('/codex/')) {
        if (bridge.state !== 'ready') { res.writeHead(302, { Location: '/' }); return res.end(); }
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
        const entry = `webview/${relative}`;
        if (!archive.entry(entry)) return json(res, { error: '资源不存在' }, 404);
        if (relative.endsWith('.html')) {
          let data = await archive.readAsync(entry);
          const id = crypto.randomUUID();
          const client = { id, sessionId: session.id, response: null, pending: 0, pendingBytes: 0, portQueues: new Map(), metrics: { requests: 0, lastQueueMs: 0, lastBridgeMs: 0, lastBrowserQueueMs: 0 }, timer: setTimeout(() => dispose(id), 60000) }; clients.set(id, client);
          const snapshot = await bridge.request('bootstrap');
          const config = JSON.stringify({ clientId: id, csrf: session.csrf, snapshot, appVersion: app.version }).replaceAll('<', '\\u003c');
          let html = data.toString('utf8').replace(/<base\b[^>]*\bhref\s*=\s*["']file:\/\/\/[^"']*["'][^>]*>/gi, '<base href="/codex/">').replace(/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '');
          html = html.replace(/<meta\b[^>]*name=["']viewport["'][^>]*>/i, '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">');
          html = html.replace('<head>', `<head><base href="/codex/_v/${encodeURIComponent(app.fingerprint)}/_cache/${cacheVersion}/"><link rel="icon" type="image/svg+xml" href="/favicon.svg"><script>window.__C2W_CONFIG__=${config};</script><script>${startupCompatibility}</script><script>${phoneCopy}</script><script>${startupDiagnostics}</script><script src="/bridge.js?v=${version}-mobile8&c=${cacheVersion}"></script><link rel="stylesheet" href="/mobile.css?v=${version}-mobile8&c=${cacheVersion}">`);
          data = Buffer.from(html);
          const value = await pack(data, contentEncoding(req.headers['accept-encoding']));
          res.writeHead(200, { 'Content-Type': mime['.html'], 'Cache-Control': 'no-store', 'Content-Length': value.data.length,
            Vary: 'Accept-Encoding', ...(value.encoding !== 'identity' ? { 'Content-Encoding': value.encoding } : {}) });
          return res.end(value.data);
        }
        const encoding = contentEncoding(req.headers['accept-encoding'], /\.(?:js|css|svg|json|wasm)$/.test(relative));
        const value = await assets.get(`${app.fingerprint}:${entry}`, () => readWebAsset(archive, entry), encoding);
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
      const opened = Date.now();
      peer.on('close', () => {
        bridge.log('info', 'WebSocket '+(peer.closeCause || 'tcp-close')+' code='+(peer.closeCode || 1006)+' ageMs='+(Date.now()-opened)+' pending='+client.pending);
        if (!clients.has(client.id)) return;
        if (!client.lastRequestId) {
          client.socket = null; client.connections = 0;
          client.timer = setTimeout(() => dispose(client.id), 60000);
        } else dispose(client.id);
      });
      peer.send({ type: 'connected' });
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });
  const heartbeat = setInterval(() => { for (const client of clients.values()) if (client.response && !client.response.destroyed) (client.stream || client.response).write(': heartbeat\n\n'); }, 15000);
  const reconnect = setInterval(() => { if (['disconnected', 'needs-setup'].includes(bridge.state)) void connect().catch(error => bridge.log('error', error.message)); }, 10000);
  server.requestTimeout = 120000;
  server.keepAliveTimeout = 65000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, listenHost, resolve); });
  fs.mkdirSync(path.dirname(metadataFile), { recursive: true });
  gatewayMetadata = { pid: process.pid, port: server.address().port, startedAt: new Date().toISOString(), cacheVersion };
  fs.writeFileSync(metadataFile, JSON.stringify(gatewayMetadata));
  void warmAssets();
  void connect().catch(error => bridge.log('error', error.message));
  async function changeNetwork(enabled) {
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
      lan = enabled; auth.setLan(enabled);
    } catch (error) {
      networkError = `设备访问切换失败：${error.message}`;
      bridge.log('error', networkError);
      await listen(previous ? '::' : '127.0.0.1').catch(error => bridge.log('error', error.message));
    } finally { networkChanging = false; }
  }
  async function stop() {
    if (stopping) return; stopping = true;
    clearInterval(heartbeat); clearInterval(reconnect);
    for (const id of [...clients.keys()]) dispose(id);
    await bridge.stop();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); archive.close();
    options.onStop?.();
  }
  return { server, bridge, app, auth, stop, address: `http://127.0.0.1:${server.address().port}` };
}

const startupDiagnostics = "(function(){\n  var cfg=window.__C2W_CONFIG__, seen=new Set(), failure='';\n  var missingIdle = typeof window.requestIdleCallback !== 'function';\n  if (missingIdle) {\n    window.requestIdleCallback = function(callback,options){\n      var start=performance.now(), timeout=options && options.timeout;\n      return setTimeout(function(){var t=performance.now(); callback({didTimeout:typeof timeout==='number' && t-start>=timeout,timeRemaining:function(){return Math.max(0,8-(performance.now()-t))}})},1);\n    };\n    window.cancelIdleCallback=function(id){clearTimeout(id)};\n  }\n  if (!Promise.withResolvers) Promise.withResolvers=function(){var resolve,reject,promise=new this(function(a,b){resolve=a;reject=b});return {promise:promise,resolve:resolve,reject:reject}};\n  function report(code){\n    if(seen.has(code)||seen.size>=16)return;seen.add(code);\n    fetch('/api/startup',{method:'POST',headers:{'Content-Type':'application/json','X-C2W-CSRF':cfg.csrf},body:JSON.stringify({clientId:cfg.clientId,code:code})}).catch(function(){});\n  }\n  function problem(e){\n    var err=e.reason||e.error||{}, src=e.filename||(e.target&&e.target.src)||'', msg=String(err.message||e.message||'');\n    var frames=String(err.stack||'').match(/(?:[\\w.-]+\\.js|index\\.html)(?:\\?[^:\\s]*)?:\\d+:\\d+/g)||[];\n    frames.slice(0,3).forEach(function(f){report('frame:'+f.replace(/\\?[^:]*/,''))});\n    src=src||err.sourceURL||'';\n    var asset=src.match(/\\/([\\w.-]{1,60}\\.js)(?:\\?|$)/),kind=['SyntaxError','ReferenceError','TypeError','SecurityError','NotSupportedError','AbortError','NetworkError'].includes(err.name)?err.name:(asset?'module':'other');\n    var hint=['requestIdleCallback','digest','postTask','scheduler','matchAll','replaceAll','toReversed','toSpliced','toBase64','fromBase64','toHex','userAgentData','startViewTransition','getDirectory','getRandomValues','getReader','transferToFixedLength','is not a function','undefined is not an object','Load failed','subtle','randomUUID','structuredClone','toSorted','Promise.withResolvers','IndexedDB','WebAssembly','import','worker','WebSocket','fetch','matchMedia','ResizeObserver','MessageChannel'].find(function(k){return msg.toLowerCase().includes(k.toLowerCase())});\n    if(!asset&&!hint&&kind==='other')return;\n    var code=[kind,hint?hint.replace(/ /g,'-'):'unknown',asset?asset[1]:'app',Number(e.lineno||err.line)||0,Number(e.colno||err.column)||0].join(':');\n    if(!failure)failure=code+' '+msg.slice(0,190)+' '+(frames[0]||'');report(code);\n  }\n  window.addEventListener('error',problem,true);window.addEventListener('unhandledrejection',problem);\n  var engine=/Firefox|FxiOS/.test(navigator.userAgent)?'firefox':/Chrome|CriOS/.test(navigator.userAgent)?'chrome':/Safari/.test(navigator.userAgent)?'safari':'other';\n  report(missingIdle?'idle:shim':'idle:native');\n  report([engine,isSecureContext?'secure':'http',innerWidth<900?'small':'large',typeof crypto.subtle,typeof WebSocket].join(':'));\n  document.addEventListener('DOMContentLoaded',function(){report('dom')});\n  [3000,12000,23000].forEach(function(ms){setTimeout(function(){\n    var root=document.getElementById('root'), waiting=document.querySelector('.startup-loader');\n    var stage=waiting?'loader':root&&root.childElementCount?'mounted':'empty';\n    report([ms,stage,window.__C2W_METRICS__?'bridge':'no-bridge',document.readyState].join(':'));\n    if(ms>=12000&&waiting&&failure){var el=document.createElement('div');el.textContent='工作区启动异常：'+failure;el.style.cssText='position:fixed;bottom:48px;left:8px;right:8px;z-index:2147483647;background:#fff3d5;color:#542b00;padding:12px;overflow-wrap:anywhere';document.body.appendChild(el);setTimeout(function(){el.remove()},18000)}\n  },ms)});\n})();";
const startupCompatibility = fs.readFileSync(new URL('../web/startup-compat.js', import.meta.url), 'utf8');

const phoneCopy = fs.readFileSync(new URL('../web/phone-copy.js', import.meta.url), 'utf8');
