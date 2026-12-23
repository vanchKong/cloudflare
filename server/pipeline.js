import crypto from 'node:crypto';

import { buildProbes, checkDomains } from './cfcheck.js';
import { syncEnabledTrackers } from './clients.js';
import { HOSTS_FILE, applyToHostsFile, dedupeDomains, findConflicts, writeOutputs } from './hosts.js';
import { reloadAfterApply } from './reload.js';
import { runSpeedTest } from './speedtest.js';
import {
  applyCheckResults,
  effectiveCf,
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
 * 写入范围固定为「确认托管在 CF」或「手动指定为 CF」的启用域名，
 * 不再提供其它判定模式。
 */
export function selectDomains(domains) {
  const included = [];
  const skipped = [];
  for (const entry of domains) {
    if (!entry.enabled) continue;
    (effectiveCf(entry) === true ? included : skipped).push(entry);
  }
  return { included, skipped };
}

export function currentSelection() {
  const state = getState();
  return { ...selectDomains(state.domains), ip: state.bestIp };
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
 * 只做托管检测：更新检测结果，不采集 tracker、不测速、不写 hosts。
 * 不传域名时检测列表内全部域名（含已禁用），供定时任务与概览按钮共用。
 */
export async function runDomainCheck(targets, ctx) {
  const settings = getSettings();
  const proxy = resolveProxy(settings);
  const state = getState();
  const list = targets?.length ? targets : state.domains.map((entry) => entry.domain);
  if (!list.length) {
    const error = new Error('没有可检测的域名');
    error.status = 400;
    throw error;
  }
  const entryMap = new Map(state.domains.map((entry) => [entry.domain, entry]));
  const probes = buildProbes(list.map((domain) => entryMap.get(domain) ?? { domain }));
  ctx.log(`🔎 托管检测：共 ${list.length} 个域名（含禁用），只更新检测结果`);
  const results = await checkDomains(
    list,
    { ...settings.cfCheck, proxy, checkFallback: Boolean(proxy), probes },
    ctx,
  );
  applyCheckResults(results);
  const cf = results.filter((item) => item.isCf === true).length;
  return { checked: results.length, cf };
}

/**
 * 完整流程：下载器 tracker 采集 → 测速 → 增量托管检测 → 生成并落地 hosts。
 */
export async function runPipeline(params, ctx) {
  const settings = getSettings();
  const flags = { ...settings.run, ...(params?.flags ?? {}) };
  const testOptions = { ...settings.test, ...(params?.test ?? {}) };
  const mode = params?.mode ?? (params?.forceCheck ? 'full' : 'incremental');
  const forceCheck = mode === 'full';
  const proxy = resolveProxy(settings);

  const flagText = [
    `tracker采集=${flags.syncTrackers ? '开' : '关'}`,
    `测速=${flags.speedTest ? '是' : '否'}`,
    `托管检测=${flags.checkCf ? (forceCheck ? '全量' : '仅新增') : '否'}`,
    '写入 hosts=自动',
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
      if (merged.total) {
        ctx.log(`🔗 采集完成：${merged.total} 个 tracker 域名（新增 ${merged.added}，清理 ${merged.removed}）`);
      } else {
        ctx.log('⚠️ 没有解析到任何 tracker 域名：确认下载器里已有种子，且种子 tracker 已生效', 'warn');
      }
    }
  }

  if (!getState().domains.length) {
    throw new Error('当前没有任何域名：请先执行「立即采集」从 qB/TR 取 tracker，或在「站点域名」手动添加');
  }

  let best = getState().best;
  const runTest = async () => {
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
  };

  if (flags.speedTest) {
    await runTest();
  } else if (!best?.ip) {
    ctx.log('🎯 当前没有可用优选 IP，先自动执行一次测速', 'warn');
    await runTest();
  }
  if (!best?.ip) throw new Error('当前没有可用优选 IP，请先执行测速获取');

  if (flags.checkCf) {
    const state = getState();
    const enabledDomains = state.domains.filter((entry) => entry.enabled);
    const targets = enabledDomains.filter((entry) => forceCheck || !entry.check?.checkedAt);
    const reused = enabledDomains.length - targets.length;
    ctx.log(
      `🔎 托管检测：${forceCheck ? '全量（忽略已有结果）' : '增量（只测从未检测过的域名）'}，` +
        `待检测 ${targets.length} 个，跳过已检测 ${reused} 个`,
    );
    if (targets.length) {
      const probes = buildProbes(targets);
      const probeCount = Object.keys(probes).length;
      if (probeCount) ctx.log(`🧷 ${probeCount} 个域名备有带 passkey 的 tracker 全链接，只有在 1、2 步都判不出来时才会各复测一次`);
      const results = await checkDomains(
        targets.map((entry) => entry.domain),
        { ...settings.cfCheck, proxy, checkFallback: Boolean(proxy), probes },
        ctx,
      );
      applyCheckResults(results);
    }
    if (forceCheck) {
      const st = getState();
      st.lastFullAt = new Date().toISOString();
      saveState();
    }
  } else {
    ctx.log('⏭️ 跳过托管检测，按已有检测结果筛选');
  }

  const { included, skipped } = selectDomains(getState().domains);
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
      ctx.log(`💾 已写入片段文件：${outputs.hostsFile} / ${outputs.listFile}`);
      try {
        applyToHostsFile(outputs.fragment);
        targets.push(`本机 ${HOSTS_FILE}`);
        localApplied = true;
        ctx.log(`💾 已写入 hosts：${HOSTS_FILE}`);
      } catch (error) {
        ctx.log(`⚠️ 写入 hosts 失败（${error.message}），片段文件仍可查看`, 'warn');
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