import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_ROOT } from './paths.mjs';

export function isLoopback(address = '') { return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address); }

const deviceHash = id => crypto.createHash('sha256').update(id).digest('hex');
const month = 30 * 86400000;
export class Auth {
  constructor(file = path.join(DATA_ROOT, 'settings.json')) {
    this.file = file;
    this.settings = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
    this.sessions = new Map();
    this.failures = new Map();
  }
  setPassword(password) {
    if (typeof password !== 'string' || password.length < 10 || password.length > 256) throw new Error('访问密码需为 10–256 个字符。');
    const salt = crypto.randomBytes(16).toString('hex');
    this.settings.password = { salt, hash: crypto.scryptSync(password, salt, 32).toString('hex') };
    this.revokeRemote();
  }
  setLan(enabled) {
    this.settings.network = { ...this.settings.network, lan: enabled };
    this.save();
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.settings, null, 2), { mode: 0o600 });
  }
  verifyPassword(password, address) {
    const failure = this.failures.get(address);
    if (failure && failure.count >= 8 && Date.now() - failure.at < 60000) throw new Error('尝试次数过多，请一分钟后重试。');
    const saved = this.settings.password;
    if (!saved || typeof password !== 'string' || password.length > 256) return false;
    const candidate = crypto.scryptSync(password, saved.salt, 32);
    const expected = Buffer.from(saved.hash, 'hex');
    const valid = candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
    if (!valid) this.failures.set(address, { count: (failure?.count || 0) + 1, at: Date.now() });
    else this.failures.delete(address);
    return valid;
  }
  devices() {
    return (this.settings.devices || []).filter(d => d.expires > Date.now());
  }
  revokeRemote(id) {
    this.settings.devices = id ? this.devices().filter(d => d.hash !== deviceHash(id)) : [];
    for (const [key,s] of this.sessions) if (!s.local && (!id || id === key)) this.sessions.delete(key);
    this.save();
  }
  createSession(local = false, remember = false) {
    const id = crypto.randomBytes(32).toString('hex');
    const session = { id, local, csrf: crypto.randomBytes(24).toString('hex'), expires: Date.now() + 24 * 3600000 };
    if (!local && remember && this.settings.password) {
      session.expires = Date.now() + month;
      session.remembered = true;
      const devices = this.devices();
      if (devices.length >= 32) throw new Error('常用设备已满，请在电脑端清除授权。');
      this.settings.devices = [...devices, { hash: deviceHash(id), expires: session.expires }];
      this.save();
    }
    this.sessions.set(id, session);
    return session;
  }
  getSession(req) {
    const id = /(?:^|;\s*)c2w_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    if (!id || !/^[a-f0-9]{64}$/.test(id)) return null;
    let session = this.sessions.get(id);
    if (!session && this.settings.password && this.settings.network?.lan) {
      const hash = deviceHash(id);
      const device = this.devices().find(d => d.hash === hash);
      if (device) {
        session = { id, local:false, remembered:true, expires:device.expires, csrf:crypto.randomBytes(24).toString('hex') };
        this.sessions.set(id, session);
      }
    }
    if (session && session.expires > Date.now()) return session;
    if (session) this.sessions.delete(id);
    return null;
  }
  cookie(session) { return `c2w_session=${session.id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${session.remembered ? month / 1000 : 86400}`; }
}
