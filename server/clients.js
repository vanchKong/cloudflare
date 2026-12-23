import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const UA = 'Mozilla/5.0 (compatible; cfst-opt/1.0)';

function friendlyError(error, target) {
  const host = target.hostname;
  const port = target.port || (target.protocol === 'https:' ? '443' : '80');
  if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') {
    return new Error(`无法解析 ${host}：host 网络下请填 127.0.0.1:端口 或宿主 IP，不要填容器名`);
  }
  if (error.code === 'ECONNREFUSED') {
    return new Error(`连接 ${host}:${port} 被拒绝：服务未启动，或该端口没有映射到宿主机`);
  }
  if (error.code === 'ETIMEDOUT') {
    return new Error(`连接 ${host}:${port} 超时：检查服务监听地址与防火墙`);
  }
  if (error.code === 'EHOSTUNREACH' || error.code === 'ENETUNREACH') {
    return new Error(`到 ${host}:${port} 的网络不可达：确认两者在同一网段或同一网络命名空间`);
  }
  if (!error.code) {
    return new Error(`${error.message}（目标 ${target.protocol}//${host}:${port}）`);
  }
  return new Error(`${error.message}（目标 ${target.protocol}//${host}:${port}）`);
}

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
    req.on('timeout', () =>
      req.destroy(Object.assign(new Error(`请求 ${target.host} 超时`), { code: 'ETIMEDOUT' })),
    );
    req.on('error', (error) => reject(friendlyError(error, target)));
    if (body) req.write(body);
    req.end();
  });
}

function baseUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('未填写服务地址');
  return text.replace(/\/+$/, '');
}

/**
 * Transmission 的 RPC 路径可能是 /transmission/rpc，也可能被改成 /rpc 等自定义值。
 * 这里按「用户填写 → 常见值」生成候选，逐个探测，避免让人猜路径。
 */
const TR_PATHS = ['/transmission/rpc', '/rpc', '/transmission/', '/'];

export function transmissionCandidates(raw) {
  const base = baseUrl(raw);
  const url = new URL(base);
  const configured = url.pathname.replace(/\/+$/, '');
  const paths = [];
  if (configured) paths.push(configured);
  for (const path of TR_PATHS) if (!paths.includes(path)) paths.push(path);
  return paths.map((path) => `${url.origin}${path}`);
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
  // 开启「localhost 免密」时可能不返回 SID，此时按匿名会话继续
  return pairs.join('; ');
}

function sessionHeaders(session, extra = {}) {
  const headers = { Referer: session.origin ?? session.base, ...extra };
  if (session.cookie) headers.Cookie = session.cookie;
  if (session.hostHeader) headers.Host = session.hostHeader;
  return headers;
}

async function qbLogin(config, hostHeader = null) {
  const base = baseUrl(config.url);
  const protocol = new URL(base).protocol;
  const origin = hostHeader ? `${protocol}//${hostHeader}` : base;
  const body = new URLSearchParams({ username: config.username ?? '', password: config.password ?? '' }).toString();
  const res = await request(`${base}/api/v2/auth/login`, {
    method: 'POST',
    headers: sessionHeaders(
      { origin, hostHeader },
      { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin },
    ),
    body,
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(
      hostHeader
        ? `qBittorrent 仍然返回 ${res.status}`
        : `qBittorrent 返回 ${res.status}：IP 被封禁、Host header 校验不匹配，或前面有反向代理要求认证`,
    );
  }
  if (res.status !== 200) throw new Error(`qBittorrent 登录失败（HTTP ${res.status}）`);
  if (res.text.trim() !== 'Ok.') throw new Error('qBittorrent 登录失败：用户名或密码错误');
  return { base, origin, hostHeader, cookie: cookieFrom(res.headers) };
}

/**
 * qBittorrent 4.6+ 默认开启「Host header 校验」，用局域网 IP 访问可能被 403。
 * 这里先用原地址登录，被 403 时自动改用 localhost 作为 Host/Origin 再试一次。
 */
export async function createQbSession(config) {
  try {
    return await qbLogin(config);
  } catch (error) {
    if (!/40[13]/.test(error.message)) throw error;
    const parsed = new URL(baseUrl(config.url));
    const hostHeader = `localhost${parsed.port ? `:${parsed.port}` : ''}`;
    try {
      return await qbLogin(config, hostHeader);
    } catch (retryError) {
      throw new Error(
        `qBittorrent 连接失败：${error.message}；改用 ${hostHeader} 重试仍失败（${retryError.message}）。` +
          '可在 qB 设置 → Web UI 关闭「启用 Host header 校验」、检查 IP 封禁，并确认地址直连 qB 而不是带 Basic 认证的反向代理',
      );
    }
  }
}

async function qbGetJson(session, path) {
  const res = await request(`${session.base}${path}`, { headers: sessionHeaders(session) });
  if (res.status === 403) throw new Error('qBittorrent 返回 403：登录态无效或 IP 被限制');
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
  const session = await createQbSession(config);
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

  if (!trackers.length) {
    try {
      const main = await qbGetJson(session, '/api/v2/sync/maindata');
      const list = Object.values(main?.torrents ?? {})
        .map((item) => item?.tracker)
        .filter(Boolean);
      if (list.length) {
        ctx?.log?.('ℹ️ 使用 sync/maindata 返回的活动 tracker');
        trackers = list;
      }
    } catch {
      // 忽略，继续走后续回退
    }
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
    if (res.status === 404) {
      throw new Error(`Transmission RPC 地址不存在：${this.base}（标准地址为 /transmission/rpc）`);
    }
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

async function pickTransmissionSession(config) {
  const errors = [];
  for (const endpoint of transmissionCandidates(config.url)) {
    const session = new TransmissionSession({ ...config, url: endpoint });
    try {
      const stats = await session.rpc({ method: 'session-stats' });
      return { session, endpoint, stats, errors };
    } catch (error) {
      errors.push(`${new URL(endpoint).pathname} → ${error.message}`);
    }
  }
  throw new Error(`Transmission 连接失败（已尝试多个 RPC 路径）：${errors.join('；')}`);
}

export async function fetchTransmissionTrackers(config, ctx) {
  const { session, endpoint, stats, errors } = await pickTransmissionSession(config);
  if (errors.length) ctx?.log?.(`🔌 Transmission 自动使用 RPC 路径：${new URL(endpoint).pathname}`);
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
  const session = await createQbSession(config);
  const res = await request(`${session.base}/api/v2/torrents/reannounce`, {
    method: 'POST',
    headers: sessionHeaders(session, { 'Content-Type': 'application/x-www-form-urlencoded' }),
    body: 'hashes=all',
  });
  if (res.status !== 200) throw new Error(`reannounce 返回 HTTP ${res.status}`);
  return true;
}

export async function reconnectTransmission(config) {
  const { session } = await pickTransmissionSession(config);
  await session.rpc({ method: 'torrent-reannounce' });
  return true;
}

/* ------------------------------ 连通性测试 ------------------------------ */

export async function testClient(type, config) {
  if (type === 'qbittorrent') {
    const session = await createQbSession(config);
    const versionRes = await request(`${session.base}/api/v2/app/version`, { headers: sessionHeaders(session) });
    if (versionRes.status === 403) {
      throw new Error('qBittorrent 可登录但接口返回 403：检查「IP 封禁」与 Host header 校验');
    }
    const torrents = await qbGetJson(session, '/api/v2/torrents/info');
    return {
      ok: true,
      endpoint: session.base,
      version: versionRes.text.trim() || '未知',
      torrents: Array.isArray(torrents) ? torrents.length : 0,
    };
  }
  if (type === 'transmission') {
    const { session, endpoint, stats } = await pickTransmissionSession(config);
    const sessionInfo = await session.rpc({
      method: 'session-get',
      arguments: { fields: ['version', 'rpc-version'] },
    });
    return {
      ok: true,
      endpoint,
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