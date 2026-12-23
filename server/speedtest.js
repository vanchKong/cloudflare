import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';

const UA = 'Mozilla/5.0 (compatible; cfst-opt/1.0; +https://github.com/vanchKong/cloudflare)';

// Cloudflare 官方网段（在线获取失败时的兜底，与 https://www.cloudflare.com/ips-v4 一致）
const FALLBACK_V4 = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];

const FALLBACK_V6 = [
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

/* ------------------------------ 网段与随机 IP ------------------------------ */

function v4ToBig(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) throw new Error(`无效 IPv4: ${ip}`);
  return parts.reduce((acc, part) => {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) throw new Error(`无效 IPv4: ${ip}`);
    return (acc << 8n) + BigInt(n);
  }, 0n);
}

function bigToV4(value) {
  return [24n, 16n, 8n, 0n].map((shift) => Number((value >> shift) & 255n)).join('.');
}

function v6ToBig(ip) {
  const [head, tail] = ip.split('::');
  const parse = (chunk) => (chunk ? chunk.split(':') : []);
  let groups;
  if (tail === undefined) {
    groups = parse(head);
  } else {
    const left = parse(head);
    const right = parse(tail);
    const fill = 8 - left.length - right.length;
    if (fill < 0) throw new Error(`无效 IPv6: ${ip}`);
    groups = [...left, ...Array(fill).fill('0'), ...right];
  }
  if (groups.length !== 8) throw new Error(`无效 IPv6: ${ip}`);
  return groups.reduce((acc, group) => (acc << 16n) + BigInt(parseInt(group || '0', 16)), 0n);
}

function bigToV6(value) {
  const groups = [];
  for (let i = 7; i >= 0; i -= 1) {
    groups.push(((value >> BigInt(i * 16)) & 0xffffn).toString(16));
  }
  return groups.join(':');
}

function parseCidr(text) {
  const raw = String(text).trim();
  const slash = raw.indexOf('/');
  const address = slash === -1 ? raw : raw.slice(0, slash);
  const version = address.includes(':') ? 6 : 4;
  const totalBits = version === 4 ? 32 : 128;
  const prefix = slash === -1 ? totalBits : Number(raw.slice(slash + 1));
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > totalBits) {
    throw new Error(`无效 CIDR: ${raw}`);
  }
  const base = version === 4 ? v4ToBig(address) : v6ToBig(address);
  const hostBits = totalBits - prefix;
  const mask = ((1n << BigInt(prefix)) - 1n) << BigInt(hostBits);
  return {
    version,
    prefix,
    base: base & mask,
    hostBits,
    size: 1n << BigInt(hostBits),
  };
}

const CF_NETWORKS = new Map();

function cloudflareNetworks(version) {
  if (!CF_NETWORKS.has(version)) {
    const list = version === 6 ? FALLBACK_V6 : FALLBACK_V4;
    CF_NETWORKS.set(version, list.map((item) => parseCidr(item)));
  }
  return CF_NETWORKS.get(version);
}

/**
 * 判断一个 IP 是否落在 Cloudflare 官方网段内，用于托管检测：
 * 解析结果在 CF 网段即可确认域名由 CF 托管（不依赖 443 端口是否有 HTTP 服务）。
 */
export function isCloudflareIp(address) {
  const text = String(address ?? '').trim();
  if (!text) return false;
  const version = text.includes(':') ? 6 : 4;
  let value;
  try {
    value = version === 6 ? v6ToBig(text) : v4ToBig(text);
  } catch {
    return false;
  }
  return cloudflareNetworks(version).some((cidr) => {
    const mask = ((1n << BigInt(cidr.prefix)) - 1n) << BigInt(cidr.hostBits);
    return (value & mask) === cidr.base;
  });
}

function randomBelow(limit) {
  if (limit <= 1n) return 0n;
  const bytes = Math.ceil(limit.toString(2).length / 8);
  const buffer = crypto.randomBytes(Math.max(bytes, 1));
  let value = 0n;
  for (const byte of buffer) value = (value << 8n) + BigInt(byte);
  return value % limit;
}

function ipFromCidr(cidr) {
  const offset = randomBelow(cidr.size);
  const value = cidr.base + offset;
  return cidr.version === 4 ? bigToV4(value) : bigToV6(value);
}

function buildPool(cidrs, count) {
  if (!cidrs.length) throw new Error('没有可用的 IP 网段');
  const weights = [];
  let total = 0n;
  for (const cidr of cidrs) {
    total += cidr.size;
    weights.push(total);
  }
  const picked = new Set();
  const ips = [];
  const maxAttempts = count * 20;
  for (let attempt = 0; attempt < maxAttempts && ips.length < count; attempt += 1) {
    const target = randomBelow(total);
    let index = weights.findIndex((weight) => target < weight);
    if (index < 0) index = cidrs.length - 1;
    const ip = ipFromCidr(cidrs[index]);
    if (picked.has(ip)) continue;
    picked.add(ip);
    ips.push(ip);
  }
  return ips;
}

async function fetchText(url, timeoutMs) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': UA },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

export async function loadCidrs(version, options, log) {
  const custom = String(options.customIps ?? '')
    .split(/[\s,;]+/)
    .map((item) => item.trim())
    .filter((item) => item && !item.startsWith('#'));
  if (options.sourceMode === 'custom' && custom.length) {
    const cidrs = [];
    for (const item of custom) {
      try {
        const cidr = parseCidr(item);
        if (cidr.version === (version === 'v6' ? 6 : 4)) cidrs.push(cidr);
      } catch (error) {
        log(`⚠️ 忽略无效条目 ${item}：${error.message}`, 'warn');
      }
    }
    if (!cidrs.length) throw new Error('自定义 IP 列表中没有匹配当前 IP 版本的有效条目');
    log(`📋 使用自定义 IP 列表：${cidrs.length} 个网段/地址`);
    return cidrs;
  }

  const fallback = version === 'v6' ? FALLBACK_V6 : FALLBACK_V4;
  const remoteUrl = `https://www.cloudflare.com/ips-${version === 'v6' ? 'v6' : 'v4'}`;
  try {
    const text = await fetchText(remoteUrl, 8000);
    const cidrs = text
      .split(/\s+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => parseCidr(item));
    if (cidrs.length) {
      log(`🌐 已获取 Cloudflare 官方 ${version === 'v6' ? 'IPv6' : 'IPv4'} 网段：${cidrs.length} 个`);
      return cidrs;
    }
  } catch (error) {
    log(`⚠️ 获取官方网段失败（${error.message}），使用内置网段`, 'warn');
  }
  return fallback.map((item) => parseCidr(item));
}

/* ------------------------------ 并发控制 ------------------------------ */

async function runPool(items, limit, worker, signal) {
  const results = new Array(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: size }, async () => {
    while (cursor < items.length) {
      if (signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch {
        results[index] = null;
      }
    }
  });
  await Promise.all(runners);
  return results;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------ 单点探测 ------------------------------ */

function tcpPing(ip, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const socket = net.connect({ host: ip, port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(Number(process.hrtime.bigint() - started) / 1e6));
    socket.once('timeout', () => finish(null));
    socket.once('error', () => finish(null));
  });
}

function requestOptions({ ip, port, hostname, path, timeoutMs }) {
  return {
    host: ip,
    port,
    path,
    method: 'GET',
    servername: hostname,
    agent: false,
    headers: {
      Host: hostname,
      'User-Agent': UA,
      Accept: '*/*',
      'Accept-Encoding': 'identity',
      Connection: 'close',
    },
    timeout: timeoutMs,
  };
}

function httpProbe({ ip, port, hostname, path, timeoutMs }) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const req = https.request(requestOptions({ ip, port, hostname, path, timeoutMs }), (res) => {
      const ttfb = Number(process.hrtime.bigint() - started) / 1e6;
      res.on('data', () => {});
      res.on('end', () => resolve({ ttfb, status: res.statusCode ?? 0 }));
      res.on('error', () => resolve({ ttfb, status: res.statusCode ?? 0 }));
      res.resume();
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve({ ttfb: null, error: error.message }));
    req.end();
  });
}

function downloadProbe({ ip, port, hostname, path, timeoutMs }) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    let firstByteAt = null;
    let bytes = 0;
    const req = https.request(requestOptions({ ip, port, hostname, path, timeoutMs }), (res) => {
      if ((res.statusCode ?? 0) >= 400) {
        res.resume();
        resolve({ bytes: 0, error: `HTTP ${res.statusCode}` });
        return;
      }
      res.on('data', (chunk) => {
        if (firstByteAt === null) firstByteAt = process.hrtime.bigint();
        bytes += chunk.length;
      });
      const done = () => {
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
        const ttfb = firstByteAt ? Number(firstByteAt - started) / 1e6 : null;
        const speed = bytes > 0 && elapsedMs > 0 ? bytes / 1024 / 1024 / (elapsedMs / 1000) : 0;
        resolve({ bytes, elapsedMs, ttfb, speed });
      };
      res.on('end', done);
      res.on('close', done);
      res.on('error', (error) => resolve({ bytes, error: error.message }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve({ bytes, error: error.message }));
    req.end();
  });
}

function speedUrlConfig(rawUrl) {
  const url = new URL(rawUrl);
  const hostname = url.hostname;
  const buildPath = (bytes) => {
    const copy = new URL(url.href);
    copy.searchParams.set('bytes', String(bytes));
    return `${copy.pathname}${copy.search}`;
  };
  return { hostname, buildPath };
}

/* ------------------------------ 主流程 ------------------------------ */

export const DEFAULT_OPTIONS = {
  count: 80,
  concurrency: 40,
  port: 443,
  latencyLimitMs: 300,
  downloadCount: 3,
  downloadBytes: 5 * 1024 * 1024,
  speedLimitMBps: 0,
  ipVersion: 'v4',
  sourceMode: 'official',
  customIps: '',
  url: 'https://speed.cloudflare.com/__down?bytes=',
  timeoutMs: 3000,
  downloadTimeoutMs: 15000,
  maxDurationMs: 180000,
};

/**
 * 自研 Cloudflare 优选引擎：
 * 1) TCP 握手延迟初筛 → 2) HTTP TTFB 复筛 → 3) 真实下载测速排名
 */
export async function runSpeedTest(options, ctx) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const { log, progress, signal, sleep: customSleep } = ctx;
  const wait = customSleep ?? sleep;

  const cidrs = await loadCidrs(opts.ipVersion, opts, log);
  const ips = buildPool(cidrs, Math.max(1, Number(opts.count) || 80));
  log(`🎲 随机生成 ${ips.length} 个候选 IP（${opts.ipVersion.toUpperCase()}，端口 ${opts.port}）`);

  // 总时长预算：到点后只收尾，不再发起新的探测
  const budget = Number(opts.maxDurationMs) || 0;
  const deadline = budget > 0 ? Date.now() + budget : 0;
  const expired = () => (deadline ? Date.now() > deadline : false);
  if (budget > 0) log(`⏱️ 本次测速预算 ${Math.round(budget / 1000)}s，超时自动收尾`);

  /* -------- 阶段 1：TCP 握手延迟 -------- */
  log(`🚀 阶段 1/3：TCP 握手延迟测速（并发 ${opts.concurrency}，超时 ${opts.timeoutMs}ms）`);
  progress({ stage: 'tcp', done: 0, total: ips.length, label: 'TCP 延迟测速' });
  let completed = 0;
  let alive = [];
  await runPool(
    ips,
    opts.concurrency,
    async (ip) => {
      if (expired()) return null;
      const latency = await tcpPing(ip, opts.port, opts.timeoutMs);
      completed += 1;
      if (completed % 20 === 0 || completed === ips.length) {
        progress({ stage: 'tcp', done: completed, total: ips.length, label: 'TCP 延迟测速' });
      }
      if (latency !== null && latency <= opts.latencyLimitMs) {
        alive.push({ ip, latency: Number(latency.toFixed(2)) });
      }
      return null;
    },
    signal,
  );

  if (signal?.aborted) throw new Error('任务已手动停止');
  alive.sort((a, b) => a.latency - b.latency);
  log(
    `✅ 阶段 1 完成：${alive.length}/${ips.length} 个 IP 延迟 ≤ ${opts.latencyLimitMs}ms` +
      (alive.length ? `，最快 ${alive[0].latency}ms` : ''),
    alive.length ? 'info' : 'warn',
  );
  if (!alive.length) throw new Error('没有 IP 通过延迟筛选，可尝试调高延迟上限或更换网络环境');

  /* -------- 阶段 2：HTTP TTFB -------- */
  const urlCfg = speedUrlConfig(opts.url);
  const probePath = urlCfg.buildPath(0);
  const httpCandidates = alive.slice(0, Math.max(Number(opts.downloadCount) * 6, 24));
  log(`🔍 阶段 2/3：HTTP 延迟复筛（${httpCandidates.length} 个候选，Host: ${urlCfg.hostname}）`);
  progress({ stage: 'http', done: 0, total: httpCandidates.length, label: 'HTTP 延迟复筛' });
  completed = 0;
  const probed = [];
  await runPool(
    httpCandidates,
    opts.concurrency,
    async (item) => {
      if (expired()) return null;
      const result = await httpProbe({
        ip: item.ip,
        port: opts.port,
        hostname: urlCfg.hostname,
        path: probePath,
        timeoutMs: opts.timeoutMs,
      });
      completed += 1;
      progress({ stage: 'http', done: completed, total: httpCandidates.length, label: 'HTTP 延迟复筛' });
      if (result.ttfb !== null && result.ttfb <= Math.max(opts.latencyLimitMs * 2, 1000)) {
        probed.push({ ...item, ttfb: Number(result.ttfb.toFixed(2)) });
      }
      return null;
    },
    signal,
  );

  if (signal?.aborted) throw new Error('任务已手动停止');
  probed.sort((a, b) => a.ttfb - b.ttfb);
  log(`✅ 阶段 2 完成：${probed.length}/${httpCandidates.length} 个 IP 返回正常 HTTP 响应`);
  if (!probed.length) throw new Error('没有 IP 通过 HTTP 复筛，请检查测速地址或网络');

  /* -------- 阶段 3：下载测速 -------- */
  const downloadCandidates = probed.slice(0, Math.max(Number(opts.downloadCount), 1));
  const downloadPath = urlCfg.buildPath(opts.downloadBytes);
  const sizeMB = (opts.downloadBytes / 1024 / 1024).toFixed(1);
  log(`⬇️ 阶段 3/3：下载测速（${downloadCandidates.length} 个 IP，每个 ${sizeMB}MB）`);
  progress({ stage: 'download', done: 0, total: downloadCandidates.length, label: '下载测速' });
  completed = 0;
  const ranked = [];
  await runPool(
    downloadCandidates,
    Math.min(opts.downloadCount, 4),
    async (item) => {
      if (expired()) return null;
      const result = await downloadProbe({
        ip: item.ip,
        port: opts.port,
        hostname: urlCfg.hostname,
        path: downloadPath,
        timeoutMs: opts.downloadTimeoutMs,
      });
      completed += 1;
      progress({ stage: 'download', done: completed, total: downloadCandidates.length, label: '下载测速' });
      if (result.error) {
        log(`⚠️ ${item.ip} 下载测速失败：${result.error}`, 'warn');
        return null;
      }
      const speed = Number(result.speed.toFixed(2));
      log(`📶 ${item.ip} 延迟 ${item.latency}ms / HTTP ${item.ttfb}ms / 下载 ${speed} MB/s`);
      if (speed >= opts.speedLimitMBps) {
        ranked.push({ ...item, speed, bytes: result.bytes });
      }
      return null;
    },
    signal,
  );

  if (signal?.aborted) throw new Error('任务已手动停止');
  if (expired()) log('⏱️ 已达到测速时长预算，使用当前最优结果收尾', 'warn');
  ranked.sort((a, b) => b.speed - a.speed || a.latency - b.latency);
  if (!ranked.length) {
    log('⚠️ 没有 IP 达到下载速度下限，退化为按 HTTP 延迟排序', 'warn');
    ranked.push(
      ...probed.slice(0, Math.max(Number(opts.downloadCount), 1)).map((item) => ({
        ...item,
        speed: 0,
        bytes: 0,
      })),
    );
  }

  const results = ranked.map((item, index) => ({
    rank: index + 1,
    ip: item.ip,
    latency: item.latency,
    ttfb: item.ttfb,
    speed: item.speed,
    bytes: item.bytes ?? 0,
    at: new Date().toISOString(),
  }));

  log(`🏁 优选完成，最佳 IP：${results[0].ip}（延迟 ${results[0].latency}ms / 下载 ${results[0].speed} MB/s）`);
  await wait(0);
  return { results, tested: ips.length, alive: alive.length };
}