(() => {
  'use strict';

  const ICON_CHECK = `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M6.5 12.4l3.4 3.4 7.3-7.6" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
    </svg>`;
  const ICON_TRASH = `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M5.5 7.5h13M9.5 7.5V5.8c0-.7.6-1.3 1.3-1.3h2.4c.7 0 1.3.6 1.3 1.3v1.7M7.5 7.5l.7 10.2c.1 1 .9 1.8 2 1.8h3.6c1.1 0 1.9-.8 2-1.8l.7-10.2M10.3 11v4.6M13.7 11v4.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>`;
  const ICON_INFO = `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.7" />
      <path d="M12 11v5M12 8h.01" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" />
    </svg>`;
  const ICON_ALERT = `
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 4.2l8.2 14.6H3.8L12 4.2z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" />
      <path d="M12 9.5v4M12 16.3h.01" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" />
    </svg>`;

  const CATEGORY_CLASS = {
    Network: 'cat-network',
    'Boot order': 'cat-boot-order',
    Config: 'cat-config',
    Persistence: 'cat-persistence',
    Proxy: 'cat-proxy',
    General: 'cat-general',
  };

  const state = {
    loading: false,
    health: null,
    checks: [],
    checksLoaded: false,
    checksError: null,
    toggling: new Set(),
    deleting: new Set(),
    adding: false,
  };

  const $ = (id) => document.getElementById(id);

  const dom = {
    refreshButton: $('refreshButton'),
    refreshLabel: $('refreshLabel'),
    statusCard: $('statusCard'),
    statusKicker: $('statusKicker'),
    statusTitle: $('statusTitle'),
    statusDescription: $('statusDescription'),
    lastChecked: $('lastChecked'),
    pingMetric: $('pingMetric'),
    uptimeMetric: $('uptimeMetric'),
    connectionCard: $('connection'),
    dbStateLabel: $('dbStateLabel'),
    dbStateDetail: $('dbStateDetail'),
    dbHost: $('dbHost'),
    dbPort: $('dbPort'),
    dbName: $('dbName'),
    dbAuthSource: $('dbAuthSource'),
    maskedUri: $('maskedUri'),
    topologyList: $('topologyList'),
    proxyBadge: $('proxyBadge'),
    proxyBadgeText: $('proxyBadgeText'),
    checkSummary: $('checkSummary'),
    checkSummaryWrap: document.querySelector('.check-summary'),
    checkProgress: $('checkProgress'),
    checkProgressFill: $('checkProgressFill'),
    checksHint: $('checksHint'),
    checkList: $('checkList'),
    addCheckForm: $('addCheckForm'),
    newCheckTitle: $('newCheckTitle'),
    addCheckButton: $('addCheckButton'),
    fixList: $('fixList'),
    fixCount: $('fixCount'),
    fixFoot: $('fixFoot'),
    fixFootText: $('fixFootText'),
    navCheckCount: $('navCheckCount'),
    clusterState: $('clusterState'),
    versionLabel: $('versionLabel'),
    footerTime: $('footerTime'),
    toastRegion: $('toastRegion'),
  };

  /* ------------------------------------------------------------------------
     Formatting and small helpers
     ------------------------------------------------------------------------ */

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => {
      switch (character) {
        case '&':
          return '&amp;';
        case '<':
          return '&lt;';
        case '>':
          return '&gt;';
        case '"':
          return '&quot;';
        default:
          return '&#39;';
      }
    });
  }

  function categoryClass(category) {
    return CATEGORY_CLASS[category] || 'cat-general';
  }

  function formatPing(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
    if (ms < 1) return '<1 ms';
    return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`;
  }

  function formatUptime(totalSeconds) {
    if (typeof totalSeconds !== 'number' || !Number.isFinite(totalSeconds) || totalSeconds < 0) return '—';
    const seconds = Math.floor(totalSeconds);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
  }

  function formatClock(date) {
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(date);
  }

  function formatFooterTime(date) {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  }

  function viewFromHealth() {
    const health = state.health;
    if (!health) return 'loading';
    if (health.ok && health.body?.status === 'ok') return 'ok';
    if (health.body?.status === 'degraded') return 'degraded';
    return 'offline';
  }

  function databaseAvailable() {
    return viewFromHealth() === 'ok';
  }

  /* ------------------------------------------------------------------------
     API calls
     ------------------------------------------------------------------------ */

  async function requestJson(url, options = {}) {
    let response;
    try {
      response = await fetch(url, {
        cache: 'no-store',
        ...options,
        headers: {
          Accept: 'application/json',
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
          ...(options.headers || {}),
        },
      });
    } catch {
      const error = new Error('The API is unreachable. Check that the containers are running.');
      error.isNetworkError = true;
      throw error;
    }

    let body = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      try {
        body = await response.json();
      } catch {
        body = null;
      }
    }

    if (!response.ok) {
      const error = new Error(body?.error?.message || `The request failed with HTTP ${response.status}.`);
      error.status = response.status;
      error.code = body?.error?.code;
      error.details = body?.error?.details;
      throw error;
    }

    return body;
  }

  async function fetchHealthSnapshot() {
    const fetchedAt = Date.now();
    try {
      const response = await fetch('/api/health', {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return { ok: response.ok, status: response.status, body, fetchedAt };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        body: null,
        networkError: error?.message || 'Network request failed',
        fetchedAt,
      };
    }
  }

  function setLoading(loading) {
    state.loading = loading;
    dom.refreshButton.disabled = loading;
    dom.refreshButton.classList.toggle('is-loading', loading);
    dom.refreshButton.setAttribute('aria-busy', String(loading));
    dom.refreshLabel.textContent = loading ? 'Checking…' : 'Run health check';
  }

  async function refreshDashboard({ manual = false } = {}) {
    if (state.loading) return;
    setLoading(true);

    try {
      state.health = await fetchHealthSnapshot();

      if (state.health.ok && state.health.body?.status === 'ok') {
        try {
          const data = await requestJson('/api/checks');
          state.checks = Array.isArray(data?.items) ? data.items : [];
          state.checksLoaded = true;
          state.checksError = null;
        } catch (error) {
          state.checksError = error.message;
          if (!state.checksLoaded) state.checks = [];
        }
      } else {
        state.checksError = null;
      }

      render();
    } finally {
      setLoading(false);
    }

    if (manual) {
      const view = viewFromHealth();
      if (view === 'ok') {
        showToast(`Health check passed — MongoDB ping ${formatPing(state.health.body.database.pingMs)}.`);
      } else if (view === 'degraded') {
        showToast('Health check finished: MongoDB is not answering yet.', 'error');
      } else {
        showToast('Health check failed: the API did not respond.', 'error');
      }
    }
  }

  /* ------------------------------------------------------------------------
     Rendering
     ------------------------------------------------------------------------ */

  function render() {
    renderStatus();
    renderConnection();
    renderTopology();
    renderChecks();
    renderFixes();
    renderFooter();
  }

  function renderStatus() {
    const view = viewFromHealth();
    const health = state.health;
    const body = health?.body || null;

    dom.statusCard.dataset.state = view;
    dom.clusterState.dataset.state = view;

    if (view === 'loading') {
      dom.clusterState.textContent = 'Checking';
      return;
    }

    const when = new Date(health.fetchedAt);
    dom.lastChecked.textContent = formatClock(when);
    dom.lastChecked.title = when.toLocaleString();

    if (view === 'ok') {
      const db = body.database;
      dom.statusKicker.textContent = 'All systems operational';
      dom.statusTitle.textContent = 'API and MongoDB are in sync.';
      dom.statusDescription.innerHTML =
        `The backend resolved <code>${escapeHtml(db.host)}</code> on <code>stackpulse-net</code>, ` +
        `authenticated against <code>${escapeHtml(db.authSource)}</code>, and completed a live ping in ` +
        `<code>${escapeHtml(formatPing(db.pingMs))}</code>.`;
      dom.pingMetric.textContent = formatPing(db.pingMs);
      dom.pingMetric.title = `${db.pingMs} ms round trip`;
      dom.uptimeMetric.textContent = formatUptime(body.uptimeSeconds);
      dom.clusterState.textContent = 'Live';
    } else if (view === 'degraded') {
      dom.statusKicker.textContent = 'Degraded · database unreachable';
      dom.statusTitle.textContent = 'The API is up, but MongoDB is not connected.';
      dom.statusDescription.textContent =
        'The web tier and API are responding, yet the database handshake failed. The API keeps retrying with backoff while the mongodb container recovers.';
      dom.pingMetric.textContent = '—';
      dom.pingMetric.title = '';
      dom.uptimeMetric.textContent = formatUptime(body?.uptimeSeconds);
      dom.clusterState.textContent = 'Degraded';
    } else {
      dom.statusKicker.textContent = 'Connection failed';
      dom.statusTitle.textContent = 'The API could not be reached.';
      dom.statusDescription.textContent =
        'The web tier did not receive a response from /api/health. Check that the api container is healthy and that Nginx can resolve api:5000.';
      dom.pingMetric.textContent = '—';
      dom.pingMetric.title = '';
      dom.uptimeMetric.textContent = '—';
      dom.clusterState.textContent = 'Offline';
    }
  }

  function renderConnection() {
    const view = viewFromHealth();
    const body = state.health?.body || null;
    const db = body?.database || null;

    dom.connectionCard.dataset.state = view;
    dom.connectionCard.setAttribute('aria-busy', String(view === 'loading'));

    if (view === 'loading') return;

    if (view === 'ok') {
      dom.dbStateLabel.textContent = 'Connected';
      dom.dbStateDetail.textContent = `ping ${formatPing(db.pingMs)}`;
    } else if (view === 'degraded') {
      dom.dbStateLabel.textContent = 'Disconnected';
      dom.dbStateDetail.textContent = db?.error || 'handshake failed';
    } else {
      dom.dbStateLabel.textContent = 'Unavailable';
      dom.dbStateDetail.textContent = 'API did not respond';
    }

    dom.dbHost.textContent = db?.host || '—';
    dom.dbPort.textContent = db?.port ? String(db.port) : '—';
    dom.dbName.textContent = db?.name || '—';
    dom.dbAuthSource.textContent = db?.authSource || '—';

    const maskedUri = body?.connection?.maskedUri || 'Unavailable — the API did not respond.';
    dom.maskedUri.textContent = maskedUri;
    dom.maskedUri.title = maskedUri;
  }

  function setNodeState(name, nodeState, label) {
    const node = dom.topologyList.querySelector(`[data-node="${name}"]`);
    if (!node) return;
    node.dataset.state = nodeState;
    const labelElement = node.querySelector('.node-state-label');
    if (labelElement) labelElement.textContent = label;
  }

  function renderTopology() {
    const view = viewFromHealth();
    dom.topologyList.dataset.state = view;

    setNodeState('browser', 'client', 'client');

    if (view === 'ok') {
      setNodeState('web', 'healthy', 'healthy');
      setNodeState('api', 'healthy', 'healthy');
      setNodeState('mongodb', 'healthy', 'healthy');
      const proxied = Boolean(state.health.body?.proxy?.reachedViaWeb);
      dom.proxyBadge.dataset.state = proxied ? 'ok' : 'warn';
      dom.proxyBadgeText.textContent = proxied
        ? '/api proxied through web'
        : 'Direct API request — proxy not verified';
    } else if (view === 'degraded') {
      setNodeState('web', 'healthy', 'healthy');
      setNodeState('api', 'degraded', 'degraded');
      setNodeState('mongodb', 'offline', 'offline');
      dom.proxyBadge.dataset.state = 'warn';
      dom.proxyBadgeText.textContent = 'Proxy up · database down';
    } else if (view === 'offline') {
      setNodeState('web', 'offline', 'offline');
      setNodeState('api', 'offline', 'offline');
      setNodeState('mongodb', 'unknown', 'unknown');
      dom.proxyBadge.dataset.state = 'error';
      dom.proxyBadgeText.textContent = 'Proxy check unavailable';
    } else {
      setNodeState('web', 'loading', 'checking');
      setNodeState('api', 'loading', 'checking');
      setNodeState('mongodb', 'loading', 'checking');
      dom.proxyBadge.dataset.state = 'loading';
      dom.proxyBadgeText.textContent = 'Verifying /api proxy…';
    }
  }

  /* ------------------------------------------------------------------------
     Checklist
     ------------------------------------------------------------------------ */

  function computeSummary() {
    const total = state.checks.length;
    const passed = state.checks.filter((check) => check.passed).length;
    return { total, passed, pending: total - passed };
  }

  function updateSummary() {
    const { total, passed } = computeSummary();
    const view = viewFromHealth();
    let summaryState = 'ok';

    if (!state.checksLoaded) {
      summaryState = state.checksError ? 'offline' : view === 'offline' ? 'offline' : 'loading';
    } else if (state.checksError || view !== 'ok') {
      summaryState = view === 'ok' ? 'degraded' : view;
    }
    dom.checkSummaryWrap.dataset.state = summaryState;

    if (!state.checksLoaded) {
      dom.checkSummary.textContent = state.checksError ? 'Checklist unavailable' : 'Waiting for MongoDB…';
      dom.checkProgress.setAttribute('aria-valuenow', '0');
      dom.checkProgressFill.style.width = '0%';
      dom.navCheckCount.textContent = '–';
      return;
    }

    const percent = total === 0 ? 0 : Math.round((passed / total) * 100);
    dom.checkSummary.textContent = `${passed} of ${total} verified`;
    dom.checkProgress.setAttribute('aria-valuenow', String(percent));
    dom.checkProgressFill.style.width = `${percent}%`;
    dom.navCheckCount.textContent = String(total);
  }

  function checkItemTemplate(check) {
    const title = escapeHtml(check.title);
    const category = check.category || 'General';
    const passed = Boolean(check.passed);
    const actionLabel = passed ? 'Mark as pending' : 'Mark as verified';

    return `
      <li class="check-item" data-id="${escapeHtml(check.id)}" data-passed="${passed}">
        <button
          class="check-toggle"
          type="button"
          role="checkbox"
          aria-checked="${passed}"
          aria-label="${actionLabel}: ${title}"
          title="${actionLabel}"
        >${ICON_CHECK}</button>
        <div class="check-copy">
          <div class="check-title-row">
            <span class="check-title">${title}</span>
            <span class="category ${categoryClass(category)}">${escapeHtml(category)}</span>
          </div>
          ${check.description ? `<p class="check-desc">${escapeHtml(check.description)}</p>` : ''}
        </div>
        <button class="delete-btn" type="button" aria-label="Delete step: ${title}" title="Delete step">${ICON_TRASH}</button>
      </li>`;
  }

  function messageTemplate(kind, text) {
    const icon = kind === 'error' ? ICON_ALERT : ICON_INFO;
    return `<li class="check-message" data-kind="${kind}">${icon}<span>${escapeHtml(text)}</span></li>`;
  }

  function setFormEnabled(enabled) {
    const allow = Boolean(enabled) && !state.adding;
    dom.newCheckTitle.disabled = !allow;
    dom.addCheckButton.disabled = !allow;
  }

  function renderChecks() {
    const view = viewFromHealth();
    const healthOk = view === 'ok';
    const list = dom.checkList;
    let hintHtml;

    if (healthOk && state.checksLoaded && !state.checksError) {
      hintHtml =
        'Every item is a document in the <code>checks</code> collection. Toggle one to test a live write.';
    } else if (healthOk && state.checksError) {
      hintHtml = state.checksLoaded
        ? 'Showing the last known checklist. Run a health check to retry loading the latest saved steps.'
        : 'The API is healthy, but the checklist could not be loaded. Run a health check to retry.';
    } else if (state.checksLoaded) {
      hintHtml = 'Showing the last known checklist. Reconnect MongoDB to toggle, add, or remove steps.';
    } else {
      hintHtml =
        'Checklist items live in MongoDB. They will load as soon as the API and database handshake completes.';
    }
    dom.checksHint.innerHTML = hintHtml;

    list.setAttribute('aria-busy', String(state.loading && !state.checksLoaded));

    if (!state.checksLoaded) {
      if (state.checksError) {
        list.innerHTML = messageTemplate('error', `The checklist could not be loaded: ${state.checksError}`);
      } else if (view === 'loading') {
        list.innerHTML = '<li class="check-skeleton" aria-hidden="true"></li><li class="check-skeleton" aria-hidden="true"></li><li class="check-skeleton" aria-hidden="true"></li>';
      } else if (view === 'degraded') {
        list.innerHTML = messageTemplate('info', 'MongoDB is not connected, so the checklist is unavailable right now.');
      } else if (view === 'offline') {
        list.innerHTML = messageTemplate('info', 'The checklist is unavailable until the API responds.');
      } else {
        list.innerHTML = '<li class="check-skeleton" aria-hidden="true"></li><li class="check-skeleton" aria-hidden="true"></li><li class="check-skeleton" aria-hidden="true"></li>';
      }
      setFormEnabled(false);
      updateSummary();
      return;
    }

    if (state.checks.length === 0) {
      list.innerHTML = messageTemplate('info', 'No verification steps yet. Add the first one below — it will be saved to MongoDB.');
    } else {
      list.innerHTML = state.checks.map(checkItemTemplate).join('');
      state.checks.forEach((check) => syncCheckRow(check, { actionsEnabled: healthOk }));
    }

    setFormEnabled(healthOk);
    updateSummary();
  }

  function syncCheckRow(check, { actionsEnabled = databaseAvailable() } = {}) {
    const row = dom.checkList.querySelector(`.check-item[data-id="${check.id}"]`);
    if (!row) return;

    const passed = Boolean(check.passed);
    row.dataset.passed = String(passed);

    const toggle = row.querySelector('.check-toggle');
    const actionLabel = passed ? 'Mark as pending' : 'Mark as verified';
    if (toggle) {
      toggle.setAttribute('aria-checked', String(passed));
      toggle.setAttribute('aria-label', `${actionLabel}: ${check.title}`);
      toggle.title = actionLabel;
      toggle.disabled = !actionsEnabled || state.toggling.has(check.id) || state.deleting.has(check.id);
    }

    const remove = row.querySelector('.delete-btn');
    if (remove) {
      remove.disabled = !actionsEnabled || state.toggling.has(check.id) || state.deleting.has(check.id);
    }
  }

  async function handleToggle(id) {
    const check = state.checks.find((item) => item.id === id);
    if (!check || state.toggling.has(id) || state.deleting.has(id) || !databaseAvailable()) return;

    const previous = Boolean(check.passed);
    const next = !previous;
    check.passed = next;
    state.toggling.add(id);

    syncCheckRow(check, { actionsEnabled: databaseAvailable() });
    updateSummary();

    try {
      const data = await requestJson(`/api/checks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ passed: next }),
      });
      const index = state.checks.findIndex((item) => item.id === id);
      if (index !== -1 && data?.item) state.checks[index] = data.item;
      state.toggling.delete(id);
      const updated = index !== -1 ? state.checks[index] : check;
      syncCheckRow(updated, { actionsEnabled: databaseAvailable() });
      updateSummary();
      showToast(next ? 'Step verified — saved to MongoDB.' : 'Step reopened — saved to MongoDB.');
    } catch (error) {
      state.toggling.delete(id);
      if (error.status === 404) {
        state.checks = state.checks.filter((item) => item.id !== id);
        renderChecks();
        showToast('That step was already removed. The checklist has been refreshed.', 'error');
      } else {
        check.passed = previous;
        syncCheckRow(check, { actionsEnabled: databaseAvailable() });
        updateSummary();
        showToast(error.message, 'error');
        if (error.status === 503) refreshDashboard();
      }
    }
  }

  async function handleDelete(id) {
    const check = state.checks.find((item) => item.id === id);
    const row = dom.checkList.querySelector(`.check-item[data-id="${id}"]`);
    if (!check || state.deleting.has(id) || state.toggling.has(id) || !databaseAvailable()) return;

    state.deleting.add(id);
    state.toggling.add(id);
    syncCheckRow(check, { actionsEnabled: databaseAvailable() });

    try {
      await requestJson(`/api/checks/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.deleting.delete(id);
      state.toggling.delete(id);
      state.checks = state.checks.filter((item) => item.id !== id);

      if (row) {
        row.classList.add('is-leaving');
        await new Promise((resolve) => setTimeout(resolve, 150));
      }

      renderChecks();
      showToast('Step deleted from MongoDB.');
      dom.newCheckTitle.focus({ preventScroll: true });
    } catch (error) {
      state.deleting.delete(id);
      state.toggling.delete(id);
      if (row) row.classList.remove('is-leaving');

      if (error.status === 404) {
        state.checks = state.checks.filter((item) => item.id !== id);
        renderChecks();
        showToast('That step was already removed. The checklist has been refreshed.', 'error');
      } else {
        syncCheckRow(check, { actionsEnabled: databaseAvailable() });
        showToast(error.message, 'error');
        if (error.status === 503) refreshDashboard();
      }
    }
  }

  async function handleAdd(event) {
    event.preventDefault();
    const title = dom.newCheckTitle.value.trim();
    if (!title || state.adding || !databaseAvailable()) {
      if (!title) dom.newCheckTitle.focus();
      return;
    }

    state.adding = true;
    setFormEnabled(true);
    const buttonLabel = dom.addCheckButton.querySelector('span');
    if (buttonLabel) buttonLabel.textContent = 'Adding…';

    try {
      const data = await requestJson('/api/checks', {
        method: 'POST',
        body: JSON.stringify({ title }),
      });
      if (data?.item) state.checks.push(data.item);
      dom.newCheckTitle.value = '';
      state.adding = false;
      if (buttonLabel) buttonLabel.textContent = 'Add step';
      renderChecks();
      showToast('Step added — stored in MongoDB.');
      dom.newCheckTitle.focus({ preventScroll: true });
    } catch (error) {
      state.adding = false;
      if (buttonLabel) buttonLabel.textContent = 'Add step';
      setFormEnabled(databaseAvailable());
      showToast(error.message, 'error');
      if (error.status === 503) refreshDashboard();
      else dom.newCheckTitle.focus();
    }
  }

  /* ------------------------------------------------------------------------
     Fixes, footer, toast
     ------------------------------------------------------------------------ */

  function renderFixes() {
    const view = viewFromHealth();
    const body = state.health?.body || null;
    const checkMap = new Map((body?.checks || []).map((check) => [check.id, Boolean(check.passed)]));
    let passedCount = 0;

    dom.fixList.querySelectorAll('[data-fix]').forEach((item) => {
      const passed = Boolean(checkMap.get(item.dataset.check));
      item.classList.toggle('is-passed', passed);
      if (passed) passedCount += 1;
    });

    const allPassed = view === 'ok' && passedCount === 4;
    const summaryState = allPassed ? 'ok' : view === 'ok' ? 'degraded' : view;

    dom.fixCount.dataset.state = view === 'loading' ? 'loading' : summaryState;
    dom.fixCount.textContent = view === 'loading' ? 'Checking…' : `${passedCount} of 4 live`;
    dom.fixFoot.dataset.state = view === 'loading' ? 'loading' : summaryState;

    let footerText = 'Checking live connectivity…';
    if (view === 'ok') {
      footerText = allPassed ? 'All 4 connectivity checks passing' : `${passedCount} of 4 connectivity checks passing`;
    } else if (view === 'degraded') {
      footerText = 'MongoDB handshake needs attention';
    } else if (view === 'offline') {
      footerText = 'Waiting for the API to respond';
    }
    dom.fixFootText.textContent = footerText;
  }

  function renderFooter() {
    const body = state.health?.body || null;
    dom.versionLabel.textContent = body?.version ? `v${body.version}` : 'v1.0.0';
    const when = state.health ? new Date(state.health.fetchedAt) : new Date();
    dom.footerTime.textContent = formatFooterTime(when);
    dom.footerTime.title = when.toLocaleString();
  }

  let toastTimer = null;

  function showToast(message, kind = 'success') {
    dom.toastRegion.replaceChildren();

    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.dataset.kind = kind;
    toast.dataset.show = 'false';

    const dot = document.createElement('span');
    dot.className = 'toast-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = message;

    toast.append(dot, text);
    dom.toastRegion.append(toast);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        toast.dataset.show = 'true';
      });
    });

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.dataset.show = 'false';
      setTimeout(() => toast.remove(), 260);
    }, 3200);
  }

  /* ------------------------------------------------------------------------
     Events and boot
     ------------------------------------------------------------------------ */

  function bindEvents() {
    dom.refreshButton.addEventListener('click', () => refreshDashboard({ manual: true }));
    dom.addCheckForm.addEventListener('submit', handleAdd);

    dom.checkList.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      const row = target.closest('.check-item');
      if (!row) return;

      if (target.closest('.check-toggle')) {
        handleToggle(row.dataset.id);
      } else if (target.closest('.delete-btn')) {
        handleDelete(row.dataset.id);
      }
    });

    const navItems = Array.from(document.querySelectorAll('.nav-item'));
    navItems.forEach((item) => {
      item.addEventListener('click', () => {
        navItems.forEach((candidate) => candidate.classList.toggle('is-active', candidate === item));
      });
    });

    setInterval(() => {
      const idle =
        !document.hidden &&
        !state.loading &&
        !state.adding &&
        state.toggling.size === 0 &&
        state.deleting.size === 0;
      if (idle) refreshDashboard({ manual: false });
    }, 30000);
  }

  bindEvents();
  refreshDashboard({ manual: false });
})();
