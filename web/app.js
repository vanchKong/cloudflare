const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const app = {
  overview: null,
  domains: [],
  results: [],
  history: [],
  job: null,
  logs: [],
  formsReady: false,
  view: 'overview',
};

/* ------------------------------ 工具函数 ------------------------------ */

const pad = (value) => String(value).padStart(2, '0');

function fmtTime(input) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) return '--';
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function fmtDateTime(input) {
  if (!input) return '--';
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return '--';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.auth) {
    location.replace('/login');
    throw new Error('登录已过期，正在跳转登录页');
  }
  if (!res.ok) throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
  return data;
}

let toastTimer = null;
function toast(message, type = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast is-visible ${type === 'error' ? 'is-error' : type === 'ok' ? 'is-ok' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.className = 'toast', 3200);
}

/* ------------------------------ 视图切换 ------------------------------ */

const VIEWS = ['overview', 'test', 'domains', 'hosts', 'settings'];

function viewFromHash() {
  const raw = location.hash.replace(/^#\/?/, '').trim();
  return VIEWS.includes(raw) ? raw : 'overview';
}

function switchView(view, { syncHash = true } = {}) {
  app.view = view;
  $$('.tab').forEach((tab) => tab.classList.toggle('is-active', tab.dataset.view === view));
  $$('.view').forEach((section) => section.classList.toggle('is-active', section.dataset.view === view));
  if (syncHash && location.hash !== `#/${view}`) history.replaceState(null, '', `#/${view}`);
  if (view === 'hosts') loadHosts();
  if (view === 'settings') loadContainers();
}

async function loadContainers() {
  const hint = $('#reload-status');
  let connected = false;
  try {
    const data = await api('/api/docker/containers');
    const options = (data.containers ?? [])
      .map((item) => `<option value="${escapeHtml(item.name)}">${escapeHtml(item.image)} · ${escapeHtml(item.state)}</option>`)
      .join('');
    $('#docker-containers').innerHTML = options;
    hint.textContent = `已连接 Docker，共 ${data.containers.length} 个容器，输入框可直接下拉选择`;
    hint.classList.remove('warn');
    connected = true;
  } catch (error) {
    hint.textContent = `未连接 Docker（${error.message}）：qB/TR 仍可用 API 重新汇报，MP/IYUU 需挂载 /var/run/docker.sock 才能重启`;
    hint.classList.add('warn');
  }
  const reload = app.overview?.lastReload;
  if (reload) {
    const summary = (reload.actions ?? [])
      .map((item) => `${item.target}:${item.action}${item.ok ? '' : '(失败)'}`)
      .join(' ');
    hint.textContent += ` · 上次 ${fmtDateTime(reload.at)} ${reload.changed ? '内容变化' : '无变化'}${summary ? `：${summary}` : ''}`;
  }
  return connected;
}

$('#tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (tab) switchView(tab.dataset.view);
});

window.addEventListener('hashchange', () => switchView(viewFromHash(), { syncHash: false }));

/* ------------------------------ 概览渲染 ------------------------------ */

function jobStatusText(job) {
  if (!job) return { text: '空闲', cls: '' };
  if (job.status === 'running') return { text: '运行中', cls: 'is-running' };
  if (job.status === 'done') return { text: '已完成', cls: 'is-ok' };
  if (job.status === 'error') return { text: '失败', cls: 'is-error' };
  if (job.status === 'stopped') return { text: '已停止', cls: '' };
  return { text: '空闲', cls: '' };
}

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const SCHEDULE_TASKS = ['incremental', 'check', 'speed'];

function fillSelectOptions(select, options) {
  if (!select || select.options.length) return;
  select.innerHTML = options.map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
}

function scheduleFields(kind) {
  const box = $(`.task[data-task="${kind}"] .task-controls`);
  if (!box) return null;
  return {
    box,
    freq: $('[data-field="freq"]', box),
    weekday: $('[data-field="weekday"]', box),
    day: $('[data-field="day"]', box),
    hour: $('[data-field="hour"]', box),
    minute: $('[data-field="minute"]', box),
    hint: $('[data-schedule-hint]', box),
  };
}

/** 初始化卡片上的级联选择器（每日/每周/每月 + 时刻），改动即保存 */
function initScheduleControls() {
  for (const kind of SCHEDULE_TASKS) {
    const fields = scheduleFields(kind);
    if (!fields) continue;
    fillSelectOptions(fields.hour, Array.from({ length: 24 }, (_, i) => [String(i), `${pad(i)} 时`]));
    fillSelectOptions(fields.minute, Array.from({ length: 12 }, (_, i) => [String(i * 5), `${pad(i * 5)} 分`]));
    fillSelectOptions(fields.weekday, WEEKDAY_LABELS.map((label, i) => [String(i + 1), label]));
    fillSelectOptions(fields.day, Array.from({ length: 28 }, (_, i) => [String(i + 1), `${i + 1} 号`]));
    const syncVisibility = () => {
      const freq = fields.freq.value;
      fields.weekday.hidden = freq !== 'weekly';
      fields.day.hidden = freq !== 'monthly';
    };
    fields.freq.addEventListener('change', syncVisibility);
    fields.box.addEventListener('change', () => {
      syncVisibility();
      saveSchedule(kind, {
        freq: fields.freq.value,
        weekday: Number(fields.weekday.value) || 1,
        day: Number(fields.day.value) || 1,
        hour: Number(fields.hour.value) || 0,
        minute: Number(fields.minute.value) || 0,
      });
    });
  }
}

/** 回填某个卡片上的定时配置，并显示下次 / 上次执行时间 */
function renderScheduleCard(kind) {
  const fields = scheduleFields(kind);
  if (!fields) return;
  const spec = app.overview?.settings?.schedule?.[kind] ?? {};
  const setValue = (select, value) => {
    if (!select || document.activeElement === select) return;
    if (value !== undefined && value !== null) select.value = String(value);
  };
  setValue(fields.freq, spec.freq ?? 'daily');
  setValue(fields.weekday, spec.weekday ?? 1);
  setValue(fields.day, spec.day ?? 1);
  setValue(fields.hour, spec.hour ?? 4);
  setValue(fields.minute, spec.minute ?? 0);
  const freq = fields.freq.value || 'daily';
  fields.weekday.hidden = freq !== 'weekly';
  fields.day.hidden = freq !== 'monthly';

  if (!fields.hint) return;
  if (!spec.enabled) {
    fields.hint.textContent = '未开启定时';
    return;
  }
  const nextAt = app.overview?.schedule?.nextRunAt?.[kind] ?? null;
  const lastAt = app.overview?.schedule?.lastRuns?.[kind] ?? null;
  const hour = pad(Number(spec.hour) || 0);
  const minute = pad(Number(spec.minute) || 0);
  const when = [
    freq === 'weekly'
      ? `每周${WEEKDAY_LABELS[(Number(spec.weekday) || 1) - 1]}`
      : freq === 'monthly'
        ? `每月 ${Number(spec.day) || 1} 号`
        : '每日',
    `${hour}:${minute}`,
  ].join(' ');
  fields.hint.textContent =
    `${when}${nextAt ? `，下次 ${fmtDateTime(nextAt)}` : ''}${lastAt ? `，上次 ${fmtDateTime(lastAt)}` : ''}`;
}

function renderOverview() {
  const overview = app.overview;
  if (!overview) return;
  const { best, stats, selection, lastApply } = overview;

  $('#pill-ip').textContent = overview.bestIp ?? '--';
  $('#stat-ip').textContent = overview.bestIp ?? '--';
  $('#stat-ip-foot').textContent = best
    ? `延迟 ${best.latency ?? '--'}ms · HTTP ${best.ttfb ?? '--'}ms · ${fmtDateTime(best.at)}`
    : '尚未测速';
  $('#stat-speed').textContent = best?.speed != null ? Number(best.speed).toFixed(2) : '--';
  $('#stat-domains').textContent = String(selection.included);
  $('#stat-domains-foot').textContent = `启用 ${stats.enabled} / 共 ${stats.domains} 条，跳过 ${selection.skipped} 条`;
  $('#stat-sites').textContent = String(stats.enabled);
  $('#stat-sites-foot').textContent = `共 ${stats.domains} 条（手动 ${stats.bySource?.manual ?? 0} / tracker ${stats.bySource?.tracker ?? 0}）`;
  $('#stat-trackers').textContent = String(stats.trackerHosts ?? 0);
  const trackerSync = overview.trackerSync;
  const clientStatus = overview.clients ?? {};
  const clientText = ['qbittorrent', 'transmission']
    .filter((key) => overview.settings.clients?.[key]?.enabled)
    .map((key) => `${key === 'qbittorrent' ? 'qB' : 'TR'} ${clientStatus[key]?.torrents ?? 0} 种子`)
    .join(' · ');
  $('#stat-trackers-foot').textContent = trackerSync?.at
    ? `采集于 ${fmtDateTime(trackerSync.at)}${clientText ? ` · ${clientText}` : ''}`
    : '尚未采集';
  renderClientStatus();

  $('#run-hint').textContent = lastApply
    ? `上次写入：${lastApply.ip} → ${lastApply.domainCount} 个域名（${fmtDateTime(lastApply.at)}）`
    : '尚未写入过 hosts';

  $('#btn-logout').hidden = !overview.auth?.enabled;
  const fullLast = $('#full-last');
  if (fullLast) {
    fullLast.textContent = overview.lastFullAt
      ? `上次 ${fmtDateTime(overview.lastFullAt)}，不建议重复运行`
      : '尚未运行过';
  }

  for (const kind of SCHEDULE_TASKS) renderScheduleCard(kind);

  const tbody = $('#history-table tbody');
  const history = app.history.length ? app.history : [];
  tbody.innerHTML = history.length
    ? history
        .map(
          (item) => `<tr>
            <td>${fmtDateTime(item.at)}</td>
            <td class="mono">${escapeHtml(item.ip ?? '--')}</td>
            <td>${item.latency ?? '--'} ms</td>
            <td>${item.speed != null ? `${item.speed} MB/s` : '--'}</td>
            <td>${item.domainCount ?? 0}</td>
            <td>${item.speedTested ? '是' : '否'}</td>
          </tr>`,
        )
        .join('')
    : '<tr><td colspan="6" style="color:var(--muted)">暂无记录，先执行一次一键流程</td></tr>';
}

const TASK_KEYS = ['full', 'incremental', 'check', 'speed'];

/**
 * 任务行状态：运行中的任务显示进度，其它任务显示上一次结果；
 * 停止按钮只对正在运行的那一行可用。
 */
function renderTasks() {
  const job = app.job;
  const running = job?.status === 'running';
  const schedule = app.overview?.settings?.schedule ?? {};
  for (const key of TASK_KEYS) {
    const row = $(`.task[data-task="${key}"]`);
    if (!row) continue;
    const badge = $('[data-task-state]', row);
    const runButton = $('button[data-run]', row);
    const toggleButton = $('button[data-toggle]', row);
    const mine = job?.task === key;
    const isRunning = running && mine;
    const scheduled = mine && job?.type === 'schedule';
    const enabled = Boolean(schedule[key]?.enabled);
    row.classList.toggle('is-running', isRunning);

    let text = '空闲';
    let cls = '';
    if (isRunning) {
      const progress = job.progress;
      const pct = progress?.total ? ` ${Math.round((progress.done / progress.total) * 100)}%` : '';
      // 定时任务与手动执行分开显示，避免看不出这次是谁触发的
      text = `${scheduled ? '定时' : ''}运行中${pct}`;
      cls = 'is-running';
    } else if (mine && job && !scheduled) {
      const status = jobStatusText(job);
      text = status.text;
      cls = status.cls;
    } else if (key === 'incremental') {
      // 增量扫描没有手动执行，只有「定时开 / 关」两种状态
      text = enabled ? '监测中' : '未开启';
      cls = enabled ? 'is-monitoring' : '';
    } else if (enabled) {
      text = '定时中';
      cls = 'is-monitoring';
    }
    badge.textContent = text;
    badge.className = `badge ${cls}`.trim();
    if (runButton) {
      runButton.textContent = isRunning ? '停止' : '执行';
      runButton.classList.toggle('warn', isRunning);
      runButton.disabled = running && !isRunning;
    }
    if (toggleButton) {
      toggleButton.textContent = enabled ? '停止定时' : '开启定时';
      toggleButton.classList.toggle('monitoring', enabled);
    }
  }
}

function renderJob() {
  const job = app.job;
  const status = jobStatusText(job);
  const pill = $('#pill-job');
  pill.className = `pill ${status.cls}`;
  $('#pill-job-text').textContent = status.text;
  $('#job-label').textContent = job ? `${job.label} · ${status.text}` : '空闲';

  const progress = job?.progress;
  const fill = $('#progress-fill');
  if (progress?.total) {
    fill.style.width = `${Math.min(100, Math.round((progress.done / progress.total) * 100))}%`;
    $('#progress-label').textContent = progress.label ?? '处理中';
    $('#progress-count').textContent = `${progress.done} / ${progress.total}`;
  } else if (job?.status === 'running') {
    fill.style.width = '12%';
    $('#progress-label').textContent = '任务运行中';
    $('#progress-count').textContent = '';
  } else {
    fill.style.width = '0%';
    $('#progress-label').textContent = job ? `${status.text}${job.error ? `：${job.error}` : ''}` : '等待任务';
    $('#progress-count').textContent = '';
  }

  renderTasks();
  const busy = job?.status === 'running';
  $('#btn-test').disabled = busy;
  $('#btn-test-stop').disabled = !(busy && job.task === 'speed');
  $('#btn-check-all').disabled = busy;
}

const LOG_PANELS = ['#log-overview', '#log-test'];
const logSticky = new Map(LOG_PANELS.map((selector) => [selector, true]));

// 默认跟随最新日志；用户往上翻时暂停跟随，滚回底部后自动恢复
function setupLogScroll() {
  for (const selector of LOG_PANELS) {
    const el = $(selector);
    if (!el) continue;
    el.addEventListener('scroll', () => {
      logSticky.set(selector, el.scrollHeight - el.scrollTop - el.clientHeight < 40);
    });
  }
}

function renderLogs() {
  const html = app.logs
    .slice(-300)
    .map(
      (line) =>
        `<span class="log-line ${line.level ?? 'info'}"><span class="log-time">${fmtTime(line.t)}</span>${escapeHtml(line.message)}</span>`,
    )
    .join('');
  for (const selector of LOG_PANELS) {
    const el = $(selector);
    if (!el) continue;
    el.innerHTML = html;
    if (logSticky.get(selector) !== false) el.scrollTop = el.scrollHeight;
  }
}

setupLogScroll();

/* ------------------------------ 测速结果 ------------------------------ */

function renderResults() {
  const tbody = $('#result-table tbody');
  tbody.innerHTML = app.results.length
    ? app.results
        .map(
          (item) => `<tr>
            <td>${item.rank}</td>
            <td class="mono">${escapeHtml(item.ip)}</td>
            <td>${item.latency} ms</td>
            <td>${item.ttfb ?? '--'} ms</td>
            <td>${item.speed != null ? `${Number(item.speed).toFixed(2)} MB/s` : '--'}</td>
            <td>${item.bytes ? `${(item.bytes / 1024 / 1024).toFixed(1)} MB` : '--'}</td>
          </tr>`,
        )
        .join('')
    : '<tr><td colspan="6" style="color:var(--muted)">暂无测速结果</td></tr>';

  const lastTest = app.overview?.lastTest;
  $('#result-meta').textContent = lastTest
    ? `${fmtDateTime(lastTest.at)} · 采样 ${lastTest.tested} 个 IP，存活 ${lastTest.alive} 个`
    : '暂无结果';
}

/* ------------------------------ 域名列表 ------------------------------ */

function effectiveCf(entry) {
  if (entry.manual === 'cf') return true;
  if (entry.manual === 'non-cf') return false;
  if (entry.manual === 'unknown') return null;
  return entry.check?.isCf ?? null;
}

function domainStatus(entry) {
  if (!entry.enabled) return { hit: false, text: '已禁用' };
  const cf = effectiveCf(entry);
  if (cf === true) return { hit: true, text: entry.manual === 'cf' ? '手动 CF' : 'CF' };
  if (cf === false) return { hit: false, text: entry.manual === 'non-cf' ? '手动 非 CF' : '非 CF' };
  return { hit: false, text: entry.manual === 'unknown' ? '手动 未检测' : '待检测' };
}

function filteredDomains() {
  const keyword = $('#domain-search').value.trim().toLowerCase();
  const filter = $('#domain-filter').value;
  return app.domains.filter((entry) => {
    if (keyword && !entry.domain.includes(keyword) && !String(entry.group ?? '').toLowerCase().includes(keyword)) return false;
    if (filter === 'enabled' && !entry.enabled) return false;
    if (filter === 'cf' && effectiveCf(entry) !== true) return false;
    if (filter === 'non-cf' && effectiveCf(entry) !== false) return false;
    if (filter === 'unknown' && effectiveCf(entry) !== null) return false;
    if (filter === 'manual' && entry.source !== 'manual') return false;
    if (filter === 'tracker' && entry.source !== 'tracker') return false;
    return true;
  });
}

function checkBadge(entry) {
  const check = entry.check ?? {};
  if (!check.checkedAt) return '<span class="badge">未检测</span>';
  const via = check.via === 'proxy' ? ' <span class="badge is-unknown">代理</span>' : '';
  if (check.isCf === true) return `<span class="badge is-cf">CF</span>${via} <span class="mono" style="color:var(--muted);font-size:11px">${escapeHtml(check.server)}</span>`;
  if (check.isCf === false) return `<span class="badge no-cf">非 CF</span>${via} <span class="mono" style="color:var(--muted);font-size:11px">${escapeHtml(check.server || '')}</span>`;
  return `<span class="badge is-unknown">失败</span>`;
}

const SOURCE_LABEL = {
  manual: '手动',
  tracker: 'Tracker',
};

function renderDomains() {
  const rows = filteredDomains();
  const tbody = $('#domain-table tbody');
  tbody.innerHTML = rows.length
    ? rows
        .map((entry) => {
          const status = domainStatus(entry);
          return `<tr class="${entry.enabled ? '' : 'is-off'}" data-domain="${escapeHtml(entry.domain)}">
            <td class="col-check"><input type="checkbox" data-enabled ${entry.enabled ? 'checked' : ''}></td>
            <td class="mono">${escapeHtml(entry.domain)}</td>
            <td><span class="badge">${SOURCE_LABEL[entry.source] ?? '手动'}</span>${entry.client ? ` <span class="hint" style="font-size:11px">${escapeHtml(entry.client)}</span>` : ''}</td>
            <td>${entry.kind === 'tracker' ? 'tracker' : '站点'}</td>
            <td>${escapeHtml(entry.group ?? '')}</td>
            <td>${checkBadge(entry)}</td>
            <td>
              <select data-manual class="mini-select">
                <option value="auto"${entry.manual ? '' : ' selected'}>自动</option>
                <option value="cf"${entry.manual === 'cf' ? ' selected' : ''}>CF</option>
                <option value="non-cf"${entry.manual === 'non-cf' ? ' selected' : ''}>非 CF</option>
                <option value="unknown"${entry.manual === 'unknown' ? ' selected' : ''}>未检测</option>
              </select>
            </td>
            <td>${status.hit ? `<span class="badge is-hit">${status.text}</span>` : `<span class="badge is-skip">${status.text}</span>`}</td>
            <td>
              <button class="btn tiny ghost" data-action="check">检测</button>
              <button class="btn tiny danger" data-action="delete">删除</button>
            </td>
          </tr>`;
        })
        .join('')
    : '<tr><td colspan="9" style="color:var(--muted)">没有匹配的域名</td></tr>';

  const stats = app.overview?.stats;
  $('#domain-meta').textContent = stats
    ? `共 ${stats.domains} 条（手动 ${stats.bySource?.manual ?? 0} / tracker ${stats.bySource?.tracker ?? 0}），启用 ${stats.enabled}，已检测 ${stats.checked} · 当前显示 ${rows.length} 条`
    : '--';

  const allEnabled = rows.length > 0 && rows.every((entry) => entry.enabled);
  $('#domain-check-all').checked = allEnabled;
}

/* ------------------------------ 数据加载 ------------------------------ */

async function loadOverview() {
  const overview = await api('/api/overview');
  app.overview = overview;
  if (overview.job) app.job = overview.job;
  renderOverview();
  renderJob();
  if (!app.formsReady) {
    fillTestForm(overview.settings.test);
    fillSettingsForm(overview.settings);
    app.formsReady = true;
  }
}

async function loadDomains() {
  const data = await api('/api/domains');
  app.domains = data.domains ?? [];
  renderDomains();
}

async function loadResults() {
  const data = await api('/api/results');
  app.results = data.results ?? [];
  app.history = data.history ?? [];
  renderResults();
  renderOverview();
}

async function loadHosts() {
  try {
    const preview = await api('/api/hosts/preview');
    $('#hosts-fragment').textContent = preview.fragment || '--';
    $('#hosts-preview').textContent = preview.preview || '--';
    const conflicts = preview.conflicts ?? [];
    $('#hosts-conflicts').innerHTML = conflicts.length
      ? `<span class="badge is-unknown">${conflicts.length} 个冲突</span> ` +
        conflicts
          .slice(0, 30)
          .map((item) => `<span class="mono">${escapeHtml(item.domain)}→${escapeHtml(item.ip)}</span>`)
          .join(' ')
      : '没有冲突：非受管区不存在同名域名';
  } catch (error) {
    $('#hosts-fragment').textContent = error.message;
    $('#hosts-preview').textContent = '';
    $('#hosts-conflicts').textContent = '--';
  }
}

async function refreshAll() {
  await Promise.all([loadOverview(), loadDomains(), loadResults()]).catch((error) => toast(error.message, 'error'));
}

/* ------------------------------ 表单填充 ------------------------------ */

function fillTestForm(test) {
  $('#f-count').value = test.count;
  $('#f-concurrency').value = test.concurrency;
  $('#f-latencyLimitMs').value = test.latencyLimitMs;
  $('#f-downloadCount').value = test.downloadCount;
  $('#f-downloadBytesMB').value = (test.downloadBytes / 1024 / 1024).toFixed(0);
  $('#f-speedLimitMBps').value = test.speedLimitMBps;
  $('#f-ipVersion').value = test.ipVersion;
  $('#f-sourceMode').value = test.sourceMode;
  $('#f-url').value = test.url;
  $('#f-customIps').value = test.customIps ?? '';
}

function collectTestForm() {
  return {
    count: Number($('#f-count').value) || 200,
    concurrency: Number($('#f-concurrency').value) || 50,
    latencyLimitMs: Number($('#f-latencyLimitMs').value) || 400,
    downloadCount: Number($('#f-downloadCount').value) || 5,
    downloadBytes: Math.max(1, Number($('#f-downloadBytesMB').value) || 10) * 1024 * 1024,
    speedLimitMBps: Number($('#f-speedLimitMBps').value) || 0,
    ipVersion: $('#f-ipVersion').value,
    sourceMode: $('#f-sourceMode').value,
    customIps: $('#f-customIps').value,
    url: $('#f-url').value,
  };
}

function fillSettingsForm(settings) {
  const proxy = settings.proxy ?? {};
  const qb = settings.clients?.qbittorrent ?? {};
  const tr = settings.clients?.transmission ?? {};
  const reload = settings.reload ?? {};

  $('#s-proxy-url').value = proxy.url ?? '';

  $('#s-qb-enabled').checked = Boolean(qb.enabled);
  $('#s-qb-url').value = qb.url ?? '';
  $('#s-qb-username').value = qb.username ?? '';
  $('#s-qb-password').value = qb.password ?? '';
  $('#s-tr-enabled').checked = Boolean(tr.enabled);
  $('#s-tr-url').value = tr.url ?? '';
  $('#s-tr-username').value = tr.username ?? '';
  $('#s-tr-password').value = tr.password ?? '';

  $('#s-reload-enabled').value = String(reload.enabled !== false);
  $('#s-reload-mode').value = reload.mode ?? 'auto';
  $('#s-c-qbittorrent').value = reload.containers?.qbittorrent ?? '';
  $('#s-c-transmission').value = reload.containers?.transmission ?? '';
  $('#s-c-moviepilot').value = reload.containers?.moviepilot ?? '';
  $('#s-c-iyuu').value = reload.containers?.iyuu ?? '';

  $('#s-timeoutMs').value = settings.cfCheck.timeoutMs;
  $('#s-retries').value = settings.cfCheck.retries;
  $('#s-concurrency').value = settings.cfCheck.concurrency;
  $('#s-useCustomDns').value = String(settings.cfCheck.useCustomDns !== false);
  $('#s-dnsServers').value = (settings.cfCheck.dnsServers ?? []).join(', ');
  renderClientStatus();
}

function collectSettingsForm() {
  return {
    proxy: {
      url: $('#s-proxy-url').value.trim(),
    },
    clients: {
      qbittorrent: {
        enabled: $('#s-qb-enabled').checked,
        url: $('#s-qb-url').value.trim(),
        username: $('#s-qb-username').value,
        password: $('#s-qb-password').value,
      },
      transmission: {
        enabled: $('#s-tr-enabled').checked,
        url: $('#s-tr-url').value.trim(),
        username: $('#s-tr-username').value,
        password: $('#s-tr-password').value,
      },
    },
    cfCheck: {
      timeoutMs: Number($('#s-timeoutMs').value) || 8000,
      retries: Number($('#s-retries').value) || 2,
      concurrency: Number($('#s-concurrency').value) || 8,
      useCustomDns: $('#s-useCustomDns').value === 'true',
      dnsServers: $('#s-dnsServers').value.split(/[\s,;]+/).map((item) => item.trim()).filter(Boolean),
    },
    reload: {
      enabled: $('#s-reload-enabled').value === 'true',
      mode: $('#s-reload-mode').value,
      containers: {
        qbittorrent: $('#s-c-qbittorrent').value.trim(),
        transmission: $('#s-c-transmission').value.trim(),
        moviepilot: $('#s-c-moviepilot').value.trim(),
        iyuu: $('#s-c-iyuu').value.trim(),
      },
    },
    apply: {
      writeFile: true,
      local: true,
    },
  };
}

function collectClientForm(type) {
  if (type === 'qbittorrent') {
    return {
      url: $('#s-qb-url').value.trim(),
      username: $('#s-qb-username').value,
      password: $('#s-qb-password').value,
    };
  }
  return {
    url: $('#s-tr-url').value.trim(),
    username: $('#s-tr-username').value,
    password: $('#s-tr-password').value,
  };
}

function renderClientStatus() {
  const status = app.overview?.clients ?? {};
  for (const [key, selector] of [['qbittorrent', '#qb-status'], ['transmission', '#tr-status']]) {
    const item = status[key];
    const el = $(selector);
    if (!el) continue;
    if (!item?.at) {
      el.textContent = '未测试';
      continue;
    }
    el.textContent = item.error
      ? `失败：${item.error}`
      : `${item.torrents ?? 0} 个种子 · ${fmtDateTime(item.at)}`;
    el.classList.toggle('warn', Boolean(item.error));
  }
}

/* ------------------------------ 交互事件 ------------------------------ */

const FULL_FLAGS = { syncTrackers: true, checkCf: true, speedTest: false, apply: true };
const SPEED_FLAGS = { syncTrackers: false, checkCf: false, speedTest: true, apply: true };

const TASKS = {
  full: {
    label: '全量采集',
    confirm: () => {
      const last = app.overview?.lastFullAt;
      return window.confirm(
        last
          ? `已在 ${fmtDateTime(last)} 执行过全量采集。\n\n全量采集会重新检测列表内全部域名，耗时较长，不建议重复运行。\n\n确定继续？`
          : '全量采集会采集 tracker 并重新检测列表内全部域名，耗时较长，通常只需要跑一次。\n\n确定开始？',
      );
    },
    run: () =>
      api('/api/run', {
        method: 'POST',
        body: {
          task: 'full',
          mode: 'full',
          flags: { ...FULL_FLAGS },
          test: collectTestForm(),
        },
      }),
  },
  speed: {
    label: '重新测速',
    run: () =>
      api('/api/run', {
        method: 'POST',
        body: { task: 'speed', mode: 'incremental', flags: SPEED_FLAGS, test: collectTestForm() },
      }),
  },
  check: {
    label: '检测托管状态',
    run: () => api('/api/domains/check', { method: 'POST', body: {} }),
  },
};

async function startTask(kind) {
  const task = TASKS[kind];
  if (!task) return;
  if (task.confirm && !task.confirm()) return;
  try {
    app.logs = [];
    renderLogs();
    const data = await task.run();
    if (data?.job) applyJob(data.job, { resetLogs: true });
    toast(`${task.label}已启动`, 'ok');
  } catch (error) {
    toast(error.message, 'error');
  }
}

document.addEventListener('click', async (event) => {
  const run = event.target.closest('button[data-run]');
  if (run) {
    const kind = run.dataset.run;
    if (app.job?.status === 'running' && app.job.task === kind) stopJob();
    else startTask(kind);
    return;
  }
  const toggle = event.target.closest('button[data-toggle]');
  if (toggle) {
    const kind = toggle.dataset.toggle;
    const spec = app.overview?.settings?.schedule?.[kind] ?? {};
    await saveSchedule(kind, { enabled: !spec.enabled });
  }
});

/** 卡片上的定时配置：改了就保存，开关同理 */
async function saveSchedule(kind, patch) {
  try {
    await api('/api/settings', { method: 'PUT', body: { settings: { schedule: { [kind]: patch } } } });
    await loadOverview();
    toast(`定时设置已保存`, 'ok');
  } catch (error) {
    toast(error.message, 'error');
  }
}

document.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-test-client]');
  if (!button) return;
  const type = button.dataset.testClient;
  const hint = $(type === 'qbittorrent' ? '#qb-status' : '#tr-status');
  button.disabled = true;
  if (hint) hint.textContent = '测试中…';
  try {
    const result = await api('/api/clients/test', {
      method: 'POST',
      body: { type, config: collectClientForm(type) },
    });
    toast(`连接成功：${result.version}（${result.torrents} 个种子）`, 'ok');
    if (hint) hint.textContent = `${result.version} · ${result.torrents} 个种子`;
    await loadOverview();
  } catch (error) {
    toast(error.message, 'error');
    if (hint) hint.textContent = `失败：${error.message}`;
  } finally {
    button.disabled = false;
  }
});

async function stopJob() {
  try {
    const result = await api('/api/job/stop', { method: 'POST' });
    toast(result.stopped ? '已请求停止' : '当前没有运行中的任务');
  } catch (error) {
    toast(error.message, 'error');
  }
}

$('#btn-test-stop').addEventListener('click', stopJob);

$('#btn-logout').addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // 忽略：即使失败也直接回登录页
  }
  location.replace('/login');
});

$('#btn-test').addEventListener('click', async () => {
  try {
    app.logs = [];
    renderLogs();
    await api('/api/test', { method: 'POST', body: { test: collectTestForm() } });
    toast('测速任务已启动', 'ok');
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('#btn-test-save').addEventListener('click', async () => {
  try {
    await api('/api/settings', { method: 'PUT', body: { settings: { test: collectTestForm() } } });
    toast('默认测速参数已保存', 'ok');
    await loadOverview();
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('#btn-add').addEventListener('click', async () => {
  const input = $('#add-input');
  try {
    const result = await api('/api/domains', { method: 'POST', body: { domains: input.value } });
    input.value = '';
    toast(`已添加 ${result.added.length} 个域名，开始检测托管状态`, 'ok');
    await refreshAll();
    try {
      await api('/api/domains/check', { method: 'POST', body: { domains: result.added } });
    } catch (error) {
      toast(`已添加，但检测未启动：${error.message}`, 'error');
    }
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('#add-input').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') $('#btn-add').click();
});

$('#domain-search').addEventListener('input', renderDomains);
$('#domain-filter').addEventListener('change', renderDomains);

$('#domain-table').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const domain = button.closest('tr')?.dataset.domain;
  if (!domain) return;
  try {
    if (button.dataset.action === 'check') {
      await api('/api/domains/check', { method: 'POST', body: { domains: [domain] } });
      toast(`正在检测 ${domain}`);
    }
    if (button.dataset.action === 'delete') {
      await api('/api/domains', { method: 'DELETE', body: { domains: [domain] } });
      toast(`已删除 ${domain}，下次采集到会重新加入并检测`, 'ok');
      await refreshAll();
    }
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('#domain-table').addEventListener('change', async (event) => {
  const input = event.target.closest('input[data-enabled]');
  if (!input) return;
  const domain = input.closest('tr')?.dataset.domain;
  if (!domain) return;
  try {
    await api('/api/domains', { method: 'PATCH', body: { domains: [domain], enabled: input.checked } });
    const entry = app.domains.find((item) => item.domain === domain);
    if (entry) entry.enabled = input.checked;
    renderDomains();
    await loadOverview();
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('#domain-table').addEventListener('change', async (event) => {
  const select = event.target.closest('select[data-manual]');
  if (!select) return;
  const domain = select.closest('tr')?.dataset.domain;
  if (!domain) return;
  const manual = select.value === 'auto' ? null : select.value;
  try {
    await api('/api/domains', { method: 'PATCH', body: { domains: [domain], manual } });
    const entry = app.domains.find((item) => item.domain === domain);
    if (entry) entry.manual = manual;
    renderDomains();
    await loadOverview();
    toast(`已把 ${domain} 指定为${manual === 'cf' ? ' CF' : manual === 'non-cf' ? '非 CF' : manual === 'unknown' ? '未检测' : '自动判定'}`, 'ok');
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('#domain-check-all').addEventListener('change', async (event) => {
  const rows = filteredDomains();
  const targets = rows.map((entry) => entry.domain);
  if (!targets.length) return;
  try {
    await api('/api/domains', { method: 'PATCH', body: { domains: targets, enabled: event.target.checked } });
    toast(`已${event.target.checked ? '启用' : '禁用'} ${targets.length} 个域名`, 'ok');
    await refreshAll();
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('#btn-check-all').addEventListener('click', async () => {
  try {
    await api('/api/domains/check', { method: 'POST', body: {} });
    toast('托管检测任务已启动', 'ok');
  } catch (error) {
    toast(error.message, 'error');
  }
});

$('#btn-hosts-refresh').addEventListener('click', loadHosts);

$('#btn-save-settings').addEventListener('click', async () => {
  try {
    const result = await api('/api/settings', { method: 'PUT', body: { settings: collectSettingsForm() } });
    toast('设置已保存', 'ok');
    await loadOverview();
    app.formsReady = false;
    fillSettingsForm(result.settings);
    app.formsReady = true;
  } catch (error) {
    toast(error.message, 'error');
  }
});

document.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-copy]');
  if (!button) return;
  const text = $(`#${button.dataset.copy}`)?.textContent ?? '';
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制到剪贴板', 'ok');
  } catch {
    toast('浏览器不允许自动复制，请手动选择复制', 'error');
  }
});

/* ------------------------------ SSE 任务流 ------------------------------ */

function applyJob(job, { resetLogs = false } = {}) {
  if (!job) return;
  app.job = job;
  if (Array.isArray(job.logs)) {
    if (resetLogs) app.logs = job.logs.slice(-600);
    else if (job.logs.length > app.logs.length) app.logs = job.logs.slice(-600);
    renderLogs();
  }
  renderJob();
}

function connectEvents() {
  const source = new EventSource('/api/job/stream');

  source.addEventListener('snapshot', (event) => {
    const job = JSON.parse(event.data);
    if (job) {
      app.logs = Array.isArray(job.logs) ? job.logs.slice(-600) : [];
      applyJob(job);
    }
  });

  source.addEventListener('start', (event) => {
    const payload = JSON.parse(event.data);
    app.logs = [];
    applyJob(payload.job, { resetLogs: true });
  });

  source.addEventListener('log', (event) => {
    const entry = JSON.parse(event.data);
    app.logs.push({ t: entry.t, level: entry.level, message: entry.message });
    if (app.logs.length > 800) app.logs.splice(0, app.logs.length - 800);
    renderLogs();
  });

  source.addEventListener('progress', (event) => {
    const payload = JSON.parse(event.data);
    if (app.job) app.job.progress = payload.progress;
    renderJob();
  });

  source.addEventListener('end', async (event) => {
    const payload = JSON.parse(event.data);
    applyJob(payload.job);
    const status = payload.job?.status;
    if (status === 'done') {
      const enabled = payload.job?.result?.schedule?.enabled;
      toast(enabled ? '任务完成，已自动开启增量定时' : '任务完成', 'ok');
    } else if (status === 'error') {
      toast(payload.job.error ?? '任务失败', 'error');
    }
    await refreshAll();
    if (app.view === 'hosts') loadHosts();
  });

  source.onerror = () => {
    // EventSource 会自动重连，这里只做静默处理
  };
}

/* ------------------------------ 启动 ------------------------------ */

async function boot() {
  initScheduleControls();
  try {
    await Promise.all([loadOverview(), loadDomains(), loadResults()]);
  } catch (error) {
    toast(`加载失败：${error.message}`, 'error');
  }
  switchView(viewFromHash(), { syncHash: false });
  connectEvents();
}

boot();