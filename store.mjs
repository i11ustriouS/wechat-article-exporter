// Persistent state + password auth + access log for the export tool.
//
// Two password levels:
//   access —— 打开工具、解析文章需要它
//   admin  —— 进入管理后台需要它，可改两个密码、看解析记录
//
// Secrets are stored as scrypt hashes; sessions are HMAC-signed cookies, so
// nothing here trusts client-provided state.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 云平台的持久卷通常挂载在其他路径；用 DATA_DIR 环境变量指过去，
// 否则每次重新部署都会丢失密码和记录。
const CONFIGURED_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(HERE, 'data');

/**
 * 挑一个真正可写的数据目录。
 *
 * 云平台的容器里，配置的路径未必存在或可写（比如挂了磁盘但没挂载成功，
 * 或者路径落在只读层）。这种情况下直接 mkdir 抛错会让进程以退出码 1
 * 启动失败——整个服务起不来。降级到系统临时目录，至少能跑起来，
 * 只是重启后数据不保留。
 */
function resolveDataDir() {
  const candidates = [CONFIGURED_DIR];
  if (process.env.TMPDIR) candidates.push(path.join(process.env.TMPDIR, 'wechat-exporter'));
  candidates.push(path.join(HERE, '.data-fallback'));
  if (process.platform !== 'win32') candidates.push('/tmp/wechat-exporter');

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      // 真正写一次才能确认有权限（只 mkdir 通过不代表能写文件）
      const probe = path.join(dir, '.write-probe');
      fs.writeFileSync(probe, 'ok', 'utf8');
      fs.unlinkSync(probe);
      if (dir !== CONFIGURED_DIR) {
        console.warn(`[warn] 数据目录不可写：${CONFIGURED_DIR}`);
        console.warn(`[warn] 已降级到 ${dir}（重启后数据不保留）`);
      }
      return dir;
    } catch {
      // 换下一个候选
    }
  }
  throw new Error(`没有任何可写的数据目录（尝试过：${candidates.join(', ')}）`);
}

const DATA_DIR = resolveDataDir();
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const ACCESS_COOKIE = 'wx_tool_session';
const ADMIN_COOKIE = 'wx_tool_admin';
const ACCESS_TTL = 12 * 60 * 60; // 12h
const ADMIN_TTL = 8 * 60 * 60; // 8h
const MAX_LOGS = 3000;

// ip -> { fails, blockedUntil }
const loginAttempts = new Map();
const MAX_FAILS = 6;
const BLOCK_MS = 10 * 60 * 1000;

export const COOKIES = { ACCESS_COOKIE, ADMIN_COOKIE, ACCESS_TTL, ADMIN_TTL };

function writeStateFile(next) {
  // 落盘失败不应该让服务崩掉：状态已经更新在内存里，功能照常可用，
  // 只是这次改动没持久化。
  try {
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (error) {
    console.warn(`[warn] 写入状态文件失败（改动仅在内存中生效）：${error.message}`);
  }
}

function ensureState() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(STATE_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (raw && raw.secret) return raw;
    } catch {
      // 状态文件损坏：备份后重建，避免工具完全打不开。
      try {
        fs.copyFileSync(STATE_FILE, `${STATE_FILE}.broken-${Date.now()}`);
      } catch {}
    }
  }
  const fresh = {
    // 部署时用 SESSION_SECRET 固定下来，容器重启后已登录会话仍然有效；
    // 没配置就随机生成（本机场景无所谓，进程一直活着）。
    secret: String(process.env.SESSION_SECRET || '').trim() ||
      crypto.randomBytes(32).toString('hex'),
    accessHash: '',
    adminHash: '',
    createdAt: new Date().toISOString(),
    logs: [],
  };
  writeStateFile(fresh);
  return fresh;
}

let state = ensureState();

function saveState(next = state) {
  state = next;
  writeStateFile(next);
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !String(password)) return false;
  const parts = String(stored).split(':');
  if (parts.length !== 3) return false;
  try {
    const [, salt, expected] = parts;
    const derived = crypto.scryptSync(String(password), salt, 32).toString('hex');
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(derived, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function sign(payload) {
  return crypto
    .createHmac('sha256', state.secret)
    .update(payload)
    .digest('base64url');
}

/**
 * 本进程实例的一次性标识。
 *
 * 会话 token 里带上它，意味着「服务一重启，所有旧会话立即作废」。
 * 免费实例休眠后会被重新拉起，此时必须重新输密码——否则浏览器里
 * 那个还没过期的 cookie 会让人直接以管理员身份打开后台。
 */
const BOOT_ID = crypto.randomBytes(12).toString('hex');

/**
 * 当前密码的指纹。
 *
 * 密码由部署平台的环境变量决定，改了变量重新部署后，旧 token 必须失效，
 * 否则改完密码等于没改。
 */
function passwordFingerprint() {
  return crypto
    .createHash('sha256')
    .update(`${BOOT_ID}:${state.accessHash}:${state.adminHash}`)
    .digest('base64url')
    .slice(0, 22);
}

function createToken(kind, ttl) {
  const payload = Buffer.from(
    JSON.stringify({ k: kind, exp: Date.now() + ttl * 1000, b: BOOT_ID, p: passwordFingerprint() }),
    'utf8',
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

function readToken(token, kind) {
  if (!token) return false;
  const idx = token.lastIndexOf('.');
  if (idx <= 0) return false;
  const payload = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  if (sig !== sign(payload)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.k !== kind) return false;
    if (typeof data.exp !== 'number' || data.exp < Date.now()) return false;
    // 进程重启过，或者密码变过 —— 旧会话一律不再认。
    if (data.b !== BOOT_ID) return false;
    if (data.p !== passwordFingerprint()) return false;
    return true;
  } catch {
    return false;
  }
}

export function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export function sessionOf(req) {
  const cookies = parseCookies(req);
  return {
    access: readToken(cookies[ACCESS_COOKIE], 'access'),
    admin: readToken(cookies[ADMIN_COOKIE], 'admin'),
  };
}

// 部署到公网（HTTPS）时必须加 Secure，本机 HTTP 调试时不能加，否则 cookie 存不下。
const SECURE = process.env.PUBLIC_HTTPS === '1' || Boolean(process.env.PORT);
const SECURE_FLAG = SECURE ? '; Secure' : '';

export function cookieFor(kind) {
  if (kind === 'admin') {
    return `${ADMIN_COOKIE}=${createToken('admin', ADMIN_TTL)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ADMIN_TTL}${SECURE_FLAG}`;
  }
  return `${ACCESS_COOKIE}=${createToken('access', ACCESS_TTL)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${ACCESS_TTL}${SECURE_FLAG}`;
}

export function clearCookieFor(kind) {
  const name = kind === 'admin' ? ADMIN_COOKIE : ACCESS_COOKIE;
  return `${name}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${SECURE_FLAG}`;
}

export function loginBlocked(ip) {
  const rec = loginAttempts.get(ip);
  if (!rec) return 0;
  if (rec.blockedUntil && rec.blockedUntil > Date.now()) {
    return Math.ceil((rec.blockedUntil - Date.now()) / 1000);
  }
  return 0;
}

export function noteLoginFailure(ip) {
  const rec = loginAttempts.get(ip) || { fails: 0, blockedUntil: 0 };
  rec.fails += 1;
  if (rec.fails >= MAX_FAILS) {
    rec.blockedUntil = Date.now() + BLOCK_MS;
    rec.fails = 0;
  }
  loginAttempts.set(ip, rec);
}

export function noteLoginSuccess(ip) {
  loginAttempts.delete(ip);
}

export const checkAccess = (password) => verifyPassword(password, state.accessHash);
export const checkAdmin = (password) => verifyPassword(password, state.adminHash);

export function hasPasswords() {
  return Boolean(state.accessHash && state.adminHash);
}

/**
 * 首次启动时确定密码。
 *
 * 优先读取环境变量 ACCESS_PASSWORD / ADMIN_PASSWORD —— 这是无持久卷部署
 * （比如 Render 免费实例每次重启都是全新容器）时的救命手段：密码固定在
 * 环境变量里，重启后不会变成新的随机串。
 *
 * 两者都没配置时才生成随机密码，并在控制台打印一次。
 */
export function bootstrapPasswords() {
  const envAccess = String(process.env.ACCESS_PASSWORD || '').trim();
  const envAdmin = String(process.env.ADMIN_PASSWORD || '').trim();

  // 环境变量优先：即使已有旧密码也覆盖，方便随时在平台面板改。
  if (envAccess || envAdmin) {
    if (envAccess) state.accessHash = hashPassword(envAccess);
    if (envAdmin) state.adminHash = hashPassword(envAdmin);
    if (!state.accessHash) state.accessHash = hashPassword(randomPassword(8));
    if (!state.adminHash) state.adminHash = hashPassword(randomPassword(10));
    saveState();
    return { fromEnv: true, access: envAccess, admin: envAdmin };
  }

  if (hasPasswords()) return null;

  const access = randomPassword(8);
  const admin = randomPassword(10);
  state.accessHash = hashPassword(access);
  state.adminHash = hashPassword(admin);
  saveState();
  return { access, admin };
}

function randomPassword(len) {
  // 去掉容易看错的 0/O/1/l/I
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += alphabet[crypto.randomInt(alphabet.length)];
  }
  return out;
}

export function updatePassword(kind, password) {
  if (kind === 'access') {
    state.accessHash = hashPassword(password);
  } else if (kind === 'admin') {
    state.adminHash = hashPassword(password);
  } else {
    throw new Error('未知的密码类型');
  }
  saveState();
}

/** 记一条访问日志；只保留最近 MAX_LOGS 条。 */
export function addLog(entry) {
  const record = {
    time: new Date().toISOString(),
    action: String(entry.action || '解析').slice(0, 20),
    url: String(entry.url || '').slice(0, 500),
    title: String(entry.title || '').slice(0, 200),
    ip: String(entry.ip || '').slice(0, 60),
    ok: entry.ok !== false,
    detail: String(entry.detail || '').slice(0, 200),
  };
  state.logs.unshift(record);
  if (state.logs.length > MAX_LOGS) state.logs.length = MAX_LOGS;
  saveState();
  return record;
}

export function listLogs({ limit = 200, offset = 0, action } = {}) {
  let items = state.logs;
  if (action) items = items.filter((l) => l.action === action);
  return {
    total: items.length,
    items: items.slice(offset, offset + limit),
    actions: [...new Set(state.logs.map((l) => l.action))],
  };
}

export function clearLogs() {
  state.logs = [];
  saveState();
}

export function stats() {
  const today = new Date().toISOString().slice(0, 10);
  const todayCount = state.logs.filter((l) => l.time.slice(0, 10) === today).length;
  return {
    total: state.logs.length,
    today: todayCount,
    createdAt: state.createdAt,
  };
}
