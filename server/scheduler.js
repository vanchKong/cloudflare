import { getSettings, getState, saveState } from './store.js';
import { jobs } from './job.js';
import { runDomainCheck, runPipeline } from './pipeline.js';

const TICK_MS = 30_000;

/** 三个可定时的任务：增量扫描、检测托管状态、重新测速 */
export const SCHEDULE_KINDS = ['incremental', 'check', 'speed'];

const FULL_FLAGS = { syncTrackers: true, checkCf: true, speedTest: false, apply: true };
const SPEED_FLAGS = { syncTrackers: false, checkCf: false, speedTest: true, apply: true };

function runs() {
  return getState().scheduleRuns ?? {};
}

function markRun(kind) {
  const state = getState();
  state.scheduleRuns = { ...(state.scheduleRuns ?? {}), [kind]: new Date().toISOString() };
  saveState();
}

function specOf(kind) {
  return getSettings().schedule?.[kind] ?? null;
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function isoWeekday(date) {
  return ((date.getDay() + 6) % 7) + 1; // 周一=1 … 周日=7
}

/**
 * 计算严格晚于 base 的下一次执行时间：
 * 每日 = 每天 hour:minute；每周 = 指定星期几；每月 = 指定几号。
 */
export function nextOccurrence(spec, base = Date.now()) {
  if (!spec?.enabled) return null;
  const hour = clampInt(spec.hour, 0, 23, 4);
  const minute = clampInt(spec.minute, 0, 59, 0);
  const weekday = clampInt(spec.weekday, 1, 7, 1);
  const day = clampInt(spec.day, 1, 28, 1);
  const start = new Date(base);
  for (let offset = 0; offset <= 400; offset += 1) {
    const candidate = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, hour, minute, 0, 0);
    if (candidate.getTime() <= base) continue;
    if (spec.freq === 'weekly' && isoWeekday(candidate) !== weekday) continue;
    if (spec.freq === 'monthly' && candidate.getDate() !== day) continue;
    return candidate;
  }
  return null;
}

export function nextRuns() {
  const last = runs();
  const result = {};
  for (const kind of SCHEDULE_KINDS) {
    const spec = specOf(kind);
    if (!spec?.enabled) {
      result[kind] = null;
      continue;
    }
    const base = last[kind] ? new Date(last[kind]).getTime() : Date.now();
    result[kind] = nextOccurrence(spec, base)?.toISOString() ?? null;
  }
  return result;
}

function trigger(kind) {
  if (jobs.isBusy()) return;
  markRun(kind);
  try {
    if (kind === 'check') {
      jobs.start('schedule', '定时检测托管状态', (ctx) => runDomainCheck([], ctx), { task: 'check' });
      return;
    }
    const flags = kind === 'speed' ? SPEED_FLAGS : FULL_FLAGS;
    jobs.start(
      'schedule',
      kind === 'speed' ? '定时重新测速' : '定时增量扫描',
      (ctx) => runPipeline({ flags, mode: 'incremental' }, ctx),
      { task: kind },
    );
  } catch (error) {
    jobs.log(`⚠️ 定时任务启动失败：${error.message}`, 'warn');
  }
}

function tick() {
  const last = runs();
  const now = Date.now();
  for (const kind of SCHEDULE_KINDS) {
    const spec = specOf(kind);
    if (!spec?.enabled) continue;
    const base = last[kind] ? new Date(last[kind]).getTime() : now;
    const next = nextOccurrence(spec, base);
    if (next && now >= next.getTime()) trigger(kind);
  }
}

export function startScheduler() {
  setInterval(tick, TICK_MS).unref();
}

/** 开启/关闭或改了频率时刻时调用：清空该任务的「上次运行」，下次时间从当前时刻重新推算 */
export function markScheduleChanged(kinds = SCHEDULE_KINDS) {
  const state = getState();
  const next = { ...(state.scheduleRuns ?? {}) };
  for (const kind of kinds) next[kind] = null;
  state.scheduleRuns = next;
  saveState();
}