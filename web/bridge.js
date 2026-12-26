(() => {
  const cfg = window.__C2W_CONFIG__;
  if (!cfg) return;
  const NativeSocket = window.WebSocket;
  const listeners = new Map();
  const ports = new Map();
  const filePaths = new WeakMap();
  let connected = false;
  const recovery = window.__C2W_RECOVERY__;
  const showNotice = recovery.notice;
  let httpPending = 0;
  const shared = {};
  const decoder = value => {
    if (value?.__c2w === 'undefined') return undefined;
    if (value?.__c2w === 'bigint') return BigInt(value.data);
    if (value?.__c2w === 'bytes') {
      const bytes = Uint8Array.from(atob(value.data), c => c.charCodeAt(0));
      if (value.type === 'ArrayBuffer') return bytes.buffer;
      const ctor = globalThis[value.type];
      return typeof ctor === 'function' && /Array$/.test(value.type) ? new ctor(bytes.buffer) : bytes;
    }
    if (Array.isArray(value)) return value.map(decoder);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decoder(v)]));
    return value;
  };
  const encoder = value => {
    if (value === undefined) return { __c2w: 'undefined' };
    if (typeof value === 'bigint') return { __c2w: 'bigint', data: value.toString() };
    if (ArrayBuffer.isView(value)) {
      let binary = ''; const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
      return { __c2w: 'bytes', type: value.constructor.name, data: btoa(binary) };
    }
    if (value instanceof ArrayBuffer) return { ...encoder(new Uint8Array(value)), type: 'ArrayBuffer' };
    if (Array.isArray(value)) return value.map(encoder);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encoder(v)]));
    return value;
  };
  const snapshot = decoder(cfg.snapshot);
  const getterValues = snapshot.getterValues || {};
  Object.assign(shared, snapshot.shared || {});
  if (!crypto.randomUUID) crypto.randomUUID = () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (+c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> +c / 4).toString(16));
  let readyResolve;
  const ready = new Promise(resolve => { readyResolve = resolve; });
  const pending = new Map();
  const metrics = { transport: 'connecting', requests: 0, pending: 0, queued: 0, peakPending: 0, lastQueueMs: 0, lastRttMs: 0, syncFallbacks: 0 };
  Object.defineProperty(window, '__C2W_METRICS__', { value: metrics });
  let socket, events, socketTimer, incoming = Promise.resolve(), requestId = 0;
  let outgoingBytes = 0;
  const socketQueue = [];
  const maxPending = 64, maxQueue = 8192, maxBytes = 16 * 1024 * 1024;
  let sending = false, drainTimer, socketFailure;
  let socketEstablished = false, pageClosed = false;

  function queueMetrics() {
    metrics.pending = pending.size; metrics.queued = socketQueue.length;
    metrics.peakPending = Math.max(metrics.peakPending, pending.size);
  }
  function scheduleSocket() {
    if (sending || drainTimer || pageClosed || !connected || !socketQueue.length || pending.size >= maxPending) return;
    if (socket.bufferedAmount > 4 * 1024 * 1024) {
      drainTimer = setTimeout(() => { drainTimer = null; scheduleSocket(); }, 8);
    } else void drainSocket();
  }
  async function drainSocket() {
    sending = true;
    try {
      while (socketQueue.length && connected && !pageClosed && pending.size < maxPending && socket.bufferedAmount <= 4 * 1024 * 1024) {
        const item = socketQueue.shift();
        pending.set(item.id, item); queueMetrics();
        try {
          if (socket.readyState !== NativeSocket.OPEN) throw new Error('实时连接已断开，请重新连接。');
          metrics.lastQueueMs = performance.now() - item.queued;
          const text = JSON.stringify({ ...item.body, id: item.id, queuedMs: metrics.lastQueueMs });
          let payload = text;
          if (item.bytes >= 8192 && typeof CompressionStream === 'function' && typeof DecompressionStream === 'function') {
            const zipped = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
            if (zipped.byteLength < item.bytes) payload = zipped;
          }
          if (pageClosed || !connected || !pending.has(item.id) || socket.readyState !== NativeSocket.OPEN) throw new Error('连接已断开，操作结果未确认');
          clearTimeout(item.timer);
          item.started = performance.now();
          item.timer = setTimeout(() => { disconnect('操作结果未确认，未自动重发。请检查主电脑的当前聊天。'); socket.close(); }, 30000);
          item.body = null;
          socket.send(payload);
        } catch (error) { disconnect(error.message); socket.close(); }
        finally { outgoingBytes = Math.max(0, outgoingBytes - item.bytes); }
      }
    } finally { sending = false; scheduleSocket(); }
  }
  function enqueueSocket(body, queued) {
    if (socketFailure || socket.readyState !== NativeSocket.OPEN) return Promise.reject(new Error(socketFailure || '实时连接已断开，请重新连接。'));
    const bytes = new Blob([JSON.stringify(body)]).size;
    if (socketQueue.length >= maxQueue || outgoingBytes + bytes > maxBytes) {
      disconnect('发送数据积压，请检查网络后重新连接。'); socket.close();
      return Promise.reject(new Error(socketFailure));
    }
    return new Promise((resolve, reject) => {
      const item = { id: ++requestId, body, bytes, queued, resolve, reject,
        timer: setTimeout(() => { disconnect('发送等待超时，请检查网络后重新连接。未确认的操作不会自动重发。'); socket.close(); }, 60000) };
      socketQueue.push(item); outgoingBytes += bytes; queueMetrics(); scheduleSocket();
    });
  }

  function disconnect(message) {
    if (pageClosed || socketFailure) return;
    const uncertain = httpPending > 0 || pending.size > 0 || socketQueue.length > 0 ||
      [...ports.values()].some(entry => entry.batch.length || entry.flushing);
    recovery.disconnect(uncertain);
    failSocket(message);
    readyResolve(); clearTimeout(socketTimer); events?.close(); socket?.close();
    for (const entry of ports.values()) { clearTimeout(entry.timer); entry.batch = []; entry.port.close(); }
    ports.clear();
  }
  async function request(body, waitForConnection = true) {
    const queued = performance.now();
    if (pageClosed || socketFailure) throw new Error('网页已关闭，操作未发送');
    if (waitForConnection && !connected) await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error('网页连接尚未就绪')), 10000))]);
    if (waitForConnection && !connected) throw new Error('连接已断开，未发送操作');
    metrics.lastQueueMs = performance.now() - queued; metrics.requests++;
    if (metrics.transport === 'websocket') {
      return enqueueSocket(body, queued);
    }
    const started = performance.now();
    let payload = JSON.stringify({ ...body, clientId: cfg.clientId, queuedMs: metrics.lastQueueMs });
    const headers = { 'Content-Type': 'application/json', 'X-C2W-CSRF': cfg.csrf };
    if (payload.length >= 8192 && typeof CompressionStream === 'function') {
      const zipped = await new Response(new Blob([payload]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
      if (zipped.byteLength < new Blob([payload]).size) { payload = zipped; headers['Content-Encoding'] = 'gzip'; }
    }
    if (pageClosed || waitForConnection && !connected) throw new Error('连接已断开，未发送操作');
    httpPending++;
    try {
      const response = await fetch('/api/native', { method: 'POST', signal: AbortSignal.timeout(30000), headers, body: payload });
      const result = await response.json();
      metrics.lastRttMs = performance.now() - started;
      if (!response.ok) {
        if ([401, 403].includes(response.status) || /网页连接已失效/.test(result.error)) disconnect(result.error);
        else { recovery.uncertain(); showNotice(result.error, true); }
        throw new Error(result.error);
      }
      return decoder(result.result);
    } catch (error) {
      if (error instanceof TypeError || ['TimeoutError', 'SyntaxError'].includes(error.name)) disconnect(error.message);
      throw error;
    } finally { httpPending--; }
  }
  const call = (method, args) => request({ operation: 'call', method, args: encoder(args) });
  function syncCall(method, args) {
    if (!args.length && Object.hasOwn(getterValues, method)) return getterValues[method];
    if (pageClosed || socketFailure) throw new Error('连接已断开，未发送操作');
    metrics.syncFallbacks++;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/native', false);
    xhr.setRequestHeader('Content-Type', 'application/json'); xhr.setRequestHeader('X-C2W-CSRF', cfg.csrf);
    xhr.send(JSON.stringify({ operation: 'call', method, args: encoder(args), clientId: cfg.clientId }));
    const result = JSON.parse(xhr.responseText || '{}');
    if (xhr.status !== 200) throw new Error(result.error || `接口 ${method} 尚未就绪`);
    return decoder(result.result);
  }
  function relay(port, id, nativeReady = Promise.resolve()) {
    const entry = { port, queue: Promise.resolve(), batch: [], bytes: 0, flushing: false, timer: null };
    ports.set(id, entry);
    const failed = error => { if (!ports.has(id)) return; clearTimeout(entry.timer); entry.batch = []; entry.bytes = 0; showNotice(error.message, true); port.close(); ports.delete(id); };
    async function flush() {
      entry.timer = null;
      if (entry.flushing || !entry.batch.length || pageClosed) return;
      entry.flushing = true;
      try {
        if (!connected) await ready;
        // A worker creates two ports in one request. Its second port has a
        // separate queue, so wait for registration before sending on either.
        await nativeReady;
        while (entry.batch.length && !pageClosed && ports.has(id)) {
          const values = [];
          let bytes = 0;
          do { const value = entry.batch.shift(); values.push(value.data); bytes += value.bytes; entry.bytes -= value.bytes; }
          while (entry.batch.length && values.length < 64 && bytes < 256 * 1024);
          const result = request({ operation: 'send-batch', portId: id, data: values });
          if (metrics.transport === 'websocket') void result.catch(failed);
          else await result;
        }
      } catch (error) { failed(error); }
      finally { entry.flushing = false; }
    }
    port.addEventListener('message', event => {
      const data = encoder(event.data);
      // Queue messages immediately and await the shared connection in flush().
      entry.queue = entry.queue.then(async () => {
        if (pageClosed || !ports.has(id)) return;
        if (!connected) await Promise.race([ready, nativeReady]);
        if (pageClosed || !ports.has(id)) return;
        const bytes = new Blob([JSON.stringify(data)]).size;
        entry.bytes += bytes;
        if (entry.bytes > maxBytes || entry.batch.length >= maxQueue) throw new Error('消息积压，请检查网络后重新连接。');
        entry.batch.push({ data, bytes });
        if (!entry.flushing && !entry.timer) entry.timer = setTimeout(() => void flush(), metrics.transport === 'websocket' ? 0 : 4);
      }).catch(failed);
    });
    port.start();
  }
  function receive(message) {
    if (socketFailure || pageClosed) return;
    if (message.type === 'result') {
      const item = pending.get(message.id); if (!item) return;
      pending.delete(message.id); clearTimeout(item.timer); metrics.lastRttMs = performance.now() - item.started; queueMetrics();
      scheduleSocket();
      if (message.error) { recovery.uncertain(); showNotice(message.error, true); item.reject(new Error(message.error)); }
      else item.resolve(decoder(message.result));
      return;
    }
    if (message.type === 'connected') { connected = true; readyResolve(); return; }
    if (message.type === 'reset') { disconnect('App 连接已更新。'); return; }
    const transferred = (message.ports || []).map(id => { const { port1, port2 } = new MessageChannel(); relay(port2, id); return port1; });
    if (message.type === 'port') { ports.get(message.portId)?.port.postMessage(decoder(message.data), transferred); return; }
    if (message.type === 'port-close' || message.type === 'port-error') { ports.get(message.portId)?.port.close(); ports.delete(message.portId); return; }
    if (message.type !== 'event') return;
    const args = decoder(message.args);
    if (message.channel === 'window-message') {
      window.postMessage(args[0], location.origin, transferred); return;
    }
    if (message.channel === 'codex_desktop:message-for-view') {
      const payload = args[0];
      if (payload?.type === 'shared-object-updated') shared[payload.key] = payload.value;
      window.dispatchEvent(new MessageEvent('message', { data: payload, source: window, origin: location.origin }));
    }
    for (const fn of listeners.get(message.channel) || []) fn({}, ...args);
  }
  function failSocket(message) {
    connected = false;
    clearTimeout(drainTimer); drainTimer = null;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
    pending.clear();
    for (const item of socketQueue.splice(0)) { clearTimeout(item.timer); outgoingBytes = Math.max(0, outgoingBytes - item.bytes); item.reject(new Error(message)); }
    queueMetrics();
    socketFailure ||= message;
  }
  function useHttp() {
    if (events || pageClosed || socketEstablished || socketFailure) return;
    metrics.transport = 'http'; clearTimeout(socketTimer);
    events = new EventSource(`/api/events?clientId=${encodeURIComponent(cfg.clientId)}`);
    events.onmessage = event => { try { receive(JSON.parse(event.data)); } catch (error) { showNotice(error.message, true); } };
    events.onerror = () => disconnect('网络连接已断开。');
  }
  function useSocket() {
    if (typeof NativeSocket !== 'function') { useHttp(); return; }
    const url = new URL('/api/socket', location.href); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('clientId', cfg.clientId);
    if (typeof DecompressionStream === 'function') url.searchParams.set('compression', 'gzip');
    try { socket = new NativeSocket(url, `c2w-v1.${cfg.csrf}`); }
    catch { useHttp(); return; }
    socket.binaryType = 'arraybuffer';
    socketTimer = setTimeout(() => { if (!socketEstablished) { socket.close(); useHttp(); } }, 4000);
    socket.onmessage = event => {
      incoming = incoming.then(async () => {
        if (pageClosed || events) return;
        const text = typeof event.data === 'string' ? event.data :
          await new Response(new Blob([event.data]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
        const data = JSON.parse(text);
        for (const message of Array.isArray(data) ? data : [data]) {
          if (message.type === 'connected') { clearTimeout(socketTimer); socketEstablished = true; metrics.transport = 'websocket'; }
          receive(message);
        }
      }).catch(error => { disconnect(error.message); socket.close(); });
    };
    socket.onerror = () => { if (!socketEstablished) useHttp(); };
    socket.onclose = () => {
      clearTimeout(socketTimer);
      if (!socketEstablished) useHttp();
      else disconnect('实时连接已断开，未确认的操作不会自动重发。请重新连接。');
    };
  }
  useSocket();
  window.addEventListener('pagehide', () => {
    pageClosed = true; clearTimeout(socketTimer); events?.close(); socket?.close();
    failSocket('网页已关闭');
    for (const entry of ports.values()) { clearTimeout(entry.timer); entry.batch = []; entry.port.close(); }
    ports.clear();
    void fetch('/api/client-close', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-C2W-CSRF': cfg.csrf }, body: JSON.stringify({ clientId: cfg.clientId }) }).catch(() => {});
  });
  window.addEventListener('message', event => {
    if (pageClosed || socketFailure || event.source !== window) return;
    const type = event.data?.type;
    const connection = { operation: 'connect' };
    let incomingPorts;
    if (type === 'connect-app-host') {
      const port = event.data.port || event.ports[0];
      if (!port) return;
      incomingPorts = [port];
    } else {
      if (event.origin !== location.origin) return;
      incomingPorts = event.ports;
      if (type === 'codex_desktop:connect-app-data-worker' && incomingPorts.length === 2) {
        connection.kind = 'worker';
        connection.second = crypto.randomUUID();
      } else if (type === 'codex_desktop:connect-app-server-manager' && incomingPorts.length === 1) {
        connection.kind = 'manager';
        connection.hostId = event.data.hostId;
        connection.generation = event.data.generation;
      } else return;
    }
    // Install receivers before the desktop can send its startup messages.
    connection.portId = crypto.randomUUID();
    const ids = [connection.portId, connection.second];
    const nativeReady = request(connection);
    incomingPorts.forEach((port, i) => relay(port, ids[i], nativeReady));
    nativeReady.catch(error => {
      incomingPorts.forEach((port, i) => { port.close(); ports.delete(ids[i]); });
      showNotice(error.message, true);
    });
  });

  const target = {};
  for (const method of snapshot.methods || []) target[method] = (...args) => call(method, args);
  for (const method of snapshot.synchronousGetters || []) target[method] = (...args) => syncCall(method, args);
  Object.assign(target, {
    windowType: 'electron',
    getPreloadStartedAtMs: () => performance.timeOrigin,
    getSentryInitOptions: () => snapshot.sentry,
    getAppSessionId: () => snapshot.sessionId,
    getBuildFlavor: () => snapshot.flavor,
    getDesktopUserAgent: () => `Codex Desktop/${cfg.appVersion} (Windows NT 10.0; x64)`,
    getInitialSidebarBootstrap: () => snapshot.sidebar,
    getSystemThemeVariant: () => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    getSharedObjectSnapshotValue: key => {
      if (!(key in shared)) shared[key] = syncCall('getSharedObjectSnapshotValue', [key]);
      return shared[key];
    },
    getPathForFile: file => filePaths.get(file) || null,
    startFileDrag: () => false,
    startLinkDrag: () => {},
    isDeviceCheckSupported: () => false,
    isIntelMacBuild: () => false,
    subscribeToSystemThemeVariant: fn => {
      const query = matchMedia('(prefers-color-scheme: dark)'); const changed = () => fn(query.matches ? 'dark' : 'light');
      query.addEventListener('change', changed); return () => query.removeEventListener('change', changed);
    },
    subscribeToWorkerMessages: (workerId, fn) => {
      const channel = `codex_desktop:worker:${workerId}:for-view`;
      let set = listeners.get(channel); if (!set) listeners.set(channel, set = new Set());
      const listener = (_event, value) => fn(value); set.add(listener); return () => set.delete(listener);
    },
  });
  // Native popup menus belong to the PC, so use the official DOM menu fallback.
  delete target.showContextMenu; delete target.showApplicationMenu;
  window.electronBridge = target;
  window.codexWindowType = 'electron';
  document.documentElement.dataset.theme = target.getSystemThemeVariant();

  async function uploadFiles(files) {
    recovery.uploading(true);
    try { for (const file of files) {
      if (filePaths.has(file)) continue;
      const response = await fetch(`/api/upload?clientId=${cfg.clientId}&name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'X-C2W-CSRF': cfg.csrf }, body: file });
      const result = await response.json(); if (!response.ok) throw new Error(result.error);
      filePaths.set(file, result.path); recovery.attached();
    } } finally { recovery.uploading(false); }
  }
  document.addEventListener('change', event => {
    const files = [...(event.target.files || [])];
    if (!files.length || files.every(file => filePaths.has(file))) return;
    event.stopImmediatePropagation();
    uploadFiles(files).then(() => event.target.dispatchEvent(new Event('change', { bubbles: true }))).catch(error => showNotice(error.message, true));
  }, true);
  document.addEventListener('drop', event => {
    const files = [...(event.dataTransfer?.files || [])];
    if (!files.length || files.every(file => filePaths.has(file))) return;
    event.preventDefault(); event.stopImmediatePropagation();
    const transfer = event.dataTransfer;
    uploadFiles(files).then(() => event.target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))).catch(error => showNotice(error.message, true));
  }, true);
  document.addEventListener('DOMContentLoaded', () => {
    const home = document.createElement('a'); home.id = 'codex2web-home'; home.href = '/'; home.target = '_blank'; home.rel = 'noopener'; home.textContent = recovery.text('网关', 'Gateway'); home.title = recovery.text('连接与诊断', 'Connection diagnostics'); document.body.append(home);
    const root = document.getElementById('root');
    if (!root?.querySelector('.startup-loader')) return;
    const startupTimer = setTimeout(() => {
      if (root.querySelector('.startup-loader')) showNotice('已连接 App，但官方界面仍未完成初始化。可点击“网关”查看连接诊断，或重新加载网页；无需退出桌面 App。', true);
    }, 25000);
    const observer = new MutationObserver(() => {
      if (!root.querySelector('.startup-loader')) { clearTimeout(startupTimer); observer.disconnect(); }
    });
    observer.observe(root, { childList: true, subtree: true });
    window.addEventListener('pagehide', () => { clearTimeout(startupTimer); observer.disconnect(); }, { once: true });
  }, { once: true });
})();
