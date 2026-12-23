import fs from 'node:fs';
import path from 'node:path';

export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
export const OUT_DIR = path.join(DATA_DIR, 'output');
export const LOG_DIR = path.join(DATA_DIR, 'logs');

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const DEFAULT_SETTINGS = {
  test: {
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
  },
  proxy: {
    url: '',
  },
  clients: {
    qbittorrent: { enabled: false, url: 'http://127.0.0.1:8080', username: '', password: '' },
    transmission: { enabled: false, url: 'http://127.0.0.1:9091', username: '', password: '' },
  },
  cfCheck: {
    timeoutMs: 8000,
    retries: 2,
    concurrency: 8,
    useCustomDns: true,
    dnsServers: ['223.5.5.5', '119.29.29.29'],
  },
  reload: {
    enabled: true,
    mode: 'auto',
    containers: { qbittorrent: '', transmission: '', moviepilot: '', iyuu: '' },
  },
  apply: {
    writeFile: true,
    local: true,
  },
  run: {
    syncTrackers: true,
    speedTest: true,
    checkCf: true,
    apply: true,
  },
  schedule: {
    // 定时任务统一用「频率 + 时刻」，weekday 用于每周（1=周一），day 用于每月（1-28）
    incremental: { enabled: false, freq: 'daily', hour: 4, minute: 0, weekday: 1, day: 1 },
    check: { enabled: false, freq: 'monthly', hour: 4, minute: 0, weekday: 1, day: 1 },
    speed: { enabled: false, freq: 'monthly', hour: 4, minute: 0, weekday: 1, day: 1 },
  },
};

const DEFAULT_STATE = {
  version: 3,
  trackerSync: { at: null, hosts: 0, added: 0, removed: 0 },
  clients: {
    qbittorrent: { at: null, torrents: 0, hosts: 0, error: null },
    transmission: { at: null, torrents: 0, hosts: 0, error: null },
  },
  domains: [],
  bestIp: null,
  best: null,
  lastRun: null,
  lastApply: null,
  lastFullAt: null,
  lastReload: null,
  scheduleRuns: {},
  history: [],
};

const isPlainObject = (value) =>
  Object.prototype.toString.call(value) === '[object Object]';

function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return patch;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) ? deepMerge(out[key], value) : value;
  }
  return out;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return structuredClone(fallback);
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

export function ensureDataDirs() {
  for (const dir of [DATA_DIR, OUT_DIR, LOG_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

let settings = null;
let state = null;

export function loadStore() {
  ensureDataDirs();
  settings = deepMerge(DEFAULT_SETTINGS, readJson(SETTINGS_FILE, {}));
  migrateSchedule(settings);
  state = deepMerge(DEFAULT_STATE, readJson(STATE_FILE, {}));
  return { settings, state };
}

/**
 * 旧版 schedule 是「是否开启 + 分钟/天间隔」，现在改成「频率 + 时刻」，
 * 这里顺手迁移并把残留字段丢掉。
 */
function migrateSchedule(target) {
  const defaults = DEFAULT_SETTINGS.schedule;
  const raw = target.schedule ?? {};
  const legacy = ['incrementalEnabled', 'incrementalMinutes', 'checkEnabled', 'checkMinutes', 'fullEnabled', 'fullDays']
    .some((key) => key in raw);
  target.schedule = {
    incremental: { ...defaults.incremental, ...(raw.incremental ?? {}) },
    check: { ...defaults.check, ...(raw.check ?? {}) },
    speed: { ...defaults.speed, ...(raw.speed ?? {}) },
  };
  if (legacy) {
    target.schedule.incremental.enabled = Boolean(raw.incrementalEnabled);
    target.schedule.check.enabled = Boolean(raw.checkEnabled);
  }
}

export function getSettings() {
  if (!settings) loadStore();
  return settings;
}

export function updateSettings(patch) {
  settings = deepMerge(getSettings(), patch);
  writeJsonAtomic(SETTINGS_FILE, settings);
  return settings;
}

export function getState() {
  if (!state) loadStore();
  return state;
}

export function saveState() {
  writeJsonAtomic(STATE_FILE, getState());
}

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export function normalizeDomains(input) {
  const raw = Array.isArray(input) ? input : String(input ?? '').split(/[\s,;，；]+/);
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    const domain = String(item ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!domain || !DOMAIN_RE.test(domain) || seen.has(domain)) continue;
    seen.add(domain);
    result.push(domain);
  }
  return result;
}

function newDomainEntry(domain, extra = {}) {
  return {
    domain,
    kind: 'site',
    group: '自定义',
    source: 'manual',
    enabled: true,
    manual: null,
    client: null,
    trackerUrl: null,
    trackerUrls: [],
    lastSeenAt: null,
    check: { isCf: null, server: '', checkedAt: null, error: null, via: null },
    ...extra,
  };
}

export function addDomains(input, extra = {}) {
  const list = normalizeDomains(input);
  const st = getState();
  const existing = new Set(st.domains.map((d) => d.domain));
  const added = [];
  for (const domain of list) {
    if (existing.has(domain)) continue;
    st.domains.push(newDomainEntry(domain, extra));
    existing.add(domain);
    added.push(domain);
  }
  saveState();
  return added;
}

export function removeDomains(input) {
  const list = new Set(normalizeDomains(input));
  const st = getState();
  const before = st.domains.length;
  st.domains = st.domains.filter((entry) => !list.has(entry.domain));
  saveState();
  return before - st.domains.length;
}

export function setDomainsEnabled(input, enabled) {
  const list = new Set(normalizeDomains(input));
  const st = getState();
  let count = 0;
  for (const entry of st.domains) {
    if (list.has(entry.domain)) {
      entry.enabled = Boolean(enabled);
      count += 1;
    }
  }
  saveState();
  return count;
}

/**
 * 生效的托管状态：手动指定优先于自动检测结果。
 * true = 托管在 CF，false = 非 CF，null = 未检测/未知。
 */
export function effectiveCf(entry) {
  if (entry?.manual === 'cf') return true;
  if (entry?.manual === 'non-cf') return false;
  if (entry?.manual === 'unknown') return null;
  return entry?.check?.isCf ?? null;
}

const MANUAL_VALUES = new Set(['cf', 'non-cf', 'unknown']);

export function setDomainsManual(input, manual) {
  const list = new Set(normalizeDomains(input));
  const value = MANUAL_VALUES.has(manual) ? manual : null;
  const st = getState();
  let count = 0;
  for (const entry of st.domains) {
    if (!list.has(entry.domain)) continue;
    entry.manual = value;
    count += 1;
  }
  saveState();
  return count;
}

export function applyCheckResults(results) {
  const st = getState();
  const map = new Map(st.domains.map((d) => [d.domain, d]));
  const now = new Date().toISOString();
  for (const item of results) {
    const entry = map.get(item.domain);
    if (!entry) continue;
    entry.check = {
      isCf: item.isCf ?? null,
      server: item.server ?? '',
      checkedAt: now,
      error: item.error ?? null,
      via: item.via ?? null,
    };
  }
  saveState();
}

export function setBestIp(result) {
  const st = getState();
  st.best = result;
  st.bestIp = result?.ip ?? null;
  st.lastRun = {
    at: new Date().toISOString(),
    ip: st.bestIp,
    latency: result?.latency ?? null,
    speed: result?.speed ?? null,
  };
  saveState();
}

export function setLastApply(info) {
  const st = getState();
  st.lastApply = { at: new Date().toISOString(), ...info };
  saveState();
}

export function pushHistory(entry) {
  const st = getState();
  st.history = [entry, ...(st.history ?? [])].slice(0, 60);
  saveState();
}

export function getStats() {
  const st = getState();
  const enabled = st.domains.filter((d) => d.enabled);
  const bySource = { sub: 0, manual: 0, tracker: 0 };
  for (const entry of st.domains) {
    bySource[entry.source] = (bySource[entry.source] ?? 0) + 1;
  }
  return {
    domains: st.domains.length,
    enabled: enabled.length,
    trackerHosts: bySource.tracker ?? 0,
    enabledTrackers: enabled.filter((d) => d.source === 'tracker').length,
    bySource,
    checked: st.domains.filter((d) => d.check?.checkedAt).length,
  };
}

/**
 * tracker 地址优先级：https > http > udp，
 * 保证后续托管检测能拿一条带 passkey 的完整地址去探测。
 */
function trackerUrlScore(url) {
  const text = String(url ?? '');
  if (/^https:/i.test(text)) return 3;
  if (/^http:/i.test(text)) return 2;
  if (/^udp:/i.test(text)) return 1;
  return 0;
}

function betterTrackerUrl(current, next) {
  if (!next) return current ?? null;
  if (!current) return next;
  return trackerUrlScore(next) >= trackerUrlScore(current) ? next : current;
}

// 每个域名保留一小组 tracker 地址，检测时随机取一条完整地址复测
function dedupeTrackerUrls(list, limit = 20) {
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

/**
 * 合并 qBittorrent / Transmission 解析出的 tracker 域名：
 * 已存在则刷新 lastSeenAt，本轮不再出现的 tracker 来源记录会被移除，
 * 手动与 tracker 来源的域名不受影响。
 */
export function mergeTrackers(list) {
  const st = getState();
  const now = new Date().toISOString();
  const map = new Map(st.domains.map((entry) => [entry.domain, entry]));
  const seen = new Set();
  let added = 0;

  for (const item of list) {
    if (!item?.host) continue;
    seen.add(item.host);
    const existing = map.get(item.host);
    if (existing) {
      existing.lastSeenAt = now;
      existing.trackerUrl = betterTrackerUrl(existing.trackerUrl, item.url);
      existing.trackerUrls = dedupeTrackerUrls([
        ...(existing.trackerUrls ?? []),
        ...(item.urls ?? []),
        item.url,
      ]);
      existing.client = existing.client && !existing.client.includes(item.client ?? '') && item.client
        ? `${existing.client},${item.client}`
        : existing.client ?? item.client ?? null;
      continue;
    }
    const urls = dedupeTrackerUrls([...(item.urls ?? []), item.url]);
    const entry = newDomainEntry(item.host, {
      kind: 'tracker',
      group: 'Tracker（自动采集）',
      source: 'tracker',
      client: item.client ?? null,
      trackerUrl: item.url ?? null,
      trackerUrls: urls,
      lastSeenAt: now,
    });
    st.domains.push(entry);
    map.set(item.host, entry);
    added += 1;
  }

  const before = st.domains.length;
  st.domains = st.domains.filter((entry) => entry.source !== 'tracker' || seen.has(entry.domain));
  const removed = before - st.domains.length;
  st.trackerSync = { at: now, hosts: seen.size, added, removed };
  saveState();
  return { added, removed, total: seen.size };
}

export function setClientStatus(key, status) {
  const st = getState();
  st.clients = { ...(st.clients ?? {}), [key]: { at: new Date().toISOString(), ...status } };
  saveState();
}