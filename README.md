# Tab Grid

A Chrome extension that shows all your open tabs as a grid of live thumbnails.
Click the toolbar button (or press **Alt+Shift+G**) to open the grid; click it again to close
the grid and return to the tab you were on.

## Features

- Thumbnail of every tab, grouped by window (current window first). Chrome's own `chrome://` pages are left out
- Sort by tab order (rightmost tab first) or by **last visited** (most recent first). Every card shows "5 min ago"
  for the last 12 hours and the exact time beyond that ("Yesterday 4:10 PM")
- Kept up to date automatically: thumbnails refresh when you switch to a tab, when it
  finishes loading, when its window gains focus, and every 30 seconds for visible tabs
- The grid updates live as tabs open, close, move, or change title
- Click a card to jump to that tab; × or middle-click to close it
- **Duplicates**: when the same page is open more than once, a toolbar button opens a list
  of those pages (one row each, with a thumbnail and how many copies are open). Close
  them from there: the copy you used most recently stays open, pinned copies are never
  closed, and you can untick pages to skip. Undo brings them back
- **Select several tabs**: click the round check on a card, Cmd/Ctrl-click, or Shift-click
  for a range (Cmd/Ctrl+A selects all). Then close them or move them to a new window.
  Esc clears the selection
- **Closed** (fourth option in the switch): every tab closed in the last 90 days, newest
  first and grouped by day, with thumbnails; the search box filters them. Click one to
  reopen it (recent ones come back with their back/forward history). On the main page,
  a search that matches closed tabs shows a one-line link to them instead of the cards.
  Stored locally in IndexedDB and pruned automatically
- **Favourites**: hover over a card and click the star (or press `S` on a focused card, or
  select several and choose **Star**). Stars follow the page, so a favourite stays after
  its tab closes. The **Favourites** view (fifth option in the switch) shows them newest
  first: click to switch to an open one or reopen a closed one, click the star to remove it
  (with Undo). You can also star pages from the Closed view or inside a group
- **Groups**: drag one or more cards onto the **Add to group** button in the toolbar to
  pick a group. The picker shows your 10 most recently used groups, and the search finds
  the rest or creates a new group. A page can be in several groups; coloured dots on a card
  show which. The **Groups** view (third option in the sort switch) shows each group as a
  folder, with its newest pages peeking out; the search box finds folders by name or by the
  pages inside. Open a folder to see its pages, newest first: click to switch to or reopen a
  page, **Open all**, rename the group by clicking its name, and remove pages or delete the
  group with Undo. Esc goes back to the folders. Groups are saved in
  the extension's local storage, separate from Chrome's own tab groups
- Filter by title or URL (`/` to focus the search, `Enter` to open the first match)
- `Esc` clears the filter, or closes the grid and returns to the tab you came from
- Arrow keys move between cards, `Enter` opens, `Delete` closes
- **Capture missing** briefly switches through tabs that have no thumbnail yet to grab one
- Light and dark mode

## Install (unpacked)

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and pick this folder
4. Pin **Tab Grid** from the puzzle-piece menu so its button stays on the toolbar

After editing the code, click the reload icon on the extension's card in `chrome://extensions`.

## How it works

Chrome only lets extensions screenshot the *visible* tab in each window
(`chrome.tabs.captureVisibleTab`), so a tab gets a thumbnail once you've looked at it.
Tabs you haven't visited since installing show their favicon until then — or use
**Capture missing**.

- `history.js` — the 90-day closed-tab log (IndexedDB), shared by the worker and the grid.
- `background.js` — service worker: captures, downscales (480px JPEG), and stores
  thumbnails in `chrome.storage.local` keyed by tab id; prunes them when tabs close and
  re-matches them by URL after a browser restart.
- `grid.html` / `grid.js` / `grid.css` — the grid page; listens to tab events and
  storage changes to stay current.
- `scripts/make_icons.py` — regenerates the toolbar icons.

Pages Chrome doesn't let extensions capture (`chrome://` pages, the Chrome Web Store,
other extensions' pages) show a favicon placeholder.

## Permissions

- `tabs`, `<all_urls>` — read tab titles/URLs and capture the visible tab
- `storage`, `unlimitedStorage` — keep thumbnails locally (nothing leaves your machine)
- `alarms` — periodic refresh
- `favicon` — show site icons
- `sessions` — list and reopen recently closed tabs
