import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { TextDecoder } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { promisify } from 'node:util';

const compress = promisify(gzip);
const decompress = promisify(gunzip);
const LIMIT = 16 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });

function frame(opcode, data = Buffer.alloc(0)) {
  const size = data.length;
  const header = Buffer.alloc(size < 126 ? 2 : size <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (size < 126) header[1] = size;
  else if (size <= 65535) { header[1] = 126; header.writeUInt16BE(size, 2); }
  else { header[1] = 127; header.writeBigUInt64BE(BigInt(size), 2); }
  return Buffer.concat([header, data]);
}

// RFC 6455 transport using Node built-ins; gzip is an explicitly negotiated
// application payload format, not the permessage-deflate WebSocket extension.
export class SocketPeer extends EventEmitter {
  constructor(socket, head, compressed = false) {
    super();
    this.socket = socket;
    this.compressed = compressed;
    this.input = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = 0;
    this.output = [];
    this.outputBytes = 0;
    this.delivery = Promise.resolve(); this.deliveryBytes = 0;
    this.missed = 0;
    this.closed = false;
    socket.setNoDelay(true);
    socket.on('data', data => this.read(data));
    socket.on('error', () => this.close(1011));
    socket.on('end', () => this.close(1000, 'tcp-end'));
    socket.on('close', () => this.finish());
    this.heartbeat = setInterval(() => {
      if (this.missed >= 3) { this.close(1001, 'heartbeat'); return; }
      this.missed++;
      socket.write(frame(9));
    }, 30000);
    this.heartbeat.unref();
    if (head.length) setImmediate(() => this.read(head));
  }
  read(data) {
    if (this.closed) return;
    this.input = Buffer.concat([this.input, data]);
    if (this.input.length > LIMIT + 14) { this.close(1009); return; }
    while (this.input.length >= 2 && !this.closed) {
      const b = this.input;
      const final = Boolean(b[0] & 0x80), opcode = b[0] & 15;
      let size = b[1] & 127, offset = 2;
      if (b[0] & 0x70 || !(b[1] & 0x80) || ![0, 1, 2, 8, 9, 10].includes(opcode)) { this.close(1002); return; }
      if (size === 126) {
        if (b.length < 4) return;
        size = b.readUInt16BE(2); offset = 4;
        if (size < 126) { this.close(1002); return; }
      } else if (size === 127) {
        if (b.length < 10) return;
        const large = b.readBigUInt64BE(2); offset = 10;
        if (large < 65536n || large > BigInt(LIMIT)) { this.close(1009); return; }
        size = Number(large);
      }
      if (opcode >= 8 && (!final || size > 125) || opcode < 8 && size + this.fragmentBytes > LIMIT) { this.close(1002); return; }
      if (b.length < offset + 4 + size) return;
      const mask = b.subarray(offset, offset + 4);
      const payload = Buffer.from(b.subarray(offset + 4, offset + 4 + size));
      this.input = b.subarray(offset + 4 + size);
      for (let i = 0; i < size; i++) payload[i] ^= mask[i % 4];
      if (opcode === 8) {
        if (payload.length === 1) { this.close(1002); return; }
        if (payload.length >= 2) {
          const code = payload.readUInt16BE(0);
          if (!(code >= 3000 && code <= 4999 || code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code))) { this.close(1002); return; }
          try { decoder.decode(payload.subarray(2)); } catch { this.close(1007); return; }
        }
        this.close(payload.length ? payload.readUInt16BE(0) : 1000, 'browser'); return;
      }
      if (opcode === 9) { this.socket.write(frame(10, payload)); continue; }
      if (opcode === 10) { this.missed = 0; continue; }
      if (opcode === 0 && !this.fragmentOpcode || [1, 2].includes(opcode) && this.fragmentOpcode) { this.close(1002); return; }
      if ([1, 2].includes(opcode)) this.fragmentOpcode = opcode;
      this.fragments.push(payload); this.fragmentBytes += size;
      if (!final) continue;
      const message = Buffer.concat(this.fragments, this.fragmentBytes);
      const type = this.fragmentOpcode;
      this.fragments = []; this.fragmentBytes = 0; this.fragmentOpcode = 0;
      let text;
      if (type === 2 && !this.compressed) { this.close(1003); return; }
      try { if (type === 1) text = decoder.decode(message); }
      catch { this.close(1007); return; }
      this.deliveryBytes += message.length;
      if (this.deliveryBytes > LIMIT) { this.close(1009); return; }
      this.delivery = this.delivery.then(async () => {
        try {
          if (this.closed) return;
          if (type === 2) text = decoder.decode(await decompress(message, { maxOutputLength: LIMIT }));
          if (!this.closed) this.emit('message', text);
        } catch { this.close(1007); }
        finally { this.deliveryBytes -= message.length; }
      });
    }
  }
  send(value) {
    if (this.closed) return false;
    const text = JSON.stringify(value);
    const bytes = Buffer.byteLength(text);
    if (this.outputBytes + bytes + this.socket.writableLength > LIMIT) { this.close(1009); return false; }
    this.output.push(text); this.outputBytes += bytes;
    if (!this.flushing && !this.scheduled) {
      this.scheduled = setImmediate(() => { this.scheduled = null; void this.flush(); });
    }
    return true;
  }
  async flush() {
    if (this.flushing || this.closed) return;
    this.flushing = true;
    try {
      while (this.output.length && !this.closed) {
        const batch = [];
        let bytes = 0;
        do {
          const text = this.output.shift();
          const size = Buffer.byteLength(text);
          batch.push(text); bytes += size; this.outputBytes -= size;
        } while (this.output.length && batch.length < 64 && bytes < 256 * 1024);
        const raw = Buffer.from(batch.length === 1 ? batch[0] : `[${batch.join(',')}]`);
        const zipped = this.compressed && raw.length >= 1024 ? await compress(raw, { level: 1 }) : null;
        if (this.closed) break;
        const useGzip = zipped && zipped.length < raw.length;
        const packet = frame(useGzip ? 2 : 1, useGzip ? zipped : raw);
        if (!this.socket.write(packet)) {
          await new Promise(resolve => {
            const done = () => { this.socket.removeListener('drain', done); this.socket.removeListener('close', done); resolve(); };
            this.socket.once('drain', done); this.socket.once('close', done);
          });
        }
      }
    } catch { this.close(1011); }
    finally { this.flushing = false; }
  }
  finish() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat); clearImmediate(this.scheduled);
    this.output = []; this.input = Buffer.alloc(0); this.fragments = [];
    this.emit('close');
  }
  close(code = 1000, cause = 'gateway') {
    if (this.closed) return;
    this.closeCode = code; this.closeCause = cause;
    const reason = Buffer.alloc(2); reason.writeUInt16BE(code);
    this.socket.end(frame(8, reason));
    const timer = setTimeout(() => this.socket.destroy(), 250);
    timer.unref();
    this.finish();
  }
}

export function upgradeSocket(req, socket, head, protocol, compressed = false) {
  const key = req.headers['sec-websocket-key'];
  if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      !req.headers.connection?.toLowerCase().split(/\s*,\s*/).includes('upgrade') ||
      req.headers['sec-websocket-version'] !== '13' || typeof key !== 'string' ||
      !/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key, 'base64').length !== 16) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); return null;
  }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`);
  return new SocketPeer(socket, head, compressed);
}
