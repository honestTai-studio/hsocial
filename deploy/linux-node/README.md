# hsocial Headless Linux Execution Node & Self-Hosted Relay

**English** · [简体中文](README.zh-CN.md)

Turn any Linux VPS, home server, or NAS into a 24/7 **hsocial execution node** — and optionally a **private zero-knowledge WebSocket relay** for all of your paired devices.

## Highlights

- **Noise IK / IKpsk1 End-to-End Encryption**: Shares the same cryptographic transport protocol as macOS/Windows desktop clients and mobile companions.
- **Optional Self-Hosted Relay (`--with-relay`)**: Eliminate third-party relay dependencies. Your Linux host can relay traffic between your mobile devices and cross-network computers.
  - **Security boundary**: Established sessions are blindly forwarded as encrypted ciphertext (the relay cannot inspect prompts, credentials, or files). The relay observes connection metadata (host IDs and online/offline timestamps) and temporarily holds one-time pairing links for up to 5 minutes when 8-character short pairing codes are used. Every pairing still requires manual verification of the 6-digit Noise confirmation code on both ends.
- **LAN / Tailscale Direct Mode**: Works without a public domain via LAN or Tailscale (`100.64.0.0/10`) directly over TCP `18642`.
- **Cross-Host Agent Delegation**: Once paired, other computers and mobile devices can start sessions on this server, review Git diffs, preview `exports/`, and delegate tasks via `workbench_agents`.

---

## Option A: Docker Compose (Recommended, Non-Root)

```bash
cd deploy/linux-node

# Optional: advertise host LAN or Tailscale IP when using Docker bridge networking
# export HSOCIAL_LAN_ADVERTISE_HOST=192.168.x.x

docker compose up -d --build
```

Generate a pairing QR code and 8-character short code:

```bash
docker exec -it hsocial-node node /app/dist-linux/daemon.js pair
```

Approve the incoming pairing request after confirming the 6-digit code matches on both devices (`readonly`, `confirm_writes`, or `full`; mobile devices are capped at `confirm_writes`):

```bash
docker exec -it hsocial-node node /app/dist-linux/daemon.js requests
docker exec -it hsocial-node node /app/dist-linux/daemon.js approve <6-digit-code> --grant confirm_writes
```

---

## Option B: Bare-Metal `systemd`

> Note: Building the standalone Linux daemon bundle requires `desktop/` build tooling (`esbuild`), so do not pass `--omit=dev`.

```bash
# Run from the repository root
npm ci && npm ci --prefix desktop --ignore-scripts && npm run build

sudo bash deploy/linux-node/install-systemd.sh \
  --user <non-root-user> \
  --with-relay \
  --origin https://relay.example.com \
  --name prod-linux
```

Place a TLS reverse proxy such as Caddy (see [Caddyfile.example](Caddyfile.example)) in front of `127.0.0.1:18640` to expose `https://relay.example.com` for cellular and cross-network access.

---

## Registering Projects & Sharing Controls

Ensure the AI Agents you plan to run (e.g., `codex`, `claude`) are installed and authenticated in the execution environment, and mount target repositories so the `node` user can read/write them.

```bash
# Register a project (replace prj_example below with the returned project ID)
docker exec -it hsocial-node node /app/dist-linux/daemon.js projects add /projects/studio --name Studio
docker exec -it hsocial-node node /app/dist-linux/daemon.js projects list --agent codex
```

Both sharing toggles default to **off** (pass `off` to disable again):

```bash
# Allow authorized devices to review tracked Git diffs
docker exec -it hsocial-node node /app/dist-linux/daemon.js projects review prj_example on

# Allow paired devices to preview and download files from exports/
docker exec -it hsocial-node node /app/dist-linux/daemon.js projects exports prj_example on
```

For `systemd` deployments, run `node desktop/dist-linux/daemon.js` with the same subcommands as the service user. See [desktop/README.md](../../desktop/README.md) for scoped MCP import (`mcp add`) and remote management commands.

---

## Standalone Relay Mode

Run only the zero-knowledge WebSocket relay without an execution daemon:

```bash
node /app/dist-linux/relay-server.js \
  --host 127.0.0.1 \
  --port 18640 \
  --origin https://relay.example.com \
  --access-key hrk_<43-char-key> \
  --allowed-hosts <hostId1>,<hostId2> \
  --trust-proxy
```
