import fs from 'node:fs';

import { buildProbes, checkDomains } from './cfcheck.js';
import { authEnabled, clearSessionCookie, createSessionCookie, isAuthenticated, verifyPassword } from './auth.js';
import { syncEnabledTrackers, testClient } from './clients.js';
import { dockerAvailable, listContainers } from './docker.js';
import {
  APPLY_SCRIPT_FILE,
  HOSTS_FILE,
  OUTPUT_HOSTS_FILE,
  OUTPUT_LIST_FILE,
  applyToHostsFile,
  buildFragment,
  dedupeDomains,
  ensureApplyScript,
  findConflicts,
  renderHostsPreview,
  writeOutputs,
} from './hosts.js';
import { jobs } from './job.js';
import crypto from 'node:crypto';

import { currentSelection, runPipeline } from './pipeline.js';
import { reloadAfterApply } from './reload.js';
import { markScheduleChanged, nextRuns } from './scheduler.js';
import { runSpeedTest } from './speedtest.js';
import {
  addDomains,
  applyCheckResults,
  getSettings,
  getState,
  getStats,
  mergeTrackers,
  normalizeDomains,
  removeDomains,
  saveState,
  setBestIp,
  setClientStatus,
  setDomainsEnabled,
  setDomainsManual,
  updateSettings,
} from './store.js';
import { parseProxy } from './transport.js';

const VERSION = '1.1.0';

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function sendText(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 512) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

function overview() {
  const settings = getSettings();
  const state = getState();
  const selection = currentSelection();
  return {
    version: VERSION,
    auth: { enabled: authEnabled() },
    settings,
    bestIp: state.bestIp,
    best: state.best,
    lastRun: state.lastRun,
    lastApply: state.lastApply,
    lastTest: state.lastTest ?? null,
    lastFullAt: state.lastFullAt ?? null,
    trackerSync: state.trackerSync ?? null,
    lastReload: state.lastReload ?? null,
    clients: state.clients ?? {},
    proxy: settings.proxy?.url ? { url: settings.proxy.url } : null,
    stats: getStats(),
    selection: {
      included: selection.included.length,
      skipped: selection.skipped.length,
    },
    schedule: {
      ...settings.schedule,
      nextRunAt: nextRuns(),
    },
    job: jobs.snapshot(),
    paths: {
      dataDir: process.env.DATA_DIR || '',
      outputHosts: OUTPUT_HOSTS_FILE,
      outputList: OUTPUT_LIST_FILE,
      applyScript: APPLY_SCRIPT_FILE,
      hostsFile: HOSTS_FILE,
    },
  };
}

function checkOptions() {
  const settings = getSettings();
  let proxy = null;
  if (settings.proxy?.url) {
    try {
      proxy = parseProxy(settings.proxy.url);
    } catch (error) {
      const wrapped = new Error(`代理配置无效：${error.message}`);
      wrapped.status = 400;
      throw wrapped;
    }
  }
  return { ...settings.cfCheck, proxy, checkFallback: true };
}

function requireBestIp() {
  const { bestIp } = getState();
  if (!bestIp) {
    const error = new Error('当前还没有优选 IP，请先执行一次测速');
    error.status = 400;
    throw error;
  }
  return bestIp;
}

function currentFragment() {
  const ip = requireBestIp();
  const { included, skipped } = currentSelection();
  const domains = included.map((entry) => entry.domain);
  return {
    ip,
    domains,
    skipped: skipped.length,
    fragment: buildFragment(ip, domains),
    conflicts: findConflicts(domains),
  };
}

function startJob(type, label, runner, meta = {}) {
  try {
    return jobs.start(type, label, runner, meta);
  } catch (error) {
    error.status = error.status ?? 409;
    throw error;
  }
}

/**
 * 首次采集成功后自动打开增量定时：之后无需再手动开启，
 * 后续新增的 tracker 域名会由增量任务持续跟进。
 */
function enableIncrementalSchedule() {
  const { schedule } = getSettings();
  if (schedule.incrementalEnabled) return null;
  updateSettings({ schedule: { incrementalEnabled: true } });
  markScheduleChanged();
  const next = nextRuns();
  return { enabled: true, nextRunAt: next.incremental ?? null };
}

export async function handleApi(req, res, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/api';
  const method = req.method ?? 'GET';
  const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? await readBody(req) : {};

  /* ---------------- 鉴权 ---------------- */
  if (path === '/api/auth/status' && method === 'GET') {
    return sendJson(res, 200, { enabled: authEnabled(), authenticated: isAuthenticated(req) });
  }

  if (path === '/api/auth/login' && method === 'POST') {
    if (!authEnabled()) return sendJson(res, 200, { ok: true, enabled: false });
    if (!verifyPassword(body.password)) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      const error = new Error('密码错误');
      error.status = 401;
      throw error;
    }
    return sendJson(res, 200, { ok: true, enabled: true }, { 'Set-Cookie': createSessionCookie(req) });
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie(req) });
  }

  /* ---------------- 概览 / 任务 ---------------- */
  if (path === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, version: VERSION, busy: jobs.isBusy() });
  }

  if (path === '/api/overview' && method === 'GET') {
    return sendJson(res, 200, overview());
  }

  if (path === '/api/job' && method === 'GET') {
    return sendJson(res, 200, { job: jobs.snapshot(), busy: jobs.isBusy() });
  }

  if (path === '/api/job/stop' && method === 'POST') {
    const stopped = jobs.stop();
    return sendJson(res, 200, { stopped });
  }

  if (path === '/api/job/stream' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('snapshot', jobs.snapshot());
    const unsubscribe = jobs.subscribe((event) => send(event.kind, event));
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
    return undefined;
  }

  /* ---------------- 核心流程 ---------------- */
  if (path === '/api/run' && method === 'POST') {
    if (body.flags) updateSettings({ run: body.flags });
    const mode = body.mode ?? (body.full ? 'full' : 'incremental');
    const task = body.task ?? (mode === 'full' ? 'full' : body.flags?.speedTest && !body.flags?.checkCf ? 'speed' : 'incremental');
    const label = task === 'full' ? '全量采集' : task === 'speed' ? '重新测速' : '增量扫描';
    const job = startJob(
      'pipeline',
      label,
      async (ctx) => {
        const result = await runPipeline({ flags: body.flags, test: body.test, mode }, ctx);
        // 全量/增量跑通后自动转入定时监测，后续新增域名持续跟进（单纯测速不触发）
        const autoMonitor = (task === 'full' || task === 'incremental') && result.domainCount > 0;
        const schedule = autoMonitor ? enableIncrementalSchedule() : null;
        if (schedule) ctx.log('⏱️ 已自动开启增量定时监测，后续新增域名会自动跟进');
        return { ...result, schedule };
      },
      { task },
    );
    return sendJson(res, 202, { job });
  }

  if (path === '/api/test' && method === 'POST') {
    const settings = getSettings();
    const options = { ...settings.test, ...(body.test ?? {}) };
    const job = startJob(
      'speedtest',
      '纯测速',
      async (ctx) => {
        const outcome = await runSpeedTest(options, ctx);
        const best = outcome.results[0];
        setBestIp(best);
        const state = getState();
        state.lastResults = outcome.results;
        state.lastTest = { at: new Date().toISOString(), tested: outcome.tested, alive: outcome.alive, options };
        saveState();
        return { best, results: outcome.results, tested: outcome.tested, alive: outcome.alive };
      },
      { task: 'speed' },
    );
    return sendJson(res, 202, { job });
  }

  if (path === '/api/domains/check' && method === 'POST') {
    const state = getState();
    let targets = normalizeDomains(body.domains ?? []);
    if (!targets.length) {
      targets = state.domains.filter((entry) => entry.enabled).map((entry) => entry.domain);
    }
    if (!targets.length) {
      const error = new Error('没有可检测的域名');
      error.status = 400;
      throw error;
    }
    const entryMap = new Map(state.domains.map((entry) => [entry.domain, entry]));
    const probes = buildProbes(targets.map((domain) => entryMap.get(domain) ?? { domain }));
    const options = { ...checkOptions(), probes };
    const job = startJob(
      'check',
      `检测托管状态（${targets.length} 个域名）`,
      async (ctx) => {
        const results = await checkDomains(targets, options, ctx);
        applyCheckResults(results);
        const cf = results.filter((item) => item.isCf === true).length;
        ctx.log(`📊 托管检测结束：CF ${cf} / 其它 ${results.length - cf}`, cf ? 'info' : 'warn');
        return { checked: results.length, cf };
      },
      { task: 'check' },
    );
    return sendJson(res, 202, { job });
  }

  /* ---------------- 下载器与 tracker ---------------- */
  if (path === '/api/trackers/sync' && method === 'POST') {
    const settings = getSettings();
    const job = startJob(
      'trackers',
      '立即采集',
      async (ctx) => {
        const outcome = await syncEnabledTrackers(settings, ctx);
        for (const [key, value] of Object.entries(outcome.stats)) setClientStatus(key, value);
        const merged = mergeTrackers(outcome.trackers);
        if (merged.total) {
          ctx.log(`🔗 采集完成：${merged.total} 个 tracker 域名（新增 ${merged.added}，清理 ${merged.removed}）`);
        } else {
          ctx.log('⚠️ 没有解析到任何 tracker 域名：确认下载器里已有种子，且种子 tracker 已生效', 'warn');
        }
        const schedule = merged.total ? enableIncrementalSchedule() : null;
        if (schedule) ctx.log('⏱️ 已自动开启增量扫描定时，后续新域名会自动跟进');
        return { ...merged, stats: outcome.stats, schedule };
      },
      { task: 'collect' },
    );
    return sendJson(res, 202, { job });
  }

  if (path === '/api/docker/containers' && method === 'GET') {
    if (!(await dockerAvailable())) {
      const error = new Error('未连接到 Docker（需要挂载 /var/run/docker.sock）');
      error.status = 503;
      throw error;
    }
    return sendJson(res, 200, { containers: await listContainers() });
  }

  if (path === '/api/clients/test' && method === 'POST') {
    const type = String(body.type ?? '');
    if (!['qbittorrent', 'transmission'].includes(type)) {
      const error = new Error('type 必须是 qbittorrent 或 transmission');
      error.status = 400;
      throw error;
    }
    const config = { ...(getSettings().clients?.[type] ?? {}), ...(body.config ?? {}) };
    if (!config?.url) {
      const error = new Error('请先填写服务地址');
      error.status = 400;
      throw error;
    }
    const result = await testClient(type, config);
    setClientStatus(type, { torrents: result.torrents, hosts: 0, error: null });
    return sendJson(res, 200, result);
  }

  /* ---------------- 域名管理 ---------------- */
  if (path === '/api/domains' && method === 'GET') {
    const state = getState();
    return sendJson(res, 200, { domains: state.domains, stats: getStats() });
  }

  if (path === '/api/domains' && method === 'POST') {
    const added = addDomains(body.domains ?? '');
    if (!added.length) {
      const error = new Error('没有新增有效域名（可能格式错误或已存在）');
      error.status = 400;
      throw error;
    }
    return sendJson(res, 200, { added, stats: getStats() });
  }

  if (path === '/api/domains' && method === 'DELETE') {
    const removed = removeDomains(body.domains ?? []);
    return sendJson(res, 200, { removed });
  }

  if (path === '/api/domains' && method === 'PATCH') {
    const hasEnabled = typeof body.enabled === 'boolean';
    const hasManual = body.manual !== undefined;
    if (!hasEnabled && !hasManual) {
      const error = new Error('缺少 enabled 或 manual 参数');
      error.status = 400;
      throw error;
    }
    const updated = {};
    if (hasEnabled) updated.enabled = setDomainsEnabled(body.domains ?? [], body.enabled);
    if (hasManual) updated.manual = setDomainsManual(body.domains ?? [], body.manual);
    return sendJson(res, 200, { updated });
  }

  /* ---------------- 结果 ---------------- */
  if (path === '/api/results' && method === 'GET') {
    const state = getState();
    return sendJson(res, 200, {
      results: state.lastResults ?? [],
      history: state.history ?? [],
      lastTest: state.lastTest ?? null,
      best: state.best,
    });
  }

  /* ---------------- hosts ---------------- */
  if (path === '/api/hosts/preview' && method === 'GET') {
    const current = currentFragment();
    return sendJson(res, 200, {
      ...current,
      preview: renderHostsPreview(current.fragment),
      outputFile: OUTPUT_HOSTS_FILE,
      hostsFile: HOSTS_FILE,
    });
  }

  if (path === '/api/hosts/fragment' && method === 'GET') {
    const current = currentFragment();
    return sendText(res, 200, current.fragment);
  }

  if (path === '/api/hosts/apply' && method === 'POST') {
    const mode = body.mode ?? 'file';
    const current = currentFragment();
    const fingerprint = crypto
      .createHash('sha1')
      .update(`${current.ip}|${dedupeDomains(current.domains).join(',')}`)
      .digest('hex')
      .slice(0, 16);
    const previousFingerprint = getState().lastApply?.fingerprint ?? null;
    const result = {
      ip: current.ip,
      domainCount: current.domains.length,
      targets: [],
      skipped: current.skipped,
      conflicts: current.conflicts.length,
      fingerprint,
    };
    if (mode === 'file' || mode === 'both') {
      const outputs = writeOutputs(current.ip, current.domains);
      result.targets.push(outputs.hostsFile);
    }
    if (mode === 'local' || mode === 'both') {
      try {
        applyToHostsFile(current.fragment);
        result.targets.push(HOSTS_FILE);
      } catch (error) {
        const err = new Error(`写入 ${HOSTS_FILE} 失败：${error.message}（容器内需要可写的 hosts 文件）`);
        err.status = 500;
        throw err;
      }
    }
    const state = getState();
    state.lastApply = { at: new Date().toISOString(), ...result };
    saveState();
    if (mode === 'local' || mode === 'both') {
      result.reload = await reloadAfterApply({
        settings: getSettings(),
        ctx: { log: (message) => console.log(message) },
        changed: previousFingerprint !== fingerprint,
      });
    }
    return sendJson(res, 200, result);
  }

  if (path === '/api/reload' && method === 'POST') {
    const actions = await reloadAfterApply({
      settings: getSettings(),
      ctx: { log: (message) => console.log(message) },
      changed: body.changed !== false,
    });
    return sendJson(res, 200, { actions });
  }

  if (path === '/api/apply-script' && method === 'GET') {
    ensureApplyScript();
    return sendText(res, 200, fs.readFileSync(APPLY_SCRIPT_FILE, 'utf8'), {
      'Content-Disposition': 'inline; filename="apply-hosts.sh"',
    });
  }

  /* ---------------- 设置 ---------------- */
  if (path === '/api/settings' && method === 'GET') {
    return sendJson(res, 200, { settings: getSettings(), schedule: nextRuns() });
  }

  if (path === '/api/settings' && method === 'PUT') {
    const before = getSettings();
    const settings = updateSettings(body.settings ?? {});
    if (JSON.stringify(before.schedule) !== JSON.stringify(settings.schedule)) {
      markScheduleChanged();
    }
    return sendJson(res, 200, { settings, schedule: nextRuns() });
  }

  const error = new Error(`未找到接口：${method} ${path}`);
  error.status = 404;
  throw error;
}

export function sendApiError(res, error) {
  const status = error?.status ?? 500;
  sendJson(res, status, { error: error?.message ?? '服务器内部错误' });
}