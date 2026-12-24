import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, lstat, mkdtemp, readdir, readlink, realpath, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

export async function launchDetached(command, args) {
  const env = { ...process.env }
  for (const name of Object.keys(env)) {
    if (/^(?:BASH_ENV$|ENV$|DYLD_|BASH_FUNC_)/.test(name)) delete env[name]
  }
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true,
    cwd: dirname(command), shell: false, env })
  await once(child, 'spawn')
  child.unref()
}

function hostExecutable() {
  // Node lives outside the .app. Tauri passes its own executable as a separate argv element.
  const index = process.argv.indexOf('--host-exe')
  return index > 0 ? process.argv[index + 1] : undefined
}

export async function lockInstaller(path) {
  const exe = hostExecutable()
  if (!exe) throw new Error('请从桌面客户端运行安装器')
  const guard = spawn(exe, ['--lock-update', path], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const ready = new Promise((resolve, reject) => {
    guard.stdout.once('data', data => data.toString() === '1' ? resolve() : reject(new Error('文件锁响应异常')))
    guard.once('error', reject)
    guard.once('exit', () => reject(new Error('无法锁定安装包，请关闭占用程序后重试')))
  })
  const timer = setTimeout(() => guard.kill(), 10000)
  try { await ready } catch (e) { guard.kill(); throw e } finally { clearTimeout(timer) }
  return guard
}

function runningApp() {
  let path = dirname(hostExecutable() ?? process.execPath)
  while (path !== dirname(path)) {
    if (path.endsWith('.app')) return path
    path = dirname(path)
  }
}

async function readArchive(file, stage, extract) {
  // bsdtar consumes the inherited, already authenticated inode, never the download path.
  // Keep its built-in traversal/symlink checks enabled and disallow replacing earlier entries.
  const args = extract ? ['-xkf', '/dev/fd/3', '--no-same-owner', '-C', stage] : ['-tf', '/dev/fd/3']
  const child = spawn('/usr/bin/bsdtar', args, { stdio: ['ignore', 'pipe', 'ignore', file.fd],
    env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }, timeout: 180000 })
  const output = []
  let bytes = 0
  child.stdout.on('data', chunk => {
    bytes += chunk.length
    if (bytes > 16 * 1024 * 1024) child.kill()
    else output.push(chunk)
  })
  const [code] = await once(child, 'close')
  if (code !== 0) throw new Error('无法安全读取或解压 ZIP 更新包')
  if (!extract) {
    const names = Buffer.concat(output).toString('utf8').replace(/\n$/, '').split('\n')
    for (const name of names) {
      if (!/^hsocial\.app(?:\/|$)/.test(name) || /[\\\x00-\x1f]/.test(name) || name.split('/').includes('..')) {
        throw new Error('ZIP 包含越界路径或无效应用目录')
      }
    }
  }
}

async function validateBundle(root) {
  const base = await realpath(root)
  const binary = join(root, 'Contents/MacOS/hsocial-desktop')
  let found = false
  async function visit(path) {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) {
      const target = await readlink(path)
      const physical = await realpath(path).catch(() => '')
      if (isAbsolute(target) || !resolve(dirname(path), target).startsWith(root + sep) || !physical.startsWith(base + sep)) {
        throw new Error('应用内符号链接指向外部或无效路径')
      }
    } else if (stat.isDirectory()) {
      for (const name of await readdir(path)) await visit(join(path, name))
    } else if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o6000)) {
      throw new Error('应用含有硬链接或不安全的特殊文件')
    } else if (path === binary && (stat.mode & 0o100)) found = true
  }
  if (!(await lstat(root)).isDirectory()) throw new Error('无效的应用根目录')
  await visit(root)
  if (!found) throw new Error('更新包缺少可执行文件 hsocial-desktop')
}

// All paths are positional parameters. The stage is a private sibling of the target,
// so both moves stay on the same volume. Never remove a backup if rollback failed.
const swapScript = `set -eu
umask 077
pid=$1
app=$2
stage=$3
new="$stage/hsocial.app"
backup="$stage/previous.app"
tries=0
while kill -0 "$pid" 2>/dev/null; do
  tries=$((tries+1))
  [ "$tries" -lt 300 ] || exit 1
  /bin/sleep 0.2
done
[ ! -L "$app" ] && [ ! -L "$stage" ] && [ ! -L "$new" ] || exit 1
[ "$(/usr/bin/stat -f '%d:%i' "$app")" = "$4" ] || exit 1
[ "$(/usr/bin/stat -f '%d:%i' "$new")" = "$5" ] || exit 1
[ -x "$new/Contents/MacOS/hsocial-desktop" ] || exit 1
rollback() {
  if [ -d "$backup" ]; then
    if [ -e "$app" ]; then /bin/mv "$app" "$stage/failed.app" || exit 1; fi
    /bin/mv "$backup" "$app" || exit 1
    /usr/bin/open -n "$app" || true
  else
    /bin/rm -rf "$stage" || true
  fi
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM
/bin/mv "$app" "$backup"
/bin/mv "$new" "$app"
/usr/bin/open -n "$app"
trap - EXIT HUP INT TERM
/bin/rm -rf "$stage"`

async function identity(path) {
  const stat = await lstat(path, { bigint: true })
  if (!stat.isDirectory()) throw new Error('应用目录无效，禁止符号链接')
  return `${stat.dev}:${stat.ino}`
}
export async function installVerifiedPackage({ platform, path, file, launch, appPath, recheck, guard }) {
  if (platform === 'win32') {
    if (guard && (guard.exitCode !== null || guard.signalCode !== null)) throw new Error('安装包文件锁已失效')
    await launch(path, ['/S', '/R'])
    return
  }
  if (platform !== 'darwin') throw new Error('此系统不支持自动安装')
  const app = appPath ?? runningApp()
  if (!app || !isAbsolute(app) || !basename(app).endsWith('.app')) return '当前未从 .app 启动，请打开已校验的更新包目录，解压后手动安装。'
  const oldId = await identity(app)
  const parent = dirname(app)
  await identity(parent)
  if (!appPath && !(await lstat(join(app, 'Contents/MacOS/hsocial-desktop')).catch(() => null))?.isFile()) {
    return '未定位到正在运行的 hsocial 应用，请打开更新包目录手动安装。'
  }
  let stage
  try {
    await access(app, constants.W_OK)
    await access(parent, constants.W_OK)
    stage = await mkdtemp(join(parent, '.hsocial-update-'))
  } catch (e) {
    if (!['EPERM', 'EACCES', 'EROFS'].includes(e.code)) throw e
    return '当前应用目录不可写，请打开已校验的更新包目录，解压后手动安装。'
  }
  try {
    const bundle = join(stage, 'hsocial.app')
    await readArchive(file, stage, false)
    await readArchive(file, stage, true)
    await recheck()
    await validateBundle(bundle)
    await launch('/bin/sh', ['-c', swapScript, 'hsocial-updater', String(process.ppid), app, stage, oldId, await identity(bundle)])
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}
