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

// 只保留能解析出域名主机的 tracker 协议：udp 也要收，
// 否则大量私有站点/公共 tracker 只写 udp://，采集结果会是 0 个域名
const TRACKER_PROTOCOLS = new Set(['http:', 'https:', 'udp:']);

export function trackerHost(url) {
  try {
    const parsed = new URL(url);
    if (!TRACKER_PROTOCOLS.has(parsed.protocol)) return null;
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('.') || net.isIP(host)) return null;
    if (host === 'localhost' || host.endsWith('.local')) return null;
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
  if (session.authorization) headers.Authorization = session.authorization;
  return headers;
}

function basicAuth(config) {
  if (!config.username) return null;
  return `Basic ${Buffer.from(`${config.username}:${config.password ?? ''}`).toString('base64')}`;
}

async function qbLogin(config, variant = {}) {
  const base = baseUrl(config.url);
  const parsed = new URL(base);
  const hostHeader = variant.hostHeader ?? null;
  const origin = `${parsed.protocol}//${hostHeader ?? parsed.host}`;
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
  if (!variant.noReferer) {
    headers.Referer = origin;
    headers.Origin = origin;
  }
  if (hostHeader) headers.Host = hostHeader;
  const authorization = variant.basic ? basicAuth(config) : null;
  if (authorization) headers.Authorization = authorization;

  const body = new URLSearchParams({ username: config.username ?? '', password: config.password ?? '' }).toString();
  const res = await request(`${base}/api/v2/auth/login`, { method: 'POST', headers, body });
  const tag = hostHeader ? `Host=${hostHeader}` : 'Host=默认';
  const www = String(res.headers['www-authenticate'] ?? '');
  const realm = /realm\s*=\s*"?([^"]+)"?/i.exec(www)?.[1] ?? '';

  if (res.status === 401 || res.status === 403) {
    if (/banned/i.test(res.text)) {
      const error = new Error(
        'qBittorrent 已封禁当前出口 IP（多次登录失败触发）：到 qB 的 WebUI 选项里解除封禁或重启 qB 后再测试',
      );
      error.fatal = true;
      throw error;
    }
    const error = new Error(
      /transmission/i.test(realm)
        ? `${tag} → HTTP ${res.status}：这个地址返回的是 Transmission 的认证挑战（realm="${realm}"），端口填成了 Transmission 的 RPC 端口，请改成 qBittorrent WebUI 端口`
        : `${tag} → HTTP ${res.status}${www ? `（WWW-Authenticate: ${www}，说明前置了 Basic 认证）` : ''}`,
    );
    // 服务认错了：换 Host/认证组合只会继续撞同一个端口
    if (/transmission/i.test(realm)) error.fatal = true;
    throw error;
  }
  if (res.status !== 200) throw new Error(`${tag} → 登录失败（HTTP ${res.status}）`);
  if (res.text.trim() !== 'Ok.') {
    const error = new Error(
      config.username
        ? `${tag} → 用户名或密码错误（qB 已记录一次登录失败；连续失败可能触发 IP 封禁，请核对后再点测试）`
        : `${tag} → 用户名不能为空：qBittorrent Web UI 需要填写用户名（密码可以为空）`,
    );
    // 凭证问题重试无用，而且会累积 qB 的失败次数
    error.fatal = true;
    throw error;
  }
  return {
    base,
    origin,
    hostHeader,
    authorization,
    cookie: cookieFrom(res.headers),
  };
}

/**
 * 兼容不同 qB 部署：直接访问、Host header 校验、前置 Basic 认证、CSRF 头敏感等情况，
 * 依次尝试多种 Host/认证组合，返回第一个登录成功的会话。
 * http/https 协议写反时会自动换另一种协议再试一次。
 */
function candidateBases(raw) {
  const base = baseUrl(raw);
  const list = [base];
  try {
    const alt = new URL(base);
    alt.protocol = alt.protocol === 'http:' ? 'https:' : 'http:';
    const text = alt.toString().replace(/\/$/, '');
    if (!list.includes(text)) list.push(text);
  } catch {
    // 地址无效时交给正常流程报错
  }
  return list;
}

// 开启「localhost 免密」时接口可直接访问，登录反而会失败
async function hasOpenAccess(base) {
  try {
    const res = await request(`${base}/api/v2/app/version`, { timeoutMs: 5000 });
    return res.status === 200 && /^v?\d/.test(res.text.trim());
  } catch {
    return false;
  }
}

export async function createQbSession(config) {
  const failures = [];
  let authFailed = false;

  for (const base of candidateBases(config.url)) {
    const credentials = { ...config, url: base };
    const port = new URL(base).port;
    const localHost = `localhost${port ? `:${port}` : ''}`;
    const loopHost = `127.0.0.1${port ? `:${port}` : ''}`;
    const variants = [
      {},
      { hostHeader: localHost },
      { hostHeader: loopHost },
      { hostHeader: localHost, noReferer: true },
      { basic: true },
      { hostHeader: localHost, basic: true, noReferer: true },
    ];

    for (const variant of variants) {
      try {
        return await qbLogin(credentials, variant);
      } catch (error) {
        // 凭证错误或地址指到了别的服务：先看是不是免密访问，否则直接报错
        if (error.fatal) {
          if (await hasOpenAccess(base)) {
            return { base, origin: base, hostHeader: null, authorization: null, cookie: '' };
          }
          throw error;
        }
        failures.push(error.message);
        if (/HTTP 40[13]/.test(error.message)) authFailed = true;
      }
    }
  }

  const hint = authFailed
    ? '；连续 401/403 一般是前置反向代理要求 Basic 认证、IP 被封禁，或 WebUI 未开启'
    : '';
  const unique = [...new Set(failures)];
  const shown = unique.slice(0, 4).join('；') + (unique.length > 4 ? `；另有 ${unique.length - 4} 种组合同样失败` : '');
  throw new Error(`qBittorrent 连接失败（目标 ${candidateBases(config.url).join(' / ')}）：${shown}${hint}`);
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

/**
 * 同一域名可能有多条 tracker 地址：全部保留成候选池，
 * 检测时再从中随机取一条带路径/参数的完整地址（通常含 passkey）复测。
 */
function probeScore(url) {
  const text = String(url ?? '');
  if (/^https:/i.test(text)) return 2;
  if (/^http:/i.test(text)) return 1;
  return 0;
}

function dedupeUrls(list, limit = 20) {
  const seen = new Set();
  const result = [];
  for (const item of list ?? []) {
    const text = String(item ?? '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= limit) break;
  }
  return result;
}

function preferredUrl(urls) {
  let best = null;
  for (const url of urls) {
    if (best === null || probeScore(url) > probeScore(best)) best = url;
  }
  return best;
}

function aggregate(rawTrackers) {
  const hosts = new Map();
  for (const item of rawTrackers) {
    const url = typeof item === 'string' ? item : item?.url;
    const host = trackerHost(url);
    if (!host) continue;
    const current = hosts.get(host) ?? { host, urls: [], count: 0 };
    current.count += 1;
    if (url) current.urls.push(url);
    hosts.set(host, current);
  }
  return [...hosts.values()].map((item) => {
    const urls = dedupeUrls(item.urls);
    return { host: item.host, url: preferredUrl(urls), urls, count: item.count };
  });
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
  if (!hosts.length) {
    ctx?.log?.(
      `⚠️ qBittorrent：${count} 个种子，但 ${trackers.length} 条 tracker 里没有可解析的域名（纯 IP / DHT / LSD 会被忽略）`,
      'warn',
    );
  } else {
    ctx?.log?.(`✅ qBittorrent：解析出 ${hosts.length} 个 tracker 域名`);
  }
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
      throw new Error(
        /qBittorrent/i.test(res.text)
          ? '这个地址返回的是 qBittorrent 的 Web 页面：请填 Transmission 的 RPC 地址（如 http://127.0.0.1:9091）'
          : 'Transmission 返回非 JSON 数据',
      );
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
  if (!hosts.length) {
    ctx?.log?.(
      `⚠️ Transmission：${torrents.length} 个种子，但 ${raw.length} 条 tracker 里没有可解析的域名（纯 IP / DHT / LSD 会被忽略）`,
      'warn',
    );
  } else {
    ctx?.log?.(`✅ Transmission：解析出 ${hosts.length} 个 tracker 域名`);
  }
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
    const current = byHost.get(item.host) ?? {
      host: item.host,
      url: item.url,
      urls: item.urls ?? [],
      count: 0,
      client: item.client,
    };
    current.count += item.count ?? 1;
    // 多客户端/多地址时优先保留 http(s) 的完整地址，其余地址留在候选池里
    if (probeScore(item.url) > probeScore(current.url)) current.url = item.url;
    current.urls = dedupeUrls([...(current.urls ?? []), ...(item.urls ?? [])]);
    if (item.client && !String(current.client ?? '').includes(item.client)) {
      current.client = current.client ? `${current.client},${item.client}` : item.client;
    }
    byHost.set(item.host, current);
  }

  return { trackers: [...byHost.values()], stats };
}