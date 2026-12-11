// Groups: named collections of pages, owned by the extension (not Chrome's tab
// groups), so a tab can be in several groups and a group outlives its tabs.
//
// Stored in chrome.storage.local under "groups":
//   [{ id, name, color, createdAt, lastUsed,
//      members: [{ url, title, thumb?, addedAt }] }]
// lastUsed changes when tabs are added or a page is opened from the group.

const KEY = 'groups';
export const COLORS = ['#2f6feb', '#188038', '#a142f4', '#e8710a', '#d93025', '#007b83', '#b5179e', '#5f6368'];

// Same page = same URL ignoring the #fragment and a trailing slash.
export function pageKey(url) {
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

export async function all() {
  return (await chrome.storage.local.get(KEY))[KEY] ?? [];
}

let op = Promise.resolve();
function update(fn) {
  const run = op.then(async () => {
    const groups = await all();
    const result = await fn(groups);
    await chrome.storage.local.set({ [KEY]: groups });
    return result;
  });
  op = run.catch((e) => console.error('Updating groups failed', e));
  return run;
}

export function create(name) {
  return update((groups) => {
    const now = Date.now();
    const used = new Set(groups.map((g) => g.color));
    const color = COLORS.find((c) => !used.has(c)) ?? COLORS[groups.length % COLORS.length];
    const group = { id: crypto.randomUUID(), name: name.trim() || 'Untitled group', color, createdAt: now, lastUsed: now, members: [] };
    groups.push(group);
    return group;
  });
}

// pages: [{ url, title, thumb? }]. Returns { added, already }.
export function addMembers(groupId, pages) {
  return update((groups) => {
    const g = groups.find((x) => x.id === groupId);
    if (!g) return { added: 0, already: 0 };
    let added = 0;
    let already = 0;
    for (const p of pages) {
      const existing = g.members.find((m) => pageKey(m.url) === pageKey(p.url));
      if (existing) {
        already++;
        existing.title = p.title || existing.title;
        if (p.thumb) existing.thumb = p.thumb;
      } else {
        g.members.unshift({ url: p.url, title: p.title || p.url, thumb: p.thumb, addedAt: Date.now() });
        added++;
      }
    }
    g.lastUsed = Date.now();
    return { added, already };
  });
}

export function removeMember(groupId, url) {
  return update((groups) => {
    const g = groups.find((x) => x.id === groupId);
    if (g) g.members = g.members.filter((m) => pageKey(m.url) !== pageKey(url));
  });
}

export function rename(groupId, name) {
  return update((groups) => {
    const g = groups.find((x) => x.id === groupId);
    if (g && name.trim()) g.name = name.trim();
  });
}

export function touch(groupId) {
  return update((groups) => {
    const g = groups.find((x) => x.id === groupId);
    if (g) g.lastUsed = Date.now();
  });
}

export function remove(groupId) {
  return update((groups) => {
    const i = groups.findIndex((x) => x.id === groupId);
    return i === -1 ? null : groups.splice(i, 1)[0];
  });
}

export function restore(group) {
  return update((groups) => {
    if (!groups.some((g) => g.id === group.id)) groups.push(group);
  });
}

export const byRecentUse = (a, b) => b.lastUsed - a.lastUsed;
