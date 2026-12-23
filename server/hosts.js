import fs from 'node:fs';
import path from 'node:path';

import { OUT_DIR } from './store.js';

export const BLOCK_BEGIN = '# >>> cfst-opt:managed';
export const BLOCK_END = '# <<< cfst-opt:managed';

export const HOSTS_FILE = process.env.HOSTS_FILE || '/etc/hosts';
export const OUTPUT_HOSTS_FILE = path.join(OUT_DIR, 'hosts');
export const OUTPUT_LIST_FILE = path.join(OUT_DIR, 'hosts.list');
export const APPLY_SCRIPT_FILE = path.join(OUT_DIR, 'apply-hosts.sh');

const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6_RE = /^[0-9a-f:]+$/i;

export function isValidIp(ip) {
  return IPV4_RE.test(ip) || (ip.includes(':') && IPV6_RE.test(ip));
}

/**
 * 生成带标记的 hosts 区块：只替换区块内的内容，不会动宿主机上其它记录。
 */
export function buildFragment(ip, domains, meta = {}) {
  if (!isValidIp(ip)) throw new Error(`优选 IP 无效：${ip}`);
  const unique = dedupeDomains(domains);
  const identity = `# >>> cfst-opt:managed ip=${ip} domains=${unique.length} at=${new Date().toISOString()}`;
  const lines = [identity];
  for (const domain of unique) lines.push(`${ip} ${domain}`);
  lines.push(BLOCK_END);
  return `${lines.join('\n')}\n`;
}

export function dedupeDomains(domains) {
  const seen = new Set();
  for (const item of Array.isArray(domains) ? domains : []) {
    const domain = String(item ?? '').trim().toLowerCase();
    if (domain) seen.add(domain);
  }
  return [...seen].sort();
}

export function buildPlainList(ip, domains) {
  return dedupeDomains(domains).map((domain) => `${ip} ${domain}`).join('\n') + '\n';
}

/**
 * 找出非受管区里已存在的同名域名（这些行会和我们写的记录冲突，hosts 实际按先出现者生效）。
 */
export function findConflicts(domains, hostsFile = HOSTS_FILE) {
  if (!fs.existsSync(hostsFile)) return [];
  const lines = stripManagedBlocks(fs.readFileSync(hostsFile, 'utf8'));
  const existing = new Map();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 2) continue;
    for (const name of parts.slice(1)) existing.set(name.toLowerCase(), parts[0]);
  }
  return dedupeDomains(domains)
    .filter((domain) => existing.has(domain))
    .map((domain) => ({ domain, ip: existing.get(domain) }));
}

function stripManagedBlocks(content) {
  const out = [];
  let skipping = false;
  for (const line of content.split('\n')) {
    if (line.startsWith(BLOCK_BEGIN)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line.startsWith(BLOCK_END)) skipping = false;
      continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1].trim() === '') out.pop();
  return out;
}

/**
 * 幂等写入本机 hosts（容器内 /etc/hosts，或 HOSTS_FILE 指定的挂载文件）。
 */
export function applyToHostsFile(fragment, hostsFile = HOSTS_FILE) {
  const existing = fs.existsSync(hostsFile) ? fs.readFileSync(hostsFile, 'utf8') : '';
  const base = stripManagedBlocks(existing);
  const content = `${base.join('\n')}\n\n${fragment}`;
  fs.writeFileSync(hostsFile, content);
  return hostsFile;
}

export function renderHostsPreview(fragment, hostsFile = HOSTS_FILE) {
  const existing = fs.existsSync(hostsFile) ? fs.readFileSync(hostsFile, 'utf8') : '';
  return `${stripManagedBlocks(existing).join('\n')}\n\n${fragment}`.trimStart();
}

const APPLY_SCRIPT = `#!/usr/bin/env bash
# 由 cfst-opt 生成：把容器内优选结果写入宿主机 /etc/hosts（幂等，仅替换受管区块）
#
# 方式一：从 Web 界面复制最新区块执行
#   curl -fsSL http://<容器地址>:8080/api/hosts/fragment | sudo bash /data/output/apply-hosts.sh
# 方式二：直接使用容器落盘文件（推荐配合 cron / systemd timer）
#   sudo bash /data/output/apply-hosts.sh < /data/output/hosts
# 方式三：指定其它 hosts 文件
#   HOSTS_FILE=/etc/hosts.bak bash /data/output/apply-hosts.sh < /data/output/hosts
set -euo pipefail

HOSTS_FILE="\${HOSTS_FILE:-/etc/hosts}"
BLOCK="$(cat)"

if [ -z "\${BLOCK// /}" ]; then
  echo "❌ 输入为空，已中止（未修改 \${HOSTS_FILE}）" >&2
  exit 1
fi

TMP="$(mktemp)"
awk '
  /^# >>> cfst-opt:managed/ { skip = 1; next }
  /^# <<< cfst-opt:managed/ { skip = 0; next }
  skip != 1 { print }
' "\${HOSTS_FILE}" | awk 'NF { lines[++n] = $0 } END { for (i = 1; i <= n; i++) print lines[i] }' > "\${TMP}"

printf '\\n%s\\n' "\${BLOCK}" >> "\${TMP}"
cat "\${TMP}" > "\${HOSTS_FILE}"
rm -f "\${TMP}"

COUNT=$(printf '%s\\n' "\${BLOCK}" | awk 'NF && $1 !~ /^#/' | wc -l | tr -d ' ')
echo "✅ 已更新 \${HOSTS_FILE}（\${COUNT} 条优选记录）"
`;

export function ensureApplyScript() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(APPLY_SCRIPT_FILE, APPLY_SCRIPT, { mode: 0o755 });
  return APPLY_SCRIPT_FILE;
}

/**
 * 落盘产物：带标记区块、纯记录列表、宿主机应用脚本。
 */
export function writeOutputs(ip, domains) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const fragment = buildFragment(ip, domains);
  fs.writeFileSync(OUTPUT_HOSTS_FILE, fragment);
  fs.writeFileSync(OUTPUT_LIST_FILE, buildPlainList(ip, domains));
  ensureApplyScript();
  return { fragment, hostsFile: OUTPUT_HOSTS_FILE, listFile: OUTPUT_LIST_FILE, scriptFile: APPLY_SCRIPT_FILE };
}