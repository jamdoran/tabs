// Tab Grid page: renders every open tab as a card and keeps it in sync with
// tab events and the thumbnails stored by the service worker.

const gridEl = document.getElementById('grid');
const countEl = document.getElementById('count');
const searchEl = document.getElementById('search');
const groupEl = document.getElementById('group');
const sortEl = document.getElementById('sort');
const captureBtn = document.getElementById('capture');
const progressEl = document.getElementById('progress');
const cardTpl = document.getElementById('card-tpl');

const GRID_URL = chrome.runtime.getURL('grid.html');
const cards = new Map(); // tabId -> card element
const thumbs = new Map(); // tabId -> { dataUrl, ts, url }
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
    activate(Number(el.dataset.tabId), Number(el.dataset.windowId));
  });
  el.addEventListener('auxclick', (e) => {
    if (e.button === 1) {
      e.preventDefault();
      closeTab(Number(el.dataset.tabId));
    }
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') activate(Number(el.dataset.tabId), Number(el.dataset.windowId));
    if (e.key === 'Delete' || e.key === 'Backspace') closeTab(Number(el.dataset.tabId));
  });
  el.querySelector('.close').addEventListener('click', (e) => {
    e.stopPropagation();
    closeTab(Number(el.dataset.tabId));
  });
  cards.set(tab.id, el);
  return el;
}

function updateCard(el, tab) {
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
  const badgeEl = el.querySelector('.badges');
  const badgeKey = badges.join('|');
  if (badgeEl.dataset.key !== badgeKey) {
    badgeEl.dataset.key = badgeKey;
    badgeEl.replaceChildren(
      ...badges.map((b) => {
        const s = document.createElement('span');
        s.className = 'badge';
        s.textContent = b;
        return s;
      })
    );
  }

  applyThumb(el, tab.id);
}

function applyThumb(el, tabId) {
  const t = thumbs.get(tabId);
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
  if (e.key === 'Escape') {
    e.preventDefault();
    if (searchEl.value) {
      searchEl.value = '';
      applyFilter();
      searchEl.focus();
    } else {
      closeGrid();
    }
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
})();
