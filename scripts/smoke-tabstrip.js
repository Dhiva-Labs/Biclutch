'use strict';

// Smoke tests for the mouse wheel over the tab strip (scripts/smoke-run.js).
// Wheel events are sent to the chrome view the way the OS delivers them.

module.exports = async function tabstripSmoke(ctx, { t, settle, waitLoad }) {
  const wheel = (wc, deltaY) => wc.sendInputEvent({ type: 'mouseWheel', x: 300, y: 20, deltaX: 0, deltaY, canScroll: true });
  const js = (wc, code) => wc.executeJavaScript(code);

  await t('tab strip: the wheel scrolls an overflowing strip', async () => {
    const win = ctx.wm.create({ urls: Array.from({ length: 25 }, () => 'biclutch://home') });
    try {
      const wc = win.chromeView.webContents;
      await waitLoad(wc);
      await settle(600);
      const over = await js(wc, 'document.getElementById("tabs").scrollWidth > document.getElementById("tabs").clientWidth');
      if (!over) throw new Error('25 tabs did not overflow the strip');
      const before = await js(wc, 'document.getElementById("tabs").scrollLeft');
      for (let i = 0; i < 3; i++) { wheel(wc, -120); await settle(120); }
      await settle(500);
      const after = await js(wc, 'document.getElementById("tabs").scrollLeft');
      if (!(after > before)) throw new Error(`scrollLeft did not move: ${before} -> ${after}`);
      const arrows = await js(wc, '!document.getElementById("tabs-left").hidden && !document.getElementById("tabs-right").hidden');
      if (!arrows) throw new Error('scroll arrows not shown on an overflowing strip');
    } finally {
      win.win.close();
    }
  });

  await t('tab strip: the wheel switches tabs when they all fit', async () => {
    const win = ctx.wm.create({ urls: ['biclutch://home', 'biclutch://home', 'biclutch://home'] });
    try {
      const wc = win.chromeView.webContents;
      await waitLoad(wc);
      await settle(600);
      const first = win.tabs.activeId;
      wheel(wc, -120);
      await settle(400);
      if (win.tabs.activeId === first) throw new Error('active tab did not change');
      const idx = win.tabs.tabs.findIndex((x) => x.id === win.tabs.activeId);
      if (idx !== 1) throw new Error('expected the next tab, got index ' + idx);
      wheel(wc, 120);
      await settle(400);
      if (win.tabs.activeId !== first) throw new Error('wheel the other way did not go back');
    } finally {
      win.win.close();
    }
  });

  await t('tab strip: no leftover overlay covers the page', async () => {
    const win = ctx.wm.focused();
    await settle(2600); // longer than a toast
    if (win.overlayHeight !== 0) throw new Error('overlay height stuck at ' + win.overlayHeight);
  });
};
