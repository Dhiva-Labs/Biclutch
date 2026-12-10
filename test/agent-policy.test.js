'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const policy = require('../src/main/agent/policy');
const { JsonStore, SETTINGS_DEFAULTS } = require('../src/main/state');
const { AgentBridge, PORT_MIN, PORT_MAX } = require('../src/main/agent/bridge');

const {
  normalizeHost, normalizeHosts, hostBlocked, checkAgentUrl, isSensitiveField,
  SENSITIVE_FIELD_MESSAGE, SENSITIVE_AUTOCOMPLETE,
} = policy;

test('normalizeHost lowercases and strips scheme, path, port, wildcard and dots', () => {
  assert.equal(normalizeHost('Example.COM'), 'example.com');
  assert.equal(normalizeHost('  https://Vault.Bitwarden.com:8443/#/login?x=1  '), 'vault.bitwarden.com');
  assert.equal(normalizeHost('http://lastpass.com/vault'), 'lastpass.com');
  assert.equal(normalizeHost('lastpass.com?ref=1'), 'lastpass.com');
  assert.equal(normalizeHost('*.example.com'), 'example.com');
  assert.equal(normalizeHost('.example.com.'), 'example.com');
  assert.equal(normalizeHost('example.com:443'), 'example.com');
});

test('normalizeHost tolerates empty and non-string input', () => {
  assert.equal(normalizeHost(''), '');
  assert.equal(normalizeHost(null), '');
  assert.equal(normalizeHost(undefined), '');
  assert.equal(normalizeHost('   '), '');
  assert.equal(normalizeHost(42), '42');
});

test('normalizeHosts keeps valid unique hosts in order', () => {
  const out = normalizeHosts([
    'a.com', 'A.com', 'https://b.com/login', '*.c.com', 'bad host', 'under_score.com',
    'user@d.com', '', null, 7, '..', 'e.co.uk.',
  ]);
  assert.deepStrictEqual(out, ['a.com', 'b.com', 'c.com', '7', 'e.co.uk']);
});

test('normalizeHosts returns [] for non-arrays', () => {
  assert.deepStrictEqual(normalizeHosts('a.com'), []);
  assert.deepStrictEqual(normalizeHosts(null), []);
  assert.deepStrictEqual(normalizeHosts(undefined), []);
  assert.deepStrictEqual(normalizeHosts({ 0: 'a.com', length: 1 }), []);
});

test('normalizeHosts caps the list at 200 hosts', () => {
  const many = Array.from({ length: 250 }, (_, i) => `site${i}.example`);
  const out = normalizeHosts(many);
  assert.equal(out.length, 200);
  assert.equal(out[0], 'site0.example');
  assert.equal(out[199], 'site199.example');
});

test('hostBlocked matches the exact host and its subdomains only', () => {
  const list = ['lastpass.com', 'vault.bitwarden.com'];
  assert.equal(hostBlocked('lastpass.com', list), true);
  assert.equal(hostBlocked('eu.lastpass.com', list), true);
  assert.equal(hostBlocked('a.b.lastpass.com', list), true);
  assert.equal(hostBlocked('notlastpass.com', list), false);
  assert.equal(hostBlocked('lastpass.com.evil.example', list), false);
  assert.equal(hostBlocked('vault.bitwarden.com', list), true);
  assert.equal(hostBlocked('bitwarden.com', list), false);
  assert.equal(hostBlocked('example.com', list), false);
});

test('hostBlocked normalizes both sides (case, trailing dot, pasted URLs, wildcards)', () => {
  assert.equal(hostBlocked('LastPass.COM.', ['lastpass.com']), true);
  assert.equal(hostBlocked('eu.lastpass.com', ['https://LastPass.com/login']), true);
  assert.equal(hostBlocked('x.example.com', ['*.example.com']), true);
  assert.equal(hostBlocked('https://eu.lastpass.com/vault', ['lastpass.com']), true);
});

test('hostBlocked is false for empty hosts, empty entries and missing lists', () => {
  assert.equal(hostBlocked('', ['lastpass.com']), false);
  assert.equal(hostBlocked(null, ['lastpass.com']), false);
  assert.equal(hostBlocked('lastpass.com', []), false);
  assert.equal(hostBlocked('lastpass.com', null), false);
  assert.equal(hostBlocked('lastpass.com', undefined), false);
  assert.equal(hostBlocked('lastpass.com', ['', '   ', null]), false);
});

test('checkAgentUrl accepts http and https and returns the normalized URL', () => {
  assert.deepStrictEqual(checkAgentUrl('https://Example.com', []), { ok: true, url: 'https://example.com/' });
  assert.deepStrictEqual(checkAgentUrl('http://example.com/a?b=1#c'), { ok: true, url: 'http://example.com/a?b=1#c' });
  assert.deepStrictEqual(checkAgentUrl('  https://example.com/path  ', ['lastpass.com']),
    { ok: true, url: 'https://example.com/path' });
  assert.equal(checkAgentUrl('https://localhost:3000/', []).ok, true);
});

test('checkAgentUrl rejects invalid and relative URLs', () => {
  const invalid = { ok: false, reason: 'That is not a valid URL.' };
  assert.deepStrictEqual(checkAgentUrl('example.com', []), invalid);
  assert.deepStrictEqual(checkAgentUrl('/relative/path', []), invalid);
  assert.deepStrictEqual(checkAgentUrl('', []), invalid);
  assert.deepStrictEqual(checkAgentUrl(undefined, []), invalid);
  assert.deepStrictEqual(checkAgentUrl(null, []), invalid);
  assert.deepStrictEqual(checkAgentUrl('https://', []), invalid);
});

test('checkAgentUrl rejects every scheme except http and https', () => {
  const reason = 'Agents can only use http and https pages.';
  for (const url of [
    'file:///etc/passwd', 'javascript:alert(1)', 'biclutch://settings', 'data:text/html,hi',
    'chrome://settings', 'devtools://devtools/bundled/inspector.html', 'ftp://example.com/',
    'about:blank', 'blob:https://example.com/123', 'ws://example.com/',
  ]) {
    assert.deepStrictEqual(checkAgentUrl(url, []), { ok: false, reason }, url);
  }
});

test('checkAgentUrl rejects credentials in the URL', () => {
  const reason = 'URLs with a user name or password in them are not allowed.';
  assert.deepStrictEqual(checkAgentUrl('https://user:pw@example.com/', []), { ok: false, reason });
  assert.deepStrictEqual(checkAgentUrl('https://user@example.com/', []), { ok: false, reason });
  assert.deepStrictEqual(checkAgentUrl('https://:pw@example.com/', []), { ok: false, reason });
});

test('checkAgentUrl refuses blocked hosts and their subdomains', () => {
  const blocked = ['lastpass.com', 'my.1password.com'];
  assert.deepStrictEqual(checkAgentUrl('https://lastpass.com/vault', blocked),
    { ok: false, reason: 'Agents are blocked on lastpass.com in Settings.' });
  assert.deepStrictEqual(checkAgentUrl('https://eu.lastpass.com/', blocked),
    { ok: false, reason: 'Agents are blocked on eu.lastpass.com in Settings.' });
  assert.deepStrictEqual(checkAgentUrl('HTTP://MY.1PASSWORD.COM/signin', blocked),
    { ok: false, reason: 'Agents are blocked on my.1password.com in Settings.' });
  assert.equal(checkAgentUrl('https://lastpass.com./', blocked).ok, false);
  assert.equal(checkAgentUrl('https://1password.com/', blocked).ok, true);
  assert.equal(checkAgentUrl('https://notlastpass.com/', blocked).ok, true);
  assert.equal(checkAgentUrl('https://lastpass.com/', undefined).ok, true);
});

test('isSensitiveField: password inputs, whatever the case', () => {
  assert.equal(isSensitiveField({ tag: 'input', type: 'password' }), true);
  assert.equal(isSensitiveField({ tag: 'INPUT', type: 'PassWord' }), true);
  assert.equal(isSensitiveField({ tag: 'input', type: 'text' }), false);
  assert.equal(isSensitiveField({ tag: 'textarea', type: 'password' }), false);
  assert.equal(isSensitiveField({ tag: 'div', type: 'password' }), false);
});

test('isSensitiveField: payment and secret autocomplete tokens, alone or among others', () => {
  for (const autocomplete of [
    'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-name', 'CC-NUMBER',
    'one-time-code', 'current-password', 'new-password', ' ONE-TIME-CODE ',
    'section-checkout billing cc-number', 'shipping cc-exp', 'username current-password',
    'section-a\tbilling\ncc-csc',
  ]) {
    assert.equal(isSensitiveField({ tag: 'input', type: 'text', autocomplete }), true, autocomplete);
  }
  // Applies to any tag, not just inputs.
  assert.equal(isSensitiveField({ tag: 'select', autocomplete: 'cc-exp-month' }), true);
  assert.equal(isSensitiveField({ tag: 'textarea', autocomplete: 'one-time-code' }), true);
});

test('isSensitiveField: ordinary fields are not sensitive', () => {
  for (const autocomplete of [
    '', 'off', 'on', 'username', 'email', 'name', 'shipping street-address', 'occ-number',
    'cc', 'xcc-number', 'password', 'one-time', 'tel',
  ]) {
    assert.equal(isSensitiveField({ tag: 'input', type: 'text', autocomplete }), false, autocomplete);
  }
  assert.equal(isSensitiveField(), false);
  assert.equal(isSensitiveField({}), false);
  assert.equal(isSensitiveField({ tag: null, type: undefined, autocomplete: null }), false);
});

test('shared constants', () => {
  assert.equal(SENSITIVE_FIELD_MESSAGE, 'Password and payment fields are for the person. Ask them to fill it in.');
  assert.ok(SENSITIVE_AUTOCOMPLETE instanceof Set);
  assert.deepStrictEqual([...SENSITIVE_AUTOCOMPLETE].sort(), ['current-password', 'new-password', 'one-time-code']);
});

// ---------- fields without type=password or an autocomplete token ----------

test('isSensitiveField: card fields marked only by name, id or placeholder (autocomplete=off)', () => {
  for (const field of [
    // WooCommerce's stock credit-card form.
    { tag: 'input', type: 'tel', autocomplete: 'off', id: 'stripe-card-cvc', name: 'stripe-card-cvc', placeholder: 'CVC' },
    { tag: 'input', type: 'tel', autocomplete: 'off', id: 'stripe-card-number', placeholder: '•••• •••• •••• ••••' },
    { tag: 'input', type: 'tel', autocomplete: 'off', id: 'stripe-card-expiry', placeholder: 'MM / YY' },
    { tag: 'input', type: 'text', name: 'cvv' },
    { tag: 'input', type: 'text', label: 'Security code' },
    { tag: 'input', type: 'number', name: 'cardNumber' },
    { tag: 'input', type: 'text', placeholder: 'MMYY' },
    { tag: 'input', type: 'month', name: 'cardExpiration' },
    { tag: 'select', name: 'exp_month' },
    { tag: 'select', name: 'expYear' },
    { tag: 'select', id: 'cc-exp-year' },
  ]) {
    assert.equal(isSensitiveField(field), true, JSON.stringify(field));
  }
});

test('isSensitiveField: CSS-masked inputs (-webkit-text-security) are secret whatever their type', () => {
  for (const textSecurity of ['disc', 'circle', 'square', 'DISC ']) {
    assert.equal(isSensitiveField({ tag: 'input', type: 'text', autocomplete: 'off', textSecurity }), true, textSecurity);
  }
  assert.equal(isSensitiveField({ tag: 'input', type: 'text', textSecurity: 'none' }), false);
  assert.equal(isSensitiveField({ tag: 'input', type: 'text', textSecurity: '' }), false);
  assert.equal(isSensitiveField({ tag: 'input', type: 'text', textSecurity: undefined }), false);
});

test('isSensitiveField: PIN, password and one-time-code fields named as such', () => {
  for (const field of [
    { tag: 'input', type: 'text', label: 'PIN' },
    { tag: 'input', type: 'tel', name: 'card_pin' },
    { tag: 'input', type: 'text', name: 'password' }, // "show password" swaps the type
    { tag: 'input', type: 'text', name: 'user_pwd' },
    { tag: 'input', type: 'text', name: 'otp' },
    { tag: 'input', type: 'text', name: 'totp' },
    { tag: 'input', type: 'text', name: 'passcode' },
    { tag: 'input', type: 'text', id: 'verificationCode' },
    { tag: 'input', type: 'text', name: 'login_code' },
    { tag: 'input', type: 'text', name: 'mfaCode' },
    { tag: 'input', type: 'tel', placeholder: 'One-time code' },
    { tag: 'input', type: 'text', label: 'Enter your one time password' },
  ]) {
    assert.equal(isSensitiveField(field), true, JSON.stringify(field));
  }
});

test('isSensitiveField: segmented code boxes are secret together when any of them is', () => {
  // Six maxlength=1 boxes; only the first carries autocomplete=one-time-code.
  const boxes = Array.from({ length: 6 }, (_, i) => ({
    tag: 'input', type: 'tel', maxLength: 1, autocomplete: i === 0 ? 'one-time-code' : 'off', id: `d${i}`,
  }));
  for (const box of boxes) {
    assert.equal(isSensitiveField({ ...box, group: boxes.filter((b) => b !== box) }), true, box.id);
  }
  // Three boxes, one of them named as a code.
  const three = [
    { tag: 'input', type: 'text', maxLength: 1, name: 'otp-1' },
    { tag: 'input', type: 'text', maxLength: 1, name: 'x2' },
    { tag: 'input', type: 'text', maxLength: 1, name: 'x3' },
  ];
  assert.equal(isSensitiveField({ ...three[2], group: three.slice(0, 2) }), true);
  // Four unnamed single-character boxes side by side are a code too.
  const four = Array.from({ length: 4 }, () => ({ tag: 'input', type: 'text', maxLength: 1 }));
  assert.equal(isSensitiveField({ ...four[0], group: four.slice(1) }), true);
});

test('isSensitiveField: ordinary fields stay usable', () => {
  for (const field of [
    { tag: 'input', type: 'text', name: 'q', placeholder: 'Search' },
    { tag: 'input', type: 'search', placeholder: 'Search passwords help' },
    { tag: 'input', type: 'text', name: 'promo_code', placeholder: 'Promo code' },
    { tag: 'input', type: 'text', name: 'zip', label: 'ZIP code' },
    { tag: 'input', type: 'text', label: 'Postal code' },
    { tag: 'input', type: 'text', label: 'PIN code' }, // an Indian postal code
    { tag: 'input', type: 'text', name: 'pincode' },
    { tag: 'input', type: 'text', name: 'experience' },
    { tag: 'input', type: 'text', name: 'export_name' },
    { tag: 'input', type: 'text', label: 'Name on card' },
    { tag: 'input', type: 'email', label: 'Email' },
    { tag: 'input', type: 'email', name: 'otp_email' }, // hints count on text fields only
    { tag: 'textarea', name: 'comment' },
    { tag: 'select', name: 'country' },
    { tag: 'input', type: 'checkbox', name: 'remember_password' },
    { tag: 'input', type: 'submit', name: 'otp_submit' },
    { tag: 'button', label: 'Show password' },
    { tag: 'input', type: 'text', textSecurity: 'none', name: 'username' },
  ]) {
    assert.equal(isSensitiveField(field), false, JSON.stringify(field));
  }
  // A single-character box among ordinary fields (a middle initial).
  assert.equal(isSensitiveField({
    tag: 'input', type: 'text', maxLength: 1, name: 'middle_initial',
    group: [{ tag: 'input', type: 'text', name: 'first' }, { tag: 'input', type: 'text', name: 'last', maxLength: 1 }],
  }), false);
  // maxLength -1 is what the DOM reports when no maxlength is set.
  const unset = Array.from({ length: 6 }, () => ({ tag: 'input', type: 'text', maxLength: -1 }));
  assert.equal(isSensitiveField({ ...unset[0], group: unset.slice(1) }), false);
  // A password field nearby does not make other fields secret.
  assert.equal(isSensitiveField({ tag: 'input', type: 'text', name: 'username', group: [{ tag: 'input', type: 'password' }] }), false);
});

test('isSensitiveField works standalone from its source, as page-driver runs it in the page', () => {
  // eslint-disable-next-line no-new-func
  const inPage = new Function(
    `const SENSITIVE_AUTOCOMPLETE = new Set(${JSON.stringify([...SENSITIVE_AUTOCOMPLETE])});`
    + `const isSensitiveField = ${isSensitiveField.toString()};`
    + 'return isSensitiveField;',
  )();
  assert.equal(inPage({ tag: 'input', type: 'password' }), true);
  assert.equal(inPage({ tag: 'input', type: 'tel', autocomplete: 'off', placeholder: 'CVC' }), true);
  assert.equal(inPage({ tag: 'input', type: 'text', textSecurity: 'disc' }), true);
  const boxes = Array.from({ length: 3 }, (_, i) => ({ tag: 'input', type: 'tel', maxLength: 1, autocomplete: i ? '' : 'one-time-code' }));
  assert.equal(inPage({ ...boxes[2], group: boxes.slice(0, 2) }), true);
  assert.equal(inPage({ tag: 'input', type: 'text', name: 'q' }), false);
});

// ---------- default blocked sites ----------

test('the default blocked sites cover the common password-manager web vaults', () => {
  const blocked = SETTINGS_DEFAULTS.agents.blockedHosts;
  assert.deepStrictEqual(normalizeHosts(blocked), blocked);
  for (const url of [
    'https://my.1password.com/', 'https://acme-team.1password.com/', 'https://my.1password.eu/', 'https://my.1password.ca/',
    'https://vault.bitwarden.com/', 'https://vault.bitwarden.eu/', 'https://lastpass.com/vault/', 'https://app.dashlane.com/',
    'https://passwords.google.com/', 'https://passwords.google/', 'https://pass.proton.me/',
    'https://keepersecurity.com/vault/', 'https://keepersecurity.eu/vault/', 'https://app.nordpass.com/',
  ]) {
    assert.equal(checkAgentUrl(url, blocked).ok, false, url);
  }
  for (const url of ['https://www.google.com/', 'https://mail.proton.me/', 'https://example.com/']) {
    assert.equal(checkAgentUrl(url, blocked).ok, true, url);
  }
});

// ---------- bridge: port, token and hand-off rules (no Electron) ----------

let nextTabId = 1000;

function fakeTab(url) {
  return {
    id: nextTabId++,
    url,
    pendingUrl: null,
    pendingTitle: '',
    currentUrl() { return this.url; },
    wake() { },
    wc: { on() { }, once() { }, getTitle: () => 'Title' },
  };
}

function fakeWin({ incognito = false } = {}) {
  const win = {
    incognito,
    list: [],
    activeId: null,
    toasts: [],
    sendChrome(channel, payload) { if (channel === 'toast') win.toasts.push(payload.text); },
    layout() { },
    add(url) { const tab = fakeTab(url); win.list.push(tab); return tab; },
    tabs: {
      get active() { return win.list.find((t) => t.id === win.activeId) || null; },
      byWebContentsId: (id) => win.list.find((t) => t.id === id) || null,
      create(url, opts) { const tab = win.add(url); tab.opts = opts; return tab; },
    },
  };
  return win;
}

function bridgeSetup(saved = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-bridge-'));
  const file = path.join(dir, 'settings.json');
  if (Object.keys(saved).length) fs.writeFileSync(file, JSON.stringify(saved));
  const settings = new JsonStore(file, SETTINGS_DEFAULTS, { fileMode: 0o600 });
  const win = fakeWin();
  const wm = { windows: [win], focused: () => win, create() { throw new Error('no new windows in tests'); } };
  const bridge = new AgentBridge({ wm, stores: { settings }, product: { name: 'Biclutch', version: '0.0.0' } });
  const cleanup = async () => {
    settings.set({ mode: 'browse' });
    await bridge.applyMode();
    clearTimeout(bridge._busyTimer);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { bridge, settings, win, file, cleanup };
}

function ping(url, token) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }).then((res) => res.status);
}

test('bridge: there is no well-known port; agents mode picks a random one and keeps it', async () => {
  assert.equal(SETTINGS_DEFAULTS.agents.port, 0);
  const { bridge, settings, file, cleanup } = bridgeSetup({ mode: 'agents' });
  try {
    assert.equal(bridge.status().port, 0);
    assert.equal(bridge.status().url, '');
    await bridge.applyMode();
    const st = bridge.status();
    assert.equal(st.running, true, st.error);
    assert.ok(st.port >= PORT_MIN && st.port <= PORT_MAX, String(st.port));
    assert.equal(st.url, `http://127.0.0.1:${st.port}/mcp`);
    assert.equal(settings.get().agents.port, st.port);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).agents.port, st.port);
    const token = settings.get().agents.token;
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(await ping(st.url, token), 200);
    // The next start reuses the same port and token.
    settings.set({ mode: 'browse' });
    await bridge.applyMode();
    settings.set({ mode: 'agents' });
    await bridge.applyMode();
    if (!bridge.status().notice) {
      assert.equal(bridge.status().port, st.port);
      assert.equal(settings.get().agents.token, token);
    }
  } finally {
    await cleanup();
  }
});

test('bridge: a busy port may have collected the token, so the token and the port are replaced', async () => {
  const squatter = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => { squatter.once('error', reject); squatter.listen(0, '127.0.0.1', resolve); });
  const busy = squatter.address().port;
  const oldToken = 'a'.repeat(64);
  const { bridge, settings, win, cleanup } = bridgeSetup({ mode: 'agents', agents: { port: busy, token: oldToken } });
  try {
    await bridge.applyMode();
    const st = bridge.status();
    assert.equal(st.running, true, st.error);
    assert.notEqual(st.port, busy);
    assert.ok(st.port >= PORT_MIN && st.port <= PORT_MAX, String(st.port));
    assert.equal(settings.get().agents.port, st.port);
    const token = settings.get().agents.token;
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.notEqual(token, oldToken);
    assert.match(st.notice, new RegExp(`Port ${busy} was in use by another program`));
    assert.match(st.notice, /set up your agent again/);
    assert.ok(win.toasts.some((text) => /new token/.test(text)), JSON.stringify(win.toasts));
    const info = bridge.connectionInfo();
    assert.ok(info.mcpJson.includes(token) && !info.mcpJson.includes(oldToken));
    assert.ok(info.mcpJson.includes(st.url));
    assert.equal(await ping(st.url, token), 200);
    assert.equal(await ping(st.url, oldToken), 401);
    // Regenerating by hand clears the notice; "Just browse" clears it too.
    bridge.regenerateToken();
    assert.equal(bridge.status().notice, '');
    settings.set({ mode: 'browse' });
    await bridge.applyMode();
    assert.equal(bridge.status().running, false);
    assert.equal(bridge.status().notice, '');
  } finally {
    await cleanup();
    await new Promise((resolve) => squatter.close(resolve));
  }
});

test('bridge: a new token always comes with this install\'s own port', async () => {
  const { bridge, settings, cleanup } = bridgeSetup({ mode: 'browse' });
  try {
    bridge.regenerateToken();
    const { port, token } = settings.get().agents;
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.ok(port >= PORT_MIN && port <= PORT_MAX, String(port));
    assert.equal(bridge.status().running, false);
  } finally {
    await cleanup();
  }
});

test('bridge: hand-off is refused, with the reason, while no agent can connect', async () => {
  const { bridge, win, cleanup } = bridgeSetup({ mode: 'agents' });
  try {
    const tab = win.add('https://example.com/');
    bridge.error = 'Port 23456 is already in use by another program.';
    assert.equal(bridge.share(tab, win), false);
    assert.equal(bridge.access.size, 0);
    assert.equal(win.toasts.at(-1), 'The agent connection is not running: Port 23456 is already in use by another program.');
    assert.deepStrictEqual(bridge.statePayload(),
      { mode: 'agents', running: false, error: 'Port 23456 is already in use by another program.', tabs: {}, pending: null, background: [] });
    bridge.error = '';
    assert.equal(bridge.share(tab, win), false);
    assert.match(win.toasts.at(-1), /starting/);
    // Once the server runs, the same tab can be handed over.
    await bridge.applyMode();
    assert.equal(bridge.status().running, true, bridge.status().error);
    assert.equal(bridge.share(tab, win), true);
    assert.equal(win.toasts.at(-1), 'Your agent can now use this tab');
    const payload = bridge.statePayload();
    assert.equal(payload.running, true);
    assert.equal(payload.error, '');
    assert.equal(payload.tabs[tab.id].access, 'shared');
  } finally {
    await cleanup();
  }
});

test('bridge: a tab a page opens while the agent acts on its opener is the agent\'s', async () => {
  const { bridge, win, cleanup } = bridgeSetup({ mode: 'agents' });
  try {
    const opener = await bridge.openTab('https://example.com/');
    assert.deepStrictEqual(opener.opts, { background: true });
    assert.equal(bridge.accessOf(opener, win), 'agent');
    // Not acting until the agent does something on the tab.
    assert.equal(bridge.isAgentActing(opener, win), false);
    bridge.activity(opener.id, 'Clicking e3');
    assert.equal(bridge.isAgentActing(opener, win), true);

    const since = Date.now();
    const popup = win.add('https://example.org/');
    assert.equal(bridge.adoptPopup(opener, popup, 'https://example.org/'), true);
    assert.equal(bridge.accessOf(popup, win), 'agent');
    assert.deepStrictEqual(bridge.openedFrom(opener.id, since), [popup.id]);
    assert.deepStrictEqual(bridge.openedFrom(String(opener.id), since), [popup.id]);
    assert.deepStrictEqual(bridge.openedFrom(opener.id, Date.now() + 1000), []);
    assert.ok(bridge.listAccessible().some((t) => t.tabId === popup.id && t.access === 'agent'));

    // Popups the agent may not use stay the person's.
    for (const url of ['https://lastpass.com/vault', 'biclutch://settings', 'file:///etc/passwd']) {
      const other = win.add(url);
      assert.equal(bridge.adoptPopup(opener, other, url), false, url);
      assert.equal(bridge.accessOf(other, win), null, url);
    }

    // Activity from a while ago no longer counts.
    bridge.access.get(opener.id).lastAt = Date.now() - 6000;
    assert.equal(bridge.isAgentActing(opener, win), false);

    // A tab the agent no longer has is never acting, and adopts nothing.
    bridge.activity(opener.id, 'Clicking e4');
    bridge.takeBack(opener, 'person');
    assert.equal(bridge.isAgentActing(opener, win), false);
    assert.equal(bridge.adoptPopup(opener, win.add('https://example.net/'), 'https://example.net/'), false);

    // Nor is one on a page agents cannot use, or one in "Just browse" mode.
    const blocked = await bridge.openTab('https://example.com/');
    bridge.activity(blocked.id, 'Clicking e1');
    blocked.url = 'https://lastpass.com/';
    assert.equal(bridge.isAgentActing(blocked, win), false);
    blocked.url = 'https://example.com/';
    assert.equal(bridge.isAgentActing(blocked, win), true);
    bridge.ctx.stores.settings.set({ mode: 'browse' });
    assert.equal(bridge.isAgentActing(blocked, win), false);
  } finally {
    await cleanup();
  }
});
