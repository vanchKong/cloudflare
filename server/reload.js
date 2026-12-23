import { reconnectQbittorrent, reconnectTransmission } from './clients.js';
import { restartContainer } from './docker.js';

const RECONNECTORS = {
  qbittorrent: reconnectQbittorrent,
  transmission: reconnectTransmission,
};

/**
 * hosts 内容变化后让客户端重新解析域名：
 * - auto（默认）：qB / TR 优先走 API 重新汇报 tracker，失败或无配置时重启容器；
 *   MoviePilot / IYUU 没有公开的「重新解析」接口，只能重启容器。
 * - restart：一律重启配置了容器名的服务。
 * - off：什么都不做。
 */
export async function reloadAfterApply({ settings, ctx, changed }) {
  const config = settings.reload ?? {};
  if (!changed) {
    ctx.log('🔁 受管区块内容与上次一致（不比较你自有的 hosts 记录），跳过容器动作');
    return [];
  }
  if (config.enabled === false || config.mode === 'off') return [];

  const mode = config.mode ?? 'auto';
  const containers = config.containers ?? {};
  const actions = [];

  for (const key of ['qbittorrent', 'transmission']) {
    const clientConfig = settings.clients?.[key];
    const container = containers[key];

    if (mode !== 'restart' && clientConfig?.enabled) {
      try {
        await RECONNECTORS[key](clientConfig);
        ctx.log(`🔁 ${key}：已通过 API 触发 tracker 重新汇报（无需重启）`);
        actions.push({ target: key, action: 'reannounce', ok: true });
        continue;
      } catch (error) {
        ctx.log(`⚠️ ${key} API 重连失败（${error.message}），尝试重启容器`, 'warn');
      }
    }

    if (!container) continue;
    try {
      await restartContainer(container);
      ctx.log(`🔄 已重启容器：${container}`);
      actions.push({ target: container, action: 'restart', ok: true });
    } catch (error) {
      ctx.log(`⚠️ 重启容器 ${container} 失败：${error.message}`, 'warn');
      actions.push({ target: container, action: 'restart', ok: false, error: error.message });
    }
  }

  for (const key of ['moviepilot', 'iyuu']) {
    const container = containers[key];
    if (!container) continue;
    try {
      await restartContainer(container);
      ctx.log(`🔄 已重启容器：${container}`);
      actions.push({ target: container, action: 'restart', ok: true });
    } catch (error) {
      ctx.log(`⚠️ 重启容器 ${container} 失败：${error.message}`, 'warn');
      actions.push({ target: container, action: 'restart', ok: false, error: error.message });
    }
  }

  if (!actions.length) ctx.log('ℹ️ 未配置需要重连/重启的容器，跳过');
  return actions;
}