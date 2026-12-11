'use strict';

// Session preload (main.js registers it on every browsing session), run in
// every frame before the page's own scripts. Removes the Battery Status API
// (navigator.getBattery): Chromium gates it behind no permission, and a
// laptop's exact charge level and charging times help sites tell visitors
// apart. Firefox and Safari don't have the API, so sites already cope
// without it. It runs on biclutch:// pages too, where it changes nothing.
//
// Preloads don't run in an iframe a script makes without loading a page
// (about:blank), so such a frame still has the API. Patching the iframe
// getters would leave a non-native getter on every page for a gap that
// window.frames[i] reopens, so it is left (docs/packaging.md, "Privacy
// defaults").

const { contextBridge, webFrame } = require('electron');

function hideBattery() {
  try { delete Navigator.prototype.getBattery; } catch { /* already gone */ }
}

try {
  contextBridge.executeInMainWorld({ func: hideBattery });
} catch {
  webFrame.executeJavaScript(`(${hideBattery})()`).catch(() => { });
}
