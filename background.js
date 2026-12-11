// Tab Grid service worker.
//
// Chrome can only screenshot the *visible* tab of a window
// (chrome.tabs.captureVisibleTab), so thumbnails are captured opportunistically:
// whenever a tab becomes active, finishes loading while active, its window gains
// focus, and on a periodic refresh. Thumbnails are downscaled and stored in
// chrome.storage.local under "thumb:<tabId>", which the grid page listens to.

import * as history from './history.js';

const GRID_URL = chrome.runtime.getURL('grid.html');
const THUMB_WIDTH = 480;
const THUMB_QUALITY = 0.7;
// Chrome allows at most 2 captureVisibleTab calls per second.
const MIN_CAPTURE_INTERVAL_MS = 550;
const REFRESH_ALARM = 'refresh-thumbs';

const thumbKey = (tabId) => `thumb:${tabId}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Resolve with `fallback` if `promise` hasn't settled within `ms`. Some Chrome
// calls (notably captureVisibleTab on a window that isn't on screen) can stall,
// and nothing that awaits them should be able to wedge the extension.
const withTimeout = (promise, ms, fallback) =>
  Promise.race([promise, sleep(ms).then(() => fallback)]);

let bulkCapturing = false;

function isCapturable(url) {
  if (!url) return false;
  if (url.startsWith(GRID_URL)) return false;
  if (!/^(https?|file|ftp):/i.test(url)) return false;
  // The Chrome Web Store blocks extension access.
  if (/^https:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(url)) return false;
  return true;
}

// ---------- Capture queue (serialised + rate limited) ----------

let queue = Promise.resolve();
let lastCaptureAt = 0;
const pending = new Set();

function enqueueCapture(tabId, { delay = 0 } = {}) {
  if (pending.has(tabId)) return queue;
  pending.add(tabId);
  queue = queue
    .then(async () => {
      if (delay) await sleep(delay);
      pending.delete(tabId);
      await captureTab(tabId);
    })
    .catch(() => pending.delete(tabId));
  return queue;
}

async function captureTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !tab.active || tab.discarded || !isCapturable(tab.url)) return false;

  const win = await chrome.windows.get(tab.windowId).catch(() => null);
  if (!win || win.state === 'minimized' || win.type !== 'normal') return false;

  const wait = lastCaptureAt + MIN_CAPTURE_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCaptureAt = Date.now();

  let dataUrl;
  try {
    dataUrl = await withTimeout(
      chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 80 }),
      2000,
      null
    );
    if (!dataUrl) return false;
  } catch {
    return false; // e.g. page not capturable, devtools focused, window hidden
  }

  // The user may have switched tabs while we were capturing.
  const after = await chrome.tabs.get(tabId).catch(() => null);
  if (!after || !after.active) return false;

  const thumb = await downscale(dataUrl).catch(() => dataUrl);
  await chrome.storage.local.set({
    [thumbKey(tabId)]: { url: after.url, dataUrl: thumb, ts: Date.now() },
  });
  return true;
}

async function downscale(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, THUMB_WIDTH / bitmap.width);
  const w = Math.round(bitmap.width * scale);
  const h = Math.round(bitmap.height * scale);
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: THUMB_QUALITY });
  return blobToDataUrl(out);
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return `data:${blob.type};base64,${btoa(binary)}`;
}

async function captureActiveTabs() {
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true });
  for (const win of wins) {
    if (win.state === 'minimized') continue;
    const active = win.tabs.find((t) => t.active);
    if (active) enqueueCapture(active.id);
  }
  return queue;
}

// ---------- Bulk capture ("Capture missing" button) ----------

async function captureAll({ onlyMissing = true, onProgress } = {}) {
  if (bulkCapturing) return;
  bulkCapturing = true;
  const [gridTab] = await chrome.tabs.query({ url: GRID_URL, currentWindow: true });
  const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true });
  const stored = await chrome.storage.local.get(null);

  const work = [];
  const restore = [];
  for (const win of wins) {
    if (win.state === 'minimized') continue;
    const active = win.tabs.find((t) => t.active);
    if (active) restore.push(active.id);
    for (const t of win.tabs) {
      if (t.discarded || !isCapturable(t.url)) continue;
      if (onlyMissing && stored[thumbKey(t.id)]) continue;
      work.push(t);
    }
  }

  try {
    for (let i = 0; i < work.length; i++) {
      const t = work[i];
      onProgress?.(i, work.length);
      try {
        await chrome.tabs.update(t.id, { active: true });
        await sleep(350); // let it paint
        await captureTab(t.id);
      } catch {
        /* tab may have closed */
      }
    }
  } finally {
    for (const id of restore) await chrome.tabs.update(id, { active: true }).catch(() => {});
    if (gridTab) {
      await chrome.tabs.update(gridTab.id, { active: true }).catch(() => {});
      await chrome.windows.update(gridTab.windowId, { focused: true }).catch(() => {});
    }
    bulkCapturing = false;
    onProgress?.(work.length, work.length);
  }
}

// ---------- Housekeeping ----------

// Tab ids change across browser restarts, so re-key stored thumbnails by URL
// and drop anything that no longer matches an open tab.
async function reconcile() {
  const tabs = await chrome.tabs.query({});
  const stored = await chrome.storage.local.get(null);
  const liveIds = new Set(tabs.map((t) => t.id));

  const orphans = new Map(); // url -> entry
  const toRemove = [];
  for (const [key, entry] of Object.entries(stored)) {
    if (!key.startsWith('thumb:')) continue;
    const id = Number(key.slice(6));
    if (!liveIds.has(id)) {
      toRemove.push(key);
      if (entry?.url) orphans.set(entry.url, entry);
    }
  }

  const toSet = {};
  for (const t of tabs) {
    if (stored[thumbKey(t.id)] && !toRemove.includes(thumbKey(t.id))) continue;
    const match = orphans.get(t.url);
    if (match) {
      toSet[thumbKey(t.id)] = match;
      orphans.delete(t.url);
    }
  }

  if (Object.keys(toSet).length) await chrome.storage.local.set(toSet);
  const removeKeys = toRemove.filter((k) => !(k in toSet));
  if (removeKeys.length) await chrome.storage.local.remove(removeKeys);
}

async function ensureAlarm() {
  const existing = await chrome.alarms.get(REFRESH_ALARM);
  if (!existing) chrome.alarms.create(REFRESH_ALARM, { periodInMinutes: 0.5 });
}

// ---------- Opening the grid ----------

// The button toggles: if the grid is the tab you're looking at, close it and
// go back to the tab you came from; otherwise open (or focus) the grid.
async function toggleGrid(clickedTab) {
  // Prefer the tab Chrome says the button was clicked on; fall back to a query
  // (e.g. when invoked via the keyboard shortcut without a tab).
  const current =
    clickedTab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  const gridTabs = await chrome.tabs.query({ url: GRID_URL });
  const onGrid =
    !!current && (current.url?.startsWith(GRID_URL) || gridTabs.some((t) => t.id === current.id));
  if (onGrid) {
    await closeGrid(current);
  } else {
    await openGrid(current);
  }
}

async function closeGrid(gridTab) {
  const { returnTabId } = await chrome.storage.session.get('returnTabId');
  if (returnTabId != null) {
    const back = await chrome.tabs.get(returnTabId).catch(() => null);
    // Only go back if it's in the grid's own window; jumping to another window
    // after you've deliberately switched back to this one is disorienting.
    if (back && back.windowId === gridTab.windowId) {
      await chrome.tabs.update(back.id, { active: true }).catch(() => {});
    }
  }
  await chrome.tabs.remove(gridTab.id).catch(() => {});
}

async function openGrid(current) {
  // Remember where we came from so a second click can return there, and grab
  // a fresh shot of what the user was just looking at.
  if (current) {
    await chrome.storage.session.set({ returnTabId: current.id });
    // Don't let a slow or queued-up screenshot hold up opening the grid.
    await withTimeout(enqueueCapture(current.id), 1500);
  }

  const existing = await chrome.tabs.query({ url: GRID_URL });
  const inWindow = existing.find((t) => current && t.windowId === current.windowId) || existing[0];
  // Safety net: there should only ever be one grid tab.
  const extras = existing.filter((t) => t.id !== inWindow?.id).map((t) => t.id);
  if (extras.length) await chrome.tabs.remove(extras).catch(() => {});
  // The grid always lives as the rightmost tab (index -1 = end of the window).
  if (inWindow) {
    await chrome.tabs.move(inWindow.id, { index: -1 }).catch(() => {});
    await chrome.tabs.update(inWindow.id, { active: true });
    await chrome.windows.update(inWindow.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: GRID_URL, windowId: current?.windowId, index: 9999 });
  }
}

// ---------- Event wiring ----------

// Run toggles one at a time. Opening waits for a screenshot first, so without
// this, rapid clicks would each see "no grid yet" and open duplicate tabs.
let toggleChain = Promise.resolve();
function queueToggle(tab) {
  // Clicking while looking at the grid always closes it straight away, even if
  // an earlier click is still being processed.
  if (tab?.url?.startsWith(GRID_URL)) {
    return closeGrid(tab).catch((e) => console.error('Tab Grid close failed', e));
  }
  const step = toggleChain.then(async () => {
    // A queued click's tab info may be stale (e.g. it was the grid we just
    // closed), so re-read the active tab in that window.
    const fresh = tab
      ? (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0]
      : undefined;
    await toggleGrid(fresh);
  });
  // Never let one stuck step block every later click.
  toggleChain = withTimeout(step, 5000).catch((e) => console.error('Tab Grid toggle failed', e));
  return toggleChain;
}

chrome.action.onClicked.addListener((tab) => {
  animateIcon(tab?.url?.startsWith(GRID_URL) ? -1 : 1);
  queueToggle(tab);
});

// ---------- Toolbar icon animation ----------
//
// Redraws the icon (same design as icons/*.png) frame by frame with
// chrome.action.setIcon: the 2x2 tiles spin a quarter turn and pulse inward.
// direction 1 = clockwise (opening), -1 = anticlockwise (closing).

const ICON_BG = '#2f6feb';
const ICON_TILE = '#ffffff';
const ANIM_MS = 360;
const ANIM_FRAMES = 14;
const STATIC_ICON = { 16: 'icons/icon16.png', 32: 'icons/icon32.png' };
let animToken = 0;

function drawIconFrame(size, p, direction) {
  const canvas = new OffscreenCanvas(size, size);
  const ctx = canvas.getContext('2d');
  const s = size;

  ctx.fillStyle = ICON_BG;
  ctx.beginPath();
  ctx.roundRect(0, 0, s, s, s * 0.22);
  ctx.fill();

  // Ease-in-out spin, with tiles shrinking towards the middle of the motion.
  const eased = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2;
  const pulse = 1 - 0.3 * Math.sin(Math.PI * p);
  const pad = s * 0.2;
  const gap = s * 0.08;
  const tile = (s - 2 * pad - gap) / 2;

  ctx.save();
  ctx.translate(s / 2, s / 2);
  ctx.rotate(direction * eased * (Math.PI / 2));
  ctx.fillStyle = ICON_TILE;
  for (const [cx, cy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const center = (tile + gap) / 2;
    const t = tile * pulse;
    ctx.beginPath();
    ctx.roundRect(cx * center - t / 2, cy * center - t / 2, t, t, t * 0.22);
    ctx.fill();
  }
  ctx.restore();
  return ctx.getImageData(0, 0, s, s);
}

async function animateIcon(direction) {
  const token = ++animToken;
  try {
    for (let i = 1; i <= ANIM_FRAMES; i++) {
      if (token !== animToken) return; // a newer click took over
      const p = i / ANIM_FRAMES;
      await chrome.action.setIcon({
        imageData: { 16: drawIconFrame(16, p, direction), 32: drawIconFrame(32, p, direction) },
      });
      await sleep(ANIM_MS / ANIM_FRAMES);
    }
  } catch (e) {
    console.debug('Icon animation skipped', e);
  } finally {
    if (token === animToken) chrome.action.setIcon({ path: STATIC_ICON }).catch(() => {});
  }
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  if (!bulkCapturing) enqueueCapture(tabId, { delay: 300 });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (bulkCapturing) return;
  if (changeInfo.status === 'complete' && tab.active) enqueueCapture(tabId, { delay: 500 });
});

// When a tab closes, keep its thumbnail (keyed by URL) for the grid's
// "Recently closed" row, then drop the per-tab entry.
const CLOSED_THUMBS_KEY = 'closedThumbs';
const CLOSED_THUMBS_MAX = 40;
let closedThumbsOp = Promise.resolve();

chrome.tabs.onRemoved.addListener((tabId) => {
  closedThumbsOp = closedThumbsOp
    .then(async () => {
      const key = thumbKey(tabId);
      const got = await chrome.storage.local.get([key, CLOSED_THUMBS_KEY]);
      const entry = got[key];
      if (entry?.url && entry.dataUrl && !entry.url.startsWith(GRID_URL)) {
        const list = (got[CLOSED_THUMBS_KEY] ?? []).filter((t) => t.url !== entry.url);
        list.unshift({ url: entry.url, dataUrl: entry.dataUrl, ts: Date.now() });
        await chrome.storage.local.set({ [CLOSED_THUMBS_KEY]: list.slice(0, CLOSED_THUMBS_MAX) });
      }
      await chrome.storage.local.remove(key);
    })
    .catch((e) => console.error('Saving closed thumbnail failed', e));
});

chrome.tabs.onReplaced.addListener(async (addedId, removedId) => {
  const old = await chrome.storage.local.get(thumbKey(removedId));
  const entry = old[thumbKey(removedId)];
  if (entry) {
    await chrome.storage.local.set({ [thumbKey(addedId)]: entry });
    await chrome.storage.local.remove(thumbKey(removedId));
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (bulkCapturing || windowId === chrome.windows.WINDOW_ID_NONE) return;
  const [active] = await chrome.tabs.query({ active: true, windowId });
  if (active) enqueueCapture(active.id, { delay: 300 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== REFRESH_ALARM) return;
  if (!bulkCapturing) captureActiveTabs();
  maybePruneHistory();
});

// ---------- Closed-tab history (90 days, searchable from the grid) ----------
//
// Chrome's recently-closed list (chrome.sessions) only holds the last 25
// entries, so whenever it changes we copy anything new into our own log
// (history.js), with a small thumbnail saved when the tab closed.

const LOG_STATE_KEY = 'closedLogState'; // { mark: newest lastModified logged (s), keys: [...] }
const HISTORY_THUMB_WIDTH = 240;
let logOp = Promise.resolve();
let lastPrune = 0;

function loggable(url) {
  if (!url || url.startsWith(GRID_URL)) return false;
  return !/^(chrome:\/\/newtab|about:blank|chrome-search:)/i.test(url);
}

function logRecentlyClosed() {
  logOp = logOp
    .then(async () => {
      await sleep(600); // let onRemoved save the closing tab's thumbnail first
      const [recent, stored] = await Promise.all([
        chrome.sessions.getRecentlyClosed({ maxResults: 25 }),
        chrome.storage.local.get([LOG_STATE_KEY, CLOSED_THUMBS_KEY]),
      ]);
      const state = stored[LOG_STATE_KEY] ?? { mark: 0, keys: [] };
      const shots = stored[CLOSED_THUMBS_KEY] ?? []; // newest first

      const fresh = [];
      for (const entry of recent) {
        const tabs = entry.tab ? [entry.tab] : entry.window?.tabs ?? [];
        for (const t of tabs) {
          if (!loggable(t.url)) continue;
          const key = `${entry.lastModified}|${t.url}`;
          if (entry.lastModified < state.mark) continue;
          if (entry.lastModified === state.mark && state.keys.includes(key)) continue;
          fresh.push({ url: t.url, title: t.title || t.url, closedAt: entry.lastModified * 1000, key, lm: entry.lastModified });
        }
      }
      if (!fresh.length) return;

      for (const f of fresh) {
        const shot = shots.find((s) => s.url === f.url);
        if (shot) f.thumb = await resizeToBlob(shot.dataUrl, HISTORY_THUMB_WIDTH, 0.6).catch(() => undefined);
      }
      await history.addClosed(fresh.map(({ key, lm, ...record }) => record));

      const mark = Math.max(state.mark, ...fresh.map((f) => f.lm));
      const keys = (mark === state.mark ? state.keys : []).concat(fresh.filter((f) => f.lm === mark).map((f) => f.key));
      await chrome.storage.local.set({ [LOG_STATE_KEY]: { mark, keys: keys.slice(-200) } });
    })
    .catch((e) => console.error('Logging closed tabs failed', e));
  return logOp;
}

async function resizeToBlob(dataUrl, width, quality) {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const scale = Math.min(1, width / bitmap.width);
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.convertToBlob({ type: 'image/jpeg', quality });
}

function maybePruneHistory() {
  if (Date.now() - lastPrune < 6 * 60 * 60 * 1000) return;
  lastPrune = Date.now();
  history.prune().catch((e) => console.error('Pruning closed-tab history failed', e));
}

chrome.sessions.onChanged.addListener(() => logRecentlyClosed());

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarm();
  logRecentlyClosed();
  maybePruneHistory();
  await reconcile();
  captureActiveTabs();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAlarm();
  logRecentlyClosed();
  maybePruneHistory();
  await reconcile();
  captureActiveTabs();
});

// Esc on the grid page asks us to close it (so we can return to the previous tab).
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'close-grid' && sender.tab) {
    closeGrid(sender.tab).finally(() => sendResponse(true));
    return true;
  }
});

// Long-lived port from the grid page for bulk capture with progress updates.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'capture-all') return;
  port.onMessage.addListener(async (msg) => {
    if (msg?.type !== 'start') return;
    await captureAll({
      onlyMissing: msg.onlyMissing !== false,
      onProgress: (done, total) => {
        try {
          port.postMessage({ type: 'progress', done, total });
        } catch {
          /* page closed */
        }
      },
    });
    try {
      port.postMessage({ type: 'done' });
    } catch {
      /* page closed */
    }
  });
});
