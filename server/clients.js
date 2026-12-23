import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const UA = 'Mozilla/5.0 (compatible; cfst-opt/1.0)';

function request(url, { method = 'GET', headers = {}, body = null, timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      reject(new Error(`地址格式不正确：${url}`));
      return;
    }
    const isHttps = target.protocol === 'https:';
    const client = isHttps ? https : http;
    const req = client.request(
      {
        host: target.hostname,
        port: Number(target.port) || (isHttps ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        timeout: timeoutMs,
        headers: { 'User-Agent': UA, ...headers },
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }),
        );
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`请求 ${target.host} 超时`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function baseUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('未填写服务地址');
  return text.replace(/\/+$/, '');
}

export function trackerHost(url) {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return null;
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('.') || net.isIP(host)) return null;
    return host;
  } catch {
    return null;
  }
}

/* ------------------------------ qBittorrent ------------------------------ */

function cookieFrom(headers) {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const pairs = [];
  for (const item of list) {
    const pair = String(item).split(';')[0].trim();
    if (pair.startsWith('SID=')) pairs.push(pair);
  }
  if (!pairs.length) throw new Error('qBittorrent 未返回 SID Cookie，登录失败');
  return pairs.join('; ');
}

async function qbLogin(config) {
  const base = baseUrl(config.url);
  const body = new URLSearchParams({ username: config.username ?? '', password: config.password ?? '' }).toString();
  const res = await request(`${base}/api/v2/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: base, Origin: base },
    body,
  });
  if (res.status === 403) throw new Error('qBittorrent 拒绝访问（IP 被封禁或未开启 WebUI）');
  if (res.status !== 200) throw new Error(`qBittorrent 登录失败（HTTP ${res.status}）`);
  if (res.text.trim() !== 'Ok.') throw new Error('qBittorrent 登录失败：用户名或密码错误');
  return { base, cookie: cookieFrom(res.headers) };
}

async function qbGetJson(session, path) {
  const res = await request(`${session.base}${path}`, {
    headers: { Cookie: session.cookie, Referer: session.base },
  });
  if (res.status !== 200) throw new Error(`qBittorrent 接口 ${path} 返回 HTTP ${res.status}`);
  try {
    return JSON.parse(res.text);
  } catch {
    throw new Error(`qBittorrent 接口 ${path} 返回非 JSON 数据`);
  }
}

function aggregate(rawTrackers) {
  const hosts = new Map();
  for (const item of rawTrackers) {
    const url = typeof item === 'string' ? item : item?.url;
    const host = trackerHost(url);
    if (!host) continue;
    const current = hosts.get(host) ?? { host, url, count: 0 };
    current.count += 1;
    hosts.set(host, current);
  }
  return [...hosts.values()];
}

export async function fetchQbittorrentTrackers(config, ctx) {
  const session = await qbLogin(config);
  const torrents = await qbGetJson(session, '/api/v2/torrents/info');
  const count = Array.isArray(torrents) ? torrents.length : 0;
  ctx?.log?.(`📥 qBittorrent：${count} 个种子，开始收集 tracker`);

  let trackers = [];
  try {
    const all = await qbGetJson(session, '/api/v2/torrents/trackers?hash=all');
    if (Array.isArray(all) && all.length) trackers = all;
  } catch {
    // 旧版本不支持 hash=all，走下面的回退
  }

  if (!trackers.length && Array.isArray(torrents)) {
    const inline = torrents.map((item) => item?.tracker).filter(Boolean);
    if (inline.length) {
      ctx?.log?.('ℹ️ 当前版本不支持一次性获取全部 tracker，改用种子列表中的活动 tracker');
      trackers = inline;
    }
  }

  if (!trackers.length && Array.isArray(torrents)) {
    const limit = Math.min(torrents.length, 300);
    ctx?.log?.(`⚠️ 回退为逐个种子查询 tracker（限制前 ${limit} 个）`);
    for (let index = 0; index < limit; index += 1) {
      const hash = torrents[index]?.hash;
      if (!hash) continue;
      try {
        const list = await qbGetJson(session, `/api/v2/torrents/trackers?hash=${encodeURIComponent(hash)}`);
        if (Array.isArray(list)) trackers.push(...list);
      } catch {
        // 忽略单个种子失败
      }
    }
  }

  const hosts = aggregate(trackers);
  ctx?.log?.(`✅ qBittorrent：解析出 ${hosts.length} 个 tracker 域名`);
  return { torrents: count, trackers: hosts };
}

/* ------------------------------ Transmission ------------------------------ */

class TransmissionSession {
  constructor(config) {
    this.base = baseUrl(config.url);
    this.config = config;
    this.sessionId = '';
    this.authHeader = config.username
      ? `Basic ${Buffer.from(`${config.username}:${config.password ?? ''}`).toString('base64')}`
      : null;
  }

  async rpc(payload, depth = 0) {
    const res = await request(this.base, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.authHeader ? { Authorization: this.authHeader } : {}),
        ...(this.sessionId ? { 'X-Transmission-Session-Id': this.sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    if (res.status === 409 && depth < 2) {
      this.sessionId = String(res.headers['x-transmission-session-id'] ?? '');
      if (!this.sessionId) throw new Error('Transmission 未返回会话 ID');
      return this.rpc(payload, depth + 1);
    }
    if (res.status === 401) throw new Error('Transmission 认证失败：用户名或密码错误');
    if (res.status !== 200) throw new Error(`Transmission 返回 HTTP ${res.status}`);
    let parsed;
    try {
      parsed = JSON.parse(res.text);
    } catch {
      throw new Error('Transmission 返回非 JSON 数据');
    }
    if (parsed.result !== 'success') throw new Error(`Transmission RPC 失败：${parsed.result}`);
    return parsed.arguments ?? {};
  }
}

export async function fetchTransmissionTrackers(config, ctx) {
  const session = new TransmissionSession(config);
  const stats = await session.rpc({ method: 'session-stats' });
  ctx?.log?.(`📥 Transmission：${stats.torrentCount ?? 0} 个种子，开始收集 tracker`);

  const args = await session.rpc({
    method: 'torrent-get',
    arguments: { fields: ['hashString', 'name', 'trackers', 'trackerStats'] },
  });
  const torrents = Array.isArray(args.torrents) ? args.torrents : [];
  const raw = [];
  for (const torrent of torrents) {
    const stats = Array.isArray(torrent.trackerStats) ? torrent.trackerStats : [];
    if (stats.length) {
      for (const item of stats) {
        if (item?.announce) raw.push(item.announce);
        else if (item?.host) raw.push({ url: `https://${item.host}/` });
      }
      continue;
    }
    for (const tracker of Array.isArray(torrent.trackers) ? torrent.trackers : []) {
      if (tracker?.announce) raw.push(tracker.announce);
    }
  }

  const hosts = aggregate(raw);
  ctx?.log?.(`✅ Transmission：解析出 ${hosts.length} 个 tracker 域名`);
  return { torrents: torrents.length || stats.torrentCount || 0, trackers: hosts };
}

export async function reconnectQbittorrent(config) {
  const session = await qbLogin(config);
  const res = await request(`${session.base}/api/v2/torrents/reannounce`, {
    method: 'POST',
    headers: {
      Cookie: session.cookie,
      Referer: session.base,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'hashes=all',
  });
  if (res.status !== 200) throw new Error(`reannounce 返回 HTTP ${res.status}`);
  return true;
}

export async function reconnectTransmission(config) {
  const session = new TransmissionSession(config);
  await session.rpc({ method: 'torrent-reannounce' });
  return true;
}

/* ------------------------------ 连通性测试 ------------------------------ */

export async function testClient(type, config) {
  if (type === 'qbittorrent') {
    const session = await qbLogin(config);
    const versionRes = await request(`${session.base}/api/v2/app/version`, {
      headers: { Cookie: session.cookie, Referer: session.base },
    });
    const torrents = await qbGetJson(session, '/api/v2/torrents/info');
    return {
      ok: true,
      version: versionRes.text.trim() || '未知',
      torrents: Array.isArray(torrents) ? torrents.length : 0,
    };
  }
  if (type === 'transmission') {
    const session = new TransmissionSession(config);
    const [sessionInfo, stats] = await Promise.all([
      session.rpc({ method: 'session-get', arguments: { fields: ['version', 'rpc-version'] } }),
      session.rpc({ method: 'session-stats' }),
    ]);
    return {
      ok: true,
      version: sessionInfo.version ?? '未知',
      torrents: stats.torrentCount ?? 0,
    };
  }
  throw new Error(`未知的客户端类型：${type}`);
}

export async function syncEnabledTrackers(settings, ctx) {
  const { clients } = settings;
  const merged = [];
  const stats = {};

  if (clients.qbittorrent?.enabled) {
    try {
      const result = await fetchQbittorrentTrackers(clients.qbittorrent, ctx);
      merged.push(...result.trackers.map((item) => ({ ...item, client: 'qbittorrent' })));
      stats.qbittorrent = { torrents: result.torrents, hosts: result.trackers.length };
    } catch (error) {
      ctx?.log?.(`⚠️ qBittorrent 同步失败：${error.message}`, 'warn');
      stats.qbittorrent = { torrents: 0, hosts: 0, error: error.message };
    }
  }

  if (clients.transmission?.enabled) {
    try {
      const result = await fetchTransmissionTrackers(clients.transmission, ctx);
      merged.push(...result.trackers.map((item) => ({ ...item, client: 'transmission' })));
      stats.transmission = { torrents: result.torrents, hosts: result.trackers.length };
    } catch (error) {
      ctx?.log?.(`⚠️ Transmission 同步失败：${error.message}`, 'warn');
      stats.transmission = { torrents: 0, hosts: 0, error: error.message };
    }
  }

  const byHost = new Map();
  for (const item of merged) {
    const current = byHost.get(item.host) ?? { host: item.host, url: item.url, count: 0, client: item.client };
    current.count += item.count ?? 1;
    if (item.client && !String(current.client ?? '').includes(item.client)) {
      current.client = current.client ? `${current.client},${item.client}` : item.client;
    }
    byHost.set(item.host, current);
  }

  return { trackers: [...byHost.values()], stats };
}