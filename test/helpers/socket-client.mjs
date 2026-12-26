import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { gunzipSync } from 'node:zlib';

export function connectSocket(address, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(address, { headers: { Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), ...headers } });
    req.on('error', reject);
    req.on('response', res => { res.resume(); resolve({ status: res.statusCode }); });
    req.on('upgrade', (res, socket, head) => {
      const client = new EventEmitter(); client.status = res.statusCode; client.messages = [];
      let buffer = Buffer.alloc(0);
      const read = data => {
        buffer = Buffer.concat([buffer, data]);
        while (buffer.length >= 2) {
          let size = buffer[1] & 127, offset = 2;
          if (size === 126) { if (buffer.length < 4) return; size = buffer.readUInt16BE(2); offset = 4; }
          if (size === 127) { if (buffer.length < 10) return; size = Number(buffer.readBigUInt64BE(2)); offset = 10; }
          if (buffer.length < offset + size) return;
          const opcode = buffer[0] & 15, body = buffer.subarray(offset, offset + size); buffer = buffer.subarray(offset + size);
          if (opcode === 8) { socket.end(); continue; }
          if (![1, 2].includes(opcode)) continue;
          const parsed = JSON.parse((opcode === 2 ? gunzipSync(body) : body).toString());
          for (const value of Array.isArray(parsed) ? parsed : [parsed]) { client.messages.push(value); client.emit('message', value); }
        }
      };
      socket.once('close', () => client.emit('close'));
      socket.on('data', read); socket.on('error', () => {});
      client.send = value => {
        const raw = Buffer.from(JSON.stringify(value)), key = crypto.randomBytes(4);
        const prefix = Buffer.alloc(raw.length < 126 ? 2 : 4); prefix[0] = 0x81;
        if (raw.length < 126) prefix[1] = 128 | raw.length;
        else { prefix[1] = 128 | 126; prefix.writeUInt16BE(raw.length, 2); }
        for (let i = 0; i < raw.length; i++) raw[i] ^= key[i % 4];
        socket.write(Buffer.concat([prefix, key, raw]));
      };
      client.close = () => socket.destroy();
      if (head.length) read(head);
      resolve(client);
    });
  });
}
