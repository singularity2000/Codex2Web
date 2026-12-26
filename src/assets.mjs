import crypto from 'node:crypto';
import { brotliCompress, gzip, constants } from 'node:zlib';
import { promisify } from 'node:util';

const brotli = promisify(brotliCompress), zip = promisify(gzip);
export function contentEncoding(header = '', compressible = true, supported = ['br', 'gzip']) {
  if (!compressible) return 'identity';
  const qualities = new Map(header.toLowerCase().split(',').map(part => {
    const [name, ...params] = part.trim().split(';');
    const q = params.find(param => param.trim().startsWith('q='));
    const quality = q ? Number(q.trim().slice(2)) : 1;
    return [name, Number.isFinite(quality) && quality >= 0 && quality <= 1 ? quality : 0];
  }));
  const quality = name => qualities.get(name) ?? qualities.get('*') ?? 0;
  const candidates = supported.filter(name => quality(name) > 0);
  candidates.sort((a, b) => quality(b) - quality(a));
  const identity = qualities.get('identity') ?? (qualities.get('*') === 0 ? 0 : 1);
  return candidates.length && (!qualities.has('identity') || quality(candidates[0]) >= identity) ? candidates[0] : 'identity';
}

export async function pack(data, encoding = 'identity') {
  const bytes = encoding === 'br' ? await brotli(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) :
    encoding === 'gzip' ? await zip(data, { level: 6 }) : data;
  return { data: bytes, encoding, etag: `"${crypto.createHash('sha256').update(bytes).digest('base64url')}"` };
}

export class ResourceCache {
  constructor(limit = 64 * 1024 * 1024) { this.limit = limit; this.bytes = 0; this.entries = new Map(); this.pending = new Map(); this.epoch = 0; }
  clear() { this.epoch++; this.entries.clear(); this.pending.clear(); this.bytes = 0; }
  remember(key, value) {
    if (value.data.length > this.limit) return;
    if (this.entries.has(key)) { this.bytes -= this.entries.get(key).data.length; this.entries.delete(key); }
    while (this.bytes + value.data.length > this.limit && this.entries.size) {
      const oldest = this.entries.keys().next().value;
      this.bytes -= this.entries.get(oldest).data.length; this.entries.delete(oldest);
    }
    this.entries.set(key, value); this.bytes += value.data.length;
  }
  async get(key, read, encoding = 'identity') {
    const variant = `${key}\0${encoding}`;
    if (this.entries.has(variant)) {
      const value = this.entries.get(variant);
      this.entries.delete(variant); this.entries.set(variant, value);
      return value;
    }
    if (this.pending.has(variant)) return this.pending.get(variant);
    const epoch = this.epoch;
    const promise = (async () => {
      const raw = encoding === 'identity' ? await read() : (await this.get(key, read)).data;
      const value = await pack(raw, encoding);
      if (epoch === this.epoch) this.remember(variant, value);
      return value;
    })();
    this.pending.set(variant, promise);
    try { return await promise; }
    finally { if (this.pending.get(variant) === promise) this.pending.delete(variant); }
  }
}

export function sendResource(req, res, value, type, cacheControl = 'private, max-age=3600') {
  const headers = { 'Content-Type': type, 'Cache-Control': cacheControl, ETag: value.etag, Vary: 'Accept-Encoding',
    ...(value.encoding !== 'identity' ? { 'Content-Encoding': value.encoding } : {}) };
  const matches = (req.headers['if-none-match'] || '').split(',').map(tag => tag.trim().replace(/^W\//, ''));
  if (matches.includes('*') || matches.includes(value.etag)) { res.writeHead(304, headers); res.end(); return; }
  res.writeHead(200, { ...headers, 'Content-Length': value.data.length }); res.end(value.data);
}

// Generate a fresh bootstrap for every tab. Keep configuration data out of
// replacement strings: values containing $&, $' or $` must remain literal.
export function workspaceHtml(data, { clientId, csrf, snapshot, app, version, cacheVersion }) {
  const config = JSON.stringify({ clientId, csrf, snapshot, appVersion: app.version }).replaceAll('<', '\\u003c');
  const fingerprint = encodeURIComponent(app.fingerprint);
  const revision = `v=${version}&c=${cacheVersion}`;
  const bootstrap = [
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
    `<base href="/codex/_v/${fingerprint}/_cache/${cacheVersion}/">`,
    '<link rel="icon" type="image/svg+xml" href="/favicon.svg">',
    `<script>window.__C2W_CONFIG__=${config};</script>`,
    `<script src="/recovery.js?${revision}"></script>`,
    `<script src="/mobile.js?${revision}"></script>`,
    `<script src="/bridge.js?${revision}&app=${fingerprint}"></script>`,
    `<link rel="stylesheet" href="/mobile.css?${revision}">`,
  ].join('');
  const html = data.toString('utf8')
    .replace(/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '')
    .replace(/<meta\b[^>]*name=["']viewport["'][^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/(<(?:script|link|img)\b[^>]*?\s(?:src|href)\s*=\s*["'])\/(?=(?:assets|images|_octane)\/)/gi, '$1');
  return Buffer.from(html.replace(/<head\b[^>]*>/i, head => head + bootstrap));
}
