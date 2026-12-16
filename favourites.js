// Favourites: starred pages, kept by URL so they stay starred after the tab
// closes (open one again from the Favourites view).
//
// Stored in chrome.storage.local under "favourites":
//   [{ url, title, thumb?, addedAt }]   (newest first)

import { pageKey } from './groups.js';

const KEY = 'favourites';

export async function all() {
  return (await chrome.storage.local.get(KEY))[KEY] ?? [];
}

let op = Promise.resolve();
function update(fn) {
  const run = op.then(async () => {
    const favs = await all();
    const result = await fn(favs);
    await chrome.storage.local.set({ [KEY]: favs });
    return result;
  });
  op = run.catch((e) => console.error('Updating favourites failed', e));
  return run;
}

// pages: [{ url, title, thumb? }]. Returns how many were newly starred.
export function add(pages) {
  return update((favs) => {
    const have = new Set(favs.map((f) => pageKey(f.url)));
    let added = 0;
    for (const p of pages) {
      const key = pageKey(p.url);
      if (!p.url || have.has(key)) continue;
      have.add(key);
      favs.unshift({ url: p.url, title: p.title || p.url, ...(p.thumb && { thumb: p.thumb }), addedAt: Date.now() });
      added++;
    }
    return added;
  });
}

// Returns the removed entry (for Undo), or null.
export function remove(url) {
  return update((favs) => {
    const i = favs.findIndex((f) => pageKey(f.url) === pageKey(url));
    return i === -1 ? null : favs.splice(i, 1)[0];
  });
}

export function restore(entry) {
  return update((favs) => {
    if (favs.some((f) => pageKey(f.url) === pageKey(entry.url))) return;
    favs.push(entry);
    favs.sort((a, b) => b.addedAt - a.addedAt);
  });
}
