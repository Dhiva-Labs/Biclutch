'use strict';
/* global biclutchPages */

// biclutch://activity: the agent's background tabs (pages in the Obscura
// engine, which have no tab in the strip), each with Take over and Stop, then
// what agents did and asked in the person's tabs, newest first, with Take
// over on the newest line of each tab the agent can still use. The main
// process keeps the log in memory only. Everything is shown with
// textContent: entries hold page text such as button names and page titles.

const REFRESH_MS = 2000;
const KIND_LABEL = { action: 'Action', approval: 'Approval', denied: 'Denied', access: 'Access' };
// What a question was about, when it was not a risky click or key.
const ASK_LABEL = { upload: 'file upload', download: 'download', frame: 'frame from another site' };
// Background tab ids start here, so they never collide with a tab's own id.
const BACKGROUND_MIN_ID = 1000000;

const $ = (id) => document.getElementById(id);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function fmtTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return new Date().toDateString() === d.toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

function tabLabel(id) {
  if (!Number.isInteger(id)) return 'Tab ?';
  return id >= BACKGROUND_MIN_ID ? `Background tab ${id}` : `Tab ${id}`;
}

function hostOf(url) {
  try { return new URL(url).host.replace(/^www\./, ''); } catch { return ''; }
}

/* ---------- background tabs ---------- */

// Rows are kept per tab and only their text is changed, so a refresh never
// takes keyboard focus off a Stop button or a selection off the text.
const bgRows = new Map(); // tabId -> { row, dot, title, host, ask, last, takeOver, stop }
let bgError = false;
// Answers are applied in the order they were asked for, so a refresh that
// started before a Stop cannot bring the stopped tab back.
let bgAsked = 0;
let bgApplied = 0;

/**
 * Reads the list with `request` and shows it, unless a later read was shown
 * already. A failed read replaces the list with an error line only when
 * `showError` is set (a failed Stop keeps the list and its button).
 */
async function loadBackground(request, showError) {
  const seq = ++bgAsked;
  let list;
  try {
    list = await request();
  } catch (err) {
    if (showError && seq > bgApplied) { bgApplied = seq; backgroundFailed(); }
    throw err;
  }
  if (seq > bgApplied) { bgApplied = seq; renderBackground(list); }
}

// Where an upload goes or a download comes from (pending.site): an origin, nothing else.
const ASK_SITE_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s"'/\\?#]+$/i;

/**
 * What a background tab's question is about, in one line: the site first for
 * an upload or a download (a long text's end, where the site is, would be
 * cut off), else its text.
 */
function pendingLine(p) {
  if (!p || typeof p !== 'object' || typeof p.text !== 'string') return null;
  const site = typeof p.site === 'string' && p.site.length <= 300 && ASK_SITE_RE.test(p.site) ? p.site : '';
  if (site && p.kind === 'upload') return `upload to ${site} (the files are listed there)`;
  if (site && p.kind === 'download') return `download from ${site}`;
  return p.text.replace(/\s+/g, ' ').trim();
}

/** pages:agent-background, checked: [{ tabId, url, title, busy, last, pending }], pending being one line or null. */
function cleanBackground(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((b) => b && typeof b === 'object' && Number.isInteger(b.tabId)).map((b) => ({
    tabId: b.tabId,
    url: typeof b.url === 'string' ? b.url : '',
    title: typeof b.title === 'string' ? b.title : '',
    busy: b.busy === true,
    last: typeof b.last === 'string' ? b.last : '',
    pending: pendingLine(b.pending),
  }));
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function bgRow(tabId) {
  const row = el('div', 'row bg-row');
  row.dataset.tabId = String(tabId);
  const dot = el('span', 'bg-dot');
  const grow = el('div', 'grow');
  const title = el('div', 'bg-title');
  const host = el('div', 'bg-host');
  const ask = el('div', 'bg-ask');
  const last = el('div', 'bg-last');
  grow.append(title, host, ask, last);
  const takeOver = el('button', 'small primary', 'Take over');
  takeOver.type = 'button';
  takeOver.addEventListener('click', () => takeOverTab(tabId, takeOver));
  const stop = el('button', 'small', 'Stop');
  stop.type = 'button';
  stop.addEventListener('click', () => stopBackground(tabId, stop));
  row.append(dot, grow, takeOver, stop);
  const entry = { row, dot, title, host, ask, last, takeOver, stop };
  bgRows.set(tabId, entry);
  return entry;
}

function renderBackground(list) {
  const box = $('bg-list');
  const items = cleanBackground(list);
  bgError = false;
  setText($('bg-count'), items.length ? String(items.length) : '');
  const seen = new Set();
  let prev = null;
  for (const b of items) {
    seen.add(b.tabId);
    const e = bgRows.get(b.tabId) || bgRow(b.tabId);
    const host = hostOf(b.url);
    setText(e.title, b.title || host || b.url || 'Untitled');
    // Without a title the host is the title already.
    setText(e.host, b.title ? host || b.url : '');
    e.host.hidden = !e.host.textContent;
    e.row.title = [b.title, b.url].filter(Boolean).join('\n');
    setText(e.ask, b.pending ? `Waiting for your answer in the browser: ${b.pending}` : '');
    e.ask.hidden = !b.pending;
    setText(e.last, b.last ? `Last: ${b.last}` : 'Nothing done yet');
    e.dot.classList.toggle('busy', b.busy);
    e.dot.classList.toggle('ask', !!b.pending);
    e.dot.title = b.pending ? 'Waiting for your answer' : b.busy ? 'Working' : 'Idle';
    e.stop.title = `Close this background tab${host ? ` (${host})` : ''} and end the agent's access to it`;
    e.takeOver.title = `Open ${host || 'this page'} in a tab of your own, signed in as the agent was, and close the background tab`;
    // Moved only when out of order, which keeps focus on its Stop button.
    const want = prev ? prev.nextSibling : box.firstChild;
    if (want !== e.row) box.insertBefore(e.row, want);
    prev = e.row;
  }
  for (const [id, e] of bgRows) {
    if (!seen.has(id)) { e.row.remove(); bgRows.delete(id); }
  }
  // Anything left that is not a row (the empty or error line) goes.
  for (const node of [...box.children]) {
    if (!node.classList.contains('bg-row')) node.remove();
  }
  if (!items.length) box.appendChild(el('div', 'bg-empty', 'No background tabs.'));
}

function backgroundFailed() {
  if (bgError) return;
  bgError = true;
  for (const e of bgRows.values()) e.row.remove();
  bgRows.clear();
  const box = $('bg-list');
  box.textContent = '';
  $('bg-count').textContent = '';
  box.appendChild(el('div', 'bg-empty', 'The background tabs could not be read.'));
}

async function stopBackground(tabId, btn) {
  btn.disabled = true;
  btn.textContent = 'Stopping';
  let failed = false;
  try {
    await loadBackground(async () => {
      const list = await biclutchPages.invoke('pages:agent-background-stop', tabId);
      return Array.isArray(list) ? list : biclutchPages.invoke('pages:agent-background');
    }, false);
  } catch {
    failed = true;
  }
  // The log gains an entry for the closed tab.
  refreshLog();
  // Still listed (the stop failed, or the tab is still closing): it can be stopped again.
  btn.textContent = failed ? 'Try again' : 'Stop';
  btn.disabled = false;
}

/**
 * Take over: the tab becomes the person's (a background tab opens as a
 * visible tab in this window). The main process answers { ok, tabId, error }.
 */
async function takeOverTab(tabId, btn) {
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = 'Taking over';
  let result = null;
  try {
    result = await biclutchPages.invoke('pages:agent-take-over', tabId);
  } catch {
    result = null;
  }
  const ok = !!(result && result.ok);
  btn.textContent = ok ? 'Taken over' : 'Try again';
  btn.title = ok ? '' : String((result && result.error) || 'The tab could not be taken over.');
  btn.disabled = ok;
  if (!ok) setTimeout(() => { btn.textContent = label; }, 3000);
  lastKey = '';
  refresh();
}

/* ---------- log ---------- */

// Re-rendered only when the log changed, so a selection survives the refresh.
let lastKey = '';

function render(entries) {
  const list = $('list');
  const items = Array.isArray(entries) ? entries : [];
  // Which tabs can be taken over changes without a new line.
  const live = items.filter((it) => it && it.canTakeOver === true).map((it) => it.tabId).join(',');
  const key = items.length ? `${items.length}|${items[0].at}|${items[0].text}|${items[items.length - 1].at}|${live}` : 'empty';
  if (key === lastKey) return;
  lastKey = key;
  list.textContent = '';
  $('count').textContent = items.length ? String(items.length) : '';
  if (!items.length) {
    list.appendChild(el('div', 'empty', 'Nothing yet. What your agent does in your tabs shows up here.'));
    return;
  }
  // Take over goes on the newest line of each tab the agent can still use.
  const offered = new Set();
  for (const it of items) {
    const kind = Object.prototype.hasOwnProperty.call(KIND_LABEL, it.kind) ? it.kind : 'action';
    const row = el('div', 'row act-row');
    row.dataset.kind = kind;
    row.appendChild(el('div', 'act-time', fmtTime(it.at)));
    row.appendChild(el('span', `act-kind ${kind}`, KIND_LABEL[kind]));
    const grow = el('div', 'grow');
    grow.appendChild(el('div', 'act-text', String(it.text == null ? '' : it.text)));
    const about = Object.prototype.hasOwnProperty.call(ASK_LABEL, it.ask) ? ` · ${ASK_LABEL[it.ask]}` : '';
    grow.appendChild(el('div', 'act-tab', tabLabel(it.tabId) + about));
    row.appendChild(grow);
    if (it.canTakeOver === true && Number.isInteger(it.tabId) && !offered.has(it.tabId)) {
      offered.add(it.tabId);
      const btn = el('button', 'small', 'Take over');
      btn.type = 'button';
      btn.title = it.tabId >= BACKGROUND_MIN_ID
        ? 'Open this background tab as a tab of your own and end the agent\'s access to it'
        : 'End the agent\'s access to this tab; it stays open as your tab';
      btn.addEventListener('click', () => takeOverTab(it.tabId, btn));
      row.appendChild(btn);
    }
    list.appendChild(row);
  }
}

async function refreshLog() {
  try {
    render(await biclutchPages.invoke('pages:agent-activity'));
  } catch {
    lastKey = '';
    $('list').textContent = '';
    $('list').appendChild(el('div', 'empty', 'The activity could not be read.'));
  }
}

function refreshBackground() {
  loadBackground(() => biclutchPages.invoke('pages:agent-background'), true).catch(() => { });
}

// The two are read separately, so one failing never hides the other.
function refresh() {
  refreshBackground();
  refreshLog();
}

refresh();
const timer = setInterval(refresh, REFRESH_MS);
window.addEventListener('beforeunload', () => clearInterval(timer));
