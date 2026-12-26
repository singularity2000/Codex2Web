(() => {
  // Older WebKit lacks the move operation used by the startup loader.
  if (typeof Element.prototype.moveBefore !== 'function') Object.defineProperty(Element.prototype, 'moveBefore', {
    configurable: true, writable: true, value(node, reference) { this.insertBefore(node, reference); },
  });
  const recovery = window.__C2W_RECOVERY__;
  const { text, notice } = recovery;
  const media = matchMedia('(pointer: coarse) and (max-width: 1024px), (pointer: coarse) and (max-height: 540px)');
  const active = () => media.matches;
  const root = document.documentElement;
  let upload;

  function manualCopy(value, signal) {
    return new Promise(resolve => {
      const panel = document.createElement('dialog'); panel.id = 'c2w-clipboard';
      const title = document.createElement('p'); title.textContent = text('长按选中的文字，选择“复制”。', 'Press and hold the selection to copy it.');
      const area = document.createElement('textarea'); area.readOnly = true; area.value = value;
      const close = document.createElement('button'); close.textContent = text('关闭', 'Close');
      let copied = false;
      area.oncopy = () => { copied = true; setTimeout(() => panel.close(), 0); };
      const cancel = () => panel.close();
      close.onclick = cancel;
      signal?.addEventListener('abort', cancel, { once: true });
      panel.onclose = () => { signal?.removeEventListener('abort', cancel); panel.remove(); resolve(copied); };
      panel.append(title, area, close); document.body.append(panel); panel.showModal(); area.select();
    });
  }
  async function copy(data, signal) {
    try {
      if (signal?.aborted) return false;
      const input = await data;
      let value = typeof input === 'string' ? input : await input?.['text/plain'];
      if (value instanceof Blob) value = await value.text();
      if (signal?.aborted || typeof value !== 'string') return false;
      if (navigator.clipboard?.writeText && isSecureContext) {
        try { await navigator.clipboard.writeText(value); return true; } catch { /* Offer a local selection. */ }
      }
      if (signal?.aborted) return false;
      const area = document.createElement('textarea');
      area.value = value; area.readOnly = true; area.style.cssText = 'position:fixed;top:0;left:-9999px';
      document.body.append(area);
      try { area.select(); if (document.execCommand('copy')) return true; } catch {} finally { area.remove(); }
      return manualCopy(value, signal);
    } catch { return false; }
  }
  async function write(value) {
    if (!await copy(value)) throw new Error(text('复制未完成。', 'Copy was not completed.'));
  }
  function chooseFiles(imagesOnly = false) {
    return new Promise((resolve, reject) => {
      const input = document.createElement('input'); input.type = 'file'; input.multiple = true;
      input.dataset.c2wPicker = 'true'; input.hidden = true;
      if (imagesOnly) input.accept = 'image/*';
      document.body.append(input); recovery.selecting(true);
      let pending = true, focusTimer;
      const focused = () => { focusTimer = setTimeout(() => { if (!input.files.length) finish(); }, 800); };
      function finish(error) {
        if (!pending) return;
        pending = false; clearTimeout(focusTimer); window.removeEventListener('focus', focused);
        const files = [...input.files]; input.remove(); recovery.selecting(false);
        if (error) return reject(error);
        resolve(files);
      }
      input.oncancel = input.onchange = () => finish();
      window.addEventListener('focus', focused, { once: true });
      try { input.click(); } catch (error) { finish(error); }
    });
  }
  async function pick(imagesOnly = false) {
    const files = await chooseFiles(imagesOnly);
    if (!files.length) return null;
    try {
      const paths = await upload(files);
      return { files: files.map((file, i) => ({ fsPath: paths[i], path: paths[i], label: file.name, isDirectory: false, type: 'file' })) };
    } catch (error) { if (error.name === 'AbortError') return null; throw error; }
  }
  function install(cfg, paths) {
    const busy = new Set();
    const indicator = document.createElement('button'); indicator.id = 'c2w-upload'; indicator.hidden = true;
    indicator.onclick = () => { for (const controller of busy) controller.abort(); };
    upload = async files => {
      const controller = new AbortController(); busy.add(controller); recovery.uploading(true);
      try {
        if (files.some(f => f.size > 100 * 1024 * 1024)) throw new Error(text('单个附件不能超过 100 MiB。', 'Each attachment must be 100 MiB or smaller.'));
        for (const [index, file] of files.entries()) {
          if (paths.has(file)) continue;
          indicator.hidden = false;
          indicator.textContent = text('上传中 ', 'Uploading ') + (index + 1) + '/' + files.length + text(' · 取消', ' · Cancel');
          const query = new URLSearchParams({ clientId: cfg.clientId, name: file.name });
          const response = await fetch('/api/upload?' + query, { method: 'POST', headers: { 'X-C2W-CSRF': cfg.csrf }, body: file, signal: controller.signal });
          const result = await response.json();
          if (!response.ok || !result.path) throw new Error(text('附件上传失败，请检查连接并重新选择。', 'Upload failed. Check the connection and select the file again.'));
          paths.set(file, result.path); recovery.attached();
        }
        return files.map(file => paths.get(file));
      } catch (error) {
        notice(error.name === 'AbortError' ? text('上传已取消。', 'Upload cancelled.') : error.message);
        throw error;
      } finally {
        busy.delete(controller); indicator.hidden = busy.size === 0; recovery.uploading(false);
      }
    };
    document.addEventListener('change', event => {
      const input = event.target;
      if (input.dataset?.c2wPicker) return;
      const files = [...(input.files || [])];
      if (!files.length || files.every(f => paths.has(f))) return;
      event.stopImmediatePropagation();
      upload(files).then(() => {
        if (files.every((file, i) => input.files[i] === file)) input.dispatchEvent(new Event('change', { bubbles: true }));
      }).catch(() => { if (input.files[0] === files[0]) input.value = ''; });
    }, true);
    for (const type of ['drop', 'paste']) document.addEventListener(type, event => {
      const source = event.dataTransfer || event.clipboardData;
      const files = [...(source?.files || [])];
      if (!files.length || files.every(f => paths.has(f))) return;
      // Browser DataTransfer stores become inaccessible after the original event.
      const transfer = new DataTransfer();
      for (const file of files) transfer.items.add(file);
      for (const format of ['text/plain', 'text/html']) if (source.getData(format)) transfer.setData(format, source.getData(format));
      event.preventDefault(); event.stopImmediatePropagation();
      upload(files).then(values => {
        [...transfer.files].forEach((file, i) => paths.set(file, values[i]));
        const init = { bubbles: true, cancelable: true, composed: true };
        event.target.dispatchEvent(type === 'paste' ? new ClipboardEvent(type, { ...init, clipboardData: transfer }) :
          new DragEvent(type, { ...init, dataTransfer: transfer, clientX: event.clientX, clientY: event.clientY }));
      }).catch(() => {});
    }, true);
    document.addEventListener('DOMContentLoaded', () => { document.body.append(indicator); layout(); }, { once: true });
  }
  function layout() {
    const panel = '[data-app-shell-leading-sidebar],.app-shell-left-panel';
    const toolbar = document.createElement('nav'); toolbar.id = 'c2w-toolbar';
    const menu = document.createElement('button'); menu.textContent = text('☰ 项目', '☰ Projects');
    const attach = document.createElement('button'); attach.textContent = text('附件', 'Files');
    attach.onclick = async () => {
      const input = document.querySelector('[data-composer-input] input[type="file"]:not([disabled])');
      if (input) { input.click(); return; }
      const editor = document.querySelector('[data-composer-input] [contenteditable="true"],.ProseMirror[contenteditable="true"]');
      if (!editor || typeof DataTransfer !== 'function') return notice(text('请使用聊天输入框的附件菜单。', 'Use the attachment menu in the composer.'));
      const files = await chooseFiles().catch(() => []);
      if (!files.length || !editor.isConnected) return;
      const transfer = new DataTransfer(); files.forEach(file => transfer.items.add(file));
      editor.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
      notice(text('发送前请确认附件已出现在输入框内。', 'Check that the files appear in the composer before sending.'));
    };
    const selection = document.createElement('button'); selection.textContent = text('复制选区', 'Copy selection');
    selection.onpointerdown = event => event.preventDefault();
    selection.onclick = () => {
      const value = window.getSelection()?.toString();
      if (value) void copy(value); else notice(text('请先选中要复制的文字。', 'Select text to copy first.'));
    };
    const shade = document.createElement('button'); shade.id = 'c2w-shade'; shade.ariaLabel = text('关闭侧栏', 'Close sidebar');
    toolbar.append(menu, attach, selection); document.body.append(toolbar, shade);
    function open(value) {
      root.toggleAttribute('data-c2w-open', value); menu.setAttribute('aria-expanded', String(value));
    }
    menu.onclick = () => {
      if (root.hasAttribute('data-c2w-open')) return open(false);
      const toggle = document.querySelector('[data-app-shell-sidebar-toggle]:not([disabled])');
      if (!document.querySelector(panel) || toggle?.getAttribute('aria-expanded') === 'false') toggle?.click();
      if (!toggle && !document.querySelector(panel)) return notice(text('此版本请使用工作区自带侧栏。', 'Use the built-in sidebar on this version.'));
      open(true);
    };
    shade.onclick = () => open(false);
    document.addEventListener('keydown', event => { if (event.key === 'Escape') open(false); });
    document.addEventListener('click', event => {
      if (event.target.closest?.(panel) && event.target.closest('a,[role="treeitem"],[data-thread-id]')) open(false);
    });
    const theme = document.createElement('meta'); theme.name = 'theme-color'; document.head.append(theme);
    const viewport = window.visualViewport;
    function resize() {
      if (!active() || viewport && Math.abs(viewport.scale - 1) > .02) return;
      root.style.setProperty('--c2w-height', Math.floor(viewport?.height || innerHeight) + 'px');
      root.style.setProperty('--c2w-top', Math.max(0, Math.round(viewport?.offsetTop || 0)) + 'px');
      theme.content = getComputedStyle(toolbar).backgroundColor;
    }
    function update() { root.toggleAttribute('data-c2w-phone', active()); open(false); resize(); }
    update(); media.addEventListener('change', update);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', resize);
    for (const target of [window, viewport]) target?.addEventListener('resize', resize);
    viewport?.addEventListener('scroll', resize); window.addEventListener('pageshow', resize);
  }
  window.__C2W_MOBILE__ = { active, install, copy, write, pick };
})();
