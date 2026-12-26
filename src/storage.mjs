import fs from 'node:fs';
import path from 'node:path';

const empty = () => ({ bytes: 0, files: 0, skippedLinks: 0, errors: 0 });

export async function fileInfo(file) {
  try {
    const stat = await fs.promises.stat(file);
    return { path: path.resolve(file), bytes: stat.size, exists: true };
  } catch (error) {
    return { path: path.resolve(file), bytes: error.code === 'ENOENT' ? 0 : null, exists: false, ...(error.code !== 'ENOENT' ? { error: error.code } : {}) };
  }
}

// Count metadata only. Directory links are reported, never followed.
export async function directoryInfo(root, excluded = []) {
  root = path.resolve(root);
  const result = { path: root, exists: false, ...empty(), uploads: empty(), logs: { ...empty(), paths: [] }, other: empty() };
  const exclude = new Set(excluded.map(file => path.resolve(file)));
  const stack = [root];
  let visited = 0;
  while (stack.length) {
    const entry = stack.pop();
    if (++visited > 50000) { result.errors++; break; }
    const relative = path.relative(root, entry);
    const group = relative.split(path.sep)[0] === 'attachments' ? result.uploads : /\.log(?:\.old)?$/i.test(entry) ? result.logs : result.other;
    let stat;
    try { stat = await fs.promises.lstat(entry); }
    catch (error) { if (entry !== root || error.code !== 'ENOENT') { result.errors++; group.errors++; } continue; }
    if (entry === root) result.exists = true;
    if (stat.isSymbolicLink()) { result.skippedLinks++; group.skippedLinks++; continue; }
    if (stat.isDirectory()) {
      try { for (const name of await fs.promises.readdir(entry)) stack.push(path.join(entry, name)); }
      catch { result.errors++; group.errors++; }
    } else if (stat.isFile()) {
      result.bytes += stat.size; result.files++;
      if (!exclude.has(entry)) {
        group.bytes += stat.size; group.files++;
        if (group === result.logs && group.paths.length < 16) group.paths.push({ path: entry, bytes: stat.size });
      }
    }
  }
  return result;
}

export class StorageInventory {
  constructor({ dataRoot, webRoot, settingsFile, metadataFile, archive, cache, ttl = 15000 }) {
    Object.assign(this, { dataRoot, webRoot, settingsFile, metadataFile, archive, cache, ttl });
    this.epoch = 0;
  }
  invalidate() { this.epoch++; this.disk = null; this.latest = null; this.expires = 0; }
  async snapshot(force = false) {
    if (force) this.invalidate();
    const archive = this.archive();
    if (this.archiveFile !== archive?.file) { this.archiveFile = archive?.file; this.invalidate(); }
    if (!this.disk || Date.now() >= this.expires) {
      if (!this.pending) {
        const epoch = this.epoch;
        this.pending = (async () => {
          const runtime = await directoryInfo(this.dataRoot, [this.settingsFile, this.metadataFile]);
          const settings = await fileInfo(this.settingsFile), metadata = await fileInfo(this.metadataFile);
          const source = archive ? await fileInfo(archive.file) : { exists: false, path: null, bytes: null }, web = await directoryInfo(this.webRoot);
          let interfaceBytes = 0, interfaceFiles = 0, unpackedBytes = 0, unpackedFiles = 0;
          for (const name of archive?.list('webview/') || []) {
            const entry = archive.entry(name);
            if (Number.isSafeInteger(entry.size) && entry.size >= 0) {
              interfaceBytes += entry.size; interfaceFiles++;
              if (entry.unpacked) { unpackedBytes += entry.size; unpackedFiles++; }
            }
          }
          const disk = { runtime: { ...runtime, attachmentsPath: path.join(this.dataRoot, 'attachments') }, settings, metadata,
            source: { ...source, interfaceBytes, interfaceFiles, unpackedBytes, unpackedFiles, unpackedPath: unpackedFiles ? path.join(`${archive.file}.unpacked`, 'webview') : null },
            web, scannedAt: new Date().toISOString() };
          if (epoch === this.epoch) { this.disk = disk; this.expires = Date.now() + this.ttl; }
          return disk;
        })();
      }
      const pending = this.pending;
      try { this.latest = await pending; }
      finally { if (this.pending === pending) this.pending = null; }
    } else this.latest = this.disk;
    return { ...this.latest, memory: { bytes: this.cache.bytes, limit: this.cache.limit, entries: this.cache.entries.size, pending: this.cache.pending.size, processBytes: process.memoryUsage().rss },
      browser: { bytes: null, path: null, reason: '浏览器下载缓存由当前设备的浏览器管理，网页无法读取准确目录和大小。' } };
  }
}
