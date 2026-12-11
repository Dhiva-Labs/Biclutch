'use strict';
/* global biclutch */

const $ = (id) => document.getElementById(id);
const tabsEl = $('tabs');
const omni = $('omni');
const omnibox = $('omnibox');
const omniIcon = $('omni-icon');
const omniDisplay = $('omni-display');
const sugEl = $('suggestions');
const findbar = $('findbar');
const findInput = $('find-input');
const shieldPanel = $('shield-panel');
const toastEl = $('toast');
const focusPark = $('focus-park');
const agentBtn = $('btn-agent');
const agentBgBtn = $('btn-agent-bg');
const agentBgCount = $('agent-bg-count');
const agentBar = $('agentbar');
const agentText = $('agentbar-text');
const allowBtn = $('agentbar-allow');
const denyBtn = $('agentbar-deny');
const takeBackBtn = $('agentbar-takeback');
const takeOverBtn = $('agentbar-takeover');
const askDetails = $('ask-details');
const askDetailsText = $('ask-details-text');
const bgMenu = $('bg-menu');
const bgMenuList = $('bm-list');
const assistantBtn = $('btn-assistant');
const modeSwitch = $('mode-switch');
const modeBtns = [$('mode-browse'), $('mode-agents')];
// Allow stays disabled this long after a question appears, so a click meant
// for something else (Take back sits in the same place) cannot say yes.
const ALLOW_ARM_MS = 700;
// A clicked mode shows as on until agent:state carries it, or this long passes.
const MODE_PENDING_MS = 10000;

let activeInfo = null;
let activeId = null;
let incognito = false;
// chrome:init has arrived, so whether this is a private window is known.
let chromeReady = false;
// The mode the person just picked with the switch, until agent:state has it.
let pendingMode = null;
let pendingModeTimer = null;
// Latest agent:state from the main process; tabs is keyed by tab id.
// running is false when no outside agent can connect, with the reason in error.
// background lists the agent's background tabs (see cleanBackground).
let agentState = { mode: null, tabs: {}, running: true, error: '', pending: null, background: [] };
// The approval question showing in the agent bar ({ id, tabId, text }, plus
// background: true and host for a background tab's), and the ids of
// questions this window has already seen.
let shownAsk = null;
let allowTimer = null;
const seenAsks = new Set();
// Whether this window's assistant panel is open (panel:state).
let panelOpen = false;
let suggestions = [];
let sugSel = 0;
let sugQuery = '';
let omniEditing = false;
let toastTimer = null;

const ICONS = {
  lock: '<svg viewBox="0 0 20 20"><rect x="4.5" y="9" width="11" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M7 9V6.5a3 3 0 0 1 6 0V9" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  globe: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3 10h14M10 3c-4.5 4.7-4.5 9.3 0 14 4.5-4.7 4.5-9.3 0-14z" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
  logo: '<svg viewBox="0 0 20 20"><circle cx="7.5" cy="10" r="4.6" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12.5" cy="10" r="4.6" fill="none" stroke="currentColor" stroke-width="1.8" opacity=".65"/></svg>',
  warn: '<svg viewBox="0 0 20 20"><path d="M10 3.5l7.5 13h-15z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M10 8.5v3.5m0 2v.5" stroke="currentColor" stroke-width="1.5"/></svg>',
  search: '<svg viewBox="0 0 20 20"><circle cx="8.8" cy="8.8" r="5.3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M12.8 12.8l4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  history: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6.8" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10 6.3V10l2.6 1.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  bookmark: '<svg viewBox="0 0 20 20"><path d="M10 2.8l2.2 4.5 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L2.8 8l5-.7z" fill="currentColor"/></svg>',
  url: '<svg viewBox="0 0 20 20"><path d="M4 10h11M11 5.5L15.5 10 11 14.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  close: '<svg viewBox="0 0 10 10"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  speaker: '<svg viewBox="0 0 20 20"><path d="M3.5 7.5h3l4-3.5v12l-4-3.5h-3z" fill="currentColor"/><path d="M13.5 7a4 4 0 0 1 0 6M15.5 5a7 7 0 0 1 0 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  muted: '<svg viewBox="0 0 20 20"><path d="M3.5 7.5h3l4-3.5v12l-4-3.5h-3z" fill="currentColor"/><path d="M13.5 8l4 4M17.5 8l-4 4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
};

/* ---------- overlay height coordination ---------- */
function syncOverlay() {
  let h = 0;
  if (!sugEl.hidden) h = Math.max(h, sugEl.offsetHeight + 12);
  if (!findbar.hidden) h = Math.max(h, findbar.offsetHeight + 12);
  if (!shieldPanel.hidden) h = Math.max(h, shieldPanel.offsetHeight + 14);
  if (!askDetails.hidden) h = Math.max(h, askDetails.offsetHeight + 14);
  if (!bgMenu.hidden) h = Math.max(h, bgMenu.offsetHeight + 14);
  if (!toastEl.hidden) h = Math.max(h, toastEl.offsetHeight + 16);
  biclutch.send('chrome:overlay', h);
}

/* ---------- tabs (keyed: elements are reused across updates) ---------- */
const tabEls = new Map(); // id -> { el, fav, title, audio, pill, close, last }
let tabOrder = [];
let tabList = []; // the last tabs:update

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

function makeFav(t) {
  if (t.loading) {
    const d = document.createElement('div');
    d.className = 'fav spin';
    return d;
  }
  if (t.internal) {
    const d = document.createElement('div');
    d.className = 'fav internal';
    d.innerHTML = ICONS.logo;
    return d;
  }
  if (t.favicon) {
    const img = document.createElement('img');
    img.className = 'fav';
    img.src = t.favicon;
    img.onerror = () => img.replaceWith(makeLetter(t));
    return img;
  }
  return makeLetter(t);
}

function makeLetter(t) {
  const d = document.createElement('div');
  d.className = 'fav letter';
  d.textContent = (hostOf(t.url)[0] || '·').toUpperCase();
  return d;
}

function createTabEl(id) {
  const el = document.createElement('div');
  el.className = 'tab';
  el.draggable = true;
  el.dataset.id = id;
  const title = document.createElement('span');
  title.className = 'title';
  const audio = document.createElement('button');
  audio.className = 'audio';
  audio.hidden = true;
  audio.addEventListener('mousedown', (e) => e.stopPropagation());
  audio.addEventListener('click', (e) => { e.stopPropagation(); biclutch.send('tabs:mute', id); });
  const pill = document.createElement('span');
  pill.className = 'blocked-pill';
  pill.hidden = true;
  const close = document.createElement('button');
  close.className = 'close';
  close.title = 'Close tab (Ctrl+W)';
  close.innerHTML = ICONS.close;
  close.addEventListener('mousedown', (e) => e.stopPropagation());
  close.addEventListener('click', (e) => { e.stopPropagation(); biclutch.send('tabs:close', id); });
  const fav = document.createElement('div');
  fav.className = 'fav';
  const ring = document.createElement('span');
  ring.className = 'agent-ring';
  el.append(fav, ring, title, audio, pill, close);

  el.addEventListener('mousedown', (e) => { if (e.button === 0) biclutch.send('tabs:activate', id); });
  el.addEventListener('auxclick', (e) => { if (e.button === 1) biclutch.send('tabs:close', id); });
  wireDrag(el, id);
  const entry = { el, fav, title, audio, pill, close, last: {} };
  tabEls.set(id, entry);
  return entry;
}

function updateTabEl(entry, t) {
  const { el, last } = entry;
  el.classList.toggle('active', t.active);
  el.classList.toggle('pending', !!t.pending);
  if (last.title !== t.title || last.url !== t.url) {
    entry.title.textContent = t.title;
    el.title = t.url && !t.internal ? `${t.title}\n${hostOf(t.url)}` : t.title;
  }
  const favKey = `${t.loading}|${t.internal}|${t.favicon}|${hostOf(t.url)}`;
  if (last.favKey !== favKey) {
    const fresh = makeFav(t);
    entry.fav.replaceWith(fresh);
    entry.fav = fresh;
  }
  if (last.audible !== t.audible || last.muted !== t.muted) {
    entry.audio.hidden = !(t.audible || t.muted);
    entry.audio.classList.toggle('muted', !!t.muted);
    entry.audio.innerHTML = t.muted ? ICONS.muted : ICONS.speaker;
    entry.audio.title = t.muted ? 'Unmute tab' : 'Mute tab';
  }
  if (last.blocked !== t.blocked) {
    entry.pill.hidden = !(t.blocked > 0);
    entry.pill.textContent = t.blocked > 99 ? '99+' : String(t.blocked);
    entry.pill.title = `${t.blocked} ads & trackers blocked`;
  }
  entry.last = { ...t, favKey };
}

function renderTabs(tabs) {
  const seen = new Set();
  let prev = null;
  for (const t of tabs) {
    seen.add(t.id);
    const entry = tabEls.get(t.id) || createTabEl(t.id);
    updateTabEl(entry, t);
    // Move into place only when out of order (keeps hover/drag state intact).
    const want = prev ? prev.nextSibling : tabsEl.firstChild;
    if (want !== entry.el) tabsEl.insertBefore(entry.el, want);
    prev = entry.el;
  }
  for (const [id, entry] of tabEls) {
    if (!seen.has(id)) { entry.el.remove(); tabEls.delete(id); }
  }
  tabOrder = tabs.map((t) => t.id);
  tabList = tabs;
  renderAgentBadges();
  fitTabs();
  const activeEl = tabsEl.querySelector('.tab.active');
  if (activeEl) activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  syncTabScroll();
}

/* ---------- mouse wheel over the tab strip ----------
   Chromium never turns a vertical wheel into horizontal scrolling, so do what
   Firefox and Chrome do: scroll a strip that overflows, otherwise move to the
   next or previous tab. Settings > General can force either behaviour. */
let tabWheel = 'auto'; // 'auto' | 'scroll' | 'switch'
let wheelSwitchAcc = 0;
let wheelSwitchAt = 0;

function tabsOverflow() {
  return tabsEl.scrollWidth > tabsEl.clientWidth + 1;
}

function syncTabScroll() {
  const over = tabsOverflow();
  const left = over && tabsEl.scrollLeft > 1;
  const right = over && tabsEl.scrollLeft + tabsEl.clientWidth < tabsEl.scrollWidth - 1;
  tabsEl.classList.toggle('more-left', left);
  tabsEl.classList.toggle('more-right', right);
  $('tabs-left').hidden = !over;
  $('tabs-right').hidden = !over;
  $('tabs-left').disabled = !left;
  $('tabs-right').disabled = !right;
}

function switchTabBy(step) {
  const idx = tabOrder.indexOf(activeId);
  const next = tabOrder[idx + step];
  if (idx >= 0 && next !== undefined) biclutch.send('tabs:activate', next);
}

tabsEl.addEventListener('wheel', (e) => {
  if (e.ctrlKey || e.metaKey) return;
  // A touchpad's sideways swipe already scrolls the strip natively.
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? tabsEl.clientWidth : 1;
  const dy = e.deltaY * unit;
  if (!dy) return;
  const over = tabsOverflow();
  const mode = tabWheel === 'auto' ? (over ? 'scroll' : 'switch') : tabWheel;
  e.preventDefault();
  if (mode === 'scroll') {
    if (!over) return;
    // Mouse notches come as big steps: glide them; touchpads send small ones.
    tabsEl.scrollBy({ left: dy, behavior: Math.abs(dy) >= 50 ? 'smooth' : 'auto' });
    return;
  }
  // Switch: one tab per notch (about 100 px of wheel), at most one every 60 ms.
  wheelSwitchAcc += dy;
  const now = Date.now();
  if (Math.abs(wheelSwitchAcc) < 50 || now - wheelSwitchAt < 60) return;
  switchTabBy(wheelSwitchAcc > 0 ? 1 : -1);
  wheelSwitchAcc = 0;
  wheelSwitchAt = now;
}, { passive: false });

tabsEl.addEventListener('scroll', syncTabScroll, { passive: true });
$('tabs-left').addEventListener('click', () => tabsEl.scrollBy({ left: -tabsEl.clientWidth * 0.6, behavior: 'smooth' }));
$('tabs-right').addEventListener('click', () => tabsEl.scrollBy({ left: tabsEl.clientWidth * 0.6, behavior: 'smooth' }));
window.addEventListener('resize', syncTabScroll);

function fitTabs() {
  // Compact (icon-only) once the title would get less than ~40px.
  for (const { el, audio, pill } of tabEls.values()) {
    const extras = (audio.hidden ? 0 : 27) + (pill.hidden ? 0 : 30);
    el.classList.toggle('narrow', el.offsetWidth < 104 + extras);
  }
}
window.addEventListener('resize', fitTabs);

/* drag to reorder */
let dragId = null;
function clearDropMarks() {
  for (const { el } of tabEls.values()) el.classList.remove('drop-before', 'drop-after', 'dragging');
}
function wireDrag(el, id) {
  el.addEventListener('dragstart', (e) => {
    dragId = id;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(id));
    requestAnimationFrame(() => el.classList.add('dragging'));
  });
  el.addEventListener('dragend', () => { dragId = null; clearDropMarks(); });
  el.addEventListener('dragover', (e) => {
    if (dragId === null || dragId === id) return;
    e.preventDefault();
    const r = el.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    el.classList.toggle('drop-after', after);
    el.classList.toggle('drop-before', !after);
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-before', 'drop-after'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    if (dragId === null || dragId === id) return;
    const after = el.classList.contains('drop-after');
    const from = tabOrder.indexOf(dragId);
    let to = tabOrder.indexOf(id) + (after ? 1 : 0);
    if (from < to) to -= 1; // index after the dragged tab is taken out
    biclutch.send('tabs:move', { id: dragId, index: to });
    clearDropMarks();
  });
}

/* ---------- active tab / omnibox ---------- */
function displayUrl(url) {
  if (!url || url === 'biclutch://home' || url === 'biclutch://home/') return '';
  return url;
}

function renderOmniDisplay() {
  const url = activeInfo ? displayUrl(activeInfo.url) : '';
  const show = !!url && !omniEditing && document.activeElement !== omni;
  omnibox.classList.toggle('show-display', show);
  omniDisplay.hidden = !show;
  if (!show) return;
  omniDisplay.textContent = '';
  let host = '';
  let rest = '';
  try {
    const u = new URL(url);
    if (u.protocol === 'https:') {
      host = u.host;
      rest = (u.pathname === '/' ? '' : u.pathname) + u.search + u.hash;
    } else if (u.protocol === 'http:') {
      host = u.host;
      rest = (u.pathname === '/' ? '' : u.pathname) + u.search + u.hash;
      const scheme = document.createElement('span');
      scheme.className = 'rest';
      scheme.textContent = 'http://';
      omniDisplay.appendChild(scheme);
    } else {
      host = url;
    }
  } catch { host = url; }
  const h = document.createElement('span');
  h.className = 'host';
  h.textContent = host;
  const r = document.createElement('span');
  r.className = 'rest';
  r.textContent = rest;
  omniDisplay.append(h, r);
}

function renderActive(info) {
  activeInfo = info;
  activeId = info.id;
  $('btn-back').disabled = !info.canBack;
  $('btn-fwd').disabled = !info.canFwd;
  $('ic-reload').hidden = info.loading;
  $('ic-stop').hidden = !info.loading;
  $('btn-reload').title = info.loading ? 'Stop (Esc)' : 'Reload (Ctrl+R)';
  $('progress').hidden = !info.loading;
  $('btn-star').classList.toggle('starred', !!info.starred);
  $('btn-star').title = info.starred ? 'Remove bookmark (Ctrl+D)' : 'Bookmark this page (Ctrl+D)';
  $('btn-star').hidden = !/^https?:/.test(info.url);

  const zoom = $('btn-zoom');
  zoom.hidden = !info.zoom || info.zoom === 100;
  zoom.textContent = `${info.zoom}%`;

  if (!omniEditing) omni.value = displayUrl(info.url);
  renderOmniDisplay();

  if (info.internal) { omniIcon.innerHTML = ICONS.logo; omniIcon.className = 'internal'; omniIcon.title = 'Biclutch page'; }
  else if (info.url.startsWith('https:')) { omniIcon.innerHTML = ICONS.lock; omniIcon.className = 'secure'; omniIcon.title = 'Connection is secure'; }
  else if (info.url.startsWith('http:')) { omniIcon.innerHTML = ICONS.warn; omniIcon.className = 'insecure'; omniIcon.title = 'Not secure'; }
  else { omniIcon.innerHTML = ICONS.globe; omniIcon.className = ''; omniIcon.title = ''; }

  const shield = $('btn-shield');
  shield.classList.toggle('on', info.shield === true);
  shield.classList.toggle('off', info.shield === false);
  const count = $('shield-count');
  count.hidden = !(info.blocked > 0) || info.shield === false;
  count.textContent = info.blocked > 99 ? '99+' : String(info.blocked);
  if (!shieldPanel.hidden) $('sp-count').textContent = String(info.blocked || 0);
  renderAgent();
}

/* ---------- agent hand-off ---------- */
/**
 * Tab `id`'s entry in agent:state.tabs, or null. Besides the tabs the agent
 * can use, it may be a tab the agent gave back that has a question waiting
 * (access null): see heldTab.
 */
function agentTab(id) {
  const tabs = agentState.tabs;
  return id != null && Object.prototype.hasOwnProperty.call(tabs, id) ? tabs[id] : null;
}

/** Tab `id`'s entry when the agent can use it (handed over or its own), else null. */
function heldTab(id) {
  const a = agentTab(id);
  return a && (a.access === 'shared' || a.access === 'agent') ? a : null;
}

// What a question is about: a risky click or key, or an upload, a download
// or an action in a frame from another site, whose full text shows under the bar.
const ASK_KINDS = new Set(['risky', 'upload', 'download', 'frame']);

function askKind(value) {
  return ASK_KINDS.has(value) ? value : 'risky';
}

// Where an upload goes or a download comes from: an origin, nothing else.
const ASK_SITE_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s"'/\\?#]+$/i;

function askSite(value) {
  return typeof value === 'string' && value.length <= 300 && ASK_SITE_RE.test(value) ? value : '';
}

/** The approval question waiting on tab `id`: { id, tabId, text, kind, site } or null. */
function askOf(id) {
  const a = agentTab(id);
  const p = a && a.pending;
  if (p && typeof p === 'object' && typeof p.id === 'string' && p.id) {
    return {
      id: p.id, tabId: id, text: String(p.text || ''), kind: askKind(p.kind), site: askSite(p.site), released: askReleased(p), opened: askOpened(p), kept: askKept(p),
    };
  }
  const top = agentState.pending;
  if (a && top && Number(top.tabId) === Number(id) && typeof top.id === 'string' && top.id) {
    return {
      id: top.id, tabId: id, text: String(top.text || ''), kind: askKind(top.kind), site: askSite(top.site), released: askReleased(top), opened: askOpened(top), kept: askKept(top),
    };
  }
  return null;
}

/**
 * A question about a download that started after the agent gave the tab
 * back: the agent no longer holds the tab, so it is not said to be the agent's wish.
 */
function askReleased(p) {
  return p.released === true && askKind(p.kind) === 'download';
}

/** Such a download in a tab a page the agent was using opened (the agent never held it). */
function askOpened(p) {
  return askReleased(p) && p.opened === true;
}

/** Such a download that started while the agent held the tab, asked about before it let go. */
function askKept(p) {
  return askReleased(p) && p.kept === true;
}

/**
 * agent:state.background, checked: [{ tabId, url, title, busy, last, pending }],
 * pending being { id, tabId, text, kind, site, background: true, host } or null.
 */
function cleanBackground(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const b of list) {
    if (!b || typeof b !== 'object' || !Number.isInteger(b.tabId)) continue;
    const url = typeof b.url === 'string' ? b.url : '';
    const p = b.pending;
    out.push({
      tabId: b.tabId,
      url,
      title: typeof b.title === 'string' ? b.title : '',
      busy: b.busy === true,
      last: typeof b.last === 'string' ? b.last : '',
      pending: p && typeof p === 'object' && typeof p.id === 'string' && p.id
        ? {
          id: p.id, tabId: b.tabId, text: String(p.text || ''), kind: askKind(p.kind), site: askSite(p.site), background: true, host: hostOf(url),
        }
        : null,
    });
  }
  return out;
}

/** Background tabs come from the normal session, so private windows never show them. */
function backgroundTabs() {
  return incognito ? [] : agentState.background;
}

/** Questions from background tabs: every normal window shows them, whatever tab is active. */
function backgroundAsks() {
  return backgroundTabs().filter((b) => b.pending).map((b) => b.pending);
}

function askWho(ask) {
  return ask.background ? `Your agent (background: ${ask.host || 'a page'})` : 'Your agent';
}

/**
 * A download that started after the agent gave the tab back: what happened,
 * the site first. The agent no longer holds the tab, so it is not "Your agent wants to".
 */
function releasedText(ask) {
  if (ask.kept) return `Your agent let go of this tab, but a download from ${ask.site || 'this page'} is still waiting`;
  if (ask.opened) return `A download from ${ask.site || 'this page'} started in a tab opened by a page your agent was using`;
  return `A download from ${ask.site || 'this page'} started just after your agent let go of this tab`;
}

/**
 * "upload to <site>" / "download from <site>" for a question that names its
 * site, else ''. The bar and the head of the full text lead with it, so the
 * site is always in sight: the end of a long text is cut off in the one-line
 * bar and scrolled out of view in the full text.
 */
function askLead(ask) {
  if (!ask.site) return '';
  if (ask.kind === 'upload') return `upload to ${ask.site}`;
  if (ask.kind === 'download') return `download from ${ask.site}`;
  return '';
}

function askText(ask) {
  const lead = askLead(ask);
  if (ask.released) return `${releasedText(ask)}. Save it? Details below`;
  if (lead) return `${askWho(ask)} wants to ${lead}: ${ask.kind === 'upload' ? 'the files are' : 'details'} listed below`;
  // One line in the bar; the full text shows under it.
  const text = ask.text.replace(/\s+/g, ' ').trim();
  return `${askWho(ask)} wants to ${text}`;
}

/** Uploads, downloads and frames show their whole text; a long risky one does too. */
function askNeedsDetails(ask) {
  return !!ask && (ask.kind !== 'risky' || ask.text.includes('\n') || ask.text.length > 110);
}

function renderAskDetails(ask) {
  const show = askNeedsDetails(ask);
  let changed = false;
  if (show) {
    // The site stays in the head, outside the part that scrolls.
    const lead = askLead(ask);
    const head = ask.released ? `${releasedText(ask)}:` : `${askWho(ask)} wants to${lead ? ` ${lead}` : ''}:`;
    askDetails.setAttribute('aria-label', ask.released ? 'A download waiting for your answer' : 'What your agent wants to do');
    const headEl = $('ask-details-head');
    if (headEl.textContent !== head) {
      headEl.textContent = head;
      changed = true;
    }
    if (askDetailsText.textContent !== ask.text) {
      askDetailsText.textContent = ask.text;
      changed = true;
    }
  }
  if (askDetails.hidden === !show) {
    // Another question's text can be taller or shorter.
    if (changed) syncOverlay();
    return;
  }
  askDetails.hidden = !show;
  // The two would cover each other.
  if (show) closeBgMenu();
  syncOverlay();
}

function renderBackgroundChip() {
  const list = backgroundTabs();
  agentBgBtn.hidden = !list.length;
  agentBgBtn.classList.toggle('busy', list.some((b) => b.busy));
  agentBgBtn.classList.toggle('ask', list.some((b) => b.pending));
  if (!list.length) {
    closeBgMenu();
    return;
  }
  // "N in background"; narrow windows hide the words and show only the count.
  agentBgCount.textContent = String(list.length);
  agentBgBtn.setAttribute('aria-label', `${list.length} in background`);
  const lines = list.map((b) => (hostOf(b.url) || 'a page') + (b.pending ? ' (waiting for your answer)' : ''));
  agentBgBtn.title = `Your agent is working in the background on:\n${lines.join('\n')}\nClick to take over or stop one`;
  if (!bgMenu.hidden) renderBgMenu();
}

/* ---------- background tabs menu: Take over and Stop for each ---------- */
// Rows are kept per tab and only their text changes, so an update never
// moves keyboard focus off a button.
const bgMenuRows = new Map(); // tabId -> { row, title, sub, takeOver, stop }

function bgMenuRow(tabId) {
  const row = document.createElement('div');
  row.className = 'bm-row';
  row.setAttribute('role', 'menuitem');
  const dot = document.createElement('span');
  dot.className = 'bm-dot';
  const text = document.createElement('div');
  text.className = 'bm-text';
  const title = document.createElement('div');
  title.className = 'bm-title';
  const sub = document.createElement('div');
  sub.className = 'bm-sub';
  text.append(title, sub);
  const takeOver = document.createElement('button');
  takeOver.type = 'button';
  takeOver.className = 'bm-takeover';
  takeOver.textContent = 'Take over';
  takeOver.addEventListener('click', () => {
    takeOver.disabled = true;
    closeBgMenu();
    biclutch.send('agent:take-over', tabId);
  });
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'bm-stop';
  stop.textContent = 'Stop';
  stop.addEventListener('click', () => {
    stop.disabled = true;
    biclutch.send('agent:background-stop', tabId);
  });
  row.append(dot, text, takeOver, stop);
  const entry = { row, title, sub, takeOver, stop };
  bgMenuRows.set(tabId, entry);
  return entry;
}

function renderBgMenu() {
  const list = backgroundTabs();
  const seen = new Set();
  let prev = null;
  for (const b of list) {
    seen.add(b.tabId);
    const e = bgMenuRows.get(b.tabId) || bgMenuRow(b.tabId);
    const host = hostOf(b.url);
    e.title.textContent = b.title || host || 'Untitled';
    e.sub.textContent = b.pending ? 'Waiting for your answer' : (b.last ? b.last : host || b.url);
    e.row.title = [b.title, b.url].filter(Boolean).join('\n');
    e.row.classList.toggle('busy', b.busy);
    e.row.classList.toggle('ask', !!b.pending);
    e.takeOver.title = `Open ${host || 'this page'} in a tab of your own, signed in as the agent was, and close the background tab`;
    e.stop.title = `Close this background tab${host ? ` (${host})` : ''} and end the agent's access to it`;
    const want = prev ? prev.nextSibling : bgMenuList.firstChild;
    if (want !== e.row) bgMenuList.insertBefore(e.row, want);
    prev = e.row;
  }
  for (const [id, e] of bgMenuRows) {
    if (!seen.has(id)) { e.row.remove(); bgMenuRows.delete(id); }
  }
  syncOverlay();
}

function openBgMenu() {
  if (!backgroundTabs().length) return;
  closeShieldPanel();
  closeSuggestions();
  renderBgMenu();
  // A Take over or Stop that did not go through can be tried again.
  for (const e of bgMenuRows.values()) {
    e.takeOver.disabled = false;
    e.stop.disabled = false;
  }
  const r = agentBgBtn.getBoundingClientRect();
  bgMenu.style.left = `${Math.max(8, Math.round(Math.min(r.right, window.innerWidth - 8) - 340))}px`;
  bgMenu.hidden = false;
  agentBgBtn.classList.add('open');
  agentBgBtn.setAttribute('aria-expanded', 'true');
  syncOverlay();
}

function closeBgMenu() {
  if (bgMenu.hidden) return;
  bgMenu.hidden = true;
  agentBgBtn.classList.remove('open');
  agentBgBtn.setAttribute('aria-expanded', 'false');
  syncOverlay();
}

/** Shows biclutch://activity: the window's tab already showing it, or a new one. */
function openActivity() {
  const open = tabList.find((t) => typeof t.url === 'string' && /^biclutch:\/\/activity\/?(?:[?#]|$)/.test(t.url));
  if (open) biclutch.send('tabs:activate', open.id);
  else biclutch.send('tabs:new', 'biclutch://activity');
}

function renderAgentBadges() {
  for (const [id, { el }] of tabEls) {
    const a = heldTab(id);
    const ask = askOf(id);
    el.classList.toggle('agent', !!a);
    el.classList.toggle('agent-busy', !!(a && a.busy));
    el.classList.toggle('agent-ask', !!ask);
    // A question on a tab the person is not looking at: tell them where.
    if (ask && !seenAsks.has(ask.id)) {
      seenAsks.add(ask.id);
      if (id !== activeId) {
        showToast(ask.released ? 'A download is waiting for your answer in another tab' : 'Your agent is waiting for your answer in another tab');
      }
    }
  }
}

function answerAsk(allow) {
  if (!shownAsk) return;
  allowBtn.disabled = true;
  denyBtn.disabled = true;
  biclutch.send('agent:approve', { id: shownAsk.id, allow: allow === true });
}

function renderAgent() {
  // cur: the agent can use the active tab. entry: it is in agent:state, which
  // may also be for a question about a tab the agent gave back.
  const entry = agentTab(activeId);
  const cur = heldTab(activeId);
  const agentsOn = agentState.mode === 'agents';
  // While the agent connection is down no outside agent can connect and no
  // tab can be handed over, from here or from the panel (bridge.share refuses).
  const down = agentsOn && agentState.running === false;
  const downReason = String(agentState.error || 'The agent connection isn\'t running').replace(/\.?\s*$/, '.');
  const downText = `${downReason} Agents can't connect and tabs can't be handed over.`;
  // Private-window tabs can never be handed over, so the button would do nothing there.
  agentBtn.hidden = !agentsOn || incognito;
  agentBtn.classList.toggle('shared', !!cur);
  agentBtn.classList.toggle('warn', down);
  const web = !!activeInfo && /^https?:/.test(activeInfo.url);
  agentBtn.disabled = !cur && !web;
  const action = cur ? 'Take back this tab'
    : web ? 'Hand this tab to your agent' : 'Agents can only use web pages';
  agentBtn.title = down ? `${downText}\n${action}` : action;

  // The active tab's question first, then the background tabs' ones in turn.
  // The bar shows for a background tab's question even when the active tab
  // was never handed over (the main process makes room for it the same way).
  const ask = (entry ? askOf(activeId) : null) || backgroundAsks()[0] || null;
  // Shown whenever the active tab is in agent:state, as windows.js makes room.
  agentBar.hidden = !entry && !ask;
  agentBar.classList.toggle('busy', !!(cur && cur.busy));
  agentBar.classList.toggle('warn', down);
  renderAsk(ask, cur);
  renderAskDetails(ask);
  const detail = down ? downText : cur && cur.last;
  const text = ask ? askText(ask)
    : detail ? `Your agent can use this tab · ${detail}` : 'Your agent can use this tab';
  agentText.textContent = text;
  agentText.title = text;
  renderBackgroundChip();
  renderAssistantBtn();
  renderModeSwitch();
}

/**
 * Allow and Deny in place of Take back (or Take over) while the agent waits
 * for an answer. A tab the agent opened itself offers Take over: it stays
 * open as the person's tab; a tab the person handed over offers Take back.
 */
function renderAsk(ask, cur) {
  agentBar.classList.toggle('ask', !!ask);
  allowBtn.hidden = !ask;
  denyBtn.hidden = !ask;
  const own = !!cur && cur.access === 'agent';
  takeOverBtn.hidden = !!ask || !own;
  takeBackBtn.hidden = !!ask || own;
  if (!ask) {
    shownAsk = null;
    clearTimeout(allowTimer);
    return;
  }
  // The same question may turn into one about a tab the agent let go of:
  // its wording changes, so it is shown (and Allow armed) afresh.
  if (shownAsk && shownAsk.id === ask.id && shownAsk.released === ask.released && shownAsk.opened === ask.opened && shownAsk.kept === ask.kept) return;
  shownAsk = ask;
  seenAsks.add(ask.id);
  allowBtn.title = ask.released ? 'Save this download' : 'Let your agent do this';
  denyBtn.title = ask.released ? 'Don\'t save it (Esc)' : 'Don\'t let your agent do this (Esc)';
  denyBtn.disabled = false;
  allowBtn.disabled = true;
  clearTimeout(allowTimer);
  allowTimer = setTimeout(() => { allowBtn.disabled = false; }, ALLOW_ARM_MS);
  // Deny is the default: Enter or Space on the focused button says no. Focus
  // is never taken from the address bar or the find bar while the person types there.
  const typing = omniEditing || (findOpen && document.activeElement === findInput);
  if (!typing) denyBtn.focus({ preventScroll: true });
}

// The panel works on handed-over tabs, so it is offered in agents mode only.
// It stays visible while open so it can always be closed from here.
function renderAssistantBtn() {
  assistantBtn.hidden = !panelOpen && (agentState.mode !== 'agents' || incognito);
  assistantBtn.classList.toggle('open', panelOpen);
  assistantBtn.setAttribute('aria-pressed', panelOpen ? 'true' : 'false');
}

/* ---------- mode switch: Just browse | Browse with agents ---------- */
// The main process saves the mode, applies it and sends agent:state with it;
// Ctrl+Shift+M and the menus change it the same way.
function renderModeSwitch() {
  // Private windows never use agents, so only normal windows have the switch.
  modeSwitch.hidden = !chromeReady || incognito;
  const mode = pendingMode || agentState.mode;
  modeSwitch.classList.toggle('pending', !!pendingMode);
  for (const btn of modeBtns) btn.setAttribute('aria-pressed', btn.dataset.mode === mode ? 'true' : 'false');
}

function setMode(mode) {
  if (mode !== 'browse' && mode !== 'agents') return;
  if ((pendingMode || agentState.mode) === mode) return;
  pendingMode = mode;
  clearTimeout(pendingModeTimer);
  // The main process refused or never answered: show the mode it last sent.
  pendingModeTimer = setTimeout(() => { pendingMode = null; renderModeSwitch(); }, MODE_PENDING_MS);
  renderModeSwitch();
  biclutch.send('mode:set', mode);
}

for (const btn of modeBtns) btn.addEventListener('click', () => setMode(btn.dataset.mode));
// Left and Right (Home and End) move between the two halves; Enter or Space picks one.
modeSwitch.addEventListener('keydown', (e) => {
  const i = modeBtns.indexOf(document.activeElement);
  const next = e.key === 'ArrowLeft' || e.key === 'Home' ? 0
    : e.key === 'ArrowRight' || e.key === 'End' ? 1 : -1;
  if (i < 0 || next < 0 || next === i) return;
  e.preventDefault();
  modeBtns[next].focus();
});

agentBtn.addEventListener('click', () => biclutch.send('agent:toggle-share'));
agentBgBtn.addEventListener('click', () => {
  if (bgMenu.hidden) openBgMenu();
  else closeBgMenu();
});
$('bm-activity').addEventListener('click', () => {
  closeBgMenu();
  openActivity();
});
document.addEventListener('mousedown', (e) => {
  if (!bgMenu.hidden && !bgMenu.contains(e.target) && !agentBgBtn.contains(e.target)) closeBgMenu();
});
takeOverBtn.addEventListener('click', () => {
  if (activeId != null) biclutch.send('agent:take-over', activeId);
});
assistantBtn.addEventListener('click', () => biclutch.send('panel:toggle'));
takeBackBtn.addEventListener('click', () => {
  if (activeId != null) biclutch.send('agent:take-back', activeId);
});
allowBtn.addEventListener('click', () => answerAsk(true));
denyBtn.addEventListener('click', () => answerAsk(false));

/* ---------- suggestions ---------- */
function highlight(target, text, query) {
  const q = query.trim().toLowerCase();
  const i = q ? text.toLowerCase().indexOf(q) : -1;
  if (i < 0) { target.textContent = text; return; }
  const b = document.createElement('b');
  b.textContent = text.slice(i, i + q.length);
  target.append(text.slice(0, i), b, text.slice(i + q.length));
}

function renderSuggestions() {
  sugEl.textContent = '';
  if (!suggestions.length) { sugEl.hidden = true; syncOverlay(); return; }
  suggestions.forEach((s, i) => {
    const row = document.createElement('div');
    row.className = 'sug' + (i === sugSel ? ' sel' : '');
    const ic = document.createElement('span'); ic.className = 'si'; ic.innerHTML = ICONS[s.type] || ICONS.globe;
    const tx = document.createElement('span'); tx.className = 'st';
    if (s.type === 'history' || s.type === 'bookmark') highlight(tx, s.text, sugQuery);
    else tx.textContent = s.text;
    row.append(ic, tx);
    if (s.detail) {
      const d = document.createElement('span');
      d.className = 'sd';
      highlight(d, s.detail.replace(/^https?:\/\/(www\.)?/, ''), sugQuery);
      row.appendChild(d);
    }
    row.addEventListener('mousedown', (e) => { e.preventDefault(); acceptSuggestion(i); });
    row.addEventListener('mousemove', () => {
      if (sugSel === i) return;
      sugEl.children[sugSel]?.classList.remove('sel');
      sugSel = i;
      row.classList.add('sel');
    });
    sugEl.appendChild(row);
  });
  // Anchor the dropdown to the address field so it tracks any window width.
  const r = omnibox.getBoundingClientRect();
  sugEl.style.left = `${Math.round(r.left)}px`;
  sugEl.style.width = `${Math.round(r.width)}px`;
  sugEl.style.right = 'auto';
  sugEl.hidden = false;
  syncOverlay();
}

function closeSuggestions() {
  suggestions = []; sugSel = 0;
  if (sugEl.hidden) return;
  sugEl.hidden = true;
  syncOverlay();
}

function acceptSuggestion(i) {
  const s = suggestions[i];
  closeSuggestions();
  omniEditing = false;
  omni.blur();
  if (!s) return;
  if (s.url) biclutch.send('omni:navigate', s.url);
  else biclutch.send('omni:resolve', s.query || omni.value);
}

let sugTimer = null;
omni.addEventListener('input', () => {
  omniEditing = true;
  renderOmniDisplay();
  clearTimeout(sugTimer);
  const text = omni.value;
  if (!text.trim()) { closeSuggestions(); return; }
  sugTimer = setTimeout(async () => {
    try {
      const rows = await biclutch.invoke('omni:suggest', text);
      if (omni.value !== text) return; // stale
      suggestions = rows;
      sugQuery = text;
      sugSel = 0;
      renderSuggestions();
    } catch { /* ignore */ }
  }, 60);
});

omni.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (!sugEl.hidden && suggestions.length) acceptSuggestion(sugSel);
    else {
      const v = omni.value;
      omniEditing = false;
      omni.blur();
      closeSuggestions();
      biclutch.send('omni:resolve', v);
    }
  } else if (e.key === 'ArrowDown' && suggestions.length) {
    e.preventDefault(); sugSel = (sugSel + 1) % suggestions.length; renderSuggestions();
  } else if (e.key === 'ArrowUp' && suggestions.length) {
    e.preventDefault(); sugSel = (sugSel - 1 + suggestions.length) % suggestions.length; renderSuggestions();
  } else if (e.key === 'Escape') {
    if (!sugEl.hidden) { closeSuggestions(); return; }
    omniEditing = false;
    omni.value = activeInfo ? displayUrl(activeInfo.url) : '';
    omni.blur();
    biclutch.send('find:stop', true); // refocuses the page
  }
});

omni.addEventListener('focus', () => {
  omnibox.classList.add('focused');
  renderOmniDisplay();
  closeShieldPanel();
  requestAnimationFrame(() => omni.select());
});
omni.addEventListener('blur', () => {
  omnibox.classList.remove('focused');
  setTimeout(() => {
    if (document.activeElement !== omni) {
      omniEditing = false;
      closeSuggestions();
      if (activeInfo) omni.value = displayUrl(activeInfo.url);
      renderOmniDisplay();
    }
  }, 80);
});

/* ---------- find bar ---------- */
let findOpen = false;
function openFind() {
  findOpen = true;
  closeShieldPanel();
  findbar.hidden = false;
  $('find-count').textContent = '';
  syncOverlay();
  findInput.focus();
  findInput.select();
}
function closeFind() {
  findOpen = false;
  findbar.hidden = true;
  syncOverlay();
  biclutch.send('find:stop', false);
}
findInput.addEventListener('input', () => {
  if (findInput.value) biclutch.send('find:start', { text: findInput.value, forward: true, first: true });
  else $('find-count').textContent = '';
});
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') biclutch.send('find:start', { text: findInput.value, forward: !e.shiftKey, first: false });
  if (e.key === 'Escape') closeFind();
});
$('find-prev').addEventListener('click', () => biclutch.send('find:start', { text: findInput.value, forward: false, first: false }));
$('find-next').addEventListener('click', () => biclutch.send('find:start', { text: findInput.value, forward: true, first: false }));
$('find-close').addEventListener('click', closeFind);

/* ---------- shield panel ---------- */
async function openShieldPanel() {
  const info = await biclutch.invoke('shield:info');
  closeSuggestions();
  closeBgMenu();
  $('sp-host').textContent = info.host || 'Biclutch page';
  $('sp-count').textContent = String(info.count || 0);
  const toggle = $('sp-toggle');
  const row = $('sp-toggle-row');
  toggle.checked = info.enabled && !info.siteAllowed;
  toggle.disabled = !info.enabled || !info.host;
  row.hidden = !info.host;
  $('sp-note').textContent = !info.host ? 'Biclutch’s own pages never load ads or trackers.'
    : !info.enabled ? 'Blocking is turned off for all sites in Settings.' : '';
  $('sp-total').textContent = `${Number(info.total || 0).toLocaleString()} blocked in total`;
  const clear = $('sp-clear');
  clear.hidden = !info.host;
  clear.disabled = false;
  clear.classList.remove('confirm');
  clear.textContent = 'Clear cookies & site data';
  const r = $('btn-shield').getBoundingClientRect();
  shieldPanel.style.left = `${Math.max(8, Math.round(r.right - 300))}px`;
  shieldPanel.hidden = false;
  $('btn-shield').classList.add('open');
  syncOverlay();
}
function closeShieldPanel() {
  if (shieldPanel.hidden) return;
  shieldPanel.hidden = true;
  $('btn-shield').classList.remove('open');
  syncOverlay();
}
$('sp-toggle').addEventListener('change', async () => {
  const allowed = await biclutch.invoke('shield:toggle-site');
  if (allowed === null) return;
  $('sp-toggle').checked = !allowed;
  $('sp-note').textContent = allowed ? 'Blocking paused on this site. Reloading…' : 'Blocking on. Reloading…';
  $('sp-count').textContent = '0';
  syncOverlay();
});
// Two-step: the first click arms the button, the second clears.
$('sp-clear').addEventListener('click', async () => {
  const btn = $('sp-clear');
  if (!btn.classList.contains('confirm')) {
    btn.classList.add('confirm');
    btn.textContent = 'Click again to clear — signs you out of this site';
    syncOverlay();
    return;
  }
  btn.disabled = true;
  const site = await biclutch.invoke('shield:clear-site');
  btn.classList.remove('confirm');
  btn.textContent = site ? `Cleared ${site}. Reloading…` : 'Nothing to clear here';
});
$('sp-settings').addEventListener('click', () => { closeShieldPanel(); biclutch.send('settings:open'); });
document.addEventListener('mousedown', (e) => {
  if (!shieldPanel.hidden && !shieldPanel.contains(e.target) && !$('btn-shield').contains(e.target)) closeShieldPanel();
});

/* ---------- toolbar buttons ---------- */
$('btn-back').addEventListener('click', () => biclutch.send('nav:go', 'back'));
$('btn-fwd').addEventListener('click', () => biclutch.send('nav:go', 'forward'));
$('btn-reload').addEventListener('click', () => biclutch.send('nav:go', activeInfo && activeInfo.loading ? 'stop' : 'reload'));
$('btn-home').addEventListener('click', () => biclutch.send('nav:go', 'home'));
$('btn-newtab').addEventListener('click', () => biclutch.send('tabs:new'));
$('btn-menu').addEventListener('click', () => { closeShieldPanel(); biclutch.send('menu:popup'); });
$('btn-downloads').addEventListener('click', () => biclutch.send('downloads:open'));
$('btn-zoom').addEventListener('click', () => biclutch.send('tabs:zoom-reset'));
$('btn-star').addEventListener('click', async () => {
  const starred = await biclutch.invoke('tab:star');
  showToast(starred ? 'Bookmark added' : 'Bookmark removed');
});
$('btn-shield').addEventListener('click', () => {
  if (shieldPanel.hidden) openShieldPanel();
  else closeShieldPanel();
});
$('win-min').addEventListener('click', () => biclutch.send('win:ctl', 'min'));
$('win-max').addEventListener('click', () => biclutch.send('win:ctl', 'max'));
$('win-close').addEventListener('click', () => biclutch.send('win:ctl', 'close'));

/* ---------- toast ---------- */
function showToast(text) {
  toastEl.textContent = text;
  toastEl.hidden = false;
  syncOverlay();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; syncOverlay(); }, 2200);
}

/* ---------- main -> chrome events ---------- */
biclutch.on('chrome:init', (init) => {
  if (init.tabWheel) tabWheel = init.tabWheel;
  incognito = !!init.incognito;
  chromeReady = true;
  document.body.classList.toggle('incognito', incognito);
  $('incog-badge').hidden = !incognito;
  renderAgent();
});

biclutch.on('chrome:settings', (s) => { if (s && s.tabWheel) tabWheel = s.tabWheel; });
biclutch.on('tabs:update', renderTabs);
biclutch.on('active:update', renderActive);
biclutch.on('chrome:focus-omni', () => { omniEditing = true; omni.focus(); omni.select(); });
biclutch.on('chrome:blur-omni', () => { omniEditing = false; closeSuggestions(); closeShieldPanel(); closeBgMenu(); renderOmniDisplay(); });
biclutch.on('chrome:find-open', openFind);
// The agent brought a tab forward: keyboard focus waits on an element that
// acts on no key, never the address bar (Enter there would load what the
// person typed in the agent's tab) or an agent bar button, until the person
// clicks where they want to type.
biclutch.on('chrome:park-focus', () => {
  const was = document.activeElement;
  if (was && was !== document.body && was !== focusPark && typeof was.blur === 'function') was.blur();
  focusPark.focus({ preventScroll: true });
});
biclutch.on('find:result', ({ matches, active }) => {
  $('find-count').textContent = matches ? `${active}/${matches}` : '0/0';
});
biclutch.on('downloads:badge', ({ active }) => { $('dl-dot').hidden = !active; });
biclutch.on('toast', ({ text }) => showToast(text));
biclutch.on('agent:state', (state) => {
  if (!state || typeof state !== 'object') return;
  const tabs = state.tabs && typeof state.tabs === 'object' ? state.tabs : {};
  agentState = {
    mode: state.mode || null,
    tabs,
    running: state.running !== false,
    error: typeof state.error === 'string' ? state.error : '',
    pending: state.pending && typeof state.pending === 'object' ? state.pending : null,
    background: cleanBackground(state.background),
  };
  // A state sent before the main process saved the picked mode keeps the
  // switch on the pick; the first one with it ends the wait.
  if (pendingMode && agentState.mode === pendingMode) {
    pendingMode = null;
    clearTimeout(pendingModeTimer);
  }
  renderAgent();
  renderAgentBadges();
});
biclutch.on('panel:state', (state) => {
  panelOpen = !!(state && state.open);
  renderAssistantBtn();
});

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // Escape in the address bar or the find bar closes their own things (the
  // suggestions, the bar); it never answers the agent's question, which is
  // why renderAsk leaves focus there.
  const own = e.defaultPrevented || e.target === omni || e.target === findInput;
  // Escape answers no to the agent's question, first when focus is on the bar.
  if (shownAsk && !own && agentBar.contains(document.activeElement)) answerAsk(false);
  else if (!bgMenu.hidden) closeBgMenu();
  else if (!shieldPanel.hidden) closeShieldPanel();
  else if (findOpen) closeFind();
  else if (shownAsk && !own) answerAsk(false);
});
