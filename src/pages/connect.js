'use strict';
/* global biclutchPages */

// biclutch://connect: adds Biclutch to the AI apps on this computer, one row
// per app. Every app gets Biclutch's stdio connector under the server name
// "biclutch", never the HTTP endpoint or the token; the main process does the
// writing and keeps a backup. Everything is shown with textContent: names,
// details and errors come from other apps' files and command lines.

// While the page is visible the mode is checked this often, so the note about
// Just browse mode follows the toolbar switch.
const MODE_POLL_MS = 3000;
// Focus and visibility changes check the apps again, at most this often
// (checking can run the apps' own commands).
const RECHECK_MS = 2000;

const $ = (id) => document.getElementById(id);
const call = (ch, ...args) => biclutchPages.invoke(ch, ...args);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

// Electron prefixes errors thrown by an ipcMain handler; show only the message.
function errText(err) {
  const msg = String((err && err.message) || err || '')
    .replace(/^Error invoking remote method '[^']*': /, '')
    .replace(/^[A-Za-z]*Error: /, '');
  return msg || 'Something went wrong.';
}

/** pages:clients-list, checked: [{ id, name, installed, connected, detail, method, needsRestart, error }]. */
function cleanClients(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  const out = [];
  for (const c of list) {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string' || !c.id || seen.has(c.id)) continue;
    seen.add(c.id);
    out.push({
      id: c.id,
      name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : c.id,
      installed: c.installed === true,
      connected: c.connected === true,
      detail: typeof c.detail === 'string' ? c.detail.trim() : '',
      method: c.method === 'cli' ? 'cli' : 'file',
      needsRestart: c.needsRestart === true,
      error: typeof c.error === 'string' ? c.error.trim() : '',
    });
  }
  return out;
}

// A steady colour per app, so the list is easy to scan.
const hueOf = (text) => [...text].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);

/** What adding Biclutch changes in the app, for the confirm question. */
function whatChanges(c) {
  const where = c.detail ? ` (${c.detail.replace(/\.+$/, '')})` : '';
  return c.method === 'cli'
    ? `It runs ${c.name}'s own command to add a server named "biclutch"${where}`
    : `It adds a server named "biclutch" to ${c.name}'s settings${where}`;
}

/* ---------- state ---------- */

let clients = null;       // the last list read, or null before the first one
let loadError = '';       // why the list could not be read
let working = null;       // { id, connect } while an app is being changed
let checkedAt = 0;        // when the apps were last checked on focus or Refresh
// id -> { text, seq, seen }: the error of the last Connect or Disconnect. It
// stays until a later list shows the app set up differently (fixed by hand,
// say), or until Refresh or the next click on the row; `seen` is how the app
// looked in the list read right after the failure, `seq` that read's number.
const rowErrors = new Map();
// id -> { connected, text }: a line about restarting the app, shown under
// the status while the app stays the way the last action left it.
const notes = new Map();
// Rows are kept per app and only their text is changed, so a refresh never
// takes keyboard focus off a button.
const rows = new Map(); // id -> { row, tile, name, detail, status, hint, btn }

function rowFor(id) {
  const have = rows.get(id);
  if (have) return have;
  const row = el('div', 'row cn-row');
  row.dataset.id = id;
  const tile = el('div', 'fav-tile cn-tile');
  tile.setAttribute('aria-hidden', 'true');
  const grow = el('div', 'grow');
  const name = el('div', 'label');
  const detail = el('div', 'sub cn-detail');
  const status = el('div', 'sub status');
  const hint = el('div', 'sub cn-hint');
  grow.append(name, detail, status, hint);
  const btn = el('button', 'small');
  btn.type = 'button';
  btn.addEventListener('click', () => {
    const c = clients && clients.find((x) => x.id === id);
    if (c) change(c, !c.connected);
  });
  row.append(tile, grow, btn);
  const entry = { row, tile, name, detail, status, hint, btn };
  rows.set(id, entry);
  return entry;
}

function statusOf(c) {
  const failed = rowErrors.get(c.id);
  const err = (failed && failed.text) || c.error;
  if (err) return { text: err, cls: 'bad' };
  if (c.connected) return { text: 'Connected', cls: 'ok' };
  if (c.installed) return { text: 'Ready to connect', cls: '' };
  return { text: 'Not installed', cls: '' };
}

function renderRow(e, c) {
  const busy = !!working && working.id === c.id;
  setText(e.name, c.name);
  setText(e.detail, c.detail);
  e.detail.hidden = !c.detail;
  e.detail.title = c.detail;
  const st = statusOf(c);
  setText(e.status, st.text);
  e.status.classList.toggle('ok', st.cls === 'ok');
  e.status.classList.toggle('bad', st.cls === 'bad');
  const note = notes.get(c.id);
  const hint = note && note.connected === c.connected && st.cls !== 'bad' ? note.text : '';
  setText(e.hint, hint);
  e.hint.hidden = !hint;
  setText(e.tile, (c.name[0] || '?').toUpperCase());
  e.tile.style.background = `hsl(${hueOf(c.id)} 50% 46%)`;
  e.row.classList.toggle('missing', !c.installed && !c.connected);
  e.row.classList.toggle('busy', busy);
  e.row.setAttribute('aria-busy', busy ? 'true' : 'false');

  // An app that isn't installed has nothing to add Biclutch to; one that
  // still lists Biclutch can always have it removed.
  const connect = !c.connected;
  setText(e.btn, busy ? (working.connect ? 'Connecting…' : 'Removing…') : connect ? 'Connect' : 'Disconnect');
  e.btn.classList.toggle('primary', connect && c.installed && !busy);
  e.btn.disabled = !!working || (connect && !c.installed);
  e.btn.title = connect && !c.installed ? `Install ${c.name} first`
    : connect ? (c.method === 'cli' ? `Runs ${c.name}'s own command to add Biclutch` : `Adds Biclutch to ${c.name}'s settings`)
      : `Removes Biclutch from ${c.name}`;
}

function message(text, bad) {
  const box = $('cn-list');
  for (const e of rows.values()) e.row.remove();
  rows.clear();
  box.textContent = '';
  box.appendChild(el('div', bad ? 'cn-empty bad' : 'cn-empty', text));
}

function render() {
  $('cn-refresh').disabled = !!working;
  if (!clients) {
    setText($('cn-count'), '');
    message(loadError ? `Your AI apps could not be checked. ${loadError}` : 'Checking your AI apps…', !!loadError);
    return;
  }
  const n = clients.filter((c) => c.connected).length;
  setText($('cn-count'), n ? `${n} connected` : '');
  if (!clients.length) { message('No AI apps are known to this version of Biclutch.', false); return; }
  const box = $('cn-list');
  const seen = new Set();
  let prev = null;
  for (const c of clients) {
    seen.add(c.id);
    const e = rowFor(c.id);
    renderRow(e, c);
    // Moved only when out of order, which keeps focus on its button.
    const want = prev ? prev.nextSibling : box.firstChild;
    if (want !== e.row) box.insertBefore(e.row, want);
    prev = e.row;
  }
  for (const [id, e] of rows) {
    if (!seen.has(id)) { e.row.remove(); rows.delete(id); }
  }
  // Anything left that is not a row (the checking or error line) goes.
  for (const node of [...box.children]) {
    if (!node.classList.contains('cn-row')) node.remove();
  }
}

/* ---------- reading and changing ---------- */

// Answers are applied in the order they were asked for, so a slow read that
// started before a change cannot show the app as it was.
let asked = 0;
let applied = 0;

/** What a row's error was shown against; any change drops the error. */
const lookOf = (c) => (c ? [c.installed, c.connected, c.error, c.detail, c.method].join('\n') : '');

async function load(request) {
  const seq = ++asked;
  const list = cleanClients(await request());
  if (!list) throw new Error('Biclutch sent an unexpected answer.');
  if (seq > applied) {
    applied = seq;
    clients = list;
    loadError = '';
    for (const [id, failed] of rowErrors) {
      if (seq > failed.seq && lookOf(list.find((x) => x.id === id)) !== failed.seen) rowErrors.delete(id);
    }
  }
  return list;
}

async function refresh(fresh) {
  if (working) return;
  if (fresh) rowErrors.clear();
  try {
    await load(() => call('pages:clients-list'));
  } catch (err) {
    // A list already shown stays; only a first read that fails says so.
    if (!clients) loadError = errText(err);
  }
  render();
}

async function change(c, connect) {
  if (working) return;
  const question = connect
    ? `Add Biclutch to ${c.name}? ${whatChanges(c)}. A backup is kept.`
    : `Remove Biclutch from ${c.name}?`;
  if (!confirm(question)) return;
  working = { id: c.id, connect };
  rowErrors.delete(c.id);
  notes.delete(c.id);
  render();
  try {
    const list = await load(async () => {
      const res = await call(connect ? 'pages:clients-connect' : 'pages:clients-disconnect', c.id);
      return Array.isArray(res) ? res : call('pages:clients-list');
    });
    const now = list.find((x) => x.id === c.id);
    if (now && !now.error && now.connected === connect && now.needsRestart) {
      notes.set(c.id, {
        connected: connect,
        text: connect ? `Restart ${now.name} to start using Biclutch.` : `Restart ${now.name} if it's open, so it stops using Biclutch.`,
      });
    }
  } catch (err) {
    const text = errText(err);
    // It may have failed partway; show how the app is set up now.
    try { await load(() => call('pages:clients-list')); } catch { /* keep the error shown */ }
    // Recorded after that read, so it is compared with later lists only.
    rowErrors.set(c.id, { text, seq: asked, seen: lookOf(clients && clients.find((x) => x.id === c.id)) });
  } finally {
    working = null;
    render();
  }
}

/* ---------- Just browse note ---------- */

async function refreshMode() {
  let mode;
  try {
    const b = await call('pages:boot');
    mode = b && b.settings ? b.settings.mode : undefined;
  } catch {
    return; // nothing is said rather than something wrong
  }
  const box = $('cn-mode');
  const off = mode !== 'agents';
  setText(box, mode === 'browse'
    ? 'Biclutch is in Just browse mode, so connected apps can\'t use it yet. Turn on Browse with agents with the switch in the toolbar (Ctrl+Shift+M).'
    : 'Biclutch isn\'t set to Browse with agents yet, so connected apps can\'t use it. Turn it on with the switch in the toolbar (Ctrl+Shift+M).');
  box.hidden = !off;
}

$('cn-refresh').addEventListener('click', () => {
  checkedAt = Date.now();
  refresh(true);
  refreshMode();
});
$('cn-manual').addEventListener('click', (e) => {
  e.preventDefault();
  call('pages:navigate', 'biclutch://settings').catch(() => { });
});

// Coming back from installing an app, or from the toolbar, checks again.
function recheck() {
  refreshMode();
  if (Date.now() - checkedAt < RECHECK_MS) return;
  checkedAt = Date.now();
  refresh(false);
}
window.addEventListener('focus', recheck);
document.addEventListener('visibilitychange', () => { if (!document.hidden) recheck(); });

render();
recheck();
const modeTimer = setInterval(() => { if (!document.hidden) refreshMode(); }, MODE_POLL_MS);
window.addEventListener('beforeunload', () => clearInterval(modeTimer));
