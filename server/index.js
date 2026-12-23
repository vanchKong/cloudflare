import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleApi, sendApiError } from './api.js';
import { authEnabled, isAuthenticated } from './auth.js';
import { APPLY_SCRIPT_FILE, HOSTS_FILE, ensureApplyScript } from './hosts.js';
import { jobs } from './job.js';
import { startScheduler } from './scheduler.js';
import { DATA_DIR, OUT_DIR, ensureDataDirs, loadStore } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..', 'web');
const PORT = Number(process.env.PORT || 8080);
// 不指定 HOST 时由 Node 监听双栈（IPv4 + IPv6）。
// 之前显式绑 0.0.0.0 只接受 IPv4，DDNS 域名解析出 AAAA 记录时手机等 IPv6 客户端会连不上。
const HOST = String(process.env.HOST ?? '').trim();
const LISTEN_LABEL = HOST || '全部地址';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, url) {
  const alias = url.pathname === '/' ? '/index.html' : url.pathname === '/login' ? '/login.html' : url.pathname;
  const relative = decodeURIComponent(alias);
  const target = path.join(WEB_DIR, relative);
  if (!target.startsWith(WEB_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(target, (error, data) => {
    if (error) {
      if (relative !== '/index.html') {
        // 单页应用回退
        fs.readFile(path.join(WEB_DIR, 'index.html'), (fallbackError, fallback) => {
          if (fallbackError) {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }
          res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
          res.end(fallback);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const type = MIME[path.extname(target)] ?? 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const PUBLIC_PATHS = new Set([
  '/login',
  '/login.html',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/status',
  '/api/health',
]);
const PUBLIC_ASSET = /\.(css|js|svg|ico|png|woff2?)$/i;

function needsAuth(req, url) {
  if (!authEnabled()) return false;
  if (PUBLIC_PATHS.has(url.pathname) || PUBLIC_ASSET.test(url.pathname)) return false;
  return !isAuthenticated(req);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  try {
    if (needsAuth(req, url)) {
      if (url.pathname.startsWith('/api/')) {
        res.writeHead(401, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ error: '未登录或登录已过期', auth: true }));
      } else {
        res.writeHead(302, { Location: '/login' });
        res.end();
      }
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    serveStatic(req, res, url);
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    sendApiError(res, error);
  }
});

function checkHostsWritable() {
  try {
    fs.accessSync(HOSTS_FILE, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

loadStore();
ensureDataDirs();
ensureApplyScript();
startScheduler();

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`❌ 监听 ${LISTEN_LABEL}:${PORT} 失败：端口已被占用，请修改 PORT 或停止占用该端口的进程`);
  } else {
    console.error(`❌ 监听 ${LISTEN_LABEL}:${PORT} 失败：${error.message}`);
  }
  process.exit(1);
});

function describeListen() {
  const address = server.address();
  if (typeof address !== 'object' || !address) return `${LISTEN_LABEL}:${PORT}`;
  if (address.address === '::') return `[::]:${address.port}（同时接受 IPv4 与 IPv6）`;
  if (address.address === '0.0.0.0') return `0.0.0.0:${address.port}（仅 IPv4，如需 IPv6 请把 HOST 留空或设为 ::）`;
  return `${address.address}:${address.port}`;
}

function onListening() {
  const writable = checkHostsWritable();
  console.log('');
  console.log('  Cloudflare 优选控制台已启动');
  console.log(`  ▸ 监听地址   ${describeListen()}`);
  console.log(`  ▸ 访问地址   http://localhost:${PORT}`);
  console.log(`  ▸ 数据目录   ${DATA_DIR}`);
  console.log(`  ▸ 产物目录   ${OUT_DIR}`);
  console.log(`  ▸ hosts 文件 ${HOSTS_FILE}${writable ? '（可写）' : '（不可写，仅输出片段文件）'}`);
  console.log(`  ▸ 应用脚本   ${APPLY_SCRIPT_FILE}`);
  console.log(`  ▸ 访问密码   ${authEnabled() ? '已启用（WEB_PASSWORD）' : '未设置，公开访问'}`);
  console.log('');
}

if (HOST) server.listen(PORT, HOST, onListening);
else server.listen(PORT, onListening);

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在退出…`);
  jobs.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));