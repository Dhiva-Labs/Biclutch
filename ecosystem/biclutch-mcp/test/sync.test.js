'use strict';

// lib/stdio-bridge.js must stay an exact copy (plus banner) of Biclutch's
// src/main/agent/stdio-bridge.js. Fails when they drift; skipped when no
// Biclutch checkout is around (set BICLUTCH_SRC to check from elsewhere).

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findSource, expectedCopy, sync, TARGET, BANNER } = require('../scripts/sync');

const SYNC_SCRIPT = path.join(__dirname, '..', 'scripts', 'sync.js');
const source = findSource();
const skip = source ? false : 'no Biclutch checkout found (set BICLUTCH_SRC)';

test('lib/stdio-bridge.js is the Biclutch original with the banner', { skip }, () => {
  const want = expectedCopy(fs.readFileSync(source, 'utf8'));
  const have = fs.readFileSync(TARGET, 'utf8');
  assert.ok(have.startsWith(BANNER), 'the copy starts with the banner');
  assert.ok(have === want, `lib/stdio-bridge.js has drifted from ${source}. Run \`npm run sync\` in ecosystem/biclutch-mcp.`);
  assert.deepStrictEqual(sync({ check: true, log: () => {} }), { source, inSync: true });
});

test('the copy exports what the bin uses', () => {
  const bridge = require('../lib/stdio-bridge');
  assert.strictEqual(typeof bridge.runStdioBridge, 'function');
  assert.strictEqual(typeof bridge.NOT_RUNNING, 'string');
});

test('--check exits 1 on a drifted original and 0 on the real one', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'biclutch-mcp-sync-'));
  try {
    const drifted = path.join(dir, 'stdio-bridge.js');
    fs.writeFileSync(drifted, `${fs.readFileSync(source, 'utf8')}\n// changed\n`);
    assert.strictEqual(sync({ check: true, env: { BICLUTCH_SRC: drifted }, log: () => {} }).inSync, false);

    const bad = spawnSync(process.execPath, [SYNC_SCRIPT, '--check'], { env: { ...process.env, BICLUTCH_SRC: drifted }, encoding: 'utf8' });
    assert.strictEqual(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /differs/);

    // BICLUTCH_SRC may also name a Biclutch checkout.
    const checkout = path.resolve(source, '..', '..', '..', '..');
    const good = spawnSync(process.execPath, [SYNC_SCRIPT, '--check'], { env: { ...process.env, BICLUTCH_SRC: checkout }, encoding: 'utf8' });
    assert.strictEqual(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /matches/);

    const missing = spawnSync(process.execPath, [SYNC_SCRIPT, '--check'], { env: { ...process.env, BICLUTCH_SRC: path.join(dir, 'nope.js') }, encoding: 'utf8' });
    assert.strictEqual(missing.status, 1);
    assert.match(missing.stderr, /does not exist/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
