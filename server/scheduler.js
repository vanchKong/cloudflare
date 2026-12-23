import { getSettings, getState, saveState } from './store.js';
import { jobs } from './job.js';
import { runPipeline } from './pipeline.js';

const TICK_MS = 30_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function runs() {
  return getState().scheduleRuns ?? {};
}

function markRun(kind) {
  const state = getState();
  state.scheduleRuns = { ...(state.scheduleRuns ?? {}), [kind]: new Date().toISOString() };
  saveState();
}

export function nextRuns() {
  const { schedule } = getSettings();
  const last = runs();
  const compute = (enabled, intervalMs, key) => {
    if (!enabled) return null;
    const base = last[key] ? new Date(last[key]).getTime() : Date.now();
    return new Date(base + intervalMs).toISOString();
  };
  return {
    incremental: compute(
      schedule.incrementalEnabled,
      Math.max(5, Number(schedule.incrementalMinutes) || 360) * MINUTE,
      'incremental',
    ),
    full: compute(
      schedule.fullEnabled,
      Math.max(1, Number(schedule.fullDays) || 30) * DAY,
      'full',
    ),
  };
}

function trigger(kind) {
  if (jobs.isBusy()) return;
  markRun(kind);
  const full = kind === 'full';
  const flags = {
    syncTrackers: !full,
    checkCf: true,
    speedTest: false,
    apply: true,
  };
  try {
    jobs.start('schedule', full ? '定时全量复查（仅已入列表域名）' : '定时增量扫描（采集新 tracker）', (ctx) =>
      runPipeline({ flags, mode: full ? 'full' : 'incremental' }, ctx),
    );
  } catch (error) {
    jobs.log(`⚠️ 定时任务启动失败：${error.message}`, 'warn');
  }
}

function tick() {
  const { schedule } = getSettings();
  const last = runs();
  const now = Date.now();

  if (schedule.incrementalEnabled) {
    const interval = Math.max(5, Number(schedule.incrementalMinutes) || 360) * MINUTE;
    const base = last.incremental ? new Date(last.incremental).getTime() : 0;
    if (!base) markRun('incremental');
    else if (now - base >= interval) trigger('incremental');
  }

  if (schedule.fullEnabled) {
    const interval = Math.max(1, Number(schedule.fullDays) || 30) * DAY;
    const base = last.full ? new Date(last.full).getTime() : 0;
    if (!base) markRun('full');
    else if (now - base >= interval) trigger('full');
  }
}

export function startScheduler() {
  const { schedule } = getSettings();
  const last = runs();
  if (schedule.incrementalEnabled && !last.incremental) markRun('incremental');
  if (schedule.fullEnabled && !last.full) markRun('full');
  if (schedule.runOnStart) {
    trigger('incremental');
  }
  setInterval(tick, TICK_MS).unref();
}

export function markScheduleChanged() {
  const { schedule } = getSettings();
  const state = getState();
  const now = new Date().toISOString();
  state.scheduleRuns = {
    incremental: schedule.incrementalEnabled ? now : null,
    full: schedule.fullEnabled ? now : null,
  };
  saveState();
}