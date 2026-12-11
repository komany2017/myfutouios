import { Filesystem } from '@capacitor/filesystem';
import { initSQLite, checkpointSQLite, DB_FILE_NAME } from './sqliteDb.js';
import { locateDatabaseFile, clearDatabaseJournal, IS_NATIVE } from './nativePlatform.js';

/**
 * 可选云端同步的客户端实现
 * ------------------------------------------------------------------
 * 同步模型：整库快照。本地 SQLite 始终是唯一数据源，服务器只存快照副本。
 *  - push：checkpoint → 读整库 → base64 + sha256 → PUT（带 baseRevision 做乐观锁）
 *  - pull：取快照 → 覆盖本地库 → 清 WAL/SHM → 重载应用
 * 服务器地址、账号 token、上次同步版本都存在 localStorage，不上报任何额外信息。
 */

const CONFIG_KEY = 'futou_sync_config_v1';

/** 默认服务器（可在页面里改） */
export const DEFAULT_SERVER = 'http://140.143.240.202:9011';

export class SyncError extends Error {
  constructor(message, status = 0, payload = null) {
    super(message);
    this.name = 'SyncError';
    this.status = status;
    this.payload = payload;
  }
}

/* ------------------------------ 配置 ------------------------------ */

export function loadConfig() {
  const fallback = { server: DEFAULT_SERVER, username: '', token: '', lastRevision: null, lastSyncAt: '' };
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { ...fallback };
    const parsed = JSON.parse(raw);
    return { ...fallback, ...parsed };
  } catch {
    return { ...fallback };
  }
}

export function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  localStorage.setItem(CONFIG_KEY, JSON.stringify(next));
  return next;
}

export function clearAuth() {
  return saveConfig({ token: '', lastRevision: null, lastSyncAt: '' });
}

export function normalizeServer(input) {
  let url = String(input || '').trim();
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  return url.replace(/\/+$/, '');
}

/* ------------------------------ 工具 ------------------------------ */

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64) {
  const binary = atob(String(b64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 纯 JS SHA-256，避免依赖 crypto.subtle 的可用性 */
export function sha256Hex(bytes) {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ]);
  const len = bytes.length;
  const withPending = ((len + 8) >> 6) + 1;
  const total = withPending * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const bitLen = len * 8;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(total - 8, Math.floor(bitLen / 0x100000000));
  dv.setUint32(total - 4, bitLen >>> 0);

  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  return Array.from(H).map(x => x.toString(16).padStart(8, '0')).join('');
}

/* ------------------------------ 网络 ------------------------------ */

async function request(server, path, { method = 'GET', body, token, timeout = 30000 } = {}) {
  const base = normalizeServer(server);
  if (!base) throw new SyncError('请先填写服务器地址');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
  } catch (error) {
    clearTimeout(timer);
    if (error.name === 'AbortError') throw new SyncError('请求超时，请检查服务器地址与网络');
    throw new SyncError(`无法连接服务器：${error.message}（若是自定义 http 地址，Android 可能拦截明文请求）`);
  }
  clearTimeout(timer);

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const msg = (data && data.error) || `服务器返回 ${res.status}`;
    throw new SyncError(msg, res.status, data);
  }
  return data;
}

export async function login(server, username, password) {
  const data = await request(server, '/api/auth/login', {
    method: 'POST',
    body: { username, password }
  });
  if (!data || !data.token) throw new SyncError('登录失败：服务器未返回 token');
  return data;
}

export async function fetchStatus(server, token) {
  return request(server, '/api/sync/status', { token });
}

export async function fetchSnapshot(server, token, revision = 'latest', timeout = 60000) {
  return request(server, `/api/sync/snapshot?revision=${encodeURIComponent(revision)}`, { token, timeout });
}

/* ------------------------------ 本地库读写 ------------------------------ */

/** 读出整库（已 checkpoint），返回 { base64, bytes, sha256, size } */
export async function readLocalDatabase() {
  if (!IS_NATIVE) throw new SyncError('同步需要原生 App 环境');
  await initSQLite();
  await checkpointSQLite();
  const loc = await locateDatabaseFile(DB_FILE_NAME);
  const file = await Filesystem.readFile({ path: loc.path, directory: loc.directory });
  const base64 = typeof file.data === 'string' ? file.data : bytesToBase64(new Uint8Array(file.data));
  const bytes = base64ToBytes(base64);
  return { base64, bytes, sha256: sha256Hex(bytes), size: bytes.length };
}

/**
 * 上传本地库
 * @param {object} opts
 * @param {number} opts.baseRevision 服务器上本次上传所基于的版本
 * @param {string} opts.device 设备标识，便于在服务器上区分来源
 */
export async function pushSnapshot({ server, token, baseRevision, device }) {
  const db = await readLocalDatabase();
  const result = await request(server, '/api/sync/snapshot', {
    method: 'PUT',
    token,
    timeout: 60000,
    body: {
      baseRevision: Number(baseRevision) || 0,
      sha256: db.sha256,
      size: db.size,
      device: String(device || '').slice(0, 100),
      clientTime: new Date().toISOString(),
      data: db.base64
    }
  });
  return { ...result, localSha256: db.sha256, localSize: db.size };
}

/**
 * 用服务器快照覆盖本地库
 * @returns {Promise<{revision:number, size:number, sha256:string}>}
 */
export async function pullSnapshot({ server, token, revision = 'latest' }) {
  if (!IS_NATIVE) throw new SyncError('同步需要原生 App 环境');
  const snap = await fetchSnapshot(server, token, revision);
  const bytes = base64ToBytes(snap.data);
  const header = new TextDecoder().decode(bytes.subarray(0, 16));
  if (!header.startsWith('SQLite format 3')) throw new SyncError('服务器返回的不是有效的数据库文件');
  const digest = sha256Hex(bytes);
  if (snap.sha256 && snap.sha256 !== digest) throw new SyncError('下载校验失败（sha256 不一致）');

  await initSQLite();
  const loc = await locateDatabaseFile(DB_FILE_NAME);
  await Filesystem.writeFile({
    path: loc.path,
    data: bytesToBase64(bytes),
    directory: loc.directory,
    recursive: true
  });
  await clearDatabaseJournal(loc);

  return { revision: snap.revision, size: bytes.length, sha256: digest };
}
