// Reload only after a read-only probe and a final check of the live editor.
// An upload may outlive its file input, so retain its state outside the DOM.
(() => {
  const cfg = window.__C2W_CONFIG__;
  if (!cfg) return;
  const lang = (() => { try { return localStorage.getItem('codex2web.language'); } catch {} })();
  const text = (zh, en) => (lang ? lang === 'en' : !/^zh/i.test(navigator.language)) ? en : zh;
  const editor = 'textarea,[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"],input:not([type]),input[type="text"],input[type="search"]';
  const files = '[data-composer-attachment-pill],[data-attachment],[data-composer-attachments] img,[data-composer-attachments] [role="listitem"]';
  const waits = [500, 1000, 2000, 4000, 8000];
  let offline = false, stopped = false, timer, probing = false, attempt = 0;
  let selecting = 0, uploading = 0, attached = false, uncertain = false, composing = false;
  const draft = node => Boolean((node.value ?? node.textContent)?.trim() || node.querySelector('img,[data-attachment]'));
  const edited = new Set();
  const fileDialogs = new Set();
  document.addEventListener('click', event => {
    const input = event.target;
    if (input.type === 'file' && !input.dataset.c2wPicker) fileDialogs.add(input);
  }, true);
  for (const type of ['change', 'cancel']) document.addEventListener(type, event => fileDialogs.delete(event.target), true);
  document.addEventListener('input', event => {
    if (!event.target.matches?.(editor)) return;
    if (draft(event.target)) edited.add(event.target); else edited.delete(event.target);
  }, true);
  document.addEventListener('compositionstart', () => { composing = true; }, true);
  document.addEventListener('compositionend', () => { composing = false; }, true);
  function reason() {
    if (selecting || uploading || fileDialogs.size) return text('正在选择或上传附件，已保留当前页面。', 'Selecting or uploading files. This page has been preserved.');
    if (uncertain) return text('有操作结果未确认，请检查主电脑。不会自动重发。', 'An action is unconfirmed. Check the host. Nothing will be resent.');
    if (attached || document.querySelector(files) || [...document.querySelectorAll('input[type="file"]')].some(n => n.files?.length)) {
      return text('可能有未发送的附件，已保留当前页面。', 'There may be unsent files. This page has been preserved.');
    }
    for (const node of edited) if (node.isConnected && !draft(node)) edited.delete(node);
    if (composing || edited.size || [...document.querySelectorAll(editor)].some(draft)) {
      return text('请先保存草稿，再手动重连。', 'Save your draft before reconnecting.');
    }
    if (![...document.querySelectorAll('[data-composer-input] :is(textarea,[contenteditable="true"]),.ProseMirror[contenteditable="true"]')].some(node => node.getClientRects().length)) {
      return text('未能确认草稿状态，已保留当前页面。', 'Draft status unknown. This page has been preserved.');
    }
    return '';
  }
  function show(message, action = false, login = false) {
    if (stopped) return;
    if (!document.body) { document.addEventListener('DOMContentLoaded', () => show(message, action, login), { once: true }); return; }
    let banner = document.getElementById('codex2web-status');
    if (!banner) {
      banner = document.createElement('div'); banner.id = 'codex2web-status';
      banner.setAttribute('role', 'status'); document.body.append(banner);
    }
    banner.replaceChildren(document.createTextNode(message + ' '));
    if (login) {
      const link = document.createElement('a'); link.href = '/'; link.target = '_blank'; link.rel = 'noopener';
      link.textContent = text('重新登录', 'Sign in'); banner.append(link);
    } else if (action) {
      const button = document.createElement('button'); button.textContent = text('重新连接', 'Reconnect');
      button.onclick = () => {
        const warning = reason();
        if (selecting || uploading) { show(warning, true); return; }
        if (!warning || confirm(warning + text(' 刷新可能丢失未保存的内容，继续吗？', ' Reloading can discard unsaved work. Continue?'))) location.reload();
      };
      banner.append(button);
    } else {
      const close = document.createElement('button'); close.textContent = text('关闭', 'Close');
      close.onclick = () => banner.remove(); banner.append(close);
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (attempt < waits.length && !stopped) timer = setTimeout(probe, waits[attempt++]);
    else show(reason() || text('暂时无法重连，请检查网关。', 'Check the gateway and reconnect manually.'), true);
  }
  async function probe() {
    if (!offline || stopped || probing || document.hidden) return;
    clearTimeout(timer); probing = true;
    try {
      const res = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      if (stopped) return;
      if (res.status === 401 || res.status === 403) {
        show(text('授权已失效。请先在新标签页登录，原页内容会保留。', 'Session expired. Sign in in a new tab to keep this page.'), false, true);
        return;
      }
      const data = await res.json();
      if (stopped || document.hidden) return;
      if (!res.ok || data.bridge?.state !== 'ready' || data.app?.error || data.app?.checking) { schedule(); return; }
      const warning = reason();
      if (warning) { show(warning, true); return; }
      // Bound refreshes across page loads, including a repeatedly failing handshake.
      const key = 'codex2web.lastRecovery';
      if (Date.now() - Number(sessionStorage.getItem(key)) < 30000) {
        show(text('连接反复中断，请手动重连。', 'Repeated disconnects. Reconnect manually.'), true); return;
      }
      sessionStorage.setItem(key, String(Date.now()));
      stopped = true; location.reload();
    } catch { if (!stopped) schedule(); }
    finally { probing = false; }
  }
  function disconnect(unconfirmed) {
    uncertain ||= unconfirmed;
    if (offline || stopped) return;
    offline = true;
    show(reason() || text('连接中断，正在检查网关…', 'Disconnected. Checking the gateway…'), true);
    schedule();
  }
  window.addEventListener('online', probe);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void probe(); });
  window.addEventListener('pagehide', () => { stopped = true; clearTimeout(timer); });
  window.addEventListener('pageshow', event => { if (event.persisted) { stopped = false; offline = false; disconnect(false); } });
  window.__C2W_RECOVERY__ = {
    text, disconnect, reason,
    notice(message, action) { if (!offline) show(message, action); },
    selecting(value) { selecting += value ? 1 : -1; },
    uploading(value) { uploading += value ? 1 : -1; },
    attached() { attached = true; },
    uncertain() { uncertain = true; },
  };
})();
