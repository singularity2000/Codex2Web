import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class AsarReader {
  constructor(file) {
    this.file = file;
    this.fd = fs.openSync(file, 'r');
    this.readers = 0;
    try {
      const prefix = Buffer.alloc(16);
      fs.readSync(this.fd, prefix, 0, 16, 0);
      const size = prefix.readUInt32LE(12);
      if (size < 2 || size > 32 * 1024 * 1024) throw new Error('Invalid ASAR header size');
      const json = Buffer.alloc(size);
      fs.readSync(this.fd, json, 0, size, 16);
      this.headerString = json.toString('utf8');
      this.header = JSON.parse(this.headerString);
      this.dataOffset = 8 + prefix.readUInt32LE(4);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  entry(name) {
    const parts = String(name).replaceAll('\\', '/').split('/');
    if (parts.some(p => !p || p === '.' || p === '..')) throw new Error('Unsafe ASAR path');
    let node = this.header;
    for (const part of parts) node = node?.files?.[part];
    return node;
  }

  list(prefix = '') {
    const output = [];
    const visit = (node, current) => {
      for (const [name, entry] of Object.entries(node.files || {})) {
        const namePath = current ? `${current}/${name}` : name;
        if (entry.files) visit(entry, namePath);
        else if (namePath.startsWith(prefix)) output.push(namePath);
      }
    };
    visit(this.header, '');
    return output;
  }

  read(name) {
    const entry = this.entry(name);
    if (!entry || entry.files) throw new Error(`ASAR file missing: ${name}`);
    if (entry.link) return this.read(entry.link);
    if (entry.unpacked) return fs.readFileSync(path.join(`${this.file}.unpacked`, name));
    const data = Buffer.alloc(entry.size);
    fs.readSync(this.fd, data, 0, data.length, this.dataOffset + Number(entry.offset));
    return data;
  }

  async readAsync(name) {
    if (this.closing) throw new Error('ASAR closed');
    this.readers++;
    try { return await this.readEntry(name); }
    finally { if (--this.readers === 0 && this.closing) this.close(); }
  }

  async readEntry(name) {
    const entry = this.entry(name);
    if (!entry || entry.files) throw new Error(`ASAR file missing: ${name}`);
    if (entry.link) return this.readEntry(entry.link);
    if (entry.unpacked) return fs.promises.readFile(path.join(`${this.file}.unpacked`, name));
    const data = Buffer.alloc(entry.size);
    let offset = 0;
    while (offset < data.length) {
      const bytes = await new Promise((resolve, reject) => fs.read(this.fd, data, offset, data.length - offset,
        this.dataOffset + Number(entry.offset) + offset, (error, read) => error ? reject(error) : resolve(read)));
      if (!bytes) throw new Error(`ASAR resource truncated: ${name}`);
      offset += bytes;
    }
    return data;
  }

  json(name) { return JSON.parse(this.read(name).toString('utf8')); }
  close() {
    this.closing = true;
    if (this.readers || this.fd === null) return;
    fs.closeSync(this.fd);
    this.fd = null;
  }
  headerHash() { return crypto.createHash('sha256').update(this.headerString).digest('hex'); }
}
