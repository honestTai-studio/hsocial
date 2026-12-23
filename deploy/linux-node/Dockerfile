# hsocial Linux 无头节点 + 可选私有零知识中继镜像（多阶段生产构建：剥离开发开关 + 严禁包含桌面 Bridge + 非 root 运行）
FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY packages ./packages
COPY src ./src
COPY assets ./assets
COPY static ./static
COPY scripts ./scripts
COPY desktop/package.json desktop/package-lock.json ./desktop/
COPY desktop/bridge ./desktop/bridge
COPY desktop/scripts/pack-linux-daemon.mjs ./desktop/scripts/pack-linux-daemon.mjs
COPY desktop/pack.config.json ./desktop/pack.config.json

# Headless builds use esbuild's platform package, not the desktop-only PTY.
RUN npm ci --no-audit --no-fund \
  && npm ci --prefix desktop --ignore-scripts --no-audit --no-fund \
  && npm run build \
  && HSOCIAL_SKIP_ROOT_BUILD=1 node desktop/scripts/pack-linux-daemon.mjs --with-node-modules --out /app/dist-linux

FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    HSOCIAL_HOME=/var/lib/hsocial \
    HSOCIAL_DAEMON_HOST_NAME=hsocial-linux \
    HSOCIAL_LAN_PORT=18642 \
    HSOCIAL_RELAY_PORT=18640

WORKDIR /app
COPY --from=build /app/dist-linux ./dist-linux

RUN install -d -m 0700 -o node -g node /var/lib/hsocial \
  && node --input-type=module -e "import { spawn } from 'node:child_process'; await import('./dist-linux/daemon.js'); await new Promise((res, rej) => { const c = spawn(process.execPath, ['./dist-linux/relay-server.js', '--host', '127.0.0.1', '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] }); let b = ''; c.stdout.on('data', async (d) => { b += d; const i = b.indexOf('\n'); if (i < 0) return; const info = JSON.parse(b.slice(0, i)); const r = await fetch(info.origin + '/v1/ping'); c.kill('SIGTERM'); if (r.status === 204) res(); else rej(new Error('ping ' + r.status)); }); c.on('error', rej); setTimeout(() => { c.kill('SIGKILL'); rej(new Error('timeout')); }, 8000); })"

USER node

VOLUME ["/var/lib/hsocial"]
EXPOSE 18640 18642

ENTRYPOINT ["node", "/app/dist-linux/daemon.js"]
CMD ["start"]
