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

// Electron prefixes errors thrown by an ipcMain handler; show only the message.
function errText(err) {
  const msg = String((err && err.message) || err || '')
    .replace(/^Error invoking remote method '[^']*': /, '')
    .replace(/^[A-Za-z]*Error: /, '');
  return msg || 'Something went wrong.';
}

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
    if (ids.notice) {
      const notice = typeof info.notice === 'string' ? info.notice : '';
      $(ids.notice).textContent = notice;
      $(ids.notice).hidden = !notice;
    }
    $(ids.endpoint).textContent = endpointOf(info);
    $(ids.token).textContent = !token() ? 'Not created yet' : revealed ? token() : TOKEN_MASK;
    $(ids.reveal).textContent = revealed ? 'Hide' : 'Reveal';
    $(ids.command).textContent = shown(info.claudeCodeCommand || '');
    if (ids.stdio) $(ids.stdio).textContent = shown(info.claudeCodeStdioCommand || '');
    if (ids.json) $(ids.json).textContent = shown(mcpJsonText(info));
    if (ids.desktopJson) $(ids.desktopJson).textContent = shown(info.desktopJson || '');
  }

  $(ids.reveal).addEventListener('click', () => { revealed = !revealed; paint(); });
  wireCopy($(ids.tokenCopy), token);
  wireCopy($(ids.commandCopy), () => (info && info.claudeCodeCommand) || '');
  if (ids.stdio) wireCopy($(ids.stdioCopy), () => (info && info.claudeCodeStdioCommand) || '');
  if (ids.json) wireCopy($(ids.jsonCopy), () => mcpJsonText(info));
  if (ids.desktopJson) wireCopy($(ids.desktopJsonCopy), () => (info && info.desktopJson) || '');

  return { set(next) { info = next || null; paint(); } };
}

/* ================= welcome ================= */
if (page === 'welcome') {
  const panel = connectionPanel({
    status: 'w-status', notice: 'w-notice', endpoint: 'w-endpoint', token: 'w-token', reveal: 'w-token-reveal',
    tokenCopy: 'w-token-copy', command: 'w-command', commandCopy: 'w-command-copy',
    stdio: 'w-stdio', stdioCopy: 'w-stdio-copy', json: 'w-json', jsonCopy: 'w-json-copy',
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
  $('w-connect-apps').addEventListener('click', () => go('biclutch://connect'));
}

/* ================= assistant panel ================= */
if (page === 'panel') {
  const list = $('pn-list');
  const scroller = $('pn-scroll');
  const input = $('pn-input');
  const sendBtn = $('pn-send');
  const working = $('pn-working');

  let meta = null;          // last pages:assistant-state (header, setup and tab fields)
  let busy = false;
  let stopping = false;
  let loaded = false;       // events that arrive before the first snapshot are already in it
  let liveText = null;      // the assistant message that text deltas go into
  let pendingReset = false; // "New chat" during a run: reset once it has stopped
  let discarding = false;   // after a reset, late events of the old run are dropped until the next start
  let stick = true;         // follow new content unless the person scrolled up to read
  const pendingTools = [];  // tool lines still waiting for their result, oldest first

  const hostOf = (url) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return ''; } };

  // What a tool step looks like to the person. Typed text is never shown.
  function toolLabel(name, args) {
    const a = args && typeof args === 'object' ? args : {};
    const where = typeof a.url === 'string' ? hostOf(a.url) || a.url : '';
    switch (name) {
      case 'list_tabs': return 'Checking which tabs it can use';
      case 'open_tab':
        if (a.background === true) return where ? `Opening ${where} in the background` : 'Opening a background tab';
        return where ? `Opening ${where}` : 'Opening a tab';
      case 'navigate':
        if (a.action === 'back') return 'Going back';
        if (a.action === 'forward') return 'Going forward';
        if (a.action === 'reload') return 'Reloading the page';
        return where ? `Going to ${where}` : 'Going to a page';
      case 'snapshot': return 'Looking at the page';
      case 'click': return 'Clicking';
      case 'type': return 'Typing';
      case 'press_key': return typeof a.key === 'string' && a.key ? `Pressing ${a.key}` : 'Pressing a key';
      case 'select_option': return 'Choosing an option';
      case 'scroll': return a.direction === 'up' ? 'Scrolling up' : 'Scrolling down';
      case 'read_page': return 'Reading the page';
      case 'wait_for': return typeof a.text === 'string' && a.text ? `Waiting for "${a.text}"` : 'Waiting';
      case 'screenshot': return 'Taking a screenshot';
      case 'release_tab': return 'Giving the tab back';
      case 'fill_form': return 'Filling in a form';
      case 'upload_file': return 'Uploading files';
      case 'click_at': return 'Clicking';
      case 'hover': return 'Moving the mouse';
      case 'drag': return 'Dragging';
      case 'find': return typeof a.text === 'string' && a.text ? `Looking for "${a.text}"` : 'Looking for something';
      case 'handle_dialog': return a.accept === true ? 'Answering OK to a dialog' : 'Dismissing a dialog';
      case 'list_downloads': return 'Checking downloads';
      case 'bring_to_front': return 'Bringing the tab to the front';
      default: return String(name || 'Working');
    }
  }

  /* ---- scrolling ---- */
  const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
  scroller.addEventListener('scroll', () => { stick = nearBottom(); });
  function scrollDown(force) {
    if (force) stick = true;
    if (stick) scroller.scrollTop = scroller.scrollHeight;
  }

  /* ---- messages (always text, never HTML) ---- */
  function addMessage(role, text) {
    const m = el('div', `msg ${role}`, text);
    list.appendChild(m);
    return m;
  }

  function addNote(text) { return addMessage('note', text); }

  function toolLine(label) {
    const row = el('div', 'msg tool pending');
    const mark = el('span', 'tool-mark');
    const body = el('span', 'tool-body');
    body.append(el('span', 'tool-label', label), el('span', 'tool-detail'));
    row.append(mark, body);
    return row;
  }

  function settleTool(row, name, ok, summary) {
    row.classList.remove('pending');
    row.classList.toggle('ok', !!ok);
    row.classList.toggle('bad', !ok);
    const mark = row.querySelector('.tool-mark');
    mark.textContent = ok ? '✓' : '✗';
    const detail = [String(name || ''), summary ? String(summary) : ''].filter(Boolean).join(' · ');
    row.querySelector('.tool-detail').textContent = detail;
    row.title = detail;
  }

  function addTool(name, args) {
    const row = toolLine(toolLabel(name, args));
    list.appendChild(row);
    pendingTools.push({ name, row });
  }

  function finishTool(name, ok, summary) {
    const i = pendingTools.findIndex((t) => t.name === name);
    let row;
    if (i >= 0) {
      row = pendingTools[i].row;
      pendingTools.splice(i, 1);
    } else {
      row = toolLine(toolLabel(name));
      list.appendChild(row);
    }
    settleTool(row, name, ok, summary);
  }

  // A run that ends leaves no spinner behind.
  function endPendingTools() {
    for (const { row } of pendingTools.splice(0)) row.classList.replace('pending', 'ended');
  }

  /* ---- state ---- */
  function renderWorking() {
    working.hidden = !busy || !!liveText || pendingTools.length > 0;
  }

  function renderControls() {
    const configured = !!(meta && meta.configured);
    const empty = !list.firstChild;
    $('pn-setup').hidden = !meta || configured;
    $('pn-hello').hidden = !meta || !configured || !empty || busy;
    input.disabled = !configured;
    input.placeholder = configured ? 'Ask the assistant' : 'Set up the assistant first';
    sendBtn.textContent = busy ? (stopping ? 'Stopping' : 'Stop') : 'Send';
    sendBtn.classList.toggle('primary', !busy);
    sendBtn.classList.toggle('stop', busy);
    sendBtn.disabled = busy ? stopping : !configured;
    sendBtn.title = busy ? 'Stop the assistant' : 'Send (Enter)';
    renderWorking();
  }

  function setBusy(on) {
    busy = !!on;
    if (!busy) stopping = false;
    renderControls();
  }

  function renderTab(tab) {
    const t = tab && typeof tab === 'object' ? tab : null;
    const url = t ? String(t.url || '') : '';
    const web = /^https?:/i.test(url);
    let where = '';
    if (web) where = hostOf(url);
    else if (url.startsWith('biclutch:')) where = 'Biclutch page';
    else if (url) where = url.split(':')[0] + ' page';
    $('pn-tab-title').textContent = t ? String(t.title || url || 'Untitled') : 'No tab';
    $('pn-tab-host').textContent = where;
    $('pn-tab').title = t ? [t.title, url].filter(Boolean).join('\n') : '';
    const access = t && (t.access === 'shared' || t.access === 'agent') ? t.access : null;
    const badge = $('pn-tab-state');
    badge.hidden = !access;
    badge.classList.toggle('shared', access === 'shared');
    badge.classList.toggle('opened', access === 'agent');
    // An 'agent' tab may have been opened by the assistant or by another agent.
    badge.textContent = access === 'shared' ? 'handed over' : access === 'agent' ? 'opened by an agent' : '';
    badge.title = access ? 'The assistant can use this tab' : '';
    $('pn-handoff').hidden = !t || !!access || !web;
  }

  function applyMeta(s) {
    if (!s || typeof s !== 'object') return;
    meta = s;
    $('pn-model').textContent = !s.configured ? 'Not set up yet'
      : [s.providerLabel, s.model].filter(Boolean).join(' · ');
    // What is missing, in the main process's words (a key, a model, a local server to confirm).
    const why = !s.configured && typeof s.error === 'string' ? s.error : '';
    $('pn-setup-why').textContent = why;
    $('pn-setup-why').hidden = !why;
    $('pn-weak').hidden = !s.keyWeak;
    renderTab(s.tab);
    renderControls();
  }

  function renderSnapshot(s) {
    applyMeta(s);
    list.textContent = '';
    liveText = null;
    pendingTools.length = 0;
    const messages = Array.isArray(s && s.messages) ? s.messages : [];
    for (const m of messages) {
      if (!m || typeof m !== 'object') continue;
      const text = typeof m.text === 'string' ? m.text : '';
      if (m.role === 'tool') {
        const done = typeof m.ok === 'boolean';
        // A step still running carries its arguments as JSON text; a finished one, its summary.
        let args = null;
        if (!done && text) { try { args = JSON.parse(text); } catch { /* label without them */ } }
        const row = toolLine(toolLabel(m.name, args));
        list.appendChild(row);
        if (done) settleTool(row, m.name, m.ok, text);
        else pendingTools.push({ name: m.name, row });
      } else if (m.role === 'user' || m.role === 'assistant' || m.role === 'error') {
        addMessage(m.role, text);
      }
    }
    busy = !!(s && s.busy);
    // Mid-run, deltas continue the assistant message the snapshot ends with.
    const last = list.lastElementChild;
    if (busy && last && last.classList.contains('assistant')) liveText = last;
    if (!busy) endPendingTools();
    setBusy(busy);
    scrollDown(true);
  }

  const refreshMeta = () => call('pages:assistant-state').then(applyMeta, () => { });

  /* ---- events ---- */
  function onEvent(ev) {
    if (!ev || typeof ev !== 'object' || !loaded) return;
    if (ev.type === 'start') discarding = false;
    if (discarding && ev.type !== 'tab') {
      if (ev.type === 'done') setBusy(false);
      return;
    }
    switch (ev.type) {
      case 'start':
        liveText = null;
        setBusy(true);
        break;
      case 'text':
        if (typeof ev.delta !== 'string' || !ev.delta) return;
        if (!liveText) liveText = addMessage('assistant', '');
        liveText.append(ev.delta);
        break;
      case 'tool':
        liveText = null;
        addTool(ev.name, ev.args);
        break;
      case 'tool_result':
        liveText = null;
        finishTool(ev.name, ev.ok, ev.summary);
        break;
      case 'error':
        liveText = null;
        addMessage('error', String(ev.message || 'Something went wrong.'));
        break;
      case 'done':
        liveText = null;
        endPendingTools();
        if (ev.stopReason === 'stopped') addNote('Stopped');
        setBusy(false);
        if (pendingReset) newChat();
        break;
      case 'tab':
        renderTab(ev.tab);
        // A tab switch often follows a visit to Settings, so pick up provider changes too.
        refreshMeta();
        return;
      default:
        return;
    }
    renderControls();
    scrollDown(false);
  }

  /* ---- actions ---- */
  function autosize() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight + 2, 160)}px`;
  }

  // After a call settles, trust the snapshot about whether a run is still going.
  async function syncBusy() {
    try {
      const s = await call('pages:assistant-state');
      if (!s) return; // the panel is closing
      applyMeta(s);
      if (!s.busy && busy) {
        setBusy(false);
        if (pendingReset) newChat();
      }
    } catch { /* keep the current view */ }
  }

  async function send() {
    const text = input.value.trim();
    if (!text || busy || !(meta && meta.configured)) return;
    const mine = addMessage('user', text);
    input.value = '';
    autosize();
    setBusy(true);
    scrollDown(true);
    try {
      await call('pages:assistant-send', text);
    } catch (err) {
      mine.remove();
      if (!input.value) { input.value = text; autosize(); }
      addMessage('error', errText(err));
      scrollDown(true);
    }
    await syncBusy();
  }

  async function stop() {
    if (!busy || stopping) return;
    stopping = true;
    renderControls();
    try { await call('pages:assistant-stop'); } catch { /* the done event or the snapshot decides */ }
    await syncBusy();
  }

  async function newChat() {
    if (busy) {
      pendingReset = true;
      stop();
      return;
    }
    pendingReset = false;
    try {
      await call('pages:assistant-reset');
    } catch (err) {
      addMessage('error', errText(err));
      scrollDown(true);
      return;
    }
    list.textContent = '';
    liveText = null;
    pendingTools.length = 0;
    discarding = true;
    renderControls();
    input.focus();
  }

  $('pn-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (busy) stop();
    else send();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (!busy) send();
  });
  input.addEventListener('input', autosize);
  $('pn-new').addEventListener('click', () => newChat());
  const openSettings = () => call('pages:assistant-open-settings').catch(() => { });
  $('pn-settings').addEventListener('click', openSettings);
  $('pn-setup-btn').addEventListener('click', openSettings);
  $('pn-handoff').addEventListener('click', async () => {
    const btn = $('pn-handoff');
    btn.disabled = true;
    try {
      const res = await call('pages:assistant-handoff');
      const tab = res && res.tab;
      renderTab(tab);
      // bridge.share explains the refusal (private window, blocked site, the
      // agent connection not running) in a toast in the toolbar.
      if (!tab || !tab.access) {
        addMessage('error', 'This tab wasn\'t handed over. The message in the toolbar says why.');
      }
    } catch (err) {
      addMessage('error', errText(err));
    } finally {
      btn.disabled = false;
      renderControls();
      scrollDown(true);
    }
  });

  window.addEventListener('focus', refreshMeta);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshMeta(); });

  biclutchPages.on('assistant:event', onEvent);
  call('pages:assistant-state').then((s) => {
    renderSnapshot(s);
    loaded = true;
    if (meta && meta.configured) input.focus();
  }, (err) => {
    loaded = true;
    meta = { configured: false };
    renderControls();
    addMessage('error', `The assistant isn't available: ${errText(err)}`);
  });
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
    $('tabWheel').value = s.tabWheel || 'auto';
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
    renderPrivacy(s, b.privacyRuntime);
  });

  /* Settings > Privacy */
  function renderPrivacy(s, runtime) {
    const p = (s && s.privacy) || {};
    const cookies = p.thirdPartyCookies === 'block' ? 'block' : 'allow';
    $('thirdPartyCookies').checked = cookies === 'block';
    $('webrtcProtect').checked = p.webrtc !== 'default';
    $('updateCheck').checked = p.updateCheck === true;
    $('spellcheck').checked = p.spellcheck === true;
    const rt = runtime || {};
    // Third-party frames' own scripts follow the mode Biclutch started with.
    const atLaunch = rt.thirdPartyCookiesAtLaunch === 'block' ? 'block' : 'allow';
    const restart = $('thirdPartyCookiesRestart');
    restart.hidden = atLaunch === cookies;
    // Started with 'block', Chromium itself keeps refusing them until a restart.
    restart.textContent = cookies === 'block'
      ? 'Blocked for new requests now. Restart Biclutch to block them in embedded sites\u2019 scripts too.'
      : 'Still blocked until you restart Biclutch.';
    renderUpdate(rt.update);
  }

  function renderUpdate(u) {
    const status = $('updateStatus');
    const link = $('updateLink');
    link.hidden = true;
    link.removeAttribute('href');
    if (!u || !u.enabled) { status.hidden = true; return; }
    status.hidden = false;
    status.classList.toggle('ok', !!u.available);
    if (u.available && /^https:\/\/github\.com\//.test(u.url || '')) {
      status.textContent = u.text;
      link.href = u.url;
      link.hidden = false;
    } else if (u.error) {
      status.textContent = u.error;
    } else if (u.checkedAt) {
      status.textContent = `You have the latest version (${u.current}). Last checked ${fmtDate(u.checkedAt)}.`;
    } else {
      status.textContent = 'Checking soon.';
    }
  }

  async function savePrivacy(patch, input) {
    input.disabled = true;
    try {
      const res = await save({ privacy: patch });
      if (res && res.privacy) renderPrivacy(res, res.privacyRuntime);
    } finally {
      input.disabled = false;
    }
  }
  $('thirdPartyCookies').addEventListener('change', (e) => savePrivacy({ thirdPartyCookies: e.target.checked ? 'block' : 'allow' }, e.target));
  $('webrtcProtect').addEventListener('change', (e) => savePrivacy({ webrtc: e.target.checked ? 'protect' : 'default' }, e.target));
  $('updateCheck').addEventListener('change', (e) => {
    if (e.target.checked) { $('updateStatus').hidden = false; $('updateStatus').textContent = 'Checking\u2026'; }
    savePrivacy({ updateCheck: e.target.checked }, e.target);
  });
  $('spellcheck').addEventListener('change', (e) => savePrivacy({ spellcheck: e.target.checked }, e.target));

  $('searchEngine').addEventListener('change', () => save({ searchEngine: $('searchEngine').value }));
  $('theme').addEventListener('change', () => save({ theme: $('theme').value }));
  $('restoreSession').addEventListener('change', () => save({ restoreSession: $('restoreSession').checked }));
  $('tabWheel').addEventListener('change', () => save({ tabWheel: $('tabWheel').value }));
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
    status: 'agentStatus', notice: 'agentNotice', endpoint: 'agentEndpoint', token: 'agentToken',
    reveal: 'agentTokenReveal', tokenCopy: 'agentTokenCopy', command: 'agentCommand', commandCopy: 'agentCommandCopy',
    stdio: 'agentStdioCommand', stdioCopy: 'agentStdioCommandCopy',
    json: 'agentJson', jsonCopy: 'agentJsonCopy',
    desktopJson: 'desktopJson', desktopJsonCopy: 'desktopJsonCopy',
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
    if (on) { panel.set(info); refreshDesktop(); }
    $('asModeRow').hidden = on;
    renderRisky(info);
    renderBgEngine(info);
    renderBlocked();
  }

  // connectionInfo().backgroundEngine: whether the Obscura engine that runs
  // background tabs is there. Without it the row says it can't tell.
  function renderBgEngine(info) {
    const engine = info && info.backgroundEngine && typeof info.backgroundEngine === 'object' ? info.backgroundEngine : null;
    const known = !!engine && typeof engine.installed === 'boolean';
    const status = $('agentBgEngine');
    status.classList.toggle('ok', known && engine.installed);
    status.textContent = !known ? 'Unknown'
      : engine.installed ? 'Installed' : 'Not installed — background mode is unavailable';
  }

  /* ask before risky actions, agent activity */
  // connectionInfo().confirmRisky; without it the switch keeps the default (on).
  function renderRisky(info) {
    if (info && typeof info.confirmRisky === 'boolean') $('agentConfirmRisky').checked = info.confirmRisky;
  }

  $('agentConfirmRisky').addEventListener('change', async () => {
    const input = $('agentConfirmRisky');
    const error = $('agentConfirmRiskyError');
    const want = input.checked;
    error.hidden = true;
    input.disabled = true;
    try {
      const info = await call('pages:agents-confirm-risky', want);
      input.checked = info && typeof info.confirmRisky === 'boolean' ? info.confirmRisky : want;
    } catch {
      input.checked = !want;
      error.textContent = 'Could not change this setting. Try again.';
      error.hidden = false;
    } finally {
      input.disabled = false;
    }
  });

  $('agentActivity').addEventListener('click', () => go('biclutch://activity'));

  /* AI apps (biclutch://connect) */
  // How many apps have Biclutch added. Shown whatever the mode, since apps
  // can be set up before agents are turned on; a failed read leaves a hint.
  async function refreshApps() {
    const sub = $('agentApps');
    try {
      const list = await call('pages:clients-list');
      if (!Array.isArray(list)) throw new Error('unexpected answer');
      const on = list.filter((c) => c && typeof c === 'object' && c.connected === true);
      sub.textContent = `${on.length} connected`;
      sub.title = on.map((c) => String(c.name || c.id || '')).filter(Boolean).join(', ');
    } catch {
      sub.textContent = 'Add Biclutch to Claude Code, Cursor, VS Code and more';
      sub.title = '';
    }
  }
  refreshApps();
  $('agentAppsOpen').addEventListener('click', () => go('biclutch://connect'));

  /* Claude Desktop */
  let desktop = null;

  function renderDesktop(errorText) {
    const status = $('desktopStatus');
    const st = desktop && typeof desktop === 'object' ? desktop : null;
    const supported = !!st && st.supported !== false;
    // desktopStatus() reports a config file it can't read or parse in `error`.
    // Adding or removing would then only fail after the person confirmed, so
    // both buttons stay hidden until the file is fixed.
    const configError = supported && typeof st.error === 'string' ? st.error : '';
    // Why it can't be added here (for example from inside a Snap), when the main process says.
    const whyNot = st && !supported ? [st.reason, st.error].find((v) => typeof v === 'string' && v.trim()) || '' : '';
    const bad = errorText || configError;
    status.classList.toggle('ok', !bad && supported && !!st.installed && !st.stale);
    status.classList.toggle('bad', !!bad);
    if (errorText) status.textContent = errorText;
    else if (!st) status.textContent = 'Checking';
    // The line under it already offers the JSON to add by hand.
    else if (!supported && whyNot) status.textContent = whyNot.trim().replace(/\.?$/, '.');
    else if (!supported) status.textContent = 'Claude Desktop isn\'t available for this system. Other MCP clients can use the JSON below.';
    else if (configError) status.textContent = st.path ? `${configError} Config: ${st.path}` : configError;
    else if (st.installed && st.stale) status.textContent = `Added, but for another copy of Biclutch. Add it again to update it. Config: ${st.path}`;
    else if (st.installed) status.textContent = `Added. Restart Claude Desktop to connect. Config: ${st.path}`;
    else if (st.exists) status.textContent = `Not added yet. Config: ${st.path}`;
    else status.textContent = `Claude Desktop's config file wasn't found. Adding Biclutch creates ${st.path}`;
    $('desktopInstall').hidden = !supported || !!configError || (!!st.installed && !st.stale);
    $('desktopRemove').hidden = !supported || !!configError || !st.installed;
  }

  async function refreshDesktop() {
    try {
      desktop = await call('pages:agents-desktop-status');
      renderDesktop();
    } catch (err) {
      renderDesktop(errText(err));
    }
  }

  async function changeDesktop(btn, channel, question) {
    if (!confirm(question)) return;
    btn.disabled = true;
    try {
      desktop = await call(channel);
      renderDesktop();
    } catch (err) {
      renderDesktop(errText(err));
    } finally {
      btn.disabled = false;
    }
  }

  $('desktopInstall').addEventListener('click', () => changeDesktop($('desktopInstall'), 'pages:agents-desktop-install',
    'Add Biclutch to Claude Desktop\'s config? A backup of the file is kept.'));
  $('desktopRemove').addEventListener('click', () => changeDesktop($('desktopRemove'), 'pages:agents-desktop-remove',
    'Remove Biclutch from Claude Desktop\'s config? A backup of the file is kept.'));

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

  // The toolbar switch, Ctrl+Shift+M and the menus change the mode too, so
  // the Agents section follows it while the page is open.
  let modeSyncing = false;
  async function syncMode() {
    const sel = $('agentMode');
    if (document.hidden || sel.disabled || modeSyncing) return;
    modeSyncing = true;
    try {
      const b = await call('pages:boot');
      const mode = b && b.settings ? b.settings.mode : undefined;
      const known = mode === 'agents' || mode === 'browse' ? mode : null;
      if (mode === undefined || known === agentMode || sel.disabled) return;
      const info = await call('pages:agents-info').catch(() => null);
      if (sel.disabled) return; // changed here meanwhile; that change decides
      blocked = hostsFrom(info, blocked);
      renderAgents(modeOf(info, mode), info);
    } catch { /* keep what is shown */ } finally {
      modeSyncing = false;
    }
  }
  let appsAt = Date.now();
  const recheck = () => {
    syncMode();
    // Counting can run the apps' own commands, so not on every focus.
    if (Date.now() - appsAt < 2000) return;
    appsAt = Date.now();
    refreshApps();
  };
  const modeTimer = setInterval(syncMode, 3000);
  window.addEventListener('beforeunload', () => clearInterval(modeTimer));
  window.addEventListener('focus', recheck);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) recheck(); });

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

  /* assistant */
  const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const TEST_HINT = $('asTestResult').textContent;
  let assistant = null;                    // last pages:assistant-settings result
  let loaded = { provider: '', models: [] }; // models fetched with "Load models"
  let asPending = Promise.resolve();

  const presetOf = (id) => {
    const list = assistant && Array.isArray(assistant.presets) ? assistant.presets : [];
    return list.find((p) => p.id === id) || list[0] || null;
  };
  const showsBaseUrl = (p) => !!p && (p.id === 'custom' || !!p.local);
  // An http:// address off this computer: everything sent there can be read on the way.
  const plainHttp = (address) => {
    try {
      const u = new URL(address);
      const host = u.hostname;
      return u.protocol === 'http:' && host !== 'localhost' && host !== '[::1]' && !host.endsWith('.localhost') && !/^127\./.test(host);
    } catch {
      return false;
    }
  };

  function asError(text) {
    $('asError').textContent = text || '';
    $('asErrorRow').hidden = !text;
  }

  function resetTest() {
    const out = $('asTestResult');
    out.textContent = TEST_HINT;
    out.classList.remove('ok', 'bad');
  }

  // Leaves the field the person is typing in alone.
  function setValue(input, value) {
    if (document.activeElement !== input) input.value = value;
  }

  function fillModels(p, current) {
    const claude = p.kind === 'anthropic';
    const models = !claude && loaded.provider === p.id ? loaded.models
      : Array.isArray(p.models) ? p.models : [];
    const sel = $('asModelSelect');
    sel.textContent = '';
    const first = el('option', null, claude && p.defaultModel ? `Default (${p.defaultModel})` : 'Choose a model');
    first.value = '';
    sel.appendChild(first);
    for (const m of models) {
      const o = el('option', null, m);
      o.value = m;
      sel.appendChild(o);
    }
    sel.value = models.includes(current) ? current : '';
    sel.hidden = !models.length;
    $('asLoadModels').hidden = claude;
    $('asModel').placeholder = claude && p.defaultModel ? p.defaultModel : 'Model name';
    $('asModelSub').textContent = claude ? 'Pick a Claude model, or type any model name'
      : models.length ? `${models.length} models from ${p.label}. Pick one, or type a model name`
        : 'Load the provider\'s models, or type a model name';
  }

  function renderAssistant(data) {
    if (!data || !Array.isArray(data.presets) || !data.presets.length) return;
    assistant = data;
    const st = data.settings || {};
    const sel = $('asProvider');
    if (sel.options.length !== data.presets.length) {
      sel.textContent = '';
      for (const p of data.presets) {
        const o = el('option', null, p.label);
        o.value = p.id;
        sel.appendChild(o);
      }
    }
    const p = presetOf(st.provider);
    sel.value = p.id;
    const claude = p.kind === 'anthropic';

    $('asBaseUrlRow').hidden = !showsBaseUrl(p);
    setValue($('asBaseUrl'), st.baseUrl || '');
    $('asBaseUrl').placeholder = p.baseUrl || 'http://127.0.0.1:8080/v1';
    $('asBaseUrlSub').textContent = p.local ? `Leave empty for ${p.baseUrl}` : 'The address of any OpenAI-compatible API';
    $('asBaseUrlPlain').hidden = !showsBaseUrl(p) || !plainHttp(st.baseUrl || p.baseUrl || '');

    // A server on this computer (Ollama, LM Studio, or a custom base URL
    // there) runs the assistant only after the person says they run it. The
    // main process decides which addresses are on this computer.
    const local = !!data.localServer;
    const confirmed = local && !!data.localConfirmed;
    $('asLocalRow').hidden = !local;
    $('asLocalConfirm').hidden = !local || confirmed;
    const localStatus = $('asLocalStatus');
    localStatus.textContent = confirmed ? 'You said you run this server.' : 'The assistant won\'t use it until you confirm.';
    localStatus.classList.toggle('ok', confirmed);

    setValue($('asModel'), st.model || '');
    fillModels(p, st.model || '');

    $('asEffortRow').hidden = !claude;
    $('asFallbacksRow').hidden = !claude;
    $('asEffort').value = EFFORTS.includes(st.effort) ? st.effort : 'high';
    $('asFallbacks').checked = st.fallbacks !== false;

    // Only whether a key is set, and whether it is for this session only,
    // ever reaches this page, never the key.
    const has = !!(data.keys && data.keys[p.id]);
    const session = has && !!(data.sessionKeys && data.sessionKeys[p.id]);
    // A key for a provider without a fixed address works only at the address it was saved for.
    const elsewhere = has && !!(data.keyElsewhere && data.keyElsewhere[p.id]);
    const store = data.keyStore || {};
    const noStore = store.ok === false;
    const sessionOk = store.sessionOnlyAvailable === true;
    // A local server needs no key; a key set for one anyway can still be seen and removed.
    $('asKeyRow').hidden = !!p.local && !has;
    $('asKeyLabel').textContent = p.needsKey ? 'API key' : 'API key (optional)';
    const keyStatus = $('asKeyStatus');
    keyStatus.textContent = elsewhere ? 'The key was saved for another address. Enter it again for this address, or remove it.'
      : session ? 'Key for this session only' : has ? 'Key saved' : 'No key';
    keyStatus.classList.toggle('ok', has && !elsewhere);
    keyStatus.classList.toggle('bad', elsewhere);
    $('asKeyNoStore').hidden = !noStore;
    $('asKeyWeak').hidden = !store.weak || noStore;
    // Without a keyring a key can only be used for this session.
    $('asKeySave').hidden = noStore && sessionOk;
    $('asKeySave').disabled = noStore && !sessionOk;
    $('asKeySession').hidden = !noStore || !sessionOk;
    $('asKeySessionRow').hidden = noStore || !sessionOk;
    $('asKeyClear').hidden = !has;
  }

  function assistantForm() {
    const p = presetOf($('asProvider').value);
    return {
      provider: p ? p.id : $('asProvider').value,
      baseUrl: showsBaseUrl(p) ? $('asBaseUrl').value.trim() : '',
      model: $('asModel').value.trim(),
      effort: $('asEffort').value,
      fallbacks: $('asFallbacks').checked,
    };
  }

  function saveAssistant(patch) {
    asError('');
    resetTest();
    const next = { ...assistantForm(), ...patch };
    asPending = asPending.then(async () => {
      try {
        renderAssistant(await call('pages:assistant-save', next));
      } catch (err) {
        asError(errText(err));
      }
    });
    return asPending;
  }

  call('pages:assistant-settings').then(renderAssistant, (err) => asError(errText(err)));

  $('asProvider').addEventListener('change', () => {
    loaded = { provider: '', models: [] };
    // The old provider's address and model mean nothing to the new one.
    $('asBaseUrl').value = '';
    $('asModel').value = '';
    saveAssistant({ provider: $('asProvider').value, baseUrl: '', model: '' });
  });
  $('asBaseUrl').addEventListener('change', () => {
    loaded = { provider: '', models: [] };
    saveAssistant();
  });
  $('asModelSelect').addEventListener('change', () => {
    $('asModel').value = $('asModelSelect').value;
    saveAssistant();
  });
  $('asModel').addEventListener('change', () => saveAssistant());
  $('asEffort').addEventListener('change', () => saveAssistant());
  $('asFallbacks').addEventListener('change', () => saveAssistant());
  // The address in the form is saved with it, and is the one confirmed.
  $('asLocalConfirm').addEventListener('click', () => saveAssistant({ confirmLocal: true }));

  $('asLoadModels').addEventListener('click', async () => {
    const btn = $('asLoadModels');
    const { provider, baseUrl } = assistantForm();
    btn.disabled = true;
    asError('');
    try {
      const res = await call('pages:assistant-models', { provider, baseUrl });
      const models = Array.isArray(res && res.models) ? res.models.filter((m) => typeof m === 'string' && m) : [];
      loaded = { provider, models };
      if (!models.length) asError('The provider listed no models. Type a model name instead.');
      const p = presetOf(provider);
      if (p && p.id === $('asProvider').value) fillModels(p, $('asModel').value.trim());
    } catch (err) {
      asError(errText(err));
    } finally {
      btn.disabled = false;
    }
  });

  $('asKeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('asKey');
    const key = input.value.trim();
    if (!key) { asError('Paste a key first.'); return; }
    const store = (assistant && assistant.keyStore) || {};
    const noStore = store.ok === false;
    const sessionOnly = noStore || (!$('asKeySessionRow').hidden && $('asKeySessionOnly').checked);
    const provider = $('asProvider').value;
    asError('');
    resetTest();
    try {
      // The key is tied to the saved base URL: one just typed is saved first.
      await asPending;
      const res = await call('pages:assistant-set-key', sessionOnly ? { provider, key, sessionOnly: true } : { provider, key });
      if (sessionOnly && !(res && res.sessionKeys && res.sessionKeys[provider])) {
        // The main process saved the key instead of keeping it for this
        // session only; the person asked for it not to be saved.
        renderAssistant(await call('pages:assistant-clear-key', provider));
        asError('The key couldn\'t be kept for this session only, so it wasn\'t saved.');
        return;
      }
      renderAssistant(res);
      input.value = '';
      flash(noStore ? $('asKeySession') : $('asKeySave'), sessionOnly ? 'Done' : 'Saved');
    } catch (err) {
      asError(errText(err));
    }
  });

  $('asKeyClear').addEventListener('click', async () => {
    const p = presetOf($('asProvider').value);
    const label = p ? p.label : 'this provider';
    // Removing a key kept for this session leaves a saved key under it alone;
    // the status then says "Key saved" and a second Remove deletes that one.
    const session = !!(p && assistant && assistant.sessionKeys && assistant.sessionKeys[p.id]);
    if (!confirm(session ? `Forget the API key for ${label}? It was kept for this session only.`
      : `Remove the saved API key for ${label}?`)) return;
    asError('');
    resetTest();
    try {
      renderAssistant(await call('pages:assistant-clear-key', $('asProvider').value));
    } catch (err) {
      asError(errText(err));
      // It may have failed partway; show what is set now.
      try { renderAssistant(await call('pages:assistant-settings')); } catch { /* keep the error shown */ }
    }
  });

  $('asTest').addEventListener('click', async () => {
    const btn = $('asTest');
    const out = $('asTestResult');
    btn.disabled = true;
    out.classList.remove('ok', 'bad');
    out.textContent = 'Testing';
    try {
      await asPending; // a field that just changed is saved first
      const res = await call('pages:assistant-test');
      const ok = !!(res && res.ok);
      out.textContent = (res && res.message) || (ok ? 'Connected' : 'Could not connect');
      out.classList.add(ok ? 'ok' : 'bad');
    } catch (err) {
      out.textContent = errText(err);
      out.classList.add('bad');
    } finally {
      btn.disabled = false;
    }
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
    approval: 'Waiting for you to allow it in the tab',
  };
  let timer;
  // The download whose "this file can run programs" warning is showing.
  let warnFor = null;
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
      if (it.dangerous) name.appendChild(el('span', 'dl-flag', 'Program'));
      grow.appendChild(name);
      if (it.byAgent) grow.appendChild(el('div', 'sub agent-dl', 'Started by your agent'));
      else if (it.maybeAgent) grow.appendChild(el('div', 'sub agent-dl', 'May have come from your agent'));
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
      if (warnFor === it.id && it.state === 'done') {
        // Opening a program runs it: say so first, then open only on "Open anyway".
        const box = el('div', 'dl-warning', `${it.filename} is a program or script. Opening it runs it on your computer with your permissions. Open it only if you trust where it came from.`);
        const wa = el('div', 'actions');
        const yes = el('button', 'small danger', 'Open anyway');
        yes.addEventListener('click', async () => { warnFor = null; await call('pages:download-action', { id: it.id, action: 'open-anyway' }); render(); });
        const no = el('button', 'small', 'Don\u2019t open');
        no.addEventListener('click', () => { warnFor = null; render(); });
        wa.append(yes, no);
        box.appendChild(wa);
        grow.appendChild(box);
      }
      row.appendChild(grow);
      const actions = el('div', 'actions');
      const btn = (label, act, cls) => {
        const b = el('button', 'small' + (cls ? ' ' + cls : ''), label);
        b.addEventListener('click', async () => {
          const res = await call('pages:download-action', { id: it.id, action: act });
          if (res === 'confirm') warnFor = it.id;
          render();
        });
        actions.appendChild(b);
      };
      if (it.state === 'approval') { btn('Cancel', 'cancel', 'danger'); }
      else if (it.state === 'running') { btn('Pause', 'pause'); btn('Cancel', 'cancel', 'danger'); }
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
