(() => {
  const key = 'codex2web.language';
  const detect = locale => /^zh-(?:cn|sg|hans)(?:-|$)/i.test(locale || '') ? 'zh-CN' : 'en';
  let language;
  try { language = localStorage.getItem(key); } catch {}
  if (!['zh-CN', 'en'].includes(language)) {
    language = detect(navigator.language || navigator.languages?.[0]);
    try { localStorage.setItem(key, language); } catch {}
  }
  const messages = {
    'Codex 安装已变化，请重新检测。': 'The Codex installation changed. Check again.',
    '在这台设备上记住登录 30 天': 'Remember this device for 30 days', '设备名称（可选）': 'Device name (optional)',
    '例如，我的手机': 'For example, my phone', '登录有效期至': 'Login expires on',
    '仅在私人设备上勾选。HTTP 未加密，请只使用可信网络或 VPN。': 'Only on private devices. HTTP is unencrypted. Use a trusted network or VPN.',
    '已记住的设备': 'Remembered devices', '暂无记住的设备。': 'No remembered devices.', '撤销': 'Revoke',
    '关闭设备访问或更改密码会退出所有远程设备。': 'Disabling access or changing the password signs out all remote devices.',
    '退出所有远程设备': 'Sign out all remote devices', '退出所有远程设备？': 'Sign out all remote devices?',
    '所有远程连接会立即断开，下次需要重新输入密码。': 'All remote devices will disconnect immediately and require a password next time.',
    '退出并忘记此设备': 'Sign out and forget this device', '全部退出': 'Sign out all', '已撤销设备授权。': 'Device access revoked.',
    '请重新选择设备。': 'Select a device again.', '已记住 32 台设备，请先在主电脑移除旧设备。': '32 devices saved. Remove an old device on the host first.',
    '请检查 Codex App': 'Check Codex App', '网关已启动，正在读取 Windows 应用信息。': 'Gateway running. Checking the Windows installation.',
    'Codex 安装资源不完整或无法读取，请等待更新完成后重新检测。': 'Some Codex files are missing or unreadable. Wait for the update to finish and check again.',
    '找不到可用的 Codex 桌面安装包。可用 --app 指定包含 resources/app.asar 的安装目录。': 'Codex desktop was not found. Use --app to select the folder containing resources/app.asar.',
    '当前 Codex 缺少必要的通信接口，请检查兼容性。': 'This Codex version lacks required communication channels. Check compatibility.',
    '运行中的 App 和界面版本不同，请完成更新后重新检测。': 'The running App and interface versions differ. Finish updating and check again.',
    '无法读取 Windows 应用信息，请检查系统提示后重新检测。': 'Cannot read Windows app information. Check system prompts and try again.',
    'Codex2Web · 启动中心': 'Codex2Web · Launch center', 'Codex2Web · 连接': 'Codex2Web · Connect',
    '在浏览器里，继续使用主电脑上的 Codex。': 'Continue using Codex on your host PC, from a browser.',
    '任务在主电脑执行': 'Tasks run on the host', '项目源码 ↗': 'Source code ↗', '项目信息': 'Project information',
    '明暗模式': 'Appearance', '亮色': 'Light', '暗色': 'Dark', '系统': 'System', '跟随系统': 'Follow system',
    '主题颜色': 'Theme color', '每种颜色搭配明暗两套，此浏览器会记住选择。': 'Each color includes light and dark shades. This browser remembers your choice.',
    '红色': 'Red', '橙色': 'Orange', '黄色': 'Yellow', '黄绿色': 'Lime', '绿色': 'Green', '青绿色': 'Teal', '青色': 'Cyan',
    '蓝色': 'Blue', '靛蓝色': 'Indigo', '紫色': 'Purple', '粉色': 'Pink', '玫红色': 'Rose', '棕色': 'Brown', '灰色': 'Gray',
    '（浅色 / 深色）': ' (light / dark)',
    '连接状态': 'Connection', '检测中': 'Checking', '正在检测 Codex App': 'Checking Codex App', '请稍候。': 'Please wait.',
    '启动并连接': 'Start and connect', '打开工作区': 'Open workspace', '停止网关': 'Stop gateway',
    '网关运行中': 'Gateway running', '检测 App': 'Checking App', '主电脑需保持运行': 'Keep the host PC running',
    '文件与缓存': 'Files and cache', '正在读取主电脑的保存位置与占用。': 'Reading host file locations and sizes.',
    '刷新统计': 'Refresh', '清理缓存': 'Clear cache', '运行目录': 'Runtime folder', '正在检测…': 'Checking…', '复制路径': 'Copy path',
    '读取文件信息，不会修改文件。': 'Reading file metadata without modifying files.',
    '仅主电脑可以清理网关缓存；浏览器缓存由各设备的浏览器管理。': 'Gateway cache can only be cleared on the host. Each device manages its own browser cache.',
    '连接与诊断': 'Connection diagnostics', '本机网页': 'Local page', '重新检测连接': 'Check connection', 'Codex2Web / 连接日志': 'Codex2Web / connection log',
    '只读': 'Read-only', '连接诊断日志': 'Connection diagnostic log', '其他设备访问': 'Other devices', '仅本机': 'Local only',
    '访问密码': 'Access password', '至少 10 个字符': 'At least 10 characters',
    '允许通过主电脑的所有网络地址（含局域网和 VPN）访问，连接时须验证密码。': 'Allow password-protected access through all host network addresses, including LAN and VPN.',
    '同一网络选择 Wi-Fi／以太网地址；异地先连接 VPN，再选择 VPN 地址。支持 100.* 网段和 IPv6，地址自动更新。': 'On the same network, use a Wi-Fi / Ethernet address. Elsewhere, connect your VPN first. Supports 100.* and IPv6; addresses update automatically.',
    '开启后，这里会列出其他设备可用的访问地址。': 'Enable access to list addresses for other devices.',
    '停止网关？': 'Stop the gateway?', '网页和手机将断开连接，Codex App 继续运行。': 'Web and phone connections will disconnect. Codex App keeps running.',
    '取消': 'Cancel', '清理界面缓存': 'Clear interface cache',
    '释放主电脑网关中的资源缓存。密码、上传附件和 Codex 原文件会保留，正在进行的任务继续运行。': 'Release the host gateway resource cache. Passwords, uploads and original Codex files are kept; tasks keep running.',
    '同时请求当前浏览器清理本站下载缓存（需浏览器支持）。': 'Also ask this browser to clear the site download cache, if supported.',
    '其他设备的浏览器缓存需各自清理。下次打开工作区会重新获取资源；使用过程中缓存会按需重新生成。': 'Clear other devices’ caches in their own browsers. Resources are downloaded again and cached as needed.',
    '连接主电脑': 'Connect to the host', '输入在主电脑设置的访问密码。': 'Enter the access password configured on the host PC.', '连接': 'Connect',
    '连接中…': 'Connecting…', '连接失败，请重试。': 'Connection failed. Please try again.', '无法连接网关，请检查主电脑和网络。': 'Cannot connect to the gateway. Check the host and network.',
    '网关响应超时。': 'The gateway response timed out.', '无法连接网关。': 'Cannot connect to the gateway.', '操作未完成，请重试。': 'The action did not complete. Please try again.',
    '网关连接中断': 'Gateway disconnected', 'App 状态待重新检测': 'App status needs checking', '网关断开': 'Gateway disconnected',
    '网关未连接': 'Gateway not connected', '请检查主电脑的网关和网络。': 'Check the host gateway and network.', '重新检测': 'Check again',
    '双击“启动 Codex2Web.cmd”重开网关，不用退出 Codex App。': 'Reopen the gateway with “启动 Codex2Web.cmd”. You can leave Codex App running.',
    '检查与主电脑的网络连接，并在主电脑重开 Codex2Web。': 'Check the network connection and reopen Codex2Web on the host.',
    '操作未自动重试。': 'The action was not retried automatically.', '网关已恢复。': 'Gateway connected again.',
    '已连接': 'Connected', '正在连接': 'Connecting', '待连接': 'Not connected',
    'Codex App 已连接': 'Codex App connected', '正在连接 Codex App': 'Connecting to Codex App', '需要重开 Codex App': 'Restart Codex App to connect', 'Codex App 尚未运行': 'Codex App is not running',
    '点击“打开工作区”会新开标签页，在侧边栏选择现有聊天。此页面可继续管理网关。': 'Open the workspace in a new tab, then choose an existing chat. Keep this page open to manage the gateway.',
    '连接完成后可打开工作区。': 'Open the workspace when the connection is ready.',
    '任务结束后，保存工作并完全退出 App。保留此网页，再点“启动并连接”。': 'When tasks finish, save your work and fully quit the App. Keep this page open, then click “Start and connect”.',
    '点击“启动并连接”，由网关打开桌面 App。': 'Click “Start and connect” to open the desktop App.',
    '无法确认 Codex 的 Windows 应用注册信息，请检查安装状态后重新检测。': 'Windows registration for Codex could not be verified. Check the installation and try again.',
    'Windows 未能激活 Codex，请检查应用执行别名或修复应用注册后重试。': 'Windows could not activate Codex. Check its app execution alias or repair the app registration and try again.',
    '等待主电脑连接': 'Waiting for the host', '请在主电脑的启动页面连接 Codex App。': 'Connect Codex App from the host launch center.',
    'App 已运行': 'App running', 'App 未运行': 'App not running', '已开启': 'Enabled', '（可留空）': ' (optional)',
    '留空使用已设密码': 'Leave empty to keep the current password', '填写新密码可更换。': 'Enter a new password to change it.', '其他设备连接时需输入此密码。': 'Other devices must enter this password.',
    '切换中…': 'Switching…', '关闭设备访问': 'Disable device access', '开启设备访问': 'Enable device access', '设置密码并开启': 'Set password and enable',
    '在其他设备的浏览器打开可连通的地址：': 'Open a reachable address in the other device’s browser:',
    '未检测到可分享的地址，请检查主电脑的网络或 VPN。': 'No shareable addresses found. Check the host network or VPN.', '复制': 'Copy', '已复制': 'Copied', '请选中地址复制。': 'Select the address to copy it.',
    '浏览器未允许复制，请选中路径手动复制。': 'Copy is unavailable. Select the path and copy it manually.',
    'Codex 界面来源': 'Codex interface source', '启动中心与网页适配': 'Launch center and bridge', '访问配置': 'Access settings',
    '网关运行信息': 'Gateway runtime metadata', '启动与诊断日志': 'Startup and diagnostic logs', '网页上传附件': 'Browser uploads', '网关资源缓存': 'Gateway resource cache', '当前浏览器的下载缓存': 'Browser download cache',
    '无法统计': 'Unavailable', '尚未生成': 'Not created yet', '浏览器未提供': 'Not exposed by browser',
    '仓库内的程序文件，包含本页样式和网页适配代码。': 'Repository program files, including this page and the browser bridge.',
    '访问密码哈希和设备访问设置；清理缓存时保留。': 'Password hash and device access settings; preserved when clearing cache.',
    '记录网关运行信息和缓存标识；不保存聊天历史。': 'Gateway metadata and cache revision; no chat history.',
    '启动和连接时生成日志，当前尚无日志文件。': 'Logs are created at startup and connection. None yet.',
    '主电脑网关进程内存，不写入磁盘': 'Host gateway memory, not saved to disk',
    '当前设备的浏览器缓存目录；网页无法读取实际路径': 'Managed by this device’s browser; the actual path is unavailable',
    '当前设备的浏览器资料目录；网页无法读取实际路径': 'This device’s browser profile; the actual path is unavailable',
    '未打包的界面资源': 'Unpacked interface resources', '其他运行文件': 'Other runtime files',
    '网页无法准确统计大小。可请求浏览器清理；不支持时请在浏览器设置中清理本站缓存。': 'The exact size is unavailable. Ask the browser to clear it, or use browser settings if unsupported.',
    '清理仅释放资源缓存，配置、附件和原 App 文件保留。': 'Clearing only releases resource cache. Settings, uploads and original App files are kept.',
    '共享设备可查看位置与大小；清理网关缓存请在主电脑操作。': 'Shared devices can view paths and sizes. Clear gateway cache on the host.',
    '请先勾选网络访问授权。': 'Authorize network access first.', '正在检测连接…': 'Checking connection…', 'App 已连接。': 'App connected.',
    '正在保存…': 'Saving…', '正在开启…': 'Enabling…', '正在关闭…': 'Disabling…',
    '网关已停止': 'Gateway stopped', '已停止': 'Stopped', 'Codex App 继续运行。双击“启动 Codex2Web.cmd”可重开网关。': 'Codex App keeps running. Reopen the gateway with “启动 Codex2Web.cmd”.',
    '已请求当前浏览器清理下载缓存，是否执行取决于浏览器支持。': 'Asked this browser to clear its download cache; execution depends on browser support.', '正在使用时缓存会按需重新生成。': 'Resources are cached again as needed.',
    '资源指纹': 'Resource fingerprint', '本地调试端口': 'Local debugging port', '网页传输': 'Transport', '待处理': 'Pending', '最近网页等待': 'Browser wait', '网关排队': 'Gateway queue', 'App 转交': 'App dispatch',
    '请先连接本设备': 'Connect this device first', '访问密码不正确': 'Incorrect access password', '请先在主电脑设置访问密码': 'Set an access password on the host first',
    '访问授权已失效，请刷新页面。': 'Authorization expired. Reload this page.',
    '请求超过大小限制': 'Request exceeds the size limit', '网页连接已失效，请刷新。': 'This page connection expired. Reload it.',
    '不允许的访问地址': 'This access address is not allowed', '跨站请求已拒绝': 'Cross-site request rejected',
    '操作积压，请检查网络后重新连接。': 'Operations queued up. Check the network and reconnect.', '网页连接已关闭，操作未转发。': 'Page connection closed; the action was not forwarded.',
    '请在主电脑清理网关缓存。': 'Clear gateway cache on the host PC.', '无效的清理选项。': 'Invalid cache clearing option.', '网关正在处理，请稍后再试。': 'The gateway is busy. Please try again shortly.',
    '请在主电脑连接 Codex App。': 'Connect Codex App on the host PC.', '请在主电脑设置密码': 'Set the password on the host PC', '请在主电脑管理设备访问。': 'Manage device access on the host PC.',
    '无效的访问设置。': 'Invalid access setting.', '请先设置访问密码。': 'Set an access password first.', '请先授权通过主电脑的所有网络地址访问。': 'Authorize access through the host network addresses first.',
    '正在切换，请稍候。': 'Switching, please wait.', '请在主电脑关闭网关': 'Stop the gateway on the host PC', '网页已使用实时连接。': 'This page already uses a real-time connection.',
    'Codex 尚未连接': 'Codex is not connected', 'App 资源已更新，请重新打开工作区。': 'App resources changed. Open the workspace again.', '资源不存在': 'Resource not found',
    '无法检查 Codex App 是否运行，已暂停启动以避免重复打开。请稍后重试；仍失败时关闭并重新打开网关。': 'Could not check whether Codex App is running. Launch was paused to prevent duplicates. Try again shortly, or reopen the gateway.',
    'Codex App 仍在运行。任务结束后完全退出 App，再点“启动并连接”。': 'Codex App is still running. Fully quit it when tasks finish, then click “Start and connect”.',
    'Codex App 正在启动，请稍候，无需重复点击。': 'Codex App is starting. Please wait; no need to click again.', '正在启动 Codex App…': 'Starting Codex App…',
    '访问密码需为 10–256 个字符。': 'The access password must contain 10–256 characters.', '尝试次数过多，请一分钟后重试。': 'Too many attempts. Please try again in one minute.',
  };
  const fragments = Object.entries(messages).sort((a, b) => b[0].length - a[0].length);
  const patterns = [
    [/^只读使用 webview\/ 的 (\d+) 个界面文件；原安装包 (.+)，不另存运行时副本。$/, (_, count, bytes) => `Read-only access to ${count} interface files in webview/; original package ${bytes}. No runtime copy.`],
    [/^(\d+) 个文件，聊天可能仍在使用；不属于缓存，清理按钮不会删除。$/, (_, count) => `${count} files that chats may still use. These are not cache and will not be deleted.`],
    [/^(\d+) 份缓存内容，上限 (.+)；网关进程总内存 (.+)，并非全部是缓存。$/, (_, count, limit, memory) => `${count} cached resources, limit ${limit}; process memory ${memory} includes more than cache.`],
    [/^(\d+) 个日志文件：(.+)$/, (_, count, names) => `${count} log files: ${names}`],
    [/^(\d+) 个界面文件由原 App 保存在安装包旁；按原包标注计入界面合计，只读复用。$/, (_, count) => `${count} files are stored beside the App package and included in the declared interface total. Read-only reuse.`],
    [/^(\d+) 个其他文件，仅统计，不自动删除。$/, (_, count) => `${count} other files; counted only, not deleted automatically.`],
    [/^([\s\S]*) 有 (\d+) 个链接未进入、(\d+) 处无法完整统计，显示已读部分。$/, (_, text, links, errors) => `${translate(text)} Skipped ${links} links; ${errors} incomplete items. Showing counted files.`],
    [/^(已统计运行文件|运行文件合计) (.+) · 内存缓存 (.+)$/, (_, partial, files, cache) => `${partial === '已统计运行文件' ? 'Counted runtime files' : 'Runtime files'} ${files} · Memory cache ${cache}`],
    [/^文件统计暂不可用：(.+)$/, (_, error) => `File statistics unavailable: ${translate(error)}`],
    [/^已释放 (.+?) 网关缓存。([\s\S]*)$/, (_, bytes, rest) => `Released ${bytes} of gateway cache. ${translate(rest)}`],
    [/^(.+) 统计 · ([\s\S]*)$/, (_, time, rest) => `${time} snapshot · ${translate(rest)}`],
    [/^尚未连接 App，请在启动中心按“你的下一步”操作（本地端口 (\d+)）。$/, (_, port) => `App not connected. Follow the launch center instructions (local port ${port}).`],
    [/^已直接连接正在运行的 Codex (.*)$/, (_, version) => `Connected directly to the running Codex ${version}`],
  ];
  function translate(value, partial = true) {
    const text = String(value ?? '');
    if (language === 'zh-CN') return text;
    if (messages[text]) return messages[text];
    for (const [pattern, replace] of patterns) if (pattern.test(text)) return text.replace(pattern, replace);
    if (!partial) return text;
    let result = text;
    for (const [from, to] of fragments) result = result.replaceAll(from, to);
    return result;
  }
  const originals = new WeakMap(), attributes = new WeakMap();
  const excluded = element => element?.closest('script,style,[translate="no"],#diagnostics,.address-row a,#local-url');
  function textNode(node) {
    if (excluded(node.parentElement)) return;
    let record = originals.get(node);
    if (!record || node.nodeValue !== record.rendered) record = { original: node.nodeValue };
    record.rendered = translate(record.original); originals.set(node, record);
    if (node.nodeValue !== record.rendered) node.nodeValue = record.rendered;
  }
  function attribute(element, name) {
    if (excluded(element)) return;
    const value = element.getAttribute(name); if (value === null) return;
    const records = attributes.get(element) || {};
    let record = records[name];
    if (!record || value !== record.rendered) record = { original: value };
    record.rendered = translate(record.original); records[name] = record; attributes.set(element, records);
    if (value !== record.rendered) element.setAttribute(name, record.rendered);
  }
  function walk(node) {
    if (node.nodeType === Node.TEXT_NODE) { textNode(node); return; }
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) textNode(walker.currentNode);
    const elements = node.querySelectorAll?.('[title],[placeholder],[aria-label]') || [];
    for (const element of [node, ...elements]) if (element.nodeType === Node.ELEMENT_NODE) {
      for (const name of ['title', 'placeholder', 'aria-label']) attribute(element, name);
    }
  }
  function applyLanguage() {
    document.documentElement.lang = language; walk(document);
    const button = document.getElementById('language-toggle');
    const label = document.getElementById('language-current');
    if (label) label.textContent = language === 'en' ? 'English' : '简体中文';
    if (button) button.title = language === 'en' ? 'Switch to 简体中文' : '切换到 English';
  }
  function setLanguage(next) {
    if (!['zh-CN', 'en'].includes(next)) return;
    language = next;
    try { localStorage.setItem(key, language); } catch {}
    applyLanguage(); window.dispatchEvent(new Event('c2w:language-change'));
  }
  window.__C2W_I18N__ = { t: translate, setLanguage, detect, get language() { return language; } };
  document.documentElement.lang = language;
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'characterData') textNode(record.target);
      else if (record.type === 'attributes') attribute(record.target, record.attributeName);
      else for (const node of record.addedNodes) if (node.isConnected) walk(node);
    }
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['title', 'placeholder', 'aria-label'] });
  document.addEventListener('DOMContentLoaded', () => {
    applyLanguage();
    const button = document.getElementById('language-toggle');
    if (button) button.onclick = () => setLanguage(language === 'en' ? 'zh-CN' : 'en');
  }, { once: true });
  window.addEventListener('storage', event => { if (event.key === key && ['zh-CN', 'en'].includes(event.newValue)) { language = event.newValue; applyLanguage(); window.dispatchEvent(new Event('c2w:language-change')); } });
})();
