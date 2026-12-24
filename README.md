# cloudflare 优选正确姿势！！！

> 作者：端端/Gotchaaa，转载请标明作者，感谢！

## 一、Docker + Web 控制台

`cfst.sh` 的全部能力已重做成可 Docker 部署、带 Web 界面的工程；`CloudflareST` 二进制由自研测速引擎替代（纯 Node，无需下载外部二进制，也不依赖 `jq` / `curl` / `openssl`）。

### 功能总览

| 模块 | 能力 |
| --- | --- |
| 访问控制 | 设置 `WEB_PASSWORD` 后启用密码登录（会话 Cookie，7 天有效），留空则公开访问 |
| 域名来源 | qB / TR 自动采集 tracker（按域名聚合，收 udp/http/https，过滤纯 IP、`[DHT]`）；手动输入后自动检测 |
| 托管检测 | 公共 DNS 解析真实 IP（绕过本地 hosts）→ 落在 CF 官方网段直接判定托管；不在网段的读 `server` 头，仍无结论时额外用一条带 passkey 的 tracker 地址复测，失败可选代理 |
| 任务 | 全量采集（手动）/ 增量扫描（只有定时开关）/ 检测托管状态与重新测速（定时开关 + 手动执行）；同一个按钮运行中变「停止」，定时任务另标「定时运行中」 |
| 优选测速 | 官方网段加权取样 → TCP 握手延迟 → HTTP TTFB → 真实下载测速，带总时长预算 |
| hosts 写入 | 任务结束自动写入，只替换受管区块，域名去重排序，附冲突检查 |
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
    # 预构建镜像，自动包含 amd64 / arm64
    image: ghcr.io/vanchkong/cloudflare:latest
    # image: ghcr.nju.edu.cn/vanchkong/cloudflare:latest # 国内镜像
    # 需要本地源码构建时取消注释：
    # build:
    #   context: .
    container_name: cfst-opt
    restart: unless-stopped
    network_mode: host
    environment:
      - TZ=Asia/Shanghai
      - PORT=9101
      - DATA_DIR=/data
      - HOSTS_FILE=/hosts
      - DOCKER_SOCKET=/var/run/docker.sock
      # Web 访问密码：留空或删除该行则不校验
      - WEB_PASSWORD=${WEB_PASSWORD:-}
    volumes:
      - ./data:/data
      - /etc/hosts:/hosts
      - /var/run/docker.sock:/var/run/docker.sock
```

```bash
docker compose pull          # 拉取对应架构的镜像（amd64/arm64 自动匹配）
docker compose up -d
# 打开 http://<机器IP>:9101
```

镜像由 GitHub Actions 自动构建发布：

- `main` 分支推送 → `latest` + `main` + `sha-xxxx`
- 打 `v*` 标签（如 `v1.2.0`）→ 额外生成 `1.2.0`、`1.2`
- 多架构：`linux/amd64`、`linux/arm64`（QEMU + buildx，带 gha 层缓存）
- 想用本地源码构建：`docker compose build --build-arg NODE_IMAGE=docker.m.daocloud.io/library/node:22-alpine`

> 如果 Packages 页面显示 private，在 GitHub 仓库 → Packages → 该镜像 → Settings 里改为 Public；或部署前先 `docker login ghcr.io`。

首次使用：

1. **设置 → 下载器**：填 qBittorrent / Transmission 地址与账号，点「测试连接」。
2. **写入后动作**：按需填 qB / TR / MoviePilot / IYUU 的容器名（留空则不处理）。
3. **概览 → 全量采集**：首次使用先跑这一次，把 tracker 域名取回并检测全部域名；成功后会自动打开「增量扫描」定时监测，之后无需再手动开启。
4. 之后日常交给增量定时监测即可；只有域名大批量变更或需要整体重测时再手动跑全量（有确认提示，跑过之后不建议重复运行）。

任务结束会自动写入宿主机 hosts，不需要再手动点写入。页面支持 hash 直达：`#/overview`、`#/test`、`#/domains`、`#/hosts`、`#/settings`。

`network_mode: host` 的取舍：测速结果就是宿主机真实网络（推荐），但 `ports:` 不生效、直接占用宿主 `9101`，且仅 Linux 支持；不要把宿主 `/etc/hosts` 映射成容器自己的 `/etc/hosts`，必须挂到 `/hosts` 这类独立路径。

### 容器是怎么修改宿主机 hosts 的

容器把宿主 hosts 挂载为 `/hosts`，只维护带标记的**受管区块**：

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

- **两个来源**：tracker 自动采集、手动输入（添加即自动检测）。采集会收 `http://` / `https://` / `udp://` 的 tracker 域名，纯 IP、`[DHT]`、`[LSD]` 等没有域名的主机会被忽略。
- **删除**：只移除记录，不影响已写入的 hosts；下次采集到同一域名会重新加入并重新检测。想让它立刻从 hosts 消失，删完再执行一次写入即可。只想暂时不处理，请用列表里的启用开关，而不是删除。
- **三个定时任务**（频率与时刻直接在概览对应卡片上改，改完即保存）：
  - **增量扫描**：默认**每日 04:00**，只有「开启定时 / 停止定时」一个按钮，没有手动执行；开启后采集新 tracker、只检测从未检测过的域名并写 hosts；
  - **检测托管状态**：默认**每月 1 号 04:00**，除了定时开关还有「执行」按钮（运行中变「停止」），定时执行时把列表内全部域名重新检测一遍，只更新结果、不采集、不测速、不写 hosts；
  - **重新测速**：默认**每月 1 号 04:00**，同样有定时开关 + 手动执行；定时执行只重新测速并重写 hosts，不重新检测域名；
  - 频率支持 每日 / 每周（选星期几）/ 每月（选几号，1-28），再选小时与分钟；关闭后重启仍保持关闭，开启的则按上次运行时间继续推算下次。
  - 全量采集没有定时任务，只在需要整体重建时手动点（会先弹确认）。任意一次全量/增量成功跑通后，若增量定时未开启会自动开启。
- **托管判定**：公共 DNS 解析出的 IP 落在 Cloudflare 官方网段即判定为 CF 托管——只跑 UDP 的 tracker 域名不一定开放 443，靠这个方式才不会漏判。顺序固定为：① DNS 网段 → ② 直连请求 `/` 读 `server` 头 → ③ 仍无结论时从该域名的 tracker 地址池里**随机取一条带 passkey 的全链接直连复测**（每个域名最多保留 20 条候选，每次重测重新随机）→ ④ ③ 也失败时用**同一条路径走代理再测一次**。全量采集、增量扫描、定时/手动检测都会走这套流程，只有「未知」的域名才会多跑后两步；地址池里只有 `udp://` 时无法复测，没配代理时跳过第 ④ 步。
- **手动指定类型**：域名列表的「指定」列可把单个域名固定为 `CF` / `非 CF` / `未检测`，默认「自动」跟随检测结果；手动指定优先于自动检测，重新检测也不会被覆盖。
- **写入范围**：固定为「确认托管在 CF」或「手动指定为 CF」的启用域名，不再提供其它判定模式。
- **手动检测**：概览的「检测托管状态」和定时检测都会重测列表内全部域名（含已禁用），只更新检测结果，不写 hosts。
- **代理**（设置 → 检测代理，只填地址即生效）：作用是提高检测准确率——直连拿不到结果时再走一遍代理。留空则完全跳过这一步。
  - 代理只用于**检测**，不参与测速（测速必须直连才有意义）。
  - 代理路径由代理服务器解析域名并建立隧道，**不读本地 hosts**；因此无论是否 host 网络，代理检测的结果都不会因为 hosts 已写入优选 IP 而被污染。
- **下载器地址**：host 网络下填 `http://127.0.0.1:<宿主映射端口>`，不要填容器名。TR 会自动探测 `/transmission/rpc`、`/rpc` 等路径；qB 按官方 WebUI API 只做一次标准登录，失败会直接给出原因（密码错 / 被封禁 / 端口填成了 TR），不会反复重试。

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
| `HOST` | 空 | 留空即双栈监听（IPv4 + IPv6），兼容只解析出 AAAA 的 DDNS 域名；只有需要限定网卡时才填，如 `127.0.0.1` |
| `DATA_DIR` | `/data` | 配置、状态、产物所在目录 |
| `HOSTS_FILE` | `/etc/hosts` | 写入目标；挂载宿主 hosts 时设为 `/host/hosts` |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Docker API socket，用于重启容器 |
| `WEB_PASSWORD` | 空 | Web 访问密码；留空则不做校验（内网使用可留空） |

### 主要接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/auth/login` | 密码登录（`WEB_PASSWORD`），成功后写会话 Cookie |
| POST | `/api/auth/logout` | 退出登录 |
| GET | `/api/auth/status` | 是否启用鉴权 / 当前是否已登录 |
| GET | `/api/overview` | 概览（最优 IP、统计、客户端状态、任务状态） |
| POST | `/api/run` | 任务（`task` + `mode` + `flags` + `test`） |
| POST | `/api/test` | 只测速 |
| POST | `/api/trackers/sync` | 只采集 tracker（界面已并入全量采集，接口保留给脚本调用） |
| POST | `/api/clients/test` | 下载器连通性测试 |
| POST | `/api/domains/check` | 托管检测（给定域名或全部启用域名） |
| GET/POST/DELETE/PATCH | `/api/domains` | 域名增删改查（PATCH 支持 `enabled` 与 `manual`：`cf` / `non-cf` / `unknown` / `null`） |
| GET | `/api/hosts/preview` | 受管区块、合并预览与冲突列表 |
| POST | `/api/hosts/apply` | 落地（`file` / `local` / `both`） |
| POST | `/api/reload` | 手动触发重连/重启 |
| GET | `/api/docker/containers` | 列出容器（用于填写容器名） |
| GET/PUT | `/api/settings` | 读取 / 保存设置 |
| GET | `/api/job/stream` | SSE 任务与日志流 |

### 常见问题

- **qB 测试报 401 / 用户名不能为空 / 登录返回 HTTP 204？** 按 qB 版本区分：`401` 在 5.1+ 就是**账号或密码不对**（5.0 用 `200` + `Fails.`），用户名必填（默认 `admin`）；`用户名不能为空` 一般说明请求体没被 qB 读到（本程序已固定带 `Content-Length`，qB 不认 chunked）；`HTTP 204` 其实是 **5.1+ 的登录成功**（成功且无返回体统一 204，会话在 Set-Cookie），装上本版本即视为成功。另外 qB 的 Host 校验要求 Host 与其监听地址一致，所以地址写 `localhost`/域名可能被拒——程序会把解析到内网的主机名自动换成 IP；仍失败就填 qB 机器 IP（同机 `http://127.0.0.1:9092`）并检查 qB「Web 界面 → 安全」里的 Host header 校验与域名白名单。Cookie 同时兼容 4.x 的 `SID` 与 5.x 的 `QBT_SID_<端口>`。
- **手机能用域名访问别的服务，却打不开本控制台？** 本服务默认双栈监听（`[::]`，同时接受 IPv4 / IPv6），已不再只绑 IPv4；仍打不开时按顺序查：① DDNS 域名是否有 AAAA 记录，而路由器只做了 IPv4 端口转发（补 IPv6 防火墙放行）；② 域名在 Cloudflare 是**橙色云代理**时只会代理固定端口（HTTP：80/8080/8880/2052/2082/2086/2095，HTTPS：443/2053/2083/2087/2096/8443），`9101` 不在其中，需改成灰色云（仅 DNS）或换 `PORT`；③ 宿主机防火墙是否放行该端口。
- **检测结果全是「未知」？** 先确认能直连 443；Clash 等 fake-ip 环境会自动跳过 `198.18.x.x` 保留地址改用系统 DNS，仍失败再配置代理。
- **每次都要重启容器吗？** 不需要。只有受管区块变化时才动作，且 qB/TR 默认只重新汇报。
- **Web 暴露在公网安全吗？** 设置 `WEB_PASSWORD` 后所有页面与接口都需要登录（`/login` 除外），仍建议配合防火墙限制来源；留空时是完全没有鉴权的。
- **配置和记录在哪？** 全在 `/data`：`settings.json`、`state.json`、`output/`。备份该目录即可迁移。

> 早期基于 `cfst.sh` 的教程已从本文移除，避免与上面的 Docker 方案冲突；如需查阅可从 git 历史恢复，新部署请只按本文操作。