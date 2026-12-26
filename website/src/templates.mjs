// Shared Zero-JS SSR HTML Templates & Per-Page SEO/GEO Schema.org Generators for hsocial.app

export const ASSET_VER = '0.7.4-3';

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export const ROUTES = [
  { id: 'home', path: '/', outFile: 'index.html', priority: '1.0', darkNav: false, darkFooter: true },
  { id: 'workbench', path: '/workbench', outFile: 'workbench/index.html', priority: '0.9', darkNav: false, darkFooter: false },
  { id: 'remote', path: '/remote', outFile: 'remote/index.html', priority: '0.9', darkNav: true, darkFooter: false },
  { id: 'marketplace', path: '/marketplace', outFile: 'marketplace/index.html', priority: '0.9', darkNav: false, darkFooter: false },
  { id: 'security', path: '/security', outFile: 'security/index.html', priority: '0.9', darkNav: true, darkFooter: false },
  { id: 'download', path: '/download', outFile: 'download/index.html', priority: '0.95', darkNav: false, darkFooter: false },
  { id: 'changelog', path: '/changelog', outFile: 'changelog/index.html', priority: '0.85', darkNav: false, darkFooter: false },
];

export const SVG = {
  dl: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.5v8m0 0l-3-3m3 3l3-3M3 13h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  arr: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8h9m0 0L8.5 4m4 4-4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  play: '<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4.5 3.2v9.6L12.8 8 4.5 3.2z"/></svg>',
  apple: '<svg width="26" height="26" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z"/></svg>',
  win: '<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2 3.8L10.8 2.5v8.6H2V3.8zm10 8.8H22V2l-10 1.5v9.1zM2 12.6h8.8v8.9L2 20.2v-7.6zm10 0H22V22l-10-1.4v-8z"/></svg>',
  x: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
  yt: '<svg width="22" height="22" viewBox="0 0 24 24" fill="#ef4444" aria-hidden="true"><path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31.4 31.4 0 0 0 0 12a31.4 31.4 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1c.5-1.9.5-5.8.5-5.8s0-3.9-.5-5.8zM9.6 15.6V8.4l6.3 3.6-6.3 3.6z"/></svg>',
  book: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H12v17H4.5A2.5 2.5 0 0 0 2 22.5V5.5zm20 0A2.5 2.5 0 0 0 19.5 3H12v17h7.5a2.5 2.5 0 0 1 2.5 2.5V5.5z" stroke-linejoin="round"/></svg>',
  chrome: '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5"/><path d="M12 8.5h8.2M8.9 13.7L4.8 6.6M15.1 13.7L11 20.8"/></svg>',
  masks: '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 5.5c0-.8.7-1.5 1.5-1.5h8c.8 0 1.5.7 1.5 1.5v5.2c0 3.2-2.5 5.8-5.5 5.8S3 13.9 3 10.7V5.5z"/><path d="M14 9h5.5c.8 0 1.5.7 1.5 1.5v4.2c0 2.9-2.2 5.3-5 5.3-1.4 0-2.6-.5-3.5-1.4"/></svg>',
  gh: '<svg width="21" height="21" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>',
  shield: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 2.5l7.5 3v6.2c0 4.6-3.2 8.7-7.5 9.8-4.3-1.1-7.5-5.2-7.5-9.8V5.5l7.5-3z"/><path d="M9 12l2 2 4-4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  link: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11.4 4.5M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 1 0 7.07 7.07l1.43-1.43" stroke-linecap="round"/></svg>',
  key: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9m-2 2l2 2m-4-1l2 2" stroke-linecap="round"/></svg>',
  ban: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/></svg>',
  pulse: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M2 12h4l2.5-6 4 12 3-7 2 1h4.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  vault: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="12" cy="12" r="3"/><path d="M12 9V7m0 10v-2m3-3h2M7 12h2"/></svg>',
  mic: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3m-3 0h6" stroke-linecap="round"/></svg>',
  screen: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2.5"/><path d="M8 20h8M12 17v3" stroke-linecap="round"/></svg>',
  layers: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M12 3l9 4.5-9 4.5-9-4.5L12 3zm0 9l9 4.5-9 4.5-9-4.5" stroke-linejoin="round"/></svg>',
};

function buildJsonLd(route, copy, siteUrl) {
  const gh = `https://github.com/${copy.repo}`;
  const pageUrl = `${siteUrl}${route.path}`;
  const pageMeta = copy.zh.pages[route.id] || copy.zh.pages.home;
  const pageName = route.id === 'home' ? '概览' : copy.zh.nav[route.id] || route.id;

  const graph = [
    {
      '@type': 'WebSite',
      '@id': `${siteUrl}/#website`,
      url: `${siteUrl}/`,
      name: 'hsocial',
      description: copy.zh.metaDesc,
      inLanguage: ['zh-CN', 'en'],
    },
    {
      '@type': 'Organization',
      '@id': `${siteUrl}/#organization`,
      name: 'honestTai-studio',
      url: `${siteUrl}/`,
      logo: `${siteUrl}/media/logo.png`,
      email: copy.sponsorEmail,
      sameAs: [gh],
    },
    {
      '@type': 'SoftwareApplication',
      '@id': `${siteUrl}/#software`,
      name: 'hsocial',
      alternateName: 'hsocial AI Agent Workbench',
      url: `${siteUrl}/`,
      downloadUrl: `${siteUrl}/download`,
      softwareVersion: copy.version,
      applicationCategory: 'DeveloperApplication',
      applicationSubCategory: 'AI Agent Workbench & Multi-Device Remote Workspace',
      operatingSystem: 'macOS 14+, Windows 10/11, Linux, iOS',
      license: 'https://www.gnu.org/licenses/agpl-3.0.html',
      isAccessibleForFree: true,
      image: `${siteUrl}/media/og-cover.jpg`,
      screenshot: `${siteUrl}/media/desktop-session.webp`,
      description: copy.en.metaDesc,
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      author: { '@id': `${siteUrl}/#organization` },
      sponsor: (copy.defaultSponsors || []).map((s) => ({
        '@type': 'Organization',
        name: s.name,
        url: String(s.websiteUrl || '').split('?')[0],
        description: s.enTagline || s.tagline,
      })),
      featureList: [
        'Orchestrate 7+ AI Agent engines (Claude Code, Codex, Antigravity, Gemini, Kimi Code, Qwen Code, OpenCode) with official sign-in, shared local memory, and machine-wide shared MCP servers',
        'macOS & Windows 4K/60fps hardware H.264 Remote Desktop (ScreenCaptureKit + VideoToolbox on macOS, standalone Rust DXGI + Media Foundation host on Windows) plus iPhone screen mirroring',
        'Privacy-first local Voice Input (macOS AVAudioEngine + SFSpeechRecognizer; Web Speech fallback)',
        'Silent macOS background Computer Control (Accessibility + Vision) with hardcoded vault blocklist',
        'Noise IK / IKpsk1 end-to-end encrypted multi-device mesh, 24/7 headless Linux nodes, and self-hosted zero-knowledge relays',
        'Pure open-source core + 26-tool stdio MCP + hot-loadable Marketplace plugins with background auto-updates and rollback',
      ],
    },
    {
      '@type': 'WebPage',
      '@id': `${pageUrl}#webpage`,
      url: pageUrl,
      name: pageMeta.title,
      description: pageMeta.desc,
      isPartOf: { '@id': `${siteUrl}/#website` },
      about: { '@id': `${siteUrl}/#software` },
      inLanguage: ['zh-CN', 'en'],
    },
    {
      '@type': 'BreadcrumbList',
      itemListElement:
        route.id === 'home'
          ? [{ '@type': 'ListItem', position: 1, name: 'hsocial', item: `${siteUrl}/` }]
          : [
              { '@type': 'ListItem', position: 1, name: 'hsocial', item: `${siteUrl}/` },
              { '@type': 'ListItem', position: 2, name: pageName, item: pageUrl },
            ],
    },
  ];

  if (route.id === 'home') {
    graph.push({
      '@type': 'VideoObject',
      '@id': `${siteUrl}/#launch-film`,
      name: 'hsocial — Open-Source Multi-Device AI Agent Workbench Launch Film',
      description: copy.en.metaDesc,
      thumbnailUrl: `${siteUrl}/media/hero-film-poster.jpg`,
      contentUrl: `${siteUrl}/media/hero-launch.mp4`,
      uploadDate: '2026-12-23',
      duration: 'PT16S',
    });
  }

  if (route.id === 'download') {
    graph.push({
      '@type': 'FAQPage',
      '@id': `${siteUrl}/download#faq`,
      mainEntity: copy.zh.download.faqs.map((item) => ({
        '@type': 'Question',
        name: item.q,
        acceptedAnswer: { '@type': 'Answer', text: item.a },
      })),
    });
  }

  if (route.id === 'marketplace') {
    graph.push({
      '@type': 'ItemList',
      name: 'hsocial Official Marketplace & MCP Catalog',
      itemListElement: (copy.defaultMarketplace || []).map((item, idx) => ({
        '@type': 'ListItem',
        position: idx + 1,
        name: item.enName || item.name,
        description: item.enDescription || item.description,
      })),
    });
  }

  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replace(/</g, '\\u003c');
}

function renderWave(heights) {
  return heights
    .map((h, i) => {
      const dur = (1.1 + ((i * 19) % 9) * 0.1).toFixed(2);
      const del = (-(i * 0.11)).toFixed(2);
      return `<span style="--h:${h}%;--wd:${dur}s;--wdel:${del}s"></span>`;
    })
    .join('');
}

function renderHomeMain(copy) {
  const zh = copy.zh;
  const engines = [
    { name: 'Claude Code', pct: 52, detail: '52% (26,000 / 50,000)', bg: '#fff1eb', fg: '#e55210', sym: '✳' },
    { name: 'Codex', pct: 68, detail: '68% (68,000 / 100,000)', bg: '#f2f1ed', fg: '#181715', sym: '◎' },
    { name: 'Antigravity', pct: 23, detail: '23% (11,500 / 50,000)', bg: '#f2f1ed', fg: '#181715', sym: '▲' },
    { name: 'Gemini', pct: 81, detail: '81% (81,000 / 100,000)', bg: '#eef4ff', fg: '#2563eb', sym: '✦' },
  ];
  const waveH = [14, 22, 18, 34, 26, 52, 38, 68, 46, 86, 62, 100, 74, 92, 54, 78, 44, 62, 32, 48, 26, 34, 18, 24, 14];

  return `
    <section class="sec sec-paper" style="padding-top:clamp(36px,5.5vw,66px);padding-bottom:clamp(42px,6vw,72px)">
      <div class="wrap">
        <div class="center">
          <div class="eyebrow" data-hero-stagger style="--d:0ms" data-i18n="home.eyebrow">${esc(zh.home.eyebrow)}</div>
          <h1 class="h-hero" data-hero-stagger style="--d:80ms">
            <span data-i18n="home.h1a">${esc(zh.home.h1a)}</span><br><span data-i18n="home.h1bNoDot">成为你的 AI 团队</span><span class="ember-period" data-i18n-period>。</span>
          </h1>
          <p class="subcopy" data-hero-stagger style="--d:160ms" data-i18n="home.sub">${esc(zh.home.sub)}</p>
          <div class="btn-row" data-hero-stagger style="--d:240ms">
            <a class="btn btn-ink" id="hero-cta-btn" href="/dl/mac-arm?src=hero">
              ${SVG.dl} <span id="hero-cta-label">${esc(zh.home.ctaPrimaryMac)}</span>
            </a>
            <a class="btn btn-white-out" href="/workbench">
              <span data-i18n="home.ctaSecondary">${esc(zh.home.ctaSecondary)}</span> ${SVG.arr}
            </a>
            <a class="btn btn-white-out" href="#launch-film">
              ${SVG.play} <span data-i18n="home.watchFilm">观看 16 秒短片</span>
            </a>
          </div>
        </div>

        <!-- SUNLIT DAWN PAINTING MAT + 3D TILT DESKTOP & PARALLAX IPHONE -->
        <div class="dawn-stage" id="home-dawn-stage" data-hero-stagger style="--d:320ms">
          <div class="home-composite">
            <div class="desk-win" id="hero-desk-tilt">
              <img src="/media/desktop-home.webp" alt="hsocial macOS 多引擎桌面工作台主界面" width="1600" height="1000" fetchpriority="high" />
            </div>
            <div class="iphone-float" id="hero-iphone-parallax">
              <div class="iphone-float-in">
                <img src="/media/ios-home.webp" alt="hsocial iPhone 伴侣端界面" width="750" height="1624" loading="eager" />
              </div>
            </div>
          </div>
        </div>

        <!-- ASYMMETRIC 3-CARD BENTO -->
        <div class="home-bento">
          <article class="wcard hover-lift" data-reveal style="--stagger:0ms;display:flex;flex-direction:column;justify-content:space-between">
            <div>
              <h2 style="margin:0 0 8px;font-size:22px;letter-spacing:-0.02em" data-i18n="home.bentoEnginesTitle">七款引擎，一处调度</h2>
              <p style="margin:0;font-size:14px;color:var(--ink-2)" data-i18n="home.bentoEnginesSub">统一编排多款顶尖模型与智能体，按需分配额度，把复杂任务交给最合适的引擎。</p>
              <div class="engine-list" id="home-engine-list">
                ${engines
                  .map(
                    (eg, i) => `
                  <div class="engine-row${i === 0 ? ' active' : ''}" data-eng-row="${i}" role="button" tabindex="0">
                    <span class="engine-badge-ic" style="background:${eg.bg};color:${eg.fg}">${eg.sym}</span>
                    <div>
                      <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px">
                        <strong style="font-size:14.5px">${esc(eg.name)}</strong>
                        <span class="mono" style="font-size:12px;color:var(--ink-3)">${esc(eg.detail)}</span>
                      </div>
                      <div class="quota-track"><div class="quota-bar-fill" style="--target-w:${eg.pct}%"></div></div>
                    </div>
                  </div>
                `
                  )
                  .join('')}
              </div>
            </div>
            <div style="margin-top:18px;font-size:13px">
              <a href="/workbench" style="color:var(--ember);font-weight:600;display:inline-flex;align-items:center;gap:4px">
                <span data-i18n="home.bentoEnginesMore">查看全部 7 款引擎与 30+ 供应商</span> ${SVG.arr}
              </a>
            </div>
          </article>

          <div class="home-bento-right">
            <article class="dcard" data-reveal style="--stagger:90ms">
              <div>
                <h2 style="margin:0 0 8px;font-size:22px;letter-spacing:-0.02em;color:#ffffff" data-i18n="home.bentoRdTitle">双端 4K / 60fps 硬件控屏</h2>
                <p style="margin:0;font-size:14px;color:var(--d-ink-2)" data-i18n="home.bentoRdSub">以超低延迟远程操控你的电脑，代码、设计、演示都如本地般顺滑。</p>
              </div>
              <div class="rd-hud">
                <div style="display:flex;align-items:center;gap:10px">
                  <span style="opacity:0.85">${SVG.screen}</span>
                  <div>
                    <div style="font-size:13px;font-weight:600;color:#ffffff">MacBook Pro</div>
                    <div class="mono" id="home-rd-status" style="font-size:11.5px;color:#4ade80">● 在线 · 4K / 60fps</div>
                  </div>
                </div>
                <button type="button" class="kill-btn" id="home-rd-toggle">
                  <span id="home-rd-dot" style="width:8px;height:8px;border-radius:2px;background:#ef4444"></span>
                  <span id="home-rd-btn-label" data-i18n="home.rdStop">一键急停</span>
                </button>
              </div>
            </article>

            <article class="wcard hover-lift" data-reveal style="--stagger:170ms;display:flex;flex-direction:column;justify-content:space-between">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px">
                <div>
                  <h2 style="margin:0 0 6px;font-size:21px;letter-spacing:-0.02em" data-i18n="home.bentoVoiceTitle">本地语音 · 零上传</h2>
                  <p style="margin:0;font-size:13.5px;color:var(--ink-2)" data-i18n="home.bentoVoiceSub">在你的设备上完成语音识别与指令理解，对话内容始终留在本地。</p>
                </div>
                <button type="button" class="plug-btn" id="home-voice-toggle" aria-pressed="true" data-i18n="home.voiceLive">聆听中</button>
              </div>
              <div class="sym-wave" id="home-voice-wave" aria-hidden="true">${renderWave(waveH)}</div>
            </article>
          </div>
        </div>
      </div>
    </section>

    <!-- OFFICIAL 1080P 60FPS LAUNCH FILM SHOWCASE -->
    <section class="film-section" id="launch-film" aria-label="hsocial 官方发布会短片">
      <div class="wrap">
        <div class="center" data-reveal>
          <div class="eyebrow" style="color:var(--ember)">LAUNCH FILM · 1080P 60FPS</div>
          <h2 class="h-sec" style="color:#ffffff">
            <span data-i18n="home.filmTitleNoDot">十六秒，看懂多设备如何并肩作战</span><span class="ember-period" data-i18n-period>。</span>
          </h2>
          <p class="subcopy" data-i18n="home.filmSub">${esc(zh.home.filmSub)}</p>
        </div>

        <div class="film-frame" data-reveal style="--stagger:110ms">
          <div class="film-screen">
            <video
              id="hero-film-video"
              src="/media/hero-launch.mp4"
              poster="/media/hero-film-poster.jpg"
              autoplay
              muted
              loop
              playsinline
              preload="metadata"
              aria-label="hsocial 16 秒官方宣传短片"
            ></video>
            <div class="film-controls-overlay">
              <button type="button" class="film-ctrl-btn" id="film-pp" aria-pressed="false">❚❚ 暂停</button>
              <button type="button" class="film-ctrl-btn sound-cta" id="film-mute" aria-pressed="false">开启声音</button>
              <button type="button" class="film-ctrl-btn" id="film-fs">全屏</button>
            </div>
          </div>
          <div class="film-beats-bar" role="group" aria-label="宣传片章节">
            ${zh.film.beats
              .map(
                (b, i) => `
              <button type="button" class="film-beat" data-film-beat="${i}" data-at="${b.at}" aria-pressed="${i === 0 ? 'true' : 'false'}">
                <div class="film-beat-track"><div class="film-beat-fill"></div></div>
                <span class="film-beat-name" data-beat-name>${esc(b.name)}</span>
              </button>
            `
              )
              .join('')}
          </div>
        </div>
      </div>
    </section>

    <!-- CLOSING SECURITY CTA & PREMIER PARTNER -->
    <section class="sec sec-dusk" style="padding:56px 0;border-top:1px solid var(--line-dark)">
      <div class="wrap">
        <div class="center" data-reveal>
          <h2 class="h-sec" style="color:#ffffff" data-i18n="home.closingTitle">你的设备与代码，始终只属于你。</h2>
          <div class="btn-row" style="margin-top:20px">
            <a class="btn btn-ghost-dark" href="/security"><span data-i18n="home.closingCta">探索安全架构</span> ${SVG.arr}</a>
            <a class="btn btn-ember" id="cinema-dl-btn" href="/dl/mac-arm?src=closing">${SVG.dl} <span data-i18n="home.ctaPrimaryMac">${esc(zh.home.ctaPrimaryMac)}</span></a>
          </div>
        </div>
        <div id="sponsors-mount" style="margin-top:42px" data-reveal style="--stagger:100ms">
          <div style="background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:18px;padding:20px 24px;display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
              <span style="width:36px;height:36px;border-radius:10px;background:rgba(255,90,0,0.18);color:#ff8547;font-weight:800;display:inline-flex;align-items:center;justify-content:center">H</span>
              <div>
                <strong style="font-size:14.5px;color:#ffffff" data-i18n="home.partnerLabel">首席生态伙伴 · HRouter</strong>
                <div style="font-size:13px;color:var(--d-ink-2);max-width:520px" data-i18n="home.partnerDesc">${esc(copy.defaultSponsors[0].tagline)}</div>
              </div>
            </div>
            <div style="display:flex;gap:14px;align-items:center">
              <a style="font-size:13px;font-weight:600;color:var(--d-ink-2)" href="${esc(copy.defaultSponsors[0].websiteUrl)}" target="_blank" rel="noopener noreferrer">hrouter.net ↗</a>
              <button type="button" style="font-size:13px;font-weight:600;color:#ff8547" data-open-sponsor data-i18n="sponsors.applyCta">申请赞助席位 →</button>
            </div>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderWorkbenchMain(copy) {
  const zh = copy.zh;
  const w = zh.workbench;
  const waveH = [12, 20, 16, 36, 28, 56, 42, 76, 52, 94, 68, 100, 74, 88, 50, 68, 38, 52, 26, 38, 18, 26, 14];

  return `
    <section class="sec sec-paper" style="padding-top:clamp(36px,5.5vw,66px)">
      <div class="wrap">
        <div class="center">
          <div class="eyebrow eyebrow-ember" data-hero-stagger style="--d:0ms">WORKBENCH · <span data-i18n="workbench.eyebrow">${esc(w.eyebrow)}</span></div>
          <h1 class="h-hero" data-hero-stagger style="--d:80ms">
            <span data-i18n="workbench.h1Short">七款引擎，一处从容</span><span class="ember-period" data-i18n-period>。</span>
          </h1>
          <p class="subcopy" data-hero-stagger style="--d:160ms" data-i18n="workbench.sub">${esc(w.sub)}</p>
        </div>

        <div class="dawn-stage" data-hero-stagger style="--d:240ms">
          <div class="desk-win" style="max-width:940px;margin:0 auto">
            <img id="wb-main-img" src="/media/desktop-session.webp" alt="hsocial 真实会话与右侧 Git 工作树及文件面板" width="1600" height="1000" fetchpriority="high" />
          </div>
          <div class="float-seg-wrap">
            <div class="float-seg" role="group" aria-label="工作台核心模块">
              ${w.inspectors
                .map((it, i) => `<button type="button" class="seg-pill" data-wb-tab="${i}" aria-pressed="${i === 0 ? 'true' : 'false'}">${esc(it.tab)}</button>`)
                .join('')}
            </div>
          </div>
        </div>

        <div class="center" style="margin-top:22px;max-width:680px;margin-left:auto;margin-right:auto" data-reveal>
          <strong style="font-size:16px" id="wb-insp-title">${esc(w.inspectors[0].title)}</strong>
          <p style="margin:6px 0 0;font-size:14px;color:var(--ink-2)" id="wb-insp-desc">${esc(w.inspectors[0].desc)}</p>
        </div>
      </div>
    </section>

    <section class="sec sec-white" id="workflows">
      <div class="wrap">
        <div class="wf-3col">
          <div class="wf-col" data-reveal style="--stagger:0ms">
            <div>
              <h2 style="margin:0 0 8px;font-size:20px" data-i18n="workbench.wf1Title">研发工程</h2>
              <p style="margin:0;font-size:14px;color:var(--ink-2)" data-i18n="workbench.wf1Desc">从需求到代码、生成、修改、评审一体化，高效推进工程迭代。</p>
            </div>
            <div class="micro-ui">
              <div style="display:flex;justify-content:space-between;padding-bottom:8px;margin-bottom:8px;border-bottom:1px solid var(--line)">
                <span class="mono" style="font-weight:600">src/agent/workbench.ts</span>
                <span class="mono"><span style="color:#16a34a">+14</span> <span style="color:#dc2626">-6</span></span>
              </div>
              <pre class="mono" style="margin:0;font-size:11.5px;line-height:1.65;overflow-x:auto">120  export async function run() {
<span style="background:#fee2e2;color:#991b1b;display:block;padding:0 4px">121 -  return startAgent();</span><span style="background:#dcfce7;color:#166534;display:block;padding:0 4px">122 +  return startAgent({
123 +    workbench: true,
124 +    engines: ['claude', 'codex'],
125 +  });</span>}</pre>
            </div>
          </div>

          <div class="wf-col" data-reveal style="--stagger:90ms">
            <div>
              <h2 style="margin:0 0 8px;font-size:20px" data-i18n="workbench.wf2Title">自媒体运营</h2>
              <p style="margin:0;font-size:14px;color:var(--ink-2)" data-i18n="workbench.wf2Desc">选题、生成、校对与发布流程自动化，发布前强制显式审批确认。</p>
            </div>
            <div class="micro-ui" style="background:#ffffff">
              <div style="font-weight:700;margin-bottom:4px;display:flex;align-items:center;gap:6px"><span class="ember-dot"></span><span data-i18n="workbench.approveTitle">内容发布审批</span></div>
              <div style="font-size:11.5px;color:var(--ink-3);margin-bottom:10px">hsocial <span data-ver-text>v${esc(copy.version)}</span> Release Thread</div>
              <div style="display:grid;gap:6px;margin-bottom:12px">
                <div style="display:flex;justify-content:space-between"><span data-i18n="workbench.ap1">✓ 内容生成</span><span style="color:var(--green-ink)" data-i18n="workbench.apDone">已完成</span></div>
                <div style="display:flex;justify-content:space-between"><span data-i18n="workbench.ap2">✓ 事实校对</span><span style="color:var(--green-ink)" data-i18n="workbench.apPass">通过</span></div>
                <div style="display:flex;justify-content:space-between"><span data-i18n="workbench.ap3">✓ 合规审查</span><span style="color:var(--green-ink)" data-i18n="workbench.apPass">通过</span></div>
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                <button type="button" class="btn-sm" style="border:1px solid var(--line-strong);border-radius:9px;font-weight:600;padding:6px" data-wb-approve="0" data-i18n="workbench.apReject">打回修改</button>
                <button type="button" class="btn-sm" id="wb-approve-btn" style="background:var(--ember);color:#fff;border-radius:9px;font-weight:600;padding:6px" data-wb-approve="1" data-i18n="workbench.apConfirm">确认发布</button>
              </div>
            </div>
          </div>

          <div class="wf-col" data-reveal style="--stagger:180ms">
            <div>
              <h2 style="margin:0 0 8px;font-size:20px" data-i18n="workbench.wf3Title">办公交付</h2>
              <p style="margin:0;font-size:14px;color:var(--ink-2)" data-i18n="workbench.wf3Desc">文档、报告、演示稿与导出产物一站式完成，手机随时直取原件。</p>
            </div>
            <div class="micro-ui" style="background:#ffffff">
              <div style="display:flex;justify-content:space-between;padding-bottom:8px;margin-bottom:8px;border-bottom:1px solid var(--line)">
                <strong class="mono">exports/</strong>
                <span style="color:var(--ink-3)" data-i18n="workbench.exportsCount">3 个产物</span>
              </div>
              <div style="display:grid;gap:8px">
                <div style="display:flex;justify-content:space-between"><span>q4-summary.md</span><span class="mono" style="color:var(--ink-3)">12.4 KB</span></div>
                <div style="display:flex;justify-content:space-between"><span>launch-deck.pptx</span><span class="mono" style="color:var(--ink-3)">5.8 MB</span></div>
                <div style="display:flex;justify-content:space-between"><span>report.pdf</span><span class="mono" style="color:var(--ink-3)">1.2 MB</span></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <section class="sec sec-dusk dusk-backdrop" id="native">
      <div class="wrap">
        <div class="hw-2col" style="margin-top:0">
          <div data-reveal>
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
              <span style="width:36px;height:36px;border-radius:10px;background:rgba(255,255,255,0.08);display:inline-flex;align-items:center;justify-content:center">${SVG.mic}</span>
              <h2 style="margin:0;font-size:20px;color:#ffffff" data-i18n="workbench.voiceTitle">${esc(w.voiceTitle)}</h2>
            </div>
            <p style="margin:0;font-size:14px;color:var(--d-ink-2)" data-i18n="workbench.voiceDesc">${esc(w.voiceDesc)}</p>
            <div style="display:flex;align-items:center;gap:14px;margin-top:18px;flex-wrap:wrap">
              <div class="sym-wave" style="margin-top:0;height:38px;flex:1;justify-content:flex-start">${renderWave(waveH)}</div>
              <span class="mono" style="font-size:12px;padding:6px 12px;border-radius:99px;border:1px solid rgba(255,255,255,0.18);color:var(--d-ink)" data-i18n="workbench.voiceBadge">${esc(w.voiceBadge)}</span>
            </div>
          </div>

          <div data-reveal style="--stagger:110ms">
            <div style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
              <span style="width:36px;height:36px;border-radius:10px;background:rgba(255,255,255,0.08);display:inline-flex;align-items:center;justify-content:center">${SVG.screen}</span>
              <h2 style="margin:0;font-size:20px;color:#ffffff" data-i18n="workbench.controlTitle">${esc(w.controlTitle)}</h2>
            </div>
            <p style="margin:0;font-size:14px;color:var(--d-ink-2)" data-i18n="workbench.controlDesc">${esc(w.controlDesc)}</p>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:14px;margin-top:18px;flex-wrap:wrap">
              <div style="flex:1;min-width:180px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.14);border-radius:12px;padding:12px 14px">
                <div class="mac-dots" style="margin-bottom:8px"><i style="background:#ef4444"></i><i style="background:#f59e0b"></i><i style="background:#22c55e"></i></div>
                <div class="mono" style="font-size:12px;color:#d6d3cd">&gt;_ Accessibility + Vision</div>
              </div>
              <span class="mono" style="font-size:12px;padding:6px 12px;border-radius:99px;border:1px solid rgba(255,255,255,0.18);color:var(--d-ink)" data-i18n="workbench.controlBadge">${esc(w.controlBadge)}</span>
            </div>
          </div>
        </div>

        <div class="dark-spec-4" data-reveal style="--stagger:180ms">
          ${w.specs
            .map(
              (sp, idx) => `
            <div data-wb-spec="${idx}">
              <div class="mono" style="font-size:15px;font-weight:700;color:#ffffff;margin-bottom:4px">${esc(sp.k)}</div>
              <div style="font-size:12.5px;color:var(--d-ink-3)" data-spec-t>${esc(sp.t)}</div>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    </section>
  `;
}

function renderRemoteMain(copy) {
  const zh = copy.zh;
  const r = zh.remote;
  const h = zh.home;
  const topo0 = r.topos[0];

  return `
    <section class="sec sec-dusk dusk-backdrop" style="padding-top:clamp(42px,6vw,74px)">
      <div class="wrap">
        <div class="center">
          <h1 class="h-hero" style="color:#ffffff" data-hero-stagger style="--d:0ms">
            <span data-i18n="remote.h1Short">所有设备，织成你的私有算力网</span><span class="ember-period" data-i18n-period>。</span>
          </h1>
          <p class="subcopy" data-hero-stagger style="--d:90ms" data-i18n="remote.sub">${esc(r.sub)}</p>
          <div style="margin-top:26px" data-hero-stagger style="--d:170ms">
            <div class="dark-seg" role="group" aria-label="网络路由模式">
              ${r.topos
                .map((tp, i) => `<button type="button" class="dark-seg-btn" data-remote-topo="${i}" aria-pressed="${i === 0 ? 'true' : 'false'}">${esc(tp.tab)}${i === 0 ? ' · 2ms' : ''}</button>`)
                .join('')}
            </div>
          </div>
        </div>

        <div class="hub-stage" data-hero-stagger style="--d:240ms">
          <svg viewBox="0 0 880 340" width="100%" aria-label="hsocial 全设备 Mesh 拓扑图">
            <defs>
              <radialGradient id="hubGlow" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stop-color="#ff5a00" stop-opacity="0.54"/>
                <stop offset="100%" stop-color="#ff5a00" stop-opacity="0"/>
              </radialGradient>
              <linearGradient id="fiber" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#ff853d" stop-opacity="0.92"/>
                <stop offset="100%" stop-color="#ff5a00" stop-opacity="0.45"/>
              </linearGradient>
            </defs>
            <ellipse cx="440" cy="170" rx="220" ry="110" fill="url(#hubGlow)"/>
            <ellipse cx="440" cy="170" rx="340" ry="125" fill="none" stroke="rgba(255,90,0,0.14)" stroke-width="1"/>
            <!-- Base optical conduits -->
            <path d="M440 170 C330 170, 290 88, 200 88" fill="none" stroke="rgba(255,90,0,0.28)" stroke-width="2"/>
            <path d="M440 170 C550 170, 590 88, 680 88" fill="none" stroke="rgba(255,90,0,0.28)" stroke-width="2"/>
            <path d="M440 170 C330 170, 290 256, 200 256" fill="none" stroke="rgba(255,90,0,0.28)" stroke-width="2"/>
            <path d="M440 170 C550 170, 590 256, 680 256" fill="none" stroke="rgba(255,90,0,0.28)" stroke-width="2"/>
            <!-- Animated light pulses along conduits -->
            <path class="fiber-pulse" d="M440 170 C330 170, 290 88, 200 88" fill="none" stroke="url(#fiber)" stroke-width="2.4"/>
            <path class="fiber-pulse" d="M440 170 C550 170, 590 88, 680 88" fill="none" stroke="url(#fiber)" stroke-width="2.4"/>
            <path class="fiber-pulse" d="M440 170 C330 170, 290 256, 200 256" fill="none" stroke="url(#fiber)" stroke-width="2.4"/>
            <path class="fiber-pulse" d="M440 170 C550 170, 590 256, 680 256" fill="none" stroke="url(#fiber)" stroke-width="2.4"/>

            <g class="hub-center-rect">
              <rect x="394" y="124" width="92" height="92" rx="22" fill="#181715" stroke="rgba(255,140,80,0.68)" stroke-width="1.5"/>
              <text x="434" y="186" text-anchor="middle" fill="#ffffff" font-size="46" font-weight="800" font-family="-apple-system,sans-serif">h</text>
              <circle cx="461" cy="148" r="7" fill="#ff5a00"/>
            </g>

            <rect x="34" y="42" width="196" height="90" rx="16" fill="#1d1b19" stroke="rgba(255,255,255,0.14)"/>
            <circle cx="206" cy="87" r="4.5" fill="#ff5a00"/>
            <text x="58" y="80" fill="#f6f4ef" font-size="16" font-weight="600">MacBook Pro</text>
            <text x="58" y="104" fill="#8c857b" font-size="12" font-family="ui-monospace,monospace">ScreenCaptureKit · 4K</text>

            <rect x="650" y="42" width="196" height="90" rx="16" fill="#1d1b19" stroke="rgba(255,255,255,0.14)"/>
            <circle cx="822" cy="87" r="4.5" fill="#ff5a00"/>
            <text x="674" y="80" fill="#f6f4ef" font-size="16" font-weight="600">Windows PC</text>
            <text x="674" y="104" fill="#8c857b" font-size="12" font-family="ui-monospace,monospace">Rust DXGI · H.264</text>

            <rect x="34" y="210" width="196" height="90" rx="16" fill="#1d1b19" stroke="rgba(255,255,255,0.14)"/>
            <circle cx="206" cy="255" r="4.5" fill="#ff5a00"/>
            <text x="58" y="248" fill="#f6f4ef" font-size="16" font-weight="600">Linux Node</text>
            <text x="58" y="272" fill="#8c857b" font-size="12" font-family="ui-monospace,monospace">7×24 Headless · Relay</text>

            <rect x="650" y="210" width="196" height="90" rx="16" fill="#1d1b19" stroke="rgba(255,255,255,0.14)"/>
            <circle cx="822" cy="255" r="4.5" fill="#ff5a00"/>
            <text x="674" y="248" fill="#f6f4ef" font-size="16" font-weight="600">iPhone</text>
            <text x="674" y="272" id="remote-topo-latency" fill="#ff8547" font-size="12" font-family="ui-monospace,monospace">Noise IK · ${esc(topo0.latency)}</text>
          </svg>
          <div class="center" style="margin-top:8px;font-size:14px;color:var(--d-ink-2)">
            <strong style="color:#ffffff" id="remote-topo-title">${esc(topo0.title)}</strong> — <span id="remote-topo-desc">${esc(topo0.desc)}</span>
          </div>
        </div>

        <div class="metric-4" data-reveal>
          ${r.metrics
            .map(
              (m, idx) => `
            <div class="metric-4-item" data-rm-metric="${idx}">
              <div class="metric-big mono">${esc(m.v)}<span style="font-size:0.55em;color:#ff853d;margin-left:3px">${esc(m.u)}</span></div>
              <div style="font-size:12.5px;color:var(--d-ink-3);margin-top:4px" data-metric-l>${esc(m.l)}</div>
            </div>
          `
            )
            .join('')}
        </div>

        <div class="hw-2col" data-reveal style="--stagger:90ms">
          ${r.rdCards
            .map(
              (c, i) => `
            <article class="hw-glass" data-rd-card="${i}">
              <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
                <span style="color:var(--ember)">${i === 0 ? SVG.apple : SVG.win}</span>
                <div>
                  <strong style="font-size:17px;color:#ffffff" data-rd-badge>${esc(c.badge)}</strong>
                  <div class="mono" style="font-size:12px;color:var(--d-ink-3)" data-rd-title>${esc(c.title)}</div>
                </div>
              </div>
              <p style="margin:0;font-size:13.5px;color:var(--d-ink-2)" data-rd-desc>${esc(c.desc)}</p>
            </article>
          `
            )
            .join('')}
        </div>
      </div>
    </section>

    <section class="sec sec-paper">
      <div class="wrap">
        <div class="ios-split">
          <div data-reveal>
            <div class="eyebrow" style="display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:99px;background:#ffffff;border:1px solid var(--line);color:var(--ink)" data-i18n="home.iosEyebrow">${esc(h.iosEyebrow)}</div>
            <h2 class="h-hero" style="font-size:clamp(2rem,4.4vw,3.3rem)">
              <span data-i18n="home.iosTitleNoDot">离开工位，掌控依然在手</span><span class="ember-period" data-i18n-period>。</span>
            </h2>
            <p class="subcopy" style="margin-left:0" data-i18n="home.iosSub">${esc(h.iosSub)}</p>
            <div class="btn-row btn-row-left">
              <a class="btn btn-ink" id="dl-ios-tf" href="/dl/ios?src=remote-ios" target="_blank" rel="noopener noreferrer"><span data-i18n="home.iosCta">${esc(h.iosCta)}</span> ${SVG.arr}</a>
              <a class="btn btn-white-out" href="/download#linux"><span data-i18n="remote.ctaSecondary">${esc(r.ctaSecondary)}</span></a>
            </div>
          </div>
          <div style="display:flex;justify-content:center" data-reveal style="--stagger:120ms">
            <div class="iphone-float" style="position:static;width:min(286px,78vw)">
              <div class="iphone-float-in"><img src="/media/ios-home.webp" alt="hsocial iPhone 伴侣端" width="750" height="1624" loading="lazy" /></div>
            </div>
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderMarketplaceMain(copy) {
  const zh = copy.zh;
  const m = zh.marketplace;
  const officialItems = (copy.defaultMarketplace || []).filter((it) => it.origin === 'hsocial' || /^hsocial/i.test(it.author || ''));
  const iconFor = (id) => ({ x: SVG.x, youtube: SVG.yt }[id] || SVG.layers);

  return `
    <section class="sec sec-paper mkt-hero-bg" style="padding-top:clamp(38px,5.5vw,68px)">
      <div class="wrap">
        <div class="center" style="margin-bottom:34px">
          <div class="eyebrow-pill" data-hero-stagger style="--d:0ms">OFFICIAL MARKETPLACE · <span data-i18n="marketplace.eyebrowShort">${esc(m.eyebrowShort)}</span></div>
          <h1 class="h-hero" data-hero-stagger style="--d:80ms">
            <span data-i18n="marketplace.h1NoDot">${esc(m.h1NoDot)}</span><span class="ember-period" data-i18n-period>。</span>
          </h1>
          <p class="subcopy" data-hero-stagger style="--d:160ms" data-i18n="marketplace.sub">${esc(m.sub)}</p>
          <div class="mono" id="mkt-live-badge" data-hero-stagger style="--d:200ms;margin-top:16px;display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--ink-3);padding:5px 12px;border-radius:99px;background:rgba(255,255,255,0.72);border:1px solid var(--line)">
            <span class="ember-dot" style="width:7px;height:7px"></span>
            <span>${esc(m.liveSynced.replace('{n}', String(officialItems.length)))}</span>
          </div>
        </div>

        <div class="mkt-toolbar" data-hero-stagger style="--d:220ms">
          <div class="mkt-tabs" id="mkt-tabs" role="group" aria-label="官方扩展筛选">
            <button type="button" class="mkt-tab" data-mkt-tab="all" aria-pressed="true">${esc(m.tabs[0].label)} (${officialItems.length})</button>
          </div>
          <input type="search" id="mkt-search" class="mkt-search" placeholder="${esc(m.searchPh)}" data-i18n-ph="marketplace.searchPh" aria-label="${esc(m.searchPh)}" />
        </div>

        <div class="mkt-grid" id="mkt-grid">
          ${officialItems
            .map((it, idx) => {
              const isPlugin = it.kind === 'plugin';
              return `
                <article class="mkt-card" data-reveal style="--stagger:${Math.min(idx * 55, 280)}ms">
                  <div>
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px">
                      <div style="display:flex;align-items:center;gap:12px">
                        <span class="mkt-ic">${iconFor(it.id)}</span>
                        <div>
                          <strong style="font-size:16px;display:block">${esc(it.name)}</strong>
                          <span class="mono" style="font-size:12px;color:var(--ink-3)">v${esc(it.version)} · ${esc(isPlugin ? m.pluginBadge : m.mcpBadge)}</span>
                        </div>
                      </div>
                      <span class="mono" style="font-size:11px;padding:3px 9px;border-radius:99px;background:var(--ember-soft);color:var(--ember);font-weight:600">${esc(m.officialBadge)}</span>
                    </div>
                    <p style="margin:0;font-size:13.5px;color:var(--ink-2)">${esc(it.description)}</p>
                  </div>
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
                    <span class="mono" style="font-size:11.5px;color:var(--ink-3)">${esc(it.id)} · SHA-256</span>
                    <button type="button" class="plug-btn" data-toggle-plug="${esc(it.id)}" aria-pressed="${isPlugin ? 'true' : 'false'}">${isPlugin ? '✓ 已热加载' : '安装预览'}</button>
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>
      </div>
    </section>

    <section class="sec sec-dusk" id="sdk">
      <div class="wrap">
        <div class="center" data-reveal>
          <h2 class="h-sec" style="color:#ffffff" data-i18n="marketplace.devTitle">${esc(m.devTitle)}</h2>
          <svg width="140" height="10" viewBox="0 0 140 10" style="margin:8px auto 0"><path d="M4 7 Q70 1 136 6" stroke="#ff5a00" stroke-width="2.5" stroke-linecap="round" fill="none"/></svg>
        </div>
        <div class="term-card" data-reveal style="--stagger:90ms">
          <div class="term-top">
            <div class="mac-dots"><i style="background:#ef4444"></i><i style="background:#f59e0b"></i><i style="background:#22c55e"></i></div>
            <button type="button" class="kill-btn" style="padding:4px 12px;font-size:12px" data-copy-text="hsocial mcp install --agent claude && hsocial doctor" data-i18n="download.copy">复制命令</button>
          </div>
          <pre id="mkt-term-pre"><span style="color:#ff7a33">$</span> hsocial mcp install --agent claude
<span style="color:#ff7a33">$</span> hsocial doctor
<span style="color:#8c857b"># ~/.hsocial/plugins/ — 支持后台 6h 自动更新与失败自动回滚</span></pre>
        </div>
        <div class="mkt-grid" style="margin-top:34px" data-reveal style="--stagger:150ms">
          ${m.sdkCards
            .map(
              (c, i) => `
            <div style="display:flex;gap:12px;align-items:flex-start" data-sdk-card="${i}">
              <span style="color:var(--ember);margin-top:3px">${[SVG.layers, SVG.screen, SVG.shield][i]}</span>
              <div>
                <strong style="display:block;font-size:15px;color:#ffffff;margin-bottom:4px" data-sdk-t>${esc(c.t)}</strong>
                <p style="margin:0;font-size:13px;color:var(--d-ink-3)" data-sdk-d>${esc(c.d)}</p>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    </section>
  `;
}

function renderSecurityMain(copy) {
  const zh = copy.zh;
  const s = zh.security;
  const rowsDefault = ['yes', 'yes', 'extra', 'extra', 'no'];
  const rowIcons = [SVG.dl, SVG.dl, SVG.link, SVG.screen, SVG.layers];
  const pillarIcons = [SVG.link, SVG.vault, SVG.key, SVG.ban, SVG.pulse, SVG.shield];

  return `
    <section class="sec sec-dusk dusk-backdrop" style="padding-top:clamp(42px,6vw,74px)">
      <div class="wrap">
        <div class="center">
          <div class="eyebrow" data-hero-stagger style="--d:0ms">ZERO-TRUST · NOISE IK</div>
          <h1 class="h-hero" style="color:#ffffff" data-hero-stagger style="--d:80ms">
            <span data-i18n="security.h1NoDot">你的设备与代码，始终只属于你</span><span class="ember-period" data-i18n-period>。</span>
          </h1>
          <p class="subcopy" data-hero-stagger style="--d:160ms" data-i18n="security.sub">${esc(s.sub)}</p>
        </div>

        <div class="pair-stage" data-hero-stagger style="--d:240ms">
          <div class="mini-dev">
            <img src="/media/logo.png" alt="" style="width:32px;height:32px;border-radius:8px" />
            <span class="mono" style="font-size:11.5px;color:var(--d-ink-3)">MacBook Pro</span>
          </div>
          <div class="pair-dots" aria-hidden="true"></div>
          <div class="pair-code-box">
            <div style="font-size:12.5px;color:var(--d-ink-2)" data-i18n="security.pairLabel">Noise IK · 6 位配对确认</div>
            <div class="pair-digits" id="sec-pair-digits">482 · 917</div>
            <div style="display:flex;align-items:center;justify-content:center;gap:12px;flex-wrap:wrap">
              <span style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;color:#ffb085">${SVG.shield} <span data-i18n="security.pairVerified">端到端已验证</span></span>
              <button type="button" class="kill-btn" style="padding:4px 10px;font-size:11.5px" id="sec-regen-pair" data-i18n="security.pairRefresh">刷新配对码</button>
            </div>
          </div>
          <div class="pair-dots" aria-hidden="true"></div>
          <div class="mini-dev">
            <img src="/media/logo.png" alt="" style="width:32px;height:32px;border-radius:8px" />
            <span class="mono" style="font-size:11.5px;color:var(--d-ink-3)">Linux / iPhone</span>
          </div>
        </div>
      </div>
    </section>

    <section class="sec sec-white" id="matrix">
      <div class="wrap">
        <div class="center" data-reveal>
          <h2 class="h-sec" data-i18n="security.matrixTitle">${esc(s.matrixTitle)}</h2>
          <div style="margin-top:24px">
            <div class="tier-seg" role="group" aria-label="设备权限档位">
              ${s.levels.map((lv, i) => `<button type="button" class="tier-btn" data-sec-tier="${i}" aria-pressed="${i === 1 ? 'true' : 'false'}">${esc(lv.name)}</button>`).join('')}
            </div>
          </div>
          <p style="margin:18px auto 0;max-width:560px;font-size:14.5px;color:var(--ink-2)" id="sec-tier-desc">${esc(s.levels[1].desc)}</p>
        </div>

        <div class="perm-list" id="sec-perm-list" data-reveal style="--stagger:90ms">
          ${s.rows
            .map((lbl, i) => {
              const st = rowsDefault[i];
              return `
                <div class="perm-row">
                  <span style="display:inline-flex;align-items:center;gap:12px;font-weight:500">
                    <span style="color:var(--ink-2)">${rowIcons[i]}</span>
                    <span data-perm-row-label="${i}">${esc(lbl)}</span>
                  </span>
                  <span class="perm-status" data-perm-row-st="${i}">
                    <span class="pdot pdot-${st}"></span>
                    <span>${esc(s[st])}</span>
                  </span>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    </section>

    <section class="sec sec-paper" id="pillars">
      <div class="wrap">
        <h2 class="h-sec" data-reveal data-i18n="security.pillarsTitle">${esc(s.pillarsTitle)}</h2>
        <div class="defense-grid">
          ${s.pillars
            .map(
              (p, i) => `
            <article class="defense-item" data-reveal style="--stagger:${i * 55}ms" data-sec-pillar="${i}">
              <div class="mono" style="font-size:12px;color:var(--ink-3);margin-bottom:10px">${esc(p.k)}</div>
              <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
                <span style="color:var(--ember)">${pillarIcons[i]}</span>
                <strong style="font-size:16px" data-p-t>${esc(p.t)}</strong>
              </div>
              <p style="margin:0;font-size:13.5px;color:var(--ink-2)" data-p-d>${esc(p.d)}</p>
            </article>
          `
            )
            .join('')}
        </div>
      </div>
    </section>
  `;
}

function renderDownloadMain(copy) {
  const zh = copy.zh;
  const d = zh.download;
  const cliCmd = `git clone https://github.com/${copy.repo}.git && cd hsocial\nnpm ci && npm run build && npm link\nhsocial doctor && hsocial mcp install --agent claude`;

  return `
    <section class="sec sec-paper" style="padding-top:clamp(38px,5.5vw,68px)">
      <div class="wrap">
        <div class="center">
          <img src="/media/logo.png" alt="hsocial 图标" width="68" height="68" data-hero-stagger style="--d:0ms;width:68px;height:68px;border-radius:18px;margin:0 auto 16px;box-shadow:0 16px 32px -10px rgba(0,0,0,0.28)" />
          <div class="eyebrow mono" data-hero-stagger style="--d:70ms;margin-bottom:10px"><span data-ver-text>v${esc(copy.version)}</span><span id="dl-release-date"></span> · <span data-i18n="download.signMeta">Ed25519 离线签名校验 · 内置独立 Node.js v24</span></div>
          <h1 class="h-hero" data-hero-stagger style="--d:140ms">
            <span data-i18n="download.h1Short">下载 hsocial，即刻开始</span><span class="ember-period" data-i18n-period>。</span>
          </h1>
        </div>

        <div class="dl-2col" data-hero-stagger style="--d:220ms">
          <article class="wcard hover-lift" style="display:flex;flex-direction:column;justify-content:space-between;gap:20px">
            <div>
              <div class="rec-badge" id="rec-mac"><span class="ember-dot"></span><span data-i18n="download.recommended">${esc(d.recommended)}</span></div>
              <div style="display:flex;align-items:center;gap:14px;margin-bottom:12px">
                <span>${SVG.apple}</span>
                <div>
                  <h2 style="margin:0;font-size:22px" data-i18n="download.macTitle">${esc(d.macTitle)}</h2>
                  <div style="font-size:13px;color:var(--ink-3)" data-i18n="download.macMeta">${esc(d.macMeta)}</div>
                </div>
              </div>
              <p style="margin:0;font-size:14px;color:var(--ink-2)" data-i18n="download.macDesc">${esc(d.macDesc)}</p>
            </div>
            <div>
              <a class="btn btn-ink" id="dl-mac-arm" style="width:100%" href="/dl/mac-arm?src=download">${SVG.dl} <span data-i18n="download.macArm">${esc(d.macArm)}</span></a>
              <div class="center mono" id="dl-mac-meta" style="margin-top:8px;font-size:11.5px;color:var(--ink-3)"></div>
              <div class="center" style="margin-top:8px">
                <a id="dl-mac-intel" style="font-size:13px;color:var(--ink-2)" href="/dl/mac-intel?src=download"><span data-i18n="download.macIntel">${esc(d.macIntel)}</span> →</a>
              </div>
            </div>
          </article>

          <article class="wcard hover-lift" style="display:flex;flex-direction:column;justify-content:space-between;gap:20px">
            <div>
              <div class="rec-badge" id="rec-win" hidden><span class="ember-dot"></span><span data-i18n="download.recommended">${esc(d.recommended)}</span></div>
              <div style="display:flex;align-items:center;gap:14px;margin-bottom:12px">
                <span>${SVG.win}</span>
                <div>
                  <h2 style="margin:0;font-size:22px" data-i18n="download.winTitle">${esc(d.winTitle)}</h2>
                  <div style="font-size:13px;color:var(--ink-3)" data-i18n="download.winMeta">${esc(d.winMeta)}</div>
                </div>
              </div>
              <p style="margin:0;font-size:14px;color:var(--ink-2)" data-i18n="download.winDesc">${esc(d.winDesc)}</p>
            </div>
            <div>
              <a class="btn btn-white-out" id="dl-win-exe" style="width:100%" href="/dl/win-x64?src=download">${SVG.dl} <span data-i18n="download.winBtn">${esc(d.winBtn)}</span></a>
              <div class="center mono" id="dl-win-meta" style="margin-top:8px;font-size:11.5px;color:var(--ink-3)"></div>
            </div>
          </article>
        </div>

        <div class="ios-banner" data-reveal>
          <div style="padding-bottom:28px">
            <h2 style="margin:0 0 10px;font-size:24px" data-i18n="download.iosBannerTitle">iPhone 伴侣端 · TestFlight 公测</h2>
            <p style="margin:0 0 20px;font-size:14.5px;color:var(--ink-2)" data-i18n="download.iosDesc">${esc(d.iosDesc)}</p>
            <a class="btn btn-ink" id="dl-ios-tf" href="/dl/ios?src=download" target="_blank" rel="noopener noreferrer"><span data-i18n="download.iosCta">${esc(d.iosCta)}</span> ↗</a>
          </div>
          <div style="display:flex;justify-content:center">
            <div class="iphone-float" style="position:static;width:240px;margin-bottom:-72px">
              <div class="iphone-float-in"><img src="/media/ios-home.webp" alt="hsocial iPhone TestFlight" width="750" height="1624" loading="lazy" /></div>
            </div>
          </div>
        </div>

        <div class="term-card" id="linux" style="max-width:none;margin-top:22px" data-reveal>
          <div class="term-top">
            <div class="dark-seg" style="padding:3px" role="group" aria-label="命令行与 Linux 节点切换">
              <button type="button" class="dark-seg-btn" style="padding:5px 14px;font-size:12.5px" data-dl-tab="cli" aria-pressed="true" data-i18n="download.tabCli">${esc(d.tabCli)}</button>
              <button type="button" class="dark-seg-btn" style="padding:5px 14px;font-size:12.5px" data-dl-tab="linux" aria-pressed="false" data-i18n="download.tabLinux">${esc(d.tabLinux)}</button>
            </div>
            <button type="button" class="kill-btn" id="dl-copy-btn" style="padding:5px 12px;font-size:12px" data-copy-text="${esc(cliCmd)}" data-i18n="download.copy">${esc(d.copy)}</button>
          </div>
          <pre id="dl-term-pre">${esc(cliCmd)}</pre>
        </div>

        <div style="margin-top:46px" id="faq" data-reveal>
          <h2 style="margin:0 0 16px;font-size:22px" data-i18n="download.faqTitle">${esc(d.faqTitle)}</h2>
          <div id="faq-list">
            ${d.faqs
              .map(
                (f, i) => `
              <details class="faq-row"${i === 0 ? ' open' : ''}>
                <summary><span>${esc(f.q)}</span><span class="mono faq-plus">+</span></summary>
                <div class="faq-ans">${esc(f.a)}</div>
              </details>
            `
              )
              .join('')}
          </div>
        </div>
      </div>
    </section>
  `;
}

function renderChangelogMain(copy) {
  const zh = copy.zh;
  const c = zh.changelog;
  const list = copy.defaultChangelog || [];

  return `
    <section class="sec sec-paper" style="padding-top:clamp(38px,5.5vw,68px)">
      <div class="wrap">
        <div class="eyebrow eyebrow-ember" data-hero-stagger style="--d:0ms">CHANGELOG · <span data-i18n="changelog.signedBadge">${esc(c.signedBadge)}</span></div>
        <h1 class="h-serif-hero" data-hero-stagger style="--d:80ms">
          <span data-i18n="changelog.h1Short">版本演进手记</span><span class="ember-period" data-i18n-period>。</span>
        </h1>

        <div class="cl-pills" id="cl-pills" data-hero-stagger style="--d:160ms">
          <button type="button" class="cl-pill" data-cl-filter="all" aria-pressed="true" data-i18n="changelog.allVersions">${esc(c.allVersions)}</button>
          ${list.map((e) => `<button type="button" class="cl-pill mono" data-cl-filter="${esc(e.version)}" aria-pressed="false">v${esc(e.version)}</button>`).join('')}
        </div>

        <div style="margin-top:34px" id="cl-timeline">
          ${list
            .map(
              (entry, idx) => `
            <article class="cl-row" data-reveal style="--stagger:${Math.min(idx * 50, 200)}ms">
              <div>
                <div class="mono" style="font-size:20px;font-weight:700;display:flex;align-items:center;gap:8px">${idx === 0 ? '<span class="ember-dot"></span>' : ''}v${esc(entry.version)}</div>
                <div class="mono" style="font-size:12.5px;color:var(--ink-3);margin-top:5px">${esc(entry.date)}</div>
              </div>
              <div class="cl-right">
                <h2 style="margin:0 0 8px;font-size:21px;letter-spacing:-0.02em">${esc(entry.title)}</h2>
                <p style="margin:0;font-size:14.5px;color:var(--ink-2)">${esc(entry.summary)}</p>
                <ul class="cl-bullets">${entry.items.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
              </div>
            </article>
          `
            )
            .join('')}
        </div>

        <div class="wcard" id="cl-sponsor-bar" style="margin-top:30px;display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap" data-reveal>
          <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
            <span style="width:36px;height:36px;border-radius:10px;background:var(--ember-soft);color:var(--ember);font-weight:800;display:inline-flex;align-items:center;justify-content:center">H</span>
            <div>
              <strong style="font-size:15px" data-i18n="home.partnerLabel">首席生态伙伴 · HRouter</strong>
              <div style="font-size:13px;color:var(--ink-2);max-width:480px" data-i18n="home.partnerDesc">${esc(copy.defaultSponsors[0].tagline)}</div>
            </div>
          </div>
          <div style="display:flex;gap:14px;align-items:center">
            <a style="font-size:13.5px;font-weight:600;color:var(--ink-2)" href="${esc(copy.defaultSponsors[0].websiteUrl)}" target="_blank" rel="noopener noreferrer">hrouter.net ↗</a>
            <button type="button" style="font-size:13.5px;font-weight:600;color:var(--ember)" data-open-sponsor data-i18n="sponsors.applyCta">申请赞助席位 →</button>
          </div>
        </div>
      </div>
    </section>
  `;
}

export function renderPageHtml(route, copy, github, safeSiteDataJson) {
  const siteUrl = (copy.siteUrl || 'https://hsocial.app').replace(/\/+$/, '');
  const gh = `https://github.com/${copy.repo}`;
  const zh = copy.zh;
  const pageMeta = zh.pages[route.id] || zh.pages.home;
  const canonical = `${siteUrl}${route.path}`;
  const navTone = route.darkNav ? 'tone-white' : route.id === 'home' ? 'tone-ink' : 'tone-ember';
  const navOrder = [
    ['home', '/', 'nav.overview', zh.nav.overview],
    ['workbench', '/workbench', 'nav.workbench', zh.nav.workbench],
    ['remote', '/remote', 'nav.remote', '远程互联'],
    ['marketplace', '/marketplace', 'nav.marketplace', zh.nav.marketplace],
    ['security', '/security', 'nav.security', zh.nav.security],
    ['changelog', '/changelog', 'nav.changelog', zh.nav.changelog],
  ];

  let mainBody = '';
  if (route.id === 'workbench') mainBody = renderWorkbenchMain(copy);
  else if (route.id === 'remote') mainBody = renderRemoteMain(copy);
  else if (route.id === 'marketplace') mainBody = renderMarketplaceMain(copy);
  else if (route.id === 'security') mainBody = renderSecurityMain(copy);
  else if (route.id === 'download') mainBody = renderDownloadMain(copy);
  else if (route.id === 'changelog') mainBody = renderChangelogMain(copy);
  else mainBody = renderHomeMain(copy);

  const jsonLd = buildJsonLd(route, copy, siteUrl);

  return `<!doctype html>
<html lang="zh-CN" data-page="${esc(route.id)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(pageMeta.title)}</title>
  <meta name="description" content="${esc(pageMeta.desc)}" />
  <meta name="keywords" content="${esc(zh.keywords)}" />
  <meta name="author" content="honestTai-studio" />
  <meta name="theme-color" content="${route.darkNav ? '#121110' : '#f7f6f2'}" />
  <link rel="canonical" href="${esc(canonical)}" />
  <link rel="alternate" hreflang="zh-CN" href="${esc(canonical)}" />
  <link rel="alternate" hreflang="en" href="${esc(canonical)}?lang=en" />
  <link rel="alternate" hreflang="x-default" href="${esc(canonical)}" />
  <link rel="icon" type="image/png" href="/media/logo.png" />
  <link rel="apple-touch-icon" href="/media/logo.png" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="hsocial" />
  <meta property="og:title" content="${esc(pageMeta.title)}" />
  <meta property="og:description" content="${esc(pageMeta.desc)}" />
  <meta property="og:url" content="${esc(canonical)}" />
  <meta property="og:image" content="${esc(siteUrl)}/media/og-cover.jpg" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="675" />
  <meta property="og:locale" content="zh_CN" />
  <meta property="og:locale:alternate" content="en_US" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(pageMeta.title)}" />
  <meta name="twitter:description" content="${esc(pageMeta.desc)}" />
  <meta name="twitter:image" content="${esc(siteUrl)}/media/og-cover.jpg" />
  <link rel="stylesheet" href="/style.css?v=${ASSET_VER}" />
  <script type="application/ld+json">${jsonLd}</script>
</head>
<body>
  <div class="ann-bar" id="ann-bar" hidden></div>

  <header class="gnav${route.darkNav ? ' nav-dark' : ''}">
    <div class="gnav-in">
      <a class="brand" href="/">
        <img src="/media/logo.png" alt="hsocial" width="26" height="26" />
        <span>hsocial</span>
      </a>
      <nav class="gnav-links" aria-label="主导航">
        ${navOrder
          .map(
            ([id, href, i18nKey, label]) =>
              `<a class="gnav-link" href="${href}" data-i18n="${i18nKey}"${id === route.id ? ' aria-current="page"' : ''}>${esc(label)}</a>`
          )
          .join('')}
      </nav>
      <div class="gnav-right">
        <button type="button" class="lang-btn" data-lang-toggle data-i18n="nav.lang">${esc(zh.nav.lang)}</button>
        <a class="nav-dl-btn ${navTone}" href="/download">${SVG.dl} <span data-i18n="nav.downloadCta">${esc(zh.nav.downloadCta)}</span></a>
      </div>
    </div>
    <div class="scroll-rail" aria-hidden="true"><div class="scroll-rail-fill" id="scroll-rail-fill"></div></div>
  </header>

  <main>${mainBody}</main>

  <footer class="${route.darkFooter ? 'gfooter-dark' : 'gfooter-light'}">
    <div class="wrap">
      <div class="foot-cols">
        <div>
          <a href="/" style="display:inline-flex;align-items:center;gap:8px;margin-bottom:8px;font-weight:700;color:${route.darkFooter ? '#ffffff' : 'var(--ink)'}">
            <img src="/media/logo.png" alt="" width="20" height="20" style="width:20px;height:20px;border-radius:5px" />
            <span>hsocial</span>
          </a>
          <p style="margin:0;max-width:230px;line-height:1.6" data-i18n="footer.tagline">${esc(zh.footer.tagline)}</p>
        </div>
        <div class="foot-col">
          <h4 data-i18n="footer.cols.explore">${esc(zh.footer.cols.explore)}</h4>
          <ul>
            <li><a href="/" data-i18n="footer.links.overview">${esc(zh.footer.links.overview)}</a></li>
            <li><a href="/workbench" data-i18n="footer.links.workbench">${esc(zh.footer.links.workbench)}</a></li>
            <li><a href="/remote" data-i18n="footer.links.remote">${esc(zh.footer.links.remote)}</a></li>
            <li><a href="/marketplace" data-i18n="footer.links.marketplace">${esc(zh.footer.links.marketplace)}</a></li>
          </ul>
        </div>
        <div class="foot-col">
          <h4 data-i18n="footer.cols.dev">${esc(zh.footer.cols.dev)}</h4>
          <ul>
            <li><a href="${esc(gh)}" data-github-link target="_blank" rel="noopener noreferrer">GitHub ↗ <span class="mono" data-gh-stars style="font-size:11px;opacity:0.75"></span></a></li>
            <li><a href="${esc(gh)}/blob/master/LICENSE" data-repo-path="/blob/master/LICENSE" target="_blank" rel="noopener noreferrer">GNU AGPL-3.0</a></li>
            <li><a href="${esc(gh)}/blob/master/docs/zh-CN/quick-start.md" data-repo-path="/blob/master/docs/zh-CN/quick-start.md" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.quickstart">${esc(zh.footer.links.quickstart)}</a></li>
            <li><a href="${esc(gh)}/blob/master/docs/zh-CN/mcp.md" data-repo-path="/blob/master/docs/zh-CN/mcp.md" target="_blank" rel="noopener noreferrer" data-i18n="footer.links.mcp">${esc(zh.footer.links.mcp)}</a></li>
          </ul>
        </div>
        <div class="foot-col">
          <h4 data-i18n="footer.cols.get">${esc(zh.footer.cols.get)}</h4>
          <ul>
            <li><a href="/download" data-i18n="footer.links.download">${esc(zh.footer.links.download)}</a></li>
            <li><a href="/dl/ios?src=footer" target="_blank" rel="noopener noreferrer">iPhone TestFlight ↗</a></li>
            <li><a href="/changelog" data-i18n="footer.links.changelog">${esc(zh.footer.links.changelog)}</a></li>
            <li><a href="/llms.txt">llms.txt</a></li>
          </ul>
        </div>
        <div class="foot-col">
          <h4 data-i18n="footer.cols.eco">${esc(zh.footer.cols.eco)}</h4>
          <ul>
            <li><a href="/security" data-i18n="footer.links.security">${esc(zh.footer.links.security)}</a></li>
            <li><a href="${esc(copy.defaultSponsors[0].websiteUrl)}" data-partner-footer-link target="_blank" rel="noopener noreferrer" data-i18n="footer.links.hrouter">${esc(zh.footer.links.hrouter)}</a></li>
            <li><button type="button" data-open-sponsor data-i18n="footer.links.sponsor">${esc(zh.footer.links.sponsor)}</button></li>
          </ul>
        </div>
      </div>
      <div class="foot-bottom">
        <span data-i18n="footer.legal">${esc(zh.footer.legal)}</span>
        <span class="mono"><span data-ver-text>v${esc(copy.version)}</span> · honestTai-studio</span>
      </div>
    </div>
  </footer>

  <!-- Sponsor Application Modal (Live POST /api/public/sponsors/apply) -->
  <div class="modal-bg" id="sponsor-modal" hidden>
    <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="sp-modal-title">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
        <h3 id="sp-modal-title" style="margin:0;font-size:19px" data-i18n="modal.title">${esc(zh.modal.title)}</h3>
        <button type="button" id="sp-modal-close" aria-label="Close" style="font-size:18px;opacity:0.65">✕</button>
      </div>
      <p style="margin:0 0 16px;font-size:13.5px;color:var(--ink-2)" data-i18n="modal.sub">${esc(zh.modal.sub)}</p>
      <form id="sponsor-form">
        <input type="text" name="_hp" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px;opacity:0" aria-hidden="true" />
        <div class="m-field"><label for="sp-brand" data-i18n="modal.brand">${esc(zh.modal.brand)}</label><input id="sp-brand" name="brandName" required placeholder="${esc(zh.modal.brandPh)}" data-i18n-ph="modal.brandPh" /></div>
        <div class="m-field"><label for="sp-applicant" data-i18n="modal.applicant">${esc(zh.modal.applicant)}</label><input id="sp-applicant" name="applicantName" placeholder="${esc(zh.modal.applicantPh)}" data-i18n-ph="modal.applicantPh" /></div>
        <div class="m-field"><label for="sp-email" data-i18n="modal.email">${esc(zh.modal.email)}</label><input id="sp-email" name="email" type="email" required placeholder="${esc(zh.modal.emailPh)}" data-i18n-ph="modal.emailPh" /></div>
        <div class="m-field">
          <label for="sp-tier" data-i18n="modal.tier">${esc(zh.modal.tier)}</label>
          <select id="sp-tier" name="tier">
            ${zh.modal.tiers.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}
          </select>
        </div>
        <div class="m-field"><label for="sp-tagline" data-i18n="modal.tagline">${esc(zh.modal.tagline)}</label><input id="sp-tagline" name="tagline" placeholder="${esc(zh.modal.taglinePh)}" data-i18n-ph="modal.taglinePh" /></div>
        <div class="m-field"><label for="sp-website" data-i18n="modal.website">${esc(zh.modal.website)}</label><input id="sp-website" name="websiteUrl" type="url" placeholder="https://" /></div>
        <div class="m-field"><label for="sp-msg" data-i18n="modal.message">${esc(zh.modal.message)}</label><textarea id="sp-msg" name="message" rows="2" placeholder="${esc(zh.modal.messagePh)}" data-i18n-ph="modal.messagePh"></textarea></div>
        <button type="submit" id="sp-submit-btn" class="btn btn-ink" style="width:100%;margin-top:4px" data-i18n="modal.submit">${esc(zh.modal.submit)}</button>
        <div class="form-msg" id="sp-form-msg"></div>
      </form>
    </div>
  </div>

  <script>window.__HSOCIAL_SITE__=${safeSiteDataJson};</script>
  <script defer src="/app.js?v=${ASSET_VER}"></script>
</body>
</html>
`;
}
