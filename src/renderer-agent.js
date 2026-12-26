// Injected only into the already-running, authenticated Codex renderer.
// No desktop source file, preload, or native bridge is replaced.
(() => {
  globalThis.__codex2webAgent?.stop();
  const bridge = globalThis.electronBridge;
  if (!bridge) throw new Error('This target is not a Codex desktop renderer');
  const nativeMethods = new Set(Object.keys(bridge).filter(key => typeof bridge[key] === 'function'));
  const synchronousGetters = [...nativeMethods].filter(name => {
    if (!/^(get|is|has|uses)/.test(name)) return false;
    const fn = bridge[name];
    return fn.constructor.name !== 'AsyncFunction' && !/ipcRenderer\.invoke\(/.test(Function.prototype.toString.call(fn));
  });
  // Only installation/process facts: never guess that arbitrary get*/is*
  // functions, permissions, feature flags or live counters are cacheable.
  const staticGetters = ['getPlatform', 'getPlatformName', 'getOperatingSystem', 'getAppVersion',
    'getElectronVersion', 'getNodeVersion', 'getDesktopUserAgent', 'getBuildFlavor', 'getAppSessionId',
    'isWindows', 'isMac', 'isLinux', 'isIntelMacBuild', 'isPackaged'];
  const ports = new Map();
  const connectTypes = {
    host: 'connect-app-host',
    worker: 'codex_desktop:connect-app-data-worker',
    manager: 'codex_desktop:connect-app-server-manager',
  };
  const connections = new Set(Object.values(connectTypes));
  const gitRequests = new Map();
  const shared = {};
  let stopped = false;
  const binding = globalThis.__codex2webTransport;
  const emit = event => { if (!stopped) binding(JSON.stringify(event)); };

  function encode(value) {
    if (value === undefined) return { __c2w: 'undefined' };
    if (value instanceof Error) return { __c2w: 'error', name: value.name, message: value.message };
    if (ArrayBuffer.isView(value)) {
      let binary = ''; const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
      return { __c2w: 'bytes', type: value.constructor.name, data: btoa(binary) };
    }
    if (value instanceof ArrayBuffer) return { ...encode(new Uint8Array(value)), type: 'ArrayBuffer' };
    if (typeof value === 'bigint') return { __c2w: 'bigint', data: value.toString() };
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encode(v)]));
    return value;
  }
  function decode(value) {
    if (value?.__c2w === 'undefined') return undefined;
    if (value?.__c2w === 'bytes') {
      const bytes = Uint8Array.from(atob(value.data), c => c.charCodeAt(0));
      if (value.type === 'ArrayBuffer') return bytes.buffer;
      const ctor = globalThis[value.type];
      return typeof ctor === 'function' && /Array$/.test(value.type) ? new ctor(bytes.buffer) : bytes;
    }
    if (value?.__c2w === 'bigint') return BigInt(value.data);
    if (Array.isArray(value)) return value.map(decode);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]));
    return value;
  }
  function register(port, clientId, id = crypto.randomUUID()) {
    if (ports.has(id)) throw new Error('Duplicate MessagePort');
    ports.set(id, { port, clientId });
    port.addEventListener('message', event => emit({ type: 'port', clientId, portId: id, data: encode(event.data), ports: event.ports.map(p => register(p, clientId)) }));
    port.addEventListener('messageerror', () => emit({ type: 'port-error', clientId, portId: id }));
    port.start();
    return id;
  }
  function closeClient(clientId) {
    for (const [id, item] of [...ports]) if (item.clientId === clientId) { item.port.close(); ports.delete(id); }
    for (const [id, owner] of [...gitRequests]) if (owner === clientId) gitRequests.delete(id);
  }
  function onMessage(event) {
    // The official preload uses dispatchEvent(new MessageEvent('message',
    // { data })), whose source is null and origin is empty. postMessage uses
    // the window as source; both forms are needed, while iframe messages must
    // not be forwarded as native App messages.
    const fromPreload = event.source === null && event.origin === '';
    if (event.source !== globalThis && !fromPreload || !event.data || typeof event.data !== 'object') return;
    const data = event.data;
    if (data.type === 'remote-hosted-pip-video-frame') return;
    if (connections.has(data.type)) return;
    if (data.type === 'codex_desktop:git-worker-port') {
      const owner = gitRequests.get(data.requestId);
      if (!owner) return;
      gitRequests.delete(data.requestId);
      const ids = event.ports.map(port => register(port, owner));
      emit({ type: 'event', clientId: owner, channel: 'window-message', args: encode([data]), ports: ids });
      return;
    }
    if (data.type === 'shared-object-updated') shared[data.key] = data.value;
    emit({ type: 'event', channel: 'codex_desktop:message-for-view', args: encode([data]), ports: [] });
  }
  globalThis.addEventListener('message', onMessage);

  const agent = {
    async call(clientId, method, args) {
      if (!nativeMethods.has(method)) throw new Error(`当前 App 没有暴露接口 ${method}`);
      const input = decode(args);
      if (method === 'connectGitWorker') gitRequests.set(input[0], clientId);
      try { return encode(await bridge[method](...input)); }
      catch (error) { if (method === 'connectGitWorker') gitRequests.delete(input[0]); throw error; }
    },
    connect(clientId, portId, { kind = 'host', second, hostId, generation } = {}) {
      if (!Object.hasOwn(connectTypes, kind)) throw new Error('Unsupported connection');
      const ids = [portId];
      if (kind === 'worker') ids.push(second);
      if (ids.some(id => !id || ports.has(id)) || new Set(ids).size !== ids.length) throw new Error('Invalid MessagePort');
      const transfer = [];
      try {
        for (const id of ids) {
          const { port1, port2 } = new MessageChannel();
          register(port2, clientId, id);
          transfer.push(port1);
        }
        const message = { type: connectTypes[kind] };
        if (kind === 'host') message.port = transfer[0];
        if (kind === 'manager') Object.assign(message, { hostId, generation });
        globalThis.postMessage(message, { targetOrigin: globalThis.location.origin, transfer });
        return true;
      } catch (error) {
        for (const id of ids) agent.closePort(clientId, id);
        for (const port of transfer) port.close();
        throw error;
      }
    },
    send(clientId, portId, data) {
      const entry = ports.get(portId);
      if (!entry || entry.clientId !== clientId) throw new Error('MessagePort 已断开');
      entry.port.postMessage(decode(data));
      return true;
    },
    sendBatch(clientId, portId, values) {
      const entry = ports.get(portId);
      if (!entry || entry.clientId !== clientId) throw new Error('MessagePort 已断开');
      if (!Array.isArray(values) || !values.length || values.length > 64) throw new Error('Invalid message batch');
      // One local bridge invocation, preserving every message and its order.
      for (const value of values) entry.port.postMessage(decode(value));
      return true;
    },
    closePort(clientId, portId) {
      const entry = ports.get(portId);
      if (entry?.clientId === clientId) { entry.port.close(); ports.delete(portId); }
    },
    closeClient,
    bootstrap() {
      const read = (name, fallback) => { try { return bridge[name]?.() ?? fallback; } catch { return fallback; } };
      // Newer preloads expose bootstrap values as properties, earlier ones as getters.
      // Only copy documented display/build fields. Never enumerate unrelated values.
      const sentry = bridge.sentryInitOptions ?? read('getSentryInitOptions', {});
      const desktopUserAgent = bridge.desktopUserAgent ?? read('getDesktopUserAgent', '');
      const display = {};
      for (const key of ['initialDisplays', 'initialReducedMotionPreference', 'initialOpaqueWindowSurfaceEnabled', 'usesStagingWidgetSandbox', 'intelMacBuild']) {
        if (Object.hasOwn(bridge, key) && typeof bridge[key] !== 'function') display[key] = bridge[key];
      }
      const getterValues = {};
      for (const name of staticGetters) {
        if (!synchronousGetters.includes(name) || bridge[name].length !== 0) continue;
        try {
          const value = bridge[name]();
          if (!value?.then) getterValues[name] = value;
          else Promise.resolve(value).catch(() => {});
        } catch { /* Preserve the native fallback for getters that throw. */ }
      }
      return encode({
        version: sentry.appVersion || /Codex Desktop\/([^ ]+)/.exec(desktopUserAgent)?.[1] || getterValues.getAppVersion,
        methods: [...nativeMethods], synchronousGetters, getterValues, sentry, desktopUserAgent, display, flavor: bridge.buildFlavor ?? read('getBuildFlavor', 'prod'),
        theme: read('getSystemThemeVariant', 'light'), sidebar: read('getInitialSidebarBootstrap', null),
        sessionId: read('getAppSessionId', ''), shared,
      });
    },
    inspect() { return { clients: new Set([...ports.values()].map(p => p.clientId)).size, ports: ports.size, pendingGitRequests: gitRequests.size }; },
    stop() {
      stopped = true;
      globalThis.removeEventListener('message', onMessage);
      for (const { port } of ports.values()) port.close();
      ports.clear(); gitRequests.clear();
    },
  };
  globalThis.__codex2webAgent = agent;
  return agent.bootstrap();
})();
