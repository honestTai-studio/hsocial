import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, vi } from 'vitest'
import { run } from '../src/cli/dispatch.js'
import { syncInstalledPlatformPlugins } from '../src/platforms/index.js'

const MOCK_X_PLUGIN = `
const sdk = globalThis[Symbol.for('hsocial.pluginSdk')];
const { definePlatform } = sdk.registry;
const { filter, PUBLISH, QUOTE, visibility } = sdk.options;
const { httpClient } = sdk.toolkit;
const { cookieCredential, finishLogin } = sdk.login;
const { HsocialError } = sdk.errors;
const { z } = require('zod');

const authLogin = async (ctx) => {
  const raw = String(ctx.options.cookie || '').trim();
  const c = cookieCredential(ctx, raw, '.x.com');
  const res = await httpClient({ ...ctx, credential: c }).request({ url: 'https://x.com/i/api/graphql/viewer' });
  const body = await res.json();
  const u = body?.data?.viewer?.user_results?.result;
  const user = { id: String(u?.rest_id || '10001'), name: u?.core?.name ?? 'User', url: null, avatar: u?.avatar?.image_url ?? null };
  return finishLogin(ctx, c, user);
};

const authStatus = async (ctx) => {
  const res = await httpClient(ctx).request({ url: 'https://x.com/i/api/graphql/viewer' });
  if (res.status === 429) throw new HsocialError('RISK_CONTROL', '429', { detail: { kind: 'rate_limit', retry_after: 60 } });
  const body = await res.json().catch(() => ({}));
  if (body?.errors?.[0]?.code === 326) {
    throw new HsocialError('RISK_CONTROL', '账号需要人机验证', { hint: 'https://x.com/account/access', detail: { kind: 'captcha' } });
  }
  const u = body?.data?.viewer?.user_results?.result;
  if (!u?.rest_id) return { logged_in: false, user: null };
  return { logged_in: true, user: { id: String(u.rest_id), name: u.core?.name ?? null, url: null, avatar: u.avatar?.image_url ?? null } };
};

const itemGet = async (ctx) => {
  const res = await httpClient(ctx).request({ url: 'https://x.com/i/api/graphql/item/' + ctx.args.item });
  return await res.json().catch(() => ({ id: String(ctx.args.item) }));
};

const itemSearch = async (ctx) => {
  const res = await httpClient(ctx).request({ url: 'https://x.com/i/api/graphql/search' });
  return { data: await res.json().catch(() => []), page: { cursor: null, has_more: false } };
};

const noop = async () => ({ ok: true });

module.exports = definePlatform({
  id: 'x',
  name: 'X',
  aliases: ['twitter'],
  item: '推文',
  endpoints: {
    web: {
      login: { methods: ['cookie'], default: 'cookie' },
      commands: {
        'auth login': { coverage: 'full', handler: async () => authLogin },
        'auth status': { coverage: 'full', handler: async () => authStatus },
        'user get': { coverage: 'full', handler: async () => noop },
        'user search': { coverage: 'full', handler: async () => noop },
        'user items': { coverage: 'full', handler: async () => noop },
        'item get': { coverage: 'full', handler: async () => itemGet },
        'item search': {
          coverage: 'full',
          note: '--type video / image 走媒体搜索，按类型过滤，不能和 --sort latest 一起用',
          options: { sort: filter.sort('general', 'latest'), type: filter.type('all', 'video', 'image') },
          handler: async () => itemSearch,
        },
        'item media': { coverage: 'full', handler: async () => noop },
        'item download': { coverage: 'full', handler: async () => noop },
        'item delete': { coverage: 'full', handler: async () => noop },
        'item publish': {
          coverage: 'full',
          supports: ['text', 'image', 'video', 'visibility'],
          options: { visibility: visibility('public'), quote: QUOTE },
          handler: async () => noop,
        },
        'comment delete': { coverage: 'full', handler: async () => noop },
        'feed list': { coverage: 'partial', options: { kind: filter.kind('recommend', 'following') }, handler: async () => noop },
        'msg send': 'none',
        'msg revoke': 'none',
        'msg delete': 'none',
        'folder list': 'none',
        'folder update': 'none',
        'folder delete': 'none',
        'article publish': {
          coverage: 'full',
          summary: '发文章',
          args: [],
          options: { title: z.string().optional(), text: z.string(), cover: PUBLISH.cover },
          auth: 'required',
          output: '{id url}',
          handler: async () => noop,
        },
        'article delete': {
          coverage: 'full',
          summary: '删文章',
          args: [{ name: 'article', summary: '文章：ID 或 URL' }],
          auth: 'required',
          confirm: true,
          output: '{id}',
          handler: async () => noop,
        },
      },
    },
    app: 'planned',
    pc: 'planned',
  },
  hooks: {
    health: { keyCookies: ['auth_token', 'ct0'] },
    capture: { spec: { loginUrl: 'https://x.com/home', domains: ['x.com', 'twitter.com'], loginCookieGroups: [['auth_token']] } },
  },
});
`

const MOCK_TIKTOK_PLUGIN = `
const sdk = globalThis[Symbol.for('hsocial.pluginSdk')];
const { definePlatform } = sdk.registry;
const { CookieJar } = sdk.cookies;
const { HsocialError } = sdk.errors;

const ttNoop = async () => ({ ok: true });
const msgSend = async (ctx) => {
  if (ctx.options.to && ctx.options.item) throw new HsocialError('UNSUPPORTED', '不支持同时指定 --to 和 --item');
  return { ok: true };
};

module.exports = definePlatform({
  id: 'tiktok',
  name: 'TikTok',
  aliases: ['tt'],
  item: '视频',
  endpoints: {
    web: {
      login: { methods: ['cookie'], default: 'cookie' },
      commands: {
        'auth login': { coverage: 'full', handler: async () => ttNoop },
        'auth status': { coverage: 'full', handler: async () => async () => ({ logged_in: true, user: { id: 'tt1', name: 'TT', url: null, avatar: null } }) },
        'item get': { coverage: 'full', handler: async () => ttNoop },
        'live send': { coverage: 'partial', handler: async () => ttNoop },
        'msg send': { coverage: 'partial', handler: async () => msgSend },
        'folder add': {
          coverage: 'full',
          summary: '把{item}加入收藏夹',
          args: [{ name: 'folder', summary: '收藏夹 ID' }, { name: 'item', summary: '{item}：ID 或 URL' }],
          output: '{id}',
          auth: 'required',
          handler: async () => ttNoop,
        },
      },
    },
    app: 'planned',
    pc: 'planned',
  },
  hooks: {
    health: {
      keyCookies: ['sessionid', 'sid_tt'],
      securityKey: 'tiktok_security',
      securitySummary: (credential) => {
        const device = credential?.device ?? {};
        const present = (v) => typeof v === 'string' && !!v.trim();
        const cookies = new CookieJar(credential?.scopes?.main?.cookies ?? []).forUrl('https://www.tiktok.com/');
        const has_device_id = present(device.device_id);
        const has_private_key = present(device.ticket_guard_private_key);
        const has_encrypt_ticket = present(device.ticket_guard_encrypt_ticket);
        const has_ts_sign = present(device.ticket_guard_ts_sign);
        const has_tt_csrf = present(device.tt_csrf_token) || cookies.some(({ name, value }) => name === 'tt_csrf_token' && present(value));
        const has_secsdk_csrf = present(device.secsdk_csrf_token);
        const write_ready = has_device_id && has_private_key && has_encrypt_ticket && has_ts_sign && has_tt_csrf && has_secsdk_csrf;
        return { has_device_id, has_private_key, has_encrypt_ticket, has_ts_sign, has_tt_csrf, has_secsdk_csrf, write_ready };
      },
      containsPlatformSecret: (value, credential) => {
        const contains = (field) => {
          if (typeof field === 'string') return !!field && (value === field || (field.length >= 4 && value.includes(field)));
          return !!field && typeof field === 'object' && Object.values(field).some(contains);
        };
        const containsStored = (field) => {
          if (typeof field === 'string') {
            if (contains(field)) return true;
            if (!/^\\s*[{[]/.test(field)) return false;
            try { return containsStored(JSON.parse(field)); } catch { return false; }
          }
          return !!field && typeof field === 'object' && Object.values(field).some(containsStored);
        };
        const d = credential.device || {};
        if ([d.ticket_guard_private_key, d.ticket_guard_encrypt_ticket, d.ticket_guard_ts_sign, d.tt_csrf_token, d.secsdk_csrf_token]
          .some((f) => typeof f === 'string' && f.trim() && value.includes(f))) return true;
        if (typeof d.document_cookie === 'string' && d.document_cookie.split(';').some((c) => c.includes('=') && contains(c.slice(c.indexOf('=') + 1).trim()))) return true;
        if ([d.local_storage, d.session_storage, d.shared_cache, d.browser_metrics].some(containsStored)) return true;
        return false;
      },
    },
    capture: { spec: { loginUrl: 'https://www.tiktok.com/', domains: ['tiktok.com'], loginCookieGroups: [['sessionid'], ['sessionid_ss'], ['sid_tt']] } },
  },
});
`

const MOCK_YOUTUBE_PLUGIN = `
const sdk = globalThis[Symbol.for('hsocial.pluginSdk')];
const { definePlatform } = sdk.registry;
const { httpClient } = sdk.toolkit;

const ytItemSearch = async (ctx) => {
  const res = await httpClient(ctx).request({ url: 'https://www.youtube.com/youtubei/v1/search?q=' + encodeURIComponent(String(ctx.args.query || '')) });
  const body = await res.json();
  return { data: Array.isArray(body?.items) ? body.items : [], page: { cursor: null, has_more: false } };
};

const ytNoop = async () => ({ ok: true });

module.exports = definePlatform({
  id: 'youtube',
  name: 'YouTube',
  aliases: ['yt'],
  item: '视频',
  endpoints: {
    web: {
      guest: true,
      login: { methods: ['cookie'], default: 'cookie' },
      commands: {
        'auth login': { coverage: 'full', handler: async () => ytNoop },
        'auth status': { coverage: 'full', handler: async () => async () => ({ logged_in: false, user: null }) },
        'item search': { coverage: 'full', handler: async () => ytItemSearch },
        'channel create': {
          coverage: 'full',
          summary: '创建频道',
          args: [],
          auth: 'required',
          output: 'User',
          handler: async () => ytNoop,
        },
      },
    },
    app: 'planned',
    pc: 'planned',
  },
  hooks: {
    health: { keyCookies: ['SAPISID', '__Secure-3PAPISID'] },
    capture: { spec: { loginUrl: 'https://www.youtube.com/', domains: ['youtube.com', 'google.com'], loginCookieGroups: [['SAPISID'], ['__Secure-3PAPISID']] } },
  },
});
`

export function writeMockPlugins(homeDir: string): string {
  const root = join(homeDir, 'plugins')
  for (const [id, code] of [
    ['tiktok', MOCK_TIKTOK_PLUGIN],
    ['x', MOCK_X_PLUGIN],
    ['youtube', MOCK_YOUTUBE_PLUGIN],
  ] as const) {
    const dir = join(root, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ id, kind: 'plugin', entry: 'index.cjs', enabled: true }), 'utf8')
    writeFileSync(join(dir, 'index.cjs'), code, 'utf8')
  }
  return root
}

/** 每个测试一个临时的 HSOCIAL_HOME；传 mockPlatforms=true 时自动在临时目录安装轻量测试插件并热加载。 */
export function useTempHome(opts: { mockPlatforms?: boolean } = {}): { readonly dir: string } {
  const state = { dir: '' }
  let previous: string | undefined
  beforeEach(async () => {
    previous = process.env.HSOCIAL_HOME
    state.dir = mkdtempSync(join(tmpdir(), 'hsocial-test-'))
    process.env.HSOCIAL_HOME = state.dir
    if (opts.mockPlatforms) {
      writeMockPlugins(state.dir)
    }
    await syncInstalledPlatformPlugins()
  })
  afterEach(async () => {
    if (previous === undefined) delete process.env.HSOCIAL_HOME
    else process.env.HSOCIAL_HOME = previous
    rmSync(state.dir, { recursive: true, force: true })
    await syncInstalledPlatformPlugins(join(tmpdir(), '__hsocial_empty_plugins_dir__'))
  })
  return state
}

// NTFS permits junctions even when the test user lacks the file symlink privilege.
export async function createTestLink(target: string, link: string) {
  try {
    await symlink(target, link)
  } catch (err) {
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    const directory = target + '.junction-target'
    await mkdir(directory)
    await symlink(directory, link, 'junction')
  }
  if (!(await lstat(link)).isSymbolicLink()) throw new Error('测试链接创建失败')
}

export interface CliResult {
  code: number
  stdout: string
  stderr: string
  /** stdout 上的信封（json 格式）。 */
  env: any
}

/** 在进程内执行一次 hsocial，捕获 stdout / stderr。 */
export async function cli(...argv: string[]): Promise<CliResult> {
  const out: string[] = []
  const err: string[] = []
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => (out.push(String(s)), true))
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => (err.push(String(s)), true))
  try {
    const code = await run(argv)
    const stdout = out.join('')
    let env: any = null
    try {
      env = JSON.parse(stdout)
    } catch {}
    return { code, stdout, stderr: err.join(''), env }
  } finally {
    o.mockRestore()
    e.mockRestore()
  }
}
