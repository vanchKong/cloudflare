import { isCloudflareIp } from './speedtest.js';
import { httpsRequest, resolveHost } from './transport.js';

const CF_RE = /cloudflare/i;

function isCloudflare(server) {
  return CF_RE.test(server);
}

async function probe(domain, { timeoutMs, proxy, address, port = 443, path = '/' }) {
  let server = '';
  let error = null;

  try {
    const head = await httpsRequest({
      host: domain,
      port,
      path,
      method: 'HEAD',
      proxy,
      address,
      timeoutMs,
      onlyHeaders: true,
    });
    server = String(head.headers.server ?? '');
  } catch (headError) {
    error = headError.message;
  }

  if (!server) {
    try {
      const get = await httpsRequest({
        host: domain,
        port,
        path,
        method: 'GET',
        proxy,
        address,
        timeoutMs,
        onlyHeaders: true,
      });
      server = String(get.headers.server ?? '');
      error = server ? null : '响应头中没有 server 字段';
    } catch (getError) {
      error = getError.message;
    }
  }

  if (!server) return { domain, isCf: null, server: '', error };
  return { domain, isCf: isCloudflare(server), server, error: null };
}

async function attempt(domain, options) {
  let last = { domain, isCf: null, server: '', error: '未知错误' };
  for (let index = 0; index < (options.retries ?? 2); index += 1) {
    last = await probe(domain, options);
    if (last.isCf !== null) return last;
  }
  return last;
}

async function resolveAddress(domain, options) {
  const servers = options.useCustomDns === false ? [] : options.dnsServers ?? [];
  try {
    return await resolveHost(domain, { servers, timeoutMs: options.timeoutMs ?? 8000 });
  } catch (error) {
    return { error: error.message };
  }
}

/**
 * 复测目标：tracker 域名通常只认带 passkey 的 announce 路径，
 * 常规请求 / 被拒绝时，用它额外探测一次。
 */
function probeTarget(domain, options) {
  const probe = options.probes?.[domain];
  const port = Number(probe?.port) || 443;
  const path = typeof probe?.path === 'string' && probe.path.startsWith('/') ? probe.path : '/';
  return { port, path };
}

/**
 * 从该域名的候选池里随机取一条带路径/参数的 http(s) 完整地址。
 */
function pickTrackerUrl(entry) {
  const urls = [
    ...new Set(
      [entry?.trackerUrl, ...(entry?.trackerUrls ?? [])].filter((item) => /^https?:\/\//i.test(String(item ?? ''))),
    ),
  ];
  if (!urls.length) return null;
  const full = urls.filter((url) => {
    try {
      const parsed = new URL(url);
      return parsed.pathname.length > 1 || parsed.search.length > 1;
    } catch {
      return false;
    }
  });
  const pool = full.length ? full : urls;
  return pool[Math.floor(Math.random() * pool.length)];
}

/**
 * 为每个域名准备一条复测地址（仅 http/https 的 tracker 地址）。
 */
export function buildProbes(entries) {
  const probes = {};
  for (const entry of entries ?? []) {
    if (!entry?.domain) continue;
    const picked = pickTrackerUrl(entry);
    if (!picked) continue;
    try {
      const parsed = new URL(picked);
      const https = parsed.protocol === 'https:';
      probes[entry.domain] = {
        // http 的 tracker 也要用 TLS 探测，端口回落到 443
        port: https ? Number(parsed.port) || 443 : 443,
        path: `${parsed.pathname || '/'}${parsed.search}`,
        url: picked,
      };
    } catch {
      // 地址异常时跳过
    }
  }
  return probes;
}

/**
 * 托管检测：
 * 1) 用公共 DNS 解析真实 IP（绕过本地 /etc/hosts）；落在 Cloudflare 官方网段即判定托管在 CF ——
 *    这类域名（如只跑 UDP 的 tracker）不一定开放 443，靠 server 头反而检测不到；
 * 2) 不在 CF 网段时，直连该 IP + 原域名 SNI 读取 server 头确认；
 * 3) 直连失败时（可选）改走代理——由代理解析域名，同样不受本地 hosts 影响。
 */
async function standardCheck(domain, options = {}) {
  const timeoutMs = options.timeoutMs ?? 8000;
  const retries = Math.max(1, options.retries ?? 2);
  const proxy = options.proxy ?? null;
  const allowProxyFallback = Boolean(proxy) && options.checkFallback !== false;
  const port = Number(options.port) || 443;
  const path = typeof options.path === 'string' && options.path.startsWith('/') ? options.path : '/';
  const resolved = await resolveAddress(domain, options);

  if (!resolved.error && isCloudflareIp(resolved.address)) {
    return {
      domain,
      isCf: true,
      server: 'Cloudflare（DNS 网段）',
      via: 'dns',
      address: resolved.address,
      error: null,
    };
  }

  if (resolved.error) {
    if (allowProxyFallback) {
      const proxied = await attempt(domain, { domain, timeoutMs, retries, proxy, port, path });
      if (proxied.isCf !== null) {
        return { ...proxied, via: 'proxy', directError: `DNS 解析失败：${resolved.error}` };
      }
    }
    return {
      domain,
      isCf: null,
      server: '',
      error: `公共 DNS 解析失败：${resolved.error}`,
      via: 'direct',
    };
  }

  const direct = await attempt(domain, { timeoutMs, retries, proxy: null, address: resolved.address, port, path });
  if (direct.isCf !== null || !allowProxyFallback) {
    return { ...direct, via: 'direct', address: resolved.address ?? null };
  }

  const proxied = await attempt(domain, { timeoutMs, retries, proxy, port, path });
  if (proxied.isCf !== null) {
    return { ...proxied, via: 'proxy', directError: direct.error ?? null };
  }
  return { ...direct, via: 'direct', address: resolved.address ?? null, proxyError: proxied.error ?? null };
}

/**
 * 先按常规方式（请求 /）检测；仍然拿不到结论时，
 * 再用该域名一条带 passkey 的完整 tracker 地址额外复测一次。
 */
export async function checkDomain(domain, options = {}) {
  const primary = await standardCheck(domain, options);
  if (primary.isCf !== null) return primary;

  const target = probeTarget(domain, options);
  if (target.port === 443 && target.path === '/') return primary;

  const extra = await standardCheck(domain, { ...options, ...target });
  if (extra.isCf === null) {
    return { ...primary, passkeyError: extra.error ?? null };
  }
  return { ...extra, trackerProbe: true };
}

export async function checkDomains(domains, options, ctx) {
  const { log, progress, signal } = ctx;
  const concurrency = Math.max(1, options.concurrency ?? 8);
  const results = new Array(domains.length);
  let cursor = 0;
  let done = 0;

  const runners = Array.from({ length: Math.min(concurrency, domains.length) }, async () => {
    while (cursor < domains.length) {
      if (signal?.aborted) return;
      const index = cursor;
      cursor += 1;
      const domain = domains[index];
      const result = await checkDomain(domain, options);
      results[index] = result;
      done += 1;
      progress({ stage: 'check', done, total: domains.length, label: 'CF 托管检测' });
      const via = [
        result.via === 'proxy' ? '（代理）' : '',
        result.via === 'dns' ? '（DNS 网段）' : '',
        result.trackerProbe ? '（passkey 复测）' : '',
      ].join('');
      const ip = result.address ? ` @${result.address}` : '';
      if (result.isCf === true) log(`✅ ${domain}${via}${ip}：Cloudflare（${result.server}）`);
      else if (result.isCf === false) log(`ℹ️ ${domain}${via}${ip}：非 Cloudflare（${result.server || '无 server 头'}）`);
      else log(`⚠️ ${domain}：直连与代理均失败（${result.error}），本次不写入 hosts`, 'warn');
    }
  });

  await Promise.all(runners);
  const summary = {
    cf: results.filter((item) => item?.isCf === true).length,
    nonCf: results.filter((item) => item?.isCf === false).length,
    unknown: results.filter((item) => item && item.isCf !== true && item.isCf !== false).length,
    viaProxy: results.filter((item) => item?.via === 'proxy').length,
    retested: results.filter((item) => item?.trackerProbe).length,
  };
  log(
    `📊 托管检测完成：CF ${summary.cf} / 非 CF ${summary.nonCf} / 未知 ${summary.unknown}` +
      (summary.viaProxy ? `（其中 ${summary.viaProxy} 个通过代理检测）` : '') +
      (summary.retested ? `（其中 ${summary.retested} 个是 1、2 步无结论后才按 passkey 全链接复测）` : ''),
  );
  return results.filter(Boolean);
}