# syntax=docker/dockerfile:1

FROM node:24.22.1-bookworm-slim AS build
RUN corepack enable
WORKDIR /repo

# 先复制依赖清单，利用 Docker 层缓存；lockfile 变化才重新安装。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/plugin/package.json apps/plugin/package.json
RUN pnpm install --frozen-lockfile

# 插件构建会将根许可证随安装包分发。
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY packages ./packages
COPY apps ./apps
RUN pnpm -r build
RUN pnpm --filter @siyuan-publish/server deploy --prod /out

FROM node:24.22.1-bookworm-slim AS runtime
# 分享卡要把中文标题渲染成 PNG；slim 镜像不带字体，缺字体会输出空白图。
RUN apt-get update && apt-get install -y --no-install-recommends fonts-wqy-zenhei \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    DATA_DIR=/data
WORKDIR /app

COPY --from=build /out ./
COPY --from=build /repo/LICENSE /repo/THIRD_PARTY_NOTICES.md ./
COPY --from=build /repo/apps/server/migrations ./migrations

# 具名卷首次挂载时会继承镜像目录权限；bind mount 需部署者自行 chown。
RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 8080
VOLUME ["/data"]
CMD ["node", "dist/index.js"]
