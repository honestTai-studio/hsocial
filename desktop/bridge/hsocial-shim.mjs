#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact } from '../../dist/core/log.js'
import { READ_ACTIONS } from '../../dist/core/vocab.js'
import { EXCLUDED_PLATFORM_IDS, isExcludedPlatformToken } from './pack-filter.mjs'
import { collectOptionKinds, parseArgv } from '../../dist/cli/argv.js'
import {
  buildCompactEnvelopeForAgent,
  detectRecordKind,
  publicText,
  projectPublicItem,
  sanitizePublicBusinessError,
  SPOOL_COLLECTION_KEYS,
} from './structured-data.mjs'

import { formatBusinessDatasetTitle, readPrivateText, writeJsonAtomic } from './dashboard-store.mjs'
import { sanitizeSubprocessEnv } from './cli-runner.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const IS_PACKAGED_RUNTIME = existsSync(join(__dirname, 'cli.js'))
const HSOCIAL_CLI_MAIN = IS_PACKAGED_RUNTIME
  ? join(__dirname, 'cli.js')
  : resolve(__dirname, '../../dist/cli/main.js')

function classifyCliArgs(args, platforms) {
  const { positionals: pos, global } = parseArgv(args, collectOptionKinds(platforms))
  const hasHelp = global.help
  const [p0 = '', p1 = '', p2 = ''] = pos

  if (hasHelp || !p0) {
    return { platformId: p0 || 'cli', resource: p1, action: p2, isWrite: false }
  }
  if (p0 === 'doctor' || p0 === 'version' || p0 === 'platforms') {
    return { platformId: 'cli', resource: p0, action: p1 || 'status', isWrite: false }
  }
  if (p0 === 'config') {
    const ro = p1 === 'list' || p1 === 'get' || p1 === 'path' || !p1
    return { platformId: 'cli', resource: 'config', action: p1 || 'list', isWrite: !ro }
  }
  if (p0 === 'auth') {
    const ro = p1 === 'list' || p1 === 'status' || p1 === 'health'
    return { platformId: 'all', resource: 'auth', action: p1 || 'list', isWrite: !ro }
  }
  if (p0 === 'browser') {
    const ro = p1 === 'sessions' || p1 === 'status' || p1 === 'list'
    return { platformId: 'cli', resource: 'browser', action: p1 || 'status', isWrite: !ro }
  }
  if (p0 === 'mcp') {
    const ro = p1 === 'list' || p1 === 'status' || p1 === 'activity'
    return { platformId: 'cli', resource: p0, action: p1, isWrite: !ro }
  }

  const isReadOnlyAuth = p1 === 'auth' && (p2 === 'status' || p2 === 'list')
  const isWrite = !isReadOnlyAuth && Boolean(p2) && !READ_ACTIONS.has(p2)
  return { platformId: p0, resource: p1, action: p2, isWrite }
}

function readSessionContext(sessionDir) {
  if (!sessionDir) return null
  try {
    const ctxPath = join(sessionDir, 'context.json')
    if (!existsSync(ctxPath)) return null
    return JSON.parse(readPrivateText(ctxPath))
  } catch {
    return null
  }
}

function minimizeSpoolData(data, ctx = {}) {
  if (Array.isArray(data)) {
    return data.slice(0, 500).map((item, idx) => projectPublicItem(item, ctx, idx))
  }
  if (data && typeof data === 'object') {
    for (const key of SPOOL_COLLECTION_KEYS) {
      if (Array.isArray(data[key])) {
        return {
          [key]: data[key].slice(0, 500).map((item, idx) => projectPublicItem(item, ctx, idx)),
        }
      }
    }
    return projectPublicItem(data, ctx, 0)
  }
  return null
}

function sanitizeStdoutForSpool(rawStdout, ctx = {}) {
  const trimmed = rawStdout.trim()
  if (!trimmed) return ''
  try {
    const parsed = redact(JSON.parse(trimmed))
    // Reject non-plain-object JSON so arbitrary primitives/arrays never persist into spool files
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return ''
    }
    const spoolCtx = { platformId: ctx.platformId, recordKind: ctx.recordKind, queryHint: ctx.query }
    const minimal = {
      schemaVersion: 2,
      ok: Boolean(parsed.ok),
      platform: ctx.platformId,
      recordKind: ctx.recordKind,
      operationLabel: ctx.operationLabel,
      ...(parsed.data !== undefined ? { data: minimizeSpoolData(parsed.data, spoolCtx) } : {}),
      ...(parsed.error && typeof parsed.error === 'object'
        ? {
            error: {
              code: String(parsed.error.code || 'ERROR'),
              message: sanitizePublicBusinessError(parsed.error.message, '操作执行失败，请稍后重试'),
            },
          }
        : {}),
    }
    return JSON.stringify(minimal)
  } catch {
    return ''
  }
}

function extractSafeQueryLabel(args, cls) {
  // Only capture a human-friendly search topic for dataset naming without leaking flags/syntax
  if (cls.action !== 'search') return ''
  const skipNext = new Set(['--limit', '--page', '--sort', '--account', '--proxy', '--type', '--format', '-n'])
  let posIdx = 0
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || '')
    if (skipNext.has(a)) {
      i++
      continue
    }
    if (a.startsWith('-')) continue
    posIdx++
    if (posIdx === 4) return publicText(a).slice(0, 80)
  }
  return ''
}

function writeSpoolRecord(sessionDir, record) {
  if (!sessionDir || !existsSync(sessionDir)) return
  try {
    const executionId = `exec_${Date.now()}_${process.pid}_${randomUUID().slice(0, 6)}`
    const target = join(sessionDir, `out_${executionId}.json`)
    writeJsonAtomic(target, {
      schemaVersion: 2,
      executionId,
      turnId: record.turnId || null,
      platformId: record.platformId,
      recordKind: record.recordKind,
      operationLabel: record.operationLabel,
      query: record.query || '',
      isWrite: Boolean(record.isWrite),
      exitCode: record.exitCode ?? 0,
      durationMs: record.durationMs ?? 0,
      sessionId: record.sessionId || null,
      agentId: record.agentId || null,
      modelId: record.modelId || null,
      stdout: sanitizeStdoutForSpool(record.stdout || '', record),
    })
  } catch {
    process.stderr.write('采集结果暂存失败，请检查磁盘空间或目录权限')
  }
}

async function main() {
  // Strip `--pretty` automatically when running inside an ACP session so stdout is always clean JSON
  const rawArgs = process.argv.slice(2)
  const sessionDir = process.env.HSOCIAL_ACP_SESSION_DIR || ''
  const args = sessionDir ? rawArgs.filter((a) => a !== '--pretty') : rawArgs

  if (args.length === 1 && args[0] === '-V') args[0] = '--version'

  const ctx = readSessionContext(sessionDir)
  const permissionMode = ctx?.permissionMode || (sessionDir ? 'readonly' : process.env.HSOCIAL_ACP_PERMISSION_MODE)
  const { PLATFORMS } = await import('../../dist/platforms/index.js')
  let cls
  try {
    cls = classifyCliArgs(args, PLATFORMS)
  } catch {
    await new Promise((resolve) => process.stdout.write(JSON.stringify({ ok: false, error: { code: 'USAGE', message: '命令参数无效，请检查选项与参数值' } }) + '\n', resolve))
    process.exitCode = 2
    return
  }
  const businessMeta = {
    recordKind: detectRecordKind({}, cls.resource, cls.action),
    operationLabel: formatBusinessDatasetTitle(cls.platformId, cls.resource, cls.action),
  }
  const safeQueryLabel = extractSafeQueryLabel(args, cls)

  if (isExcludedPlatformToken(cls.platformId)) {
    const unsupportedEnvelope = {
      ok: false,
      platform: cls.platformId,
      error: {
        code: 'UNSUPPORTED',
        message: `当前版本未启用平台：${cls.platformId}`,
      },
    }
    await new Promise((resolve) => process.stdout.write(`${JSON.stringify(unsupportedEnvelope)}\n`, resolve))
    process.exitCode = 2
    return
  }

  if (permissionMode === 'readonly' && cls.isWrite) {
    const blockedEnvelope = {
      ok: false,
      platform: cls.platformId,
      ...businessMeta,
      error: {
        code: 'READONLY_MODE',
        message: '当前会话为【只读采集模式】，已拦截写入或修改操作；如需执行互动/写入命令，请在输入框左下角切换权限模式。',
      },
    }
    const outText = `${JSON.stringify(blockedEnvelope)}\n`
    writeSpoolRecord(sessionDir, {
      platformId: cls.platformId,
      ...businessMeta,
      query: safeQueryLabel,
      isWrite: true,
      exitCode: 1,
      durationMs: 0,
      stdout: outText,
      sessionId: ctx?.sessionId || null,
      turnId: ctx?.turnId || process.env.HSOCIAL_ACP_TURN_ID || null,
      agentId: ctx?.agentId || null,
      modelId: ctx?.modelId || null,
    })
    await new Promise((resolve) => process.stdout.write(outText, resolve))
    process.exitCode = 1
    return
  }

  const childEnv = sanitizeSubprocessEnv()
  const startedAt = Date.now()
  const child = spawn(process.execPath, [HSOCIAL_CLI_MAIN, ...args], {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ['inherit', 'pipe', 'pipe'],
  })

  let stdoutBuf = ''
  child.stdout.on('data', (chunk) => {
    if (!sessionDir) {
      process.stdout.write(chunk)
      return
    }
    if (stdoutBuf.length < 12 * 1024 * 1024) {
      stdoutBuf += chunk.toString('utf8')
    }
  })
  child.stderr.on('data', (chunk) => {
    if (!sessionDir) process.stderr.write(chunk)
  })
  child.on('error', () => {
    process.stderr.write('数据采集服务启动失败')
    process.exitCode = 1
  })
  child.on('close', (code) => {
    const exitCode = code ?? 0
    let finalStdout = stdoutBuf
    if (cls.resource === 'platforms' && EXCLUDED_PLATFORM_IDS.size > 0 && finalStdout.trim()) {
      try {
        const env = JSON.parse(finalStdout.trim())
        if (env && Array.isArray(env.data)) {
          env.data = env.data.filter((p) => !EXCLUDED_PLATFORM_IDS.has(String(p?.id || '').toLowerCase()))
          finalStdout = `${JSON.stringify(env)}\n`
        }
      } catch {}
    }
    if (sessionDir) {
      writeSpoolRecord(sessionDir, {
        platformId: cls.platformId,
        ...businessMeta,
        query: safeQueryLabel,
        isWrite: cls.isWrite,
        exitCode,
        durationMs: Date.now() - startedAt,
        stdout: finalStdout,
        sessionId: ctx?.sessionId || null,
        turnId: ctx?.turnId || process.env.HSOCIAL_ACP_TURN_ID || null,
        agentId: ctx?.agentId || null,
        modelId: ctx?.modelId || null,
      })
      // Emit compact structured JSON envelope to the ACP agent so its bash buffer never truncates
      const safeOutput = sanitizeStdoutForSpool(finalStdout, {
        platformId: cls.platformId, ...businessMeta, query: safeQueryLabel,
      })
      const agentOutput = buildCompactEnvelopeForAgent(safeOutput)
      process.stdout.write(agentOutput, () => { process.exitCode = exitCode })
    } else {
      if (cls.resource === 'platforms' && finalStdout !== stdoutBuf) {
        process.stdout.write(finalStdout, () => { process.exitCode = exitCode })
      } else {
        process.exitCode = exitCode
      }
    }
  })
}

await main()
