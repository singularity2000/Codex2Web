// Adapt only the web copy of the composer. Leave native project selectors alone.
export async function readWebAsset(reader, entry) {
  let bytes = await reader.readAsync(entry);
  if (!entry.endsWith('.js')) return bytes;
  // Intercept the two shared copy helpers before the host or focus checks run.
  if (bytes.includes('copy-to-clipboard-error')) {
    const plain = 'async function f(e,t){t.target.ownerDocument?.defaultView??window;';
    const rich = 'async function C(e,t,n,r){let a,s,d=t?.target?.ownerDocument?.defaultView??window';
    let source = bytes.toString('utf8');
    if (source.includes(plain) && source.includes(rich)) {
      source = source.replace(plain, 'async function f(e,t){if(window.__c2wCopy?.mobile())return window.__c2wCopy.copy(e);t.target.ownerDocument?.defaultView??window;')
        .replace(rich, 'async function C(e,t,n,r){if(window.__c2wCopy?.mobile()&&(typeof e==="string"||e?.then||e?.["text/plain"]!=null)){const ok=await window.__c2wCopy.copy(e,r);if(ok)n?.();return ok}let a,s,d=t?.target?.ownerDocument?.defaultView??window');
      bytes = Buffer.from(source);
    }
  }
  if (bytes.includes('.appServices.clipboard.writeText(')) {
    bytes = Buffer.from(bytes.toString('utf8').replace(/\b([a-zA-Z_$][\w$]*)\.appServices\.clipboard\.writeText\(/g,
      (_, owner) => '(window.__c2wCopy?.mobile()?window.__c2wCopy.copy.bind(window.__c2wCopy):'+owner+'.appServices.clipboard.writeText.bind('+owner+'.appServices.clipboard))('));
  }
  // Full-width workspace tabs have a separate numeric inset and a divider.
  if (bytes.includes('titleBarLeftInset:nb')) {
    const start = 'Z=()=>{let e=e3.get()-(e7?0:tn.get());';
    const source = bytes.toString('utf8');
    if (source.includes(start) && source.indexOf(start) === source.lastIndexOf(start)) {
      bytes = Buffer.from(source.replace(start, 'Z=()=>{if(window.__c2wMobile?.active())return 44;let e=e3.get()-(e7?0:tn.get());'));
    }
  }
  // The desktop header reads animated sidebar width even when CSS floats the drawer.
  if (bytes.includes('combinedSidebarSlotWidth:')) {
    const slot = 'if(!b)return"var(--app-shell-left-panel-width)";';
    const source = bytes.toString('utf8');
    if (source.includes(slot) && source.indexOf(slot) === source.lastIndexOf(slot)) {
      const header = source.replace('l=()=>(E?0:m.get())+v.get()','l=()=>window.__c2wMobile?.active()?44:(E?0:m.get())+v.get()');
      bytes = Buffer.from(header.replace(slot, 'if(window.__c2wMobile?.active())return"var(--c2w-title-inset,44px)";'+slot));
    }
  }
  if (!bytes.includes('composer.contextAction.filesAndFolders')) return bytes;
  const picker = /await (\w+)\.pickFiles\(\{imagesOnly:(\w+)\}\)/g;
  return Buffer.from(bytes.toString('utf8').replace(picker, (_, owner, images) =>
    `await (window.__c2wMobile?.active()?window.__c2wMobile.pick(${images}):${owner}.pickFiles({imagesOnly:${images}}))`));
}
