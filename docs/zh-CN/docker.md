# Docker 运行指南

[English](../en/docker.md) · **简体中文**

仓库提供多阶段构建的 [Dockerfile](../../Dockerfile) 与 [compose.yaml](../../compose.yaml)，支持以非 root 用户在容器中运行核心 `hsocial` CLI。

## 构建与自检

```bash
docker build -t hsocial:local .
docker run --rm hsocial:local version
docker run --rm hsocial:local doctor
```

## 持久化配置、插件与凭证

镜像内默认设置 `HSOCIAL_HOME=/data`，挂载 `/data` 即可持久化 `config.toml`、外部插件（`/data/plugins/`）与本地账号凭证：

```bash
# 方式 1：使用 Docker 命名卷
docker volume create hsocial-data
docker run --rm -v hsocial-data:/data hsocial:local config set timeout 45
docker run --rm -v hsocial-data:/data hsocial:local platforms

# 方式 2：挂载宿主机目录并以当前 Linux UID/GID 运行
mkdir -m 700 data work
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/data:/data" \
  -v "$PWD/work:/work" \
  hsocial:local doctor
```

## 使用 Docker Compose

```bash
docker compose run --rm hsocial doctor
docker compose run --rm hsocial platforms
```

> 如需在服务器上部署 7×24 运行的 **Linux 无头执行节点 + 私有零知识 WebSocket 中继**（供桌面端与手机配对），请查阅 [deploy/linux-node/README.zh-CN.md](../../deploy/linux-node/README.zh-CN.md)。
