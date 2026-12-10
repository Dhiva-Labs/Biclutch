'use strict';
/* global biclutchPages */

// biclutch://activity: what agents did and asked in the person's tabs, newest
// first. The main process keeps the log in memory only. Everything is shown
// with textContent: entries hold page text such as button names.

const REFRESH_MS = 2000;
const KIND_LABEL = { action: 'Action', approval: 'Approval', denied: 'Denied', access: 'Access' };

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

// Re-rendered only when the log changed, so a selection survives the refresh.
let lastKey = '';

function render(entries) {
  const list = $('list');
  const items = Array.isArray(entries) ? entries : [];
  const key = items.length ? `${items.length}|${items[0].at}|${items[0].text}|${items[items.length - 1].at}` : 'empty';
  if (key === lastKey) return;
  lastKey = key;
  list.textContent = '';
  $('count').textContent = items.length ? String(items.length) : '';
  if (!items.length) {
    list.appendChild(el('div', 'empty', 'Nothing yet. What your agent does in your tabs shows up here.'));
    return;
  }
  for (const it of items) {
    const kind = Object.prototype.hasOwnProperty.call(KIND_LABEL, it.kind) ? it.kind : 'action';
    const row = el('div', 'row act-row');
    row.dataset.kind = kind;
    row.appendChild(el('div', 'act-time', fmtTime(it.at)));
    row.appendChild(el('span', `act-kind ${kind}`, KIND_LABEL[kind]));
    const grow = el('div', 'grow');
    grow.appendChild(el('div', 'act-text', String(it.text == null ? '' : it.text)));
    grow.appendChild(el('div', 'act-tab', `Tab ${Number.isInteger(it.tabId) ? it.tabId : '?'}`));
    row.appendChild(grow);
    list.appendChild(row);
  }
}

async function refresh() {
  try {
    render(await biclutchPages.invoke('pages:agent-activity'));
  } catch {
    lastKey = '';
    $('list').textContent = '';
    $('list').appendChild(el('div', 'empty', 'The activity could not be read.'));
  }
}

refresh();
const timer = setInterval(refresh, REFRESH_MS);
window.addEventListener('beforeunload', () => clearInterval(timer));
