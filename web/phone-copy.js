// Copy text only on the initiating device. No desktop RPC or clipboard reads.
(() => {
  const mobile = () => window.__c2wMobile?.active() || navigator.maxTouchPoints > 0;
  function selectCopy(text) {
    const area = document.createElement('textarea');
    const previous = document.activeElement;
    const selection = window.getSelection?.();
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
    area.value = text;
    area.readOnly = true;
    area.style.cssText = 'position:fixed;left:1px;top:1px;width:2px;height:2px;opacity:.01;font-size:16px;pointer-events:none';
    document.body.append(area);
    function onCopy(event) {
      if (!event.clipboardData) return;
      event.clipboardData.setData('text/plain', text);
      event.preventDefault(); event.stopImmediatePropagation();
    }
    window.addEventListener('copy', onCopy, true);
    try {
      area.focus({preventScroll:true}); area.select(); area.setSelectionRange(0, text.length);
      return document.execCommand('copy') === true;
    } catch { return false; }
    finally {
      window.removeEventListener('copy', onCopy, true); area.remove();
      try {
        if (previous?.isConnected && previous !== document.body) previous.focus({preventScroll:true});
        if (range && selection) { selection.removeAllRanges(); selection.addRange(range); }
      } catch {}
    }
  }
  function manual(text) {
    return new Promise(resolve => {
      const dialog = document.createElement('dialog');
      dialog.style.cssText='margin:auto;width:min(88vw,440px);padding:18px;border:1px solid #8886;border-radius:16px;background:Canvas;color:CanvasText;z-index:2147483647';
      const label = document.createElement('p'); label.textContent='点下方复制，或长按选中的文字复制';
      const area = document.createElement('textarea'); area.readOnly=true; area.value=text;
      area.style.cssText='display:block;width:100%;height:28dvh;margin:12px 0;padding:8px;font-size:16px;user-select:text;-webkit-user-select:text';
      const retry=document.createElement('button'), close=document.createElement('button');
      retry.textContent='复制'; close.textContent='关闭';
      for(const button of [retry,close]) button.style.cssText='padding:10px 18px;margin-right:10px;border-radius:10px;background:#8882';
      dialog.append(label,area,retry,close); document.body.append(dialog);
      const select=()=>{area.focus();area.select();area.setSelectionRange(0,text.length)};
      let copied=false;
      dialog.onclose=()=>{dialog.remove();resolve(copied)};
      area.oncopy=()=>{copied=true;setTimeout(()=>dialog.close(),0)};
      close.onclick=()=>dialog.close();
      retry.onclick=()=>{select();try{if(document.execCommand('copy')){copied=true;dialog.close()}}catch{}};
      dialog.showModal();select();
    });
  }
  async function copy(data,signal) {
    let value = data?.['text/plain'] ?? data;
    if (typeof value?.then === 'function') value = await value;
    if (value instanceof Blob) value = await value.text();
    if (typeof value !== 'string' || signal?.aborted) return false;
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      try {await navigator.clipboard.writeText(value);return true} catch {}
    }
    if (signal?.aborted) return false;
    return selectCopy(value) || manual(value);
  }
  window.__c2wCopy = {mobile,copy};
})();
