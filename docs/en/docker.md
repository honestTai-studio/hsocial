# Docker Usage

**English** · [简体中文](../zh-CN/docker.md)

The repository ships with a multi-stage [Dockerfile](../../Dockerfile) and [compose.yaml](../../compose.yaml) for running the core `hsocial` CLI in containers without root privileges.

## Build & Verify

```bash
docker build -t hsocial:local .
docker run --rm hsocial:local version
docker run --rm hsocial:local doctor
```

## Persist Configuration, Plugins & Credentials

Mount `/data` (mapped to `HSOCIAL_HOME=/data` inside the image) to keep `config.toml`, installed plugins (`/data/plugins/`), and saved credentials across runs:

```bash
# Option 1: Docker named volume
docker volume create hsocial-data
docker run --rm -v hsocial-data:/data hsocial:local config set timeout 45
docker run --rm -v hsocial-data:/data hsocial:local platforms

# Option 2: Host bind mount running as your current Linux UID/GID
mkdir -m 700 data work
docker run --rm --user "$(id -u):$(id -g)" \
  -v "$PWD/data:/data" \
  -v "$PWD/work:/work" \
  hsocial:local doctor
```

## Using Docker Compose

```bash
docker compose run --rm hsocial doctor
docker compose run --rm hsocial platforms
```

> Looking to deploy a 24/7 **headless Linux execution node + self-hosted zero-knowledge WebSocket relay** for desktop & mobile pairing? Use [deploy/linux-node/README.md](../../deploy/linux-node/README.md) instead.
