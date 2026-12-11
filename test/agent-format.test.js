'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  formatSnapshot, formatElement, formatPageText, formatHidden, formatTabs, NO_TABS_HINT,
} = require('../src/main/agent/format');

test('formatSnapshot produces the documented layout', () => {
  const text = formatSnapshot({
    title: 'Example Domain',
    url: 'https://example.com/',
    elements: [
      { ref: 'e1', role: 'link', name: 'More information...', href: 'https://www.iana.org/domains/example' },
      { ref: 'e2', role: 'textbox', name: 'Email', value: 'me@example.com' },
      { ref: 'e3', role: 'textbox', name: 'Password', redacted: true },
      { ref: 'e4', role: 'button', name: 'Sign in' },
    ],
    text: 'Example Domain This domain is for use in illustrative examples...',
    truncated: false,
  });
  assert.equal(text, [
    'Page: Example Domain',
    'URL: https://example.com/',
    '[e1] link "More information..." -> https://www.iana.org/domains/example',
    '[e2] textbox "Email" value="me@example.com"',
    '[e3] textbox "Password" value=[hidden]',
    '[e4] button "Sign in"',
    '--- text ---',
    'Example Domain This domain is for use in illustrative examples...',
  ].join('\n'));
});

test('formatElement: redaction wins over any value that slipped through', () => {
  assert.equal(formatElement({ ref: 'e3', role: 'textbox', name: 'Card', value: '4111', redacted: true }),
    '[e3] textbox "Card" value=[hidden]');
});

test('formatElement: checked, mixed, unchecked, disabled', () => {
  assert.equal(formatElement({ ref: 'e5', role: 'checkbox', name: 'Remember me', checked: true }),
    '[e5] checkbox "Remember me" checked');
  assert.equal(formatElement({ ref: 'e6', role: 'checkbox', name: 'All', checked: 'mixed' }),
    '[e6] checkbox "All" checked=mixed');
  assert.equal(formatElement({ ref: 'e7', role: 'radio', name: 'Card', checked: false, disabled: true }),
    '[e7] radio "Card" unchecked disabled');
  assert.equal(formatElement({ ref: 'e8', role: 'button', name: 'Save', disabled: true }),
    '[e8] button "Save" disabled');
});

test('formatElement: element order of parts is name, value, state, href', () => {
  assert.equal(formatElement({
    ref: 'e9', role: 'link', name: 'Docs', value: 'x', checked: true, disabled: true, href: 'https://d.example/',
  }), '[e9] link "Docs" value="x" checked disabled -> https://d.example/');
});

test('formatElement: empty name and empty value are left out', () => {
  assert.equal(formatElement({ ref: 'e10', role: 'button', name: '' }), '[e10] button');
  assert.equal(formatElement({ ref: 'e11', role: 'textbox', name: 'Search', value: '' }), '[e11] textbox "Search"');
  assert.equal(formatElement({ ref: 'e12', role: 'textbox', name: 'Q', value: null }), '[e12] textbox "Q"');
  assert.equal(formatElement({ ref: 'e13', name: 'x' }), '[e13] element "x"');
});

test('formatElement: quotes and backslashes in names and values stay on one unambiguous line', () => {
  assert.equal(formatElement({ ref: 'e1', role: 'button', name: 'Say "hi"' }), '[e1] button "Say \\"hi\\""');
  assert.equal(formatElement({ ref: 'e2', role: 'textbox', name: 'Path', value: 'C:\\x' }),
    '[e2] textbox "Path" value="C:\\\\x"');
  assert.equal(formatElement({ ref: 'e3', role: 'textbox', name: 'Bio', value: 'a\nb' }),
    '[e3] textbox "Bio" value="a\\nb"');
  assert.equal(formatElement({ ref: 'e4', role: 'textbox', name: 'Count', value: 3 }), '[e4] textbox "Count" value="3"');
});

test('formatSnapshot: empty page', () => {
  assert.equal(formatSnapshot({ title: '', url: 'https://example.com/', elements: [], text: '' }), [
    'Page: (untitled)',
    'URL: https://example.com/',
    '(no interactive elements)',
    '--- text ---',
    '(no text)',
  ].join('\n'));
});

test('formatSnapshot: tolerates a missing or partial snapshot', () => {
  assert.equal(formatSnapshot(undefined), 'Page: (untitled)\nURL: \n(no interactive elements)\n--- text ---\n(no text)');
  assert.match(formatSnapshot({ elements: 'nope', text: 'hi' }), /\(no interactive elements\)\n--- text ---\nhi$/);
});

test('formatSnapshot: truncated adds a closing note', () => {
  const text = formatSnapshot({
    title: 'Long', url: 'https://example.com/', elements: [{ ref: 'e1', role: 'link', name: 'A' }], text: 'abc …', truncated: true,
  });
  const lines = text.split('\n');
  assert.equal(lines[4], 'abc …');
  assert.match(lines[5], /^--- truncated: .*read_page.* ---$/);
  assert.equal(lines.length, 6);
});

test('formatPageText', () => {
  assert.equal(formatPageText({ title: 'T', url: 'https://example.com/', text: 'Hello\nWorld', truncated: false }),
    'Page: T\nURL: https://example.com/\n--- text ---\nHello\nWorld');
  const cut = formatPageText({ title: 'T', url: 'u', text: 'x', truncated: true });
  assert.match(cut, /\n--- truncated: .*maxChars.* ---$/);
  assert.equal(formatPageText(null), 'Page: (untitled)\nURL: \n--- text ---\n(no text)');
});

test('formatTabs lists tabId, access, title and url', () => {
  const text = formatTabs([
    { tabId: 12, title: 'Example Domain', url: 'https://example.com/', access: 'shared' },
    { tabId: 15, title: 'Say "hi"', url: 'https://hi.example/', access: 'agent' },
    { tabId: 16, title: '', url: '', access: 'agent' },
  ]);
  // The bridge does not record which agent opened a tab: another agent's
  // tabs (the built-in assistant's too) are listed the same way.
  assert.equal(text, [
    'Tabs you can use (shared = handed to you by the person, agent = opened by an agent, you or another):',
    '- tabId 12 (shared) "Example Domain" https://example.com/',
    '- tabId 15 (agent) "Say \\"hi\\"" https://hi.example/',
    '- tabId 16 (agent) "(untitled)"',
  ].join('\n'));
});

test('formatTabs with no tabs gives the hand-off hint', () => {
  assert.equal(formatTabs([]), NO_TABS_HINT);
  assert.equal(formatTabs(undefined), NO_TABS_HINT);
  assert.match(NO_TABS_HINT, /Hand this tab to your agent/);
  assert.match(NO_TABS_HINT, /open_tab/);
});

test('formatHidden says what a screenshot blacked out, and nothing when nothing was', () => {
  assert.equal(formatHidden({ fields: 0, frames: 0 }), '');
  assert.equal(formatHidden(undefined), '');
  assert.equal(formatHidden({ fields: -1, frames: 'x' }), '');
  assert.equal(formatHidden({ fields: 1, frames: 0 }),
    'Blacked out in the image: 1 password, payment or one-time-code field. Use snapshot to see what the page contains.');
  assert.equal(formatHidden({ fields: 2, frames: 1 }),
    'Blacked out in the image: 2 password, payment or one-time-code fields and 1 embedded frame from another site. '
    + 'Use snapshot to see what the page contains.');
  assert.equal(formatHidden({ frames: 3 }),
    'Blacked out in the image: 3 embedded frames from another site. Use snapshot to see what the page contains.');
});

test('formatSnapshot lists frame elements under their frame, a blocked frame only by its key, and frame text after the page\'s', () => {
  const { formatSnapshot: format } = require('../src/main/agent/format');
  const text = format({
    title: 'Shop',
    url: 'https://shop.example/',
    elements: [
      { ref: 'e1', role: 'button', name: 'Buy' },
      { ref: 'e2', role: 'file', name: 'Photo', hidden: true },
      { ref: 'f1:e1', role: 'button', name: 'Map', frame: 'f1' },
      { ref: 'f1:e2', role: 'textbox', name: 'Card number', redacted: true, frame: 'f1' },
    ],
    frames: [
      { key: 'f1', url: 'https://maps.example/embed', usable: true, text: 'Map data', count: 2 },
      { key: 'f2', usable: false },
      { key: 'f3', url: 'https://ads.example/', usable: true, skipped: true },
    ],
    text: 'Shop text',
    truncated: false,
  });
  assert.equal(text, [
    'Page: Shop',
    'URL: https://shop.example/',
    '[e1] button "Buy"',
    '[e2] file "Photo" (hidden)',
    '--- frame f1: https://maps.example/embed ---',
    '[f1:e1] button "Map"',
    '[f1:e2] textbox "Card number" value=[hidden]',
    '--- frame f2: a page agents cannot use (left out) ---',
    '--- frame f3: https://ads.example/ (not looked into: too many frames or elements) ---',
    '--- text ---',
    'Shop text',
    '--- frame f1 text ---',
    'Map data',
  ].join('\n'));
});

test('formatSnapshot says when frames could not be looked into', () => {
  const { formatSnapshot: format } = require('../src/main/agent/format');
  const text = format({ title: 'T', url: 'https://a.example/', elements: [], text: '', framesNote: 'This page has embedded frames, and x.' });
  assert.match(text, /\n--- This page has embedded frames, and x\. ---\n--- text ---/);
});

test('formatBytes, formatMatches and formatDownloads', () => {
  const { formatBytes, formatMatches, formatDownloads } = require('../src/main/agent/format');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatBytes(-1), 'unknown size');
  assert.equal(formatMatches('Sign in', { matches: [] }), 'No visible element contains "Sign in".');
  assert.equal(formatMatches('Sign in', { matches: [{ ref: 'e3', role: 'button', name: 'Sign in' }], more: true }),
    'Found 1 element containing "Sign in":\n[e3] button "Sign in"\n--- more matches were left out: give longer text, or take a snapshot ---');
  assert.equal(formatDownloads([]), 'No downloads by agents in this run of Biclutch.');
  assert.equal(formatDownloads([{ filename: 'a "b".txt', size: 0, state: 'interrupted', path: '' }]),
    'Downloads by agents in this run of Biclutch (newest first):\n- "a \\"b\\".txt" (unknown size, failed) not saved');
});
