import { getSettings, getState, saveState } from './store.js';
import { jobs } from './job.js';
import { runPipeline } from './pipeline.js';

const TICK_MS = 30_000;
let lastRunAt = null;

function resolveLastRun() {
  if (lastRunAt) return lastRunAt;
  const state = getState();
  lastRunAt = state.scheduleLastRunAt ? new Date(state.scheduleLastRunAt).getTime() : 0;
  return lastRunAt;
}

function markRun() {
  lastRunAt = Date.now();
  const state = getState();
  state.scheduleLastRunAt = new Date(lastRunAt).toISOString();
  saveState();
}

export function nextRunAt() {
  const { schedule } = getSettings();
  if (!schedule.enabled) return null;
  const interval = Math.max(5, Number(schedule.intervalMinutes) || 360) * 60_000;
  const base = resolveLastRun() || Date.now();
  return new Date(base + interval).toISOString();
}

function trigger(reason) {
  if (jobs.isBusy()) return;
  markRun();
  try {
    jobs.start('schedule', `定时优选（${reason}）`, (ctx) => runPipeline({}, ctx));
  } catch (error) {
    jobs.log(`⚠️ 定时任务启动失败：${error.message}`, 'warn');
  }
}

function tick() {
  const { schedule } = getSettings();
  if (!schedule.enabled) return;
  const interval = Math.max(5, Number(schedule.intervalMinutes) || 360) * 60_000;
  const last = resolveLastRun();
  if (!last) {
    markRun();
    return;
  }
  if (Date.now() - last >= interval) trigger('周期到达');
}

export function startScheduler() {
  resolveLastRun();
  if (getSettings().schedule.runOnStart) {
    trigger('启动执行');
  }
  setInterval(tick, TICK_MS).unref();
}

export function markScheduleChanged() {
  if (!getSettings().schedule.enabled) return;
  lastRunAt = Date.now();
  const state = getState();
  state.scheduleLastRunAt = new Date(lastRunAt).toISOString();
  saveState();
}