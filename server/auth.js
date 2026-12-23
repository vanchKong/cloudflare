import crypto from 'node:crypto';

const PASSWORD = String(process.env.WEB_PASSWORD ?? '').trim();
const COOKIE_NAME = 'cfst_auth';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const sessions = new Map();

export function authEnabled() {
  return Boolean(PASSWORD);
}

function digest(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest();
}

export function verifyPassword(input) {
  if (!authEnabled()) return true;
  return crypto.timingSafeEqual(digest(input), digest(PASSWORD));
}

function parseCookies(req) {
  const raw = String(req.headers.cookie ?? '');
  const cookies = new Map();
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    cookies.set(key, decodeURIComponent(part.slice(index + 1).trim()));
  }
  return cookies;
}

export function isAuthenticated(req) {
  if (!authEnabled()) return true;
  const token = parseCookies(req).get(COOKIE_NAME);
  if (!token) return false;
  const expires = sessions.get(token);
  if (!expires) return false;
  if (expires < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

export function createSessionCookie(req) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + TTL_MS);
  const secure = String(req.headers['x-forwarded-proto'] ?? '') === 'https';
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(TTL_MS / 1000)}${secure ? '; Secure' : ''}`;
}

export function clearSessionCookie(req) {
  const token = parseCookies(req).get(COOKIE_NAME);
  if (token) sessions.delete(token);
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

setInterval(() => {
  const now = Date.now();
  for (const [token, expires] of sessions) {
    if (expires < now) sessions.delete(token);
  }
}, 60 * 60 * 1000).unref();