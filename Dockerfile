# RouteBeacon 容器镜像
# 纯 Node.js 24，零 npm 依赖：无需 npm install，也不复制任何 lockfile/依赖目录。
FROM node:24-bookworm-slim

# tzdata 让 TZ=Asia/Shanghai 在容器内真正生效（基础精简镜像默认不含时区数据）。
RUN apt-get update \
    && apt-get install -y --no-install-recommends tzdata \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    DATA_DIR=/app/data

WORKDIR /app

# 只复制运行所需文件（数据目录、测试、文档、部署文件等由 .dockerignore 排除）。
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public

# 数据目录归非 root 用户 node（uid/gid 1000）所有；将宿主目录挂载到 /app/data 时请保证该用户可写。
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

EXPOSE 8787 8080 1080
VOLUME ["/app/data"]

# 管理 API 健康检查（默认管理端口 8787；如修改 ADMIN_PORT 需同步调整此 URL）。
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/health', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

STOPSIGNAL SIGTERM
CMD ["node", "src/index.js"]
