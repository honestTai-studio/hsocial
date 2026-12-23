import * as authStore from './auth-store.js'
import * as chromium from './chromium.js'
import * as config from './config.js'
import * as cookies from './cookies.js'
import * as errors from './errors.js'
import * as files from './files.js'
import * as fingerprint from './fingerprint.js'
import * as fsutil from './fsutil.js'
import * as guard from './guard.js'
import * as hash from './hash.js'
import * as http from './http.js'
import * as image from './image.js'
import * as log from './log.js'
import * as login from './login.js'
import * as mp4 from './mp4.js'
import * as normalize from './normalize.js'
import * as options from './options.js'
import * as paths from './paths.js'
import * as pb from './pb.js'
import * as py from './py.js'
import * as rand from './rand.js'
import * as registry from './registry.js'
import * as schemas from './schemas.js'
import * as sessionLock from './session-lock.js'
import * as stream from './stream.js'
import * as toolkit from './toolkit.js'
import * as vm from './vm.js'
import * as vocab from './vocab.js'

export const PLUGIN_SDK_SYMBOL = Symbol.for('hsocial.pluginSdk')

export type HsocialPluginSdk = Record<string, unknown>

let installed = false

/**
 * 在加载外部市场插件前向全局注入宿主 Core SDK，使混淆打包后的插件
 * 复用宿主单实例（HsocialError / RAW / 配置 / 凭证锁 / 路径解析）。
 */
export function installPluginSdk(): HsocialPluginSdk {
  const g = globalThis as Record<symbol, HsocialPluginSdk | undefined>
  if (!installed || !g[PLUGIN_SDK_SYMBOL]) {
    g[PLUGIN_SDK_SYMBOL] = Object.freeze({
      'auth-store': authStore,
      chromium,
      config,
      cookies,
      errors,
      files,
      fingerprint,
      fsutil,
      guard,
      hash,
      http,
      image,
      log,
      login,
      mp4,
      normalize,
      options,
      paths,
      pb,
      py,
      rand,
      registry,
      schemas,
      'session-lock': sessionLock,
      stream,
      toolkit,
      vm,
      vocab,
    })
    installed = true
  }
  return g[PLUGIN_SDK_SYMBOL]!
}
