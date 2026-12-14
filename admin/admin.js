(() => {
  'use strict';

  const SESSION_KEY = 'shadowlink_admin_pin';
  const PAGE_SIZE = 25;

  const gateView = document.getElementById('gate-view');
  const dashboardView = document.getElementById('dashboard-view');
  const pinForm = document.getElementById('pin-form');
  const pinInput = document.getElementById('pin-input');
  const pinWrap = document.getElementById('pin-wrap');
  const pinVisibilityBtn = document.getElementById('pin-visibility-btn');
  const gateError = document.getElementById('gate-error');
  const unlockBtn = document.getElementById('unlock-btn');
  const unlockSpinner = document.getElementById('unlock-spinner');
  const unlockLabel = document.getElementById('unlock-label');

  const refreshBtn = document.getElementById('refresh-btn');
  const lockBtn = document.getElementById('lock-btn');
  const lastSynced = document.getElementById('last-synced');
  const dashBanner = document.getElementById('dash-banner');

  const kpiTotal = document.getElementById('kpi-total');
  const kpiActive = document.getElementById('kpi-active');
  const kpiPermanent = document.getElementById('kpi-permanent');
  const kpiClicks = document.getElementById('kpi-clicks');
  const kpi24h = document.getElementById('kpi-24h');
  const telExpired = document.getElementById('tel-expired');
  const telReported = document.getElementById('tel-reported');
  const telRateLimit = document.getElementById('tel-ratelimit');
  const telLockouts = document.getElementById('tel-lockouts');

  const createPermForm = document.getElementById('create-perm-form');
  const permUrlInput = document.getElementById('perm-url-input');
  const permSlugInput = document.getElementById('perm-slug-input');
  const permCreateBtn = document.getElementById('perm-create-btn');
  const permSpinner = document.getElementById('perm-spinner');
  const permError = document.getElementById('perm-error');
  const permResult = document.getElementById('perm-result');
  const permResultLink = document.getElementById('perm-result-link');
  const permCopyBtn = document.getElementById('perm-copy-btn');

  const searchInput = document.getElementById('search-input');
  const filterButtons = Array.from(document.querySelectorAll('.admin-filter-pill'));
  const linksTbody = document.getElementById('links-tbody');
  const paginationInfo = document.getElementById('pagination-info');
  const prevPageBtn = document.getElementById('prev-page-btn');
  const nextPageBtn = document.getElementById('next-page-btn');

  const inspectDialog = document.getElementById('inspect-dialog');
  const inspectBody = document.getElementById('inspect-body');
  const inspectOpenLink = document.getElementById('inspect-open-link');
  const confirmDialog = document.getElementById('confirm-dialog');
  const confirmTitle = document.getElementById('confirm-title');
  const confirmMessage = document.getElementById('confirm-message');
  const confirmProceedBtn = document.getElementById('confirm-proceed-btn');

  let activePin = '';
  let currentFilter = 'all';
  let currentQuery = '';
  let currentPage = 1;
  let searchTimer = 0;
  let currentLinks = [];
  let pendingConfirm = null;

  function setBanner(text, kind) {
    if (!text) {
      dashBanner.hidden = true;
      dashBanner.textContent = '';
      dashBanner.classList.remove('is-error', 'is-success');
      return;
    }
    dashBanner.hidden = false;
    dashBanner.textContent = text;
    dashBanner.classList.remove('is-error', 'is-success');
    if (kind === 'error') dashBanner.classList.add('is-error');
    if (kind === 'success') dashBanner.classList.add('is-success');
  }

  function setGateError(msg) {
    if (!msg) {
      gateError.hidden = true;
      gateError.textContent = '';
      pinWrap.classList.remove('is-invalid');
      return;
    }
    gateError.hidden = false;
    gateError.textContent = msg;
    pinWrap.classList.add('is-invalid');
  }

  function showGate(errorMsg) {
    activePin = '';
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // Ignore storage failures
    }
    gateView.hidden = false;
    dashboardView.hidden = true;
    refreshBtn.hidden = true;
    lockBtn.hidden = true;
    setBanner('');
    setGateError(errorMsg || '');
    if (pinInput) {
      pinInput.value = '';
      pinInput.focus();
    }
  }

  function showDashboard() {
    gateView.hidden = true;
    dashboardView.hidden = false;
    refreshBtn.hidden = false;
    lockBtn.hidden = false;
    setGateError('');
  }

  async function apiFetch(url, options = {}) {
    const headers = Object.assign(
      {
        Authorization: `Bearer ${activePin}`,
      },
      options.headers || {},
    );
    const res = await fetch(url, Object.assign({}, options, { headers }));
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (res.status === 401 || res.status === 429) {
      showGate(data.error || 'Admin PIN expired or invalid.');
      const err = new Error(data.error || 'Unauthorized');
      err.authFailed = true;
      throw err;
    }
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status}).`);
    }
    return data;
  }

  function formatRemaining(ms) {
    if (ms === null || ms === undefined) return '';
    if (ms <= 0) return 'expired';
    const totalMinutes = Math.ceil(ms / 60000);
    if (totalMinutes < 60) return `${totalMinutes}m left`;
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    return mins > 0 ? `${hours}h ${mins}m left` : `${hours}h left`;
  }

  function formatTimestamp(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function renderMetrics(data) {
    const m = data.metrics || {};
    kpiTotal.textContent = String(m.totalLinks ?? 0);
    kpiActive.textContent = String(m.activeLinks ?? 0);
    kpiPermanent.textContent = String(m.permanentLinks ?? 0);
    kpiClicks.textContent = String(m.totalClicks ?? 0);
    kpi24h.textContent = String(m.createdLast24h ?? 0);

    telExpired.textContent = String(m.expiredLinks ?? 0);
    telReported.textContent = String(m.reportedLinks ?? 0);
    telRateLimit.textContent = String(m.rateLimitHitsLastHour ?? 0);
    telLockouts.textContent = String(m.adminLockoutCount ?? 0);

    const fc = data.filterCounts || {};
    for (const key of ['all', 'active', 'permanent', 'expired', 'reported']) {
      const countEl = document.getElementById(`count-${key}`);
      if (countEl) countEl.textContent = String(fc[key] ?? 0);
    }

    lastSynced.textContent = `Updated ${new Date().toLocaleTimeString()}`;
  }

  function renderTable(data) {
    const links = Array.isArray(data.links) ? data.links : [];
    currentLinks = links;
    linksTbody.textContent = '';

    if (links.length === 0) {
      const tr = document.createElement('tr');
      const td = createEl('td', 'admin-empty-cell', 'No short links match this filter.');
      td.colSpan = 6;
      tr.appendChild(td);
      linksTbody.appendChild(tr);
    } else {
      for (const link of links) {
        const tr = document.createElement('tr');

        // 1. Slug (sticky row header)
        const slugTh = document.createElement('th');
        slugTh.scope = 'row';
        const slugWrap = createEl('div', 'admin-slug-cell');
        slugWrap.appendChild(createEl('span', 'admin-slug-code', `/${link.slug}`));
        if (link.is_reported) {
          slugWrap.appendChild(createEl('span', 'admin-sub-badge', `Reported (${link.report_count})`));
        }
        slugTh.appendChild(slugWrap);
        tr.appendChild(slugTh);

        // 2. Destination
        const destTd = document.createElement('td');
        destTd.dataset.label = 'Destination';
        destTd.appendChild(createEl('div', 'admin-dest-host', link.target_host || '—'));
        const urlEl = createEl('div', 'admin-dest-url', link.target_url);
        urlEl.title = link.target_url;
        destTd.appendChild(urlEl);
        tr.appendChild(destTd);

        // 3. Status + expiry
        const statusTd = document.createElement('td');
        statusTd.dataset.label = 'Status';
        const badgeLabel =
          link.status === 'permanent'
            ? 'Permanent'
            : link.status === 'expired'
              ? 'Expired'
              : 'Active';
        statusTd.appendChild(
          createEl('span', `admin-status-badge admin-status-badge--${link.status}`, badgeLabel),
        );
        const metaText =
          link.status === 'permanent'
            ? '302 Direct · No expiry'
            : link.status === 'expired'
              ? `Expired ${formatTimestamp(link.expires_at)}`
              : `5s Preview · ${formatRemaining(link.remaining_ms)}`;
        statusTd.appendChild(createEl('span', 'admin-status-meta', metaText));
        tr.appendChild(statusTd);

        // 4. Clicks
        const clicksTd = createEl('td', 'admin-num', String(link.clicks ?? 0));
        clicksTd.dataset.label = 'Clicks';
        tr.appendChild(clicksTd);

        // 5. Created
        const createdTd = createEl('td', 'admin-num', formatTimestamp(link.created_at));
        createdTd.dataset.label = 'Created';
        createdTd.title = link.created_at || '';
        tr.appendChild(createdTd);

        // 6. Actions
        const actionsTd = document.createElement('td');
        actionsTd.dataset.label = 'Actions';
        const actionsWrap = createEl('div', 'admin-row-actions');

        const copyBtn = createEl('button', 'admin-action-btn', 'Copy URL');
        copyBtn.type = 'button';
        copyBtn.dataset.action = 'copy';
        copyBtn.dataset.slug = link.slug;
        copyBtn.dataset.shortUrl = link.short_url;
        actionsWrap.appendChild(copyBtn);

        const inspectBtn = createEl('button', 'admin-action-btn', 'Inspect');
        inspectBtn.type = 'button';
        inspectBtn.dataset.action = 'inspect';
        inspectBtn.dataset.slug = link.slug;
        actionsWrap.appendChild(inspectBtn);

        if (!link.is_permanent) {
          const permBtn = createEl('button', 'admin-action-btn', 'Make Permanent');
          permBtn.type = 'button';
          permBtn.dataset.action = 'make_permanent';
          permBtn.dataset.slug = link.slug;
          actionsWrap.appendChild(permBtn);
        }

        if (link.status !== 'expired') {
          const expireBtn = createEl('button', 'admin-action-btn', 'Expire Now');
          expireBtn.type = 'button';
          expireBtn.dataset.action = 'expire';
          expireBtn.dataset.slug = link.slug;
          actionsWrap.appendChild(expireBtn);
        }

        const delBtn = createEl('button', 'admin-action-btn admin-action-btn--danger', 'Delete');
        delBtn.type = 'button';
        delBtn.dataset.action = 'delete';
        delBtn.dataset.slug = link.slug;
        actionsWrap.appendChild(delBtn);

        actionsTd.appendChild(actionsWrap);
        tr.appendChild(actionsTd);

        linksTbody.appendChild(tr);
      }
    }

    const pg = data.pagination || { page: 1, pageSize: PAGE_SIZE, totalItems: 0, totalPages: 1 };
    currentPage = pg.page;
    const total = pg.totalItems;
    const from = total === 0 ? 0 : (pg.page - 1) * pg.pageSize + 1;
    const to = Math.min(total, pg.page * pg.pageSize);
    paginationInfo.textContent =
      total === 0
        ? 'Showing 0 links'
        : `Showing ${from}–${to} of ${total} · Page ${pg.page} of ${pg.totalPages}`;
    prevPageBtn.disabled = pg.page <= 1;
    nextPageBtn.disabled = pg.page >= pg.totalPages;
  }

  async function loadDashboard() {
    const params = new URLSearchParams({
      page: String(currentPage),
      limit: String(PAGE_SIZE),
      filter: currentFilter,
    });
    if (currentQuery) params.set('q', currentQuery);

    const data = await apiFetch(`/api/admin?${params.toString()}`);
    renderMetrics(data);
    renderTable(data);
    return data;
  }

  function setupClosedByFallback(dialog) {
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
    let pressedOutside = false;
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) dialog.close();
    });
  }
  setupClosedByFallback(inspectDialog);
  setupClosedByFallback(confirmDialog);

  function openInspector(link) {
    inspectBody.textContent = '';
    const dl = document.createElement('dl');
    const entries = [
      ['Short URL', link.short_url, true],
      ['Raw Destination URL', link.target_url, true],
      ['Status', link.is_permanent ? 'Permanent Admin (302 Direct)' : link.is_expired ? 'Expired (410 Gone)' : 'Active Public (5s Safety Preview)', false],
      ['Total Clicks', String(link.clicks ?? 0), false],
      ['Created', link.created_at || '—', false],
      ['Expires At', link.expires_at || 'Never (Permanent)', false],
      ['Reported', link.is_reported ? `Yes (${link.report_count})` : 'No', false],
    ];
    if (link.ip_hash) entries.push(['Creator IP Hash', link.ip_hash, true]);
    if (link.user_agent) entries.push(['Creator User-Agent', link.user_agent, false]);

    for (const [label, value, isCode] of entries) {
      dl.appendChild(createEl('dt', '', label));
      const dd = document.createElement('dd');
      if (isCode) dd.appendChild(createEl('code', '', value));
      else dd.textContent = value;
      dl.appendChild(dd);
    }
    inspectBody.appendChild(dl);
    inspectOpenLink.href = link.target_url;
    inspectDialog.showModal();
  }

  function requestConfirmation(title, msg, proceedLabel, onConfirm) {
    confirmTitle.textContent = title;
    confirmMessage.textContent = msg;
    confirmProceedBtn.textContent = proceedLabel;
    confirmDialog.returnValue = '';
    pendingConfirm = onConfirm;
    confirmDialog.showModal();
  }

  confirmDialog.addEventListener('close', async () => {
    const choice = confirmDialog.returnValue;
    confirmDialog.returnValue = '';
    const callback = pendingConfirm;
    pendingConfirm = null;
    if (choice === 'confirm' && typeof callback === 'function') {
      await callback();
    }
  });

  async function runModerationAction(action, slug) {
    try {
      setBanner('');
      if (action === 'delete') {
        await apiFetch(`/api/admin?slug=${encodeURIComponent(slug)}`, { method: 'DELETE' });
        setBanner(`Deleted /${slug} permanently.`, 'success');
      } else {
        await apiFetch('/api/admin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, slug }),
        });
        setBanner(
          action === 'expire'
            ? `Expired /${slug} — clicks preserved, forwarding disabled.`
            : `Promoted /${slug} to Permanent Admin redirect.`,
          'success',
        );
      }
      await loadDashboard();
    } catch (err) {
      if (!err.authFailed) setBanner(err.message || 'Moderation failed.', 'error');
    }
  }

  pinVisibilityBtn.addEventListener('click', () => {
    const showing = pinInput.type === 'text';
    pinInput.type = showing ? 'password' : 'text';
    pinVisibilityBtn.setAttribute('aria-pressed', String(!showing));
    pinVisibilityBtn.textContent = showing ? 'Show' : 'Hide';
    pinVisibilityBtn.setAttribute('aria-label', showing ? 'Show Admin PIN' : 'Hide Admin PIN');
  });

  pinForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const candidate = (pinInput.value || '').trim();
    if (!candidate) {
      setGateError('Please enter your Admin PIN.');
      pinInput.focus();
      return;
    }
    setGateError('');
    unlockBtn.disabled = true;
    unlockSpinner.hidden = false;
    unlockLabel.textContent = 'Unlocking…';

    try {
      activePin = candidate;
      await loadDashboard();
      try {
        sessionStorage.setItem(SESSION_KEY, candidate);
      } catch {
        // Ignore storage errors
      }
      showDashboard();
    } catch (err) {
      if (!err.authFailed) setGateError(err.message || 'Failed to unlock.');
    } finally {
      unlockBtn.disabled = false;
      unlockSpinner.hidden = true;
      unlockLabel.textContent = 'Unlock Control Room';
    }
  });

  lockBtn.addEventListener('click', () => {
    showGate('');
  });

  refreshBtn.addEventListener('click', async () => {
    refreshBtn.disabled = true;
    try {
      setBanner('');
      await loadDashboard();
    } catch (err) {
      if (!err.authFailed) setBanner(err.message || 'Refresh failed.', 'error');
    } finally {
      refreshBtn.disabled = false;
    }
  });

  createPermForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    permError.hidden = true;
    permError.textContent = '';
    permResult.hidden = true;

    const targetUrl = (permUrlInput.value || '').trim();
    const customSlug = (permSlugInput.value || '').trim();
    if (!targetUrl) {
      permError.hidden = false;
      permError.textContent = 'Please enter a destination URL.';
      permUrlInput.focus();
      return;
    }

    permCreateBtn.disabled = true;
    permSpinner.hidden = false;
    try {
      const res = await apiFetch('/api/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'create_permanent',
          target_url: targetUrl,
          custom_slug: customSlug,
        }),
      });
      const created = res.link;
      permResultLink.href = created.short_url;
      permResultLink.textContent = created.short_url;
      permCopyBtn.dataset.shortUrl = created.short_url;
      permCopyBtn.textContent = 'Copy Short URL';
      permResult.hidden = false;
      permUrlInput.value = '';
      permSlugInput.value = '';
      setBanner(`Created permanent link /${created.slug}.`, 'success');
      await loadDashboard();
    } catch (err) {
      if (!err.authFailed) {
        permError.hidden = false;
        permError.textContent = err.message || 'Could not create permanent link.';
      }
    } finally {
      permCreateBtn.disabled = false;
      permSpinner.hidden = true;
    }
  });

  permCopyBtn.addEventListener('click', async () => {
    const url = permCopyBtn.dataset.shortUrl || permResultLink.textContent || '';
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      permCopyBtn.textContent = 'Copied!';
      setTimeout(() => {
        permCopyBtn.textContent = 'Copy Short URL';
      }, 1600);
    } catch {
      // Fallback noop
    }
  });

  searchInput.addEventListener('input', () => {
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(async () => {
      currentQuery = (searchInput.value || '').trim();
      currentPage = 1;
      try {
        await loadDashboard();
      } catch (err) {
        if (!err.authFailed) setBanner(err.message || 'Search failed.', 'error');
      }
    }, 240);
  });

  for (const btn of filterButtons) {
    btn.addEventListener('click', async () => {
      const nextFilter = btn.dataset.filter || 'all';
      if (nextFilter === currentFilter) return;
      currentFilter = nextFilter;
      currentPage = 1;
      for (const b of filterButtons) {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
      }
      try {
        await loadDashboard();
      } catch (err) {
        if (!err.authFailed) setBanner(err.message || 'Filter update failed.', 'error');
      }
    });
  }

  prevPageBtn.addEventListener('click', async () => {
    if (currentPage <= 1) return;
    currentPage -= 1;
    try {
      await loadDashboard();
    } catch (err) {
      if (!err.authFailed) setBanner(err.message || 'Pagination failed.', 'error');
    }
  });

  nextPageBtn.addEventListener('click', async () => {
    currentPage += 1;
    try {
      await loadDashboard();
    } catch (err) {
      if (!err.authFailed) setBanner(err.message || 'Pagination failed.', 'error');
    }
  });

  linksTbody.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const slug = btn.dataset.slug || '';

    if (action === 'copy') {
      const shortUrl = btn.dataset.shortUrl || '';
      if (!shortUrl) return;
      try {
        await navigator.clipboard.writeText(shortUrl);
        btn.textContent = 'Copied';
        setTimeout(() => {
          btn.textContent = 'Copy URL';
        }, 1400);
      } catch {
        setBanner(`Short URL: ${shortUrl}`, 'success');
      }
      return;
    }

    if (action === 'inspect') {
      const found = currentLinks.find((l) => l.slug === slug);
      if (found) openInspector(found);
      return;
    }

    if (action === 'delete') {
      requestConfirmation(
        'Delete Short Link',
        `Delete /${slug} permanently? This removes all click history and cannot be undone.`,
        'Delete Permanently',
        () => runModerationAction('delete', slug),
      );
      return;
    }

    if (action === 'expire') {
      requestConfirmation(
        'Expire Short Link',
        `Expire /${slug} now? Visitors will see 410 Expired while click history stays intact.`,
        'Expire Now',
        () => runModerationAction('expire', slug),
      );
      return;
    }

    if (action === 'make_permanent') {
      requestConfirmation(
        'Promote to Permanent',
        `Convert /${slug} into a permanent HTTP 302 link with no expiry timer?`,
        'Make Permanent',
        () => runModerationAction('make_permanent', slug),
      );
    }
  });

  // Auto-resume session from sessionStorage if already unlocked in this tab.
  try {
    const saved = sessionStorage.getItem(SESSION_KEY);
    if (saved) {
      activePin = saved;
      loadDashboard()
        .then(() => showDashboard())
        .catch(() => {
          // showGate already triggered on 401/429; otherwise return cleanly to gate
          if (!gateView.hidden) return;
          showGate('');
        });
    }
  } catch {
    // Ignore storage restriction
  }
})();
