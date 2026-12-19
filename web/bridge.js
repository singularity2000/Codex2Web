(() => {
  const cfg = window.__C2W_CONFIG__;
  if (!cfg) return;
  const NativeSocket = window.WebSocket;
  const listeners = new Map();
  const ports = new Map();
  const filePaths = new WeakMap();
  let connected = false;
  let firstConnection = true;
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
          item.timer = setTimeout(() => { failSocket('操作结果未确认，未自动重发。请检查主电脑的当前聊天。'); socket.close(); }, 30000);
          item.body = null;
          socket.send(payload);
        } catch (error) { failSocket(error.message); socket.close(); }
        finally { outgoingBytes = Math.max(0, outgoingBytes - item.bytes); }
      }
    } finally { sending = false; scheduleSocket(); }
  }
  function enqueueSocket(body, queued) {
    if (socketFailure || socket.readyState !== NativeSocket.OPEN) return Promise.reject(new Error(socketFailure || '实时连接已断开，请重新连接。'));
    const bytes = new Blob([JSON.stringify(body)]).size;
    if (socketQueue.length >= maxQueue || outgoingBytes + bytes > maxBytes) {
      failSocket('发送数据积压，请检查网络后重新连接。'); socket.close();
      return Promise.reject(new Error(socketFailure));
    }
    return new Promise((resolve, reject) => {
      const item = { id: ++requestId, body, bytes, queued, resolve, reject,
        timer: setTimeout(() => { failSocket('发送等待超时，请检查网络后重新连接。未确认的操作不会自动重发。'); socket.close(); }, 60000) };
      socketQueue.push(item); outgoingBytes += bytes; queueMetrics(); scheduleSocket();
    });
  }

  function showNotice(message, reconnect = false) {
    const render = () => {
      let banner = document.getElementById('codex2web-status');
      if (!banner) { banner = document.createElement('div'); banner.id = 'codex2web-status'; document.body.append(banner); }
      banner.replaceChildren(document.createTextNode(message + ' '));
      if (reconnect) { const button = document.createElement('button'); button.textContent = '重新连接'; button.onclick = () => location.reload(); banner.append(button); }
      banner.hidden = false;
    };
    document.body ? render() : document.addEventListener('DOMContentLoaded', render, { once: true });
  }
  async function request(body, waitForConnection = true) {
    const queued = performance.now();
    if (pageClosed) throw new Error('网页已关闭，操作未发送');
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
    const response = await fetch('/api/native', { method: 'POST', signal: AbortSignal.timeout(30000), headers, body: payload });
    const result = await response.json();
    metrics.lastRttMs = performance.now() - started;
    if (!response.ok) { showNotice(result.error || '操作结果未确认，请检查当前聊天。', true); throw new Error(result.error); }
    return decoder(result.result);
  }
  const call = (method, args) => request({ operation: 'call', method, args: encoder(args) });
  function syncCall(method, args) {
    if (!args.length && Object.hasOwn(getterValues, method)) return getterValues[method];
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
      // Wait for the transport, not each remote acknowledgement. The connect
      // request is enqueued before these sends; the gateway orders native ports.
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
    if (message.type === 'result') {
      const item = pending.get(message.id); if (!item) return;
      pending.delete(message.id); clearTimeout(item.timer); metrics.lastRttMs = performance.now() - item.started; queueMetrics();
      scheduleSocket();
      if (message.error) { showNotice(message.error, true); item.reject(new Error(message.error)); }
      else item.resolve(decoder(message.result));
      return;
    }
    if (message.type === 'connected') { connected = true; firstConnection = false; readyResolve(); return; }
    if (message.type === 'reset') { connected = false; showNotice('连接已更新。重新连接后读取 App 的当前状态，未确认的操作不会自动重发。', true); return; }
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
  let recovering = false, retryTimer, checking = false, attempts = 0;
  function recover() {
    if (pageClosed || !recovering || document.hidden || checking || attempts >= 7) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(async () => {
      if (document.hidden || pageClosed || checking) return;
      checking = true; attempts++;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const response = await fetch('/api/health', {cache:'no-store',signal:controller.signal});
        const health = await response.json();
        if (health.application === 'codex2web' && health.state === 'ready' && !document.hidden && !pageClosed) {
          const draft = [...document.querySelectorAll('[contenteditable=true],textarea,input[type=file]')]
            .some(el => el.files?.length || (el.value || el.textContent || '').trim() || el.querySelector('img,[data-attachment]'));
          if (draft) { showNotice('连接中断，请先保存草稿再重新连接。', true); return; }
          const key = 'c2w-last-recovery';
          if (Date.now() - Number(sessionStorage.getItem(key)) < 60000) return;
          sessionStorage.setItem(key,String(Date.now()));
          location.reload(); return;
        }
      } catch { /* Retry when the gateway is reachable. */ }
      finally { clearTimeout(timeout); checking = false; }
      recover();
    }, Math.min(10000, 800 * 2 ** attempts));
  }
  window.addEventListener('online', () => { attempts = 0; recover(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { attempts = 0; recover(); } });
  window.addEventListener('pageshow', e => {
    if (e.persisted && pageClosed) { pageClosed = false; recovering = true; showNotice('正在恢复工作区…',true); recover(); }
  });
  function failSocket(message) {
    connected = false;
    clearTimeout(drainTimer); drainTimer = null;
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error(message)); }
    pending.clear();
    for (const item of socketQueue.splice(0)) { clearTimeout(item.timer); outgoingBytes = Math.max(0, outgoingBytes - item.bytes); item.reject(new Error(message)); }
    queueMetrics();
    if (!socketFailure && !pageClosed) showNotice(message, true);
    socketFailure ||= message;
  }
  function useHttp() {
    if (events || pageClosed || socketEstablished) return;
    metrics.transport = 'http'; clearTimeout(socketTimer);
    events = new EventSource(`/api/events?clientId=${encodeURIComponent(cfg.clientId)}`);
    events.onmessage = event => { try { receive(JSON.parse(event.data)); } catch (error) { showNotice(error.message, true); } };
    events.onerror = () => { connected = false; if (!firstConnection) showNotice('网络连接已断开，Codex App 中的任务继续由 App 管理。', true); };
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
      }).catch(error => { failSocket(error.message); socket.close(); });
    };
    socket.onerror = () => { if (!socketEstablished) useHttp(); };
    socket.onclose = event => {
      clearTimeout(socketTimer);
      if (!socketEstablished) useHttp();
      else if (!pageClosed) {
        failSocket('实时连接已断开，未确认的操作不会自动重发。');
        if ([1000,1001,1005,1006,1011,1012,1013].includes(event.code)) { recovering = true; recover(); }
      }
    };
  }
  useSocket();
  window.addEventListener('pagehide', () => {
    pageClosed = true; clearTimeout(retryTimer); clearTimeout(socketTimer); events?.close(); socket?.close();
    failSocket('网页已关闭');
    for (const entry of ports.values()) { clearTimeout(entry.timer); entry.batch = []; entry.port.close(); }
    ports.clear();
    void fetch('/api/client-close', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json', 'X-C2W-CSRF': cfg.csrf }, body: JSON.stringify({ clientId: cfg.clientId }) }).catch(() => {});
  });
  window.addEventListener('message', event => {
    if (event.source !== window) return;
    const type = event.data?.type;
    if (type !== 'connect-app-host') {
      if (event.origin !== location.origin) return;
      const worker = type === 'codex_desktop:connect-app-data-worker';
      if (!worker && type !== 'codex_desktop:connect-app-server-manager') return;
      if (event.ports.length !== (worker ? 2 : 1)) return;
      const ids = event.ports.map(() => crypto.randomUUID());
      const ready = request({ operation: 'connect', portId: ids[0], kind: worker ? 'worker' : 'manager',
        second: ids[1], hostId: event.data.hostId, generation: event.data.generation });
      event.ports.forEach((port, i) => relay(port, ids[i], ready));
      ready.catch(error => { event.ports.forEach((port, i) => { port.close(); ports.delete(ids[i]); }); showNotice(error.message, true); });
      return;
    }
    const port = event.data.port || event.ports[0]; if (!port) return;
    const id = crypto.randomUUID();
    // Register before native startup messages arrive. HTTP waits for its connect
    // acknowledgement; WebSocket sends rely on the gateway's per-port order.
    const nativeReady = request({ operation: 'connect', portId: id });
    relay(port, id, nativeReady);
    nativeReady.catch(error => { port.close(); ports.delete(id); showNotice(error.message, true); });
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

  async function sendFile(file) {
      if (filePaths.has(file)) return filePaths.get(file);
      const response = await fetch(`/api/upload?clientId=${cfg.clientId}&name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'X-C2W-CSRF': cfg.csrf }, body: file });
      const result = await response.json(); if (!response.ok) throw new Error(result.error);
      filePaths.set(file, result.path);
      return result.path;
  }
  async function uploadFiles(files) { for (const file of files) await sendFile(file); }
function installMobile(sendFile, showNotice) {
  const phone = matchMedia('(max-width: 760px), (pointer: coarse) and (max-width: 1024px)');
  const active = () => phone.matches;
  function pick(imagesOnly) {
    return new Promise((resolve, reject) => {
      const input = document.createElement('input');
      input.type = 'file'; input.multiple = true; input.hidden = true;
      if (imagesOnly) input.accept = 'image/*';
      input.dataset.c2wPicker = 'true';
      document.body.append(input);
      input.oncancel = () => { input.remove(); resolve(null); };
      input.onchange = async () => {
        const files = Array.from(input.files || []);
        input.remove();
        if (!files.length) return resolve(null);
        const progress = document.createElement('div');
        progress.id = 'c2w-transfer'; progress.setAttribute('role','status');
        document.body.append(progress);
        try {
          if (files.some(file => file.size > 100 * 1024 * 1024)) throw Error('单个附件限 100 MB');
          const selected = [];
          for (const file of files) {
            progress.textContent = `正在上传 ${selected.length+1}/${files.length} · ${file.name}`;
            const path = await sendFile(file);
            selected.push({fsPath:path, path, label:file.name, isDirectory:false, type:'file'});
          }
          resolve({files:selected});
        } catch (error) { showNotice('附件上传失败：'+error.message); reject(error); }
        finally { progress.remove(); }
      };
      try { input.click(); } catch (err) { input.remove(); reject(err); }
    });
  }
  window.__c2wMobile = {active,pick};
  document.addEventListener('DOMContentLoaded', () => {
    const root = document.documentElement;
    const toggle = document.createElement('button');
    toggle.id='c2w-menu'; toggle.type='button'; toggle.textContent='☰';
    toggle.setAttribute('aria-label','侧栏');
    const shade = document.createElement('button');
    shade.id='c2w-shade'; shade.type='button'; shade.setAttribute('aria-label','关闭侧栏');
    document.body.append(shade,toggle);
    // Desktop restores editor/search focus when switching panes. On touch
    // devices that focus inherits the tap and opens the software keyboard.
    const panelGestureTarget = '[data-app-shell-workspace-layout-toggle="right-panel"],button[aria-label="Show tabs"],button[aria-label="Hide tabs"],[data-app-shell-tab-close-button],[data-app-shell-tab-row] [role="tab"]';
    const editable = el => el?.isContentEditable || el?.matches?.('textarea,input:not([type]),input:is([type=text],[type=search],[type=url],[type=email],[type=tel],[type=number],[type=password])');
    let suppressUntil = 0;
    function panelGesture(event) {
      if (!active()) return;
      if (editable(event.target) || !event.target.closest?.(panelGestureTarget)) {
        if (event.type === 'pointerdown' || editable(event.target)) suppressUntil = 0;
        return;
      }
      suppressUntil = performance.now() + 1200;
      if (editable(document.activeElement)) document.activeElement.blur();
    }
    window.addEventListener('pointerdown', panelGesture, true);
    window.addEventListener('click', panelGesture, true);
    window.addEventListener('keydown', () => { suppressUntil = 0; }, true);
    const nativeFocus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (...args) {
      if (performance.now() < suppressUntil && active() && editable(this)) return;
      return nativeFocus.apply(this, args);
    };
    window.addEventListener('focus', event => {
      if (performance.now() < suppressUntil && active() && editable(event.target)) event.target.blur();
    }, true);
    // Match the status bar to the actual workspace theme, including manual theme changes.
    const tint = document.querySelector('meta[name="theme-color"]') || document.createElement('meta');
    tint.name = 'theme-color';
    if (!tint.parentNode) document.head.append(tint);
    function syncTint() {
      if (!active()) return;
      const color = getComputedStyle(document.getElementById('c2w-menu') || root).backgroundColor;
      if (color && color !== 'rgba(0, 0, 0, 0)' && tint.content !== color) tint.content = color;
    }
    const themeObserver = new MutationObserver(syncTint);
    for (const node of [root, document.body]) themeObserver.observe(node, {attributes:true,attributeFilter:['class','data-theme','data-color-scheme']});
    window.addEventListener('load',syncTint);
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change',syncTint);
    requestAnimationFrame(syncTint);
    function setOpen(open) {
      root.toggleAttribute('data-c2w-open',open);
      toggle.setAttribute('aria-expanded',String(open));
      toggle.textContent=open?'×':'☰';
    }
    const viewport = window.visualViewport;
    function syncViewport(){
      if(!active() || (viewport && Math.abs(viewport.scale-1)>0.02)) return;
      const top = Math.max(0, Math.round(viewport?.offsetTop || 0));
      const height = Math.floor(viewport?.height || window.innerHeight);
      if(height <= 0) return;
      root.style.setProperty('--c2w-height',height+'px');
      root.style.setProperty('--c2w-top',top+'px');
    }
    let resizeFrame;
    function scheduleViewport(){
      cancelAnimationFrame(resizeFrame);
      resizeFrame=requestAnimationFrame(syncViewport);
    }
    viewport?.addEventListener('resize',scheduleViewport);
    viewport?.addEventListener('scroll',scheduleViewport);
    window.addEventListener('resize',scheduleViewport);
    window.addEventListener('pageshow',scheduleViewport);
    document.addEventListener('focusout',()=>setTimeout(scheduleViewport,350));
    function update(){root.toggleAttribute('data-c2w-phone',active());setOpen(false);syncViewport()}
    update();phone.addEventListener('change',update);
    const panel='.app-shell-left-panel,[data-app-shell-leading-sidebar]';
    toggle.onclick=()=>{
      const open=!root.hasAttribute('data-c2w-open');
      if(open && !Array.from(document.querySelectorAll(panel)).some(el=>el.offsetWidth>5)){
        document.querySelector('[data-app-shell-sidebar-toggle]:not([disabled])')?.click();
      }
      setOpen(open);
    };
    shade.onclick=()=>setOpen(false);
    document.addEventListener('keydown',e=>{if(e.key==='Escape')setOpen(false)});
    document.addEventListener('click',event=>{
      if(!active() || !root.hasAttribute('data-c2w-open'))return;
      const el=event.target;
      if(!el.closest(panel)||el.closest('input,[aria-haspopup],[aria-expanded],[role=menu],textarea'))return;
      if(el.closest('a,button,[role=button],[role=tab],[role=option],[data-thread-id],[data-testid*=thread]'))setTimeout(()=>setOpen(false),0);
    },true);
  });
}
  installMobile(sendFile, showNotice);
  document.addEventListener('change', event => {
    if (event.target.dataset?.c2wPicker) return;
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
    const home = document.createElement('a'); home.id = 'codex2web-home'; home.href = '/'; home.textContent = '网关'; home.title = '连接与诊断'; document.body.append(home);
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
