# hsocial 的容器镜像：打出 hsocial-cli 核心包并全局安装，运行镜像不含源码和开发依赖。
#
#   docker build -t hsocial .
#   docker run --rm -it -v hsocial-data:/data hsocial doctor
#   docker run --rm -v hsocial-data:/data hsocial platforms

ARG NODE_VERSION=24

# ---------------------------------------------------------------- 打包
FROM node:${NODE_VERSION}-bookworm-slim AS pack
WORKDIR /src

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm pack --silent \
 && mkdir /out && mv ./*.tgz /out/

# ---------------------------------------------------------------- 运行
FROM node:${NODE_VERSION}-bookworm-slim

LABEL org.opencontainers.image.title="hsocial" \
      org.opencontainers.image.description="hsocial：开源个人 Agent 工作台、纯 CLI 与 MCP 运行时" \
      org.opencontainers.image.source="https://github.com/honestTai-studio/hsocial" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

COPY --from=pack /out/ /tmp/pkgs/
RUN npm install -g --no-audit --no-fund /tmp/pkgs/hsocial-cli-*.tgz \
 && rm -rf /tmp/pkgs /root/.npm \
 && mkdir -p /data /work && chmod 700 /data

# 登录态、配置、插件都在 /data（~/.hsocial），挂一个卷保存；下载的文件默认写到工作目录 /work。
ENV HSOCIAL_HOME=/data \
    TZ=Asia/Shanghai
VOLUME ["/data"]
WORKDIR /work

ENTRYPOINT ["hsocial"]
CMD ["--help"]
