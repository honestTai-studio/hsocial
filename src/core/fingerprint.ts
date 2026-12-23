import { z } from 'zod'
import type { Credential } from './schemas.js'

const dimension = z.number().int().positive().max(131072)
const nonNegativeDimension = z.number().int().min(0).max(131072)
const offsetDimension = z.number().int().min(-131072).max(131072)
const label = z.string().trim().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/)
const optionalLabel = z.string().trim().max(512).regex(/^[^\x00-\x1f\x7f]*$/)
const brandEntry = z.object({ brand: optionalLabel, version: optionalLabel })
const geometry = z.object({
  innerWidth: nonNegativeDimension.optional(),
  innerHeight: nonNegativeDimension.optional(),
  outerWidth: nonNegativeDimension.optional(),
  outerHeight: nonNegativeDimension.optional(),
})
const fingerprint = z.object({
  ua: label.regex(/^Mozilla\/5\.0 .*\bChrome\/[\d.]+/).refine((value) => !/[@=]|cookie|token|authorization|password|private.key|bearer/i.test(value)),
  platform: label.optional(),
  language: optionalLabel.optional(),
  languages: z.array(optionalLabel).max(16).optional(),
  timezone: optionalLabel.optional(),
  uaData: z.object({
    platform: optionalLabel.optional(),
    mobile: z.boolean().optional(),
    brands: z.array(brandEntry).max(16).optional(),
  }).nullish(),
  cpu: z.number().int().positive().max(4096).nullish(),
  memory: z.number().positive().max(65536).nullish(),
  screen: geometry.extend({
    width: dimension,
    height: dimension,
    availWidth: nonNegativeDimension.optional(),
    availHeight: nonNegativeDimension.optional(),
    availLeft: offsetDimension.optional(),
    availTop: offsetDimension.optional(),
  }).optional(),
  window: geometry.optional(),
  webgl: z.object({ vendor: optionalLabel, renderer: optionalLabel }).nullish(),
})

export function osFor(value?: string): 'macos' | 'windows' | 'linux' | null {
  if (!value) return null
  if (/MacIntel|Macintosh|Mac\s*OS/i.test(value)) return 'macos'
  if (/Windows|Win32|Win64/i.test(value)) return 'windows'
  if (/Linux/i.test(value)) return 'linux'
  return null
}

export function resolveDeviceFingerprint(credential: Credential) {
  const result = fingerprint.safeParse(credential.device?.browser_fingerprint)
  if (!result.success) return null
  const data = result.data
  if (data.uaData?.mobile || /Android|iPhone|iPad/i.test(data.ua)) return null
  const os = osFor(data.uaData?.platform || undefined) ?? osFor(data.platform) ?? osFor(data.ua)
  if (!os) return null
  const webgl = data.webgl && (data.webgl.vendor || data.webgl.renderer) ? data.webgl : null
  const uaBrands = (data.uaData?.brands ?? []).filter((b) => b.brand.length > 0 && b.version.length > 0)
  return {
    ua: data.ua,
    os,
    browserVersion: data.ua.match(/\bChrome\/([\d.]+)/)?.[1] ?? null,
    platform: data.platform ?? null,
    language: data.language || null,
    languages: (data.languages ?? []).filter(Boolean),
    timezone: data.timezone || null,
    uaData: data.uaData
      ? {
          platform: data.uaData.platform || null,
          mobile: Boolean(data.uaData.mobile),
          brands: uaBrands,
        }
      : null,
    cpu: data.cpu ?? null,
    memory: data.memory ?? null,
    screen: data.screen ? { ...data.screen, ...data.window } : null,
    webgl,
  }
}

export type DeviceFingerprint = NonNullable<ReturnType<typeof resolveDeviceFingerprint>>
