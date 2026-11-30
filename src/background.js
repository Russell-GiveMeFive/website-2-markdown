/* clipmd — MV3 service worker.
 *
 * The only supported entry point is the global test hook:
 *
 *     globalThis.__clipmd = async (tabId) => string
 *
 * It must be installed synchronously at the top level so that it survives the
 * service worker being reaped and restarted.  All the actual DOM work lives in
 * content.js (injected with chrome.scripting), which also writes the clipboard
 * from inside the page so that navigator.clipboard.readText() matches.
 */

importScripts('content.js');

async function injectAndConvert(tabId) {
  const frames = await chrome.scripting.executeScript({
    target: { tabId: tabId, allFrames: false },
    func: globalThis.clipmdConvert,
  });
  const first = frames && frames[0];
  return first ? first.result : undefined;
}

globalThis.__clipmd = async function __clipmd(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) {
    throw new Error('clipmd: invalid tabId ' + String(tabId));
  }
  const md = await injectAndConvert(tabId);
  if (typeof md !== 'string') {
    throw new Error('clipmd: conversion returned ' + typeof md);
  }
  return md;
};

/* Product path: toolbar button converts the active tab and copies it. */
if (chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener(async (tab) => {
    if (!tab || typeof tab.id !== 'number') return;
    try {
      await globalThis.__clipmd(tab.id);
    } catch (err) {
      console.warn('clipmd:', err);
    }
  });
}
