'use strict';

// Turns page-driver results into the compact text agents read.

const NO_TABS_HINT = 'No tabs are available to you. Ask the person to click the two-rings button ("Hand this tab to your agent") on the tab they want '
  + 'help with, or open a new tab yourself with open_tab.';

// JSON quoting keeps a name or value containing quotes on one unambiguous line.
const quote = (value) => JSON.stringify(String(value));

/** One snapshot element: `[e2] textbox "Email" value="me@example.com"`. */
function formatElement(el) {
  let line = `[${el.ref}] ${el.role || 'element'}`;
  if (el.name) line += ` ${quote(el.name)}`;
  if (el.redacted) line += ' value=[hidden]';
  else if (el.value !== undefined && el.value !== null && el.value !== '') line += ` value=${quote(el.value)}`;
  if (el.checked === true) line += ' checked';
  else if (el.checked === 'mixed') line += ' checked=mixed';
  else if (el.checked === false) line += ' unchecked';
  if (el.disabled) line += ' disabled';
  if (el.hidden) line += ' (hidden)';
  if (el.href) line += ` -> ${el.href}`;
  return line;
}

/** The header line of a frame in a snapshot: "--- frame f2: https://maps.example/embed ---". */
function frameHeader(f) {
  if (!f.usable) return `--- frame ${f.key}: a page agents cannot use (left out) ---`;
  let line = `--- frame ${f.key}: ${f.url || '(no address)'}`;
  if (f.skipped) line += ' (not looked into: too many frames or elements)';
  else if (f.error) line += ` (${f.error})`;
  return `${line} ---`;
}

function formatSnapshot(snapshot) {
  const s = snapshot || {};
  const elements = Array.isArray(s.elements) ? s.elements : [];
  const frames = Array.isArray(s.frames) ? s.frames : [];
  const lines = [`Page: ${s.title || '(untitled)'}`, `URL: ${s.url || ''}`];
  const own = elements.filter((el) => !el.frame);
  if (own.length) {
    for (const el of own) lines.push(formatElement(el));
  } else {
    lines.push('(no interactive elements)');
  }
  // Elements inside frames, under their frame; refs like f2:e5 work in every tool.
  for (const f of frames) {
    lines.push(frameHeader(f));
    for (const el of elements) if (el.frame === f.key) lines.push(formatElement(el));
  }
  if (s.framesNote) lines.push(`--- ${s.framesNote} ---`);
  lines.push('--- text ---', s.text || '(no text)');
  for (const f of frames) {
    if (f.usable && f.text) lines.push(`--- frame ${f.key} text ---`, f.text);
  }
  if (s.truncated || frames.some((f) => f.truncated)) {
    lines.push('--- truncated: elements far from the visible area or text past the limit were left out. '
      + 'Scroll and take a new snapshot, or use read_page for the full text. ---');
  }
  return lines.join('\n');
}

/** read_page result: title, URL and the page text. */
function formatPageText(page) {
  const p = page || {};
  const lines = [`Page: ${p.title || '(untitled)'}`, `URL: ${p.url || ''}`, '--- text ---', p.text || '(no text)'];
  if (p.truncated) lines.push('--- truncated: call read_page with a larger maxChars to read more ---');
  return lines.join('\n');
}

/** What a screenshot blacked out, or '' when nothing was. */
function formatHidden(hidden) {
  const h = hidden || {};
  const count = (n) => (Number.isInteger(n) && n > 0 ? n : 0);
  const fields = count(h.fields);
  const frames = count(h.frames);
  const parts = [];
  if (fields) parts.push(`${fields} password, payment or one-time-code field${fields === 1 ? '' : 's'}`);
  if (frames) parts.push(`${frames} embedded frame${frames === 1 ? '' : 's'} from another site`);
  if (!parts.length) return '';
  return `Blacked out in the image: ${parts.join(' and ')}. Use snapshot to see what the page contains.`;
}

function formatTabs(list) {
  const tabs = Array.isArray(list) ? list : [];
  if (!tabs.length) return NO_TABS_HINT;
  const lines = ['Tabs you can use (shared = handed to you by the person, agent = opened by an agent, you or another):'];
  for (const t of tabs) {
    lines.push(`- tabId ${t.tabId} (${t.access}) ${quote(t.title || '(untitled)')} ${t.url || ''}`.trimEnd());
  }
  return lines.join('\n');
}

/** "512 B", "1.4 KB", "23.0 MB": a file size for the person and the agent. */
function formatBytes(n) {
  const size = Number(n);
  if (!Number.isFinite(size) || size < 0) return 'unknown size';
  if (size < 1024) return `${size} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = size / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

/** find's result: one line per element (with its text when that differs from its name). */
function formatMatches(text, res) {
  const r = res || {};
  const matches = Array.isArray(r.matches) ? r.matches : [];
  const what = quote(text);
  if (!matches.length) {
    const lines = [r.interactiveOnly ? `No interactive element mentions ${what}. Use read_page to search the text.`
      : `No visible element contains ${what}.`];
    if (r.framesNote) lines.push(r.framesNote);
    return lines.join('\n');
  }
  const lines = [`Found ${matches.length} element${matches.length === 1 ? '' : 's'} containing ${what}:`];
  for (const m of matches) {
    let line = formatElement(m);
    if (m.text) line += ` text=${quote(m.text)}`;
    lines.push(line);
  }
  if (r.more) lines.push('--- more matches were left out: give longer text, or take a snapshot ---');
  if (r.framesNote) lines.push(r.framesNote);
  return lines.join('\n');
}

const DOWNLOAD_STATES = { running: 'downloading', progressing: 'downloading', paused: 'paused', done: 'finished', cancelled: 'cancelled', interrupted: 'failed' };

/** list_downloads' result. `items` are download records: { filename, size, received, state, path, tabId }. */
function formatDownloads(items, { tabId, more = false } = {}) {
  const list = Array.isArray(items) ? items : [];
  const where = tabId !== undefined ? ` from tab ${tabId}` : '';
  if (!list.length) return `No downloads${where} by agents in this run of Biclutch.`;
  const lines = [`Downloads${where} by agents in this run of Biclutch (newest first):`];
  for (const r of list) {
    const state = DOWNLOAD_STATES[r.state] || String(r.state || 'unknown');
    const size = Number(r.size) > 0 ? formatBytes(r.size) : 'unknown size';
    const progress = state === 'downloading' && Number(r.size) > 0 ? `, ${Math.floor((Number(r.received) / Number(r.size)) * 100)}%` : '';
    const from = r.tabId !== undefined && r.tabId !== null && tabId === undefined ? `, from tab ${r.tabId}` : '';
    // A cancelled or failed download keeps the path it would have had, but nothing is there.
    const kept = r.path && !['cancelled', 'interrupted'].includes(r.state);
    lines.push(`- ${quote(r.filename || '(no name)')} (${size}, ${state}${progress}${from}) ${kept ? `saved to ${r.path}` : 'not saved'}`);
  }
  if (more) lines.push('--- older downloads were left out ---');
  return lines.join('\n');
}

module.exports = {
  formatSnapshot, formatElement, formatPageText, formatHidden, formatTabs, formatBytes, formatMatches, formatDownloads, NO_TABS_HINT,
};
