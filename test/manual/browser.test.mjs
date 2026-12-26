import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { DesktopBridge } from '../../src/desktop-bridge.mjs';
import { CdpClient } from '../../src/cdp.mjs';
import { writeAsar } from '../helpers/asar-fixture.mjs';
import { startGateway } from '../../src/server.mjs';
import { temporary, removeTemporary, tempRoot } from '../helpers/temporary.mjs';
import { AsarReader } from '../../src/asar.mjs';
import { extractStartupIcon, fallbackIcon } from '../../src/icon.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 15000) { const end = Date.now() + timeout; while (Date.now() < end) { try { const result = await fn(); if (result) return result; } catch {} await wait(100); } throw new Error('Condition timed out'); }
async function availablePort() { const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port; }

const desktopHtml = `<!doctype html><title>fixture-app</title><script>
window.received=[];window.liveCounter=42;
addEventListener('message', event => {
  const { type, hostId, generation } = event.data || {};
  if (type === 'codex_desktop:connect-app-data-worker' && event.ports.length === 2) {
    event.ports.forEach((port, i) => { port.onmessage = message => port.postMessage([i, message.data]); });
  }
  if (type === 'codex_desktop:connect-app-server-manager' && event.ports.length === 1) {
    event.ports[0].onmessage = message => event.ports[0].postMessage([hostId, generation, message.data]);
  }
});
window.electronBridge={
isNewFeatureEnabled:()=>false,getLiveCounter:()=>liveCounter,getPlatform:()=>'win32',
getSentryInitOptions:()=>({appVersion:'fixture-1'}),getBuildFlavor:()=>'prod',getSystemThemeVariant:()=>'light',getAppSessionId:()=>'fixture-session',getInitialSidebarBootstrap:()=>null,getSharedObjectSnapshotValue:key=>key==='theme'?'light':undefined,
sendMessageFromView:async value=>{received.push(value);if(value.type==='flow-probe')return value.sequence;window.dispatchEvent(new MessageEvent('message',{data:{type:'echo',text:value.text}}));},
connectGitWorker:async requestId=>{const {port1,port2}=new MessageChannel();port2.onmessage=e=>port2.postMessage(e.data);port2.start();window.postMessage({type:'codex_desktop:git-worker-port',requestId},location.origin,[port1]);return true;}
};
addEventListener('message',e=>{if(e.data?.type==='connect-app-host'){const p=e.data.port||e.ports[0];p.onmessage=e=>p.postMessage(e.data);p.start();p.postMessage({type:'host-ready'});}});
</script>`;
const webHtml = String.raw`<!doctype html><html><head><title>mapped-ui</title></head><body><div data-composer-input><textarea id="draft"></textarea></div><button id="send">发送</button><pre id="output"></pre><script>
window.probePort=async type=>{const id=crypto.randomUUID();return new Promise(async(resolve,reject)=>{
const timer=setTimeout(()=>reject(Error('port timeout')),10000);
const use=p=>{p.onmessage=e=>{if(e.data?.type==='host-ready')return;clearTimeout(timer);resolve({bytes:[...e.data.bytes],integer:String(e.data.integer)});p.close();};p.start();p.postMessage({bytes:new Uint8Array([1,2,255]),integer:777777777777777777n});};
if(type==='git'){const listener=e=>{if(e.data?.type==='codex_desktop:git-worker-port'&&e.data.requestId===id){removeEventListener('message',listener);use(e.ports[0]);}};addEventListener('message',listener);await electronBridge.connectGitWorker(id);}else{const {port1,port2}=new MessageChannel();use(port2);window.postMessage({type:'connect-app-host',port:port1},location.origin,[port1]);}
});};
window.probeAppHostStartup=()=>new Promise((resolve,reject)=>{
const {port1,port2}=new MessageChannel();let ready=false,echo=false;const timer=setTimeout(()=>reject(Error('startup response lost')),5000);
port2.onmessage=e=>{if(e.data?.type==='host-ready')ready=true;if(e.data?.type==='startup-probe')echo=true;if(ready&&echo){clearTimeout(timer);port2.close();resolve({ready,echo});}};
port2.start();window.postMessage({type:'connect-app-host',port:port1},location.origin,[port1]);port2.postMessage({type:'startup-probe'});
});
window.probeSplitPorts = async () => {
  const roundtrip = async (type, count) => {
    const channels = Array.from({ length: count }, () => new MessageChannel());
    window.postMessage({ type, hostId: 'local', generation: 42 }, location.origin, channels.map(c => c.port2));
    return Promise.all(channels.map(({ port1 }, i) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No reply from ' + type)), 5000);
      port1.onmessage = event => { clearTimeout(timer); port1.close(); resolve(event.data); };
      port1.postMessage('ping' + i);
    })));
  };
  return [await roundtrip('codex_desktop:connect-app-data-worker', 2),
    await roundtrip('codex_desktop:connect-app-server-manager', 1)];
};
window.probeBurst=count=>new Promise((resolve,reject)=>{
const {port1,port2}=new MessageChannel();const values=[];let started;
const timer=setTimeout(()=>reject(Error('burst timeout: '+document.querySelector('#codex2web-status')?.textContent)),10000);
port2.onmessage=e=>{if(e.data?.type==='host-ready'){started=performance.now();for(let i=0;i<count;i++)port2.postMessage({sequence:i});return;}values.push(e.data.sequence);if(values.length===count){clearTimeout(timer);port2.close();resolve({values,elapsed:performance.now()-started});}};
port2.start();window.postMessage({type:'connect-app-host',port:port1},location.origin,[port1]);
});
window.probeCalls=count=>Promise.all(Array.from({length:count},(_,sequence)=>electronBridge.sendMessageFromView({type:'flow-probe',sequence})));
window.probeLargeEvent=size=>new Promise(async(resolve,reject)=>{
const timer=setTimeout(()=>reject(Error('large event timeout')),10000);
const listener=e=>{if(e.data?.type==='echo'&&e.data.text?.length===size){clearTimeout(timer);removeEventListener('message',listener);resolve(size);}};
addEventListener('message',listener);await electronBridge.sendMessageFromView({type:'test-message',text:'X'.repeat(size)});
});
window.probeSerialHttp=async(count,lastDeliveryDelay=0)=>{
const html=await(await fetch('/codex/index.html')).text();const cfg=JSON.parse(/window\.__C2W_CONFIG__=(.*?);<\/script>/.exec(html)[1]);
const id=crypto.randomUUID();const values=[];const events=new EventSource('/api/events?clientId='+cfg.clientId);
let connected;const ready=new Promise(resolve=>{connected=resolve;});
let delivered;const delivery=new Promise(resolve=>{delivered=resolve;});
events.onmessage=e=>{const m=JSON.parse(e.data);if(m.type==='connected')connected();if(m.type==='port'&&m.portId===id&&m.data.sequence!==undefined){const append=()=>{values.push(m.data.sequence);if(values.length===count)delivered();};if(m.data.sequence===count-1&&lastDeliveryDelay)setTimeout(append,lastDeliveryDelay);else append();}};
const post=async body=>{const r=await fetch('/api/native',{method:'POST',headers:{'Content-Type':'application/json','X-C2W-CSRF':cfg.csrf},body:JSON.stringify({...body,clientId:cfg.clientId})});if(!r.ok)throw Error('legacy request failed');return r.json();};
try{await ready;await post({operation:'connect',portId:id});const started=performance.now();for(let i=0;i<count;i++)await post({operation:'send',portId:id,data:{sequence:i}});let timer;try{if(count)await Promise.race([delivery,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('HTTP acknowledged but SSE delivery timed out')),5000);})]);}finally{clearTimeout(timer);}return {values,elapsed:performance.now()-started};}
finally{events.close();await fetch('/api/client-close',{method:'POST',headers:{'Content-Type':'application/json','X-C2W-CSRF':cfg.csrf},body:JSON.stringify({clientId:cfg.clientId})});}
};
document.querySelector('#send').onclick=()=>electronBridge.sendMessageFromView({type:'test-message',text:'映射消息'});
addEventListener('message',e=>{if(e.data?.type==='echo')document.querySelector('#output').textContent=e.data.text;});
</script></body></html>`;

test('direct App attachment, mapped browser input, native Git ports and connection cleanup', { timeout: 120000 }, async t => {
  const candidates = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
  // Hosted Windows images can be updating Chrome on first launch. Prefer their
  // installed system browser in CI; do not install or use a user's profile.
  const chrome = (process.env.CI ? candidates.toReversed() : candidates).find(fs.existsSync);
  if (!chrome) { t.skip('No installed browser for protocol conformance test'); return; }
  const dir = temporary(null, 'integration');
  const fixture = http.createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(desktopHtml); });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const debugPort = await availablePort();
  let browser, browserOutput = '';
  try {
    browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--disable-extensions', '--disable-sync', '--disable-default-apps', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${path.join(dir, 'profile')}`, `http://127.0.0.1:${fixture.address().port}/fixture-app`], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    browser.stderr.on('data', data => { browserOutput = (browserOutput + data.toString()).slice(-4096); });
  }
  catch (error) { console.error('BROWSER SPAWN', error); fixture.close(); throw error; }
  let bridge, gateway, client, dashboardClient;
  async function reloadGateway() {
    const previous = await client.evaluate('performance.timeOrigin');
    await client.command('Page.reload');
    await until(() => client.evaluate(`performance.timeOrigin!==${JSON.stringify(previous)}&&document.readyState==='complete'&&Boolean(window.__C2W_I18N__&&window.__C2W_THEME__)`));
  }
  let proxy;
  const proxySockets = new Set(), proxyTimers = new Set();
  let downstreamBytes = 0, upstreamBytes = 0;
  t.after(async () => {
    if (client) await client.command('Browser.close').catch(() => {});
    dashboardClient?.close();
    for (const timer of proxyTimers) clearTimeout(timer);
    for (const socket of proxySockets) socket.destroy();
    if (proxy) await new Promise(resolve => proxy.close(resolve));
    if (gateway) await gateway.stop(); else if (bridge) await bridge.stop();
    fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve));
    if (browser.exitCode === null) await Promise.race([new Promise(resolve => browser.once('exit', resolve)), wait(3000)]);
    if (browser.exitCode === null) browser.kill();
    await removeTemporary(dir);
  });
  try {
  try {
    await until(async () => (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) })).ok, 45000);
  } catch (error) {
    throw new Error(`Isolated browser debugger did not start within 45 seconds: ${path.basename(chrome)}, exit=${browser.exitCode}; ${browserOutput || 'no browser stderr'}`, { cause: error });
  }
  bridge = new DesktopBridge({ port: debugPort, targetFilter: target => target.url?.includes('/fixture-app') });
  await until(async () => { await bridge.connect(); return bridge.state === 'ready'; });
  assert.equal(bridge.snapshot.version, 'fixture-1');
  const nativeRequest = bridge.request.bind(bridge);
  bridge.request = async (operation, args) => {
    const result = await nativeRequest(operation, args);
    if (operation === 'connect') await wait(100); // SSE startup traffic precedes the connect HTTP response.
    return result;
  };
  const asarPath = path.join(dir, 'app.asar');
  const runtimeDir = path.join(dir, 'runtime');
  let startupLogo = '<svg class="startup-loader__base" viewBox="0 0 21 21" hidden><path d="M0 0L21 21Z"/></svg>';
  if (process.env.CODEX2WEB_UI_PREVIEW_APP_ASAR) {
    const reader = new AsarReader(process.env.CODEX2WEB_UI_PREVIEW_APP_ASAR);
    try {
      const icon = extractStartupIcon(reader.read('webview/index.html').toString('utf8'));
      startupLogo = icon ? icon.toString().replace('<svg ', '<svg class="startup-loader__base" hidden ') : '';
    } finally { reader.close(); }
  }
  writeAsar(asarPath, { 'webview/index.html': webHtml.replace('</body>', `${startupLogo}</body>`), 'webview/assets/test.css': 'body{color:red}' });
  gateway = await startGateway({ port: 0, bridge, dataRoot: runtimeDir,
    networkInterfaces: () => ({ ethernet: [{ address: '192.168.1.20', internal: false }], vpn: [{ address: '100.86.0.2', internal: false }, { address: 'fd00::7', internal: false }], ipv6: Array.from({ length: 10 }, (_, i) => ({ address: `2408:8256:2682:3fd2:abcd:1234:5678:${i + 10}`, internal: false })) }),
    settingsFile: path.join(runtimeDir, 'settings.json'), metadataFile: path.join(runtimeDir, 'gateway.json'), app: { asarPath, version: 'fixture-1', fingerprint: 'fixture-hash' } });
  const index = await fetch(gateway.address);
  const cookie = index.headers.get('set-cookie').split(';')[0];
  const status = await (await fetch(`${gateway.address}/api/status`, { headers: { cookie } })).json();
  assert.equal((await fetch(`${gateway.address}/api/password`, { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: '{"password":"test-only-password"}' })).status, 403);
  assert.equal((await fetch(`${gateway.address}/api/status`, { headers: { cookie, Origin: 'http://malicious.example' } })).status, 403);
  const html = await (await fetch(`${gateway.address}/codex/index.html`, { headers: { cookie } })).text();
  assert.ok(html.includes('/bridge.js')); assert.ok(html.includes('mapped-ui'));
  assert.match(html, /rel="icon"[^>]*href="\/favicon.svg"/);
  const favicon = await fetch(`${gateway.address}/favicon.svg`);
  assert.equal(favicon.headers.get('content-type'), 'image/svg+xml');
  assert.equal(await favicon.text(), (extractStartupIcon(startupLogo) || fallbackIcon).toString());
  assert.equal(await (await fetch(`${gateway.address}/codex/assets/test.css`, { headers: { cookie } })).text(), 'body{color:red}');
  // Open a separate real browser page for the mapped UI; it is not the App target.
  const target = await bridge.client.command('Target.createTarget', { url: gateway.address });
  const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  client = await new CdpClient(pages.find(page => page.id === target.targetId).webSocketDebuggerUrl).connect();
  await client.command('Page.enable');
  await until(() => client.evaluate('Boolean(window.__C2W_I18N__&&window.__C2W_THEME__)'));
  assert.equal(await client.evaluate('window.__C2W_I18N__.language===window.__C2W_I18N__.detect(navigator.language)'), true, 'first visit detects the browser language');
  await client.evaluate('window.__C2W_I18N__.setLanguage("zh-CN")');
  await until(() => client.evaluate('Boolean(document.querySelector("#open-workspace") && !document.querySelector("#open-workspace").hidden)'));
  await until(() => client.evaluate('document.querySelector(".brand-mark img").naturalWidth>0'));
  assert.equal(await client.evaluate('document.querySelector(".connection .actions #stop-open")!==null'), true, 'stop gateway is beside the connection action');
  assert.equal(await client.evaluate('getComputedStyle(document.querySelector("#stop-open")).backgroundColor!==getComputedStyle(document.querySelector("#connect")).backgroundColor'), true, 'stop gateway has a distinct background');
  assert.equal(await client.evaluate('!document.querySelector("#storage-panel").open&&!document.querySelector(".diagnostics-card details")&&document.querySelector(".terminal pre").clientHeight>0&&!document.querySelector("footer")'), true, 'files are collapsed and terminal diagnostics are always visible');
  assert.equal(await client.evaluate('document.querySelector(".project-links").getBoundingClientRect().y<document.querySelector(".connection").getBoundingClientRect().y'), true);
  const contrasts = await client.evaluate(`(()=>{
    const luminance=rgb=>{const parts=rgb.match(/[\\d.]+/g).slice(0,3).map(Number).map(value=>{value/=255;return value<=.04045?value/12.92:((value+.055)/1.055)**2.4});return parts[0]*.2126+parts[1]*.7152+parts[2]*.0722};
    const results=[];for(const mode of ['light','dark'])for(const color of __C2W_THEME__.colors){__C2W_THEME__.choose(mode,color.id);const style=getComputedStyle(document.querySelector('#open-workspace')),a=luminance(style.color),b=luminance(style.backgroundColor);results.push({mode,color:color.id,ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)});}return results;
  })()`);
  assert.equal(contrasts.length, 28);
  for (const value of contrasts) assert.ok(value.ratio>=4.5, `${value.mode} ${value.color} text contrast ${value.ratio}`);
  await client.evaluate('document.querySelector("#theme-colors").open=true;document.querySelector("[data-theme-color=purple]").click();document.querySelector("[data-theme-mode=dark]").click();document.querySelector("#language-toggle").click()');
  await until(() => client.evaluate('document.documentElement.lang==="en"&&document.querySelector("#step-title").textContent==="Codex App connected"'));
  await reloadGateway();
  await until(() => client.evaluate('window.__C2W_THEME__?.preference.mode==="dark"&&window.__C2W_THEME__?.preference.color==="purple"&&window.__C2W_I18N__?.language==="en"&&document.querySelector("#open-workspace")&&!document.querySelector("#open-workspace").hidden'));
  assert.equal(await client.evaluate('document.documentElement.dataset.theme'), 'dark', 'saved explicit dark mode wins over system preference');
  await client.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await client.evaluate('document.querySelector("[data-theme-mode=system]").click()');
  await until(() => client.evaluate('document.documentElement.dataset.theme==="light"'));
  await client.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await until(() => client.evaluate('document.documentElement.dataset.theme==="dark"'));
  await client.evaluate('document.querySelector("[data-theme-mode=light]").click()');
  assert.equal(await client.evaluate('document.documentElement.dataset.theme'), 'light');
  for (const [locale, expected] of [['zh-CN','zh-CN'], ['zh-TW','en'], ['fr-FR','en']]) {
    const override = await client.command('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.removeItem('codex2web.language');Object.defineProperty(navigator,'language',{value:${JSON.stringify(locale)},configurable:true})` });
    await reloadGateway();
    await until(() => client.evaluate(`window.__C2W_I18N__?.language===${JSON.stringify(expected)}&&document.querySelector('#language-toggle')`));
    await client.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: override.identifier });
  }
  await client.evaluate('window.__C2W_I18N__.setLanguage("zh-CN");window.__C2W_THEME__.choose("system","green")');
  await client.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await until(() => client.evaluate('document.querySelector("#gateway-state").textContent==="网关运行中"'));
  await client.evaluate('document.querySelector("#storage-panel").open=true');
  await client.evaluate('document.querySelector("#stop-open").click()');
  assert.equal(await client.evaluate('document.querySelector("#stop-dialog").open'), true);
  await client.evaluate('document.querySelector("#stop-cancel").click()');
  await client.evaluate('document.querySelector("#password").value="fixture-browser-password";document.querySelector("#access-form").requestSubmit()');
  assert.equal(await client.evaluate('document.querySelector("#network-consent").validity.valueMissing'), true);
  assert.equal((await (await fetch(`${gateway.address}/api/status`, { headers: { cookie } })).json()).lan, false);
  await client.evaluate('document.querySelector("#network-consent").checked=true;document.querySelector("#access-form").requestSubmit()');
  await until(() => client.evaluate('document.querySelector("#lan-state").textContent==="已开启"'));
  assert.equal(await client.evaluate('document.querySelector("#network-consent-fields").hidden'), true);
  await until(() => client.evaluate('document.querySelectorAll(".address-row").length===13'));
  assert.equal(await client.evaluate('(()=>{const list=document.querySelector(".address-list");list.scrollTop=100;window.addressProbe=list;render(current);return list===document.querySelector(".address-list")&&list.scrollTop===100})()'), true, 'status polling preserves address list and scroll position');
  await until(() => client.evaluate('document.querySelectorAll(".storage-item").length>=8'));
  const remembered = gateway.auth.createSession(false, true, '测试手机');
  await client.evaluate('status()');
  await until(() => client.evaluate('document.querySelector(".device-row span")?.textContent==="测试手机"'));
  await client.evaluate('document.querySelector("#devices").open=true;document.querySelector(".device-row button").click()');
  await until(() => !gateway.auth.sessions.has(remembered.id));
  await client.evaluate('document.querySelector("#devices").open=false');
  fs.mkdirSync(path.join(runtimeDir, 'attachments'), { recursive: true });
  const upload = path.join(runtimeDir, 'attachments', 'preview.txt'); fs.writeFileSync(upload, 'isolated preview upload');
  fs.writeFileSync(path.join(runtimeDir, 'gateway.log'), 'Fixture gateway connected.\n');
  const savedSettings = fs.readFileSync(path.join(runtimeDir, 'settings.json'), 'utf8');
  await client.evaluate('document.querySelector("#cache-open").click();document.querySelector("#cache-confirm").click()');
  await until(() => client.evaluate('document.querySelector("#storage-feedback").textContent.includes("已释放")&&!document.querySelector("#cache-dialog").open'));
  assert.equal(fs.readFileSync(path.join(runtimeDir, 'settings.json'), 'utf8'), savedSettings);
  assert.equal(fs.readFileSync(upload, 'utf8'), 'isolated preview upload');
  assert.equal(await client.evaluate('document.querySelector("#gateway-state").textContent'), '网关运行中');
  await client.evaluate('storageStatus(true)');
  assert.equal(await client.evaluate('document.querySelector("#storage-root").textContent'), runtimeDir);
  const protectedPath = 'D:\\测试\\绿色\\复制\\settings.json';
  await client.evaluate(`document.querySelector('#storage-root').textContent=${JSON.stringify(protectedPath)};window.__C2W_I18N__.setLanguage('en')`);
  assert.equal(await client.evaluate('document.querySelector("#storage-root").textContent'), protectedPath, 'language switching cannot translate real paths');
  await client.evaluate('window.__C2W_I18N__.setLanguage("zh-CN");storageStatus(true)');
  await client.command('Page.bringToFront');
  let previewDir;
  if (process.env.CODEX2WEB_UI_PREVIEW_DIR) {
    previewDir = path.resolve(process.env.CODEX2WEB_UI_PREVIEW_DIR);
    const allowed = path.join(tempRoot, 'codex2web-previews');
    if (previewDir !== allowed && !previewDir.startsWith(allowed + path.sep)) throw new Error('Unsafe preview directory');
    fs.mkdirSync(previewDir, { recursive: true });
  }
  for (const [width, height, mobile] of [[2400, 1350, false], [1920, 1080, false], [1366, 768, false], [1024, 768, false], [844, 390, true], [390, 844, true], [320, 568, true]]) {
    await client.command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    await client.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: width === 390 ? 'dark' : 'light' }] });
    await client.evaluate(`window.__C2W_I18N__.setLanguage(${width === 390 ? '"en"' : '"zh-CN"'});window.__C2W_THEME__.choose('system',${width === 390 ? '"purple"' : '"green"'});document.querySelector('#storage-panel').open=false`);
    await client.evaluate('scrollTo(0,0)');
    await client.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const layout = await client.evaluate('(()=>{const a=document.querySelector(".connection").getBoundingClientRect(),b=document.querySelector(".remote-access").getBoundingClientRect(),s=document.querySelector(".storage-card").getBoundingClientRect(),list=document.querySelector(".address-list");return {overflow:document.documentElement.scrollWidth>innerWidth,sideBySide:Math.abs(a.y-b.y)<2&&b.x>a.x,mainWidth:document.querySelector("main").getBoundingClientRect().width,connectionHeight:a.height,storageTop:s.y,remoteBottom:b.bottom,remoteLeft:b.x,storageRight:s.right,listScrolls:list.scrollHeight>list.clientHeight}})()');
    assert.equal(layout.overflow, false, `${width}x${height} must not scroll horizontally`);
    assert.equal(layout.sideBySide, width > 640, `${width}x${height} uses the appropriate column layout`);
    assert.ok(layout.mainWidth >= Math.min(width * .75, 1500), `${width}x${height} should use the available width`);
    assert.equal(layout.listScrolls, true, 'many addresses use their own scroll area');
    if (width > 1100) {
      assert.ok(layout.storageTop < layout.remoteBottom, 'address sidebar cannot push file statistics below the fold');
      assert.ok(layout.storageRight < layout.remoteLeft, 'file statistics stay beside the access sidebar');
      assert.ok(layout.connectionHeight < 350, 'the connection card must not stretch to the address list height');
    }
    const expanded = await client.evaluate('(()=>{document.querySelector("#storage-panel").open=true;document.querySelector("#diagnostics").textContent+="\\n"+"Fixture diagnostic line\\n".repeat(30);const s=document.querySelector(".storage-card").getBoundingClientRect(),c=document.querySelector(".connection").getBoundingClientRect(),d=document.querySelector(".diagnostics-card").getBoundingClientRect();return {storageTop:s.y,gap:d.y-c.bottom,diagnosticsAbove:d.bottom<=s.y,overflow:document.documentElement.scrollWidth>innerWidth}})()');
    assert.equal(expanded.storageTop, layout.storageTop, 'opening files does not move the terminal or file heading');
    assert.equal(expanded.diagnosticsAbove, true, 'diagnostics appear before file statistics');
    assert.equal(expanded.overflow, false);
    if (width > 640) assert.ok(expanded.gap<=16, 'diagnostics sit directly beneath the connection action');
    await client.evaluate('document.querySelector("#storage-panel").open=false;document.querySelector("#theme-colors").open=true');
    await client.evaluate('new Promise(resolve=>setTimeout(resolve,50))');
    const popover = await client.evaluate('(()=>{const r=document.querySelector(".color-popover").getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom}})()');
    assert.ok(popover.left>=0&&popover.right<=width&&popover.top>=0&&popover.bottom<=height, `${width}x${height} palette fits the viewport`);
    await client.evaluate('document.querySelector("#theme-colors").open=false');
    if (previewDir && [1920, 390].includes(width)) {
      const metrics = await client.command('Page.getLayoutMetrics');
      const screenshot = await client.command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height: Math.ceil(metrics.cssContentSize.height), scale: 1 } });
      const file = path.join(previewDir, `launch-center-v${status.gatewayVersion}-${width === 1920 ? 'desktop' : 'mobile-dark'}.png`);
      fs.writeFileSync(file, Buffer.from(screenshot.data, 'base64'));
      console.log(`UI preview: ${file} (${fs.statSync(file).size} bytes)`);
    }
    await client.evaluate('render(current)');
  }
  await client.command('Emulation.clearDeviceMetricsOverride');
  await client.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await client.evaluate('window.__C2W_I18N__.setLanguage("zh-CN");window.__C2W_THEME__.choose("system","green")');
  await client.evaluate('document.querySelector("#access-form").requestSubmit()');
  await until(() => client.evaluate('document.querySelector("#lan-state").textContent==="仅本机"'));
  const link = await client.evaluate('(()=>{const r=document.querySelector("#open-workspace").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
  await client.command('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...link });
  await client.command('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...link });
  const workspace = await until(async () => (await bridge.client.command('Target.getTargets')).targetInfos.find(page => page.openerId === target.targetId && page.url === `${gateway.address}/codex/index.html`));
  assert.equal(await client.evaluate('location.href'), `${gateway.address}/`, 'opening a workspace preserves the launch center');
  dashboardClient = client;
  const workspacePages = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  client = await new CdpClient(workspacePages.find(page => page.id === workspace.targetId).webSocketDebuggerUrl).connect();
  await client.command('Page.enable');
  await until(() => client.evaluate('typeof window.probePort === "function"'));
  assert.equal(await client.evaluate('window.opener === null'), true);
  assert.equal(await client.evaluate('window.__C2W_METRICS__.transport'), 'websocket');
  assert.equal(await client.evaluate('electronBridge.sentryInitOptions.appVersion'), 'fixture-1');
  assert.equal(await client.evaluate('electronBridge.buildFlavor'), 'prod');
  assert.equal(await client.evaluate('electronBridge.preloadStartedAtMs'), await client.evaluate('performance.timeOrigin'));
  const startupBurst = await client.evaluate('window.probeBurst(1200)');
  assert.deepEqual(startupBurst.values, Array.from({ length: 1200 }, (_, i) => i));
  const calls = await client.evaluate('window.probeCalls(1200)');
  assert.deepEqual(calls, Array.from({ length: 1200 }, (_, i) => i));
  const lateDelivery = await client.evaluate('window.probeSerialHttp(2,50)');
  assert.deepEqual(lateDelivery.values, [0,1], 'an HTTP dispatch acknowledgement cannot end the test before delayed SSE delivery');
  assert.equal(await client.evaluate('window.__C2W_METRICS__.peakPending<=64&&window.__C2W_METRICS__.queued===0&&!document.querySelector("#codex2web-status")'), true, 'startup requests use flow control without a disconnect notice');
  assert.equal(await client.evaluate('(()=>{const original=window.WebSocket;window.WebSocket=function WrappedSocket(){};return electronBridge.sendMessageFromView({type:"flow-probe",sequence:7}).then(value=>{window.WebSocket=original;return value})})()'), 7, 'later UI constructor instrumentation must not change the gateway connection');
  await client.evaluate('document.querySelector("#send").click()');
  await until(() => client.evaluate('document.querySelector("#output").textContent==="映射消息"'));
  assert.deepEqual(await client.evaluate('window.probePort("git")'), { bytes: [1, 2, 255], integer: '777777777777777777' });
  assert.deepEqual(await client.evaluate('window.probePort("app-host")'), { bytes: [1, 2, 255], integer: '777777777777777777' });
  assert.deepEqual(await client.evaluate('window.probeAppHostStartup()'), { ready: true, echo: true });
  const splitReplies = [[[0, 'ping0'], [1, 'ping1']], [['local', 42, 'ping0']]];
  assert.deepEqual(await client.evaluate('window.probeSplitPorts()'), splitReplies);
  assert.equal(await client.evaluate('window.electronBridge.getSharedObjectSnapshotValue("theme")'), 'light');
  assert.equal(await client.evaluate('window.electronBridge.isNewFeatureEnabled() === false'), true);
  assert.equal(await client.evaluate('window.electronBridge.getLiveCounter()'), 42);
  const beforeGetters = await client.evaluate('window.__C2W_METRICS__.syncFallbacks');
  assert.equal(await client.evaluate('window.electronBridge.getPlatform()'), 'win32');
  assert.equal(await client.evaluate('window.__C2W_METRICS__.syncFallbacks'), beforeGetters);
  await bridge.client.evaluate('window.liveCounter=43');
  assert.equal(await client.evaluate('window.electronBridge.getLiveCounter()'), 43);
  await client.command('Page.navigate', { url: gateway.address });
  await until(async () => (await bridge.request('inspect')).ports === 0);
  assert.equal((await bridge.request('inspect')).pendingGitRequests, 0);
  assert.equal(status.bridge.state, 'ready');
  // Add 100 ms in each direction at the TCP stream, preserving packet order.
  // This affects both WebSocket data and the legacy HTTP/SSE fallback equally.
  proxy = net.createServer(downstream => {
    const upstream = net.connect(gateway.server.address().port, '127.0.0.1');
    for (const socket of [downstream, upstream]) { socket.setNoDelay(true); proxySockets.add(socket); socket.on('close', () => proxySockets.delete(socket)); socket.on('error', () => {}); }
    const forward = (source, target, count) => {
      source.on('data', data => {
        if (count) downstreamBytes += data.length; else upstreamBytes += data.length;
        const timer = setTimeout(() => { proxyTimers.delete(timer); if (!target.destroyed) target.write(data); }, 100);
        proxyTimers.add(timer);
      });
      source.on('end', () => {
        const timer = setTimeout(() => { proxyTimers.delete(timer); target.end(); }, 100); proxyTimers.add(timer);
      });
    };
    forward(downstream, upstream, false); forward(upstream, downstream, true);
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const remoteAddress = `http://127.0.0.1:${proxy.address().port}`;
  await client.command('Page.navigate', { url: `${remoteAddress}/codex/index.html` });
  await until(() => client.evaluate('typeof window.probeBurst==="function"&&window.__C2W_METRICS__?.transport==="websocket"'));
  const pipelined = await client.evaluate('window.probeBurst(20)');
  assert.deepEqual(pipelined.values, Array.from({ length: 20 }, (_, i) => i));
  assert.ok(pipelined.elapsed < 2000, `pipelined burst took ${pipelined.elapsed} ms`);
  const remoteStartup = await client.evaluate('window.probeBurst(1200)');
  assert.deepEqual(remoteStartup.values, Array.from({ length: 1200 }, (_, i) => i));
  const bytesBefore = downstreamBytes;
  const uploadBefore = upstreamBytes;
  assert.equal(await client.evaluate('window.probeLargeEvent(256000)'), 256000);
  const compressedBytes = downstreamBytes - bytesBefore;
  const uploadBytes = upstreamBytes - uploadBefore;
  assert.ok(compressedBytes < 25600, `large repetitive update used ${compressedBytes} bytes downstream`);
  assert.ok(uploadBytes < 25600, `large repetitive upload used ${uploadBytes} bytes upstream`);
  const fallbackScript = await client.command('Page.addScriptToEvaluateOnNewDocument', { source: 'window.WebSocket=undefined' });
  await client.command('Page.navigate', { url: `${remoteAddress}/codex/index.html` });
  await until(() => client.evaluate('typeof window.probeBurst==="function"&&window.__C2W_METRICS__?.transport==="http"'));
  const fallback = await client.evaluate('window.probeBurst(20)');
  assert.deepEqual(await client.evaluate('window.probeSplitPorts()'), splitReplies);
  assert.deepEqual(fallback.values, pipelined.values);
  assert.ok(fallback.elapsed < 2500, `batched HTTP fallback took ${fallback.elapsed} ms`);
  const fallbackStartup = await client.evaluate('window.probeBurst(1200)');
  assert.deepEqual(fallbackStartup.values, Array.from({ length: 1200 }, (_, i) => i));
  const fallbackBefore = downstreamBytes;
  const fallbackUploadBefore = upstreamBytes;
  assert.equal(await client.evaluate('window.probeLargeEvent(256000)'), 256000);
  assert.ok(downstreamBytes - fallbackBefore < 25600, 'SSE fallback must decompress and flush large updates immediately');
  assert.ok(upstreamBytes - fallbackUploadBefore < 25600, 'HTTP fallback must support gzip uploads');
  const legacy = await client.evaluate('window.probeSerialHttp(20)');
  assert.deepEqual(legacy.values, pipelined.values);
  assert.ok(legacy.elapsed > Math.max(pipelined.elapsed, fallback.elapsed) * 3, `serial HTTP ${legacy.elapsed} ms vs WebSocket ${pipelined.elapsed} / batched HTTP ${fallback.elapsed} ms`);
  console.log(`Simulated 200 ms RTT: 20 ordered messages WebSocket ${Math.round(pipelined.elapsed)} ms, batched HTTP fallback ${Math.round(fallback.elapsed)} ms, serial HTTP baseline ${Math.round(legacy.elapsed)} ms; 256 KB repeated payload ${uploadBytes} bytes upstream / ${compressedBytes} bytes downstream.`);
  // A reset on SSE should preserve a real draft, even when the gateway is ready.
  await client.command('Page.bringToFront');
  await client.evaluate('document.querySelector("#draft").value="keep this draft"');
  bridge.emit('reset');
  await until(() => client.evaluate('Boolean(document.querySelector("#codex2web-status"))'));
  await wait(1250);
  assert.equal(await client.evaluate('document.querySelector("#draft").value'), 'keep this draft');
  await client.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: fallbackScript.identifier });
  const openFresh = async () => {
    const before = await client.evaluate('performance.timeOrigin');
    await client.command('Page.navigate', { url: gateway.address + '/codex/index.html' });
    await until(() => client.evaluate('performance.timeOrigin!==' + before));
    await until(() => client.evaluate('location.port==="' + gateway.server.address().port + '" && window.__C2W_METRICS__?.transport==="websocket" && document.readyState==="complete" && !document.querySelector("#codex2web-status")'));
    await client.command('Page.bringToFront');
    return client.evaluate('performance.timeOrigin');
  };
  await openFresh();
  await client.command('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await client.command('Emulation.setDeviceMetricsOverride', { mobile: true, width: 390, height: 844, deviceScaleFactor: 1 });
  await until(() => client.evaluate('document.documentElement.hasAttribute("data-c2w-phone")'));
  await client.evaluate(`(() => {
    const root = document.createElement('div'); root.id = 'root';
    root.innerHTML = '<div data-app-shell-frame><header data-app-shell-titlebar data-app-shell-tab-row>Tabs</header><div data-app-shell-workspace-row><div data-app-shell-leading-sidebar><button data-thread-id="test">Thread</button></div><div data-app-shell-main-pane>Chat</div></div></div>';
    document.body.append(root);
    window.panel = document.querySelector('[data-app-shell-leading-sidebar]');
    document.querySelector('#c2w-toolbar button').click();
  })()`);
  assert.equal(await client.evaluate('getComputedStyle(panel).visibility'), 'visible');
  await client.evaluate('panel.querySelector("button").click()');
  assert.equal(await client.evaluate('getComputedStyle(panel).visibility'), 'hidden');
  for (const [width, height] of [[390, 440], [844, 390], [390, 844]]) {
    await client.command('Emulation.setDeviceMetricsOverride', { mobile: true, width, height, deviceScaleFactor: 1 });
    await until(() => client.evaluate('parseInt(document.documentElement.style.getPropertyValue("--c2w-height"))===' + height));
    assert.equal(await client.evaluate('document.querySelector("#root").getBoundingClientRect().bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth'), true);
  }
  const uploads = await client.evaluate(`(async () => {
    const original = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {};
    try {
      const choose = async files => {
        const result = __C2W_MOBILE__.pick();
        const input = document.querySelector('[data-c2w-picker]');
        const transfer = new DataTransfer(); files.forEach(file => transfer.items.add(file));
        input.files = transfer.files; input.dispatchEvent(new Event(files.length ? 'change' : 'cancel', { bubbles: true }));
        return result;
      };
      const fetchOriginal = window.fetch;
      const selected = await choose([new File(['A'], '中文.txt'), new File(['B'], 'two.txt')]);
      const large = new File([], 'huge'); Object.defineProperty(large, 'size', {value: 105000000});
      const rejected = await choose([large]).then(() => false, () => true);
      const cancelled = await choose([]);
      window.fetch = (url, options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
      const pending = choose([new File(['e'], 'cancel.txt')]);
      await new Promise(resolve => setTimeout(resolve, 20)); document.querySelector('#c2w-upload').click();
      const aborted = await pending;
      window.fetch = async () => ({ok:false,json:async()=>({})});
      const failed = await choose([new File(['C'],'bad.txt')]).then(() => false, () => true);
      window.fetch = fetchOriginal;
      return { selected, cancelled, aborted, rejected, failed, pending: document.querySelectorAll('[data-c2w-picker]').length };
    } finally { HTMLInputElement.prototype.click = original; }
  })()`);
  assert.equal(uploads.cancelled, null); assert.equal(uploads.aborted, null); assert.ok(uploads.rejected && uploads.failed); assert.equal(uploads.pending, 0);
  assert.deepEqual(uploads.selected.files.map(file => file.label), ['中文.txt', 'two.txt']);
  assert.deepEqual(uploads.selected.files.map(file => fs.readFileSync(file.fsPath, 'utf8')), ['A', 'B']);
  assert.deepEqual(await client.evaluate(`(async()=>{
    const written = []; Object.defineProperty(navigator, 'clipboard', {configurable:true,value:{writeText:async v=>written.push(v)}});
    await __C2W_MOBILE__.copy({'text/plain':Promise.resolve(new Blob(['hello']))});
    await __C2W_MOBILE__.copy(Promise.resolve('world')); await __C2W_MOBILE__.copy('never',{aborted:true});
    navigator.clipboard.writeText = async()=>{throw Error('denied')}; document.execCommand = () => false;
    void __C2W_MOBILE__.copy('manual'); return written;
  })()`), ['hello','world']);
  await until(() => client.evaluate('document.querySelector("#c2w-clipboard textarea")?.value==="manual"'));
  await client.evaluate('document.querySelector("#c2w-clipboard button").click()');
  await client.command('Emulation.setTouchEmulationEnabled', { enabled: false });
  await client.command('Emulation.clearDeviceMetricsOverride');
  await until(() => client.evaluate('!__C2W_MOBILE__.active()'));
  const clean = await openFresh();
  const oldClient = bridge.client;
  await oldClient.command('Page.reload');
  await until(() => bridge.state === 'ready' && bridge.client !== oldClient);
  await until(() => client.evaluate('performance.timeOrigin!==' + clean + '&&window.__C2W_METRICS__?.transport==="websocket"'));
  assert.deepEqual(await client.evaluate('probeAppHostStartup()'), { ready: true, echo: true });
  bridge.emit('reset');
  await until(() => client.evaluate('Boolean(document.querySelector("#codex2web-status"))'));
  const repeated = await client.evaluate('performance.timeOrigin');
  await wait(850);
  assert.equal(await client.evaluate('performance.timeOrigin'), repeated, 'two consecutive resets do not cause a reload loop');
  // Simulate a foreground check after the session expired, without touching the test owner's cookie.
  await openFresh();
  await client.evaluate(`(() => {
    document.querySelector('#draft').value = 'preserved on login';
    const original = window.fetch;
    window.fetch = (url, init) => String(url).startsWith('/api/client-status') || url === '/api/status'
      ? Promise.resolve(new Response('{}', {status:401})) : original(url, init);
    window.dispatchEvent(new Event('online'));
  })()`);
  await until(() => client.evaluate('document.querySelector("#codex2web-status a")?.target==="_blank"'));
  assert.equal(await client.evaluate('document.querySelector("#draft").value'), 'preserved on login');
  const selected = await openFresh();
  await client.evaluate(`(() => {
    sessionStorage.removeItem('codex2web.lastRecovery');
    const original = window.fetch;
    window.fetch = (url, options) => String(url).startsWith('/api/upload') ? new Promise(resolve => {
      window.finishUpload = () => resolve(original(url, options));
    }) : original(url, options);
    const input = document.createElement('input'); input.type = 'file'; document.body.append(input);
    const dt = new DataTransfer(); dt.items.add(new File(['only attachment'], 'pending.txt'));
    input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true })); input.remove();
  })()`);
  await until(() => client.evaluate('typeof finishUpload === "function"'));
  bridge.emit('reset');
  await until(() => client.evaluate('Boolean(document.querySelector("#codex2web-status"))'));
  await wait(1000);
  assert.equal(await client.evaluate('performance.timeOrigin'), selected, 'an upload survives a reset even after removal of its file input');
  await client.evaluate('finishUpload()');
  await wait(250);
  assert.ok(await client.evaluate('__C2W_RECOVERY__.reason()'));
  const beforeSend = await openFresh();
  await bridge.client.evaluate('window.received=[]');
  let dispatchCount = 0;
  bridge.request = async (operation, args) => {
    const value = await nativeRequest(operation, args);
    if (operation === 'call' && args[1] === 'sendMessageFromView') { dispatchCount++; bridge.emit('reset'); await wait(150); }
    return value;
  };
  await client.evaluate('void electronBridge.sendMessageFromView({type:"flow-probe",sequence:9}).catch(()=>{})');
  await until(() => client.evaluate('Boolean(document.querySelector("#codex2web-status"))'));
  await wait(900);
  assert.equal(await client.evaluate('performance.timeOrigin'), beforeSend);
  assert.equal(dispatchCount, 1);
  assert.equal(await bridge.client.evaluate('received.length'), 1, 'a lost acknowledgement must never replay the request');
  bridge.request = nativeRequest;
  await openFresh();
  const tab = await client.command('Target.createTarget', { url: gateway.address + '/codex/index.html' });
  const listed = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const second = await new CdpClient(listed.find(page => page.id === tab.targetId).webSocketDebuggerUrl).connect();
  try {
    await until(() => second.evaluate('window.__C2W_METRICS__?.transport==="websocket"'));
    assert.deepEqual(await second.evaluate('probeAppHostStartup()'), { ready: true, echo: true });
    assert.deepEqual(await client.evaluate('probeAppHostStartup()'), { ready: true, echo: true });
    assert.equal((await bridge.request('inspect')).clients, 2);
    await client.command('Target.closeTarget', { targetId: tab.targetId });
    await until(async () => (await bridge.request('inspect')).clients === 1);
    await client.command('Page.bringToFront');
    assert.equal(await client.evaluate('electronBridge.sendMessageFromView({type:"flow-probe",sequence:12})'), 12);
  } finally { second.close(); }
  } catch (error) { console.error(error.stack); throw error; }
});
