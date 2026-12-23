# hsocial Linux 无头执行节点与自建零知识中继

[English](README.md) · **简体中文**

让任意一台 Linux VPS、家庭小主机或 NAS 成为 7×24 常驻的 **hsocial 执行节点**，并可同时作为你所有设备的**私有零知识 WebSocket 中继**。

## 核心特性

- **Noise IK / IKpsk1 端到端加密**：与 macOS / Windows 桌面端及移动端共享同一套端到端加密传输协议。
- **一机两用（可选 `--with-relay`）**：无需依赖任何第三方托管中继，让手机 4G/5G 与跨网电脑扫码秒连。
  - **安全边界**：已建立的加密会话流量均为**零知识盲转密文**（中继无法读取对话内容、凭证或文件），仅可见连接元数据（主机 ID 与上下线时间）；启用 8 位配对短码时，中继会在 5 分钟 TTL 内临时保存一次性配对链接，仍须两端人工核对 6 位 Noise 握手确认码才完成配对。
- **纯局域网 / Tailscale 直连模式**：不配置公网域名时，也可通过局域网或 Tailscale（`100.64.0.0/10`）直连 TCP `18642`。
- **跨机 Agent 协作**：配对后，桌面端与手机端可直接查看或发起远端会话、审查 Git 改动、预览 `exports/` 交付物，并通过 `workbench_agents` 跨机派发任务。

---

## 方式 A：Docker Compose（推荐，非 root 运行）

```bash
cd deploy/linux-node

# 如在 Docker bridge 模式下使用局域网或 Tailscale 直连，请声明宿主机 IP：
# export HSOCIAL_LAN_ADVERTISE_HOST=192.168.x.x

docker compose up -d --build
```

生成配对二维码与 8 位短码：

```bash
docker exec -it hsocial-node node /app/dist-linux/daemon.js pair
```

核对两端 6 位确认码一致后审批加入（电脑/Linux 节点可授予 `readonly` / `confirm_writes` / `full`，手机端上限锁定为 `confirm_writes`）：

```bash
docker exec -it hsocial-node node /app/dist-linux/daemon.js requests
docker exec -it hsocial-node node /app/dist-linux/daemon.js approve <6位确认码> --grant confirm_writes
```

---

## 方式 B：裸机 `systemd` 部署

> 注意：构建独立 Linux 节点包需要 `desktop/` 的打包依赖（`esbuild`），请勿使用 `--omit=dev`。

```bash
# 在仓库根目录执行
npm ci && npm ci --prefix desktop --ignore-scripts && npm run build

sudo bash deploy/linux-node/install-systemd.sh \
  --user <非root用户名> \
  --with-relay \
  --origin https://relay.example.com \
  --name prod-linux
```

配合宿主机 Caddy（参考 [Caddyfile.example](Caddyfile.example)）将 `https://relay.example.com` 反向代理至 `127.0.0.1:18640` 即可实现全端跨网连接。

---

## 注册项目与管理共享

请确保执行环境中已安装并登录所需的 Agent（如 `codex`、`claude`），Docker 部署时需将项目目录挂载到容器并保证 `node` 用户具备读写权限。

```bash
# 注册项目（下方 prj_example 请替换为返回的实际项目 ID）
docker exec -it hsocial-node node /app/dist-linux/daemon.js projects add /projects/studio --name Studio
docker exec -it hsocial-node node /app/dist-linux/daemon.js projects list --agent codex
```

以下两项共享开关默认**关闭**，传入 `off` 可随时关闭：

```bash
# 允许具备写权限的配对设备审查已跟踪文件的 Git 差异
docker exec -it hsocial-node node /app/dist-linux/daemon.js projects review prj_example on

# 允许配对设备预览和下载 exports/ 中的交付文件
docker exec -it hsocial-node node /app/dist-linux/daemon.js projects exports prj_example on
```

`systemd` 部署时，请使用服务账号执行 `node desktop/dist-linux/daemon.js` 及相同子命令。更多按作用域导入第三方 MCP（`mcp add`）与设备权限管理命令见 [desktop/README.zh-CN.md](../../desktop/README.zh-CN.md)。

---

## 独立中继模式

仅启动零知识中继服务（不启动 Agent 执行节点）：

```bash
node /app/dist-linux/relay-server.js \
  --host 127.0.0.1 \
  --port 18640 \
  --origin https://relay.example.com \
  --access-key hrk_<43字符密钥> \
  --allowed-hosts <你的hostId1>,<你的hostId2> \
  --trust-proxy
```
