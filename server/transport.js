import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';

const UA = 'Mozilla/5.0 (compatible; cfst-opt/1.0; +https://github.com/vanchKong/cloudflare)';

const dnsCache = new Map();
const RESERVED_IP = /^(198\.1[89]\.|127\.|0\.|169\.254\.)/;

function isReserved(ip) {
  return RESERVED_IP.test(ip);
}

async function queryDns(host, servers, timeoutMs) {
  const resolver = new dns.promises.Resolver({
    timeout: Math.max(1000, Math.min(timeoutMs, 4000)),
    tries: 1,
  });
  if (servers.length) {
    try {
      resolver.setServers(servers);
    } catch (error) {
      throw new Error(`DNS 服务器配置无效：${error.message}`);
    }
  }
  const withTimeout = (promise) =>
    Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('DNS 解析超时')), timeoutMs)),
    ]);
  for (const method of ['resolve4', 'resolve6']) {
    const addresses = await withTimeout(resolver[method](host));
    if (addresses?.length) return addresses[0];
  }
  return null;
}

/**
 * 解析域名的真实地址，全程不读本地 /etc/hosts：
 * 1) 优先用配置的公共 DNS；
 * 2) 拿到留地址（如 Clash fake-ip 198.18.x.x）或失败时，改用系统 DNS 服务器再解析一次。
 */
export async function resolveHost(host, options = {}) {
  const servers = (Array.isArray(options.servers) ? options.servers : String(options.servers ?? '').split(/[\s,;]+/))
    .map((item) => String(item).trim())
    .filter(Boolean);
  const timeoutMs = options.timeoutMs ?? 4000;

  const key = `${servers.join(',')}|${host}`;
  const cached = dnsCache.get(key);
  if (cached && cached.expires > Date.now()) return cached;

  const errors = [];

  if (servers.length) {
    try {
      const address = await queryDns(host, servers, timeoutMs);
      if (address && !isReserved(address)) {
        const result = { address, source: 'custom-dns', expires: Date.now() + 5 * 60 * 1000 };
        dnsCache.set(key, result);
        return result;
      }
      if (address) errors.push(`自定义 DNS 返回保留地址 ${address}`);
    } catch (error) {
      errors.push(`自定义 DNS 解析失败：${error.message}`);
    }
  }

  try {
    const address = await queryDns(host, [], timeoutMs);
    if (address) {
      const result = { address, source: 'system-dns', expires: Date.now() + 5 * 60 * 1000 };
      dnsCache.set(key, result);
      return result;
    }
  } catch (error) {
    errors.push(`系统 DNS 解析失败：${error.message}`);
  }

  throw new Error(errors.join('；') || 'DNS 未解析到地址');
}

/**
 * 解析代理地址，支持 http://user:pass@host:port 与 socks5://host:port
 */
export function parseProxy(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const normalized = /^[a-z0-9]+:\/\//i.test(text) ? text : `http://${text}`;
  let url;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error(`代理地址格式不正确：${text}`);
  }
  const protocol = url.protocol.replace(':', '').toLowerCase();
  const kind = protocol === 'socks' ? 'socks5' : protocol;
  if (!['http', 'https', 'socks5'].includes(kind)) {
    throw new Error(`不支持的代理协议：${protocol}（仅支持 http / socks5）`);
  }
  return {
    kind,
    host: url.hostname,
    port: Number(url.port) || (kind === 'socks5' ? 1080 : 8080),
    username: decodeURIComponent(url.username || ''),
    password: decodeURIComponent(url.password || ''),
    display: `${kind}://${url.hostname}:${Number(url.port) || (kind === 'socks5' ? 1080 : 8080)}`,
  };
}

function connectSocket(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`连接 ${host}:${port} 超时`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitReadable(socket, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${label}超时`));
    }, timeoutMs);
    const onReadable = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`${label}连接被关闭`));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    function cleanup() {
      clearTimeout(timer);
      socket.off('readable', onReadable);
      socket.off('close', onClose);
      socket.off('error', onError);
    }
    socket.once('readable', onReadable);
    socket.once('close', onClose);
    socket.once('error', onError);
  });
}

async function readN(socket, size, timeoutMs, label) {
  const chunks = [];
  let need = size;
  while (need > 0) {
    const chunk = socket.read(need);
    if (chunk) {
      chunks.push(chunk);
      need -= chunk.length;
      continue;
    }
    await waitReadable(socket, timeoutMs, label);
  }
  return Buffer.concat(chunks);
}

async function httpConnect(proxy, host, port, timeoutMs) {
  const socket = await connectSocket(proxy.host, proxy.port, timeoutMs);
  const lines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
  if (proxy.username || proxy.password) {
    const token = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);

  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => finish(new Error('代理 CONNECT 超时')), timeoutMs);
    const onData = (chunk) => {
      buffer += chunk.toString('latin1');
      const index = buffer.indexOf('\r\n\r\n');
      if (index === -1) {
        if (buffer.length > 16 * 1024) finish(new Error('代理响应头过大'));
        return;
      }
      const statusLine = buffer.split('\r\n')[0];
      const status = Number(statusLine.split(' ')[1]);
      if (status !== 200) {
        finish(new Error(`代理拒绝连接：${statusLine}`));
        return;
      }
      finish(null);
    };
    const onError = (error) => finish(error);
    function finish(error) {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      if (error) {
        socket.destroy();
        reject(error);
      } else {
        resolve(socket);
      }
    }
    socket.on('data', onData);
    socket.once('error', onError);
  });
}

async function socksConnect(proxy, host, port, timeoutMs) {
  const socket = await connectSocket(proxy.host, proxy.port, timeoutMs);
  const label = 'SOCKS5 握手';
  try {
    const methods = proxy.username ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
    const [version, method] = await readN(socket, 2, timeoutMs, label);
    if (version !== 0x05) throw new Error('SOCKS5 版本不匹配');
    if (method === 0xff) throw new Error('SOCKS5 代理不接受可用的认证方式');

    if (method === 0x02) {
      const user = Buffer.from(proxy.username);
      const pass = Buffer.from(proxy.password);
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const [, status] = await readN(socket, 2, timeoutMs, label);
      if (status !== 0x00) throw new Error('SOCKS5 认证失败');
    }

    const hostBuffer = Buffer.from(host);
    const portBuffer = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuffer.length]), hostBuffer, portBuffer]));

    const [replyVersion, code, , addressType] = await readN(socket, 4, timeoutMs, label);
    if (replyVersion !== 0x05) throw new Error('SOCKS5 响应版本不匹配');
    if (code !== 0x00) throw new Error(`SOCKS5 连接失败（code=${code}）`);
    if (addressType === 0x01) await readN(socket, 4, timeoutMs, label);
    else if (addressType === 0x03) {
      const [length] = await readN(socket, 1, timeoutMs, label);
      await readN(socket, length, timeoutMs, label);
    } else if (addressType === 0x04) await readN(socket, 16, timeoutMs, label);
    await readN(socket, 2, timeoutMs, label);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export function openTunnel(proxy, host, port, timeoutMs) {
  return proxy.kind === 'socks5'
    ? socksConnect(proxy, host, port, timeoutMs)
    : httpConnect(proxy, host, port, timeoutMs);
}

function decodeBody(buffer, headers) {
  const encoding = String(headers['content-encoding'] ?? '').toLowerCase();
  try {
    if (encoding.includes('gzip')) return zlib.gunzipSync(buffer);
    if (encoding.includes('deflate')) return zlib.inflateSync(buffer);
  } catch {
    return buffer;
  }
  return buffer;
}

function decodeChunked(buffer) {
  const chunks = [];
  let offset = 0;
  while (offset < buffer.length) {
    const lineEnd = buffer.indexOf('\r\n', offset);
    if (lineEnd === -1) break;
    const sizeText = buffer.subarray(offset, lineEnd).toString('latin1').split(';')[0].trim();
    const size = parseInt(sizeText, 16);
    if (!Number.isFinite(size) || size === 0) break;
    const start = lineEnd + 2;
    chunks.push(buffer.subarray(start, start + size));
    offset = start + size + 2;
  }
  return Buffer.concat(chunks);
}

function parseHead(text) {
  const lines = text.split('\r\n');
  const status = Number(lines[0]?.split(' ')[1] ?? 0);
  const headers = {};
  for (const line of lines.slice(1)) {
    const index = line.indexOf(':');
    if (index === -1) continue;
    const key = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  return { status, headers };
}

/**
 * 通过直连或代理发起一次 HTTPS 请求。
 * onlyHeaders=true 时读取响应头即返回（用于托管检测）。
 */
export async function httpsRequest(options) {
  const {
    host,
    port = 443,
    path = '/',
    method = 'GET',
    headers = {},
    proxy = null,
    timeoutMs = 8000,
    onlyHeaders = false,
    address = null,
  } = options;

  let socket;
  if (proxy) {
    const tunnel = await openTunnel(proxy, host, port, timeoutMs);
    socket = tls.connect({ socket: tunnel, servername: host, ALPNProtocols: ['http/1.1'] });
    socket.setTimeout(timeoutMs);
    await new Promise((resolve, reject) => {
      socket.once('secureConnect', resolve);
      socket.once('error', reject);
      socket.once('timeout', () => reject(new Error('TLS 握手超时')));
    });
  } else {
    socket = tls.connect({ host: address ?? host, port, servername: host, ALPNProtocols: ['http/1.1'] });
    socket.setTimeout(timeoutMs);
    await new Promise((resolve, reject) => {
      socket.once('secureConnect', resolve);
      socket.once('error', reject);
      socket.once('timeout', () => reject(new Error('TLS 握手超时')));
    });
  }

  const requestHeaders = {
    Host: host,
    'User-Agent': UA,
    Accept: '*/*',
    'Accept-Encoding': 'identity',
    Connection: 'close',
    ...headers,
  };
  const head = [`${method} ${path} HTTP/1.1`];
  for (const [key, value] of Object.entries(requestHeaders)) head.push(`${key}: ${value}`);
  socket.write(`${head.join('\r\n')}\r\n\r\n`);

  const raw = await new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => finish(new Error('读取响应超时')), timeoutMs);

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (onlyHeaders) {
        const index = buffer.indexOf('\r\n\r\n');
        if (index !== -1) finish(null, buffer.subarray(0, index));
      }
    };
    const onEnd = () => finish(null, buffer);
    const onError = (error) => finish(error);

    function finish(error, data) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      socket.off('error', onError);
      socket.destroy();
      if (error) reject(error);
      else resolve(data);
    }

    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    socket.once('error', onError);
  });

  const headerEnd = raw.indexOf('\r\n\r\n');
  if (onlyHeaders) {
    const { status, headers: parsed } = parseHead(raw.toString('latin1'));
    return { status, headers: parsed, body: '' };
  }

  const { status, headers: parsed } = parseHead(raw.subarray(0, headerEnd).toString('latin1'));
  let body = raw.subarray(headerEnd + 4);
  if (String(parsed['transfer-encoding'] ?? '').toLowerCase().includes('chunked')) {
    body = decodeChunked(body);
  }
  return { status, headers: parsed, body: decodeBody(body, parsed).toString('utf8') };
}