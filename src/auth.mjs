import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_ROOT } from './paths.mjs';

export function isLoopback(address = '') { return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address); }

const day = 86400000;
const hash = id => crypto.createHash('sha256').update(id).digest('hex');
const token = () => crypto.randomBytes(32).toString('hex');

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
    this.save({ ...this.settings, password: { salt, hash: crypto.scryptSync(password, salt, 32).toString('hex') }, devices: [] });
    this.dropRemote();
  }
  setLan(enabled) {
    this.save({ ...this.settings, network: { ...this.settings.network, lan: enabled }, ...(!enabled ? { devices: [] } : {}) });
    if (!enabled) this.dropRemote();
  }
  save(next) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    // A failed write must leave both the previous settings and live policy intact.
    const tmp = this.file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' });
      if (!Object.hasOwn(this.settings, 'devices') && Object.hasOwn(next, 'devices') && fs.existsSync(this.file)) {
        try { fs.copyFileSync(this.file, this.file + '.pre-devices.bak', fs.constants.COPYFILE_EXCL); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      fs.renameSync(tmp, this.file);
      this.settings = next;
    } finally { fs.rmSync(tmp, { force: true }); }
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
  get devices() {
    const records = Array.isArray(this.settings.devices) ? this.settings.devices : [];
    return records.filter(entry => entry?.expires > Date.now() && typeof entry.hash === 'string');
  }
  listDevices() {
    return this.devices.map(({ id, name, created, expires }) => ({ id, name, created, expires }));
  }
  dropRemote(deviceId) {
    for (const [id, session] of this.sessions) {
      if (!session.local && (!deviceId || session.deviceId === deviceId)) this.sessions.delete(id);
    }
  }
  revoke(deviceId) {
    const devices = deviceId ? this.devices.filter(device => device.id !== deviceId) : [];
    this.save({ ...this.settings, devices });
    this.dropRemote(deviceId);
  }
  logout(session) {
    if (session.deviceId) this.revoke(session.deviceId);
    this.sessions.delete(session.id);
  }
  createSession(local = false, remember = false, label = '') {
    const id = token();
    let device;
    if (!local && remember === true && this.settings.network?.lan && this.settings.password) {
      if (this.devices.length >= 32) throw new Error('已记住 32 台设备，请先在主电脑移除旧设备。');
      const name = typeof label === 'string' && label.trim().slice(0, 48) || 'Browser';
      device = { id: crypto.randomUUID(), name, created: Date.now(), expires: Date.now() + 30 * day, hash: hash(id) };
      this.save({ ...this.settings, devices: [...this.devices, device] });
    }
    return this.restore(id, local, device);
  }
  restore(id, local, device) {
    const session = { id, local, csrf: token(), expires: device?.expires || Date.now() + day, deviceId: device?.id };
    this.sessions.set(id, session);
    return session;
  }
  getSession(req) {
    const id = /(?:^|;\s*)c2w_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    if (!id || !/^[a-f0-9]{64}$/.test(id)) return null;
    const session = this.sessions.get(id);
    if (session && session.expires > Date.now()) return session;
    this.sessions.delete(id);
    if (!this.settings.network?.lan || !this.settings.password) return null;
    const digest = hash(id);
    const device = this.devices.find(entry => entry.hash === digest);
    return device ? this.restore(id, false, device) : null;
  }
  cookie(session) {
    const seconds = session ? Math.max(0, Math.ceil((session.expires - Date.now()) / 1000)) : 0;
    return `c2w_session=${session?.id || ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;
  }
}
