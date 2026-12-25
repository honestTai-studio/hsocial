(() => {
  const DATA = window.__HSOCIAL_SITE__ || {};
  const d = document;
  const $ = (sel, root = d) => root.querySelector(sel);
  const $$ = (sel, root = d) => [...root.querySelectorAll(sel)];
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // Enable progressive enhancement animations
  d.documentElement.classList.add('js');
  const PAGE = d.documentElement.getAttribute('data-page') || 'home';
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const safeUrl = (raw) => {
    try {
      const u = new URL(String(raw || ''));
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
    } catch {
      return '';
    }
  };

  // Preserve campaign attribution (?s=x / ?src=v2ex / ?utm_source=...) in sessionStorage (zero cookies)
  const campaignSrc = (() => {
    const clean = (v) =>
      String(v || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
        .slice(0, 24);
    try {
      const q = new URLSearchParams(location.search);
      const fromUrl = clean(q.get('s') || q.get('src') || q.get('utm_source'));
      if (fromUrl) {
        sessionStorage.setItem('hsocial_src', fromUrl);
        return fromUrl;
      }
      return clean(sessionStorage.getItem('hsocial_src') || '');
    } catch {
      return '';
    }
  })();

  const isLiveOrigin = location.protocol === 'https:' || location.protocol === 'http:';
  function trackedDlUrl(target, placement, fallbackUrl) {
    if (!isLiveOrigin) return fallbackUrl;
    const src = campaignSrc ? `${campaignSrc}:${placement}` : placement;
    return `/dl/${target}?src=${encodeURIComponent(src)}`;
  }

  // Safe inline Markdown renderer for live release notes
  const renderInlineMd = (raw) => {
    let out = esc(raw);
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
      const href = safeUrl(url.replace(/&amp;/g, '&'));
      return href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
    });
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return out;
  };

  const parseReleaseNoteBullets = (notes) => {
    const items = [];
    let section = '';
    for (const rawLine of String(notes || '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const heading = /^#{1,4}\s+(.+)$/.exec(line);
      if (heading) {
        section = heading[1].trim();
        continue;
      }
      if (/^(?:完整变更记录见|Full release history)/i.test(line)) continue;
      const bullet = line.replace(/^[-*]\s+/, '').trim();
      if (!bullet) continue;
      items.push(section && !/^[-*]\s+/.test(rawLine) ? `${section}: ${bullet}` : bullet);
    }
    return items;
  };

  let lang = (() => {
    try {
      const qLang = new URLSearchParams(location.search).get('lang');
      if (qLang === 'en' || qLang === 'zh') return qLang;
    } catch {}
    try {
      const saved = localStorage.getItem('hsocial_lang');
      if (saved === 'en' || saved === 'zh') return saved;
    } catch {}
    return navigator.language && !navigator.language.toLowerCase().startsWith('zh') ? 'en' : 'zh';
  })();

  const state = {
    version: DATA.version || '0.7.4',
    repo: DATA.repo || 'honestTai/hsocial',
    sponsorEmail: DATA.sponsorEmail || 'sponsor@hsocial.app',
    sponsors: Array.isArray(DATA.defaultSponsors) ? DATA.defaultSponsors.slice() : [],
    announcement: { enabled: false, text: '' },
    marketplace: Array.isArray(DATA.defaultMarketplace) ? DATA.defaultMarketplace.slice() : [],
    changelog: Array.isArray(DATA.defaultChangelog) ? DATA.defaultChangelog.slice() : [],
    artifacts: {},
    rdLive: true,
    voiceLive: true,
    wbTab: 0,
    wbApproved: false,
    remoteTopo: 0,
    mktFilter: 'all',
    mktQuery: '',
    loadedPlugins: { x: true, youtube: true },
    secTier: 1,
    dlTab: 'cli',
    clFilter: 'all',
    filmUserPaused: false,
  };

  const t = () => DATA[lang] || DATA.zh;
  const isEn = () => lang === 'en';

  function getPath(obj, path) {
    return path.split('.').reduce((acc, k) => (acc && acc[k] !== undefined ? acc[k] : undefined), obj);
  }

  function detectPlatform() {
    const ua = navigator.userAgent || '';
    const plat = navigator.platform || '';
    if (/Windows/i.test(ua)) return 'win';
    if (/Linux/i.test(ua) && !/Android/i.test(ua)) return 'linux';
    if (/Mac/i.test(ua) || /Mac/i.test(plat)) return 'mac';
    return 'mac';
  }

  function renderAnnouncement() {
    const bar = $('#ann-bar');
    if (!bar) return;
    if (state.announcement.enabled && state.announcement.text) {
      bar.textContent = state.announcement.text;
      bar.hidden = false;
    } else {
      bar.hidden = true;
    }
  }

  function renderSponsorsBanner() {
    const sp = state.sponsors[0] || DATA.defaultSponsors?.[0];
    if (!sp) return;
    const desc = isEn() ? sp.enTagline || sp.tagline : sp.tagline;
    const label = isEn() ? `Premier Partner · ${sp.name}` : `首席生态伙伴 · ${sp.name}`;
    $$('[data-i18n="home.partnerLabel"]').forEach((el) => { el.textContent = label; });
    $$('[data-i18n="home.partnerDesc"]').forEach((el) => { el.textContent = desc; });
  }

  function renderWorkbenchInteractive() {
    if (PAGE !== 'workbench') return;
    const w = t().workbench;
    const cur = w.inspectors[state.wbTab] || w.inspectors[0];
    const img = $('#wb-main-img');
    const title = $('#wb-insp-title');
    const desc = $('#wb-insp-desc');
    if (img) img.src = state.wbTab <= 1 ? '/media/desktop-session.webp' : '/media/desktop-home.webp';
    if (title) title.textContent = cur.title;
    if (desc) desc.textContent = cur.desc;
    $$('[data-wb-tab]').forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(i === state.wbTab));
      if (w.inspectors[i]) btn.textContent = w.inspectors[i].tab;
    });
    $$('[data-wb-spec]').forEach((el, i) => {
      const sp = w.specs[i];
      const lbl = $('[data-spec-t]', el);
      if (sp && lbl) lbl.textContent = sp.t;
    });
    const apBtn = $('#wb-approve-btn');
    if (apBtn) {
      apBtn.textContent = state.wbApproved ? w.apSent : w.apConfirm;
      apBtn.style.background = state.wbApproved ? '#16a34a' : 'var(--ember)';
    }
  }

  function renderRemoteInteractive() {
    if (PAGE !== 'remote') return;
    const r = t().remote;
    const tp = r.topos[state.remoteTopo] || r.topos[0];
    $$('[data-remote-topo]').forEach((btn, i) => {
      const item = r.topos[i];
      btn.setAttribute('aria-pressed', String(i === state.remoteTopo));
      if (item) btn.textContent = i === 0 ? `${item.tab} · 2ms` : item.tab;
    });
    const lat = $('#remote-topo-latency');
    const tt = $('#remote-topo-title');
    const td = $('#remote-topo-desc');
    if (lat) lat.textContent = `Noise IK · ${tp.latency}`;
    if (tt) tt.textContent = tp.title;
    if (td) td.textContent = tp.desc;
    $$('.fiber-pulse').forEach((p) => {
      p.style.animationDuration = tp.id === 'lan' ? '1.2s' : tp.id === 'vpn' ? '1.8s' : '2.4s';
    });
    $$('[data-rm-metric]').forEach((el, i) => {
      const m = r.metrics[i];
      const l = $('[data-metric-l]', el);
      if (m && l) l.textContent = m.l;
    });
    $$('[data-rd-card]').forEach((el, i) => {
      const c = r.rdCards[i];
      if (!c) return;
      const b = $('[data-rd-badge]', el);
      const ti = $('[data-rd-title]', el);
      const ds = $('[data-rd-desc]', el);
      if (b) b.textContent = c.badge;
      if (ti) ti.textContent = c.title;
      if (ds) ds.textContent = c.desc;
    });
  }

  function renderMarketplaceInteractive() {
    if (PAGE !== 'marketplace') return;
    const m = t().marketplace;
    const grid = $('#mkt-grid');
    $$('[data-mkt-tab]').forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.mktTab === state.mktFilter));
      if (m.tabs[i]) btn.textContent = m.tabs[i].label;
    });
    $$('[data-sdk-card]').forEach((el, i) => {
      const c = m.sdkCards[i];
      if (!c) return;
      const ti = $('[data-sdk-t]', el);
      const ds = $('[data-sdk-d]', el);
      if (ti) ti.textContent = c.t;
      if (ds) ds.textContent = c.d;
    });

    if (!grid) return;
    const q = state.mktQuery.trim().toLowerCase();
    const list = state.marketplace.filter((it) => {
      if (state.mktFilter !== 'all' && it.kind !== state.mktFilter) return false;
      if (!q) return true;
      const hay = `${it.id} ${it.name} ${it.enName || ''} ${it.description || ''} ${it.enDescription || ''}`.toLowerCase();
      return hay.includes(q);
    });

    const glyph = (id) =>
      ({
        x: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
        youtube: '<svg width="22" height="22" viewBox="0 0 24 24" fill="#ef4444"><path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31.4 31.4 0 0 0 0 12a31.4 31.4 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1c.5-1.9.5-5.8.5-5.8s0-3.9-.5-5.8zM9.6 15.6V8.4l6.3 3.6-6.3 3.6z"/></svg>',
        context7: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H12v17H4.5A2.5 2.5 0 0 0 2 22.5V5.5zm20 0A2.5 2.5 0 0 0 19.5 3H12v17h7.5a2.5 2.5 0 0 1 2.5 2.5V5.5z"/></svg>',
        'chrome-devtools-mcp': '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5"/><path d="M12 8.5h8.2M8.9 13.7L4.8 6.6M15.1 13.7L11 20.8"/></svg>',
        'playwright-mcp': '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 5.5c0-.8.7-1.5 1.5-1.5h8c.8 0 1.5.7 1.5 1.5v5.2c0 3.2-2.5 5.8-5.5 5.8S3 13.9 3 10.7V5.5z"/><path d="M14 9h5.5c.8 0 1.5.7 1.5 1.5v4.2c0 2.9-2.2 5.3-5 5.3-1.4 0-2.6-.5-3.5-1.4"/></svg>',
        'github-mcp': '<svg width="21" height="21" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>',
      }[id] || '<span class="mono" style="font-weight:700">M</span>');

    if (list.length === 0) {
      grid.innerHTML = `<div class="wcard center" style="grid-column:1/-1;padding:44px;color:var(--ink-3)">${esc(m.empty)}</div>`;
    } else {
      grid.innerHTML = list
        .map((it) => {
          const isPlugin = it.kind === 'plugin';
          const on = Boolean(state.loadedPlugins[it.id]);
          const name = isEn() ? it.enName || it.name : it.name;
          const desc = isEn() ? it.enDescription || it.description : it.description;
          const btnTxt = on ? (isEn() ? '✓ Loaded' : '✓ 已热加载') : isEn() ? 'Try load' : '安装预览';
          return `
            <article class="mkt-card">
              <div>
                <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
                  <span class="mkt-ic">${glyph(it.id)}</span>
                  <div>
                    <strong style="font-size:16px;display:block">${esc(name)}</strong>
                    <span class="mono" style="font-size:12px;color:var(--ink-3)">v${esc(it.version)} · ${esc(isPlugin ? m.pluginBadge : m.mcpBadge)}</span>
                  </div>
                </div>
                <p style="margin:0;font-size:13.5px;color:var(--ink-2)">${esc(desc)}</p>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center">
                <span class="mono" style="font-size:11.5px;color:var(--ink-3)">${esc(it.id)}</span>
                <button type="button" class="plug-btn" data-toggle-plug="${esc(it.id)}" aria-pressed="${String(on)}">${btnTxt}</button>
              </div>
            </article>
          `;
        })
        .join('');
    }

    const pre = $('#mkt-term-pre');
    if (pre) {
      const loaded = Object.entries(state.loadedPlugins).filter(([, v]) => v).map(([k]) => k);
      const summary = isEn()
        ? `# ${loaded.length} extension(s) previewed in ~/.hsocial/plugins/: ${loaded.join(', ') || 'none'}`
        : `# 已在上方模拟热加载 ${loaded.length} 个扩展至 ~/.hsocial/plugins/: ${loaded.join(', ') || '无'}`;
      pre.innerHTML = `<span style="color:#ff7a33">$</span> hsocial mcp install --agent claude\n<span style="color:#ff7a33">$</span> hsocial doctor\n<span style="color:#8c857b">${esc(summary)}</span>`;
    }
  }

  function renderSecurityInteractive() {
    if (PAGE !== 'security') return;
    const s = t().security;
    const matrix = [
      ['yes', 'no', 'yes', 'no', 'no'],
      ['yes', 'yes', 'extra', 'extra', 'no'],
      ['yes', 'yes', 'yes', 'yes', 'yes'],
    ];
    const lv = s.levels[state.secTier] || s.levels[1];
    const rowStates = matrix[state.secTier] || matrix[1];

    $$('[data-sec-tier]').forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(i === state.secTier));
      if (s.levels[i]) btn.textContent = s.levels[i].name;
    });
    const descEl = $('#sec-tier-desc');
    if (descEl) descEl.textContent = lv.desc;

    s.rows.forEach((lbl, i) => {
      const lblEl = $(`[data-perm-row-label="${i}"]`);
      const stEl = $(`[data-perm-row-st="${i}"]`);
      if (lblEl) lblEl.textContent = lbl;
      if (stEl) {
        const st = rowStates[i];
        stEl.innerHTML = `<span class="pdot pdot-${st}"></span><span>${esc(s[st])}</span>`;
      }
    });

    $$('[data-sec-pillar]').forEach((el, i) => {
      const p = s.pillars[i];
      if (!p) return;
      const ti = $('[data-p-t]', el);
      const ds = $('[data-p-d]', el);
      if (ti) ti.textContent = p.t;
      if (ds) ds.textContent = p.d;
    });
  }

  function renderDownloadInteractive() {
    if (PAGE !== 'download') return;
    const dl = t().download;
    const os = detectPlatform();
    const recMac = $('#rec-mac');
    const recWin = $('#rec-win');
    if (recMac) recMac.hidden = os === 'win';
    if (recWin) recWin.hidden = os !== 'win';

    const cliCmd = `git clone https://github.com/${state.repo}.git && cd hsocial\nnpm ci && npm run build && npm link\nhsocial doctor && hsocial mcp install --agent claude`;
    const linuxCmd = `cd deploy/linux-node && docker compose up -d --build\ndocker exec -it hsocial-node node /app/dist-linux/daemon.js pair`;
    const cmd = state.dlTab === 'linux' ? linuxCmd : cliCmd;

    $$('[data-dl-tab]').forEach((btn) => btn.setAttribute('aria-pressed', String(btn.dataset.dlTab === state.dlTab)));
    const pre = $('#dl-term-pre');
    const cp = $('#dl-copy-btn');
    if (pre) pre.textContent = cmd;
    if (cp) cp.dataset.copyText = cmd;

    const faqList = $('#faq-list');
    if (faqList) {
      faqList.innerHTML = dl.faqs
        .map(
          (f, i) => `
        <details class="faq-row"${i === 0 ? ' open' : ''}>
          <summary><span>${esc(f.q)}</span><span class="mono faq-plus">+</span></summary>
          <div class="faq-ans">${esc(f.a)}</div>
        </details>
      `
        )
        .join('');
    }
  }

  function renderChangelogInteractive() {
    if (PAGE !== 'changelog') return;
    const c = t().changelog;
    const pills = $('#cl-pills');
    const tl = $('#cl-timeline');
    if (pills) {
      pills.innerHTML = [
        `<button type="button" class="cl-pill" data-cl-filter="all" aria-pressed="${String(state.clFilter === 'all')}">${esc(c.allVersions)}</button>`,
        ...state.changelog.map(
          (e) => `<button type="button" class="cl-pill mono" data-cl-filter="${esc(e.version)}" aria-pressed="${String(state.clFilter === e.version)}">v${esc(e.version)}</button>`
        ),
      ].join('');
    }
    if (tl) {
      const shown = state.clFilter === 'all' ? state.changelog : state.changelog.filter((e) => e.version === state.clFilter);
      tl.innerHTML = shown
        .map((entry) => {
          const isLatest = entry.version === state.version;
          const title = isEn() ? entry.enTitle || entry.title : entry.title;
          const summary = isEn() ? entry.enSummary || entry.summary : entry.summary;
          const bullets = (isEn() ? entry.enItems || entry.items : entry.items) || [];
          return `
            <article class="cl-row">
              <div>
                <div class="mono" style="font-size:20px;font-weight:700;display:flex;align-items:center;gap:8px">${isLatest ? '<span class="ember-dot"></span>' : ''}v${esc(entry.version)}</div>
                <div class="mono" style="font-size:12.5px;color:var(--ink-3);margin-top:5px">${esc(entry.date || '')}</div>
              </div>
              <div class="cl-right">
                <h2 style="margin:0 0 8px;font-size:21px;letter-spacing:-0.02em">${esc(title)}</h2>
                ${summary ? `<p style="margin:0;font-size:14.5px;color:var(--ink-2)">${esc(summary)}</p>` : ''}
                <ul class="cl-bullets">${bullets.map((b) => `<li>${renderInlineMd(b)}</li>`).join('')}</ul>
              </div>
            </article>
          `;
        })
        .join('');
    }
  }

  function updateHomeControls() {
    if (PAGE !== 'home') return;
    const h = t().home;
    const rdSt = $('#home-rd-status');
    const rdDot = $('#home-rd-dot');
    const rdLbl = $('#home-rd-btn-label');
    if (rdSt) {
      rdSt.textContent = state.rdLive
        ? isEn() ? '● LIVE · 4K / 60fps' : '● 在线 · 4K / 60fps'
        : isEn() ? '○ STOPPED · ZERO CAPTURE' : '○ 已急停 · 画面零采集';
      rdSt.style.color = state.rdLive ? '#4ade80' : '#a1a1aa';
    }
    if (rdDot) rdDot.style.background = state.rdLive ? '#ef4444' : '#4ade80';
    if (rdLbl) rdLbl.textContent = state.rdLive ? h.rdStop : h.rdResume;

    const vBtn = $('#home-voice-toggle');
    const vWave = $('#home-voice-wave');
    if (vBtn) {
      vBtn.setAttribute('aria-pressed', String(state.voiceLive));
      vBtn.textContent = state.voiceLive ? h.voiceLive : h.voicePaused;
    }
    if (vWave) vWave.classList.toggle('paused', !state.voiceLive);
  }

  function updateFilmControlLabels() {
    const vid = $('#hero-film-video');
    const pp = $('#film-pp');
    const mute = $('#film-mute');
    const fs = $('#film-fs');
    const f = t().film;
    if (pp && vid) {
      const paused = state.filmUserPaused || vid.paused;
      pp.textContent = paused ? `▶ ${f.play}` : `❚❚ ${f.pause}`;
      pp.setAttribute('aria-pressed', String(paused));
    }
    if (mute && vid) {
      mute.textContent = vid.muted ? f.soundOn : f.mute;
      mute.classList.toggle('sound-cta', vid.muted);
      mute.setAttribute('aria-pressed', String(!vid.muted));
    }
    if (fs) fs.textContent = f.fs;
    $$('[data-film-beat]').forEach((btn, i) => {
      const b = f.beats?.[i];
      const lbl = $('[data-beat-name]', btn);
      if (b && lbl) lbl.textContent = b.name;
    });
  }

  function renderAllBindings() {
    const dict = t();
    d.documentElement.lang = isEn() ? 'en' : 'zh-CN';
    const pMeta = dict.pages?.[PAGE] || dict.pages?.home;
    if (pMeta?.title) d.title = pMeta.title;
    const metaDesc = $('meta[name="description"]');
    if (metaDesc && pMeta?.desc) metaDesc.setAttribute('content', pMeta.desc);

    $$('[data-i18n]').forEach((el) => {
      const val = getPath(dict, el.dataset.i18n);
      if (typeof val === 'string') el.textContent = val;
    });
    $$('[data-i18n-ph]').forEach((el) => {
      const val = getPath(dict, el.dataset.i18nPh);
      if (typeof val === 'string') el.setAttribute('placeholder', val);
    });
    $$('[data-i18n-period]').forEach((el) => {
      el.textContent = isEn() ? '.' : '。';
    });
    $$('[data-ver-text]').forEach((el) => {
      el.textContent = `v${state.version}`;
    });

    // OS-aware Hero & Closing Download CTAs with /dl/:target?src=... tracking
    const os = detectPlatform();
    const relFallback = `https://github.com/${state.repo}/releases/latest`;
    let target = 'mac-arm';
    let dlFallback = safeUrl(state.artifacts['darwin-arm64']?.installerUrl) || relFallback;
    let dlLabel = dict.home.ctaPrimaryMac;
    if (os === 'win') {
      target = 'win-x64';
      dlFallback = safeUrl(state.artifacts['win32-x64']?.installerUrl) || relFallback;
      dlLabel = dict.home.ctaPrimaryWin;
    } else if (os === 'linux') {
      target = '';
      dlFallback = '/download#linux';
      dlLabel = dict.home.ctaPrimaryLinux;
    }
    const heroBtn = $('#hero-cta-btn');
    const heroLbl = $('#hero-cta-label');
    if (heroBtn && heroLbl) {
      heroLbl.textContent = dlLabel;
      heroBtn.href = target ? trackedDlUrl(target, 'hero', dlFallback) : dlFallback;
    }
    const closingBtn = $('#cinema-dl-btn');
    if (closingBtn) {
      closingBtn.href = target ? trackedDlUrl(target, 'closing', dlFallback) : dlFallback;
      const sp = $('span', closingBtn);
      if (sp) sp.textContent = dlLabel;
    }

    // Download Page & Remote iOS Links with /dl/* attribution
    const macArm = $('#dl-mac-arm');
    const macIntel = $('#dl-mac-intel');
    const winExe = $('#dl-win-exe');
    const iosTf = $('#dl-ios-tf');
    if (macArm) macArm.href = trackedDlUrl('mac-arm', 'download', safeUrl(state.artifacts['darwin-arm64']?.installerUrl) || relFallback);
    if (macIntel) macIntel.href = trackedDlUrl('mac-intel', 'download', safeUrl(state.artifacts['darwin-x64']?.installerUrl) || `https://github.com/${state.repo}#-quick-start`);
    if (winExe) winExe.href = trackedDlUrl('win-x64', 'download', safeUrl(state.artifacts['win32-x64']?.installerUrl) || relFallback);
    if (iosTf) iosTf.href = trackedDlUrl('ios', `${PAGE}-ios`, safeUrl(DATA.iosTestFlightUrl) || 'https://testflight.apple.com/join/FnP6fz5z');

    // Sponsor modal tier options
    const tierSel = $('#sp-tier');
    if (tierSel && dict.modal?.tiers) {
      const cur = tierSel.value || 'company';
      tierSel.innerHTML = dict.modal.tiers.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
      tierSel.value = cur;
    }

    renderAnnouncement();
    renderSponsorsBanner();
    updateHomeControls();
    updateFilmControlLabels();
    renderWorkbenchInteractive();
    renderRemoteInteractive();
    renderMarketplaceInteractive();
    renderSecurityInteractive();
    renderDownloadInteractive();
    renderChangelogInteractive();
  }

  // Launch Film 1080p 60fps 5-Beat Controller (Home Page)
  function initLaunchFilm() {
    const vid = $('#hero-film-video');
    if (!vid) return;
    const pp = $('#film-pp');
    const mute = $('#film-mute');
    const fs = $('#film-fs');
    const beatBtns = $$('[data-film-beat]');
    const beatStarts = [0, 3.0, 6.8, 10.8, 13.6];
    let inViewport = false;

    const tryAutoPlay = () => {
      if (state.filmUserPaused || reducedMotion || !inViewport) return;
      if (!vid.dataset.userUnmuted) vid.muted = true;
      vid.play().catch(() => {});
    };

    const syncBeats = () => {
      const dur = Number.isFinite(vid.duration) && vid.duration > 1 ? vid.duration : 16;
      const cur = vid.currentTime || 0;
      let activeIdx = 0;
      for (let i = 0; i < beatStarts.length; i++) {
        if (cur >= beatStarts[i]) activeIdx = i;
      }
      beatBtns.forEach((btn, i) => {
        const start = beatStarts[i];
        const end = i < beatStarts.length - 1 ? beatStarts[i + 1] : dur;
        const p = cur < start ? 0 : cur >= end ? 1 : (cur - start) / Math.max(0.1, end - start);
        btn.style.setProperty('--p', p.toFixed(3));
        btn.setAttribute('aria-pressed', String(i === activeIdx));
      });
    };

    const tick = () => {
      syncBeats();
      requestAnimationFrame(tick);
    };

    beatBtns.forEach((btn, i) => {
      btn.addEventListener('click', () => {
        vid.currentTime = beatStarts[i] || 0;
        state.filmUserPaused = false;
        vid.play().catch(() => {});
        syncBeats();
        updateFilmControlLabels();
      });
    });

    if (pp) {
      pp.addEventListener('click', () => {
        if (vid.paused) {
          state.filmUserPaused = false;
          vid.play().catch(() => {});
        } else {
          state.filmUserPaused = true;
          vid.pause();
        }
        updateFilmControlLabels();
      });
    }

    if (mute) {
      mute.addEventListener('click', () => {
        vid.muted = !vid.muted;
        vid.dataset.userUnmuted = vid.muted ? '' : '1';
        if (!vid.muted && vid.paused) {
          state.filmUserPaused = false;
          vid.play().catch(() => {});
        }
        updateFilmControlLabels();
      });
    }

    if (fs) {
      fs.addEventListener('click', () => {
        if (vid.requestFullscreen) vid.requestFullscreen().catch(() => {});
        else if (vid.webkitEnterFullscreen) vid.webkitEnterFullscreen();
      });
    }

    vid.addEventListener('play', updateFilmControlLabels);
    vid.addEventListener('pause', updateFilmControlLabels);
    vid.addEventListener('volumechange', updateFilmControlLabels);
    vid.addEventListener('loadeddata', tryAutoPlay);
    vid.addEventListener('canplay', tryAutoPlay);

    if ('IntersectionObserver' in window) {
      new IntersectionObserver(
        (entries) => {
          entries.forEach((e) => {
            inViewport = e.isIntersecting;
            if (inViewport && !state.filmUserPaused) tryAutoPlay();
            else if (!inViewport) vid.pause();
          });
        },
        { threshold: 0.08 }
      ).observe(vid);
    }

    syncBeats();
    updateFilmControlLabels();
    requestAnimationFrame(tick);
  }

  // GPU Motion Engine: Scroll Reveal + Scroll Progress Hairline + Desktop 3D Stage Tilt
  function initMotion() {
    const rail = $('#scroll-rail-fill');
    const nav = $('.gnav');
    const onScroll = () => {
      const y = window.scrollY || 0;
      if (nav) nav.classList.toggle('scrolled', y > 16);
      if (rail) {
        const max = Math.max(1, d.documentElement.scrollHeight - window.innerHeight);
        rail.style.transform = `scaleX(${Math.min(1, Math.max(0, y / max)).toFixed(4)})`;
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();

    if ('IntersectionObserver' in window && !reducedMotion) {
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((e) => {
            if (e.isIntersecting) {
              e.target.classList.add('in');
              io.unobserve(e.target);
            }
          });
        },
        { threshold: 0.1, rootMargin: '0px 0px -32px 0px' }
      );
      $$('[data-reveal]').forEach((el) => io.observe(el));
    } else {
      $$('[data-reveal]').forEach((el) => el.classList.add('in'));
    }

    // Subtle 3D tilt + foreground iPhone depth parallax on Home Dawn Canvas
    const stage = $('#home-dawn-stage');
    const desk = $('#hero-desk-tilt');
    const phone = $('#hero-iphone-parallax');
    if (stage && desk && !reducedMotion && matchMedia('(hover: hover)').matches) {
      stage.addEventListener('pointermove', (e) => {
        const r = stage.getBoundingClientRect();
        const nx = (e.clientX - r.left) / r.width - 0.5;
        const ny = (e.clientY - r.top) / r.height - 0.5;
        desk.style.setProperty('--tilt-x', `${(-ny * 3.2).toFixed(2)}deg`);
        desk.style.setProperty('--tilt-y', `${(nx * 3.8).toFixed(2)}deg`);
        if (phone) {
          phone.style.setProperty('--shift-x', `${(nx * 14).toFixed(1)}px`);
          phone.style.setProperty('--shift-y', `${(ny * 10).toFixed(1)}px`);
        }
      });
      stage.addEventListener('pointerleave', () => {
        desk.style.setProperty('--tilt-x', '0deg');
        desk.style.setProperty('--tilt-y', '0deg');
        if (phone) {
          phone.style.setProperty('--shift-x', '0px');
          phone.style.setProperty('--shift-y', '0px');
        }
      });
    }
  }

  function openSponsorModal() {
    const bg = $('#sponsor-modal');
    if (!bg) return;
    bg.hidden = false;
    d.body.style.overflow = 'hidden';
    const msg = $('#sp-form-msg');
    if (msg) { msg.className = 'form-msg'; msg.textContent = ''; }
    const first = $('#sp-brand');
    if (first) setTimeout(() => first.focus(), 40);
  }

  function closeSponsorModal() {
    const bg = $('#sponsor-modal');
    if (bg) bg.hidden = true;
    d.body.style.overflow = '';
  }

  // Live Official Portal Hydration (/api/public/bootstrap & /api/marketplace/catalog)
  async function hydrateLivePortal() {
    if (!isLiveOrigin) return;
    try {
      const bootUrl = campaignSrc ? `/api/public/bootstrap?s=${encodeURIComponent(campaignSrc)}` : '/api/public/bootstrap';
      const fetches = [fetch(bootUrl).then((r) => (r.ok ? r.json() : null))];
      if (PAGE === 'marketplace') {
        fetches.push(fetch('/api/marketplace/catalog').then((r) => (r.ok ? r.json() : null)));
      }
      const [bootRes, catRes] = await Promise.allSettled(fetches);
      if (bootRes.status === 'fulfilled' && bootRes.value?.ok && bootRes.value.data) {
        const b = bootRes.value.data;
        if (b.site?.sponsorContactEmail) state.sponsorEmail = b.site.sponsorContactEmail;
        if (b.site) {
          state.announcement = {
            enabled: Boolean(b.site.announcementEnabled),
            text: String(b.site.announcementText || '').trim(),
          };
        }
        if (Array.isArray(b.sponsors) && b.sponsors.length > 0) state.sponsors = b.sponsors;
        if (b.latestRelease?.version) {
          const toVer = (v) => String(v || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
          const a = toVer(b.latestRelease.version);
          const cur = toVer(state.version);
          if (a[0] > cur[0] || (a[0] === cur[0] && (a[1] > cur[1] || (a[1] === cur[1] && (a[2] || 0) >= (cur[2] || 0))))) {
            state.version = b.latestRelease.version;
          }
          state.artifacts = b.latestRelease.artifacts || {};
        }
        if (Array.isArray(b.releases) && b.releases.length > 0) {
          const curated = new Map((Array.isArray(DATA.defaultChangelog) ? DATA.defaultChangelog : []).map((e) => [String(e.version), e]));
          state.changelog = b.releases.map((r) => {
            const ver = String(r.version || '').replace(/^v/, '');
            const ms = Number(r.pubDate) > 1e12 ? Number(r.pubDate) : Number(r.pubDate) * 1000;
            const liveDate = Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : '';
            const preset = curated.get(ver);
            if (preset) return { ...preset, date: liveDate || preset.date };
            const parsedItems = parseReleaseNoteBullets(r.notes);
            return { version: ver, date: liveDate, title: `Release v${ver}`, enTitle: `Release v${ver}`, summary: '', items: parsedItems, enItems: parsedItems };
          });
        }
      }
      if (catRes && catRes.status === 'fulfilled' && catRes.value?.ok && Array.isArray(catRes.value.items) && catRes.value.items.length > 0) {
        state.marketplace = catRes.value.items;
      }
      renderAllBindings();
    } catch {}
  }

  function bindEvents() {
    d.addEventListener('click', (e) => {
      if (e.target.closest('[data-lang-toggle]')) {
        lang = lang === 'zh' ? 'en' : 'zh';
        try { localStorage.setItem('hsocial_lang', lang); } catch {}
        renderAllBindings();
        return;
      }

      const engRow = e.target.closest('[data-eng-row]');
      if (engRow) {
        $$('[data-eng-row]').forEach((el) => el.classList.toggle('active', el === engRow));
        return;
      }

      if (e.target.closest('#home-rd-toggle')) {
        state.rdLive = !state.rdLive;
        updateHomeControls();
        return;
      }

      if (e.target.closest('#home-voice-toggle')) {
        state.voiceLive = !state.voiceLive;
        updateHomeControls();
        return;
      }

      const wbTab = e.target.closest('[data-wb-tab]');
      if (wbTab) {
        state.wbTab = Number(wbTab.dataset.wbTab) || 0;
        renderWorkbenchInteractive();
        return;
      }

      const wbAp = e.target.closest('[data-wb-approve]');
      if (wbAp) {
        state.wbApproved = wbAp.dataset.wbApprove === '1';
        renderWorkbenchInteractive();
        return;
      }

      const rTopo = e.target.closest('[data-remote-topo]');
      if (rTopo) {
        state.remoteTopo = Number(rTopo.dataset.remoteTopo) || 0;
        renderRemoteInteractive();
        return;
      }

      const mTab = e.target.closest('[data-mkt-tab]');
      if (mTab) {
        state.mktFilter = mTab.dataset.mktTab || 'all';
        renderMarketplaceInteractive();
        return;
      }

      const plugBtn = e.target.closest('[data-toggle-plug]');
      if (plugBtn) {
        const id = plugBtn.dataset.togglePlug;
        state.loadedPlugins[id] = !state.loadedPlugins[id];
        renderMarketplaceInteractive();
        return;
      }

      const sTier = e.target.closest('[data-sec-tier]');
      if (sTier) {
        state.secTier = Number(sTier.dataset.secTier) || 0;
        renderSecurityInteractive();
        return;
      }

      if (e.target.closest('#sec-regen-pair')) {
        const digits = $('#sec-pair-digits');
        if (digits) {
          let steps = 0;
          const timer = setInterval(() => {
            const a = String(Math.floor(100 + Math.random() * 900));
            const b = String(Math.floor(100 + Math.random() * 900));
            digits.textContent = `${a} · ${b}`;
            steps++;
            if (steps >= 6) clearInterval(timer);
          }, 42);
        }
        return;
      }

      const dTab = e.target.closest('[data-dl-tab]');
      if (dTab) {
        state.dlTab = dTab.dataset.dlTab || 'cli';
        renderDownloadInteractive();
        return;
      }

      const clBtn = e.target.closest('[data-cl-filter]');
      if (clBtn) {
        state.clFilter = clBtn.dataset.clFilter || 'all';
        renderChangelogInteractive();
        return;
      }

      const cpBtn = e.target.closest('[data-copy-text]');
      if (cpBtn) {
        const val = cpBtn.dataset.copyText || '';
        const orig = cpBtn.dataset.orig || cpBtn.textContent;
        cpBtn.dataset.orig = orig;
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(val).catch(() => {});
        cpBtn.textContent = t().download.copied;
        setTimeout(() => { cpBtn.textContent = orig; }, 1500);
        return;
      }

      if (e.target.closest('[data-open-sponsor]')) {
        openSponsorModal();
        return;
      }
      if (e.target.closest('#sp-modal-close') || e.target.id === 'sponsor-modal') {
        closeSponsorModal();
      }
    });

    const mktSearch = $('#mkt-search');
    if (mktSearch) {
      mktSearch.addEventListener('input', () => {
        state.mktQuery = mktSearch.value || '';
        renderMarketplaceInteractive();
      });
    }

    d.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSponsorModal();
    });

    // Backward compatibility for legacy single-page hash links (#sponsor, #download, #changelog, #marketplace, #security)
    if (PAGE === 'home' && location.hash) {
      if (location.hash === '#sponsor') openSponsorModal();
      else if (location.hash === '#download') location.replace('/download');
      else if (location.hash === '#changelog') location.replace('/changelog');
      else if (location.hash === '#marketplace') location.replace('/marketplace');
      else if (location.hash === '#security') location.replace('/security');
    }

    const form = $('#sponsor-form');
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const dict = t().modal;
        const msg = $('#sp-form-msg');
        const submitBtn = $('#sp-submit-btn');
        const fd = new FormData(form);
        const payload = {
          brandName: String(fd.get('brandName') || '').trim(),
          applicantName: String(fd.get('applicantName') || '').trim(),
          email: String(fd.get('email') || '').trim(),
          tier: String(fd.get('tier') || 'company'),
          tagline: String(fd.get('tagline') || '').trim(),
          websiteUrl: String(fd.get('websiteUrl') || '').trim(),
          message: String(fd.get('message') || '').trim(),
          _hp: String(fd.get('_hp') || ''),
        };

        submitBtn.disabled = true;
        submitBtn.textContent = dict.submitting;
        msg.className = 'form-msg';
        msg.textContent = '';

        try {
          const resp = await fetch('/api/public/sponsors/apply', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          const body = await resp.json().catch(() => null);
          if (resp.ok && body?.ok) {
            msg.className = 'form-msg ok';
            msg.textContent = dict.okMsg.replace('{id}', String(body.data?.id || '1'));
            form.reset();
          } else {
            msg.className = 'form-msg err';
            msg.textContent = body?.message || dict.offlineMsg;
          }
        } catch {
          msg.className = 'form-msg err';
          msg.textContent = dict.offlineMsg;
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = dict.submit;
        }
      });
    }
  }

  renderAllBindings();
  bindEvents();
  initLaunchFilm();
  initMotion();
  void hydrateLivePortal();
})();
