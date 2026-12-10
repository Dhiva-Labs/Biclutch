'use strict';
/* global biclutchPages */

const page = document.body.dataset.page;
const call = (ch, ...args) => biclutchPages.invoke(ch, ...args);
const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function letterTile(url) {
  const t = el('div', 'fav-tile');
  try { t.textContent = new URL(url).hostname.replace(/^www\./, '')[0].toUpperCase(); }
  catch { t.textContent = '?'; }
  return t;
}

function fmtBytes(n) {
  if (!n && n !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

function fmtDate(ts) {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const go = (url) => call('pages:navigate', url);

/* ================= agent connection (welcome + settings) ================= */
const TOKEN_MASK = '•'.repeat(16);
const flashTimers = new WeakMap();

function flash(btn, text) {
  if (!btn.dataset.label) btn.dataset.label = btn.textContent;
  btn.textContent = text;
  clearTimeout(flashTimers.get(btn));
  flashTimers.set(btn, setTimeout(() => { btn.textContent = btn.dataset.label; }, 1400));
}

function wireCopy(btn, getText) {
  btn.addEventListener('click', async () => {
    const text = getText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      flash(btn, 'Copied');
    } catch {
      flash(btn, 'Copy failed');
    }
  });
}

function endpointOf(info) {
  if (info.url) return info.url;
  return info.port ? `http://127.0.0.1:${info.port}/mcp` : '';
}

function mcpJsonText(info) {
  const j = info && info.mcpJson;
  if (!j) return '';
  return typeof j === 'string' ? j : JSON.stringify(j, null, 2);
}

// The command and the JSON embed the token, so they stay masked until Reveal.
function hideToken(text, token) {
  return token ? String(text).split(token).join(TOKEN_MASK) : String(text);
}

/** Paints connectionInfo() into the elements named in `ids`. */
function connectionPanel(ids) {
  let info = null;
  let revealed = false;
  const token = () => (info && info.token) || '';
  const shown = (text) => (revealed ? text : hideToken(text, token()));

  function paint() {
    const status = $(ids.status);
    status.classList.toggle('ok', !!(info && info.running));
    status.classList.toggle('bad', !!(info && !info.running && info.error));
    if (!info) { status.textContent = 'Unavailable'; return; }
    status.textContent = info.running ? `Running on ${endpointOf(info)}`
      : info.error ? String(info.error) : 'Not running';
    $(ids.endpoint).textContent = endpointOf(info);
    $(ids.token).textContent = !token() ? 'Not created yet' : revealed ? token() : TOKEN_MASK;
    $(ids.reveal).textContent = revealed ? 'Hide' : 'Reveal';
    $(ids.command).textContent = shown(info.claudeCodeCommand || '');
    if (ids.json) $(ids.json).textContent = shown(mcpJsonText(info));
  }

  $(ids.reveal).addEventListener('click', () => { revealed = !revealed; paint(); });
  wireCopy($(ids.tokenCopy), token);
  wireCopy($(ids.commandCopy), () => (info && info.claudeCodeCommand) || '');
  if (ids.json) wireCopy($(ids.jsonCopy), () => mcpJsonText(info));

  return { set(next) { info = next || null; paint(); } };
}

/* ================= welcome ================= */
if (page === 'welcome') {
  const panel = connectionPanel({
    status: 'w-status', endpoint: 'w-endpoint', token: 'w-token', reveal: 'w-token-reveal',
    tokenCopy: 'w-token-copy', command: 'w-command', commandCopy: 'w-command-copy',
    json: 'w-json', jsonCopy: 'w-json-copy',
  });
  const choices = [$('choose-browse'), $('choose-agents')];

  call('pages:boot').then((b) => {
    if (!b.productName) return;
    document.title = `Welcome to ${b.productName}`;
    document.querySelectorAll('.product-name').forEach((n) => { n.textContent = b.productName; });
  });

  const choose = async (btn, mode) => {
    for (const c of choices) { c.disabled = true; c.classList.toggle('selected', c === btn); }
    $('choose-error').hidden = true;
    try {
      return await call('pages:set-mode', mode);
    } catch (err) {
      for (const c of choices) { c.disabled = false; c.classList.remove('selected'); }
      $('choose-error').textContent = 'Could not save your choice. Try again.';
      $('choose-error').hidden = false;
      throw err;
    }
  };

  $('choose-browse').addEventListener('click', () => {
    choose($('choose-browse'), 'browse').then(() => go('biclutch://home'), () => { });
  });
  $('choose-agents').addEventListener('click', () => {
    choose($('choose-agents'), 'agents').then((info) => {
      panel.set(info);
      $('step-choose').hidden = true;
      $('step-connect').hidden = false;
      window.scrollTo(0, 0);
    }, () => { });
  });
  $('start-browsing').addEventListener('click', () => go('biclutch://home'));
}

/* ================= home ================= */
if (page === 'home') {
  $('search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('q').value.trim();
    if (v) go(v);
  });
  // Letter tiles get a stable per-site hue so the grid is easy to scan.
  const hueOf = (host) => [...host].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  const letterFor = (tile, host) => {
    tile.textContent = (host[0] || '·').toUpperCase();
    tile.classList.add('letter');
    tile.style.background = `hsl(${hueOf(host)} 55% 48%)`;
  };
  call('pages:top-sites').then((sites) => {
    const dial = $('dial');
    for (const s of sites) {
      let host = '';
      try { host = new URL(s.url).hostname.replace(/^www\./, ''); } catch { /* keep blank */ }
      const a = el('a');
      a.href = s.url;
      a.title = s.title ? `${s.title}\n${host}` : host;
      const tile = el('div', 'tile');
      if (s.favicon) {
        const img = el('img');
        img.alt = '';
        img.src = s.favicon;
        img.onerror = () => { img.remove(); letterFor(tile, host); };
        tile.appendChild(img);
      } else {
        letterFor(tile, host);
      }
      const t = el('div', 't', host || s.title);
      a.append(tile, t);
      a.addEventListener('click', (e) => { e.preventDefault(); go(s.url); });
      dial.appendChild(a);
    }
  });
  call('pages:stats').then(({ blockedTotal, adblockEnabled }) => {
    const stat = $('stat');
    stat.classList.toggle('off', !adblockEnabled);
    if (!adblockEnabled) $('stat-text').textContent = 'Ad & tracker blocking is off';
    else {
      const b = el('b', null, Number(blockedTotal || 0).toLocaleString());
      $('stat-text').append(b, ' ads & trackers blocked so far');
    }
    stat.hidden = false;
  });
}

/* ================= settings ================= */
if (page === 'settings') {
  let boot;
  const save = (patch) => call('pages:set-settings', patch);

  function renderAllowlist(list) {
    const box = $('allowlist');
    box.textContent = '';
    $('allowlistRow').style.display = list.length ? '' : 'none';
    list.forEach((host) => {
      const chip = el('span', 'chip', host);
      const x = el('button', null, '✕');
      x.addEventListener('click', async () => {
        const next = list.filter((h) => h !== host);
        await save({ adblockAllowlist: next });
        renderAllowlist(next);
      });
      chip.appendChild(x);
      box.appendChild(chip);
    });
  }

  const booted = call('pages:boot');
  booted.then((b) => {
    boot = b;
    const s = b.settings;
    for (const e of b.searchEngines) {
      const o = el('option', null, e.name); o.value = e.id; $('searchEngine').appendChild(o);
    }
    for (const p of b.dohProviders) {
      const o = el('option', null, p.name); o.value = p.id; $('dohProvider').appendChild(o);
    }
    const custom = el('option', null, 'Custom…'); custom.value = 'custom'; $('dohProvider').appendChild(custom);

    $('searchEngine').value = s.searchEngine;
    $('theme').value = s.theme;
    $('restoreSession').checked = s.restoreSession;
    $('adblockEnabled').checked = s.adblockEnabled;
    if (!b.adblockReady) $('adblockStatus').textContent = 'Engine missing — reinstall Biclutch';
    $('dohMode').value = s.doh.mode;
    $('dohProvider').value = s.doh.provider;
    $('dohCustom').value = s.doh.customUrl || '';
    $('dohCustomRow').hidden = s.doh.provider !== 'custom';
    $('httpsOnly').checked = s.httpsOnly;
    $('downloadDir').textContent = b.downloadDir;
    $('turboSegments').value = String(s.turboSegments);
    renderAllowlist(s.adblockAllowlist || []);
  });

  $('searchEngine').addEventListener('change', () => save({ searchEngine: $('searchEngine').value }));
  $('theme').addEventListener('change', () => save({ theme: $('theme').value }));
  $('restoreSession').addEventListener('change', () => save({ restoreSession: $('restoreSession').checked }));
  $('adblockEnabled').addEventListener('change', () => save({ adblockEnabled: $('adblockEnabled').checked }));
  $('httpsOnly').addEventListener('change', () => save({ httpsOnly: $('httpsOnly').checked }));
  $('turboSegments').addEventListener('change', () => save({ turboSegments: Number($('turboSegments').value) }));
  const dohSave = () => save({
    doh: { mode: $('dohMode').value, provider: $('dohProvider').value, customUrl: $('dohCustom').value.trim() },
  });
  $('dohMode').addEventListener('change', dohSave);
  $('dohProvider').addEventListener('change', () => { $('dohCustomRow').hidden = $('dohProvider').value !== 'custom'; dohSave(); });
  $('dohCustom').addEventListener('change', dohSave);
  $('chooseDir').addEventListener('click', async () => { $('downloadDir').textContent = await call('pages:choose-download-dir'); });
  $('setDefault').addEventListener('click', async () => {
    const ok = await call('pages:set-default');
    $('setDefault').textContent = ok ? 'Done ✓' : 'Failed — set in system settings';
  });
  $('clearCache').addEventListener('click', async (e) => { await call('pages:clear-data', { cache: true }); e.target.textContent = 'Cache ✓'; });
  $('clearCookies').addEventListener('click', async (e) => { await call('pages:clear-data', { cookies: true }); e.target.textContent = 'Cookies ✓'; });
  $('clearHistory').addEventListener('click', async (e) => { await call('pages:clear-data', { history: true }); e.target.textContent = 'History ✓'; });

  /* agents */
  const panel = connectionPanel({
    status: 'agentStatus', endpoint: 'agentEndpoint', token: 'agentToken', reveal: 'agentTokenReveal',
    tokenCopy: 'agentTokenCopy', command: 'agentCommand', commandCopy: 'agentCommandCopy',
  });
  let agentMode = null;
  let blocked = [];

  // pages:agents-blocked and connectionInfo() may or may not echo the saved list.
  const hostsFrom = (result, fallback) => {
    if (Array.isArray(result)) return result;
    if (result && Array.isArray(result.blockedHosts)) return result.blockedHosts;
    if (result && result.agents && Array.isArray(result.agents.blockedHosts)) return result.agents.blockedHosts;
    return Array.isArray(fallback) ? fallback : [];
  };

  // Same cleanup as normalizeHost() in src/main/agent/policy.js, which pages
  // cannot load; the main process validates the list again.
  const cleanHost = (value) => {
    const host = String(value || '').trim().toLowerCase()
      .replace(/^[a-z]+:\/\//, '')
      .replace(/[/?#:].*$/, '')
      .replace(/^\*\./, '')
      .replace(/^\.+|\.+$/g, '');
    return /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host) ? host : '';
  };

  function renderBlocked() {
    const box = $('blockedList');
    box.textContent = '';
    if (!blocked.length) box.appendChild(el('div', 'sub', 'No blocked sites'));
    for (const host of blocked) {
      const chip = el('span', 'chip', host);
      const x = el('button', null, '✕');
      x.type = 'button';
      x.title = `Unblock ${host}`;
      x.addEventListener('click', () => saveBlocked(blocked.filter((h) => h !== host)));
      chip.appendChild(x);
      box.appendChild(chip);
    }
  }

  async function saveBlocked(next) {
    $('blockedHint').textContent = '';
    try {
      blocked = hostsFrom(await call('pages:agents-blocked', next), next);
    } catch {
      $('blockedHint').textContent = 'Could not save. Try again.';
    }
    renderBlocked();
  }

  function renderAgents(mode, info) {
    agentMode = mode === 'agents' || mode === 'browse' ? mode : null;
    $('agentMode').value = agentMode || '';
    const on = agentMode === 'agents';
    document.querySelectorAll('#agentsCard .agents-only').forEach((r) => { r.hidden = !on; });
    $('agentModeSub').textContent = on ? 'Hand a tab to your agent with the two-rings button.'
      : agentMode === 'browse' ? 'Agents are off. Nothing listens on your computer.'
        : 'Pick how you want to use agents.';
    if (on) panel.set(info);
    renderBlocked();
  }

  const modeOf = (info, fallback) => (info && typeof info.mode !== 'undefined' ? info.mode : fallback);

  Promise.all([booted, call('pages:agents-info').catch(() => null)]).then(([b, info]) => {
    const agents = (b.settings && b.settings.agents) || {};
    blocked = hostsFrom(info, agents.blockedHosts);
    renderAgents(modeOf(info, b.settings && b.settings.mode), info);
  });

  $('agentMode').addEventListener('change', async () => {
    const sel = $('agentMode');
    const mode = sel.value;
    sel.disabled = true;
    try {
      const info = await call('pages:set-mode', mode);
      blocked = hostsFrom(info, blocked);
      renderAgents(modeOf(info, mode), info);
    } catch {
      sel.value = agentMode || '';
      $('agentModeSub').textContent = 'Could not change the mode. Try again.';
    } finally {
      sel.disabled = false;
    }
  });

  $('agentTokenRegen').addEventListener('click', async () => {
    const btn = $('agentTokenRegen');
    if (!confirm('Regenerate the token? Connected agents will need the new token.')) return;
    try {
      panel.set(await call('pages:agents-regenerate-token'));
      flash(btn, 'Done');
    } catch {
      flash(btn, 'Failed');
    }
  });

  $('blockedForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('blockedInput');
    const host = cleanHost(input.value);
    if (!host) { $('blockedHint').textContent = 'Enter a site like example.com'; return; }
    input.value = '';
    if (blocked.includes(host)) { $('blockedHint').textContent = ''; return; }
    await saveBlocked([...blocked, host]);
  });
}

/* ================= history ================= */
if (page === 'history') {
  const render = async () => {
    const items = await call('pages:history', $('q').value);
    const list = $('list');
    list.textContent = '';
    $('count').textContent = items.length ? `${items.length} entries` : '';
    if (!items.length) { list.appendChild(el('div', 'empty', 'No history')); return; }
    for (const it of items) {
      const row = el('div', 'row');
      row.appendChild(letterTile(it.url));
      const grow = el('div', 'grow');
      const a = el('a', 'label', it.title || it.url);
      a.href = '#';
      a.addEventListener('click', (e) => { e.preventDefault(); go(it.url); });
      grow.appendChild(a);
      grow.appendChild(el('div', 'sub', it.url));
      row.appendChild(grow);
      row.appendChild(el('div', 'sub', fmtDate(it.ts)));
      const del = el('button', 'small', '✕');
      del.title = 'Remove from history';
      del.addEventListener('click', async () => { await call('pages:history-delete', it.url); render(); });
      row.appendChild(del);
      list.appendChild(row);
    }
  };
  $('q').addEventListener('input', render);
  $('clearAll').addEventListener('click', async () => { await call('pages:history-clear'); render(); });
  render();
}

/* ================= bookmarks ================= */
if (page === 'bookmarks') {
  const render = async () => {
    const items = await call('pages:bookmarks');
    const list = $('list');
    list.textContent = '';
    $('count').textContent = items.length ? `${items.length} saved` : '';
    if (!items.length) { list.appendChild(el('div', 'empty', 'No bookmarks yet — press Ctrl+D on any page')); return; }
    for (const it of [...items].sort((a, b) => b.added - a.added)) {
      const row = el('div', 'row');
      row.appendChild(letterTile(it.url));
      const grow = el('div', 'grow');
      const a = el('a', 'label', it.title || it.url);
      a.href = '#';
      a.addEventListener('click', (e) => { e.preventDefault(); go(it.url); });
      grow.appendChild(a);
      grow.appendChild(el('div', 'sub', it.url));
      row.appendChild(grow);
      const del = el('button', 'small', '✕');
      del.title = 'Delete bookmark';
      del.addEventListener('click', async () => { await call('pages:bookmark-delete', it.id); render(); });
      row.appendChild(del);
      list.appendChild(row);
    }
  };
  render();
}

/* ================= downloads ================= */
if (page === 'downloads') {
  const STATE_LABEL = {
    running: 'Downloading', paused: 'Paused', done: 'Completed',
    cancelled: 'Cancelled', interrupted: 'Failed',
  };
  let timer;
  const render = async () => {
    const items = await call('pages:downloads');
    const list = $('list');
    list.textContent = '';
    $('count').textContent = items.length ? `${items.length}` : '';
    if (!items.length) { list.appendChild(el('div', 'empty', 'No downloads yet')); return; }
    for (const it of items) {
      const row = el('div', 'row');
      const grow = el('div', 'grow');
      const name = el('div', 'label', it.filename + (it.kind === 'turbo' ? '  ⚡' : ''));
      grow.appendChild(name);
      const bits = [STATE_LABEL[it.state] || it.state];
      if (it.state === 'running') {
        bits.push(`${fmtBytes(it.received)}${it.size ? ' / ' + fmtBytes(it.size) : ''}`);
        if (it.speed) bits.push(`${fmtBytes(it.speed)}/s`);
        if (it.kind === 'turbo' && it.segments > 1) bits.push(`${it.segments} connections`);
      } else if (it.state === 'done') {
        bits.push(fmtBytes(it.size || it.received));
      } else if (it.error) {
        bits.push(it.error);
      }
      grow.appendChild(el('div', 'sub', bits.join(' · ')));
      if (it.state === 'running' || it.state === 'paused') {
        const bar = el('div', 'progress');
        const fill = el('div');
        fill.style.width = it.size ? `${Math.min(100, (it.received / it.size) * 100)}%` : '10%';
        bar.appendChild(fill);
        grow.appendChild(bar);
      }
      row.appendChild(grow);
      const actions = el('div', 'actions');
      const btn = (label, act, cls) => {
        const b = el('button', 'small' + (cls ? ' ' + cls : ''), label);
        b.addEventListener('click', async () => { await call('pages:download-action', { id: it.id, action: act }); render(); });
        actions.appendChild(b);
      };
      if (it.state === 'running') { btn('Pause', 'pause'); btn('Cancel', 'cancel', 'danger'); }
      else if (it.state === 'paused') { btn('Resume', 'resume', 'primary'); btn('Cancel', 'cancel', 'danger'); }
      else if (it.state === 'interrupted' && it.kind === 'turbo') { btn('Retry', 'resume', 'primary'); btn('Remove', 'remove'); }
      else if (it.state === 'done') { btn('Open', 'open', 'primary'); btn('Folder', 'show'); btn('Remove', 'remove'); }
      else { btn('Remove', 'remove'); }
      row.appendChild(actions);
      list.appendChild(row);
    }
  };
  $('clearDone').addEventListener('click', async () => { await call('pages:downloads-clear'); render(); });
  render();
  timer = setInterval(render, 700);
  window.addEventListener('beforeunload', () => clearInterval(timer));
}

/* ================= about ================= */
if (page === 'about') {
  call('pages:boot').then((b) => {
    document.title = 'About ' + b.productName;
    $('product').textContent = b.productName;
    $('version').textContent = `Version ${b.versions.app}`;
    const box = $('versions');
    const kv = (k, v) => {
      const row = el('div', 'kv');
      row.appendChild(el('span', null, k));
      row.appendChild(el('span', null, v));
      box.appendChild(row);
    };
    kv('Chromium', b.versions.chrome);
    kv('Electron', b.versions.electron);
    kv('Node.js', b.versions.node);
  });
  document.querySelectorAll('.go').forEach((b) => b.addEventListener('click', () => go(b.dataset.url)));
}

/* ================= reader ================= */
if (page === 'reader') {
  const id = location.hash.slice(1);
  let size = 17;
  call('pages:reader-get', id).then((article) => {
    if (!article) {
      $('title').textContent = 'Article unavailable';
      $('meta').textContent = 'Reader view could not load this article.';
      return;
    }
    document.title = article.title;
    $('title').textContent = article.title;
    const mins = article.length ? Math.max(1, Math.round(article.length / 1100)) : 0;
    $('meta').textContent = [article.siteName, article.byline, mins ? `${mins} min read` : '']
      .filter(Boolean).join(' · ');
    // CSP on this page blocks script execution from injected content.
    $('article').innerHTML = article.content;
    $('open-original').addEventListener('click', () => go(article.url));
  });
  $('font-plus').addEventListener('click', () => {
    size = Math.min(24, size + 1);
    document.documentElement.style.setProperty('--reader-size', size + 'px');
  });
  $('font-minus').addEventListener('click', () => {
    size = Math.max(13, size - 1);
    document.documentElement.style.setProperty('--reader-size', size + 'px');
  });
  $('theme-cycle').addEventListener('click', () => document.body.classList.toggle('sepia'));
}
