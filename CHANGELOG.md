# 更新日志（Changelog）

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

### 部署与文档

- **TrueNAS `latest` 拉取修复**：`deploy/truenas/compose.yaml` 的 `routebeacon` 服务增加 `pull_policy: always`，保留 `:latest` 时每次重新部署/重建应用都会重新解析并拉取最新镜像，不再需要手改版本标签；TrueNAS 指南补充默认 `missing` 策略导致旧镜像复用的原因、半自动重新部署步骤与排查项。
- **可选无人值守自动更新**：新增 `deploy/truenas/compose-auto-update.yaml`，使用固定版本 `ghcr.io/nicholas-fedor/watchtower:1.25.0` sidecar，每 300 秒检查 GHCR，仅自动更新带有启用标签且属于 `routebeacon` scope 的容器；文档明确其挂载 `/var/run/docker.sock` 的高权限风险，且该组合尚未在 TrueNAS 实机验证。
- 根 README 明确区分三种方式：`:latest` + 显式拉取/重新部署（半自动）、Watchtower（全自动、高权限）、固定版本/`sha-*`（可复现）。

## [0.1.1] - 2026-12-29

### 新增

- **当前版本标识**：顶栏与登录页新增版本徽标，浏览器标签标题同步显示版本；侧栏与「系统设置 → 运行信息」继续显示服务版本。
- **发布自动化**：推送 `v*` 标签时自动创建 GitHub Release；[v0.1.1 正式 Release](https://github.com/sanlaurence/routebeacon/releases/tag/v0.1.1) 已发布。

### 修复

- **自动刷新导致整页闪烁**：后台 3 秒轮询改为按区域与行键原地更新，不再重建整个视图、不重播入场动画；连接/客户端搜索框与事件筛选器在刷新期间保持焦点、输入内容和光标位置。
- **源码更新说明**：文档明确区分 `git pull`（仅更新源码）与镜像升级（需拉取新镜像并重建容器），补充固定 tag 检出后的恢复命令。

## [0.1.0] - 2026-12-29

首个版本，面向自托管局域网环境。

### 新增

- **代理网关**：HTTP 代理（8080，普通 HTTP 绝对 URL 转发 + `CONNECT` 隧道）与 SOCKS5 代理（1080，`CONNECT`，支持 IPv4/IPv6/域名；无 UDP ASSOCIATE、无 BIND）。
- **上游与直连**：支持 HTTP、SOCKS5 上游（可带用户名/密码），内置直连出口；上游优先级可排序。
- **路由**：`auto`（`priority` 优先级 / `lowest_latency` 最低延迟，可选直连回退，建连失败自动尝试下一候选）与 `manual`（固定出口，不自动转移）两种模式。
- **主动探测**：HTTP/HTTPS 探测（2xx/3xx 成功，HTTPS 校验证书），失败/成功阈值、探测间隔与超时可配置；每源即时测试与全量探测；初始管理员/上游健康状态管理。
- **可观测性**：连接明细、探测历史、客户端聚合与备注、15m/1h/6h/24h 统计、事件日志、按保留天数（默认 14 天）清理样本与连接。
- **管理控制台**：原生 HTML/CSS/JS 单页控制台，含总览、代理源、连接明细、客户端、事件日志、系统设置、登录页与移动端布局。
- **安全**：scrypt 管理员与入站代理密码哈希、会话 Cookie（HttpOnly + SameSite=Strict，7 天）、同源与 `X-Requested-With` 校验、登录失败限流（5 分钟 8 次锁 5 分钟）、可选入站代理鉴权、`COOKIE_SECURE` 开关、首次启动随机初始密码。
- **持久化**：`node:sqlite`（WAL），数据位于 `DATA_DIR`（默认 `./data/routebeacon.db`）。
- **零 npm 依赖**：仅需 Node.js ≥ 24。
- **部署**：`Dockerfile`（`node:24-bookworm-slim`、非 root 用户 `node`、`/app/data` 卷、`/api/health` 健康检查、多阶段不需要）、`docker-compose.yml`、`.env.example`、TrueNAS SCALE 自定义 App 示例与中文指南（**待 TrueNAS 实机验证**）。
- **CI/CD**：GitHub Actions —— push/PR 时 Node 24 运行测试；`main`、`v*` 标签、手动触发时构建并推送 `ghcr.io/sanlaurence/routebeacon` 的多架构（`linux/amd64`、`linux/arm64`）镜像。
- **文档**：中文 README、`SECURITY.md`、MIT `LICENSE`、`docs/screenshots/` 界面截图。

### 已知限制

- 仅支持 TCP：SOCKS5 无 UDP ASSOCIATE/BIND，HTTP 代理不处理 UDP/QUIC；UDP/QUIC 流量不会被代理（客户端可能直连或失败）。
- 明文 `ws://` WebSocket Upgrade 不支持（`wss://` 经 CONNECT 正常）。
- 管理台与代理协议均不加密；无内置 HTTPS/访问控制（除入站代理鉴权）；仅面向可信局域网。
- 上游代理密码在 SQLite 中明文存储；无命令行重置管理员密码工具。
- 尚未在 TrueNAS SCALE 实机验证；两个架构的镜像均已在 CI 构建并发布为公开 GHCR 包，`linux/amd64` 镜像已在本地 Docker 实际拉取运行并通过健康检查、登录、HTTP/SOCKS5 转发与重启持久化冒烟测试；`linux/arm64` 尚未在 arm64 实机运行。

[0.1.0]: https://github.com/sanlaurence/routebeacon/releases/tag/v0.1.0
[0.1.1]: https://github.com/sanlaurence/routebeacon/releases/tag/v0.1.1
