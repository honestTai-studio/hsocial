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

  const hostOf = (raw) => {
    try {
      return new URL(String(raw || '')).hostname.replace(/^www\./, '');
    } catch {
      return '';
    }
  };

  const formatBytes = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '';
    if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
    if (v >= 1024) return `${Math.round(v / 1024)} KB`;
    return `${v} B`;
  };

  const formatDate = (raw) => {
    if (!raw) return '';
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      const ms = num > 1e12 ? num : num * 1000;
      const dt = new Date(ms);
      return Number.isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 10);
    }
    const dt = new Date(String(raw));
    return Number.isNaN(dt.getTime()) ? String(raw).slice(0, 10) : dt.toISOString().slice(0, 10);
  };

  const isOfficialItem = (it) => {
    if (!it || typeof it !== 'object') return false;
    const origin = String(it.origin || '').trim().toLowerCase();
    if (origin === 'hsocial' || origin === 'first_party' || origin === 'first-party') return true;
    if (origin === 'vendor' || origin === 'third_party' || origin === 'third-party' || origin === 'local') return false;
    const a = String(it.author || '').trim();
    const ea = String(it.enAuthor || '').trim();
    return /^hsocial(?:\s|$|官方|official|[-_])/i.test(a) || /^hsocial(?:\s|$|官方|official|[-_])/i.test(ea);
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

  const initialOfficialMarketplace = (Array.isArray(DATA.defaultMarketplace) ? DATA.defaultMarketplace : []).filter(isOfficialItem);
  const initialLoadedPlugins = Object.fromEntries(initialOfficialMarketplace.map((it) => [it.id, true]));

  const state = {
    version: DATA.version || '0.7.5',
    releaseDate: '',
    repo: DATA.repo || 'honestTai/hsocial',
    github: DATA.github || {},
    sponsorEmail: DATA.sponsorEmail || 'sponsor@hsocial.app',
    sponsorTeaser: '',
    sponsors: Array.isArray(DATA.defaultSponsors) ? DATA.defaultSponsors.slice() : [],
    sponsorsHydrated: false,
    announcement: { enabled: false, text: '' },
    marketplace: initialOfficialMarketplace,
    marketplaceHydrated: false,
    changelog: Array.isArray(DATA.defaultChangelog) ? DATA.defaultChangelog.slice() : [],
    artifacts: {},
    rdLive: true,
    voiceLive: true,
    wbTab: 0,
    wbApproved: false,
    remoteTopo: 0,
    mktFilter: 'all',
    mktQuery: '',
    loadedPlugins: initialLoadedPlugins,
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
    const sponsors = Array.isArray(state.sponsors) ? state.sponsors : [];
    const applyTxt = t().sponsors?.applyCta || (isEn() ? 'Apply Online' : '提交赞助意向');

    const renderRow = (sp, dark) => {
      const name = sp.name || 'Partner';
      const defaultBadge =
        sp.tier === 'platinum'
          ? isEn() ? 'Premier Partner' : '首席生态伙伴'
          : sp.tier === 'personal'
            ? isEn() ? 'Community Backer' : '社区个人赞助'
            : isEn() ? 'Ecosystem Partner' : '生态合作伙伴';
      const badge = isEn() ? sp.enBadge || defaultBadge : sp.badge || defaultBadge;
      const desc = isEn() ? sp.enTagline || sp.tagline || '' : sp.tagline || sp.enTagline || '';
      const siteHref = safeUrl(sp.websiteUrl);
      const host = hostOf(siteHref) || (isEn() ? 'Visit Site' : '访问官网');
      const logoSrc = safeUrl(sp.logoUrl);
      const letter = esc(String(sp.logoLetter || name.trim().charAt(0) || 'H').toUpperCase());
      const logoHtml = logoSrc
        ? `<img src="${esc(logoSrc)}" alt="${esc(name)}" style="width:36px;height:36px;border-radius:10px;object-fit:cover;flex-shrink:0" />`
        : `<span style="width:36px;height:36px;border-radius:10px;background:${dark ? 'rgba(255,90,0,0.18)' : 'var(--ember-soft)'};color:${dark ? '#ff8547' : 'var(--ember)'};font-weight:800;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0">${letter}</span>`;

      if (dark) {
        return `
          <div style="background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:18px;padding:20px 24px;display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
              ${logoHtml}
              <div>
                <strong style="font-size:14.5px;color:#ffffff">${esc(badge)} · ${esc(name)}</strong>
                ${desc ? `<div style="font-size:13px;color:var(--d-ink-2);max-width:540px;margin-top:2px">${esc(desc)}</div>` : ''}
              </div>
            </div>
            <div style="display:flex;gap:14px;align-items:center">
              ${siteHref ? `<a style="font-size:13px;font-weight:600;color:var(--d-ink-2)" href="${esc(siteHref)}" target="_blank" rel="noopener noreferrer">${esc(host)} ↗</a>` : ''}
              <button type="button" style="font-size:13px;font-weight:600;color:#ff8547" data-open-sponsor>${esc(applyTxt)} →</button>
            </div>
          </div>
        `;
      }
      return `
        <div class="wcard" style="display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
            ${logoHtml}
            <div>
              <strong style="font-size:15px">${esc(badge)} · ${esc(name)}</strong>
              ${desc ? `<div style="font-size:13px;color:var(--ink-2);max-width:520px;margin-top:2px">${esc(desc)}</div>` : ''}
            </div>
          </div>
          <div style="display:flex;gap:14px;align-items:center">
            ${siteHref ? `<a style="font-size:13.5px;font-weight:600;color:var(--ink-2)" href="${esc(siteHref)}" target="_blank" rel="noopener noreferrer">${esc(host)} ↗</a>` : ''}
            <button type="button" style="font-size:13.5px;font-weight:600;color:var(--ember)" data-open-sponsor>${esc(applyTxt)} →</button>
          </div>
        </div>
      `;
    };

    const renderEmpty = (dark) => {
      const title = t().sponsors?.applyCardTitle || (isEn() ? 'Partner with hsocial' : '加入生态共建席位');
      const desc = (!isEn() && state.sponsorTeaser) || t().sponsors?.applyCardSub || '';
      if (dark) {
        return `
          <div style="background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.1);border-radius:18px;padding:20px 24px;display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap">
            <div>
              <strong style="font-size:14.5px;color:#ffffff">${esc(title)}</strong>
              <div style="font-size:13px;color:var(--d-ink-2);max-width:540px;margin-top:2px">${esc(desc)}</div>
            </div>
            <button type="button" style="font-size:13px;font-weight:600;color:#ff8547" data-open-sponsor>${esc(applyTxt)} →</button>
          </div>
        `;
      }
      return `
        <div class="wcard" style="display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap">
          <div>
            <strong style="font-size:15px">${esc(title)}</strong>
            <div style="font-size:13px;color:var(--ink-2);max-width:520px;margin-top:2px">${esc(desc)}</div>
          </div>
          <button type="button" style="font-size:13.5px;font-weight:600;color:var(--ember)" data-open-sponsor>${esc(applyTxt)} →</button>
        </div>
      `;
    };

    const homeMount = $('#sponsors-mount');
    if (homeMount) {
      homeMount.innerHTML = sponsors.length
        ? `<div style="display:grid;gap:12px">${sponsors.map((sp) => renderRow(sp, true)).join('')}</div>`
        : renderEmpty(true);
    }

    const clMount = $('#cl-sponsor-bar');
    if (clMount) {
      clMount.className = '';
      clMount.style.marginTop = '30px';
      clMount.innerHTML = sponsors.length
        ? `<div style="display:grid;gap:12px">${sponsors.map((sp) => renderRow(sp, false)).join('')}</div>`
        : renderEmpty(false);
    }

    // Keep footer premier partner link synced with live sponsor[0]
    const first = sponsors[0];
    $$('[data-partner-footer-link]').forEach((el) => {
      if (first && safeUrl(first.websiteUrl)) {
        el.href = safeUrl(first.websiteUrl);
        const badge = isEn() ? first.enBadge || 'Premier Partner' : first.badge || '首席伙伴';
        el.textContent = `${first.name}（${badge}）`;
        el.parentElement && (el.parentElement.hidden = false);
      } else if (state.sponsorsHydrated) {
        el.parentElement && (el.parentElement.hidden = true);
      }
    });
  }

  function renderGithubLive() {
    const ghUrl = `https://github.com/${state.repo}`;
    $$('[data-github-link]').forEach((el) => { el.href = ghUrl; });
    $$('[data-repo-path]').forEach((el) => { el.href = `${ghUrl}${el.dataset.repoPath || ''}`; });
    const stars = Number(state.github?.stars || 0);
    $$('[data-gh-stars]').forEach((el) => {
      el.textContent = stars > 0 ? `★ ${stars}` : '';
    });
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
    const tabsHost = $('#mkt-tabs');
    const liveBadge = $('#mkt-live-badge');

    // Strictly show ONLY hsocial first-party official extensions
    const officialAll = (Array.isArray(state.marketplace) ? state.marketplace : []).filter(isOfficialItem);
    const pluginCount = officialAll.filter((it) => it.kind === 'plugin').length;
    const mcpCount = officialAll.filter((it) => it.kind === 'mcp').length;
    const hasBothKinds = pluginCount > 0 && mcpCount > 0;
    if (!hasBothKinds && state.mktFilter !== 'all') state.mktFilter = 'all';

    if (liveBadge) {
      const tpl = m.liveSynced || (isEn() ? 'Live from Official Registry · {n} official extension(s)' : '实时同步自官方市场 · 共 {n} 项官方扩展');
      liveBadge.innerHTML = `<span class="ember-dot" style="width:7px;height:7px"></span><span>${esc(tpl.replace('{n}', String(officialAll.length)))}</span>`;
    }

    if (tabsHost) {
      const tabs = [{ id: 'all', label: `${m.tabs[0]?.label || (isEn() ? 'All Official' : '全部官方')} (${officialAll.length})` }];
      if (hasBothKinds) {
        tabs.push({ id: 'plugin', label: `${m.tabs[1]?.label || (isEn() ? 'Platform Plugins' : '官方平台插件')} (${pluginCount})` });
        tabs.push({ id: 'mcp', label: `${m.tabs[2]?.label || (isEn() ? 'Official MCP' : '官方 MCP')} (${mcpCount})` });
      }
      tabsHost.innerHTML = tabs
        .map((tb) => `<button type="button" class="mkt-tab" data-mkt-tab="${esc(tb.id)}" aria-pressed="${String(tb.id === state.mktFilter)}">${esc(tb.label)}</button>`)
        .join('');
    }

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
    const list = officialAll.filter((it) => {
      if (state.mktFilter !== 'all' && it.kind !== state.mktFilter) return false;
      if (!q) return true;
      const tagsStr = Array.isArray(it.tags) ? it.tags.join(' ') : '';
      const hay = `${it.id} ${it.name} ${it.enName || ''} ${it.description || ''} ${it.enDescription || ''} ${tagsStr}`.toLowerCase();
      return hay.includes(q);
    });

    const glyph = (it) => {
      const customIcon = safeUrl(it.icon);
      if (customIcon) {
        return `<img src="${esc(customIcon)}" alt="" style="width:24px;height:24px;border-radius:6px;object-fit:contain" />`;
      }
      const id = String(it.id || '').toLowerCase();
      const presets = {
        x: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>',
        youtube: '<svg width="22" height="22" viewBox="0 0 24 24" fill="#ef4444"><path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31.4 31.4 0 0 0 0 12a31.4 31.4 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1c.5-1.9.5-5.8.5-5.8s0-3.9-.5-5.8zM9.6 15.6V8.4l6.3 3.6-6.3 3.6z"/></svg>',
        tiktok: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-2.88 2.5 2.89 2.89 0 0 1-2.89-2.89 2.89 2.89 0 0 1 2.89-2.89c.28 0 .54.04.79.1v-3.5a6.37 6.37 0 0 0-.79-.05A6.34 6.34 0 0 0 3.15 15a6.34 6.34 0 0 0 6.34 6.34 6.34 6.34 0 0 0 6.34-6.34V8.87a8.16 8.16 0 0 0 4.76 1.52v-3.4a4.85 4.85 0 0 1-1-.3z"/></svg>',
        bilibili: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#00a1d6" stroke-width="1.9"><rect x="3" y="6.5" width="18" height="12.5" rx="3.2"/><path d="M8.5 3.5L11 6.5M15.5 3.5L13 6.5M9 12v2M15 12v2" stroke-linecap="round"/></svg>',
      };
      if (presets[id]) return presets[id];
      const letter = esc(String(it.enName || it.name || it.id || 'H').trim().charAt(0).toUpperCase());
      return `<span class="mono" style="font-weight:800;color:var(--ember)">${letter}</span>`;
    };

    if (list.length === 0) {
      grid.innerHTML = `<div class="wcard center" style="grid-column:1/-1;padding:44px;color:var(--ink-3)">${esc(m.empty)}</div>`;
    } else {
      const officialLbl = m.officialBadge || (isEn() ? 'hsocial Official' : 'hsocial 官方');
      grid.innerHTML = list
        .map((it) => {
          const isPlugin = it.kind === 'plugin';
          const on = Boolean(state.loadedPlugins[it.id]);
          const name = isEn() ? it.enName || it.name : it.name;
          const desc = isEn() ? it.enDescription || it.description : it.description;
          const btnTxt = on ? (isEn() ? '✓ Loaded' : '✓ 已热加载') : isEn() ? 'Try load' : '安装预览';
          const sizeTxt = formatBytes(it.size);
          const metaParts = [it.id];
          if (sizeTxt) metaParts.push(sizeTxt);
          if (it.sha256) metaParts.push('SHA-256');
          if (Number(it.installs) > 0) metaParts.push(`${Number(it.installs)} ${m.installsUnit || ''}`.trim());
          return `
            <article class="mkt-card">
              <div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px">
                  <div style="display:flex;align-items:center;gap:12px">
                    <span class="mkt-ic">${glyph(it)}</span>
                    <div>
                      <strong style="font-size:16px;display:block">${esc(name)}</strong>
                      <span class="mono" style="font-size:12px;color:var(--ink-3)">v${esc(it.version)} · ${esc(isPlugin ? m.pluginBadge : m.mcpBadge)}</span>
                    </div>
                  </div>
                  <span class="mono" style="font-size:11px;padding:3px 9px;border-radius:99px;background:var(--ember-soft);color:var(--ember);font-weight:600;white-space:nowrap">${esc(officialLbl)}</span>
                </div>
                <p style="margin:0;font-size:13.5px;color:var(--ink-2)">${esc(desc)}</p>
              </div>
              <div style="display:flex;justify-content:space-between;align-items:center;gap:10px">
                <span class="mono" style="font-size:11.5px;color:var(--ink-3)">${esc(metaParts.join(' · '))}</span>
                <button type="button" class="plug-btn" data-toggle-plug="${esc(it.id)}" aria-pressed="${String(on)}">${btnTxt}</button>
              </div>
            </article>
          `;
        })
        .join('');
    }

    const pre = $('#mkt-term-pre');
    if (pre) {
      const validIds = new Set(officialAll.map((it) => it.id));
      const loaded = Object.entries(state.loadedPlugins)
        .filter(([k, v]) => v && validIds.has(k))
        .map(([k]) => k);
      const summary = isEn()
        ? `# ${loaded.length} official plugin(s) previewed in ~/.hsocial/plugins/: ${loaded.join(', ') || 'none'}`
        : `# 已在上方模拟热加载 ${loaded.length} 个官方插件至 ~/.hsocial/plugins/: ${loaded.join(', ') || '无'}`;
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

    const relDateEl = $('#dl-release-date');
    if (relDateEl) relDateEl.textContent = state.releaseDate ? ` · ${state.releaseDate}` : '';

    const macMetaEl = $('#dl-mac-meta');
    const macArt = state.artifacts['darwin-arm64'];
    if (macMetaEl) {
      const sz = formatBytes(macArt?.size);
      const parts = [`v${state.version}`];
      if (sz) parts.push(sz);
      if (macArt?.sha256) parts.push('SHA-256');
      macMetaEl.textContent = parts.join(' · ');
    }

    const winMetaEl = $('#dl-win-meta');
    const winArt = state.artifacts['win32-x64'];
    if (winMetaEl) {
      const sz = formatBytes(winArt?.size);
      const parts = [`v${state.version}`];
      if (sz) parts.push(sz);
      if (winArt?.sha256) parts.push('SHA-256');
      winMetaEl.textContent = parts.join(' · ');
    }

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
    renderGithubLive();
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

  // Live Official Portal Hydration (/api/public/bootstrap, /api/marketplace/catalog?origin=hsocial & /api/releases/changelog)
  async function hydrateLivePortal() {
    if (!isLiveOrigin) return;
    try {
      const bootUrl = campaignSrc ? `/api/public/bootstrap?s=${encodeURIComponent(campaignSrc)}` : '/api/public/bootstrap';
      const fetches = [fetch(bootUrl).then((r) => (r.ok ? r.json() : null))];
      const catIdx = PAGE === 'marketplace' ? fetches.push(fetch('/api/marketplace/catalog?origin=hsocial').then((r) => (r.ok ? r.json() : null))) - 1 : -1;
      const clIdx = PAGE === 'changelog' ? fetches.push(fetch('/api/releases/changelog').then((r) => (r.ok ? r.json() : null))) - 1 : -1;

      const settled = await Promise.allSettled(fetches);
      const bootRes = settled[0];
      const catRes = catIdx >= 0 ? settled[catIdx] : null;
      const clRes = clIdx >= 0 ? settled[clIdx] : null;

      let liveReleases = null;

      if (bootRes.status === 'fulfilled' && bootRes.value?.ok && bootRes.value.data) {
        const b = bootRes.value.data;
        if (b.site?.githubRepo) state.repo = String(b.site.githubRepo).trim();
        if (b.site?.sponsorContactEmail) state.sponsorEmail = b.site.sponsorContactEmail;
        if (b.site?.sponsorTeaser) state.sponsorTeaser = String(b.site.sponsorTeaser).trim();
        if (b.site) {
          state.announcement = {
            enabled: Boolean(b.site.announcementEnabled),
            text: String(b.site.announcementText || '').trim(),
          };
        }
        if (b.github && typeof b.github === 'object') {
          state.github = b.github;
        }
        if (Array.isArray(b.sponsors)) {
          state.sponsors = b.sponsors;
          state.sponsorsHydrated = true;
        }
        if (b.latestRelease?.version) {
          state.version = String(b.latestRelease.version).replace(/^v/, '');
          state.releaseDate = formatDate(b.latestRelease.pubDate);
          state.artifacts = b.latestRelease.artifacts || {};
        }
        if (Array.isArray(b.releases) && b.releases.length > 0) {
          liveReleases = b.releases;
        }
      }

      if (clRes && clRes.status === 'fulfilled' && clRes.value?.ok) {
        const fullRels = clRes.value.releases || clRes.value.data?.releases;
        if (Array.isArray(fullRels) && fullRels.length > 0) {
          liveReleases = fullRels;
        }
      }

      if (Array.isArray(liveReleases) && liveReleases.length > 0) {
        const curated = new Map((Array.isArray(DATA.defaultChangelog) ? DATA.defaultChangelog : []).map((e) => [String(e.version), e]));
        state.changelog = liveReleases.map((r) => {
          const ver = String(r.version || '').replace(/^v/, '');
          const liveDate = formatDate(r.pubDate);
          const preset = curated.get(ver);
          if (preset) return { ...preset, date: liveDate || preset.date };
          const parsedItems = parseReleaseNoteBullets(r.notes);
          return {
            version: ver,
            date: liveDate,
            title: `Release v${ver}`,
            enTitle: `Release v${ver}`,
            summary: '',
            items: parsedItems,
            enItems: parsedItems,
          };
        });
        if (!state.releaseDate && state.changelog[0]?.date) {
          state.releaseDate = state.changelog[0].date;
        }
      }

      if (catRes && catRes.status === 'fulfilled' && catRes.value?.ok && Array.isArray(catRes.value.items)) {
        const officialLive = catRes.value.items.filter(isOfficialItem);
        state.marketplace = officialLive;
        state.marketplaceHydrated = true;
        for (const it of officialLive) {
          if (state.loadedPlugins[it.id] === undefined) state.loadedPlugins[it.id] = true;
        }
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
