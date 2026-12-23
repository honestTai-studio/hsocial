import type { Platform } from '../core/registry.js'

/**
 * 开源核心默认不内置闭源社交平台源码。
 * 社交与扩展平台适配器以独立插件包形式
 * 托管在官方市场，由用户在客户端或 CLI 按需安装至 ~/.hsocial/plugins/<id>/ 并热加载。
 */
export const BUILTIN_PLATFORMS: Platform[] = []
