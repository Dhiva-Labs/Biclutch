'use strict';

// Page scrolling checks (scripts/smoke-run.js). A person's mouse wheel over the
// page reaches the page only if no other view covers it: the transparent
// chrome view must be exactly as tall as the toolbar (plus the agent bar)
// once overlays close, and the assistant panel must sit beside the page, not
// over it. These bounds checks, plus a wheel event the page itself handles,
// stand in for OS-level input (xdotool's synthetic events do not reach X11
// windows under a GNOME Wayland session).

const http = require('http');

const LONG_PAGE = '<!doctype html><meta charset="utf-8"><title>Long page</title>'
  + '<body style="margin:0">' + Array.from({ length: 300 }, (_, i) => `<p style="height:40px;margin:0">Line ${i}</p>`).join('') + '</body>';

module.exports = async function pageScrollSmoke(ctx, { t, settle, waitLoad }) {
  const site = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(LONG_PAGE);
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${site.address().port}/`;

  const win = ctx.wm.create({ urls: [url] });
  const tab = win.tabs.active;
  const scrollY = () => tab.wc.executeJavaScript('window.scrollY');
  const wheelPage = () => tab.wc.sendInputEvent({ type: 'mouseWheel', x: 300, y: 200, deltaX: 0, deltaY: -240, canScroll: true });

  // The page area (the active tab's bounds) must be free of the chrome view
  // and the panel view.
  const assertUnobstructed = (label) => {
    const chrome = win.chromeView.getBounds();
    const page = tab.view.getBounds();
    if (chrome.y + chrome.height > page.y) {
      throw new Error(`${label}: chrome view (${chrome.height}px tall) covers the page, which starts at y=${page.y}`);
    }
    if (win.panelOpen && win.panelView) {
      const panel = win.panelView.getBounds();
      if (panel.x < page.x + page.width) throw new Error(`${label}: panel at x=${panel.x} overlaps the page ending at x=${page.x + page.width}`);
    }
  };

  try {
    await settle(400);
    await waitLoad(tab.wc);
    await settle(500);

    await t('page scroll: the page scrolls with the mouse wheel', async () => {
      assertUnobstructed('idle');
      const before = await scrollY();
      wheelPage();
      await settle(600);
      const after = await scrollY();
      if (!(after > before)) throw new Error(`page did not scroll: ${before} -> ${after}`);
    });

    await t('page scroll: nothing covers the page after a toast, the agent bar and the panel', async () => {
      const prevMode = ctx.stores.settings.get().mode;
      ctx.stores.settings.set({ mode: 'agents' });
      await ctx.agents.applyMode();
      try {
        ctx.agents.share(tab, win); // toast + 30 px agent bar
        await settle(2800); // let the toast close
        assertUnobstructed('agent bar');
        win.togglePanel(true);
        await settle(700);
        assertUnobstructed('panel open');
        win.togglePanel(false);
        await settle(500);
        assertUnobstructed('panel closed');
        await tab.wc.executeJavaScript('window.scrollTo(0, 0)');
        await settle(200);
        wheelPage();
        await settle(600);
        if (!((await scrollY()) > 0)) throw new Error('page did not scroll with the agent bar showing');
      } finally {
        if (win.panelOpen) win.togglePanel(false);
        ctx.agents.takeBack(tab, 'person');
        ctx.stores.settings.set({ mode: prevMode });
        await ctx.agents.applyMode();
      }
    });
  } finally {
    win.win.close();
    site.close();
  }
};
