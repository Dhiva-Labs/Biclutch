'use strict';

// Background mode against the real Obscura engine (skipped when the release
// binary is missing), plus the parts that need no engine: the image codec,
// binary lookup, and the process manager driven by a fake binary.

const { test, describe } = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const policy = require('../src/main/agent/policy');
const {
  ObscuraProcess, findBinary, childEnv, NOT_INSTALLED, TOO_OLD,
} = require('../src/main/agent/background/obscura-process');
const bg = require('../src/main/agent/background/background-driver');

const BINARY = process.env.BICLUTCH_OBSCURA_BIN
  || path.resolve(__dirname, '..', '..', 'obscura', 'target', 'release', process.platform === 'win32' ? 'obscura.exe' : 'obscura');
const HAVE_BINARY = fs.existsSync(BINARY);
const PROCESS_MODULE = path.resolve(__dirname, '..', 'src', 'main', 'agent', 'background', 'obscura-process.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(25);
  }
  return !!(await fn());
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// Image codec
// ---------------------------------------------------------------------------

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** A PNG that uses every filter type, so the decoder's unfiltering is exercised. */
function encodePng(rgba, width, height, channels = 4) {
  const stride = width * channels;
  const rows = [];
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const cur = Buffer.alloc(stride);
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < channels; c++) cur[x * channels + c] = rgba[(y * width + x) * 4 + c];
    }
    const filter = y % 5;
    const out = Buffer.alloc(stride + 1);
    out[0] = filter;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[i + 1] = (cur[i] - pred) & 255;
    }
    rows.push(out);
    prev = cur;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sampleImage(width, height) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      rgba[i] = (x * 7) & 255;
      rgba[i + 1] = (y * 13) & 255;
      rgba[i + 2] = (x * y) & 255;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

/** Walks a JPEG's marker segments up to SOS. */
function jpegSegments(buf) {
  const out = [];
  let pos = 2;
  while (pos + 4 <= buf.length && buf[pos] === 0xff) {
    const marker = buf[pos + 1];
    const length = buf.readUInt16BE(pos + 2);
    out.push({ marker, data: buf.subarray(pos + 4, pos + 2 + length) });
    if (marker === 0xda) break;
    pos += 2 + length;
  }
  return out;
}

describe('image codec', () => {
  test('zigzag order is the JPEG one', () => {
    assert.deepStrictEqual(bg.ZIGZAG.slice(0, 16), [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5]);
    assert.deepStrictEqual(bg.ZIGZAG.slice(-6), [61, 54, 47, 55, 62, 63]);
    assert.strictEqual(new Set(bg.ZIGZAG).size, 64);
  });

  test('the AC Huffman tables cover every baseline symbol once', () => {
    const want = new Set([0x00, 0xf0]);
    for (let run = 0; run < 16; run++) for (let size = 1; size <= 10; size++) want.add((run << 4) | size);
    for (const vals of [bg.AC_LUMA_VALS, bg.AC_CHROMA_VALS]) {
      assert.strictEqual(vals.length, 162);
      assert.deepStrictEqual(new Set(vals), want);
    }
  });

  test('decodePng reads RGBA and RGB PNGs with every filter type', () => {
    const width = 37;
    const height = 23;
    const rgba = sampleImage(width, height);
    const img = bg.decodePng(encodePng(rgba, width, height, 4));
    assert.strictEqual(img.width, width);
    assert.strictEqual(img.height, height);
    assert.ok(img.data.equals(rgba));
    const rgb = bg.decodePng(encodePng(rgba, width, height, 3));
    assert.ok(rgb.data.equals(rgba), 'RGB comes back with opaque alpha');
    assert.throws(() => bg.decodePng(Buffer.from('not a png')), /Not a PNG/);
  });

  test('encodeJpeg writes a well-formed baseline JPEG of the right size', () => {
    const width = 61;
    const height = 29;
    const jpeg = bg.encodeJpeg(sampleImage(width, height), width, height, 75);
    assert.deepStrictEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
    assert.deepStrictEqual([...jpeg.subarray(-2)], [0xff, 0xd9]);
    const segments = jpegSegments(jpeg);
    const sof = segments.find((s) => s.marker === 0xc0);
    assert.ok(sof, 'baseline SOF0');
    assert.strictEqual(sof.data.readUInt16BE(1), height);
    assert.strictEqual(sof.data.readUInt16BE(3), width);
    assert.strictEqual(sof.data[5], 3);
    assert.ok(segments.some((s) => s.marker === 0xdb), 'quantization tables');
    assert.strictEqual(segments.filter((s) => s.marker === 0xc4).length, 1);
    assert.strictEqual(segments[segments.length - 1].marker, 0xda);
  });

  test('downscale keeps the aspect ratio and averages', () => {
    const src = Buffer.alloc(4 * 4 * 4, 0);
    for (let i = 0; i < src.length; i += 8) { src[i] = 255; src[i + 3] = 255; src[i + 7] = 255; }
    const out = bg.downscale(src, 4, 4, 2);
    assert.strictEqual(out.width, 2);
    assert.strictEqual(out.height, 2);
    assert.ok(Math.abs(out.data[0] - 128) <= 1);
  });
});

// ---------------------------------------------------------------------------
// Finding and running the engine binary
// ---------------------------------------------------------------------------

describe('ObscuraProcess', () => {
  test('findBinary: option, then $BICLUTCH_OBSCURA_BIN, then the bundled copy, else null', () => {
    const exists = (f) => f === path.join('/res', 'obscura', 'obscura');
    assert.strictEqual(findBinary('/opt/o', { env: { BICLUTCH_OBSCURA_BIN: '/env/o' }, resourcesPath: '/res', exists }), '/opt/o');
    assert.strictEqual(findBinary(undefined, { env: { BICLUTCH_OBSCURA_BIN: '/env/o' }, resourcesPath: '/res', exists }), '/env/o');
    assert.strictEqual(findBinary(undefined, { env: {}, resourcesPath: '/res', platform: 'linux', exists }), path.join('/res', 'obscura', 'obscura'));
    assert.strictEqual(findBinary(undefined, { env: {}, resourcesPath: '/res', platform: 'win32', exists }), null);
    assert.strictEqual(findBinary(undefined, { env: {}, resourcesPath: undefined, exists }), null);
  });

  test('start() fails clearly when the engine is not installed', async () => {
    const proc = new ObscuraProcess({ env: {}, resourcesPath: undefined });
    await assert.rejects(proc.start(), { message: NOT_INSTALLED });
    const missing = new ObscuraProcess({ binaryPath: path.join(os.tmpdir(), 'no-such-obscura'), env: {} });
    await assert.rejects(missing.start(), { message: NOT_INSTALLED });
    assert.strictEqual(missing.running, false);
  });

  test('the child gets a token and none of the parent\'s OBSCURA_* settings', () => {
    const env = childEnv({ PATH: '/bin', OBSCURA_PROXY: 'http://x', obscura_cdp_allowed_origins: '*' }, 'tok');
    assert.deepStrictEqual(env, { PATH: '/bin', OBSCURA_CDP_TOKEN: 'tok' });
    assert.strictEqual(childEnv({}, 'tok', { timezone: 'America/New_York' }).OBSCURA_TIMEZONE, 'America/New_York');
    assert.ok(!('OBSCURA_TIMEZONE' in childEnv({}, 'tok', { timezone: 'bad zone; rm' })));
  });

  const fakeBinary = (dir) => {
    const file = path.join(dir, 'fake-obscura');
    fs.writeFileSync(file, `#!${process.execPath}
'use strict';
const fs = require('fs');
const http = require('http');
const args = process.argv.slice(2);
const get = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (process.env.FAKE_NO_READY && args.includes('--ready-file')) {
  process.stderr.write("error: unexpected argument '--ready-file' found\\n");
  process.exit(2);
}
fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify({ args, token: process.env.OBSCURA_CDP_TOKEN, proxy: process.env.OBSCURA_PROXY || null, tz: process.env.OBSCURA_TIMEZONE || null }));
const srv = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + process.env.OBSCURA_CDP_TOKEN) { res.writeHead(401); res.end(); return; }
  res.end(JSON.stringify({ Browser: 'Fake' }));
});
srv.listen(Number(get('--port')), get('--host'), () => {
  const ready = get('--ready-file');
  if (ready) fs.writeFileSync(ready, JSON.stringify({ pid: process.pid, host: get('--host'), port: srv.address().port, websocket_path: '/devtools/browser' }));
});
process.on('SIGTERM', () => process.exit(0));
`, { mode: 0o755 });
    return file;
  };

  test('an engine without --ready-file is refused, with no port picked for it and no token sent', { skip: process.platform === 'win32' }, async () => {
    const dir = tmpDir('bc-fake-obscura-');
    const log = path.join(dir, 'log.json');
    const env = { PATH: process.env.PATH, FAKE_LOG: log, FAKE_NO_READY: '1' };
    const proc = new ObscuraProcess({ binaryPath: fakeBinary(dir), env });
    try {
      await assert.rejects(proc.start(), (err) => err.message === TOO_OLD);
      assert.strictEqual(proc.running, false);
      assert.ok(!fs.existsSync(log), 'it was started once, with --ready-file, and never again');
    } finally {
      await proc.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('starts on loopback with a fresh token (--ready-file, port 0) and stops', { skip: process.platform === 'win32' }, async () => {
    const dir = tmpDir('bc-fake-obscura-');
    const log = path.join(dir, 'log.json');
    const env = { PATH: process.env.PATH, FAKE_LOG: log, OBSCURA_PROXY: 'http://proxy.invalid:1' };
    const proc = new ObscuraProcess({ binaryPath: fakeBinary(dir), env, userAgent: 'Biclutch/Test\nX', timezone: 'Asia/Kolkata' });
    try {
      const { port, token } = await proc.start();
      assert.ok(proc.running);
      assert.match(token, /^[0-9a-f]{64}$/);
      assert.ok(port > 0);
      const seen = JSON.parse(fs.readFileSync(log, 'utf8'));
      assert.strictEqual(seen.token, token);
      assert.strictEqual(seen.proxy, null, 'inherited OBSCURA_* settings are dropped');
      assert.strictEqual(seen.tz, 'Asia/Kolkata');
      const at = (name) => seen.args[seen.args.indexOf(name) + 1];
      assert.strictEqual(seen.args[0], 'serve');
      assert.strictEqual(at('--host'), '127.0.0.1');
      assert.strictEqual(at('--user-agent'), 'Biclutch/Test X');
      assert.strictEqual(at('--port'), '0');
      for (const flag of ['--storage-dir', '--stealth', '--allow-private-network', '--workers']) {
        assert.ok(!seen.args.includes(flag), `${flag} is not passed`);
      }
      assert.ok(seen.args.includes('--ready-file'));
      assert.deepStrictEqual(await proc.start(), { port, token }, 'start() is idempotent');
      const pid = proc.pid;
      assert.ok(alive(pid));
      await proc.stop();
      assert.strictEqual(proc.running, false);
      assert.ok(await until(() => !alive(pid)), 'the child is gone');
    } finally {
      await proc.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a child that dies while starting is reported with its stderr', { skip: process.platform === 'win32' }, async () => {
    const dir = tmpDir('bc-fake-obscura-');
    const file = path.join(dir, 'broken-obscura');
    fs.writeFileSync(file, `#!${process.execPath}\nprocess.stderr.write('Error: bind 127.0.0.1:0: permission denied\\n'); process.exit(1);\n`, { mode: 0o755 });
    try {
      const proc = new ObscuraProcess({ binaryPath: file, env: { PATH: process.env.PATH } });
      await assert.rejects(proc.start(), /stopped while starting \(exit code 1\): Error: bind 127\.0\.0\.1:0: permission denied/);
      assert.strictEqual(proc.running, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The driver against a scripted engine: session choice, navigation checks,
// error wording. Page ops are answered by name, not run.
// ---------------------------------------------------------------------------

/**
 * A fake CDP connection that behaves like Obscura where it matters here:
 * createTarget attaches `<targetId>-session` itself and announces it before
 * the reply, and Runtime.evaluate fails with "No page" on an unknown session.
 */
function scriptedEngine({ autoAttach = true, captureError = null } = {}) {
  const conn = new EventEmitter();
  conn.setMaxListeners(0);
  conn.closed = false;
  conn.sent = [];
  conn.href = null; // what location.href says in the page, when set
  const sessions = new Map(); // sessionId -> { targetId, url }
  let pages = 0;
  conn.close = () => {
    if (conn.closed) return;
    conn.closed = true;
    conn.emit('close');
  };
  conn.send = async (method, params = {}, sessionId) => {
    conn.sent.push({ method, params, sessionId });
    const page = sessionId ? sessions.get(sessionId) : null;
    switch (method) {
      case 'Target.createBrowserContext':
        return { browserContextId: 'ctx' };
      case 'Target.createTarget': {
        const targetId = `page-${++pages}`;
        const page1 = { targetId, url: 'about:blank' };
        if (autoAttach) {
          sessions.set(`${targetId}-session`, page1);
          conn.emit('Target.attachedToTarget', { sessionId: `${targetId}-session`, targetInfo: { targetId, url: 'about:blank' } });
        } else {
          conn.pendingPage = page1;
        }
        return { targetId };
      }
      case 'Target.attachToTarget': {
        const sid = `${params.targetId}-session-${conn.sent.length}`;
        sessions.set(sid, conn.pendingPage || { targetId: params.targetId, url: 'about:blank' });
        return { sessionId: sid };
      }
      case 'Page.navigate':
        page.url = params.url;
        conn.emit('Page.frameNavigated', { frame: { id: page.targetId, url: params.url } }, sessionId);
        return { frameId: page.targetId };
      case 'Page.captureScreenshot':
        if (captureError) throw new Error(`Page.captureScreenshot: ${captureError}`);
        return { data: '' };
      case 'Runtime.evaluate': {
        if (!page) throw new Error('Runtime.evaluate: No page');
        const expr = String(params.expression);
        if (expr === '0') return { result: { type: 'number', value: 0 } };
        let value = {};
        if (expr.includes('function locationOp')) value = { url: page.url, title: 'Scripted' };
        else if (expr.includes('function readOp')) value = { title: 'Scripted', url: page.url, text: 'page text', truncated: false };
        else if (expr.includes('function maskOp')) value = { complete: true, width: 1280, height: 800, rects: [], fields: 0, frames: 0 };
        conn.lastExpression = expr;
        return { result: { type: 'object', value: { result: { ok: true, value }, href: conn.href || page.url } } };
      }
      default:
        return {};
    }
  };
  return conn;
}

function scriptedDriver(conn, extra = {}) {
  const obscura = { start: async () => ({ port: 1, token: 't' }), stop: async () => { }, on() { } };
  return bg.createBackgroundDriver({
    obscura, cdpFactory: async () => conn, getBlockedHosts: () => ['blocked.example'], stopWhenIdle: false, ...extra,
  });
}

describe('background driver on a scripted engine', () => {
  test('drives the session createTarget attached, and attaches no second one', async () => {
    const conn = scriptedEngine();
    const driver = scriptedDriver(conn);
    const tab = await driver.openTab({ url: 'https://example.com/' });
    assert.strictEqual(tab.sessionId, `${tab.targetId}-session`);
    assert.ok(!conn.sent.some((m) => m.method === 'Target.attachToTarget'), 'no Target.attachToTarget');
    assert.ok(conn.sent.filter((m) => m.sessionId).every((m) => m.sessionId === tab.sessionId));
    assert.strictEqual(tab.getURL(), 'https://example.com/');

    // Without an automatic session it attaches one of its own.
    const bare = scriptedEngine({ autoAttach: false });
    const tab2 = await scriptedDriver(bare).openTab({ url: 'https://example.com/' });
    assert.match(tab2.sessionId, /^page-1-session-\d+$/);
    assert.strictEqual(bare.sent.filter((m) => m.method === 'Target.attachToTarget').length, 1);
  });

  test('a navigation reported on another session of the page blocks the tab', async () => {
    const conn = scriptedEngine();
    const driver = scriptedDriver(conn);
    const tab = await driver.openTab({ url: 'https://example.com/' });
    conn.emit('Page.frameNavigated', { frame: { id: tab.targetId, url: 'https://blocked.example/x' } }, `${tab.targetId}-session-9`);
    assert.strictEqual(tab.getURL(), 'https://blocked.example/x');
    await assert.rejects(driver.readText(tab), /agents cannot use.*blocked\.example/);
    // Another page's frames are left alone.
    const other = await driver.openTab({ url: 'https://example.com/a' });
    conn.emit('Page.frameNavigated', { frame: { id: 'page-99', url: 'https://blocked.example/' } }, 'page-99-session');
    assert.strictEqual((await driver.readText(other)).text, 'page text');
  });

  test('Target.targetInfoChanged alone is enough to check a navigation', async () => {
    const conn = scriptedEngine();
    const driver = scriptedDriver(conn);
    const tab = await driver.openTab({ url: 'https://example.com/' });
    conn.emit('Target.targetInfoChanged', { targetInfo: { targetId: tab.targetId, url: 'file:///etc/passwd', title: 'x' } });
    assert.strictEqual(tab.getURL(), 'file:///etc/passwd');
    await assert.rejects(driver.snapshot(tab), /agents cannot use/);
  });

  test('every page call checks the address of the document it ran in', async () => {
    const conn = scriptedEngine();
    const driver = scriptedDriver(conn);
    const tab = await driver.openTab({ url: 'https://example.com/' });
    conn.href = 'https://blocked.example/secret';
    await assert.rejects(driver.readText(tab), /agents cannot use/);
    // The page's own word blocks the tab, but never becomes its address: engine events set that.
    assert.strictEqual(tab.getURL(), 'https://example.com/');
    assert.match(tab.blockedReason, /agents cannot use/);

    // A navigation that lands on a blocked page (a redirect no event reported) fails, and so does openTab.
    conn.href = null;
    const second = await driver.openTab({ url: 'https://example.com/' });
    conn.href = 'https://blocked.example/landed';
    await assert.rejects(driver.navigate(second, { url: 'https://example.com/redirect' }), /agents cannot use/);
    assert.match(second.blockedReason, /agents cannot use/);
    await assert.rejects(driver.openTab({ url: 'https://example.com/redirect' }), /agents cannot use/);
    assert.deepStrictEqual(driver.tabs(), [tab, second], 'the failed openTab left no tab behind');
  });

  test('the in-page state is a non-enumerable global with a fixed shape', async () => {
    const conn = scriptedEngine();
    const driver = scriptedDriver(conn);
    const tab = await driver.openTab({ url: 'https://example.com/' });
    await driver.readText(tab);
    const context = vm.createContext({ location: { href: 'https://example.com/' }, document: { title: 'T' } });
    const out = vm.runInContext(conn.sent.find((m) => m.method === 'Runtime.evaluate' && m.params.expression.includes('function locationOp')).params.expression, context);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(out)), { result: { ok: true, value: { url: 'https://example.com/', title: 'T' } }, href: 'https://example.com/' });
    const seen = vm.runInContext(`(() => {
      const names = Object.getOwnPropertyNames(globalThis).filter((n) => n.startsWith('__bc'));
      const state = globalThis[names.find((n) => !n.endsWith('Press'))];
      const refs = state.refs;
      const secret = state.secret;
      try { state.refs = new Map(); state.secret = new WeakSet(); state.extra = 1; } catch (err) { /* refused */ }
      return {
        listed: Object.keys(globalThis).filter((n) => n.startsWith('__bc')).length,
        names: names.length,
        configurable: Object.getOwnPropertyDescriptor(globalThis, names[0]).configurable,
        extensible: Object.isExtensible(state),
        kept: state.refs === refs && state.secret === secret,
        extra: 'extra' in state,
        secretWritable: Object.getOwnPropertyDescriptor(state, 'secret').writable,
      };
    })()`, context);
    assert.deepStrictEqual({ ...seen }, { listed: 0, names: 2, configurable: false, extensible: false, kept: true, extra: false, secretWritable: false });
  });

  test('screenshot errors are worded by what actually went wrong', async () => {
    const cases = [
      ['Page.captureScreenshot requires a build with the render feature', /built without rendering/],
      ['Page.captureScreenshot failed: the page has no DOM to render', /came out empty/],
      ['Page.captureScreenshot fromSurface=false is not supported: no surface', /^Taking the screenshot failed \(Page\.captureScreenshot fromSurface=false is not supported/],
    ];
    for (const [captureError, expected] of cases) {
      const conn = scriptedEngine({ captureError });
      const driver = scriptedDriver(conn);
      const tab = await driver.openTab({ url: 'https://example.com/' });
      await assert.rejects(driver.screenshot(tab), (err) => {
        assert.match(err.message, expected, captureError);
        if (!/render feature/.test(captureError)) assert.doesNotMatch(err.message, /without rendering/);
        return true;
      });
    }
  });

  test('openTab gives up on a person\'s tab that never answers when the signal aborts', async () => {
    let started = false;
    const conn = scriptedEngine();
    const driver = bg.createBackgroundDriver({
      obscura: { start: async () => { started = true; return { port: 1, token: 't' }; }, stop: async () => { }, on() { } },
      cdpFactory: async () => conn,
    });
    const session = { cookies: { get: async () => [] } };
    const webContents = {
      getURL: () => 'https://example.com/', isDestroyed: () => false, isLoadingMainFrame: () => false,
      executeJavaScriptInIsolatedWorld: () => new Promise(() => { }),
    };
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(new Error('The person took back this tab.')), 200);
    const t0 = Date.now();
    await assert.rejects(driver.openTab({
      url: 'https://example.com/', sessionFrom: { session, webContents, cookieJar: async () => [] }, signal: ctl.signal,
    }), /took back/);
    assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
    assert.strictEqual(started, false, 'the engine was not started for it');
  });
});

// ---------------------------------------------------------------------------
// The real engine
// ---------------------------------------------------------------------------

// `away` is a page on a host the test blocks (localhost, the same server).
const PAGE = (signedIn, away) => `<!doctype html>
<html><head><title>Background test</title></head>
<body>
  <h1>Welcome</h1>
  <label for="name">Your name</label> <input id="name" name="name">
  <label for="pw">Password</label> <input id="pw" name="pw" type="password" value="hunter2"
    style="background:#ff0000;color:#ff0000;border:0;width:300px;height:60px">
  <button id="go" type="button" onclick="document.getElementById('out').textContent = 'Hello ' + document.getElementById('name').value">Greet</button>
  <label for="color">Color</label> <select id="color"><option>Red</option><option>Blue</option></select>
  <p id="out"></p>
  <div id="account">${signedIn ? 'Signed in as Ada' : 'Not signed in'}</div>
  <p id="store"></p>
  <p><a id="away" href="${away}">Elsewhere</a></p>
  <form id="find" action="${away}" method="get">
    <div><input id="q" name="q" aria-label="Query" value="x"></div>
    <div><button id="find-go" type="submit">Find</button></div>
  </form>
  <div style="height:2000px"></div>
  <script>document.getElementById('store').textContent = 'theme=' + localStorage.getItem('theme');</script>
</body></html>`;

const SECRET_PAGE = '<!doctype html><html><head><title>Other</title></head><body><p>SECRET blocked page</p></body></html>';

function startSite() {
  const server = http.createServer((req, res) => {
    const signedIn = /(?:^|;\s*)sid=abc123(?:;|$)/.test(req.headers.cookie || '');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (req.url.startsWith('/other')) {
      res.end(SECRET_PAGE);
      return;
    }
    res.end(PAGE(signedIn, `http://localhost:${server.address().port}/other`));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const isRed = (data, i) => data[i] > 200 && data[i + 1] < 80 && data[i + 2] < 80;

function redPixels(image) {
  let n = 0;
  for (let i = 0; i < image.data.length; i += 4) if (isRed(image.data, i)) n++;
  return n;
}

function pixel(image, x, y) {
  const i = (Math.round(y) * image.width + Math.round(x)) * 4;
  return [image.data[i], image.data[i + 1], image.data[i + 2]];
}

describe('background mode on the real Obscura engine', () => {
  test('copies a session, drives the page, keeps the never-expose rules, and cleans up', { timeout: 120000 }, async (t) => {
    if (!HAVE_BINARY) {
      t.skip(`Obscura binary not found at ${BINARY}`);
      return;
    }
    const server = await startSite();
    const base = `http://127.0.0.1:${server.address().port}/`;
    const origin = base.slice(0, -1);
    // A temp folder of this test's own, so another run's engine (or one
    // killed while starting) cannot be taken for this one's ready file.
    const ownTmp = tmpDir('bg-obscura-own-');
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = ownTmp;
    const readyDirs = [];
    const mkdtempSync = fs.mkdtempSync;
    fs.mkdtempSync = (prefix, ...rest) => {
      const made = mkdtempSync.call(fs, prefix, ...rest);
      if (path.basename(prefix).startsWith('biclutch-obscura-')) readyDirs.push(made);
      return made;
    };
    const obscura = new ObscuraProcess({ binaryPath: BINARY, allowPrivateNetwork: true });
    const driver = bg.createBackgroundDriver({ obscura, getBlockedHosts: () => ['blocked.example', 'localhost'] });
    try {
      const tab = await driver.openTab({
        url: base,
        collected: {
          cookies: [{ name: 'sid', value: 'abc123', url: base, path: '/', httpOnly: true, sameSite: 'Lax' }],
          localStorage: { origin, items: [['theme', 'dark']] },
        },
      });
      assert.ok(obscura.running);
      assert.strictEqual(readyDirs.length, 1, 'one ready-file directory was made');
      assert.strictEqual(path.dirname(readyDirs[0]), ownTmp);
      assert.ok(!fs.existsSync(readyDirs[0]), 'the ready-file directory is gone');
      assert.ok(!fs.readdirSync(ownTmp).some((n) => n.startsWith('biclutch-obscura-')), 'no ready-file directory is left');
      const pid = obscura.pid;
      assert.ok(alive(pid));
      assert.strictEqual(tab.kind, 'background');
      assert.ok(tab.id > 1000000);
      assert.strictEqual(tab.getURL(), base);

      // Snapshot: the elements, the copied session, no password value.
      const snap = await driver.snapshot(tab);
      assert.strictEqual(snap.title, 'Background test');
      assert.strictEqual(snap.url, base);
      const byName = (s, name) => s.elements.find((e) => e.name === name);
      const name = byName(snap, 'Your name');
      const pw = byName(snap, 'Password');
      const go = byName(snap, 'Greet');
      const color = byName(snap, 'Color');
      assert.ok(name && pw && go && color, JSON.stringify(snap.elements));
      assert.strictEqual(name.role, 'textbox');
      assert.strictEqual(go.role, 'button');
      assert.strictEqual(pw.redacted, true);
      assert.ok(!('value' in pw));
      assert.ok(!JSON.stringify(snap).includes('hunter2'), 'the password value never appears');
      assert.match(snap.text, /Signed in as Ada/, 'the cookie was copied');
      assert.match(snap.text, /theme=dark/, 'localStorage was copied');

      // Typing and clicking.
      const typed = await driver.typeText(tab, name.ref, 'Ada');
      assert.strictEqual(typed.typed, 3);
      const clicked = await driver.click(tab, go.ref);
      assert.strictEqual(clicked.role, 'button');
      assert.deepStrictEqual(await driver.waitFor(tab, { text: 'Hello Ada', timeoutMs: 5000 }).then((r) => r.found), true);
      const page = await driver.readText(tab);
      assert.strictEqual(page.title, 'Background test');
      assert.match(page.text, /Hello Ada/);
      assert.match(page.text, /Signed in as Ada/);
      assert.ok(!page.text.includes('hunter2'));
      await driver.typeText(tab, name.ref, ' Lovelace', { clear: false });
      assert.strictEqual(byName(await driver.snapshot(tab), 'Your name').value, 'Ada Lovelace');
      // What the agent types reaches the page unchanged, whatever it contains.
      await driver.typeText(tab, name.ref, '__biclutch "quotes" \u2028 </script>');
      assert.strictEqual(byName(await driver.snapshot(tab), 'Your name').value, '__biclutch "quotes" </script>');
      await driver.typeText(tab, name.ref, 'Ada');
      const picked = await driver.selectOption(tab, color.ref, 'blue');
      assert.strictEqual(picked.label, 'Blue');
      assert.deepStrictEqual(await driver.pressKey(tab, 'escape'), { key: 'Escape' });
      await assert.rejects(driver.pressKey(tab, 'F13'), /Unknown key/);
      assert.strictEqual(typeof (await driver.scroll(tab, 'down')).atBottom, 'boolean');

      // The password field is refused, and left as it was.
      await assert.rejects(driver.typeText(tab, pw.ref, 'guess'), { message: policy.SENSITIVE_FIELD_MESSAGE });
      const check = await tab.conn.send('Runtime.evaluate', { expression: 'document.getElementById("pw").value', returnByValue: true }, tab.sessionId);
      assert.strictEqual(check.result.value, 'hunter2');

      // Screenshot: a JPEG with the password field blacked out.
      const shot = await driver.screenshot(tab);
      const jpeg = Buffer.from(shot.data, 'base64');
      assert.deepStrictEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
      assert.deepStrictEqual([...jpeg.subarray(-2)], [0xff, 0xd9]);
      assert.strictEqual(shot.width, 1280);
      assert.strictEqual(shot.height, 800);
      assert.ok(shot.hidden.fields >= 1, JSON.stringify(shot.hidden));

      // The pixels: the (red) password box is black in what the agent gets,
      // at the top of the page and scrolled, while the engine did paint it red.
      const evaluate = async (expression) => (await tab.conn.send('Runtime.evaluate', { expression, returnByValue: true }, tab.sessionId)).result.value;
      const pwBox = () => evaluate('(() => { const r = document.getElementById("pw").getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()');
      for (const scrollY of [0, 40]) {
        await evaluate(`window.scrollTo(0, ${scrollY}); window.scrollY`);
        const box = await pwBox();
        assert.ok(box.w > 50 && box.h > 20 && box.y >= 0 && box.y + box.h <= 800, JSON.stringify(box));
        const raw = bg.decodePng(Buffer.from((await tab.conn.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, tab.sessionId)).data, 'base64'));
        assert.ok(isRed(raw.data, ((Math.round(box.y + box.h / 2) * raw.width) + Math.round(box.x + box.w / 2)) * 4),
          `the engine paints the password box red where it is (scrollY ${scrollY})`);
        const { image, hidden } = await driver.captureImage(tab);
        assert.ok(hidden.fields >= 1);
        assert.strictEqual(redPixels(image), 0, `no red pixel is left (scrollY ${scrollY})`);
        for (const [fx, fy] of [[0.5, 0.5], [0.02, 0.05], [0.98, 0.95]]) {
          assert.deepStrictEqual(pixel(image, box.x + box.w * fx, box.y + box.h * fy), [0, 0, 0], `masked at ${fx},${fy} (scrollY ${scrollY})`);
        }
      }
      await evaluate('window.scrollTo(0, 0); 0');

      // Navigation: refs from the old document are gone; blocked sites are refused.
      await driver.navigate(tab, { action: 'reload' });
      await assert.rejects(driver.click(tab, go.ref), /is gone; take a new snapshot/);
      const again = await driver.snapshot(tab);
      assert.ok(Number(byName(again, 'Greet').ref.slice(1)) > Number(go.ref.slice(1)), 'refs never repeat in a tab');
      assert.match(again.text, /Signed in as Ada/);
      await assert.rejects(driver.navigate(tab, { url: 'http://blocked.example/' }), /blocked on blocked\.example/);
      await assert.rejects(driver.openTab({ url: 'file:///etc/passwd' }), /only use http and https/);

      // Navigations the page makes itself (a link, a form) are checked too.
      for (const how of ['link', 'form', 'link']) {
        const leaver = await driver.openTab({ url: base });
        const els = (await driver.snapshot(leaver)).elements;
        const target = how === 'link' ? byName({ elements: els }, 'Elsewhere') : byName({ elements: els }, 'Find');
        assert.ok(target, JSON.stringify(els));
        await driver.click(leaver, target.ref).catch((err) => assert.match(err.message, /agents cannot use/));
        await until(() => leaver.getURL().startsWith('http://localhost:'), 5000);
        assert.match(leaver.getURL(), /^http:\/\/localhost:\d+\/other/, `tab.url follows the ${how}`);
        const refused = await driver.readText(leaver).then((r) => `READ OK: ${r.url} ${r.text}`, (err) => err.message);
        assert.match(refused, /agents cannot use/, `after a ${how}: ${refused}`);
        assert.ok(!refused.includes('SECRET'));
        await assert.rejects(driver.snapshot(leaver), /agents cannot use/);
        await driver.closeTab(leaver);
      }

      // Aborts are honoured.
      const stopped = new AbortController();
      stopped.abort(new Error('The person took back this tab.'));
      await assert.rejects(driver.snapshot(tab, { signal: stopped.signal }), /took back/);
      const later = new AbortController();
      setTimeout(() => later.abort(), 200);
      const started = Date.now();
      await assert.rejects(driver.waitFor(tab, { text: 'never on the page', timeoutMs: 10000, signal: later.signal }), /stopped/);
      assert.ok(Date.now() - started < 5000);

      // Copying from a (fake) Electron session and tab; each tab has its own cookie jar.
      const session = {
        cookies: {
          get: async () => [{ name: 'sid', value: 'abc123', domain: '127.0.0.1', hostOnly: true, path: '/', secure: false, httpOnly: true, session: true, sameSite: 'lax' }],
        },
      };
      // The same cookie as the DevTools protocol reports it: not partitioned.
      const cookieJar = async () => [{ name: 'sid', value: 'abc123', domain: '127.0.0.1', path: '/' }];
      const webContents = {
        getURL: () => base, isDestroyed: () => false,
        executeJavaScriptInIsolatedWorld: async (world) => (world === 1777 ? { origin, items: [['theme', 'light']], truncated: false } : null),
      };
      const copied = await driver.openTab({ url: base, sessionFrom: { session, url: base, webContents, cookieJar } });
      const copiedText = (await driver.readText(copied)).text;
      assert.match(copiedText, /Signed in as Ada/);
      assert.match(copiedText, /theme=light/);
      const fresh = await driver.openTab({ url: base });
      const freshText = (await driver.readText(fresh)).text;
      assert.match(freshText, /Not signed in/, 'a tab without a copied session is signed out');
      assert.match(freshText, /theme=null/);
      await assert.rejects(driver.openTab({ url: base, sessionFrom: { session, url: 'https://other.example/', cookieJar } }), /not copied/);
      // Without the cookies' partitions nothing is copied, and no tab opens.
      await assert.rejects(driver.openTab({ url: base, sessionFrom: { session, url: base } }), /sign-in could not be copied/);
      await assert.rejects(driver.navigate(fresh, { url: 'http://127.0.0.1:1/' }), /could not be opened/);
      assert.strictEqual(fresh.getURL(), base, 'a failed navigation leaves the tab where it was');
      await driver.closeTab(copied);
      await driver.closeTab(fresh);
      await assert.rejects(driver.snapshot(fresh), /closed/);
      assert.ok(obscura.running, 'the engine keeps running while a background tab is open');

      // The engine dying closes its tabs; the next tab starts a new engine.
      process.kill(pid, 'SIGKILL');
      assert.ok(await until(() => tab.closed, 5000), 'the tab notices the engine is gone');
      await assert.rejects(driver.snapshot(tab), /background engine stopped/);
      const revived = await driver.openTab({ url: base });
      assert.match((await driver.readText(revived)).text, /Welcome/);
      const pid2 = obscura.pid;
      assert.ok(pid2 && pid2 !== pid);

      // Closing the last background tab stops the engine; nothing is left behind.
      await driver.closeTab(revived);
      assert.strictEqual(obscura.running, false);
      assert.ok(await until(() => !alive(pid2)), 'no engine process is left');
      assert.ok(!alive(pid));
      await obscura.stop();
      assert.ok(!fs.readdirSync(ownTmp).some((n) => n.startsWith('biclutch-obscura-')), 'no ready-file directory is left after a restart');
    } finally {
      fs.mkdtempSync = mkdtempSync;
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      await driver.shutdown().catch(() => { });
      await obscura.stop();
      server.close();
      fs.rmSync(ownTmp, { recursive: true, force: true });
    }
  });

  test('the engine is killed when the process that started it exits', { timeout: 60000 }, async (t) => {
    if (!HAVE_BINARY) {
      t.skip(`Obscura binary not found at ${BINARY}`);
      return;
    }
    const script = `const { ObscuraProcess } = require(${JSON.stringify(PROCESS_MODULE)});
(async () => {
  const proc = new ObscuraProcess({ binaryPath: ${JSON.stringify(BINARY)} });
  await proc.start();
  process.stdout.write(String(proc.pid) + '\\n');
  process.exit(0);
})().catch((err) => { process.stderr.write(String(err && err.message)); process.exit(1); });`;
    const out = childProcess.execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 30000 });
    const pid = Number(out.trim());
    assert.ok(pid > 0, out);
    assert.ok(await until(() => !alive(pid), 5000), 'no orphaned engine');
  });
});

// ---------------------------------------------------------------------------
// Take over and the bot-block note, on the real engine
// ---------------------------------------------------------------------------

const BLOCK_PAGES = {
  '/forbidden': [403, '<!doctype html><html><head><title>Just a moment...</title></head><body><div id="challenge-form">Verify you are human</div></body></html>'],
  '/busy': [429, '<!doctype html><html><head><title>Too many requests</title></head><body><p>Slow down.</p></body></html>'],
  '/challenge': [200, '<!doctype html><html><head><title>Just a moment...</title></head><body><p>Checking your browser before accessing the site.</p></body></html>'],
  '/captcha': [200, '<!doctype html><html><head><title>Robot check</title></head><body><p>Please complete the security check.</p><div class="g-recaptcha" data-sitekey="x"></div></body></html>'],
  '/blank': [200, '<!doctype html><html><head><title></title></head><body></body></html>'],
  // Next to nothing: a lone line, a noscript stub (its script and noscript
  // text is not page text), a spinner. A short page with a link is a page.
  '/wait': [200, '<!doctype html><html><head><title></title></head><body><p>Please wait…</p></body></html>'],
  '/stub': [200, `<!doctype html><html><head><title></title></head><body><script>var x = "${'filler '.repeat(20)}";</script><noscript>Enable JavaScript to continue to this site.</noscript></body></html>`],
  '/spinner': [200, '<!doctype html><html><head><title>Loading</title></head><body><svg width="20" height="20"><circle r="8" cx="10" cy="10"/></svg><p>Loading…</p></body></html>'],
  '/short': [200, '<!doctype html><html><head><title>Done</title></head><body><p>Saved.</p><a href="/fine">Back</a></body></html>'],
  '/fine': [200, '<!doctype html><html><head><title>Shop</title></head><body><h1>Shop</h1><button>Place order</button></body></html>'],
  // A real page that merely carries an invisible reCAPTCHA badge and talks about humans.
  '/article': [200, `<!doctype html><html><head><title>News</title></head><body><h1>How sites verify you are human</h1><p>${'A long read about bot checks and the people who build them. '.repeat(60)}</p><iframe src="about:blank#/recaptcha/api2/anchor?size=invisible"></iframe></body></html>`],
};

function startBlockSite() {
  const server = http.createServer((req, res) => {
    const route = req.url.split('?')[0];
    if (route === '/set') {
      res.writeHead(302, { Location: '/fine', 'Set-Cookie': ['fresh=1; Path=/', 'wide=2; Path=/; Domain=127.0.0.1'] });
      res.end();
      return;
    }
    if (route === '/other') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'other=1; Path=/' });
      res.end('<!doctype html><html><head><title>Other</title></head><body><p>Another site</p><a href="/fine">Shop</a></body></html>');
      return;
    }
    const [status, body] = BLOCK_PAGES[route] || BLOCK_PAGES['/fine'];
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

describe('take over and bot-block checks on the real Obscura engine', () => {
  test('HTTP errors, challenge and CAPTCHA pages and (near-)empty pages get the note; ordinary pages do not', { timeout: 120000 }, async (t) => {
    if (!HAVE_BINARY) {
      t.skip(`Obscura binary not found at ${BINARY}`);
      return;
    }
    const server = await startBlockSite();
    const base = `http://127.0.0.1:${server.address().port}`;
    const obscura = new ObscuraProcess({ binaryPath: BINARY, allowPrivateNetwork: true });
    const driver = bg.createBackgroundDriver({ obscura, getBlockedHosts: () => [] });
    try {
      const tab = await driver.openTab({ url: `${base}/forbidden` });
      assert.deepStrictEqual(tab.botBlock, { reason: 'status', status: 403, markers: ['cloudflare', 'title', 'text'] });
      const events = [];
      tab.on('bot-block', (found) => events.push(found));
      const cases = [
        ['/busy', { reason: 'status', status: 429, markers: [] }],
        ['/challenge', { reason: 'challenge', status: 200, markers: ['title', 'text'] }],
        ['/captcha', { reason: 'challenge', status: 200, markers: ['text', 'captcha'] }],
        ['/blank', { reason: 'empty', status: 200, markers: [] }],
        ['/wait', { reason: 'empty', status: 200, markers: [] }],
        ['/stub', { reason: 'empty', status: 200, markers: [] }],
        ['/spinner', { reason: 'empty', status: 200, markers: [] }],
        ['/short', null],
        ['/fine', null],
        ['/article', null],
      ];
      for (const [route, want] of cases) {
        const res = await driver.navigate(tab, { url: `${base}${route}` });
        assert.deepStrictEqual(res.botBlock, want, route);
        assert.strictEqual(res.note, want ? bg.BOT_BLOCK_NOTE : undefined, route);
        assert.deepStrictEqual(tab.botBlock, want, route);
      }
      assert.deepStrictEqual(events.map((e) => e.reason), ['status', 'challenge', 'challenge', 'empty', 'empty', 'empty', 'empty']);
      // Reload and back look again: a stale status never gives a note.
      assert.strictEqual((await driver.navigate(tab, { action: 'reload' })).botBlock, null);
      const back = await driver.navigate(tab, { action: 'back' });
      assert.strictEqual(back.url, `${base}/fine`);
      assert.strictEqual(back.botBlock, null);
      const short = await driver.navigate(tab, { action: 'back' });
      assert.strictEqual(short.url, `${base}/short`);
      assert.strictEqual(short.botBlock, null);
      const spinner = await driver.navigate(tab, { action: 'back' });
      assert.strictEqual(spinner.url, `${base}/spinner`);
      assert.strictEqual(spinner.botBlock.reason, 'empty');
      await driver.closeTab(tab);
    } finally {
      await driver.shutdown().catch(() => { });
      server.close();
    }
  });

  test('getCookies returns the tab\'s jar, and take-over keeps only that site\'s', { timeout: 120000 }, async (t) => {
    if (!HAVE_BINARY) {
      t.skip(`Obscura binary not found at ${BINARY}`);
      return;
    }
    const st = require('../src/main/agent/background/session-transfer');
    const server = await startBlockSite();
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const obscura = new ObscuraProcess({ binaryPath: BINARY, allowPrivateNetwork: true });
    const driver = bg.createBackgroundDriver({ obscura, getBlockedHosts: () => [] });
    try {
      const tab = await driver.openTab({
        url: `${base}/fine`,
        collected: { cookies: [{ name: 'sid', value: 'abc', url: `${base}/`, path: '/', httpOnly: true, sameSite: 'Lax' }] },
      });
      // The page picks up a cookie from another site (another host on the same port) and two of its own.
      await driver.navigate(tab, { url: `http://localhost:${port}/other` });
      await driver.navigate(tab, { url: `${base}/set` });
      assert.strictEqual(tab.getURL(), `${base}/fine`);
      const jar = await driver.getCookies(tab);
      assert.deepStrictEqual(jar.map((c) => `${c.name}@${c.domain}`).sort(), ['fresh@127.0.0.1', 'other@localhost', 'sid@127.0.0.1', 'wide@127.0.0.1']);
      const back = st.electronCookiesFor(jar, tab.getURL());
      assert.deepStrictEqual(back.map((c) => c.name).sort(), ['fresh', 'sid', 'wide']);
      assert.ok(back.every((c) => c.url === 'http://127.0.0.1/' && c.domain === undefined), JSON.stringify(back));
      // A second tab has its own jar.
      const other = await driver.openTab({ url: `${base}/fine` });
      assert.deepStrictEqual(await driver.getCookies(other), []);
      await driver.closeTab(other);
      await driver.closeTab(tab);
      await assert.rejects(driver.getCookies(tab), /closed/);
    } finally {
      await driver.shutdown().catch(() => { });
      server.close();
    }
  });
});
