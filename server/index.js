import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleApi, sendApiError } from './api.js';
import { APPLY_SCRIPT_FILE, HOSTS_FILE, ensureApplyScript } from './hosts.js';
import { jobs } from './job.js';
import { startScheduler } from './scheduler.js';
import { DATA_DIR, OUT_DIR, ensureDataDirs, loadStore } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '..', 'web');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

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
  const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  try {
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
    console.error(`❌ 监听 ${HOST}:${PORT} 失败：端口已被占用，请修改 PORT 或停止占用该端口的进程`);
  } else {
    console.error(`❌ 监听 ${HOST}:${PORT} 失败：${error.message}`);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const writable = checkHostsWritable();
  const address = server.address();
  const shown = typeof address === 'object' && address ? `${address.address}:${address.port}` : `${HOST}:${PORT}`;
  console.log('');
  console.log('  Cloudflare 优选控制台已启动');
  console.log(`  ▸ 监听地址   ${shown}`);
  console.log(`  ▸ 访问地址   http://localhost:${PORT}`);
  console.log(`  ▸ 数据目录   ${DATA_DIR}`);
  console.log(`  ▸ 产物目录   ${OUT_DIR}`);
  console.log(`  ▸ hosts 文件 ${HOSTS_FILE}${writable ? '（可写）' : '（不可写，仅输出片段文件）'}`);
  console.log(`  ▸ 应用脚本   ${APPLY_SCRIPT_FILE}`);
  console.log('');
});

function shutdown(signal) {
  console.log(`\n收到 ${signal}，正在退出…`);
  jobs.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));