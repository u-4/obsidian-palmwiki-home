# Changelog

## 1.18.3 — 2026-12-13

- Accept a short press on either phone startup button on release, before the temporary header can disappear between the release and a synthesized click. Ignore the duplicate click, cancelled gestures, long presses and drags. Keep regular buttons and keyboard activation unchanged.
- Record the first press time during startup in memory. Check cancellation and one-shot dispatch in 138 automated tests.

## 1.18.2 — 2026-12-13

- Keep the two startup icons in one row even before plugin CSS loads. Distinguish a loading search from an empty result and suppress duplicate search screens while loading.
- If tapped during startup, show the first Home and Search request times in the existing local timing panel. No queries or note details are recorded.
- Keep one Home request across phone header changes. Cancel pending searches on input edits or IME composition. Verify these transitions with 136 automated tests in total.

## 1.18.1 — 2026-12-13

- Offer Home and Search inside the temporary phone header if Obsidian exposes one. Only our own two buttons accept taps. The first Home request waits for its tab, search accepts text while the vault finishes loading, and the early controls are removed at layout readiness or unload.
- Cover repeated requests, changed queries, cancellation and unload in 131 automated tests.

## 1.18.0 — 2026-12-13

- On mobile, mount Home and Search on the current view's existing navigation header as soon as it is available. Keep background tabs, vault events and idle warmup on the normal startup path. If the Home file isn't known yet, wait for layout before creating it and cancel a pending request on another selection.
- Show in-memory load, button registration and workspace timing under a collapsed disclosure in mobile settings. These times measure registration, not first paint.
- Keep title and alias batches current across renames, additions, removals and metadata changes. Refresh an open search on its next query without rescanning on every keystroke.
- Restart only an obsolete in-progress link calculation. Keep the existing ranking and five-minute policy for already cached ranks.
- Verified with 127 automated tests, including simulated startup on mobile and desktop.

## 1.17.0 — 2026-12-06

- Configurable initial card count on Home (setting 「最初に表示するカード件数」): default raised from 24 to 40, selectable among 24 / 40 / 60 / 80 / 100.
- Lighter startup with idle search warmup: startup stays zero-work; after a 5 s delay, all platforms prewarm lightweight metadata in small slices (`searchFoldTable()`, incremental `searchableNotes` title/alias cache, backlinks, and chunked PageRank). After 10 s on desktop only (`!Platform.isMobile`), gently warms Obsidian's own bounded `cachedRead` cache (16 files per slice, paused while hidden or searching) without PalmWiki Home storing any note text, so the first body search matches subsequent searches.
- Faster cold body search on desktop: increased body-search concurrency to 12 workers on desktop while keeping 4 on mobile.
- Lower idle overhead and cleaner CSS: `CardPopover` detaches its `document` listeners when no Home views are open and short-circuits when idle; replaced `:has()` header selectors with `.view-header.palmwiki-has-nav` and added `contain: layout style` to `.palmwiki-lite-card`.
- Checked with 112 automated tests (`npm test`).

## 1.16.1 — 2026-12-06

- Smoother Home scrolling: when `IntersectionObserver` is available, scrolling no longer calls `getBoundingClientRect()` on every card or re-checks `firstImage()` on already-visible cards. Long-press scroll cancellation now uses one shared handler instead of one scroll listener per card.
- Faster link-rank (PageRank) calculation: switched to flat typed-array adjacency (CSR) with two reused `Float64Array` buffers, producing identical ranks with lower CPU time and allocation overhead.
- Faster body search and preview highlights: `searchFoldTable()` skips non-folding Unicode blocks (verified equal across `0..0x2ffff`), `searchPretest()` checks up to 8 most selective characters with plain `includes()` before regexes, and `matchRanges()` skips non-matching text nodes before per-character mapping.
- Faster unified search and card hover popovers: `complementWords()` caches normalized Various Complements buckets in a `WeakMap`, `matchNotes()` avoids per-note array spread allocations, and `CardPopover.related()` and `scopeMembers()` use a lazy backlinks map cleared when links re-resolve.
- Scoped Home background scans update only the status line when hit counts have not changed.
- Checked with 108 automated tests (`npm test`) and interleaved A/B benchmarks on a 10,394-note synthetic vault; not yet tried in Obsidian on Mac, iPhone, or iPad.

## 1.16.0 — 2026-10-14

- Lighter while Obsidian Sync brings in attachments: their events are handled together every 0.5 s, and only cards showing a changed file, or whose embeds name one, look for their first image again (before, every card did, for every file).
- When links change, a chosen Project/Area's notes are worked out again only if a changed note can change them (the Project note, a note in it, a note linking to it or linked from it, a note with its tag or its name). A Home in a hidden tab, or with the app in the background, catches up when it shows again. The link rank is kept after link changes while under 5 minutes old and the number of notes and links is the same.
- Body search while typing: reading starts once typing pauses (0.3 s) and the earlier search stops at once; the list of notes is made once per screen; words that only narrow a finished search (「せい」 → 「せいび」, 「せいび」 → 「せいび 機器」) read only its hits again. A quick check on the raw text rules out notes before they are normalized, with the same results (tests cover kana, width, voicing marks and compatibility characters). The list is no longer re-sorted and redrawn while only the count moves.
- 「この中を検索」: with a Project/Area chosen on the Home, the unified search offers a body search over just its notes (linked either way, or tagged with its name).
- Going back to Home in the same tab puts the list where it was (the same card at the top, as many cards shown). The Home button still starts at the top. Kept in memory only.
- Checked with the automated tests (`npm test`, 105 tests) only; not yet tried in Obsidian on the Mac, iPhone or iPad.

## 1.15.1 — 2026-10-14

- Cmd+Shift+V with an X post URL hands it to PalmWiki X posts when that plugin is on (a card image with the text folded inside); without it the URL is pasted.
## 1.15.0 — 2026-10-14

- Pasting as in Cosense (setting 「Cosense に近い貼り付け」, on by default):
  - Pasting several lines on a quote line (`> `) keeps every pasted line in the quote. Obsidian still does the paste itself, so copied web pages still become Markdown; the added lines then get the same `> ` (an empty line gets `>` so the quote does not break).
  - A YouTube URL pasted alone on an empty line (list and quote marks are fine) becomes Obsidian's embed, `![](URL)`, which shows the thumbnail and plays in place. Shorts and live URLs are given as `watch?v=` URLs, the form the embed reads.
  - Cmd+Shift+V in a note: a URL becomes a link titled with the page's name (og:title, else <title>; the page's own charset is honored). The URL goes in at once and is replaced when the page answers, unless it was edited meanwhile. Text that is not a URL is pasted plain, as Obsidian's paste without formatting does, staying in a quote. X posts are pasted as the URL for now. On iPhone and iPad the command 「Paste URL as titled link」 does the same.

## 1.14.2 — 2026-10-13

- Both search screens use the note background on every device. On phones and tablets Obsidian gives prompts the secondary background with a blur; with the Cosense-style snippet that is the blue canvas, so on the iPad the large two-pane screen showed the notes behind it and the text was hard to read.

## 1.14.1 — 2026-10-13

- Highlight only matches in note text: the excerpt in body-search results and the body of the previews. Titles (title matches, result titles, preview titles) and aliases are no longer highlighted.

## 1.14.0 — 2026-10-13

- Omnisearch integration removed (the owner's decision: its in-memory index made Obsidian restart on the iPhone, and the link-rank body search replaces it). Gone: the preview pane on Omnisearch's screen, the hand-off of body search to Omnisearch or Obsidian's search, and the settings for the search-button mode, the external search command, the body-search target, "no Omnisearch on phones" and the Omnisearch preview. The search icon and Cmd+G always open the unified search.
- Search settings reorganized under a 検索 heading: body-search order, the two link-rank options, folders left out of search (now also the body search's), and one preview toggle for both search screens. The page-switcher command stays (Obsidian's quick switcher when none is chosen).
- Highlights now have a visible fill of their own: some themes leave `--text-highlight-bg` empty, so the marks in previews did not show, and list highlights were only bold.

## 1.13.3 — 2026-10-13

- Highlight the search words: in the title and alias of title matches on the unified search, in the title and excerpt of body-search results (Obsidian's own suggestion highlight), and in the preview of both screens (its title too). Matching folds hiragana/katakana and full/half width as the search does, so 「セイビ」 and 「ｾｲﾋﾞ」 are marked for 「せいび」.

## 1.13.2 — 2026-10-13

- The link rank counts links to pages that do not exist (`[[語]]` with no note, common in notes from Cosense): such an empty page passes its rank back to the notes linking to it, so notes sharing a `[[語]]` are connected, as in Cosense.
- Two settings for the link-rank order, both on by default: links from daily notes count for a quarter (they point at everything mentioned that day), and notes in folders set to sort lower (default `04_Archives`, `90_象の墓場`) keep a tenth of their rank.

## 1.13.1 — 2026-10-13

- In the link-rank order, notes that link to the search word come first: a link to a page named exactly the word (`[[レシピ]]`, even an empty page), then a link whose page name starts or ends with it (`[[しそバターレシピ]]`), then the rest, including a word in the middle of another (クリオプレシピテート, even when linked). The result line says why. Uses the links Obsidian already keeps; no note text is read for this.

## 1.13.0 — 2026-10-13

- Body search of its own. In the unified search, the body-search row (Enter) now opens a PalmWiki Home screen that reads the notes and lists those containing every word, ordered by link rank (PageRank over Obsidian's resolved links, as Cosense orders pages). Title matches stay where they were, on the unified search before it. Hiragana/katakana and full/half width are folded as in the title search. Note text is not kept: only a one-line excerpt per hit, so nothing stays in memory between searches. The first line shows progress, then the count and how long the search took.
- The screen has the same side preview as the unified search, marking the words. Settings: the body-search target (this screen, or Omnisearch / Obsidian's search as before), the order (link rank by default, newest first, or by name) and the preview (on by default).

## 1.12.8 — 2026-10-13

- New setting right under the search-button mode: "Don't use Omnisearch on phones and tablets" (on by default). On mobile, body search and an Omnisearch search command open Obsidian's own search, even where Omnisearch is enabled, because Omnisearch rebuilds its whole index in memory at every start on iOS.

## 1.12.7 — 2026-10-13

- When the search or page-switcher command chosen in settings belongs to a plugin that is turned off on this device, open Obsidian's own search or quick switcher instead of asking to choose a command. The body-search hand-off also falls back to the core search command when its API is not available.

## 1.12.6 — 2026-10-13

- When Omnisearch is turned off on a device (the iPhone, to save memory), the body-search row hands the words to Obsidian's own search instead, and says so.
- Narrow screens (760px and below) no longer build the search preview pane at all, in the unified search or on Omnisearch's screen, so no note is read or rendered for a pane that is hidden there.

## 1.12.5 — 2026-10-12

- Fix Open note in the touch preview: pass its actual click event to Obsidian instead of a plain object, so the preview opens the note instead of only closing. The regression test now checks the event method required by Obsidian.

## 1.12.4 — 2026-10-12

- On touch devices, hold a Home card for half a second to read its preview in a native modal, with explicit Open note and Close buttons. Short taps still open notes; movement, scrolling and interrupted touches cancel the hold. Mouse previews keep their existing settings.

## 1.12.3 — 2026-10-12

- Start card hover previews only on devices reporting hover and a fine pointer, matching 2hop-links-plus. Touch-generated mouse events no longer open desktop previews when tapping a Home card.

## 1.12.2 — 2026-10-12

- Apply the two-pane search layout only on wide screens. Narrow screens retain Obsidian's native prompt height and result scrolling, keeping the bottom search input reachable when many results are shown.

## 1.12.1 — 2026-10-12

- Keep Home and search inside the standard header on phones, even when Obsidian hides its back/forward buttons. The separate toolbar no longer sits above the header in the status-bar/notch area.
- On phones, use icon-only buttons with the standard touch target size, and retain the native header group widths so the sidebar and note actions keep their space. Desktop header placement is unchanged.

## 1.12.0 — 2026-10-04

- Projects and Areas also take in notes tagged with their name or an alias — `#サブスク`, or a part of a nested tag such as `#PKM/サブスク` — compared after NFKC and lower case, ignoring spaces, `_` and `-`. Tags come from Obsidian's metadata cache (body and frontmatter); no note is read. Checkbox 「同じ名前のタグが付いたノートも」, on by default. The heading reads 「…」とつながるノート.

## 1.11.2 — 2026-10-04

- Clicking a Home card closes its popups. Opening a note in the same tab already did (the home view goes away); Cmd+click opens a new tab and left them over it.
- README: the short pause between Home and a note is how Obsidian switches a tab between a Bases view and a note.

## 1.11.1 — 2026-10-04

- Going between Home and a note no longer flashes 「ファイルがありません」 in the header and the tab. Switching between a Bases view and a note makes a new view, which shows no file while it loads (tens of ms); the name of the file being opened is shown meanwhile. `WorkspaceLeaf.prototype.setViewState` and `FileView.prototype.getDisplayText` are wrapped while the plugin is loaded (unwrapped on unload, or switched off if another plugin wrapped them later). Back/forward goes through the same path. The wait itself is Obsidian building the editor; keeping Home in its own tab would avoid it but changes how Home works, so it is left as an option.

## 1.11.0 — 2026-10-04

- The header shows the Vault's name with an icon (opens Home) and a search icon; the 移動 button is gone (the unified search covers switching; `Open page switcher` stays as a command). New settings 「Home ボタンの表示名」 (empty = the Vault's name) and 「Home ボタンのアイコン」 (11 Lucide icons).
- The page title stays centred over the whole header: the header's two sides get equal room. When the left side would not fit in its half beside the title, the Home button shows its icon only (the title comes first), measured live instead of the fixed 760 px.
- The unified search is the regular search now: the default for 「検索ボタンの動き」 (「統合検索」 / 「外部の検索コマンド」), and the command is `Open unified search`.

## 1.10.0 — 2026-10-04

- Home / 検索 / 移動 move into the note's header, right after Obsidian's back/forward buttons, as header buttons (`clickable-icon`, so the theme styles them like the native ones) instead of a white strip above it. Below a header width of 760 px they show icons only (tooltips keep the names). Where the header has no back/forward buttons shown (e.g. a phone layout), the strip above the view stays as before.

## 1.9.2 — 2026-10-04

Following 2hop-links-plus 0.48.2:

- Mousemoves without pointer movement are ignored (same screen position as the last one). Chromium sends them when the content under a still pointer scrolls or moves, e.g. a popup scrolling to its highlighted line, which could open or close popups in hover-only mode.
- Popup previews and card rows have `overscroll-behavior: contain`, so scrolling past their end no longer scrolls the home behind.

## 1.9.1 — 2026-10-04

- Following 2hop-links-plus 0.48.1: after a link or row card in a popup opens the next popup, moving back onto the lower popup away from that link or card closes the popups above after 0.25 s. Going back to the link or card, or into the next popup, cancels it; a popup opened meanwhile from another link is not closed. Works in both opening modes.

## 1.9.0 — 2026-10-04

Following 2hop-links-plus 0.48.0, with the same values and defaults:

- The note's name stays at the top of a Home card popup while scrolling (15 px, weight 600, one line, cut with … and shown whole on hover), so a scrolled, highlighted popup still says which note it is.
- Setting 「小窓の開き方」: 「Cmd/Ctrl + ホバー」 (default) or 「ホバーのみ」. Hover only opens once the pointer rests about 0.3 s on a card or link (each move restarts the wait; only real pointer movement counts, so cards scrolled under a still pointer open nothing), never while a mouse button is down or within 1 s of typing. Cmd/Ctrl still opens at once in both. Hover only switches between cards with the same wait instead of the 0.15 s switch.
- Setting 「小窓の関連カードの列の位置」: 「プレビューの上」 (default), 「プレビューの下」 or 「自動」 (preview near the pointer, row on the far side). The row no longer moves below the preview when the popup opens upward unless chosen.

## 1.8.0 — 2026-10-04

- Home card popups, following 2hop-links-plus 0.46–0.47: a row of up to 10 linked cards above the preview — the note's links and backlinks from Obsidian's resolved links, newest first (no ranking; that stays with 2hop-links-plus). The row has no background and lets the pointer through between cards; it sits on the side nearest the anchor (below the preview when the popup opens upward). Clicking a row card opens its note; Cmd+hover on one opens the next popup.
- A popup opened from a link or row card scrolls to the line linking back to the popup it came from (or the link's #heading) and highlights it (`reveal()` / `lineAround()`, as in 2hop-links-plus).
- Includes the code comments noting the parts 2hop-links-plus copies.

## 1.7.5 — 2026-10-04

- Hover Editor now opens exactly where the clicked light popup was (it opens 20 px below the pointer it is given, so the popup's corner is handed over).
- Fix: clicking a deeper popup (opened from a link) just closed it. Its anchor link went away with the popups; the card now anchors the handover, and the linked note opens in Hover Editor.

## 1.7.4 — 2026-10-04

- Fix: clicking inside a Home card popup did not switch to Hover Editor when Settings → Page preview required Cmd for 「PalmWiki Home（軽いプレビューから編集へ）」. The handover is now sent as a Cmd hover, so it works either way.

## 1.7.3 — 2026-10-04

- Home card popups overlap the card's corner by 20 px instead of leaving a gap, so the pointer goes straight from the card into the popup.

## 1.7.2 — 2026-10-04

- Home card popups open off a corner of the card instead of beside it: below-right, above-right, below-left or above-left, the first that fits in the window (else the one with the most room). The cards next to and below the pointed card stay uncovered, so the next one can be pointed at.

## 1.7.1 — 2026-10-04

- Home card popups: once one is open, pointing at another card switches to it (no Cmd needed; after 0.15 s so crossing a card on the way does not switch). Cmd+hover on a link inside a popup opens the next popup for the linked note below the link, and so on; they close together. Clicking any of them hands that note over to Hover Editor. Link hovers inside the popups are kept from Obsidian's own page preview, so Cmd over a link no longer opens Hover Editor as well.

## 1.7.0 — 2026-10-04

- Home cards: Cmd+hover shows a light, read-only preview (520×440, beside the card) instead of Hover Editor. It uses the same renderer as the search preview pane, so it appears in about 0.06 s. Clicking inside it (not on a link, and not after selecting text) switches to the editable preview (Hover Editor) through Obsidian's standard hover-link event, with a new hover source 「PalmWiki Home（軽いプレビューから編集へ）」 that needs no Cmd. Links inside open the note; Esc (through a key scope, since Obsidian takes Escape first), leaving the card and popup, or scrolling the home closes it. Setting 「ホームのカードは軽いプレビューで表示」 (on by default) turns it off.
- The note renderer of the search preview pane is now its own part (`NotePreview`), shared with the card popup.

## 1.6.0 — 2026-10-04

- Unified search: Shift+Enter makes the note named by the typed words (or opens it if it exists), whatever row is selected. This is the same key as Omnisearch's screen, so it works on both. The 新規作成 row shows the key in small text.

## 1.5.2 — 2026-10-04

- Text in the search preview pane (unified search and Omnisearch's screen) can be selected and copied. Obsidian turns off text selection across the app, and the pane inherited that.

## 1.5.1 — 2026-10-04

- Cards read the shared `--cosense-card-*` CSS variables (bg, title, text, border, hover-bg, min-width, gap, height, height-narrow, padding, radius, media-height), which 2hop-links-plus cards also use, so the Cosense-style CSS can style both at once. Each falls back to the previous value, so the look does not change until a variable is defined.
- `npm run deploy` also backs up `data.json`.

## 1.5.0 — 2026-09-28

- Omnisearch's search screen gets the same preview pane (setting 「Omnisearch の画面にもプレビューを表示」, on by default): the selected result is rendered beside the list, the query words are marked, and the pane scrolls to the first match. Omnisearch itself is not changed; the pane reads the selected result's `data-result-id`, and simply does not appear if that markup changes. Its screen is re-checked briefly after opening because Omnisearch builds the list a moment later.
- The preview pane is now one shared component. It waits for the screen to be laid out before the first preview (the unified search could miss its first preview).
- Fix: the unified search's selection helper no longer shadows Obsidian Modal's own `selection` property.

## 1.4.0 — 2026-09-28

- Unified search has a fixed preview pane beside the list, on by default (setting 「検索画面にプレビューを表示」). It shows the selected note (without frontmatter, up to 20,000 characters) through Obsidian's Markdown renderer and switches as the selection moves (about 0.1 s); 本文を検索 / 新規作成 rows show what Enter will do. Internal links in the pane open the note. Hidden on screens narrower than 760 px.
- Removed the Cmd-toggled hover previews in the search screen (1.3.2–1.3.5); they depended on Hover Editor's timing and did not always appear. Card hover previews on the home are unchanged.

## 1.3.5 — 2026-09-27

- Fix: in preview mode, moving to another row now shows that row's preview. The preview used to be requested while the arrow key event was still propagating, and Hover Editor cancels a pending preview (locking out new ones for a second) on any non-Cmd keydown. Previews are now requested 120 ms after the selection settles, and a locked-out popover no longer blocks the next one.

## 1.3.4 — 2026-09-27

- Unified search: tapping Cmd (Ctrl) toggles previews. While on, the preview follows the selected row (arrow keys, Ctrl+N/P, mouse) and hides on 本文を検索 / 新規作成 rows; tapping Cmd again turns it off. Cmd together with another key (Cmd+Enter, …) does not toggle.

## 1.3.3 — 2026-09-27

- Unified search previews last while Cmd is held: releasing Cmd, selecting another row (keyboard or mouse), or closing the screen closes the preview. Selection is watched on the result list because Obsidian consumes the arrow keys itself.

## 1.3.2 — 2026-09-27

- Unified search: press Cmd (Ctrl) to preview the selected note, or Cmd+hover a row, for recent notes and title/alias matches alike. Previews from the search screen sit above it and close with it.

## 1.3.1 — 2026-09-27

- Cards announce hovers through Obsidian's standard `hover-link` event, so page preview and Hover Editor work on them (Cmd+hover by default; the "PalmWiki Home" row under Settings → Page preview changes that). Nothing is read until a preview opens.

## 1.3.0 — 2026-09-27

- Unified search (trial), switchable in settings (「検索ボタンの動き」: 別々 / まとめる; default 別々). The 検索 button, ribbon icon and Cmd+G (`Open search`) follow the setting; `Open unified search (trial)` always opens the new screen.
  - Empty: recently opened notes (Obsidian's own list).
  - Typing: the first row 「本文を検索」 hands the words to Omnisearch's screen (its `obsidian://omnisearch` URL), so plain Enter searches bodies; move to a note with the arrow keys and Enter opens it. Notes match like Another Quick Switcher's Recent search (every word in the title or an alias; prefix, title, recently opened, modified), with Obsidian's fuzzy match only when nothing matches. Full/half width, case and hiragana/katakana are treated alike. 「新規作成」 when no note has that exact name.
  - Word suggestions from Various Complements (its vault words or custom dictionary, when enabled there) complete the last word. It has no public API, so its index is read defensively and gives nothing if absent.
- 「検索候補から外すフォルダ」 (default `99_System`).

## 1.2.0 — 2026-09-27

- 「日誌を含む」 (on by default): turn it off to hide notes in the daily notes folder (read from Obsidian's Daily notes settings). The Project note itself always stays.
- In a Project/Area: 「リンクなしで名前を含むノートも」 adds notes that mention its name or an alias without linking (like Obsidian's unlinked mentions). Off by default; it reads note bodies once when turned on (about 4 s for 7,000 notes on a Mac) and keeps only the matching paths in memory.
- In a Project/Area: 「この中を本文検索」 narrows the cards to notes whose body contains all the words. Only that Project/Area's notes are read. Title search stays with Bases' own search in the toolbar, which already narrows these cards.
- Picker: completed Projects/Areas are hidden unless 「完了も表示」 is checked; a status menu filters by any status found (or 未設定).

## 1.1.0 — 2026-09-27

- Projects and Areas: pick one from a searchable list (name or alias; command `Open project or area`, or the button above the cards) to show only the notes linked to or from its note, with that note first. Project/Area notes are those tagged `Projects` or `Areas` (PARA-PKM's convention); favorites come first, completed ones last.
- Favorites: star a Project/Area to keep it as a one-tap chip above the cards. Favorites follow renames and are dropped when the note is deleted.
- The chosen Project/Area stays while you move around (Home keeps it); 「すべて」 clears it. It is not remembered across restarts.

## 1.0.0 — 2026-09-27

Rebuilt from the Lite prototype (formerly `palmwiki-home-lite` 0.2.0, PR #32).

- Plugin id is `palmwiki-home` again; command ids `open-home` and `focus-search` match 0.x, so existing hotkeys keep working. `focus-search` now opens the search command chosen in settings.
- The home is a Bases view (`palmwiki-lite-cards`) with progressive cards (24 → up to 300), excerpts and lazy local images.
- Removed: own full-text index and search cache, PageRank, header search field, table view, pins. Search and page switching are delegated to Omnisearch / Another Quick Switcher.
- The TypeScript/React build, CI and release workflows were removed; the plugin is one dependency-free `main.js`.

## 0.6.1 and earlier

See tag `0.6.1` and its release notes.
