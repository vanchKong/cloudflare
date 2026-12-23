import { EventEmitter } from 'node:events';

/**
 * 单任务管理器：同一时刻只允许一个测速/检测/同步任务，日志通过 SSE 实时推送。
 */
class JobManager extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50);
    this.seq = 0;
    this.current = null;
    this.last = null;
    this.controller = null;
    this.maxLogs = 2000;
  }

  isBusy() {
    return Boolean(this.current);
  }

  publicJob(job) {
    if (!job) return null;
    return {
      id: job.id,
      type: job.type,
      task: job.task,
      label: job.label,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      error: job.error,
      result: job.result,
      progress: job.progress,
      logs: job.logs,
    };
  }

  snapshot() {
    return this.publicJob(this.current ?? this.last);
  }

  emitEvent(payload) {
    this.emit('event', payload);
  }

  log(message, level = 'info') {
    const entry = { t: Date.now(), level, message };
    const job = this.current;
    if (job) {
      job.logs.push(entry);
      if (job.logs.length > this.maxLogs) job.logs.splice(0, job.logs.length - this.maxLogs);
    }
    this.emitEvent({ kind: 'log', jobId: job?.id ?? null, ...entry });
  }

  progress(progress) {
    if (this.current) this.current.progress = progress;
    this.emitEvent({ kind: 'progress', jobId: this.current?.id ?? null, progress });
  }

  start(type, label, runner, meta = {}) {
    if (this.current) {
      const error = new Error('已有任务正在运行，请先停止或等待其完成');
      error.status = 409;
      throw error;
    }
    const job = {
      id: (this.seq += 1),
      type,
      task: meta.task ?? type,
      label,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
      result: null,
      progress: null,
      logs: [],
    };
    const controller = new AbortController();
    this.current = job;
    this.controller = controller;
    this.emitEvent({ kind: 'start', job: this.publicJob(job) });

    const ctx = {
      signal: controller.signal,
      log: (message, level) => this.log(message, level),
      progress: (value) => this.progress(value),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    };

    (async () => {
      try {
        job.result = await runner(ctx);
        job.status = controller.signal.aborted ? 'stopped' : 'done';
      } catch (error) {
        const aborted = controller.signal.aborted;
        job.status = aborted ? 'stopped' : 'error';
        job.error = aborted ? '任务已手动停止' : error?.message || String(error);
        this.log(`${aborted ? '🛑' : '❌'} ${job.error}`, aborted ? 'warn' : 'error');
      } finally {
        job.finishedAt = Date.now();
        job.progress = null;
        this.current = null;
        this.controller = null;
        this.last = job;
        this.emitEvent({ kind: 'end', job: this.publicJob(job) });
      }
    })();

    return this.publicJob(job);
  }

  stop() {
    if (!this.current || !this.controller) return false;
    this.log('🛑 正在停止任务…', 'warn');
    this.controller.abort();
    return true;
  }

  subscribe(listener) {
    this.on('event', listener);
    return () => this.off('event', listener);
  }
}

export const jobs = new JobManager();