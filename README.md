# RouteBeacon

[![CI](https://github.com/sanlaurence/routebeacon/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/sanlaurence/routebeacon/actions/workflows/ci.yml)
[![Docker image](https://github.com/sanlaurence/routebeacon/actions/workflows/docker.yml/badge.svg?branch=main)](https://github.com/sanlaurence/routebeacon/actions/workflows/docker.yml)
[![GitHub Release](https://img.shields.io/github/v/release/sanlaurence/routebeacon)](https://github.com/sanlaurence/routebeacon/releases)

**自托管的出口路由管理 + HTTP/SOCKS5 代理网关。** 一个 Node.js 24 单进程服务，零 npm 依赖；自带 Web 控制台，帮你把多个上游代理（HTTP / SOCKS5）统一成一个可靠的本地出口，并看清流量走了哪条路。

> 当前版本：**v0.1.1**（[Release 说明](https://github.com/sanlaurence/routebeacon/releases/tag/v0.1.1) · [CHANGELOG.md](CHANGELOG.md)）。仓库地址 [github.com/sanlaurence/routebeacon](https://github.com/sanlaurence/routebeacon)，公开镜像 `ghcr.io/sanlaurence/routebeacon:latest` 已由 GitHub Actions 构建发布（`linux/amd64`、`linux/arm64`）。

---

## 项目定位

家庭实验室、小型办公或单机多网络环境里，常常同时存在多个出口（例如多路代理、不同网络的上游）。RouteBeacon 解决的问题是：

- 把多个**上游代理**统一成一组**固定的本地代理入口**（HTTP 8080、SOCKS5 1080），下游设备只需配置一次；
- 持续**主动探测**各出口健康状态，按优先级或最低延迟自动选路，故障时自动转移；
- 提供一个**自托管中文 Web 控制台**，管理上游、观察路由决策、连接明细、流量与事件。

它不做内容缓存、TLS 中间人解密或内容过滤，只做出口选择与 TCP 转发。

---

## 功能特性

- **HTTP 代理（默认 `:8080`）**：支持普通 HTTP 代理请求（绝对 URL 形式）转发，以及 `CONNECT` 隧道（HTTPS 及任意 TCP 目标）。
- **SOCKS5 代理（默认 `:1080`）**：支持无认证或用户名/密码认证（RFC 1929），仅 `CONNECT` 命令；目标支持 IPv4、IPv6 与域名。**不支持** `UDP ASSOCIATE`、`BIND`。
- **上游代理源**：类型支持 HTTP 与 SOCKS5，可带用户名/密码；内置的**直连**始终存在。
- **主动健康探测**：经各出口按固定间隔发起 HTTP/HTTPS 探测，`2xx`/`3xx` 视为成功；连续失败达到阈值下线，连续成功达到阈值恢复；会探测到真实出口（不只是本地端口连通）。
- **路由模式**：
  - `auto`：在健康的上游中按 `priority`（优先级）或 `lowest_latency`（最低延迟）选择，可按开关回退直连；建连失败自动尝试下一个候选。
  - `manual`：固定在指定出口（可以是某个上游，也可以是直连），不看健康状态、不自动转移。
- **管理控制台**：总览、代理源、连接明细、客户端、事件日志、系统设置；响应式布局，手机也能查看。
- **版本一目了然**：登录页、顶栏、侧栏、系统设置及浏览器标签页都会显示当前运行版本；后台轮询原地更新，不闪屏、不打断筛选输入。
- **可观测性**：探测历史、连接明细（目标、命中出口、状态、字节数、耗时）、客户端聚合、15m / 1h / 6h / 24h 统计、事件日志。
- **安全基线**：管理员密码 scrypt 哈希、Session Cookie（`HttpOnly`、`SameSite=Strict`）、写操作同源校验、登录失败限流、可选的入站代理鉴权。
- **持久化**：`node:sqlite` 单文件数据库（WAL）；数据默认在 `./data/routebeacon.db`（容器内 `/app/data`）。
- **零 npm 依赖**：只需要 Node.js 24，无需 `npm install`。

---

## 界面截图

> 截图目录为 `docs/screenshots/`（由项目维护者随版本提交；若某个文件缺失，请以实际界面为准）。

| 总览 | 登录 |
| --- | --- |
| ![总览](docs/screenshots/overview.png) | ![登录](docs/screenshots/login.png) |

| 代理源 | 连接明细 |
| --- | --- |
| ![代理源](docs/screenshots/upstreams.png) | ![连接明细](docs/screenshots/connections.png) |

| 客户端 | 系统设置 |
| --- | --- |
| ![客户端](docs/screenshots/clients.png) | ![系统设置](docs/screenshots/settings.png) |

| 手机端总览 |
| --- |
| ![手机端总览](docs/screenshots/mobile-overview.png) |

---

## 架构简图

```text
 客户端（curl / 浏览器 / 手机 / 设备）                  RouteBeacon（单进程，Node.js 24）                         出口
 ┌────────────────────┐  HTTP 代理 :8080   ┌──────────────────────────────────────────────────────┐
 │ 浏览器 / 系统代理    │──────────────────▶│ proxy-http.js     ┌──────────────┐                   │
 │ curl / CLI          │  SOCKS5 :1080      │ proxy-socks5.js ─▶│   router.js  │─▶ dialer.js ──────┼──▶ HTTP 上游代理（CONNECT）
 │ 手机 Wi-Fi 代理      │──────────────────▶│ （入站鉴权可选）   │ 健康 / 模式   │                   │     SOCKS5 上游代理
 └────────────────────┘                    └────────────────────┘  / 策略 / 故障 │                   │     直连（始终内置）
                                                                   │   转移    │                   │
 管理员浏览器 ── http://NAS_IP:8787 ──▶ server.js（管理 API + 静态控制台）       │                   │
                                             │                                  │                   │
                                             ▼                                  ▼                   │
                                       SQLite：DATA_DIR/routebeacon.db   probe.js（主动探测各出口）     │
                                                                           tracker.js / metrics.js    │
                                                                           （连接、流量、统计、事件）  │
                                                                                                  │
 └──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- 管理台（8787）与 HTTP 代理（8080）、SOCKS5 代理（1080）是**三个独立监听端口**，管理台不会被当作代理使用。
- 每个代理连接先由 `router.js` 解析出出口（某个上游或直连），再由 `dialer.js` 建立到上游/目标的 TCP 隧道，`relay.js` 负责双向转发、半关闭与空闲清理（默认空闲 300 秒断开）。

---

## 快速开始（本机 Node.js 24）

前置条件：**Node.js ≥ 24**（使用内置 `node:sqlite`，需 Node 24；实测开发环境为 Node v24.18.0）。无需安装任何 npm 依赖。

```sh
# 在仓库目录下
node src/index.js
# 或
npm start
```

首次启动后终端会打印监听地址、数据目录以及**初始管理员账号与密码**：

```text
RouteBeacon v0.1.1
管理控制台 : http://0.0.0.0:8787
HTTP 代理  : 0.0.0.0:8080
SOCKS5 代理: 0.0.0.0:1080
数据目录   : ./data
────────────────────────────────────────
初始管理员 : admin
初始密码   : <随机密码>
该密码只显示这一次。登录后请在「系统设置」中修改。
```

- 初始管理员用户名来自 `ADMIN_USERNAME`（默认 `admin`）；密码来自 `ADMIN_PASSWORD`。**如果未设置 `ADMIN_PASSWORD`，程序会生成一个 20 位随机密码并只在首次启动时打印一次。**
- 数据目录默认 `./data`（相对当前工作目录），首次启动会自动创建，其中 `routebeacon.db` 是持久化数据库。
- 若端口被占用会启动失败并打印 `[routebeacon] 启动失败：...`；用环境变量改端口即可（见「环境变量」）。
- 开发时可使用 `npm run dev`（`node --watch src/index.js`，文件变更自动重启）。

### 首次登录与初始化

1. 浏览器打开 `http://127.0.0.1:8787`（其他设备用 `http://NAS_IP:8787`），用上面的管理员账号登录。
2. 进入 **「系统设置」→ 修改管理员密码** 立即改密。改密后所有已登录会话失效，需要用新密码重新登录。
3. 在 **「代理源」** 添加你的上游代理（HTTP 或 SOCKS5，可填用户名/密码），等待探测通过或点「测试」立即探测。
4. 在 **「系统设置」** 选择路由模式、策略、是否允许回退直连；确认探测 URL 在你的网络可达。
5. **强烈建议**在「系统设置」开启**入站代理鉴权**并为代理设置独立的用户名/密码（与管理员账号无关）；然后用下面的客户端配置接入。
6. 回到 **「总览」**，在任意设备上发一个请求，检查「连接明细」与「事件日志」中路由是否符合预期。

> 账号只在数据库中还没有管理员时创建一次。之后修改 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 不会修改已有账号或密码，请以控制台为准。

---

## 客户端代理配置

> 其他设备上请把 `127.0.0.1` 换成运行 RouteBeacon 的机器的局域网 IP（例如 `NAS_IP`）。**不要把 `8787` 管理台端口填进客户端代理设置。**

> 总览页的「代理接入点」按服务的实际监听地址展示：绑定回环地址时会明确标注「仅本机」；在容器中运行时请使用 **NAS 的局域网 IP + 映射端口**（从 NAS 局域网地址打开控制台时页面会自动填入推荐入口）。

| 客户端填写项 | 值 |
| --- | --- |
| HTTP 代理（HTTP 与 HTTPS 都填它） | `127.0.0.1` 端口 `8080` |
| SOCKS5 代理 | `127.0.0.1` 端口 `1080` |
| 管理台（仅浏览器访问） | `http://127.0.0.1:8787` |
| 入站代理用户名/密码 | 在「系统设置」开启代理鉴权后设置；管理员账号密码**不能**用于代理认证 |

- 若**未开启**入站代理鉴权（默认），客户端无需填写代理用户名/密码。**在共享局域网中请务必开启鉴权。**
- HTTP 代理鉴权使用 `Proxy-Authorization: Basic ...`；SOCKS5 使用 RFC 1929 用户名/密码认证。凭据在链路上为明文（代理协议本身不加密）。

### curl

```sh
# HTTP 代理（同时适用于 http:// 和 https:// 目标，HTTPS 走 CONNECT 隧道）
curl -x http://127.0.0.1:8080 https://api.ipify.org

# HTTP 代理 + 入站鉴权（密码中的特殊字符请做 URL 编码，或改用 --proxy-user 分离填写）
curl -x http://127.0.0.1:8080 --proxy-user 'proxyuser:proxypass' https://api.ipify.org

# 让 HTTPS 目标与域名解析都经 SOCKS5（推荐 --socks5-hostname，由代理侧解析域名）
curl --socks5-hostname 127.0.0.1:1080 https://api.ipify.org

# SOCKS5 + 入站鉴权
curl --socks5-hostname 127.0.0.1:1080 --proxy-user 'proxyuser:proxypass' https://api.ipify.org

# 查看当前出口 IP，确认路由生效
curl -s -x http://127.0.0.1:8080 https://api.ipify.org
```

> `--socks5` 会在本地解析域名，`--socks5-hostname` 把域名交给代理（RouteBeacon 再交给所选出口）解析，后者更符合异地解析预期。

### 环境变量（Linux / macOS / WSL）

```sh
export http_proxy=http://127.0.0.1:8080
export https_proxy=http://127.0.0.1:8080   # 仍是 HTTP 代理地址，HTTPS 通过 CONNECT
export all_proxy=socks5h://127.0.0.1:1080   # 可选：为支持 all_proxy 的工具提供 SOCKS5
# 或有鉴权时：http://proxyuser:proxypass@127.0.0.1:8080
```

许多 CLI（git、pip、npm、apt 等）会读取这些变量；部分工具只认小写或只认 `HTTP_PROXY`/`HTTPS_PROXY`，按需设置。不需要代理的地址可加入 `no_proxy`。

Windows CMD（当前窗口有效）：

```bat
set HTTP_PROXY=http://127.0.0.1:8080
set HTTPS_PROXY=http://127.0.0.1:8080
```

### 浏览器与操作系统

- **浏览器**：推荐用 SwitchyOmega 等代理扩展，或独立浏览器配置（避免影响系统全局）。代理服务器填 `127.0.0.1`（其他设备用 `NAS_IP`），端口 `8080`，**HTTP 与 HTTPS 都使用该代理**；SOCKS5 可选 `127.0.0.1:1080`（SOCKS5 远程 DNS）。
- **Windows**：设置 → 网络和 Internet → 代理 → 手动设置代理 → 地址 `127.0.0.1`，端口 `8080`，开启后保存（如需鉴权，Windows 会弹出凭据窗口）。
- **macOS**：系统设置 → 网络 → 当前网络 → 详细信息 → 代理，分别勾选「网页代理 (HTTP)」与「安全网页代理 (HTTPS)」，服务器填 `127.0.0.1`（或 `NAS_IP`），端口 `8080`。
- **手机 / 其他设备（与 RouteBeacon 同一局域网）**：
  - Wi-Fi → 当前网络 → 配置代理 → 手动：服务器 `NAS_IP`，端口 `8080`，HTTP 与 HTTPS 都走该代理；
  - 支持 SOCKS5 的 App（如 Telegram 等）：服务器 `NAS_IP`，端口 `1080`，填写代理用户名/密码（若已开启鉴权）。
- 纯 HTTP 代理不能代理 UDP/QUIC；依赖 QUIC 的应用可能回退到 TCP/HTTPS（可被代理），也可能直接失败，详见「安全与限制」。

---

## 上游与路由模式

### 上游代理源

在「代理源」页面添加，字段：名称、类型（`HTTP` / `SOCKS5`）、主机、端口、用户名/密码（可选）、启用开关。

- **HTTP 上游**：RouteBeacon 用 `CONNECT host:port` 经该上游建立隧道，支持 Basic 代理认证；因此**上游 HTTP 代理必须支持 CONNECT**，才能承载 HTTPS 与任意 TCP 目标（仅支持普通 HTTP 转发的上游不适用于 HTTPS 场景）。
- **SOCKS5 上游**：支持无认证或用户名/密码认证；`HTTPS` 与普通目标都经 SOCKS5 `CONNECT`；域名目标交给上游解析。
- **直连**：程序内置的出口，始终存在、不可删除；目标由本机直接连接。它没有主机、端口或凭据。
- 上游密码不会在控制台或接口中回显；编辑时留空表示不修改，可显式清除。持久化数据库中的上游密码为**明文**（拨号还原需要），请保护数据目录与备份。
- 修改类型/主机/端口/用户名/密码/启用开关会重置该源的健康状态并触发探测；新添加的源同样从「不健康/未知」开始，需要连续成功达到「成功阈值」才加入自动选路。

### 路由模式

| 模式 | 行为 |
| --- | --- |
| `auto` 自动 | 只从**健康**的上游中按策略选路。`priority`：按代理源列表顺序取优先级最高者。`lowest_latency`：取最近探测延迟最低者。**没有任何健康上游时**：若开启了「直连回退」（`directFallback`，默认开启）则走直连；若关闭则请求失败。 |
| `manual` 手动 | 固定使用指定出口（某个上游或「直连」），**不看健康状态、不自动转移、不使用直连回退**。所选上游不可用时请求失败。若手动选中的上游被停用或删除，会自动切回直连并记录事件。 |

**请求级故障转移（仅 `auto`）**：选路时若首选出口建连失败（如上游拒绝、握手/认证失败、超时），会自动按候选顺序尝试下一个健康出口（最后是直连，若允许回退），并在「事件日志」记录 `fallback`。`manual` 模式不做这种重试。隧道建立之后的传输中断不会切换出口（会结束当前连接）。

「直连回退」只决定 **auto 无健康上游**或**继续尝试**时是否使用直连；开启它意味着故障时流量可能从你的真实 IP 直接出去，对匿名性有要求时请在「系统设置」中关闭，并接受此时无可用出口会失败。

### 健康探测

- 默认探测地址 `https://www.gstatic.com/generate_204`（可在「系统设置」改为其他 `http://` 或 `https://` 地址）；探测是**经各出口（每个上游 / 直连）**发起的，不是从本机随便测一下。
- 返回 `2xx`/`3xx` 视为成功；其他状态、网络错误、TLS 校验失败视为失败（HTTPS 探测会校验证书）。**如果探测地址在你的网络或某上游下不可达，该出口就会一直不健康**——请换成 NAS、上游都能访问的探测 URL。
- 默认参数：探测间隔 `10s`、超时 `4000ms`、失败阈值 `2` 次下线、成功阈值 `2` 次恢复。探测超时必须小于探测间隔。
- 直连初始视为健康；上游初始为未知/不健康。修改探测 URL、超时或阈值会重置所有出口健康状态并触发探测；修改间隔或手动保存后会重新调度。
- 「代理源」中每个上游可单独「测试」；「系统设置」/总览可触发一轮全量探测。每个源展示最近探测结果、延迟与失败原因（如域名解析失败、TLS 校验失败、上游认证失败等）。

---

## 环境变量

在 `src/index.js` 中读取；整数端口类变量非法会直接启动失败（报 `环境变量 X 必须是 0–65535 的整数`）。端口设为 `0` 表示由系统分配随机端口，实际端口见启动日志。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `BIND_HOST` | `0.0.0.0` | 三个服务的默认绑定地址；各服务未单独指定时使用它。设为 `127.0.0.1` 可仅允许本机访问。 |
| `ADMIN_HOST` | 同 `BIND_HOST` | 管理台绑定地址（**不要**对公网开放）。 |
| `ADMIN_PORT` | `8787` | 管理台端口。 |
| `HTTP_PROXY_HOST` | 同 `BIND_HOST` | HTTP 代理监听地址。 |
| `HTTP_PROXY_PORT` | `8080` | HTTP 代理端口。 |
| `SOCKS5_HOST` | 同 `BIND_HOST` | SOCKS5 代理监听地址。 |
| `SOCKS5_PORT` | `1080` | SOCKS5 代理端口。 |
| `DATA_DIR` | `./data` | 数据目录；相对路径按**当前工作目录**解析。目录不存在会自动创建。数据库文件为 `DATA_DIR/routebeacon.db`。 |
| `ADMIN_USERNAME` | `admin` | 初始管理员用户名；**仅首次启动且数据库无管理员时生效**。 |
| `ADMIN_PASSWORD` | 空 | 初始管理员密码；为空时生成随机密码并只在首次启动日志打印一次。**仅首次创建管理员时生效**，之后改环境变量不会改密。 |
| `COOKIE_SECURE` | `false` | 设为 `1/true/yes/on` 时给会话 Cookie 加 `Secure` 属性。仅当管理台确实通过 HTTPS 访问（如反代 TLS）时开启；纯 HTTP 访问时开启会导致无法登录。 |
| `RETENTION_DAYS` | `14` | 探测样本与连接明细的保留天数（按天，正整数；`0`/未设置回落 14）。过期数据定期清理（约每 6 小时）；事件日志保留最近 1000 条。 |
| `ROUTEBEACON_DEBUG` | 未设置 | 设为 `1` 时输出更详细的 SOCKS5 握手失败日志，便于调试。 |
| `TZ` | 镜像中 `Asia/Shanghai`（本机由系统时区决定） | 容器时区；Docker 镜像已安装 `tzdata`。控制台页面上的时间按浏览器本地时区显示。 |

> 管理员、代理源、路由与统计配置主要在控制台/数据库中维护，不是环境变量；环境变量只负责进程启动项与初始管理员。

---

## Docker 与 Docker Compose

仓库提供 [`Dockerfile`](Dockerfile)、[`docker-compose.yml`](docker-compose.yml) 与 [`.env.example`](.env.example)。

- 基础镜像 `node:24-bookworm-slim`，并安装 `tzdata` 使 `TZ` 生效；
- 以非 root 用户 `node`（uid 1000 / gid 1000）运行；数据目录 `/app/data` 归该用户所有；未启用入站代理鉴权时无需额外 Linux capabilities（仅监听 ≥1024 端口）；
- 暴露 `8787`（管理台）、`8080`（HTTP 代理）、`1080`（SOCKS5），声明 `VOLUME /app/data`；
- 内置 `HEALTHCHECK`：每 30 秒用 `node` 的 `fetch` 请求 `http://127.0.0.1:8787/api/health`（超时 4s，启动宽限 15s，连续 3 次失败为 unhealthy）；
- 镜像只复制 `package.json`、`src/`、`public/`，不包含 `data/`、`test/`、`docs/`、`deploy/`、`.github/`、`.env` 或 `.git`；不执行 `npm install`（零依赖）。

### 镜像从哪来

[`.github/workflows/docker.yml`](.github/workflows/docker.yml) 会在推送到 `main`、推送 `v*` 标签或手动触发时，构建并推送 `linux/amd64` 与 `linux/arm64` 镜像到 `ghcr.io/sanlaurence/routebeacon`：

- `main` / 手动触发：`:latest` 与 `:sha-<短提交>`；
- 推送 `v*` 标签（如 `v0.1.1`）：`:latest`、版本标签（`v0.1.1`）、`0.1.1` 与 `:sha-<短提交>`；
- 不会因 PR 触发，也不会推送镜像。

推送 `v*` 标签时，[`.github/workflows/release.yml`](.github/workflows/release.yml) 还会自动创建对应的 GitHub Release（若该版本 Release 已存在则跳过）。正式发布版本可在 [Releases](https://github.com/sanlaurence/routebeacon/releases) 页面查看和下载源码；当前最新正式版本为 [v0.1.1](https://github.com/sanlaurence/routebeacon/releases/tag/v0.1.1)。

**当前发布状态（2026-12-29）：** v0.1.1 的 [CI（main）](https://github.com/sanlaurence/routebeacon/actions/runs/52541081529)、[CI（v0.1.1）](https://github.com/sanlaurence/routebeacon/actions/runs/52541092473)、[Docker image（main）](https://github.com/sanlaurence/routebeacon/actions/runs/52541081582) 与 [Docker image（v0.1.1）](https://github.com/sanlaurence/routebeacon/actions/runs/52541092355) 均已成功；公开 GHCR 包中已有 `v0.1.1`、`0.1.1`、`latest`、`sha-027645b` 以及旧版本 `sha-*` 标签，并通过匿名 registry token 验证可读取 OCI index（`linux/amd64`、`linux/arm64`）。

已在 Windows Docker Desktop 上实际匿名拉取并运行 `v0.1.1`（`org.opencontainers.image.revision=027645b`）：容器状态为 `healthy`，`/api/health` 与登录后的快照均返回 `version: 0.1.1`，控制台登录页包含版本徽标，HTTP 与 SOCKS5 代理访问 `generate_204` 均返回 `204`。历史 v0.1.0 容器还验证过重启后凭据与连接统计持久化。`linux/arm64` 镜像已由 CI 构建成功，但尚未在 arm64 实机运行；**TrueNAS SCALE 27.0.0 实机部署仍待验证**。

如果以后包被改为私有，`docker compose pull` 会需要先 `docker login ghcr.io`（或 TrueNAS 配置 registry 凭据）；也可以直接用下面的本地构建方式。`latest` 会随 `main` 更新；要真正拿到新镜像，必须显式执行 `docker compose pull` 后重建（本仓库的 `docker-compose.yml` 不强制每次拉取）。**TrueNAS 自定义 App 尤其要注意**：其默认拉取策略会让 `latest` 一直复用本地旧镜像，请使用 [`deploy/truenas/compose.yaml`](deploy/truenas/compose.yaml)（已含 `pull_policy: always`）并在升级时重新部署；想完全无人值守可选用 [`deploy/truenas/compose-auto-update.yaml`](deploy/truenas/compose-auto-update.yaml) 的 Watchtower sidecar。需要完全可复现时，再选用不可变的 `sha-*` 或版本标签。

### 使用 Docker Compose（推荐）

```sh
# 1) 准备环境变量（.env 已被 .gitignore 忽略，不会进入版本库）
cp .env.example .env
# 编辑 .env，至少设置 ADMIN_PASSWORD（建议随机强密码，例如：openssl rand -hex 20）

# 2) 准备数据目录（Linux 主机需让容器内 uid 1000 可写；Docker Desktop 通常无需）
mkdir -p data && sudo chown -R 1000:1000 data

# 3) 启动（使用已发布的 GHCR 镜像）
docker compose pull && docker compose up -d

# 或者本地构建（首次或改代码后；无需先 pull）
# docker compose up -d --build
```

- `docker-compose.yml` 同时写了 `image: ghcr.io/sanlaurence/routebeacon:latest` 与 `build: .`：`--build` 会本地构建并标记为该镜像名；不指定 `--build` 且本地无镜像时会尝试拉取 GHCR。升级时必须先 `docker compose pull` 再 `docker compose up -d`（或重新执行 `up -d --build`）；只 `restart` 不会拉取新镜像。TrueNAS 的 YAML 示例另有 `pull_policy: always` 与自动更新选项，见 [TrueNAS 指南](deploy/truenas/README.md)。
- `.env` 中 `ADMIN_PASSWORD` 为空或未设置时 Compose 会直接报错（避免意外用弱/默认密码启动）；`ADMIN_USERNAME` 默认 `admin`，`RETENTION_DAYS` 默认 `14`，`COOKIE_SECURE` 默认 `false`，`TZ` 固定为 `Asia/Shanghai`。
- 启动后访问 `http://127.0.0.1:8787`；其他设备用 `http://NAS_IP:8787`。代理端口为宿主机 `8080`、`1080`。
- 检查状态：`docker compose ps`（应显示 healthy）、`curl http://127.0.0.1:8787/api/health`、`docker compose logs -f routebeacon`（首次启动生成随机密码时只在此日志里出现一次）。
- **`.env` 中的管理员密码只在首次初始化数据库时生效**；首次登录后请立即在控制台改密，之后可以把 `.env` 里的密码改成不含真实秘密的占位值（不会影响已有账号）。升级/重建容器不会重置已有账号。
- **升级正在运行的容器要拉取新镜像并重建应用，`git pull` 只更新源码，不会替换正在运行的镜像。** 如果拉取的是源码并想从源码构建，请确认当前在 `main` 分支且本地没有未提交改动：

  ```sh
  git fetch --tags --prune
  git pull --ff-only origin main
  git describe --tags --always
  docker compose up -d --build
  ```

  如果曾用 `git checkout v0.1.x` 检出固定版本，此时处于 detached HEAD，后续 `git pull` 不会更新；请先 `git switch main` 再拉取，或直接重新克隆。部署后以控制台显示的版本徽标为准。
- 数据持久化在绑定挂载 `./data` → `/app/data`；删除容器不会丢数据，`docker compose down -v` 也不会删绑定挂载，但请勿手动删除 `./data/routebeacon.db*`。备份时先停服务并连同 `-wal`、`-shm` 文件一起备份。
- 端口冲突时，把 `docker-compose.yml` 中宿主机侧端口改掉（如 `"18787:8787"`）；如果改了容器侧 `ADMIN_PORT`，需同步修改 healthcheck。

### 不用 Compose（docker run + 命名卷）

Linux 上若不想处理绑定目录权限，可用命名卷（卷内目录初始属主跟随镜像中的 `node` 用户）：

```sh
docker build -t routebeacon:local .
docker volume create routebeacon-data
docker run -d --name routebeacon --restart unless-stopped \
  -p 8787:8787 -p 8080:8080 -p 1080:1080 \
  -e ADMIN_USERNAME=admin \
  -e ADMIN_PASSWORD='请替换为你的强密码' \
  -e COOKIE_SECURE=false -e TZ=Asia/Shanghai \
  -v routebeacon-data:/app/data \
  routebeacon:local
docker logs routebeacon   # 查看启动信息（含初始密码，若未设置 ADMIN_PASSWORD）
```

---

## TrueNAS SCALE 部署

面向 **TrueNAS SCALE 27.0.0**（Custom App / Install via YAML）的示例与分步指南位于 [`deploy/truenas/`](deploy/truenas/README.md)：

- 示例 Compose：[`deploy/truenas/compose.yaml`](deploy/truenas/compose.yaml)（使用 `ghcr.io/sanlaurence/routebeacon:latest`，数据卷 `/mnt/你的池/apps/routebeacon/data:/app/data`，端口 8787/8080/1080，`ADMIN_PASSWORD` 需在安装前替换）。
- 指南覆盖：前置条件、数据目录权限（uid 1000）、安装方式（Install via YAML / Custom App 表单）、首次登录、局域网设备代理设置、GHCR 私有包与 registry 凭据、升级、备份恢复与故障排查。

> **验证状态：待 TrueNAS 实机验证。** 上述指南基于项目实现与通用 TrueNAS SCALE 操作编写，尚未在 TrueNAS 实机安装验证；不同 SCALE 版本的界面名称、Compose 字段支持与 registry 配置入口可能不同，请以实际界面为准。

---

## 安全与限制

请在使用前完整阅读本节。RouteBeacon 是面向**可信局域网**的自托管工具，不是面向公网暴露的加固网关。

**网络与传输**

- 管理台、HTTP 代理、SOCKS5 代理均为**明文协议**（HTTP / SOCKS5 本身不加密），监听在 `0.0.0.0`。只应在可信局域网使用，**不要**把 8787 / 8080 / 1080 端口映射到公网，也不要在不可信 Wi-Fi/运营商网络中直接暴露代理端口。
- 管理台没有内置 HTTPS。如确需跨网络访问，请在前面加 HTTPS 反向代理（并设置 `COOKIE_SECURE=true`），同时做好访问控制；这属于额外部署，本项目不提供配置示例。
- HTTP 代理仅对 HTTPS/任意 TCP 使用 `CONNECT` 隧道，**不解密 TLS**；但普通明文 HTTP 请求内容、目标主机名（含 CONNECT 目标与 DNS 请求）、流量大小与时间等元数据仍可被路径上的观察者看到。SOCKS5 同样不加密。
- 经上游代理时，上游凭据（HTTP 代理 Basic 认证 / SOCKS5 用户名密码）与目标流量会暴露给上游；请只配置你信任的上游。
- **UDP/QUIC 不被代理**：SOCKS5 只支持 `CONNECT`（TCP），HTTP 代理只处理 TCP，`UDP ASSOCIATE` 请求会返回「命令不支持」且不会转发 UDP。因此 HTTP/3、QUIC 类应用、UDP 游戏/语音等不会经过 RouteBeacon：客户端可能回退到 TCP/HTTPS（此时可被代理），也可能**直接直连或失败**，无法保证这些流量的出口或隐藏真实 IP。需要 UDP 代理请另用支持 UDP 的方案。
- 明文 `ws://` 的 WebSocket Upgrade 请求不支持（会返回 502）；`wss://` 通过 CONNECT 隧道正常工作。HTTPS 绝对 URL 形式（非 CONNECT）不属于标准用法，客户端应使用 CONNECT。
- 目标支持 SOCKS5 的 IPv4、IPv6 与域名类型；HTTP 代理的 `CONNECT` 目标需为 `主机:端口`。

**访问控制与凭据**

- 默认**不要求**入站代理鉴权：任何能连上 8080/1080 的人都可以使用你的出口（包括直连回退），存在被滥用风险。请在「系统设置」开启代理鉴权并设置独立的代理用户名/密码；如无法让所有客户端提供凭据，请至少用防火墙限制来源 IP，或绑定到 `127.0.0.1` 仅本机使用。
- 管理员账号与代理账号相互独立；管理员密码以 scrypt 哈希存储，入站代理密码同样以 scrypt 哈希存储；会话令牌在数据库中只保存 SHA-256 哈希。管理员会话有效期 7 天；修改管理员密码会令所有管理员会话失效。
- 同一来源 IP 在 5 分钟内连续登录失败 8 次会被锁定 5 分钟。所有修改类管理 API 请求都要求 `X-Requested-With: RouteBeacon` 请求头并校验同源；管理台 Cookie 为 `HttpOnly` + `SameSite=Strict`。
- **上游代理密码在 SQLite 数据库中为明文**（需要还原给上游）；数据目录、备份文件等同于敏感凭据，请限制权限并加密保存。`.env` 与 `data/` 不应提交到 Git。
- 无内置命令行重置管理员密码工具。忘记密码时：先备份，然后停止服务，移走 `DATA_DIR/routebeacon.db`（以及 `-wal`、`-shm`）并用 `ADMIN_USERNAME`/`ADMIN_PASSWORD` 重新初始化——**这会丢失全部配置、统计与历史**。

**功能边界**

- 不做内容缓存、TLS 解密、URL/内容过滤、广告拦截或按域名分流；除入站鉴权外不做用户级访问控制，也不提供多租户。
- 不隐藏你与上游/目标之间的网络关系；不会改变目标站点对来源的感知方式（除出口 IP 外）。
- 若同时开启直连回退且上游全部不可用，流量会从本机真实出口发出；对匿名性有要求时请关闭 `directFallback` 并确保有健康上游。
- 不保证与所有客户端/协议的兼容性；遇到问题请先看「连接明细」「事件日志」，或设置 `ROUTEBEACON_DEBUG=1` 获取更多日志。

负责任披露方式见 [`SECURITY.md`](SECURITY.md)。

---

## 测试

测试使用 Node 内置测试运行器，无第三方测试框架，无需安装依赖：

```sh
npm test
# 等价于：
node --test --test-concurrency=1
```

- 测试文件：`test/unit.test.js`（单元测试）与 `test/integration.test.js`（启动真实 HTTP/SOCKS5 代理与模拟上游的集成测试），共用 `test/helpers.js`。
- 集成测试会占用本机随机端口并在临时目录创建数据文件，不需要 Docker、外网或预先启动服务。
- 单独运行：`node --test test/unit.test.js`、`node --test --test-concurrency=1 test/integration.test.js`。
- 静态语法检查：`npm run check`（`node --check src/index.js`）。
- CI：GitHub Actions [`.github/workflows/ci.yml`](.github/workflows/ci.yml) 在 push / pull_request 时用 Node 24 运行 `npm test`。

---

## 目录结构

```text
routebeacon/
├─ src/                       # 后端（ESM，零依赖）
│  ├─ index.js                # 入口：读取配置、初始化数据库/管理员、启动三个监听、优雅关闭
│  ├─ server.js               # 管理台 HTTP 服务：管理 API、会话校验、静态资源
│  ├─ auth.js                 # scrypt 密码哈希、会话令牌生成/哈希
│  ├─ db.js                   # node:sqlite 持久化（WAL）：用户、会话、代理源、设置、样本、连接、客户端、事件
│  ├─ models.js               # 输入校验、默认设置与常量
│  ├─ router.js               # 路由决策：健康状态、自动/手动、优先级/最低延迟、故障转移
│  ├─ probe.js                # 主动探测调度、成功/失败阈值、延迟统计
│  ├─ proxy-http.js           # HTTP 代理：普通 HTTP 转发与 CONNECT 隧道
│  ├─ proxy-socks5.js         # SOCKS5 代理：CONNECT（IPv4/IPv6/域名），可选认证
│  ├─ dialer.js               # 出口拨号：直连、HTTP 上游 CONNECT、SOCKS5 上游
│  ├─ relay.js                # 双向 TCP 转发、字节统计、半关闭与空闲超时
│  ├─ tracker.js              # 连接生命周期、客户端聚合、流量统计
│  └─ metrics.js              # 15m/1h/6h/24h 时间窗口聚合
├─ public/                    # 管理台前端（原生 HTML / CSS / JS，无构建步骤）
│  ├─ index.html
│  ├─ app.js
│  ├─ styles.css
│  └─ favicon.svg
├─ test/                      # node:test 单元与集成测试
├─ deploy/truenas/            # TrueNAS SCALE 自定义 App Compose 示例与部署指南
├─ docs/screenshots/          # 界面截图（见「界面截图」）
├─ .github/workflows/         # ci.yml（测试）与 docker.yml（GHCR 多架构镜像）
├─ Dockerfile                 # node:24-bookworm-slim，非 root，HEALTHCHECK
├─ docker-compose.yml         # image + build、端口、数据卷、环境变量
├─ .env.example               # Compose 环境变量模板（复制为 .env 后填写）
├─ .dockerignore
├─ SECURITY.md                # 安全提醒与负责任披露
├─ CHANGELOG.md
├─ LICENSE                    # MIT
└─ package.json
```

运行期生成的 `data/`、`data-*/`（含 `routebeacon.db*`）、`.env`（模板 `.env.example` 除外）与日志不纳入版本库。

---

## 管理 API 摘要

管理台使用的 JSON API，由 `src/server.js` 提供。除公开接口外均需管理员会话（登录后下发的 `HttpOnly` Cookie）；**所有 `POST` / `PATCH` / `DELETE`（含登录/退出）都需要请求头 `X-Requested-With: RouteBeacon`**，否则会被拒绝。请求体为 JSON。管理 API 与同版本前端配套，不承诺跨版本稳定；脚本调用时请以实际响应为准。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查，返回 `{ ok, name, version, time }`；无需登录。 |
| `GET` | `/api/auth/session` | 当前会话状态；无需登录。 |
| `POST` | `/api/auth/login` | 登录（`username`、`password`），成功后设置会话 Cookie；有失败限流。 |
| `POST` | `/api/auth/logout` | 退出登录并清除会话 Cookie。 |
| `POST` | `/api/auth/password` | 修改管理员密码（`currentPassword`、`newPassword` 长度 8–200）；成功后所有管理员会话失效，需重新登录。 |
| `GET` | `/api/snapshot?window=15m` | 控制台总览快照：设置、上游、路由、健康、统计等；`window` 取 `15m`/`1h`/`6h`/`24h`。 |
| `GET` | `/api/route` | 当前路由状态与各出口健康快照。 |
| `GET` | `/api/metrics?window=15m` | 指定时间窗口的统计（请求数、成功率、流量、延迟、按源/状态聚合等）。 |
| `GET` | `/api/upstreams` | 上游代理源列表（不含密码）。 |
| `POST` | `/api/upstreams` | 新增上游（名称、类型、主机、端口、可选用户名/密码、启用）；返回 201。 |
| `POST` | `/api/upstreams/reorder` | 调整优先级：`{ ids: [...] }`。 |
| `PATCH` | `/api/upstreams/:id` | 更新上游；操作字段变更会重置健康并触发探测；`clearPassword: true` 可清除密码。 |
| `DELETE` | `/api/upstreams/:id` | 删除上游；若为当前手动出口则切回直连。 |
| `POST` | `/api/upstreams/:id/test` | 立即经该上游探测一次并返回结果、健康与路由。 |
| `POST` | `/api/probe/run` | 触发一轮全量探测。 |
| `PATCH` | `/api/settings` | 更新路由（模式、策略、手动出口、直连回退）、探测（URL、间隔、超时、阈值）与入站代理鉴权设置。 |
| `POST` | `/api/clients/label` | 为客户端 IP 设置备注（`ip`、`label`）。 |

其他路径：`/` 与静态资源由管理台前端提供；未知 `/api/*` 返回 404 JSON。

---

## 贡献

- 保持**零 npm 运行时依赖**与 Node.js 24 兼容；
- 提交前运行 `npm test`，必要时补充 `test/` 下的单元或集成用例；
- 不要提交 `data/`、`.env`、测试产生的数据目录或日志；涉及安全的改动请同时更新 `SECURITY.md` / 本 README 的「安全与限制」。

## License

[MIT](LICENSE) © 2026 sanlaurence
