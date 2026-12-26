// Adapt only the served bytes. Names of minified bindings change between builds.
// Keep the native branch intact for desktop and unknown browser environments.
const composer = /await\s+([\w$]+)\.pickFiles\(\{imagesOnly:([\w$]+)\}\)/g;
const write = /(?<![\w$.])([\w$]+)\.appServices\.clipboard\.writeText\(/g;
const rich = /async function [\w$]+\(([\w$]+),[\w$]+,([\w$]+),([\w$]+)\)\{(?:"use [^"\n]{1,50}";)?(?=[^{}]{0,90}target\?\.ownerDocument\?\.defaultView\?\?window)/g;
const active = 'globalThis.__C2W_MOBILE__?.active()';

export function adaptScript(bytes, counts = {}) {
  const picker = bytes.includes('.pickFiles({imagesOnly:') && bytes.includes('.addPickedFiles(') && bytes.includes('.getAttachmentGeneration()');
  const copy = bytes.includes('.appServices.clipboard.writeText(');
  const clipboard = bytes.includes('copy-to-clipboard-error') && bytes.includes('ClipboardItem');
  if (!picker && !copy && !clipboard) return bytes;
  const original = bytes.toString('utf8');
  let source = original;
  if (picker && [...source.matchAll(composer)].length === 1) {
    source = source.replace(composer, (call, owner, images) => {
      counts.picker = (counts.picker || 0) + 1;
      return `await (${active}?globalThis.__C2W_MOBILE__.pick(${images}):${owner}.pickFiles({imagesOnly:${images}}))`;
    });
  }
  if (clipboard && [...source.matchAll(rich)].length === 1) {
    source = source.replace(rich, (start, data, done, signal) => {
      counts.rich = (counts.rich || 0) + 1;
      return start + `if(${active}&&(typeof ${data}==="string"||${data}?.then||${data}?.["text/plain"]!=null)){if(!await globalThis.__C2W_MOBILE__.copy(${data},${signal}))return false;${done}?.();return true;}`;
    });
  }
  if (copy) source = source.replace(write, (call, owner) => {
    counts.plain = (counts.plain || 0) + 1;
    return `(${active}?globalThis.__C2W_MOBILE__.write:${owner}.appServices.clipboard.writeText.bind(${owner}.appServices.clipboard))(`;
  });
  return source === original ? bytes : Buffer.from(source);
}

export async function readWebAsset(reader, name) {
  const bytes = await reader.readAsync(name);
  return name.endsWith('.js') ? adaptScript(bytes) : bytes;
}

export function inspectAdapters(reader) {
  const counts = { scripts: 0, picker: 0, plain: 0, rich: 0, sidebar: false, tabs: false };
  for (const name of reader.list('webview/')) {
    if (!name.endsWith('.js')) continue;
    const bytes = reader.read(name);
    counts.scripts++;
    counts.sidebar ||= bytes.includes('data-app-shell-sidebar-toggle');
    counts.tabs ||= bytes.includes('data-app-shell-tab-row');
    adaptScript(bytes, counts);
  }
  return { ...counts, limited: ['picker', 'plain', 'rich', 'sidebar', 'tabs'].filter(key => !counts[key]) };
}
