let csrf = '';
let current;
let busy = false;
let networkBusy = false;
let closed = false;
let statusRequest;
let gatewayOffline = false;
let requestedLan;
let storageState, storageRequest, cacheBusy = false;
let addressState = '', deviceState = '';
const $ = selector => document.querySelector(selector);
const feedback = (selector, message) => { $(selector).textContent = message; $(selector).hidden = !message; };
class GatewayUnavailable extends Error {}
async function request(url, options = {}) {
  let response;
  try { response = await fetch(url, { ...options, signal: AbortSignal.timeout(url === '/api/app/start' ? 45000 : 15000) }); }
  catch (error) { throw new GatewayUnavailable(error.name === 'TimeoutError' ? '网关响应超时。' : '无法连接网关。'); }
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 || response.status === 403 && /授权已失效/.test(data.error || '')) { location.reload(); }
    throw new Error(data.error || '操作未完成，请重试。');
  }
  return data;
}
function unavailable(error) {
  if (!(error instanceof GatewayUnavailable)) { feedback('#action-message', error.message); return; }
  gatewayOffline = true;
  $('#gateway-state').textContent = '网关连接中断';
  $('#app-state').textContent = 'App 状态待重新检测';
  $('#state').textContent = '网关断开';
  $('#step-title').textContent = '网关未连接';
  $('#state-text').textContent = '请检查主电脑的网关和网络。';
  $('#gateway-recovery').hidden = false;
  $('#recovery-text').textContent = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname)
    ? '双击“启动 Codex2Web.cmd”重开网关，不用退出 Codex App。'
    : '检查与主电脑的网络连接，并在主电脑重开 Codex2Web。';
  $('#app-action').hidden = true;
  $('#open-workspace').hidden = true;
  for (const selector of ['#password', '#network-consent', '#network-toggle', '#stop-open', '#connect', '#revoke-all', '#logout', '#cache-open', '#cache-confirm']) $(selector).disabled = true;
  feedback('#action-message', error.message + ' 操作未自动重试。');
}
async function post(url, body = {}) {
  return request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-C2W-CSRF': csrf }, body: JSON.stringify(body) });
}
function render(data) {
  const recovered = gatewayOffline; gatewayOffline = false;
  current = data; csrf = data.csrf;
  $('#gateway-state').textContent = '网关运行中';
  $('#gateway-recovery').hidden = true;
  $('#stop-open').disabled = false;
  $('#connect').disabled = false;
  if (recovered) feedback('#action-message', '网关已恢复。');
  const connected = data.bridge.state === 'ready' && !data.app.error && !data.app.checking;
  const connecting = busy || data.app.starting || data.bridge.state === 'connecting';
  $('#state').textContent = connected ? '已连接' : connecting ? '正在连接' : '待连接';
  $('#app-action').hidden = connected || !data.local;
  $('#app-action').disabled = connecting;
  $('#open-workspace').hidden = !connected;
  $('#app-action').textContent = connecting ? '连接中…' : '启动并连接';
  $('#step-title').textContent = connected ? 'Codex App 已连接' : connecting ? '正在连接 Codex App' : data.app.running ? '需要重开 Codex App' : 'Codex App 尚未运行';
  $('#state-text').textContent = connected ? '点击“打开工作区”会新开标签页，在侧边栏选择现有聊天。此页面可继续管理网关。' : connecting ? '连接完成后可打开工作区。' : data.app.running ? '任务结束后，保存工作并完全退出 App。保留此网页，再点“启动并连接”。' : '点击“启动并连接”，由网关打开桌面 App。';
  if (!data.local && !connected) { $('#step-title').textContent = '等待主电脑连接'; $('#state-text').textContent = '请在主电脑的启动页面连接 Codex App。'; }
  $('#app-state').innerHTML = `<i class="dot ${data.app.running ? 'good' : ''}"></i>${data.app.running ? 'App 已运行' : 'App 未运行'}`;
  if (data.app.checking || data.app.error) {
    $('#app-action').hidden = true;
    $('#app-state').textContent = data.app.checking ? '检测 App' : 'App 状态待重新检测';
    $('#state').textContent = data.app.checking ? '检测中' : '待连接';
    $('#step-title').textContent = data.app.checking ? '正在检测 Codex App' : '请检查 Codex App';
    $('#state-text').textContent = data.app.checking ? '网关已启动，正在读取 Windows 应用信息。' : data.app.error;
    $('#connect').disabled = Boolean(data.app.checking);
  }
  $('#version').textContent = data.app.version;
  $('#gateway-version').textContent = data.gatewayVersion;
  $('#local-url').textContent = `http://127.0.0.1:${data.port}`;
  $('#lan-state').textContent = data.lan ? '已开启' : '仅本机';
  $('#access-form').hidden = !data.local;
  renderDevices(data);
  $('#stop-open').hidden = !data.local;
  $('#cache-open').hidden = !data.local;
  $('#cache-open').disabled = cacheBusy || !storageState;
  $('#cache-confirm').disabled = cacheBusy;
  $('#password').required = !data.passwordConfigured && !data.lan;
  $('#password').disabled = data.lan;
  $('#password-fields').hidden = data.lan;
  $('#network-consent-fields').hidden = data.lan;
  $('#network-consent').required = !data.lan;
  $('#network-consent').disabled = data.lan || networkBusy || data.networkChanging;
  $('#password-note').textContent = data.passwordConfigured ? '（可留空）' : '';
  $('#password').placeholder = data.passwordConfigured ? '留空使用已设密码' : '至少 10 个字符';
  $('#password-state').textContent = data.passwordConfigured ? '填写新密码可更换。' : '其他设备连接时需输入此密码。';
  $('#network-toggle').disabled = networkBusy || data.networkChanging;
  $('#network-toggle').textContent = data.networkChanging ? '切换中…' : data.lan ? '关闭设备访问' : data.passwordConfigured ? '开启设备访问' : '设置密码并开启';
  const nextAddresses = JSON.stringify([data.lan, data.addresses]);
  if (nextAddresses !== addressState) {
    addressState = nextAddresses;
    $('#addresses').replaceChildren();
    if (data.lan) {
      const intro = document.createElement('p'); intro.textContent = data.addresses.length ? '在其他设备的浏览器打开可连通的地址：' : '未检测到可分享的地址，请检查主电脑的网络或 VPN。'; $('#addresses').append(intro);
      const list = document.createElement('div'); list.className = 'address-list'; list.tabIndex = 0; list.ariaLabel = '可用的访问地址';
      for (const address of data.addresses) {
        const row = document.createElement('div'); row.className = 'address-row';
        const link = document.createElement('a'); link.href = address; link.textContent = address; link.target = '_blank'; link.rel = 'noopener noreferrer';
        const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'text-button'; copy.textContent = '复制';
        copy.onclick = async () => { try { await navigator.clipboard.writeText(address); copy.textContent = '已复制'; } catch { feedback('#network-feedback', '请选中地址复制。'); } };
        row.append(link, copy); list.append(row);
      }
      $('#addresses').append(list);
    } else {
      const placeholder = document.createElement('p'); placeholder.className = 'address-placeholder';
      placeholder.textContent = '开启后，这里会列出其他设备可用的访问地址。'; $('#addresses').append(placeholder);
    }
  }
  if (requestedLan !== undefined && !data.networkChanging && data.lan === requestedLan) { feedback('#network-feedback', ''); requestedLan = undefined; }
  if (data.networkError) feedback('#network-feedback', data.networkError);
  const performanceInfo = (data.performance || []).map(item => `网页传输 ${item.transport} · 待处理 ${item.pending}\n最近网页等待 ${Math.round(item.lastBrowserQueueMs)} ms · 网关排队 ${Math.round(item.lastQueueMs)} ms · App 转交 ${Math.round(item.lastBridgeMs)} ms`).join('\n');
  const terminal = $('#diagnostics');
  const scrollTop = terminal.scrollTop || 0;
  const t = (text, partial = true) => globalThis.__C2W_I18N__?.t(text, partial) ?? text;
  terminal.textContent = `Codex2Web ${data.gatewayVersion}\nApp ${data.app.version}\n${t('资源指纹')} ${data.app.fingerprint}\n${t('连接状态')} ${data.bridge.state}\n${t('本地调试端口')} ${data.bridge.port}\n${t(performanceInfo)}\n\n${data.diagnostics.map(item => `${new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false })} ${t(item.message, false)}`).join('\n')}`;
  terminal.scrollTop = scrollTop;
}
function renderDevices({ devices = [], local, lan }) {
  $('#logout').hidden = local; $('#logout').disabled = false;
  $('#devices').hidden = !local || !lan; $('#revoke-all').disabled = false;
  const next = JSON.stringify(devices);
  if (deviceState === next) return;
  deviceState = next;
  const list = $('#device-list'); list.replaceChildren();
  if (!devices.length) {
    const empty = document.createElement('p'); empty.className = 'hint'; empty.textContent = '暂无记住的设备。'; list.append(empty);
  }
  for (const device of devices) {
    const row = document.createElement('div'); row.className = 'device-row';
    const name = document.createElement('span'); name.translate = false; name.textContent = device.name;
    const date = document.createElement('small'); date.className = 'hint'; date.textContent = new Date(device.expires).toLocaleDateString();
    date.title = '登录有效期至';
    const remove = document.createElement('button'); remove.className = 'text-button'; remove.textContent = '撤销';
    remove.onclick = () => revoke({ id: device.id }); row.append(name, date, remove); list.append(row);
  }
}
async function revoke(choice) {
  if (gatewayOffline || !current?.local) return;
  try {
    await post('/api/devices/revoke', choice);
    feedback('#network-feedback', '已撤销设备授权。'); await status();
  } catch (error) { unavailable(error); }
}
$('#revoke-all').onclick = () => $('#revoke-dialog').showModal();
$('#revoke-cancel').onclick = () => $('#revoke-dialog').close();
$('#revoke-confirm').onclick = () => { $('#revoke-dialog').close(); return revoke({ all: true }); };
$('#logout').onclick = async () => {
  try { await post('/api/logout'); location.replace('/'); }
  catch (error) { unavailable(error); }
};
function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '无法统计';
  if (bytes === 0) return '0 B';
  const units = ['B', 'KiB', 'MiB', 'GiB'], unit = Math.min(3, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toLocaleString('zh-CN', { maximumFractionDigits: unit ? 1 : 0 })} ${units[unit]}`;
}
async function copyPath(value, button) {
  try { await navigator.clipboard.writeText(value); button.textContent = '已复制'; }
  catch { feedback('#storage-feedback', '浏览器未允许复制，请选中路径手动复制。'); }
}
function renderStorage(data) {
  storageState = data;
  const partial = data.runtime.errors || data.runtime.skippedLinks;
  $('#storage-summary').textContent = `${partial ? '已统计运行文件' : '运行文件合计'} ${formatBytes(data.runtime.bytes)} · 内存缓存 ${formatBytes(data.memory.bytes)}`;
  $('#storage-root').textContent = data.runtime.path;
  $('#storage-root-copy').hidden = false;
  $('#storage-root-copy').onclick = () => copyPath(data.runtime.path, $('#storage-root-copy'));
  $('#cache-open').hidden = !data.local;
  $('#cache-open').disabled = cacheBusy || gatewayOffline;
  const size = info => info.bytes === null ? '无法统计' : info.exists === false ? '尚未生成' : formatBytes(info.bytes);
  const rows = [
    { name: 'Codex 界面来源', path: data.source.path, size: formatBytes(data.source.interfaceBytes), note: `只读使用 webview/ 的 ${data.source.interfaceFiles} 个界面文件；原安装包 ${formatBytes(data.source.bytes)}，不另存运行时副本。` },
    { name: '启动中心与网页适配', path: data.web.path, size: formatBytes(data.web.bytes), note: '仓库内的程序文件，包含本页样式和网页适配代码。' },
    { name: '访问配置', path: data.settings.path, size: size(data.settings), note: '访问密码哈希和设备访问设置；清理缓存时保留。' },
    { name: '网关运行信息', path: data.metadata.path, size: size(data.metadata), note: '记录网关运行信息和缓存标识；不保存聊天历史。' },
    { name: '启动与诊断日志', path: data.runtime.path, size: formatBytes(data.runtime.logs.bytes), note: data.runtime.logs.files ? `${data.runtime.logs.files} 个日志文件：${data.runtime.logs.paths.map(item => item.path.split(/[\\/]/).pop()).join('、')}` : '启动和连接时生成日志，当前尚无日志文件。' },
    { name: '网页上传附件', path: data.runtime.attachmentsPath, size: formatBytes(data.runtime.uploads.bytes), note: `${data.runtime.uploads.files} 个文件，聊天可能仍在使用；不属于缓存，清理按钮不会删除。` },
    { name: '网关资源缓存', path: '主电脑网关进程内存，不写入磁盘', size: formatBytes(data.memory.bytes), copy: false, note: `${data.memory.entries} 份缓存内容，上限 ${formatBytes(data.memory.limit)}；网关进程总内存 ${formatBytes(data.memory.processBytes)}，并非全部是缓存。` },
    { name: '当前浏览器的下载缓存', path: '当前设备的浏览器资料目录；网页无法读取实际路径', size: '浏览器未提供', copy: false, note: '网页无法准确统计大小。可请求浏览器清理；不支持时请在浏览器设置中清理本站缓存。' },
  ];
  if (!data.source.path) rows.shift();
  if (data.source.unpackedFiles) rows.splice(1, 0, { name: '未打包的界面资源', path: data.source.unpackedPath, size: formatBytes(data.source.unpackedBytes), note: `${data.source.unpackedFiles} 个界面文件由原 App 保存在安装包旁；按原包标注计入界面合计，只读复用。` });
  if (data.runtime.other.files) rows.push({ name: '其他运行文件', path: data.runtime.path, size: formatBytes(data.runtime.other.bytes), note: `${data.runtime.other.files} 个其他文件，仅统计，不自动删除。` });
  $('#storage-items').replaceChildren();
  for (const row of rows) {
    const item = document.createElement('article'); item.className = 'storage-item';
    const heading = document.createElement('div'); heading.className = 'storage-item-heading';
    const title = document.createElement('h3'); title.textContent = row.name;
    const amount = document.createElement('span'); amount.className = 'storage-size'; amount.textContent = row.size;
    heading.append(title, amount);
    const location = document.createElement('div'); location.className = 'storage-path';
    const code = document.createElement('code'); code.textContent = row.path; code.translate = row.copy === false; location.append(code);
    if (row.copy !== false) {
      const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'text-button'; copy.textContent = '复制';
      copy.onclick = () => copyPath(row.path, copy); location.append(copy);
    }
    const note = document.createElement('p'); note.className = 'hint'; note.textContent = row.note;
    item.append(heading, location, note); $('#storage-items').append(item);
  }
  const scanned = new Date(data.scannedAt).toLocaleTimeString('zh-CN', { hour12: false });
  $('#storage-note').textContent = `${scanned} 统计 · ${data.local ? '清理仅释放资源缓存，配置、附件和原 App 文件保留。' : '共享设备可查看位置与大小；清理网关缓存请在主电脑操作。'}${partial ? ` 有 ${data.runtime.skippedLinks} 个链接未进入、${data.runtime.errors} 处无法完整统计，显示已读部分。` : ''}`;
}
async function storageStatus(force = false) {
  if (closed || storageRequest) return storageRequest;
  $('#storage-refresh').disabled = true;
  storageRequest = request(`/api/storage${force ? '?refresh=1' : ''}`).then(renderStorage).catch(error => {
    feedback('#storage-feedback', `文件统计暂不可用：${error.message}`);
  }).finally(() => { storageRequest = null; $('#storage-refresh').disabled = closed; });
  return storageRequest;
}
async function status() {
  if (closed) return;
  if (statusRequest) return statusRequest;
  statusRequest = request('/api/status').then(render).catch(unavailable).finally(() => { statusRequest = null; });
  return statusRequest;
}
$('#retry-gateway').onclick = () => status();
$('#app-action').onclick = async () => {
  if (busy) return;
  busy = true; render(current); feedback('#action-message', '正在检测连接…');
  try {
    const result = await post('/api/app/start');
    feedback('#action-message', result.message || 'App 已连接。');
    await status();
  } catch (error) { unavailable(error); }
  finally { busy = false; if (current && !gatewayOffline) render(current); }
};
$('#connect').onclick = async () => {
  $('#connect').disabled = true;
  try { await post('/api/connect'); await status(); }
  catch (error) { unavailable(error); }
  finally { $('#connect').disabled = gatewayOffline; }
};
$('#access-form').onsubmit = async event => {
  event.preventDefault(); if (networkBusy) return;
  if (!current.lan && !$('#network-consent').checked) { feedback('#network-feedback', '请先勾选网络访问授权。'); return; }
  networkBusy = true; render(current); feedback('#network-feedback', '正在保存…');
  try {
    if (!current.lan && $('#password').value) { await post('/api/password', { password: $('#password').value }); $('#password').value = ''; }
    const enabled = !current.lan;
    await post('/api/network', { enabled, ...(enabled ? { authorized: $('#network-consent').checked } : {}) });
    requestedLan = enabled;
    feedback('#network-feedback', enabled ? '正在开启…' : '正在关闭…');
  } catch (error) { requestedLan = undefined; if (error instanceof GatewayUnavailable) unavailable(error); else feedback('#network-feedback', error.message); }
  finally { networkBusy = false; await status().catch(() => {}); }
};
$('#stop-open').onclick = () => $('#stop-dialog').showModal();
$('#storage-refresh').onclick = () => { feedback('#storage-feedback', ''); return storageStatus(true); };
$('#cache-open').onclick = () => {
  $('#cache-browser').checked = Boolean(globalThis.isSecureContext);
  $('#cache-dialog').showModal();
};
$('#cache-cancel').onclick = () => $('#cache-dialog').close();
$('#cache-confirm').onclick = async () => {
  if (cacheBusy || !current?.local) return;
  cacheBusy = true; $('#cache-confirm').disabled = true; $('#cache-open').disabled = true;
  try {
    const result = await post('/api/cache/clear', { browser: $('#cache-browser').checked });
    $('#cache-dialog').close();
    feedback('#storage-feedback', `已释放 ${formatBytes(result.clearedBytes)} 网关缓存。${result.browserRequested ? '已请求当前浏览器清理下载缓存，是否执行取决于浏览器支持。' : ''}正在使用时缓存会按需重新生成。`);
    await storageStatus(true);
  } catch (error) { feedback('#storage-feedback', error.message); $('#cache-dialog').close(); }
  finally { cacheBusy = false; $('#cache-confirm').disabled = gatewayOffline; $('#cache-open').disabled = gatewayOffline; }
};
$('#stop-cancel').onclick = () => $('#stop-dialog').close();
$('#stop-confirm').onclick = async () => {
  try {
    await post('/api/shutdown'); closed = true; clearInterval(poll); clearInterval(storagePoll); $('#stop-dialog').close();
    $('#step-title').textContent = '网关已停止'; $('#state-text').textContent = 'Codex App 继续运行。双击“启动 Codex2Web.cmd”可重开网关。';
    $('#app-action').hidden = true; $('#open-workspace').hidden = true; $('#state').textContent = '已停止'; $('#gateway-state').textContent = '网关已停止';
    for (const button of document.querySelectorAll('.dashboard-grid button')) button.disabled = true;
  } catch (error) { $('#stop-dialog').close(); unavailable(error); }
};
status();
globalThis.addEventListener?.('c2w:language-change', () => { if (current) render(current); });
const poll = setInterval(() => status(), 2500);
storageStatus();
const storagePoll = setInterval(() => { if (!document.hidden && !gatewayOffline && !cacheBusy) void storageStatus(); }, 15000);
