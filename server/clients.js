import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dns from 'node:dns/promises';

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
        // 必须显式给 Content-Length：不加的话 Node 会用 Transfer-Encoding: chunked，
        // 而 qBittorrent 的解析器只认 Content-Length，会把表单体整个丢掉（表现为 qB 日志里用户名为空）
        headers: {
          'User-Agent': UA,
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
          ...headers,
        },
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

/**
 * qBittorrent 4.x 的会话 Cookie 是 SID，5.x 改成了 QBT_SID_<端口>；
 * 两个都认，否则会出现「登录返回 Ok. 却因为没带上 Cookie 被后续接口判成未登录」。
 */
function cookieFrom(headers) {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const pairs = [];
  for (const item of list) {
    const pair = String(item).split(';')[0].trim();
    const name = pair.split('=')[0].trim();
    // 4.x 是 SID，5.x 是 QBT_SID_<端口>
    if (/^(?:QBT_)?SID/i.test(name)) pairs.push(pair);
  }
  return pairs.join('; ');
}

// qB 的 CSRF 校验只在 Origin/Referer 存在时比对，缺失即放行，因此后续接口也一律不带
function sessionHeaders(session, extra = {}) {
  return { ...(session.cookie ? { Cookie: session.cookie } : {}), ...extra };
}

// 开启「localhost 免密」时接口本来就能匿名访问，登录不会下发 Cookie
async function hasOpenAccess(base) {
  try {
    const res = await request(`${base}/api/v2/app/version`, { timeoutMs: 5000 });
    return res.status === 200 && /^v?\d/.test(res.text.trim());
  } catch {
    return false;
  }
}

/**
 * 按官方 WebUI API 登录：POST /api/v2/auth/login（form-urlencoded：username / password）
 *   5.0：200 + 文本 "Ok." 成功、"Fails." 账号密码错
 *   5.1+：改成 204 No Content 表示成功（成功时 view 层统一返回 204），凭证错直接 401
 * 两种都要认，会话始终在 Set-Cookie 里。
 * 文档：https://github.com/qbittorrent/qBittorrent/wiki/WebUI-API-(qBittorrent-5.0)
 * 不做 Host/Basic/http-https 之类的多重试：凭证错误重试只会累计失败次数并触发 IP 封禁。
 */
export async function createQbSession(config) {
  const body = new URLSearchParams({ username: config.username ?? '', password: config.password ?? '' }).toString();
  // 不主动带 Origin / Referer：qB 的 CSRF 校验只在两者存在时才比对，缺失是放行的，
  // 而反代改写 Host 时带上反而会被判成跨站（401）。
  const login = (target) =>
    request(`${target}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });

  const base = baseUrl(config.url);
  let target = base;

  // qB 的 Host header 校验要求 Host 与本机地址一致，所以 localhost / 局域网主机名会被判 401；
  // 这类名字解析到内网地址时统一换成 IP 再登录（正好这也只影响 qB 直连，不会打乱反代的域名）
  if (!net.isIP(new URL(base).hostname)) {
    const ip = await resolveIPv4(new URL(base).hostname);
    if (ip && isPrivateAddress(ip)) {
      const viaIp = new URL(base);
      viaIp.hostname = ip;
      target = viaIp.toString().replace(/\/$/, '');
    }
  }

  const res = await login(target);
  const text = res.text.trim();
  const www = String(res.headers['www-authenticate'] ?? '');
  const realm = /realm\s*=\s*"?([^"]+)"?/i.exec(www)?.[1] ?? '';

  if (res.status === 403 && /banned/i.test(text)) {
    throw new Error('qBittorrent 已封禁当前 IP（连续登录失败触发）：在 qB 里解除封禁或重启 qB 后再试');
  }
  if (res.status === 401) {
    if (/transmission/i.test(realm)) {
      throw new Error(
        `qBittorrent 地址填错了：${target} 返回的是 Transmission 的认证挑战（realm="${realm}"），这里要填 qB 的 WebUI 端口`,
      );
    }
    throw new Error(
      config.username
        ? 'qBittorrent 登录失败：用户名或密码错误（qB 5.1+ 用 401 表示凭证不对）；若密码确认无误，再检查地址是否为 qB 机器 IP 且端口与 WebUI 一致、以及 qB「Web 界面 → 安全」里的 Host header 校验/域名白名单'
        : 'qBittorrent 登录失败：用户名不能为空（密码可以为空，用户名必填）',
    );
  }
  if (res.status === 403) {
    throw new Error(
      `qBittorrent 返回 403：${/forbidden/i.test(text) ? '拿到会话但该接口被拒绝' : '请求被拒绝'}，请检查 qB 的「Host header 校验」与 IP 封禁状态`,
    );
  }
  if (res.status === 404) {
    throw new Error(`qBittorrent 登录接口不存在（404）：${target} 不是 qB 的 WebUI 地址`);
  }
  // 204：5.1+ 的成功；200 + "Ok."：5.0 的成功
  const accepted = res.status === 204 || (res.status === 200 && (text === 'Ok.' || text === ''));
  if (!accepted) {
    if (res.status !== 200) throw new Error(`qBittorrent 登录返回 HTTP ${res.status}`);
    throw new Error(
      config.username
        ? 'qBittorrent 登录失败：用户名或密码错误（每次失败都会累计，可能触发 IP 封禁，请核对后再试）'
        : 'qBittorrent 登录失败：用户名不能为空（密码可以为空，用户名必填）',
    );
  }

  const cookie = cookieFrom(res.headers);
  if (!cookie && !(await hasOpenAccess(target))) {
    throw new Error('qBittorrent 登录成功但没有返回会话 Cookie：请检查 qB 的 WebUI 设置与反向代理是否过滤了 Set-Cookie');
  }
  return { base: target, cookie };
}

// qB 的 Host header 校验要 Host 与本机地址一致，优先用 IPv4 最稳
async function resolveIPv4(hostname) {
  try {
    const result = await dns.lookup(hostname, { family: 4 });
    return result.address;
  } catch {
    return null;
  }
}

// 只把解析到内网/回环地址的主机名换成 IP，公网域名（通常走反代/隧道）保持原样
function isPrivateAddress(ip) {
  if (/^127\./.test(ip)) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  const match = /^172\.(\d+)\./.exec(ip);
  if (match) {
    const second = Number(match[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

async function qbGetJson(session, path) {
  const res = await request(`${session.base}${path}`, { headers: sessionHeaders(session) });
  if (res.status === 403) throw new Error('qBittorrent 返回 403：登录态无效或 IP 被限制');
  if (res.status === 204) return null; // 5.1+：无返回体时统一 204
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
  // 5.1+ 的成功响应是 204（无返回体），5.0 是 200
  if (res.status !== 200 && res.status !== 204) throw new Error(`reannounce 返回 HTTP ${res.status}`);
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