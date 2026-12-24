#!/usr/bin/env bash
set -euo pipefail

# hsocial Linux 无头节点 systemd 一键安装脚本（Ubuntu / Debian / Rocky）
# 用法：
#   sudo bash deploy/linux-node/install-systemd.sh [--user ubuntu] [--with-relay] [--origin https://relay.example.com] [--name my-linux]

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NODE_BIN="$(command -v node || true)"
RUN_USER="${SUDO_USER:-$USER}"
SERVICE_NAME="hsocial-daemon"
WITH_RELAY=""
RELAY_ORIGIN=""
HOST_NAME=""
LAN_HOST=""
ALLOW_ROOT="0"
PREBUILT="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) RUN_USER="$2"; shift 2 ;;
    --with-relay) WITH_RELAY="1"; shift ;;
    --no-relay) WITH_RELAY="0"; shift ;;
    --origin) RELAY_ORIGIN="$2"; shift 2 ;;
    --name) HOST_NAME="$2"; shift 2 ;;
    --lan-host) LAN_HOST="$2"; shift 2 ;;
    --allow-root) ALLOW_ROOT="1"; shift ;;
    --prebuilt) PREBUILT="1"; shift ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js (>= 22) is required." >&2
  exit 1
fi

if ! "$NODE_BIN" -e "const v=process.versions.node; if(!/^\d+\.\d+\.\d+$/.test(v)) process.exit(1); const [ma,mi,pa]=v.split('.').map(Number); const ok=(ma===22&&(mi>22||(mi===22&&pa>=2)))||(ma===24&&mi>=15)||ma>=26; process.exit(ok?0:1)"; then
  echo "Error: Node.js ^22.22.2 || ^24.15.0 || >=26.0.0 (stable release) is required (found v$("$NODE_BIN" -p "process.versions.node"))." >&2
  exit 1
fi

if [[ "$RUN_USER" == "root" && "$ALLOW_ROOT" != "1" ]]; then
  echo "Error: Refusing to install daemon as root by default. Pass --user <non-root-user> (or --allow-root if intentional)." >&2
  exit 1
fi

RUN_GROUP="$(id -gn "$RUN_USER")"
RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"
if [[ -z "$RUN_HOME" ]]; then
  echo "Error: Could not resolve home directory for user ${RUN_USER}." >&2
  exit 1
fi

# 构建生产 Linux 守护进程包（剥离开发授权开关并锁定生产公钥，不暴露桌面 Bridge 入口）
# --prebuilt：桌面端已经把构建好的运行时放进 desktop/dist-linux，不再重新构建。
if [[ "$PREBUILT" == "1" ]]; then
  if [[ ! -f "${REPO_DIR}/desktop/dist-linux/daemon.js" ]]; then
    echo "Error: --prebuilt was given but ${REPO_DIR}/desktop/dist-linux/daemon.js is missing." >&2
    exit 1
  fi
elif ! (cd "$REPO_DIR" && HSOCIAL_SKIP_ROOT_BUILD=1 "$NODE_BIN" ./desktop/scripts/pack-linux-daemon.mjs --with-node-modules); then
  echo "Error: Linux production daemon build failed. Run 'npm ci && npm ci --prefix desktop --ignore-scripts && npm run build' in ${REPO_DIR} first." >&2
  exit 1
fi
DAEMON_BUNDLE="${REPO_DIR}/desktop/dist-linux/daemon.js"

ENV_FILE="/etc/${SERVICE_NAME}.env"
if [[ ! -f "$ENV_FILE" ]]; then
  install -m 600 /dev/null "$ENV_FILE"
  cat > "$ENV_FILE" <<EOF
HSOCIAL_HOME=${RUN_HOME}/.hsocial
HSOCIAL_DAEMON_HOST_NAME=${HOST_NAME:-$(hostname -s)}
HSOCIAL_LAN_PORT=18642
HSOCIAL_LAN_ADVERTISE_HOST=${LAN_HOST}
HSOCIAL_DAEMON_WITH_RELAY=${WITH_RELAY:-0}
HSOCIAL_RELAY_PORT=18640
HSOCIAL_RELAY_PUBLIC_ORIGIN=${RELAY_ORIGIN}
# 内置中继访问密钥由守护进程在 ${RUN_HOME}/.hsocial/daemon/relay.json (0600) 自动生成与轮换，避免环境变量覆盖导致轮换重启回退。
HSOCIAL_RELAY_ALLOWED_HOSTS=
EOF
  chown "${RUN_USER}:${RUN_GROUP}" "$ENV_FILE"
  echo "Created ${ENV_FILE} (mode 0600)."
else
  # 若用户重跑安装脚本并传入显式参数，原地安全更新对应配置项（P1-13）
  update_env() {
    local k="$1" v="$2"
    if grep -q "^${k}=" "$ENV_FILE"; then
      sed -i "s|^${k}=.*|${k}=${v}|" "$ENV_FILE"
    else
      printf '%s=%s\n' "$k" "$v" >> "$ENV_FILE"
    fi
  }
  # Installed again under another login: that user may not read the old data, and the service would never start.
  DATA_HOME="$(sed -n 's/^HSOCIAL_HOME=//p' "$ENV_FILE" | tail -n 1)"
  if [[ -z "$DATA_HOME" || ( -e "$DATA_HOME" && "$(stat -c %U "$DATA_HOME")" != "$RUN_USER" ) ]]; then
    update_env "HSOCIAL_HOME" "${RUN_HOME}/.hsocial"
    echo "Data directory is now ${RUN_HOME}/.hsocial (was ${DATA_HOME:-unset}; the old files are kept)."
  fi
  [[ -n "$HOST_NAME" ]] && update_env "HSOCIAL_DAEMON_HOST_NAME" "$HOST_NAME"
  [[ -n "$LAN_HOST" ]] && update_env "HSOCIAL_LAN_ADVERTISE_HOST" "$LAN_HOST"
  [[ -n "$WITH_RELAY" ]] && update_env "HSOCIAL_DAEMON_WITH_RELAY" "$WITH_RELAY"
  [[ -n "$RELAY_ORIGIN" ]] && update_env "HSOCIAL_RELAY_PUBLIC_ORIGIN" "$RELAY_ORIGIN"
  chmod 600 "$ENV_FILE"
  chown "${RUN_USER}:${RUN_GROUP}" "$ENV_FILE"
fi

UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
SERVICE_PATH="$(dirname "$NODE_BIN"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
cat > "$UNIT_FILE" <<EOF
[Unit]
Description=hsocial Headless Linux Node & Peer Mesh Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_GROUP}
WorkingDirectory=${REPO_DIR}
Environment=HOME=${RUN_HOME}
Environment=PATH=${SERVICE_PATH}
EnvironmentFile=${ENV_FILE}
UMask=0077
ExecStart=${NODE_BIN} ${DAEMON_BUNDLE} start
Restart=on-failure
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"
systemctl restart "${SERVICE_NAME}"
systemctl status --no-pager "${SERVICE_NAME}" || true
echo ""
echo "Next steps:"
echo "  1. Register a project:                 sudo -u ${RUN_USER} ${NODE_BIN} ${DAEMON_BUNDLE} projects add /path/to/repo"
echo "  2. Check node status:                  sudo -u ${RUN_USER} ${NODE_BIN} ${DAEMON_BUNDLE} status"
echo "  3. Generate QR / code:                 sudo -u ${RUN_USER} ${NODE_BIN} ${DAEMON_BUNDLE} pair"
echo "  4. Approve 6-digit PIN:                sudo -u ${RUN_USER} ${NODE_BIN} ${DAEMON_BUNDLE} approve <6-digit-code> --grant confirm_writes"
