'use strict';

// Put the Obscura headless engine (https://github.com/h4ckf0r0day/obscura,
// Apache-2.0) in build/obscura/ for electron-builder to copy into the
// installers as resources/obscura/, where background mode looks for it
// (src/main/agent/background/obscura-process.js).
//
//   node scripts/fetch-obscura.js                 download the pinned release build
//   node scripts/fetch-obscura.js --from <path>   copy a local build instead
//   node scripts/fetch-obscura.js --check         verify build/obscura against the pins
//   node scripts/fetch-obscura.js --pin <tag>     print the pins for another release
//
// Options: --platform <linux|win32|...> and --arch <x64|arm64> pick another
// target than this machine, --out <dir> another output folder, --force
// downloads again even when build/obscura already matches.
//
// The download is refused unless the archive's SHA-256 matches the one pinned
// below, the release's SHA256SUMS file (and the GitHub API's asset digest,
// when the API answers) agree with it, and every file taken out of the
// archive matches its own pinned SHA-256. Nothing downloaded is ever run.
// Only the `obscura` executable is taken (background mode runs `obscura
// serve`; the archive's obscura-worker is only for `obscura scrape`), plus,
// on Windows, the two Visual C++ runtime DLLs obscura.exe links against, and
// Obscura's LICENSE from the same tag. See docs/packaging.md, "Background
// engine (Obscura)", for how to update the pins.
//
// GITHUB_TOKEN, when set, is sent to api.github.com only, to raise the rate
// limit of the release lookup; release files are public and fetched without it.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const DEFAULT_OUT = path.join(ROOT, 'build', 'obscura');

const REPO = 'h4ckf0r0day/obscura';
const VERSION = 'v0.2.9';

// Render-enabled release archives (no suffix in the asset name) per target,
// with the SHA-256 of the archive and of each file taken out of it.
const TARGETS = {
  'linux-x64': {
    asset: 'obscura-x86_64-linux.tar.gz',
    size: 72493499,
    sha256: 'c96b3997f6a9993b113d3f680d4c0799583dace51bc6329803b34d9ec9c71b25',
    files: {
      obscura: '60854148589163010259b991b2170c56413bb8f8a97420ac429ab6005fe4a2da',
    },
  },
  'linux-arm64': {
    asset: 'obscura-aarch64-linux.tar.gz',
    size: 70372192,
    sha256: 'ef709abd0ebe8f1c777c8bf6b143420a9469a4982e3426f3eb626adcf029a527',
    files: {
      obscura: '1ecdfddc1c6a80e58a033d48b29aaa18755dee059bafb19bbda2dbc225741094',
    },
  },
  'win32-x64': {
    asset: 'obscura-x86_64-windows.zip',
    size: 72908826,
    sha256: '3f0b770e5eee4aa2f3de8c0fff871cab47f5ec3c315312f7659b420acc9554e9',
    files: {
      'obscura.exe': '7e15549349aa4915c0c0cb630a55fa016866ac7fb74c7bc195dd4ee97574c186',
      'vcruntime140.dll': 'eb1ee979bf02324712346e5bdbfc59c785388bc50d18cc2688aae4b0734915a0',
      'vcruntime140_1.dll': 'a14b4a42a2c6df04d6d53a8340816023d953406f7f3d94996c7cab30c414ff63',
    },
  },
};

// Obscura's license text at the pinned tag (the repository has no NOTICE file).
const LICENSE = {
  name: 'LICENSE',
  size: 11324,
  sha256: '50e6751797c50dedd75ef1b8a0d9e42f5f8472e9fbce91f34718e9f97b0c780a',
};

// Everything this script may write to the output folder; the afterPack hook
// (scripts/after-pack.js) ships exactly these names.
const OUTPUT_NAMES = ['obscura', 'obscura.exe', 'vcruntime140.dll', 'vcruntime140_1.dll', LICENSE.name];
const WINDOWS_RUNTIME = ['vcruntime140.dll', 'vcruntime140_1.dll'];

const USER_AGENT = 'biclutch-fetch-obscura';
const SUMS_NAME = 'SHA256SUMS';
const MAX_SMALL_FILE = 1 << 20;
const MAX_MEMBER = 512 * 1024 * 1024;
const MAX_TAR = 1024 * 1024 * 1024;
const BUILD_FROM_SOURCE = 'https://github.com/h4ckf0r0day/obscura/blob/main/docs/Build-from-source.md';

const log = (msg) => console.log(`[obscura] ${msg}`);

function releaseBase(version = VERSION) {
  return `https://github.com/${REPO}/releases/download/${version}`;
}

function licenseUrl(version = VERSION) {
  return `https://raw.githubusercontent.com/${REPO}/${version}/LICENSE`;
}

function binaryName(platform) {
  return platform === 'win32' ? 'obscura.exe' : 'obscura';
}

function mb(bytes) {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

/**
 * The pinned release archive for a platform and CPU, or an error that says
 * how to build one: there is no prebuilt for every target.
 */
function selectTarget(platform, arch, targets = TARGETS) {
  const key = `${platform}-${arch}`;
  const target = targets[key];
  if (!target) {
    throw new Error(
      `no pinned Obscura ${VERSION} release build for ${key} (pinned: ${Object.keys(targets).join(', ')}). `
      + 'Build it from source with rendering on that machine (cargo build --release -p obscura-cli --bins '
      + `--features render; see ${BUILD_FROM_SOURCE}), then run: `
      + `node scripts/fetch-obscura.js --from <obscura checkout>/target/release/${binaryName(platform)}`,
    );
  }
  return { key, binary: binaryName(platform), ...target };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

/** Throws unless `actual` is the pinned SHA-256 `expected`. */
function verifySha256(actual, expected, label) {
  const want = String(expected || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(want)) throw new Error(`no valid pinned SHA-256 for ${label}`);
  if (String(actual).toLowerCase() !== want) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${want}, got ${actual}. Refusing to use it.`);
  }
  return want;
}

/** "<hash>  <name>" lines (sha256sum format, text or binary mode) to a Map. */
function parseSha256Sums(text) {
  const sums = new Map();
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line.trim());
    if (m) sums.set(m[2].trim(), m[1].toLowerCase());
  }
  return sums;
}

/** Throws unless the release's checksum file lists the asset with the pinned hash. */
function checkSums(text, target) {
  const listed = parseSha256Sums(text).get(target.asset);
  if (!listed) throw new Error(`${SUMS_NAME} of ${VERSION} does not list ${target.asset}. Refusing to continue.`);
  if (listed !== target.sha256) {
    throw new Error(`${SUMS_NAME} of ${VERSION} lists ${target.asset} as ${listed}, but the pinned SHA-256 is ${target.sha256}. Refusing to continue.`);
  }
}

/**
 * Throws unless the GitHub API's view of the release agrees with the pins:
 * the asset exists, has the pinned size and (when the API reports one) the
 * pinned digest.
 */
function checkReleaseAsset(release, target) {
  const assets = (release && Array.isArray(release.assets)) ? release.assets : [];
  const asset = assets.find((a) => a && a.name === target.asset);
  if (!asset) throw new Error(`release ${VERSION} has no asset ${target.asset}. Refusing to continue.`);
  if (asset.size !== target.size) {
    throw new Error(`release asset ${target.asset} is ${asset.size} bytes, pinned ${target.size}. Refusing to continue.`);
  }
  if (asset.digest && String(asset.digest).toLowerCase() !== `sha256:${target.sha256}`) {
    throw new Error(`release asset ${target.asset} has digest ${asset.digest}, pinned sha256:${target.sha256}. Refusing to continue.`);
  }
  return asset;
}

// ---------------------------------------------------------------- archives

/** An archive member name without leading "./" and with forward slashes. */
function memberName(name) {
  return String(name).replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

function cString(buf, start, length) {
  const field = buf.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.toString('utf8', 0, end === -1 ? field.length : end);
}

function tarNumber(field) {
  if (field[0] & 0x80) {
    // GNU base-256: big-endian, high bit of the first byte is the marker.
    let n = field[0] & 0x7f;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i];
    return n;
  }
  const text = field.toString('latin1').replace(/[\0 ]+$/g, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error('bad number in tar header');
  return parseInt(text, 8);
}

/**
 * Regular files named in `wanted` from an uncompressed tar archive, as a Map
 * of name to contents. Anything else is skipped; a wanted name that is not a
 * regular file (a link, say) or appears twice is an error.
 */
function extractTar(tar, wanted) {
  const found = new Map();
  let off = 0;
  let longName = null;
  let paxPath = null;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : header[i];
    if (sum !== tarNumber(header.subarray(148, 156))) throw new Error('bad tar header checksum');
    const size = tarNumber(header.subarray(124, 136));
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const start = off + 512;
    const end = start + size;
    if (end > tar.length) throw new Error('truncated tar archive');
    const data = tar.subarray(start, end);
    if (type === 'L') {
      longName = cString(data, 0, data.length);
    } else if (type === 'x') {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      paxPath = m ? m[1] : null;
    } else if (type !== 'g') {
      let name = cString(header, 0, 100);
      if (header.toString('latin1', 257, 262) === 'ustar') {
        const prefix = cString(header, 345, 155);
        if (prefix) name = `${prefix}/${name}`;
      }
      name = memberName(paxPath || longName || name);
      longName = null;
      paxPath = null;
      if (wanted.includes(name)) {
        if (type !== '0' && type !== '7') throw new Error(`${name} in the archive is not a regular file`);
        if (found.has(name)) throw new Error(`${name} appears twice in the archive`);
        found.set(name, Buffer.from(data));
      }
    }
    off = start + Math.ceil(size / 512) * 512;
  }
  return found;
}

function extractTarGz(buf, wanted) {
  return extractTar(zlib.gunzipSync(buf, { maxOutputLength: MAX_TAR }), wanted);
}

let crcTable = null;
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Files named in `wanted` from a zip archive (stored or deflated, no zip64,
 * no encryption), as a Map of name to contents, each checked against the
 * size and CRC-32 the archive records.
 */
function extractZip(zip, wanted) {
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 0xffff); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive (no end of central directory)');
  const count = zip.readUInt16LE(eocd + 10);
  const cdOffset = zip.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('zip64 archives are not supported');
  const found = new Map();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > zip.length || zip.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip central directory');
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const crc = zip.readUInt32LE(p + 16);
    const compressed = zip.readUInt32LE(p + 20);
    const size = zip.readUInt32LE(p + 24);
    const nameLen = zip.readUInt16LE(p + 28);
    const local = zip.readUInt32LE(p + 42);
    const name = memberName(zip.toString('utf8', p + 46, p + 46 + nameLen));
    p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
    if (!wanted.includes(name)) continue;
    if (flags & 1) throw new Error(`${name} in the archive is encrypted`);
    if (size > MAX_MEMBER) throw new Error(`${name} in the archive is too large`);
    if (local + 30 > zip.length || zip.readUInt32LE(local) !== 0x04034b50) throw new Error(`bad zip local header for ${name}`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (start + compressed > zip.length) throw new Error('truncated zip archive');
    const raw = zip.subarray(start, start + compressed);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
    else throw new Error(`${name} in the archive uses unsupported compression method ${method}`);
    if (data.length !== size) throw new Error(`${name} in the archive has the wrong size`);
    if (crc32(data) !== crc) throw new Error(`${name} in the archive fails its CRC-32 check`);
    if (found.has(name)) throw new Error(`${name} appears twice in the archive`);
    found.set(name, data);
  }
  return found;
}

function extractArchive(asset, buf, wanted) {
  if (asset.endsWith('.tar.gz') || asset.endsWith('.tgz')) return extractTarGz(buf, wanted);
  if (asset.endsWith('.zip')) return extractZip(buf, wanted);
  throw new Error(`do not know how to extract ${asset}`);
}

// ---------------------------------------------------------------- binaries

const ELF_MACHINE = { 0x3e: 'x64', 0xb7: 'arm64', 0x03: 'ia32', 0x28: 'arm' };
const PE_MACHINE = { 0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'ia32' };
const MACHO_CPU = { 0x01000007: 'x64', 0x0100000c: 'arm64' };

/** { platform, arch } of a native executable from its first bytes, or null. */
function sniffBinary(head) {
  if (!head || head.length < 20) return null;
  if (head.readUInt32BE(0) === 0x7f454c46) {
    const machine = head[5] === 1 ? head.readUInt16LE(18) : head.readUInt16BE(18);
    return { platform: 'linux', arch: ELF_MACHINE[machine] || `elf-machine-${machine}` };
  }
  if (head[0] === 0x4d && head[1] === 0x5a && head.length >= 64) {
    const at = head.readUInt32LE(0x3c);
    if (at + 6 <= head.length && head.toString('latin1', at, at + 4) === 'PE\0\0') {
      const machine = head.readUInt16LE(at + 4);
      return { platform: 'win32', arch: PE_MACHINE[machine] || `pe-machine-${machine}` };
    }
    return null;
  }
  if (head.readUInt32LE(0) === 0xfeedfacf) {
    const cpu = head.readUInt32LE(4);
    return { platform: 'darwin', arch: MACHO_CPU[cpu] || `macho-cpu-${cpu}` };
  }
  if (head.readUInt32BE(0) === 0xcafebabe) return { platform: 'darwin', arch: 'universal' };
  return null;
}

function readHead(file, bytes = 4096) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    return buf.subarray(0, fs.readSync(fd, buf, 0, bytes, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** Throws unless the executable's header is for the target platform and CPU. */
function checkBinaryTarget(head, platform, arch, label) {
  const found = sniffBinary(head);
  if (!found) throw new Error(`${label} is not a native executable`);
  const archOk = found.arch === arch || (found.platform === 'darwin' && found.arch === 'universal');
  if (found.platform !== platform || !archOk) {
    throw new Error(`${label} is a ${found.platform}-${found.arch} executable, not ${platform}-${arch} `
      + '(pass --platform and --arch to package for another target)');
  }
  return found;
}

// ---------------------------------------------------------------- output folder

function removeOutputs(outDir) {
  for (const name of OUTPUT_NAMES) fs.rmSync(path.join(outDir, name), { force: true });
}

/** Write via a temporary name and rename, so a failed run leaves no half file. */
function writeOutput(outDir, name, data, mode) {
  const tmp = path.join(outDir, `.${name}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, data, { mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, path.join(outDir, name));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function copyOutput(outDir, name, src, mode) {
  const tmp = path.join(outDir, `.${name}.${process.pid}.tmp`);
  try {
    fs.copyFileSync(src, tmp);
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, path.join(outDir, name));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Obscura's Apache-2.0 LICENSE in the folder of a local build or one of its parents. */
function findLicense(binary, levels = 4) {
  let dir = path.dirname(path.resolve(binary));
  for (let i = 0; i <= levels; i++) {
    const file = path.join(dir, LICENSE.name);
    try {
      if (fs.statSync(file).isFile() && /Apache License[\s\S]{0,200}Version 2\.0/.test(fs.readFileSync(file, 'utf8').slice(0, 2000))) {
        return file;
      }
    } catch { /* not here */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Copy a local Obscura build into the output folder as obscura(.exe), mode
 * 0755, with Obscura's LICENSE when it can be found and, for Windows, the
 * Visual C++ runtime DLLs next to the source. No pinned hash is required:
 * the hash of what was copied is returned and printed.
 */
async function copyFrom(src, { outDir = DEFAULT_OUT, platform = process.platform, arch = process.arch, quiet = false } = {}) {
  const say = quiet ? () => {} : log;
  let file = path.resolve(String(src));
  const name = binaryName(platform);
  const stat = fs.statSync(file);
  if (stat.isDirectory()) file = path.join(file, name);
  if (!fs.statSync(file).isFile()) throw new Error(`${file} is not a file`);
  if (path.dirname(file) === path.resolve(outDir)) throw new Error(`${file} is already in the output folder`);
  checkBinaryTarget(readHead(file), platform, arch, file);

  fs.mkdirSync(outDir, { recursive: true });
  removeOutputs(outDir);
  copyOutput(outDir, name, file, 0o755);
  const dest = path.join(outDir, name);
  const hash = await sha256File(dest);
  const size = fs.statSync(dest).size;
  say(`copied ${file} -> ${dest} (${mb(size)}, mode 0755)`);
  say(`sha256 ${hash}  ${name}`);
  const pinned = TARGETS[`${platform}-${arch}`];
  if (pinned && pinned.files[name] === hash) say(`this is the pinned ${VERSION} release binary`);
  else if (pinned) say(`this is not the pinned ${VERSION} release binary (a local build); --check will report it`);

  const extras = [];
  if (platform === 'win32') {
    for (const dll of WINDOWS_RUNTIME) {
      const from = path.join(path.dirname(file), dll);
      if (fs.existsSync(from)) {
        copyOutput(outDir, dll, from, 0o644);
        extras.push(dll);
        say(`copied ${dll} (sha256 ${await sha256File(path.join(outDir, dll))})`);
      } else {
        say(`warning: no ${dll} next to ${file}; obscura.exe needs the Visual C++ runtime on machines without it`);
      }
    }
  }

  const license = findLicense(file);
  if (license) {
    copyOutput(outDir, LICENSE.name, license, 0o644);
    extras.push(LICENSE.name);
    say(`copied ${license}`);
  } else {
    say(`warning: no Obscura LICENSE found near ${file}; packages built now will lack its Apache-2.0 license text`);
  }
  return { file: dest, sha256: hash, size, extras };
}

/**
 * Compare the output folder with the pins for a target. Resolves a list of
 * problems (empty when everything matches).
 */
async function checkOutputs(outDir, target) {
  const problems = [];
  const expected = { ...target.files, [LICENSE.name]: LICENSE.sha256 };
  for (const [name, hash] of Object.entries(expected)) {
    const file = path.join(outDir, name);
    if (!fs.existsSync(file)) {
      problems.push(`${name}: missing`);
      continue;
    }
    const actual = await sha256File(file);
    if (actual !== hash) problems.push(`${name}: sha256 ${actual}, pinned ${hash}`);
    if (name === target.binary && process.platform !== 'win32' && !(fs.statSync(file).mode & 0o100)) {
      problems.push(`${name}: not executable`);
    }
  }
  return problems;
}

async function check({ outDir = DEFAULT_OUT, platform = process.platform, arch = process.arch } = {}) {
  const target = selectTarget(platform, arch);
  const problems = await checkOutputs(outDir, target);
  if (problems.length) {
    throw new Error(`${outDir} does not match the pinned Obscura ${VERSION} for ${target.key} `
      + `(copied with --from? run "npm run build:obscura" to fetch the pinned build):\n  ${problems.join('\n  ')}`);
  }
  for (const [name, hash] of Object.entries(target.files)) log(`ok ${hash}  ${name}`);
  log(`ok ${LICENSE.sha256}  ${LICENSE.name}`);
  log(`${outDir} matches the pinned Obscura ${VERSION} for ${target.key}`);
}

// ---------------------------------------------------------------- network

function httpError(status, url) {
  const err = new Error(`HTTP ${status} for ${url}`);
  err.status = status;
  err.retryable = status >= 500 || status === 429;
  return err;
}

async function withRetries(what, fn, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const retryable = err.retryable !== false && !(err.status >= 400 && err.status < 500 && err.status !== 429);
      if (i >= attempts || !retryable) throw err;
      log(`${what} failed (${err.message}); retrying (${i + 1}/${attempts})`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * i));
    }
  }
}

async function fetchBuffer(url, { headers = {}, maxBytes = MAX_SMALL_FILE, timeoutMs = 60000 } = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw httpError(res.status, url);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) {
    const err = new Error(`${url} is larger than expected (${buf.length} bytes)`);
    err.retryable = false;
    throw err;
  }
  return buf;
}

/** Stream a URL to a file, hashing as it goes and refusing more than maxBytes. */
async function downloadTo(url, file, { maxBytes, timeoutMs = 20 * 60 * 1000 }) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw httpError(res.status, url);
  const length = Number(res.headers.get('content-length'));
  if (length && length > maxBytes) {
    const err = new Error(`${url} is ${length} bytes, more than the pinned ${maxBytes}`);
    err.retryable = false;
    throw err;
  }
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const meter = new Transform({
    transform(chunk, _enc, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        const err = new Error(`${url} is more than the pinned ${maxBytes} bytes`);
        err.retryable = false;
        done(err);
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(file, { mode: 0o600 }));
  return { bytes, sha256: hash.digest('hex') };
}

async function releaseMetadata(version = VERSION) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const url = `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(version)}`;
  return JSON.parse((await withRetries('release lookup', () => fetchBuffer(url, { headers, maxBytes: 4 << 20 }))).toString('utf8'));
}

/**
 * Download the pinned release archive for the target, check it against the
 * pins (and the release's checksum file and API digest), and put the files
 * it needs in the output folder.
 */
async function download({ outDir = DEFAULT_OUT, platform = process.platform, arch = process.arch, force = false } = {}) {
  const target = selectTarget(platform, arch);
  if (!force && fs.existsSync(outDir) && (await checkOutputs(outDir, target)).length === 0) {
    log(`${outDir} already has the pinned Obscura ${VERSION} for ${target.key} (verified); nothing to do (--force downloads again)`);
    return { target, downloaded: false };
  }

  log(`fetching Obscura ${VERSION} for ${target.key}: ${target.asset} (${mb(target.size)})`);
  try {
    checkReleaseAsset(await releaseMetadata(), target);
    log(`GitHub API: ${target.asset} has the pinned size and digest`);
  } catch (err) {
    if (/Refusing/.test(err.message)) throw err;
    log(`GitHub API lookup skipped (${err.message}); relying on the pinned SHA-256 and ${SUMS_NAME}`);
  }

  const base = releaseBase();
  const sums = await withRetries(SUMS_NAME, () => fetchBuffer(`${base}/${SUMS_NAME}`));
  checkSums(sums.toString('utf8'), target);
  log(`${SUMS_NAME}: lists ${target.asset} with the pinned SHA-256`);

  fs.mkdirSync(outDir, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(outDir, '.download-'));
  try {
    const archive = path.join(tmp, target.asset);
    const got = await withRetries('download', () => downloadTo(`${base}/${target.asset}`, archive, { maxBytes: target.size }));
    verifySha256(got.sha256, target.sha256, target.asset);
    log(`downloaded ${target.asset} (${mb(got.bytes)}), sha256 ${got.sha256} matches the pin`);

    const wanted = Object.keys(target.files);
    const files = extractArchive(target.asset, fs.readFileSync(archive), wanted);
    for (const name of wanted) {
      if (!files.has(name)) throw new Error(`${target.asset} has no ${name}`);
      verifySha256(sha256(files.get(name)), target.files[name], `${name} from ${target.asset}`);
    }

    const license = await withRetries(LICENSE.name, () => fetchBuffer(licenseUrl(), { maxBytes: LICENSE.size }));
    verifySha256(sha256(license), LICENSE.sha256, `Obscura ${VERSION} ${LICENSE.name}`);

    removeOutputs(outDir);
    for (const name of wanted) {
      writeOutput(outDir, name, files.get(name), name === target.binary ? 0o755 : 0o644);
      log(`wrote ${path.join(outDir, name)} (${mb(files.get(name).length)}${name === target.binary ? ', mode 0755' : ''}), sha256 ${target.files[name]}`);
    }
    writeOutput(outDir, LICENSE.name, license, 0o644);
    log(`wrote ${path.join(outDir, LICENSE.name)} (Apache-2.0), sha256 ${LICENSE.sha256}`);
    log('electron-builder copies these into the packages as resources/obscura/');
    return { target, downloaded: true };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Print the pins for another release: download each pinned target's asset
 * of that tag into .tmp/, hash it and the files taken out of it, and cross-
 * check them with the release's SHA256SUMS and API digests. Nothing is run
 * and this script is not changed; paste the output over TARGETS and LICENSE.
 */
async function pin(tag) {
  if (!/^[\w.-]+$/.test(String(tag || ''))) throw new Error('--pin needs a release tag, for example v0.3.0');
  const release = await releaseMetadata(tag);
  const base = releaseBase(tag);
  let sums = null;
  try {
    sums = parseSha256Sums((await fetchBuffer(`${base}/${SUMS_NAME}`)).toString('utf8'));
  } catch (err) {
    log(`no ${SUMS_NAME} for ${tag} (${err.message})`);
  }
  const dir = path.join(ROOT, '.tmp', `obscura-pin-${tag}`);
  fs.mkdirSync(dir, { recursive: true });
  const out = {};
  for (const [key, current] of Object.entries(TARGETS)) {
    const asset = (release.assets || []).find((a) => a.name === current.asset);
    if (!asset) throw new Error(`${tag} has no ${current.asset} for ${key}`);
    const file = path.join(dir, asset.name);
    log(`downloading ${asset.name} (${mb(asset.size)}) into ${dir}`);
    const got = await withRetries('download', () => downloadTo(`${base}/${asset.name}`, file, { maxBytes: asset.size }));
    if (got.bytes !== asset.size) throw new Error(`${asset.name}: got ${got.bytes} bytes, the API says ${asset.size}`);
    if (asset.digest && asset.digest !== `sha256:${got.sha256}`) throw new Error(`${asset.name}: sha256 ${got.sha256}, the API says ${asset.digest}`);
    if (sums && sums.get(asset.name) !== got.sha256) throw new Error(`${asset.name}: sha256 ${got.sha256}, ${SUMS_NAME} says ${sums.get(asset.name)}`);
    const files = extractArchive(asset.name, fs.readFileSync(file), Object.keys(current.files));
    const hashes = {};
    for (const name of Object.keys(current.files)) {
      if (!files.has(name)) throw new Error(`${asset.name} has no ${name}`);
      hashes[name] = sha256(files.get(name));
    }
    out[key] = { asset: asset.name, size: asset.size, sha256: got.sha256, files: hashes };
  }
  const license = await fetchBuffer(licenseUrl(tag), { maxBytes: 64 * 1024 });
  console.log(`\nconst VERSION = '${tag}';\n`);
  const js = JSON.stringify(out, null, 2)
    .replace(/"([\w]+)":/g, '$1:')
    .replace(/"/g, "'")
    .replace(/([^\s{[,])(?=\n\s*[}\]])/g, '$1,');
  console.log(`const TARGETS = ${js};\n`);
  console.log(`const LICENSE = {\n  name: 'LICENSE',\n  size: ${license.length},\n  sha256: '${sha256(license)}',\n};`);
  log(`downloads kept in ${dir}; delete it when done`);
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const opts = { mode: 'download', platform: process.platform, arch: process.arch, outDir: DEFAULT_OUT, force: false };
  const valueOf = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline = null;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const take = () => {
      if (inline !== null) return inline;
      const v = valueOf(i, arg);
      i++;
      return v;
    };
    switch (arg) {
      case '--from': opts.mode = 'from'; opts.from = take(); break;
      case '--check': opts.mode = 'check'; break;
      case '--pin': opts.mode = 'pin'; opts.tag = take(); break;
      case '--platform': opts.platform = take(); break;
      case '--arch': opts.arch = take(); break;
      case '--out': opts.outDir = path.resolve(take()); break;
      case '--force': opts.force = true; break;
      case '--help': case '-h': opts.mode = 'help'; break;
      default: throw new Error(`unknown argument ${argv[i]} (see --help)`);
    }
  }
  return opts;
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.mode === 'help') {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 15).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  if (opts.mode === 'from') await copyFrom(opts.from, opts);
  else if (opts.mode === 'check') await check(opts);
  else if (opts.mode === 'pin') await pin(opts.tag);
  else await download(opts);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[obscura] error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  REPO,
  VERSION,
  TARGETS,
  LICENSE,
  OUTPUT_NAMES,
  binaryName,
  selectTarget,
  sha256,
  sha256File,
  verifySha256,
  parseSha256Sums,
  checkSums,
  checkReleaseAsset,
  extractTar,
  extractTarGz,
  extractZip,
  extractArchive,
  sniffBinary,
  checkBinaryTarget,
  findLicense,
  copyFrom,
  checkOutputs,
  check,
  download,
  parseArgs,
  main,
};
