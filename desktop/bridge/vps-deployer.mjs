import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact } from '../../dist/core/log.js'
import { AGENT_LIFECYCLE_CATALOG } from './agent-manager.mjs'

const SAFE_HOST_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*|\[?[0-9a-fA-F:]+\]?)$/
const SAFE_USER_RE = /^[a-zA-Z_][a-zA-Z0-9._-]{0,31}$/
const SAFE_NODE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,38}[A-Za-z0-9])?$/
const SAFE_ORIGIN_RE = /^https?:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?$/
const SAFE_HOST_ID_RE = /^[a-z2-7]{26}$/
const RESULT_MARKER = '@@HSOCIAL_DEPLOY_RESULT@@'
const SECRET_SCRUB_RE = /(?:hrk_[A-Za-z0-9_-]{20,}|hsocial:\/\/pair#[^\s'"]+|@@HSOCIAL_DEPLOY_RESULT@@[^\n]*)/g
const MAX_LOG_LINES = 400
const DEPLOY_TIMEOUT_MS = 12 * 60_000
const PROBE_TIMEOUT_MS = 18_000
const RELAY_READY_TIMEOUT_MS = 90_000

/** The server runtime packed into this app. Missing when running from source: the server then builds the public repository. */
export function readServerBundle(file = fileURLToPath(new URL('./linux-node.tgz', import.meta.url))) {
  return existsSync(file) ? readFileSync(file) : null
}

export const VPS_DEPLOYABLE_AGENTS = Object.freeze(
  Object.values(AGENT_LIFECYCLE_CATALOG)
    .filter((a) => a.supportsAutoInstall && a.strategy === 'npm' && a.npmPackage)
    .map((a) => ({
      id: a.id,
      name: a.name,
      npmPackage: a.npmPackage,
      binary: a.binaryNames[0] || a.id,
    })),
)

const AGENT_MAP = new Map(VPS_DEPLOYABLE_AGENTS.map((a) => [a.id, a]))

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

export function scrubDeployLine(line) {
  const cleaned = String(line || '')
    .replace(/\r/g, '')
    .replace(SECRET_SCRUB_RE, '[REDACTED]')
  return redact(cleaned)
}

export function listLocalSshKeys() {
  const sshDir = join(homedir(), '.ssh')
  const keys = []
  if (!existsSync(sshDir)) return keys
  try {
    const entries = readdirSync(sshDir)
    const preferred = ['id_ed25519', 'id_rsa', 'id_ecdsa', 'id_dsa']
    const candidates = entries.filter((name) => {
      if (name.startsWith('.') || name.endsWith('.pub')) return false
      if (['known_hosts', 'known_hosts.old', 'authorized_keys', 'config', 'environment'].includes(name)) return false
      const full = join(sshDir, name)
      try {
        const st = statSync(full)
        return st.isFile() && st.size > 0 && st.size < 32_768
      } catch {
        return false
      }
    })
    candidates.sort((a, b) => {
      const ia = preferred.indexOf(a)
      const ib = preferred.indexOf(b)
      if (ia >= 0 && ib >= 0) return ia - ib
      if (ia >= 0) return -1
      if (ib >= 0) return 1
      return a.localeCompare(b)
    })
    for (const name of candidates.slice(0, 12)) {
      keys.push({ name, path: `~/.ssh/${name}` })
    }
  } catch {}
  return keys
}

export function normalizeSshTarget(raw = {}) {
  const host = String(raw.host || '').trim()
  if (!host || host.startsWith('-') || host.length > 253 || !SAFE_HOST_RE.test(host)) {
    throw new Error('请输入有效的服务器 IP 或域名')
  }
  const port = raw.port === undefined || raw.port === '' ? 22 : Number(raw.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SSH 端口须为 1-65535 之间的整数')
  }
  const username = String(raw.username || 'root').trim()
  if (!SAFE_USER_RE.test(username)) {
    throw new Error('SSH 用户名格式无效')
  }
  const authMode = ['keyfile', 'keytext', 'agent', 'password'].includes(raw.authMode) ? raw.authMode : 'keyfile'
  let keyPath = ''
  let privateKey = ''
  let password = ''
  if (authMode === 'keyfile') {
    const rawKeyPath = String(raw.keyPath || '').trim()
    if (!rawKeyPath) throw new Error('请选择本机 SSH 私钥文件，或切换为 SSH Agent / 密码认证')
    keyPath = rawKeyPath.startsWith('~/') ? join(homedir(), rawKeyPath.slice(2)) : resolve(rawKeyPath)
    if (!existsSync(keyPath) || !statSync(keyPath).isFile()) {
      throw new Error(`找不到 SSH 私钥文件：${rawKeyPath}`)
    }
  } else if (authMode === 'keytext') {
    privateKey = String(raw.privateKey || '').trim()
    if (!privateKey || !/PRIVATE KEY/.test(privateKey) || privateKey.length > 32_768) {
      throw new Error('请粘贴有效的 PEM / OpenSSH 私钥文本')
    }
  } else if (authMode === 'password') {
    password = String(raw.password || '')
    if (!password || password.length > 512) {
      throw new Error('请输入 SSH 登录密码')
    }
  }
  return { host, port, username, authMode, keyPath, privateKey, password }
}

/**
 * The https address a new relay gets when the user only types the server address.
 * Relays on the internet must use https, and a bare IP cannot get a certificate that every
 * phone trusts, so an IP uses its sslip.io name (it resolves to the same IP, no account needed).
 * Returns '' for a server in the local network: it needs no certificate.
 */
export function automaticRelayOrigin(host) {
  const name = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (/^(?:127|10)\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\.|^localhost$|\.local$|^::1$|^f[cd][0-9a-f]{2}:|^fe80:/.test(name)) return ''
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) return `https://${name.replaceAll('.', '-')}.sslip.io`
  if (name.includes(':')) return `https://${`${name}`.replace(/^::/, '0::').replace(/::$/, '::0').replaceAll(':', '-')}.sslip.io`
  return name.includes('.') ? `https://${name}` : ''
}

export function normalizeDeployOptions(raw = {}) {
  const role = ['both', 'relay', 'node', 'agents'].includes(raw.role) ? raw.role : 'both'
  const ssh = normalizeSshTarget(raw)
  const runtime = raw.runtime === 'docker' ? 'docker' : 'systemd'
  const grant = ['readonly', 'confirm_writes', 'full'].includes(raw.grant) ? raw.grant : 'confirm_writes'
  const nodeNameRaw = String(raw.nodeName || '').trim() || `vps-${ssh.host.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 18)}`
  const nodeName = nodeNameRaw.replace(/^-+|-+$/g, '') || 'linux-vps'
  if (!SAFE_NODE_NAME_RE.test(nodeName)) {
    throw new Error('节点名称仅支持 1-40 位字母、数字、点、下划线和连字符')
  }
  const autoOrigin = raw.relayExpose === 'auto' ? automaticRelayOrigin(ssh.host) : ''
  const relayExpose = raw.relayExpose === 'ip' || (raw.relayExpose === 'auto' && !autoOrigin) ? 'ip' : 'domain'
  const relayPort = raw.relayPort === undefined || raw.relayPort === '' ? 18640 : Number(raw.relayPort)
  if (!Number.isInteger(relayPort) || relayPort < 1024 || relayPort > 65535) {
    throw new Error('中继监听端口须为 1024-65535 之间的整数')
  }
  let relayOrigin = ''
  if (role === 'relay' || role === 'both') {
    if (relayExpose === 'domain') {
      const originRaw = autoOrigin || String(raw.relayDomain || '').trim().replace(/\/+$/, '')
      if (!SAFE_ORIGIN_RE.test(originRaw)) {
        throw new Error('请填写规范的中继域名（例如 https://relay.yourdomain.com），或切换为「直接 IP + 端口」模式')
      }
      relayOrigin = originRaw
    } else {
      const cleanHost = ssh.host.includes(':') && !ssh.host.startsWith('[') ? `[${ssh.host}]` : ssh.host
      relayOrigin = `http://${cleanHost}:${relayPort}`
    }
  }
  const relayName = String(raw.relayName || '').trim() || (role === 'relay' ? `${ssh.host} 私有中继` : `${nodeName} 私有中继`)
  const rawAgents = Array.isArray(raw.installAgents) ? raw.installAgents : []
  const installAgents = [...new Set(rawAgents.map((id) => String(id).trim()).filter((id) => AGENT_MAP.has(id)))]
  if (role === 'agents' && installAgents.length === 0) {
    throw new Error('请至少选择一个要一键安装的 AI 智能体')
  }
  const rawAllowedHosts = Array.isArray(raw.allowedHosts)
    ? raw.allowedHosts
    : typeof raw.allowedHosts === 'string'
      ? raw.allowedHosts.split(/[\s,]+/)
      : []
  const allowedHosts = [...new Set(rawAllowedHosts.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))]
  for (const h of allowedHosts) {
    if (!SAFE_HOST_ID_RE.test(h)) {
      throw new Error(`设备白名单包含无效的 hostId：${h}（应为 26 位小写 base32 标识）`)
    }
  }
  return {
    role,
    ssh,
    runtime,
    grant,
    nodeName,
    relayExpose,
    relayPort,
    relayOrigin,
    relayName,
    autoActivateRelay: raw.autoActivateRelay !== false,
    autoPairNode: raw.autoPairNode !== false,
    installAgents,
    hardenSandbox: raw.hardenSandbox !== false,
    hardenFirewall: raw.hardenFirewall !== false,
    // Turning on a firewall that was off can cut off other sites on the server, so it can be left alone.
    enableFirewall: raw.enableFirewall !== false,
    autoInstallCaddy: raw.autoInstallCaddy !== false,
    allowedHosts,
  }
}

/** Builds a clean, auditable remote bash script for the requested VPS role & AI agent selections. */
export function buildVpsInstallScript(opts, { forPreview = false, bundle = null } = {}) {
  const {
    role,
    runtime,
    nodeName,
    relayExpose,
    relayPort,
    relayOrigin,
    installAgents,
    hardenSandbox = true,
    hardenFirewall = true,
    autoInstallCaddy = true,
    allowedHosts = [],
  } = opts
  const needRelay = role === 'relay' || role === 'both'
  const needNode = role === 'node' || role === 'both'
  const agentSpecs = installAgents.map((id) => AGENT_MAP.get(id)).filter(Boolean)
  const npmPackages = agentSpecs.map((a) => a.npmPackage)
  const allowedHostsCsv = allowedHosts.join(',')
  // Docker builds its image from the repository.
  const sendsBundle = Boolean(bundle) && !(needNode && runtime === 'docker')

  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'export DEBIAN_FRONTEND=noninteractive',
    'export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"',
    '',
    'if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo -n"; fi',
    'log() { printf "[hsocial-vps] %s\\n" "$1"; }',
    '',
    'log "STEP:env 检查系统与基础工具..."',
    'ARCH="$(uname -m)"',
    'case "$ARCH" in',
    '  x86_64|amd64) NODE_ARCH="x64" ;;',
    '  aarch64|arm64) NODE_ARCH="arm64" ;;',
    '  *) echo "不支持的 CPU 架构: $ARCH" >&2; exit 1 ;;',
    'esac',
    '',
    'if ! command -v curl >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1 || ! command -v tar >/dev/null 2>&1; then',
    '  if command -v apt-get >/dev/null 2>&1; then',
    '    $SUDO apt-get update -qq && $SUDO apt-get install -y -qq curl git ca-certificates tar xz-utils >/dev/null',
    '  elif command -v dnf >/dev/null 2>&1; then',
    '    $SUDO dnf install -y -q curl git ca-certificates tar xz >/dev/null',
    '  elif command -v yum >/dev/null 2>&1; then',
    '    $SUDO yum install -y -q curl git ca-certificates tar xz >/dev/null',
    '  fi',
    'fi',
    '',
    'log "STEP:node 检测或安装 Node.js 24 LTS..."',
    'NODE_OK=0',
    'if command -v node >/dev/null 2>&1; then',
    '  if node -e "const v=process.versions.node; const [ma,mi,pa]=v.split(\'.\').map(Number); process.exit(((ma===22&&(mi>22||(mi===22&&pa>=2)))||(ma===24&&mi>=15)||ma>=26)?0:1)" 2>/dev/null; then',
    '    NODE_OK=1',
    '  fi',
    'fi',
    'if [ "$NODE_OK" -ne 1 ]; then',
    '  NODE_VER="v24.16.0"',
    '  log "正在安装 Node.js ${NODE_VER} (linux-${NODE_ARCH})..."',
    '  TMP_NODE="/tmp/hsocial-node-${NODE_VER}.tar.xz"',
    '  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-${NODE_ARCH}.tar.xz" -o "$TMP_NODE"',
    '  $SUDO mkdir -p /usr/local/lib/nodejs',
    '  $SUDO rm -rf "/usr/local/lib/nodejs/node-${NODE_VER}-linux-${NODE_ARCH}"',
    '  $SUDO tar -xJf "$TMP_NODE" -C /usr/local/lib/nodejs',
    '  rm -f "$TMP_NODE"',
    '  $SUDO ln -sf "/usr/local/lib/nodejs/node-${NODE_VER}-linux-${NODE_ARCH}/bin/node" /usr/local/bin/node',
    '  $SUDO ln -sf "/usr/local/lib/nodejs/node-${NODE_VER}-linux-${NODE_ARCH}/bin/npm" /usr/local/bin/npm',
    '  $SUDO ln -sf "/usr/local/lib/nodejs/node-${NODE_VER}-linux-${NODE_ARCH}/bin/npx" /usr/local/bin/npx',
    'fi',
    'log "Node.js 就绪: $(node -v)"',
    '',
  ]

  if (npmPackages.length > 0) {
    lines.push(
      `log "STEP:agents 一键安装 AI 智能体 (${agentSpecs.map((a) => a.name).join(', ')})..."`,
      `$SUDO npm install -g ${npmPackages.map(shQuote).join(' ')}`,
      // npm puts them next to its own Node.js, where neither a shell nor the service looks.
      `NPM_BIN="$($SUDO npm prefix -g)/bin"`,
      `for bin in ${agentSpecs.map((a) => shQuote(a.binary)).join(' ')}; do`,
      '  if [ "$NPM_BIN" != /usr/local/bin ] && [ -e "$NPM_BIN/$bin" ]; then $SUDO ln -sf "$NPM_BIN/$bin" "/usr/local/bin/$bin"; fi',
      'done',
      'INSTALLED_AGENTS=""',
      ...agentSpecs.map(
        (a) =>
          `if command -v ${shQuote(a.binary)} >/dev/null 2>&1; then INSTALLED_AGENTS="\${INSTALLED_AGENTS}${a.id},"; log "AI 已就绪: ${a.name} ($(command -v ${shQuote(a.binary)}))"; fi`,
      ),
      '',
    )
  } else {
    lines.push('INSTALLED_AGENTS=""', '')
  }

  lines.push('RELAY_KEY=""', 'PAIR_LINK=""', `RELAY_URL=${shQuote(relayOrigin)}`, '')

  if (needRelay || needNode) {
    if (sendsBundle) {
      lines.push(
        'log "STEP:repo 安装 hsocial 服务端运行时..."',
        'INSTALL_DIR="/opt/hsocial"',
        'APP_DIR="$INSTALL_DIR/desktop/dist-linux"',
        'BUNDLE="$(mktemp)"',
        // One connection, one password: the package travels inside this script.
        `base64 -d > "$BUNDLE" <<'HSOCIAL_BUNDLE'`,
        forPreview ? `（随桌面端附带的运行时，${Math.ceil(bundle.length / 1024)} KB）` : bundle.toString('base64').replace(/.{1,4000}/g, '$&\n').trimEnd(),
        'HSOCIAL_BUNDLE',
        '$SUDO rm -rf "$APP_DIR.new"',
        '$SUDO mkdir -p "$APP_DIR.new" "$INSTALL_DIR/deploy/linux-node"',
        '$SUDO tar -xzf "$BUNDLE" --no-same-owner -C "$APP_DIR.new"',
        'rm -f "$BUNDLE"',
        '$SUDO npm ci --prefix "$APP_DIR.new" --no-audit --no-fund',
        '$SUDO install -m 755 "$APP_DIR.new/install-systemd.sh" "$INSTALL_DIR/deploy/linux-node/install-systemd.sh"',
        '$SUDO rm -rf "$APP_DIR"',
        '$SUDO mv "$APP_DIR.new" "$APP_DIR"',
        '',
      )
    } else {
      lines.push(
        'log "STEP:repo 拉取并构建 hsocial 服务端运行时..."',
        'INSTALL_DIR="/opt/hsocial"',
        'if [ -d "$INSTALL_DIR/.git" ]; then',
        '  $SUDO git -C "$INSTALL_DIR" fetch --depth 1 origin master',
        '  $SUDO git -C "$INSTALL_DIR" reset --hard origin/master',
        'else',
        '  $SUDO rm -rf "$INSTALL_DIR"',
        '  $SUDO git clone --depth 1 https://github.com/honestTai/hsocial.git "$INSTALL_DIR"',
        'fi',
        'cd "$INSTALL_DIR"',
        '$SUDO npm ci --no-audit --no-fund',
        '$SUDO npm ci --prefix desktop --ignore-scripts --no-audit --no-fund',
        '$SUDO npm run build',
        '$SUDO env HSOCIAL_SKIP_ROOT_BUILD=1 node ./desktop/scripts/pack-linux-daemon.mjs --with-node-modules',
        '',
      )
    }
  }

  if (role === 'relay') {
    const bindHost = relayExpose === 'domain' ? '127.0.0.1' : '0.0.0.0'
    const sandboxLines = hardenSandbox
      ? [
          'User=hsocial-relay',
          'Group=hsocial-relay',
          'PrivateTmp=true',
          'ProtectSystem=strict',
          'ProtectHome=true',
          'ProtectKernelTunables=true',
          'ProtectKernelModules=true',
          'ProtectControlGroups=true',
          'RestrictNamespaces=true',
          'RestrictRealtime=true',
          'LockPersonality=true',
          'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX',
          'CapabilityBoundingSet=',
          'AmbientCapabilities=',
          'MemoryMax=512M',
          'TasksMax=256',
          'ReadOnlyPaths=/opt/hsocial',
          'ReadWritePaths=/var/lib/hsocial-relay',
        ]
      : []
    lines.push(
      'log "STEP:service 部署独立零知识中继 systemd 服务（含非 root 降权与沙盒加固）..."',
      ...(hardenSandbox
        ? [
            'if ! id -u hsocial-relay >/dev/null 2>&1; then',
            '  $SUDO useradd --system --no-create-home --shell /usr/sbin/nologin hsocial-relay 2>/dev/null || $SUDO adduser --system --no-create-home --disabled-login --group hsocial-relay',
            'fi',
            'RELAY_OWNER="hsocial-relay:hsocial-relay"',
          ]
        : ['RELAY_OWNER="root:root"']),
      '$SUDO mkdir -p /var/lib/hsocial-relay',
      '$SUDO chown "$RELAY_OWNER" /var/lib/hsocial-relay',
      '$SUDO chmod 700 /var/lib/hsocial-relay',
      'KEY_FILE="/var/lib/hsocial-relay/relay.json"',
      'if [ ! -f "$KEY_FILE" ]; then',
      '  GEN_KEY="$(node -e "const c=require(\'node:crypto\'); console.log(\'hrk_\'+c.randomBytes(32).toString(\'base64url\'))")"',
      '  printf \'{"v":1,"accessKey":"%s"}\\n\' "$GEN_KEY" | $SUDO tee "$KEY_FILE" >/dev/null',
      'fi',
      '$SUDO chown "$RELAY_OWNER" "$KEY_FILE"',
      '$SUDO chmod 600 "$KEY_FILE"',
      'RELAY_KEY="$($SUDO node -e "const fs=require(\'node:fs\'); console.log(JSON.parse(fs.readFileSync(\'/var/lib/hsocial-relay/relay.json\',\'utf8\')).accessKey)")"',
      'ENV_FILE="/etc/hsocial-relay.env"',
      `printf 'RELAY_HOST=${bindHost}\\nPORT=${relayPort}\\nRELAY_PUBLIC_ORIGIN=%s\\nRELAY_ACCESS_KEY=%s\\nRELAY_TRUST_PROXY=%s\\nRELAY_ALLOWED_HOSTS=%s\\n' ${shQuote(relayOrigin)} "$RELAY_KEY" ${shQuote(relayExpose === 'domain' ? '1' : '0')} ${shQuote(allowedHostsCsv)} | $SUDO tee "$ENV_FILE" >/dev/null`,
      '$SUDO chown "$RELAY_OWNER" "$ENV_FILE"',
      '$SUDO chmod 600 "$ENV_FILE"',
      '$SUDO tee /etc/systemd/system/hsocial-relay.service >/dev/null <<\'UNIT\'',
      '[Unit]',
      'Description=hsocial Zero-Knowledge Relay Server',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      ...sandboxLines,
      'EnvironmentFile=/etc/hsocial-relay.env',
      'ExecStart=/usr/local/bin/node /opt/hsocial/desktop/dist-linux/relay-server.js',
      'Restart=on-failure',
      'RestartSec=3',
      'UMask=0077',
      'NoNewPrivileges=true',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      'UNIT',
      '$SUDO sed -i "s|/usr/local/bin/node|$(command -v node)|g" /etc/systemd/system/hsocial-relay.service',
      '$SUDO systemctl daemon-reload',
      '$SUDO systemctl enable hsocial-relay',
      '$SUDO systemctl restart hsocial-relay',
      'sleep 1',
      `curl -fsS "http://127.0.0.1:${relayPort}/healthz" >/dev/null && log "中继本地探活成功 (127.0.0.1:${relayPort}，非 root 沙盒运行中)"`,
      '',
    )
  } else if (needNode) {
    if (runtime === 'docker') {
      lines.push(
        'log "STEP:service 使用 Docker Compose 部署 hsocial 节点..."',
        'if ! command -v docker >/dev/null 2>&1; then echo "未检测到 docker，请先安装 Docker 或改用 systemd 原生部署" >&2; exit 1; fi',
        'cd "$INSTALL_DIR/deploy/linux-node"',
        `printf 'HSOCIAL_DAEMON_HOST_NAME=%s\\nHSOCIAL_DAEMON_WITH_RELAY=%s\\nHSOCIAL_RELAY_PORT=%s\\nHSOCIAL_RELAY_PUBLIC_ORIGIN=%s\\nHSOCIAL_LAN_ADVERTISE_HOST=%s\\n' ${shQuote(nodeName)} ${shQuote(needRelay ? '1' : '0')} ${shQuote(String(relayPort))} ${shQuote(relayOrigin)} ${shQuote(opts.ssh.host)} | $SUDO tee .env >/dev/null`,
        '$SUDO chmod 600 .env',
        '$SUDO docker compose up -d --build',
        'for i in $(seq 1 20); do',
        '  if $SUDO docker exec hsocial-node node /app/dist-linux/daemon.js status >/dev/null 2>&1; then break; fi',
        '  sleep 1',
        'done',
        'PAIR_OUT="$($SUDO docker exec hsocial-node node /app/dist-linux/daemon.js pair --show-link 2>&1 || true)"',
        'PAIR_LINK="$(printf "%s\\n" "$PAIR_OUT" | grep -oE "hsocial://pair#[^[:space:]]+" | head -n 1 || true)"',
      )
      if (needRelay) {
        lines.push(
          'RELAY_KEY="$($SUDO docker exec hsocial-node node -e "const fs=require(\'node:fs\'); try{console.log(JSON.parse(fs.readFileSync(process.env.HOME+\'/.hsocial/daemon/relay.json\',\'utf8\')).accessKey||\'\')}catch{}" 2>/dev/null || true)"',
        )
      }
      lines.push('')
    } else {
      const relayFlag = needRelay ? `--with-relay --origin ${shQuote(relayOrigin)}` : '--no-relay'
      lines.push(
        'log "STEP:service 安装并启动 hsocial-daemon systemd 服务..."',
        'RUN_USER="${SUDO_USER:-$(whoami)}"',
        'ROOT_FLAG=""',
        'if [ "$RUN_USER" = "root" ]; then ROOT_FLAG="--allow-root"; fi',
        `$SUDO bash "$INSTALL_DIR/deploy/linux-node/install-systemd.sh" ${sendsBundle ? '--prebuilt ' : ''}--user "$RUN_USER" $ROOT_FLAG ${relayFlag} --name ${shQuote(nodeName)} --lan-host ${shQuote(opts.ssh.host)}`,
      )
      if (needRelay) {
        const bindHost = relayExpose === 'domain' ? '127.0.0.1' : '0.0.0.0'
        lines.push(
          `if grep -q '^HSOCIAL_RELAY_BIND=' /etc/hsocial-daemon.env; then $SUDO sed -i 's|^HSOCIAL_RELAY_BIND=.*|HSOCIAL_RELAY_BIND=${bindHost}|' /etc/hsocial-daemon.env; else printf 'HSOCIAL_RELAY_BIND=${bindHost}\\n' | $SUDO tee -a /etc/hsocial-daemon.env >/dev/null; fi`,
          ...(relayPort !== 18640 ? [`$SUDO sed -i 's|^HSOCIAL_RELAY_PORT=.*|HSOCIAL_RELAY_PORT=${relayPort}|' /etc/hsocial-daemon.env`] : []),
          ...(allowedHostsCsv
            ? [
                `if grep -q '^HSOCIAL_RELAY_ALLOWED_HOSTS=' /etc/hsocial-daemon.env; then $SUDO sed -i 's|^HSOCIAL_RELAY_ALLOWED_HOSTS=.*|HSOCIAL_RELAY_ALLOWED_HOSTS=${allowedHostsCsv}|' /etc/hsocial-daemon.env; else printf 'HSOCIAL_RELAY_ALLOWED_HOSTS=${allowedHostsCsv}\\n' | $SUDO tee -a /etc/hsocial-daemon.env >/dev/null; fi`,
              ]
            : []),
          '$SUDO systemctl restart hsocial-daemon',
        )
      }
      lines.push(
        'RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"',
        'NODE_BIN="$(command -v node)"',
        'DAEMON_JS="$INSTALL_DIR/desktop/dist-linux/daemon.js"',
        'READY=""',
        'for i in $(seq 1 20); do',
        '  if $SUDO env HOME="$RUN_HOME" "$NODE_BIN" "$DAEMON_JS" status >/dev/null 2>&1; then READY=1; break; fi',
        '  sleep 1',
        'done',
        // Without this the install reports success while systemd restarts a broken service forever.
        'if [ -z "$READY" ]; then',
        '  echo "hsocial-daemon 没有启动成功，最近的日志：" >&2',
        '  $SUDO journalctl -u hsocial-daemon --no-pager -n 8 -o cat >&2 || true',
        '  exit 1',
        'fi',
        'PAIR_OUT="$($SUDO env HOME="$RUN_HOME" "$NODE_BIN" "$DAEMON_JS" pair --show-link 2>&1 || true)"',
        'PAIR_LINK="$(printf "%s\\n" "$PAIR_OUT" | grep -oE "hsocial://pair#[^[:space:]]+" | head -n 1 || true)"',
      )
      if (needRelay) {
        lines.push(
          'RELAY_KEY="$($SUDO env HOME="$RUN_HOME" "$NODE_BIN" -e "const fs=require(\'node:fs\'); try{console.log(JSON.parse(fs.readFileSync(process.env.HOME+\'/.hsocial/daemon/relay.json\',\'utf8\')).accessKey||\'\')}catch{}" 2>/dev/null || true)"',
        )
      }
      lines.push('')
    }
  }

  if (needRelay && relayExpose === 'domain') {
    const domainHost = relayOrigin.replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
    lines.push(
      'log "STEP:security 检查 HTTPS 反向代理与最小路径放行..."',
      'PORT443_OWNER="$(ss -tlnp 2>/dev/null | grep -E ":443\\b" || true)"',
      'if printf "%s" "$PORT443_OWNER" | grep -qi nginx; then',
      `  log "检测到本机已有 Nginx 监听 443（保护现有站点不被覆盖）；请确认 Nginx 已将 ${domainHost} 反代至 127.0.0.1:${relayPort}。"`,
      'else',
      ...(autoInstallCaddy
        ? [
            '  if ! command -v caddy >/dev/null 2>&1; then',
            '    log "未检测到 443 反代服务，正在自动安装 Caddy 以启用自动 HTTPS..."',
            '    if command -v apt-get >/dev/null 2>&1; then',
            '      $SUDO apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https >/dev/null 2>&1 || true',
            '      if ! $SUDO apt-get install -y -qq caddy >/dev/null 2>&1; then',
            '        $SUDO apt-get install -y -qq gnupg >/dev/null 2>&1 || true',
            '        curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/gpg.key | $SUDO gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg || true',
            '        curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt | $SUDO tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null || true',
            '        $SUDO chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list 2>/dev/null || true',
            '        $SUDO apt-get update -qq >/dev/null 2>&1 || true',
            '        $SUDO apt-get install -y -qq caddy >/dev/null 2>&1 || true',
            '      fi',
            '    elif command -v dnf >/dev/null 2>&1; then',
            '      $SUDO dnf install -y -q caddy >/dev/null 2>&1 || true',
            '    fi',
            '  fi',
          ]
        : []),
      '  if command -v caddy >/dev/null 2>&1; then',
      `    log "正在写入安全加固版 Caddyfile (${domainHost} -> 127.0.0.1:${relayPort}，仅放行协议 1 最小路径并屏蔽 /healthz)..."`,
      '    $SUDO mkdir -p /etc/caddy/conf.d',
      '    if [ -f /etc/caddy/Caddyfile ] && ! grep -q "import /etc/caddy/conf.d/\\*.caddy" /etc/caddy/Caddyfile; then',
      '      printf "\\nimport /etc/caddy/conf.d/*.caddy\\n" | $SUDO tee -a /etc/caddy/Caddyfile >/dev/null',
      '    elif [ ! -f /etc/caddy/Caddyfile ]; then',
      '      printf "import /etc/caddy/conf.d/*.caddy\\n" | $SUDO tee /etc/caddy/Caddyfile >/dev/null',
      '    fi',
      `    $SUDO tee /etc/caddy/conf.d/hsocial-relay.caddy >/dev/null <<'CADDY'`,
      `${domainHost} {`,
      '  encode zstd gzip',
      '  header {',
      '    Strict-Transport-Security "max-age=31536000; includeSubDomains"',
      '    X-Content-Type-Options "nosniff"',
      '    Referrer-Policy "no-referrer"',
      '    -Server',
      '  }',
      '  @allowed path /v1 /v1/ping /v1/pair-codes/redeem /v1/hosts/*',
      '  handle @allowed {',
      `    reverse_proxy 127.0.0.1:${relayPort}`,
      '  }',
      '  handle {',
      '    respond 404',
      '  }',
      '}',
      'CADDY',
      '    $SUDO systemctl enable caddy >/dev/null 2>&1 || true',
      '    $SUDO systemctl reload caddy 2>/dev/null || $SUDO systemctl restart caddy || true',
      '  else',
      `    log "提示：服务器未安装 Caddy/Nginx，请将域名 ${domainHost} 反向代理至 127.0.0.1:${relayPort}（仅放行 /v1* 路径）。"`,
      '  fi',
      'fi',
      '',
    )
  }

  if (hardenFirewall && (needRelay || needNode)) {
    lines.push(
      'if command -v ufw >/dev/null 2>&1; then',
      `  SSH_PORT=${shQuote(String(opts.ssh.port))}`,
      '  log "正在检查 UFW 防火墙最小端口放行（先锁定放行当前 SSH 端口 ${SSH_PORT} 防锁死）..."',
      '  $SUDO ufw allow "${SSH_PORT}/tcp" comment "hsocial-ssh" >/dev/null 2>&1 || true',
      ...(needRelay && relayExpose === 'domain'
        ? [
            '  if command -v caddy >/dev/null 2>&1 && ! (ss -tlnp 2>/dev/null | grep -E ":443\\b" | grep -qi nginx); then',
            '    $SUDO ufw allow 80/tcp comment "hsocial-http-acme" >/dev/null 2>&1 || true',
            '  fi',
            '  $SUDO ufw allow 443/tcp comment "hsocial-https" >/dev/null 2>&1 || true',
          ]
        : needRelay && relayExpose === 'ip'
          ? [`  $SUDO ufw allow ${shQuote(`${relayPort}/tcp`)} comment "hsocial-relay" >/dev/null 2>&1 || true`]
          : []),
      ...(opts.enableFirewall
        ? [
            '  if $SUDO ufw status | grep -qi "Status: inactive"; then',
            '    $SUDO ufw default deny incoming >/dev/null 2>&1 || true',
            '    $SUDO ufw default allow outgoing >/dev/null 2>&1 || true',
            '    $SUDO ufw --force enable >/dev/null 2>&1 || true',
            '    log "已启用 UFW 默认拒绝入站策略（已保留 SSH ${SSH_PORT} 及必要服务端口）"',
            '  fi',
          ]
        : []),
      'fi',
      '',
    )
  }

  if (!forPreview) {
    lines.push(
      'log "STEP:finalize 汇总部署结果..."',
      `R_URL="$RELAY_URL" R_KEY="$RELAY_KEY" P_LINK="$PAIR_LINK" I_AGENTS="$INSTALLED_AGENTS" node -e 'const out={relayUrl:process.env.R_URL||"",relayAccessKey:process.env.R_KEY||"",pairLink:process.env.P_LINK||"",installedAgents:(process.env.I_AGENTS||"").split(",").filter(Boolean)}; console.log(${JSON.stringify(RESULT_MARKER)}+Buffer.from(JSON.stringify(out)).toString("base64"))'`,
    )
  } else {
    lines.push('log "部署完成（实际执行时会自动回传加密密钥与配对链接至本机）"')
  }

  return lines.join('\n')
}

function buildSshInvocation(ssh) {
  let tempDir = null
  const args = [
    '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-p', String(ssh.port),
  ]
  const env = { ...process.env }

  if (ssh.authMode === 'keyfile') {
    args.push('-o', 'BatchMode=yes', '-i', ssh.keyPath)
  } else if (ssh.authMode === 'agent') {
    args.push('-o', 'BatchMode=yes')
  } else if (ssh.authMode === 'keytext') {
    tempDir = mkdtempSync(join(tmpdir(), 'hsocial-ssh-'))
    chmodSync(tempDir, 0o700)
    const keyFile = join(tempDir, 'id_ephemeral')
    writeFileSync(keyFile, `${ssh.privateKey.replace(/\r\n/g, '\n')}\n`, { mode: 0o600 })
    chmodSync(keyFile, 0o600)
    args.push('-o', 'BatchMode=yes', '-i', keyFile)
  } else if (ssh.authMode === 'password') {
    tempDir = mkdtempSync(join(tmpdir(), 'hsocial-ssh-'))
    chmodSync(tempDir, 0o700)
    const askpass = join(tempDir, 'askpass.sh')
    writeFileSync(askpass, '#!/bin/sh\nprintf "%s\\n" "$HSOCIAL_SSH_PASS"\n', { mode: 0o700 })
    chmodSync(askpass, 0o700)
    args.push('-o', 'BatchMode=no', '-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no')
    env.SSH_ASKPASS = askpass
    env.SSH_ASKPASS_REQUIRE = 'force'
    env.DISPLAY = env.DISPLAY || 'hsocial:0'
    env.HSOCIAL_SSH_PASS = ssh.password
  }

  args.push('--', `${ssh.username}@${ssh.host}`, 'bash -s')
  const cleanup = () => {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true })
      } catch {}
      tempDir = null
    }
  }
  return { bin: process.platform === 'darwin' ? '/usr/bin/ssh' : 'ssh', args, env, cleanup }
}

/**
 * Manages SSH probing and one-click Linux VPS / Relay / AI Agent deployments.
 */
export class VpsDeployer {
  constructor({ emitEvent, accountStore, mobileLink, peerMesh, meshDiscovery, sshRunner = null, serverBundle = readServerBundle } = {}) {
    this.emitEvent = typeof emitEvent === 'function' ? emitEvent : () => {}
    this.accountStore = accountStore
    this.mobileLink = mobileLink
    this.peerMesh = peerMesh
    this.meshDiscovery = meshDiscovery
    this.sshRunner = sshRunner
    this.serverBundle = serverBundle
    this.jobs = new Map()
  }

  listAgentsCatalog() {
    return VPS_DEPLOYABLE_AGENTS
  }

  localKeys() {
    return {
      keys: listLocalSshKeys(),
      agents: VPS_DEPLOYABLE_AGENTS,
      localHostId: this.mobileLink?.status?.()?.hostId || null,
    }
  }

  previewScript(params = {}) {
    const opts = normalizeDeployOptions(params)
    return { script: buildVpsInstallScript(opts, { forPreview: true, bundle: this.serverBundle() }) }
  }

  async _runSshScript(ssh, script, { timeout = PROBE_TIMEOUT_MS, onLine, signal } = {}) {
    if (this.sshRunner) {
      return this.sshRunner({ ssh, script, timeout, onLine, signal })
    }
    const inv = buildSshInvocation(ssh)
    return new Promise((resolveRun, rejectRun) => {
      const child = spawn(inv.bin, inv.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: inv.env,
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      let bufOut = ''
      let bufErr = ''

      const flushLines = (buf, stream) => {
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          onLine?.(line, stream)
        }
        return buf
      }

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill('SIGTERM') } catch {}
        inv.cleanup()
        rejectRun(new Error('SSH 执行超时，请检查服务器网络与防火墙'))
      }, timeout)
      timer.unref?.()

      const onAbort = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { child.kill('SIGTERM') } catch {}
        inv.cleanup()
        rejectRun(new Error('部署已取消'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        bufOut = flushLines(bufOut + chunk, 'stdout')
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        stderr += chunk
        bufErr = flushLines(bufErr + chunk, 'stderr')
      })

      child.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        inv.cleanup()
        rejectRun(new Error(`无法启动本机 ssh：${err.message}`))
      })

      child.once('close', (code) => {
        if (bufOut) onLine?.(bufOut, 'stdout')
        if (bufErr) onLine?.(bufErr, 'stderr')
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        inv.cleanup()
        if (code === 0) {
          resolveRun({ code, stdout, stderr })
        } else {
          const hint = scrubDeployLine(stderr.trim().split('\n').slice(-2).join(' ') || `退出码 ${code}`)
          rejectRun(new Error(`SSH 执行失败：${hint}`))
        }
      })

      child.stdin.on('error', () => {})
      // Read as a whole first: a command that reads its input must not swallow the rest.
      child.stdin.end(`{\n${script}\nexit 0\n} </dev/null\n`)
    })
  }

  async probe(params = {}) {
    const ssh = normalizeSshTarget(params)
    const started = Date.now()
    const probeScript = [
      'export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"',
      'OS="$(. /etc/os-release 2>/dev/null && printf "%s" "${PRETTY_NAME:-$NAME}" || uname -s)"',
      'ARCH="$(uname -m)"',
      'CPUS="$(nproc 2>/dev/null || echo 1)"',
      'MEM_MB="$(awk \'/MemTotal/{printf "%d", $2/1024}\' /proc/meminfo 2>/dev/null || echo 0)"',
      'NODE_V="$(node -v 2>/dev/null || true)"',
      'DOCKER_OK="$(command -v docker >/dev/null 2>&1 && echo 1 || echo 0)"',
      'CADDY_OK="$(command -v caddy >/dev/null 2>&1 && echo 1 || echo 0)"',
      'GIT_OK="$(command -v git >/dev/null 2>&1 && echo 1 || echo 0)"',
      'AGENTS=""',
      ...VPS_DEPLOYABLE_AGENTS.map((a) => `command -v ${shQuote(a.binary)} >/dev/null 2>&1 && AGENTS="\${AGENTS}${a.id},"`),
      'printf "OS=%s\\nARCH=%s\\nCPUS=%s\\nMEM_MB=%s\\nNODE=%s\\nDOCKER=%s\\nCADDY=%s\\nGIT=%s\\nAGENTS=%s\\n" "$OS" "$ARCH" "$CPUS" "$MEM_MB" "$NODE_V" "$DOCKER_OK" "$CADDY_OK" "$GIT_OK" "$AGENTS"',
    ].join('\n')

    const { stdout } = await this._runSshScript(ssh, probeScript, { timeout: PROBE_TIMEOUT_MS })
    const kv = {}
    for (const line of stdout.split('\n')) {
      const idx = line.indexOf('=')
      if (idx > 0) kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
    }
    const memMb = Number(kv.MEM_MB || 0)
    const nodeVersion = kv.NODE || ''
    const nodeMatch = /^v?(\d+)\.(\d+)\.(\d+)/.exec(nodeVersion)
    const nodeOk = Boolean(
      nodeMatch &&
        ((Number(nodeMatch[1]) === 22 && (Number(nodeMatch[2]) > 22 || (Number(nodeMatch[2]) === 22 && Number(nodeMatch[3]) >= 2))) ||
          (Number(nodeMatch[1]) === 24 && Number(nodeMatch[2]) >= 15) ||
          Number(nodeMatch[1]) >= 26),
    )
    return {
      ok: true,
      host: ssh.host,
      os: kv.OS || 'Linux',
      arch: kv.ARCH || 'x86_64',
      cpus: Number(kv.CPUS || 1),
      memGb: memMb > 0 ? Number((memMb / 1024).toFixed(1)) : null,
      nodeVersion: nodeVersion || null,
      nodeOk,
      hasDocker: kv.DOCKER === '1',
      hasCaddy: kv.CADDY === '1',
      hasGit: kv.GIT === '1',
      installedAgents: (kv.AGENTS || '').split(',').filter(Boolean),
      latencyMs: Date.now() - started,
    }
  }

  _snapshot(job) {
    return {
      id: job.id,
      role: job.role,
      host: job.host,
      nodeName: job.nodeName,
      status: job.status,
      stepIndex: job.stepIndex,
      steps: job.steps,
      logs: job.logs,
      error: job.error,
      result: job.result,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }
  }

  _emit(job) {
    this.emitEvent({ channel: 'vps:deploy', job: this._snapshot(job) })
  }

  _log(job, line) {
    const clean = scrubDeployLine(line)
    if (!clean) return
    job.logs.push(clean)
    if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES)
    this._emit(job)
  }

  getJob(jobId) {
    const job = this.jobs.get(String(jobId || ''))
    return job ? this._snapshot(job) : null
  }

  cancel(jobId) {
    const job = this.jobs.get(String(jobId || ''))
    if (!job) return { ok: false }
    job.controller.abort()
    return { ok: true }
  }

  startDeploy(params = {}) {
    const opts = normalizeDeployOptions(params)
    const id = `vps_${randomUUID().slice(0, 12)}`
    const steps =
      opts.role === 'agents'
        ? [
            '1. 验证 SSH 与系统环境',
            '2. 检测或安装 Node.js 24 LTS',
            `3. 一键安装 AI 智能体 (${opts.installAgents.length})`,
            '4. 验证 CLI 就绪',
          ]
        : [
            '1. 验证 SSH 与系统环境',
            '2. 准备 Node.js 24 与 AI 运行时',
            opts.role === 'relay'
              ? '3. 构建并启动零知识中继服务'
              : opts.role === 'both'
                ? '3. 构建并启动 VPS 节点 + 内置中继'
                : '3. 构建并启动远程 VPS 节点服务',
            opts.role === 'relay'
              ? '4. 自动保存密钥并启用私有中继'
              : opts.role === 'both'
                ? '4. 自动启用私有中继并完成双向配对'
                : '4. 自动完成双向 Noise 加密配对',
            '5. 探活校验与就绪确认',
          ]

    const job = {
      id,
      role: opts.role,
      host: opts.ssh.host,
      nodeName: opts.nodeName,
      status: 'running',
      stepIndex: 0,
      steps,
      logs: [],
      error: null,
      result: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      controller: new AbortController(),
    }
    this.jobs.set(id, job)
    // Trim old finished jobs
    if (this.jobs.size > 16) {
      for (const [k, v] of this.jobs) {
        if (v.status !== 'running' && k !== id) {
          this.jobs.delete(k)
          if (this.jobs.size <= 12) break
        }
      }
    }
    this._emit(job)
    void this._runDeployJob(job, opts)
    return { jobId: id, job: this._snapshot(job) }
  }

  /** A new https relay answers only after its certificate has been issued, usually within a minute. */
  async _waitForRelay(job, id) {
    const deadline = Date.now() + RELAY_READY_TIMEOUT_MS
    for (let first = true; ; first = false) {
      if (job.controller.signal.aborted) throw new Error('部署已取消')
      const probe = await this.accountStore.testRelay({ id }).catch(() => null)
      if (probe?.reachable || Date.now() >= deadline) return probe
      if (first) this._log(job, '[relay] 正在等待 HTTPS 证书生效，通常不到一分钟…')
      await new Promise((done) => setTimeout(done, 3000))
    }
  }

  async _autoPairRemoteNode(job, opts, pairLink) {
    if (!this.peerMesh || !pairLink) return { paired: false }
    this._log(job, '[pair] 正在与 VPS 建立 Noise IK 加密握手…')
    await this.peerMesh.pairWithLink(pairLink, {
      // This computer controls the server, never the other way round.
      bidirectional: false,
    })

    let confirmCode = null
    for (let i = 0; i < 120; i++) {
      if (job.controller.signal.aborted) throw new Error('部署已取消')
      const st = this.peerMesh.status()
      if (st?.pairing?.code) {
        confirmCode = st.pairing.code
        break
      }
      if (st?.pairing?.error) throw new Error(st.pairing.error)
      await new Promise((r) => setTimeout(r, 250))
    }
    if (!confirmCode) {
      this._log(job, '[pair] 未在预期时间内收到 6 位握手确认码，可在设备页手动配对')
      return { paired: false }
    }

    this._log(job, '[pair] 已收到握手确认码，正在通过加密 SSH 自动审批放行…')
    const approveScript =
      opts.runtime === 'docker'
        ? `if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo -n"; fi; $SUDO docker exec hsocial-node node /app/dist-linux/daemon.js approve ${shQuote(confirmCode)} --grant ${shQuote(opts.grant)}`
        : [
            'export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"',
            'if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo -n"; fi',
            'RUN_USER="${SUDO_USER:-$(whoami)}"',
            'RUN_HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)"',
            `$SUDO env HOME="$RUN_HOME" "$(command -v node)" /opt/hsocial/desktop/dist-linux/daemon.js approve ${shQuote(confirmCode)} --grant ${shQuote(opts.grant)}`,
          ].join('\n')

    await this._runSshScript(opts.ssh, approveScript, { timeout: 20_000, signal: job.controller.signal })
    this._log(job, `[pair] 双向加密配对成功，节点「${opts.nodeName}」已接入本机！`)
    return { paired: true }
  }

  async _runDeployJob(job, opts) {
    try {
      const script = buildVpsInstallScript(opts, { bundle: this.serverBundle() })
      let parsedResult = { relayUrl: opts.relayOrigin || '', relayAccessKey: '', pairLink: '', installedAgents: [] }

      this._log(job, `[ssh] 正在连接 ${opts.ssh.username}@${opts.ssh.host}:${opts.ssh.port}…`)
      await this._runSshScript(opts.ssh, script, {
        timeout: DEPLOY_TIMEOUT_MS,
        signal: job.controller.signal,
        onLine: (rawLine) => {
          if (rawLine.startsWith(RESULT_MARKER)) {
            try {
              const decoded = JSON.parse(Buffer.from(rawLine.slice(RESULT_MARKER.length).trim(), 'base64').toString('utf8'))
              parsedResult = { ...parsedResult, ...decoded }
            } catch {}
            return
          }
          if (rawLine.includes('STEP:node') || rawLine.includes('STEP:agents')) {
            job.stepIndex = Math.max(job.stepIndex, 1)
          } else if (rawLine.includes('STEP:repo') || rawLine.includes('STEP:service')) {
            job.stepIndex = Math.max(job.stepIndex, 2)
          } else if (rawLine.includes('STEP:finalize')) {
            job.stepIndex = Math.max(job.stepIndex, 3)
          }
          this._log(job, rawLine)
        },
      })

      job.stepIndex = Math.min(job.steps.length - 1, 3)
      this._emit(job)

      const summary = {
        role: opts.role,
        host: opts.ssh.host,
        nodeName: opts.nodeName,
        relaySaved: false,
        relayActivated: false,
        relayUrl: opts.relayOrigin || null,
        relayLatencyMs: null,
        paired: false,
        installedAgents: Array.isArray(parsedResult.installedAgents) ? parsedResult.installedAgents : [],
      }

      // Auto-save & activate custom relay if deployed
      if ((opts.role === 'relay' || opts.role === 'both') && parsedResult.relayUrl && this.accountStore) {
        this._log(job, `[relay] 正在保存私有中继配置 (${opts.relayOrigin})…`)
        const saved = await this.accountStore.saveRelay({
          name: opts.relayName,
          url: opts.relayOrigin,
          accessKey: parsedResult.relayAccessKey || '',
          region: opts.ssh.host,
        })
        summary.relaySaved = true
        if (saved?.id && this.mobileLink) {
          const status = await this.accountStore.syncMobileRelays(this.mobileLink, { enable: opts.autoActivateRelay })
          if (this.meshDiscovery?.active) void this.meshDiscovery.syncNow().catch(() => {})
          summary.relayActivated = status.enabled && status.relays.some((entry) => entry.url === saved.url)
          this._log(job, summary.relayActivated ? '[relay] 已加入自动选择列表' : '[relay] 配置已保存，当前未连接，请检查连接开关、HTTPS 和中继数量')
        }
        if (saved?.id) {
          const probe = await this._waitForRelay(job, saved.id)
          if (probe?.reachable) {
            summary.relayLatencyMs = probe.latencyMs ?? null
            this._log(job, `[health] 中继连通性校验通过 · ${probe.latencyMs ?? 0} ms`)
          } else if (probe?.error) {
            this._log(job, `[health] 中继探活提示：${probe.error}（如使用域名请确认 DNS 与防火墙已放行）`)
          }
        }
      }

      // Auto-pair remote VPS node over the same SSH trust channel
      if ((opts.role === 'node' || opts.role === 'both') && opts.autoPairNode && parsedResult.pairLink) {
        try {
          const pairedRes = await this._autoPairRemoteNode(job, opts, parsedResult.pairLink)
          summary.paired = pairedRes.paired
        } catch (pairErr) {
          this._log(job, `[pair] 自动配对未完成：${pairErr instanceof Error ? pairErr.message : String(pairErr)}（可在设备页粘贴配对链接重试）`)
        }
      }

      job.stepIndex = job.steps.length
      job.status = 'done'
      job.result = summary
      job.finishedAt = new Date().toISOString()
      this._emit(job)
    } catch (err) {
      job.status = 'error'
      job.error = scrubDeployLine(err instanceof Error ? err.message : String(err))
      job.finishedAt = new Date().toISOString()
      this._log(job, `[error] ${job.error}`)
      this._emit(job)
    }
  }

  dispose() {
    for (const job of this.jobs.values()) {
      if (job.status === 'running') job.controller.abort()
    }
    this.jobs.clear()
  }
}
