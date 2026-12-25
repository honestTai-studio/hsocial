#!/usr/bin/env node
// Build official hsocial website into website/dist/ (zero framework dependencies)
// Includes full Zero-JS static pre-rendering, pure interactive CSS 3D scenes, SEO (canonical/hreflang/OG/Twitter/JSON-LD/sitemap/robots), and GEO (llms.txt + llms-full.txt)
// Usage:
//   node website/build.mjs           -> generates website/dist/
//   node website/build.mjs --sync    -> refreshes src/github.json from local git commits before building
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = join(here, 'src')
const dist = join(here, 'dist')

const copy = JSON.parse(readFileSync(join(src, 'copy.json'), 'utf8'))
const github = existsSync(join(src, 'github.json'))
  ? JSON.parse(readFileSync(join(src, 'github.json'), 'utf8'))
  : { release: copy.version, commits: 0, days: [] }

if (process.argv.includes('--sync')) {
  try {
    const raw = execFileSync('git', ['log', '--format=%ad', '--date=short'], {
      cwd: join(here, '..'),
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean)
    const days = {}
    for (const day of raw) days[day] = (days[day] || 0) + 1
    github.release = copy.version
    github.days = Object.entries(days).sort().slice(-14)
    github.commits = Object.values(days).reduce((a, b) => a + b, 0)
    writeFileSync(join(src, 'github.json'), JSON.stringify(github, null, 2) + '\n')
  } catch {}
} else {
  github.release = copy.version
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

const SITE_URL = (copy.siteUrl || 'https://hsocial.app').replace(/\/+$/, '')
const REPO = copy.repo
const GH = `https://github.com/${REPO}`
const TESTFLIGHT = copy.iosTestFlightUrl || 'https://testflight.apple.com/join/FnP6fz5z'
const TODAY = new Date().toISOString().slice(0, 10)
const zh = copy.zh
const en = copy.en

const siteData = { ...copy, github }
const safeJson = JSON.stringify(siteData).replace(/</g, '\\u003c')

// =========================================================================
// Schema.org @graph JSON-LD (SEO + GEO structured knowledge graph)
// =========================================================================
const jsonLd = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebSite',
      '@id': `${SITE_URL}/#website`,
      url: `${SITE_URL}/`,
      name: 'hsocial',
      description: zh.metaDesc,
      inLanguage: ['zh-CN', 'en'],
    },
    {
      '@type': 'Organization',
      '@id': `${SITE_URL}/#organization`,
      name: 'honestTai-studio',
      url: `${SITE_URL}/`,
      logo: `${SITE_URL}/media/logo.png`,
      email: copy.sponsorEmail,
      sameAs: [GH],
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${SITE_URL}/#software`,
      name: 'hsocial',
      alternateName: 'hsocial AI Agent Workbench',
      url: `${SITE_URL}/`,
      downloadUrl: `${GH}/releases/latest`,
      softwareVersion: copy.version,
      applicationCategory: 'DeveloperApplication',
      applicationSubCategory: 'AI Agent Workbench & Multi-Device Remote Workspace',
      operatingSystem: 'macOS 14+, Windows 10/11, Linux, iOS',
      license: 'https://www.gnu.org/licenses/agpl-3.0.html',
      isAccessibleForFree: true,
      image: `${SITE_URL}/media/og-cover.jpg`,
      screenshot: `${SITE_URL}/media/desktop-session.webp`,
      description: en.metaDesc,
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'USD',
      },
      author: { '@id': `${SITE_URL}/#organization` },
      sponsor: copy.defaultSponsors.map((s) => ({
        '@type': 'Organization',
        name: s.name,
        url: s.websiteUrl,
        description: s.enTagline || s.tagline,
      })),
      featureList: [
        'Orchestrate 7+ AI Agent engines (Claude Code, Codex, Antigravity, Gemini, Kimi Code, Qwen Code, OpenCode) with in-app official sign-in, shared local memory, and machine-wide shared MCP servers',
        'macOS & Windows 4K/60fps hardware H.264 Remote Desktop (ScreenCaptureKit + VideoToolbox on macOS, standalone Rust DXGI + Media Foundation H.264 host on Windows) plus iPhone screen mirroring',
        'Privacy-first local Voice Input (AVAudioEngine + SFSpeechRecognizer; Web Speech fallback)',
        'Silent macOS background Computer Control (Accessibility + Vision) with hardcoded vault blocklist',
        '24/7 server personal assistants, one-step Linux VPS & HTTPS relay deployment, Google Workspace MCP support, and live CPU/memory/disk hardware telemetry',
        'One-click Model Provider Switcher with 30+ presets, HRouter & CC Switch import, encrypted remote sync',
        'Live Artifact preview (HTML, PDF, DOCX, XLSX, PPTX, CSV, Markdown) & 64 MiB Noise encrypted transfers',
        'Noise IK / IKpsk1 end-to-end encrypted multi-device mesh (LAN, Tailscale, automatic failover across up to 4 self-hosted relays)',
        '26-tool stdio MCP runtime & hot-loadable Plugin SDK (~/.hsocial/plugins/)',
      ],
    },
    {
      '@type': 'VideoObject',
      '@id': `${SITE_URL}/#launch-film`,
      name: 'hsocial — Open-Source Multi-Device AI Agent Workbench Launch Film',
      description: en.metaDesc,
      thumbnailUrl: `${SITE_URL}/media/hero-film-poster.jpg`,
      contentUrl: `${SITE_URL}/media/hero-launch.mp4`,
      uploadDate: '2026-12-23',
      duration: 'PT16S',
    },
    {
      '@type': 'FAQPage',
      '@id': `${SITE_URL}/#faq`,
      mainEntity: zh.faq.items.map((item) => ({
        '@type': 'Question',
        name: item.q,
        acceptedAnswer: {
          '@type': 'Answer',
          text: item.a,
        },
      })),
    },
  ],
}
const safeJsonLd = JSON.stringify(jsonLd).replace(/</g, '\\u003c')

// =========================================================================
// Static Pre-Rendered HTML Fragments (Zero-JS SEO & GEO Crawlability!)
// =========================================================================
const ssrPlatStrip = zh.hero.platforms
  .map((p, i) => `${i > 0 ? '<i class="dot" aria-hidden="true"></i>' : ''}<span>${esc(p)}</span>`)
  .join('')

const ssrSponsors = [
  ...copy.defaultSponsors.map((sp) => {
    const host = (() => {
      try {
        return new URL(sp.websiteUrl).hostname.replace(/^www\./, '')
      } catch {
        return ''
      }
    })()
    const perks = Array.isArray(sp.perks) ? sp.perks : []
    return `<a class="sp-card${sp.tier === 'platinum' ? ' premier' : ''}" href="${esc(sp.websiteUrl)}" target="_blank" rel="noopener noreferrer">
      <div class="sp-head">
        <div class="sp-ico" style="background:${esc(sp.logoColor || '#0B3B2E')}">${esc((sp.logoLetter || sp.name).slice(0, 1))}</div>
        <div class="sp-title-col">
          <div class="sp-top">
            <span class="sp-name">${esc(sp.name)}</span>
            <span class="sp-tag${sp.tier === 'platinum' ? ' gold' : ''}">${esc(sp.badge)}</span>
          </div>
          ${host ? `<div class="sp-domain">${esc(host)}</div>` : ''}
        </div>
      </div>
      <div class="sp-desc">${esc(sp.tagline)}</div>
      <div class="sp-bottom">
        <div class="sp-perks">${perks.map((pk) => `<span class="sp-perk">${esc(pk)}</span>`).join('')}</div>
        <span class="sp-cta-pill">${esc(zh.sponsors.visitCta || '访问官网')} ↗</span>
      </div>
    </a>`
  }),
  `<button type="button" class="sp-card apply-card" data-open-sponsor>
    <div class="sp-head">
      <div class="sp-ico">+</div>
      <div class="sp-title-col">
        <div class="sp-top">
          <span class="sp-name">${esc(zh.sponsors.applyCardTitle)}</span>
        </div>
        <div class="sp-domain">${esc(copy.sponsorEmail)}</div>
      </div>
    </div>
    <div class="sp-desc">${esc(zh.sponsors.applyCardSub)}</div>
    <div class="sp-bottom">
      <div class="sp-perks">${(zh.sponsors.applyTiers || []).map((t) => `<span class="sp-perk">${esc(t)}</span>`).join('')}</div>
      <span class="sp-cta-pill">${esc(zh.sponsors.applyCta)} →</span>
    </div>
  </button>`,
].join('')

const featById = Object.fromEntries(zh.features.cards.map((c) => [c.id, c]))
const sceneById = Object.fromEntries(zh.reels.cards.map((c) => [c.id, c]))

const permMatrixDefault = ['yes', 'yes', 'extra', 'extra', 'no']
const ssrPermGrid = zh.security.rows
  .map((label, i) => {
    const code = permMatrixDefault[i]
    return `<div class="perm-item" data-s="${code}"><div>${esc(label)}</div><div class="st">${esc(zh.security[code])}</div></div>`
  })
  .join('')

const ssrMarketplace = copy.defaultMarketplace
  .map((it) => {
    const isPlugin = it.kind === 'plugin'
    return `<article class="mkt-card">
      <div class="mkt-top">
        <h3>${esc(it.name)}</h3>
        <span class="pill-mini ${isPlugin ? '' : 'pill-blue'}">${esc(isPlugin ? zh.marketplace.pluginBadge : zh.marketplace.mcpBadge)}</span>
      </div>
      <p>${esc(it.description)}</p>
      <div class="mkt-meta">
        <span>${esc(it.author)} · <span class="mono">v${esc(it.version)}</span></span>
        <span class="mono">${esc(it.id)}</span>
      </div>
    </article>`
  })
  .join('')

const ghDays = Array.isArray(github.days) ? github.days : []
const ghMax = Math.max(1, ...ghDays.map((x) => Number(x[1] || 0)))
const ssrOrbPile = ghDays
  .map(([day, count], colIdx) => {
    const n = Number(count || 0)
    const orbs = n <= 0 ? 0 : ghMax <= 8 ? n : Math.max(1, Math.round((n / ghMax) * 8))
    let dots = ''
    for (let y = 0; y < orbs; y++) dots += `<i style="--w:${colIdx * 38 + y * 44}ms" aria-hidden="true"></i>`
    return `<li title="${esc(day)}: ${n} commits"><span>${esc(String(day).slice(-2))}</span>${dots}</li>`
  })
  .join('')

const ssrChangelog = copy.defaultChangelog
  .map(
    (entry, idx) => `<article class="tl-entry${idx === 0 ? ' latest' : ''}">
      <span class="tl-node" aria-hidden="true"></span>
      <div class="tl-top">
        <div class="tl-ver-wrap">
          <span class="tl-ver">v${esc(entry.version)}</span>
          ${idx === 0 ? '<span class="pill-mini">Latest</span>' : ''}
        </div>
        <span class="tl-date">${esc(entry.date)}</span>
      </div>
      <h4>${esc(entry.title)}</h4>
      <p class="cl-sum">${esc(entry.summary)}</p>
      <ul class="cl-bullets">${entry.items.map((it) => `<li>${esc(it)}</li>`).join('')}</ul>
    </article>`
  )
  .join('')

const ssrFaq = zh.faq.items
  .map((it) => `<article class="faq-item"><h3>${esc(it.q)}</h3><p>${esc(it.a)}</p></article>`)
  .join('')

// =========================================================================
// Main HTML Output
// =========================================================================
const html = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <title>${esc(zh.metaTitle)}</title>
  <meta name="description" content="${esc(zh.metaDesc)}" />
  <meta name="keywords" content="${esc(zh.keywords)}" />
  <meta name="author" content="honestTai-studio" />
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1" />
  <meta name="theme-color" content="#f8f9fc" media="(prefers-color-scheme: light)" />
  <meta name="theme-color" content="#0c0f16" media="(prefers-color-scheme: dark)" />

  <link rel="canonical" href="${SITE_URL}/" />
  <link rel="alternate" hreflang="zh-CN" href="${SITE_URL}/" />
  <link rel="alternate" hreflang="en" href="${SITE_URL}/?lang=en" />
  <link rel="alternate" hreflang="x-default" href="${SITE_URL}/" />
  <link rel="icon" type="image/png" href="media/logo.png" />
  <link rel="apple-touch-icon" href="media/logo.png" />

  <!-- Open Graph (WeChat / Slack / Discord / LinkedIn / Google Discover) -->
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="hsocial" />
  <meta property="og:locale" content="zh_CN" />
  <meta property="og:locale:alternate" content="en_US" />
  <meta property="og:title" content="${esc(zh.metaTitle)}" />
  <meta property="og:description" content="${esc(zh.metaDesc)}" />
  <meta property="og:url" content="${SITE_URL}/" />
  <meta property="og:image" content="${SITE_URL}/media/og-cover.jpg" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="675" />
  <meta property="og:image:alt" content="hsocial — Open-Source Private Multi-Device AI Agent Workbench" />

  <!-- Twitter / X Card -->
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(en.metaTitle)}" />
  <meta name="twitter:description" content="${esc(en.metaDesc)}" />
  <meta name="twitter:image" content="${SITE_URL}/media/og-cover.jpg" />

  <!-- Schema.org @graph Structured Data (SEO + GEO) -->
  <script type="application/ld+json">${safeJsonLd}</script>

  <link rel="stylesheet" href="style.css?v=072" />
  <script>window.__HSOCIAL_SITE__=${safeJson};</script>
  <script src="app.js?v=072" defer></script>
</head>
<body>
  <!-- Optional Live Announcement Ribbon controlled from console.hsocial.app -->
  <div class="ann-bar" id="ann-bar" hidden role="status"></div>

  <!-- Sticky Frosted Navbar -->
  <header class="nav">
    <div class="wrap nav-in">
      <a class="brand" href="#top">
        <img src="media/logo.png" width="28" height="28" alt="hsocial logo" />
        <span>hsocial</span>
      </a>
      <nav class="nav-links" aria-label="Main navigation">
        <a href="#intro" data-i18n="nav.workflows">${esc(zh.nav.workflows)}</a>
        <a href="#features" data-i18n="nav.features">${esc(zh.nav.features)}</a>
        <a href="#marketplace" data-i18n="nav.marketplace">${esc(zh.nav.marketplace)}</a>
        <a href="#download" data-i18n="nav.download">${esc(zh.nav.download)}</a>
        <button type="button" data-open-changelog data-i18n="nav.changelog">${esc(zh.nav.changelog)}</button>
        <a href="#sponsor" data-i18n="nav.sponsor">${esc(zh.nav.sponsor)}</a>
      </nav>
      <div class="nav-right">
        <button type="button" class="icon-pill" data-lang-toggle data-i18n="nav.lang" aria-label="Switch language">EN</button>
        <div class="theme-seg" role="group" aria-label="Theme">
          <button type="button" data-theme-btn="light" aria-pressed="true" title="Light">☀</button>
          <button type="button" data-theme-btn="dark" aria-pressed="false" title="Dark">☾</button>
        </div>
        <a class="icon-pill hide-sm" href="${GH}" target="_blank" rel="noopener noreferrer">
          <span>★</span>
          <span id="nav-star-val">GitHub</span>
        </a>
        <a class="btn btn-dark btn-sm hide-sm" href="#download" data-i18n="nav.downloadCta">${esc(zh.nav.downloadCta)}</a>
        <button type="button" class="menu-btn" id="menu-btn" aria-expanded="false" aria-label="Menu">☰</button>
      </div>
    </div>
  </header>

  <nav class="mob-drawer" id="mob-drawer" aria-label="Mobile navigation">
    <a href="#intro" data-i18n="nav.workflows">${esc(zh.nav.workflows)}</a>
    <a href="#features" data-i18n="nav.features">${esc(zh.nav.features)}</a>
    <a href="#marketplace" data-i18n="nav.marketplace">${esc(zh.nav.marketplace)}</a>
    <a href="#download" data-i18n="nav.download">${esc(zh.nav.download)}</a>
    <button type="button" data-open-changelog style="text-align:left;font-size:15px;font-weight:600;padding:6px 0;color:var(--ink)" data-i18n="nav.changelog">${esc(zh.nav.changelog)}</button>
    <a href="#sponsor" data-i18n="nav.sponsor">${esc(zh.nav.sponsor)}</a>
    <a href="${GH}#readme" target="_blank" rel="noopener noreferrer" data-i18n="nav.docs">${esc(zh.nav.docs)}</a>
  </nav>

  <main id="top">
    <!-- 0. Pure Full-Screen 100vw x 100svh Autoplay 4K 60fps Opening Cinema Hero -->
    <section class="cinema-hero" aria-label="hsocial Launch Film">
      <div class="cinema-stage">
        <video id="hero-film-video" class="cinema-video" autoplay muted loop playsinline preload="auto" poster="media/hero-film-poster.jpg?v=4k60v2">
          <source src="media/hero-launch.mp4?v=4k60v2" type="video/mp4" />
        </video>
      </div>

      <a class="cinema-scroll-hint" href="#intro">
        <span data-i18n="stage.exploreDown">${esc(zh.stage.exploreDown)}</span>
        <span aria-hidden="true">↓</span>
      </a>

      <div class="cinema-float-controls">
        <button type="button" class="cinema-pill-btn sound-cta" id="film-mute" aria-pressed="false">🔊 ${esc(zh.stage.filmSoundOn)}</button>
        <button type="button" class="cinema-pill-btn" id="film-pp" aria-pressed="false">❚❚ ${esc(zh.stage.pause)}</button>
      </div>

      <div class="cinema-progress-bar" aria-hidden="true"><i id="cinema-prog-fill"></i></div>
    </section>

    <!-- 1. Editorial Product Manifesto + Real Desktop & iPhone + Live CSS 3D Interactive Deck -->
    <section class="hero" id="intro">
      <div class="wrap">
        <button type="button" class="rel-pill" data-open-changelog>
          <span class="ver-tag" data-ver-text>v${esc(copy.version)}</span>
          <span data-i18n="hero.pillText">${esc(zh.hero.pillText)}</span>
          <span aria-hidden="true">›</span>
        </button>

        <h1>
          <span data-i18n="hero.h1a">${esc(zh.hero.h1a)}</span>
          <span data-i18n="hero.h1b">${esc(zh.hero.h1b)}</span>
        </h1>
        <p class="hero-sub" data-i18n="hero.sub">${esc(zh.hero.sub)}</p>

        <div class="hero-cta">
          <a class="btn btn-dark" id="hero-cta-btn" href="#download">
            <span>↓</span>
            <span id="hero-cta-label">${esc(zh.hero.ctaPrimary)}</span>
            <span class="sub-chip">· <span id="hero-cta-sub">${esc(zh.hero.ctaSubMacArm)}</span></span>
          </a>
          <a class="btn btn-light" href="#download">
            <span data-i18n="hero.ctaSecondary">${esc(zh.hero.ctaSecondary)}</span>
            <span aria-hidden="true">›</span>
          </a>
        </div>

        <div>
          <button type="button" class="cmd-pill" data-copy-text="${esc(zh.hero.copyCmd)}" title="Copy command">
            <code>$ ${esc(zh.hero.copyCmd)}</code>
            <span>⧉</span>
          </button>
        </div>

        <div class="plat-strip" id="plat-strip">${ssrPlatStrip}</div>

        <!-- Interactive 3-Mode Product Showcase Deck -->
        <div class="stage-shell">
          <div class="stage-bar">
            <div class="traffic" aria-hidden="true"><i></i><i></i><i></i></div>
            <div class="stage-tabs" role="tablist">
              <button type="button" role="tab" data-stage-tab="real" aria-selected="true">${esc(zh.stage.tabs[0].label)}</button>
              <button type="button" role="tab" data-stage-tab="reel" aria-selected="false">${esc(zh.stage.tabs[1].label)}</button>
              <button type="button" role="tab" data-stage-tab="remote" aria-selected="false">${esc(zh.stage.tabs[2].label)}</button>
            </div>
            <div class="stage-status"><i class="live"></i><span class="mono">Noise IK · LAN 4ms</span></div>
          </div>

          <div class="stage-body">
            <div class="stage-main">
              <!-- Tab 1: Real Desktop Workbench + Floating Titanium iPhone Companion -->
              <div class="stage-panel" data-stage-panel="real">
                <div class="device-hero">
                  <img class="desktop-shot" src="media/desktop-session.webp" width="1600" height="973" loading="lazy" alt="hsocial macOS 桌面端实时多 Agent 工作台截图" />
                  <div class="iphone-float">
                    <div class="iphone-notch" aria-hidden="true"></div>
                    <img src="media/ios-home.webp" width="720" height="1565" loading="lazy" alt="hsocial iPhone Liquid Glass 伴侣端截图" />
                  </div>
                  <div class="tether-pill">
                    <span class="orb-xs" aria-hidden="true"></span>
                    <span class="mono">Noise IK E2EE · Mac ↔ iPhone</span>
                  </div>
                </div>
              </div>

              <!-- Tab 3: Pure Live Interactive CSS 3D Isometric Pipeline (ZERO MP4!) -->
              <div class="stage-panel" data-stage-panel="reel" hidden>
                <div class="reel-stage">
                  <div class="iso-stage" id="iso-stage">
                    <div class="iso-world" id="iso-world">
                      <svg class="iso-track-svg" viewBox="0 0 880 220" preserveAspectRatio="none" aria-hidden="true">
                        <path class="iso-rail-bg" d="M 110 92 C 210 92, 240 92, 330 92 C 420 92, 460 92, 550 92 C 640 92, 680 92, 770 92" />
                        <path class="iso-rail-glow" id="iso-rail-glow" d="M 110 92 C 210 92, 240 92, 330 92 C 420 92, 460 92, 550 92 C 640 92, 680 92, 770 92" />
                      </svg>
                      <div class="iso-orb" id="iso-orb" aria-hidden="true"></div>

                      <div class="iso-nodes">
                        <button type="button" class="iso-node" data-iso-node="0" data-active="true">
                          <span class="iso-step-num">01</span>
                          <div class="iso-prop" aria-hidden="true">
                            <div class="prop-phone"><div class="prop-phone-scr"><i></i><i></i><i></i></div></div>
                          </div>
                          <h4>${esc(zh.stage.isoNodes[0].title)}</h4>
                          <span class="iso-sub">${esc(zh.stage.isoNodes[0].sub)}</span>
                        </button>

                        <button type="button" class="iso-node" data-iso-node="1" data-active="false">
                          <span class="iso-step-num">02</span>
                          <div class="iso-prop" aria-hidden="true">
                            <div class="prop-mac"><i></i><i></i><i></i></div>
                          </div>
                          <h4>${esc(zh.stage.isoNodes[1].title)}</h4>
                          <span class="iso-sub">${esc(zh.stage.isoNodes[1].sub)}</span>
                        </button>

                        <button type="button" class="iso-node" data-iso-node="2" data-active="false">
                          <span class="iso-step-num">03</span>
                          <div class="iso-prop" aria-hidden="true">
                            <div class="prop-gate">✓</div>
                          </div>
                          <h4>${esc(zh.stage.isoNodes[2].title)}</h4>
                          <span class="iso-sub">${esc(zh.stage.isoNodes[2].sub)}</span>
                        </button>

                        <button type="button" class="iso-node" data-iso-node="3" data-active="false">
                          <span class="iso-step-num">04</span>
                          <div class="iso-prop" aria-hidden="true">
                            <div class="prop-deck">
                              <div class="prop-card"><i></i><i></i></div>
                              <div class="prop-card"><i></i><i></i></div>
                              <div class="prop-card"><i></i><i></i></div>
                            </div>
                          </div>
                          <h4>${esc(zh.stage.isoNodes[3].title)}</h4>
                          <span class="iso-sub">${esc(zh.stage.isoNodes[3].sub)}</span>
                        </button>
                      </div>
                    </div>
                    <span class="iso-caption" data-i18n="stage.isoHint">${esc(zh.stage.isoHint)}</span>
                  </div>

                  <div class="reel-steps">
                    ${zh.stage.steps
                      .map(
                        (s, i) => `<button type="button" class="reel-step-btn" data-reel-step aria-pressed="${i === 0 ? 'true' : 'false'}">
                          <b>${esc(s.name)}</b>
                          <small>${esc(s.text)}</small>
                        </button>`
                      )
                      .join('')}
                    <button type="button" class="reel-pp" id="reel-pp" aria-pressed="false">${esc(zh.stage.pause)}</button>
                  </div>
                </div>
              </div>

              <!-- Tab 4: 4K Hardware Remote Desktop + Local Voice Input -->
              <div class="stage-panel" data-stage-panel="remote" hidden>
                <div class="remote-voice-stage">
                  <div class="rd-frame">
                    <div class="rd-hud">
                      <span><strong>Mac Studio · Display 1 (4K)</strong></span>
                      <div class="rd-metrics">
                        <span>VideoToolbox H.264</span>
                        <span>60 fps</span>
                        <span>RTT 4ms</span>
                      </div>
                      <span class="rd-stop" data-i18n="stage.rdStop">${esc(zh.stage.rdStop)}</span>
                    </div>
                    <div class="rd-canvas">
                      <div class="rd-win">
                        <div style="color:#93c5fd;font-weight:700;margin-bottom:6px">ScreenCaptureKit Adaptive</div>
                        <div style="color:#cbd5e1;line-height:1.6">LAN: 12–60 Mbps · Sharp 4K<br />4G/5G: Auto RTT Bitrate<br />Multi-display · iPhone Gestures</div>
                      </div>
                      <div class="rd-win">
                        <div style="color:#86efac;font-weight:700;margin-bottom:6px">Zero-Trust Per-Device</div>
                        <div style="color:#cbd5e1;line-height:1.6">Default: OFF<br />Noise IK / IKpsk1<br />Always-visible host banner</div>
                      </div>
                    </div>
                  </div>

                  <div class="voice-stage">
                    <span class="pill-mini">AVAudioEngine + SFSpeechRecognizer · Local</span>
                    <div class="wave" aria-hidden="true">
                      <i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i>
                    </div>
                    <div class="voice-quote" data-i18n="stage.voiceQuote">${esc(zh.stage.voiceQuote)}</div>
                    <div class="voice-meta">
                      <span data-i18n="stage.voiceM1">${esc(zh.stage.voiceM1)}</span>
                      <span>·</span>
                      <span data-i18n="stage.voiceM2">${esc(zh.stage.voiceM2)}</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 2. Ecosystem Partners & Sponsors Showcase (HRouter #1 Premier Partner + Co-Build Slot) -->
    <section class="sp-sec" id="sponsor">
      <div class="wrap" data-reveal>
        <div class="sec-head center">
          <div class="eyebrow" data-i18n="sponsors.eyebrow">${esc(zh.sponsors.eyebrow)}</div>
          <h2 data-i18n="sponsors.title">${esc(zh.sponsors.title)}</h2>
          <p class="sec-sub" data-i18n="sponsors.sub">${esc(zh.sponsors.sub)}</p>
        </div>
        <div class="sp-grid" id="sp-grid">${ssrSponsors}</div>
        <div class="sp-channels" id="sp-channels" hidden></div>
        <div class="sp-foot">
          <button type="button" data-open-sponsor data-i18n="sponsors.applyCta">${esc(zh.sponsors.applyCta)}</button>
          <span>·</span>
          <span><span data-i18n="sponsors.emailPrefix">${esc(zh.sponsors.emailPrefix)}</span> <a data-sponsor-email href="mailto:${esc(copy.sponsorEmail)}">${esc(copy.sponsorEmail)}</a></span>
          <span>·</span>
          <span data-i18n="sponsors.note">${esc(zh.sponsors.note)}</span>
        </div>
      </div>
    </section>

    <!-- 3. 3-Scene Pure Interactive CSS 3D Diorama Gallery (ZERO MP4!) -->
    <section class="sec sec-soft" id="workflows">
      <div class="wrap">
        <div class="sec-head" data-reveal>
          <div class="eyebrow" data-i18n="reels.eyebrow">${esc(zh.reels.eyebrow)}</div>
          <h2 data-i18n="reels.title">${esc(zh.reels.title)}</h2>
          <p class="sec-sub" data-i18n="reels.sub">${esc(zh.reels.sub)}</p>
        </div>

        <div class="scene-grid" data-reveal>
          <!-- Scene 1: Engineering 3D Diorama -->
          <article class="scene-card" data-scene="code">
            <div class="scene-media d-code">
              <div class="diorama" aria-hidden="true">
                <div class="d-slab">
                  <div class="d-code-dots"><i></i><i></i><i></i></div>
                  <div class="d-code-lines">
                    <div class="d-line"></div>
                    <div class="d-line del"></div>
                    <div class="d-line add"></div>
                    <div class="d-line add"></div>
                    <div class="d-line" style="width:66%"></div>
                  </div>
                </div>
                <span class="d-branch-pill">worktree · feat/auth</span>
                <span class="d-float-badge">✓ 224 tests pass</span>
              </div>
              <span class="scene-tag">${esc(sceneById.code.tag)}</span>
            </div>
            <div class="scene-body">
              <h3>${esc(sceneById.code.title)}</h3>
              <div class="scene-quote">${esc(sceneById.code.prompt)}</div>
              <p>${esc(sceneById.code.desc)}</p>
            </div>
          </article>

          <!-- Scene 2: Creator Ops 3D Diorama -->
          <article class="scene-card" data-scene="media">
            <div class="scene-media d-media">
              <div class="diorama" aria-hidden="true">
                <div class="d-slab">
                  <div class="d-cart-row">
                    <div class="d-cart">X</div>
                    <div class="d-cart">TikTok</div>
                    <div class="d-cart">YouTube</div>
                  </div>
                  <div class="d-bars"><i></i><i></i><i></i><i></i></div>
                </div>
                <span class="d-confirm-chip">publish · <b>confirm: true</b></span>
              </div>
              <span class="scene-tag">${esc(sceneById.media.tag)}</span>
            </div>
            <div class="scene-body">
              <h3>${esc(sceneById.media.title)}</h3>
              <div class="scene-quote">${esc(sceneById.media.prompt)}</div>
              <p>${esc(sceneById.media.desc)}</p>
            </div>
          </article>

          <!-- Scene 3: Office Deliverables 3D Diorama -->
          <article class="scene-card" data-scene="office">
            <div class="scene-media d-office">
              <div class="diorama" aria-hidden="true">
                <div class="d-sheet d-sheet-1"></div>
                <div class="d-sheet d-sheet-2"></div>
                <div class="d-sheet d-sheet-3">
                  <div class="d-sheet-top"><span>exports/q4.html</span><span>PPTX · PDF</span></div>
                  <div class="d-sheet-chart"><i></i><i></i><i></i><span class="pie"></span></div>
                </div>
                <div class="d-orb-deliver"></div>
              </div>
              <span class="scene-tag">${esc(sceneById.office.tag)}</span>
            </div>
            <div class="scene-body">
              <h3>${esc(sceneById.office.title)}</h3>
              <div class="scene-quote">${esc(sceneById.office.prompt)}</div>
              <p>${esc(sceneById.office.desc)}</p>
            </div>
          </article>
        </div>
      </div>
    </section>

    <!-- 4. Core Signature Capabilities Bento Grid -->
    <section class="sec" id="features">
      <div class="wrap">
        <div class="sec-head" data-reveal>
          <div class="eyebrow" data-i18n="features.eyebrow">${esc(zh.features.eyebrow)}</div>
          <h2 data-i18n="features.title">${esc(zh.features.title)}</h2>
          <p class="sec-sub" data-i18n="features.sub">${esc(zh.features.sub)}</p>
        </div>

        <div class="bento" data-reveal>
          <article class="b-card wide" data-feat="remote">
            <div class="b-vis">
              <div class="mini-chips">
                <span class="mini-chip hi">macOS VideoToolbox · Windows Rust H.264</span>
                <span class="mini-chip">4K · 60 fps</span>
                <span class="mini-chip">LAN 60 Mbps / 4G Auto RTT</span>
                <span class="mini-chip">Multi-Display</span>
                <span class="mini-chip">iPhone Control &amp; Mirroring</span>
                <span class="mini-chip">Noise E2EE</span>
              </div>
            </div>
            <div class="b-copy">
              <span class="b-badge">${esc(featById.remote.badge)}</span>
              <h3>${esc(featById.remote.title)}</h3>
              <p>${esc(featById.remote.desc)}</p>
            </div>
          </article>

          <article class="b-card" data-feat="voice">
            <div class="b-vis" style="align-items:center">
              <div class="wave" style="height:34px;margin:0" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>
              <div class="mono" style="font-size:11.5px;color:var(--ink-3);margin-top:8px">AVAudioEngine · SFSpeechRecognizer</div>
            </div>
            <div class="b-copy">
              <span class="b-badge">${esc(featById.voice.badge)}</span>
              <h3>${esc(featById.voice.title)}</h3>
              <p>${esc(featById.voice.desc)}</p>
            </div>
          </article>

          <article class="b-card" data-feat="control">
            <div class="b-vis">
              <div class="mini-chips">
                <span class="mini-chip hi">Background Window Target</span>
                <span class="mini-chip">Zero Focus Steal</span>
                <span class="mini-chip">1Password / Keychain Blocked</span>
              </div>
            </div>
            <div class="b-copy">
              <span class="b-badge">${esc(featById.control.badge)}</span>
              <h3>${esc(featById.control.title)}</h3>
              <p>${esc(featById.control.desc)}</p>
            </div>
          </article>

          <article class="b-card" data-feat="providers">
            <div class="b-vis">
              <div class="mini-chips">
                <span class="mini-chip hi">HRouter</span>
                <span class="mini-chip">Claude Code</span>
                <span class="mini-chip">Codex</span>
                <span class="mini-chip">Antigravity</span>
                <span class="mini-chip">Gemini</span>
                <span class="mini-chip">Kimi / Qwen / OpenCode</span>
                <span class="mini-chip">CC Switch Import</span>
              </div>
            </div>
            <div class="b-copy">
              <span class="b-badge">${esc(featById.providers.badge)}</span>
              <h3>${esc(featById.providers.title)}</h3>
              <p>${esc(featById.providers.desc)}</p>
            </div>
          </article>

          <article class="b-card" data-feat="artifacts">
            <div class="b-vis">
              <div class="mini-chips">
                <span class="mini-chip hi">exports/ Live Preview</span>
                <span class="mini-chip">HTML · PDF · DOCX</span>
                <span class="mini-chip">XLSX · PPTX · CSV</span>
                <span class="mini-chip">64 MiB Chunked SHA-256</span>
              </div>
            </div>
            <div class="b-copy">
              <span class="b-badge">${esc(featById.artifacts.badge)}</span>
              <h3>${esc(featById.artifacts.title)}</h3>
              <p>${esc(featById.artifacts.desc)}</p>
            </div>
          </article>

          <article class="b-card wide" data-feat="workspace">
            <div class="b-vis">
              <div class="diff-box">
                <span style="color:var(--ink-3)">$ Ctrl+&#96; · zsh (hsocial · branch: main)</span>
                <span class="diff-add">✓ 14 test files · 224 tests passed · Chrome CDP autoConnect ready</span>
              </div>
            </div>
            <div class="b-copy">
              <span class="b-badge">${esc(featById.workspace.badge)}</span>
              <h3>${esc(featById.workspace.title)}</h3>
              <p>${esc(featById.workspace.desc)}</p>
            </div>
          </article>

          <article class="b-card" data-feat="mesh">
            <div class="b-vis">
              <div class="mini-chips">
                <span class="mini-chip hi">Noise IK Mesh · Auto-Failover</span>
                <span class="mini-chip">24/7 Cloud Assistants</span>
                <span class="mini-chip">Live CPU / RAM / Disk</span>
                <span class="mini-chip">26-Tool stdio MCP</span>
              </div>
            </div>
            <div class="b-copy">
              <span class="b-badge">${esc(featById.mesh.badge)}</span>
              <h3>${esc(featById.mesh.title)}</h3>
              <p>${esc(featById.mesh.desc)}</p>
            </div>
          </article>
        </div>
      </div>
    </section>

    <!-- 5. Interactive Elastic 3D Orb Permissions & Zero-Cloud Security -->
    <section class="sec sec-soft" id="security">
      <div class="wrap">
        <div class="sec-head" data-reveal>
          <div class="eyebrow" data-i18n="security.eyebrow">${esc(zh.security.eyebrow)}</div>
          <h2 data-i18n="security.title">${esc(zh.security.title)}</h2>
          <p class="sec-sub" data-i18n="security.sub">${esc(zh.security.sub)}</p>
        </div>

        <div class="perm-box" data-reveal>
          <div style="font-size:13.5px;font-weight:600;color:var(--ink-2)" data-i18n="security.pickLabel">${esc(zh.security.pickLabel)}</div>
          <div class="orb-dial" id="orb-dial" style="--i:1" role="group" aria-label="Device permissions">
            <button type="button" data-perm-btn="0" aria-pressed="false">${esc(zh.security.levels[0].name)}</button>
            <button type="button" data-perm-btn="1" aria-pressed="true">${esc(zh.security.levels[1].name)}</button>
            <button type="button" data-perm-btn="2" aria-pressed="false">${esc(zh.security.levels[2].name)}</button>
          </div>
          <p class="perm-desc" id="perm-desc" aria-live="polite">${esc(zh.security.levels[1].desc)}</p>
          <div class="perm-grid" id="perm-grid">${ssrPermGrid}</div>
        </div>

        <div class="pillars" data-reveal>
          ${zh.security.pillars.map((pl, i) => `<div class="pillar" data-pillar="${i}"><h3>${esc(pl.title)}</h3><p>${esc(pl.desc)}</p></div>`).join('')}
        </div>
      </div>
    </section>

    <!-- 6. Official MCP & Hot-Loadable Plugin Marketplace -->
    <section class="sec" id="marketplace">
      <div class="wrap">
        <div class="sec-head" data-reveal>
          <div class="eyebrow" data-i18n="marketplace.eyebrow">${esc(zh.marketplace.eyebrow)}</div>
          <h2 data-i18n="marketplace.title">${esc(zh.marketplace.title)}</h2>
          <p class="sec-sub" data-i18n="marketplace.sub">${esc(zh.marketplace.sub)}</p>
        </div>

        <div class="mkt-bar" data-reveal>
          <div class="mkt-controls">
            <div class="mkt-tabs" role="group" aria-label="Marketplace filter">
              <button type="button" data-mkt-tab="all" aria-pressed="true">${esc(zh.marketplace.tabs[0].label)}</button>
              <button type="button" data-mkt-tab="plugin" aria-pressed="false">${esc(zh.marketplace.tabs[1].label)}</button>
              <button type="button" data-mkt-tab="mcp" aria-pressed="false">${esc(zh.marketplace.tabs[2].label)}</button>
            </div>
            <input type="search" class="mkt-search" id="mkt-search" data-i18n-ph="marketplace.searchPh" placeholder="${esc(zh.marketplace.searchPh)}" aria-label="Search marketplace" />
          </div>
          <a class="icon-pill" href="${GH}/blob/master/docs/en/plugins.md" target="_blank" rel="noopener noreferrer" data-i18n="marketplace.sdkLink">${esc(zh.marketplace.sdkLink)}</a>
        </div>

        <div class="mkt-grid" id="mkt-grid" data-reveal>${ssrMarketplace}</div>
      </div>
    </section>

    <!-- 7. Downloads, Headless Linux Node & iPhone Companion -->
    <section class="sec sec-soft" id="download">
      <div class="wrap">
        <div class="sec-head" data-reveal>
          <div class="eyebrow" data-i18n="download.eyebrow">${esc(zh.download.eyebrow)}</div>
          <h2 data-i18n="download.title">${esc(zh.download.title)}</h2>
          <p class="sec-sub" data-i18n="download.sub">${esc(zh.download.sub)}</p>
        </div>

        <div class="dl-grid" data-reveal>
          <article class="dl-card">
            <div class="mkt-top">
              <h3 data-i18n="download.macTitle">${esc(zh.download.macTitle)}</h3>
              <span class="pill-mini" data-ver-text>v${esc(copy.version)}</span>
            </div>
            <p data-i18n="download.macDesc">${esc(zh.download.macDesc)}</p>
            <div class="dl-acts">
              <a class="btn btn-dark btn-sm" id="dl-mac-arm" href="${GH}/releases/latest" data-i18n="download.macArm">${esc(zh.download.macArm)}</a>
              <a class="btn btn-light btn-sm" id="dl-mac-intel" href="${GH}#-quick-start" target="_blank" rel="noopener noreferrer" data-i18n="download.macIntel">${esc(zh.download.macIntel)}</a>
            </div>
          </article>

          <article class="dl-card">
            <div class="mkt-top">
              <h3 data-i18n="download.winTitle">${esc(zh.download.winTitle)}</h3>
              <span class="pill-mini" data-ver-text>v${esc(copy.version)}</span>
            </div>
            <p data-i18n="download.winDesc">${esc(zh.download.winDesc)}</p>
            <div class="dl-acts">
              <a class="btn btn-dark btn-sm" id="dl-win-exe" href="${GH}/releases/latest" data-i18n="download.winBtn">${esc(zh.download.winBtn)}</a>
            </div>
          </article>

          <article class="dl-card">
            <h3 data-i18n="download.linuxTitle">${esc(zh.download.linuxTitle)}</h3>
            <p data-i18n="download.linuxDesc">${esc(zh.download.linuxDesc)}</p>
            <div class="code-box">
              <button type="button" class="copy-mini" data-copy-text="cd deploy/linux-node && docker compose up -d --build && docker exec -it hsocial-node node /app/dist-linux/daemon.js pair">Copy</button>
              <pre>cd deploy/linux-node
docker compose up -d --build
docker exec -it hsocial-node node /app/dist-linux/daemon.js pair</pre>
            </div>
            <div><a href="${GH}/blob/master/deploy/linux-node/README.md" target="_blank" rel="noopener noreferrer" style="font-size:13.5px;font-weight:600;color:var(--accent)" data-i18n="download.linuxGuide">${esc(zh.download.linuxGuide)}</a></div>
          </article>

          <article class="dl-card">
            <h3 data-i18n="download.cliTitle">${esc(zh.download.cliTitle)}</h3>
            <p data-i18n="download.cliDesc">${esc(zh.download.cliDesc)}</p>
            <div class="code-box">
              <button type="button" class="copy-mini" data-copy-text="npm ci && npm run build && npm link && hsocial mcp install --agent claude">Copy</button>
              <pre>npm ci && npm run build && npm link
hsocial doctor
hsocial mcp install --agent claude</pre>
            </div>
          </article>
        </div>

        <div class="ios-banner" data-reveal>
          <div class="ios-thumb">
            <img src="media/ios-home.webp" width="720" height="1565" loading="lazy" alt="hsocial iPhone 伴侣端实拍" />
          </div>
          <div class="ios-body">
            <div class="ios-head">
              <div class="eyebrow" style="margin-bottom:0">iPhone Companion · iOS 26 Liquid Glass</div>
              <span class="pill-mini pill-green" data-i18n="download.iosBadge">${esc(zh.download.iosBadge)}</span>
            </div>
            <h3 style="font-size:18px;font-weight:750;margin:6px 0" data-i18n="download.iosTitle">${esc(zh.download.iosTitle)}</h3>
            <p style="font-size:14px;color:var(--ink-2)" data-i18n="download.iosNote">${esc(zh.download.iosNote)}</p>
          </div>
          <div class="ios-acts">
            <a class="btn btn-dark btn-sm" id="dl-ios-tf" href="${esc(TESTFLIGHT)}" target="_blank" rel="noopener noreferrer">
              <span aria-hidden="true">✈</span>
              <span data-i18n="download.iosCta">${esc(zh.download.iosCta)}</span>
              <span aria-hidden="true">↗</span>
            </a>
            <span class="ios-meta" data-i18n="download.iosMeta">${esc(zh.download.iosMeta)}</span>
          </div>
        </div>
      </div>
    </section>

    <!-- 8. Open-Source GitHub Activity (Gravity-Drop Falling Tangerine Orbs) & Changelog -->
    <section class="sec" id="changelog">
      <div class="wrap">
        <div class="gh-card" data-reveal>
          <div>
            <div class="eyebrow" data-i18n="github.eyebrow">${esc(zh.github.eyebrow)}</div>
            <h2 style="font-size:clamp(24px,2.8vw,34px)" data-i18n="github.title">${esc(zh.github.title)}</h2>
            <p class="sec-sub" style="font-size:14.5px" data-i18n="github.sub">${esc(zh.github.sub)}</p>
            <dl class="gh-stats">
              <div class="gh-stat"><dt data-i18n="github.starLabel">${esc(zh.github.starLabel)}</dt><dd id="gh-stars">—</dd></div>
              <div class="gh-stat"><dt data-i18n="github.forkLabel">${esc(zh.github.forkLabel)}</dt><dd id="gh-forks">—</dd></div>
              <div class="gh-stat"><dt data-i18n="github.releaseLabel">${esc(zh.github.releaseLabel)}</dt><dd id="gh-release">v${esc(copy.version)}</dd></div>
              <div class="gh-stat"><dt data-i18n="github.commitsLabel">${esc(zh.github.commitsLabel)}</dt><dd id="gh-commits">${esc(github.commits || '—')}</dd></div>
            </dl>
            <div style="display:flex;flex-wrap:wrap;gap:10px">
              <a class="btn btn-dark btn-sm" href="${GH}" target="_blank" rel="noopener noreferrer" data-i18n="github.starBtn">${esc(zh.github.starBtn)}</a>
              <button type="button" class="btn btn-light btn-sm" data-open-changelog data-i18n="changelog.openBtn">${esc(zh.changelog.openBtn)}</button>
              <a class="btn btn-light btn-sm" href="${GH}/blob/master/CONTRIBUTING.md" target="_blank" rel="noopener noreferrer" data-i18n="github.contribBtn">${esc(zh.github.contribBtn)}</a>
              <a class="btn btn-light btn-sm" href="${GH}/issues" target="_blank" rel="noopener noreferrer" data-i18n="github.issueBtn">${esc(zh.github.issueBtn)}</a>
            </div>
          </div>
          <div>
            <ol class="orb-pile" id="gh-orb-pile" aria-label="14-day commit activity">${ssrOrbPile}</ol>
            <div style="margin-top:8px;font-size:12px;color:var(--ink-3);text-align:right" class="mono">${esc(REPO)} · AGPL-3.0</div>
          </div>
        </div>
      </div>
    </section>

    <!-- 9. FAQ -->
    <section class="sec sec-soft" id="faq">
      <div class="wrap">
        <div class="sec-head" data-reveal>
          <div class="eyebrow" data-i18n="faq.eyebrow">${esc(zh.faq.eyebrow)}</div>
          <h2 data-i18n="faq.title">${esc(zh.faq.title)}</h2>
        </div>
        <div class="faq-list" id="faq-list" data-reveal>${ssrFaq}</div>
      </div>
    </section>
  </main>

  <!-- 10. Clean Structured Footer -->
  <footer class="footer">
    <div class="wrap">
      <div class="footer-grid">
        <div>
          <a class="brand" href="#top">
            <img src="media/logo.png" width="26" height="26" alt="hsocial logo" />
            <span>hsocial</span>
          </a>
          <p style="margin-top:12px;max-width:280px" data-i18n="footer.tagline">${esc(zh.footer.tagline)}</p>
          <p class="mono footer-meta">
            AGPL-3.0 · <span data-ver-text>v${esc(copy.version)}</span> · <a data-sponsor-email href="mailto:${esc(copy.sponsorEmail)}">${esc(copy.sponsorEmail)}</a>
          </p>
        </div>
        <div>
          <h4 data-i18n="footer.colProduct">${esc(zh.footer.colProduct)}</h4>
          <ul>
            <li><a href="#workflows" data-i18n="nav.workflows">${esc(zh.nav.workflows)}</a></li>
            <li><a href="#features" data-i18n="footer.links.features">${esc(zh.footer.links.features)}</a></li>
            <li><a href="#marketplace" data-i18n="footer.links.marketplace">${esc(zh.footer.links.marketplace)}</a></li>
            <li><a href="#download" data-i18n="footer.links.download">${esc(zh.footer.links.download)}</a></li>
            <li><button type="button" data-open-changelog data-i18n="footer.links.changelog">${esc(zh.footer.links.changelog)}</button></li>
          </ul>
        </div>
        <div>
          <h4 data-i18n="footer.colDocs">${esc(zh.footer.colDocs)}</h4>
          <ul>
            <li><a href="${GH}/blob/master/docs/en/quick-start.md" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.quickstart">${esc(zh.footer.links.quickstart)}</a></li>
            <li><a href="${GH}/blob/master/docs/en/mcp.md" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.mcp">${esc(zh.footer.links.mcp)}</a></li>
            <li><a href="${GH}/blob/master/docs/en/plugins.md" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.plugins">${esc(zh.footer.links.plugins)}</a></li>
            <li><a href="${GH}/blob/master/deploy/linux-node/README.md" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.linux">${esc(zh.footer.links.linux)}</a></li>
            <li><a href="/llms.txt">llms.txt</a></li>
          </ul>
        </div>
        <div>
          <h4 data-i18n="footer.colCommunity">${esc(zh.footer.colCommunity)}</h4>
          <ul>
            <li><a href="${GH}" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.github">${esc(zh.footer.links.github)}</a></li>
            <li><a href="${GH}/blob/master/CONTRIBUTING.md" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.contributing">${esc(zh.footer.links.contributing)}</a></li>
            <li><a href="${GH}/blob/master/SECURITY.md" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.security">${esc(zh.footer.links.security)}</a></li>
            <li><button type="button" data-open-sponsor class="footer-sponsor-btn" data-i18n="footer.links.sponsor">${esc(zh.footer.links.sponsor)}</button></li>
          </ul>
        </div>
      </div>

      <div class="footer-btm">
        <span>© 2026 honestTai-studio · hsocial</span>
        <span>
          <a href="${GH}/blob/master/LICENSE" target="_blank" rel="noopener noreferrer">GNU AGPL-3.0</a>
          ·
          <a href="/sitemap.xml">Sitemap</a>
          ·
          <button type="button" data-lang-toggle style="font-weight:600;color:var(--ink-2)" data-i18n="nav.lang">EN</button>
        </span>
      </div>
    </div>
  </footer>

  <!-- 11. Dedicated Release Timeline Modal -->
  <div class="modal-bg" id="changelog-modal" hidden role="dialog" aria-modal="true" aria-labelledby="cl-modal-title">
    <div class="modal modal-wide">
      <div class="tl-head">
        <div class="modal-top">
          <div>
            <div style="display:flex;align-items:center;gap:8px">
              <h3 id="cl-modal-title" data-i18n="changelog.title">${esc(zh.changelog.title)}</h3>
              <span class="pill-mini pill-green" data-i18n="changelog.signedBadge">${esc(zh.changelog.signedBadge)}</span>
            </div>
            <p class="modal-sub" style="margin-top:4px" data-i18n="changelog.sub">${esc(zh.changelog.sub)}</p>
          </div>
          <button type="button" class="modal-close" id="cl-modal-close" aria-label="Close">×</button>
        </div>
        <div class="tl-head-meta">
          <div class="tl-filters" id="tl-filters" role="group" aria-label="Filter release versions"></div>
          <a class="icon-pill" href="${GH}/releases" target="_blank" rel="noopener noreferrer" data-i18n="changelog.allLink">${esc(zh.changelog.allLink)}</a>
        </div>
      </div>
      <div class="tl-scroll">
        <div class="tl-track" id="cl-list">${ssrChangelog}</div>
      </div>
    </div>
  </div>

  <!-- 12. Self-Service Sponsor Application Modal (POST /api/public/sponsors/apply + Resend) -->
  <div class="modal-bg" id="sponsor-modal" hidden role="dialog" aria-modal="true" aria-labelledby="sp-modal-title">
    <div class="modal">
      <div class="modal-top">
        <h3 id="sp-modal-title" data-i18n="modal.title">${esc(zh.modal.title)}</h3>
        <button type="button" class="modal-close" id="sp-modal-close" aria-label="Close">×</button>
      </div>
      <p class="modal-sub" data-i18n="modal.sub">${esc(zh.modal.sub)}</p>

      <form class="form-grid" id="sponsor-form">
        <input class="hp-field" name="_hp" tabindex="-1" autocomplete="off" />
        <div class="form-row-2">
          <div class="field">
            <label for="sp-brand" data-i18n="modal.brand">${esc(zh.modal.brand)}</label>
            <input id="sp-brand" name="brandName" required maxlength="80" data-i18n-ph="modal.brandPh" placeholder="${esc(zh.modal.brandPh)}" />
          </div>
          <div class="field">
            <label for="sp-applicant" data-i18n="modal.applicant">${esc(zh.modal.applicant)}</label>
            <input id="sp-applicant" name="applicantName" maxlength="80" data-i18n-ph="modal.applicantPh" placeholder="${esc(zh.modal.applicantPh)}" />
          </div>
        </div>
        <div class="form-row-2">
          <div class="field">
            <label for="sp-email" data-i18n="modal.email">${esc(zh.modal.email)}</label>
            <input id="sp-email" name="email" type="email" required maxlength="160" data-i18n-ph="modal.emailPh" placeholder="${esc(zh.modal.emailPh)}" />
          </div>
          <div class="field">
            <label for="sp-tier" data-i18n="modal.tier">${esc(zh.modal.tier)}</label>
            <select id="sp-tier" name="tier">
              ${zh.modal.tiers.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="field">
          <label for="sp-tagline" data-i18n="modal.tagline">${esc(zh.modal.tagline)}</label>
          <input id="sp-tagline" name="tagline" maxlength="200" data-i18n-ph="modal.taglinePh" placeholder="${esc(zh.modal.taglinePh)}" />
        </div>
        <div class="form-row-2">
          <div class="field">
            <label for="sp-web" data-i18n="modal.website">${esc(zh.modal.website)}</label>
            <input id="sp-web" name="websiteUrl" type="url" placeholder="https://example.com" />
          </div>
          <div class="field">
            <label for="sp-logo" data-i18n="modal.logo">${esc(zh.modal.logo)}</label>
            <input id="sp-logo" name="logoUrl" type="url" placeholder="https://.../logo.png" />
          </div>
        </div>
        <div class="field">
          <label for="sp-msg" data-i18n="modal.message">${esc(zh.modal.message)}</label>
          <textarea id="sp-msg" name="message" maxlength="1000" data-i18n-ph="modal.messagePh" placeholder="${esc(zh.modal.messagePh)}"></textarea>
        </div>

        <div class="form-msg" id="sp-form-msg" role="status"></div>

        <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;margin-top:4px">
          <a class="icon-pill" data-sponsor-email href="mailto:${esc(copy.sponsorEmail)}?subject=hsocial%20Sponsorship" data-i18n="modal.mailtoBtn">${esc(zh.modal.mailtoBtn)}</a>
          <button type="submit" class="btn btn-dark" id="sp-submit-btn" data-i18n="modal.submit">${esc(zh.modal.submit)}</button>
        </div>
      </form>
    </div>
  </div>
</body>
</html>
`

// =========================================================================
// SEO & GEO Artifacts: robots.txt, sitemap.xml, llms.txt, llms-full.txt
// =========================================================================
const robotsTxt = `# hsocial official website robots.txt (SEO + GEO AI Search friendly)
User-agent: *
Allow: /
Disallow: /api/admin/
Disallow: /_adm/
Disallow: /_m
Disallow: /mcp

# Explicitly welcome AI search & citation bots (GEO)
User-agent: GPTBot
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: ChatGPT-User
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: anthropic-ai
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Google-Extended
Allow: /

User-agent: Applebot-Extended
Allow: /

Sitemap: ${SITE_URL}/sitemap.xml
# AI Index: ${SITE_URL}/llms.txt
# AI Full Context: ${SITE_URL}/llms-full.txt
`

const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
  <url>
    <loc>${SITE_URL}/</loc>
    <xhtml:link rel="alternate" hreflang="zh-CN" href="${SITE_URL}/" />
    <xhtml:link rel="alternate" hreflang="en" href="${SITE_URL}/?lang=en" />
    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}/" />
    <lastmod>${TODAY}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>${SITE_URL}/?lang=en</loc>
    <xhtml:link rel="alternate" hreflang="zh-CN" href="${SITE_URL}/" />
    <xhtml:link rel="alternate" hreflang="en" href="${SITE_URL}/?lang=en" />
    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}/" />
    <lastmod>${TODAY}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.9</priority>
  </url>
  <url>
    <loc>${SITE_URL}/llms.txt</loc>
    <lastmod>${TODAY}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
  <url>
    <loc>${SITE_URL}/llms-full.txt</loc>
    <lastmod>${TODAY}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>0.8</priority>
  </url>
</urlset>
`

const llmsTxt = `# hsocial

> Open-source (AGPL-3.0) private multi-device AI Agent workbench by honestTai-studio. Orchestrate Claude Code, Codex, Antigravity, Gemini, Kimi Code, Qwen Code, and OpenCode across macOS, Windows, headless Linux servers, and iPhone with 4K/60fps hardware Remote Desktop, local privacy-first Voice Input, silent background Computer Control, 26-tool stdio MCP, and zero cloud lock-in.

- Website: ${SITE_URL}/
- English Page: ${SITE_URL}/?lang=en
- GitHub Repository: ${GH}
- Latest Version: v${copy.version}
- License: GNU AGPL-3.0 (free, zero cloud accounts, zero license keys, zero hosted relays)
- Full Machine-Readable Guide: ${SITE_URL}/llms-full.txt

## Key Differentiators
- **7+ AI Engines, Official Sign-In & 30+ Model Providers**: Claude Code, Codex, Antigravity, Gemini, Kimi Code, Qwen Code, OpenCode; in-app official sign-in (local & remote), per-agent default models, Codex steering, cross-agent local memory, machine-wide shared MCP servers, and one-click presets including HRouter, DeepSeek, OpenRouter, Ollama, and CC Switch import with 0600 local key storage and encrypted remote host sync.
- **4K / 60fps Hardware Remote Desktop (macOS & Windows) & iPhone Mirroring**: Apple ScreenCaptureKit + VideoToolbox H.264 on macOS and a standalone native Rust host on Windows (DXGI + GPU NV12 + Media Foundation H.264 with software fallback), with adaptive RTT congestion control, multi-display switching, clipboard sync, iPhone gestures, and view-only iPhone-to-Desktop mirroring — off by default with an instant disconnect switch.
- **Privacy-First Local Voice Input**: Native macOS AVAudioEngine + SFSpeechRecognizer with live waveform and smart CJK + English punctuation; automatic Web Speech fallback on Windows and Linux.
- **Silent Background Computer Control (macOS)**: Accessibility + Vision targeting sends events directly to background windows without stealing cursor focus; hardcoded vault blocklist blocks 1Password, Bitwarden, KeePassXC, Keychain, SecurityAgent, and hsocial approval prompts.
- **Noise IK Multi-Device Mesh, 24/7 Cloud Assistants & Hardware Telemetry**: Pair once to interconnect desktops, 24/7 Linux nodes, and iPhone directly over LAN/Tailscale or up to 4 self-hosted zero-knowledge relays with auto-failover. Deploy a Linux VPS with HTTPS in one step, run cloud personal assistants with Google official Workspace MCP support (BYO OAuth client), and monitor live CPU/memory/disk stats in the sidebar.
- **Pure Open-Source Core + Hot-Loadable Plugin SDK**: Zero proprietary social platform code in core; install official MCP servers and platform adapters on demand into \`~/.hsocial/plugins/\`.

## Official Documentation & Links
- [Quick Start](${GH}/blob/master/docs/en/quick-start.md)
- [26-Tool stdio MCP & Chrome CDP](${GH}/blob/master/docs/en/mcp.md)
- [Plugin SDK & Official Marketplace](${GH}/blob/master/docs/en/plugins.md)
- [Headless Linux Node & Self-Hosted Relay](${GH}/blob/master/deploy/linux-node/README.md)
- [Security Architecture](${GH}/blob/master/SECURITY.md)
- [iPhone Companion (TestFlight Public Beta)](${TESTFLIGHT})
- [Changelog & Releases](${GH}/releases)

## Premier Sponsor & Sponsorship
- **HRouter** (${copy.defaultSponsors[0].websiteUrl}): ${copy.defaultSponsors[0].enTagline}
- Apply to sponsor hsocial: ${SITE_URL}/#sponsor or email ${copy.sponsorEmail}
`

const llmsFullTxt = `# hsocial — Full Product & Technical Reference (v${copy.version})

Canonical URL: ${SITE_URL}/
Repository: ${GH}
License: GNU AGPL-3.0
Contact & Sponsorship: ${copy.sponsorEmail}

## 1. Executive Summary
hsocial is an open-source, local-first, multi-device AI Agent workbench built by honestTai-studio. Unlike cloud-hosted AI wrappers, hsocial requires no cloud account, no subscription paywall, no license keys, and no hosted relay. It connects your personal Macs, Windows PCs, 24/7 headless Linux servers, and iPhone companion app using Noise IK / IKpsk1 end-to-end encryption (LAN and Tailscale first, with an optional self-hosted zero-knowledge WebSocket relay).

## 2. Core Capabilities
${en.features.cards.map((c) => `### ${c.title} (${c.badge})\n${c.desc}`).join('\n\n')}

## 3. Security & Permission Model
- **Three Device Grant Tiers**:
  - **Read-only**: ${en.security.levels[0].desc}
  - **Confirm writes**: ${en.security.levels[1].desc}
  - **Full access**: ${en.security.levels[2].desc}
- **Local Vault**: Credentials and API keys stay strictly in \`~/.hsocial/\` (\`0700\` dirs, \`0600\` files) with atomic \`O_NOFOLLOW\` file transactions and automatic log/MCP redaction.
- **26-Tool stdio MCP Read-Only Allowlist**: Read-only actions (\`get\`, \`list\`, \`search\`, \`related\`, \`media\`, \`items\`, \`replies\`, \`categories\`, \`suggest\`, \`hot\`, \`count\`, \`history\`, \`status\`, \`price\`, \`likes\`, \`collects\`, \`reposts\`, \`followers\`, \`following\`, \`rank\`, \`gifts\`, \`products\`, \`replays\`, \`subtitles\`, \`stats\`) run safely; all mutating or streaming actions require explicit \`confirm: true\`.

## 4. Official Marketplace Catalog (Default Seed)
${copy.defaultMarketplace.map((m) => `- **${m.enName}** (\`${m.id}\`, ${m.kind}, v${m.version} by ${m.enAuthor}): ${m.enDescription}`).join('\n')}

## 5. Quick Install Commands
- **Core CLI & 26-Tool stdio MCP**:
  \`\`\`bash
  git clone ${GH}.git && cd hsocial && npm ci && npm run build && npm link
  hsocial doctor
  hsocial mcp install --agent claude
  \`\`\`
- **Headless Linux Node & Optional Self-Hosted Relay**:
  \`\`\`bash
  cd deploy/linux-node && docker compose up -d --build
  docker exec -it hsocial-node node /app/dist-linux/daemon.js pair
  \`\`\`

## 6. Official Portal Public API Endpoints (${SITE_URL})
- \`GET /api/public/bootstrap\` — Aggregated site metadata, latest release, changelog, GitHub stats, sponsors, and marketplace summary.
- \`GET /api/public/sponsors\` — Active sponsors list, sponsorship channels, and contact email.
- \`POST /api/public/sponsors/apply\` — Self-service sponsor application with Resend email alert and admin approval queue.
- \`GET /api/public/github\` — Edge-cached GitHub repository metrics and 14-day commit activity.
- \`GET /api/updater/latest.json\` — Ed25519 (\`HSUPD1\`) signed desktop updater manifest.
- \`GET /api/releases/changelog\` — Release changelog feed.
- \`GET /api/marketplace/catalog\` — Official MCP servers and hot-loadable platform plugin catalog.

## 7. Release History
${copy.defaultChangelog.map((r) => `### v${r.version} (${r.date}) — ${r.enTitle}\n${r.enSummary}\n${r.enItems.map((i) => `- ${i}`).join('\n')}`).join('\n\n')}

## 8. Frequently Asked Questions
${en.faq.items.map((f) => `**Q: ${f.q}**\nA: ${f.a}`).join('\n\n')}

## 9. Sponsors
- **Premier Sponsor — HRouter** (${copy.defaultSponsors[0].websiteUrl}): ${copy.defaultSponsors[0].enTagline}
- Become a sponsor: ${SITE_URL}/#sponsor or ${copy.sponsorEmail}
`

// Clean visual assets + 1080p 60fps official launch film (R2-streamed in production)
const MEDIA_FILES = [
  'logo.png',
  'og-cover.jpg',
  'hero-launch.mp4',
  'hero-film-poster.jpg',
  'desktop-session.webp',
  'desktop-home.webp',
  'ios-home.webp',
]

rmSync(dist, { recursive: true, force: true })
mkdirSync(join(dist, 'media'), { recursive: true })
for (const file of MEDIA_FILES) {
  const srcPath = join(src, 'media', file)
  if (existsSync(srcPath)) cpSync(srcPath, join(dist, 'media', file))
}
const INDEXNOW_KEY = 'hsocial-indexnow-2026-8f4a2c9e1b7d3e6a'

writeFileSync(join(dist, 'style.css'), readFileSync(join(src, 'style.css'), 'utf8'))
writeFileSync(join(dist, 'app.js'), readFileSync(join(src, 'app.js'), 'utf8'))
writeFileSync(join(dist, 'index.html'), html)
writeFileSync(join(dist, 'robots.txt'), robotsTxt)
writeFileSync(join(dist, 'sitemap.xml'), sitemapXml)
writeFileSync(join(dist, 'llms.txt'), llmsTxt)
writeFileSync(join(dist, 'llms-full.txt'), llmsFullTxt)
writeFileSync(join(dist, `${INDEXNOW_KEY}.txt`), `${INDEXNOW_KEY}\n`)

console.log(
  `[website] Built ${dist} (index.html ${(html.length / 1024).toFixed(1)} KB, ${MEDIA_FILES.length} media assets, + robots.txt/sitemap.xml/llms.txt/llms-full.txt/${INDEXNOW_KEY}.txt)`
)
