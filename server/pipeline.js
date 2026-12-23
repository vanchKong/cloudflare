import crypto from 'node:crypto';

import { checkDomains, isCheckExpired } from './cfcheck.js';
import { syncEnabledTrackers } from './clients.js';
import { HOSTS_FILE, applyToHostsFile, dedupeDomains, findConflicts, writeOutputs } from './hosts.js';
import { reloadAfterApply } from './reload.js';
import { runSpeedTest } from './speedtest.js';
import {
  applyCheckResults,
  getSettings,
  getState,
  mergeTrackers,
  pushHistory,
  saveState,
  setBestIp,
  setClientStatus,
  setLastApply,
} from './store.js';
import { parseProxy } from './transport.js';

/**
 * 根据 CF 检测模式决定哪些域名进入 hosts：
 * - auto：以实时检测结果为准，检测失败时回退订阅预设
 * - preset：完全信任订阅预设
 * - off：不做判断，全部启用域名都写入
 */
export function selectDomains(domains, mode) {
  const included = [];
  const skipped = [];
  for (const entry of domains) {
    if (!entry.enabled) continue;
    let ok;
    if (mode === 'off') {
      ok = true;
    } else if (mode === 'preset') {
      ok = entry.presetCf === true;
    } else if (entry.check?.isCf === true) {
      ok = true;
    } else if (entry.check?.isCf === false) {
      ok = false;
    } else {
      ok = entry.presetCf === true;
    }
    (ok ? included : skipped).push(entry);
  }
  return { included, skipped };
}

export function currentSelection() {
  const settings = getSettings();
  const state = getState();
  return { ...selectDomains(state.domains, settings.cfCheck.mode), mode: settings.cfCheck.mode, ip: state.bestIp };
}

function resolveProxy(settings) {
  if (!settings.proxy?.url) return null;
  try {
    return parseProxy(settings.proxy.url);
  } catch (error) {
    const wrapped = new Error(`代理配置无效：${error.message}`);
    wrapped.status = 400;
    throw wrapped;
  }
}

/**
 * 完整流程：订阅（可选）→ 下载器 tracker 采集 → 测速 → 增量托管检测 → 生成并落地 hosts。
 */
export async function runPipeline(params, ctx) {
  const settings = getSettings();
  const flags = { ...settings.run, ...(params?.flags ?? {}) };
  const testOptions = { ...settings.test, ...(params?.test ?? {}) };
  const forceCheck = Boolean(params?.forceCheck);
  const proxy = resolveProxy(settings);

  const flagText = [
    `tracker采集=${flags.syncTrackers ? '开' : '关'}`,
    `测速=${flags.speedTest ? '是' : '否'}`,
    `托管检测=${flags.checkCf ? (forceCheck ? '全量' : '增量') : '否'}`,
    `写入 hosts=${flags.apply ? '是' : '否'}`,
  ].join(' · ');
  ctx.log(`🚀 任务启动：${flagText}`);
  if (proxy) ctx.log(`🧦 检测代理：${proxy.display}（直连失败时回退）`);
  if (settings.cfCheck?.useCustomDns !== false && settings.cfCheck?.dnsServers?.length) {
    ctx.log(`🧭 检测 DNS：${settings.cfCheck.dnsServers.join(', ')}（绕过本地 hosts）`);
  }

  if (flags.syncTrackers) {
    const { qbittorrent, transmission } = settings.clients;
    if (!qbittorrent.enabled && !transmission.enabled) {
      ctx.log('⏭️ 未启用 qBittorrent / Transmission，跳过 tracker 采集');
    } else {
      const outcome = await syncEnabledTrackers(settings, ctx);
      for (const [key, value] of Object.entries(outcome.stats)) setClientStatus(key, value);
      const merged = mergeTrackers(outcome.trackers);
      ctx.log(`🔗 tracker 采集完成：${merged.total} 个域名（新增 ${merged.added}，清理 ${merged.removed}）`);
    }
  }

  if (!getState().domains.length) {
    throw new Error('当前没有任何域名：请启用 qBittorrent/Transmission、配置站点订阅或手动添加域名');
  }

  let best = getState().best;
  if (flags.speedTest) {
    const outcome = await runSpeedTest(testOptions, ctx);
    best = outcome.results[0];
    setBestIp(best);
    const fresh = getState();
    fresh.lastResults = outcome.results;
    fresh.lastTest = {
      at: new Date().toISOString(),
      tested: outcome.tested,
      alive: outcome.alive,
      options: testOptions,
    };
    saveState();
  }
  if (!best?.ip) throw new Error('当前没有可用优选 IP，请先执行测速获取');

  if (flags.checkCf) {
    const state = getState();
    const enabledDomains = state.domains.filter((entry) => entry.enabled);
    const ttlHours = settings.tracker.checkTtlHours;
    const targets = enabledDomains.filter(
      (entry) => forceCheck || isCheckExpired(entry.check, ttlHours),
    );
    const reused = enabledDomains.length - targets.length;
    ctx.log(
      `🔎 托管检测：${forceCheck ? '全量' : `增量（结果有效期 ${ttlHours}h）`}，` +
        `待检测 ${targets.length} 个，复用缓存 ${reused} 个`,
    );
    if (targets.length) {
      const results = await checkDomains(
        targets.map((entry) => entry.domain),
        { ...settings.cfCheck, proxy, checkFallback: Boolean(proxy) },
        ctx,
      );
      applyCheckResults(results);
    }
  } else {
    ctx.log('⏭️ 跳过托管检测，按现有检测结果 / 预设筛选');
  }

  const { included, skipped } = selectDomains(getState().domains, settings.cfCheck.mode);
  const domainList = included.map((entry) => entry.domain);
  ctx.log(
    `📝 命中 ${domainList.length} 个域名写入 hosts，跳过 ${skipped.length} 个` +
      (skipped.length
        ? `：${skipped.slice(0, 8).map((item) => item.domain).join(', ')}${skipped.length > 8 ? ' …' : ''}`
        : ''),
  );

  let apply = null;
  const previousFingerprint = getState().lastApply?.fingerprint ?? null;
  if (flags.apply) {
    if (!domainList.length) {
      ctx.log('⚠️ 没有任何域名命中，已跳过 hosts 写入', 'warn');
    } else {
      const outputs = writeOutputs(best.ip, domainList);
      const fingerprint = crypto
        .createHash('sha1')
        .update(`${best.ip}|${dedupeDomains(domainList).join(',')}`)
        .digest('hex')
        .slice(0, 16);
      const conflicts = findConflicts(domainList);
      const targets = ['文件片段'];
      let localApplied = false;
      if (settings.apply.writeFile) {
        ctx.log(`💾 已写入片段文件：${outputs.hostsFile} / ${outputs.listFile}`);
      }
      if (settings.apply.local) {
        try {
          applyToHostsFile(outputs.fragment);
          targets.push(`本机 ${HOSTS_FILE}`);
          localApplied = true;
          ctx.log(`💾 已写入本机 hosts：${HOSTS_FILE}`);
        } catch (error) {
          ctx.log(`⚠️ 写入本机 hosts 失败（${error.message}），片段文件仍可用`, 'warn');
        }
      }
      if (conflicts.length) {
        ctx.log(
          `⚠️ 有 ${conflicts.length} 个域名在非受管区已存在，hosts 可能仍走旧行，建议手动清理：` +
            conflicts.slice(0, 6).map((item) => `${item.domain}(${item.ip})`).join(', '),
          'warn',
        );
      }
      apply = {
        ip: best.ip,
        domainCount: domainList.length,
        targets,
        skipped: skipped.length,
        conflicts: conflicts.length,
        local: localApplied,
        fingerprint,
      };
      setLastApply(apply);

      if (!localApplied) {
        ctx.log('ℹ️ 当前只写片段文件：宿主机应用后如需让客户端重连，可执行 curl -X POST /api/reload');
      } else {
        const actions = await reloadAfterApply({
          settings,
          ctx,
          changed: previousFingerprint !== fingerprint,
        });
        const st = getState();
        st.lastReload = {
          at: new Date().toISOString(),
          changed: previousFingerprint !== fingerprint,
          actions,
        };
        saveState();
      }
    }
  }

  const stats = getState().domains;
  pushHistory({
    at: new Date().toISOString(),
    ip: best.ip,
    latency: best.latency ?? null,
    speed: best.speed ?? null,
    domainCount: domainList.length,
    skipped: skipped.length,
    trackerCount: stats.filter((entry) => entry.source === 'tracker').length,
    speedTested: Boolean(flags.speedTest),
  });

  if (apply) ctx.log(`🎉 流程完成：${best.ip} 已对应 ${apply.domainCount} 个域名`);
  else ctx.log('🎉 流程完成（未写入 hosts）');

  return {
    ip: best.ip,
    latency: best.latency ?? null,
    speed: best.speed ?? null,
    domainCount: domainList.length,
    skipped: skipped.length,
    applied: Boolean(apply),
  };
}