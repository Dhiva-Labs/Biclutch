'use strict';

// The parts of scripts/fetch-obscura.js that need no network: picking the
// release asset for a platform and CPU, refusing wrong hashes, the checksum
// file and API cross-checks, archive extraction, binary sniffing and --from.
// Also that the packages carry THIRD_PARTY_NOTICES.md with the notices the
// components compiled into the engine require.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const fo = require('../scripts/fetch-obscura');
const pkg = require('../package.json');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const TMP_ROOT = path.join(__dirname, '..', '.tmp');
let tmp;

before(() => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  tmp = fs.mkdtempSync(path.join(TMP_ROOT, 'fetch-obscura-test-'));
});

after(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeElf(machine, payload = 'payload') {
  const head = Buffer.alloc(64);
  head.writeUInt32BE(0x7f454c46, 0);
  head[4] = 2;
  head[5] = 1;
  head.writeUInt16LE(machine, 18);
  return Buffer.concat([head, Buffer.from(payload)]);
}

function fakePe(machine) {
  const head = Buffer.alloc(256);
  head.write('MZ', 0, 'latin1');
  head.writeUInt32LE(0x80, 0x3c);
  head.write('PE\0\0', 0x80, 'latin1');
  head.writeUInt16LE(machine, 0x84);
  return head;
}

function tarEntry(name, data, type = '0') {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write('0000755\0', 100, 'latin1');
  header.write('0000000\0', 108, 'latin1');
  header.write('0000000\0', 116, 'latin1');
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  header.write('00000000000\0', 136, 'latin1');
  header.fill(' ', 148, 156);
  header.write(type, 156, 'latin1');
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of header) sum += b;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, pad]);
}

function tarball(entries) {
  return Buffer.concat([...entries.map((e) => tarEntry(e.name, e.data, e.type)), Buffer.alloc(1024)]);
}

function zipFile(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const body = e.method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const crc = zlib.crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

describe('asset selection', () => {
  test('picks the render-enabled archive for each pinned platform and CPU', () => {
    const lx = fo.selectTarget('linux', 'x64');
    assert.strictEqual(lx.asset, 'obscura-x86_64-linux.tar.gz');
    assert.strictEqual(lx.binary, 'obscura');
    assert.strictEqual(lx.key, 'linux-x64');
    const la = fo.selectTarget('linux', 'arm64');
    assert.strictEqual(la.asset, 'obscura-aarch64-linux.tar.gz');
    assert.strictEqual(la.binary, 'obscura');
    const wx = fo.selectTarget('win32', 'x64');
    assert.strictEqual(wx.asset, 'obscura-x86_64-windows.zip');
    assert.strictEqual(wx.binary, 'obscura.exe');
    assert.deepStrictEqual(Object.keys(wx.files).sort(), ['obscura.exe', 'vcruntime140.dll', 'vcruntime140_1.dll']);
  });

  test('targets without a prebuilt fail with a pointer to --from and a source build', () => {
    for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'arm64'], ['linux', 'ia32'], ['freebsd', 'x64']]) {
      assert.throws(() => fo.selectTarget(platform, arch), (err) => {
        assert.match(err.message, new RegExp(`${platform}-${arch}`));
        assert.match(err.message, /--from/);
        assert.match(err.message, /cargo build --release -p obscura-cli --bins --features render/);
        assert.match(err.message, /Build-from-source\.md/);
        return true;
      });
    }
  });

  test('every pin is a SHA-256, never a stealth or no-render build, and has the binary', () => {
    assert.match(fo.VERSION, /^v\d+\.\d+\.\d+$/);
    assert.match(fo.LICENSE.sha256, /^[0-9a-f]{64}$/);
    for (const [key, t] of Object.entries(fo.TARGETS)) {
      assert.match(t.sha256, /^[0-9a-f]{64}$/, key);
      assert.ok(Number.isInteger(t.size) && t.size > 0, key);
      assert.doesNotMatch(t.asset, /stealth|no-render|webgl/, key);
      assert.ok(t.files[fo.binaryName(key.split('-')[0])], key);
      for (const [name, hash] of Object.entries(t.files)) {
        assert.match(hash, /^[0-9a-f]{64}$/, `${key} ${name}`);
        assert.ok(fo.OUTPUT_NAMES.includes(name), `${name} is not an output name`);
      }
    }
  });

  test('package.json runs the script, and the afterPack hook ships exactly the files it writes', async () => {
    assert.strictEqual(pkg.scripts['build:obscura'], 'node scripts/fetch-obscura.js');
    assert.strictEqual(pkg.build.afterPack, './scripts/after-pack.js');
    assert.strictEqual(pkg.build.extraResources, undefined);
    const afterPack = require('../scripts/after-pack.js');
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR || require('os').tmpdir(), 'biclutch-afterpack-'));
    try {
      const project = path.join(root, 'project');
      const out = path.join(root, 'out');
      fs.mkdirSync(path.join(project, 'build', 'obscura'), { recursive: true });
      fs.mkdirSync(path.join(out, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(project, 'THIRD_PARTY_NOTICES.md'), 'notices');
      for (const name of [...fo.OUTPUT_NAMES, 'not-shipped.txt']) fs.writeFileSync(path.join(project, 'build', 'obscura', name), name);
      const context = { appOutDir: out, packager: { projectDir: project, getResourcesDir: (dir) => path.join(dir, 'resources') } };
      await afterPack(context);
      assert.deepStrictEqual(fs.readdirSync(path.join(out, 'resources', 'obscura')).sort(), [...fo.OUTPUT_NAMES].sort());
      assert.strictEqual(fs.readFileSync(path.join(out, 'resources', 'THIRD_PARTY_NOTICES.md'), 'utf8'), 'notices');

      // Without an engine (macOS builds), only the notices are copied.
      fs.rmSync(path.join(project, 'build'), { recursive: true });
      fs.rmSync(path.join(out, 'resources', 'obscura'), { recursive: true });
      await afterPack(context);
      assert.ok(!fs.existsSync(path.join(out, 'resources', 'obscura')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('a busy file is tried again; any other error, or a file that stays busy, is thrown', async () => {
    const { copyWhenFree } = require('../scripts/after-pack.js');
    const busy = Object.assign(new Error('busy'), { code: 'EBUSY' });
    let calls = 0;
    const attempts = await copyWhenFree('a', 'b', { waitMs: 1, copyFile: async () => { if (++calls < 3) throw busy; } });
    assert.strictEqual(attempts, 3);
    await assert.rejects(copyWhenFree('a', 'b', { waitMs: 1, tries: 2, copyFile: async () => { throw busy; } }), /busy/);
    const gone = Object.assign(new Error('gone'), { code: 'ENOENT' });
    calls = 0;
    await assert.rejects(copyWhenFree('a', 'b', { waitMs: 1, copyFile: async () => { calls++; throw gone; } }), /gone/);
    assert.strictEqual(calls, 1);
  });
});

describe('hash checks', () => {
  test('verifySha256 accepts the pinned hash and refuses any other', () => {
    const good = sha('obscura');
    assert.strictEqual(fo.verifySha256(good, good, 'x'), good);
    assert.strictEqual(fo.verifySha256(good.toUpperCase(), good, 'x'), good);
    assert.throws(() => fo.verifySha256(sha('tampered'), good, 'obscura-x86_64-linux.tar.gz'),
      /SHA-256 mismatch for obscura-x86_64-linux\.tar\.gz: expected [0-9a-f]{64}, got [0-9a-f]{64}\. Refusing/);
    assert.throws(() => fo.verifySha256(good, '', 'x'), /no valid pinned SHA-256/);
    assert.throws(() => fo.verifySha256(good, 'abc', 'x'), /no valid pinned SHA-256/);
  });

  test('the release checksum file must list the asset with the pinned hash', () => {
    const t = fo.selectTarget('linux', 'x64');
    const other = fo.TARGETS['linux-arm64'];
    const sums = `${other.sha256}  ${other.asset}\n${t.sha256}  ${t.asset}\n`;
    assert.deepStrictEqual(fo.parseSha256Sums(sums).get(t.asset), t.sha256);
    assert.strictEqual(fo.parseSha256Sums(`${t.sha256} *${t.asset}\r\n`).get(t.asset), t.sha256);
    fo.checkSums(sums, t);
    assert.throws(() => fo.checkSums(`${sha('x')}  ${t.asset}\n`, t), /lists obscura-x86_64-linux\.tar\.gz as .* Refusing/);
    assert.throws(() => fo.checkSums(`${other.sha256}  ${other.asset}\n`, t), /does not list obscura-x86_64-linux\.tar\.gz/);
  });

  test('the GitHub API view of the release must agree with the pins', () => {
    const t = fo.selectTarget('win32', 'x64');
    const asset = { name: t.asset, size: t.size, digest: `sha256:${t.sha256}` };
    assert.strictEqual(fo.checkReleaseAsset({ assets: [asset] }, t), asset);
    fo.checkReleaseAsset({ assets: [{ name: t.asset, size: t.size }] }, t);
    assert.throws(() => fo.checkReleaseAsset({ assets: [{ ...asset, digest: `sha256:${sha('x')}` }] }, t), /digest .* Refusing/);
    assert.throws(() => fo.checkReleaseAsset({ assets: [{ ...asset, size: t.size + 1 }] }, t), /bytes, pinned .* Refusing/);
    assert.throws(() => fo.checkReleaseAsset({ assets: [] }, t), /has no asset/);
    assert.throws(() => fo.checkReleaseAsset(null, t), /has no asset/);
  });
});

describe('archives', () => {
  test('takes only the wanted regular files out of a .tar.gz', () => {
    const bin = fakeElf(0x3e, 'engine');
    const tgz = zlib.gzipSync(tarball([
      { name: './obscura', data: bin },
      { name: 'obscura-worker', data: Buffer.from('worker') },
      { name: 'docs/README', data: Buffer.alloc(700, 1) },
    ]));
    const files = fo.extractTarGz(tgz, ['obscura']);
    assert.deepStrictEqual([...files.keys()], ['obscura']);
    assert.ok(files.get('obscura').equals(bin));
    assert.strictEqual(fo.extractArchive('a.tar.gz', tgz, ['missing']).size, 0);
  });

  test('refuses a wanted name that is a link, appears twice, or a corrupt header', () => {
    const link = zlib.gzipSync(tarball([{ name: 'obscura', data: Buffer.alloc(0), type: '2' }]));
    assert.throws(() => fo.extractTarGz(link, ['obscura']), /not a regular file/);
    const twice = zlib.gzipSync(tarball([
      { name: 'obscura', data: Buffer.from('a') },
      { name: './obscura', data: Buffer.from('b') },
    ]));
    assert.throws(() => fo.extractTarGz(twice, ['obscura']), /appears twice/);
    const raw = tarball([{ name: 'obscura', data: Buffer.from('a') }]);
    raw[0] = 'x'.charCodeAt(0);
    assert.throws(() => fo.extractTar(raw, ['obscura']), /checksum/);
  });

  test('takes stored and deflated files out of a .zip and checks their CRC-32', () => {
    const exe = Buffer.concat([fakePe(0x8664), Buffer.alloc(5000, 7)]);
    const dll = Buffer.from('DLL BYTES');
    const zip = zipFile([
      { name: 'obscura-worker.exe', data: Buffer.from('worker'), method: 8 },
      { name: 'obscura.exe', data: exe, method: 8 },
      { name: 'vcruntime140.dll', data: dll, method: 0 },
    ]);
    const files = fo.extractArchive('a.zip', zip, ['obscura.exe', 'vcruntime140.dll']);
    assert.deepStrictEqual([...files.keys()].sort(), ['obscura.exe', 'vcruntime140.dll']);
    assert.ok(files.get('obscura.exe').equals(exe));
    assert.ok(files.get('vcruntime140.dll').equals(dll));

    const corrupt = Buffer.from(zip);
    corrupt[corrupt.indexOf('DLL BYTES')] ^= 0xff;
    assert.throws(() => fo.extractZip(corrupt, ['vcruntime140.dll']), /CRC-32/);
    assert.throws(() => fo.extractZip(Buffer.from('not a zip at all, clearly not'), ['x']), /not a zip archive/);
    assert.throws(() => fo.extractArchive('a.rar', zip, ['x']), /do not know how to extract/);
  });
});

describe('binaries', () => {
  test('sniffs the platform and CPU of an executable', () => {
    assert.deepStrictEqual(fo.sniffBinary(fakeElf(0x3e)), { platform: 'linux', arch: 'x64' });
    assert.deepStrictEqual(fo.sniffBinary(fakeElf(0xb7)), { platform: 'linux', arch: 'arm64' });
    assert.deepStrictEqual(fo.sniffBinary(fakePe(0x8664)), { platform: 'win32', arch: 'x64' });
    assert.deepStrictEqual(fo.sniffBinary(fakePe(0xaa64)), { platform: 'win32', arch: 'arm64' });
    assert.strictEqual(fo.sniffBinary(Buffer.from('#!/bin/sh\necho not an executable\n')), null);
    fo.checkBinaryTarget(fakeElf(0x3e), 'linux', 'x64', 'bin');
    assert.throws(() => fo.checkBinaryTarget(fakeElf(0xb7), 'linux', 'x64', 'bin'), /linux-arm64 executable, not linux-x64/);
    assert.throws(() => fo.checkBinaryTarget(fakePe(0x8664), 'linux', 'x64', 'bin'), /win32-x64 executable, not linux-x64/);
    assert.throws(() => fo.checkBinaryTarget(Buffer.from('text file, not a binary'), 'linux', 'x64', 'bin'), /not a native executable/);
  });
});

describe('--from', () => {
  test('copies a local build as obscura with mode 0755, its LICENSE, and reports the hash', async () => {
    const checkout = path.join(tmp, 'checkout');
    const release = path.join(checkout, 'target', 'release');
    fs.mkdirSync(release, { recursive: true });
    fs.writeFileSync(path.join(checkout, 'LICENSE'), '\n                                 Apache License\n                           Version 2.0, January 2004\n');
    const bin = fakeElf(0x3e, 'a local build');
    const src = path.join(release, 'obscura');
    fs.writeFileSync(src, bin, { mode: 0o644 });

    const outDir = path.join(tmp, 'out');
    fs.mkdirSync(outDir);
    fs.writeFileSync(path.join(outDir, 'obscura.exe'), 'stale');
    fs.writeFileSync(path.join(outDir, 'keep.txt'), 'not ours');

    const res = await fo.copyFrom(src, { outDir, platform: 'linux', arch: 'x64', quiet: true });
    const dest = path.join(outDir, 'obscura');
    assert.strictEqual(res.file, dest);
    assert.strictEqual(res.sha256, sha(bin));
    assert.strictEqual(res.size, bin.length);
    assert.ok(fs.readFileSync(dest).equals(bin));
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(dest).mode & 0o777, 0o755);
    assert.deepStrictEqual(res.extras, ['LICENSE']);
    assert.match(fs.readFileSync(path.join(outDir, 'LICENSE'), 'utf8'), /Apache License/);
    assert.ok(!fs.existsSync(path.join(outDir, 'obscura.exe')), 'stale output removed');
    assert.ok(fs.existsSync(path.join(outDir, 'keep.txt')), 'other files left alone');
    assert.deepStrictEqual(fs.readdirSync(outDir).filter((n) => n.endsWith('.tmp')), []);

    // A local build is not the pinned release binary, and --check says so.
    const problems = await fo.checkOutputs(outDir, fo.selectTarget('linux', 'x64'));
    assert.ok(problems.some((p) => /^obscura: sha256 [0-9a-f]{64}, pinned /.test(p)), problems.join('; '));
    await assert.rejects(fo.check({ outDir, platform: 'linux', arch: 'x64' }), /does not match the pinned Obscura/);

    // A directory works too (the binary inside it is used).
    const again = await fo.copyFrom(release, { outDir, platform: 'linux', arch: 'x64', quiet: true });
    assert.strictEqual(again.sha256, sha(bin));
  });

  test('copies obscura.exe with the Visual C++ runtime DLLs next to it', async () => {
    const dir = path.join(tmp, 'win-build');
    fs.mkdirSync(dir);
    const exe = fakePe(0x8664);
    fs.writeFileSync(path.join(dir, 'obscura.exe'), exe);
    fs.writeFileSync(path.join(dir, 'vcruntime140.dll'), 'dll');
    const outDir = path.join(tmp, 'win-out');
    const res = await fo.copyFrom(path.join(dir, 'obscura.exe'), { outDir, platform: 'win32', arch: 'x64', quiet: true });
    assert.strictEqual(res.sha256, sha(exe));
    assert.deepStrictEqual(res.extras, ['vcruntime140.dll']);
    assert.ok(fs.existsSync(path.join(outDir, 'obscura.exe')));
    assert.ok(fs.existsSync(path.join(outDir, 'vcruntime140.dll')));
  });

  test('refuses a build for another CPU or something that is not an executable', async () => {
    const dir = path.join(tmp, 'wrong');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'obscura'), fakeElf(0xb7));
    fs.writeFileSync(path.join(dir, 'script'), '#!/bin/sh\n');
    const outDir = path.join(tmp, 'wrong-out');
    await assert.rejects(fo.copyFrom(path.join(dir, 'obscura'), { outDir, platform: 'linux', arch: 'x64', quiet: true }),
      /linux-arm64 executable, not linux-x64/);
    await assert.rejects(fo.copyFrom(path.join(dir, 'script'), { outDir, platform: 'linux', arch: 'x64', quiet: true }),
      /not a native executable/);
    assert.ok(!fs.existsSync(path.join(outDir, 'obscura')));
  });
});

describe('third-party notices', () => {
  const notices = fs.readFileSync(path.join(__dirname, '..', 'THIRD_PARTY_NOTICES.md'), 'utf8');

  test('the afterPack hook copies the real THIRD_PARTY_NOTICES.md', async () => {
    const afterPack = require('../scripts/after-pack.js');
    const out = fs.mkdtempSync(path.join(process.env.TMPDIR || require('os').tmpdir(), 'biclutch-afterpack-'));
    try {
      fs.mkdirSync(path.join(out, 'resources'));
      await afterPack({ appOutDir: out, packager: { projectDir: path.join(out, 'no-engine'), getResourcesDir: (dir) => path.join(dir, 'resources') } }).catch(() => {});
      fs.mkdirSync(path.join(out, 'project'));
      fs.copyFileSync(path.join(__dirname, '..', 'THIRD_PARTY_NOTICES.md'), path.join(out, 'project', 'THIRD_PARTY_NOTICES.md'));
      await afterPack({ appOutDir: out, packager: { projectDir: path.join(out, 'project'), getResourcesDir: (dir) => path.join(dir, 'resources') } });
      assert.strictEqual(fs.readFileSync(path.join(out, 'resources', 'THIRD_PARTY_NOTICES.md'), 'utf8'), notices);
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  test('it names the pinned release and carries what the engine components require', () => {
    assert.ok(notices.includes(`from Obscura's ${fo.VERSION} release`), `notices name Obscura ${fo.VERSION}`);
    const required = [
      // IJG (jpeg-encoder): the statement for executable-only distribution.
      'This software is based in part on the work of the Independent JPEG Group.',
      // MPL-2.0 crates: where their source is.
      'Mozilla Public License, v. 2.0',
      'https://crates.io/crates/selectors/',
      'https://crates.io/crates/cssparser/',
      'https://crates.io/crates/dtoa-short/',
      // V8 (BSD-3-Clause) and ICU / ICU4X (Unicode License V3).
      'Copyright 2014, the V8 project authors. All rights reserved.',
      'UNICODE LICENSE V3',
      // Liberation Fonts: the font exception and the GPL-2.0 text.
      'As a special exception, if you create a document which uses this font',
      'GNU GENERAL PUBLIC LICENSE',
      'Version 2, June 1991',
      'END OF TERMS AND CONDITIONS',
      // DejaVu (Bitstream Vera and Arev terms) and Noto Color Emoji (OFL-1.1).
      'Bitstream Vera Fonts Copyright',
      'Arev Fonts Copyright',
      'SIL OPEN FONT LICENSE Version 1.1',
    ];
    for (const text of required) assert.ok(notices.includes(text), `THIRD_PARTY_NOTICES.md lacks: ${text}`);
  });

  test('every license text block is closed', () => {
    const fences = notices.split('\n').filter((line) => line.startsWith('```'));
    assert.strictEqual(fences.length % 2, 0, 'an unclosed ``` block');
  });
});

describe('command line', () => {
  test('parses the modes and target options', () => {
    assert.strictEqual(fo.parseArgs([]).mode, 'download');
    const a = fo.parseArgs(['--from', '/x/obscura', '--platform', 'win32', '--arch=arm64']);
    assert.strictEqual(a.mode, 'from');
    assert.strictEqual(a.from, '/x/obscura');
    assert.strictEqual(a.platform, 'win32');
    assert.strictEqual(a.arch, 'arm64');
    assert.strictEqual(fo.parseArgs(['--from=/y']).from, '/y');
    assert.strictEqual(fo.parseArgs(['--check']).mode, 'check');
    assert.strictEqual(fo.parseArgs(['--force']).force, true);
    assert.strictEqual(fo.parseArgs(['--out', 'dir']).outDir, path.resolve('dir'));
    assert.throws(() => fo.parseArgs(['--from']), /needs a value/);
    assert.throws(() => fo.parseArgs(['--from', '--check']), /needs a value/);
    assert.throws(() => fo.parseArgs(['--nope']), /unknown argument/);
  });
});
