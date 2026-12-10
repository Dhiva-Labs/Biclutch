'use strict';

// Biclutch — main process entry.

const path = require('path');
const fs = require('fs');
const { app } = require('electron');

const argv = process.argv.slice(app.isPackaged ? 1 : 2);
const SMOKE = argv.includes('--smoke');
const profileArg = argv.find((a) => a.startsWith('--profile-dir='));
if (profileArg) {
  app.setPath('userData', path.resolve(profileArg.split('=').slice(1).join('=')));
}

// Chromium's display-less platform (Linux). The bridge opens no window, so
// with it the bridge also starts where there is no display at all, such as an
// SSH session. Only the process's own command line selects the platform:
// app.commandLine.appendSwitch in runMcpStdio() runs after Chromium has
// picked one, so stdioCommand() puts the switch in the command itself.
const HEADLESS_SWITCH = '--ozone-platform=headless';

function extractUrls(args) {
  return args.filter((a) => /^(https?|biclutch):\/\//i.test(a) || (a.endsWith('.html') && fs.existsSync(a)));
}

if (process.argv.includes('--mcp-stdio')) {
  runMcpStdio();
} else {
  require('./pages').registerScheme();
  if (!SMOKE && !app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    boot();
  }
}

/**
 * `biclutch --mcp-stdio`: the stdio MCP bridge for Claude Desktop and other
 * stdio clients (docs/assistant.md). It forwards to the running browser's MCP
 * endpoint and never opens a window, takes the single-instance lock or
 * registers schemes. stdout carries only JSON-RPC; diagnostics go to stderr.
 */
function runMcpStdio() {
  // A command typed by hand, without the switch: where there is no usable
  // display Chromium exits before any JSON is written ("Missing X server or
  // $DISPLAY"). DISPLAY or WAYLAND_DISPLAY can be set and still unusable (a
  // tmux session attached over SSH, ssh -X with no X server), and the bridge
  // never needs a display, so the environment isn't consulted: run once more
  // with the switch, on this process's stdin, stdout and stderr. (Electron
  // writes the platform it picked into app.commandLine, so only process.argv
  // tells whether the command chose one.)
  if (process.platform === 'linux' && !process.argv.some((a) => /^--?ozone-platform=/.test(a))) {
    const { spawnSync } = require('child_process');
    const res = spawnSync(process.execPath, [...process.argv.slice(1), HEADLESS_SWITCH], { stdio: 'inherit' });
    if (res.error) {
      try { process.stderr.write(`[biclutch --mcp-stdio] ${res.error.message}\n`); } catch { /* stderr closed */ }
    }
    app.exit(typeof res.status === 'number' ? res.status : 1);
    return;
  }
  // stdout carries only JSON-RPC: anything a module logs goes to stderr.
  const { Console } = require('console');
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  app.disableHardwareAcceleration();
  const profileDir = app.getPath('userData');
  const settingsFile = path.join(profileDir, 'settings.json');
  // Chromium keeps "Local State" and crash reports in userData, and the
  // browser may be running on that folder right now: this process writes its
  // own in a subfolder the browser never uses and only ever reads
  // settings.json. It stays inside the person's own profile, not the shared
  // temp folder, where another user could create the folder first.
  const scratchDir = path.join(profileDir, 'mcp-stdio');
  try {
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  } catch { /* Chromium creates it, or reports why it can't */ }
  app.setPath('userData', scratchDir);
  const { runStdioBridge } = require('./agent/stdio-bridge');
  // Pipe writes finish asynchronously: exit once the last reply is out.
  const exitAfterFlush = (code) => {
    const timer = setTimeout(() => app.exit(code), 2000);
    try {
      process.stdout.write('', () => { clearTimeout(timer); app.exit(code); });
    } catch {
      clearTimeout(timer);
      app.exit(code);
    }
  };
  runStdioBridge({
    settingsFile,
    input: process.stdin,
    output: process.stdout,
    errorLog: process.stderr,
  }).then(() => exitAfterFlush(0), (err) => {
    try { process.stderr.write(`[biclutch --mcp-stdio] ${(err && err.stack) || err}\n`); } catch { /* stderr closed */ }
    exitAfterFlush(1);
  });
}

/** How Claude Desktop and Claude Code start this install's stdio bridge. */
function stdioCommand() {
  const args = app.isPackaged ? ['--mcp-stdio'] : [app.getAppPath(), '--mcp-stdio'];
  // The bridge has to read the same settings.json (port and token) as this profile.
  if (profileArg) args.push(`--profile-dir=${app.getPath('userData')}`);
  // The bridge starts Chromium too. Where its sandbox can't start (Linux
  // without a SUID chrome-sandbox and with user namespaces restricted, as on
  // Ubuntu 24.04), the browser has to run with --no-sandbox, and so does the
  // bridge, or it aborts before writing any JSON. It opens no web content.
  if (app.commandLine.hasSwitch('no-sandbox')) args.push('--no-sandbox');
  if (process.platform === 'linux') args.push(HEADLESS_SWITCH);
  return { command: stableCommand(), args };
}

// SNAP and APPIMAGE are inherited by every program started from a snap or an
// AppImage (an editor's terminal, say): they describe this install only when
// this executable lives in that snap or AppImage mount. Compare resolved
// paths: process.execPath comes from /proc/self/exe, while the AppImage
// runtime builds APPDIR from TMPDIR as given (a symlink, or "/tmp/" giving
// "/tmp//.mount_...").
function realPath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** True when this executable lives inside `dir` (an absolute path). */
function execInside(dir) {
  return !!dir && path.isAbsolute(dir)
    && realPath(process.execPath).startsWith(`${realPath(dir).replace(/\/+$/, '')}/`);
}

/** True when this Biclutch is the snap's own (a snap has its own home folder). */
function runningInSnap() {
  return process.platform === 'linux' && execInside(process.env.SNAP);
}

/** The executable path that keeps working after Biclutch updates. */
function stableCommand() {
  if (!app.isPackaged || process.platform !== 'linux') return process.execPath;
  // A snap runs from a folder named after its revision; /snap/bin has the
  // command that starts the installed revision.
  if (execInside(process.env.SNAP)) {
    const instance = process.env.SNAP_INSTANCE_NAME;
    return `/snap/bin/${/^biclutch(_[a-z0-9]{1,10})?$/.test(instance || '') ? instance : 'biclutch'}`;
  }
  // An AppImage runs from a mount point that changes every launch; the
  // AppImage file itself is the stable command. The AppImage runtime always
  // sets APPDIR to that mount point.
  const appImage = process.env.APPIMAGE;
  if (appImage && path.isAbsolute(appImage) && fs.existsSync(appImage)
    && execInside(process.env.APPDIR)) return appImage;
  return process.execPath;
}

function boot() {
  const { session, nativeTheme } = require('electron');
  const pages = require('./pages');
  const doh = require('./doh');
  const reader = require('./reader');
  const { product } = require('./product');
  const { createStores } = require('./state');
  const { AdBlocker } = require('./adblock');
  const { DownloadManager } = require('./downloads');
  const { WindowManager } = require('./windows');
  const { buildMenus } = require('./menus');
  const { registerIpc } = require('./ipc');
  const { AgentBridge } = require('./agent/bridge');
  const { AssistantHost } = require('./agent/panel/host');

  const ctx = {};
  ctx.stdioCommand = stdioCommand;
  ctx.runningInSnap = runningInSnap;

  app.on('second-instance', (event, argv2) => {
    const w = ctx.wm && ctx.wm.focused();
    if (!w) return;
    const urls = extractUrls(argv2.slice(1));
    for (const u of urls) w.tabs.create(u);
    if (w.win.isMinimized()) w.win.restore();
    w.win.focus();
  });

  app.on('web-contents-created', (event, wc) => {
    wc.on('will-attach-webview', (e) => e.preventDefault());
  });

  app.whenReady().then(() => {
    const stores = createStores(app.getPath('userData'));
    ctx.stores = stores;

    nativeTheme.themeSource = stores.settings.get().theme === 'light' ? 'light'
      : stores.settings.get().theme === 'dark' ? 'dark' : 'system';

    // Chromium-like UA (sites break on the default Electron token), with the
    // platform token Chrome itself sends so sites do not serve Linux content
    // to Windows and macOS users.
    const platformToken = process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64'
      : process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7'
        : 'X11; Linux x86_64';
    const ua = `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;
    app.userAgentFallback = ua;

    doh.apply(app, stores.settings.get().doh);

    const blocker = new AdBlocker(stores.settings);
    blocker.totalBlocked = stores.stats.get().blockedTotal || 0;
    setInterval(() => saveStats(ctx), 60_000).unref();
    // The engine is bundled inside the app (app.asar in packaged builds);
    // Electron's fs reads transparently through the asar archive.
    const enginePath = path.join(__dirname, '..', '..', 'build', 'adblock-engine.bin');
    if (fs.existsSync(enginePath)) blocker.load(enginePath);
    else console.warn('[adblock] engine not found at', enginePath, '- run: npm run build:engine');
    ctx.blocker = blocker;

    const dl = new DownloadManager(stores.downloads, stores.settings);
    ctx.dl = dl;

    ctx.product = product;
    ctx.doh = doh;
    ctx.reader = reader;

    ctx.iconPath = path.join(__dirname, '..', '..', 'build', 'icons', '512x512.png');
    ctx.darkTheme = () => nativeTheme.shouldUseDarkColors;

    const blockSyncAt = new Map();
    blocker.onBlocked = (wcId) => {
      if (!ctx.wm) return;
      for (const w of ctx.wm.windows) {
        const tab = w.tabs.byWebContentsId(wcId);
        if (!tab) continue;
        tab.blocked++;
        const now = Date.now();
        if (now - (blockSyncAt.get(wcId) || 0) > 400) {
          blockSyncAt.set(wcId, now);
          w.tabs.sync(tab);
        }
        return;
      }
    };

    ctx.prepareSession = (ses, { incognito = false } = {}) => {
      ses.setUserAgent(ua);
      pages.attach(ses);
      blocker.attach(ses);
      dl.attach(ses);

      ses.setPermissionRequestHandler((wc, permission, callback, details) => {
        const autoAllow = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'mediaKeySystem']);
        if (autoAllow.has(permission)) return callback(true);
        const promptable = new Set(['media', 'geolocation', 'notifications', 'midi', 'midiSysex']);
        if (!promptable.has(permission)) return callback(false);
        if (incognito && permission === 'notifications') return callback(false);

        let origin = '';
        try { origin = new URL(details.requestingUrl || wc.getURL()).origin; } catch { /* ignore */ }
        const s = ctx.stores.settings.get();
        const saved = origin && s.sitePermissions[origin] && s.sitePermissions[origin][permission];
        if (saved === 'allow') return callback(true);
        if (saved === 'deny') return callback(false);

        const { dialog } = require('electron');
        const w = ctx.wm && ctx.wm.focused();
        const labels = { media: 'use your camera/microphone', geolocation: 'know your location', notifications: 'show notifications', midi: 'use MIDI devices', midiSysex: 'use MIDI devices' };
        dialog.showMessageBox(w ? w.win : undefined, {
          type: 'question',
          buttons: ['Block', 'Allow'],
          defaultId: 0,
          cancelId: 0,
          message: `${origin || 'This site'} wants to ${labels[permission] || permission}`,
        }).then(({ response }) => {
          const allow = response === 1;
          if (origin && !incognito) {
            const perms = ctx.stores.settings.get().sitePermissions;
            perms[origin] = perms[origin] || {};
            perms[origin][permission] = allow ? 'allow' : 'deny';
            ctx.stores.settings.set({ sitePermissions: perms });
          }
          callback(allow);
        }).catch(() => callback(false));
      });
    };

    ctx.prepareSession(session.defaultSession, {});
    // Background tabs copy the site's sign-in from the default session (never
    // a private window's) and give the engine the same user agent.
    ctx.defaultSession = session.defaultSession;
    ctx.userAgent = ua;

    const wm = new WindowManager(ctx);
    ctx.wm = wm;

    const menus = buildMenus(ctx);
    ctx.menus = menus;

    ctx.agents = new AgentBridge(ctx);
    ctx.assistant = new AssistantHost(ctx);

    dl.onChange = (summary) => wm.broadcast('downloads:badge', summary);

    registerIpc(ctx);

    const initialUrls = extractUrls(argv);
    if (SMOKE) {
      Promise.resolve()
        .then(() => require(path.join(__dirname, '..', '..', 'scripts', 'smoke-run.js'))(ctx))
        .then((code) => { flushAll(ctx); app.exit(code); })
        .catch((err) => { console.error('[smoke] fatal:', err); app.exit(2); });
    } else {
      ctx.agents.applyMode();
      if (stores.settings.get().mode == null) {
        // Not chosen yet: the person picks "Just browse" or "Browse with
        // agents". Tabs from earlier launches come back too, or closing this
        // window would overwrite them in session.json.
        if (wm.hasSavedSession()) {
          wm.restore();
          wm.focused().tabs.openOrActivate('biclutch://welcome');
        } else {
          wm.create({ urls: ['biclutch://welcome'] });
        }
      } else {
        wm.restore();
      }
      const w = wm.focused();
      if (w && initialUrls.length) for (const u of initialUrls) w.tabs.create(u);
    }
  });

  app.on('window-all-closed', () => {
    flushAll(ctx);
    app.quit();
  });

  app.on('before-quit', () => {
    flushAll(ctx);
    // Background tabs close and the Obscura engine stops (a process exit
    // hook kills it anyway if Biclutch exits first).
    if (ctx.agents) ctx.agents.shutdownBackground('quit').catch(() => { });
  });
}

function saveStats(ctx) {
  if (!ctx.stores || !ctx.blocker) return;
  if (ctx.stores.stats.get().blockedTotal !== ctx.blocker.totalBlocked) {
    ctx.stores.stats.set({ blockedTotal: ctx.blocker.totalBlocked });
  }
}

function flushAll(ctx) {
  try {
    if (!ctx.stores) return;
    saveStats(ctx);
    ctx.stores.stats.flush();
    ctx.stores.settings.flush();
    ctx.stores.history.flush();
    ctx.stores.bookmarks.flush();
    ctx.stores.session.flush();
    ctx.dl.flush();
  } catch { /* shutting down */ }
}
