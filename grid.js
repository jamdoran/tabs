// Tab Grid page: renders every open tab as a card and keeps it in sync with
// tab events and the thumbnails stored by the service worker.

import * as history from './history.js';

const gridEl = document.getElementById('grid');
const countEl = document.getElementById('count');
const searchEl = document.getElementById('search');
const groupEl = document.getElementById('group');
const sortEl = document.getElementById('sort');
const captureBtn = document.getElementById('capture');
const progressEl = document.getElementById('progress');
const cardTpl = document.getElementById('card-tpl');
const closedEl = document.getElementById('closed');

const GRID_URL = chrome.runtime.getURL('grid.html');
const cards = new Map(); // tabId -> card element
const thumbs = new Map(); // tabId -> { dataUrl, ts, url }
const selected = new Set(); // tabIds picked for bulk actions
let closedThumbs = []; // [{ url, dataUrl, ts }] saved when tabs close
let dupToClose = new Set(); // tabIds that "Close duplicates" would close
let lastClicked = null; // anchor for Shift-click range selection
let selfTabId = null;

groupEl.checked = localStorage.getItem('groupByWindow') !== 'false';
let sortMode = localStorage.getItem('sort') === 'recent' ? 'recent' : 'tabs';
function syncSortButtons() {
  for (const b of sortEl.querySelectorAll('button')) {
    b.setAttribute('aria-checked', String(b.dataset.value === sortMode));
  }
}
syncSortButtons();

// Most recently used first. tab.lastAccessed is maintained by Chrome itself.
const byRecent = (a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0);
const sortingByRecent = () => sortMode === 'recent';

function faviconUrl(pageUrl, size = 32) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl || '');
  u.searchParams.set('size', String(size));
  return u.toString();
}

function hostOf(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' ? u.pathname.split('/').pop() || 'file' : u.host || u.protocol.replace(':', '');
  } catch {
    return url || '';
  }
}

// Relative ("5 min ago") within the last 12 hours, exact time beyond that:
// "8:05 AM" today, "Yesterday 4:10 PM", "Mon 4:10 PM" this week,
// "Dec 3, 4:10 PM" this year, "Dec 3, 2025, 4:10 PM" before that.
const EXACT_AFTER_MS = 12 * 60 * 60 * 1000;
const fmtTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fmtWeekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const fmtDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const fmtDateYear = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

function lastVisitedLabel(ts, now = Date.now()) {
  if (now - ts < EXACT_AFTER_MS) return timeAgo(ts, now);
  const d = new Date(ts);
  const startOfToday = new Date(now).setHours(0, 0, 0, 0);
  const dayMs = 24 * 60 * 60 * 1000;
  const time = fmtTime.format(d);
  if (ts >= startOfToday) return time;
  if (ts >= startOfToday - dayMs) return `Yesterday ${time}`;
  if (ts >= startOfToday - 6 * dayMs) return `${fmtWeekday.format(d)} ${time}`;
  if (d.getFullYear() === new Date(now).getFullYear()) return `${fmtDate.format(d)}, ${time}`;
  return `${fmtDateYear.format(d)}, ${time}`;
}

function timeAgo(ts, now = Date.now()) {
  const s = Math.round((now - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// ---------- Cards ----------

function createCard(tab) {
  const el = cardTpl.content.firstElementChild.cloneNode(true);
  el.dataset.tabId = tab.id;
  el.addEventListener('click', (e) => {
    if (e.target.closest('.close')) return;
    const id = Number(el.dataset.tabId);
    // Selecting: the round check, Cmd/Ctrl-click, Shift-click for a range, or
    // any plain click once something is already selected.
    if (e.shiftKey && lastClicked != null) return selectRange(lastClicked, id);
    if (e.target.closest('.select') || e.metaKey || e.ctrlKey || selected.size) return toggleSelect(id);
    activate(id, Number(el.dataset.windowId));
  });
  el.addEventListener('auxclick', (e) => {
    if (e.button === 1) {
      e.preventDefault();
      closeTab(Number(el.dataset.tabId));
    }
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') activate(Number(el.dataset.tabId), Number(el.dataset.windowId));
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selected.size) closeSelected();
      else closeTab(Number(el.dataset.tabId));
    }
  });
  el.querySelector('.close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(Number(el.dataset.tabId));
  });
  cards.set(tab.id, el);
  return el;
}

function updateCard(el, tab) {
  el._tab = tab;
  el.dataset.windowId = tab.windowId;
  el.dataset.search = `${tab.title || ''} ${tab.url || ''}`.toLowerCase();
  el.classList.toggle('active', tab.active);
  el.classList.toggle('discarded', !!tab.discarded);

  const title = tab.title || tab.url || 'Untitled';
  const titleEl = el.querySelector('.title');
  if (titleEl.textContent !== title) titleEl.textContent = title;
  const host = hostOf(tab.url || tab.pendingUrl);
  const hostEl = el.querySelector('.host');
  if (hostEl.textContent !== host) hostEl.textContent = host;
  const when = tab.lastAccessed ? lastVisitedLabel(tab.lastAccessed) : '';
  const whenEl = el.querySelector('.when');
  if (whenEl.textContent !== when) whenEl.textContent = when;

  const fav = faviconUrl(tab.url || tab.pendingUrl, 32);
  const favEl = el.querySelector('.favicon');
  if (favEl.dataset.src !== fav) {
    favEl.dataset.src = fav;
    favEl.src = fav;
    el.querySelector('.big-favicon').src = faviconUrl(tab.url || tab.pendingUrl, 64);
  }

  const badges = [];
  if (tab.pinned) badges.push('Pinned');
  if (tab.audible) badges.push(tab.mutedInfo?.muted ? 'Muted' : 'Playing');
  if (tab.discarded) badges.push('Asleep');
  if (dupToClose.has(tab.id)) badges.push('Duplicate');
  const badgeEl = el.querySelector('.badges');
  const badgeKey = badges.join('|');
  if (badgeEl.dataset.key !== badgeKey) {
    badgeEl.dataset.key = badgeKey;
    badgeEl.replaceChildren(
      ...badges.map((b) => {
        const s = document.createElement('span');
        s.className = b === 'Duplicate' ? 'badge dup' : 'badge';
        s.textContent = b;
        return s;
      })
    );
  }

  applyThumb(el, tab.id);
}

function applyThumb(el, tabId) {
  // Fall back to a saved thumbnail of the same page, e.g. for a tab just
  // reopened from Recently closed (reopened tabs get new ids).
  const t = thumbs.get(tabId) ?? closedThumbs.find((c) => c.url === el._tab?.url);
  const img = el.querySelector('.shot');
  if (t?.dataUrl) {
    if (img.dataset.ts !== String(t.ts)) {
      img.dataset.ts = String(t.ts);
      img.src = t.dataUrl;
    }
    el.classList.add('has-shot');
    el.title = `${el.querySelector('.title').textContent}\nThumbnail updated ${timeAgo(t.ts)}`;
  } else {
    img.removeAttribute('src');
    delete img.dataset.ts;
    el.classList.remove('has-shot');
    el.title = el.querySelector('.title').textContent;
  }
}

// ---------- Rendering ----------

let renderTimer = null;
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, 60);
}

async function render() {
  const [windows, current] = await Promise.all([
    chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }),
    chrome.windows.getCurrent(),
  ]);

  // Current window first, then the rest in their natural order.
  windows.sort((a, b) => (b.id === current.id) - (a.id === current.id));

  const allTabs = windows.flatMap((w) => w.tabs).filter((t) => t.id !== selfTabId && !(t.url || '').startsWith(GRID_URL));
  dupToClose = findDuplicates(allTabs);

  const seen = new Set();
  const grouped = groupEl.checked;
  const recent = sortingByRecent();
  const sections = [];
  const flatTabs = [];
  let total = 0;

  windows.forEach((win, i) => {
    const tabs = win.tabs.filter((t) => t.id !== selfTabId && !(t.url || '').startsWith(GRID_URL));
    // Recent: most recently used first. Tab order: rightmost tab first, reading
    // leftwards along the tab strip (newly opened tabs usually land on the right).
    if (recent) tabs.sort(byRecent);
    else tabs.reverse();
    total += tabs.length;
    const cardEls = tabs.map((tab) => {
      seen.add(tab.id);
      const el = cards.get(tab.id) || createCard(tab);
      updateCard(el, tab);
      return el;
    });

    if (grouped) {
      const section = document.createElement('section');
      section.className = 'window-section';
      const h2 = document.createElement('h2');
      const label = win.id === current.id ? 'This window' : `Window ${i + 1}`;
      h2.textContent = `${label} · ${tabs.length} tab${tabs.length === 1 ? '' : 's'}${win.incognito ? ' · Incognito' : ''}`;
      const list = document.createElement('div');
      list.className = 'cards';
      list.append(...cardEls);
      section.append(h2, list);
      sections.push(section);
    } else {
      flatTabs.push(...tabs);
    }
  });

  // Ungrouped: one list across all windows (by recency across windows too).
  let flat = null;
  if (!grouped && flatTabs.length) {
    if (recent) flatTabs.sort(byRecent);
    flat = Object.assign(document.createElement('div'), { className: 'cards' });
    flat.append(...flatTabs.map((t) => cards.get(t.id)));
  }

  for (const id of [...cards.keys()]) if (!seen.has(id)) cards.delete(id);

  // Moving elements drops focus, so remember and restore it.
  const focusedId = document.activeElement?.closest?.('.card')?.dataset.tabId;
  gridEl.replaceChildren(...(grouped ? sections : flat ? [flat] : []));
  if (focusedId) cards.get(Number(focusedId))?.focus({ preventScroll: true });
  countEl.textContent = `${total} tab${total === 1 ? '' : 's'} · ${windows.length} window${windows.length === 1 ? '' : 's'}`;
  updateDedupeButton();
  syncSelection();
  applyFilter();
}

function applyFilter() {
  const q = searchEl.value.trim().toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  let visible = 0;
  for (const el of cards.values()) {
    const show = terms.every((t) => el.dataset.search.includes(t));
    el.hidden = !show;
    if (show) visible++;
  }
  for (const el of closedEl.querySelectorAll('.card')) {
    el.hidden = !terms.every((t) => el.dataset.search.includes(t));
  }
  closedEl.hidden = !!q || !closedEl.querySelector('.card:not([hidden])');
  scheduleHistorySearch(q);
  for (const section of gridEl.querySelectorAll('.window-section')) {
    section.hidden = ![...section.querySelectorAll('.card')].some((c) => !c.hidden);
  }
  let empty = gridEl.querySelector('.empty');
  if (visible === 0) {
    if (!empty) {
      empty = Object.assign(document.createElement('div'), { className: 'empty' });
      gridEl.append(empty);
    }
    empty.textContent = q ? 'No tabs match your filter.' : 'No other tabs open.';
  } else {
    empty?.remove();
  }
}

// ---------- Actions ----------

async function activate(tabId, windowId) {
  await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(windowId, { focused: true });
}

async function closeTab(tabId) {
  const el = cards.get(tabId);
  const next = el && (nextVisible(el, 1) || nextVisible(el, -1));
  await chrome.tabs.remove(tabId).catch(() => {});
  next?.focus();
}

function visibleCards() {
  return [...gridEl.querySelectorAll('.card')].filter((c) => !c.hidden);
}

function nextVisible(el, dir) {
  const list = visibleCards();
  const i = list.indexOf(el);
  return i === -1 ? null : list[i + dir] || null;
}

// ---------- Thumbnails ----------

async function loadThumbs() {
  const all = await chrome.storage.local.get(null);
  thumbs.clear();
  for (const [key, val] of Object.entries(all)) {
    if (key.startsWith('thumb:')) thumbs.set(Number(key.slice(6)), val);
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (!key.startsWith('thumb:')) continue;
    const id = Number(key.slice(6));
    if (newValue) thumbs.set(id, newValue);
    else thumbs.delete(id);
    const el = cards.get(id);
    if (el) applyThumb(el, id);
  }
});

// ---------- Bulk capture ----------

captureBtn.addEventListener('click', () => {
  captureBtn.disabled = true;
  progressEl.hidden = false;
  const bar = progressEl.querySelector('.bar');
  const label = progressEl.querySelector('.label');
  label.textContent = 'Starting…';
  const port = chrome.runtime.connect({ name: 'capture-all' });
  port.onMessage.addListener((msg) => {
    if (msg.type === 'progress') {
      bar.style.width = msg.total ? `${(msg.done / msg.total) * 100}%` : '100%';
      label.textContent = msg.total ? `Capturing ${Math.min(msg.done + 1, msg.total)} of ${msg.total}…` : 'Nothing to capture';
    } else if (msg.type === 'done') {
      port.disconnect();
      setTimeout(() => {
        progressEl.hidden = true;
        bar.style.width = '0';
        captureBtn.disabled = false;
      }, 800);
    }
  });
  port.onDisconnect.addListener(() => {
    captureBtn.disabled = false;
  });
  port.postMessage({ type: 'start', onlyMissing: true });
});

// ---------- Search & keyboard ----------

searchEl.addEventListener('input', applyFilter);
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = visibleCards()[0];
    if (first) activate(Number(first.dataset.tabId), Number(first.dataset.windowId));
    else historyList.querySelector('.card')?.click();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    visibleCards()[0]?.focus();
  }
});

// Esc clears the filter if there is one; otherwise it closes the grid and
// returns to the tab you came from.
function closeGrid() {
  chrome.runtime.sendMessage({ type: 'close-grid' }).catch(() => window.close());
}

sortEl.addEventListener('click', (e) => {
  const value = e.target.closest('button')?.dataset.value;
  if (!value || value === sortMode) return;
  sortMode = value;
  localStorage.setItem('sort', sortMode);
  syncSortButtons();
  render();
});

groupEl.addEventListener('change', () => {
  localStorage.setItem('groupByWindow', String(groupEl.checked));
  render();
});

document.addEventListener('keydown', (e) => {
  if (dupeDialog.open) return; // the dialog handles its own keys (Esc closes it)
  if (e.key === 'Escape') {
    e.preventDefault();
    if (selected.size) {
      clearSelection();
    } else if (searchEl.value) {
      searchEl.value = '';
      applyFilter();
      searchEl.focus();
    } else {
      closeGrid();
    }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'a' && document.activeElement !== searchEl) {
    e.preventDefault();
    selectAllVisible();
    return;
  }
  if (e.key === '/' && document.activeElement !== searchEl) {
    e.preventDefault();
    searchEl.focus();
    searchEl.select();
    return;
  }
  const el = document.activeElement?.closest?.('.card');
  if (!el) return;
  const list = visibleCards();
  const i = list.indexOf(el);
  const cols = getComputedStyle(el.parentElement).gridTemplateColumns.split(' ').length;
  const moves = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols };
  if (e.key in moves) {
    e.preventDefault();
    const target = list[i + moves[e.key]];
    if (target) target.focus();
    else if (e.key === 'ArrowUp') searchEl.focus();
  }
});

// ---------- Live updates ----------

for (const evt of [
  chrome.tabs.onCreated,
  chrome.tabs.onRemoved,
  chrome.tabs.onUpdated,
  chrome.tabs.onMoved,
  chrome.tabs.onActivated,
  chrome.tabs.onAttached,
  chrome.tabs.onDetached,
  chrome.tabs.onReplaced,
  chrome.windows.onCreated,
  chrome.windows.onRemoved,
]) {
  evt.addListener(scheduleRender);
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    await loadThumbs();
    render();
    renderClosed();
    searchEl.focus();
  }
});

// Refresh the "updated N min ago" tooltips occasionally.
setInterval(() => {
  for (const [id, el] of cards) applyThumb(el, id);
  render(); // refresh the "N min ago" labels
}, 60_000);

(async function init() {
  selfTabId = (await chrome.tabs.getCurrent())?.id ?? null;
  await loadThumbs();
  await render();
  renderClosed();
})();

// ---------- Toast ----------

const toastEl = document.getElementById('toast');
let toastTimer = null;
function toast(message, action) {
  toastEl.querySelector('.toast-msg').textContent = message;
  const btn = toastEl.querySelector('.toast-act');
  btn.hidden = !action;
  if (action) {
    btn.textContent = action.label;
    btn.onclick = () => {
      toastEl.hidden = true;
      action.run();
    };
  }
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toastEl.hidden = true), 7000);
}

// Close tabs, then offer Undo by restoring exactly those tabs from Chrome's
// recently-closed list (matched by URL, most recent first).
async function closeTabsWithUndo(tabIds, message) {
  if (!tabIds.length) return;
  const urls = tabIds.map((id) => cards.get(id)?._tab?.url).filter(Boolean);
  await chrome.tabs.remove(tabIds).catch(() => {});
  toast(message, {
    label: 'Undo',
    run: async () => {
      const recent = await chrome.sessions.getRecentlyClosed({ maxResults: 25 });
      const want = [...urls];
      for (const entry of recent) {
        const url = entry.tab?.url;
        const i = url ? want.indexOf(url) : -1;
        if (i === -1) continue;
        want.splice(i, 1);
        await chrome.sessions.restore(entry.tab.sessionId).catch(() => {});
        if (!want.length) break;
      }
      // Restoring focuses the restored tab; come back to the grid.
      if (selfTabId != null) chrome.tabs.update(selfTabId, { active: true });
    },
  });
}

// ---------- 1. Duplicates ----------

const dedupeBtn = document.getElementById('dedupe');

// Same page = same URL ignoring the #fragment and a trailing slash.
function dupKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    let key = u.toString();
    if (key.endsWith('/') && u.pathname !== '/') key = key.slice(0, -1);
    return key;
  } catch {
    return url || '';
  }
}

// Pages open more than once: [{ keep, close: [tabs], all: [tabs] }]. The copy
// used most recently is kept, and pinned copies are never closed.
let dupGroups = [];
function findDuplicates(tabs) {
  const byKey = new Map();
  for (const t of tabs) {
    const url = t.url || t.pendingUrl;
    if (!url) continue;
    const key = dupKey(url);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(t);
  }
  dupGroups = [];
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const keep = group.reduce((a, b) => ((b.lastAccessed ?? 0) > (a.lastAccessed ?? 0) ? b : a));
    const close = group.filter((t) => t !== keep && !t.pinned);
    if (close.length) dupGroups.push({ keep, close, all: group });
  }
  return new Set(dupGroups.flatMap((g) => g.close.map((t) => t.id)));
}

function updateDedupeButton() {
  const n = dupToClose.size;
  dedupeBtn.hidden = n === 0;
  dedupeBtn.textContent = `${n} duplicate${n === 1 ? '' : 's'}`;
}

// The dialog lists each duplicated page once, with how many copies are open.
const dupeDialog = document.getElementById('dupe-dialog');
const dupeList = document.getElementById('dupe-list');
const dupeTitle = document.getElementById('dupe-title');
const dupeConfirm = document.getElementById('dupe-confirm');
let dupeSnapshot = [];

function openDupeDialog() {
  dupeSnapshot = dupGroups.map((g) => ({ ...g, include: true }));
  const pages = dupeSnapshot.length;
  dupeTitle.textContent = `${pages} page${pages === 1 ? ' is' : 's are'} open more than once`;
  dupeList.replaceChildren(
    ...dupeSnapshot.map((g) => {
      const t = g.keep;
      const li = document.createElement('li');
      li.className = 'dupe-row';
      const shot = thumbs.get(t.id)?.dataUrl ?? g.close.map((c) => thumbs.get(c.id)?.dataUrl).find(Boolean);
      const copies = g.all.length;
      const pinnedKept = g.all.length - g.close.length - 1;
      li.innerHTML = `
        <label class="dupe-check"><input type="checkbox" checked></label>
        <div class="dupe-thumb">${shot ? '<img class="dupe-shot" alt="">' : ''}<img class="dupe-fav" alt="" width="20" height="20"></div>
        <div class="dupe-text">
          <div class="dupe-name"><img class="dupe-fav-sm" alt="" width="14" height="14"><span></span></div>
          <div class="dupe-url"></div>
          <div class="dupe-meta"></div>
        </div>
        <div class="dupe-count"><b>${copies}</b> open</div>`;
      if (shot) li.querySelector('.dupe-shot').src = shot;
      li.querySelector('.dupe-fav').src = faviconUrl(t.url, 32);
      li.querySelector('.dupe-fav-sm').src = faviconUrl(t.url, 32);
      li.querySelector('.dupe-name span').textContent = t.title || t.url;
      li.querySelector('.dupe-url').textContent = t.url;
      li.querySelector('.dupe-meta').textContent =
        `Closing ${g.close.length} · keeping the one used ${t.lastAccessed ? lastVisitedLabel(t.lastAccessed) : 'most recently'}` +
        (pinnedKept > 0 ? ` · ${pinnedKept} pinned kept` : '');
      li.querySelector('input').addEventListener('change', (e) => {
        g.include = e.target.checked;
        li.classList.toggle('skipped', !g.include);
        updateDupeConfirm();
      });
      return li;
    })
  );
  updateDupeConfirm();
  dupeDialog.showModal();
  dupeConfirm.focus();
}

function updateDupeConfirm() {
  const n = dupeSnapshot.filter((g) => g.include).reduce((sum, g) => sum + g.close.length, 0);
  dupeConfirm.textContent = n ? `Close ${n} duplicate${n === 1 ? '' : 's'}` : 'Nothing selected';
  dupeConfirm.disabled = n === 0;
}

dedupeBtn.addEventListener('click', openDupeDialog);
document.getElementById('dupe-cancel').addEventListener('click', () => dupeDialog.close());
dupeDialog.addEventListener('click', (e) => {
  if (e.target === dupeDialog) dupeDialog.close(); // click on the backdrop
});
dupeConfirm.addEventListener('click', () => {
  const ids = dupeSnapshot.filter((g) => g.include).flatMap((g) => g.close.map((t) => t.id)).filter((id) => cards.has(id));
  dupeDialog.close();
  closeTabsWithUndo(ids, `Closed ${ids.length} duplicate tab${ids.length === 1 ? '' : 's'}`);
});

// ---------- 2. Multi-select ----------

const selectionBar = document.getElementById('selection-bar');
const selectionCount = document.getElementById('selection-count');

function toggleSelect(id) {
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  lastClicked = id;
  syncSelection();
}

function selectRange(fromId, toId) {
  const list = visibleCards().map((c) => Number(c.dataset.tabId));
  const a = list.indexOf(fromId);
  const b = list.indexOf(toId);
  if (a === -1 || b === -1) return toggleSelect(toId);
  for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(list[i]);
  lastClicked = toId;
  syncSelection();
}

function selectAllVisible() {
  for (const c of visibleCards()) selected.add(Number(c.dataset.tabId));
  syncSelection();
}

function clearSelection() {
  selected.clear();
  lastClicked = null;
  syncSelection();
}

function syncSelection() {
  for (const id of [...selected]) if (!cards.has(id)) selected.delete(id);
  for (const [id, el] of cards) {
    const on = selected.has(id);
    el.classList.toggle('selected', on);
    el.querySelector('.select').setAttribute('aria-pressed', String(on));
  }
  document.body.classList.toggle('selecting', selected.size > 0);
  selectionBar.hidden = selected.size === 0;
  selectionCount.textContent = `${selected.size} selected`;
}

// Selected tabs in the order they appear in the grid.
function selectedInOrder() {
  return visibleCards()
    .map((c) => Number(c.dataset.tabId))
    .filter((id) => selected.has(id))
    .concat([...selected].filter((id) => !cards.get(id) || cards.get(id).hidden));
}

function closeSelected() {
  const ids = selectedInOrder();
  clearSelection();
  closeTabsWithUndo(ids, `Closed ${ids.length} tab${ids.length === 1 ? '' : 's'}`);
}

async function moveSelectedToNewWindow() {
  const [first, ...rest] = selectedInOrder();
  if (first == null) return;
  clearSelection();
  const win = await chrome.windows.create({ tabId: first, focused: false });
  if (rest.length) await chrome.tabs.move(rest, { windowId: win.id, index: -1 }).catch(() => {});
  toast(`Moved ${rest.length + 1} tab${rest.length ? 's' : ''} to a new window`);
}

selectionBar.addEventListener('click', (e) => {
  const act = e.target.closest('button')?.dataset.act;
  if (act === 'close') closeSelected();
  else if (act === 'window') moveSelectedToNewWindow();
  else if (act === 'all') selectAllVisible();
  else if (act === 'clear') clearSelection();
});

// ---------- 3. Recently closed ----------

const closedList = closedEl.querySelector('.closed-cards');
const CLOSED_SHOWN = 12;

async function renderClosed() {
  const [recent, stored] = await Promise.all([
    chrome.sessions.getRecentlyClosed({ maxResults: 25 }),
    chrome.storage.local.get('closedThumbs'),
  ]);
  closedThumbs = stored.closedThumbs ?? [];
  for (const [id, card] of cards) if (!thumbs.has(id)) applyThumb(card, id);
  const shotFor = (url) => closedThumbs.find((t) => t.url === url)?.dataUrl;

  const items = [];
  for (const entry of recent) {
    if (entry.tab) {
      if ((entry.tab.url || '').startsWith(GRID_URL)) continue; // the grid itself
      items.push({ sessionId: entry.tab.sessionId, tab: entry.tab, when: entry.lastModified });
    } else if (entry.window) {
      const tabs = entry.window.tabs.filter((t) => !(t.url || '').startsWith(GRID_URL));
      if (!tabs.length) continue;
      items.push({ sessionId: entry.window.sessionId, tab: tabs[0], when: entry.lastModified, windowTabs: tabs.length });
    }
    if (items.length >= CLOSED_SHOWN) break;
  }

  closedList.replaceChildren(
    ...items.map((item) => {
      const el = cardTpl.content.firstElementChild.cloneNode(true);
      el.classList.add('closed-card');
      el.querySelector('.close').remove();
      el.querySelector('.select').remove();
      const title = item.windowTabs
        ? `Window · ${item.windowTabs} tab${item.windowTabs === 1 ? '' : 's'}`
        : item.tab.title || item.tab.url || 'Untitled';
      el.querySelector('.title').textContent = title;
      el.querySelector('.host').textContent = item.windowTabs ? item.tab.title || hostOf(item.tab.url) : hostOf(item.tab.url);
      el.querySelector('.when').textContent = `Closed ${lastVisitedLabel(item.when * 1000)}`.replace('Closed just now', 'Just closed');
      el.querySelector('.favicon').src = faviconUrl(item.tab.url, 32);
      el.querySelector('.big-favicon').src = faviconUrl(item.tab.url, 64);
      const shot = shotFor(item.tab.url);
      if (shot) {
        el.querySelector('.shot').src = shot;
        el.classList.add('has-shot');
      }
      el.dataset.search = `${title} ${item.tab.title || ''} ${item.tab.url || ''}`.toLowerCase();
      el.title = `Reopen: ${title}`;
      el.addEventListener('click', () => chrome.sessions.restore(item.sessionId));
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') chrome.sessions.restore(item.sessionId);
      });
      return el;
    })
  );
  closedEl.hidden = items.length === 0;
  applyFilter();
}

let closedTimer = null;
function scheduleClosed() {
  clearTimeout(closedTimer);
  closedTimer = setTimeout(renderClosed, 150);
}
chrome.sessions.onChanged.addListener(scheduleClosed);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.closedThumbs) scheduleClosed();
});

// ---------- Closed-tab history search (90 days) ----------
//
// With text in the search box, closed tabs from the last 90 days that match
// are listed under the open ones (one card per page, most recent close first).

const historyEl = document.getElementById('history');
const historyHead = document.getElementById('history-head');
const historyList = historyEl.querySelector('.closed-cards');
const historyMore = document.getElementById('history-more');
const historyHint = document.getElementById('history-hint');
const HISTORY_SHOWN = 48;
let historyCache = null; // all records, newest first; reset when the log changes
let historyTimer = null;
let historyQuery = '';
let historyUrls = []; // object URLs for thumbnails currently shown

async function loadHistory() {
  historyCache ??= (await history.allClosed()).reverse();
  return historyCache;
}

function scheduleHistorySearch(q) {
  if (q === historyQuery) return;
  historyQuery = q;
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => searchHistory(q), 120);
}

async function searchHistory(q) {
  for (const u of historyUrls) URL.revokeObjectURL(u);
  historyUrls = [];
  if (!q) {
    historyEl.hidden = true;
    historyList.replaceChildren();
    return;
  }
  const terms = q.split(/\s+/).filter(Boolean);
  const records = await loadHistory();
  if (q !== historyQuery) return; // typed again meanwhile

  // One result per page: the most recent close, with a count of the others.
  const byUrl = new Map();
  for (const r of records) {
    const hay = `${r.title} ${r.url}`.toLowerCase();
    if (!terms.every((t) => hay.includes(t))) continue;
    const hit = byUrl.get(r.url);
    if (hit) hit.times++;
    else byUrl.set(r.url, { ...r, times: 1 });
  }
  const results = [...byUrl.values()];
  historyHead.textContent = results.length
    ? `Closed in the last ${history.RETENTION_DAYS} days · ${results.length} match${results.length === 1 ? '' : 'es'}`
    : `No closed tabs from the last ${history.RETENTION_DAYS} days match`;
  historyEl.hidden = false;
  historyMore.hidden = results.length <= HISTORY_SHOWN;
  historyMore.textContent = `Showing the ${HISTORY_SHOWN} most recent. Add more words to narrow it down.`;

  historyList.replaceChildren(
    ...results.slice(0, HISTORY_SHOWN).map((r) => {
      const el = cardTpl.content.firstElementChild.cloneNode(true);
      el.classList.add('closed-card');
      el.querySelector('.close').remove();
      el.querySelector('.select').remove();
      el.querySelector('.title').textContent = r.title;
      el.querySelector('.host').textContent = hostOf(r.url);
      const when = el.querySelector('.when');
      when.textContent = `Closed ${lastVisitedLabel(r.closedAt)}`.replace('Closed just now', 'Just closed');
      if (r.times > 1) {
        when.classList.add('many');
        when.dataset.times = `· ${r.times}×`;
      }
      el.querySelector('.favicon').src = faviconUrl(r.url, 32);
      el.querySelector('.big-favicon').src = faviconUrl(r.url, 64);
      el.title = `Reopen: ${r.title}\n${r.url}`;
      const open = () => chrome.tabs.create({ url: r.url, windowId: currentWindowId ?? undefined });
      el.addEventListener('click', open);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') open();
      });
      history.getThumb(r.id).then((blob) => {
        if (!blob || !el.isConnected) return;
        const u = URL.createObjectURL(blob);
        historyUrls.push(u);
        el.querySelector('.shot').src = u;
        el.classList.add('has-shot');
      });
      return el;
    })
  );
}

async function updateHistoryHint() {
  const n = await history.count().catch(() => 0);
  historyHint.textContent = n ? `· type above to search ${n.toLocaleString()} closed tabs from the last ${history.RETENTION_DAYS} days` : '';
}

let currentWindowId = null;
chrome.windows.getCurrent().then((w) => (currentWindowId = w.id));

// The worker adds to the log shortly after Chrome's recently-closed list changes.
chrome.sessions.onChanged.addListener(() => {
  setTimeout(() => {
    historyCache = null;
    updateHistoryHint();
    if (historyQuery) searchHistory(historyQuery);
  }, 1500);
});
updateHistoryHint();
