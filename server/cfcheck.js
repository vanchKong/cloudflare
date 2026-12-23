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
 * 托管检测流程（顺序固定）：
 * 1) 用公共 DNS 解析真实 IP（绕过本地 /etc/hosts），落在 Cloudflare 官方网段直接判定——
 *    只跑 UDP 的 tracker 域名不一定开放 443，靠 server 头反而检测不到；
 * 2) 常规请求 `/` 读 server 头（直连）；
 * 3) 仍无结论时，用该域名一条带 passkey 的完整 tracker 地址复测（直连）；
 * 4) 3 也失败时，再用同一条地址走代理复测（由代理解析域名，不受本地 DNS 影响）。
 */
export async function checkDomain(domain, options = {}) {
  const timeoutMs = options.timeoutMs ?? 8000;
  const retries = Math.max(1, options.retries ?? 2);
  const proxy = options.proxy ?? null;
  const allowProxy = Boolean(proxy) && options.checkFallback !== false;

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
  const address = resolved.error ? null : resolved.address;

  // 2) 常规路径直连
  const direct = await attempt(domain, { timeoutMs, retries, proxy: null, address, port: 443, path: '/' });
  if (direct.isCf !== null) return { ...direct, via: 'direct', address };

  // 3) 带 passkey 的 tracker 全链接复测（直连）
  const target = probeTarget(domain, options);
  const hasProbe = target.port !== 443 || target.path !== '/';
  const extra = hasProbe
    ? await attempt(domain, { timeoutMs, retries, proxy: null, address, port: target.port, path: target.path })
    : null;
  if (extra && extra.isCf !== null) {
    return { ...extra, via: 'direct', address, trackerProbe: true };
  }

  // 4) 3 失败后，用同一条路径走代理再测一次
  if (allowProxy) {
    const proxied = await attempt(domain, { timeoutMs, retries, proxy, port: target.port, path: target.path });
    if (proxied.isCf !== null) {
      return {
        ...proxied,
        via: 'proxy',
        address: null,
        trackerProbe: hasProbe,
        directError: (extra ?? direct).error ?? null,
      };
    }
  }

  const errors = [`直连：${direct.error ?? '未返回 server 头'}`];
  if (extra) errors.push(`passkey 复测：${extra.error ?? '未返回 server 头'}`);
  if (allowProxy) errors.push('代理复测也失败');
  return { domain, isCf: null, server: '', via: 'direct', address, error: errors.join('；') };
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