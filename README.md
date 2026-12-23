# cloudflare 优选正确姿势！！！

> 作者：端端/Gotchaaa，转载请标明作者，感谢！
>
> 感谢 [CloudflareSpeedTest](https://github.com/XIU2/CloudflareSpeedTest) 提供的思路与早期实现。

## 一、Docker + Web 控制台

`cfst.sh` 的全部能力已重做成可 Docker 部署、带 Web 界面的工程；`CloudflareST` 二进制由自研测速引擎替代（纯 Node，无需下载外部二进制，也不依赖 `jq` / `curl` / `openssl`）。

### 功能总览

| 模块 | 能力 |
| --- | --- |
| 域名来源 | qB / TR 自动采集 tracker（按域名聚合，过滤 `udp://`、纯 IP、`[DHT]`）；手动输入后自动检测 |
| 托管检测 | 公共 DNS 解析真实 IP（绕过本地 hosts）→ 直连读 `server` 头；配置了代理时，直连失败再走代理一次 |
| 增量复查 | 检测结果有效期（默认 24h）；每轮只测「新增 + 过期」域名，与上次是否 CF 无关 |
| 优选测速 | 官方网段加权取样 → TCP 握手延迟 → HTTP TTFB → 真实下载测速，按 MB/s 排序 |
| hosts 写入 | 只替换受管区块，域名去重排序，附冲突检查；原子写保留 inode |
| 写入后动作 | 受管区块内容变化时，qB/TR 走 API 重新汇报（不重启），MP/IYUU 重启容器 |
| 调度与观测 | 定时任务、启动即跑、SSE 实时日志、历史记录、单域名重检 |
| 域名删除 | 只移除当前记录，不做永久屏蔽；下次采集到会重新加入并重新检测 |

数据流：

```
qB / TR tracker ─┐
手动输入域名 ────┼→ 域名去重 → 托管检测（公共 DNS → 直连，失败可选代理）→ 命中 CF
                 │                                                    ↓
Cloudflare 网段 → 测速 → 最优 IP ──────────────────────────────→ 写受管区块 → 宿主机 hosts → 按需重连客户端
```

### 部署（docker compose）

```yaml
services:
  cfst-opt:
    build: .
    container_name: cfst-opt
    restart: unless-stopped
    network_mode: host
    environment:
      - TZ=Asia/Shanghai
      - PORT=8080
      - DATA_DIR=/data
      - HOSTS_FILE=/hosts
      - DOCKER_SOCKET=/var/run/docker.sock
    volumes:
      - ./data:/data
      - /etc/hosts:/hosts
      - /var/run/docker.sock:/var/run/docker.sock
```

```bash
docker compose up -d --build
# 打开 http://<机器IP>:8080
```

首次使用：

1. **设置 → 下载器**：填 qBittorrent / Transmission 地址与账号，点「测试连接」。
2. **托管判定与写入**：勾上「同时写入本机 hosts」（容器直接维护宿主机 hosts 的受管区块）。
3. **写入后动作**：按需填 qB / TR / MoviePilot / IYUU 的容器名（留空则不处理）。
4. 概览 → 勾选 tracker 采集 / 测速 / 检测 / 写入 → 开始执行；之后可开定时任务。

`network_mode: host` 的取舍：测速结果就是宿主机真实网络（推荐），但 `ports:` 不生效、直接占用宿主 `8080`，且仅 Linux 支持；不要把宿主 `/etc/hosts` 映射成容器自己的 `/etc/hosts`，必须挂到 `/host/hosts` 这类独立路径。

### 容器是怎么修改宿主机 hosts 的

容器把宿主 hosts 挂载为 `/host/hosts`，只维护带标记的**受管区块**：

```
# >>> cfst-opt:managed ip=104.19.145.162 domains=2 at=...
104.19.145.162 m-team.cc
104.19.145.162 ubits.club
# <<< cfst-opt:managed
```

保证与限制：

- 写入时读取现有 `/host/hosts`，**只删除旧受管区块并追加新区块**，你的其它记录一个字都不动；
- 区块内域名去重后排序，同一 IP + 域名不会重复；
- 「冲突检查」列出非受管区里已存在的同名域名（hosts 按先出现者生效），程序只提示，不替你删；
- 每次写入用新内容整体替换旧区块，不会出现重复区块，可反复执行；
- 容器需要以 root 运行（宿主 hosts 通常是 `root:root 644`）；SELinux 宿主机如报拒绝写入，给挂载加 `:z`；
- 宿主上用 vim / `sed -i` 保存会替换 inode 导致挂载失效（写入看似“丢失”），需要重启容器；程序自身用覆盖写保留 inode。

### 域名与检测规则

- **两个来源**：tracker 自动采集、手动输入（添加即自动检测）。
- **删除**：只移除记录，不影响已写入的 hosts；下次采集到同一域名会重新加入并重新检测。想让它立刻从 hosts 消失，删完再执行一次写入即可。只想暂时不处理，请用列表里的启用开关，而不是删除。
- **周期复查**：启用中的域名全部参与，不区分上次是否 CF；每轮仅检测从未检测或超过有效期的域名。实际复查节奏 ≈ max(检测有效期, 定时任务间隔)。
- **代理**（设置 → 检测代理，只填地址即生效）：作用是提高检测准确率——直连拿不到结果时再走一遍代理。留空则完全跳过这一步。
  - 代理只用于**检测**，不参与测速（测速必须直连才有意义）。
  - 代理路径由代理服务器解析域名并建立隧道，**不读本地 hosts**；因此无论是否 host 网络，代理检测的结果都不会因为 hosts 已写入优选 IP 而被污染。

### 写入后重连 / 重启容器

只有**受管区块**（优选 IP + 我们管理的域名集合）发生变化时才会动作，与你自有的 hosts 记录无关；判断发生在检测与写入全部完成之后。

| 目标 | auto（默认） | 说明 |
| --- | --- | --- |
| qBittorrent | `POST /api/v2/torrents/reannounce` | 不重启，仅让 tracker 重新汇报 |
| Transmission | RPC `torrent-reannounce` | 不重启 |
| MoviePilot / IYUU | 重启容器 | 无公开的重新解析接口 |

方式可改为 `restart`（一律重启）、`off`（完全不处理）。重启依赖 `docker.sock`；挂载它等于把 Docker 控制权交给容器，介意就关闭此功能。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | Web 端口 |
| `DATA_DIR` | `/data` | 配置、状态、产物所在目录 |
| `HOSTS_FILE` | `/etc/hosts` | 写入目标；挂载宿主 hosts 时设为 `/host/hosts` |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker API socket，用于重启容器 |

### 主要接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/overview` | 概览（最优 IP、统计、客户端状态、任务状态） |
| POST | `/api/run` | 一键流程（`flags` + `test` + `full`） |
| POST | `/api/test` | 只测速 |
| POST | `/api/trackers/sync` | 从 qBittorrent / Transmission 采集 tracker |
| POST | `/api/clients/test` | 下载器连通性测试 |
| POST | `/api/domains/check` | 托管检测（给定域名或全部启用域名） |
| GET/POST/DELETE/PATCH | `/api/domains` | 域名增删改查 |
| GET | `/api/hosts/preview` | 受管区块、合并预览与冲突列表 |
| POST | `/api/hosts/apply` | 落地（`file` / `local` / `both`） |
| POST | `/api/reload` | 手动触发重连/重启 |
| GET | `/api/docker/containers` | 列出容器（用于填写容器名） |
| GET/PUT | `/api/settings` | 读取 / 保存设置 |
| GET | `/api/job/stream` | SSE 任务与日志流 |

### 常见问题

- **检测结果全是「未知」？** 先确认能直连 443；Clash 等 fake-ip 环境会自动跳过 `198.18.x.x` 保留地址改用系统 DNS，仍失败再配置代理。
- **每次都要重启容器吗？** 不需要。只有受管区块变化时才动作，且 qB/TR 默认只重新汇报。
- **Web 暴露在公网安全吗？** 没有鉴权，host 网络下直接用宿主端口，请用防火墙限制来源或只在内网访问。
- **配置和记录在哪？** 全在 `/data`：`settings.json`、`state.json`、`output/`。备份该目录即可迁移。

> 早期基于 `cfst.sh` 的教程已从本文移除，避免与上面的 Docker 方案冲突；如需查阅可从 git 历史恢复，新部署请只按本文操作。