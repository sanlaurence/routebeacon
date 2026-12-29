# RouteBeacon on TrueNAS SCALE

> **验证状态：待 TrueNAS 实机验证。**
> 本目录是面向 TrueNAS SCALE 的自定义 App 部署示例与步骤指南，目标版本为 **TrueNAS SCALE 27.0.0**。
> 项目代码已在本机 Node.js 24 上通过单元与集成测试，公开镜像已发布到 GHCR 且 `linux/amd64` 镜像已在本机 Docker 通过冒烟验证，但**尚未在 TrueNAS 实机上安装验证**；不同 SCALE 版本的菜单名称、Compose 字段支持与镜像拉取行为可能不同，请以你实际看到的界面为准。

本目录文件：

- [`compose.yaml`](./compose.yaml)：可直接粘贴到 TrueNAS「Install via YAML / Custom App」的 Compose 示例（需要先替换占位符）；已设置 `pull_policy: always`，使用 `latest` 时每次重新部署都会拉取最新镜像。
- [`compose-auto-update.yaml`](./compose-auto-update.yaml)：可选的无人值守自动更新示例，额外运行 Watchtower sidecar 并挂载 Docker socket。**有高权限安全取舍，使用前请读完第 2、7 节。**

---

## 1. 前置条件

1. **TrueNAS SCALE 已启用 Apps**，并且能运行 Docker/Compose 应用（目标版本 27.0.0；更早或更晚版本界面可能不同）。
2. 准备一个**本地 ZFS 数据集**存放数据，例如在 `tank` 池下创建 `apps/routebeacon/data`（以下以 `/mnt/tank/apps/routebeacon/data` 为例）。
   - 不要把 SMB/NFS 共享目录、外部 U 盘或网络文件系统作为数据目录：SQLite 在 WAL 模式下依赖本地文件锁与可靠的 fsync，网络共享可能导致数据库损坏或启动失败。
3. 为 NAS 设置固定局域网 IP（下文用 `NAS_IP` 表示，例如 `192.168.1.10`）。
4. 确认 TrueNAS 能访问 `ghcr.io`（拉取镜像）；局域网内其他设备的防火墙允许访问 NAS 的 8787 / 8080 / 1080。
5. 准备一个**足够强的管理员初始密码**（建议 20 位以上随机字符，例如 `openssl rand -hex 20` 的结果）。
6. 可选：在路由器/防火墙上规划访问控制。**不要把 8787、8080、1080 端口直接映射到公网。**

---

## 2. 镜像从哪来（GHCR 权限与可见性）

- 工作流 [`.github/workflows/docker.yml`](../../.github/workflows/docker.yml) 在 `main` 分支推送、`v*` 标签推送或手动触发时，构建并推送多架构（`linux/amd64`、`linux/arm64`）镜像：
  - `ghcr.io/sanlaurence/routebeacon:latest`
  - `v*` 标签时额外推送版本标签（如 `v0.1.1`、`0.1.1`）以及 `sha-<短提交>` 标签
- **当前发布状态（2026-12-29）：** v0.1.1 的 CI 与 Docker image 工作流均已成功；GHCR 包当前为公开，已有 `v0.1.1`、`0.1.1`、`latest`、`sha-027645b` 以及旧版本 `sha-*` 标签，并已通过匿名 registry token 读取到 OCI index（`linux/amd64`、`linux/arm64`）。`linux/amd64` 的 `v0.1.1` 镜像已在 Windows Docker Desktop 实际匿名拉取运行：容器为 `healthy`，`/api/health` 与登录后快照返回 `version: 0.1.1`，HTTP 与 SOCKS5 转发验证通过。**尚未在 TrueNAS 实机拉取或启动验证**；如果以后包被改为私有，或拉取报 `401/403/denied`，按下面的方式处理。
- 当包为**私有**或拉取报 `401/403/denied` 时，任选其一：
  1. **在 TrueNAS 配置 registry 凭据（推荐）**：在 GitHub 生成一个具有 `read:packages` 权限的 Personal Access Token（classic PAT；fine-grained PAT 需授权该仓库/组织包的读取权限），然后在 TrueNAS 的 Apps / Registry 设置中新增 `ghcr.io` 凭据（用户名填 GitHub 用户名，密码填 PAT）。不同 SCALE 版本入口名称可能为 *Registries*、*Manage Registries*、*Registry Credentials* 或位于 Apps 设置/系统设置中，请按实际界面操作。该流程**待实机验证**。
  2. **在 GitHub 把包的可见性改为 Public**（仓库所有者手动操作；不保证符合你的安全要求）。
  3. **改用自己构建的镜像**：在具备 Docker 的构建机上执行 `docker build -t <你的仓库>/routebeacon:<tag> .` 并推送到你自己的私有 Registry，然后把 `compose.yaml` 中的 `image:` 改成该地址（并在 TrueNAS 配置对应 Registry 凭据）；或把镜像导入 TrueNAS 的本地镜像列表后再把 `image:` 改为本地标签（导入方式随版本而异，待实机验证）。
- **`latest` 不是自动更新器，默认拉取策略才是旧版本一直运行的根因。** `latest` 只是一个会移动的标签：GHCR 上的 `latest` 已更新，不代表 NAS 会重新下载。Docker Compose 的默认 `pull_policy` 是 `missing`，TrueNAS 自定义 App 的表单默认也是“仅本地不存在时才拉取”；当 NAS 本地已有旧的 `latest` 镜像时，即使应用重建/重启，也可能继续复用旧镜像。无需每次改 YAML 里的版本号，正确做法是让 `latest` 真正被重新拉取：
  - **半自动（推荐、示例默认）**：本目录 `compose.yaml` 已在 `services.routebeacon` 下加入 `pull_policy: always`。保留 `image: ghcr.io/sanlaurence/routebeacon:latest` 不动；以后有新版本时，在 TrueNAS 应用界面执行**重新部署/重建应用**（不同版本可能显示为 *Redeploy*、*Update*、*Edit → Save/Deploy* 等）。Compose 每次部署前都会向 GHCR 解析 `latest` 的 digest，有变化就拉取并重建。**只点“启动/重启”旧容器通常不会重新拉取**，必须触发重新部署/重建。该行为已在本机 Docker Compose 验证，TrueNAS 27 的界面按钮名称待实机确认。
  - **全自动（可选、高风险）**：使用 [`compose-auto-update.yaml`](./compose-auto-update.yaml)，额外运行 Watchtower sidecar。它每 300 秒检查一次 GHCR，发现 `latest` 的 digest 变化后自动拉取并重建 `routebeacon` 容器，无需进入 TrueNAS 界面。代价是必须把 `/var/run/docker.sock` 挂载给 Watchtower 容器，等同于给它宿主机 root 级 Docker 控制能力，且引入一个第三方镜像（示例固定为维护中的 fork `ghcr.io/nicholas-fedor/watchtower:1.25.0`）。示例仅给 `routebeacon` 打了启用标签并限定 scope，不会自动更新其他 TrueNAS App。**若不能接受这个权限边界，就用上面的半自动方案。** Watchtower 自身不会自动更新，请定期手动提升其镜像版本；该组合尚未在 TrueNAS 27.0.0 实机验证。
  - **可复现（按需）**：如果某个环境要求版本完全可控、不接受自动漂移，再把 `image:` 固定为已验证的版本或不可变标签，例如 `:v0.1.1` 或 `:sha-027645b`；这不作为日常更新的前提。

---

## 3. 准备数据目录与权限（安装前完成）

1. 在 TrueNAS 创建数据集，例如 `tank/apps/routebeacon/data`，得到宿主路径 `/mnt/tank/apps/routebeacon/data`。
2. 镜像默认以非 root 用户 `node`（**uid 1000 / gid 1000**）运行，因此数据目录必须允许 uid 1000 写入。在 TrueNAS Shell（root 或 `sudo`）执行：

   ```sh
   sudo chown -R 1000:1000 "/mnt/tank/apps/routebeacon/data"
   ```

   - 若该数据集启用了 ACL，请同时确认 uid 1000 具有读写权限（或临时改用下文的 root 运行方案）。
   - 若你跳过这一步，首次启动常见报错为 `SQLITE_CANTOPEN` / `unable to open database file` / `EACCES`，容器会反复重启。
3. **如果不想处理 uid 权限**：可以保持目录归 `root`，并在 `compose.yaml` 的 `services.routebeacon` 下取消注释 `user: "0:0"`，让容器以 root 运行。这能省去授权步骤，但会放大容器被攻破后的影响面，**不推荐**；仅作为无法调整 ACL 时的退路。

---

## 4. 安装

> 不同 SCALE 版本入口名称不同：可能在 **Apps → Discover → Custom App**，也可能叫 **Install via YAML**、**Custom App（YAML）**，或位于 **Apps → Installed Apps → 自定义应用/安装** 中。请按你实际界面选择下面任一方式。

### 方式 A：Install via YAML（推荐，字段最完整）

1. 打开 [`compose.yaml`](./compose.yaml)，在本地编辑好以下内容：
   - `ADMIN_PASSWORD`：替换为你自己的强密码（不要保留 `CHANGE_ME_BEFORE_FIRST_START`）；
   - `volumes` 第一行：把 `/mnt/你的池/apps/routebeacon/data:/app/data` 改为你的实际路径，例如 `/mnt/tank/apps/routebeacon/data:/app/data`；
   - 如需要，修改宿主机端口（冒号左侧）或 `TZ`。
2. 在 TrueNAS 界面选择 **Custom App → Install via YAML**（或同名入口），应用名称可填 `routebeacon`，把编辑后的 YAML 粘贴进去并提交安装。
3. 等待应用变为 Running；首次启动约需数秒，可在应用详情/日志中确认三个监听端口与数据目录输出。

> 提示：`ADMIN_PASSWORD` 会显示在 TrueNAS 的应用配置中，任何能查看该应用配置的 NAS 管理员都能看到它。首次登录后请立即在控制台「系统设置」中修改密码；之后可以再把 YAML 里的密码改成一个不含真实秘密的占位值（已有账号不会被它影响）。

### 方式 B：Custom App 表单（若你的版本提供表单）

如果界面提供逐项填写（而不是整段 YAML），按下面填写，字段名以实际界面为准：

| 项目 | 值 |
| --- | --- |
| Application Name | `routebeacon` |
| Image Repository | `ghcr.io/sanlaurence/routebeacon` |
| Image Tag | `latest`（持续更新）或固定版本标签（按需可复现） |
| Image Pull Policy | **`Always`**（必须；否则 `latest` 会继续使用本地旧镜像，对应 YAML 的 `pull_policy: always`） |
| Container Ports | `8787` → 宿主 `8787` TCP；`8080` → 宿主 `8080` TCP；`1080` → 宿主 `1080` TCP |
| Storage（Host Path → Mount Path） | `/mnt/tank/apps/routebeacon/data` → `/app/data`（读写） |
| Environment Variables | `ADMIN_USERNAME=admin`、`ADMIN_PASSWORD=<你的强密码>`、`COOKIE_SECURE=false`、`TZ=Asia/Shanghai`、`DATA_DIR=/app/data`、`RETENTION_DAYS=14` |
| Restart Policy | `unless-stopped`（或界面中对应选项） |

表单里如无 healthcheck 选项可留空，不影响应用运行；Dockerfile 已内置健康检查。

4. 安装完成后进入下一步。

**若粘贴 YAML 时界面提示健康检查、`restart` 或其他字段不受支持**：可删除 `compose.yaml` 中的 `healthcheck:` 块（其余保持不变）后重试；不同 SCALE 版本的 Compose 支持范围不同，此情况待实机验证。

---

## 5. 首次访问与初始化

1. 浏览器打开 `http://NAS_IP:8787`（例如 `http://192.168.1.10:8787`）。
2. 使用你在 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 中设置的管理员账号登录。首次启动时，若数据目录中还没有管理员，应用会用这两个变量创建账号；如果 `ADMIN_PASSWORD` 为空，应用会生成随机密码并**仅在容器日志中打印一次**（在 TrueNAS 上较难看到启动日志，不推荐这种方式）。
3. 登录后立即在 **「系统设置」** 中修改管理员密码。改密后当前会话失效，需要用新密码重新登录。
4. 账号只会在**首次启动**时创建：已有数据库后再修改 `ADMIN_PASSWORD` / `ADMIN_USERNAME` 环境变量不会改密码，也不会新建账号。
5. 打开管理台后，检查「代理源」「系统设置」：
   - 配置上游代理源（HTTP 或 SOCKS5，可选用户名/密码）；
   - 选择路由模式（`auto` 自动 / `manual` 手动）与策略（`priority` 优先级 / `lowest_latency` 最低延迟）；
   - **强烈建议**在「系统设置」开启入站代理鉴权（`proxyAuthRequired`）并设置独立的代理用户名/密码——该账号与管理员账号无关；
   - 默认探测 URL 为 `https://www.gstatic.com/generate_204`，若你的网络访问不稳定，请改成 NAS 与上游都能访问、返回 2xx/3xx 的 HTTP/HTTPS 地址。

---

## 6. 局域网设备如何指向 RouteBeacon

将各设备的代理指向 **NAS 的局域网 IP**（不是 `127.0.0.1`，除非客户端就在 NAS 本机）：

| 协议 | 地址 | 说明 |
| --- | --- | --- |
| HTTP 代理 | `http://NAS_IP:8080` | 浏览器/系统代理的 HTTP 与 HTTPS 都填它；HTTPS 通过 CONNECT 隧道，普通 HTTP 通过绝对 URL 转发。支持任意 TCP 目标（如 `curl -x`）。 |
| SOCKS5 代理 | `NAS_IP:1080` | 仅 TCP CONNECT；需要用户名/密码时使用 SOCKS5 用户名密码认证。无 UDP ASSOCIATE、无 BIND。 |
| 管理台 | `http://NAS_IP:8787` | 仅用于浏览器访问控制台，**不要**填到客户端代理里。 |

示例：

```sh
# 本机或局域网其他机器；若开启了代理鉴权，改成 http://代理用户名:代理密码@NAS_IP:8080
curl -x http://NAS_IP:8080 https://api.ipify.org
curl --socks5-hostname NAS_IP:1080 https://api.ipify.org
```

- 各系统/浏览器设置方法与更多示例见仓库根目录的 [`README.md`](../../README.md)。
- 开启代理鉴权后，所有客户端都必须提供代理用户名/密码，否则 HTTP 返回 `407`、SOCKS5 认证失败。
- **首次使用前请确认代理鉴权已开启，或至少确保 8080/1080 只对可信局域网开放。** 默认未开启入站鉴权时，任何能访问这两个端口的人都可以借 NAS 的出口上网（包括回退直连），存在被滥用风险。
- RouteBeacon 只代理 TCP：UDP/QUIC（HTTP/3、游戏、语音等）不会被代理，是否走直连或失败取决于客户端，详见根目录 README 的「安全与限制」。

---

## 7. 升级

1. 先按第 8 节备份数据目录（或创建 ZFS 快照）。
2. 使用本目录示例的 `latest` + `pull_policy: always` 时，**无需修改 YAML 中的镜像标签**：在 TrueNAS 应用界面执行**重新部署/重建应用**（入口可能为 *Redeploy*、*Update*、*Edit → Save/Deploy* 或重新安装；具体随版本不同）。Compose 会解析 GHCR 上最新的 `latest` digest，有更新就拉取并重建；仅停止后再启动旧容器通常不会触发重新拉取。**TrueNAS 界面入口与字段支持待实机验证；本机 Docker Compose 已验证 `pull_policy: always` 的拉取/重建行为。**
3. 如果你希望**完全无人值守**，改用 [`compose-auto-update.yaml`](./compose-auto-update.yaml)（替换其中的密码与数据目录），并阅读第 2 节的 Docker socket 安全提示：Watchtower 每 300 秒检查一次，自动更新 `routebeacon` 容器。首次加入该 sidecar 需要重新部署一次应用；此后新镜像推送后最多约 5 分钟自动生效。可在 TrueNAS 应用日志中查看 `routebeacon-watchtower` 容器的检查/更新记录。
4. 如果使用固定版本标签（例如为可复现性主动选择 `:v0.1.1`），才需要自行把 `image:` 改成新版本标签并重新部署。
5. 数据保存在宿主数据集 `/mnt/tank/apps/routebeacon/data`，重新部署/升级应用不会删除它；仍建议升级前备份。
6. 若新版本启动失败，可以暂时把 `image:` 固定回之前的版本标签（例如 `:v0.1.1`）并用升级前的备份恢复数据目录；排查完成后再决定是否恢复 `latest` + `pull_policy: always`。

> **别混淆两类升级：** 在 TrueNAS 上通过 GHCR 镜像部署时，`git pull` 只更新源码目录，并不会更新正在运行的容器。使用 `latest` 时不要靠改标签，而是要保证 YAML 中有 `pull_policy: always` 并执行重新部署/重建，或者启用上文的自动更新 sidecar；升级后打开控制台，登录页、顶栏和系统设置都会显示当前版本号（v0.1.1 起），以页面显示为准。若只是本地源码 clone 没更新，请在仓库目录运行 `git switch main`、`git fetch --tags --prune`、`git pull --ff-only origin main`，再用 `git log -1 --oneline` 确认；从固定标签检出（detached HEAD）时 `git pull` 不会跟随 `main`。

---

## 8. 备份与恢复

**备份（推荐停机备份）：**

1. 在 TrueNAS 应用界面停止 `routebeacon`。
2. 备份整个数据目录，例如 `/mnt/tank/apps/routebeacon/data`，其中至少包含：
   - `routebeacon.db`
   - `routebeacon.db-wal`、`routebeacon.db-shm`（如存在，必须与 `.db` 一起备份）
3. 也可以在数据集上创建 **ZFS 快照**（同时包含 db/wal/shm 文件）；如需严格一致的 SQLite 备份，仍推荐先停止应用，或使用支持 SQLite 在线备份方式的工具（例如在能访问该文件的机器上执行 `sqlite3 routebeacon.db ".backup backup.db"`；该命令依赖 sqlite3，非本应用内置功能）。
4. 备份完成后重新启动应用。

**恢复：** 停止应用 → 用备份文件覆盖数据目录中的 `routebeacon.db*` → 确认文件属主可被容器用户 uid 1000（或你设置的用户）读取/写入 → 启动应用。

> **安全提醒：** 上游代理的 `username` / `password` 以明文形式保存在 `routebeacon.db` 的 `upstreams` 表中（拨号时需要还原密码）；`users` 表中的管理员密码是 scrypt 哈希，入站代理密码也是 scrypt 哈希。因此备份文件等同于敏感凭据，请限制访问并加密保存。`.env` 中的 `ADMIN_PASSWORD` 也不要提交到任何仓库。

---

## 9. 故障排查

| 现象 | 排查方向 |
| --- | --- |
| 拉取镜像失败：`denied` / `unauthorized` / `401` / `403` / `manifest unknown` | 先确认 [Docker image 工作流](https://github.com/sanlaurence/routebeacon/actions/workflows/docker.yml)成功、标签拼写正确；若 GHCR 包已改为私有，请按第 2 节配置 TrueNAS registry 凭据，或改用可访问的镜像地址。 |
| 使用 `latest`，GHCR 已更新但 TrueNAS 仍显示旧版本 | 1）检查 `services.routebeacon` 下确实有 `pull_policy: always`（YAML 缩进正确）；2）执行**重新部署/重建应用**，而不是仅停止/启动旧容器；3）确认 `image:` 指向 `ghcr.io/sanlaurence/routebeacon:latest`；4）用控制台登录页/顶栏/系统设置里的版本号确认，而不只看容器启动时间；5）若使用 `compose-auto-update.yaml`，查看 `routebeacon-watchtower` 日志，确认 `WATCHTOWER_LABEL_ENABLE`、scope 标签与 Docker socket 挂载均生效。 |
| 应用反复重启；日志出现 `SQLITE_CANTOPEN`、`unable to open database file`、`EACCES`、`permission denied` | 数据目录对容器用户不可写。执行 `sudo chown -R 1000:1000 /mnt/tank/apps/routebeacon/data`；若启用了 ACL 需额外授权；或临时在 YAML 中加入 `user: "0:0"`。确认挂载路径拼写正确且数据集不是只读。 |
| 启动报错 `EADDRINUSE` / 应用无法启动 | 宿主机端口被占用。在 TrueNAS Shell 用 `ss -tlnp \| grep -E ':(8787\|8080\|1080)\b'` 检查；改 `compose.yaml` 中端口映射冒号左侧（如 `"18787:8787"`），访问时用新宿主端口。只改宿主侧端口无需改 healthcheck。 |
| 应用健康状态异常/一直 starting | 查看应用事件与容器日志。若修改过 `ADMIN_PORT` 或让应用只监听非默认地址，容器内 healthcheck 仍访问 `http://127.0.0.1:8787/api/health`，会一直失败；此时请同步修改/删除 `healthcheck`，并确认端口映射右侧同步变化。 |
| 浏览器打不开 `http://NAS_IP:8787` | 确认应用 Running；确认 IP 与端口；检查 TrueNAS 防火墙/网络 ACL 及路由器隔离（AP 隔离、客户端隔离）；在 NAS 本机用 `curl http://127.0.0.1:8787/api/health` 验证。如曾改端口映射，使用新的宿主端口。 |
| 登录成功后又跳回登录页 / 一直提示未登录 | `COOKIE_SECURE=true` 时 Cookie 只通过 HTTPS 发送，而管理台默认是纯 HTTP。请把 `COOKIE_SECURE` 设为 `"false"` 并重启应用，同时清除浏览器中该站点的旧 Cookie。只有管理台确实通过 HTTPS 反向代理访问时才设为 `true`。 |
| 忘记管理员密码 | 当前版本没有命令行重置密码工具。可停止应用 → 备份并移走数据目录中的 `routebeacon.db`、`routebeacon.db-wal`、`routebeacon.db-shm` → 确认 `ADMIN_PASSWORD` 已设为你想要的强密码 → 启动应用，会用环境变量重新初始化管理员。**这会丢失全部配置、上游、统计与历史，务必先备份。** |
| 所有上游都显示不健康，流量走了直连 | 1）检查「系统设置」中的探测 URL：默认 `https://www.gstatic.com/generate_204` 在部分网络不可达，可改成 NAS 上能访问的 2xx/3xx HTTP/HTTPS 地址；2）探测是**经各出口**发起的：若上游本身连不上探测 URL 也会失败，可在「代理源」对单个源点「测试」；3）核对上游 host/port、协议类型（HTTP/SOCKS5）、用户名/密码；HTTP 上游必须支持 `CONNECT` 才能承载 HTTPS/任意 TCP；4）新添加或改动过操作字段的上游初始为不健康，需要连续成功达到「成功阈值」（默认 2 次）才上线，可等待一轮探测或点击立即探测；5）确认没有误开「关闭直连回退」且上游确实可用，否则 auto 无可用源时会回退直连（这是预期行为）；6）`manual` 手动模式不看健康状态也不回退，所选源不可用会直接失败。 |
| 客户端无法访问某些站点/应用 | 先看「连接明细」与「事件日志」：是路由到直连还是上游、是否有失败原因。RouteBeacon 不缓存、不解密 TLS、不做内容过滤；目标站点是否可达取决于所选出口。UDP/QUIC 类流量（HTTP/3、游戏、语音）不在支持范围。 |
| 时间显示不对 | 容器内时区由 `TZ` 控制（示例为 `Asia/Shanghai`，镜像已安装 tzdata）；控制台页面中的时间按浏览器本地时区显示。若你改了 `TZ`，重新部署应用生效。 |
| 想用 UDP / 游戏 / QUIC 类应用 | 不支持。SOCKS5 仅 TCP CONNECT（无 UDP ASSOCIATE、无 BIND），HTTP 代理仅处理 TCP。UDP/QUIC 不会被 RouteBeacon 代理；客户端可能回退 TCP/HTTPS、直接直连或失败，因此也无法保证隐藏真实 IP。需要 UDP 的场景请另用支持 UDP 的方案，或让客户端在直连/代理间自行选择。 |
| 日志中出现 `明文 WebSocket 升级暂不支持` | 明文 `ws://` 的 Upgrade 代理不支持；请使用 `wss://`（经 CONNECT 隧道）或走直连，详见根目录 README。 |
| 容器日志在哪里看 | 在 TrueNAS 应用详情/日志页面查看；若开放了 SSH 与 Docker CLI，也可用 `docker ps`、`docker logs <容器名>`（容器运行时入口随 SCALE 版本变化，待实机验证）。 |

---

## 10. 安全清单（TrueNAS 部署）

- [ ] 管理台（8787）与代理端口（8080/1080）**只在可信局域网开放**，不要在路由器上做公网端口映射；有条件时用防火墙限制来源。
- [ ] `ADMIN_PASSWORD` 为随机强密码；首次登录后在控制台改密。
- [ ] 在「系统设置」开启**入站代理鉴权**并设置独立代理账号，尤其是 NAS 上有其它不受信设备或访客网络时。
- [ ] 不需要 UDP/QUIC 代理；需要的话另寻方案。
- [ ] 数据目录与备份文件当作敏感凭据保护（含明文上游密码）；不要放在 SMB/NFS 共享上。
- [ ] 定期升级并关注基础镜像与依赖（项目零 npm 依赖，但仍需关注 Node 24 镜像更新与发布说明）。
- [ ] 仓库根目录 [`SECURITY.md`](../../SECURITY.md) 说明了负责任披露方式。

---

**再次说明：** 本文档中的 TrueNAS 界面名称、Registry 凭据入口、Compose 字段支持、升级与日志查看方式均**未在 TrueNAS SCALE 27.0.0 实机验证**；如实际界面与本文不同，请以你的 TrueNAS 版本为准，并欢迎反馈修正。
