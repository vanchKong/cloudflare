import http from 'node:http';

const SOCKET = process.env.DOCKER_SOCKET || '/var/run/docker.sock';

function dockerRequest(path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: SOCKET, path, method, timeout: 15000, headers: { Host: 'docker' } },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('Docker 接口超时')));
    req.on('error', reject);
    req.end();
  });
}

export async function dockerAvailable() {
  try {
    const res = await dockerRequest('/_ping');
    return res.status === 200;
  } catch {
    return false;
  }
}

export async function listContainers() {
  const res = await dockerRequest('/containers/json?all=1');
  if (res.status !== 200) throw new Error(`读取容器列表失败（HTTP ${res.status}）`);
  let parsed;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    throw new Error('Docker 返回非 JSON 数据');
  }
  return parsed.map((item) => ({
    name: String(item.Names?.[0] ?? '').replace(/^\//, ''),
    image: item.Image,
    state: item.State,
  }));
}

export async function restartContainer(name) {
  const target = encodeURIComponent(String(name).replace(/^\//, ''));
  const res = await dockerRequest(`/containers/${target}/restart?t=10`, 'POST');
  if (res.status === 204 || res.status === 200) return true;
  if (res.status === 404) throw new Error(`容器不存在：${name}`);
  throw new Error(`重启失败（HTTP ${res.status}）：${res.body.slice(0, 160)}`);
}