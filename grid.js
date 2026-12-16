// Tab Grid page: renders every open tab as a card and keeps it in sync with
// tab events and the thumbnails stored by the service worker.

import * as history from './history.js';
import * as groups from './groups.js';
import * as favourites from './favourites.js';

const gridEl = document.getElementById('grid');
const countEl = document.getElementById('count');
const searchEl = document.getElementById('search');
const groupEl = document.getElementById('group');
const sortEl = document.getElementById('sort');
const captureBtn = document.getElementById('capture');
const progressEl = document.getElementById('progress');
const cardTpl = document.getElementById('card-tpl');

const GRID_URL = chrome.runtime.getURL('grid.html');
// Pages the grid never shows: itself and Chrome's own chrome:// pages.
const isHiddenUrl = (url) => !url || url.startsWith(GRID_URL) || /^chrome:\/\//i.test(url);
const isHiddenTab = (t) => t.id === selfTabId || isHiddenUrl(t.url || t.pendingUrl);
const cards = new Map(); // tabId -> card element
const thumbs = new Map(); // tabId -> { dataUrl, ts, url }
const selected = new Set(); // tabIds picked for bulk actions
let closedThumbs = []; // [{ url, dataUrl, ts }] saved when tabs close
let groupsCache = []; // see groups.js
let groupsByPage = new Map(); // pageKey -> [group]
let favsCache = []; // starred pages, newest first
let favKeys = new Set(); // their pageKeys
let dupToClose = new Set(); // tabIds that "Close duplicates" would close
let lastClicked = null; // anchor for Shift-click range selection
let selfTabId = null;

groupEl.checked = localStorage.getItem('groupByWindow') !== 'false';
let openFolderId = null; // the group open in the Groups view, if any
let sortMode = ['recent', 'groups', 'closed', 'favourites'].includes(localStorage.getItem('sort')) ? localStorage.getItem('sort') : 'tabs';
const isTabView = () => sortMode === 'tabs' || sortMode === 'recent';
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
    if (e.target.closest('.close, .star')) return;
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
  // Drag a card (or the whole selection, if it's selected) to the drop zone.
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    const id = Number(el.dataset.tabId);
    const ids = selected.has(id) ? selectedInOrder() : [id];
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'copy';
    e.dataTransfer.setDragImage(dragImage(ids), 70, 44);
    document.body.classList.add('dragging-tabs');
  });
  el.addEventListener('dragend', () => document.body.classList.remove('dragging-tabs', 'over-dropzone'));
  cards.set(tab.id, el);
  return el;
}

function updateCard(el, tab) {
  el._tab = tab;
  setStarred(el, favKeys.has(groups.pageKey(tab.url || tab.pendingUrl || '')));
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

  const inGroups = groupsByPage.get(groups.pageKey(tab.url || tab.pendingUrl || '')) ?? [];
  const dots = el.querySelector('.gdots');
  const dotsKey = inGroups.map((g) => g.id + g.color).join('|');
  if (dots.dataset.key !== dotsKey) {
    dots.dataset.key = dotsKey;
    dots.title = inGroups.length ? `In ${inGroups.map((g) => g.name).join(', ')}` : '';
    dots.replaceChildren(
      ...inGroups.slice(0, 4).map((g) => Object.assign(document.createElement('i'), { style: `--g:${g.color}` }))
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
  document.body.classList.toggle('groups-view', sortMode === 'groups');
  document.body.classList.toggle('closed-view', sortMode === 'closed');
  document.body.classList.toggle('favs-view', sortMode === 'favourites');
  if (sortMode === 'groups') return renderGroupsView().then(syncStars);
  if (sortMode === 'closed') return renderClosedView();
  if (sortMode === 'favourites') return renderFavouritesView();
  const [windows, current] = await Promise.all([
    chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }),
    chrome.windows.getCurrent(),
  ]);

  // Current window first, then the rest in their natural order.
  windows.sort((a, b) => (b.id === current.id) - (a.id === current.id));

  const allTabs = windows.flatMap((w) => w.tabs).filter((t) => !isHiddenTab(t));
  dupToClose = findDuplicates(allTabs);

  const seen = new Set();
  const grouped = groupEl.checked;
  const recent = sortingByRecent();
  const sections = [];
  const flatTabs = [];
  let total = 0;
  let shownWindows = 0;

  windows.forEach((win, i) => {
    const tabs = win.tabs.filter((t) => !isHiddenTab(t));
    if (!tabs.length && win.id !== current.id) return; // only chrome:// pages in it
    shownWindows++;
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
  countEl.textContent = `${total} tab${total === 1 ? '' : 's'} · ${shownWindows} window${shownWindows === 1 ? '' : 's'}`;
  updateDedupeButton();
  syncSelection();
  applyFilter();
}

function applyFilter() {
  const q = searchEl.value.trim().toLowerCase();
  if (sortMode === 'groups') return filterGroupsView(q);
  if (sortMode === 'closed') return scheduleClosedView({ resetLimit: true });
  if (sortMode === 'favourites') return filterFavourites(q);
  const terms = q.split(/\s+/).filter(Boolean);
  let visible = 0;
  for (const el of cards.values()) {
    const show = terms.every((t) => el.dataset.search.includes(t));
    el.hidden = !show;
    if (show) visible++;
  }
  updateClosedHint(q);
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
  return [...gridEl.querySelectorAll('.card')].filter((c) => !c.hidden && (sortMode !== 'groups' || c.classList.contains('member-card')));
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
    if (first?.dataset.tabId) activate(Number(first.dataset.tabId), Number(first.dataset.windowId));
    else if (first) first.click();
    else if (!closedHint.hidden) switchView('closed');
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

function switchView(value) {
  sortMode = value;
  openFolderId = null;
  closedLimit = CLOSED_PAGE;
  localStorage.setItem('sort', sortMode);
  syncSortButtons();
  clearSelection();
  closedHint.hidden = true;
  render().then(() => scrollTo({ top: 0 }));
}

sortEl.addEventListener('click', (e) => {
  const value = e.target.closest('button')?.dataset.value;
  if (value === 'groups' && sortMode === 'groups' && openFolderId) return closeFolder();
  if (!value || value === sortMode) return;
  switchView(value);
});

groupEl.addEventListener('change', () => {
  localStorage.setItem('groupByWindow', String(groupEl.checked));
  render();
});

document.addEventListener('keydown', (e) => {
  if (dupeDialog.open || groupDialog.open) return; // dialogs handle their own keys (Esc closes them)
  if (e.key === 'Escape') {
    e.preventDefault();
    if (selected.size) {
      clearSelection();
    } else if (searchEl.value) {
      searchEl.value = '';
      applyFilter();
      searchEl.focus();
    } else if (sortMode === 'groups' && openFolderId) {
      closeFolder();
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
  if (e.key.toLowerCase() === 's' && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    toggleStar(el);
    return;
  }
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
    loadClosedThumbs();
    render();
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
  await Promise.all([loadThumbs(), loadGroups(), loadClosedThumbs(), loadFavourites()]);
  await render();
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
  if (!isTabView()) return;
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
  else if (act === 'star') starSelected();
  else if (act === 'window') moveSelectedToNewWindow();
  else if (act === 'all') selectAllVisible();
  else if (act === 'clear') clearSelection();
});

// ---------- 3. Closed tabs (the "Closed" view) ----------
//
// Every tab closed in the last 90 days, newest first, grouped by day, one card
// per page per day. Recent ones are restored through Chrome's session list (so
// they come back with their back/forward history); older ones open fresh.
// On the main page, a one-line hint offers closed matches while searching.

const closedHint = document.getElementById('closed-hint');
const CLOSED_PAGE = 60; // cards per "Show more"
let closedLimit = CLOSED_PAGE;
let historyCache = null; // all records, newest first; reset when the log changes
let historyUrls = []; // object URLs for thumbnails currently shown
let closedTimer = null;

async function loadClosedThumbs() {
  closedThumbs = (await chrome.storage.local.get('closedThumbs')).closedThumbs ?? [];
  for (const [id, card] of cards) if (!thumbs.has(id)) applyThumb(card, id);
}

async function loadHistory() {
  historyCache ??= (await history.allClosed()).filter((e) => !isHiddenUrl(e.url)).reverse();
  return historyCache;
}

const matches = (r, terms) => {
  const hay = `${r.title} ${r.url}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
};

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(today) - startOf(d)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== today.getFullYear() && { year: 'numeric' }),
  });
}

function scheduleClosedView({ resetLimit = false } = {}) {
  if (resetLimit) closedLimit = CLOSED_PAGE;
  clearTimeout(closedTimer);
  closedTimer = setTimeout(renderClosedView, 120);
}

async function renderClosedView() {
  clearSelection();
  const q = searchEl.value.trim().toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  const [records, recent] = await Promise.all([loadHistory(), chrome.sessions.getRecentlyClosed({ maxResults: 25 })]);
  if (sortMode !== 'closed' || q !== searchEl.value.trim().toLowerCase()) return; // moved on meanwhile

  // Chrome's own recently-closed entries, by URL, for a faithful restore.
  const sessionByUrl = new Map();
  for (const e of recent) {
    for (const t of e.tab ? [e.tab] : e.window?.tabs ?? []) if (!sessionByUrl.has(t.url)) sessionByUrl.set(t.url, t.sessionId);
  }

  // Group by day; one entry per page per day, counting repeats.
  const days = [];
  let matched = 0;
  for (const r of records) {
    if (!matches(r, terms)) continue;
    const label = dayLabel(r.closedAt);
    let day = days.at(-1);
    if (day?.label !== label) days.push((day = { label, items: new Map() }));
    const hit = day.items.get(r.url);
    if (hit) hit.times++;
    else (day.items.set(r.url, { ...r, times: 1 }), matched++);
  }

  for (const u of historyUrls) URL.revokeObjectURL(u);
  historyUrls = [];
  countEl.textContent = q
    ? `${matched} match${matched === 1 ? '' : 'es'}`
    : `${records.length.toLocaleString()} closed tab${records.length === 1 ? '' : 's'} · last ${history.RETENTION_DAYS} days`;

  if (!matched) {
    const empty = Object.assign(document.createElement('div'), { className: 'empty' });
    empty.textContent = q
      ? `No closed tabs from the last ${history.RETENTION_DAYS} days match.`
      : `Tabs you close show up here, kept for ${history.RETENTION_DAYS} days.`;
    gridEl.replaceChildren(empty);
    return;
  }

  let budget = closedLimit;
  const sections = [];
  for (const day of days) {
    if (budget <= 0) break;
    const items = [...day.items.values()].slice(0, budget);
    budget -= items.length;
    const section = document.createElement('section');
    section.className = 'window-section closed-day';
    const h2 = document.createElement('h2');
    h2.textContent = `${day.label} · ${day.items.size} page${day.items.size === 1 ? '' : 's'}`;
    const list = Object.assign(document.createElement('div'), { className: 'cards' });
    list.append(...items.map((r) => closedCard(r, sessionByUrl.get(r.url))));
    section.append(h2, list);
    sections.push(section);
  }
  if (matched > closedLimit) {
    const more = Object.assign(document.createElement('button'), {
      type: 'button',
      className: 'show-more',
      textContent: `Show more (${(matched - closedLimit).toLocaleString()} older)`,
    });
    more.addEventListener('click', () => {
      closedLimit += CLOSED_PAGE * 2;
      renderClosedView();
    });
    sections.push(more);
  }
  const y = scrollY;
  gridEl.replaceChildren(...sections);
  syncStars();
  scrollTo({ top: y });
}

function closedCard(r, sessionId) {
  const el = cardTpl.content.firstElementChild.cloneNode(true);
  el.classList.add('closed-card');
  el._page = { url: r.url, title: r.title };
  el.querySelector('.close').remove();
  el.querySelector('.select').remove();
  el.querySelector('.title').textContent = r.title;
  el.querySelector('.host').textContent = hostOf(r.url);
  const when = el.querySelector('.when');
  when.textContent = new Date(r.closedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (Date.now() - r.closedAt < 12 * 3_600_000) when.textContent = `Closed ${lastVisitedLabel(r.closedAt)}`.replace('Closed just now', 'Just closed');
  if (r.times > 1) {
    when.classList.add('many');
    when.dataset.times = `· ${r.times}×`;
  }
  el.querySelector('.favicon').src = faviconUrl(r.url, 32);
  el.querySelector('.big-favicon').src = faviconUrl(r.url, 64);
  el.title = `Reopen: ${r.title}\n${r.url}`;
  const open = () =>
    sessionId
      ? chrome.sessions.restore(sessionId).catch(() => chrome.tabs.create({ url: r.url, windowId: currentWindowId ?? undefined }))
      : chrome.tabs.create({ url: r.url, windowId: currentWindowId ?? undefined });
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') open();
  });
  const shot = closedThumbs.find((t) => t.url === r.url)?.dataUrl;
  if (shot) {
    el.querySelector('.shot').src = shot;
    el.classList.add('has-shot');
  } else {
    history.getThumb(r.id).then((blob) => {
      if (!blob || !el.isConnected) return;
      const u = URL.createObjectURL(blob);
      historyUrls.push(u);
      el.querySelector('.shot').src = u;
      el.classList.add('has-shot');
    });
  }
  return el;
}

// Main page: while searching, say how many closed tabs match and offer to show them.
let hintQuery = null;
async function updateClosedHint(q) {
  hintQuery = q;
  if (!q || !isTabView()) return (closedHint.hidden = true);
  const terms = q.split(/\s+/).filter(Boolean);
  const records = await loadHistory();
  if (hintQuery !== q) return;
  const n = new Set(records.filter((r) => matches(r, terms)).map((r) => r.url)).size;
  closedHint.hidden = !n;
  closedHint.replaceChildren(
    `${n} closed tab${n === 1 ? '' : 's'} from the last ${history.RETENTION_DAYS} days match${n === 1 ? 'es' : ''}. `,
    Object.assign(document.createElement('button'), { type: 'button', textContent: 'Show in Closed', onclick: () => switchView('closed') })
  );
}

let currentWindowId = null;
chrome.windows.getCurrent().then((w) => (currentWindowId = w.id));

// The worker adds to the log shortly after Chrome's recently-closed list changes.
chrome.sessions.onChanged.addListener(() => {
  setTimeout(() => {
    historyCache = null;
    loadClosedThumbs();
    if (sortMode === 'closed') scheduleClosedView();
    else updateClosedHint(searchEl.value.trim().toLowerCase());
  }, 1500);
});

// ---------- Groups ----------
//
// Drag tab cards onto the drop zone → pick a group (10 most recently used,
// search for the rest, or type a new name) → the pages are added to it.
// A page can be in any number of groups. The "Groups" view lists them.

const DRAG_TYPE = 'application/x-tabgrid-tabs';
const RECENT_GROUPS = 10;
const dropzone = document.getElementById('dropzone');
const groupDialog = document.getElementById('group-dialog');
const groupSearch = document.getElementById('group-search');
const groupOptions = document.getElementById('group-options');
const groupOptionsLabel = document.getElementById('group-options-label');
let pendingTabIds = [];
let optionIndex = 0;

async function loadGroups() {
  groupsCache = await groups.all();
  groupsByPage = new Map();
  for (const g of groupsCache) {
    for (const m of g.members) {
      const key = groups.pageKey(m.url);
      if (!groupsByPage.has(key)) groupsByPage.set(key, []);
      groupsByPage.get(key).push(g);
    }
  }
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.groups) return;
  await loadGroups();
  scheduleRender();
});

// --- Dragging ---

// A little stack of the dragged cards with a count, used as the drag image.
function dragImage(ids) {
  document.getElementById('drag-ghost')?.remove();
  const ghost = document.createElement('div');
  ghost.id = 'drag-ghost';
  ghost.className = 'drag-ghost';
  ids.slice(0, 3).reverse().forEach((id, i, arr) => {
    const layer = document.createElement('div');
    layer.className = 'ghost-layer';
    const shot = thumbs.get(id)?.dataUrl;
    if (shot) layer.style.backgroundImage = `url("${shot}")`;
    layer.style.transform = `rotate(${(arr.length - 1 - i) * -5}deg)`;
    ghost.append(layer);
  });
  if (ids.length > 1) ghost.append(Object.assign(document.createElement('span'), { className: 'ghost-count', textContent: ids.length }));
  document.body.append(ghost);
  return ghost;
}

dropzone.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
  e.preventDefault();
  document.body.classList.add('over-dropzone');
});
dropzone.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
dropzone.addEventListener('dragleave', (e) => {
  if (!dropzone.contains(e.relatedTarget)) document.body.classList.remove('over-dropzone');
});
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging-tabs', 'over-dropzone');
  const ids = JSON.parse(e.dataTransfer.getData(DRAG_TYPE) || '[]').filter((id) => cards.has(id));
  if (ids.length) openGroupDialog(ids);
});
// Clicking the zone explains it (or groups the current selection).
dropzone.addEventListener('click', () => {
  if (selected.size) openGroupDialog(selectedInOrder());
  else toast('Drag one or more tab cards onto “Add to group”. Tip: select several first.');
});

dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); dropzone.click(); }
});

// --- Picker dialog ---

function openGroupDialog(tabIds) {
  pendingTabIds = tabIds;
  const n = tabIds.length;
  document.getElementById('group-dialog-title').textContent = `Add ${n} tab${n === 1 ? '' : 's'} to a group`;
  const preview = document.getElementById('group-dialog-preview');
  preview.replaceChildren(
    ...tabIds.slice(0, 6).map((id) => {
      const tab = cards.get(id)?._tab;
      const chip = document.createElement('span');
      chip.className = 'gd-chip';
      chip.innerHTML = '<img alt="" width="14" height="14"><span></span>';
      chip.querySelector('img').src = faviconUrl(tab?.url, 32);
      chip.querySelector('span').textContent = tab?.title || tab?.url || 'Tab';
      return chip;
    }),
    ...(n > 6 ? [Object.assign(document.createElement('span'), { className: 'gd-more', textContent: `+${n - 6} more` })] : [])
  );
  groupSearch.value = '';
  renderGroupOptions();
  groupDialog.showModal();
  groupSearch.focus();
}

function renderGroupOptions() {
  const q = groupSearch.value.trim();
  const ql = q.toLowerCase();
  const sorted = [...groupsCache].sort(groups.byRecentUse);
  const matches = ql ? sorted.filter((g) => g.name.toLowerCase().includes(ql)) : sorted.slice(0, RECENT_GROUPS);
  const exact = sorted.some((g) => g.name.toLowerCase() === ql);
  const pendingKeys = pendingTabIds.map((id) => groups.pageKey(cards.get(id)?._tab?.url || ''));

  groupOptionsLabel.textContent = ql
    ? `${matches.length} group${matches.length === 1 ? '' : 's'} matching “${q}”`
    : sorted.length > RECENT_GROUPS
      ? `Recently used · ${RECENT_GROUPS} of ${sorted.length} (search to see the rest)`
      : sorted.length ? 'Recently used' : 'No groups yet: name your first one above';

  const rows = [];
  if (q && !exact) rows.push({ create: q });
  for (const g of matches) rows.push({ group: g });
  if (!q && !sorted.length) rows.push({ create: '' });

  groupOptions.replaceChildren(
    ...rows.map((row, i) => {
      const li = document.createElement('li');
      li.className = 'gd-option';
      li.setAttribute('role', 'option');
      if (row.create !== undefined) {
        li.classList.add('gd-create');
        li.innerHTML = '<span class="gd-plus">+</span><span class="gd-name"></span>';
        li.querySelector('.gd-name').textContent = row.create ? `Create “${row.create}”` : 'Type a name above to create a group';
      } else {
        const g = row.group;
        const memberKeys = new Set(g.members.map((m) => groups.pageKey(m.url)));
        const allIn = pendingKeys.length && pendingKeys.every((k) => memberKeys.has(k));
        li.style.setProperty('--g', g.color);
        li.innerHTML = `
          <span class="gd-dot"></span>
          <span class="gd-body"><span class="gd-name"></span><span class="gd-meta"></span></span>
          <span class="gd-thumbs"></span>`;
        li.querySelector('.gd-name').textContent = g.name;
        li.querySelector('.gd-meta').textContent =
          `${g.members.length} page${g.members.length === 1 ? '' : 's'} · used ${lastVisitedLabel(g.lastUsed)}` + (allIn ? ' · already added' : '');
        li.querySelector('.gd-thumbs').append(
          ...g.members.slice(0, 3).map((m) => {
            const t = document.createElement('i');
            if (m.thumb) t.style.backgroundImage = `url("${m.thumb}")`;
            return t;
          })
        );
      }
      li.addEventListener('mousemove', () => setOptionIndex(i));
      li.addEventListener('click', () => chooseOption(row));
      li._row = row;
      return li;
    })
  );
  setOptionIndex(0);
}

function setOptionIndex(i) {
  const items = [...groupOptions.children];
  optionIndex = Math.max(0, Math.min(i, items.length - 1));
  items.forEach((li, k) => li.classList.toggle('active', k === optionIndex));
  items[optionIndex]?.scrollIntoView({ block: 'nearest' });
}

groupSearch.addEventListener('input', renderGroupOptions);
groupSearch.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') (e.preventDefault(), setOptionIndex(optionIndex + 1));
  else if (e.key === 'ArrowUp') (e.preventDefault(), setOptionIndex(optionIndex - 1));
  else if (e.key === 'Enter') {
    e.preventDefault();
    const row = groupOptions.children[optionIndex]?._row;
    if (row) chooseOption(row);
  }
});
document.getElementById('group-cancel').addEventListener('click', () => groupDialog.close());
groupDialog.addEventListener('click', (e) => {
  if (e.target === groupDialog) groupDialog.close();
});

async function chooseOption(row) {
  if (row.create === '') return groupSearch.focus();
  const group = row.create !== undefined ? await groups.create(row.create) : row.group;
  const pages = await Promise.all(
    pendingTabIds.map(async (id) => {
      const tab = cards.get(id)?._tab;
      if (!tab?.url) return null;
      const shot = thumbs.get(id)?.dataUrl;
      return { url: tab.url, title: tab.title, thumb: shot ? await shrinkDataUrl(shot, 320) : undefined };
    })
  );
  const { added, already } = await groups.addMembers(group.id, pages.filter(Boolean));
  groupDialog.close();
  clearSelection();
  const msg = added
    ? `Added ${added} tab${added === 1 ? '' : 's'} to ${group.name}` + (already ? ` (${already} already there)` : '')
    : `Already in ${group.name}`;
  toast(msg, { label: 'View', run: () => showGroupsView(group.id) });
}

// Smaller copy of a thumbnail to keep in the group.
async function shrinkDataUrl(dataUrl, width) {
  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const scale = Math.min(1, width / img.naturalWidth);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.naturalWidth * scale);
  canvas.height = Math.round(img.naturalHeight * scale);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.7);
}

// --- Groups view: a grid of folders; open one to see its pages ---

function showGroupsView(folderId = null) {
  sortMode = 'groups';
  localStorage.setItem('sort', sortMode);
  syncSortButtons();
  openFolderId = folderId;
  render().then(() => scrollTo({ top: 0 }));
}

function openFolder(id) {
  openFolderId = id;
  render().then(() => scrollTo({ top: 0 }));
}

function closeFolder() {
  const from = openFolderId;
  openFolderId = null;
  render().then(() => gridEl.querySelector(`.folder[data-group-id="${from}"]`)?.focus());
}

async function renderGroupsView() {
  clearSelection();
  const openTabs = (await chrome.tabs.query({})).filter((t) => !isHiddenUrl(t.url));
  const openByKey = new Map(openTabs.map((t) => [groups.pageKey(t.url), t]));
  const sorted = [...groupsCache].sort(groups.byRecentUse);
  if (openFolderId && !groupsCache.some((g) => g.id === openFolderId)) openFolderId = null;
  document.body.classList.toggle('in-folder', !!openFolderId);

  if (openFolderId) {
    renderFolder(groupsCache.find((g) => g.id === openFolderId), openByKey);
  } else {
    countEl.textContent = `${sorted.length} group${sorted.length === 1 ? '' : 's'}`;
    if (!sorted.length) {
      const empty = document.createElement('div');
      empty.className = 'groups-empty';
      empty.innerHTML = `${dropzone.querySelector('svg').outerHTML}
        <h3>No groups yet</h3>
        <p>Switch to <b>Tab order</b> or <b>Recent</b>, then drag tab cards onto <b>Add to group</b> in the toolbar.
        Select several first to add them together. A tab can be in as many groups as you like.</p>`;
      gridEl.replaceChildren(empty);
      return;
    }
    const wrap = document.createElement('div');
    wrap.className = 'folders';
    wrap.append(...sorted.map((g) => folderTile(g, openByKey)));
    gridEl.replaceChildren(wrap);
  }
  filterGroupsView(searchEl.value.trim().toLowerCase());
}

const byAddedDesc = (a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0);

function folderTile(g, openByKey) {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = 'folder';
  el.dataset.groupId = g.id;
  el.style.setProperty('--g', g.color);
  const members = [...g.members].sort(byAddedDesc);
  const openCount = members.filter((m) => openByKey.has(groups.pageKey(m.url))).length;
  el.innerHTML = `
    <span class="f-back"></span>
    <span class="f-papers"></span>
    <span class="f-front">
      <span class="f-name"></span>
      <span class="f-meta"></span>
    </span>
    <span class="f-match" hidden></span>`;
  // Up to three of the newest pages peek out of the folder.
  el.querySelector('.f-papers').append(
    ...members.slice(0, 3).reverse().map((m) => {
      const p = document.createElement('span');
      p.className = 'f-paper';
      const openTab = openByKey.get(groups.pageKey(m.url));
      const shot = (openTab && thumbs.get(openTab.id)?.dataUrl) || m.thumb;
      if (shot) p.style.backgroundImage = `url("${shot}")`;
      else p.append(Object.assign(document.createElement('img'), { src: faviconUrl(m.url, 32), alt: '' }));
      return p;
    })
  );
  el.querySelector('.f-name').textContent = g.name;
  el.querySelector('.f-meta').textContent = members.length
    ? `${members.length} page${members.length === 1 ? '' : 's'}${openCount ? ` · ${openCount} open` : ''}`
    : 'Empty';
  el.title = `${g.name}\nUsed ${lastVisitedLabel(g.lastUsed)}`;
  el.dataset.search = g.name.toLowerCase();
  el._members = members.map((m) => `${m.title} ${m.url}`.toLowerCase());
  el.addEventListener('click', () => openFolder(g.id));
  return el;
}

function renderFolder(g, openByKey) {
  const members = [...g.members].sort(byAddedDesc);
  const openCount = members.filter((m) => openByKey.has(groups.pageKey(m.url))).length;
  countEl.textContent = `${members.length} page${members.length === 1 ? '' : 's'}`;
  const section = document.createElement('section');
  section.className = 'group-section';
  section.dataset.groupId = g.id;
  section.style.setProperty('--g', g.color);
  section.innerHTML = `
    <div class="group-head">
      <button type="button" class="g-back" title="All groups (Esc)">‹ Groups</button>
      <span class="g-crumb">/</span>
      <span class="g-dot"></span>
      <h3 class="g-name" title="Click to rename" spellcheck="false"></h3>
      <span class="g-meta"></span>
      <div class="g-actions">
        <button type="button" data-act="open-all">Open all</button>
        <button type="button" data-act="delete">Delete group</button>
      </div>
    </div>
    <div class="cards"></div>`;
  section.querySelector('.g-back').addEventListener('click', closeFolder);
  const nameEl = section.querySelector('.g-name');
  nameEl.textContent = g.name;
  section.querySelector('.g-meta').textContent =
    `${members.length} page${members.length === 1 ? '' : 's'} · ${openCount} open · newest first`;

  // Rename in place.
  nameEl.addEventListener('click', () => {
    nameEl.contentEditable = 'plaintext-only';
    nameEl.focus();
    document.getSelection().selectAllChildren(nameEl);
  });
  nameEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') (e.preventDefault(), nameEl.blur());
    if (e.key === 'Escape') (e.stopPropagation(), (nameEl.textContent = g.name), nameEl.blur());
  });
  nameEl.addEventListener('blur', () => {
    nameEl.contentEditable = 'false';
    if (nameEl.textContent.trim() && nameEl.textContent.trim() !== g.name) groups.rename(g.id, nameEl.textContent);
    else nameEl.textContent = g.name;
  });

  section.querySelector('[data-act="open-all"]').addEventListener('click', async () => {
    const closed = members.filter((m) => !openByKey.has(groups.pageKey(m.url)));
    for (const m of closed) await chrome.tabs.create({ url: m.url, active: false, windowId: currentWindowId ?? undefined });
    groups.touch(g.id);
    toast(closed.length ? `Opened ${closed.length} tab${closed.length === 1 ? '' : 's'} from ${g.name}` : `All of ${g.name} is already open`);
  });
  section.querySelector('[data-act="delete"]').addEventListener('click', async () => {
    const removed = await groups.remove(g.id);
    openFolderId = null;
    toast(`Deleted ${g.name} (tabs stay open)`, { label: 'Undo', run: () => groups.restore(removed) });
  });

  const cardsEl = section.querySelector('.cards');
  if (members.length) cardsEl.append(...members.map((m) => memberCard(g, m, openByKey.get(groups.pageKey(m.url)))));
  else cardsEl.innerHTML = '<p class="folder-empty">This group is empty. Drag tab cards onto <b>Add to group</b> to fill it.</p>';
  gridEl.replaceChildren(section);
}

function memberCard(g, m, openTab) {
  const el = cardTpl.content.firstElementChild.cloneNode(true);
  el.classList.add('member-card');
  el._page = { url: m.url, title: m.title };
  el.classList.toggle('is-open', !!openTab);
  el.querySelector('.select').remove();
  el.querySelector('.title').textContent = openTab?.title || m.title;
  el.querySelector('.host').textContent = hostOf(m.url);
  el.querySelector('.when').textContent = openTab ? 'Open' : `Added ${lastVisitedLabel(m.addedAt)}`;
  el.querySelector('.favicon').src = faviconUrl(m.url, 32);
  el.querySelector('.big-favicon').src = faviconUrl(m.url, 64);
  const shot = (openTab && thumbs.get(openTab.id)?.dataUrl) || m.thumb;
  if (shot) {
    el.querySelector('.shot').src = shot;
    el.classList.add('has-shot');
  }
  const others = (groupsByPage.get(groups.pageKey(m.url)) ?? []).filter((x) => x.id !== g.id);
  const dots = el.querySelector('.gdots');
  dots.title = others.length ? `Also in ${others.map((x) => x.name).join(', ')}` : '';
  dots.append(...others.slice(0, 4).map((x) => Object.assign(document.createElement('i'), { style: `--g:${x.color}` })));
  el.dataset.search = `${m.title} ${m.url}`.toLowerCase();
  el.title = openTab ? `Switch to: ${openTab.title}` : `Open: ${m.title}\n${m.url}`;
  const close = el.querySelector('.close');
  close.title = close.ariaLabel = `Remove from ${g.name}`;
  close.addEventListener('click', (e) => {
    e.stopPropagation();
    groups.removeMember(g.id, m.url);
    toast(`Removed from ${g.name}`, { label: 'Undo', run: () => groups.addMembers(g.id, [m]) });
  });
  const open = () => {
    groups.touch(g.id);
    if (openTab) activate(openTab.id, openTab.windowId);
    else chrome.tabs.create({ url: m.url, windowId: currentWindowId ?? undefined });
  };
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') open();
  });
  return el;
}

function filterGroupsView(q) {
  const terms = q.split(/\s+/).filter(Boolean);
  // Folder grid: match on the group name or any page in it.
  for (const f of gridEl.querySelectorAll('.folder')) {
    const nameHit = terms.every((t) => f.dataset.search.includes(t));
    const hits = terms.length ? f._members.filter((s) => terms.every((t) => s.includes(t))).length : 0;
    f.hidden = !nameHit && !hits;
    const badge = f.querySelector('.f-match');
    badge.hidden = !hits;
    badge.textContent = `${hits} match${hits === 1 ? '' : 'es'}`;
  }
  // Open folder: filter its pages.
  for (const el of gridEl.querySelectorAll('.member-card')) el.hidden = !terms.every((t) => el.dataset.search.includes(t));
}

// ---------- Favourites ----------
//
// Star any card (open, closed, or in a group) to keep the page in Favourites.
// Stars follow the page URL, so a favourite outlives its tab.

async function loadFavourites() {
  favsCache = await favourites.all();
  favKeys = new Set(favsCache.map((f) => groups.pageKey(f.url)));
}

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.favourites) return;
  await loadFavourites();
  if (sortMode === 'favourites') renderFavouritesView();
  else syncStars();
});

const cardUrl = (el) => el._tab?.url || el._tab?.pendingUrl || el._page?.url || '';

function setStarred(el, on) {
  el.classList.toggle('starred', on);
  const star = el.querySelector('.star');
  if (!star) return;
  star.setAttribute('aria-pressed', String(on));
  star.title = on ? 'Remove from favourites (S)' : 'Add to favourites (S)';
  star.ariaLabel = on ? 'Remove from favourites' : 'Add to favourites';
}

function syncStars() {
  for (const el of gridEl.querySelectorAll('.card')) setStarred(el, favKeys.has(groups.pageKey(cardUrl(el))));
}

async function pageForCard(el) {
  const url = cardUrl(el);
  const title = el._tab?.title || el._page?.title || url;
  const src = (el._tab && thumbs.get(el._tab.id)?.dataUrl) || (el.classList.contains('has-shot') && el.querySelector('.shot').src);
  const thumb = src ? await shrinkDataUrl(src, 320).catch(() => undefined) : undefined;
  return { url, title, thumb };
}

async function toggleStar(el) {
  const url = cardUrl(el);
  if (!url) return;
  if (favKeys.has(groups.pageKey(url))) {
    setStarred(el, false);
    const removed = await favourites.remove(url);
    if (removed) toast('Removed from favourites', { label: 'Undo', run: () => favourites.restore(removed) });
  } else {
    setStarred(el, true);
    el.classList.add('just-starred');
    setTimeout(() => el.classList.remove('just-starred'), 600);
    await favourites.add([await pageForCard(el)]);
  }
}

async function starSelected() {
  const els = selectedInOrder().map((id) => cards.get(id)).filter(Boolean);
  const pages = await Promise.all(els.map(pageForCard));
  const added = await favourites.add(pages);
  toast(added ? `Starred ${added} tab${added === 1 ? '' : 's'}` : 'Already in favourites', {
    label: 'View',
    run: () => switchView('favourites'),
  });
  clearSelection();
}

// Clicks on a star never reach the card underneath.
gridEl.addEventListener(
  'click',
  (e) => {
    const star = e.target.closest('.star');
    if (!star) return;
    e.stopPropagation();
    e.preventDefault();
    toggleStar(star.closest('.card'));
  },
  true
);

async function renderFavouritesView() {
  clearSelection();
  const openTabs = (await chrome.tabs.query({})).filter((t) => !isHiddenUrl(t.url));
  const openByKey = new Map(openTabs.map((t) => [groups.pageKey(t.url), t]));
  if (sortMode !== 'favourites') return;
  countEl.textContent = `${favsCache.length} favourite${favsCache.length === 1 ? '' : 's'}`;
  if (!favsCache.length) {
    const empty = document.createElement('div');
    empty.className = 'favs-empty';
    empty.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.75 5.58 6.16.9-4.46 4.34 1.05 6.13L12 16.86l-5.5 2.9 1.05-6.14L3.1 9.28l6.15-.9z"/></svg>
      <h3>No favourites yet</h3>
      <p>Hover over any tab card and click the <b>star</b> (or press <b>S</b> on a focused card).
      Starred pages stay here even after you close them.</p>`;
    gridEl.replaceChildren(empty);
    return;
  }
  const list = Object.assign(document.createElement('div'), { className: 'cards' });
  list.append(...favsCache.map((f) => favouriteCard(f, openByKey.get(groups.pageKey(f.url)))));
  gridEl.replaceChildren(list);
  filterFavourites(searchEl.value.trim().toLowerCase());
}

function favouriteCard(f, openTab) {
  const el = cardTpl.content.firstElementChild.cloneNode(true);
  el.classList.add('fav-card', 'starred');
  el.classList.toggle('is-open', !!openTab);
  el._page = { url: f.url, title: f.title };
  el.querySelector('.select').remove();
  el.querySelector('.close').remove();
  setStarred(el, true);
  el.querySelector('.title').textContent = openTab?.title || f.title;
  el.querySelector('.host').textContent = hostOf(f.url);
  el.querySelector('.when').textContent = openTab ? 'Open' : `Starred ${lastVisitedLabel(f.addedAt)}`;
  el.querySelector('.favicon').src = faviconUrl(f.url, 32);
  el.querySelector('.big-favicon').src = faviconUrl(f.url, 64);
  const shot = (openTab && thumbs.get(openTab.id)?.dataUrl) || f.thumb;
  if (shot) {
    el.querySelector('.shot').src = shot;
    el.classList.add('has-shot');
  }
  const inGroups = groupsByPage.get(groups.pageKey(f.url)) ?? [];
  const dots = el.querySelector('.gdots');
  dots.title = inGroups.length ? `In ${inGroups.map((g) => g.name).join(', ')}` : '';
  dots.append(...inGroups.slice(0, 4).map((g) => Object.assign(document.createElement('i'), { style: `--g:${g.color}` })));
  el.dataset.search = `${f.title} ${f.url}`.toLowerCase();
  el.title = openTab ? `Switch to: ${openTab.title}` : `Open: ${f.title}\n${f.url}`;
  const open = () =>
    openTab ? activate(openTab.id, openTab.windowId) : chrome.tabs.create({ url: f.url, windowId: currentWindowId ?? undefined });
  el.addEventListener('click', open);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') open();
  });
  return el;
}

function filterFavourites(q) {
  const terms = q.split(/\s+/).filter(Boolean);
  let visible = 0;
  for (const el of gridEl.querySelectorAll('.fav-card')) {
    el.hidden = !terms.every((t) => el.dataset.search.includes(t));
    if (!el.hidden) visible++;
  }
  let empty = gridEl.querySelector('.empty');
  if (favsCache.length && !visible) {
    empty ??= gridEl.appendChild(Object.assign(document.createElement('div'), { className: 'empty' }));
    empty.textContent = 'No favourites match your filter.';
  } else empty?.remove();
}
