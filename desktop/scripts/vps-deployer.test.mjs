import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AccountAndRelayStore } from '../bridge/account-store.mjs'
import { parseRelaySetting } from '../bridge/mobile-link.mjs'
import {
  automaticRelayOrigin,
  buildVpsInstallScript,
  normalizeDeployOptions,
  scrubDeployLine,
  VPS_DEPLOYABLE_AGENTS,
  VpsDeployer,
} from '../bridge/vps-deployer.mjs'

test('VPS deploy option validation rejects shell injection, invalid ports and unknown AI packages', () => {
  assert.throws(() => normalizeDeployOptions({ host: '-oProxyCommand=id', authMode: 'agent' }), /IP/)
  assert.throws(() => normalizeDeployOptions({ host: '1.2.3.4;rm -rf /', authMode: 'agent' }), /IP/)
  assert.throws(() => normalizeDeployOptions({ host: '1.2.3.4', port: 99999, authMode: 'agent' }), /端口/)
  assert.throws(() => normalizeDeployOptions({ host: '1.2.3.4', username: 'root;id', authMode: 'agent' }), /用户名/)
  assert.throws(() => normalizeDeployOptions({ host: '1.2.3.4', role: 'agents', authMode: 'agent', installAgents: ['evil-pkg'] }), /至少选择/)

  const valid = normalizeDeployOptions({
    role: 'both',
    host: '43.132.88.10',
    port: 2222,
    username: 'ubuntu',
    authMode: 'agent',
    nodeName: 'hk-vps',
    relayExpose: 'ip',
    relayPort: 18640,
    installAgents: ['claude-code', 'codex', 'not-allowed-pkg'],
  })
  assert.equal(valid.relayOrigin, 'http://43.132.88.10:18640')
  assert.deepEqual(valid.installAgents, ['claude-code', 'codex'])
})

test('typing only an address gives the relay an https name that phones accept', () => {
  assert.equal(automaticRelayOrigin('43.132.88.10'), 'https://43-132-88-10.sslip.io')
  assert.equal(automaticRelayOrigin('relay.example.com'), 'https://relay.example.com')
  assert.equal(automaticRelayOrigin('2a01:4f8::1'), 'https://2a01-4f8--1.sslip.io')
  for (const local of ['192.168.1.9', '10.0.0.2', '172.20.1.1', 'nas.local', 'nas', 'fd00::1']) assert.equal(automaticRelayOrigin(local), '')

  const server = normalizeDeployOptions({ role: 'both', host: '43.132.88.10', authMode: 'agent', relayExpose: 'auto', grant: 'full' })
  assert.equal(server.relayOrigin, 'https://43-132-88-10.sslip.io')
  assert.equal(parseRelaySetting(server.relayOrigin).origin, server.relayOrigin)
  assert.match(buildVpsInstallScript(server), /43-132-88-10\.sslip\.io \{/)

  // The one-form install opens its own ports but never switches on a firewall that was off.
  assert.match(buildVpsInstallScript(server), /ufw --force enable/)
  const gentle = buildVpsInstallScript({ ...server, enableFirewall: false })
  assert.doesNotMatch(gentle, /ufw --force enable|default deny/)
  assert.match(gentle, /ufw allow 443\/tcp/)

  const local = normalizeDeployOptions({ role: 'both', host: '192.168.1.9', authMode: 'agent', relayExpose: 'auto' })
  assert.equal(local.relayOrigin, 'http://192.168.1.9:18640')
  assert.equal(parseRelaySetting(local.relayOrigin).origin, local.relayOrigin)
})

test('scrubDeployLine strips relay access keys, pairing links and internal result markers', () => {
  const key = 'hrk_' + 'A'.repeat(43)
  const line = `saved ${key} and hsocial://pair#abc123XYZ and @@HSOCIAL_DEPLOY_RESULT@@eyJmb28iOiJiYXIifQ==`
  const cleaned = scrubDeployLine(line)
  assert.doesNotMatch(cleaned, /hrk_A{10}/)
  assert.doesNotMatch(cleaned, /hsocial:\/\/pair#abc123XYZ/)
  assert.doesNotMatch(cleaned, /HSOCIAL_DEPLOY_RESULT/)
})

test('buildVpsInstallScript configures IP bind, domain Caddy proxy and allowlisted AI CLIs accurately', () => {
  const ipOpts = normalizeDeployOptions({
    role: 'both',
    host: '43.132.88.10',
    authMode: 'agent',
    nodeName: 'hk-test',
    relayExpose: 'ip',
    relayPort: 19000,
    installAgents: ['claude-code', 'gemini'],
  })
  const ipScript = buildVpsInstallScript(ipOpts)
  assert.match(ipScript, /npm install -g '@anthropic-ai\/claude-code' '@google\/gemini-cli'/)
  assert.match(ipScript, /for bin in 'claude' 'gemini'; do/, 'the agents are linked where the service looks')
  assert.match(ipScript, /HSOCIAL_RELAY_BIND=0\.0\.0\.0/)
  assert.match(ipScript, /HSOCIAL_RELAY_PORT=19000/)

  const relayDomainOpts = normalizeDeployOptions({
    role: 'relay',
    host: '43.132.88.10',
    port: 54927,
    authMode: 'agent',
    relayExpose: 'domain',
    relayDomain: 'https://relay.example.com',
    allowedHosts: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
  })
  const relayScript = buildVpsInstallScript(relayDomainOpts)
  assert.match(relayScript, /User=hsocial-relay/)
  assert.match(relayScript, /ProtectSystem=strict/)
  assert.match(relayScript, /CapabilityBoundingSet=/)
  assert.match(relayScript, /RELAY_HOST=127\.0\.0\.1/)
  assert.match(relayScript, /RELAY_PUBLIC_ORIGIN=%s/)
  assert.match(relayScript, /RELAY_ALLOWED_HOSTS=%s/)
  assert.match(relayScript, /@allowed path \/v1 \/v1\/ping \/v1\/pair-codes\/redeem \/v1\/hosts\/\*/)
  assert.match(relayScript, /ufw allow "\$\{SSH_PORT\}\/tcp"/)
  assert.match(relayScript, /R_URL="\$RELAY_URL" R_KEY="\$RELAY_KEY" P_LINK="\$PAIR_LINK" I_AGENTS="\$INSTALLED_AGENTS" node -e/)
  assert.throws(
    () => normalizeDeployOptions({ role: 'relay', host: '43.132.88.10', authMode: 'agent', relayExpose: 'ip', allowedHosts: 'bad;id' }),
    /hostId/,
  )
  assert.ok(VPS_DEPLOYABLE_AGENTS.length >= 5)
})

test('a server gets the runtime of this app instead of the public repository', () => {
  const bundle = Buffer.from('packed runtime '.repeat(800))
  const opts = normalizeDeployOptions({ role: 'both', host: '43.132.88.10', authMode: 'agent', relayExpose: 'auto' })
  const script = buildVpsInstallScript(opts, { bundle })
  assert.doesNotMatch(script, /git clone|git -C/)
  assert.match(script, /install-systemd\.sh" --prebuilt /)
  assert.match(script, /if \[ -z "\$READY" \]; then[\s\S]*?exit 1/, 'a service that does not start is a failed install')
  const sent = script.split("<<'HSOCIAL_BUNDLE'\n")[1].split('\nHSOCIAL_BUNDLE\n')[0]
  assert.deepEqual(Buffer.from(sent, 'base64'), bundle)
  assert.ok(buildVpsInstallScript(opts, { bundle, forPreview: true }).length < script.length)
  assert.match(buildVpsInstallScript(opts), /git clone/)
  assert.doesNotMatch(buildVpsInstallScript(opts), /--prebuilt/)
})

test('VpsDeployer probes environment, streams redacted logs, activates relay and auto-pairs remote node', async (t) => {
  const events = []
  const homeDir = await mkdtemp(join(tmpdir(), 'hsocial-relay-deploy-'))
  t.after(() => rm(homeDir, { recursive: true, force: true }))
  const accountStore = new AccountAndRelayStore({ homeDir })
  accountStore.testRelay = async () => ({ reachable: true, latencyMs: 24 })
  const mobileLink = {
    settings: { relays: [{ origin: 'https://existing.example' }] },
    status() { return { enabled: true, relays: this.settings.relays.map(({ origin }) => ({ url: origin })) } },
    async setRelays(relays) { this.settings.relays = relays; return this.status() },
  }
  let pairedLink = null
  let pairedOptions = null
  const sshCalls = []
  const fakeKey = 'hrk_' + 'B'.repeat(43)

  const deployer = new VpsDeployer({
    emitEvent: (ev) => events.push(ev),
    accountStore,
    mobileLink,
    peerMesh: {
      pairWithLink: async (link, options) => {
        pairedLink = link
        pairedOptions = options
      },
      status: () => ({ pairing: { code: '654321', error: null } }),
    },
    sshRunner: async ({ script, onLine }) => {
      sshCalls.push(script)
      if (script.includes('MEM_MB=')) {
        return {
          code: 0,
          stdout: 'OS=Ubuntu 24.04.2 LTS\nARCH=x86_64\nCPUS=2\nMEM_MB=4096\nNODE=v24.16.0\nDOCKER=1\nCADDY=0\nGIT=1\nAGENTS=codex,\n',
          stderr: '',
        }
      }
      if (script.includes('approve')) {
        assert.match(script, /'654321'/)
        return { code: 0, stdout: '{"ok":true}\n', stderr: '' }
      }
      onLine?.('[hsocial-vps] STEP:node Node.js 就绪')
      onLine?.('[hsocial-vps] STEP:agents AI 已就绪: Claude Code')
      onLine?.(`[hsocial-vps] leak check ${fakeKey}`)
      onLine?.('[hsocial-vps] STEP:service 服务已启动')
      onLine?.('[hsocial-vps] STEP:finalize 汇总结果')
      const payload = Buffer.from(
        JSON.stringify({
          relayUrl: 'https://relay.example.com',
          relayAccessKey: fakeKey,
          pairLink: 'hsocial://pair#fakePayloadToken',
          installedAgents: ['claude-code', 'codex'],
        }),
      ).toString('base64')
      onLine?.(`@@HSOCIAL_DEPLOY_RESULT@@${payload}`)
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  t.after(() => deployer.dispose())

  const probe = await deployer.probe({ host: '43.132.88.10', authMode: 'agent' })
  assert.equal(probe.ok, true)
  assert.equal(probe.os, 'Ubuntu 24.04.2 LTS')
  assert.equal(probe.nodeOk, true)
  assert.deepEqual(probe.installedAgents, ['codex'])

  const { jobId } = deployer.startDeploy({
    role: 'both',
    host: '43.132.88.10',
    authMode: 'agent',
    nodeName: 'hk-test',
    relayExpose: 'domain',
    relayDomain: 'https://relay.example.com',
    relayPort: 18640,
    grant: 'full',
    installAgents: ['claude-code', 'codex'],
  })

  // Wait for async job completion
  let snap = null
  for (let i = 0; i < 60; i++) {
    snap = deployer.getJob(jobId)
    if (snap?.status === 'done' || snap?.status === 'error') break
    await new Promise((r) => setTimeout(r, 30))
  }
  assert.equal(snap.status, 'done')
  assert.equal(snap.result.relaySaved, true)
  assert.equal(snap.result.relayActivated, true)
  assert.equal(snap.result.relayLatencyMs, 24)
  assert.equal(snap.result.paired, true)
  assert.deepEqual(snap.result.installedAgents, ['claude-code', 'codex'])

  assert.equal((await accountStore.listRelays()).relays.length, 1)
  assert.ok(mobileLink.settings.relays[1].accessKey === fakeKey)
  assert.deepEqual(mobileLink.status().relays.map((entry) => entry.url), ['https://existing.example', 'https://relay.example.com'])
  assert.equal(pairedLink, 'hsocial://pair#fakePayloadToken')
  assert.deepEqual(pairedOptions, { bidirectional: false })
  assert.equal(sshCalls.length, 3)

  // Verify zero secret leakage in emitted SSE logs
  const allEventsJson = JSON.stringify(events)
  assert.equal(allEventsJson.includes(fakeKey), false)
  assert.equal(allEventsJson.includes('fakePayloadToken'), false)
})
