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
  if (el.href) line += ` -> ${el.href}`;
  return line;
}

function formatSnapshot(snapshot) {
  const s = snapshot || {};
  const elements = Array.isArray(s.elements) ? s.elements : [];
  const lines = [`Page: ${s.title || '(untitled)'}`, `URL: ${s.url || ''}`];
  if (elements.length) {
    for (const el of elements) lines.push(formatElement(el));
  } else {
    lines.push('(no interactive elements)');
  }
  lines.push('--- text ---', s.text || '(no text)');
  if (s.truncated) {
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
  const lines = ['Tabs you can use (shared = handed to you by the person, agent = opened by you):'];
  for (const t of tabs) {
    lines.push(`- tabId ${t.tabId} (${t.access}) ${quote(t.title || '(untitled)')} ${t.url || ''}`.trimEnd());
  }
  return lines.join('\n');
}

module.exports = { formatSnapshot, formatElement, formatPageText, formatHidden, formatTabs, NO_TABS_HINT };
