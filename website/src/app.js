(() => {
  const DATA = window.__HSOCIAL_SITE__ || {};
  const d = document;
  const $ = (sel, root = d) => root.querySelector(sel);
  const $$ = (sel, root = d) => [...root.querySelectorAll(sel)];
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // Enable progressive enhancement animations (falling orbs & scroll reveal)
  d.documentElement.classList.add('js');

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const safeUrl = (raw) => {
    try {
      const u = new URL(String(raw || ''));
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
    } catch {
      return '';
    }
  };

  // Safe inline Markdown renderer for release notes (HTML-escaped first; only https/http links allowed).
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

  let theme = (() => {
    try {
      const saved = localStorage.getItem('hsocial_theme');
      if (saved === 'dark' || saved === 'light') return saved;
    } catch {}
    return 'light';
  })();

  let permIdx = 1;
  let mktFilter = 'all';
  let mktQuery = '';
  let stageTab = 'real';
  let clFilter = 'all';
  let filmUserPaused = false;
  let isoPaused = false;
  let isoProgress = 0; // 0..4 (4 interactive 3D stations)

  const state = {
    version: DATA.version || '0.7.1',
    repo: DATA.repo || 'honestTai/hsocial',
    sponsorEmail: DATA.sponsorEmail || 'sponsor@hsocial.app',
    sponsors: Array.isArray(DATA.defaultSponsors) ? DATA.defaultSponsors.slice() : [],
    sponsorChannels: [],
    announcement: { enabled: false, text: '' },
    marketplace: Array.isArray(DATA.defaultMarketplace) ? DATA.defaultMarketplace.slice() : [],
    changelog: Array.isArray(DATA.defaultChangelog) ? DATA.defaultChangelog.slice() : [],
    github: DATA.github || { stars: null, forks: null, latestTag: '0.7.1', commits: 0, days: [] },
    artifacts: {},
  };

  const t = () => DATA[lang] || DATA.zh;

  function applyTheme(next) {
    theme = next === 'dark' ? 'dark' : 'light';
    d.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('hsocial_theme', theme);
    } catch {}
    $$('[data-theme-btn]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.themeBtn === theme));
    });
  }

  function detectPlatform() {
    const ua = navigator.userAgent || '';
    const plat = navigator.platform || '';
    if (/Windows/i.test(ua)) return 'win';
    if (/Linux/i.test(ua) && !/Android/i.test(ua)) return 'linux';
    if (/Mac/i.test(ua) || /Mac/i.test(plat)) return 'mac-arm';
    return 'mac-arm';
  }

  function getPath(obj, path) {
    return path.split('.').reduce((acc, k) => (acc && acc[k] !== undefined ? acc[k] : undefined), obj);
  }

  function updateFilmControls() {
    const vid = $('#hero-film-video');
    const pp = $('#film-pp');
    const mute = $('#film-mute');
    const fs = $('#film-fs');
    if (pp && vid) {
      const paused = filmUserPaused || vid.paused;
      pp.textContent = paused ? `▶ ${t().stage.play}` : `❚❚ ${t().stage.pause}`;
      pp.setAttribute('aria-pressed', String(paused));
    }
    if (mute && vid) {
      mute.textContent = vid.muted ? `🔊 ${t().stage.filmSoundOn}` : `🔇 ${t().stage.filmMute}`;
      mute.classList.toggle('sound-cta', vid.muted);
      mute.setAttribute('aria-pressed', String(!vid.muted));
    }
    if (fs) {
      fs.textContent = `⛶ ${t().stage.filmFs}`;
    }
  }

  function updateIsoButtonLabel() {
    const pp = $('#reel-pp');
    if (!pp) return;
    pp.textContent = isoPaused ? t().stage.play : t().stage.pause;
    pp.setAttribute('aria-pressed', String(isoPaused));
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

  function renderTextBindings() {
    const dict = t();
    d.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
    d.title = dict.metaTitle;
    const metaDesc = $('meta[name="description"]');
    if (metaDesc) metaDesc.setAttribute('content', dict.metaDesc);

    $$('[data-i18n]').forEach((el) => {
      const val = getPath(dict, el.dataset.i18n);
      if (typeof val === 'string') el.textContent = val;
    });
    $$('[data-i18n-ph]').forEach((el) => {
      const val = getPath(dict, el.dataset.i18nPh);
      if (typeof val === 'string') el.setAttribute('placeholder', val);
    });

    // Hero primary CTA & Cinema Dock Download CTA adapted to visitor OS
    const os = detectPlatform();
    const ctaText = $('#hero-cta-label');
    const ctaSub = $('#hero-cta-sub');
    const ctaBtn = $('#hero-cta-btn');
    const cinemaDl = $('#cinema-dl-btn');
    let dlLabel = dict.hero.ctaPrimary;
    let dlHref = safeUrl(state.artifacts['darwin-arm64']?.installerUrl) || '#download';
    let dlSub = dict.hero.ctaSubMacArm;
    if (os === 'win') {
      dlLabel = lang === 'en' ? 'Download for Windows' : '下载 Windows 版';
      dlSub = dict.hero.ctaSubWin;
      dlHref = safeUrl(state.artifacts['win32-x64']?.installerUrl) || '#download';
    } else if (os === 'linux') {
      dlLabel = lang === 'en' ? 'Deploy Linux Node' : '部署 Linux 无头节点';
      dlSub = dict.hero.ctaSubLinux;
      dlHref = '#download';
    }
    if (ctaText && ctaSub && ctaBtn) {
      ctaText.textContent = dlLabel;
      ctaSub.textContent = dlSub;
      ctaBtn.href = dlHref;
    }
    if (cinemaDl) {
      cinemaDl.textContent = `↓ ${dlLabel}`;
      cinemaDl.href = dlHref;
    }

    // Hero platform strip
    const strip = $('#plat-strip');
    if (strip) {
      strip.innerHTML = dict.hero.platforms
        .map((p, idx) => `${idx > 0 ? '<i class="dot" aria-hidden="true"></i>' : ''}<span>${esc(p)}</span>`)
        .join('');
    }

    // Stage tabs
    $$('[data-stage-tab]').forEach((btn, i) => {
      const item = dict.stage.tabs[i];
      if (item) btn.textContent = item.label;
    });

    // Film 5-beat chapter labels
    $$('[data-film-beat]').forEach((btn, i) => {
      const beat = dict.stage.filmBeats?.[i];
      const lbl = $('[data-beat-name]', btn);
      if (beat && lbl) lbl.textContent = beat.name;
    });
    updateFilmControls();

    // Interactive 3D pipeline nodes & 4-step labels
    $$('[data-iso-node]').forEach((node, i) => {
      const info = dict.stage.isoNodes?.[i];
      if (!info) return;
      const h = $('h4', node);
      const s = $('.iso-sub', node);
      if (h) h.textContent = info.title;
      if (s) s.textContent = info.sub;
    });
    $$('[data-reel-step]').forEach((btn, i) => {
      const step = dict.stage.steps?.[i];
      if (!step) return;
      const b = $('b', btn);
      const sm = $('small', btn);
      if (b) b.textContent = step.name;
      if (sm) sm.textContent = step.text;
    });
    updateIsoButtonLabel();

    // 3-Scene Interactive 3D Diorama Workflow Gallery
    if (dict.reels?.cards) {
      dict.reels.cards.forEach((sc) => {
        const el = $(`[data-scene="${sc.id}"]`);
        if (!el) return;
        const tag = $('.scene-tag', el);
        const h = $('h3', el);
        const q = $('.scene-quote', el);
        const p = $('p', el);
        if (tag) tag.textContent = sc.tag;
        if (h) h.textContent = sc.title;
        if (q) q.textContent = sc.prompt;
        if (p) p.textContent = sc.desc;
      });
    }

    // Feature bento copy
    dict.features.cards.forEach((c) => {
      const el = $(`[data-feat="${c.id}"]`);
      if (!el) return;
      const b = $('.b-badge', el);
      const h = $('h3', el);
      const p = $('p', el);
      if (b) b.textContent = c.badge;
      if (h) h.textContent = c.title;
      if (p) p.textContent = c.desc;
    });

    // Security pillars
    dict.security.pillars.forEach((pl, i) => {
      const el = $(`[data-pillar="${i}"]`);
      if (!el) return;
      $('h3', el).textContent = pl.title;
      $('p', el).textContent = pl.desc;
    });

    // Marketplace tabs
    $$('[data-mkt-tab]').forEach((btn, i) => {
      const item = dict.marketplace.tabs[i];
      if (item) btn.textContent = item.label;
    });

    // Modal tier select options
    const tierSel = $('#sp-tier');
    if (tierSel) {
      const cur = tierSel.value || 'company';
      tierSel.innerHTML = dict.modal.tiers
        .map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`)
        .join('');
      tierSel.value = cur;
    }

    // Version pills & download links
    $$('[data-ver-text]').forEach((el) => {
      el.textContent = `v${state.version}`;
    });
    const relFallback = `https://github.com/${state.repo}/releases/latest`;
    const macArm = $('#dl-mac-arm');
    const macIntel = $('#dl-mac-intel');
    const winExe = $('#dl-win-exe');
    if (macArm) macArm.href = safeUrl(state.artifacts['darwin-arm64']?.installerUrl) || relFallback;
    if (macIntel) {
      const intelUrl = safeUrl(state.artifacts['darwin-x64']?.installerUrl);
      macIntel.href = intelUrl || `https://github.com/${state.repo}#-quick-start`;
    }
    if (winExe) winExe.href = safeUrl(state.artifacts['win32-x64']?.installerUrl) || relFallback;
    const iosTf = $('#dl-ios-tf');
    if (iosTf && DATA.iosTestFlightUrl) iosTf.href = safeUrl(DATA.iosTestFlightUrl) || iosTf.href;

    renderAnnouncement();
    renderPermissions();
    renderSponsors();
    renderMarketplace();
    renderGithub();
    renderChangelog();
    renderFaq();
  }

  function renderPermissions() {
    const dict = t().security;
    const matrix = [
      ['yes', 'yes', 'yes'],
      ['no', 'yes', 'yes'],
      ['no', 'extra', 'extra'],
      ['no', 'extra', 'extra'],
      ['no', 'no', 'yes'],
    ];
    const dial = $('#orb-dial');
    if (dial) dial.style.setProperty('--i', String(permIdx));
    $$('[data-perm-btn]').forEach((btn, i) => {
      btn.textContent = dict.levels[i].name;
      btn.setAttribute('aria-pressed', String(i === permIdx));
    });
    const descEl = $('#perm-desc');
    if (descEl) descEl.textContent = dict.levels[permIdx].desc;
    const grid = $('#perm-grid');
    if (grid) {
      grid.innerHTML = dict.rows
        .map((label, rIdx) => {
          const code = matrix[rIdx][permIdx];
          return `<div class="perm-item" data-s="${code}"><div>${esc(label)}</div><div class="st">${esc(dict[code])}</div></div>`;
        })
        .join('');
    }
  }

  function renderSponsors() {
    const dict = t().sponsors;
    const grid = $('#sp-grid');
    if (!grid) return;
    const palette = ['#0B3B2E', '#1E3A8A', '#4C1D95', '#9A3412', '#1F2937'];
    const defaultPremier = (DATA.defaultSponsors || [])[0] || {};
    const cards = state.sponsors.map((sp, i) => {
      const href = safeUrl(sp.websiteUrl) || '#sponsor';
      const isPremier = sp.tier === 'platinum';
      const isDefaultHrouter = String(sp.name || '').toLowerCase() === 'hrouter';
      const badge =
        lang === 'en'
          ? sp.enBadge || (isDefaultHrouter ? defaultPremier.enBadge : '') || sp.badge || (isPremier ? 'Premier Partner' : 'Partner')
          : sp.badge || (isPremier ? '首席生态伙伴' : '生态伙伴');
      const tagline =
        lang === 'en'
          ? sp.enTagline || (isDefaultHrouter ? defaultPremier.enTagline : '') || sp.tagline || ''
          : sp.tagline || '';
      const perks =
        lang === 'en'
          ? sp.enPerks || (isDefaultHrouter ? defaultPremier.enPerks : []) || []
          : sp.perks || (isDefaultHrouter ? defaultPremier.perks : []) || [];
      const host = (() => {
        try {
          return href.startsWith('http') ? new URL(href).hostname.replace(/^www\./, '') : '';
        } catch {
          return '';
        }
      })();
      const logoUrl = safeUrl(sp.logoUrl);
      const letter = esc((sp.logoLetter || sp.name || 'S').slice(0, 1).toUpperCase());
      const bg = sp.logoColor || palette[i % palette.length];
      const ico = logoUrl
        ? `<div class="sp-ico" style="background:${bg}"><img src="${esc(logoUrl)}" alt="${esc(sp.name)}" loading="lazy" /></div>`
        : `<div class="sp-ico" style="background:${bg}">${letter}</div>`;
      return `<a class="sp-card${isPremier ? ' premier' : ''}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">
        <div class="sp-head">
          ${ico}
          <div class="sp-title-col">
            <div class="sp-top">
              <span class="sp-name">${esc(sp.name)}</span>
              <span class="sp-tag${isPremier ? ' gold' : ''}">${esc(badge)}</span>
            </div>
            ${host ? `<div class="sp-domain">${esc(host)}</div>` : ''}
          </div>
        </div>
        <div class="sp-desc">${esc(tagline)}</div>
        <div class="sp-bottom">
          <div class="sp-perks">${perks.map((pk) => `<span class="sp-perk">${esc(pk)}</span>`).join('')}</div>
          <span class="sp-cta-pill">${esc(dict.visitCta || (lang === 'en' ? 'Visit' : '访问官网'))} ↗</span>
        </div>
      </a>`;
    });

    const tiers = Array.isArray(dict.applyTiers) ? dict.applyTiers : [];
    cards.push(`<button type="button" class="sp-card apply-card" data-open-sponsor>
      <div class="sp-head">
        <div class="sp-ico">+</div>
        <div class="sp-title-col">
          <div class="sp-top">
            <span class="sp-name">${esc(dict.applyCardTitle)}</span>
          </div>
          <div class="sp-domain">${esc(state.sponsorEmail)}</div>
        </div>
      </div>
      <div class="sp-desc">${esc(dict.applyCardSub)}</div>
      <div class="sp-bottom">
        <div class="sp-perks">${tiers.map((tier) => `<span class="sp-perk">${esc(tier)}</span>`).join('')}</div>
        <span class="sp-cta-pill">${esc(dict.applyCta)} →</span>
      </div>
    </button>`);

    grid.innerHTML = cards.join('');
    $$('[data-open-sponsor]', grid).forEach((btn) => btn.addEventListener('click', openSponsorModal));

    // Optional live sponsor channels from Admin Console
    const chBox = $('#sp-channels');
    if (chBox) {
      const enabledChannels = state.sponsorChannels.filter((c) => c.enabled && safeUrl(c.url));
      if (enabledChannels.length) {
        chBox.hidden = false;
        chBox.innerHTML = enabledChannels
          .map(
            (c) =>
              `<a class="icon-pill" href="${esc(safeUrl(c.url))}" target="_blank" rel="noopener noreferrer">${esc(c.name)} ↗</a>`
          )
          .join('');
      } else {
        chBox.hidden = true;
      }
    }

    $$('[data-sponsor-email]').forEach((el) => {
      el.textContent = state.sponsorEmail;
      if (el.tagName === 'A') el.setAttribute('href', `mailto:${state.sponsorEmail}`);
    });
  }

  function renderMarketplace() {
    const dict = t().marketplace;
    const grid = $('#mkt-grid');
    if (!grid) return;
    $$('[data-mkt-tab]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mktTab === mktFilter)));
    const q = mktQuery.trim().toLowerCase();
    const items = state.marketplace.filter((it) => {
      if (mktFilter !== 'all' && it.kind !== mktFilter) return false;
      if (!q) return true;
      const hay = `${it.id} ${it.name} ${it.enName || ''} ${it.description} ${it.enDescription || ''} ${(it.tags || []).join(' ')}`.toLowerCase();
      return hay.includes(q);
    });
    if (!items.length) {
      grid.innerHTML = `<div class="mkt-empty">${esc(dict.empty)}</div>`;
      return;
    }
    grid.innerHTML = items
      .map((it) => {
        const name = lang === 'en' ? it.enName || it.name : it.name;
        const desc = lang === 'en' ? it.enDescription || it.description : it.description;
        const author = lang === 'en' ? it.enAuthor || it.author || 'hsocial' : it.author || 'hsocial';
        const isPlugin = it.kind === 'plugin';
        const installs = Number(it.installs || 0);
        return `<article class="mkt-card">
          <div class="mkt-top">
            <h3>${esc(name)}</h3>
            <span class="pill-mini ${isPlugin ? '' : 'pill-blue'}">${esc(isPlugin ? dict.pluginBadge : dict.mcpBadge)}</span>
          </div>
          <p>${esc(desc)}</p>
          <div class="mkt-meta">
            <span>${esc(author)} · <span class="mono">v${esc(it.version || '1.0.0')}</span></span>
            <span>${installs > 0 ? `${installs.toLocaleString()} ${esc(dict.installsUnit)}` : `<span class="mono">${esc(it.id)}</span>`}</span>
          </div>
        </article>`;
      })
      .join('');
  }

  function renderGithub() {
    const gh = state.github || {};
    const starText = gh.stars != null && Number(gh.stars) > 0 ? Number(gh.stars).toLocaleString() : '—';
    const forkText = gh.forks != null && Number(gh.forks) > 0 ? Number(gh.forks).toLocaleString() : '—';
    const relText = `v${String(gh.latestTag || state.version).replace(/^v/, '')}`;
    const commitsText = Number(gh.commits || 0) > 0 ? String(gh.commits) : '14d';

    const navStar = $('#nav-star-val');
    if (navStar) navStar.textContent = gh.stars != null && Number(gh.stars) > 0 ? Number(gh.stars).toLocaleString() : 'GitHub';
    const set = (id, val) => {
      const el = $(id);
      if (el) el.textContent = val;
    };
    set('#gh-stars', starText);
    set('#gh-forks', forkText);
    set('#gh-release', relText);
    set('#gh-commits', commitsText);

    const pile = $('#gh-orb-pile');
    if (pile) {
      const days = Array.isArray(gh.days) && gh.days.length ? gh.days : [];
      const max = Math.max(1, ...days.map((x) => Number(x[1] || 0)));
      const maxStack = 8;
      pile.innerHTML = days
        .map(([day, count], colIdx) => {
          const n = Number(count || 0);
          const orbs = n <= 0 ? 0 : max <= maxStack ? n : Math.max(1, Math.round((n / max) * maxStack));
          const label = String(day).slice(-2);
          let dots = '';
          for (let y = 0; y < orbs; y++) {
            const delay = colIdx * 38 + y * 44;
            dots += `<i style="--w:${delay}ms" aria-hidden="true"></i>`;
          }
          return `<li title="${esc(day)}: ${n} commits"><span>${esc(label)}</span>${dots}</li>`;
        })
        .join('');
    }
  }

  function renderChangelog() {
    const list = $('#cl-list');
    const filters = $('#tl-filters');
    if (!list) return;
    const dict = t().changelog || {};
    const allEntries = state.changelog.slice(0, 12);
    if (clFilter !== 'all' && !allEntries.some((e) => e.version === clFilter)) {
      clFilter = 'all';
    }

    if (filters) {
      const pills = [
        `<button type="button" data-cl-filter="all" aria-pressed="${clFilter === 'all'}">${esc(dict.allVersions || (lang === 'en' ? 'All Versions' : '全部版本'))}</button>`,
        ...allEntries.map(
          (entry) =>
            `<button type="button" data-cl-filter="${esc(entry.version)}" aria-pressed="${clFilter === entry.version}">v${esc(entry.version)}</button>`
        ),
      ];
      filters.innerHTML = pills.join('');
      $$('[data-cl-filter]', filters).forEach((btn) => {
        btn.addEventListener('click', () => {
          clFilter = btn.dataset.clFilter || 'all';
          renderChangelog();
        });
      });
    }

    const latestVer = allEntries[0]?.version;
    const visible = clFilter === 'all' ? allEntries : allEntries.filter((e) => e.version === clFilter);
    list.innerHTML = visible
      .map((entry) => {
        const isLatest = entry.version === latestVer;
        const title =
          lang === 'en' ? entry.enTitle || entry.title || `Release v${entry.version}` : entry.title || `版本 v${entry.version}`;
        const summary = lang === 'en' ? entry.enSummary || entry.summary || '' : entry.summary || '';
        const items = (lang === 'en' ? entry.enItems || entry.items : entry.items) || [];
        return `<article class="tl-entry${isLatest ? ' latest' : ''}">
          <span class="tl-node" aria-hidden="true"></span>
          <div class="tl-top">
            <div class="tl-ver-wrap">
              <span class="tl-ver">v${esc(entry.version)}</span>
              ${isLatest ? '<span class="pill-mini">Latest</span>' : ''}
            </div>
            ${entry.date ? `<span class="tl-date">${esc(entry.date)}</span>` : ''}
          </div>
          <h4>${esc(title)}</h4>
          ${summary ? `<p class="cl-sum">${esc(summary)}</p>` : ''}
          ${items.length ? `<ul class="cl-bullets">${items.map((it) => `<li>${renderInlineMd(it)}</li>`).join('')}</ul>` : ''}
        </article>`;
      })
      .join('');
  }

  function openChangelogModal() {
    const bg = $('#changelog-modal');
    if (!bg) return;
    bg.hidden = false;
    d.body.style.overflow = 'hidden';
    renderChangelog();
    const closeBtn = $('#cl-modal-close');
    if (closeBtn) setTimeout(() => closeBtn.focus(), 40);
  }

  function closeChangelogModal() {
    const bg = $('#changelog-modal');
    if (bg) bg.hidden = true;
    const spBg = $('#sponsor-modal');
    if (!spBg || spBg.hidden) d.body.style.overflow = '';
  }

  function renderFaq() {
    const list = $('#faq-list');
    if (!list) return;
    list.innerHTML = t().faq.items
      .map((it) => `<article class="faq-item"><h3>${esc(it.q)}</h3><p>${esc(it.a)}</p></article>`)
      .join('');
  }

  function switchStage(id) {
    stageTab = id;
    $$('[data-stage-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.stageTab === id)));
    $$('[data-stage-panel]').forEach((p) => {
      p.hidden = p.dataset.stagePanel !== id;
    });
  }

  // Full-Screen 4K 60fps Opening Cinema Hero — instant autoplay + 5-beat chapter dock + sound/pause/fullscreen
  function initHeroFilm() {
    const vid = $('#hero-film-video');
    const beats = $$('[data-film-beat]');
    const pp = $('#film-pp');
    const mute = $('#film-mute');
    const fs = $('#film-fs');
    if (!vid) return;

    const marks = [0, 3.0, 6.8, 10.8, 13.6, 16.0];
    let inViewport = true;
    vid.muted = true;
    vid.defaultMuted = true;
    vid.playsInline = true;
    vid.loop = true;
    vid.autoplay = true;

    const tryAutoPlay = () => {
      if (filmUserPaused || !inViewport) return;
      if (!vid.dataset.userUnmuted) vid.muted = true;
      const p = vid.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    };

    const progFill = $('#cinema-prog-fill');
    function syncBeats() {
      const dur = vid.duration && Number.isFinite(vid.duration) ? vid.duration : 16;
      const scale = dur / 16;
      const cur = vid.currentTime || 0;
      if (progFill) {
        progFill.style.width = `${Math.max(0, Math.min(100, (cur / Math.max(0.1, dur)) * 100)).toFixed(2)}%`;
      }
      beats.forEach((btn, i) => {
        const a = marks[i] * scale;
        const b = marks[i + 1] * scale;
        const p = Math.max(0, Math.min(1, (cur - a) / Math.max(0.01, b - a)));
        btn.style.setProperty('--p', p.toFixed(3));
        btn.setAttribute('aria-pressed', String(cur >= a && cur < b));
      });
    }

    function tick() {
      if (inViewport) syncBeats();
      requestAnimationFrame(tick);
    }

    beats.forEach((btn, i) => {
      btn.addEventListener('click', () => {
        const dur = vid.duration && Number.isFinite(vid.duration) ? vid.duration : 16;
        vid.currentTime = marks[i] * (dur / 16) + 0.03;
        filmUserPaused = false;
        vid.play().catch(() => {});
        syncBeats();
        updateFilmControls();
      });
    });

    if (pp) {
      pp.addEventListener('click', () => {
        if (vid.paused) {
          filmUserPaused = false;
          vid.play().catch(() => {});
        } else {
          filmUserPaused = true;
          vid.pause();
        }
        updateFilmControls();
      });
    }

    if (mute) {
      mute.addEventListener('click', () => {
        vid.muted = !vid.muted;
        vid.dataset.userUnmuted = vid.muted ? '' : '1';
        if (!vid.muted && vid.paused) {
          filmUserPaused = false;
          vid.play().catch(() => {});
        }
        updateFilmControls();
      });
    }

    if (fs) {
      fs.addEventListener('click', () => {
        if (vid.requestFullscreen) vid.requestFullscreen().catch(() => {});
        else if (vid.webkitEnterFullscreen) vid.webkitEnterFullscreen();
      });
    }

    vid.addEventListener('play', updateFilmControls);
    vid.addEventListener('pause', updateFilmControls);
    vid.addEventListener('volumechange', updateFilmControls);
    vid.addEventListener('loadeddata', tryAutoPlay);
    vid.addEventListener('canplay', tryAutoPlay);
    d.addEventListener('visibilitychange', () => {
      if (!d.hidden) tryAutoPlay();
    });

    if ('IntersectionObserver' in window) {
      new IntersectionObserver(
        (entries) => {
          entries.forEach((e) => {
            inViewport = e.isIntersecting || e.intersectionRatio > 0;
            if (inViewport && !filmUserPaused) {
              tryAutoPlay();
            } else if (!inViewport) {
              vid.pause();
            }
          });
        },
        { threshold: [0, 0.01] }
      ).observe(vid);
    }

    tryAutoPlay();
    syncBeats();
    updateFilmControls();
    requestAnimationFrame(tick);
  }

  // Live pure-page 3D Isometric Pipeline loop + 4-step synced progress bar + mouse parallax
  function initIso3dPipeline() {
    const stage = $('#iso-stage');
    const world = $('#iso-world');
    const orb = $('#iso-orb');
    const glowPath = $('#iso-rail-glow');
    const nodes = $$('[data-iso-node]');
    const stepBtns = $$('[data-reel-step]');
    const pp = $('#reel-pp');
    if (!stage || !nodes.length || !stepBtns.length) return;

    const totalLen = 720;
    if (glowPath) {
      glowPath.style.strokeDasharray = String(totalLen);
    }

    function renderIsoFrame(val) {
      const clamped = ((val % 4) + 4) % 4;
      const activeIdx = Math.min(3, Math.floor(clamped));
      const centers = [12.5, 37.5, 62.5, 87.5];
      let orbX;
      if (clamped < 3) {
        const seg = Math.floor(clamped);
        const frac = clamped - seg;
        const ease = frac < 0.25 ? frac / 0.25 : 1; // crisp dwell at each 3D station, smooth glide to next
        orbX = centers[seg] + (centers[seg + 1] - centers[seg]) * (seg === 0 && clamped < 0.25 ? 0 : Math.max(0, (clamped - seg - 0.65) / 0.35));
        if (clamped - seg < 0.65) orbX = centers[seg];
        void ease;
      } else {
        orbX = centers[3];
      }

      if (orb) orb.style.setProperty('--orb-x', `${orbX.toFixed(2)}%`);
      if (glowPath) {
        const pct = Math.min(1, Math.max(0, (orbX - 12.5) / 75));
        glowPath.style.strokeDashoffset = String(Math.round(totalLen * (1 - pct)));
      }
      nodes.forEach((n, i) => n.setAttribute('data-active', String(i === activeIdx)));
      stepBtns.forEach((btn, i) => {
        const p = Math.max(0, Math.min(1, clamped - i));
        btn.style.setProperty('--p', p.toFixed(3));
        btn.setAttribute('aria-pressed', String(i === activeIdx));
      });
    }

    let lastTs = performance.now();
    function tick(now) {
      const dt = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      if (stageTab === 'reel' && !isoPaused && !reducedMotion) {
        isoProgress = (isoProgress + dt / 2.4) % 4;
        renderIsoFrame(isoProgress);
      }
      requestAnimationFrame(tick);
    }

    const jumpTo = (idx) => {
      isoProgress = idx + 0.02;
      renderIsoFrame(isoProgress);
    };

    stepBtns.forEach((btn, i) => btn.addEventListener('click', () => jumpTo(i)));
    nodes.forEach((n, i) => n.addEventListener('click', () => jumpTo(i)));

    if (pp) {
      pp.addEventListener('click', () => {
        isoPaused = !isoPaused;
        updateIsoButtonLabel();
      });
    }

    // Mouse-hover 3D parallax on Hero Isometric Stage + 3 Workflow Dioramas
    if (!reducedMotion) {
      const attachTilt = (host, target, maxX, maxY) => {
        if (!host || !target) return;
        host.addEventListener('pointermove', (e) => {
          const r = host.getBoundingClientRect();
          const nx = (e.clientX - r.left) / r.width - 0.5;
          const ny = (e.clientY - r.top) / r.height - 0.5;
          target.style.setProperty('--rx', `${(nx * maxX).toFixed(2)}deg`);
          target.style.setProperty('--ry', `${(-ny * maxY).toFixed(2)}deg`);
        });
        host.addEventListener('pointerleave', () => {
          target.style.setProperty('--rx', '0deg');
          target.style.setProperty('--ry', '0deg');
        });
      };
      attachTilt(stage, world, 14, 10);
      $$('.scene-card').forEach((card) => attachTilt(card, $('.diorama', card), 16, 12));
    }

    renderIsoFrame(isoProgress);
    requestAnimationFrame(tick);
  }

  function initMotionObservers() {
    if (!('IntersectionObserver' in window)) {
      $$('[data-reveal], .orb-pile').forEach((el) => el.classList.add('in'));
      return;
    }
    const revealIo = new IntersectionObserver(
      (entries) => {
        entries.forEach((e) => {
          if (e.isIntersecting) {
            e.target.classList.add('in');
            revealIo.unobserve(e.target);
          }
        });
      },
      { threshold: 0.14 }
    );
    $$('[data-reveal], .orb-pile').forEach((el) => revealIo.observe(el));
  }

  function openSponsorModal() {
    const bg = $('#sponsor-modal');
    if (!bg) return;
    bg.hidden = false;
    d.body.style.overflow = 'hidden';
    const msg = $('#sp-form-msg');
    if (msg) {
      msg.className = 'form-msg';
      msg.textContent = '';
    }
    const first = $('#sp-brand');
    if (first) setTimeout(() => first.focus(), 40);
  }

  function closeSponsorModal() {
    const bg = $('#sponsor-modal');
    if (bg) bg.hidden = true;
    const clBg = $('#changelog-modal');
    if (!clBg || clBg.hidden) d.body.style.overflow = '';
  }

  async function hydrateLivePortal() {
    if (location.protocol === 'file:') return;
    try {
      const [bootRes, catRes] = await Promise.allSettled([
        fetch('/api/public/bootstrap').then((r) => (r.ok ? r.json() : null)),
        fetch('/api/marketplace/catalog').then((r) => (r.ok ? r.json() : null)),
      ]);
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
        if (Array.isArray(b.sponsorChannels)) state.sponsorChannels = b.sponsorChannels;
        if (b.github) {
          const nextGh = { ...state.github, ...b.github };
          if (!Array.isArray(b.github.days) || b.github.days.length === 0) {
            nextGh.days = state.github.days;
            nextGh.commits = state.github.commits;
          }
          state.github = nextGh;
        }
        if (b.latestRelease?.version) {
          const toVer = (v) => String(v || '').replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
          const a = toVer(b.latestRelease.version);
          const cur = toVer(state.version);
          const isNewerOrEq = a[0] > cur[0] || (a[0] === cur[0] && (a[1] > cur[1] || (a[1] === cur[1] && (a[2] || 0) >= (cur[2] || 0))));
          if (isNewerOrEq) {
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
            if (preset) {
              return { ...preset, date: liveDate || preset.date };
            }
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
        }
      }
      if (catRes.status === 'fulfilled' && catRes.value?.ok && Array.isArray(catRes.value.items) && catRes.value.items.length > 0) {
        state.marketplace = catRes.value.items;
      }
      renderTextBindings();
    } catch {}
  }

  function bindEvents() {
    $$('[data-theme-btn]').forEach((btn) =>
      btn.addEventListener('click', () => applyTheme(btn.dataset.themeBtn))
    );

    $$('[data-lang-toggle]').forEach((btn) =>
      btn.addEventListener('click', () => {
        lang = lang === 'zh' ? 'en' : 'zh';
        try {
          localStorage.setItem('hsocial_lang', lang);
        } catch {}
        renderTextBindings();
      })
    );

    const nav = $('.nav');
    const syncNavScrolled = () => {
      if (nav) nav.classList.toggle('scrolled', window.scrollY > Math.min(180, window.innerHeight * 0.25));
    };
    window.addEventListener('scroll', syncNavScrolled, { passive: true });
    syncNavScrolled();

    const menuBtn = $('#menu-btn');
    const drawer = $('#mob-drawer');
    if (menuBtn && drawer) {
      menuBtn.addEventListener('click', () => {
        const open = drawer.classList.toggle('open');
        menuBtn.setAttribute('aria-expanded', String(open));
      });
      $$('a, button', drawer).forEach((a) =>
        a.addEventListener('click', () => {
          drawer.classList.remove('open');
          menuBtn.setAttribute('aria-expanded', 'false');
        })
      );
    }

    $$('[data-stage-tab]').forEach((btn) => btn.addEventListener('click', () => switchStage(btn.dataset.stageTab)));

    $$('[data-perm-btn]').forEach((btn, i) =>
      btn.addEventListener('click', () => {
        permIdx = i;
        renderPermissions();
      })
    );

    $$('[data-mkt-tab]').forEach((btn) =>
      btn.addEventListener('click', () => {
        mktFilter = btn.dataset.mktTab;
        renderMarketplace();
      })
    );

    const mktSearch = $('#mkt-search');
    if (mktSearch) {
      mktSearch.addEventListener('input', () => {
        mktQuery = mktSearch.value || '';
        renderMarketplace();
      });
    }

    $$('[data-copy-text]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const val = btn.dataset.copyText || '';
        const old = btn.dataset.origLabel || btn.textContent;
        btn.dataset.origLabel = old;
        try {
          await navigator.clipboard.writeText(val);
          btn.textContent = t().hero.copied;
        } catch {}
        setTimeout(() => {
          btn.textContent = old;
        }, 1600);
      })
    );

    $$('[data-open-changelog]').forEach((btn) => btn.addEventListener('click', openChangelogModal));
    const clCloseBtn = $('#cl-modal-close');
    const clBg = $('#changelog-modal');
    if (clCloseBtn) clCloseBtn.addEventListener('click', closeChangelogModal);
    if (clBg) {
      clBg.addEventListener('click', (e) => {
        if (e.target === clBg) closeChangelogModal();
      });
    }

    $$('[data-open-sponsor]').forEach((btn) => btn.addEventListener('click', openSponsorModal));
    const closeBtn = $('#sp-modal-close');
    const bg = $('#sponsor-modal');
    if (closeBtn) closeBtn.addEventListener('click', closeSponsorModal);
    if (bg) {
      bg.addEventListener('click', (e) => {
        if (e.target === bg) closeSponsorModal();
      });
    }
    d.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (clBg && !clBg.hidden) closeChangelogModal();
      else if (bg && !bg.hidden) closeSponsorModal();
    });

    if (location.hash === '#changelog') {
      openChangelogModal();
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
          logoUrl: String(fd.get('logoUrl') || '').trim(),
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

  applyTheme(theme);
  renderTextBindings();
  switchStage(stageTab);
  bindEvents();
  initHeroFilm();
  initIso3dPipeline();
  initMotionObservers();
  void hydrateLivePortal();
})();
