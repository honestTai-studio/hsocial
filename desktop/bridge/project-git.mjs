import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const failure = (message) => Object.assign(new Error(message), { code: 'GIT_BRANCH' })

// A bridge started from a hook or another checkout must never read or modify
// that checkout instead of the selected project, including during remote review.
export function projectGitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_EXTERNAL_DIFF']) {
    delete env[key]
  }
  return env
}

async function git(dir, args) {
  const { stdout } = await run('git', ['--no-optional-locks', '-C', dir, ...args], {
    env: projectGitEnv(), timeout: args[0] === 'switch' ? 15000 : 4000, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
  })
  return stdout.trimEnd()
}

export async function projectBranches(dir, projectId, summaryOnly = false) {
  const entry = await lstat(join(dir, '.git')).catch(() => null)
  const empty = { projectId, isGit: false, branch: null, head: null, local: [], remote: [], occupied: [] }
  if (!entry || (!entry.isDirectory() && !entry.isFile())) return empty
  try {
    // Accept a linked worktree but never fall back to an enclosing repository.
    const root = await git(dir, ['rev-parse', '--show-toplevel'])
    if (await realpath(root) !== await realpath(dir)) return empty
    const [ref, head, refs] = await Promise.all([
      git(dir, ['symbolic-ref', '-q', 'HEAD']).catch((err) => {
        if (err.code !== 1) throw err
        return ''
      }),
      git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch((err) => {
        if (err.code !== 1) throw err
        return null
      }),
      // Send occupancy only. A linked worktree may be outside the registered folder.
      summaryOnly ? '' : git(dir, ['for-each-ref', '--sort=-committerdate',
        '--format=%(refname)%09%(symref)%09%(if)%(worktreepath)%(then)1%(else)0%(end)', 'refs/heads/', 'refs/remotes/']),
    ])
    const state = { ...empty, isGit: true, branch: ref.replace(/^refs\/heads\//, '') || null, head }
    for (const row of refs.split('\n')) {
      const [name, symbolic, inUse] = row.split('\t')
      if (symbolic) continue
      if (name.startsWith('refs/heads/') && name !== ref) {
        state.local.push(name.slice(11))
        if (inUse === '1') state.occupied.push(name.slice(11))
      }
      if (name.startsWith('refs/remotes/')) state.remote.push(name.slice(13))
    }
    if (state.branch && !summaryOnly) state.local.unshift(state.branch)
    return state
  } catch (err) {
    if (err.killed || ['EACCES', 'EPERM'].includes(err.code) || /permission denied|operation not permitted/i.test(err.stderr)) {
      throw failure('无法访问项目，请在执行设备上确认文件夹读取权限后刷新')
    }
    throw failure('无法读取 Git 分支，请检查执行设备上的 Git 和项目目录')
  }
}

export async function switchBranch(dir, params, assertAvailable) {
  const { projectId, kind, name, expectedBranch, expectedHead, confirmed } = params
  if (confirmed !== true || typeof name !== 'string' || !name || name.startsWith('-') ||
      name.includes('\0') || name === 'HEAD' || name === '@' || !['local', 'remote', 'create'].includes(kind)) {
    throw failure('请选择有效分支并确认切换')
  }
  const current = await projectBranches(dir, projectId)
  if (!current.isGit) throw failure('所选项目不是 Git 仓库')
  if (expectedBranch !== current.branch || expectedHead !== current.head) {
    throw failure('当前分支或提交已变化，请刷新后重新选择')
  }
  const args = ['switch', '--no-guess', '--no-recurse-submodules', '--no-overwrite-ignore']
  let destination = name
  if (kind === 'local') {
    if (!current.local.includes(name)) throw failure('本地分支已变化，请刷新后重新选择')
    if (current.occupied.includes(name)) throw failure('该分支已在另一个工作树中使用')
    args.push('--', name)
  } else {
    if (kind === 'remote') {
      if (!current.remote.includes(name) || !name.includes('/')) throw failure('远程分支已变化，请刷新后重新选择')
      destination = name.slice(name.indexOf('/') + 1)
    }
    if (current.local.includes(destination)) throw failure('同名本地分支已存在，请直接选择本地分支')
    const valid = await git(dir, ['check-ref-format', '--branch', destination]).catch(() => null)
    if (valid !== destination || destination === '@') throw failure('分支名无效，请使用合法的 Git 分支名')
    args.push('-c', destination)
    if (kind === 'remote') args.push('--track', '--', `refs/remotes/${name}`)
  }
  assertAvailable()
  try {
    await git(dir, args)
  } catch (err) {
    // Never return Git stderr to a paired device. It can contain paths or URLs.
    if (/overwritten|would be removed|not uptodate/i.test(err.stderr)) {
      throw failure('切换会覆盖工作区文件，请先提交或贮藏改动，或移走冲突文件')
    }
    if (/already (checked out|used by worktree)/i.test(err.stderr)) throw failure('该分支已在另一个工作树中使用')
    throw failure('Git 未能完成切换，请刷新分支并检查工作区或正在进行的合并')
  }
  const result = await projectBranches(dir, projectId, true)
  if (result.branch !== destination) throw failure('工作区分支已变化，请刷新确认')
  return result
}
